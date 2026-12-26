import { describe, expect, it, vi } from 'vitest';

import type { RetryQueueItem, RetryQueueSliceRuntime } from './retry-queue.types';
import { RetryQueueRunnerFinalizationController } from './retry-queue-runner-finalization.controller';
import { buildMutationFingerprint } from './retry-queue-fingerprint';

function createItem(id: string, operationId = `operation-${id}`): RetryQueueItem {
  return {
    id,
    type: 'task',
    operation: 'delete',
    data: { id },
    projectId: 'project-1',
    retryCount: 0,
    createdAt: 1,
    sourceUserId: 'user-1',
    operationId,
  };
}

function reservationFor(token: string, item: RetryQueueItem): NonNullable<RetryQueueItem['actionQueueSupersessions']>[number] {
  return {
    token,
    ownerUserId: item.sourceUserId ?? 'user-1',
    entityType: item.type as 'task' | 'project' | 'connection',
    entityId: item.data.id,
    actionId: 'action-1',
    actionOperationId: 'action-operation-1',
    retryItems: [{ id: item.id, operationId: item.operationId }],
  };
}
function createRuntime(
  itemsSnapshot: RetryQueueItem[],
  processedIds: string[],
): RetryQueueSliceRuntime {
  return {
    itemsSnapshot,
    processedIds: new Set(processedIds),
    expiredIds: new Set<string>(),
    stoppedByBudget: false,
  } as RetryQueueSliceRuntime;
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createController(input: {
  visibleQueue?: RetryQueueItem[];
  hiddenQueue?: RetryQueueItem[];
  persistNow?: () => Promise<boolean>;
  runQueueMutation?: <T>(mutation: () => Promise<T>) => Promise<T>;
  captureOwnerSession?: () => unknown;
  isOwnerSessionCurrent?: (session: unknown) => boolean;
}) {
  let visibleQueue = input.visibleQueue ?? [];
  let hiddenQueue = input.hiddenQueue ?? [];
  const clearLocallyRemovedRetryItemIds = vi.fn();
  const touchQueueState = vi.fn();
  const checkCapacityWarning = vi.fn();
  const debug = vi.fn();
  const warn = vi.fn();
  const persistNow = vi.fn(input.persistNow ?? (async () => true));
  const removeItemsFromAllViews = vi.fn((itemIds: Set<string>) => {
    visibleQueue = visibleQueue.filter(item => !itemIds.has(item.id));
    hiddenQueue = hiddenQueue.filter(item => !itemIds.has(item.id));
  });
  const setQueueViews = vi.fn((visible: RetryQueueItem[], hidden: RetryQueueItem[]) => {
    visibleQueue = visible;
    hiddenQueue = hidden;
  });

  return {
    controller: new RetryQueueRunnerFinalizationController({
      getVisibleQueue: () => visibleQueue,
      getHiddenQueue: () => hiddenQueue,
      setQueueViews,
      findPersistedItemByQueueId: itemId =>
        [...hiddenQueue, ...visibleQueue].find(item => item.id === itemId),
      buildMutationFingerprint: item => buildMutationFingerprint(item),
      removeItemsFromAllViews,
      persistNow,
      clearLocallyRemovedRetryItemIds,
      touchQueueState,
      checkCapacityWarning,
      debug,
      warn,
      ...(input.runQueueMutation ? { runQueueMutation: input.runQueueMutation } : {}),
      ...(input.captureOwnerSession ? { captureOwnerSession: input.captureOwnerSession } : {}),
      ...(input.isOwnerSessionCurrent ? { isOwnerSessionCurrent: input.isOwnerSessionCurrent } : {}),
    }),
    get visibleQueue() {
      return visibleQueue;
    },
    get hiddenQueue() {
      return hiddenQueue;
    },
    setVisibleQueue(queue: RetryQueueItem[]) {
      visibleQueue = queue;
    },
    setHiddenQueue(queue: RetryQueueItem[]) {
      hiddenQueue = queue;
    },
    clearLocallyRemovedRetryItemIds,
    touchQueueState,
    checkCapacityWarning,
    debug,
    warn,
    persistNow,
    removeItemsFromAllViews,
    setQueueViews,
  };
}

describe('RetryQueueRunnerFinalizationController', () => {
  it('leaves an expired item eligible for another slice when its preimage changed', async () => {
    const snapshot = createItem('expired', 'operation-old');
    const current = createItem('expired', 'operation-new');
    const context = createController({ visibleQueue: [current] });
    const runtime = createRuntime([snapshot], [snapshot.id]);
    runtime.expiredIds.add(snapshot.id);

    const result = await context.controller.removeProcessedItems(runtime);

    expect(result.durablyRemovedIds.size).toBe(0);
    expect(context.visibleQueue).toEqual([current]);
    expect(runtime.stoppedByBudget).toBe(true);
  });

  it('preserves a processed item when its persisted snapshot was refreshed', async () => {
    const snapshotItem = createItem('item-1', 'operation-old');
    const refreshedItem = createItem('item-1', 'operation-new');
    const context = createController({ visibleQueue: [refreshedItem] });
    const runtime = createRuntime([snapshotItem], [snapshotItem.id]);
    context.controller.recordRemoteSuccess(runtime, snapshotItem.id);

    const result = await context.controller.removeProcessedItems(runtime);

    expect(result.persisted).toBe(true);
    expect(result.durablyRemovedIds.size).toBe(0);
    expect(result.settledRemoteSuccessCount).toBe(0);
    expect(context.visibleQueue).toEqual([refreshedItem]);
    expect(context.removeItemsFromAllViews).not.toHaveBeenCalled();
    expect(context.persistNow).not.toHaveBeenCalled();
    expect(context.debug).toHaveBeenCalledWith(
      '重试项终态结算后已刷新或无法证明身份，保留最新快照等待下一轮处理',
      {
        queueItemId: refreshedItem.id,
        type: refreshedItem.type,
        dataId: refreshedItem.data.id,
        operationId: refreshedItem.operationId,
      },
    );
  });

  it('durably removes only processed items whose snapshot is still current', async () => {
    const refreshedSnapshot = createItem('item-refreshed', 'operation-old');
    const refreshedCurrent = createItem('item-refreshed', 'operation-new');
    const currentItem = createItem('item-current');
    const context = createController({
      visibleQueue: [refreshedCurrent],
      hiddenQueue: [currentItem],
    });
    const runtime = createRuntime(
      [refreshedSnapshot, currentItem],
      [refreshedSnapshot.id, currentItem.id],
    );
    context.controller.recordRemoteSuccess(runtime, refreshedSnapshot.id);
    context.controller.recordRemoteSuccess(runtime, currentItem.id);

    const result = await context.controller.removeProcessedItems(runtime);

    expect(result.persisted).toBe(true);
    expect(result.durablyRemovedIds).toEqual(new Set([currentItem.id]));
    expect(result.settledRemoteSuccessCount).toBe(1);
    const removedIds = context.removeItemsFromAllViews.mock.calls[0]?.[0];
    expect(Array.from(removedIds ?? [])).toEqual([currentItem.id]);
    expect(context.visibleQueue).toEqual([refreshedCurrent]);
    expect(context.hiddenQueue).toEqual([]);
    expect(context.persistNow).toHaveBeenCalledOnce();
    expect(context.clearLocallyRemovedRetryItemIds).toHaveBeenCalledWith(
      new Set([currentItem.id]),
    );
  });

  it('durably removes an explicit owner-scoped selection and clears its journal', async () => {
    const selectedItem = createItem('selected-item');
    const retainedItem = createItem('retained-item');
    const context = createController({ visibleQueue: [selectedItem, retainedItem] });

    await expect(
      context.controller.removeItemsDurably(new Set([selectedItem.id])),
    ).resolves.toBe(true);

    expect(context.visibleQueue).toEqual([retainedItem]);
    expect(context.persistNow).toHaveBeenCalledOnce();
    expect(context.clearLocallyRemovedRetryItemIds).toHaveBeenCalledWith(
      new Set([selectedItem.id]),
    );
  });

  it('selectively rolls back explicit removal while preserving a concurrent add', async () => {
    const persistence = createDeferred<boolean>();
    const selectedItem = createItem('selected-explicit-item');
    const concurrentItem = createItem('concurrent-explicit-item');
    const context = createController({
      visibleQueue: [selectedItem],
      persistNow: () => persistence.promise,
    });

    const removal = context.controller.removeItemsDurably(new Set([selectedItem.id]));
    await Promise.resolve();
    context.setVisibleQueue([concurrentItem]);
    persistence.resolve(false);

    await expect(removal).resolves.toBe(false);
    expect(context.visibleQueue).toEqual([selectedItem, concurrentItem]);
  });

  it('restores both queue views when durable removal is not confirmed', async () => {
    const visibleItem = createItem('visible-item');
    const hiddenItem = createItem('hidden-item');
    const context = createController({
      visibleQueue: [visibleItem],
      hiddenQueue: [hiddenItem],
      persistNow: async () => false,
    });
    const runtime = createRuntime(
      [visibleItem, hiddenItem],
      [visibleItem.id, hiddenItem.id],
    );

    const result = await context.controller.removeProcessedItems(runtime);

    expect(result.persisted).toBe(false);
    expect(result.durablyRemovedIds.size).toBe(0);
    const removedIds = context.removeItemsFromAllViews.mock.calls[0]?.[0];
    expect(context.visibleQueue).toEqual([visibleItem]);
    expect(context.hiddenQueue).toEqual([hiddenItem]);
    expect(context.clearLocallyRemovedRetryItemIds).toHaveBeenCalledWith(removedIds);
    expect(context.setQueueViews).toHaveBeenCalledWith([visibleItem], [hiddenItem]);
    expect(context.touchQueueState).toHaveBeenCalledOnce();
    expect(context.checkCapacityWarning).toHaveBeenCalledOnce();
    expect(runtime.stoppedByBudget).toBe(true);
    expect(context.warn).toHaveBeenCalledWith(
      '重试项移除未能完成持久化确认，保留在 RetryQueue 中等待后续回放',
      { processedCount: 2 },
    );
  });

  it('rolls back queue removal when immediate persistence throws', async () => {
    const item = createItem('item-throw');
    const error = new Error('storage unavailable');
    const context = createController({
      visibleQueue: [item],
      persistNow: async () => { throw error; },
    });
    const runtime = createRuntime([item], [item.id]);

    const result = await context.controller.removeProcessedItems(runtime);

    expect(result.persisted).toBe(false);
    expect(result.durablyRemovedIds.size).toBe(0);
    expect(context.visibleQueue).toEqual([item]);
    expect(runtime.stoppedByBudget).toBe(true);
    expect(context.warn).toHaveBeenNthCalledWith(
      1,
      '重试项移除持久化异常，保留在 RetryQueue 中等待后续回放',
      error,
    );
    expect(context.warn).toHaveBeenNthCalledWith(
      2,
      '重试项移除未能完成持久化确认，保留在 RetryQueue 中等待后续回放',
      { processedCount: 1 },
    );
  });

  it('preserves a concurrent add when removal persistence fails', async () => {
    const persistence = createDeferred<boolean>();
    const processedItem = createItem('processed-item');
    const concurrentItem = createItem('concurrent-item');
    const context = createController({
      visibleQueue: [processedItem],
      persistNow: () => persistence.promise,
    });
    const runtime = createRuntime([processedItem], [processedItem.id]);

    const removal = context.controller.removeProcessedItems(runtime);
    await Promise.resolve();
    context.setVisibleQueue([concurrentItem]);
    persistence.resolve(false);

    const result = await removal;

    expect(result.persisted).toBe(false);
    expect(result.durablyRemovedIds.size).toBe(0);
    expect(context.visibleQueue).toEqual([processedItem, concurrentItem]);
  });

  it('settles each recorded remote success once only after durable removal', async () => {
    const item = createItem('remote-success-durable');
    const context = createController({ visibleQueue: [item] });
    const runtime = createRuntime([item], [item.id]);
    context.controller.recordRemoteSuccess(runtime, item.id);
    context.controller.recordRemoteSuccess(runtime, item.id);

    const result = await context.controller.removeProcessedItems(runtime);

    expect(result).toMatchObject({ persisted: true, settledRemoteSuccessCount: 1 });
    expect(result.durablyRemovedIds).toEqual(new Set([item.id]));
  });

  it('does not count a remote success when durable removal is not acknowledged', async () => {
    const item = createItem('remote-success-unacked');
    const context = createController({ visibleQueue: [item], persistNow: async () => false });
    const runtime = createRuntime([item], [item.id]);
    context.controller.recordRemoteSuccess(runtime, item.id);

    const result = await context.controller.removeProcessedItems(runtime);

    expect(result).toMatchObject({ persisted: false, settledRemoteSuccessCount: 0 });
    expect(context.visibleQueue).toEqual([item]);
  });

  it('rejects a queued remote-success removal after owner A->B->A epoch ABA', async () => {
    const item = createItem('remote-success-aba');
    const session = { ownerUserId: 'owner-a', epoch: 0 };
    let current = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const context = createController({
      visibleQueue: [item],
      captureOwnerSession: () => session,
      isOwnerSessionCurrent: () => current,
      runQueueMutation: <T>(mutation: () => Promise<T>) => gate.then(mutation),
    });
    const runtime = createRuntime([item], [item.id]);
    context.controller.recordRemoteSuccess(runtime, item.id);

    const removal = context.controller.removeProcessedItems(runtime);
    await Promise.resolve();
    current = false;
    release();

    const result = await removal;

    expect(result).toMatchObject({ persisted: false, settledRemoteSuccessCount: 0 });
    expect(context.removeItemsFromAllViews).not.toHaveBeenCalled();
    expect(context.clearLocallyRemovedRetryItemIds).not.toHaveBeenCalled();
    expect(context.visibleQueue).toEqual([item]);
  });

  it('does not settle or clear a remote success when owner ABA occurs during persistence', async () => {
    const item = createItem('remote-success-aba-persist');
    const replacement = createItem(item.id, 'operation-new-owner');
    const session = { ownerUserId: 'owner-a', epoch: 0 };
    let current = true;
    let resolvePersist!: (value: boolean) => void;
    const pendingPersist = new Promise<boolean>(resolve => { resolvePersist = resolve; });
    const context = createController({
      visibleQueue: [item],
      persistNow: () => pendingPersist,
      captureOwnerSession: () => session,
      isOwnerSessionCurrent: () => current,
    });
    const runtime = createRuntime([item], [item.id]);
    context.controller.recordRemoteSuccess(runtime, item.id);

    const removal = context.controller.removeProcessedItems(runtime);
    await Promise.resolve();
    current = false;
    context.setVisibleQueue([replacement]);
    resolvePersist(true);

    const result = await removal;

    expect(result).toMatchObject({ persisted: false, settledRemoteSuccessCount: 0 });
    expect(context.clearLocallyRemovedRetryItemIds).not.toHaveBeenCalled();
    expect(context.visibleQueue).toEqual([replacement]);
  });

  it('preserves a concurrent refresh when removal persistence fails', async () => {
    const persistence = createDeferred<boolean>();
    const processedItem = createItem('refreshed-item', 'operation-old');
    const refreshedItem = createItem('refreshed-item', 'operation-new');
    const context = createController({
      visibleQueue: [processedItem],
      persistNow: () => persistence.promise,
    });
    const runtime = createRuntime([processedItem], [processedItem.id]);

    const removal = context.controller.removeProcessedItems(runtime);
    await Promise.resolve();
    context.setVisibleQueue([refreshedItem]);
    persistence.resolve(false);

    const result = await removal;

    expect(result.persisted).toBe(false);
    expect(result.durablyRemovedIds.size).toBe(0);
    expect(result.settledRemoteSuccessCount).toBe(0);
    expect(context.visibleQueue).toEqual([refreshedItem]);
  });

  it('skips a queued removal whose AQS changed while waiting', async () => {
    const item = createItem('item-aqs-slot');
    item.actionQueueSupersessions = [reservationFor('r1', item)];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const context = createController({
      visibleQueue: [item],
      runQueueMutation: <T>(mutation: () => Promise<T>) => gate.then(mutation),
    });
    const removal = context.controller.removeItemsDurably(new Set([item.id]));
    await Promise.resolve();
    item.actionQueueSupersessions = [reservationFor('r1', item), reservationFor('r2', item)];
    release();

    await expect(removal).resolves.toBe(false);
    expect(context.removeItemsFromAllViews).not.toHaveBeenCalled();
  });

  it('does not remove an item whose mutation fingerprint is unknown', async () => {
    const item = createItem('item-malformed');
    const cyclic: Record<string, unknown> = { id: item.id };
    cyclic['self'] = cyclic;
    item.data = cyclic as unknown as RetryQueueItem['data'];
    const context = createController({ visibleQueue: [item] });

    await expect(context.controller.removeItemsDurably(new Set([item.id]))).resolves.toBe(false);
    expect(context.removeItemsFromAllViews).not.toHaveBeenCalled();
  });
});
