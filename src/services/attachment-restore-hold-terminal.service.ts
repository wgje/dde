import { AUTH_CONFIG } from '../config';
import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import { AttachmentRestoreHoldRegistryService } from './attachment-restore-hold-registry.service';
import type { LocalBackupUiRestoreMarker } from './local-backup-ui-restore-types';
import type { LocalBackupUiRestoreFinalOutcome } from './local-backup-ui-restore-stage-protocol';

/** Persist protection evidence while the restore journal still fences writers. */
@Injectable({ providedIn: 'root' })
export class AttachmentRestoreHoldTerminalService {
  private readonly auth = inject(AuthService);
  private readonly registry = inject(AttachmentRestoreHoldRegistryService);

  async record(marker: LocalBackupUiRestoreMarker, outcome: LocalBackupUiRestoreFinalOutcome): Promise<void> {
    const fence = this.auth.captureAuthIdentityFence();
    this.assertIdentity(marker.ownerUserId, fence);
    // A takeover changes the journal runId. The action-queue identity and source
    // remain stable and must both match; never guess by time or current runId.
    const snapshot = await this.registry.exportSnapshot(marker.ownerUserId);
    this.assertIdentity(marker.ownerUserId, fence);
    const candidates = snapshot.records.filter(record => record.origin === 'live'
      && record.actionQueueRestoreRunId === marker.actionQueueRestoreIdentity.restoreRunId);
    if (!candidates.length) {
      if (snapshot.malformed.some(entry => !hasDifferentQueueIdentity(entry.raw,
        marker.actionQueueRestoreIdentity.restoreRunId))) {
        throw new Error('attachment hold terminal evidence is malformed');
      }
      return; // Existing restores may predate the registry.
    }
    if (candidates.length !== 1) throw new Error('attachment hold terminal identity is ambiguous');
    const record = candidates[0];
    if (snapshot.malformed.some(entry => entry.key === record.key || (entry.raw !== null
      && typeof entry.raw === 'object' && 'actionQueueRestoreRunId' in entry.raw
      && entry.raw.actionQueueRestoreRunId === marker.actionQueueRestoreIdentity.restoreRunId))) {
      throw new Error('attachment hold terminal evidence is malformed');
    }
    if (record.sourceChecksum !== marker.source.checksum || record.sourceKind !== marker.source.kind) {
      throw new Error('attachment hold terminal source does not match');
    }
    if (this.alreadyConfirmed(record, outcome)) return;
    const updated = await this.registry.recordRestoreOutcome({ ownerUserId: marker.ownerUserId,
      runId: record.runId, authFence: fence, outcome: outcome === 'completed' ? 'restored-local' : 'rolled-back' });
    this.assertIdentity(marker.ownerUserId, fence);
    const confirmed = outcome === 'completed'
      ? updated.history.some(entry => entry.code === 'restore-completed')
      : updated.abandonEvidence === 'rollback-complete';
    if (!confirmed) throw new Error('attachment hold terminal outcome was not confirmed');
  }

  private alreadyConfirmed(
    record: import('./attachment-restore-hold-registry.types').AttachmentRestoreHoldRegistryRecord,
    outcome: LocalBackupUiRestoreFinalOutcome,
  ): boolean {
    if ((outcome === 'completed' && record.phase === 'abandoned')
      || (outcome === 'rolled-back' && ['released', 'settled'].includes(record.phase))) {
      throw new Error('attachment hold terminal receipt contradicts the transaction outcome');
    }
    return ['released', 'abandoned', 'settled', 'not-required'].includes(record.phase)
      || (outcome === 'completed' && record.history.some(entry => entry.code === 'restore-completed'))
      || (outcome === 'rolled-back' && record.abandonEvidence === 'rollback-complete'
        && !record.history.some(entry => entry.code === 'restore-completed'));
  }

  private assertIdentity(ownerUserId: string, fence: string): void {
    if ((this.auth.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID) !== ownerUserId || this.auth.captureAuthIdentityFence() !== fence) {
      throw new Error('attachment hold terminal identity changed');
    }
  }
}

/** Unknown/corrupt identities remain blocking; only a different explicit ID is unrelated. */
function hasDifferentQueueIdentity(raw: unknown, currentQueueRunId: string): boolean {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    && 'actionQueueRestoreRunId' in raw && typeof raw.actionQueueRestoreRunId === 'string'
    && raw.actionQueueRestoreRunId.trim().length > 0
    && raw.actionQueueRestoreRunId !== currentQueueRunId;
}
