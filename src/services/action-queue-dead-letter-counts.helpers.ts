import type { DeadLetterItem } from './action-queue.types';

export const PRESERVED_REMOTE_FOCUS_CONFLICT_MARKER = '远端专注会话已更新，本地变更已保留等待处理';

export interface ActionQueueDeadLetterCounts {
  /** All visible dead-letter evidence for the current owner. */
  total: number;
  /** Preserved local Focus snapshots that must not be retried or dismissed as ordinary failures. */
  preservedRemoteFocusConflicts: number;
  /** Dead letters that remain retryable/dismissible operations. */
  actionableFailures: number;
}

/** Single classifier shared by persistence, UI counts, and action guards. */
export function isPreservedRemoteFocusConflict(item: DeadLetterItem): boolean {
  if (!item?.action) return false;
  return item.action.entityType === 'focus-session'
    && (item.reason === 'remote-newer'
      || item.action.lastError?.includes(PRESERVED_REMOTE_FOCUS_CONFLICT_MARKER) === true);
}

/** Derive every dead-letter count from the authoritative item list so scopes cannot drift. */
export function projectActionQueueDeadLetterCounts(
  items: readonly DeadLetterItem[],
): ActionQueueDeadLetterCounts {
  let preservedRemoteFocusConflicts = 0;
  for (const item of items) {
    if (isPreservedRemoteFocusConflict(item)) preservedRemoteFocusConflicts += 1;
  }
  return {
    total: items.length,
    preservedRemoteFocusConflicts,
    actionableFailures: items.length - preservedRemoteFocusConflicts,
  };
}
