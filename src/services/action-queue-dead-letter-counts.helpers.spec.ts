import { describe, expect, it } from 'vitest';
import type { DeadLetterItem } from './action-queue.types';
import {
  isFocusReplayIdentityConflictDeadLetter,
  isPreservedRemoteFocusConflict,
  isTaskReplayIdentityConflictDeadLetter,
  projectActionQueueDeadLetterCounts,
  readFocusReplayIdentityConflictDeadLetterEvidence,
} from './action-queue-dead-letter-counts.helpers';
import {
  FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER,
  buildFocusReplayIdentityConflictErrorMessage,
  createFocusReplayIdentityConflictEvidence,
} from './focus-replay-identity-conflict.helpers';
import { requiresExplicitConflictRecovery } from './queue-conflict-recovery.helpers';

const MARKER = '远端专注会话已更新，本地变更已保留等待处理';

function deadLetter(
  id: string,
  entityType: DeadLetterItem['action']['entityType'],
  reason: string,
  lastError?: string,
): DeadLetterItem {
  return {
    action: {
      id,
      operationId: `operation-${id}`,
      type: 'update',
      entityType,
      entityId: `entity-${id}`,
      payload: {} as never,
      timestamp: 1,
      retryCount: 1,
      lastError,
    },
    failedAt: '2026-12-15T00:00:00.000Z',
    reason,
  };
}

describe('ActionQueue dead-letter count projection', () => {
  it('projects 7 actionable failures and 1 reason-only preserved focus conflict from 8 items', () => {
    const items = [
      deadLetter('focus-reason-only', 'focus-session', 'remote-newer'),
      ...Array.from({ length: 7 }, (_, index) =>
        deadLetter(`ordinary-${index}`, 'task', `permission denied ${index}`, `HTTP 403 ${index}`)),
    ];

    expect(isPreservedRemoteFocusConflict(items[0])).toBe(true);
    expect(projectActionQueueDeadLetterCounts(items)).toEqual({
      total: 8,
      preservedRemoteFocusConflicts: 1,
      actionableFailures: 7,
    });
  });

  it('recognizes the legacy message-only preserved focus conflict with the same classifier', () => {
    const item = deadLetter(
      'focus-message-only',
      'focus-session',
      '业务错误: FOCUS_CONSOLE_SAVE_FAILED',
      `FOCUS_CONSOLE_SAVE_FAILED | ${MARKER}`,
    );

    expect(isPreservedRemoteFocusConflict(item)).toBe(true);
    expect(projectActionQueueDeadLetterCounts([item])).toEqual({
      total: 1,
      preservedRemoteFocusConflicts: 1,
      actionableFailures: 0,
    });
  });

  it('excludes Focus and Task replay conflicts from shared actionable failures', () => {
    const items = [
      deadLetter('focus-reason-only', 'focus-session', 'remote-newer'),
      deadLetter('task-reason', 'task', 'operation_id_payload_mismatch'),
      deadLetter('task-code', 'task', 'business', 'SYNC_TASK_REPLAY_IDENTITY_CONFLICT | isolated'),
      deadLetter('task-message', 'task', 'business', '任务回放身份冲突，已保留原操作并隔离'),
      ...Array.from({ length: 7 }, (_, index) =>
        deadLetter(`ordinary-${index}`, 'task', `permission denied ${index}`, `HTTP 403 ${index}`)),
    ];

    expect(items.slice(1, 4).every(isTaskReplayIdentityConflictDeadLetter)).toBe(true);
    expect(projectActionQueueDeadLetterCounts(items)).toEqual({
      total: 11,
      preservedRemoteFocusConflicts: 1,
      actionableFailures: 7,
    });
  });

  it('recognizes Focus replay identity drift and recovers its durable digest evidence', () => {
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
    const message = buildFocusReplayIdentityConflictErrorMessage(evidence);
    const item = deadLetter(
      'focus-replay-mismatch',
      'focus-session',
      `业务错误: FOCUS_CONSOLE_SAVE_FAILED | ${message}`,
      `FOCUS_CONSOLE_SAVE_FAILED | ${message}`,
    );

    expect(isFocusReplayIdentityConflictDeadLetter(item)).toBe(true);
    expect(isPreservedRemoteFocusConflict(item)).toBe(false);
    expect(requiresExplicitConflictRecovery(item)).toBe(true);
    expect(item.action.lastError).toContain(FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER);
    expect(readFocusReplayIdentityConflictDeadLetterEvidence(item)).toEqual({
      status: 'valid', evidence,
    });
    expect(isFocusReplayIdentityConflictDeadLetter(
      deadLetter('task-mismatch', 'task', 'operation_id_payload_mismatch'),
    )).toBe(false);
  });

  it('does not reclassify non-focus actions or ordinary focus failures as preserved conflicts', () => {
    const items = [
      deadLetter('task-marker', 'task', MARKER, MARKER),
      deadLetter('focus-ordinary', 'focus-session', 'network failed', '网络错误'),
    ];

    expect(projectActionQueueDeadLetterCounts(items)).toEqual({
      total: 2,
      preservedRemoteFocusConflicts: 0,
      actionableFailures: 2,
    });
  });
});
