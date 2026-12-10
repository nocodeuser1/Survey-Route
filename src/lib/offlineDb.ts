import { openDB, DBSchema, IDBPDatabase } from 'idb';
import type {
  Facility,
  RoutePlan,
  HomeBase,
  Inspection,
  UserSettings,
} from './supabase';

/**
 * One account-scoped recovery point for a Safari/WebKit cold restart.
 *
 * iOS may discard the entire page process while the phone is locked. The
 * normalized stores below are still used by the sync queue, but this snapshot
 * lets the UI restore the exact open route atomically without first asking the
 * network which route was last viewed.
 */
export interface OfflineAccountSnapshot {
  accountId: string;
  userId: string;
  facilities: Facility[];
  homeBases: HomeBase[];
  inspections: Inspection[];
  routePlan: RoutePlan | null;
  settings: UserSettings | null;
  teamCount: number;
  userTeamAssignment: number | null;
  routeFacilityIds: string[] | null;
  showOnlyRouteFacilities: boolean;
  savedAt: number;
}

type StoredOfflineAccountSnapshot = OfflineAccountSnapshot & {
  scopeKey: string;
};

const getSnapshotScopeKey = (userId: string, accountId: string): string =>
  `${userId}:${accountId}`;

export interface SyncQueueEntry {
  id: string;
  table: 'facilities' | 'route_plans' | 'home_bases';
  operation: 'upsert' | 'delete';
  data: Record<string, unknown>;
  timestamp: number;
  retries: number;
  status?: 'pending' | 'failed';
  lastError?: string | null;
}

export type OfflineMutationKind =
  | 'facility_create'
  | 'facility_patch'
  | 'spcc_plan_patch'
  | 'inspection_upsert'
  | 'inspection_edit'
  | 'inspection_timestamp'
  | 'inspection_delete'
  | 'inspection_followup'
  | 'facility_survey_data_upsert'
  | 'ldar_survey_upsert'
  | 'ldar_survey_delete'
  | 'ldar_leak_upsert'
  | 'ldar_leak_delete'
  | 'route_plan_stop_complete'
  | 'route_inspection_stop_complete'
  | 'route_manual_inspection_complete'
  | 'route_ldar_stop_complete';

export type OfflineQueueItemStatus = 'pending' | 'syncing' | 'failed';

export interface OfflineMutationEntry {
  id: string;
  accountId: string;
  userId?: string | null;
  kind: OfflineMutationKind;
  /** Optional dedupe key so repeated offline edits to the same record coalesce cleanly. */
  dedupeKey?: string;
  /** Dependency ordering: lower numbers flush first (parents before children & RPCs). */
  priority: number;
  /** Optional parent record id this mutation depends on (e.g. a leak waiting on an offline survey). */
  dependsOnRecordId?: string | null;
  /** Primary record id produced/updated by this mutation (used for dependency checks). */
  recordId?: string | null;
  payload: Record<string, unknown>;
  label: string;
  status: OfflineQueueItemStatus;
  retries: number;
  nextRetryAt: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export type OfflineMediaKind =
  | 'inspection_photo'
  | 'inspection_signage'
  | 'inspection_photo_delete'
  | 'spcc_plan_pdf'
  | 'ldar_site_plan_pdf';

export interface OfflineMediaEntry {
  id: string;
  accountId: string;
  facilityId: string;
  kind: OfflineMediaKind;
  parentRecordId: string;
  questionId?: string | null;
  eventId?: string | null;
  storageBucket: string;
  storagePath: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  blob?: Blob;
  metadata?: Record<string, unknown>;
  label: string;
  status: OfflineQueueItemStatus;
  retries: number;
  nextRetryAt: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OfflineCacheEntry {
  key: string;
  value: unknown;
  updatedAt: number;
}

interface SurveyRouteDB extends DBSchema {
  facilities: {
    key: string;
    value: Facility & { _localUpdatedAt: number };
    indexes: {
      'by-user': string;
      'by-account': string;
    };
  };
  route_plans: {
    key: string;
    value: RoutePlan & { _localUpdatedAt: number };
    indexes: {
      'by-user': string;
    };
  };
  home_bases: {
    key: string;
    value: HomeBase & { _localUpdatedAt: number };
    indexes: {
      'by-user': string;
    };
  };
  sync_queue: {
    key: string;
    value: SyncQueueEntry;
    indexes: {
      'by-table': string;
      'by-timestamp': number;
    };
  };
  account_snapshots: {
    key: string;
    value: StoredOfflineAccountSnapshot;
    indexes: {
      'by-user': string;
    };
  };
  offline_mutations: {
    key: string;
    value: OfflineMutationEntry;
    indexes: {
      'by-account': string;
      'by-status': string;
      'by-dedupe': string;
    };
  };
  offline_media_queue: {
    key: string;
    value: OfflineMediaEntry;
    indexes: {
      'by-account': string;
      'by-parent': string;
      'by-status': string;
    };
  };
  offline_cache: {
    key: string;
    value: OfflineCacheEntry;
    indexes: {
      'by-updated': number;
    };
  };
}

const DB_NAME = 'survey-route-offline';
const DB_VERSION = 3;

let dbInstance: IDBPDatabase<SurveyRouteDB> | null = null;
let dbOpenPromise: Promise<IDBPDatabase<SurveyRouteDB>> | null = null;

// In-memory fallback used ONLY when IndexedDB does not exist (e.g. JSDOM tests
// or restricted private-browsing contexts) so callers never crash.
const memoryMutations = new Map<string, OfflineMutationEntry>();
const memoryMedia = new Map<string, OfflineMediaEntry>();
const memoryCache = new Map<string, OfflineCacheEntry>();

export function isIndexedDbAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

export async function getDb(): Promise<IDBPDatabase<SurveyRouteDB>> {
  if (dbInstance) return dbInstance;
  if (dbOpenPromise) return dbOpenPromise;

  dbOpenPromise = (async () => {
    try {
      const db = await openDB<SurveyRouteDB>(DB_NAME, DB_VERSION, {
        upgrade(database) {
          // Every creation is guarded so upgrades from an existing v1/v2 database
          // never try to recreate existing stores or lose data.
          if (!database.objectStoreNames.contains('facilities')) {
            const facilityStore = database.createObjectStore('facilities', { keyPath: 'id' });
            facilityStore.createIndex('by-user', 'user_id');
            facilityStore.createIndex('by-account', 'account_id');
          }

          if (!database.objectStoreNames.contains('route_plans')) {
            const routeStore = database.createObjectStore('route_plans', { keyPath: 'id' });
            routeStore.createIndex('by-user', 'user_id');
          }

          if (!database.objectStoreNames.contains('home_bases')) {
            const homeBaseStore = database.createObjectStore('home_bases', { keyPath: 'id' });
            homeBaseStore.createIndex('by-user', 'user_id');
          }

          if (!database.objectStoreNames.contains('sync_queue')) {
            const syncStore = database.createObjectStore('sync_queue', { keyPath: 'id' });
            syncStore.createIndex('by-table', 'table');
            syncStore.createIndex('by-timestamp', 'timestamp');
          }

          if (!database.objectStoreNames.contains('account_snapshots')) {
            const snapshotStore = database.createObjectStore('account_snapshots', {
              keyPath: 'scopeKey',
            });
            snapshotStore.createIndex('by-user', 'userId');
          }

          if (!database.objectStoreNames.contains('offline_mutations')) {
            const mutationStore = database.createObjectStore('offline_mutations', {
              keyPath: 'id',
            });
            mutationStore.createIndex('by-account', 'accountId');
            mutationStore.createIndex('by-status', 'status');
            mutationStore.createIndex('by-dedupe', 'dedupeKey');
          }

          if (!database.objectStoreNames.contains('offline_media_queue')) {
            const mediaStore = database.createObjectStore('offline_media_queue', {
              keyPath: 'id',
            });
            mediaStore.createIndex('by-account', 'accountId');
            mediaStore.createIndex('by-parent', 'parentRecordId');
            mediaStore.createIndex('by-status', 'status');
          }

          if (!database.objectStoreNames.contains('offline_cache')) {
            const cacheStore = database.createObjectStore('offline_cache', {
              keyPath: 'key',
            });
            cacheStore.createIndex('by-updated', 'updatedAt');
          }
        },
        blocked() {
          console.warn('[offlineDb] Database upgrade blocked by another open tab');
        },
        blocking() {
          // Release handle cleanly if a newer tab upgrades the schema.
          dbInstance?.close();
          dbInstance = null;
          dbOpenPromise = null;
        },
        terminated() {
          dbInstance = null;
          dbOpenPromise = null;
        },
      });

      dbInstance = db;
      return db;
    } catch (err) {
      dbOpenPromise = null;
      console.error('[offlineDb] IndexedDB unavailable (private browsing or storage quota exceeded):', err);
      throw new Error('IndexedDB is unavailable. Offline features are disabled.');
    }
  })();

  return dbOpenPromise;
}

/**
 * Ask the browser for persistent storage so Safari / Chrome do not silently
 * evict queued forms or photos under storage pressure.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) {
    return false;
  }
  try {
    const already = await navigator.storage.persisted?.();
    if (already) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

// --- Facilities ---

export async function saveFacilities(facilities: Facility[]): Promise<void> {
  const db = await getDb();
  const accountIds = Array.from(
    new Set(
      facilities
        .map((facility) => facility.account_id)
        .filter((accountId): accountId is string => !!accountId)
    )
  );
  const existingForAccounts = (
    await Promise.all(
      accountIds.map((accountId) =>
        db.getAllFromIndex('facilities', 'by-account', accountId)
      )
    )
  ).flat();
  const incomingIds = new Set(facilities.map((facility) => facility.id));
  const tx = db.transaction('facilities', 'readwrite');
  const now = Date.now();
  await Promise.all([
    ...facilities.map((f) => tx.store.put({ ...f, _localUpdatedAt: now })),
    ...existingForAccounts
      .filter((facility) => !incomingIds.has(facility.id))
      .map((facility) => tx.store.delete(facility.id)),
    tx.done,
  ]);
}

/**
 * Replace one account's normalized facility cache, including with an empty
 * authoritative result. The older array-only helper cannot infer an account
 * from [], which allowed deleted facilities to reappear on the next offline
 * launch.
 */
export async function replaceFacilitiesForAccount(
  accountId: string,
  facilities: Facility[]
): Promise<void> {
  const foreignFacility = facilities.find(
    (facility) => facility.account_id && facility.account_id !== accountId
  );
  if (foreignFacility) {
    throw new Error('Cannot cache facilities from multiple accounts in one replacement');
  }

  const db = await getDb();
  const existing = await db.getAllFromIndex('facilities', 'by-account', accountId);
  const scopedFacilities = facilities.map((facility) => ({
    ...facility,
    account_id: facility.account_id ?? accountId,
  }));
  const incomingIds = new Set(scopedFacilities.map((facility) => facility.id));
  const tx = db.transaction('facilities', 'readwrite');
  const now = Date.now();

  await Promise.all([
    ...scopedFacilities.map((facility) =>
      tx.store.put({ ...facility, _localUpdatedAt: now })
    ),
    ...existing
      .filter((facility) => !incomingIds.has(facility.id))
      .map((facility) => tx.store.delete(facility.id)),
    tx.done,
  ]);
}

export async function getFacilitiesByUser(userId: string): Promise<Facility[]> {
  const db = await getDb();
  const all = await db.getAllFromIndex('facilities', 'by-user', userId);
  return all.map(({ _localUpdatedAt: _, ...rest }) => rest as unknown as Facility);
}

export async function getFacilitiesByAccount(accountId: string): Promise<Facility[]> {
  const db = await getDb();
  const all = await db.getAllFromIndex('facilities', 'by-account', accountId);
  return all.map(({ _localUpdatedAt: _, ...rest }) => rest as unknown as Facility);
}

export async function saveFacility(facility: Facility): Promise<void> {
  const db = await getDb();
  await db.put('facilities', { ...facility, _localUpdatedAt: Date.now() });
}

export async function patchOfflineFacility(
  facilityId: string,
  patch: Partial<Facility>,
): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  try {
    const db = await getDb();
    const existing = await db.get('facilities', facilityId);
    if (existing) {
      await db.put('facilities', { ...existing, ...patch, _localUpdatedAt: Date.now() });
    }
  } catch {
    // Non-fatal: the durable mutation queue still holds the patch.
  }
}

export async function deleteFacility(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('facilities', id);
}

// --- Route Plans ---

export async function saveRoutePlans(plans: RoutePlan[]): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('route_plans', 'readwrite');
  const now = Date.now();
  await Promise.all([
    ...plans.map((p) => tx.store.put({ ...p, _localUpdatedAt: now })),
    tx.done,
  ]);
}

export async function getRoutePlansByUser(userId: string): Promise<RoutePlan[]> {
  const db = await getDb();
  const all = await db.getAllFromIndex('route_plans', 'by-user', userId);
  return all.map(({ _localUpdatedAt: _, ...rest }) => rest as unknown as RoutePlan);
}

export async function saveRoutePlan(plan: RoutePlan): Promise<void> {
  const db = await getDb();
  await db.put('route_plans', { ...plan, _localUpdatedAt: Date.now() });
}

export async function deleteRoutePlan(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('route_plans', id);
}

// --- Home Bases ---

export async function saveHomeBases(bases: HomeBase[]): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('home_bases', 'readwrite');
  const now = Date.now();
  await Promise.all([
    ...bases.map((b) => tx.store.put({ ...b, _localUpdatedAt: now })),
    tx.done,
  ]);
}

export async function getHomeBasesByUser(userId: string): Promise<HomeBase[]> {
  const db = await getDb();
  const all = await db.getAllFromIndex('home_bases', 'by-user', userId);
  return all.map(({ _localUpdatedAt: _, ...rest }) => rest as unknown as HomeBase);
}

export async function saveHomeBase(base: HomeBase): Promise<void> {
  const db = await getDb();
  await db.put('home_bases', { ...base, _localUpdatedAt: Date.now() });
}

export async function deleteHomeBase(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('home_bases', id);
}

// --- Atomic account recovery snapshots ---

export async function saveAccountSnapshot(
  snapshot: OfflineAccountSnapshot
): Promise<void> {
  const db = await getDb();
  await db.put('account_snapshots', {
    ...snapshot,
    scopeKey: getSnapshotScopeKey(snapshot.userId, snapshot.accountId),
  });
}

export async function getAccountSnapshot(
  accountId: string,
  userId: string
): Promise<OfflineAccountSnapshot | null> {
  const db = await getDb();
  const snapshot = await db.get(
    'account_snapshots',
    getSnapshotScopeKey(userId, accountId)
  );

  if (!snapshot || snapshot.userId !== userId || snapshot.accountId !== accountId) {
    return null;
  }

  // Reject any snapshot written by an older cross-account race rather than
  // hydrating foreign facilities into the selected account.
  if (
    snapshot.facilities.some(
      (facility) => facility.account_id && facility.account_id !== accountId
    )
    || snapshot.inspections.some((inspection) => inspection.account_id !== accountId)
    || (snapshot.settings?.account_id && snapshot.settings.account_id !== accountId)
  ) {
    return null;
  }

  const { scopeKey: _, ...accountSnapshot } = snapshot;
  return accountSnapshot;
}

export async function deleteAccountSnapshot(
  accountId: string,
  userId: string
): Promise<void> {
  const db = await getDb();
  await db.delete('account_snapshots', getSnapshotScopeKey(userId, accountId));
}

export async function deleteAccountSnapshotsForUser(userId: string): Promise<void> {
  const db = await getDb();
  const snapshots = await db.getAllFromIndex('account_snapshots', 'by-user', userId);
  const tx = db.transaction('account_snapshots', 'readwrite');
  await Promise.all([
    ...snapshots.map((snapshot) => tx.store.delete(snapshot.scopeKey)),
    tx.done,
  ]);
}

// --- Legacy Sync Queue ---

export async function addToSyncQueue(entry: Omit<SyncQueueEntry, 'id' | 'timestamp' | 'retries'>): Promise<void> {
  const db = await getDb();
  const recordId = (entry.data as Record<string, string>).id ?? crypto.randomUUID();
  const queueEntry: SyncQueueEntry = {
    ...entry,
    id: `${entry.table}_${recordId}_${Date.now()}`,
    timestamp: Date.now(),
    retries: 0,
    status: 'pending',
    lastError: null,
  };
  await db.put('sync_queue', queueEntry);
}

export async function getSyncQueue(): Promise<SyncQueueEntry[]> {
  if (!isIndexedDbAvailable()) return [];
  const db = await getDb();
  return db.getAllFromIndex('sync_queue', 'by-timestamp');
}

export async function removeSyncQueueEntry(id: string): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  const db = await getDb();
  await db.delete('sync_queue', id);
}

export async function updateSyncQueueEntry(entry: SyncQueueEntry): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  const db = await getDb();
  await db.put('sync_queue', entry);
}

export async function getSyncQueueCount(): Promise<number> {
  if (!isIndexedDbAvailable()) return 0;
  const db = await getDb();
  return db.count('sync_queue');
}

export async function clearSyncQueue(): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  const db = await getDb();
  await db.clear('sync_queue');
}

// --- Unified Offline Mutations Outbox ---

export async function putOfflineMutation(entry: OfflineMutationEntry): Promise<void> {
  if (!isIndexedDbAvailable()) {
    memoryMutations.set(entry.id, entry);
    return;
  }
  const db = await getDb();
  await db.put('offline_mutations', entry);
}

export async function getOfflineMutation(id: string): Promise<OfflineMutationEntry | undefined> {
  if (!isIndexedDbAvailable()) return memoryMutations.get(id);
  const db = await getDb();
  return db.get('offline_mutations', id);
}

export async function getOfflineMutationsByDedupeKey(dedupeKey: string): Promise<OfflineMutationEntry[]> {
  if (!isIndexedDbAvailable()) {
    return Array.from(memoryMutations.values()).filter((m) => m.dedupeKey === dedupeKey);
  }
  const db = await getDb();
  return db.getAllFromIndex('offline_mutations', 'by-dedupe', dedupeKey);
}

export async function getAllOfflineMutations(accountId?: string): Promise<OfflineMutationEntry[]> {
  if (!isIndexedDbAvailable()) {
    const all = Array.from(memoryMutations.values());
    return accountId ? all.filter((m) => m.accountId === accountId) : all;
  }
  const db = await getDb();
  const entries = accountId
    ? await db.getAllFromIndex('offline_mutations', 'by-account', accountId)
    : await db.getAll('offline_mutations');
  return entries.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
}

export async function deleteOfflineMutation(id: string): Promise<void> {
  if (!isIndexedDbAvailable()) {
    memoryMutations.delete(id);
    return;
  }
  const db = await getDb();
  await db.delete('offline_mutations', id);
}

export async function getOfflineMutationCount(accountId?: string): Promise<number> {
  if (!isIndexedDbAvailable()) {
    if (!accountId) return memoryMutations.size;
    return Array.from(memoryMutations.values()).filter((m) => m.accountId === accountId).length;
  }
  const db = await getDb();
  if (!accountId) return db.count('offline_mutations');
  return db.countFromIndex('offline_mutations', 'by-account', accountId);
}

// --- Unified Offline Media Upload Queue ---

export async function putOfflineMedia(entry: OfflineMediaEntry): Promise<void> {
  if (!isIndexedDbAvailable()) {
    memoryMedia.set(entry.id, entry);
    return;
  }
  const db = await getDb();
  await db.put('offline_media_queue', entry);
}

export async function getOfflineMedia(id: string): Promise<OfflineMediaEntry | undefined> {
  if (!isIndexedDbAvailable()) return memoryMedia.get(id);
  const db = await getDb();
  return db.get('offline_media_queue', id);
}

export async function getOfflineMediaByParent(parentRecordId: string): Promise<OfflineMediaEntry[]> {
  if (!isIndexedDbAvailable()) {
    return Array.from(memoryMedia.values()).filter((m) => m.parentRecordId === parentRecordId);
  }
  const db = await getDb();
  return db.getAllFromIndex('offline_media_queue', 'by-parent', parentRecordId);
}

export async function getAllOfflineMedia(accountId?: string): Promise<OfflineMediaEntry[]> {
  if (!isIndexedDbAvailable()) {
    const all = Array.from(memoryMedia.values());
    return accountId ? all.filter((m) => m.accountId === accountId) : all;
  }
  const db = await getDb();
  const entries = accountId
    ? await db.getAllFromIndex('offline_media_queue', 'by-account', accountId)
    : await db.getAll('offline_media_queue');
  return entries.sort((a, b) => a.createdAt - b.createdAt);
}

export async function deleteOfflineMedia(id: string): Promise<void> {
  if (!isIndexedDbAvailable()) {
    memoryMedia.delete(id);
    return;
  }
  const db = await getDb();
  await db.delete('offline_media_queue', id);
}

export async function getOfflineMediaCount(accountId?: string): Promise<number> {
  if (!isIndexedDbAvailable()) {
    if (!accountId) return memoryMedia.size;
    return Array.from(memoryMedia.values()).filter((m) => m.accountId === accountId).length;
  }
  const db = await getDb();
  if (!accountId) return db.count('offline_media_queue');
  return db.countFromIndex('offline_media_queue', 'by-account', accountId);
}

// --- Read-side Offline Cache Store ---

export async function setOfflineCache<T>(key: string, value: T): Promise<void> {
  const entry: OfflineCacheEntry = { key, value, updatedAt: Date.now() };
  if (!isIndexedDbAvailable()) {
    memoryCache.set(key, entry);
    return;
  }
  try {
    const db = await getDb();
    await db.put('offline_cache', entry);
  } catch (err) {
    console.warn(`[offlineDb] Failed to cache "${key}":`, err);
  }
}

export async function getOfflineCache<T>(key: string): Promise<T | null> {
  if (!isIndexedDbAvailable()) {
    const entry = memoryCache.get(key);
    return entry ? (entry.value as T) : null;
  }
  try {
    const db = await getDb();
    const entry = await db.get('offline_cache', key);
    return entry ? (entry.value as T) : null;
  } catch {
    return null;
  }
}

export async function deleteOfflineCache(key: string): Promise<void> {
  if (!isIndexedDbAvailable()) {
    memoryCache.delete(key);
    return;
  }
  try {
    const db = await getDb();
    await db.delete('offline_cache', key);
  } catch {
    // ignore
  }
}

// --- Storage Estimate ---

export interface StorageEstimate {
  usageMB: number;
  quotaMB: number;
  percentUsed: number;
}

/**
 * Check storage usage so the UI can warn users when storage is getting full.
 * Returns null if the Storage API is unavailable.
 */
export async function getStorageEstimate(): Promise<StorageEstimate | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null;
  try {
    const estimate = await navigator.storage.estimate();
    const usage = estimate.usage ?? 0;
    const quota = estimate.quota ?? 0;
    return {
      usageMB: Math.round((usage / (1024 * 1024)) * 100) / 100,
      quotaMB: Math.round((quota / (1024 * 1024)) * 100) / 100,
      percentUsed: quota > 0 ? Math.round((usage / quota) * 10000) / 100 : 0,
    };
  } catch {
    return null;
  }
}
