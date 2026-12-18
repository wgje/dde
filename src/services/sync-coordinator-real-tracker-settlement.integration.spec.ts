import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectSaveEntityStateService } from '../app/core/services/sync/project-save-entity-state.service';
import { ProjectDataService } from '../app/core/services/sync/project-data.service';
import { ProjectSaveFlightCoordinatorService } from '../app/core/services/sync/project-save-flight-coordinator.service';
import { ProjectSyncCursorService } from '../app/core/services/sync/project-sync-cursor.service';
import { RetryQueueService } from '../app/core/services/sync/retry-queue.service';
import { SyncStateService } from '../app/core/services/sync/sync-state.service';
import { SYNC_CONFIG } from '../config/sync.config';
import type { Project, Task } from '../models';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { ChangeTrackerService } from './change-tracker.service';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { QueueBackupService } from './queue-backup.service';
import { SentryAlertService } from './sentry-alert.service';
import { SessionRuntimeResetRegistry } from './session-runtime-reset.service';
import { SyncCoordinatorConflictService } from './sync-coordinator-conflicts.service';
import { SyncCoordinatorPersistService } from './sync-coordinator-persist.service';
import { TabSyncService } from './tab-sync.service';
import { ToastService } from './toast.service';

const OWNER_USER_ID = 'user-real-tracker';
const PROJECT_ID = 'project-real-tracker';
const TASK_ID = 'task-real-tracker';

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: 'Real tracker settlement',
    content: 'FP1',
    stage: 1,
    parentId: null,
    order: 0,
    rank: 10_000,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:01.000Z',
    displayId: 'RTS-1',
    ...overrides,
  };
}

function createProject(task: Task): Project {
  return {
    id: PROJECT_ID,
    name: 'Real tracker settlement project',
    description: '',
    createdDate: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:01.000Z',
    version: 1,
    syncSource: 'synced',
    pendingSync: true,
    tasks: [task],
    connections: [],
  };
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function createHarness() {
  const task = createTask();
  const project = createProject(task);
  const projects = signal<Project[]>([project]);
  const activeProject = signal<Project | null>(project);
  const activeProjectId = signal<string | null>(project.id);
  const loggerCategory = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const loggerService = { category: vi.fn(() => loggerCategory) };
  const authService = {
    currentUserId: vi.fn(() => OWNER_USER_ID),
    captureAuthIdentityFence: vi.fn(() => `fence:${OWNER_USER_ID}`),
    persistedOwnerHint: vi.fn(() => null),
  };
  const sessionRuntimeReset = {
    register: vi.fn(() => () => undefined),
  };
  const projectState = {
    projects,
    activeProject,
    activeProjectId,
    getProjectsWithCurrentData: vi.fn(() => projects()),
    getProjectWithCurrentData: vi.fn((projectId: string) =>
      projects().find(candidate => candidate.id === projectId) ?? null),
    getProject: vi.fn((projectId: string) =>
      projects().find(candidate => candidate.id === projectId)),
    updateProjects: vi.fn((updater: (current: Project[]) => Project[]) => {
      const next = updater(projects());
      projects.set(next);
      activeProject.set(next.find(candidate => candidate.id === activeProjectId()) ?? null);
    }),
    setProjects: vi.fn((next: Project[]) => {
      projects.set(next);
      activeProject.set(next.find(candidate => candidate.id === activeProjectId()) ?? null);
    }),
    setActiveProjectId: vi.fn((projectId: string | null) => {
      activeProjectId.set(projectId);
      activeProject.set(projectId
        ? projects().find(candidate => candidate.id === projectId) ?? null
        : null);
    }),
    hasAuthoritativeProjectCatalog: vi.fn(() => true),
  };
  const syncStateService = {
    syncState: vi.fn(() => ({
      isOnline: true,
      hasConflict: false,
      conflictData: null,
      lastSyncTime: null,
      pendingCount: 0,
    })),
    setPendingCount: vi.fn(),
    state: { update: vi.fn() },
  };
  const actionQueue = {
    getPendingActionsForProject: vi.fn(() => []),
    pendingActions: vi.fn(() => []),
    deadLetterQueue: vi.fn(() => []),
    queueSize: vi.fn(() => 0),
    queueFrozen: vi.fn(() => false),
    enqueueForOwner: vi.fn(async () => true),
  };
  const retryQueue = {
    length: 0,
    pressureEvents: 0,
    getProjectPendingWriteState: vi.fn(() => 'clear'),
    getOwnerItemsSnapshot: vi.fn(() => ({ status: 'ready', items: [] })),
    persistNow: vi.fn(async () => true),
    removeByEntities: vi.fn(() => []),
    removeConnectionsReferencingTasks: vi.fn(() => []),
  };
  const projectData = {
    saveOfflineSnapshot: vi.fn(),
    saveOfflineSnapshotAndWait: vi.fn(async () => undefined),
  };
  const projectSaveCoordinator = {
    save: vi.fn(),
  };
  const projectSyncCursor = {
    getLastSyncTime: vi.fn(() => null),
    getProjectSyncCursor: vi.fn(() => null),
    commitProjectSyncCursor: vi.fn(async () => undefined),
  };
  const tabSync = { notifyDataSynced: vi.fn() };
  const toastService = {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  };
  const sentryAlert = {
    updateSyncContext: vi.fn(),
    captureMessage: vi.fn(),
    captureException: vi.fn(),
    setContext: vi.fn(),
  };
  const conflictCoordinator = {
    captureConflict: vi.fn(async () => true),
  };
  const queueBackup = {
    inspectLocalMutationJournalForReload: vi.fn(async () => ({ status: 'clear', reason: 'NO_PREPARED_INTENT' })),
  };

  const injector = Injector.create({
    providers: [
      { provide: AuthService, useValue: authService },
      { provide: LoggerService, useValue: loggerService },
      { provide: SessionRuntimeResetRegistry, useValue: sessionRuntimeReset },
      { provide: ProjectStateService, useValue: projectState },
      { provide: SyncStateService, useValue: syncStateService },
      { provide: ActionQueueService, useValue: actionQueue },
      { provide: RetryQueueService, useValue: retryQueue },
      { provide: ProjectDataService, useValue: projectData },
      { provide: ProjectSaveFlightCoordinatorService, useValue: projectSaveCoordinator },
      { provide: ProjectSyncCursorService, useValue: projectSyncCursor },
      { provide: TabSyncService, useValue: tabSync },
      { provide: ToastService, useValue: toastService },
      { provide: SentryAlertService, useValue: sentryAlert },
      { provide: SyncCoordinatorConflictService, useValue: conflictCoordinator },
      { provide: QueueBackupService, useValue: queueBackup },
      { provide: ChangeTrackerService, useClass: ChangeTrackerService },
      { provide: ProjectSaveEntityStateService, useClass: ProjectSaveEntityStateService },
      { provide: SyncCoordinatorPersistService, useClass: SyncCoordinatorPersistService },
    ],
  });

  const changeTracker = runInInjectionContext(
    injector,
    () => injector.get(ChangeTrackerService),
  );
  const entityState = runInInjectionContext(
    injector,
    () => injector.get(ProjectSaveEntityStateService),
  );
  const persistService = runInInjectionContext(
    injector,
    () => injector.get(SyncCoordinatorPersistService),
  );

  return {
    project,
    task,
    projectState,
    projectSaveCoordinator,
    changeTracker,
    entityState,
    persistService,
  };
}

describe('SyncCoordinatorPersistService real tracker settlement', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('settles FP1 after the real success pipeline consumes the tracker record without advancing revision', async () => {
    const {
      project,
      task,
      projectState,
      projectSaveCoordinator,
      changeTracker,
      entityState,
      persistService,
    } = createHarness();
    changeTracker.trackTaskUpdate(project.id, task, ['content']);
    const revisionBefore = changeTracker.getCurrentChangeRevision();
    let revisionAfterConsumption: number | null = null;

    projectSaveCoordinator.save.mockImplementationOnce(async () => {
      const batchRevision = entityState.getBatchChangeRevision();
      entityState.clearTaskChangeAfterSuccessfulPush(project.id, task.id, batchRevision);
      revisionAfterConsumption = entityState.getBatchChangeRevision();
      return { success: true, newVersion: 2 };
    });

    await persistService.flushPendingPersistToCloud('real-consumption', { force: true });

    expect(revisionAfterConsumption).toBe(revisionBefore);
    expect(changeTracker.getCurrentChangeRevision()).toBe(revisionBefore);
    expect(changeTracker.getProjectChanges(project.id).hasChanges).toBe(false);
    expect(projectState.activeProject()?.pendingSync).toBe(false);
    expect(projectSaveCoordinator.save).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SYNC_CONFIG.DEBOUNCE_DELAY);
    expect(projectSaveCoordinator.save).toHaveBeenCalledTimes(1);
  });

  it('keeps an FP2 tracker fact that arrives during FP1 save and settles it on the follow-up save', async () => {
    const {
      project,
      task,
      projectState,
      projectSaveCoordinator,
      changeTracker,
      entityState,
      persistService,
    } = createHarness();
    changeTracker.trackTaskUpdate(project.id, task, ['content']);
    const revisionBefore = changeTracker.getCurrentChangeRevision();

    const saveStarted = deferred();
    const releaseFirstSave = deferred();
    let firstBatchRevision: number | null = null;

    projectSaveCoordinator.save.mockImplementationOnce(async () => {
      firstBatchRevision = entityState.getBatchChangeRevision();
      saveStarted.resolve();
      await releaseFirstSave.promise;
      if (firstBatchRevision === null) {
        throw new Error('batch revision was not captured');
      }
      entityState.clearTaskChangeAfterSuccessfulPush(project.id, task.id, firstBatchRevision);
      return { success: true, newVersion: 2 };
    });

    const firstFlush = persistService.flushPendingPersistToCloud('fp1-fp2', { force: true });
    await saveStarted.promise;
    expect(firstBatchRevision).toBe(revisionBefore);

    const fp2Task = createTask({
      content: 'FP2',
      updatedAt: '2026-12-18T00:00:02.000Z',
    });
    const fp2Project = createProject(fp2Task);
    projectState.setProjects([fp2Project]);
    changeTracker.trackTaskUpdate(project.id, fp2Task, ['content']);
    const revisionAfterFp2 = changeTracker.getCurrentChangeRevision();
    expect(revisionAfterFp2).toBeGreaterThan(revisionBefore);

    projectSaveCoordinator.save.mockImplementationOnce(async () => {
      const batchRevision = entityState.getBatchChangeRevision();
      entityState.clearTaskChangeAfterSuccessfulPush(project.id, task.id, batchRevision);
      return { success: true, newVersion: 3 };
    });

    releaseFirstSave.resolve();
    await firstFlush;

    expect(changeTracker.getCurrentChangeRevision()).toBe(revisionAfterFp2);
    expect(changeTracker.getProjectChanges(project.id).tasksToUpdate).toEqual([
      expect.objectContaining({ id: task.id, content: 'FP2' }),
    ]);
    expect(projectState.activeProject()?.pendingSync).toBe(true);
    expect(projectSaveCoordinator.save).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SYNC_CONFIG.DEBOUNCE_DELAY);
    await vi.waitFor(() => {
      expect(projectSaveCoordinator.save).toHaveBeenCalledTimes(2);
    });

    expect(projectSaveCoordinator.save.mock.calls[1]?.[0]).toMatchObject({
      id: project.id,
      tasks: [expect.objectContaining({ id: task.id, content: 'FP2' })],
    });
    expect(changeTracker.getProjectChanges(project.id).hasChanges).toBe(false);
    expect(projectState.activeProject()?.pendingSync).toBe(false);
  });

  it('settles FP1 when another project advances the shared tracker revision during its save', async () => {
    const {
      project,
      task,
      projectState,
      projectSaveCoordinator,
      changeTracker,
      entityState,
      persistService,
    } = createHarness();
    changeTracker.trackTaskUpdate(project.id, task, ['content']);
    const revisionBefore = changeTracker.getCurrentChangeRevision();

    const saveStarted = deferred();
    const releaseFirstSave = deferred();
    let firstBatchRevision: number | null = null;

    projectSaveCoordinator.save.mockImplementationOnce(async () => {
      firstBatchRevision = entityState.getBatchChangeRevision();
      saveStarted.resolve();
      await releaseFirstSave.promise;
      if (firstBatchRevision === null) {
        throw new Error('batch revision was not captured');
      }
      entityState.clearTaskChangeAfterSuccessfulPush(project.id, task.id, firstBatchRevision);
      return { success: true, newVersion: 2 };
    });

    const firstFlush = persistService.flushPendingPersistToCloud(
      'cross-project-revision',
      { force: true },
    );
    await saveStarted.promise;
    expect(firstBatchRevision).toBe(revisionBefore);

    const otherProjectId = 'project-other-real-tracker';
    const otherTask = createTask({
      id: 'task-other-real-tracker',
      content: 'Other project FP',
      updatedAt: '2026-12-18T00:00:02.000Z',
    });
    changeTracker.trackTaskUpdate(otherProjectId, otherTask, ['content']);
    const revisionAfterOtherProject = changeTracker.getCurrentChangeRevision();
    expect(revisionAfterOtherProject).toBeGreaterThan(revisionBefore);

    releaseFirstSave.resolve();
    await firstFlush;

    expect(changeTracker.getProjectChanges(project.id).hasChanges).toBe(false);
    expect(changeTracker.getProjectChanges(otherProjectId).tasksToUpdate).toEqual([
      expect.objectContaining({ id: otherTask.id, content: 'Other project FP' }),
    ]);
    expect(changeTracker.getCurrentChangeRevision()).toBe(revisionAfterOtherProject);
    expect(projectState.activeProject()?.pendingSync).toBe(false);
    expect(projectSaveCoordinator.save).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SYNC_CONFIG.DEBOUNCE_DELAY);
    expect(projectSaveCoordinator.save).toHaveBeenCalledTimes(1);
    expect(projectState.activeProject()?.pendingSync).toBe(false);
  });
});
