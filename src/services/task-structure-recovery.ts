import type {
  Connection,
  Project,
  Task,
  TaskStructureRecoveryFieldValue,
  TaskStructureRecoveryReceipt,
  TaskStructureRecoveryTaskEntry,
  TaskStructureRecoveryValue,
} from '../models';
import { isTaskStructureToken } from './task-record-tracking-structure-token.helpers';

const STRUCTURAL_FIELDS = ['parentId', 'stage', 'order', 'rank', 'x', 'y', 'displayId'] as const;
export const TASK_STRUCTURE_RECOVERY_VERSION = 1 as const;

export type TaskStructureRecoveryBlockedReason =
  | 'missing-receipt'
  | 'malformed-receipt'
  | 'missing-task'
  | 'missing-connection-endpoint'
  | 'duplicate-task'
  | 'duplicate-connection-id'
  | 'connection-endpoint-missing'
  | 'connection-id-collision'
  | 'owner-mismatch'
  | 'project-generation-mismatch'
  | 'witness-mismatch'
  | 'stale-structural-change'
  | 'missing-structural-witness'
  | 'parent-not-restored'
  | 'cycle'
  | 'max-depth';

export interface TaskStructureRecoveryPlan {
  ok: true;
  projectId: string;
  deletedTaskId: string;
  tasks: TaskStructureRecoveryTaskEntry[];
  connections: Connection[];
  witness: TaskStructureRecoveryReceipt['witness'];
  receipt: TaskStructureRecoveryReceipt;
  ownerContext?: TaskStructureRecoveryOwnerContext;
}

export interface TaskStructureRecoveryRefusal {
  ok: false;
  reason: TaskStructureRecoveryBlockedReason;
  taskIds: string[];
  connectionIds: string[];
}

export type TaskStructureRecoveryPlanResult = TaskStructureRecoveryPlan | TaskStructureRecoveryRefusal;

export interface TaskStructureRecoveryApplyResult {
  ok: true;
  project: Project;
  restoredTaskIds: string[];
  restoredConnectionIds: string[];
}

export interface TaskStructureRecoveryOwnerContext {
  ownerUserId: string;
  /** Audit-only UI epoch. Never compare it with a later runtime epoch. */
  projectGeneration?: number;
}

export interface TaskStructureRecoveryCaptureInput {
  ownerUserId: string;
  projectId: string;
  projectGeneration: number;
  operationId: string;
  deletedTaskId: string;
  createdAt: string;
  structuralRevision?: string | null;
  postStructureTokens?: Readonly<Record<string, string>>;
  before: readonly Task[];
  after: readonly Task[];
  connections: readonly Connection[];
}

export function captureTaskStructureRecoveryReceipt(input: TaskStructureRecoveryCaptureInput): TaskStructureRecoveryReceipt {
  if (!input.ownerUserId || !input.projectId || !Number.isInteger(input.projectGeneration)) {
    throw new TypeError('structure recovery receipt requires an explicit owner, project and generation');
  }
  if (!Array.isArray(input.before) || !Array.isArray(input.after) || !Array.isArray(input.connections)
    || input.connections.some(connection => !isConnectionRecord(connection))) {
    throw new TypeError('structure recovery receipt requires valid task and connection arrays');
  }
  const beforeById = indexUnique(input.before);
  const afterById = indexUnique(input.after);
  if (beforeById.size !== input.before.length || afterById.size !== input.after.length) {
    throw new TypeError('structure recovery receipt requires unique task ids');
  }
  const entries: TaskStructureRecoveryTaskEntry[] = [];

  for (const taskId of [...beforeById.keys()].sort()) {
    if (taskId === input.deletedTaskId) continue;
    const beforeTask = beforeById.get(taskId);
    const afterTask = afterById.get(taskId);
    if (!beforeTask || !afterTask) continue;
    if (sameStructuralFields(beforeTask, afterTask)) continue;
    entries.push({
      taskId,
      fields: {
        parentId: field(beforeTask.parentId, afterTask.parentId),
        stage: field(beforeTask.stage, afterTask.stage),
        order: field(beforeTask.order, afterTask.order),
        rank: field(beforeTask.rank, afterTask.rank),
        x: field(beforeTask.x, afterTask.x),
        y: field(beforeTask.y, afterTask.y),
        displayId: field(beforeTask.displayId, afterTask.displayId),
        parkingMeta: jsonField(beforeTask.parkingMeta ?? null, afterTask.parkingMeta ?? null),
      },
    });
  }

  const expectedIds = collectRecoveryWitnessTaskIds(input.deletedTaskId, entries, input.connections);
  const taskIds = [...expectedIds].sort();
  const auditUpdatedAt: Record<string, string | null> = {};
  for (const taskId of taskIds) auditUpdatedAt[taskId] = afterById.get(taskId)?.updatedAt ?? null;

  return {
    version: TASK_STRUCTURE_RECOVERY_VERSION,
    operationId: input.operationId,
    kind: 'keep-children-recovery',
    ownerUserId: input.ownerUserId,
    projectId: input.projectId,
    projectGeneration: input.projectGeneration,
    deletedTaskId: input.deletedTaskId,
    createdAt: input.createdAt,
    tasks: entries,
    connections: input.connections.map(connection => ({ ...connection })),
    witness: {
      taskIds,
      auditUpdatedAt,
      changeCounts: { tasks: entries.length, connections: input.connections.length },
      ...(input.postStructureTokens ? {
        postStructureTokens: Object.fromEntries(
          Object.entries(input.postStructureTokens).filter(([taskId]) => expectedIds.has(taskId)),
        ),
      } : {}),
      ...(input.structuralRevision != null ? { structuralRevision: input.structuralRevision } : {}),
    },
  };
}

export interface TaskStructureRecoveryBindingInput {
  deletedTaskId: string;
  operationId: string;
}

export interface TaskStructureRecoveryBindingContext {
  beforeProject: Project;
  mutatedProject: Project;
  tokenizedProject: Project;
  binding: TaskStructureRecoveryBindingInput;
}

/**
 * Binds the one receipt newly created by this mutator to recorder-issued tokens.
 * Refuses replay/rewrite of a pre-existing receipt, a receipt for another delete,
 * or a receipt that is not derived from the current before/after task arrays.
 */
export function bindTaskStructureRecoveryPostTokens(
  input: TaskStructureRecoveryBindingContext,
): Project | null {
  const beforeReceipt = findRecoveryReceipt(input.beforeProject, input.binding.deletedTaskId);
  const mutatedReceipt = findRecoveryReceipt(input.mutatedProject, input.binding.deletedTaskId);
  if (!mutatedReceipt) return null;
  if (beforeReceipt) return null;
  if (mutatedReceipt.operationId !== input.binding.operationId) return null;
  if (mutatedReceipt.deletedTaskId !== input.binding.deletedTaskId) return null;
  if (mutatedReceipt.projectId !== input.tokenizedProject.id) return null;
  if (mutatedReceipt.witness.structuralRevision != null) return null;
  if (mutatedReceipt.witness.postStructureTokens) return null;

  const expected = captureTaskStructureRecoveryReceipt({
    ownerUserId: mutatedReceipt.ownerUserId,
    projectId: mutatedReceipt.projectId,
    projectGeneration: mutatedReceipt.projectGeneration,
    operationId: mutatedReceipt.operationId,
    deletedTaskId: mutatedReceipt.deletedTaskId,
    createdAt: mutatedReceipt.createdAt,
    before: input.beforeProject.tasks,
    after: input.mutatedProject.tasks,
    connections: mutatedReceipt.connections,
  });
  if (stableReceiptIdentity(expected) !== stableReceiptIdentity(mutatedReceipt)) return null;

  const tokenizedById = indexUnique(input.tokenizedProject.tasks);
  const postStructureTokens: Record<string, string> = {};
  for (const taskId of mutatedReceipt.witness.taskIds) {
    const token = tokenizedById.get(taskId)?.structureToken;
    if (!isTaskStructureToken(token)) return null;
    postStructureTokens[taskId] = token;
  }
  if (Object.keys(postStructureTokens).length === 0) return null;
  return replaceRecoveryReceipt(input.tokenizedProject, input.binding.deletedTaskId, {
    ...mutatedReceipt,
    witness: { ...mutatedReceipt.witness, postStructureTokens },
  });
}

/** A later operation must never rewrite, remove or re-bind an existing recovery receipt. */
export interface StructureRecoveryConsumption {
  deletedTaskId: string;
  operationId: string;
}

export function guardStructureRecoveryReceiptContinuity(
  beforeProject: Project,
  afterProject: Project,
  consumption?: StructureRecoveryConsumption,
): Project | null {
  const afterById = indexUnique(afterProject.tasks);
  for (const beforeTask of beforeProject.tasks) {
    const receipt = beforeTask.deletedMeta?.structureRecovery;
    if (!receipt) continue;
    const afterTask = afterById.get(beforeTask.id);
    if (!afterTask) continue;
    const afterReceipt = afterTask.deletedMeta?.structureRecovery ?? null;
    if (!afterReceipt) {
      const admitted = consumption
        && consumption.deletedTaskId === beforeTask.id
        && consumption.operationId === receipt.operationId;
      if (admitted) continue;
      return null;
    }
    if (stableReceiptIdentity(afterReceipt) !== stableReceiptIdentity(receipt)) {
      return null;
    }
  }
  return afterProject;
}
export function planTaskStructureRecovery(
  project: Project,
  receipt: TaskStructureRecoveryReceipt | null | undefined,
  ownerContext?: TaskStructureRecoveryOwnerContext,
): TaskStructureRecoveryPlanResult {
  if (!receipt) return refuse('missing-receipt');
  if (!isTaskStructureRecoveryReceipt(receipt)) return refuse('malformed-receipt');
  if (project.id !== receipt.projectId) return refuse('malformed-receipt');
  if (ownerContext) {
    if (!ownerContext.ownerUserId || ownerContext.ownerUserId !== receipt.ownerUserId) {
      return refuse('owner-mismatch', receipt.witness.taskIds);
    }
  }
  if (receipt.witness.structuralRevision != null || receipt.witness.importDisposition !== undefined) {
    return refuse('missing-structural-witness', receipt.witness.taskIds);
  }
  if (!hasCompleteLocalRecoveryWitness(receipt)) {
    return refuse('missing-structural-witness', receipt.witness.taskIds);
  }

  const tasksById = indexUnique(project.tasks);
  if (tasksById.size !== project.tasks.length) return refuse('duplicate-task');
  const root = tasksById.get(receipt.deletedTaskId);
  if (!root) return refuse('missing-task', [receipt.deletedTaskId]);
  if (!sameStructureRecoveryInstant(root.deletedAt, receipt.createdAt)) {
    return refuse('stale-structural-change', [receipt.deletedTaskId]);
  }

  const connectionIds = new Set<string>();
  for (const connection of receipt.connections) {
    if (connectionIds.has(connection.id)) return refuse('duplicate-connection-id', [], [connection.id]);
    connectionIds.add(connection.id);
  }

  for (const taskId of receipt.witness.taskIds) {
    if (!tasksById.has(taskId)) return refuse('missing-task', [taskId]);
  }

  // Every witness token is structural evidence, including the deleted parent
  // and connection endpoints that are not represented in receipt.tasks.
  for (const taskId of receipt.witness.taskIds) {
    const admittedToken = receipt.witness.postStructureTokens?.[taskId];
    const current = tasksById.get(taskId);
    if (!current || !admittedToken || !sameValue(current.structureToken ?? null, admittedToken)) {
      return refuse('stale-structural-change', [taskId]);
    }
  }

  for (const entry of receipt.tasks) {
    const current = tasksById.get(entry.taskId);
    if (!current) return refuse('missing-task', [entry.taskId]);
    for (const key of STRUCTURAL_FIELDS) {
      if (!sameValue(valueOf(current, key), entry.fields[key].after)) {
        return refuse('stale-structural-change', [entry.taskId]);
      }
    }
    if (entry.fields.parkingMeta
      && !sameJson(current.parkingMeta ?? null, entry.fields.parkingMeta.after)) {
      return refuse('stale-structural-change', [entry.taskId]);
    }
  }

  const existingConnectionsById = new Map(project.connections.map(connection => [connection.id, connection]));
  for (const connection of receipt.connections) {
    if (!tasksById.has(connection.source) || !tasksById.has(connection.target)) {
      return refuse('missing-connection-endpoint', [], [connection.id]);
    }
    const collision = existingConnectionsById.get(connection.id);
    if (collision && !sameConnection(collision, connection)
      && !isExactConnectionTombstonePostimage(collision, connection, receipt.createdAt)) {
      return refuse('connection-id-collision', [], [connection.id]);
    }
  }

  const parentOverrides = new Map<string, string | null>();
  for (const entry of receipt.tasks) parentOverrides.set(entry.taskId, entry.fields.parentId.before as string | null);
  const depthRefusal = validateRecoveryTopology(tasksById, parentOverrides);
  if (depthRefusal) return depthRefusal;

  return {
    ok: true,
    projectId: receipt.projectId,
    deletedTaskId: receipt.deletedTaskId,
    tasks: receipt.tasks,
    connections: receipt.connections,
    witness: receipt.witness,
    receipt,
    ...(ownerContext ? { ownerContext } : {}),
  };
}

export function applyTaskStructureRecoveryPlan(
  project: Project,
  plan: TaskStructureRecoveryPlan,
): TaskStructureRecoveryRefusal | TaskStructureRecoveryApplyResult {
  const revalidatedResult = planTaskStructureRecovery(project, plan.receipt, plan.ownerContext);
  if (revalidatedResult.ok === false) {
    const refusal: TaskStructureRecoveryRefusal = revalidatedResult;
    return refusal;
  }
  const revalidated: TaskStructureRecoveryPlan = revalidatedResult;
  if (revalidated.projectId !== plan.projectId || revalidated.deletedTaskId !== plan.deletedTaskId) {
    return refuse('malformed-receipt', [plan.deletedTaskId]);
  }

  const tasksById = new Map(revalidated.tasks.map(entry => [entry.taskId, entry]));
  const restoredConnections = new Map(revalidated.connections.map(connection => [connection.id, connection]));
  const tasks = project.tasks.map(task => {
    const entry = tasksById.get(task.id);
    if (!entry) return task;
    return {
      ...task,
      parentId: entry.fields.parentId.before as string | null,
      stage: entry.fields.stage.before as number | null,
      order: entry.fields.order.before as number,
      rank: entry.fields.rank.before as number,
      x: entry.fields.x.before as number,
      y: entry.fields.y.before as number,
      displayId: entry.fields.displayId.before as string,
      ...(entry.fields.parkingMeta
        ? { parkingMeta: entry.fields.parkingMeta.before as Task['parkingMeta'] }
        : {}),
    };
  });
  const connections = project.connections.map(connection => restoredConnections.get(connection.id) ?? connection);
  const existingIds = new Set(project.connections.map(connection => connection.id));
  for (const connection of revalidated.connections) {
    if (!existingIds.has(connection.id)) connections.push(connection);
  }

  return {
    ok: true,
    project: { ...project, tasks, connections },
    restoredTaskIds: revalidated.tasks.map(entry => entry.taskId),
    restoredConnectionIds: revalidated.connections.map(connection => connection.id),
  };
}

function findRecoveryReceipt(project: Project, deletedTaskId: string): TaskStructureRecoveryReceipt | null {
  return project.tasks.find(task => task.id === deletedTaskId)?.deletedMeta?.structureRecovery ?? null;
}

function replaceRecoveryReceipt(
  project: Project,
  deletedTaskId: string,
  receipt: TaskStructureRecoveryReceipt,
): Project {
  return {
    ...project,
    tasks: project.tasks.map(task => task.id === deletedTaskId
      ? { ...task, deletedMeta: { ...task.deletedMeta!, structureRecovery: receipt } }
      : task),
  };
}

function stableReceiptIdentity(receipt: TaskStructureRecoveryReceipt | null): string {
  return JSON.stringify(canonicalReceiptValue(receipt));
}

function canonicalReceiptValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalReceiptValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, canonicalReceiptValue(item)]));
}
function collectRecoveryWitnessTaskIds(
  deletedTaskId: string,
  entries: readonly TaskStructureRecoveryTaskEntry[],
  connections: readonly Connection[],
): Set<string> {
  const ids = new Set([deletedTaskId]);
  for (const entry of entries) ids.add(entry.taskId);
  for (const connection of connections) {
    ids.add(connection.source);
    ids.add(connection.target);
  }
  return ids;
}

function hasCompleteLocalRecoveryWitness(receipt: TaskStructureRecoveryReceipt): boolean {
  const { taskIds, auditUpdatedAt, postStructureTokens, changeCounts } = receipt.witness;
  if (!postStructureTokens || changeCounts?.tasks !== receipt.tasks.length
    || changeCounts.connections !== receipt.connections.length) return false;

  const expectedIds = collectRecoveryWitnessTaskIds(receipt.deletedTaskId, receipt.tasks, receipt.connections);
  const listedIds = new Set(taskIds);
  if (listedIds.size !== taskIds.length || listedIds.size !== expectedIds.size
    || Object.keys(postStructureTokens).length !== expectedIds.size
    || Object.keys(auditUpdatedAt).length !== expectedIds.size) return false;

  return [...expectedIds].every(id => listedIds.has(id)
    && Object.hasOwn(postStructureTokens, id) && Object.hasOwn(auditUpdatedAt, id));
}

function indexUnique(tasks: readonly Task[]): Map<string, Task> {
  const result = new Map<string, Task>();
  for (const task of tasks) result.set(task.id, task);
  return result;
}

function field(before: TaskStructureRecoveryValue, after: TaskStructureRecoveryValue): TaskStructureRecoveryFieldValue {
  return { before, after };
}

function jsonField(before: unknown, after: unknown): { before: Record<string, unknown> | null; after: Record<string, unknown> | null } {
  return {
    before: (before ?? null) as Record<string, unknown> | null,
    after: (after ?? null) as Record<string, unknown> | null,
  };
}

function valueOf(task: Task, key: typeof STRUCTURAL_FIELDS[number]): TaskStructureRecoveryValue {
  return task[key] ?? null;
}

function sameStructuralFields(left: Task, right: Task): boolean {
  return STRUCTURAL_FIELDS.every(key => sameValue(valueOf(left, key), valueOf(right, key)))
    && sameJson(left.parkingMeta ?? null, right.parkingMeta ?? null);
}

function sameValue(left: TaskStructureRecoveryValue, right: TaskStructureRecoveryValue): boolean {
  return left === right;
}

function sameJson(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort()
    .map(key => JSON.stringify(key) + ':' + stableJson(record[key]))
    .join(',') + '}';
}

function sameConnection(left: Connection, right: Connection): boolean {
  return sameConnectionIdentityAndBody(left, right)
    && (left.deletedAt ?? null) === (right.deletedAt ?? null)
    && (left.updatedAt ?? null) === (right.updatedAt ?? null);
}

function sameConnectionIdentityAndBody(left: Connection, right: Connection): boolean {
  return left.id === right.id
    && left.source === right.source
    && left.target === right.target
    && (left.title ?? null) === (right.title ?? null)
    && (left.description ?? null) === (right.description ?? null)
    && (left.identityVersion ?? 1) === (right.identityVersion ?? 1)
    && (left.relationKind ?? null) === (right.relationKind ?? null);
}

function isExactConnectionTombstonePostimage(
  local: Connection,
  original: Connection,
  receiptCreatedAt: string,
): boolean {
  if (!sameConnectionIdentityAndBody(local, original) || !local.deletedAt) return false;
  if (original.deletedAt) return false;
  return sameStructureRecoveryInstant(local.deletedAt, receiptCreatedAt)
    || sameStructureRecoveryInstant(local.updatedAt, receiptCreatedAt);
}

const TIMESTAMP_FRACTION_PATTERN = /([Tt ]\d{2}:\d{2}:\d{2})\.(\d+)/;
const MICROSECONDS_PER_MILLISECOND = 1000n;

export function sameStructureRecoveryInstant(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  const leftMicros = parseTimestampMicros(left);
  const rightMicros = left === right ? leftMicros : parseTimestampMicros(right);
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
  return BigInt(epochMilliseconds) * MICROSECONDS_PER_MILLISECOND
    + BigInt(Number(normalizedFraction.slice(3)));
}

function validateRecoveryTopology(
  tasksById: Map<string, Task>,
  parentOverrides: Map<string, string | null>,
): TaskStructureRecoveryRefusal | null {
  for (const [taskId, parentId] of parentOverrides) {
    if (parentId && !tasksById.has(parentId)) return refuse('parent-not-restored', [taskId]);
  }

  // One iterative pass over the effective parent graph. Depth is measured from
  // the effective restored root, not from memoized remnants of an earlier root.
  const depths = new Map<string, number>();
  for (const startId of parentOverrides.keys()) {
    if (depths.has(startId)) continue;
    const chain: string[] = [];
    const visiting = new Set<string>();
    let current: string | null = startId;
    while (current) {
      const known = depths.get(current);
      if (known !== undefined) {
        for (let i = chain.length - 1, depth = known + 1; i >= 0; i--, depth++) {
          if (depth > 100) return refuse('max-depth', chain.slice(0, i + 1));
          depths.set(chain[i], depth);
        }
        chain.length = 0;
        break;
      }
      if (visiting.has(current)) return refuse('cycle', [...chain, current]);
      if (chain.length >= 100) return refuse('max-depth', [...chain, current]);
      visiting.add(current);
      chain.push(current);
      current = parentOverrides.has(current) ? parentOverrides.get(current)! : tasksById.get(current)?.parentId ?? null;
    }
    if (current === null) {
      for (let i = chain.length - 1, depth = 1; i >= 0; i--, depth++) {
        if (depth > 100) return refuse('max-depth', chain.slice(0, i + 1));
        depths.set(chain[i], depth);
      }
    }
  }
  return null;
}
function isParkingMetaField(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const pair = value as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(pair, 'before') || !Object.prototype.hasOwnProperty.call(pair, 'after')) return false;
  return [pair['before'], pair['after']].every(item => item === null || (!!item && typeof item === 'object' && !Array.isArray(item)));
}

function isStructuralFieldValue(key: typeof STRUCTURAL_FIELDS[number], value: unknown): value is TaskStructureRecoveryValue {
  if (key === 'parentId') return value === null || typeof value === 'string';
  if (key === 'displayId') return typeof value === 'string';
  if (key === 'stage') return value === null || (typeof value === 'number' && Number.isInteger(value));
  return typeof value === 'number' && Number.isFinite(value);
}

function isConnectionRecord(value: unknown): value is Connection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const connection = value as Record<string, unknown>;
  if (typeof connection['id'] !== 'string' || connection['id'].length === 0) return false;
  if (typeof connection['source'] !== 'string' || connection['source'].length === 0) return false;
  if (typeof connection['target'] !== 'string' || connection['target'].length === 0) return false;
  for (const key of ['title', 'description', 'updatedAt'] as const) {
    const fieldValue = connection[key];
    if (fieldValue !== undefined && fieldValue !== null && typeof fieldValue !== 'string') return false;
  }
  const deletedAt = connection['deletedAt'];
  if (deletedAt !== undefined && deletedAt !== null && typeof deletedAt !== 'string') return false;
  const relationKind = connection['relationKind'];
  return relationKind === undefined
    || relationKind === 'dependency'
    || relationKind === 'reference';
}

export function isTaskStructureRecoveryReceipt(value: unknown): value is TaskStructureRecoveryReceipt {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as TaskStructureRecoveryReceipt;
  if (receipt.version !== TASK_STRUCTURE_RECOVERY_VERSION || receipt.kind !== 'keep-children-recovery') return false;
  if (typeof receipt.operationId !== 'string' || receipt.operationId.length === 0) return false;
  if (typeof receipt.projectId !== 'string' || receipt.projectId.length === 0) return false;
  if (typeof receipt.deletedTaskId !== 'string' || receipt.deletedTaskId.length === 0) return false;
  if (typeof receipt.createdAt !== 'string' || receipt.createdAt.length === 0) return false;
  if (!Array.isArray(receipt.tasks) || !Array.isArray(receipt.connections)) return false;
  if (typeof receipt.ownerUserId !== 'string' || receipt.ownerUserId.length === 0) return false;
  if (!Number.isInteger(receipt.projectGeneration)) return false;
  if (typeof receipt.witness !== 'object' || receipt.witness === null || !Array.isArray(receipt.witness.taskIds)) return false;
  const { auditUpdatedAt, changeCounts, importDisposition } = receipt.witness;
  if (typeof auditUpdatedAt !== 'object' || auditUpdatedAt === null || Array.isArray(auditUpdatedAt)) return false;
  if (receipt.witness.taskIds.some(id => typeof id !== 'string' || id.length === 0)) return false;
  if (Object.values(auditUpdatedAt).some(value => value !== null && typeof value !== 'string')) return false;
  if (changeCounts !== undefined && (!changeCounts
    || !Number.isInteger(changeCounts.tasks) || changeCounts.tasks < 0
    || !Number.isInteger(changeCounts.connections) || changeCounts.connections < 0)) return false;
  if (importDisposition !== undefined && importDisposition !== 'identity-remapped') return false;
  if (receipt.witness.postStructureTokens !== undefined) {
    if (!receipt.witness.postStructureTokens || typeof receipt.witness.postStructureTokens !== 'object'
      || Array.isArray(receipt.witness.postStructureTokens)) return false;
    for (const [taskId, token] of Object.entries(receipt.witness.postStructureTokens)) {
      if (taskId.length === 0 || !isTaskStructureToken(token)) return false;
    }
  }
  const taskIds = new Set<string>();
  for (const entry of receipt.tasks) {
    if (!entry || typeof entry.taskId !== 'string' || entry.taskId.length === 0 || !entry.fields) return false;
    if (taskIds.has(entry.taskId)) return false;
    taskIds.add(entry.taskId);
    for (const key of STRUCTURAL_FIELDS) {
      const pair = entry.fields[key];
      if (!pair || !Object.prototype.hasOwnProperty.call(pair, 'before') || !Object.prototype.hasOwnProperty.call(pair, 'after')) return false;
      if (!isStructuralFieldValue(key, pair.before) || !isStructuralFieldValue(key, pair.after)) return false;
    }
    if (entry.fields.parkingMeta !== undefined
      && !isParkingMetaField(entry.fields.parkingMeta as unknown)) return false;
  }
  for (const connection of receipt.connections) {
    if (!isConnectionRecord(connection)) return false;
  }
  return true;
}

function refuse(
  reason: TaskStructureRecoveryBlockedReason,
  taskIds: string[] = [],
  connectionIds: string[] = [],
): TaskStructureRecoveryRefusal {
  return { ok: false, reason, taskIds, connectionIds };
}
