import { assertProjectConflictResolutionArchives, createProjectConflictResolutionArchive, projectConflictResolutionEvidence, selectProjectConflictResolutionSources, verifyProjectConflictResolutionArchive, type ProjectConflictResolutionArchive, type ProjectConflictResolutionSettlementInput } from './project-conflict-resolution-settlement.helpers';
import type { FocusSessionRecord } from '../models/parking-dock';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from './action-queue.types';
import { FOCUS_CONFLICT_SUPERSEDED_ATTEMPT_MARKER, isFocusReplayIdentityConflictDeadLetter, isPreservedRemoteFocusConflict, readFocusReplayIdentityConflictDeadLetterEvidence } from './action-queue-dead-letter-counts.helpers';
import { CANONICAL_VALUE_BUDGET, canonicalizePersistedValue, canonicalizeValueWithBudget, dedupeExactPersistedValues } from './action-queue-identity.helpers';
import { filterArchivedFocusDeadLetters } from './focus-conflict-archive-queue.helpers';
import { getDeadLetterRecoveryMatchDigest, writeDeadLetterSnapshotTransaction } from './queue-backup-deadletter-write.helpers';
import { createDerivedSyncOperationId, isSyncOperationId } from '../utils/sync-operation-id';
import { compareLwwTimestamp } from '../utils/timestamp-order';
import { decodeFocusConflictSourceObservation, encodeFocusConflictSourceObservation, type FocusConflictSourceObservation } from './focus-conflict-source-observation.helpers';

import {
  assertTaskReplayIdentityConflictArchives,
  createTaskReplayIdentityConflictArchive,
  verifyTaskReplayIdentityConflictArchive,
  type TaskReplayIdentityConflictArchive,
  type TaskReplayIdentityConflictArchiveInput,
} from './queue-conflict-recovery.helpers';
export { isPreservedRemoteFocusConflict } from './action-queue-dead-letter-counts.helpers';

export interface FocusConflictRemoteEvidence {
  record: FocusSessionRecord;
  readAt: string;
}
export interface FocusConflictLocalReplacement {
  kind: 'apply-local-as-new-operation';
  operationId: string;
  payload: FocusSessionPayload;
  createdAt: string;
}
export interface FocusConflictArchive {
  archiveId: string;
  ownerUserId: string;
  identityKey: string;
  actionDigest: string;
  itemDigest: string;
  /** Absent only on legacy schema-1 archives created before remote evidence was covered. */
  remoteEvidenceDigest?: string;
  decision: 'keep-remote-preserve-local' | 'apply-local-as-new-operation';
  archivedAt: string;
  item: DeadLetterItem;
  remoteEvidence: FocusConflictRemoteEvidence;
  replacement?: FocusConflictLocalReplacement;
  replacementDigest?: string;
  /** Lossless original representations; primary evidence remains safe for JSON export. */
  sourceObservations?: FocusConflictSourceObservation[];
  sourceObservationsDigest?: string;
  remoteObservation?: FocusConflictSourceObservation<FocusConflictRemoteEvidence>;
  remoteObservationDigest?: string;
  replacementObservation?: FocusConflictSourceObservation<FocusConflictLocalReplacement>;
  replacementObservationDigest?: string;
}
export interface FocusConflictSupersededAttempt {
  sourceActionId: string;
  sourceOperationId: string;
  preservedAt: string;
  item: DeadLetterItem;
  itemDigest: string;
  sourceObservations?: FocusConflictSourceObservation[];
  sourceObservationsDigest?: string;
}
export interface FocusConflictArchiveRecord {
  id: string;
  kind: 'focus-conflict-archive';
  schemaVersion: 1;
  ownerUserId: string;
  archives: FocusConflictArchive[];
  /** Independent project decisions share the existing atomic archive/export envelope. */
  projectResolutions?: ProjectConflictResolutionArchive[];
  /** Task replay identity decisions retain both the original action and every conflicting retry candidate. */
  taskReplayIdentityConflicts?: TaskReplayIdentityConflictArchive[];
  /** Legacy Focus recovery attempts are retained verbatim when superseded by an explicit decision. */
  supersededAttempts?: FocusConflictSupersededAttempt[];
}
interface DeadLetterRecord {
  id: string;
  ownerUserId: string;
  deadLetters: DeadLetterItem[];
  savedAt: string;
}
export type FocusConflictArchiveResult =
  | { status: 'archived' | 'already-archived'; archive: FocusConflictArchive; deadLetters: DeadLetterItem[] }
  | { status: 'owner-stale' | 'storage-failed' }
  | { status: 'rejected'; reason: 'invalid-evidence' | 'source-missing' | 'identity-conflict' | 'replacement-missing' };
export type TaskReplayIdentityConflictArchiveResult =
  | {
    status: 'archived' | 'already-archived';
    archive: TaskReplayIdentityConflictArchive;
    deadLetters: DeadLetterItem[];
    sourceRemoved: boolean;
  }
  | { status: 'owner-stale' | 'storage-failed' }
  | {
    status: 'rejected';
    reason:
      | 'invalid-source'
      | 'invalid-evidence'
      | 'invalid-attempt-evidence'
      | 'missing-conflict-evidence'
      | 'invalid-supersession-token'
      | 'source-missing'
      | 'identity-conflict';
  };
type StoreOptions = { storeName: string; ownerUserId: string; deadLetterId: string; archiveRecordId: string };
type Snapshot = { deadLetters?: DeadLetterRecord; archiveRecord?: FocusConflictArchiveRecord };

export function getFocusConflictArchiveRecordId(ownerUserId: string): string {
  return `focus-conflict-archive:${ownerUserId}`;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function timestamp(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
function validDockEntry(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const finiteOrNull = (candidate: unknown) => candidate === null
    || (typeof candidate === 'number' && Number.isFinite(candidate));
  return typeof value['taskId'] === 'string' && value['taskId'].length > 0
    && typeof value['title'] === 'string'
    && (value['sourceProjectId'] === null || typeof value['sourceProjectId'] === 'string')
    && ['pending_start', 'focusing', 'suspended_waiting', 'wait_finished', 'stalled', 'completed'].includes(String(value['status']))
    && ['high', 'low'].includes(String(value['load']))
    && finiteOrNull(value['expectedMinutes']) && finiteOrNull(value['waitMinutes'])
    && (value['waitStartedAt'] === null || timestamp(value['waitStartedAt']))
    && ['combo-select', 'backup'].includes(String(value['lane']))
    && ['auto', 'manual'].includes(String(value['zoneSource']))
    && typeof value['isMain'] === 'boolean' && Number.isFinite(value['dockedOrder'])
    && typeof value['detail'] === 'string'
    && ['project-task', 'dock-created'].includes(String(value['sourceKind']))
    && typeof value['systemSelected'] === 'boolean'
    && finiteOrNull(value['recommendedScore']);
}
function validDockIdList(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(id => typeof id === 'string'));
}
function validDockSession(value: unknown): boolean {
  return isRecord(value)
    && validDockIdList(value['comboSelectIds'])
    && validDockIdList(value['backupIds']);
}
function validDockSnapshot(value: unknown): boolean {
  if (!isRecord(value) || !Number.isInteger(value['version'])
    || Number(value['version']) < 2 || Number(value['version']) > 7
    || !timestamp(value['savedAt']) || !Array.isArray(value['entries'])
    || !value['entries'].every(validDockEntry) || typeof value['focusMode'] !== 'boolean') return false;
  return validDockSession(value['session']);
}
function validSession(value: unknown, owner: string, sessionId: string): value is FocusSessionRecord {
  return isRecord(value) && value['id'] === sessionId && value['userId'] === owner
    && timestamp(value['startedAt']) && timestamp(value['updatedAt'])
    && (value['endedAt'] === null || timestamp(value['endedAt']))
    && validDockSnapshot(value['snapshot']);
}
function identityKey(owner: string, item: DeadLetterItem): string {
  return canonicalizePersistedValue({ owner, sessionId: item.action.entityId, operationId: item.action.operationId });
}
function actionIdentity(item: DeadLetterItem): unknown {
  const action = item.action;
  return { id: action.id, operationId: action.operationId, type: action.type,
    entityType: action.entityType, entityId: action.entityId, payload: action.payload,
    timestamp: action.timestamp, localCommittedAt: action.localCommittedAt };
}
async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizePersistedValue(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
const FOCUS_CONFLICT_RECOVERY_PURPOSE = 'focus-conflict-local-recovery';

/** Only a typed, identity-bound server mismatch can authorize the explicit recovery path. */
export function isRecoverableFocusConflict(item: DeadLetterItem): boolean {
  if (isPreservedRemoteFocusConflict(item)) return true;
  const read = readFocusReplayIdentityConflictDeadLetterEvidence(item);
  if (read.status !== 'valid') return false;
  const e = read.evidence;
  return e.rpcStatus === 'unauthorized' && e.rpcReason === 'operation_id_payload_mismatch'
    && e.operationId === item.action.operationId
    && e.entityId === item.action.entityId
    && (e.serverOperationId === null || e.serverOperationId === item.action.operationId)
    && /^[a-f0-9]{64}$/i.test(e.payloadDigest ?? '')
    && /^[a-f0-9]{64}$/i.test(e.existingPayloadDigest ?? '')
    && e.payloadDigest !== e.existingPayloadDigest;
}

export function legacyFocusConflictReplacementOperationId(sourceOperationId: string): string {
  return createDerivedSyncOperationId(sourceOperationId, FOCUS_CONFLICT_RECOVERY_PURPOSE);
}

/** Bind an apply-local operation ID to immutable source, decision and payload provenance. */
export function payloadBoundFocusConflictReplacementOperationId(
  item: DeadLetterItem,
  payload: FocusSessionPayload,
  decision: FocusConflictLocalReplacement['kind'] = 'apply-local-as-new-operation',
): string {
  return createDerivedSyncOperationId(canonicalizePersistedValue({
    version: 1,
    decision,
    sourceActionId: item.action.id,
    sourceOperationId: item.action.operationId,
    sourceEntityId: item.action.entityId,
    sourcePayload: item.action.payload,
    payload,
  }), FOCUS_CONFLICT_RECOVERY_PURPOSE);
}

export function buildFocusConflictSupersededAttemptReason(item: DeadLetterItem): string {
  const binding = encodeURIComponent(JSON.stringify({
    version: 1,
    sourceActionId: item.action.id,
    sourceOperationId: item.action.operationId,
    sourceEntityId: item.action.entityId,
  }));
  return `同内容专注尝试已保留为证据，未确认其已应用 ${FOCUS_CONFLICT_SUPERSEDED_ATTEMPT_MARKER}${binding}`;
}

function hasSupersededAttemptBinding(original: DeadLetterItem, reason: unknown): boolean {
  if (typeof reason !== 'string') return false;
  const markerIndex = reason.indexOf(FOCUS_CONFLICT_SUPERSEDED_ATTEMPT_MARKER);
  if (markerIndex < 0) return false;
  try {
    const encoded = reason.slice(markerIndex + FOCUS_CONFLICT_SUPERSEDED_ATTEMPT_MARKER.length).trim();
    const parsed: unknown = JSON.parse(decodeURIComponent(encoded));
    return isRecord(parsed) && parsed['version'] === 1
      && parsed['sourceActionId'] === original.action.id
      && parsed['sourceOperationId'] === original.action.operationId
      && parsed['sourceEntityId'] === original.action.entityId;
  } catch {
    return false;
  }
}

const FOCUS_RECOVERY_COMPARISON_MAX_DEPTH = 100;
const FOCUS_RECOVERY_COMPARISON_BUDGET = Object.freeze({
  maxDepth: FOCUS_RECOVERY_COMPARISON_MAX_DEPTH,
  maxNodes: CANONICAL_VALUE_BUDGET.maxNodes,
  maxBytes: CANONICAL_VALUE_BUDGET.maxBytes,
});

type FocusComparisonFrame =
  | { kind: 'value'; value: unknown; depth: number; label: string }
  | { kind: 'leave'; reference: object }
  | { kind: 'array'; array: readonly unknown[]; index: number; depth: number }
  | { kind: 'record'; record: object; keys: readonly string[]; index: number; depth: number };

function isPlainFocusComparisonObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function isCanonicalArrayIndex(key: string, length: number): boolean {
  if (!/^(0|[1-9]\d*)$/.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index < length;
}

function isSupportedFocusComparisonArray(array: readonly unknown[]): boolean {
  if (array.length > FOCUS_RECOVERY_COMPARISON_BUDGET.maxNodes) return false;
  for (const name of Object.getOwnPropertyNames(array)) {
    if (name === 'length') continue;
    if (!isCanonicalArrayIndex(name, array.length)) return false;
  }
  return true;
}

function queueFocusComparisonContainer(
  frames: FocusComparisonFrame[],
  active: Set<object>,
  candidate: object,
  depth: number,
): boolean {
  if (active.has(candidate) || Object.getOwnPropertySymbols(candidate).length > 0) return false;
  active.add(candidate);
  frames.push({ kind: 'leave', reference: candidate });
  if (Array.isArray(candidate)) {
    if (!isSupportedFocusComparisonArray(candidate)) return false;
    if (candidate.length > 0) frames.push({ kind: 'array', array: candidate, index: 0, depth });
    return true;
  }
  if (!isPlainFocusComparisonObject(candidate)) return false;
  const keys = Object.keys(candidate).sort();
  if (keys.length > 0) frames.push({ kind: 'record', record: candidate, keys, index: 0, depth });
  return true;
}

function focusComparisonValueKind(value: unknown): 'supported' | 'container' | 'invalid' {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return 'supported';
  if (typeof value === 'number') return Number.isFinite(value) ? 'supported' : 'invalid';
  return typeof value === 'object' ? 'container' : 'invalid';
}

function validateFocusRecoveryComparisonValue(value: unknown): boolean {
  const frames: FocusComparisonFrame[] = [{ kind: 'value', value, depth: 0, label: '$' }];
  const active = new Set<object>();
  let nodes = 0;
  while (frames.length > 0) {
    const frame = frames.pop() as FocusComparisonFrame;
    if (frame.kind === 'leave') {
      active.delete(frame.reference);
      continue;
    }
    if (frame.kind === 'record' || frame.kind === 'array') {
      const end = frame.kind === 'record' ? frame.keys.length : frame.array.length;
      if (frame.index >= end) continue;
      const key = frame.kind === 'record' ? frame.keys[frame.index] as string : String(frame.index);
      const source = frame.kind === 'record' ? frame.record : frame.array;
      frames.push({ ...frame, index: frame.index + 1 });
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (!descriptor || !('value' in descriptor)) return false;
      if (descriptor.value === undefined) {
        if (frame.kind === 'array') return false;
        continue;
      }
      frames.push({ kind: 'value', value: descriptor.value, depth: frame.depth + 1, label: key });
      continue;
    }

    nodes += 1;
    if (nodes > FOCUS_RECOVERY_COMPARISON_BUDGET.maxNodes || frame.depth > FOCUS_RECOVERY_COMPARISON_MAX_DEPTH) {
      return false;
    }
    const candidate = frame.value;
    const candidateKind = focusComparisonValueKind(candidate);
    if (candidateKind === 'supported') continue;
    if (candidateKind === 'invalid'
      || !queueFocusComparisonContainer(frames, active, candidate as object, frame.depth)) return false;
  }
  return true;
}

/**
 * Wire-oriented Focus comparison signature. This is intentionally separate from the exact
 * persisted canonicalizer: object properties carrying explicit `undefined` are treated as
 * omitted wire fields, while arrays remain positional and reject undefined elements, holes,
 * extra properties, cycles, non-finite numbers and non-plain objects.
 */
export function focusRecoveryComparisonSignature(value: unknown): string | null {
  try {
    return validateFocusRecoveryComparisonValue(value)
      ? canonicalizeValueWithBudget(value, 'json', FOCUS_RECOVERY_COMPARISON_BUDGET)
      : null;
  } catch {
    // eslint-disable-next-line no-restricted-syntax -- unsupported comparison values fail closed to null; evidence is never modified.
    return null;
  }
}

function hasReplacementPayloadShape(
  owner: string,
  item: DeadLetterItem,
  payload: unknown,
): payload is FocusSessionPayload {
  if (!isRecord(payload) || payload.sourceUserId !== owner
    || !validSession(payload.record, owner, item.action.entityId)) return false;
  const originalPayload = item.action.payload as unknown as FocusSessionPayload;
  if (!isRecord(originalPayload) || !validSession(originalPayload.record, owner, item.action.entityId)) return false;
  const originalSnapshot = originalPayload.record.snapshot;
  const replacementSnapshot = payload.record.snapshot;
  const { savedAt: _savedAt, ...replacementSnapshotFields } = replacementSnapshot;
  const { savedAt: _originalSavedAt, ...originalSnapshotFields } = originalSnapshot;
  const replacementSnapshotSignature = focusRecoveryComparisonSignature(replacementSnapshotFields);
  const originalSnapshotSignature = focusRecoveryComparisonSignature(originalSnapshotFields);
  return replacementSnapshotSignature !== null
    && originalSnapshotSignature !== null
    && replacementSnapshotSignature === originalSnapshotSignature
    && payload.record.startedAt === originalPayload.record.startedAt
    && payload.record.updatedAt === replacementSnapshot.savedAt
    && (replacementSnapshot.focusMode
      ? payload.record.endedAt === null
      : payload.record.endedAt === payload.record.updatedAt);
}

export function isLegacyFocusConflictRecoveryAction(
  owner: string,
  item: DeadLetterItem,
  action: QueuedAction,
): boolean {
  return action.entityType === 'focus-session'
    && action.entityId === item.action.entityId
    && action.type === 'update'
    && action.operationId === legacyFocusConflictReplacementOperationId(item.action.operationId)
    && hasReplacementPayloadShape(owner, item, action.payload);
}

/** Explicit recovery may supersede only attempts with exactly the same business fact. */
export function isEquivalentFocusConflictRecoveryAction(
  owner: string, item: DeadLetterItem, action: QueuedAction,
): boolean {
  if (action.entityType !== 'focus-session' || action.type !== 'update'
    || action.entityId !== item.action.entityId || action.id === item.action.id
    || action.operationId === item.action.operationId
    || !isSyncOperationId(action.id) || !isSyncOperationId(action.operationId)
    || !hasReplacementPayloadShape(owner, item, action.payload)) return false;
  const businessFact = (payload: FocusSessionPayload) => {
    const { record, ...payloadFields } = payload;
    const { updatedAt: _updatedAt, endedAt: _endedAt, snapshot, ...recordFields } = record;
    const { savedAt: _savedAt, ...snapshotFields } = snapshot;
    return { payloadFields, recordFields, snapshotFields };
  };
  const actionSignature = focusRecoveryComparisonSignature(
    businessFact(action.payload as FocusSessionPayload),
  );
  const itemSignature = focusRecoveryComparisonSignature(
    businessFact(item.action.payload as FocusSessionPayload),
  );
  return actionSignature !== null && itemSignature !== null && actionSignature === itemSignature;
}

export function isPayloadBoundFocusConflictRecoveryAction(
  owner: string,
  item: DeadLetterItem,
  action: QueuedAction,
): boolean {
  if (action.entityType !== 'focus-session'
    || action.entityId !== item.action.entityId
    || action.type !== 'update'
    || !hasReplacementPayloadShape(owner, item, action.payload)) return false;
  return action.operationId === payloadBoundFocusConflictReplacementOperationId(
    item, action.payload as FocusSessionPayload,
  );
}

export function isFocusConflictSupersededAttemptDeadLetter(
  owner: string,
  original: DeadLetterItem,
  candidate: DeadLetterItem,
): boolean {
  if (candidate.action.entityType !== 'focus-session'
    || candidate.action.entityId !== original.action.entityId
    || candidate.action.id === original.action.id
    || !(isLegacyFocusConflictRecoveryAction(owner, original, candidate.action)
      || isPayloadBoundFocusConflictRecoveryAction(owner, original, candidate.action)
      || isEquivalentFocusConflictRecoveryAction(owner, original, candidate.action))) {
    return false;
  }
  if (hasSupersededAttemptBinding(original, candidate.reason)) return true;
  if (!isFocusReplayIdentityConflictDeadLetter(candidate) || !isRecoverableFocusConflict(candidate)) return false;
  const read = readFocusReplayIdentityConflictDeadLetterEvidence(candidate);
  return read.status === 'valid'
    && read.evidence.entityId === original.action.entityId
    && read.evidence.operationId === candidate.action.operationId;
}

export function isValidFocusConflictLocalReplacement(
  owner: string,
  item: DeadLetterItem,
  remote: FocusConflictRemoteEvidence,
  replacement: FocusConflictLocalReplacement,
): boolean {
  if (!isRecord(replacement)
    || replacement.kind !== 'apply-local-as-new-operation'
    || !isSyncOperationId(replacement.operationId)
    || replacement.operationId === item.action.operationId
    || !timestamp(replacement.createdAt)
    || !hasReplacementPayloadShape(owner, item, replacement.payload)) return false;
  const originalPayload = item.action.payload as unknown as FocusSessionPayload;
  const { snapshot: replacementSnapshot, baseUpdatedAt, baseOperationId } = replacement.payload.record;
  if (baseOperationId !== undefined || (baseUpdatedAt !== undefined && baseUpdatedAt !== remote.record.updatedAt)) {
    return false;
  }
  const replacementTime = Date.parse(replacementSnapshot.savedAt);
  const remoteTime = Math.max(
    Date.parse(remote.record.snapshot.savedAt),
    Date.parse(remote.record.updatedAt),
  );
  return replacementTime > Date.parse(originalPayload.record.snapshot.savedAt)
    && replacementTime >= remoteTime;
}

export function isValidFocusConflictEvidence(owner: string, item: DeadLetterItem, evidence: FocusConflictRemoteEvidence): boolean {
  if (!owner || !isRecord(item) || !isRecord(item.action) || !isRecoverableFocusConflict(item)
    || !item.action.id || !item.action.operationId || item.action.type !== 'update'
    || !isRecord(item.action.payload) || !timestamp(item.failedAt)) return false;
  const payload = item.action.payload as unknown as FocusSessionPayload;
  if (payload.sourceUserId !== undefined && payload.sourceUserId !== owner) return false;
  if (!validSession(payload.record, owner, item.action.entityId) || !isRecord(evidence)
    || !timestamp(evidence.readAt) || !validSession(evidence.record, owner, item.action.entityId)) return false;
  const originalBase = payload.record.baseUpdatedAt;
  // Older records can omit their base. A strictly newer server revision still proves
  // an exact-session version conflict even when the business snapshot clock is older.
  const revisionChanged = isPreservedRemoteFocusConflict(item)
    && (payload.record.baseOperationId !== undefined
      || (originalBase !== undefined
        ? compareLwwTimestamp(originalBase, evidence.record.updatedAt) !== 0
        : compareLwwTimestamp(evidence.record.updatedAt, payload.record.updatedAt) > 0));
  return (isFocusReplayIdentityConflictDeadLetter(item) || revisionChanged
      || Date.parse(evidence.record.snapshot.savedAt) >= Date.parse(payload.record.snapshot.savedAt))
    && (evidence.record.endedAt === null || (evidence.record.snapshot.focusMode === false
      && Date.parse(evidence.record.snapshot.savedAt) >= Date.parse(evidence.record.endedAt)));
}
function readValues(db: IDBDatabase, storeName: string, ids: string[]): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const requests = ids.map(id => tx.objectStore(storeName).get(id));
    tx.oncomplete = () => resolve(requests.map(request => request.result));
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Focus conflict read aborted'));
  });
}
function assertSourceObservations(
  item: DeadLetterItem,
  observations: FocusConflictSourceObservation[] | undefined,
  observationsDigest: string | undefined,
): void {
  if (observations === undefined && observationsDigest === undefined) return;
  if (!Array.isArray(observations) || observations.length === 0
    || !/^sha256:[a-f0-9]{64}$/.test(observationsDigest ?? '')) throw new Error('Invalid Focus archive source observations');
  const expected = focusRecoveryComparisonSignature(item);
  if (expected === null) throw new Error('Invalid Focus archive source representation');
  for (const observation of observations) {
    const restored = decodeFocusConflictSourceObservation(observation);
    if (!restored || focusRecoveryComparisonSignature(restored) !== expected) {
      throw new Error('Focus archive source observation identity mismatch');
    }
  }
}

function assertRemoteObservation(entry: FocusConflictArchive): void {
  if (entry.remoteObservation === undefined && entry.remoteObservationDigest === undefined) return;
  const restored = decodeFocusConflictSourceObservation<FocusConflictRemoteEvidence>(entry.remoteObservation);
  if (!restored || !/^sha256:[a-f0-9]{64}$/.test(entry.remoteObservationDigest ?? '')
    || focusRecoveryComparisonSignature(restored) !== focusRecoveryComparisonSignature(entry.remoteEvidence)) {
    throw new Error('Focus archive remote observation mismatch');
  }
}

function assertReplacementObservation(entry: FocusConflictArchive): void {
  if (entry.replacementObservation === undefined && entry.replacementObservationDigest === undefined) return;
  const restored = decodeFocusConflictSourceObservation<FocusConflictLocalReplacement>(entry.replacementObservation);
  if (!restored || !entry.replacement
    || !/^sha256:[a-f0-9]{64}$/.test(entry.replacementObservationDigest ?? '')
    || focusRecoveryComparisonSignature(restored) !== focusRecoveryComparisonSignature(entry.replacement)) {
    throw new Error('Focus archive replacement observation mismatch');
  }
}

/** Synchronous marker decoder; cryptographic verification is required before any write. */
export function assertFocusConflictArchiveRecordShape(
  value: unknown,
  ownerUserId: string,
): asserts value is FocusConflictArchiveRecord {
  if (!isRecord(value) || value['id'] !== getFocusConflictArchiveRecordId(ownerUserId)
    || value['ownerUserId'] !== ownerUserId || value['kind'] !== 'focus-conflict-archive'
    || value['schemaVersion'] !== 1 || !Array.isArray(value['archives'])) throw new Error('Invalid Focus archive');
  assertProjectConflictResolutionArchives(value['projectResolutions'], ownerUserId);
  assertTaskReplayIdentityConflictArchives(value['taskReplayIdentityConflicts'], ownerUserId);
  const identities = new Set<string>(); const ids = new Set<string>();
  for (const candidate of value['archives']) {
    if (!isRecord(candidate) || !isRecord(candidate['item']) || !isRecord(candidate['remoteEvidence'])) throw new Error('Invalid Focus archive entry');
    const entry = candidate as unknown as FocusConflictArchive;
    assertSourceObservations(entry.item, entry.sourceObservations, entry.sourceObservationsDigest);
    assertRemoteObservation(entry);
    assertReplacementObservation(entry);
    const keepRemote = entry.decision === 'keep-remote-preserve-local';
    const applyLocal = entry.decision === 'apply-local-as-new-operation';
    if (entry.ownerUserId !== ownerUserId || (!keepRemote && !applyLocal)
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(entry.archiveId)
      || !timestamp(entry.archivedAt) || !isValidFocusConflictEvidence(ownerUserId, entry.item, entry.remoteEvidence)
      || entry.identityKey !== identityKey(ownerUserId, entry.item)
      || !/^sha256:[a-f0-9]{64}$/.test(entry.actionDigest) || !/^sha256:[a-f0-9]{64}$/.test(entry.itemDigest)
      || (entry.remoteEvidenceDigest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(entry.remoteEvidenceDigest))
      || (keepRemote && (entry.replacement !== undefined || entry.replacementDigest !== undefined))
      || (applyLocal && (!entry.replacement
        || !isValidFocusConflictLocalReplacement(ownerUserId, entry.item, entry.remoteEvidence, entry.replacement)
        || !/^sha256:[a-f0-9]{64}$/.test(entry.replacementDigest ?? '')))
      || identities.has(entry.identityKey) || ids.has(entry.archiveId)) {
      throw new Error('Focus archive identity mismatch');
    }
    identities.add(entry.identityKey); ids.add(entry.archiveId);
  }
  const supersededAttempts = value['supersededAttempts'];
  if (supersededAttempts !== undefined) {
    if (!Array.isArray(supersededAttempts)) throw new Error('Invalid Focus superseded attempts');
    const archivesBySource = new Map(value['archives'].map(entry => [
      `${entry.item.action.id}\u0000${entry.item.action.operationId}`,
      entry,
    ]));
    const attemptKeys = new Set<string>();
    for (const raw of supersededAttempts) {
      if (!isRecord(raw)) throw new Error('Invalid Focus superseded attempt');
      const attempt = raw as unknown as FocusConflictSupersededAttempt;
      assertSourceObservations(attempt.item, attempt.sourceObservations, attempt.sourceObservationsDigest);
      const sourceEntry = archivesBySource.get(
        `${attempt.sourceActionId}\u0000${attempt.sourceOperationId}`,
      );
      if (!sourceEntry
        || !timestamp(attempt.preservedAt)
        || !isRecord(attempt.item)
        || attempt.item.failedAt !== attempt.preservedAt
        || !isFocusConflictSupersededAttemptDeadLetter(ownerUserId, sourceEntry.item, attempt.item)
        || !/^sha256:[a-f0-9]{64}$/.test(attempt.itemDigest ?? '')) {
        throw new Error('Focus superseded attempt identity mismatch');
      }
      const key = `${attempt.sourceOperationId}\u0000${attempt.item.action.id}\u0000${attempt.item.action.operationId}`;
      if (attemptKeys.has(key)) throw new Error('Duplicate Focus superseded attempt');
      attemptKeys.add(key);
    }
  }
}

export async function decodeFocusConflictArchiveRecord(
  value: unknown,
  ownerUserId: string,
): Promise<FocusConflictArchiveRecord | null> {
  if (value === null || value === undefined) return null;
  assertFocusConflictArchiveRecordShape(value, ownerUserId);
  for (const entry of value.archives) {
    if ((entry.sourceObservations !== undefined
      && entry.sourceObservationsDigest !== await digest(entry.sourceObservations))
      || (entry.remoteObservation !== undefined
        && entry.remoteObservationDigest !== await digest(entry.remoteObservation))
      || (entry.replacementObservation !== undefined
        && entry.replacementObservationDigest !== await digest(entry.replacementObservation))) {
      throw new Error('Focus archive observation digest mismatch');
    }
    const remoteEvidenceDigest = entry.remoteEvidenceDigest === undefined
      ? null
      : await digest(entry.remoteEvidence);
    const replacementDigest = entry.replacement === undefined ? null : await digest(entry.replacement);
    if (entry.actionDigest !== await digest(actionIdentity(entry.item)) || entry.itemDigest !== await digest(entry.item)
      || (remoteEvidenceDigest !== null && entry.remoteEvidenceDigest !== remoteEvidenceDigest)
      || (entry.decision === 'apply-local-as-new-operation'
        && (replacementDigest === null || entry.replacementDigest !== replacementDigest))
      || (entry.decision === 'keep-remote-preserve-local'
        && (replacementDigest !== null || entry.replacementDigest !== undefined))) {
      throw new Error('Focus archive digest mismatch');
    }
  }
  for (const attempt of value.supersededAttempts ?? []) {
    if (attempt.itemDigest !== await digest(attempt.item)
      || (attempt.sourceObservations !== undefined
        && attempt.sourceObservationsDigest !== await digest(attempt.sourceObservations))) {
      throw new Error('Focus superseded attempt digest mismatch');
    }
  }
  for (const entry of value.projectResolutions ?? []) await verifyProjectConflictResolutionArchive(entry);
  for (const entry of value.taskReplayIdentityConflicts ?? []) {
    await verifyTaskReplayIdentityConflictArchive(entry);
  }
  return structuredClone(value);
}

async function validateArchiveRecord(value: unknown, options: StoreOptions): Promise<FocusConflictArchiveRecord | undefined> {
  return (await decodeFocusConflictArchiveRecord(value, options.ownerUserId)) ?? undefined;
}

async function readSnapshot(db: IDBDatabase, options: StoreOptions): Promise<Snapshot> {
  const [deadLetters, archive] = await readValues(db, options.storeName, [options.deadLetterId, options.archiveRecordId]);
  if (deadLetters !== undefined && (!isRecord(deadLetters) || deadLetters['id'] !== options.deadLetterId
    || deadLetters['ownerUserId'] !== options.ownerUserId || !Array.isArray(deadLetters['deadLetters']))) {
    throw new Error('Invalid owner dead-letter record');
  }
  return { deadLetters: deadLetters as DeadLetterRecord | undefined,
    archiveRecord: await validateArchiveRecord(archive, options) };
}
function signature(item: DeadLetterItem): string { return canonicalizePersistedValue(item); }
function withoutArchived(items: DeadLetterItem[], record: FocusConflictArchiveRecord | undefined): DeadLetterItem[] {
  return filterArchivedFocusDeadLetters(items, record ?? null);
}
function compareAndWrite(
  db: IDBDatabase, options: StoreOptions, snapshot: Snapshot,
  nextDeadLetters: DeadLetterRecord, nextArchive: FocusConflictArchiveRecord | undefined, isCurrent: () => boolean,
): Promise<'committed' | 'retry' | 'owner-stale' | 'storage-failed'> {
  return new Promise(resolve => {
    const tx = db.transaction(options.storeName, 'readwrite');
    const store = tx.objectStore(options.storeName);
    const deadRequest = store.get(options.deadLetterId); const archiveRequest = store.get(options.archiveRecordId);
    let remaining = 2; let failure: 'retry' | 'owner-stale' | 'storage-failed' = 'storage-failed';
    const write = (): void => {
      if (--remaining !== 0) return;
      try {
        if (!isCurrent()) { failure = 'owner-stale'; tx.abort(); return; }
        if (canonicalizePersistedValue(deadRequest.result) !== canonicalizePersistedValue(snapshot.deadLetters)
          || canonicalizePersistedValue(archiveRequest.result) !== canonicalizePersistedValue(snapshot.archiveRecord)) {
          failure = 'retry'; tx.abort(); return;
        }
        if (nextArchive) store.put(nextArchive);
        store.put(nextDeadLetters);
      } catch { tx.abort(); }
    };
    deadRequest.onsuccess = write; archiveRequest.onsuccess = write;
    tx.oncomplete = () => resolve('committed');
    tx.onerror = () => resolve(failure);
    tx.onabort = () => resolve(failure);
  });
}

async function mergeFocusConflictSupersededAttempts(
  current: FocusConflictSupersededAttempt[] | undefined,
  incoming: FocusConflictSupersededAttempt[],
): Promise<FocusConflictSupersededAttempt[] | null> {
  const merged = new Map<string, FocusConflictSupersededAttempt>();
  for (const attempt of [...(current ?? []), ...incoming]) {
    const key = `${attempt.sourceOperationId}\u0000${attempt.item.action.id}\u0000${attempt.item.action.operationId}`;
    const existing = merged.get(key);
    if (existing && canonicalizePersistedValue(existing) !== canonicalizePersistedValue(attempt)) {
      if (existing.sourceActionId !== attempt.sourceActionId || existing.preservedAt !== attempt.preservedAt
        || focusRecoveryComparisonSignature(existing.item) !== focusRecoveryComparisonSignature(attempt.item)) return null;
      const oldObservation = encodeFocusConflictSourceObservation(existing.item);
      const newObservation = encodeFocusConflictSourceObservation(attempt.item);
      if (!oldObservation || !newObservation) return null;
      const observations = [...(existing.sourceObservations ?? [oldObservation])];
      const counts = new Map<string, number>();
      for (const observation of attempt.sourceObservations ?? [newObservation]) {
        const signature = canonicalizePersistedValue(observation);
        const count = (counts.get(signature) ?? 0) + 1; counts.set(signature, count);
        if (observations.filter(value => canonicalizePersistedValue(value) === signature).length < count) {
          observations.push(observation);
        }
      }
      merged.set(key, { ...existing, sourceObservations: observations,
        sourceObservationsDigest: await digest(observations) });
      continue;
    }
    merged.set(key, attempt);
  }
  return [...merged.values()].sort((left, right) =>
    left.sourceOperationId.localeCompare(right.sourceOperationId)
    || left.item.action.id.localeCompare(right.item.action.id)
    || left.item.action.operationId.localeCompare(right.item.action.operationId));
}

export async function archiveFocusConflictInDatabase(
  db: IDBDatabase, options: StoreOptions, original: DeadLetterItem,
  remoteEvidence: FocusConflictRemoteEvidence, isCurrent: () => boolean,
  replacement?: FocusConflictLocalReplacement,
  supersededAttempts: DeadLetterItem[] = [],
): Promise<FocusConflictArchiveResult> {
  try {
    const originalObservation = encodeFocusConflictSourceObservation(original);
    const remoteObservation = encodeFocusConflictSourceObservation(remoteEvidence);
    if (!originalObservation || !remoteObservation) return { status: 'rejected', reason: 'invalid-evidence' };
    const item = originalObservation.item; const remote = remoteObservation.item;
    const replacementObservation = replacement === undefined ? undefined : encodeFocusConflictSourceObservation(replacement);
    if (replacementObservation === null) return { status: 'rejected', reason: 'invalid-evidence' };
    const replacementCopy = replacementObservation?.item;
    if (!isValidFocusConflictEvidence(options.ownerUserId, item, remote)
      || (replacementCopy !== undefined
        && !isValidFocusConflictLocalReplacement(options.ownerUserId, item, remote, replacementCopy))) {
      return { status: 'rejected', reason: 'invalid-evidence' };
    }
    const supersededBySignature = new Map<string, DeadLetterItem>();
    for (const raw of supersededAttempts) {
      const candidate = structuredClone(raw);
      if (!isFocusConflictSupersededAttemptDeadLetter(options.ownerUserId, item, candidate)) {
        return { status: 'rejected', reason: 'invalid-evidence' };
      }
      const comparison = focusRecoveryComparisonSignature(candidate);
      if (comparison === null) return { status: 'rejected', reason: 'invalid-evidence' };
      supersededBySignature.set(signature(candidate), candidate);
    }
    const supersededCopies = [...supersededBySignature.values()];
    if (!isCurrent()) return { status: 'owner-stale' };
    const replacementDigest = replacementCopy === undefined ? undefined : await digest(replacementCopy);
    const entry: FocusConflictArchive = {
      archiveId: crypto.randomUUID(), ownerUserId: options.ownerUserId, identityKey: identityKey(options.ownerUserId, item),
      actionDigest: await digest(actionIdentity(item)), itemDigest: await digest(item),
      remoteEvidenceDigest: await digest(remote),
      remoteObservation, remoteObservationDigest: await digest(remoteObservation),
      decision: replacementCopy
        ? 'apply-local-as-new-operation'
        : 'keep-remote-preserve-local',
      archivedAt: new Date().toISOString(), item, remoteEvidence: remote,
      ...(replacementCopy && replacementObservation ? { replacement: replacementCopy, replacementDigest,
        replacementObservation, replacementObservationDigest: await digest(replacementObservation) } : {}),
    };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!isCurrent()) return { status: 'owner-stale' };
      const snapshot = await readSnapshot(db, options);
      const current = dedupeExactPersistedValues(snapshot.deadLetters?.deadLetters ?? []);
      const supersededEntries: FocusConflictSupersededAttempt[] = [];
      const supersededSignatures = new Set<string>();
      const processedSuperseded = new Set<string>();
      for (const candidate of supersededCopies) {
        const comparison = focusRecoveryComparisonSignature(candidate);
        if (comparison === null || processedSuperseded.has(comparison)) continue;
        processedSuperseded.add(comparison);
        const representations = current.filter(value => focusRecoveryComparisonSignature(value) === comparison);
        if (representations.length === 0) {
          // Existing archives may already own this exact retained attempt.
          const owned = snapshot.archiveRecord?.supersededAttempts?.find(value =>
            focusRecoveryComparisonSignature(value.item) === comparison);
          if (!owned) return { status: 'rejected', reason: 'source-missing' };
          supersededEntries.push(owned);
          continue;
        }
        for (const observed of supersededCopies.filter(value => focusRecoveryComparisonSignature(value) === comparison)) {
          if (!representations.some(value => signature(value) === signature(observed))) representations.push(observed);
        }
        const observations = representations.map(value => encodeFocusConflictSourceObservation(value));
        if (observations.some(value => value === null)) return { status: 'rejected', reason: 'invalid-evidence' };
        const sourceObservations = observations as FocusConflictSourceObservation[];
        const normalized = sourceObservations[0]!.item;
        for (const value of representations) supersededSignatures.add(signature(value));
        supersededEntries.push({ sourceActionId: item.action.id, sourceOperationId: item.action.operationId,
          preservedAt: normalized.failedAt, item: normalized, itemDigest: await digest(normalized),
          sourceObservations, sourceObservationsDigest: await digest(sourceObservations) });
      }
      const existing = snapshot.archiveRecord?.archives.find(value => value.identityKey === entry.identityKey);
      if (existing) {
        const existingEvidenceDigest = existing.remoteEvidenceDigest ?? await digest(existing.remoteEvidence);
        if (existing.decision !== entry.decision
          || existing.actionDigest !== entry.actionDigest || existing.itemDigest !== entry.itemDigest
          || existingEvidenceDigest !== entry.remoteEvidenceDigest
          || existing.replacementDigest !== entry.replacementDigest) {
          return { status: 'rejected', reason: 'identity-conflict' };
        }
        const mergedAttempts = await mergeFocusConflictSupersededAttempts(
          snapshot.archiveRecord?.supersededAttempts,
          supersededEntries,
        );
        if (!mergedAttempts) return { status: 'rejected', reason: 'identity-conflict' };
        const covered = new Set([signature(existing.item),
          ...(existing.sourceObservations ?? []).map(value => value.originalCanonical)]);
        const lateSources = current.filter(value => value.action?.entityType === 'focus-session'
          && identityKey(options.ownerUserId, value) === entry.identityKey);
        if (lateSources.some(value => !covered.has(signature(value)))) {
          return { status: 'rejected', reason: 'identity-conflict' };
        }
        const archiveNeedsWrite = canonicalizePersistedValue(mergedAttempts)
          !== canonicalizePersistedValue(snapshot.archiveRecord?.supersededAttempts ?? []);
        const deadLetters = current.filter(value => !covered.has(signature(value))
          && !supersededSignatures.has(signature(value)));
        if (archiveNeedsWrite || deadLetters.length !== current.length) {
          const nextArchive: FocusConflictArchiveRecord = {
            ...snapshot.archiveRecord,
            id: options.archiveRecordId, kind: 'focus-conflict-archive', schemaVersion: 1,
            ownerUserId: options.ownerUserId,
            archives: snapshot.archiveRecord?.archives ?? [],
            ...(mergedAttempts.length > 0 ? { supersededAttempts: mergedAttempts } : {}),
          };
          const nextDeadLetters: DeadLetterRecord = { ...snapshot.deadLetters, id: options.deadLetterId,
            ownerUserId: options.ownerUserId, deadLetters, savedAt: new Date().toISOString() };
          const committed = await compareAndWrite(db, options, snapshot, nextDeadLetters, nextArchive, isCurrent);
          if (committed === 'retry') continue;
          if (committed !== 'committed') return { status: committed };
          const readback = await readSnapshot(db, options);
          const readbackArchive = readback.archiveRecord?.archives.find(value => value.archiveId === existing.archiveId);
          const readbackAttempts = readback.archiveRecord?.supersededAttempts ?? [];
          if (!readbackArchive
            || canonicalizePersistedValue(readbackArchive) !== canonicalizePersistedValue(existing)
            || readbackAttempts.length !== mergedAttempts.length
            || readbackAttempts.some(value => !mergedAttempts.some(expected =>
              canonicalizePersistedValue(value) === canonicalizePersistedValue(expected)))
            || readback.deadLetters?.deadLetters.some(value =>
              covered.has(signature(value)) || supersededSignatures.has(signature(value)))) {
            return { status: 'storage-failed' };
          }
          return { status: 'already-archived', archive: readbackArchive, deadLetters: readback.deadLetters?.deadLetters ?? [] };
        }
        return { status: 'already-archived', archive: existing, deadLetters };
      }
      const source = current.filter(value => value.action?.entityType === 'focus-session'
        && identityKey(options.ownerUserId, value) === entry.identityKey);
      if (source.length === 0) return { status: 'rejected', reason: 'source-missing' };
      const sourceComparison = focusRecoveryComparisonSignature(item);
      if (sourceComparison === null || source.some(value => focusRecoveryComparisonSignature(value) !== sourceComparison)) {
        return { status: 'rejected', reason: 'identity-conflict' };
      }
      if (!source.some(value => signature(value) === originalObservation.originalCanonical)) source.push(original);
      const sourceObservations = source.map(value => encodeFocusConflictSourceObservation(value));
      if (sourceObservations.some(value => value === null)) return { status: 'rejected', reason: 'invalid-evidence' };
      entry.sourceObservations = sourceObservations as FocusConflictSourceObservation[];
      entry.sourceObservationsDigest = await digest(entry.sourceObservations);
      const sourceSignatures = new Set(source.map(signature));
      const mergedAttempts = await mergeFocusConflictSupersededAttempts(
        snapshot.archiveRecord?.supersededAttempts,
        supersededEntries,
      );
      if (!mergedAttempts) return { status: 'rejected', reason: 'identity-conflict' };
      const nextArchive: FocusConflictArchiveRecord = { ...snapshot.archiveRecord, id: options.archiveRecordId, kind: 'focus-conflict-archive',
        schemaVersion: 1, ownerUserId: options.ownerUserId,
        archives: [...(snapshot.archiveRecord?.archives ?? []), entry],
        ...(mergedAttempts.length > 0 ? { supersededAttempts: mergedAttempts } : {}) };
      const deadLetters = current.filter(value =>
        !sourceSignatures.has(signature(value)) && !supersededSignatures.has(signature(value)));
      const nextDeadLetters: DeadLetterRecord = { ...snapshot.deadLetters, id: options.deadLetterId,
        ownerUserId: options.ownerUserId, deadLetters, savedAt: new Date().toISOString() };
      const committed = await compareAndWrite(db, options, snapshot, nextDeadLetters, nextArchive, isCurrent);
      if (committed === 'retry') continue;
      if (committed !== 'committed') return { status: committed };
      const readback = await readSnapshot(db, options);
      const archive = readback.archiveRecord?.archives.find(value => value.archiveId === entry.archiveId);
      const readbackAttempts = readback.archiveRecord?.supersededAttempts ?? [];
      if (!archive || canonicalizePersistedValue(archive) !== canonicalizePersistedValue(entry)
        || readbackAttempts.length !== mergedAttempts.length
        || readbackAttempts.some(value => !mergedAttempts.some(expected =>
          canonicalizePersistedValue(value) === canonicalizePersistedValue(expected)))
        || readback.deadLetters?.deadLetters.some(value =>
          sourceSignatures.has(signature(value)) || supersededSignatures.has(signature(value)))) {
        return { status: 'storage-failed' };
      }
      return { status: 'archived', archive, deadLetters: readback.deadLetters?.deadLetters ?? [] };
    }
  } catch { /* A failed transaction/readback must retain the caller's source. */ }
  return { status: 'storage-failed' };
}
export async function archiveTaskReplayIdentityConflictInDatabase(
  db: IDBDatabase,
  options: StoreOptions,
  original: DeadLetterItem,
  input: Omit<TaskReplayIdentityConflictArchiveInput, 'ownerUserId' | 'item'>,
  removeSource: boolean,
  isCurrent: () => boolean,
): Promise<TaskReplayIdentityConflictArchiveResult> {
  try {
    if (!isCurrent()) return { status: 'owner-stale' };
    const item = structuredClone(original);
    const itemMatchDigest = getDeadLetterRecoveryMatchDigest(options.ownerUserId, item);
    const created = await createTaskReplayIdentityConflictArchive({
      ...input,
      ownerUserId: options.ownerUserId,
      item,
    });
    if (created.status === 'rejected') return created;
    const entry = created.archive;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!isCurrent()) return { status: 'owner-stale' };
      const snapshot = await readSnapshot(db, options);
      const current = dedupeExactPersistedValues(snapshot.deadLetters?.deadLetters ?? []);
      const existing = snapshot.archiveRecord?.taskReplayIdentityConflicts
        ?.find(value => value.resolutionKey === entry.resolutionKey);
      if (existing) {
        if (existing.evidenceKey !== entry.evidenceKey || existing.decision !== entry.decision) {
          return { status: 'rejected', reason: 'identity-conflict' };
        }
        const sourcePresent = current.some(value =>
          getDeadLetterRecoveryMatchDigest(options.ownerUserId, value) === itemMatchDigest);
        if (!removeSource || !sourcePresent) {
          return {
            status: 'already-archived',
            archive: existing,
            deadLetters: current,
            sourceRemoved: !sourcePresent,
          };
        }
        const deadLetters = current.filter(value =>
          getDeadLetterRecoveryMatchDigest(options.ownerUserId, value) !== itemMatchDigest);
        const nextDeadLetters: DeadLetterRecord = {
          ...snapshot.deadLetters,
          id: options.deadLetterId,
          ownerUserId: options.ownerUserId,
          deadLetters,
          savedAt: new Date().toISOString(),
        };
        const committed = await compareAndWrite(
          db, options, snapshot, nextDeadLetters, snapshot.archiveRecord, isCurrent,
        );
        if (committed === 'retry') continue;
        if (committed !== 'committed') return { status: committed };
        const readback = await readSnapshot(db, options);
        if ((readback.deadLetters?.deadLetters ?? []).some(value =>
          getDeadLetterRecoveryMatchDigest(options.ownerUserId, value) === itemMatchDigest)) {
          return { status: 'storage-failed' };
        }
        return {
          status: 'already-archived',
          archive: readback.archiveRecord?.taskReplayIdentityConflicts
            ?.find(value => value.archiveId === existing.archiveId) ?? existing,
          deadLetters: readback.deadLetters?.deadLetters ?? [],
          sourceRemoved: true,
        };
      }
      const identityVariants = new Set(current
        .filter(value => value.action?.id === item.action.id
          && value.action.operationId === item.action.operationId)
        .map(value => getDeadLetterRecoveryMatchDigest(options.ownerUserId, value)));
      if (identityVariants.size === 0) return { status: 'rejected', reason: 'source-missing' };
      if (identityVariants.size > 1) return { status: 'rejected', reason: 'identity-conflict' };
      if (!identityVariants.has(itemMatchDigest)) {
        return { status: 'rejected', reason: 'source-missing' };
      }
      const nextArchive: FocusConflictArchiveRecord = {
        ...snapshot.archiveRecord,
        id: options.archiveRecordId,
        kind: 'focus-conflict-archive',
        schemaVersion: 1,
        ownerUserId: options.ownerUserId,
        archives: snapshot.archiveRecord?.archives ?? [],
        taskReplayIdentityConflicts: [
          ...(snapshot.archiveRecord?.taskReplayIdentityConflicts ?? []),
          entry,
        ],
      };
      const deadLetters = removeSource
        ? current.filter(value =>
          getDeadLetterRecoveryMatchDigest(options.ownerUserId, value) !== itemMatchDigest)
        : current;
      const nextDeadLetters: DeadLetterRecord = {
        ...snapshot.deadLetters,
        id: options.deadLetterId,
        ownerUserId: options.ownerUserId,
        deadLetters,
        savedAt: new Date().toISOString(),
      };
      const committed = await compareAndWrite(db, options, snapshot, nextDeadLetters, nextArchive, isCurrent);
      if (committed === 'retry') continue;
      if (committed !== 'committed') return { status: committed };
      const readback = await readSnapshot(db, options);
      const archived = readback.archiveRecord?.taskReplayIdentityConflicts
        ?.find(value => value.archiveId === entry.archiveId);
      if (!archived || canonicalizePersistedValue(archived) !== canonicalizePersistedValue(entry)
        || (removeSource && readback.deadLetters?.deadLetters.some(value =>
          getDeadLetterRecoveryMatchDigest(options.ownerUserId, value) === itemMatchDigest))) {
        return { status: 'storage-failed' };
      }
      return {
        status: 'archived',
        archive: archived,
        deadLetters: readback.deadLetters?.deadLetters ?? [],
        sourceRemoved: removeSource,
      };
    }
  } catch { /* A failed transaction/readback must retain the caller's source. */ }
  return { status: 'storage-failed' };
}

export async function readTaskReplayIdentityConflictArchivesInDatabase(
  db: IDBDatabase,
  options: StoreOptions,
): Promise<TaskReplayIdentityConflictArchive[]> {
  return (await readSnapshot(db, options)).archiveRecord?.taskReplayIdentityConflicts ?? [];
}

export async function readFocusConflictArchivesInDatabase(db: IDBDatabase, options: StoreOptions): Promise<FocusConflictArchive[]> {
  return (await readSnapshot(db, options)).archiveRecord?.archives ?? [];
}
/**
 * Generic snapshots stay additive and capacity-exact; only archived Focus material is filtered.
 * A removal tombstone may not be bypassed by a stale snapshot.
 */
function deadLetterBelongsToOwner(item: DeadLetterItem, owner: string): boolean {
  if (!isRecord(item) || !isRecord(item.action)) return false;
  const payload = item.action.payload;
  if (!isRecord(payload)) return true;
  return [payload['sourceUserId'], payload['userId'], item.action.localHandoff?.ownerUserId]
    .every(binding => binding === undefined || binding === owner);
}
export async function backupDeadLettersWithFocusArchives(db: IDBDatabase, options: StoreOptions, items: DeadLetterItem[]): Promise<DeadLetterItem[] | null> {
  if (!items.every(item => deadLetterBelongsToOwner(item, options.ownerUserId))) return null;
  let archive: FocusConflictArchiveRecord | null | undefined;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    archive = await validateArchiveRecord(
      (await readValues(db, options.storeName, [options.archiveRecordId]))[0], options) ?? null;
    const filtered = dedupeExactPersistedValues(withoutArchived(items, archive ?? undefined));
    const record = await writeDeadLetterSnapshotTransaction(db, options.storeName, options.deadLetterId,
      `dead-letter-removal:${options.ownerUserId}`, options.ownerUserId, filtered);
    if (record !== null) return dedupeExactPersistedValues(withoutArchived(record, archive ?? undefined));
  }
  return null;
}

export type ProjectConflictResolutionArchiveResult =
  | { status: 'committed'; record: FocusConflictArchiveRecord | null; deadLetters: DeadLetterItem[]; retainedActionIds: string[] }
  | { status: 'unproven' | 'owner-stale' | 'storage-failed' };

/** Archive superseded failed intentions atomically; never label their original RPC successful. */
export async function archiveResolvedProjectConflictsInDatabase(
  db: IDBDatabase, options: StoreOptions, input: ProjectConflictResolutionSettlementInput,
  isCurrent: () => boolean, additionalDeadLetters: DeadLetterItem[] = [],
): Promise<ProjectConflictResolutionArchiveResult> {
  const evidence = projectConflictResolutionEvidence(input);
  if (!evidence || evidence.ownerUserId !== options.ownerUserId) return { status: 'unproven' };
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!isCurrent()) return { status: 'owner-stale' };
      const snapshot = await readSnapshot(db, options);
      const merged = [...new Map([...(snapshot.deadLetters?.deadLetters ?? []), ...additionalDeadLetters]
        .map(item => [canonicalizePersistedValue(item), item])).values()];
      const current = withoutArchived(merged, snapshot.archiveRecord);
      const selected: ProjectConflictResolutionArchive[] = [];
      const { sources, retainedActionIds } = selectProjectConflictResolutionSources(current, evidence);
      for (const source of sources) {
        const entry = await createProjectConflictResolutionArchive(source.item, evidence, source.copies);
        if (selected.some(previous => previous.identityKey === entry.identityKey)) return { status: 'storage-failed' };
        selected.push(entry);
      }
      if (!selected.length) return { status: 'committed', record: snapshot.archiveRecord ?? null,
        deadLetters: current, retainedActionIds };
      const nextArchive: FocusConflictArchiveRecord = { ...snapshot.archiveRecord,
        id: options.archiveRecordId, kind: 'focus-conflict-archive', schemaVersion: 1,
        ownerUserId: options.ownerUserId, archives: snapshot.archiveRecord?.archives ?? [],
        projectResolutions: [...(snapshot.archiveRecord?.projectResolutions ?? []), ...selected] };
      const deadLetters = withoutArchived(current, nextArchive);
      const nextDeadLetters: DeadLetterRecord = { ...snapshot.deadLetters, id: options.deadLetterId,
        ownerUserId: options.ownerUserId, deadLetters, savedAt: new Date().toISOString() };
      const committed = await compareAndWrite(db, options, snapshot, nextDeadLetters, nextArchive, isCurrent);
      if (committed === 'retry') continue;
      if (committed !== 'committed') return { status: committed };
      const readback = await readSnapshot(db, options);
      for (const entry of selected) {
        const observed = readback.archiveRecord?.projectResolutions?.find(value => value.archiveId === entry.archiveId);
        if (canonicalizePersistedValue(observed) !== canonicalizePersistedValue(entry)) return { status: 'storage-failed' };
      }
      const remaining = readback.deadLetters?.deadLetters ?? [];
      if (withoutArchived(remaining, readback.archiveRecord).length !== remaining.length) return { status: 'storage-failed' };
      return { status: 'committed', record: readback.archiveRecord ?? null, deadLetters: remaining, retainedActionIds };
    }
  } catch { /* Source remains recoverable unless the archive and removal both committed. */ }
  return { status: 'storage-failed' };
}
