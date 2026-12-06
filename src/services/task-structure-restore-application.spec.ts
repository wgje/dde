import { describe, expect, it } from 'vitest';
import type { Connection, Project } from '../models';
import { createConnection, createProject, createTask } from './task-record-tracking.service.spec-helpers';
import { applyTaskStructureRestorePlanToProject } from './task-structure-restore-application';
import type { TaskStructureRestorePlan } from './task-structure-keep-children-plan';

const deletedAt = '2026-12-07T10:00:00.000Z';

function fixture(): {
  project: Project;
  plan: TaskStructureRestorePlan;
  rootId: string;
  childId: string;
  connectionId: string;
} {
  const rootId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const connectionId = crypto.randomUUID();
  const root = createTask({
    id: rootId, parentId: null, stage: null, order: 0, rank: 10000,
    x: 0, y: 0, deletedAt, title: 'root', content: 'root body edited after delete',
    structureRevision: '3',
  });
  const child = createTask({
    id: childId, parentId: null, stage: 1, order: 1, rank: 20000, x: 10, y: 20,
    content: 'child body edited', structureRevision: '2',
  });
  const connection: Connection = createConnection({
    id: connectionId, source: rootId, target: childId, deletedAt, updatedAt: deletedAt,
    title: 'keep me', description: 'keep this description',
  });
  const project = createProject({ id: crypto.randomUUID(), tasks: [root, child], connections: [connection] });
  const plan: TaskStructureRestorePlan = {
    version: 1,
    kind: 'keep-children-restore',
    projectId: project.id,
    deletedTaskId: rootId,
    operationId: crypto.randomUUID(),
    members: [
      {
        taskId: rootId,
        pre: { parentId: null, stage: null, order: 0, rank: 10000, x: 0, y: 0, shortId: null, deletedAt, parkingMeta: null },
        post: { parentId: null, stage: 1, order: 0, rank: 10000, x: 0, y: 0, shortId: 'R', deletedAt: null, parkingMeta: null },
      },
      {
        taskId: childId,
        pre: { parentId: null, stage: 1, order: 1, rank: 20000, x: 10, y: 20, shortId: null, deletedAt: null, parkingMeta: null },
        post: { parentId: rootId, stage: 2, order: 1, rank: 20000, x: 10, y: 20, shortId: null, deletedAt: null, parkingMeta: null },
      },
    ],
    connectionIds: [connectionId],
    localStructureRevisions: { [rootId]: '3', [childId]: '2' },
  };
  return { project, plan, rootId, childId, connectionId };
}

describe('task structure restore application', () => {
  it('applies the exact manifest inverse while preserving content and connection metadata', () => {
    const { project, plan, rootId, childId, connectionId } = fixture();
    const result = applyTaskStructureRestorePlanToProject({
      project, plan, now: '2026-12-07T11:00:00.000Z',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.restoredTaskIds).toEqual(expect.arrayContaining([rootId, childId]));
    expect(result.restoredConnectionIds).toEqual([connectionId]);
    expect(result.project.tasks.find(task => task.id === rootId)).toMatchObject({
      parentId: null, stage: 1, deletedAt: null, shortId: 'R', content: 'root body edited after delete',
    });
    expect(result.project.tasks.find(task => task.id === childId)).toMatchObject({
      parentId: rootId, stage: 2, deletedAt: null, content: 'child body edited',
    });
    expect(result.project.connections[0]).toMatchObject({
      id: connectionId, deletedAt: null, title: 'keep me', description: 'keep this description',
    });
  });

  it('restores a wide relationship set once and preserves manifest order', () => {
    const rootId = crypto.randomUUID();
    const root = createTask({
      id: rootId, parentId: null, stage: null, order: 0, rank: 10000,
      x: 0, y: 0, deletedAt,
    });
    const children = Array.from({ length: 400 }, (_, index) => createTask({
      id: crypto.randomUUID(), parentId: rootId, stage: 2, order: index, rank: index,
      x: index, y: index,
    }));
    const connections: Connection[] = children.map(child => createConnection({
      id: crypto.randomUUID(), source: rootId, target: child.id,
      deletedAt, updatedAt: deletedAt,
    }));
    const project = createProject({
      id: crypto.randomUUID(), tasks: [root, ...children], connections,
    });
    const plan: TaskStructureRestorePlan = {
      version: 1, kind: 'keep-children-restore', projectId: project.id,
      deletedTaskId: rootId, operationId: crypto.randomUUID(),
      members: [{
        taskId: rootId,
        pre: { parentId: null, stage: null, order: 0, rank: 10000, x: 0, y: 0, shortId: null, deletedAt, parkingMeta: null },
        post: { parentId: null, stage: 1, order: 0, rank: 10000, x: 0, y: 0, shortId: null, deletedAt: null, parkingMeta: null },
      }],
      connectionIds: connections.map(connection => connection.id),
    };

    const result = applyTaskStructureRestorePlanToProject({ project, plan, now: deletedAt });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.restoredConnectionIds).toEqual(connections.map(connection => connection.id));
    expect(result.project.connections.every(connection => connection.deletedAt === null)).toBe(true);
  });

  it('refuses a stale local structural preimage without changing input rows', () => {
    const { project, plan, childId } = fixture();
    const moved = {
      ...project,
      tasks: project.tasks.map(task => task.id === childId ? { ...task, parentId: crypto.randomUUID() } : task),
    };
    const before = JSON.stringify(moved);
    const result = applyTaskStructureRestorePlanToProject({ project: moved, plan, now: deletedAt });
    expect(result).toMatchObject({ ok: false, reason: 'stale-structural-change', taskIds: [childId] });
    expect(JSON.stringify(moved)).toBe(before);
  });

  it('refuses a connection identity that no longer belongs to the deleted root', () => {
    const { project, plan, childId } = fixture();
    const unrelated = crypto.randomUUID();
    const changed = {
      ...project,
      connections: [{ ...project.connections[0], source: childId, target: unrelated }],
    };
    const result = applyTaskStructureRestorePlanToProject({ project: changed, plan, now: deletedAt });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing-connection-endpoint');
  });

  it('refuses a structural ABA even when the local values match the manifest postimage', () => {
    const { project, plan, childId } = fixture();
    const aba = {
      ...project,
      tasks: project.tasks.map(task => task.id === childId
        ? { ...task, structureRevision: '4' }
        : task),
    };
    const result = applyTaskStructureRestorePlanToProject({ project: aba, plan, now: deletedAt });
    expect(result).toMatchObject({ ok: false, reason: 'stale-structural-change', taskIds: [childId] });
  });

  it('refuses a missing plan member instead of reconstructing current topology', () => {
    const { project, plan, childId } = fixture();
    const withoutChild = { ...project, tasks: project.tasks.filter(task => task.id !== childId) };
    const result = applyTaskStructureRestorePlanToProject({ project: withoutChild, plan, now: deletedAt });
    expect(result).toMatchObject({ ok: false, reason: 'missing-plan-member', taskIds: [childId] });
  });
});
