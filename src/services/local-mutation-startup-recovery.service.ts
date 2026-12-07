import { createQueueBackupLocalMutationSnapshotMarker } from './queue-backup-local-mutation-journal';
import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { QueueBackupService } from './queue-backup.service';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';

export type LocalMutationStartupRecoveryResult =
  | { status: 'CLEAR'; recovered: boolean }
  | { status: 'HOLD'; reason: string };

function currentMutationMarker(payload: string) {
  const parsed: unknown = JSON.parse(payload);
  if (!parsed || typeof parsed !== 'object' || !('localMutationIntent' in parsed)) return null;
  const raw: unknown = (parsed as Record<string, unknown>)['localMutationIntent'];
  if (!raw || typeof raw !== 'object' || (raw as Record<string, unknown>)['schemaVersion'] !== 1) throw new Error('Malformed local mutation marker');
  const marker = raw as { intentIdentity: string; payloadBinding: string };
  return createQueueBackupLocalMutationSnapshotMarker(marker.intentIdentity, marker.payloadBinding);
}

/** Recover only the current snapshot's exact prepared intent, never a history scan/re-enqueue. */
@Injectable({ providedIn: 'root' })
export class LocalMutationStartupRecoveryService {
  private readonly auth = inject(AuthService);
  private readonly queue = inject(QueueBackupService);
  private readonly log = inject(LoggerService).category('LocalMutationRecovery');

  async recover(input: { ownerUserId: string; isCurrent(): boolean }): Promise<LocalMutationStartupRecoveryResult> {
    if (!input.isCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
    // A prepared mutation cannot have been written on a platform without IndexedDB.
    if (typeof indexedDB === 'undefined') return { status: 'CLEAR', recovered: false };
    const authority = new SnapshotDurableAuthority({ indexedDB, ownerUserId: input.ownerUserId });
    try {
      const current = await authority.readCommittedCurrent(input.ownerUserId);
      if (!input.isCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
      if (!current) return { status: 'CLEAR', recovered: false };
      const value = currentMutationMarker(current.payload);
      if (!value) return { status: 'CLEAR', recovered: false };
      const authFence = this.auth.captureAuthIdentityFence();
      const guard = { isCurrent: () => input.isCurrent() && this.auth.currentUserId() === input.ownerUserId
        && this.auth.captureAuthIdentityFence() === authFence };
      if (!guard.isCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_AUTH_UNCONFIRMED' };
      const inspected = await this.queue.inspectLocalMutationJournalEntry(input.ownerUserId, value['intentIdentity']);
      if (!guard.isCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
      if (inspected.status !== 'present') return { status: 'HOLD', reason: `LOCAL_MUTATION_ENTRY_${inspected.status}` };
      const entry = inspected.entry;
      if (entry.intent.expectedSnapshot.candidateId !== current.candidateId
        || entry.intent.expectedSnapshot.payloadBinding !== value['payloadBinding']) {
        return { status: 'HOLD', reason: 'LOCAL_MUTATION_EXACT_BINDING_MISMATCH' };
      }
      if (entry.phase === 'activated') return { status: 'CLEAR', recovered: false };
      if (entry.phase !== 'prepared') return { status: 'HOLD', reason: 'LOCAL_MUTATION_ENTRY_RETIRED' };
      const binding = { ownerUserId: input.ownerUserId, candidateId: current.candidateId, ordinal: current.ordinal,
        intentIdentity: value['intentIdentity'], payloadBinding: value['payloadBinding'] };
      const token = await authority.issueLocalMutationProof(binding);
      if (!guard.isCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
      const result = await this.queue.activateLocalMutationJournal(input.ownerUserId, binding, binding, token, guard);
      if (!guard.isCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
      return result.status === 'activated' || result.status === 'already-activated'
        ? { status: 'CLEAR', recovered: true }
        : { status: 'HOLD', reason: `LOCAL_MUTATION_SEAL_${result.status}` };
    } catch (error) {
      this.log.warn('Local mutation startup recovery held; original bytes retained', { error });
      return { status: 'HOLD', reason: 'LOCAL_MUTATION_EVIDENCE_UNREADABLE' };
    } finally { authority.close(); }
  }
}
