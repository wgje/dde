const NETWORK_VISIBLE_RESUME_GRACE_MS = 1500;
const NETWORK_ONLINE_RESUME_GRACE_MS = 5000;
const NETWORK_ERROR_RESUME_GRACE_MS = 5000;
const BROWSER_NETWORK_SUSPENDED_ERROR_NAME = 'BrowserNetworkSuspendedError';
const BROWSER_NETWORK_SUSPENDED_ERROR_MESSAGE = 'Browser network IO suspended';
const SYNTHETIC_SUSPENSION_MARKER = Symbol('nanoflow.browser-network-suspension.synthetic');

let trackingInitialized = false;
let networkBlockedUntil = 0;
let registeredListenerCleanups: Array<() => void> = [];
let classifiedGenuineSuspensionErrors = new WeakSet<object>();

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
  Object.defineProperty(error, SYNTHETIC_SUSPENSION_MARKER, { value: true });
  return error;
}

export function resetBrowserNetworkSuspensionTrackingForTests(): void {
  const cleanups = registeredListenerCleanups;
  registeredListenerCleanups = [];
  for (const cleanup of cleanups) {
    runListenerCleanupBestEffort(cleanup);
  }

  networkBlockedUntil = 0;
  classifiedGenuineSuspensionErrors = new WeakSet<object>();
  trackingInitialized = false;
}

export function isBrowserNetworkSuspendedError(error: unknown): boolean {
  if (isSyntheticSuspensionError(error)) {
    // Synthetic errors are produced *because* a suspension window is already
    // armed (or offline mode is set). Classifying them is not new evidence and
    // must never extend the window, otherwise retry/classification loops keep
    // deferring the recovery probe forever.
    return true;
  }

  const message = String((error as { message?: string })?.message ?? error ?? '').toLowerCase();
  const suspended = message.includes('network_io_suspended') || message.includes('network io suspended');
  if (!suspended) {
    return false;
  }

  // Only genuine Chromium evidence may arm recovery. Serialized or message-only
  // suspension values classify as suspended but are not new browser evidence.
  // The same error object is evidence once; re-classifying it must not slide
  // the deadline forward.
  if (message.includes('err_network_io_suspended') && isObjectError(error)
    && !classifiedGenuineSuspensionErrors.has(error)) {
    classifiedGenuineSuspensionErrors.add(error);
    armNetworkResumeGrace(NETWORK_ERROR_RESUME_GRACE_MS);
  }
  return true;
}

function isObjectError(error: unknown): error is object {
  return (typeof error === 'object' && error !== null) || typeof error === 'function';
}

function isSyntheticSuspensionError(error: unknown): boolean {
  if ((error as Record<symbol, unknown> | null)?.[SYNTHETIC_SUSPENSION_MARKER] === true) {
    return true;
  }

  return (error as { name?: string } | null)?.name === BROWSER_NETWORK_SUSPENDED_ERROR_NAME;
}
