import { Injectable } from '@angular/core';
import {
  ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_NAME,
  ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_VERSION,
  ATTACHMENT_RESTORE_HOLD_REGISTRY_FORMAT,
  ATTACHMENT_RESTORE_HOLD_REGISTRY_MALFORMED_STORE_NAME,
  ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION,
  ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME,
  type AttachmentRestoreHoldRegistryAbandonEvidenceKind,
  type AttachmentRestoreHoldRegistryAcquireInput,
  type AttachmentRestoreHoldRegistryAcquireResult,
  type AttachmentRestoreHoldRegistryBeginInput,
  type AttachmentRestoreHoldRegistryConflict,
  type AttachmentRestoreHoldRegistryImportResult,
  type AttachmentRestoreHoldRegistryLegacyMigrationResult,
  type AttachmentRestoreHoldRegistryListOptions,
  type AttachmentRestoreHoldRegistryListResult,
  type AttachmentRestoreHoldRegistryMalformedEntry,
  type AttachmentRestoreHoldRegistryPhase,
  type AttachmentRestoreHoldRegistryReconcileResult,
  type AttachmentRestoreHoldRegistryRearmInput,
  type AttachmentRestoreHoldRegistryRecord,
  type AttachmentRestoreHoldRegistryReleaseInput,
  type AttachmentRestoreHoldRegistryReleaseResult,
  type AttachmentRestoreHoldRegistryRestoreOutcomeInput,
  type AttachmentRestoreHoldRegistryServerReleaseInput,
  type AttachmentRestoreHoldRegistrySnapshot,
} from './attachment-restore-hold-registry.types';
import {
  REVIEW_PHASES, clampLimit, compareRecords, isCount, isDigest, isIsoTimestamp,
  isLegacyEntry, isNonEmpty, isPlainRecord, isRegistryRecord, isSnapshot,
  isTerminalRecord, listCursor, hasUncertainReleaseIntent,
} from './attachment-restore-hold-registry.validation';
import {
  buildLegacyUnconfirmedRecord, isRearmInputValid, isServerReleaseInputValid, matchesRearmableHolding,
  matchesTerminalRelease, releasedReceiptPatch, releaseReceipt, terminalPhaseForReleaseMode,
} from './attachment-restore-hold-registry.release-validation';
const OWNER_INDEX = 'by_owner_created';
const PHASE_INDEX = 'by_owner_phase';
const LEGACY_STORAGE_PREFIX = 'nanoflow:attachment-restore-hold-runs:';
export class AttachmentRestoreHoldRegistryConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentRestoreHoldRegistryConflictError';
  }
}
export class AttachmentRestoreHoldRegistryIntegrityError extends Error {
  constructor(readonly raw: unknown) {
    super('Attachment restore hold registry record failed integrity validation');
    this.name = 'AttachmentRestoreHoldRegistryIntegrityError';
  }
}
export class AttachmentRestoreHoldRegistryStorageError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'AttachmentRestoreHoldRegistryStorageError';
  }
}
interface OwnerEntry { key: string; raw: unknown }
@Injectable({ providedIn: 'root' })
export class AttachmentRestoreHoldRegistryService {
  private db: IDBDatabase | null = null;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private clock: () => string = () => new Date().toISOString();
  setClockForTests(clock: () => string): void { this.clock = clock; }
  async begin(input: AttachmentRestoreHoldRegistryBeginInput): Promise<AttachmentRestoreHoldRegistryRecord> {
    this.assertOwnerRun(input.ownerUserId, input.runId);
    this.assertAuthFence(input.authFence);
    if (!isNonEmpty(input.actionQueueRestoreRunId) || !isNonEmpty(input.sourceChecksum)) {
      throw new AttachmentRestoreHoldRegistryConflictError('begin requires restore identity and source checksum');
    }
    if (input.sourceKind !== 'local-file' && input.sourceKind !== 'cloud-backup') {
      throw new AttachmentRestoreHoldRegistryConflictError('begin source kind is invalid');
    }
    const record = await this.mutateRecord(this.recordKey(input.ownerUserId, input.runId), current => {
      if (current === null) return this.createLiveRecord(input);
      if (!isRegistryRecord(current)) throw new AttachmentRestoreHoldRegistryIntegrityError(current);
      if (current.origin !== 'live') throw new AttachmentRestoreHoldRegistryConflictError('imported evidence requires explicit review');
      if (current.actionQueueRestoreRunId === input.actionQueueRestoreRunId
        && current.sourceKind === input.sourceKind && current.sourceChecksum === input.sourceChecksum) return current;
      throw new AttachmentRestoreHoldRegistryConflictError('run identity already has different restore evidence');
    });
    if (record === null) throw new AttachmentRestoreHoldRegistryStorageError('begin did not persist a record');
    return record;
  }
  async recordAcquire(input: AttachmentRestoreHoldRegistryAcquireInput): Promise<AttachmentRestoreHoldRegistryRecord> {
    this.assertOwnerRun(input.ownerUserId, input.runId);
    this.assertAuthFence(input.authFence);
    const result = input.result;
    if (result.kind === 'held') {
      if (result.runId !== input.runId || !isDigest(result.payloadDigest)
        || !isCount(result.objectCount) || !isCount(result.missingCount)) {
        throw new AttachmentRestoreHoldRegistryConflictError('held acquire result is incomplete');
      }
    } else if (result.kind === 'unknown' && result.runId !== input.runId) {
      throw new AttachmentRestoreHoldRegistryConflictError('unknown acquire result run mismatch');
    }
    const record = await this.mutateRecord(this.recordKey(input.ownerUserId, input.runId), current => {
      this.assertLiveCurrent(current, input.expectedRevision);
      if (isTerminalRecord(current)) {
        // A completed release is final: the same digest may replay idempotently,
        // but no late acquire result may rewrite or downgrade it.
        if (result.kind === 'held' && current.expectedDigest === result.payloadDigest.toLowerCase()) return current;
        throw new AttachmentRestoreHoldRegistryConflictError('terminal release cannot accept a new acquire result');
      }
      if (result.kind === 'not-required') {
        if (current.phase !== 'acquiring' && current.phase !== 'unconfirmed') return current;
        return this.transition(current, 'not-required', 'acquire-not-required', { lastError: null });
      }
      if (result.kind === 'unknown') {
        if (current.phase !== 'acquiring' && current.phase !== 'unconfirmed') {
          return this.transition(current, current.phase, 'acquire-unknown-preserved', {
            lastError: this.error('acquire-unknown', result.reason),
          });
        }
        return this.transition(current, 'unconfirmed', 'acquire-unknown', {
          completedBatches: result.completedBatches, totalBatches: result.totalBatches,
          failedBatchIndex: result.failedBatchIndex, lastError: this.error('acquire-unknown', result.reason),
        });
      }
      return this.applyHeldAcquire(current, result);
    });
    return this.requireRecord(record, input.ownerUserId, input.runId);
  }
  /** A held result may add evidence but never downgrade a progressed run. */
  private applyHeldAcquire(
    current: AttachmentRestoreHoldRegistryRecord,
    result: Extract<AttachmentRestoreHoldRegistryAcquireResult, { kind: 'held' }>,
  ): AttachmentRestoreHoldRegistryRecord {
    const digest = result.payloadDigest.toLowerCase();
    const acquireEligible = current.phase === 'acquiring'
      || current.phase === 'unconfirmed' || current.phase === 'held';
    if (current.expectedDigest !== null && current.expectedDigest !== digest) {
      return acquireEligible
        ? this.conflictRecord(current, digest, 'digest-mismatch')
        : this.recordConflictEvidence(current, digest, 'digest-mismatch');
    }
    if (REVIEW_PHASES.has(current.phase)) return current;
    if (!acquireEligible) return this.recordConflictEvidence(current, digest, 'digest-mismatch');
    if (current.expectedDigest === digest && current.phase === 'held') return current;
    return this.transition(current, 'held', 'acquire-held', {
      expectedDigest: digest, observedDigest: digest, objectCount: result.objectCount,
      missingCount: result.missingCount, completedBatches: result.batchCount ?? current.completedBatches,
      totalBatches: result.batchCount ?? current.totalBatches, failedBatchIndex: null,
      lastObservedAt: this.now(), serverState: 'holding', lastError: null,
    });
  }
  async markRestoreRunning(ownerUserId: string, runId: string, authFence: string, expectedRevision?: number): Promise<AttachmentRestoreHoldRegistryRecord> {
    this.assertOwnerRun(ownerUserId, runId);
    this.assertAuthFence(authFence);
    const record = await this.mutateRecord(this.recordKey(ownerUserId, runId), current => {
      this.assertLiveCurrent(current, expectedRevision);
      if (current.phase !== 'held') throw new AttachmentRestoreHoldRegistryConflictError('restore can only start from held');
      return this.transition(current, 'restore-running', 'restore-started', { lastError: null });
    });
    return this.requireRecord(record, ownerUserId, runId);
  }
  async recordRestoreOutcome(input: AttachmentRestoreHoldRegistryRestoreOutcomeInput): Promise<AttachmentRestoreHoldRegistryRecord> {
    this.assertOwnerRun(input.ownerUserId, input.runId);
    this.assertAuthFence(input.authFence);
    let late = false;
    const record = await this.mutateRecord(this.recordKey(input.ownerUserId, input.runId), current => {
      this.assertLiveCurrent(current, input.expectedRevision);
      if (current.serverState === 'released') {
        throw new AttachmentRestoreHoldRegistryConflictError('terminal release cannot change restore outcome');
      }
      const applied = this.applyRestoreOutcome(current, input.outcome);
      if (applied !== null) return applied;
      late = true;
      return this.recordLateOutcomeEvidence(current);
    });
    if (late) throw new AttachmentRestoreHoldRegistryConflictError('restore outcome arrived after the run progressed');
    return this.requireRecord(record, input.ownerUserId, input.runId);
  }
  /** Late outcomes retain evidence; restored-local never degrades to abandon-pending. */
  private applyRestoreOutcome(
    current: AttachmentRestoreHoldRegistryRecord,
    outcome: AttachmentRestoreHoldRegistryRestoreOutcomeInput['outcome'],
  ): AttachmentRestoreHoldRegistryRecord | null {
    if (outcome === 'restored-local') {
      // A retry after a committed completion is idempotent: never append a
      // second restore-completed history entry or downgrade a later phase.
      if (current.history.some(entry => entry.code === 'restore-completed')) return current;
      if (current.phase !== 'held' && current.phase !== 'restore-running') {
        throw new AttachmentRestoreHoldRegistryConflictError('local completion requires a held restore');
      }
      return this.transition(current, 'restored-local', 'restore-completed', { lastError: null });
    }
    // Retry after journal cleanup failure preserves the committed rollback proof.
    if (outcome === 'rolled-back' && current.abandonEvidence === 'rollback-complete'
      && !current.history.some(entry => entry.code === 'restore-completed')) return current;
    const early = current.phase === 'acquiring' || current.phase === 'unconfirmed'
      || current.phase === 'held' || current.phase === 'restore-running';
    if (!early) return null;
    if (outcome === 'ownership-lost') {
      return this.transition(current, 'needs-review', 'restore-ownership-lost', {
        lastError: this.error('ownership-lost', 'owner changed during restore'),
      });
    }
    const evidence: AttachmentRestoreHoldRegistryAbandonEvidenceKind = outcome === 'rolled-back'
      ? 'rollback-complete' : 'restore-never-started';
    return this.transition(current, 'abandon-pending', `restore-${evidence}`, {
      abandonEvidence: evidence, lastError: this.error(evidence, 'local restore proved no published bytes'),
    });
  }
  /** Persists a manual release intent before any remote mutation. */
  async prepareRelease(input: {
    ownerUserId: string; runId: string; authFence: string;
    mode: AttachmentRestoreHoldRegistryReleaseInput['mode'];
    expectedDigest: string; expectedRevision: number;
  }): Promise<AttachmentRestoreHoldRegistryRecord> {
    this.assertOwnerRun(input.ownerUserId, input.runId);
    this.assertAuthFence(input.authFence);
    if (!isDigest(input.expectedDigest) || !isCount(input.expectedRevision)) {
      throw new AttachmentRestoreHoldRegistryConflictError('release intent requires digest and revision');
    }
    const record = await this.mutateRecord(this.recordKey(input.ownerUserId, input.runId), current => {
      this.assertLiveCurrent(current, input.expectedRevision);
      if (current.expectedDigest !== input.expectedDigest || current.serverState !== 'holding') {
        throw new AttachmentRestoreHoldRegistryConflictError('release intent evidence changed');
      }
      const eligible = input.mode === 'abandoned'
        ? current.phase === 'abandon-pending' || current.phase === 'release-pending'
        : current.phase === 'restored-local' || current.phase === 'release-pending';
      if (!eligible) throw new AttachmentRestoreHoldRegistryConflictError('release requires manual reconciliation');
      this.assertReleaseAuthority(current, input.mode);
      return this.transition(current, 'release-pending', `release-requested-${input.mode}`, { lastError: null });
    });
    return this.requireRecord(record, input.ownerUserId, input.runId);
  }
  async recordRelease(input: AttachmentRestoreHoldRegistryReleaseInput): Promise<AttachmentRestoreHoldRegistryRecord> {
    this.assertOwnerRun(input.ownerUserId, input.runId);
    this.assertAuthFence(input.authFence);
    if (input.result.runId !== input.runId) throw new AttachmentRestoreHoldRegistryConflictError('release result run mismatch');
    const result = input.result;
    const record = await this.mutateRecord(this.recordKey(input.ownerUserId, input.runId), current => {
      this.assertLiveCurrent(current, input.expectedRevision);
      if (current.serverState === 'released') {
        if ((result.kind === 'released' || result.kind === 'already-released')
          && result.mode === input.mode && current.release?.mode === input.mode
          && result.payloadDigest.toLowerCase() === current.expectedDigest
          && result.objectCount === current.objectCount
          && result.releasedAt === current.release.releasedAt) return current;
        throw new AttachmentRestoreHoldRegistryConflictError('terminal release receipt cannot be replaced');
      }
      this.assertReleaseAuthority(current, input.mode);
      if (result.kind === 'released') return this.applyReleased(current, input.mode, result);
      if (result.kind === 'already-released') return this.applyReleased(current, input.mode, result);
      // A non-terminal reply must never pull a record out of manual review.
      const reviewPhase = REVIEW_PHASES.has(current.phase) ? current.phase : null;
      if (result.kind === 'not-ready') {
        return this.transition(current, reviewPhase ?? 'release-pending', 'release-not-ready', {
          release: releaseReceipt(input.mode, result, this.now()),
          lastError: this.error('not-ready', result.reason ?? 'attachment references are not ready'),
        });
      }
      if (result.kind === 'stale') {
        return this.transition(current, reviewPhase ?? 'stale', 'release-stale', {
          observedDigest: result.payloadDigest,
          conflict: { reason: 'digest-mismatch', digest: result.payloadDigest, observedAt: this.now(),
            origin: current.origin, phase: current.phase, objectCount: current.objectCount },
          release: releaseReceipt(input.mode, result, this.now()), lastError: this.error('stale', result.reason),
        });
      }
      if (result.kind === 'missing') {
        return this.transition(current, reviewPhase ?? 'server-missing', 'release-missing', {
          serverState: 'missing', release: releaseReceipt(input.mode, result, this.now()),
          lastError: this.error('server-missing', 'server run is missing'),
        });
      }
      if (result.kind === 'unauthorized') {
        return this.transition(current, reviewPhase ?? 'needs-review', 'release-unauthorized', {
          release: releaseReceipt(input.mode, result, this.now()), lastError: this.error('unauthorized', result.reason),
        });
      }
      return this.transition(current, reviewPhase ?? (result.mayHaveCommitted ? 'needs-review' : 'release-pending'), 'release-unknown', {
        release: releaseReceipt(input.mode, result, this.now()), lastError: this.error('release-unknown', result.reason),
      });
    });
    return this.requireRecord(record, input.ownerUserId, input.runId);
  }
  /** Settles needs-review from a read-back receipt; never mutates remotely. */
  async reconcileServerRelease(input: AttachmentRestoreHoldRegistryServerReleaseInput): Promise<AttachmentRestoreHoldRegistryRecord> {
    this.assertOwnerRun(input.ownerUserId, input.runId);
    this.assertAuthFence(input.authFence);
    const { mode, result } = input;
    if (!isServerReleaseInputValid(input)) {
      throw new AttachmentRestoreHoldRegistryConflictError('server receipt does not match the original request');
    }
    const record = await this.mutateRecord(this.recordKey(input.ownerUserId, input.runId), current => {
      this.assertLiveCurrent(current, input.expectedRevision);
      if (current.expectedDigest === null || current.expectedDigest !== input.expectedDigest) {
        throw new AttachmentRestoreHoldRegistryConflictError('original digest is missing or changed');
      }
      if (current.serverState === 'released') {
        if (matchesTerminalRelease(current, mode, result)) return current;
        throw new AttachmentRestoreHoldRegistryConflictError('terminal release receipt cannot be replaced');
      }
      if (current.phase === 'stale' || current.phase === 'server-missing') {
        throw new AttachmentRestoreHoldRegistryConflictError('stale or missing server evidence requires a new read');
      }
      if (!current.history.some(entry => entry.code === `release-requested-${mode}`)) {
        throw new AttachmentRestoreHoldRegistryConflictError('durable release intent is missing');
      }
      if (!hasUncertainReleaseIntent(current, mode)) {
        throw new AttachmentRestoreHoldRegistryConflictError('current release intent is missing or changed');
      }
      if (current.objectCount === null || current.objectCount !== result.objectCount) {
        throw new AttachmentRestoreHoldRegistryConflictError('server receipt object count does not match');
      }
      this.assertReleaseAuthority(current, mode);
      return this.applyReleasedReceipt(current, mode, result);
    });
    return this.requireRecord(record, input.ownerUserId, input.runId);
  }
  /** No RPC: persist a matching server-holding readback before an explicit retry. */
  async rearmReleaseAfterHolding(input: AttachmentRestoreHoldRegistryRearmInput): Promise<AttachmentRestoreHoldRegistryRecord> {
    this.assertOwnerRun(input.ownerUserId, input.runId);
    this.assertAuthFence(input.authFence);
    const observed = input.observed;
    if (!isRearmInputValid(input)) {
      throw new AttachmentRestoreHoldRegistryConflictError('holding evidence does not match the original intent');
    }
    const record = await this.mutateRecord(this.recordKey(input.ownerUserId, input.runId), current => {
      this.assertLiveCurrent(current, input.expectedRevision);
      if (!matchesRearmableHolding(current, input)) {
        throw new AttachmentRestoreHoldRegistryConflictError('uncertain abandon intent changed');
      }
      this.assertReleaseAuthority(current, 'abandoned');
      return this.transition(current, 'abandon-pending', 'release-holding-confirmed-abandoned', {
        observedDigest: observed.payloadDigest, lastObservedAt: this.now(), lastError: null,
      });
    });
    return this.requireRecord(record, input.ownerUserId, input.runId);
  }
  async find(ownerUserId: string, runId: string): Promise<AttachmentRestoreHoldRegistryRecord | null> {
    this.assertOwnerRun(ownerUserId, runId);
    const raw = await this.readRaw(ownerUserId, runId);
    if (raw === null) return null;
    if (!isRegistryRecord(raw)) throw new AttachmentRestoreHoldRegistryIntegrityError(raw);
    return raw;
  }
  async readRaw(ownerUserId: string, runId: string): Promise<unknown | null> {
    this.assertOwnerRun(ownerUserId, runId);
    const db = await this.openDb();
    return await new Promise<unknown | null>((resolve, reject) => {
      let transaction: IDBTransaction;
      try { transaction = db.transaction(ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME, 'readonly'); }
      catch (error) { reject(new AttachmentRestoreHoldRegistryStorageError('registry read transaction failed', error)); return; }
      let value: unknown = null;
      const request = transaction.objectStore(ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME).get(this.recordKey(ownerUserId, runId));
      request.onsuccess = () => { value = request.result ?? null; };
      request.onerror = () => reject(new AttachmentRestoreHoldRegistryStorageError('registry read failed', request.error));
      transaction.oncomplete = () => resolve(value);
      transaction.onabort = () => reject(new AttachmentRestoreHoldRegistryStorageError('registry read aborted', transaction.error));
      transaction.onerror = () => undefined;
    });
  }
  async list(ownerUserId: string, options: AttachmentRestoreHoldRegistryListOptions = {}): Promise<AttachmentRestoreHoldRegistryListResult> {
    this.assertOwnerUserId(ownerUserId);
    const phases = options.phase === undefined ? null : new Set(Array.isArray(options.phase) ? options.phase : [options.phase]);
    const entries = await this.readOwnerEntries(ownerUserId);
    const records: AttachmentRestoreHoldRegistryRecord[] = [];
    const malformed: AttachmentRestoreHoldRegistryMalformedEntry[] = [];
    for (const entry of entries) {
      const bad = this.malformedFromEntry(ownerUserId, entry);
      if (bad !== null) { malformed.push(bad); continue; }
      const record = entry.raw as AttachmentRestoreHoldRegistryRecord;
      if (phases && !phases.has(record.phase)) continue;
      records.push(record);
    }
    malformed.push(...await this.readImportedMalformed(ownerUserId));
    records.sort(compareRecords);
    malformed.sort((left, right) => left.key.localeCompare(right.key));
    const limit = clampLimit(options.limit);
    const cursor = options.cursor ?? null;
    // The same cursor ordering drives sorting and pagination.
    const start = cursor === null ? 0 : records.findIndex(record => listCursor(record) > cursor);
    const from = start < 0 ? records.length : start;
    const page = records.slice(from, from + limit);
    const last = page[page.length - 1];
    const nextCursor = from + limit < records.length && last !== undefined ? listCursor(last) : null;
    return { records: page, malformed, nextCursor };
  }
  async exportSnapshot(ownerUserId: string): Promise<AttachmentRestoreHoldRegistrySnapshot> {
    this.assertOwnerUserId(ownerUserId);
    const entries = await this.readOwnerEntries(ownerUserId);
    const records: AttachmentRestoreHoldRegistryRecord[] = [];
    const malformed: AttachmentRestoreHoldRegistryMalformedEntry[] = [];
    for (const entry of entries) {
      const bad = this.malformedFromEntry(ownerUserId, entry);
      if (bad !== null) { malformed.push(bad); continue; }
      records.push(entry.raw as AttachmentRestoreHoldRegistryRecord);
    }
    malformed.push(...await this.readImportedMalformed(ownerUserId));
    records.sort(compareRecords);
    malformed.sort((left, right) => left.key.localeCompare(right.key));
    return {
      schemaVersion: ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION,
      format: ATTACHMENT_RESTORE_HOLD_REGISTRY_FORMAT,
      ownerUserId, exportedAt: this.now(), records, malformed,
    };
  }
  async importEvidence(snapshot: unknown, ownerUserId: string): Promise<AttachmentRestoreHoldRegistryImportResult> {
    this.assertOwnerUserId(ownerUserId);
    if (!isSnapshot(snapshot)) {
      // Owner-safe bytes are preserved before refusing: a caller must not keep
      // restoring entities while the evidence it just tried to import is gone.
      if (isPlainRecord(snapshot) && snapshot['ownerUserId'] === ownerUserId) {
        await this.putImportedMalformed(ownerUserId, {
          key: `rejected-snapshot:${crypto.randomUUID()}`, raw: snapshot,
        });
        throw new AttachmentRestoreHoldRegistryIntegrityError(snapshot);
      }
      throw new AttachmentRestoreHoldRegistryConflictError('imported snapshot is not owner-safe');
    }
    if (snapshot.ownerUserId !== ownerUserId) {
      throw new AttachmentRestoreHoldRegistryConflictError('imported snapshot owner mismatch');
    }
    let imported = 0;
    let rejected = 0;
    let conflicts = 0;
    // Malformed bytes are never adopted, but they are preserved as read-only
    // evidence so a later export can still reproduce what the source contained.
    for (const entry of snapshot.malformed) { await this.putImportedMalformed(ownerUserId, entry); rejected += 1; }
    for (const candidate of snapshot.records) {
      if (!isRegistryRecord(candidate) || candidate.ownerUserId !== ownerUserId) {
        const foreign = isPlainRecord(candidate) && typeof candidate['ownerUserId'] === 'string' && candidate['ownerUserId'] !== ownerUserId;
        await this.putImportedMalformed(ownerUserId, {
          key: `rejected-record:${crypto.randomUUID()}`, raw: foreign ? null : candidate,
          ...(foreign ? { reason: 'owner-mismatch' } : {}),
        });
        rejected += 1;
        continue;
      }
      let action: string = 'duplicate';
      const result = await this.mutateRecord(this.recordKey(ownerUserId, candidate.runId), current => {
        if (current === null) { action = 'imported'; return this.createImportedRecord(candidate); }
        if (!isRegistryRecord(current)) throw new AttachmentRestoreHoldRegistryIntegrityError(current);
        const extraEvidence = (candidate.abandonEvidence !== null && candidate.abandonEvidence !== current.abandonEvidence)
          || candidate.history.some(entry => !current.history.some(existing => existing.at === entry.at && existing.code === entry.code));
        if (current.expectedDigest === candidate.expectedDigest && !extraEvidence) { action = 'duplicate'; return current; }
        action = 'conflict';
        // Live authority is read-only for imports: append evidence, never
        // rewrite phase/expectedDigest/observedDigest from backup bytes.
        if (current.origin === 'live') {
          return this.recordConflictEvidence(current, candidate.expectedDigest, 'import-conflict');
        }
        return isTerminalRecord(current) || REVIEW_PHASES.has(current.phase)
          ? this.recordConflictEvidence(current, candidate.expectedDigest, 'import-conflict')
          : this.conflictRecord(current, candidate.expectedDigest, 'import-conflict');
      });
      if (result === null) rejected += 1;
      else if (action === 'imported') imported += 1;
      else if (action === 'conflict') { await this.preserveImportConflict(ownerUserId, candidate); conflicts += 1; }
    }
    return { imported, rejected, conflicts };
  }
  async reconcileLocal(ownerUserId: string): Promise<AttachmentRestoreHoldRegistryReconcileResult> {
    this.assertOwnerUserId(ownerUserId);
    const entries = await this.readOwnerEntries(ownerUserId);
    const importedMalformed = await this.readImportedMalformed(ownerUserId);
    const counts: AttachmentRestoreHoldRegistryReconcileResult = {
      active: 0, restoredLocal: 0, unconfirmed: 0, conflicts: 0, malformed: importedMalformed.length,
      needsReview: 0, imported: 0,
    };
    // Aggregate the owner snapshot once. Re-reading/sorting the entire store for
    // every page makes large registries quadratic and mixes different snapshots.
    for (const entry of entries) {
      if (this.malformedFromEntry(ownerUserId, entry) !== null) { counts.malformed += 1; continue; }
      const record = entry.raw as AttachmentRestoreHoldRegistryRecord;
      if (record.phase === 'restored-local') counts.restoredLocal += 1;
      else if (record.phase === 'unconfirmed') counts.unconfirmed += 1;
      else if (record.phase === 'conflict') counts.conflicts += 1;
      else if (record.phase === 'needs-review' || record.phase === 'stale'
        || record.phase === 'server-missing') counts.needsReview += 1;
      else if (record.phase === 'imported-unverified') counts.imported += 1;
      else if (record.phase === 'held' || record.phase === 'restore-running'
        || record.phase === 'release-pending' || record.phase === 'abandon-pending'
        || record.phase === 'acquiring') counts.active += 1;
      if (record.conflict !== null && record.phase !== 'conflict') counts.conflicts += 1;
    }
    return counts;
  }
  async migrateLegacyUnconfirmed(ownerUserId: string): Promise<AttachmentRestoreHoldRegistryLegacyMigrationResult> {
    this.assertOwnerUserId(ownerUserId);
    if (typeof localStorage === 'undefined') return { migrated: 0, skipped: 0, rejected: 0 };
    const raw = localStorage.getItem(`${LEGACY_STORAGE_PREFIX}${ownerUserId}`);
    if (raw === null) return { migrated: 0, skipped: 0, rejected: 0 };
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return { migrated: 0, skipped: 0, rejected: 1 }; }
    if (!Array.isArray(parsed)) return { migrated: 0, skipped: 0, rejected: 1 };
    let migrated = 0;
    let skipped = 0;
    let rejected = 0;
    for (const candidate of parsed) {
      if (!isLegacyEntry(candidate)) { rejected += 1; continue; }
      let created = false;
      const result = await this.mutateRecord(this.recordKey(ownerUserId, candidate.runId), current => {
        if (current !== null) return current;
        created = true;
        return this.createLegacyRecord(ownerUserId, candidate);
      });
      if (result === null) rejected += 1;
      else if (created) migrated += 1;
      else skipped += 1;
    }
    // Legacy localStorage is deliberately retained as raw evidence until explicit export/archive.
    return { migrated, skipped, rejected };
  }
  async closeForTests(): Promise<void> {
    this.db?.close();
    this.db = null;
    this.dbPromise = null;
  }
  async deleteDatabaseForTests(): Promise<void> {
    await this.closeForTests();
    if (typeof indexedDB === 'undefined') return;
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error('registry delete failed'));
      request.onblocked = () => reject(new Error('registry delete blocked'));
    });
  }
  private createLiveRecord(input: AttachmentRestoreHoldRegistryBeginInput): AttachmentRestoreHoldRegistryRecord {
    const at = this.now();
    return {
      schemaVersion: ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION, key: this.recordKey(input.ownerUserId, input.runId),
      ownerUserId: input.ownerUserId, runId: input.runId, actionQueueRestoreRunId: input.actionQueueRestoreRunId,
      sourceKind: input.sourceKind, sourceChecksum: input.sourceChecksum, phase: 'acquiring', origin: 'live',
      expectedDigest: null, observedDigest: null, objectCount: null, missingCount: null,
      completedBatches: null, totalBatches: null, failedBatchIndex: null, createdAt: at, updatedAt: at,
      lastObservedAt: null, lastError: null, release: null, abandonEvidence: null, serverState: 'unknown',
      conflict: null, conflicts: [], history: [{ at, phase: 'acquiring', code: 'begin' }], revision: 0,
    };
  }
  private createImportedRecord(source: AttachmentRestoreHoldRegistryRecord): AttachmentRestoreHoldRegistryRecord {
    const at = this.now();
    return {
      ...source, key: this.recordKey(source.ownerUserId, source.runId), phase: 'imported-unverified', origin: 'imported',
      createdAt: isIsoTimestamp(source.createdAt) ? source.createdAt : at, updatedAt: at, lastObservedAt: null,
      lastError: null, release: null, abandonEvidence: null, serverState: 'unknown', conflict: null, conflicts: [],
      history: [{ at, phase: 'imported-unverified', code: 'imported-evidence' }], revision: 0,
    };
  }
  /** A conflict marker keeps only a digest; retain the full owner-safe candidate. */
  private async preserveImportConflict(ownerUserId: string, candidate: AttachmentRestoreHoldRegistryRecord): Promise<void> {
    const key = `import-conflict:${candidate.runId}:${candidate.expectedDigest ?? 'none'}:${candidate.revision}:${candidate.history.length}`;
    await this.putImportedMalformed(ownerUserId, { key, raw: candidate, reason: 'import-conflict' });
  }
  private createLegacyRecord(ownerUserId: string, source: { runId: string; reason: string; recordedAt: string }): AttachmentRestoreHoldRegistryRecord {
    return buildLegacyUnconfirmedRecord(ownerUserId, this.recordKey(ownerUserId, source.runId), source, this.now());
  }
  private assertReleaseAuthority(
    current: AttachmentRestoreHoldRegistryRecord,
    mode: AttachmentRestoreHoldRegistryReleaseInput['mode'],
  ): void {
    if (current.expectedDigest === null) {
      throw new AttachmentRestoreHoldRegistryConflictError('release requires the original expected digest');
    }
    if (mode === 'abandoned') {
      if (current.abandonEvidence === null) {
        throw new AttachmentRestoreHoldRegistryConflictError('abandoned release requires local rollback evidence');
      }
      return;
    }
    if (!current.history.some(entry => entry.code === 'restore-completed')) {
      throw new AttachmentRestoreHoldRegistryConflictError('release requires durable local completion evidence');
    }
  }
  private applyReleased(
    current: AttachmentRestoreHoldRegistryRecord,
    mode: AttachmentRestoreHoldRegistryReleaseInput['mode'],
    result: Extract<AttachmentRestoreHoldRegistryReleaseResult, { kind: 'released' | 'already-released' }>,
  ): AttachmentRestoreHoldRegistryRecord {
    if (result.mode !== mode) throw new AttachmentRestoreHoldRegistryConflictError('release mode does not match the request');
    if (mode === 'abandoned' && current.abandonEvidence === null) {
      throw new AttachmentRestoreHoldRegistryConflictError('abandoned release requires local rollback evidence');
    }
    if (mode === 'published' && current.phase !== 'restored-local' && current.phase !== 'release-pending') {
      throw new AttachmentRestoreHoldRegistryConflictError('published release requires a locally restored run');
    }
    if (mode === 'settled' && current.phase !== 'release-pending' && current.phase !== 'restored-local') {
      throw new AttachmentRestoreHoldRegistryConflictError('settled release requires a restored local run');
    }
    if (current.expectedDigest === null) throw new AttachmentRestoreHoldRegistryConflictError('release requires the original expected digest');
    if (result.payloadDigest.toLowerCase() !== current.expectedDigest) return this.conflictRecord(current, result.payloadDigest, 'digest-mismatch');
    return this.applyReleasedReceipt(current, mode, result);
  }
  /** Applies a validated terminal receipt; phase eligibility is caller-owned. */
  private applyReleasedReceipt(
    current: AttachmentRestoreHoldRegistryRecord,
    mode: AttachmentRestoreHoldRegistryReleaseInput['mode'],
    result: Extract<AttachmentRestoreHoldRegistryReleaseResult, { kind: 'released' | 'already-released' }>,
  ): AttachmentRestoreHoldRegistryRecord {
    const patch = releasedReceiptPatch(current, mode, result, this.now(), this.now());
    return this.transition(current, terminalPhaseForReleaseMode(mode), `release-${mode}`, patch);
  }
  /**
   * A late outcome is evidence, not authority: keep the progressed phase and
   * digests, append the conflict marker, and let the caller refuse the result.
   * It deliberately does not append history so the completed transition stays
   * the last audited phase change.
   */
  private recordLateOutcomeEvidence(current: AttachmentRestoreHoldRegistryRecord): AttachmentRestoreHoldRegistryRecord {
    if (current.conflicts.some(item => item.reason === 'late-outcome')) return current;
    const conflict: AttachmentRestoreHoldRegistryConflict = {
      reason: 'late-outcome', digest: null, observedAt: this.now(),
      origin: current.origin, phase: current.phase, objectCount: current.objectCount,
    };
    return {
      ...current, conflicts: [...current.conflicts, conflict], revision: current.revision + 1,
      updatedAt: this.now(), lastError: this.error('late-outcome', 'restore outcome arrived after the run progressed'),
    };
  }
  /**
   * Appends conflict evidence without changing a review or terminal phase.
   * A late duplicate must not downgrade a completed release to "conflict".
   */
  private recordConflictEvidence(current: AttachmentRestoreHoldRegistryRecord, digest: string | null, reason: AttachmentRestoreHoldRegistryConflict['reason']): AttachmentRestoreHoldRegistryRecord {
    const normalized = digest?.toLowerCase() ?? null;
    if (current.conflicts.some(item => item.reason === reason && item.digest === normalized)) return current;
    const conflict: AttachmentRestoreHoldRegistryConflict = {
      reason, digest: normalized, observedAt: this.now(), origin: current.origin, phase: current.phase, objectCount: current.objectCount,
    };
    return this.transition(current, current.phase, `conflict-${reason}-preserved`, {
      conflict, conflicts: [...current.conflicts, conflict], lastError: this.error(`conflict-${reason}`, 'hold identity requires manual review'),
    });
  }
  private conflictRecord(current: AttachmentRestoreHoldRegistryRecord, digest: string | null, reason: AttachmentRestoreHoldRegistryConflict['reason']): AttachmentRestoreHoldRegistryRecord {
    const conflict: AttachmentRestoreHoldRegistryConflict = {
      reason, digest: digest?.toLowerCase() ?? null, observedAt: this.now(), origin: current.origin,
      phase: current.phase, objectCount: current.objectCount,
    };
    if (current.conflicts.some(item => item.reason === reason && item.digest === conflict.digest)) return current;
    return this.transition(current, 'conflict', `conflict-${reason}`, {
      observedDigest: digest?.toLowerCase() ?? current.observedDigest, conflict,
      conflicts: [...current.conflicts, conflict], lastError: this.error(`conflict-${reason}`, 'hold identity requires manual review'),
    });
  }
  private transition(current: AttachmentRestoreHoldRegistryRecord, phase: AttachmentRestoreHoldRegistryPhase, code: string, patch: Partial<AttachmentRestoreHoldRegistryRecord>): AttachmentRestoreHoldRegistryRecord {
    const at = this.now();
    return { ...current, ...patch, phase, revision: current.revision + 1, updatedAt: at, history: [...current.history, { at, phase, code }] };
  }
  private error(code: string, message: string): { code: string; message: string; at: string } {
    return { code, message: message.slice(0, 512), at: this.now() };
  }
  private assertLiveCurrent(current: AttachmentRestoreHoldRegistryRecord | null, expectedRevision: number | undefined): asserts current is AttachmentRestoreHoldRegistryRecord {
    if (current === null) throw new AttachmentRestoreHoldRegistryConflictError('registry run is missing');
    if (!isRegistryRecord(current)) throw new AttachmentRestoreHoldRegistryIntegrityError(current);
    if (current.origin !== 'live') throw new AttachmentRestoreHoldRegistryConflictError('imported evidence is read-only');
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new AttachmentRestoreHoldRegistryConflictError('registry revision changed');
    }
  }
  private requireRecord(record: AttachmentRestoreHoldRegistryRecord | null, ownerUserId: string, runId: string): AttachmentRestoreHoldRegistryRecord {
    if (record === null || record.ownerUserId !== ownerUserId || record.runId !== runId) {
      throw new AttachmentRestoreHoldRegistryStorageError('registry transition did not persist');
    }
    return record;
  }
  private assertOwnerRun(ownerUserId: string, runId: string): void {
    this.assertOwnerUserId(ownerUserId);
    if (!isNonEmpty(runId) || runId.length > 255) throw new AttachmentRestoreHoldRegistryConflictError('run id is invalid');
  }
  private assertOwnerUserId(ownerUserId: string): void {
    if (!isNonEmpty(ownerUserId) || ownerUserId.length > 255) throw new AttachmentRestoreHoldRegistryConflictError('owner id is invalid');
  }
  private assertAuthFence(authFence: string): void {
    if (!isNonEmpty(authFence)) throw new AttachmentRestoreHoldRegistryConflictError('auth fence is required');
  }
  private recordKey(ownerUserId: string, runId: string): string { return `${ownerUserId}:${runId}`; }
  private now(): string { return this.clock(); }
  private async openDb(): Promise<IDBDatabase> {
    if (this.db !== null) return this.db;
    if (this.dbPromise !== null) return await this.dbPromise;
    if (typeof indexedDB === 'undefined') throw new AttachmentRestoreHoldRegistryStorageError('IndexedDB is unavailable');
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_NAME, ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_VERSION);
      request.onerror = () => reject(new AttachmentRestoreHoldRegistryStorageError('registry database open failed', request.error));
      request.onupgradeneeded = () => {
        const db = request.result;
        const store = db.objectStoreNames.contains(ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME)
          ? request.transaction?.objectStore(ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME)
          : db.createObjectStore(ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME, { keyPath: 'key' });
        if (store) {
          if (!store.indexNames.contains(PHASE_INDEX)) store.createIndex(PHASE_INDEX, ['ownerUserId', 'phase']);
          if (!store.indexNames.contains(OWNER_INDEX)) store.createIndex(OWNER_INDEX, ['ownerUserId', 'createdAt']);
        }
        if (!db.objectStoreNames.contains(ATTACHMENT_RESTORE_HOLD_REGISTRY_MALFORMED_STORE_NAME)) {
          db.createObjectStore(ATTACHMENT_RESTORE_HOLD_REGISTRY_MALFORMED_STORE_NAME, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          if (this.db === db) { this.db = null; this.dbPromise = null; }
        };
        this.db = db;
        resolve(db);
      };
    });
    try { return await this.dbPromise; }
    catch (error) { this.dbPromise = null; throw error; }
  }
  private async mutateRecord(
    key: string,
    mutate: (current: AttachmentRestoreHoldRegistryRecord | null) => AttachmentRestoreHoldRegistryRecord | null,
  ): Promise<AttachmentRestoreHoldRegistryRecord | null> {
    const db = await this.openDb();
    return await new Promise<AttachmentRestoreHoldRegistryRecord | null>((resolve, reject) => {
      let transaction: IDBTransaction;
      try { transaction = db.transaction(ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME, 'readwrite'); }
      catch (error) { reject(new AttachmentRestoreHoldRegistryStorageError('registry write transaction failed', error)); return; }
      const store = transaction.objectStore(ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME);
      let output: AttachmentRestoreHoldRegistryRecord | null = null;
      let settled = false;
      let failure: Error | null = null;
      const fail = (error: Error) => {
        if (settled) return;
        failure = error;
        try { transaction.abort(); } catch { /* transaction already finished */ }
      };
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(output);
      };
      transaction.onabort = () => {
        if (settled) return;
        settled = true;
        reject(failure ?? new AttachmentRestoreHoldRegistryStorageError('registry write aborted', transaction.error));
      };
      transaction.onerror = () => undefined;
      const request = store.get(key);
      request.onerror = () => fail(new AttachmentRestoreHoldRegistryStorageError('registry read failed', request.error));
      request.onsuccess = () => {
        try {
          const current = request.result === undefined ? null : request.result as unknown;
          if (current !== null && !isRegistryRecord(current)) throw new AttachmentRestoreHoldRegistryIntegrityError(current);
          output = mutate(current as AttachmentRestoreHoldRegistryRecord | null);
          if (output === null) return;
          const put = store.put(output);
          put.onerror = () => fail(new AttachmentRestoreHoldRegistryStorageError('registry put failed', put.error));
        } catch (error) {
          fail(error instanceof Error ? error : new AttachmentRestoreHoldRegistryStorageError('registry mutation failed', error));
        }
      };
    });
  }
  /**
   * Enumerates the owner's raw rows by primary key, not by a derived index.
   * Corrupted rows that cannot enter by_owner_created/by_owner_phase (for
   * example, a missing createdAt) must still be visible as malformed evidence.
   */
  private async readOwnerEntries(ownerUserId: string): Promise<OwnerEntry[]> {
    const db = await this.openDb();
    return await new Promise<OwnerEntry[]>((resolve, reject) => {
      let transaction: IDBTransaction;
      try { transaction = db.transaction(ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME, 'readonly'); }
      catch (error) { reject(new AttachmentRestoreHoldRegistryStorageError('registry list transaction failed', error)); return; }
      const store = transaction.objectStore(ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME);
      const prefix = `${ownerUserId}:`;
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
      const entries: OwnerEntry[] = [];
      let cursorRequest: IDBRequest<IDBCursorWithValue | null>;
      try { cursorRequest = store.openCursor(range); }
      catch (error) { reject(new AttachmentRestoreHoldRegistryStorageError('registry list cursor failed', error)); return; }
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (cursor === null) return;
        const key = String(cursor.primaryKey);
        // Guard against an owner id that is a prefix of another owner id.
        if (key.startsWith(prefix)) entries.push({ key, raw: cursor.value });
        cursor.continue();
      };
      cursorRequest.onerror = () => reject(new AttachmentRestoreHoldRegistryStorageError('registry list failed', cursorRequest.error));
      transaction.oncomplete = () => resolve(entries);
      transaction.onabort = () => reject(new AttachmentRestoreHoldRegistryStorageError('registry list aborted', transaction.error));
      transaction.onerror = () => undefined;
    });
  }
  private malformedFromEntry(ownerUserId: string, entry: OwnerEntry): AttachmentRestoreHoldRegistryMalformedEntry | null {
    if (isRegistryRecord(entry.raw) && entry.raw.ownerUserId === ownerUserId) return null;
    if (isPlainRecord(entry.raw) && typeof entry.raw['ownerUserId'] === 'string'
      && entry.raw['ownerUserId'] !== ownerUserId) return { key: entry.key, raw: null, reason: 'owner-mismatch' };
    return { key: entry.key, raw: entry.raw };
  }
  private async readImportedMalformed(ownerUserId: string): Promise<AttachmentRestoreHoldRegistryMalformedEntry[]> {
    const db = await this.openDb();
    const prefix = `${ownerUserId}\u0000`;
    return await new Promise<AttachmentRestoreHoldRegistryMalformedEntry[]>((resolve, reject) => {
      let transaction: IDBTransaction;
      try { transaction = db.transaction(ATTACHMENT_RESTORE_HOLD_REGISTRY_MALFORMED_STORE_NAME, 'readonly'); }
      catch (error) { reject(new AttachmentRestoreHoldRegistryStorageError('registry malformed read transaction failed', error)); return; }
      const entries: AttachmentRestoreHoldRegistryMalformedEntry[] = [];
      const request = transaction.objectStore(ATTACHMENT_RESTORE_HOLD_REGISTRY_MALFORMED_STORE_NAME)
        .openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor === null) return;
        const row = cursor.value as { sourceKey?: unknown; raw?: unknown; reason?: string };
        if (typeof row.sourceKey === 'string') entries.push({
          key: row.sourceKey, raw: row.raw,
          ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
        });
        cursor.continue();
      };
      request.onerror = () => reject(new AttachmentRestoreHoldRegistryStorageError('registry malformed read failed', request.error));
      transaction.oncomplete = () => resolve(entries);
      transaction.onabort = () => reject(new AttachmentRestoreHoldRegistryStorageError('registry malformed read aborted', transaction.error));
    });
  }
  private async putImportedMalformed(ownerUserId: string, entry: AttachmentRestoreHoldRegistryMalformedEntry): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      let transaction: IDBTransaction;
      try { transaction = db.transaction(ATTACHMENT_RESTORE_HOLD_REGISTRY_MALFORMED_STORE_NAME, 'readwrite'); }
      catch (error) { reject(new AttachmentRestoreHoldRegistryStorageError('registry malformed write transaction failed', error)); return; }
      const put = transaction.objectStore(ATTACHMENT_RESTORE_HOLD_REGISTRY_MALFORMED_STORE_NAME).put({
        key: `${ownerUserId}\u0000${entry.key}`, ownerUserId, sourceKey: entry.key, raw: entry.raw, reason: entry.reason, importedAt: this.now(),
      });
      put.onerror = () => reject(new AttachmentRestoreHoldRegistryStorageError('registry malformed put failed', put.error));
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(new AttachmentRestoreHoldRegistryStorageError('registry malformed write aborted', transaction.error));
    });
  }
}
