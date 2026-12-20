import { describe, expect, it } from 'vitest';
import type { Connection, Project, Task } from '../../models';
import { createProject, createTask } from '../../services/task-trash.service.spec-helpers';
import { applyTaskStructureTokens } from '../../services/task-record-tracking-structure-token.helpers';
import { canRestoreTaskOnlyFromReceipt } from '../../services/task-structure-task-only-restore';
import {
  applyTaskStructureRecoveryPlan,
  captureTaskStructureRecoveryReceipt,
  planTaskStructureRecovery,
} from '../../services/task-structure-recovery';

const stamp = '2026-12-06T00:00:00.000Z';

function fixture(makeConnections?: (rootId: string, childId: string) => Connection[]) {
  const ownerUserId = crypto.randomUUID();
  const parentId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const rootId = crypto.randomUUID();
  const before = [
    createTask({ id: rootId, updatedAt: stamp }),
    createTask({ id: parentId, parentId: rootId, stage: 2, updatedAt: stamp }),
    createTask({ id: childId, parentId, stage: 3, updatedAt: stamp }),
  ].map(task => ({ ...task, structureToken: crypto.randomUUID() }));
  const after = before.map(task => task.id === parentId ? { ...task, deletedAt: stamp }
    : task.id === childId ? { ...task, parentId: rootId, stage: 2 } : task);
  const tokenized = applyTaskStructureTokens(before, after);
  const project: Project = { ...createProject(tokenized), id: crypto.randomUUID() };
  const input = {
    ownerUserId, projectGeneration: 0, projectId: project.id, operationId: crypto.randomUUID(),
    deletedTaskId: parentId, createdAt: stamp, before, after: tokenized,
    connections: makeConnections?.(rootId, childId) ?? [],
  };
  const receipt = captureTaskStructureRecoveryReceipt(input);
  receipt.witness.postStructureTokens = Object.fromEntries(
    tokenized.filter(task => receipt.witness.taskIds.includes(task.id))
      .map(task => [task.id, task.structureToken!] as const),
  );
  return { project, receipt, ownerUserId, childId, parentId, rootId };
}

describe('structure recovery parser, inverse and algorithm boundary', () => {
  it.each(['root', 'promoted child', 'whole change entry'])(
    'rejects a structural receipt with missing evidence for %s',
    (omitted) => {
      const { project, receipt, childId, parentId } = fixture();
      const id = omitted === 'root' ? parentId : childId;
      receipt.witness.taskIds = receipt.witness.taskIds.filter(taskId => taskId !== id);
      delete receipt.witness.auditUpdatedAt[id];
      delete receipt.witness.postStructureTokens?.[id];
      if (omitted === 'whole change entry') {
        receipt.tasks = receipt.tasks.filter(entry => entry.taskId !== id);
      }
      expect(planTaskStructureRecovery(project, receipt)).toMatchObject({
        ok: false, reason: 'missing-structural-witness',
      });
    },
  );

  it('keeps legacy root-only recovery available when the full change count is unknown', () => {
    const { project, receipt, parentId, ownerUserId } = fixture();
    delete receipt.witness.changeCounts;
    expect(planTaskStructureRecovery(project, receipt)).toMatchObject({
      ok: false, reason: 'missing-structural-witness',
    });
    const deletedParent = project.tasks.find(task => task.id === parentId)!;
    expect(canRestoreTaskOnlyFromReceipt(project, deletedParent, receipt, ownerUserId)).toBe(true);
  });

  it('refuses detached import evidence even if all original IDs and tokens are available', () => {
    const { project, receipt, parentId, ownerUserId } = fixture();
    receipt.witness.importDisposition = 'identity-remapped';
    expect(planTaskStructureRecovery(project, receipt)).toMatchObject({
      ok: false, reason: 'missing-structural-witness',
    });
    const deletedParent = project.tasks.find(task => task.id === parentId)!;
    expect(canRestoreTaskOnlyFromReceipt(project, deletedParent, receipt, ownerUserId)).toBe(false);
  });

  it('requires an exact deletion instant for local task-only recovery', () => {
    const { project, receipt, parentId, ownerUserId } = fixture();
    const deletedParent = project.tasks.find(task => task.id === parentId)!;
    deletedParent.deletedAt = '2026-12-06T00:00:00.123100Z';
    receipt.createdAt = '2026-12-06T00:00:00.123900Z';
    expect(canRestoreTaskOnlyFromReceipt(project, deletedParent, receipt, ownerUserId)).toBe(false);
    expect(planTaskStructureRecovery(project, receipt)).toMatchObject({ ok: false, reason: 'stale-structural-change' });
    receipt.createdAt = '2026-12-05T16:00:00.123100-08:00';
    expect(canRestoreTaskOnlyFromReceipt(project, deletedParent, receipt, ownerUserId)).toBe(true);
  });

  it('keeps the ordinary unchanged inverse reachable', () => {
    const { project, receipt, childId, parentId } = fixture();
    const plan = planTaskStructureRecovery(project, receipt);
    expect(plan.ok).toBe(true);
    if (!plan.ok) throw new Error('expected ordinary inverse plan');
    const applied = applyTaskStructureRecoveryPlan(project, plan);
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error('expected ordinary inverse apply');
    expect(applied.project.tasks.find(task => task.id === childId)?.parentId).toBe(parentId);
  });

  it('permits later content edits without reverting their title, body or updatedAt', () => {
    const { project, receipt, childId } = fixture();
    const later = '2026-12-06T01:00:00.000Z';
    project.tasks = project.tasks.map(task => task.id === childId
      ? { ...task, title: 'later title', content: 'later body', updatedAt: later } : task);
    const plan = planTaskStructureRecovery(project, receipt);
    expect(plan.ok).toBe(true);
    if (!plan.ok) throw new Error('content-only edit must not retire structural intent');
    const applied = applyTaskStructureRecoveryPlan(project, plan);
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error('expected content-preserving inverse');
    expect(applied.project.tasks.find(task => task.id === childId)).toMatchObject({
      title: 'later title', content: 'later body', updatedAt: later,
    });
  });

  it('refuses non-finite structural values from imported recovery evidence', () => {
    const { project, receipt } = fixture();
    receipt.tasks[0].fields.rank.before = Number.POSITIVE_INFINITY;
    expect(planTaskStructureRecovery(project, receipt).ok).toBe(false);
  });

  it.each([
    { field: 'parentId', value: true },
    { field: 'stage', value: 'not-a-stage' },
    { field: 'order', value: false },
    { field: 'displayId', value: 42 },
    { field: 'x', value: null },
  ] as const)('validates the actual domain type of $field instead of accepting any JSON scalar', ({ field, value }) => {
    const { project, receipt } = fixture();
    receipt.tasks[0].fields[field].before = value;
    expect(planTaskStructureRecovery(project, receipt).ok).toBe(false);
  });

  it('rejects null relation records from imported evidence without throwing', () => {
    const { project, receipt } = fixture();
    const malformed = { ...receipt, connections: [null] };
    expect(() => planTaskStructureRecovery(project, malformed as unknown as typeof receipt)).not.toThrow();
    expect(planTaskStructureRecovery(project, malformed as unknown as typeof receipt).ok).toBe(false);
  });

  it('rejects a non-string relation title rather than restoring malformed user data', () => {
    const { project, receipt, rootId, childId } = fixture();
    const malformed = { ...receipt, connections: [{
      id: crypto.randomUUID(), source: rootId, target: childId, title: 42,
    }] };
    expect(planTaskStructureRecovery(project, malformed as unknown as typeof receipt).ok).toBe(false);
  });
  it('refuses repeated task entries rather than silently taking a last inverse', () => {
    const { project, receipt } = fixture();
    receipt.tasks.push(structuredClone(receipt.tasks[0]));
    expect(planTaskStructureRecovery(project, receipt).ok).toBe(false);
  });

  it('fails closed rather than throwing on a null imported witness map', () => {
    const { project, receipt } = fixture();
    const malformed = { ...receipt, witness: { ...receipt.witness, auditUpdatedAt: null } };
    expect(() => planTaskStructureRecovery(project, malformed as unknown as typeof receipt)).not.toThrow();
    expect(planTaskStructureRecovery(project, malformed as unknown as typeof receipt).ok).toBe(false);
  });

  it('enforces full ancestor depth even when earlier roots were already memoized', () => {
    const ids = Array.from({ length: 102 }, () => crypto.randomUUID());
    const deletedTask = createTask({ id: crypto.randomUUID(), deletedAt: stamp, updatedAt: stamp, structureToken: crypto.randomUUID() });
    const before: Task[] = ids.map((id, index) => createTask({
      id, parentId: index === 0 ? null : ids[index - 1], stage: index + 1, x: 100, updatedAt: stamp,
    }));
    const afterBase = before.map(task => ({ ...task, x: 101 }));
    const tokenized = applyTaskStructureTokens([...before, deletedTask], [...afterBase, deletedTask]);
    const project: Project = { ...createProject(tokenized), id: crypto.randomUUID() };
    const input = {
      ownerUserId: crypto.randomUUID(), projectGeneration: 0, projectId: project.id, operationId: crypto.randomUUID(),
      deletedTaskId: deletedTask.id, createdAt: stamp,
      before: [...before, deletedTask], after: tokenized, connections: [],
    };
    const receipt = captureTaskStructureRecoveryReceipt(input);
    receipt.witness.postStructureTokens = Object.fromEntries(
      tokenized.filter(task => receipt.witness.taskIds.includes(task.id))
        .map(task => [task.id, task.structureToken!] as const),
    );
    const order = new Map<string, number>(ids.map((id, index) => [id, index]));
    receipt.tasks.sort((left, right) => (order.get(left.taskId) ?? 0) - (order.get(right.taskId) ?? 0));
    const plan = planTaskStructureRecovery(project, receipt);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.reason).toBe('max-depth');
  });

  it('does not accept a sub-millisecond-different connection tombstone as the receipt time', () => {
    const connectionId = crypto.randomUUID();
    const { project, receipt, rootId, childId } = fixture((rootId, childId) => [{
      id: connectionId,
      source: rootId,
      target: childId,
      title: 'exact restored relation',
      updatedAt: '2026-12-06T00:00:00.123100Z',
    }]);
    receipt.createdAt = '2026-12-06T00:00:00.123900Z';
    project.tasks.find(task => task.id === receipt.deletedTaskId)!.deletedAt = receipt.createdAt;
    project.connections = [{
      id: connectionId,
      source: rootId,
      target: childId,
      title: 'exact restored relation',
      deletedAt: '2026-12-06T00:00:00.123100Z',
      updatedAt: '2026-12-06T00:00:00.123100Z',
    }];

    expect(planTaskStructureRecovery(project, receipt)).toMatchObject({
      ok: false,
      reason: 'connection-id-collision',
      connectionIds: [connectionId],
    });
  });

  it('accepts the same connection tombstone instant across an equivalent timezone offset', () => {
    const connectionId = crypto.randomUUID();
    const { project, receipt, rootId, childId } = fixture((rootId, childId) => [{
      id: connectionId,
      source: rootId,
      target: childId,
      title: 'exact restored relation',
      updatedAt: '2026-12-06T00:00:00.123100Z',
    }]);
    receipt.createdAt = '2026-12-05T16:00:00.123100-08:00';
    project.tasks.find(task => task.id === receipt.deletedTaskId)!.deletedAt = receipt.createdAt;
    project.connections = [{
      id: connectionId,
      source: rootId,
      target: childId,
      title: 'exact restored relation',
      deletedAt: '2026-12-06T00:00:00.123100Z',
      updatedAt: '2026-12-06T00:00:00.123100Z',
    }];

    expect(planTaskStructureRecovery(project, receipt).ok).toBe(true);
  });

  it('indexes current relation identities once instead of rescanning for every saved relation', () => {
    let identityReads = 0;
    const existingCount = 500;
    const savedCount = 250;
    const { project, receipt, rootId, childId } = fixture((source, target) => (
      Array.from({ length: savedCount }, () => ({
        id: crypto.randomUUID(), source, target, title: 'retained original relation',
      }))
    ));
    project.connections = Array.from({ length: existingCount }, () => {
      const id = crypto.randomUUID();
      return {
        get id(): string { identityReads++; return id; },
        source: rootId, target: childId,
      } satisfies Connection;
    });
    expect(planTaskStructureRecovery(project, receipt).ok).toBe(true);
    expect(identityReads).toBeLessThanOrEqual(8 * (existingCount + savedCount + project.tasks.length));
  });
});
