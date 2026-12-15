import { describe, expect, it } from 'vitest';
import type { DeadLetterItem } from './action-queue.types';
import {
  isPreservedRemoteFocusConflict,
  projectActionQueueDeadLetterCounts,
} from './action-queue-dead-letter-counts.helpers';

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
