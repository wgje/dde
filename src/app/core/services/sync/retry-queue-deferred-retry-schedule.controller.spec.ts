import { describe, expect, it } from 'vitest';

import { SYNC_CONFIG } from '../../../../config';
import { createRetryDeferredError } from '../../../../utils/retry-deferred-error';
import { createSyncReplayReconciliationError } from '../../../../utils/sync-replay-reconciliation-error';
import {
  RETRY_QUEUE_GENERIC_DEFERRED_RETRY_DELAY_MS,
  RETRY_QUEUE_MAX_DEFERRED_RETRY_DELAY_MS,
  RETRY_QUEUE_MAX_DEFERRED_RETRY_ENTRIES,
  RETRY_QUEUE_OPERATION_IN_PROGRESS_RETRY_DELAY_MS,
  RETRY_QUEUE_RECONCILIATION_RETRY_DELAY_MS,
  RetryQueueDeferredRetryScheduleController,
} from './retry-queue-deferred-retry-schedule.controller';
import type { RetryQueueItem, RetryQueueSliceRuntime } from './retry-queue.types';
import { createTask } from './retry-queue-test-data.spec-helpers';

const OWNER_SESSION = { ownerUserId: 'owner-a', epoch: 3 } as const;

function createRuntime(
  generation = 1,
  options: RetryQueueSliceRuntime['options'] = {},
): RetryQueueSliceRuntime {
  return {
    options,
    generation,
    leaseHandle: null,
  } as unknown as RetryQueueSliceRuntime;
}

function createItem(label: string, overrides: Partial<RetryQueueItem> = {}): RetryQueueItem {
  return {
    id: `queue-${label}`,
    type: 'task',
    operation: 'upsert',
    data: createTask(label),
    projectId: 'project-a',
    retryCount: 0,
    createdAt: 1_000,
    sourceUserId: OWNER_SESSION.ownerUserId,
    operationId: `operation-${label}`,
    writeIntent: 'task_full_upsert',
    ...overrides,
  };
}

describe('RetryQueueDeferredRetryScheduleController', () => {
  it('uses bounded source-configured delays for reconciliation and generic deferred errors', () => {
    expect(RETRY_QUEUE_OPERATION_IN_PROGRESS_RETRY_DELAY_MS).toBe(1_000);
    expect(RETRY_QUEUE_RECONCILIATION_RETRY_DELAY_MS).toBe(SYNC_CONFIG.POLLING_INTERVAL);
    expect(RETRY_QUEUE_GENERIC_DEFERRED_RETRY_DELAY_MS).toBe(SYNC_CONFIG.POLLING_ACTIVE_INTERVAL);
    expect(RETRY_QUEUE_RECONCILIATION_RETRY_DELAY_MS).toBeLessThanOrEqual(SYNC_CONFIG.POLLING_INTERVAL);
    expect(RETRY_QUEUE_MAX_DEFERRED_RETRY_DELAY_MS).toBe(RETRY_QUEUE_RECONCILIATION_RETRY_DELAY_MS);

    const cases = [
      {
        label: 'operation-in-progress',
        error: createSyncReplayReconciliationError('operation-in-progress', { reason: 'operation_in_progress' }),
        delay: RETRY_QUEUE_OPERATION_IN_PROGRESS_RETRY_DELAY_MS,
      },
      {
        label: 'reconciliation-pending',
        error: createSyncReplayReconciliationError('reconciliation-pending', { reason: 'snapshot-clock-unknown' }),
        delay: RETRY_QUEUE_RECONCILIATION_RETRY_DELAY_MS,
      },
      {
        label: 'task-proof-inconclusive',
        error: Object.assign(createRetryDeferredError('Task stale payload reconciliation is inconclusive; retaining the original operation.'), {
          details: { reason: 'task-proof-inconclusive', diagnostics: { marker: 'stale-proof' } },
        }),
        delay: RETRY_QUEUE_RECONCILIATION_RETRY_DELAY_MS,
      },
      {
        label: 'generic-deferred',
        error: createRetryDeferredError('retain local operation'),
        delay: RETRY_QUEUE_GENERIC_DEFERRED_RETRY_DELAY_MS,
      },
    ];

    for (const testCase of cases) {
      let now = 10_000;
      const controller = new RetryQueueDeferredRetryScheduleController({ now: () => now });
      const runtime = createRuntime();
      const item = createItem(testCase.label);
      const originalItem = structuredClone(item);

      expect(controller.defer(runtime, OWNER_SESSION, item, testCase.error)).toBe('defer-project');
      expect(item).toEqual(originalItem);

      now += testCase.delay - 1;
      expect(controller.shouldSkip(runtime, OWNER_SESSION, item)).toBe(true);
      now += 1;
      expect(controller.shouldSkip(runtime, OWNER_SESSION, item)).toBe(false);
      expect(controller.size).toBe(0);
    }
  });

  it('allows exactly one manual check per item and never suppresses an unknown-outcome item', () => {
    const controller = new RetryQueueDeferredRetryScheduleController();
    const runtime = createRuntime(1, { _manualTrigger: true });
    const item = createItem('manual');

    controller.defer(runtime, OWNER_SESSION, item, createRetryDeferredError('manual wait'));
    expect(controller.shouldSkip(runtime, OWNER_SESSION, item)).toBe(false);
    controller.defer(runtime, OWNER_SESSION, item, createRetryDeferredError('manual re-defer'));
    expect(controller.shouldSkip(runtime, OWNER_SESSION, item)).toBe(true);

    controller.clear();
    controller.defer(createRuntime(), OWNER_SESSION, item, createRetryDeferredError('scheduled'));
    item.lastFailure = {
      errorType: 'TimeoutError',
      message: 'remote outcome unknown',
      recordedAt: 2_000,
      remoteOutcome: 'unknown',
    };
    expect(controller.shouldSkip(createRuntime(), OWNER_SESSION, item)).toBe(false);
    expect(controller.size).toBe(0);
  });

  it('invalidates schedules on owner, epoch, generation, operationId, or payload changes', () => {
    const controller = new RetryQueueDeferredRetryScheduleController();
    const runtime = createRuntime();
    const item = createItem('identity');
    const error = createRetryDeferredError('identity defer');

    const cases = [
      { session: { ownerUserId: 'owner-b', epoch: OWNER_SESSION.epoch }, runtime, candidate: item },
      { session: { ownerUserId: OWNER_SESSION.ownerUserId, epoch: OWNER_SESSION.epoch + 1 }, runtime, candidate: item },
      { session: OWNER_SESSION, runtime: createRuntime(2), candidate: item },
      { session: OWNER_SESSION, runtime, candidate: { ...item, operationId: 'operation-changed' } },
      { session: OWNER_SESSION, runtime, candidate: { ...item, data: { ...item.data, title: 'changed payload' } as RetryQueueItem['data'] } },
    ];

    for (const testCase of cases) {
      controller.clear();
      controller.defer(runtime, OWNER_SESSION, item, error);
      expect(controller.shouldSkip(testCase.runtime, testCase.session, testCase.candidate)).toBe(false);
      expect(controller.size).toBe(0);
    }
  });

  it('bounds the map, evicts the oldest item first, and expires on backwards or forwards clock jumps', () => {
    let now = 10_000;
    const controller = new RetryQueueDeferredRetryScheduleController({ now: () => now, maxEntries: 2 });
    const runtime = createRuntime();
    const error = createRetryDeferredError('bounded map');
    const first = createItem('first');
    const second = createItem('second');
    const third = createItem('third');

    controller.defer(runtime, OWNER_SESSION, first, error);
    controller.defer(runtime, OWNER_SESSION, second, error);
    controller.defer(runtime, OWNER_SESSION, third, error);

    expect(RETRY_QUEUE_MAX_DEFERRED_RETRY_ENTRIES).toBeGreaterThan(0);
    expect(controller.size).toBe(2);
    expect(controller.shouldSkip(runtime, OWNER_SESSION, first)).toBe(false);
    expect(controller.shouldSkip(runtime, OWNER_SESSION, second)).toBe(true);
    expect(controller.shouldSkip(runtime, OWNER_SESSION, third)).toBe(true);

    controller.clear();
    controller.defer(runtime, OWNER_SESSION, first, error);
    now = 9_999;
    expect(controller.shouldSkip(runtime, OWNER_SESSION, first)).toBe(false);
    expect(controller.size).toBe(0);

    now = 10_000;
    controller.defer(runtime, OWNER_SESSION, first, error);
    now += RETRY_QUEUE_GENERIC_DEFERRED_RETRY_DELAY_MS;
    expect(controller.shouldSkip(runtime, OWNER_SESSION, first)).toBe(false);
    expect(controller.size).toBe(0);
  });
});
