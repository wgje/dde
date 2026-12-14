import { resolveStartupEntryIntent } from './startup-entry-intent';

const WORKER_BYPASS_PARAM = 'ngsw-bypass';

export interface WidgetBootstrapWorkerBypassHistory {
  readonly state: unknown;
  replaceState(state: unknown, unused: string, url?: string | URL | null): void;
}

export interface WidgetBootstrapWorkerBypassLocation {
  readonly href: string;
}

function browserLocation(): WidgetBootstrapWorkerBypassLocation | null {
  return typeof window === 'undefined' ? null : window.location;
}

function browserHistory(): WidgetBootstrapWorkerBypassHistory | null {
  return typeof window === 'undefined' ? null : window.history;
}

/**
 * Consume the one-shot service-worker bypass only on a valid widget bootstrap URL.
 * The fragment (including the ticket) and every other top-level parameter are preserved.
 * A replaceState failure is deliberately non-blocking for application startup.
 */
export function consumeWidgetBootstrapWorkerBypass(
  location: WidgetBootstrapWorkerBypassLocation | null = browserLocation(),
  history: WidgetBootstrapWorkerBypassHistory | null = browserHistory(),
): boolean {
  try {
    if (!location || !history || !location.href) return false;
    const url = new URL(location.href);
    if (!url.searchParams.has(WORKER_BYPASS_PARAM)) return false;
    const intent = resolveStartupEntryIntent(location.href);
    if (intent?.androidWidgetBootstrap !== true) return false;
    url.searchParams.delete(WORKER_BYPASS_PARAM);
    history.replaceState(history.state, '', url.href);
    return true;
  } catch {
    return false;
  }
}
