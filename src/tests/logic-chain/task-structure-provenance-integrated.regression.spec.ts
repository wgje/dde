import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '../../models';
import { TombstoneService } from '../../core-bridge';
import { AuthService } from '../../services/auth.service';
import { LayoutService } from '../../services/layout.service';
import { LoggerService } from '../../services/logger.service';
import { ParkingService } from '../../services/parking.service';
import { ProjectStateService } from '../../services/project-state.service';
import { TaskRecordTrackingService } from '../../services/task-record-tracking.service';
import { TaskTrashService } from '../../services/task-trash.service';
import {
  createProject, createTask, createTaskRecordTrackingSpecHarness,
  type TaskRecordTrackingSpecHarness,
} from '../../services/task-record-tracking.service.spec-helpers';

describe('actual durable recorder -> keep-children inverse structural provenance', () => {
  let h: TaskRecordTrackingSpecHarness;
  let trash: TaskTrashService;
  let project: Project;
  let parentId: string;
  let childId: string;
  let rootId: string;
  let otherId: string;
  let clearTombstones: ReturnType<typeof vi.fn>;
  const getTask = (id: string): Task => {
    const found = project.tasks.find(task => task.id === id);
    if (!found) throw new Error(`missing fixture task ${id}`);
    return found;
  };
  beforeEach(() => {
    h = createTaskRecordTrackingSpecHarness();
    parentId = crypto.randomUUID(); childId = crypto.randomUUID();
    rootId = crypto.randomUUID(); otherId = crypto.randomUUID();
    project = createProject({ id: crypto.randomUUID(), connections: [], tasks: [
      createTask({ id: rootId, parentId: null, stage: 1, deletedAt: null }),
      createTask({ id: parentId, parentId: rootId, stage: 2, deletedAt: null }),
      createTask({ id: childId, parentId, stage: 3, deletedAt: null, content: 'original body' }),
      createTask({ id: otherId, parentId: null, stage: 1, deletedAt: null }),
    ] });
    h.mockAuthService.currentUserId.mockReturnValue(crypto.randomUUID());
    h.mockProjectState.setActiveProjectOwner(project.id);
    h.mockProjectState.activeProject.mockImplementation(() => project);
    h.mockProjectState.getProjectWithCurrentData.mockImplementation((id: string) => id === project.id ? project : undefined);
    h.mockProjectState.getProjectsWithCurrentData.mockImplementation(() => [project]);
    h.mockProjectState.getTask.mockImplementation((id: string) => getTask(id));
    h.mockProjectState.updateProjects.mockImplementation((mutate: (items: Project[]) => Project[]) => { project = mutate([project])[0]; });
    clearTombstones = vi.fn();
    const injector = Injector.create({ providers: [
      { provide: ProjectStateService, useValue: h.mockProjectState },
      { provide: TaskRecordTrackingService, useValue: h.service },
      { provide: AuthService, useValue: h.mockAuthService },
      { provide: LayoutService, useValue: h.mockLayoutService },
      { provide: LoggerService, useValue: { category: () => h.mockLoggerCategory } },
      { provide: ParkingService, useValue: { handleTaskSoftDelete: vi.fn() } },
      { provide: TombstoneService, useValue: { clearLocalTombstones: clearTombstones } },
    ] });
    trash = runInInjectionContext(injector, () => new TaskTrashService());
  });
  afterEach(() => { h.destroy(); h.restoreConsole(); vi.restoreAllMocks(); });

  const mutateChild = (patch: Partial<Task>) => h.service.recordAndUpdateDurably(current => ({
    ...current, tasks: current.tasks.map(task => task.id === childId ? { ...task, ...patch } : task),
  }));
  const deleteParent = async () => {
    expect((await trash.deleteTaskDurably(parentId, true)).saved).toBe(true);
    expect(getTask(childId).parentId).toBe(rootId);
  };

  it('control: accepts immediate inverse through both real services', async () => {
    await deleteParent();
    expect((await trash.restoreTaskDurably(parentId)).saved).toBe(true);
    expect(getTask(childId).parentId).toBe(parentId);
  });

  it('control: preserves later content-only edits while recovering structure', async () => {
    await deleteParent();
    expect(await mutateChild({ content: 'new body', updatedAt: '2026-12-06T13:00:01.000Z' })).toBe(true);
    expect((await trash.restoreTaskDurably(parentId)).saved).toBe(true);
    expect(getTask(childId).parentId).toBe(parentId);
    expect(getTask(childId).content).toBe('new body');
  });

  it('refuses a later structural A-B-A even when all current field values equal the old postimage', async () => {
    await deleteParent();
    expect(await mutateChild({ parentId: otherId, updatedAt: '2026-12-06T13:00:01.000Z' })).toBe(true);
    expect(await mutateChild({ parentId: rootId, updatedAt: '2026-12-06T13:00:02.000Z' })).toBe(true);
    const before = JSON.stringify(project);
    expect((await trash.restoreTaskDurably(parentId)).saved).toBe(false);
    expect(JSON.stringify(project)).toBe(before);
    expect(clearTombstones).not.toHaveBeenCalled();
  });

  it('retains the A-B-A refusal after reloading the serialized durable project', async () => {
    await deleteParent();
    expect(await mutateChild({ parentId: otherId })).toBe(true);
    expect(await mutateChild({ parentId: rootId })).toBe(true);
    project = JSON.parse(JSON.stringify(project)) as Project;
    const before = JSON.stringify(project);
    expect((await trash.restoreTaskDurably(parentId)).saved).toBe(false);
    expect(JSON.stringify(project)).toBe(before);
    expect(clearTombstones).not.toHaveBeenCalled();
  });
});
