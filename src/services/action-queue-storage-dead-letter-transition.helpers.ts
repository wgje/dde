import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import { extractTaskConflictEvidenceMarkerSuffix } from './action-queue-task-conflict-evidence.helpers';
import { canonicalizePersistedValue, hasExactActionIdentity } from './action-queue-identity.helpers';
import { getDeadLetterRecoveryMatchDigest } from './queue-backup-deadletter-write.helpers';
import { isSyncOperationId } from '../utils/sync-operation-id';

export function buildDeadLetterRetryAction(
  action: QueuedAction,
  createOperationId: () => QueuedAction['operationId'],
): QueuedAction {
  const retainedConflictEvidence = extractTaskConflictEvidenceMarkerSuffix(action.lastError);
  return {
    ...action,
    operationId: isSyncOperationId(action.operationId)
      ? action.operationId
      : createOperationId(),
    retryCount: 0,
    lastError: retainedConflictEvidence,
    errorType: undefined,
    syncState: 'pending_sync',
  };
}

export function upsertDeadLetterRetryAction(queue: QueuedAction[], action: QueuedAction): QueuedAction[] {
  const collisions = queue.filter(candidate => candidate.id === action.id || candidate.operationId === action.operationId);
  if (collisions.some(candidate => !hasExactActionIdentity(candidate, action)
    || candidate.timestamp !== action.timestamp || candidate.localCommittedAt !== action.localCommittedAt
    || canonicalizePersistedValue(candidate.localHandoff) !== canonicalizePersistedValue(action.localHandoff))) {
    throw new Error('Dead-letter retry collides with a different pending operation');
  }
  return collisions.length > 0 ? queue : [...queue, action];
}

export function buildDeadLetterItem(
  action: QueuedAction,
  reason: string,
  createFailedAt: () => string,
): DeadLetterItem {
  const deadLetterAction: QueuedAction = {
    ...action,
    syncState: 'dead_letter',
  };
  return {
    action: deadLetterAction,
    failedAt: createFailedAt(),
    reason,
  };
}

/** Semantically identical observed evidence, not action id alone, authorizes a view removal. */
export function removeObservedDeadLetters(
  current: DeadLetterItem[], observed: readonly DeadLetterItem[], ownerUserId: string,
): DeadLetterItem[] {
  const digests = new Set(observed.map(item => getDeadLetterRecoveryMatchDigest(ownerUserId, item)));
  return current.filter(item => !digests.has(getDeadLetterRecoveryMatchDigest(ownerUserId, item)));
}

/** Failed optimistic removals remain visible without overwriting concurrent new evidence. */
export function recoverUnconfirmedDeadLetters(
  current: DeadLetterItem[], observed: readonly DeadLetterItem[], ownerUserId: string,
  acknowledged: ReadonlySet<string>,
): DeadLetterItem[] {
  const seen = new Set(current.map(item => getDeadLetterRecoveryMatchDigest(ownerUserId, item)));
  const missing = observed.filter(item => {
    const digest = getDeadLetterRecoveryMatchDigest(ownerUserId, item);
    if (seen.has(digest) || acknowledged.has(digest)) return false;
    seen.add(digest);
    return true;
  });
  return [...missing, ...current];
}
