import { normalizePendingOfflineSnapshotWrites } from './offline-snapshot-pending-record.helpers';
import type { BackupPendingOfflineSnapshotWrite } from '../../supabase/functions/_shared/backup-utils';
import { OfflineSnapshotWriteDeferredError } from './offline-snapshot-write-deferred.error';

/** Serialize each owner's full replacements; only a successful newer write may retire older evidence. */
export class OfflineSnapshotWriteOrderController {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly committed = new Map<string, number>();
  private nextRequestId = 0;
  private readonly recovery = new Map<number, BackupPendingOfflineSnapshotWrite>();

  allocateRequestId(): number { return ++this.nextRequestId; }

  capture(ownerUserId: string, payload: string, savedAt: string): number {
    const [record] = normalizePendingOfflineSnapshotWrites([{ id: crypto.randomUUID(), ownerUserId, payload, savedAt, state: 'pending', reason: null }], ownerUserId);
    const requestId = this.allocateRequestId();
    this.recovery.set(requestId, record);
    return requestId;
  }

  exportOwner(ownerUserId: string): BackupPendingOfflineSnapshotWrite[] {
    return Array.from(this.recovery.values()).filter(record => record.ownerUserId === ownerUserId).map(record => ({ ...record }));
  }

  restoreOwner(owner: string, records: readonly BackupPendingOfflineSnapshotWrite[]): void {
    const incoming = normalizePendingOfflineSnapshotWrites(records, owner);
    const current = this.exportOwner(owner);
    // Validate the entire union before adding any record; collisions retain the original and reject the batch.
    const combined = normalizePendingOfflineSnapshotWrites([...current, ...incoming], owner);
    const known = new Set(current.map(record => record.id));
    for (const record of combined) if (!known.has(record.id)) this.recovery.set(this.allocateRequestId(), { ...record });
  }

  markFailure(requestId: number, reason: BackupPendingOfflineSnapshotWrite['reason']): void {
    const current = this.recovery.get(requestId);
    if (current) this.recovery.set(requestId, { ...current, state: reason === 'superseded' ? 'superseded' : 'failed', reason });
  }


  async run(owner: string, requestId: number, write: () => Promise<void>): Promise<void> {
    const previous = this.tails.get(owner) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      if ((this.committed.get(owner) ?? -1) > requestId) {
        this.markFailure(requestId, 'superseded');
        throw new OfflineSnapshotWriteDeferredError('superseded');
      }
      const record = this.recovery.get(requestId);
      if (record) this.recovery.set(requestId, { ...record, state: 'writing', reason: null });
      try { await write(); }
      catch (error) { this.markFailure(requestId, 'write-failed'); throw error; }
      this.committed.set(owner, requestId);
      this.recovery.delete(requestId);
    });
    this.tails.set(owner, current);
    try { await current; }
    finally { if (this.tails.get(owner) === current) this.tails.delete(owner); }
  }
}

/** Shared by independent Angular injectors in this JavaScript realm; not a cross-tab lock. */
export const offlineSnapshotWriteOrder = new OfflineSnapshotWriteOrderController();
