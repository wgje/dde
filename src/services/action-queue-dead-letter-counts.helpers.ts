import type { DeadLetterItem } from './action-queue.types';
import { TASK_REPLAY_IDENTITY_CONFLICT_CODE } from './action-queue-task-conflict-evidence.helpers';
import {
  FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER,
  FOCUS_REPLAY_IDENTITY_CONFLICT_MESSAGE,
  FOCUS_REPLAY_IDENTITY_CONFLICT_RPC_REASON,
  readFocusReplayIdentityConflictEvidence,
  type FocusReplayIdentityConflictEvidenceReadResult,
} from './focus-replay-identity-conflict.helpers';

export const PRESERVED_REMOTE_FOCUS_CONFLICT_MARKER = '远端专注会话已更新，本地变更已保留等待处理';
export const FOCUS_BASE_RECOVERY_REQUIRED_MESSAGE = '专注会话版本待核对，本地变更已保留';
export const FOCUS_CONFLICT_SUPERSEDED_ATTEMPT_MARKER = '__NANOFLOW_FOCUS_RECOVERY_SUPERSEDED_V1__:';

export function isSupersededFocusRecoveryAttempt(item: DeadLetterItem): boolean {
  return item?.action?.entityType === 'focus-session'
    && typeof item.reason === 'string' && item.reason.includes(FOCUS_CONFLICT_SUPERSEDED_ATTEMPT_MARKER);
}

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
      || item.action.lastError?.includes(PRESERVED_REMOTE_FOCUS_CONFLICT_MARKER) === true
      || item.action.lastError?.includes(FOCUS_BASE_RECOVERY_REQUIRED_MESSAGE) === true);
}

/** Focus operation-id/payload drift must never re-enter the ordinary retry/clear path. */
export function isFocusReplayIdentityConflictDeadLetter(item: DeadLetterItem): boolean {
  if (!item?.action || item.action.entityType !== 'focus-session'
    || (item.action.type !== 'create' && item.action.type !== 'update')) return false;
  const texts = [item.reason, item.action.lastError];
  return texts.some(text => typeof text === 'string' && (
    text.includes(FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER)
    || text.includes(FOCUS_REPLAY_IDENTITY_CONFLICT_MESSAGE)
    || text.includes(FOCUS_REPLAY_IDENTITY_CONFLICT_RPC_REASON)
  ));
}

/** Recover the bounded digests embedded in a durable Focus mismatch dead letter. */
export function readFocusReplayIdentityConflictDeadLetterEvidence(
  item: DeadLetterItem,
): FocusReplayIdentityConflictEvidenceReadResult {
  if (!isFocusReplayIdentityConflictDeadLetter(item)) return { status: 'none' };
  for (const text of [item.action.lastError, item.reason]) {
    const read = readFocusReplayIdentityConflictEvidence(text);
    if (read.status !== 'none') return read;
  }
  return { status: 'none' };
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

export function requiresExplicitConflictRecovery(item: DeadLetterItem): boolean {
  return isPreservedRemoteFocusConflict(item)
    || isFocusReplayIdentityConflictDeadLetter(item)
    || isSupersededFocusRecoveryAttempt(item)
    || isTaskReplayIdentityConflictDeadLetter(item);
}

/** Derive every dead-letter count from the authoritative item list so scopes cannot drift. */
export function projectActionQueueDeadLetterCounts(
  items: readonly DeadLetterItem[],
): ActionQueueDeadLetterCounts {
  let preservedRemoteFocusConflicts = 0;
  let otherProtected = 0;
  for (const item of items) {
    if (isPreservedRemoteFocusConflict(item)) {
      preservedRemoteFocusConflicts += 1;
    } else if (requiresExplicitConflictRecovery(item)) {
      otherProtected += 1;
    }
  }
  return {
    total: items.length,
    preservedRemoteFocusConflicts,
    actionableFailures: items.length - preservedRemoteFocusConflicts - otherProtected,
  };
}
