import { describe, expect, it, vi } from 'vitest';
import { RetryQueueService } from './retry-queue.service';
import type { RetryQueueItem, RetryQueueSliceRuntime } from './retry-queue.types';
import { isUpgradePausedRetryQueueItem } from './retry-queue-runner-apply-result.helpers';

const MAX = 3;

function createItem(overrides: Partial<RetryQueueItem> = {}): RetryQueueItem {
  return {
    id: 'item-1',
    type: 'task',
    operation: 'upsert',
    data: { id: 'task-1', title: 'keep me' },
    projectId: 'project-1',
    retryCount: 0,
    createdAt: 1,
    sourceUserId: 'owner-a',
    operationId: 'op-keep',
    ...overrides,
  } as RetryQueueItem;
}

function createRuntime(): RetryQueueSliceRuntime {
  return { itemsSnapshot: [], processedIds: new Set(), stoppedByBudget: false } as unknown as RetryQueueSliceRuntime;
}

function createRunnerFake() {
  const touchQueueState = vi.fn();
  const handleSuccessfulQueueReplay = vi.fn(async () => 'settled' as const);
  const persistMaxRetriesTerminalAttempt = vi.fn(async () => 'removed' as const);
  const persistPermanentFailureTerminalAttempt = vi.fn(async () => 'removed' as const);
  const context = {
    MAX_RETRIES: MAX,
    touchQueueState,
    handleSuccessfulQueueReplay,
    persistMaxRetriesTerminalAttempt,
    persistPermanentFailureTerminalAttempt,
  };
  const call = (runtime: RetryQueueSliceRuntime, item: RetryQueueItem, success: boolean) =>
    (RetryQueueService.prototype as unknown as {
      applyRetryAttemptResult: (
        this: typeof context, runtime: RetryQueueSliceRuntime, item: RetryQueueItem,
        success: boolean, deferred: boolean, serverPressure?: boolean,
      ) => Promise<string>;
    }).applyRetryAttemptResult.call(context, runtime, item, success, false, false);
  return { call, context, touchQueueState, handleSuccessfulQueueReplay, persistMaxRetriesTerminalAttempt };
}

describe('RetryQueue runner UPGRADE_REQUIRED runtime pause', () => {
  it('pauses a MAX-retry item without increment, removal or identity drift', async () => {
    const runner = createRunnerFake();
    const runtime = createRuntime();
    const payload = { id: 'task-1', title: 'keep me' };
    const item = createItem({
      retryCount: MAX,
      data: payload,
      lastFailure: { errorType: 'UpgradeRequiredError', message: 'UPGRADE_REQUIRED', recordedAt: 5 },
    });

    await expect(runner.call(runtime, item, false)).resolves.toBe('break');
    expect(runtime.stoppedByBudget).toBe(true);
    expect(item.retryCount).toBe(MAX);
    expect(item.data).toBe(payload);
    expect(item.operationId).toBe('op-keep');
    expect(item.sourceUserId).toBe('owner-a');
    expect(runner.persistMaxRetriesTerminalAttempt).not.toHaveBeenCalled();
    expect(runner.touchQueueState).not.toHaveBeenCalled();
  });

  it('keeps the same item replayable so a later success settles it', async () => {
    const runner = createRunnerFake();
    const item = createItem({
      retryCount: MAX,
      lastFailure: { errorType: 'UpgradeRequiredError', message: 'UPGRADE_REQUIRED', recordedAt: 5 },
    });
    const runtime = createRuntime();
    await runner.call(runtime, item, false);

    const nextRuntime = createRuntime();
    await expect(runner.call(nextRuntime, item, true)).resolves.toBe('settled');
    expect(runner.handleSuccessfulQueueReplay).toHaveBeenCalledTimes(1);
    expect(runner.handleSuccessfulQueueReplay).toHaveBeenCalledWith(nextRuntime, item);
    expect(runner.persistMaxRetriesTerminalAttempt).not.toHaveBeenCalled();
  });

  it('still exhausts and removes a MAX-retry item for a non-upgrade failure', async () => {
    const runner = createRunnerFake();
    const runtime = createRuntime();
    const item = createItem({
      retryCount: MAX,
      lastFailure: { errorType: 'NetworkTimeoutError', message: 'timeout', recordedAt: 5 },
    });

    await expect(runner.call(runtime, item, false)).resolves.toBe('removed');
    expect(runner.persistMaxRetriesTerminalAttempt).toHaveBeenCalledTimes(1);
    expect(item.retryCount).toBe(MAX + 1);
    expect(runtime.stoppedByBudget).toBe(false);
  });

  it('keeps the ordinary retry countdown for non-upgrade failures below MAX', async () => {
    const runner = createRunnerFake();
    const runtime = createRuntime();
    const item = createItem({
      retryCount: 1,
      lastFailure: { errorType: 'NetworkTimeoutError', message: 'timeout', recordedAt: 5 },
    });

    await expect(runner.call(runtime, item, false)).resolves.toBe('continue');
    expect(item.retryCount).toBe(2);
    expect(runner.persistMaxRetriesTerminalAttempt).not.toHaveBeenCalled();
  });

  it('detects only upgrade evidence, not other failures', () => {
    expect(isUpgradePausedRetryQueueItem({
      lastFailure: { errorType: 'UpgradeRequiredError', message: 'UPGRADE_REQUIRED' },
    })).toBe(true);
    expect(isUpgradePausedRetryQueueItem({
      lastFailure: { errorType: 'BusinessRuleError', message: 'invalid stage value' },
    })).toBe(false);
  });
});