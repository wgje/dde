import { describe, expect, it } from 'vitest';
import type { Project, Task, TaskStructureRecoveryReceipt } from '../models';
import { createTask } from './task-trash.service.spec-helpers';
import { applyTaskStructureTokens, createTaskStructureToken } from './task-record-tracking-structure-token.helpers';
import {
  bindTaskStructureRecoveryPostTokens,
  captureTaskStructureRecoveryReceipt,
} from './task-structure-recovery';

const stamp = '2026-12-06T00:00:00.000Z';

function projectFrom(tasks: Task[], id: string): Project {
  return { id, name: 'p', description: '', createdDate: stamp, updatedAt: stamp, tasks, connections: [] };
}

function fixture() {
  const parentId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const before = [
    createTask({ id: parentId, parentId: null, stage: 1, updatedAt: stamp }),
    createTask({ id: childId, parentId, stage: 2, updatedAt: stamp }),
  ];
  const deleted = before.map(task => task.id === parentId ? { ...task, deletedAt: stamp } : task.id === childId ? { ...task, parentId: null, stage: 1 } : task);
  const tokenized = applyTaskStructureTokens(before, deleted);
  const projectId = crypto.randomUUID();
  const project = projectFrom(tokenized, projectId);
  const operationId = crypto.randomUUID();
  const staged = captureTaskStructureRecoveryReceipt({
    ownerUserId: crypto.randomUUID(),
    projectId: project.id,
    projectGeneration: 1,
    operationId,
    deletedTaskId: parentId,
    createdAt: stamp,
    before,
    after: deleted,
    connections: [],
  });
  return { before, tokenized, project, operationId, staged, parentId, childId };
}

function withReceipt(project: Project, parentId: string, receipt: TaskStructureRecoveryReceipt): Project {
  return {
    ...project,
    tasks: project.tasks.map(task => task.id === parentId
      ? { ...task, deletedMeta: { parentId: null, stage: 1, order: 0, rank: 10000, x: 0, y: 0, structureRecovery: receipt } }
      : task),
  };
}

describe('task structure receipt binder boundaries', () => {

  it('refuses to re-sign a receipt that already existed before this mutator', () => {
    const { tokenized, project, operationId, staged, parentId } = fixture();
    const alreadyBound = { ...staged, witness: { ...staged.witness, postStructureTokens: { [parentId]: crypto.randomUUID() } } };
    const beforeProject = withReceipt(project, parentId, alreadyBound);
    const result = bindTaskStructureRecoveryPostTokens({
      beforeProject, mutatedProject: beforeProject, tokenizedProject: projectFrom(tokenized, project.id),
      binding: { deletedTaskId: parentId, operationId },
    });
    expect(result).toBeNull();
  });

  it('refuses a staged receipt whose operation id does not match the explicit binding', () => {
    const { tokenized, project, staged, parentId } = fixture();
    const mutated = withReceipt(project, parentId, staged);
    const result = bindTaskStructureRecoveryPostTokens({
      beforeProject: project, mutatedProject: mutated, tokenizedProject: projectFrom(tokenized, project.id),
      binding: { deletedTaskId: parentId, operationId: crypto.randomUUID() },
    });
    expect(result).toBeNull();
  });

  it('rejects a staged receipt whose bytes do not match the real structural delta', () => {
    const { tokenized, project, operationId, staged, parentId, childId } = fixture();
    const tampered = {
      ...staged,
      tasks: staged.tasks.map(entry => entry.taskId === childId
        ? { ...entry, fields: { ...entry.fields, parentId: { before: crypto.randomUUID(), after: crypto.randomUUID() } } }
        : entry),
    };
    const mutated = withReceipt(project, parentId, tampered);
    const result = bindTaskStructureRecoveryPostTokens({
      beforeProject: project, mutatedProject: mutated, tokenizedProject: projectFrom(tokenized, project.id),
      binding: { deletedTaskId: parentId, operationId },
    });
    expect(result).toBeNull();
  });

  it('rejects a serialized forged post token not issued by the recorder', () => {
    const { tokenized, project, staged, parentId, childId } = fixture();
    const forged = { ...staged, witness: { ...staged.witness, postStructureTokens: { [childId]: createTaskStructureToken() } } };
    const serialized = JSON.parse(JSON.stringify(withReceipt(project, parentId, forged)));
    const result = bindTaskStructureRecoveryPostTokens({
      beforeProject: serialized, mutatedProject: serialized, tokenizedProject: projectFrom(tokenized, serialized.id),
      binding: { deletedTaskId: parentId, operationId: staged.operationId },
    });
    expect(result).toBeNull();
    expect(tokenized).toHaveLength(2);
  });
});
