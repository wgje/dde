import { expect, it, vi } from 'vitest';

import type { RetryQueueItem, RetryQueueService } from './retry-queue.service';
import { asTimeoutHandle } from './retry-queue-indexeddb.spec-helpers';
import {
  createRetryQueueServiceSpecHarness,
  type RetryQueueServiceSpecHarness,
} from './retry-queue-service.spec-fixture';
import { createTask } from './retry-queue-test-data.spec-helpers';

export interface RetryQueueStorageLifecycleSpecContext {
  service: RetryQueueService;
  loggerCategory: RetryQueueServiceSpecHarness['loggerCategory'];
  loadFromStorageSpy: RetryQueueServiceSpecHarness['loadFromStorageSpy'];
  saveToStorageSpy: RetryQueueServiceSpecHarness['saveToStorageSpy'];
}

export function registerRetryQueueStorageLifecycleSpecs(
  loadContext: () => RetryQueueStorageLifecycleSpecContext,
): void {
  const flushMicrotasks = async () => {
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
  };

  it('构造期 initDb 失败时应记录并跳过启动加载，避免未处理拒绝', async () => {
    const { loadFromStorageSpy } = loadContext();
    await Promise.resolve();
    await Promise.resolve();
    loadFromStorageSpy.mockClear();

    const initError = new Error('constructor init db failed');
    const failingHarness = createRetryQueueServiceSpecHarness({
      initDb: () => Promise.reject(initError),
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(failingHarness.loadFromStorageSpy).not.toHaveBeenCalled();
    expect(failingHarness.loggerCategory.warn).toHaveBeenCalledWith(
      'RetryQueue 初始化加载失败，已跳过本次启动加载',
      initError,
    );
  });

  it('构造期 loadFromStorage 失败时应记录并继续服务生命周期', async () => {
    const { loadFromStorageSpy } = loadContext();
    await Promise.resolve();
    await Promise.resolve();
    loadFromStorageSpy.mockClear();

    const loadError = new Error('constructor load failed');
    const failingHarness = createRetryQueueServiceSpecHarness({
      loadFromStorage: () => Promise.reject(loadError),
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(failingHarness.loadFromStorageSpy).toHaveBeenCalledTimes(1);
    expect(failingHarness.loggerCategory.warn).toHaveBeenCalledWith(
      'RetryQueue 初始化加载失败，已跳过本次启动加载',
      loadError,
    );
  });

  it('owner reload 的异步 loadFromStorage 失败时应保留清空后的视图并记录', async () => {
    const { service, loggerCategory, loadFromStorageSpy } = loadContext();
    const loadError = new Error('owner reload load failed');
    const task = createTask('owner-reload-load-failed');
    await flushMicrotasks();
    loadFromStorageSpy.mockClear();
    loadFromStorageSpy.mockRejectedValueOnce(loadError);

    service.add('task', 'upsert', task, 'p-owner-reload');
    expect(service.getItems().map(item => item.data.id)).toEqual([task.id]);

    expect(() => service.reloadFromStorageForCurrentOwner()).not.toThrow();
    await flushMicrotasks();

    expect(loadFromStorageSpy).toHaveBeenCalledTimes(1);
    expect(service.getItems()).toEqual([]);
    expect(service.getProjectPendingWriteState('p-owner-reload', 'test-user')).toBe('pending');
    expect(loggerCategory.warn).toHaveBeenCalledWith(
      'RetryQueue owner 队列重新加载失败，已保留清空后的当前视图',
      loadError,
    );
  });

  it('owner reload 失败且内存中无对应写入时应保持 unknown 而不是误报 clear', async () => {
    const { service, loadFromStorageSpy } = loadContext();
    await flushMicrotasks();
    loadFromStorageSpy.mockClear();
    loadFromStorageSpy.mockRejectedValueOnce(new Error('empty owner reload failed'));
    await service.reloadFromStorageForCurrentOwner();
    expect(service.getProjectPendingWriteState('p-owner-reload-empty', 'test-user')).toBe('unknown');
  });

  it.each([
    ['fallback-loaded empty', 'unavailable', 'none', false],
    ['authoritative empty', 'complete', 'none', true],
    ['request success then transaction abort', 'abort', 'none', false],
    ['owner drift', 'complete', 'owner', false],
    ['loaded-state drift', 'complete', 'load', false],
    ['queue-generation drift', 'complete', 'queue', false],
    ['lifecycle drift', 'complete', 'lifecycle', false],
  ] as const)('durable project cleanup classifies %s', async (_label, outcome, drift, expected) => {
    const { service, loadFromStorageSpy } = loadContext();
    loadFromStorageSpy.mockRestore();
    await getStorageLoadInternals(service).loadFromStorage();
    const storage = getCleanupReadInternals(service);
    const envelope = JSON.stringify({ version: 1, items: [], savedAt: 73 });
    localStorage.setItem('nanoflow.retry-queue', envelope);
    const persistNowSpy = vi.spyOn(service, 'persistNow');
    const initDbSpy = vi.spyOn(storage, 'initDb').mockClear().mockResolvedValue(
      outcome === 'unavailable' ? null : createCleanupReadDb(outcome, () => {
        if (drift === 'owner') vi.spyOn(storage, 'getCurrentOwnerUserId').mockReturnValue('other-user');
        if (drift === 'load') storage.markCurrentOwnerStorageLoadUnknown();
        if (drift === 'queue') storage.queueStateGeneration += 1;
        if (drift === 'lifecycle') storage.lifecycleClosed = true;
      }),
    );
    await expect(
      service.removeByProjectIdDurablyForOwner('p-owner-load', 'test-user'),
    ).resolves.toBe(expected);
    expect(initDbSpy).toHaveBeenCalledOnce();
    expect(persistNowSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem('nanoflow.retry-queue')).toBe(envelope);
  });

  it('fake-indexeddb restart preserves owner isolation before and after durable cleanup commit', async () => {
    await deleteRetryQueueDatabase();
    localStorage.clear();
    const ownerTask = createTask('restart-project-cleanup-owner');
    const otherOwnerTask = createTask('restart-project-cleanup-other-owner');
    let initialHarness: RetryQueueServiceSpecHarness | null = null;
    let cleanupHarness: RetryQueueServiceSpecHarness | null = null;
    let restartHarness: RetryQueueServiceSpecHarness | null = null;
    try {
      initialHarness = createRetryQueueServiceSpecHarness({ clearLocalStorage: false });
      await flushMicrotasks();
      initialHarness.initDbSpy.mockRestore();
      initialHarness.loadFromStorageSpy.mockRestore();
      await getStorageLoadInternals(initialHarness.service).loadFromStorage();
      initialHarness.service.add(
        'task', 'upsert', ownerTask, 'p-restart-cleanup', 'test-user',
      );
      initialHarness.service.add(
        'task', 'upsert', otherOwnerTask, 'p-restart-cleanup', 'other-user',
      );
      await expect(initialHarness.service.persistNow()).resolves.toBe(true);
      await initialHarness.service.closeStorageConnections();

      cleanupHarness = createRetryQueueServiceSpecHarness({ clearLocalStorage: false });
      await flushMicrotasks();
      cleanupHarness.initDbSpy.mockRestore();
      cleanupHarness.loadFromStorageSpy.mockRestore();
      await getStorageLoadInternals(cleanupHarness.service).loadFromStorage();
      expect(cleanupHarness.service.findItemForOwner('task', ownerTask.id, 'test-user')).toBeTruthy();
      expect(cleanupHarness.service.findItemForOwner('task', otherOwnerTask.id, 'other-user')).toBeTruthy();

      await expect(cleanupHarness.service.removeByProjectIdDurablyForOwner(
        'p-restart-cleanup',
        'test-user',
      )).resolves.toBe(true);
      await cleanupHarness.service.closeStorageConnections();

      restartHarness = createRetryQueueServiceSpecHarness({ clearLocalStorage: false });
      await flushMicrotasks();
      restartHarness.initDbSpy.mockRestore();
      restartHarness.loadFromStorageSpy.mockRestore();
      await getStorageLoadInternals(restartHarness.service).loadFromStorage();
      expect(restartHarness.service.findItemForOwner('task', ownerTask.id, 'test-user')).toBeUndefined();
      expect(restartHarness.service.findItemForOwner('task', otherOwnerTask.id, 'other-user')).toBeTruthy();
    } finally {
      await initialHarness?.teardown();
      await cleanupHarness?.teardown();
      await restartHarness?.teardown();
      await deleteRetryQueueDatabase();
    }
  });

  it('成功 IDB 写入结算旧 fallback proof 后，后续 fallback 与下一次重启都不应复活已移除条目', async () => {
    const fallbackHarness = createRetryQueueServiceSpecHarness();
    const fallbackService = fallbackHarness.service;
    const fallbackDb = {} as IDBDatabase;
    const persistedTask = createTask('retry-idb-proof-settled-a');
    const removedTask = createTask('retry-idb-proof-settled-b');

    await flushMicrotasks();
    fallbackHarness.loadFromStorageSpy.mockClear();
    fallbackHarness.initDbSpy.mockResolvedValue(fallbackDb);

    const fallbackStorageInternals = getStorageProofInternals(fallbackService);
    const fallbackSaveToIdbSpy = vi.spyOn(
      fallbackStorageInternals,
      'saveToIdb',
    );
    const fallbackLoadFromIdbSpy = vi.spyOn(
      fallbackStorageInternals,
      'loadFromIdb',
    );

    let restartHarness: RetryQueueServiceSpecHarness | null = null;
    let restartSaveToIdbSpy: ReturnType<typeof vi.spyOn> | null = null;
    let restartLoadFromIdbSpy: ReturnType<typeof vi.spyOn> | null = null;
    let secondRestartHarness: RetryQueueServiceSpecHarness | null = null;
    let secondRestartSaveToIdbSpy: ReturnType<typeof vi.spyOn> | null = null;
    let secondRestartLoadFromIdbSpy: ReturnType<typeof vi.spyOn> | null = null;

    try {
      fallbackService.add('task', 'upsert', persistedTask, 'p-proof-settled-a');
      fallbackService.add('task', 'upsert', removedTask, 'p-proof-settled-b');
      const fallbackItems = fallbackService.getItems();
      const persistedItem = fallbackItems.find(item => item.data.id === persistedTask.id);
      expect(persistedItem).toBeTruthy();

      fallbackSaveToIdbSpy.mockResolvedValueOnce(false);
      await expect(fallbackService.persistNow()).resolves.toBe(true);
      expect(readRetryQueueEnvelope()?.idbFallbackProof).toBeTruthy();

      expect(fallbackService.removeByEntity('task', removedTask.id)).toBe(true);
      const settledItems = fallbackService.getItems();
      expect(settledItems.map(item => item.data.id)).toEqual([persistedTask.id]);

      fallbackSaveToIdbSpy.mockImplementationOnce(async (_db, capture) => {
        if (capture) {
          capture.persistedDigest = fallbackStorageInternals.computeRetryQueueItemDigest(
            settledItems,
          );
        }
        return true;
      });
      // Pending removal confirmation performs multiple readbacks against the same
      // committed IndexedDB snapshot; a real store keeps returning that snapshot.
      fallbackLoadFromIdbSpy.mockResolvedValue(settledItems);

      await expect(fallbackService.persistNow()).resolves.toBe(true);
      expect(readRetryQueueEnvelope()?.idbFallbackProof).toBeUndefined();

      restartHarness = createRetryQueueServiceSpecHarness({ clearLocalStorage: false });
      await flushMicrotasks();
      restartHarness.loadFromStorageSpy.mockClear();
      restartHarness.loadFromStorageSpy.mockRestore();
      restartHarness.initDbSpy.mockResolvedValue({} as IDBDatabase);
      const restartStorageInternals = getStorageProofInternals(restartHarness.service);

      restartLoadFromIdbSpy = vi.spyOn(
        restartStorageInternals,
        'loadFromIdb',
      ).mockResolvedValueOnce(settledItems);

      await restartStorageInternals.loadFromStorage();

      expect(restartHarness.service.getItems()).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ id: persistedTask.id }),
        }),
      ]);

      restartSaveToIdbSpy = vi.spyOn(
        restartStorageInternals,
        'saveToIdb',
      ).mockResolvedValueOnce(false);

      await expect(restartHarness.service.persistNow()).resolves.toBe(true);

      expect(readRetryQueueEnvelopeItemIds()).toEqual([persistedTask.id]);
      expect(readRetryQueueEnvelope()?.idbFallbackProof).toEqual(
        expect.objectContaining({ itemCount: 1 }),
      );

      secondRestartHarness = createRetryQueueServiceSpecHarness({ clearLocalStorage: false });
      await flushMicrotasks();
      secondRestartHarness.loadFromStorageSpy.mockClear();
      secondRestartHarness.loadFromStorageSpy.mockRestore();
      secondRestartHarness.initDbSpy.mockResolvedValue({} as IDBDatabase);
      const secondRestartStorageInternals = getStorageProofInternals(secondRestartHarness.service);

      secondRestartLoadFromIdbSpy = vi.spyOn(
        secondRestartStorageInternals,
        'loadFromIdb',
      ).mockResolvedValueOnce(settledItems).mockResolvedValueOnce(settledItems);
      secondRestartSaveToIdbSpy = vi.spyOn(
        secondRestartStorageInternals,
        'saveToIdb',
      ).mockImplementation(async (_db, capture) => {
        if (capture) {
          capture.persistedDigest = secondRestartStorageInternals.computeRetryQueueItemDigest(
            settledItems,
          );
        }
        return true;
      });

      await secondRestartStorageInternals.loadFromStorage();

      expect(secondRestartHarness.service.getItems()).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ id: persistedTask.id }),
        }),
      ]);
    } finally {
      secondRestartLoadFromIdbSpy?.mockRestore();
      secondRestartSaveToIdbSpy?.mockRestore();
      if (secondRestartHarness) {
        await secondRestartHarness.teardown();
      }
      restartLoadFromIdbSpy?.mockRestore();
      restartSaveToIdbSpy?.mockRestore();
      if (restartHarness) {
        await restartHarness.teardown();
      }
      fallbackLoadFromIdbSpy.mockRestore();
      fallbackSaveToIdbSpy.mockRestore();
      await fallbackHarness.teardown();
    }
  });

  it('IDB 成功写入期间若 proof 被并发更新，旧 writer 不得清除新的 fallback proof', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    const db = {} as IDBDatabase;
    const persistedTask = createTask('retry-idb-concurrent-proof-a');
    const removedTask = createTask('retry-idb-concurrent-proof-b');

    await flushMicrotasks();
    harness.loadFromStorageSpy.mockClear();
    harness.initDbSpy.mockResolvedValue(db);

    const storageInternals = getStorageProofInternals(service);
    const saveToIdbSpy = vi.spyOn(storageInternals, 'saveToIdb');
    const loadFromIdbSpy = vi.spyOn(storageInternals, 'loadFromIdb');

    try {
      service.add('task', 'upsert', persistedTask, 'p-concurrent-proof-a');
      service.add('task', 'upsert', removedTask, 'p-concurrent-proof-b');

      saveToIdbSpy.mockResolvedValueOnce(false);
      await expect(service.persistNow()).resolves.toBe(true);

      const originalEnvelope = readRetryQueueEnvelope();
      expect(originalEnvelope?.idbFallbackProof).toBeTruthy();

      expect(service.removeByEntity('task', removedTask.id)).toBe(true);
      const settledItems = service.getItems();
      const concurrentSavedAt = (originalEnvelope?.savedAt ?? Date.now()) + 1_000;
      const concurrentEnvelopes: RetryQueueLocalStorageEnvelope[] = [];

      saveToIdbSpy.mockImplementationOnce(async (_db, capture) => {
        if (capture) {
          capture.persistedDigest = storageInternals.computeRetryQueueItemDigest(
            settledItems,
          );
        }
        concurrentEnvelopes.push(writeRetryQueueFallbackEnvelope(
          service,
          settledItems,
          concurrentSavedAt,
        ));
        return true;
      });
      loadFromIdbSpy.mockResolvedValueOnce(settledItems);

      await expect(service.persistNow()).resolves.toBe(true);

      const envelopeAfterPersist = readRetryQueueEnvelope();
      expect(concurrentEnvelopes).toHaveLength(1);
      const [concurrentEnvelope] = concurrentEnvelopes;
      if (!concurrentEnvelope) {
        throw new Error('Expected one concurrent RetryQueue fallback envelope');
      }
      expect(envelopeAfterPersist?.savedAt).toBe(concurrentEnvelope.savedAt);
      expect(envelopeAfterPersist?.items).toHaveLength(settledItems.length);
      expect(envelopeAfterPersist?.idbFallbackProof).toEqual(
        concurrentEnvelope.idbFallbackProof,
      );
    } finally {
      loadFromIdbSpy.mockRestore();
      saveToIdbSpy.mockRestore();
      await harness.teardown();
    }
  });

  it('fallback proof 遇到不同 queue identity 时应 fail closed，不按 winner 覆盖并保留 proof', async () => {
    const fallbackHarness = createRetryQueueServiceSpecHarness();
    const fallbackService = fallbackHarness.service;
    const fallbackTask = {
      ...createTask('retry-idb-fallback-newer-winner'),
      title: 'Fallback newer winner',
      updatedAt: '2026-02-01T00:00:00.000Z',
    };
    const fallbackOnlyTask = createTask('retry-idb-fallback-only-item');
    const fallbackDb = {} as IDBDatabase;
    const restartDb = {} as IDBDatabase;

    await flushMicrotasks();
    fallbackHarness.loadFromStorageSpy.mockClear();
    fallbackHarness.initDbSpy.mockResolvedValue(fallbackDb);

    const fallbackSaveToIdbSpy = vi.spyOn(
      getStorageLoadInternals(fallbackService),
      'saveToIdb',
    ).mockResolvedValue(false);

    let restartHarness: RetryQueueServiceSpecHarness | null = null;
    let restartLoadFromIdbSpy: ReturnType<typeof vi.spyOn> | null = null;
    let restartSaveToIdbSpy: ReturnType<typeof vi.spyOn> | null = null;

    try {
      fallbackService.add('task', 'upsert', fallbackTask, 'p-idb-fallback-winner');
      fallbackService.add('task', 'upsert', fallbackOnlyTask, 'p-idb-fallback-only');

      const fallbackWinner = fallbackService.getItems().find(item => item.data.id === fallbackTask.id);
      const fallbackOnlyItem = fallbackService.getItems().find(item => item.data.id === fallbackOnlyTask.id);

      expect(fallbackWinner).toBeTruthy();
      expect(fallbackOnlyItem).toBeTruthy();
      await expect(fallbackService.persistNow()).resolves.toBe(true);

      const storedAfterFallback = JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? '{}') as {
        idbFallbackProof?: { ownerUserId?: string };
      };
      expect(storedAfterFallback.idbFallbackProof?.ownerUserId).toBe('test-user');

      const staleIdbItem: RetryQueueItem = {
        ...fallbackWinner!,
        id: crypto.randomUUID(),
        data: {
          ...fallbackTask,
          title: 'Stale IndexedDB snapshot',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        createdAt: fallbackWinner!.createdAt - 1_000,
        operationId: `retry-stale-idb-${crypto.randomUUID()}`,
      };

      restartHarness = createRetryQueueServiceSpecHarness({ clearLocalStorage: false });
      await flushMicrotasks();
      restartHarness.loadFromStorageSpy.mockClear();
      restartHarness.loadFromStorageSpy.mockRestore();
      restartHarness.initDbSpy.mockResolvedValue(restartDb);

      restartLoadFromIdbSpy = vi.spyOn(
        getStorageLoadInternals(restartHarness.service),
        'loadFromIdb',
      ).mockResolvedValueOnce([staleIdbItem]).mockResolvedValue([
        fallbackWinner!,
        fallbackOnlyItem!,
      ]);
      const restartStorageInternals = getStorageProofInternals(restartHarness.service);
      restartSaveToIdbSpy = vi.spyOn(
        restartStorageInternals,
        'saveToIdb',
      ).mockImplementation(async (_db, capture) => {
        if (capture) {
          capture.persistedDigest = restartStorageInternals.computeRetryQueueItemDigest([
            fallbackWinner!,
            fallbackOnlyItem!,
          ]);
        }
        return true;
      });

      await expect(
        getStorageLoadInternals(restartHarness.service).loadFromStorage(),
      ).rejects.toThrow(/storage identity conflict/);

      const rejectedItems = restartHarness.service.getItems();
      expect(rejectedItems).toHaveLength(0);
      expect(restartSaveToIdbSpy).not.toHaveBeenCalled();

      const storedAfterRecovery = JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? '{}') as {
        items?: unknown[];
        idbFallbackProof?: unknown;
      };
      expect(storedAfterRecovery.items).toHaveLength(2);
      expect(storedAfterRecovery).toHaveProperty('idbFallbackProof');
    } finally {
      restartLoadFromIdbSpy?.mockRestore();
      restartSaveToIdbSpy?.mockRestore();
      if (restartHarness) {
        await restartHarness.teardown();
      }
      fallbackSaveToIdbSpy.mockRestore();
      await fallbackHarness.teardown();
    }
  });

  it('pending local removal must not report success before the fallback drops the item', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    const internals = getStorageProofInternals(service);
    const removals = service as unknown as {
      removeRetryItemsDurably(ids: Set<string>): Promise<boolean>;
    };
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb');
    const loadFromIdbSpy = vi.spyOn(internals, 'loadFromIdb');
    let tornDown = false;
    try {
      const kept = createTask('pending-removal-kept');
      const removed = createTask('pending-removal-removed');
      service.add('task', 'upsert', kept, 'p-pending-kept');
      service.add('task', 'upsert', removed, 'p-pending-removed');
      saveToIdbSpy.mockImplementation(async (_db: IDBDatabase, capture?: { persistedDigest?: string }) => {
        const committed = service.getItems().map(item => ({ ...item }));
        if (capture) {
          (capture as { committedItems?: RetryQueueItem[] }).committedItems = committed;
          capture.persistedDigest = internals.computeRetryQueueItemDigest(committed);
        }
        loadFromIdbSpy.mockResolvedValue(committed);
        return true;
      });
      await expect(service.persistNow()).resolves.toBe(true);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: service.getItems().map(item => internals.minifyItem(item)),
        savedAt: 1,
      }));
      const removedItem = service.getItems().find(item => item.data.id === removed.id);
      expect(removedItem).toBeTruthy();

      saveToIdbSpy.mockResolvedValueOnce(false);
      await expect(removals.removeRetryItemsDurably(new Set([removedItem!.id]))).resolves.toBe(false);
      expect(readRetryQueueEnvelopeItemIds()).toEqual(expect.arrayContaining([kept.id, removed.id]));
      expect(service.getItems().map(item => item.data.id)).toEqual(expect.arrayContaining([kept.id, removed.id]));

      await expect(removals.removeRetryItemsDurably(new Set([removedItem!.id]))).resolves.toBe(true);
      expect(readRetryQueueEnvelopeItemIds()).toEqual([kept.id]);

      await harness.teardown();
      tornDown = true;
      const restarted = createRetryQueueServiceSpecHarness({ clearLocalStorage: false });
      restarted.initDbSpy.mockResolvedValue(null);
      restarted.loadFromStorageSpy.mockRestore();
      try {
        await (restarted.service as unknown as { loadFromStorage(): Promise<void> }).loadFromStorage();
        expect(restarted.service.getItems().map(item => item.data.id)).toEqual([kept.id]);
      } finally {
        await restarted.teardown();
      }
    } finally {
      saveToIdbSpy.mockRestore();
      loadFromIdbSpy.mockRestore();
      if (!tornDown) {
        clearSaveDebounceTimer(service);
        await harness.teardown();
      }
    }
  });

  it('keeps memory and the LS fallback consistent when a removal and a concurrent add both fail', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    harness.saveToStorageSpy.mockRestore();
    const internals = getStorageProofInternals(service);
    const removals = service as unknown as {
      removeRetryItemsDurably(ids: Set<string>): Promise<boolean>;
    };
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb');
    try {
      const removedTask = createTask('concurrent-removal');
      service.add('task', 'upsert', removedTask, 'p-concurrent');
      saveToIdbSpy.mockImplementationOnce(async (_db: IDBDatabase, capture?: { persistedDigest?: string }) => {
        const committed = service.getItems().map(item => ({ ...item }));
        if (capture) {
          (capture as { committedItems?: RetryQueueItem[] }).committedItems = committed;
          capture.persistedDigest = internals.computeRetryQueueItemDigest(committed);
        }
        return true;
      });
      await expect(service.persistNow()).resolves.toBe(true);
      const removedItem = service.getItems()[0];

      let releaseFailure!: () => void;
      const failureGate = new Promise<void>(resolve => {
        releaseFailure = resolve;
      });
      let idbCalls = 0;
      saveToIdbSpy.mockImplementation(async () => {
        idbCalls += 1;
        if (idbCalls === 1) await failureGate;
        return false;
      });

      const removal = removals.removeRetryItemsDurably(new Set([removedItem.id]));
      await flushMicrotasks();
      const addedTask = createTask('concurrent-add');
      const addition = service.addDurably('task', 'upsert', addedTask, 'p-concurrent');
      releaseFailure();

      await expect(removal).resolves.toBe(false);
      const additionAccepted = await addition;
      const memoryIds = service.getItems().map(item => item.data.id);
      const localStorageIds = readRetryQueueEnvelopeItemIds();
      expect(idbCalls).toBeGreaterThanOrEqual(2);
      expect(memoryIds).toContain(removedItem.data.id);
      expect(localStorageIds).toContain(removedItem.data.id);
      if (additionAccepted) {
        expect(memoryIds).toContain(addedTask.id);
        expect(localStorageIds).toContain(addedTask.id);
      } else {
        expect(memoryIds).not.toContain(addedTask.id);
        expect(localStorageIds).not.toContain(addedTask.id);
      }
    } finally {
      saveToIdbSpy.mockRestore();
      clearSaveDebounceTimer(service);
      await harness.teardown();
    }
  });
  type SupersessionReservation = NonNullable<RetryQueueItem['actionQueueSupersessions']>[number];
  const reservationFor = (token: string, item: RetryQueueItem): SupersessionReservation => ({
    token,
    ownerUserId: 'test-user',
    entityType: item.type,
    entityId: item.data.id,
    actionId: `task:${item.data.id}:action`,
    actionOperationId: '00000000-0000-4000-8000-0000000000aa',
    retryItems: [{ id: item.id, operationId: item.operationId }],
  }) as SupersessionReservation;
  it('keeps LS evidence when a pending removal persist throws', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    const internals = getStorageProofInternals(service);
    const removals = service as unknown as {
      removeRetryItemsDurably(ids: Set<string>): Promise<boolean>;
    };
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb');
    try {
      const kept = createTask('throw-removal-kept');
      const removed = createTask('throw-removal-removed');
      service.add('task', 'upsert', kept, 'p-throw');
      service.add('task', 'upsert', removed, 'p-throw');
      saveToIdbSpy.mockImplementationOnce(async (_db: IDBDatabase, capture?: { persistedDigest?: string }) => {
        const committed = service.getItems().map(item => ({ ...item }));
        if (capture) {
          (capture as { committedItems?: RetryQueueItem[] }).committedItems = committed;
          capture.persistedDigest = internals.computeRetryQueueItemDigest(committed);
        }
        return true;
      });
      await expect(service.persistNow()).resolves.toBe(true);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: service.getItems().map(item => internals.minifyItem(item)),
        savedAt: 1,
      }));
      const removedItem = service.getItems().find(item => item.data.id === removed.id);
      expect(removedItem).toBeTruthy();

      saveToIdbSpy.mockRejectedValueOnce(new Error('idb write failed'));
      await expect(removals.removeRetryItemsDurably(new Set([removedItem!.id]))).resolves.toBe(false);
      expect(readRetryQueueEnvelopeItemIds()).toEqual(expect.arrayContaining([kept.id, removed.id]));
      expect(service.getItems().map(item => item.data.id)).toEqual(expect.arrayContaining([kept.id, removed.id]));
    } finally {
      saveToIdbSpy.mockRestore();
      clearSaveDebounceTimer(service);
      await harness.teardown();
    }
  });
  it('fences a pending removal across an owner round trip without touching the LS mirror', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    const internals = getStorageProofInternals(service);
    const removals = service as unknown as {
      removeRetryItemsDurably(ids: Set<string>): Promise<boolean>;
    };
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb');
    try {
      const task = createTask('owner-round-trip');
      service.add('task', 'upsert', task, 'p-owner-round-trip');
      saveToIdbSpy.mockImplementationOnce(async (_db: IDBDatabase, capture?: { persistedDigest?: string }) => {
        const committed = service.getItems().map(item => ({ ...item }));
        if (capture) {
          (capture as { committedItems?: RetryQueueItem[] }).committedItems = committed;
          capture.persistedDigest = internals.computeRetryQueueItemDigest(committed);
        }
        return true;
      });
      await expect(service.persistNow()).resolves.toBe(true);
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: service.getItems().map(item => internals.minifyItem(item)),
        savedAt: 1,
      }));
      const removedItem = service.getItems()[0];

      let releaseFailure!: () => void;
      const failureGate = new Promise<void>(resolve => {
        releaseFailure = resolve;
      });
      saveToIdbSpy.mockImplementation(async () => {
        await failureGate;
        return false;
      });
      const removal = removals.removeRetryItemsDurably(new Set([removedItem.id]));
      await flushMicrotasks();
      const beforeRoundTrip = localStorage.getItem('nanoflow.retry-queue');
      harness.authServiceMock.currentUserId.mockReturnValue('other-user');
      service.clearCurrentView();
      harness.authServiceMock.currentUserId.mockReturnValue('test-user');
      service.clearCurrentView();
      releaseFailure();

      await expect(removal).resolves.toBe(false);
      expect(localStorage.getItem('nanoflow.retry-queue')).toBe(beforeRoundTrip);
    } finally {
      saveToIdbSpy.mockRestore();
      clearSaveDebounceTimer(service);
      await harness.teardown();
    }
  });
  it('resolves addDurably false and only rolls back its own entity when persistence throws', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    const addDurably = (service as unknown as {
      addDurably(
        type: 'task', operation: 'upsert', data: ReturnType<typeof createTask>, projectId?: string,
      ): Promise<boolean>;
    }).addDurably.bind(service);
    const persistSpy = vi.spyOn(service, 'persistNow');
    try {
      const existing = createTask('pre-existing-entity');
      service.add('task', 'upsert', existing, 'p-throw-add');
      const attempted = createTask('throw-add');
      persistSpy.mockRejectedValueOnce(new Error('persist exploded'));

      await expect(addDurably('task', 'upsert', attempted, 'p-throw-add')).resolves.toBe(false);
      const ids = service.getItems().map(item => item.data.id);
      expect(ids).toContain(existing.id);
      expect(ids).not.toContain(attempted.id);
      expect((service as unknown as { locallyRemovedRetryItemIds: Set<string> })
        .locallyRemovedRetryItemIds.size).toBe(0);

      // A rolled-back add must not block a later legitimate add of the same entity.
      service.add('task', 'upsert', attempted, 'p-throw-add');
      await expect(service.persistNow()).resolves.toBe(true);
      expect(readRetryQueueEnvelopeItemIds()).toContain(attempted.id);
    } finally {
      persistSpy.mockRestore();
      clearSaveDebounceTimer(service);
      await harness.teardown();
    }
  });
  it('does not remove a foreign hidden item that shares the rolled-back queue id', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    const internals = service as unknown as {
      addDurably(
        type: 'task', operation: 'upsert', data: ReturnType<typeof createTask>, projectId?: string, sourceUserId?: string,
      ): Promise<boolean>;
      hiddenQueueItems: RetryQueueItem[];
      queue: RetryQueueItem[];
    };
    const persistSpy = vi.spyOn(service, 'persistNow');
    try {
      const foreign = createTask('foreign-collision');
      service.add('task', 'upsert', foreign, 'p-foreign', 'other-user');
      const foreignItem = internals.hiddenQueueItems.find(item => item.data.id === foreign.id);
      expect(foreignItem).toBeTruthy();

      const attempted = createTask('local-attempt');
      persistSpy.mockImplementationOnce(async () => {
        const localItem = internals.queue.find(item => item.data.id === attempted.id);
        expect(localItem).toBeTruthy();
        // Malformed/imported data can repeat a queue id across owners.
        foreignItem!.id = localItem!.id;
        throw new Error('persist exploded');
      });

      await expect(internals.addDurably('task', 'upsert', attempted, 'p-local', 'test-user')).resolves.toBe(false);
      expect(internals.hiddenQueueItems.some(item => item.data.id === foreign.id)).toBe(true);
      expect(internals.queue.some(item => item.data.id === attempted.id)).toBe(false);
    } finally {
      persistSpy.mockRestore();
      clearSaveDebounceTimer(service);
      await harness.teardown();
    }
  });
  it('does not overwrite a legacy LS mirror missing a nonempty actionQueueSupersessions', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    const internals = getStorageProofInternals(service);
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb');
    try {
      const task = createTask('aqs-legacy-mirror');
      service.add('task', 'upsert', task, 'p-aqs-legacy');
      const item = service.getItems()[0];
      item.actionQueueSupersessions = [reservationFor('r1', item)];
      const legacy = { ...item } as Record<string, unknown>;
      delete legacy.actionQueueSupersessions;
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [legacy],
        savedAt: 1,
      }));
      saveToIdbSpy.mockImplementation(async (_db: IDBDatabase, capture?: { persistedDigest?: string }) => {
        if (capture) {
          (capture as { committedItems?: RetryQueueItem[] }).committedItems = [item];
          capture.persistedDigest = internals.computeRetryQueueItemDigest([item]);
        }
        return true;
      });

      await expect(service.persistNow()).resolves.toBe(true);
      await expect(service.persistNow()).resolves.toBe(true);

      const persisted = readRetryQueueEnvelope()?.items[0] as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(persisted, 'actionQueueSupersessions')).toBe(false);
    } finally {
      saveToIdbSpy.mockRestore();
      clearSaveDebounceTimer(service);
      await harness.teardown();
    }
  });

  it('keeps an unknown LS AQS difference when a sync save has no observed predecessor', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    const internals = getStorageProofInternals(service);
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb');
    try {
      const task = createTask('aqs-sync-mismatch');
      service.add('task', 'upsert', task, 'p-aqs-sync');
      const item = service.getItems()[0];
      item.actionQueueSupersessions = [reservationFor('r1', item)];
      saveToIdbSpy.mockImplementation(async (_db: IDBDatabase, capture?: { persistedDigest?: string }) => {
        if (capture) {
          (capture as { committedItems?: RetryQueueItem[] }).committedItems = [item];
          capture.persistedDigest = internals.computeRetryQueueItemDigest([item]);
        }
        return true;
      });
      await expect(service.persistNow()).resolves.toBe(true);

      const mirror = internals.minifyItem(item) as Record<string, unknown>;
      delete mirror.actionQueueSupersessions;
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [mirror],
        savedAt: 1,
      }));
      (service as unknown as { saveToStorageSync(): void }).saveToStorageSync();

      const persisted = readRetryQueueEnvelope()?.items[0] as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(persisted, 'actionQueueSupersessions')).toBe(false);
    } finally {
      saveToIdbSpy.mockRestore();
      clearSaveDebounceTimer(service);
      await harness.teardown();
    }
  });
  it('mirrors a first reserve and the final settle only when the LS mirror is the observed predecessor', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    const internals = getStorageProofInternals(service);
    const supersessions = service as unknown as { locallyClearedSupersessionTokens: Set<string> };
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb');
    try {
      const task = createTask('aqs-controlled');
      service.add('task', 'upsert', task, 'p-aqs-controlled');
      const item = service.getItems()[0];
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [internals.minifyItem(item)],
        savedAt: 1,
      }));
      let lastCommitted: RetryQueueItem[] = [];
      saveToIdbSpy.mockImplementation(async (_db: IDBDatabase, capture?: { persistedDigest?: string }) => {
        lastCommitted = service.getItems().map(current => ({ ...current }));
        if (capture) {
          (capture as { committedItems?: RetryQueueItem[] }).committedItems = lastCommitted;
          capture.persistedDigest = internals.computeRetryQueueItemDigest(lastCommitted);
        }
        return true;
      });

      await expect(service.persistNow()).resolves.toBe(true);
      expect(readRetryQueueEnvelope()?.items[0]).not.toHaveProperty('actionQueueSupersessions');
      expect(lastCommitted[0].actionQueueSupersessions).toBeUndefined();

      item.actionQueueSupersessions = [reservationFor('r1', item)];
      await expect(service.persistNow()).resolves.toBe(true);
      expect((readRetryQueueEnvelope()?.items[0] as { actionQueueSupersessions?: Array<{ token: string }> })
        .actionQueueSupersessions?.map(reservation => reservation.token)).toEqual(['r1']);
      expect(lastCommitted[0].actionQueueSupersessions?.map(reservation => reservation.token)).toEqual(['r1']);

      delete item.actionQueueSupersessions;
      supersessions.locallyClearedSupersessionTokens.add('r1');
      await expect(service.persistNow()).resolves.toBe(true);
      expect(Object.prototype.hasOwnProperty.call(
        readRetryQueueEnvelope()?.items[0],
        'actionQueueSupersessions',
      )).toBe(false);
      expect(lastCommitted[0].actionQueueSupersessions).toBeUndefined();
      supersessions.locallyClearedSupersessionTokens.delete('r1');
    } finally {
      saveToIdbSpy.mockRestore();
      clearSaveDebounceTimer(service);
      await harness.teardown();
    }
  });

  it('keeps the LS mirror when the AQS change is neither a reserve nor a settle', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    await flushMicrotasks();
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    const internals = getStorageProofInternals(service);
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb');
    try {
      const task = createTask('aqs-rewrite');
      service.add('task', 'upsert', task, 'p-aqs-rewrite');
      const item = service.getItems()[0];
      item.actionQueueSupersessions = [reservationFor('r1', item)];
      localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
        version: 1,
        items: [internals.minifyItem(item)],
        savedAt: 1,
      }));
      saveToIdbSpy.mockImplementation(async (_db: IDBDatabase, capture?: { persistedDigest?: string }) => {
        if (capture) {
          (capture as { committedItems?: RetryQueueItem[] }).committedItems = [item];
          capture.persistedDigest = internals.computeRetryQueueItemDigest([item]);
        }
        return true;
      });

      await expect(service.persistNow()).resolves.toBe(true);
      item.actionQueueSupersessions = [reservationFor('r2', item)];
      await expect(service.persistNow()).resolves.toBe(true);
      expect((readRetryQueueEnvelope()?.items[0] as { actionQueueSupersessions?: Array<{ token: string }> })
        .actionQueueSupersessions?.map(reservation => reservation.token)).toEqual(['r1']);
    } finally {
      saveToIdbSpy.mockRestore();
      clearSaveDebounceTimer(service);
      await harness.teardown();
    }
  });

  it('addDurably 回滚后应重新挂起已恢复队列的防抖持久化', async () => {
    const { service, saveToStorageSpy } = loadContext();
    saveToStorageSpy.mockRestore();
    const existingTask = createTask('existing-pending-persist');
    const failedTask = createTask('durable-persist-failure');

    service.add('task', 'upsert', existingTask, 'p-1');
    const originalTimer = getSaveDebounceTimer(service);
    expect(originalTimer).not.toBeNull();

    getStorageInternals(service).saveToStorageImmediate = vi
      .fn()
      .mockResolvedValue(false);

    const accepted = await service.addDurably('task', 'upsert', failedTask, 'p-1');

    expect(accepted).toBe(false);
    expect(service.getItems().map(item => item.data.id)).toEqual([existingTask.id]);
    expect(getSaveDebounceTimer(service)).not.toBeNull();

    clearSaveDebounceTimer(service);
  });

  it('saveToStorage 的防抖句柄为 0 时不应重复调度保存', () => {
    const { service, saveToStorageSpy } = loadContext();
    saveToStorageSpy.mockRestore();
    const scheduledCallbacks: Array<() => void> = [];
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: TimerHandler) => {
      if (typeof handler === 'function') {
        scheduledCallbacks.push(handler as () => void);
      }
      return asTimeoutHandle(0);
    });

    try {
      getStorageInternals(service).saveToStorage();
      getStorageInternals(service).saveToStorage();

      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(scheduledCallbacks).toHaveLength(1);
    } finally {
      clearSaveDebounceTimer(service);
      setTimeoutSpy.mockRestore();
    }
  });

  it('saveToStorage 应忽略被新句柄替换的过期防抖回调', () => {
    const { service, saveToStorageSpy } = loadContext();
    saveToStorageSpy.mockRestore();
    const scheduledCallbacks: Array<() => void> = [];
    const handles = [asTimeoutHandle(1), asTimeoutHandle(2)];
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: TimerHandler) => {
      if (typeof handler === 'function') {
        scheduledCallbacks.push(handler as () => void);
      }
      return handles[scheduledCallbacks.length - 1] ?? asTimeoutHandle(99);
    });
    const immediateSpy = vi.spyOn(
      getStorageInternals(service),
      'saveToStorageImmediate',
    ).mockResolvedValue(true);

    try {
      getStorageInternals(service).saveToStorage();
      setSaveDebounceTimer(service, handles[1]);

      scheduledCallbacks[0]?.();

      expect(immediateSpy).not.toHaveBeenCalled();
      expect(getSaveDebounceTimer(service)).toBe(handles[1]);
    } finally {
      clearSaveDebounceTimer(service);
      setTimeoutSpy.mockRestore();
      immediateSpy.mockRestore();
    }
  });

  it('saveToStorage 防抖回调中的异步持久化失败应被隔离并记录', async () => {
    const { service, loggerCategory, saveToStorageSpy } = loadContext();
    saveToStorageSpy.mockRestore();
    const scheduledCallbacks: Array<() => void> = [];
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: TimerHandler) => {
      if (typeof handler === 'function') {
        scheduledCallbacks.push(handler as () => void);
      }
      return asTimeoutHandle(1);
    });
    const immediateSpy = vi.spyOn(
      getStorageInternals(service),
      'saveToStorageImmediate',
    ).mockRejectedValueOnce(new Error('persist failed'));

    try {
      getStorageInternals(service).saveToStorage();

      scheduledCallbacks[0]?.();
      await Promise.resolve();

      expect(loggerCategory.warn).toHaveBeenCalledWith(
        'RetryQueue 防抖保存失败',
        expect.any(Error),
      );
      expect(getSaveDebounceTimer(service)).toBeNull();
    } finally {
      clearSaveDebounceTimer(service);
      setTimeoutSpy.mockRestore();
      immediateSpy.mockRestore();
    }
  });

  it('加载 completion marker 时应忽略字段不完整的旧记录，避免误删待恢复项', () => {
    const { service } = loadContext();
    const task = createTask('malformed-completion-marker');
    const operationId = crypto.randomUUID();
    const item: RetryQueueItem = {
      id: crypto.randomUUID(),
      type: 'task',
      operation: 'upsert',
      data: task,
      projectId: 'p-1',
      retryCount: 0,
      createdAt: Date.now(),
      sourceUserId: 'test-user',
      operationId,
    };
    localStorage.setItem(
      'nanoflow.retry-queue.completed-operations',
      JSON.stringify([
        {
          key: `test-user::task::upsert::${task.id}::${operationId}`,
          ownerUserId: 'test-user',
          operationId,
          type: 'not-a-retryable-type',
          operation: 'upsert',
          entityId: task.id,
          completedAt: Date.now(),
        },
      ]),
    );

    const result = getSanitizeInternals(service).sanitizeLoadedItems([item]);

    expect(result.safeItems).toEqual([item]);
    expect(result.removedCount).toBe(0);
  });
}

type RetryQueueStorageInternals = {
  saveDebounceTimer: ReturnType<typeof setTimeout> | null;
  saveDebounceWriter: { release(): void } | null;
  saveToStorage: () => void;
  saveToStorageImmediate: () => Promise<boolean>;
};

function getStorageInternals(service: RetryQueueService): RetryQueueStorageInternals {
  return service as unknown as RetryQueueStorageInternals;
}

type RetryQueueStorageLoadInternals = RetryQueueStorageInternals & {
  initDb: () => Promise<IDBDatabase | null>;
  loadFromStorage: () => Promise<void>;
  loadFromIdb: (db: IDBDatabase) => Promise<RetryQueueItem[] | null>;
  saveToIdb: (
    db: IDBDatabase,
    capture?: { persistedDigest?: string },
  ) => Promise<boolean>;
  minifyItem: (item: RetryQueueItem) => unknown;
  computeRetryQueueItemDigest: (items: unknown[]) => string;
};
type RetryQueueCleanupReadInternals = RetryQueueStorageLoadInternals & {
  getCurrentOwnerUserId: () => string;
  lifecycleClosed: boolean;
  markCurrentOwnerStorageLoadUnknown: () => void;
  queueStateGeneration: number;
};
function getStorageLoadInternals(service: RetryQueueService): RetryQueueStorageLoadInternals {
  return service as unknown as RetryQueueStorageLoadInternals;
}
function getCleanupReadInternals(service: RetryQueueService): RetryQueueCleanupReadInternals {
  return service as unknown as RetryQueueCleanupReadInternals;
}
function createCleanupReadDb(
  outcome: 'complete' | 'abort',
  afterRequest: () => void,
): IDBDatabase {
  const request = { result: [] } as unknown as IDBRequest<RetryQueueItem[]>;
  const transaction = {
    objectStore: () => ({ getAll: () => {
      queueMicrotask(() => {
        request.onsuccess?.call(request, new Event('success'));
        afterRequest();
        const handler = outcome === 'abort' ? transaction.onabort : transaction.oncomplete;
        handler?.call(transaction, new Event(outcome));
      });
      return request;
    } }),
  } as unknown as IDBTransaction;
  return { transaction: () => transaction } as unknown as IDBDatabase;
}
function deleteRetryQueueDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('nanoflow-retry-queue');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('RetryQueue database deletion was blocked'));
  });
}

type RetryQueueIdbFallbackProof = {
  version: number;
  ownerUserId: string;
  savedAt: number;
  itemCount: number;
  snapshotDigest: string;
  recordedAt: number;
};

type RetryQueueLocalStorageEnvelope = {
  version: number;
  items: unknown[];
  savedAt: number;
  idbFallbackProof?: RetryQueueIdbFallbackProof;
};

function getStorageProofInternals(service: RetryQueueService): RetryQueueStorageLoadInternals {
  return getStorageLoadInternals(service);
}

function readRetryQueueEnvelope(): RetryQueueLocalStorageEnvelope | null {
  const raw = localStorage.getItem('nanoflow.retry-queue');
  return raw ? JSON.parse(raw) as RetryQueueLocalStorageEnvelope : null;
}

function readRetryQueueEnvelopeItemIds(): string[] {
  return (readRetryQueueEnvelope()?.items ?? [])
    .map(item => (item as { data?: { id?: string } }).data?.id)
    .filter((id): id is string => typeof id === 'string');
}

function writeRetryQueueFallbackEnvelope(
  service: RetryQueueService,
  items: RetryQueueItem[],
  savedAt: number,
): RetryQueueLocalStorageEnvelope {
  const storageInternals = getStorageProofInternals(service);
  const persistedItems = items.map(item => storageInternals.minifyItem(item));
  const envelope: RetryQueueLocalStorageEnvelope = {
    version: readRetryQueueEnvelope()?.version ?? 1,
    items: persistedItems,
    savedAt,
    idbFallbackProof: {
      version: 1,
      ownerUserId: 'test-user',
      savedAt,
      itemCount: persistedItems.length,
      snapshotDigest: storageInternals.computeRetryQueueItemDigest(persistedItems),
      recordedAt: savedAt + 1,
    },
  };
  localStorage.setItem('nanoflow.retry-queue', JSON.stringify(envelope));
  return envelope;
}

function getSaveDebounceTimer(
  service: RetryQueueService,
): ReturnType<typeof setTimeout> | null {
  return getStorageInternals(service).saveDebounceTimer;
}

function setSaveDebounceTimer(
  service: RetryQueueService,
  timer: ReturnType<typeof setTimeout> | null,
): void {
  getStorageInternals(service).saveDebounceTimer = timer;
}

function clearSaveDebounceTimer(service: RetryQueueService): void {
  const internals = getStorageInternals(service);
  const timer = internals.saveDebounceTimer;
  if (timer !== null) {
    clearTimeout(timer);
    internals.saveDebounceTimer = null;
  }
  internals.saveDebounceWriter?.release();
  internals.saveDebounceWriter = null;
}

type RetryQueueSanitizeInternals = {
  sanitizeLoadedItems: (items: RetryQueueItem[]) => {
    safeItems: RetryQueueItem[];
    removedCount: number;
    repairedOperationIdCount: number;
  };
};

function getSanitizeInternals(service: RetryQueueService): RetryQueueSanitizeInternals {
  return service as unknown as RetryQueueSanitizeInternals;
}
