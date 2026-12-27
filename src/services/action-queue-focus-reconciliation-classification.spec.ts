import { describe, expect, it } from 'vitest';
import { QUEUE_CONFIG } from '../config';
import { classifyQueueRetryError } from './action-queue-storage.helpers';
import { describeDeferredRetryReason, resolveDeferredRetryDelay } from './action-queue-retry-serialization';
import { createFailedActionSettlement } from './action-queue-owner-storage-failed-settlement.helpers';
import type { QueueRetryError } from './action-queue-storage.service';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import {
  FOCUS_BASE_RECOVERY_REQUIRED_MESSAGE,
  isPreservedRemoteFocusConflict,
} from './action-queue-dead-letter-counts.helpers';
import {
  FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER,
  buildFocusReplayIdentityConflictErrorMessage,
  createFocusReplayIdentityConflictEvidence,
} from './focus-replay-identity-conflict.helpers';

const pending = (details: Record<string, unknown> = {}): QueueRetryError => ({
  code: 'FOCUS_CONSOLE_SAVE_FAILED', message: 'snapshot requires reconciliation',
  details: { reason: 'focus-snapshot-reconciliation-pending', retryable: true, deferred: true, ...details },
});

describe('database transaction retry deferral', () => {
  it.each(['40001', '40P01', '55P03'])('defers SQLSTATE %s with the base delay and no budget burn', code => {
    const error: QueueRetryError = { code, message: 'transaction aborted' };
    expect(classifyQueueRetryError(error)).toBe('deferred');
    expect(describeDeferredRetryReason(error)).toBe('server-pressure');
    expect(resolveDeferredRetryDelay(error)).toBe(QUEUE_CONFIG.RETRY_BASE_DELAY);
    expect(createFailedActionSettlement({ retryCount: 999 } as QueuedAction, error))
      .toMatchObject({ errorType: 'deferred', shouldDeadLetter: false, syncState: 'retry_scheduled' });
  });

  it('respects an explicit non-retryable database transaction error', () => {
    expect(classifyQueueRetryError({ code: '40001', message: 'aborted', details: { retryable: false } })).toBe('unknown');
  });

  it('accepts the preserved database transaction error type', () => {
    const error: QueueRetryError = {
      message: 'transaction aborted',
      details: { errorType: 'DatabaseTransactionRetryableError' },
    };
    expect(classifyQueueRetryError(error)).toBe('deferred');
  });
});

describe('Focus snapshot reconciliation deferral is exact and nonterminal', () => {
  it('uses the exact reason and fixed base delay, not browser suspension polling', () => {
    expect(classifyQueueRetryError(pending())).toBe('deferred');
    expect(describeDeferredRetryReason(pending())).toBe('focus-snapshot-reconciliation-pending');
    expect(resolveDeferredRetryDelay(pending())).toBe(QUEUE_CONFIG.RETRY_BASE_DELAY);
  });

  it.each([
    { retryable: false }, { deferred: false }, { retryable: undefined }, { deferred: undefined },
    { retryable: 'true' }, { deferred: 'true' },
    { reason: 'other-reconciliation-pending' }, { reason: 'FOCUS-SNAPSHOT-RECONCILIATION-PENDING' },
    { reason: undefined },
  ])('does not grant deferral for malformed or unrelated details %j', details => {
    expect(classifyQueueRetryError(pending(details))).toBe('unknown');
  });

  it.each(['stale-payload-preserved-remotely', 'operation_id_payload_mismatch'])(
    'retains structured terminal business precedence for %s', rpcReason => {
      const error = pending({ rpcReason });
      expect(classifyQueueRetryError(error)).toBe('business');
      expect(createFailedActionSettlement({ retryCount: 0 } as QueuedAction, error))
        .toMatchObject({ errorType: 'business', shouldDeadLetter: true });
    },
  );

  it('classifies Focus replay operation/payload mismatch as terminal business evidence', () => {
    const evidence = createFocusReplayIdentityConflictEvidence({
      operationId: '11111111-1111-4111-8111-111111111111',
      serverOperationId: '11111111-1111-4111-8111-111111111111',
      entityId: '22222222-2222-4222-8222-222222222222',
      rpcStatus: 'unauthorized',
      rpcReason: 'operation_id_payload_mismatch',
      payloadDigest: '1111111111111111111111111111111111111111111111111111111111111111',
      existingPayloadDigest: '2222222222222222222222222222222222222222222222222222222222222222',
      baseUpdatedAt: '2026-02-03T04:05:06.789Z',
    });
    const error: QueueRetryError = {
      code: 'FOCUS_CONSOLE_SAVE_FAILED',
      message: buildFocusReplayIdentityConflictErrorMessage(evidence),
      details: {
        reason: 'operation_id_payload_mismatch',
        rpcReason: 'operation_id_payload_mismatch',
        rpcStatus: 'unauthorized',
        retryable: false,
        deferred: false,
      },
    };

    expect(classifyQueueRetryError(error)).toBe('business');
    expect(createFailedActionSettlement({ retryCount: 0 } as QueuedAction, error)).toMatchObject({
      errorType: 'business',
      shouldDeadLetter: true,
      errorMessage: expect.stringContaining(FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER),
    });
  });

  it('does not use up a retry budget even at its cap', () => {
    expect(createFailedActionSettlement({ retryCount: 999 } as QueuedAction, pending()))
      .toMatchObject({ errorType: 'deferred', shouldDeadLetter: false, syncState: 'retry_scheduled' });
  });

  it('keeps a confirmed version conflict available for recovery after queue settlement', () => {
    const action = { entityType: 'focus-session', retryCount: 0 } as QueuedAction;
    const settlement = createFailedActionSettlement(action, {
      code: 'FOCUS_CONSOLE_SAVE_FAILED', message: FOCUS_BASE_RECOVERY_REQUIRED_MESSAGE,
      details: { reason: 'focus-base-recovery-required', retryable: false },
    });
    expect(settlement).toMatchObject({ errorType: 'business', shouldDeadLetter: true });
    const item = { action: { ...action, lastError: settlement.errorMessage }, reason: 'business' } as DeadLetterItem;
    expect(isPreservedRemoteFocusConflict(item)).toBe(true);
    expect(isPreservedRemoteFocusConflict({ ...item, action: { ...item.action, entityType: 'task' } })).toBe(false);
  });

  it('uses the bounded retry budget for a verifiable missing predecessor', () => {
    const error: QueueRetryError = { code: 'FOCUS_CONSOLE_SAVE_FAILED', message: '专注会话的前序操作待同步',
      details: { reason: 'focus-base-operation-pending', retryable: true } };
    expect(createFailedActionSettlement({ retryCount: 0 } as QueuedAction, error))
      .toMatchObject({ shouldDeadLetter: false, syncState: 'retry_scheduled' });
    expect(createFailedActionSettlement({ retryCount: 999 } as QueuedAction, error))
      .toMatchObject({ shouldDeadLetter: true });
  });
});
