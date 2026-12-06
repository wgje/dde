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
const LOOPBACK_HOSTS = new Set([REAL_DEV_HOST, DEMO_DEV_HOST]);

export function isDevelopmentPreviewAvailable(): boolean {
  return !environment.production
    && typeof window !== 'undefined'
    && window.__NANOFLOW_DEV_DEMO_ENABLED__ === true
    && LOOPBACK_HOSTS.has(window.location.hostname.toLowerCase());
}

export function isDevelopmentDemoWorkspace(): boolean {
  return isDevelopmentPreviewAvailable()
    && window.location.hostname.toLowerCase() === DEMO_DEV_HOST
    && window.__NANOFLOW_DEMO_WORKSPACE__ === true;
}
