import { describe, expect, it } from 'vitest';
import { QUEUE_CONFIG, SYNC_CONFIG } from '../config';
import { classifyQueueRetryError } from '../services/action-queue-storage.helpers';
import { describeDeferredRetryReason, resolveDeferredRetryDelay } from '../services/action-queue-retry-serialization';
import { createFailedActionSettlement } from '../services/action-queue-owner-storage-failed-settlement.helpers';
import type { QueuedAction } from '../services/action-queue.types';
import { bindSyncReplayReconciliationRetry, getSyncReplayReconciliationRetryDelay, createSyncReplayReconciliationError, isSyncReplayReconciliationError } from './sync-replay-reconciliation-error';

const pending = () => createSyncReplayReconciliationError('original-operation', { reason: 'legacy_receipt_identity_unproven' }) as Error & { code: string; details: Record<string, unknown> };
describe('receipt reconciliation queue boundary', () => {
  it('persists the proof phase and receipt in identity-bound queue metadata, not the user message', () => {
    const diagnostics = { version: 1 as const, phase: 'remote-row' as const, reason: 'remote-row-incomplete' as const, receipt: 'invalid' as const };
    const error = createSyncReplayReconciliationError('operation', { reason: 'remote_outcome_unknown', diagnostics });
    const action = bindSyncReplayReconciliationRetry({ operationId: 'operation', errorType: 'deferred' }, 'owner-a', error, 1000);
    expect(JSON.parse(JSON.stringify(action))).toMatchObject({ operationId: 'operation',
      syncReplayReconciliationRetry: { version: 1, ownerUserId: 'owner-a', operationId: 'operation',
        diagnostics, rpcReason: 'remote_outcome_unknown' } });
    expect(error.message).not.toContain('remote-row-incomplete');
    expect(getSyncReplayReconciliationRetryDelay(action, 'owner-b', 1000)).toBe(0);
  });
  it('slow-polls unprovable receipts without exhausting the retry budget', () => {
    const error = pending();
    expect(classifyQueueRetryError(error)).toBe('deferred');
    expect(describeDeferredRetryReason(error)).toBe('sync-replay-reconciliation-pending');
    expect(resolveDeferredRetryDelay(error)).toBe(SYNC_CONFIG.POLLING_INTERVAL);
    expect(createFailedActionSettlement({ retryCount: 999 } as QueuedAction, error))
      .toMatchObject({ errorType: 'deferred', shouldDeadLetter: false });
    expect(error.details['operationId']).toBe('original-operation');
  });
  it('keeps operation-in-progress retries short', () => {
    const error = pending();
    error.details['rpcReason'] = 'operation_in_progress';
    expect(resolveDeferredRetryDelay(error)).toBe(QUEUE_CONFIG.RETRY_BASE_DELAY);
    expect(classifyQueueRetryError(error)).toBe('deferred');
  });
  it.each([undefined, 'future-reconciliation-reason'])('slow-polls unknown reconciliation reason %s', reason => {
    const error = pending();
    error.details['rpcReason'] = reason;
    expect(resolveDeferredRetryDelay(error)).toBe(SYNC_CONFIG.POLLING_INTERVAL);
  });
  it('binds durable automatic retry deadlines to owner and original operation', () => {
    const original = { operationId: 'original-operation', errorType: 'deferred', payload: { title: 'retained' } };
    const action = bindSyncReplayReconciliationRetry(original, 'owner-a', pending(), 1000);
    expect(original).not.toHaveProperty('syncReplayReconciliationRetry');
    expect(action.payload).toBe(original.payload);
    expect(action.operationId).toBe(original.operationId);
    expect(getSyncReplayReconciliationRetryDelay(action, 'owner-a', 1000)).toBe(SYNC_CONFIG.POLLING_INTERVAL);
    expect(getSyncReplayReconciliationRetryDelay(action, 'owner-b', 1000)).toBe(0);
    expect(getSyncReplayReconciliationRetryDelay({ ...action, operationId: 'new-operation' }, 'owner-a', 1000)).toBe(0);
    expect(getSyncReplayReconciliationRetryDelay(action, 'owner-a', 1000 + SYNC_CONFIG.POLLING_INTERVAL)).toBe(0);
    expect(getSyncReplayReconciliationRetryDelay(action, 'owner-a', -1)).toBe(0);
    const busy = pending();
    busy.details['rpcReason'] = 'operation_in_progress';
    expect(bindSyncReplayReconciliationRetry(action, 'owner-a', busy, 1000))
      .not.toHaveProperty('syncReplayReconciliationRetry');
    expect(bindSyncReplayReconciliationRetry(action, 'owner-a', new Error('network'), 1000))
      .not.toHaveProperty('syncReplayReconciliationRetry');
  });
  it.each([{ deferred: false }, { retryable: false }, { reason: 'unrelated-pending' }, { reason: undefined }])(
    'does not defer unrelated/malformed details %j', patch => {
      const error = pending();
      Object.assign(error.details, patch);
      expect(isSyncReplayReconciliationError(error)).toBe(false);
      expect(classifyQueueRetryError(error)).toBe('unknown');
    },
  );
  it('keeps an actual payload mismatch terminal', () => {
    const error = pending();
    error.details['rpcReason'] = 'operation_id_payload_mismatch';
    expect(classifyQueueRetryError(error)).toBe('business');
  });
});
