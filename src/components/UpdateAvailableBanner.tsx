import { useEffect, useState } from 'react';
import { RefreshCw, Sparkles, X } from 'lucide-react';
import { applyUpdate, onUpdateAvailable } from '../lib/registerSW';
import ModalPortal from './ModalPortal';

/**
 * On-screen update pop-up shown when a newly deployed version of Survey-Route
 * is detected (via `/version.json` polling or a waiting Service Worker).
 *
 * Gives the user a clear choice to refresh now and load the latest updates, or
 * cancel and stay on their current screen. Cancelling dismisses only the
 * currently detected build — if a newer build deploys later, the pop-up will
 * reappear automatically.
 */
export default function UpdateAvailableBanner() {
  const [available, setAvailable] = useState(false);
  const [availableVersion, setAvailableVersion] = useState<string | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    return onUpdateAvailable((isAvailable, version) => {
      setAvailable(isAvailable);
      setAvailableVersion(version ?? 'latest');
    });
  }, []);

  const isVisible = available && dismissedVersion !== availableVersion;

  useEffect(() => {
    if (!isVisible) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !reloading) {
        setDismissedVersion(availableVersion);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isVisible, reloading, availableVersion]);

  if (!isVisible) return null;

  const handleDismiss = () => {
    if (reloading) return;
    setDismissedVersion(availableVersion);
  };

  return (
    <ModalPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-update-dialog-title"
        aria-describedby="app-update-dialog-description"
        className="fixed inset-0 z-[1000010] flex items-center justify-center bg-black/45 backdrop-blur-[2px] p-4"
        onClick={handleDismiss}
      >
        <div
          className="relative w-full max-w-md rounded-2xl border border-gray-200 bg-white p-6 shadow-2xl dark:border-gray-700 dark:bg-gray-800"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={handleDismiss}
            disabled={reloading}
            aria-label="Cancel update prompt"
            className="absolute right-4 top-4 inline-flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>

          <div className="flex items-start gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600 ring-1 ring-blue-100 dark:bg-blue-900/35 dark:text-blue-300 dark:ring-blue-800/60">
              {reloading ? (
                <RefreshCw className="h-5 w-5 animate-spin" />
              ) : (
                <Sparkles className="h-5 w-5" />
              )}
            </div>

            <div className="min-w-0 flex-1 pr-6">
              <h2
                id="app-update-dialog-title"
                className="text-base font-semibold text-gray-900 dark:text-white"
              >
                New Update Available
              </h2>
              <p
                id="app-update-dialog-description"
                className="mt-1.5 text-sm leading-relaxed text-gray-600 dark:text-gray-300"
              >
                A new version of Survey-Route has landed. Refresh your page to
                get the latest updates and improvements.
              </p>
            </div>
          </div>

          <div className="mt-6 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={handleDismiss}
              disabled={reloading}
              className="rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700/60 dark:text-gray-200 dark:hover:bg-gray-700 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                setReloading(true);
                applyUpdate();
              }}
              disabled={reloading}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-60"
            >
              <RefreshCw className={`h-4 w-4 ${reloading ? 'animate-spin' : ''}`} />
              {reloading ? 'Refreshing…' : 'Refresh Page'}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
