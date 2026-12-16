import { describe, expect, it } from 'vitest';
import { classifyQueueRetryError, type QueueRetryError } from './action-queue-storage.helpers';

const pending = (details: Record<string, unknown> = {}): QueueRetryError => ({
  code: 'SYNC_TASK_WRITE_FAILED',
  message: 'task replay remains pending',
  details: {
    reason: 'task-sync-failed', actionType: 'task:create',
    taskId: 'task-1', projectId: 'project-1',
    deferred: true, retryable: true, ...details,
  },
});

describe('task replay retry classification', () => {
  it.each(['task:create', 'task:update'])('defers the recognized %s handoff', actionType => {
    expect(classifyQueueRetryError(pending({ actionType }))).toBe('deferred');
  });

  it.each([
    { reason: undefined }, { reason: 'other-reconciliation-pending' },
    { actionType: 'task:delete' }, { actionType: 'project:create' },
    { taskId: undefined }, { taskId: '' }, { projectId: undefined }, { projectId: '' },
    { deferred: false }, { retryable: false }, { deferred: 'true' },
  ])('does not grant deferral for malformed evidence %j', details => {
    expect(classifyQueueRetryError(pending(details))).toBe('unknown');
  });

  it('does not accept flags without the exact error code', () => {
    expect(classifyQueueRetryError({ ...pending(), code: 'OTHER' })).toBe('unknown');
  });

  it.each(['stale-payload-preserved-remotely', 'operation_id_payload_mismatch'])(
    'retains terminal business precedence for %s', rpcReason => {
      expect(classifyQueueRetryError(pending({ rpcReason }))).toBe('business');
    },
  );
});
