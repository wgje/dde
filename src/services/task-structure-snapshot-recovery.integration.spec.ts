import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, Project, Task } from '../models';
import { TombstoneService } from '../core-bridge';
import { ProjectOfflineSnapshotService } from '../app/core/services/sync/project-offline-snapshot.service';
import { AuthService } from './auth.service';
import { LayoutService } from './layout.service';
import { LoggerService } from './logger.service';
import { ParkingService } from './parking.service';
import { ProjectStateService } from './project-state.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { TaskRecordTrackingService } from './task-record-tracking.service';
import { createTaskRecordTrackingSpecHarness, type TaskRecordTrackingSpecHarness } from './task-record-tracking.service.spec-helpers';
import { TaskTrashService } from './task-trash.service';
import { createProject, createTask } from './task-trash.service.spec-helpers';

describe('durable snapshot -> original-structure recovery', () => {
  let harness: TaskRecordTrackingSpecHarness;
  let snapshotService: ProjectOfflineSnapshotService;
  let trashService: TaskTrashService;
  let project: Project;
  let owner: string;
  let parentId: string;
  let childId: string;
  let rootId: string;
  let relation: Connection;
  let clearTombstones: ReturnType<typeof vi.fn>;
  let factory: IDBFactory;

  beforeEach(() => {
    factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    localStorage.clear();
    harness = createTaskRecordTrackingSpecHarness();
    owner = crypto.randomUUID();
    rootId = crypto.randomUUID();
    parentId = crypto.randomUUID();
    childId = crypto.randomUUID();
    const child: Task = createTask({
      id: childId, parentId, stage: 3, order: 4, rank: 70000, x: 620, y: 410,
      content: 'child body', structureRevision: '4',
    });
    relation = {
      id: crypto.randomUUID(), source: parentId, target: childId,
      title: 'relation', description: 'preserve me',
      updatedAt: '2026-12-07T00:00:00.000Z', deletedAt: null,
    };
    project = createProject([
      createTask({ id: rootId, stage: 1 }),
      createTask({ id: parentId, parentId: rootId, stage: 2, structureRevision: '3' }),
      child,
    ]);
    project.id = crypto.randomUUID();
    project.syncSource = 'synced';
    project.connections = [relation];

    harness.mockAuthService.currentUserId.mockReturnValue(owner);
    harness.mockAuthService.peekPersistedOwnerHint.mockReturnValue(owner);
    harness.mockProjectState.activeProject.mockImplementation(() => project);
    harness.mockProjectState.getProjectsWithCurrentData.mockImplementation(() => [project]);
    harness.mockProjectState.getProjectWithCurrentData.mockImplementation((id: string) => project.id === id ? project : undefined);
    harness.mockProjectState.getTask.mockImplementation((id: string) => project.tasks.find(task => task.id === id) ?? null);
    harness.mockProjectState.captureActiveProjectOwner.mockImplementation(() => ({ projectId: project.id, generation: 1 }));
    harness.mockProjectState.isActiveProjectOwnerCurrent.mockImplementation(() => true);
    harness.mockProjectState.updateProjects.mockImplementation((fn: (projects: Project[]) => Project[]) => {
      const next = fn([project]);
      project = next[0];
      return next;
    });

    const snapshotInjector = Injector.create({ providers: [
      ProjectOfflineSnapshotService,
      { provide: AuthService, useValue: harness.mockAuthService },
      { provide: LoggerService, useValue: { category: () => harness.mockLoggerCategory } },
      { provide: SentryLazyLoaderService, useValue: { captureMessage: vi.fn(), captureException: vi.fn() } },
    ] });
    snapshotService = runInInjectionContext(snapshotInjector, () => snapshotInjector.get(ProjectOfflineSnapshotService));
    harness.mockSyncCoordinator.saveOfflineSnapshotAndWait.mockImplementation(
      (projects: Project[], userId: string) => snapshotService.saveOfflineSnapshotAndWait(projects, userId),
    );

    clearTombstones = vi.fn();
    const trashInjector = Injector.create({ providers: [
      TaskTrashService,
      { provide: LoggerService, useValue: { category: () => harness.mockLoggerCategory } },
      { provide: LayoutService, useValue: { rebalance: (value: Project) => value } },
      { provide: ProjectStateService, useValue: harness.mockProjectState },
      { provide: TaskRecordTrackingService, useValue: harness.service },
      { provide: AuthService, useValue: harness.mockAuthService },
      { provide: ParkingService, useValue: { handleTaskSoftDelete: vi.fn() } },
      { provide: TombstoneService, useValue: { clearLocalTombstones: clearTombstones } },
    ] });
    trashService = runInInjectionContext(trashInjector, () => trashInjector.get(TaskTrashService));
  });

  afterEach(() => {
    harness.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('uses the real recorder to reject a parking A -> B -> A before receipt restore', async () => {
    const parkingA = {
      state: 'parked' as const, parkedAt: '2026-12-07T00:00:00.000Z',
      lastVisitedAt: null, contextSnapshot: null, reminder: null, pinned: true,
    };
    project = {
      ...project,
      tasks: project.tasks.map(task => task.id === childId ? { ...task, parkingMeta: parkingA } : task),
    };
    const deleted = await trashService.deleteTaskDurably(parentId, true);
    expect(deleted.saved).toBe(true);
    await expect(harness.service.recordAndUpdateDurably(current => ({
      ...current,
      tasks: current.tasks.map(task => task.id === childId
        ? { ...task, parkingMeta: { ...parkingA, pinned: false } }
        : task),
    }))).resolves.toBe(true);
    const parkingBToken = project.tasks.find(task => task.id === childId)?.structureToken;
    await expect(harness.service.recordAndUpdateDurably(current => ({
      ...current,
      tasks: current.tasks.map(task => task.id === childId
        ? { ...task, parkingMeta: parkingA }
        : task),
    }))).resolves.toBe(true);
    expect(project.tasks.find(task => task.id === childId)?.structureToken).not.toBe(parkingBToken);

    const beforeRestore = structuredClone(project);
    clearTombstones.mockClear();
    const restored = await trashService.restoreTaskDurably(parentId);
    expect(restored.saved).toBe(false);
    expect(project).toEqual(beforeRestore);
    expect(clearTombstones).not.toHaveBeenCalled();
  }, 15000);

  it('reloads the receipt from the real durable snapshot service and restores the exact tree', async () => {
    const deleted = await trashService.deleteTaskDurably(parentId, true);
    expect(deleted.saved).toBe(true);

    const loaded = snapshotService.loadOfflineSnapshot({ ownerUserId: owner, allowOwnerHint: true });
    expect(loaded).not.toBeNull();
    project = structuredClone(loaded![0]);
    expect(project.tasks.find(task => task.id === parentId)?.deletedMeta?.structureRecovery).toBeTruthy();
    expect(project.tasks.find(task => task.id === childId)).toMatchObject({
      parentId: rootId, structureRevision: '4',
    });

    const restored = await trashService.restoreTaskDurably(parentId);
    expect(restored.saved).toBe(true);
    expect(project.tasks.find(task => task.id === parentId)?.deletedAt).toBeNull();
    expect(project.tasks.find(task => task.id === childId)).toMatchObject({
      parentId, stage: 3, order: 4, rank: 70000, x: 620, y: 410,
      content: 'child body', structureRevision: '4',
    });
    expect(project.connections).toContainEqual(relation);
  }, 15000);
});
