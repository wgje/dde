import { describe, expect, it } from 'vitest';

import type { Connection, Project, Task } from '../models';
import type { ProjectPayload, ProjectSaveWritePlan } from './action-queue.types';
import { rebaseFrozenProjectMirror } from './project-save-frozen-replay-rebase';

const PROJECT_ID = 'project-1';
const ROOT_TASK = '11111111-1111-4111-8111-111111111111';
const CHILD_TASK = '22222222-2222-4222-8222-222222222222';
const CONNECTION_ID = '44444444-4444-4444-8444-444444444444';

function createTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    title: `Task ${overrides.id}`,
    content: '',
    stage: 1,
    parentId: null,
    order: 0,
    rank: 500,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: '2026-12-12T00:00:00.000Z',
    displayId: '1',
    ...overrides,
  } as Task;
}

function createConnection(overrides: Partial<Connection> & { id: string }): Connection {
  return {
    source: ROOT_TASK,
    target: CHILD_TASK,
    projectId: PROJECT_ID,
    createdDate: '2026-12-12T00:00:00.000Z',
    ...overrides,
  } as Connection;
}

function createProject(tasks: Task[], connections: Connection[] = []): Project {
  return {
    id: PROJECT_ID,
    name: 'Project 1',
    description: '',
    createdDate: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    version: 1,
    tasks,
    connections,
  };
}

function createPlan(overrides: Partial<ProjectSaveWritePlan> = {}): ProjectSaveWritePlan {
  return {
    taskUpsertIds: [ROOT_TASK, CHILD_TASK],
    taskDeleteIds: [],
    connectionUpsertIds: [],
    connectionDeleteIds: [],
    taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert', [CHILD_TASK]: 'task_full_upsert' },
    ...overrides,
  };
}

function createPayload(project: Project, plan: ProjectSaveWritePlan, taskIdsToDelete: string[] = []): ProjectPayload {
  return {
    project,
    sourceUserId: 'user-1',
    taskIdsToDelete,
    taskDeleteBaseUpdatedAtMap: {},
    writePlan: plan,
  };
}

describe('frozen project mirror replay rebase', () => {
  it('replaces a pre-delete snapshot with the authoritative restored structure and keeps the body edit', () => {
    const frozenProject = createProject([
      createTask({ id: ROOT_TASK, structureRevision: '5' }),
      createTask({ id: CHILD_TASK, parentId: ROOT_TASK, structureRevision: '3' }),
    ]);
    const authoritative = createProject([
      createTask({ id: ROOT_TASK, structureRevision: '7', updatedAt: '2026-12-12T00:10:00.000Z' }),
      createTask({
        id: CHILD_TASK,
        parentId: ROOT_TASK,
        structureRevision: '5',
        content: 'edited while the structure was settling',
        updatedAt: '2026-12-12T00:09:00.000Z',
      }),
    ]);

    const result = rebaseFrozenProjectMirror({
      payload: createPayload(frozenProject, createPlan()),
      authoritative,
    });

    expect(result.rebasedTaskIds.sort()).toEqual([ROOT_TASK, CHILD_TASK].sort());
    const rebasedChild = result.payload.project.tasks.find(task => task.id === CHILD_TASK);
    expect(rebasedChild?.content).toBe('edited while the structure was settling');
    expect(result.payload.writePlan?.taskUpsertIds.sort()).toEqual([ROOT_TASK, CHILD_TASK].sort());
    expect(result.payload.writePlan?.taskDeleteIds).toEqual([]);
    expect(result.rebaseKey).toContain(CHILD_TASK);
  });

  it('drops a stale tombstone when the authoritative task was restored', () => {
    const frozenProject = createProject([
      createTask({ id: ROOT_TASK, deletedAt: '2026-12-12T00:05:00.000Z', structureRevision: '5' }),
      createTask({ id: CHILD_TASK, parentId: null, structureRevision: '4' }),
    ]);
    const authoritative = createProject([
      createTask({ id: ROOT_TASK, structureRevision: '7' }),
      createTask({ id: CHILD_TASK, parentId: ROOT_TASK, structureRevision: '6' }),
    ]);

    const result = rebaseFrozenProjectMirror({
      payload: createPayload(
        frozenProject,
        createPlan({ taskUpsertIds: [CHILD_TASK], taskDeleteIds: [ROOT_TASK], taskWriteIntents: { [CHILD_TASK]: 'task_full_upsert' } }),
        [ROOT_TASK],
      ),
      authoritative,
    });

    expect(result.payload.writePlan?.taskDeleteIds).toEqual([]);
    expect(result.payload.taskIdsToDelete).toEqual([]);
    expect(result.payload.writePlan?.taskUpsertIds.sort()).toEqual([ROOT_TASK, CHILD_TASK].sort());
    expect(result.payload.project.tasks.find(task => task.id === ROOT_TASK)?.deletedAt).toBeFalsy();
  });

  it('keeps the queued delete baseline instead of extending delete permission to the current row', () => {
    const frozenProject = createProject([
      createTask({ id: ROOT_TASK, deletedAt: '2026-12-12T00:05:00.000Z', structureRevision: '5' }),
    ]);
    const authoritative = createProject([
      createTask({ id: ROOT_TASK, deletedAt: '2026-12-12T00:05:00.000Z', structureRevision: '6', updatedAt: '2026-12-12T00:06:00.000Z' }),
    ]);
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskDeleteIds: [ROOT_TASK], taskWriteIntents: {} }),
      [ROOT_TASK],
    );
    payload.taskDeleteBaseUpdatedAtMap = { [ROOT_TASK]: '2026-12-12T00:04:00.000Z' };

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload.writePlan?.taskDeleteIds).toEqual([ROOT_TASK]);
    // 基线保持入队的 00:04；若改写成权威 00:06，就把旧删除授权扩展到入队后的远端变更。
    expect(result.payload.taskDeleteBaseUpdatedAtMap).toEqual({ [ROOT_TASK]: '2026-12-12T00:04:00.000Z' });
  });

  it('keeps an explicit task delete when the frozen payload has no row', () => {
    const frozenProject = createProject([]);
    const authoritative = createProject([createTask({ id: ROOT_TASK, structureRevision: '7' })]);
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskDeleteIds: [ROOT_TASK], taskWriteIntents: {} }),
      [ROOT_TASK],
    );
    payload.taskDeleteBaseUpdatedAtMap = { [ROOT_TASK]: '2026-12-12T00:04:00.000Z' };

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload.writePlan?.taskDeleteIds).toEqual([ROOT_TASK]);
    expect(result.payload.writePlan?.taskUpsertIds).toEqual([]);
    expect(result.payload.project.tasks).toEqual([]);
    expect(result.rebasedTaskIds).toEqual([]);
  });

  it('keeps an explicit connection delete when the frozen payload has no row', () => {
    const frozenProject = createProject([createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })]);
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const payload = createPayload(
      frozenProject,
      createPlan({
        taskUpsertIds: [],
        taskWriteIntents: {},
        connectionUpsertIds: [],
        connectionDeleteIds: [CONNECTION_ID],
      }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload.writePlan?.connectionDeleteIds).toEqual([CONNECTION_ID]);
    expect(result.payload.writePlan?.connectionUpsertIds).toEqual([]);
  });

  it('rebases a newer body-only edit when the structure revision is unchanged', () => {
    const frozen = createProject([createTask({
      id: ROOT_TASK, structureRevision: '7', updatedAt: '2026-12-12T00:10:00.000Z', content: 'old',
    })]);
    const authoritative = createProject([createTask({
      id: ROOT_TASK, structureRevision: '7', updatedAt: '2026-12-12T00:12:00.000Z', content: 'new',
    })]);
    const payload = createPayload(
      frozen,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.rebasedTaskIds).toEqual([ROOT_TASK]);
    expect(result.payload.project.tasks[0]?.content).toBe('new');
  });

  it('rebases a newer dock-only edit when the structure revision is unchanged', () => {
    const frozen = createProject([createTask({
      id: ROOT_TASK, structureRevision: '7', updatedAt: '2026-12-12T00:10:00.000Z', expected_minutes: 15,
    })]);
    const authoritative = createProject([createTask({
      id: ROOT_TASK, structureRevision: '7', updatedAt: '2026-12-12T00:12:00.000Z', expected_minutes: 30,
    })]);
    const payload = createPayload(
      frozen,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.rebasedTaskIds).toEqual([ROOT_TASK]);
    expect(result.payload.project.tasks[0]?.expected_minutes).toBe(30);
  });

  it('keeps a newer frozen body-only edit over an older store row', () => {
    const frozen = createProject([createTask({
      id: ROOT_TASK, structureRevision: '7', updatedAt: '2026-12-12T00:12:00.000Z', content: 'frozen',
    })]);
    const authoritative = createProject([createTask({
      id: ROOT_TASK, structureRevision: '7', updatedAt: '2026-12-12T00:10:00.000Z', content: 'store',
    })]);
    const payload = createPayload(
      frozen,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload).toBe(payload);
    expect(result.rebasedTaskIds).toEqual([]);
  });

  it('changes the rebase key when planning fields differ at the same revision', () => {
    const frozen = createProject([createTask({ id: ROOT_TASK, structureRevision: '5' })]);
    const payload = createPayload(
      frozen,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );
    const first = rebaseFrozenProjectMirror({
      payload,
      authoritative: createProject([createTask({ id: ROOT_TASK, structureRevision: '7', expected_minutes: 15 })]),
    });
    const second = rebaseFrozenProjectMirror({
      payload,
      authoritative: createProject([createTask({ id: ROOT_TASK, structureRevision: '7', expected_minutes: 30 })]),
    });

    expect(first.rebaseKey).not.toBe(second.rebaseKey);
  });

  it('drops a connection delete that the authoritative state no longer holds', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK, parentId: ROOT_TASK })],
      [createConnection({ id: CONNECTION_ID, deletedAt: '2026-12-12T00:05:00.000Z', updatedAt: '2026-12-12T00:05:00.000Z' })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK, parentId: ROOT_TASK })],
      [createConnection({ id: CONNECTION_ID, updatedAt: '2026-12-12T00:09:00.000Z' })],
    );

    const result = rebaseFrozenProjectMirror({
      payload: createPayload(
        frozenProject,
        createPlan({ connectionDeleteIds: [CONNECTION_ID], connectionUpsertIds: [] }),
      ),
      authoritative,
    });

    expect(result.payload.writePlan?.connectionDeleteIds).toEqual([]);
    expect(result.payload.writePlan?.connectionUpsertIds).toEqual([CONNECTION_ID]);
    expect(result.rebasedConnectionIds).toEqual([CONNECTION_ID]);
  });

  it('keeps a frozen upsert when the current store has no row (absence is unproven)', () => {
    const frozenProject = createProject([createTask({ id: ROOT_TASK, structureRevision: '5' })]);
    const authoritative = createProject([]);

    const result = rebaseFrozenProjectMirror({
      payload: createPayload(
        frozenProject,
        createPlan({ taskUpsertIds: [ROOT_TASK], taskDeleteIds: [], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
      ),
      authoritative,
    });

    expect(result.rebasedTaskIds).toEqual([]);
    expect(result.payload.project.tasks.map(task => task.id)).toEqual([ROOT_TASK]);
    expect(result.payload.writePlan?.taskUpsertIds).toEqual([ROOT_TASK]);
  });

  it('leaves an already-current payload untouched', () => {
    const project = createProject([
      createTask({ id: ROOT_TASK, structureRevision: '5' }),
      createTask({ id: CHILD_TASK, parentId: ROOT_TASK, structureRevision: '3' }),
    ]);
    const payload = createPayload(project, createPlan());

    const result = rebaseFrozenProjectMirror({ payload, authoritative: project });

    expect(result.payload).toBe(payload);
    expect(result.rebasedTaskIds).toEqual([]);
    expect(result.rebasedConnectionIds).toEqual([]);
  });

  it('produces a stable rebase key for the same authoritative state', () => {
    const frozenProject = createProject([createTask({ id: ROOT_TASK, structureRevision: '5' })]);
    const authoritative = createProject([createTask({ id: ROOT_TASK, structureRevision: '7' })]);
    const payload = createPayload(frozenProject, createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }));

    const first = rebaseFrozenProjectMirror({ payload, authoritative });
    const second = rebaseFrozenProjectMirror({ payload, authoritative });
    const changed = rebaseFrozenProjectMirror({
      payload,
      authoritative: createProject([createTask({ id: ROOT_TASK, structureRevision: '8' })]),
    });

    expect(first.rebaseKey).toBe(second.rebaseKey);
    expect(first.rebaseKey).not.toBe(changed.rebaseKey);
  });
  it('changes the rebase key for a same-timestamp body change so the frozen operation id is never reused', () => {
    const frozen = createProject([createTask({ id: ROOT_TASK, structureRevision: '5' })]);
    const payload = createPayload(
      frozen,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );
    const first = rebaseFrozenProjectMirror({
      payload,
      authoritative: createProject([createTask({
        id: ROOT_TASK, structureRevision: '7', updatedAt: '2026-12-12T00:10:00.000Z', content: 'v1',
      })]),
    });
    const second = rebaseFrozenProjectMirror({
      payload,
      authoritative: createProject([createTask({
        id: ROOT_TASK, structureRevision: '7', updatedAt: '2026-12-12T00:10:00.000Z', content: 'v2',
      })]),
    });

    expect(first.rebaseKey).not.toBe(second.rebaseKey);
  });

  it('keeps a truly unchanged child untouched and never invents deletes', () => {
    const child = createTask({ id: CHILD_TASK, parentId: ROOT_TASK, structureRevision: '6' });
    const frozen = createProject([
      createTask({ id: ROOT_TASK, structureRevision: '5', deletedAt: '2026-12-12T00:05:00.000Z' }),
      child,
    ]);
    const authoritative = createProject([
      createTask({ id: ROOT_TASK, structureRevision: '7' }),
      child,
    ]);
    const payload = createPayload(
      frozen,
      createPlan({ taskUpsertIds: [CHILD_TASK], taskDeleteIds: [ROOT_TASK], taskWriteIntents: { [CHILD_TASK]: 'task_full_upsert' } }),
      [ROOT_TASK],
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload.project.tasks).toContain(child);
    expect(result.rebasedTaskIds).toEqual([ROOT_TASK]);
    expect(result.payload.writePlan?.taskDeleteIds).not.toContain(CHILD_TASK);
  });

  it('never invents a task delete when a stale upsert meets an authoritative tombstone', () => {
    const frozenProject = createProject([createTask({ id: ROOT_TASK, structureRevision: '5' })]);
    const authoritative = createProject([
      createTask({ id: ROOT_TASK, deletedAt: '2026-12-12T00:08:00.000Z', structureRevision: '7' }),
    ]);

    const result = rebaseFrozenProjectMirror({
      payload: createPayload(
        frozenProject,
        createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
      ),
      authoritative,
    });

    expect(result.rebasedTaskIds).toEqual([ROOT_TASK]);
    expect(result.payload.writePlan?.taskDeleteIds).toEqual([]);
    expect(result.payload.taskIdsToDelete).toEqual([]);
    expect(result.payload.writePlan?.taskUpsertIds).toEqual([]);
    expect(result.payload.project.tasks.find(task => task.id === ROOT_TASK)).toBeUndefined();
    expect(result.rebaseKey).toContain(ROOT_TASK);
  });

  it('never invents a connection delete when a stale upsert meets an authoritative tombstone', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK, parentId: ROOT_TASK })],
      [createConnection({ id: CONNECTION_ID })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK, parentId: ROOT_TASK })],
      [createConnection({ id: CONNECTION_ID, deletedAt: '2026-12-12T00:08:00.000Z' })],
    );

    const result = rebaseFrozenProjectMirror({
      payload: createPayload(frozenProject, createPlan({
        taskUpsertIds: [],
        taskWriteIntents: {},
        connectionUpsertIds: [CONNECTION_ID],
      })),
      authoritative,
    });

    expect(result.rebasedConnectionIds).toEqual([CONNECTION_ID]);
    expect(result.payload.writePlan?.connectionDeleteIds).toEqual([]);
    expect(result.payload.writePlan?.connectionUpsertIds).toEqual([]);
    expect(result.payload.project.connections.find(connection => connection.id === CONNECTION_ID)).toBeUndefined();
  });

  it('keeps a frozen connection when the current store has no row (absence is unproven)', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK, parentId: ROOT_TASK })],
      [createConnection({ id: CONNECTION_ID })],
    );
    const authoritative = createProject([createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK, parentId: ROOT_TASK })]);

    const result = rebaseFrozenProjectMirror({
      payload: createPayload(frozenProject, createPlan({
        taskUpsertIds: [],
        taskWriteIntents: {},
        connectionUpsertIds: [CONNECTION_ID],
      })),
      authoritative,
    });

    expect(result.rebasedConnectionIds).toEqual([]);
    expect(result.unprovenConnectionIds).toEqual([CONNECTION_ID]);
    expect(result.payload.writePlan?.connectionUpsertIds).toEqual([CONNECTION_ID]);
    expect(result.payload.project.connections.map(connection => connection.id)).toEqual([CONNECTION_ID]);
  });

  it('keeps a timestamped frozen connection when the current store has no row', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK, parentId: ROOT_TASK })],
      [createConnection({ id: CONNECTION_ID, updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const authoritative = createProject([createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK, parentId: ROOT_TASK })]);

    const result = rebaseFrozenProjectMirror({
      payload: createPayload(frozenProject, createPlan({
        taskUpsertIds: [],
        taskWriteIntents: {},
        connectionUpsertIds: [CONNECTION_ID],
      })),
      authoritative,
    });

    expect(result.rebasedConnectionIds).toEqual([]);
    expect(result.unprovenConnectionIds).toEqual([]);
    expect(result.payload.project.connections.map(connection => connection.id)).toEqual([CONNECTION_ID]);
  });

  it('keeps delete-only rebase keys stable and independent of input order', () => {
    const deletedRoot = createTask({ id: ROOT_TASK, deletedAt: '2026-12-12T00:05:00.000Z', structureRevision: '5' });
    const deletedChild = createTask({ id: CHILD_TASK, deletedAt: '2026-12-12T00:05:00.000Z', structureRevision: '5' });
    const authoritative = createProject([
      createTask({ id: ROOT_TASK, deletedAt: '2026-12-12T00:05:00.000Z', structureRevision: '7' }),
      createTask({ id: CHILD_TASK, deletedAt: '2026-12-12T00:05:00.000Z', structureRevision: '7' }),
    ]);
    const plan = createPlan({ taskUpsertIds: [], taskDeleteIds: [ROOT_TASK, CHILD_TASK], taskWriteIntents: {} });

    const first = rebaseFrozenProjectMirror({
      payload: createPayload(createProject([deletedRoot, deletedChild]), plan, [ROOT_TASK, CHILD_TASK]),
      authoritative,
    });
    const second = rebaseFrozenProjectMirror({
      payload: createPayload(
        createProject([deletedChild, deletedRoot]),
        { ...plan, taskDeleteIds: [CHILD_TASK, ROOT_TASK] },
        [CHILD_TASK, ROOT_TASK],
      ),
      authoritative,
    });

    expect(first.rebaseKey).toBe(second.rebaseKey);
    expect(first.rebaseKey).toContain(`task-delete:${ROOT_TASK}`);
    expect(first.rebaseKey).toContain(`task-delete:${CHILD_TASK}`);
  });

  it('matches mixed-case ids case-insensitively without rewriting persisted id text', () => {
    const upperId = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const lowerId = upperId.toLowerCase();
    const frozenProject = createProject([createTask({ id: upperId, structureRevision: '5' })]);
    const authoritative = createProject([createTask({ id: lowerId, structureRevision: '7' })]);
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [upperId], taskWriteIntents: { [upperId]: 'task_full_upsert' } }),
    );
    payload.taskDeleteBaseUpdatedAtMap = { [upperId]: '2026-12-12T00:04:00.000Z' };

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.rebasedTaskIds).toEqual([lowerId]);
    expect(result.payload.writePlan?.taskUpsertIds).toEqual([upperId]);
    expect(result.payload.writePlan?.taskWriteIntents).toEqual({ [upperId]: 'task_full_upsert' });
    expect(result.payload.project.tasks.map(task => task.id)).toEqual([upperId]);
    expect(result.payload.taskDeleteBaseUpdatedAtMap).toEqual({ [upperId]: '2026-12-12T00:04:00.000Z' });
  });
  it('does not replace a newer frozen row with an older store row', () => {
    const frozenProject = createProject([createTask({ id: ROOT_TASK, structureRevision: '7', parentId: null })]);
    const authoritative = createProject([createTask({ id: ROOT_TASK, structureRevision: '5', parentId: ROOT_TASK })]);
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload).toBe(payload);
    expect(result.rebasedTaskIds).toEqual([]);
    expect(result.payload.project.tasks[0]?.parentId).toBeNull();
  });

  it('does not drop an upsert when the store tombstone is older than the frozen row', () => {
    const frozenProject = createProject([createTask({ id: ROOT_TASK, structureRevision: '7' })]);
    const authoritative = createProject([
      createTask({ id: ROOT_TASK, structureRevision: '5', deletedAt: '2026-12-12T00:05:00.000Z' }),
    ]);
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload).toBe(payload);
    expect(result.payload.writePlan?.taskUpsertIds).toEqual([ROOT_TASK]);
    expect(result.payload.project.tasks[0]?.deletedAt).toBeUndefined();
  });

  it('treats equal structure revisions as ambiguous and keeps the durable payload', () => {
    const frozenProject = createProject([createTask({ id: ROOT_TASK, structureRevision: '7', parentId: null })]);
    const authoritative = createProject([createTask({ id: ROOT_TASK, structureRevision: '7', parentId: ROOT_TASK })]);
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload).toBe(payload);
    expect(result.rebasedTaskIds).toEqual([]);
  });

  it('falls back to updatedAt when structure revisions are unavailable', () => {
    const frozenProject = createProject([createTask({
      id: ROOT_TASK, parentId: null, updatedAt: '2026-12-12T00:10:00.000Z',
    })]);
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );

    const older = rebaseFrozenProjectMirror({
      payload,
      authoritative: createProject([createTask({
        id: ROOT_TASK, parentId: ROOT_TASK, updatedAt: '2026-12-12T00:05:00.000Z',
      })]),
    });
    const newer = rebaseFrozenProjectMirror({
      payload,
      authoritative: createProject([createTask({
        id: ROOT_TASK, parentId: ROOT_TASK, updatedAt: '2026-12-12T00:11:00.000Z',
      })]),
    });

    expect(older.payload).toBe(payload);
    expect(older.rebasedTaskIds).toEqual([]);
    expect(newer.rebasedTaskIds).toEqual([ROOT_TASK]);
    expect(newer.payload.project.tasks[0]?.parentId).toBe(ROOT_TASK);
  });

  it('keeps an untimed frozen row when the current row is also untimed', () => {
    const frozenProject = createProject([createTask({ id: ROOT_TASK, parentId: null })]);
    const authoritative = createProject([createTask({ id: ROOT_TASK, parentId: ROOT_TASK })]);
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [ROOT_TASK], taskWriteIntents: { [ROOT_TASK]: 'task_full_upsert' } }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload).toBe(payload);
    expect(result.rebasedTaskIds).toEqual([]);
  });

  it('does not replace a newer frozen connection with an older store row', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: ROOT_TASK, target: CHILD_TASK, updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: CHILD_TASK, target: ROOT_TASK, updatedAt: '2026-12-12T00:05:00.000Z' })],
    );
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskWriteIntents: {}, connectionUpsertIds: [CONNECTION_ID] }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload).toBe(payload);
    expect(result.rebasedConnectionIds).toEqual([]);
  });
  it('defers an equal-timestamp connection topology change', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: ROOT_TASK, target: CHILD_TASK, updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: CHILD_TASK, target: ROOT_TASK, updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskWriteIntents: {}, connectionUpsertIds: [CONNECTION_ID] }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload).toBe(payload);
    expect(result.unprovenConnectionIds).toEqual([CONNECTION_ID]);
  });

  it('defers a connection topology change whose timestamps are within the server stale grace', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: ROOT_TASK, target: CHILD_TASK, updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: CHILD_TASK, target: ROOT_TASK, updatedAt: '2026-12-12T00:10:00.500Z' })],
    );
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskWriteIntents: {}, connectionUpsertIds: [CONNECTION_ID] }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.unprovenConnectionIds).toEqual([CONNECTION_ID]);
  });

  it('defers an untimed connection topology change', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: ROOT_TASK, target: CHILD_TASK })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: CHILD_TASK, target: ROOT_TASK })],
    );
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskWriteIntents: {}, connectionUpsertIds: [CONNECTION_ID] }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.unprovenConnectionIds).toEqual([CONNECTION_ID]);
  });

  it('rebases an untimed frozen connection to a timed current row', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: ROOT_TASK, target: CHILD_TASK })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: CHILD_TASK, target: ROOT_TASK, updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskWriteIntents: {}, connectionUpsertIds: [CONNECTION_ID] }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.unprovenConnectionIds).toEqual([]);
    expect(result.rebasedConnectionIds).toEqual([CONNECTION_ID]);
    expect(result.payload.project.connections[0]?.source).toBe(CHILD_TASK);
  });

  it('keeps a timed frozen connection when the current row is untimed', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: ROOT_TASK, target: CHILD_TASK, updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, source: CHILD_TASK, target: ROOT_TASK })],
    );
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskWriteIntents: {}, connectionUpsertIds: [CONNECTION_ID] }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.payload).toBe(payload);
    expect(result.unprovenConnectionIds).toEqual([]);
  });

  it('allows text-only connection changes with equal timestamps and identical topology', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, title: 'old', updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, title: 'new', updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskWriteIntents: {}, connectionUpsertIds: [CONNECTION_ID] }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.unprovenConnectionIds).toEqual([]);
    expect(result.payload.project.connections[0]?.title).toBe('old');
  });

  it('defers a durable connection restore that is newer than the current tombstone', () => {
    const frozenProject = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, updatedAt: '2026-12-12T00:10:00.000Z' })],
    );
    const authoritative = createProject(
      [createTask({ id: ROOT_TASK }), createTask({ id: CHILD_TASK })],
      [createConnection({ id: CONNECTION_ID, deletedAt: '2026-12-12T00:05:00.000Z' })],
    );
    const payload = createPayload(
      frozenProject,
      createPlan({ taskUpsertIds: [], taskWriteIntents: {}, connectionUpsertIds: [CONNECTION_ID] }),
    );

    const result = rebaseFrozenProjectMirror({ payload, authoritative });

    expect(result.unprovenConnectionIds).toEqual([CONNECTION_ID]);
  });
});
