import { Injector, runInInjectionContext } from '@angular/core';
import { randomUUID } from 'node:crypto';
import { OfflineSnapshotWriteOrderController } from '../../../../services/offline-snapshot-write-order.controller';
import { OfflineSnapshotWriteDeferredError } from '../../../../services/offline-snapshot-write-deferred.error';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectOfflineSnapshotService } from './project-offline-snapshot.service';
import { AuthService } from '../../../../services/auth.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import type { Project } from '../../../../models';
import { getOfflineSnapshotRecordId, getOfflineSnapshotStorageKey } from './project-data.service.spec-context';

let owner: string;
const injectors: Injector[] = [];
beforeEach(() => { vi.stubGlobal('indexedDB', new IDBFactory()); owner = randomUUID(); });
afterEach(() => {
  for (const injector of injectors.splice(0)) if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
function service(): ProjectOfflineSnapshotService {
  const injector = Injector.create({ providers: [ProjectOfflineSnapshotService,
    { provide: AuthService, useValue: { currentUserId: () => owner } },
    { provide: LoggerService, useValue: { category: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } },
    { provide: SentryLazyLoaderService, useValue: { captureMessage: vi.fn(), captureException: vi.fn() } },
  ] });
  injectors.push(injector);
  const instance = runInInjectionContext(injector, () => injector.get(ProjectOfflineSnapshotService));
  // Each tab has its own JavaScript singleton. Share only real persistence and the restore fence.
  (instance as unknown as { writeOrder: OfflineSnapshotWriteOrderController }).writeOrder = new OfflineSnapshotWriteOrderController();
  return instance;
}
function project(name: string): Project {
  return { id: randomUUID(), name, description: '', createdDate: '2026-12-06T00:00:00Z', tasks: [], connections: [] };
}
async function readPayload(): Promise<string | null> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('nanoflow-offline-snapshots', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('snapshots', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try { return await new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', 'readonly'); const get = tx.objectStore('snapshots').get(getOfflineSnapshotRecordId(owner));
    tx.oncomplete = () => resolve(get.result?.data ?? null); tx.onabort = tx.onerror = () => reject(tx.error);
  }); } finally { db.close(); }
}

describe('offline snapshot ordering across isolated realm-local controllers (shared durable stores)', () => {
  it('a deferred older realm cannot overwrite a newer acknowledged realm', async () => {
    const older = service(); const newer = service();
    const set = localStorage.setItem.bind(localStorage); let failed = false;
    const failOnce = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (!failed && key.startsWith('nanoflow.local-backup-ui-writer-active.')) {
        failed = true; throw new DOMException('synthetic writer failure', 'SecurityError');
      }
      set(key, value);
    });
    try {
      older.saveOfflineSnapshot([project('old deferred from instance A')], owner);
      await vi.waitFor(() => expect(failed).toBe(true)); await Promise.resolve(); await Promise.resolve();
      await newer.saveOfflineSnapshotAndWait([project('new committed from instance B')], owner);
      expect(JSON.parse((await readPayload())!).projects[0].name).toBe('new committed from instance B');
      await new Promise(resolve => setTimeout(resolve, 180));
      expect(JSON.parse((await readPayload())!).projects[0].name).toBe('new committed from instance B');
      expect(JSON.parse(localStorage.getItem(getOfflineSnapshotStorageKey(owner))!).projects[0].name).toBe('new committed from instance B');
    } finally { failOnce.mockRestore(); }
  });

  it('a delayed older realm cannot overwrite a newer durable commit', async () => {
    const older = service(); const newer = service();
    let release!: () => void; let started!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const internals = older as unknown as { saveSnapshotToIDB(...args: [string, string, ...unknown[]]): Promise<void> };
    const write = internals.saveSnapshotToIDB.bind(older);
    const heldWrite = vi.spyOn(internals, 'saveSnapshotToIDB').mockImplementation(async (...args: [string, string, ...unknown[]]) => { started(); await held; await write(...args); });
    const first = older.saveOfflineSnapshotAndWait([project('first instance held')], owner);
    let second: Promise<void> | null = null;
    try {
      await entered;
      second = newer.saveOfflineSnapshotAndWait([project('second instance latest')], owner);
      await Promise.resolve(); await Promise.resolve();
      await second; release(); await expect(first).rejects.toBeInstanceOf(OfflineSnapshotWriteDeferredError);
      expect(JSON.parse((await readPayload())!).projects[0].name).toBe('second instance latest');
    } finally { release(); await first.catch(() => undefined); await second?.catch(() => undefined); heldWrite.mockRestore(); }
  });

  it('a snapshot captured first stays older when its chunk hashing finishes last', async () => {
    const older = service();
    const newer = service();
    let enteredHash!: () => void;
    let releaseHash!: () => void;
    const started = new Promise<void>(resolve => { enteredHash = resolve; });
    const held = new Promise<void>(resolve => { releaseHash = resolve; });
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const hash = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (algorithm, data) => {
      enteredHash();
      await held;
      return digest(algorithm, data);
    });
    const first = older.saveOfflineSnapshotAndWait([project('old projection')], owner);
    try {
      await started;
      await newer.saveOfflineSnapshotAndWait([project('new projection')], owner);
      releaseHash();
      await expect(first).rejects.toBeInstanceOf(OfflineSnapshotWriteDeferredError);
      expect(JSON.parse((await readPayload())!).projects[0].name).toBe('new projection');
      expect(JSON.parse(localStorage.getItem(getOfflineSnapshotStorageKey(owner))!).projects[0].name).toBe('new projection');
    } finally {
      releaseHash();
      await first.catch(() => undefined);
      hash.mockRestore();
    }
  });
});
