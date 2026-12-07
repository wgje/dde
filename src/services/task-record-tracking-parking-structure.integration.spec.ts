import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '../models';
import {
  createProject,
  createTask,
  createTaskRecordTrackingSpecHarness,
  type TaskRecordTrackingSpecHarness,
} from './task-record-tracking.service.spec-helpers';
import { createTaskStructureToken } from './task-record-tracking-structure-token.helpers';

describe('real durable recorder parking structural identity', () => {
  let harness: TaskRecordTrackingSpecHarness;
  let project: Project;
  let tokenA: string;

  beforeEach(() => {
    harness = createTaskRecordTrackingSpecHarness();
    tokenA = createTaskStructureToken();
    project = createProject({
      tasks: [createTask({
        id: 'task-parking', structureToken: tokenA,
        parkingMeta: { state: 'parked', parkedAt: '2026-12-07T00:00:00.000Z', lastVisitedAt: null, contextSnapshot: null, reminder: null, pinned: true },
      })],
    });
    harness.mockProjectState.activeProject.mockImplementation(() => project);
    harness.mockProjectState.getProjectsWithCurrentData.mockImplementation(() => [project]);
    harness.mockProjectState.updateProjects.mockImplementation((fn: (projects: Project[]) => Project[]) => {
      const next = fn([project]);
      project = next[0];
      return next;
    });
  });

  afterEach(() => harness.destroy());

  it('rotates through parking-only A -> B -> A and does not reuse the old token', async () => {
    await expect(harness.service.recordAndUpdateDurably(current => ({
      ...current,
      tasks: current.tasks.map(task => task.id === 'task-parking'
        ? { ...task, parkingMeta: { state: 'parked', parkedAt: '2026-12-07T00:00:01.000Z', lastVisitedAt: null, contextSnapshot: null, reminder: null, pinned: false } }
        : task),
    }))).resolves.toBe(true);
    const tokenB = project.tasks[0].structureToken;
    expect(tokenB).not.toBe(tokenA);

    await expect(harness.service.recordAndUpdateDurably(current => ({
      ...current,
      tasks: current.tasks.map(task => task.id === 'task-parking'
        ? { ...task, parkingMeta: { pinned: true, parkedAt: '2026-12-07T00:00:00.000Z', lastVisitedAt: null, contextSnapshot: null, reminder: null, state: 'parked' as const } }
        : task),
    }))).resolves.toBe(true);
    expect(project.tasks[0].parkingMeta).toEqual({
      state: 'parked', parkedAt: '2026-12-07T00:00:00.000Z', lastVisitedAt: null, contextSnapshot: null, reminder: null, pinned: true,
    });
    expect(project.tasks[0].structureToken).not.toBe(tokenA);
    expect(project.tasks[0].structureToken).not.toBe(tokenB);
  });
});
