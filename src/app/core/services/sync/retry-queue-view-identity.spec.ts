import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createTask } from './retry-queue-test-data.spec-helpers';
import type { RetryQueueItem } from './retry-queue.types';

describe('retry-queue view identity', () => {
  let h: RetryQueueServiceSpecHarness;
  beforeEach(() => { h = createRetryQueueServiceSpecHarness(); });
  afterEach(async () => { await h.teardown(); });

  const access = () => h.service as unknown as {
    queue: RetryQueueItem[];
    hiddenQueueItems: RetryQueueItem[];
    getPersistedItems(): RetryQueueItem[];
    getQueueIdCollisions(): ReadonlySet<string>;
    findPersistedItemByQueueId(id: string): RetryQueueItem | undefined;
    captureOwnerSession(): { ownerUserId: string; epoch: number };
    advanceOwnerSessionEpoch(): void;
    clearLocallyRemovedRetryItemIds(
      ids: Set<string>,
      ownerUserId?: string,
      capturedPendingTokens?: ReadonlyMap<string, number>,
    ): void;
    locallyRemovedRetryItemIds: Set<string>;
    pendingLocallyRemovedRetryItemIds: Map<string, number>;
    removeRetryQueueRowsByReference(
      rows: readonly RetryQueueItem[],
    ): ReadonlyMap<string, number>;
    unprovableQuarantine: {
      quarantine(
        runtime: { hadTerminalRemoval: boolean },
        item: RetryQueueItem,
        session: { ownerUserId: string; epoch: number },
      ): Promise<string>;
    };
    sanitizeLoadedItems(items: Array<Partial<RetryQueueItem>>): {
      safeItems: RetryQueueItem[];
      removedCount: number;
      repairedOperationIdCount: number;
    };
  };

  const item = (id: string, owner?: string): RetryQueueItem => ({
    id,
    operationId: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: createTask(id),
    sourceUserId: owner,
    projectId: 'project-a',
    retryCount: 0,
    createdAt: 1,
  });

  it('keeps every distinct row that reuses one queue id instead of silently dropping one', () => {
    const visible = item('shared-id', 'owner-a');
    const hidden = item('shared-id', 'owner-b');
    access().queue = [visible];
    access().hiddenQueueItems = [hidden];

    const rows = access().getPersistedItems();
    expect(rows).toHaveLength(2);
    expect(rows.map(row => row.sourceUserId).sort()).toEqual(['owner-a', 'owner-b']);
    // An id reused by distinct rows cannot prove a preimage for lookups.
    expect(access().findPersistedItemByQueueId('shared-id')).toBeUndefined();
    // Persistence callers must refuse the write for a colliding id.
    expect(access().getQueueIdCollisions().has('shared-id')).toBe(true);
    expect(h.loggerCategory.warn).toHaveBeenCalledWith(
      expect.stringContaining('同一 queue id 对应多个 owner/operation'),
      expect.objectContaining({ queueItemId: 'shared-id' }),
    );
  });

  it('still deduplicates the same row referenced by both views and resolves unique ids', () => {
    const row = item('unique-id', 'owner-a');
    access().queue = [row];
    access().hiddenQueueItems = [{ ...row }];

    expect(access().getPersistedItems()).toHaveLength(1);
    expect(access().findPersistedItemByQueueId('unique-id')).toEqual(row);
  });

  it('never archives away an invalid-entity-id row, even when quarantine succeeds', () => {
    h.loadFromStorageSpy.mockRestore();
    h.initDbSpy.mockResolvedValue(null);
    h.authServiceMock.currentUserId.mockReturnValue('test-user');
    const invalid = {
      id: crypto.randomUUID(),
      type: 'task',
      operation: 'upsert',
      data: { ...createTask('x'), id: 'not-a-uuid' },
      projectId: 'project-a',
      retryCount: 0,
      createdAt: Date.now(),
    };
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({ version: 1, items: [invalid], savedAt: 1 }));

    return (h.service as unknown as { loadFromStorage(): Promise<void> }).loadFromStorage().then(() => {
      expect(h.service.getItems().map(entry => entry.id)).not.toContain(invalid.id);
      expect(access().hiddenQueueItems.map(entry => entry.id)).toContain(invalid.id);
      expect(localStorage.getItem('nanoflow.retry-queue.legacy-review.__legacy_unknown__')).toBeNull();
    });
  });

  it('keeps an unowned legacy row when its quarantine write cannot be confirmed', () => {
    const originalSet = localStorage.setItem.bind(localStorage);
    localStorage.setItem = () => undefined;
    try {
      const raw = { ...item('legacy-row'), sourceUserId: undefined } as Partial<RetryQueueItem>;
      const result = access().sanitizeLoadedItems([raw]);
      expect(result.removedCount).toBe(0);
      expect(result.safeItems.map(entry => entry.id)).toEqual(['legacy-row']);
    } finally {
      localStorage.setItem = originalSet;
    }
  });

  it('never settles a queue slice against an unprovable strict identity', () => {
    const service = h.service as unknown as {
      queue: RetryQueueItem[];
      queueViewGeneration: number;
      isQueueSliceSettlementCurrent(
        runtime: { generation: number; stoppedByBudget: boolean },
        item?: RetryQueueItem,
      ): boolean;
    };
    const task = createTask(crypto.randomUUID());
    const plain: RetryQueueItem = { ...item('queue-plain', 'test-user'), data: { ...task } };
    service.queue = [plain];
    const plainRuntime = { generation: service.queueViewGeneration, stoppedByBudget: false };
    expect(service.isQueueSliceSettlementCurrent(plainRuntime, plain)).toBe(true);
    expect(plainRuntime.stoppedByBudget).toBe(false);

    const unprovable: RetryQueueItem = {
      ...item('queue-unprovable', 'test-user'),
      data: { ...task, meta: new Map([['a', 1]]) } as unknown as RetryQueueItem['data'],
    };
    service.queue = [unprovable];
    const mapRuntime = { generation: service.queueViewGeneration, stoppedByBudget: false };
    expect(service.isQueueSliceSettlementCurrent(mapRuntime, unprovable)).toBe(false);
    expect(mapRuntime.stoppedByBudget).toBe(true);
  });

  it('a stale owner session never quarantines or removes the new owner row that reuses the id', async () => {
    const sharedId = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    const staleItem: RetryQueueItem = { ...item(sharedId, 'owner-a'), operationId };
    const newOwnerRow: RetryQueueItem = { ...item(sharedId, 'owner-b'), operationId };
    h.authServiceMock.currentUserId.mockReturnValue('owner-b');
    access().queue = [newOwnerRow];
    access().hiddenQueueItems = [];
    const staleSession = { ownerUserId: 'owner-a', epoch: 0 };
    access().advanceOwnerSessionEpoch();

    await access().unprovableQuarantine.quarantine({ hadTerminalRemoval: false }, staleItem, staleSession);

    expect(localStorage.getItem('nanoflow.retry-queue.legacy-review.owner-b')).toBeNull();
    expect(h.service.getItems().map(entry => entry.id)).toContain(sharedId);
  });

  it('an asynchronously refreshed row with a new operationId is never removed by the stale slice', async () => {
    const sharedId = crypto.randomUUID();
    const staleItem: RetryQueueItem = { ...item(sharedId, 'test-user'), operationId: crypto.randomUUID() };
    const refreshed: RetryQueueItem = { ...item(sharedId, 'test-user'), operationId: crypto.randomUUID() };
    h.authServiceMock.currentUserId.mockReturnValue('test-user');
    const session = access().captureOwnerSession();
    access().queue = [refreshed];

    await access().unprovableQuarantine.quarantine({ hadTerminalRemoval: false }, staleItem, session);

    expect(h.service.getItems().map(entry => entry.operationId)).toContain(refreshed.operationId);
  });

  it('removes colliding rows only after quarantine and persist succeed in the same session', async () => {
    const sharedId = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    const a: RetryQueueItem = { ...item(sharedId, 'test-user'), operationId };
    const b: RetryQueueItem = { ...item(sharedId, 'test-user'), operationId, data: createTask(crypto.randomUUID()) };
    access().queue = [a];
    access().hiddenQueueItems = [b];
    const session = access().captureOwnerSession();

    await access().unprovableQuarantine.quarantine({ hadTerminalRemoval: false }, a, session);

    expect(access().getPersistedItems()).toHaveLength(0);
    expect(localStorage.getItem('nanoflow.retry-queue.legacy-review.test-user')).not.toBeNull();
  });

  it('rolls the views back when the removal cannot be persisted', async () => {
    const sharedId = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    const a: RetryQueueItem = { ...item(sharedId, 'test-user'), operationId };
    const b: RetryQueueItem = { ...item(sharedId, 'test-user'), operationId, data: createTask(crypto.randomUUID()) };
    access().queue = [a];
    access().hiddenQueueItems = [b];
    const session = access().captureOwnerSession();
    const persistSpy = vi.spyOn(h.service as unknown as { persistNow: () => Promise<boolean> }, 'persistNow')
      .mockResolvedValue(false);
    try {
      await access().unprovableQuarantine.quarantine({ hadTerminalRemoval: false }, a, session);
    } finally {
      persistSpy.mockRestore();
    }

    expect(h.service.getItems().map(entry => entry.id)).toContain(sharedId);
    expect(access().hiddenQueueItems.map(entry => entry.id)).toContain(sharedId);
  });

  it('rolls the views back when quarantine persistence throws', async () => {
    const sharedId = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    const a: RetryQueueItem = { ...item(sharedId, 'test-user'), operationId };
    const b: RetryQueueItem = { ...item(sharedId, 'test-user'), operationId, data: createTask(crypto.randomUUID()) };
    access().queue = [a];
    access().hiddenQueueItems = [b];
    const session = access().captureOwnerSession();
    const runtime = { hadTerminalRemoval: false };
    const persistSpy = vi.spyOn(h.service as unknown as { persistNow: () => Promise<boolean> }, 'persistNow')
      .mockRejectedValueOnce(new Error('quarantine persist crashed'));
    try {
      await expect(access().unprovableQuarantine.quarantine(runtime, a, session)).resolves.toBe('break');
    } finally {
      persistSpy.mockRestore();
    }

    expect(h.service.getItems().map(entry => entry.id)).toContain(sharedId);
    expect(access().hiddenQueueItems.map(entry => entry.id)).toContain(sharedId);
    expect(runtime.hadTerminalRemoval).toBe(false);
    expect(h.loggerCategory.warn).toHaveBeenCalledWith(
      '重试项隔离移出持久化异常，保留原始证据',
      expect.objectContaining({ queueItemId: sharedId, error: 'quarantine persist crashed' }),
    );
  });

  it('owner A->B->A reload during quarantine persist cannot clear or mutate the new session', async () => {
    const queueId = crypto.randomUUID();
    const a: RetryQueueItem = { ...item(queueId, 'test-user'), operationId: crypto.randomUUID() };
    access().queue = [a];
    access().hiddenQueueItems = [];
    const session = access().captureOwnerSession();
    const runtime = { hadTerminalRemoval: false };
    let resolvePersist!: (value: boolean) => void;
    const pendingPersist = new Promise<boolean>(resolve => { resolvePersist = resolve; });
    const persistSpy = vi.spyOn(h.service as unknown as { persistNow: () => Promise<boolean> }, 'persistNow')
      .mockReturnValueOnce(pendingPersist);
    const clearSpy = vi.spyOn(access(), 'clearLocallyRemovedRetryItemIds');

    const pendingQuarantine = access().unprovableQuarantine.quarantine(runtime, a, session);
    await vi.waitFor(() => expect(persistSpy).toHaveBeenCalledOnce());

    const replacement: RetryQueueItem = { ...item(queueId, 'test-user'), operationId: crypto.randomUUID() };
    h.authServiceMock.currentUserId.mockReturnValue('owner-b');
    access().advanceOwnerSessionEpoch();
    h.authServiceMock.currentUserId.mockReturnValue('test-user');
    access().advanceOwnerSessionEpoch();
    access().queue = [replacement];
    access().hiddenQueueItems = [];
    resolvePersist(true);

    try {
      await expect(pendingQuarantine).resolves.toBe('break');
      expect(clearSpy).not.toHaveBeenCalled();
    } finally {
      persistSpy.mockRestore();
      clearSpy.mockRestore();
    }

    expect(runtime.hadTerminalRemoval).toBe(false);
    expect(access().queue).toEqual([replacement]);
  });

  it('owner A->B->A with failed quarantine persist clears only the old session tombstone', async () => {
    const queueId = crypto.randomUUID();
    const a: RetryQueueItem = { ...item(queueId, 'test-user'), operationId: crypto.randomUUID() };
    access().queue = [a];
    access().hiddenQueueItems = [];
    const session = access().captureOwnerSession();
    const runtime = { hadTerminalRemoval: false };
    let resolvePersist!: (value: boolean) => void;
    const pendingPersist = new Promise<boolean>(resolve => { resolvePersist = resolve; });
    const persistSpy = vi.spyOn(h.service as unknown as { persistNow: () => Promise<boolean> }, 'persistNow')
      .mockReturnValueOnce(pendingPersist);
    const clearSpy = vi.spyOn(access(), 'clearLocallyRemovedRetryItemIds');

    const pendingQuarantine = access().unprovableQuarantine.quarantine(runtime, a, session);
    await vi.waitFor(() => expect(persistSpy).toHaveBeenCalledOnce());

    const replacement: RetryQueueItem = { ...item(queueId, 'owner-b'), operationId: crypto.randomUUID() };
    h.authServiceMock.currentUserId.mockReturnValue('owner-b');
    access().advanceOwnerSessionEpoch();
    access().queue = [replacement];
    access().hiddenQueueItems = [];

    const returnToOriginalOwner: RetryQueueItem = {
      ...item(queueId, 'test-user'),
      operationId: crypto.randomUUID(),
    };
    h.authServiceMock.currentUserId.mockReturnValue('test-user');
    access().advanceOwnerSessionEpoch();
    access().queue = [returnToOriginalOwner];
    access().hiddenQueueItems = [];
    const newerProtection = access().removeRetryQueueRowsByReference([returnToOriginalOwner]);
    access().queue = [returnToOriginalOwner];
    const newerKey = `test-user\u0000${queueId}`;
    const newerGeneration = newerProtection.get(newerKey);
    expect(newerGeneration).toBeTypeOf('number');
    resolvePersist(false);

    try {
      await expect(pendingQuarantine).resolves.toBe('break');
      expect(clearSpy).toHaveBeenCalledWith(
        new Set([queueId]),
        'test-user',
        expect.any(Map),
      );
      const captured = clearSpy.mock.calls[0]?.[2] as ReadonlyMap<string, number> | undefined;
      expect(captured).toBeInstanceOf(Map);
      expect(captured?.get(newerKey)).toBeTypeOf('number');
      expect(captured?.get(newerKey)).not.toBe(newerGeneration);
      expect(access().locallyRemovedRetryItemIds).toContain(newerKey);
      expect(access().pendingLocallyRemovedRetryItemIds.get(newerKey)).toBe(newerGeneration);
    } finally {
      persistSpy.mockRestore();
      clearSpy.mockRestore();
    }

    expect(runtime.hadTerminalRemoval).toBe(false);
    expect(access().queue).toEqual([returnToOriginalOwner]);
  });

  it('load path: an unconfirmed quarantine row stays non-executable and the source bytes are untouched', async () => {
    h.loadFromStorageSpy.mockRestore();
    h.initDbSpy.mockResolvedValue(null);
    h.authServiceMock.currentUserId.mockReturnValue('test-user');

    const rawRow = {
      id: 'legacy-live',
      type: 'task',
      operation: 'upsert',
      data: createTask(crypto.randomUUID()),
      projectId: 'project-a',
      retryCount: 0,
      // Must stay inside MAX_ITEM_AGE so extraction does not archive it as expired.
      createdAt: Date.now(),
    };
    const envelope = JSON.stringify({ version: 1, items: [rawRow], savedAt: 1 });
    localStorage.setItem('nanoflow.retry-queue', envelope);

    const originalSet = localStorage.setItem.bind(localStorage);
    // Lose only the quarantine write; the writer-quiescence lease still needs storage.
    localStorage.setItem = (key: string, value: string) => {
      if (key.startsWith('nanoflow.retry-queue.legacy-review.')) return;
      originalSet(key, value);
    };
    try {
      await (h.service as unknown as { loadFromStorage(): Promise<void> }).loadFromStorage();

      // Never executable: the failed quarantine row must not reach the visible queue.
      expect(h.service.getItems().map(entry => entry.id)).not.toContain('legacy-live');
      // Still preserved as hidden evidence for export/diagnostics.
      expect(access().hiddenQueueItems.map(entry => entry.id)).toContain('legacy-live');
      // No load-repair rewrite may overwrite the source bytes.
      expect(localStorage.getItem('nanoflow.retry-queue')).toBe(envelope);
      expect(localStorage.getItem('nanoflow.retry-queue.legacy-review.__legacy_unknown__')).toBeNull();

      h.setOnline(true);
      await h.service.processQueue(undefined, true);
      expect(h.handler.pushTask).not.toHaveBeenCalled();
    } finally {
      localStorage.setItem = originalSet;
    }
  });

  it('load path: a confirmed quarantine removes the row from every executable view', async () => {
    h.loadFromStorageSpy.mockRestore();
    h.initDbSpy.mockResolvedValue(null);
    h.authServiceMock.currentUserId.mockReturnValue('test-user');

    const rawRow = {
      id: 'legacy-confirmed-live',
      type: 'task',
      operation: 'upsert',
      data: createTask(crypto.randomUUID()),
      projectId: 'project-a',
      retryCount: 0,
      createdAt: Date.now(),
    };
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({ version: 1, items: [rawRow], savedAt: 1 }));

    await (h.service as unknown as { loadFromStorage(): Promise<void> }).loadFromStorage();

    expect(h.service.getItems().map(entry => entry.id)).not.toContain('legacy-confirmed-live');
    expect(access().hiddenQueueItems.map(entry => entry.id)).not.toContain('legacy-confirmed-live');
    expect(localStorage.getItem('nanoflow.retry-queue.legacy-review.__legacy_unknown__'))
      .toContain('legacy-confirmed-live');
  });

  it('drops the legacy row only after the quarantine record is confirmed on disk', () => {
    const raw = { ...item('legacy-confirmed'), sourceUserId: undefined } as Partial<RetryQueueItem>;
    const result = access().sanitizeLoadedItems([raw]);
    expect(result.removedCount).toBe(1);
    expect(result.safeItems).toEqual([]);
    expect(localStorage.getItem('nanoflow.retry-queue.legacy-review.__legacy_unknown__'))
      .toContain('legacy-confirmed');
  });
});