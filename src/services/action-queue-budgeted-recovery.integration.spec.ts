import { DestroyRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QUEUE_CONFIG } from '../config';
import { RetryQueueService } from '../app/core/services/sync/retry-queue.service';
import { createMockDestroyRef, mockSentryLazyLoaderService } from '../test-setup.mocks';
import { resetBrowserNetworkSuspensionTrackingForTests } from '../utils/browser-network-suspension';
import { AuthService } from './auth.service';
import { ActionQueueEnqueueMutationService } from './action-queue-enqueue-mutation.service';
import { LocalMutationStartupRecoveryService } from './local-mutation-startup-recovery.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import {
  mockLocalBackupUiRestorePreActionQueueFence,
  mockLoggerService,
  mockNetworkAwarenessService,
  mockRetryQueueService,
  mockSentryAlertService,
  mockSyncWriterLeaseService,
  mockToastService,
  mockWriteGuardService,
  resetActionQueueServiceMocks,
} from './action-queue-service-test-harness.spec-helpers';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { ActionQueueService } from './action-queue.service';
import { ActionQueueStorageService, LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { ActionQueueSyncWriterLeaseService } from './action-queue-sync-writer-lease.service';
import { ActionQueueViewStateService } from './action-queue-view-state.service';
import { buildAuthPendingRetryError } from './action-queue-retry-errors';
import type { ActionQueueProcessResult } from './action-queue-processing.types';
import type { QueuedAction } from './action-queue.types';
import { LoggerService } from './logger.service';
import { NetworkAwarenessService } from './network-awareness.service';
import { QueueBackupService } from './queue-backup.service';
import { SentryAlertService } from './sentry-alert.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { SyncWriterLeaseService } from './sync-writer-lease.service';
import { ToastService } from './toast.service';
import { UserSessionService } from './user-session.service';
import { WriteGuardService } from './write-guard.service';
import { LocalBackupUiRestorePreActionQueueFenceService } from './local-backup-ui-restore-pre-actionqueue-fence.service';

const TASK_COUNT = 38;

function createPendingQueue(): QueuedAction[] {
  const projectId = crypto.randomUUID();
  const createTaskId = crypto.randomUUID();
  const timestamp = Date.parse('2026-12-16T00:00:00.000Z');
  const actions: QueuedAction[] = [
    createTaskAction('create', createTaskId, projectId, timestamp),
    createTaskAction('update', createTaskId, projectId, timestamp + 1),
  ];
  for (let index = 0; index < TASK_COUNT - 2; index += 1) {
    actions.push(createTaskAction('update', crypto.randomUUID(), projectId, timestamp + index + 2));
  }
  return actions;
}

function createTaskAction(
  type: 'create' | 'update',
  taskId: string,
  projectId: string,
  timestamp: number,
): QueuedAction {
  return {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type,
    entityType: 'task',
    entityId: taskId,
    payload: {
      projectId,
      task: {
        id: taskId,
        title: `Queued ${type} ${taskId.slice(0, 8)}`,
        content: `offline-content-${taskId}`,
        stage: 1,
        parentId: null,
        order: timestamp,
        rank: timestamp,
        status: 'active',
        x: 0,
        y: 0,
        displayId: String(timestamp),
        createdDate: '2026-12-16T00:00:00.000Z',
      },
    },
    timestamp,
    localCommittedAt: timestamp,
    syncState: 'pending_sync',
    retryCount: 0,
    priority: 'normal',
  };
}

function createRealQueueFixture(ownerUserId: string) {
  const currentUserId = signal<string | null>(ownerUserId);
  const { destroyRef, destroy } = createMockDestroyRef();
  const injector = Injector.create({
    providers: [
      ActionQueueService,
      LocalMutationStartupRecoveryService,
      ActionQueueEnqueueMutationService,
      ActionQueueSyncWriterLeaseService,
      ActionQueueViewStateService,
      ActionQueueStorageService,
      ActionQueueOwnerStorageService,
      ActionQueueSchedulerService,
      QueueBackupService,
      { provide: LoggerService, useValue: mockLoggerService },
      { provide: ToastService, useValue: mockToastService },
      { provide: SentryAlertService, useValue: mockSentryAlertService },
      { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoaderService },
      { provide: NetworkAwarenessService, useValue: mockNetworkAwarenessService },
      { provide: RetryQueueService, useValue: mockRetryQueueService },
      {
        provide: LocalBackupUiRestorePreActionQueueFenceService,
        useValue: mockLocalBackupUiRestorePreActionQueueFence,
      },
      { provide: WriteGuardService, useValue: mockWriteGuardService },
      { provide: SyncWriterLeaseService, useValue: mockSyncWriterLeaseService },
      {
        provide: AuthService,
        useValue: {
          currentUserId: currentUserId,
          captureAuthIdentityFence: () => `auth:${currentUserId()}`,
        },
      },
      {
        provide: UserSessionService,
        useValue: {
          getCurrentSessionGeneration: () => 0,
          isSessionContextCurrent: (generation: number, owner: string) =>
            generation === 0 && owner === currentUserId(),
        },
      },
      { provide: DestroyRef, useValue: destroyRef },
    ],
  });

  let service!: ActionQueueService;
  let backup!: QueueBackupService;
  runInInjectionContext(injector, () => {
    service = injector.get(ActionQueueService);
    backup = injector.get(QueueBackupService);
  });

  return {
    ownerUserId,
    service,
    backup,
    dispose: () => {
      service.reset();
      destroy();
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${ownerUserId}`);
      localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerUserId}`);
    },
  };
}

function summarizeWave(result: ActionQueueProcessResult) {
  return {
    processed: result.processed,
    failed: result.failed,
    remaining: result.remaining,
    passStopReason: result.passStopReason ?? null,
    continuationScheduled: result.continuationScheduled ?? false,
  };
}

function expectExactIntent(actual: QueuedAction, expected: QueuedAction): void {
  expect(actual).toMatchObject({
    id: expected.id,
    operationId: expected.operationId,
    entityType: expected.entityType,
    entityId: expected.entityId,
    type: expected.type,
    payload: expected.payload,
    retryCount: expected.retryCount,
  });
}

describe('budgeted action queue recovery — real service, storage, scheduler and IndexedDB', () => {
  beforeEach(() => {
    resetBrowserNetworkSuspensionTrackingForTests();
    resetActionQueueServiceMocks();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));
    Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', writable: true, configurable: true });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    resetBrowserNetworkSuspensionTrackingForTests();
    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true });
  });

  it('preserves 38 durable pending actions across five budgeted waves, reopen, and dependent drain', async () => {
    const ownerUserId = crypto.randomUUID();
    const initialActions = createPendingQueue();
    const createAction = initialActions[0];
    const dependentUpdate = initialActions[1];
    const independentActions = initialActions.slice(2);

    let fixture = createRealQueueFixture(ownerUserId);
    let fixtureClosed = false;
    const scheduleRetry = vi.spyOn(fixture.service.storage, 'scheduleRetry');
    try {
      expect(await fixture.backup.backupQueue(initialActions, ownerUserId)).toBe(true);
      await fixture.service.reloadFromStorageForCurrentOwner();

      const loaded = fixture.service.pendingActions();
      expect(loaded).toHaveLength(TASK_COUNT);
      expect(loaded.map(action => action.id)).toEqual(initialActions.map(action => action.id));
      expect(loaded.every(action => action.retryCount === 0 && action.syncState === 'pending_sync')).toBe(true);
      for (const action of loaded) {
        expectExactIntent(action, initialActions.find(candidate => candidate.id === action.id)!);
      }

      const baselineById = new Map(loaded.map(action => [action.id, structuredClone(action)]));
      let authReady = false;
      const createAttempts: QueuedAction[] = [];
      const updateAttempts: QueuedAction[] = [];
      const finalAttempts: Array<{ kind: 'create' | 'update'; action: QueuedAction }> = [];
      const createProcessor = vi.fn(async (action: QueuedAction) => {
        createAttempts.push(structuredClone(action));
        if (!authReady) {
          return fixture.service.deferRetry(
            buildAuthPendingRetryError('task:create', createAction.entityId),
          );
        }
        return true;
      });
      const updateProcessor = vi.fn(async (action: QueuedAction) => {
        updateAttempts.push(structuredClone(action));
        if (!authReady && action.entityId === createAction.entityId) {
          throw new Error('dependent update executed before auth/create recovery');
        }
        return true;
      });
      fixture.service.registerProcessor('task:create', createProcessor);
      fixture.service.registerProcessor('task:update', updateProcessor);
      fixture.service.storage.isOnline = true;

      const waves: ActionQueueProcessResult[] = [];
      for (let wave = 0; wave < 5; wave += 1) {
        waves.push(await fixture.service.processQueue());
        // Intermediate continuations are armed through the real scheduler; clear
        // them so each bounded wave can be stepped and asserted deterministically.
        if (wave < 4) fixture.service.storage.clearRetryTimer();
      }

      expect(waves.map(summarizeWave)).toEqual([
        { processed: 7, failed: 1, remaining: 31, passStopReason: 'item-budget', continuationScheduled: true },
        { processed: 8, failed: 0, remaining: 23, passStopReason: 'item-budget', continuationScheduled: true },
        { processed: 8, failed: 0, remaining: 15, passStopReason: 'item-budget', continuationScheduled: true },
        { processed: 8, failed: 0, remaining: 7, passStopReason: 'item-budget', continuationScheduled: true },
        { processed: 5, failed: 0, remaining: 2, passStopReason: null, continuationScheduled: false },
      ]);

      expect(scheduleRetry.mock.calls.some(call => call[0] === 0 && call[1] === 'retry-timer')).toBe(true);
      expect(scheduleRetry.mock.calls).toContainEqual([QUEUE_CONFIG.RETRY_BASE_DELAY, 'retry-timer']);

      const pendingAfterWaves = fixture.service.pendingActions();
      expect(pendingAfterWaves).toHaveLength(2);
      expect(pendingAfterWaves.map(action => action.id)).toEqual([createAction.id, dependentUpdate.id]);
      const persistedAfterWaves = await fixture.backup.restoreQueue(ownerUserId);
      expect(persistedAfterWaves).toHaveLength(2);
      expect(persistedAfterWaves?.map(action => action.id)).toEqual([createAction.id, dependentUpdate.id]);

      const pendingCreate = pendingAfterWaves[0];
      const pendingDependent = pendingAfterWaves[1];
      expectExactIntent(pendingCreate, baselineById.get(createAction.id)!);
      expectExactIntent(pendingDependent, baselineById.get(dependentUpdate.id)!);
      expect(pendingCreate).toMatchObject({ errorType: 'deferred', syncState: 'retry_scheduled', retryCount: 0 });
      expect(pendingDependent).toMatchObject({ syncState: 'pending_sync', retryCount: 0 });

      expect(createAttempts).toHaveLength(1);
      expectExactIntent(createAttempts[0], baselineById.get(createAction.id)!);
      expect(updateAttempts).toHaveLength(independentActions.length);
      expect(new Set(updateAttempts.map(action => action.id)).size).toBe(independentActions.length);
      expect(updateAttempts.some(action => action.entityId === createAction.entityId)).toBe(false);
      for (const action of updateAttempts) {
        expectExactIntent(action, baselineById.get(action.id)!);
      }
      expect(fixture.service.deadLetterQueue()).toEqual([]);

      fixture.dispose();
      fixtureClosed = true;

      fixture = createRealQueueFixture(ownerUserId);
      try {
        await fixture.service.reloadFromStorageForCurrentOwner();
        expect(fixture.service.pendingActions()).toHaveLength(2);
        expect(fixture.service.pendingActions().map(action => action.id)).toEqual([
          createAction.id,
          dependentUpdate.id,
        ]);
        expectExactIntent(fixture.service.pendingActions()[0], baselineById.get(createAction.id)!);
        expectExactIntent(fixture.service.pendingActions()[1], baselineById.get(dependentUpdate.id)!);
        expect(fixture.service.pendingActions()[0]).toMatchObject({
          errorType: 'deferred',
          syncState: 'retry_scheduled',
          retryCount: 0,
        });

        authReady = true;
        const createRecoveryProcessor = vi.fn(async (action: QueuedAction) => {
          finalAttempts.push({ kind: 'create', action: structuredClone(action) });
          return true;
        });
        const updateRecoveryProcessor = vi.fn(async (action: QueuedAction) => {
          finalAttempts.push({ kind: 'update', action: structuredClone(action) });
          return true;
        });
        fixture.service.registerProcessor('task:create', createRecoveryProcessor);
        fixture.service.registerProcessor('task:update', updateRecoveryProcessor);
        fixture.service.storage.isOnline = true;

        const recoveryResult = await fixture.service.processQueue({ trigger: 'manual' });
        expect(recoveryResult).toMatchObject({ processed: 2, failed: 0, remaining: 0 });
        expect(fixture.service.pendingActions()).toEqual([]);
        expect(fixture.service.deadLetterQueue()).toEqual([]);
        expect(await fixture.backup.restoreQueue(ownerUserId)).toEqual([]);
        expect(finalAttempts.map(attempt => attempt.kind)).toEqual(['create', 'update']);
        expectExactIntent(finalAttempts[0].action, baselineById.get(createAction.id)!);
        expectExactIntent(finalAttempts[1].action, baselineById.get(dependentUpdate.id)!);
      } finally {
        fixture.dispose();
        fixtureClosed = true;
      }
    } finally {
      scheduleRetry.mockRestore();
      if (!fixtureClosed) fixture.dispose();
    }
  });
});