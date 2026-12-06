import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { BackupData, BackupPendingOfflineSnapshotWrite } from '../../supabase/functions/_shared/backup-utils';
import { OfflineSnapshotWriteOrderController } from './offline-snapshot-write-order.controller';
import { decodePendingOfflineSnapshotWrites } from './offline-snapshot-pending-restore.helpers';
function record(owner: string): BackupPendingOfflineSnapshotWrite {
  const savedAt = '2026-12-06T00:00:00Z';
  return { id: randomUUID(), ownerUserId: owner, savedAt, payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [{ id: randomUUID(), name: 'inspect original' }] }), state: 'failed', reason: 'write-failed' };
}
function backup(records: unknown): BackupData { return { localState: { offlineSnapshot: { pendingWrites: records } } } as BackupData; }
describe('pending offline snapshot inspect-only restore', () => {
  it('round-trips exact bytes and IDs without executing a persistence or replay callback', () => {
    const owner = randomUUID(); const original = record(owner); const sibling = record(owner); const order = new OfflineSnapshotWriteOrderController();
    expect(sibling.id).not.toBe(original.id); expect(sibling.payload).not.toBe(original.payload);
    const decoded = decodePendingOfflineSnapshotWrites(backup([original]), owner); order.restoreOwner(owner, decoded);
    expect(order.exportOwner(owner)).toEqual([original]);
    order.restoreOwner(owner, decoded); expect(order.exportOwner(owner)).toEqual([original]);
    decoded[0].payload = 'caller mutation'; expect(order.exportOwner(owner)).toEqual([original]);
    expect(order.exportOwner(randomUUID())).toEqual([]);
  });
  it('rejects owner mismatch and payload rebinding before any record is imported', () => {
    const owner = randomUUID(); const foreignOwner = randomUUID(); const original = record(owner); const foreign = record(foreignOwner); const order = new OfflineSnapshotWriteOrderController();
    expect(() => order.restoreOwner(owner, [original, foreign])).toThrow(); expect(order.exportOwner(owner)).toEqual([]);
    expect(() => decodePendingOfflineSnapshotWrites(backup([{ ...original, payload: original.payload.replace(owner, foreignOwner) }]), owner)).toThrow();
  });
  it('rejects same-ID changed bytes instead of picking a winner or reassigning its ID', () => {
    const owner = randomUUID(); const original = record(owner); const order = new OfflineSnapshotWriteOrderController(); order.restoreOwner(owner, [original]);
    const changed = { ...original, payload: original.payload.replace('inspect original', 'changed payload') };
    expect(() => order.restoreOwner(owner, [changed])).toThrow('Ambiguous'); expect(order.exportOwner(owner)).toEqual([original]);
  });
  it('keeps legacy backups compatible and refuses malformed non-array evidence', () => {
    expect(decodePendingOfflineSnapshotWrites({} as BackupData)).toEqual([]);
    expect(() => decodePendingOfflineSnapshotWrites(backup({ payload: 'invalid' }))).toThrow();
  });
  it.each([
    { state: { toString: () => 'pending' } },
    { state: null }, { reason: undefined }, { reason: 'auto-replay' }, { savedAt: 'invalid' }, { id: 'temporary-id' },
  ])('rejects malformed candidate metadata without coercion: %j', patch => {
    const owner = randomUUID();
    expect(() => decodePendingOfflineSnapshotWrites(backup([{ ...record(owner), ...patch }]), owner)).toThrow();
  });
  it('restoring older bookkeeping for the same immutable bytes preserves the current inspection state', () => {
    const owner = randomUUID(); const savedAt = '2026-12-06T00:00:00Z'; const id = randomUUID(); const projectId = randomUUID();
    const payload = JSON.stringify({ ownerUserId: owner, savedAt, projects: [{ id: projectId, name: 'inspect original' }] });
    const original = { id, ownerUserId: owner, savedAt, payload, state: 'failed', reason: 'write-failed' } as const;
    const order = new OfflineSnapshotWriteOrderController();
    order.restoreOwner(owner, [original]);
    order.restoreOwner(owner, [{ ...original, state: 'writing', reason: null }]);
    expect(order.exportOwner(owner)).toEqual([original]);
  });
});
