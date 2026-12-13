import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import {
  AttachmentRestoreHoldService,
  type AttachmentRestoreHoldAbandonInput,
  type AttachmentRestoreHoldReleaseInput,
  type AttachmentRestoreHoldReleaseResult,
  type AttachmentRestoreHoldEvidenceResult,
} from './attachment-restore-hold.service';
import {
  AttachmentRestoreHoldRegistryConflictError,
  AttachmentRestoreHoldRegistryIntegrityError,
  AttachmentRestoreHoldRegistryService,
} from './attachment-restore-hold-registry.service';
import type {
  AttachmentRestoreHoldRegistryListOptions,
  AttachmentRestoreHoldRegistryListResult,
  AttachmentRestoreHoldRegistryReconcileResult,
  AttachmentRestoreHoldRegistryRecord,
  AttachmentRestoreHoldRegistryReleaseInput,
  AttachmentRestoreHoldRegistryReleaseMode,
  AttachmentRestoreHoldRegistryReleaseResult,
  AttachmentRestoreHoldRegistryRearmInput,
  AttachmentRestoreHoldRegistryServerReleaseInput,
} from './attachment-restore-hold-registry.types';

/** Identity surface used to fence every await in a manual release. */
export interface AttachmentRestoreHoldReconcileAuthPort {
  currentUserId(): string | null;
  captureAuthIdentityFence(): string;
}

/** Narrow registry surface; the coordinator never edits digest evidence itself. */
export interface AttachmentRestoreHoldReleaseRegistryPort {
  find(ownerUserId: string, runId: string): Promise<AttachmentRestoreHoldRegistryRecord | null>;
  prepareRelease(input: {
    ownerUserId: string;
    runId: string;
    authFence: string;
    mode: AttachmentRestoreHoldRegistryReleaseMode;
    expectedDigest: string;
    expectedRevision: number;
  }): Promise<AttachmentRestoreHoldRegistryRecord>;
  recordRelease(input: AttachmentRestoreHoldRegistryReleaseInput): Promise<AttachmentRestoreHoldRegistryRecord>;
  list(ownerUserId: string, options?: AttachmentRestoreHoldRegistryListOptions): Promise<AttachmentRestoreHoldRegistryListResult>;
  reconcileLocal(ownerUserId: string): Promise<AttachmentRestoreHoldRegistryReconcileResult>;
  reconcileServerRelease(input: AttachmentRestoreHoldRegistryServerReleaseInput): Promise<AttachmentRestoreHoldRegistryRecord>;
  rearmReleaseAfterHolding(input: AttachmentRestoreHoldRegistryRearmInput): Promise<AttachmentRestoreHoldRegistryRecord>;
}

/** Explicit release calls only; no acquire, retry or digest adoption lives here. */
export interface AttachmentRestoreHoldReleasePort {
  releasePublished(input: AttachmentRestoreHoldReleaseInput): Promise<AttachmentRestoreHoldReleaseResult>;
  releaseAbandoned(input: AttachmentRestoreHoldAbandonInput): Promise<AttachmentRestoreHoldReleaseResult>;
  releaseSettled(input: AttachmentRestoreHoldReleaseInput): Promise<AttachmentRestoreHoldReleaseResult>;
  readRunEvidence(input: { ownerUserId: string; runId: string; authFence: string }): Promise<AttachmentRestoreHoldEvidenceResult>;
}

export interface AttachmentRestoreHoldReconcileRequest {
  ownerUserId: string;
  runId: string;
  mode: AttachmentRestoreHoldRegistryReleaseMode;
}

export type AttachmentRestoreHoldReconcileRefusal =
  | 'invalid-request'
  | 'owner-mismatch'
  | 'identity-changed'
  | 'registry-missing'
  | 'registry-integrity-error'
  | 'imported-evidence-read-only'
  | 'missing-expected-digest'
  | 'release-authority-missing'
  | 'abandon-evidence-missing'
  | 'release-intent-conflict'
  | 'release-intent-failed'
  | 'release-intent-not-pending'
  | 'release-inflight-conflict'
  | 'retry-not-authorized'
  | 'retry-intent-conflict';

type ReleasedServerResult = Extract<AttachmentRestoreHoldReleaseResult, { kind: 'released' | 'already-released' }>;
type HoldingServerResult = Exclude<AttachmentRestoreHoldReleaseResult, { kind: 'released' | 'already-released' }>;

/**
 * Outcome of one manual release attempt. `released` means both the server
 * receipt and the durable registry receipt exist; `unconfirmed` never does.
 */
export type AttachmentRestoreHoldReconcileOutcome =
  | { kind: 'released'; mode: AttachmentRestoreHoldRegistryReleaseMode; record: AttachmentRestoreHoldRegistryRecord; server: ReleasedServerResult }
  | { kind: 'held'; mode: AttachmentRestoreHoldRegistryReleaseMode; record: AttachmentRestoreHoldRegistryRecord; server: HoldingServerResult }
  | { kind: 'already-released'; record: AttachmentRestoreHoldRegistryRecord }
  | { kind: 'refused'; reason: AttachmentRestoreHoldReconcileRefusal }
  | { kind: 'unconfirmed'; mode: AttachmentRestoreHoldRegistryReleaseMode; server: AttachmentRestoreHoldReleaseResult | null;
      reason: 'identity-changed' | 'registry-write-failed' | 'registry-receipt-conflict' | 'release-call-failed';
      /** True only when the unknown/call-failure outcome is durably recorded. */
      persisted: boolean };

export type AttachmentRestoreHoldVerifyOutcome =
  | { kind: 'confirmed'; record: AttachmentRestoreHoldRegistryRecord }
  | { kind: 'holding' | 'unconfirmed' | 'refused'; reason: string };

/** Raised when a read-only surface is asked about a different or stale identity. */
export class AttachmentRestoreHoldReconcileIdentityError extends Error {
  constructor(readonly reason: 'owner-mismatch' | 'identity-changed') {
    super(`attachment restore hold reconciliation identity refused: ${reason}`);
    this.name = 'AttachmentRestoreHoldReconcileIdentityError';
  }
}

const RELEASE_MODES = new Set<AttachmentRestoreHoldRegistryReleaseMode>(['published', 'abandoned', 'settled']);
const TERMINAL_PHASES = new Set(['released', 'abandoned', 'settled']);

/**
 * Manual, user-triggered reconciliation of attachment restore holds.
 *
 * Every remote mutation is preceded by a durable `prepareRelease` intent and
 * fenced by the same owner/auth generation at each await. Stale, missing,
 * imported or ambiguous evidence is refused rather than retried with a new
 * digest. Nothing here runs on startup.
 */
@Injectable({ providedIn: 'root' })
export class AttachmentRestoreHoldReconciliationService {
  private readonly auth: AttachmentRestoreHoldReconcileAuthPort = inject(AuthService);
  private readonly registry: AttachmentRestoreHoldReleaseRegistryPort = inject(AttachmentRestoreHoldRegistryService);
  private readonly holds: AttachmentRestoreHoldReleasePort = inject(AttachmentRestoreHoldService);
  private readonly inflight = new Map<string, {
    mode: AttachmentRestoreHoldRegistryReleaseMode;
    promise: Promise<AttachmentRestoreHoldReconcileOutcome>;
  }>();

  /** Read-only view; never changes registry authority and never leaks another owner's holds. */
  async list(ownerUserId: string, options?: AttachmentRestoreHoldRegistryListOptions): Promise<AttachmentRestoreHoldRegistryListResult> {
    const fence = this.requireReadIdentity(ownerUserId);
    const result = await this.registry.list(ownerUserId, options);
    this.assertReadIdentity(ownerUserId, fence);
    return result;
  }

  /** Read-only single-run view; malformed records surface as integrity errors. */
  async inspect(ownerUserId: string, runId: string): Promise<AttachmentRestoreHoldRegistryRecord | null> {
    const fence = this.requireReadIdentity(ownerUserId);
    const record = await this.registry.find(ownerUserId, runId);
    this.assertReadIdentity(ownerUserId, fence);
    return record;
  }

  /** Read-only local counts for the manual release surface. */
  async reconcileLocal(ownerUserId: string): Promise<AttachmentRestoreHoldRegistryReconcileResult> {
    const fence = this.requireReadIdentity(ownerUserId);
    const result = await this.registry.reconcileLocal(ownerUserId);
    this.assertReadIdentity(ownerUserId, fence);
    return result;
  }

  /** Explicit readback only: never retries release or adopts an unknown digest. */
  async verifyServerRelease(ownerUserId: string, runId: string): Promise<AttachmentRestoreHoldVerifyOutcome> {
    const authFence = this.requireReadIdentity(ownerUserId);
    const record = await this.registry.find(ownerUserId, runId);
    this.assertReadIdentity(ownerUserId, authFence);
    if (!record || record.origin !== 'live' || !record.expectedDigest || !record.release
      || !['needs-review', 'release-pending'].includes(record.phase)
      || !['unknown', 'not-ready'].includes(record.release.result)) {
      return { kind: 'refused', reason: 'original-release-evidence-missing' };
    }
    const evidence = await this.holds.readRunEvidence({ ownerUserId, runId, authFence });
    this.assertReadIdentity(ownerUserId, authFence);
    if (evidence.kind !== 'evidence') return { kind: 'unconfirmed', reason: evidence.kind };
    if (evidence.payloadDigest !== record.expectedDigest || evidence.objectCount !== record.objectCount) {
      return { kind: 'unconfirmed', reason: 'server-evidence-mismatch' };
    }
    if (evidence.state === 'holding') return { kind: 'holding', reason: 'server-still-holding' };
    if (!evidence.releasedAt || evidence.releasedReason !== record.release.mode) {
      return { kind: 'unconfirmed', reason: 'server-release-mode-mismatch' };
    }
    try {
      const updated = await this.registry.reconcileServerRelease({ ownerUserId, runId, authFence,
        expectedRevision: record.revision, expectedDigest: record.expectedDigest, mode: record.release.mode,
        result: { kind: 'already-released', runId, payloadDigest: evidence.payloadDigest,
          objectCount: evidence.objectCount, releasedAt: evidence.releasedAt, mode: evidence.releasedReason } });
      this.assertReadIdentity(ownerUserId, authFence);
      return updated.serverState === 'released' && TERMINAL_PHASES.has(updated.phase)
        ? { kind: 'confirmed', record: updated }
        : { kind: 'unconfirmed', reason: 'registry-receipt-conflict' };
    } catch (error) {
      this.assertReadIdentity(ownerUserId, authFence);
      return { kind: 'unconfirmed', reason: error instanceof AttachmentRestoreHoldRegistryConflictError
        ? 'registry-receipt-conflict' : 'registry-write-failed' };
    }
  }

  /**
   * Retry only an abandoned intent whose latest local receipt is uncertain and
   * whose fresh server read proves the same run, digest and object count are
   * still holding. This never re-arms a different mode or adopts evidence.
   */
  async retryAbandonedAfterHolding(ownerUserId: string, runId: string): Promise<AttachmentRestoreHoldReconcileOutcome> {
    const authFence = this.requireReadIdentity(ownerUserId);
    const record = await this.registry.find(ownerUserId, runId);
    this.assertReadIdentity(ownerUserId, authFence);
    if (!record || !isRetryableAbandoned(record)) return refused('retry-not-authorized');

    const evidence = await this.holds.readRunEvidence({ ownerUserId, runId, authFence });
    this.assertReadIdentity(ownerUserId, authFence);
    if (!matchesAbandonedHolding(record, runId, evidence)) return refused('retry-not-authorized');
    if (evidence.state === 'released') {
      if (!evidence.releasedAt || evidence.releasedReason !== 'abandoned') return refused('retry-not-authorized');
      try {
        const updated = await this.registry.reconcileServerRelease({ ownerUserId, runId, authFence,
          expectedRevision: record.revision, expectedDigest: record.expectedDigest, mode: 'abandoned',
          result: { kind: 'already-released', runId, payloadDigest: evidence.payloadDigest,
            objectCount: evidence.objectCount, releasedAt: evidence.releasedAt, mode: 'abandoned' } });
        this.assertReadIdentity(ownerUserId, authFence);
        return { kind: 'already-released', record: updated };
      } catch (error) {
        this.assertReadIdentity(ownerUserId, authFence);
        return refused(error instanceof AttachmentRestoreHoldRegistryConflictError
          ? 'retry-intent-conflict' : 'retry-not-authorized');
      }
    }

    try {
      const rearmed = await this.registry.rearmReleaseAfterHolding({ ownerUserId, runId, authFence,
        expectedRevision: record.revision, expectedDigest: record.expectedDigest, mode: 'abandoned',
        observed: { state: 'holding', runId, payloadDigest: evidence.payloadDigest.toLowerCase(),
          objectCount: evidence.objectCount } });
      this.assertReadIdentity(ownerUserId, authFence);
      if (rearmed.phase !== 'abandon-pending') return refused('retry-intent-conflict');
    } catch (error) {
      this.assertReadIdentity(ownerUserId, authFence);
      return refused(error instanceof AttachmentRestoreHoldRegistryConflictError
        ? 'retry-intent-conflict' : 'retry-not-authorized');
    }
    return await this.release({ ownerUserId, runId, mode: 'abandoned' });
  }

  /**
   * One release per owner/run/auth-generation; repeat clicks on the same mode
   * join the in-flight attempt, while a different mode is refused rather than
   * sharing or racing the same run.
   */
  release(input: AttachmentRestoreHoldReconcileRequest): Promise<AttachmentRestoreHoldReconcileOutcome> {
    if (!isValidRequest(input)) return Promise.resolve({ kind: 'refused', reason: 'invalid-request' });
    const owner = this.auth.currentUserId();
    if (!owner || owner !== input.ownerUserId) return Promise.resolve(refused('owner-mismatch'));
    const identity = { ownerUserId: owner, authFence: this.auth.captureAuthIdentityFence() };
    const key = `${owner}\u0000${input.runId}\u0000${identity.authFence}`;
    const existing = this.inflight.get(key);
    if (existing) {
      return existing.mode === input.mode ? existing.promise : Promise.resolve(refused('release-inflight-conflict'));
    }
    const tracked: Promise<AttachmentRestoreHoldReconcileOutcome> = this.runRelease(input, identity)
      .finally(() => { if (this.inflight.get(key)?.promise === tracked) this.inflight.delete(key); });
    this.inflight.set(key, { mode: input.mode, promise: tracked });
    return tracked;
  }

  private async runRelease(
    input: AttachmentRestoreHoldReconcileRequest,
    identity: { ownerUserId: string; authFence: string },
  ): Promise<AttachmentRestoreHoldReconcileOutcome> {
    if (!this.identityCurrent(identity)) return refused('identity-changed');

    const record = await this.readRecord(identity.ownerUserId, input.runId);
    if (typeof record === 'string') return refused(record);
    // Re-check before any branch, including the terminal short-circuit.
    if (!this.identityCurrent(identity)) return refused('identity-changed');
    if (record.origin !== 'live') return refused('imported-evidence-read-only');
    if (record.serverState === 'released' || TERMINAL_PHASES.has(record.phase)) return { kind: 'already-released', record };
    if (!record.expectedDigest) return refused('missing-expected-digest');
    if (input.mode === 'abandoned') {
      if (!record.abandonEvidence) return refused('abandon-evidence-missing');
    } else if (!hasLocalCompletion(record)) {
      return refused('release-authority-missing');
    }
    if (!this.identityCurrent(identity)) return refused('identity-changed');

    const prepared = await this.prepare(identity, input, record.expectedDigest, record.revision);
    if (typeof prepared === 'string') return refused(prepared);
    if (!this.identityCurrent(identity)) return refused('identity-changed');

    const call = await this.callRelease(identity, input, prepared);
    if (call.kind === 'failed') {
      if (!this.identityCurrent(identity)) {
        return { kind: 'unconfirmed', mode: input.mode, server: null, reason: 'identity-changed', persisted: false };
      }
      // The RPC may have committed: durably record an unknown outcome so a
      // blind retry cannot start from a clean release-pending state.
      const persisted = await this.persistUnknownOutcome(identity, input, prepared);
      return { kind: 'unconfirmed', mode: input.mode, server: null,
        reason: this.identityCurrent(identity) ? 'release-call-failed' : 'identity-changed', persisted };
    }
    const server = call.result;
    if (!this.identityCurrent(identity)) {
      return { kind: 'unconfirmed', mode: input.mode, server: null, reason: 'identity-changed', persisted: false };
    }

    return await this.persistReleaseReceipt(identity, input, prepared, server);
  }

  private async persistReleaseReceipt(
    identity: { ownerUserId: string; authFence: string },
    input: AttachmentRestoreHoldReconcileRequest,
    prepared: AttachmentRestoreHoldRegistryRecord,
    server: AttachmentRestoreHoldReleaseResult,
  ): Promise<AttachmentRestoreHoldReconcileOutcome> {
    let updated: AttachmentRestoreHoldRegistryRecord;
    try {
      updated = await this.registry.recordRelease({
        ownerUserId: identity.ownerUserId, runId: input.runId, authFence: identity.authFence,
        mode: input.mode, result: toRegistryReleaseResult(server), expectedRevision: prepared.revision,
      });
    } catch {
      return this.identityCurrent(identity)
        ? { kind: 'unconfirmed', mode: input.mode, server, reason: 'registry-write-failed', persisted: false }
        : { kind: 'unconfirmed', mode: input.mode, server: null, reason: 'identity-changed', persisted: false };
    }
    if (!this.identityCurrent(identity)) {
      return { kind: 'unconfirmed', mode: input.mode, server: null, reason: 'identity-changed', persisted: true };
    }
    if (isReleased(server) && !matchesReleasedReceipt(updated, prepared, input.mode, server)) {
      return { kind: 'unconfirmed', mode: input.mode, server, reason: 'registry-receipt-conflict', persisted: true };
    }
    return isReleased(server)
      ? { kind: 'released', mode: input.mode, record: updated, server }
      : { kind: 'held', mode: input.mode, record: updated, server };
  }

  /** Returns the record, or a refusal reason string when it cannot be trusted. */
  private async readRecord(owner: string, runId: string): Promise<AttachmentRestoreHoldRegistryRecord | AttachmentRestoreHoldReconcileRefusal> {
    try {
      const record = await this.registry.find(owner, runId);
      return record ?? 'registry-missing';
    } catch (error) {
      if (error instanceof AttachmentRestoreHoldRegistryIntegrityError) return 'registry-integrity-error';
      throw error;
    }
  }

  /** Durable intent before any remote mutation; failures never fall through to RPC. */
  private async prepare(
    identity: { ownerUserId: string; authFence: string },
    input: AttachmentRestoreHoldReconcileRequest,
    expectedDigest: string,
    expectedRevision: number,
  ): Promise<AttachmentRestoreHoldRegistryRecord | AttachmentRestoreHoldReconcileRefusal> {
    try {
      const prepared = await this.registry.prepareRelease({
        ownerUserId: identity.ownerUserId, runId: input.runId, authFence: identity.authFence,
        mode: input.mode, expectedDigest, expectedRevision,
      });
      if (prepared.phase !== 'release-pending' || prepared.expectedDigest !== expectedDigest) return 'release-intent-not-pending';
      return prepared;
    } catch (error) {
      return error instanceof AttachmentRestoreHoldRegistryConflictError ? 'release-intent-conflict' : 'release-intent-failed';
    }
  }

  /** A thrown call yields a failed call; the unknown outcome is persisted, never a success receipt. */
  private async callRelease(
    identity: { ownerUserId: string; authFence: string },
    input: AttachmentRestoreHoldReconcileRequest,
    prepared: AttachmentRestoreHoldRegistryRecord,
  ): Promise<{ kind: 'result'; result: AttachmentRestoreHoldReleaseResult } | { kind: 'failed' }> {
    const base: AttachmentRestoreHoldReleaseInput = {
      ownerUserId: identity.ownerUserId, runId: input.runId,
      authFence: identity.authFence, expectedDigest: prepared.expectedDigest as string,
    };
    try {
      if (input.mode === 'published') return { kind: 'result', result: await this.holds.releasePublished(base) };
      if (input.mode === 'settled') return { kind: 'result', result: await this.holds.releaseSettled(base) };
      const evidence = {
        kind: prepared.abandonEvidence as 'rollback-complete' | 'restore-never-started',
        ownerUserId: identity.ownerUserId, runId: input.runId, payloadDigest: base.expectedDigest,
      };
      return { kind: 'result', result: await this.holds.releaseAbandoned({ ...base, evidence }) };
    } catch {
      return { kind: 'failed' };
    }
  }

  /** Records that a thrown RPC may have committed; failure is reported, never swallowed. */
  private async persistUnknownOutcome(
    identity: { ownerUserId: string; authFence: string },
    input: AttachmentRestoreHoldReconcileRequest,
    prepared: AttachmentRestoreHoldRegistryRecord,
  ): Promise<boolean> {
    try {
      await this.registry.recordRelease({
        ownerUserId: identity.ownerUserId, runId: input.runId, authFence: identity.authFence,
        mode: input.mode, expectedRevision: prepared.revision,
        result: { kind: 'unknown', runId: input.runId, reason: 'release-call-failed', mayHaveCommitted: true },
      });
      return true;
    } catch {
      return false;
    }
  }

  private requireReadIdentity(ownerUserId: string): string {
    const owner = this.auth.currentUserId();
    if (!owner || owner !== ownerUserId) throw new AttachmentRestoreHoldReconcileIdentityError('owner-mismatch');
    return this.auth.captureAuthIdentityFence();
  }

  private assertReadIdentity(ownerUserId: string, fence: string): void {
    if (this.auth.currentUserId() !== ownerUserId || this.auth.captureAuthIdentityFence() !== fence) {
      throw new AttachmentRestoreHoldReconcileIdentityError('identity-changed');
    }
  }

  private identityCurrent(identity: { ownerUserId: string; authFence: string }): boolean {
    return this.auth.currentUserId() === identity.ownerUserId
      && this.auth.captureAuthIdentityFence() === identity.authFence;
  }
}

function isValidRequest(input: AttachmentRestoreHoldReconcileRequest): boolean {
  return typeof input === 'object' && input !== null
    && typeof input.ownerUserId === 'string' && input.ownerUserId.trim().length > 0
    && typeof input.runId === 'string' && input.runId.trim().length > 0
    && RELEASE_MODES.has(input.mode);
}

type RetryableAbandonedRecord = AttachmentRestoreHoldRegistryRecord & {
  expectedDigest: string;
  objectCount: number;
  abandonEvidence: NonNullable<AttachmentRestoreHoldRegistryRecord['abandonEvidence']>;
};
type HoldingEvidence = Extract<AttachmentRestoreHoldEvidenceResult, { kind: 'evidence' }>;

/** The only local state this retry may re-arm: uncertain abandoned with rollback proof. */
function isRetryableAbandoned(record: AttachmentRestoreHoldRegistryRecord): record is RetryableAbandonedRecord {
  return record.origin === 'live' && record.expectedDigest !== null && record.objectCount !== null
    && record.abandonEvidence !== null
    && (record.phase === 'needs-review' || record.phase === 'release-pending')
    && record.release?.mode === 'abandoned'
    && (record.release.result === 'unknown' || record.release.result === 'not-ready');
}

/** A retry needs fresh evidence for the same run, digest and count. */
function matchesAbandonedHolding(
  record: AttachmentRestoreHoldRegistryRecord,
  runId: string,
  evidence: AttachmentRestoreHoldEvidenceResult,
): evidence is HoldingEvidence {
  return evidence.kind === 'evidence'
    && evidence.runId === runId
    && record.expectedDigest !== null
    && evidence.payloadDigest.toLowerCase() === record.expectedDigest.toLowerCase()
    && evidence.objectCount === record.objectCount;
}

function hasLocalCompletion(record: AttachmentRestoreHoldRegistryRecord): boolean {
  return record.history.some(entry => entry.code === 'restore-completed');
}

/** null counts mean "not measured"; the registry receipt uses undefined for that. */
function toRegistryReleaseResult(result: AttachmentRestoreHoldReleaseResult): AttachmentRestoreHoldRegistryReleaseResult {
  if (result.kind !== 'not-ready') return result;
  return { ...result, activeCount: result.activeCount ?? undefined, deletedCount: result.deletedCount ?? undefined };
}

function isReleased(result: AttachmentRestoreHoldReleaseResult): result is ReleasedServerResult {
  return result.kind === 'released' || result.kind === 'already-released';
}

function refused(reason: AttachmentRestoreHoldReconcileRefusal): AttachmentRestoreHoldReconcileOutcome {
  return { kind: 'refused', reason };
}
/** A server success is not enough when durable validation retained a conflict. */
function matchesReleasedReceipt(
  record: AttachmentRestoreHoldRegistryRecord,
  prepared: AttachmentRestoreHoldRegistryRecord,
  mode: AttachmentRestoreHoldRegistryReleaseMode,
  server: ReleasedServerResult,
): boolean {
  const phase = mode === 'published' ? 'released' : mode;
  return record.ownerUserId === prepared.ownerUserId && record.runId === prepared.runId
    && record.phase === phase && record.serverState === 'released'
    && record.expectedDigest === prepared.expectedDigest
    && server.payloadDigest.toLowerCase() === prepared.expectedDigest
    && record.release?.mode === mode && server.mode === mode
    && record.release.result === server.kind && record.release.releasedAt === server.releasedAt
    && record.release.objectCount === server.objectCount;
}
