import { describe, expect, it, vi } from 'vitest';

import { SYNC_CONFIG } from '../../../../config/sync.config';
import { RetryQueueSupersessionContinuationController } from './retry-queue-supersession-continuation.controller';
import type { RetryQueueItem, RetryQueueSliceRuntime } from './retry-queue.types';

function item(id: string, retryCount = 0): RetryQueueItem {
  return {
    id,
    type: 'task',
    operation: 'upsert',
    data: { id: `entity-${id}` } as RetryQueueItem['data'],
    projectId: 'project-a',
    retryCount,
    createdAt: Date.now(),
    sourceUserId: 'owner-a',
    operationId: `op-${id}`,
  };
}

function sliceRuntime(): RetryQueueSliceRuntime {
  return { generation: 1, leaseHandle: null, stoppedByBudget: false } as unknown as RetryQueueSliceRuntime;
}
describe('RetryQueueSupersessionContinuationController', () => {
  it('adopts the replacement persisted item after an awaited proceed-after-clear', async () => {
    const original = item('original');
    const replacement = item('original', 0);
    replacement.operationId = 'op-refreshed';
    const runtime = sliceRuntime();
    const controller = new RetryQueueSupersessionContinuationController({
      decide: vi.fn()
        .mockResolvedValueOnce('proceed')
        .mockResolvedValueOnce('proceed-after-clear'),
      findPersistedItem: id => (id === original.id ? replacement : undefined),
      getQueueViewGeneration: () => 9,
    });

    await expect(controller.beforeReplay(original, runtime))
      .resolves.toEqual({ outcome: 'proceed', item: original });
    await expect(controller.afterReconcile(original, true, runtime))
      .resolves.toEqual({ outcome: 'proceed', item: replacement });
    expect(runtime.generation).toBe(9);
    expect(original.retryCount).toBe(0);
  });

  it('keeps the global gate as a whole-slice break', async () => {
    const runtime = sliceRuntime();
    const controller = new RetryQueueSupersessionContinuationController({
      decide: vi.fn().mockResolvedValue('defer'),
      findPersistedItem: vi.fn(),
      getQueueViewGeneration: () => 4,
    });

    const decision = await controller.beforeReplay(item('global'), runtime);

    expect(decision.outcome).toBe('break');
    expect(runtime.stoppedByBudget).toBe(true);
  });

  it('defers a new write when a pending outcome ages out during reconciliation', async () => {
    const original = item('reconciling');
    const runtime = sliceRuntime();
    const controller = new RetryQueueSupersessionContinuationController({
      decide: vi.fn().mockResolvedValue('proceed'),
      findPersistedItem: vi.fn(),
      getQueueViewGeneration: () => 1,
    });
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(original.createdAt + SYNC_CONFIG.MAX_RETRY_ITEM_AGE);
      await expect(controller.beforeReplay(original, runtime)).resolves.toEqual({ outcome: 'proceed', item: original });
      clock.mockReturnValue(original.createdAt + SYNC_CONFIG.MAX_RETRY_ITEM_AGE + 1);
      await expect(controller.afterReconcile(original, true, runtime)).resolves.toEqual({ outcome: 'break', item: original });
      expect(runtime.stoppedByBudget).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('parks a positive fence without a global break', async () => {
    const runtime = sliceRuntime();
    const controller = new RetryQueueSupersessionContinuationController({
      decide: vi.fn().mockResolvedValue('defer-entity'),
      findPersistedItem: vi.fn(),
      getQueueViewGeneration: () => 4,
    });

    const decision = await controller.beforeReplay(item('fenced'), runtime);

    expect(decision.outcome).toBe('defer-entity');
    expect(runtime.stoppedByBudget).toBe(true);
  });
});
