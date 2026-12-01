import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  UploadCloud,
  Download,
  FileText,
  Image as ImageIcon,
  Lock,
  RefreshCw,
  RotateCcw,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import ModalPortal from './ModalPortal';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { getStorageEstimate, type StorageEstimate } from '../lib/offlineDb';
import {
  discardOfflineItem,
  exportOfflineQueueBackupJson,
  flushAllOfflineQueues,
  getOfflineQueueSummary,
  onOfflineSyncChange,
  onOfflineSyncCompleted,
  retryAllFailedOfflineItems,
  retryOfflineItem,
  type OfflineQueueItemSummary,
  type OfflineQueueSummary,
} from '../lib/offlineSyncEngine';

interface OfflineIndicatorProps {
  accountId?: string;
}

function formatBytes(bytes?: number): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.round(diffHr / 24);
  return `${diffDays}d ago`;
}

export default function OfflineIndicator({ accountId }: OfflineIndicatorProps) {
  const {
    isOnline,
    pendingSyncCount,
    pendingFormsCount,
    pendingMediaCount,
    failedCount,
    isSyncing: engineSyncing,
    authRequired,
    refreshPendingCount,
  } = useOnlineStatus(accountId);

  const [manualSyncing, setManualSyncing] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [summary, setSummary] = useState<OfflineQueueSummary | null>(null);
  const [storage, setStorage] = useState<StorageEstimate | null>(null);
  const [confirmDiscardKey, setConfirmDiscardKey] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [justSyncedCount, setJustSyncedCount] = useState<number | null>(null);

  const isSyncing = engineSyncing || manualSyncing;

  const loadDrawerDetails = useCallback(async () => {
    try {
      const [nextSummary, nextStorage] = await Promise.all([
        getOfflineQueueSummary(accountId),
        getStorageEstimate(),
      ]);
      setSummary(nextSummary);
      setStorage(nextStorage);
    } catch {
      // ignore storage read errors
    }
  }, [accountId]);

  useEffect(() => {
    if (!drawerOpen) return;
    void loadDrawerDetails();
    const unsub = onOfflineSyncChange(() => {
      void loadDrawerDetails();
    });
    return unsub;
  }, [drawerOpen, loadDrawerDetails]);

  // Show a brief confirmation pill when queued offline work finishes syncing
  useEffect(() => {
    let hideTimer: number | null = null;
    const unsub = onOfflineSyncCompleted((result) => {
      const totalSynced =
        result.syncedMutations +
        result.syncedMedia +
        result.syncedLdarMedia +
        result.syncedLegacy;
      if (totalSynced > 0 && result.remaining === 0 && !result.authRequired) {
        setJustSyncedCount(totalSynced);
        if (hideTimer) window.clearTimeout(hideTimer);
        hideTimer = window.setTimeout(() => {
          setJustSyncedCount(null);
        }, 4000);
      }
      refreshPendingCount();
    });
    return () => {
      unsub();
      if (hideTimer) window.clearTimeout(hideTimer);
    };
  }, [refreshPendingCount]);

  // Guard against closing the tab ONLY while an active online upload is in flight
  useEffect(() => {
    if (!isOnline || !isSyncing) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isOnline, isSyncing]);

  const handleManualSync = async () => {
    if (!isOnline || isSyncing) return;
    setManualSyncing(true);
    try {
      await flushAllOfflineQueues({ force: true });
      refreshPendingCount();
      if (drawerOpen) await loadDrawerDetails();
    } finally {
      setManualSyncing(false);
    }
  };

  const handleRetryAllFailed = async () => {
    if (isSyncing) return;
    setManualSyncing(true);
    try {
      await retryAllFailedOfflineItems();
      refreshPendingCount();
      if (drawerOpen) await loadDrawerDetails();
    } finally {
      setManualSyncing(false);
    }
  };

  const handleRetryItem = async (item: OfflineQueueItemSummary) => {
    await retryOfflineItem(item.source, item.id);
    refreshPendingCount();
    if (drawerOpen) await loadDrawerDetails();
  };

  const handleDiscardItem = async (item: OfflineQueueItemSummary) => {
    const key = `${item.source}:${item.id}`;
    if (confirmDiscardKey !== key) {
      setConfirmDiscardKey(key);
      return;
    }
    setConfirmDiscardKey(null);
    await discardOfflineItem(item.source, item.id);
    refreshPendingCount();
    if (drawerOpen) await loadDrawerDetails();
  };

  const handleExportBackup = async () => {
    setExporting(true);
    try {
      const json = await exportOfflineQueueBackupJson(accountId);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      link.href = url;
      link.download = `survey-route-offline-backup-${stamp}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  const hasAnythingToShow =
    !isOnline ||
    pendingSyncCount > 0 ||
    authRequired ||
    drawerOpen ||
    justSyncedCount !== null;

  if (!hasAnythingToShow) return null;

  const queueDetailLabel = (() => {
    const parts: string[] = [];
    if (pendingFormsCount > 0) {
      parts.push(`${pendingFormsCount} ${pendingFormsCount === 1 ? 'form' : 'forms'}`);
    }
    if (pendingMediaCount > 0) {
      parts.push(`${pendingMediaCount} ${pendingMediaCount === 1 ? 'file' : 'files'}`);
    }
    return parts.join(', ');
  })();

  return (
    <ModalPortal>
      {/* Floating compact status pill (mobile clears bottom nav & iOS safe area) */}
      <div
        className="fixed bottom-20 left-3 z-[1500] flex max-w-[calc(100vw-1.5rem)] items-center gap-1.5 sm:bottom-4 sm:left-4"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
      >
        {!isOnline && (
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="flex items-center gap-1.5 rounded-full bg-red-600 px-3 py-2 text-xs font-semibold text-white shadow-lg transition-colors hover:bg-red-700 active:scale-[0.98]"
            aria-label="Offline status and sync queue"
          >
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
            <span>Offline</span>
            {pendingSyncCount > 0 && (
              <span className="ml-0.5 rounded-full bg-white/20 px-1.5 py-0.5 text-[11px] font-bold">
                {pendingSyncCount} queued
              </span>
            )}
          </button>
        )}

        {isOnline && authRequired && pendingSyncCount > 0 && (
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="flex items-center gap-1.5 rounded-full bg-amber-600 px-3 py-2 text-xs font-semibold text-white shadow-lg transition-colors hover:bg-amber-700"
          >
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span>Sign in to sync ({pendingSyncCount})</span>
          </button>
        )}

        {isOnline && !authRequired && failedCount > 0 && (
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="flex items-center gap-1.5 rounded-full bg-red-600 px-3 py-2 text-xs font-semibold text-white shadow-lg transition-colors hover:bg-red-700"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {failedCount} {failedCount === 1 ? 'item' : 'items'} failed · Tap to retry
            </span>
          </button>
        )}

        {isOnline && !authRequired && failedCount === 0 && pendingSyncCount > 0 && (
          <div className="flex items-center rounded-full bg-amber-500 text-xs font-semibold text-white shadow-lg dark:bg-amber-600">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="flex items-center gap-1.5 rounded-l-full py-2 pl-3 pr-2 transition-colors hover:bg-black/10"
              aria-label="Open offline sync queue"
            >
              {isSyncing ? (
                <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin" />
              ) : (
                <UploadCloud className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="whitespace-nowrap">
                {isSyncing ? `Syncing ${pendingSyncCount}…` : `${pendingSyncCount} queued`}
              </span>
              {queueDetailLabel && (
                <span className="hidden text-[11px] font-medium text-white/90 sm:inline">
                  ({queueDetailLabel})
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={handleManualSync}
              disabled={isSyncing}
              className="flex items-center justify-center rounded-r-full border-l border-white/25 px-2.5 py-2 transition-colors hover:bg-black/10 disabled:opacity-50"
              title="Sync now"
              aria-label="Sync queued items now"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
            </button>
          </div>
        )}

        {isOnline &&
          !authRequired &&
          pendingSyncCount === 0 &&
          justSyncedCount !== null && (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-1.5 rounded-full bg-emerald-600 px-3 py-2 text-xs font-semibold text-white shadow-lg"
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>
                All synced ({justSyncedCount}{' '}
                {justSyncedCount === 1 ? 'item' : 'items'})
              </span>
            </div>
          )}
      </div>

      {/* Sync Queue Drawer / Modal */}
      {drawerOpen && (
        <div
          className="fixed inset-0 z-[1600] flex items-end justify-center bg-black/50 p-0 backdrop-blur-[1px] sm:items-center sm:p-4"
          onClick={() => {
            setConfirmDiscardKey(null);
            setDrawerOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Offline sync queue"
            className="flex max-h-[85vh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl dark:bg-gray-900 sm:max-w-lg sm:rounded-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3.5 dark:border-gray-700">
              <div className="flex items-center gap-2.5">
                <div
                  className={`flex h-9 w-9 items-center justify-center rounded-xl ${
                    isOnline
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                      : 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
                  }`}
                >
                  {isOnline ? <Wifi className="h-4 w-4" /> : <WifiOff className="h-4 w-4" />}
                </div>
                <div>
                  <h2 className="text-base font-semibold text-gray-900 dark:text-white">
                    Offline Sync Queue
                  </h2>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {isOnline
                      ? isSyncing
                        ? 'Uploading saved forms and photos…'
                        : 'Online — changes sync automatically'
                      : 'Offline — forms and photos are safely stored on this device'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setConfirmDiscardKey(null);
                  setDrawerOpen(false);
                }}
                className="flex h-9 w-9 items-center justify-center rounded-lg text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-200"
                aria-label="Close sync queue"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Body */}
            <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
              {/* Auth expired warning */}
              {authRequired && (
                <div className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200">
                  <Lock className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <p className="font-semibold">Session expired — sign in to finish syncing</p>
                    <p className="mt-0.5 opacity-90">
                      Your queued forms and photos are safely kept on this device and will upload as soon as you sign back in.
                    </p>
                  </div>
                </div>
              )}

              {/* Summary counters */}
              <div className="grid grid-cols-3 gap-2">
                <div className="rounded-xl border border-gray-200 bg-gray-50 p-2.5 text-center dark:border-gray-700 dark:bg-gray-800/60">
                  <div className="text-lg font-bold text-gray-900 dark:text-white">
                    {summary?.pendingForms ?? pendingFormsCount}
                  </div>
                  <div className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
                    Forms &amp; Edits
                  </div>
                </div>
                <div className="rounded-xl border border-gray-200 bg-gray-50 p-2.5 text-center dark:border-gray-700 dark:bg-gray-800/60">
                  <div className="text-lg font-bold text-gray-900 dark:text-white">
                    {summary?.pendingMedia ?? pendingMediaCount}
                  </div>
                  <div className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
                    Photos &amp; Files
                  </div>
                </div>
                <div
                  className={`rounded-xl border p-2.5 text-center ${
                    (summary?.failedCount ?? failedCount) > 0
                      ? 'border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-900/30'
                      : 'border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800/60'
                  }`}
                >
                  <div
                    className={`text-lg font-bold ${
                      (summary?.failedCount ?? failedCount) > 0
                        ? 'text-red-700 dark:text-red-300'
                        : 'text-gray-900 dark:text-white'
                    }`}
                  >
                    {summary?.failedCount ?? failedCount}
                  </div>
                  <div className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
                    Needs Retry
                  </div>
                </div>
              </div>

              {/* Storage estimate warning when available */}
              {storage && storage.quotaMB > 0 && (
                <div
                  className={`rounded-xl border px-3 py-2 text-xs ${
                    storage.percentUsed >= 80
                      ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200'
                      : 'border-gray-200 bg-gray-50 text-gray-600 dark:border-gray-700 dark:bg-gray-800/50 dark:text-gray-300'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-medium">Device offline storage</span>
                    <span>
                      {storage.usageMB} MB / {Math.round(storage.quotaMB)} MB ({storage.percentUsed}%)
                    </span>
                  </div>
                  {storage.percentUsed >= 80 && (
                    <p className="mt-1 text-[11px]">
                      Storage is getting full. Reconnect soon to upload queued photos and free space.
                    </p>
                  )}
                </div>
              )}

              {/* Queue items list */}
              {(!summary || summary.items.length === 0) ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-gray-200 py-8 text-center dark:border-gray-700">
                  {isOnline ? (
                    <CheckCircle2 className="mb-2 h-8 w-8 text-emerald-500" />
                  ) : (
                    <CloudOff className="mb-2 h-8 w-8 text-gray-400" />
                  )}
                  <p className="text-sm font-medium text-gray-900 dark:text-white">
                    {isOnline ? 'Everything is synced' : 'No pending uploads yet'}
                  </p>
                  <p className="mt-1 max-w-xs text-xs text-gray-500 dark:text-gray-400">
                    {isOnline
                      ? 'All saved forms, checklists, photos, and route updates are up to date.'
                      : 'You can keep working normally. Forms, photos, and updates will queue here and sync automatically when signal returns.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {summary.items.map((item) => {
                    const isMedia = item.source === 'media' || item.source === 'ldar_media';
                    const isFailed = item.status === 'failed';
                    const isActive = item.status === 'syncing' || item.status === 'uploading';
                    const itemKey = `${item.source}:${item.id}`;
                    const sizeLabel = formatBytes(item.fileSize);
                    const confirmingDiscard = confirmDiscardKey === itemKey;

                    return (
                      <div
                        key={itemKey}
                        className={`rounded-xl border p-3 transition-colors ${
                          isFailed
                            ? 'border-red-200 bg-red-50/60 dark:border-red-800/80 dark:bg-red-950/30'
                            : 'border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800/60'
                        }`}
                      >
                        <div className="flex items-start gap-2.5">
                          <div
                            className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                              isMedia
                                ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300'
                                : 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
                            }`}
                          >
                            {isMedia ? (
                              <ImageIcon className="h-4 w-4" />
                            ) : (
                              <FileText className="h-4 w-4" />
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <p className="truncate text-sm font-medium text-gray-900 dark:text-white">
                                {item.label}
                              </p>
                              <span
                                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                                  isFailed
                                    ? 'bg-red-100 text-red-700 dark:bg-red-900/60 dark:text-red-200'
                                    : isActive
                                      ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/60 dark:text-blue-200'
                                      : 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200'
                                }`}
                              >
                                {isFailed
                                  ? 'Failed'
                                  : isActive
                                    ? isMedia
                                      ? 'Uploading'
                                      : 'Syncing'
                                    : 'Queued'}
                              </span>
                            </div>

                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-gray-500 dark:text-gray-400">
                              <span>{formatRelativeTime(item.createdAt)}</span>
                              {sizeLabel && <span>· {sizeLabel}</span>}
                              {item.retries > 0 && <span>· {item.retries} retries</span>}
                            </div>

                            {item.lastError && (
                              <p className="mt-1.5 rounded-md bg-red-100/70 px-2 py-1 text-[11px] text-red-800 dark:bg-red-900/40 dark:text-red-200">
                                {item.lastError}
                              </p>
                            )}

                            {(isFailed || isOnline) && (
                              <div className="mt-2 flex flex-wrap items-center gap-2">
                                {isOnline && (
                                  <button
                                    type="button"
                                    onClick={() => void handleRetryItem(item)}
                                    disabled={isSyncing}
                                    className="inline-flex min-h-[32px] items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                                  >
                                    <RotateCcw className="h-3 w-3" />
                                    Retry
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void handleDiscardItem(item)}
                                  className={`inline-flex min-h-[32px] items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                                    confirmingDiscard
                                      ? 'bg-red-600 text-white hover:bg-red-700'
                                      : 'border border-gray-300 text-gray-600 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700'
                                  }`}
                                >
                                  <Trash2 className="h-3 w-3" />
                                  {confirmingDiscard ? 'Confirm discard' : 'Discard'}
                                </button>
                                {confirmingDiscard && (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDiscardKey(null)}
                                    className="text-xs text-gray-500 underline dark:text-gray-400"
                                  >
                                    Cancel
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Footer actions */}
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-200 bg-gray-50 px-4 py-3 dark:border-gray-700 dark:bg-gray-800/70"
              style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}
            >
              <button
                type="button"
                onClick={() => void handleExportBackup()}
                disabled={exporting || pendingSyncCount === 0}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-gray-300 bg-white px-3 py-2 text-xs font-semibold text-gray-700 transition-colors hover:bg-gray-100 disabled:opacity-40 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                <Download className="h-3.5 w-3.5" />
                {exporting ? 'Exporting…' : 'Export Backup'}
              </button>

              <div className="flex items-center gap-2">
                {failedCount > 0 && isOnline && (
                  <button
                    type="button"
                    onClick={() => void handleRetryAllFailed()}
                    disabled={isSyncing}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-red-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Retry All Failed
                  </button>
                )}

                {isOnline && pendingSyncCount > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleManualSync()}
                    disabled={isSyncing}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                    {isSyncing ? 'Syncing…' : 'Sync Now'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </ModalPortal>
  );
}
