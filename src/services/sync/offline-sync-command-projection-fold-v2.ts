import { sha256HexSync } from '../../utils/sha256-sync';
import type {
  HybridLogicalClock,
  JsonObject,
  JsonValue,
  OfflineSyncEntityType,
} from './offline-sync-command-envelope';

/** Isolated v2 candidate; v1 capture and server materialization integration remain HOLD. */

export const OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION = 2 as const;

const ENTITY_TYPES = new Set<OfflineSyncEntityType>([
  'project', 'task', 'connection', 'black_box_entry', 'focus_routine', 'attachment',
  'preference', 'focus_session', 'routine_task', 'routine_completion',
]);
const RECEIPT_STATUSES = new Set([
  'pending', 'sent', 'acked', 'unknown', 'superseded', 'rejected',
]);
const SUPPORTED_TASK_COMMAND_ROUTES = new Set([
  'task.create', 'task.update', 'task.delete', 'task.restore', 'task.permanently_delete',
  'task.move', 'task.reorder', 'task.detach', 'task.assign', 'task.tags.update',
  'task.parking_meta.update', 'task.attention_items.update', 'task.todo.update',
]);
const COMMAND_FIELDS = new Set([
  'schemaVersion', 'operationId', 'idempotencyKey', 'ownerUserId', 'installationId',
  'deviceId', 'logicalClock', 'entityType', 'entityId', 'projectId', 'command',
  'intent', 'baseVersion', 'baseUpdatedAt', 'normalizedResultPatch',
  'dependencyOperationIds', 'createdAtIso', 'receipt',
]);
const CLOCK_FIELDS = new Set(['physicalMs', 'logical']);
const RECEIPT_FIELDS = new Set(['status', 'acknowledgedAtIso', 'remoteResult']);
const JOURNAL_ENTRY_FIELDS = new Set(['orderKey', 'digest', 'command']);
const BASE_ANCHOR_FIELDS = new Set([
  'kind', 'revision', 'baseStateDigest', 'coveredEntries', 'frontier', 'proofDigest',
]);
const CHECKPOINT_FIELDS = new Set([
  'schemaVersion', 'ownerUserId', 'entityType', 'entityId', 'baseFields', 'baseAnchor',
  'journal', 'frontier', 'state', 'evidence', 'foldedStateDigest', 'status', 'blocked',
]);
const BLOCKED_FIELDS = new Set(['reason', 'detail', 'quarantined', 'rejectedInputs']);
export const OFFLINE_SYNC_PROJECTION_FOLD_V2_MAX_JSON_DEPTH = 100 as const;
const textEncoder = new TextEncoder();

export type OfflineSyncProjectionLifecycleV2 = 'active' | 'deleted' | 'purged';
export type OfflineSyncProjectionCommandReceiptStatusV2 =
  | 'pending' | 'sent' | 'acked' | 'unknown' | 'superseded' | 'rejected';

export interface OfflineSyncCommandReceiptV2 {
  readonly status: OfflineSyncProjectionCommandReceiptStatusV2;
  readonly acknowledgedAtIso?: string;
  readonly remoteResult?: JsonValue;
}

export interface OfflineSyncCommandEnvelopeV2 {
  readonly schemaVersion: typeof OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly ownerUserId: string;
  readonly installationId: string;
  readonly deviceId: string;
  readonly logicalClock: HybridLogicalClock;
  readonly entityType: OfflineSyncEntityType;
  readonly entityId: string;
  readonly projectId?: string;
  readonly command: string;
  readonly intent: JsonObject;
  readonly baseVersion?: number | null;
  readonly baseUpdatedAt?: string | null;
  readonly normalizedResultPatch: JsonObject;
  readonly dependencyOperationIds: readonly string[];
  readonly createdAtIso: string;
  /** Mutable delivery metadata; excluded from the immutable command digest. */
  readonly receipt?: OfflineSyncCommandReceiptV2;
}

export interface OfflineSyncCommandOrderKeyV2 {
  readonly physicalMs: number;
  readonly logical: number;
  readonly deviceId: string;
  readonly operationId: string;
}

export interface OfflineSyncCommandJournalEntryV2 {
  readonly orderKey: OfflineSyncCommandOrderKeyV2;
  readonly digest: string;
  readonly command: OfflineSyncCommandEnvelopeV2;
}

export interface OfflineSyncProjectionFieldVersionV2 {
  readonly orderKey: OfflineSyncCommandOrderKeyV2;
  readonly operationId: string;
  readonly digest: string;
}

export interface OfflineSyncProjectionFoldV2State {
  readonly lifecycle: OfflineSyncProjectionLifecycleV2;
  readonly fields: JsonObject;
  readonly fieldVersions: Readonly<Record<string, OfflineSyncProjectionFieldVersionV2>>;
  readonly frozenFields?: JsonObject;
  readonly frozenFieldVersions?: Readonly<Record<string, OfflineSyncProjectionFieldVersionV2>>;
  readonly tombstone?: OfflineSyncProjectionFieldVersionV2;
  readonly restore?: OfflineSyncProjectionFieldVersionV2;
  readonly permanentDelete?: OfflineSyncProjectionFieldVersionV2;
}

export interface DeleteAppliedEvidenceV2 {
  readonly kind: 'delete-applied';
  readonly operationId: string;
  readonly digest: string;
  readonly orderKey: OfflineSyncCommandOrderKeyV2;
  readonly frozenFieldNames: readonly string[];
  readonly frozenFieldsDigest: string;
}

export interface DeleteAlreadyDeletedEvidenceV2 {
  readonly kind: 'delete-already-deleted';
  readonly operationId: string;
  readonly digest: string;
  readonly orderKey: OfflineSyncCommandOrderKeyV2;
  readonly priorTombstoneOperationId: string;
  readonly priorTombstoneDigest: string;
  readonly priorTombstoneOrderKey: OfflineSyncCommandOrderKeyV2;
}

export interface EditBlockedByTombstoneEvidenceV2 {
  readonly kind: 'edit-blocked-by-tombstone';
  readonly operationId: string;
  readonly digest: string;
  readonly orderKey: OfflineSyncCommandOrderKeyV2;
  readonly tombstoneOperationId: string;
  readonly tombstoneDigest: string;
  readonly tombstoneOrderKey: OfflineSyncCommandOrderKeyV2;
  readonly fieldNames: readonly string[];
}

export interface RestoreAppliedEvidenceV2 {
  readonly kind: 'restore-applied';
  readonly operationId: string;
  readonly digest: string;
  readonly orderKey: OfflineSyncCommandOrderKeyV2;
  readonly restoredFieldNames: readonly string[];
  readonly frozenFieldsDigest: string;
  readonly tombstoneOperationId: string;
  readonly tombstoneDigest: string;
  readonly tombstoneOrderKey: OfflineSyncCommandOrderKeyV2;
}

export interface RestoreWithoutTombstoneEvidenceV2 {
  readonly kind: 'restore-without-tombstone';
  readonly operationId: string;
  readonly digest: string;
  readonly orderKey: OfflineSyncCommandOrderKeyV2;
}

export interface FieldSupersededEvidenceV2 {
  readonly kind: 'field-superseded';
  readonly field: string;
  readonly losingOperationId: string;
  readonly losingDigest: string;
  readonly losingOrderKey: OfflineSyncCommandOrderKeyV2;
  readonly winningOperationId: string;
  readonly winningDigest: string;
  readonly winningOrderKey: OfflineSyncCommandOrderKeyV2;
}

export interface PermanentDeleteAppliedEvidenceV2 {
  readonly kind: 'permanent-delete-applied';
  readonly operationId: string;
  readonly digest: string;
  readonly orderKey: OfflineSyncCommandOrderKeyV2;
}

export interface PermanentDeleteTerminalEvidenceV2 {
  readonly kind: 'permanent-delete-terminal';
  readonly operationId: string;
  readonly digest: string;
  readonly orderKey: OfflineSyncCommandOrderKeyV2;
  readonly permanentDeleteOperationId: string;
  readonly permanentDeleteDigest: string;
  readonly permanentDeleteOrderKey: OfflineSyncCommandOrderKeyV2;
}

export type OfflineSyncProjectionFoldV2Evidence =
  | DeleteAppliedEvidenceV2
  | DeleteAlreadyDeletedEvidenceV2
  | EditBlockedByTombstoneEvidenceV2
  | RestoreAppliedEvidenceV2
  | RestoreWithoutTombstoneEvidenceV2
  | FieldSupersededEvidenceV2
  | PermanentDeleteAppliedEvidenceV2
  | PermanentDeleteTerminalEvidenceV2;

export interface OfflineSyncProjectionFoldV2Frontier {
  readonly revision: number;
  readonly highWaterMark?: OfflineSyncCommandOrderKeyV2;
  readonly operationIds: readonly string[];
  readonly setDigest: string;
}

export type OfflineSyncProjectionFoldV2BaseAnchorKindV2 = 'command-fold-v2-server-checkpoint';

/**
 * Internal integrity binding for the isolated model. Production must accept the
 * anchor only from the v2 server checkpoint; local construction does not prove
 * that a legacy snapshot contains the complete journal.
 */
export interface OfflineSyncProjectionFoldV2BaseAnchor {
  readonly kind: OfflineSyncProjectionFoldV2BaseAnchorKindV2;
  readonly revision: number;
  readonly baseStateDigest: string;
  readonly coveredEntries: readonly OfflineSyncCommandJournalEntryV2[];
  readonly frontier: OfflineSyncProjectionFoldV2Frontier;
  readonly proofDigest: string;
}

export type OfflineSyncProjectionFoldV2BlockReason =
  | 'operation-identity-conflict'
  | 'checkpoint-base-gap'
  | 'owner-entity-binding-mismatch'
  | 'unsupported-command'
  | 'invalid-command'
  | 'invalid-checkpoint';

export interface OfflineSyncProjectionFoldV2Blocked {
  readonly reason: OfflineSyncProjectionFoldV2BlockReason;
  readonly detail: string;
  readonly quarantined: readonly OfflineSyncCommandJournalEntryV2[];
  /** JSON-compatible inputs that cannot form a valid journal entry. */
  readonly rejectedInputs?: readonly { readonly reason: string; readonly raw: JsonValue }[];
}

export interface OfflineSyncProjectionFoldV2Checkpoint {
  readonly schemaVersion: typeof OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION;
  readonly ownerUserId: string;
  readonly entityType: OfflineSyncEntityType;
  readonly entityId: string;
  readonly baseFields: JsonObject;
  readonly baseAnchor?: OfflineSyncProjectionFoldV2BaseAnchor;
  readonly journal: readonly OfflineSyncCommandJournalEntryV2[];
  readonly frontier: OfflineSyncProjectionFoldV2Frontier;
  readonly state: OfflineSyncProjectionFoldV2State | null;
  readonly evidence: readonly OfflineSyncProjectionFoldV2Evidence[];
  readonly foldedStateDigest: string | null;
  readonly status: 'converged' | 'blocked';
  readonly blocked?: OfflineSyncProjectionFoldV2Blocked;
}

export type OfflineSyncProjectionFoldV2Delta =
  | { readonly kind: 'noop' }
  | { readonly kind: 'materialize-active'; readonly fields: JsonObject }
  | { readonly kind: 'soft-delete' }
  | { readonly kind: 'purge' };

export interface OfflineSyncProjectionFoldV2Result {
  readonly checkpoint: OfflineSyncProjectionFoldV2Checkpoint;
  readonly status: 'converged' | 'blocked';
  readonly reason?: OfflineSyncProjectionFoldV2BlockReason;
  readonly deduplicated: boolean;
  readonly rebuilt: boolean;
  readonly delta: OfflineSyncProjectionFoldV2Delta | null;
}

interface CheckpointIdentity {
  readonly ownerUserId: string;
  readonly entityType: OfflineSyncEntityType;
  readonly entityId: string;
}

interface MutableProjectionState {
  lifecycle: OfflineSyncProjectionLifecycleV2;
  fields: Record<string, JsonValue>;
  fieldVersions: Record<string, OfflineSyncProjectionFieldVersionV2>;
  frozenFields?: Record<string, JsonValue>;
  frozenFieldVersions?: Record<string, OfflineSyncProjectionFieldVersionV2>;
  tombstone?: OfflineSyncProjectionFieldVersionV2;
  restore?: OfflineSyncProjectionFieldVersionV2;
  permanentDelete?: OfflineSyncProjectionFieldVersionV2;
}

interface FoldReduction {
  readonly state: OfflineSyncProjectionFoldV2State;
  readonly evidence: readonly OfflineSyncProjectionFoldV2Evidence[];
}

export function compareUtf8BytesV2(left: string, right: string): number {
  const leftBytes = textEncoder.encode(left);
  const rightBytes = textEncoder.encode(right);
  const sharedLength = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < sharedLength; index += 1) {
    if (leftBytes[index] !== rightBytes[index]) return leftBytes[index]! - rightBytes[index]!;
  }
  return leftBytes.length - rightBytes.length;
}

export function createOfflineSyncCommandOrderKeyV2(
  command: Pick<OfflineSyncCommandEnvelopeV2, 'logicalClock' | 'deviceId' | 'operationId'>,
): OfflineSyncCommandOrderKeyV2 {
  if (!isNonNegativeSafeInteger(command.logicalClock.physicalMs)
      || !isNonNegativeSafeInteger(command.logicalClock.logical)
      || !isNonEmptyString(command.deviceId)
      || !isNonEmptyString(command.operationId)) {
    throw new Error('Command order key requires non-negative safe clocks and non-empty device/operation IDs');
  }
  return {
    physicalMs: command.logicalClock.physicalMs,
    logical: command.logicalClock.logical,
    deviceId: command.deviceId,
    operationId: command.operationId,
  };
}

export function compareOfflineSyncCommandOrderV2(
  left: OfflineSyncCommandOrderKeyV2,
  right: OfflineSyncCommandOrderKeyV2,
): number {
  if (left.physicalMs !== right.physicalMs) return left.physicalMs < right.physicalMs ? -1 : 1;
  if (left.logical !== right.logical) return left.logical < right.logical ? -1 : 1;
  const deviceOrder = compareUtf8BytesV2(left.deviceId, right.deviceId);
  if (deviceOrder !== 0) return deviceOrder;
  return compareUtf8BytesV2(left.operationId, right.operationId);
}

function compareJournalEntries(
  left: OfflineSyncCommandJournalEntryV2,
  right: OfflineSyncCommandJournalEntryV2,
): number {
  const order = compareOfflineSyncCommandOrderV2(left.orderKey, right.orderKey);
  return order !== 0 ? order : compareUtf8BytesV2(left.digest, right.digest);
}

interface JsonTraversalFrame {
  readonly kind: 'visit' | 'leave';
  readonly value?: unknown;
  readonly depth?: number;
  readonly object?: object;
}

type CanonicalJsonFrame =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'text'; readonly text: string };

export function canonicalizeOfflineSyncJsonV2(value: unknown): string {
  assertJsonValueBounded(value, 'JSON value');
  const output: string[] = [];
  const stack: CanonicalJsonFrame[] = [{ kind: 'value', value }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'text') {
      output.push(frame.text);
      continue;
    }
    const current = frame.value;
    if (current === null) {
      output.push('null');
    } else if (typeof current === 'string' || typeof current === 'boolean') {
      output.push(JSON.stringify(current));
    } else if (typeof current === 'number') {
      output.push(JSON.stringify(Object.is(current, -0) ? 0 : current));
    } else if (Array.isArray(current)) {
      if (current.length === 0) {
        output.push('[]');
        continue;
      }
      output.push('[');
      stack.push({ kind: 'text', text: ']' });
      for (let index = current.length - 1; index >= 0; index -= 1) {
        stack.push({ kind: 'value', value: current[index] });
        if (index > 0) stack.push({ kind: 'text', text: ',' });
      }
    } else {
      const record = current as Record<string, unknown>;
      const keys = Object.keys(record).sort(compareUtf8BytesV2);
      if (keys.length === 0) {
        output.push('{}');
        continue;
      }
      output.push('{');
      stack.push({ kind: 'text', text: '}' });
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index]!;
        stack.push({ kind: 'value', value: record[key] });
        stack.push({ kind: 'text', text: ':' });
        stack.push({ kind: 'text', text: JSON.stringify(key) });
        if (index > 0) stack.push({ kind: 'text', text: ',' });
      }
    }
  }
  return output.join('');
}

function assertJsonValueBounded(value: unknown, label: string): void {
  const ancestors = new Set<object>();
  const stack: JsonTraversalFrame[] = [{ kind: 'visit', value, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'leave') {
      ancestors.delete(frame.object!);
      continue;
    }
    const current = frame.value;
    const depth = frame.depth ?? 0;
    if (current === null || typeof current === 'boolean') continue;
    if (typeof current === 'string') {
      assertWellFormedUnicode(current, `${label} string`);
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new Error(`${label}: non-finite number`);
      continue;
    }
    if (current === undefined) throw new Error(`${label}: undefined is not JSON`);
    if (typeof current !== 'object') throw new Error(`${label}: unsupported ${typeof current}`);
    if (depth > OFFLINE_SYNC_PROJECTION_FOLD_V2_MAX_JSON_DEPTH) {
      throw new Error(`${label}: depth limit ${OFFLINE_SYNC_PROJECTION_FOLD_V2_MAX_JSON_DEPTH} exceeded`);
    }
    if (ancestors.has(current)) throw new Error(`${label}: cyclic structure`);
    if (Array.isArray(current)) {
      ancestors.add(current);
      stack.push({ kind: 'leave', object: current });
      for (let index = current.length - 1; index >= 0; index -= 1) {
        stack.push({ kind: 'visit', value: current[index], depth: depth + 1 });
      }
      continue;
    }
    const prototype = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`${label}: unsupported non-plain object`);
    }
    ancestors.add(current);
    stack.push({ kind: 'leave', object: current });
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index]!;
      assertWellFormedUnicode(key, `${label} object key`);
      stack.push({ kind: 'visit', value: record[key], depth: depth + 1 });
    }
  }
}

function assertWellFormedUnicode(value: string, label: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xD800 && codeUnit <= 0xDBFF) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) {
        throw new Error(`${label}: ill-formed Unicode surrogate`);
      }
      index += 1;
      continue;
    }
    if (codeUnit >= 0xDC00 && codeUnit <= 0xDFFF) {
      throw new Error(`${label}: ill-formed Unicode surrogate`);
    }
  }
}
function semanticCommandObject(command: OfflineSyncCommandEnvelopeV2): Record<string, unknown> {
  return {
    schemaVersion: command.schemaVersion,
    operationId: command.operationId,
    idempotencyKey: command.idempotencyKey,
    ownerUserId: command.ownerUserId,
    installationId: command.installationId,
    deviceId: command.deviceId,
    logicalClock: {
      physicalMs: command.logicalClock.physicalMs,
      logical: command.logicalClock.logical,
    },
    entityType: command.entityType,
    entityId: command.entityId,
    ...(command.projectId === undefined ? {} : { projectId: command.projectId }),
    command: command.command,
    intent: command.intent,
    ...(command.baseVersion === undefined ? {} : { baseVersion: command.baseVersion }),
    ...(command.baseUpdatedAt === undefined ? {} : { baseUpdatedAt: command.baseUpdatedAt }),
    normalizedResultPatch: command.normalizedResultPatch,
    dependencyOperationIds: command.dependencyOperationIds,
    createdAtIso: command.createdAtIso,
  };
}

export function canonicalizeOfflineSyncCommandV2(command: OfflineSyncCommandEnvelopeV2): string {
  return canonicalizeOfflineSyncJsonV2(semanticCommandObject(command));
}

export function createOfflineSyncCommandV2Digest(command: OfflineSyncCommandEnvelopeV2): string {
  const invalid = validateCommand(command);
  if (invalid !== null) throw new Error(`Invalid fold-v2 command: ${invalid}`);
  return `sha256:${sha256HexSync(canonicalizeOfflineSyncCommandV2(command))}`;
}

export function createOfflineSyncJournalEntryV2(
  command: OfflineSyncCommandEnvelopeV2,
): OfflineSyncCommandJournalEntryV2 {
  const digest = createOfflineSyncCommandV2Digest(command);
  return {
    orderKey: createOfflineSyncCommandOrderKeyV2(command),
    digest,
    command: cloneCommand(command),
  };
}

export function createOfflineSyncProjectionFoldV2BaseAnchor(input: {
  readonly ownerUserId: string;
  readonly entityType: OfflineSyncEntityType;
  readonly entityId: string;
  readonly baseFields: JsonObject;
  readonly revision: number;
  readonly coveredEntries: readonly OfflineSyncCommandJournalEntryV2[];
}): OfflineSyncProjectionFoldV2BaseAnchor {
  const identity = normalizeCheckpointIdentity(input);
  const baseFields = normalizeBaseFields(input.baseFields);
  const coveredEntries = normalizeCoveredEntries(input.coveredEntries, identity, input.revision);
  const frontier = buildFrontier(identity, input.revision, coveredEntries, []);
  const baseStateDigest = createBaseStateDigest(identity, baseFields);
  const proofDigest = createBaseAnchorProofDigest(
    identity,
    input.revision,
    baseFields,
    coveredEntries,
    frontier,
  );
  return {
    kind: 'command-fold-v2-server-checkpoint',
    revision: input.revision,
    baseStateDigest,
    coveredEntries,
    frontier,
    proofDigest,
  };
}

export function createOfflineSyncProjectionFoldV2Checkpoint(input: {
  readonly ownerUserId: string;
  readonly entityType: OfflineSyncEntityType;
  readonly entityId: string;
  readonly baseFields?: JsonObject;
  readonly baseAnchor?: OfflineSyncProjectionFoldV2BaseAnchor;
}): OfflineSyncProjectionFoldV2Checkpoint {
  const identity = normalizeCheckpointIdentity(input);
  const rawBaseFields = input.baseFields ?? {};
  if (!isJsonObject(rawBaseFields)) throw new Error('Checkpoint baseFields must be a JSON object');
  const baseFields = deepCloneJsonObject(rawBaseFields);
  if (input.baseAnchor === undefined && Object.keys(baseFields).length > 0) {
    throw new Error('Non-empty checkpoint base requires a fold-v2 anchor proof');
  }
  const baseAnchor = input.baseAnchor === undefined
    ? undefined
    : validateAndNormalizeBaseAnchor(input.baseAnchor, identity, baseFields);
  const frontier = buildFrontier(identity, baseAnchor?.revision ?? 0, baseAnchor?.coveredEntries ?? [], []);
  const state = activeState(baseFields);
  const evidence: readonly OfflineSyncProjectionFoldV2Evidence[] = [];
  return {
    schemaVersion: OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION,
    ownerUserId: input.ownerUserId,
    entityType: input.entityType,
    entityId: input.entityId,
    baseFields,
    ...(baseAnchor === undefined ? {} : { baseAnchor }),
    journal: [],
    frontier,
    state,
    evidence,
    foldedStateDigest: createFoldedStateDigest(frontier, state, evidence),
    status: 'converged',
  };
}

export function appendOfflineSyncCommandToProjectionFoldV2(
  checkpoint: OfflineSyncProjectionFoldV2Checkpoint,
  command: OfflineSyncCommandEnvelopeV2,
): OfflineSyncProjectionFoldV2Result {
  const verifiedCheckpoint = parseOfflineSyncProjectionFoldV2Checkpoint(
    serializeOfflineSyncProjectionFoldV2Checkpoint(checkpoint),
  );
  assertInputBinding(command, verifiedCheckpoint);
  if (verifiedCheckpoint.status === 'blocked') {
    const invalid = validateCommand(command);
    if (invalid !== null) {
      return invalidCommandResult(verifiedCheckpoint, command, invalid);
    }
    const entry = createOfflineSyncJournalEntryV2(command);
    assertInputBinding(command, checkpointIdentity(verifiedCheckpoint));
    return blockResult(verifiedCheckpoint, verifiedCheckpoint.blocked!.reason,
      verifiedCheckpoint.blocked!.detail, [entry], false);
  }

  const invalid = validateCommand(command);
  if (invalid !== null) {
    return invalidCommandResult(verifiedCheckpoint, command, invalid);
  }

  const entry = createOfflineSyncJournalEntryV2(command);
  const identity = checkpointIdentity(verifiedCheckpoint);
  if (!isSupportedTaskCommand(command)) {
    return blockResult(
      verifiedCheckpoint,
      'unsupported-command',
      'The fold-v2 candidate supports only the authorized task field route',
      [entry],
      false,
    );
  }

  const coveredMatch = verifiedCheckpoint.baseAnchor?.coveredEntries.find(
    candidate => candidate.command.operationId === entry.command.operationId,
  );
  if (coveredMatch !== undefined) {
    if (coveredMatch.digest === entry.digest) return deduplicatedResult(verifiedCheckpoint);
    return identityConflictResult(verifiedCheckpoint, coveredMatch, entry);
  }

  if (verifiedCheckpoint.baseAnchor?.frontier.highWaterMark !== undefined
      && compareOfflineSyncCommandOrderV2(entry.orderKey, verifiedCheckpoint.baseAnchor.frontier.highWaterMark) <= 0) {
    return blockResult(
      verifiedCheckpoint,
      'checkpoint-base-gap',
      'Command sorts at or before the compacted checkpoint base frontier',
      [entry],
      false,
    );
  }

  const existingMatch = verifiedCheckpoint.journal.find(
    candidate => candidate.command.operationId === entry.command.operationId,
  );
  if (existingMatch !== undefined) {
    if (existingMatch.digest === entry.digest) return deduplicatedResult(verifiedCheckpoint);
    return identityConflictResult(verifiedCheckpoint, existingMatch, entry);
  }

  const rebuilt = verifiedCheckpoint.frontier.highWaterMark !== undefined
    && compareOfflineSyncCommandOrderV2(entry.orderKey, verifiedCheckpoint.frontier.highWaterMark) < 0;
  const journal = [...verifiedCheckpoint.journal, entry].sort(compareJournalEntries);
  const reduction = reduceJournal(verifiedCheckpoint.baseFields, journal);
  const frontier = buildFrontier(
    identity,
    verifiedCheckpoint.baseAnchor?.revision ?? 0,
    verifiedCheckpoint.baseAnchor?.coveredEntries ?? [],
    journal,
  );
  const nextCheckpoint: OfflineSyncProjectionFoldV2Checkpoint = {
    ...verifiedCheckpoint,
    journal,
    frontier,
    state: reduction.state,
    evidence: reduction.evidence,
    foldedStateDigest: createFoldedStateDigest(frontier, reduction.state, reduction.evidence),
    status: 'converged',
  };
  return {
    checkpoint: nextCheckpoint,
    status: 'converged',
    deduplicated: false,
    rebuilt,
    delta: createDelta(verifiedCheckpoint.state, reduction.state),
  };
}

export function serializeOfflineSyncProjectionFoldV2Checkpoint(
  checkpoint: OfflineSyncProjectionFoldV2Checkpoint,
): string {
  return canonicalizeOfflineSyncJsonV2(checkpoint);
}

export function parseOfflineSyncProjectionFoldV2Checkpoint(
  raw: string,
): OfflineSyncProjectionFoldV2Checkpoint {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('Invalid fold-v2 checkpoint: malformed JSON');
  }
  if (!isRecord(value)
      || firstUnknownKey(value, CHECKPOINT_FIELDS) !== null
      || value['schemaVersion'] !== OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION
      || !isNonEmptyString(value['ownerUserId'])
      || value['entityType'] !== 'task'
      || !isNonEmptyString(value['entityId'])
      || !isJsonObject(value['baseFields'])
      || !Array.isArray(value['journal'])
      || !isRecord(value['frontier'])
      || (value['state'] !== null && !isRecord(value['state']))
      || !Array.isArray(value['evidence'])
      || (value['foldedStateDigest'] !== null && typeof value['foldedStateDigest'] !== 'string')
      || (value['status'] !== 'converged' && value['status'] !== 'blocked')) {
    throw new Error('Invalid fold-v2 checkpoint: invalid shape');
  }

  const identity: CheckpointIdentity = {
    ownerUserId: value['ownerUserId'],
    entityType: value['entityType'],
    entityId: value['entityId'],
  };
  const baseFields = value['baseFields'] as JsonObject;
  if (value['baseAnchor'] === undefined && Object.keys(baseFields).length > 0) {
    throw new Error('Invalid fold-v2 checkpoint: non-empty base has no anchor proof');
  }
  const baseAnchor = value['baseAnchor'] === undefined
    ? undefined
    : parseBaseAnchor(value['baseAnchor'], identity, baseFields);
  const journal = parseJournalEntries(value['journal'], identity);
  const expectedFrontier = buildFrontier(
    identity,
    baseAnchor?.revision ?? 0,
    baseAnchor?.coveredEntries ?? [],
    journal,
  );
  if (canonicalizeOfflineSyncJsonV2(expectedFrontier) !== canonicalizeOfflineSyncJsonV2(value['frontier'])) {
    throw new Error('Invalid fold-v2 checkpoint: frontier mismatch');
  }

  if (value['status'] === 'blocked') {
    if (value['state'] !== null || value['foldedStateDigest'] !== null
        || value['evidence'].length !== 0 || journal.length !== 0
        || !isRecord(value['blocked'])
        || firstUnknownKey(value['blocked'], BLOCKED_FIELDS) !== null
        || !isBlockReason(value['blocked']['reason'])
        || typeof value['blocked']['detail'] !== 'string'
        || !Array.isArray(value['blocked']['quarantined'])) {
      throw new Error('Invalid fold-v2 checkpoint: invalid blocked state');
    }
    validateQuarantineEntries(value['blocked']['quarantined'], identity);
    const rejectedInputs = value['blocked']['rejectedInputs'];
    if (rejectedInputs !== undefined) {
      if (!Array.isArray(rejectedInputs)
          || !rejectedInputs.every(input => isRecord(input)
            && Object.keys(input).length === 2
            && typeof input['reason'] === 'string'
            && Object.prototype.hasOwnProperty.call(input, 'raw')
            && isJsonValue(input['raw']))) {
        throw new Error('Invalid fold-v2 checkpoint: invalid rejected inputs');
      }
      for (const input of rejectedInputs) assertInputBinding(input['raw'], identity);
      if (canonicalizeOfflineSyncJsonV2(normalizeRejectedInputs(rejectedInputs))
          !== canonicalizeOfflineSyncJsonV2(rejectedInputs)) {
        throw new Error('Invalid fold-v2 checkpoint: rejected inputs are not canonical');
      }
    }
    return value as unknown as OfflineSyncProjectionFoldV2Checkpoint;
  }

  if (value['blocked'] !== undefined) {
    throw new Error('Invalid fold-v2 checkpoint: converged state contains blocked metadata');
  }

  const reduction = reduceJournal(value['baseFields'], journal);
  const expectedDigest = createFoldedStateDigest(expectedFrontier, reduction.state, reduction.evidence);
  if (canonicalizeOfflineSyncJsonV2(reduction.state) !== canonicalizeOfflineSyncJsonV2(value['state'])
      || canonicalizeOfflineSyncJsonV2(reduction.evidence) !== canonicalizeOfflineSyncJsonV2(value['evidence'])
      || expectedDigest !== value['foldedStateDigest']) {
    throw new Error('Invalid fold-v2 checkpoint: folded state mismatch');
  }
  return value as unknown as OfflineSyncProjectionFoldV2Checkpoint;
}

function validateCommand(command: unknown): string | null {
  if (!isRecord(command)) return 'command must be an object';
  const unknownCommandField = firstUnknownKey(command, COMMAND_FIELDS);
  if (unknownCommandField !== null) return `unknown command field: ${unknownCommandField}`;
  if (command['schemaVersion'] !== OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION) {
    return 'schemaVersion must be 2';
  }
  for (const field of [
    'operationId', 'idempotencyKey', 'ownerUserId', 'installationId', 'deviceId',
    'entityId', 'command', 'createdAtIso',
  ] as const) {
    if (!isNonEmptyString(command[field])) return `${field} must be a non-empty string`;
  }
  if (!isEntityType(command['entityType'])) return 'entityType is invalid';
  if (command['projectId'] !== undefined && !isNonEmptyString(command['projectId'])) {
    return 'projectId must be a non-empty string';
  }
  if (!isRecord(command['logicalClock'])
      || firstUnknownKey(command['logicalClock'], CLOCK_FIELDS) !== null
      || !isNonNegativeSafeInteger(command['logicalClock']['physicalMs'])
      || !isNonNegativeSafeInteger(command['logicalClock']['logical'])) {
    return 'logicalClock must contain only non-negative safe integers';
  }
  if (command['baseVersion'] !== undefined && command['baseVersion'] !== null
      && !isSafeInteger(command['baseVersion'])) {
    return 'baseVersion must be a safe integer or null';
  }
  if (command['baseUpdatedAt'] !== undefined && command['baseUpdatedAt'] !== null
      && !isNonEmptyString(command['baseUpdatedAt'])) {
    return 'baseUpdatedAt must be a non-empty string or null';
  }
  if (!isJsonObject(command['intent']) || !isJsonObject(command['normalizedResultPatch'])) {
    return 'intent and normalizedResultPatch must be JSON objects';
  }
  if (!Array.isArray(command['dependencyOperationIds'])
      || !command['dependencyOperationIds'].every(isNonEmptyString)) {
    return 'dependencyOperationIds must be an array of non-empty strings';
  }
  if (command['receipt'] !== undefined && !isReceipt(command['receipt'])) {
    return 'receipt is invalid';
  }
  return null;
}

function isReceipt(value: unknown): value is OfflineSyncCommandReceiptV2 {
  if (!isRecord(value)
      || firstUnknownKey(value, RECEIPT_FIELDS) !== null
      || typeof value['status'] !== 'string'
      || !RECEIPT_STATUSES.has(value['status'])) {
    return false;
  }
  if (value['acknowledgedAtIso'] !== undefined && !isNonEmptyString(value['acknowledgedAtIso'])) {
    return false;
  }
  return value['remoteResult'] === undefined || isJsonValue(value['remoteResult']);
}

function normalizeCheckpointIdentity(input: CheckpointIdentity): CheckpointIdentity {
  if (!isNonEmptyString(input.ownerUserId)
      || !isEntityType(input.entityType)
      || input.entityType !== 'task'
      || !isNonEmptyString(input.entityId)) {
    throw new Error('Fold-v2 candidate checkpoint must bind a non-empty task owner/entity identity');
  }
  return {
    ownerUserId: input.ownerUserId,
    entityType: 'task',
    entityId: input.entityId,
  };
}

function normalizeBaseFields(value: JsonObject): Record<string, JsonValue> {
  if (!isJsonObject(value)) throw new Error('Base fields must be a JSON object');
  return deepCloneJsonObject(value);
}

function normalizeCoveredEntries(
  value: readonly OfflineSyncCommandJournalEntryV2[],
  identity: CheckpointIdentity,
  revision: number,
): readonly OfflineSyncCommandJournalEntryV2[] {
  if (!isNonNegativeSafeInteger(revision) || !Array.isArray(value)) {
    throw new Error('Base anchor revision and covered entries are invalid');
  }
  const normalized = value.map(entry => {
    const validated = validateJournalEntry(entry, identity);
    if (validated === null) throw new Error('Base anchor contains an invalid or unsupported entry');
    return validated;
  });
  if (revision !== normalized.length) {
    throw new Error('Base anchor must retain the complete journal for its revision');
  }
  const sorted = [...normalized].sort(compareJournalEntries);
  ensureUniqueOperationIdentities(sorted);
  return sorted;
}

function createBaseStateDigest(
  identity: CheckpointIdentity,
  baseFields: JsonObject,
): string {
  return `sha256:${sha256HexSync(canonicalizeOfflineSyncJsonV2({
    schemaVersion: OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION,
    kind: 'command-fold-v2-base-state',
    ownerUserId: identity.ownerUserId,
    entityType: identity.entityType,
    entityId: identity.entityId,
    baseFields,
  }))}`;
}

function createBaseAnchorProofDigest(
  identity: CheckpointIdentity,
  revision: number,
  baseFields: JsonObject,
  coveredEntries: readonly OfflineSyncCommandJournalEntryV2[],
  frontier: OfflineSyncProjectionFoldV2Frontier,
): string {
  return `sha256:${sha256HexSync(canonicalizeOfflineSyncJsonV2({
    schemaVersion: OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION,
    kind: 'command-fold-v2-server-checkpoint',
    ownerUserId: identity.ownerUserId,
    entityType: identity.entityType,
    entityId: identity.entityId,
    revision,
    baseStateDigest: createBaseStateDigest(identity, baseFields),
    frontier,
    coveredEntries: coveredEntries.map(entry => ({
      orderKey: entry.orderKey,
      operationId: entry.command.operationId,
      digest: entry.digest,
    })),
  }))}`;
}

function validateAndNormalizeBaseAnchor(
  anchor: OfflineSyncProjectionFoldV2BaseAnchor,
  identity: CheckpointIdentity,
  baseFields: JsonObject,
): OfflineSyncProjectionFoldV2BaseAnchor {
  if (!isRecord(anchor)
      || anchor['kind'] !== 'command-fold-v2-server-checkpoint'
      || !isNonNegativeSafeInteger(anchor['revision'])
      || typeof anchor['baseStateDigest'] !== 'string'
      || typeof anchor['proofDigest'] !== 'string'
      || !Array.isArray(anchor['coveredEntries'])
      || !isRecord(anchor['frontier'])) {
    throw new Error('Invalid fold-v2 base anchor proof');
  }
  const revision = anchor['revision'];
  const coveredEntries = normalizeCoveredEntries(
    anchor['coveredEntries'] as readonly OfflineSyncCommandJournalEntryV2[],
    identity,
    revision,
  );
  if (canonicalizeOfflineSyncJsonV2(anchor['coveredEntries'])
      !== canonicalizeOfflineSyncJsonV2(coveredEntries)) {
    throw new Error('Invalid fold-v2 base anchor: covered journal is not canonical');
  }
  const frontier = buildFrontier(identity, revision, coveredEntries, []);
  const baseStateDigest = createBaseStateDigest(identity, baseFields);
  const proofDigest = createBaseAnchorProofDigest(
    identity,
    revision,
    baseFields,
    coveredEntries,
    frontier,
  );
  if (canonicalizeOfflineSyncJsonV2(frontier) !== canonicalizeOfflineSyncJsonV2(anchor['frontier'])
      || anchor['baseStateDigest'] !== baseStateDigest
      || anchor['proofDigest'] !== proofDigest) {
    throw new Error('Invalid fold-v2 base anchor: proof does not bind identity, base state and complete journal');
  }
  return {
    kind: 'command-fold-v2-server-checkpoint',
    revision,
    baseStateDigest,
    coveredEntries,
    frontier,
    proofDigest,
  };
}

function parseBaseAnchor(
  value: unknown,
  identity: CheckpointIdentity,
  baseFields: JsonObject,
): OfflineSyncProjectionFoldV2BaseAnchor {
  if (!isRecord(value)
      || firstUnknownKey(value, BASE_ANCHOR_FIELDS) !== null
      || value['kind'] !== 'command-fold-v2-server-checkpoint'
      || !isNonNegativeSafeInteger(value['revision'])
      || typeof value['baseStateDigest'] !== 'string'
      || typeof value['proofDigest'] !== 'string'
      || !Array.isArray(value['coveredEntries'])
      || !isRecord(value['frontier'])) {
    throw new Error('Invalid fold-v2 checkpoint: invalid base anchor proof');
  }
  const coveredEntries = parseJournalEntries(value['coveredEntries'], identity);
  if (value['revision'] !== coveredEntries.length) {
    throw new Error('Invalid fold-v2 checkpoint: base anchor journal is incomplete');
  }
  return validateAndNormalizeBaseAnchor({
    kind: 'command-fold-v2-server-checkpoint',
    revision: value['revision'],
    baseStateDigest: value['baseStateDigest'],
    coveredEntries,
    frontier: value['frontier'] as unknown as OfflineSyncProjectionFoldV2Frontier,
    proofDigest: value['proofDigest'],
  } as OfflineSyncProjectionFoldV2BaseAnchor, identity, baseFields);
}

function parseJournalEntries(
  value: readonly unknown[],
  identity: CheckpointIdentity,
): readonly OfflineSyncCommandJournalEntryV2[] {
  const entries: OfflineSyncCommandJournalEntryV2[] = [];
  for (const candidate of value) {
    const entry = validateJournalEntry(candidate, identity);
    if (entry === null) throw new Error('Invalid fold-v2 checkpoint: invalid journal entry');
    entries.push(entry);
  }
  const sorted = [...entries].sort(compareJournalEntries);
  if (canonicalizeOfflineSyncJsonV2(sorted) !== canonicalizeOfflineSyncJsonV2(entries)) {
    throw new Error('Invalid fold-v2 checkpoint: journal is not canonically ordered');
  }
  ensureUniqueOperationIdentities(entries);
  return entries;
}

function compareQuarantinedEntries(
  left: OfflineSyncCommandJournalEntryV2,
  right: OfflineSyncCommandJournalEntryV2,
): number {
  const digestOrder = compareUtf8BytesV2(left.digest, right.digest);
  if (digestOrder !== 0) return digestOrder;
  return compareUtf8BytesV2(
    canonicalizeOfflineSyncCommandV2(left.command),
    canonicalizeOfflineSyncCommandV2(right.command),
  );
}

function validateQuarantineEntries(value: readonly unknown[], identity: CheckpointIdentity): void {
  const entries = value.map(candidate => {
    const entry = validateJournalEntryRecord(candidate);
    if (entry === null) throw new Error('Invalid fold-v2 checkpoint: invalid quarantined entry');
    assertInputBinding(entry.command, identity);
    return entry;
  });
  const sorted = [...entries].sort(compareQuarantinedEntries);
  if (canonicalizeOfflineSyncJsonV2(sorted) !== canonicalizeOfflineSyncJsonV2(entries)) {
    throw new Error('Invalid fold-v2 checkpoint: quarantine is not canonically ordered');
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    const pair = `${entry.command.operationId}\u0000${entry.digest}`;
    if (seen.has(pair)) throw new Error('Invalid fold-v2 checkpoint: duplicate quarantined entry');
    seen.add(pair);
  }
}

function validateJournalEntry(
  value: unknown,
  identity: CheckpointIdentity,
): OfflineSyncCommandJournalEntryV2 | null {
  const entry = validateJournalEntryRecord(value);
  if (entry === null) return null;
  if (entry.command.ownerUserId !== identity.ownerUserId
      || entry.command.entityType !== identity.entityType
      || entry.command.entityId !== identity.entityId
      || !isSupportedTaskCommand(entry.command)) return null;
  return entry;
}
function validateJournalEntryRecord(
  value: unknown,
): OfflineSyncCommandJournalEntryV2 | null {
  if (!isRecord(value)
      || firstUnknownKey(value, JOURNAL_ENTRY_FIELDS) !== null
      || !isRecord(value['orderKey'])) return null;
  const invalid = validateCommand(value['command']);
  if (invalid !== null) return null;
  const command = value['command'] as unknown as OfflineSyncCommandEnvelopeV2;
  if (typeof value['digest'] !== 'string'
      || value['digest'] !== createOfflineSyncCommandV2Digest(command)) return null;
  const expectedOrderKey = createOfflineSyncCommandOrderKeyV2(command);
  if (!isRecord(value['orderKey'])
      || !isNonNegativeSafeInteger(value['orderKey']['physicalMs'])
      || !isNonNegativeSafeInteger(value['orderKey']['logical'])
      || !isNonEmptyString(value['orderKey']['deviceId'])
      || !isNonEmptyString(value['orderKey']['operationId'])
      || canonicalizeOfflineSyncJsonV2(value['orderKey']) !== canonicalizeOfflineSyncJsonV2(expectedOrderKey)) {
    return null;
  }
  return {
    orderKey: expectedOrderKey,
    digest: value['digest'],
    command: cloneCommand(command),
  };
}
function ensureUniqueOperationIdentities(
  entries: readonly OfflineSyncCommandJournalEntryV2[],
): void {
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const prior = seen.get(entry.command.operationId);
    if (prior !== undefined) {
      throw new Error(prior === entry.digest
        ? 'Duplicate operation entry in fold-v2 journal'
        : 'Conflicting operation digests in fold-v2 journal');
    }
    seen.set(entry.command.operationId, entry.digest);
  }
}

function reduceJournal(
  baseFields: JsonObject,
  journal: readonly OfflineSyncCommandJournalEntryV2[],
): FoldReduction {
  let state = activeState(deepCloneJsonObject(baseFields));
  const evidence: OfflineSyncProjectionFoldV2Evidence[] = [];
  for (const entry of [...journal].sort(compareJournalEntries)) {
    const result = applyEntry(state, entry);
    state = result.state;
    evidence.push(...result.evidence);
  }
  return { state, evidence };
}

function applyEntry(
  state: MutableProjectionState,
  entry: OfflineSyncCommandJournalEntryV2,
): { readonly state: MutableProjectionState; readonly evidence: readonly OfflineSyncProjectionFoldV2Evidence[] } {
  const marker = createMarker(entry);
  const command = entry.command;
  if (state.lifecycle === 'purged') {
    const permanentDelete = requireLifecycleMarker(state.permanentDelete, 'permanent delete');
    return {
      state,
      evidence: [{
        kind: 'permanent-delete-terminal',
        operationId: command.operationId,
        digest: entry.digest,
        orderKey: marker.orderKey,
        permanentDeleteOperationId: permanentDelete.operationId,
        permanentDeleteDigest: permanentDelete.digest,
        permanentDeleteOrderKey: cloneOrderKey(permanentDelete.orderKey),
      }],
    };
  }

  if (isPermanentDeleteCommand(command)) {
    return {
      state: {
        lifecycle: 'purged',
        fields: {},
        fieldVersions: {},
        permanentDelete: marker,
      },
      evidence: [{
        kind: 'permanent-delete-applied',
        operationId: command.operationId,
        digest: entry.digest,
        orderKey: marker.orderKey,
      }],
    };
  }

  if (isDeleteCommand(command)) {
    if (state.lifecycle === 'deleted') {
      const priorTombstone = requireLifecycleMarker(state.tombstone, 'tombstone');
      return {
        state: { ...state, tombstone: marker },
        evidence: [{
          kind: 'delete-already-deleted',
          operationId: command.operationId,
          digest: entry.digest,
          orderKey: marker.orderKey,
          priorTombstoneOperationId: priorTombstone.operationId,
          priorTombstoneDigest: priorTombstone.digest,
          priorTombstoneOrderKey: cloneOrderKey(priorTombstone.orderKey),
        }],
      };
    }
    const frozenFields = deepCloneJsonObject(state.fields);
    const frozenFieldVersions = cloneFieldVersions(state.fieldVersions);
    return {
      state: {
        lifecycle: 'deleted',
        fields: {},
        fieldVersions: {},
        frozenFields,
        frozenFieldVersions,
        tombstone: marker,
      },
      evidence: [{
        kind: 'delete-applied',
        operationId: command.operationId,
        digest: entry.digest,
        orderKey: marker.orderKey,
        frozenFieldNames: sortedFieldNames(frozenFields),
        frozenFieldsDigest: createFrozenFieldsDigest(frozenFields),
      }],
    };
  }

  if (isRestoreCommand(command)) {
    if (state.lifecycle !== 'deleted' || state.frozenFields === undefined) {
      return {
        state,
        evidence: [{
          kind: 'restore-without-tombstone',
          operationId: command.operationId,
          digest: entry.digest,
          orderKey: marker.orderKey,
        }],
      };
    }
    const tombstone = requireLifecycleMarker(state.tombstone, 'tombstone');
    const fields = deepCloneJsonObject(state.frozenFields);
    const fieldVersions = cloneFieldVersions(state.frozenFieldVersions ?? {});
    const evidence: OfflineSyncProjectionFoldV2Evidence[] = [{
      kind: 'restore-applied',
      operationId: command.operationId,
      digest: entry.digest,
      orderKey: marker.orderKey,
      restoredFieldNames: sortedFieldNames(fields),
      frozenFieldsDigest: createFrozenFieldsDigest(fields),
      tombstoneOperationId: tombstone.operationId,
      tombstoneDigest: tombstone.digest,
      tombstoneOrderKey: cloneOrderKey(tombstone.orderKey),
    }];
    for (const field of sortedFieldNames(command.normalizedResultPatch)) {
      const priorVersion = getOwn(fieldVersions, field);
      if (priorVersion !== undefined) {
        evidence.push({
          kind: 'field-superseded',
          field,
          losingOperationId: priorVersion.operationId,
          losingDigest: priorVersion.digest,
          losingOrderKey: cloneOrderKey(priorVersion.orderKey),
          winningOperationId: command.operationId,
          winningDigest: entry.digest,
          winningOrderKey: cloneOrderKey(marker.orderKey),
        });
      }
      defineOwn(fields, field, deepCloneJsonValue(command.normalizedResultPatch[field] as JsonValue));
      defineOwn(fieldVersions, field, marker);
    }
    return {
      state: {
        lifecycle: 'active',
        fields,
        fieldVersions,
        restore: marker,
      },
      evidence,
    };
  }

  if (state.lifecycle === 'deleted') {
    const tombstone = requireLifecycleMarker(state.tombstone, 'tombstone');
    return {
      state,
      evidence: [{
        kind: 'edit-blocked-by-tombstone',
        operationId: command.operationId,
        digest: entry.digest,
        orderKey: marker.orderKey,
        tombstoneOperationId: tombstone.operationId,
        tombstoneDigest: tombstone.digest,
        tombstoneOrderKey: cloneOrderKey(tombstone.orderKey),
        fieldNames: sortedFieldNames(command.normalizedResultPatch),
      }],
    };
  }

  const fields: Record<string, JsonValue> = { ...state.fields };
  const fieldVersions = cloneFieldVersions(state.fieldVersions);
  const evidence: OfflineSyncProjectionFoldV2Evidence[] = [];
  for (const field of sortedFieldNames(command.normalizedResultPatch)) {
    const priorVersion = getOwn(fieldVersions, field);
    if (priorVersion !== undefined) {
      evidence.push({
        kind: 'field-superseded',
        field,
        losingOperationId: priorVersion.operationId,
        losingDigest: priorVersion.digest,
        losingOrderKey: cloneOrderKey(priorVersion.orderKey),
        winningOperationId: command.operationId,
        winningDigest: entry.digest,
        winningOrderKey: cloneOrderKey(marker.orderKey),
      });
    }
    defineOwn(fields, field, deepCloneJsonValue(command.normalizedResultPatch[field] as JsonValue));
    defineOwn(fieldVersions, field, marker);
  }
  return {
    state: { ...state, fields, fieldVersions },
    evidence,
  };
}

function createFrozenFieldsDigest(fields: JsonObject): string {
  return `sha256:${sha256HexSync(canonicalizeOfflineSyncJsonV2({
    schemaVersion: OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION,
    kind: 'command-fold-v2-frozen-fields',
    fields,
  }))}`;
}

function requireLifecycleMarker(
  marker: OfflineSyncProjectionFieldVersionV2 | undefined,
  label: string,
): OfflineSyncProjectionFieldVersionV2 {
  if (marker === undefined) throw new Error(`Fold-v2 ${label} state is missing its version marker`);
  return marker;
}
function activeState(fields: Record<string, JsonValue>): MutableProjectionState {
  return { lifecycle: 'active', fields, fieldVersions: {} };
}

function createMarker(entry: OfflineSyncCommandJournalEntryV2): OfflineSyncProjectionFieldVersionV2 {
  return {
    orderKey: cloneOrderKey(entry.orderKey),
    operationId: entry.command.operationId,
    digest: entry.digest,
  };
}

function createDelta(
  previous: OfflineSyncProjectionFoldV2State | null,
  next: OfflineSyncProjectionFoldV2State,
): OfflineSyncProjectionFoldV2Delta {
  if (previous === null) return { kind: 'noop' };
  if (next.lifecycle === 'purged') {
    return previous.lifecycle === 'purged' ? { kind: 'noop' } : { kind: 'purge' };
  }
  if (next.lifecycle === 'deleted') {
    return previous.lifecycle === 'deleted' ? { kind: 'noop' } : { kind: 'soft-delete' };
  }
  if (previous.lifecycle !== 'active'
      || canonicalizeOfflineSyncJsonV2(previous.fields) !== canonicalizeOfflineSyncJsonV2(next.fields)) {
    return { kind: 'materialize-active', fields: deepCloneJsonObject(next.fields) };
  }
  return { kind: 'noop' };
}

function buildFrontier(
  identity: CheckpointIdentity | null,
  revision: number,
  baseEntries: readonly OfflineSyncCommandJournalEntryV2[],
  journal: readonly OfflineSyncCommandJournalEntryV2[],
): OfflineSyncProjectionFoldV2Frontier {
  const allEntries = [...baseEntries, ...journal].sort(compareJournalEntries);
  const highWaterMark = allEntries.length === 0
    ? undefined
    : cloneOrderKey(allEntries[allEntries.length - 1]!.orderKey);
  const operationIds = allEntries.map(entry => entry.command.operationId);
  const totalRevision = revision + journal.length;
  const digestPayload = {
    schemaVersion: OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION,
    ownerUserId: identity?.ownerUserId ?? null,
    entityType: identity?.entityType ?? null,
    entityId: identity?.entityId ?? null,
    revision: totalRevision,
    entries: allEntries.map(entry => ({
      orderKey: entry.orderKey,
      operationId: entry.command.operationId,
      digest: entry.digest,
    })),
  };
  return {
    revision: totalRevision,
    ...(highWaterMark === undefined ? {} : { highWaterMark }),
    operationIds,
    setDigest: `sha256:${sha256HexSync(canonicalizeOfflineSyncJsonV2(digestPayload))}`,
  };
}

function createFoldedStateDigest(
  frontier: OfflineSyncProjectionFoldV2Frontier,
  state: OfflineSyncProjectionFoldV2State,
  evidence: readonly OfflineSyncProjectionFoldV2Evidence[],
): string {
  return `sha256:${sha256HexSync(canonicalizeOfflineSyncJsonV2({
    schemaVersion: OFFLINE_SYNC_PROJECTION_FOLD_V2_SCHEMA_VERSION,
    frontier,
    state,
    evidence,
  }))}`;
}

function deduplicatedResult(
  checkpoint: OfflineSyncProjectionFoldV2Checkpoint,
): OfflineSyncProjectionFoldV2Result {
  return {
    checkpoint,
    status: 'converged',
    deduplicated: true,
    rebuilt: false,
    delta: { kind: 'noop' },
  };
}

function blockResult(
  checkpoint: OfflineSyncProjectionFoldV2Checkpoint,
  reason: OfflineSyncProjectionFoldV2BlockReason,
  detail: string,
  quarantined: readonly OfflineSyncCommandJournalEntryV2[],
  rebuilt: boolean,
): OfflineSyncProjectionFoldV2Result {
  const normalizedQuarantine = [...checkpoint.journal, ...(checkpoint.blocked?.quarantined ?? []), ...quarantined]
    .filter((entry, index, all) => all.findIndex(candidate => candidate.command.operationId === entry.command.operationId
      && candidate.digest === entry.digest) === index)
    .sort(compareQuarantinedEntries);
  const candidates = [{ reason, detail }];
  if (checkpoint.blocked !== undefined) candidates.push(checkpoint.blocked);
  if (normalizedQuarantine.some(entry => !isSupportedTaskCommand(entry.command))) {
    candidates.push({ reason: 'unsupported-command', detail: 'The fold-v2 candidate supports only the authorized task field route' });
  }
  if (normalizedQuarantine.some((entry, index, all) => all.some((other, otherIndex) => otherIndex !== index
      && other.command.operationId === entry.command.operationId && other.digest !== entry.digest))) {
    candidates.push({ reason: 'operation-identity-conflict', detail: 'The same operation ID produced different immutable command digests' });
  }
  candidates.sort((left, right) => compareUtf8BytesV2(
    canonicalizeOfflineSyncJsonV2({ reason: left.reason, detail: left.detail }),
    canonicalizeOfflineSyncJsonV2({ reason: right.reason, detail: right.detail }),
  ));
  const selected = candidates[0]!;
  const blockedCheckpoint: OfflineSyncProjectionFoldV2Checkpoint = {
    ...checkpoint,
    journal: [],
    frontier: buildFrontier(checkpointIdentity(checkpoint), checkpoint.baseAnchor?.revision ?? 0,
      checkpoint.baseAnchor?.coveredEntries ?? [], []),
    state: null,
    evidence: [],
    foldedStateDigest: null,
    status: 'blocked',
    blocked: { ...checkpoint.blocked, ...selected, quarantined: normalizedQuarantine },
  };
  return {
    checkpoint: blockedCheckpoint,
    status: 'blocked',
    reason: selected.reason,
    deduplicated: canonicalizeOfflineSyncJsonV2(blockedCheckpoint) === canonicalizeOfflineSyncJsonV2(checkpoint),
    rebuilt,
    delta: null,
  };
}

function invalidCommandResult(
  checkpoint: OfflineSyncProjectionFoldV2Checkpoint,
  command: unknown,
  reason: string,
): OfflineSyncProjectionFoldV2Result {
  // Non-JSON input throws without returning a replacement checkpoint; callers
  // must retain the original input rather than receive a lossy success value.
  const raw = JSON.parse(canonicalizeOfflineSyncJsonV2(command)) as JsonValue;
  const result = blockResult(checkpoint, 'invalid-command', reason, [], false);
  const rejectedInputs = normalizeRejectedInputs([...(checkpoint.blocked?.rejectedInputs ?? []), { reason, raw }]);
  const nextCheckpoint = {
    ...result.checkpoint,
    blocked: { ...result.checkpoint.blocked!, rejectedInputs },
  };
  return {
    ...result,
    checkpoint: nextCheckpoint,
    deduplicated: canonicalizeOfflineSyncJsonV2(nextCheckpoint) === canonicalizeOfflineSyncJsonV2(checkpoint),
  };
}

function normalizeRejectedInputs(
  inputs: readonly { readonly reason: string; readonly raw: JsonValue }[],
): readonly { readonly reason: string; readonly raw: JsonValue }[] {
  const deduped = inputs.filter((input, index, all) => all.findIndex(candidate =>
    candidate.reason === input.reason
      && canonicalizeOfflineSyncJsonV2(candidate.raw) === canonicalizeOfflineSyncJsonV2(input.raw)) === index);
  return [...deduped].sort((left, right) => compareUtf8BytesV2(
    canonicalizeOfflineSyncJsonV2({ reason: left.reason, raw: left.raw }),
    canonicalizeOfflineSyncJsonV2({ reason: right.reason, raw: right.raw }),
  ));
}

function assertInputBinding(value: unknown, identity: CheckpointIdentity): void {
  if (!isRecord(value)) return;
  if (Object.prototype.hasOwnProperty.call(value, 'ownerUserId')
      && value['ownerUserId'] !== identity.ownerUserId) {
    throw new Error('Fold-v2 input owner/entity binding mismatch');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'entityType')
      && value['entityType'] !== identity.entityType) {
    throw new Error('Fold-v2 input owner/entity binding mismatch');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'entityId')
      && value['entityId'] !== identity.entityId) {
    throw new Error('Fold-v2 input owner/entity binding mismatch');
  }
}

function identityConflictResult(
  checkpoint: OfflineSyncProjectionFoldV2Checkpoint,
  existing: OfflineSyncCommandJournalEntryV2,
  incoming: OfflineSyncCommandJournalEntryV2,
): OfflineSyncProjectionFoldV2Result {
  return blockResult(checkpoint, 'operation-identity-conflict',
    'The same operation ID produced different immutable command digests', [existing, incoming], false);
}

function checkpointIdentity(value: CheckpointIdentity): CheckpointIdentity {
  return {
    ownerUserId: value.ownerUserId,
    entityType: value.entityType,
    entityId: value.entityId,
  };
}

function cloneOrderKey(key: OfflineSyncCommandOrderKeyV2): OfflineSyncCommandOrderKeyV2 {
  return {
    physicalMs: key.physicalMs,
    logical: key.logical,
    deviceId: key.deviceId,
    operationId: key.operationId,
  };
}

function cloneFieldVersions(
  versions: Readonly<Record<string, OfflineSyncProjectionFieldVersionV2>>,
): Record<string, OfflineSyncProjectionFieldVersionV2> {
  const cloned = createJsonRecord<OfflineSyncProjectionFieldVersionV2>();
  for (const [field, version] of Object.entries(versions)) {
    defineOwn(cloned, field, {
      orderKey: cloneOrderKey(version.orderKey),
      operationId: version.operationId,
      digest: version.digest,
    });
  }
  return cloned;
}

function cloneCommand(command: OfflineSyncCommandEnvelopeV2): OfflineSyncCommandEnvelopeV2 {
  return JSON.parse(canonicalizeOfflineSyncJsonV2(command)) as OfflineSyncCommandEnvelopeV2;
}

function deepCloneJsonObject(value: JsonObject): Record<string, JsonValue> {
  return JSON.parse(canonicalizeOfflineSyncJsonV2(value)) as Record<string, JsonValue>;
}

function createJsonRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function defineOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

function getOwn<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function deepCloneJsonValue(value: JsonValue): JsonValue {
  return JSON.parse(canonicalizeOfflineSyncJsonV2(value)) as JsonValue;
}

function sortedFieldNames(value: JsonObject): string[] {
  return Object.keys(value).sort(compareUtf8BytesV2);
}

function isSupportedTaskCommand(command: OfflineSyncCommandEnvelopeV2): boolean {
  return command.entityType === 'task' && SUPPORTED_TASK_COMMAND_ROUTES.has(command.command);
}

function isDeleteCommand(command: OfflineSyncCommandEnvelopeV2): boolean {
  return command.command === 'task.delete';
}

function isPermanentDeleteCommand(command: OfflineSyncCommandEnvelopeV2): boolean {
  return command.command === 'task.permanently_delete';
}

function isRestoreCommand(command: OfflineSyncCommandEnvelopeV2): boolean {
  return command.command === 'task.restore';
}

function firstUnknownKey(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return isSafeInteger(value) && value >= 0;
}

function isJsonObject(value: unknown): value is JsonObject {
  return isRecord(value) && isJsonValue(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  try {
    assertJsonValueBounded(value, 'JSON value');
    return true;
  } catch {
    return false;
  }
}

function isEntityType(value: unknown): value is OfflineSyncEntityType {
  return typeof value === 'string' && ENTITY_TYPES.has(value as OfflineSyncEntityType);
}

function isBlockReason(value: unknown): value is OfflineSyncProjectionFoldV2BlockReason {
  return value === 'operation-identity-conflict'
    || value === 'checkpoint-base-gap'
    || value === 'owner-entity-binding-mismatch'
    || value === 'unsupported-command'
    || value === 'invalid-command'
    || value === 'invalid-checkpoint';
}
