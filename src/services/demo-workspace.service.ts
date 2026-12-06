import { Injectable } from '@angular/core';
import { isDevelopmentDemoWorkspace, isDevelopmentPreviewAvailable } from '../utils/demo-workspace-origin';
import { resetFocusState } from '../state/focus-stores';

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
    const demoUrl = new URL(window.location.href);
    demoUrl.hostname = '127.0.0.1';
    demoUrl.searchParams.delete('workspace');
    demoUrl.hash = '#/projects';
    window.location.assign(demoUrl.href);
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
    localStorage.setItem(DemoWorkspaceService.STORAGE_KEY, String(DemoWorkspaceService.VERSION));
  }

  openFocusExample(): void {
    if (!this.isEnabled() || typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent('dock-focus-session-toggle'));
  }

  async reset(): Promise<void> {
    if (!this.isEnabled() || typeof window === 'undefined') return;

    // Demo origin (127.0.0.1) is storage-isolated from the real localhost origin.
    // Clear every app-local store here so edits from any feature return to a clean baseline.
    resetFocusState();
    try {
      window.localStorage.clear();
      window.sessionStorage.clear();
    } catch {
      // Continue with the isolated-origin IndexedDB reset.
    }

    const indexedDb = window.indexedDB as IDBFactory & {
      databases?: () => Promise<Array<{ name?: string }>>;
    };
    const databases = await indexedDb.databases?.().catch(() => []) ?? [];
    if (databases.length === 0) {
      window.location.reload();
      return;
    }

    let reloadScheduled = false;
    const reload = () => {
      if (reloadScheduled) return;
      reloadScheduled = true;
      window.location.reload();
    };
    const deletions = databases.flatMap(database => {
      if (!database.name) return [];
      return [new Promise<void>(resolve => {
        const request = indexedDb.deleteDatabase(database.name!);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
        request.onblocked = () => {
          // App DB handles close as the current document unloads.
          setTimeout(reload, 100);
          resolve();
        };
      })];
    });
    await Promise.race([
      Promise.all(deletions),
      new Promise<void>(resolve => setTimeout(resolve, 1200)),
    ]);
    reload();
  }
}
