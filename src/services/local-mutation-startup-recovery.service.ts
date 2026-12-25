import {
  createQueueBackupLocalMutationSnapshotMarker,
  validateQueueBackupLocalMutationJournalEntry,
} from './queue-backup-local-mutation-journal';
import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { QueueBackupService } from './queue-backup.service';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import type { Project } from '../models';
import type { QueuedAction } from './action-queue.types';
import { commitLocalMutation, type LocalMutationCommitRuntime } from './local-mutation-commit';
import { buildHistoricalTaskPositionRecovery, historicalTaskPositionRecoveryBaseline, planHistoricalTaskPositionPatch } from './queue-backup-local-mutation-recovery.helpers';
import { localBackupUiRestoreWriterQuiescence } from './local-backup-ui-restore-writer-quiescence.service';
import { getLocalBackupUiRestoreQuiescenceSentinelStorageKey } from './local-backup-ui-restore-writer-quiescence-tracker';

export type LocalMutationStartupRecoveryResult =
  | { status: 'CLEAR'; recovered: boolean }
  | { status: 'HOLD'; reason: string };

export type HistoricalPositionRecoveryResult =
  | { status: 'committed'; queueReady: boolean }
  | { status: 'held'; reason: string };

export interface HistoricalPositionRecoveryChoice {
  intentIdentity: string;
  taskTitle: string;
  projectName: string;
}

interface HistoricalPositionRecoveryInput {
  ownerUserId: string;
  intentIdentity: string;
  /** Caller scope, such as the current settings dialog and owner session. */
  isCurrent(): boolean;
  /** Prove absence of relevant RetryQueue work under the same writer barrier. */
  verifyRetryScopeClear(projectId: string, taskId: string, isWriterCurrent: () => boolean): Promise<boolean>;
  snapshots: Pick<LocalMutationCommitRuntime, 'reserve' | 'commit'>;
}

function touchesRecoveryScope(action: QueuedAction, projectId: string, taskId: string): boolean {
  return (action.entityType === 'project' && action.entityId === projectId)
    || (action.entityType === 'task' && action.entityId === taskId);
}

function ownsRecoveryWriter(ownerUserId: string, runId: string): boolean {
  try {
    const raw = localStorage.getItem(getLocalBackupUiRestoreQuiescenceSentinelStorageKey(ownerUserId));
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const marker = value as Record<string, unknown>;
    return marker['ownerUserId'] === ownerUserId && marker['runId'] === runId && marker['state'] === 'quiesced'
      && typeof marker['leaseExpiresAt'] === 'string' && Date.parse(marker['leaseExpiresAt']) > Date.now();
  } catch {
    return false;
  }
}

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

  async listHistoricalPositionRecoveryChoices(ownerUserId: string): Promise<HistoricalPositionRecoveryChoice[]> {
    if (!ownerUserId || this.auth.currentUserId() !== ownerUserId || typeof indexedDB === 'undefined') return [];
    const authFence = this.auth.captureAuthIdentityFence();
    const authority = new SnapshotDurableAuthority({ indexedDB, ownerUserId });
    try {
      const [current, inspection, journal] = await Promise.all([
        authority.readCommittedCurrent(ownerUserId),
        this.queue.inspectLocalMutationJournalForReload(ownerUserId),
        this.queue.readCompleteLocalMutationJournal(ownerUserId),
      ]);
      if (!current || !journal || inspection.status !== 'pending'
        || this.auth.currentUserId() !== ownerUserId || this.auth.captureAuthIdentityFence() !== authFence) return [];
      const envelope = JSON.parse(current.payload) as { projects?: Project[] };
      if (!Array.isArray(envelope.projects)) return [];
      const eligible = inspection.entries.filter(entry => entry.disposition === 'historical-committed-retained'
        && entry.currentCandidateId === current.candidateId && entry.currentOrdinal === current.ordinal);
      const byIdentity = new Map(journal.entries.map(entry => [entry.intentIdentity, entry]));
      const existingRecovery = new Set(journal.entries.map(entry => entry.intent.baseline));
      const choices: HistoricalPositionRecoveryChoice[] = [];
      for (const entry of eligible) {
        const original = byIdentity.get(entry.intentIdentity);
        if (!original || existingRecovery.has(historicalTaskPositionRecoveryBaseline(original.intentIdentity))
          || original.intent.actions[0]?.retryQueueSupersessions?.length) continue;
        const project = envelope.projects.find(item => item?.id === original.intent.projectIds[0]);
        const plan = project && planHistoricalTaskPositionPatch(original, project, ownerUserId);
        if (project && plan) choices.push({
          intentIdentity: original.intentIdentity, taskTitle: plan.currentTask.title, projectName: project.name,
        });
      }
      return choices;
    } catch {
      return [];
    } finally {
      authority.close();
    }
  }

  /** Explicit recovery of a selected drag. Startup itself never creates replacement actions. */
  async recoverHistoricalTaskPosition(input: HistoricalPositionRecoveryInput): Promise<HistoricalPositionRecoveryResult> {
    const ownerUserId = input.ownerUserId;
    const authFence = this.auth.captureAuthIdentityFence();
    const ownerCurrent = () => input.isCurrent() && this.auth.currentUserId() === ownerUserId
      && this.auth.captureAuthIdentityFence() === authFence;
    if (!ownerCurrent() || typeof indexedDB === 'undefined') return { status: 'held', reason: 'owner-unconfirmed' };
    try {
      const writer = await localBackupUiRestoreWriterQuiescence.prepare(ownerUserId, { waitTimeoutMs: 5000 });
      const runId = writer.marker().runId;
      const isCurrent = () => ownerCurrent() && ownsRecoveryWriter(ownerUserId, runId);
      try {
        if (!isCurrent() || !await writer.verifyOwnership()) return { status: 'held', reason: 'writer-unconfirmed' };
        return await writer.runMutationAsync('action-queue', () => this.recoverHistoricalPositionUnderWriter({
          ...input, isCurrent,
          snapshots: {
            reserve: (...args) => writer.runMutationAsync('offline-snapshot', () => input.snapshots.reserve(...args)),
            commit: (...args) => writer.runMutationAsync('offline-snapshot', () => input.snapshots.commit(...args)),
          },
        }));
      } finally {
        await writer.drainWriters();
        await writer.prepareFinalization('completed');
        await writer.releaseFinalized();
      }
    } catch (error) {
      this.log.warn('Historical position recovery writer held; original bytes retained', { error });
      return { status: 'held', reason: 'writer-unconfirmed' };
    }
  }

  private async recoverHistoricalPositionUnderWriter(input: HistoricalPositionRecoveryInput): Promise<HistoricalPositionRecoveryResult> {
    const held = (reason: string): HistoricalPositionRecoveryResult => ({ status: 'held', reason });
    const { ownerUserId, intentIdentity } = input;
    const authFence = this.auth.captureAuthIdentityFence();
    const isCurrent = () => input.isCurrent() && this.auth.currentUserId() === ownerUserId
      && this.auth.captureAuthIdentityFence() === authFence;
    if (!isCurrent() || typeof indexedDB === 'undefined') return held('owner-unconfirmed');
    const authority = new SnapshotDurableAuthority({ indexedDB, ownerUserId });
    try {
      const history = await this.queue.readCompleteLocalMutationJournal(ownerUserId);
      const original = history?.entries.find(entry => entry.intentIdentity === intentIdentity);
      if (!isCurrent() || !original || original.phase !== 'prepared') return held('original-unavailable');
      if (!await validateQueueBackupLocalMutationJournalEntry(original) || !isCurrent()) {
        return held('original-unverified');
      }
      const baseline = historicalTaskPositionRecoveryBaseline(intentIdentity);
      if (history?.entries.some(entry => entry.intent.baseline === baseline)) return held('recovery-already-recorded');
      const { candidateId, payloadBinding } = original.intent.expectedSnapshot;
      const lineage = await authority.inspectLocalMutationCommitLineage({ ownerUserId, candidateId, intentIdentity, payloadBinding });
      const current = await authority.readCommittedCurrent(ownerUserId);
      if (!isCurrent() || lineage.status !== 'committed-historical' || !current
        || current.candidateId !== lineage.currentCandidateId || current.ordinal !== lineage.currentOrdinal) {
        return held('snapshot-baseline-unconfirmed');
      }

      const envelope = JSON.parse(current.payload) as { projects?: Project[] };
      const project = Array.isArray(envelope.projects)
        ? envelope.projects.find(value => value?.id === original.intent.projectIds[0])
        : undefined;
      const recovery = project && buildHistoricalTaskPositionRecovery(original, project, ownerUserId, Date.now());
      if (!recovery || !envelope.projects) return held('position-baseline-changed');
      const action = recovery.intent.actions[0];
      const witness = await this.queue.readReloadWitness(ownerUserId);
      if (witness.status !== 'verified') return held('queue-unconfirmed');
      const pending = witness.actionQueue.status === 'verified-present' ? witness.actionQueue.items : [];
      const dead = witness.deadLetters.status === 'verified-present' ? witness.deadLetters.items : [];
      if (pending.some(candidate => touchesRecoveryScope(candidate, recovery.project.id, action.entityId))
        || dead.some(item => touchesRecoveryScope(item.action, recovery.project.id, action.entityId))
        || !await input.verifyRetryScopeClear(recovery.project.id, action.entityId, isCurrent)
        || !isCurrent()) return held('related-operations-unconfirmed');

      const result = await commitLocalMutation({
        projects: envelope.projects.map(value => value.id === recovery.project.id ? recovery.project : value),
        intent: recovery.intent, expectedCurrent: current, guard: { isCurrent },
        runtime: {
          ...input.snapshots,
          prepare: (owner, intent) => this.queue.prepareLocalMutationJournal(owner, intent),
          activate: (owner, identity, proof, guard) => this.queue.activateLocalMutationJournal(owner, identity, proof.binding, proof.token, guard),
        },
      });
      if (result.status !== 'committed') return held('recovery-not-committed');
      const settlement = await this.reconcileHistoricalCommittedPreparedIntent(input, false, isCurrent);
      return { status: 'committed', queueReady: settlement.status === 'CLEAR' };
    } catch (error) {
      this.log.warn('Historical position recovery held; original bytes retained', { error });
      return held('recovery-evidence-unreadable');
    } finally {
      authority.close();
    }
  }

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
    input: { ownerUserId: string },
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
