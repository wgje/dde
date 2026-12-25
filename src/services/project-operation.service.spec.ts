import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  createDeferred,
  createProject,
  createProjectOperationServiceSpecContext,
  getLastProjectUpdater,
  getProjectUpdater,
  type ProjectOperationServiceSpecContext,
} from './project-operation.test-harness';
import type { Project } from '../models';
import { createProjectConflictHandoffReservationId } from './project-operation-conflict-retry-settlement.controller';
import {
  configureProjectStateData,
  registerProjectOperationCurrentDataSpecs,
} from './project-operation-current-data.spec-helpers';
import {
  registerProjectOperationConflictStaleRemoteSpecs,
  type ProjectOperationConflictStaleRemoteSpecContext,
} from './project-operation-conflict-stale-remote.spec-helpers';
import {
  registerProjectOperationConflictResolutionSpecs,
  type ProjectOperationConflictResolutionSpecContext,
} from './project-operation-conflict-resolution.spec-helpers';
import {
  registerProjectOperationDeleteSpecs,
  type ProjectOperationDeleteSpecContext,
} from './project-operation-delete.spec-helpers';
import {
  registerProjectOperationSessionRuntimeResetSpecs,
  type ProjectOperationSessionRuntimeResetSpecContext,
} from './project-operation-session-runtime-reset.spec-helpers';
import { registerProjectOperationConflictRetryOwnerFenceSpecs } from './project-operation-conflict-retry-owner-fence.spec-helpers';
import { getLocalBackupUiRestoreQuiescenceSentinelStorageKey } from './local-backup-ui-restore-writer-quiescence-tracker';
import { LocalBackupUiRestoreWriterQuiescenceService } from './local-backup-ui-restore-writer-quiescence.service';
describe('ProjectOperationService', () => {
  let service: ProjectOperationServiceSpecContext['service'];
  let projectConflict: ProjectOperationServiceSpecContext['projectConflict'];
  let mockProjectState: ProjectOperationServiceSpecContext['mockProjectState'];
  let mockSyncCoordinator: ProjectOperationServiceSpecContext['mockSyncCoordinator'];
  let mockUserSession: ProjectOperationServiceSpecContext['mockUserSession'];
  let mockAuth: ProjectOperationServiceSpecContext['mockAuth'];
  let mockWriteGuard: ProjectOperationServiceSpecContext['mockWriteGuard'];
  let mockActionQueue: ProjectOperationServiceSpecContext['mockActionQueue'];
  let mockRetryQueue: ProjectOperationServiceSpecContext['mockRetryQueue'];
  let mockConflictStorage: ProjectOperationServiceSpecContext['mockConflictStorage'];
  let mockProjectConflictDirectSync: ProjectOperationServiceSpecContext['mockProjectConflictDirectSync'];
  let mockOptimisticState: ProjectOperationServiceSpecContext['mockOptimisticState'];
  let mockChangeTracker: ProjectOperationServiceSpecContext['mockChangeTracker'];
  let mockToast: ProjectOperationServiceSpecContext['mockToast'];
  let mockSentryLazyLoader: ProjectOperationServiceSpecContext['mockSentryLazyLoader'];

  beforeEach(() => {
    ({
      service,
      projectConflict,
      mockProjectState,
      mockSyncCoordinator,
      mockUserSession,
      mockAuth,
      mockWriteGuard,
      mockActionQueue,
      mockRetryQueue,
      mockConflictStorage,
      mockProjectConflictDirectSync,
      mockOptimisticState,
      mockChangeTracker,
      mockToast,
      mockSentryLazyLoader,
    } = createProjectOperationServiceSpecContext());
  });

  function getConflictStaleRemoteSpecContext(): ProjectOperationConflictStaleRemoteSpecContext {
    mockProjectState.getProjectWithCurrentData.mockImplementation((projectId: string) =>
      mockProjectState.getProject(projectId));
    return {
      service,
      mockProjectState,
      mockSyncCoordinator,
      mockUserSession,
      mockConflictStorage,
      mockProjectConflictDirectSync,
      mockActionQueue,
      mockToast,
    };
  }

  function getConflictResolutionSpecContext(): ProjectOperationConflictResolutionSpecContext {
    return {
      service,
      projectConflict,
      mockProjectState,
      mockSyncCoordinator,
      mockUserSession,
      mockAuth,
      mockConflictStorage,
      mockProjectConflictDirectSync,
      mockActionQueue,
      mockRetryQueue,
      mockChangeTracker,
      mockToast,
    };
  }

  function getDeleteSpecContext(): ProjectOperationDeleteSpecContext {
    return {
      service,
      mockProjectState,
      mockSyncCoordinator,
      mockUserSession,
      mockActionQueue,
      mockOptimisticState,
      mockToast,
      mockSentryLazyLoader,
    };
  }

  function getSessionRuntimeResetSpecContext(): ProjectOperationSessionRuntimeResetSpecContext {
    return {
      service,
      mockProjectState,
      mockSyncCoordinator,
      mockUserSession,
      mockActionQueue,
      mockOptimisticState,
      mockToast,
      mockSentryLazyLoader,
    };
  }

  function setProjectStateData(
    shellProjects: Project[],
    currentProjects: Project[] | Project[][] = shellProjects,
    options: { legacyProjects?: Project[] } = {},
  ): void {
    configureProjectStateData(mockProjectState, shellProjects, currentProjects, options);
  }

  it('resolveConflict backgroundPersist 在仅 queued 时不能把冲突标记为完成', async () => {
    mockConflictStorage.getConflict.mockResolvedValueOnce({
      projectId: 'proj-bg',
      localProject: createProject({ id: 'proj-bg', name: 'Local Conflict' }),
      remoteProject: createProject({ id: 'proj-bg', name: 'Remote Conflict', version: 3 }),
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 1,
      remoteVersion: 3,
    });
    mockProjectState.getProject.mockReturnValue(createProject({ id: 'proj-bg', name: 'Local Conflict' }));
    mockSyncCoordinator.resolveConflict.mockResolvedValueOnce({
      ok: true,
      value: createProject({ id: 'proj-bg', name: 'Resolved Conflict', version: 4 }),
    });
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectConflictDirectSync.executeDurably.mockResolvedValueOnce({ status: 'queued' });

    const resolved = await service.resolveConflict('proj-bg', 'local', { backgroundPersist: true });

    expect(resolved).toBe(false);
    expect(mockProjectConflictDirectSync.executeDurably).toHaveBeenCalledWith(
      expect.objectContaining({ background: true, ownerUserId: 'user-1' }), expect.any(Function),
    );
    expect(mockConflictStorage.deleteConflict).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
  });

  it('reports an existing competing decision without suggesting storage cleanup', async () => {
    mockConflictStorage.getConflict.mockResolvedValueOnce({
      projectId: 'proj-contended',
      localProject: createProject({ id: 'proj-contended', name: 'Local Conflict' }),
      remoteProject: createProject({ id: 'proj-contended', name: 'Remote Conflict', version: 3 }),
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 1,
      remoteVersion: 3,
    });
    mockProjectState.getProject.mockReturnValue(createProject({ id: 'proj-contended', name: 'Local Conflict' }));
    mockSyncCoordinator.resolveConflict.mockResolvedValueOnce({
      ok: true,
      value: createProject({ id: 'proj-contended', name: 'Resolved Conflict', version: 4 }),
    });
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectConflictDirectSync.executeDurably.mockResolvedValueOnce({ status: 'contended' });

    const resolved = await service.resolveConflict('proj-contended', 'local', { backgroundPersist: true });

    expect(resolved).toBe(false);
    expect(mockToast.warning).toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(mockProjectConflictDirectSync.executeDurably).toHaveBeenCalledWith(
      expect.objectContaining({ background: true, ownerUserId: 'user-1' }), expect.any(Function),
    );
    expect(mockConflictStorage.deleteConflict).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
  });

  it('resolveConflict 只有远端 settlement complete 后才清除匹配的冲突证据', async () => {
    const conflictRecord = {
      projectId: 'proj-complete',
      ownerUserId: 'user-1',
      localProject: createProject({ id: 'proj-complete', name: 'Local Conflict' }),
      remoteProject: createProject({ id: 'proj-complete', name: 'Remote Conflict', version: 3 }),
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 1,
      remoteVersion: 3,
    };
    mockConflictStorage.getConflict.mockResolvedValue(conflictRecord);
    mockSyncCoordinator.conflictData.mockReturnValue({
      projectId: conflictRecord.projectId,
      local: conflictRecord.localProject,
      remote: conflictRecord.remoteProject,
      conflictedAt: conflictRecord.conflictedAt,
    });
    mockProjectState.getProject.mockReturnValue(conflictRecord.localProject);
    mockSyncCoordinator.resolveConflict.mockResolvedValueOnce({
      ok: true,
      value: createProject({ id: 'proj-complete', name: 'Resolved Conflict', version: 4 }),
    });
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectConflictDirectSync.executeDurably.mockImplementationOnce(async () => {
      mockConflictStorage.getConflict.mockResolvedValue(null);
      return { status: 'complete' as const };
    });

    const resolved = await service.resolveConflict('proj-complete', 'local');

    expect(resolved).toBe(true);
    expect(mockSyncCoordinator.clearActiveConflict).toHaveBeenCalledOnce();
    expect(mockConflictStorage.deleteConflict).not.toHaveBeenCalled();
  });

  it('resolveConflict 在 backgroundPersist 模式下应先写入 durable 恢复点再关闭冲突', async () => {
    mockConflictStorage.getConflict.mockResolvedValueOnce({
      projectId: 'proj-bg-queue-fail',
      localProject: createProject({ id: 'proj-bg-queue-fail', name: 'Local Conflict' }),
      remoteProject: createProject({ id: 'proj-bg-queue-fail', name: 'Remote Conflict', version: 3 }),
      conflictedAt: '2026-03-30T00:00:00.000Z',
      localVersion: 1,
      remoteVersion: 3,
    });
    mockProjectState.getProject.mockReturnValue(createProject({ id: 'proj-bg-queue-fail', name: 'Local Conflict' }));
    mockSyncCoordinator.resolveConflict.mockResolvedValueOnce({
      ok: true,
      value: createProject({ id: 'proj-bg-queue-fail', name: 'Resolved Conflict', version: 4 }),
    });
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectConflictDirectSync.executeDurably.mockResolvedValueOnce({ status: 'storage-failed' });

    const resolved = await service.resolveConflict('proj-bg-queue-fail', 'local', { backgroundPersist: true });

    expect(resolved).toBe(false);
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockConflictStorage.deleteConflict).not.toHaveBeenCalledWith('proj-bg-queue-fail', 'user-1');
    expect(mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      '本地保存失败',
      '冲突解决结果未能写入离线同步队列，请释放浏览器存储空间后重试',
    );
  });

  it('本地模式创建项目失败时不应写入云端 ActionQueue', async () => {
    await service.addProject(createProject({ id: 'proj-local-only' }));

    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
    expect(mockActionQueue.enqueue).not.toHaveBeenCalled();
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalled();
    expect(mockSyncCoordinator.markLocalChanges).toHaveBeenCalledWith('structure');
    expect(mockSyncCoordinator.schedulePersist).toHaveBeenCalled();
  });

  it('UserSession owner 与 Auth owner 不一致时拒绝开始持久化项目操作', async () => {
    mockUserSession.currentUserId.mockReturnValue('session-owner-a');
    mockAuth.currentUserId.mockReturnValue('authenticated-owner-b');

    await expect(service.addProject(createProject({ id: 'proj-owner-mismatch' })))
      .rejects.toThrow('project operation owner does not match the authenticated owner');

    expect(mockSyncCoordinator.core.saveOfflineSnapshotAndWait).not.toHaveBeenCalled();
    expect(mockActionQueue.enqueueDurably).not.toHaveBeenCalled();
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
  });

  it('本地模式创建项目应先等待离线快照持久化再暴露 UI 新项目', async () => {
    const snapshotWrite = createDeferred<void>();
    mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockReturnValueOnce(snapshotWrite.promise);

    const resultPromise = service.addProject(createProject({ id: 'proj-local-durable-create' }));

    expect(mockSyncCoordinator.core.saveOfflineSnapshotAndWait).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'proj-local-durable-create',
        syncSource: 'local-only',
        pendingSync: false,
      }),
    ], 'local-user');
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockProjectState.setActiveProjectId).not.toHaveBeenCalled();
    expect(mockOptimisticState.commitSnapshot).not.toHaveBeenCalled();

    snapshotWrite.resolve();
    await expect(resultPromise).resolves.toEqual({ success: true });

    expect(mockProjectState.updateProjects).toHaveBeenCalledOnce();
    const updater = getLastProjectUpdater(mockProjectState.updateProjects);
    expect(updater([])).toEqual([
      expect.objectContaining({ id: 'proj-local-durable-create' }),
    ]);
    expect(mockProjectState.setActiveProjectId).toHaveBeenCalledWith('proj-local-durable-create');
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
  });

  it('恢复准备会等待项目快照与项目状态提交作为一个操作完成', async () => {
    const ownerUserId = `project-operation-restore-${Date.now()}`;
    const snapshotWrite = createDeferred<void>();
    const quiescenceService = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    let prepareResolved = false;
    let releaseRestore: Awaited<ReturnType<typeof quiescenceService.prepare>> | null = null;
    let operationPromise: Promise<{ success: boolean; error?: string }> | null = null;
    let preparePromise: ReturnType<typeof quiescenceService.prepare> | null = null;

    mockUserSession.currentUserId.mockReturnValue(ownerUserId);
    mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockImplementationOnce(
      () => snapshotWrite.promise,
    );

    try {
      operationPromise = service.addProject(createProject({ id: 'proj-restore-writer' }));
      await vi.waitFor(() => {
        expect(mockSyncCoordinator.core.saveOfflineSnapshotAndWait).toHaveBeenCalledOnce();
      });

      preparePromise = quiescenceService.prepare(ownerUserId).then(handle => {
        prepareResolved = true;
        return handle;
      });
      const sentinelKey = getLocalBackupUiRestoreQuiescenceSentinelStorageKey(ownerUserId);
      await vi.waitFor(() => expect(localStorage.getItem(sentinelKey)).not.toBeNull());
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(prepareResolved).toBe(false);
      expect(mockProjectState.updateProjects).not.toHaveBeenCalled();

      snapshotWrite.resolve();
      await expect(operationPromise).resolves.toEqual({ success: true });
      expect(mockProjectState.updateProjects).toHaveBeenCalledOnce();
      releaseRestore = await preparePromise;
      expect(prepareResolved).toBe(true);
    } finally {
      snapshotWrite.resolve();
      await operationPromise?.catch(() => undefined);
      if (preparePromise && !releaseRestore) {
        releaseRestore = await preparePromise.catch(() => null);
      }
      await releaseRestore?.abortBeforeMutation();
    }
  }, 10000);

  it('本地模式创建项目离线快照持久化失败时不应提交 UI 或成功结果', async () => {
    mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockRejectedValueOnce(new Error('idb unavailable'));

    const result = await service.addProject(createProject({ id: 'proj-local-create-failed' }));

    expect(result).toEqual({ success: false, error: '离线快照未能写入' });
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockProjectState.setActiveProjectId).not.toHaveBeenCalled();
    expect(mockOptimisticState.rollbackSnapshot).toHaveBeenCalledWith('snap-1', false);
    expect(mockOptimisticState.commitSnapshot).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      '本地保存失败',
      '离线快照未能写入，请释放浏览器存储空间后重试',
    );
    expect(mockSentryLazyLoader.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        level: 'error',
        tags: {
          eventType: 'local_persistence_failure',
          operation: 'project-operation.create',
          stage: 'offline-snapshot',
          reason: 'generic-error',
          entityType: 'project',
        },
        fingerprint: [
          'Local durable mutation failed',
          'local_persistence_failure',
          'project-operation.create',
          'offline-snapshot',
          'generic-error',
          'project',
        ],
      }),
    );
  });

  it('hint-only 启动占位下创建项目应被只读门控阻止', async () => {
    mockUserSession.isHintOnlyStartupPlaceholderVisible.mockReturnValue(true);

    const result = await service.addProject(createProject({ id: 'proj-hint-only' }));

    expect(result).toEqual({ success: false, error: '会话确认中，owner 确认完成前暂时只读' });
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockOptimisticState.createSnapshot).not.toHaveBeenCalled();
    expect(mockToast.info).toHaveBeenCalledWith('会话确认中', '创建项目暂不可用，owner 确认完成前保持只读');
  });

  it('export-only 旧入口下应阻止本地项目写入', async () => {
    mockWriteGuard.isExportOnly.mockReturnValue(true);

    const result = await service.addProject(createProject({ id: 'proj-export-only' }));
    await service.updateProjectMetadata('proj-export-only', { description: 'blocked' });

    expect(result).toEqual({ success: false, error: '导出模式下禁止本地写入' });
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockOptimisticState.createSnapshot).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.markLocalChanges).not.toHaveBeenCalled();
    expect(mockToast.info).toHaveBeenCalledWith(
      '导出模式',
      '创建项目暂不可用，旧入口仅允许导出，请前往 https://nanoflow.pages.dev 继续编辑'
    );
    expect(mockToast.info).toHaveBeenCalledWith(
      '导出模式',
      '保存项目设置暂不可用，旧入口仅允许导出，请前往 https://nanoflow.pages.dev 继续编辑'
    );
  });

  it('认证用户创建项目时应先持久化 create 队列且不直接等待云端保存', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');

    await service.addProject(createProject({ id: 'proj-cloud-offline' }));

    const updater = getProjectUpdater(mockProjectState.updateProjects, 0);
    const updatedProjects = updater([]);
    expect(updatedProjects[0]).toEqual(expect.objectContaining({
      id: 'proj-cloud-offline',
      syncSource: 'synced',
      pendingSync: true,
    }));
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledWith(expect.objectContaining({
      type: 'create',
      entityType: 'project',
      entityId: 'proj-cloud-offline',
      payload: expect.objectContaining({
        sourceUserId: 'user-1',
        project: expect.objectContaining({
          syncSource: 'synced',
          pendingSync: true,
        }),
      }),
    }));
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
    expect(mockActionQueue.enqueue).not.toHaveBeenCalled();
  });

  it('认证用户创建项目入队后应保持 pendingSync 等待后台同步确认', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');

    const result = await service.addProject(createProject({ id: 'proj-cloud-success' }));

    expect(result).toEqual({ success: true });
    const updater = getProjectUpdater(mockProjectState.updateProjects, 0);
    expect(updater([])).toEqual([
      expect.objectContaining({
        id: 'proj-cloud-success',
        pendingSync: true,
        syncSource: 'synced',
      }),
    ]);
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledOnce();
    expect(mockSyncCoordinator.markLocalChanges).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.schedulePersist).not.toHaveBeenCalled();
  });

  it('认证用户创建项目本地持久成功后应立即保存离线快照', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');

    const result = await service.addProject(createProject({ id: 'proj-create-snapshot' }));

    expect(result).toEqual({ success: true });
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledOnce();
    expect(mockProjectState.updateProjects).toHaveBeenCalledOnce();
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
    expect(mockSyncCoordinator.core.saveOfflineSnapshot).toHaveBeenCalledWith(
      mockProjectState.projects(),
      expect.any(String),
    );
  });

  it('认证用户创建项目时应先持久化队列再暴露本地 UI 新项目', async () => {
    const queueWrite = createDeferred<string>();
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockActionQueue.enqueueDurably.mockReturnValueOnce(queueWrite.promise);

    const resultPromise = service.addProject(createProject({ id: 'proj-create-order' }));

    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledOnce();
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockProjectState.setActiveProjectId).not.toHaveBeenCalled();

    queueWrite.resolve('queued-action-id');
    await expect(resultPromise).resolves.toEqual({ success: true });

    expect(mockProjectState.updateProjects).toHaveBeenCalledOnce();
    const updater = getLastProjectUpdater(mockProjectState.updateProjects);
    expect(updater([])).toEqual([
      expect.objectContaining({
        id: 'proj-create-order',
        pendingSync: true,
        syncSource: 'synced',
      }),
    ]);
    expect(mockProjectState.setActiveProjectId).toHaveBeenCalledWith('proj-create-order');
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
  });

  it('认证用户创建项目应等待离线快照持久化后再暴露本地 UI 新项目', async () => {
    const queueWrite = createDeferred<string>();
    const snapshotWrite = createDeferred<void>();
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockActionQueue.enqueueDurably.mockReturnValueOnce(queueWrite.promise);
    mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockReturnValueOnce(snapshotWrite.promise);

    const resultPromise = service.addProject(createProject({ id: 'proj-cloud-snapshot-order' }));

    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledOnce();
    expect(mockSyncCoordinator.core.saveOfflineSnapshotAndWait).not.toHaveBeenCalled();
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();

    queueWrite.resolve('queued-action-id');
    await Promise.resolve();

    expect(mockSyncCoordinator.core.saveOfflineSnapshotAndWait).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'proj-cloud-snapshot-order',
        pendingSync: true,
        syncSource: 'synced',
      }),
    ], 'user-1');
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockProjectState.setActiveProjectId).not.toHaveBeenCalled();
    expect(mockOptimisticState.commitSnapshot).not.toHaveBeenCalled();

    snapshotWrite.resolve();
    await expect(resultPromise).resolves.toEqual({ success: true });

    expect(mockProjectState.updateProjects).toHaveBeenCalledOnce();
    expect(mockProjectState.setActiveProjectId).toHaveBeenCalledWith('proj-cloud-snapshot-order');
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
  });

  it('认证用户创建项目持久队列写入失败时应回滚本地状态', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockActionQueue.enqueueDurably.mockResolvedValueOnce('');

    const result = await service.addProject(createProject({ id: 'proj-create-persist-failed' }));

    expect(result).toEqual({ success: false, error: '离线同步队列未能写入' });
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledWith(expect.objectContaining({
      type: 'create',
      entityType: 'project',
      entityId: 'proj-create-persist-failed',
    }));
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
    expect(mockOptimisticState.rollbackSnapshot).toHaveBeenCalledWith('snap-1', false);
    expect(mockOptimisticState.commitSnapshot).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.markLocalChanges).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.schedulePersist).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      '本地保存失败',
      '离线同步队列未能写入，请释放浏览器存储空间后重试',
    );
    expect(mockSentryLazyLoader.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        tags: {
          eventType: 'local_persistence_failure',
          stage: 'queue-enqueue',
          reason: 'enqueue-returned-empty',
          entityType: 'project',
          operation: 'project-operation.create',
        },
      }),
    );
  });

  it('认证用户重命名项目时应持久化 update 队列', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectState.projects.mockReturnValue([
      createProject({ id: 'proj-rename', name: 'Old Name', syncSource: 'synced' }),
    ]);

    const result = await service.renameProject('proj-rename', '  New Name  ');

    expect(result).toBe(true);
    const updater = getLastProjectUpdater(mockProjectState.updateProjects);
    expect(updater([createProject({ id: 'proj-rename', name: 'Old Name', syncSource: 'synced' })])).toEqual([
      expect.objectContaining({
        id: 'proj-rename',
        name: 'New Name',
        pendingSync: true,
        syncSource: 'synced',
      }),
    ]);
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledWith(expect.objectContaining({
      type: 'update',
      entityType: 'project',
      entityId: 'proj-rename',
      payload: expect.objectContaining({
        sourceUserId: 'user-1',
        project: expect.objectContaining({
          id: 'proj-rename',
          name: 'New Name',
          pendingSync: true,
          syncSource: 'synced',
        }),
      }),
    }));
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
  });

  it('认证用户重命名项目时应先持久化队列再暴露本地 UI 变更', async () => {
    const queueWrite = createDeferred<string>();
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectState.projects.mockReturnValue([
      createProject({ id: 'proj-rename-order', name: 'Old Name', syncSource: 'synced' }),
    ]);
    mockActionQueue.enqueueDurably.mockReturnValueOnce(queueWrite.promise);

    const resultPromise = service.renameProject('proj-rename-order', 'New Name');

    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledOnce();
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();

    const edited = createProject({
      id: 'proj-rename-order', name: 'Old Name', syncSource: 'synced',
      description: 'Edited while the queue write was pending',
      viewState: { scale: 1.2, positionX: 36, positionY: 87 },
    });
    mockProjectState.projects.mockReturnValue([edited]);
    queueWrite.resolve('queued-action-id');
    await expect(resultPromise).resolves.toBe(true);

    expect(mockProjectState.updateProjects).toHaveBeenCalledOnce();
    expect(mockSyncCoordinator.core.saveOfflineSnapshotAndWait).toHaveBeenCalledWith([
      { ...edited, name: 'New Name', pendingSync: true },
    ], 'user-1');
    const updater = getLastProjectUpdater(mockProjectState.updateProjects);
    expect(updater([edited])).toEqual([
      expect.objectContaining({
        id: 'proj-rename-order',
        name: 'New Name',
        pendingSync: true,
        syncSource: 'synced',
        description: edited.description,
        viewState: edited.viewState,
      }),
    ]);
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
  });

  it('认证用户项目更新持久队列写入失败时应回滚本地状态', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectState.projects.mockReturnValue([
      createProject({ id: 'proj-rename-failed', name: 'Old Name', syncSource: 'synced' }),
    ]);
    mockActionQueue.enqueueDurably.mockResolvedValueOnce('');

    const result = await service.renameProject('proj-rename-failed', 'New Name');

    expect(result).toBe(false);
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledWith(expect.objectContaining({
      type: 'update',
      entityType: 'project',
      entityId: 'proj-rename-failed',
    }));
    expect(mockOptimisticState.rollbackSnapshot).toHaveBeenCalledWith('snap-1', false);
    expect(mockOptimisticState.commitSnapshot).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      '本地保存失败',
      '离线项目更新队列未能写入，请释放浏览器存储空间后重试',
    );
    expect(mockSentryLazyLoader.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        level: 'error',
        tags: {
          eventType: 'local_persistence_failure',
          operation: 'project-operation.update',
          stage: 'queue-enqueue',
          reason: 'enqueue-returned-empty',
          entityType: 'project',
        },
        fingerprint: [
          'Local durable mutation failed',
          'local_persistence_failure',
          'project-operation.update',
          'queue-enqueue',
          'enqueue-returned-empty',
          'project',
        ],
      }),
    );
    expect(mockSentryLazyLoader.captureMessage.mock.calls[0]?.[1]).not.toHaveProperty('extra');
  });

  it('认证用户重命名项目离线快照失败时应撤销已持久化队列且不暴露 UI 变更', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectState.projects.mockReturnValue([
      createProject({ id: 'proj-rename-snapshot-failed', name: 'Old Name', syncSource: 'synced' }),
    ]);
    mockActionQueue.enqueueDurably.mockResolvedValueOnce('queued-rename-action');
    mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockRejectedValueOnce(new Error('idb full'));

    const result = await service.renameProject('proj-rename-snapshot-failed', 'New Name');

    expect(result).toBe(false);
    expect(mockActionQueue.discardActions).toHaveBeenCalledWith(expect.any(Function));
    const discardPredicate = mockActionQueue.discardActions.mock.calls[0][0] as (action: { id: string; operationId: string }) => boolean;
    expect(discardPredicate({ id: 'queued-rename-action', operationId: 'other-op' })).toBe(true);
    expect(discardPredicate({ id: 'other-action', operationId: 'queued-rename-action' })).toBe(true);
    expect(discardPredicate({ id: 'other-action', operationId: 'other-op' })).toBe(false);
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockOptimisticState.rollbackSnapshot).toHaveBeenCalledWith('snap-1', false);
    expect(mockOptimisticState.commitSnapshot).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      '本地保存失败',
      '离线快照未能写入，请释放浏览器存储空间后重试',
    );
    expect(mockSentryLazyLoader.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        level: 'error',
        tags: {
          eventType: 'local_persistence_failure',
          operation: 'project-operation.update',
          stage: 'offline-snapshot',
          reason: 'generic-error',
          entityType: 'project',
        },
        fingerprint: [
          'Local durable mutation failed',
          'local_persistence_failure',
          'project-operation.update',
          'offline-snapshot',
          'generic-error',
          'project',
        ],
      }),
    );
  });

  it('本地模式重命名项目应先等待离线快照持久化再暴露 UI 变更', async () => {
    const snapshotWrite = createDeferred<void>();
    mockProjectState.projects.mockReturnValue([
      createProject({ id: 'proj-local-rename', name: 'Old Name', syncSource: 'local-only' }),
    ]);
    mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockReturnValueOnce(snapshotWrite.promise);

    const resultPromise = service.renameProject('proj-local-rename', 'New Name');

    expect(mockSyncCoordinator.core.saveOfflineSnapshotAndWait).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'proj-local-rename',
        name: 'New Name',
        syncSource: 'local-only',
        pendingSync: false,
      }),
    ], 'local-user');
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockOptimisticState.commitSnapshot).not.toHaveBeenCalled();

    snapshotWrite.resolve();
    await expect(resultPromise).resolves.toBe(true);

    expect(mockProjectState.updateProjects).toHaveBeenCalledOnce();
    const updater = getLastProjectUpdater(mockProjectState.updateProjects);
    expect(updater([
      createProject({ id: 'proj-local-rename', name: 'Old Name', syncSource: 'local-only' }),
    ])).toEqual([
      expect.objectContaining({ id: 'proj-local-rename', name: 'New Name' }),
    ]);
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
  });

  it('认证用户保存项目元数据时应持久化 update 队列', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectState.projects.mockReturnValue([
      createProject({ id: 'proj-metadata', description: 'old', syncSource: 'synced' }),
    ]);

    const result = await service.updateProjectMetadata('proj-metadata', { description: 'new description' });

    expect(result).toEqual({ success: true });
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledWith(expect.objectContaining({
      type: 'update',
      entityType: 'project',
      entityId: 'proj-metadata',
      payload: expect.objectContaining({
        sourceUserId: 'user-1',
        project: expect.objectContaining({
          id: 'proj-metadata',
          description: 'new description',
          pendingSync: true,
          syncSource: 'synced',
        }),
      }),
    }));
    expect(mockSyncCoordinator.markLocalChanges).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.schedulePersist).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.core.saveOfflineSnapshot).toHaveBeenCalled();
  });

  it('认证用户更新流程图 URL 时应持久化 update 队列', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockProjectState.projects.mockReturnValue([
      createProject({ id: 'proj-flow-url', syncSource: 'synced' }),
    ]);

    const result = await service.updateProjectFlowchartUrl('proj-flow-url', 'https://flow.example/full.png', 'https://flow.example/thumb.png');

    expect(result).toEqual({ success: true });
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledWith(expect.objectContaining({
      type: 'update',
      entityType: 'project',
      entityId: 'proj-flow-url',
      payload: expect.objectContaining({
        project: expect.objectContaining({
          id: 'proj-flow-url',
          flowchartUrl: 'https://flow.example/full.png',
          flowchartThumbnailUrl: 'https://flow.example/thumb.png',
          pendingSync: true,
        }),
      }),
    }));
  });

  it('认证用户导入新项目时应持久化 create 队列且不直接等待云端保存', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    setProjectStateData([], []);

    const result = await service.upsertImportedProject(createProject({ id: 'proj-import-new', name: 'Imported New' }));

    expect(result).toEqual({ success: true });
    const updater = getLastProjectUpdater(mockProjectState.updateProjects);
    expect(updater([])).toEqual([
      expect.objectContaining({
        id: 'proj-import-new',
        name: 'Imported New',
        pendingSync: true,
        syncSource: 'synced',
      }),
    ]);
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledWith(expect.objectContaining({
      type: 'create',
      entityType: 'project',
      entityId: 'proj-import-new',
      payload: expect.objectContaining({
        sourceUserId: 'user-1',
        project: expect.objectContaining({
          id: 'proj-import-new',
          syncSource: 'synced',
          pendingSync: true,
        }),
      }),
    }));
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
    expect(mockActionQueue.enqueue).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.core.saveOfflineSnapshot).toHaveBeenCalled();
  });

  it('认证用户导入项目由耐久队列同步，不再触发通用自动保存', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    setProjectStateData([], []);

    const result = await service.upsertImportedProject(createProject({ id: 'proj-import-persist' }));

    expect(result).toEqual({ success: true });
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledOnce();
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
    expect(mockSyncCoordinator.markLocalChanges).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.schedulePersist).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.core.saveOfflineSnapshot).toHaveBeenCalled();
  });

  it('认证用户导入现有项目时应持久化 update 队列', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    const existingProject = createProject({ id: 'proj-import-existing', name: 'Existing' });
    setProjectStateData([existingProject], [existingProject], { legacyProjects: [existingProject] });

    const result = await service.upsertImportedProject(createProject({ id: 'proj-import-existing', name: 'Imported Existing' }));

    expect(result).toEqual({ success: true });
    const updater = getLastProjectUpdater(mockProjectState.updateProjects);
    expect(updater([createProject({ id: 'proj-import-existing', name: 'Existing' })])).toEqual([
      expect.objectContaining({
        id: 'proj-import-existing',
        name: 'Imported Existing',
        pendingSync: true,
        syncSource: 'synced',
      }),
    ]);
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledWith(expect.objectContaining({
      type: 'update',
      entityType: 'project',
      entityId: 'proj-import-existing',
      payload: expect.objectContaining({
        sourceUserId: 'user-1',
        project: expect.objectContaining({
          id: 'proj-import-existing',
          syncSource: 'synced',
          pendingSync: true,
        }),
      }),
    }));
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
  });

  it('认证用户导入项目时应先持久化队列再暴露本地 UI 变更', async () => {
    const queueWrite = createDeferred<string>();
    mockUserSession.currentUserId.mockReturnValue('user-1');
    mockActionQueue.enqueueDurably.mockReturnValueOnce(queueWrite.promise);

    const resultPromise = service.upsertImportedProject(createProject({
      id: 'proj-import-order',
      name: 'Imported Order',
    }));

    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledOnce();
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();

    queueWrite.resolve('queued-action-id');
    await expect(resultPromise).resolves.toEqual({ success: true });

    expect(mockProjectState.updateProjects).toHaveBeenCalledOnce();
    const updater = getLastProjectUpdater(mockProjectState.updateProjects);
    expect(updater([])).toEqual([
      expect.objectContaining({
        id: 'proj-import-order',
        name: 'Imported Order',
        pendingSync: true,
        syncSource: 'synced',
      }),
    ]);
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
  });

  it('认证用户导入项目持久队列写入失败时应回滚本地状态', async () => {
    mockUserSession.currentUserId.mockReturnValue('user-1');
    const existingProject = createProject({ id: 'proj-import-failed', name: 'Existing' });
    setProjectStateData([existingProject], [existingProject], { legacyProjects: [existingProject] });
    mockActionQueue.enqueueDurably.mockResolvedValueOnce('');

    const result = await service.upsertImportedProject(createProject({ id: 'proj-import-failed', name: 'Imported Failed' }));

    expect(result).toEqual({ success: false, error: '离线导入队列未能写入' });
    expect(mockActionQueue.enqueueDurably).toHaveBeenCalledWith(expect.objectContaining({
      type: 'update',
      entityType: 'project',
      entityId: 'proj-import-failed',
    }));
    expect(mockOptimisticState.rollbackSnapshot).toHaveBeenCalledWith('snap-1', false);
    expect(mockOptimisticState.commitSnapshot).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      '本地保存失败',
      '离线导入队列未能写入，请释放浏览器存储空间后重试',
    );
    expect(mockSentryLazyLoader.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        tags: {
          eventType: 'local_persistence_failure',
          stage: 'queue-enqueue',
          reason: 'enqueue-returned-empty',
          entityType: 'project',
          operation: 'project-operation.import',
        },
      }),
    );
    expect(mockSyncCoordinator.core.saveOfflineSnapshot).toHaveBeenCalled();
  });

  it('本地模式导入项目不写入云端 ActionQueue', async () => {
    const result = await service.upsertImportedProject(createProject({ id: 'proj-import-local' }));

    expect(result).toEqual({ success: true });
    expect(mockActionQueue.enqueueDurably).not.toHaveBeenCalled();
    expect(mockSyncCoordinator.core.saveProjectSmart).not.toHaveBeenCalled();
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
    expect(mockSyncCoordinator.core.saveOfflineSnapshot).toHaveBeenCalled();
  });

  it('本地模式导入项目应先等待离线快照持久化再暴露 UI 变更', async () => {
    const snapshotWrite = createDeferred<void>();
    mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockReturnValueOnce(snapshotWrite.promise);

    const resultPromise = service.upsertImportedProject(createProject({
      id: 'proj-import-local-durable',
      name: 'Imported Local',
    }));

    expect(mockSyncCoordinator.core.saveOfflineSnapshotAndWait).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'proj-import-local-durable',
        name: 'Imported Local',
        syncSource: 'local-only',
        pendingSync: false,
      }),
    ], 'local-user');
    expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(mockOptimisticState.commitSnapshot).not.toHaveBeenCalled();

    snapshotWrite.resolve();
    await expect(resultPromise).resolves.toEqual({ success: true });

    expect(mockProjectState.updateProjects).toHaveBeenCalledOnce();
    expect(mockOptimisticState.commitSnapshot).toHaveBeenCalledWith('snap-1');
  });

  registerProjectOperationCurrentDataSpecs(() => ({
    service,
    mockProjectState,
    mockSyncCoordinator,
    mockUserSession,
    mockActionQueue,
  }));

  describe('resolveConflict 复用已持久化 localHandoff（同 owner/project 不得重新盖章下发另一策略）', () => {
    const heldHandoff = (state: 'required' | 'reserved' | 'effects-applied' | 'complete') => ({
      kind: 'resolved-project-conflict' as const,
      state,
      ownerUserId: 'user-1',
      projectId: 'proj-held',
      actionId: 'action-held',
      operationId: 'operation-held',
      payloadDigest: 'digest-held',
      conflictFingerprint: 'fingerprint-held',
      ...(state === 'required' ? {} : {
        reservationId: createProjectConflictHandoffReservationId(
          'operation-held', 'digest-held', 'fingerprint-held',
        ),
      }),
    });

    function primeHeldConflict(
      state: 'required' | 'reserved' | 'effects-applied' | 'complete',
      options: { remoteAvailable?: boolean } = {},
    ) {
      mockUserSession.currentUserId.mockReturnValue('user-1');
      mockUserSession.getCurrentSessionGeneration.mockReturnValue(1);
      mockUserSession.isSessionContextCurrent.mockReturnValue(true);
      mockAuth.currentUserId.mockReturnValue('user-1');
      mockAuth.captureAuthIdentityFence.mockReturnValue('auth-fence-user-1');
      const localProject = createProject({ id: 'proj-held', name: 'Local Held', version: 4 });
      const remoteProject = createProject({ id: 'proj-held', name: 'Remote Held', version: 3 });
      mockConflictStorage.getConflict.mockResolvedValue({
        projectId: 'proj-held',
        ownerUserId: 'user-1',
        localProject,
        remoteProject: options.remoteAvailable === false ? undefined : remoteProject,
        remoteSnapshotFresh: options.remoteAvailable !== false,
        conflictedAt: '2026-07-29T00:00:00.000Z',
        localVersion: 4,
        remoteVersion: 3,
        reason: 'version_mismatch',
        localHandoff: heldHandoff(state),
      });
      mockActionQueue.getPendingActionsForProject.mockReturnValue([{
        id: 'action-held', operationId: 'operation-held', type: 'update',
        entityType: 'project', entityId: 'proj-held', payload: { project: localProject },
        localHandoff: heldHandoff(state),
      }]);
      mockProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectState.getProject.mockReturnValue(localProject);
      (mockActionQueue as unknown as { processQueue: ReturnType<typeof vi.fn> }).processQueue
        = vi.fn().mockResolvedValue({ processed: 0, failed: 0, movedToDeadLetter: 0, remaining: 0 });
      (mockActionQueue as unknown as { requestProjectConflictHandoffRecovery: ReturnType<typeof vi.fn> })
        .requestProjectConflictHandoffRecovery = vi.fn(() => true);
    }

    it('resume-only never creates a new choice when the stored handoff disappeared', async () => {
      primeHeldConflict('reserved');
      mockConflictStorage.getConflict.mockResolvedValue(null);
      await expect(service.resumeConflictResolution('proj-held')).resolves.toBe(false);
      expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
      expect(mockSyncCoordinator.loadSingleProjectFromCloud).not.toHaveBeenCalled();
      expect(mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
    });
    it('resume-only continues an existing decision without changing its original payload', async () => {
      primeHeldConflict('reserved');
      const before = await mockConflictStorage.getConflict();
      await expect(service.resumeConflictResolution('proj-held')).resolves.toBe(false);
      expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
      expect(mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
      expect(await mockConflictStorage.getConflict()).toEqual(before);
      expect(mockConflictStorage.saveConflict).not.toHaveBeenCalled();
    });

    it.each(['required', 'reserved', 'effects-applied'] as const)(
      'stored %s localHandoff 时不重新计算 resolve，也不写入另一份 durable payload',
      async state => {
        primeHeldConflict(state);

        const resolved = await service.resolveConflict('proj-held', 'merge');

        expect(resolved).toBe(false);
        expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
        expect(mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
        expect(mockProjectState.updateProjects).not.toHaveBeenCalled();
        expect(mockConflictStorage.deleteConflict).not.toHaveBeenCalled();
        expect(mockToast.info).toHaveBeenCalledWith(
          '已请求恢复原决策',
          expect.stringContaining('将继续已有冲突决策'),
        );
        expect((mockActionQueue as unknown as {
          requestProjectConflictHandoffRecovery: ReturnType<typeof vi.fn>;
        }).requestProjectConflictHandoffRecovery).toHaveBeenCalledOnce();
      },
    );

    it('stored handoff 必须在加载远端前短路，避免重存冲突导致 fingerprint 失效', async () => {
      primeHeldConflict('required');
      await service.resolveConflict('proj-held', 'merge');

      expect(mockSyncCoordinator.loadSingleProjectFromCloud).not.toHaveBeenCalled();
      expect(mockConflictStorage.saveConflict).not.toHaveBeenCalled();
    });

    it.each(['merge', 'local'] as const)(
      '远端不可用时 %s 仍只恢复既有 localHandoff，不加载远端也不重算',
      async choice => {
        primeHeldConflict('reserved', { remoteAvailable: false });

        const resolved = await service.resolveConflict('proj-held', choice);

        expect(resolved).toBe(false);
        expect(mockSyncCoordinator.loadSingleProjectFromCloud).not.toHaveBeenCalled();
        expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
        expect(mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
        expect(mockConflictStorage.saveConflict).not.toHaveBeenCalled();
        expect(mockActionQueue.requestProjectConflictHandoffRecovery).toHaveBeenCalledOnce();
        expect(mockToast.info).toHaveBeenCalledWith(
          '已请求恢复原决策',
          expect.stringContaining('将继续已有冲突决策'),
        );
      },
    );

    it('恢复入口未注册时 fail-closed 提示待恢复，不静默调用普通队列处理', async () => {
      primeHeldConflict('required');
      mockActionQueue.requestProjectConflictHandoffRecovery.mockReturnValue(false);
      const processQueue = vi.fn().mockResolvedValue({ processed: 0, failed: 0, movedToDeadLetter: 0, remaining: 0 });
      (mockActionQueue as unknown as { processQueue: ReturnType<typeof vi.fn> }).processQueue = processQueue;

      const resolved = await service.resolveConflict('proj-held', 'merge');

      expect(resolved).toBe(false);
      expect(processQueue).not.toHaveBeenCalled();
      expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
      expect(mockToast.warning).toHaveBeenCalledWith(
        '冲突决策待恢复',
        expect.stringContaining('无需清理存储'),
      );
    });

    it('结构损坏的 localHandoff fail-closed，不恢复也不重算', async () => {
      primeHeldConflict('reserved');
      mockConflictStorage.getConflict.mockResolvedValue({
        projectId: 'proj-held',
        ownerUserId: 'user-1',
        localProject: createProject({ id: 'proj-held', name: 'Local Held', version: 4 }),
        conflictedAt: '2026-07-29T00:00:00.000Z',
        localVersion: 4,
        reason: 'version_mismatch',
        localHandoff: { ...heldHandoff('reserved'), actionId: '' },
      });

      const resolved = await service.resolveConflict('proj-held', 'merge');

      expect(resolved).toBe(false);
      expect(mockActionQueue.requestProjectConflictHandoffRecovery).not.toHaveBeenCalled();
      expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
      expect(mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
      expect(mockToast.warning).toHaveBeenCalledWith('冲突状态不明', expect.any(String));
    });

    it('本地队列尚未加载时不提前承诺恢复，而是等待存储加载事件', async () => {
      primeHeldConflict('reserved');
      Object.assign(mockActionQueue, {
        getCurrentOwnerStorageLoadState: vi.fn(() => 'loading' as const),
        getPendingActionsForProject: vi.fn(() => []),
      });

      const resolved = await service.resolveConflict('proj-held', 'merge');

      expect(resolved).toBe(false);
      expect(mockActionQueue.requestProjectConflictHandoffRecovery).toHaveBeenCalledOnce();
      expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
      expect(mockToast.info).toHaveBeenCalledWith(
        '冲突决策待恢复',
        expect.stringContaining('加载后会自动恢复'),
      );
    });

    it('队列已加载但缺少 handoff 动作时如实告警，不声称正在恢复', async () => {
      primeHeldConflict('reserved');
      Object.assign(mockActionQueue, {
        getCurrentOwnerStorageLoadState: vi.fn(() => 'loaded' as const),
        getPendingActionsForProject: vi.fn(() => []),
      });

      const resolved = await service.resolveConflict('proj-held', 'merge');

      expect(resolved).toBe(false);
      expect(mockActionQueue.requestProjectConflictHandoffRecovery).not.toHaveBeenCalled();
      expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
      expect(mockToast.warning).toHaveBeenCalledWith(
        '冲突决策待恢复',
        expect.stringContaining('请勿清理存储'),
      );
    });

    it('complete handoff 的动作已移除时只清理残留冲突记录', async () => {
      primeHeldConflict('complete');
      Object.assign(mockActionQueue, {
        getCurrentOwnerStorageLoadState: vi.fn(() => 'loaded' as const),
        getPendingActionsForProject: vi.fn(() => []),
      });
      (mockConflictStorage as unknown as { deleteCompletedProjectConflictLocalHandoff: ReturnType<typeof vi.fn> })
        .deleteCompletedProjectConflictLocalHandoff = vi.fn().mockImplementation(async () => {
          mockConflictStorage.getConflict.mockResolvedValue(null);
          return { status: 'committed' };
        });

      const resolved = await service.resolveConflict('proj-held', 'merge');

      expect(resolved).toBe(true);
      expect(mockActionQueue.requestProjectConflictHandoffRecovery).not.toHaveBeenCalled();
      expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
      expect(mockToast.info).toHaveBeenCalledWith('冲突已收口', expect.any(String));
    });

    it('身份不明（不同 owner）的 localHandoff 仍 fail-closed，不触发新的 resolve', async () => {
      primeHeldConflict('required');
      mockConflictStorage.getConflict.mockResolvedValue({
        projectId: 'proj-held',
        ownerUserId: 'user-1',
        localProject: createProject({ id: 'proj-held', name: 'Local Held', version: 4 }),
        remoteProject: createProject({ id: 'proj-held', name: 'Remote Held', version: 3 }),
        conflictedAt: '2026-07-29T00:00:00.000Z',
        localVersion: 4,
        remoteVersion: 3,
        reason: 'version_mismatch',
        localHandoff: { ...heldHandoff('required'), ownerUserId: 'other-owner', projectId: 'other-project' },
      });

      const resolved = await service.resolveConflict('proj-held', 'merge');

      expect(resolved).toBe(false);
      expect(mockActionQueue.requestProjectConflictHandoffRecovery).not.toHaveBeenCalled();
      expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
      expect(mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
      expect(mockToast.warning).toHaveBeenCalledWith('冲突状态不明', expect.any(String));
    });

    it('remote 选择不会覆盖已持久化的本地决策，而是恢复原决策', async () => {
      primeHeldConflict('reserved');

      const resolved = await service.resolveConflict('proj-held', 'remote');

      expect(resolved).toBe(false);
      expect(mockSyncCoordinator.resolveConflict).not.toHaveBeenCalled();
      expect(mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
      expect(mockActionQueue.requestProjectConflictHandoffRecovery).toHaveBeenCalledOnce();
      expect(mockToast.info).toHaveBeenCalledWith(
        '已请求恢复原决策',
        expect.stringContaining('本次新选择未提交'),
      );
    });
  });

  registerProjectOperationConflictResolutionSpecs(getConflictResolutionSpecContext);
  registerProjectOperationConflictStaleRemoteSpecs(getConflictStaleRemoteSpecContext);
  registerProjectOperationDeleteSpecs(getDeleteSpecContext);
  registerProjectOperationSessionRuntimeResetSpecs(getSessionRuntimeResetSpecContext);
});
registerProjectOperationConflictRetryOwnerFenceSpecs(createProjectOperationServiceSpecContext);
