import { environment } from '../environments/environment';

declare global {
  interface Window {
    __NANOFLOW_DIRECT_PREVIEW__?: boolean;
    __NANOFLOW_DEV_DEMO_ENABLED__?: boolean;
    __NANOFLOW_DEMO_WORKSPACE__?: boolean;
  }
}

const REAL_DEV_HOST = 'localhost';
const DEMO_DEV_HOST = '127.0.0.1';
const DEMO_HOST_PATTERN = /^demo-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.localhost$/i;

export function isDemoWorkspaceHost(hostname: string): boolean {
  return hostname.toLowerCase() === DEMO_DEV_HOST || DEMO_HOST_PATTERN.test(hostname);
}

/** A reset changes origin, never clears or migrates the previous origin's storage. */
export function buildFreshDemoWorkspaceUrl(currentHref: string, identity: string = crypto.randomUUID()): URL {
  const host = 'demo-' + identity + '.localhost';
  if (!DEMO_HOST_PATTERN.test(host)) throw new Error('invalid-demo-workspace-identity');
  const next = new URL(currentHref);
  if (!['http:', 'https:'].includes(next.protocol)) throw new Error('invalid-demo-workspace-protocol');
  next.hostname = host;
  next.pathname = '/';
  next.search = '';
  next.hash = '#/projects';
  return next;
}

export function isDevelopmentPreviewAvailable(): boolean {
  return !environment.production
    && typeof window !== 'undefined'
    && window.__NANOFLOW_DEV_DEMO_ENABLED__ === true
    && (window.location.hostname.toLowerCase() === REAL_DEV_HOST || isDemoWorkspaceHost(window.location.hostname));
}

export function isDevelopmentDemoWorkspace(): boolean {
  return isDevelopmentPreviewAvailable()
    && isDemoWorkspaceHost(window.location.hostname)
    && window.__NANOFLOW_DEMO_WORKSPACE__ === true;
}
