import { FEATURE_FLAGS } from '../config/feature-flags.config';
import { configureOfflineSyncActionCaptureHooks, getOfflineSyncActionCaptureHooks } from './sync/offline-sync-action-capture-registry';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActionQueueLifecycleController } from './action-queue-lifecycle.controller';
import { ActionQueueSchedulerService, type ActionQueueSchedulerRuntime } from './action-queue-scheduler.service';
import { LoggerService } from './logger.service';
import { resetBrowserNetworkSuspensionTrackingForTests } from '../utils/browser-network-suspension';
import {
  ActionQueueProcessingController,
  type ActionQueueProcessingControllerDeps,
} from './action-queue-processing.controller';
import type { ActionQueueTransitionReason } from './action-queue-durable-removal.controller';
import type { ActionQueueProcessResult, QueueProcessor } from './action-queue-processing.types';
import { buildDeferredActionQueueRetry } from './action-queue-processor-result.helpers';
import { createSyncReplayReconciliationError } from '../utils/sync-replay-reconciliation-error';
import { buildAuthPendingRetryError, buildTaskSyncRetryError } from './action-queue-retry-errors';
import { createFailedActionSettlement } from './action-queue-owner-storage-failed-settlement.helpers';
import { classifyQueueRetryError, type QueueRetryError } from './action-queue-storage.service';
import { createMockAction } from './action-queue-storage.spec-helpers';
import type { ProjectPayload, QueuedAction, TaskPayload } from './action-queue.types';

type TraceSpy = ReturnType<typeof vi.fn>;

interface HarnessOptions {
  online?: boolean;
  queueFrozen?: boolean;
  processing?: boolean;
  writeGuardBlocked?: boolean;
  deferQueueProcessing?: boolean;
  recoveryBarrier?: boolean;
  leaseRequired?: boolean;
  leaseUnavailable?: boolean;
  leaseMemoryOnly?: boolean;
  stale?: boolean;
  persistenceFence?: boolean;
  transitionNull?: boolean;
  transitionReason?: 'missing-signal' | 'aborted' | 'stale-current' | 'missing-owner-strict-update'
    | 'identity-mismatch' | 'already-syncing' | 'state-not-transitionable' | 'persistence-failed';
  settleNull?: boolean;
  processorRejects?: boolean;
  withProcessor?: boolean;
}

function createHarness(options: HarnessOptions = {}): {
  controller: ActionQueueProcessingController;
  deps: ActionQueueProcessingControllerDeps;
  action: QueuedAction;
  processor: ReturnType<typeof vi.fn>;
  releaseLease: ReturnType<typeof vi.fn>;
} {
  const action = createMockAction();
  const pendingActions = signal<QueuedAction[]>([]);
  const isProcessing = signal(options.processing ?? false);
  const processor = vi.fn(async () => true);
  const transitionToSyncing = vi.fn(async (candidate: QueuedAction) => options.transitionNull ? null : candidate);
  const getLastQueueTransitionReason = vi.fn((): ActionQueueTransitionReason | null =>
    options.transitionNull ? (options.transitionReason ?? null) : null);
  const settleSuccessfulAction = vi.fn(async () => !options.settleNull);
  const issuedLeaseControllers: AbortController[] = [];
  const releaseLease = vi.fn(async () => {
    for (const controller of issuedLeaseControllers) controller.abort();
  });
  const processors = new Map<string, QueueProcessor>();
  if (options.withProcessor) {
    processors.set('task:update', processor);
  }

  const deps = {
    logger: {
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    },
    toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() },
    sentryLazyLoader: { addBreadcrumb: vi.fn() },
    storage: {
      isOnline: options.online ?? true,
      shouldDeferQueueProcessing: () => options.deferQueueProcessing ?? false,
      isRecoveryProcessingDeferred: () => options.recoveryBarrier ?? false,
      requestQueueProcessing: vi.fn(),
      handleRetryDurably: vi.fn(async () => 'retry'),
      moveToDeadLetter: vi.fn(),
      moveToDeadLetterDurably: vi.fn(async () => 'dead-letter'),
      pauseDependentActions: vi.fn(),
      scheduleRetry: vi.fn(),
      isAutomaticRetryProcessing: false,
    },
    syncWriterLeaseGate: {
      isRequired: () => options.leaseRequired ?? true,
      acquire: vi.fn(async () => {
        if (options.leaseUnavailable) return null;
        const validityController = new AbortController();
        issuedLeaseControllers.push(validityController);
        return {
          tabId: 'test-lease-tab',
          lockName: 'test-lease-lock',
          mode: options.leaseMemoryOnly ? 'memory-only' : 'idb-lease',
          signal: validityController.signal,
          release: releaseLease,
        };
      }),
    },
    writeGuard: options.writeGuardBlocked
      ? { assertWritable: vi.fn(() => false) }
      : null,
    queueViewState: {
      currentQueueViewGeneration: 1,
      isStaleProcess: () => options.stale ?? false,
      getStaleProcessPolicy: vi.fn(() => 'settle-owner'),
    },
    lifecycle: new ActionQueueLifecycleController(),
    pendingActions,
    isProcessing,
    processors,
    isProcessorRegistrationReady: () => true,
    isQueueFrozen: () => options.queueFrozen ?? false,
    getCurrentOwnerUserId: () => 'test-user',
    createPersistenceFence: () => () => options.persistenceFence ?? true,
    createOwnerViewFence: () => () => !options.stale,
    transitionToSyncing,
    getLastQueueTransitionReason,
    settleSuccessfulAction,
  } as unknown as ActionQueueProcessingControllerDeps;

  return {
    controller: new ActionQueueProcessingController(deps),
    deps,
    action,
    processor,
    releaseLease,
  };
}

describe('pending RetryQueue supersession', () => {
  it('can drain an independent task while preserving the held action and dependent work', async () => {
    const { controller, deps, processor, action } = createHarness({ withProcessor: true });
    const taskPayload = (taskId: string) => ({
      ...(action.payload as TaskPayload),
      task: { ...(action.payload as TaskPayload).task, id: taskId },
      projectId: 'project-a',
      sourceUserId: 'test-user',
      writeIntent: 'task_structure_update' as const,
    });
    const held = createMockAction({ id: 'held', entityId: 'task-a', payload: taskPayload('task-a') });
    held.retryQueueSupersessions = [{
      token: 'reservation', ownerUserId: 'test-user', entityType: 'task',
      entityId: held.entityId, actionId: held.id, actionOperationId: held.operationId,
      retryItems: [{ id: 'retry', operationId: 'operation' }],
    }];
    const dependent = createMockAction({ id: 'dependent', entityId: 'task-a', payload: taskPayload('task-a') });
    const project: ProjectPayload['project'] = {
      id: 'project-a', name: 'Project A', description: '',
      createdDate: '2026-12-25T00:00:00.000Z', tasks: [], connections: [],
    };
    const metadata = createMockAction({
      id: 'metadata', entityId: 'project-a', entityType: 'project',
      payload: { project, sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [], taskDeleteIds: [], connectionUpsertIds: [], connectionDeleteIds: [], taskWriteIntents: {},
        },
      },
    });
    const independent = createMockAction({ id: 'independent', entityId: 'task-b', payload: taskPayload('task-b') });
    const settle = vi.fn(async (current: QueuedAction) => current.id === held.id ? null : current);
    deps.settleRetrySupersession = settle;
    deps.pendingActions.set([held, dependent, metadata, independent]);

    await controller.processQueue();
    expect(processedIds(processor)).toEqual([independent.id]);
    expect(settle.mock.calls.map(([current]) => current.id)).toEqual([held.id, independent.id]);
    expect(deps.pendingActions()).toContainEqual(held);

    deps.pendingActions.set([held, { ...metadata, payload: { project } }, independent]);
    processor.mockClear();
    await controller.processQueue();
    expect(processor).not.toHaveBeenCalled();
  });
});

function processedIds(processor: ReturnType<typeof vi.fn>): string[] {
  return processor.mock.calls.map(([candidate]) => (candidate as QueuedAction).id);
}

function traceCalls(traceSpy: TraceSpy): Array<{ event: string; data?: unknown }> {
  return traceSpy.mock.calls.map(call => ({
    event: String(call[0]),
    data: call[1],
  }));
}

function installTraceSpy(): TraceSpy {
  const traceSpy = vi.fn();
  Object.defineProperty(window, '__NANOFLOW_PUSH_STARTUP_TRACE__', {
    value: traceSpy,
    configurable: true,
  });
  return traceSpy;
}

function clearTraceSpy(): void {
  delete (window as Window & { __NANOFLOW_PUSH_STARTUP_TRACE__?: unknown })
    .__NANOFLOW_PUSH_STARTUP_TRACE__;
}

type ManualDeferredAction = QueuedAction & {
  syncReplayReconciliationRetry: {
    version: 1;
    ownerUserId: string;
    operationId: string;
    nextAutomaticAttemptAt: number;
  };
};

const MANUAL_RECONCILIATION_RETRY: QueueRetryError = {
  code: 'SYNC_REPLAY_RECONCILIATION_PENDING',
  message: 'Sync receipt identity requires reconciliation; local operation retained',
  details: {
    reason: 'sync-replay-reconciliation-pending',
    deferred: true,
    retryable: true,
  },
};

function createFutureDeferredActions(
  count: number,
  ownerUserId = 'test-user',
  startIndex = 0,
): ManualDeferredAction[] {
  const nextAutomaticAttemptAt = Date.now() + 600_000;
  return Array.from({ length: count }, (_, offset) => {
    const index = startIndex + offset;
    const action = createMockAction({
      entityId: `task-${index + 1}`,
      payload: {
        task: { id: `task-${index + 1}`, title: `Task ${index + 1}` } as any,
        projectId: 'proj-1',
      },
    });
    return Object.assign(action, {
      retryCount: 0,
      errorType: 'deferred' as const,
      syncState: 'retry_scheduled' as const,
      lastError: 'SYNC_REPLAY_RECONCILIATION_PENDING | Sync receipt identity requires reconciliation; local operation retained',
      syncReplayReconciliationRetry: {
        version: 1 as const,
        ownerUserId,
        operationId: action.operationId,
        nextAutomaticAttemptAt,
      },
    });
  });
}

function persistManualDeferredRows(
  deps: ActionQueueProcessingControllerDeps,
  ownerUserId = 'test-user',
): void {
  vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async candidate => {
    deps.pendingActions.update(queue => queue.map(item => item.id === candidate.id
      && item.operationId === candidate.operationId
      ? Object.assign({ ...item }, {
        retryCount: 0,
        errorType: 'deferred',
        syncState: 'retry_scheduled',
        lastError: 'SYNC_REPLAY_RECONCILIATION_PENDING | Sync receipt identity requires reconciliation; local operation retained',
        syncReplayReconciliationRetry: {
          version: 1,
          ownerUserId,
          operationId: item.operationId,
          nextAutomaticAttemptAt: Date.now() + 600_000,
        },
      })
      : item));
    return 'retry';
  });
}

async function startManualContinuationSlice(actionCount = 10, ownerUserId = 'test-user') {
  const harness = createHarness({ withProcessor: true });
  const actions = createFutureDeferredActions(actionCount, ownerUserId);
  const attemptedIds: string[] = [];
  harness.deps.pendingActions.set(actions);
  harness.processor.mockImplementation(async candidate => {
    attemptedIds.push((candidate as QueuedAction).id);
    return buildDeferredActionQueueRetry(MANUAL_RECONCILIATION_RETRY);
  });
  persistManualDeferredRows(harness.deps, ownerUserId);
  (harness.deps.storage as unknown as { isAutomaticRetryProcessing: boolean })
    .isAutomaticRetryProcessing = true;
  const first = await harness.controller.processQueue({ trigger: 'manual' });
  return { ...harness, actions, attemptedIds, first };
}

describe('ActionQueueProcessingController trace boundary', () => {
  let traceSpy: TraceSpy;

  beforeEach(() => {
    traceSpy = installTraceSpy();
  });

  afterEach(() => {
    clearTraceSpy();
  });

  it.each([
    ['already-processing', { processing: true }],
    ['offline', { online: false }],
    ['queue-frozen', { queueFrozen: true }],
    ['write-guard-blocked', { writeGuardBlocked: true }],
    ['defer-queue-processing', { deferQueueProcessing: true }],
    ['recovery-barrier', { recoveryBarrier: true }],
    ['lease-retry-later', { leaseRequired: true, leaseUnavailable: true }],
    ['lease-unavailable', { leaseRequired: false, leaseUnavailable: true }],
  ] as const)('records processing_early_return for %s', async (reason, options) => {
    const { controller } = createHarness(options);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 0, movedToDeadLetter: 0 });
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_invoked',
      data: undefined,
    });
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_early_return',
      data: { reason },
    });
  });

  it('re-checks the recovery barrier after lease acquisition and releases the lease without consuming', async () => {
    const harness = createHarness({ withProcessor: true });
    harness.deps.pendingActions.set([harness.action]);
    const deferred = vi.spyOn(harness.deps.storage, 'isRecoveryProcessingDeferred')
      .mockReturnValueOnce(false)
      .mockReturnValue(true);

    const result = await harness.controller.processQueue();

    expect(result).toMatchObject({
      processed: 0, failed: 0, movedToDeadLetter: 0, earlyReturnReason: 'recovery-barrier',
    });
    expect(harness.releaseLease).toHaveBeenCalledOnce();
    expect(harness.processor).not.toHaveBeenCalled();
    expect(harness.deps.pendingActions()).toEqual([harness.action]);
    expect(deferred).toHaveBeenCalledTimes(2);
  });

  it('records processing_begun, processor reach and final success counts', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    deps.pendingActions.set([action]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 1, failed: 0, movedToDeadLetter: 0 });
    expect(processor).toHaveBeenCalledTimes(1);
    expect(deps.settleSuccessfulAction).toHaveBeenCalledTimes(1);
    expect(traceCalls(traceSpy).map(entry => entry.event)).toEqual([
      'action_queue.processing_invoked',
      'action_queue.processing_begun',
      'action_queue.processing_processor_invoked',
      'action_queue.processing_processor_resolved',
      'action_queue.processing_processor_finished',
    ]);
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_processor_resolved',
      data: expect.objectContaining({ outcome: 'success', processorKey: 'task:update' }),
    });
  });

  it('records missing processor once without invoking a processor', async () => {
    const { controller, deps, action, processor } = createHarness();
    deps.pendingActions.set([action]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 1, movedToDeadLetter: 0 });
    expect(processor).not.toHaveBeenCalled();
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_missing_processor',
      data: { processorKey: 'task:update' },
    });
  });

  it('awaits missing-processor quarantine acknowledgement before counting the action as moved', async () => {
    const { controller, deps, action } = createHarness();
    action.timestamp = 0; deps.pendingActions.set([action]);
    let acknowledge!: (result: string) => void;
    const durableMove = vi.fn(() => new Promise<string>(resolve => { acknowledge = resolve; }));
    Object.assign(deps.storage, { moveToDeadLetterDurably: durableMove });
    const pending = controller.processQueue();
    await vi.waitFor(() => expect(durableMove).toHaveBeenCalledOnce());
    expect(deps.storage.moveToDeadLetter).not.toHaveBeenCalled();
    acknowledge('persistence-failed');
    expect(await pending).toMatchObject({ processed: 0, failed: 1, movedToDeadLetter: 0 });
    expect(deps.pendingActions()).toEqual([action]);
  });
  it('stops the queue when missing-processor recovery cannot commit', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    const unknown = { ...action, id: crypto.randomUUID(), entityType: 'unknown' as never, timestamp: 0 };
    deps.pendingActions.set([unknown, action]);
    Object.assign(deps.storage, { moveToDeadLetterDurably: vi.fn(async () => 'persistence-failed') });
    expect(await controller.processQueue()).toMatchObject({ processed: 0, failed: 1, movedToDeadLetter: 0 });
    expect(processor).not.toHaveBeenCalled();
  });
  it('does not claim a timed-out action moved if the recovery writer throws', async () => {
    const { controller, deps, action } = createHarness(); action.timestamp = 0; deps.pendingActions.set([action]);
    Object.assign(deps.storage, { moveToDeadLetterDurably: vi.fn(async () => { throw new Error('IDB unavailable'); }) });
    expect(await controller.processQueue()).toMatchObject({ processed: 0, failed: 1, movedToDeadLetter: 0 });
    expect(deps.pendingActions()).toEqual([action]);
  });
  it('does not quarantine recovered old actions while processor registration is incomplete', async () => {
    const { controller, deps, action } = createHarness(); action.timestamp = 0; deps.pendingActions.set([action]);
    deps.isProcessorRegistrationReady = () => false;
    expect(await controller.processQueue()).toMatchObject({ processed: 0, failed: 1, movedToDeadLetter: 0 });
    expect(deps.storage.moveToDeadLetterDurably).not.toHaveBeenCalled(); expect(deps.storage.moveToDeadLetter).not.toHaveBeenCalled();
  });
  it('keeps incomplete handoff evidence when the missing-processor path has only memory lease authority', async () => {
    const { controller, deps, action } = createHarness({ leaseRequired: false, leaseMemoryOnly: true });
    action.timestamp = 0; action.localHandoff = { kind: 'resolved-project-conflict', state: 'reserved', ownerUserId: 'test-user',
      projectId: 'project-1', actionId: action.id, operationId: action.operationId, payloadDigest: 'preserve', conflictFingerprint: 'preserve' };
    deps.pendingActions.set([action]);
    expect(await controller.processQueue()).toMatchObject({ processed: 0, failed: 1, movedToDeadLetter: 0 });
    expect(deps.storage.moveToDeadLetterDurably).not.toHaveBeenCalled();
  });
  it('counts a missing-processor action only after exact durable quarantine succeeds', async () => {
    const { controller, deps, action } = createHarness(); action.timestamp = 0; deps.pendingActions.set([action]);
    const durableMove = vi.fn(async () => 'dead-letter'); Object.assign(deps.storage, { moveToDeadLetterDurably: durableMove });
    expect(await controller.processQueue()).toMatchObject({ processed: 0, failed: 1, movedToDeadLetter: 1 });
    expect(durableMove).toHaveBeenCalledWith(action, expect.stringContaining('无处理器'), expect.any(Function));
    expect(deps.storage.moveToDeadLetter).not.toHaveBeenCalled();
  });
  it('records transition null before processor invocation', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true, transitionNull: true });
    deps.pendingActions.set([action]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 0, movedToDeadLetter: 0 });
    expect(processor).not.toHaveBeenCalled();
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_transition_null',
      data: expect.objectContaining({ entityType: 'task', actionType: 'update' }),
    });
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_transition_null',
      data: expect.objectContaining({ transitionReason: null }),
    });
  });

  it.each<ActionQueueTransitionReason>([
    'missing-signal',
    'aborted',
    'stale-current',
    'missing-owner-strict-update',
    'identity-mismatch',
    'already-syncing',
    'state-not-transitionable',
    'persistence-failed',
  ])('forwards bounded transition reason %s into transition null trace data', async reason => {
    const { controller, deps, action, processor } = createHarness({
      withProcessor: true,
      transitionNull: true,
      transitionReason: reason,
    });
    deps.pendingActions.set([action]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 0, movedToDeadLetter: 0 });
    expect(processor).not.toHaveBeenCalled();
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_transition_null',
      data: expect.objectContaining({ transitionReason: reason }),
    });
  });

  it('records stale processor fence before processor invocation', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true, persistenceFence: false });
    deps.pendingActions.set([action]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 0, movedToDeadLetter: 0 });
    expect(processor).not.toHaveBeenCalled();
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_fence_stale',
      data: expect.objectContaining({ entityType: 'task', actionType: 'update' }),
    });
  });

  it('aligns in-memory retry timing with persisted transient reconciliation backoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const { controller, deps, action, processor } = createHarness({ withProcessor: true });
      Object.assign(action, {
        errorType: 'deferred' as const,
        syncState: 'retry_scheduled' as const,
        syncReplayReconciliationRetry: { version: 1, ownerUserId: 'test-user',
          operationId: action.operationId, nextAutomaticAttemptAt: 11_000, transientProofRetryCount: 2 },
      });
      deps.pendingActions.set([action]);
      const error = createSyncReplayReconciliationError(action.operationId, {
        reason: 'remote_outcome_unknown',
        diagnostics: { version: 1, phase: 'tombstone', reason: 'proof-read-failed' },
      });
      processor.mockResolvedValue(buildDeferredActionQueueRetry(error));
      vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async candidate => {
        deps.pendingActions.update(queue => queue.map(item => item.id === candidate.id ? {
          ...item,
          errorType: 'deferred' as const,
          syncState: 'retry_scheduled' as const,
          syncReplayReconciliationRetry: { version: 1, ownerUserId: 'test-user',
            operationId: item.operationId, nextAutomaticAttemptAt: 14_000, transientProofRetryCount: 3 },
        } : item));
        return 'retry';
      });

      const result = await controller.processQueue({ trigger: 'manual' });

      expect(result.failed).toBe(1);
      expect(deps.storage.scheduleRetry).toHaveBeenCalledWith(4_000, 'retry-timer');
    } finally {
      vi.useRealTimers();
    }
  });

  it('records processor rejection and final failure count', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    processor.mockRejectedValue(new Error('sync failed'));
    deps.pendingActions.set([action]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 1, movedToDeadLetter: 0 });
    expect(processor).toHaveBeenCalledTimes(1);
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_processor_rejected',
      data: expect.objectContaining({ processorKey: 'task:update' }),
    });
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_processor_finished',
      data: expect.objectContaining({ processorKey: 'task:update' }),
    });
  });

  it('processes a dependent update after the same-pass create settles and leaves pending', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    const createAction = createMockAction({ type: 'create', entityId: action.entityId });
    const createProcessor = vi.fn(async () => true);
    deps.processors.set('task:create', createProcessor);
    deps.pendingActions.set([createAction, action]);
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async (candidate: QueuedAction) => {
      deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
      return true;
    });

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 2, failed: 0, movedToDeadLetter: 0, remaining: 0 });
    expect(createProcessor).toHaveBeenCalledTimes(1);
    expect(processor).toHaveBeenCalledTimes(1);
    expect(result.blocked).toBeUndefined();
  });

  it('defers a nested rerun to one bounded continuation instead of recursively processing the new action', async () => {
    const { controller, deps, action, processor, releaseLease } = createHarness({ withProcessor: true });
    const followupAction = createMockAction({ entityId: 'task-2' });
    deps.pendingActions.set([action]);
    let nestedRerun: ActionQueueProcessResult | null = null;

    processor.mockImplementation(async (candidate: QueuedAction) => {
      deps.lifecycle.markActionSyncedRemotely(candidate.id);
      if (!nestedRerun) {
        deps.pendingActions.update(queue => [...queue, followupAction]);
        nestedRerun = await controller.processQueue();
      }
      return true;
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async (candidate: QueuedAction) => {
      deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
      return true;
    });

    const result = await controller.processQueue();

    expect(nestedRerun).toMatchObject({ earlyReturnReason: 'already-processing' });
    expect(processor).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      processed: 1,
      failed: 0,
      movedToDeadLetter: 0,
      remaining: 1,
      remoteSuccessCount: 1,
      continuationScheduled: true,
    });
    expect(deps.pendingActions()).toEqual([followupAction]);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(deps.storage.requestQueueProcessing).toHaveBeenCalledWith('action-queue-rerun');
    expect(deps.storage.scheduleRetry).not.toHaveBeenCalled();
  });

  it('does not count a remote success as settled when local settlement is rejected', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true, settleNull: true });
    deps.pendingActions.set([action]);
    processor.mockImplementation(async (candidate: QueuedAction) => {
      deps.lifecycle.markActionSyncedRemotely(candidate.id);
      return true;
    });

    const result = await controller.processQueue();

    expect(result).toMatchObject({
      processed: 0,
      failed: 0,
      movedToDeadLetter: 0,
      remaining: 1,
      remoteSuccessCount: 1,
      settledRemoteSuccessCount: 0,
    });
    expect(result.blocked?.actions).toEqual([
      expect.objectContaining({ actionId: action.id, reason: 'settle-failed' }),
    ]);
  });

  it('keeps a settled remote success when another no-write action fails local settlement', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    const noWriteAction = createMockAction({ entityId: 'task-2' });
    deps.pendingActions.set([action, noWriteAction]);
    processor.mockImplementation(async (candidate: QueuedAction) => {
      if (candidate.id === action.id) deps.lifecycle.markActionSyncedRemotely(candidate.id);
      return true;
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async (candidate: QueuedAction) => {
      if (candidate.id !== action.id) return false;
      deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
      return true;
    });

    const result = await controller.processQueue();

    expect(result).toMatchObject({
      remoteSuccessCount: 1,
      settledRemoteSuccessCount: 1,
      remaining: 1,
    });
    expect(result.blocked?.actions).toEqual([
      expect.objectContaining({ actionId: noWriteAction.id, reason: 'settle-failed' }),
    ]);
  });

  it('reports projects for remotely confirmed and locally settled tasks only', async () => {
    const { controller, deps, processor } = createHarness({ withProcessor: true });
    const taskAction = (projectId: string) => {
      const a = createMockAction({ id: crypto.randomUUID(), entityId: crypto.randomUUID() });
      return { ...a, payload: { ...a.payload, projectId } } as QueuedAction;
    };
    const settled = [taskAction('project-a'), taskAction('project-a')];
    const noRemoteWrite = taskAction('project-c');
    deps.pendingActions.set([...settled, noRemoteWrite]);
    vi.spyOn(deps, 'createPersistenceFence').mockImplementation((_owner, _generation, signal) =>
      () => !!signal && !signal.aborted);
    processor.mockImplementation(async (action: QueuedAction) => {
      if (action.id !== noRemoteWrite.id) {
        deps.lifecycle.markActionSyncedRemotely(action.id);
      }
      return true;
    });
    const notify = vi.fn();
    deps.lifecycle.setCallbacks(vi.fn(), vi.fn(), notify);

    await controller.processQueue();

    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      settledTaskProjects: { ownerUserId: deps.getCurrentOwnerUserId(), projectIds: ['project-a'] },
    }));
  });

  it('does not notify an owner view retired during lease release', async () => {
    const { controller, deps, action, processor, releaseLease } = createHarness({ withProcessor: true });
    let ownerViewCurrent = true;
    vi.spyOn(deps, 'createOwnerViewFence').mockImplementation(() => () => ownerViewCurrent);
    releaseLease.mockImplementationOnce(async () => { ownerViewCurrent = false; });
    deps.pendingActions.set([action]);
    processor.mockImplementation(async (candidate: QueuedAction) => {
      deps.lifecycle.markActionSyncedRemotely(candidate.id);
      return true;
    });
    const notify = vi.fn();
    deps.lifecycle.setCallbacks(vi.fn(), vi.fn(), notify);

    await expect(controller.processQueue()).resolves.toMatchObject({ settledRemoteSuccessCount: 1 });
    expect(notify).not.toHaveBeenCalled();
  });

  it('replays an unsettled action in the scheduled continuation instead of recursively', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    deps.pendingActions.set([action]);
    let settleAttempts = 0;
    let nestedRerunRequested = false;

    processor.mockImplementation(async (candidate: QueuedAction) => {
      deps.lifecycle.markActionSyncedRemotely(candidate.id);
      if (!nestedRerunRequested) {
        nestedRerunRequested = true;
        const rerun = await controller.processQueue();
        expect(rerun.earlyReturnReason).toBe('already-processing');
      }
      return true;
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async (candidate: QueuedAction) => {
      settleAttempts++;
      if (settleAttempts === 1) return false;
      deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
      return true;
    });

    const firstPass = await controller.processQueue();

    expect(processor).toHaveBeenCalledTimes(1);
    expect(firstPass).toMatchObject({
      processed: 0,
      failed: 0,
      movedToDeadLetter: 0,
      remaining: 1,
      remoteSuccessCount: 1,
      settledRemoteSuccessCount: 0,
      continuationScheduled: true,
    });
    expect(firstPass.blocked?.actions).toEqual([
      expect.objectContaining({ actionId: action.id, reason: 'settle-failed' }),
    ]);

    const continuation = await controller.processQueue();

    expect(processor).toHaveBeenCalledTimes(2);
    expect(continuation).toMatchObject({
      processed: 1,
      failed: 0,
      movedToDeadLetter: 0,
      remaining: 0,
      remoteSuccessCount: 1,
      settledRemoteSuccessCount: 1,
    });
    expect(continuation.remoteSuccessActionIds).toEqual([action.id]);
    expect(continuation.settledRemoteSuccessActionIds).toEqual([action.id]);
    expect(continuation.blocked).toBeUndefined();
  });

  it('does not count processed when successful settlement is rejected', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true, settleNull: true });
    deps.pendingActions.set([action]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 0, movedToDeadLetter: 0 });
    expect(result.blocked?.actions).toEqual([
      expect.objectContaining({ actionId: action.id, reason: 'settle-failed', detail: 'local-settlement-not-confirmed' }),
    ]);
    expect(processor).toHaveBeenCalledTimes(1);
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_settle_null',
      data: expect.objectContaining({ entityType: 'task', actionType: 'update' }),
    });
  });

  it('records skipped action for a held queue item', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    deps.pendingActions.set([{ ...action, syncState: 'held' }]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 0, movedToDeadLetter: 0 });
    expect(result.blocked?.actions).toEqual([
      expect.objectContaining({ actionId: action.id, reason: 'held', detail: 'sync-state-held' }),
    ]);
    expect(processor).not.toHaveBeenCalled();
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_action_skipped',
      data: expect.objectContaining({ entityType: 'task', actionType: 'update' }),
    });
  });

  it('records stale stop before processing a queue item', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true, stale: true });
    deps.pendingActions.set([action]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 0, movedToDeadLetter: 0 });
    expect(processor).not.toHaveBeenCalled();
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_stale_stop',
      data: expect.objectContaining({ entityType: 'task', actionType: 'update' }),
    });
  });

  it('records local handoff stop when lease is memory-only', async () => {
    const { controller, deps, action, processor } = createHarness({
      withProcessor: true,
      leaseRequired: false,
      leaseMemoryOnly: true,
    });
    deps.pendingActions.set([{
      ...action,
      localHandoff: {
        kind: 'resolved-project-conflict',
        state: 'reserved',
        ownerUserId: 'owner-1',
        projectId: 'project-1',
        actionId: action.id,
        operationId: action.operationId,
        payloadDigest: 'payload-digest-1',
        conflictFingerprint: 'conflict-1',
      },
    }]);

    const result = await controller.processQueue();

    expect(result).toMatchObject({ processed: 0, failed: 0, movedToDeadLetter: 0 });
    expect(result.blocked?.actions).toEqual([
      expect.objectContaining({ actionId: action.id, reason: 'local-handoff-waiting' }),
    ]);
    expect(processor).not.toHaveBeenCalled();
    expect(traceCalls(traceSpy)).toContainEqual({
      event: 'action_queue.processing_local_handoff',
      data: expect.objectContaining({ entityType: 'task', actionType: 'update' }),
    });
  });

  it('releases the writer lease and processing state when persistence-fence setup throws', async () => {
    const { controller, deps, action, processor, releaseLease } = createHarness({ withProcessor: true });
    const onStart = vi.fn();
    const onEnd = vi.fn();
    deps.pendingActions.set([action]);
    deps.lifecycle.setCallbacks(onStart, onEnd);
    vi.spyOn(deps, 'createPersistenceFence').mockImplementationOnce(() => {
      throw new Error('persistence fence setup failed');
    });

    await expect(controller.processQueue()).rejects.toThrow('persistence fence setup failed');

    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(deps.isProcessing()).toBe(false);
    expect(processor).not.toHaveBeenCalled();
    expect(deps.pendingActions()).toEqual([action]);
    expect(onStart).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('stops starting actions after the default item budget and preserves remaining evidence', async () => {
    const { controller, deps, processor, releaseLease } = createHarness({ withProcessor: true });
    const actions = Array.from({ length: 10 }, (_, index) =>
      createMockAction({ entityId: `task-${index + 1}` }));
    actions[8].retryCount = 4;
    actions[8].syncState = 'retry_scheduled';
    const originalEvidence = actions.slice(8).map(action => ({
      id: action.id,
      payload: JSON.stringify(action.payload),
      retryCount: action.retryCount,
      syncState: action.syncState,
    }));
    deps.pendingActions.set(actions);
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async candidate => {
      deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
      return true;
    });

    const result = await controller.processQueue();

    expect(processor).toHaveBeenCalledTimes(8);
    expect(result).toMatchObject({
      processed: 8,
      failed: 0,
      movedToDeadLetter: 0,
      remaining: 2,
      passStopReason: 'item-budget',
      continuationScheduled: true,
    });
    expect(deps.pendingActions().map(action => ({
      id: action.id,
      payload: JSON.stringify(action.payload),
      retryCount: action.retryCount,
      syncState: action.syncState,
    }))).toEqual(originalEvidence);
    expect(result.blocked?.actions).toEqual([
      expect.objectContaining({ actionId: actions[8].id, reason: 'pass-budget', detail: 'item-budget' }),
    ]);
    expect(deps.storage.scheduleRetry).toHaveBeenCalledWith(0, 'retry-timer');
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deps.storage.scheduleRetry).mock.invocationCallOrder[0]);
  });

  it('finishes the in-flight processor before honoring the default time budget', async () => {
    vi.useFakeTimers();
    try {
      const startedAt = new Date('2026-01-01T00:00:00.000Z');
      vi.setSystemTime(startedAt);
      const { controller, deps, processor, releaseLease } = createHarness({ withProcessor: true });
      const first = createMockAction({ entityId: 'task-1' });
      const second = createMockAction({ entityId: 'task-2' });
      deps.pendingActions.set([first, second]);
      vi.mocked(deps.settleSuccessfulAction).mockImplementation(async candidate => {
        deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
        return true;
      });
      let markStarted!: () => void;
      const processorStarted = new Promise<void>(resolve => { markStarted = resolve; });
      let releaseProcessor!: () => void;
      const processorGate = new Promise<void>(resolve => { releaseProcessor = resolve; });
      processor.mockImplementation(async candidate => {
        if (candidate.id === first.id) {
          vi.setSystemTime(startedAt.getTime() + 16_000);
          markStarted();
          await processorGate;
        }
        return true;
      });

      const processing = controller.processQueue();
      await processorStarted;
      expect(releaseLease).not.toHaveBeenCalled();
      expect(deps.isProcessing()).toBe(true);

      releaseProcessor();
      const result = await processing;

      expect(processor).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        processed: 1,
        failed: 0,
        movedToDeadLetter: 0,
        remaining: 1,
        passStopReason: 'time-budget',
        continuationScheduled: true,
      });
      expect(deps.pendingActions()).toEqual([second]);
      expect(releaseLease).toHaveBeenCalledTimes(1);
      expect(releaseLease.mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(deps.storage.scheduleRetry).mock.invocationCallOrder[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('advances a budgeted continuation to unattempted rows without replaying retained failures', async () => {
    const { controller, deps, processor } = createHarness({ withProcessor: true });
    const actions = Array.from({ length: 10 }, (_, index) =>
      createMockAction({ entityId: `task-${index + 1}` }));
    const retained = actions.slice(0, 8);
    const unattempted = actions.slice(8);
    for (const [index, action] of retained.entries()) action.retryCount = index;
    const retainedEvidence = retained.map(action => ({
      id: action.id,
      payload: JSON.stringify(action.payload),
      retryCount: action.retryCount,
    }));
    deps.pendingActions.set(actions);
    processor.mockImplementation(async candidate => unattempted.some(action => action.id === candidate.id));
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async candidate => {
      deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
      return true;
    });

    const firstPass = await controller.processQueue();

    expect(firstPass).toMatchObject({
      processed: 0,
      failed: 8,
      movedToDeadLetter: 0,
      remaining: 10,
      passStopReason: 'item-budget',
      continuationScheduled: true,
    });

    const continuation = await controller.processQueue();

    expect(continuation).toMatchObject({
      processed: 2,
      failed: 0,
      movedToDeadLetter: 0,
      remaining: 8,
    });
    expect(continuation.passStopReason).toBeUndefined();
    expect(processor).toHaveBeenCalledTimes(10);
    expect(deps.pendingActions().map(action => ({
      id: action.id,
      payload: JSON.stringify(action.payload),
      retryCount: action.retryCount,
    }))).toEqual(retainedEvidence);
    expect(deps.storage.scheduleRetry).toHaveBeenCalledTimes(1);
  });


  it('durably defers the first of 38 rows and drains later independent rows without running its dependent update', async () => {
    const { controller, deps, processor } = createHarness({ withProcessor: true });
    const createPayload = {
      task: { id: 'task-create', title: 'Create' } as any,
      projectId: 'proj-1',
    };
    const createAction = createMockAction({
      type: 'create',
      entityId: 'task-create',
      payload: createPayload,
    });
    const independentActions = Array.from({ length: 36 }, (_, index) => {
      const taskId = `task-${index + 2}`;
      return createMockAction({
        entityId: taskId,
        payload: { task: { id: taskId, title: `Independent ${index + 1}` } as any, projectId: 'proj-1' },
      });
    });
    const dependentAction = createMockAction({
      type: 'update',
      entityId: 'task-create',
      payload: createPayload,
    });
    const actions = [createAction, ...independentActions, dependentAction];
    expect(actions).toHaveLength(38);
    const createProcessor = vi.fn(async () => buildDeferredActionQueueRetry(
      buildTaskSyncRetryError('task:create', 'task-create', 'proj-1'),
    ));
    const handled: Array<{ actionId: string; error: QueueRetryError }> = [];
    const onSettled = vi.fn();
    deps.processors.set('task:create', createProcessor);
    deps.pendingActions.set(actions);
    deps.lifecycle.setCallbacks(vi.fn(), vi.fn(), onSettled);
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async (candidate, error) => {
      handled.push({ actionId: candidate.id, error: error as QueueRetryError });
      deps.pendingActions.update(queue => queue.map(item => item.id === candidate.id
        ? {
          ...item,
          retryCount: 0,
          errorType: 'deferred',
          syncState: 'retry_scheduled',
          lastError: 'SYNC_TASK_WRITE_FAILED | task:create 未完成，且未发现 RetryQueue 接管项',
        }
        : item));
      return 'retry';
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async candidate => {
      deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
      return true;
    });
    processor.mockImplementation(async candidate => {
      if (candidate.id === dependentAction.id) {
        throw new Error('dependent update must wait for its create');
      }
      return true;
    });

    const results: ActionQueueProcessResult[] = [];
    for (let pass = 0; pass < 10; pass++) {
      const result = await controller.processQueue();
      results.push(result);
      if (!result.continuationScheduled) break;
    }

    expect(results).toHaveLength(5);
    expect(results.map(result => result.passStopReason)).toEqual([
      'item-budget', 'item-budget', 'item-budget', 'item-budget', undefined,
    ]);
    expect(results.map(result => result.processed)).toEqual([7, 8, 8, 8, 5]);
    expect(results[0]).toMatchObject({
      failed: 1,
      movedToDeadLetter: 0,
      remaining: 31,
    });
    expect(results[4]).toMatchObject({
      processed: 5,
      failed: 0,
      movedToDeadLetter: 0,
      remaining: 2,
    });
    expect(results[4].blocked?.actions).toEqual([
      expect.objectContaining({ actionId: dependentAction.id, reason: 'dependent-create' }),
    ]);
    expect(createProcessor).toHaveBeenCalledTimes(1);
    expect(processor).toHaveBeenCalledTimes(36);
    expect(processedIds(processor)).toEqual(independentActions.map(action => action.id));
    expect(processedIds(processor)).not.toContain(dependentAction.id);
    expect(handled).toHaveLength(1);
    expect(handled[0].actionId).toBe(createAction.id);
    expect(handled[0].error).toMatchObject({
      code: 'SYNC_TASK_WRITE_FAILED',
      details: {
        reason: 'task-sync-failed',
        actionType: 'task:create',
        taskId: 'task-create',
        projectId: 'proj-1',
        deferred: true,
        retryable: true,
        resumeDelayMs: 1_000,
      },
    });
    expect(classifyQueueRetryError(handled[0].error)).toBe('deferred');
    expect(deps.storage.pauseDependentActions).toHaveBeenCalledWith('task', 'task-create', actions);
    const scheduleCalls = vi.mocked(deps.storage.scheduleRetry).mock.calls;
    expect(scheduleCalls.slice(0, 4)).toEqual([
      [0, 'retry-timer'],
      [0, 'retry-timer'],
      [0, 'retry-timer'],
      [0, 'retry-timer'],
    ]);
    expect(scheduleCalls).toHaveLength(5);
    expect(scheduleCalls[4]?.[1]).toBe('retry-timer');
    expect(scheduleCalls[4]?.[0]).toBeGreaterThan(0);
    expect(scheduleCalls[4]?.[0]).toBeLessThanOrEqual(1_000);
    expect(deps.pendingActions()).toEqual([
      expect.objectContaining({
        id: createAction.id,
        retryCount: 0,
        errorType: 'deferred',
        syncState: 'retry_scheduled',
        payload: createPayload,
      }),
      dependentAction,
    ]);
    expect(onSettled).toHaveBeenCalledTimes(5);
    expect(onSettled).toHaveBeenLastCalledWith(expect.objectContaining({
      processed: 5,
      failed: 0,
      movedToDeadLetter: 0,
      remaining: 2,
    }));
  });

  it('does not promote a mismatched task replay identity to deferred settlement', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    const mismatchedFailure = buildTaskSyncRetryError('task:update', 'task-other', 'proj-1');
    const handled: QueueRetryError[] = [];
    deps.pendingActions.set([action]);
    processor.mockResolvedValue(buildDeferredActionQueueRetry(mismatchedFailure));
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async (_candidate, error) => {
      handled.push(error as QueueRetryError);
      return 'retry';
    });

    await controller.processQueue();

    expect(handled).toHaveLength(1);
    expect(handled[0]).toBe(mismatchedFailure);
    expect(handled[0].details).not.toHaveProperty('deferred');
    expect(classifyQueueRetryError(handled[0])).not.toBe('deferred');
  });


  it('rearms the exact deferred retry deadline after a budget continuation cohort and a later normal pass', async () => {
    vi.useFakeTimers();
    const startedAt = new Date('2026-12-16T00:00:00.000Z');
    vi.setSystemTime(startedAt);
    resetBrowserNetworkSuspensionTrackingForTests();
    TestBed.configureTestingModule({
      providers: [
        ActionQueueSchedulerService,
        {
          provide: LoggerService,
          useValue: {
            category: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
          },
        },
      ],
    });
    const scheduler = TestBed.inject(ActionQueueSchedulerService);
    const { controller, deps, processor } = createHarness({ withProcessor: true });
    let runtime!: ActionQueueSchedulerRuntime;
    const deferredAction = createMockAction({ entityId: 'task-deferred',
      payload: { task: { id: 'task-deferred' } as any, projectId: 'proj-1' } });
    const independentActions = Array.from({ length: 9 }, (_, index) => {
      const taskId = `task-${index + 2}`;
      return createMockAction({
        entityId: taskId,
        payload: { task: { id: taskId, title: `Independent ${index + 1}` } as any, projectId: 'proj-1' },
      });
    });
    const deferredPayload = deferredAction.payload as { task: { id: string }; projectId: string };
    const failure = buildTaskSyncRetryError(
      'task:update', deferredPayload.task.id, deferredPayload.projectId,
    );
    let deferredAttempts = 0;
    const settledPasses: Array<{ processed: number; failed: number; remaining: number }> = [];
    const scheduleRetry = vi.fn((delay: number, reason = 'retry-timer') => {
      scheduler.scheduleRetry(delay, () => scheduler.requestQueueProcessing(reason, runtime));
    });
    runtime = {
      isOnline: () => deps.storage.isOnline,
      setOnline: () => undefined,
      processQueue: () => controller.processQueue(),
      scheduleRetry: (delay, reason) => scheduleRetry(delay, reason),
      clearRetryTimer: () => scheduler.clearRetryTimer(),
    };
    vi.mocked(deps.storage.scheduleRetry).mockImplementation(scheduleRetry);
    vi.mocked(deps.storage.requestQueueProcessing).mockImplementation(reason => {
      scheduler.requestQueueProcessing(reason, runtime);
    });
    deps.lifecycle.setCallbacks(vi.fn(), vi.fn(), vi.fn(summary => {
      settledPasses.push(summary);
    }));
    deps.pendingActions.set([deferredAction, ...independentActions]);
    processor.mockImplementation(async candidate => {
      if (candidate.id !== deferredAction.id) return true;
      deferredAttempts += 1;
      return deferredAttempts === 1 ? buildDeferredActionQueueRetry(failure) : true;
    });
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async (candidate, error) => {
      expect(candidate.id).toBe(deferredAction.id);
      expect(error).toMatchObject({
        details: expect.objectContaining({ deferred: true, retryable: true, resumeDelayMs: 1_000 }),
      });
      deps.pendingActions.update(queue => queue.map(item => item.id === candidate.id
        ? {
          ...item,
          retryCount: 0,
          errorType: 'deferred',
          syncState: 'retry_scheduled',
          lastError: 'SYNC_TASK_WRITE_FAILED | task:update 未完成，且未发现 RetryQueue 接管项',
        }
        : item));
      scheduleRetry(1_000, 'retry-timer');
      return 'retry';
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async candidate => {
      deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
      return true;
    });
    const flushSettledPasses = async (expected: number): Promise<void> => {
      for (let attempt = 0; attempt < 20 && settledPasses.length < expected; attempt++) {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(settledPasses.length).toBeGreaterThanOrEqual(expected);
    };

    try {
      scheduler.requestQueueProcessing('initial-pass', runtime);
      await flushSettledPasses(2);

      expect(settledPasses).toHaveLength(2);
      expect(deps.pendingActions()).toEqual([expect.objectContaining({
        id: deferredAction.id,
        retryCount: 0,
        errorType: 'deferred',
        syncState: 'retry_scheduled',
      })]);
      expect(deferredAttempts).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(500);
      const insertedAction = createMockAction({
        entityId: 'task-inserted',
        payload: { task: { id: 'task-inserted', title: 'Inserted' } as any, projectId: 'proj-1' },
      });
      deps.pendingActions.update(queue => [...queue, insertedAction]);
      scheduler.requestQueueProcessing('local-mutation-committed', runtime);
      await flushSettledPasses(3);

      expect(deferredAttempts).toBe(1);
      expect(deps.pendingActions()).toEqual([expect.objectContaining({ id: deferredAction.id })]);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(499);
      expect(deferredAttempts).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await flushSettledPasses(4);

      expect(deferredAttempts).toBe(2);
      expect(deps.pendingActions()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      expect(settledPasses).toEqual([
        expect.objectContaining({ processed: 7, failed: 1, remaining: 3 }),
        expect.objectContaining({ processed: 2, failed: 0, remaining: 1 }),
        expect.objectContaining({ processed: 1, failed: 0, remaining: 1 }),
        expect.objectContaining({ processed: 1, failed: 0, remaining: 0 }),
      ]);
    } finally {
      scheduler.removeNetworkListeners();
      vi.clearAllTimers();
      vi.useRealTimers();
      resetBrowserNetworkSuspensionTrackingForTests();
      TestBed.resetTestingModule();
    }
  });


  it('wakes an earlier dependent update after its deferred create finally settles', async () => {
    vi.useFakeTimers();
    const { controller, deps, processor } = createHarness({ withProcessor: true });
    const create = createMockAction({ type: 'create', entityId: 'dependent-task',
      payload: { task: { id: 'dependent-task' } as any, projectId: 'proj-1' } });
    const update = createMockAction({ entityId: create.entityId, payload: create.payload });
    deps.processors.set('task:create', processor as QueueProcessor);
    deps.pendingActions.set([update, create]);
    processor.mockResolvedValueOnce(buildDeferredActionQueueRetry(
      buildTaskSyncRetryError('task:create', create.entityId, 'proj-1'),
    )).mockResolvedValue(true);
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async candidate => {
      deps.pendingActions.update(rows => rows.map(row => row.id === candidate.id
        ? { ...row, syncState: 'retry_scheduled', errorType: 'deferred' } : row));
      return 'retry';
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async candidate => {
      deps.pendingActions.update(rows => rows.filter(row => row.id !== candidate.id));
      return true;
    });
    try {
      await controller.processQueue();
      expect(processedIds(processor)).toEqual([create.id]);
      await vi.advanceTimersByTimeAsync(1000);
      const retry = await controller.processQueue();
      expect(retry.continuationScheduled).toBe(true);
      expect(deps.storage.requestQueueProcessing).toHaveBeenCalledWith('action-queue-rerun');
      await controller.processQueue();
      expect(processedIds(processor)).toEqual([create.id, create.id, update.id]);
      expect(deps.pendingActions()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['create', 'automatic'], ['create', 'manual'],
    ['update', 'automatic'], ['update', 'manual'],
  ] as const)('resumes auth-pending task %s after authentication recovers via %s sync', async (type, trigger) => {
    vi.useFakeTimers();
    const { controller, deps, action: original, processor } = createHarness({ withProcessor: true });
    const action = { ...original, type };
    deps.processors.set(`task:${type}`, processor as QueueProcessor);
    deps.pendingActions.set([action]);
    processor.mockResolvedValueOnce(buildDeferredActionQueueRetry(
      buildAuthPendingRetryError(`task:${type}`, action.entityId),
    )).mockResolvedValueOnce(true);
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async (candidate, error) => {
      const settlement = createFailedActionSettlement(candidate, error);
      deps.pendingActions.set([{ ...candidate, syncState: settlement.syncState, errorType: settlement.errorType }]);
      return 'retry';
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async () => { deps.pendingActions.set([]); return true; });
    try {
      await controller.processQueue();
      expect(deps.pendingActions()).toEqual([expect.objectContaining({
        id: action.id, operationId: action.operationId, payload: action.payload, retryCount: action.retryCount,
        syncState: 'retry_scheduled', errorType: 'deferred',
      })]);
      await vi.advanceTimersByTimeAsync(trigger === 'automatic' ? 1000 : 0);
      await controller.processQueue({ trigger });
      expect(processor).toHaveBeenCalledTimes(2);
      expect(deps.pendingActions()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('retains manual intent requested during an automatic pass for the next fenced pass', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    deps.pendingActions.set([action]);
    processor.mockImplementationOnce(async () => { await gate; return buildDeferredActionQueueRetry({
      code: 'SYNC_REPLAY_RECONCILIATION_PENDING', message: 'receipt needs reconciliation',
      details: { reason: 'sync-replay-reconciliation-pending', deferred: true, retryable: true },
    }); }).mockResolvedValueOnce(true);
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async candidate => {
      deps.pendingActions.set([{ ...candidate, errorType: 'deferred', syncState: 'retry_scheduled' }]);
      return 'retry';
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async () => { deps.pendingActions.set([]); return true; });
    const automatic = controller.processQueue();
    await vi.waitFor(() => expect(processor).toHaveBeenCalledTimes(1));
    const manual = await controller.processQueue({ trigger: 'manual' });
    expect(manual.earlyReturnReason).toBe('already-processing');
    finish();
    await automatic;
    await controller.processQueue();
    expect(processor).toHaveBeenCalledTimes(2);
    expect(deps.pendingActions()).toEqual([]);
  });

  it('merges manual intent requested while lease acquisition is in flight before starting the pass', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    const deferredError = {
      code: 'SYNC_REPLAY_RECONCILIATION_PENDING',
      message: 'receipt needs reconciliation',
      details: {
        reason: 'sync-replay-reconciliation-pending',
        deferred: true,
        retryable: true,
      },
    };
    deps.pendingActions.set([action]);
    processor
      .mockResolvedValueOnce(buildDeferredActionQueueRetry(deferredError))
      .mockResolvedValueOnce(true);
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async candidate => {
      deps.pendingActions.set([{
        ...candidate,
        errorType: 'deferred',
        syncState: 'retry_scheduled',
      }]);
      return 'retry';
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async () => {
      deps.pendingActions.set([]);
      return true;
    });

    await controller.processQueue();
    expect(processor).toHaveBeenCalledTimes(1);
    expect(deps.pendingActions()).toEqual([expect.objectContaining({
      id: action.id,
      syncState: 'retry_scheduled',
    })]);

    let signalLeaseStarted!: () => void;
    const leaseStarted = new Promise<void>(resolve => { signalLeaseStarted = resolve; });
    let releaseLeaseGate!: () => void;
    const leaseGate = new Promise<void>(resolve => { releaseLeaseGate = resolve; });
    const gatedLeaseRelease = vi.fn(async () => undefined);
    vi.mocked(deps.syncWriterLeaseGate.acquire).mockImplementationOnce(async () => {
      signalLeaseStarted();
      await leaseGate;
      return {
        tabId: 'manual-lease-tab',
        lockName: 'manual-lease-lock',
        mode: 'idb-lease',
        signal: new AbortController().signal,
        release: gatedLeaseRelease,
      };
    });

    const automatic = controller.processQueue();
    await leaseStarted;
    const manual = await controller.processQueue({ trigger: 'manual' });

    expect(manual.earlyReturnReason).toBe('already-processing');
    expect(processor).toHaveBeenCalledTimes(1);

    releaseLeaseGate();
    const result = await automatic;

    expect(result).toMatchObject({ processed: 1, failed: 0, remaining: 0 });
    expect(processor).toHaveBeenCalledTimes(2);
    expect(processor.mock.calls[1]?.[0]).toMatchObject({
      id: action.id,
      operationId: action.operationId,
      payload: action.payload,
    });
    expect(deps.pendingActions()).toEqual([]);
    expect(gatedLeaseRelease).toHaveBeenCalledTimes(1);
  });

  it('lets explicit manual sync inspect a retained operation before its automatic deadline', async () => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    const error = {
      code: 'SYNC_REPLAY_RECONCILIATION_PENDING', message: 'receipt needs reconciliation',
      details: { reason: 'sync-replay-reconciliation-pending', deferred: true, retryable: true },
    };
    deps.pendingActions.set([action]);
    processor.mockResolvedValueOnce(buildDeferredActionQueueRetry(error)).mockResolvedValueOnce(true);
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async candidate => {
      deps.pendingActions.set([{ ...candidate, errorType: 'deferred', syncState: 'retry_scheduled' }]);
      return 'retry';
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async () => {
      deps.pendingActions.set([]);
      return true;
    });
    await controller.processQueue();
    expect(deps.storage.scheduleRetry).toHaveBeenLastCalledWith(expect.any(Number), 'retry-timer');
    const automatic = await controller.processQueue();
    expect(automatic.blocked?.byReason.backoff).toBe(1);
    expect(processor).toHaveBeenCalledTimes(1);
    await controller.processQueue({ trigger: 'manual' });
    expect(processor).toHaveBeenCalledTimes(2);
    expect(processor.mock.calls[1]?.[0]).toMatchObject({ id: action.id, operationId: action.operationId, payload: action.payload });
    expect(deps.pendingActions()).toEqual([]);
  });

  it('drains exactly the initial future-deadline rows once across bounded manual slices', async () => {
    const { controller, deps, processor } = createHarness({ withProcessor: true });
    const initialActions = createFutureDeferredActions(20);
    const attempts = new Map<string, number>();
    deps.pendingActions.set(initialActions);
    processor.mockImplementation(async candidate => {
      const action = candidate as QueuedAction;
      attempts.set(action.id, (attempts.get(action.id) ?? 0) + 1);
      return buildDeferredActionQueueRetry(MANUAL_RECONCILIATION_RETRY);
    });
    persistManualDeferredRows(deps);
    (deps.storage as unknown as { isAutomaticRetryProcessing: boolean })
      .isAutomaticRetryProcessing = true;

    const first = await controller.processQueue({ trigger: 'manual' });
    expect(first).toMatchObject({
      processed: 0,
      failed: 8,
      remaining: 20,
      passStopReason: 'item-budget',
      continuationScheduled: true,
    });
    expect(processor).toHaveBeenCalledTimes(8);

    const newlyEnqueued = createFutureDeferredActions(2, 'test-user', 20);
    deps.pendingActions.update(queue => [...queue, ...newlyEnqueued]);

    const second = await controller.processQueue();
    expect(second).toMatchObject({
      processed: 0,
      failed: 8,
      remaining: 22,
      passStopReason: 'item-budget',
      continuationScheduled: true,
    });
    expect(processor).toHaveBeenCalledTimes(16);

    const third = await controller.processQueue();
    expect(third).toMatchObject({
      processed: 0,
      failed: 4,
      remaining: 22,
    });
    expect(third.passStopReason).toBeUndefined();
    expect(third.continuationScheduled).toBeUndefined();
    expect(processor).toHaveBeenCalledTimes(20);
    expect([...attempts.entries()]).toEqual(initialActions.map(action => [action.id, 1]));
    expect(attempts.has(newlyEnqueued[0].id)).toBe(false);
    expect(attempts.has(newlyEnqueued[1].id)).toBe(false);

    const scheduleCalls = vi.mocked(deps.storage.scheduleRetry).mock.calls;
    expect(scheduleCalls.slice(0, 2)).toEqual([
      [0, 'retry-timer'],
      [0, 'retry-timer'],
    ]);
    expect(scheduleCalls.some(([delay, reason]) => reason === 'retry-timer'
      && typeof delay === 'number' && delay > 0 && delay <= 600_000)).toBe(true);

    const afterManualScope = await controller.processQueue();
    expect(afterManualScope.blocked?.byReason.backoff).toBe(22);
    expect(processor).toHaveBeenCalledTimes(20);
  });

  it('does not admit a replacement operation identity into an active manual scope', async () => {
    const { controller, deps, processor, actions, attemptedIds, first } =
      await startManualContinuationSlice(10);
    expect(first).toMatchObject({ failed: 8, remaining: 10, continuationScheduled: true });

    const replacementOperationId = crypto.randomUUID();
    const replacement = Object.assign({ ...actions[8] }, {
      operationId: replacementOperationId,
      payload: {
        task: { id: actions[8].entityId, title: 'Replacement operation' } as any,
        projectId: 'proj-1',
      },
      syncReplayReconciliationRetry: {
        version: 1,
        ownerUserId: 'test-user',
        operationId: replacementOperationId,
        nextAutomaticAttemptAt: Date.now() + 600_000,
      },
    }) as ManualDeferredAction;
    deps.pendingActions.update(queue => queue.map(item =>
      item.id === actions[8].id ? replacement : item));

    const second = await controller.processQueue();
    expect(second).toMatchObject({ processed: 0, failed: 1, remaining: 10 });
    expect(second.continuationScheduled).toBeUndefined();
    expect(attemptedIds).toEqual([
      ...actions.slice(0, 8).map(action => action.id),
      actions[9].id,
    ]);
    expect(attemptedIds).not.toContain(replacement.id);
    expect(processor).toHaveBeenCalledTimes(9);

    const automatic = await controller.processQueue();
    expect(automatic.blocked?.byReason.backoff).toBe(10);
    expect(processor).toHaveBeenCalledTimes(9);
  });

  it('invalidates the manual continuation scope after an owner switch', async () => {
    const { controller, deps, processor, attemptedIds, first } =
      await startManualContinuationSlice(10);
    expect(first).toMatchObject({ failed: 8, remaining: 10, continuationScheduled: true });

    vi.spyOn(deps, 'getCurrentOwnerUserId').mockReturnValue('other-user');
    deps.pendingActions.update(queue => queue.map(item => Object.assign({ ...item }, {
      syncReplayReconciliationRetry: {
        ...(item as ManualDeferredAction).syncReplayReconciliationRetry,
        ownerUserId: 'other-user',
        operationId: item.operationId,
        nextAutomaticAttemptAt: Date.now() + 600_000,
      },
    })));

    const next = await controller.processQueue();
    expect(next.blocked?.byReason.backoff).toBe(10);
    expect(next.continuationScheduled).toBeUndefined();
    expect(attemptedIds).toHaveLength(8);
    expect(processor).toHaveBeenCalledTimes(8);
  });

  it('invalidates the manual continuation scope after a queue generation change', async () => {
    const { controller, deps, processor, attemptedIds, first } =
      await startManualContinuationSlice(10);
    expect(first).toMatchObject({ failed: 8, remaining: 10, continuationScheduled: true });

    (deps.queueViewState as unknown as { currentQueueViewGeneration: number })
      .currentQueueViewGeneration = 2;

    const next = await controller.processQueue();
    expect(next.blocked?.byReason.backoff).toBe(10);
    expect(next.continuationScheduled).toBeUndefined();
    expect(attemptedIds).toHaveLength(8);
    expect(processor).toHaveBeenCalledTimes(8);
  });

  it('invalidates the manual continuation scope when the writer lease identity changes', async () => {
    const { controller, deps, processor, attemptedIds, first } =
      await startManualContinuationSlice(10);
    expect(first).toMatchObject({ failed: 8, remaining: 10, continuationScheduled: true });

    vi.mocked(deps.syncWriterLeaseGate.acquire).mockResolvedValueOnce({
      tabId: 'other-lease-tab',
      lockName: 'other-lease-lock',
      mode: 'idb-lease',
      signal: new AbortController().signal,
      release: vi.fn(async () => undefined),
    });

    const next = await controller.processQueue();
    expect(next.blocked?.byReason.backoff).toBe(10);
    expect(next.continuationScheduled).toBeUndefined();
    expect(attemptedIds).toHaveLength(8);
    expect(processor).toHaveBeenCalledTimes(8);
  });

  it('invalidates the manual continuation scope when the queue freezes', async () => {
    const { controller, deps, processor, attemptedIds, first } =
      await startManualContinuationSlice(10);
    expect(first).toMatchObject({ failed: 8, remaining: 10, continuationScheduled: true });

    const queueFrozen = vi.spyOn(deps, 'isQueueFrozen').mockReturnValue(true);
    const frozen = await controller.processQueue();
    expect(frozen.earlyReturnReason).toBe('queue-frozen');
    queueFrozen.mockReturnValue(false);

    const next = await controller.processQueue();
    expect(next.blocked?.byReason.backoff).toBe(10);
    expect(next.continuationScheduled).toBeUndefined();
    expect(attemptedIds).toHaveLength(8);
    expect(processor).toHaveBeenCalledTimes(8);
  });

  it('invalidates the manual continuation scope when the writer lease is lost between slices', async () => {
    const { controller, deps, processor, attemptedIds, first } =
      await startManualContinuationSlice(10);
    expect(first).toMatchObject({ failed: 8, remaining: 10, continuationScheduled: true });

    const abortedLease = new AbortController();
    abortedLease.abort();
    vi.mocked(deps.syncWriterLeaseGate.acquire).mockResolvedValueOnce({
      tabId: 'test-lease-tab',
      lockName: 'test-lease-lock',
      mode: 'idb-lease',
      signal: abortedLease.signal,
      release: vi.fn(async () => undefined),
    });

    const lost = await controller.processQueue();
    expect(lost.continuationScheduled).toBeUndefined();
    expect(attemptedIds).toHaveLength(8);

    const next = await controller.processQueue();
    expect(next.blocked?.byReason.backoff).toBe(10);
    expect(next.continuationScheduled).toBeUndefined();
    expect(attemptedIds).toHaveLength(8);
    expect(processor).toHaveBeenCalledTimes(8);
  });

  it.each(['held', 'blocked_by_auth', 'blocked_by_protocol', 'storage_frozen'] as const)(
    'does not let manual sync bypass %s safety state', async syncState => {
      const { controller, deps, action, processor } = createHarness({ withProcessor: true });
      deps.pendingActions.set([{ ...action, syncState }]);
      await controller.processQueue({ trigger: 'manual' });
      expect(processor).not.toHaveBeenCalled();
      expect(deps.pendingActions()).toEqual([expect.objectContaining({ id: action.id, syncState })]);
    },
  );

  it('preserves independent retry deadlines and retries only the due operation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    const later = createMockAction({ entityId: 'later-task' });
    deps.pendingActions.set([action, later]);
    processor.mockImplementation(async candidate => buildDeferredActionQueueRetry({
      code: '429', message: 'rate limited',
      details: { reason: 'rate-limit', retryAfterMs: candidate.id === action.id ? 2000 : 5000 },
    }));
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async candidate => {
      deps.pendingActions.update(rows => rows.map(row => row.id === candidate.id
        ? { ...row, errorType: 'deferred', syncState: 'retry_scheduled' } : row));
      return 'retry';
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async candidate => {
      deps.pendingActions.update(rows => rows.filter(row => row.id !== candidate.id));
      return true;
    });
    try {
      await controller.processQueue();
      expect(deps.storage.scheduleRetry).toHaveBeenLastCalledWith(2000, 'retry-timer');
      await vi.advanceTimersByTimeAsync(1999);
      await controller.processQueue();
      expect(processor).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      processor.mockResolvedValue(true);
      await controller.processQueue();
      expect(processor).toHaveBeenCalledTimes(3);
      expect(processor.mock.calls[2]?.[0].id).toBe(action.id);
      expect(deps.storage.scheduleRetry).toHaveBeenLastCalledWith(3000, 'retry-timer');
      expect(deps.pendingActions()).toEqual([expect.objectContaining({ id: later.id })]);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['owner switch', 'other-user', 1],
    ['queue generation change', 'test-user', 2],
  ] as const)('does not leak a tracked deferred retry deadline across %s', async (_label, nextOwner, nextGeneration) => {
    const { controller, deps, action, processor } = createHarness({ withProcessor: true });
    let owner = 'test-user';
    const ownerSpy = vi.spyOn(deps, 'getCurrentOwnerUserId').mockImplementation(() => owner);
    const payload = action.payload as { task: { id: string }; projectId: string };
    const failure = buildTaskSyncRetryError('task:update', payload.task.id, payload.projectId);
    deps.pendingActions.set([action]);
    processor
      .mockResolvedValueOnce(buildDeferredActionQueueRetry(failure))
      .mockResolvedValueOnce(true);
    vi.mocked(deps.storage.handleRetryDurably).mockImplementation(async candidate => {
      deps.pendingActions.update(queue => queue.map(item => item.id === candidate.id
        ? {
          ...item,
          retryCount: 0,
          errorType: 'deferred',
          syncState: 'retry_scheduled',
          lastError: 'SYNC_TASK_WRITE_FAILED | task:update 未完成，且未发现 RetryQueue 接管项',
        }
        : item));
      return 'retry';
    });
    vi.mocked(deps.settleSuccessfulAction).mockImplementation(async candidate => {
      deps.pendingActions.update(queue => queue.filter(item => item.id !== candidate.id));
      return true;
    });

    try {
      const firstPass = await controller.processQueue();
      expect(firstPass).toMatchObject({ failed: 1, remaining: 1 });
      expect(deps.storage.scheduleRetry).toHaveBeenCalledTimes(1);

      owner = nextOwner;
      (deps.queueViewState as unknown as { currentQueueViewGeneration: number })
        .currentQueueViewGeneration = nextGeneration;
      const switchedAction: QueuedAction = {
        ...action,
        entityId: 'task-switched',
        payload: {
          task: { id: 'task-switched', title: 'Switched' } as any,
          projectId: 'proj-1',
        },
        syncState: 'retry_scheduled',
        errorType: 'deferred',
        retryCount: 0,
      };
      deps.pendingActions.set([switchedAction]);

      const secondPass = await controller.processQueue();

      expect(secondPass).toMatchObject({ processed: 1, failed: 0, remaining: 0 });
      expect(processor).toHaveBeenCalledTimes(2);
      expect(processor.mock.calls[1]?.[0]).toMatchObject({ id: switchedAction.id, entityId: 'task-switched' });
      expect(deps.pendingActions()).toEqual([]);
      expect(deps.storage.scheduleRetry).toHaveBeenCalledTimes(1);
    } finally {
      ownerSpy.mockRestore();
    }
  });

});

describe('Focus offline command writer handoff', () => {
  it.each([
    { enabled: false, state: undefined, result: 'legacy' },
    { enabled: true, state: undefined, result: 'pending' },
    { enabled: true, state: 'waiting', result: 'pending' },
    { enabled: true, state: 'review', result: 'review' },
    { enabled: true, state: 'acknowledged', result: 'settled' },
  ] as const)('routes only the eligible Focus writer %#', async ({ enabled, state, result }) => {
    const flag = 'OFFLINE_COMMAND_CAPTURE_V1';
    const originalFlag = Object.getOwnPropertyDescriptor(FEATURE_FLAGS, flag);
    const originalHooks = getOfflineSyncActionCaptureHooks();
    Object.defineProperty(FEATURE_FLAGS, flag, { configurable: true, value: enabled });
    const focusReplayState = state === undefined ? undefined : vi.fn(async () => state);
    configureOfflineSyncActionCaptureHooks(focusReplayState
      ? { enabled: true, captureQueuedAction: vi.fn(async () => undefined), focusReplayState }
      : null);
    try {
      const { controller, deps, action } = createHarness();
      const focus: QueuedAction = { ...action, entityType: 'focus-session' };
      const processor = vi.fn<QueueProcessor>(async () => true);
      deps.pendingActions.set([focus]);
      deps.processors.set('focus-session:update', processor);
      const pass = await controller.processQueue({ trigger: 'manual' });

      expect(processor).toHaveBeenCalledTimes(result === 'legacy' ? 1 : 0);
      if (result === 'pending' || result === 'review') {
        expect(deps.transitionToSyncing).not.toHaveBeenCalled();
        expect(deps.settleSuccessfulAction).not.toHaveBeenCalled();
        expect(pass.blocked?.actions).toEqual([
          expect.objectContaining({ reason: 'held', detail: result === 'pending' ? 'focus-command-pending' : 'focus-command-review' }),
        ]);
      } else {
        expect(pass.processed).toBe(1);
        expect(deps.settleSuccessfulAction).toHaveBeenCalledOnce();
      }
      if (focusReplayState) expect(focusReplayState).toHaveBeenCalledExactlyOnceWith('test-user', focus);
    } finally {
      if (originalFlag) Object.defineProperty(FEATURE_FLAGS, flag, originalFlag);
      configureOfflineSyncActionCaptureHooks(originalHooks);
    }
  });
});
