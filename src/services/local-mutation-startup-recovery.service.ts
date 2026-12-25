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
    // Capture the auth incarnation before the first asynchronous read. An A-B-A
    // session transition must not become the baseline for this recovery attempt.
    const authFence = this.auth.captureAuthIdentityFence();
    const guardCurrent = () => input.isCurrent() && this.auth.currentUserId() === input.ownerUserId
      && this.auth.captureAuthIdentityFence() === authFence;
    if (!guardCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_AUTH_UNCONFIRMED' };
    const authority = new SnapshotDurableAuthority({ indexedDB, ownerUserId: input.ownerUserId });
    try {
      const current = await authority.readCommittedCurrent(input.ownerUserId);
      if (!guardCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
      // A missing current pointer alone cannot rule out a committed prepared intent.
      if (!current) return await this.reconcileHistoricalCommittedPreparedIntent(input, false, guardCurrent);
      const value = currentMutationMarker(current.payload);
      if (!value) return await this.reconcileHistoricalCommittedPreparedIntent(input, false, guardCurrent);
      const guard = { isCurrent: guardCurrent };
      if (!guardCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_AUTH_UNCONFIRMED' };
      const inspected = await this.queue.inspectLocalMutationJournalEntry(input.ownerUserId, value['intentIdentity']);
      if (!guard.isCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
      if (inspected.status !== 'present') return { status: 'HOLD', reason: `LOCAL_MUTATION_ENTRY_${inspected.status}` };
      const entry = inspected.entry;
      if (entry.intent.expectedSnapshot.candidateId !== current.candidateId
        || entry.intent.expectedSnapshot.payloadBinding !== value['payloadBinding']) {
        return { status: 'HOLD', reason: 'LOCAL_MUTATION_EXACT_BINDING_MISMATCH' };
      }
      let recovered = false;
      if (entry.phase === 'prepared') {
        const binding = { ownerUserId: input.ownerUserId, candidateId: current.candidateId, ordinal: current.ordinal,
          intentIdentity: value['intentIdentity'], payloadBinding: value['payloadBinding'] };
        const token = await authority.issueLocalMutationProof(binding);
        if (!guard.isCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
        const result = await this.queue.activateLocalMutationJournal(input.ownerUserId, binding, binding, token, guard);
        if (!guard.isCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
        if (result.status !== 'activated' && result.status !== 'already-activated') {
          return { status: 'HOLD', reason: `LOCAL_MUTATION_SEAL_${result.status}` };
        }
        recovered = true;
      } else if (entry.phase !== 'activated') {
        return { status: 'HOLD', reason: 'LOCAL_MUTATION_ENTRY_RETIRED' };
      }
      // An activated current marker can coexist with older committed-but-prepared
      // history. Reconcile that history after the current entry is already sealed.
      return await this.reconcileHistoricalCommittedPreparedIntent(input, recovered, guardCurrent);
    } catch (error) {
      this.log.warn('Local mutation startup recovery held; original bytes retained', { error });
      return { status: 'HOLD', reason: 'LOCAL_MUTATION_EVIDENCE_UNREADABLE' };
    } finally { authority.close(); }
  }

  private async reconcileHistoricalCommittedPreparedIntent(
    input: { ownerUserId: string; isCurrent(): boolean },
    recovered: boolean,
    guardCurrent: () => boolean,
  ): Promise<LocalMutationStartupRecoveryResult> {
    const inspection = await this.queue.inspectLocalMutationJournalForReload(input.ownerUserId);
    if (!guardCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
    if (inspection.status === 'unreadable') {
      return { status: 'HOLD', reason: 'LOCAL_MUTATION_EVIDENCE_UNREADABLE' };
    }
    if (inspection.status === 'clear') {
      if (inspection.reason !== 'HISTORICAL_COMMITTED_INTENT_COVERED') {
        return { status: 'CLEAR', recovered };
      }
      const settled = await this.queue.settleCoveredHistoricalLocalMutationJournalEntries(
        input.ownerUserId, { isCurrent: guardCurrent },
      );
      if (!guardCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
      if (settled.status !== 'settled') {
        return { status: 'HOLD', reason: settled.status === 'storage-failed'
          ? 'LOCAL_MUTATION_HISTORICAL_SETTLEMENT_STORAGE_FAILED'
          : 'LOCAL_MUTATION_HISTORICAL_SETTLEMENT_CONFLICT' };
      }
      const afterSettlement = await this.queue.inspectLocalMutationJournalForReload(input.ownerUserId);
      if (!guardCurrent()) return { status: 'HOLD', reason: 'LOCAL_MUTATION_OWNER_RETIRED' };
      return afterSettlement.status === 'clear' && afterSettlement.reason === 'NO_PREPARED_INTENT'
        ? { status: 'CLEAR', recovered }
        : { status: 'HOLD', reason: 'LOCAL_MUTATION_HISTORICAL_SETTLEMENT_UNCONFIRMED' };
    }
    if (inspection.reason === 'HISTORICAL_COMMITTED_INTENT_RETAINED') {
      return { status: 'HOLD', reason: 'LOCAL_MUTATION_HISTORICAL_COMMITTED_RETAINED' };
    }
    if (inspection.reason === 'CURRENT_UNSEALED_INTENT') {
      return { status: 'HOLD', reason: 'LOCAL_MUTATION_CURRENT_CHANGED' };
    }
    if (inspection.reason === 'PREPARED_INTENT_NOT_CURRENT_COMMITTED') {
      // Reserved-only history remains non-runnable and is retained; current marker recovery
      // still reports the same CLEAR result as before rather than claiming a seal.
      return { status: 'CLEAR', recovered };
    }
    return { status: 'HOLD', reason: 'LOCAL_MUTATION_EVIDENCE_RETAINED' };
  }
}
