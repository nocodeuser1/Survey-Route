import { useState, useEffect, useCallback } from 'react';
import { onSyncChange } from '../lib/syncQueue';
import { getOfflineQueueSummary } from '../lib/offlineSyncEngine';

export interface OnlineStatus {
  isOnline: boolean;
  pendingSyncCount: number;
  pendingFormsCount: number;
  pendingMediaCount: number;
  failedCount: number;
  isSyncing: boolean;
  authRequired: boolean;
  refreshPendingCount: () => void;
}

export function useOnlineStatus(accountId?: string): OnlineStatus {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [pendingFormsCount, setPendingFormsCount] = useState(0);
  const [pendingMediaCount, setPendingMediaCount] = useState(0);
  const [failedCount, setFailedCount] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);

  const refreshPendingCount = useCallback(() => {
    getOfflineQueueSummary(accountId)
      .then((summary) => {
        setPendingSyncCount(summary.totalPending);
        setPendingFormsCount(summary.pendingForms);
        setPendingMediaCount(summary.pendingMedia);
        setFailedCount(summary.failedCount);
        setIsSyncing(summary.isSyncing);
        setAuthRequired(summary.authRequired);
      })
      .catch(() => {});
  }, [accountId]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      refreshPendingCount();
    };
    const handleOffline = () => {
      setIsOnline(false);
      refreshPendingCount();
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // Listen for unified sync queue changes (mutations, media, LDAR media, legacy)
    const unsubscribe = onSyncChange(refreshPendingCount);

    // Initial summary fetch
    refreshPendingCount();

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      unsubscribe();
    };
  }, [refreshPendingCount]);

  return {
    isOnline,
    pendingSyncCount,
    pendingFormsCount,
    pendingMediaCount,
    failedCount,
    isSyncing,
    authRequired,
    refreshPendingCount,
  };
}
