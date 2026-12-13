import type { Project, Task, TaskStructureRecoveryReceipt } from '../models';
import { structureValuesEqual, type TaskStructureRestorePlan } from './task-structure-keep-children-plan';
import { isTaskStructureRecoveryReceipt, sameStructureRecoveryInstant } from './task-structure-recovery';
import { taskPlanValues } from './task-structure-restore-application';

export interface TaskOnlyRestoreBinding {
  operationId: string;
  deletedTaskId: string;
  expectedDeletedAt: string;
}

function hasStandaloneTopology(project: Project, root: Task): boolean {
  const rootId = root.id.toLowerCase();
  return project.tasks.filter(task => task.id.toLowerCase() === rootId).length === 1
    && !project.tasks.some(task => !task.deletedAt && task.parentId?.toLowerCase() === rootId)
    && !project.connections.some(connection => !connection.deletedAt
      && (connection.source.toLowerCase() === rootId || connection.target.toLowerCase() === rootId));
}

export function canRestoreTaskOnlyFromReceipt(
  project: Project,
  root: Task,
  receipt: TaskStructureRecoveryReceipt,
  ownerUserId: string | null,
): boolean {
  if (!isTaskStructureRecoveryReceipt(receipt) || receipt.projectId !== project.id
    || receipt.deletedTaskId !== root.id || !ownerUserId || receipt.ownerUserId !== ownerUserId
    || !sameStructureRecoveryInstant(root.deletedAt, receipt.createdAt)
    || !root.structureToken || receipt.witness.structuralRevision != null
    || receipt.witness.importDisposition !== undefined
    || receipt.witness.postStructureTokens?.[root.id] !== root.structureToken) return false;

  return hasStandaloneTopology(project, root);
}

export function canRestoreTaskOnlyFromManifest(
  project: Project,
  root: Task,
  plan: TaskStructureRestorePlan,
): boolean {
  const rootId = root.id.toLowerCase();
  if (plan.projectId.toLowerCase() !== project.id.toLowerCase() || plan.deletedTaskId.toLowerCase() !== rootId
    || !root.deletedAt || !root.structureRevision
    || plan.localStructureRevisions?.[rootId] !== root.structureRevision) return false;
  const member = plan.members.find(entry => entry.taskId.toLowerCase() === rootId);
  return !!member && member.post.deletedAt === null && structureValuesEqual(taskPlanValues(root), member.pre)
    && hasStandaloneTopology(project, root);
}

export function restoreTaskToUnassigned(task: Task, updatedAt: string): Task {
  return {
    ...task,
    deletedAt: null,
    parentId: null,
    stage: null,
    parkingMeta: null,
    updatedAt,
  };
}
