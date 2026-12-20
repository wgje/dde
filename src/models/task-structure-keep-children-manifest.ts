/**
 * Operation-bound database manifest for keep-children task deletion.
 *
 * This is a transport/model contract, not a local undo backup. The database
 * remains authoritative for actual pre/post rows and revisions. Content,
 * titles, attachments, tags and attention metadata are intentionally absent.
 */

export const TASK_STRUCTURE_KEEP_CHILDREN_MANIFEST_VERSION = 1 as const;

export type TaskStructureKeepChildrenJsonObject = Record<string, unknown>;

export interface TaskStructureKeepChildrenDeclarationMember {
  taskId: string;
  expectedPreRevision: string;
  parentId: string | null;
  stage: number | null;
  order: number;
  rank: number;
  x: number;
  y: number;
  shortId: string | null;
  deletedAt: string | null;
  parkingMeta: TaskStructureKeepChildrenJsonObject | null;
  postParentId: string | null;
  postStage: number | null;
  postOrder: number;
  postRank: number;
  postX: number;
  postY: number;
  postShortId: string | null;
  postDeletedAt: string | null;
  postParkingMeta: TaskStructureKeepChildrenJsonObject | null;
}

export interface TaskStructureKeepChildrenDeclarationConnection {
  connectionId: string;
}

export interface TaskStructureKeepChildrenDeclaration {
  version: typeof TASK_STRUCTURE_KEEP_CHILDREN_MANIFEST_VERSION;
  operationId: string;
  projectId: string;
  deletedTaskId: string;
  members: TaskStructureKeepChildrenDeclarationMember[];
  /** Connection rows whose deleted_at is part of the same structural operation. */
  connections?: TaskStructureKeepChildrenDeclarationConnection[];
}

export interface TaskStructureKeepChildrenWireMember {
  task_id: string;
  expected_pre_revision: string;
  parent_id: string | null;
  stage: number | null;
  order: number;
  rank: number;
  x: number;
  y: number;
  short_id: string | null;
  deleted_at: string | null;
  parking_meta: TaskStructureKeepChildrenJsonObject | null;
  post_parent_id: string | null;
  post_stage: number | null;
  post_order: number;
  post_rank: number;
  post_x: number;
  post_y: number;
  post_short_id: string | null;
  post_deleted_at: string | null;
  post_parking_meta: TaskStructureKeepChildrenJsonObject | null;
}

export interface TaskStructureKeepChildrenRpcPayload {
  operation_id: string;
  project_id: string;
  deleted_task_id: string;
  members: TaskStructureKeepChildrenWireMember[];
  connections: Array<{ connection_id: string }>;
}

export interface TaskStructureKeepChildrenRestoreRpcPayload {
  operation_id: string;
  restore_operation_id: string;
  manifest_digest: string;
}


export interface TaskStructureProjectionReconciliation {
  required: boolean;
  cleared: boolean;
  reason: string;
  entity_type: 'task' | 'connection';
  entity_id: string;
  source_operation_id: string;
  restore_operation_id: string;
  manifest_digest: string;
  projection_operation_id?: string | null;
  restore_version?: Record<string, unknown> | null;
  evidence_digest?: string;
}

export interface TaskStructureReconciliation {
  tasks: TaskStructureProjectionReconciliation[];
  connections: TaskStructureProjectionReconciliation[];
}
export interface TaskStructureKeepChildrenMemberReceipt {
  taskId: string;
  preRevision: string;
  postRevision: string;
}

export interface TaskStructureKeepChildrenAppliedReceipt {
  status: 'applied' | 'idempotent-replay';
  operationId: string;
  projectId: string;
  memberCount: number;
  connectionCount: number;
  connectionIds: string[];
  requestDigest: string;
  manifestDigest: string;
  members: TaskStructureKeepChildrenMemberReceipt[];
}

export interface TaskStructureKeepChildrenRestoreReceipt {
  status: 'applied' | 'idempotent-replay';
  reconciliation?: TaskStructureReconciliation;
  operationId: string;
  restoreOperationId: string;
  projectId: string;
  manifestDigest: string;
  restoredCount: number;
  connectionCount: number;
  connectionIds: string[];
  members: Array<{ taskId: string; restoredRevision: string }>;
}

const DECIMAL_UINT = /^(0|[1-9][0-9]*)$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const MAX_DATABASE_REVISION = '9223372036854775807';

export class TaskStructureKeepChildrenManifestError extends Error {
  constructor(readonly reason: string, message?: string) {
    super(message ?? reason);
    this.name = 'TaskStructureKeepChildrenManifestError';
  }
}

export function assertCanonicalUuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new TaskStructureKeepChildrenManifestError(`invalid-${label}`);
  }
  return value;
}

export function assertDecimalRevision(value: unknown, label = 'revision'): string {
  if (typeof value !== 'string' || !DECIMAL_UINT.test(value)
    || value.length > MAX_DATABASE_REVISION.length
    || (value.length === MAX_DATABASE_REVISION.length && value > MAX_DATABASE_REVISION)) {
    throw new TaskStructureKeepChildrenManifestError(`invalid-${label}`);
  }
  const normalized = value === '0' ? '0' : value.replace(/^0+/, '');
  return normalized;
}

export function assertSha256Digest(value: unknown, label = 'digest'): string {
  if (typeof value !== 'string' || !HEX_SHA256.test(value)) {
    throw new TaskStructureKeepChildrenManifestError(`invalid-${label}`);
  }
  return value;
}

export function buildTaskStructureKeepChildrenRpcPayload(
  declaration: TaskStructureKeepChildrenDeclaration,
): TaskStructureKeepChildrenRpcPayload {
  validateTaskStructureKeepChildrenDeclaration(declaration);
  return {
    operation_id: declaration.operationId,
    project_id: declaration.projectId,
    deleted_task_id: declaration.deletedTaskId,
    members: declaration.members.map(member => ({
      task_id: member.taskId,
      expected_pre_revision: member.expectedPreRevision,
      parent_id: member.parentId,
      stage: member.stage,
      order: member.order,
      rank: member.rank,
      x: member.x,
      y: member.y,
      short_id: member.shortId,
      deleted_at: member.deletedAt,
      parking_meta: member.parkingMeta,
      post_parent_id: member.postParentId,
      post_stage: member.postStage,
      post_order: member.postOrder,
      post_rank: member.postRank,
      post_x: member.postX,
      post_y: member.postY,
      post_short_id: member.postShortId,
      post_deleted_at: member.postDeletedAt,
      post_parking_meta: member.postParkingMeta,
    })),
    connections: (declaration.connections ?? []).map(connection => ({
      connection_id: connection.connectionId,
    })),
  };
}

export function validateTaskStructureKeepChildrenDeclaration(
  declaration: TaskStructureKeepChildrenDeclaration,
): void {
  if (!declaration || declaration.version !== TASK_STRUCTURE_KEEP_CHILDREN_MANIFEST_VERSION) {
    throw new TaskStructureKeepChildrenManifestError('invalid-version');
  }
  assertCanonicalUuid(declaration.operationId, 'operationId');
  assertCanonicalUuid(declaration.projectId, 'projectId');
  assertCanonicalUuid(declaration.deletedTaskId, 'deletedTaskId');
  if (!Array.isArray(declaration.members) || declaration.members.length < 1) {
    throw new TaskStructureKeepChildrenManifestError('member-set-incomplete');
  }

  const ids = new Set<string>();
  for (const member of declaration.members) {
    const id = validateDeclarationMember(member);
    if (ids.has(id)) throw new TaskStructureKeepChildrenManifestError('duplicate-member');
    ids.add(id);
  }

  validateDeclarationConnections(declaration.connections);

  const parent = declaration.members.find(member => sameUuid(member.taskId, declaration.deletedTaskId));
  if (!parent) throw new TaskStructureKeepChildrenManifestError('missing-deleted-task');
  if (parent.postDeletedAt === null) {
    throw new TaskStructureKeepChildrenManifestError('missing-deleted-postimage');
  }
  if (parent.postStage !== null || parent.postParkingMeta !== null
    || !sameNullableUuid(parent.postParentId, parent.parentId)) {
    throw new TaskStructureKeepChildrenManifestError('invalid-deleted-postimage');
  }

  for (const member of declaration.members) {
    if (sameUuid(member.taskId, declaration.deletedTaskId)) continue;
    if (member.deletedAt !== null || member.postDeletedAt !== null) {
      throw new TaskStructureKeepChildrenManifestError('non-parent-deletion');
    }
    if (member.parentId !== null && sameUuid(member.parentId, declaration.deletedTaskId)) {
      if (!sameNullableUuid(member.postParentId, parent.parentId)) {
        throw new TaskStructureKeepChildrenManifestError('invalid-promoted-parent');
      }
      continue;
    }
    if (!sameNullableUuid(member.postParentId, member.parentId)) {
      throw new TaskStructureKeepChildrenManifestError('non-child-member-move');
    }
  }
}

function validateDeclarationConnections(
  connections: TaskStructureKeepChildrenDeclaration['connections'],
): void {
  if (connections !== undefined && !Array.isArray(connections)) {
    throw new TaskStructureKeepChildrenManifestError('invalid-connection-set');
  }
  const connectionIds = new Set<string>();
  for (const connection of connections ?? []) {
    assertReceiptRecord(connection);
    const id = assertCanonicalUuid(connection.connectionId, 'connection.connectionId').toLowerCase();
    if (connectionIds.has(id)) throw new TaskStructureKeepChildrenManifestError('duplicate-connection');
    connectionIds.add(id);
  }
}

function validateDeclarationMember(member: TaskStructureKeepChildrenDeclarationMember): string {
  assertReceiptRecord(member);
  const id = assertCanonicalUuid(member.taskId, 'member.taskId').toLowerCase();
  assertDecimalRevision(member.expectedPreRevision, 'member.expectedPreRevision');
  assertNullableUuid(member.parentId, 'member.parentId');
  assertNullableUuid(member.postParentId, 'member.postParentId');
  assertTimestampOrNull(member.deletedAt, 'member.deletedAt');
  assertTimestampOrNull(member.postDeletedAt, 'member.postDeletedAt');
  assertJsonObjectOrNull(member.parkingMeta, 'member.parkingMeta');
  assertJsonObjectOrNull(member.postParkingMeta, 'member.postParkingMeta');
  if (member.deletedAt !== null) {
    throw new TaskStructureKeepChildrenManifestError('member-not-active');
  }
  validatePreStructure(member, false);
  validatePreStructure(member, true);
  return id;
}

function validatePreStructure(member: TaskStructureKeepChildrenDeclarationMember, post: boolean): void {
  const prefix = post ? 'member.post' : 'member.pre';
  const stage = post ? member.postStage : member.stage;
  const order = post ? member.postOrder : member.order;
  const rank = post ? member.postRank : member.rank;
  const x = post ? member.postX : member.x;
  const y = post ? member.postY : member.y;
  const shortId = post ? member.postShortId : member.shortId;
  if (!Number.isInteger(order)) throw new TaskStructureKeepChildrenManifestError(`invalid-${prefix}-order`);
  if (!Number.isFinite(rank) || rank < 0) {
    throw new TaskStructureKeepChildrenManifestError(`invalid-${prefix}-rank`);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new TaskStructureKeepChildrenManifestError(`invalid-${prefix}-position`);
  }
  if (stage !== null && (!Number.isInteger(stage) || stage < 0)) {
    throw new TaskStructureKeepChildrenManifestError(`invalid-${prefix}-stage`);
  }
  if (shortId !== null && (typeof shortId !== 'string' || shortId.length > 20)) {
    throw new TaskStructureKeepChildrenManifestError(`invalid-${prefix}-short-id`);
  }
}

function assertNullableUuid(value: string | null, label: string): void {
  if (value !== null) assertCanonicalUuid(value, label);
}

function assertTimestampOrNull(value: string | null, label: string): void {
  if (value !== null && (typeof value !== 'string' || Number.isNaN(Date.parse(value)))) {
    throw new TaskStructureKeepChildrenManifestError(`invalid-${label}`);
  }
}

function assertJsonObjectOrNull(
  value: TaskStructureKeepChildrenJsonObject | null,
  label: string,
): void {
  if (value === null) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TaskStructureKeepChildrenManifestError(`invalid-${label}`);
  }
}

export function parseTaskStructureKeepChildrenAppliedReceipt(
  raw: unknown,
  expected?: TaskStructureKeepChildrenDeclaration,
): TaskStructureKeepChildrenAppliedReceipt {
  assertReceiptRecord(raw);
  const status = raw['status'];
  if (status !== 'applied' && status !== 'idempotent-replay') {
    throw new TaskStructureKeepChildrenManifestError('unexpected-status');
  }
  const operationId = assertCanonicalUuid(raw['operation_id'], 'operationId');
  const projectId = assertCanonicalUuid(raw['project_id'], 'projectId');
  const memberCount = raw['member_count'];
  if (typeof memberCount !== 'number' || !Number.isSafeInteger(memberCount) || memberCount < 1) {
    throw new TaskStructureKeepChildrenManifestError('invalid-member-count');
  }
  const requestDigest = assertSha256Digest(raw['request_digest'], 'requestDigest');
  const manifestDigest = assertSha256Digest(raw['manifest_digest'], 'manifestDigest');
  const members = raw['members'];
  if (!Array.isArray(members) || members.length !== memberCount) {
    throw new TaskStructureKeepChildrenManifestError('member-count-mismatch');
  }
  const connectionIds = parseReceiptConnections(raw, true);
  const seen = new Set<string>();
  const receipt: TaskStructureKeepChildrenAppliedReceipt = {
    status,
    operationId,
    projectId,
    memberCount,
    connectionCount: connectionIds.length,
    connectionIds,
    requestDigest,
    manifestDigest,
    members: members.map(member => {
      assertReceiptRecord(member);
      const record = member;
      const preRevision = assertDecimalRevision(record['pre_revision'], 'receipt.preRevision');
      const postRevision = assertDecimalRevision(record['post_revision'], 'receipt.postRevision');
      if (BigInt(postRevision) !== BigInt(preRevision) + 1n) {
        throw new TaskStructureKeepChildrenManifestError('invalid-revision-transition');
      }
      return {
        taskId: uniqueReceiptTaskId(record['task_id'], seen), preRevision, postRevision,
      };
    }),
  };
  if (expected) assertAppliedReceiptBinding(receipt, expected);
  return receipt;
}

export function parseTaskStructureKeepChildrenRestoreReceipt(
  raw: unknown,
  expected?: { request: TaskStructureKeepChildrenRestoreRpcPayload; applied: TaskStructureKeepChildrenAppliedReceipt },
): TaskStructureKeepChildrenRestoreReceipt {
  assertReceiptRecord(raw);
  const status = raw['status'];
  if (status !== 'applied' && status !== 'idempotent-replay') {
    throw new TaskStructureKeepChildrenManifestError('unexpected-status');
  }
  const operationId = assertCanonicalUuid(raw['operation_id'], 'operationId');
  const restoreOperationId = assertCanonicalUuid(raw['restore_operation_id'], 'restoreOperationId');
  const projectId = assertCanonicalUuid(raw['project_id'], 'projectId');
  const manifestDigest = assertSha256Digest(raw['manifest_digest'], 'manifestDigest');
  const restoredCount = raw['restored_count'];
  if (typeof restoredCount !== 'number' || !Number.isSafeInteger(restoredCount) || restoredCount < 1) {
    throw new TaskStructureKeepChildrenManifestError('invalid-restored-count');
  }
  const members = raw['members'];
  if (!Array.isArray(members) || members.length !== restoredCount) {
    throw new TaskStructureKeepChildrenManifestError('restore-member-count-mismatch');
  }
  const connectionIds = parseReceiptConnections(raw, false);
  if (raw['restored_connection_count'] !== connectionIds.length) {
    throw new TaskStructureKeepChildrenManifestError('restored-connection-count-mismatch');
  }
  const seen = new Set<string>();
  const receipt: TaskStructureKeepChildrenRestoreReceipt = {
    status,
    operationId,
    restoreOperationId,
    projectId,
    manifestDigest,
    restoredCount,
    connectionCount: connectionIds.length,
    connectionIds,
    members: members.map(member => {
      assertReceiptRecord(member);
      const record = member;
      return {
        taskId: uniqueReceiptTaskId(record['task_id'], seen),
        restoredRevision: assertDecimalRevision(record['restored_revision'], 'restore.restoredRevision'),
      };
    }),
  };
  if (expected) assertRestoreReceiptBinding(receipt, expected);
  return receipt;
}

function parseReceiptConnections(raw: Record<string, unknown>, forward: boolean): string[] {
  const count = raw['connection_count'];
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new TaskStructureKeepChildrenManifestError('invalid-connection-count');
  }
  const rows = raw[forward ? 'connection_manifest' : 'connection_ids'];
  if (!Array.isArray(rows) || rows.length !== count) {
    throw new TaskStructureKeepChildrenManifestError('connection-count-mismatch');
  }
  const seen = new Set<string>();
  return rows.map(row => {
    if (forward) assertReceiptRecord(row);
    const id = assertCanonicalUuid(forward ? row['connection_id'] : row, 'receipt.connectionId');
    const key = id.toLowerCase();
    if (seen.has(key)) throw new TaskStructureKeepChildrenManifestError('duplicate-receipt-connection');
    seen.add(key);
    return id;
  });
}

function sameUuidSet(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false;
  const identities = new Set(expected.map(id => id.toLowerCase()));
  return identities.size === expected.length && actual.every(id => identities.has(id.toLowerCase()));
}

function assertReceiptRecord(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TaskStructureKeepChildrenManifestError('malformed-receipt-member');
  }
}

function uniqueReceiptTaskId(value: unknown, seen: Set<string>): string {
  const taskId = assertCanonicalUuid(value, 'receipt.taskId');
  const identity = taskId.toLowerCase();
  if (seen.has(identity)) throw new TaskStructureKeepChildrenManifestError('duplicate-receipt-member');
  seen.add(identity);
  return taskId;
}

function sameNullableUuid(left: string | null, right: string | null): boolean {
  return left === null || right === null ? left === right : sameUuid(left, right);
}

function sameUuid(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function assertAppliedReceiptBinding(
  receipt: TaskStructureKeepChildrenAppliedReceipt, expected: TaskStructureKeepChildrenDeclaration,
): void {
  validateTaskStructureKeepChildrenDeclaration(expected);
  const members = new Map(expected.members.map(member => [member.taskId.toLowerCase(), member]));
  if (!sameUuid(receipt.operationId, expected.operationId) || !sameUuid(receipt.projectId, expected.projectId)
    || !sameUuidSet(receipt.connectionIds, (expected.connections ?? []).map(item => item.connectionId))
    || receipt.memberCount !== members.size || receipt.members.some(member =>
      members.get(member.taskId.toLowerCase())?.expectedPreRevision !== member.preRevision)) {
    throw new TaskStructureKeepChildrenManifestError('applied-receipt-binding-mismatch');
  }
}

function assertRestoreReceiptBinding(
  receipt: TaskStructureKeepChildrenRestoreReceipt,
  expected: { request: TaskStructureKeepChildrenRestoreRpcPayload; applied: TaskStructureKeepChildrenAppliedReceipt },
): void {
  const { request, applied } = expected;
  const members = new Map(applied.members.map(member => [member.taskId.toLowerCase(), member]));
  if (!sameUuid(receipt.operationId, request.operation_id) || !sameUuid(receipt.operationId, applied.operationId)
    || !sameUuid(receipt.restoreOperationId, request.restore_operation_id)
    || !sameUuid(receipt.projectId, applied.projectId) || receipt.manifestDigest !== request.manifest_digest
    || !sameUuidSet(receipt.connectionIds, applied.connectionIds)
    || receipt.manifestDigest !== applied.manifestDigest || receipt.restoredCount !== members.size
    || receipt.members.some(member => {
      const previous = members.get(member.taskId.toLowerCase());
      return !previous || BigInt(member.restoredRevision) !== BigInt(previous.postRevision) + 1n;
    })) {
    throw new TaskStructureKeepChildrenManifestError('restore-receipt-binding-mismatch');
  }
}
