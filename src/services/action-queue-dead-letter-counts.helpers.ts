import type { DeadLetterItem } from './action-queue.types';
import { TASK_REPLAY_IDENTITY_CONFLICT_CODE } from './action-queue-task-conflict-evidence.helpers';

export const PRESERVED_REMOTE_FOCUS_CONFLICT_MARKER = '远端专注会话已更新，本地变更已保留等待处理';

export interface ActionQueueDeadLetterCounts {
  /** All visible dead-letter evidence for the current owner. */
  total: number;
  /** Preserved local Focus snapshots that must not be retried or dismissed as ordinary failures. */
  preservedRemoteFocusConflicts: number;
  /** Dead letters that remain retryable/dismissible after explicit conflict recovery exclusions. */
  actionableFailures: number;
}

/** Single classifier shared by persistence, UI counts, and action guards. */
export function isPreservedRemoteFocusConflict(item: DeadLetterItem): boolean {
  if (!item?.action) return false;
  return item.action.entityType === 'focus-session'
    && (item.reason === 'remote-newer'
      || item.action.lastError?.includes(PRESERVED_REMOTE_FOCUS_CONFLICT_MARKER) === true);
}

/** Task replay identity conflicts require explicit inspection and recovery, never retry/dismiss. */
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

/** Derive every dead-letter count from the authoritative item list so scopes cannot drift. */
export function projectActionQueueDeadLetterCounts(
  items: readonly DeadLetterItem[],
): ActionQueueDeadLetterCounts {
  let preservedRemoteFocusConflicts = 0;
  let taskReplayIdentityConflicts = 0;
  for (const item of items) {
    if (isPreservedRemoteFocusConflict(item)) {
      preservedRemoteFocusConflicts += 1;
    } else if (isTaskReplayIdentityConflictDeadLetter(item)) {
      taskReplayIdentityConflicts += 1;
    }
  }
  return {
    total: items.length,
    preservedRemoteFocusConflicts,
    actionableFailures: items.length - preservedRemoteFocusConflicts - taskReplayIdentityConflicts,
  };
}
