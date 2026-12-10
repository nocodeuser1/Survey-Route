/**
 * Service-worker registration and deployed-version update discovery.
 *
 * Combines two complementary mechanisms so open tabs learn about newly landed
 * deploys promptly and reliably:
 *
 * 1. Lightweight `/version.json` polling (60s interval + tab focus/visibility):
 *    Detects a new deploy as soon as Netlify publishes it, even when no
 *    service worker is active yet (first visit, private tab, etc.).
 * 2. Service Worker `waiting` worker tracking:
 *    sw.js deliberately does not call skipWaiting() on install so an open page
 *    never hits a chunk-load error mid-session. Activation happens only when
 *    the user clicks "Refresh Now" in the update prompt.
 */

type UpdateListener = (available: boolean, version: string | null) => void;

const listeners = new Set<UpdateListener>();
let waitingWorker: ServiceWorker | null = null;
let detectedVersion: string | null = null;
let registration: ServiceWorkerRegistration | null = null;
let pollingStarted = false;

/** Set only by applyUpdate(), so a worker that activates on its own — because
 *  the user happened to close the other tabs — never reloads this page out
 *  from under them mid-form. */
let userRequestedUpdate = false;
let reloading = false;

/** Throttle focus/visibility checks so rapid tab switching isn't chatty. */
const CHECK_THROTTLE_MS = 15 * 1000;
const VERSION_POLL_INTERVAL_MS = 60 * 1000;
let lastCheck = 0;

const isLocalDevBuild = (v: string | null | undefined): boolean =>
  !v || v === 'local-dev' || v === 'local-d';

function isUpdateReady(): boolean {
  return Boolean(waitingWorker || detectedVersion);
}

function announce(): void {
  const ready = isUpdateReady();
  for (const listener of listeners) listener(ready, detectedVersion);
}

function readWorkerBuildVersion(worker: ServiceWorker): Promise<string | null> {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(null), 1200);
    channel.port1.onmessage = event => {
      window.clearTimeout(timer);
      const version = event.data?.buildVersion;
      resolve(typeof version === 'string' ? version : null);
    };
    worker.postMessage({ type: 'GET_BUILD_VERSION' }, [channel.port2]);
  });
}

async function considerWaitingWorker(worker: ServiceWorker): Promise<void> {
  const workerVersion = await readWorkerBuildVersion(worker);
  // A freshly loaded page can install a worker for the exact same build when
  // an older controller still owns Safari's cache. That is worker catch-up,
  // not a newer app version, so never show the reload prompt for it.
  if (workerVersion === __BUILD_COMMIT__) {
    if (waitingWorker === worker) waitingWorker = null;
    announce();
    return;
  }

  // Compatibility fallback for one release while older workers lack the
  // build-version message. Their registration URL carries the page commit.
  if (!workerVersion) {
    try {
      const stampedVersion = new URL(worker.scriptURL).searchParams.get('v');
      if (stampedVersion === __BUILD_COMMIT__) return;
    } catch {
      // A malformed URL should not hide a real update.
    }
  }

  waitingWorker = worker;
  if (!isLocalDevBuild(workerVersion)) {
    detectedVersion = workerVersion ?? 'sw-update';
  } else if (!detectedVersion) {
    detectedVersion = 'sw-update';
  }
  announce();
}

/** Subscribe to "a newer build is available". Fires immediately if one is
 *  already detected. Returns an unsubscribe function. */
export function onUpdateAvailable(listener: UpdateListener): () => void {
  listeners.add(listener);
  if (isUpdateReady()) listener(true, detectedVersion);
  return () => listeners.delete(listener);
}

/** Hand control to the waiting worker (if any) and reload onto the new build. */
export function applyUpdate(): void {
  if (reloading) return;
  if (waitingWorker) {
    userRequestedUpdate = true;
    waitingWorker.postMessage({ type: 'SKIP_WAITING' });
    // Safety fallback in case controllerchange does not fire promptly.
    window.setTimeout(() => {
      if (!reloading) {
        reloading = true;
        window.location.reload();
      }
    }, 1500);
    return;
  }
  reloading = true;
  window.location.reload();
}

/** Fetch uncached `/version.json` to detect newly deployed builds quickly. */
async function checkVersionManifest(): Promise<void> {
  if (isLocalDevBuild(__BUILD_COMMIT__)) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  try {
    const response = await fetch(`/version.json?t=${Date.now()}`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return;
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) return;

    const data = (await response.json()) as { build?: unknown };
    const remoteBuild = typeof data?.build === 'string' ? data.build.trim() : '';
    if (isLocalDevBuild(remoteBuild) || remoteBuild === __BUILD_COMMIT__) {
      return;
    }

    if (detectedVersion !== remoteBuild) {
      detectedVersion = remoteBuild;
      announce();
    }
    // Kick the service worker to fetch/pre-cache the new build in parallel.
    if (registration) {
      registration.update().catch(() => {});
    }
  } catch {
    // Offline or transient network blip — next interval retries.
  }
}

/** Ask the server whether a newer build has been deployed. */
function checkForUpdate(force = false): void {
  const now = Date.now();
  if (!force && now - lastCheck < CHECK_THROTTLE_MS) return;
  lastCheck = now;

  void checkVersionManifest();

  if (registration) {
    registration.update().catch(() => {
      // Offline, or the deploy is mid-flight. The next check retries.
    });
  }
}

function startUpdatePolling(): void {
  if (pollingStarted) return;
  pollingStarted = true;

  window.setInterval(() => checkForUpdate(true), VERSION_POLL_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkForUpdate();
  });
  window.addEventListener('focus', () => checkForUpdate());
}

function track(reg: ServiceWorkerRegistration): void {
  registration = reg;

  // controller == null means this is the first-ever install, not an update:
  // nothing is being replaced, so there is nothing to prompt about.
  const isUpdate = () => !!navigator.serviceWorker.controller;

  if (reg.waiting && isUpdate()) {
    void considerWaitingWorker(reg.waiting);
  }

  reg.addEventListener('updatefound', () => {
    const installing = reg.installing;
    if (!installing) return;
    installing.addEventListener('statechange', () => {
      // 'installed' here means precacheAppShell() finished: the new shell and
      // every asset it references are on disk, so Refresh cannot strand the
      // user on a half-cached build.
      if (installing.state === 'installed' && isUpdate()) {
        void considerWaitingWorker(reg.waiting ?? installing);
      }
    });
  });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!userRequestedUpdate || reloading) return;
    reloading = true;
    window.location.reload();
  });
}

export function registerServiceWorker(): void {
  startUpdatePolling();

  if (!('serviceWorker' in navigator)) return;

  window.addEventListener('load', async () => {
    try {
      // A commit-specific script URL forces an install check on every deploy,
      // even when sw.js itself did not change. That install atomically caches
      // the new index.html plus its exact hashed Vite assets.
      const workerUrl = `/sw.js?v=${encodeURIComponent(__BUILD_COMMIT__)}`;
      const reg = await navigator.serviceWorker.register(workerUrl, {
        scope: '/',
        updateViaCache: 'none',
      });
      console.log('[SW] Registered:', reg.scope);
      track(reg);
    } catch (err) {
      console.warn('[SW] Registration failed:', err);
    }
  });
}
