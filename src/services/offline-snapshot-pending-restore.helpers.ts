import type { BackupData, BackupPendingOfflineSnapshotWrite } from '../../supabase/functions/_shared/backup-utils';
import { normalizePendingOfflineSnapshotWrites } from './offline-snapshot-pending-record.helpers';
import { offlineSnapshotWriteOrder } from './offline-snapshot-write-order.controller';

export function decodePendingOfflineSnapshotWrites(backup: BackupData, owner?: string): BackupPendingOfflineSnapshotWrite[] {
  return normalizePendingOfflineSnapshotWrites(backup.localState?.offlineSnapshot?.pendingWrites, owner);
}

/** Restore only to the inspection registry; no automatic snapshot write, entity publication, or cloud replay. */
export function restorePendingOfflineSnapshotWrites(backup: BackupData, owner: string): void {
  offlineSnapshotWriteOrder.restoreOwner(owner, decodePendingOfflineSnapshotWrites(backup, owner));
}
