import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { supabase } from './supabase';

export type LdarMediaTarget = 'optical' | 'ir_photo' | 'ir_video' | 'site_photo';

export interface PendingLdarMediaEntry {
  id: string;
  accountId: string;
  facilityId: string;
  recordTable: 'ldar_leaks' | 'ldar_surveys';
  recordId: string | null;
  target: LdarMediaTarget;
  fileName: string;
  mimeType: string;
  blob: Blob;
  createdAt: number;
  retries: number;
  status?: 'pending' | 'uploading' | 'failed';
  nextRetryAt?: number;
  lastError?: string | null;
}

interface LdarMediaDB extends DBSchema {
  pending_media: {
    key: string;
    value: PendingLdarMediaEntry;
  };
}

const DB_NAME = 'survey-route-ldar-media';
const DB_VERSION = 1;
const MAX_AUTO_RETRIES = 8;
const ORPHAN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days for truly unlinked abandoned drafts

let dbPromise: Promise<IDBPDatabase<LdarMediaDB>> | null = null;
let isFlushing = false;
let listeners: Array<() => void> = [];
let coordinatedFlushCallback: (() => Promise<unknown>) | null = null;
const memoryFallback = new Map<string, PendingLdarMediaEntry>();

export function registerLdarFlushCoordinator(fn: () => Promise<unknown>): void {
  coordinatedFlushCallback = fn;
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function getDb(): Promise<IDBPDatabase<LdarMediaDB>> {
  if (!dbPromise) {
    dbPromise = openDB<LdarMediaDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('pending_media')) {
          db.createObjectStore('pending_media', { keyPath: 'id' });
        }
      },
    }).catch(err => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

function notifyListeners(): void {
  listeners.forEach(cb => {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  });
}

export function onLdarMediaQueueChange(listener: () => void): () => void {
  listeners.push(listener);
  return () => {
    listeners = listeners.filter(l => l !== listener);
  };
}

export function isLikelyOfflineError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /failed to fetch|networkerror|network request failed|\bload failed\b|\bfetch failed\b|\boffline\b|\btimeout\b|err_internet_disconnected|err_network|err_connection|502|503|504/i.test(
    msg,
  );
}

function columnForTarget(target: LdarMediaTarget): string {
  switch (target) {
    case 'optical':
      return 'optical_photo_url';
    case 'ir_photo':
      return 'infrared_photo_url';
    case 'ir_video':
      return 'infrared_video_url';
    case 'site_photo':
      return 'site_photo_url';
  }
}

function extensionForEntry(entry: PendingLdarMediaEntry): string {
  const fromName = entry.fileName.match(/\.([a-zA-Z0-9]{2,5})$/)?.[1]?.toLowerCase();
  if (fromName) return fromName;
  if (entry.target === 'ir_video' || entry.mimeType.startsWith('video/')) return 'mp4';
  if (entry.mimeType === 'image/png') return 'png';
  if (entry.mimeType === 'image/webp') return 'webp';
  return 'jpg';
}

export async function enqueueLdarMediaUpload(params: {
  accountId: string;
  facilityId: string;
  recordTable: 'ldar_leaks' | 'ldar_surveys';
  recordId: string | null;
  target: LdarMediaTarget;
  file: File;
}): Promise<{ id: string; previewUrl: string }> {
  const id = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `ldar-media-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const entry: PendingLdarMediaEntry = {
    id,
    accountId: params.accountId,
    facilityId: params.facilityId,
    recordTable: params.recordTable,
    recordId: params.recordId,
    target: params.target,
    fileName: params.file.name || `${params.target}.bin`,
    mimeType: params.file.type || '',
    blob: params.file,
    createdAt: Date.now(),
    retries: 0,
    status: 'pending',
    nextRetryAt: 0,
    lastError: null,
  };

  if (hasIndexedDb()) {
    const db = await getDb();
    await db.put('pending_media', entry);
  } else {
    memoryFallback.set(id, entry);
  }
  notifyListeners();

  const previewUrl = URL.createObjectURL(params.file);
  return { id, previewUrl };
}

export async function attachRecordIdToQueuedMedia(
  pendingIds: string[],
  recordId: string,
): Promise<void> {
  if (!pendingIds.length || !recordId) return;
  if (hasIndexedDb()) {
    const db = await getDb();
    for (const id of pendingIds) {
      const existing = await db.get('pending_media', id);
      if (existing) {
        await db.put('pending_media', { ...existing, recordId });
      }
    }
  } else {
    for (const id of pendingIds) {
      const existing = memoryFallback.get(id);
      if (existing) {
        memoryFallback.set(id, { ...existing, recordId });
      }
    }
  }
  notifyListeners();

  if (typeof navigator !== 'undefined' && navigator.onLine) {
    if (coordinatedFlushCallback) {
      void coordinatedFlushCallback();
    } else {
      void flushLdarMediaQueue();
    }
  }
}

export async function removeQueuedLdarMedia(id: string): Promise<void> {
  if (!id) return;
  try {
    if (hasIndexedDb()) {
      const db = await getDb();
      await db.delete('pending_media', id);
    } else {
      memoryFallback.delete(id);
    }
    notifyListeners();
  } catch {
    // ignore IDB errors
  }
}

export async function getAllPendingLdarMedia(accountId?: string): Promise<PendingLdarMediaEntry[]> {
  try {
    const all = hasIndexedDb()
      ? await (await getDb()).getAll('pending_media')
      : Array.from(memoryFallback.values());
    const filtered = accountId ? all.filter(item => item.accountId === accountId) : all;
    return filtered.sort((a, b) => a.createdAt - b.createdAt);
  } catch {
    return [];
  }
}

export async function getLdarMediaForRecord(recordId: string): Promise<PendingLdarMediaEntry[]> {
  if (!recordId) return [];
  const all = await getAllPendingLdarMedia();
  return all.filter(item => item.recordId === recordId);
}

export async function getPendingLdarMediaCount(accountId?: string): Promise<number> {
  const all = await getAllPendingLdarMedia(accountId);
  return all.length;
}

export async function retryFailedLdarMedia(id?: string): Promise<void> {
  const all = await getAllPendingLdarMedia();
  const targets = id ? all.filter(e => e.id === id) : all.filter(e => e.status === 'failed');
  if (targets.length === 0) return;

  if (hasIndexedDb()) {
    const db = await getDb();
    for (const entry of targets) {
      await db.put('pending_media', {
        ...entry,
        status: 'pending',
        retries: 0,
        nextRetryAt: 0,
        lastError: null,
      });
    }
  } else {
    for (const entry of targets) {
      memoryFallback.set(entry.id, {
        ...entry,
        status: 'pending',
        retries: 0,
        nextRetryAt: 0,
        lastError: null,
      });
    }
  }
  notifyListeners();
}

export async function flushLdarMediaQueue(options?: {
  blockedRecordIds?: ReadonlySet<string>;
  force?: boolean;
}): Promise<{
  uploaded: number;
  failed: number;
  remaining: number;
}> {
  if (isFlushing) return { uploaded: 0, failed: 0, remaining: await getPendingLdarMediaCount() };
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { uploaded: 0, failed: 0, remaining: await getPendingLdarMediaCount() };
  }

  isFlushing = true;
  let uploaded = 0;
  let failed = 0;

  const putEntry = async (entry: PendingLdarMediaEntry) => {
    if (hasIndexedDb()) {
      const db = await getDb();
      await db.put('pending_media', entry);
    } else {
      memoryFallback.set(entry.id, entry);
    }
  };

  const delEntry = async (id: string) => {
    if (hasIndexedDb()) {
      const db = await getDb();
      await db.delete('pending_media', id);
    } else {
      memoryFallback.delete(id);
    }
  };

  try {
    const entries = await getAllPendingLdarMedia();
    const now = Date.now();

    for (const entry of entries) {
      // Clean up abandoned drafts never linked to a saved record after 7 days
      if (!entry.recordId) {
        if (now - entry.createdAt > ORPHAN_TTL_MS) {
          await delEntry(entry.id);
        }
        continue;
      }

      // Skip media whose parent survey/leak hasn't synced yet — never burn retries!
      if (options?.blockedRecordIds?.has(entry.recordId)) {
        continue;
      }

      // Never drop failed entries silently: only auto-retry pending items whose backoff elapsed.
      if (!options?.force && entry.status === 'failed') {
        continue;
      }
      if (!options?.force && entry.nextRetryAt && entry.nextRetryAt > now) {
        continue;
      }

      try {
        await putEntry({ ...entry, status: 'uploading' });

        const ext = extensionForEntry(entry);
        const folder = entry.recordTable === 'ldar_surveys' ? 'surveys' : 'leaks';
        const suffix = entry.target === 'site_photo' ? 'site' : entry.target;
        const path = `${entry.accountId}/${folder}/${entry.facilityId}/${entry.createdAt}-${suffix}.${ext}`;

        const { error: uploadErr } = await supabase.storage
          .from('ldar-site-plans')
          .upload(path, entry.blob, {
            upsert: true,
            ...(entry.mimeType ? { contentType: entry.mimeType } : {}),
          });
        if (uploadErr) throw uploadErr;

        const { data: pub } = supabase.storage.from('ldar-site-plans').getPublicUrl(path);
        const column = columnForTarget(entry.target);

        const { error: updateErr, count } = await supabase
          .from(entry.recordTable)
          .update(
            {
              [column]: pub.publicUrl,
              updated_at: new Date().toISOString(),
            },
            { count: 'exact' },
          )
          .eq('id', entry.recordId);
        if (updateErr) throw updateErr;
        if (typeof count === 'number' && count === 0) {
          throw new Error('Parent LDAR record has not synced yet');
        }

        await delEntry(entry.id);
        uploaded++;
      } catch (err) {
        const isOffline = isLikelyOfflineError(err);
        const message = err instanceof Error ? err.message : String(err ?? 'Upload failed');
        const nextRetries = entry.retries + 1;
        const reachedLimit = !isOffline && nextRetries >= MAX_AUTO_RETRIES;
        const backoffMs = Math.min(300_000, 5_000 * Math.pow(2, Math.min(nextRetries - 1, 6)));

        // Never delete the queued media on error — preserve the Blob in IndexedDB
        // so the user can retry without losing field photos or OGI videos.
        await putEntry({
          ...entry,
          retries: nextRetries,
          status: reachedLimit ? 'failed' : 'pending',
          nextRetryAt: reachedLimit ? 0 : Date.now() + backoffMs,
          lastError: message,
        });
        failed++;
        // Stop early if network dropped mid-flush
        if (isOffline) break;
      }
    }

    const remaining = await getPendingLdarMediaCount();
    if (uploaded > 0 || failed > 0) {
      notifyListeners();
    }
    return { uploaded, failed, remaining };
  } catch {
    return { uploaded, failed, remaining: await getPendingLdarMediaCount() };
  } finally {
    isFlushing = false;
  }
}
