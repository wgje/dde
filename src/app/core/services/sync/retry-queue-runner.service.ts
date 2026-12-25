import type { LeaseHandle } from '../../../../services/sync-writer-lease.service';
import { localBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';
import { AUTH_CONFIG } from '../../../../config/auth.config';
import { isBrowserNetworkSuspendedWindow } from '../../../../utils/browser-network-suspension';
import {
  classifyRetryQueueItemPreflight,
  classifyRetryAttempt,
  normalizeRetryQueueSliceBudget,
  shouldProcessRetryQueue,
} from './retry-queue-processing';
import type {
  NormalizedQueueSliceOperationIds,
  RetryOperationHandler,
  RetryQueueItem,
  RetryQueueItemProcessResult,
  RetryQueueSliceOptions,
  RetryQueueSliceResult,
  RetryQueueSliceRuntime,
} from './retry-queue.types';
import { RetryQueueCircuitLayer } from './retry-queue-circuit.service';
import { settleOrDeferUnknownOutcomeRetryItem } from './retry-queue-unknown-outcome.helpers';
import { RetryQueueUnknownOutcomeFenceController } from './retry-queue-unknown-outcome-fence.controller';
import { createRetryQueueSliceRuntime } from './retry-queue-slice-runtime.factory';
import { logRetryQueueTerminalPreflightRemoval } from './retry-queue-preflight-logging.helpers';
import { pushRetryQueueItem } from './retry-queue-item-dispatch.helpers';
import { settleRecoverableRetryQueuePause } from './retry-queue-runner-apply-result.helpers';
import { RetryQueueRunnerFinalizationController } from './retry-queue-runner-finalization.controller';
import { RetryQueueRunnerSuccessController } from './retry-queue-runner-success.controller';
import { RetryQueueRunnerLifecycleController } from './retry-queue-runner-lifecycle.controller';
import {
  createBlockedRetryQueueSliceResult,
  createRetryQueueSliceCompletionSummary,
  resolveRetryQueueEarlyGate,
  shouldStopRetryQueueSliceForBudget,
  waitForManualRetryQueueResumeWindow,
} from './retry-queue-runner-slice.helpers';
import { getValidRetryQueueSliceItems } from './retry-queue-runner-valid-items.helpers';
import { RetryQueueSupersessionContinuationController } from './retry-queue-supersession-continuation.controller';
import { buildMutationFingerprint } from './retry-queue-fingerprint';
import { RetryQueueDeferredRetryScheduleController, type RetryQueueDetachedDeferResult } from './retry-queue-deferred-retry-schedule.controller';
import {
  isRetryQueueSliceSettlementCurrent,
  shouldStopRetryQueueSliceForLeaseLoss,
} from './retry-queue-runner-settlement.helpers';
import {
  RetryQueueUnprovableQuarantineController,
  type RetryQueueOwnerSessionToken,
} from './retry-queue-unprovable-quarantine.controller';
import { RetryQueueRunnerTerminalRemovalController } from './retry-queue-runner-terminal-removal.controller';
import { runObservedRetryQueueRound } from './retry-queue-round-telemetry.helpers';
import {
  handleRetryQueueItemErrorWithDeps,
  type RetryQueueItemErrorResult,
} from './retry-queue-runner-error.helpers';
export abstract class RetryQueueRunnerLayer extends RetryQueueCircuitLayer {
  private readonly ownerSessionsByRuntime = new WeakMap<RetryQueueSliceRuntime, { ownerUserId: string; epoch: number }>();
  private readonly deferredRetrySchedule = new RetryQueueDeferredRetryScheduleController();
  private ownerSessionFor(runtime: RetryQueueSliceRuntime): { ownerUserId: string; epoch: number } {
    const session = this.ownerSessionsByRuntime.get(runtime) ?? this.captureOwnerSession();
    this.ownerSessionsByRuntime.set(runtime, session); return session;
  }
  private preserveStaleFailureEvidence(runtime: RetryQueueSliceRuntime, item: RetryQueueItem): void {
    const session = this.ownerSessionFor(runtime); if (this.isOwnerSessionCurrent(session) || this.getCurrentOwnerUserId() === session.ownerUserId || !this.hiddenQueueItems.includes(item)) return;
    item.retryCount += 1; this.touchQueueState(); this.saveToStorage();
  }
  private readonly unknownOutcomeFenceController = new RetryQueueUnknownOutcomeFenceController({
    getCurrentOwnerUserId: () => this.getCurrentOwnerUserId(),
    getQueue: () => this.queue,
    getOperationHandler: () => this.operationHandler,
    getStorageKey: () => this.STORAGE_KEY,
    touchQueueState: () => this.touchQueueState(),
    saveToStorageImmediate: item => this.persistNow(undefined, { stage: 'queue-persist', entityType: item?.type ?? this.resolveRetryQueuePersistenceEntityType() }),
    saveToLocalStorage: item => this.saveToLocalStorageForStoragePressure(item),
    createPersistenceFailureReporter: (item, expectedOwnerUserId) => this.createRetryQueuePersistenceFailureReporter({ stage: 'queue-persist', entityType: item?.type ?? this.resolveRetryQueuePersistenceEntityType() }, { expectedOwnerUserId }),
    isLocalStorageWritable: () => this.isLocalStorageWritable(),
    enterPressureMode: reason => this.enterPressureMode(reason),
    clearPressureMode: () => this.clearPressureMode(),
    getQueuePressureReason: () => this.queuePressureReason(),
    warn: (message, data) => this.warn(message, data),
    info: (message, data) => this.logger.info(message, data),
    tryRecoverStoragePressure: () => this.tryRecoverQueueFullPressure(true),
  });
  private readonly supersessionContinuation = new RetryQueueSupersessionContinuationController({
    decide: (item, lease) => this.handleActionQueueSupersessionBeforeReplay(item, lease), findPersistedItem: id => this.findPersistedItemByQueueId(id), getQueueViewGeneration: () => this.queueViewGeneration });
  private readonly runnerSuccess = new RetryQueueRunnerSuccessController({
    getRefreshedItemDuringProcessing: item => this.getRefreshedItemDuringProcessing(item),
    wasItemRefreshedDuringProcessing: item => this.wasItemRefreshedDuringProcessing(item),
    buildBlackBoxRetryDataFingerprint: entry => this.buildBlackBoxRetryDataFingerprint(entry),
    recordCompletedOperation: item => this.recordCompletedRetryQueueOperation(item),
    recordCircuitSuccess: () => this.recordCircuitSuccess(),
    removeItemsDurably: itemIds => this.removeRetryItemsDurably(itemIds),
    debug: (message, data) => this.logger.debug(message, data),
  });
  private readonly runnerFinalization = new RetryQueueRunnerFinalizationController({
    getVisibleQueue: () => this.queue,
    getHiddenQueue: () => this.hiddenQueueItems,
    setQueueViews: (visibleQueue, hiddenQueue) => {
      this.queue = visibleQueue;
      this.hiddenQueueItems = hiddenQueue;
    },
    findPersistedItemByQueueId: itemId => this.findPersistedItemByQueueId(itemId),
    buildMutationFingerprint: item => buildMutationFingerprint(item),
    removeItemsFromAllViews: itemIds => this.removeItemsFromAllViews(itemIds),
    persistNow: pendingRemovalIds => this.persistNow(pendingRemovalIds),
    runQueueMutation: <T>(mutation: () => Promise<T>) => this.runQueueMutation(mutation),
    captureOwnerSession: () => this.captureOwnerSession(),
    isOwnerSessionCurrent: session => this.isOwnerSessionCurrent(session as { ownerUserId: string; epoch: number }),
    clearLocallyRemovedRetryItemIds: (itemIds, capturedPendingTokens) =>
      this.clearLocallyRemovedRetryItemIds(itemIds, undefined, capturedPendingTokens),
    touchQueueState: () => this.touchQueueState(),
    checkCapacityWarning: () => this.checkCapacityWarning(),
    debug: (message, data) => this.logger.debug(message, data),
    warn: (message, data) => this.warn(message, data),
  });
  private readonly unprovableQuarantine = new RetryQueueUnprovableQuarantineController({
    captureOwnerSession: () => this.captureOwnerSession(),
    isOwnerSessionCurrent: session => this.isOwnerSessionCurrent(session),
    getPersistedItems: () => this.getPersistedItems(),
    resolveItemOwnerUserId: item => this.resolveItemOwnerUserId(item),
    isRowStillCurrent: (session, entry) => this.isRetryQueueRowStillCurrent(session, entry),
    quarantineLegacyRetryItem: (item, reason, notify) => this.quarantineLegacyRetryItem(item, reason, notify),
    blockQueueItemFromExecution: item => this.blockQueueItemFromExecution(item),
    removeRetryQueueRowsByReference: rows => this.removeRetryQueueRowsByReference(rows),
    clearLocallyRemovedRetryItemIds: (ids, ownerUserId, capturedPendingTokens) =>
      this.clearLocallyRemovedRetryItemIds(ids, ownerUserId, capturedPendingTokens),
    runQueueMutation: <T>(mutation: () => Promise<T>) => this.runQueueMutation(mutation),
    persistNow: pendingRemovalIds => this.persistNow(pendingRemovalIds),
    saveToStorage: () => this.saveToStorage(),
    getVisibleQueue: () => this.queue,
    getHiddenQueue: () => this.hiddenQueueItems,
    restoreQueueViews: (visible, hidden) => {
      this.queue = visible;
      this.hiddenQueueItems = hidden;
      this.touchQueueState();
    },
    warn: (message, data) => this.warn(message, data),
  });
  private readonly terminalRemoval = new RetryQueueRunnerTerminalRemovalController({
    warn: (message, data) => this.warn(message, data),
    persistTerminalRetryEvidence: (item, reason) => this.persistTerminalRetryEvidence(item, reason),
  });
  private readonly runnerLifecycle = new RetryQueueRunnerLifecycleController({
    isLifecycleClosed: () => this.lifecycleClosed,
    isSessionExpired: () => this.operationHandler?.isSessionExpired() ?? false,
    isOnline: () => this.operationHandler?.isOnline() ?? false,
    queueLength: () => this.queue.length,
    processQueue: () => this.processQueue(),
    currentTimer: () => this.retryLoopTimer,
    setTimer: timer => { this.retryLoopTimer = timer; },
    isProcessing: () => this.isProcessingQueue,
    setProcessing: processing => { this.isProcessingQueue = processing; },
    lastProcessTime: () => this.lastProcessTime,
    processTimeoutMs: this.PROCESS_TIMEOUT,
    now: () => Date.now(),
    checkCircuitBreaker: () => this.checkCircuitBreaker(),
    processQueueSlice: options => this.processQueueSlice(options),
    isBrowserNetworkSuspendedWindow: () => isBrowserNetworkSuspendedWindow(),
    debug: (message, data) => this.logger.debug(message, data),
    info: (message, data) => this.logger.info(message, data),
    error: (message, data) => this.logger.error(message, data),
    captureException: (error, context) => this.sentryLazyLoader.captureException(error, context),
    warn: (message, data) => this.warn(message, data),
  });

  startLoop(intervalMs: number): void { this.runnerLifecycle.startLoop(intervalMs); }
  stopLoop(): void { this.runnerLifecycle.stopLoop(); }
  protected async recoverStaleProcessingLock(options: RetryQueueSliceOptions, startedAt: number): Promise<RetryQueueSliceResult | null> {
    return this.runnerLifecycle.recoverStaleProcessingLock(options, startedAt);
  }
  protected async prepareQueueSlice(
    options: RetryQueueSliceOptions,
    startedAt: number,
    itemsSnapshot: RetryQueueItem[],
    wasProcessingQueue: boolean,
  ): Promise<RetryQueueSliceRuntime | RetryQueueSliceResult> {
    const writeBlocked = Boolean(this.writeGuard
      && !this.writeGuard.assertWritable('RetryQueue.processQueueSlice'));
    const unknownOutcomeStorageUncertain =
      this.unknownOutcomeFenceController.shouldPauseSliceForStorageUnknownOutcome();
    if (unknownOutcomeStorageUncertain) {
      this.logger.info('RetryQueue unknown-outcome 标记尚未获得持久化确认，停止本轮及后续重放', {
        queueSize: this.queue.length,
      });
    }
    const { maxItems, maxDurationMs } = normalizeRetryQueueSliceBudget(options);
    const processDecision = shouldProcessRetryQueue({
      isProcessing: wasProcessingQueue,
      queueLength: this.queue.length,
      hasHandler: this.operationHandler !== null,
      isOnline: this.operationHandler?.isOnline() ?? false,
      sessionExpired: this.operationHandler?.isSessionExpired() ?? false,
      circuitBreakerReady: this.checkCircuitBreaker(),
    });
    const earlyResult = await resolveRetryQueueEarlyGate({
      startedAt,
      queue: this.queue,
      writeBlocked,
      unknownOutcomeStorageUncertain,
      processDecision,
      suspendedWindowResult: this.runnerLifecycle.skipQueueSliceForSuspendedWindow(options, startedAt),
      releaseStaleLock: () => this.runnerLifecycle.releaseStaleProcessingLockIfNeeded(),
      recoverStaleLock: () => this.recoverStaleProcessingLock(options, startedAt),
    });
    if (earlyResult) return earlyResult;
    const operationHandler = this.operationHandler;
    if (!operationHandler) return createBlockedRetryQueueSliceResult({ startedAt, completed: true, reason: 'missing-handler', queue: this.queue });
    const runtime = await this.createPreparedQueueSliceRuntime(
      options,
      startedAt,
      itemsSnapshot,
      maxItems,
      maxDurationMs,
      operationHandler,
    );
    return runtime ?? createBlockedRetryQueueSliceResult({ startedAt, completed: false, reason: 'processing-error', queue: this.queue });
  }
  protected async createPreparedQueueSliceRuntime(
    options: RetryQueueSliceOptions,
    startedAt: number,
    itemsSnapshot: RetryQueueItem[],
    maxItems: number,
    maxDurationMs: number,
    operationHandler: RetryOperationHandler,
  ): Promise<RetryQueueSliceRuntime | RetryQueueSliceResult | null> {
    const normalized = this.normalizeQueueSliceOperationIds(itemsSnapshot);
    if (normalized.changed && !await this.persistNormalizedQueueSliceOperationIds(normalized.itemsSnapshot)) {
      return createBlockedRetryQueueSliceResult({
        startedAt, completed: false, reason: 'persistence-failed', queue: this.queue,
      });
    }
    const leaseHandle = await this.acquireQueueSliceLease();
    if (leaseHandle === undefined) {
      return createBlockedRetryQueueSliceResult({
        startedAt, completed: false, reason: 'lease-unavailable', queue: this.queue,
      });
    }
    if (leaseHandle?.mode === 'memory-only') {
      await this.runnerLifecycle.releaseQueueSliceLease(leaseHandle);
      return createBlockedRetryQueueSliceResult({
        startedAt, completed: false, reason: 'lease-retry-later', queue: this.queue,
      });
    }
    if (this.lifecycleClosed) {
      if (leaseHandle) await this.runnerLifecycle.releaseQueueSliceLease(leaseHandle);
      return createBlockedRetryQueueSliceResult({
        startedAt, completed: true, reason: 'lifecycle-closed', queue: this.queue,
      });
    }
    return createRetryQueueSliceRuntime({
      options,
      startedAt,
      generation: this.queueViewGeneration,
      itemsSnapshot: normalized.itemsSnapshot,
      maxItems,
      maxDurationMs,
      operationHandler,
      leaseHandle,
    });
  }
  protected normalizeQueueSliceOperationIds(itemsSnapshot: RetryQueueItem[]): NormalizedQueueSliceOperationIds {
    let changed = false;
    const normalizedItemsSnapshot = itemsSnapshot.map(item => {
      const normalized = this.ensureLoadedItemOperationId(item);
      changed ||= normalized !== item;
      return normalized;
    });
    if (!changed) {
      return { itemsSnapshot: normalizedItemsSnapshot, changed: false };
    }
    const byId = new Map(normalizedItemsSnapshot.map(item => [item.id, item]));
    this.queue = this.queue.map(item => byId.get(item.id) ?? item);
    this.hiddenQueueItems = this.hiddenQueueItems.map(item => byId.get(item.id) ?? item);
    this.touchQueueState();
    return { itemsSnapshot: normalizedItemsSnapshot, changed: true };
  }
  private async persistNormalizedQueueSliceOperationIds(itemsSnapshot: readonly RetryQueueItem[]): Promise<boolean> {
    try {
      const persisted = await this.persistNow(undefined, { stage: 'queue-persist', entityType: this.resolveRetryQueuePersistenceEntityType(itemsSnapshot) });
      if (!persisted) this.warn('RetryQueue 切片重放前 operationId 修复未能持久化，暂停本轮重放');
      return persisted;
    } catch (error) {
      this.warn('RetryQueue 切片重放前 operationId 修复持久化异常，暂停本轮重放', error);
      return false;
    }
  }
  protected async acquireQueueSliceLease(): Promise<LeaseHandle | null | undefined> {
    if (!this.isSyncWriterLeaseRequired()) return null;
    return (await this.acquireSyncWriterLease()) ?? undefined;
  }
  protected notifyQueueSliceSyncStart(runtime: RetryQueueSliceRuntime): void {
    if (runtime.hasNotifiedSyncStart) return;
    runtime.hasNotifiedSyncStart = true; this.lastDrainCompletedBySuccess = false;
    try { runtime.operationHandler.onProcessingStateChange(true, this.queue.length); }
    catch (error) { this.warn('onProcessingStateChange(true) 回调失败', error); }
  }
  protected async getValidQueueSliceItems(runtime: RetryQueueSliceRuntime): Promise<RetryQueueItem[]> {
    return await getValidRetryQueueSliceItems({
      runtime,
      maxItemAge: this.MAX_ITEM_AGE,
      persistTerminalRetryEvidence: (item, reason) => this.isOwnerSessionCurrent(this.ownerSessionFor(runtime)) ? this.persistTerminalRetryEvidence(item, reason) : Promise.resolve(false),
      removeExpiredItems: expiredIds => {
        if (!this.isOwnerSessionCurrent(this.ownerSessionFor(runtime))) return;
        this.queue = this.queue.filter(item => !expiredIds.has(item.id));
        this.touchQueueState();
        this.saveToStorage();
        runtime.hadTerminalRemoval = true;
        this.logger.info('清理过期队列项', { expiredCount: expiredIds.size });
      },
    });
  }
  protected shouldStopQueueSliceForBudget(runtime: RetryQueueSliceRuntime): boolean { return shouldStopRetryQueueSliceForBudget(runtime); }
  protected async processQueueSliceItems(runtime: RetryQueueSliceRuntime): Promise<void> {
    if (!this.isOwnerSessionCurrent(this.ownerSessionFor(runtime))) return;
    const validItems = await this.getValidQueueSliceItems(runtime);
    const deferredProjectIds = new Set<string>();
    for (const item of validItems) {
      const session = this.ownerSessionFor(runtime);
      if (!this.isOwnerSessionCurrent(session) || this.shouldStopQueueSliceForLeaseLoss(runtime)) {
        this.deferredRetrySchedule.clear();
        break;
      }
      if (this.shouldStopQueueSliceForBudget(runtime)) {
        runtime.stoppedByBudget = true;
        break;
      }
      const projectScopeId = item.projectId ?? (item.type === 'project' ? item.data.id : null);
      if (projectScopeId && deferredProjectIds.has(projectScopeId)) continue;
      if (this.deferredRetrySchedule.shouldSkip(runtime, session, item)) {
        this.deferredRetrySchedule.markQueueSliceSuppressed(runtime, deferredProjectIds, projectScopeId);
        continue;
      }
      runtime.processedCount++;
      const successesBeforeItem = runtime.successfulReplayCount;
      const result = await this.processQueueSliceItem(runtime, item);
      if (projectScopeId && runtime.successfulReplayCount === successesBeforeItem
        && this.findPersistedItemByQueueId(item.id)?.lastFailure?.remoteOutcome === 'unknown') deferredProjectIds.add(projectScopeId);
      if (result === 'defer-entity' || result === 'defer-project') {
        this.deferredRetrySchedule.markQueueSliceSuppressed(runtime, deferredProjectIds, result === 'defer-project' ? projectScopeId : null);
        continue;
      }
      if (result === 'break') break;
    }
  }
  protected async processQueueSliceItem(
    runtime: RetryQueueSliceRuntime, item: RetryQueueItem,
  ): Promise<RetryQueueItemProcessResult | RetryQueueDetachedDeferResult> {
    // The slice-start owner session and exact row preimages must still belong to
    // every later quarantine/removal; never recapture after dispatch awaits.
    const session = this.ownerSessionFor(runtime);
    const continuation = await this.supersessionContinuation.beforeReplay(item, runtime);
    if (continuation.outcome !== 'proceed') return continuation.outcome;
    let replayItem = continuation.item;
    const preflightResult = this.handleQueueSliceItemPreflight(runtime, replayItem);
    if (preflightResult) {
      return preflightResult;
    }
    this.notifyQueueSliceSyncStart(runtime);
    const pendingUnknownOutcome = replayItem.lastFailure?.remoteOutcome === 'unknown';
    const reconcileResult = await this.settleOrDeferUnknownOutcomeItem(runtime, replayItem);
    if (reconcileResult) return reconcileResult;
    const recheck = await this.supersessionContinuation.afterReconcile(replayItem, pendingUnknownOutcome, runtime);
    if (recheck.outcome !== 'proceed') return recheck.outcome;
    replayItem = recheck.item;
    if (!this.isOwnerSessionCurrent(session) || !this.isQueueSliceSettlementCurrent(runtime, replayItem)) {
      if (this.unprovableQuarantine.shouldQuarantine(session, replayItem)) {
        return await this.unprovableQuarantine.quarantine(runtime, replayItem, session);
      }
      return 'break';
    }
    const replay = await this.replayQueueSliceItem(runtime, replayItem);
    if (replay === 'break' || replay === 'continue' || replay === 'defer-project' || replay === 'defer-entity') return replay;
    if (this.shouldStopQueueSliceForLeaseLoss(runtime)) {
      return 'break';
    }
    if (runtime.operationHandler.isSessionExpired()) {
      this.logger.info('检测到会话过期，停止本轮重试切片，保留剩余项等待恢复后重放');
      return 'break';
    }
    return this.applyRetryAttemptResult(
      runtime,
      replayItem,
      replay.success,
      replay.deferredByBrowserSuspension,
      replay.serverPressure,
    );
  }
  protected abstract handleActionQueueSupersessionBeforeReplay(
    item: RetryQueueItem,
    lease: LeaseHandle | null,
  ): Promise<'proceed' | 'proceed-after-clear' | 'defer' | 'defer-entity' | 'defer-project'>;
  /**
   * §5.2/§5.6 unknown-outcome 对账：timeout/abort 后服务端可能已写入，重放前先对账。
   * 命中 → 按成功结算；对账失败 → 保持状态整片延后（不消耗 retryCount）；
   * 未命中 → 清除标记按正常路径重放（细节见 retry-queue-unknown-outcome.helpers.ts）。
   */
  protected async settleOrDeferUnknownOutcomeItem(
    runtime: RetryQueueSliceRuntime, item: RetryQueueItem,
  ): Promise<RetryQueueItemProcessResult | null> {
    return await settleOrDeferUnknownOutcomeRetryItem({
      item,
      operationHandler: runtime.operationHandler,
      logger: this.logger,
      warn: (message, data) => this.warn(message, data),
      isSettlementCurrent: () => this.isQueueSliceSettlementCurrent(runtime, item),
      applyRetryAttemptResult: (success, deferred, serverPressure) => this.applyRetryAttemptResult(runtime, item, success, deferred, serverPressure),
      persistQueueStateChange: () => this.unknownOutcomeFenceController.persistStateChange(item),
      handleReconcileError: async error => {
        const result = await this.handleRetryQueueItemError(runtime, item, error);
        return result === 'defer-project' || result === 'defer-entity' ? 'continue' : result;
      },
    });
  }
  protected restorePendingUnknownOutcomeFenceAfterStorageLoad(): void {
    this.unknownOutcomeFenceController.restoreAfterStorageLoad();
  }

  protected override recoverUnknownOutcomeStoragePressure(): void {
    this.unknownOutcomeFenceController.recoverStoragePressure();
  }

  protected handleQueueSliceItemPreflight(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
  ): RetryQueueItemProcessResult | null {
    const preflightDecision = classifyRetryQueueItemPreflight({
      item,
      existsInQueue: this.queue.some(queueItem => queueItem.id === item.id),
      currentUserId: this.authService.currentUserId(),
      localModeUserId: AUTH_CONFIG.LOCAL_MODE_USER_ID,
      shouldSilentlyDropUnownedLegacyItem: this.shouldSilentlyDropUnownedLegacyRetryItem(),
    });
    if (preflightDecision.kind === 'missing-from-queue') {
      return 'continue';
    }
    if (this.hasCompletedRetryQueueOperation(item)) {
      this.logger.debug('RetryQueue 已有完成标记，跳过远端重放并清理本地残留', {
        type: item.type,
        queueItemId: item.id,
        dataId: item.data.id,
        operationId: item.operationId,
      });
      runtime.processedIds.add(item.id);
      return 'continue';
    }
    if (preflightDecision.kind === 'remove-terminal') {
      if (!this.confirmTerminalPreflightEvidence(item, preflightDecision.reason)) {
        runtime.stoppedByBudget = true;
        return 'break';
      }
      logRetryQueueTerminalPreflightRemoval(this.logger, item, preflightDecision.reason);
      runtime.processedIds.add(item.id);
      runtime.hadTerminalRemoval = true;
      return 'continue';
    }
    if (preflightDecision.kind === 'quarantine') {
      if (!this.quarantineLegacyRetryItem(item, preflightDecision.reason)) {
        this.warn('RetryQueue 隔离证据持久化失败，保留队列项等待后续恢复', {
          queueItemId: item.id,
          type: item.type,
          dataId: item.data.id,
          reason: preflightDecision.reason,
        });
        runtime.stoppedByBudget = true;
        return 'break';
      }
      runtime.processedIds.add(item.id);
      runtime.hadTerminalRemoval = true;
      return 'continue';
    }
    return null;
  }
  private confirmTerminalPreflightEvidence(
    item: RetryQueueItem,
    reason: string,
  ): boolean {
    // Invalid-ID/unprovable rows are evidence. Persist a readable quarantine copy
    // before terminal removal; if readback cannot confirm it, keep the row blocked.
    if (!this.isRetryQueueItemBlocked(item) && buildMutationFingerprint(item) !== null) return true;
    if (this.quarantineLegacyRetryItem(item, reason)) return true;
    this.blockQueueItemFromExecution(item);
    this.warn('RetryQueue 不可证明行终态隔离回读失败，保留并阻断执行', {
      queueItemId: item.id,
      type: item.type,
      dataId: item.data?.id,
      reason,
    });
    return false;
  }

  protected shouldStopQueueSliceForLeaseLoss(runtime: RetryQueueSliceRuntime): boolean {
    const stopped = shouldStopRetryQueueSliceForLeaseLoss(runtime, message => this.warn(message));
    if (stopped) this.deferredRetrySchedule.clear();
    return stopped;
  }
  private isQueueSliceSettlementCurrent(
    runtime: RetryQueueSliceRuntime,
    item?: RetryQueueItem,
  ): boolean {
    return isRetryQueueSliceSettlementCurrent({
      findPersistedItem: id => this.findPersistedItemByQueueId(id),
      getQueueViewGeneration: () => this.queueViewGeneration,
      warn: (message, data) => this.warn(message, data),
    }, runtime, item);
  }

  protected async replayQueueSliceItem(
    runtime: RetryQueueSliceRuntime, item: RetryQueueItem,
  ): Promise<{
    success: boolean;
    deferredByBrowserSuspension: boolean;
    serverPressure: boolean;
  } | RetryQueueItemProcessResult | RetryQueueDetachedDeferResult> {
    let success = false, deferredByBrowserSuspension = false, serverPressure = false;
    try {
      const writerLeaseCapability = item.type === 'project' && runtime.leaseHandle
        ? this.syncWriterLease?.createNestedLeaseCapability?.(runtime.leaseHandle) ?? undefined : undefined;
      success = await pushRetryQueueItem(runtime.operationHandler, item, writerLeaseCapability);
      if (!success && (!this.isOwnerSessionCurrent(this.ownerSessionFor(runtime)) || !this.isQueueSliceSettlementCurrent(runtime))) {
        this.warn('owner/session 已切换，忽略旧 RetryQueue 切片的晚到失败结果并保留原 owner 条目', {
          queueItemId: item.id, type: item.type, dataId: item.data.id, sourceUserId: item.sourceUserId,
        });
        return 'break';
      }
    } catch (error) {
      if (!this.isOwnerSessionCurrent(this.ownerSessionFor(runtime))) { this.preserveStaleFailureEvidence(runtime, item); return 'break'; }
      const errorResult = await this.handleRetryQueueItemError(runtime, item, error);
      if (errorResult === 'break' || errorResult === 'continue'
        || errorResult === 'defer-project' || errorResult === 'defer-entity') return errorResult;
      deferredByBrowserSuspension = errorResult === 'deferred-browser-suspension';
      serverPressure = errorResult === 'deferred-server-pressure';
    }
    return { success, deferredByBrowserSuspension, serverPressure };
  }
  protected async handleRetryQueueItemError(
    runtime: RetryQueueSliceRuntime, item: RetryQueueItem, error: unknown,
  ): Promise<RetryQueueItemErrorResult> {
    return await handleRetryQueueItemErrorWithDeps({
      handlePermanent: (sliceRuntime, failedItem, failure) =>
        this.handlePermanentRetryQueueItemError(sliceRuntime, failedItem, failure),
      isSettlementCurrent: sliceRuntime => this.isQueueSliceSettlementCurrent(sliceRuntime),
      deferServerPressure: (sliceRuntime, failedItem, failure) =>
        this.unknownOutcomeFenceController.deferServerPressureRetry(sliceRuntime, failedItem, failure),
      deferDetachedRetry: (sliceRuntime, failedItem, failure) =>
        this.deferredRetrySchedule.defer(sliceRuntime, this.ownerSessionFor(sliceRuntime), failedItem, failure),
      classifyErrorType: failure => this.classifyErrorType(failure),
      recordCircuitFailure: errorType => this.recordCircuitFailure(errorType),
      logInfo: (message, data) => this.logger.info(message, data),
      logError: (message, failure) => this.logger.error(message, failure),
      checkCircuitBreaker: () => this.checkCircuitBreaker(),
      warn: (message, data) => this.warn(message, data),
    }, runtime, item, error);
  }
  private async handlePermanentRetryQueueItemError(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
    error: unknown,
  ): Promise<RetryQueueItemProcessResult> {
    if (!await this.capturePermanentRetryConflict(item, error)) { runtime.stoppedByBudget = true; return 'break'; }
    const errorMessage = (error as Error).message;
    this.warn('永久失败，从队列移除', { type: item.type, id: item.data.id, error: errorMessage });
    return await this.terminalRemoval.persistPermanentErrorFailure(runtime, item, errorMessage);
  }
  protected async applyRetryAttemptResult(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
    success: boolean,
    deferredByBrowserSuspension: boolean,
    serverPressure = false,
  ): Promise<RetryQueueItemProcessResult> {
    if (typeof this.ownerSessionFor === 'function' && !this.isOwnerSessionCurrent(this.ownerSessionFor(runtime)) && !success) { runtime.stoppedByBudget = true; return 'break'; }
    const retryAttempt = classifyRetryAttempt({
      success,
      retryCount: item.retryCount,
      maxRetries: this.MAX_RETRIES,
      terminalFailure: false,
      deferredByBrowserSuspension,
      browserSuspendedNow: !success && isBrowserNetworkSuspendedWindow(),
      serverPressure,
    });
    const recoverablePause = settleRecoverableRetryQueuePause(runtime, item, success, retryAttempt);
    if (recoverablePause) return recoverablePause;
    if (retryAttempt.kind === 'success') {
      return await this.handleSuccessfulQueueReplay(runtime, item);
    }
    if (retryAttempt.kind === 'terminal') {
      return await this.persistPermanentFailureTerminalAttempt(runtime, item);
    }
    if (!('nextRetryCount' in retryAttempt)) { runtime.stoppedByBudget = true; return 'break'; }
    item.retryCount = retryAttempt.nextRetryCount;
    this.touchQueueState();
    if (retryAttempt.kind === 'retry-exhausted') {
      return await this.persistMaxRetriesTerminalAttempt(runtime, item);
    }
    return 'continue';
  }
  /** Test seam preserved: terminal settlement is owned by the dedicated controller. */
  protected persistPermanentFailureTerminalAttempt(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
  ): Promise<RetryQueueItemProcessResult> {
    return this.terminalRemoval.persistPermanentFailure(runtime, item);
  }

  protected persistMaxRetriesTerminalAttempt(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
  ): Promise<RetryQueueItemProcessResult> {
    return this.terminalRemoval.persistMaxRetries(runtime, item);
  }

  /** Stable test seam: the unprovable-quarantine exit is owned by its controller. */
  protected quarantineUnprovableSliceItem(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
    session: RetryQueueOwnerSessionToken,
  ): Promise<RetryQueueItemProcessResult> {
    return this.unprovableQuarantine.quarantine(runtime, item, session);
  }
  protected async handleSuccessfulQueueReplay(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
  ): Promise<RetryQueueItemProcessResult> {
    const session = this.ownerSessionFor(runtime);
    // A success may not be settled against a row whose identity cannot be proven;
    // route it to the blocked-recovery exit instead of counting it as a remote success.
    if (this.unprovableQuarantine.shouldQuarantine(session, item)) {
      return await this.unprovableQuarantine.quarantine(runtime, item, session);
    }
    const countBefore = runtime.successfulReplayCount;
    const result = await this.runnerSuccess.handleSuccessfulReplay(runtime, item);
    if (runtime.successfulReplayCount > countBefore && this.isOwnerSessionCurrent(session)) {
      this.runnerFinalization.recordRemoteSuccess(runtime, item.id);
    }
    return result;
  }

  protected async handleSuccessfulProjectReplay(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
  ): Promise<RetryQueueItemProcessResult> {
    const session = this.ownerSessionFor(runtime);
    if (this.unprovableQuarantine.shouldQuarantine(session, item)) {
      return await this.unprovableQuarantine.quarantine(runtime, item, session);
    }
    const countBefore = runtime.successfulReplayCount;
    const result = await this.runnerSuccess.handleSuccessfulProjectReplay(runtime, item);
    if (runtime.successfulReplayCount > countBefore && this.isOwnerSessionCurrent(session)) {
      this.runnerFinalization.recordRemoteSuccess(runtime, item.id);
    }
    return result;
  }
  protected async removeRetryItemsDurably(itemIds: Set<string>, persistNow?: () => Promise<boolean>): Promise<boolean> {
    return this.runnerFinalization.removeItemsDurably(itemIds, persistNow);
  }
  private recordCompletedRetryQueueOperation(item: RetryQueueItem): void {
    if (this.persistCompletedRetryQueueOperation(item)) {
      return;
    }

    this.warn('RetryQueue 完成标记持久化失败，若本地删除持久化失败将依赖 operationId 幂等重放', {
      type: item.type,
      queueItemId: item.id,
      dataId: item.data.id,
      operationId: item.operationId,
    });
  }
  protected async finishQueueSlice(runtime: RetryQueueSliceRuntime): Promise<RetryQueueSliceResult> {
    if (runtime.exceededCount > 0) {
      this.warn('重试次数超限，终态证据已保留', { count: runtime.exceededCount });
    }
    const ownerSession = this.ownerSessionFor(runtime);
    const ownerCurrent = this.isOwnerSessionCurrent(ownerSession);
    if (!ownerCurrent) runtime.stoppedByBudget = true;
    const cleanupStaleOldOwnerSuccess = !ownerCurrent && this.getCurrentOwnerUserId() !== ownerSession.ownerUserId
      && !runtime.hadTerminalRemoval && runtime.successfulReplayCount > 0 && runtime.processedIds.size === runtime.successfulReplayCount
      && [...runtime.processedIds].every(id => ![...this.queue, ...this.hiddenQueueItems].some(row => row.id === id && this.resolveItemOwnerUserId(row) === this.getCurrentOwnerUserId()));
    const processedItemRemoval = ownerCurrent || cleanupStaleOldOwnerSuccess ? await this.runnerFinalization.removeProcessedItems(runtime) : { persisted: false, durablyRemovedIds: new Set<string>(), settledRemoteSuccessCount: 0 };
    if (processedItemRemoval.persisted) {
      this.unknownOutcomeFenceController.clearProcessedFences(
        runtime,
        itemId => this.findPersistedItemByQueueId(itemId) !== undefined,
      );
    }
    const completion = createRetryQueueSliceCompletionSummary(runtime, this.queue.length);
    if (completion.logEntry) {
      this.logger.info('processQueueSlice 完成', completion.logEntry);
    }
    runtime.drainCompletedBySuccessfulReplay =
      this.queue.length === 0 &&
      runtime.successfulReplayCount > 0 &&
      !runtime.stoppedByBudget;
    this.lastDrainHadTerminalConflict = runtime.hadTerminalRemoval;
    if (!processedItemRemoval.persisted && this.isOwnerSessionCurrent(ownerSession)) {
      this.saveToStorage();
    }
    this.checkCapacityWarning();
    return {
      ...completion.result,
      // Count only exact items whose remote replay succeeded and whose local
      // settlement removal was durably confirmed in this pass.
      remoteSuccessCount: processedItemRemoval.settledRemoteSuccessCount,
    };
  }
  protected handleQueueSliceError(error: unknown, startedAt: number): RetryQueueSliceResult {
    return this.runnerLifecycle.handleQueueSliceError(error, startedAt);
  }
  protected async finalizeQueueSlice(runtime: RetryQueueSliceRuntime): Promise<void> {
    this.ownerSessionsByRuntime.delete(runtime);
    if (runtime.generation === this.queueViewGeneration) {
      this.isProcessingQueue = false;
    }
    const queueWasModified = this.queue.length !== runtime.initialQueueLength;
    const shouldNotifyFalse =
      runtime.hasNotifiedSyncStart ||
      (runtime.generation === this.queueViewGeneration && queueWasModified);
    if (shouldNotifyFalse) {
      this.lastDrainCompletedBySuccess = runtime.drainCompletedBySuccessfulReplay;
      try {
        runtime.operationHandler.onProcessingStateChange(false, this.queue.length);
      } catch (error) {
        this.warn('onProcessingStateChange(false) 回调失败', error);
      }
    }
    if (runtime.leaseHandle) {
      await this.runnerLifecycle.releaseQueueSliceLease(runtime.leaseHandle);
    }
  }
  private warn(message: string, data?: unknown): void {
    try {
      if (arguments.length > 1) {
        this.logger.warn(message, data);
      } else {
        this.logger.warn(message);
      }
    } catch {
      // Observability failures must not change retry queue state transitions.
    }
  }
  /**
   * 处理重试队列（兼容入口）
   * 无参数时按历史语义尽量处理当前可处理项；有 maxItems 时限制处理条数。
   * manualTrigger=true 标记用户主动触发（如 "立即同步"），会等待浏览器恢复保护期
   * 真正结束后再进入正常切片，避免把下层网络门禁整体放开。
   */
  async processQueue(maxItems?: number, manualTrigger = false): Promise<RetryQueueSliceResult> {
    return runObservedRetryQueueRound(this.sentryLazyLoader, manualTrigger,
      () => this.processQueueEntry(maxItems, manualTrigger));
  }
  private async processQueueEntry(maxItems?: number, manualTrigger = false): Promise<RetryQueueSliceResult> {
    const startedAt = Date.now();
    if (this.lifecycleClosed)
      return createBlockedRetryQueueSliceResult({ startedAt, completed: true, reason: 'lifecycle-closed', queue: this.queue });
    // 【Cloudflare 迁移 §3 / §16.26】 export-only / read-only 部署禁止 flush 云端写入
    if (this.writeGuard && !this.writeGuard.assertWritable('RetryQueue.processQueue'))
      return createBlockedRetryQueueSliceResult({ startedAt, completed: true, reason: 'write-guard-blocked', queue: this.queue });
    if (manualTrigger) {
      const resumeWindowResult = await waitForManualRetryQueueResumeWindow({
        isManualTrigger: true, isLifecycleClosed: () => this.lifecycleClosed,
      });
      if (resumeWindowResult === 'closed') {
        return createBlockedRetryQueueSliceResult({ startedAt, completed: true, reason: 'manual-window-closed', queue: this.queue });
      }
    }
    return await this.processQueueSlice({ maxItems: typeof maxItems === 'number' && maxItems > 0 ? maxItems
      : manualTrigger ? 10 : undefined, ...(manualTrigger ? { maxDurationMs: 15_000, _manualTrigger: true } : {}) });
  }
  /** 按“条数 + 时间预算”切片处理队列，避免恢复路径阻塞主线程。 */
  async processQueueSlice(options: RetryQueueSliceOptions = {}): Promise<RetryQueueSliceResult> { return localBackupUiRestoreWriterQuiescence.runAsync(this.getCurrentOwnerUserId(), 'retry-queue', async () => {
    const startedAt = Date.now();
    const ownerSession = this.captureOwnerSession();
    if (this.lifecycleClosed) {
      return createBlockedRetryQueueSliceResult({ startedAt, completed: true, reason: 'lifecycle-closed', queue: this.queue });
    }
    const wasProcessingQueue = this.isProcessingQueue;
    if (!wasProcessingQueue) {
      this.isProcessingQueue = true;
      this.lastProcessTime = Date.now();
    }
    const itemsSnapshot = [...this.queue];
    let prepared: RetryQueueSliceRuntime | RetryQueueSliceResult | null = null;
    try {
      prepared = await this.prepareQueueSlice(options, startedAt, itemsSnapshot, wasProcessingQueue);
      if ('processed' in prepared) {
        return prepared;
      }
      this.ownerSessionsByRuntime.set(prepared, ownerSession);
      await this.processQueueSliceItems(prepared);
      return await this.finishQueueSlice(prepared);
    } catch (error) {
      return this.handleQueueSliceError(error, startedAt);
    } finally {
      if (prepared && !('processed' in prepared)) {
        await this.finalizeQueueSlice(prepared);
      } else if (!wasProcessingQueue) {
        this.isProcessingQueue = false;
      }
    }
  }); }
}
