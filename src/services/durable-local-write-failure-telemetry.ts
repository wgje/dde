import type { LocalMutationCommitResult } from './local-mutation-commit';

export const DURABLE_LOCAL_WRITE_FAILURE_MESSAGE = 'Local durable mutation failed';

export type DurableLocalWriteOperation =
  | 'action-queue.enqueue'
  | 'action-queue.persist'
  | 'retry-queue.persist'
  | 'task-record.durable-commit'
  | 'project-operation.create'
  | 'project-operation.update'
  | 'project-operation.delete'
  | 'project-operation.import';

export type DurableLocalWriteStage =
  | 'outbox-intent'
  | 'before-reserve'
  | 'reserved'
  | 'prepared'
  | 'snapshot-committed'
  | 'sealed'
  | 'local-mutation-commit'
  | 'queue-enqueue'
  | 'durable-add'
  | 'durable-update'
  | 'durable-remove'
  | 'queue-persist'
  | 'storage-write'
  | 'storage-readback'
  | 'terminal-evidence'
  | 'offline-snapshot';

export type DurableLocalWriteReason =
  | 'owner-metadata-unavailable'
  | 'queue-frozen'
  | 'retry-supersession-unavailable'
  | 'owner-incarnation-retired'
  | 'intent-identity-mismatch'
  | 'malformed-intent'
  | 'conflict'
  | 'rejected'
  | 'storage-failed'
  | 'missing'
  | 'proof-rejected'
  | 'prepare-failed'
  | 'owner-stale'
  | 'schema-unavailable'
  | 'payload-overflow'
  | 'invalid-request'
  | 'corrupt-metadata'
  | 'restore-conflict'
  | 'rebinding'
  | 'ordinal-overflow'
  | 'closed'
  | 'readback-mismatch'
  | 'contention'
  | 'offline'
  | 'enqueue-returned-empty'
  | 'quota-exceeded'
  | 'unsupported'
  | 'security-error'
  | 'not-found'
  | 'constraint'
  | 'version'
  | 'aborted'
  | 'serialization-failed'
  | 'invalid-state'
  | 'generic-error'
  | 'unknown'
  | 'other';

export type DurableLocalWriteEntityType = 'task' | 'connection' | 'project' | 'attachment' | 'preference' | 'focus-session' | 'routine-task' | 'routine-completion' | 'blackbox' | 'unknown' | 'other';
export type DurableLocalWriteStatus = 'blocked' | 'failed';
export type DurableLocalWriteFailurePath =
  | 'retry-queue.idb-removal-digest-missing'
  | 'retry-queue.idb-removal-readback-unavailable'
  | 'retry-queue.idb-removal-retained'
  | 'retry-queue.mirror-predecessor-diverged'
  | 'retry-queue.mirror-removal-retained'
  | 'retry-queue.mirror-write-byte-mismatch'
  | 'retry-queue.mirror-envelope-unreadable'
  | 'retry-queue.mirror-unsupported';

/** Internal boundary result; ownerUserId and fence stay in memory and are never serialized as telemetry. */
export interface DurableLocalWriteBoundaryFailure {
  ownerUserId: string;
  stage: DurableLocalWriteStage;
  reason: DurableLocalWriteReason;
  entityType: string;
  status: DurableLocalWriteStatus;
}

export type DurableLocalWriteOwnerFence = () => boolean;
export type DurableLocalWriteBoundaryFailureReporter = (
  failure: DurableLocalWriteBoundaryFailure,
  isCurrent: DurableLocalWriteOwnerFence,
) => void;

export interface DurableLocalWriteFailureInput {
  operation: string;
  stage: string;
  reason: string;
  entityType: string;
  status: DurableLocalWriteStatus;
  failurePath?: string;
}

export interface DurableLocalWriteFailureTelemetry {
  message: typeof DURABLE_LOCAL_WRITE_FAILURE_MESSAGE;
  options: {
    level: 'error';
    tags: {
      eventType: 'local_persistence_failure';
      stage: DurableLocalWriteStage;
      reason: DurableLocalWriteReason;
      entityType: DurableLocalWriteEntityType;
      operation: DurableLocalWriteOperation;
      failurePath?: DurableLocalWriteFailurePath;
    };
    fingerprint: string[];
  };
}

const OPERATIONS = new Set<DurableLocalWriteOperation>([
  'action-queue.enqueue',
  'action-queue.persist',
  'retry-queue.persist',
  'task-record.durable-commit',
  'project-operation.create',
  'project-operation.update',
  'project-operation.delete',
  'project-operation.import',
]);

const STAGES = new Set<DurableLocalWriteStage>([
  'outbox-intent',
  'before-reserve',
  'reserved',
  'prepared',
  'snapshot-committed',
  'sealed',
  'local-mutation-commit',
  'queue-enqueue',
  'durable-add',
  'durable-update',
  'durable-remove',
  'queue-persist',
  'storage-write',
  'storage-readback',
  'terminal-evidence',
  'offline-snapshot',
]);

const REASONS = new Set<DurableLocalWriteReason>([
  'owner-metadata-unavailable',
  'queue-frozen',
  'retry-supersession-unavailable',
  'owner-incarnation-retired',
  'intent-identity-mismatch',
  'malformed-intent',
  'conflict',
  'rejected',
  'storage-failed',
  'missing',
  'proof-rejected',
  'prepare-failed',
  'owner-stale',
  'schema-unavailable',
  'payload-overflow',
  'invalid-request',
  'corrupt-metadata',
  'restore-conflict',
  'rebinding',
  'ordinal-overflow',
  'closed',
  'readback-mismatch',
  'contention',
  'offline',
  'enqueue-returned-empty',
  'quota-exceeded',
  'unsupported',
  'security-error',
  'not-found',
  'constraint',
  'version',
  'aborted',
  'serialization-failed',
  'invalid-state',
  'generic-error',
  'unknown',
  'other',
]);

const ENTITY_TYPES = new Set<DurableLocalWriteEntityType>([
  'task',
  'connection',
  'project',
  'attachment',
  'preference',
  'focus-session',
  'routine-task',
  'routine-completion',
  'blackbox',
  'unknown',
  'other',
]);

const FAILURE_PATHS = new Set<DurableLocalWriteFailurePath>([
  'retry-queue.idb-removal-digest-missing',
  'retry-queue.idb-removal-readback-unavailable',
  'retry-queue.idb-removal-retained',
  'retry-queue.mirror-predecessor-diverged',
  'retry-queue.mirror-removal-retained',
  'retry-queue.mirror-write-byte-mismatch',
  'retry-queue.mirror-envelope-unreadable',
  'retry-queue.mirror-unsupported',
]);

const MAX_DURABLE_WRITE_CAUSE_NODES = 16;

const EXPLICIT_ERROR_CODE_REASONS = new Map<string, DurableLocalWriteReason>([
  ['restore-stale', 'owner-stale'],
  ['foreign-owner', 'owner-incarnation-retired'],
  ['schema-unavailable', 'schema-unavailable'],
  ['payload-overflow', 'payload-overflow'],
  ['invalid-request', 'invalid-request'],
  ['corrupt-metadata', 'corrupt-metadata'],
  ['restore-conflict', 'restore-conflict'],
  ['rebinding', 'rebinding'],
  ['ordinal-overflow', 'ordinal-overflow'],
  ['closed', 'closed'],
  ['queue-frozen', 'queue-frozen'],
  ['quota-exceeded', 'quota-exceeded'],
]);

const STRUCTURED_ERROR_NAME_REASONS = new Map<string, DurableLocalWriteReason>([
  ['ProtectedQueueMutationError', 'contention'],
  ['RetryQueueStorageIdentityConflictError', 'contention'],
  ['RetryQueueDurablePredecessorMissingError', 'contention'],
  ['RetryQueuePendingLocalRemovalUnconfirmedError', 'contention'],
  ['LocalBackupUiRestoreWriterPausedError', 'contention'],
  ['RetryQueueUnprovableDescriptorError', 'serialization-failed'],
  ['RetryQueueIdbPersistedRepresentationError', 'serialization-failed'],
  ['RetryQueueLocalRemovalDigestError', 'serialization-failed'],
  ['BrowserNetworkSuspendedError', 'offline'],
  ['OfflineError', 'offline'],
]);

const NATIVE_ERROR_NAME_REASONS = new Map<string, DurableLocalWriteReason>([
  ['QuotaExceededError', 'quota-exceeded'],
  ['NotSupportedError', 'unsupported'],
  ['SecurityError', 'security-error'],
  ['NotFoundError', 'not-found'],
  ['ConstraintError', 'constraint'],
  ['VersionError', 'version'],
  ['AbortError', 'aborted'],
  ['DataCloneError', 'serialization-failed'],
  ['InvalidStateError', 'invalid-state'],
  ['UnknownError', 'unknown'],
]);

const REMOVAL_FENCE_REASON_MAP = new Map<string, DurableLocalWriteReason>([
  ['read-error', 'readback-mismatch'],
  ['malformed', 'corrupt-metadata'],
  ['persistence-failed', 'storage-failed'],
]);

const NON_CAPTURE_DURABLE_WRITE_REASONS = new Set<string>([
  'aborted',
  'offline',
  'contention',
  'owner-stale',
  'owner-incarnation-retired',
]);

function readDurableWriteErrorField(
  error: object,
  field: 'name' | 'code' | 'reason' | 'cause',
): unknown {
  try {
    return (error as Record<string, unknown>)[field];
  } catch {
    return undefined;
  }
}

/**
 * Walk an Error/cause chain with fixed memory and cycle protection. Explicit
 * owner/schema/payload outcomes win; otherwise a native browser storage error
 * wins over a generic wrapper such as SnapshotAuthorityError('storage-failure').
 */
export function durableLocalWriteReasonFromError(error: unknown): DurableLocalWriteReason {
  const stack: unknown[] = [error];
  const seen = new WeakSet<object>();
  let bestReason: DurableLocalWriteReason | null = null;
  let bestPriority = Number.POSITIVE_INFINITY;

  const consider = (reason: DurableLocalWriteReason | undefined, priority: number): void => {
    if (reason && priority < bestPriority) {
      bestReason = reason;
      bestPriority = priority;
    }
  };

  for (let visited = 0; visited < MAX_DURABLE_WRITE_CAUSE_NODES && stack.length > 0; visited += 1) {
    const current = stack.pop();
    if ((typeof current !== 'object' || current === null) && typeof current !== 'function') continue;
    const node = current as object;
    if (seen.has(node)) continue;
    seen.add(node);

    const nameValue = readDurableWriteErrorField(node, 'name');
    const codeValue = readDurableWriteErrorField(node, 'code');
    const structuredReasonValue = readDurableWriteErrorField(node, 'reason');
    const name = typeof nameValue === 'string' ? nameValue : '';
    const code = typeof codeValue === 'string' ? codeValue : '';
    const structuredReason = typeof structuredReasonValue === 'string' ? structuredReasonValue : '';

    const explicit = EXPLICIT_ERROR_CODE_REASONS.get(code);
    if (explicit) {
      consider(explicit, 0);
      return explicit;
    }
    const namedStructuredReason = STRUCTURED_ERROR_NAME_REASONS.get(name);
    consider(namedStructuredReason, 0);
    if (name === 'RetryQueueRemovalFenceLedgerError') {
      consider(REMOVAL_FENCE_REASON_MAP.get(structuredReason), 0);
    }
    const nativeReason = NATIVE_ERROR_NAME_REASONS.get(name);
    consider(nativeReason, name === 'UnknownError' ? 4 : 1);
    consider(code === 'storage-failure' ? 'storage-failed' : undefined, 2);
    consider(name === 'Error' ? 'generic-error' : undefined, 3);

    const cause = readDurableWriteErrorField(node, 'cause');
    if (cause !== undefined) stack.push(cause);
  }

  return bestReason ?? 'unknown';
}

/** Normalize storage state labels before they cross the telemetry boundary. */
export function durableLocalWriteReasonFromStorageState(state: string): DurableLocalWriteReason {
  const normalized = state.trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (normalized === 'quota_exceeded' || normalized === 'storage_quota_exceeded') return 'quota-exceeded';
  if (normalized === 'storage_failure' || normalized === 'backup_failed' || normalized === 'persistence_failed') {
    return 'storage-failed';
  }
  if (normalized === 'storage_size_limit' || normalized === 'payload_overflow') return 'payload-overflow';
  if (normalized === 'storage_unprovable_payload' || normalized === 'serialization_failed') return 'serialization-failed';
  if (normalized === 'readback_mismatch' || normalized === 'readback_failed') return 'readback-mismatch';
  if (normalized === 'corrupt_metadata' || normalized === 'corrupt_snapshot') return 'corrupt-metadata';
  if (normalized === 'schema_unavailable') return 'schema-unavailable';
  if (normalized === 'unsupported' || normalized === 'not_supported') return 'unsupported';
  return REASONS.has(state as DurableLocalWriteReason)
    ? state as DurableLocalWriteReason
    : 'other';
}

/** Expected stale/contention/abort/offline outcomes remain local diagnostics. */
export function shouldCaptureDurableLocalWriteFailure(reason: string): boolean {
  return !NON_CAPTURE_DURABLE_WRITE_REASONS.has(reason.trim().toLowerCase());
}

export function buildLocalMutationCommitFailureInput(
  result: Exclude<LocalMutationCommitResult, { status: 'committed' }>,
  entityType: string,
): DurableLocalWriteFailureInput {
  return {
    operation: 'task-record.durable-commit',
    stage: result.stage,
    reason: result.status === 'blocked'
      ? result.reason
      : durableLocalWriteReasonFromError(result.error),
    entityType,
    status: result.status,
  };
}

export interface DurableLocalWriteFailureReporter {
  captureMessage(message: string, options: DurableLocalWriteFailureTelemetry['options']): unknown;
}

export function captureDurableLocalWriteFailure(
  reporter: DurableLocalWriteFailureReporter | null | undefined,
  input: DurableLocalWriteFailureInput,
): void {
  try {
    if (!shouldCaptureDurableLocalWriteFailure(input.reason)) return;
    const telemetry = buildDurableLocalWriteFailureTelemetry(input);
    reporter?.captureMessage(telemetry.message, telemetry.options);
  } catch {
    // Telemetry must never change the local commit outcome.
  }
}

export function buildDurableLocalWriteFailureTelemetry(
  input: DurableLocalWriteFailureInput,
): DurableLocalWriteFailureTelemetry {
  const operation = OPERATIONS.has(input.operation as DurableLocalWriteOperation)
    ? input.operation as DurableLocalWriteOperation
    : 'task-record.durable-commit';
  const stage = STAGES.has(input.stage as DurableLocalWriteStage)
    ? input.stage as DurableLocalWriteStage
    : 'local-mutation-commit';
  const reason = REASONS.has(input.reason as DurableLocalWriteReason)
    ? input.reason as DurableLocalWriteReason
    : 'other';
  const entityType = ENTITY_TYPES.has(input.entityType as DurableLocalWriteEntityType)
    ? input.entityType as DurableLocalWriteEntityType
    : 'other';
  const failurePath = operation === 'retry-queue.persist' && stage === 'storage-readback'
    && FAILURE_PATHS.has(input.failurePath as DurableLocalWriteFailurePath)
    ? input.failurePath as DurableLocalWriteFailurePath
    : undefined;

  return {
    message: DURABLE_LOCAL_WRITE_FAILURE_MESSAGE,
    options: {
      level: 'error',
      tags: {
        eventType: 'local_persistence_failure',
        stage,
        reason,
        entityType,
        operation,
        ...(failurePath ? { failurePath } : {}),
      },
      fingerprint: [
        DURABLE_LOCAL_WRITE_FAILURE_MESSAGE,
        'local_persistence_failure',
        operation,
        stage,
        reason,
        entityType,
        ...(failurePath ? [failurePath] : []),
      ],
    },
  };
}
