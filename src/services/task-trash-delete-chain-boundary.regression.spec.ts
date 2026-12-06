import { describe, expect, it, vi } from 'vitest';
import { Injector, runInInjectionContext } from '@angular/core';
import { TaskTrashService } from './task-trash.service';
import { LoggerService } from './logger.service';
import { LayoutService } from './layout.service';
import { ParkingService } from './parking.service';
import { TombstoneService } from '../core-bridge';
import { AuthService } from './auth.service';
import { Project, Task } from '../models';
import { ProjectStateService } from './project-state.service';
import { TaskRecordTrackingService } from './task-record-tracking.service';
import { createProject, createTask } from './task-trash.service.spec-helpers';

interface Harness {
  service: TaskTrashService;
  get current(): Project | null;
  setProject(project: Project | null): void;
  setGlobalTasks(tasks: Task[]): void;
  recordAndUpdateDurably: ReturnType<typeof vi.fn>;
  parkingDelete: ReturnType<typeof vi.fn>;
  clearLocalTombstones: ReturnType<typeof vi.fn>;
}

function createHarness(): Harness {
  let current: Project | null = null;
  let globalTasks: Task[] = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const parkingDelete = vi.fn();
  const clearLocalTombstones = vi.fn();
  const recordAndUpdateDurably = vi.fn(async (mutator: (project: Project) => Project) => {
    if (!current) return false;
    current = mutator(current);
    return true;
  });
  const injector = Injector.create({
    providers: [
      { provide: LoggerService, useValue: { category: () => logger } },
      { provide: LayoutService, useValue: { rebalance: (project: Project) => project } },
      { provide: ParkingService, useValue: { handleTaskSoftDelete: parkingDelete } },
      { provide: TombstoneService, useValue: { clearLocalTombstones } },
      { provide: AuthService, useValue: { currentUserId: () => null } },
      {
        provide: ProjectStateService,
        useValue: {
          activeProject: () => current,
          getTask: (id: string) => globalTasks.find(task => task.id === id)
            ?? current?.tasks.find(task => task.id === id),
        },
      },
      { provide: TaskRecordTrackingService, useValue: { recordAndUpdateDurably } },
    ],
  });
  const service = runInInjectionContext(injector, () => new TaskTrashService());
  return {
    service,
    get current() { return current; },
    setProject: project => { current = project; },
    setGlobalTasks: tasks => { globalTasks = tasks; },
    recordAndUpdateDurably,
    parkingDelete,
    clearLocalTombstones,
  };
}

describe('TaskTrashService delete-chain boundaries', () => {
  it('rejects every single-delete operation for a task outside the active project', async () => {
    const harness = createHarness();
    const local = createTask({ id: 'local' });
    const foreignDeleted = createTask({
      id: 'foreign',
      deletedAt: '2026-01-02T00:00:00.000Z',
      deletedMeta: { parentId: null, stage: 1, order: 0, rank: 1000, x: 0, y: 0, parkingMeta: null },
      stage: null,
    });
    harness.setProject(createProject([local]));
    harness.setGlobalTasks([foreignDeleted]);

    const soft = await harness.service.deleteTaskDurably('foreign');
    const permanent = await harness.service.permanentlyDeleteTaskDurably('foreign');
    const restore = await harness.service.restoreTaskDurably('foreign');

    expect(soft.saved).toBe(false);
    expect(soft.deletedTaskIds.size).toBe(0);
    expect(permanent.saved).toBe(false);
    expect(permanent.deletedTaskIds.size).toBe(0);
    expect(restore.saved).toBe(false);
    expect(restore.restoredTaskIds.size).toBe(0);
    expect(harness.recordAndUpdateDurably).not.toHaveBeenCalled();
    expect(harness.parkingDelete).not.toHaveBeenCalled();
    expect(harness.clearLocalTombstones).not.toHaveBeenCalled();
    expect(harness.current?.tasks).toEqual([local]);
  });

  it('does not rewrite an already trashed descendant when deleting its ancestor', async () => {
    const harness = createHarness();
    const deletedConnections = [{ id: 'child-old-edge', source: 'child', target: 'outside' }];
    const root = createTask({ id: 'root' });
    const child = createTask({
      id: 'child',
      parentId: 'root',
      deletedAt: '2026-01-02T00:00:00.000Z',
      deletedMeta: { parentId: 'root', stage: 3, order: 7, rank: 700, x: 20, y: 30, parkingMeta: null },
      deletedConnections,
      stage: null,
    });
    harness.setProject(createProject([root, child]));

    const result = await harness.service.deleteTaskDurably('root');

    expect(result.saved).toBe(true);
    expect(result.deletedTaskIds).toEqual(new Set(['root']));
    expect(harness.current?.tasks.find(task => task.id === 'child')).toEqual(child);
    expect(harness.current?.tasks.find(task => task.id === 'child')?.deletedMeta).toEqual(child.deletedMeta);
  });

  it('does not touch an already trashed child during keepChildren promotion', async () => {
    const harness = createHarness();
    const root = createTask({ id: 'root' });
    const trashedChild = createTask({
      id: 'trashed-child',
      parentId: 'root',
      stage: null,
      deletedAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      deletedMeta: { parentId: 'root', stage: 2, order: 4, rank: 400, x: 8, y: 9, parkingMeta: null },
    });
    const activeChild = createTask({ id: 'active-child', parentId: 'root', stage: 2 });
    harness.setProject(createProject([root, trashedChild, activeChild]));

    const deleted = await harness.service.deleteTaskDurably('root', true);

    expect(deleted.saved).toBe(true);
    expect(harness.current?.tasks.find(task => task.id === 'trashed-child')).toEqual(trashedChild);
    expect(harness.current?.tasks.find(task => task.id === 'active-child')?.parentId).toBeNull();
  });
  it('keeps legacy parent-child edge bytes across keepChildren delete/restore (legacy ambiguity OPEN)', async () => {
    const harness = createHarness();
    const root = createTask({ id: 'root' });
    const child = createTask({ id: 'child', parentId: 'root', stage: 2 });
    const other = createTask({ id: 'other', parentId: null });
    const legacyEdge = { id: 'root-child-shadow', source: 'root', target: 'child', title: 'legacy edge' };
    const project = createProject([root, child, other]);
    project.connections = [legacyEdge];
    harness.setProject(project);

    const deleted = await harness.service.deleteTaskDurably('root', true);
    expect(deleted.saved).toBe(true);
    expect(harness.current?.tasks.find(task => task.id === 'child')?.parentId).toBeNull();
    expect(harness.current?.tasks.find(task => task.id === 'root')?.deletedConnections).toContainEqual(legacyEdge);

    harness.setProject({
      ...harness.current!,
      tasks: harness.current!.tasks.map(task => task.id === 'child' ? { ...task, parentId: 'other' } : task),
    });
    const restored = await harness.service.restoreTaskDurably('root');

    expect(restored.saved).toBe(true);
    expect(harness.current?.connections).toContainEqual(legacyEdge);
  });

  it('preserves a legitimate cross-tree edge when the child is later reparented', async () => {
    const harness = createHarness();
    const root = createTask({ id: 'root' });
    const child = createTask({ id: 'child', parentId: 'other', stage: 2 });
    const other = createTask({ id: 'other' });
    const laterParent = createTask({ id: 'later-parent' });
    const project = createProject([root, child, other, laterParent]);
    project.connections = [{ id: 'root-child-cross-tree', source: 'root', target: 'child' }];
    harness.setProject(project);

    const deleted = await harness.service.deleteTaskDurably('root', true);
    expect(deleted.saved).toBe(true);
    harness.setProject({
      ...harness.current!,
      tasks: harness.current!.tasks.map(task => task.id === 'child' ? { ...task, parentId: 'later-parent' } : task),
    });
    const restored = await harness.service.restoreTaskDurably('root');

    expect(restored.saved).toBe(true);
    expect(restored.restoredConnectionIds).toContain('root-child-cross-tree');
    expect(harness.current?.connections.map(connection => connection.id)).toContain('root-child-cross-tree');
  });
});