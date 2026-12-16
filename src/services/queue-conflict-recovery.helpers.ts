import type { Task } from '../models';
import type { DeadLetterItem, RetryQueueSupersessionReservation, TaskPayload } from './action-queue.types';
import { canonicalizePersistedValue, buildActionQueuePayloadSignature } from './action-queue-identity.helpers';
import {
  readTaskReplayIdentityConflictEvidence,
  TASK_REPLAY_IDENTITY_CONFLICT_CODE,
  type TaskReplayIdentityConflictAttemptEvidence,
} from './action-queue-task-conflict-evidence.helpers';
import { isSyncOperationId } from '../utils/sync-operation-id';

export { type TaskReplayIdentityConflictAttemptEvidence } from './action-queue-task-conflict-evidence.helpers';

export type TaskReplayIdentityConflictDecision =
  | 'keep-retry-candidate-preserve-action'
  | 'use-action-payload-preserve-conflict';

export interface TaskReplayRemoteEvidence {
  ownerUserId: string;
  projectId: string;
  taskId: string;
  readAt: string;
  row: Record<string, unknown> | null;
}

export type TaskReplayRemoteEvidenceReadResult =
  | { status: 'ready'; evidence: TaskReplayRemoteEvidence }
  | {
    status: 'unavailable';
    reason:
      | 'invalid-identity'
      | 'browser-suspended'
      | 'client-unavailable'
      | 'session-unavailable'
      | 'owner-mismatch'
      | 'remote-identity-mismatch'
      | 'read-failed';
  };

export interface TaskReplayIdentityConflictArchive {
  archiveId: string;
  ownerUserId: string;
  projectId: string;
  taskId: string;
  actionId: string;
  actionOperationId: string;
  decision: TaskReplayIdentityConflictDecision;
  archivedAt: string;
  item: DeadLetterItem;
  retryCandidates: unknown[];
  remoteEvidence: TaskReplayRemoteEvidence;
  failureEvidence?: TaskReplayIdentityConflictAttemptEvidence;
  supersessionToken?: string;
  actionDigest: string;
  itemDigest: string;
  failureEvidenceDigest: string | null;
  peerItemsDigest: string;
  remoteEvidenceDigest: string;
  remoteObservationDigest: string;
  resolutionKey: string;
  evidenceKey: string;
  identityKey: string;
}

export type TaskReplayIdentityConflictArchiveCreateResult =
  | { status: 'ready'; archive: TaskReplayIdentityConflictArchive }
  | {
    status: 'rejected';
    reason: 'invalid-source' | 'invalid-evidence' | 'invalid-attempt-evidence' | 'missing-conflict-evidence' | 'invalid-supersession-token';
  };

export interface TaskReplayIdentityConflictArchiveInput {
  ownerUserId: string;
  item: DeadLetterItem;
  decision: TaskReplayIdentityConflictDecision;
  retryCandidates: readonly unknown[];
  remoteEvidence: TaskReplayRemoteEvidence;
  supersessionToken?: string;
  archivedAt?: string;
}

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

export function isPreservedRemoteFocusConflict(item: DeadLetterItem): boolean {
  return item.action.entityType === 'focus-session'
    && (item.reason === 'remote-newer'
      || item.action.lastError?.includes('远端专注会话已更新，本地变更已保留等待处理') === true);
}

export function isTaskReplayIdentityConflictDeadLetter(item: DeadLetterItem): boolean {
  if (item.action.entityType !== 'task'
    || (item.action.type !== 'create' && item.action.type !== 'update')) return false;
  const reason = typeof item.reason === 'string' ? item.reason : '';
  const lastError = typeof item.action.lastError === 'string' ? item.action.lastError : '';
  return reason === 'operation_id_payload_mismatch'
    || reason.includes(TASK_REPLAY_IDENTITY_CONFLICT_CODE)
    || lastError.includes(TASK_REPLAY_IDENTITY_CONFLICT_CODE)
    || lastError.includes('任务回放身份冲突');
}

export function requiresExplicitConflictRecovery(item: DeadLetterItem): boolean {
  return isPreservedRemoteFocusConflict(item) || isTaskReplayIdentityConflictDeadLetter(item);
}

export function taskReplayActionPayload(item: DeadLetterItem): TaskPayload | null {
  const payload = item.action.payload as unknown;
  if (!isRecord(payload) || !isRecord(payload['task'])) return null;
  if (!nonEmptyString(item.action.id) || !nonEmptyString(item.action.operationId)
    || !nonEmptyString(item.action.entityId) || item.action.entityId !== payload['task']['id']
    || !nonEmptyString(payload['projectId']) || !nonEmptyString(payload['sourceUserId'])) return null;
  return payload as unknown as TaskPayload;
}

export function validateTaskReplayRemoteEvidence(
  evidence: unknown,
  expected: { ownerUserId: string; projectId: string; taskId: string },
): evidence is TaskReplayRemoteEvidence {
  if (!isRecord(evidence)
    || evidence['ownerUserId'] !== expected.ownerUserId
    || evidence['projectId'] !== expected.projectId
    || evidence['taskId'] !== expected.taskId
    || !validTimestamp(evidence['readAt'])) return false;
  const row = evidence['row'];
  if (row === null) return true;
  return isRecord(row)
    && row['id'] === expected.taskId
    && row['project_id'] === expected.projectId;
}

function validateRetryCandidate(
  value: unknown,
  expected: { ownerUserId: string; projectId: string; taskId: string },
): value is Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value['data'])) return false;
  return nonEmptyString(value['id'])
    && nonEmptyString(value['operationId'])
    && value['type'] === 'task'
    && value['operation'] === 'upsert'
    && value['projectId'] === expected.projectId
    && value['sourceUserId'] === expected.ownerUserId
    && value['data']['id'] === expected.taskId
    && typeof value['data']['title'] === 'string'
    && typeof value['data']['content'] === 'string'
    && typeof value['retryCount'] === 'number' && Number.isFinite(value['retryCount'])
    && typeof value['createdAt'] === 'number' && Number.isFinite(value['createdAt']);
}

function actionIdentity(item: DeadLetterItem): unknown {
  const action = item.action;
  return {
    id: action.id,
    operationId: action.operationId,
    type: action.type,
    entityType: action.entityType,
    entityId: action.entityId,
    payload: action.payload,
    timestamp: action.timestamp,
    localCommittedAt: action.localCommittedAt,
  };
}

async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizePersistedValue(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

function remoteObservation(evidence: TaskReplayRemoteEvidence): unknown {
  return {
    ownerUserId: evidence.ownerUserId,
    projectId: evidence.projectId,
    taskId: evidence.taskId,
    row: evidence.row,
  };
}

function resolutionKeyInput(
  ownerUserId: string,
  actionId: string,
  actionOperationId: string,
  itemDigest: string,
): unknown {
  return { version: 1, ownerUserId, actionId, actionOperationId, itemDigest };
}

function evidenceKeyInput(archive: Pick<
  TaskReplayIdentityConflictArchive,
  | 'decision'
  | 'actionDigest'
  | 'itemDigest'
  | 'failureEvidenceDigest'
  | 'peerItemsDigest'
  | 'remoteObservationDigest'
  | 'supersessionToken'
>): unknown {
  return {
    version: 1,
    decision: archive.decision,
    actionDigest: archive.actionDigest,
    itemDigest: archive.itemDigest,
    failureEvidenceDigest: archive.failureEvidenceDigest,
    peerItemsDigest: archive.peerItemsDigest,
    remoteObservationDigest: archive.remoteObservationDigest,
    ...(archive.supersessionToken ? { supersessionToken: archive.supersessionToken } : {}),
  };
}

export async function createTaskReplayIdentityConflictArchive(
  input: TaskReplayIdentityConflictArchiveInput,
): Promise<TaskReplayIdentityConflictArchiveCreateResult> {
  const payload = taskReplayActionPayload(input.item);
  if (!payload || !isTaskReplayIdentityConflictDeadLetter(input.item)
    || payload.sourceUserId !== input.ownerUserId) return { status: 'rejected', reason: 'invalid-source' };
  const expected = { ownerUserId: input.ownerUserId, projectId: payload.projectId, taskId: payload.task.id };
  if (!validateTaskReplayRemoteEvidence(input.remoteEvidence, expected)) {
    return { status: 'rejected', reason: 'invalid-evidence' };
  }
  const attempt = readTaskReplayIdentityConflictEvidence({
    action: input.item.action,
    expectedOwnerUserId: input.ownerUserId,
    actionType: `task:${input.item.action.type}` as 'task:create' | 'task:update',
  });
  if (attempt.status === 'invalid') return { status: 'rejected', reason: 'invalid-attempt-evidence' };
  const failureEvidence = attempt.status === 'valid' ? structuredClone(attempt.evidence) : undefined;
  const retryCandidates = structuredClone([...input.retryCandidates]) as unknown[];
  if (!retryCandidates.every(candidate => validateRetryCandidate(candidate, expected))) {
    return { status: 'rejected', reason: 'invalid-evidence' };
  }
  retryCandidates.sort((left, right) => {
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    return String(a['id']).localeCompare(String(b['id']))
      || String(a['operationId']).localeCompare(String(b['operationId']));
  });
  if (!failureEvidence && retryCandidates.length === 0) {
    return { status: 'rejected', reason: 'missing-conflict-evidence' };
  }
  const supersessionToken = input.decision === 'use-action-payload-preserve-conflict'
    && retryCandidates.length > 0
    ? input.supersessionToken
    : undefined;
  if (input.decision === 'use-action-payload-preserve-conflict'
    && retryCandidates.length > 0 && !isSyncOperationId(supersessionToken)) {
    return { status: 'rejected', reason: 'invalid-supersession-token' };
  }
  if (input.decision === 'keep-retry-candidate-preserve-action' && retryCandidates.length !== 1) {
    return { status: 'rejected', reason: 'invalid-evidence' };
  }
  const item = structuredClone(input.item);
  const remoteEvidence = structuredClone(input.remoteEvidence);
  const actionDigest = await digest(actionIdentity(item));
  const itemDigest = await digest(item);
  const failureEvidenceDigest = failureEvidence ? await digest(failureEvidence) : null;
  const peerItemsDigest = await digest(retryCandidates);
  const remoteEvidenceDigest = await digest(remoteEvidence);
  const remoteObservationDigest = await digest(remoteObservation(remoteEvidence));
  const resolutionKey = await digest(resolutionKeyInput(
    input.ownerUserId, item.action.id, item.action.operationId, itemDigest,
  ));
  const evidenceKey = await digest(evidenceKeyInput({
    decision: input.decision,
    actionDigest,
    itemDigest,
    failureEvidenceDigest,
    peerItemsDigest,
    remoteObservationDigest,
    supersessionToken,
  }));
  const archive: TaskReplayIdentityConflictArchive = {
    archiveId: crypto.randomUUID(),
    ownerUserId: input.ownerUserId,
    projectId: expected.projectId,
    taskId: expected.taskId,
    actionId: item.action.id,
    actionOperationId: item.action.operationId,
    decision: input.decision,
    archivedAt: input.archivedAt ?? new Date().toISOString(),
    item,
    retryCandidates,
    remoteEvidence,
    ...(failureEvidence ? { failureEvidence } : {}),
    ...(supersessionToken ? { supersessionToken } : {}),
    actionDigest,
    itemDigest,
    failureEvidenceDigest,
    peerItemsDigest,
    remoteEvidenceDigest,
    remoteObservationDigest,
    resolutionKey,
    evidenceKey,
    identityKey: evidenceKey,
  };
  return { status: 'ready', archive };
}

export function assertTaskReplayIdentityConflictArchives(
  value: unknown,
  ownerUserId: string,
): asserts value is TaskReplayIdentityConflictArchive[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error('Invalid task replay identity conflict archive list');
  const archiveIds = new Set<string>();
  const resolutionKeys = new Set<string>();
  const evidenceKeys = new Set<string>();
  for (const candidate of value) {
    if (!isRecord(candidate)
      || !UUID_PATTERN.test(String(candidate['archiveId'] ?? ''))
      || candidate['ownerUserId'] !== ownerUserId
      || !validTimestamp(candidate['archivedAt'])
      || (candidate['decision'] !== 'keep-retry-candidate-preserve-action'
        && candidate['decision'] !== 'use-action-payload-preserve-conflict')
      || !nonEmptyString(candidate['projectId']) || !nonEmptyString(candidate['taskId'])
      || !nonEmptyString(candidate['actionId']) || !nonEmptyString(candidate['actionOperationId'])
      || !Array.isArray(candidate['retryCandidates'])
      || !isRecord(candidate['item']) || !isRecord(candidate['remoteEvidence'])
      || !['actionDigest', 'itemDigest', 'peerItemsDigest', 'remoteEvidenceDigest',
        'remoteObservationDigest', 'resolutionKey', 'evidenceKey', 'identityKey']
        .every(key => SHA256_PATTERN.test(String(candidate[key] ?? '')))
      || (candidate['failureEvidenceDigest'] !== null
        && !SHA256_PATTERN.test(String(candidate['failureEvidenceDigest'] ?? '')))) {
      throw new Error('Invalid task replay identity conflict archive');
    }
    const entry = candidate as unknown as TaskReplayIdentityConflictArchive;
    const payload = taskReplayActionPayload(entry.item);
    if (!payload || !isTaskReplayIdentityConflictDeadLetter(entry.item)
      || payload.sourceUserId !== ownerUserId
      || payload.projectId !== entry.projectId || payload.task.id !== entry.taskId
      || entry.item.action.id !== entry.actionId || entry.item.action.operationId !== entry.actionOperationId
      || !validateTaskReplayRemoteEvidence(entry.remoteEvidence, {
        ownerUserId, projectId: entry.projectId, taskId: entry.taskId,
      })) {
      throw new Error('Invalid task replay identity conflict archive identity');
    }
    for (const peer of entry.retryCandidates) {
      if (!validateRetryCandidate(peer, {
        ownerUserId, projectId: entry.projectId, taskId: entry.taskId,
      })) throw new Error('Invalid task replay identity conflict archive candidate');
    }
    if (entry.decision === 'keep-retry-candidate-preserve-action' && entry.retryCandidates.length !== 1) {
      throw new Error('Invalid task replay identity conflict keep-candidate archive');
    }
    if (entry.retryCandidates.length > 0
      && entry.decision === 'use-action-payload-preserve-conflict'
      && !isSyncOperationId(entry.supersessionToken)) {
      throw new Error('Invalid task replay identity conflict supersession token');
    }
    if ((entry.decision === 'keep-retry-candidate-preserve-action'
      && entry.supersessionToken !== undefined)
      || (entry.retryCandidates.length === 0 && entry.supersessionToken !== undefined)) {
      throw new Error('Unexpected task replay identity conflict supersession token');
    }
    if (entry.failureEvidence !== undefined) {
      const failure = entry.failureEvidence;
      if (!isRecord(failure)
        || failure.version !== 1
        || failure.ownerUserId !== ownerUserId
        || failure.projectId !== entry.projectId
        || failure.taskId !== entry.taskId
        || failure.actionId !== entry.actionId
        || failure.operationId !== entry.actionOperationId
        || failure.actionType !== `task:${entry.item.action.type}`
        || !nonEmptyString(failure.replayConflictKind)
        || !validTimestamp(failure.capturedAt)
        || !Array.isArray(failure.retryCandidates)
        || failure.retryCandidates.length === 0
        || !failure.retryCandidates.every(peer => validateRetryCandidate(peer, {
          ownerUserId, projectId: entry.projectId, taskId: entry.taskId,
        }))) {
        throw new Error('Invalid task replay identity conflict attempt evidence');
      }
    } else if (entry.failureEvidenceDigest !== null) {
      throw new Error('Missing task replay identity conflict attempt evidence');
    }
    if (entry.identityKey !== entry.evidenceKey
      || archiveIds.has(entry.archiveId)
      || resolutionKeys.has(entry.resolutionKey)
      || evidenceKeys.has(entry.evidenceKey)) {
      throw new Error('Duplicate task replay identity conflict archive identity');
    }
    archiveIds.add(entry.archiveId);
    resolutionKeys.add(entry.resolutionKey);
    evidenceKeys.add(entry.evidenceKey);
  }
}

export async function verifyTaskReplayIdentityConflictArchive(
  entry: TaskReplayIdentityConflictArchive,
): Promise<void> {
  if (entry.actionDigest !== await digest(actionIdentity(entry.item))
    || entry.itemDigest !== await digest(entry.item)
    || entry.failureEvidenceDigest !== (entry.failureEvidence
      ? await digest(entry.failureEvidence)
      : null)
    || entry.peerItemsDigest !== await digest(entry.retryCandidates)
    || entry.remoteEvidenceDigest !== await digest(entry.remoteEvidence)
    || entry.remoteObservationDigest !== await digest(remoteObservation(entry.remoteEvidence))
    || entry.resolutionKey !== await digest(resolutionKeyInput(
      entry.ownerUserId, entry.actionId, entry.actionOperationId, entry.itemDigest,
    ))
    || entry.evidenceKey !== await digest(evidenceKeyInput(entry))
    || entry.identityKey !== entry.evidenceKey) {
    throw new Error('Invalid task replay identity conflict archive digest');
  }
}

export function mergeTaskReplayIdentityConflictArchives(
  current: TaskReplayIdentityConflictArchive[] = [],
  incoming: TaskReplayIdentityConflictArchive[] = [],
): TaskReplayIdentityConflictArchive[] {
  const entries = [...current];
  for (const candidate of incoming) {
    const collisions = entries.filter(entry => entry.archiveId === candidate.archiveId
      || entry.resolutionKey === candidate.resolutionKey
      || entry.evidenceKey === candidate.evidenceKey);
    if (collisions.length > 0) {
      if (collisions.length !== 1
        || canonicalizePersistedValue(collisions[0]) !== canonicalizePersistedValue(candidate)) {
        throw new Error('Task replay identity conflict archive restore identity conflict');
      }
      continue;
    }
    entries.push(candidate);
  }
  return entries;
}

export function buildTaskReplaySupersessionReservation(
  archive: TaskReplayIdentityConflictArchive,
): RetryQueueSupersessionReservation | null {
  if (archive.decision !== 'use-action-payload-preserve-conflict'
    || archive.retryCandidates.length === 0
    || !isSyncOperationId(archive.supersessionToken)) return null;
  const retryItems = archive.retryCandidates
    .map(candidate => candidate as { id: string; operationId: string })
    .map(candidate => ({ id: candidate.id, operationId: candidate.operationId }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return {
    token: archive.supersessionToken,
    ownerUserId: archive.ownerUserId,
    entityType: 'task',
    entityId: archive.taskId,
    actionId: archive.actionId,
    actionOperationId: archive.actionOperationId,
    retryItems,
  };
}

export function taskReplayCandidatePayloadSignature(
  candidate: unknown,
  payload: TaskPayload,
  ownerUserId: string,
): string | null {
  if (!isRecord(candidate) || !isRecord(candidate['data'])) return null;
  const task = candidate['data'] as unknown as Task;
  const { displayId: _displayId, ...persistedTask } = task;
  return buildActionQueuePayloadSignature({
    task: persistedTask,
    projectId: payload.projectId,
    sourceUserId: ownerUserId,
    writeIntent: candidate['writeIntent'] as TaskPayload['writeIntent'],
  });
}

