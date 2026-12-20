import { Injector, runInInjectionContext } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStore, ProjectStore, TaskStore } from '../app/core/state/stores';
import { AUTH_CONFIG } from '../config/auth.config';
import type { Project } from '../models';
import { AuthService } from './auth.service';
import { LayoutService } from './layout.service';
import { ProjectStateService } from './project-state.service';
import { UiStateService } from './ui-state.service';
import type { QueuedAction } from './action-queue.types';
import type { UserSessionServiceSpecContext } from './user-session.service.spec-context';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export function registerUserSessionStartupFenceSpecs(getContext: () => UserSessionServiceSpecContext): void {
  describe('startup races with authoritative Stores', () => {
    let context: UserSessionServiceSpecContext;
    let state: ProjectStateService;
    let tasks: TaskStore;
    let connections: ConnectionStore;
    let baseline: Project;
    let snapshotRead: ReturnType<typeof vi.fn>;
    let queueRead: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      context = getContext();
      context.userIdSignal.set('user-1');
      tasks = new TaskStore();
      connections = new ConnectionStore();
      const injector = Injector.create({ providers: [
        { provide: TaskStore, useValue: tasks },
        { provide: ConnectionStore, useValue: connections },
        { provide: ProjectStore, useValue: new ProjectStore() },
        { provide: AuthService, useValue: context.mockAuthService },
        { provide: LayoutService, useValue: {} },
        { provide: UiStateService, useValue: { filterMode: () => 'all' } },
      ] });
      state = runInInjectionContext(injector, () => new ProjectStateService());
      // The session retains its injected object; bridge its boundary to real Stores.
      for (const key of [
        'setProjects', 'setProjectsMetadataOnly', 'setActiveProjectId', 'clearData',
        'getProjectsWithCurrentData', 'getProjectWithCurrentData', 'getProject',
        'captureMutationFence', 'isMutationFenceCurrent',
      ] as const) {
        context.mockProjectState[key] = vi.fn(state[key].bind(state) as (...args: never[]) => unknown);
      }
      context.mockProjectState.projects = vi.fn(() => state.projects());
      context.mockProjectState.activeProjectId = vi.fn(() => state.activeProjectId());
      const startup = context.service as unknown as { runIdleTask: () => void; primeProjectListMetadataSync: () => void };
      vi.spyOn(startup, 'runIdleTask').mockImplementation(() => {});
      vi.spyOn(startup, 'primeProjectListMetadataSync').mockImplementation(() => {});
      const firstTask = context.createTask({ id: crypto.randomUUID(), content: 'old task' });
      const secondTask = context.createTask({ id: crypto.randomUUID() });
      baseline = context.createProject({
        id: crypto.randomUUID(),
        tasks: [firstTask, secondTask],
        connections: [{ id: crypto.randomUUID(), source: firstTask.id, target: secondTask.id, title: 'old link' }],
        syncSource: 'synced',
      });
      snapshotRead = (context.mockSyncCoordinator.core as Record<string, ReturnType<typeof vi.fn>>).loadStartupOfflineSnapshot;
      snapshotRead.mockResolvedValue(snapshot());
      queueRead = (context.mockActionQueue.storage as Record<string, ReturnType<typeof vi.fn>>).loadQueueSnapshotForOwner;
    });

    function snapshot(ownerUserId = 'user-1', projects = [baseline]) {
      return { source: 'idb', projectCount: projects.length, bytes: 256, migratedLegacy: false, ownerUserId, projects };
    }

    function prehydrate() {
      (context.mockAuthService.peekPersistedSessionIdentity as ReturnType<typeof vi.fn>).mockReturnValue({ userId: 'user-1' });
      localStorage.setItem('nanoflow.launch-snapshot.v2', JSON.stringify({
        version: 2, savedAt: new Date().toISOString(), userId: 'user-1',
        activeProjectId: baseline.id, lastActiveView: 'text', theme: 'default', colorMode: 'dark',
        projects: [{ id: baseline.id, name: baseline.name, description: '', updatedAt: baseline.updatedAt,
          taskCount: 2, openTaskCount: 2, recentTasks: [] }],
      }));
      expect(context.service.prehydrateFromSnapshot()).toBe(true);
      expect(tasks.getTasksByProject(baseline.id)).toEqual([]);
    }

    it.each(['task', 'connection'] as const)('preserves direct %s writes after prehydrate while IDB is pending', async entity => {
      prehydrate();
      const pending = deferred<ReturnType<typeof snapshot>>();
      snapshotRead.mockReturnValue(pending.promise);
      const loading = context.service.loadProjects();
      await context.flushAsyncWork();
      if (entity === 'task') {
        tasks.setTask({ ...baseline.tasks[0], content: 'new local text' }, baseline.id);
      } else {
        connections.setConnection({ ...baseline.connections[0], title: 'new local link' }, baseline.id);
      }
      pending.resolve(snapshot());
      await loading;
      if (entity === 'task') expect(tasks.getTask(baseline.tasks[0].id)?.content).toBe('new local text');
      else expect(connections.getConnection(baseline.connections[0].id)?.title).toBe('new local link');
      expect(context.mockSyncCoordinator.saveOfflineSnapshot).not.toHaveBeenCalled();
    });

    it('does not persist or render stale nonempty queue projection after a direct Store write', async () => {
      state.setProjects([baseline]);
      const pending = deferred<QueuedAction[]>();
      queueRead.mockReturnValue(pending.promise);
      const loading = context.service.loadProjects();
      await context.flushAsyncWork();
      expect(queueRead).toHaveBeenCalledWith('user-1');
      tasks.setTask({ ...baseline.tasks[0], content: 'new local text' }, baseline.id);
      const action: QueuedAction = {
        id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityType: 'project', entityId: baseline.id,
        type: 'update', payload: { project: { ...baseline, name: 'queued old project' }, sourceUserId: 'user-1' },
        timestamp: 1, retryCount: 0, syncState: 'pending_sync',
      };
      pending.resolve([action]);
      await loading;
      expect(tasks.getTask(baseline.tasks[0].id)?.content).toBe('new local text');
      expect(state.getProject(baseline.id)?.name).toBe(baseline.name);
      expect(context.mockSyncCoordinator.saveOfflineSnapshot).not.toHaveBeenCalled();
      expect(action.syncState).toBe('pending_sync');
    });

    it.each([null, AUTH_CONFIG.LOCAL_MODE_USER_ID])('protects local writes while %s session reads its snapshot', async owner => {
      context.userIdSignal.set(owner);
      state.setProjects([baseline]);
      const pending = deferred<ReturnType<typeof snapshot>>();
      snapshotRead.mockReturnValue(pending.promise);
      const loading = context.service.loadProjects();
      await context.flushAsyncWork();
      tasks.setTask({ ...baseline.tasks[0], content: 'offline draft' }, baseline.id);
      pending.resolve(snapshot(AUTH_CONFIG.LOCAL_MODE_USER_ID));
      await loading;
      expect(tasks.getTask(baseline.tasks[0].id)?.content).toBe('offline draft');
    });

    it('discards queue results after owner transition without exporting them to either owner snapshot', async () => {
      state.setProjects([baseline]);
      const pending = deferred<QueuedAction[]>();
      queueRead.mockReturnValue(pending.promise);
      const loading = context.service.loadProjects();
      await context.flushAsyncWork();
      context.userIdSignal.set('user-2');
      state.clearData();
      pending.resolve([]);
      await loading;
      expect(state.getProjectsWithCurrentData()).toEqual([]);
      expect(context.mockSyncCoordinator.saveOfflineSnapshot).not.toHaveBeenCalled();
    });

    it('does not persist a superseded startup queue when owner and Store revisions still match', async () => {
      state.setProjects([baseline]);
      const firstQueue = deferred<QueuedAction[]>();
      const secondQueue = deferred<QueuedAction[]>();
      queueRead.mockReturnValueOnce(firstQueue.promise).mockReturnValueOnce(secondQueue.promise);
      const firstLoad = context.service.loadProjects();
      await context.flushAsyncWork();
      const secondLoad = context.service.loadProjects();
      await context.flushAsyncWork();
      expect(queueRead).toHaveBeenCalledTimes(2);
      firstQueue.resolve([{
        id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityType: 'project', entityId: baseline.id,
        type: 'update', payload: { project: { ...baseline, name: 'superseded queue' }, sourceUserId: 'user-1' },
        timestamp: 1, retryCount: 0, syncState: 'pending_sync',
      }]);
      await firstLoad;
      expect(context.mockSyncCoordinator.saveOfflineSnapshot).not.toHaveBeenCalled();
      secondQueue.resolve([]);
      await secondLoad;
      expect(state.getProject(baseline.id)?.name).toBe(baseline.name);
    });

    it('hydrates newer IDB entities after a selection-only change and preserves that selection', async () => {
      const secondProject = context.createProject({ id: crypto.randomUUID(), syncSource: 'synced' });
      state.setProjectsMetadataOnly([baseline, secondProject]);
      state.setActiveProjectId(baseline.id);
      const pending = deferred<ReturnType<typeof snapshot>>();
      snapshotRead.mockReturnValue(pending.promise);
      const loading = context.service.loadProjects();
      await context.flushAsyncWork();
      state.setActiveProjectId(secondProject.id);
      pending.resolve(snapshot('user-1', [baseline, secondProject]));
      await loading;
      expect(tasks.getTask(baseline.tasks[0].id)?.content).toBe('old task');
      expect(state.activeProjectId()).toBe(secondProject.id);
    });
  });
}
