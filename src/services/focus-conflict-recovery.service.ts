import { Injectable, inject } from '@angular/core';
import { FocusConsoleSyncService } from '../core-bridge';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { ClockSyncService } from './clock-sync.service';
import { LoggerService } from './logger.service';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { createDerivedSyncOperationId } from '../utils/sync-operation-id';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from './action-queue.types';
import type { FocusSessionRecord } from '../models/parking-dock';
import {
  isValidFocusConflictLocalReplacement,
  type FocusConflictArchive,
  type FocusConflictLocalReplacement,
} from './focus-conflict-archive.helpers';
import { isPreservedRemoteFocusConflict } from './queue-conflict-recovery.helpers';

export type FocusConflictRecoveryDecision = 'keep-remote' | 'apply-local';

export type FocusConflictRecoveryResult =
  | {
    status: 'resolved';
    decision: 'keep-remote-preserve-local' | 'apply-local-as-new-operation';
    archive: FocusConflictArchive;
    deadLetters: DeadLetterItem[];
    replacement?: { actionId: string; operationId: string };
  }
  | {
    status:
      | 'owner-stale'
      | 'source-missing'
      | 'remote-unavailable'
      | 'remote-missing'
      | 'pending-operation-exists'
      | 'queued-action-unverified'
      | 'queue-storage-failed'
      | 'invalid-evidence'
      | 'identity-conflict'
      | 'replacement-missing'
      | 'storage-failed';
  };

@Injectable({ providedIn: 'root' })
export class FocusConflictRecoveryService {
  private readonly actionQueue = inject(ActionQueueService);
  private readonly focusConsoleSync = inject(FocusConsoleSyncService);
  private readonly clockSync = inject(ClockSyncService);
  private readonly authService = inject(AuthService);
  private readonly logger = inject(LoggerService).category('FocusConflictRecovery');

  /**
   * Explicitly resolve a retained remote-newer Focus conflict.
   *
   * - keep-remote: read the exact remote row and archive the original op/payload + remote evidence.
   * - apply-local: first ensure one exact replacement operation with a fresh operationId and an
   *   LWW timestamp newer than the observed remote row is durably pending; only then archive the
   *   original op/payload + remote evidence and trigger processing. The original operation is never
   *   rewritten or replayed.
   */
  async recoverRemoteFocusConflict(
    itemId: string,
    observed?: DeadLetterItem,
    decision: FocusConflictRecoveryDecision = 'keep-remote',
  ): Promise<FocusConflictRecoveryResult> {
    const ownerUserId = this.authService.currentUserId();
    const ownerFence = this.authService.captureAuthIdentityFence();
    const isOwnerCurrent = (): boolean => !!ownerUserId
      && ownerUserId === this.authService.currentUserId()
      && ownerFence === this.authService.captureAuthIdentityFence();
    const durable = await this.actionQueue.storage.readDeadLetterForRecovery(itemId, observed);
    if (durable.status !== 'ready') {
      return durable.status === 'ambiguous'
        ? { status: 'identity-conflict' }
        : durable.status === 'storage-unavailable'
          ? { status: 'storage-failed' }
          : { status: 'source-missing' };
    }
    if (!isPreservedRemoteFocusConflict(durable.item)) return { status: 'source-missing' };
    const item = structuredClone(durable.item);
    const sessionId = item.action.entityId;
    const pending = await this.actionQueue.storage.readPendingActionsForRecovery(ownerUserId ?? '');
    if (!isOwnerCurrent()) return { status: 'owner-stale' };
    if (!pending) return { status: 'queue-storage-failed' };

    if (decision === 'apply-local'
      && this.hasDeterministicPendingAction(item, ownerUserId ?? '', pending)) {
      return this.resolveWithPendingLocalReplacement(
        item, itemId, ownerUserId ?? '', isOwnerCurrent,
      );
    }
    if (decision === 'apply-local') {
      const pendingForSession = pending.filter(action =>
        action.entityType === 'focus-session' && action.entityId === sessionId);
      if (pendingForSession.length > 0) return { status: 'pending-operation-exists' };
    }

    let remote: Awaited<ReturnType<FocusConsoleSyncService['readFocusSessionById']>>;
    try {
      remote = await this.focusConsoleSync.readFocusSessionById(ownerUserId ?? '', sessionId);
    } catch (error) {
      this.logger.warn('Focus remote evidence read failed; source retained', {
        actionId: item.action.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: isOwnerCurrent() ? 'remote-unavailable' : 'owner-stale' };
    }
    if (!isOwnerCurrent()) return { status: 'owner-stale' };
    if (!remote.ok) return { status: 'remote-unavailable' };
    if (!remote.value) return { status: 'remote-missing' };

    if (decision === 'keep-remote') {
      if (this.hasDeterministicPendingAction(item, ownerUserId ?? '', pending)) {
        return { status: 'pending-operation-exists' };
      }
      const result = await this.actionQueue.storage.archiveRemoteFocusConflict(itemId, {
        record: remote.value,
        readAt: new Date().toISOString(),
      }, { observed: item });
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      if (result.status === 'archived' || result.status === 'already-archived') {
        return {
          status: 'resolved',
          decision: 'keep-remote-preserve-local',
          archive: result.archive,
          deadLetters: result.deadLetters,
        };
      }
      return result.status === 'rejected'
        ? { status: result.reason }
        : { status: result.status };
    }

    const replacement = this.buildLocalReplacement(item, ownerUserId ?? '', remote.value);
    if (!replacement) return { status: 'invalid-evidence' };
    const releaseBarrier = this.actionQueue.storage.beginRecoveryProcessingBarrier(ownerUserId ?? '');
    if (!releaseBarrier) {
      return isOwnerCurrent() ? { status: 'queue-storage-failed' } : { status: 'owner-stale' };
    }
    let barrierReleased = false;
    try {
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      const pendingNow = await this.actionQueue.storage.readPendingActionsForRecovery(ownerUserId ?? '');
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      if (!pendingNow) return { status: 'queue-storage-failed' };
      const existingPending = this.findExactPendingReplacement(replacement, item, pendingNow);
      if (existingPending.status === 'conflict') return { status: 'pending-operation-exists' };
      if (existingPending.status === 'none' && pendingNow.some(action =>
        action.entityType === 'focus-session' && action.entityId === sessionId)) {
        return { status: 'pending-operation-exists' };
      }
      let replacementActionId = existingPending.status === 'ready' ? existingPending.action.id : '';
      if (!replacementActionId) {
        replacementActionId = await this.actionQueue.enqueueDurablyForOwner(ownerUserId ?? '', {
          type: 'update',
          entityType: 'focus-session',
          entityId: sessionId,
          payload: replacement.payload,
          operationId: replacement.operationId,
          priority: 'critical',
        }, { deferProcessing: true });
        if (!replacementActionId) {
          return { status: isOwnerCurrent() ? 'queue-storage-failed' : 'owner-stale' };
        }
      }
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      const persistedPending = await this.actionQueue.storage.readPendingActionsForRecovery(ownerUserId ?? '');
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      if (!persistedPending) return { status: 'queue-storage-failed' };
      const exactPending = persistedPending.filter(action =>
        action.id === replacementActionId
        && action.operationId === replacement.operationId
        && action.entityType === 'focus-session'
        && action.entityId === sessionId
        && action.type === 'update'
        && canonicalizePersistedValue(action.payload) === canonicalizePersistedValue(replacement.payload));
      if (exactPending.length !== 1) return { status: 'queued-action-unverified' };

      const result = await this.actionQueue.storage.archiveRemoteFocusConflict(itemId, {
        record: remote.value,
        readAt: new Date().toISOString(),
      }, { observed: item, replacement });
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      if (result.status !== 'archived' && result.status !== 'already-archived') {
        return result.status === 'rejected'
          ? { status: result.reason }
          : { status: result.status };
      }
      releaseBarrier();
      barrierReleased = true;
      this.actionQueue.storage.requestQueueProcessing('focus-conflict-local-recovery');
      return {
        status: 'resolved',
        decision: 'apply-local-as-new-operation',
        archive: result.archive,
        deadLetters: result.deadLetters,
        replacement: { actionId: replacementActionId, operationId: replacement.operationId },
      };
    } finally {
      if (!barrierReleased) releaseBarrier();
    }
  }

  private async resolveWithPendingLocalReplacement(
    item: DeadLetterItem,
    itemId: string,
    ownerUserId: string,
    isOwnerCurrent: () => boolean,
  ): Promise<FocusConflictRecoveryResult> {
    const releaseBarrier = this.actionQueue.storage.beginRecoveryProcessingBarrier(ownerUserId);
    if (!releaseBarrier) {
      return isOwnerCurrent() ? { status: 'queue-storage-failed' } : { status: 'owner-stale' };
    }
    let barrierReleased = false;
    try {
      let remote: Awaited<ReturnType<FocusConsoleSyncService['readFocusSessionById']>>;
      try {
        remote = await this.focusConsoleSync.readFocusSessionById(ownerUserId, item.action.entityId);
      } catch {
        return { status: isOwnerCurrent() ? 'remote-unavailable' : 'owner-stale' };
      }
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      if (!remote.ok) return { status: 'remote-unavailable' };
      if (!remote.value) return { status: 'remote-missing' };
      const durablePending = await this.actionQueue.storage.readPendingActionsForRecovery(ownerUserId);
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      if (!durablePending) return { status: 'queue-storage-failed' };
      const pending = durablePending.filter(action =>
        action.operationId === this.deterministicOperationId(item));
      if (pending.length !== 1) return { status: 'pending-operation-exists' };
      const action = pending[0];
      if (action.entityType !== 'focus-session' || action.entityId !== item.action.entityId
        || action.type !== 'update') return { status: 'pending-operation-exists' };
      const replacement: FocusConflictLocalReplacement = {
        kind: 'apply-local-as-new-operation',
        operationId: action.operationId,
        payload: structuredClone(action.payload as FocusSessionPayload),
        createdAt: new Date(action.localCommittedAt ?? action.timestamp ?? Date.now()).toISOString(),
      };
      if (!isValidFocusConflictLocalReplacement(
        ownerUserId, item, { record: remote.value, readAt: new Date().toISOString() }, replacement,
      )) return { status: 'pending-operation-exists' };
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      const result = await this.actionQueue.storage.archiveRemoteFocusConflict(itemId, {
        record: remote.value,
        readAt: new Date().toISOString(),
      }, { observed: item, replacement });
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      if (result.status !== 'archived' && result.status !== 'already-archived') {
        return result.status === 'rejected'
          ? { status: result.reason }
          : { status: result.status };
      }
      releaseBarrier();
      barrierReleased = true;
      this.actionQueue.storage.requestQueueProcessing('focus-conflict-local-recovery');
      return {
        status: 'resolved',
        decision: 'apply-local-as-new-operation',
        archive: result.archive,
        deadLetters: result.deadLetters,
        replacement: { actionId: action.id, operationId: replacement.operationId },
      };
    } finally {
      if (!barrierReleased) releaseBarrier();
    }
  }

  private buildLocalReplacement(
    item: DeadLetterItem,
    ownerUserId: string,
    remote: FocusSessionRecord,
  ): FocusConflictLocalReplacement | null {
    const payload = item.action.payload as unknown as FocusSessionPayload;
    if (!payload?.record?.snapshot || payload.sourceUserId !== ownerUserId) return null;
    const remoteMax = Math.max(
      Date.parse(remote.snapshot.savedAt),
      Date.parse(remote.updatedAt),
    );
    const timestamp = Math.max(
      this.clockSync.getEstimatedServerTime().getTime(),
      Number.isFinite(remoteMax) ? remoteMax + 1 : 0,
    );
    if (!Number.isFinite(timestamp)) return null;
    const timestampIso = new Date(timestamp).toISOString();
    const record = structuredClone(payload.record);
    record.userId = ownerUserId;
    record.updatedAt = timestampIso;
    record.snapshot = { ...record.snapshot, savedAt: timestampIso };
    record.endedAt = record.snapshot.focusMode ? null : timestampIso;
    return {
      kind: 'apply-local-as-new-operation',
      operationId: createDerivedSyncOperationId(
        item.action.operationId,
        'focus-conflict-local-recovery',
      ),
      payload: { ...structuredClone(payload), sourceUserId: ownerUserId, record },
      createdAt: new Date().toISOString(),
    };
  }

  private deterministicOperationId(item: DeadLetterItem): string {
    return createDerivedSyncOperationId(
      item.action.operationId,
      'focus-conflict-local-recovery',
    );
  }

  private hasDeterministicPendingAction(
    item: DeadLetterItem,
    ownerUserId: string,
    pending: readonly QueuedAction[],
  ): boolean {
    const operationId = this.deterministicOperationId(item);
    return pending.some(action =>
      action.operationId === operationId
      && action.entityType === 'focus-session'
      && action.entityId === item.action.entityId
      && action.type === 'update'
      && (action.payload as FocusSessionPayload).sourceUserId === ownerUserId);
  }

  private findExactPendingReplacement(
    replacement: FocusConflictLocalReplacement,
    item: DeadLetterItem,
    pending: readonly QueuedAction[],
  ): { status: 'ready'; action: QueuedAction } | { status: 'none' } | { status: 'conflict' } {
    const matches = pending.filter(action =>
      action.operationId === replacement.operationId);
    if (matches.length > 1) return { status: 'conflict' };
    if (matches.length === 0) return { status: 'none' };
    const action = matches[0];
    return action.entityType === 'focus-session'
      && action.entityId === item.action.entityId
      && action.type === 'update'
      && canonicalizePersistedValue(action.payload) === canonicalizePersistedValue(replacement.payload)
      ? { status: 'ready', action }
      : { status: 'conflict' };
  }
}
