import { Injector } from '@angular/core';
import { describe, expect, it } from 'vitest';
import type { Connection, Project, Task } from '../../models';
import { LayoutService } from '../../services/layout.service';
import { SubtreeOperationsService } from '../../services/subtree-operations.service';
import { TaskMoveTreeReparentController } from '../../services/task-move-tree-reparent.controller';
import { createProject, createTask } from '../../services/task-trash.service.spec-helpers';
import { ErrorCodes, failure } from '../../utils/result';

function subtreeService() {
  const layout = {
    getUnassignedPosition: () => ({ x: 0, y: 0 }),
    detectCycle: () => false,
    rebalance: (project: Project) => project,
  };
  const injector = Injector.create({ providers: [
    { provide: LayoutService, useValue: layout }, SubtreeOperationsService,
  ] });
  return { subtreeOps: injector.get(SubtreeOperationsService), layout };
}

function relationFixture() {
  const oldParentId = crypto.randomUUID();
  const newParentId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const stamp = '2026-12-01T00:00:00.000Z';
  const relations: Connection[] = [
    { id: crypto.randomUUID(), source: oldParentId, target: childId,
      title: 'business relation at old parent', description: 'original content', updatedAt: stamp, deletedAt: null },
    { id: crypto.randomUUID(), source: newParentId, target: childId,
      title: 'business relation at new parent', description: 'keep independent identity', updatedAt: stamp, deletedAt: null },
    { id: crypto.randomUUID(), source: oldParentId, target: childId,
      title: 'historical tombstone', updatedAt: stamp, deletedAt: stamp },
  ];
  const project = createProject([
    createTask({ id: oldParentId, stage: 1 }), createTask({ id: newParentId, stage: 1 }),
    createTask({ id: childId, parentId: oldParentId, stage: 2 }),
  ]);
  project.id = crypto.randomUUID();
  project.connections = relations;
  return { project, relations, oldParentId, newParentId, childId };
}

describe('existing relation identity through real subtree reparenting', () => {
  it('does not turn either endpoint-overlapping business relation into an inferred tombstone', () => {
    const { subtreeOps } = subtreeService();
    const { relations, oldParentId, newParentId, childId } = relationFixture();
    const before = structuredClone(relations);
    const result = subtreeOps.updateParentChildConnections(childId, oldParentId, newParentId, relations);
    expect(result).toEqual(before);
    expect(result).toBe(relations);
    expect(relations).toEqual(before);
  });

  it('preserves all original relation bytes while the real durable move controller changes parentId', async () => {
    const { subtreeOps, layout } = subtreeService();
    const { project, relations, newParentId, childId } = relationFixture();
    const originalRelations = structuredClone(relations);
    let current = project;
    const controller = new TaskMoveTreeReparentController({
      getActiveProject: () => current,
      getTask: id => current.tasks.find(task => task.id === id),
      layoutService: layout,
      localPersistenceFailure: context => failure(ErrorCodes.OPERATION_FAILED, 'fixture persistence refused', context),
      recordAndUpdate: mutate => { current = mutate(current); },
      recordAndUpdateDurably: async mutate => { current = mutate(current); return true; },
      subtreeOps,
    });
    const result = await controller.moveSubtreeToNewParentDurably(childId, newParentId);
    expect(result.ok).toBe(true);
    expect(current.tasks.find(task => task.id === childId)?.parentId).toBe(newParentId);
    expect(current.connections).toEqual(originalRelations);
    expect(project.connections).toEqual(originalRelations);
  });

  it('retains an unchanged connection-array reference when there is no parent pair to process', () => {
    const { subtreeOps } = subtreeService();
    const { relations, childId } = relationFixture();
    expect(subtreeOps.updateParentChildConnections(childId, null, null, relations)).toBe(relations);
  });
});

function wideTree() {
  const rootId = crypto.randomUUID();
  let parentReads = 0;
  const count = 500;
  const tasks: Task[] = Array.from({ length: count }, (_, index) => ({
    ...createTask({ id: index === 0 ? rootId : crypto.randomUUID(), stage: index === 0 ? 1 : 2,
      rank: index === 0 ? 10000 : 0 }),
    get parentId(): string | null { parentReads++; return index === 0 ? null : rootId; },
  }));
  return { tasks, rootId, count, reads: () => parentReads };
}

describe('subtree traversal algorithm work bound', () => {
  it('collects a wide subtree without a full task scan for every visited node', () => {
    const { subtreeOps } = subtreeService();
    const { tasks, rootId, count, reads } = wideTree();
    expect(subtreeOps.collectSubtreeIds(rootId, tasks).size).toBe(count);
    expect(reads()).toBeLessThanOrEqual(12 * count);
  });

  it('calculates shallow wide-tree depth with linear parent-index work', () => {
    const { subtreeOps } = subtreeService();
    const { tasks, rootId, count, reads } = wideTree();
    expect(subtreeOps.getSubtreeDepth(rootId, tasks)).toBe(1);
    expect(reads()).toBeLessThanOrEqual(12 * count);
  });

  it('repairs child ranks without rescanning all tasks for each child', () => {
    const { subtreeOps } = subtreeService();
    const { tasks, rootId, count, reads } = wideTree();
    subtreeOps.fixSubtreeRanks(rootId, tasks);
    expect(tasks.slice(1).every(task => task.rank > tasks[0].rank)).toBe(true);
    expect(reads()).toBeLessThanOrEqual(12 * count);
  });
});
