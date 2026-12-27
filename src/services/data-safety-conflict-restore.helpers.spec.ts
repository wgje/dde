import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  getConflictFallbackKey,
  toStoredConflictRecord,
  type ConflictRecord,
  type StoredConflictRecord,
} from './conflict-storage.helpers';
import { ConflictStorageService } from './conflict-storage.service';
import { LoggerService } from './logger.service';
import { AuthService } from './auth.service';
import {
  projectConflictRestoreSnapshot,
  readConflictRestoreSnapshot,
  restoreConflictRestoreSnapshot,
  restoreConflicts,
  type DataSafetyConflictRestoreSnapshot,
} from './data-safety-conflict-restore.helpers';
import type { DataSafetyExportPackage } from './data-safety-package';

const OWNER_USER_ID = 'restore-owner';

function createConflict(
  projectId: string,
  name: string,
  conflictedAt: string,
  localVersion: number,
  operationId?: string,
): ConflictRecord {
  return {
    projectId,
    ownerUserId: OWNER_USER_ID,
    localProject: {
      id: projectId,
      name,
      description: '',
      createdDate: '2026-06-26T00:00:00.000Z',
      updatedAt: '2026-06-26T00:00:00.000Z',
      version: localVersion,
      tasks: [],
      connections: [],
    },
    conflictedAt,
    localVersion,
    reason: 'version_mismatch',
    operationConflicts: operationId ? [{
      actionType: 'task:update',
      entityType: 'task',
      entityId: `${projectId}-task`,
      projectId,
      operationId,
      localEntity: { id: `${projectId}-task`, title: name } as never,
      message: `Conflict ${operationId}`,
      conflictedAt,
      reason: 'remote-newer',
    }] : undefined,
  };
}

function createConflictDb(initialRecords: StoredConflictRecord[] = []): {
  database: IDBDatabase;
  readOwnerRecords(ownerUserId: string): StoredConflictRecord[];
} {
  const records = new Map(initialRecords.map(record => [record.scopedId, { ...record }]));

  const createRequest = <T>(resolver: () => T): IDBRequest<T> => {
    const request: Partial<IDBRequest<T>> = {};
    queueMicrotask(() => {
      try {
        (request as { result: T }).result = resolver();
        request.onsuccess?.call(request as IDBRequest<T>, { target: request } as Event);
      } catch (error) {
        (request as { error: DOMException }).error = error as DOMException;
        request.onerror?.call(request as IDBRequest<T>, { target: request } as Event);
      }
    });
    return request as IDBRequest<T>;
  };

  const database = {
    transaction: () => {
      const transaction: Partial<IDBTransaction> = {};
      let completionScheduled = false;
      const scheduleComplete = () => {
        if (completionScheduled) return;
        completionScheduled = true;
        queueMicrotask(() => transaction.oncomplete?.call(
          transaction as IDBTransaction,
          { target: transaction } as Event,
        ));
      };
      const store = {
        get: (scopedId: string) => createRequest(() => records.get(scopedId) ?? null),
        put: (record: StoredConflictRecord) => createRequest(() => {
          records.set(record.scopedId, { ...record });
          scheduleComplete();
          return record.scopedId;
        }),
        delete: (scopedId: string) => createRequest(() => {
          records.delete(scopedId);
          scheduleComplete();
          return undefined;
        }),
        index: () => ({
          getAll: (ownerUserId: string) => createRequest(() => (
            Array.from(records.values())
              .filter(record => record.ownerUserId === ownerUserId)
              .sort((left, right) => left.scopedId.localeCompare(right.scopedId))
          )),
        }),
      };
      transaction.objectStore = () => store as unknown as IDBObjectStore;
      return transaction as IDBTransaction;
    },
    close: vi.fn(),
  } as unknown as IDBDatabase;

  return {
    database,
    readOwnerRecords: ownerUserId => Array.from(records.values())
      .filter(record => record.ownerUserId === ownerUserId)
      .sort((left, right) => left.scopedId.localeCompare(right.scopedId)),
  };
}

function createConflictStorageService(): ConflictStorageService {
  const injector = Injector.create({
    providers: [
      { provide: ConflictStorageService, useClass: ConflictStorageService },
      {
        provide: LoggerService,
        useValue: {
          category: () => ({
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
          }),
        },
      },
      { provide: AuthService, useValue: { currentUserId: () => OWNER_USER_ID } },
    ],
  });
  return runInInjectionContext(injector, () => injector.get(ConflictStorageService));
}


function stubIndexedDbOpenFailure(): void {
  vi.stubGlobal('indexedDB', {
    open: vi.fn(() => {
      const request: { onerror?: () => void; result?: unknown } = {};
      queueMicrotask(() => request.onerror?.());
      return request;
    }),
  });
}

function createMinimalConflictPackage(conflict: ConflictRecord): DataSafetyExportPackage {
  return {
    schemaVersion: 1,
    exportedAt: '2026-06-26T02:00:00.000Z',
    ownerUserId: OWNER_USER_ID,
    app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
    localData: {
      projects: [{ ...conflict.localProject }],
      tasks: [],
      connections: [],
      syncCursors: [],
    },
    localState: {
      retryQueue: [],
      actionQueue: [],
      deadLetters: [],
      conflicts: [conflict],
      taskTombstones: [],
      connectionTombstones: [],
    },
    syncSnapshot: {
      syncState: { lastSyncTime: null, pendingCount: 0 },
      projectCursors: [],
      queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
    },
    replayLog: [],
    replayPlan: { planId: 'test-plan', generatedAt: 0, summary: { retryQueue: 0, actionQueue: 0, auditLog: 0 }, steps: [] },
    lastWriteExplain: null,
    integrity: { tableCounts: {}, checksum: 'test-checksum' },
  } as unknown as DataSafetyExportPackage;
}

describe('projectConflictRestoreSnapshot', () => {
  let service: ConflictStorageService | null = null;

  afterEach(async () => {
    if (service) await service.closeStorageConnections();
    service = null;
    localStorage.clear();
  });

  it('projects existing, merged, and new conflicts to the same IndexedDB state as saveConflict', async () => {
    const indexedRecord = toStoredConflictRecord(
      createConflict('project-a', 'Indexed version', '2026-06-26T01:00:00.000Z', 2, 'op-indexed'),
      OWNER_USER_ID,
    );
    const fallbackRecord = createConflict(
      'project-a',
      'Fallback version',
      '2026-06-26T01:05:00.000Z',
      3,
      'op-fallback',
    );
    const incoming = [
      createConflict('project-a', 'Backup version', '2026-06-26T01:10:00.000Z', 4, 'op-backup'),
      createConflict('project-b', 'Backup new project', '2026-06-26T01:15:00.000Z', 1, 'op-new'),
    ];
    const fallbackKey = getConflictFallbackKey('project-a', OWNER_USER_ID);
    const fallbackRaw = JSON.stringify(fallbackRecord);
    const preImage: DataSafetyConflictRestoreSnapshot = {
      indexedDbRecords: [indexedRecord],
      fallbackLocalStorageEntries: { [fallbackKey]: fallbackRaw },
    };
    const target = projectConflictRestoreSnapshot(preImage, incoming, OWNER_USER_ID);
    const db = createConflictDb([indexedRecord]);
    service = createConflictStorageService();
    vi.spyOn(service, 'refreshConflictCount').mockResolvedValue(undefined);
    vi.spyOn(service as unknown as { getDb: () => Promise<IDBDatabase> }, 'getDb')
      .mockResolvedValue(db.database);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    localStorage.setItem(fallbackKey, fallbackRaw);

    for (const conflict of incoming) {
      await expect(service.saveConflict(conflict, { restoreWriterContinuation: true })).resolves.toBe(true);
    }

    expect({
      indexedDbRecords: db.readOwnerRecords(OWNER_USER_ID),
      fallbackLocalStorageEntries: { [fallbackKey]: localStorage.getItem(fallbackKey)! },
    }).toEqual(target);
    expect(target.indexedDbRecords?.find(record => record.projectId === 'project-a')?.operationConflicts)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ operationId: 'op-indexed' }),
        expect.objectContaining({ operationId: 'op-fallback' }),
        expect.objectContaining({ operationId: 'op-backup' }),
      ]));
  });

  it('projects fallback-only merges to the same localStorage value as saveConflict', async () => {
    const existing = createConflict(
      'project-a',
      'Existing local fallback',
      '2026-06-26T01:00:00.000Z',
      2,
      'op-existing',
    );
    const incoming = createConflict(
      'project-a',
      'Backup conflict',
      '2026-06-26T01:05:00.000Z',
      3,
      'op-backup',
    );
    const fallbackKey = getConflictFallbackKey('project-a', OWNER_USER_ID);
    const fallbackRaw = JSON.stringify(existing);
    const preImage: DataSafetyConflictRestoreSnapshot = {
      indexedDbRecords: null,
      fallbackLocalStorageEntries: { [fallbackKey]: fallbackRaw },
    };
    const target = projectConflictRestoreSnapshot(preImage, [incoming], OWNER_USER_ID);
    service = createConflictStorageService();
    vi.spyOn(service, 'refreshConflictCount').mockResolvedValue(undefined);
    vi.spyOn(service as unknown as { getDb: () => Promise<IDBDatabase> }, 'getDb')
      .mockRejectedValue(new Error('IndexedDB unavailable'));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    localStorage.setItem(fallbackKey, fallbackRaw);

    await expect(
      service.saveConflict(incoming, { restoreWriterContinuation: true }),
    ).resolves.toBe(true);

    expect({
      indexedDbRecords: null,
      fallbackLocalStorageEntries: { [fallbackKey]: localStorage.getItem(fallbackKey)! },
    }).toEqual(target);
    expect(JSON.parse(localStorage.getItem(fallbackKey) ?? 'null')).toEqual(
      expect.objectContaining({
        localProject: expect.objectContaining({ name: 'Backup conflict' }),
        operationConflicts: expect.arrayContaining([
          expect.objectContaining({ operationId: 'op-existing' }),
          expect.objectContaining({ operationId: 'op-backup' }),
        ]),
      }),
    );
  });
});


describe('conflict restore IDB fallback failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('captures owner fallback when IndexedDB open fails during pre-image read', async () => {
    const conflict = createConflict('project-fallback-read', 'fallback', '2026-06-26T02:00:00.000Z', 1, 'op-fallback-read');
    const key = getConflictFallbackKey(conflict.projectId, OWNER_USER_ID);
    localStorage.setItem(key, JSON.stringify(conflict));
    stubIndexedDbOpenFailure();

    const snapshot = await readConflictRestoreSnapshot(OWNER_USER_ID);

    expect(snapshot.indexedDbRecords).toBeNull();
    expect(snapshot.fallbackLocalStorageEntries[key]).toBe(JSON.stringify(conflict));
  });

  it('restores the fallback path when IndexedDB open fails during forward restore', async () => {
    const conflict = createConflict('project-fallback-restore', 'restore', '2026-06-26T02:01:00.000Z', 1);
    const key = getConflictFallbackKey(conflict.projectId, OWNER_USER_ID);
    stubIndexedDbOpenFailure();

    await restoreConflicts(createMinimalConflictPackage(conflict));

    expect(localStorage.getItem(key)).toBe(JSON.stringify(conflict));
  });

  it('restores fallback before failing closed when IDB rollback is unavailable', async () => {
    const conflict = createConflict('project-fallback-rollback', 'rollback', '2026-06-26T02:02:00.000Z', 1, 'op-fallback-rollback');
    const key = getConflictFallbackKey(conflict.projectId, OWNER_USER_ID);
    const raw = JSON.stringify(conflict);
    stubIndexedDbOpenFailure();

    await expect(restoreConflictRestoreSnapshot(OWNER_USER_ID, {
      indexedDbRecords: [toStoredConflictRecord(conflict, OWNER_USER_ID)],
      fallbackLocalStorageEntries: { [key]: raw },
    })).rejects.toThrow('IndexedDB unavailable');
    expect(localStorage.getItem(key)).toBe(raw);
  });
});

describe('legacy conflict digest restore', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  async function readAll(storeName: string, databaseName: string): Promise<unknown[]> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const transaction = db.transaction([storeName], 'readonly');
      const request = transaction.objectStore(storeName).getAll();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result ?? []);
    });
    db.close();
    return records;
  }

  it('archives legacy raw digests before writing a compact restored conflict', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const projectId = 'project-legacy-restore';
    const rawPayloadDigest = JSON.stringify({ conflictHandoff: { legacyBlob: 'r'.repeat(20_000) } });
    const rawConflictFingerprint = JSON.stringify({ conflictedAt: '2026-06-26T02:00:00.000Z', legacyBlob: 'f'.repeat(2_000) });
    const conflict = {
      ...createConflict(projectId, 'legacy restore', '2026-06-26T02:00:00.000Z', 1),
      acknowledged: true,
      retiredLocalHandoffs: [{
        ownerUserId: OWNER_USER_ID,
        projectId,
        actionId: 'legacy-action',
        operationId: 'legacy-operation',
        payloadDigest: rawPayloadDigest,
        conflictFingerprint: rawConflictFingerprint,
        reservationId: 'legacy-reservation',
      }],
    } as ConflictRecord;

    await restoreConflicts(createMinimalConflictPackage(conflict));

    const stored = await readAll('conflicts', 'nanoflow-conflicts') as Array<{
      projectId: string;
      retiredLocalHandoffs?: Array<{ payloadDigest: string; conflictFingerprint: string }>;
      legacyDigestEvidence?: unknown;
    }>;
    const restored = stored.find(record => record.projectId === projectId);
    expect(restored?.retiredLocalHandoffs?.[0]?.payloadDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(restored?.retiredLocalHandoffs?.[0]?.conflictFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(restored?.legacyDigestEvidence).toBeUndefined();

    const archived = await readAll('entries', 'nanoflow-conflict-legacy-digests') as Array<{ raw: string }>;
    expect(new Set(archived.map(entry => entry.raw))).toEqual(
      new Set([rawPayloadDigest, rawConflictFingerprint]),
    );
    expect(localStorage.getItem(getConflictFallbackKey(projectId, OWNER_USER_ID))).toBeNull();
  });

  it('fails closed without writing a fallback mirror when legacy evidence cannot be archived', async () => {
    const conflict = {
      ...createConflict('project-legacy-restore-fail', 'legacy fail', '2026-06-26T02:00:00.000Z', 1),
      retiredLocalHandoffs: [{
        ownerUserId: OWNER_USER_ID,
        projectId: 'project-legacy-restore-fail',
        actionId: 'legacy-action',
        operationId: 'legacy-operation',
        payloadDigest: JSON.stringify({ conflictHandoff: { legacyBlob: 'raw' } }),
        conflictFingerprint: JSON.stringify({ conflictedAt: '2026-06-26T02:00:00.000Z' }),
        reservationId: 'legacy-reservation',
      }],
    } as ConflictRecord;
    stubIndexedDbOpenFailure();

    await expect(restoreConflicts(createMinimalConflictPackage(conflict)))
      .rejects.toThrow('legacy conflict digest archive write failed during restore');
    expect(localStorage.getItem(getConflictFallbackKey('project-legacy-restore-fail', OWNER_USER_ID)))
      .toBeNull();
  });
});
