import { describe, expect, it } from 'vitest';
import type { Connection, Project } from '../models';
import { createConnection, createProject, createTask } from './task-record-tracking.service.spec-helpers';
import { applyTaskStructureRestorePlanToProject } from './task-structure-restore-application';
import type {
  TaskStructurePlanValues,
  TaskStructureRestorePlan,
} from './task-structure-keep-children-plan';

const deletedAt = '2026-12-07T10:00:00.000Z';

type RestorePlanMutator = (plan: TaskStructureRestorePlan) => unknown;

function withMissingValue(
  plan: TaskStructureRestorePlan,
  side: 'pre' | 'post',
  field: keyof TaskStructurePlanValues,
): TaskStructureRestorePlan {
  const [first, ...rest] = plan.members;
  const values: Partial<TaskStructurePlanValues> = { ...first[side] };
  delete values[field];
  return {
    ...plan,
    members: [{ ...first, [side]: values as TaskStructurePlanValues }, ...rest],
  };
}

function withPostValues(
  plan: TaskStructureRestorePlan,
  values: Partial<TaskStructurePlanValues>,
): TaskStructureRestorePlan {
  const [first, ...rest] = plan.members;
  return { ...plan, members: [{ ...first, post: { ...first.post, ...values } }, ...rest] };
}

function withoutConnectionPreimages(plan: TaskStructureRestorePlan): TaskStructureRestorePlan {
  const legacy = { ...plan };
  delete legacy.connections;
  return legacy;
}

function withoutRevisions(plan: TaskStructureRestorePlan): TaskStructureRestorePlan {
  const legacy = { ...plan };
  delete legacy.localStructureRevisions;
  return legacy;
}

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
    connections: [{ id: connectionId, deletedAt }],
    localStructureRevisions: { [rootId]: '3', [childId]: '2' },
  };
  return { project, plan, rootId, childId, connectionId };
}

describe('task structure restore application', () => {
  const valueFields: Array<keyof TaskStructurePlanValues> = [
    'parentId', 'stage', 'order', 'rank', 'x', 'y', 'shortId', 'deletedAt', 'parkingMeta',
  ];
  const missingValueCases: Array<[string, RestorePlanMutator]> = valueFields.flatMap(field => [
    [`missing pre.${field}`, (plan: TaskStructureRestorePlan) => withMissingValue(plan, 'pre', field)],
    [`missing post.${field}`, (plan: TaskStructureRestorePlan) => withMissingValue(plan, 'post', field)],
  ]);
  const malformedCases: Array<[string, RestorePlanMutator]> = [
    ['null plan', () => null],
    ['non-object plan', () => []],
    ['null members', plan => ({ ...plan, members: null })],
    ['null connectionIds', plan => ({ ...plan, connectionIds: null })],
    ['null member', plan => ({ ...plan, members: [null] })],
    ['missing pre', plan => ({ ...plan, members: [{ ...plan.members[0], pre: undefined }] })],
    ['missing post', plan => ({ ...plan, members: [{ ...plan.members[0], post: undefined }] })],
    ['non-object pre', plan => ({ ...plan, members: [{ ...plan.members[0], pre: [] }] })],
    ['non-object post', plan => ({ ...plan, members: [{ ...plan.members[0], post: null }] })],
    ['duplicate canonical member id', plan => ({
      ...plan,
      members: [plan.members[0], { ...plan.members[1], taskId: plan.members[0].taskId.toUpperCase() }],
    })],
    ['duplicate canonical revision key', plan => ({
      ...plan,
      localStructureRevisions: {
        ...plan.localStructureRevisions,
        [plan.members[0].taskId.toUpperCase()]: '3',
      },
    })],
    ['duplicate connection preimage id', plan => {
      const otherId = crypto.randomUUID();
      return {
        ...plan,
        connectionIds: [plan.connectionIds[0], otherId],
        connections: [
          plan.connections![0],
          { id: plan.connections![0].id.toUpperCase(), deletedAt: plan.connections![0].deletedAt },
        ],
      };
    }],
    ['non-record localStructureRevisions', plan => ({ ...plan, localStructureRevisions: [] })],
    ['non-record connections', plan => ({ ...plan, connections: {} })],
    ['connection snapshot missing its post-delete state', plan => ({
      ...plan,
      connections: [{ ...plan.connections![0], pre: {} }],
    })],
    ...missingValueCases,
  ];

  it.each(malformedCases)('refuses malformed plan shape: %s', (_label, mutate) => {
    const { project, plan } = fixture();
    const before = JSON.stringify(project);
    let result: ReturnType<typeof applyTaskStructureRestorePlanToProject> | undefined;

    expect(() => {
      result = applyTaskStructureRestorePlanToProject({
        project,
        plan: mutate(plan) as TaskStructureRestorePlan,
        now: deletedAt,
      });
    }).not.toThrow();
    expect(result).toMatchObject({ ok: false, reason: 'malformed-plan' });
    expect(JSON.stringify(project)).toBe(before);
  });

  const acceptedShapeCases: Array<[string, RestorePlanMutator]> = [
    ['stage negative', plan => withPostValues(plan, { stage: -1 })],
    ['finite numeric fields', plan => withPostValues(plan, {
      order: 0.5, rank: 10000.25, x: -12.5, y: 3.75,
    })],
    ['omitted connection preimages', withoutConnectionPreimages],
    ['omitted local revisions', withoutRevisions],
  ];

  it.each(acceptedShapeCases)('accepts adapter-compatible plan shape: %s', (_label, mutate) => {
    const { project, plan } = fixture();
    const result = applyTaskStructureRestorePlanToProject({
      project,
      plan: mutate(plan) as TaskStructureRestorePlan,
      now: deletedAt,
    });
    expect(result.ok).toBe(true);
  });

  it('accepts nullable and zero structural values from the adapter contract', () => {
    const { project, plan } = fixture();
    const result = applyTaskStructureRestorePlanToProject({
      project,
      plan: withPostValues(plan, { stage: 0 }),
      now: deletedAt,
    });
    expect(result.ok).toBe(true);
  });

  it('accepts string shortId, object parkingMeta, and valid deletedAt shapes', () => {
    const { project, plan } = fixture();
    const shaped = withPostValues(plan, {
      shortId: 'restored',
      parkingMeta: { dock: 'planning' },
      deletedAt: null,
    });
    expect(applyTaskStructureRestorePlanToProject({ project, plan: shaped, now: deletedAt }).ok).toBe(true);
    expect(applyTaskStructureRestorePlanToProject({
      project,
      plan: withPostValues(plan, { stage: null }),
      now: deletedAt,
    }).ok).toBe(true);
  });

  it('accepts non-UUID test identities without tightening identity shape', () => {
    const rootId = 'task-root';
    const childId = 'task-child';
    const connectionId = 'connection-1';
    const project = createProject({
      id: 'project-1',
      tasks: [
        createTask({ id: rootId, parentId: null, stage: null, order: 0, rank: 1, x: 0, y: 0, deletedAt }),
        createTask({ id: childId, parentId: null, stage: 1, order: 1, rank: 2, x: 1, y: 2 }),
      ],
      connections: [createConnection({
        id: connectionId, source: rootId, target: childId, deletedAt,
      })],
    });
    const plan: TaskStructureRestorePlan = {
      version: 1,
      kind: 'keep-children-restore',
      projectId: project.id,
      deletedTaskId: rootId,
      operationId: 'operation-1',
      members: [
        {
          taskId: rootId,
          pre: { parentId: null, stage: null, order: 0, rank: 1, x: 0, y: 0, shortId: null, deletedAt, parkingMeta: null },
          post: { parentId: null, stage: 1, order: 0, rank: 1, x: 0, y: 0, shortId: null, deletedAt: null, parkingMeta: null },
        },
        {
          taskId: childId,
          pre: { parentId: null, stage: 1, order: 1, rank: 2, x: 1, y: 2, shortId: null, deletedAt: null, parkingMeta: null },
          post: { parentId: rootId, stage: 2, order: 1, rank: 2, x: 1, y: 2, shortId: null, deletedAt: null, parkingMeta: null },
        },
      ],
      connectionIds: [connectionId],
      connections: [{ id: connectionId, deletedAt }],
    };

    expect(applyTaskStructureRestorePlanToProject({ project, plan, now: deletedAt }).ok).toBe(true);
  });

  it('accepts zero and maximum decimal revisions from the existing contract', () => {
    const { project, plan, rootId, childId } = fixture();
    const revisions = { [rootId]: '0', [childId]: '9223372036854775807' };
    const revisionedProject = {
      ...project,
      tasks: project.tasks.map(task => ({
        ...task,
        structureRevision: revisions[task.id as keyof typeof revisions],
      })),
    };

    const result = applyTaskStructureRestorePlanToProject({
      project: revisionedProject,
      plan: { ...plan, localStructureRevisions: revisions },
      now: deletedAt,
    });
    expect(result.ok).toBe(true);
  });

  it('preserves direct-apply root self-loop behavior without asserting manifest or SQL reachability', () => {
    const { project, plan, rootId } = fixture();
    const selfLoop = createConnection({
      id: crypto.randomUUID(), source: rootId, target: rootId, deletedAt, updatedAt: deletedAt,
    });
    const withSelfLoop = { ...project, connections: [...project.connections, selfLoop] };
    const selfLoopPlan: TaskStructureRestorePlan = {
      ...plan,
      connectionIds: [...plan.connectionIds, selfLoop.id],
      connections: [...(plan.connections ?? []), { id: selfLoop.id, deletedAt }],
    };
    const before = JSON.stringify(withSelfLoop);

    const result = applyTaskStructureRestorePlanToProject({
      project: withSelfLoop,
      plan: selfLoopPlan,
      now: deletedAt,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.restoredConnectionIds).toEqual(selfLoopPlan.connectionIds);
    expect(result.project.connections.find(connection => connection.id === selfLoop.id)?.deletedAt).toBeNull();
    expect(JSON.stringify(withSelfLoop)).toBe(before);
  });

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
      id: crypto.randomUUID(), parentId: null, stage: 1, order: index, rank: index,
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
      connections: connections.map(connection => ({ id: connection.id, deletedAt: connection.deletedAt ?? null })),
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

  it('refuses an active child added under the deleted root after the delete', () => {
    const { project, plan, rootId } = fixture();
    const externalChild = createTask({
      id: crypto.randomUUID(), parentId: rootId, stage: 2, order: 5, rank: 5, x: 5, y: 5,
    });
    const withExternal = { ...project, tasks: [...project.tasks, externalChild] };
    const before = JSON.stringify(withExternal);

    const result = applyTaskStructureRestorePlanToProject({ project: withExternal, plan, now: deletedAt });

    expect(result).toMatchObject({
      ok: false, reason: 'external-child-under-deleted-root', taskIds: [externalChild.id],
    });
    expect(JSON.stringify(withExternal)).toBe(before);
  });

  it('refuses when a planned connection is already active but the manifest records a tombstone', () => {
    const { project, plan, connectionId } = fixture();
    const reactivated = { ...project, connections: [{ ...project.connections[0], deletedAt: null }] };

    const result = applyTaskStructureRestorePlanToProject({ project: reactivated, plan, now: deletedAt });

    expect(result).toMatchObject({ ok: false, reason: 'ambiguous-connection-tombstone', connectionIds: [connectionId] });
  });

  it('refuses an active incident connection added to the deleted root after the delete', () => {
    const { project, plan, rootId, childId } = fixture();
    const externalConnection = createConnection({
      id: crypto.randomUUID(), source: rootId, target: childId, updatedAt: deletedAt,
    });
    const withExternal = { ...project, connections: [...project.connections, externalConnection] };
    const before = JSON.stringify(withExternal);

    const result = applyTaskStructureRestorePlanToProject({ project: withExternal, plan, now: deletedAt });

    expect(result).toMatchObject({
      ok: false, reason: 'external-connection-on-deleted-root', connectionIds: [externalConnection.id],
    });
    expect(JSON.stringify(withExternal)).toBe(before);
  });

  it('keeps a historical pre-delete tombstone tombstoned on restore', () => {
    const { project, plan, rootId, childId, connectionId } = fixture();
    const historical = '2026-12-06T00:00:00.000Z';
    const v3Plan: TaskStructureRestorePlan = {
      ...plan,
      connections: [{
        id: connectionId,
        deletedAt,
        post: { projectId: project.id, source: rootId, target: childId, title: 'keep me', description: 'keep this description', updatedAt: deletedAt, deletedAt, identityVersion: null },
        pre: { projectId: project.id, source: rootId, target: childId, title: 'keep me', description: 'keep this description', updatedAt: historical, deletedAt: historical, identityVersion: null },
      }],
    };
    const result = applyTaskStructureRestorePlanToProject({ project, plan: v3Plan, now: '2026-12-07T11:00:00.000Z' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.connections.find(connection => connection.id === connectionId)?.deletedAt).toBe(historical);
  });

  it('refuses a restore when the local connection postimage diverged from the server snapshot', () => {
    const { project, plan, rootId, childId, connectionId } = fixture();
    const v3Plan: TaskStructureRestorePlan = {
      ...plan,
      connections: [{
        id: connectionId,
        deletedAt,
        post: { projectId: project.id, source: rootId, target: childId, title: 'server title', description: 'keep this description', updatedAt: deletedAt, deletedAt, identityVersion: null },
        pre: { projectId: project.id, source: rootId, target: childId, title: 'keep me', description: 'keep this description', updatedAt: '2026-12-06T00:00:00.000Z', deletedAt: null, identityVersion: null },
      }],
    };
    const result = applyTaskStructureRestorePlanToProject({ project, plan: v3Plan, now: '2026-12-07T11:00:00.000Z' });
    expect(result).toMatchObject({ ok: false, reason: 'connection-postimage-mismatch', connectionIds: [connectionId] });
  });
});
