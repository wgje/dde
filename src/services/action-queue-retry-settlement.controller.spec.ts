import { Injector, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { QUEUE_CONFIG } from '../config';
import { AuthService } from './auth.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueRetrySettlementController } from './action-queue-retry-settlement.controller';
import { buildAuthPendingRetryError, buildProjectSyncRetryError } from './action-queue-retry-errors';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { ActionQueueStorageService, LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { getQueuedActionSkipDecision } from './action-queue-processing.helpers';
import { LoggerService } from './logger.service';
import { NetworkAwarenessService } from './network-awareness.service';
import { QueueBackupService } from './queue-backup.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { ToastService } from './toast.service';
import type { QueuedAction, TaskPayload, DeadLetterItem } from './action-queue.types';
import {
  TASK_CONFLICT_EVIDENCE_MARKER,
  TASK_CONFLICT_EVIDENCE_PENDING_CODE,
  readPendingTaskConflictEvidence,
} from './action-queue-task-conflict-evidence.helpers';
import { buildDeadLetterRetryAction } from './action-queue-storage-dead-letter-transition.helpers';
import {
  getProcessor,
  mockActionQueueService,
  mockAuthService,
  mockConflictStorageService,
  mockProjectStateService,
  setupActionQueueProcessorsHarness,
} from './action-queue-processors.spec-helpers';
import {
  mockPushTaskFromActionQueue,
  resetActionQueueTaskReplayMocks,
} from './action-queue-processors-task-replay-fence.spec-helpers';
import type { QueueRetryError } from './action-queue-storage.helpers';
import { createSyncReplayReconciliationError } from '../utils/sync-replay-reconciliation-error';
function action(): QueuedAction {
  return { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task', entityId: crypto.randomUUID(),
    payload: { projectId: crypto.randomUUID(), task: { id: crypto.randomUUID(), content: 'original' } } as TaskPayload,
    timestamp: 1, retryCount: 0, syncState: 'syncing', priority: 'normal' };
}
function changed(value: QueuedAction): QueuedAction {
  const payload = value.payload as TaskPayload;
  return { ...value, payload: { ...payload, task: { ...payload.task, content: 'newer intent' } } };
}
function exactTaskAuthAction(type: 'create' | 'update' = 'update'): QueuedAction {
  const taskId = crypto.randomUUID();
  return {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type,
    entityType: 'task',
    entityId: taskId,
    payload: {
      projectId: crypto.randomUUID(),
      task: { id: taskId, content: 'original' },
    } as TaskPayload,
    timestamp: 1,
    localCommittedAt: 1,
    retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES,
    syncState: 'syncing',
    priority: 'normal',
  };
}
function transientTaskAuthPendingError(action: QueuedAction) {
  const taskId = (action.payload as TaskPayload).task.id;
  return {
    code: 'SYNC_AUTH_PENDING',
    message: '认证状态尚未就绪，请稍后重试',
    details: {
      reason: 'auth-pending',
      actionType: `task:${action.type}`,
      entityId: taskId,
      taskId,
      deferred: true,
      retryable: true,
      resumeDelayMs: QUEUE_CONFIG.RETRY_BASE_DELAY,
    },
  };
}
function harness(initial: QueuedAction[]) {
  let queue = initial; let owner = 'owner-a'; let generation = 1;
  const failClosed = vi.fn(); const publish = vi.fn(); const notify = vi.fn();
  const stage = vi.fn(async (value: QueuedAction, reason: string): Promise<DeadLetterItem | null> => ({ action: value, reason, failedAt: '2026-12-06T00:00:00Z' }));
  const moveToDeadLetter = vi.fn(); const scheduleRetry = vi.fn();
  const updatePendingActions = vi.fn((update: (queue: QueuedAction[]) => QueuedAction[]) => { queue = update(queue); });
  const persist = vi.fn(async (_owner: string, update: (queue: QueuedAction[]) => QueuedAction[]) => { queue = update(queue); return queue; });
  const controller = new ActionQueueRetrySettlementController({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, toast: { error: vi.fn() },
    updatePendingActions, saveQueueToStorage: vi.fn(), moveToDeadLetter, scheduleRetry, getActionLabel: () => 'task',
    captureCurrentOwnerStorageFence: () => { const captured = generation; return () => captured === generation; }, getCurrentOwnerUserId: () => owner, persistQueueMutationForOwner: persist, applyPersistedQueue: publish,
    stageDeadLetter: stage, restoreTerminalTargetPending: vi.fn(async () => {}),
    notifyDeadLetterMoved: notify, failClosed,
  });
  return { controller, stage, persist, failClosed, publish, notify, moveToDeadLetter, scheduleRetry, updatePendingActions, queue: () => queue,
    setQueue: (next: QueuedAction[]) => { queue = next; }, setOwner: (next: string) => { owner = next; generation++; } };
}

function durableTaskAuthFixture() {
  const owner = crypto.randomUUID();
  const currentOwner = signal(owner);
  const queue = signal<QueuedAction[]>([]);
  let generation = 1;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [
    ActionQueueStorageService,
    ActionQueueOwnerStorageService,
    QueueBackupService,
    ActionQueueSchedulerService,
    { provide: LoggerService, useValue: { category: () => logger } },
    { provide: ToastService, useValue: { error: vi.fn(), warning: vi.fn(), info: vi.fn() } },
    { provide: AuthService, useValue: { currentUserId: currentOwner } },
    { provide: SentryLazyLoaderService, useValue: { captureMessage: vi.fn() } },
    { provide: NetworkAwarenessService, useValue: { setStoragePressure: vi.fn() } },
  ] });
  const storage = injector.get(ActionQueueStorageService);
  const backup = injector.get(QueueBackupService);
  storage.init({
    pendingActions: queue,
    queueSize: signal(0),
    dequeue: vi.fn(),
    syncSentryContext: vi.fn(),
    processQueue: vi.fn().mockResolvedValue({}),
    canPersistCurrentOwner: () => true,
    captureCurrentOwnerStorageFence: () => {
      const captured = generation;
      return () => generation === captured;
    },
  });
  return {
    owner,
    queue,
    storage,
    backup,
    dispose: () => {
      storage.reset();
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`);
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
      if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
    },
  };
}
const terminal = 'permission denied';
describe('project readiness durable retry settlement', () => {
  it.each(['project sync deferred by network awareness', 'supabase client unavailable for project sync'])(
    'retains payload and budget across durable reload for %s', async failureReason => {
      const h = durableTaskAuthFixture();
      const schedule = vi.spyOn(h.storage, 'scheduleRetry').mockImplementation(() => {});
      const project = { id: crypto.randomUUID(), name: 'Offline', description: '', createdDate: '2026-12-17', tasks: [], connections: [] };
      const original: QueuedAction = {
        id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityType: 'project',
        entityId: project.id, type: 'update', payload: { project, sourceUserId: h.owner },
        timestamp: 1, localCommittedAt: 1, retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES,
        syncState: 'syncing', priority: 'normal',
      };
      const error = buildProjectSyncRetryError({ success: false, deferred: true, failureReason }, 'project:update', project.id);
      try {
        await h.backup.backupQueue([original], h.owner);
        h.queue.set([original]);
        for (let i = 0; i < 3; i++) {
          expect(await h.storage.handleRetryDurably(h.queue()[0], error)).toBe('retry');
          const durable = await h.backup.restoreQueue(h.owner);
          expect(durable).toHaveLength(1);
          expect(durable![0]).toMatchObject({
            id: original.id, operationId: original.operationId, payload: original.payload,
            retryCount: original.retryCount, errorType: 'deferred', syncState: 'retry_scheduled',
          });
          h.storage.reset();
          await h.storage.loadQueueFromStorage();
          expect(h.queue()[0].operationId).toBe(original.operationId);
        }
        expect(await h.backup.restoreDeadLetters(h.owner)).toEqual(null);
      } finally { schedule.mockRestore(); h.dispose(); }
    },
  );
});
describe('transient reconciliation retry backoff', () => {
  it('uses the same persisted exponential delay for settlement scheduling and the durable marker', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const original = action() as QueuedAction & {
        syncReplayReconciliationRetry: Record<string, unknown>;
      };
      Object.assign(original, {
        errorType: 'deferred',
        syncState: 'retry_scheduled',
        syncReplayReconciliationRetry: {
          version: 1, ownerUserId: 'owner-a', operationId: original.operationId,
          nextAutomaticAttemptAt: 11_000, transientProofRetryCount: 2,
        },
      });
      const error = createSyncReplayReconciliationError(original.operationId, {
        reason: 'remote_outcome_unknown',
        diagnostics: { version: 1, phase: 'tombstone', reason: 'proof-read-failed' },
      });
      const h = harness([original]);

      expect(await h.controller.handleRetryDurably(original, error)).toBe('retry');

      expect(h.scheduleRetry).toHaveBeenCalledWith(4_000);
      const persisted = h.queue()[0] as QueuedAction & {
        syncReplayReconciliationRetry: Record<string, unknown>;
      };
      expect(persisted.syncReplayReconciliationRetry).toMatchObject({
        version: 1, ownerUserId: 'owner-a', operationId: original.operationId,
        nextAutomaticAttemptAt: 14_000, transientProofRetryCount: 3,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('task auth-pending recovery settlement', () => {
  it.each(['create', 'update'] as const)(
    'keeps exact task:%s auth-pending retryable at the base delay without burning budget',
    async type => {
      const original = exactTaskAuthAction(type);
      const h = harness([original]);

      expect(await h.controller.handleRetryDurably(original, transientTaskAuthPendingError(original))).toBe('retry');
      expect(h.scheduleRetry).toHaveBeenCalledOnce();
      expect(h.scheduleRetry).toHaveBeenCalledWith(QUEUE_CONFIG.RETRY_BASE_DELAY);
      expect(h.queue()).toEqual([expect.objectContaining({
        id: original.id,
        operationId: original.operationId,
        payload: original.payload,
        retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES,
        errorType: 'deferred',
        syncState: 'retry_scheduled',
      })]);
    },
  );

  it('keeps the same exact transient task auth-pending recovery boundary on the legacy retry entrypoint', () => {
    const original = exactTaskAuthAction('update');
    const h = harness([original]);

    expect(h.controller.handleRetry(original, transientTaskAuthPendingError(original))).toBe('retry');
    expect(h.scheduleRetry).toHaveBeenCalledWith(QUEUE_CONFIG.RETRY_BASE_DELAY);
    expect(h.queue()).toEqual([expect.objectContaining({
      id: original.id,
      operationId: original.operationId,
      payload: original.payload,
      retryCount: original.retryCount,
      errorType: 'deferred',
      syncState: 'retry_scheduled',
    })]);
  });

  it('preserves raw pending-conflict marker bytes through legacy retry and terminal quarantine', () => {
    const rawSuffix = `${TASK_CONFLICT_EVIDENCE_MARKER}not-json%ZZ\nlegacy-label | raw`;
    const original = exactTaskAuthAction('update');
    original.lastError = `SYNC_TASK_CONFLICT_EVIDENCE_PENDING | pending conflict ${rawSuffix}`;
    const h = harness([original]);

    expect(h.controller.handleRetry(original, transientTaskAuthPendingError(original))).toBe('retry');
    expect(h.queue()[0].lastError).toContain('SYNC_AUTH_PENDING');
    expect(h.queue()[0].lastError?.endsWith(rawSuffix)).toBe(true);

    expect(h.controller.handleRetry(h.queue()[0], terminal)).toBe('dead-letter');
    expect(h.moveToDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ lastError: expect.stringContaining(rawSuffix) }),
      expect.any(String),
    );
  });

  it('durably survives conflict evidence capture failure, auth/owner settlement, IDB reload, and recovers without RPC', async () => {
    const h = durableTaskAuthFixture();
    const scheduleRetry = vi.spyOn(h.storage, 'scheduleRetry').mockImplementation(() => {});
    const taskId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const attemptedTask = {
      id: taskId,
      title: 'Pending conflict task',
      content: 'offline content preserved',
      stage: 1,
      parentId: null,
      order: 0,
      rank: 1,
      status: 'active',
      x: 0,
      y: 0,
      displayId: '1',
      createdDate: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T01:00:00.000Z',
    };
    const currentLocalTask = {
      ...attemptedTask,
      title: 'Current local newer task',
      content: 'current local content',
      updatedAt: '2026-12-16T02:00:00.000Z',
    };
    const remoteTask = {
      ...attemptedTask,
      title: 'Remote newer task',
      content: 'remote content',
      updatedAt: '2026-12-16T03:00:00.000Z',
    };
    const original: QueuedAction = {
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      type: 'update',
      entityType: 'task',
      entityId: taskId,
      payload: {
        task: attemptedTask,
        projectId,
        sourceUserId: h.owner,
        writeIntent: 'task_full_upsert',
      } as unknown as TaskPayload,
      timestamp: Date.parse('2026-12-16T01:00:00.000Z'),
      localCommittedAt: Date.parse('2026-12-16T01:00:00.000Z'),
      syncState: 'pending_sync',
      retryCount: 0,
      priority: 'normal',
    };
    try {
      setupActionQueueProcessorsHarness();
      resetActionQueueTaskReplayMocks();
      mockAuthService.currentUserId.mockReturnValue(h.owner);
      mockProjectStateService.getProjectWithCurrentData.mockReturnValue({
        id: projectId,
        name: 'Project',
        description: '',
        createdDate: attemptedTask.createdDate,
        updatedAt: currentLocalTask.updatedAt,
        version: 7,
        tasks: [currentLocalTask],
        connections: [],
      } as never);
      mockPushTaskFromActionQueue.mockResolvedValueOnce({
        outcome: 'conflict',
        error: Object.assign(new Error('remote newer'), {
          code: 'TASK_REMOTE_NEWER',
          details: {
            taskId,
            remoteUpdatedAt: remoteTask.updatedAt,
            remoteEntity: remoteTask,
          },
        }),
      });
      mockConflictStorageService.saveConflict.mockResolvedValueOnce(false);

      await h.backup.backupQueue([original], h.owner);
      h.queue.set([original]);
      const first = await getProcessor('task:update')(
        original,
        { leaseSignal: new AbortController().signal, isCurrent: () => true },
      );
      const firstError = (first as { error: QueueRetryError }).error;
      expect(firstError.message).toContain(TASK_CONFLICT_EVIDENCE_MARKER);

      expect(await h.storage.handleRetryDurably(original, firstError)).toBe('retry');
      const persistedAfterRetry = await h.backup.restoreQueue(h.owner);
      expect(persistedAfterRetry?.[0].lastError).toContain(TASK_CONFLICT_EVIDENCE_MARKER);

      const authError = buildAuthPendingRetryError('task:update', taskId);
      expect(await h.storage.handleRetryDurably(original, authError)).toBe('retry');
      expect(await h.storage.settleFailedActionForOwner(h.owner, original, new Error('writer lease lost'))).toBe('retry');

      h.storage.reset();
      await h.storage.loadQueueFromStorage();
      const reopened = h.queue()[0];
      expect(reopened).toBeDefined();
      expect(reopened).toMatchObject({
        id: original.id,
        operationId: original.operationId,
        entityId: taskId,
        payload: original.payload,
      });
      const parsed = readPendingTaskConflictEvidence({
        action: reopened,
        payload: reopened.payload as TaskPayload,
        actionType: 'task:update',
        expectedOwnerUserId: h.owner,
      });
      expect(parsed.status).toBe('valid');
      if (parsed.status !== 'valid') return;
      expect(parsed.evidence.conflict.localEntity).toEqual(attemptedTask);
      expect(parsed.evidence.conflict.remoteEntity).toEqual(remoteTask);

      setupActionQueueProcessorsHarness();
      resetActionQueueTaskReplayMocks();
      mockAuthService.currentUserId.mockReturnValue(h.owner);
      mockProjectStateService.getProjectWithCurrentData.mockReturnValue(undefined);
      mockConflictStorageService.saveConflict.mockResolvedValue(true);
      const recovery = await getProcessor('task:update')(
        reopened,
        { leaseSignal: new AbortController().signal, isCurrent: () => true },
      );

      expect(recovery).toBe(true);
      expect(mockPushTaskFromActionQueue).not.toHaveBeenCalled();
      expect(mockConflictStorageService.saveConflict).toHaveBeenCalledOnce();
      expect(mockActionQueueService.markActionResolvedWithoutRemote).toHaveBeenCalledWith(reopened.id);
    } finally {
      scheduleRetry.mockRestore();
      h.dispose();
    }
  });

  it('quarantines malformed pending-conflict bytes into exportable dead letter without losing raw marker on retry', async () => {
    const h = durableTaskAuthFixture();
    const scheduleRetry = vi.spyOn(h.storage, 'scheduleRetry').mockImplementation(() => {});
    const original = exactTaskAuthAction('update');
    const payload = original.payload as TaskPayload;
    payload.sourceUserId = h.owner;
    payload.writeIntent = 'task_full_upsert';
    const rawMarkerSuffix = `${TASK_CONFLICT_EVIDENCE_MARKER}%E0%A4%A\nlegacy-label | raw`;
    original.lastError = `${TASK_CONFLICT_EVIDENCE_PENDING_CODE} | malformed pending conflict ${rawMarkerSuffix}`;
    try {
      setupActionQueueProcessorsHarness();
      resetActionQueueTaskReplayMocks();
      mockAuthService.currentUserId.mockReturnValue(h.owner);
      const processorResult = await getProcessor('task:update')(
        original,
        { leaseSignal: new AbortController().signal, isCurrent: () => true },
      );
      expect(processorResult).toEqual(expect.objectContaining({ outcome: 'failed' }));
      expect(mockPushTaskFromActionQueue).not.toHaveBeenCalled();
      const invalidError = (processorResult as { error: QueueRetryError }).error;

      await h.backup.backupQueue([original], h.owner);
      h.queue.set([original]);
      expect(await h.storage.handleRetryDurably(original, invalidError)).toBe('dead-letter');
      expect(await h.backup.restoreQueue(h.owner)).toEqual([]);

      const deadLetters = await h.backup.restoreDeadLetters(h.owner);
      expect(deadLetters).toHaveLength(1);
      const deadLetter = deadLetters![0];
      expect(deadLetter.action.operationId).toBe(original.operationId);
      expect(deadLetter.action.payload).toEqual(original.payload);
      expect(deadLetter.action.lastError?.endsWith(rawMarkerSuffix)).toBe(true);

      const exported = JSON.parse(JSON.stringify({ deadLetters, cursor: 'unchanged' }));
      expect(exported.deadLetters[0].action.lastError.endsWith(rawMarkerSuffix)).toBe(true);
      expect(exported.deadLetters[0].action.payload).toEqual(original.payload);
      expect(exported.cursor).toBe('unchanged');

      const retried = buildDeadLetterRetryAction(exported.deadLetters[0].action, () => crypto.randomUUID());
      expect(retried.lastError).toBe(rawMarkerSuffix);
      expect(retried.lastError?.endsWith(rawMarkerSuffix)).toBe(true);
    } finally {
      scheduleRetry.mockRestore();
      h.dispose();
    }
  });

  it('durably reopens the exact transient task intent as processable and settles by original identity', async () => {
    const h = durableTaskAuthFixture();
    const original = exactTaskAuthAction('create');
    const scheduleRetry = vi.spyOn(h.storage, 'scheduleRetry').mockImplementation(() => {});
    try {
      await h.backup.backupQueue([original], h.owner);
      h.queue.set([original]);

      expect(await h.storage.handleRetryDurably(original, transientTaskAuthPendingError(original))).toBe('retry');
      expect(scheduleRetry).toHaveBeenCalledWith(QUEUE_CONFIG.RETRY_BASE_DELAY);

      const persisted = await h.backup.restoreQueue(h.owner);
      expect(persisted).toHaveLength(1);
      expect(persisted?.[0]).toMatchObject({
        id: original.id,
        operationId: original.operationId,
        payload: original.payload,
        retryCount: original.retryCount,
        errorType: 'deferred',
        syncState: 'retry_scheduled',
      });

      h.storage.reset();
      await h.storage.loadQueueFromStorage();
      expect(h.queue()).toHaveLength(1);
      const reopened = h.queue()[0];
      expect(reopened).toMatchObject({
        id: original.id,
        operationId: original.operationId,
        payload: original.payload,
        retryCount: original.retryCount,
        errorType: 'deferred',
        syncState: 'retry_scheduled',
      });
      expect(getQueuedActionSkipDecision({
        action: reopened,
        currentPendingActions: h.queue(),
        failedCreateEntities: new Set(),
      }).shouldSkip).toBe(false);

      await expect(h.storage.settleSuccessfulActionForOwner(h.owner, reopened.id)).resolves.toBe(true);
      expect(await h.backup.restoreQueue(h.owner)).toEqual([]);
    } finally {
      scheduleRetry.mockRestore();
      h.dispose();
    }
  });
});

describe('database transaction retry budget', () => {
  it.each(['40001', '40P01', '55P03'])('defers SQLSTATE %s at the retry limit', code => {
    const original = { ...action(), retryCount: 5 };
    const h = harness([original]);

    expect(h.controller.handleRetry(original, { code, message: 'transaction aborted' })).toBe('retry');
    expect(h.moveToDeadLetter).not.toHaveBeenCalled();
    expect(h.scheduleRetry).toHaveBeenCalledTimes(1);
  });
});

describe('current-owner durable failure settlement', () => {
  it('awaits a durable dead-letter acknowledgement and preserves pending on failure', async () => {
    const original = action(); const h = harness([original]);
    let acknowledge!: (value: null) => void;
    h.stage.mockImplementationOnce(() => new Promise<null>(resolve => { acknowledge = resolve; }));
    const pending = h.controller.handleRetryDurably(original, terminal);
    await vi.waitFor(() => expect(h.stage).toHaveBeenCalledOnce());
    expect(h.queue()).toEqual([original]); expect(h.notify).not.toHaveBeenCalled();
    acknowledge(null); await expect(pending).resolves.toBe('persistence-failed');
    expect(h.queue()).toEqual([original]); expect(h.failClosed).toHaveBeenCalled();
  });
  it.each(['retry', 'terminal'] as const)('refuses changed payload before %s without changing retry or removal state', async mode => {
    const original = action(); const newer = changed(original); const h = harness([newer]);
    expect(await h.controller.handleRetryDurably(original, mode === 'retry' ? 'Network timeout' : terminal)).toBe('persistence-failed');
    expect(h.queue()).toEqual([newer]); expect(h.stage).not.toHaveBeenCalled();
  });
  it.each(['entity', 'operation', 'handoff'] as const)('rejects %s identity drift without staging or retrying another operation', async drift => {
    const original = action(); const newer = structuredClone(original);
    if (drift === 'entity') newer.entityId = crypto.randomUUID();
    else if (drift === 'operation') newer.operationId = crypto.randomUUID();
    else newer.localHandoff = { kind: 'resolved-project-conflict', state: 'required', ownerUserId: 'owner-a',
      projectId: (newer.payload as TaskPayload).projectId, actionId: newer.id, operationId: newer.operationId,
      payloadDigest: 'different', conflictFingerprint: 'different' };
    const h = harness([newer]);
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('persistence-failed');
    expect(h.queue()).toEqual([newer]); expect(h.stage).not.toHaveBeenCalled();
  });
  it('does not publish a ghost dead-letter or delete pending intent when staging throws', async () => {
    const original = action(); const h = harness([original]); h.stage.mockRejectedValueOnce(new Error('IDB failed'));
    await expect(h.controller.handleRetryDurably(original, terminal)).resolves.toBe('persistence-failed');
    expect(h.queue()).toEqual([original]); expect(h.notify).not.toHaveBeenCalled(); expect(h.failClosed).toHaveBeenCalled();
  });
  it('refuses duplicate IDs rather than settling every matching record', async () => {
    const original = action(); const duplicate = changed(original); const h = harness([original, duplicate]);
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('persistence-failed');
    expect(h.queue()).toEqual([original, duplicate]); expect(h.stage).not.toHaveBeenCalled();
  });
  it('rechecks payload after dead-letter staging before deleting pending intent', async () => {
    const original = action(); const newer = changed(original); const h = harness([original]);
    h.stage.mockImplementationOnce(async (value, reason) => { h.setQueue([newer]); return { action: value, reason, failedAt: '2026-12-06T00:00:00Z' }; });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('persistence-failed');
    expect(h.queue()).toEqual([newer]); expect(h.notify).not.toHaveBeenCalled();
  });
  it('rejects same-owner ABA without freezing or publishing into the replacement session', async () => {
    const original = action(); const h = harness([original]);
    h.stage.mockImplementationOnce(async (value, reason) => { h.setOwner('owner-b'); h.setOwner('owner-a'); return { action: value, reason, failedAt: '2026-12-06T00:00:00Z' }; });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('missing');
    expect(h.queue()).toEqual([original]); expect(h.notify).not.toHaveBeenCalled(); expect(h.publish).not.toHaveBeenCalled(); expect(h.failClosed).not.toHaveBeenCalled();
  });
  it('leaves the original pending action when the fence retires before deletion updater executes', async () => {
    const original = action(); const h = harness([original]);
    h.persist.mockImplementationOnce(async (_owner, update) => update(h.queue()));
    h.persist.mockImplementationOnce(async (_owner, update) => { h.setOwner('owner-b'); return update(h.queue()); });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('missing');
    expect(h.queue()).toEqual([original]); expect(h.failClosed).not.toHaveBeenCalled(); expect(h.notify).not.toHaveBeenCalled();
  });
  it('reports an already committed removal without publishing into the replacement owner', async () => {
    const original = action(); const h = harness([original]);
    h.persist.mockImplementationOnce(async (_owner, update) => { const next = update(h.queue()); h.setQueue(next); return next; });
    h.persist.mockImplementationOnce(async (_owner, update) => { const next = update(h.queue()); h.setQueue(next); h.setOwner('owner-b'); return next; });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('dead-letter');
    expect(h.queue()).toEqual([]); expect(h.notify).not.toHaveBeenCalled(); expect(h.publish).not.toHaveBeenCalled();
  });
  it('does not publish or remove old-owner data when owner changes while staging', async () => {
    const original = action(); const h = harness([original]);
    h.stage.mockImplementationOnce(async (value, reason) => { h.setOwner('owner-b'); return { action: value, reason, failedAt: '2026-12-06T00:00:00Z' }; });
    expect(await h.controller.handleRetryDurably(original, terminal)).toBe('missing');
    expect(h.queue()).toEqual([original]); expect(h.notify).not.toHaveBeenCalled();
  });
});
