import { describe, expect, it } from 'vitest';
import type { DeadLetterItem } from './action-queue.types';
import { getDeadLetterRecoveryDigest, planDeadLetterRecoveryRemoval, planDeadLetterSnapshot } from './queue-backup-deadletter-write.helpers';
function item(): DeadLetterItem {
  const taskId = crypto.randomUUID();
  return { action: { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task', entityId: taskId,
    payload: { task: { id: taskId, title: 'Original', content: 'Keep this payload', stage: 1, parentId: null, order: 0, rank: 1, status: 'active', x: 0, y: 0, displayId: '1', createdDate: '2026-12-05T00:00:00Z' }, projectId: crypto.randomUUID() },
    timestamp: 1, retryCount: 0, syncState: 'dead_letter' }, failedAt: '2026-12-05T00:00:00Z', reason: 'original failure' };
}

describe('dead-letter removal evidence capacity boundary', () => {
  it('does not resurrect the earliest dismissed recovery after 2001 later removals', () => {
    const owner = crypto.randomUUID();
    const recordId = 'dead-letter-record';
    const removalRecordId = 'dead-letter-removals';
    const original = item();
    const oldDigests = [getDeadLetterRecoveryDigest(owner, original),
      ...Array.from({ length: 1999 }, () => getDeadLetterRecoveryDigest(owner, item()))];
    const latest = item();
    const record = { id: recordId, ownerUserId: owner, deadLetters: [latest] };
    const removals = { id: removalRecordId, ownerUserId: owner, savedAt: '2026-12-06', removed: oldDigests };
    const plan = planDeadLetterRecoveryRemoval(record, removals, recordId, removalRecordId, owner, [latest]);
    expect(plan).not.toBeNull();
    const staleSave = planDeadLetterSnapshot(
      { ...record, deadLetters: plan!.remaining }, { ...removals, removed: plan!.removed },
      recordId, removalRecordId, owner, [original]);
    expect(staleSave).toEqual([]);
  });
});
