import type { Project, Task, TaskStructureRecoveryReceipt } from '../models';
import {
  assertDecimalRevision,
  type TaskStructureKeepChildrenDeclaration,
  type TaskStructureKeepChildrenDeclarationMember,
} from '../models/task-structure-keep-children-manifest';

export type TaskStructurePlanParkingMeta = Record<string, unknown> | null;

export interface TaskStructurePlanValues {
  parentId: string | null;
  stage: number | null;
  order: number;
  rank: number;
  x: number;
  y: number;
  shortId: string | null;
  deletedAt: string | null;
  parkingMeta: TaskStructurePlanParkingMeta;
}

export interface TaskStructurePlanMember {
  taskId: string;
  pre: TaskStructurePlanValues;
  post: TaskStructurePlanValues;
}

export interface TaskStructureKeepChildrenPlan {
  version: 1;
  kind: 'keep-children';
  projectId: string;
  deletedTaskId: string;
  members: TaskStructurePlanMember[];
  connectionIds: string[];
}

export interface TaskStructureRestoreConnectionState {
  projectId: string;
  source: string;
  target: string;
  title: string | null;
  description: string | null;
  updatedAt: string | null;
  deletedAt: string | null;
  identityVersion: 1 | 2 | null;
}

export interface TaskStructureRestoreConnection {
  id: string;
  /**
   * ABA tombstone used to validate the current local row. Full v3 rows set this
   * to the server post-delete `post_deleted_at`; legacy v1/v2 rows keep the
   * historical `pre_deleted_at` meaning.
   */
  deletedAt: string | null;
  /** Post-delete server state (`post_*`); present on full v3 rows. */
  post?: TaskStructureRestoreConnectionState;
  /** Pre-delete server state applied on restore (`pre_*`); present on full v3 rows. */
  pre?: TaskStructureRestoreConnectionState;
}

export interface TaskStructureRestorePlan {
  version: 1;
  kind: 'keep-children-restore';
  projectId: string;
  deletedTaskId: string;
  operationId: string;
  members: TaskStructurePlanMember[];
  connectionIds: string[];
  /** Server connection preimages when the manifest carries them (newer manifests). */
  connections?: TaskStructureRestoreConnection[];
  /** Exact local structural preimage revisions required by a cross-device restore. */
  localStructureRevisions?: Readonly<Record<string, string>>;
}

export class TaskStructurePlanError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'TaskStructurePlanError';
  }
}

export function buildTaskStructureKeepChildrenPlan(input: {
  beforeProject: Project;
  afterProject: Project;
  deletedTaskId: string;
}): TaskStructureKeepChildrenPlan | null {
  const beforeById = uniqueTasks(input.beforeProject);
  const afterById = uniqueTasks(input.afterProject);
  const deletedBefore = beforeById.get(normalizeUuid(input.deletedTaskId));
  const deletedAfter = afterById.get(normalizeUuid(input.deletedTaskId));
  if (!deletedBefore || deletedBefore.deletedAt) {
    throw new TaskStructurePlanError('deleted-task-missing');
  }
  if (!deletedAfter || !deletedAfter.deletedAt) {
    throw new TaskStructurePlanError('delete-postimage-missing');
  }
  const directChildren = [...beforeById.values()]
    .filter(task => sameUuidIdentity(task.parentId, input.deletedTaskId) && !task.deletedAt)
    .sort((left, right) => left.id.localeCompare(right.id));

  const connectionIds = input.beforeProject.connections
    .filter(connection => !connection.deletedAt
      && (sameUuidIdentity(connection.source, input.deletedTaskId)
        || sameUuidIdentity(connection.target, input.deletedTaskId)))
    .map(connection => connection.id)
    .sort();

  const memberIds = new Set<string>([deletedBefore.id, ...directChildren.map(task => task.id)]);
  for (const task of beforeById.values()) {
    const after = afterById.get(normalizeUuid(task.id));
    if (!after) throw new TaskStructurePlanError('task-removed-from-keep-children');
    if (revisionedStructuralValues(task) !== revisionedStructuralValues(after)) memberIds.add(task.id);
  }

  const members = [...memberIds].sort().map(taskId => {
    const identity = normalizeUuid(taskId);
    const before = beforeById.get(identity);
    const after = afterById.get(identity);
    if (!before || !after) throw new TaskStructurePlanError('member-preimage-missing');
    return { taskId, pre: planValues(before), post: planValues(after) };
  });

  // O(1) member lookup: a wide deleted node with N children must stay O(tasks).
  const memberById = new Map(members.map(member => [normalizeUuid(member.taskId), member]));
  const parent = memberById.get(normalizeUuid(deletedBefore.id));
  if (!parent || parent.post.deletedAt === null || parent.post.stage !== null
    || parent.post.parkingMeta !== null || !sameNullableUuidIdentity(parent.post.parentId, parent.pre.parentId)) {
    throw new TaskStructurePlanError('invalid-deleted-postimage');
  }
  for (const child of directChildren) {
    const member = memberById.get(normalizeUuid(child.id));
    if (!member || member.post.deletedAt !== null
      || !sameNullableUuidIdentity(member.post.parentId, parent.pre.parentId)) {
      throw new TaskStructurePlanError('invalid-promoted-child-postimage');
    }
  }

  return {
    version: 1,
    kind: 'keep-children',
    projectId: input.afterProject.id,
    deletedTaskId: deletedBefore.id,
    members,
    connectionIds,
  };
}

export function buildTaskStructureRestorePlan(input: {
  beforeProject: Project;
  afterProject: Project;
  deletedTaskId: string;
}): TaskStructureRestorePlan {
  const beforeById = uniqueTasks(input.beforeProject);
  const afterById = uniqueTasks(input.afterProject);
  const deletedBefore = beforeById.get(normalizeUuid(input.deletedTaskId));
  const deletedAfter = afterById.get(normalizeUuid(input.deletedTaskId));
  const receipt = deletedBefore?.deletedMeta?.structureRecovery;
  if (!deletedBefore?.deletedAt || !receipt) {
    throw new TaskStructurePlanError('structure-receipt-missing');
  }
  if (!deletedAfter || deletedAfter.deletedAt || deletedAfter.deletedMeta?.structureRecovery) {
    throw new TaskStructurePlanError('restore-postimage-missing');
  }

  const expectedIds = new Map<string, string>();
  const rememberMember = (taskId: string): void => {
    expectedIds.set(normalizeUuid(taskId), taskId);
  };
  rememberMember(deletedBefore.id);
  for (const entry of receipt.tasks ?? []) rememberMember(entry.taskId);
  const members = [...expectedIds.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([identity]) => {
    const before = beforeById.get(identity);
    const after = afterById.get(identity);
    if (!before || !after) throw new TaskStructurePlanError('restore-member-missing');
    return { taskId: before.id, pre: planValues(before), post: planValues(after) };
  });

  assertRestoreMatchesReceipt(receipt, members, deletedBefore);
  return {
    version: 1,
    kind: 'keep-children-restore',
    projectId: input.afterProject.id,
    deletedTaskId: deletedBefore.id,
    operationId: receipt.operationId,
    members,
    connectionIds: (receipt.connections ?? []).map(connection => connection.id).sort(),
  };
}

export function buildTaskStructureKeepChildrenDeclarationWithOperation(
  plan: TaskStructureKeepChildrenPlan,
  operationId: string,
  revisionByTaskId: Readonly<Record<string, string>>,
): TaskStructureKeepChildrenDeclaration {
  const revisions = new Map(
    Object.entries(revisionByTaskId).map(([taskId, revision]) => [normalizeUuid(taskId), revision]),
  );
  return {
    version: 1,
    operationId,
    projectId: plan.projectId,
    deletedTaskId: plan.deletedTaskId,
    members: plan.members.map(member => declarationMember(member, revisions)),
    connections: plan.connectionIds.map(connectionId => ({ connectionId })),
  };
}

export function structureValuesEqual(left: TaskStructurePlanValues, right: TaskStructurePlanValues): boolean {
  return sameNullableUuidIdentity(left.parentId, right.parentId)
    && left.stage === right.stage
    && left.order === right.order
    && left.rank === right.rank
    && left.x === right.x
    && left.y === right.y
    && left.shortId === right.shortId
    && sameTimestampIdentity(left.deletedAt, right.deletedAt)
    && sameParkingMeta(left.parkingMeta, right.parkingMeta);
}

function declarationMember(
  member: TaskStructurePlanMember,
  revisions: ReadonlyMap<string, string>,
): TaskStructureKeepChildrenDeclarationMember {
  const revision = revisions.get(normalizeUuid(member.taskId));
  if (revision === undefined) throw new TaskStructurePlanError('missing-structure-revision');
  return {
    taskId: member.taskId,
    expectedPreRevision: assertDecimalRevision(revision, 'member.expectedPreRevision'),
    parentId: member.pre.parentId,
    stage: member.pre.stage,
    order: member.pre.order,
    rank: member.pre.rank,
    x: member.pre.x,
    y: member.pre.y,
    shortId: member.pre.shortId,
    deletedAt: member.pre.deletedAt,
    parkingMeta: member.pre.parkingMeta,
    postParentId: member.post.parentId,
    postStage: member.post.stage,
    postOrder: member.post.order,
    postRank: member.post.rank,
    postX: member.post.x,
    postY: member.post.y,
    postShortId: member.post.shortId,
    postDeletedAt: member.post.deletedAt,
    postParkingMeta: member.post.parkingMeta,
  };
}

function assertRestoreMatchesReceipt(
  receipt: TaskStructureRecoveryReceipt,
  members: TaskStructurePlanMember[],
  deletedBefore: Task,
): void {
  // O(1) receipt binding: inverse must stay O(tasks + receipt.tasks).
  const memberById = new Map(members.map(member => [normalizeUuid(member.taskId), member]));
  const parent = memberById.get(normalizeUuid(receipt.deletedTaskId));
  if (!parent || parent.post.deletedAt !== null
    || !sameNullableUuidIdentity(parent.post.parentId, deletedBefore.deletedMeta?.parentId)
    || parent.post.stage !== deletedBefore.deletedMeta?.stage
    || parent.post.order !== deletedBefore.deletedMeta?.order
    || parent.post.rank !== deletedBefore.deletedMeta?.rank
    || parent.post.x !== deletedBefore.deletedMeta?.x
    || parent.post.y !== deletedBefore.deletedMeta?.y
    || parent.post.shortId !== (deletedBefore.shortId ?? null)
    || !sameParkingMeta(parent.post.parkingMeta, deletedBefore.deletedMeta?.parkingMeta ?? null)) {
    throw new TaskStructurePlanError('restore-parent-receipt-mismatch');
  }
  for (const entry of receipt.tasks ?? []) {
    const member = memberById.get(normalizeUuid(entry.taskId));
    if (!member
      || !sameNullableUuidIdentity(member.post.parentId, entry.fields.parentId.before)
      || member.post.stage !== entry.fields.stage.before
      || member.post.order !== entry.fields.order.before
      || member.post.rank !== entry.fields.rank.before
      || member.post.x !== entry.fields.x.before
      || member.post.y !== entry.fields.y.before
      // displayId is a local projection derived from the parent chain. Promotion
      // legitimately changes it; the receipt restores it directly and the remote
      // plan carries the stable shortId instead.
      || member.pre.shortId !== member.post.shortId
      || !sameParkingMeta(member.pre.parkingMeta, member.post.parkingMeta)) {
      throw new TaskStructurePlanError('restore-member-receipt-mismatch');
    }
  }
}

function sameParkingMeta(left: unknown, right: unknown): boolean {
  return stableValue(left ?? null) === stableValue(right ?? null);
}

function uniqueTasks(project: Project): Map<string, Task> {
  const byId = new Map<string, Task>();
  for (const task of project.tasks) {
    const identity = normalizeUuid(task.id);
    if (byId.has(identity)) throw new TaskStructurePlanError('duplicate-task-id');
    byId.set(identity, task);
  }
  return byId;
}

function planValues(task: Task): TaskStructurePlanValues {
  return {
    parentId: task.parentId ?? null,
    stage: task.stage ?? null,
    order: task.order,
    rank: task.rank,
    x: task.x,
    y: task.y,
    shortId: task.shortId ?? null,
    deletedAt: task.deletedAt ?? null,
    parkingMeta: (task.parkingMeta ?? null) as unknown as TaskStructurePlanParkingMeta,
  };
}

function revisionedStructuralValues(task: Task): string {
  const values = planValues(task);
  return stableValue({
    ...values,
    parentId: values.parentId === null ? null : normalizeUuid(values.parentId),
    deletedAt: normalizeTimestamp(values.deletedAt),
    parkingMeta: values.parkingMeta,
  });
}

function normalizeUuid(value: string): string {
  return value.toLowerCase();
}

function sameUuidIdentity(left: string | null | undefined, right: string | null | undefined): boolean {
  return typeof left === 'string' && typeof right === 'string'
    && normalizeUuid(left) === normalizeUuid(right);
}

function sameNullableUuidIdentity(left: string | null | undefined, right: unknown): boolean {
  const rightValue = right === null || right === undefined ? null : typeof right === 'string' ? right : undefined;
  if (left === null || left === undefined || rightValue === null || rightValue === undefined) {
    return (left ?? null) === rightValue;
  }
  return sameUuidIdentity(left, rightValue);
}

function sameTimestampIdentity(left: string | null, right: string | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  const leftMillis = Date.parse(left);
  const rightMillis = Date.parse(right);
  return Number.isFinite(leftMillis) && Number.isFinite(rightMillis) && leftMillis === rightMillis;
}

function normalizeTimestamp(value: string | null): number | string | null {
  if (value === null) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : value;
}

function stableValue(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableValue).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + stableValue(record[key])).join(',') + '}';
}
