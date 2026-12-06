import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectOfflineSnapshotService } from './project-offline-snapshot.service';
import { AuthService } from '../../../../services/auth.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { SnapshotDurableAuthority } from '../../../../services/offline-snapshot-durable-authority';
import type { Project } from '../../../../models';
import { getOfflineSnapshotStorageKey } from './project-data.service.spec-context';

const DB_NAME = 'nanoflow-offline-snapshots';
const STORE = 'snapshots';
const snapshotKey = (owner: string) => `offline-snapshot:${owner}`;
const mirrorKey = (owner: string) => getOfflineSnapshotStorageKey(owner);

let factory: IDBFactory;
let owner: string;

beforeEach(() => {
  factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  localStorage.clear();
  owner = crypto.randomUUID();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function makeProject(name: string): Project {
  return { id: crypto.randomUUID(), name, description: '', createdDate: '2026-12-06T00:00:00Z', tasks: [], connections: [] };
}

function envelope(name: string, ownerUserId: string, savedAt: string): string {
  return JSON.stringify({ ownerUserId, savedAt, version: 1, projects: [makeProject(name)] });
}

function service(logger?: { warn: (...args: unknown[]) => void }): ProjectOfflineSnapshotService {
  const injector = Injector.create({
    providers: [
      ProjectOfflineSnapshotService,
      { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: LoggerService, useValue: { category: () => ({ debug: vi.fn(), info: vi.fn(), warn: logger?.warn ?? vi.fn(), error: vi.fn() }) } },
      { provide: SentryLazyLoaderService, useValue: { captureMessage: vi.fn(), captureException: vi.fn() } },
    ],
  });
  return runInInjectionContext(injector, () => injector.get(ProjectOfflineSnapshotService));
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, 1);
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: 'id' }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readRecord(key: string): Promise<string | null> {
  const db = await openDb();
  try {
    return await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const get = tx.objectStore(STORE).get(key);
      tx.oncomplete = () => resolve((get.result as { data?: string } | undefined)?.data ?? null);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

async function putLegacy(owner: string, payload: string): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ id: snapshotKey(owner), ownerUserId: owner, data: payload });
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

describe('offline snapshot durable integration (real service over one shared IDB factory)', () => {
  it('startup prefers a valid authority current over a newer wall-clock localStorage mirror', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory });
    try {
      const savedAt = '2026-12-06T00:00:00.000Z';
      const committed = envelope('authority current', owner, savedAt);
      const reservation = await authority.reserve({ id: crypto.randomUUID(), ownerUserId: owner, savedAt, payload: committed });
      expect((await authority.commit(reservation)).status).toBe('committed');
      // A legacy/newer wall-clock mirror that bypassed the receipt must not win.
      localStorage.setItem(mirrorKey(owner), envelope('newer legacy mirror', owner, '2099-12-31T00:00:00.000Z'));

      const result = await service().loadStartupOfflineSnapshot({ ownerUserId: owner });
      expect(result.source).toBe('idb');
      expect(result.projects[0]?.name).toBe('authority current');
    } finally { authority.close(); }
  });

  it('a corrupt authority lineage fails closed instead of promoting a newer legacy/normalized mirror', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory });
    try {
      const savedAt = '2026-12-06T00:00:00.000Z';
      const reservation = await authority.reserve({ id: crypto.randomUUID(), ownerUserId: owner, savedAt, payload: envelope('authority row', owner, savedAt) });
      const committed = await authority.commit(reservation);
      if (committed.status === 'stale') throw new Error('unexpected stale');
      // Corrupt the receipt lineage; raw rows stay but current->receipt no longer verifies.
      const db = await openDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).delete(committed.receiptId);
          tx.oncomplete = () => resolve();
          tx.onabort = tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
      localStorage.setItem(mirrorKey(owner), envelope('newer legacy mirror', owner, '2099-12-31T00:00:00.000Z'));

      const result = await service().loadStartupOfflineSnapshot({ ownerUserId: owner });
      expect(result.projectCount).toBe(0);
      expect(result.source).toBe('none');
      // Raw bytes are preserved for export/diagnostics, not overwritten.
      expect(await readRecord(snapshotKey(owner))).not.toBeNull();
    } finally { authority.close(); }
  });

  it('an older committed attempt cannot overwrite a newer committed snapshot through a delayed mirror', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory });
    try {
      const olderAt = '2026-12-06T00:00:00.000Z';
      const newerAt = '2026-12-06T00:00:01.000Z';
      const older = await authority.reserve({ id: crypto.randomUUID(), ownerUserId: owner, savedAt: olderAt, payload: envelope('older', owner, olderAt) });
      const newer = await authority.reserve({ id: crypto.randomUUID(), ownerUserId: owner, savedAt: newerAt, payload: envelope('newer', owner, newerAt) });
      expect((await authority.commit(older)).status).toBe('committed');
      expect((await authority.commit(newer)).status).toBe('committed');
      // Newer owns the durable snapshot; the older realm's late mirror must skip, not clobber.
      const olderMirror = await authority.mirrorCurrent({ ownerUserId: owner, candidateId: older.candidateId }, (payload) => {
        localStorage.setItem(mirrorKey(owner), payload);
        return true;
      });
      expect(olderMirror.status).toBe('skipped-newer-current');
      // The older mirror was skipped entirely, so it never wrote its stale bytes to LS.
      const mirrorAfterSkip = localStorage.getItem(mirrorKey(owner));
      expect(mirrorAfterSkip === null || JSON.parse(mirrorAfterSkip).projects[0]?.name !== 'older').toBe(true);
      // The authoritative current is still the newer candidate.
      const current = await authority.readCommittedCurrent(owner);
      expect(current && JSON.parse(current.payload).projects[0].name).toBe('newer');
    } finally { authority.close(); }
  });

  it('its own current mirror publishes, while a missing lineage fails closed', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory });
    try {
      const savedAt = '2026-12-06T00:00:00.000Z';
      const reservation = await authority.reserve({ id: crypto.randomUUID(), ownerUserId: owner, savedAt, payload: envelope('mirrored', owner, savedAt) });
      expect((await authority.commit(reservation)).status).toBe('committed');
      const mirrored = await authority.mirrorCurrent({ ownerUserId: owner, candidateId: reservation.candidateId }, (payload) => {
        localStorage.setItem(mirrorKey(owner), payload);
        return true;
      });
      expect(mirrored.status).toBe('mirrored');
      expect(JSON.parse(localStorage.getItem(mirrorKey(owner)) ?? '{}').projects[0]?.name).toBe('mirrored');

      await expect(authority.mirrorCurrent({ ownerUserId: owner, candidateId: crypto.randomUUID() }, () => true)).rejects.toBeDefined();
    } finally { authority.close(); }
  });

  it('when the durable write fails but localStorage succeeds, the attempt is retained and never ACKed', async () => {
    const warns: unknown[] = [];
    const svc = service({ warn: (...a: unknown[]) => warns.push(a) });
    const internals = svc as unknown as { saveSnapshotToIDB(...a: unknown[]): Promise<void> };
    const failIdb = vi.spyOn(internals, 'saveSnapshotToIDB').mockRejectedValue(new DOMException('synthetic IDB outage', 'AbortError'));
    const name = 'idb-fail local retained';
    try {
      await expect(svc.saveOfflineSnapshotAndWait([makeProject(name)], owner)).rejects.toBeDefined();
      const mirror = localStorage.getItem(mirrorKey(owner));
      expect(mirror).not.toBeNull();
      expect(JSON.parse(mirror ?? '{}').projects[0].name).toBe(name);
    } finally { failIdb.mockRestore(); }
  }, 10000);
  it('without IndexedDB the real service preserves an exportable localStorage image but never falsely ACKs', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const svc = service();
    const payloadName = 'no-idb local image';
    await expect(svc.saveOfflineSnapshotAndWait([makeProject(payloadName)], owner)).rejects.toBeDefined();

    const persistedMirror = localStorage.getItem(mirrorKey(owner));
    expect(persistedMirror).not.toBeNull();
    expect(JSON.parse(persistedMirror ?? '{}').projects[0].name).toBe(payloadName);
    // The recoverable image is still loadable locally.
    expect(svc.loadOfflineSnapshot({ ownerUserId: owner, allowOwnerHint: false })?.[0]?.name).toBe(payloadName);
  }, 10000);
});
