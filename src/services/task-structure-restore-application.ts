import type { Project, Task } from '../models';
import { assertDecimalRevision } from '../models/task-structure-keep-children-manifest';
import {
  structureValuesEqual,
  type TaskStructurePlanValues,
  type TaskStructureRestorePlan,
} from './task-structure-keep-children-plan';

export type TaskStructureRestoreApplicationRefusalReason =
  | 'project-mismatch'
  | 'malformed-plan'
  | 'deleted-root-missing'
  | 'missing-plan-member'
  | 'stale-structural-change'
  | 'missing-plan-connection'
  | 'missing-connection-endpoint'
  | 'connection-identity-mismatch';

export interface TaskStructureRestoreApplicationRefusal {
  ok: false;
  reason: TaskStructureRestoreApplicationRefusalReason;
  taskIds: string[];
  connectionIds: string[];
}

export interface TaskStructureRestoreApplicationResult {
  ok: true;
  project: Project;
  restoredTaskIds: string[];
  restoredConnectionIds: string[];
}

/**
 * Applies only the owner-bound server manifest's inverse preimage on a fresh
 * device. The local `pre` side must still equal the server's post-delete
 * preimage; content is deliberately left untouched.
 */
export function applyTaskStructureRestorePlanToProject(input: {
  project: Project;
  plan: TaskStructureRestorePlan;
  now: string;
}): TaskStructureRestoreApplicationRefusal | TaskStructureRestoreApplicationResult {
  const { project, plan, now } = input;
  if (!sameUuidIdentity(project.id, plan.projectId)) {
    return refuse('project-mismatch', [plan.deletedTaskId]);
  }

  const tasksById = new Map<string, Task>();
  for (const task of project.tasks) {
    const identity = normalizeUuid(task.id);
    if (tasksById.has(identity)) return refuse('malformed-plan', [task.id]);
    tasksById.set(identity, task);
  }

  const membersById = new Map<string, TaskStructureRestorePlan['members'][number]>();
  for (const member of plan.members) {
    const identity = normalizeUuid(member.taskId);
    if (membersById.has(identity)) return refuse('malformed-plan', [member.taskId]);
    membersById.set(identity, member);
  }

  const localStructureRevisions = new Map<string, string>();
  if (plan.localStructureRevisions) {
    for (const [taskId, revision] of Object.entries(plan.localStructureRevisions)) {
      const identity = normalizeUuid(taskId);
      try {
        localStructureRevisions.set(identity, assertDecimalRevision(revision, 'plan.localStructureRevision'));
      } catch {
        return refuse('malformed-plan', [taskId]);
      }
      if (!membersById.has(identity)) return refuse('malformed-plan', [taskId]);
    }
    if (localStructureRevisions.size !== membersById.size) {
      return refuse('malformed-plan', plan.members.map(member => member.taskId));
    }
  }
  const rootMember = membersById.get(normalizeUuid(plan.deletedTaskId));
  const rootTask = tasksById.get(normalizeUuid(plan.deletedTaskId));
  if (!rootMember || !rootTask || !rootTask.deletedAt || rootMember.post.deletedAt !== null) {
    return refuse('deleted-root-missing', [plan.deletedTaskId]);
  }

  for (const member of plan.members) {
    const task = tasksById.get(normalizeUuid(member.taskId));
    if (!task) return refuse('missing-plan-member', [member.taskId]);
    if (!structureValuesEqual(taskPlanValues(task), member.pre)) {
      return refuse('stale-structural-change', [member.taskId]);
    }
    const expectedRevision = localStructureRevisions.get(normalizeUuid(member.taskId));
    if (expectedRevision !== undefined && task.structureRevision !== expectedRevision) {
      return refuse('stale-structural-change', [member.taskId]);
    }
  }

  const connectionsById = new Map<string, Project['connections'][number]>();
  for (const connection of project.connections) {
    const identity = normalizeUuid(connection.id);
    if (connectionsById.has(identity)) return refuse('malformed-plan', [], [connection.id]);
    connectionsById.set(identity, connection);
  }

  const connectionIds: string[] = [];
  const seenConnectionIds = new Set<string>();
  for (const rawConnectionId of plan.connectionIds) {
    const identity = normalizeUuid(rawConnectionId);
    if (seenConnectionIds.has(identity)) {
      return refuse('malformed-plan', [], [rawConnectionId]);
    }
    seenConnectionIds.add(identity);
    const connection = connectionsById.get(identity);
    if (!connection) return refuse('missing-plan-connection', [], [rawConnectionId]);
    if (!tasksById.has(normalizeUuid(connection.source))
      || !tasksById.has(normalizeUuid(connection.target))) {
      return refuse('missing-connection-endpoint', [], [rawConnectionId]);
    }
    if (!sameUuidIdentity(connection.source, plan.deletedTaskId)
      && !sameUuidIdentity(connection.target, plan.deletedTaskId)) {
      return refuse('connection-identity-mismatch', [], [rawConnectionId]);
    }
    connectionIds.push(connection.id);
  }

  const tasks = project.tasks.map(task => {
    const member = membersById.get(normalizeUuid(task.id));
    if (!member) return task;
    const { deletedMeta: _deletedMeta, deletedConnections: _deletedConnections, ...rest } = task;
    return {
      ...rest,
      parentId: member.post.parentId,
      stage: member.post.stage,
      order: member.post.order,
      rank: member.post.rank,
      x: member.post.x,
      y: member.post.y,
      shortId: member.post.shortId ?? undefined,
      deletedAt: member.post.deletedAt,
      parkingMeta: (member.post.parkingMeta ?? null) as Task['parkingMeta'],
      updatedAt: now,
    };
  });

  const connectionIdsToRestore = new Set(connectionIds.map(normalizeUuid));
  const connections = project.connections.map(connection => {
    if (!connectionIdsToRestore.has(normalizeUuid(connection.id))) return connection;
    return connection.deletedAt
      ? { ...connection, deletedAt: null, updatedAt: now }
      : connection;
  });

  return {
    ok: true,
    project: { ...project, tasks, connections },
    restoredTaskIds: plan.members.map(member => member.taskId),
    restoredConnectionIds: connectionIds,
  };
}

function taskPlanValues(task: Task): TaskStructurePlanValues {
  return {
    parentId: task.parentId ?? null,
    stage: task.stage ?? null,
    order: task.order,
    rank: task.rank,
    x: task.x,
    y: task.y,
    shortId: task.shortId ?? null,
    deletedAt: task.deletedAt ?? null,
    parkingMeta: (task.parkingMeta ?? null) as TaskStructurePlanValues['parkingMeta'],
  };
}

function refuse(
  reason: TaskStructureRestoreApplicationRefusalReason,
  taskIds: string[] = [],
  connectionIds: string[] = [],
): TaskStructureRestoreApplicationRefusal {
  return { ok: false, reason, taskIds, connectionIds };
}

function sameUuidIdentity(left: string | null | undefined, right: string | null | undefined): boolean {
  return typeof left === 'string' && typeof right === 'string'
    && normalizeUuid(left) === normalizeUuid(right);
}

function normalizeUuid(value: string): string {
  return value.toLowerCase();
}
