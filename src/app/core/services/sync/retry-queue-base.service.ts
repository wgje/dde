import { DestroyRef, inject, signal } from '@angular/core';
import { LoggerService } from '../../../../services/logger.service';
import { ToastService } from '../../../../services/toast.service';
import { AuthService } from '../../../../services/auth.service';
import { ProjectStateService } from '../../../../services/project-state.service';
import { BlackBoxSyncService } from '../../../../services/black-box-sync.service';
import { WriteGuardService } from '../../../../services/write-guard.service';
import { SyncWriterLeaseService } from '../../../../services/sync-writer-lease.service';
import { SYNC_CONFIG } from '../../../../config';
import { AUTH_CONFIG } from '../../../../config/auth.config';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { createDerivedSyncOperationId, createSyncOperationId, isSyncOperationId } from '../../../../utils/sync-operation-id';
import { isValidUUID } from '../../../../utils/validation';
import {
  normalizeBackupRetryQueueItem,
  resolveRetryQueueBackupRestoreValidationNow,
  type RetryQueueValidatedRestorePolicy,
  validateRetryQueueBackupRestoreRequest,
} from './retry-queue-backup-restore.helpers';
import {
  areStrictRefreshIdentitiesEqual,
  buildMutationFingerprint,
  isRetryQueuePayloadJsonProvable,
} from './retry-queue-fingerprint';
import {
  dedupeRetryQueueItemsByEntity,
  selectRetryQueueEntityWinner as selectRetryQueueEntityWinnerPure,
} from './retry-queue-item-selection';
import type {
  PersistedRetryQueueItem,
  RetryOperationHandler,
  RetryQueueItem,
  RetryQueueSliceOptions,
  RetryQueueSliceResult,
  RetryQueueStorageLoadToken,
  RetryableEntityType,
  RetryableOperation,
} from './retry-queue.types';

interface RetryQueueOwnerStorageLoadRecord {
  generation: number;
  state: 'loading' | 'loaded' | 'unknown';
}

const LEGACY_RETRY_QUEUE_OPERATION_ID_PURPOSE = 'legacy-retry-queue-operation-id';
const RETRY_QUEUE_COMPLETION_MARKER_STORAGE_KEY = 'nanoflow.retry-queue.completed-operations';
const RETRY_QUEUE_COMPLETION_MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_QUEUE_COMPLETION_MARKER_MAX_RECORDS = 500;

interface RetryQueueCompletionMarkerRecord {
  key: string;
  ownerUserId: string;
  operationId: string;
  type: RetryableEntityType;
  operation: RetryableOperation;
  entityId: string;
  completedAt: number;
}

const RETRY_QUEUE_COMPLETION_MARKER_ENTITY_TYPES = new Set<RetryableEntityType>([
  'task',
  'project',
  'connection',
  'blackbox',
]);
const RETRY_QUEUE_COMPLETION_MARKER_OPERATIONS = new Set<RetryableOperation>([
  'upsert',
  'delete',
]);

function isRetryQueueCompletionMarkerRecord(
  value: unknown,
): value is RetryQueueCompletionMarkerRecord {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const record = value as Record<keyof RetryQueueCompletionMarkerRecord, unknown>;
  return typeof record.key === 'string'
    && typeof record.ownerUserId === 'string'
    && typeof record.operationId === 'string'
    && RETRY_QUEUE_COMPLETION_MARKER_ENTITY_TYPES.has(record.type as RetryableEntityType)
    && RETRY_QUEUE_COMPLETION_MARKER_OPERATIONS.has(record.operation as RetryableOperation)
    && typeof record.entityId === 'string'
    && typeof record.completedAt === 'number'
    && Number.isFinite(record.completedAt);
}

export abstract class RetryQueueBase {

  protected readonly sentryLazyLoader = inject(SentryLazyLoaderService);
  protected readonly loggerService = inject(LoggerService);
  protected readonly logger = this.loggerService.category('RetryQueue');
  protected readonly toast = inject(ToastService);
  protected readonly authService = inject(AuthService);
  protected readonly projectState = inject(ProjectStateService);
  protected readonly blackBoxSync = inject(BlackBoxSyncService);
  protected readonly destroyRef = inject(DestroyRef);
  /**
   * 写入闸门：迁移期 export-only / read-only 部署 gate 云端 flush。
   * 标记 optional：测试 harness 通常不提供，保持向后兼容。
   * 缺失时默认为可写（与迁移前行为一致）。
   */
  protected readonly writeGuard = inject(WriteGuardService, { optional: true });
  protected readonly syncWriterLease = inject(SyncWriterLeaseService, { optional: true });

  /** 重试队列 */
  protected queue: RetryQueueItem[] = [];
  /** 当前 owner 不可见但仍需保留的其它账号条目 */
  protected hiddenQueueItems: RetryQueueItem[] = [];
  private readonly pendingWriteStateListeners = new Set<() => void>();
  /** 本实例已经确认从内存视图移除的 item，用于 fallback 合并时避免复活旧 localStorage 快照 */
  protected locallyRemovedRetryItemIds = new Set<string>();

  /** IndexedDB 数据库实例 */
  protected db: IDBDatabase | null = null;
  protected dbInitPromise: Promise<IDBDatabase | null> | null = null;
  protected idbUnsupported = false;

  /** IndexedDB 配置 */
  protected readonly DB_CONFIG = {
    name: 'nanoflow-retry-queue',
    version: 1,
    storeName: 'offline_mutation_queue'
  };

  /** 最大重试次数 */
  readonly MAX_RETRIES = 5;

  /** localStorage 降级场景的队列上限 */
  protected readonly MAX_SIZE_LOCAL = SYNC_CONFIG.MAX_RETRY_QUEUE_SIZE;
  /** IndexedDB 正常场景的队列上限（容量更高） */
  protected readonly MAX_SIZE_INDEXEDDB = SYNC_CONFIG.MAX_RETRY_QUEUE_SIZE_INDEXEDDB;
  /** 当前生效的队列上限 */
  protected maxQueueSize: number = this.MAX_SIZE_LOCAL;
  /** 软上限溢出倍数（防止内存无限增长） */
  protected readonly MAX_QUEUE_OVERFLOW_FACTOR = 5;

  /** 重试项最大年龄（毫秒，24 小时） */
  protected readonly MAX_ITEM_AGE = SYNC_CONFIG.MAX_RETRY_ITEM_AGE;

  /** 队列容量预警阈值 */
  protected readonly WARNING_THRESHOLD = 0.8;

  /** 容量警告冷却时间（毫秒） */
  protected readonly WARNING_COOLDOWN = 300_000; // 5 分钟

  /** 上次显示容量警告的时间戳 */
  protected lastWarningTime = 0;

  /** 上次警告时的队列使用百分比 */
  protected lastWarningPercent = 0;
  /** 入队拒绝提示冷却（防止告警风暴） */
  protected readonly ENQUEUE_REJECT_COOLDOWN = 60_000;
  protected lastEnqueueRejectTime = 0;
  /** 存储压力恢复探测冷却，避免频繁触发写探测 */
  protected readonly STORAGE_RECOVERY_COOLDOWN = 30_000;
  protected lastStorageRecoveryAttempt = 0;

  /** 操作处理器 */
  protected operationHandler: RetryOperationHandler | null = null;

  /** Exposes the guarded legacy operation boundary to capability-gated adapters. */
  getOperationHandler(): RetryOperationHandler | null {
    return this.operationHandler;
  }
  /** 队列处理锁 */
  protected isProcessingQueue = false;
  /** 当前可见队列视图代次；切账号清空时递增以作废旧处理锁 */
  protected queueViewGeneration = 0;
  /** 最近一次 onProcessingStateChange(false) 是否由成功回放见底触发 */
  protected lastDrainCompletedBySuccess = false;
  /**
   * 最近一次 drain 是否包含终态拒绝（版本冲突、tombstone 等）。
   *
   * 【Layer 5 根因修复 2026-05-16】此前 `drainCompletedBySuccessfulReplay` 依赖 `!hadTerminalRemoval`，
   * 导致"5 成功 + 1 终态"混合场景永远不能 drain，UI 红条永久残留。
   * 拆分语义：成功 drain 只看队列见底 + 真实 replay，终态独立标记走 syncError 真错误通道。
   */
  protected lastDrainHadTerminalConflict = false;
  /** 队列内存态代次；本地新增/删除/切账号后用于作废晚到的存储加载结果 */
  protected queueStateGeneration = 0;
  private readonly ownerStorageLoadRecords = new Map<string, RetryQueueOwnerStorageLoadRecord>();
  private initialStorageLoadSettlement: Promise<void> = Promise.resolve();
  private initialStorageLoadFailure: { error: unknown } | null = null;
  protected lifecycleClosed = false;
  protected lastProcessTime = 0;
  /** 队列处理超时保护（120s）—— 副作用是释放 isProcessingQueue 死锁 */
  protected readonly PROCESS_TIMEOUT = 120_000;
  /** 重试循环定时器 */
  protected retryLoopTimer: ReturnType<typeof setInterval> | null = null;
  /** 熔断器状态 */
  protected circuitState: 'closed' | 'open' | 'half-open' = 'closed';
  protected consecutiveFailures = 0;
  protected circuitOpenedAt = 0;

  /** saveToStorage 防抖定时器，避免高频 IDB 写入风暴 */
  protected saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  protected readonly SAVE_DEBOUNCE_MS = 500;

  /** 持久化 key */
  protected readonly STORAGE_KEY = 'nanoflow.retry-queue';

  /** 版本号 */
  protected readonly VERSION = 1;
  protected readonly LEGACY_REVIEW_STORAGE_KEY_PREFIX = 'nanoflow.retry-queue.legacy-review.';
  /** 队列压力状态 */
  readonly queuePressure = signal(false);
  readonly queuePressureReason = signal<string | null>(null);
  readonly legacyReviewCount = signal(0);
  protected pressureEventCount = 0;
  protected legacyReviewWarningShown = false;
  /** Queue ids already reported as owner/operation collisions (warn once per id). */
  private readonly reportedQueueIdCollisions = new Set<string>();
  /** Queue ids that must never be executed again until an explicit recovery. */
  protected readonly blockedQueueItemIds = new Set<string>();

  /**
   * Owner-session identity for durable mutations. It advances only when the queue
   * is actually cleared/reloaded/destroyed, so an owner A -> B -> A round trip still
   * invalidates work captured before the round trip. Ordinary queue touches never
   * advance it, so a legitimate concurrent save is not mistaken for a stale one.
   */
  private ownerSessionEpoch = 0;
  /** Serializes durable queue mutations (snapshot -> persist -> rollback). */
  private queueMutationTail: Promise<void> = Promise.resolve();

  protected captureOwnerSession(): { ownerUserId: string; epoch: number } {
    return { ownerUserId: this.getCurrentOwnerUserId(), epoch: this.ownerSessionEpoch };
  }

  protected isOwnerSessionCurrent(session: { ownerUserId: string; epoch: number }): boolean {
    return !this.lifecycleClosed
      && session.epoch === this.ownerSessionEpoch
      && session.ownerUserId === this.getCurrentOwnerUserId();
  }

  protected advanceOwnerSessionEpoch(): void {
    this.ownerSessionEpoch += 1;
  }

  protected runQueueMutation<T>(mutation: () => Promise<T>): Promise<T> {
    const run = this.queueMutationTail.then(mutation, mutation);
    this.queueMutationTail = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Resolves true when the durable mutation tail settles within `timeoutMs`, false
   * when the timer wins. The timer is always cleared; this never changes the tail.
   */
  protected whenQueueMutationsSettled(timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      this.queueMutationTail.then(() => finish(true), () => finish(true));
    });
  }
  protected getCurrentOwnerUserId(): string {
    return this.authService.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  protected isCloudBackedUserId(userId: string | null | undefined): userId is string {
    return typeof userId === 'string' && userId.length > 0 && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  protected getPersistedOwnerHint(): string | null {
    const hintedUserId = this.authService.peekPersistedOwnerHint();
    if (typeof hintedUserId === 'string' && hintedUserId.length > 0) {
      return hintedUserId;
    }

    const sessionIdentity = this.authService.peekPersistedSessionIdentity();
    return typeof sessionIdentity?.userId === 'string' && sessionIdentity.userId.length > 0
      ? sessionIdentity.userId
      : null;
  }

  protected shouldSilentlyDropUnownedLegacyRetryItem(): boolean {
    const currentUserId = this.authService.currentUserId();
    if (this.isCloudBackedUserId(currentUserId)) {
      return false;
    }

    return !this.isCloudBackedUserId(this.getPersistedOwnerHint());
  }

  protected resolveItemOwnerUserId(item: RetryQueueItem): string {
    return item.sourceUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  protected partitionItemsForCurrentOwner(items: RetryQueueItem[]): {
    visible: RetryQueueItem[];
    hidden: RetryQueueItem[];
  } {
    const currentOwnerUserId = this.getCurrentOwnerUserId();
    const visible: RetryQueueItem[] = [];
    const hidden: RetryQueueItem[] = [];

    for (const item of items) {
      // Blocked ids and rows without a source owner are unprovable evidence. They
      // must never become executable: a failed quarantine keeps them in the
      // non-executable view instead of letting the next drain replay them.
      if (this.isRetryQueueItemBlocked(item) || !item.sourceUserId) {
        hidden.push(item);
        continue;
      }
      if (this.resolveItemOwnerUserId(item) === currentOwnerUserId) {
        visible.push(item);
        continue;
      }

      hidden.push(item);
    }

    return { visible, hidden };
  }

  protected applyLoadedItems(
    items: RetryQueueItem[],
    options: { countAsLocalMutation?: boolean } = {},
  ): number {
    // Blocked/unowned rows are evidence, not duplicate entities. Keeping them out of
    // entity-winner dedupe prevents a load from collapsing one into another row.
    const preservedRows: RetryQueueItem[] = [];
    const dedupeCandidates: RetryQueueItem[] = [];
    for (const item of items) {
      if (this.isRetryQueueItemBlocked(item) || !item.sourceUserId) preservedRows.push(item);
      else dedupeCandidates.push(item);
    }
    const { items: dedupedItems, removedCount } = dedupeRetryQueueItemsByEntity(
      dedupeCandidates,
      item => this.getRetryQueueRestoreEntityKey(item),
      (currentWinner, incoming) => this.selectRetryQueueEntityWinner(currentWinner, incoming),
    );
    const { visible, hidden } = this.partitionItemsForCurrentOwner([...dedupedItems, ...preservedRows]);
    this.queue = visible;
    this.hiddenQueueItems = hidden;
    this.blockQueueIdCollisionsInViews();
    if (options.countAsLocalMutation !== false) this.touchQueueState();
    if (removedCount > 0) {
      this.logger.warn('RetryQueue 加载：已合并同实体重复项，避免重复重放', { removedCount });
    }
    return removedCount;
  }

  private blockQueueIdCollisionsInViews(): void {
    const collisions = this.getQueueIdCollisions();
    if (collisions.size === 0) return;
    const allRows = [...this.queue, ...this.hiddenQueueItems];
    for (const item of allRows) {
      if (collisions.has(item.id)) this.blockQueueItemRowForExecution(item);
    }
    const { visible, hidden } = this.partitionItemsForCurrentOwner(allRows);
    this.queue = visible;
    this.hiddenQueueItems = hidden;
  }

  protected selectRetryQueueEntityWinner(
    currentWinner: RetryQueueItem,
    incoming: RetryQueueItem,
    options: { preferCurrentOnTie?: boolean } = {},
  ): RetryQueueItem {
    return selectRetryQueueEntityWinnerPure(currentWinner, incoming, options);
  }

  protected touchQueueState(): void {
    this.queueStateGeneration += 1;
    this.notifyPendingWriteStateListeners();
  }

  subscribeToPendingWriteStateChanges(listener: () => void): () => void {
    this.pendingWriteStateListeners.add(listener);
    return () => this.pendingWriteStateListeners.delete(listener);
  }

  protected markOwnerStorageLoadStarted(token: RetryQueueStorageLoadToken): void {
    this.ownerStorageLoadRecords.set(token.ownerUserId, {
      generation: token.queueStateGeneration,
      state: 'loading',
    });
  }

  protected markOwnerStorageLoadSucceeded(token: RetryQueueStorageLoadToken): void {
    this.updateOwnerStorageLoadRecord(token, 'loaded');
  }

  protected markOwnerStorageLoadFailed(token: RetryQueueStorageLoadToken): void {
    this.updateOwnerStorageLoadRecord(token, 'unknown');
  }

  protected markCurrentOwnerStorageLoadUnknown(): void {
    if (this.ownerStorageLoadRecords.delete(this.getCurrentOwnerUserId())) {
      this.notifyPendingWriteStateListeners();
    }
  }

  protected isOwnerStorageLoadConfirmed(ownerUserId: string): boolean {
    return this.ownerStorageLoadRecords.get(ownerUserId)?.state === 'loaded';
  }

  private updateOwnerStorageLoadRecord(
    token: RetryQueueStorageLoadToken,
    state: RetryQueueOwnerStorageLoadRecord['state'],
  ): void {
    const current = this.ownerStorageLoadRecords.get(token.ownerUserId);
    if (current?.generation !== token.queueStateGeneration) return;
    this.ownerStorageLoadRecords.set(token.ownerUserId, {
      generation: token.queueStateGeneration,
      state,
    });
    this.notifyPendingWriteStateListeners();
  }

  private notifyPendingWriteStateListeners(): void {
    for (const listener of this.pendingWriteStateListeners) {
      try {
        listener();
      } catch (error) {
        this.logger.warn('RetryQueue pending-write 状态监听器失败，已隔离', error);
      }
    }
  }

  /**
   * Shares the constructor's first storage load with mutating entry points so
   * clear() cannot observe a transient empty view before durable rows arrive.
   */
  protected trackInitialStorageLoad(promise: Promise<void>): void {
    this.initialStorageLoadFailure = null;
    this.initialStorageLoadSettlement = promise.then(
      () => undefined,
      error => { this.initialStorageLoadFailure = { error }; },
    );
  }

  protected markInitialStorageLoadFailed(error: unknown): void {
    if (!this.initialStorageLoadFailure) {
      this.initialStorageLoadFailure = { error };
    }
  }

  protected async waitForInitialStorageLoad(): Promise<void> {
    await this.initialStorageLoadSettlement;
    if (this.initialStorageLoadFailure) {
      throw this.initialStorageLoadFailure.error;
    }
  }

  protected captureStorageLoadToken(): {
    ownerUserId: string;
    queueStateGeneration: number;
    lifecycleClosed: boolean;
  } {
    return {
      ownerUserId: this.getCurrentOwnerUserId(),
      queueStateGeneration: this.queueStateGeneration,
      lifecycleClosed: this.lifecycleClosed,
    };
  }

  protected isStorageLoadTokenCurrent(token: {
    ownerUserId: string;
    queueStateGeneration: number;
    lifecycleClosed: boolean;
  }): boolean {
    return token.ownerUserId === this.getCurrentOwnerUserId()
      && token.queueStateGeneration === this.queueStateGeneration
      && token.lifecycleClosed === this.lifecycleClosed
      && !this.lifecycleClosed;
  }

  protected logStaleStorageLoad(token: {
    ownerUserId: string;
    queueStateGeneration: number;
    lifecycleClosed: boolean;
  }, stage: string): void {
    this.logger.debug('忽略过期的重试队列加载结果', {
      stage,
      expectedOwnerUserId: token.ownerUserId,
      currentOwnerUserId: this.getCurrentOwnerUserId(),
      expectedQueueStateGeneration: token.queueStateGeneration,
      currentQueueStateGeneration: this.queueStateGeneration,
      expectedLifecycleClosed: token.lifecycleClosed,
      currentLifecycleClosed: this.lifecycleClosed,
    });
  }

  protected sanitizeLoadedItems(items: PersistedRetryQueueItem[]): {
    safeItems: RetryQueueItem[];
    removedCount: number;
    repairedOperationIdCount: number;
    removedItemIds: Set<string>;
  } {
    const safeItems: RetryQueueItem[] = [];
    const removedItemIds = new Set<string>();
    let removedCount = 0;
    let repairedOperationIdCount = 0;

    for (const item of items) {
      if (this.shouldPreserveLoadedRowBlocked(item)) {
        this.retainBlockedLoadedRow(item, safeItems);
        continue;
      }
      const needsOperationIdRepair = !isSyncOperationId(item.operationId);
      const safeItem = this.ensureLoadedItemOperationId(item);
      if (buildMutationFingerprint(safeItem) === null) {
        // The payload is JSON-provable, but another identity field (AQS/type/delete
        // envelope) still cannot be proven; preserve the original raw row unchanged.
        this.retainBlockedLoadedRow(item, safeItems);
        continue;
      }
      if (!item.sourceUserId) {
        const unownedOutcome = this.handleUnownedLoadedRow(item, safeItem, safeItems);
        if (unownedOutcome === 'continue') continue;
        removedCount++;
        removedItemIds.add(item.id);
        continue;
      }

      if (needsOperationIdRepair) repairedOperationIdCount++;
      if (this.hasCompletedRetryQueueOperation(safeItem)) {
        removedCount++;
        removedItemIds.add(item.id);
        continue;
      }

      safeItems.push(safeItem);
    }

    return { safeItems, removedCount, repairedOperationIdCount, removedItemIds };
  }

  private handleUnownedLoadedRow(
    item: PersistedRetryQueueItem,
    safeItem: RetryQueueItem,
    safeItems: RetryQueueItem[],
  ): 'removed' | 'continue' {
    if (this.shouldSilentlyDropUnownedLegacyRetryItem()) {
      this.logger.info('本地/匿名模式下清理缺少来源元数据的 legacy 重试残留，跳过待确认提示', {
        itemId: item.id,
        type: item.type,
        operation: item.operation,
      });
      return 'removed';
    }
    if (this.quarantineLegacyRetryItem(safeItem, 'legacy 重试项缺少来源元数据，加载时已隔离')) {
      return 'removed';
    }
    // Unconfirmed quarantine: publish the raw persisted row into the non-executable
    // view only. No load rewrite may overwrite source bytes that were not archived.
    this.logger.warn('legacy 重试项隔离写入未确认，保留原始行并置于非执行视图', {
      itemId: item.id,
      type: item.type,
      operation: item.operation,
    });
    safeItems.push(item as RetryQueueItem);
    return 'continue';
  }

  private shouldPreserveLoadedRowBlocked(item: PersistedRetryQueueItem): boolean {
    if (this.blockedQueueItemIds.has(this.getRetryQueueItemBlockKey(item as RetryQueueItem))) return true;
    const entityId = item.data?.id;
    if (typeof entityId !== 'string' || !isValidUUID(entityId)) return true;
    return !isRetryQueuePayloadJsonProvable(item as RetryQueueItem);
  }

  private retainBlockedLoadedRow(item: PersistedRetryQueueItem, safeItems: RetryQueueItem[]): void {
    // Unprovable/invalid/blocked evidence is never archived away or repaired into a
    // rewrite; the predicate is row-derived so restart restores the same protection.
    this.blockQueueItemRowForExecution(item);
    safeItems.push(item as RetryQueueItem);
  }

  protected ensureLoadedItemOperationId(item: PersistedRetryQueueItem): RetryQueueItem {
    const operationId = this.normalizeRetryQueueOperationId(item.operationId);
    if (operationId === item.operationId) {
      return item as RetryQueueItem;
    }

    return {
      ...item,
      operationId,
    };
  }

  protected normalizeRetryQueueOperationId(operationId: string | undefined): string {
    if (typeof operationId !== 'string' || operationId.length === 0) {
      return createSyncOperationId();
    }

    if (isSyncOperationId(operationId)) {
      return operationId;
    }

    return createDerivedSyncOperationId(operationId, LEGACY_RETRY_QUEUE_OPERATION_ID_PURPOSE);
  }

  protected getPersistedItems(): RetryQueueItem[] {
    const { rows, collisions, ownersByQueueId } = this.collectDistinctPersistedRows();
    for (const queueId of collisions) {
      if (this.reportedQueueIdCollisions.has(queueId)) continue;
      // Several distinct rows reusing one id cannot all round-trip through the
      // id-keyed store. Keep every row in memory and make id lookups ambiguous
      // instead of letting the last view win silently.
      this.reportedQueueIdCollisions.add(queueId);
      this.logger.warn('RetryQueue 同一 queue id 对应多个 owner/operation，按不可证明处理并保留全部原始行', {
        queueItemId: queueId,
        owners: [...(ownersByQueueId.get(queueId) ?? [])],
      });
    }
    return rows;
  }

  /**
   * Distinct persisted rows. Two references are the same row only when they are the
   * same object, or when id + owner + operationId + mutation payload all match.
   * A tuple-only identity would silently swallow a different payload under the same
   * id; an unprovable payload (null fingerprint) is never considered a duplicate.
   */
  private collectDistinctPersistedRows(): {
    rows: RetryQueueItem[];
    collisions: Set<string>;
    ownersByQueueId: Map<string, Set<string>>;
  } {
    const rows: RetryQueueItem[] = [];
    const seenReferences = new Set<RetryQueueItem>();
    const seenRowIdentities = new Set<string>();
    const ownersByQueueId = new Map<string, Set<string>>();
    const rowCountByQueueId = new Map<string, number>();
    let anonymousRowSequence = 0;

    for (const item of [...this.hiddenQueueItems, ...this.queue]) {
      if (seenReferences.has(item)) continue;
      seenReferences.add(item);
      const ownerUserId = this.resolveItemOwnerUserId(item);
      const payloadFingerprint = buildMutationFingerprint(item);
      const rowIdentity = payloadFingerprint === null
        ? `anonymous\u0000${anonymousRowSequence++}`
        : [item.id, ownerUserId, item.operationId, payloadFingerprint].join('\u0000');
      if (seenRowIdentities.has(rowIdentity)) continue;
      seenRowIdentities.add(rowIdentity);
      rows.push(item);
      const owners = ownersByQueueId.get(item.id) ?? new Set<string>();
      owners.add(ownerUserId);
      ownersByQueueId.set(item.id, owners);
      rowCountByQueueId.set(item.id, (rowCountByQueueId.get(item.id) ?? 0) + 1);
    }

    const collisions = new Set<string>();
    for (const [queueId, rowCount] of rowCountByQueueId) {
      if (rowCount > 1) collisions.add(queueId);
    }
    return { rows, collisions, ownersByQueueId };
  }

  protected hasCompletedRetryQueueOperation(item: RetryQueueItem): boolean {
    const markerKey = this.buildRetryQueueCompletionMarkerKey(item);
    return this.loadRetryQueueCompletionMarkers()
      .some(marker => marker.key === markerKey);
  }

  protected persistCompletedRetryQueueOperation(item: RetryQueueItem): boolean {
    const marker: RetryQueueCompletionMarkerRecord = {
      key: this.buildRetryQueueCompletionMarkerKey(item),
      ownerUserId: this.resolveItemOwnerUserId(item),
      operationId: item.operationId,
      type: item.type,
      operation: item.operation,
      entityId: item.data.id,
      completedAt: Date.now(),
    };
    const existingMarkers = this.loadRetryQueueCompletionMarkers()
      .filter(record => record.key !== marker.key);
    return this.saveRetryQueueCompletionMarkers([...existingMarkers, marker]);
  }

  private buildRetryQueueCompletionMarkerKey(item: RetryQueueItem): string {
    return [
      this.resolveItemOwnerUserId(item),
      item.type,
      item.operation,
      item.data.id,
      item.operationId,
    ].join('::');
  }

  private loadRetryQueueCompletionMarkers(): RetryQueueCompletionMarkerRecord[] {
    if (typeof localStorage === 'undefined') {
      return [];
    }

    try {
      const raw = localStorage.getItem(RETRY_QUEUE_COMPLETION_MARKER_STORAGE_KEY);
      if (!raw) {
        return [];
      }
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return this.pruneRetryQueueCompletionMarkers(
        parsed.filter(isRetryQueueCompletionMarkerRecord),
      );
    } catch (error) {
      this.logger.warn('RetryQueue completion marker 读取失败，忽略本地完成标记', error);
      return [];
    }
  }

  private saveRetryQueueCompletionMarkers(markers: RetryQueueCompletionMarkerRecord[]): boolean {
    if (typeof localStorage === 'undefined') {
      return false;
    }

    try {
      localStorage.setItem(
        RETRY_QUEUE_COMPLETION_MARKER_STORAGE_KEY,
        JSON.stringify(this.pruneRetryQueueCompletionMarkers(markers)),
      );
      return true;
    } catch (error) {
      this.logger.warn('RetryQueue completion marker 持久化失败', error);
      return false;
    }
  }

  private pruneRetryQueueCompletionMarkers(
    markers: RetryQueueCompletionMarkerRecord[],
  ): RetryQueueCompletionMarkerRecord[] {
    const minCompletedAt = Date.now() - RETRY_QUEUE_COMPLETION_MARKER_TTL_MS;
    return markers
      .filter(marker => marker.completedAt >= minCompletedAt)
      .sort((left, right) => left.completedAt - right.completedAt)
      .slice(-RETRY_QUEUE_COMPLETION_MARKER_MAX_RECORDS);
  }

  /**
   * 同步当前可见队列长度到外部 SyncState。
   *
   * 需要放在 base 层，因为备份恢复、存储加载和 handler 绑定都会触发队列视图变化。
   */
  protected syncPendingCountToState(): void {
    if (!this.operationHandler) {
      return;
    }

    this.lastDrainCompletedBySuccess = false;
    try {
      this.operationHandler.onProcessingStateChange(false, this.queue.length);
      this.logger.debug('RetryQueue: 同步队列长度到 SyncState', { queueLength: this.queue.length });
    } catch (error) {
      this.logger.warn('RetryQueue: 同步队列长度失败', error);
    }
  }

  async restoreFromBackupItems(
    items: unknown[],
    ownerUserId: string,
    policy?: RetryQueueValidatedRestorePolicy,
  ): Promise<number> {
    const restoredItems = this.extractRestorableBackupRetryQueueItems(items, ownerUserId, policy);
    if (restoredItems.length === 0) {
      return 0;
    }

    if (this.getCurrentOwnerUserId() !== ownerUserId) {
      return 0;
    }
    const preflight = this.mergeRestoredRetryQueueItems(this.getPersistedItems(), restoredItems);
    if (preflight.restoredCount === 0) {
      return 0;
    }

    // Advance before queueing: an addDurably() called after this restore must observe
    // the new epoch and stay valid, while adds already in flight become stale. The
    // caller session is captured after the advance so the slot checks remain current.
    this.advanceOwnerSessionEpoch();
    const callerSession = this.captureOwnerSession();
    return this.runQueueMutation(async () => {
      if (!this.isOwnerSessionCurrent(callerSession)
        || this.getCurrentOwnerUserId() !== ownerUserId) {
        return 0;
      }

      const mergeResult = this.mergeRestoredRetryQueueItems(this.getPersistedItems(), restoredItems);
      if (mergeResult.restoredCount === 0) {
        return 0;
      }

      // Identity is owner + type + entity id: a queue id alone can collide across owners.
      const identityKey = (item: RetryQueueItem): string =>
        `${this.resolveItemOwnerUserId(item)}\u0000${item.type}\u0000${item.data.id}`;
      const restoredKeys = new Set(restoredItems.map(identityKey));

      // Immutable preimages for the restored identities only. structuredClone is
      // required because refreshed drafts may reuse the previous data object.
      const before = new Map<string, { item: RetryQueueItem; fingerprint: string | null; hidden: boolean }>();
      const capturePreimage = (view: RetryQueueItem[], hidden: boolean): void => {
        for (const item of view) {
          const key = identityKey(item);
          if (!restoredKeys.has(key) || before.has(key)) continue;
          try {
            before.set(key, { item: structuredClone(item), fingerprint: buildMutationFingerprint(item), hidden });
          } catch {
            before.set(key, { item, fingerprint: null, hidden });
          }
        }
      };
      capturePreimage(this.queue, false);
      capturePreimage(this.hiddenQueueItems, true);

      const previousDrainCompletedBySuccess = this.lastDrainCompletedBySuccess;
      this.applyLoadedItems(mergeResult.items);
      this.lastDrainCompletedBySuccess = false;
      this.syncPendingCountToState();

      const after = new Map<string, string | null>();
      const ambiguousAfter = new Set<string>();
      for (const item of [...this.queue, ...this.hiddenQueueItems]) {
        const key = identityKey(item);
        if (!restoredKeys.has(key)) continue;
        // Duplicate records for one identity cannot prove which value this restore
        // wrote; fail closed instead of letting the last record win.
        if (after.has(key)) ambiguousAfter.add(key);
        else after.set(key, buildMutationFingerprint(item));
      }
      for (const key of ambiguousAfter) after.set(key, null);

      let saved = false;
      try {
        saved = await this.saveToStorageImmediate();
      } catch {
        saved = false;
      }
      if (saved) {
        return this.isOwnerSessionCurrent(callerSession) ? mergeResult.restoredCount : 0;
      }
      if (!this.isOwnerSessionCurrent(callerSession)) {
        // A new owner/session owns the queue now; replaying the old preimage would leak it.
        return 0;
      }

      // Selective revert by full identity. No queue-id map (collides across owners)
      // and no removeItemsFromAllViews (would leave a tombstone for a foreign id): a
      // cancelled restore is not a user deletion.
      const removedKeys = new Set<string>();
      const reinsert: Array<{ item: RetryQueueItem; hidden: boolean }> = [];
      const collectRevert = (item: RetryQueueItem): void => {
        const key = identityKey(item);
        const written = after.get(key) ?? null;
        if (written === null || buildMutationFingerprint(item) !== written) return;
        const previous = before.get(key);
        // An unprovable preimage means neither removal nor reinsert is safe.
        if (previous && previous.fingerprint === null) return;
        removedKeys.add(key);
        if (previous) {
          reinsert.push({ item: previous.item, hidden: previous.hidden });
        }
      };
      for (const item of this.queue) collectRevert(item);
      for (const item of this.hiddenQueueItems) collectRevert(item);
      if (removedKeys.size > 0) {
        this.queue = this.queue.filter(item => !removedKeys.has(identityKey(item)));
        this.hiddenQueueItems = this.hiddenQueueItems.filter(item => !removedKeys.has(identityKey(item)));
      }
      for (const entry of reinsert) {
        (entry.hidden ? this.hiddenQueueItems : this.queue).push(entry.item);
      }
      this.lastDrainCompletedBySuccess = previousDrainCompletedBySuccess;
      this.touchQueueState();
      this.syncPendingCountToState();
      this.logger.warn('RetryQueue 备份恢复持久化失败，已按 identity 回滚', {
        ownerUserId,
        attemptedRestoreCount: mergeResult.restoredCount,
      });
      return 0;
    });
  }

  private extractRestorableBackupRetryQueueItems(
    items: unknown[],
    ownerUserId: string,
    policy?: RetryQueueValidatedRestorePolicy,
  ): RetryQueueItem[] {
    if (!validateRetryQueueBackupRestoreRequest(items, ownerUserId, policy !== undefined)) {
      return [];
    }

    const validatedNow = resolveRetryQueueBackupRestoreValidationNow(policy);
    const now = validatedNow ?? Date.now();
    const restorable: RetryQueueItem[] = [];
    for (const item of items) {
      const normalized = normalizeBackupRetryQueueItem(
        item,
        ownerUserId,
        now,
        { maxItemAge: this.MAX_ITEM_AGE, maxRetries: this.MAX_RETRIES },
        policy !== undefined,
      );
      if (normalized.status === 'restorable') {
        restorable.push(this.ensureLoadedItemOperationId(normalized.item));
      } else if (normalized.status === 'terminal') {
        // Legacy restore keeps terminal evidence; validated restore rejects before this branch.
        void this.persistTerminalRetryEvidence(
          this.ensureLoadedItemOperationId(normalized.item),
          normalized.reason,
        );
      }
    }
    return restorable;
  }

  private mergeRestoredRetryQueueItems(
    currentItems: RetryQueueItem[],
    restoredItems: RetryQueueItem[],
  ): { items: RetryQueueItem[]; restoredCount: number } {
    const mergedItems = [...currentItems];
    const currentIdentities = new Set(currentItems.map(item => this.getRetryQueueRestoreIdentity(item)));
    const currentEntityKeys = new Set(currentItems.map(item => this.getRetryQueueRestoreEntityKey(item)));
    const restoredEntityIndexes = new Map<string, number>();

    for (const restoredItem of restoredItems) {
      const identity = this.getRetryQueueRestoreIdentity(restoredItem);
      if (currentIdentities.has(identity)) {
        continue;
      }

      const entityKey = this.getRetryQueueRestoreEntityKey(restoredItem);
      if (currentEntityKeys.has(entityKey)) {
        continue;
      }

      const existingRestoredIndex = restoredEntityIndexes.get(entityKey);
      if (existingRestoredIndex !== undefined) {
        const existingRestoredItem = mergedItems[existingRestoredIndex];
        if (existingRestoredItem && restoredItem.createdAt >= existingRestoredItem.createdAt) {
          mergedItems[existingRestoredIndex] = restoredItem;
        }
        continue;
      }

      restoredEntityIndexes.set(entityKey, mergedItems.length);
      currentIdentities.add(identity);
      mergedItems.push(restoredItem);
    }

    return {
      items: mergedItems,
      restoredCount: restoredEntityIndexes.size,
    };
  }

  private getRetryQueueRestoreIdentity(item: RetryQueueItem): string {
    // Owner + type scoping keeps a hidden/foreign item with the same operationId
    // or queue id from colliding with this owner's restore identity.
    const scope = `${this.resolveItemOwnerUserId(item)}\u0000${item.type}\u0000`;
    return scope + (item.operationId.length > 0 ? `operation:${item.operationId}` : `queue:${item.id}`);
  }

  private getRetryQueueRestoreEntityKey(item: RetryQueueItem): string {
    return [
      this.resolveItemOwnerUserId(item),
      item.type,
      item.data.id,
    ].join(':');
  }

  protected findPersistedItemByQueueId(queueItemId: string): RetryQueueItem | undefined {
    const matches = this.getPersistedItems().filter(item => item.id === queueItemId);
    // An id reused by distinct rows cannot prove which preimage a caller means;
    // returning undefined keeps every mutation/lookup path fail-closed.
    return matches.length === 1 ? matches[0] : undefined;
  }

  /**
   * Queue ids reused by distinct rows. The store is keyed by id, so a write of such a
   * view would silently overwrite one row; persistence callers must consult this and
   * refuse the write instead of trusting the merged view.
   */
  protected getQueueIdCollisions(): ReadonlySet<string> {
    return this.collectDistinctPersistedRows().collisions;
  }

  /** Owner-scoped key: the same queue id under another owner is a different row. */
  protected getRetryQueueItemBlockKey(item: Pick<RetryQueueItem, 'id' | 'sourceUserId'>): string {
    const ownerUserId = item.sourceUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    return `${ownerUserId}\u0000${item.id}`;
  }

  /**
   * Explicit blocked-recovery exit: move every row of this owner + queue id into the
   * non-executable view and remember the owner-scoped key. Other owners' rows that
   * happen to reuse the id are never touched.
   */
  protected blockQueueItemFromExecution(item: RetryQueueItem): void {
    const blockKey = this.getRetryQueueItemBlockKey(item);
    this.blockedQueueItemIds.add(blockKey);
    const affected = [...this.hiddenQueueItems, ...this.queue]
      .filter(row => this.getRetryQueueItemBlockKey(row) === blockKey);
    this.queue = this.queue.filter(row => this.getRetryQueueItemBlockKey(row) !== blockKey);
    for (const row of affected) {
      if (!this.hiddenQueueItems.includes(row)) this.hiddenQueueItems.push(row);
    }
    this.touchQueueState();
  }

  protected isRetryQueueItemBlocked(item: RetryQueueItem): boolean {
    if (!item || typeof item !== 'object') return true;
    if (this.blockedQueueItemIds.has(this.getRetryQueueItemBlockKey(item))) return true;
    const entityId = item.data?.id;
    if (typeof entityId !== 'string' || !isValidUUID(entityId)) return true;
    // A payload a JSON mirror cannot prove can never be compared, archived or
    // settled safely. Deriving this from the payload makes the block survive restart
    // without treating a repairable missing operationId as an unprovable payload.
    return !isRetryQueuePayloadJsonProvable(item);
  }

  /** Cleanup helpers must never delete evidence that cannot be proven or quarantined. */
  protected excludeBlockedRetryQueueItems(items: readonly RetryQueueItem[]): RetryQueueItem[] {
    return items.filter(item => !this.isRetryQueueItemBlocked(item));
  }

  /**
   * Records a blocked row without touching queue state. Load-time extraction uses this
   * because mutating the view would invalidate the storage load token that the same
   * load is still validating.
   */
  protected blockQueueItemRowForExecution(item: Pick<RetryQueueItem, 'id' | 'sourceUserId'>): void {
    this.blockedQueueItemIds.add(this.getRetryQueueItemBlockKey(item));
  }

  /**
   * True only when this exact row is still present for the captured owner session and,
   * when a strict preimage exists, still carries the same preimage. Null-fingerprint
   * rows are proven by reference identity only.
   */
  protected isRetryQueueRowStillCurrent(
    session: { ownerUserId: string; epoch: number },
    entry: { item: RetryQueueItem; fingerprint: string | null },
  ): boolean {
    if (!this.isOwnerSessionCurrent(session)) return false;
    if (this.resolveItemOwnerUserId(entry.item) !== session.ownerUserId) return false;
    if (!this.queue.includes(entry.item) && !this.hiddenQueueItems.includes(entry.item)) return false;
    if (entry.fingerprint === null) return true;
    return buildMutationFingerprint(entry.item) === entry.fingerprint;
  }

  /** Removes exactly these row references; never a bare queue id. */
  protected removeRetryQueueRowsByReference(rows: readonly RetryQueueItem[]): void {
    if (rows.length === 0) return;
    const remove = new Set(rows);
    this.queue = this.queue.filter(row => !remove.has(row));
    this.hiddenQueueItems = this.hiddenQueueItems.filter(row => !remove.has(row));
    for (const row of rows) {
      this.locallyRemovedRetryItemIds.add(this.getLocallyRemovedRetryItemKey(row));
    }
    this.touchQueueState();
  }

  protected getLocallyRemovedRetryItemKey(
    item: Pick<RetryQueueItem, 'id' | 'sourceUserId'>,
  ): string {
    const ownerUserId = item.sourceUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    return `${ownerUserId}\u0000${item.id}`;
  }

  protected isRetryQueueItemLocallyRemoved(
    item: Pick<RetryQueueItem, 'id' | 'sourceUserId'>,
  ): boolean {
    return this.locallyRemovedRetryItemIds.has(item.id)
      || this.locallyRemovedRetryItemIds.has(this.getLocallyRemovedRetryItemKey(item));
  }


  protected wasItemRefreshedDuringProcessing(item: RetryQueueItem): boolean {
    const current = this.findPersistedItemByQueueId(item.id);
    if (!current) {
      return false;
    }

    // 【2026-04-21 漏洞 C 修复】避免对象引用比较造成的假阳性，同时补上同毫秒刷新场景：
    // addInternal 会重写 createdAt，但极快的覆盖更新可能与旧项落在同一毫秒。
    // 因此改用仅含标量字段的刷新指纹，并额外纳入 updatedAt/deletedAt/taskIdsToDelete，
    // 既避免 loadFromStorage 浅复制误判，又能识别真实的新快照覆盖旧 in-flight 项。
    return !this.isSameRetryQueueRefreshIdentity(current, item);
  }

  protected getRefreshedItemDuringProcessing(item: RetryQueueItem): RetryQueueItem | null {
    const current = this.findPersistedItemByQueueId(item.id);
    if (!current || this.isSameRetryQueueRefreshIdentity(current, item)) {
      return null;
    }

    return current;
  }

  /**
   * Strict identity only: an unprovable payload (null fingerprint) never equals
   * anything, so no deletion or success settlement is inferred from it. Callers that
   * must make progress use the explicit blocked-recovery exit instead.
   */
  private isSameRetryQueueRefreshIdentity(left: RetryQueueItem, right: RetryQueueItem): boolean {
    return areStrictRefreshIdentitiesEqual(left, right);
  }

  protected removeItemsFromAllViews(itemIds: Set<string>): void {
    if (itemIds.size === 0) {
      return;
    }
    // The store is keyed by queue id. If a blocked row shares an id with a removable
    // row, deleting by id would also erase the blocked evidence and mark that id as
    // locally removed; leave both rows untouched and fail closed for this cleanup.
    const protectedIds = new Set(
      [...this.hiddenQueueItems, ...this.queue]
        .filter(item => this.isRetryQueueItemBlocked(item)
          && typeof item.data?.id === 'string'
          && isValidUUID(item.data.id))
        .map(item => item.id),
    );
    const removableIds = new Set([...itemIds].filter(itemId => !protectedIds.has(itemId)));
    if (removableIds.size === 0) return;

    for (const itemId of removableIds) {
      this.locallyRemovedRetryItemIds.add(itemId);
    }
    this.queue = this.queue.filter(item => !removableIds.has(item.id));
    this.hiddenQueueItems = this.hiddenQueueItems.filter(item => !removableIds.has(item.id));
    this.touchQueueState();
  }

  protected clearLocallyRemovedRetryItemIds(itemIds: Set<string>, ownerUserId?: string): void {
    for (const itemId of itemIds) {
      if (ownerUserId === undefined) this.locallyRemovedRetryItemIds.delete(itemId);
      const scopedKey = ownerUserId === undefined ? null : `${ownerUserId}\u0000${itemId}`;
      for (const key of [...this.locallyRemovedRetryItemIds]) {
        if (scopedKey !== null ? key === scopedKey : key.endsWith(`\u0000${itemId}`)) {
          this.locallyRemovedRetryItemIds.delete(key);
        }
      }
    }
  }

  protected abstract saveToStorage(): void;
  protected abstract saveToStorageImmediate(): Promise<boolean>;
  protected abstract saveToStorageSync(): void;
  protected abstract saveToLocalStorage(): boolean;
  protected abstract initDb(): Promise<IDBDatabase | null>;
  protected abstract loadFromStorage(): Promise<void>;
  abstract persistNow(pendingRemovalIds?: ReadonlySet<string>): Promise<boolean>;
  abstract closeStorageConnections(): Promise<void>;
  abstract processQueue(maxItems?: number, manualTrigger?: boolean): Promise<RetryQueueSliceResult>;
  abstract processQueueSlice(options?: RetryQueueSliceOptions): Promise<RetryQueueSliceResult>;
  abstract checkCapacityWarning(): void;
  abstract getTypeBreakdown(): Record<string, number>;
  abstract refreshLegacyReviewCount(): void;
  protected abstract reportEnqueueRejected(
    type: RetryableEntityType,
    operation: RetryableOperation,
    dataId: string,
    reason: string,
  ): void;
  protected abstract tryRecoverQueueFullPressure(force?: boolean): void;
  protected abstract enterPressureMode(reason: string): void;
  protected abstract clearPressureMode(): void;
  protected abstract triggerEmergencyProcessQueue(trigger: 'queue_full' | 'pressure_reject' | 'high_watermark'): void;
  protected abstract quarantineLegacyRetryItem(item: RetryQueueItem, reason: string): boolean;
  protected abstract markBlackBoxTerminalConflict(item: RetryQueueItem, reason: string): Promise<boolean>;
  protected abstract persistTerminalRetryEvidence(item: RetryQueueItem, reason: string): Promise<boolean>;
  abstract checkCircuitBreaker(): boolean;
  abstract recordCircuitSuccess(): void;
  abstract recordCircuitFailure(errorType: string): void;
  abstract startLoop(intervalMs: number): void;
  abstract stopLoop(): void;

}
