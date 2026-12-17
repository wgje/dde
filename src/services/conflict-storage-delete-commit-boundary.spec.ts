import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import {
  assertConflictRecordCapacity,
  ConflictEvidenceCapacityError,
  MAX_CONFLICT_RECORD_BYTES,
} from './conflict-storage-capacity.helpers';
import { ConflictStorageService, toStoredConflictRecord, type ConflictRecord } from './conflict-storage.service';
import { createSettledConflictMirrorFingerprint } from './conflict-storage-source-merge.helpers';
import { LoggerService } from './logger.service';

/** A successful tombstone put request is not a committed transaction. No production data is involved. */
describe('ordinary conflict deletion commit boundary', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each([false, true])('keeps delete unresolved through abort and retains fallback=%s', async withFallback => {
    const owner = crypto.randomUUID();
    const id = crypto.randomUUID();
    const project = { id, name: 'synthetic', description: '', createdDate: '2026-12-06T00:00:00Z', tasks: [], connections: [] };
    const record = toStoredConflictRecord({
      ownerUserId: owner, projectId: id, localProject: project, localVersion: 1,
      conflictedAt: '2026-12-06T00:00:00Z', reason: 'version_mismatch',
    });
    const fallbackKey = `nanoflow.conflict.${owner}.${id}`;
    const fallbackRaw = JSON.stringify(record);
    if (withFallback) localStorage.setItem(fallbackKey, fallbackRaw);

    const transaction: Partial<IDBTransaction> = {};
    let signalPut!: () => void;
    const putStarted = new Promise<void>(resolve => { signalPut = resolve; });
    const put = vi.fn(() => {
      const request = {} as IDBRequest<IDBValidKey>;
      queueMicrotask(() => {
        Object.defineProperty(request, 'result', { value: record.scopedId });
        request.onsuccess?.call(request, new Event('success'));
        signalPut();
      });
      return request;
    });
    const db = {
      transaction: () => {
        const store = {
          get: () => {
            const request = {} as IDBRequest<ConflictRecord>;
            queueMicrotask(() => {
              Object.defineProperty(request, 'result', { value: record });
              request.onsuccess?.call(request, new Event('success'));
            });
            return request;
          },
          put,
        };
        transaction.objectStore = () => store as unknown as IDBObjectStore;
        return transaction as IDBTransaction;
      },
    } as unknown as IDBDatabase;
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const refresh = vi.spyOn(ConflictStorageService.prototype, 'refreshConflictCount').mockResolvedValue();
    const removeItem = vi.spyOn(localStorage, 'removeItem');
    const injector = Injector.create({ providers: [ConflictStorageService,
      { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: LoggerService, useValue: { category: () => log } }] }) as Injector & { destroy(): void };
    const service = runInInjectionContext(injector, () => injector.get(ConflictStorageService));
    vi.spyOn(service as unknown as { getDb: () => Promise<IDBDatabase> }, 'getDb').mockResolvedValue(db);
    refresh.mockClear();

    let outcome: boolean | undefined;
    const deletion = service.deleteConflict(id, owner).then(value => { outcome = value; }, () => { outcome = false; });
    try {
      await putStarted;
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      const acknowledgedBeforeCommit = outcome;
      Object.defineProperty(transaction, 'error', { value: new DOMException('Synthetic abort', 'AbortError') });
      transaction.onabort?.call(transaction as IDBTransaction, new Event('abort'));
      await deletion;

      expect(acknowledgedBeforeCommit, 'put success cannot ACK durable deletion').toBeUndefined();
      expect(outcome, 'aborted deletion must remain retryable').toBe(false);
      expect(put).toHaveBeenCalledTimes(1);
      expect(removeItem).not.toHaveBeenCalledWith(fallbackKey);
      expect(refresh).not.toHaveBeenCalled();
      expect(localStorage.getItem(fallbackKey)).toBe(withFallback ? fallbackRaw : null);
    } finally {
      refresh.mockRestore();
      injector.destroy();
    }
  });

  it('fails closed without a put when the settled tombstone exceeds capacity', async () => {
    const owner = crypto.randomUUID();
    const id = crypto.randomUUID();
    const timestamp = '2026-12-06T00:00:00.000Z';
    const skeleton = toStoredConflictRecord({
      ownerUserId: owner,
      projectId: id,
      localProject: {
        id,
        name: '',
        description: '',
        createdDate: timestamp,
        updatedAt: timestamp,
        version: 1,
        tasks: [],
        connections: [],
      },
      localVersion: 1,
      conflictedAt: timestamp,
      reason: 'version_mismatch',
      acknowledged: false,
    }, owner);
    const skeletonBytes = new TextEncoder().encode(JSON.stringify(skeleton)).byteLength;
    const record = {
      ...skeleton,
      localProject: {
        ...skeleton.localProject,
        name: 'X'.repeat(MAX_CONFLICT_RECORD_BYTES - skeletonBytes - 32),
      },
    };
    expect(new TextEncoder().encode(JSON.stringify(record)).byteLength)
      .toBe(MAX_CONFLICT_RECORD_BYTES - 32);
    const marker = createSettledConflictMirrorFingerprint(record);
    expect(() => assertConflictRecordCapacity(record)).not.toThrow();
    expect(() => assertConflictRecordCapacity({
      ...record,
      acknowledged: true,
      settledMirrorFingerprints: [marker],
    })).toThrow(ConflictEvidenceCapacityError);

    const fallback = JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
    delete fallback['scopedId'];
    const fallbackKey = `nanoflow.conflict.${owner}.${id}`;
    const fallbackRaw = JSON.stringify(fallback);
    localStorage.setItem(fallbackKey, fallbackRaw);

    const records = new Map<string, Record<string, unknown>>([
      [record.scopedId, record as unknown as Record<string, unknown>],
    ]);
    const transaction: Partial<IDBTransaction> = {};
    let transactionCalls = 0;
    let getCalls = 0;
    const put = vi.fn((candidate: Record<string, unknown>) => {
      records.set(candidate['scopedId'] as string, { ...candidate });
      const request = {} as IDBRequest<IDBValidKey>;
      queueMicrotask(() => {
        Object.defineProperty(request, 'result', { value: candidate['scopedId'] });
        request.onsuccess?.call(request, new Event('success'));
        transaction.oncomplete?.call(transaction as IDBTransaction, new Event('complete'));
      });
      return request;
    });
    const db = {
      transaction: () => {
        transactionCalls += 1;
        const store = {
          get: (scopedId: string) => {
            getCalls += 1;
            const request = {} as IDBRequest<ConflictRecord>;
            queueMicrotask(() => {
              Object.defineProperty(request, 'result', { value: records.get(scopedId) });
              request.onsuccess?.call(request, new Event('success'));
            });
            return request;
          },
          put,
        };
        transaction.objectStore = () => store as unknown as IDBObjectStore;
        return transaction as IDBTransaction;
      },
    } as unknown as IDBDatabase;
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const refresh = vi.spyOn(ConflictStorageService.prototype, 'refreshConflictCount').mockResolvedValue();
    const injector = Injector.create({ providers: [ConflictStorageService,
      { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: LoggerService, useValue: { category: () => log } }] }) as Injector & { destroy(): void };
    const service = runInInjectionContext(injector, () => injector.get(ConflictStorageService));
    vi.spyOn(service as unknown as { getDb: () => Promise<IDBDatabase> }, 'getDb').mockResolvedValue(db);
    refresh.mockClear();

    try {
      expect(await service.deleteConflict(id, owner)).toBe(false);
      expect(put).not.toHaveBeenCalled();
      expect(transactionCalls).toBe(1);
      expect(getCalls).toBe(1);
      expect(refresh).not.toHaveBeenCalled();
      expect(records.size).toBe(1);
      expect(records.get(record.scopedId)).toBe(record);
      expect(localStorage.getItem(fallbackKey)).toBe(fallbackRaw);
    } finally {
      refresh.mockRestore();
      injector.destroy();
    }
  });
});
