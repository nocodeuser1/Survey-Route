import { supabase } from './supabase';
import { isWalkthroughActive } from './walkthroughMode';
import type {
  Facility,
  Inspection,
  InspectionPhoto,
  InspectionResponse,
  LDAREquipmentCertification,
  LDARLeak,
  LDARSurvey,
  RoutePlan,
  SPCCPlan,
  SurveyField,
  SurveyType,
  FacilitySurveyData,
  UserSignature,
} from './supabase';
import {
  getAllOfflineMedia,
  getAllOfflineMutations,
  getOfflineCache,
  getOfflineMedia,
  getOfflineMediaByParent,
  getOfflineMutation,
  getOfflineMutationsByDedupeKey,
  getSyncQueue,
  deleteOfflineMedia,
  deleteOfflineMutation,
  patchOfflineFacility,
  putOfflineMedia,
  putOfflineMutation,
  removeSyncQueueEntry,
  setOfflineCache,
  updateSyncQueueEntry,
  type OfflineMediaEntry,
  type OfflineMutationEntry,
  type OfflineMutationKind,
  type SyncQueueEntry,
} from './offlineDb';
import {
  flushLdarMediaQueue,
  getAllPendingLdarMedia,
  registerLdarFlushCoordinator,
  removeQueuedLdarMedia,
  retryFailedLdarMedia,
  type PendingLdarMediaEntry,
} from './ldarOfflineMedia';
import { FACILITY_SIGNAGE_QUESTION_ID } from '../utils/inspectionSignage';
import {
  applyQueuedSurveyDataEntry,
  isUploadedSurveyPhoto,
  mergeQueuedSurveyDataPayload,
  type QueuedSurveyDataEntry,
  type SurveyPhotoEntry,
} from './surveyDataMerge';
import { zonedPartsToInstant } from '../utils/dateUtils';
import type { ChecklistItem } from '../utils/siteVisitChecklist';

const MAX_AUTO_RETRIES = 8;
const BG_SYNC_TAG = 'survey-route-offline-sync';

// In-memory cache of blob URLs created for queued media so components can render
// offline images cleanly without recreating object URLs on every render.
const mediaBlobUrlCache = new Map<string, string>();

let isFlushing = false;
let activeFlushPromise: Promise<OfflineFlushResult> | null = null;
let rerunRequested = false;
let authRequired = false;
let lastSyncCompletedAt: number | null = null;
let lastSyncSummary: { synced: number; failed: number } | null = null;

type VoidListener = () => void;
type SyncCompletedListener = (result: OfflineFlushResult) => void;

const changeListeners = new Set<VoidListener>();
const completedListeners = new Set<SyncCompletedListener>();

export interface OfflineFlushResult {
  syncedMutations: number;
  syncedMedia: number;
  syncedLdarMedia: number;
  syncedLegacy: number;
  failed: number;
  remaining: number;
  authRequired: boolean;
}

export interface OfflineQueueItemSummary {
  id: string;
  source: 'mutation' | 'media' | 'ldar_media' | 'legacy';
  kind: string;
  label: string;
  accountId?: string;
  status: 'pending' | 'syncing' | 'uploading' | 'failed';
  retries: number;
  lastError: string | null;
  createdAt: number;
  fileSize?: number;
  fileName?: string;
  previewMediaId?: string;
}

export interface OfflineQueueSummary {
  totalPending: number;
  pendingForms: number;
  pendingMedia: number;
  failedCount: number;
  isSyncing: boolean;
  authRequired: boolean;
  lastSyncCompletedAt: number | null;
  items: OfflineQueueItemSummary[];
}

export function generateOfflineUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // RFC4122 v4 fallback for older webviews
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function isOfflineNow(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/**
 * Returns true when the browser is offline OR the error represents a transport,
 * DNS, timeout, aborted fetch, or transient 502/503/504 gateway failure.
 * Intentionally returns false for schema/RLS/validation/application errors so
 * real bugs surface instead of being masked as offline queueing.
 */
export function isOfflineOrNetworkError(err: unknown): boolean {
  if (isOfflineNow()) return true;
  if (!err) return false;

  const candidate = err as { code?: unknown; status?: unknown; name?: unknown; message?: unknown };
  const status = typeof candidate.status === 'number' ? candidate.status : 0;
  if (status === 0 && candidate.name === 'TypeError') {
    // Browser fetch TypeErrors ("Failed to fetch", "Load failed", "NetworkError")
    const msg = String(candidate.message ?? '');
    if (/fetch|network|\bload failed\b|\boffline\b|\babort|\btimeout\b/i.test(msg)) return true;
  }
  if (status === 502 || status === 503 || status === 504 || status === 408) return true;

  // Postgres / PostgREST error codes are server responses — never network errors.
  if (typeof candidate.code === 'string' && /^(PGRST|[0-9A-Z]{5})$/.test(candidate.code)) {
    return false;
  }

  const message = err instanceof Error
    ? err.message
    : typeof candidate.message === 'string'
      ? candidate.message
      : String(err);

  return /failed to fetch|networkerror|network request failed|\bload failed\b|\bfetch failed\b|the internet connection appears to be offline|err_internet_disconnected|err_network|err_connection|econnrefused|etimedout|\btimeout\b|gateway timeout|bad gateway|service unavailable/i.test(
    message,
  );
}

function isAuthError(err: unknown): boolean {
  if (!err) return false;
  const candidate = err as { status?: unknown; code?: unknown; message?: unknown };
  if (candidate.status === 401) return true;
  const msg = err instanceof Error
    ? err.message
    : typeof candidate.message === 'string'
      ? candidate.message
      : String(err);
  return /jwt expired|invalid jwt|not authenticated|refresh token|auth session missing/i.test(msg);
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return String(err ?? 'Unknown sync error');
}

export function onOfflineSyncChange(listener: VoidListener): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

export function onOfflineSyncCompleted(listener: SyncCompletedListener): () => void {
  completedListeners.add(listener);
  return () => {
    completedListeners.delete(listener);
  };
}

export function notifyOfflineSyncChange(): void {
  changeListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore subscriber errors
    }
  });
}

function notifyOfflineSyncCompleted(result: OfflineFlushResult): void {
  completedListeners.forEach((cb) => {
    try {
      cb(result);
    } catch {
      // ignore subscriber errors
    }
  });
}

function requestBackgroundSync(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready
    .then((reg) => {
      const syncManager = (reg as ServiceWorkerRegistration & {
        sync?: { register: (tag: string) => Promise<void> };
      }).sync;
      if (syncManager?.register) {
        return syncManager.register(BG_SYNC_TAG).catch(() => {});
      }
    })
    .catch(() => {});
}

// ============================================================================
// Read-Side Offline Caches (Signatures, Branding, Checklists, Plans, LDAR, etc.)
// ============================================================================

export async function cacheUserSignatures(profileId: string, signatures: UserSignature[]): Promise<void> {
  if (!profileId) return;
  await setOfflineCache(`user_signatures:${profileId}`, signatures);
}

export async function getCachedUserSignatures(profileId: string): Promise<UserSignature[] | null> {
  if (!profileId) return null;
  return getOfflineCache<UserSignature[]>(`user_signatures:${profileId}`);
}

export async function cacheInspectionIdentity(
  profileId: string,
  identity: { fullName: string | null; inspectionEmail: string | null },
): Promise<void> {
  if (!profileId) return;
  await setOfflineCache(`inspection_identity:${profileId}`, identity);
}

export async function getCachedInspectionIdentity(
  profileId: string,
): Promise<{ fullName: string | null; inspectionEmail: string | null } | null> {
  if (!profileId) return null;
  return getOfflineCache<{ fullName: string | null; inspectionEmail: string | null }>(
    `inspection_identity:${profileId}`,
  );
}

export async function cacheAccountBranding(
  accountId: string,
  branding: { company_name?: string; logo_url?: string },
): Promise<void> {
  if (!accountId) return;
  await setOfflineCache(`account_branding:${accountId}`, branding);
}

export async function getCachedAccountBranding(
  accountId: string,
): Promise<{ company_name?: string; logo_url?: string } | null> {
  if (!accountId) return null;
  return getOfflineCache<{ company_name?: string; logo_url?: string }>(
    `account_branding:${accountId}`,
  );
}

export async function cacheSiteVisitChecklistTemplate(
  accountId: string,
  items: ChecklistItem[],
): Promise<void> {
  if (!accountId) return;
  await setOfflineCache(`site_visit_checklist:${accountId}`, items);
}

export async function getCachedSiteVisitChecklistTemplate(
  accountId: string,
): Promise<ChecklistItem[] | null> {
  if (!accountId) return null;
  return getOfflineCache<ChecklistItem[]>(`site_visit_checklist:${accountId}`);
}

export async function cacheAccountInspections(
  accountId: string,
  inspections: Inspection[],
): Promise<void> {
  if (!accountId) return;
  await setOfflineCache(`inspections:${accountId}`, inspections);
}

export async function getCachedAccountInspections(accountId: string): Promise<Inspection[]> {
  if (!accountId) return [];
  const cached = await getOfflineCache<Inspection[]>(`inspections:${accountId}`);
  return Array.isArray(cached) ? cached : [];
}

export async function cacheInspectionPhotosMeta(
  inspectionId: string,
  photos: InspectionPhoto[],
): Promise<void> {
  if (!inspectionId) return;
  await setOfflineCache(`inspection_photos:${inspectionId}`, photos);
}

export async function getCachedInspectionPhotosMeta(
  inspectionId: string,
): Promise<InspectionPhoto[]> {
  if (!inspectionId) return [];
  const cached = await getOfflineCache<InspectionPhoto[]>(`inspection_photos:${inspectionId}`);
  return Array.isArray(cached) ? cached : [];
}

export async function cacheAccountSpccPlans(accountId: string, plans: SPCCPlan[]): Promise<void> {
  if (!accountId) return;
  await setOfflineCache(`spcc_plans:${accountId}`, plans);
}

export async function getCachedAccountSpccPlans(accountId: string): Promise<SPCCPlan[]> {
  if (!accountId) return [];
  const cached = await getOfflineCache<SPCCPlan[]>(`spcc_plans:${accountId}`);
  return Array.isArray(cached) ? cached : [];
}

export async function cacheFacilitySpccPlans(facilityId: string, plans: SPCCPlan[]): Promise<void> {
  if (!facilityId) return;
  await setOfflineCache(`facility_spcc_plans:${facilityId}`, plans);
}

export async function getCachedFacilitySpccPlans(facilityId: string): Promise<SPCCPlan[]> {
  if (!facilityId) return [];
  const cached = await getOfflineCache<SPCCPlan[]>(`facility_spcc_plans:${facilityId}`);
  return Array.isArray(cached) ? cached : [];
}

export interface CachedSurveyTypesBundle {
  surveyTypes: SurveyType[];
  fieldsByType: Record<string, SurveyField[]>;
  surveyData: FacilitySurveyData[];
}

export async function cacheAccountSurveyTypes(
  accountId: string,
  bundle: CachedSurveyTypesBundle,
): Promise<void> {
  if (!accountId) return;
  await setOfflineCache(`survey_types:${accountId}`, bundle);
}

export async function getCachedAccountSurveyTypes(
  accountId: string,
): Promise<CachedSurveyTypesBundle | null> {
  if (!accountId) return null;
  return getOfflineCache<CachedSurveyTypesBundle>(`survey_types:${accountId}`);
}

export async function cacheAccountLdarSurveys(accountId: string, surveys: LDARSurvey[]): Promise<void> {
  if (!accountId) return;
  await setOfflineCache(`ldar_surveys:${accountId}`, surveys);
}

export async function getCachedAccountLdarSurveys(accountId: string): Promise<LDARSurvey[]> {
  if (!accountId) return [];
  const cached = await getOfflineCache<LDARSurvey[]>(`ldar_surveys:${accountId}`);
  return Array.isArray(cached) ? cached : [];
}

export async function cacheAccountLdarLeaks(accountId: string, leaks: LDARLeak[]): Promise<void> {
  if (!accountId) return;
  await setOfflineCache(`ldar_leaks:${accountId}`, leaks);
}

export async function getCachedAccountLdarLeaks(accountId: string): Promise<LDARLeak[]> {
  if (!accountId) return [];
  const cached = await getOfflineCache<LDARLeak[]>(`ldar_leaks:${accountId}`);
  return Array.isArray(cached) ? cached : [];
}

export async function cacheAccountLdarEquipment(
  accountId: string,
  equipment: LDAREquipmentCertification[],
): Promise<void> {
  if (!accountId) return;
  await setOfflineCache(`ldar_equipment:${accountId}`, equipment);
}

export async function getCachedAccountLdarEquipment(
  accountId: string,
): Promise<LDAREquipmentCertification[]> {
  if (!accountId) return [];
  const cached = await getOfflineCache<LDAREquipmentCertification[]>(`ldar_equipment:${accountId}`);
  return Array.isArray(cached) ? cached : [];
}

export async function cacheAccountSavedRoutes(accountId: string, routes: RoutePlan[]): Promise<void> {
  if (!accountId) return;
  await setOfflineCache(`saved_routes:${accountId}`, routes);
}

export async function getCachedAccountSavedRoutes(accountId: string): Promise<RoutePlan[]> {
  if (!accountId) return [];
  const cached = await getOfflineCache<RoutePlan[]>(`saved_routes:${accountId}`);
  return Array.isArray(cached) ? cached : [];
}

// ============================================================================
// Enqueue Helpers — Forms, Mutations & Field Actions
// ============================================================================

async function upsertMutation(params: {
  accountId: string;
  userId?: string | null;
  kind: OfflineMutationKind;
  dedupeKey?: string;
  priority: number;
  dependsOnRecordId?: string | null;
  recordId?: string | null;
  payload: Record<string, unknown>;
  label: string;
  mergePayload?: (existingPayload: Record<string, unknown>) => Record<string, unknown>;
}): Promise<OfflineMutationEntry> {
  const now = Date.now();
  let existing: OfflineMutationEntry | undefined;

  if (params.dedupeKey) {
    const matches = await getOfflineMutationsByDedupeKey(params.dedupeKey);
    existing = matches[0];
  }

  const entry: OfflineMutationEntry = existing
    ? {
        ...existing,
        payload: params.mergePayload ? params.mergePayload(existing.payload) : params.payload,
        label: params.label,
        priority: Math.min(existing.priority, params.priority),
        dependsOnRecordId: params.dependsOnRecordId ?? existing.dependsOnRecordId ?? null,
        recordId: params.recordId ?? existing.recordId ?? null,
        status: 'pending',
        retries: 0,
        nextRetryAt: 0,
        lastError: null,
        updatedAt: now,
      }
    : {
        id: generateOfflineUuid(),
        accountId: params.accountId,
        userId: params.userId ?? null,
        kind: params.kind,
        dedupeKey: params.dedupeKey,
        priority: params.priority,
        dependsOnRecordId: params.dependsOnRecordId ?? null,
        recordId: params.recordId ?? null,
        payload: params.payload,
        label: params.label,
        status: 'pending',
        retries: 0,
        nextRetryAt: 0,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };

  await putOfflineMutation(entry);
  notifyOfflineSyncChange();
  requestBackgroundSync();
  return entry;
}

export async function enqueueFacilityPatch(params: {
  accountId: string;
  facilityId: string;
  facilityName?: string;
  patch: Partial<Facility>;
  visitTimeSync?: { isoDate: string | null; time: string | null } | null;
  label?: string;
}): Promise<OfflineMutationEntry> {
  await patchOfflineFacility(params.facilityId, params.patch);

  return upsertMutation({
    accountId: params.accountId,
    kind: 'facility_patch',
    dedupeKey: `facility_patch:${params.facilityId}`,
    priority: 10,
    recordId: params.facilityId,
    payload: {
      facilityId: params.facilityId,
      patch: params.patch,
      visitTimeSync: params.visitTimeSync ?? null,
    },
    mergePayload: (prev) => ({
      facilityId: params.facilityId,
      patch: { ...((prev.patch as Record<string, unknown>) || {}), ...params.patch },
      visitTimeSync: params.visitTimeSync !== undefined ? params.visitTimeSync : (prev.visitTimeSync ?? null),
    }),
    label: params.label || `Facility update${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

export async function enqueueFacilityCreate(params: {
  accountId: string;
  userId?: string | null;
  facility: Facility;
  insertPayload: Record<string, unknown>;
}): Promise<OfflineMutationEntry> {
  return upsertMutation({
    accountId: params.accountId,
    userId: params.userId,
    kind: 'facility_create',
    dedupeKey: `facility_create:${params.facility.id}`,
    priority: 5,
    recordId: params.facility.id,
    payload: {
      facility: params.facility,
      insertPayload: { ...params.insertPayload, id: params.facility.id },
    },
    label: `New facility · ${params.facility.name}`,
  });
}

export async function enqueueSpccPlanPatch(params: {
  accountId: string;
  facilityId: string;
  facilityName?: string;
  planId: string;
  patch: Partial<SPCCPlan>;
  label?: string;
}): Promise<OfflineMutationEntry> {
  return upsertMutation({
    accountId: params.accountId,
    kind: 'spcc_plan_patch',
    dedupeKey: `spcc_plan_patch:${params.planId}`,
    priority: 12,
    recordId: params.planId,
    payload: {
      planId: params.planId,
      facilityId: params.facilityId,
      patch: params.patch,
    },
    mergePayload: (prev) => ({
      planId: params.planId,
      facilityId: params.facilityId,
      patch: { ...((prev.patch as Record<string, unknown>) || {}), ...params.patch },
    }),
    label: params.label || `SPCC Plan update${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

export async function enqueueInspectionSave(params: {
  accountId: string;
  userId?: string | null;
  facilityId: string;
  facilityName: string;
  inspectionId: string;
  inspectionData: Record<string, unknown>;
  snapshotInspection: Inspection;
  status: 'draft' | 'completed';
}): Promise<OfflineMutationEntry> {
  // Update local account inspection cache immediately so every screen sees the draft/completion.
  const cached = await getCachedAccountInspections(params.accountId);
  const next = [
    params.snapshotInspection,
    ...cached.filter((i) => i.id !== params.inspectionId),
  ];
  await cacheAccountInspections(params.accountId, next);

  return upsertMutation({
    accountId: params.accountId,
    userId: params.userId,
    kind: 'inspection_upsert',
    dedupeKey: `inspection:${params.inspectionId}`,
    priority: 20,
    recordId: params.inspectionId,
    payload: {
      inspectionId: params.inspectionId,
      inspectionData: { ...params.inspectionData, id: params.inspectionId },
      snapshotInspection: params.snapshotInspection,
    },
    label: `SPCC Inspection · ${params.facilityName} (${params.status === 'completed' ? 'Completed' : 'Draft'})`,
  });
}

export async function enqueueInspectionEdit(params: {
  accountId: string;
  userId?: string | null;
  facilityName: string;
  inspectionId: string;
  responses: InspectionResponse[];
  flaggedCount: number;
  actionsCount: number;
  editCount: number;
  changesSummary: Record<string, unknown>;
  editedAt: string;
}): Promise<OfflineMutationEntry> {
  return upsertMutation({
    accountId: params.accountId,
    userId: params.userId,
    kind: 'inspection_edit',
    dedupeKey: `inspection_edit:${params.inspectionId}`,
    priority: 40,
    dependsOnRecordId: params.inspectionId,
    recordId: params.inspectionId,
    payload: { ...params },
    label: `Inspection edit · ${params.facilityName}`,
  });
}

export async function enqueueInspectionTimestamp(params: {
  accountId: string;
  facilityName: string;
  inspectionId: string;
  manualTimestamp: string | null;
}): Promise<OfflineMutationEntry> {
  return upsertMutation({
    accountId: params.accountId,
    kind: 'inspection_timestamp',
    dedupeKey: `inspection_timestamp:${params.inspectionId}`,
    priority: 40,
    dependsOnRecordId: params.inspectionId,
    recordId: params.inspectionId,
    payload: {
      inspectionId: params.inspectionId,
      manualTimestamp: params.manualTimestamp,
    },
    label: `Inspection timestamp · ${params.facilityName}`,
  });
}

export async function enqueueInspectionDelete(params: {
  accountId: string;
  facilityName?: string;
  inspectionId: string;
}): Promise<void> {
  // If this inspection was created locally and hasn't been uploaded yet,
  // simply drop its pending upsert, child edits/followups, and any pending media for it.
  const pendingUpserts = await getOfflineMutationsByDedupeKey(`inspection:${params.inspectionId}`);
  const pendingEdits = await getOfflineMutationsByDedupeKey(`inspection_edit:${params.inspectionId}`);
  const pendingTimestamps = await getOfflineMutationsByDedupeKey(`inspection_timestamp:${params.inspectionId}`);
  const allAccountMutations = await getAllOfflineMutations(params.accountId);
  const pendingFollowups = allAccountMutations.filter(
    (m) => m.kind === 'inspection_followup' && m.dedupeKey?.startsWith(`inspection_followup:${params.inspectionId}:`),
  );
  const pendingMedia = await getOfflineMediaByParent(params.inspectionId);
  for (const media of pendingMedia) {
    revokeCachedBlobUrl(media.id);
    await deleteOfflineMedia(media.id);
  }
  for (const m of [...pendingUpserts, ...pendingEdits, ...pendingTimestamps, ...pendingFollowups]) {
    await deleteOfflineMutation(m.id);
  }
  // If the inspection only ever existed in the local offline queue, no server delete is needed.
  if (pendingUpserts.length > 0) {
    const cached = await getCachedAccountInspections(params.accountId);
    await cacheAccountInspections(
      params.accountId,
      cached.filter((i) => i.id !== params.inspectionId),
    );
    notifyOfflineSyncChange();
    return;
  }

  // Update cached inspection list immediately.
  const cached = await getCachedAccountInspections(params.accountId);
  await cacheAccountInspections(
    params.accountId,
    cached.filter((i) => i.id !== params.inspectionId),
  );

  // Queue server delete so even if the row already existed on Supabase it gets deleted.
  await upsertMutation({
    accountId: params.accountId,
    kind: 'inspection_delete',
    dedupeKey: `inspection_delete:${params.inspectionId}`,
    priority: 42,
    recordId: params.inspectionId,
    payload: { inspectionId: params.inspectionId },
    label: `Delete inspection${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

export async function enqueueInspectionFollowup(params: {
  accountId: string;
  inspectionId: string;
  questionId: string;
  done: boolean;
  facilityName?: string;
}): Promise<OfflineMutationEntry> {
  return upsertMutation({
    accountId: params.accountId,
    kind: 'inspection_followup',
    dedupeKey: `inspection_followup:${params.inspectionId}:${params.questionId}`,
    priority: 40,
    dependsOnRecordId: params.inspectionId,
    payload: {
      inspectionId: params.inspectionId,
      questionId: params.questionId,
      done: params.done,
    },
    label: `Finding check-off${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

export async function enqueueFacilitySurveyData(params: {
  accountId: string;
  facilityId: string;
  facilityName: string;
  surveyTypeId: string;
  surveyTypeName: string;
  userId: string;
  /**
   * `photos` lists the photos a save adds (unioned with the stored ones, never
   * replacing them); base64 photos are uploaded to storage on replay.
   * `keep_value` marks a photo-only save that must not change the value.
   */
  entries: QueuedSurveyDataEntry[];
}): Promise<OfflineMutationEntry> {
  const payload: Record<string, unknown> = { ...params };
  return upsertMutation({
    accountId: params.accountId,
    userId: params.userId,
    kind: 'facility_survey_data_upsert',
    dedupeKey: `custom_survey:${params.facilityId}:${params.surveyTypeId}`,
    priority: 25,
    payload,
    label: `${params.surveyTypeName} · ${params.facilityName}`,
    // A later save for the same facility + survey type (e.g. the regular form
    // after a hands-free capture) must not drop the earlier save's photos.
    mergePayload: (existingPayload) => mergeQueuedSurveyDataPayload(existingPayload, payload),
  });
}

// ============================================================================
// Survey photos in Supabase Storage (private `survey-photos` bucket)
// ============================================================================

export const SURVEY_PHOTOS_BUCKET = 'survey-photos';

/** `<account_id>/<facility_id>/<photo_id>.jpg`; the storage policies key off the account segment. */
export function surveyPhotoStoragePath(accountId: string, facilityId: string, photoId: string): string {
  return `${accountId}/${facilityId}/${photoId}.jpg`;
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  const match = /^data:([^;,]*)((?:;[^;,]*)*?);base64,(.*)$/s.exec(dataUrl);
  if (!match) return null;
  try {
    const binary = atob(match[3]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: match[1] || 'image/jpeg' });
  } catch {
    return null;
  }
}

function isStorageDuplicateError(err: unknown): boolean {
  const candidate = err as { statusCode?: unknown; status?: unknown; message?: unknown } | null;
  if (!candidate) return false;
  if (String(candidate.statusCode ?? '') === '409' || candidate.status === 409) return true;
  return /already exists|duplicate/i.test(String(candidate.message ?? ''));
}

/**
 * Upload the base64 photos in `photos` to the `survey-photos` bucket and
 * return the list with each uploaded photo stored as `{ id, path, ... }`
 * (no base64). Photos already uploaded, or without an id, pass through.
 *
 * Network and auth failures throw, so the caller queues or retries the save.
 * Any other failure (most likely the bucket migration has not been applied
 * yet, or a storage policy refused the write) logs a warning and keeps the
 * remaining photos as base64, exactly as before: saving a survey never fails
 * because of storage.
 */
export async function uploadSurveyPhotos(
  photos: unknown,
  target: { accountId: string; facilityId: string },
): Promise<SurveyPhotoEntry[]> {
  const list: SurveyPhotoEntry[] = Array.isArray(photos)
    ? photos.filter((p): p is SurveyPhotoEntry => !!p && typeof p === 'object')
    : [];
  if (!target.accountId || !target.facilityId) return list;

  const result: SurveyPhotoEntry[] = [];
  let storageUnavailable = false;
  for (const photo of list) {
    const dataUrl = typeof photo.url === 'string' && photo.url.startsWith('data:') ? photo.url : null;
    const blob = !storageUnavailable && photo.id && dataUrl && !isUploadedSurveyPhoto(photo)
      ? dataUrlToBlob(dataUrl)
      : null;
    if (!blob) {
      result.push(photo);
      continue;
    }

    const path = surveyPhotoStoragePath(target.accountId, target.facilityId, String(photo.id));
    let uploadError: unknown = null;
    try {
      const { error } = await supabase.storage
        .from(SURVEY_PHOTOS_BUCKET)
        .upload(path, blob, { contentType: blob.type || 'image/jpeg' });
      uploadError = error;
    } catch (err) {
      uploadError = err;
    }

    // A retry after a partly finished save finds the object already there.
    if (!uploadError || isStorageDuplicateError(uploadError)) {
      const { url: _inline, ...rest } = photo; // eslint-disable-line @typescript-eslint/no-unused-vars
      result.push({ ...rest, path });
      continue;
    }
    if (isOfflineOrNetworkError(uploadError) || isAuthError(uploadError)) throw uploadError;

    storageUnavailable = true;
    console.warn(
      `[survey-photos] Upload to the "${SURVEY_PHOTOS_BUCKET}" bucket failed; keeping photos inline as base64. ` +
        'Has the survey_photos_storage migration been applied?',
      errorMessage(uploadError),
    );
    result.push(photo);
  }
  return result;
}

const surveyPhotoUrlCache = new Map<string, { url: string; expiresAt: number }>();
const SURVEY_PHOTO_URL_TTL_SECONDS = 3600;
const SURVEY_PHOTO_URL_CACHE_MS = 10 * 60 * 1000;

/**
 * Image src for a stored survey photo: a briefly cached signed URL for photos
 * in storage, or the inline base64 data URL for legacy photos.
 */
export async function getSurveyPhotoSrc(photo: SurveyPhotoEntry | null | undefined): Promise<string | null> {
  if (!photo) return null;
  const inline = typeof photo.url === 'string' && photo.url ? photo.url : null;
  if (!isUploadedSurveyPhoto(photo)) return inline;

  const path = photo.path as string;
  const cached = surveyPhotoUrlCache.get(path);
  if (cached && cached.expiresAt > Date.now()) return cached.url;
  try {
    const { data, error } = await supabase.storage
      .from(SURVEY_PHOTOS_BUCKET)
      .createSignedUrl(path, SURVEY_PHOTO_URL_TTL_SECONDS);
    if (error || !data?.signedUrl) throw error ?? new Error('No signed URL returned');
    surveyPhotoUrlCache.set(path, { url: data.signedUrl, expiresAt: Date.now() + SURVEY_PHOTO_URL_CACHE_MS });
    return data.signedUrl;
  } catch (err) {
    console.warn('[survey-photos] Could not sign photo URL:', errorMessage(err));
    return inline;
  }
}

export async function enqueueLdarSurveySave(params: {
  accountId: string;
  userId?: string | null;
  facilityId: string;
  facilityName: string;
  surveyId: string;
  payload: Record<string, unknown>;
  snapshotSurvey: LDARSurvey;
  sessionLeakIds?: string[];
  facilityPatch?: Partial<Facility>;
  isNewOfflineRecord?: boolean;
}): Promise<OfflineMutationEntry> {
  // Update cached surveys immediately
  const cached = await getCachedAccountLdarSurveys(params.accountId);
  await cacheAccountLdarSurveys(params.accountId, [
    params.snapshotSurvey,
    ...cached.filter((s) => s.id !== params.surveyId),
  ]);

  if (params.facilityPatch) {
    await patchOfflineFacility(params.facilityId, params.facilityPatch);
  }

  const sessionLeakIds = Array.isArray(params.sessionLeakIds) ? params.sessionLeakIds : [];

  // Bind any inline leaks queued earlier in this offline survey session to `surveyId`
  // so they carry `survey_id` and `dependsOnRecordId` when Phase A replays (priority 20 -> 25).
  if (sessionLeakIds.length > 0) {
    const leakIdSet = new Set(sessionLeakIds);
    const cachedLeaks = await getCachedAccountLdarLeaks(params.accountId);
    let leaksChanged = false;
    const updatedCachedLeaks = cachedLeaks.map((l) => {
      if (leakIdSet.has(l.id) && l.survey_id !== params.surveyId) {
        leaksChanged = true;
        return { ...l, survey_id: params.surveyId };
      }
      return l;
    });
    if (leaksChanged) {
      await cacheAccountLdarLeaks(params.accountId, updatedCachedLeaks);
    }

    for (const leakId of sessionLeakIds) {
      const pendingLeakMutations = await getOfflineMutationsByDedupeKey(`ldar_leak:${leakId}`);
      for (const lm of pendingLeakMutations) {
        const prevInnerPayload = (lm.payload?.payload as Record<string, unknown>) || {};
        const prevSnapshot = lm.payload?.snapshotLeak as LDARLeak | undefined;
        await putOfflineMutation({
          ...lm,
          dependsOnRecordId: params.surveyId,
          payload: {
            ...lm.payload,
            payload: { ...prevInnerPayload, survey_id: params.surveyId },
            ...(prevSnapshot ? { snapshotLeak: { ...prevSnapshot, survey_id: params.surveyId } } : {}),
          },
          updatedAt: Date.now(),
        });
      }
    }
  }

  const existingUpserts = await getOfflineMutationsByDedupeKey(`ldar_survey:${params.surveyId}`);
  const wasNewOffline =
    existingUpserts.length > 0
      ? Boolean(existingUpserts[0].payload?.isNewOfflineRecord)
      : Boolean(params.isNewOfflineRecord);

  return upsertMutation({
    accountId: params.accountId,
    userId: params.userId,
    kind: 'ldar_survey_upsert',
    dedupeKey: `ldar_survey:${params.surveyId}`,
    priority: 20,
    recordId: params.surveyId,
    payload: {
      surveyId: params.surveyId,
      facilityId: params.facilityId,
      payload: { ...params.payload, id: params.surveyId },
      snapshotSurvey: params.snapshotSurvey,
      sessionLeakIds,
      facilityPatch: params.facilityPatch ?? null,
      isNewOfflineRecord: wasNewOffline,
    },
    label: `LDAR Survey · ${params.facilityName} (${params.snapshotSurvey.status === 'completed' ? 'Completed' : 'Draft'})`,
  });
}

export async function enqueueLdarSurveyDelete(params: {
  accountId: string;
  surveyId: string;
  facilityName?: string;
}): Promise<void> {
  const pendingUpserts = await getOfflineMutationsByDedupeKey(`ldar_survey:${params.surveyId}`);
  const wasCreatedOfflineOnly =
    pendingUpserts.length > 0 &&
    pendingUpserts.every((m) => m.payload?.isNewOfflineRecord === true);

  for (const m of pendingUpserts) {
    await deleteOfflineMutation(m.id);
  }

  // Also cancel any queued route stop completion depending on this deleted survey
  const allMutations = await getAllOfflineMutations(params.accountId);
  for (const m of allMutations) {
    if (m.kind === 'route_ldar_stop_complete' && m.dependsOnRecordId === params.surveyId) {
      await deleteOfflineMutation(m.id);
    }
  }

  const pendingMedia = await getAllPendingLdarMedia(params.accountId);
  for (const media of pendingMedia) {
    if (media.recordTable === 'ldar_surveys' && media.recordId === params.surveyId) {
      await removeQueuedLdarMedia(media.id);
    }
  }

  const cached = await getCachedAccountLdarSurveys(params.accountId);
  await cacheAccountLdarSurveys(
    params.accountId,
    cached.filter((s) => s.id !== params.surveyId),
  );

  if (wasCreatedOfflineOnly) {
    notifyOfflineSyncChange();
    return;
  }

  await upsertMutation({
    accountId: params.accountId,
    kind: 'ldar_survey_delete',
    dedupeKey: `ldar_survey_delete:${params.surveyId}`,
    priority: 42,
    recordId: params.surveyId,
    payload: { surveyId: params.surveyId },
    label: `Delete LDAR Survey${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

export async function enqueueLdarLeakSave(params: {
  accountId: string;
  userId?: string | null;
  facilityId: string;
  facilityName?: string;
  leakId: string;
  surveyId?: string | null;
  payload: Record<string, unknown>;
  snapshotLeak: LDARLeak;
}): Promise<OfflineMutationEntry> {
  const cached = await getCachedAccountLdarLeaks(params.accountId);
  await cacheAccountLdarLeaks(params.accountId, [
    params.snapshotLeak,
    ...cached.filter((l) => l.id !== params.leakId),
  ]);

  return upsertMutation({
    accountId: params.accountId,
    userId: params.userId,
    kind: 'ldar_leak_upsert',
    dedupeKey: `ldar_leak:${params.leakId}`,
    priority: 25,
    dependsOnRecordId: params.surveyId ?? null,
    recordId: params.leakId,
    payload: {
      leakId: params.leakId,
      facilityId: params.facilityId,
      payload: { ...params.payload, id: params.leakId },
      snapshotLeak: params.snapshotLeak,
    },
    label: `LDAR Leak ${params.snapshotLeak.leak_tag_id}${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

export async function enqueueLdarLeakDelete(params: {
  accountId: string;
  leakId: string;
  leakTagId?: string;
}): Promise<void> {
  const pendingUpserts = await getOfflineMutationsByDedupeKey(`ldar_leak:${params.leakId}`);
  for (const m of pendingUpserts) {
    await deleteOfflineMutation(m.id);
  }
  const pendingMedia = await getAllPendingLdarMedia(params.accountId);
  for (const media of pendingMedia) {
    if (media.recordId === params.leakId) {
      await removeQueuedLdarMedia(media.id);
    }
  }
  const cached = await getCachedAccountLdarLeaks(params.accountId);
  await cacheAccountLdarLeaks(
    params.accountId,
    cached.filter((l) => l.id !== params.leakId),
  );

  await upsertMutation({
    accountId: params.accountId,
    kind: 'ldar_leak_delete',
    dedupeKey: `ldar_leak_delete:${params.leakId}`,
    priority: 42,
    recordId: params.leakId,
    payload: { leakId: params.leakId },
    label: `Delete LDAR Leak${params.leakTagId ? ` ${params.leakTagId}` : ''}`,
  });
}

export async function enqueueRoutePlanStopComplete(params: {
  accountId: string;
  routePlanId: string;
  teamNumber: number;
  runId: string | null;
  facilityId: string;
  facilityName?: string;
  completed: boolean;
  occurredAt: string;
  requestId: string;
  source?: string;
  plannedStops?: Array<{
    facility_id: string;
    facility_name: string;
    planned_day: number;
    planned_position: number;
  }>;
}): Promise<OfflineMutationEntry> {
  return upsertMutation({
    accountId: params.accountId,
    kind: 'route_plan_stop_complete',
    dedupeKey: `route_plan_stop:${params.routePlanId}:${params.teamNumber}:${params.facilityId}`,
    priority: 50,
    payload: { ...params },
    label: `Route stop ${params.completed ? 'completed' : 'reopened'}${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

export async function enqueueRouteInspectionStopComplete(params: {
  accountId: string;
  runId: string;
  facilityId: string;
  facilityName?: string;
  source: 'inspection' | 'manual_internal' | 'manual_external';
  sourceRecordId: string;
  requestId: string;
}): Promise<OfflineMutationEntry> {
  return upsertMutation({
    accountId: params.accountId,
    kind: 'route_inspection_stop_complete',
    dedupeKey: `route_insp_stop:${params.runId}:${params.facilityId}:${params.sourceRecordId}`,
    priority: 50,
    dependsOnRecordId: params.source === 'inspection' ? params.sourceRecordId : null,
    payload: { ...params },
    label: `Route inspection stop${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

export async function enqueueManualInspectionCompletion(params: {
  accountId: string;
  facilityId: string;
  facilityName?: string;
  completionType: 'internal' | 'external';
  evidenceRequestId: string;
  runId?: string | null;
  stopRequestId?: string | null;
}): Promise<OfflineMutationEntry> {
  return upsertMutation({
    accountId: params.accountId,
    kind: 'route_manual_inspection_complete',
    dedupeKey: `manual_insp:${params.facilityId}:${params.completionType}`,
    priority: 48,
    payload: { ...params },
    label: `Manual completion (${params.completionType})${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

export async function enqueueRouteLdarStopComplete(params: {
  accountId: string;
  runId: string;
  facilityId: string;
  facilityName?: string;
  surveyId: string;
  requestId: string;
}): Promise<OfflineMutationEntry> {
  return upsertMutation({
    accountId: params.accountId,
    kind: 'route_ldar_stop_complete',
    dedupeKey: `route_ldar_stop:${params.runId}:${params.facilityId}:${params.surveyId}`,
    priority: 50,
    dependsOnRecordId: params.surveyId,
    payload: { ...params },
    label: `LDAR route stop${params.facilityName ? ` · ${params.facilityName}` : ''}`,
  });
}

// ============================================================================
// Enqueue Helpers — Images & PDF Media Upload Queue
// ============================================================================

function revokeCachedBlobUrl(mediaId: string): void {
  const existing = mediaBlobUrlCache.get(mediaId);
  if (existing) {
    try {
      URL.revokeObjectURL(existing);
    } catch {
      // ignore
    }
    mediaBlobUrlCache.delete(mediaId);
  }
}

export async function getQueuedMediaBlobUrl(mediaId: string): Promise<string | null> {
  if (!mediaId) return null;
  const cached = mediaBlobUrlCache.get(mediaId);
  if (cached) return cached;

  const entry = await getOfflineMedia(mediaId);
  if (!entry?.blob) return null;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;

  const url = URL.createObjectURL(entry.blob);
  mediaBlobUrlCache.set(mediaId, url);
  return url;
}

export async function isMediaQueuedLocally(mediaId: string): Promise<boolean> {
  if (!mediaId) return false;
  const entry = await getOfflineMedia(mediaId);
  return Boolean(entry && entry.kind !== 'inspection_photo_delete');
}

export async function getQueuedInspectionPhotosForInspection(
  inspectionId: string,
): Promise<InspectionPhoto[]> {
  if (!inspectionId) return [];
  const entries = await getOfflineMediaByParent(inspectionId);
  return entries
    .filter((e) => e.kind === 'inspection_photo')
    .map((e) => ({
      id: e.id,
      inspection_id: inspectionId,
      question_id: e.questionId || '',
      photo_url: e.storagePath,
      file_name: e.fileName,
      file_size: e.fileSize,
      created_at: (e.metadata?.createdAtIso as string) || new Date(e.createdAt).toISOString(),
    }));
}

export async function getQueuedSignageForInspection(
  inspectionId: string,
): Promise<{ entry: OfflineMediaEntry; photo: InspectionPhoto; previewUrl: string | null } | null> {
  if (!inspectionId) return null;
  const entries = await getOfflineMediaByParent(inspectionId);
  const signage = entries
    .filter((e) => e.kind === 'inspection_signage')
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (!signage) return null;

  const previewUrl = await getQueuedMediaBlobUrl(signage.id);
  const photo: InspectionPhoto = {
    id: signage.id,
    inspection_id: inspectionId,
    question_id: FACILITY_SIGNAGE_QUESTION_ID,
    photo_url: signage.storagePath,
    file_name: signage.fileName,
    file_size: signage.fileSize,
    created_at: (signage.metadata?.createdAtIso as string) || new Date(signage.createdAt).toISOString(),
  };
  return { entry: signage, photo, previewUrl };
}

export async function enqueueInspectionPhoto(params: {
  accountId: string;
  facilityId: string;
  facilityName?: string;
  inspectionId: string;
  questionId: string;
  eventId?: string | null;
  fileName: string;
  fileSize: number;
  blob: Blob;
  createdAtIso: string;
}): Promise<{ photo: InspectionPhoto; previewUrl: string | null }> {
  const photoId = generateOfflineUuid();
  const storagePath = `${params.inspectionId}/${params.questionId}/${photoId}.jpg`;
  const now = Date.now();

  const entry: OfflineMediaEntry = {
    id: photoId,
    accountId: params.accountId,
    facilityId: params.facilityId,
    kind: 'inspection_photo',
    parentRecordId: params.inspectionId,
    questionId: params.questionId,
    eventId: params.eventId ?? null,
    storageBucket: 'inspection-photos',
    storagePath,
    fileName: params.fileName || 'photo.jpg',
    mimeType: params.blob.type || 'image/jpeg',
    fileSize: params.fileSize || params.blob.size,
    blob: params.blob,
    metadata: { createdAtIso: params.createdAtIso },
    label: `Inspection photo · ${params.facilityName || params.fileName}`,
    status: 'pending',
    retries: 0,
    nextRetryAt: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };

  await putOfflineMedia(entry);
  const previewUrl = await getQueuedMediaBlobUrl(photoId);
  notifyOfflineSyncChange();
  requestBackgroundSync();

  const photo: InspectionPhoto = {
    id: photoId,
    inspection_id: params.inspectionId,
    question_id: params.questionId,
    photo_url: storagePath,
    file_name: entry.fileName,
    file_size: entry.fileSize,
    created_at: params.createdAtIso,
  };

  return { photo, previewUrl };
}

export async function enqueueInspectionSignage(params: {
  accountId: string;
  facilityId?: string;
  inspectionId: string;
  blob: Blob;
  replaceOldPhotoId?: string | null;
  replaceOldPhotoUrl?: string | null;
}): Promise<{ photo: InspectionPhoto; previewUrl: string | null }> {
  // Replace any previously queued unsynced signage for this inspection.
  const existing = await getOfflineMediaByParent(params.inspectionId);
  let preservedOldPhotoId = params.replaceOldPhotoId ?? null;
  let preservedOldPhotoUrl = params.replaceOldPhotoUrl ?? null;

  for (const item of existing) {
    if (item.kind === 'inspection_signage') {
      if (!preservedOldPhotoId && typeof item.metadata?.replaceOldPhotoId === 'string') {
        preservedOldPhotoId = item.metadata.replaceOldPhotoId;
        preservedOldPhotoUrl = (item.metadata.replaceOldPhotoUrl as string) || null;
      }
      revokeCachedBlobUrl(item.id);
      await deleteOfflineMedia(item.id);
    }
  }

  const photoId = generateOfflineUuid();
  const storagePath = `${params.inspectionId}/${FACILITY_SIGNAGE_QUESTION_ID}/${photoId}.jpg`;
  const createdAtIso = new Date().toISOString();
  const now = Date.now();

  const entry: OfflineMediaEntry = {
    id: photoId,
    accountId: params.accountId,
    facilityId: params.facilityId || '',
    kind: 'inspection_signage',
    parentRecordId: params.inspectionId,
    questionId: FACILITY_SIGNAGE_QUESTION_ID,
    storageBucket: 'inspection-photos',
    storagePath,
    fileName: 'facility-signage.jpg',
    mimeType: 'image/jpeg',
    fileSize: params.blob.size,
    blob: params.blob,
    metadata: {
      createdAtIso,
      replaceOldPhotoId: preservedOldPhotoId,
      replaceOldPhotoUrl: preservedOldPhotoUrl,
    },
    label: 'Facility signage photo',
    status: 'pending',
    retries: 0,
    nextRetryAt: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };

  await putOfflineMedia(entry);
  const previewUrl = await getQueuedMediaBlobUrl(photoId);
  notifyOfflineSyncChange();
  requestBackgroundSync();

  return {
    photo: {
      id: photoId,
      inspection_id: params.inspectionId,
      question_id: FACILITY_SIGNAGE_QUESTION_ID,
      photo_url: storagePath,
      file_name: 'facility-signage.jpg',
      file_size: params.blob.size,
      created_at: createdAtIso,
    },
    previewUrl,
  };
}

/**
 * Deletes a photo offline:
 * - If the photo is still only in the local upload queue, removes it right away.
 * - If it was already synced on Supabase, queues a remote delete for reconnect.
 */
export async function enqueueInspectionPhotoDelete(params: {
  accountId: string;
  facilityId: string;
  inspectionId: string;
  photoId: string;
  storagePath: string;
  fileName?: string;
}): Promise<{ removedLocallyOnly: boolean }> {
  const existing = await getOfflineMedia(params.photoId);
  if (existing && existing.kind === 'inspection_photo') {
    revokeCachedBlobUrl(params.photoId);
    await deleteOfflineMedia(params.photoId);
    notifyOfflineSyncChange();
    return { removedLocallyOnly: true };
  }

  const now = Date.now();
  const entry: OfflineMediaEntry = {
    id: `del_${params.photoId}`,
    accountId: params.accountId,
    facilityId: params.facilityId,
    kind: 'inspection_photo_delete',
    parentRecordId: params.inspectionId,
    storageBucket: 'inspection-photos',
    storagePath: params.storagePath,
    fileName: params.fileName || 'photo.jpg',
    mimeType: '',
    fileSize: 0,
    metadata: { targetPhotoId: params.photoId },
    label: `Delete photo · ${params.fileName || params.photoId.slice(0, 8)}`,
    status: 'pending',
    retries: 0,
    nextRetryAt: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  await putOfflineMedia(entry);
  notifyOfflineSyncChange();
  requestBackgroundSync();
  return { removedLocallyOnly: false };
}

export async function enqueueSpccPlanPdfUpload(params: {
  accountId: string;
  facilityId: string;
  facilityName: string;
  spccPlanId?: string | null;
  bermIndex: number;
  storagePath: string;
  peStampDate: string;
  fileName: string;
  blob: Blob;
}): Promise<OfflineMediaEntry> {
  const id = generateOfflineUuid();
  const now = Date.now();
  const entry: OfflineMediaEntry = {
    id,
    accountId: params.accountId,
    facilityId: params.facilityId,
    kind: 'spcc_plan_pdf',
    parentRecordId: params.spccPlanId || params.facilityId,
    storageBucket: 'spcc-plans',
    storagePath: params.storagePath,
    fileName: params.fileName,
    mimeType: 'application/pdf',
    fileSize: params.blob.size,
    blob: params.blob,
    metadata: {
      spccPlanId: params.spccPlanId ?? null,
      facilityId: params.facilityId,
      peStampDate: params.peStampDate,
      bermIndex: params.bermIndex,
    },
    label: `SPCC Plan PDF · ${params.facilityName}`,
    status: 'pending',
    retries: 0,
    nextRetryAt: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  await putOfflineMedia(entry);
  notifyOfflineSyncChange();
  requestBackgroundSync();
  return entry;
}

export async function enqueueLdarSitePlanPdfUpload(params: {
  accountId: string;
  facilityId: string;
  facilityName: string;
  storagePath: string;
  fileName: string;
  blob: Blob;
  completedBy?: string | null;
  uploadedAt: string;
  existingCompletedAt?: string | null;
  existingCompletedBy?: string | null;
}): Promise<OfflineMediaEntry> {
  // Deduplicate any previously queued LDAR site plan PDF upload for this facility.
  const existingMedia = await getOfflineMediaByParent(params.facilityId);
  for (const prev of existingMedia) {
    if (prev.kind === 'ldar_site_plan_pdf') {
      revokeCachedBlobUrl(prev.id);
      await deleteOfflineMedia(prev.id);
    }
  }

  const id = generateOfflineUuid();
  const now = Date.now();
  const completedAt = params.existingCompletedAt ?? params.uploadedAt;
  const completedBy = params.existingCompletedBy ?? params.completedBy ?? null;
  const entry: OfflineMediaEntry = {
    id,
    accountId: params.accountId,
    facilityId: params.facilityId,
    kind: 'ldar_site_plan_pdf',
    parentRecordId: params.facilityId,
    storageBucket: 'ldar-site-plans',
    storagePath: params.storagePath,
    fileName: params.fileName,
    mimeType: 'application/pdf',
    fileSize: params.blob.size,
    blob: params.blob,
    metadata: {
      facilityId: params.facilityId,
      fileName: params.fileName,
      uploadedAt: params.uploadedAt,
      completedAt,
      completedBy,
    },
    label: `LDAR Site Plan PDF · ${params.facilityName}`,
    status: 'pending',
    retries: 0,
    nextRetryAt: 0,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  await putOfflineMedia(entry);
  const previewUrl = await getQueuedMediaBlobUrl(id);
  await patchOfflineFacility(params.facilityId, {
    ldar_site_plan_url: previewUrl ?? `offline://ldar-site-plan/${id}`,
    ldar_site_plan_filename: params.fileName,
    ldar_site_plan_uploaded_at: params.uploadedAt,
    ldar_site_plan_completed: true,
    ldar_site_plan_completed_at: completedAt,
    ldar_site_plan_completed_by: completedBy,
    ldar_site_plan_source_page: null,
    ldar_observation_path_data: null,
  });
  notifyOfflineSyncChange();
  requestBackgroundSync();
  return entry;
}

// ============================================================================
// Local Overlay Mergers (Keep UI consistent across refreshes before sync finishes)
// ============================================================================

export async function mergeFacilitiesWithOfflineQueue(
  accountId: string,
  facilities: Facility[],
): Promise<Facility[]> {
  if (!accountId) return facilities;
  const [mutations, media] = await Promise.all([
    getAllOfflineMutations(accountId),
    getAllOfflineMedia(accountId),
  ]);
  const pendingLdarSitePlans = media.filter((m) => m.kind === 'ldar_site_plan_pdf');
  if (mutations.length === 0 && pendingLdarSitePlans.length === 0) return facilities;

  const byId = new Map<string, Facility>(facilities.map((f) => [f.id, { ...f }]));
  for (const m of mutations) {
    if (m.kind === 'facility_create') {
      const created = m.payload.facility as Facility | undefined;
      if (created && !byId.has(created.id)) {
        byId.set(created.id, created);
      }
    } else if (m.kind === 'facility_patch') {
      const facId = m.payload.facilityId as string;
      const patch = m.payload.patch as Partial<Facility> | undefined;
      const target = byId.get(facId);
      if (target && patch) {
        byId.set(facId, { ...target, ...patch });
      }
    } else if (m.kind === 'ldar_survey_upsert') {
      const facId = m.payload.facilityId as string;
      const patch = m.payload.facilityPatch as Partial<Facility> | null | undefined;
      const target = byId.get(facId);
      if (target && patch) {
        byId.set(facId, { ...target, ...patch });
      }
    } else if (m.kind === 'route_manual_inspection_complete') {
      const facId = m.payload.facilityId as string;
      const completionType = m.payload.completionType as 'internal' | 'external';
      const target = byId.get(facId);
      if (target) {
        byId.set(facId, {
          ...target,
          spcc_completion_type: completionType,
          spcc_inspection_date: new Date(m.createdAt).toISOString().slice(0, 10),
        });
      }
    }
  }
  for (const planMedia of pendingLdarSitePlans) {
    const target = byId.get(planMedia.facilityId);
    if (target) {
      const previewUrl = await getQueuedMediaBlobUrl(planMedia.id);
      const uploadedAt =
        (planMedia.metadata?.uploadedAt as string) || new Date(planMedia.createdAt).toISOString();
      byId.set(planMedia.facilityId, {
        ...target,
        ldar_site_plan_url: previewUrl ?? target.ldar_site_plan_url ?? `offline://ldar-site-plan/${planMedia.id}`,
        ldar_site_plan_filename: planMedia.fileName,
        ldar_site_plan_uploaded_at: uploadedAt,
        ldar_site_plan_completed: true,
        ldar_site_plan_completed_at:
          (planMedia.metadata?.completedAt as string) || target.ldar_site_plan_completed_at || uploadedAt,
        ldar_site_plan_completed_by:
          (planMedia.metadata?.completedBy as string | null) ?? target.ldar_site_plan_completed_by ?? null,
        ldar_site_plan_source_page: null,
        ldar_observation_path_data: null,
      });
    }
  }
  return Array.from(byId.values());
}

export async function mergeInspectionsWithOfflineQueue(
  accountId: string,
  inspections: Inspection[],
): Promise<Inspection[]> {
  if (!accountId) return inspections;
  const mutations = await getAllOfflineMutations(accountId);
  if (mutations.length === 0) return inspections;

  const byId = new Map<string, Inspection>(inspections.map((i) => [i.id, { ...i }]));
  for (const m of mutations) {
    if (m.kind === 'inspection_upsert') {
      const snap = m.payload.snapshotInspection as Inspection | undefined;
      if (snap) byId.set(snap.id, snap);
    } else if (m.kind === 'inspection_edit') {
      const id = m.payload.inspectionId as string;
      const target = byId.get(id);
      if (target) {
        byId.set(id, {
          ...target,
          responses: (m.payload.responses as InspectionResponse[]) ?? target.responses,
          flagged_items_count: (m.payload.flaggedCount as number) ?? target.flagged_items_count,
          actions_count: (m.payload.actionsCount as number) ?? target.actions_count,
          edit_count: (m.payload.editCount as number) ?? target.edit_count,
          last_edited_at: (m.payload.editedAt as string) ?? target.last_edited_at,
        });
      }
    } else if (m.kind === 'inspection_timestamp') {
      const id = m.payload.inspectionId as string;
      const target = byId.get(id);
      if (target) {
        byId.set(id, {
          ...target,
          manual_timestamp: (m.payload.manualTimestamp as string | null) ?? null,
        });
      }
    } else if (m.kind === 'inspection_delete') {
      const id = m.payload.inspectionId as string;
      byId.delete(id);
    }
  }

  return Array.from(byId.values()).sort(
    (a, b) => new Date(b.conducted_at).getTime() - new Date(a.conducted_at).getTime(),
  );
}

export async function mergeSpccPlansWithOfflineQueue(
  accountId: string,
  plans: SPCCPlan[],
): Promise<SPCCPlan[]> {
  if (!accountId) return plans;
  const mutations = await getAllOfflineMutations(accountId);
  const planPatches = mutations.filter((m) => m.kind === 'spcc_plan_patch');
  if (planPatches.length === 0) return plans;

  const byId = new Map<string, SPCCPlan>(plans.map((p) => [p.id, { ...p }]));
  for (const m of planPatches) {
    const id = m.payload.planId as string;
    const patch = m.payload.patch as Partial<SPCCPlan> | undefined;
    const target = byId.get(id);
    if (target && patch) {
      byId.set(id, { ...target, ...patch });
    }
  }
  return Array.from(byId.values());
}

export async function mergeLdarSurveysWithOfflineQueue(
  accountId: string,
  surveys: LDARSurvey[],
  facilityId?: string,
): Promise<LDARSurvey[]> {
  if (!accountId) return surveys;
  const mutations = await getAllOfflineMutations(accountId);
  const relevant = mutations.filter(
    (m) => m.kind === 'ldar_survey_upsert' || m.kind === 'ldar_survey_delete',
  );
  if (relevant.length === 0) return surveys;

  const byId = new Map<string, LDARSurvey>(surveys.map((s) => [s.id, { ...s }]));
  for (const m of relevant) {
    if (m.kind === 'ldar_survey_upsert') {
      const snap = m.payload.snapshotSurvey as LDARSurvey | undefined;
      if (!snap) continue;
      if (facilityId && snap.facility_id !== facilityId) continue;
      byId.set(snap.id, snap);
    } else if (m.kind === 'ldar_survey_delete') {
      byId.delete(m.payload.surveyId as string);
    }
  }
  return Array.from(byId.values()).sort((a, b) => b.survey_date.localeCompare(a.survey_date));
}

export async function mergeLdarLeaksWithOfflineQueue(
  accountId: string,
  leaks: LDARLeak[],
  facilityId?: string,
): Promise<LDARLeak[]> {
  if (!accountId) return leaks;
  const mutations = await getAllOfflineMutations(accountId);
  const relevant = mutations.filter(
    (m) => m.kind === 'ldar_leak_upsert' || m.kind === 'ldar_leak_delete',
  );
  if (relevant.length === 0) return leaks;

  const byId = new Map<string, LDARLeak>(leaks.map((l) => [l.id, { ...l }]));
  for (const m of relevant) {
    if (m.kind === 'ldar_leak_upsert') {
      const snap = m.payload.snapshotLeak as LDARLeak | undefined;
      if (!snap) continue;
      if (facilityId && snap.facility_id !== facilityId) continue;
      byId.set(snap.id, snap);
    } else if (m.kind === 'ldar_leak_delete') {
      byId.delete(m.payload.leakId as string);
    }
  }
  return Array.from(byId.values()).sort((a, b) => b.detected_at.localeCompare(a.detected_at));
}

export async function mergeSurveyDataWithOfflineQueue(
  accountId: string,
  serverData: FacilitySurveyData[],
): Promise<FacilitySurveyData[]> {
  if (!accountId) return serverData;
  const mutations = await getAllOfflineMutations(accountId);
  const surveyMutations = mutations.filter((m) => m.kind === 'facility_survey_data_upsert');
  if (surveyMutations.length === 0) return serverData;

  const keyFor = (facId: string, typeId: string, fieldId: string) =>
    `${facId}:${typeId}:${fieldId}`;
  const byKey = new Map<string, FacilitySurveyData>(
    serverData.map((d) => [keyFor(d.facility_id, d.survey_type_id, d.field_id), d]),
  );

  for (const m of surveyMutations) {
    const facilityId = m.payload.facilityId as string;
    const surveyTypeId = m.payload.surveyTypeId as string;
    const userId = m.payload.userId as string;
    const entries = (m.payload.entries as QueuedSurveyDataEntry[]) || [];

    for (const entry of entries) {
      const k = keyFor(facilityId, surveyTypeId, entry.field_id);
      const existing = byKey.get(k);
      // Same rule the replay applies on the server: photos are added, the
      // value changes unless the save was photo-only.
      const applied = applyQueuedSurveyDataEntry(existing, entry);
      byKey.set(k, {
        id: existing?.id || entry.existingId || `offline-${k}`,
        facility_id: facilityId,
        survey_type_id: surveyTypeId,
        field_id: entry.field_id,
        value: applied.value,
        photos: applied.photos,
        completed_by: userId,
        completed_at: entry.completed_at,
        created_at: existing?.created_at || entry.completed_at,
        updated_at: entry.completed_at,
      });
    }
  }

  return Array.from(byKey.values());
}

// ============================================================================
// Sync Queue Inspection, Retry, Discard & Backup Export
// ============================================================================

export async function getTotalPendingOfflineCount(accountId?: string): Promise<number> {
  const [mutations, media, ldarMedia, legacy] = await Promise.all([
    getAllOfflineMutations(accountId),
    getAllOfflineMedia(accountId),
    getAllPendingLdarMedia(accountId),
    getSyncQueue(),
  ]);
  const linkedLdar = ldarMedia.filter((e) => Boolean(e.recordId));
  return mutations.length + media.length + linkedLdar.length + legacy.length;
}

async function getActionableOfflineCount(force = false): Promise<number> {
  const now = Date.now();
  const [mutations, media, ldarMedia, legacy] = await Promise.all([
    getAllOfflineMutations(),
    getAllOfflineMedia(),
    getAllPendingLdarMedia(),
    getSyncQueue(),
  ]);
  const actionableMutations = force
    ? mutations.length
    : mutations.filter((m) => m.status !== 'failed' && (!m.nextRetryAt || m.nextRetryAt <= now)).length;
  const actionableMedia = force
    ? media.length
    : media.filter((m) => m.status !== 'failed' && (!m.nextRetryAt || m.nextRetryAt <= now)).length;
  const actionableLdar = force
    ? ldarMedia.filter((e) => Boolean(e.recordId)).length
    : ldarMedia.filter((e) => Boolean(e.recordId) && e.status !== 'failed' && (!e.nextRetryAt || e.nextRetryAt <= now)).length;
  const actionableLegacy = force
    ? legacy.length
    : legacy.filter((e) => e.status !== 'failed').length;
  return actionableMutations + actionableMedia + actionableLdar + actionableLegacy;
}

export async function getOfflineQueueSummary(accountId?: string): Promise<OfflineQueueSummary> {
  const [mutations, media, ldarMedia, legacy] = await Promise.all([
    getAllOfflineMutations(accountId),
    getAllOfflineMedia(accountId),
    getAllPendingLdarMedia(accountId),
    getSyncQueue(),
  ]);

  const linkedLdar = ldarMedia.filter((e) => Boolean(e.recordId));

  const items: OfflineQueueItemSummary[] = [
    ...mutations.map((m): OfflineQueueItemSummary => ({
      id: m.id,
      source: 'mutation',
      kind: m.kind,
      label: m.label,
      accountId: m.accountId,
      status: m.status,
      retries: m.retries,
      lastError: m.lastError,
      createdAt: m.createdAt,
    })),
    ...media.map((m): OfflineQueueItemSummary => ({
      id: m.id,
      source: 'media',
      kind: m.kind,
      label: m.label,
      accountId: m.accountId,
      status: m.status === 'syncing' ? 'uploading' : m.status,
      retries: m.retries,
      lastError: m.lastError,
      createdAt: m.createdAt,
      fileSize: m.fileSize,
      fileName: m.fileName,
      previewMediaId: m.blob && m.mimeType.startsWith('image/') ? m.id : undefined,
    })),
    ...linkedLdar.map((e: PendingLdarMediaEntry): OfflineQueueItemSummary => ({
      id: e.id,
      source: 'ldar_media',
      kind: `ldar_${e.target}`,
      label: `LDAR ${e.target.replace('_', ' ')} · ${e.fileName}`,
      accountId: e.accountId,
      status: e.status ?? 'pending',
      retries: e.retries,
      lastError: e.lastError ?? null,
      createdAt: e.createdAt,
      fileSize: e.blob?.size,
      fileName: e.fileName,
    })),
    ...legacy.map((l: SyncQueueEntry): OfflineQueueItemSummary => ({
      id: l.id,
      source: 'legacy',
      kind: `${l.table}_${l.operation}`,
      label: `${l.table.replace('_', ' ')} ${l.operation}`,
      status: l.status ?? 'pending',
      retries: l.retries,
      lastError: l.lastError ?? null,
      createdAt: l.timestamp,
    })),
  ].sort((a, b) => a.createdAt - b.createdAt);

  const pendingForms = mutations.length + legacy.length;
  const pendingMedia = media.length + linkedLdar.length;
  const failedCount = items.filter((i) => i.status === 'failed').length;

  return {
    totalPending: items.length,
    pendingForms,
    pendingMedia,
    failedCount,
    isSyncing: isFlushing,
    authRequired,
    lastSyncCompletedAt,
    items,
  };
}

export async function retryOfflineItem(
  source: OfflineQueueItemSummary['source'],
  id: string,
): Promise<void> {
  if (source === 'mutation') {
    const all = await getAllOfflineMutations();
    const target = all.find((m) => m.id === id);
    if (target) {
      await putOfflineMutation({
        ...target,
        status: 'pending',
        retries: 0,
        nextRetryAt: 0,
        lastError: null,
        updatedAt: Date.now(),
      });
    }
  } else if (source === 'media') {
    const target = await getOfflineMedia(id);
    if (target) {
      await putOfflineMedia({
        ...target,
        status: 'pending',
        retries: 0,
        nextRetryAt: 0,
        lastError: null,
        updatedAt: Date.now(),
      });
    }
  } else if (source === 'ldar_media') {
    await retryFailedLdarMedia(id);
  } else if (source === 'legacy') {
    const all = await getSyncQueue();
    const target = all.find((e) => e.id === id);
    if (target) {
      await updateSyncQueueEntry({ ...target, retries: 0, status: 'pending', lastError: null });
    }
  }
  notifyOfflineSyncChange();
  if (!isOfflineNow()) {
    void flushAllOfflineQueues({ force: true });
  }
}

export async function retryAllFailedOfflineItems(): Promise<void> {
  const [mutations, media, legacy] = await Promise.all([
    getAllOfflineMutations(),
    getAllOfflineMedia(),
    getSyncQueue(),
  ]);
  const now = Date.now();
  for (const m of mutations) {
    if (m.status === 'failed' || m.retries > 0) {
      await putOfflineMutation({
        ...m,
        status: 'pending',
        retries: 0,
        nextRetryAt: 0,
        lastError: null,
        updatedAt: now,
      });
    }
  }
  for (const m of media) {
    if (m.status === 'failed' || m.retries > 0) {
      await putOfflineMedia({
        ...m,
        status: 'pending',
        retries: 0,
        nextRetryAt: 0,
        lastError: null,
        updatedAt: now,
      });
    }
  }
  for (const l of legacy) {
    if (l.status === 'failed' || l.retries > 0) {
      await updateSyncQueueEntry({ ...l, retries: 0, status: 'pending', lastError: null });
    }
  }
  await retryFailedLdarMedia();
  notifyOfflineSyncChange();
  if (!isOfflineNow()) {
    await flushAllOfflineQueues({ force: true });
  }
}

export async function discardOfflineItem(
  source: OfflineQueueItemSummary['source'],
  id: string,
): Promise<void> {
  if (source === 'mutation') {
    await deleteOfflineMutation(id);
  } else if (source === 'media') {
    revokeCachedBlobUrl(id);
    await deleteOfflineMedia(id);
  } else if (source === 'ldar_media') {
    await removeQueuedLdarMedia(id);
  } else if (source === 'legacy') {
    await removeSyncQueueEntry(id);
  }
  notifyOfflineSyncChange();
}

export async function exportOfflineQueueBackupJson(accountId?: string): Promise<string> {
  const [mutations, media, ldarMedia, legacy] = await Promise.all([
    getAllOfflineMutations(accountId),
    getAllOfflineMedia(accountId),
    getAllPendingLdarMedia(accountId),
    getSyncQueue(),
  ]);

  const payload = {
    exportedAt: new Date().toISOString(),
    app: 'Survey-Route',
    accountId: accountId ?? null,
    mutations,
    media: media.map(({ blob: _blob, ...meta }) => ({
      ...meta,
      hasBlobInIndexedDB: Boolean(_blob),
    })),
    ldarMedia: ldarMedia.map(({ blob: _blob, ...meta }) => ({
      ...meta,
      hasBlobInIndexedDB: Boolean(_blob),
    })),
    legacyQueue: legacy,
  };
  return JSON.stringify(payload, null, 2);
}

// ============================================================================
// Dependency-Ordered Flush Engine (Auth Refresh -> Parents -> Media -> RPCs)
// ============================================================================

async function ensureFreshAuthSession(): Promise<'ok' | 'offline' | 'auth_required'> {
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) {
      if (isOfflineOrNetworkError(error)) return 'offline';
      return 'auth_required';
    }
    const session = data.session;
    if (!session) return 'auth_required';

    const expiresAtMs = (session.expires_at ?? 0) * 1000;
    if (expiresAtMs > 0 && expiresAtMs - Date.now() < 60_000) {
      const { data: refreshed, error: refreshError } = await supabase.auth.refreshSession();
      if (refreshError) {
        if (isOfflineOrNetworkError(refreshError)) return 'offline';
        return 'auth_required';
      }
      if (!refreshed.session) return 'auth_required';
    }
    return 'ok';
  } catch (err) {
    if (isOfflineOrNetworkError(err)) return 'offline';
    return 'auth_required';
  }
}

async function executeMutation(entry: OfflineMutationEntry): Promise<void> {
  const p = entry.payload;
  switch (entry.kind) {
    case 'facility_create': {
      const insertPayload = p.insertPayload as Record<string, unknown>;
      const { error } = await supabase
        .from('facilities')
        .upsert(insertPayload, { onConflict: 'id' });
      if (error) throw error;
      return;
    }

    case 'facility_patch': {
      const facilityId = p.facilityId as string;
      const patch = (p.patch as Record<string, unknown>) || {};
      if (Object.keys(patch).length > 0) {
        const { error } = await supabase
          .from('facilities')
          .update(patch)
          .eq('id', facilityId);
        if (error) throw error;
      }

      const visitTimeSync = p.visitTimeSync as { isoDate: string | null; time: string | null } | null;
      if (visitTimeSync?.isoDate && visitTimeSync?.time) {
        const { data: latestEvent, error: fetchError } = await supabase
          .from('route_visit_events')
          .select('id')
          .eq('facility_id', facilityId)
          .order('visited_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (fetchError && !fetchError.message.includes('does not exist')) throw fetchError;
        if (latestEvent?.id) {
          const visitedAt = zonedPartsToInstant(visitTimeSync.isoDate, visitTimeSync.time);
          const { error: updateError } = await supabase
            .from('route_visit_events')
            .update({ visited_at: visitedAt.toISOString() })
            .eq('id', latestEvent.id);
          if (updateError) throw updateError;
        }
      }
      return;
    }

    case 'spcc_plan_patch': {
      const planId = p.planId as string;
      const patch = (p.patch as Record<string, unknown>) || {};
      const { error } = await supabase
        .from('spcc_plans')
        .update(patch)
        .eq('id', planId);
      if (error) throw error;
      return;
    }

    case 'inspection_upsert': {
      const inspectionData = p.inspectionData as Record<string, unknown>;
      const { error } = await supabase
        .from('inspections')
        .upsert(inspectionData, { onConflict: 'id' });
      if (error) throw error;
      return;
    }

    case 'inspection_edit': {
      const inspectionId = p.inspectionId as string;
      const { error: inspectionError } = await supabase
        .from('inspections')
        .update({
          responses: p.responses,
          flagged_items_count: p.flaggedCount,
          actions_count: p.actionsCount,
          last_edited_by: p.userId ?? null,
          last_edited_at: p.editedAt,
          edit_count: p.editCount,
        })
        .eq('id', inspectionId);
      if (inspectionError) throw inspectionError;

      const { error: auditError } = await supabase
        .from('inspection_edits')
        .insert({
          inspection_id: inspectionId,
          edited_by: p.userId ?? null,
          changes_summary: p.changesSummary,
          edit_reason: 'Agency owner edit',
        });
      if (auditError) throw auditError;
      return;
    }

    case 'inspection_timestamp': {
      const inspectionId = p.inspectionId as string;
      const { error } = await supabase
        .from('inspections')
        .update({ manual_timestamp: (p.manualTimestamp as string | null) ?? null })
        .eq('id', inspectionId);
      if (error) throw error;
      return;
    }

    case 'inspection_delete': {
      const inspectionId = p.inspectionId as string;
      const { error } = await supabase
        .from('inspections')
        .delete()
        .eq('id', inspectionId);
      if (error) throw error;
      return;
    }

    case 'inspection_followup': {
      const inspectionId = p.inspectionId as string;
      const questionId = p.questionId as string;
      const done = Boolean(p.done);
      const { error } = done
        ? await supabase
            .from('inspection_item_followups')
            .upsert(
              { inspection_id: inspectionId, question_id: questionId },
              { onConflict: 'inspection_id,question_id' },
            )
        : await supabase
            .from('inspection_item_followups')
            .delete()
            .eq('inspection_id', inspectionId)
            .eq('question_id', questionId);
      if (error) throw error;
      return;
    }

    case 'facility_survey_data_upsert': {
      const facilityId = p.facilityId as string;
      const surveyTypeId = p.surveyTypeId as string;
      const userId = p.userId as string;
      const entries = (p.entries as QueuedSurveyDataEntry[]) || [];

      for (const queued of entries) {
        // Upload queued base64 photos first so the row stores paths; if the
        // bucket is not there yet they stay base64 (uploadSurveyPhotos warns).
        const item: QueuedSurveyDataEntry = queued.photos !== undefined
          ? { ...queued, photos: await uploadSurveyPhotos(queued.photos, { accountId: entry.accountId, facilityId }) }
          : queued;

        // Read the row as it is now so photos saved by anyone else (or by an
        // earlier attempt of this save) are kept: queued photos are added.
        const { data: existingRow, error: lookupError } = await supabase
          .from('facility_survey_data')
          .select(item.photos !== undefined ? 'id, value, photos' : 'id, value')
          .eq('facility_id', facilityId)
          .eq('survey_type_id', surveyTypeId)
          .eq('field_id', item.field_id)
          .maybeSingle();
        if (lookupError) throw lookupError;
        const current = existingRow as { id: string; value?: unknown; photos?: unknown } | null;
        const applied = applyQueuedSurveyDataEntry(current, item);

        if (current?.id) {
          const updateFields: Record<string, unknown> = {
            completed_by: userId,
            completed_at: item.completed_at,
          };
          if (applied.writesValue) updateFields.value = applied.value;
          if (applied.writesPhotos) updateFields.photos = applied.photos;
          const { error: updErr } = await supabase
            .from('facility_survey_data')
            .update(updateFields)
            .eq('id', current.id);
          if (updErr) throw updErr;
        } else {
          const insertRow: Record<string, unknown> = {
            facility_id: facilityId,
            survey_type_id: surveyTypeId,
            field_id: item.field_id,
            value: applied.value,
            completed_by: userId,
            completed_at: item.completed_at,
          };
          if (applied.writesPhotos && applied.photos && applied.photos.length > 0) insertRow.photos = applied.photos;
          const { error: insErr } = await supabase
            .from('facility_survey_data')
            .insert(insertRow);
          if (insErr) throw insErr;
        }
      }
      return;
    }

    case 'ldar_survey_upsert': {
      const surveyId = p.surveyId as string;
      const rowPayload = { ...(p.payload as Record<string, unknown>) };
      const sessionLeakIds = (p.sessionLeakIds as string[]) || [];
      let { error } = await supabase
        .from('ldar_surveys')
        .upsert(rowPayload, { onConflict: 'id' });
      if (error && (error.code === '23503' || error.code === '42501') && 'created_by' in rowPayload) {
        const { data: authRes } = await supabase.auth.getUser();
        const repairedPayload = { ...rowPayload };
        if (authRes?.user?.id) {
          repairedPayload.created_by = authRes.user.id;
        } else {
          delete repairedPayload.created_by;
        }
        ({ error } = await supabase
          .from('ldar_surveys')
          .upsert(repairedPayload, { onConflict: 'id' }));
      }
      if (error) throw error;

      if (sessionLeakIds.length > 0) {
        const { error: linkErr } = await supabase
          .from('ldar_leaks')
          .update({ survey_id: surveyId })
          .in('id', sessionLeakIds);
        if (linkErr) {
          // Non-fatal if leaks are still pending in queue (they carry survey_id directly).
          console.warn('[offlineSync] Deferred LDAR leak linking:', linkErr.message);
        }
      }
      return;
    }

    case 'ldar_survey_delete': {
      const surveyId = p.surveyId as string;
      const { error } = await supabase.from('ldar_surveys').delete().eq('id', surveyId);
      if (error) throw error;
      return;
    }

    case 'ldar_leak_upsert': {
      const rowPayload = { ...(p.payload as Record<string, unknown>) };
      let { error } = await supabase
        .from('ldar_leaks')
        .upsert(rowPayload, { onConflict: 'id' });
      if (error && (error.code === '23503' || error.code === '42501') && 'created_by' in rowPayload) {
        const { data: authRes } = await supabase.auth.getUser();
        const repairedPayload = { ...rowPayload };
        if (authRes?.user?.id) {
          repairedPayload.created_by = authRes.user.id;
        } else {
          delete repairedPayload.created_by;
        }
        ({ error } = await supabase
          .from('ldar_leaks')
          .upsert(repairedPayload, { onConflict: 'id' }));
      }
      if (error) throw error;
      return;
    }

    case 'ldar_leak_delete': {
      const leakId = p.leakId as string;
      const { error } = await supabase.from('ldar_leaks').delete().eq('id', leakId);
      if (error) throw error;
      return;
    }

    case 'route_plan_stop_complete': {
      let runId = (p.runId as string | null) || null;
      const accountId = p.accountId as string;
      const routePlanId = p.routePlanId as string;
      const teamNumber = p.teamNumber as number;
      const facilityId = p.facilityId as string;

      if (!runId) {
        const { data: existingRun, error: lookupErr } = await supabase
          .from('plan_route_runs')
          .select('id')
          .eq('account_id', accountId)
          .eq('route_plan_id', routePlanId)
          .eq('team_number', teamNumber)
          .eq('survey_type', 'spcc_plan')
          .eq('status', 'active')
          .maybeSingle();
        if (lookupErr) throw lookupErr;
        runId = existingRun?.id ?? null;

        if (!runId && Array.isArray(p.plannedStops) && p.plannedStops.length > 0) {
          const { data: startedId, error: startErr } = await supabase.rpc('start_plan_route_run', {
            target_account_id: accountId,
            target_route_plan_id: routePlanId,
            target_team_number: teamNumber,
            target_stops: p.plannedStops,
            force_new: false,
          });
          if (startErr) throw startErr;
          if (typeof startedId === 'string') runId = startedId;
        }
      }

      if (!runId) {
        throw new Error('No active SPCC Plan route run found for this saved route.');
      }

      const { error } = await supabase.rpc('set_plan_route_stop_photos', {
        target_run_id: runId,
        target_facility_id: facilityId,
        target_completed: Boolean(p.completed),
        target_occurred_at: (p.occurredAt as string) || new Date().toISOString(),
        target_source: (p.source as string) || 'route_planning',
        target_idempotency_key: (p.requestId as string) || entry.id,
      });
      if (error) throw error;
      return;
    }

    case 'route_inspection_stop_complete': {
      const { error } = await supabase.rpc('complete_inspection_route_stop', {
        target_run_id: p.runId as string,
        target_facility_id: p.facilityId as string,
        target_source: p.source as 'inspection' | 'manual_internal' | 'manual_external',
        target_source_record_id: p.sourceRecordId as string,
        target_idempotency_key: (p.requestId as string) || entry.id,
      });
      if (error) throw error;
      return;
    }

    case 'route_manual_inspection_complete': {
      const facilityId = p.facilityId as string;
      const completionType = p.completionType as 'internal' | 'external';
      const { data, error: evidenceErr } = await supabase.rpc('record_manual_inspection_completion', {
        target_facility_id: facilityId,
        target_completion_type: completionType,
        target_idempotency_key: (p.evidenceRequestId as string) || entry.id,
      });
      if (evidenceErr) throw evidenceErr;
      const evidenceId = typeof data?.id === 'string' ? data.id : null;
      if (evidenceId && p.runId) {
        const { error: stopErr } = await supabase.rpc('complete_inspection_route_stop', {
          target_run_id: p.runId as string,
          target_facility_id: facilityId,
          target_source: completionType === 'internal' ? 'manual_internal' : 'manual_external',
          target_source_record_id: evidenceId,
          target_idempotency_key: (p.stopRequestId as string) || generateOfflineUuid(),
        });
        if (stopErr) throw stopErr;
      }
      return;
    }

    case 'route_ldar_stop_complete': {
      const { error } = await supabase.rpc('complete_ldar_route_stop', {
        target_run_id: p.runId as string,
        target_facility_id: p.facilityId as string,
        target_survey_id: p.surveyId as string,
        target_idempotency_key: (p.requestId as string) || entry.id,
      });
      if (error) throw error;
      return;
    }
  }
}

async function executeMedia(entry: OfflineMediaEntry): Promise<void> {
  switch (entry.kind) {
    case 'inspection_photo': {
      if (!entry.blob) throw new Error('Queued photo data is missing');
      const { error: uploadErr } = await supabase.storage
        .from(entry.storageBucket)
        .upload(entry.storagePath, entry.blob, {
          contentType: entry.mimeType || 'image/jpeg',
          upsert: true,
        });
      if (uploadErr) throw uploadErr;

      const { error: dbErr } = await supabase
        .from('inspection_photos')
        .upsert(
          {
            id: entry.id,
            inspection_id: entry.parentRecordId,
            question_id: entry.questionId || '',
            photo_url: entry.storagePath,
            file_name: entry.fileName,
            file_size: entry.fileSize,
            created_at: (entry.metadata?.createdAtIso as string) || new Date(entry.createdAt).toISOString(),
          },
          { onConflict: 'id' },
        );
      if (dbErr) throw dbErr;
      return;
    }

    case 'inspection_signage': {
      if (!entry.blob) throw new Error('Queued signage image is missing');
      const { error: uploadErr } = await supabase.storage
        .from(entry.storageBucket)
        .upload(entry.storagePath, entry.blob, {
          contentType: 'image/jpeg',
          upsert: true,
        });
      if (uploadErr) throw uploadErr;

      const { error: dbErr } = await supabase
        .from('inspection_photos')
        .upsert(
          {
            id: entry.id,
            inspection_id: entry.parentRecordId,
            question_id: FACILITY_SIGNAGE_QUESTION_ID,
            photo_url: entry.storagePath,
            file_name: 'facility-signage.jpg',
            file_size: entry.fileSize,
          },
          { onConflict: 'id' },
        );
      if (dbErr) throw dbErr;

      // Best-effort cleanup of replaced signage AFTER the new row commits.
      const oldPhotoId = entry.metadata?.replaceOldPhotoId as string | null | undefined;
      const oldPhotoUrl = entry.metadata?.replaceOldPhotoUrl as string | null | undefined;
      if (oldPhotoId && oldPhotoId !== entry.id) {
        try {
          const { data: deleted, error: delErr } = await supabase
            .from('inspection_photos')
            .delete()
            .eq('id', oldPhotoId)
            .eq('inspection_id', entry.parentRecordId)
            .select('id');
          if (!delErr && deleted?.length && oldPhotoUrl) {
            await supabase.storage.from('inspection-photos').remove([oldPhotoUrl]);
          }
        } catch {
          // Best-effort cleanup; new signage is safely committed.
        }
      }
      return;
    }

    case 'inspection_photo_delete': {
      const targetPhotoId = (entry.metadata?.targetPhotoId as string) || entry.id.replace(/^del_/, '');
      const { error: dbErr } = await supabase
        .from('inspection_photos')
        .delete()
        .eq('id', targetPhotoId);
      if (dbErr) throw dbErr;

      if (entry.storagePath) {
        const storagePath = entry.storagePath.includes('/inspection-photos/')
          ? entry.storagePath.split('/inspection-photos/')[1]
          : entry.storagePath;
        await supabase.storage.from('inspection-photos').remove([storagePath]).catch(() => {});
      }
      return;
    }

    case 'spcc_plan_pdf': {
      if (!entry.blob) throw new Error('Queued SPCC Plan PDF is missing');
      const { error: uploadErr } = await supabase.storage
        .from('spcc-plans')
        .upload(entry.storagePath, entry.blob, {
          contentType: 'application/pdf',
          upsert: true,
          cacheControl: '60',
        });
      if (uploadErr) throw uploadErr;

      const { data: { publicUrl } } = supabase.storage
        .from('spcc-plans')
        .getPublicUrl(entry.storagePath);

      const spccPlanId = entry.metadata?.spccPlanId as string | null | undefined;
      const peStampDate = entry.metadata?.peStampDate as string;

      if (spccPlanId) {
        const { error: updErr } = await supabase
          .from('spcc_plans')
          .update({
            plan_url: publicUrl,
            pe_stamp_date: peStampDate,
            workflow_status: 'pe_stamped',
            management_signature_applied_at: null,
          })
          .eq('id', spccPlanId);
        if (updErr) throw updErr;
      } else {
        const { error: updErr } = await supabase
          .from('facilities')
          .update({
            spcc_plan_url: publicUrl,
            spcc_pe_stamp_date: peStampDate,
            spcc_workflow_status: 'pe_stamped',
          })
          .eq('id', entry.facilityId);
        if (updErr) throw updErr;
      }
      return;
    }

    case 'ldar_site_plan_pdf': {
      if (!entry.blob) throw new Error('Queued LDAR Site Plan PDF is missing');
      const { error: uploadErr } = await supabase.storage
        .from('ldar-site-plans')
        .upload(entry.storagePath, entry.blob, {
          contentType: 'application/pdf',
          upsert: true,
          cacheControl: '60',
        });
      if (uploadErr) throw uploadErr;

      const { data: { publicUrl } } = supabase.storage
        .from('ldar-site-plans')
        .getPublicUrl(entry.storagePath);

      let resolvedCompletedBy = (entry.metadata?.completedBy as string | null) ?? null;
      if (!resolvedCompletedBy && typeof supabase.auth?.getUser === 'function') {
        try {
          const { data: authRes } = await supabase.auth.getUser();
          resolvedCompletedBy = authRes?.user?.id ?? null;
        } catch {
          // Non-fatal if getUser unavailable in harness
        }
      }

      const patch = {
        ldar_site_plan_url: publicUrl,
        ldar_site_plan_filename: entry.fileName,
        ldar_site_plan_uploaded_at: (entry.metadata?.uploadedAt as string) || new Date(entry.createdAt).toISOString(),
        ldar_site_plan_completed: true,
        ldar_site_plan_completed_at: (entry.metadata?.completedAt as string) || new Date(entry.createdAt).toISOString(),
        ldar_site_plan_completed_by: resolvedCompletedBy,
        ldar_site_plan_source_page: null,
        ldar_observation_path_data: null,
      };
      const { error: updErr } = await supabase
        .from('facilities')
        .update(patch)
        .eq('id', entry.facilityId);
      if (updErr) throw updErr;
      return;
    }
  }
}

async function processLegacyQueue(force: boolean): Promise<{ synced: number; failed: number; wentOffline: boolean }> {
  let synced = 0;
  let failed = 0;
  const entries = await getSyncQueue();

  for (const entry of entries) {
    if (!force && entry.status === 'failed') continue;

    try {
      const supabaseTable = entry.table === 'home_bases' ? 'home_base' : entry.table;
      if (entry.operation === 'delete') {
        const { error } = await supabase
          .from(supabaseTable)
          .delete()
          .eq('id', entry.data.id as string);
        if (error) throw error;
      } else {
        const { data: serverRecord, error: fetchError } = await supabase
          .from(supabaseTable)
          .select('*')
          .eq('id', entry.data.id as string)
          .maybeSingle();
        if (fetchError) throw fetchError;

        let skip = false;
        if (serverRecord) {
          const rec = serverRecord as Record<string, string>;
          const serverTime = new Date(rec.updated_at || rec.created_at).getTime();
          if (Number.isFinite(serverTime) && serverTime > entry.timestamp) {
            skip = true;
          }
        }

        if (!skip) {
          const cleanData: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(entry.data)) {
            if (!key.startsWith('_')) cleanData[key] = value;
          }
          const { error } = await supabase
            .from(supabaseTable)
            .upsert(cleanData, { onConflict: 'id' });
          if (error) throw error;
        }
      }

      await removeSyncQueueEntry(entry.id);
      synced++;
    } catch (err) {
      const offline = isOfflineOrNetworkError(err);
      const nextRetries = entry.retries + 1;
      // NEVER delete on failure — mark failed so user can retry without losing data!
      await updateSyncQueueEntry({
        ...entry,
        retries: nextRetries,
        status: !offline && nextRetries >= MAX_AUTO_RETRIES ? 'failed' : 'pending',
        lastError: errorMessage(err),
      });
      failed++;
      if (offline) return { synced, failed, wentOffline: true };
    }
  }

  return { synced, failed, wentOffline: false };
}

export async function flushAllOfflineQueues(options?: {
  force?: boolean;
}): Promise<OfflineFlushResult> {
  const force = Boolean(options?.force);

  // During a guided walkthrough every write is refused (see ./walkthroughMode),
  // so hold queued field work until the demo ends instead of spending retries.
  if (isOfflineNow() || isWalkthroughActive()) {
    return {
      syncedMutations: 0,
      syncedMedia: 0,
      syncedLdarMedia: 0,
      syncedLegacy: 0,
      failed: 0,
      remaining: await getTotalPendingOfflineCount(),
      authRequired,
    };
  }

  if (isFlushing && activeFlushPromise) {
    rerunRequested = true;
    return activeFlushPromise;
  }

  // Fast exit if nothing actionable is queued (avoids waking up auth refresh every 30s on permanently failed items).
  const initialCount = await getActionableOfflineCount(force);
  if (initialCount === 0) {
    if (authRequired) {
      authRequired = false;
      notifyOfflineSyncChange();
    }
    return {
      syncedMutations: 0,
      syncedMedia: 0,
      syncedLdarMedia: 0,
      syncedLegacy: 0,
      failed: 0,
      remaining: await getTotalPendingOfflineCount(),
      authRequired: false,
    };
  }

  isFlushing = true;
  notifyOfflineSyncChange();

  const runPromise = (async (): Promise<OfflineFlushResult> => {
    let syncedMutations = 0;
    let syncedMedia = 0;
    let syncedLdarMedia = 0;
    let syncedLegacy = 0;
    let failed = 0;

    try {
    // 1. Refresh auth session before sending any writes or uploads.
    const authState = await ensureFreshAuthSession();
    if (authState === 'offline') {
      return {
        syncedMutations: 0,
        syncedMedia: 0,
        syncedLdarMedia: 0,
        syncedLegacy: 0,
        failed: 0,
        remaining: await getTotalPendingOfflineCount(),
        authRequired,
      };
    }
    if (authState === 'auth_required') {
      authRequired = true;
      notifyOfflineSyncChange();
      return {
        syncedMutations: 0,
        syncedMedia: 0,
        syncedLdarMedia: 0,
        syncedLegacy: 0,
        failed: 0,
        remaining: await getTotalPendingOfflineCount(),
        authRequired: true,
      };
    }

    if (authRequired) {
      authRequired = false;
    }

    // Track parent records whose upsert has NOT yet landed on the server so
    // dependent photos/leaks/RPCs never burn retries ahead of their parent.
    const blockedRecordIds = new Set<string>();
    let wentOffline = false;

    // 2. Legacy queue entries
    const legacyResult = await processLegacyQueue(force);
    syncedLegacy = legacyResult.synced;
    failed += legacyResult.failed;
    wentOffline = legacyResult.wentOffline;

    // Helper to execute a slice of mutations without clobbering newer coalesced edits
    const runMutations = async (entries: OfflineMutationEntry[]) => {
      const now = Date.now();
      for (const snapshotEntry of entries) {
        if (wentOffline) break;
        const entry = await getOfflineMutation(snapshotEntry.id);
        if (!entry) continue;

        const payloadFacilityId =
          typeof entry.payload?.facilityId === 'string' ? entry.payload.facilityId : null;
        if (
          (entry.dependsOnRecordId && blockedRecordIds.has(entry.dependsOnRecordId)) ||
          (payloadFacilityId && blockedRecordIds.has(payloadFacilityId) && entry.kind !== 'facility_create')
        ) {
          if (entry.recordId) blockedRecordIds.add(entry.recordId);
          continue;
        }
        if (!force && entry.status === 'failed') {
          if (entry.recordId) blockedRecordIds.add(entry.recordId);
          continue;
        }
        if (!force && entry.nextRetryAt > now) {
          if (entry.recordId) blockedRecordIds.add(entry.recordId);
          continue;
        }

        const syncStartedUpdatedAt = Date.now();
        try {
          await putOfflineMutation({ ...entry, status: 'syncing', updatedAt: syncStartedUpdatedAt });
          await executeMutation(entry);
          const latestAfterExec = await getOfflineMutation(entry.id);
          if (!latestAfterExec || latestAfterExec.updatedAt === syncStartedUpdatedAt) {
            await deleteOfflineMutation(entry.id);
          } else {
            // A newer edit coalesced into the same dedupeKey while in flight — keep it queued!
            rerunRequested = true;
          }
          syncedMutations++;
        } catch (err) {
          const latestOnErr = await getOfflineMutation(entry.id);
          if (latestOnErr && latestOnErr.updatedAt !== syncStartedUpdatedAt) {
            // Newer coalesced edit arrived during flight; leave it pending for rerun.
            rerunRequested = true;
            continue;
          }
          if (isAuthError(err)) {
            authRequired = true;
            await putOfflineMutation({
              ...entry,
              status: 'pending',
              lastError: 'Sign in required to sync',
              updatedAt: Date.now(),
            });
            if (entry.recordId) blockedRecordIds.add(entry.recordId);
            wentOffline = true;
            break;
          }

          const offline = isOfflineOrNetworkError(err);
          const nextRetries = entry.retries + 1;
          const reachedLimit = !offline && nextRetries >= MAX_AUTO_RETRIES;
          const backoffMs = Math.min(300_000, 5_000 * Math.pow(2, Math.min(nextRetries - 1, 6)));

          await putOfflineMutation({
            ...entry,
            retries: nextRetries,
            status: reachedLimit ? 'failed' : 'pending',
            nextRetryAt: reachedLimit ? 0 : Date.now() + backoffMs,
            lastError: errorMessage(err),
            updatedAt: Date.now(),
          });
          if (entry.recordId) blockedRecordIds.add(entry.recordId);
          failed++;
          if (offline) {
            wentOffline = true;
            break;
          }
        }
      }
    };

    const phaseAMutations = await getAllOfflineMutations();
    // Phase A: Parent entities (facilities, SPCC plan patches, inspections, LDAR surveys, LDAR leaks, custom surveys)
    await runMutations(phaseAMutations.filter((m) => m.priority <= 29));

    // Phase B: Image & PDF media uploads (inspection photos, signage, SPCC PDFs, LDAR site plan PDFs)
    if (!wentOffline) {
      const allMedia = await getAllOfflineMedia();
      const now = Date.now();
      for (const media of allMedia) {
        if (wentOffline) break;
        if (media.parentRecordId && blockedRecordIds.has(media.parentRecordId)) {
          continue;
        }
        if (!force && media.status === 'failed') continue;
        if (!force && media.nextRetryAt > now) continue;

        try {
          await putOfflineMedia({ ...media, status: 'syncing', updatedAt: Date.now() });
          await executeMedia(media);
          revokeCachedBlobUrl(media.id);
          await deleteOfflineMedia(media.id);
          syncedMedia++;
        } catch (err) {
          if (isAuthError(err)) {
            authRequired = true;
            await putOfflineMedia({
              ...media,
              status: 'pending',
              lastError: 'Sign in required to upload',
              updatedAt: Date.now(),
            });
            wentOffline = true;
            break;
          }

          const offline = isOfflineOrNetworkError(err);
          const nextRetries = media.retries + 1;
          const reachedLimit = !offline && nextRetries >= MAX_AUTO_RETRIES;
          const backoffMs = Math.min(300_000, 5_000 * Math.pow(2, Math.min(nextRetries - 1, 6)));

          await putOfflineMedia({
            ...media,
            retries: nextRetries,
            status: reachedLimit ? 'failed' : 'pending',
            nextRetryAt: reachedLimit ? 0 : Date.now() + backoffMs,
            lastError: errorMessage(err),
            updatedAt: Date.now(),
          });
          failed++;
          if (offline) {
            wentOffline = true;
            break;
          }
        }
      }
    }

    // Phase C: LDAR media uploads (optical photos, IR photos, IR videos, survey site photos)
    if (!wentOffline) {
      const ldarMediaResult = await flushLdarMediaQueue({
        blockedRecordIds,
        force,
      });
      syncedLdarMedia = ldarMediaResult.uploaded;
      failed += ldarMediaResult.failed;
    }

    // Phase D: Dependent edits, deletes, follow-ups & route-stop completion RPCs (re-read fresh queue!)
    if (!wentOffline) {
      const phaseDMutations = await getAllOfflineMutations();
      await runMutations(phaseDMutations.filter((m) => m.priority >= 30));
    }

    const remaining = await getTotalPendingOfflineCount();
    const totalSynced = syncedMutations + syncedMedia + syncedLdarMedia + syncedLegacy;
    if (totalSynced > 0) {
      lastSyncCompletedAt = Date.now();
    }
    lastSyncSummary = { synced: totalSynced, failed };

    const result: OfflineFlushResult = {
      syncedMutations,
      syncedMedia,
      syncedLdarMedia,
      syncedLegacy,
      failed,
      remaining,
      authRequired,
    };

    notifyOfflineSyncChange();
    if (totalSynced > 0 || remaining === 0) {
      notifyOfflineSyncCompleted(result);
    }

    return result;
    } finally {
      isFlushing = false;
      activeFlushPromise = null;
      notifyOfflineSyncChange();
      if (rerunRequested && !isOfflineNow() && !authRequired) {
        rerunRequested = false;
        void flushAllOfflineQueues();
      } else {
        rerunRequested = false;
      }
    }
  })();

  activeFlushPromise = runPromise;
  return runPromise;
}

export function getLastSyncSummary(): { synced: number; failed: number } | null {
  return lastSyncSummary;
}

registerLdarFlushCoordinator(() => flushAllOfflineQueues());
