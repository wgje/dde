import type { Task } from '../models';
import type { OperationConflictRecord } from './conflict-storage.helpers';
import type { QueuedAction, TaskPayload } from './action-queue.types';
import type { QueueRetryError } from './action-queue-storage.helpers';
import { buildActionQueuePayloadSignature } from './action-queue-identity.helpers';

export const TASK_CONFLICT_EVIDENCE_MARKER = '__NANOFLOW_TASK_CONFLICT_EVIDENCE_V1__:';
export const TASK_CONFLICT_EVIDENCE_MESSAGE_PREFIX = '同步冲突证据尚未写入冲突中心，原操作与双方快照已保留';
export const TASK_REPLAY_IDENTITY_CONFLICT_CODE = 'SYNC_TASK_REPLAY_IDENTITY_CONFLICT';
export const TASK_CONFLICT_EVIDENCE_PENDING_CODE = 'SYNC_TASK_CONFLICT_EVIDENCE_PENDING';
export const TASK_CONFLICT_EVIDENCE_PENDING_REASON = 'sync-replay-reconciliation-pending';
export const TASK_CONFLICT_EVIDENCE_PENDING_RPC_REASON = 'task-conflict-evidence-persistence-failed';
export const TASK_REPLAY_IDENTITY_EVIDENCE_MARKER = '__NANOFLOW_TASK_REPLAY_IDENTITY_EVIDENCE_V1__:';
export const TASK_REPLAY_IDENTITY_EVIDENCE_VERSION = 1;

export interface PendingTaskConflictEvidence {
  version: 1;
  ownerUserId: string;
  projectId: string;
  actionId: string;
  actionType: 'task:create' | 'task:update';
  operationId: string;
  conflictedAt: string;
  localVersion: number;
  conflict: OperationConflictRecord;
}

export type PendingTaskConflictEvidenceReadResult =
  | { status: 'none' }
  | { status: 'invalid'; reason: string }
  | { status: 'valid'; evidence: PendingTaskConflictEvidence };

export interface TaskReplayIdentityConflictAttemptEvidence {
  version: typeof TASK_REPLAY_IDENTITY_EVIDENCE_VERSION;
  ownerUserId: string;
  projectId: string;
  taskId: string;
  actionId: string;
  actionType: 'task:create' | 'task:update';
  operationId: string;
  replayConflictKind: string;
  capturedAt: string;
  retryCandidates: unknown[];
}

export type TaskReplayIdentityConflictEvidenceReadResult =
  | { status: 'none' }
  | { status: 'invalid'; reason: string }
  | { status: 'valid'; evidence: TaskReplayIdentityConflictAttemptEvidence };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function hasTaskIdentity(value: unknown, taskId: string): value is Task {
  return isRecord(value) && value['id'] === taskId;
}

function omitDisplayId(task: Task): Omit<Task, 'displayId'> {
  const { displayId: _displayId, ...persisted } = task;
  return persisted;
}

function payloadSignatureFor(
  task: Task,
  projectId: string,
  sourceUserId: string,
  writeIntent: TaskPayload['writeIntent'],
): string {
  return buildActionQueuePayloadSignature({
    task: omitDisplayId(task),
    projectId,
    sourceUserId,
    writeIntent,
  });
}

function encodeEvidenceJson(value: string): string {
  // Percent encoding is UTF-8 safe, browser/Node portable, and cannot inject the
  // retry serializer's '|' delimiter into the durable lastError envelope.
  return encodeURIComponent(value);
}

function decodeEvidenceJson(value: string): string {
  return decodeURIComponent(value);
}

export function createPendingTaskConflictEvidence(input: {
  ownerUserId: string;
  projectId: string;
  actionId: string;
  actionType: 'task:create' | 'task:update';
  operationId: string;
  conflictedAt: string;
  localVersion: number;
  conflict: OperationConflictRecord;
}): PendingTaskConflictEvidence {
  return {
    version: 1,
    ownerUserId: input.ownerUserId,
    projectId: input.projectId,
    actionId: input.actionId,
    actionType: input.actionType,
    operationId: input.operationId,
    conflictedAt: input.conflictedAt,
    localVersion: input.localVersion,
    conflict: input.conflict,
  };
}

/**
 * Carry the exact raw pending-conflict marker suffix through any later retry
 * settlement. New errors are placed first; the original marker bytes remain
 * unchanged at the end so malformed evidence is never rewritten or discarded.
 */
export function extractPendingTaskConflictEvidenceMarkerSuffix(
  errorText: string | undefined,
): string | undefined {
  if (!errorText || errorText.length === 0) return undefined;
  const markerIndex = errorText.indexOf(TASK_CONFLICT_EVIDENCE_MARKER);
  return markerIndex < 0 ? undefined : errorText.slice(markerIndex);
}

export function extractTaskReplayIdentityConflictEvidenceMarkerSuffix(
  errorText: string | undefined,
): string | undefined {
  if (!errorText || errorText.length === 0) return undefined;
  const markerIndex = errorText.indexOf(TASK_REPLAY_IDENTITY_EVIDENCE_MARKER);
  return markerIndex < 0 ? undefined : errorText.slice(markerIndex);
}

/** Preserve whichever task conflict evidence marker appeared first in the original message. */
export function extractTaskConflictEvidenceMarkerSuffix(
  errorText: string | undefined,
): string | undefined {
  if (!errorText || errorText.length === 0) return undefined;
  const markers = [TASK_CONFLICT_EVIDENCE_MARKER, TASK_REPLAY_IDENTITY_EVIDENCE_MARKER]
    .map(marker => errorText.indexOf(marker))
    .filter(index => index >= 0);
  return markers.length === 0 ? undefined : errorText.slice(Math.min(...markers));
}

export function preserveTaskConflictEvidenceErrorMessage(
  existingLastError: string | undefined,
  formattedError: string,
): string {
  if (formattedError.includes(TASK_CONFLICT_EVIDENCE_MARKER)
    || formattedError.includes(TASK_REPLAY_IDENTITY_EVIDENCE_MARKER)) return formattedError;
  const preservedMarker = extractTaskConflictEvidenceMarkerSuffix(existingLastError);
  return preservedMarker ? `${formattedError}\n${preservedMarker}` : formattedError;
}

export function buildTaskConflictEvidencePendingError(
  evidence: PendingTaskConflictEvidence,
): QueueRetryError {
  const encoded = encodeEvidenceJson(JSON.stringify(evidence));
  return {
    code: TASK_CONFLICT_EVIDENCE_PENDING_CODE,
    message: `${TASK_CONFLICT_EVIDENCE_MESSAGE_PREFIX} ${TASK_CONFLICT_EVIDENCE_MARKER}${encoded}`,
    details: {
      reason: TASK_CONFLICT_EVIDENCE_PENDING_REASON,
      rpcReason: TASK_CONFLICT_EVIDENCE_PENDING_RPC_REASON,
      deferred: true,
      retryable: true,
      operationId: evidence.operationId,
      actionId: evidence.actionId,
      actionType: evidence.actionType,
      taskId: evidence.conflict.entityId,
      projectId: evidence.projectId,
      conflictEvidenceEncoding: 'uri-json-v1',
    },
  };
}

export function buildTaskReplayIdentityConflictEvidence(input: {
  actionId: string;
  operationId: string;
  taskId: string;
  projectId: string;
  sourceUserId?: string;
  actionType: 'task:create' | 'task:update';
  conflictKind: string;
  retryCandidates?: readonly unknown[];
  capturedAt?: string;
}): TaskReplayIdentityConflictAttemptEvidence | null {
  if (!input.sourceUserId || !Array.isArray(input.retryCandidates) || input.retryCandidates.length === 0
    || input.actionId.length === 0 || input.operationId.length === 0
    || input.taskId.length === 0 || input.projectId.length === 0) return null;
  const capturedAt = input.capturedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(capturedAt))) return null;
  return {
    version: TASK_REPLAY_IDENTITY_EVIDENCE_VERSION,
    ownerUserId: input.sourceUserId,
    projectId: input.projectId,
    taskId: input.taskId,
    actionId: input.actionId,
    actionType: input.actionType,
    operationId: input.operationId,
    replayConflictKind: input.conflictKind,
    capturedAt,
    retryCandidates: structuredClone(input.retryCandidates) as unknown[],
  };
}

export function buildTaskReplayIdentityConflictError(input: {
  actionId: string;
  operationId: string;
  taskId: string;
  projectId: string;
  sourceUserId?: string;
  writeIntent?: TaskPayload['writeIntent'];
  payloadSignature?: string;
  actionType?: 'task:create' | 'task:update';
  conflictKind: string;
  correlationId?: string;
  retryCandidates?: readonly unknown[];
  capturedAt?: string;
}): QueueRetryError {
  const actionType = input.actionType ?? 'task:update';
  const evidence = buildTaskReplayIdentityConflictEvidence({
    actionId: input.actionId,
    operationId: input.operationId,
    taskId: input.taskId,
    projectId: input.projectId,
    sourceUserId: input.sourceUserId,
    actionType,
    conflictKind: input.conflictKind,
    retryCandidates: input.retryCandidates,
    capturedAt: input.capturedAt,
  });
  const message = `任务回放身份冲突，已保留原操作并隔离，禁止继续发起远端写入（${input.conflictKind}）`;
  return {
    code: TASK_REPLAY_IDENTITY_CONFLICT_CODE,
    message: evidence
      ? `${message} ${TASK_REPLAY_IDENTITY_EVIDENCE_MARKER}${encodeEvidenceJson(JSON.stringify(evidence))}`
      : message,
    details: {
      // Existing structured terminal classification: exact payload/operation identity cannot be proven.
      reason: 'operation_id_payload_mismatch',
      rpcReason: 'operation_id_payload_mismatch',
      replayConflictKind: input.conflictKind,
      actionId: input.actionId,
      operationId: input.operationId,
      actionType,
      taskId: input.taskId,
      projectId: input.projectId,
      ...(input.sourceUserId ? { sourceUserId: input.sourceUserId } : {}),
      ...(input.writeIntent ? { writeIntent: input.writeIntent } : {}),
      ...(input.payloadSignature ? { payloadSignature: input.payloadSignature } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(evidence ? {
        conflictEvidenceEncoding: 'uri-json-v1',
        retryCandidateCount: evidence.retryCandidates.length,
      } : {}),
    },
  };
}

function retryCandidateMatchesEvidence(value: unknown, expected: {
  ownerUserId: string;
  projectId: string;
  taskId: string;
}): boolean {
  if (!isRecord(value) || !isRecord(value['data'])) return false;
  return isNonEmptyString(value['id'])
    && isNonEmptyString(value['operationId'])
    && value['type'] === 'task'
    && value['operation'] === 'upsert'
    && value['projectId'] === expected.projectId
    && value['sourceUserId'] === expected.ownerUserId
    && value['data']['id'] === expected.taskId
    && typeof value['retryCount'] === 'number' && Number.isFinite(value['retryCount'])
    && typeof value['createdAt'] === 'number' && Number.isFinite(value['createdAt']);
}

export function readTaskReplayIdentityConflictEvidence(input: {
  action: QueuedAction;
  expectedOwnerUserId: string;
  actionType: 'task:create' | 'task:update';
}): TaskReplayIdentityConflictEvidenceReadResult {
  const lastError = typeof input.action.lastError === 'string' ? input.action.lastError : '';
  const markerIndex = lastError.indexOf(TASK_REPLAY_IDENTITY_EVIDENCE_MARKER);
  if (markerIndex < 0) return { status: 'none' };
  const markerSuffix = lastError.slice(markerIndex + TASK_REPLAY_IDENTITY_EVIDENCE_MARKER.length);
  const encoded = /^([^\s|]+)/.exec(markerSuffix)?.[1] ?? '';
  if (!encoded) return { status: 'invalid', reason: 'missing-evidence-payload' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeEvidenceJson(encoded));
  } catch {
    return { status: 'invalid', reason: 'malformed-evidence-payload' };
  }
  if (!isRecord(parsed) || parsed['version'] !== TASK_REPLAY_IDENTITY_EVIDENCE_VERSION) {
    return { status: 'invalid', reason: 'unsupported-evidence-version' };
  }
  const payload = input.action.payload as TaskPayload;
  if (!isRecord(payload) || !isRecord(payload.task)) {
    return { status: 'invalid', reason: 'missing-action-payload' };
  }
  const evidence = parsed as unknown as TaskReplayIdentityConflictAttemptEvidence;
  const expectedQueuedType = input.actionType === 'task:create' ? 'create' : 'update';
  if (input.action.entityType !== 'task' || input.action.type !== expectedQueuedType) {
    return { status: 'invalid', reason: 'action-type-mismatch' };
  }
  if (!isNonEmptyString(evidence.ownerUserId) || evidence.ownerUserId !== input.expectedOwnerUserId
    || payload.sourceUserId !== input.expectedOwnerUserId) return { status: 'invalid', reason: 'owner-mismatch' };
  if (evidence.projectId !== payload.projectId || evidence.taskId !== payload.task.id
    || evidence.actionId !== input.action.id || evidence.operationId !== input.action.operationId
    || evidence.actionType !== input.actionType || !isNonEmptyString(evidence.replayConflictKind)
    || !Number.isFinite(Date.parse(evidence.capturedAt))
    || !Array.isArray(evidence.retryCandidates) || evidence.retryCandidates.length === 0
    || !evidence.retryCandidates.every(candidate => retryCandidateMatchesEvidence(candidate, evidence))) {
    return { status: 'invalid', reason: 'attempt-evidence-mismatch' };
  }
  return { status: 'valid', evidence };
}

export function buildInvalidPendingTaskConflictEvidenceError(input: {
  actionId: string;
  operationId: string;
  taskId: string;
  projectId: string;
  actionType: 'task:create' | 'task:update';
  validationReason: string;
}): QueueRetryError {
  return buildTaskReplayIdentityConflictError({
    ...input,
    conflictKind: `conflict-evidence-invalid:${input.validationReason}`,
  });
}

export function readPendingTaskConflictEvidence(input: {
  action: QueuedAction;
  payload: TaskPayload;
  actionType: 'task:create' | 'task:update';
  expectedOwnerUserId: string;
}): PendingTaskConflictEvidenceReadResult {
  const lastError = typeof input.action.lastError === 'string' ? input.action.lastError : '';
  const markerIndex = lastError.indexOf(TASK_CONFLICT_EVIDENCE_MARKER);
  if (markerIndex < 0) return { status: 'none' };

  const markerSuffix = lastError.slice(markerIndex + TASK_CONFLICT_EVIDENCE_MARKER.length);
  // The URI-encoded JSON never contains whitespace or '|'. Stopping at those
  // delimiters keeps parsing valid if a legacy/buggy writer appended labels.
  const encoded = /^([^\s|]+)/.exec(markerSuffix)?.[1] ?? '';
  if (!encoded) return { status: 'invalid', reason: 'missing-evidence-payload' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeEvidenceJson(encoded));
  } catch {
    return { status: 'invalid', reason: 'malformed-evidence-payload' };
  }

  const validation = validatePendingTaskConflictEvidence(parsed, input);
  return validation === null
    ? { status: 'valid', evidence: parsed as PendingTaskConflictEvidence }
    : { status: 'invalid', reason: validation };
}

function validatePendingTaskConflictEvidence(
  value: unknown,
  input: {
    action: QueuedAction;
    payload: TaskPayload;
    actionType: 'task:create' | 'task:update';
    expectedOwnerUserId: string;
  },
): string | null {
  if (input.payload.structureRestore || input.payload.structureTaskOnlyRestore) {
    return 'structural-payload-mismatch';
  }
  if (!isRecord(value) || value['version'] !== 1) return 'unsupported-evidence-version';
  const evidence = value;
  const { action, payload, actionType, expectedOwnerUserId } = input;
  if (action.entityType !== 'task' || action.entityId !== payload.task.id) return 'action-entity-mismatch';
  if (!isNonEmptyString(evidence['ownerUserId']) || evidence['ownerUserId'] !== expectedOwnerUserId
    || payload.sourceUserId !== expectedOwnerUserId) return 'owner-mismatch';
  if (evidence['projectId'] !== payload.projectId) return 'project-mismatch';
  if (evidence['actionId'] !== action.id) return 'action-id-mismatch';
  if (evidence['actionType'] !== actionType) return 'action-type-mismatch';
  if (!isNonEmptyString(evidence['operationId']) || evidence['operationId'] !== action.operationId
    || (action.operationId ?? '').length === 0) return 'operation-id-mismatch';
  if (!isNonEmptyString(evidence['conflictedAt'])
    || typeof evidence['localVersion'] !== 'number' || !Number.isFinite(evidence['localVersion'])) {
    return 'invalid-conflict-metadata';
  }

  const conflict = evidence['conflict'];
  if (!isRecord(conflict)) return 'missing-conflict-record';
  if (conflict['actionId'] !== action.id || conflict['actionType'] !== actionType
    || conflict['entityType'] !== 'task' || conflict['entityId'] !== payload.task.id
    || conflict['projectId'] !== payload.projectId || conflict['operationId'] !== action.operationId
    || conflict['conflictedAt'] !== evidence['conflictedAt']) return 'conflict-identity-mismatch';
  if (!hasTaskIdentity(conflict['localEntity'], payload.task.id)) return 'local-snapshot-mismatch';
  if (conflict['remoteEntity'] !== undefined && !hasTaskIdentity(conflict['remoteEntity'], payload.task.id)) {
    return 'remote-snapshot-mismatch';
  }

  const expectedSignature = payloadSignatureFor(
    payload.task, payload.projectId, expectedOwnerUserId, payload.writeIntent,
  );
  const attemptedSignatures: unknown[] = [conflict['localEntity']];
  const details = isRecord(conflict['details']) ? conflict['details'] : null;
  if (details && details['attemptedEntity'] !== undefined) {
    attemptedSignatures.push(details['attemptedEntity']);
  }
  for (const candidate of attemptedSignatures) {
    if (!hasTaskIdentity(candidate, payload.task.id)) return 'attempted-payload-mismatch';
    const attemptedTask = candidate as Task;
    if (payloadSignatureFor(attemptedTask, payload.projectId, expectedOwnerUserId, payload.writeIntent)
      !== expectedSignature) return 'attempted-payload-mismatch';
  }
  if (details && details['currentLocalEntity'] !== undefined
    && !hasTaskIdentity(details['currentLocalEntity'], payload.task.id)) return 'current-local-snapshot-mismatch';
  return null;
}