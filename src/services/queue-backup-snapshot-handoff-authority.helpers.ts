import type { QueuedAction } from './action-queue.types';
import {
  inspectLocalHandoffProtection,
} from './action-queue-held-action.controller';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import type { QueueBackupProtectedHandoffReason } from './queue-backup.service';

export interface GenericSnapshotHandoffRejection {
  status: 'protected-handoff';
  reason: QueueBackupProtectedHandoffReason;
  actionIds: string[];
}

/**
 * A generic snapshot (full-queue replacement) has no authority over handoff recovery evidence.
 * It may refresh mutable sync fields and add/remove unrelated actions, but must not drop,
 * strip, downgrade, promote, duplicate, or rewrite the payload/evidence of an existing handoff.
 * Precise transitions, completed removal, and dead-letter authorization use the strict
 * read-modify-write channel instead, so cleanup still has a reachable, identity-bound path.
 */
export function findGenericSnapshotHandoffRejection(
  currentActions: QueuedAction[],
  nextActions: QueuedAction[],
): GenericSnapshotHandoffRejection | null {
  const currentByIdentity = groupQueueActionsByIdentity(currentActions);
  const nextByIdentity = groupQueueActionsByIdentity(nextActions);
  for (const current of currentActions) {
    const handoff = current.localHandoff;
    if (handoff === undefined) continue;
    const matches = nextByIdentity.get(queueActionIdentityKey(current)) ?? [];
    const reason = genericHandoffEvidenceReason(current);
    const nextHandoff = matches.length === 1 ? matches[0].localHandoff : undefined;
    if (!nextHandoff
      || canonicalizePersistedValue(queueHandoffEvidence(current, handoff))
        !== canonicalizePersistedValue(queueHandoffEvidence(matches[0], nextHandoff))) {
      return { status: 'protected-handoff', reason, actionIds: [current.id] };
    }
  }
  for (const next of nextActions) {
    if (next.localHandoff === undefined) continue;
    const existing = currentByIdentity.get(queueActionIdentityKey(next));
    if (existing && existing.every(action => action.localHandoff === undefined)) {
      return { status: 'protected-handoff', reason: 'malformed', actionIds: [next.id] };
    }
  }
  return null;
}

function queueActionIdentityKey(action: QueuedAction): string {
  return `${action.id}\u0000${action.operationId}`;
}

function groupQueueActionsByIdentity(actions: QueuedAction[]): Map<string, QueuedAction[]> {
  const grouped = new Map<string, QueuedAction[]>();
  for (const action of actions) {
    const key = queueActionIdentityKey(action);
    const list = grouped.get(key);
    if (list) list.push(action); else grouped.set(key, [action]);
  }
  return grouped;
}

function queueHandoffEvidence(action: QueuedAction, handoff: NonNullable<QueuedAction['localHandoff']>): unknown {
  return {
    type: action.type,
    entityType: action.entityType,
    entityId: action.entityId,
    operationId: action.operationId,
    payload: action.payload,
    localHandoff: handoff,
  };
}

function genericHandoffEvidenceReason(action: QueuedAction): QueueBackupProtectedHandoffReason {
  const protection = inspectLocalHandoffProtection(action);
  return protection.status === 'protected-handoff' ? protection.reason
    : protection.status === 'complete' ? 'complete' : 'malformed';
}
