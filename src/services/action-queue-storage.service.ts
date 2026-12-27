import type { ProjectConflictResolutionSettlementInput } from './project-conflict-resolution-settlement.helpers';
import { filterArchivedFocusActions, filterArchivedFocusDeadLetters } from './focus-conflict-archive-queue.helpers';
import { readFocusArchiveRestoredDeadLetters, readFocusConflictArchiveBackupRecord } from './focus-conflict-archive-backup.helpers';
import { captureLegacyActionReviewDeviceRecovery, captureLegacyActionReviewForOwner } from './legacy-action-review-backup.helpers';
import { LocalBackupUiRestoreOwnershipLostError } from './local-backup-ui-restore-stage-protocol';
/**
 * ActionQueueStorageService — 操作队列存储与辅助服务
 *
 * 职责：
 * - localStorage / IndexedDB 持久化
 * - 死信队列管理（signals + CRUD）
 * - 错误分类与重试调度
 * - 网络状态监听
 *
 * 从 ActionQueueService 拆分，降低单文件复杂度
 */
import { Injectable, inject, signal, WritableSignal } from '@angular/core';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import {
  captureDurableLocalWriteFailure,
  durableLocalWriteReasonFromStorageState,
} from './durable-local-write-failure-telemetry';
import { NetworkAwarenessService } from './network-awareness.service';
import { DeadLetterItem, OutboxSyncState, QueuedAction, type RetryQueueSupersessionReservation } from './action-queue.types';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ConflictStorageService } from './conflict-storage.service';
import { captureLegacyRetryReviewDeviceRecovery, readOwnerScopedLegacyRetryReviewStorageValue,
  parseLegacyRetryReviewStorageValue } from './legacy-retry-review-backup.helpers';
import { preserveQueueBackupWithoutWrite, QueueBackupService, type QueueBackupStrictUpdateResult } from './queue-backup.service';
import { canonicalizePersistedValue, dedupeExactPersistedValues, hasExactActionIdentity } from './action-queue-identity.helpers';
import { saveLocalQueueMirrorForOwner } from './action-queue-owner-storage-queue-persistence';
import { isPreservedRemoteFocusConflict } from './action-queue-dead-letter-counts.helpers';
import {
  isRecoverableFocusConflict,
  focusRecoveryComparisonSignature,
  type FocusConflictRemoteEvidence,
  type FocusConflictArchiveResult,
  type FocusConflictArchiveRecord,
  type FocusConflictLocalReplacement,
  type TaskReplayIdentityConflictArchiveResult,
} from './focus-conflict-archive.helpers';
import {
  buildTaskReplaySupersessionReservation,
  isTaskReplayIdentityConflictDeadLetter,
  requiresExplicitConflictRecovery,
  type TaskReplayIdentityConflictArchiveInput,
} from './queue-conflict-recovery.helpers';
import {
  beginLocalBackupUiRestoreWriter,
  trackLocalBackupUiRestoreWriterPromise,
} from './local-backup-ui-restore-writer-quiescence-tracker';
import { localBackupUiRestoreWriterQuiescence } from './local-backup-ui-restore-writer-quiescence.service';
import { ActionQueueRestoreBarrierController, type ActionQueueRestoreBarrierRelease, type OwnerStorageRestoreOutcome } from './action-queue-restore-barrier.controller';
import type { ActionQueueOwnerStorageRuntime } from './action-queue-owner-storage.types';
import {
  haveSameActionQueueOwnerStorageState,
  type ActionQueueOwnerStorageStagedState,
  type ActionQueueOwnerStorageStageResult,
} from './action-queue-owner-storage-load.helpers';
import {
  ActionQueueSchedulerService,
  type ActionQueueSchedulerRuntime,
} from './action-queue-scheduler.service';
import { pushStartupTrace } from '../utils/startup-trace';
import {
  appendCappedDeadLetterItem,
  buildFailedOwnerDeadLetterReason,
  classifyQueueRetryError,
  getActionDescription as getActionDescriptionPure,
  getActionLabel as getActionLabelPure,
  getAccessibleLocalStorage,
  LOCAL_QUEUE_CONFIG,
  resolveQueueRetryDelay,
  type QueueRetryError,
  type QueueRetryErrorClassification,
} from './action-queue-storage.helpers';
import {
  resolveBrowserSuspensionDelay as resolveBrowserSuspensionDelayPure,
} from './action-queue-retry-serialization';
import { ActionQueueDeadLetterNotifier } from './action-queue-dead-letter-notifier';
import {
  buildActionQueueEscapeExportJson,
  downloadActionQueueEscapeExport,
  type ActionQueueEscapeExportInput,
} from './action-queue-escape-export.helpers';
import { ActionQueueFrozenRetryController } from './action-queue-frozen-retry.controller';
import { ActionQueueRetrySettlementController, type ActionQueueDurableRetrySettlementResult } from './action-queue-retry-settlement.controller';
import { buildDeadLetterItem, buildDeadLetterRetryAction, upsertDeadLetterRetryAction, removeObservedDeadLetters, recoverUnconfirmedDeadLetters } from './action-queue-storage-dead-letter-transition.helpers';
import {
  dedupeDeadLettersByMatchDigest,
  getDeadLetterRecoveryDigest,
  getDeadLetterRecoveryMatchDigest,
} from './queue-backup-deadletter-write.helpers';
import { createSyncOperationId } from '../utils/sync-operation-id';
import { authorizeDeadLetterHandoffDurably, isDeadLetterHandoffAuthorized } from './action-queue-held-action.controller';
import {
  handleQueuedActionRetryDurably,
  markQueuedActionSyncState,
  stageQueuedActionDeadLetter,
  type ActionQueueProcessingMutationRuntime,
} from './action-queue-processing.helpers';
import { ActionQueueExactOwnerMutationController, type ActionQueueExactOwnerMutationResult } from './action-queue-retry-supersession.controller';
export {
  appendCappedDeadLetterItem,
  buildFailedOwnerDeadLetterReason,
  classifyQueueRetryError,
  LOCAL_QUEUE_CONFIG,
  resolveQueueRetryDelay,
};
export type { QueueRetryError };
/**
 * 操作队列上下文 — 由 ActionQueueService 在初始化时提供
 * 避免循环依赖：storage 不注入 ActionQueueService
 */
export interface ActionQueueContext {
  dequeue: (id: string) => void;
  syncSentryContext: () => void;
  processQueue: () => Promise<unknown>;
  onStorageRecovered?: () => void;
  pendingActions: WritableSignal<QueuedAction[]>;
  queueSize: WritableSignal<number>;
  canPersistCurrentOwner?: () => boolean;
  captureCurrentOwnerStorageFence?: () => (() => boolean) | null;
}

@Injectable({ providedIn: 'root' })
export class ActionQueueStorageService {
  private readonly logger = inject(LoggerService).category('ActionQueueStorage');
  private readonly toast = inject(ToastService);
  private readonly sentryLazyLoader = inject(SentryLazyLoaderService);
  private readonly networkAwareness = inject(NetworkAwarenessService);
  private readonly ownerStorage = inject(ActionQueueOwnerStorageService);
  private readonly queueBackup = inject(QueueBackupService);
  private readonly conflictStorage = inject(ConflictStorageService, { optional: true });
  private readonly scheduler = inject(ActionQueueSchedulerService);
  private readonly deadLetterNotifier = new ActionQueueDeadLetterNotifier({
    logger: this.logger,
    toast: this.toast,
    sentryLazyLoader: this.sentryLazyLoader,
    getFailureCallbacks: () => this.failureCallbacks,
    getDeadLetterQueue: () => this.deadLetterQueue(),
    getActionDescription: (action) => this.getActionDescription(action),
  });

  // ========== 死信队列 ==========
  readonly deadLetterQueue = signal<DeadLetterItem[]>([]);
  readonly deadLetterSize = signal(0);
  private readonly activeDeadLetterRetries = new Set<string>();
  private readonly activeProjectConflictSettlements = new Set<string>();
  private readonly recoveryProcessingBarriers = new Map<string, number>();

  // ========== 存储失败状态 ==========
  readonly storageFailure = signal(false);
  readonly queueFrozen = signal(false);
  readonly queueFreezeReason = signal<string | null>(null);
  private storageFailureCallback: ((data: { queue: QueuedAction[]; deadLetter: DeadLetterItem[] }) => void) | null = null;

  // ========== 网络状态 ==========
  private _isOnline = true;
  get isOnline(): boolean { return this._isOnline; }
  set isOnline(v: boolean) { this._isOnline = v; }

  // ========== 失败回调 ==========
  private failureCallbacks: Array<(item: DeadLetterItem) => void> = [];

  private queueRestoreGeneration = 0;
  private deadLetterRestoreGeneration = 0;
  private deadLetterRemovalState = { pending: 0, acknowledged: new Set<string>() };
  private storageLifecycleGeneration = 0;
  private readonly retryingDeadLetterIdentities = new Set<string>();
  private readonly restoreBarrier = new ActionQueueRestoreBarrierController();
  private readonly exactOwnerMutation = new ActionQueueExactOwnerMutationController({
    getCurrentOwnerUserId: () => this.getCurrentOwnerUserId(),
    captureCurrentOwnerStorageFence: () => this.captureCurrentOwnerStorageFence(),
    persistQueueMutationForOwner: (ownerUserId, updater) =>
      this.ownerStorage.persistQueueMutationForOwner(ownerUserId, updater, this.ownerStorageRuntime()),
    publishCurrentOwnerQueue: queue => {
      this.ctx.pendingActions.set(queue); this.ctx.queueSize.set(queue.length);
      this.syncSentryContextSafely('persist-owner-queue', { ownerUserId: this.getCurrentOwnerUserId() });
    },
  });
  private readonly frozenRetry = new ActionQueueFrozenRetryController({
    logger: this.logger,
    toast: this.toast,
    isQueueFrozen: () => this.queueFrozen(),
    saveQueueToStorage: () => this.saveQueueToStorage(),
  });
  /** 重试裁决逻辑（错误分类 → 重试/延后/死信）委托给非 DI 控制器 */
  private readonly retrySettlement = new ActionQueueRetrySettlementController({
    logger: this.logger,
    toast: this.toast,
    updatePendingActions: (updater) => this.ctx.pendingActions.update(updater),
    saveQueueToStorage: () => this.saveQueueToStorage(),
    moveToDeadLetter: (action, reason) => this.moveToDeadLetter(action, reason),
    scheduleRetry: (delay) => this.scheduleRetry(delay),
    getActionLabel: (action) => this.getActionLabel(action),
    getCurrentOwnerUserId: () => this.getCurrentOwnerUserId(),
    persistQueueMutationForOwner: (ownerUserId, updater) => this.persistQueueMutationForOwner(ownerUserId, updater),
    applyPersistedQueue: queue => {
      this.ctx.pendingActions.set(queue); this.ctx.queueSize.set(queue.length); this.ctx.syncSentryContext();
    },
    stageDeadLetter: (action, reason, ownerUserId) => this.stageDeadLetterDurablyForOwner(action, reason, ownerUserId),
    restoreTerminalTargetPending: (action, ownerUserId, fence) =>
      this.restoreTerminalTargetPendingDurablyForOwner(action, ownerUserId, fence),
    captureCurrentOwnerStorageFence: () => this.captureCurrentOwnerStorageFence(),
    notifyDeadLetterMoved: (item, reason) => this.deadLetterNotifier.handleDeadLetterMoved(item, reason),
    failClosed: reason => this.freezeQueueWrites(reason),
  });
  private readonly processingMutations: ActionQueueProcessingMutationRuntime = {
    updatePendingActions: updater => this.ctx.pendingActions.update(updater),
    getDeadLetters: () => this.deadLetterQueue(),
    updateDeadLetters: updater => this.deadLetterQueue.update(updater),
    setDeadLetterSize: size => this.deadLetterSize.set(size),
    saveQueue: () => this.saveQueueToStorage(),
    saveDeadLetters: () => this.saveDeadLetterToStorage(),
    syncSentryContext: () => this.ctx.syncSentryContext(),
    getCurrentOwnerUserId: () => this.getCurrentOwnerUserId(),
    persistQueueMutationForOwner: (ownerUserId, updater) =>
      this.persistQueueMutationForOwner(ownerUserId, updater),
    settleRetry: (action, error) => this.retrySettlement.handleRetryDurably(action, error),
    freezeQueueWrites: () => this.freezeQueueWrites('storage_failure'),
    warn: (message, context) => this.logger.warn(message, context),
    warnSafely: (message, context) => this.warnSafely(message, context),
  };
  // ========== 来自主服务的上下文引用 ==========
  private _ctx: ActionQueueContext | null = null;
  /** 安全访问上下文，未初始化时抛出明确错误而非 undefined 崩溃 */
  private get ctx(): ActionQueueContext {
    if (!this._ctx) {
      throw new Error('[ActionQueueStorage] ctx 未初始化，请确保 ActionQueueService 已完成构造');
    }
    return this._ctx;
  }
  /**
   * 初始化上下文引用（由 ActionQueueService 构造时调用）
   */
  init(ctx: ActionQueueContext): void {
    this._ctx = ctx;
  }

  // ========== 回调注册 ==========

  /** 注册失败通知回调，返回取消订阅函数 */
  onFailure(callback: (item: DeadLetterItem) => void): () => void {
    this.failureCallbacks.push(callback);
    return () => {
      const idx = this.failureCallbacks.indexOf(callback);
      if (idx >= 0) this.failureCallbacks.splice(idx, 1);
    };
  }

  /** 注册存储失败回调（逃生模式） */
  onStorageFailure(callback: (data: { queue: QueuedAction[]; deadLetter: DeadLetterItem[] }) => void): void {
    this.storageFailureCallback = callback;
  }

  private ownerRuntimeInstance: ActionQueueOwnerStorageRuntime | null = null;

  private ownerStorageRuntime(): ActionQueueOwnerStorageRuntime {
    if (this.ownerRuntimeInstance) return this.ownerRuntimeInstance;
    this.ownerRuntimeInstance = {
      pendingActions: () => this.ctx.pendingActions(),
      setPendingActions: (queue) => this.ctx.pendingActions.set(queue),
      setQueueSize: (size) => this.ctx.queueSize.set(size),
      deadLetterQueue: () => this.deadLetterQueue(),
      setDeadLetterQueue: (queue) => this.deadLetterQueue.set(queue),
      setDeadLetterSize: (size) => this.deadLetterSize.set(size),
      syncSentryContext: () => this.ctx.syncSentryContext(),
      freezeQueueWrites: (reason) => this.freezeQueueWrites(reason),
      clearQueueFreeze: () => this.clearQueueFreeze(),
      triggerStorageFailureEscapeMode: () => this.triggerStorageFailureEscapeMode(),
      saveQueueToStorage: () => this.saveQueueToStorage(),
      requestQueueProcessing: (reason) => this.requestQueueProcessing(reason),
    };
    return this.ownerRuntimeInstance;
  }

  private automaticRetryProcessing = false;
  get isAutomaticRetryProcessing(): boolean { return this.automaticRetryProcessing; }

  private async processQueueFromScheduler(reason?: string): Promise<unknown> {
    const previous = this.automaticRetryProcessing;
    this.automaticRetryProcessing = reason === 'retry-timer';
    try {
      return await this.ctx.processQueue();
    } finally {
      this.automaticRetryProcessing = previous;
    }
  }

  private schedulerRuntime(): ActionQueueSchedulerRuntime {
    return {
      isOnline: () => this._isOnline,
      setOnline: (online) => { this._isOnline = online; },
      processQueue: reason => this.processQueueFromScheduler(reason),
      scheduleRetry: (delay, reason) => this.scheduleRetry(delay, reason),
      clearRetryTimer: () => this.clearRetryTimer(),
    };
  }

  private getCurrentOwnerUserId(): string {
    return this.ownerStorage.getCurrentOwnerUserId();
  }

  private canPersistCurrentOwner(): boolean {
    return this.ctx.canPersistCurrentOwner?.() ?? true;
  }

  private captureCurrentOwnerStorageFence(): (() => boolean) | null {
    const capture = this.ctx.captureCurrentOwnerStorageFence;
    return capture ? capture() : this.canPersistCurrentOwner()
      ? () => this.canPersistCurrentOwner() : null;
  }

  private warnSafely(message: string, ...args: unknown[]): void {
    try {
      this.logger.warn(message, ...args);
    } catch {
      // Observability failures must not break durable queue state transitions.
    }
  }

  async persistQueueSnapshotForOwner(ownerUserId: string, queue: QueuedAction[]): Promise<boolean> {
    if (ownerUserId === this.getCurrentOwnerUserId() && !this.canPersistCurrentOwner()) return false;
    return this.ownerStorage.persistQueueSnapshotForOwner(
      ownerUserId,
      queue,
      this.ownerStorageRuntime(),
    );
  }

  async persistQueueMutationForOwner(
    ownerUserId: string,
    updater: (queue: QueuedAction[]) => QueuedAction[],
  ): Promise<QueuedAction[] | null> {
    return this.exactOwnerMutation.persistLegacy(ownerUserId, updater);
  }

  persistExactQueueMutationForOwner(
    ownerUserId: string,
    updater: (queue: QueuedAction[]) => QueuedAction[],
  ): Promise<ActionQueueExactOwnerMutationResult> {
    return this.exactOwnerMutation.persistExact(ownerUserId, updater);
  }

  persistQueueMutationStrictlyForOwner(
    ownerUserId: string,
    updater: (queue: QueuedAction[]) => QueuedAction[],
  ): Promise<QueueBackupStrictUpdateResult> {
    if (ownerUserId === this.getCurrentOwnerUserId() && !this.canPersistCurrentOwner()) return Promise.resolve({ status: 'storage-failed' });
    return this.ownerStorage.persistQueueMutationStrictlyForOwner(
      ownerUserId,
      updater,
      this.ownerStorageRuntime(),
    );
  }

  async settleSuccessfulActionForOwner(ownerUserId: string, actionId: string): Promise<boolean> {
    return this.ownerStorage.settleSuccessfulActionForOwner(
      ownerUserId,
      actionId,
      this.ownerStorageRuntime(),
    );
  }

  async loadQueueSnapshotForOwner(ownerUserId: string): Promise<QueuedAction[]> {
    return this.ownerStorage.loadQueueSnapshotForOwner(ownerUserId, this.ownerStorageRuntime());
  }

  /**
   * Prevent ActionQueue workers from consuming a freshly persisted recovery replacement before
   * the originating conflict archive is sealed. The barrier is owner-scoped and in-memory; callers
   * must release it in a finally path and explicitly request processing afterwards.
   */
  beginRecoveryProcessingBarrier(ownerUserId: string): (() => void) | null {
    if (!ownerUserId || this.getCurrentOwnerUserId() !== ownerUserId) return null;
    let active = true;
    this.recoveryProcessingBarriers.set(
      ownerUserId,
      (this.recoveryProcessingBarriers.get(ownerUserId) ?? 0) + 1,
    );
    return () => {
      if (!active) return;
      active = false;
      const remaining = (this.recoveryProcessingBarriers.get(ownerUserId) ?? 1) - 1;
      if (remaining > 0) this.recoveryProcessingBarriers.set(ownerUserId, remaining);
      else this.recoveryProcessingBarriers.delete(ownerUserId);
    };
  }

  isRecoveryProcessingDeferred(ownerUserId: string): boolean {
    return ownerUserId === this.getCurrentOwnerUserId()
      && (this.recoveryProcessingBarriers.get(ownerUserId) ?? 0) > 0;
  }

  async readPendingActionsForRecovery(ownerUserId: string): Promise<QueuedAction[] | null> {
    try {
      const persisted = await this.loadQueueSnapshotForOwner(ownerUserId);
      const memory = ownerUserId === this.getCurrentOwnerUserId() ? this.ctx.pendingActions() : [];
      const durableFocus = persisted.filter(action => action.entityType === 'focus-session');
      // Recovery must move each durable operation exactly once. An in-memory Dock projection
      // includes optional undefined properties which JSON mirrors omit; those are observations
      // of the same row, not additional move targets. Keep the durable representation unchanged.
      if (new Set(durableFocus.map(action => action.id)).size !== durableFocus.length
        || new Set(durableFocus.map(action => action.operationId)).size !== durableFocus.length) return null;
      const memoryOnly: QueuedAction[] = [];
      for (const action of memory) {
        if (action.entityType !== 'focus-session') { memoryOnly.push(action); continue; }
        const matches = durableFocus.filter(candidate => candidate.id === action.id
          || candidate.operationId === action.operationId);
        if (matches.length !== 1) return null;
        const durable = matches[0];
        const signature = focusRecoveryComparisonSignature(action);
        if (signature === null || durable.id !== action.id || durable.operationId !== action.operationId
          || signature !== focusRecoveryComparisonSignature(durable)) return null;
      }
      const merged = [...persisted, ...memoryOnly];
      return [...new Map(merged.map(action => [canonicalizePersistedValue(action), action])).values()];
    } catch {
      // eslint-disable-next-line no-restricted-syntax -- This recovery reader represents an unavailable durable pending queue as null; callers retain evidence.
      return null;
    }
  }

  async readDeadLetterForRecovery(
    itemId: string,
    observed?: DeadLetterItem,
  ): Promise<
    | { status: 'ready'; item: DeadLetterItem }
    | { status: 'source-missing' | 'ambiguous' | 'storage-unavailable' }
  > {
    const ownerUserId = this.getCurrentOwnerUserId();
    if (!ownerUserId || !itemId) return { status: 'source-missing' };
    const observedDigest = observed ? getDeadLetterRecoveryMatchDigest(ownerUserId, observed) : null;
    const candidates = new Map<string, DeadLetterItem>();
    let sourceRead = false;
    const add = (items: unknown): boolean => {
      if (!Array.isArray(items)) return false;
      sourceRead = true;
      for (const candidate of items) {
        if (!candidate || typeof candidate !== 'object') continue;
        const item = candidate as DeadLetterItem;
        if (item.action?.id !== itemId) continue;
        try {
          const digest = getDeadLetterRecoveryMatchDigest(ownerUserId, item);
          if (observedDigest !== null && digest !== observedDigest) continue;
          candidates.set(digest, item);
        } catch { /* Ignore malformed rows without hiding durable valid evidence. */ }
      }
      return true;
    };
    add(this.deadLetterQueue());
    const backup = await this.queueBackup.restoreDeadLetters(ownerUserId).catch(() => null);
    if (backup === null) {
      if (!sourceRead) return { status: 'storage-unavailable' };
    } else {
      add(backup);
    }
    try {
      const raw = typeof localStorage === 'undefined' ? null
        : localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerUserId}`);
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return { status: 'storage-unavailable' };
        add(parsed);
      }
    } catch {
      return { status: 'storage-unavailable' };
    }
    if (candidates.size === 0) return { status: 'source-missing' };
    if (candidates.size > 1) return { status: 'ambiguous' };
    return { status: 'ready', item: structuredClone([...candidates.values()][0]) };
  }

  stageCurrentOwnerStorage(
    generation: number,
    ownerUserId: string,
    getCurrentGeneration: () => number,
  ): Promise<ActionQueueOwnerStorageStageResult> {
    return this.ownerStorage.stageCurrentOwnerStorage(
      generation,
      ownerUserId,
      getCurrentGeneration,
    );
  }

  captureCurrentOwnerStorageState(): ActionQueueOwnerStorageStagedState {
    return {
      queue: this.ctx.pendingActions(),
      queueSize: this.ctx.queueSize(),
      deadLetters: this.deadLetterQueue(),
      deadLetterSize: this.deadLetterSize(),
      queueFrozen: this.queueFrozen(),
      queueFreezeReason: this.queueFreezeReason(),
    };
  }

  publishCurrentOwnerStorageState(state: ActionQueueOwnerStorageStagedState): void {
    this.ctx.pendingActions.set(state.queue as QueuedAction[]);
    this.ctx.queueSize.set(state.queueSize);
    this.deadLetterQueue.set(state.deadLetters as DeadLetterItem[]);
    this.deadLetterSize.set(state.deadLetterSize);
    this.queueFrozen.set(state.queueFrozen);
    this.queueFreezeReason.set(state.queueFreezeReason);
    this.ownerStorage.adoptSnapshotOrigin(this.getCurrentOwnerUserId(), state.originBaseline, this.ownerStorageRuntime());
  }

  currentOwnerStorageStateMatches(state: ActionQueueOwnerStorageStagedState): boolean {
    return haveSameActionQueueOwnerStorageState(state, this.captureCurrentOwnerStorageState());
  }

  async settleProjectDeleteSuccessForOwner(
    ownerUserId: string,
    projectId: string,
    actionId?: string,
  ): Promise<number> {
    return this.ownerStorage.settleProjectDeleteSuccessForOwner(
      ownerUserId,
      projectId,
      actionId,
      this.ownerStorageRuntime(),
    );
  }

  async settleFailedActionForOwner(
    ownerUserId: string,
    action: QueuedAction,
    error: string | QueueRetryError
  ): Promise<'retry' | 'dead-letter' | 'missing'> {
    return this.ownerStorage.settleFailedActionForOwner(
      ownerUserId,
      action,
      error,
      this.ownerStorageRuntime(),
    );
  }

  async appendActionForOwner(ownerUserId: string, action: QueuedAction): Promise<void> {
    await this.ownerStorage.appendActionForOwner(
      ownerUserId,
      action,
      this.ownerStorageRuntime(),
    );
  }

  restoreDeadLettersFromBackupItems(items: unknown[], ownerUserId: string): number {
    if (ownerUserId === this.getCurrentOwnerUserId() && !this.canPersistCurrentOwner()) return 0;
    if (typeof localStorage === 'undefined') {
      return this.ownerStorage.restoreDeadLettersFromBackupItems(
        ownerUserId,
        items,
        this.ownerStorageRuntime(),
      );
    }

    const writer = beginLocalBackupUiRestoreWriter(ownerUserId, 'action-queue', {
      heartbeat: false,
    });
    try {
      return this.ownerStorage.restoreDeadLettersFromBackupItems(
        ownerUserId,
        items,
        this.ownerStorageRuntime(),
      );
    } finally {
      writer.release();
    }
  }

  /** Publish a durable restore only into the owner/session that began it. */
  async runDeadLetterRestoreForOwner<T>(
    ownerUserId: string,
    restore: (checkpoint: () => Promise<void>) => Promise<T>,
    checkpoint: () => Promise<void>,
  ): Promise<T> {
    const fence = this.captureCurrentOwnerStorageFence();
    const generation = ++this.deadLetterRestoreGeneration;
    const assertCurrent = (): void => {
      if (!fence?.() || ownerUserId !== this.getCurrentOwnerUserId()
        || generation !== this.deadLetterRestoreGeneration) {
        throw new LocalBackupUiRestoreOwnershipLostError('dead-letter restore owner/session changed');
      }
    };
    const guardedCheckpoint = async (): Promise<void> => {
      assertCurrent(); await checkpoint(); assertCurrent();
    };
    await guardedCheckpoint();
    this.restoreBarrier.beginDeadLetters(generation);
    const result = await restore(guardedCheckpoint);
    await guardedCheckpoint();
    const restored = dedupeExactPersistedValues(await readFocusArchiveRestoredDeadLetters(ownerUserId));
    await guardedCheckpoint();
    this.deadLetterQueue.set(restored);
    this.deadLetterSize.set(restored.length);
    this.finishDeadLetterRestore(generation, 'ready');
    this.syncSentryContextSafely('restore-owner-dead-letters');
    return result;
  }

  // ========== 死信队列公共操作 ==========

  clearDeadLetterQueue(): void {
    const ownerUserId = this.getCurrentOwnerUserId();
    const fence = this.captureCurrentOwnerStorageFence();
    if (!this.isCurrentOwnerStorageFence(ownerUserId, fence)) return;
    const preserved = dedupeExactPersistedValues(
      this.deadLetterQueue().filter(item => requiresExplicitConflictRecovery(item)),
    );
    const observed = dedupeExactPersistedValues(
      this.deadLetterQueue().filter(item => !requiresExplicitConflictRecovery(item)),
    );
    this.deadLetterQueue.set(preserved);
    this.deadLetterSize.set(preserved.length);
    this.removeDeadLettersExactlyInBackground(observed, ownerUserId, fence, 'clear-dead-letter-queue');
    this.saveDeadLetterMutationSafely('clear-dead-letter-queue', {
      preservedConflictRecoveries: preserved.length,
    });
    this.syncSentryContextSafely('clear-dead-letter-queue', {
      preservedConflictRecoveries: preserved.length,
    });
  }

  async retryDeadLetter(itemId: string, observed?: DeadLetterItem): Promise<boolean> {
    return this.retryDeadLetterObserved(itemId, observed, false, []);
  }

  async retryDeadLetterWithSupersessions(
    itemId: string,
    observed: DeadLetterItem,
    reservations: readonly RetryQueueSupersessionReservation[],
  ): Promise<boolean> {
    const ownerUserId = this.getCurrentOwnerUserId();
    if (!isTaskReplayIdentityConflictDeadLetter(observed)
      || !this.taskReplaySupersessionsMatch(observed, ownerUserId, reservations)) return false;
    const archives = await this.queueBackup.restoreTaskReplayIdentityConflictArchives(ownerUserId);
    if (!archives) return false;
    const archive = archives.find(entry =>
      entry.decision === 'use-action-payload-preserve-conflict'
      && canonicalizePersistedValue(entry.item) === canonicalizePersistedValue(observed));
    const archivedReservation = archive ? buildTaskReplaySupersessionReservation(archive) : null;
    if (!archive || !archivedReservation || reservations.length !== 1
      || canonicalizePersistedValue(archivedReservation) !== canonicalizePersistedValue(reservations[0])) {
      return false;
    }
    return this.retryDeadLetterObserved(itemId, observed, true, reservations);
  }

  async retryArchivedTaskReplayConflict(
    itemId: string,
    observed: DeadLetterItem,
  ): Promise<boolean> {
    const ownerUserId = this.getCurrentOwnerUserId();
    if (!isTaskReplayIdentityConflictDeadLetter(observed)) return false;
    const archives = await this.queueBackup.restoreTaskReplayIdentityConflictArchives(ownerUserId);
    if (!archives) return false;
    const match = archives.find(entry =>
      entry.decision === 'use-action-payload-preserve-conflict'
      && entry.retryCandidates.length === 0
      && canonicalizePersistedValue(entry.item) === canonicalizePersistedValue(observed));
    if (!match) return false;
    return this.retryDeadLetterObserved(itemId, observed, true, []);
  }

  private async retryDeadLetterObserved(
    itemId: string,
    observed: DeadLetterItem | undefined,
    allowPreservedConflict: boolean,
    reservations: readonly RetryQueueSupersessionReservation[],
  ): Promise<boolean> {
    const ownerUserId = this.getCurrentOwnerUserId();
    const fence = this.captureCurrentOwnerStorageFence();
    let matches = dedupeDeadLettersByMatchDigest(ownerUserId, this.deadLetterQueue().filter(item => item.action.id === itemId
      && (!observed || getDeadLetterRecoveryMatchDigest(ownerUserId, item) === getDeadLetterRecoveryMatchDigest(ownerUserId, observed))));
    if (matches.length === 0) {
      const durable = await this.readDeadLetterForRecovery(itemId, observed);
      if (durable.status === 'ready') matches = [durable.item];
    }
    if (matches.length > 1) {
      try {
        const archive = await this.queueBackup.readFocusConflictArchiveRecordForOwner(ownerUserId);
        if (archive !== null) {
          const proven = matches.filter(candidate => {
            try { return filterArchivedFocusDeadLetters([candidate], archive).length === 0; }
            catch { return false; }
          });
          if (proven.length === 1) matches = proven;
        }
      } catch (error) {
        this.warnSafely('死信身份核验未确认，保留所有原操作', { actionId: itemId, ownerUserId, error });
        return false;
      }
    }
    if (matches.length !== 1 || !this.isCurrentOwnerStorageFence(ownerUserId, fence)) return false;
    const item = structuredClone(matches[0]);
    if (!allowPreservedConflict && requiresExplicitConflictRecovery(item)) return false;
    if (reservations.length > 0 && !this.taskReplaySupersessionsMatch(item, ownerUserId, reservations)) return false;
    const identity = getDeadLetterRecoveryDigest(ownerUserId, item);
    const projectKey = item.action.entityType === 'project'
      ? this.projectConflictEntityKey(ownerUserId, item.action.entityId) : null;
    if (this.retryingDeadLetterIdentities.has(identity)
      || (projectKey !== null && this.activeProjectConflictSettlements.has(projectKey))) return false;
    this.retryingDeadLetterIdentities.add(identity);
    try {
      return await this.retryObservedDeadLetter(item, itemId, ownerUserId, fence, reservations);
    } catch (error) {
      this.warnSafely('死信重试未确认，保留原操作', { actionId: itemId, ownerUserId, error });
      return false;
    } finally {
      this.retryingDeadLetterIdentities.delete(identity);
    }
  }

  private taskReplaySupersessionsMatch(
    item: DeadLetterItem,
    ownerUserId: string,
    reservations: readonly RetryQueueSupersessionReservation[],
  ): boolean {
    return reservations.length > 0 && reservations.every(reservation =>
      reservation.ownerUserId === ownerUserId
      && reservation.entityType === 'task'
      && reservation.entityId === item.action.entityId
      && reservation.actionId === item.action.id
      && reservation.actionOperationId === item.action.operationId
      && reservation.token.length > 0
      && reservation.retryItems.length > 0
      && reservation.retryItems.every(identity =>
        identity.id.length > 0 && identity.operationId.length > 0))
      && new Set(reservations.flatMap(reservation => reservation.retryItems.map(identity => identity.id))).size
        === reservations.reduce((count, reservation) => count + reservation.retryItems.length, 0);
  }

  private async retryObservedDeadLetter(
    item: DeadLetterItem,
    itemId: string,
    ownerUserId: string,
    fence: (() => boolean) | null,
    reservations: readonly RetryQueueSupersessionReservation[] = [],
  ): Promise<boolean> {
    const baseResetAction = buildDeadLetterRetryAction(item.action, createSyncOperationId);
    const resetAction: QueuedAction = reservations.length > 0
      ? { ...baseResetAction, retryQueueSupersessions: structuredClone([...reservations]) }
      : baseResetAction;
    const projectRetry = item.action.entityType === 'project'
      ? await this.persistProjectDeadLetterRetry(ownerUserId, resetAction) : undefined;
    if (projectRetry === false || projectRetry === null) return false;
    const persistedQueue = projectRetry === undefined
      ? await this.persistQueueMutationForOwner(ownerUserId,
        queue => upsertDeadLetterRetryAction(queue, resetAction))
      : projectRetry;
    if (persistedQueue === null || !this.isCurrentOwnerStorageFence(ownerUserId, fence)) return false;
    this.ctx.pendingActions.set(persistedQueue);
    this.ctx.queueSize.set(persistedQueue.length);
    this.deadLetterQueue.update(queue => removeObservedDeadLetters(queue, [item], ownerUserId));
    this.deadLetterSize.set(this.deadLetterQueue().length);
    this.removeDeadLettersExactlyInBackground([item], ownerUserId, fence, 'retry-dead-letter');
    this.saveDeadLetterAfterRetry(itemId, ownerUserId);
    this.syncSentryContextAfterDeadLetterRetry(itemId, ownerUserId);
    this.triggerDeadLetterRetryProcessing(itemId, ownerUserId);
    return true;
  }

  private async persistProjectDeadLetterRetry(ownerUserId: string, action: QueuedAction): Promise<QueuedAction[] | null | false> {
    const fence = this.captureCurrentOwnerStorageFence(), generation = this.deadLetterRestoreGeneration;
    const isCurrent = (): boolean => !!fence?.() && ownerUserId === this.getCurrentOwnerUserId()
      && generation === this.deadLetterRestoreGeneration;
    if (!isCurrent()) return null;
    try {
      const fallback = await this.loadQueueSnapshotForOwner(ownerUserId);
      if (!isCurrent()) return null;
      const result = await this.queueBackup.retryProjectDeadLetterForOwner(ownerUserId, action, fallback, isCurrent);
      if (!isCurrent() || !('queue' in result)) return null;
      if (result.status === 'identity-conflict') {
        this.warnSafely('项目死信与冲突归档身份不一致，保留证据供检查并跳过重试', { actionId: action.id, ownerUserId });
        return false;
      }
      saveLocalQueueMirrorForOwner(ownerUserId, result.queue, this.ownerStorageRuntime(), {
        logger: this.logger, getScopedStorageKey: (base, owner) => this.ownerStorage.getScopedStorageKey(base, owner),
      });
      this.ctx.pendingActions.set(result.queue); this.ctx.queueSize.set(result.queue.length);
      if (result.status === 'archived') {
        this.refreshArchivedProjectDeadLetters(result.record, isCurrent);
        this.warnSafely('项目失败操作已保留为冲突解决归档，跳过重复重试', { actionId: action.id, ownerUserId });
        return false;
      }
      if (result.status === 'intent-retained') {
        this.warnSafely('项目失败操作与现有 pending 意图不同，保留两份证据并跳过重试', { actionId: action.id, ownerUserId });
        return false;
      }
      return result.queue;
    } catch (error) {
      this.warnSafely('项目死信重试无法验证耐久状态，保留原始证据', { actionId: action.id, ownerUserId, error });
      return false; // No localStorage-only fallback may replay an unverified original.
    }
  }

  private refreshArchivedProjectDeadLetters(record: FocusConflictArchiveRecord, isCurrent: () => boolean): void {
    const keep = (item: DeadLetterItem): boolean => {
      try { return filterArchivedFocusDeadLetters([item], { ...record, archives: [] }).length > 0; }
      catch { return true; }
    };
    if (!isCurrent()) return;
    if (typeof localStorage !== 'undefined') {
      const key = this.ownerStorage.getScopedStorageKey(LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY, record.ownerUserId);
      const raw = localStorage.getItem(key), mirror: unknown = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(mirror)) return;
      localStorage.setItem(key, JSON.stringify((mirror as DeadLetterItem[]).filter(keep)));
    }
    if (!isCurrent()) return;
    this.deadLetterQueue.update(items => items.filter(keep));
    this.deadLetterSize.set(this.deadLetterQueue().length);
  }

  private saveDeadLetterAfterRetry(itemId: string, ownerUserId: string): void {
    this.saveDeadLetterMutationSafely('retry-dead-letter', {
      actionId: itemId,
      ownerUserId,
    });
  }

  private saveDeadLetterMutationSafely(operation: string, metadata: Record<string, unknown> = {}): void {
    try {
      if (this.saveDeadLetterToStorage()) {
        return;
      }
      this.warnSafely('死信队列持久化失败，已保留当前内存状态等待后续恢复', {
        operation,
        ...metadata,
      });
    } catch (error) {
      this.warnSafely('死信队列持久化异常，已保留当前内存状态等待后续恢复', {
        operation,
        ...metadata,
        error,
      });
    }
  }

  private syncSentryContextAfterDeadLetterRetry(itemId: string, ownerUserId: string): void {
    this.syncSentryContextSafely('retry-dead-letter', {
      actionId: itemId,
      ownerUserId,
    });
  }

  private syncSentryContextSafely(operation: string, metadata: Record<string, unknown> = {}): void {
    try {
      this.ctx.syncSentryContext();
    } catch (error) {
      this.warnSafely('死信队列 Sentry 上下文同步失败，已保留队列状态', {
        operation,
        ...metadata,
        error,
      });
    }
  }

  private triggerDeadLetterRetryProcessing(itemId: string, ownerUserId: string): void {
    if (!this._isOnline) {
      return;
    }
    try {
      void this.ctx.processQueue().catch(error => {
        this.warnSafely('死信重试后台处理失败，已保留 pending 队列等待后续触发', {
          actionId: itemId,
          ownerUserId,
          error,
        });
      });
    } catch (error) {
      this.warnSafely('死信重试后台处理触发失败，已保留 pending 队列等待后续触发', {
        actionId: itemId,
        ownerUserId,
        error,
      });
    }
  }

  dismissDeadLetter(itemId: string, selected?: DeadLetterItem): void {
    const ownerUserId = this.getCurrentOwnerUserId();
    const fence = this.captureCurrentOwnerStorageFence();
    if (!this.isCurrentOwnerStorageFence(ownerUserId, fence)) return;
    const matches = dedupeDeadLettersByMatchDigest(ownerUserId, this.deadLetterQueue().filter(item => item.action.id === itemId
      && (!selected || getDeadLetterRecoveryMatchDigest(ownerUserId, item) === getDeadLetterRecoveryMatchDigest(ownerUserId, selected))));
    if (matches.length !== 1) return;
    const item = matches[0];
    if (requiresExplicitConflictRecovery(item)) return;
    const observed = structuredClone(matches);
    this.deadLetterQueue.update(queue => removeObservedDeadLetters(queue, observed, ownerUserId));
    this.deadLetterSize.set(this.deadLetterQueue().length);
    this.removeDeadLettersExactlyInBackground(observed, ownerUserId, fence, 'dismiss-dead-letter');
    this.saveDeadLetterMutationSafely('dismiss-dead-letter', { actionId: itemId });
    this.syncSentryContextSafely('dismiss-dead-letter', { actionId: itemId });
  }

  /** Remove exact observed evidence; an unconfirmed durable write restores the source view. */
  private removeDeadLettersExactlyInBackground(
    observed: DeadLetterItem[],
    ownerUserId: string,
    fence: (() => boolean) | null,
    operation: string,
  ): void {
    if (observed.length === 0 || !this.isCurrentOwnerStorageFence(ownerUserId, fence)) return;
    const state = this.deadLetterRemovalState;
    const lifecycleGeneration = this.storageLifecycleGeneration;
    const isCurrent = (): boolean => this.storageLifecycleGeneration === lifecycleGeneration
      && this.isCurrentOwnerStorageFence(ownerUserId, fence);
    state.pending += 1;
    const finish = () => { if (--state.pending === 0) state.acknowledged.clear(); };
    try {
      void this.ownerStorage.removeDeadLettersExactlyForOwner(ownerUserId, observed).then(committed => {
        if (!isCurrent()) return;
        if (committed !== null) {
          for (const item of observed) state.acknowledged.add(getDeadLetterRecoveryMatchDigest(ownerUserId, item));
          this.deadLetterQueue.update(current => removeObservedDeadLetters(current, observed, ownerUserId));
          this.deadLetterSize.set(this.deadLetterQueue().length);
          return;
        }
        this.recoverUnconfirmedDeadLetterView(observed, ownerUserId);
        this.warnSafely('死信精确移除未确认，保留恢复证据等待重新加载', {
          operation,
          ownerUserId,
          count: observed.length,
        });
      }).catch(error => {
        if (isCurrent()) {
          this.recoverUnconfirmedDeadLetterView(observed, ownerUserId);
          this.warnSafely('死信精确移除异常，保留恢复证据等待重新加载', {
            operation,
            ownerUserId,
            error,
          });
        }
      }).finally(finish);
    } catch (error) {
      finish();
      if (isCurrent()) {
        this.recoverUnconfirmedDeadLetterView(observed, ownerUserId);
        this.warnSafely('死信精确移除触发失败，保留恢复证据等待重新加载', {
          operation,
          ownerUserId,
          error,
        });
      }
    }
  }

  private recoverUnconfirmedDeadLetterView(observed: DeadLetterItem[], ownerUserId: string): void {
    this.deadLetterQueue.update(current => recoverUnconfirmedDeadLetters(
      current, observed, ownerUserId, this.deadLetterRemovalState.acknowledged));
    this.deadLetterSize.set(this.deadLetterQueue().length);
    this.saveDeadLetterMutationSafely('recover-unconfirmed-removal');
  }

  private isCurrentOwnerStorageFence(ownerUserId: string, fence: (() => boolean) | null): boolean {
    return this.getCurrentOwnerUserId() === ownerUserId && fence?.() === true;
  }

  private projectConflictEntityKey(ownerUserId: string, projectId: string): string {
    return canonicalizePersistedValue({ owner: ownerUserId, entityType: 'project', entityId: projectId });
  }

  async settleResolvedProjectDeadLetters(
    input: ProjectConflictResolutionSettlementInput, additionalFence: () => boolean,
  ): Promise<boolean> {
    const key = this.projectConflictEntityKey(input.ownerUserId, input.projectId);
    if (this.activeProjectConflictSettlements.has(key)) return false;
    this.activeProjectConflictSettlements.add(key);
    try {
      const fence = this.captureCurrentOwnerStorageFence();
      const generation = this.deadLetterRestoreGeneration;
      const preimage = canonicalizePersistedValue(this.deadLetterQueue());
      const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${input.ownerUserId}`;
      let rawMirror: string | null; let additionalDeadLetters: DeadLetterItem[];
      try {
        rawMirror = typeof localStorage === 'undefined' ? null : localStorage.getItem(mirrorKey);
        const mirror: unknown = rawMirror === null ? [] : JSON.parse(rawMirror);
        if (!Array.isArray(mirror)) return false;
        additionalDeadLetters = structuredClone([...this.deadLetterQueue(), ...mirror]);
      } catch { return false; }
      const isCurrent = (): boolean => additionalFence() && !!fence?.()
        && this.getCurrentOwnerUserId() === input.ownerUserId
        && generation === this.deadLetterRestoreGeneration
        && (typeof localStorage === 'undefined' || localStorage.getItem(mirrorKey) === rawMirror)
        && canonicalizePersistedValue(this.deadLetterQueue()) === preimage;
      if (!isCurrent()) return false;
      const result = await this.queueBackup.archiveResolvedProjectConflicts(input, isCurrent, additionalDeadLetters);
      if (!isCurrent()) return false;
      if (result.status === 'unproven') {
        this.warnSafely('保留历史项目死信：冲突解决缺少可证明的原操作身份', { projectId: input.projectId });
        return true;
      }
      if (result.status !== 'committed') return false;
      try {
        const combined = [...this.deadLetterQueue()];
        const signatures = new Set(combined.map(canonicalizePersistedValue));
        for (const item of result.deadLetters) {
          const signature = canonicalizePersistedValue(item);
          if (!signatures.has(signature)) { combined.push(item); signatures.add(signature); }
        }
        const retained = filterArchivedFocusDeadLetters(combined, result.record);
        if (typeof localStorage !== 'undefined') {
          const key = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${input.ownerUserId}`;
          const raw = localStorage.getItem(key);
          const mirror: unknown = raw === null ? [] : JSON.parse(raw);
          if (!Array.isArray(mirror)) return false;
          const merged = [...mirror, ...retained];
          const unique = [...new Map(merged.map(item => [canonicalizePersistedValue(item), item])).values()];
          localStorage.setItem(key, JSON.stringify(filterArchivedFocusDeadLetters(unique, result.record)));
        }
        this.deadLetterQueue.set(retained);
        this.deadLetterSize.set(retained.length);
        if (result.retainedActionIds.length) this.warnSafely('保留无法关联或较新的项目死信', {
          projectId: input.projectId, actionIds: result.retainedActionIds,
        });
        return true;
      } catch { return false; }
    } finally { this.activeProjectConflictSettlements.delete(key); }
  }

  private isPreservedRemoteFocusConflict(item: DeadLetterItem): boolean {
    return isPreservedRemoteFocusConflict(item);
  }

  async archiveRemoteFocusConflict(
    itemId: string,
    evidence: FocusConflictRemoteEvidence,
    options: {
      replacement?: FocusConflictLocalReplacement;
      observed?: DeadLetterItem;
      supersededAttempts?: DeadLetterItem[];
      isCurrent?: () => boolean;
    } = {},
  ): Promise<FocusConflictArchiveResult> {
    const ownerUserId = this.getCurrentOwnerUserId();
    const localMatches = dedupeExactPersistedValues(this.deadLetterQueue().filter(candidate => candidate.action.id === itemId
      && (!options.observed
        || getDeadLetterRecoveryDigest(ownerUserId, candidate)
          === getDeadLetterRecoveryDigest(ownerUserId, options.observed))));
    const uniqueLocalMatches = dedupeExactPersistedValues(localMatches);
    if (uniqueLocalMatches.length > 1) return { status: 'rejected', reason: 'identity-conflict' };
    let item = uniqueLocalMatches[0];
    if (!item) {
      const durable = await this.readDeadLetterForRecovery(itemId, options.observed);
      if (durable.status === 'ambiguous') return { status: 'rejected', reason: 'identity-conflict' };
      if (durable.status === 'ready') item = durable.item;
    }
    if (!item || !isRecoverableFocusConflict(item)) return { status: 'rejected', reason: 'source-missing' };
    if (options.replacement) {
      const replacement = options.replacement;
      const pending = this.ctx.pendingActions().filter(action =>
        action.operationId === replacement.operationId
        && action.entityType === 'focus-session'
        && action.entityId === item.action.entityId
        && action.type === 'update'
        && canonicalizePersistedValue(action.payload) === canonicalizePersistedValue(replacement.payload));
      if (pending.length !== 1) return { status: 'rejected', reason: 'replacement-missing' };
    }
    const supersededAttempts = [...new Map((options.supersededAttempts ?? [])
      .map(candidate => [canonicalizePersistedValue(candidate), candidate])).values()];
    const fence = this.captureCurrentOwnerStorageFence();
    const providedFence = options.isCurrent;
    const isCurrent = (): boolean => !!fence?.()
      && ownerUserId === this.getCurrentOwnerUserId()
      && (providedFence ? providedFence() : true);
    if (!isCurrent()) return { status: 'owner-stale' };
    const writer = beginLocalBackupUiRestoreWriter(ownerUserId, 'action-queue', { heartbeat: false });
    try {
      const result = await this.queueBackup.archiveFocusConflict(
        ownerUserId, item, evidence, isCurrent, options.replacement, supersededAttempts,
      );
      if (result.status !== 'archived' && result.status !== 'already-archived') return result;
      if (!isCurrent()) return { status: 'owner-stale' };
      const archiveRecord = await this.queueBackup.readFocusConflictArchiveRecordForOwner(ownerUserId);
      if (!archiveRecord
        || !archiveRecord.archives.some(candidate => candidate.archiveId === result.archive.archiveId)) {
        return { status: 'storage-failed' };
      }
      if (!isCurrent()) return { status: 'owner-stale' };
      const retained = this.mergeFocusArchiveSurvivors(
        filterArchivedFocusDeadLetters(this.deadLetterQueue(), archiveRecord), result.deadLetters,
      );
      if (typeof localStorage !== 'undefined') {
        const key = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerUserId}`;
        const raw = localStorage.getItem(key);
        const mirror: unknown = raw === null ? [] : JSON.parse(raw);
        if (!Array.isArray(mirror)) return { status: 'storage-failed' };
        const mirrorRetained = this.mergeFocusArchiveSurvivors(
          filterArchivedFocusDeadLetters(mirror, archiveRecord), retained,
        );
        localStorage.setItem(key, JSON.stringify(mirrorRetained));
      }
      this.deadLetterQueue.set(retained);
      this.deadLetterSize.set(retained.length);
      this.syncSentryContextSafely('archive-remote-focus-conflict', { archiveId: result.archive.archiveId });
      return { ...result, deadLetters: retained };
    } catch { return { status: 'storage-failed' }; }
    finally { writer.release(); }
  }

  private mergeFocusArchiveSurvivors(
    existing: readonly DeadLetterItem[], incoming: readonly DeadLetterItem[],
  ): DeadLetterItem[] {
    const seen = new Set<string>();
    return [...existing, ...incoming].filter(item => {
      // The localStorage mirror omits undefined object properties. Compare the complete
      // wire record so distinct payloads or failure observations remain separate.
      const wire = item.action.entityType === 'focus-session' ? focusRecoveryComparisonSignature(item) : null;
      const signature = wire === null ? 'exact:' + canonicalizePersistedValue(item) : 'wire:' + wire;
      if (seen.has(signature)) return false;
      seen.add(signature);
      return true;
    });
  }

  async archiveTaskReplayIdentityConflict(
    itemId: string,
    observed: DeadLetterItem,
    input: Omit<TaskReplayIdentityConflictArchiveInput, 'ownerUserId' | 'item'>,
    removeSource: boolean,
  ): Promise<TaskReplayIdentityConflictArchiveResult> {
    const ownerUserId = this.getCurrentOwnerUserId();
    const fence = this.captureCurrentOwnerStorageFence();
    let matches = dedupeDeadLettersByMatchDigest(ownerUserId, this.deadLetterQueue().filter(candidate =>
      candidate.action.id === itemId
      && getDeadLetterRecoveryMatchDigest(ownerUserId, candidate)
        === getDeadLetterRecoveryMatchDigest(ownerUserId, observed)));
    if (matches.length === 0) {
      const durable = await this.readDeadLetterForRecovery(itemId, observed);
      if (durable.status === 'ambiguous') return { status: 'rejected', reason: 'identity-conflict' };
      if (durable.status === 'ready') matches = [durable.item];
    }
    if (matches.length > 1) return { status: 'rejected', reason: 'identity-conflict' };
    if (matches.length !== 1 || !isTaskReplayIdentityConflictDeadLetter(matches[0])) {
      return { status: 'rejected', reason: 'source-missing' };
    }
    const item = structuredClone(matches[0]);
    const isCurrent = (): boolean => !!fence?.() && ownerUserId === this.getCurrentOwnerUserId();
    if (!isCurrent()) return { status: 'owner-stale' };
    const writer = beginLocalBackupUiRestoreWriter(ownerUserId, 'action-queue', { heartbeat: false });
    try {
      const result = await this.queueBackup.archiveTaskReplayIdentityConflict(
        ownerUserId, item, input, removeSource, isCurrent,
      );
      if (result.status !== 'archived' && result.status !== 'already-archived') return result;
      if (!isCurrent()) return { status: 'owner-stale' };
      if (!result.sourceRemoved) return result;
      const source = canonicalizePersistedValue(result.archive.item);
      const retained = dedupeExactPersistedValues(this.deadLetterQueue().filter(candidate =>
        canonicalizePersistedValue(candidate) !== source));
      const signatures = new Set(retained.map(canonicalizePersistedValue));
      for (const candidate of dedupeExactPersistedValues(result.deadLetters)) {
        const signature = canonicalizePersistedValue(candidate);
        if (!signatures.has(signature)) { retained.push(candidate); signatures.add(signature); }
      }
      if (typeof localStorage !== 'undefined') {
        const key = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerUserId}`;
        const raw = localStorage.getItem(key);
        const mirror: unknown = raw === null ? [] : JSON.parse(raw);
        if (!Array.isArray(mirror)) return { status: 'storage-failed' };
        const mirrorRetained = dedupeExactPersistedValues(mirror.filter(candidate =>
          canonicalizePersistedValue(candidate) !== source));
        const mirrorSignatures = new Set(mirrorRetained.map(canonicalizePersistedValue));
        for (const candidate of retained) {
          if (!mirrorSignatures.has(canonicalizePersistedValue(candidate))) mirrorRetained.push(candidate);
        }
        localStorage.setItem(key, JSON.stringify(dedupeExactPersistedValues(mirrorRetained)));
      }
      this.deadLetterQueue.set(retained);
      this.deadLetterSize.set(retained.length);
      this.syncSentryContextSafely('archive-task-replay-identity-conflict', {
        archiveId: result.archive.archiveId,
      });
      return { ...result, deadLetters: retained };
    } catch {
      return { status: 'storage-failed' };
    } finally {
      writer.release();
    }
  }

  hasDeadLetters(): boolean {
    return this.deadLetterQueue().length > 0;
  }

  markActionSyncState(actionId: string, syncState: OutboxSyncState): QueuedAction | null {
    return markQueuedActionSyncState(actionId, syncState, this.processingMutations);
  }

  // ========== 死信队列内部操作 ==========

  /**
   * 移动操作到死信队列
   * 按优先级策略：low 静默丢弃，normal 正常入队，critical 通知用户
   */
  moveToDeadLetter(action: QueuedAction, reason: string): void {
    const deadLetterItem = stageQueuedActionDeadLetter(action, reason, this.processingMutations);
    if (!deadLetterItem) return;

    this.ctx.dequeue(action.id);
    this.deadLetterNotifier.handleDeadLetterMoved(deadLetterItem, reason);
  }

  async moveToDeadLetterDurably(
    action: QueuedAction,
    reason: string,
    additionalFence: () => boolean = () => true,
  ): Promise<ActionQueueDurableRetrySettlementResult> {
    const ownerUserId = this.getCurrentOwnerUserId();
    const fence = this.captureCurrentOwnerStorageFence();
    const isCurrent = (): boolean => additionalFence()
      && this.getCurrentOwnerUserId() === ownerUserId && Boolean(fence?.());
    if (!isCurrent()) return 'missing';
    try {
      const authorized = await authorizeDeadLetterHandoffDurably({
        ownerUserId,
        action,
        authorizedAt: new Date().toISOString(),
        persistQueueMutationForOwner: (owner, update) =>
          this.persistQueueMutationForOwner(owner, queue => {
            if (!isCurrent()) throw new Error('Quarantine owner fence retired');
            return update(queue);
          }),
      });
      if (!isCurrent()) return 'missing';
      return await this.retrySettlement.quarantineDurably(authorized, reason, isCurrent);
    } catch (error) {
      if (!isCurrent()) return 'missing';
      this.warnSafely('持久化隔离授权失败，保留原队列', { actionId: action.id, error });
      this.freezeQueueWrites('storage_failure');
      return 'persistence-failed';
    }
  }

  private async restoreTerminalTargetPendingDurablyForOwner(
    action: QueuedAction,
    ownerUserId: string,
    fence: (() => boolean) | null,
  ): Promise<void> {
    if (action.syncState !== 'syncing') return;
    const expectedHandoff = canonicalizePersistedValue(action.localHandoff);
    let restored = false;
    const persisted = await this.ownerStorage.persistQueueMutationStrictlyForOwner(
      ownerUserId,
      queue => {
        const exact = queue.filter(item => hasExactActionIdentity(item, action)
          && canonicalizePersistedValue(item.localHandoff) === expectedHandoff
          && item.syncState === 'syncing');
        if (exact.length !== 1) return preserveQueueBackupWithoutWrite(queue);
        restored = true;
        return queue.map(item => item === exact[0] ? { ...item, syncState: 'pending_sync' } : item);
      },
      this.ownerStorageRuntime(),
    );
    if (persisted.status !== 'committed' || !restored) return;
    if (ownerUserId === this.getCurrentOwnerUserId() && fence?.()) {
      this.ctx.pendingActions.set(persisted.queue);
      this.ctx.queueSize.set(persisted.queue.length);
      this.ctx.syncSentryContext();
    }
  }
  private async stageDeadLetterDurablyForOwner(action: QueuedAction, reason: string, ownerUserId: string): Promise<DeadLetterItem | null> {
    return this.stageDeadLetterDurably(action, reason, ownerUserId);
  }

  private async stageDeadLetterDurably(action: QueuedAction, reason: string, ownerUserId = this.getCurrentOwnerUserId()): Promise<DeadLetterItem | null> {
    const fence = this.captureCurrentOwnerStorageFence();
    if (!fence?.() || !isDeadLetterHandoffAuthorized(action)) return null;
    const candidate = buildDeadLetterItem(action, reason, () => new Date().toISOString());
    const committed = await this.ownerStorage.appendDeadLetterRecoveryForOwner(ownerUserId, [candidate]);
    if (committed === null) return null;
    if (ownerUserId === this.getCurrentOwnerUserId() && fence()) {
      this.deadLetterQueue.set(committed);
      this.deadLetterSize.set(committed.length);
      this.syncSentryContextSafely('durable-dead-letter', { ownerUserId, actionId: action.id });
    }
    const expectedHandoff = canonicalizePersistedValue(candidate.action.localHandoff);
    const exact = committed.filter(item => hasExactActionIdentity(item.action, candidate.action)
      && item.action.timestamp === candidate.action.timestamp
      && item.action.localCommittedAt === candidate.action.localCommittedAt
      && canonicalizePersistedValue(item.action.localHandoff) === expectedHandoff);
    return exact.length === 1 ? exact[0] : null;
  }


  /**
   * 暂停依赖于失败 Create 的操作
   */
  pauseDependentActions(entityType: string, entityId: string, queue: QueuedAction[]): void {
    this.deadLetterNotifier.pauseDependentActions(entityType, entityId, queue);
  }

  // ========== 重试逻辑 ==========

  /**
   * 处理重试逻辑
   * 根据错误分类决定：重试 or 移入死信队列
   */
  handleRetry(action: QueuedAction, error: string | QueueRetryError): 'retry' | 'dead-letter' {
    return this.retrySettlement.handleRetry(action, error);
  }

  async handleRetryDurably(action: QueuedAction, error: string | QueueRetryError):
    Promise<ActionQueueDurableRetrySettlementResult> {
    return handleQueuedActionRetryDurably(action, error, this.processingMutations);
  }

  // ========== 错误分类（纯函数） ==========

  classifyError(error: string | QueueRetryError): QueueRetryErrorClassification {
    return classifyQueueRetryError(error);
  }

  private resolveBrowserSuspensionDelay(error?: QueueRetryError): number {
    return resolveBrowserSuspensionDelayPure(error);
  }

  getActionDescription(action: QueuedAction): string {
    return getActionDescriptionPure(action);
  }

  getActionLabel(action: QueuedAction): string {
    return getActionLabelPure(action);
  }

  // ========== 网络管理 ==========

  setupNetworkListeners(): void {
    this.scheduler.setupNetworkListeners(this.schedulerRuntime());
  }

  removeNetworkListeners(): void {
    this.scheduler.removeNetworkListeners();
  }

  // ========== 重试调度 ==========

  shouldDeferQueueProcessing(): boolean {
    return this.scheduler.shouldDeferQueueProcessing();
  }

  requestQueueProcessing(reason: string): void {
    pushStartupTrace('action_queue.storage_request', { reason });
    this.debugSafely('ActionQueue storage request', { reason });
    if (this.restoreBarrier.deferProcessing()) {
      pushStartupTrace('action_queue.storage_decision', { reason, decision: 'restore-barrier' });
      this.debugSafely('ActionQueue storage restore barrier', { reason, decision: 'deferred' });
      this.logger.debug('ActionQueue 恢复尚未完成，延后后台处理', { reason });
      return;
    }
    if (this.ctx.pendingActions().length === 0) {
      pushStartupTrace('action_queue.storage_decision', { reason, decision: 'empty' });
      this.debugSafely('ActionQueue storage empty suppression', {
        reason,
        decision: 'empty',
        pending: 0,
      });
      this.logger.debug('ActionQueue 为空，跳过后台处理', { reason });
      return;
    }
    pushStartupTrace('action_queue.storage_decision', {
      reason,
      decision: 'scheduler-forward',
      pending: this.ctx.pendingActions().length,
    });
    this.debugSafely('ActionQueue storage scheduler forward', {
      reason,
      decision: 'forward',
      pending: this.ctx.pendingActions().length,
    });
    this.scheduler.requestQueueProcessing(reason, this.schedulerRuntime());
  }

  private debugSafely(message: string, context: Record<string, unknown>): void {
    try {
      this.logger.debug(message, context);
    } catch {
      // Queue processing must not depend on observability.
    }
  }


  scheduleDeferredQueueProcessing(reason: string, explicitDelay?: number): void {
    const delay = explicitDelay ?? this.resolveBrowserSuspensionDelay();
    this.scheduler.scheduleDeferredQueueProcessing(reason, this.schedulerRuntime(), delay);
  }

  scheduleRetry(delay: number, reason = 'retry-timer'): void {
    this.scheduler.scheduleRetry(delay, () => this.requestQueueProcessing(reason));
  }

  clearRetryTimer(): void {
    this.scheduler.clearRetryTimer();
  }

  // ========== 存储操作 ==========

  /**
   * 保存队列到 localStorage
   * 处理 QuotaExceededError：尝试 IndexedDB 备份 → 逃生模式
   */
  saveQueueToStorage(): void | Promise<void> {
    if (!this.canPersistCurrentOwner()) return;
    const save = () => {
      if (this.restoreBarrier.deferQueueSave()) {
        this.logger.debug('ActionQueue 恢复尚未完成，跳过 transient full-snapshot 写入');
        return;
      }
      return this.ownerStorage.saveCurrentQueueToStorage(this.ownerStorageRuntime());
    };
    if (!getAccessibleLocalStorage()) return save();
    return localBackupUiRestoreWriterQuiescence.runSync(
      this.getCurrentOwnerUserId(), 'action-queue', save,
    );
  }

  /**
   * 从 localStorage 加载队列（含 IndexedDB 回退）
   */
  loadQueueFromStorage(): Promise<OwnerStorageRestoreOutcome> {
    const restoreOwnerUserId = this.getCurrentOwnerUserId();
    return trackLocalBackupUiRestoreWriterPromise(restoreOwnerUserId, 'action-queue', async () => {
      const restoreGeneration = ++this.queueRestoreGeneration;
      this.restoreBarrier.beginQueue(restoreGeneration);
      const outcome = await this.ownerStorage.loadCurrentQueueFromStorage(
        restoreGeneration,
        restoreOwnerUserId,
        () => this.queueRestoreGeneration,
        this.ownerStorageRuntime(),
      );
      this.finishQueueRestore(restoreGeneration, outcome);
      return outcome;
    });
  }

  private finishQueueRestore(restoreGeneration: number, outcome: OwnerStorageRestoreOutcome): void {
    this.applyRestoreBarrierRelease(this.restoreBarrier.finishQueue(restoreGeneration, outcome));
  }

  /** 保存死信队列到 localStorage */
  saveDeadLetterToStorage(): boolean {
    if (!this.canPersistCurrentOwner()) return false;
    const save = () => {
      if (this.restoreBarrier.deferDeadLetterSave()) {
        this.logger.debug('Dead-letter 恢复尚未完成，跳过 transient full-snapshot 写入');
        return false;
      }
      return this.ownerStorage.saveCurrentDeadLettersToStorage(this.ownerStorageRuntime());
    };
    return !getAccessibleLocalStorage()
      ? save()
      : localBackupUiRestoreWriterQuiescence.runSync(
          this.getCurrentOwnerUserId(), 'action-queue', save,
        );
  }

  /**
   * 从 localStorage 加载死信队列（含 TTL 清理）
   */
  loadDeadLetterFromStorage(): void {
    const restoreOwnerUserId = this.getCurrentOwnerUserId();
    void trackLocalBackupUiRestoreWriterPromise(restoreOwnerUserId, 'action-queue', async () => {
      const restoreGeneration = ++this.deadLetterRestoreGeneration;
      this.restoreBarrier.beginDeadLetters(restoreGeneration);
      const outcome = await this.ownerStorage.loadCurrentDeadLettersFromStorage(
        restoreGeneration,
        restoreOwnerUserId,
        () => this.deadLetterRestoreGeneration,
        this.ownerStorageRuntime(),
      );
      this.finishDeadLetterRestore(restoreGeneration, outcome);
    });
  }
  private finishDeadLetterRestore(restoreGeneration: number, outcome: OwnerStorageRestoreOutcome): void {
    this.applyRestoreBarrierRelease(this.restoreBarrier.finishDeadLetters(restoreGeneration, outcome));
  }

  private applyRestoreBarrierRelease(release: ActionQueueRestoreBarrierRelease): void {
    if (!this.canPersistCurrentOwner()) return;
    const runtime = this.ownerStorageRuntime();
    if (release.flushQueue) this.ownerStorage.saveCurrentQueueToStorage(runtime);
    if (release.flushDeadLetters) this.ownerStorage.saveCurrentDeadLettersToStorage(runtime);
    if (release.resumeProcessing) this.scheduler.requestQueueProcessing('owner-restore-ready', this.schedulerRuntime());
  }

  // ========== 存储失败逃生模式 ==========

  private triggerStorageFailureEscapeMode(): void {
    this.logger.error('【存储灾难】localStorage 和 IndexedDB 均不可用，进入逃生模式');
    this.storageFailure.set(true);
    this.freezeQueueWrites('storage_failure');
    this.toast.error(
      '🚨 存储失败 - 数据可能丢失',
      '浏览器存储不可用。请立即复制下方数据进行备份！',
      { duration: 0 }
    );

    if (this.storageFailureCallback) {
      try {
        this.storageFailureCallback({
          queue: this.ctx.pendingActions(),
          deadLetter: this.deadLetterQueue()
        });
      } catch (e) {
        this.logger.error('存储失败回调执行异常', e);
      }
    }
  }

  // ========== 状态重置 ==========

  /**
   * 冻结期定时重试落盘
   * 冻结后每 30s 重试一次 localStorage 写入，成功则自动解冻
   * 失败则指数退避（30s → 60s → 120s → max 5min），最多重试 10 次
   */
  startFrozenRetryTimer(): void {
    this.frozenRetry.start();
  }

  private stopFrozenRetryTimer(): void {
    this.frozenRetry.stop();
  }

  /**
   * 导出待同步操作为 JSON（逃生导出）
   * 用于队列冻结时用户手动下载备份
   */
  exportPendingActionsAsJson(): string {
    const ownerUserId = this.getCurrentOwnerUserId();
    const legacyActionReview = captureLegacyActionReviewForOwner(ownerUserId);
    const legacyActionReviewDeviceRecovery = captureLegacyActionReviewDeviceRecovery();
    const legacyRetryReviewDeviceRecovery = captureLegacyRetryReviewDeviceRecovery();
    return buildActionQueueEscapeExportJson({
      pendingActions: this.ctx.pendingActions(),
      deadLetterQueue: this.deadLetterQueue(),
      frozenState: this.queueFrozen(),
      freezeReason: this.queueFreezeReason(),
      ownerUserId,
      legacyActionReview,
      legacyActionReviewDeviceRecovery,
      ...(legacyRetryReviewDeviceRecovery.snapshots.length > 0
        ? { legacyRetryReviewDeviceRecovery }
        : {}),
      legacyActionReviewCoverage: legacyActionReview.foreignEvidenceCount > 0
        || legacyActionReviewDeviceRecovery.foreignEvidenceCount > 0
        ? 'incomplete'
        : legacyActionReview.verifiedAbsent && legacyActionReviewDeviceRecovery.verifiedAbsent
          ? 'verified-absent'
          : 'captured',
    });
  }

  async exportPendingActionsWithArchivesAsJson(): Promise<string> {
    const ownerUserId = this.getCurrentOwnerUserId();
    const fence = this.captureCurrentOwnerStorageFence();
    const generation = this.deadLetterRestoreGeneration;
    const input: ActionQueueEscapeExportInput = {
      pendingActions: this.ctx.pendingActions(), deadLetterQueue: this.deadLetterQueue(),
      frozenState: this.queueFrozen(), freezeReason: this.queueFreezeReason(), ownerUserId,
      focusConflictArchiveStatus: 'unavailable',
    };
    try {
      const stored = readOwnerScopedLegacyRetryReviewStorageValue(ownerUserId);
      input.legacyRetryReview = parseLegacyRetryReviewStorageValue(stored, ownerUserId);
      const legacyRetryReviewDeviceRecovery = captureLegacyRetryReviewDeviceRecovery();
      if (legacyRetryReviewDeviceRecovery.snapshots.length > 0) {
        input.legacyRetryReviewDeviceRecovery = legacyRetryReviewDeviceRecovery;
      }
      if (this.conflictStorage) {
        input.conflicts = await this.conflictStorage.getAllConflicts({ includeLegacyDigestEvidence: true });
        input.recoveryCoverage = 'queue-materials-and-evidence';
      }
    } catch (error) {
      // Queue evidence remains exportable, but the payload must say the
      // review/conflict material could not be captured completely.
      this.logger.warn('待核对记录或冲突证据读取失败，队列导出会明确标记覆盖范围受限', { error });
      input.legacyActionReviewCoverage = 'incomplete';
    }
    try {
      input.legacyActionReview = captureLegacyActionReviewForOwner(ownerUserId);
      input.legacyActionReviewDeviceRecovery = captureLegacyActionReviewDeviceRecovery();
      input.legacyActionReviewCoverage = input.legacyActionReview.foreignEvidenceCount > 0
        || input.legacyActionReviewDeviceRecovery.foreignEvidenceCount > 0
        ? 'incomplete'
        : input.legacyActionReview.verifiedAbsent && input.legacyActionReviewDeviceRecovery.verifiedAbsent
          ? 'verified-absent'
          : 'captured';
    } catch (error) {
      input.legacyActionReviewCoverage = 'incomplete';
      this.logger.warn('legacy ActionQueue review evidence capture failed; export marked incomplete', { error });
    }
    try {
      input.focusConflictArchives = await readFocusConflictArchiveBackupRecord(ownerUserId);
      input.focusConflictArchiveStatus = 'captured';
    } catch {
      // A failed archive read must not prevent exporting the still-recoverable runtime queue.
    }
    if (input.focusConflictArchiveStatus === 'captured') {
      try {
        const pending = filterArchivedFocusActions(input.pendingActions, input.focusConflictArchives ?? null);
        const deadLetters = filterArchivedFocusDeadLetters(input.deadLetterQueue, input.focusConflictArchives ?? null);
        input.pendingActions = pending; input.deadLetterQueue = deadLetters;
      } catch (error) {
        // Inspection keeps both originals; replay/restore still reject the conflicting identity.
        input.archiveIdentityConflict = { reason: 'archive-identity-conflict', message: String(error),
          pendingActionIds: input.pendingActions.map(action => action.id),
          deadLetterActionIds: input.deadLetterQueue.map(item => item.action.id) };
      }
    }
    if (!fence?.() || ownerUserId !== this.getCurrentOwnerUserId() || generation !== this.deadLetterRestoreGeneration) {
      throw new LocalBackupUiRestoreOwnershipLostError('escape export owner/session changed');
    }
    return buildActionQueueEscapeExportJson(input);
  }

  /**
   * 触发逃生导出下载
   */
  downloadEscapeExport(): void {
    void this.exportPendingActionsWithArchivesAsJson().then(json => {
      downloadActionQueueEscapeExport(json);
      this.toast.success('导出成功', '待同步数据已下载');
    }).catch((error: unknown) => {
      this.logger.error('逃生导出失败', error);
      this.toast.error('导出失败', '无法创建备份文件');
    });
  }

  reset(): void {
    this.ownerStorage.clearSnapshotOriginForOwner(this.getCurrentOwnerUserId(), this.ownerStorageRuntime());
    this.queueRestoreGeneration += 1;
    this.deadLetterRestoreGeneration += 1;
    this.storageLifecycleGeneration += 1;
    this.deadLetterRemovalState = { pending: 0, acknowledged: new Set<string>() };
    this.retryingDeadLetterIdentities.clear();
    this.recoveryProcessingBarriers.clear();
    this.restoreBarrier.reset();
    this.removeNetworkListeners();
    this.clearRetryTimer();
    this.stopFrozenRetryTimer();
    this.deadLetterQueue.set([]);
    this.deadLetterSize.set(0);
    this.storageFailure.set(false);
    this.queueFrozen.set(false);
    this.queueFreezeReason.set(null);
    this.networkAwareness.setStoragePressure(false, null);
    this.failureCallbacks.length = 0;
    this.storageFailureCallback = null;
    this._isOnline = true;

  }

  private freezeQueueWrites(reason: string): void {
    const wasAlreadyFrozen = this.queueFrozen() && this.queueFreezeReason() === reason;
    this.queueFrozen.set(true);
    this.queueFreezeReason.set(reason);
    this.networkAwareness.setStoragePressure(true, reason);
    if (!wasAlreadyFrozen) {
      captureDurableLocalWriteFailure(this.sentryLazyLoader, {
        operation: 'action-queue.persist',
        stage: 'queue-enqueue',
        reason: durableLocalWriteReasonFromStorageState(reason),
        entityType: 'unknown',
        status: 'blocked',
      });
    }
    // 启动冻结期定时重试
    this.startFrozenRetryTimer();
  }

  private clearQueueFreeze(): void {
    if (!this.queueFrozen()) {
      return;
    }
    const isCurrent = this._ctx?.captureCurrentOwnerStorageFence?.();
    const owner = this.getCurrentOwnerUserId();
    this.queueFrozen.set(false);
    this.storageFailure.set(false);
    this.queueFreezeReason.set(null);
    this.networkAwareness.setStoragePressure(false, null);
    this.stopFrozenRetryTimer();
    // 只在 durable 保存/读回确认后唤醒；owner 切换或重新冻结必须使通知失效。
    queueMicrotask(() => {
      if (isCurrent?.() && owner === this.getCurrentOwnerUserId() && !this.queueFrozen()) {
        this._ctx?.onStorageRecovered?.();
      }
    });
  }
}
