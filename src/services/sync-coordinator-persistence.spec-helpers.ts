import { beforeEach, describe, expect, it, vi, success } from './sync-coordinator.service.spec-context';
import type { Project, SyncCoordinatorService, SyncState, Task } from './sync-coordinator.service.spec-context';
import { registerSyncCoordinatorOwnerHandoffSpecs } from './sync-coordinator-owner-handoff.spec-helpers';
import {
  getLocalBackupUiRestoreQuiescenceSentinelStorageKey,
  LocalBackupUiRestoreWriterPausedError,
} from './local-backup-ui-restore-writer-quiescence-tracker';
import {
  LocalBackupUiRestoreWriterQuiescenceService,
} from './local-backup-ui-restore-writer-quiescence.service';
import type { SessionRuntimeResetRegistry } from './session-runtime-reset.service';

export interface SyncCoordinatorPersistenceSpecContext {
  service(): SyncCoordinatorService;
  mockSyncService(): any;
  mockTabSyncService(): any;
  mockProjectStateService(): any;
  mockChangeTrackerService(): any;
  mockActionQueueService(): any;
  mockAuthService(): any;
  mockToastService(): any;
  mockRetryQueueService(): any;
  mockConflictStorageService(): any;
  mockLoggerCategory(): any;
  sessionRuntimeReset(): SessionRuntimeResetRegistry;
  createTestProject(overrides?: Partial<Project>): Project;
  createTestTask(overrides?: Partial<Task>): Task;
  createMockSyncState(overrides?: Partial<SyncState>): SyncState;
}

export function registerSyncCoordinatorPersistenceSpecs(context: SyncCoordinatorPersistenceSpecContext): void {
  let service: SyncCoordinatorService;
  let mockSyncService: any;
  let mockTabSyncService: any;
  let mockProjectStateService: any;
  let mockChangeTrackerService: any;
  let mockActionQueueService: any;
  let mockAuthService: any;
  let mockToastService: any;
  let mockRetryQueueService: any;
  let mockConflictStorageService: any;
  let mockLoggerCategory: any;

  const createTestProject = context.createTestProject;
  const createTestTask = context.createTestTask;
  const createMockSyncState = context.createMockSyncState;
  const createTrackedTaskChange = (
    projectId: string,
    task: Task,
    fields: string[] = ['content'],
  ) => ({
    projectId,
    tasksToCreate: [],
    tasksToUpdate: [task],
    taskIdsToDelete: [],
    taskDeleteBaseUpdatedAtMap: {},
    connectionsToCreate: [],
    connectionsToUpdate: [],
    connectionsToDelete: [],
    hasChanges: true,
    totalChanges: 1,
    taskUpdateFieldsById: { [task.id]: fields },
  });

  beforeEach(() => {
    service = context.service();
    mockSyncService = context.mockSyncService();
    mockTabSyncService = context.mockTabSyncService();
    mockProjectStateService = context.mockProjectStateService();
    mockChangeTrackerService = context.mockChangeTrackerService();
    mockActionQueueService = context.mockActionQueueService();
    mockAuthService = context.mockAuthService();
    mockToastService = context.mockToastService();
    mockRetryQueueService = context.mockRetryQueueService();
    mockConflictStorageService = context.mockConflictStorageService();
    mockLoggerCategory = context.mockLoggerCategory();
  });

  registerSyncCoordinatorOwnerHandoffSpecs(context);

  // ==================== 持久化状态管理 ====================

describe('持久化状态管理', () => {
    it('恢复准备会等待已开始的项目云端持久化完成', async () => {
      vi.useRealTimers();
      const ownerUserId = `sync-persist-writer-${Date.now()}`;
      const project = createTestProject({ id: 'proj-persist-quiescence' });
      const quiescenceService = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
      let resolveSave: (value: { success: boolean; newVersion: number }) => void = () => undefined;
      let persistPromise: Promise<boolean> | null = null;
      let preparePromise: ReturnType<typeof quiescenceService.prepare> | null = null;
      let prepared = false;
      let quiescence: Awaited<ReturnType<typeof quiescenceService.prepare>> | null = null;
      let quiescenceReleased = false;

      mockAuthService.currentUserId.mockReturnValue(ownerUserId);
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockImplementationOnce(() => new Promise(resolve => {
        resolveSave = resolve as (value: { success: boolean; newVersion: number }) => void;
      }));

      try {
        service.markLocalChanges('content');
        persistPromise = service.flushPendingPersistToCloud('restore-quiescence', { force: true });
        await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));
        mockProjectStateService.updateProjects.mockImplementationOnce(() => {
          throw new LocalBackupUiRestoreWriterPausedError(ownerUserId);
        });

        preparePromise = quiescenceService.prepare(ownerUserId).then(handle => {
          prepared = true;
          return handle;
        });
        const sentinelKey = getLocalBackupUiRestoreQuiescenceSentinelStorageKey(ownerUserId);
        await vi.waitFor(() => expect(localStorage.getItem(sentinelKey)).not.toBeNull());
        await new Promise(resolve => setTimeout(resolve, 5));

        expect(prepared).toBe(false);

        resolveSave({ success: true, newVersion: 2 });
        await persistPromise;
        expect(service.hasPendingLocalChanges()).toBe(true);
        quiescence = await preparePromise;
        expect(prepared).toBe(true);

        await quiescence.abortBeforeMutation();
        quiescenceReleased = true;
        await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(2), {
          timeout: 5000,
          interval: 25,
        });
        await vi.waitFor(() => expect(service.hasPendingLocalChanges()).toBe(false), {
          timeout: 1000,
          interval: 10,
        });
      } finally {
        resolveSave({ success: true, newVersion: 2 });
        if (persistPromise) await persistPromise.catch(() => undefined);
        if (preparePromise && !quiescence) {
          quiescence = await preparePromise.catch(() => null);
        }
        if (!quiescenceReleased) await quiescence?.abortBeforeMutation();
        service.destroy();
      }
    }, 10000);

    it('恢复栅栏暂停云端持久化时保留 dirty 状态并在释放后重试', async () => {
      vi.useRealTimers();
      const ownerUserId = `sync-persist-paused-${Date.now()}`;
      const project = createTestProject({ id: 'proj-persist-paused' });
      const quiescenceService = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
      mockAuthService.currentUserId.mockReturnValue(ownerUserId);
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockClear();
      mockSyncService.saveOfflineSnapshot.mockClear();

      const quiescence = await quiescenceService.prepare(ownerUserId);
      try {
        service.markLocalChanges('content');
        const flushed = await service.flushPendingPersistToCloud('restore-paused', { force: true });

        expect(flushed).toBe(false);
        expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
        expect(mockSyncService.saveOfflineSnapshot).not.toHaveBeenCalled();
        expect(service.hasPendingLocalChanges()).toBe(true);

        await quiescence.abortBeforeMutation();
        await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1), {
          timeout: 5000,
          interval: 25,
        });
        await vi.waitFor(() => expect(service.hasPendingLocalChanges()).toBe(false), {
          timeout: 1000,
          interval: 10,
        });
      } finally {
        await quiescence.abortBeforeMutation().catch(() => undefined);
        service.destroy();
      }
    }, 10000);

    it('initialize 应注册 TabSync data-synced 回调', () => {
      expect(mockTabSyncService.setOnDataSyncedCallback).toHaveBeenCalledTimes(1);
      expect(mockTabSyncService.setOnDataSyncedCallback).toHaveBeenCalledWith(expect.any(Function));
    });

    it('markLocalChanges 应该设置 hasPendingLocalChanges 为 true', () => {
      expect(service.hasPendingLocalChanges()).toBe(false);

      service.markLocalChanges();

      expect(service.hasPendingLocalChanges()).toBe(true);
    });

    it('markLocalChanges 应将活动项目标记为 pendingSync 并提前保存本地快照', async () => {
      const project = createTestProject({ id: 'proj-mark-dirty', pendingSync: false });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveOfflineSnapshot.mockClear();

      service.markLocalChanges('content');

      const updatedProject = mockProjectStateService.projects().find((p: Project) => p.id === 'proj-mark-dirty');
      expect(updatedProject?.pendingSync).toBe(true);

      await vi.advanceTimersByTimeAsync(1000);
      expect(mockSyncService.saveOfflineSnapshot).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: 'proj-mark-dirty', pendingSync: true })
        ])
      );
    });

    it('markLocalChanges 应该更新 lastUpdateType', () => {
      service.markLocalChanges('content');
      expect(service.getLastUpdateType()).toBe('content');

      service.markLocalChanges('position');
      expect(service.getLastUpdateType()).toBe('position');

      service.markLocalChanges('structure');
      expect(service.getLastUpdateType()).toBe('structure');
    });

    it('getLastPersistAt 初始应该为 0', () => {
      expect(service.getLastPersistAt()).toBe(0);
    });

    it('schedulePersist 应该在延迟后触发持久化', async () => {
      const project = createTestProject({ id: 'proj-1' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);

      // 清除前面测试可能的影响
      mockSyncService.saveOfflineSnapshot.mockClear();

      service.markLocalChanges('content');
      service.schedulePersist();

      // 持久化尚未执行
      expect(mockSyncService.saveOfflineSnapshot).not.toHaveBeenCalled();

      // 前进 3000ms（SYNC_CONFIG.DEBOUNCE_DELAY = 3000）
      await vi.advanceTimersByTimeAsync(3000);

      // 等待异步持久化操作完成
      await vi.waitFor(() => {
        expect(mockSyncService.saveOfflineSnapshot).toHaveBeenCalled();
      }, { timeout: 200, interval: 10 });
    });

    it('无真实本地变更的定时持久化仅写本地快照，不刷新时间戳或入队云端', async () => {
      const originalUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
      const project = createTestProject({
        id: 'proj-clean-persist',
        pendingSync: true,
        updatedAt: originalUpdatedAt,
      });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveOfflineSnapshot.mockClear();
      mockSyncService.saveProjectSmart.mockClear();
      mockActionQueueService.enqueueForOwner.mockClear();
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(false);
      mockChangeTrackerService.getChangedProjectIds.mockReturnValue([]);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');

      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockSyncService.saveOfflineSnapshot).toHaveBeenCalledWith([
        expect.objectContaining({
          id: project.id,
          pendingSync: true,
          updatedAt: originalUpdatedAt,
        }),
      ]);
      expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
      expect(mockActionQueueService.enqueueForOwner).not.toHaveBeenCalled();
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id).updatedAt)
        .toBe(originalUpdatedAt);
    });

    it('真实项目元数据编辑仍会在防抖后推送云端并刷新版本时间戳', async () => {
      const originalUpdatedAt = '2026-01-01T00:00:00.000Z';
      const project = createTestProject({
        id: 'proj-metadata-edit',
        name: '旧名称',
        pendingSync: false,
        updatedAt: originalUpdatedAt,
      });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockClear();

      service.markLocalChanges('structure');
      mockProjectStateService.updateProjects((projects: Project[]) => projects.map(item => (
        item.id === project.id ? { ...item, name: '新名称' } : item
      )));
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(2999);

      expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      });
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledWith(
        expect.objectContaining({
          id: project.id,
          name: '新名称',
          updatedAt: expect.not.stringMatching(originalUpdatedAt),
        }),
        'user-123',
      );
    });

    it('ChangeTracker 有真实实体变更时即使未显式标记本地版本仍会持久化', async () => {
      const project = createTestProject({ id: 'proj-tracked-edit', pendingSync: true });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue({
        tasksToCreate: [],
        tasksToUpdate: [createTestTask({ id: 'task-tracked' })],
        taskIdsToDelete: [],
        taskDeleteBaseUpdatedAtMap: {},
        connectionsToCreate: [],
        connectionsToUpdate: [],
        connectionsToDelete: [],
        hasChanges: true,
        totalChanges: 1,
        taskUpdateFieldsById: { 'task-tracked': ['content'] },
      } as any);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockSyncService.saveProjectSmart.mockClear();

      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      });
    });

    it('已耐久入队且无新版本时不重复入队，新编辑后仍会继续持久化', async () => {
      const project = createTestProject({ id: 'proj-no-duplicate-enqueue' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockClear();
      mockSyncService.saveProjectSmart.mockResolvedValueOnce({
        success: false,
        retryEnqueued: [`project:${project.id}`],
        failureReason: 'project save queued for durable replay',
      });

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockActionQueueService.getPendingActionsForProject.mockReturnValue([
        { id: 'existing-project-action', entityType: 'project', entityId: project.id },
      ]);

      await service.flushPendingPersistToCloud('loop-check', { force: true });
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(2));
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
    });

    it('本地快照写入失败时拒绝持久化且不清理待同步状态', async () => {
      const project = createTestProject({ id: 'proj-snapshot-failure' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockClear();
      mockSyncService.saveOfflineSnapshot.mockImplementationOnce(() => {
        throw new Error('IndexedDB snapshot write failed');
      });

      service.markLocalChanges('content');

      await expect(service.flushPendingPersistToCloud('snapshot-failure', { force: true }))
        .rejects.toThrow('IndexedDB snapshot write failed');
      expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
      expect(service.hasPendingLocalChanges()).toBe(true);
    });

    it('项目保存期间 owner 变化时不得写回或确认原 owner 的结果', async () => {
      const project = createTestProject({
        id: 'proj-owner-change',
        version: 4,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockTabSyncService.notifyDataSynced.mockClear();
      mockChangeTrackerService.clearProjectChanges.mockClear();

      let resolveSave!: (value: { success: boolean; newVersion: number }) => void;
      mockSyncService.saveProjectSmart.mockImplementationOnce(() => new Promise(resolve => {
        resolveSave = resolve;
      }));

      service.markLocalChanges('content');
      const flush = service.flushPendingPersistToCloud('owner-change', { force: true });
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockAuthService.currentUserId.mockReturnValue('user-456');
      resolveSave({ success: true, newVersion: 5 });
      await flush;

      const current = mockProjectStateService.projects().find((item: Project) => item.id === project.id);
      expect(current?.version).toBe(4);
      expect(mockTabSyncService.notifyDataSynced).not.toHaveBeenCalled();
      expect(mockChangeTrackerService.clearProjectChanges).not.toHaveBeenCalled();
      expect(service.hasPendingLocalChanges()).toBe(true);
    });

    it('ChangeTracker 读取失败时 fail-closed，不把异常伪造成待推送变更', async () => {
      const project = createTestProject({ id: 'proj-tracker-read-failure', pendingSync: true });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockClear();
      mockChangeTrackerService.getProjectChanges.mockImplementationOnce(() => {
        throw new Error('ChangeTracker unavailable');
      });

      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
      expect(mockSyncService.saveOfflineSnapshot).toHaveBeenCalled();
    });

    it('保存期间新增的未 mark ChangeTracker 事实不得被本次结果吞掉', async () => {
      const project = createTestProject({ id: 'proj-tracker-race' });
      const initialTask = createTestTask({ id: 'task-race', title: 'Initial' });
      const newerTask = createTestTask({ id: 'task-race', title: 'Newer' });
      const changeFor = (task: Task) => ({
        tasksToCreate: [],
        tasksToUpdate: [task],
        taskIdsToDelete: [],
        taskDeleteBaseUpdatedAtMap: {},
        connectionsToCreate: [],
        connectionsToUpdate: [],
        connectionsToDelete: [],
        hasChanges: true,
        totalChanges: 1,
        taskUpdateFieldsById: { [task.id]: ['title'] },
      });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(changeFor(initialTask) as any);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');

      let resolveSave!: (value: {
        success: boolean;
        retryEnqueued?: string[];
        failureReason?: string;
      }) => void;
      mockSyncService.saveProjectSmart.mockImplementationOnce(() => new Promise(resolve => {
        resolveSave = resolve;
      }));

      const firstFlush = service.flushPendingPersistToCloud('tracker-race-1', { force: true });
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockChangeTrackerService.getProjectChanges.mockReturnValue(changeFor(newerTask) as any);
      resolveSave({
        success: false,
        retryEnqueued: [`project:${project.id}`],
        failureReason: 'project save queued for durable replay',
      });
      await firstFlush;

      await service.flushPendingPersistToCloud('tracker-race-2', { force: true });
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(2);
    });

    it('FP1 保存期间到达未 mark 的 FP2 且 success:true 时不得清 tracker 并应排下一轮', async () => {
      const project = createTestProject({
        id: 'proj-fp1-fp2-success-race',
        pendingSync: true,
        updatedAt: '2026-12-17T18:00:00.000Z',
      });
      const fp1Task = createTestTask({ id: 'task-fp1-fp2', content: 'FP1 content' });
      const fp2Task = createTestTask({ id: 'task-fp1-fp2', content: 'FP2 content' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, fp1Task),
      );
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockTabSyncService.notifyDataSynced.mockClear();
      mockChangeTrackerService.clearProjectFieldLocks.mockClear();
      mockChangeTrackerService.clearProjectChanges.mockClear();

      let resolveSave!: (value: { success: boolean; newVersion: number }) => void;
      mockSyncService.saveProjectSmart
        .mockImplementationOnce(() => new Promise(resolve => {
          resolveSave = resolve;
        }))
        .mockResolvedValue({ success: true, newVersion: 3 });

      const firstFlush = service.flushPendingPersistToCloud('fp1-fp2-success', { force: true });
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, fp2Task),
      );
      resolveSave({ success: true, newVersion: 2 });
      await firstFlush;

      expect(mockChangeTrackerService.clearProjectFieldLocks).not.toHaveBeenCalled();
      expect(mockChangeTrackerService.clearProjectChanges).not.toHaveBeenCalled();
      expect(mockTabSyncService.notifyDataSynced).not.toHaveBeenCalled();
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id)?.pendingSync)
        .toBe(true);

      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => {
        expect(mockChangeTrackerService.clearProjectChanges).toHaveBeenCalledTimes(1);
      });
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id)?.pendingSync)
        .toBe(false);
    });

    it('success:true 但当前 ChangeTracker 证据读取失败时不得清理 dirty 状态', async () => {
      const project = createTestProject({
        id: 'proj-tracker-read-unknown-on-success',
        pendingSync: true,
      });
      const trackedTask = createTestTask({ id: 'task-unknown-success', content: 'FP1' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValueOnce(
        createTrackedTaskChange(project.id, trackedTask),
      );
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockTabSyncService.notifyDataSynced.mockClear();
      mockChangeTrackerService.clearProjectFieldLocks.mockClear();
      mockChangeTrackerService.clearProjectChanges.mockClear();

      let resolveSave!: (value: { success: boolean; newVersion: number }) => void;
      mockSyncService.saveProjectSmart.mockImplementationOnce(() => new Promise(resolve => {
        resolveSave = resolve;
      }));

      const firstFlush = service.flushPendingPersistToCloud('tracker-unknown-success', { force: true });
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockChangeTrackerService.getProjectChanges.mockImplementation(() => {
        throw new Error('ChangeTracker unavailable during settlement');
      });
      resolveSave({ success: true, newVersion: 2 });
      await firstFlush;

      expect(mockChangeTrackerService.clearProjectFieldLocks).not.toHaveBeenCalled();
      expect(mockChangeTrackerService.clearProjectChanges).not.toHaveBeenCalled();
      expect(mockTabSyncService.notifyDataSynced).not.toHaveBeenCalled();
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id)?.pendingSync)
        .toBe(true);

      await vi.advanceTimersByTimeAsync(3000);
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      expect(mockChangeTrackerService.clearProjectChanges).not.toHaveBeenCalled();
    });

    it('marked FP1 成功后 tracker 持续不可读时 30s 内不得重复创建 cloud command', async () => {
      const project = createTestProject({
        id: 'proj-marked-fp1-unknown-no-spin',
        pendingSync: false,
      });
      const trackedTask = createTestTask({ id: 'task-marked-fp1-unknown', content: 'FP1 marked' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, trackedTask),
      );
      mockChangeTrackerService.getCurrentChangeRevision.mockReturnValue(21);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockChangeTrackerService.clearProjectFieldLocks.mockClear();
      mockChangeTrackerService.clearProjectChanges.mockClear();
      mockSyncService.saveProjectSmart.mockReset();

      let resolveSave!: (value: { success: boolean; newVersion: number }) => void;
      mockSyncService.saveProjectSmart
        .mockImplementationOnce(() => new Promise(resolve => {
          resolveSave = resolve;
        }))
        .mockResolvedValue({ success: true, newVersion: 2 });

      service.markLocalChanges('content');
      const firstFlush = service.flushPendingPersistToCloud('marked-fp1-unknown', { force: true });
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockChangeTrackerService.getProjectChanges.mockImplementation(() => {
        throw new Error('ChangeTracker unavailable after success');
      });
      resolveSave({ success: true, newVersion: 2 });
      await firstFlush;

      expect(mockChangeTrackerService.clearProjectChanges).not.toHaveBeenCalled();
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id)?.pendingSync)
        .toBe(true);

      await vi.advanceTimersByTimeAsync(30000);
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      expect(service.hasPendingLocalChanges()).toBe(true);
    });

    it('marked FP1 成功后 tracker 恢复时无需新编辑即可自动本地结算', async () => {
      const project = createTestProject({
        id: 'proj-pending-settlement-auto-recover',
        pendingSync: false,
      });
      const trackedTask = createTestTask({ id: 'task-pending-settlement-recover', content: 'FP1 settled' });
      const trackedChanges = createTrackedTaskChange(project.id, trackedTask);
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(trackedChanges);
      mockChangeTrackerService.getCurrentChangeRevision.mockReturnValue(31);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockChangeTrackerService.clearProjectFieldLocks.mockClear();
      mockChangeTrackerService.clearProjectChanges.mockClear();
      mockSyncService.saveProjectSmart.mockReset();

      let resolveSave!: (value: { success: boolean; newVersion: number }) => void;
      mockSyncService.saveProjectSmart.mockImplementationOnce(() => new Promise(resolve => {
        resolveSave = resolve;
      }));

      service.markLocalChanges('content');
      const firstFlush = service.flushPendingPersistToCloud('pending-settlement-recover', { force: true });
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockChangeTrackerService.getProjectChanges.mockImplementation(() => {
        throw new Error('temporary tracker outage');
      });
      resolveSave({ success: true, newVersion: 2 });
      await firstFlush;

      await vi.advanceTimersByTimeAsync(3000);
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      expect(mockChangeTrackerService.clearProjectChanges).not.toHaveBeenCalled();

      mockChangeTrackerService.getProjectChanges.mockReturnValue(trackedChanges);
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => {
        expect(mockChangeTrackerService.clearProjectChanges).toHaveBeenCalledTimes(1);
      });

      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      expect(service.hasPendingLocalChanges()).toBe(false);
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id)?.pendingSync)
        .toBe(false);
    });

    it('成功管线消费 FP1 且另一项目 revision 前进时仍应正常结算', async () => {
      const project = createTestProject({
        id: 'proj-fp1-consumed-by-success',
        pendingSync: true,
      });
      const trackedTask = createTestTask({ id: 'task-fp1-consumed', content: 'FP1' });
      const emptyChanges = {
        tasksToCreate: [],
        tasksToUpdate: [],
        taskIdsToDelete: [],
        taskDeleteBaseUpdatedAtMap: {},
        connectionsToCreate: [],
        connectionsToUpdate: [],
        connectionsToDelete: [],
        hasChanges: false,
        totalChanges: 0,
        taskUpdateFieldsById: {},
      };
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, trackedTask),
      );
      mockChangeTrackerService.getCurrentChangeRevision.mockReturnValue(11);
      mockChangeTrackerService.exportPendingChanges.mockReturnValue([
        { projectId: project.id, revision: 11 },
      ]);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockTabSyncService.notifyDataSynced.mockClear();
      mockChangeTrackerService.clearProjectFieldLocks.mockClear();
      mockChangeTrackerService.clearProjectChanges.mockClear();

      let resolveSave!: (value: { success: boolean; newVersion: number }) => void;
      mockSyncService.saveProjectSmart.mockImplementationOnce(() => new Promise(resolve => {
        resolveSave = resolve;
      }));

      const firstFlush = service.flushPendingPersistToCloud('fp1-consumed-by-success', { force: true });
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockChangeTrackerService.getProjectChanges.mockReturnValue(emptyChanges);
      mockChangeTrackerService.getCurrentChangeRevision.mockReturnValue(12);
      mockChangeTrackerService.exportPendingChanges.mockReturnValue([
        { projectId: 'other-project-revision-jump', revision: 12 },
      ]);
      resolveSave({ success: true, newVersion: 2 });
      await firstFlush;

      expect(mockChangeTrackerService.clearProjectFieldLocks).toHaveBeenCalledTimes(1);
      expect(mockChangeTrackerService.clearProjectChanges).toHaveBeenCalledTimes(1);
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id)?.pendingSync)
        .toBe(false);

      await vi.advanceTimersByTimeAsync(3000);
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
    });

    it('另一项目 revision 前进但本项目 FP1 未变时应按项目级 revision 正常结算', async () => {
      const project = createTestProject({
        id: 'proj-other-revision-jump',
        pendingSync: true,
      });
      const trackedTask = createTestTask({ id: 'task-other-revision-jump', content: 'FP1 stable' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, trackedTask),
      );
      mockChangeTrackerService.getCurrentChangeRevision.mockReturnValue(11);
      mockChangeTrackerService.exportPendingChanges.mockReturnValue([
        { projectId: project.id, revision: 11 },
      ]);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockChangeTrackerService.clearProjectFieldLocks.mockClear();
      mockChangeTrackerService.clearProjectChanges.mockClear();

      let resolveSave!: (value: { success: boolean; newVersion: number }) => void;
      mockSyncService.saveProjectSmart.mockImplementationOnce(() => new Promise(resolve => {
        resolveSave = resolve;
      }));

      const firstFlush = service.flushPendingPersistToCloud('other-revision-jump', { force: true });
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockChangeTrackerService.getCurrentChangeRevision.mockReturnValue(12);
      mockChangeTrackerService.exportPendingChanges.mockReturnValue([
        { projectId: project.id, revision: 11 },
        { projectId: 'other-project-revision-jump', revision: 12 },
      ]);
      resolveSave({ success: true, newVersion: 2 });
      await firstFlush;

      expect(mockChangeTrackerService.clearProjectFieldLocks).toHaveBeenCalledTimes(1);
      expect(mockChangeTrackerService.clearProjectChanges).toHaveBeenCalledTimes(1);
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id)?.pendingSync)
        .toBe(false);

      await vi.advanceTimersByTimeAsync(3000);
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
    });

    it('当前 tracker 消费为 null 但缺少 revision 证明时不得误判为已结算', async () => {
      const project = createTestProject({
        id: 'proj-fp1-consumed-without-revision-proof',
        pendingSync: true,
      });
      const trackedTask = createTestTask({ id: 'task-fp1-no-revision', content: 'FP1' });
      const emptyChanges = {
        tasksToCreate: [],
        tasksToUpdate: [],
        taskIdsToDelete: [],
        taskDeleteBaseUpdatedAtMap: {},
        connectionsToCreate: [],
        connectionsToUpdate: [],
        connectionsToDelete: [],
        hasChanges: false,
        totalChanges: 0,
        taskUpdateFieldsById: {},
      };
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, trackedTask),
      );
      mockChangeTrackerService.getCurrentChangeRevision.mockReturnValue(11);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockChangeTrackerService.clearProjectFieldLocks.mockClear();
      mockChangeTrackerService.clearProjectChanges.mockClear();

      let resolveSave!: (value: { success: boolean; newVersion: number }) => void;
      mockSyncService.saveProjectSmart.mockImplementationOnce(() => new Promise(resolve => {
        resolveSave = resolve;
      }));

      const firstFlush = service.flushPendingPersistToCloud('fp1-no-revision-proof', { force: true });
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      mockChangeTrackerService.getProjectChanges.mockReturnValue(emptyChanges);
      mockChangeTrackerService.getCurrentChangeRevision.mockImplementation(() => {
        throw new Error('revision fence unavailable');
      });
      resolveSave({ success: true, newVersion: 2 });
      await firstFlush;

      expect(mockChangeTrackerService.clearProjectFieldLocks).not.toHaveBeenCalled();
      expect(mockChangeTrackerService.clearProjectChanges).not.toHaveBeenCalled();
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id)?.pendingSync)
        .toBe(true);
    });

    it('同一 owner 重新认证触发 runtime reset 后不沿用旧 ChangeTracker 指纹', async () => {
      const project = createTestProject({ id: 'proj-same-owner-reauth' });
      const trackedTask = createTestTask({ id: 'task-same-owner-reauth', title: 'Reauth task' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue({
        tasksToCreate: [],
        tasksToUpdate: [trackedTask],
        taskIdsToDelete: [],
        taskDeleteBaseUpdatedAtMap: {},
        connectionsToCreate: [],
        connectionsToUpdate: [],
        connectionsToDelete: [],
        hasChanges: true,
        totalChanges: 1,
        taskUpdateFieldsById: { [trackedTask.id]: ['content'] },
      } as any);
      mockSyncService.saveProjectSmart.mockClear();
      mockSyncService.saveProjectSmart.mockResolvedValueOnce({
        success: false,
        retryEnqueued: [`project:${project.id}`],
        failureReason: 'project save queued for durable replay',
      });

      await service.flushPendingPersistToCloud('reauth-before', { force: true });
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);

      expect(context.sessionRuntimeReset().resetAll('owner-change').ok).toBe(true);

      await service.flushPendingPersistToCloud('reauth-after', { force: true });
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['旧 writePlan 未覆盖新意图', true, false, false],
      ['旧 queued project payload 已陈旧', false, true, false],
      ['旧 writePlan 仅有残留 intent 而无 upsert id', true, false, true],
    ])('session reset 后旧 pending queue 不得掩盖新 tracker 意图（%s）', async (
      _name,
      payloadProjectCurrent,
      writePlanCoversNewIntent,
      residualIntentOnly,
    ) => {
      const projectId = `proj-pending-queue-new-intent-${String(payloadProjectCurrent)}`;
      const trackedTask = createTestTask({
        id: 'task-new-pending-queue-intent',
        title: 'New tracker intent',
        content: 'new content',
      });
      const project = createTestProject({
        id: projectId,
        pendingSync: true,
        tasks: [trackedTask],
      });
      const priorTask = { ...trackedTask, content: 'prior content' };
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, priorTask),
      );
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockSyncService.saveProjectSmart.mockClear();
      mockSyncService.saveProjectSmart
        .mockResolvedValueOnce({
          success: false,
          retryEnqueued: [`project:${project.id}`],
          failureReason: 'project save queued for durable replay',
        })
        .mockResolvedValueOnce({
          success: false,
          retryEnqueued: [`project:${project.id}`],
          failureReason: 'project save queued for durable replay',
        });

      await service.flushPendingPersistToCloud('before-session-reset', { force: true });
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      expect(context.sessionRuntimeReset().resetAll('owner-change').ok).toBe(true);

      const queuedProject = payloadProjectCurrent
        ? { ...project, updatedAt: '2026-12-17T18:00:00.000Z' }
        : { ...project, updatedAt: '2026-12-17T18:00:00.000Z', tasks: [priorTask] };
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([{
        id: 'old-pending-project-action',
        operationId: 'old-op',
        type: 'update',
        entityType: 'project',
        entityId: project.id,
        timestamp: 1,
        retryCount: 0,
        payload: {
          project: queuedProject,
          sourceUserId: 'user-123',
          writePlan: {
            taskUpsertIds: residualIntentOnly
              ? []
              : [writePlanCoversNewIntent ? trackedTask.id : 'task-old-intent'],
            taskDeleteIds: [],
            connectionUpsertIds: [],
            connectionDeleteIds: [],
            taskWriteIntents: {
              [residualIntentOnly || writePlanCoversNewIntent ? trackedTask.id : 'task-old-intent']:
                'task_text_update',
            },
          },
        },
      }]);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, trackedTask),
      );

      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(2);
      });
    });

    it('session reset 后旧 pending queue 精确覆盖当前 tracker payload 时不改时间戳也不重复入队', async () => {
      const task = createTestTask({
        id: 'task-exact-pending-coverage',
        title: 'Exact coverage',
        content: 'covered content',
      });
      const originalUpdatedAt = '2026-12-17T17:00:00.000Z';
      const project = createTestProject({
        id: 'proj-exact-pending-coverage',
        pendingSync: true,
        updatedAt: originalUpdatedAt,
        tasks: [task],
      });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, task, ['content']),
      );
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([{
        id: 'exact-pending-project-action',
        operationId: 'exact-pending-op',
        type: 'update',
        entityType: 'project',
        entityId: project.id,
        timestamp: 1,
        retryCount: 0,
        payload: {
          project: { ...project, updatedAt: '2026-12-17T17:01:00.000Z' },
          sourceUserId: 'user-123',
          writePlan: {
            taskUpsertIds: [task.id],
            taskDeleteIds: [],
            connectionUpsertIds: [],
            connectionDeleteIds: [],
            taskWriteIntents: { [task.id]: 'task_text_update' },
          },
        },
      }]);
      mockRetryQueueService.getProjectPendingWriteState.mockReturnValue('clear');
      mockSyncService.saveProjectSmart.mockClear();
      expect(context.sessionRuntimeReset().resetAll('owner-change').ok).toBe(true);

      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
      expect(mockProjectStateService.projects().find((item: Project) => item.id === project.id)?.updatedAt)
        .toBe(originalUpdatedAt);
    });

    it('task_soft_delete queue 覆盖不得把 deletedAt+content 混合字段视为已发送', async () => {
      const task = createTestTask({
        id: 'task-mixed-soft-delete',
        content: 'must not be dropped',
        deletedAt: '2026-12-17T18:30:00.000Z',
      });
      const project = createTestProject({
        id: 'proj-mixed-soft-delete-coverage',
        pendingSync: true,
        tasks: [task],
      });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue(
        createTrackedTaskChange(project.id, task, ['deletedAt', 'content']),
      );
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([{
        id: 'mixed-soft-delete-project-action',
        operationId: 'mixed-soft-delete-op',
        type: 'update',
        entityType: 'project',
        entityId: project.id,
        timestamp: 1,
        retryCount: 0,
        payload: {
          project: { ...project, updatedAt: '2026-12-17T18:31:00.000Z' },
          sourceUserId: 'user-123',
          writePlan: {
            taskUpsertIds: [task.id],
            taskDeleteIds: [],
            connectionUpsertIds: [],
            connectionDeleteIds: [],
            taskWriteIntents: { [task.id]: 'task_soft_delete' },
          },
        },
      }]);
      mockSyncService.saveProjectSmart.mockClear();
      expect(context.sessionRuntimeReset().resetAll('owner-change').ok).toBe(true);

      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));
    });

    it('task delete baseline 不同时旧 pending queue 不得证明覆盖', async () => {
      const taskId = 'task-delete-baseline-mismatch';
      const project = createTestProject({
        id: 'proj-delete-baseline-mismatch',
        pendingSync: true,
        tasks: [],
      });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(true);
      mockChangeTrackerService.getProjectChanges.mockReturnValue({
        projectId: project.id,
        tasksToCreate: [],
        tasksToUpdate: [],
        taskIdsToDelete: [taskId],
        taskDeleteBaseUpdatedAtMap: { [taskId]: '2026-12-17T18:40:00.000Z' },
        connectionsToCreate: [],
        connectionsToUpdate: [],
        connectionsToDelete: [],
        hasChanges: true,
        totalChanges: 1,
        taskUpdateFieldsById: {},
      });
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([{
        id: 'delete-baseline-project-action',
        operationId: 'delete-baseline-op',
        type: 'update',
        entityType: 'project',
        entityId: project.id,
        timestamp: 1,
        retryCount: 0,
        payload: {
          project: { ...project, updatedAt: '2026-12-17T18:41:00.000Z' },
          sourceUserId: 'user-123',
          taskIdsToDelete: [taskId],
          taskDeleteBaseUpdatedAtMap: { [taskId]: '2026-12-17T18:39:00.000Z' },
          writePlan: {
            taskUpsertIds: [],
            taskDeleteIds: [taskId],
            connectionUpsertIds: [],
            connectionDeleteIds: [],
            taskWriteIntents: {},
          },
        },
      }]);
      mockSyncService.saveProjectSmart.mockClear();
      expect(context.sessionRuntimeReset().resetAll('owner-change').ok).toBe(true);

      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));
    });

    it('partial task retryEnqueued 不能把整个项目标记为已处理', async () => {
      const project = createTestProject({ id: 'proj-partial-task-retry' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockClear();
      mockSyncService.saveProjectSmart.mockResolvedValueOnce({
        success: false,
        retryEnqueued: ['task:one'],
        failureReason: 'partial task enqueue only',
      });

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1));

      await service.flushPendingPersistToCloud('partial-retry', { force: true });
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(2);
    });

    it('内容版本未变化时应跳过持久化前的重复全量快照写入（dirty-flag）', async () => {
      // 写放大回归：一次编辑周期原本最多 3 次全量序列化 × 双存储写入
      // （1s 防抖快照、3s 持久化前快照、推送成功后快照）；
      // 持久化前快照在内容版本未变时只多一个 updatedAt 印章，应跳过
      const project = createTestProject({ id: 'proj-snapshot-dedupe' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveOfflineSnapshot.mockClear();
      mockSyncService.saveProjectSmart.mockClear();

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(1000);
      // 1s 防抖本地快照（主耐久通道，无条件保留）
      expect(mockSyncService.saveOfflineSnapshot).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2000);
      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalled();
      }, { timeout: 500, interval: 20 });

      await vi.waitFor(() => {
        // 持久化前快照被跳过：只有防抖快照 + 推送成功后的权威快照
        expect(mockSyncService.saveOfflineSnapshot).toHaveBeenCalledTimes(2);
      }, { timeout: 500, interval: 20 });
    });

    it('自动持久化应使用当前 store 快照而不是陈旧 activeProject，并清理过期重试项', async () => {
      const staleTask = createTestTask({
        id: 'task-stale',
        title: 'Stale Task',
        updatedAt: '2026-04-10T00:00:00.000Z',
      });
      const currentTask = createTestTask({
        id: 'task-current',
        title: 'Current Task',
        updatedAt: '2026-04-10T01:00:00.000Z',
      });
      const staleProject = createTestProject({
        id: 'proj-store-snapshot',
        tasks: [staleTask],
        connections: [
          {
            id: 'connection-stale',
            source: 'task-stale',
            target: 'task-gone',
            title: 'stale edge',
          },
        ],
      });
      const currentProject = {
        ...staleProject,
        tasks: [currentTask],
        connections: [],
      };

      mockProjectStateService.activeProject.set(staleProject);
      mockProjectStateService.projects.set([staleProject]);
      mockProjectStateService.getProjectsWithCurrentData.mockImplementation(() => [currentProject]);
      mockProjectStateService.setProjects.mockClear();
      mockSyncService.saveProjectSmart.mockClear();
      mockRetryQueueService.removeByEntities.mockReset();
      mockRetryQueueService.removeConnectionsReferencingTasks.mockReset();
      mockRetryQueueService.removeByEntities
        .mockReturnValueOnce(['task-stale'])
        .mockReturnValueOnce(['connection-stale']);
      mockRetryQueueService.removeConnectionsReferencingTasks.mockReturnValueOnce(['connection-stale']);

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      });

      expect(mockProjectStateService.setProjects).toHaveBeenCalledWith([currentProject]);
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'proj-store-snapshot',
          tasks: [currentTask],
          connections: [],
        }),
        'user-123',
      );
      expect(mockRetryQueueService.removeByEntities).toHaveBeenNthCalledWith(1, 'task', ['task-stale']);
      expect(mockRetryQueueService.removeByEntities).toHaveBeenNthCalledWith(2, 'connection', ['connection-stale']);
      expect(mockRetryQueueService.removeConnectionsReferencingTasks).toHaveBeenCalledWith(
        'proj-store-snapshot',
        ['task-stale'],
      );
      mockProjectStateService.getProjectsWithCurrentData.mockImplementation(() => mockProjectStateService.projects());
    });

    it('自动持久化检测到同 id 新快照时应清理过期重试载荷', async () => {
      const staleTask = createTestTask({
        id: 'task-shared',
        title: 'Stale Task',
        updatedAt: '2026-04-10T00:00:00.000Z',
      });
      const currentTask = {
        ...staleTask,
        title: 'Current Task',
        updatedAt: '2026-04-10T01:00:00.000Z',
      };
      const staleProject = createTestProject({
        id: 'proj-superseded-retry',
        tasks: [staleTask],
        connections: [
          {
            id: 'connection-shared',
            source: 'task-shared',
            target: 'task-shared',
            title: 'stale edge',
            updatedAt: '2026-04-10T00:00:00.000Z',
          },
        ],
      });
      const currentProject = {
        ...staleProject,
        tasks: [currentTask],
        connections: [
          {
            ...staleProject.connections[0],
            title: 'current edge',
            updatedAt: '2026-04-10T01:00:00.000Z',
          },
        ],
      };

      mockProjectStateService.activeProject.set(staleProject);
      mockProjectStateService.projects.set([staleProject]);
      mockProjectStateService.getProjectsWithCurrentData.mockImplementation(() => [currentProject]);
      mockProjectStateService.setProjects.mockClear();
      mockSyncService.saveProjectSmart.mockClear();
      mockRetryQueueService.removeByEntities.mockReset();
      mockRetryQueueService.removeConnectionsReferencingTasks.mockReset();
      mockRetryQueueService.removeByEntities
        .mockReturnValueOnce(['task-shared'])
        .mockReturnValueOnce(['connection-shared']);
      mockRetryQueueService.removeConnectionsReferencingTasks.mockReturnValue([]);

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      });

      expect(mockProjectStateService.setProjects).toHaveBeenCalledWith([currentProject]);
      expect(mockSyncService.saveProjectSmart).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'proj-superseded-retry',
          tasks: [currentTask],
          connections: currentProject.connections,
        }),
        'user-123',
      );
      expect(mockRetryQueueService.removeByEntities).toHaveBeenNthCalledWith(1, 'task', ['task-shared']);
      expect(mockRetryQueueService.removeByEntities).toHaveBeenNthCalledWith(2, 'connection', ['connection-shared']);
      expect(mockRetryQueueService.removeConnectionsReferencingTasks).not.toHaveBeenCalled();
      mockProjectStateService.getProjectsWithCurrentData.mockImplementation(() => mockProjectStateService.projects());
    });

    it('连续调用 schedulePersist 应该只触发一次持久化', async () => {
      // 确保从干净状态开始
      mockSyncService.saveOfflineSnapshot.mockClear();

      const project = createTestProject({ id: 'proj-1' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);

      // 记录初始调用次数（可能有来自本地自动保存的调用）
      const initialCalls = mockSyncService.saveOfflineSnapshot.mock.calls.length;

      // 连续快速调用三次，由于防抖机制，应该只触发一次持久化
      service.markLocalChanges('content');
      service.schedulePersist();
      service.schedulePersist();
      service.schedulePersist();

      // 等待 DEBOUNCE_DELAY (3000ms) 后应该触发
      await vi.advanceTimersByTimeAsync(3000);

      // 等待异步持久化操作完成
      await vi.waitFor(() => {
        // 验证持久化已被调用（至少有 persistActiveProject 的 2 次调用）
        // 注意：还可能有本地自动保存的调用（每秒一次）
        const totalCalls = mockSyncService.saveOfflineSnapshot.mock.calls.length;
        expect(totalCalls).toBeGreaterThanOrEqual(initialCalls + 2);
      });
    });

    it('连续调度持久化时应清理浏览器返回 0 的旧本地快照 timer handle', () => {
      // Install timer spies on native functions, not an already installed fake clock.
      vi.useRealTimers();
      const project = createTestProject({ id: 'proj-timer-zero' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);

      let timerIndex = 0;
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
        .mockImplementation((() => {
          const handle = timerIndex;
          timerIndex += 1;
          return handle;
        }) as unknown as typeof setTimeout);
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
        .mockImplementation((() => undefined) as unknown as typeof clearTimeout);

      try {
        service.schedulePersist();
        service.schedulePersist();

        expect(setTimeoutSpy).toHaveBeenCalled();
        expect(clearTimeoutSpy).toHaveBeenCalledWith(0);
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
      }
    });

    it('被新 timer 替换后的旧本地快照 callback 不应继续写入快照', () => {
      // Install timer spies on native functions, not an already installed fake clock.
      vi.useRealTimers();
      const project = createTestProject({ id: 'proj-stale-local-snapshot' });
      const timerCallbacks: Array<() => void> = [];
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveOfflineSnapshot.mockClear();

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
        .mockImplementation(((callback: TimerHandler) => {
          timerCallbacks.push(
            typeof callback === 'function'
              ? () => callback()
              : () => undefined,
          );
          return timerCallbacks.length;
        }) as unknown as typeof setTimeout);
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
        .mockImplementation((() => undefined) as unknown as typeof clearTimeout);

      try {
        service.schedulePersist();
        const staleLocalSnapshotCallback = timerCallbacks[0];
        service.schedulePersist();

        staleLocalSnapshotCallback();

        expect(mockSyncService.saveOfflineSnapshot).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
      }
    });

    it('被新 timer 替换后的旧云端持久化 callback 不应继续触发保存', async () => {
      // Install timer spies on native functions, not an already installed fake clock.
      vi.useRealTimers();
      const project = createTestProject({ id: 'proj-stale-persist' });
      const timerCallbacks: Array<() => void> = [];
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.activeProjectId.set(project.id);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockClear();
      mockSyncService.saveOfflineSnapshot.mockClear();

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
        .mockImplementation(((callback: TimerHandler) => {
          timerCallbacks.push(
            typeof callback === 'function'
              ? () => callback()
              : () => undefined,
          );
          return timerCallbacks.length;
        }) as unknown as typeof setTimeout);
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
        .mockImplementation((() => undefined) as unknown as typeof clearTimeout);

      try {
        service.markLocalChanges('content');
        service.schedulePersist();
        const stalePersistCallback = timerCallbacks[1];
        service.schedulePersist();

        stalePersistCallback();
        await Promise.resolve();

        expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
      }
    });

    it('存在未解决冲突时应跳过云端持久化（避免重复弹窗）', async () => {
      const project = createTestProject({ id: 'proj-1' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);

      mockSyncService.syncState.set(createMockSyncState({
        hasConflict: true,
        conflictData: { projectId: 'proj-1' } as any,
      }));

      mockSyncService.saveOfflineSnapshot.mockClear();
      service.markLocalChanges('content');
      service.schedulePersist();
      // DEBOUNCE_DELAY = 3000ms, 需要推进足够时间让定时器触发
      await vi.advanceTimersByTimeAsync(3500);

      await vi.waitFor(() => {
        // persist + 可能的 autosave 定时器：至少 1 次保存
        expect(mockSyncService.saveOfflineSnapshot).toHaveBeenCalled();
      }, { timeout: 500, interval: 20 });
      // 关键断言：存在冲突时不应调用云端保存
      expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
    });

    it('local-only 项目应仅保留本地，不自动上传云端', async () => {
      const project = createTestProject({
        id: 'proj-local-only',
        syncSource: 'local-only',
        pendingSync: false,
      });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);

      mockSyncService.saveOfflineSnapshot.mockClear();
      mockSyncService.saveProjectSmart.mockClear();

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3500);

      await vi.waitFor(() => {
        expect(mockSyncService.saveOfflineSnapshot).toHaveBeenCalled();
      }, { timeout: 500, interval: 20 });

      expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
      const persistedProject = mockProjectStateService.projects().find((p: Project) => p.id === 'proj-local-only');
      expect(persistedProject?.syncSource).toBe('local-only');
      expect(persistedProject?.pendingSync).toBe(true);
    });

    it('remoteConfirmed 后应广播 data-synced', async () => {
      const project = createTestProject({ id: 'proj-1' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockResolvedValueOnce({ success: true, newVersion: 3 });

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      await vi.waitFor(() => {
        expect(mockTabSyncService.notifyDataSynced).toHaveBeenCalledWith('proj-1', expect.any(String));
      });
    });

    it('does not announce conflict-center transfer after its durable capture returns false', async () => {
      const project = createTestProject({ id: 'conflict-storage-rejected' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockResolvedValueOnce({ success: false, conflict: true });
      mockConflictStorageService.saveConflict.mockResolvedValueOnce(false);
      mockToastService.warning.mockClear();
      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockConflictStorageService.saveConflict).toHaveBeenCalled());
      expect(mockToastService.warning).not.toHaveBeenCalled();
    });

    it('旧会话的自动持久化冲突结果不应注入当前 active conflict', async () => {
      const project = createTestProject({ id: 'proj-stale-conflict' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.setConflict.mockClear();
      mockConflictStorageService.saveConflict.mockClear();

      let resolvePersist: ((value: { success: boolean; conflict?: boolean; remoteData?: Project }) => void) | null = null;
      mockSyncService.saveProjectSmart.mockImplementationOnce(() => new Promise(resolve => {
        resolvePersist = resolve;
      }));

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      });

      (service as unknown as { authContextGeneration: number }).authContextGeneration += 1;
      mockAuthService.currentUserId.mockReturnValue('user-456');

      resolvePersist!({
        success: false,
        conflict: true,
        remoteData: createTestProject({ id: 'proj-stale-conflict', version: 3 }),
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(mockSyncService.setConflict).not.toHaveBeenCalled();
      expect(mockConflictStorageService.saveConflict).not.toHaveBeenCalled();
    });

    it('flushPendingPersist 应在后台切走前抢发一次云端持久化', async () => {
      const project = createTestProject({ id: 'proj-bg-flush' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockClear();
      mockSyncService.saveOfflineSnapshot.mockClear();

      service.markLocalChanges('content');
      service.flushPendingPersist();

      expect(mockSyncService.saveOfflineSnapshot).toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      });
    });

    it('partialRetryHandoff 仍有 project ActionQueue 回放兜底时不应升级为风险告警', async () => {
      const project = createTestProject({ id: 'proj-partial-handoff-covered' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([
        {
          entityType: 'project',
          entityId: 'proj-partial-handoff-covered',
          type: 'update',
        },
      ]);
      mockSyncService.saveProjectSmart.mockResolvedValueOnce({
        success: false,
        failedConnectionIds: ['connection-risk'],
        retryEnqueued: [],
        partialRetryHandoff: true,
        failureReason: 'project batch sync partially delegated; some failures did not enter retry queue',
      });
      mockLoggerCategory.info.mockClear();
      mockLoggerCategory.warn.mockClear();
      mockToastService.warning.mockClear();

      service.markLocalChanges('content');
      service.flushPendingPersist();

      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      });

      expect(mockLoggerCategory.info).toHaveBeenCalledWith(
        '远端未完全确认，未入重试队列的项仍由 ActionQueue 保底回放',
        expect.objectContaining({
          projectId: 'proj-partial-handoff-covered',
          uncoveredConnectionCount: 1,
        }),
      );
      expect(mockLoggerCategory.warn).not.toHaveBeenCalledWith(
        '远端未完全确认，存在未入重试队列的风险项',
        expect.anything(),
      );
      expect(mockToastService.warning).not.toHaveBeenCalledWith(
        '同步未完成',
        expect.any(String),
      );
    });

    it('partialRetryHandoff 缺少 project ActionQueue 回放兜底时仍应保留风险告警', async () => {
      const project = createTestProject({ id: 'proj-partial-handoff-uncovered' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockActionQueueService.getPendingActionsForProject.mockReturnValueOnce([]);
      mockSyncService.saveProjectSmart.mockResolvedValueOnce({
        success: false,
        failedConnectionIds: ['connection-risk'],
        retryEnqueued: [],
        partialRetryHandoff: true,
        failureReason: 'project batch sync partially delegated; some failures did not enter retry queue',
      });
      mockLoggerCategory.warn.mockClear();
      mockToastService.warning.mockClear();

      service.markLocalChanges('content');
      service.flushPendingPersist();

      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      });

      expect(mockLoggerCategory.warn).toHaveBeenCalledWith(
        '远端未完全确认，存在未入重试队列的风险项',
        expect.objectContaining({
          projectId: 'proj-partial-handoff-uncovered',
          uncoveredConnectionCount: 1,
        }),
      );
      expect(mockToastService.warning).toHaveBeenCalledWith(
        '同步未完成',
        expect.stringContaining('连接失败 1 项'),
      );
    });

    it('flushPendingPersistToCloud 离线时应只保留本地快照', async () => {
      const project = createTestProject({ id: 'proj-offline-flush' });
      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.syncState.set(createMockSyncState({ isOnline: false }));
      mockSyncService.saveProjectSmart.mockClear();

      const previousOnline = navigator.onLine;
      Object.defineProperty(navigator, 'onLine', {
        value: false,
        configurable: true,
      });

      service.markLocalChanges('content');
      const flushed = await service.flushPendingPersistToCloud('before-unload:test');

      expect(flushed).toBe(false);
      expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();

      Object.defineProperty(navigator, 'onLine', {
        value: previousOnline,
        configurable: true,
      });
    });

    it('后台 flush 遇到进行中的持久化时应保留脏标记并补刷下一轮', async () => {
      const project = createTestProject({ id: 'proj-inflight-flush' });
      const resolvers: Array<(value: { success: boolean; newVersion: number }) => void> = [];

      mockProjectStateService.activeProject.set(project);
      mockProjectStateService.projects.set([project]);
      mockSyncService.saveProjectSmart.mockClear();
      mockChangeTrackerService.clearProjectFieldLocks.mockClear();
      mockChangeTrackerService.clearProjectChanges.mockClear();
      mockSyncService.saveProjectSmart.mockImplementation(
        () => new Promise(resolve => {
          resolvers.push(resolve as (value: { success: boolean; newVersion: number }) => void);
        })
      );

      service.markLocalChanges('content');
      service.schedulePersist();
      await vi.advanceTimersByTimeAsync(3000);

      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
      });

      service.markLocalChanges('content');
      service.schedulePersist();
      service.flushPendingPersist();

      expect(service.hasPendingLocalChanges()).toBe(true);

      resolvers[0]?.({ success: true, newVersion: 2 });
      await vi.waitFor(() => {
        expect(service.hasPendingLocalChanges()).toBe(true);
      });
      expect(mockProjectStateService.projects().find((p: Project) => p.id === 'proj-inflight-flush')?.pendingSync).toBe(true);
      expect(mockChangeTrackerService.clearProjectFieldLocks).not.toHaveBeenCalled();
      expect(mockChangeTrackerService.clearProjectChanges).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => {
        expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(2);
      });

      resolvers[1]?.({ success: true, newVersion: 3 });
      await vi.waitFor(() => {
        expect(service.hasPendingLocalChanges()).toBe(false);
      });
      expect(mockProjectStateService.projects().find((p: Project) => p.id === 'proj-inflight-flush')?.pendingSync).toBe(false);
      expect(mockChangeTrackerService.clearProjectFieldLocks).toHaveBeenCalledTimes(1);
      expect(mockChangeTrackerService.clearProjectChanges).toHaveBeenCalledTimes(1);
    });

    it('收到 data-synced 广播应走本地回填并受 cooldown 限制', () => {
      const callback = mockTabSyncService.setOnDataSyncedCallback.mock.calls[0]?.[0] as
        | ((projectId: string, updatedAt: string) => void)
        | undefined;
      expect(callback).toBeTypeOf('function');

      const snapshotProject = createTestProject({
        id: 'proj-1',
        updatedAt: '2026-02-14T00:00:00.000Z',
        tasks: [createTestTask({ id: 'task-1' })],
      });

      mockProjectStateService.projects.set([createTestProject({ id: 'proj-1' })]);
      mockSyncService.loadOfflineSnapshot.mockReturnValue([snapshotProject]);
      mockActionQueueService.getPendingActionsForProject.mockReturnValue([]);
      mockChangeTrackerService.hasProjectChanges.mockReturnValue(false);

      callback?.('proj-1', '2026-02-14T00:00:00.000Z');
      callback?.('proj-1', '2026-02-14T00:00:01.000Z');

      expect(mockProjectStateService.updateProjects).toHaveBeenCalledTimes(1);
      expect(mockSyncService.loadProjectsFromCloud).not.toHaveBeenCalled();
    });
  });


}
