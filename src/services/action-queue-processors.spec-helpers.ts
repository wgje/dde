import { Injector, runInInjectionContext } from '@angular/core';
import { expect, it, vi } from 'vitest';

import {
  createRetryQueueServiceSpecHarness,
  type RetryQueueServiceSpecHarness,
} from '../app/core/services/sync/retry-queue-service.spec-fixture';
import type { RetryQueueItem } from '../app/core/services/sync/retry-queue.service';
import { buildConnectionReplayPayloadSignature } from '../app/core/services/sync/connection-sync-operations.helpers';

import {
  ConnectionSyncOperationsService,
  FocusConsoleSyncService,
  ProjectDataService,
  ProjectDeleteCoordinatorService,
  ProjectSaveFlightCoordinatorService,
  RealtimePollingService,
  RetryQueueEnqueueService,
  RetryQueueService,
  TaskSyncOperationsService,
  UserPreferencesSyncService,
} from '../core-bridge';
import { ActionQueueConnectionProcessorsService } from './action-queue-connection-processors.service';
import { ActionQueueAttachmentProcessorsService } from './action-queue-attachment-processors.service';
import {
  ActionQueueDurableRemovalController,
  type ActionQueueDurableRemovalControllerOptions,
} from './action-queue-durable-removal.controller';
import { ActionQueueProcessorsService } from './action-queue-processors.service';
import { ActionQueueProjectProcessorsService } from './action-queue-project-processors.service';
import { ActionQueueTaskFocusProcessorsService } from './action-queue-task-focus-processors.service';
import type { QueueProcessorContext } from './action-queue-processing.types';
import { ActionQueueService, type ActionQueueProcessorResult } from './action-queue.service';
import type { QueuedAction as QueuedActionModel } from './action-queue.types';
import { AuthService } from './auth.service';
import { ConflictStorageService } from './conflict-storage.service';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { QUEUE_BACKUP_DB_NAME, QueueBackupService } from './queue-backup.service';
import type { TaskWriteIntent } from './sync-rpc-client.service';
import { ToastService } from './toast.service';
import { UserSessionService } from './user-session.service';

export type QueuedAction = Omit<Partial<QueuedActionModel>, 'payload'> & { payload: unknown };
type RegisteredProcessor = (
  action: QueuedActionModel,
  context?: QueueProcessorContext,
) => Promise<ActionQueueProcessorResult>;
export type QueueSettlementSummary = {
  processed: number;
  failed: number;
  movedToDeadLetter: number;
  remaining: number;
  remoteSuccessCount: number;
  resolvedNoOpCount: number;
};
type MockRetryQueueItem = {
  type: 'project' | 'task' | 'connection';
  operation?: 'upsert' | 'delete';
  data: { id: string; syncSource?: string; name?: string; title?: string; source?: string; target?: string };
  sourceUserId: string;
  projectId?: string;
  taskIdsToDelete?: string[];
  writeIntent?: TaskWriteIntent;
  operationId?: string;
};

export const mockLoggerCategory = {
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
};
const mockLoggerService = { category: vi.fn(() => mockLoggerCategory) };

export const mockActionQueueService = {
  registerProcessor: vi.fn(),
  setProjectConflictHandoffRecoveryRequester: vi.fn(),
  requestProjectConflictHandoffRecovery: vi.fn(() => true),
  setQueueProcessCallbacks: vi.fn(),
  markActionSyncedRemotely: vi.fn(),
  markActionResolvedWithoutRemote: vi.fn(),
  moveToDeadLetter: vi.fn(),
  moveToDeadLetterDurably: vi.fn().mockResolvedValue('dead-letter'),
  moveToDeadLetterDurablyForOwner: vi.fn().mockResolvedValue('dead-letter'),
  deferRetry: vi.fn((error) => ({ outcome: 'defer-retry', error })),
  failRetry: vi.fn((error) => ({ outcome: 'failed', error })),
  discardActions: vi.fn(),
  settleProjectDeleteSuccessForOwner: vi.fn().mockResolvedValue(1),
  settleExactCurrentProjectDeleteSuccess: vi.fn().mockResolvedValue({ status: 'current', removedCount: 0 }),
  enqueueForOwner: vi.fn().mockResolvedValue('queued-owner-action'),
  getCurrentQueueViewGeneration: vi.fn(() => 1),
  getProjectMutationViewGeneration: vi.fn(() => 0),
  isQueueViewCurrent: vi.fn(() => true),
  subscribeToOwnerStorageLoadStateChanges: vi.fn(() => vi.fn()),
  queueFrozen: vi.fn(() => false),
  getCurrentOwnerStorageLoadState: vi.fn(() => 'loading' as const),
  getPendingActionsForProject: vi.fn((): unknown[] => []),
};

const mockAttachmentProcessors = {
  setupProcessors: vi.fn(() => {
    mockActionQueueService.registerProcessor('attachment:create', vi.fn().mockResolvedValue(true));
  }),
};

export const mockRetryQueueService = {
  removeByProjectIdDurablyForOwner: vi.fn().mockResolvedValue(true),
  getItems: vi.fn(() => []),
  findItemForOwner: vi.fn<(...args: unknown[]) => MockRetryQueueItem | undefined>(() => undefined),
};

// saveProjectSmart 已重命名为 ProjectSaveFlightCoordinatorService.save；二者共享同一 spy 以维持既有断言
const saveProjectResultFn = vi.fn().mockResolvedValue({ success: true, newVersion: 2 });
export const mockSyncService = {
  pauseRealtimeUpdates: vi.fn(),
  resumeRealtimeUpdates: vi.fn(),
  hasPendingRetryRecovery: vi.fn(() => false),
  markSyncRecoveredIfIdle: vi.fn(),
  save: saveProjectResultFn,
  saveProjectSmart: saveProjectResultFn,
  loadFullProjectOptimized: vi.fn().mockResolvedValue(null),
  deleteProjectFromCloud: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
  pushTask: vi.fn().mockResolvedValue(true),
  pushConnection: vi.fn().mockResolvedValue(true),
  buildActionQueueReplayPayloadSignature: vi.fn(buildConnectionReplayPayloadSignature),
  pushConnectionFromActionQueue: vi.fn().mockResolvedValue({ outcome: 'applied' }),
  deleteTask: vi.fn().mockResolvedValue(true),
  pullTasks: vi.fn().mockResolvedValue([]),
  readTaskStructureMembers: vi.fn().mockResolvedValue({ status: 'ok', raw: { members: [] } }),
  applyTaskStructureKeepChildren: vi.fn().mockResolvedValue({ status: 'applied', raw: {} }),
  getTaskStructureOperation: vi.fn().mockResolvedValue({ status: 'ok', raw: {} }),
  restoreTaskStructureOperation: vi.fn().mockResolvedValue({ status: 'applied', raw: {} }),
  restoreTaskOnly: vi.fn().mockResolvedValue({ status: 'applied', raw: {} }),
  saveUserPreferences: vi.fn().mockResolvedValue(true),
  saveFocusSession: vi.fn().mockResolvedValue({ ok: true }),
  upsertRoutineTask: vi.fn().mockResolvedValue({ ok: true }),
  incrementRoutineCompletion: vi.fn().mockResolvedValue({ ok: true }),
};

export const mockProjectStateService = {
  updateProjects: vi.fn(),
  getProject: vi.fn<(projectId: string) => { id: string; syncSource?: string } | undefined>(() => undefined),
  getProjectWithCurrentData: vi.fn<ProjectStateService['getProjectWithCurrentData']>(() => undefined),
  hasAuthoritativeProjectCatalog: vi.fn(() => true),
};
export const mockAuthService = {
  currentUserId: vi.fn<() => string | null>(() => 'test-user'),
  captureAuthIdentityFence: vi.fn(() => 'auth-fence'),
};
export const mockUserSessionService = {
  getCurrentSessionGeneration: vi.fn(() => 1),
  isSessionContextCurrent: vi.fn(() => true),
};
export const mockConflictStorageService = { saveConflict: vi.fn().mockResolvedValue(true), getConflict: vi.fn().mockResolvedValue(null) };
export const mockToastService = { warning: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() };

/** Retrieve the handler registered for a given action type */
export function getProcessor(type: string): (
  action: QueuedAction,
  context?: QueueProcessorContext,
) => Promise<ActionQueueProcessorResult> {
  const call = mockActionQueueService.registerProcessor.mock.calls.find(
    (c: unknown[]) => c[0] === type,
  ) as [string, RegisteredProcessor] | undefined;
  if (!call) throw new Error(`No processor registered for "${type}"`);
  return call[1] as unknown as (
    action: QueuedAction,
    context?: QueueProcessorContext,
  ) => Promise<ActionQueueProcessorResult>;
}

export function getSettledCallback(): (summary: QueueSettlementSummary) => void {
  const settledCallback = mockActionQueueService.setQueueProcessCallbacks.mock.calls[0]?.[2] as
    | ((summary: QueueSettlementSummary) => void)
    | undefined;

  expect(settledCallback).toBeTypeOf('function');
  if (!settledCallback) {
    throw new Error('Expected queue settled callback to be registered');
  }

  return settledCallback;
}

function resetProcessorHarnessMocks(): void {
  mockAuthService.currentUserId.mockReturnValue('test-user');
  mockAuthService.captureAuthIdentityFence.mockReturnValue('auth-fence');
  mockUserSessionService.getCurrentSessionGeneration.mockReturnValue(1);
  mockUserSessionService.isSessionContextCurrent.mockReturnValue(true);
  mockProjectStateService.getProject.mockReturnValue(undefined);
  mockProjectStateService.getProjectWithCurrentData.mockReturnValue(undefined);
  mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
  mockSyncService.saveProjectSmart.mockResolvedValue({ success: true, newVersion: 2 });
  mockSyncService.loadFullProjectOptimized.mockResolvedValue(null);
  mockSyncService.deleteProjectFromCloud.mockResolvedValue({ ok: true, value: undefined });
  mockSyncService.pushTask.mockResolvedValue(true);
  mockSyncService.pushConnection.mockResolvedValue(true);
  mockSyncService.pushConnectionFromActionQueue.mockReset();
  mockSyncService.pushConnectionFromActionQueue.mockResolvedValue({ outcome: 'applied' });
  mockSyncService.deleteTask.mockResolvedValue(true);
  mockSyncService.readTaskStructureMembers.mockReset();
  mockSyncService.readTaskStructureMembers.mockResolvedValue({ status: 'ok', raw: { members: [] } });
  mockSyncService.applyTaskStructureKeepChildren.mockReset();
  mockSyncService.applyTaskStructureKeepChildren.mockResolvedValue({ status: 'applied', raw: {} });
  mockSyncService.getTaskStructureOperation.mockReset();
  mockSyncService.getTaskStructureOperation.mockResolvedValue({ status: 'ok', raw: {} });
  mockSyncService.restoreTaskStructureOperation.mockReset();
  mockSyncService.restoreTaskStructureOperation.mockResolvedValue({ status: 'applied', raw: {} });
  mockSyncService.saveUserPreferences.mockResolvedValue(true);
  mockSyncService.saveFocusSession.mockResolvedValue({ ok: true });
  mockSyncService.upsertRoutineTask.mockResolvedValue({ ok: true });
  mockSyncService.incrementRoutineCompletion.mockResolvedValue({ ok: true });
  mockSyncService.hasPendingRetryRecovery.mockReset();
  mockSyncService.hasPendingRetryRecovery.mockReturnValue(false);
  mockSyncService.markSyncRecoveredIfIdle.mockReset();
  mockRetryQueueService.removeByProjectIdDurablyForOwner.mockReset();
  mockRetryQueueService.removeByProjectIdDurablyForOwner.mockResolvedValue(true);
  mockRetryQueueService.findItemForOwner.mockReset();
  mockRetryQueueService.findItemForOwner.mockReturnValue(undefined);
  mockConflictStorageService.saveConflict.mockResolvedValue(true);
  mockConflictStorageService.getConflict.mockReset();
  mockConflictStorageService.getConflict.mockResolvedValue(null);
  mockActionQueueService.getCurrentQueueViewGeneration.mockReturnValue(1);
  mockActionQueueService.getProjectMutationViewGeneration.mockReset();
  mockActionQueueService.getProjectMutationViewGeneration.mockReturnValue(0);
  mockActionQueueService.isQueueViewCurrent.mockReset();
  mockActionQueueService.isQueueViewCurrent.mockReturnValue(true);
  mockActionQueueService.getCurrentOwnerStorageLoadState.mockReset();
  mockActionQueueService.getCurrentOwnerStorageLoadState.mockReturnValue('loading');
  mockActionQueueService.moveToDeadLetterDurably.mockReset();
  mockActionQueueService.moveToDeadLetterDurably.mockResolvedValue('dead-letter');
  mockActionQueueService.moveToDeadLetterDurablyForOwner.mockReset();
  mockActionQueueService.moveToDeadLetterDurablyForOwner.mockResolvedValue('dead-letter');
  mockActionQueueService.settleProjectDeleteSuccessForOwner.mockReset();
  mockActionQueueService.settleProjectDeleteSuccessForOwner.mockResolvedValue(1);
  mockActionQueueService.settleExactCurrentProjectDeleteSuccess.mockReset();
  mockActionQueueService.settleExactCurrentProjectDeleteSuccess.mockResolvedValue({ status: 'current', removedCount: 0 });
}

function createActionQueueProcessorsInjector(): Injector {
  return Injector.create({
    providers: [
      { provide: ActionQueueProcessorsService, useClass: ActionQueueProcessorsService },
      { provide: ActionQueueProjectProcessorsService, useClass: ActionQueueProjectProcessorsService },
      { provide: ActionQueueConnectionProcessorsService, useClass: ActionQueueConnectionProcessorsService },
      { provide: ActionQueueTaskFocusProcessorsService, useClass: ActionQueueTaskFocusProcessorsService },
      { provide: ActionQueueAttachmentProcessorsService, useValue: mockAttachmentProcessors },
      { provide: LoggerService, useValue: mockLoggerService },
      { provide: ActionQueueService, useValue: mockActionQueueService },
      { provide: TaskSyncOperationsService, useValue: mockSyncService },
      { provide: ConnectionSyncOperationsService, useValue: mockSyncService },
      { provide: RealtimePollingService, useValue: mockSyncService },
      { provide: RetryQueueEnqueueService, useValue: mockSyncService },
      { provide: ProjectSaveFlightCoordinatorService, useValue: mockSyncService },
      { provide: ProjectDeleteCoordinatorService, useValue: mockSyncService },
      { provide: ProjectDataService, useValue: mockSyncService },
      { provide: UserPreferencesSyncService, useValue: mockSyncService },
      { provide: FocusConsoleSyncService, useValue: mockSyncService },
      { provide: RetryQueueService, useValue: mockRetryQueueService },
      { provide: ProjectStateService, useValue: mockProjectStateService },
      { provide: AuthService, useValue: mockAuthService },
      { provide: UserSessionService, useValue: mockUserSessionService },
      { provide: ConflictStorageService, useValue: mockConflictStorageService },
      { provide: ToastService, useValue: mockToastService },
    ],
  });
}

export function setupActionQueueProcessorsHarness(): {
  service: ActionQueueProcessorsService;
  injector: Injector;
} {
  vi.clearAllMocks();
  resetProcessorHarnessMocks();

  const injector = createActionQueueProcessorsInjector();
  const service = runInInjectionContext(injector, () => injector.get(ActionQueueProcessorsService));
  service.setProjectConflictHandler(vi.fn().mockResolvedValue(true));
  service.setupProcessors();

  return { service, injector };
}

export function createRealExactProjectDeleteSettlementHarness(ownerUserId: string): {
  controller: ActionQueueDurableRemovalController;
  queueBackup: QueueBackupService;
  destroy: () => void;
} {
  const injector = Injector.create({
    providers: [
      QueueBackupService,
      { provide: LoggerService, useValue: { category: () => mockLoggerCategory } },
    ],
  });
  const queueBackup = runInInjectionContext(injector, () => injector.get(QueueBackupService));
  let pendingActions: QueuedActionModel[] = [];
  const options: ActionQueueDurableRemovalControllerOptions = {
    getPendingActions: () => pendingActions,
    setPendingActions: queue => { pendingActions = queue; },
    filterPendingActions: predicate => {
      const previousLength = pendingActions.length;
      pendingActions = pendingActions.filter(predicate);
      return previousLength - pendingActions.length;
    },
    mapPendingActions: () => false,
    saveQueueToStorage: vi.fn(),
    persistQueueMutationForOwner: async (owner, updater) => {
      const result = await queueBackup.updateQueueStrictly(owner, updater);
      return result.status === 'committed' || result.status === 'no-write'
        ? result.queue
        : null;
    },
    persistQueueMutationStrictlyForOwner: (owner, updater) =>
      queueBackup.updateQueueStrictly(owner, updater),
    settleProjectDeleteSuccessForOwner: vi.fn().mockResolvedValue(0),
    getCurrentOwnerUserId: () => ownerUserId,
    isQueueViewCurrent: () => true,
    isStaleProcess: () => false,
    getStaleProcessPolicy: () => 'settle-owner',
    applyPersistedCurrentOwnerQueue: queue => { pendingActions = queue; },
    syncSentryContext: vi.fn(),
    warn: vi.fn(),
    warnSafely: vi.fn(),
    traceQueueTransitionReason: vi.fn(),
  };
  return {
    controller: new ActionQueueDurableRemovalController(options),
    queueBackup,
    destroy: () => (injector as Injector & { destroy?: () => void }).destroy?.(),
  };
}

export function deleteProcessorQueueBackupDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(QUEUE_BACKUP_DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('Failed to delete QueueBackup database'));
    request.onblocked = () => reject(new Error('QueueBackup database deletion blocked'));
  });
}

export function registerActionQueueProjectDeleteDurabilitySpecs(): void {
  it('project:delete exact-only settlement uses the real durable no-write path', async () => {
    await deleteProcessorQueueBackupDatabase().catch(() => undefined);
    const harness = createRealExactProjectDeleteSettlementHarness('test-user');
    const action = createProjectDeleteAction(
      'action-project-delete-exact-only', 'project-exact-only', 'operation-project-delete-exact-only',
    );
    await harness.queueBackup.backupQueue([action], 'test-user');
    mockActionQueueService.settleExactCurrentProjectDeleteSuccess.mockImplementationOnce(
      (owner, projectId, actionId, operationId) =>
        harness.controller.settleExactCurrentProjectDeleteSuccess(
          owner,
          projectId,
          actionId,
          operationId,
        ),
    );
    try {
      const result = await getProcessor('project:delete')(action);
      expect(result).toBe(true);
      await expect(harness.queueBackup.restoreQueue('test-user')).resolves.toEqual([action]);
      expect(mockActionQueueService.markActionSyncedRemotely).toHaveBeenCalledWith(action.id);
      expect(mockActionQueueService.settleProjectDeleteSuccessForOwner).not.toHaveBeenCalled();
    } finally {
      harness.destroy();
      await deleteProcessorQueueBackupDatabase().catch(() => undefined);
    }
  });

  it('project:delete defers when fallback-empty cannot prove the retained IDB item absent', async () => {
    await deleteRetryQueueDatabase();
    localStorage.clear();
    const projectId = '55555555-5555-4555-8555-555555555555';
    const ownerUserId = 'test-user';
    const operationId = '11111111-1111-4111-8111-111111111111';
    const action = createProjectDeleteAction(
      'action-project-delete-fallback-empty', projectId, operationId,
    );
    let seedHarness: RetryQueueServiceSpecHarness | null = null;
    let fallbackHarness: RetryQueueServiceSpecHarness | null = null;
    let reopenHarness: RetryQueueServiceSpecHarness | null = null;
    let finalHarness: RetryQueueServiceSpecHarness | null = null;
    try {
      seedHarness = await createRealRetryQueueHarness();
      seedHarness.service.add(
        'project', 'delete', { id: projectId }, projectId, ownerUserId,
        undefined, undefined, undefined, operationId,
      );
      seedHarness.service.add(
        'project', 'delete', { id: projectId }, projectId, 'other-user',
        undefined, undefined, undefined, '22222222-2222-4222-8222-222222222222',
      );
      await expect(seedHarness.service.persistNow()).resolves.toBe(true);
      await destroyRetryQueueHarness(seedHarness);
      seedHarness = null;
      fallbackHarness = await createFallbackLoadedRetryQueueHarness();
      delegateRetryQueueCleanup(fallbackHarness);
      const firstResult = await getProcessor('project:delete')(action);
      expect(firstResult).toEqual(expect.objectContaining({ outcome: 'defer-retry' }));
      expect(mockActionQueueService.settleExactCurrentProjectDeleteSuccess).not.toHaveBeenCalled();
      expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
      expect(mockActionQueueService.failRetry).not.toHaveBeenCalled();
      expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
      expect(action.retryCount).toBe(4);
      await destroyRetryQueueHarness(fallbackHarness);
      fallbackHarness = null;
      reopenHarness = await createRealRetryQueueHarness();
      expect(reopenHarness.service.findItemForOwner('project', projectId, ownerUserId))
        .toEqual(expect.objectContaining({ operationId }));
      mockActionQueueService.settleExactCurrentProjectDeleteSuccess.mockClear();
      mockActionQueueService.markActionSyncedRemotely.mockClear();
      delegateRetryQueueCleanup(reopenHarness);
      await expect(getProcessor('project:delete')(action)).resolves.toBe(true);
      expect(mockActionQueueService.settleExactCurrentProjectDeleteSuccess).toHaveBeenCalledOnce();
      expect(mockActionQueueService.markActionSyncedRemotely).toHaveBeenCalledOnce();
      await destroyRetryQueueHarness(reopenHarness);
      reopenHarness = null;
      finalHarness = await createRealRetryQueueHarness();
      expect(finalHarness.service.findItemForOwner('project', projectId, ownerUserId)).toBeUndefined();
      expect(finalHarness.service.findItemForOwner('project', projectId, 'other-user')).toBeTruthy();
    } finally {
      await destroyRetryQueueHarness(finalHarness);
      await destroyRetryQueueHarness(reopenHarness);
      await destroyRetryQueueHarness(fallbackHarness);
      await destroyRetryQueueHarness(seedHarness);
      await deleteRetryQueueDatabase();
    }
  });

  it('project cleanup rejects a new exact semantic match that appears before the delete commits', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const initial = createProjectDeleteRetryItem(
      'retry-initial', '10101010-1010-4010-8010-101010101010', 'test-user',
      '33333333-3333-4333-8333-333333333333',
    );
    const concurrent = createProjectDeleteRetryItem(
      'retry-concurrent', '10101010-1010-4010-8010-101010101010', 'test-user',
      '44444444-4444-4444-8444-444444444444',
    );
    harness.initDbSpy.mockClear().mockResolvedValue(createRetryQueueReadDb([
      { items: [initial] },
      { items: [concurrent] },
    ]));
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        '10101010-1010-4010-8010-101010101010',
        'test-user',
      )).resolves.toBe(false);
      // The in-transaction readback found a project row this cleanup never claimed. The
      // store transaction aborts, so no queue write or acknowledgement may happen.
      expect(harness.initDbSpy).toHaveBeenCalledOnce();
      expect(persistNowSpy).not.toHaveBeenCalled();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup deletes a verified persisted-only preimage inside the store transaction', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const projectId = '20202020-2020-4020-8020-202020202020';
    const initial = createProjectDeleteRetryItem(
      'retry-persisted-only', projectId, 'test-user',
      '55555555-5555-4555-8555-555555555555',
    );
    const store = createMutableRetryQueueDb([initial]);
    harness.initDbSpy.mockClear().mockResolvedValue(store.db);
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        projectId,
        'test-user',
      )).resolves.toBe(true);
      expect(store.deletedIds).toEqual([initial.id]);
      expect(store.rows.size).toBe(0);
      expect(persistNowSpy).toHaveBeenCalledOnce();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup aborts the store transaction when a concurrent match joins the project', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const projectId = '30303030-3030-4030-8030-303030303030';
    const initial = createProjectDeleteRetryItem(
      'retry-persisted-initial', projectId, 'test-user',
      '66666666-6666-4666-8666-666666666666',
    );
    const concurrent = createProjectDeleteRetryItem(
      'retry-persisted-concurrent', projectId, 'test-user',
      '77777777-7777-4777-8777-777777777777',
    );
    const store = createMutableRetryQueueDb([initial]);
    store.onGetAll = call => {
      if (call === 2) store.rows.set(concurrent.id, concurrent);
    };
    harness.initDbSpy.mockClear().mockResolvedValue(store.db);
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        projectId,
        'test-user',
      )).resolves.toBe(false);
      expect(store.deletedIds).toEqual([]);
      expect([...store.rows.keys()].sort()).toEqual([initial.id, concurrent.id].sort());
      expect(persistNowSpy).not.toHaveBeenCalled();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup rejects a new exact semantic match found by the post-commit readback', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const projectId = '40404040-4040-4040-8040-404040404040';
    const initial = createProjectDeleteRetryItem(
      'retry-readback-initial', projectId, 'test-user',
      '88888888-8888-4888-8888-888888888888',
    );
    const concurrent = createProjectDeleteRetryItem(
      'retry-readback-concurrent', projectId, 'test-user',
      '99999999-9999-4999-8999-999999999999',
    );
    const store = createMutableRetryQueueDb([initial]);
    store.onGetAll = call => {
      if (call === 3) store.rows.set(concurrent.id, concurrent);
    };
    harness.initDbSpy.mockClear().mockResolvedValue(store.db);
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        projectId,
        'test-user',
      )).resolves.toBe(false);
      expect(store.deletedIds).toEqual([initial.id]);
      expect(store.rows.has(concurrent.id)).toBe(true);
      expect(persistNowSpy).toHaveBeenCalledOnce();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup defers when a persisted-only preimage cannot be proven', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const projectId = '50505050-5050-4050-8050-505050505050';
    const unprovable = {
      ...createProjectDeleteRetryItem(
        'retry-persisted-unprovable', projectId, 'test-user',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ),
      actionQueueSupersessions: [{ token: 'unproven-reservation' }],
    } as unknown as RetryQueueItem;
    const store = createMutableRetryQueueDb([unprovable]);
    harness.initDbSpy.mockClear().mockResolvedValue(store.db);
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        projectId,
        'test-user',
      )).resolves.toBe(false);
      expect(store.deletedIds).toEqual([]);
      expect(store.rows.has(unprovable.id)).toBe(true);
      expect(persistNowSpy).not.toHaveBeenCalled();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup removes memory and persisted-only rows in one acknowledged pass', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const projectId = '60606060-6060-4060-8060-606060606060';
    const memoryOperationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const memoryItem = createProjectDeleteRetryItem(
      'retry-mixed-memory', projectId, 'test-user', memoryOperationId,
    );
    seedMemoryQueueItem(harness, memoryItem);
    const persisted = createProjectDeleteRetryItem(
      'retry-mixed-persisted', projectId, 'test-user',
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    );
    const store = createMutableRetryQueueDb([persisted]);
    harness.initDbSpy.mockClear().mockResolvedValue(store.db);
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        projectId,
        'test-user',
      )).resolves.toBe(true);
      expect(store.deletedIds).toEqual([persisted.id]);
      expect(store.rows.size).toBe(0);
      expect(harness.service.findItemForOwner('project', projectId, 'test-user')).toBeUndefined();
      // One write removes the memory row and feeds the post-commit readback.
      expect(persistNowSpy).toHaveBeenCalledOnce();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup withholds acknowledgement when the memory removal cannot persist', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const projectId = '70707070-7070-4070-8070-707070707070';
    const memoryOperationId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const memoryItem = createProjectDeleteRetryItem(
      'retry-mixed-rollback-memory', projectId, 'test-user', memoryOperationId,
    );
    seedMemoryQueueItem(harness, memoryItem);
    const persisted = createProjectDeleteRetryItem(
      'retry-mixed-rollback-persisted', projectId, 'test-user',
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    );
    const store = createMutableRetryQueueDb([persisted]);
    harness.initDbSpy.mockClear().mockResolvedValue(store.db);
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(false);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        projectId,
        'test-user',
      )).resolves.toBe(false);
      // The verified persisted-only preimage is deleted, but the unpersisted memory
      // removal is rolled back and the caller must not acknowledge the cleanup.
      expect(store.deletedIds).toEqual([persisted.id]);
      expect(harness.service.findItemForOwner('project', projectId, 'test-user'))
        .toEqual(expect.objectContaining({ operationId: memoryOperationId }));
      expect(persistNowSpy).toHaveBeenCalledOnce();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup aborts with zero deletions when a delete request errors', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const projectId = '80808080-8080-4080-8080-808080808080';
    const persisted = createProjectDeleteRetryItem(
      'retry-delete-request-error', projectId, 'test-user',
      'ffffffff-ffff-4fff-8fff-ffffffffffff',
    );
    const store = createMutableRetryQueueDb([persisted], { failDeleteRequest: true });
    harness.initDbSpy.mockClear().mockResolvedValue(store.db);
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        projectId,
        'test-user',
      )).resolves.toBe(false);
      expect(store.deletedIds).toEqual([]);
      expect(store.rows.has(persisted.id)).toBe(true);
      expect(persistNowSpy).not.toHaveBeenCalled();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup aborts with zero deletions when the store rejects a delete', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const projectId = '90909090-9090-4090-8090-909090909090';
    const persisted = createProjectDeleteRetryItem(
      'retry-delete-throws', projectId, 'test-user',
      '11111111-2222-4333-8444-555555555555',
    );
    const store = createMutableRetryQueueDb([persisted], { throwOnDelete: true });
    harness.initDbSpy.mockClear().mockResolvedValue(store.db);
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        projectId,
        'test-user',
      )).resolves.toBe(false);
      expect(store.deletedIds).toEqual([]);
      expect(store.rows.has(persisted.id)).toBe(true);
      expect(persistNowSpy).not.toHaveBeenCalled();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup reports failure, not a commit, when the snapshot is unreadable and abort is unavailable', async () => {
    const harness = await createFallbackLoadedRetryQueueHarness();
    const projectId = 'a0a0a0a0-a0a0-40a0-80a0-a0a0a0a0a0a0';
    const persisted = createProjectDeleteRetryItem(
      'retry-unreadable-snapshot', projectId, 'test-user',
      '66666666-7777-4888-8999-aaaaaaaaaaaa',
    );
    const store = createMutableRetryQueueDb(
      [persisted],
      { omitAbort: true, corruptGetAllCall: 2 },
    );
    harness.initDbSpy.mockClear().mockResolvedValue(store.db);
    const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
    try {
      await expect(harness.service.removeByProjectIdDurablyForOwner(
        projectId,
        'test-user',
      )).resolves.toBe(false);
      // Without the explicit abort verdict, transaction.oncomplete would report
      // 'committed' after an unreadable preimage and the caller would then write.
      expect(store.deletedIds).toEqual([]);
      expect(store.rows.has(persisted.id)).toBe(true);
      expect(persistNowSpy).not.toHaveBeenCalled();
    } finally {
      await destroyRetryQueueHarness(harness);
    }
  });

  it('project cleanup defers when a target id carries duplicate or cross-owner rows', async () => {
    const projectId = 'b0b0b0b0-b0b0-40b0-80b0-b0b0b0b0b0b0';
    const initial = createProjectDeleteRetryItem(
      'retry-duplicate-evidence', projectId, 'test-user',
      '12345678-1234-4234-8234-123456789abc',
    );
    const cases: Array<[string, RetryQueueItem]> = [
      ['identical duplicate', { ...initial }],
      ['cross-owner duplicate', { ...initial, sourceUserId: 'other-user' }],
    ];
    for (const [label, duplicate] of cases) {
      const harness = await createFallbackLoadedRetryQueueHarness();
      harness.initDbSpy.mockClear().mockResolvedValue(createRetryQueueReadDb([
        { items: [initial, duplicate] },
      ]));
      const persistNowSpy = vi.spyOn(harness.service, 'persistNow').mockResolvedValue(true);
      try {
        await expect(harness.service.removeByProjectIdDurablyForOwner(
          projectId,
          'test-user',
        ), label).resolves.toBe(false);
        // One read proves the duplicate id; no transaction may delete by that key.
        expect(harness.initDbSpy, label).toHaveBeenCalledOnce();
        expect(persistNowSpy, label).not.toHaveBeenCalled();
      } finally {
        await destroyRetryQueueHarness(harness);
      }
    }
  });
}

interface MutableRetryQueueStore {
  db: IDBDatabase;
  rows: Map<string, RetryQueueItem>;
  deletedIds: string[];
  onGetAll?: (call: number) => void;
}

interface MutableRetryQueueStoreOptions {
  /** Queue a request-level error for every delete instead of committing it. */
  failDeleteRequest?: boolean;
  /** Throw synchronously from store.delete, like a DataError. */
  throwOnDelete?: boolean;
  /** Simulate a transaction object without abort(), as non-indexedDB shims may do. */
  omitAbort?: boolean;
  /** Return a non-array from getAll() for the given 1-based transaction call. */
  corruptGetAllCall?: number;
}

/** Minimal store with real readwrite semantics: deletes apply only when the transaction completes. */
function createMutableRetryQueueDb(
  initialRows: RetryQueueItem[],
  options: MutableRetryQueueStoreOptions = {},
): MutableRetryQueueStore {
  const rows = new Map(initialRows.map(row => [row.id, row] as const));
  const deletedIds: string[] = [];
  const handle = { rows, deletedIds } as MutableRetryQueueStore;
  let getAllCalls = 0;
  handle.db = {
    transaction: () => {
      getAllCalls += 1;
      const callNumber = getAllCalls;
      handle.onGetAll?.(callNumber);
      let aborted = false;
      const pendingDeletes: string[] = [];
      const transaction: {
        oncomplete: null | (() => void);
        onerror: null | (() => void);
        onabort: null | (() => void);
        abort?: () => void;
        objectStore: () => unknown;
      } = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: () => ({
          getAll: () => {
            const snapshot = options.corruptGetAllCall === callNumber
              ? undefined
              : [...rows.values()];
            const request = {
              result: snapshot,
              onsuccess: null as null | (() => void),
              onerror: null as null | (() => void),
            };
            queueMicrotask(() => {
              request.onsuccess?.();
              if (aborted) return;
              // Commit one microtask later so a delete-request error queued by
              // store.delete is observed before the transaction completes.
              queueMicrotask(() => {
                if (aborted) return;
                for (const itemId of pendingDeletes) {
                  if (rows.delete(itemId)) deletedIds.push(itemId);
                }
                transaction.oncomplete?.();
              });
            });
            return request;
          },
          delete: (itemId: string) => {
            if (options.throwOnDelete) throw new Error('simulated store delete failure');
            pendingDeletes.push(itemId);
            const deleteRequest = { onerror: null as null | (() => void) };
            if (options.failDeleteRequest) {
              queueMicrotask(() => deleteRequest.onerror?.());
            }
            return deleteRequest;
          },
        }),
      };
      if (!options.omitAbort) {
        transaction.abort = () => {
          aborted = true;
          queueMicrotask(() => transaction.onabort?.());
        };
      }
      return transaction;
    },
  } as unknown as IDBDatabase;
  return handle;
}

type RetryQueueReadStep = { items: RetryQueueItem[] };
async function createFallbackLoadedRetryQueueHarness(): Promise<RetryQueueServiceSpecHarness> {
  const harness = createRetryQueueServiceSpecHarness({
    clearLocalStorage: false,
    initDb: async () => null,
    useRealLoadFromStorage: true,
  });
  await flushRetryQueueMicrotasks();
  await harness.service.reloadFromStorageForCurrentOwner();
  return harness;
}
async function createRealRetryQueueHarness(): Promise<RetryQueueServiceSpecHarness> {
  const harness = createRetryQueueServiceSpecHarness({ clearLocalStorage: false });
  await flushRetryQueueMicrotasks();
  harness.loadFromStorageSpy.mockRestore();
  harness.initDbSpy.mockRestore();
  await harness.service.reloadFromStorageForCurrentOwner();
  return harness;
}
async function destroyRetryQueueHarness(harness: RetryQueueServiceSpecHarness | null): Promise<void> {
  if (!harness) return;
  await harness.teardown();
  harness.loadFromStorageSpy.mockRestore();
  harness.initDbSpy.mockRestore();
}
async function flushRetryQueueMicrotasks(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await Promise.resolve();
  }
}

function createRetryQueueReadDb(steps: RetryQueueReadStep[]): IDBDatabase {
  let stepIndex = 0;
  return {
    transaction: () => {
      const step = steps[stepIndex++] ?? { items: [] };
      const request = { result: step.items } as IDBRequest<RetryQueueItem[]>;
      const transaction = {
        objectStore: () => ({
          getAll: () => {
            queueMicrotask(() => {
              request.onsuccess?.call(request, new Event('success'));
              transaction.oncomplete?.call(transaction, new Event('complete'));
            });
            return request;
          },
        }),
      } as unknown as IDBTransaction;
      return transaction;
    },
  } as unknown as IDBDatabase;
}

function createProjectDeleteRetryItem(
  id: string, projectId: string, sourceUserId: string, operationId: string,
): RetryQueueItem {
  return {
    id,
    type: 'project',
    operation: 'delete',
    data: { id: projectId },
    projectId,
    retryCount: 0,
    createdAt: 1,
    sourceUserId,
    operationId,
  };
}

/**
 * Seeds an in-memory-only queue row. The fallback harness refuses new durable enqueues
 * by design, so the mixed memory + persisted-only scenario writes the memory view directly.
 */
function seedMemoryQueueItem(
  harness: RetryQueueServiceSpecHarness,
  item: RetryQueueItem,
): void {
  const internals = harness.service as unknown as {
    queue: RetryQueueItem[];
    hiddenQueueItems: RetryQueueItem[];
  };
  internals.queue.push(item);
}

function createProjectDeleteAction(
  id: string, projectId: string, operationId: string,
): QueuedActionModel {
  return {
    id,
    operationId,
    type: 'delete',
    entityType: 'project',
    entityId: projectId,
    payload: { projectId, userId: 'test-user', sourceUserId: 'test-user' },
    timestamp: 1,
    retryCount: 4,
  };
}

function delegateRetryQueueCleanup(harness: RetryQueueServiceSpecHarness): void {
  mockRetryQueueService.removeByProjectIdDurablyForOwner.mockImplementation(
    (projectId, ownerUserId) =>
      harness.service.removeByProjectIdDurablyForOwner(projectId, ownerUserId),
  );
}

function deleteRetryQueueDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('nanoflow-retry-queue');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('Failed to delete RetryQueue database'));
    request.onblocked = () => reject(new Error('RetryQueue database deletion blocked'));
  });
}
