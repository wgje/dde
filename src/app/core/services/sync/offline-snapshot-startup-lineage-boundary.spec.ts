import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { SnapshotDurableAuthority } from '../../../../services/offline-snapshot-durable-authority';
import { ProjectOfflineSnapshotService } from './project-offline-snapshot.service';
import { AuthService } from '../../../../services/auth.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { StartupPlaceholderStateService } from '../../../../services/startup-placeholder-state.service';
import type { Project } from '../../../../models';
import { getOfflineSnapshotStorageKey, getOfflineSnapshotRecordId } from './project-data.service.spec-context';

let injector: Injector;
let owner: string;
let service: ProjectOfflineSnapshotService;
const savedAt = '2026-12-06T00:00:00.000Z';

function project(name: string): Project {
  return { id: crypto.randomUUID(), name, description: '', tasks: [], connections: [], createdDate: savedAt };
}
async function mutateRows(change: (store: IDBObjectStore, rows: Record<string, unknown>[]) => void) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('nanoflow-offline-snapshots');
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('snapshots', 'readwrite');
      const store = tx.objectStore('snapshots'); const all = store.getAll();
      all.onsuccess = () => change(store, all.result);
      tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

beforeEach(() => {
  owner = crypto.randomUUID();
  vi.stubGlobal('indexedDB', new IDBFactory());
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  injector = Injector.create({ providers: [ProjectOfflineSnapshotService,
    { provide: AuthService, useValue: { currentUserId: () => owner, captureAuthIdentityFence: () => `1:${owner}` } },
    { provide: StartupPlaceholderStateService, useValue: { isHintOnlyActive: () => false } },
    { provide: LoggerService, useValue: { category: () => log } },
    { provide: SentryLazyLoaderService, useValue: { captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() } },
  ] });
  service = runInInjectionContext(injector, () => injector.get(ProjectOfflineSnapshotService));
});
afterEach(() => {
  if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
  localStorage.removeItem(getOfflineSnapshotStorageKey(owner));
  vi.unstubAllGlobals();
});

describe('startup snapshot committed lineage boundary', () => {
  it('valid committed authority beats a newer wall-clock legacy mirror', async () => {
    await service.saveOfflineSnapshotAndWait([project('verified committed')], owner);
    const legacy = JSON.stringify({ ownerUserId: owner, savedAt: '2099-01-01T00:00:00.000Z', projects: [project('unverified newer clock')] });
    localStorage.setItem(getOfflineSnapshotStorageKey(owner), legacy);
    const startup = await service.loadStartupOfflineSnapshot({ ownerUserId: owner });
    expect(startup.projects.map(row => row.name)).toEqual(['verified committed']);
    expect(localStorage.getItem(getOfflineSnapshotStorageKey(owner))).toBe(legacy);
  });

  it('migration of a valid legacy mirror preserves its exact savedAt/bytes in committed authority', async () => {
    const original = JSON.stringify({ ownerUserId: owner, savedAt, projects: [project('legacy original')] });
    localStorage.setItem(getOfflineSnapshotStorageKey(owner), original);
    const startup = await service.loadStartupOfflineSnapshot({ ownerUserId: owner });
    expect(startup.projects.map(row => row.name)).toEqual(['legacy original']);
    expect(startup.migratedLegacy).toBe(true);
    const authority = new SnapshotDurableAuthority({ indexedDB, ownerUserId: owner });
    try {
      const committed = await authority.readCommittedCurrent(owner);
      expect(committed).not.toBeNull();
      expect(committed!.payload).toBe(original);
      expect(committed!.savedAt).toBe(savedAt);
    } finally { authority.close(); }
    expect(localStorage.getItem(getOfflineSnapshotStorageKey(owner))).toBe(original);
  });
  it('missing receipt cannot silently become valid legacy authority on startup', async () => {
    await service.saveOfflineSnapshotAndWait([project('original committed')], owner);
    const originalMirror = localStorage.getItem(getOfflineSnapshotStorageKey(owner));
    await mutateRows((store, rows) => {
      for (const row of rows) if (row['kind'] === 'receipt') store.delete(row['id'] as string);
    });
    const startup = await service.loadStartupOfflineSnapshot({ ownerUserId: owner });
    expect(startup.projects).toEqual([]);
    expect(startup.source).toBe('none');
    expect(localStorage.getItem(getOfflineSnapshotStorageKey(owner))).toBe(originalMirror);
  });

  it('legacy mutation of a committed row cannot bypass a broken receipt lineage', async () => {
    await service.saveOfflineSnapshotAndWait([project('original committed')], owner);
    const replacement = JSON.stringify({ ownerUserId: owner, savedAt: '2099-01-01T00:00:00.000Z', projects: [project('legacy overwritten row')] });
    await mutateRows(store => store.put({ id: getOfflineSnapshotRecordId(owner), ownerUserId: owner, data: replacement }));
    const startup = await service.loadStartupOfflineSnapshot({ ownerUserId: owner });
    expect(startup.projects).toEqual([]);
    expect(startup.source).toBe('none');
  });
});