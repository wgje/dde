const NETWORK_VISIBLE_RESUME_GRACE_MS = 1500;
const NETWORK_ONLINE_RESUME_GRACE_MS = 5000;
const NETWORK_ERROR_RESUME_GRACE_MS = 5000;
const BROWSER_NETWORK_SUSPENDED_ERROR_NAME = 'BrowserNetworkSuspendedError';
const BROWSER_NETWORK_SUSPENDED_ERROR_MESSAGE = 'Browser network IO suspended';

let trackingInitialized = false;
let networkBlockedUntil = 0;
let registeredListenerCleanups: Array<() => void> = [];
let syntheticBrowserNetworkSuspendedErrors = new WeakSet<object>();
let recordedBrowserNetworkSuspendedErrors = new WeakSet<object>();

function armNetworkResumeGrace(graceMs = NETWORK_VISIBLE_RESUME_GRACE_MS): void {
  networkBlockedUntil = Math.max(networkBlockedUntil, Date.now() + graceMs);
}

function runListenerCleanupBestEffort(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // Listener cleanup must not mask the primary lifecycle operation.
  }
}

export function ensureBrowserNetworkSuspensionTracking(): void {
  if (trackingInitialized || typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  const currentDocument = document;
  const currentWindow = window;
  const registeredCleanups: Array<() => void> = [];

  const nextVisibilityChangeHandler = () => {
    if (document.visibilityState === 'visible') {
      armNetworkResumeGrace();
    }
  };

  const nextPageShowHandler = (event: PageTransitionEvent) => {
    if (event.persisted) {
      armNetworkResumeGrace(NETWORK_ONLINE_RESUME_GRACE_MS);
    }
  };

  const nextOnlineHandler = () => {
    armNetworkResumeGrace(NETWORK_ONLINE_RESUME_GRACE_MS);
  };

  try {
    currentDocument.addEventListener('visibilitychange', nextVisibilityChangeHandler);
    registeredCleanups.push(() => {
      currentDocument.removeEventListener('visibilitychange', nextVisibilityChangeHandler);
    });

    currentWindow.addEventListener('pageshow', nextPageShowHandler as EventListener);
    registeredCleanups.push(() => {
      currentWindow.removeEventListener('pageshow', nextPageShowHandler as EventListener);
    });

    currentWindow.addEventListener('online', nextOnlineHandler);
    registeredCleanups.push(() => {
      currentWindow.removeEventListener('online', nextOnlineHandler);
    });
    trackingInitialized = true;
    registeredListenerCleanups = registeredCleanups;
  } catch (error) {
    for (const cleanup of registeredCleanups.reverse()) {
      runListenerCleanupBestEffort(cleanup);
    }

    registeredListenerCleanups = [];
    trackingInitialized = false;
    throw error;
  }
}

export function isBrowserNetworkSuspendedWindow(): boolean {
  ensureBrowserNetworkSuspensionTracking();

  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    return true;
  }

  return Date.now() < networkBlockedUntil;
}

export function getRemainingBrowserNetworkResumeDelayMs(): number {
  ensureBrowserNetworkSuspensionTracking();
  return Math.max(0, networkBlockedUntil - Date.now());
}

export function createBrowserNetworkSuspendedError(): Error {
  const error = new Error(BROWSER_NETWORK_SUSPENDED_ERROR_MESSAGE);
  error.name = BROWSER_NETWORK_SUSPENDED_ERROR_NAME;
  syntheticBrowserNetworkSuspendedErrors.add(error);
  return error;
}

export function resetBrowserNetworkSuspensionTrackingForTests(): void {
  const cleanups = registeredListenerCleanups;
  registeredListenerCleanups = [];
  for (const cleanup of cleanups) {
    runListenerCleanupBestEffort(cleanup);
  }

  networkBlockedUntil = 0;
  trackingInitialized = false;
  syntheticBrowserNetworkSuspendedErrors = new WeakSet<object>();
  recordedBrowserNetworkSuspendedErrors = new WeakSet<object>();
}

/** Pure classifier. Resume grace is armed only by lifecycle events or one real fetch catch. */
export function isBrowserNetworkSuspendedError(error: unknown): boolean {
  try {
    if ((error as { name?: string } | null)?.name === BROWSER_NETWORK_SUSPENDED_ERROR_NAME) {
      return true;
    }

    const message = String((error as { message?: string })?.message ?? error ?? '').toLowerCase();
    return message.includes('network_io_suspended') || message.includes('network io suspended');
  } catch {
    return false;
  }
}

/** Records one native suspension error at the real fetch boundary without re-arming synthetic errors. */
export function recordBrowserNetworkSuspension(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !isBrowserNetworkSuspendedError(error)) {
    return false;
  }

  if (syntheticBrowserNetworkSuspendedErrors.has(error)
    || recordedBrowserNetworkSuspendedErrors.has(error)) {
    return false;
  }

  recordedBrowserNetworkSuspendedErrors.add(error);
  armNetworkResumeGrace(NETWORK_ERROR_RESUME_GRACE_MS);
  return true;
}
