import { hasWidgetBootstrapFlag } from './startup-route-params';

export const WIDGET_BOOTSTRAP_URL_TELEMETRY_LABEL = '[widget-bootstrap]';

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
