import { SYNC_CONFIG } from '../config';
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


interface ReplayRetryActionIdentity {
  operationId: string;
  errorType?: string;
}

interface SyncReplayReconciliationRetry {
  version: 1;
  ownerUserId: string;
  operationId: string;
  nextAutomaticAttemptAt: number;
  diagnostics?: SyncReconciliationDiagnostics;
  rpcReason?: string;
}

/** Retain a per-operation automatic poll deadline in the existing durable queue item. */
export function bindSyncReplayReconciliationRetry<T extends ReplayRetryActionIdentity>(
  action: T, ownerUserId: string, error: unknown, now = Date.now(),
): T {
  const next = { ...action };
  Reflect.deleteProperty(next, 'syncReplayReconciliationRetry');
  const details = (error as { details?: Record<string, unknown> } | null)?.details;
  if (action.errorType === 'deferred' && isSyncReplayReconciliationError(error)
    && details?.['rpcReason'] !== 'operation_in_progress') {
    const state: SyncReplayReconciliationRetry = {
      version: 1, ownerUserId, operationId: action.operationId,
      nextAutomaticAttemptAt: now + SYNC_CONFIG.POLLING_INTERVAL,
      diagnostics: normalizeSyncReconciliationDiagnostics(details?.['diagnostics']),
      ...(typeof details?.['rpcReason'] === 'string' ? { rpcReason: details['rpcReason'].slice(0, 160) } : {}),
    };
    Object.assign(next, { syncReplayReconciliationRetry: state });
  }
  return next;
}

/** A timer for another action must not turn immutable legacy evidence into a hot loop. */
export function getSyncReplayReconciliationRetryDelay(
  action: ReplayRetryActionIdentity, ownerUserId: string, now = Date.now(),
): number {
  if (action.errorType !== 'deferred') return 0;
  const state = (action as ReplayRetryActionIdentity & {
    syncReplayReconciliationRetry?: Partial<SyncReplayReconciliationRetry>;
  }).syncReplayReconciliationRetry;
  if (!state || state.version !== 1 || state.ownerUserId !== ownerUserId
    || state.operationId !== action.operationId || typeof state.nextAutomaticAttemptAt !== 'number'
    || !Number.isFinite(state.nextAutomaticAttemptAt)) return 0;
  const remaining = state.nextAutomaticAttemptAt - now;
  // Malformed imports or a backwards clock jump cannot defer an operation indefinitely.
  return remaining > 0 && remaining <= SYNC_CONFIG.POLLING_INTERVAL ? remaining : 0;
}


export function scheduleSyncReplayReconciliationRetry(
  action: ReplayRetryActionIdentity, ownerUserId: string, schedule: (delay: number) => void,
): boolean {
  const delay = getSyncReplayReconciliationRetryDelay(action, ownerUserId);
  if (delay <= 0) return false;
  schedule(delay);
  return true;
}
