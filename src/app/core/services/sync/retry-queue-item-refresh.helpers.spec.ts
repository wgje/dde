import { describe, expect, it } from 'vitest';
import { buildRefreshedRetryQueueOperationContext } from './retry-queue-item-refresh.helpers';
import { createTask } from './retry-queue-test-data.spec-helpers';
import type { RetryQueueItem } from './retry-queue.types';

describe('retry-queue item refresh identity', () => {
  const existing = (data: RetryQueueItem['data']): RetryQueueItem => ({
    id: 'queue-refresh',
    operationId: 'op-existing',
    type: 'task',
    operation: 'upsert',
    data,
    sourceUserId: 'test-user',
    projectId: 'project-a',
    retryCount: 0,
    createdAt: 1,
  });

  const context = (existingItem: RetryQueueItem, nextData: RetryQueueItem['data']) =>
    buildRefreshedRetryQueueOperationContext({
      existing: existingItem,
      projectId: existingItem.projectId,
      targetOwnerUserId: existingItem.sourceUserId ?? 'test-user',
      taskIdsToDelete: existingItem.taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap: existingItem.taskDeleteBaseUpdatedAtMap,
      writeIntent: existingItem.writeIntent,
      operation: existingItem.operation,
      data: nextData,
      explicitOperationId: undefined,
    });

  it('reuses the operationId only for a provably identical payload', () => {
    const task = createTask(crypto.randomUUID());
    const current = existing({ ...task });
    expect(context(current, { ...task }).operationId).toBe('op-existing');
    expect(context(current, { ...task, content: 'changed content' }).operationId).toBeUndefined();
  });

  it('never reuses an operationId whose predecessor is not JSON-provable', () => {
    const task = createTask(crypto.randomUUID());
    const nextWithMap = { ...task, meta: new Map([['a', 1]]) } as unknown as RetryQueueItem['data'];
    expect(context(existing({ ...task }), nextWithMap).operationId).toBeUndefined();

    const existingWithMap = existing({ ...task, meta: new Map([['a', 1]]) } as unknown as RetryQueueItem['data']);
    expect(context(existingWithMap, { ...task }).operationId).toBeUndefined();
  });
});