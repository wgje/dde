import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { ConflictStorageService, toStoredConflictRecord, type ConflictRecord } from './conflict-storage.service';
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
});
