const STARTUP_BYPASS_PARAM = 'ngsw-bypass';
const STARTUP_RECOVERY_PARAM = 'nanoflow-startup-recovery';
const STARTUP_RECOVERY_VALUE = 'bypass-worker-v1';

export type StartupRecoveryDecision = 'navigate-bypass' | 'report-only';

type StartupUrlParseResult = { ok: true; url: URL } | { ok: false };

function safeParseStartupUrl(href: string): StartupUrlParseResult {
  let url: URL | null = null;
  try {
    url = new URL(href);
  } catch {
    url = null;
  }
  return url ? { ok: true, url } : { ok: false };
}

export function resolveStartupRecoveryDecision(href: string): StartupRecoveryDecision {
  const parsed = safeParseStartupUrl(href);
  if (!parsed.ok) return 'report-only';
  return parsed.url.searchParams.get(STARTUP_RECOVERY_PARAM) === STARTUP_RECOVERY_VALUE
    ? 'report-only'
    : 'navigate-bypass';
}

export function buildStartupWorkerBypassUrl(href: string): string | null {
  if (resolveStartupRecoveryDecision(href) !== 'navigate-bypass') return null;
  const parsed = safeParseStartupUrl(href);
  if (!parsed.ok) return null;
  parsed.url.searchParams.set(STARTUP_BYPASS_PARAM, '');
  parsed.url.searchParams.set(STARTUP_RECOVERY_PARAM, STARTUP_RECOVERY_VALUE);
  return parsed.url.href;
}

export function isStartupModuleFetchFailure(error: unknown): boolean {
  return error instanceof Error && /^(?:Failed to fetch dynamically imported module\b|Importing a module script failed\b|error loading dynamically imported module\b|Loading chunk [\w-]+ failed\b)/i.test(error.message);
}

export function buildStartupModuleFailureRecoveryUrl(
  href: string,
  error: unknown,
  online: boolean,
): string | null {
  return online && isStartupModuleFetchFailure(error) ? buildStartupWorkerBypassUrl(href) : null;
}

const DEFERRED_STARTUP_MODULE_FAILURE_KEY = 'nanoflow.startup-module-failure.v1';
const STARTUP_BUILD_ID = /^[\d.A-Za-z-]+:\/main-[\w-]+\.js$/;

export function deferStartupModuleFailure(storage: Pick<Storage, 'setItem'>, buildId: string): void {
  // Keep one safe build fingerprint per tab. Never retain the URL, error text or stack.
  if (STARTUP_BUILD_ID.test(buildId)) storage.setItem(DEFERRED_STARTUP_MODULE_FAILURE_KEY, buildId);
}

export function takeDeferredStartupModuleFailure(storage: Pick<Storage, 'getItem' | 'removeItem'>): string | null {
  const buildId = storage.getItem(DEFERRED_STARTUP_MODULE_FAILURE_KEY);
  if (buildId === null) return null;
  storage.removeItem(DEFERRED_STARTUP_MODULE_FAILURE_KEY);
  return STARTUP_BUILD_ID.test(buildId) ? buildId : null;
}

export * from './widget-bootstrap-entry-location';
