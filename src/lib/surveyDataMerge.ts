// Pure merge rules for custom-survey (facility_survey_data) saves.
//
// One facility_survey_data row exists per (facility, survey type, field). Two
// writers touch it: the regular survey form (value only) and hands-free mode
// (value and/or photos). Saves made offline are queued, and several queued
// saves for the same facility + survey type are coalesced into one mutation.
// These rules make sure no save can drop photos another save added:
//
//   - photos are a union, deduped by photo id (earlier photos keep their place);
//   - every other field takes the later save's value;
//   - a save marked `keep_value` (a photo-only hands-free capture) leaves the
//     value alone.
//
// No imports on purpose: tests load this file directly with Node.

/**
 * A photo stored in facility_survey_data.photos. Legacy entries carry the
 * image inline as a base64 data URL in `url`; newer entries carry a
 * `path` in the private `survey-photos` storage bucket instead.
 */
export interface SurveyPhotoEntry {
  id?: string;
  /** Legacy / not-yet-uploaded: base64 data URL. */
  url?: string;
  /** Uploaded: object path in the `survey-photos` bucket. */
  path?: string;
  caption?: string;
  timestamp?: string;
  transcript_context?: string;
  [key: string]: unknown;
}

/** One field's write inside a queued facility_survey_data_upsert mutation. */
export interface QueuedSurveyDataEntry {
  existingId?: string | null;
  field_id: string;
  value: unknown;
  /**
   * Photos this save adds. They are unioned with the photos already stored on
   * the row; undefined leaves the stored photos untouched.
   */
  photos?: unknown;
  /** True when this save must not change the stored value (photo-only capture). */
  keep_value?: boolean;
  completed_at: string;
}

function isPhotoObject(photo: unknown): photo is SurveyPhotoEntry {
  return !!photo && typeof photo === 'object' && !Array.isArray(photo);
}

export function isUploadedSurveyPhoto(photo: SurveyPhotoEntry): boolean {
  return typeof photo.path === 'string' && photo.path.length > 0;
}

/** Identity used to dedupe photos: the id, or a fingerprint for id-less legacy photos. */
export function surveyPhotoKey(photo: SurveyPhotoEntry): string {
  if (photo.id) return `id:${photo.id}`;
  if (isUploadedSurveyPhoto(photo)) return `path:${photo.path}`;
  // Photos saved before ids existed: timestamp plus a cheap fingerprint of the
  // data URL (comparing whole multi-MB strings is wasteful).
  const url = typeof photo.url === 'string' ? photo.url : '';
  return `legacy:${photo.timestamp ?? ''}|${url.length}|${url.slice(-64)}`;
}

/**
 * Union of two photo lists, deduped by photo id. Earlier photos come first and
 * keep their position. When both lists hold the same photo, the earlier copy
 * stays unless only the later one has been uploaded to storage (it then
 * replaces the base64 copy in place, so the row stops carrying the image).
 * Anything that is not an array is treated as no photos.
 */
export function unionSurveyPhotos(base: unknown, incoming: unknown): SurveyPhotoEntry[] {
  const merged: SurveyPhotoEntry[] = [];
  const indexByKey = new Map<string, number>();
  const add = (photo: unknown) => {
    if (!isPhotoObject(photo)) return;
    const key = surveyPhotoKey(photo);
    const at = indexByKey.get(key);
    if (at === undefined) {
      indexByKey.set(key, merged.length);
      merged.push(photo);
      return;
    }
    if (!isUploadedSurveyPhoto(merged[at]) && isUploadedSurveyPhoto(photo)) {
      merged[at] = photo;
    }
  };
  if (Array.isArray(base)) base.forEach(add);
  if (Array.isArray(incoming)) incoming.forEach(add);
  return merged;
}

/** Merge two queued writes to the same field: `later` was saved after `earlier`. */
export function mergeQueuedSurveyDataEntry(
  earlier: QueuedSurveyDataEntry,
  later: QueuedSurveyDataEntry,
): QueuedSurveyDataEntry {
  const merged: QueuedSurveyDataEntry = {
    existingId: later.existingId ?? earlier.existingId ?? null,
    field_id: later.field_id,
    value: later.keep_value ? earlier.value : later.value,
    completed_at: later.completed_at,
  };
  if (later.keep_value && earlier.keep_value) merged.keep_value = true;
  if (earlier.photos !== undefined || later.photos !== undefined) {
    merged.photos = unionSurveyPhotos(earlier.photos, later.photos);
  }
  return merged;
}

/**
 * Coalesce two queued saves for the same facility + survey type. Fields only
 * in one save are kept as they are; fields in both are merged with
 * mergeQueuedSurveyDataEntry. Field order: earlier fields first, then new ones.
 */
export function mergeQueuedSurveyDataEntries(
  earlier: readonly QueuedSurveyDataEntry[] | null | undefined,
  later: readonly QueuedSurveyDataEntry[] | null | undefined,
): QueuedSurveyDataEntry[] {
  const order: string[] = [];
  const byField = new Map<string, QueuedSurveyDataEntry>();
  const add = (entry: QueuedSurveyDataEntry) => {
    if (!entry || typeof entry.field_id !== 'string') return;
    const prev = byField.get(entry.field_id);
    if (!prev) order.push(entry.field_id);
    byField.set(entry.field_id, prev ? mergeQueuedSurveyDataEntry(prev, entry) : { ...entry });
  };
  (earlier || []).forEach(add);
  (later || []).forEach(add);
  return order.map(fieldId => byField.get(fieldId)!);
}

/**
 * Coalesce a queued facility_survey_data_upsert payload with a newer one for
 * the same facility + survey type. The newer payload wins for everything but
 * `entries`, which are merged field by field.
 */
export function mergeQueuedSurveyDataPayload(
  earlierPayload: Record<string, unknown>,
  laterPayload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...earlierPayload,
    ...laterPayload,
    entries: mergeQueuedSurveyDataEntries(
      earlierPayload.entries as QueuedSurveyDataEntry[] | undefined,
      laterPayload.entries as QueuedSurveyDataEntry[] | undefined,
    ),
  };
}

/**
 * What a queued entry writes onto a row as it currently stands (on the server
 * at replay time, or in the cached list for display). `row` is null when the
 * row does not exist yet.
 *
 * Returns the resulting value and photos, plus which of the two the write
 * actually changes (so an UPDATE can leave the others untouched).
 */
export function applyQueuedSurveyDataEntry(
  row: { value?: unknown; photos?: unknown } | null | undefined,
  entry: QueuedSurveyDataEntry,
): { value: unknown; photos: SurveyPhotoEntry[] | null; writesValue: boolean; writesPhotos: boolean } {
  const writesValue = !entry.keep_value;
  const writesPhotos = entry.photos !== undefined;
  const currentPhotos = Array.isArray(row?.photos) ? (row!.photos as SurveyPhotoEntry[]) : null;
  return {
    value: writesValue ? (entry.value ?? null) : (row?.value ?? null),
    photos: writesPhotos ? unionSurveyPhotos(row?.photos, entry.photos) : currentPhotos,
    writesValue,
    writesPhotos,
  };
}
