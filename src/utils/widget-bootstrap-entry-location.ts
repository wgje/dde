import { hasWidgetBootstrapFlag } from './startup-route-params';

export const WIDGET_BOOTSTRAP_URL_TELEMETRY_LABEL = '[widget-bootstrap]';

export const WORKSPACE_LOGIN_HANDOFF_STORAGE_KEY = 'nanoflow.workspace-login-handoff';
const WORKSPACE_LOGIN_HANDOFF_VALUE = '1';

/** Marks one explicit widget-entry login handoff for the same-origin workspace. */
export function requestWorkspaceLoginHandoff(storage: Storage | null | undefined): void {
  try {
    storage?.setItem(WORKSPACE_LOGIN_HANDOFF_STORAGE_KEY, WORKSPACE_LOGIN_HANDOFF_VALUE);
  } catch {
    // Storage may be blocked; the normal workspace login surfaces remain available.
  }
}

/** Consumes only the fixed one-time handoff marker and never touches widget bootstrap data. */
export function consumeWorkspaceLoginHandoff(storage: Storage | null | undefined): boolean {
  try {
    if (!storage || storage.getItem(WORKSPACE_LOGIN_HANDOFF_STORAGE_KEY) !== WORKSPACE_LOGIN_HANDOFF_VALUE) {
      return false;
    }
    storage.removeItem(WORKSPACE_LOGIN_HANDOFF_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/**
 * The route must enter the minimal bootstrap island whenever the bootstrap flag
 * is present, even if the envelope is corrupt and request parsing later fails.
 * Falling through to the ordinary App would mount workspace services and the
 * previous page Guard before the island can reject the request safely.
 */
export function isWidgetBootstrapEntryLocation(routeUrl: string | null | undefined): boolean {
  if (!routeUrl) return false;
  const hashIndex = routeUrl.indexOf('#');
  if (hashIndex >= 0) {
    const hash = routeUrl.slice(hashIndex);
    if (hash.startsWith('#/widget-bootstrap') || hash.startsWith('#!/widget-bootstrap')) {
      return true;
    }
  }
  return hasWidgetBootstrapFlag(routeUrl);
}

/** Return a fixed safe label for sensitive startup routes, or null for ordinary URLs. */
export function resolveSensitiveStartupUrlLabel(
  routeUrl: string | null | undefined,
  authCallbackTelemetryBlocked: boolean,
): string | null {
  if (isWidgetBootstrapEntryLocation(routeUrl)) return WIDGET_BOOTSTRAP_URL_TELEMETRY_LABEL;
  return authCallbackTelemetryBlocked ? '[auth-callback]' : null;
}

export interface StartupErrorLogFields {
  readonly message: string;
  readonly detail: unknown;
}

/** Never forward raw error text or ticket-bearing URLs from sensitive startup routes. */
export function formatStartupErrorLog(
  message: string,
  error: unknown,
  sensitiveStartupUrlLabel: string | null,
): StartupErrorLogFields {
  if (sensitiveStartupUrlLabel !== null) {
    return { message: sensitiveStartupUrlLabel, detail: '[redacted]' };
  }
  return { message, detail: error || '' };
}
