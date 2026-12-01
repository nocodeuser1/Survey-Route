import {
  addToSyncQueue,
  deleteFacility,
  deleteHomeBase,
  deleteRoutePlan,
  getSyncQueue,
  requestPersistentStorage,
  saveFacility,
  saveHomeBase,
  saveRoutePlan,
  updateSyncQueueEntry,
  type SyncQueueEntry,
} from './offlineDb';
import { onLdarMediaQueueChange } from './ldarOfflineMedia';
import {
  flushAllOfflineQueues,
  notifyOfflineSyncChange,
  onOfflineSyncChange,
} from './offlineSyncEngine';
import type { Facility, HomeBase, RoutePlan } from './supabase';

let syncFailedListeners: Array<(entry: SyncQueueEntry) => void> = [];

export function onSyncFailed(listener: (entry: SyncQueueEntry) => void): () => void {
  syncFailedListeners.push(listener);
  return () => {
    syncFailedListeners = syncFailedListeners.filter((l) => l !== listener);
  };
}

export function onSyncChange(listener: () => void): () => void {
  const unsubUnified = onOfflineSyncChange(listener);
  const unsubLdar = onLdarMediaQueueChange(listener);
  return () => {
    unsubUnified();
    unsubLdar();
  };
}

/**
 * Queue a route change for sync. Saves to IndexedDB immediately,
 * and queues the change for server sync when online.
 */
export async function queueRouteChange(
  table: SyncQueueEntry['table'],
  operation: SyncQueueEntry['operation'],
  data: Record<string, unknown>,
): Promise<void> {
  if (operation === 'upsert') {
    switch (table) {
      case 'facilities':
        await saveFacility(data as unknown as Facility);
        break;
      case 'route_plans':
        await saveRoutePlan(data as unknown as RoutePlan);
        break;
      case 'home_bases':
        await saveHomeBase(data as unknown as HomeBase);
        break;
    }
  } else if (operation === 'delete') {
    switch (table) {
      case 'facilities':
        await deleteFacility(data.id as string);
        break;
      case 'route_plans':
        await deleteRoutePlan(data.id as string);
        break;
      case 'home_bases':
        await deleteHomeBase(data.id as string);
        break;
    }
  }

  const recordId = data.id as string | undefined;
  if (recordId) {
    const queue = await getSyncQueue();
    const existing = queue.find(
      (e) => e.table === table && (e.data as Record<string, unknown>).id === recordId,
    );
    if (existing) {
      await updateSyncQueueEntry({
        ...existing,
        operation,
        data,
        timestamp: Date.now(),
        status: 'pending',
        retries: 0,
        lastError: null,
      });
      notifyOfflineSyncChange();
      if (navigator.onLine) void flushAllOfflineQueues();
      return;
    }
  }

  await addToSyncQueue({ table, operation, data });
  notifyOfflineSyncChange();

  if (navigator.onLine) {
    void flushAllOfflineQueues();
  }
}

/**
 * Process all pending offline queues (forms, photos/media, LDAR, route progress, legacy).
 */
export async function processQueue(options?: { force?: boolean }): Promise<{ processed: number; failed: number }> {
  const res = await flushAllOfflineQueues(options);
  return {
    processed: res.syncedMutations + res.syncedMedia + res.syncedLdarMedia + res.syncedLegacy,
    failed: res.failed,
  };
}

/**
 * Set up automatic sync across desktop & mobile web browsers (including iOS Safari
 * resume after lock, desktop tab focus, Background Sync messages from sw.js, and
 * periodic retry heartbeat).
 */
export function initAutoSync(): () => void {
  // Ask the browser to persist IndexedDB so queued forms & photos survive storage pressure.
  void requestPersistentStorage();

  const triggerSync = (force = false) => {
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      void flushAllOfflineQueues({ force });
    }
  };

  const handleOnline = () => triggerSync(false);
  const handleVisibilityChange = () => {
    if (!document.hidden) triggerSync(false);
  };
  const handlePageShow = () => triggerSync(false);
  const handleFocus = () => triggerSync(false);

  const handleSwMessage = (event: MessageEvent) => {
    if (event.data && event.data.type === 'FLUSH_OFFLINE_SYNC') {
      triggerSync(false);
    }
  };

  window.addEventListener('online', handleOnline);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pageshow', handlePageShow);
  window.addEventListener('focus', handleFocus);

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', handleSwMessage);
  }

  // Attempt an initial flush shortly after startup if online
  if (typeof navigator !== 'undefined' && navigator.onLine) {
    void flushAllOfflineQueues();
  }

  // Periodic retry heartbeat (respects exponential backoff per entry)
  const interval = window.setInterval(() => {
    triggerSync(false);
  }, 30_000);

  return () => {
    window.removeEventListener('online', handleOnline);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('pageshow', handlePageShow);
    window.removeEventListener('focus', handleFocus);
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.removeEventListener('message', handleSwMessage);
    }
    window.clearInterval(interval);
  };
}
