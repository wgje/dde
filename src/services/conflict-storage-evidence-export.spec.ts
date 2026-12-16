import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictStorageService, toStoredConflictRecord, type ConflictRecord } from './conflict-storage.service';
import { LoggerService } from './logger.service';
import { AuthService } from './auth.service';
import type { Project } from '../models';

const DB_NAME = 'nanoflow-conflicts';

function minimalProject(id: string): Project {
  return {
    id, name: `project-${id}`, description: '', tasks: [], connections: [],
    createdDate: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', version: 1,
  } as Project;
}

function record(ownerUserId: string, projectId = 'proj-1'): ConflictRecord {
  return {
    projectId, ownerUserId,
    localProject: minimalProject(projectId),
    remoteProject: minimalProject(projectId),
    remoteSnapshotFresh: true,
    conflictedAt: '2026-01-03T00:00:00.000Z',
    localVersion: 1, remoteVersion: 2, reason: 'version_mismatch',
  } as ConflictRecord;
}

describe('ConflictStorageService.readConflictEvidenceForExport', () => {
  let service: ConflictStorageService;
  let currentUserId = 'user-a';
  let authFence = 'fence-a';
  const writes: string[] = [];

  const loggerCategory = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const loggerServiceMock = { category: vi.fn(() => loggerCategory) };
  const authServiceMock = {
    currentUserId: vi.fn(() => currentUserId),
    captureAuthIdentityFence: vi.fn(() => authFence),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    writes.length = 0;
    currentUserId = 'user-a';
    authFence = 'fence-a';

    const injector = Injector.create({
      providers: [
        { provide: ConflictStorageService, useClass: ConflictStorageService },
        { provide: LoggerService, useValue: loggerServiceMock },
        { provide: AuthService, useValue: authServiceMock },
      ],
    });
    service = runInInjectionContext(injector, () => injector.get(ConflictStorageService));
  });

  afterEach(async () => {
    // The constructor starts an unawaited refresh; drain it so no promotion races teardown.
    await service.refreshConflictCount();
    await service.closeStorageConnections();
    vi.unstubAllGlobals();
  });

  /** Minimal openable DB whose every write path records a violation. */
  function stubIndexedDb(initial: Array<{ scopedId?: string; ownerUserId?: string }> = [], exists = true) {
    const store = new Map(initial.map(r => [r.scopedId as string, { ...r }]));
    const opened = {
      transaction: () => {
        const tx: Partial<IDBTransaction> = {};
        const objectStore = {
          index: (name: string) => {
            if (name !== 'ownerUserId') throw new Error(`unexpected index ${name}`);
            return {
              getAll: (ownerUserId: string) => {
                const request: Partial<IDBRequest<unknown>> = {};
                queueMicrotask(() => {
                  (request as { result: unknown }).result = Array.from(store.values())
                    .filter(candidate => candidate.ownerUserId === ownerUserId);
                  request.onsuccess?.call(request as IDBRequest<unknown>, { target: request } as Event);
                });
                return request as IDBRequest<unknown>;
              },
            };
          },
          get: (scopedId: string) => {
            const request: Partial<IDBRequest<unknown>> = {};
            queueMicrotask(() => {
              (request as { result: unknown }).result = store.get(scopedId);
              request.onsuccess?.call(request as IDBRequest<unknown>, { target: request } as Event);
            });
            return request as IDBRequest<unknown>;
          },
          put: () => { writes.push('put'); throw new Error('write forbidden'); },
          delete: () => { writes.push('delete'); throw new Error('write forbidden'); },
          clear: () => { writes.push('clear'); throw new Error('write forbidden'); },
        };
        tx.objectStore = () => objectStore as unknown as IDBObjectStore;
        return tx as IDBTransaction;
      },
      close: vi.fn(),
    };

    const open = vi.fn(() => {
      const request: Partial<IDBOpenDBRequest> = { result: opened as unknown as IDBDatabase };
      if (!exists) {
        queueMicrotask(() => {
          request.onupgradeneeded?.call(request as IDBOpenDBRequest, {} as IDBVersionChangeEvent);
          (request as { transaction?: unknown }).transaction = { abort: vi.fn() };
        });
        return request as IDBOpenDBRequest;
      }
      queueMicrotask(() => request.onsuccess?.call(request as IDBOpenDBRequest, {} as Event));
      return request as IDBOpenDBRequest;
    });
    vi.stubGlobal('indexedDB', {
      databases: vi.fn(async () => (exists ? [{ name: DB_NAME, version: 2 }] : [])),
      open,
    } as unknown as IDBFactory);
    return { opened, store, open };
  }

  it('strict settlement reads reject unavailable storage instead of claiming absence', async () => {
    vi.spyOn(service as unknown as { getDb(): Promise<IDBDatabase> }, 'getDb').mockRejectedValue(new Error('read unavailable'));
    await expect(service.getConflict('proj-1', { requireCompleteRead: true })).rejects.toThrow('read unavailable');
    await expect(service.getAllConflicts({ requireCompleteRead: true })).rejects.toThrow('read unavailable');
    expect(await service.getConflict('proj-1')).toBeNull();
  });

  it('reads the exact owner-scoped IDB record without promoting or writing', async () => {
    const scoped = toStoredConflictRecord(record('user-a'), 'user-a');
    const { opened } = stubIndexedDb([scoped]);

    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });

    expect(result.status).toBe('captured');
    if (result.status !== 'captured') throw new Error('expected captured');
    expect(result.indexedDb?.projectId).toBe('proj-1');
    expect(result.fallback).toBeNull();
    expect(writes).toEqual([]);
    expect(localStorage.length).toBe(0);
    expect(opened.close).toHaveBeenCalled();
  });

  it('returns both sources as distinct records and never merges them', async () => {
    const scoped = toStoredConflictRecord(record('user-a'), 'user-a');
    stubIndexedDb([scoped]);
    const fallback = { ...record('user-a'), localVersion: 9 };
    localStorage.setItem('nanoflow.conflict.user-a.proj-1', JSON.stringify(fallback));

    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });

    expect(result.status).toBe('captured');
    if (result.status !== 'captured') throw new Error('expected captured');
    expect(result.indexedDb?.localVersion).toBe(1);
    expect(result.fallback?.localVersion).toBe(9);
    expect(writes).toEqual([]);
    // fallback promotion would clear this key; readonly read must keep it.
    expect(localStorage.getItem('nanoflow.conflict.user-a.proj-1')).not.toBeNull();
  });

  it('fails closed when the scoped and legacy fallbacks both match the owner with different bytes', async () => {
    const stored = toStoredConflictRecord(record('user-a'), 'user-a');
    stubIndexedDb([stored]);
    const scopedFallback = { ...record('user-a'), localVersion: 8 };
    const legacyFallback = { ...record('user-a'), localVersion: 9 };
    const scopedRaw = JSON.stringify(scopedFallback);
    const legacyRaw = JSON.stringify(legacyFallback);
    localStorage.setItem('nanoflow.conflict.user-a.proj-1', scopedRaw);
    localStorage.setItem('nanoflow.conflict.proj-1', legacyRaw);

    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });

    // A single fallback slot cannot carry both originals: typed fail-closed, no silent pick.
    expect(result).toEqual({ status: 'fallback-ambiguous' });
    expect(writes).toEqual([]);
    expect(localStorage.getItem('nanoflow.conflict.user-a.proj-1')).toBe(scopedRaw);
    expect(localStorage.getItem('nanoflow.conflict.proj-1')).toBe(legacyRaw);
  });

  it('keeps one fallback when the scoped and legacy copies are byte-identical', async () => {
    stubIndexedDb([]);
    const raw = JSON.stringify(record('user-a'));
    localStorage.setItem('nanoflow.conflict.user-a.proj-1', raw);
    localStorage.setItem('nanoflow.conflict.proj-1', raw);

    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });

    expect(result.status).toBe('captured');
    if (result.status !== 'captured') throw new Error('expected captured');
    expect(result.fallback?.ownerUserId).toBe('user-a');
    expect(writes).toEqual([]);
  });

  it('never adopts a foreign or ownerless legacy record beside a matching scoped fallback', async () => {
    stubIndexedDb([]);
    const scopedRaw = JSON.stringify({ ...record('user-a'), localVersion: 3 });
    localStorage.setItem('nanoflow.conflict.user-a.proj-1', scopedRaw);

    const foreignRaw = JSON.stringify(record('user-b'));
    localStorage.setItem('nanoflow.conflict.proj-1', foreignRaw);
    const foreign = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });
    expect(foreign.status).toBe('captured');
    if (foreign.status !== 'captured') throw new Error('expected captured');
    expect(foreign.fallback?.localVersion).toBe(3);
    expect(localStorage.getItem('nanoflow.conflict.proj-1')).toBe(foreignRaw);

    const anonymous = { ...record('user-a') };
    delete (anonymous as { ownerUserId?: string }).ownerUserId;
    const anonymousRaw = JSON.stringify(anonymous);
    localStorage.setItem('nanoflow.conflict.proj-1', anonymousRaw);
    const unowned = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });
    expect(unowned.status).toBe('captured');
    if (unowned.status !== 'captured') throw new Error('expected captured');
    expect(unowned.fallback?.localVersion).toBe(3);
    expect(localStorage.getItem('nanoflow.conflict.proj-1')).toBe(anonymousRaw);
    expect(writes).toEqual([]);
  });

  it('does not create a missing database and reports not-found', async () => {
    const { opened } = stubIndexedDb([], false);
    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });
    expect(result.status).toBe('not-found');
    expect(writes).toEqual([]);
    // upgrade must be abandoned; a missing DB is never created by export.
    expect(opened.close).not.toHaveBeenCalled();
  });

  it('enumerates every owner conflict and both sources in one readonly IDB open', async () => {
    const owned = toStoredConflictRecord(record('user-a', 'proj-1'), 'user-a');
    const orphanIdb = toStoredConflictRecord({
      ...record('user-a', 'orphan-project'), localVersion: 4,
    }, 'user-a');
    const foreign = toStoredConflictRecord(record('user-b', 'foreign-project'), 'user-b');
    const { open } = stubIndexedDb([owned, orphanIdb, foreign]);
    await service.refreshConflictCount();
    open.mockClear();
    const orphanFallback = { ...record('user-a', 'orphan-project'), localVersion: 5 };
    const orphanFallbackRaw = JSON.stringify(orphanFallback);
    const orphanFallbackKey = 'nanoflow.conflict.user-a.orphan-project';
    const foreignFallbackKey = 'nanoflow.conflict.user-b.foreign-project';
    const foreignFallbackRaw = JSON.stringify(record('user-b', 'foreign-project'));
    localStorage.setItem(orphanFallbackKey, orphanFallbackRaw);
    localStorage.setItem(foreignFallbackKey, foreignFallbackRaw);

    const result = await service.readAllConflictEvidenceForExport({
      ownerUserId: 'user-a', authFence: 'fence-a',
    });

    expect(open).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
    expect(result).toEqual({
      status: 'captured',
      entries: [
        {
          projectId: 'orphan-project',
          indexedDb: expect.objectContaining({ localVersion: 4 }),
          fallback: expect.objectContaining({ localVersion: 5 }),
        },
        {
          projectId: 'proj-1',
          indexedDb: expect.objectContaining({ localVersion: 1 }),
          fallback: null,
        },
      ],
    });
    expect(localStorage.getItem(orphanFallbackKey)).toBe(orphanFallbackRaw);
    expect(localStorage.getItem(foreignFallbackKey)).toBe(foreignFallbackRaw);
  });

  it('fails all-source enumeration closed on ambiguous owner fallbacks or owner/fence drift', async () => {
    stubIndexedDb([]);
    const projectId = 'ambiguous-project';
    const scopedRaw = JSON.stringify({ ...record('user-a', projectId), localVersion: 2 });
    const legacyRaw = JSON.stringify({ ...record('user-a', projectId), localVersion: 3 });
    const scopedKey = `nanoflow.conflict.user-a.${projectId}`;
    const legacyKey = `nanoflow.conflict.${projectId}`;
    localStorage.setItem(scopedKey, scopedRaw);
    localStorage.setItem(legacyKey, legacyRaw);

    await expect(service.readAllConflictEvidenceForExport({
      ownerUserId: 'user-a', authFence: 'fence-a',
    })).resolves.toEqual({ status: 'fallback-ambiguous' });
    await expect(service.readAllConflictEvidenceForExport({
      ownerUserId: 'user-a', authFence: 'stale-fence',
    })).resolves.toEqual({ status: 'owner-changed' });
    expect(localStorage.getItem(scopedKey)).toBe(scopedRaw);
    expect(localStorage.getItem(legacyKey)).toBe(legacyRaw);
  });
  it('fails closed when a scoped IDB slot contains another owner\'s record', async () => {
    const foreign = {
      ...toStoredConflictRecord(record('user-b'), 'user-b'),
      scopedId: 'user-a::proj-1',
    };
    stubIndexedDb([foreign]);

    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });

    expect(result).toEqual({ status: 'storage-failed' });
    expect(writes).toEqual([]);
  });
  it('fails closed on owner change or fence change', async () => {
    stubIndexedDb([toStoredConflictRecord(record('user-a'), 'user-a')]);
    const ownerChanged = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-b', authFence: 'fence-a',
    });
    expect(ownerChanged.status).toBe('owner-changed');

    const fenceChanged = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'stale-fence',
    });
    expect(fenceChanged.status).toBe('owner-changed');
  });

  it('does not expose a foreign owner record via projectId collision', async () => {
    stubIndexedDb([toStoredConflictRecord(record('user-b'), 'user-a')]);
    localStorage.setItem('nanoflow.conflict.user-b.proj-1', JSON.stringify(record('user-b')));

    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });
    expect(result.status).toBe('not-found');
  });

  it('returns storage-failed for corrupt fallback JSON without deleting the bytes', async () => {
    stubIndexedDb([]);
    localStorage.setItem('nanoflow.conflict.user-a.proj-1', '{not json');
    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });
    expect(result.status).toBe('storage-failed');
    expect(localStorage.getItem('nanoflow.conflict.user-a.proj-1')).toBe('{not json');
    expect(writes).toEqual([]);
  });

  it('keeps owner-changed precedence over a broken fallback', async () => {
    stubIndexedDb([]);
    localStorage.setItem('nanoflow.conflict.user-a.proj-1', '{not json');
    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'stale-fence',
    });
    expect(result.status).toBe('owner-changed');
  });

  it('collects a legacy unscoped fallback only when it names the requested owner', async () => {
    stubIndexedDb([]);
    localStorage.setItem('nanoflow.conflict.proj-1', JSON.stringify(record('user-a')));
    const result = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });
    expect(result.status).toBe('captured');
    if (result.status !== 'captured') throw new Error('expected captured');
    expect(result.fallback?.ownerUserId).toBe('user-a');
    expect(result.indexedDb).toBeNull();
  });

  it('never rebinds a legacy fallback that names another or no owner', async () => {
    stubIndexedDb([]);
    localStorage.setItem('nanoflow.conflict.proj-1', JSON.stringify(record('user-b')));
    const foreign = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });
    expect(foreign.status).toBe('not-found');

    const anonymous = { ...record('user-a') };
    delete (anonymous as { ownerUserId?: string }).ownerUserId;
    localStorage.setItem('nanoflow.conflict.proj-1', JSON.stringify(anonymous));
    const unowned = await service.readConflictEvidenceForExport('proj-1', {
      ownerUserId: 'user-a', authFence: 'fence-a',
    });
    expect(unowned.status).toBe('not-found');
    expect(localStorage.getItem('nanoflow.conflict.proj-1')).not.toBeNull();
  });
});
