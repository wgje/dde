import { describe, expect, it, vi } from 'vitest';
import type { Connection, Project, Task } from '../models';
import { captureTaskStructureRecoveryReceipt } from './task-structure-recovery';
import { collectTaskRecordTrackingOutboxActions } from './task-record-tracking-outbox.helpers';
import { createConnection, createProject, createTask } from './task-record-tracking.service.spec-helpers';

function fixture(): { before: Project; after: Project; parentId: string; childId: string; connectionId: string } {
  const parentId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const rootId = crypto.randomUUID();
  const connectionId = crypto.randomUUID();
  const parent = createTask({ id: parentId, parentId: rootId, stage: 2, title: 'parent', content: 'parent body' });
  const child = createTask({ id: childId, parentId, stage: 3, title: 'child', content: 'child body' });
  const root = createTask({ id: rootId, stage: 1 });
  const connection: Connection = createConnection({ id: connectionId, source: parentId, target: childId });
  const before = createProject({ id: crypto.randomUUID(), tasks: [root, parent, child], connections: [connection] });
  const deletedAt = '2026-12-07T12:00:00.000Z';
  const deletedParent: Task = {
    ...parent,
    stage: null,
    deletedAt,
    parkingMeta: null,
    deletedMeta: { parentId: parent.parentId, stage: parent.stage, order: parent.order, rank: parent.rank, x: parent.x, y: parent.y, parkingMeta: parent.parkingMeta ?? null },
  };
  const promotedChild: Task = { ...child, parentId: rootId, stage: 2 };
  const deletedConnection: Connection = { ...connection, deletedAt, updatedAt: deletedAt };
  const receipt = captureTaskStructureRecoveryReceipt({
    ownerUserId: crypto.randomUUID(), projectId: before.id, projectGeneration: 1,
    operationId: crypto.randomUUID(), deletedTaskId: parentId, createdAt: deletedAt,
    before: before.tasks, after: [root, deletedParent, promotedChild], connections: [connection],
  });
  const after = { ...before, tasks: [root, { ...deletedParent, deletedMeta: { ...deletedParent.deletedMeta!, structureRecovery: receipt } }, promotedChild], connections: [deletedConnection] };
  return { before, after, parentId, childId, connectionId };
}

describe('task structural outbox settlement', () => {
  it('emits one keep-children action and suppresses ordinary task/connection deletes', () => {
    const { before, after, parentId, childId, connectionId } = fixture();
    const actions = collectTaskRecordTrackingOutboxActions({
      project: after,
      beforeTaskMap: new Map(before.tasks.map(task => [task.id, task])),
      beforeConnectionMap: new Map(before.connections.map(connection => [connection.id, connection])),
      sourceUserId: crypto.randomUUID(),
      logger: { warn: vi.fn(), debug: vi.fn() },
    });
    expect(actions).toHaveLength(1);
    const receipt = after.tasks.find(task => task.id === parentId)!.deletedMeta!.structureRecovery!;
    expect(actions[0].operationId).toBe(receipt.operationId);
    expect(actions[0]).toMatchObject({
      type: 'delete', entityType: 'task', entityId: parentId,
      payload: { structureKeepChildren: { deletedTaskId: parentId, connectionIds: [connectionId] } },
    });
    expect((actions[0].payload as { structureKeepChildren: { members: Array<{ taskId: string }> } }).structureKeepChildren.members)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ taskId: parentId }),
        expect.objectContaining({ taskId: childId }),
      ]));
    expect(actions.some(action => action.entityType === 'connection')).toBe(false);
  });

  it('emits the explicit server-manifest restore plan when a fresh device has no local receipt', () => {
    const { before: active, after: deleted, parentId, childId, connectionId } = fixture();
    const restoredParent = { ...deleted.tasks.find(task => task.id === parentId)!, deletedAt: null, stage: 2, deletedMeta: undefined };
    const restoredChild = { ...deleted.tasks.find(task => task.id === childId)!, parentId, stage: 3 };
    const restored: Project = {
      ...deleted,
      tasks: [active.tasks[0], restoredParent, restoredChild],
      connections: [{ ...deleted.connections[0], deletedAt: null }],
    };
    const plan = {
      version: 1 as const,
      kind: 'keep-children-restore' as const,
      projectId: deleted.id,
      deletedTaskId: parentId,
      operationId: crypto.randomUUID(),
      members: [
        { taskId: parentId, pre: { parentId: null, stage: null, order: 0, rank: 0, x: 0, y: 0, shortId: null, deletedAt: restoredParent.deletedAt ?? null, parkingMeta: null }, post: { parentId: null, stage: 2, order: 0, rank: 0, x: 0, y: 0, shortId: null, deletedAt: null, parkingMeta: null } },
        { taskId: childId, pre: { parentId: null, stage: 2, order: 0, rank: 0, x: 0, y: 0, shortId: null, deletedAt: null, parkingMeta: null }, post: { parentId, stage: 3, order: 0, rank: 0, x: 0, y: 0, shortId: null, deletedAt: null, parkingMeta: null } },
      ],
      connectionIds: [connectionId],
    };
    const freshDeleted = {
      ...deleted,
      tasks: deleted.tasks.map(task => task.id === parentId
        ? { ...task, deletedMeta: undefined }
        : task),
    };
    const actions = collectTaskRecordTrackingOutboxActions({
      project: restored,
      beforeTaskMap: new Map(freshDeleted.tasks.map(task => [task.id, task])),
      beforeConnectionMap: new Map(deleted.connections.map(connection => [connection.id, connection])),
      sourceUserId: crypto.randomUUID(),
      logger: { warn: vi.fn(), debug: vi.fn() },
      structureRestore: plan,
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      type: 'update', entityType: 'task', entityId: parentId,
      payload: { structureRestore: plan },
    });
  });

  it('emits a root-only recovery action when the original tree is stale, without restoring connections', () => {
    const { before: active, after: deleted, parentId, childId, connectionId } = fixture();
    const receipt = deleted.tasks.find(task => task.id === parentId)!.deletedMeta!.structureRecovery!;
    const restoredRoot = {
      ...deleted.tasks.find(task => task.id === parentId)!,
      parentId: null,
      stage: null,
      deletedAt: null,
      deletedMeta: undefined,
    };
    const restored: Project = {
      ...deleted,
      tasks: [active.tasks[0], restoredRoot, deleted.tasks.find(task => task.id === childId)!],
    };
    const binding = {
      operationId: receipt.operationId,
      deletedTaskId: parentId,
      expectedDeletedAt: receipt.createdAt,
    };
    const actions = collectTaskRecordTrackingOutboxActions({
      project: restored,
      beforeTaskMap: new Map(deleted.tasks.map(task => [task.id, task])),
      beforeConnectionMap: new Map(deleted.connections.map(connection => [connection.id, connection])),
      sourceUserId: crypto.randomUUID(),
      logger: { warn: vi.fn(), debug: vi.fn() },
      structureTaskOnlyRestore: binding,
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      type: 'update', entityType: 'task', entityId: parentId,
      payload: {
        writeIntent: 'task_soft_delete',
        structureTaskOnlyRestore: binding,
      },
    });
    expect((actions[0].payload as { structureRestore?: unknown }).structureRestore).toBeUndefined();
    expect(actions.some(action => action.entityType === 'connection')).toBe(false);
  });
  it('does not queue a task-only recovery for a local-only project', () => {
    const { before: active, after: deleted, parentId, childId } = fixture();
    const receipt = deleted.tasks.find(task => task.id === parentId)!.deletedMeta!.structureRecovery!;
    const restoredRoot = { ...deleted.tasks.find(task => task.id === parentId)!, deletedAt: null, parentId: null, stage: null, deletedMeta: undefined };
    const restored: Project = {
      ...deleted,
      syncSource: 'local-only',
      tasks: [active.tasks[0], restoredRoot, deleted.tasks.find(task => task.id === childId)!],
    };
    const actions = collectTaskRecordTrackingOutboxActions({
      project: restored,
      beforeTaskMap: new Map(deleted.tasks.map(task => [task.id, task])),
      beforeConnectionMap: new Map(deleted.connections.map(connection => [connection.id, connection])),
      sourceUserId: 'local-user',
      logger: { warn: vi.fn(), debug: vi.fn() },
      structureTaskOnlyRestore: {
        operationId: receipt.operationId,
        deletedTaskId: parentId,
        expectedDeletedAt: receipt.createdAt,
      },
    });
    expect(actions).toEqual([]);
  });
  it('rejects a task-only binding whose deletion time no longer matches', () => {
    const { before: active, after: deleted, parentId } = fixture();
    const receipt = deleted.tasks.find(task => task.id === parentId)!.deletedMeta!.structureRecovery!;
    const restoredRoot = { ...deleted.tasks.find(task => task.id === parentId)!, deletedAt: null, parentId: null, stage: null, deletedMeta: undefined };
    const restored: Project = { ...deleted, tasks: deleted.tasks.map(task => task.id === parentId ? restoredRoot : task) };
    expect(() => collectTaskRecordTrackingOutboxActions({
      project: restored,
      beforeTaskMap: new Map(deleted.tasks.map(task => [task.id, task])),
      beforeConnectionMap: new Map(deleted.connections.map(connection => [connection.id, connection])),
      sourceUserId: crypto.randomUUID(),
      logger: { warn: vi.fn(), debug: vi.fn() },
      structureTaskOnlyRestore: {
        operationId: receipt.operationId,
        deletedTaskId: parentId,
        expectedDeletedAt: '2026-12-07T12:00:01.000Z',
      },
    })).toThrow('task-only restore binding does not match');
    expect(active.tasks.length).toBe(3);
  });
  it('emits one exact restore action after the local receipt is consumed', () => {
    const { before: active, after: deleted, parentId, childId, connectionId } = fixture();
    const receipt = deleted.tasks.find(task => task.id === parentId)!.deletedMeta!.structureRecovery!;
    const restoredParent = { ...deleted.tasks.find(task => task.id === parentId)!, deletedAt: null, stage: 2, deletedMeta: undefined };
    const restoredChild = { ...deleted.tasks.find(task => task.id === childId)!, parentId, stage: 3 };
    const restoredConnection = { ...deleted.connections[0], deletedAt: null, updatedAt: '2026-12-07T12:01:00.000Z' };
    const restored: Project = { ...deleted, tasks: [active.tasks[0], restoredParent, restoredChild], connections: [restoredConnection] };
    const actions = collectTaskRecordTrackingOutboxActions({
      project: restored,
      beforeTaskMap: new Map(deleted.tasks.map(task => [task.id, task])),
      beforeConnectionMap: new Map(deleted.connections.map(connection => [connection.id, connection])),
      sourceUserId: crypto.randomUUID(),
      logger: { warn: vi.fn(), debug: vi.fn() },
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      type: 'update', entityType: 'task', entityId: parentId,
      payload: { structureRestore: { operationId: receipt.operationId, deletedTaskId: parentId, connectionIds: [connectionId] } },
    });
  });
});
