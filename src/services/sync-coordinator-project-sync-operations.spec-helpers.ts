import { Injector, runInInjectionContext } from '@angular/core';

import { ProjectDataService } from '../app/core/services/sync/project-data.service';
import { ProjectSaveFlightCoordinatorService } from '../app/core/services/sync/project-save-flight-coordinator.service';
import { SimpleSyncService } from '../app/core/services/simple-sync.service';
import { beforeEach, describe, expect, it, vi } from './sync-coordinator.service.spec-context';
import type { Project, Task } from './sync-coordinator.service.spec-context';
import { AuthService } from './auth.service';
import { ActionQueueService } from './action-queue.service';
import { RetryQueueService } from '../core-bridge';
import { ChangeTrackerService } from './change-tracker.service';
import { ConflictResolutionService } from './conflict-resolution.service';
import { ConnectionMergeBlockedError } from '../utils/connection-merge-blocked-error';
import { ConflictStorageService } from './conflict-storage.service';
import { DeltaSyncCoordinatorService } from './delta-sync-coordinator.service';
import { LayoutService } from './layout.service';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { ProjectSyncOperationsService } from './project-sync-operations.service';
import { ToastService } from './toast.service';

interface SyncCoordinatorProjectSyncOperationsSpecContext {
  createTestProject(overrides?: Partial<Project>): Project;
  createTestTask(overrides?: Partial<Task>): Task;
}

export function registerSyncCoordinatorProjectSyncOperationsSpecs(
  context: SyncCoordinatorProjectSyncOperationsSpecContext,
): void {
  const { createTestProject, createTestTask } = context;

  describe('ProjectSyncOperationsService', () => {
    const mockProjectSyncOpsSyncService = {
      loadSingleProject: vi.fn(),
      saveProjectSmart: vi.fn(),
    };
    const mockProjectSyncOpsConflictService = {
      smartMerge: vi.fn(),
    };
    const mockProjectSyncOpsConflictStorage = {
      saveConflict: vi.fn(),
    };
    const actionPending = vi.fn();
    const retryPending = vi.fn();
    const mockProjectSyncOpsProjectState = {
      captureActiveProjectOwner: vi.fn(() => ({ projectId: 'active', generation: 1 })),
      isActiveProjectOwnerCurrent: vi.fn(),
      activeProjectId: vi.fn(),
      activeProject: vi.fn(),
      getProjectWithCurrentData: vi.fn(),
      updateProjects: vi.fn(),
    };
    const mockProjectSyncOpsAuthService = {
      currentUserId: vi.fn(),
      captureAuthIdentityFence: vi.fn(() => 'auth-fence-1'),
    };
    const mockProjectSyncOpsChangeTracker = {
      clearProjectFieldLocks: vi.fn(),
      hasProjectChanges: vi.fn(() => false),
    };
    const mockProjectSyncOpsLayoutService = {
      validateAndFixTree: vi.fn((project: Project) => ({ project, issues: [] })),
      rebalance: vi.fn((project: Project) => project),
    };
    const mockProjectSyncOpsToastService = {
      warning: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      success: vi.fn(),
    };
    const mockProjectSyncOpsDeltaCoordinator = {
      processPendingDeltaSync: vi.fn(),
      hasProjectContentDifference: vi.fn(),
    };
    const mockProjectSyncOpsLoggerCategory = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const mockProjectSyncOpsLoggerService = {
      category: vi.fn(() => mockProjectSyncOpsLoggerCategory),
    };

    let projectSyncOpsService: ProjectSyncOperationsService;
    let projectSyncOpsInjector: Injector;

    beforeEach(() => {
      vi.clearAllMocks();
      mockProjectSyncOpsProjectState.updateProjects.mockReset();
      mockProjectSyncOpsProjectState.isActiveProjectOwnerCurrent.mockReturnValue(true);
      actionPending.mockReturnValue('clear');
      retryPending.mockReturnValue('clear');

      mockProjectSyncOpsAuthService.currentUserId.mockReturnValue('user-123');
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValue(null);
      mockProjectSyncOpsSyncService.saveProjectSmart.mockResolvedValue({ success: true });
      mockProjectSyncOpsDeltaCoordinator.hasProjectContentDifference.mockReturnValue(false);

      projectSyncOpsInjector = Injector.create({
        providers: [
          { provide: ProjectSyncOperationsService, useClass: ProjectSyncOperationsService },
          { provide: ActionQueueService, useValue: { getProjectPendingWriteState: actionPending } },
          { provide: RetryQueueService, useValue: { getProjectPendingWriteState: retryPending } },
          { provide: SimpleSyncService, useValue: mockProjectSyncOpsSyncService },
          { provide: ProjectDataService, useValue: { loadFullProject: mockProjectSyncOpsSyncService.loadSingleProject } },
          { provide: ProjectSaveFlightCoordinatorService, useValue: { save: mockProjectSyncOpsSyncService.saveProjectSmart } },
          { provide: ConflictResolutionService, useValue: mockProjectSyncOpsConflictService },
          { provide: ConflictStorageService, useValue: mockProjectSyncOpsConflictStorage },
          { provide: ProjectStateService, useValue: mockProjectSyncOpsProjectState },
          { provide: AuthService, useValue: mockProjectSyncOpsAuthService },
          { provide: ChangeTrackerService, useValue: mockProjectSyncOpsChangeTracker },
          { provide: LayoutService, useValue: mockProjectSyncOpsLayoutService },
          { provide: ToastService, useValue: mockProjectSyncOpsToastService },
          { provide: DeltaSyncCoordinatorService, useValue: mockProjectSyncOpsDeltaCoordinator },
          { provide: LoggerService, useValue: mockProjectSyncOpsLoggerService },
        ],
      });

      projectSyncOpsService = runInInjectionContext(
        projectSyncOpsInjector,
        () => projectSyncOpsInjector.get(ProjectSyncOperationsService),
      );
    });

    it('resyncActiveProject 应使用当前 store 快照而不是陈旧 activeProject', async () => {
      const staleTask = createTestTask({
        id: 'task-resync-stale',
        title: 'Stale Task',
        stage: null,
        updatedAt: '2026-05-14T09:20:00.000Z',
      });
      const staleConnection = {
        id: 'connection-resync-stale',
        source: 'task-resync-stale',
        target: 'task-resync-target',
        title: 'Stale Connection',
        updatedAt: '2026-05-14T09:20:00.000Z',
      };
      const currentTask = {
        ...staleTask,
        title: 'Current Task',
        stage: 4,
        updatedAt: '2026-05-14T09:22:00.000Z',
      };
      const currentConnection = {
        ...staleConnection,
        title: 'Current Connection',
        updatedAt: '2026-05-14T09:22:00.000Z',
      };
      const staleProject = createTestProject({
        id: 'proj-resync-current-data',
        version: 3,
        tasks: [staleTask],
        connections: [staleConnection],
      });
      const currentProject = {
        ...staleProject,
        tasks: [currentTask],
        connections: [currentConnection],
      };
      const remoteProject = createTestProject({
        id: 'proj-resync-current-data',
        version: 2,
        tasks: [currentTask],
        connections: [currentConnection],
      });

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue('proj-resync-current-data');
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(staleProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(currentProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
      mockProjectSyncOpsSyncService.saveProjectSmart.mockResolvedValueOnce({ success: true });

      const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());

      expect(result).toEqual({ success: true, message: '本地更改已推送到云端' });
      expect(mockProjectSyncOpsSyncService.saveProjectSmart).toHaveBeenCalledWith(currentProject, 'user-123');
    });

    it('resyncActiveProject clean merge applies state only with the captured owner', async () => {
      const localTask = createTestTask({ id: 'task-clean', title: 'Same', updatedAt: '2026-05-14T09:20:00.000Z' });
      const localProject = createTestProject({
        id: 'proj-clean-merge', version: 4, updatedAt: '2026-05-14T09:20:00.000Z', tasks: [localTask],
      });
      const remoteProject = { ...localProject, updatedAt: '2026-05-14T09:21:00.000Z' };

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue('proj-clean-merge');
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
        project: remoteProject, issues: [], conflictCount: 0,
      });

      const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());

      expect(result).toEqual({ success: true, message: '数据已是最新', conflictDetected: false });
      expect(mockProjectSyncOpsProjectState.updateProjects).toHaveBeenCalledWith(expect.any(Function), 'user-123');
      expect(mockProjectSyncOpsConflictStorage.saveConflict).not.toHaveBeenCalled();
    });

    it.each([4, 5])('does not turn a clean pull of version %i into a push on the next refresh', async version => {
      const task = createTestTask({ id: 'task-refresh', content: 'unchanged' });
      let local = createTestProject({ id: 'proj-repeat-refresh', version: 4, tasks: [task] });
      const remote = {
        ...local, version, updatedAt: '2026-12-31T12:00:00.000Z',
        tasks: version === 4 ? [task] : [task, createTestTask({ id: 'remote-only', order: 2, rank: 2000 })],
      };
      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(local.id);
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(local);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockImplementation(() => local);
      mockProjectSyncOpsProjectState.updateProjects.mockImplementation((update: (ps: Project[]) => Project[]) => {
        [local] = update([local]);
      });
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValue(remote);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValue({
        project: { ...remote, version: version + 1, updatedAt: '2027-01-01T12:00:00.000Z' },
        issues: [], conflictCount: 0,
      });
      const tombstones = vi.fn(async () => new Set<string>());
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(projectSyncOpsService.resyncActiveProject(tombstones)).resolves.toMatchObject({ success: true });
      }
      expect(mockProjectSyncOpsSyncService.saveProjectSmart).not.toHaveBeenCalled();
      expect(tombstones).toHaveBeenCalledTimes(2);
      expect(local).toMatchObject({ version, updatedAt: remote.updatedAt, tasks: remote.tasks });
    });

    it.each([3, 4, 5])('fences same-timestamp edits during a version %i read before merge, upload or unlock', async version => {
      const task = createTestTask({ id: 'task-edit', content: 'before' });
      const initial = createTestProject({ id: 'proj-edit', version: 4, tasks: [task] });
      const remote = { ...initial, version };
      const current = { ...initial, tasks: [{ ...task, content: 'typed while offline' }] };
      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(initial.id);
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(initial);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(initial);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remote);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValue({ project: remote, issues: [], conflictCount: 0 });
      const result = await projectSyncOpsService.resyncActiveProject(async () => {
        mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(current);
        return new Set<string>();
      });
      expect(result.success).toBe(false);
      expect(mockProjectSyncOpsConflictService.smartMerge).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsSyncService.saveProjectSmart).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsConflictStorage.saveConflict).not.toHaveBeenCalled();
    });

    it('does not release new field locks when a previous local save finishes late', async () => {
      const task = createTestTask({ id: 'task-late', content: 'first edit' });
      const local = createTestProject({ id: 'proj-late', version: 4, tasks: [task] });
      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(local.id);
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(local);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(local);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce({ ...local, version: 3 });
      mockProjectSyncOpsSyncService.saveProjectSmart.mockImplementationOnce(async () => {
        mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue({
          ...local, tasks: [{ ...task, content: 'second edit' }],
        });
        return { success: true };
      });
      await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());
      expect(mockProjectSyncOpsSyncService.saveProjectSmart).toHaveBeenCalledOnce();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it('does not report a missing project when a remote read is inconclusive', async () => {
      const local = createTestProject({ id: 'proj-unconfirmed' });
      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(local.id);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(local);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(null);
      const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());
      expect(result.success).toBe(false);
      expect(result.message).not.toContain('不存在');
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsSyncService.saveProjectSmart).not.toHaveBeenCalled();
    });

    it('preserves a real local-only task and its proposed write revision', async () => {
      const local = createTestProject({ id: 'proj-local-only', version: 4, tasks: [createTestTask()] });
      const remote = { ...local, version: 5, tasks: [] };
      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(local.id);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(local);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remote);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
        project: { ...local, version: 6 }, issues: [], conflictCount: 0,
      });
      await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());
      const update = mockProjectSyncOpsProjectState.updateProjects.mock.calls[0][0];
      expect(update([local])[0]).toMatchObject({ version: 6, tasks: local.tasks });
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it.each(['action', 'retry', 'project-switch', 'unconfirmed-deletes'])(
      'does not publish a stale read while blocked by %s', async kind => {
        const local = createTestProject({ id: 'proj-blocked', version: 4 });
        const remote = { ...local, version: 5 };
        mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(local.id);
        mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(local);
        mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remote);
        mockProjectSyncOpsConflictService.smartMerge.mockReturnValue({ project: remote, issues: [], conflictCount: 0 });
        const result = await projectSyncOpsService.resyncActiveProject(async () => {
          if (kind === 'action') actionPending.mockReturnValue('pending');
          if (kind === 'retry') retryPending.mockReturnValue('unknown');
          if (kind === 'project-switch') mockProjectSyncOpsProjectState.isActiveProjectOwnerCurrent.mockReturnValue(false);
          return kind === 'unconfirmed-deletes' ? undefined : new Set<string>();
        });
        expect(result.success).toBe(false);
        expect(mockProjectSyncOpsConflictService.smartMerge).not.toHaveBeenCalled();
        expect(mockProjectSyncOpsSyncService.saveProjectSmart).not.toHaveBeenCalled();
        expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
        expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
      },
    );

    it('retains a pending write intent even if its current projection already matches the cloud', async () => {
      const local = createTestProject({ id: 'proj-dirty', version: 4, pendingSync: true });
      const remote = { ...local, version: 5, pendingSync: false };
      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(local.id);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(local);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remote);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
        project: { ...local, version: 6 }, issues: [], conflictCount: 0,
      });
      await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());
      const update = mockProjectSyncOpsProjectState.updateProjects.mock.calls[0][0];
      expect(update([local])[0]).toMatchObject({ version: 6, pendingSync: true });
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it('keeps tombstone filtering even when the two original project projections look identical', async () => {
      const task = createTestTask({ id: 'removed-at-source' });
      const local = createTestProject({ id: 'proj-tombstones', version: 4, tasks: [task] });
      const remote = { ...local };
      const tombstones = new Set([task.id]);
      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(local.id);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(local);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remote);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
        project: { ...local, tasks: [], version: 5 }, issues: ['tombstone'], conflictCount: 0,
      });
      await projectSyncOpsService.resyncActiveProject(async () => tombstones);
      expect(mockProjectSyncOpsConflictService.smartMerge).toHaveBeenCalledWith(local, remote, tombstones);
      const update = mockProjectSyncOpsProjectState.updateProjects.mock.calls[0][0];
      expect(update([local])[0].tasks).toEqual([]);
      expect(mockProjectSyncOpsSyncService.saveProjectSmart).not.toHaveBeenCalled();
    });

    it('resyncActiveProject times out and discards a late remote read', async () => {
      const localProject = createTestProject({ id: 'proj-resync-timeout', version: 2 });
      const remoteProject = { ...localProject, version: 3 };
      let resolveRemote!: (project: Project) => void;
      let loadSignal: AbortSignal | undefined;
      const tombstoneReader = vi.fn(async () => new Set<string>());

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(localProject.id);
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockImplementationOnce(
        (_projectId: string, _userId: string, signal?: AbortSignal) => {
          loadSignal = signal;
          return new Promise<Project>(resolve => { resolveRemote = resolve; });
        },
      );

      await expect(projectSyncOpsService.resyncActiveProject(tombstoneReader, { timeoutMs: 10 }))
        .resolves.toEqual({
          success: false,
          message: '同步读取超时，本地数据未改动；请检查网络后重试',
        });
      expect(loadSignal?.aborted).toBe(true);

      resolveRemote(remoteProject);
      await Promise.resolve();
      await Promise.resolve();

      expect(tombstoneReader).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsSyncService.saveProjectSmart).not.toHaveBeenCalled();
    });

    it('resyncActiveProject discards a late remote read after owner change', async () => {
      const localProject = createTestProject({ id: 'proj-resync-owner-change', version: 2 });
      const remoteProject = { ...localProject, version: 3 };
      let resolveRemote!: (project: Project) => void;

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(localProject.id);
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockImplementationOnce(
        () => new Promise<Project>(resolve => { resolveRemote = resolve; }),
      );

      const operation = projectSyncOpsService.resyncActiveProject(async () => new Set<string>());
      mockProjectSyncOpsAuthService.currentUserId.mockReturnValue('user-456');
      resolveRemote(remoteProject);

      await expect(operation).resolves.toEqual({
        success: false,
        message: '账号或项目已切换，本次结果未应用到界面；请重新同步核对云端状态',
      });
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it('resyncActiveProject discards a late remote read after project change', async () => {
      const localProject = createTestProject({ id: 'proj-resync-project-change', version: 2 });
      const remoteProject = { ...localProject, version: 3 };
      let resolveRemote!: (project: Project) => void;

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(localProject.id);
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockImplementationOnce(
        () => new Promise<Project>(resolve => { resolveRemote = resolve; }),
      );

      const operation = projectSyncOpsService.resyncActiveProject(async () => new Set<string>());
      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue('proj-other');
      resolveRemote(remoteProject);

      await expect(operation).resolves.toEqual({
        success: false,
        message: '账号或项目已切换，本次结果未应用到界面；请重新同步核对云端状态',
      });
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it('resyncActiveProject aborts a tombstone read at the read deadline', async () => {
      const localProject = createTestProject({ id: 'proj-tombstone-timeout', version: 2 });
      const remoteProject = { ...localProject, version: 2 };
      let tombstoneSignal: AbortSignal | undefined;

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(localProject.id);
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);

      await expect(projectSyncOpsService.resyncActiveProject(
        (_projectId, signal) => {
          tombstoneSignal = signal;
          return new Promise(() => undefined);
        },
        { timeoutMs: 10 },
      )).resolves.toEqual({
        success: false,
        message: '同步读取超时，本地数据未改动；请检查网络后重试',
      });

      expect(tombstoneSignal?.aborted).toBe(true);
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it('does not apply the read deadline to an in-flight project save', async () => {
      const localProject = createTestProject({ id: 'proj-write-beyond-read-deadline', version: 3 });
      const remoteProject = { ...localProject, version: 2 };
      let resolveSave!: (result: { success: boolean }) => void;

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(localProject.id);
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
      mockProjectSyncOpsSyncService.saveProjectSmart.mockImplementationOnce(
        () => new Promise(resolve => { resolveSave = resolve; }),
      );

      const operation = projectSyncOpsService.resyncActiveProject(
        async () => new Set<string>(),
        { timeoutMs: 10 },
      );
      await new Promise(resolve => setTimeout(resolve, 30));
      let settled = false;
      void operation.then(() => { settled = true; }, () => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);

      resolveSave({ success: true });
      await expect(operation).resolves.toEqual({ success: true, message: '本地更改已推送到云端' });
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).toHaveBeenCalledWith(localProject.id);
    });

    it('reports an unconfirmed write instead of claiming no change after caller cancellation', async () => {
      const localProject = createTestProject({ id: 'proj-write-unknown-outcome', version: 3 });
      const remoteProject = { ...localProject, version: 2 };
      const controller = new AbortController();
      let resolveSave!: (result: { success: boolean }) => void;
      let markWriteStarted!: () => void;
      const writeStarted = new Promise<void>(resolve => { markWriteStarted = resolve; });

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(localProject.id);
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
      mockProjectSyncOpsSyncService.saveProjectSmart.mockImplementationOnce(() => {
        markWriteStarted();
        return new Promise(resolve => { resolveSave = resolve; });
      });

      const operation = projectSyncOpsService.resyncActiveProject(
        async () => new Set<string>(),
        { timeoutMs: 1000, signal: controller.signal },
      );
      await writeStarted;
      controller.abort();
      resolveSave({ success: true });

      await expect(operation).resolves.toEqual({
        success: false,
        message: '云端写入结果尚未确认，本地数据已保留；请重新同步核对云端状态',
      });
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsLoggerCategory.warn).toHaveBeenCalledWith(
        '重新同步已停止，未应用迟到结果',
        expect.objectContaining({
          reason: 'cancelled',
          remoteWriteStarted: true,
          remoteWriteOutcome: 'success',
        }),
      );
    });

    it('resyncActiveProject remote-newer 冲突成功后保留本地活动态并持久化字段证据', async () => {
      const localTask = createTestTask({
        id: 'task-success-conflict',
        title: '本地标题',
        updatedAt: '2026-05-14T09:20:00.000Z',
      });
      const remoteTask = {
        ...localTask,
        title: '远端标题',
        updatedAt: '2026-05-14T09:22:00.000Z',
      };
      const localProject = createTestProject({
        id: 'proj-success-conflict',
        version: 2,
        updatedAt: '2026-05-14T09:20:00.000Z',
        tasks: [localTask],
      });
      const remoteProject = {
        ...localProject,
        version: 3,
        updatedAt: '2026-05-14T09:22:00.000Z',
        tasks: [remoteTask],
      };

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue('proj-success-conflict');
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
        project: { ...remoteProject, tasks: [{ ...remoteTask, title: '不应写回' }] },
        issues: ['title conflict'],
        conflictCount: 1,
      });
      mockProjectSyncOpsConflictStorage.saveConflict.mockResolvedValueOnce(true);

      const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());

      expect(result).toEqual(expect.objectContaining({ success: true, conflictDetected: true }));
      expect(result.message).toContain('等待你在冲突中心处理');
      expect(mockProjectSyncOpsConflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
        ownerUserId: 'user-123',
        conflictedFields: ['title'],
        fieldConflicts: expect.arrayContaining([expect.objectContaining({
          entityId: 'task-success-conflict',
          field: 'title',
          localValue: '"本地标题"',
          remoteValue: '"远端标题"',
        })]),
      }));
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it('resyncActiveProject 在冲突保存期间切换账号时不写回活动态', async () => {
      const localTask = createTestTask({ id: 'task-owner-swap', title: '本地' });
      const remoteTask = { ...localTask, title: '远端' };
      const localProject = createTestProject({ id: 'proj-owner-swap', version: 2, tasks: [localTask] });
      const remoteProject = { ...localProject, version: 3, tasks: [remoteTask] };

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue('proj-owner-swap');
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
        project: remoteProject,
        issues: ['title conflict'],
        conflictCount: 1,
      });
      mockProjectSyncOpsConflictStorage.saveConflict.mockImplementationOnce(async () => {
        mockProjectSyncOpsAuthService.currentUserId.mockReturnValue('user-456');
        return true;
      });

      const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());

      expect(result).toEqual({
        success: false,
        message: '账号或项目已切换，本次结果未应用到界面；请重新同步核对云端状态',
      });
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
    });

    it('resyncActiveProject remote-newer 冲突保存失败时不得覆盖本地运行态', async () => {
      const localTask = createTestTask({
        id: 'task-conflict',
        title: '本地离线标题',
        updatedAt: '2026-05-14T09:20:00.000Z',
      });
      const remoteTask = {
        ...localTask,
        title: '远端标题',
        updatedAt: '2026-05-14T09:22:00.000Z',
      };
      const localProject = createTestProject({
        id: 'proj-conflict-save-failed',
        version: 2,
        updatedAt: '2026-05-14T09:20:00.000Z',
        tasks: [localTask],
      });
      const remoteProject = {
        ...localProject,
        version: 3,
        updatedAt: '2026-05-14T09:22:00.000Z',
        tasks: [remoteTask],
      };
      const mergedProject = {
        ...remoteProject,
        tasks: [{ ...remoteTask, title: '合并标题' }],
      };

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue('proj-conflict-save-failed');
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
        project: mergedProject,
        issues: ['task title conflict'],
        conflictCount: 1,
      });
      mockProjectSyncOpsConflictStorage.saveConflict.mockResolvedValueOnce(false);

      const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());

      expect(result).toEqual({
        success: false,
        message: '发现冲突，但冲突证据保存失败，本地数据已保留',
        conflictDetected: true,
      });
      expect(mockProjectSyncOpsConflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
        projectId: 'proj-conflict-save-failed',
        localProject,
        remoteProject,
        ownerUserId: 'user-123',
        conflictedFields: ['title'],
        fieldConflicts: expect.arrayContaining([expect.objectContaining({ entityId: 'task-conflict', field: 'title' })]),
      }));
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it('resyncActiveProject same-version divergent 冲突保存失败时不得更新本地运行态', async () => {
      const localTask = createTestTask({
        id: 'task-same-version-conflict',
        title: '本地标题',
        updatedAt: '2026-05-14T09:20:00.000Z',
      });
      const remoteTask = {
        ...localTask,
        title: '远端标题',
        updatedAt: '2026-05-14T09:21:00.000Z',
      };
      const localProject = createTestProject({
        id: 'proj-same-version-conflict',
        version: 4,
        updatedAt: '2026-05-14T09:20:00.000Z',
        tasks: [localTask],
      });
      const remoteProject = {
        ...localProject,
        updatedAt: '2026-05-14T09:21:00.000Z',
        tasks: [remoteTask],
      };
      const mergedProject = {
        ...remoteProject,
        tasks: [{ ...remoteTask, title: '合并标题' }],
      };

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue('proj-same-version-conflict');
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
        project: mergedProject,
        issues: ['same version task title conflict'],
        conflictCount: 1,
      });
      mockProjectSyncOpsConflictStorage.saveConflict.mockResolvedValueOnce(false);

      const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());

      expect(result).toEqual({
        success: false,
        message: '发现冲突，但冲突证据保存失败，本地数据已保留',
        conflictDetected: true,
      });
      expect(mockProjectSyncOpsConflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
        projectId: 'proj-same-version-conflict',
        localProject,
        remoteProject,
        ownerUserId: 'user-123',
        conflictedFields: ['title'],
        fieldConflicts: expect.arrayContaining([expect.objectContaining({ entityId: 'task-same-version-conflict', field: 'title' })]),
      }));
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it('resyncActiveProject local-newer 推送遇到冲突保存失败时不得声称已保存', async () => {
      const localProject = createTestProject({
        id: 'proj-local-newer-conflict',
        version: 5,
        updatedAt: '2026-05-14T09:25:00.000Z',
        tasks: [createTestTask({ id: 'task-local-newer-conflict', title: '本地标题' })],
      });
      const remoteProject = {
        ...localProject,
        version: 6,
        updatedAt: '2026-05-14T09:26:00.000Z',
        tasks: [{ ...localProject.tasks[0], title: '远端标题' }],
      };

      mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue('proj-local-newer-conflict');
      mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
      mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
      mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce({
        ...remoteProject,
        version: 4,
      });
      mockProjectSyncOpsSyncService.saveProjectSmart.mockResolvedValueOnce({
        success: false,
        conflict: true,
        remoteData: remoteProject,
      });
      mockProjectSyncOpsConflictStorage.saveConflict.mockResolvedValueOnce(false);

      const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());

      expect(result).toEqual({
        success: false,
        message: '发现冲突，但冲突证据保存失败，本地数据已保留',
        conflictDetected: true,
      });
      expect(mockProjectSyncOpsConflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
        projectId: 'proj-local-newer-conflict',
        localProject,
        remoteProject,
        ownerUserId: 'user-123',
        conflictedFields: ['title'],
        fieldConflicts: expect.arrayContaining([expect.objectContaining({ entityId: 'task-local-newer-conflict', field: 'title' })]),
      }));
      expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
      expect(mockProjectSyncOpsChangeTracker.clearProjectFieldLocks).not.toHaveBeenCalled();
    });

    it('mergeOfflineDataOnReconnect same-version cloud-newer 冲突证据保存失败时不得推送合并结果', async () => {
      const offlineProject = createTestProject({
        id: 'proj-offline-same-version-conflict-save-failed',
        version: 4,
        updatedAt: '2026-05-14T09:20:00.000Z',
        tasks: [
          createTestTask({
            id: 'task-offline-same-version-conflict',
            title: '离线标题',
            updatedAt: '2026-05-14T09:20:00.000Z',
          }),
        ],
      });
      const cloudProject = {
        ...offlineProject,
        updatedAt: '2026-05-14T09:21:00.000Z',
        tasks: [
          {
            ...offlineProject.tasks[0],
            title: '云端标题',
            updatedAt: '2026-05-14T09:21:00.000Z',
          },
        ],
      };
      const mergedProject = {
        ...cloudProject,
        tasks: [
          {
            ...cloudProject.tasks[0],
            title: '智能合并标题',
          },
        ],
      };
      const onConflict = vi.fn();

      mockProjectSyncOpsDeltaCoordinator.hasProjectContentDifference.mockReturnValueOnce(true);
      mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
        project: mergedProject,
        issues: ['same version cloud-newer task title conflict'],
        conflictCount: 1,
      });
      mockProjectSyncOpsConflictStorage.saveConflict.mockResolvedValueOnce(false);

      const result = await projectSyncOpsService.mergeOfflineDataOnReconnect(
        [cloudProject],
        [offlineProject],
        'user-123',
        async () => new Set<string>(),
        onConflict,
      );

      expect(mockProjectSyncOpsConflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
        projectId: 'proj-offline-same-version-conflict-save-failed',
        localProject: offlineProject,
        remoteProject: cloudProject,
        ownerUserId: 'user-123',
        conflictedFields: ['title'],
        fieldConflicts: expect.arrayContaining([expect.objectContaining({ entityId: 'task-offline-same-version-conflict', field: 'title' })]),
      }));
      expect(mockProjectSyncOpsSyncService.saveProjectSmart).not.toHaveBeenCalled();
      expect(onConflict).toHaveBeenCalledWith(offlineProject, cloudProject);
      expect(result).toEqual({
        projects: [offlineProject],
        syncedCount: 0,
        conflictProjects: [offlineProject],
        conflictEvidenceFailedCount: 1,
      });
    });

  it('resyncActiveProject strict 连接异常时先保存双方证据再返回冲突', async () => {
    const localProject = createTestProject({
      id: 'proj-strict-resync', version: 4,
      tasks: [createTestTask({ id: 'task-strict-resync' })],
      connections: [{ id: 'conn-local', source: 'task-a', target: 'task-b', updatedAt: '2026-05-14T09:20:00.000Z' }],
    });
    const remoteProject = {
      ...localProject,
      updatedAt: '2026-05-14T09:21:00.000Z',
      connections: [{ ...localProject.connections[0], id: 'conn-remote' }],
    };
    mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(localProject.id);
    mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
    mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
    mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
    mockProjectSyncOpsConflictService.smartMerge.mockImplementationOnce(() => {
      throw new ConnectionMergeBlockedError([{
        code: 'connection-endpoint-identity-conflict', source: 'task-a', target: 'task-b',
        candidateIds: ['conn-local', 'conn-remote'], message: 'connection endpoint identity conflict',
      }]);
    });
    mockProjectSyncOpsConflictStorage.saveConflict.mockResolvedValueOnce(true);

    const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());

    expect(mockProjectSyncOpsConflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      projectId: localProject.id, localProject, remoteProject, ownerUserId: 'user-123',
    }));
    expect(result).toMatchObject({ success: true, conflictDetected: true });
    expect(result.message).toContain('连接');
    expect(mockProjectSyncOpsProjectState.updateProjects).not.toHaveBeenCalled();
  });

  it('offline strict 连接异常时先保存双方证据再进入冲突列表', async () => {
    const offlineProject = createTestProject({
      id: 'proj-strict-offline', version: 4,
      updatedAt: '2026-05-14T09:20:00.000Z',
      tasks: [createTestTask({ id: 'task-strict-offline' })],
      connections: [{ id: 'conn-local', source: 'task-a', target: 'task-b', updatedAt: '2026-05-14T09:20:00.000Z' }],
    });
    const cloudProject = {
      ...offlineProject,
      updatedAt: '2026-05-14T09:21:00.000Z',
      connections: [{ ...offlineProject.connections[0], id: 'conn-remote' }],
    };
    const onConflict = vi.fn().mockResolvedValue(true);
    mockProjectSyncOpsDeltaCoordinator.hasProjectContentDifference.mockReturnValueOnce(true);
    mockProjectSyncOpsConflictService.smartMerge.mockImplementationOnce(() => {
      throw new ConnectionMergeBlockedError([{
        code: 'connection-endpoint-identity-conflict', source: 'task-a', target: 'task-b',
        candidateIds: ['conn-local', 'conn-remote'], message: 'connection endpoint identity conflict',
      }]);
    });
    mockProjectSyncOpsConflictStorage.saveConflict.mockResolvedValueOnce(true);

    const result = await projectSyncOpsService.mergeOfflineDataOnReconnect(
      [cloudProject], [offlineProject], 'user-123', async () => new Set<string>(), onConflict,
    );

    expect(mockProjectSyncOpsConflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      projectId: offlineProject.id, localProject: offlineProject, remoteProject: cloudProject, ownerUserId: 'user-123',
    }));
    expect(onConflict).toHaveBeenCalledWith(offlineProject, cloudProject);
    expect(result.conflictProjects).toEqual([offlineProject]);
  });

  it('offline 冲突回调完成前不返回，确保双方证据先落地', async () => {
    const offlineProject = createTestProject({
      id: 'proj-offline-await', version: 4,
      updatedAt: '2026-05-14T09:20:00.000Z',
      tasks: [createTestTask({ id: 'task-offline-await', title: 'local' })],
    });
    const cloudProject = {
      ...offlineProject,
      updatedAt: '2026-05-14T09:21:00.000Z',
      tasks: [{ ...offlineProject.tasks[0], title: 'remote' }],
    };
    let resolvePublish!: (value: boolean) => void;
    const publish = new Promise<boolean>(resolve => { resolvePublish = resolve; });
    const onConflict = vi.fn(() => publish);
    mockProjectSyncOpsDeltaCoordinator.hasProjectContentDifference.mockReturnValueOnce(true);
    mockProjectSyncOpsConflictService.smartMerge.mockReturnValueOnce({
      project: cloudProject, issues: ['title conflict'], conflictCount: 1,
    });
    mockProjectSyncOpsConflictStorage.saveConflict.mockResolvedValueOnce(true);

    let settled = false;
    const operation = projectSyncOpsService.mergeOfflineDataOnReconnect(
      [cloudProject], [offlineProject], 'user-123', async () => new Set<string>(), onConflict,
    ).then(result => { settled = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    resolvePublish(true);
    await expect(operation).resolves.toEqual(expect.objectContaining({
      conflictProjects: [offlineProject],
    }));
  });

  it('真实 durable queued 保存结果不冒充云端成功', async () => {
    const localProject = createTestProject({ id: 'proj-queued-resync', version: 5 });
    const remoteProject = { ...localProject, version: 4 };
    mockProjectSyncOpsProjectState.activeProjectId.mockReturnValue(localProject.id);
    mockProjectSyncOpsProjectState.activeProject.mockReturnValue(localProject);
    mockProjectSyncOpsProjectState.getProjectWithCurrentData.mockReturnValue(localProject);
    mockProjectSyncOpsSyncService.loadSingleProject.mockResolvedValueOnce(remoteProject);
    mockProjectSyncOpsSyncService.saveProjectSmart.mockResolvedValueOnce({
      success: false, retryEnqueued: ['project:proj-queued-resync'], failureReason: 'project save queued for durable replay',
    });

    const result = await projectSyncOpsService.resyncActiveProject(async () => new Set<string>());

    expect(result).toMatchObject({ queued: true, message: expect.stringContaining('排队') });
    expect(result.success).toBeUndefined();
    expect(mockProjectSyncOpsConflictStorage.saveConflict).not.toHaveBeenCalled();
  });

  it('offline durable queued 项目保留在本地且不冒充已同步', async () => {
    const offlineProject = createTestProject({ id: 'proj-offline-queued', version: 2 });
    mockProjectSyncOpsSyncService.saveProjectSmart.mockResolvedValueOnce({
      success: false, retryEnqueued: ['project:proj-offline-queued'], failureReason: 'project save queued for durable replay',
    });

    const result = await projectSyncOpsService.mergeOfflineDataOnReconnect(
      [], [offlineProject], 'user-123', async () => new Set<string>(), vi.fn(),
    );

    expect(result).toMatchObject({ queuedCount: 1, syncedCount: 0, projects: [offlineProject] });
  });
  });
}
