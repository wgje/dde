import { describe, expect, it, vi } from 'vitest';

import type { RetryQueueItem, RetryQueueSliceRuntime } from './retry-queue.types';
import { RetryQueueRunnerTerminalRemovalController } from './retry-queue-runner-terminal-removal.controller';

function runtime(): RetryQueueSliceRuntime {
  return {
    processedIds: new Set<string>(),
    exceededCount: 0,
    hadTerminalRemoval: false,
    stoppedByBudget: false,
  } as unknown as RetryQueueSliceRuntime;
}

function item(): RetryQueueItem {
  return {
    id: 'queue-terminal-1',
    type: 'task',
    operation: 'update',
    data: { id: 'task-1' },
    retryCount: 3,
  } as unknown as RetryQueueItem;
}

describe('RetryQueueRunnerTerminalRemovalController', () => {
  it('persists permanent-failure evidence before marking the item processed', async () => {
    const persistTerminalRetryEvidence = vi.fn(async () => true);
    const controller = new RetryQueueRunnerTerminalRemovalController({
      warn: vi.fn(),
      persistTerminalRetryEvidence,
    });
    const state = runtime();
    const target = item();

    await expect(controller.persistPermanentFailure(state, target)).resolves.toBe('continue');

    expect(persistTerminalRetryEvidence).toHaveBeenCalledWith(target, 'permanent-failure');
    expect(state.processedIds.has(target.id)).toBe(true);
    expect(state.hadTerminalRemoval).toBe(true);
    expect(state.exceededCount).toBe(0);
    expect(state.stoppedByBudget).toBe(false);
  });

  it('counts an exhausted retry as exceeded while keeping the evidence contract', async () => {
    const persistTerminalRetryEvidence = vi.fn(async () => true);
    const controller = new RetryQueueRunnerTerminalRemovalController({
      warn: vi.fn(),
      persistTerminalRetryEvidence,
    });
    const state = runtime();
    const target = item();

    await expect(controller.persistMaxRetries(state, target)).resolves.toBe('continue');

    expect(persistTerminalRetryEvidence).toHaveBeenCalledWith(target, 'max-retries');
    expect(state.exceededCount).toBe(1);
    expect(state.hadTerminalRemoval).toBe(true);
  });

  it('keeps the item queued and stops the slice when evidence cannot be persisted', async () => {
    const warn = vi.fn();
    const controller = new RetryQueueRunnerTerminalRemovalController({
      warn,
      persistTerminalRetryEvidence: vi.fn(async () => false),
    });
    const state = runtime();
    const target = item();

    await expect(controller.persistPermanentErrorFailure(state, target, 'boom')).resolves.toBe('break');

    expect(state.processedIds.has(target.id)).toBe(false);
    expect(state.hadTerminalRemoval).toBe(false);
    expect(state.stoppedByBudget).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      'RetryQueue 永久失败终态证据持久化失败，保留队列项等待后续恢复',
      expect.objectContaining({ queueItemId: target.id, error: 'boom' }),
    );
  });
});