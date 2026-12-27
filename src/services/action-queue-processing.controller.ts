import {
  getSyncReplayReconciliationRetryDelay,
  resolveSyncReplayReconciliationRetryDelay,
  scheduleSyncReplayReconciliationRetry,
} from '../utils/sync-replay-reconciliation-error';
import type { WritableSignal } from '@angular/core';
import { QUEUE_CONFIG } from '../config';
import { FEATURE_FLAGS } from '../config/feature-flags.config';
import { getOfflineSyncActionCaptureHooks } from './sync/offline-sync-action-capture-registry';
import { pushStartupTrace } from '../utils/startup-trace';
import { hasExactActionIdentity, type ActionQueueTransitionReason } from './action-queue-durable-removal.controller';
import { getActionEntityKey, getQueuedActionSkipDecision } from './action-queue-processing.helpers';
import type { ActionQueueLifecycleController } from './action-queue-lifecycle.controller';
import { createFailedActionSettlement } from './action-queue-owner-storage-failed-settlement.helpers';
import { getProcessorRetryError, toActionQueueRetryError, type ActionQueueProcessorResult } from './action-queue-processor-result.helpers';
import { resolveDeferredRetryDelay } from './action-queue-retry-serialization';
import { resolveQueueRetryDelay } from './action-queue-storage.helpers';
import type { ActionQueueStorageService, QueueRetryError } from './action-queue-storage.service';
import type { ActionQueueSyncWriterLeaseService, ActionQueueSyncWriterLeaseHandle } from './action-queue-sync-writer-lease.service';
import type { QueueStalePolicy, ActionQueueViewStateService } from './action-queue-view-state.service';
import type { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import type { ToastService } from './toast.service';
import type { WriteGuardService } from './write-guard.service';
import type { CategoryLogger } from './logger.service';
import {
  ACTION_QUEUE_PROCESSING_BUDGET,
  type ActionQueueBlockReason,
  type ActionQueuePassStopReason,
  type ActionQueueProcessResult,
  type QueueProcessContext,
  type QueueProcessor,
} from './action-queue-processing.types';
import { isStructuralTaskPayload, type QueuedAction, type TaskPayload } from './action-queue.types';

type RequiredLeaseResult = ActionQueueSyncWriterLeaseHandle | 'retry-later' | null;

interface ManualContinuationScope {
  ownerUserId: string;
  queueGeneration: number;
  leaseIdentity: string;
  initialActionOperationIds: ReadonlyMap<string, string>;
  examinedActionIds: Set<string>;
}

function getLeaseContinuationIdentity(handle: ActionQueueSyncWriterLeaseHandle | null): string {
  if (!handle) return '';
  return [handle.tabId, handle.lockName, handle.mode].join('\u0000');
}

export interface ActionQueueProcessingControllerDeps {
  logger: CategoryLogger;
  toast: ToastService;
  sentryLazyLoader: SentryLazyLoaderService;
  storage: ActionQueueStorageService;
  syncWriterLeaseGate: ActionQueueSyncWriterLeaseService;
  writeGuard: WriteGuardService | null;
  queueViewState: ActionQueueViewStateService;
  lifecycle: ActionQueueLifecycleController;
  pendingActions: WritableSignal<QueuedAction[]>;
  isProcessing: WritableSignal<boolean>;
  processors: Map<string, QueueProcessor>;
  isProcessorRegistrationReady: () => boolean;
  isQueueFrozen: () => boolean;
  getCurrentOwnerUserId: () => string;
  createPersistenceFence: (
    ownerUserId: string,
    generation: number,
    signal: AbortSignal | undefined,
  ) => () => boolean;
  createOwnerViewFence: (ownerUserId: string, generation: number) => () => boolean;
  settleRetrySupersession?: (
    action: QueuedAction,
    processOwnerUserId: string,
    processGeneration: number,
    leaseSignal: AbortSignal | undefined,
  ) => Promise<QueuedAction | null>;
  transitionToSyncing: (
    action: QueuedAction,
    processOwnerUserId: string,
    leaseSignal: AbortSignal | undefined,
    isCurrent: () => boolean,
  ) => Promise<QueuedAction | null>;
  getLastQueueTransitionReason: () => ActionQueueTransitionReason | null;
  settleSuccessfulAction: (
    action: QueuedAction,
    processOwnerUserId: string,
    leaseSignal: AbortSignal | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>;
}

export class ActionQueueProcessingController {
  private leaseAcquisitionInFlight = false;
  private rerunRequested = false;
  private activeWriterLease: {
    ownerUserId: string;
    handle: ActionQueueSyncWriterLeaseHandle | null;
  } | null = null;
  private activePersistenceFence: (() => boolean) | null = null;
  private readonly suppressedSettledLifecycleTokens = new Set<number>();
  private continuationOwnerUserId: string | null = null;
  private continuationQueueGeneration: number | null = null;
  private readonly continuationExcludedActionIds = new Set<string>();
  private retryDueOwnerUserId: string | null = null;
  private retryDueQueueGeneration: number | null = null;
  private readonly retryDueAtByActionId = new Map<string, number>();
  private pendingManualView: { ownerUserId: string; generation: number } | null = null;
  private manualContinuationScope: ManualContinuationScope | null = null;

  constructor(private readonly deps: ActionQueueProcessingControllerDeps) {}

  async processQueue(options: { trigger?: 'automatic' | 'manual' } = {}): Promise<ActionQueueProcessResult> {
    const ownerUserId = this.deps.getCurrentOwnerUserId();
    const generation = this.deps.queueViewState.currentQueueViewGeneration;
    const pendingManualMatches = this.pendingManualView?.ownerUserId === ownerUserId
      && this.pendingManualView.generation === generation;
    const manualTrigger = options.trigger === 'manual' || pendingManualMatches;
    if (!pendingManualMatches) this.pendingManualView = null;
    if (this.manualContinuationScope
      && (this.manualContinuationScope.ownerUserId !== ownerUserId
        || this.manualContinuationScope.queueGeneration !== generation)) {
      this.clearManualContinuationScope();
    }
    pushStartupTrace('action_queue.processing_invoked');
    if (this.deps.storage.isRecoveryProcessingDeferred(ownerUserId)) {
      this.clearManualContinuationScope();
      this.debug('ActionQueue processQueue early return', { reason: 'recovery-barrier' });
      pushStartupTrace('action_queue.processing_early_return', { reason: 'recovery-barrier' });
      return this.emptyResult('recovery-barrier');
    }
    if (this.deps.isProcessing() || this.leaseAcquisitionInFlight) {
      if (manualTrigger) this.pendingManualView = { ownerUserId, generation };
      this.rerunRequested = true;
      this.debug('ActionQueue processQueue early return', { reason: 'already-processing' });
      pushStartupTrace('action_queue.processing_early_return', { reason: 'already-processing' });
      return this.emptyResult('already-processing');
    }

    if (!this.deps.storage.isOnline) {
      this.clearManualContinuationScope();
      this.debug('ActionQueue processQueue early return', { reason: 'offline' });
      pushStartupTrace('action_queue.processing_early_return', { reason: 'offline' });
      return this.emptyResult('offline');
    }

    if (this.deps.isQueueFrozen()) {
      this.clearManualContinuationScope();
      this.debug('ActionQueue processQueue early return', { reason: 'queue-frozen' });
      pushStartupTrace('action_queue.processing_early_return', { reason: 'queue-frozen' });
      return this.emptyResult('queue-frozen');
    }

    if (this.deps.writeGuard && !this.deps.writeGuard.assertWritable('ActionQueue.processQueue')) {
      this.clearManualContinuationScope();
      this.debug('ActionQueue processQueue early return', { reason: 'write-guard-blocked' });
      pushStartupTrace('action_queue.processing_early_return', { reason: 'write-guard-blocked' });
      return this.emptyResult('write-guard-blocked');
    }

    if (this.deps.storage.shouldDeferQueueProcessing()) {
      this.clearManualContinuationScope();
      this.deps.storage.requestQueueProcessing('processQueue');
      this.debug('ActionQueue processQueue early return', { reason: 'defer-queue-processing' });
      pushStartupTrace('action_queue.processing_early_return', { reason: 'defer-queue-processing' });
      return this.emptyResult('defer-queue-processing');
    }

    const leaseIsRequired = this.deps.syncWriterLeaseGate.isRequired();
    const leaseResult = leaseIsRequired
      ? await this.acquireRequiredProcessQueueLease()
      : await this.acquireSyncWriterLease();
    if (leaseResult === 'retry-later') {
      this.clearManualContinuationScope();
      this.scheduleLeaseRetryIfNeeded();
      this.debug('ActionQueue processQueue early return', { reason: 'lease-retry-later' });
      pushStartupTrace('action_queue.processing_early_return', { reason: 'lease-retry-later' });
      return this.emptyResult('lease-retry-later');
    }
    if (!leaseResult) {
      this.clearManualContinuationScope();
      this.debug('ActionQueue processQueue early return', { reason: 'lease-unavailable' });
      pushStartupTrace('action_queue.processing_early_return', { reason: 'lease-unavailable' });
      return this.emptyResult('lease-unavailable');
    }
    const syncWriterLeaseHandle = leaseIsRequired
      ? leaseResult
      : { ...leaseResult, mode: 'memory-only' as const };
    if (this.deps.storage.isRecoveryProcessingDeferred(ownerUserId)) {
      this.clearManualContinuationScope();
      await this.releaseSyncWriterLease(syncWriterLeaseHandle);
      this.debug('ActionQueue processQueue early return', { reason: 'recovery-barrier' });
      pushStartupTrace('action_queue.processing_early_return', { reason: 'recovery-barrier' });
      return this.emptyResult('recovery-barrier');
    }
    const pendingManualAfterLease = this.pendingManualView?.ownerUserId === ownerUserId
      && this.pendingManualView.generation === generation;

    let context: QueueProcessContext;
    try {
      if (pendingManualAfterLease) this.pendingManualView = null;
      context = this.beginQueueProcessing(
        syncWriterLeaseHandle,
        manualTrigger || pendingManualAfterLease,
      );
    } catch (error) {
      await this.releaseSyncWriterLease(syncWriterLeaseHandle);
      this.activeWriterLease = null;
      this.activePersistenceFence = null;
      throw error;
    }

    const result: ActionQueueProcessResult = this.emptyResult();
    pushStartupTrace('action_queue.processing_begun', { queueCount: context.queue.length });
    let leaseLostDuringPass = false;

    try {
      await this.processQueueActions(context, result);
    } finally {
      // A normal release aborts the lease validity signal. Capture real lease
      // loss before releasing so expected cleanup cannot revoke manual intent.
      leaseLostDuringPass = this.isLeaseLost(context);
      try {
        await this.releaseSyncWriterLease(syncWriterLeaseHandle);
      } finally {
        try {
          this.finishQueueProcessing(context, result, leaseLostDuringPass);
        } finally {
          this.activeWriterLease = null;
          this.activePersistenceFence = null;
        }
      }
    }

    const rerunRequested = this.consumeRerunRequest();
    const continuationScheduled = this.scheduleContinuationIfNeeded(
      context, result, rerunRequested, leaseLostDuringPass,
    );
    if (!continuationScheduled) {
      this.scheduleEarliestRetryIfNeeded(context.processOwnerUserId, context.processGeneration);
    }
    return result;
  }

  borrowActiveWriterLease(
    ownerUserId: string,
  ): ActionQueueSyncWriterLeaseHandle | 'unavailable' | null {
    if (!this.activeWriterLease) return null;
    const handle = this.activeWriterLease.handle;
    if (this.activeWriterLease.ownerUserId !== ownerUserId
      || !handle
      || handle.mode === 'memory-only'
      || !handle.signal
      || handle.signal.aborted) return 'unavailable';
    return handle;
  }

  private async acquireRequiredProcessQueueLease(): Promise<RequiredLeaseResult> {
    const leaseRequestOwnerUserId = this.deps.getCurrentOwnerUserId();
    const leaseRequestQueueGeneration = this.deps.queueViewState.currentQueueViewGeneration;
    const syncWriterLeaseHandle = await this.acquireSyncWriterLease();
    if (!syncWriterLeaseHandle) return 'retry-later';

    if (syncWriterLeaseHandle.mode === 'memory-only') {
      this.warn('sync writer lease 退化为 memory-only，本轮 ActionQueue flush 已延后');
      await this.releaseSyncWriterLease(syncWriterLeaseHandle);
      return null;
    }

    if (
      this.deps.getCurrentOwnerUserId() !== leaseRequestOwnerUserId ||
      this.deps.queueViewState.currentQueueViewGeneration !== leaseRequestQueueGeneration
    ) {
      await this.releaseSyncWriterLease(syncWriterLeaseHandle);
      return null;
    }

    return syncWriterLeaseHandle;
  }

  private scheduleLeaseRetryIfNeeded(): void {
    if (!this.deps.storage.isOnline || this.deps.pendingActions().length === 0) {
      return;
    }

    this.debug('sync writer lease 未获取，已安排 ActionQueue 后续重试');
    try {
      this.deps.storage.scheduleRetry(0);
    } catch (error) {
      this.warn('sync writer lease 重试调度失败，已保留队列等待后续触发', error);
    }
  }

  private emptyResult(reason?: ActionQueueBlockReason): ActionQueueProcessResult {
    const pending = this.deps.pendingActions();
    if (!reason) return { processed: 0, failed: 0, movedToDeadLetter: 0 };
    return {
      processed: 0,
      failed: 0,
      movedToDeadLetter: 0,
      earlyReturnReason: reason,
      remaining: pending.length,
      blocked: pending.length === 0 ? undefined : {
        total: pending.length,
        byReason: { [reason]: pending.length },
        actions: pending.map(action => ({
          actionId: action.id,
          reason,
          entityType: action.entityType,
          actionType: action.type,
          syncState: action.syncState,
        })),
      },
    };
  }

  private async acquireSyncWriterLease(): Promise<ActionQueueSyncWriterLeaseHandle | null> {
    this.leaseAcquisitionInFlight = true;
    try {
      return await this.deps.syncWriterLeaseGate.acquire(this.deps.getCurrentOwnerUserId());
    } finally {
      this.leaseAcquisitionInFlight = false;
    }
  }

  private async releaseSyncWriterLease(syncWriterLeaseHandle: ActionQueueSyncWriterLeaseHandle | null): Promise<void> {
    if (!syncWriterLeaseHandle) return;

    await syncWriterLeaseHandle.release().catch(error => {
      this.warn('sync writer lease 释放失败', error);
    });
  }

  private consumeRerunRequest(): boolean {
    if (!this.rerunRequested) {
      return false;
    }

    this.rerunRequested = false;
    return this.deps.pendingActions().length > 0;
  }

  private stopForPassBudget(
    action: QueuedAction,
    result: ActionQueueProcessResult,
    reason: ActionQueuePassStopReason,
  ): void {
    result.passStopReason = reason;
    this.recordBlocked(result, action, 'pass-budget', reason);
    pushStartupTrace('action_queue.processing_pass_budget_stop', {
      reason,
      actionId: action.id,
      entityType: action.entityType,
      actionType: action.type,
    });
  }

  private scheduleContinuationIfNeeded(
    context: QueueProcessContext,
    result: ActionQueueProcessResult,
    rerunRequested: boolean,
    leaseLostDuringPass: boolean,
  ): boolean {
    const passLimited = result.passStopReason !== undefined;
    const manualRequested = this.pendingManualView?.ownerUserId === context.processOwnerUserId
      && this.pendingManualView.generation === context.processGeneration;
    let manualScope = this.manualContinuationScope
      && this.manualContinuationScope.ownerUserId === context.processOwnerUserId
      && this.manualContinuationScope.queueGeneration === context.processGeneration
      ? this.manualContinuationScope
      : null;
    if (this.manualContinuationScope && !manualScope) this.clearManualContinuationScope();
    let manualExaminedActionIds: string[] = [];
    if (manualScope) {
      for (const actionId of context.examinedActionIds) manualScope.examinedActionIds.add(actionId);
      manualExaminedActionIds = [...manualScope.examinedActionIds];
    }
    if (manualRequested) {
      this.clearContinuationState();
      this.clearManualContinuationScope();
      manualScope = null;
    } else if (manualScope && leaseLostDuringPass) {
      this.clearManualContinuationScope();
      manualScope = null;
    }
    if (!passLimited && !rerunRequested && manualScope === null) {
      this.clearContinuationState();
      return false;
    }
    if (!this.canScheduleContinuation(context)) {
      this.clearContinuationState();
      this.clearManualContinuationScope();
      return false;
    }

    const pending = this.deps.pendingActions();
    if (manualScope) {
      const hasUnexaminedManualAction = pending.some(action =>
        this.isManualContinuationCandidate(manualScope!, action));
      if (hasUnexaminedManualAction) {
        try {
          // Keep the retry reason fail-closed: if the in-memory manual scope is
          // lost, the next pass falls back to the persisted 10-minute cadence.
          this.deps.storage.scheduleRetry(0, 'retry-timer');
          result.continuationScheduled = true;
          pushStartupTrace('action_queue.processing_continuation_scheduled', {
            reason: 'manual-continuation',
            remaining: pending.length,
            attempted: context.attemptedActionCount,
            examined: manualExaminedActionIds.length,
          });
          return true;
        } catch (error) {
          this.clearManualContinuationScope();
          this.warn('ActionQueue manual continuation schedule failed; pending rows retained', error);
          return false;
        }
      }
      this.clearManualContinuationScope();
      manualScope = null;
      if (!rerunRequested) {
        this.clearContinuationState();
        return false;
      }
      this.clearContinuationState();
      for (const actionId of manualExaminedActionIds) {
        this.continuationExcludedActionIds.add(actionId);
      }
    }

    if (passLimited && !manualRequested) {
      for (const actionId of context.examinedActionIds) {
        this.continuationExcludedActionIds.add(actionId);
      }
    }
    const hasUnexaminedAction = pending.some(action =>
      !this.continuationExcludedActionIds.has(action.id),
    );
    if (pending.length === 0 || !hasUnexaminedAction) {
      this.clearContinuationState();
      return false;
    }

    this.continuationOwnerUserId = context.processOwnerUserId;
    this.continuationQueueGeneration = context.processGeneration;
    try {
      if (passLimited) {
        this.deps.storage.scheduleRetry(0, 'retry-timer');
      } else {
        this.deps.storage.requestQueueProcessing('action-queue-rerun');
      }
      result.continuationScheduled = true;
      pushStartupTrace('action_queue.processing_continuation_scheduled', {
        reason: result.passStopReason ?? 'rerun-requested',
        remaining: pending.length,
        attempted: context.attemptedActionCount,
      });
      return true;
    } catch (error) {
      this.clearContinuationState();
      this.warn('ActionQueue continuation schedule failed; pending rows retained', error);
      return false;
    }
  }

  private scheduleEarliestRetryIfNeeded(processOwnerUserId: string, processGeneration: number): void {
    if (!this.canScheduleForView(processOwnerUserId, processGeneration)) return;

    const pending = this.deps.pendingActions();
    const pendingIds = new Set(pending.map(action => action.id));
    for (const actionId of this.retryDueAtByActionId.keys()) {
      if (!pendingIds.has(actionId)) this.retryDueAtByActionId.delete(actionId);
    }

    const now = Date.now();
    let earliestDueAt: number | null = null;
    let retainedRetryCount = 0;
    for (const action of pending) {
      const existingDueAt = this.retryDueAtByActionId.get(action.id);
      if (existingDueAt !== undefined && action.syncState !== 'retry_scheduled') {
        this.retryDueAtByActionId.delete(action.id);
        continue;
      }
      if (action.syncState !== 'retry_scheduled') continue;
      retainedRetryCount += 1;
      let dueAt = this.retryDueAtByActionId.get(action.id);
      if (dueAt === undefined) {
        const fallbackDueAt = this.deriveFallbackRetryDueAt(
          action,
          processOwnerUserId,
          now,
        );
        if (fallbackDueAt === null) continue;
        dueAt = fallbackDueAt;
        this.retryDueAtByActionId.set(action.id, dueAt);
      }
      earliestDueAt = earliestDueAt === null ? dueAt : Math.min(earliestDueAt, dueAt);
    }

    if (earliestDueAt === null) return;
    const remainingDelay = earliestDueAt - now;
    const delay = remainingDelay > 0 ? remainingDelay : QUEUE_CONFIG.RETRY_BASE_DELAY;
    try {
      this.deps.storage.scheduleRetry(delay, 'retry-timer');
      pushStartupTrace('action_queue.processing_retry_rearmed', {
        delay,
        earliestDueAt,
        retainedRetryCount,
      });
    } catch (error) {
      this.warn('ActionQueue retry rearm failed; retry evidence retained', error);
    }
  }

  private deriveFallbackRetryDueAt(
    action: QueuedAction,
    ownerUserId: string,
    now: number,
  ): number | null {
    if (action.syncState !== 'retry_scheduled') return null;
    // Only the existing owner/operation-bound durable reconciliation deadline
    // can be restored. Other cold rows use their established processing path;
    // do not invent a shorter delay from lossy lastError strings.
    const delay = getSyncReplayReconciliationRetryDelay(action, ownerUserId, now);
    return delay > 0 ? now + delay : null;
  }

  private recordRetryDue(
    action: QueuedAction,
    retryError: QueueRetryError,
    context: QueueProcessContext,
  ): void {
    const settlement = createFailedActionSettlement(action, retryError);
    if (settlement.syncState !== 'retry_scheduled') return;
    const syncReconciliationDelay = settlement.errorType === 'deferred'
      ? resolveSyncReplayReconciliationRetryDelay(
        action, context.processOwnerUserId, retryError,
      )
      : null;
    const delay = syncReconciliationDelay ?? (settlement.errorType === 'deferred'
      ? resolveDeferredRetryDelay(retryError)
      : resolveQueueRetryDelay(settlement.errorType, action.retryCount));
    this.retryDueOwnerUserId = context.processOwnerUserId;
    this.retryDueQueueGeneration = context.processGeneration;
    this.retryDueAtByActionId.set(action.id, Date.now() + Math.max(0, delay));
  }

  private canScheduleContinuation(context: QueueProcessContext): boolean {
    return this.canScheduleForView(context.processOwnerUserId, context.processGeneration);
  }

  private canScheduleForView(processOwnerUserId: string, processGeneration: number): boolean {
    try {
      return this.deps.storage.isOnline
        && !this.deps.isQueueFrozen()
        && this.deps.getCurrentOwnerUserId() === processOwnerUserId
        && this.deps.queueViewState.currentQueueViewGeneration === processGeneration
        && !this.deps.queueViewState.isStaleProcess(processGeneration);
    } catch (error) {
      this.warn('ActionQueue continuation fence check failed', error);
      return false;
    }
  }

  private clearContinuationState(): void {
    this.continuationOwnerUserId = null;
    this.continuationQueueGeneration = null;
    this.continuationExcludedActionIds.clear();
  }

  private clearManualContinuationScope(): void {
    this.manualContinuationScope = null;
  }

  private startManualContinuationScope(
    queueSnapshot: readonly QueuedAction[],
    ownerUserId: string,
    queueGeneration: number,
    leaseIdentity: string,
  ): void {
    this.manualContinuationScope = {
      ownerUserId,
      queueGeneration,
      leaseIdentity,
      initialActionOperationIds: new Map(queueSnapshot.map(action => [action.id, action.operationId])),
      examinedActionIds: new Set<string>(),
    };
  }

  private isManualContinuationCandidate(scope: ManualContinuationScope, action: QueuedAction): boolean {
    return scope.initialActionOperationIds.get(action.id) === action.operationId
      && !scope.examinedActionIds.has(action.id);
  }

  private endLifecycleTokenSafely(token: number): void {
    try {
      this.deps.lifecycle.end(token);
    } catch (error) {
      this.warn('ActionQueue lifecycle rollback callback failed', error);
    }
  }

  private beginQueueProcessing(
    syncWriterLeaseHandle: ActionQueueSyncWriterLeaseHandle | null,
    manualTrigger: boolean,
  ): QueueProcessContext {
    const queueSnapshot = [...this.deps.pendingActions()];
    const processGeneration = this.deps.queueViewState.currentQueueViewGeneration;
    const processOwnerUserId = this.deps.getCurrentOwnerUserId();
    if (this.retryDueOwnerUserId !== processOwnerUserId
      || this.retryDueQueueGeneration !== processGeneration) {
      this.retryDueOwnerUserId = processOwnerUserId;
      this.retryDueQueueGeneration = processGeneration;
      this.retryDueAtByActionId.clear();
    }
    const leaseSignal = syncWriterLeaseHandle?.signal;
    const leaseIdentity = getLeaseContinuationIdentity(syncWriterLeaseHandle);
    if (manualTrigger) {
      this.clearContinuationState();
      this.startManualContinuationScope(queueSnapshot, processOwnerUserId, processGeneration, leaseIdentity);
    } else if (this.manualContinuationScope
      && (this.manualContinuationScope.ownerUserId !== processOwnerUserId
        || this.manualContinuationScope.queueGeneration !== processGeneration
        || this.manualContinuationScope.leaseIdentity !== leaseIdentity)) {
      this.clearManualContinuationScope();
    }
    const manualScope = this.manualContinuationScope;
    const effectiveManualTrigger = manualScope !== null;
    const continuationMatches = manualScope === null
      && this.continuationOwnerUserId === processOwnerUserId
      && this.continuationQueueGeneration === processGeneration;
    const actionsToProcess = manualScope
      ? queueSnapshot.filter(action => this.isManualContinuationCandidate(manualScope, action))
      : continuationMatches
        ? queueSnapshot.filter(action => !this.continuationExcludedActionIds.has(action.id))
        : queueSnapshot;
    if (!continuationMatches && manualScope === null) {
      this.clearContinuationState();
    }

    const activePersistenceFence = this.deps.createPersistenceFence(
      processOwnerUserId,
      processGeneration,
      leaseSignal,
    );
    const isOwnerViewCurrent = this.deps.createOwnerViewFence(processOwnerUserId, processGeneration);
    let processLifecycleToken: number | null = null;
    try {
      processLifecycleToken = this.deps.lifecycle.begin();
      this.deps.isProcessing.set(true);
    } catch (error) {
      try {
        this.deps.isProcessing.set(false);
      } catch (cleanupError) {
        this.warn('ActionQueue processing state rollback failed', cleanupError);
      }
      if (processLifecycleToken !== null) {
        this.endLifecycleTokenSafely(processLifecycleToken);
      }
      throw error;
    }

    this.activeWriterLease = { ownerUserId: processOwnerUserId, handle: syncWriterLeaseHandle };
    this.activePersistenceFence = activePersistenceFence;

    try {
      this.deps.sentryLazyLoader.addBreadcrumb({
        category: 'sync',
        message: `Queue processing started`,
        level: 'info',
        data: {
          queueSize: queueSnapshot.length,
          actionTypes: queueSnapshot.map(a => `${a.entityType}:${a.type}`).join(', ')
        }
      });
    } catch (error) {
      this.warn('ActionQueue start breadcrumb failed', error);
    }

    return {
      processGeneration,
      processOwnerUserId,
      isOwnerViewCurrent,
      processLifecycleToken,
      manualTrigger: effectiveManualTrigger,
      leaseSignal,
      queue: queueSnapshot,
      actionsToProcess,
      failedCreateEntities: new Set<string>(),
      deferredSupersessionTaskIds: new Set<string>(),
      passStartedAt: Date.now(),
      attemptedActionCount: 0,
      examinedActionIds: new Set<string>(),
    };
  }

  private async processQueueActions(
    context: QueueProcessContext,
    result: ActionQueueProcessResult
  ): Promise<void> {
    for (const action of context.actionsToProcess) {
      if (this.shouldStopStaleQueueProcess(context, action)) {
        pushStartupTrace('action_queue.processing_stale_stop', {
          entityType: action.entityType,
          actionType: action.type,
        });
        break;
      }
      if (Date.now() - context.passStartedAt >= ACTION_QUEUE_PROCESSING_BUDGET.MAX_DURATION_MS) {
        this.stopForPassBudget(action, result, 'time-budget');
        break;
      }
      const skip = this.shouldSkipQueuedAction(action, context);
      if (skip.skip) {
        context.examinedActionIds.add(action.id);
        if (skip.reason) this.recordBlocked(result, action, skip.reason, skip.detail);
        pushStartupTrace('action_queue.processing_action_skipped', {
          entityType: action.entityType,
          actionType: action.type,
          reason: skip.reason,
        });
        continue;
      }
      if (context.attemptedActionCount >= ACTION_QUEUE_PROCESSING_BUDGET.MAX_ITEMS_PER_PASS) {
        this.stopForPassBudget(action, result, 'item-budget');
        break;
      }

      context.examinedActionIds.add(action.id);
      context.attemptedActionCount += 1;
      const processorKey = `${action.entityType}:${action.type}`;
      const processor = this.deps.processors.get(processorKey);

      if (!processor) {
        pushStartupTrace('action_queue.processing_missing_processor', { processorKey });
        if (await this.handleMissingActionProcessor(action, processorKey, context, result)) break;
        continue;
      }

      const shouldStop = await this.processQueuedAction(action, processor, context, result);
      if (shouldStop) break;
    }
  }

  private shouldStopStaleQueueProcess(context: QueueProcessContext, action: QueuedAction): boolean {
    if (this.isLeaseLost(context)) {
      this.warn('sync writer lease 已丢失，停止 ActionQueue 后续处理', {
        actionId: action.id,
        processGeneration: context.processGeneration,
      });
      return true;
    }
    if (!this.isStaleProcess(context.processGeneration)) return false;

    this.debug('检测到过期的队列处理循环，停止后续处理', {
      actionId: action.id,
      processGeneration: context.processGeneration,
      currentGeneration: this.deps.queueViewState.currentQueueViewGeneration,
    });
    return true;
  }

  private shouldSkipQueuedAction(
    action: QueuedAction,
    context: QueueProcessContext,
  ): { skip: boolean; reason?: ActionQueueBlockReason; detail?: string } {
    if (!context.manualTrigger && action.syncState === 'retry_scheduled') {
      const dueAt = this.retryDueAtByActionId.get(action.id);
      if (dueAt !== undefined) {
        if (dueAt > Date.now()) return { skip: true, reason: 'backoff', detail: 'nextRetryAt' };
        this.retryDueAtByActionId.delete(action.id);
      }
    }
    if (!context.manualTrigger && this.deps.storage.isAutomaticRetryProcessing && scheduleSyncReplayReconciliationRetry(
      action, context.processOwnerUserId, delay => this.deps.storage.scheduleRetry(delay),
    )) return { skip: true, reason: 'backoff', detail: 'nextRetryAt' };
    if (action.syncState === 'blocked_by_auth') {
      return { skip: true, reason: 'blocked-by-auth' };
    }
    if (action.syncState === 'blocked_by_protocol') {
      return { skip: true, reason: 'blocked-by-protocol' };
    }
    if (action.syncState === 'storage_frozen') {
      return { skip: true, reason: 'persistence-failed', detail: 'storage-frozen' };
    }

    if (context.deferredSupersessionTaskIds.size > 0
      && !this.isIndependentOfDeferredSupersession(action, context)) {
      return { skip: true, reason: 'stale', detail: 'supersession-dependent-work' };
    }

    const decision = getQueuedActionSkipDecision({
      action,
      currentPendingActions: this.deps.pendingActions(),
      failedCreateEntities: context.failedCreateEntities,
    });
    if (!decision.shouldSkip) return { skip: false };

    const logData = { actionId: action.id, type: action.type, entityKey: decision.entityKey };
    switch (decision.reason) {
      case 'held':
        return { skip: true, reason: 'held', detail: 'sync-state-held' };
      case 'failed-create':
        this.debug('跳过操作：依赖的 Create 尚未成功', logData);
        return { skip: true, reason: 'dependent-create', detail: 'failed-create' };
      case 'pending-create':
        this.debug('跳过操作：队列中有未处理的 Create', logData);
        return { skip: true, reason: 'dependent-create', detail: 'pending-create' };
      case 'missing-current-action':
        return { skip: true };
      default:
        return { skip: true, reason: 'stale', detail: String(decision.reason) };
    }
  }

  private scopedOrdinaryTaskUpdate(action: QueuedAction, owner: string): TaskPayload | null {
    const payload = action.payload as TaskPayload | undefined;
    return action.entityType === 'task' && action.type === 'update'
      && !action.localHandoff && !isStructuralTaskPayload(payload)
      && payload?.sourceUserId === owner && payload.task?.id === action.entityId
      && typeof payload.projectId === 'string' && payload.projectId.length > 0
      && !payload.task.deletedAt && payload.writeIntent !== 'task_soft_delete'
      ? payload : null;
  }

  private isIndependentOfDeferredSupersession(action: QueuedAction, context: QueueProcessContext): boolean {
    const payload = this.scopedOrdinaryTaskUpdate(action, context.processOwnerUserId);
    if (!payload || action.retryQueueSupersessions?.length
      || context.deferredSupersessionTaskIds.has(action.entityId)) return false;

    return !this.deps.pendingActions().some(candidate => {
      if (candidate.entityType === 'project' && candidate.entityId === payload.projectId) {
        if (candidate.type !== 'update' || candidate.localHandoff || !('writePlan' in candidate.payload)) return true;
        const plan = candidate.payload.writePlan;
        return !Array.isArray(plan?.taskUpsertIds) || !Array.isArray(plan?.taskDeleteIds)
          || plan.taskUpsertIds.includes(action.entityId) || plan.taskDeleteIds.includes(action.entityId)
          || ('taskIdsToDelete' in candidate.payload
            && candidate.payload.taskIdsToDelete?.includes(action.entityId) === true);
      }
      if (candidate.entityType !== 'task' || !isStructuralTaskPayload(candidate.payload)) return false;
      return !('projectId' in candidate.payload) || !candidate.payload.projectId
        || candidate.payload.projectId === payload.projectId;
    });
  }

  private async handleMissingActionProcessor(
    action: QueuedAction,
    processorKey: string,
    context: QueueProcessContext,
    result: ActionQueueProcessResult
  ): Promise<boolean> {
    this.warn(`No processor registered for action type: ${processorKey} - action will remain in queue`);
    if (!this.deps.isProcessorRegistrationReady()) {
      this.debug('处理器注册尚未完成，保留队列项等待启动完成后重放', {
        actionId: action.id,
        processorKey,
      });
      result.failed++;
      this.recordBlocked(result, action, 'processor-unavailable', 'registration-pending');
      return false;
    }

    const waitTime = Date.now() - action.timestamp;

    if (waitTime > QUEUE_CONFIG.NO_PROCESSOR_TIMEOUT) {
      this.warn(`Action ${action.id} has no processor and timed out (${Math.round(waitTime / 1000)}s), moving to dead letter`);
      return this.quarantineMissingProcessorDurably(action, context, result,
        `无处理器且等待超时 (${Math.round(waitTime / 60000)}分钟)`);
    } else if (action.retryCount > 2) {
      this.toastWarning('操作待处理', `有 ${processorKey} 类型的操作尚未处理，请稍后重试`);
    }

    result.failed++;
    this.recordBlocked(result, action, 'missing-processor', processorKey);
    return false;
  }

  private async quarantineMissingProcessorDurably(
    action: QueuedAction, context: QueueProcessContext, result: ActionQueueProcessResult, reason: string,
  ): Promise<boolean> {
    if (action.localHandoff && (!context.leaseSignal || this.activeWriterLease?.handle?.mode === 'memory-only')) {
      result.failed++;
      return true;
    }
    try {
      const status = await this.deps.storage.moveToDeadLetterDurably(action, reason,
        () => Boolean(this.activePersistenceFence?.()) && !this.isLeaseLost(context));
      const stale = this.isStaleProcess(context.processGeneration) || this.isLeaseLost(context)
        || this.deps.getCurrentOwnerUserId() !== context.processOwnerUserId;
      if (status === 'dead-letter') {
        result.movedToDeadLetter++;
        if (!stale) this.markCreateFailureIfNeeded(action, context, false);
      } else if (status === 'persistence-failed') {
        this.recordBlocked(result, action, 'persistence-failed', 'quarantine-persistence');
      } else if (status === 'missing') {
        this.recordBlocked(result, action, 'missing', 'quarantine-missing');
      } else if (stale) {
        this.recordBlocked(result, action, 'stale', 'quarantine-stale');
      }
      result.failed++;
      return stale || status === 'persistence-failed' || status === 'missing';
    } catch (error) {
      this.warn('无处理器操作的持久化隔离失败，保留原队列并停止本轮处理', { actionId: action.id, error });
      result.failed++;
      return true;
    }
  }

  private async processQueuedAction(
    action: QueuedAction,
    processor: QueueProcessor,
    context: QueueProcessContext,
    result: ActionQueueProcessResult
  ): Promise<boolean> {
    if (action.localHandoff && (!context.leaseSignal
      || this.activeWriterLease?.handle?.mode === 'memory-only')) {
      pushStartupTrace('action_queue.processing_local_handoff', {
        entityType: action.entityType,
        actionType: action.type,
      });
      this.recordBlocked(result, action, 'local-handoff-waiting', 'writer-lease-required');
      return true;
    }
    const settledAction = this.deps.settleRetrySupersession
      ? await this.deps.settleRetrySupersession(
        action,
        context.processOwnerUserId,
        context.processGeneration,
        context.leaseSignal,
      )
      : action;
    if (!settledAction) {
      this.recordBlocked(result, action, 'stale', 'supersession-null');
      if (!this.scopedOrdinaryTaskUpdate(action, context.processOwnerUserId)
        || !action.retryQueueSupersessions?.length || this.activePersistenceFence?.() !== true) {
        return true;
      }
      context.deferredSupersessionTaskIds.add(action.entityId);
      // Recheck the held predecessor if the pass continues under a fresh lease.
      context.examinedActionIds.delete(action.id);
      pushStartupTrace('action_queue.processing_supersession_deferred', { entityType: action.entityType });
      return false;
    }
    if (settledAction.localHandoff && (!context.leaseSignal
      || this.activeWriterLease?.handle?.mode === 'memory-only')) {
      pushStartupTrace('action_queue.processing_local_handoff', {
        entityType: action.entityType,
        actionType: action.type,
      });
      this.recordBlocked(result, action, 'local-handoff-waiting', 'writer-lease-required');
      return true;
    }
    let dispatch = processor;
    if (FEATURE_FLAGS.OFFLINE_COMMAND_CAPTURE_V1 && settledAction.entityType === 'focus-session') {
      const state = await getOfflineSyncActionCaptureHooks()?.focusReplayState?.(
        context.processOwnerUserId, settledAction,
      ).catch(() => 'waiting' as const);
      if (!this.createProcessorFence(settledAction, context)()) {
        this.recordBlocked(result, action, 'stale', 'focus-offline-owner-fence');
        return true;
      }
      if (state !== 'acknowledged') {
        this.recordBlocked(result, action, 'held', state === 'review' ? 'focus-command-review' : 'focus-command-pending');
        return false;
      }
      // The command's durable receipt already settled the remote write.
      dispatch = () => Promise.resolve(true);
    }
    const syncingAction = this.isSelfSettledAttachmentReplay(settledAction) || settledAction.localHandoff
      ? settledAction
      : await this.deps.transitionToSyncing(
        settledAction,
        context.processOwnerUserId,
        context.leaseSignal,
        this.activePersistenceFence ?? (() => false),
      );
    if (!syncingAction) {
      pushStartupTrace('action_queue.processing_transition_null', {
        entityType: action.entityType,
        actionType: action.type,
        transitionReason: this.deps.getLastQueueTransitionReason(),
      });
      this.recordBlocked(result, action, 'transition-failed', this.deps.getLastQueueTransitionReason() ?? 'unknown');
      return true;
    }
    const isCurrent = this.createProcessorFence(syncingAction, context);
    if (!isCurrent()) {
      pushStartupTrace('action_queue.processing_fence_stale', {
        entityType: action.entityType,
        actionType: action.type,
      });
      this.recordBlocked(result, action, 'stale', 'processor-fence');
      return true;
    }

    try {
      this.deps.lifecycle.trackAction(context.processLifecycleToken, syncingAction.id);
      pushStartupTrace('action_queue.processing_processor_invoked', {
        processorKey: syncingAction.entityType + ':' + syncingAction.type,
      });
      this.debug('ActionQueue processor reach', {
        processorKey: syncingAction.entityType + ':' + syncingAction.type,
      });
      const processResult = context.leaseSignal
        ? await dispatch(syncingAction, { leaseSignal: context.leaseSignal, isCurrent })
        : await dispatch(syncingAction);
      if (this.isFullFenceReplay(syncingAction) && !isCurrent()) {
        return this.stopStaleFullFenceProcessing(syncingAction, context, result);
      }
      pushStartupTrace('action_queue.processing_processor_resolved', {
        processorKey: syncingAction.entityType + ':' + syncingAction.type,
        outcome: processResult === true ? 'success' : 'retry',
      });
      return await this.handleProcessorResult(syncingAction, processResult, context, result, isCurrent);
    } catch (error: unknown) {
      pushStartupTrace('action_queue.processing_processor_rejected', {
        processorKey: syncingAction.entityType + ':' + syncingAction.type,
      });
      if (this.isFullFenceReplay(syncingAction) && !isCurrent()) {
        return this.stopStaleFullFenceProcessing(syncingAction, context, result);
      }
      return await this.handleProcessorException(syncingAction, error, context, result);
    } finally {
      pushStartupTrace('action_queue.processing_processor_finished', {
        processorKey: syncingAction.entityType + ':' + syncingAction.type,
      });
      this.deps.lifecycle.untrackAction(syncingAction.id, context.processLifecycleToken);
    }
  }

  private async handleProcessorResult(
    action: QueuedAction,
    processResult: ActionQueueProcessorResult,
    context: QueueProcessContext,
    result: ActionQueueProcessResult,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const success = processResult === true;
    const retryError = getProcessorRetryError(processResult) ?? { message: 'Operation returned false' };

    if (this.isStaleProcess(context.processGeneration)) {
      await this.settleStaleProcessorResult(action, success, retryError, context);
      this.recordBlocked(result, action, 'stale', 'stale-process-settlement');
      success ? result.processed++ : result.failed++;
      pushStartupTrace('action_queue.processing_stale_settlement', {
        entityType: action.entityType,
        actionType: action.type,
      });
      return true;
    }

    if (this.isLeaseLost(context)) {
      this.warn('sync writer lease 在 processor 结算前丢失，保留 action 等待后续对账', {
        actionId: action.id,
        success,
      });
      this.recordBlocked(result, action, 'lease-lost', 'settlement-lease-lost');
      pushStartupTrace('action_queue.processing_lease_lost_settlement', {
        entityType: action.entityType,
        actionType: action.type,
      });
      return true;
    }

    if (success) {
      if (!this.isSelfSettledAttachmentReplay(action)
        && (!action.localHandoff || this.deps.pendingActions().some(item => item.id === action.id))) {
        const settled = await this.deps.settleSuccessfulAction(
          action,
          context.processOwnerUserId,
          context.leaseSignal,
          isCurrent,
        );
        if (!settled) {
          if (this.isFullFenceReplay(action)) {
            this.suppressedSettledLifecycleTokens.add(context.processLifecycleToken);
          }
          pushStartupTrace('action_queue.processing_settle_null', {
            entityType: action.entityType,
            actionType: action.type,
          });
          this.recordBlocked(result, action, 'settle-failed', 'local-settlement-not-confirmed');
          return true;
        }
      }
      this.deps.lifecycle.markActionSettledLocally(action.id);
      if (action.type === 'create') {
        const dependents = this.deps.pendingActions().filter(candidate =>
          candidate.type !== 'create' && candidate.entityType === action.entityType
          && candidate.entityId === action.entityId,
        );
        for (const dependent of dependents) {
          this.continuationExcludedActionIds.delete(dependent.id);
          context.examinedActionIds.delete(dependent.id);
        }
        if (dependents.length > 0) this.rerunRequested = true;
      }
      result.processed++;
      return false;
    }

    if (this.isTaskQueueOnlyReplay(action, retryError)) {
      return await this.settleTaskQueueOnlyReplay(action, retryError, context, result);
    }
    return await this.handleFailedProcessorResult(action, retryError, context, result);
  }

  private async handleProcessorException(
    action: QueuedAction,
    error: unknown,
    context: QueueProcessContext,
    result: ActionQueueProcessResult
  ): Promise<boolean> {
    const retryError = toActionQueueRetryError(error);
    if (this.isStaleProcess(context.processGeneration)) {
      await this.settleStaleActionResultSafely(context, action, {
        success: false,
        error: retryError,
      });
      result.failed++;
      pushStartupTrace('action_queue.processing_stale_settlement', {
        entityType: action.entityType,
        actionType: action.type,
      });
      return true;
    }
    if (this.isLeaseLost(context)) {
      this.warn('sync writer lease 在 processor 异常结算前丢失，保留 action 等待后续处理', {
        actionId: action.id,
        error: retryError,
      });
      this.recordBlocked(result, action, 'lease-lost', 'exception-lease-lost');
      pushStartupTrace('action_queue.processing_lease_lost_settlement', {
        entityType: action.entityType,
        actionType: action.type,
      });
      return true;
    }

    if (this.isTaskQueueOnlyReplay(action, retryError)) {
      return await this.settleTaskQueueOnlyReplay(action, retryError, context, result);
    }
    return await this.handleFailedProcessorResult(action, retryError, context, result);
  }

  private async settleStaleProcessorResult(
    action: QueuedAction,
    success: boolean,
    retryError: QueueRetryError,
    context: QueueProcessContext
  ): Promise<void> {
    await this.settleStaleActionResultSafely(
      context,
      action,
      success ? { success: true } : { success: false, error: retryError },
    );
  }

  private async settleStaleActionResultSafely(
    context: QueueProcessContext,
    action: QueuedAction,
    outcome: { success: true } | { success: false; error: QueueRetryError },
  ): Promise<void> {
    const kind = outcome.success ? '结果' : '异常';
    try {
      await this.settleStaleActionResult(
        context.processGeneration,
        context.processOwnerUserId,
        action,
        outcome,
        context.leaseSignal,
      );
      this.logStaleActionSettled(action, context, kind);
    } catch (error) {
      this.warn('旧 owner 队列项持久化收口失败，已保留存储保护状态', {
        actionId: action.id,
        processOwnerUserId: context.processOwnerUserId,
        kind,
        error,
      });
    }
  }

  private async settleStaleActionResult(
    processGeneration: number,
    processOwnerUserId: string,
    action: QueuedAction,
    outcome: { success: true } | { success: false; error: QueueRetryError },
    leaseSignal: AbortSignal | undefined,
  ): Promise<void> {
    const stalePolicy = this.getStaleProcessPolicy(processGeneration, processOwnerUserId);
    if (stalePolicy !== 'settle-owner') {
      this.logDroppedStaleActionResult(action, processOwnerUserId, stalePolicy);
      return;
    }

    try {
      if (outcome.success) {
        await this.settleStaleSuccessfulAction(
          processOwnerUserId,
          processGeneration,
          action,
          leaseSignal,
        );
        return;
      }

      if (!outcome.success) {
        await this.settleStaleFailedAction(processOwnerUserId, action, outcome.error);
      }
    } catch (error) {
      this.warn('旧 owner 队列收口失败，保留持久队列等待恢复', {
        actionId: action.id,
        processOwnerUserId,
        error,
      });
    }
  }

  private logDroppedStaleActionResult(
    action: QueuedAction,
    processOwnerUserId: string,
    stalePolicy: QueueStalePolicy
  ): void {
    this.debug('旧处理循环结果已丢弃（非 owner 切换场景）', {
      actionId: action.id,
      processOwnerUserId,
      stalePolicy,
    });
  }

  private async settleStaleSuccessfulAction(
    processOwnerUserId: string,
    processGeneration: number,
    action: QueuedAction,
    leaseSignal: AbortSignal | undefined,
  ): Promise<void> {
    if (this.isSelfSettledAttachmentReplay(action)) return;
    if (action.entityType === 'project' && action.type === 'delete') {
      await this.settleStaleProjectDeleteSuccess(processOwnerUserId, action);
      return;
    }

    await this.deps.settleSuccessfulAction(
      action,
      processOwnerUserId,
      leaseSignal,
      () => leaseSignal?.aborted !== true
        && this.getStaleProcessPolicy(processGeneration, processOwnerUserId) === 'settle-owner',
    );
    this.debug('旧 owner 的成功 action 已在持久化队列中收口', {
      actionId: action.id,
      processOwnerUserId,
    });
  }

  private isSelfSettledAttachmentReplay(action: QueuedAction): boolean {
    return action.entityType === 'attachment' && action.type === 'create';
  }

  private isFullFenceReplay(action: QueuedAction): boolean {
    return (action.entityType === 'preference' && action.type === 'update')
      || ((action.type === 'create' || action.type === 'update')
        && ['task', 'focus-session', 'routine-task', 'routine-completion'].includes(action.entityType));
  }

  private isTaskQueueOnlyReplay(action: QueuedAction, retryError: QueueRetryError): boolean {
    if (action.entityType !== 'task' || (action.type !== 'create' && action.type !== 'update')
      || (retryError.code !== 'SYNC_TASK_WRITE_FAILED' && retryError.code !== 'SYNC_AUTH_PENDING')) return false;
    const payload = action.payload as TaskPayload;
    const details = retryError.details;
    const taskId = payload.task?.id;
    if (!details || typeof taskId !== 'string' || action.entityId !== taskId
      || (details['operationId'] !== undefined && details['operationId'] !== action.operationId)
      || details['actionType'] !== `task:${action.type}` || details['taskId'] !== taskId) return false;
    return retryError.code === 'SYNC_TASK_WRITE_FAILED'
      ? details['reason'] === 'task-sync-failed' && details['projectId'] === payload.projectId
      : details['reason'] === 'auth-pending' && details['entityId'] === taskId;
  }

  private settleTaskQueueOnlyReplay(
    action: QueuedAction,
    retryError: QueueRetryError,
    context: QueueProcessContext,
    result: ActionQueueProcessResult,
  ): Promise<boolean> {
    const deferredError: QueueRetryError = {
      ...retryError,
      details: {
        ...(retryError.details ?? {}),
        deferred: true,
        retryable: true,
        resumeDelayMs: QUEUE_CONFIG.RETRY_BASE_DELAY,
      },
    };
    return this.handleFailedProcessorResultDurably(
      action,
      deferredError,
      context,
      result,
      true,
    );
  }

  private stopStaleFullFenceProcessing(
    action: QueuedAction,
    context: QueueProcessContext,
    result: ActionQueueProcessResult,
  ): true {
    this.suppressedSettledLifecycleTokens.add(context.processLifecycleToken);
    result.failed++;
    this.recordBlocked(result, action, 'stale', 'full-fence-replay-stale');
    return true;
  }

  private async settleStaleProjectDeleteSuccess(
    processOwnerUserId: string,
    action: QueuedAction
  ): Promise<void> {
    const removedCount = await this.deps.storage.settleProjectDeleteSuccessForOwner(
      processOwnerUserId,
      action.entityId,
      action.id,
    );
    this.debug('旧 owner 的项目删除已在持久化队列中收口', {
      actionId: action.id,
      processOwnerUserId,
      projectId: action.entityId,
      removedCount,
    });
  }

  private async settleStaleFailedAction(
    processOwnerUserId: string,
    action: QueuedAction,
    error: QueueRetryError,
  ): Promise<void> {
    const settleResult = await this.deps.storage.settleFailedActionForOwner(
      processOwnerUserId,
      action,
      error
    );
    this.debug('旧 owner 的失败 action 已在持久化队列中收口', {
      actionId: action.id,
      processOwnerUserId,
      settleResult,
    });
  }

  private logStaleActionSettled(action: QueuedAction, context: QueueProcessContext, kind: '结果' | '异常'): void {
    this.debug(`旧账号队列项处理${kind}已失效，已转入旧 owner 收口流程`, {
      actionId: action.id,
      processGeneration: context.processGeneration,
      currentGeneration: this.deps.queueViewState.currentQueueViewGeneration,
    });
  }

  private handleFailedProcessorResult(
    action: QueuedAction,
    retryError: QueueRetryError,
    context: QueueProcessContext,
    result: ActionQueueProcessResult,
    pauseDependentsOnRetry = false,
  ): Promise<boolean> {
    return this.handleFailedProcessorResultDurably(
      action,
      retryError,
      context,
      result,
      pauseDependentsOnRetry,
    );
  }

  private async handleFailedProcessorResultDurably(
    action: QueuedAction,
    retryError: QueueRetryError,
    context: QueueProcessContext,
    result: ActionQueueProcessResult,
    pauseDependentsOnRetry = false,
  ): Promise<boolean> {
    const retryResult = await this.deps.storage.handleRetryDurably(action, retryError);
    const settlementIsStale = this.isStaleProcess(context.processGeneration)
      || this.deps.getCurrentOwnerUserId() !== context.processOwnerUserId;
    if (retryResult === 'dead-letter') {
      result.movedToDeadLetter++;
      if (!settlementIsStale) this.markCreateFailureIfNeeded(action, context, true);
    } else if (retryResult === 'persistence-failed') {
      this.recordBlocked(result, action, 'persistence-failed', 'retry-settlement-persistence');
    } else if (retryResult === 'missing') {
      this.recordBlocked(result, action, 'missing', 'retry-settlement-missing');
    } else if (retryResult === 'retry') {
      this.recordBlocked(result, action, 'backoff', 'retry-scheduled');
      if (!settlementIsStale) this.recordRetryDue(action, retryError, context);
      if (pauseDependentsOnRetry) {
        this.markCreateFailureIfNeeded(action, context, true);
      }
    }
    if (settlementIsStale) this.recordBlocked(result, action, 'stale', 'retry-settlement-stale');
    result.failed++;
    return settlementIsStale || retryResult === 'persistence-failed' || retryResult === 'missing';
  }

  private markCreateFailureIfNeeded(action: QueuedAction, context: QueueProcessContext, pauseDependents: boolean): void {
    if (action.type !== 'create') return;

    context.failedCreateEntities.add(getActionEntityKey(action));
    if (pauseDependents) {
      this.deps.storage.pauseDependentActions(action.entityType, action.entityId, context.queue);
    }
  }

  private isLeaseLost(context: QueueProcessContext): boolean {
    return context.leaseSignal?.aborted === true;
  }

  private createProcessorFence(action: QueuedAction, context: QueueProcessContext): () => boolean {
    const persistenceFence = this.activePersistenceFence ?? (() => false);
    return () => {
      if (!context.leaseSignal || context.leaseSignal.aborted || !persistenceFence()) return false;
      const matches = this.deps.pendingActions().filter(candidate => candidate.id === action.id);
      return matches.length === 1 && hasExactActionIdentity(matches[0], action);
    };
  }

  private recordBlocked(
    result: ActionQueueProcessResult,
    action: QueuedAction,
    reason: ActionQueueBlockReason,
    detail?: string,
  ): void {
    const blocked = result.blocked ?? (result.blocked = { total: 0, byReason: {}, actions: [] });
    if (blocked.actions.some(item => item.actionId === action.id)) return;
    blocked.actions.push({
      actionId: action.id,
      reason,
      detail,
      entityType: action.entityType,
      actionType: action.type,
      syncState: action.syncState,
    });
    blocked.total = blocked.actions.length;
    blocked.byReason[reason] = (blocked.byReason[reason] ?? 0) + 1;
  }

  private getSettledTaskProjectIds(queue: readonly QueuedAction[], settledIds: ReadonlySet<string>): string[] {
    const projects = new Set<string>();
    for (const action of queue) {
      if (action.entityType !== 'task' || !settledIds.has(action.id)) continue;
      const projectId = (action.payload as TaskPayload | undefined)?.projectId;
      if (typeof projectId === 'string' && projectId) projects.add(projectId);
    }
    return [...projects];
  }

  private finishQueueProcessing(
    context: QueueProcessContext, result: ActionQueueProcessResult, leaseLostDuringPass: boolean,
  ): void {
    const remoteSuccessActionIds = [...this.deps.lifecycle.getRemoteSuccessActionIds(context.processLifecycleToken)];
    const settledRemoteSuccessIds = this.deps.lifecycle.getSettledRemoteSuccessActionIds(context.processLifecycleToken);
    const settledRemoteSuccessActionIds = [...settledRemoteSuccessIds];
    const resolvedNoOpActionIds = [...this.deps.lifecycle.getResolvedNoOpActionIds(context.processLifecycleToken)];
    const remoteSuccessCount = remoteSuccessActionIds.length;
    const settledRemoteSuccessCount = settledRemoteSuccessActionIds.length;
    const resolvedNoOpCount = resolvedNoOpActionIds.length;
    result.remaining = this.deps.pendingActions().length;
    result.remoteSuccessActionIds = remoteSuccessActionIds;
    result.remoteSuccessCount = remoteSuccessCount;
    result.settledRemoteSuccessActionIds = settledRemoteSuccessActionIds;
    result.resolvedNoOpCount = resolvedNoOpCount;
    result.resolvedNoOpActionIds = resolvedNoOpActionIds;
    result.settledRemoteSuccessCount = settledRemoteSuccessCount;
    const suppressSettled = this.suppressedSettledLifecycleTokens.delete(context.processLifecycleToken);
    try {
      this.deps.lifecycle.end(context.processLifecycleToken);
    } catch (error) {
      this.warn('ActionQueue lifecycle end callback failed', error);
    }

    const queueProcessIsCurrent = !this.isStaleProcess(context.processGeneration);
    if (queueProcessIsCurrent) {
      this.deps.isProcessing.set(false);
    }
    // Normal release aborts the lease signal. Settlement is already durable;
    // notifying the current owner view does not need an active writer lease.
    if (queueProcessIsCurrent && !suppressSettled && !leaseLostDuringPass && context.isOwnerViewCurrent()) {
      try {
        const taskProjectIds = this.getSettledTaskProjectIds(context.queue, settledRemoteSuccessIds);
        this.deps.lifecycle.notifySettled({
          ...result,
          remaining: this.deps.pendingActions().length,
          remoteSuccessCount,
          resolvedNoOpCount,
          ...(taskProjectIds.length ? {
            settledTaskProjects: { ownerUserId: context.processOwnerUserId, projectIds: taskProjectIds },
          } : {}),
        });
      } catch (error) {
        this.warn('ActionQueue lifecycle settled callback failed', error);
      }
    }

    try {
      this.deps.lifecycle.clearActionOutcomes(context.processLifecycleToken);
    } catch (error) {
      this.warn('ActionQueue lifecycle outcome cleanup failed', error);
    }
    try {
      this.deps.sentryLazyLoader.addBreadcrumb({
        category: 'sync',
        message: `Queue processing completed`,
        level: result.processed > 0 ? 'info' : (result.failed > 0 ? 'warning' : 'info'),
        data: result
      });
    } catch (error) {
      this.warn('ActionQueue completion breadcrumb failed', error);
    }
  }

  private getStaleProcessPolicy(
    processGeneration: number,
    processOwnerUserId: string,
  ): QueueStalePolicy {
    return this.deps.queueViewState.getStaleProcessPolicy(
      processGeneration,
      processOwnerUserId,
    );
  }

  private isStaleProcess(processGeneration: number): boolean {
    return this.deps.queueViewState.isStaleProcess(processGeneration);
  }

  private debug(message: string, context?: unknown): void {
    try {
      this.deps.logger.debug(message, context);
    } catch {
      // Queue recovery and cleanup paths must not depend on observability sinks.
    }
  }

  private warn(message: string, context?: unknown): void {
    try {
      this.deps.logger.warn(message, context);
    } catch {
      // Queue recovery and cleanup paths must not depend on observability sinks.
    }
  }

  private toastWarning(title: string, message: string): void {
    try {
      this.deps.toast.warning(title, message);
    } catch (error) {
      this.warn('ActionQueue pending-operation toast failed', error);
    }
  }
}
