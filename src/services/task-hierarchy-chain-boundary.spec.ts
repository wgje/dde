import { describe, expect, it } from 'vitest';
import type { Connection, Task } from '../models';
import { FLOATING_TREE_CONFIG } from '../config/layout.config';
import { projectVisibleTaskHierarchy } from '../utils/task-visible-hierarchy';
import { applyTaskStructureRestorePlanToProject } from './task-structure-restore-application';
import {
  boundaryPlanMember,
  boundaryProject,
  boundaryRestorePlan,
  boundaryTask,
} from './task-hierarchy-chain-boundary.helpers';

function deletedTask(id: string, fields: Partial<Task> = {}): Task {
  return boundaryTask({
    id,
    parentId: null,
    stage: null,
    order: 0,
    rank: 10000,
    deletedAt: '2026-12-07T10:00:00.000Z',
    deletedMeta: {
      parentId: null,
      stage: 1,
      order: 0,
      rank: 10000,
      x: 0,
      y: 0,
      parkingMeta: null,
    },
    ...fields,
  });
}

function legacyConnections(rootId: string, childId: string): Connection[] {
  return [
    {
      id: 'legacy-equal-endpoints-a',
      source: rootId,
      target: childId,
      identityVersion: 1,
      title: 'legacy relation A',
      description: 'keep A',
      updatedAt: '2026-12-07T00:00:00.000Z',
    },
    {
      id: 'legacy-equal-endpoints-b',
      source: rootId,
      target: childId,
      identityVersion: 1,
      title: 'legacy relation B',
      description: 'keep B',
      updatedAt: '2026-12-07T00:00:00.000Z',
    },
  ];
}

function legacyHistoricalTombstone(rootId: string, childId: string): Connection {
  return {
    id: 'legacy-equal-endpoints-tombstone',
    source: rootId,
    target: childId,
    identityVersion: 1,
    deletedAt: '2026-12-06T00:00:00.000Z',
    title: 'historical relation',
  };
}

describe('C08/C09/C10 hierarchy and relation restore boundary', () => {
  it('keeps archived-parent descendants reachable through the real visible projection without mutating canonical rows', () => {
    const parent = boundaryTask({ id: 'archived-parent', status: 'archived', stage: 1, displayId: '1' });
    const child = boundaryTask({ id: 'child', parentId: parent.id, stage: 2, displayId: '1,a' });
    const grandchild = boundaryTask({ id: 'grandchild', parentId: child.id, stage: 3, displayId: '1,a,a' });
    const source = structuredClone([parent, child, grandchild]);

    const visible = projectVisibleTaskHierarchy([parent, child, grandchild]);
    const byId = new Map(visible.map(task => [task.id, task]));

    expect(visible.map(task => task.id)).toEqual(['child', 'grandchild']);
    expect(byId.get(child.id)).toMatchObject({ parentId: null, stage: 1 });
    expect(byId.get(grandchild.id)).toMatchObject({ parentId: child.id, stage: 2 });
    expect([parent, child, grandchild]).toEqual(source);
  });

  it('projects a visible forest with a malformed cross-project/topology ring and terminates without dropping reachable rows', () => {
    const first = boundaryTask({ id: 'ring-first', parentId: 'ring-second', stage: 1, displayId: '1' });
    const second = boundaryTask({ id: 'ring-second', parentId: 'ring-first', stage: 2, displayId: '1,a' });
    const foreignParent = boundaryTask({ id: 'foreign-parent', parentId: 'missing-project-task', stage: 1, displayId: '2' });
    const child = boundaryTask({ id: 'visible-child', parentId: foreignParent.id, stage: 2, displayId: '2,a' });
    const source = structuredClone([first, second, foreignParent, child]);

    const visible = projectVisibleTaskHierarchy([first, second, foreignParent, child]);

    expect(visible).toHaveLength(4);
    expect(visible.every(task => task.parentId === null || visible.some(
      candidate => candidate.id === task.parentId,
    ))).toBe(true);
    expect([first, second, foreignParent, child]).toEqual(source);
  });

  it('bounds a cyclic visible forest at depth100 despite the label queue growing across repeated child pushes', () => {
    const tasks: Task[] = [];
    for (let index = 0; index < FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH + 12; index++) {
      tasks.push(boundaryTask({
        id: `depth-${index}`,
        parentId: index === 0 ? `depth-${FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH + 11}` : `depth-${index - 1}`,
        stage: index + 1,
        displayId: '?',
      }));
    }

    const visible = projectVisibleTaskHierarchy(tasks);

    expect(visible).toHaveLength(tasks.length);
    expect(visible.every(task => task.parentId === null)).toBe(true);
    expect(new Set(visible.map(task => task.displayId)).size).toBe(visible.length);
  });

  it('refuses a cross-device restore whose manifest inverse would create a cycle, without changing rows or legacy relation bytes', () => {
    const root = deletedTask('root', { title: 'root edited after delete', content: 'root content' });
    const child = boundaryTask({ id: 'child', parentId: 'grandchild', stage: 2 });
    const grandchild = boundaryTask({ id: 'grandchild', parentId: 'root', stage: 3 });
    const connections = legacyConnections(root.id, child.id);
    const project = boundaryProject([root, child, grandchild], connections);
    const plan = boundaryRestorePlan(project, root.id, [
      boundaryPlanMember(root, { parentId: null, stage: 1 }),
      boundaryPlanMember(child, { parentId: 'grandchild', stage: 2 }),
      boundaryPlanMember(grandchild, { parentId: 'child', stage: 3 }),
    ], connections.map(connection => connection.id));
    const before = structuredClone(project);

    const result = applyTaskStructureRestorePlanToProject({ project, plan, now: '2026-12-07T11:00:00.000Z' });

    expect(result).toMatchObject({ ok: false, reason: 'cycle' });
    expect(project).toEqual(before);
  });

  it('refuses a cross-device restore whose manifest inverse exceeds depth100, not only a loop', () => {
    const deleted = deletedTask('deleted-root', { content: 'root body' });
    const chain = Array.from({ length: FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH + 2 }, (_, index) =>
      boundaryTask({ id: `chain-${index}`, parentId: null, stage: 1 }));
    const connections = legacyConnections(deleted.id, chain[0].id);
    const project = boundaryProject([deleted, ...chain], connections);
    const plan = boundaryRestorePlan(project, deleted.id, [
      boundaryPlanMember(deleted, { parentId: null, stage: 1 }),
      ...chain.map((task, index) => boundaryPlanMember(task, {
        parentId: index === 0 ? deleted.id : chain[index - 1].id,
        stage: index + 2,
      })),
    ], connections.map(connection => connection.id));
    const before = structuredClone(project);

    const result = applyTaskStructureRestorePlanToProject({ project, plan, now: '2026-12-07T11:00:00.000Z' });

    expect(result).toMatchObject({ ok: false, reason: 'max-depth' });
    expect(project).toEqual(before);
  });

  it('does not reactivate a pre-existing legacy relation tombstone whose deletion predates the deleted root', () => {
    const root = deletedTask('legacy-root', { deletedAt: '2026-12-07T10:00:00.000Z' });
    const child = boundaryTask({ id: 'legacy-child', parentId: 'legacy-root', stage: 2 });
    const historicalTombstone = legacyHistoricalTombstone(root.id, child.id);
    const connections = [...legacyConnections(root.id, child.id), historicalTombstone];
    const project = boundaryProject([root, child], connections);
    const plan = boundaryRestorePlan(project, root.id, [
      boundaryPlanMember(root, { parentId: null, stage: 1 }),
      boundaryPlanMember(child, { parentId: root.id, stage: 2 }),
    ], connections.map(connection => connection.id));
    const before = structuredClone(project);

    const result = applyTaskStructureRestorePlanToProject({ project, plan, now: '2026-12-07T11:00:00.000Z' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.connections.find(connection => connection.id === historicalTombstone.id))
      .toEqual(historicalTombstone);
    expect(result.restoredConnectionIds).not.toContain(historicalTombstone.id);
  });

  it('restores a server-proven relation tombstone only when its full instant matches the manifest preimage', () => {
    const root = deletedTask('precise-root', { deletedAt: '2026-12-07T10:00:00.123100Z' });
    const child = boundaryTask({ id: 'precise-child', parentId: 'precise-root', stage: 2 });
    const connection: Connection = {
      id: 'precise-relation',
      source: root.id,
      target: child.id,
      deletedAt: '2026-12-07T10:00:00.123100Z',
      updatedAt: '2026-12-07T10:00:00.123100Z',
    };
    const project = boundaryProject([root, child], [connection]);
    const members = [
      boundaryPlanMember(root, { parentId: null, stage: 1 }),
      boundaryPlanMember(child, { parentId: root.id, stage: 2 }),
    ];

    const matching = applyTaskStructureRestorePlanToProject({
      project,
      plan: boundaryRestorePlan(project, root.id, members, [connection.id], [
        { id: connection.id, deletedAt: '2026-12-07T10:00:00.123100000Z' },
      ]),
      now: '2026-12-07T11:00:00.000Z',
    });
    expect(matching.ok).toBe(true);
    if (matching.ok) {
      expect(matching.project.connections[0]).toMatchObject({ deletedAt: null });
    }

    const mismatched = structuredClone(project);
    const before = structuredClone(mismatched);
    const result = applyTaskStructureRestorePlanToProject({
      project: mismatched,
      plan: boundaryRestorePlan(mismatched, root.id, members, [connection.id], [
        { id: connection.id, deletedAt: '2026-12-07T10:00:00.123900Z' },
      ]),
      now: '2026-12-07T11:00:00.000Z',
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'ambiguous-connection-tombstone',
      connectionIds: [connection.id],
    });
    expect(mismatched).toEqual(before);
  });

  it('refuses a relation whose non-root endpoint is not visible after restore', () => {
    const root = deletedTask('hidden-endpoint-root');
    const child = boundaryTask({ id: 'hidden-endpoint-child', parentId: root.id, stage: 2 });
    const hiddenSibling = boundaryTask({
      id: 'hidden-endpoint-sibling', parentId: root.id, stage: 2, deletedAt: '2026-12-07T09:00:00.000Z',
    });
    const connection: Connection = { id: 'hidden-endpoint-relation', source: root.id, target: hiddenSibling.id };
    const project = boundaryProject([root, child, hiddenSibling], [connection]);
    const before = structuredClone(project);
    const plan = boundaryRestorePlan(project, root.id, [
      boundaryPlanMember(root, { parentId: null, stage: 1 }),
      boundaryPlanMember(child, { parentId: root.id, stage: 2 }),
    ], [connection.id]);

    const result = applyTaskStructureRestorePlanToProject({ project, plan, now: '2026-12-07T11:00:00.000Z' });

    expect(result).toMatchObject({
      ok: false,
      reason: 'missing-connection-endpoint',
      connectionIds: [connection.id],
    });
    expect(project).toEqual(before);
  });

  it('resolves case-equivalent parent IDs through normalized identity', () => {
    const parentId = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const deletedRoot = deletedTask('case-root');
    const parent = boundaryTask({ id: parentId, parentId: deletedRoot.id, stage: 2, displayId: '1,a' });
    const child = boundaryTask({ id: 'case-child', parentId: parentId.toLowerCase(), stage: 3, displayId: '1,a,a' });
    const project = boundaryProject([deletedRoot, parent, child]);
    const plan = boundaryRestorePlan(project, deletedRoot.id, [
      boundaryPlanMember(deletedRoot, { parentId: null, stage: 1 }),
      boundaryPlanMember(parent, { parentId: deletedRoot.id, stage: 2 }),
      boundaryPlanMember(child, { parentId: parentId.toLowerCase(), stage: 3 }),
    ]);

    const result = applyTaskStructureRestorePlanToProject({ project, plan, now: '2026-12-07T11:00:00.000Z' });

    expect(result.ok).toBe(true);
  });

  it('does not let unrelated malformed tasks outside the inverse block an otherwise legal restore', () => {
    const root = deletedTask('unrelated-root');
    const child = boundaryTask({ id: 'unrelated-child', parentId: root.id, stage: 2 });
    const unrelated = boundaryTask({ id: 'unrelated-cycle-a', parentId: 'unrelated-cycle-b', stage: 1 });
    const unrelatedPeer = boundaryTask({ id: 'unrelated-cycle-b', parentId: 'unrelated-cycle-a', stage: 1 });
    const project = boundaryProject([root, child, unrelated, unrelatedPeer]);
    const plan = boundaryRestorePlan(project, root.id, [
      boundaryPlanMember(root, { parentId: null, stage: 1 }),
      boundaryPlanMember(child, { parentId: root.id, stage: 2 }),
    ]);

    const result = applyTaskStructureRestorePlanToProject({ project, plan, now: '2026-12-07T11:00:00.000Z' });

    expect(result.ok).toBe(true);
  });

  it('restores the exact hierarchy and preserves edited content plus duplicate/legacy relation identity', () => {
    const root = deletedTask('restore-root', { title: 'root after edit', content: 'content after delete' });
    const child = boundaryTask({ id: 'restore-child', parentId: null, stage: 1, content: 'child edited later' });
    const connections = legacyConnections(root.id, child.id);
    const project = boundaryProject([root, child], connections);
    const plan = boundaryRestorePlan(project, root.id, [
      boundaryPlanMember(root, { parentId: null, stage: 1 }),
      boundaryPlanMember(child, { parentId: root.id, stage: 2 }),
    ], connections.map(connection => connection.id));

    const result = applyTaskStructureRestorePlanToProject({ project, plan, now: '2026-12-07T11:00:00.000Z' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.tasks.find(task => task.id === root.id)).toMatchObject({
      parentId: null, stage: 1, deletedAt: null, title: 'root after edit', content: 'content after delete',
    });
    expect(result.project.tasks.find(task => task.id === child.id)).toMatchObject({
      parentId: root.id, stage: 2, content: 'child edited later',
    });
    expect(result.project.connections).toEqual(connections.map(connection => connection.deletedAt
      ? { ...connection, deletedAt: null, updatedAt: '2026-12-07T11:00:00.000Z' }
      : connection));
    expect(result.project.connections.filter(connection => connection.source === root.id
      && connection.target === child.id)).toHaveLength(2);
  });
});