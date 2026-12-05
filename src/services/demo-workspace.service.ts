import { Injectable } from '@angular/core';
import { isDevelopmentDemoWorkspace, isDevelopmentPreviewAvailable, buildFreshDemoWorkspaceUrl } from '../utils/demo-workspace-origin';

export type DemoWorkspaceMode = 'disabled' | 'demo' | 'real';

@Injectable({ providedIn: 'root' })
export class DemoWorkspaceService {
  static readonly VERSION = 1;
  static readonly STORAGE_KEY = 'nanoflow.demo-workspace.v1';


  get mode(): DemoWorkspaceMode {
    if (!isDevelopmentPreviewAvailable()) return 'disabled';
    return isDevelopmentDemoWorkspace() ? 'demo' : 'real';
  }

  isEnabled(): boolean { return this.mode === 'demo'; }
  isDevelopmentPreviewAvailable(): boolean { return isDevelopmentPreviewAvailable(); }

  openDemoWorkspace(): void {
    if (!isDevelopmentPreviewAvailable() || typeof window === 'undefined' || this.isEnabled()) return;
    this.navigate(buildFreshDemoWorkspaceUrl(window.location.href));
  }

  openRealWorkspace(): void {
    if (!this.isEnabled() || typeof window === 'undefined') return;
    const realUrl = new URL(window.location.href);
    realUrl.hostname = 'localhost';
    realUrl.searchParams.set('workspace', 'real');
    realUrl.hash = '#/projects';
    window.location.assign(realUrl.href);
  }

  markInitialized(): void {
    if (!this.isEnabled() || typeof localStorage === 'undefined') return;
    try { localStorage.setItem(DemoWorkspaceService.STORAGE_KEY, String(DemoWorkspaceService.VERSION)); }
    catch { /* Storage denial must not interrupt the working editor. */ }
  }

  openFocusExample(): void {
    if (!this.isEnabled() || typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent('dock-focus-session-toggle'));
  }

  protected navigate(url: URL): void {
    window.location.assign(url.href);
  }

  async reset(): Promise<void> {
    if (!this.isEnabled() || typeof window === 'undefined') return;
    // Retain the old workspace and every queue/backup. A new UUID origin has
    // fresh storage, while refreshes keep the current workspace stable.
    this.navigate(buildFreshDemoWorkspaceUrl(window.location.href));
  }
}
