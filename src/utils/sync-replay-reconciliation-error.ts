import { QUEUE_CONFIG, REQUEST_THROTTLE_CONFIG, SYNC_CONFIG } from '../config';
import { createRetryDeferredError } from './retry-deferred-error';
import { normalizeSyncReconciliationDiagnostics, type SyncReconciliationDiagnostics } from './sync-reconciliation-diagnostics';

interface SyncReplayReconciliationResult {
  reason?: string;
  payloadDigest?: string | null;
  existingPayloadDigest?: string | null;
  replayPayloadDigest?: string | null;
  diagnostics?: SyncReconciliationDiagnostics;
}

/** Unknown receipts retain their original local operation until reconciled. */
export function buildSyncReplayReconciliationDetails(operationId: string, result: SyncReplayReconciliationResult): Record<string, unknown> {
  const diagnostics = normalizeSyncReconciliationDiagnostics(result.diagnostics);
  return { reason: 'sync-replay-reconciliation-pending', deferred: true, retryable: true,
    operationId, rpcReason: result.reason, payloadDigest: result.payloadDigest,
    existingPayloadDigest: result.existingPayloadDigest, replayPayloadDigest: result.replayPayloadDigest,
    ...(diagnostics ? { diagnostics } : {}) };
}

export function createSyncReplayReconciliationError(operationId: string, result: SyncReplayReconciliationResult): Error {
  return Object.assign(createRetryDeferredError('Sync receipt identity requires reconciliation; local operation retained'), {
    code: 'SYNC_REPLAY_RECONCILIATION_PENDING', details: buildSyncReplayReconciliationDetails(operationId, result),
  });
}

export function isSyncReplayReconciliationError(error: unknown): boolean {
  const details = (error as { details?: Record<string, unknown> } | null)?.details;
  return details?.['reason'] === 'sync-replay-reconciliation-pending'
    && details?.['deferred'] === true && details?.['retryable'] === true;
}

/** Readback transport failures are recoverable; immutable missing-history evidence is not. */
export function isTransientSyncReplayReconciliationError(error: unknown): boolean {
  if (!isSyncReplayReconciliationError(error)) return false;
  return isTransientProofDiagnostic(
    (error as { details?: Record<string, unknown> }).details?.['diagnostics'],
  );
}

function isTransientProofDiagnostic(value: unknown): boolean {
  const diagnostics = normalizeSyncReconciliationDiagnostics(value);
  return diagnostics?.reason === 'proof-read-failed'
    || diagnostics?.reason === 'client-unavailable'
    || (diagnostics?.phase === 'protocol' && diagnostics.reason === 'protocol-probe-deferred');
}


interface ReplayRetryActionIdentity {
  operationId: string;
  errorType?: string;
}

export interface SyncReplayReconciliationRetry {
  version: 1;
  ownerUserId: string;
  operationId: string;
  nextAutomaticAttemptAt: number;
  diagnostics?: SyncReconciliationDiagnostics;
  rpcReason?: string;
  /** Persisted transient proof failures keep their identity while backing off. */
  transientProofRetryCount?: number;
}

export interface SyncReplayReconciliationRetryUpdate {
  state: SyncReplayReconciliationRetry;
  delay: number;
}

function readBoundRetryState(
  action: ReplayRetryActionIdentity,
  ownerUserId: string,
): Partial<SyncReplayReconciliationRetry> | null {
  const state = (action as ReplayRetryActionIdentity & {
    syncReplayReconciliationRetry?: Partial<SyncReplayReconciliationRetry>;
  }).syncReplayReconciliationRetry;
  return state && state.version === 1 && state.ownerUserId === ownerUserId
    && state.operationId === action.operationId ? state : null;
}

function normalizeTransientProofRetryCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? Math.min(value, 20)
    : 0;
}

function resolveTransientProofRetryDelay(attempt: number): number {
  return Math.min(
    REQUEST_THROTTLE_CONFIG.RETRY_MAX_DELAY,
    QUEUE_CONFIG.RETRY_BASE_DELAY * 2 ** Math.min(attempt, 20),
  );
}

/** One durable backoff algorithm used by settlement, retry timers and restarts. */
export function resolveSyncReplayReconciliationRetryUpdate(
  action: ReplayRetryActionIdentity,
  ownerUserId: string,
  error: unknown,
  now = Date.now(),
): SyncReplayReconciliationRetryUpdate | null {
  if (!isSyncReplayReconciliationError(error)) return null;
  const details = (error as { details?: Record<string, unknown> }).details;
  const busy = details?.['rpcReason'] === 'operation_in_progress';
  const transient = isTransientSyncReplayReconciliationError(error);
  const previousTransientCount = transient
    ? normalizeTransientProofRetryCount(readBoundRetryState(action, ownerUserId)?.transientProofRetryCount)
    : 0;
  const nextTransientCount = transient ? Math.min(previousTransientCount + 1, 20) : undefined;
  const delay = busy
    ? QUEUE_CONFIG.RETRY_BASE_DELAY
    : transient
      ? resolveTransientProofRetryDelay(previousTransientCount)
      : SYNC_CONFIG.POLLING_INTERVAL;
  return {
    delay,
    state: {
      version: 1, ownerUserId, operationId: action.operationId,
      nextAutomaticAttemptAt: now + delay,
      diagnostics: normalizeSyncReconciliationDiagnostics(details?.['diagnostics']),
      ...(typeof details?.['rpcReason'] === 'string' ? { rpcReason: details['rpcReason'].slice(0, 160) } : {}),
      ...(nextTransientCount !== undefined ? { transientProofRetryCount: nextTransientCount } : {}),
    },
  };
}

export function resolveSyncReplayReconciliationRetryDelay(
  action: ReplayRetryActionIdentity,
  ownerUserId: string,
  error: unknown,
  now = Date.now(),
): number | null {
  return resolveSyncReplayReconciliationRetryUpdate(action, ownerUserId, error, now)?.delay ?? null;
}

/** Retain a per-operation automatic poll deadline in the existing durable queue item. */
export function bindSyncReplayReconciliationRetry<T extends ReplayRetryActionIdentity>(
  action: T, ownerUserId: string, error: unknown, now = Date.now(),
): T {
  const next = { ...action };
  Reflect.deleteProperty(next, 'syncReplayReconciliationRetry');
  const update = action.errorType === 'deferred'
    ? resolveSyncReplayReconciliationRetryUpdate(action, ownerUserId, error, now)
    : null;
  if (update) Object.assign(next, { syncReplayReconciliationRetry: update.state });
  return next;
}

/** A timer for another action must not turn immutable legacy evidence into a hot loop. */
export function getSyncReplayReconciliationRetryDelay(
  action: ReplayRetryActionIdentity, ownerUserId: string, now = Date.now(),
): number {
  if (action.errorType !== 'deferred') return 0;
  const state = readBoundRetryState(action, ownerUserId);
  if (!state || typeof state.nextAutomaticAttemptAt !== 'number'
    || !Number.isFinite(state.nextAutomaticAttemptAt)) return 0;
  const remaining = state.nextAutomaticAttemptAt - now;
  // Malformed imports or a backwards clock jump cannot defer an operation indefinitely.
  if (!(remaining > 0 && remaining <= SYNC_CONFIG.POLLING_INTERVAL)) return 0;

  // Older clients stored a full poll interval for temporary read failures.
  // Recover the original attempt time without changing the recorded evidence.
  if (state.transientProofRetryCount === undefined && isTransientProofDiagnostic(state.diagnostics)) {
    return Math.max(0, remaining - SYNC_CONFIG.POLLING_INTERVAL + QUEUE_CONFIG.RETRY_BASE_DELAY);
  }
  return remaining;
}


export function scheduleSyncReplayReconciliationRetry(
  action: ReplayRetryActionIdentity, ownerUserId: string, schedule: (delay: number) => void,
): boolean {
  const delay = getSyncReplayReconciliationRetryDelay(action, ownerUserId);
  if (delay <= 0) return false;
  schedule(delay);
  return true;
}
