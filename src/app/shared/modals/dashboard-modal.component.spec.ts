import { Injector, computed, runInInjectionContext, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DashboardModalComponent, RESYNC_UI_TIMEOUT_MS } from './dashboard-modal.component';
import { SyncQueueStatusProjectionService } from '../components/sync-queue-status-projection.service';
import { ActionQueueService } from '../../../services/action-queue.service';
import { FocusConflictRecoveryService } from '../../../services/focus-conflict-recovery.service';
import { TaskReplayIdentityConflictRecoveryService } from '../../../services/task-replay-identity-conflict-recovery.service';
import { SyncStateService } from '../../core/services/sync/sync-state.service';
import { RetryQueueService } from '../../core/services/sync/retry-queue.service';
import { AuthService } from '../../../services/auth.service';
import { ConflictStorageService, toStoredConflictRecord } from '../../../services/conflict-storage.service';
import { ProjectOperationService } from '../../../services/project-operation.service';
import { UserSessionService } from '../../../services/user-session.service';
import { ToastService } from '../../../services/toast.service';
import { SentryLazyLoaderService } from '../../../services/sentry-lazy-loader.service';
import { SyncCoordinatorService } from '../../../services/sync-coordinator.service';
import { ConflictAutoResolverService } from '../../../services/conflict-auto-resolver.service';
import { LoggerService } from '../../../services/logger.service';
import { ProjectStore } from '../../core/state/stores';
import { ProjectStateService } from '../../../services/project-state.service';
import { DisasterBackupService, ExportConnectionIdentityVersionError } from '../../../services/disaster-backup.service';
import { createBackupPreferenceEvidenceIncompleteError } from '../../../services/disaster-backup-preference-evidence';
import {
  RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
  createRetryQueueRawInspectError,
} from '../../../services/retry-queue-raw-evidence';
import type { DeadLetterItem } from '../../../services/action-queue.types';
import type { Task } from '../../../models';
import type { ConflictRecord } from '../../../services/conflict-storage.helpers';
import type { LegacyRetryReviewEntry, RetryQueueItem } from '../../core/services/sync/retry-queue.types';
import { captureConflictFingerprint } from '../../../services/project-operation-conflict-fingerprint';
import { toConflictEvidenceSources } from '../../../services/conflict-evidence-export';
import { captureRemoteTombstonePreimage } from '../../../services/remote-tombstone-preimage.helpers';

function createConflictRecord(remoteSnapshotFresh = false): ConflictRecord {
  const now = '2026-03-30T00:00:00.000Z';
  return {
    projectId: 'proj-1',
    localProject: {
      id: 'proj-1',
      name: 'Local Project',
      description: '',
      createdDate: now,
      updatedAt: now,
      version: 2,
      tasks: [],
      connections: [],
    },
    remoteProject: {
      id: 'proj-1',
      name: 'Remote Project',
      description: '',
      createdDate: now,
      updatedAt: now,
      version: 3,
      tasks: [],
      connections: [],
    },
    remoteSnapshotFresh,
    conflictedAt: now,
    localVersion: 2,
    remoteVersion: 3,
    reason: 'version_mismatch',
    acknowledged: false,
  };
}

function createTombstoneConflictRecord(): ConflictRecord {
  const record = createConflictRecord(false);
  const local = createTask('task-tombstone', '本地待保留任务', '2026-03-30T00:05:00.000Z');
  const tombstone: Task = {
    ...local, title: '', content: '', updatedAt: '2026-03-30T00:10:00.000Z', deletedAt: '2026-03-30T00:10:00.000Z',
  };
  return {
    ...record,
    remoteProject: undefined,
    localProject: { ...record.localProject, tasks: [local] },
    operationConflicts: [{
      actionType: 'task:update', entityType: 'task', entityId: local.id, projectId: record.projectId,
      operationId: 'op-tombstone', localEntity: local, remoteEntity: tombstone,
      code: 'TASK_REMOTE_TOMBSTONE_NEWER', message: '云端已永久删除', conflictedAt: record.conflictedAt,
      reason: 'remote-tombstone',
      details: { remoteTombstone: { task_id: local.id, deleted_at: tombstone.deletedAt } },
    }],
  };
}

function createTask(id: string, title: string, updatedAt: string): Task {
  return {
    id,
    title,
    content: title,
    stage: null,
    parentId: null,
    order: 0,
    rank: 0,
    status: 'active' as const,
    x: 0,
    y: 0,
    createdDate: '2026-03-30T00:00:00.000Z',
    updatedAt,
    displayId: id,
  };
}

function createAlignedConflictRecord(projectId: string): ConflictRecord {
  const base = createConflictRecord(true);
  const task = createTask('task-aligned', '同一任务', base.conflictedAt);
  const localProject = { ...base.localProject, id: projectId, name: 'Aligned Project', tasks: [task] };
  const remoteProject = { ...base.remoteProject!, id: projectId, name: 'Aligned Project', tasks: [task] };
  return { ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true };
}

function createLegacyReviewEntry(overrides: Partial<LegacyRetryReviewEntry> = {}): LegacyRetryReviewEntry {
  const taskId = crypto.randomUUID();
  const now = '2026-12-15T00:00:00.000Z';
  return {
    ownerUserId: 'user-1',
    reason: 'expired-on-load',
    quarantinedAt: now,
    evidenceDigest: 'sha256:' + 'a'.repeat(64),
    item: {
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      type: 'task',
      operation: 'upsert',
      data: createTask(taskId, '待核对任务', now),
      projectId: crypto.randomUUID(),
      retryCount: 0,
      createdAt: Date.now(),
      sourceUserId: 'user-1',
    },
    ...overrides,
  };
}

function createConnection(id: string, source: string, target: string, title: string, updatedAt: string) {
  return {
    id,
    source,
    target,
    title,
    description: title,
    updatedAt,
  };
}


/** Owner index over the in-memory double; getAllConflicts reads through it. */
function ownerIndex(store: Map<string, unknown>): { getAll(ownerUserId: string): Record<string, unknown> } {
  return {
    getAll: (ownerUserId: string) => {
      const request: Record<string, unknown> = {};
      queueMicrotask(() => {
        request['result'] = [...store.values()].filter(
          value => (value as { ownerUserId?: string }).ownerUserId === ownerUserId,
        );
        (request['onsuccess'] as ((e: unknown) => void) | undefined)?.({});
      });
      return request;
    },
  };
}

/** Capture the constructor's own unawaited refresh so the test can await it. */
function captureCountRefreshes(): { pending: Promise<void>[]; restore(): void } {
  const pending: Promise<void>[] = [];
  const original = ConflictStorageService.prototype.refreshConflictCount;
  const spy = vi.spyOn(ConflictStorageService.prototype, 'refreshConflictCount')
    .mockImplementation(function (this: ConflictStorageService) {
      const promise = original.call(this);
      pending.push(promise);
      return promise;
    });
  return { pending, restore: () => spy.mockRestore() };
}

describe('DashboardModalComponent conflict resolution', () => {
  let component: DashboardModalComponent;
  let actionQueueOwnerLoadState: 'loading' | 'loaded' | 'unknown' = 'loaded';
  const actionQueueOwnerStorageListeners = new Set<() => void>();
  const notifyActionQueueOwnerStorageListeners = (): void => {
    actionQueueOwnerStorageListeners.forEach(listener => listener());
  };
  const actionQueueReloadImplementation = async (): Promise<void> => {
    actionQueueOwnerLoadState = 'loaded';
    notifyActionQueueOwnerStorageListeners();
  };

  const actionQueueMock = {
    queueSize: signal(0),
    deadLetterSize: signal(0),
    deadLetterQueue: signal<DeadLetterItem[]>([]),
    isProcessing: signal(false),
    processQueue: vi.fn().mockResolvedValue(undefined),
    getPendingActionsForProject: vi.fn((): unknown[] => []),
    retryDeadLetter: vi.fn(),
    dismissDeadLetter: vi.fn(),
    clearDeadLetterQueue: vi.fn(),
    getCurrentOwnerStorageLoadState: (): 'loading' | 'loaded' | 'unknown' => actionQueueOwnerLoadState,
    subscribeToOwnerStorageLoadStateChanges: (listener: () => void) => {
      actionQueueOwnerStorageListeners.add(listener);
      return () => { actionQueueOwnerStorageListeners.delete(listener); };
    },
    reloadFromStorageForCurrentOwner: vi.fn(actionQueueReloadImplementation),
  };

  const syncState = signal({
    isOnline: true,
    isSyncing: false,
    syncError: null as string | null,
    backgroundSyncNotice: null as string | null,
    cloudSyncPausedReason: null as 'no-session' | 'refresh-failed' | null,
    offlineMode: false,
  });

  const syncServiceMock = {
    syncState,
  };

  let retryQueueStateListener: (() => void) | null = null;
  const retryQueueMock = {
    processQueue: vi.fn().mockResolvedValue(undefined),
    getLegacyReviewEntries: vi.fn().mockResolvedValue([]),
    getLegacyReviewArchive: vi.fn().mockReturnValue([]),
    getLegacyReviewExportState: vi.fn().mockReturnValue(null),
    archiveLegacyReviewItem: vi.fn(),
    getItems: vi.fn((): RetryQueueItem[] => []),
    reloadFromStorageForCurrentOwner: vi.fn(async () => undefined),
    hasProjectRetryForOwner: vi.fn((): boolean => false),
    subscribeToPendingWriteStateChanges: vi.fn((listener: () => void) => {
      retryQueueStateListener = listener;
      return () => {
        if (retryQueueStateListener === listener) retryQueueStateListener = null;
      };
    }),
    recoverLegacyTaskUpsertReview: vi.fn(),
    recoverLegacyBlackBoxReview: vi.fn(),
    restoreLegacyBlackBoxReview: vi.fn(),
  };

  const authUserId = signal<string | null>('user-1');
  const authServiceMock = {
    currentUserId: authUserId,
    captureAuthIdentityFence: vi.fn(() => 'fence-1'),
  };

  const conflictStorageCount = signal(1);
  const conflictStorageMock = {
    getConflict: vi.fn(),
    getAllConflicts: vi.fn().mockResolvedValue([]),
    conflictCount: conflictStorageCount.asReadonly(),
    hasUnresolvedConflicts: computed(() => conflictStorageCount() > 0),
  };

  const projectOpsMock = {
    resolveConflict: vi.fn().mockResolvedValue(true),
    resolveConflictWithPlan: vi.fn().mockResolvedValue(true),
    confirmAlignedConflict: vi.fn().mockResolvedValue(true),
    readConflictResolutionFailure: vi.fn((): unknown => null),
    doesConflictFailureMatchStoredConflict: vi.fn(() => true),
  };

  const projectStoreMock = {
    getProject: vi.fn((): ReturnType<typeof createConflictRecord>['localProject'] | undefined => undefined),
  };

  const userSessionMock = {
    getCurrentSessionGeneration: vi.fn(() => 1),
    currentUserId: vi.fn(() => 'user-1'),
    isSessionContextCurrent: vi.fn(() => true),
  };

  const activeConflict = signal<{
    local: ReturnType<typeof createConflictRecord>['localProject'];
    remote: ReturnType<typeof createConflictRecord>['remoteProject'];
    projectId: string;
    conflictedAt?: string;
    remoteSnapshotFresh?: boolean;
  } | null>(null);
  const syncCoordinatorMock = {
    resyncActiveProject: vi.fn(),
    refreshConflictSnapshot: vi.fn(),
    probeCloudReachability: vi.fn().mockResolvedValue(true),
    captureConflict: vi.fn(),
    conflictData: activeConflict,
  };

  const toastMock = {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  };

  const projectStateMock = {
    getProjectsWithCurrentData: vi.fn((): Array<{ id: string }> => []),
    getProjectWithCurrentData: vi.fn((): unknown => undefined),
  };
  const disasterBackupMock = {
    buildLocalBlob: vi.fn().mockResolvedValue({ blob: new Blob(['{}']), deferredCloudUserState: false }),
    readRawExportEvidence: vi.fn(),
    readRetryQueueRawEvidenceForFailure: vi.fn(),
  };

  const focusConflictRecoveryMock = { inspectRemoteFocusConflict: vi.fn(), recoverRemoteFocusConflict: vi.fn() };
  const taskReplayConflictRecoveryMock = {
    inspectTaskReplayIdentityConflict: vi.fn(),
    recoverTaskReplayIdentityConflict: vi.fn(),
  };

  const loggerMock = {
    category: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };

  const recoverySentry = { captureMessage: vi.fn() };

  function conflictModalProviders() {
    return [
      SyncQueueStatusProjectionService,
      { provide: ActionQueueService, useValue: actionQueueMock },
      { provide: SyncStateService, useValue: syncServiceMock },
      { provide: RetryQueueService, useValue: retryQueueMock },
      { provide: AuthService, useValue: authServiceMock },
      { provide: ConflictStorageService, useValue: conflictStorageMock },
      { provide: ProjectOperationService, useValue: projectOpsMock },
      { provide: ToastService, useValue: toastMock },
      { provide: SyncCoordinatorService, useValue: syncCoordinatorMock },
      { provide: LoggerService, useValue: loggerMock },
      { provide: SentryLazyLoaderService, useValue: recoverySentry },
      { provide: ConflictAutoResolverService, useClass: ConflictAutoResolverService, deps: [LoggerService] },
      { provide: ProjectStore, useValue: projectStoreMock },
      { provide: ProjectStateService, useValue: projectStateMock },
      { provide: DisasterBackupService, useValue: disasterBackupMock },
      { provide: UserSessionService, useValue: userSessionMock },
      { provide: FocusConflictRecoveryService, useValue: focusConflictRecoveryMock },
      { provide: TaskReplayIdentityConflictRecoveryService, useValue: taskReplayConflictRecoveryMock },
    ];
  }

  beforeEach(() => {
    vi.clearAllMocks();
    syncCoordinatorMock.probeCloudReachability.mockReset().mockResolvedValue(true);
    syncCoordinatorMock.resyncActiveProject.mockReset().mockResolvedValue({ success: true, message: '同步完成' });
    retryQueueStateListener = null;
    authUserId.set('user-1');
    actionQueueOwnerLoadState = 'loaded';
    actionQueueOwnerStorageListeners.clear();
    actionQueueMock.isProcessing.set(false);
    actionQueueMock.deadLetterQueue.set([]);
    actionQueueMock.queueSize.set(0);
    actionQueueMock.processQueue.mockReset().mockResolvedValue(undefined);
    actionQueueMock.reloadFromStorageForCurrentOwner.mockReset().mockImplementation(actionQueueReloadImplementation);
    retryQueueMock.processQueue.mockReset().mockResolvedValue(undefined);
    retryQueueMock.reloadFromStorageForCurrentOwner.mockReset().mockResolvedValue(undefined);
    syncState.set({
      ...syncState(), isOnline: true, isSyncing: false, syncError: null, backgroundSyncNotice: null,
      cloudSyncPausedReason: null, offlineMode: false,
    });
    retryQueueMock.getLegacyReviewEntries.mockReset().mockResolvedValue([]);
    retryQueueMock.getLegacyReviewArchive.mockReset().mockReturnValue([]);
    retryQueueMock.getLegacyReviewExportState.mockReset().mockReturnValue(null);
    retryQueueMock.recoverLegacyTaskUpsertReview.mockReset();
    retryQueueMock.recoverLegacyBlackBoxReview.mockReset();
    retryQueueMock.restoreLegacyBlackBoxReview.mockReset();
    retryQueueMock.archiveLegacyReviewItem.mockReset();
    actionQueueMock.getPendingActionsForProject.mockReset().mockReturnValue([]);
    retryQueueMock.getItems.mockReset().mockReturnValue([]);
    retryQueueMock.hasProjectRetryForOwner.mockReset().mockReturnValue(false);
    conflictStorageCount.set(1);
    activeConflict.set(null);
    conflictStorageMock.getAllConflicts.mockReset();
    conflictStorageMock.getAllConflicts.mockResolvedValue([]);
    conflictStorageMock.getConflict.mockReset();
    projectOpsMock.resolveConflict.mockReset();
    projectOpsMock.resolveConflict.mockResolvedValue(true);
    projectOpsMock.resolveConflictWithPlan.mockReset();
    projectOpsMock.resolveConflictWithPlan.mockResolvedValue(true);
    projectOpsMock.confirmAlignedConflict.mockReset();
    projectOpsMock.confirmAlignedConflict.mockResolvedValue(true);
    projectStoreMock.getProject.mockReset();
    projectStoreMock.getProject.mockReturnValue(undefined);
    projectOpsMock.readConflictResolutionFailure.mockReset();
    projectOpsMock.readConflictResolutionFailure.mockReturnValue(null);
    projectStateMock.getProjectWithCurrentData.mockReset();
    projectStateMock.getProjectWithCurrentData.mockReturnValue(undefined);
    projectOpsMock.doesConflictFailureMatchStoredConflict.mockReset();
    projectOpsMock.doesConflictFailureMatchStoredConflict.mockReturnValue(true);
    disasterBackupMock.readRetryQueueRawEvidenceForFailure.mockReset();
    focusConflictRecoveryMock.recoverRemoteFocusConflict.mockReset();
    focusConflictRecoveryMock.inspectRemoteFocusConflict.mockReset();
    taskReplayConflictRecoveryMock.inspectTaskReplayIdentityConflict.mockReset();
    taskReplayConflictRecoveryMock.recoverTaskReplayIdentityConflict.mockReset();

    const injector = Injector.create({
      providers: conflictModalProviders(),
    });

    component = runInInjectionContext(injector, () => new DashboardModalComponent());
  });

  it('refreshes the selected conflict only and never starts an active project upload', async () => {
    const record = { ...createConflictRecord(false), ownerUserId: 'user-1' };
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    await component.loadConflicts();
    syncCoordinatorMock.refreshConflictSnapshot.mockResolvedValueOnce({
      success: true, message: '仅更新了云端快照', conflictDetected: true,
    });
    await component.resyncProject(component.conflictItems()[0]);
    expect(syncCoordinatorMock.resyncActiveProject).not.toHaveBeenCalled();
    expect(syncCoordinatorMock.refreshConflictSnapshot).toHaveBeenCalledWith(
      record.projectId, expect.any(String), expect.any(AbortSignal),
    );
    expect(component.manualSyncResult()?.message).toBe('仅更新了云端快照');
    expect(component.conflictItems()).toHaveLength(1);
  });

  it('releases the resync button on a bounded timeout and aborts the operation', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      syncCoordinatorMock.resyncActiveProject.mockImplementationOnce((options?: { signal?: AbortSignal }) => {
        signal = options?.signal;
        return new Promise(() => undefined);
      });

      const operation = component.resyncProject();
      expect(component.isResyncing()).toBe(true);

      await vi.advanceTimersByTimeAsync(RESYNC_UI_TIMEOUT_MS);
      await operation;

      expect(signal?.aborted).toBe(true);
      expect(component.isResyncing()).toBe(false);
      expect(component.manualSyncResult()).toEqual({
        title: '同步暂时未完成',
        message: '云端结果尚未确认，本地数据已保留；请稍后重新同步核对',
      });
      expect(toastMock.error).toHaveBeenCalledWith(
        '同步暂时未完成',
        '云端结果尚未确认，本地数据已保留；请稍后重新同步核对',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a friendly state when resync returns no result', async () => {
    syncCoordinatorMock.resyncActiveProject.mockResolvedValueOnce(null);

    await component.resyncProject();

    expect(component.isResyncing()).toBe(false);
    expect(component.manualSyncResult()).toEqual({
      title: '同步未完成',
      message: '云端状态未能确认，本地数据未改动；请稍后重试',
    });
    expect(toastMock.error).toHaveBeenCalledWith(
      '同步未完成',
      '云端状态未能确认，本地数据未改动；请稍后重试',
    );
  });

  it('shows a friendly state when resync rejects', async () => {
    syncCoordinatorMock.resyncActiveProject.mockRejectedValueOnce(new Error('network suspended'));

    await component.resyncProject();

    expect(component.isResyncing()).toBe(false);
    expect(component.manualSyncResult()).toEqual({
      title: '同步错误',
      message: '重新同步时发生意外错误，本地数据未改动',
    });
    expect(toastMock.error).toHaveBeenCalledWith(
      '同步错误',
      '重新同步时发生意外错误，本地数据未改动',
    );
  });

  it('shows the service failure message and restores the resync button', async () => {
    syncCoordinatorMock.resyncActiveProject.mockResolvedValueOnce({
      success: false,
      message: '同步读取超时，本地数据未改动；请检查网络后重试',
    });

    await component.resyncProject();

    expect(component.isResyncing()).toBe(false);
    expect(component.manualSyncResult()).toEqual({
      title: '同步失败',
      message: '同步读取超时，本地数据未改动；请检查网络后重试',
    });
    expect(toastMock.error).toHaveBeenCalledWith(
      '同步失败',
      '同步读取超时，本地数据未改动；请检查网络后重试',
    );
  });

  it('uses the exact active conflict freshness when a restored conflict demotes its persisted snapshot', async () => {
    const local = createTask('task-1', 'Local', '2026-03-30T00:00:00.000Z');
    const remote = createTask('task-1', 'Remote', '2026-03-30T01:00:00.000Z');
    const record = createConflictRecord(true);
    record.localProject.tasks = [local];
    record.remoteProject!.tasks = [remote];
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    activeConflict.set({
      local: record.localProject,
      remote: record.remoteProject,
      projectId: record.projectId,
      conflictedAt: record.conflictedAt,
      remoteSnapshotFresh: false,
    });

    await component.loadConflicts();

    const [item] = component.conflictItems();
    expect(item.remoteSnapshotFresh).toBe(false);
    expect(item.remoteTasks).toEqual([]);
    expect(item.conflictKey).toContain(':stale');
  });

  it('never promotes a persisted stale snapshot when the active conflict is fresh', async () => {
    const record = createConflictRecord(false);
    record.remoteProject!.tasks = [createTask('task-1', 'Remote', '2026-03-30T01:00:00.000Z')];
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    activeConflict.set({
      local: record.localProject,
      remote: record.remoteProject!,
      projectId: record.projectId,
      conflictedAt: record.conflictedAt,
      remoteSnapshotFresh: true,
    });

    await component.loadConflicts();

    expect(component.conflictItems()[0].remoteSnapshotFresh).toBe(false);
    expect(component.conflictItems()[0].remoteTasks).toEqual([]);
    expect(component.conflictItems()[0].conflictKey).toContain(':stale');
  });

  it('does not apply active freshness from a different conflict round', async () => {
    const record = createConflictRecord(true);
    record.remoteProject!.tasks = [createTask('task-1', 'Remote', '2026-03-30T01:00:00.000Z')];
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    activeConflict.set({
      local: record.localProject,
      remote: record.remoteProject,
      projectId: record.projectId,
      conflictedAt: '2026-03-30T02:00:00.000Z',
      remoteSnapshotFresh: false,
    });

    await component.loadConflicts();

    expect(component.conflictItems()[0].remoteSnapshotFresh).toBe(true);
    expect(component.conflictItems()[0].conflictKey).toContain(':fresh');
  });

  it('uses the current remote project snapshot instead of historical operation evidence', async () => {
    const current = createTask('task-1', 'Current cloud task', '2026-12-01T10:00:00.000Z');
    const historical = createTask('task-1', 'Historical cloud task', '2026-12-01T09:00:00.000Z');
    const local = createTask('task-1', 'Local edit', '2026-12-01T09:30:00.000Z');
    const base = createConflictRecord(true);
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([{
      ...base,
      remoteProject: { ...base.remoteProject, tasks: [current] },
      operationConflicts: [{
        actionType: 'task:update', entityType: 'task', entityId: 'task-1', projectId: 'proj-1',
        operationId: 'old-attempt', localEntity: local, remoteEntity: historical,
        message: 'Version conflict', conflictedAt: '2026-12-01T09:31:00.000Z', reason: 'remote-newer',
      }],
      fieldConflicts: [{
        entityType: 'task', entityId: 'task-1', field: 'title',
        localValue: '"Local edit"', remoteValue: '"Current cloud task"',
        localUpdatedAt: '2026-12-01T09:30:00.000Z', remoteUpdatedAt: '2026-12-01T10:00:00.000Z',
        baseUpdatedAt: null, baseEvidence: 'unavailable', valueTruncated: false, source: 'project-sync',
      }],
    }]);
    await component.loadConflicts();
    expect(component.conflictItems()[0].remoteTasks).toEqual([current]);
    expect(component.conflictItems()[0].fieldConflicts).toEqual([{
      entityType: 'task', entityId: 'task-1', field: 'title',
      localValue: '"Local edit"', remoteValue: '"Current cloud task"',
      localUpdatedAt: '2026-12-01T09:30:00.000Z', remoteUpdatedAt: '2026-12-01T10:00:00.000Z',
      baseUpdatedAt: null, baseEvidence: 'unavailable', valueTruncated: false, source: 'project-sync',
    }]);
    expect(component.conflictItems()[0].operationConflictSummaries[0]).toMatchObject({
      remoteSummary: 'Current cloud task',
      historicalRemoteSummary: 'Historical cloud task',
      hasLatestRemoteSnapshot: true,
    });
    const summaryId = component.conflictItems()[0].operationConflictSummaries[0].id;
    expect(component.expandedOperationEvidence().has(summaryId)).toBe(false);
    component.toggleOperationEvidence(summaryId);
    expect(component.expandedOperationEvidence().has(summaryId)).toBe(true);
    component.toggleOperationEvidence(summaryId);
    expect(component.expandedOperationEvidence().has(summaryId)).toBe(false);
  });

  it('explains missing per-attempt snapshots and separates objects from attempt history', async () => {
    const remote = createTask('task-1', 'Current cloud task', '2026-12-01T10:00:00.000Z');
    const local = createTask('task-1', 'Local edit', '2026-12-01T09:30:00.000Z');
    const base = createConflictRecord(true);
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([{
      ...base,
      remoteProject: { ...base.remoteProject, tasks: [remote] },
      operationConflicts: ['attempt-1', 'attempt-2'].map(operationId => ({
        actionType: 'task:update', entityType: 'task', entityId: 'task-1', projectId: 'proj-1',
        operationId, localEntity: local, message: 'Version conflict',
        conflictedAt: '2026-12-01T09:31:00.000Z', reason: 'remote-newer',
      })),
    }]);
    await component.loadConflicts();
    const item = component.conflictItems()[0];
    expect(item.operationConflictSummaries).toHaveLength(2);
    expect(item).toMatchObject({ operationConflictEntityCount: 1 });
    expect(item.operationConflictSummaries[0]).toMatchObject({
      remoteSummary: 'Current cloud task', operationId: 'attempt-1',
      conflictedAt: '2026-12-01T09:31:00.000Z',
      hasLatestRemoteSnapshot: true,
    });
    expect(item.operationConflictSummaries[0].historicalRemoteSummary).toBeUndefined();
    expect(item.operationConflictSummaries[0]).toHaveProperty('snapshotNote');
  });

  it('prefers validated current Store evidence over the stale attempted queue payload', async () => {
    const current = createTask('task-1', 'Current Store version', '2026-03-30T00:08:00.000Z');
    const attempted = createTask('task-1', 'Attempted queue payload', '2026-03-30T00:04:00.000Z');
    const remote = createTask('task-1', 'Remote version', '2026-03-30T00:10:00.000Z');
    const record = {
      ...createConflictRecord(false),
      localProject: { ...createConflictRecord(false).localProject, tasks: [current] },
      operationConflicts: [{
        actionType: 'task:update' as const, entityType: 'task' as const, entityId: 'task-1',
        projectId: 'proj-1', operationId: 'op-current-evidence', localEntity: attempted,
        remoteEntity: remote, message: 'Version conflict', conflictedAt: '2026-03-30T00:11:00.000Z',
        reason: 'remote-newer' as const,
        details: {
          currentLocalEntity: current, currentStoreNewer: true, localSnapshotSource: 'current-store',
        },
      }],
    };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);

    await component.loadConflicts();

    const conflict = component.conflictItems()[0];
    expect(conflict.localTasks).toEqual([current]);
    expect(conflict.operationConflictSummaries[0]).toMatchObject({
      localSummary: 'Current Store version',
      attemptedLocalSummary: 'Attempted queue payload',
    });
  });

  it('在仅同步元数据和历史操作证据不同时，为 0 差异冲突提供显式一致确认', async () => {
    const base = createConflictRecord(true);
    const projectId = 'proj-aligned';
    const localTask = {
      ...createTask('task-1', '已对齐任务', '2026-03-30T00:05:00.000Z'),
      content: '本地与远端一致的内容',
    };
    const remoteTask = {
      ...localTask,
      updatedAt: '2026-03-30T00:10:00.000Z',
      structureRevision: '7',
    };
    const attemptedLocal = { ...localTask, content: '更早的尝试写入内容' };
    const localProject = {
      ...base.localProject,
      id: projectId,
      name: 'Aligned Project',
      tasks: [localTask],
      version: 2,
    };
    const remoteProject = {
      ...base.remoteProject!,
      id: projectId,
      name: 'Aligned Project',
      tasks: [remoteTask],
      version: 3,
      updatedAt: '2026-03-30T00:10:00.000Z',
    };
    const record: ConflictRecord = {
      ...base,
      projectId,
      localProject,
      remoteProject,
      remoteSnapshotFresh: true,
      operationConflicts: [{
        actionId: 'action-aligned',
        actionType: 'task:update',
        entityType: 'task',
        entityId: localTask.id,
        projectId,
        operationId: 'operation-aligned',
        localEntity: attemptedLocal,
        remoteEntity: remoteTask,
        message: '远端任务更新较新',
        details: {
          currentStoreNewer: true,
          localSnapshotSource: 'current-store',
          currentLocalEntity: localTask,
        },
        conflictedAt: base.conflictedAt,
        reason: 'remote-newer',
      }],
    };
    conflictStorageMock.getAllConflicts
      .mockResolvedValueOnce([record])
      .mockResolvedValueOnce([]);
    projectStoreMock.getProject.mockReturnValue(localProject);

    await component.loadConflicts();

    const conflict = component.conflictItems()[0];
    expect(conflict.alignedProjectContent).toBe(true);
    expect(component.taskDifferenceCount(conflict)).toBe(0);
    expect(component.canConfirmAlignedResolution(conflict)).toBe(true);
    expect(component.canApplySelectiveResolution(conflict)).toBe(false);

    await component.confirmAlignedResolution(conflict);

    expect(projectOpsMock.confirmAlignedConflict).toHaveBeenCalledWith(projectId, {
      expectedResolutionFingerprint: conflict.resolutionFingerprint,
    });
    expect(toastMock.success).toHaveBeenCalledWith(
      '已确认一致并归档',
      '原冲突与操作证据仍可导出。',
    );
  });

  it('项目元数据不同时即使任务 0 差异也不得走一致确认捷径', async () => {
    const base = createConflictRecord(true);
    const task = createTask('task-1', '相同任务', '2026-03-30T00:05:00.000Z');
    const projectId = 'proj-metadata-diff';
    const localProject = { ...base.localProject, id: projectId, name: 'Local Project', tasks: [task] };
    const remoteProject = { ...base.remoteProject!, id: projectId, name: 'Remote Project', tasks: [task] };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([{
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
    }]);
    projectStoreMock.getProject.mockReturnValue(localProject);

    await component.loadConflicts();

    const conflict = component.conflictItems()[0];
    expect(component.taskDifferenceCount(conflict)).toBe(0);
    expect(conflict.alignedProjectContent).toBe(false);
    expect(component.canConfirmAlignedResolution(conflict)).toBe(false);
  });

  it('仍有待删除意图时不得把 0 差异冲突按其一致归档', async () => {
    const base = createConflictRecord(true);
    const task = createTask('task-1', '相同任务', '2026-03-30T00:05:00.000Z');
    const projectId = 'proj-pending-delete';
    const localProject = { ...base.localProject, id: projectId, name: 'Aligned', tasks: [task] };
    const remoteProject = { ...base.remoteProject!, id: projectId, name: 'Aligned', tasks: [task] };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([{
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
      pendingTaskDeleteIds: [task.id],
    }]);
    projectStoreMock.getProject.mockReturnValue(localProject);

    await component.loadConflicts();

    const conflict = component.conflictItems()[0];
    expect(component.taskDifferenceCount(conflict)).toBe(0);
    expect(conflict.alignedProjectContent).toBe(false);
    expect(conflict.hasPendingTaskDeletes).toBe(true);
    expect(component.canConfirmAlignedResolution(conflict)).toBe(false);
  });

  it('创建时间等此前遗漏的任务差异会进入当前投影，不再出现 0/0 死路', async () => {
    const base = createConflictRecord(true);
    const projectId = 'proj-created-date-diff';
    const taskId = 'task-created-date';
    const localTask: Task = {
      ...createTask(taskId, '同一任务', base.conflictedAt),
      createdDate: '2026-03-30T00:00:00.000Z',
    };
    const remoteTask: Task = { ...localTask, createdDate: '2026-03-30T00:00:03.000Z' };
    const localProject = { ...base.localProject, id: projectId, name: 'Aligned', description: '', tasks: [localTask] };
    const remoteProject = { ...base.remoteProject!, id: projectId, name: 'Aligned', description: '', tasks: [remoteTask] };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([{
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
    }]);
    projectStoreMock.getProject.mockReturnValue(localProject);

    await component.loadConflicts();

    const conflict = component.conflictItems()[0];
    expect(conflict.alignedProjectContent).toBe(false);
    expect(component.taskDifferenceCount(conflict)).toBe(1);
    expect(component.taskChoiceCount(conflict)).toBe(1);
    expect(component.conflictChoiceCount(conflict)).toBe(1);
    expect(component.canConfirmAlignedResolution(conflict)).toBe(false);
    expect(component.canShowSelectiveFooter(conflict)).toBe(true);
    expect(component.canShowWholeProjectFooter(conflict)).toBe(false);
  });

  it.each(['local', 'remote'] as const)(
    '隐藏字段差异选择 %s 后进入提交计划，不会被解决器静默忽略',
    async choice => {
      const base = createConflictRecord(true);
      const projectId = 'proj-hidden-plan';
      const taskId = 'task-hidden-plan';
      const localDeletedConnection = createConnection(
        'conn-hidden-local', taskId, 'target-local', '本地删除连接', base.conflictedAt,
      );
      const remoteDeletedConnection = createConnection(
        'conn-hidden-remote', taskId, 'target-remote', '云端删除连接', base.conflictedAt,
      );
      const localTask: Task = {
        ...createTask(taskId, '同一任务', base.conflictedAt),
        createdDate: '2026-03-30T00:00:00.000Z',
        completedAt: '2026-03-30T00:01:00.000Z',
        deletedAt: '2026-03-30T00:02:00.000Z',
        deletedMeta: { parentId: 'local-parent', stage: 1, order: 2, rank: 3000, x: 1, y: 2 },
        deletedConnections: [localDeletedConnection],
      };
      const remoteTask: Task = {
        ...localTask,
        createdDate: '2026-03-30T00:00:05.000Z',
        completedAt: '2026-03-30T00:06:00.000Z',
        deletedAt: '2026-03-30T00:07:00.000Z',
        deletedMeta: { parentId: null, stage: 2, order: 3, rank: 4000, x: 3, y: 4 },
        deletedConnections: [remoteDeletedConnection],
      };
      const localProject = {
        ...base.localProject, id: projectId, name: 'Aligned', description: '', tasks: [localTask],
      };
      const remoteProject = {
        ...base.remoteProject!, id: projectId, name: 'Aligned', description: '', tasks: [remoteTask],
      };
      const record: ConflictRecord = {
        ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
      };
      conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
      conflictStorageMock.getConflict.mockResolvedValue(record);
      projectStoreMock.getProject.mockReturnValue(localProject);

      await component.loadConflicts();
      const initial = component.conflictItems()[0];
      expect(component.taskChoiceCount(initial)).toBe(1);
      expect(initial.contentAnalysis?.taskDiffs[0]?.fields.map(field => field.field))
        .toEqual(expect.arrayContaining([
          'createdDate', 'completedAt', 'deletedAt', 'deletedMeta', 'deletedConnections',
        ]));
      expect(component.canApplySelectiveResolution(initial)).toBe(false);

      component.onTaskSelectionChange(projectId, new Map([[taskId, choice]]));
      const selected = component.conflictItems()[0];
      expect(component.canApplySelectiveResolution(selected)).toBe(true);

      vi.spyOn(component, 'loadConflicts').mockResolvedValue(undefined);
      await component.applySelectiveResolution(selected);

      expect(projectOpsMock.resolveConflictWithPlan).toHaveBeenCalledWith(
        projectId,
        expect.objectContaining({
          taskChoices: expect.objectContaining({ [taskId]: choice }),
          appliedBy: 'mixed',
        }),
        expect.objectContaining({
          backgroundPersist: false,
          expectedResolutionFingerprint: selected.resolutionFingerprint,
        }),
      );
    },
  );

  it('系统建议不会绕过只含隐藏字段差异的任务选择', async () => {
    const base = createConflictRecord(true);
    const projectId = 'proj-hidden-uncovered';
    const recommendedTaskId = 'task-title-recommended';
    const hiddenTaskId = 'task-hidden-uncovered';
    const localRecommended = createTask(recommendedTaskId, '本地标题', base.conflictedAt);
    const remoteRecommended = { ...localRecommended, title: '云端标题', updatedAt: '2026-03-30T00:10:00.000Z' };
    const localHidden: Task = {
      ...createTask(hiddenTaskId, '同一隐藏字段任务', base.conflictedAt),
      createdDate: '2026-03-30T00:00:00.000Z',
    };
    const remoteHidden: Task = { ...localHidden, createdDate: '2026-03-30T00:00:05.000Z' };
    const localProject = {
      ...base.localProject, id: projectId, name: 'Aligned', description: '',
      tasks: [localRecommended, localHidden],
    };
    const remoteProject = {
      ...base.remoteProject!, id: projectId, name: 'Aligned', description: '',
      tasks: [remoteRecommended, remoteHidden],
    };
    const record: ConflictRecord = {
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
    };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    conflictStorageMock.getConflict.mockResolvedValue(record);
    projectStoreMock.getProject.mockReturnValue(localProject);

    await component.loadConflicts();
    const initial = component.conflictItems()[0];
    expect(initial.autoReport?.recommendations.map(item => item.taskId)).toEqual([recommendedTaskId]);
    expect(component.canApplySuggestedResolution(initial)).toBe(false);

    component.onTaskSelectionChange(projectId, new Map([[hiddenTaskId, 'remote']]));
    const selected = component.conflictItems()[0];
    expect(component.canApplySuggestedResolution(selected)).toBe(true);

    vi.spyOn(component, 'loadConflicts').mockResolvedValue(undefined);
    await component.applyAutoResolution(selected);

    expect(projectOpsMock.resolveConflictWithPlan).toHaveBeenCalledWith(
      projectId,
      expect.objectContaining({
        taskChoices: expect.objectContaining({
          [recommendedTaskId]: expect.any(String),
          [hiddenTaskId]: 'remote',
        }),
      }),
      expect.objectContaining({ backgroundPersist: false }),
    );
  });

  it('重复任务 ID 会阻断系统建议和整项目合并入口', async () => {
    const base = createConflictRecord(true);
    const projectId = 'proj-duplicate-blocker';
    const duplicateId = 'duplicate-task-blocker';
    const localDuplicate = {
      ...createTask(duplicateId, '本地标题', base.conflictedAt),
      content: '同一内容',
    };
    const remoteDuplicate = {
      ...localDuplicate,
      title: '云端标题',
      updatedAt: '2026-03-30T00:10:00.000Z',
    };
    const localProject = {
      ...base.localProject, id: projectId, name: 'Aligned', description: '',
      tasks: [localDuplicate, { ...localDuplicate }],
    };
    const remoteProject = {
      ...base.remoteProject!, id: projectId, name: 'Aligned', description: '', tasks: [remoteDuplicate],
    };
    const record: ConflictRecord = {
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
    };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    projectStoreMock.getProject.mockReturnValue(localProject);

    await component.loadConflicts();
    const conflict = component.conflictItems()[0];
    expect(conflict.contentAnalysis?.blockingIssues.join(' ')).toContain(`重复 ID：${duplicateId}`);
    expect(conflict.autoReport?.recommendations).toHaveLength(1);
    expect(component.canApplySuggestedResolution(conflict)).toBe(false);
    expect(component.canApplySelectiveResolution({
      ...conflict,
      selectiveMode: true,
      taskResolutions: new Map([[duplicateId, 'local']]),
    })).toBe(false);

    await component.resolveKeepBoth(projectId);

    expect(projectOpsMock.resolveConflict).not.toHaveBeenCalled();
    expect(toastMock.warning).toHaveBeenCalledWith(
      '无法安全合并',
      expect.stringContaining('无效或重复'),
    );
  });

  it('RetryQueue 写入状态订阅会刷新阻断和一致确认状态', async () => {
    const base = createConflictRecord(true);
    const projectId = 'proj-retry-subscription';
    const localTask = createTask('task-retry-subscription', '同一任务', base.conflictedAt);
    const remoteTask = {
      ...localTask,
      updatedAt: '2026-03-30T00:10:00.000Z',
      structureRevision: '7',
    };
    const localProject = {
      ...base.localProject, id: projectId, name: 'Aligned', description: '', tasks: [localTask],
    };
    const remoteProject = {
      ...base.remoteProject!, id: projectId, name: 'Aligned', description: '', tasks: [remoteTask],
    };
    const record: ConflictRecord = {
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
    };
    const retryItem: RetryQueueItem = {
      id: 'retry-subscription-item',
      type: 'project',
      operation: 'upsert',
      data: localProject,
      projectId,
      retryCount: 2,
      createdAt: Date.now(),
      sourceUserId: 'user-1',
      operationId: 'operation-retry-subscription',
      lastFailure: {
        errorType: 'unknown',
        message: '项目写入结果未知',
        recordedAt: Date.now(),
        remoteOutcome: 'unknown',
      },
    };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    projectStoreMock.getProject.mockReturnValue(localProject);
    retryQueueMock.getItems.mockReturnValue([retryItem]);

    await component.loadConflicts();
    const conflict = component.conflictItems()[0];
    expect(retryQueueMock.subscribeToPendingWriteStateChanges).toHaveBeenCalledOnce();
    expect(component.retryQueueItems()).toEqual([retryItem]);
    expect(component.hasPendingProjectRetry(conflict)).toBe(true);
    expect(component.canConfirmAlignedResolution(conflict)).toBe(false);

    retryQueueStateListener?.();
    expect(component.retryQueueItems()).toEqual([retryItem]);

    retryQueueMock.getItems.mockReturnValue([]);
    retryQueueMock.hasProjectRetryForOwner.mockReturnValue(false);
    retryQueueStateListener?.();
    expect(component.retryQueueItems()).toEqual([]);
    expect(component.canConfirmAlignedResolution(conflict)).toBe(true);
  });

  it('项目和连接差异进入当前投影并提供可执行整项目入口', async () => {
    const base = createConflictRecord(true);
    const projectId = 'proj-content-diff';
    const task = createTask('task-1', '同一任务', base.conflictedAt);
    const localConnection = {
      id: 'conn-1', source: 'task-1', target: 'task-2', title: '本地连接', description: '', updatedAt: base.conflictedAt,
    };
    const remoteConnection = { ...localConnection, title: '云端连接' };
    const localProject = {
      ...base.localProject, id: projectId, name: 'Local Project', description: '',
      tasks: [task], connections: [localConnection],
    };
    const remoteProject = {
      ...base.remoteProject!, id: projectId, name: 'Remote Project', description: '',
      tasks: [task], connections: [remoteConnection],
    };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([{
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
    }]);
    projectStoreMock.getProject.mockReturnValue(localProject);

    await component.loadConflicts();

    const conflict = component.conflictItems()[0];
    expect(conflict.alignedProjectContent).toBe(false);
    expect(component.taskDifferenceCount(conflict)).toBe(0);
    expect(conflict.contentAnalysis?.projectDiffs.map(diff => diff.field)).toContain('name');
    expect(conflict.contentAnalysis?.connectionDiffs.map(diff => diff.connectionId)).toContain('conn-1');
    expect(component.canConfirmAlignedResolution(conflict)).toBe(false);
    expect(component.canShowSelectiveFooter(conflict)).toBe(false);
    expect(component.canShowWholeProjectFooter(conflict)).toBe(true);
    expect(component.alignmentBlockers(conflict)).toEqual(expect.arrayContaining([
      expect.stringContaining('项目信息'),
      expect.stringContaining('连接内容'),
    ]));
  });

  it('项目待同步操作或重试会阻断一致归档并反馈真实原因', async () => {
    const base = createConflictRecord(true);
    const projectId = 'proj-pending-blocker';
    const task = createTask('task-1', '同一任务', base.conflictedAt);
    const localProject = { ...base.localProject, id: projectId, name: 'Aligned', description: '', tasks: [task] };
    const remoteProject = { ...base.remoteProject!, id: projectId, name: 'Aligned', description: '', tasks: [task] };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([{
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
    }]);
    projectStoreMock.getProject.mockReturnValue(localProject);
    actionQueueMock.getPendingActionsForProject.mockReturnValue([{
      id: 'action-pending-1',
      entityType: 'task',
      entityId: 'task-pending-1',
      type: 'update',
      syncState: 'pending_sync',
      lastError: '网络请求超时，远端结果未知',
    }]);
    retryQueueMock.getItems.mockReturnValue([{
      id: 'retry-project-1',
      type: 'project',
      operation: 'upsert',
      data: localProject,
      projectId,
      retryCount: 2,
      createdAt: Date.now(),
      sourceUserId: 'user-1',
      operationId: 'operation-retry-1',
      lastFailure: {
        errorType: 'timeout',
        message: '项目写入结果未知',
        recordedAt: Date.now(),
        remoteOutcome: 'unknown',
      },
    }]);
    retryQueueMock.hasProjectRetryForOwner.mockReturnValue(true);

    await component.loadConflicts();

    const conflict = component.conflictItems()[0];
    const blockers = component.alignmentBlockers(conflict);
    expect(component.pendingProjectActionCount(conflict)).toBe(1);
    expect(component.hasPendingProjectRetry(conflict)).toBe(true);
    expect(component.canConfirmAlignedResolution(conflict)).toBe(false);
    expect(blockers).toEqual(expect.arrayContaining([
      '还有 1 项本地更改等待同步',
      '还有 1 项更改等待重试',
    ]));
    expect(blockers.join(' ')).not.toMatch(/action-pending-1|task-pending-1|retry-project-1|项目写入结果未知/);
    expect((actionQueueMock.getPendingActionsForProject()[0] as { lastError: string }).lastError).toBe('网络请求超时，远端结果未知');
    expect(retryQueueMock.getItems()[0].lastFailure?.message).toBe('项目写入结果未知');
    expect(component.conflictContentAligned()).toBe(true);
    expect(component.conflictHeaderState()).toBe('pending-review');
    expect(component.conflictTaskSectionTitle(conflict)).toBe('等待同步');
    expect(component.canShowAlignedPendingSyncFooter(conflict)).toBe(true);
    expect(component.canShowWholeProjectFooter(conflict)).toBe(false);
  });

  it('死信或历史证据存在时，一致内容也不能显示为已对齐', async () => {
    const record = createAlignedConflictRecord('proj-outstanding-review');
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    projectStoreMock.getProject.mockReturnValue(record.localProject);

    await component.loadConflicts();
    expect(component.conflictHeaderState()).toBe('aligned');

    actionQueueMock.deadLetterQueue.set([{
      action: { id: 'failed-review', type: 'update', entityType: 'task', entityId: 'task-1' },
      failedAt: Date.now(),
      reason: 'network-error',
    } as unknown as DeadLetterItem]);
    try {
      expect(component.conflictHeaderState()).toBe('pending-review');
    } finally {
      actionQueueMock.deadLetterQueue.set([]);
    }

    component.legacyReviewEntries.set([createLegacyReviewEntry()]);
    try {
      expect(component.conflictHeaderState()).toBe('pending-review');
    } finally {
      component.legacyReviewEntries.set([]);
    }
  });

  it('已对齐快照重新读取失败后，头部必须转为待确认', async () => {
    const record = createAlignedConflictRecord('proj-reload-unconfirmed');
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    projectStoreMock.getProject.mockReturnValue(record.localProject);

    await component.loadConflicts();
    expect(component.conflictHeaderState()).toBe('aligned');

    conflictStorageMock.getAllConflicts.mockRejectedValueOnce(new Error('read failed'));
    await component.loadConflicts();

    expect(component.conflictsReadReady()).toBe(false);
    expect(component.conflictReadError()).not.toBeNull();
    expect(component.conflictHeaderState()).toBe('unconfirmed');
  });

  it('真实模板在一致待同步时只显示 retryAll 页脚，并把阻塞证据收进处理依据', async () => {
    const base = createConflictRecord(true);
    const projectId = 'proj-aligned-pending-template';
    const task = createTask('task-aligned-pending', '同一任务', base.conflictedAt);
    const localProject = { ...base.localProject, id: projectId, name: 'Aligned', description: '', tasks: [task] };
    const remoteProject = { ...base.remoteProject!, id: projectId, name: 'Aligned', description: '', tasks: [task] };
    conflictStorageMock.getAllConflicts.mockResolvedValue([{
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
    }]);
    projectStoreMock.getProject.mockReturnValue(localProject);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(localProject);
    actionQueueMock.getPendingActionsForProject.mockReturnValue([{
      id: 'action-pending-template',
      entityType: 'project',
      entityId: projectId,
      type: 'update',
      syncState: 'pending_sync',
      lastError: '项目快照等待同步确认',
    }]);
    retryQueueMock.getItems.mockReturnValue([{
      id: 'retry-project-template',
      type: 'project',
      operation: 'upsert',
      data: localProject,
      projectId,
      retryCount: 2,
      createdAt: Date.now(),
      sourceUserId: 'user-1',
      operationId: 'operation-retry-template',
      lastFailure: {
        errorType: 'timeout',
        message: '项目写入结果未知',
        recordedAt: Date.now(),
        remoteOutcome: 'unknown',
      },
    }]);
    retryQueueMock.hasProjectRetryForOwner.mockReturnValue(true);

    TestBed.configureTestingModule({
      imports: [DashboardModalComponent],
      providers: conflictModalProviders(),
    });
    const fixture = TestBed.createComponent(DashboardModalComponent);
    try {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.componentInstance.setActiveTab('conflicts');
      await fixture.whenStable();
      fixture.detectChanges();
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid="conflict-summary-line"]')?.textContent?.trim()).toBe('仍有待核对');
      expect(element.querySelector('[data-testid="conflict-task-section-title"]')?.textContent?.trim()).toBe('等待同步');
      const footer = element.querySelector('[data-testid="conflict-aligned-pending-summary"]');
      expect(footer).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();
      expect(footer?.querySelector('[data-testid="conflict-footer-sync"]')).toBeTruthy();
      expect(footer?.querySelector('[data-testid="conflict-footer-local"]')).toBeNull();
      expect(footer?.querySelector('[data-testid="conflict-footer-remote"]')).toBeNull();
      expect(footer?.querySelector('[data-testid="conflict-footer-merge"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-project-choices"]')).toBeNull();
      const blockers = element.querySelector('[data-testid="conflict-alignment-blockers"]');
      expect(blockers?.closest('[data-testid="conflict-processing-basis"]')).toBeTruthy();
      expect(blockers?.textContent).toContain('还有 1 项本地更改等待同步');
      expect(blockers?.textContent).toContain('还有 1 项更改等待重试');
      expect(blockers?.textContent).not.toMatch(/action-pending-template|retry-project-template|项目写入结果未知/);
    } finally {
      fixture.destroy();
      TestBed.resetTestingModule();
    }
  });

  it('ActionQueue owner storage unknown blocks alignment and exposes only the compact recheck footer', async () => {
    const projectId = 'proj-action-unknown';
    const record = createAlignedConflictRecord(projectId);
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    projectStoreMock.getProject.mockReturnValue(record.localProject);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(record.localProject);
    actionQueueOwnerLoadState = 'unknown';

    TestBed.configureTestingModule({
      imports: [DashboardModalComponent],
      providers: conflictModalProviders(),
    });
    const fixture = TestBed.createComponent(DashboardModalComponent);
    try {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const element = fixture.nativeElement as HTMLElement;
      const dashboard = fixture.componentInstance;
      const conflict = dashboard.conflictItems()[0];

      expect(dashboard.actionQueueStorageReady()).toBe(false);
      expect(dashboard.queueStorageReady()).toBe(false);
      expect(element.querySelector('[data-testid="conflict-summary-line"]')?.textContent?.trim()).toBe('状态待确认');
      expect(dashboard.alignmentBlockers(conflict)).toContain('本地操作队列尚未确认');
      expect(dashboard.canConfirmAlignedResolution(conflict)).toBe(false);
      expect(dashboard.canShowWholeProjectFooter(conflict)).toBe(false);
      expect(element.querySelector('[data-testid="conflict-queue-unknown-summary"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-queue-recheck"]')).toBeTruthy();
      expect(element.textContent).toContain('本地队列待确认');
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-footer-local"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-footer-remote"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-footer-merge"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-project-choices"]')).toBeNull();

      (element.querySelector('[data-testid="conflict-queue-recheck"]') as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(actionQueueMock.reloadFromStorageForCurrentOwner).toHaveBeenCalledOnce();
      expect(retryQueueMock.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
      expect(dashboard.queueStorageReady()).toBe(true);
      expect(element.querySelector('[data-testid="conflict-queue-unknown-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-aligned-summary"]')).toBeTruthy();
      expect(dashboard.manualSyncResult()?.message).toContain('后台仍会按原同步策略处理');
    } finally {
      fixture.destroy();
      TestBed.resetTestingModule();
    }
  });

  it('retryAll refuses unknown queues before processing and never reports them empty', async () => {
    actionQueueOwnerLoadState = 'unknown';

    await component.retryAll();

    expect(actionQueueMock.processQueue).not.toHaveBeenCalled();
    expect(retryQueueMock.processQueue).not.toHaveBeenCalled();
    expect(component.manualSyncResult()).toMatchObject({
      title: '本地队列待确认',
      message: expect.stringContaining('未执行队列处理或同步'),
    });
    expect(component.manualSyncResult()?.message).not.toContain('当前待同步队列为空');
  });

  it('retryAll guards again before reporting success when queue readiness changes during the await', async () => {
    actionQueueMock.queueSize.set(1);
    actionQueueMock.processQueue.mockImplementationOnce(async () => {
      actionQueueOwnerLoadState = 'unknown';
      notifyActionQueueOwnerStorageListeners();
      return {
        processed: 1, failed: 0, movedToDeadLetter: 0,
        remoteSuccessCount: 1, settledRemoteSuccessCount: 1, remaining: 0,
      };
    });

    await component.retryAll();

    expect(actionQueueMock.processQueue).toHaveBeenCalledOnce();
    expect(component.manualSyncResult()).toMatchObject({
      title: '本地队列待确认',
      message: expect.stringContaining('本轮未对队列作结论'),
    });
    expect(component.manualSyncResult()?.message).not.toContain('当前待同步队列为空');
    expect(component.manualSyncResult()?.title).not.toContain('本次已同步');
  });

  it('owner switch during queue recheck aborts without touching the replacement owner view', async () => {
    actionQueueOwnerLoadState = 'unknown';
    let resolveReload: (() => void) | undefined;
    actionQueueMock.reloadFromStorageForCurrentOwner.mockImplementationOnce(() => new Promise<void>(resolve => {
      resolveReload = resolve;
    }));

    const pending = component.recheckQueueReadiness();
    await vi.waitFor(() => expect(actionQueueMock.reloadFromStorageForCurrentOwner).toHaveBeenCalledOnce());
    authUserId.set('user-2');
    resolveReload?.();
    await pending;

    expect(retryQueueMock.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(component.manualSyncResult()).toBeNull();
    expect(component.isQueueRechecking()).toBe(false);
  });

  it('queue recheck requires a non-null owner before touching storage', async () => {
    actionQueueOwnerLoadState = 'unknown';
    authUserId.set(null);

    await component.recheckQueueReadiness();

    expect(actionQueueMock.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(retryQueueMock.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(component.manualSyncResult()).toMatchObject({
      title: '需要登录后读取本地队列',
      message: expect.stringContaining('无法确认当前账号'),
    });
  });

  it('真实模板展示当前项目差异、历史字段证据与整项目操作，不渲染 0/0 页脚', async () => {
    const base = createConflictRecord(true);
    const projectId = 'proj-template-content-diff';
    const task = createTask('task-1', '同一任务', base.conflictedAt);
    const localProject = { ...base.localProject, id: projectId, name: 'Local Project', description: '', tasks: [task] };
    const remoteProject = { ...base.remoteProject!, id: projectId, name: 'Remote Project', description: '', tasks: [task] };
    const record: ConflictRecord = {
      ...base, projectId, localProject, remoteProject, remoteSnapshotFresh: true,
      fieldConflicts: [{
        entityType: 'project', entityId: projectId, field: 'name',
        localValue: '"Local Project"', remoteValue: '"Remote Project"',
        localUpdatedAt: base.conflictedAt, remoteUpdatedAt: base.conflictedAt,
        baseUpdatedAt: null, baseEvidence: 'unavailable', valueTruncated: false, source: 'project-sync',
      }],
    };
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    projectStoreMock.getProject.mockReturnValue(localProject);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(localProject);

    TestBed.configureTestingModule({
      imports: [DashboardModalComponent],
      providers: conflictModalProviders(),
    });
    const fixture = TestBed.createComponent(DashboardModalComponent);
    try {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid="conflict-current-content-differences"]')).toBeTruthy();
      expect(element.textContent).toContain('项目名称');
      expect(element.querySelector('[data-testid="conflict-selection-summary"]')).toBeNull();
      expect(element.querySelector('[data-testid="conflict-whole-project-summary"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-footer-local"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-footer-remote"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-footer-merge"]')).toBeTruthy();
      expect(element.querySelector('[data-testid="conflict-field-evidence-historical"]')).toBeTruthy();
      expect(element.textContent).toContain('捕获时字段证据');
      expect(element.textContent).toContain('历史捕获');
    } finally {
      fixture.destroy();
      TestBed.resetTestingModule();
    }
  });

  it('真实模板把历史证据与活动冲突分开，并提供队列入口', async () => {
    conflictStorageCount.set(0);
    conflictStorageMock.getAllConflicts.mockResolvedValue([]);
    retryQueueMock.getLegacyReviewEntries.mockResolvedValue([
      { item: { id: 'legacy-1', operationId: 'legacy-op-1', type: 'task', operation: 'update' }, reason: '保留原操作', quarantinedAt: '2026-12-22T00:00:00.000Z' },
      { item: { id: 'legacy-2', operationId: 'legacy-op-2', type: 'task', operation: 'update' }, reason: '保留原操作', quarantinedAt: '2026-12-22T00:00:00.000Z' },
    ]);

    TestBed.configureTestingModule({
      imports: [DashboardModalComponent],
      providers: conflictModalProviders(),
    });
    const fixture = TestBed.createComponent(DashboardModalComponent);
    try {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.componentInstance.setActiveTab('conflicts');
      await fixture.whenStable();
      fixture.detectChanges();
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid=conflict-empty]')).toBeTruthy();
      expect(element.textContent).not.toContain('当前没有活动冲突');
      expect(element.textContent).toContain('队列中还有待处理的更改');
      expect(element.textContent).toContain('2 项历史证据');
      expect(element.querySelector('[data-testid=conflict-empty-history-link]')).toBeTruthy();
      expect(element.querySelector('[data-testid=conflict-empty-history-link]')?.textContent).toContain('2 项待核对证据');
    } finally {
      fixture.destroy();
      TestBed.resetTestingModule();
    }
  });

  it('活动冲突为空时同时展示失败、保留证据和待同步事实', async () => {
    conflictStorageCount.set(0);
    conflictStorageMock.getAllConflicts.mockResolvedValue([]);
    retryQueueMock.getLegacyReviewEntries.mockResolvedValue([]);
    actionQueueMock.queueSize.set(1);
    actionQueueMock.deadLetterQueue.set([
      { action: { id: 'failed-1', type: 'update', entityType: 'task', entityId: 'task-1' }, failedAt: Date.now(), reason: 'network-error' },
      { action: { id: 'preserved-1', type: 'update', entityType: 'focus-session', entityId: 'focus-1' }, failedAt: Date.now(), reason: 'remote-newer' },
    ] as unknown as DeadLetterItem[]);
    TestBed.configureTestingModule({ imports: [DashboardModalComponent], providers: conflictModalProviders() });
    const fixture = TestBed.createComponent(DashboardModalComponent);
    fixture.componentInstance.activeTab.set('conflicts');
    try {
      fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
      const element = fixture.nativeElement as HTMLElement;
      expect(element.querySelector('[data-testid=conflict-empty-failure-note]')?.textContent).toContain('1 项失败操作');
      expect(element.querySelector('[data-testid=conflict-empty-preserved-note]')?.textContent).toContain('1 项保留证据');
      expect(element.querySelector('[data-testid=conflict-empty-pending-note]')?.textContent).toContain('1 项待同步');
    } finally { fixture.destroy(); TestBed.resetTestingModule(); }
  });

  it('冲突读取未完成时不得显示成功空态', async () => {
    let resolveRead!: (records: ConflictRecord[]) => void;
    conflictStorageMock.getAllConflicts.mockImplementationOnce(() => new Promise<ConflictRecord[]>(resolve => { resolveRead = resolve; }));
    TestBed.configureTestingModule({ imports: [DashboardModalComponent], providers: conflictModalProviders() });
    const fixture = TestBed.createComponent(DashboardModalComponent);
    fixture.componentInstance.activeTab.set('conflicts');
    try {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-testid=conflict-read-pending]')).toBeTruthy();
      expect(fixture.nativeElement.querySelector('[data-testid=conflict-empty]')).toBeNull();
      conflictStorageCount.set(0);
      resolveRead([]);
      await fixture.whenStable();
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-testid=conflict-empty]')).toBeTruthy();
    } finally { fixture.destroy(); TestBed.resetTestingModule(); }
  });

  it('冲突读取失败时保留可重试状态而不显示空冲突', async () => {
    conflictStorageMock.getAllConflicts.mockRejectedValueOnce(new Error('read failed'));
    TestBed.configureTestingModule({ imports: [DashboardModalComponent], providers: conflictModalProviders() });
    const fixture = TestBed.createComponent(DashboardModalComponent);
    fixture.componentInstance.activeTab.set('conflicts');
    try {
      fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-testid=conflict-read-pending]')).toBeTruthy();
      expect(fixture.nativeElement.querySelector('[data-testid=conflict-empty]')).toBeNull();
      expect(fixture.nativeElement.querySelector('[data-testid=conflict-summary-line]')?.textContent?.trim()).toBe('状态待确认');
      expect(fixture.nativeElement.textContent).toContain('冲突详情读取失败');
    } finally { fixture.destroy(); TestBed.resetTestingModule(); }
  });

  it('loadConflicts 应把 task 操作级冲突证据映射到任务差异数据源', async () => {
    const localTask = createTask('task-1', '本地标题', '2026-03-30T00:05:00.000Z');
    const remoteTask = createTask('task-1', '云端标题', '2026-03-30T00:10:00.000Z');
    const record = {
      ...createConflictRecord(false),
      operationConflicts: [
        {
          actionType: 'task:update' as const,
          entityType: 'task' as const,
          entityId: 'task-1',
          projectId: 'proj-1',
          operationId: 'op-task-1',
          localEntity: localTask,
          remoteEntity: remoteTask,
          message: '云端任务更新较新',
          conflictedAt: '2026-03-30T00:11:00.000Z',
          reason: 'remote-newer' as const,
        },
      ],
    };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);

    await component.loadConflicts();

    const [conflict] = component.conflictItems();
    expect(conflict.localTasks).toEqual([localTask]);
    expect(conflict.remoteTasks).toEqual([]);
    expect(conflict.localTaskCount).toBe(1);
    expect(conflict.remoteTaskCount).toBe(0);
    expect(conflict.autoReport).toBeUndefined();
    expect(component.canApplySuggestedResolution(conflict)).toBe(false);
  });

  it('maps remote tombstone evidence without promoting stale cloud content or offering local overwrite', async () => {
    const record = createTombstoneConflictRecord();
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);

    await component.loadConflicts();

    const conflict = component.conflictItems()[0];
    expect(conflict.remoteTombstoneTaskIds).toEqual(['task-tombstone']);
    expect(conflict.remoteTombstoneTaskTitles).toEqual(['本地待保留任务']);
    expect(conflict.reasonLabel).toBe('云端已删除');
    expect(conflict.remoteSnapshotFresh).toBe(false);
    expect(conflict.remoteTasks).toEqual([]);
    expect(conflict.autoReport).toBeUndefined();
    expect(component.taskChoiceCount(conflict)).toBe(0);
    expect(component.canApplySelectiveResolution(conflict)).toBe(false);
  });

  it('requires export before a narrow tombstone settlement and never falls back to whole-project remote overwrite', async () => {
    const record = createTombstoneConflictRecord();
    const preimage = captureRemoteTombstonePreimage(record.localProject, ['task-tombstone']);
    const capability = vi.fn().mockResolvedValue(true);
    Object.assign(projectOpsMock, { resolveRemoteTombstoneConflict: capability });
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    conflictStorageMock.getConflict.mockResolvedValue(record);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(record.localProject);
    await component.loadConflicts();
    const conflict = component.conflictItems()[0];

    await component.acceptRemoteTombstone(conflict);
    expect(capability).not.toHaveBeenCalled();
    expect(projectOpsMock.resolveConflict).not.toHaveBeenCalled();
    expect(toastMock.warning).toHaveBeenCalledWith(
      '请先导出当前原件', '冲突证据已变化，需重新导出后才能确认云端删除。',
    );

    const changedEvidence = {
      ...conflict,
      sourceFingerprint: { ...conflict.sourceFingerprint!, localVersion: 999 },
    };
    component.exportedTombstoneConflicts.set(new Map([[
      conflict.conflictKey,
      { sourceKey: component.tombstoneExportPermitKey(changedEvidence)!, taskIds: ['task-tombstone'], preimageDigest: preimage.digest, indexedDbFingerprint: null, fallbackFingerprint: null },
    ]]));
    expect(component.canAcceptRemoteTombstone(conflict)).toBe(false);

    component.exportedTombstoneConflicts.set(new Map([[
      conflict.conflictKey,
      { sourceKey: component.tombstoneExportPermitKey(conflict)!, taskIds: ['task-tombstone'], preimageDigest: preimage.digest, indexedDbFingerprint: 'export-fp', fallbackFingerprint: null },
    ]]));
    expect(component.canAcceptRemoteTombstone(conflict)).toBe(true);

    const changedTargetProject = structuredClone(record.localProject);
    changedTargetProject.tasks[0].title = 'Changed after export';
    projectStateMock.getProjectWithCurrentData.mockReturnValue(changedTargetProject);
    expect(component.canAcceptRemoteTombstone(conflict)).toBe(false);

    const changedConnectionProject = structuredClone(record.localProject);
    changedConnectionProject.connections = [{
      id: 'connection-after-export', source: 'task-tombstone', target: 'other-task',
      title: 'Changed after export', description: '', updatedAt: '2026-03-30T00:12:00.000Z',
    }];
    projectStateMock.getProjectWithCurrentData.mockReturnValue(changedConnectionProject);
    expect(component.canAcceptRemoteTombstone(conflict)).toBe(false);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(record.localProject);

    const verifyExport = vi.spyOn(component, 'verifyTombstoneExportReceipt').mockResolvedValue(true);
    await component.acceptRemoteTombstone(conflict);

    expect(capability).toHaveBeenCalledWith({
      projectId: conflict.projectId,
      taskIds: ['task-tombstone'],
      ownerUserId: 'user-1',
      conflictFingerprint: conflict.sourceFingerprint,
      targetPreimageDigest: preimage.digest,
    });
    expect(projectOpsMock.resolveConflict).not.toHaveBeenCalled();
    expect(verifyExport).toHaveBeenCalledWith(conflict);
    verifyExport.mockRestore();
    delete (projectOpsMock as { resolveRemoteTombstoneConflict?: unknown }).resolveRemoteTombstoneConflict;
  });

  it('accepts after a real IDB-only export with the actual full-evidence receipt', async () => {
    const record = createTombstoneConflictRecord();
    const preimage = captureRemoteTombstonePreimage(record.localProject, ['task-tombstone']);
    const capability = vi.fn().mockResolvedValue(true);
    const evidenceRead = vi.fn().mockResolvedValue({ status: 'captured', indexedDb: record, fallback: null });
    Object.assign(projectOpsMock, { resolveRemoteTombstoneConflict: capability });
    Object.assign(conflictStorageMock, { readConflictEvidenceForExport: evidenceRead });
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(record.localProject);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:evidence'), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      await component.loadConflicts();
      await component.exportConflictEvidence('proj-1');
      const conflict = component.conflictItems()[0];
      expect(component.hasCurrentTombstoneExport(conflict)).toBe(true);
      await component.acceptRemoteTombstone(conflict);
      expect(capability).toHaveBeenCalledWith(expect.objectContaining({
        targetPreimageDigest: preimage.digest,
      }));
      expect(projectOpsMock.resolveConflict).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      vi.unstubAllGlobals();
      delete (conflictStorageMock as { readConflictEvidenceForExport?: unknown }).readConflictEvidenceForExport;
      delete (projectOpsMock as { resolveRemoteTombstoneConflict?: unknown }).resolveRemoteTombstoneConflict;
    }
  });

  it('accepts after a real fallback-only export without requiring an absent IDB source', async () => {
    const record = createTombstoneConflictRecord();
    const preimage = captureRemoteTombstonePreimage(record.localProject, ['task-tombstone']);
    const capability = vi.fn().mockResolvedValue(true);
    const evidenceRead = vi.fn().mockResolvedValue({ status: 'captured', indexedDb: null, fallback: record });
    Object.assign(projectOpsMock, { resolveRemoteTombstoneConflict: capability });
    Object.assign(conflictStorageMock, { readConflictEvidenceForExport: evidenceRead });
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(record.localProject);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:evidence'), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      await component.loadConflicts();
      await component.exportConflictEvidence('proj-1');
      const conflict = component.conflictItems()[0];
      expect(component.hasCurrentTombstoneExport(conflict)).toBe(true);
      await component.acceptRemoteTombstone(conflict);
      expect(capability).toHaveBeenCalledWith(expect.objectContaining({
        targetPreimageDigest: preimage.digest,
      }));
      expect(projectOpsMock.resolveConflict).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      vi.unstubAllGlobals();
      delete (conflictStorageMock as { readConflictEvidenceForExport?: unknown }).readConflictEvidenceForExport;
      delete (projectOpsMock as { resolveRemoteTombstoneConflict?: unknown }).resolveRemoteTombstoneConflict;
    }
  });

  it('rejects acceptance when either exported evidence source drifts after export', async () => {
    const record = createTombstoneConflictRecord();
    const fallbackRecord = { ...record, localVersion: record.localVersion + 1 };
    const capability = vi.fn().mockResolvedValue(true);
    const sameSources = { status: 'captured', indexedDb: record, fallback: fallbackRecord };
    const evidenceRead = vi.fn()
      .mockResolvedValueOnce(sameSources)
      .mockResolvedValueOnce(sameSources)
      .mockResolvedValueOnce({
        status: 'captured', indexedDb: { ...record, localVersion: record.localVersion + 1 },
        fallback: { ...fallbackRecord, localVersion: fallbackRecord.localVersion + 1 },
      });
    Object.assign(projectOpsMock, { resolveRemoteTombstoneConflict: capability });
    Object.assign(conflictStorageMock, { readConflictEvidenceForExport: evidenceRead });
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(record.localProject);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:evidence'), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      await component.loadConflicts();
      await component.exportConflictEvidence('proj-1');
      const conflict = component.conflictItems()[0];
      await component.acceptRemoteTombstone(conflict);
      expect(capability).not.toHaveBeenCalled();
      expect(projectOpsMock.resolveConflict).not.toHaveBeenCalled();
      expect(toastMock.warning).toHaveBeenCalledWith(
        '导出许可已失效', '原始冲突证据已变化；请重新导出后再确认云端删除。',
      );
    } finally {
      click.mockRestore();
      vi.unstubAllGlobals();
      delete (conflictStorageMock as { readConflictEvidenceForExport?: unknown }).readConflictEvidenceForExport;
      delete (projectOpsMock as { resolveRemoteTombstoneConflict?: unknown }).resolveRemoteTombstoneConflict;
    }
  });

  it('invalidates a tombstone export receipt when the raw evidence changes', async () => {
    const record = createTombstoneConflictRecord();
    const preimage = captureRemoteTombstonePreimage(record.localProject, ['task-tombstone']);
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(record.localProject);
    await component.loadConflicts();
    const conflict = component.conflictItems()[0];
    const exportedSources = toConflictEvidenceSources({ indexedDb: record, fallback: null });
    component.exportedTombstoneConflicts.set(new Map([[
      conflict.conflictKey,
      {
        sourceKey: component.tombstoneExportPermitKey(conflict)!,
        taskIds: ['task-tombstone'],
        preimageDigest: preimage.digest,
        indexedDbFingerprint: exportedSources.indexedDb?.fullFingerprint ?? null,
        fallbackFingerprint: exportedSources.fallback?.fullFingerprint ?? null,
      },
    ]]));
    const changed = {
      ...record,
      operationConflicts: [{
        ...record.operationConflicts![0],
        localEntity: { ...record.operationConflicts![0].localEntity as Task, title: 'Changed after export' },
      }],
    };
    Object.assign(conflictStorageMock, {
      readConflictEvidenceForExport: vi.fn().mockResolvedValue({ status: 'captured', indexedDb: changed, fallback: null }),
    });

    await expect(component.verifyTombstoneExportReceipt(conflict)).resolves.toBe(false);
    delete (conflictStorageMock as { readConflictEvidenceForExport?: unknown }).readConflictEvidenceForExport;
  });

  it('loadConflicts 应把 connection 操作级冲突证据映射为可见摘要', async () => {
    const localConnection = createConnection('conn-1', 'task-a', 'task-b', '本地关联', '2026-03-30T00:05:00.000Z');
    const remoteConnection = createConnection('conn-1', 'task-a', 'task-c', '云端关联', '2026-03-30T00:10:00.000Z');
    const record = {
      ...createConflictRecord(false),
      operationConflicts: [
        {
          actionType: 'connection:update' as const,
          entityType: 'connection' as const,
          entityId: 'conn-1',
          projectId: 'proj-1',
          operationId: 'op-conn-1',
          localEntity: localConnection,
          remoteEntity: remoteConnection,
          message: '云端关联更新较新',
          conflictedAt: '2026-03-30T00:11:00.000Z',
          reason: 'remote-newer' as const,
        },
      ],
    };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);

    await component.loadConflicts();

    const [conflict] = component.conflictItems() as unknown as Array<{
      operationConflictSummaries: Array<{
        id: string;
        actionLabel: string;
        reasonLabel: string;
        localSummary: string;
        remoteSummary: string;
        message: string;
      }>;
    }>;
    expect(conflict.operationConflictSummaries).toMatchObject([
      {
        id: 'op-conn-1',
        actionLabel: '更新关联',
        reasonLabel: '云端版本较新',
        localSummary: '#conn-1 · 端点唯一 · v1 · task-a -> task-b · 本地关联',
        remoteSummary: '#conn-1 · 端点唯一 · v1 · task-a -> task-c · 云端关联',
        message: '云端关联更新较新',
      },
    ]);
  });

  it('includes explicit connection choices in the resolution plan', async () => {
    const base = createConflictRecord(true);
    const record = {
      ...base,
      localProject: {
        ...base.localProject,
        tasks: [createTask('task-choice', 'Local task', '2026-03-30T00:05:00.000Z')],
        connections: [createConnection('conn-local', 'task-a', 'task-b', '本地关联', '2026-03-30T00:05:00.000Z')],
      },
      remoteProject: {
        ...base.remoteProject!,
        tasks: [createTask('task-choice', 'Remote task', '2026-03-30T00:10:00.000Z')],
        connections: [createConnection('conn-remote', 'task-a', 'task-b', '云端关联', '2026-03-30T00:10:00.000Z')],
      },
    };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    conflictStorageMock.getConflict.mockResolvedValue(record);
    projectOpsMock.resolveConflictWithPlan.mockResolvedValueOnce(true);

    await component.loadConflicts();
    const conflict = component.conflictItems()[0];
    expect(conflict.connectionConflictGroups).toHaveLength(1);
    const group = conflict.connectionConflictGroups![0];
    expect(group.candidates.map(candidate => candidate.id)).toEqual(['conn-local', 'conn-remote']);
    expect(component.conflictChoiceCount(conflict)).toBe(2);
    expect(component.selectedConflictChoiceCount(conflict)).toBe(0);
    component.onTaskSelectionChange('proj-1', new Map([['task-choice', 'local']]));
    const taskOnlySelection = component.conflictItems()[0];
    expect(component.selectedConflictChoiceCount(taskOnlySelection)).toBe(1);
    expect(component.getPendingConflictSelections(taskOnlySelection)).toBe(1);
    expect(component.canApplySelectiveResolution({ ...taskOnlySelection, selectiveMode: true })).toBe(false);

    vi.spyOn(component, 'loadConflicts').mockResolvedValue(undefined);
    component.selectConnectionCandidate('proj-1', group.key, 'local');
    expect(component.selectedConflictChoiceCount(component.conflictItems()[0])).toBe(2);
    await component.applyAutoResolution(component.conflictItems()[0]);

    expect(projectOpsMock.resolveConflictWithPlan).toHaveBeenCalledWith(
      'proj-1',
      expect.objectContaining({
        connectionChoices: { 'conn-local': 'local' },
      }),
      expect.objectContaining({
        backgroundPersist: false,
        expectedResolutionFingerprint: expect.objectContaining({
          schemaVersion: 1,
          projectId: 'proj-1',
        }),
      }),
    );
  });

  it('does not advertise fresh task choices when a durable decision already exists', async () => {
    const record = { ...createConflictRecord(true), localHandoff: { kind: 'resolved-project-conflict', state: 'reserved' } };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    await component.loadConflicts();
    const item = component.conflictItems()[0];
    expect(item).toMatchObject({ hasStoredDecision: true });
    expect(component.canApplySuggestedResolution(item)).toBe(false);
  });

  it('resumes the original decision instead of reporting a newly clicked remote choice as applied', async () => {
    const record = { ...createConflictRecord(true), localHandoff: { kind: 'resolved-project-conflict', state: 'reserved' } };
    conflictStorageMock.getConflict.mockResolvedValueOnce(record);
    const resume = vi.fn(async () => true);
    Object.assign(projectOpsMock, { resumeConflictResolution: resume });
    await component.resolveUseRemote('proj-1');
    expect(resume).toHaveBeenCalledWith('proj-1');
    expect(projectOpsMock.resolveConflict).not.toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalledWith('已采用云端版本', expect.anything());
    expect(toastMock.success).toHaveBeenCalledWith('原决策已完成', expect.any(String));
  });

  it('keeps an in-flight resolution busy through list reloads and ignores duplicate clicks', async () => {
    const record = createConflictRecord(true);
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    conflictStorageMock.getConflict.mockResolvedValue(record);
    let finish!: (value: boolean) => void;
    projectOpsMock.resolveConflict.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await component.loadConflicts();
    const first = component.resolveUseLocal('proj-1');
    await vi.waitFor(() => expect(projectOpsMock.resolveConflict).toHaveBeenCalledOnce());
    await component.loadConflicts();
    expect(component.conflictItems()[0].isResolving).toBe(true);
    await component.resolveUseRemote('proj-1');
    expect(projectOpsMock.resolveConflict).toHaveBeenCalledOnce();
    finish(false); await first;
    expect(component.conflictItems()[0].isResolving).toBe(false);
  });

  it('does not discard an original durable decision even if an orphan discard click arrives late', async () => {
    const record = { ...createConflictRecord(true), localHandoff: { state: 'reserved' } };
    conflictStorageMock.getConflict.mockResolvedValueOnce(record);
    const remove = vi.fn(); Object.assign(conflictStorageMock, { deleteConflict: remove });
    await component.discardOrphanConflict('proj-1');
    expect(remove).not.toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('does not report completion if a new or remaining conflict is read back after recovery', async () => {
    const record = { ...createConflictRecord(true), localHandoff: { state: 'reserved' } };
    conflictStorageMock.getConflict.mockResolvedValueOnce(record);
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([record]);
    Object.assign(projectOpsMock, { resumeConflictResolution: vi.fn(async () => true) });
    await component.resolveUseLocal('proj-1');
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.warning).toHaveBeenCalledWith('原决策尚未完成', expect.any(String));
  });

  it('preserves task choices across timestamp-only recapture and clears them when the decision basis changes', async () => {
    const record = createConflictRecord(true);
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    await component.loadConflicts();
    component.onTaskSelectionChange('proj-1', new Map([['task-1', 'remote']]));
    await component.loadConflicts();
    expect(component.conflictItems()[0].selectiveMode).toBe(true);
    expect(component.conflictItems()[0].taskResolutions?.get('task-1')).toBe('remote');
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([{ ...record, conflictedAt: '2026-12-04T10:00:00Z' }]);
    await component.loadConflicts();
    expect(component.conflictItems()[0].selectiveMode).toBe(true);
    expect(component.conflictItems()[0].taskResolutions?.get('task-1')).toBe('remote');
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([{
      ...record,
      conflictedAt: '2026-12-04T10:01:00Z',
      remoteVersion: (record.remoteVersion ?? 0) + 1,
      remoteProject: {
        ...record.remoteProject!,
        version: (record.remoteProject?.version ?? 0) + 1,
        tasks: [createTask('task-1', '远端新内容', '2026-03-30T00:20:00.000Z')],
      },
    }]);
    await component.loadConflicts();
    expect(component.conflictItems()[0].selectiveMode).toBe(true);
    expect(component.conflictItems()[0].taskResolutions).toBeUndefined();
  });

  it('ignores late conflict-list reads after a newer load or owner switch', async () => {
    let finish!: (records: ReturnType<typeof createConflictRecord>[]) => void;
    conflictStorageMock.getAllConflicts.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = component.loadConflicts();
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([]);
    await component.loadConflicts();
    finish([createConflictRecord(true)]); await first;
    expect(component.conflictItems()).toEqual([]);
    conflictStorageMock.getAllConflicts.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const oldOwner = component.loadConflicts();
    authUserId.set('another-owner'); finish([createConflictRecord(true)]); await oldOwner;
    expect(component.conflictItems()).toEqual([]);
    authUserId.set('user-1');
  });

  it('never reports settlement when the final conflict read is unavailable', async () => {
    conflictStorageMock.getConflict.mockResolvedValue(createConflictRecord(true));
    conflictStorageMock.getAllConflicts.mockRejectedValue(new Error('IDB read unavailable'));
    projectOpsMock.resolveConflict.mockResolvedValue(true);
    await component.resolveUseRemote('proj-1');
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.warning).toHaveBeenCalledWith('暂时无法核实冲突状态', expect.any(String));
  });

  it('resolveUseRemote 不应把存储中的 stale remote 重新注入 active conflict', async () => {
    conflictStorageMock.getConflict.mockResolvedValueOnce(createConflictRecord(false));
    const loadConflictsSpy = vi.spyOn(component, 'loadConflicts');

    await component.resolveUseRemote('proj-1');

    expect(projectOpsMock.resolveConflict).toHaveBeenCalledWith('proj-1', 'remote', { backgroundPersist: false });
    expect(syncCoordinatorMock.captureConflict).not.toHaveBeenCalled();
    expect(loadConflictsSpy).toHaveBeenCalled();
    expect(toastMock.success).toHaveBeenCalledWith('冲突已处理', '结果已确认并归档');
  });

  it('resolveUseLocal 失败时不应误报成功', async () => {
    conflictStorageMock.getConflict.mockResolvedValueOnce(createConflictRecord(true));
    projectOpsMock.resolveConflict.mockResolvedValueOnce(false);
    const loadConflictsSpy = vi.spyOn(component, 'loadConflicts').mockResolvedValue(undefined);

    await component.resolveUseLocal('proj-1');

    expect(projectOpsMock.resolveConflict).toHaveBeenCalledWith('proj-1', 'local', { backgroundPersist: false });
    expect(loadConflictsSpy).toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('strict-v1 合并被阻止时应显示精确失败状态，而非通用意外错误', async () => {
    const record = createConflictRecord(true);
    conflictStorageMock.getConflict.mockResolvedValue(record);
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    projectOpsMock.resolveConflict.mockResolvedValueOnce(false);
    const failure = {
      schemaVersion: 1, code: 'CONNECTION_MERGE_BLOCKED', failureKind: 'strict-connection-merge-blocked',
      projectId: 'proj-1', action: 'merge', ownerUserId: 'user-1', sessionGeneration: 1,
      conflictFullFingerprint: 'fp', createdAt: '2026-01-01T00:00:00.000Z',
      message: '连接身份无法安全自动合并',
      issues: [{
        code: 'connection-endpoint-identity-conflict', source: 'task-1', target: 'task-2',
        candidateIds: ['conn-1', 'conn-2'], message: '两条旧版连接使用相同端点',
      }],
      originalEvidenceRetained: true,
      actions: ['retry-remote', 'use-local', 'use-remote', 'export-conflict-evidence'],
    } as const;
    projectOpsMock.doesConflictFailureMatchStoredConflict.mockReturnValue(true);

    await component.loadConflicts();
    projectOpsMock.readConflictResolutionFailure.mockReturnValue(failure);
    await component.loadConflicts();
    expect(component.conflictItems()[0]?.mergeFailure?.code).toBe('CONNECTION_MERGE_BLOCKED');

    await component.resolveKeepBoth('proj-1');

    expect(projectOpsMock.resolveConflict).toHaveBeenCalledWith('proj-1', 'merge', { backgroundPersist: false });
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalledWith('错误', '解决冲突时发生意外错误');
    expect(component.conflictItems().some(item => item.projectId === 'proj-1')).toBe(true);
    const groups = component.getMergeFailureCandidates(failure as never);
    expect(groups).toEqual([{ endpoint: 'task-1 → task-2', ids: ['conn-1', 'conn-2'] }]);
  });

  it('旧账号的失败不得显示到同 projectId 的新账号上', async () => {
    const record = createConflictRecord(true);
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    projectOpsMock.readConflictResolutionFailure.mockReturnValue(null);
    projectStateMock.getProjectWithCurrentData.mockReset();
    projectStateMock.getProjectWithCurrentData.mockReturnValue(undefined);

    await component.loadConflicts();

    expect(component.conflictItems()[0]?.mergeFailure ?? null).toBeNull();
  });

  it('逐任务计划触发 strict 失败时应显示结构化失败而非通用警告', async () => {
    const record = createConflictRecord(true);
    conflictStorageMock.getConflict.mockResolvedValue({ ...record, localHandoff: undefined });
    projectOpsMock.resolveConflictWithPlan.mockResolvedValueOnce(false);
    const failure = {
      schemaVersion: 1, code: 'CONNECTION_MERGE_BLOCKED', failureKind: 'strict-connection-merge-blocked',
      projectId: 'proj-1', action: 'plan', ownerUserId: 'user-1', sessionGeneration: 1,
      conflictFullFingerprint: 'fp', createdAt: '2026-01-01T00:00:00.000Z',
      message: '连接身份无法安全自动合并',
      issues: [{ code: 'connection-endpoint-identity-conflict', source: 'task-1', target: 'task-2', candidateIds: ['conn-1', 'conn-2'], message: 'm' }],
      originalEvidenceRetained: true, actions: ['export-conflict-evidence'],
    } as const;
    projectOpsMock.doesConflictFailureMatchStoredConflict.mockReturnValue(true);
    vi.spyOn(component, 'loadConflicts').mockImplementation(async () => {
      component.conflictItems.set([{
        projectId: 'proj-1', projectName: 'p', reason: 'version_mismatch', reasonLabel: 'r',
        conflictedAt: '2026-01-01T00:00:00.000Z', localTaskCount: 0, remoteTaskCount: 0,
        localTasks: [], remoteTasks: [], operationConflictSummaries: [], operationConflictEntityCount: 0,
        isResolving: false, remoteSnapshotFresh: true, mergeFailure: failure, hasStoredDecision: false,
      } as never]);
    });
    const autoReport = {
      projectId: 'proj-1',
      recommendations: [{
        taskId: 'task-1', title: 'Task 1', recommendation: 'remote', confidence: 'auto',
        reason: 'cloud newer', reasoning: [], conflictedFields: ['content'],
      }],
      autoCount: 1, suggestCount: 0, manualCount: 0,
    };

    await component.applyAutoResolution({
      projectId: 'proj-1', autoReport, remoteSnapshotFresh: true, isResolving: false,
      localTasks: [], remoteTasks: [], hasStoredDecision: false,
    } as never);

    expect(projectOpsMock.resolveConflictWithPlan).toHaveBeenCalled();
    expect(toastMock.warning).not.toHaveBeenCalledWith('冲突仍待处理', expect.stringContaining('云端尚未确认'));
    expect(toastMock.error).not.toHaveBeenCalledWith('错误', '应用系统建议时发生意外错误');
  });


  it('resolveKeepBoth 失败时不应提示成功', async () => {
    conflictStorageMock.getConflict.mockResolvedValueOnce(createConflictRecord(true));
    projectOpsMock.resolveConflict.mockResolvedValueOnce(false);
    const loadConflictsSpy = vi.spyOn(component, 'loadConflicts').mockResolvedValue(undefined);

    await component.resolveKeepBoth('proj-1');

    expect(projectOpsMock.resolveConflict).toHaveBeenCalledWith('proj-1', 'merge', { backgroundPersist: false });
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(loadConflictsSpy).toHaveBeenCalled();
  });

  it('applyAutoResolution 应按逐任务计划调用 resolveConflictWithPlan，并优先采用用户选择', async () => {
    const loadConflictsSpy = vi.spyOn(component, 'loadConflicts');
    const conflict = {
      projectId: 'proj-1',
      projectName: 'Local Project',
      reason: 'version_mismatch',
      reasonLabel: '版本不匹配',
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localTaskCount: 2,
      remoteTaskCount: 2,
      localTasks: [],
      remoteTasks: [],
      remoteSnapshotFresh: true,
      isResolving: false,
      autoReport: {
        projectId: 'proj-1',
        recommendations: [
          {
            taskId: 'task-1',
            title: 'Task 1',
            recommendation: 'remote',
            confidence: 'suggest',
            reason: '云端版本较新',
            reasoning: ['云端更新时间更晚'],
            conflictedFields: ['content'],
          },
          {
            taskId: 'task-2',
            title: 'Task 2',
            recommendation: 'remote',
            confidence: 'auto',
            reason: '任务仅存在于云端',
            reasoning: ['其他设备新建'],
            conflictedFields: [],
          },
        ],
        autoCount: 1,
        suggestCount: 1,
        manualCount: 0,
        generatedAt: '2026-03-30T00:00:00.000Z',
        overallSuggestion: '可直接应用系统建议',
      },
      taskResolutions: new Map([['task-1', 'local']]),
      selectiveMode: true,
    } as unknown as Parameters<DashboardModalComponent['applyAutoResolution']>[0];

    await component.applyAutoResolution(conflict);

    expect(projectOpsMock.resolveConflictWithPlan).toHaveBeenCalledWith(
      'proj-1',
      expect.objectContaining({
        taskChoices: expect.objectContaining({
          'task-1': 'local',
          'task-2': 'remote',
        }),
        appliedBy: 'mixed',
      }),
      expect.objectContaining({ backgroundPersist: false }),
    );
    expect(projectOpsMock.resolveConflict).not.toHaveBeenCalled();
    expect(loadConflictsSpy).toHaveBeenCalled();
    expect(toastMock.success).toHaveBeenCalledWith(
      '冲突已处理',
      '结果已确认并归档',
    );
  });

  it('远端快照过期时不应允许直接应用系统建议', async () => {
    const loadConflictsSpy = vi.spyOn(component, 'loadConflicts').mockResolvedValue(undefined);
    const staleConflict = {
      projectId: 'proj-1',
      projectName: 'Local Project',
      reason: 'version_mismatch',
      reasonLabel: '版本不匹配',
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localTaskCount: 1,
      remoteTaskCount: 1,
      localTasks: [],
      remoteTasks: [],
      remoteSnapshotFresh: false,
      isResolving: false,
      autoReport: {
        projectId: 'proj-1',
        recommendations: [
          {
            taskId: 'task-1',
            title: 'Task 1',
            recommendation: 'remote',
            confidence: 'suggest',
            reason: '云端版本较新',
            reasoning: ['云端更新时间更晚'],
            conflictedFields: ['content'],
          },
        ],
        autoCount: 0,
        suggestCount: 1,
        manualCount: 0,
        generatedAt: '2026-03-30T00:00:00.000Z',
        overallSuggestion: '建议先确认后再处理',
      },
      taskResolutions: new Map(),
      selectiveMode: false,
    } as unknown as Parameters<DashboardModalComponent['applyAutoResolution']>[0];

    expect(component.canApplySuggestedResolution(staleConflict)).toBe(false);
    expect(component.getSuggestedResolutionSummary(staleConflict)).toContain('不是本轮冲突中的最新结果');

    await component.applyAutoResolution(staleConflict);

    expect(projectOpsMock.resolveConflictWithPlan).not.toHaveBeenCalled();
    expect(loadConflictsSpy).not.toHaveBeenCalled();
    expect(toastMock.warning).toHaveBeenCalledWith(
      '建议暂不可直接应用',
      '当前云端快照不是本轮最新结果，请先重新同步或逐项确认后再处理',
    );
  });

  it('never echoes an unknown internal conflict reason into the customer badge', async () => {
    const record = { ...createConflictRecord(true), reason: 'SYNC_UNKNOWN_REASON task:delete 19b40ce8' };
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    await component.loadConflicts();
    expect(component.conflictItems()[0].reasonLabel).toBe('需要核对');
    expect(component.conflictItems()[0].reason).toBe(record.reason);
  });

  it('background conflict refresh must not take the user away from the queue tab', async () => {
    conflictStorageMock.getAllConflicts.mockResolvedValue([createConflictRecord(true)]);
    await component.loadConflicts();
    component.activeTab.set('queue');
    await component.loadConflicts();
    expect(component.activeTab()).toBe('queue');
  });

  it('preserves unaffected task choices when a different task changes in the conflict round', async () => {
    const record = createConflictRecord(true);
    const local = createTask('task-1', '本地一', record.conflictedAt);
    const remote = createTask('task-1', '云端一', record.conflictedAt);
    const other = createTask('task-2', '原版本', record.conflictedAt);
    const first = { ...record, localProject: { ...record.localProject, tasks: [local, other] },
      remoteProject: { ...record.remoteProject!, tasks: [remote, other] } };
    const second = { ...first, remoteProject: { ...first.remoteProject,
      tasks: [remote, { ...other, content: '其他任务新内容' }] } };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([first]).mockResolvedValue([second]);
    await component.loadConflicts();
    component.onTaskSelectionChange('proj-1', new Map([['task-1', 'local'], ['task-2', 'remote']]));
    await component.loadConflicts();
    expect([...component.conflictItems()[0].taskResolutions!]).toEqual([['task-1', 'local']]);
  });

  it('does not retain a task choice when its delete baseline changes', async () => {
    const record = createConflictRecord(true);
    const local = createTask('task-1', '本地', record.conflictedAt);
    const remote = createTask('task-1', '云端', record.conflictedAt);
    const first = { ...record,
      localProject: { ...record.localProject, tasks: [local] },
      remoteProject: { ...record.remoteProject!, tasks: [remote] },
    };
    const second = { ...first, pendingTaskDeleteIds: ['task-1'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'task-1': record.conflictedAt } };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([first]).mockResolvedValue([second]);
    await component.loadConflicts();
    component.onTaskSelectionChange('proj-1', new Map([['task-1', 'local']]));
    await component.loadConflicts();
    expect(component.conflictItems()[0].taskResolutions?.size ?? 0).toBe(0);
  });

  it('does not retain task choices across different conflict owners', async () => {
    const record = createConflictRecord(true);
    const first = { ...record,
      localProject: { ...record.localProject, tasks: [createTask('task-1', '本地', record.conflictedAt)] },
      remoteProject: { ...record.remoteProject!, tasks: [createTask('task-1', '云端', record.conflictedAt)] },
    };
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([first])
      .mockResolvedValue([{ ...first, ownerUserId: 'another-owner' }]);
    await component.loadConflicts();
    component.onTaskSelectionChange('proj-1', new Map([['task-1', 'local']]));
    await component.loadConflicts();
    expect(component.conflictItems()[0].taskResolutions?.size ?? 0).toBe(0);
  });

  it('applyAutoResolution 执行前应阻止旧 UI 建议覆盖已更新的冲突证据', async () => {
    const originalRecord = createConflictRecord(true);
    const localTask = createTask('task-1', '本地标题', '2026-03-30T00:05:00.000Z');
    const remoteTask = createTask('task-1', '云端标题', '2026-03-30T00:10:00.000Z');
    const latestRecord = {
      ...originalRecord,
      operationConflicts: [{
        actionType: 'task:update' as const,
        entityType: 'task' as const,
        entityId: 'task-1',
        projectId: 'proj-1',
        operationId: 'op-task-new',
        localEntity: localTask,
        remoteEntity: remoteTask,
        message: '后台同步追加了新的任务冲突证据',
        conflictedAt: '2026-03-30T00:11:00.000Z',
        reason: 'remote-newer' as const,
      }],
    };
    const staleConflict = {
      projectId: 'proj-1',
      projectName: 'Local Project',
      reason: 'version_mismatch',
      reasonLabel: '版本不匹配',
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localTaskCount: 1,
      remoteTaskCount: 1,
      localTasks: [localTask],
      remoteTasks: [remoteTask],
      operationConflictSummaries: [],
      remoteSnapshotFresh: true,
      isResolving: false,
      autoReport: {
        projectId: 'proj-1',
        recommendations: [{
          taskId: 'task-1',
          title: 'Task 1',
          recommendation: 'remote',
          confidence: 'auto',
          reason: '云端版本较新',
          reasoning: ['云端更新时间更晚'],
          conflictedFields: ['content'],
        }],
        autoCount: 1,
        suggestCount: 0,
        manualCount: 0,
        generatedAt: '2026-03-30T00:00:00.000Z',
        overallSuggestion: '可直接应用系统建议',
      },
      taskResolutions: new Map(),
      selectiveMode: false,
      sourceFingerprint: captureConflictFingerprint(originalRecord, null, 'user-1'),
    } as unknown as Parameters<DashboardModalComponent['applyAutoResolution']>[0];
    conflictStorageMock.getConflict.mockResolvedValueOnce(latestRecord);
    const loadConflictsSpy = vi.spyOn(component, 'loadConflicts').mockResolvedValue(undefined);

    await component.applyAutoResolution(staleConflict);

    expect(conflictStorageMock.getConflict).toHaveBeenCalledWith('proj-1');
    expect(projectOpsMock.resolveConflictWithPlan).not.toHaveBeenCalled();
    expect(loadConflictsSpy).toHaveBeenCalled();
    expect(toastMock.warning).toHaveBeenCalledWith(
      '冲突已更新',
      '冲突数据已变化，已刷新列表，请基于最新状态重新应用系统建议',
    );
  });

  it('保留逐项选择并在后台同义重捕获后继续应用，而不是重置为 0/3', async () => {
    const base = createConflictRecord(true);
    const localTasks = [
      createTask('task-1', '本地一', '2026-03-30T00:05:00.000Z'),
      createTask('task-2', '本地二', '2026-03-30T00:05:00.000Z'),
      createTask('task-3', '本地三', '2026-03-30T00:05:00.000Z'),
    ];
    const remoteTasks = [
      createTask('task-1', '云端一', '2026-03-30T00:10:00.000Z'),
      createTask('task-2', '云端二', '2026-03-30T00:10:00.000Z'),
      createTask('task-3', '云端三', '2026-03-30T00:10:00.000Z'),
    ];
    const baseOperationConflict = {
      actionId: 'action-task-1',
      actionType: 'task:update' as const,
      entityType: 'task' as const,
      entityId: 'task-1',
      projectId: 'proj-1',
      operationId: 'attempt-1',
      localEntity: localTasks[0],
      remoteEntity: remoteTasks[0],
      code: 'TASK_REMOTE_NEWER',
      message: '远端任务更新较新',
      details: { taskId: 'task-1', projectId: 'proj-1', reason: 'remote-newer' },
      conflictedAt: '2026-03-30T00:00:00.000Z',
      reason: 'remote-newer' as const,
    };
    const originalRecord: ConflictRecord = {
      ...base,
      localProject: { ...base.localProject, tasks: localTasks },
      remoteProject: { ...base.remoteProject!, tasks: remoteTasks },
      operationConflicts: [baseOperationConflict],
    };
    const recapturedRecord: ConflictRecord = {
      ...originalRecord,
      localProject: {
        ...originalRecord.localProject,
        tasks: [localTasks[2], localTasks[0], localTasks[1]],
      },
      conflictedAt: '2026-03-30T00:00:08.000Z',
      operationConflicts: [{
        ...baseOperationConflict,
        actionId: 'action-task-1-retry',
        operationId: 'attempt-2',
        conflictedAt: '2026-03-30T00:00:08.000Z',
      }],
    };
    conflictStorageMock.getAllConflicts
      .mockResolvedValueOnce([originalRecord])
      .mockResolvedValue([recapturedRecord]);
    conflictStorageMock.getConflict.mockResolvedValue(recapturedRecord);
    projectOpsMock.resolveConflictWithPlan.mockResolvedValueOnce(false);

    await component.loadConflicts();
    component.onTaskSelectionChange('proj-1', new Map([
      ['task-1', 'local'], ['task-2', 'remote'], ['task-3', 'local'],
    ]));
    const selectedConflict = component.conflictItems()[0];
    expect(component.selectedConflictChoiceCount(selectedConflict)).toBe(3);

    await component.applySelectiveResolution(selectedConflict);

    expect(toastMock.warning).not.toHaveBeenCalledWith(
      '冲突已更新',
      '冲突数据已变化，已刷新列表，请基于最新状态重新应用系统建议',
    );
    expect(projectOpsMock.resolveConflictWithPlan).toHaveBeenCalledOnce();
    expect(component.conflictItems()[0].taskResolutions?.size).toBe(3);
    expect(component.conflictItems()[0].conflictKey).toBe(selectedConflict.conflictKey);
  });

  it('exports via the read-only evidence read without a promoting getConflict', async () => {
    const record = createConflictRecord(true);
    const evidenceRead = vi.fn().mockResolvedValue({ status: 'captured', indexedDb: record, fallback: null });
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    (conflictStorageMock as unknown as { readConflictEvidenceForExport: typeof evidenceRead })
      .readConflictEvidenceForExport = evidenceRead;
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:evidence'), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    await component.loadConflicts();
    const loadSpy = vi.spyOn(component, 'loadConflicts');
    conflictStorageMock.getAllConflicts.mockClear();
    const countSpy = vi.fn();
    (conflictStorageMock as unknown as { getConflictCount: typeof countSpy }).getConflictCount = countSpy;

    await component.exportConflictEvidence('proj-1');

    expect(evidenceRead).toHaveBeenCalled();
    expect(conflictStorageMock.getConflict).not.toHaveBeenCalled();
    // Export itself must not re-enter list/count refresh work.
    expect(loadSpy).not.toHaveBeenCalled();
    expect(countSpy).not.toHaveBeenCalled();
    expect(conflictStorageMock.getAllConflicts).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    click.mockRestore();
    vi.unstubAllGlobals();
  });

  it('fails closed with a typed message when fallbacks are ambiguous and still never reads via getConflict', async () => {
    const record = createConflictRecord(true);
    const evidenceRead = vi.fn().mockResolvedValue({ status: 'fallback-ambiguous' });
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    (conflictStorageMock as unknown as { readConflictEvidenceForExport: typeof evidenceRead })
      .readConflictEvidenceForExport = evidenceRead;

    await component.loadConflicts();
    await component.exportConflictEvidence('proj-1');

    expect(conflictStorageMock.getConflict).not.toHaveBeenCalled();
    const messages = toastMock.error.mock.calls.map(call => call[1]);
    expect(messages.some(message => String(message).includes('\u65E0\u6CD5\u5B8C\u6574\u5BFC\u51FA'))).toBe(true);
    vi.unstubAllGlobals();
  });

  it('real storage: the export step never promotes and performs zero writes', async () => {
    const writes: string[] = [];
    const refreshes = captureCountRefreshes();
    const store = new Map<string, unknown>();
    const record = createConflictRecord(true);
    const stored = toStoredConflictRecord({ ...record, ownerUserId: 'user-1' } as never, 'user-1');
    vi.stubGlobal('indexedDB', {
      databases: vi.fn(async () => [{ name: 'nanoflow-conflicts', version: 2 }]),
      open: vi.fn(() => {
        const opened = {
          close: vi.fn(),
          transaction: () => {
            const tx: Record<string, unknown> = {};
            tx['objectStore'] = () => ({
              get: (id: string) => {
                const request: Record<string, unknown> = {};
                queueMicrotask(() => {
                  request['result'] = store.get(id) ?? null;
                  (request['onsuccess'] as ((e: unknown) => void) | undefined)?.({});
                });
                return request;
              },
              put: () => { writes.push('put'); return {}; },
              delete: () => { writes.push('delete'); return {}; },
              clear: () => { writes.push('clear'); return {}; },
              index: () => ownerIndex(store),
            });
            return tx;
          },
        };
        const request: Record<string, unknown> = { result: opened };
        queueMicrotask(() => (request['onsuccess'] as ((e: unknown) => void) | undefined)?.({}));
        return request;
      }),
    });

    const storageInjector = Injector.create({ providers: [
      { provide: ConflictStorageService, useClass: ConflictStorageService },
      { provide: LoggerService, useValue: loggerMock },
      { provide: AuthService, useValue: authServiceMock },
    ] });
    const realStorage = runInInjectionContext(storageInjector, () => storageInjector.get(ConflictStorageService));
    // Quiescence: await the constructor's own count read, not a second one.
    await Promise.all(refreshes.pending.splice(0));
    expect(realStorage.conflictCount()).toBe(0);
    // Seed only after quiescence: seeding first would let this drain promote the
    // newer fallback and clear it before the export step is measured.
    store.set(stored.scopedId, stored);
    await realStorage.refreshConflictCount();
    await Promise.all(refreshes.pending.splice(0));
    expect(realStorage.conflictCount()).toBe(1);
    const fallbackRaw = JSON.stringify({ ...record, ownerUserId: 'user-1', localVersion: record.localVersion + 1 });
    localStorage.setItem('nanoflow.conflict.user-1.proj-1', fallbackRaw);
    const idbBefore = JSON.stringify(store.get(stored.scopedId));
    writes.length = 0;
    const promotingRead = vi.spyOn(realStorage, 'getConflict');

    const injector = Injector.create({ providers: [
      SyncQueueStatusProjectionService,
      { provide: ActionQueueService, useValue: actionQueueMock },
      { provide: SyncStateService, useValue: syncServiceMock },
      { provide: RetryQueueService, useValue: retryQueueMock },
      { provide: AuthService, useValue: authServiceMock },
      { provide: ConflictStorageService, useValue: realStorage },
      { provide: ProjectOperationService, useValue: projectOpsMock },
      { provide: ToastService, useValue: toastMock },
      { provide: SyncCoordinatorService, useValue: syncCoordinatorMock },
      { provide: LoggerService, useValue: loggerMock },
      { provide: ConflictAutoResolverService, useClass: ConflictAutoResolverService, deps: [LoggerService] },
      { provide: ProjectStore, useValue: { getProject: vi.fn(() => undefined) } },
      { provide: ProjectStateService, useValue: projectStateMock },
      { provide: DisasterBackupService, useValue: disasterBackupMock },
      { provide: UserSessionService, useValue: userSessionMock },
    ] });
    const realComponent = runInInjectionContext(injector, () => new DashboardModalComponent());
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:evidence'), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    await realComponent.exportConflictEvidence('proj-1');

    expect(promotingRead).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(JSON.stringify(store.get(stored.scopedId))).toBe(idbBefore);
    expect(localStorage.getItem('nanoflow.conflict.user-1.proj-1')).toBe(fallbackRaw);
    click.mockRestore();
    refreshes.restore();
    vi.unstubAllGlobals();
  });

  it('real storage: ambiguous fallbacks fail closed with zero writes and unchanged bytes', async () => {
    const writes: string[] = [];
    const refreshes = captureCountRefreshes();
    const store = new Map<string, unknown>();
    const record = createConflictRecord(true);
    const stored = toStoredConflictRecord({ ...record, ownerUserId: 'user-1' } as never, 'user-1');
    vi.stubGlobal('indexedDB', {
      databases: vi.fn(async () => [{ name: 'nanoflow-conflicts', version: 2 }]),
      open: vi.fn(() => {
        const opened = {
          close: vi.fn(),
          transaction: () => {
            const tx: Record<string, unknown> = {};
            tx['objectStore'] = () => ({
              get: (id: string) => {
                const request: Record<string, unknown> = {};
                queueMicrotask(() => {
                  request['result'] = store.get(id) ?? null;
                  (request['onsuccess'] as ((e: unknown) => void) | undefined)?.({});
                });
                return request;
              },
              put: () => { writes.push('put'); return {}; },
              delete: () => { writes.push('delete'); return {}; },
              clear: () => { writes.push('clear'); return {}; },
              index: () => ownerIndex(store),
            });
            return tx;
          },
        };
        const request: Record<string, unknown> = { result: opened };
        queueMicrotask(() => (request['onsuccess'] as ((e: unknown) => void) | undefined)?.({}));
        return request;
      }),
    });

    const storageInjector = Injector.create({ providers: [
      { provide: ConflictStorageService, useClass: ConflictStorageService },
      { provide: LoggerService, useValue: loggerMock },
      { provide: AuthService, useValue: authServiceMock },
    ] });
    const realStorage = runInInjectionContext(storageInjector, () => storageInjector.get(ConflictStorageService));
    // Quiescence: await the constructor's own count read, not a second one.
    await Promise.all(refreshes.pending.splice(0));
    expect(realStorage.conflictCount()).toBe(0);
    // Seed only after quiescence so this drain cannot promote either source.
    store.set(stored.scopedId, stored);
    await realStorage.refreshConflictCount();
    await Promise.all(refreshes.pending.splice(0));
    expect(realStorage.conflictCount()).toBe(1);
    const scopedRaw = JSON.stringify({ ...record, ownerUserId: 'user-1', localVersion: 8 });
    const unscopedRaw = JSON.stringify({ ...record, ownerUserId: 'user-1', localVersion: 9 });
    localStorage.setItem('nanoflow.conflict.user-1.proj-1', scopedRaw);
    localStorage.setItem('nanoflow.conflict.proj-1', unscopedRaw);
    writes.length = 0;

    const injector = Injector.create({ providers: [
      SyncQueueStatusProjectionService,
      { provide: ActionQueueService, useValue: actionQueueMock },
      { provide: SyncStateService, useValue: syncServiceMock },
      { provide: RetryQueueService, useValue: retryQueueMock },
      { provide: AuthService, useValue: authServiceMock },
      { provide: ConflictStorageService, useValue: realStorage },
      { provide: ProjectOperationService, useValue: projectOpsMock },
      { provide: ToastService, useValue: toastMock },
      { provide: SyncCoordinatorService, useValue: syncCoordinatorMock },
      { provide: LoggerService, useValue: loggerMock },
      { provide: ConflictAutoResolverService, useClass: ConflictAutoResolverService, deps: [LoggerService] },
      { provide: ProjectStore, useValue: { getProject: vi.fn(() => undefined) } },
      { provide: ProjectStateService, useValue: projectStateMock },
      { provide: DisasterBackupService, useValue: disasterBackupMock },
      { provide: UserSessionService, useValue: userSessionMock },
    ] });
    const realComponent = runInInjectionContext(injector, () => new DashboardModalComponent());
    const loadSpy = vi.spyOn(realComponent, 'loadConflicts');
    const promotingRead = vi.spyOn(realStorage, 'getConflict');
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    await realComponent.exportConflictEvidence('proj-1');

    expect(loadSpy).not.toHaveBeenCalled();
    expect(promotingRead).not.toHaveBeenCalled();
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(localStorage.getItem('nanoflow.conflict.user-1.proj-1')).toBe(scopedRaw);
    expect(localStorage.getItem('nanoflow.conflict.proj-1')).toBe(unscopedRaw);
    const messages = toastMock.error.mock.calls.map(call => String(call[1]));
    expect(messages.some(message => message.includes('\u65E0\u6CD5\u5B8C\u6574\u5BFC\u51FA'))).toBe(true);

    await realStorage.closeStorageConnections();
    click.mockRestore();
    createObjectUrl.mockRestore();
    refreshes.restore();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('exports and accepts from the actual template with one IDB evidence source', async () => {
    const record = createTombstoneConflictRecord();
    const preimage = captureRemoteTombstonePreimage(record.localProject, ['task-tombstone']);
    const capability = vi.fn().mockResolvedValue(true);
    Object.assign(projectOpsMock, { resolveRemoteTombstoneConflict: capability });
    Object.assign(conflictStorageMock, {
      readConflictEvidenceForExport: vi.fn().mockResolvedValue({ status: 'captured', indexedDb: record, fallback: null }),
    });
    conflictStorageMock.getAllConflicts.mockResolvedValue([record]);
    projectStateMock.getProjectWithCurrentData.mockReturnValue(record.localProject);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:evidence'), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      TestBed.configureTestingModule({
        imports: [DashboardModalComponent],
        providers: [
          { provide: ActionQueueService, useValue: actionQueueMock },
          { provide: SyncStateService, useValue: syncServiceMock },
          { provide: RetryQueueService, useValue: retryQueueMock },
          { provide: AuthService, useValue: authServiceMock },
          { provide: ConflictStorageService, useValue: conflictStorageMock },
          { provide: ProjectOperationService, useValue: projectOpsMock },
          { provide: ToastService, useValue: toastMock },
          { provide: SyncCoordinatorService, useValue: syncCoordinatorMock },
          { provide: LoggerService, useValue: loggerMock },
          { provide: ConflictAutoResolverService, useClass: ConflictAutoResolverService, deps: [LoggerService] },
          { provide: ProjectStore, useValue: { getProject: vi.fn(() => record.localProject) } },
          { provide: ProjectStateService, useValue: projectStateMock },
          { provide: DisasterBackupService, useValue: disasterBackupMock },
          { provide: UserSessionService, useValue: userSessionMock },
        ],
      });
      const fixture = TestBed.createComponent(DashboardModalComponent);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const exportButton = fixture.nativeElement.querySelector('[data-testid="conflict-tombstone-export"]') as HTMLButtonElement;
      expect(exportButton).toBeTruthy();
      exportButton.click();
      await vi.waitFor(() => {
        expect(fixture.componentInstance.exportedTombstoneConflicts().size).toBe(1);
      });
      fixture.detectChanges();
      const acceptButton = fixture.nativeElement.querySelector('[data-testid="conflict-tombstone-accept"]') as HTMLButtonElement;
      expect(acceptButton).toBeTruthy();
      expect(acceptButton.disabled).toBe(false);
      acceptButton.click();
      await vi.waitFor(() => {
        expect(capability).toHaveBeenCalled();
      });
      fixture.detectChanges();
      expect(capability).toHaveBeenCalledWith(expect.objectContaining({
        taskIds: ['task-tombstone'],
        targetPreimageDigest: preimage.digest,
      }));
      expect(projectOpsMock.resolveConflict).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      vi.unstubAllGlobals();
      delete (conflictStorageMock as { readConflictEvidenceForExport?: unknown }).readConflictEvidenceForExport;
      delete (projectOpsMock as { resolveRemoteTombstoneConflict?: unknown }).resolveRemoteTombstoneConflict;
      TestBed.resetTestingModule();
    }
  });

  it('manual sync identifies its actual awaited stage and clears it on completion', async () => {
    let finishRetry!: () => void;
    retryQueueMock.processQueue.mockImplementationOnce(() => new Promise<void>(resolve => { finishRetry = resolve; }));
    const flight = component.retryAll();
    try {
      await vi.waitFor(() => expect(retryQueueMock.processQueue).toHaveBeenCalledOnce());
      expect(component.isRetrying()).toBe(true);
      expect(component.manualSyncStage()).toBe('正在重试未确认更改…');
      expect(actionQueueMock.processQueue).not.toHaveBeenCalled();
    } finally { finishRetry?.(); await flight; }
    expect(component.isRetrying()).toBe(false);
    expect(component.manualSyncStage()).toBeNull();
  });

  it('retryAll 应先重放 RetryQueue，并把 ActionQueue 标记为手动触发', async () => {
    await component.retryAll();

    expect(actionQueueMock.processQueue).toHaveBeenCalledOnce();
    expect(actionQueueMock.processQueue).toHaveBeenCalledWith({ trigger: 'manual' });
    expect(retryQueueMock.processQueue).toHaveBeenCalledWith(undefined, true);
    expect(retryQueueMock.processQueue.mock.invocationCallOrder[0]).toBeLessThan(
      actionQueueMock.processQueue.mock.invocationCallOrder[0],
    );
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(component.manualSyncResult()).not.toBeNull();
    expect(syncCoordinatorMock.probeCloudReachability).toHaveBeenCalledOnce();
  });

  it('manual retry reconciles exported historical evidence before draining either ordinary queue', async () => {
    const entry = createLegacyReviewEntry();
    retryQueueMock.getLegacyReviewEntries.mockResolvedValue([entry]);
    retryQueueMock.getLegacyReviewExportState.mockReturnValue({
      token: 'export-token', ownerUserId: 'user-1', exportedAt: '2026-12-15T00:00:00.000Z',
      itemCount: 1, digests: [entry.evidenceDigest],
    });
    retryQueueMock.recoverLegacyTaskUpsertReview.mockResolvedValueOnce({
      status: 'unknown', operationId: entry.item.operationId, evidenceDigest: entry.evidenceDigest,
      reason: 'remote-state-changed',
    });

    await component.retryAll();

    expect(retryQueueMock.recoverLegacyTaskUpsertReview).toHaveBeenCalledWith({
      operationId: entry.item.operationId, evidenceDigest: entry.evidenceDigest,
    });
    expect(retryQueueMock.recoverLegacyTaskUpsertReview.mock.invocationCallOrder[0]).toBeLessThan(
      retryQueueMock.processQueue.mock.invocationCallOrder[0],
    );
    expect(component.manualSyncResult()?.message).toContain('历史记录已核对 1 条');
    expect(component.manualSyncResult()?.message).toContain('仍需核对 1 条');
  });

  it('the prominent sync button runs the queue pipeline instead of only refreshing the project', async () => {
    TestBed.configureTestingModule({
      imports: [DashboardModalComponent],
      providers: conflictModalProviders(),
    });
    const fixture = TestBed.createComponent(DashboardModalComponent);
    try {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const button = fixture.nativeElement.querySelector('[data-testid="dashboard-retry-all"]') as HTMLButtonElement;
      expect(button).toBeTruthy();
      expect(button.disabled).toBe(false);
      expect(button.textContent).toContain('核对并同步');
      const retrySpy = vi.spyOn(fixture.componentInstance, 'retryAll');
      button.click();
      await vi.waitFor(() => expect(retrySpy).toHaveBeenCalledOnce());
      await retrySpy.mock.results[0]!.value;
      await fixture.whenStable();
      expect(retrySpy).toHaveBeenCalledOnce();
      expect(fixture.componentInstance.queueStorageReady()).toBe(true);
      expect(fixture.componentInstance.manualSyncResult()).not.toBeNull();
      expect(retryQueueMock.processQueue).toHaveBeenCalledOnce();
      expect(actionQueueMock.processQueue).toHaveBeenCalledOnce();
      expect(syncCoordinatorMock.resyncActiveProject).not.toHaveBeenCalled();
      expect(syncCoordinatorMock.resyncActiveProject).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      TestBed.resetTestingModule();
    }
  });

  it('手动同步的连通性探测失败时保留队列并停止重放', async () => {
    syncCoordinatorMock.probeCloudReachability.mockResolvedValueOnce(false);

    await component.retryAll();

    expect(syncCoordinatorMock.probeCloudReachability).toHaveBeenCalledOnce();
    expect(retryQueueMock.processQueue).not.toHaveBeenCalled();
    expect(actionQueueMock.processQueue).not.toHaveBeenCalled();
    expect(component.manualSyncResult()).toMatchObject({ title: '网络尚未恢复' });
  });

  it('manual retry never acknowledges isolated or failed operations as successful', async () => {
    const deadLetter: DeadLetterItem = {
      action: {
        id: 'manual-retry-failed',
        operationId: 'manual-retry-operation',
        type: 'update',
        entityType: 'project',
        entityId: 'project-1',
        payload: {} as never,
        timestamp: 1,
        retryCount: 1,
      },
      failedAt: '2026-12-15T00:00:00.000Z',
      reason: 'network failure',
    };
    actionQueueMock.deadLetterQueue.set([deadLetter]);
    actionQueueMock.deadLetterSize.set(1);
    try {
      await component.retryAll();
      expect(toastMock.success).not.toHaveBeenCalled();
      expect(component.manualSyncResult()).not.toBeNull();
    } finally {
      actionQueueMock.deadLetterQueue.set([]);
      actionQueueMock.deadLetterSize.set(0);
    }
  });

  it('uses the shared actionable projection across preserved, task replay and ordinary dead letters', () => {
    const deadLetter = (
      id: string,
      entityType: DeadLetterItem['action']['entityType'],
      reason: string,
      lastError?: string,
    ): DeadLetterItem => ({
      action: {
        id,
        operationId: `operation-${id}`,
        type: 'update',
        entityType,
        entityId: `entity-${id}`,
        payload: {} as never,
        timestamp: 1,
        retryCount: 1,
        lastError,
      },
      failedAt: '2026-12-15T00:00:00.000Z',
      reason,
    });
    const preserved = deadLetter('preserved', 'focus-session', 'remote-newer');
    const taskReplay = deadLetter('task-replay', 'task', 'operation_id_payload_mismatch');
    const ordinary = Array.from({ length: 7 }, (_, index) =>
      deadLetter(`ordinary-${index}`, 'project', `failed ${index}`, `HTTP 403 ${index}`));
    actionQueueMock.deadLetterQueue.set([preserved, taskReplay, ...ordinary]);
    try {
      expect(component.deadLetterCounts()).toEqual({
        total: 9,
        preservedRemoteFocusConflicts: 1,
        actionableFailures: 7,
      });
      expect(component.hasPreservedRemoteFocusConflict()).toBe(true);
      expect(component.hasExplicitConflictRecovery()).toBe(true);
      expect(component.isPreservedRemoteFocusConflict(preserved)).toBe(true);
      expect(component.isTaskReplayIdentityConflict(taskReplay)).toBe(true);
      expect(component.actionableDeadLetterFailureCount()).toBe(7);
      expect(component.detailedStatus()).toBe('7 个操作失败');
      component.clearAllDeadLetters();
      expect(actionQueueMock.clearDeadLetterQueue).not.toHaveBeenCalled();
    } finally {
      actionQueueMock.deadLetterQueue.set([]);
    }
  });

  it('manual sync shows the actual gate inline rather than a generic export toast', async () => {
    actionQueueMock.queueSize.set(38);
    actionQueueMock.processQueue.mockResolvedValueOnce({ processed: 0, failed: 0, movedToDeadLetter: 0,
      earlyReturnReason: 'lease-retry-later' } as never);
    try {
      await component.retryAll();
      expect(component.manualSyncResult()?.title).toBe('同步暂未推进');
      expect(component.manualSyncResult()?.message).toContain('另一窗口正在同步，请稍后重试');
      expect(component.manualSyncResult()?.message).toContain('38');
      expect(toastMock.warning).not.toHaveBeenCalled();
      expect(toastMock.success).not.toHaveBeenCalled();
    } finally { actionQueueMock.queueSize.set(0); }
  });

  it('manual sync surfaces a RetryQueue gate instead of treating an empty result as success', async () => {
    retryQueueMock.processQueue.mockResolvedValueOnce({
      processed: 0,
      remaining: 3,
      durationMs: 1,
      completed: true,
      earlyReturnReason: 'offline-or-circuit-open',
      blocked: {
        total: 3,
        byReason: { 'offline-or-circuit-open': 3 },
        items: [],
      },
    });
    try {
      await component.retryAll();
      expect(component.manualSyncResult()?.title).toBe('同步暂未推进');
      expect(component.manualSyncResult()?.message).toContain('网络不可用或同步保护中');
      expect(component.manualSyncResult()?.message).toContain('3');
      expect(toastMock.success).not.toHaveBeenCalled();
    } finally {
      retryQueueMock.processQueue.mockReset();
      retryQueueMock.processQueue.mockResolvedValue(undefined);
    }
  });

  it('keeps the completed pass receipt while current conflicts and backlog change', async () => {
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([createConflictRecord(true)]);
    await component.loadConflicts();
    component.manualSyncResult.set({
      title: '本次已同步 1 项', message: '另有 1 项冲突、失败或历史记录待核对。',
      requiresConflictReview: true,
      completedSync: { ownerUserId: authUserId(), explanations: [] },
    });
    expect(component.manualSyncPresentation()?.message).toContain('另有 1 项');
    conflictStorageCount.set(0);
    component.conflictItems.set([]);
    expect(component.manualSyncPresentation()?.title).toBe('本次已同步 1 项');
    expect(component.manualSyncPresentation()?.message).not.toContain('另有 1 项');
    expect(component.manualSyncPresentation()?.requiresConflictReview).toBe(false);
    actionQueueMock.queueSize.set(2);
    expect(component.manualSyncPresentation()?.message).toContain('仍有 2 项待同步');
    expect(component.manualSyncPresentation()?.message).not.toContain('队列为空');
    component.conflictsReadReady.set(false);
    expect(component.manualSyncPresentation()?.message).toContain('冲突与历史记录待确认');
    expect(component.manualSyncPresentation()?.requiresConflictReview).toBe(false);
    authUserId.set('another-owner');
    expect(component.manualSyncPresentation()).toBeNull();
  });

  it('never renders an empty queue from a completed pass when current queue storage becomes unknown', async () => {
    await component.loadConflicts();
    component.manualSyncResult.set({ title: '本次已同步 1 项', message: '当前待同步队列为空。',
      completedSync: { ownerUserId: authUserId(), explanations: [] } });
    actionQueueOwnerLoadState = 'unknown';
    for (const listener of actionQueueOwnerStorageListeners) listener();
    expect(component.manualSyncPresentation()?.message).toContain('本地队列待确认');
    expect(component.manualSyncPresentation()?.message).not.toContain('队列为空');
  });

  it('keeps the latest complete conflict read when an older read returns late', async () => {
    let finishOlder!: (records: ConflictRecord[]) => void;
    conflictStorageMock.getAllConflicts.mockReturnValueOnce(new Promise<ConflictRecord[]>(resolve => { finishOlder = resolve; }));
    const older = component.loadConflicts();
    expect(component.conflictsReadReady()).toBe(false);
    conflictStorageMock.getAllConflicts.mockResolvedValueOnce([]);
    await component.loadConflicts();
    expect(component.conflictsReadReady()).toBe(true);
    finishOlder([createConflictRecord(true)]);
    await older;
    expect(component.conflictItems()).toEqual([]);
    expect(component.conflictsReadReady()).toBe(true);
  });

  it('manual sync uses the settled remote count instead of subtracting every settle failure', async () => {
    actionQueueMock.processQueue.mockResolvedValueOnce({
      processed: 4,
      failed: 0,
      movedToDeadLetter: 0,
      remoteSuccessCount: 2,
      settledRemoteSuccessCount: 2,
      remaining: 0,
      blocked: { total: 1, byReason: { 'settle-failed': 1 }, actions: [] },
    } as never);
    try {
      await component.retryAll();
      expect(component.manualSyncResult()?.title).toBe('本次已同步 2 项');
    } finally {
      actionQueueMock.processQueue.mockReset();
      actionQueueMock.processQueue.mockResolvedValue(undefined);
    }
  });

  it('manual sync does not count a local no-op as remote success when no settled count is provided', async () => {
    actionQueueMock.processQueue.mockResolvedValueOnce({
      processed: 2,
      failed: 0,
      movedToDeadLetter: 0,
      remoteSuccessCount: 0,
      remaining: 0,
    } as never);
    try {
      await component.retryAll();
      expect(component.manualSyncResult()?.title).toBe('本轮处理结束');
    } finally {
      actionQueueMock.processQueue.mockReset();
      actionQueueMock.processQueue.mockResolvedValue(undefined);
    }
  });

  it('manual sync never counts attempted RetryQueue items as synced', async () => {
    retryQueueMock.processQueue.mockResolvedValueOnce({
      processed: 3,
      remaining: 0,
      durationMs: 1,
      completed: true,
      remoteSuccessCount: 0,
    });
    try {
      await component.retryAll();
      expect(component.manualSyncResult()?.title).toBe('本轮处理结束');
    } finally {
      retryQueueMock.processQueue.mockReset();
      retryQueueMock.processQueue.mockResolvedValue(undefined);
    }
  });

  it('manual sync retries frozen storage and awaits held recovery before queue processing', async () => {
    const frozen = signal(true);
    const recover = vi.fn(async () => { frozen.set(false); return true; });
    const handoff = vi.fn(async () => true);
    Object.assign(actionQueueMock, { queueFrozen: frozen, retryFrozenStorage: recover,
      requestProjectConflictHandoffRecoveryAndWait: handoff });
    try {
      await component.retryAll();
      expect(recover).toHaveBeenCalledOnce();
      expect(handoff).toHaveBeenCalledOnce();
      expect(recover.mock.invocationCallOrder[0]).toBeLessThan(handoff.mock.invocationCallOrder[0]);
      expect(handoff.mock.invocationCallOrder[0]).toBeLessThan(retryQueueMock.processQueue.mock.invocationCallOrder[0]);
    } finally {
      for (const key of ['queueFrozen', 'retryFrozenStorage', 'requestProjectConflictHandoffRecoveryAndWait'])
        delete (actionQueueMock as Record<string, unknown>)[key];
    }
  });

  it('manual sync cannot process queues after an owner switch during recovery', async () => {
    Object.assign(actionQueueMock, { requestProjectConflictHandoffRecoveryAndWait: vi.fn(async () => {
      authUserId.set('different-owner'); return true;
    }) });
    try {
      await component.retryAll();
      expect(retryQueueMock.processQueue).not.toHaveBeenCalled();
      expect(actionQueueMock.processQueue).not.toHaveBeenCalled();
      expect(component.manualSyncResult()).toBeNull();
    } finally {
      authUserId.set('user-1');
      delete (actionQueueMock as Record<string, unknown>).requestProjectConflictHandoffRecoveryAndWait;
    }
  });

  it('offers recovery only for the current owner task upsert', async () => {
    const recoverable = createLegacyReviewEntry();
    const foreign = createLegacyReviewEntry();
    foreign.ownerUserId = 'other-owner';
    foreign.item = { ...foreign.item, sourceUserId: 'other-owner' };
    retryQueueMock.getLegacyReviewEntries.mockResolvedValue([recoverable, foreign]);
    await component.loadQueueDiagnostics();

    expect(component.isRecoverableLegacyTaskUpsert(recoverable)).toBe(true);
    expect(component.isRecoverableLegacyTaskUpsert(foreign)).toBe(false);
  });

  it('offers safe recovery for current-owner legacy BlackBox upserts', async () => {
    const entry = createLegacyReviewEntry();
    entry.item = { ...entry.item, type: 'blackbox', projectId: undefined, data: {
      ...entry.item.data,
      id: crypto.randomUUID(),
      userId: 'user-1',
      content: '保留的速记',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      date: '2026-12-22',
      isRead: false,
      isCompleted: false,
      isArchived: false,
      deletedAt: null,
    } as never };
    retryQueueMock.getLegacyReviewEntries.mockResolvedValue([entry]);
    retryQueueMock.getLegacyReviewExportState.mockReturnValue({
      token: 't', ownerUserId: 'user-1', exportedAt: new Date().toISOString(),
      itemCount: 1, digests: [entry.evidenceDigest],
    });
    retryQueueMock.recoverLegacyBlackBoxReview.mockResolvedValueOnce({
      status: 'settled', operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest, reviewMarked: true,
      entryId: entry.item.data.id,
    });
    await component.loadQueueDiagnostics();
    expect(component.isRecoverableLegacyBlackBoxUpsert(entry)).toBe(true);
    await component.recoverLegacyBlackBoxReviewEntry(entry);
    expect(component.legacyReviewResult()).toMatchObject({ kind: 'recovered' });
    expect(retryQueueMock.recoverLegacyBlackBoxReview).toHaveBeenCalledWith({
      operationId: entry.item.operationId, evidenceDigest: entry.evidenceDigest,
    });
  });

  it('turns a remote-divergent legacy BlackBox into an explicit new-operation choice', async () => {
    const entry = createLegacyReviewEntry();
    entry.item = {
      ...entry.item,
      type: 'blackbox',
      projectId: undefined,
      data: {
        ...entry.item.data,
        id: crypto.randomUUID(),
        userId: 'user-1',
        content: '保留的速记',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        date: '2026-12-22',
        isRead: false,
        isCompleted: false,
        isArchived: false,
        deletedAt: null,
      } as never,
    };
    retryQueueMock.getLegacyReviewEntries.mockResolvedValue([entry]);
    retryQueueMock.getLegacyReviewExportState.mockReturnValue({
      token: 't', ownerUserId: 'user-1', exportedAt: new Date().toISOString(),
      itemCount: 1, digests: [entry.evidenceDigest],
    });
    retryQueueMock.recoverLegacyBlackBoxReview.mockResolvedValueOnce({
      status: 'remote-divergent', operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest, reason: 'remote-version-divergent',
      receiptConsumed: false,
    });
    retryQueueMock.restoreLegacyBlackBoxReview.mockResolvedValueOnce({
      status: 'restore-queued', operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest, queued: true, reviewMarked: true,
      newOperationId: crypto.randomUUID(),
    });
    await component.loadQueueDiagnostics();

    await component.recoverLegacyBlackBoxReviewEntry(entry);

    expect(component.legacyReviewResult()).toMatchObject({ kind: 'review' });
    expect(component.legacyReviewResult()?.message).toContain('以本地新建操作');
    expect(component.legacyReviewRestorableOperationId()).toBe(entry.item.operationId);

    await component.restoreLegacyBlackBoxReviewEntry(entry);

    expect(retryQueueMock.restoreLegacyBlackBoxReview).toHaveBeenCalledWith({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });
    expect(retryQueueMock.processQueue).toHaveBeenCalledWith(undefined, true);
  });

  it('explains an unknown legacy reconciliation without replaying', async () => {
    const entry = createLegacyReviewEntry();
    retryQueueMock.getLegacyReviewEntries.mockResolvedValue([entry]);
    retryQueueMock.getLegacyReviewExportState.mockReturnValue({
      token: 't', ownerUserId: 'user-1', exportedAt: new Date().toISOString(),
      itemCount: 1, digests: [entry.evidenceDigest],
    });
    retryQueueMock.recoverLegacyTaskUpsertReview.mockResolvedValueOnce({
      status: 'unknown', operationId: entry.item.operationId, evidenceDigest: entry.evidenceDigest,
    });
    await component.loadQueueDiagnostics();

    await component.recoverLegacyReviewEntry(entry);

    expect(component.legacyReviewResult()).toMatchObject({ kind: 'unknown' });
    expect(component.legacyReviewResult()?.message).toContain('原记录仍保留');
  });

  it('never claims settlement when the reconcile evidence mark was not written', async () => {
    const entry = createLegacyReviewEntry();
    retryQueueMock.getLegacyReviewEntries.mockResolvedValue([entry]);
    retryQueueMock.getLegacyReviewExportState.mockReturnValue({
      token: 't', ownerUserId: 'user-1', exportedAt: new Date().toISOString(),
      itemCount: 1, digests: [entry.evidenceDigest],
    });
    retryQueueMock.recoverLegacyTaskUpsertReview.mockResolvedValueOnce({
      status: 'settled', operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest, reviewMarked: false,
    });
    await component.loadQueueDiagnostics();

    await component.recoverLegacyReviewEntry(entry);

    expect(component.legacyReviewResult()).toMatchObject({ kind: 'blocked' });
    expect(component.legacyReviewResult()?.message).toContain('未确认');
    expect(component.legacyReviewResult()?.message).not.toContain('已核对为云端已存在');
  });

  it('says queued without claiming sync success and keeps the original evidence on mark failure', async () => {
    const entry = createLegacyReviewEntry();
    retryQueueMock.getLegacyReviewEntries.mockResolvedValue([entry]);
    retryQueueMock.getLegacyReviewExportState.mockReturnValue({
      token: 't', ownerUserId: 'user-1', exportedAt: new Date().toISOString(),
      itemCount: 1, digests: [entry.evidenceDigest],
    });
    retryQueueMock.recoverLegacyTaskUpsertReview.mockResolvedValueOnce({
      status: 'replay-queued', operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest, queued: true, reviewMarked: false,
    });
    await component.loadQueueDiagnostics();

    await component.recoverLegacyReviewEntry(entry);

    expect(component.legacyReviewResult()).toMatchObject({ kind: 'queued' });
    expect(component.legacyReviewResult()?.message).toContain('原始隔离记录仍保留');
    expect(component.legacyReviewResult()?.message).not.toContain('同步成功');
  });

  describe('backgroundSyncNotice 通道（partial-handoff UI 修复）', () => {
    it('backgroundSyncNotice 信号应从 syncState 转发', () => {
      // 中文注释：partial-handoff 写到 backgroundSyncNotice 后，模板独立绑定的 signal 必须取到值。
      syncState.set({
        ...syncState(),
        backgroundSyncNotice: '部分同步失败，已进入重试队列',
      });
      expect(component.backgroundSyncNotice()).toBe('部分同步失败，已进入重试队列');
      expect(component.syncError()).toBeNull();
    });

    it('syncError 与 backgroundSyncNotice 通道互不干扰', () => {
      syncState.set({
        ...syncState(),
        syncError: '检测到版本冲突，请刷新后重试',
        backgroundSyncNotice: '部分同步失败，已进入重试队列',
      });
      // 中文注释：两个通道独立运作，模板会分别渲染红条 + 信息条。
      expect(component.syncError()).toBe('检测到版本冲突，请刷新后重试');
      expect(component.backgroundSyncNotice()).toBe('部分同步失败，已进入重试队列');
    });

    it('清空 backgroundSyncNotice 后信号回退为 null（不影响 syncError）', () => {
      syncState.set({
        ...syncState(),
        syncError: '真错误',
        backgroundSyncNotice: 'notice',
      });
      syncState.set({ ...syncState(), backgroundSyncNotice: null });
      expect(component.backgroundSyncNotice()).toBeNull();
      expect(component.syncError()).toBe('真错误');
    });
  });

  describe('cloudSyncPausedReason 通道（本地可用但云同步暂停）', () => {
    it('网络已恢复但会话不可用时应显示本地可用而非连接中断', () => {
      syncState.set({
        ...syncState(),
        isOnline: true,
        offlineMode: true,
        cloudSyncPausedReason: 'no-session',
      });

      expect(component.detailedStatus()).toBe('本地数据可用 - 登录后继续云同步');
      expect(component.hasIssues()).toBe(true);
    });
  });
  it('does not announce a durable clear before asynchronous storage confirms it',()=>{
    component.clearAllDeadLetters();expect(actionQueueMock.clearDeadLetterQueue).toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
  });
  it('reports a refused dead-letter retry without announcing success',async()=>{
    const item: DeadLetterItem = {
      action: { id: 'synthetic', operationId: 'synthetic-operation', type: 'update',
        entityType: 'project', entityId: 'project-1',
        payload: { project: createConflictRecord(true).localProject, sourceUserId: 'user-1' }, timestamp: 1, retryCount: 1,
        priority: 'normal', syncState: 'dead_letter' },
      failedAt: '2026-12-06T00:00:00.000Z', reason: 'network failure',
    };
    actionQueueMock.deadLetterQueue.set([item]);
    actionQueueMock.retryDeadLetter.mockResolvedValueOnce(false);
    await component.retryDeadLetter('synthetic', item);
    expect(actionQueueMock.retryDeadLetter).toHaveBeenCalledWith('synthetic', item);
    expect(actionQueueMock.deadLetterQueue()).toEqual([item]);
    expect(toastMock.warning).toHaveBeenCalledWith('未能重试','失败记录已保留');
    expect(toastMock.success).not.toHaveBeenCalled();
  });


  it('wires Focus conflict recovery to explicit remote and new-local-operation paths', async () => {
    const item = {
      action: {
        id: 'focus-conflict-action', operationId: 'focus-conflict-operation', type: 'update',
        entityType: 'focus-session', entityId: 'focus-session-1',
        payload: { record: { id: 'focus-session-1' }, sourceUserId: 'user-1' },
        timestamp: 1, retryCount: 1, syncState: 'dead_letter',
        lastError: 'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理',
      },
      failedAt: '2026-12-16T00:00:00.000Z', reason: 'remote-newer',
    } as unknown as DeadLetterItem;
    actionQueueMock.deadLetterQueue.set([item]);
    component.conflictRecoveryMessage.set(null);
    const comparison = { status: 'ready', ownerUserId: authServiceMock.currentUserId(),
      authFence: authServiceMock.captureAuthIdentityFence(), item };
    focusConflictRecoveryMock.inspectRemoteFocusConflict.mockResolvedValue(comparison);
    await component.inspectFocusConflict(item);
    focusConflictRecoveryMock.recoverRemoteFocusConflict
      .mockResolvedValueOnce({
        status: 'resolved', decision: 'apply-local-as-new-operation', projection: 'local-queued',
        archive: { archiveId: 'archive-1', decision: 'apply-local-as-new-operation' },
        deadLetters: [], replacement: { actionId: 'new-action', operationId: 'new-operation' },
      })
      .mockResolvedValueOnce({ status: 'remote-unavailable' });

    await component.resolveFocusConflict(item, 'apply-local');
    expect(focusConflictRecoveryMock.recoverRemoteFocusConflict).toHaveBeenCalledWith(
      item.action.id, item, 'apply-local', comparison,
    );
    expect(component.conflictRecoveryMessage()?.text).toContain('本地专注更改已排队等待同步');
    expect(component.hasExplicitConflictRecovery()).toBe(true);

    await component.inspectFocusConflict(item);
    await component.resolveFocusConflict(item, 'keep-remote');
    expect(component.conflictRecoveryMessage()?.text).toContain('无法读取同账号云端证据');
    expect(actionQueueMock.retryDeadLetter).not.toHaveBeenCalled();
    expect(actionQueueMock.dismissDeadLetter).not.toHaveBeenCalled();
    actionQueueMock.deadLetterQueue.set([]);
  });

  it('requires task replay evidence inspection before exposing the two recovery choices', async () => {
    const candidateData = createTask('task-replay-1', '候选任务', '2026-12-16T00:01:00.000Z');
    const item: DeadLetterItem = {
      action: {
        id: 'task-replay-action', operationId: 'task-replay-operation', type: 'update',
        entityType: 'task', entityId: candidateData.id,
        payload: {
          task: createTask(candidateData.id, '原任务', '2026-12-16T00:01:00.000Z'),
          projectId: 'project-1', sourceUserId: 'user-1', writeIntent: 'task_full_upsert',
        },
        timestamp: 1, retryCount: 1, syncState: 'dead_letter',
        lastError: 'SYNC_TASK_REPLAY_IDENTITY_CONFLICT | 任务回放身份冲突，已保留原操作并隔离',
      },
      failedAt: '2026-12-16T00:02:00.000Z', reason: 'business',
    };
    const inspection = {
      status: 'ready' as const,
      item,
      retryCandidates: [{
        id: 'retry-1', type: 'task' as const, operation: 'upsert' as const,
        data: candidateData, projectId: 'project-1', retryCount: 1, createdAt: 1,
        sourceUserId: 'user-1', operationId: 'retry-operation-1',
      }],
      remoteEvidence: {
        ownerUserId: 'user-1', projectId: 'project-1', taskId: candidateData.id,
        readAt: '2026-12-16T00:03:00.000Z',
        row: { id: candidateData.id, project_id: 'project-1', title: '云端任务', content: '云端正文' },
      },
    };
    actionQueueMock.deadLetterQueue.set([item]);
    component.taskConflictInspection.set(null);
    component.conflictRecoveryMessage.set(null);
    taskReplayConflictRecoveryMock.inspectTaskReplayIdentityConflict.mockResolvedValueOnce(inspection);
    taskReplayConflictRecoveryMock.recoverTaskReplayIdentityConflict.mockResolvedValueOnce({
      status: 'resolved', decision: 'use-action-payload-preserve-conflict',
      archive: { archiveId: 'archive-2' }, deadLetters: [], requeued: true, keptRetryCandidate: false,
    });

    await component.resolveTaskReplayConflict(item, 'use-action-payload-preserve-conflict');
    expect(taskReplayConflictRecoveryMock.inspectTaskReplayIdentityConflict).toHaveBeenCalledWith(
      item.action.id, item,
    );
    expect(taskReplayConflictRecoveryMock.recoverTaskReplayIdentityConflict).not.toHaveBeenCalled();
    expect(component.taskInspectionFor(item)?.status).toBe('ready');
    expect(component.taskCandidatePreview(inspection)).toContain('候选任务');
    expect(component.taskRemotePreview(inspection)).toContain('云端任务');

    await component.resolveTaskReplayConflict(item, 'use-action-payload-preserve-conflict');
    expect(taskReplayConflictRecoveryMock.recoverTaskReplayIdentityConflict).toHaveBeenCalledWith(
      item.action.id, item, 'use-action-payload-preserve-conflict',
    );
    expect(component.conflictRecoveryMessage()?.text).toContain('原操作已重新排队');
    expect(actionQueueMock.dismissDeadLetter).not.toHaveBeenCalled();
    actionQueueMock.deadLetterQueue.set([]);
  });

  describe('raw evidence fallback', () => {
    const rawEvidence = {
      schemaVersion: '1.0.0' as const,
      exportKind: 'raw-evidence' as const,
      restorable: false as const,
      ownerUserId: 'user-1',
      exportedAt: '2026-12-08T00:00:00.000Z',
      reason: 'Connection conn-1 in project project-1 has invalid identityVersion: bad',
      raw: { projects: [], tasks: [], connections: [], syncCursors: [], meta: null },
      localState: {
        offlineSnapshot: { localStorage: null, indexedDb: null, pendingWrites: [] },
        projectCursors: [],
        storeMeta: null,
        coverage: {
          localStorageSnapshot: false,
          indexedDbSnapshot: false,
          cursorStoreRead: false,
          storeMeta: false,
          pendingWrites: true,
          cursors: { expectedProjectIds: [], foundProjectIds: [], missingProjectIds: [] },
        },
      },
    };
    const retryQueueRawEvidence = {
      schemaVersion: 2 as const,
      exportKind: 'retry-queue-raw-evidence' as const,
      restorable: false as const,
      selection: 'none' as const,
      ownerUserId: 'user-1',
      exportedAt: '2026-12-16T00:00:00.000Z',
      reason: 'retry-queue-memory-evidence-unavailable' as const,
      sources: {
        indexedDB: { readStatus: 'parsed' as const, ownerStatus: 'owner-proven' as const },
        localStorage: { readStatus: 'parsed' as const, ownerStatus: 'owner-proven' as const },
        memory: { readStatus: 'unavailable' as const, ownerStatus: 'unverified' as const },
      },
      fences: { coverage: { state: 'unavailable' as const, bothStoragesRead: true, ownerScoped: true } },
      coverage: {
        ownerScoped: true,
        bothSourcesRead: true,
        memory: { status: 'unavailable' as const, complete: false, ownerScoped: false },
      },
    };

    beforeEach(() => {
      vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:raw'), revokeObjectURL: vi.fn() });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('falls back to a non-restorable raw evidence download only for the typed identity error', async () => {
      projectStateMock.getProjectsWithCurrentData.mockReturnValue([{ id: 'project-1' }]);
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(
        new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad'),
      );
      disasterBackupMock.readRawExportEvidence.mockResolvedValueOnce(rawEvidence);
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

      await component.exportSafetyPackage();

      expect(disasterBackupMock.readRawExportEvidence).toHaveBeenCalledWith(
        expect.any(Function),
        { ownerUserId: 'user-1', authFence: 'fence-1' },
      );
      expect(disasterBackupMock.readRawExportEvidence.mock.calls[0][0]()).toEqual([{ id: 'project-1' }]);
      expect(click).toHaveBeenCalledOnce();
      expect(toastMock.warning).toHaveBeenCalledWith(
        expect.stringContaining('不可直接恢复'),
        expect.any(String),
      );
      expect(toastMock.success).not.toHaveBeenCalled();
      click.mockRestore();
    });

    it('downloads non-restorable raw material when preference coverage fails strict recovery', async () => {
      const downloaded: { blob: Blob | null } = { blob: null };
      vi.stubGlobal('URL', {
        createObjectURL: vi.fn((blob: Blob) => { downloaded.blob = blob; return 'blob:preference-raw'; }),
        revokeObjectURL: vi.fn(),
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      projectStateMock.getProjectsWithCurrentData.mockReturnValue([{ id: 'project-1' }]);
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(createBackupPreferenceEvidenceIncompleteError());
      disasterBackupMock.readRawExportEvidence.mockResolvedValueOnce({
        ...rawEvidence,
        localState: {
          ...rawEvidence.localState,
          userPreferences: {
            schemaVersion: 1,
            source: 'browser-local-preferences',
            ownerUserId: 'user-1',
            capturedAt: '2026-12-16T00:00:00.000Z',
            fields: {},
          },
        },
      });

      await component.exportSafetyPackage();

      expect(disasterBackupMock.readRawExportEvidence).toHaveBeenCalledWith(
        expect.any(Function),
        { ownerUserId: 'user-1', authFence: 'fence-1' },
      );
      expect(disasterBackupMock.readRetryQueueRawEvidenceForFailure).not.toHaveBeenCalled();
      expect(click).toHaveBeenCalledOnce();
      expect(downloaded.blob).not.toBeNull();
      expect(await (downloaded.blob as Blob).text()).toContain('"userPreferences"');
      expect(toastMock.warning).toHaveBeenCalledWith(
        '原始证据已导出；不可直接恢复',
        '仅供检查，不能直接恢复。',
      );
      expect(toastMock.success).not.toHaveBeenCalled();
      click.mockRestore();
    });

    it('downloads inspect-only RetryQueue evidence when strict memory coverage fails', async () => {
      const downloaded: { blob: Blob | null } = { blob: null };
      vi.stubGlobal('URL', {
        createObjectURL: vi.fn((blob: Blob) => {
          downloaded.blob = blob;
          return 'blob:retry-queue-raw';
        }),
        revokeObjectURL: vi.fn(),
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      projectStateMock.getProjectsWithCurrentData.mockReturnValue([{ id: 'project-1' }]);
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(createRetryQueueRawInspectError(
        RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
      ));
      disasterBackupMock.readRetryQueueRawEvidenceForFailure.mockResolvedValueOnce(retryQueueRawEvidence);

      await component.exportSafetyPackage();

      expect(disasterBackupMock.buildLocalBlob).toHaveBeenCalledWith([{ id: 'project-1' }], expect.objectContaining({
        requireRestorableMemoryCoverage: true,
      }));
      expect(disasterBackupMock.readRetryQueueRawEvidenceForFailure).toHaveBeenCalledWith(
        { ownerUserId: 'user-1', authFence: 'fence-1' },
        'retry-queue-memory-evidence-unavailable',
      );
      expect(disasterBackupMock.readRawExportEvidence).not.toHaveBeenCalled();
      expect(recoverySentry.captureMessage).toHaveBeenCalledWith('Local recovery export failed', {
        level: 'warning',
        tags: {
          eventType: 'recovery_export_failure',
          mode: 'full',
          stage: 'build-blob',
          errorCategory: 'backup',
          reason: 'retry-queue-memory-evidence-unavailable',
        },
        fingerprint: ['recovery_export_failure', 'full', 'build-blob', 'backup', 'retry-queue-memory-evidence-unavailable'],
      });
      expect(click).toHaveBeenCalledOnce();
      expect(downloaded.blob).not.toBeNull();
      const parsed = JSON.parse(await (downloaded.blob as Blob).text());
      expect(parsed.exportKind).toBe('retry-queue-raw-evidence');
      expect(parsed.restorable).toBe(false);
      expect(toastMock.warning).toHaveBeenCalledWith(
        '原始证据已导出（读取不完整）',
        '仅供检查，不能直接恢复。',
      );
      expect(toastMock.success).not.toHaveBeenCalled();
    });

    it('does not claim success when RetryQueue raw evidence reading fails', async () => {
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(createRetryQueueRawInspectError(
        RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
      ));
      disasterBackupMock.readRetryQueueRawEvidenceForFailure.mockRejectedValueOnce(new Error('raw read failed'));

      await component.exportSafetyPackage();

      expect(click).not.toHaveBeenCalled();
      expect(toastMock.warning).not.toHaveBeenCalled();
      expect(toastMock.error).toHaveBeenCalled();
    });

    it('does not export a captured project projection after same-owner clearData during strict export', async () => {
      const captured = { id: 'project-1', name: 'Captured before clear', tasks: [], connections: [] };
      projectStateMock.getProjectsWithCurrentData.mockReturnValue([captured]);
      let rejectStrict!: (error: unknown) => void;
      let strictEntered!: () => void;
      const entered = new Promise<void>(resolve => { strictEntered = resolve; });
      disasterBackupMock.buildLocalBlob.mockImplementationOnce(async () => {
        strictEntered();
        await new Promise((_resolve, reject) => { rejectStrict = reject; });
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      disasterBackupMock.readRawExportEvidence.mockResolvedValueOnce(rawEvidence);
      const pending = component.exportSafetyPackage();
      await entered;
      projectStateMock.getProjectsWithCurrentData.mockReturnValue([]);
      rejectStrict(new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad'));
      await pending;
      expect(disasterBackupMock.readRawExportEvidence).toHaveBeenCalledTimes(1);
      const [projectGetter] = disasterBackupMock.readRawExportEvidence.mock.calls[0];
      expect(typeof projectGetter).toBe('function');
      expect(projectGetter()).toEqual([]);
      expect(toastMock.warning).toHaveBeenCalledWith(
        expect.stringContaining('不可直接恢复'),
        expect.any(String),
      );
      click.mockRestore();
    });
    it('does not fall back for owner, storage, or cursor failures', async () => {
      for (const error of [new Error('owner changed'), new Error('quota exceeded'), new Error('sync cursor record is invalid')]) {
        disasterBackupMock.readRawExportEvidence.mockClear();
        disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(error);
        await component.exportSafetyPackage();
        expect(disasterBackupMock.readRawExportEvidence).not.toHaveBeenCalled();
        expect(toastMock.error).toHaveBeenCalled();
      }
    });

    it('preserves a NaN identityVersion as an explicit raw-evidence anomaly', async () => {
      const downloaded: { blob: Blob | null } = { blob: null };
      vi.stubGlobal('URL', {
        createObjectURL: vi.fn((blob: Blob) => { downloaded.blob = blob; return 'blob:raw'; }),
        revokeObjectURL: vi.fn(),
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(
        new ExportConnectionIdentityVersionError('project-1', 'conn-1', NaN),
      );
      disasterBackupMock.readRawExportEvidence.mockResolvedValueOnce({
        source: {
          projects: [{ id: 'project-1', connections: [{ id: 'conn-1', identityVersion: NaN }] }],
          tasks: [],
          connections: [],
          syncCursors: [],
          meta: null,
        },
        localState: rawEvidence.localState,
      });

      await component.exportSafetyPackage();

      expect(click).toHaveBeenCalledOnce();
      expect(downloaded.blob).not.toBeNull();
      const parsed = JSON.parse(await (downloaded.blob as Blob).text());
      expect(parsed.raw.projects[0].connections[0].identityVersion).toBeNull();
      expect(parsed.encoding.anomalies).toContainEqual({
        path: ['raw', 'projects', 0, 'connections', 0, 'identityVersion'],
        type: 'nan',
        value: 'NaN',
        rawPlaceholder: null,
      });
    });
    it('does not report success when raw evidence reading fails', async () => {
      disasterBackupMock.buildLocalBlob.mockRejectedValueOnce(
        new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad'),
      );
      disasterBackupMock.readRawExportEvidence.mockRejectedValueOnce(new Error('IndexedDB read failed'));
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

      await component.exportSafetyPackage();

      expect(click).not.toHaveBeenCalled();
      expect(toastMock.success).not.toHaveBeenCalled();
      expect(toastMock.warning).not.toHaveBeenCalled();
      expect(toastMock.error).toHaveBeenCalled();
      click.mockRestore();
    });
  });
});
