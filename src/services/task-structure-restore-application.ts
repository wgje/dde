import type { Project, Task } from '../models';
import { assertDecimalRevision } from '../models/task-structure-keep-children-manifest';
import { FLOATING_TREE_CONFIG } from '../config/layout.config';
import {
  structureValuesEqual,
  type TaskStructurePlanValues,
  type TaskStructureRestoreConnectionState,
  type TaskStructureRestorePlan,
} from './task-structure-keep-children-plan';

const MAX_RESTORE_DEPTH = FLOATING_TREE_CONFIG.MAX_SUBTREE_DEPTH;

export type TaskStructureRestoreApplicationRefusalReason =
  | 'project-mismatch'
  | 'malformed-plan'
  | 'deleted-root-missing'
  | 'missing-plan-member'
  | 'stale-structural-change'
  | 'missing-plan-connection'
  | 'missing-connection-endpoint'
  | 'connection-identity-mismatch'
  | 'ambiguous-connection-tombstone'
  | 'connection-postimage-mismatch'
  | 'parent-not-visible'
  | 'cycle'
  | 'max-depth'
  | 'external-child-under-deleted-root'
  | 'external-connection-on-deleted-root';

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
  const planRefusal = validateRestorePlanShape(plan);
  if (planRefusal) return planRefusal;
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

  // SQL parity (`external_child_added_under_deleted_parent`): the inverse must
  // not silently adopt an active child created under the deleted root after the delete.
  const externalChildIds = findExternalActiveChildIds(project, plan.deletedTaskId);
  if (externalChildIds.length > 0) {
    return refuse('external-child-under-deleted-root', externalChildIds);
  }

  const connectionsById = new Map<string, Project['connections'][number]>();
  for (const connection of project.connections) {
    const identity = normalizeUuid(connection.id);
    if (connectionsById.has(identity)) return refuse('malformed-plan', [], [connection.id]);
    connectionsById.set(identity, connection);
  }

  const seenConnectionIds = new Set<string>();
  for (const rawConnectionId of plan.connectionIds) {
    const identity = normalizeUuid(rawConnectionId);
    if (seenConnectionIds.has(identity)) {
      return refuse('malformed-plan', [], [rawConnectionId]);
    }
    seenConnectionIds.add(identity);
  }

  const serverConnectionsById = new Map<string, NonNullable<TaskStructureRestorePlan['connections']>[number]>();
  if (plan.connections) {
    if (plan.connections.length !== plan.connectionIds.length) {
      return refuse('malformed-plan', [], plan.connectionIds);
    }
    for (const serverConnection of plan.connections) {
      const identity = normalizeUuid(serverConnection.id);
      if (serverConnectionsById.has(identity) || !seenConnectionIds.has(identity)) {
        return refuse('malformed-plan', [], [serverConnection.id]);
      }
      serverConnectionsById.set(identity, serverConnection);
    }
  }

  const restoredTaskIds = new Set(plan.members.map(member => normalizeUuid(member.taskId)));
  const tasks = project.tasks.map(task => {
    const member = membersById.get(normalizeUuid(task.id));
    if (!member) return task;
    return { ...applyStructureValues(task, member.post), updatedAt: now };
  });
  const tasksByIdAfterRestore = new Map(tasks.map(task => [normalizeUuid(task.id), task]));
  const connectionIds: string[] = [];
  const restoreConnectionValues = new Map<string, TaskStructureRestoreConnectionState | null>();
  for (const rawConnectionId of plan.connectionIds) {
    const identity = normalizeUuid(rawConnectionId);
    const connection = connectionsById.get(identity);
    if (!connection) return refuse('missing-plan-connection', [], [rawConnectionId]);
    const sourceIdentity = normalizeUuid(connection.source);
    const targetIdentity = normalizeUuid(connection.target);
    if (!tasksById.has(sourceIdentity) || !tasksById.has(targetIdentity)) {
      return refuse('missing-connection-endpoint', [], [rawConnectionId]);
    }
    if (!sameUuidIdentity(connection.source, plan.deletedTaskId)
      && !sameUuidIdentity(connection.target, plan.deletedTaskId)) {
      return refuse('connection-identity-mismatch', [], [rawConnectionId]);
    }
    const otherEndpoint = sameUuidIdentity(connection.source, plan.deletedTaskId)
      ? tasksByIdAfterRestore.get(targetIdentity)
      : tasksByIdAfterRestore.get(sourceIdentity);
    if (!otherEndpoint || !isVisibleEndpointAfterRestore(otherEndpoint, restoredTaskIds, membersById)) {
      return refuse('missing-connection-endpoint', [], [rawConnectionId]);
    }
    const serverConnection = serverConnectionsById.get(identity);
    if (!serverConnection) {
      // Legacy manifests carry no connection preimage. Preserve any tombstone
      // instead of inferring provenance from endpoint equality or root time.
      if (!connection.deletedAt) {
        connectionIds.push(connection.id);
        restoreConnectionValues.set(identity, null);
      }
      continue;
    }
    if (connection.deletedAt) {
      if (serverConnection.deletedAt === null
        || !sameRestoreInstant(connection.deletedAt, serverConnection.deletedAt)) {
        return refuse('ambiguous-connection-tombstone', [], [rawConnectionId]);
      }
    } else if (serverConnection.deletedAt !== null) {
      return refuse('ambiguous-connection-tombstone', [], [rawConnectionId]);
    }
    if (serverConnection.post && connectionPostimageMismatch(project.id, connection, serverConnection.post)) {
      return refuse('connection-postimage-mismatch', [], [rawConnectionId]);
    }
    connectionIds.push(connection.id);
    restoreConnectionValues.set(identity, serverConnection.pre ?? null);
  }

  // SQL parity (`external_connection_added_to_deleted_task`): the inverse must
  // not silently adopt an active incident connection created after the delete.
  const externalConnectionIds = findExternalActiveConnectionIds(
    project, plan.deletedTaskId, seenConnectionIds,
  );
  if (externalConnectionIds.length > 0) {
    return refuse('external-connection-on-deleted-root', [], externalConnectionIds);
  }

  const topologyRefusal = validateAppliedTopology(tasks, membersById, restoredTaskIds);
  if (topologyRefusal) return topologyRefusal;

  const connections = project.connections.map(connection => {
    const identity = normalizeUuid(connection.id);
    if (!restoreConnectionValues.has(identity)) return connection;
    const restored = restoreConnectionValues.get(identity);
    if (restored) {
      return {
        ...connection,
        source: restored.source,
        target: restored.target,
        title: restored.title ?? undefined,
        description: restored.description ?? undefined,
        deletedAt: restored.deletedAt,
        identityVersion: restored.identityVersion ?? undefined,
        updatedAt: now,
      };
    }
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


function applyStructureValues(task: Task, values: TaskStructurePlanValues): Task {
  const { deletedMeta: _deletedMeta, deletedConnections: _deletedConnections, ...rest } = task;
  return {
    ...rest,
    parentId: values.parentId,
    stage: values.stage,
    order: values.order,
    rank: values.rank,
    x: values.x,
    y: values.y,
    shortId: values.shortId ?? undefined,
    deletedAt: values.deletedAt,
    parkingMeta: (values.parkingMeta ?? null) as unknown as Task['parkingMeta'],
  };
}

function validateAppliedTopology(
  tasks: readonly Task[],
  membersById: ReadonlyMap<string, TaskStructureRestorePlan['members'][number]>,
  restoredTaskIds: ReadonlySet<string>,
): TaskStructureRestoreApplicationRefusal | null {
  const byId = new Map(tasks.map(task => [normalizeUuid(task.id), task]));
  const depths = new Map<string, number>();
  for (const start of membersById.values()) {
    const startId = normalizeUuid(start.taskId);
    if (depths.has(startId)) continue;
    const chain: string[] = [];
    const seen = new Set<string>();
    let current: string | null = startId;
    let currentDepth = 0;
    while (current) {
      if (depths.has(current)) {
        currentDepth = depths.get(current)!;
        break;
      }
      if (seen.has(current)) return refuse('cycle', [...chain, current]);
      if (chain.length >= MAX_RESTORE_DEPTH) return refuse('max-depth', [...chain, current]);
      const node = byId.get(current);
      if (!node) return refuse('malformed-plan', [current]);
      seen.add(current);
      chain.push(current);
      const parentIdentity = node.parentId ? normalizeUuid(node.parentId) : null;
      if (parentIdentity && !byId.has(parentIdentity)) {
        return refuse('parent-not-visible', [...chain, parentIdentity]);
      }
      current = parentIdentity;
    }
    let depth = currentDepth;
    for (let index = chain.length - 1; index >= 0; index--) {
      depth += 1;
      if (depth > MAX_RESTORE_DEPTH) return refuse('max-depth', chain.slice(0, index + 1));
      depths.set(chain[index], depth);
    }
  }

  for (const member of membersById.values()) {
    const task = byId.get(normalizeUuid(member.taskId));
    if (!task || !restoredTaskIds.has(normalizeUuid(task.id))) continue;
    if (task.parentId && !byId.has(normalizeUuid(task.parentId))) {
      return refuse('parent-not-visible', [task.id, task.parentId]);
    }
  }
  return null;
}

function isVisibleEndpointAfterRestore(
  task: Task,
  restoredTaskIds: ReadonlySet<string>,
  membersById: ReadonlyMap<string, TaskStructureRestorePlan['members'][number]>,
): boolean {
  const identity = normalizeUuid(task.id);
  if (restoredTaskIds.has(identity)) {
    const post = membersById.get(identity)?.post;
    return !!post && post.deletedAt === null && post.stage !== null && task.status !== 'archived';
  }
  return !task.deletedAt && task.status !== 'archived';
}
export function taskPlanValues(task: Task): TaskStructurePlanValues {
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

function connectionPostimageMismatch(
  projectId: string,
  connection: Project['connections'][number],
  post: TaskStructureRestoreConnectionState,
): boolean {
  return !sameUuidIdentity(post.projectId, projectId)
    || !sameUuidIdentity(connection.source, post.source)
    || !sameUuidIdentity(connection.target, post.target)
    || (connection.title ?? null) !== post.title
    || (connection.description ?? null) !== post.description
    || (post.updatedAt === null
      ? connection.updatedAt != null
      : typeof connection.updatedAt !== 'string' || !sameRestoreInstant(connection.updatedAt, post.updatedAt))
    || (connection.identityVersion ?? null) !== (post.identityVersion ?? null);
}

/** Active child rows whose parent is the deleted root (SQL `external_child_added_under_deleted_parent`). */
function findExternalActiveChildIds(project: Project, deletedTaskId: string): string[] {
  const deletedIdentity = normalizeUuid(deletedTaskId);
  const ids: string[] = [];
  for (const task of project.tasks) {
    if (!task.deletedAt && task.parentId && normalizeUuid(task.parentId) === deletedIdentity) {
      ids.push(task.id);
    }
  }
  return ids;
}

/** Active incident connections outside the manifest (SQL `external_connection_added_to_deleted_task`). */
function findExternalActiveConnectionIds(
  project: Project,
  deletedTaskId: string,
  manifestConnectionIds: ReadonlySet<string>,
): string[] {
  const deletedIdentity = normalizeUuid(deletedTaskId);
  const ids: string[] = [];
  for (const connection of project.connections) {
    if (connection.deletedAt) continue;
    if (manifestConnectionIds.has(normalizeUuid(connection.id))) continue;
    if (normalizeUuid(connection.source) === deletedIdentity
      || normalizeUuid(connection.target) === deletedIdentity) {
      ids.push(connection.id);
    }
  }
  return ids;
}

function validateRestorePlanShape(plan: unknown): TaskStructureRestoreApplicationRefusal | null {
  if (!isRecord(plan)) return refuse('malformed-plan');
  if (plan['version'] !== 1 || plan['kind'] !== 'keep-children-restore') {
    return refuse('malformed-plan');
  }
  if (!isIdentity(plan['projectId']) || !isIdentity(plan['deletedTaskId'])
    || !isIdentity(plan['operationId'])) {
    return refuse('malformed-plan');
  }
  if (!Array.isArray(plan['members']) || !Array.isArray(plan['connectionIds'])) {
    return refuse('malformed-plan');
  }

  const memberIdentities = new Set<string>();
  for (const member of plan['members']) {
    const memberRefusal = validateRestorePlanMember(member, memberIdentities);
    if (memberRefusal) return memberRefusal;
  }

  const connectionIdentities = new Set<string>();
  for (const connectionId of plan['connectionIds']) {
    if (!isIdentity(connectionId)) return refuse('malformed-plan');
    const identity = normalizeUuid(connectionId);
    if (connectionIdentities.has(identity)) return refuse('malformed-plan', [], [connectionId]);
    connectionIdentities.add(identity);
  }

  const connectionRefusal = validateConnectionPreimages(
    plan['connections'], connectionIdentities, plan['connectionIds'].length,
  );
  if (connectionRefusal) return connectionRefusal;
  return validateStructureRevisions(plan['localStructureRevisions'], memberIdentities);
}

function validateRestorePlanMember(
  member: unknown,
  memberIdentities: Set<string>,
): TaskStructureRestoreApplicationRefusal | null {
  if (!isRecord(member) || !isIdentity(member['taskId'])) return refuse('malformed-plan');
  if (!isPlanValues(member['pre']) || !isPlanValues(member['post'])) return refuse('malformed-plan');
  const identity = normalizeUuid(member['taskId']);
  if (memberIdentities.has(identity)) return refuse('malformed-plan', [member['taskId']]);
  memberIdentities.add(identity);
  return null;
}

function validateConnectionPreimages(
  connections: unknown,
  connectionIdentities: ReadonlySet<string>,
  connectionCount: number,
): TaskStructureRestoreApplicationRefusal | null {
  if (connections === undefined) return null;
  if (!Array.isArray(connections) || connections.length !== connectionCount) {
    return refuse('malformed-plan');
  }
  const preimageIdentities = new Set<string>();
  for (const connection of connections) {
    if (!isRecord(connection) || !isIdentity(connection['id'])
      || !isNullableTimestamp(connection['deletedAt'])) {
      return refuse('malformed-plan');
    }
    const before = connection['pre'];
    const after = connection['post'];
    if ((before !== undefined || after !== undefined)
      && (!isRestoreConnectionState(before) || !isRestoreConnectionState(after)
        || !sameUuidIdentity(before.projectId, after.projectId)
        || !sameUuidIdentity(before.source, after.source)
        || !sameUuidIdentity(before.target, after.target)
        || before.identityVersion !== after.identityVersion
        || connection['deletedAt'] !== after.deletedAt)) {
      return refuse('malformed-plan', [], [connection['id']]);
    }
    const identity = normalizeUuid(connection['id']);
    if (preimageIdentities.has(identity) || !connectionIdentities.has(identity)) {
      return refuse('malformed-plan', [], [connection['id']]);
    }
    preimageIdentities.add(identity);
  }
  return null;
}

function validateStructureRevisions(
  revisions: unknown,
  memberIdentities: ReadonlySet<string>,
): TaskStructureRestoreApplicationRefusal | null {
  if (revisions === undefined) return null;
  if (!isRecord(revisions)) return refuse('malformed-plan');
  const revisionIdentities = new Set<string>();
  for (const [taskId, revision] of Object.entries(revisions)) {
    const identity = normalizeUuid(taskId);
    if (revisionIdentities.has(identity)) return refuse('malformed-plan', [taskId]);
    revisionIdentities.add(identity);
    if (!memberIdentities.has(identity)) return refuse('malformed-plan', [taskId]);
    try {
      assertDecimalRevision(revision, 'plan.localStructureRevision');
    } catch {
      return refuse('malformed-plan', [taskId]);
    }
  }
  if (revisionIdentities.size !== memberIdentities.size) {
    return refuse('malformed-plan', [...memberIdentities]);
  }
  return null;
}

function isRestoreConnectionState(value: unknown): value is TaskStructureRestoreConnectionState {
  if (!isRecord(value)) return false;
  return isIdentity(value['projectId']) && isIdentity(value['source']) && isIdentity(value['target'])
    && isNullableString(value['title']) && isNullableString(value['description'])
    && isNullableTimestamp(value['updatedAt']) && isNullableTimestamp(value['deletedAt'])
    && (value['identityVersion'] === null || value['identityVersion'] === 1 || value['identityVersion'] === 2);
}

function isPlanValues(value: unknown): value is TaskStructurePlanValues {
  if (!isRecord(value)) return false;
  return isNullableIdentity(value['parentId'])
    && isNullableInteger(value['stage'])
    && isFiniteNumber(value['order'])
    && isFiniteNumber(value['rank'])
    && isFiniteNumber(value['x'])
    && isFiniteNumber(value['y'])
    && isNullableString(value['shortId'])
    && isNullableTimestamp(value['deletedAt'])
    && isNullableRecord(value['parkingMeta']);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNullableIdentity(value: unknown): value is string | null {
  return value === null || isIdentity(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableTimestamp(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && !Number.isNaN(Date.parse(value)));
}

function isNullableRecord(value: unknown): value is Record<string, unknown> | null {
  return value === null || isRecord(value);
}

function isNullableInteger(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const TIMESTAMP_FRACTION_PATTERN = /([Tt ]\d{2}:\d{2}:\d{2})\.(\d+)/;
const MICROSECONDS_PER_MILLISECOND = 1000n;

function sameRestoreInstant(left: string, right: string): boolean {
  const leftMicros = parseTimestampMicros(left);
  const rightMicros = parseTimestampMicros(right);
  return leftMicros !== null && rightMicros !== null && leftMicros === rightMicros;
}

function parseTimestampMicros(value: string): bigint | null {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const fractionMatch = TIMESTAMP_FRACTION_PATTERN.exec(value);
  if (!fractionMatch) return BigInt(parsed) * MICROSECONDS_PER_MILLISECOND;
  const normalizedFraction = fractionMatch[2].slice(0, 6).padEnd(6, '0');
  const millisecondTimestamp = value.replace(
    fractionMatch[0],
    fractionMatch[1] + '.' + normalizedFraction.slice(0, 3),
  );
  const epochMilliseconds = Date.parse(millisecondTimestamp);
  if (!Number.isFinite(epochMilliseconds)) return null;
  const subMillisecondMicroseconds = BigInt(Number(normalizedFraction.slice(3)));
  return BigInt(epochMilliseconds) * MICROSECONDS_PER_MILLISECOND + subMillisecondMicroseconds;
}

function sameUuidIdentity(left: string | null | undefined, right: string | null | undefined): boolean {
  return typeof left === 'string' && typeof right === 'string'
    && normalizeUuid(left) === normalizeUuid(right);
}

function normalizeUuid(value: string): string {
  return value.toLowerCase();
}
