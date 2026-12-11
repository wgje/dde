import {
  buildTaskStructureKeepChildrenDeclarationWithOperation,
  structureValuesEqual,
  type TaskStructureKeepChildrenPlan,
  type TaskStructurePlanValues,
  type TaskStructureRestoreConnection,
  type TaskStructureRestoreConnectionState,
  type TaskStructureRestorePlan,
} from './task-structure-keep-children-plan';
import {
  assertCanonicalUuid,
  assertDecimalRevision,
  assertSha256Digest,
  parseTaskStructureKeepChildrenAppliedReceipt,
  type TaskStructureKeepChildrenAppliedReceipt,
  type TaskStructureKeepChildrenDeclaration,
  type TaskStructureKeepChildrenJsonObject,
} from '../models/task-structure-keep-children-manifest';

export type TaskStructureOperationPlan = TaskStructureKeepChildrenPlan | TaskStructureRestorePlan;
export type TaskStructureManifestDirection = 'forward' | 'inverse';

export interface TaskStructureOperationManifest {
  manifestStatus: 'applied' | 'restored';
  manifestDigest: string;
  restoreOperationId: string | null;
  receipt: TaskStructureKeepChildrenAppliedReceipt;
}

interface SyncRpcResultLike {
  status: string;
  reason?: string;
  raw: unknown;
}

/** Convert the authoritative readback RPC into the exact forward declaration. */
export function buildTaskStructureDeclarationFromReadback(
  result: SyncRpcResultLike,
  plan: TaskStructureKeepChildrenPlan,
  operationId: string,
): TaskStructureKeepChildrenDeclaration {
  if (result.status !== 'ok') {
    throw new Error(`structure preimage read failed: ${result.status}/${result.reason ?? 'unknown'}`);
  }
  const body = requireRecord(result.raw, 'malformed structure preimage');
  if (body['status'] !== 'ok') throw new Error('unexpected structure preimage status');
  assertUuidIdentity(body['project_id'], plan.projectId, 'structure preimage project mismatch');
  const rawMembers = requireArray(body['members'], 'structure preimage member set mismatch');
  if (rawMembers.length !== plan.members.length) throw new Error('structure preimage member set mismatch');

  const planById = new Map(plan.members.map(member => [normalizeUuid(member.taskId), member]));
  const seen = new Set<string>();
  const revisions: Record<string, string> = {};
  for (const raw of rawMembers) {
    const member = requireRecord(raw, 'malformed structure preimage member');
    const taskId = assertCanonicalUuid(member['task_id'], 'preimage.taskId');
    const identity = normalizeUuid(taskId);
    const expected = planById.get(identity);
    if (!expected || seen.has(identity)) throw new Error('structure preimage member identity mismatch');
    seen.add(identity);
    const values = structureValuesFromReadbackMember(member);
    if (!structureValuesEqual(values, expected.pre)) {
      throw new Error(`structure preimage drift: ${taskId}`);
    }
    revisions[identity] = assertDecimalRevision(member['structure_revision']);
  }
  if (seen.size !== planById.size) throw new Error('structure preimage member set mismatch');
  return buildTaskStructureKeepChildrenDeclarationWithOperation(plan, operationId, revisions);
}

export interface TaskStructureRecoveryManifest {
  operationId: string;
  projectId: string;
  deletedTaskId: string;
  manifestDigest: string;
  restorePlan: TaskStructureRestorePlan;
}

/**
 * Build the inverse from a task-scoped server manifest. This is the only
 * cross-device path allowed to synthesize a restore plan: every before/after
 * value still comes from the owner-bound database receipt.
 */
export function parseTaskStructureRecoveryManifest(
  result: SyncRpcResultLike,
  projectId: string,
  deletedTaskId: string,
): TaskStructureRecoveryManifest {
  if (result.status !== 'ok') {
    throw new Error(`structure recovery lookup failed: ${result.status}/${result.reason ?? 'unknown'}`);
  }
  const body = requireRecord(result.raw, 'malformed structure recovery manifest');
  if (body['status'] !== 'ok' || body['manifest_status'] !== 'applied') {
    throw new Error('structure recovery manifest is not an applied envelope');
  }
  assertUuidIdentity(body['project_id'], projectId, 'structure recovery project mismatch');
  assertUuidIdentity(body['deleted_task_id'], deletedTaskId, 'structure recovery deleted task mismatch');
  const operationId = assertCanonicalUuid(body['operation_id'], 'operationId');
  const localStructureRevisions: Record<string, string> = {};
  const members = requireArray(body['members'], 'structure recovery member set mismatch').map(raw => {
    const member = requireRecord(raw, 'malformed structure recovery member');
    const taskId = assertCanonicalUuid(member['task_id'], 'member.taskId');
    localStructureRevisions[normalizeUuid(taskId)] = assertDecimalRevision(member['post_revision']);
    return {
      taskId,
      pre: structureValuesFromManifestMember(member, 'post'),
      post: structureValuesFromManifestMember(member, 'pre'),
    };
  });
  const rawConnections = requireArray(body['connection_manifest'], 'structure recovery connection set mismatch');
  const connectionIds = rawConnections.map(raw =>
    assertCanonicalUuid(requireRecord(raw, 'malformed structure recovery connection')['connection_id'], 'connectionId'));
  const connections = parseRestoreConnections(rawConnections);
  const restorePlan: TaskStructureRestorePlan = {
    version: 1,
    kind: 'keep-children-restore',
    projectId: assertCanonicalUuid(body['project_id'], 'projectId'),
    deletedTaskId: assertCanonicalUuid(body['deleted_task_id'], 'deletedTaskId'),
    operationId,
    members,
    connectionIds,
    ...(connections ? { connections } : {}),
    localStructureRevisions,
  };
  const manifest = parseTaskStructureOperationManifest(result, restorePlan, operationId, 'inverse');
  return {
    operationId,
    projectId: restorePlan.projectId,
    deletedTaskId: restorePlan.deletedTaskId,
    manifestDigest: manifest.manifestDigest,
    restorePlan,
  };
}

/**
 * Parse `sync_get_task_structure_operation_v1`'s real `ok` envelope without
 * broadening the applied-receipt model. The envelope is first bound to the
 * originating plan, then converted to the exact applied receipt it represents.
 */
export function parseTaskStructureOperationManifest(
  result: SyncRpcResultLike,
  plan: TaskStructureOperationPlan,
  operationId: string,
  direction: TaskStructureManifestDirection,
): TaskStructureOperationManifest {
  if (result.status !== 'ok') {
    throw new Error(`structure manifest read failed: ${result.status}/${result.reason ?? 'unknown'}`);
  }
  const body = requireRecord(result.raw, 'malformed structure manifest');
  if (body['status'] !== 'ok') throw new Error('unexpected structure manifest envelope status');
  const manifestStatus = body['manifest_status'];
  if (manifestStatus !== 'applied' && manifestStatus !== 'restored') {
    throw new Error(`unexpected structure manifest status: ${String(manifestStatus)}`);
  }
  assertUuidIdentity(body['operation_id'], operationId, 'structure manifest operation/project mismatch');
  assertUuidIdentity(body['project_id'], plan.projectId, 'structure manifest operation/project mismatch');
  assertManifestMatchesPlan(body, plan, direction);

  const restoreOperationId = manifestStatus === 'restored'
    ? assertCanonicalUuid(body['restore_operation_id'], 'restoreOperationId')
    : null;
  if (manifestStatus === 'applied' && body['restore_operation_id'] !== null) {
    throw new Error('applied structure manifest unexpectedly has restore operation');
  }

  const receipt = parseTaskStructureKeepChildrenAppliedReceipt(
    { ...body, status: 'applied' },
    declarationFromManifest(body, plan),
  );
  return {
    manifestStatus,
    manifestDigest: assertSha256Digest(body['manifest_digest']),
    restoreOperationId,
    receipt,
  };
}

function parseRestoreConnections(rawConnections: unknown[]): TaskStructureRestoreConnection[] | null {
  if (rawConnections.length === 0) return [];
  const records = rawConnections.map(raw => requireRecord(raw, 'malformed structure recovery connection'));
  if (records.some(record => record['post_deleted_at'] !== undefined)) {
    // Full v3 wire: every row must carry complete pre and post snapshots.
    return records.map(record => {
      const post = parseConnectionSnapshot(record, 'post');
      const pre = parseConnectionSnapshot(record, 'pre');
      return {
        id: assertCanonicalUuid(record['connection_id'], 'connectionId'),
        deletedAt: post.deletedAt,
        post,
        pre,
      };
    });
  }
  if (records.every(record => record['pre_deleted_at'] === undefined)) return null;
  // Legacy v1/v2 wire: only the pre-delete tombstone was emitted. Preserve the
  // historical meaning (ABA tombstone; restore clears to active).
  if (records.some(record => record['pre_deleted_at'] !== null && typeof record['pre_deleted_at'] !== 'string')) {
    throw new Error('malformed structure recovery connection preimage');
  }
  return records.map(record => ({
    id: assertCanonicalUuid(record['connection_id'], 'connectionId'),
    deletedAt: nullableTimestamp(record['pre_deleted_at'], 'connection.preDeletedAt'),
  }));
}

function parseConnectionSnapshot(
  record: Record<string, unknown>,
  prefix: 'pre' | 'post',
): TaskStructureRestoreConnectionState {
  const field = (name: string): unknown => {
    const key = `${prefix}_${name}`;
    if (!(key in record)) throw new Error(`malformed structure recovery connection ${prefix} snapshot`);
    return record[key];
  };
  return {
    projectId: assertCanonicalUuid(field('project_id'), 'connection.projectId'),
    source: assertCanonicalUuid(field('source_id'), 'connection.source'),
    target: assertCanonicalUuid(field('target_id'), 'connection.target'),
    title: nullableString(field('title')),
    description: nullableString(field('description')),
    updatedAt: nullableTimestamp(field('updated_at'), 'connection.updatedAt'),
    deletedAt: nullableTimestamp(field('deleted_at'), 'connection.deletedAt'),
    identityVersion: connectionIdentityVersion(field('identity_version')),
  };
}

function connectionIdentityVersion(value: unknown): 1 | 2 | null {
  const version = nullableInteger(value, 'connection.identityVersion');
  if (version === null) return null;
  if (version !== 1 && version !== 2) throw new Error('invalid connection.identityVersion');
  return version;
}

function assertManifestMatchesPlan(
  body: Record<string, unknown>,
  plan: TaskStructureOperationPlan,
  direction: TaskStructureManifestDirection,
): void {
  const rawMembers = requireArray(body['members'], 'structure manifest member set mismatch');
  if (rawMembers.length !== plan.members.length || Number(body['member_count']) !== plan.members.length) {
    throw new Error('structure manifest member set mismatch');
  }
  const planById = new Map(plan.members.map(member => [normalizeUuid(member.taskId), member]));
  const localStructureRevisionByTask = plan.kind === 'keep-children-restore'
    ? normalizedStructureRevisions(plan.localStructureRevisions)
    : undefined;
  const seenMembers = new Set<string>();
  for (const raw of rawMembers) {
    const member = requireRecord(raw, 'malformed structure manifest member');
    const taskId = assertCanonicalUuid(member['task_id'], 'manifest.taskId');
    const identity = normalizeUuid(taskId);
    const expected = planById.get(identity);
    if (!expected || seenMembers.has(identity)) throw new Error('structure manifest member identity mismatch');
    seenMembers.add(identity);
    const expectedLocalRevision = localStructureRevisionByTask?.get(identity);
    if (expectedLocalRevision !== undefined) {
      const manifestLocalRevision = direction === 'forward' ? member['pre_revision'] : member['post_revision'];
      if (assertDecimalRevision(expectedLocalRevision, 'plan.localStructureRevision')
        !== assertDecimalRevision(manifestLocalRevision, 'manifest.localStructureRevision')) {
        throw new Error('structure manifest local revision mismatch');
      }
    }
    const pre = structureValuesFromManifestMember(member, 'pre');
    const post = structureValuesFromManifestMember(member, 'post');
    const expectedPre = direction === 'forward' ? expected.pre : expected.post;
    const expectedPost = direction === 'forward' ? expected.post : expected.pre;
    if (!structureValuesEqual(pre, expectedPre) || !structureValuesEqual(post, expectedPost)) {
      throw new Error('structure manifest pre/post mismatch');
    }
  }
  if (seenMembers.size !== planById.size) throw new Error('structure manifest member set mismatch');
  if (localStructureRevisionByTask
    && localStructureRevisionByTask.size !== planById.size) {
    throw new Error('structure manifest local revision set mismatch');
  }

  const rawConnections = requireArray(body['connection_manifest'], 'structure manifest connection set mismatch');
  if (rawConnections.length !== plan.connectionIds.length
    || Number(body['connection_count']) !== plan.connectionIds.length) {
    throw new Error('structure manifest connection set mismatch');
  }
  const expectedConnections = new Set(plan.connectionIds.map(normalizeUuid));
  const seenConnections = new Set<string>();
  for (const raw of rawConnections) {
    const connection = requireRecord(raw, 'malformed structure manifest connection');
    const connectionId = assertCanonicalUuid(connection['connection_id'], 'manifest.connectionId');
    const identity = normalizeUuid(connectionId);
    if (!expectedConnections.has(identity) || seenConnections.has(identity)) {
      throw new Error('structure manifest connection identity mismatch');
    }
    seenConnections.add(identity);
  }
  if (seenConnections.size !== expectedConnections.size) {
    throw new Error('structure manifest connection set mismatch');
  }
}

function declarationFromManifest(
  body: Record<string, unknown>,
  plan: TaskStructureOperationPlan,
): TaskStructureKeepChildrenDeclaration {
  const rawMembers = body['members'] as unknown[];
  return {
    version: 1,
    operationId: assertCanonicalUuid(body['operation_id'], 'operationId'),
    projectId: assertCanonicalUuid(body['project_id'], 'projectId'),
    deletedTaskId: assertCanonicalUuid(plan.deletedTaskId, 'deletedTaskId'),
    members: rawMembers.map(raw => {
      const member = raw as Record<string, unknown>;
      const pre = structureValuesFromManifestMember(member, 'pre');
      const post = structureValuesFromManifestMember(member, 'post');
      return {
        taskId: assertCanonicalUuid(member['task_id'], 'member.taskId'),
        expectedPreRevision: assertDecimalRevision(member['pre_revision']),
        parentId: pre.parentId,
        stage: pre.stage,
        order: pre.order,
        rank: pre.rank,
        x: pre.x,
        y: pre.y,
        shortId: pre.shortId,
        deletedAt: pre.deletedAt,
        parkingMeta: pre.parkingMeta,
        postParentId: post.parentId,
        postStage: post.stage,
        postOrder: post.order,
        postRank: post.rank,
        postX: post.x,
        postY: post.y,
        postShortId: post.shortId,
        postDeletedAt: post.deletedAt,
        postParkingMeta: post.parkingMeta,
      };
    }),
    connections: (body['connection_manifest'] as unknown[]).map(raw => ({
      connectionId: assertCanonicalUuid((raw as Record<string, unknown>)['connection_id'], 'connection.connectionId'),
    })),
  };
}

function structureValuesFromReadbackMember(member: Record<string, unknown>): TaskStructurePlanValues {
  return {
    parentId: nullableUuid(member['parent_id'], 'preimage.parentId'),
    stage: nullableInteger(member['stage'], 'preimage.stage'),
    order: finiteNumber(member['order'], 'preimage.order'),
    rank: finiteNumber(member['rank'], 'preimage.rank'),
    x: finiteNumber(member['x'], 'preimage.x'),
    y: finiteNumber(member['y'], 'preimage.y'),
    shortId: nullableString(member['short_id']),
    deletedAt: nullableTimestamp(member['deleted_at'], 'preimage.deletedAt'),
    parkingMeta: nullableRecord(member['parking_meta'], 'preimage.parkingMeta'),
  };
}

function structureValuesFromManifestMember(
  member: Record<string, unknown>,
  prefix: 'pre' | 'post',
): TaskStructurePlanValues {
  return {
    parentId: nullableUuid(member[`${prefix}_parent_id`], `${prefix}.parentId`),
    stage: nullableInteger(member[`${prefix}_stage`], `${prefix}.stage`),
    order: finiteNumber(member[`${prefix}_order`], `${prefix}.order`),
    rank: finiteNumber(member[`${prefix}_rank`], `${prefix}.rank`),
    x: finiteNumber(member[`${prefix}_x`], `${prefix}.x`),
    y: finiteNumber(member[`${prefix}_y`], `${prefix}.y`),
    shortId: nullableString(member[`${prefix}_short_id`]),
    deletedAt: nullableTimestamp(member[`${prefix}_deleted_at`], `${prefix}.deletedAt`),
    parkingMeta: nullableRecord(member[`${prefix}_parking_meta`], `${prefix}.parkingMeta`),
  };
}

function requireRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function requireArray(value: unknown, message: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(message);
  return value;
}

function assertUuidIdentity(value: unknown, expected: string, message: string): void {
  const actual = assertCanonicalUuid(value, 'uuid.identity');
  if (normalizeUuid(actual) !== normalizeUuid(expected)) throw new Error(message);
}

function nullableUuid(value: unknown, label: string): string | null {
  return value === null ? null : assertCanonicalUuid(value, label);
}

function nullableString(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error('invalid nullable string');
  return value.length > 0 ? value : null;
}

function nullableTimestamp(value: unknown, label: string): string | null {
  const text = nullableString(value);
  if (text !== null && Number.isNaN(Date.parse(text))) throw new Error(`invalid ${label}`);
  return text;
}

function nullableRecord(value: unknown, label: string): TaskStructureKeepChildrenJsonObject | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid ${label}`);
  return value as TaskStructureKeepChildrenJsonObject;
}

function nullableInteger(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`invalid ${label}`);
  return value;
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`invalid ${label}`);
  return value;
}

function normalizedStructureRevisions(
  revisions: Readonly<Record<string, string>> | undefined,
): Map<string, string> | undefined {
  if (!revisions) return undefined;
  const normalized = new Map<string, string>();
  for (const [taskId, revision] of Object.entries(revisions)) {
    const identity = normalizeUuid(taskId);
    if (normalized.has(identity)) throw new Error('duplicate structure revision identity');
    normalized.set(identity, assertDecimalRevision(revision, 'plan.localStructureRevision'));
  }
  return normalized;
}

function normalizeUuid(value: string): string {
  return value.toLowerCase();
}
