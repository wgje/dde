import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SYNC_CONFIG } from '../../../../config';
import { createBrowserNetworkSuspendedError } from '../../../../utils/browser-network-suspension';
import { createRetryDeferredError } from '../../../../utils/retry-deferred-error';
import { handleRetryQueueItemErrorWithDeps, type RetryQueueItemErrorHandlingDeps } from './retry-queue-runner-error.helpers';
import type { RetryQueueItem, RetryQueueLastFailure, RetryQueueSliceRuntime } from './retry-queue.types';
import {
  createRetryQueueServiceSpecHarness,
  type RetryQueueServiceSpecHarness,
} from './retry-queue-service.spec-fixture';
import { createTask, stableUUID } from './retry-queue-test-data.spec-helpers';

type MockFn = ReturnType<typeof vi.fn>;

function taskIdsFromCalls(mock: MockFn): string[] {
  return mock.mock.calls.map(call => (call[0] as { id: string }).id);
}

function createUnknownOutcomeLastFailure(recordedAt = 1_000): RetryQueueLastFailure {
  return {
    errorType: 'TimeoutError',
    message: 'push task outcome unknown',
    remoteOutcome: 'unknown',
    recordedAt,
  };
}

async function withHarness(run: (harness: RetryQueueServiceSpecHarness) => Promise<void>): Promise<void> {
  const harness = createRetryQueueServiceSpecHarness();
  try {
    await run(harness);
  } finally {
    await harness.teardown();
  }
}

function createErrorHelperDeps(): RetryQueueItemErrorHandlingDeps {
  return {
    handlePermanent: vi.fn(async () => 'continue' as const),
    isSettlementCurrent: vi.fn(() => true),
    deferServerPressure: vi.fn(async () => 'break' as const),
    deferDetachedRetry: vi.fn(() => 'defer-project' as const),
    classifyErrorType: vi.fn(() => 'UnknownError'),
    recordCircuitFailure: vi.fn(),
    logInfo: vi.fn(),
    logError: vi.fn(),
    checkCircuitBreaker: vi.fn(() => true),
    warn: vi.fn(),
  };
}

describe('RetryQueue detached deferred retry scheduling', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('parks only the deferred project and drains an unrelated project in the same slice', async () => {
    await withHarness(async harness => {
      const { service, handler } = harness;
      const a1 = createTask('deferred-starvation-a1');
      const a2 = createTask('deferred-starvation-a2');
      const b1 = createTask('deferred-starvation-b1');
      const a1OperationId = stableUUID('deferred-starvation-a1-operation');
      const preservedFailure: RetryQueueLastFailure = {
        errorType: 'PriorDeferredError',
        message: 'preserve exact prior failure evidence',
        recordedAt: 777,
      };
      service.add(
        'task', 'upsert', a1, 'project-a', 'test-user', undefined,
        'task_full_upsert', undefined, a1OperationId, preservedFailure,
      );
      service.add('task', 'upsert', a2, 'project-a', 'test-user', undefined, 'task_full_upsert');
      service.add('task', 'upsert', b1, 'project-b', 'test-user', undefined, 'task_full_upsert');
      harness.setOnline(true);
      const deferredError = Object.assign(
        createRetryDeferredError('Task stale payload reconciliation is inconclusive; retaining the original operation.'),
        { details: { reason: 'task-proof-inconclusive', diagnostics: { marker: 'preserve-raw-error' } } },
      );
      const pushTask = handler.pushTask as MockFn;
      pushTask.mockImplementation(async (task: { id: string }) => {
        if (task.id === a1.id) throw deferredError;
        if (task.id === b1.id) return true;
        throw new Error(`same-project item should not be called: ${task.id}`);
      });

      const result = await service.processQueueSlice({ maxItems: 10, maxDurationMs: 1_000 });

      expect(taskIdsFromCalls(pushTask)).toEqual([a1.id, b1.id]);
      expect(result.processed).toBe(2);
      expect(result.completed).toBe(false);
      expect(result.remoteSuccessCount).toBe(1);
      expect(service.getItems()).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ id: a1.id }),
          operationId: a1OperationId,
          retryCount: 0,
          lastFailure: preservedFailure,
        }),
        expect.objectContaining({
          data: expect.objectContaining({ id: a2.id }),
          retryCount: 0,
        }),
      ]);
    });
  });

  it('suppresses the deferred head on next 5s ticks and retries exactly when its bounded deadline matures', async () => {
    await withHarness(async harness => {
      vi.useFakeTimers();
      vi.setSystemTime(50_000);
      const { service, handler } = harness;
      const a1 = createTask('deadline-a1');
      const a2 = createTask('deadline-a2');
      const b1 = createTask('deadline-b1');
      const b2 = createTask('deadline-b2');
      service.add('task', 'upsert', a1, 'project-a', 'test-user', undefined, 'task_full_upsert');
      service.add('task', 'upsert', a2, 'project-a', 'test-user', undefined, 'task_full_upsert');
      service.add('task', 'upsert', b1, 'project-b', 'test-user', undefined, 'task_full_upsert');
      harness.setOnline(true);
      let a1Attempts = 0;
      const internals = service as unknown as { queueStateGeneration: number; queueViewGeneration: number };
      const queueStateGenerationBefore = internals.queueStateGeneration;
      const queueViewGenerationBefore = internals.queueViewGeneration;
      const pushTask = handler.pushTask as MockFn;
      pushTask.mockImplementation(async (task: { id: string }) => {
        if (task.id !== a1.id) return true;
        a1Attempts += 1;
        if (a1Attempts === 1) throw createRetryDeferredError('deferred until bounded deadline');
        return true;
      });

      await service.processQueueSlice({ maxItems: 10, maxDurationMs: 1_000 });
      expect(taskIdsFromCalls(pushTask)).toEqual([a1.id, b1.id]);
      expect(internals.queueStateGeneration).toBeGreaterThan(queueStateGenerationBefore);
      expect(internals.queueViewGeneration).toBe(queueViewGenerationBefore);

      service.add('task', 'upsert', b2, 'project-b2', 'test-user', undefined, 'task_full_upsert');
      vi.advanceTimersByTime(5_000);
      await service.processQueue();
      expect(taskIdsFromCalls(pushTask)).toEqual([a1.id, b1.id, b2.id]);
      expect(a1Attempts).toBe(1);

      vi.advanceTimersByTime(SYNC_CONFIG.POLLING_ACTIVE_INTERVAL - 5_000);
      await service.processQueue();
      expect(taskIdsFromCalls(pushTask)).toEqual([a1.id, b1.id, b2.id, a1.id, a2.id]);
      expect(a1Attempts).toBe(2);
      expect(service.getItems()).toEqual([]);
    });
  });

  it('checks a not-yet-due item once for a manual slice and re-arms its deadline without recursive replay', async () => {
    await withHarness(async harness => {
      vi.useFakeTimers();
      vi.setSystemTime(70_000);
      const { service, handler } = harness;
      const a1 = createTask('manual-a1');
      const a2 = createTask('manual-a2');
      const b1 = createTask('manual-b1');
      const b2 = createTask('manual-b2');
      service.add('task', 'upsert', a1, 'project-a', 'test-user', undefined, 'task_full_upsert');
      service.add('task', 'upsert', a2, 'project-a', 'test-user', undefined, 'task_full_upsert');
      service.add('task', 'upsert', b1, 'project-b', 'test-user', undefined, 'task_full_upsert');
      harness.setOnline(true);
      const pushTask = handler.pushTask as MockFn;
      pushTask.mockImplementation(async (task: { id: string }) => {
        if (task.id === a1.id) throw createRetryDeferredError('still waiting for reconciliation');
        if (task.id === b1.id || task.id === b2.id) return true;
        throw new Error(`same-project manual replay leaked: ${task.id}`);
      });

      await service.processQueueSlice({ maxItems: 10, maxDurationMs: 1_000 });
      expect(taskIdsFromCalls(pushTask)).toEqual([a1.id, b1.id]);
      service.add('task', 'upsert', b2, 'project-b2', 'test-user', undefined, 'task_full_upsert');
      const manual = await service.processQueue(undefined, true);

      expect(taskIdsFromCalls(pushTask)).toEqual([a1.id, b1.id, a1.id, b2.id]);
      expect(manual.processed).toBe(2);
      expect(manual.completed).toBe(false);
      vi.advanceTimersByTime(5_000);
      await service.processQueue();
      expect(taskIdsFromCalls(pushTask)).toEqual([a1.id, b1.id, a1.id, b2.id]);
      expect(service.getItems()).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ id: a1.id }), retryCount: 0 }),
        expect.objectContaining({ data: expect.objectContaining({ id: a2.id }), retryCount: 0 }),
      ]);
    });
  });

  it('always reconciles an unknown-outcome fence during manual processing before schedule suppression', async () => {
    await withHarness(async harness => {
      vi.useFakeTimers();
      vi.setSystemTime(90_000);
      const { service, handler } = harness;
      const task = createTask('manual-unknown');
      service.add('task', 'upsert', task, 'project-unknown', 'test-user', undefined, 'task_full_upsert');
      harness.setOnline(true);
      const pushTask = handler.pushTask as MockFn;
      pushTask.mockRejectedValueOnce(createRetryDeferredError('initial deferred scheduling'));

      await service.processQueueSlice({ maxItems: 10, maxDurationMs: 1_000 });
      expect(pushTask).toHaveBeenCalledTimes(1);
      service.getItems()[0]!.lastFailure = createUnknownOutcomeLastFailure();
      const reconcile = vi.fn().mockResolvedValue('unknown');
      handler.reconcileUnknownOutcome = reconcile;

      await service.processQueue(undefined, true);

      expect(reconcile).toHaveBeenCalledOnce();
      expect(reconcile).toHaveBeenCalledWith(
        expect.objectContaining({
          operationId: service.getItems()[0]!.operationId,
          lastFailure: expect.objectContaining({ remoteOutcome: 'unknown' }),
        }),
      );
      expect(pushTask).toHaveBeenCalledTimes(1);
      expect(service.getItems()).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ id: task.id }),
          retryCount: 0,
          lastFailure: expect.objectContaining({ remoteOutcome: 'unknown' }),
        }),
      ]);
    });
  });

  it('does not inherit an old deadline after operationId or payload fingerprint changes', async () => {
    await withHarness(async harness => {
      vi.useFakeTimers();
      vi.setSystemTime(110_000);
      const { service, handler } = harness;
      const task = createTask('changed-identity');
      service.add('task', 'upsert', task, 'project-identity', 'test-user', undefined, 'task_full_upsert');
      harness.setOnline(true);
      let attempts = 0;
      const pushTask = handler.pushTask as MockFn;
      pushTask.mockImplementation(async () => {
        attempts += 1;
        if (attempts <= 2) throw createRetryDeferredError(`deferred attempt ${attempts}`);
        return true;
      });

      await service.processQueueSlice({ maxItems: 10, maxDurationMs: 1_000 });
      expect(attempts).toBe(1);

      const item = service.getItems()[0]!;
      item.operationId = stableUUID('changed-identity-new-operation');
      item.data = { ...item.data, title: 'mutated payload identity' } as typeof item.data;

      vi.advanceTimersByTime(5_000);
      await service.processQueue();
      expect(attempts).toBe(2);

      vi.advanceTimersByTime(5_000);
      await service.processQueue();
      expect(attempts).toBe(2);

      vi.advanceTimersByTime(SYNC_CONFIG.POLLING_ACTIVE_INTERVAL - 5_000);
      await service.processQueue();
      expect(attempts).toBe(3);
      expect(service.getItems()).toEqual([]);
    });
  });

  it('drops an old owner schedule across a view-epoch reset without touching the new owner row', async () => {
    await withHarness(async harness => {
      vi.useFakeTimers();
      vi.setSystemTime(130_000);
      const { service, handler, authServiceMock } = harness;
      const oldTask = createTask('owner-switch-old');
      const newTask = createTask('owner-switch-new');
      const oldOperationId = stableUUID('owner-switch-old-operation');
      service.add(
        'task', 'upsert', oldTask, 'project-old', 'test-user', undefined,
        'task_full_upsert', undefined, oldOperationId,
      );
      harness.setOnline(true);
      const pushTask = handler.pushTask as MockFn;
      pushTask.mockImplementation(async (task: { id: string }) => {
        if (task.id === oldTask.id) throw createRetryDeferredError('old owner deferred');
        return true;
      });

      await service.processQueueSlice({ maxItems: 10, maxDurationMs: 1_000 });
      expect(pushTask).toHaveBeenCalledTimes(1);

      authServiceMock.currentUserId.mockReturnValue('owner-b');
      service.clearCurrentView();
      service.add(
        'task', 'upsert', newTask, 'project-new', 'owner-b', undefined,
        'task_full_upsert', undefined, oldOperationId,
      );
      vi.advanceTimersByTime(5_000);
      await service.processQueue();

      expect(taskIdsFromCalls(pushTask)).toEqual([oldTask.id, newTask.id]);
      expect(service.getItems()).toEqual([]);
    });
  });

  it('keeps real browser suspension as a whole-slice pause and does not invoke later items', async () => {
    await withHarness(async harness => {
      const { service, handler } = harness;
      const a1 = createTask('browser-pause-a1');
      const a2 = createTask('browser-pause-a2');
      const b1 = createTask('browser-pause-b1');
      service.add('task', 'upsert', a1, 'project-a', 'test-user', undefined, 'task_full_upsert');
      service.add('task', 'upsert', a2, 'project-b', 'test-user', undefined, 'task_full_upsert');
      service.add('task', 'upsert', b1, 'project-c', 'test-user', undefined, 'task_full_upsert');
      harness.setOnline(true);
      const pushTask = handler.pushTask as MockFn;
      pushTask.mockRejectedValueOnce(createBrowserNetworkSuspendedError());

      const result = await service.processQueueSlice({ maxItems: 10, maxDurationMs: 1_000 });

      expect(pushTask).toHaveBeenCalledOnce();
      expect(result.processed).toBe(1);
      expect(result.completed).toBe(false);
      expect(service.getItems()).toHaveLength(3);
    });
  });

  it('forwards the exact generic deferred error and gives real browser suspension precedence', async () => {
    const runtime = { stoppedByBudget: false, leaseHandle: null } as unknown as RetryQueueSliceRuntime;
    const item: RetryQueueItem = {
      id: 'queue-error-helper',
      type: 'task',
      operation: 'upsert',
      data: createTask('error-helper'),
      projectId: 'project-error-helper',
      retryCount: 0,
      createdAt: 1_000,
      sourceUserId: 'test-user',
      operationId: 'operation-error-helper',
      writeIntent: 'task_full_upsert',
    };
    const deferredError = Object.assign(createRetryDeferredError('raw deferred diagnostics'), {
      details: { reason: 'task-proof-inconclusive', diagnostics: { marker: 'raw' }, audit: { id: 'audit-1' } },
    });
    const deps = createErrorHelperDeps();

    await expect(handleRetryQueueItemErrorWithDeps(deps, runtime, item, deferredError))
      .resolves.toBe('defer-project');
    expect(deps.deferDetachedRetry).toHaveBeenCalledOnce();
    expect((deps.deferDetachedRetry as MockFn).mock.calls[0]![2]).toBe(deferredError);

    const browserPriorityError = Object.assign(createBrowserNetworkSuspendedError(), { isRetryDeferred: true });
    await expect(handleRetryQueueItemErrorWithDeps(deps, runtime, item, browserPriorityError))
      .resolves.toBe('deferred-browser-suspension');
    expect(deps.deferDetachedRetry).toHaveBeenCalledOnce();
  });
});
