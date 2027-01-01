import { Injectable, Injector, inject } from '@angular/core';
import { DockCloudSyncService } from './dock-cloud-sync.service';
import { FocusConsoleSyncService } from '../core-bridge';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { ClockSyncService } from './clock-sync.service';
import { LoggerService } from './logger.service';
import { TIMEOUT_CONFIG } from '../config/timeout.config';
import { withTimeout } from '../utils/timeout';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from './action-queue.types';
import type { FocusSessionRecord } from '../models/parking-dock';
import {
  buildFocusConflictSupersededAttemptReason,
  isFocusConflictSupersededAttemptDeadLetter,
  focusRecoveryComparisonSignature,
  isLegacyFocusConflictRecoveryAction,
  isEquivalentFocusConflictRecoveryAction,
  isPayloadBoundFocusConflictRecoveryAction,
  isRecoverableFocusConflict,
  isValidFocusConflictEvidence,
  isValidFocusConflictLocalReplacement,
  payloadBoundFocusConflictReplacementOperationId,
  type FocusConflictArchive,
  type FocusConflictLocalReplacement,
} from './focus-conflict-archive.helpers';

export type FocusConflictRecoveryDecision = 'keep-remote' | 'apply-local';

export type FocusConflictRecoveryResult =
  | {
    status: 'resolved';
    decision: 'keep-remote-preserve-local' | 'apply-local-as-new-operation';
    /** The decision is durable; live projection and delivery require separate proof. */
    projection: 'remote-applied' | 'remote-deferred' | 'local-queued';
    archive: FocusConflictArchive;
    deadLetters: DeadLetterItem[];
    replacement?: { actionId: string; operationId: string };
    supersededAttempts?: DeadLetterItem[];
  }
  | {
    status:
      | 'owner-stale'
      | 'source-missing'
      | 'remote-unavailable'
      | 'remote-missing'
      | 'comparison-stale'
      | 'pending-operation-exists'
      | 'queued-action-unverified'
      | 'queue-storage-failed'
      | 'invalid-evidence'
      | 'identity-conflict'
      | 'replacement-missing'
      | 'storage-failed';
    /** Machine-readable stage for an unfrozen caller and diagnostics; never a success claim. */
    stage?: string;
  };

export interface FocusConflictComparison {
  status: 'ready';
  ownerUserId: string;
  authFence: string;
  item: DeadLetterItem;
  remote: FocusSessionRecord;
}

type RecoveryFailure = Exclude<FocusConflictRecoveryResult, { status: 'resolved' }>;

type PendingRecoveryClassification =
  | { kind: 'none' }
  | { kind: 'payload-bound'; action: QueuedAction }
  | { kind: 'equivalent'; actions: QueuedAction[] }
  | { kind: 'blocked'; actions: QueuedAction[] };

type VerifiedRemoteEvidence =
  | { ok: true; value: FocusSessionRecord }
  | { ok: false; result: RecoveryFailure };

/** Persisted JSON representation used for new recovery identities and durable readback. */
function toPersistedFocusRecoveryPayload(value: unknown): FocusSessionPayload | null {
  const signature = focusRecoveryComparisonSignature(value);
  if (signature === null) return null;
  try {
    const parsed: unknown = JSON.parse(signature);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as FocusSessionPayload
      : null;
  } catch {
    // eslint-disable-next-line no-restricted-syntax -- malformed canonical payloads fail closed; raw evidence is retained.
    return null;
  }
}

function haveEquivalentFocusRecoveryPayloads(left: unknown, right: unknown): boolean {
  const leftSignature = focusRecoveryComparisonSignature(left);
  return leftSignature !== null && leftSignature === focusRecoveryComparisonSignature(right);
}

@Injectable({ providedIn: 'root' })
export class FocusConflictRecoveryService {
  private readonly actionQueue = inject(ActionQueueService);
  private readonly injector = inject(Injector);
  private readonly focusConsoleSync = inject(FocusConsoleSyncService);
  private readonly clockSync = inject(ClockSyncService);
  private readonly authService = inject(AuthService);
  private readonly logger = inject(LoggerService).category('FocusConflictRecovery');
  /** Inspection reads both sides without a writer lease, enqueue, or archive. */
  async inspectRemoteFocusConflict(observed: DeadLetterItem): Promise<FocusConflictComparison | RecoveryFailure> {
    const ownerUserId = this.authService.currentUserId();
    const authFence = this.authService.captureAuthIdentityFence();
    const isCurrent = () => ownerUserId === this.authService.currentUserId()
      && authFence === this.authService.captureAuthIdentityFence();
    if (!ownerUserId) return { status: 'owner-stale' };
    const source = await this.readSource(observed.action.id, observed, isCurrent);
    if (source.status !== 'ready') return source;
    const remote = await this.readRemoteEvidence(ownerUserId, source.item, isCurrent);
    if (!remote.ok) return remote.result;
    return { status: 'ready', ownerUserId, authFence, item: source.item, remote: structuredClone(remote.value) };
  }

  private async readSource(
    itemId: string, observed: DeadLetterItem | undefined, isCurrent: () => boolean,
  ): Promise<{ status: 'ready'; item: DeadLetterItem } | RecoveryFailure> {
    if (!isCurrent()) return { status: 'owner-stale' };
    const durable = await this.actionQueue.storage.readDeadLetterForRecovery(itemId, observed);
    if (!isCurrent()) return { status: 'owner-stale' };
    if (durable.status !== 'ready') {
      return durable.status === 'ambiguous'
        ? { status: 'identity-conflict' }
        : durable.status === 'storage-unavailable'
          ? { status: 'storage-failed' }
          : { status: 'source-missing' };
    }
    if (!isRecoverableFocusConflict(durable.item)) return { status: 'invalid-evidence' };
    return { status: 'ready', item: structuredClone(durable.item) };
  }


  /**
   * Explicitly resolve a retained remote-newer Focus conflict.
   *
   * - keep-remote: read the exact remote row and archive the original op/payload + remote evidence.
   * - apply-local: ensure one exact, payload-bound replacement operation with an LWW timestamp
   *   newer than the observed remote row is durably pending; only then archive the original
   *   op/payload + remote evidence and trigger processing.
   * - legacy deterministic replacements are preserved as durable evidence before an explicit
   *   continuation, because their operation ID is not payload-bound and must never be ACKed by
   *   receipt alone.
   */
  async recoverRemoteFocusConflict(
    itemId: string,
    observed?: DeadLetterItem,
    decision: FocusConflictRecoveryDecision = 'keep-remote',
    comparison?: FocusConflictComparison,
  ): Promise<FocusConflictRecoveryResult> {
    const ownerUserId = this.authService.currentUserId();
    const ownerFence = this.authService.captureAuthIdentityFence();
    const isOwnerCurrent = (): boolean => !!ownerUserId
      && ownerUserId === this.authService.currentUserId()
      && ownerFence === this.authService.captureAuthIdentityFence();
    if (!ownerUserId || (comparison && (comparison.ownerUserId !== ownerUserId || comparison.authFence !== ownerFence))) {
      return { status: 'owner-stale' };
    }
    const source = await this.readSource(itemId, observed, isOwnerCurrent);
    if (source.status !== 'ready') return source;
    const { item } = source;
    if (comparison && !haveEquivalentFocusRecoveryPayloads(comparison.item, item)) return { status: 'comparison-stale' };
    const owner = ownerUserId;
    const pending = await this.actionQueue.storage.readPendingActionsForRecovery(owner);
    if (!isOwnerCurrent()) return { status: 'owner-stale' };
    if (!pending) return { status: 'queue-storage-failed', stage: 'pending-read-failed' };

    const initial = this.classifyPendingRecovery(item, owner, pending);
    if (initial.kind === 'blocked') return { status: 'pending-operation-exists' };
    if (decision === 'keep-remote' && initial.kind === 'payload-bound') {
      return { status: 'pending-operation-exists' };
    }

    // A pending recovery attempt may be consumed while the remote read is in flight.
    // Hold the cross-tab writer lease before that read whenever a candidate already exists.
    if (initial.kind === 'equivalent' || initial.kind === 'payload-bound') {
      const result = await this.runOwnedRecoveryTransaction(owner, isOwnerCurrent, async isCurrent => {
        const remote = await this.readRemoteEvidence(owner, item, isCurrent, comparison);
        if (!remote.ok) return remote.result;
        return this.resolveRecoveryWithRemote(item, itemId, owner, decision, remote.value, isCurrent);
      });
      return this.completeRecovery(result, isOwnerCurrent);
    }

    const remote = await this.readRemoteEvidence(owner, item, isOwnerCurrent, comparison);
    if (!remote.ok) return remote.result;
    const result = await this.runOwnedRecoveryTransaction(owner, isOwnerCurrent, isCurrent =>
      this.resolveRecoveryWithRemote(item, itemId, owner, decision, remote.value, isCurrent));
    return this.completeRecovery(result, isOwnerCurrent);
  }

  /** The in-memory barrier and writer lease have been released. Keep the auth fence. */
  private async completeRecovery(
    result: FocusConflictRecoveryResult, isCurrent: () => boolean,
  ): Promise<FocusConflictRecoveryResult> {
    if (!isCurrent()) return { status: 'owner-stale' };
    if (result.status !== 'resolved') return result;
    if (result.decision === 'apply-local-as-new-operation') {
      this.actionQueue.storage.requestQueueProcessing('focus-conflict-local-recovery');
      return result;
    }
    try {
      const { ownerUserId, item } = result.archive;
      const projection = await this.injector.get(DockCloudSyncService, null)?.reconcileKeptRemoteFocus(
        ownerUserId, item.action.entityId, item.action.operationId, isCurrent,
      );
      if (!isCurrent()) return { status: 'owner-stale' };
      if (projection === 'remote-applied') return { ...result, projection };
    } catch {
      // A failed live read must not replay a committed decision or claim it was applied.
      this.logger.warn('Focus archive saved; foreground refresh deferred');
    }
    return isCurrent() ? result : { status: 'owner-stale' };
  }

  private async readRemoteEvidence(
    ownerUserId: string,
    item: DeadLetterItem,
    isCurrent: () => boolean,
    comparison?: FocusConflictComparison,
  ): Promise<VerifiedRemoteEvidence> {
    const sessionId = item.action.entityId;
    let remote: Awaited<ReturnType<FocusConsoleSyncService['readFocusSessionById']>>;
    try {
      remote = await withTimeout(this.focusConsoleSync.readFocusSessionById(ownerUserId, sessionId), {
        timeout: TIMEOUT_CONFIG.STANDARD, timeoutMessage: 'Focus conflict read timed out',
      });
    } catch (error) {
      this.logger.warn('Focus remote evidence read failed; source retained', {
        entityId: sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, result: { status: isCurrent() ? 'remote-unavailable' : 'owner-stale' } };
    }
    if (!isCurrent()) return { ok: false, result: { status: 'owner-stale' } };
    if (!remote.ok) return { ok: false, result: { status: 'remote-unavailable' } };
    if (!remote.value) return { ok: false, result: { status: 'remote-missing' } };
    const sourceRecord = (item.action.payload as FocusSessionPayload).record;
    const wrongSession = (record: FocusSessionRecord | undefined) => {
      const nested = record?.snapshot?.session?.focusSessionId;
      return nested !== undefined && nested !== sessionId;
    };
    if (wrongSession(sourceRecord) || wrongSession(remote.value)
      || !isValidFocusConflictEvidence(ownerUserId, item, { record: remote.value, readAt: new Date().toISOString() })) {
      return { ok: false, result: { status: 'invalid-evidence' } };
    }
    if (comparison && !haveEquivalentFocusRecoveryPayloads(comparison.remote, remote.value)) {
      return { ok: false, result: { status: 'comparison-stale' } };
    }
    return { ok: true, value: remote.value };
  }

  private async runOwnedRecoveryTransaction(
    ownerUserId: string,
    isOwnerCurrent: () => boolean,
    operation: (isCurrent: () => boolean) => Promise<FocusConflictRecoveryResult>,
  ): Promise<FocusConflictRecoveryResult> {
    const run = await this.actionQueue.runWithRecoveryWriterLease(ownerUserId, async scope => {
      if (!isOwnerCurrent() || !scope.isCurrent()) return { status: 'owner-stale' as const };
      const releaseBarrier = this.actionQueue.storage.beginRecoveryProcessingBarrier(ownerUserId);
      if (!releaseBarrier) {
        return { status: 'queue-storage-failed' as const, stage: 'recovery-barrier-unavailable' };
      }
      try {
        return await operation(() => isOwnerCurrent() && scope.isCurrent());
      } finally {
        releaseBarrier();
      }
    });
    if (run.status === 'completed') return run.value;
    if (run.status === 'owner-stale' || !isOwnerCurrent()) return { status: 'owner-stale' };
    return { status: 'queue-storage-failed', stage: 'writer-lease-unavailable' };
  }

  private async resolveRecoveryWithRemote(
    item: DeadLetterItem,
    itemId: string,
    ownerUserId: string,
    decision: FocusConflictRecoveryDecision,
    remote: FocusSessionRecord,
    isCurrent: () => boolean,
  ): Promise<FocusConflictRecoveryResult> {
    if (!isCurrent()) return { status: 'owner-stale' };
    const pendingNow = await this.actionQueue.storage.readPendingActionsForRecovery(ownerUserId);
    if (!isCurrent()) return { status: 'owner-stale' };
    if (!pendingNow) return { status: 'queue-storage-failed', stage: 'pending-read-failed' };

    const classification = this.classifyPendingRecovery(item, ownerUserId, pendingNow);
    if (classification.kind === 'blocked') return { status: 'pending-operation-exists' };
    const superseded = this.collectSupersededAttempts(item, ownerUserId);

    if (decision === 'keep-remote') {
      if (classification.kind === 'payload-bound') return { status: 'pending-operation-exists' };
      if (classification.kind === 'equivalent') {
        for (const action of classification.actions) {
          const preserved = await this.preserveLegacyAttempt(item, action, isCurrent);
          if (preserved.status !== 'preserved') return preserved.result;
          superseded.push(preserved.deadLetter);
        }
      }
      return this.archiveKeepRemote(item, itemId, remote, superseded, isCurrent);
    }

    if (classification.kind === 'payload-bound') {
      const replacement = this.replacementFromPending(item, classification.action);
      const evidence = { record: remote, readAt: new Date().toISOString() };
      if (!isValidFocusConflictLocalReplacement(ownerUserId, item, evidence, replacement)) {
        return { status: 'pending-operation-exists' };
      }
      return this.archiveApplyLocal(
        item, itemId, ownerUserId, remote, replacement, classification.action.id, superseded, isCurrent,
      );
    }

    let minimumTimestamp = 0;
    if (classification.kind === 'equivalent') {
      for (const action of classification.actions) {
        const preserved = await this.preserveLegacyAttempt(item, action, isCurrent);
        if (preserved.status !== 'preserved') return preserved.result;
        superseded.push(preserved.deadLetter);
        minimumTimestamp = Math.max(minimumTimestamp, this.payloadRecency(action.payload));
      }
    }

    const replacement = this.buildLocalReplacement(item, ownerUserId, remote, minimumTimestamp);
    if (!replacement) return { status: 'invalid-evidence' };
    if (!isCurrent()) return { status: 'owner-stale' };
    const replacementActionId = await this.actionQueue.enqueueDurablyForOwner(ownerUserId, {
      type: 'update',
      entityType: 'focus-session',
      entityId: item.action.entityId,
      payload: replacement.payload,
      operationId: replacement.operationId,
      priority: 'critical',
    }, { deferProcessing: true });
    if (!replacementActionId) {
      return { status: isCurrent() ? 'queue-storage-failed' : 'owner-stale', stage: 'replacement-enqueue-failed' };
    }
    return this.archiveApplyLocal(
      item, itemId, ownerUserId, remote, replacement, replacementActionId, superseded, isCurrent,
    );
  }

  private async archiveKeepRemote(
    item: DeadLetterItem,
    itemId: string,
    remote: FocusSessionRecord,
    supersededAttempts: DeadLetterItem[],
    isCurrent: () => boolean,
  ): Promise<FocusConflictRecoveryResult> {
    const uniqueSuperseded = this.deduplicateItems(supersededAttempts);
    const result = await this.actionQueue.storage.archiveRemoteFocusConflict(itemId, {
      record: remote,
      readAt: new Date().toISOString(),
    }, {
      observed: item,
      ...(uniqueSuperseded.length > 0 ? { supersededAttempts: uniqueSuperseded } : {}),
      isCurrent,
    });
    if (!isCurrent()) return { status: 'owner-stale' };
    if (result.status === 'archived' || result.status === 'already-archived') {
      return {
        projection: 'remote-deferred',
        status: 'resolved',
        decision: 'keep-remote-preserve-local',
        archive: result.archive,
        deadLetters: result.deadLetters,
        ...(uniqueSuperseded.length > 0 ? { supersededAttempts: uniqueSuperseded } : {}),
      };
    }
    return result.status === 'rejected'
      ? { status: result.reason }
      : { status: result.status };
  }

  private async archiveApplyLocal(
    item: DeadLetterItem,
    itemId: string,
    ownerUserId: string,
    remote: FocusSessionRecord,
    replacement: FocusConflictLocalReplacement,
    replacementActionId: string,
    supersededAttempts: DeadLetterItem[],
    isCurrent: () => boolean,
  ): Promise<FocusConflictRecoveryResult> {
    if (!isCurrent()) return { status: 'owner-stale' };
    const persistedPending = await this.actionQueue.storage.readPendingActionsForRecovery(ownerUserId);
    if (!isCurrent()) return { status: 'owner-stale' };
    if (!persistedPending) return { status: 'queue-storage-failed', stage: 'replacement-readback-failed' };
    if (!this.findExactRecoveryReplacement(
      item, ownerUserId, persistedPending, replacementActionId, replacement,
    )) {
      return { status: 'queued-action-unverified' };
    }
    const uniqueSuperseded = this.deduplicateItems(supersededAttempts);
    const result = await this.actionQueue.storage.archiveRemoteFocusConflict(itemId, {
      record: remote,
      readAt: new Date().toISOString(),
    }, {
      observed: item,
      replacement,
      ...(uniqueSuperseded.length > 0 ? { supersededAttempts: uniqueSuperseded } : {}),
      isCurrent,
    });
    if (!isCurrent()) return { status: 'owner-stale' };
    if (result.status !== 'archived' && result.status !== 'already-archived') {
      return result.status === 'rejected'
        ? { status: result.reason }
        : { status: result.status };
    }
    return {
      status: 'resolved',
      decision: 'apply-local-as-new-operation',
      projection: 'local-queued',
      archive: result.archive,
      deadLetters: result.deadLetters,
      replacement: { actionId: replacementActionId, operationId: replacement.operationId },
      ...(uniqueSuperseded.length > 0 ? { supersededAttempts: uniqueSuperseded } : {}),
    };
  }

  private replacementFromPending(
    item: DeadLetterItem,
    action: QueuedAction,
  ): FocusConflictLocalReplacement {
    return {
      kind: 'apply-local-as-new-operation',
      operationId: action.operationId,
      payload: structuredClone(action.payload as FocusSessionPayload),
      createdAt: new Date(action.localCommittedAt ?? action.timestamp ?? Date.now()).toISOString(),
    };
  }

  private buildLocalReplacement(
    item: DeadLetterItem,
    ownerUserId: string,
    remote: FocusSessionRecord,
    minimumTimestamp = 0,
  ): FocusConflictLocalReplacement | null {
    const payload = toPersistedFocusRecoveryPayload(item.action.payload);
    if (!payload?.record?.snapshot || payload.sourceUserId !== ownerUserId) return null;
    const remoteMax = Math.max(Date.parse(remote.snapshot.savedAt), Date.parse(remote.updatedAt));
    const floor = Math.max(
      Number.isFinite(remoteMax) ? remoteMax : 0,
      Number.isFinite(minimumTimestamp) ? minimumTimestamp : 0,
      this.payloadRecency(payload),
    );
    const timestamp = Math.max(this.clockSync.getEstimatedServerTime().getTime(), floor + 1);
    if (!Number.isFinite(timestamp)) return null;
    const timestampIso = new Date(timestamp).toISOString();
    const record = structuredClone(payload.record);
    record.userId = ownerUserId;
    record.updatedAt = timestampIso;
    delete record.baseOperationId;
    record.baseUpdatedAt = remote.updatedAt;
    record.snapshot = { ...record.snapshot, savedAt: timestampIso };
    record.endedAt = record.snapshot.focusMode ? null : timestampIso;
    const nextPayload = toPersistedFocusRecoveryPayload({ ...payload, sourceUserId: ownerUserId, record });
    if (!nextPayload) return null;
    const operationId = this.payloadBoundReplacementOperationId(item, nextPayload);
    if (!operationId) return null;
    return {
      kind: 'apply-local-as-new-operation',
      operationId,
      payload: nextPayload,
      createdAt: new Date().toISOString(),
    };
  }

  private async preserveLegacyAttempt(
    item: DeadLetterItem,
    action: QueuedAction,
    isCurrent: () => boolean,
  ): Promise<
    | { status: 'preserved'; deadLetter: DeadLetterItem }
    | { status: 'failed'; result: FocusConflictRecoveryResult }
  > {
    if (!isCurrent()) return { status: 'failed', result: { status: 'owner-stale' } };
    const reason = buildFocusConflictSupersededAttemptReason(item);
    const moved = await this.actionQueue.moveToDeadLetterDurably(action, reason, isCurrent);
    if (!isCurrent()) return { status: 'failed', result: { status: 'owner-stale' } };
    if (moved !== 'dead-letter') {
      return {
        status: 'failed',
        result: {
          status: moved === 'missing' ? 'pending-operation-exists' : 'queue-storage-failed',
          stage: 'legacy-attempt-preservation-failed',
        },
      };
    }
    const deadLetter = this.findPreservedLegacyAttempt(item, action, reason);
    if (!deadLetter) {
      return {
        status: 'failed',
        result: { status: 'storage-failed', stage: 'legacy-attempt-preservation-unverified' },
      };
    }
    return { status: 'preserved', deadLetter };
  }

  private findPreservedLegacyAttempt(
    item: DeadLetterItem,
    action: QueuedAction,
    reason: string,
  ): DeadLetterItem | undefined {
    const deadLetters = this.readDeadLetterQueue();
    return deadLetters.find(candidate => candidate.reason === reason
      && candidate.action.id === action.id
      && candidate.action.operationId === action.operationId
      && candidate.action.entityType === 'focus-session'
      && candidate.action.entityId === item.action.entityId
      && haveEquivalentFocusRecoveryPayloads(candidate.action.payload, action.payload));
  }

  private collectSupersededAttempts(item: DeadLetterItem, ownerUserId: string): DeadLetterItem[] {
    return this.deduplicateItems(this.readDeadLetterQueue().filter(candidate =>
      isFocusConflictSupersededAttemptDeadLetter(ownerUserId, item, candidate)));
  }

  private findExactRecoveryReplacement(
    item: DeadLetterItem,
    ownerUserId: string,
    persistedPending: readonly QueuedAction[],
    replacementActionId: string,
    replacement: FocusConflictLocalReplacement,
  ): QueuedAction | null {
    const exactPending = persistedPending.filter(action =>
      action.id === replacementActionId
      && action.operationId === replacement.operationId
      && action.entityType === 'focus-session'
      && action.entityId === item.action.entityId
      && action.type === 'update'
      && haveEquivalentFocusRecoveryPayloads(action.payload, replacement.payload));
    return exactPending.length === 1 && this.matchesPayloadBoundRecoveryAction(
      ownerUserId, item, exactPending[0]!,
    ) ? exactPending[0]! : null;
  }

  private payloadBoundReplacementOperationId(
    item: DeadLetterItem,
    payload: FocusSessionPayload,
  ): string | null {
    const sourcePayload = toPersistedFocusRecoveryPayload(item.action.payload);
    if (!sourcePayload) return null;
    const identityItem: DeadLetterItem = {
      ...item,
      action: { ...item.action, payload: sourcePayload },
    };
    return payloadBoundFocusConflictReplacementOperationId(identityItem, payload);
  }

  private matchesPayloadBoundRecoveryAction(
    ownerUserId: string,
    item: DeadLetterItem,
    action: QueuedAction,
  ): boolean {
    try {
      if (isPayloadBoundFocusConflictRecoveryAction(ownerUserId, item, action)) return true;
    } catch {
      // Exact historical verification fails closed when raw evidence is malformed.
    }
    const sourcePayload = toPersistedFocusRecoveryPayload(item.action.payload);
    const persistedPayload = toPersistedFocusRecoveryPayload(action.payload);
    if (!sourcePayload || !persistedPayload) return false;
    const identityItem: DeadLetterItem = {
      ...item,
      action: { ...item.action, payload: sourcePayload },
    };
    const identityAction: QueuedAction = { ...action, payload: persistedPayload };
    return isPayloadBoundFocusConflictRecoveryAction(ownerUserId, identityItem, identityAction);
  }

  private deduplicateItems(items: DeadLetterItem[]): DeadLetterItem[] {
    return [...new Map(items.map(item => [canonicalizePersistedValue(item), item])).values()];
  }

  private readDeadLetterQueue(): DeadLetterItem[] {
    const read = this.actionQueue.deadLetterQueue;
    return typeof read === 'function' ? read() : [];
  }

  private payloadRecency(payload: unknown): number {
    const record = (payload as Partial<FocusSessionPayload> | undefined)?.record;
    return Math.max(
      Number.isFinite(Date.parse(record?.updatedAt ?? '')) ? Date.parse(record!.updatedAt) : 0,
      Number.isFinite(Date.parse(record?.snapshot?.savedAt ?? '')) ? Date.parse(record!.snapshot.savedAt) : 0,
    );
  }

  private classifyPendingRecovery(
    item: DeadLetterItem,
    ownerUserId: string,
    pending: readonly QueuedAction[],
  ): PendingRecoveryClassification {
    const sessionActions = pending.filter(action =>
      action.entityType === 'focus-session' && action.entityId === item.action.entityId);
    if (sessionActions.length === 0) return { kind: 'none' };
    // Never partially preserve ambiguous identities. The recovery reader coalesces only
    // wire-equivalent observations of one durable row before this mutation preflight.
    if (new Set(sessionActions.map(candidate => candidate.id)).size !== sessionActions.length
      || new Set(sessionActions.map(candidate => candidate.operationId)).size !== sessionActions.length) {
      return { kind: 'blocked', actions: sessionActions };
    }
    const action = sessionActions[0];
    if (sessionActions.length === 1 && this.matchesPayloadBoundRecoveryAction(ownerUserId, item, action)) {
      return { kind: 'payload-bound', action };
    }
    if (sessionActions.every(candidate => isLegacyFocusConflictRecoveryAction(ownerUserId, item, candidate)
      || isEquivalentFocusConflictRecoveryAction(ownerUserId, item, candidate))) {
      return { kind: 'equivalent', actions: sessionActions };
    }
    return { kind: 'blocked', actions: sessionActions };
  }
}
