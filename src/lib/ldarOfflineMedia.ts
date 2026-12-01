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
}

interface LdarMediaDB extends DBSchema {
  pending_media: {
    key: string;
    value: PendingLdarMediaEntry;
  };
}

const DB_NAME = 'survey-route-ldar-media';
const DB_VERSION = 1;
const MAX_RETRIES = 10;
const ORPHAN_TTL_MS = 24 * 60 * 60 * 1000;

let dbPromise: Promise<IDBPDatabase<LdarMediaDB>> | null = null;
let isFlushing = false;
let listeners: Array<() => void> = [];

function getDb(): Promise<IDBPDatabase<LdarMediaDB>> {
  if (!dbPromise) {
    dbPromise = openDB<LdarMediaDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('pending_media')) {
          db.createObjectStore('pending_media', { keyPath: 'id' });
        }
      },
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
  return /failed to fetch|networkerror|network request failed|load failed|fetch failed|offline|timeout|err_internet_disconnected/i.test(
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
  };

  const db = await getDb();
  await db.put('pending_media', entry);
  notifyListeners();

  const previewUrl = URL.createObjectURL(params.file);
  return { id, previewUrl };
}

export async function attachRecordIdToQueuedMedia(
  pendingIds: string[],
  recordId: string,
): Promise<void> {
  if (!pendingIds.length || !recordId) return;
  const db = await getDb();
  for (const id of pendingIds) {
    const existing = await db.get('pending_media', id);
    if (existing) {
      await db.put('pending_media', { ...existing, recordId });
    }
  }
  notifyListeners();

  if (typeof navigator !== 'undefined' && navigator.onLine) {
    void flushLdarMediaQueue();
  }
}

export async function removeQueuedLdarMedia(id: string): Promise<void> {
  if (!id) return;
  try {
    const db = await getDb();
    await db.delete('pending_media', id);
    notifyListeners();
  } catch {
    // ignore IDB errors
  }
}

export async function getPendingLdarMediaCount(accountId?: string): Promise<number> {
  try {
    const db = await getDb();
    const all = await db.getAll('pending_media');
    if (!accountId) return all.length;
    return all.filter(item => item.accountId === accountId).length;
  } catch {
    return 0;
  }
}

export async function flushLdarMediaQueue(): Promise<{
  uploaded: number;
  failed: number;
  remaining: number;
}> {
  if (isFlushing) return { uploaded: 0, failed: 0, remaining: 0 };
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { uploaded: 0, failed: 0, remaining: await getPendingLdarMediaCount() };
  }

  isFlushing = true;
  let uploaded = 0;
  let failed = 0;

  try {
    const db = await getDb();
    const entries = await db.getAll('pending_media');
    const now = Date.now();

    for (const entry of entries) {
      // Clean up abandoned drafts never linked to a saved record after 24 hours
      if (!entry.recordId) {
        if (now - entry.createdAt > ORPHAN_TTL_MS) {
          await db.delete('pending_media', entry.id);
        }
        continue;
      }

      if (entry.retries >= MAX_RETRIES) {
        console.warn('[ldarOfflineMedia] Dropping media after max retries:', entry.id, entry.fileName);
        await db.delete('pending_media', entry.id);
        failed++;
        continue;
      }

      try {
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

        const { error: updateErr } = await supabase
          .from(entry.recordTable)
          .update({
            [column]: pub.publicUrl,
            updated_at: new Date().toISOString(),
          })
          .eq('id', entry.recordId);
        if (updateErr) throw updateErr;

        await db.delete('pending_media', entry.id);
        uploaded++;
      } catch (err) {
        await db.put('pending_media', { ...entry, retries: entry.retries + 1 });
        failed++;
        // Stop early if network dropped mid-flush
        if (isLikelyOfflineError(err)) break;
      }
    }

    const remaining = (await db.getAll('pending_media')).length;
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
