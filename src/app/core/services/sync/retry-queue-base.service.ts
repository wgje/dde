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
import {
  captureDurableLocalWriteFailure,
  durableLocalWriteReasonFromError,
  shouldCaptureDurableLocalWriteFailure,
  type DurableLocalWriteReason,
  type DurableLocalWriteStage,
  type DurableLocalWriteStatus,
} from '../../../../services/durable-local-write-failure-telemetry';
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
  buildRetryQueueRemovalFenceStorageKey,
  buildStructuredMutationFingerprint,
  createRetryQueueLocalRemovalIdentityDigest,
  getRetryQueueRemovalFenceStorageKeyPrefix,
  inspectRetryQueueValueDescriptors,
  isRetryQueuePayloadJsonProvable,
  minifyItem,
  parseRetryQueueRemovalFenceLedger,
  parseRetryQueueRemovalFenceStorageEntry,
  reduceRetryQueueRemovalFenceRecords,
  RETRY_QUEUE_REMOVAL_FENCE_OBSERVATION_THRESHOLD,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX,
  type RetryQueuePersistedRemovalFenceRecord,
  type RetryQueueRemovalFenceState,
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

export type RetryQueueOperationIdPresence =
  | 'absent'
  | 'undefined'
  | 'null'
  | 'empty'
  | 'value'
  | 'invalid';

export interface RetryQueueOperationIdObservation {
  readonly presence: RetryQueueOperationIdPresence;
  /** Present only for string operationIds; empty string stays distinct via presence. */
  readonly value: string | null;
}

export interface RetryQueueLocalRemovalRawObservation {
  readonly operationId: RetryQueueOperationIdObservation;
  readonly fingerprint: string | null;
  readonly structuredFingerprint: string | null;
}

export interface RetryQueueLoadedRemovalEntry {
  readonly ownerQueueKey: string;
  readonly itemId: string;
  readonly ownerUserId: string;
  readonly rawItem: PersistedRetryQueueItem;
  readonly safeItem: RetryQueueItem;
}

export function observeRetryQueueOperationId(item: unknown): RetryQueueOperationIdObservation {
  if (!item || typeof item !== 'object') {
    return { presence: 'absent', value: null };
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(item, 'operationId');
  } catch {
    return { presence: 'invalid', value: null };
  }
  if (!descriptor) return { presence: 'absent', value: null };
  if (!('value' in descriptor) || descriptor.enumerable !== true) {
    return { presence: 'invalid', value: null };
  }
  const rawValue = descriptor.value;
  if (rawValue === undefined) return { presence: 'undefined', value: null };
  if (rawValue === null) return { presence: 'null', value: null };
  if (typeof rawValue !== 'string') return { presence: 'invalid', value: null };
  return {
    presence: rawValue.length === 0 ? 'empty' : 'value',
    value: rawValue,
  };
}


export class RetryQueueRemovalFenceLedgerError extends Error {
  constructor(
    readonly reason: 'read-error' | 'malformed' | 'persistence-failed',
  ) {
    super(`RetryQueue removal fence ledger ${reason}`);
    this.name = 'RetryQueueRemovalFenceLedgerError';
  }
}

export interface RetryQueueRemovalFenceCapacitySnapshot {
  readonly ownerQueueKeys: number;
  readonly pendingDigests: number;
  readonly settledDigests: number;
  readonly totalDigests: number;
  readonly observationThreshold: number;
  readonly overObservationThreshold: boolean;
  readonly malformedEntries: number;
  readonly pressureReason: string | null;
}

export interface RetryQueueOwnerRemovalFenceRecord {
  readonly storageKey: string;
  readonly raw: string;
  readonly source: 'per-key' | 'legacy';
  readonly ownerUserId: string;
  readonly queueId: string;
  readonly digest: string;
  readonly state: RetryQueueRemovalFenceState;
  readonly generation: number;
  readonly recordedAt: number;
}

export interface RetryQueueRemovalFenceRestoreEntry {
  readonly storageKey: string;
  readonly raw: string;
}

export interface RetryQueueRemovalFenceRestoreResult {
  readonly restored: number;
  readonly alreadyPresent: number;
}

export type RetryQueueRestoreRemovalFenceVerdict = 'matched' | 'unmatched' | 'unknown';

export interface RetryQueueOwnerRemovalFenceSnapshot {
  readonly schemaVersion: 1;
  readonly ownerUserId: string;
  readonly records: RetryQueueOwnerRemovalFenceRecord[];
  readonly capacity: RetryQueueRemovalFenceCapacitySnapshot;
}

interface RetryQueueLocalRemovalIdentitySnapshot {
  readonly digest: string;
  readonly ownerQueueKey: string;
  readonly ownerUserId: string;
  readonly queueId: string;
}

interface RetryQueueLocalRemovalDigestRecord extends RetryQueueLocalRemovalIdentitySnapshot {
  readonly generation: number;
  settled: boolean;
  recordedAt: number;
}

interface RetryQueuePreparedLocalRemoval {
  readonly row: RetryQueueItem;
  readonly ownerQueueKey: string;
  readonly snapshots: RetryQueueLocalRemovalIdentitySnapshot[];
}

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

export interface RetryQueuePersistBoundaryContext {
  stage: DurableLocalWriteStage;
  entityType?: string;
}

export interface RetryQueuePersistenceFailureSignal {
  stage?: DurableLocalWriteStage;
  reason: DurableLocalWriteReason;
  failurePath?: string;
}

export type RetryQueuePersistenceFailureReporter = (
  failure: RetryQueuePersistenceFailureSignal,
) => void;
export interface RetryQueueLocalStorageSaveOptions {
  unresolvedIdbFallback?: boolean;
  allowExpectedSupersession?: boolean;
  allowCurrentDurableSupersession?: boolean;
  applyLocallyRemoved?: boolean;
  expectedPredecessorPayloads?: ReadonlyMap<string, string | null>;
  expectedPredecessorOperations?: ReadonlyMap<string, string>;
  pendingRemovalIds?: ReadonlySet<string>;
  /** Require exact envelope readback before treating this write as durable. */
  verifyEnvelopeReadback?: boolean;
  /** Caller has proven the unresolved proof is settled and may be cleared with this write. */
  clearIdbFallbackProof?: boolean;
  /** Mirror writes default to raw rows; false would re-enable the age/quarantine filter. */
  preserveExpiredMirrorRows?: boolean;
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
  /** 尚未经 durable confirmation 的本地删除意图及代次；容量压力恢复只使用这一集合。 */
  protected pendingLocallyRemovedRetryItemIds = new Map<string, number>();
  /** 长期 merge tombstone 的最后一次删除代次，防止旧回滚删除同 key 新 tombstone。 */
  private locallyRemovedRetryItemGenerations = new Map<string, number>();
  /**
   * Active-in-instance removal digests only. Historical settled keys are never
   * bulk-loaded; every load/persist/removal candidate probes its exact settled
   * storage key synchronously and O(1). This map keeps only pending removals and
   * rows touched by the current queue/session.
   */
  private readonly exactLocallyRemovedRetryItemDigestsByOwnerQueueKey =
    new Map<string, Map<string, RetryQueueLocalRemovalDigestRecord>>();
  protected removalFenceObservationThreshold = RETRY_QUEUE_REMOVAL_FENCE_OBSERVATION_THRESHOLD;
  private pendingLocalRemovalGeneration = 0;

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
  /** Read-only view of the real worker processing lock for UI and recheck fences. */
  isProcessing(): boolean {
    return this.isProcessingQueue;
  }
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
  /** Owner/session fence captured when the debounce snapshot was scheduled. */
  protected saveDebounceOwnerSession: { ownerUserId: string; epoch: number } | null = null;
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

  protected resolveRetryQueuePersistenceEntityType(
    items: readonly Pick<RetryQueueItem, 'type'>[] = this.getPersistedItems(),
  ): string {
    const types = new Set<string>();
    for (const item of items) {
      if (typeof item?.type === 'string' && item.type.length > 0) {
        types.add(item.type);
      }
    }
    return types.size === 1 ? [...types][0] : 'unknown';
  }

  protected createRetryQueuePersistenceFailureReporter(
    boundary: RetryQueuePersistBoundaryContext,
    options: {
      session?: { ownerUserId: string; epoch: number };
      expectedOwnerUserId?: string;
    } = {},
  ): RetryQueuePersistenceFailureReporter {
    const session = options.session ?? this.captureOwnerSession();
    const ownerMatches = options.expectedOwnerUserId === undefined
      || session.ownerUserId === options.expectedOwnerUserId;
    return failure => {
      if (!ownerMatches) return;
      try {
        this.captureDurableRetryQueueFailure(session, {
          stage: failure.stage ?? boundary.stage,
          reason: failure.reason,
          entityType: boundary.entityType ?? 'unknown',
          failurePath: failure.failurePath,
        });
      } catch {
        // Telemetry must never alter persistence results or exception propagation.
      }
    };
  }

  protected durablePersistenceReasonFromError(
    error: unknown,
    fallback: DurableLocalWriteReason = 'storage-failed',
  ): DurableLocalWriteReason {
    const reason = durableLocalWriteReasonFromError(error);
    return reason === 'generic-error' || reason === 'unknown' ? fallback : reason;
  }

  protected saveToLocalStorageWithFinalReport(
    options: RetryQueueLocalStorageSaveOptions,
    boundary: RetryQueuePersistBoundaryContext,
    session: { ownerUserId: string; epoch: number } = this.captureOwnerSession(),
  ): boolean {
    let reported = false;
    const reportFailure = this.createRetryQueuePersistenceFailureReporter(boundary, { session });
    const reportOnce: RetryQueuePersistenceFailureReporter = failure => {
      reported = true;
      reportFailure(failure);
    };
    try {
      const saved = this.saveToLocalStorage(options, reportOnce);
      if (!saved && !reported) {
        reportOnce({ stage: boundary.stage, reason: 'storage-failed' });
      }
      return saved;
    } catch (error) {
      if (!reported) {
        reportOnce({
          stage: boundary.stage,
          reason: this.durablePersistenceReasonFromError(error),
        });
      }
      throw error;
    }
  }

  protected captureDurableRetryQueueFailure(
    session: { ownerUserId: string; epoch: number },
    failure: {
      stage: DurableLocalWriteStage;
      reason: DurableLocalWriteReason;
      entityType?: string;
      status?: DurableLocalWriteStatus;
      failurePath?: string;
    },
  ): boolean {
    try {
      if (!shouldCaptureDurableLocalWriteFailure(failure.reason)) return false;
      if (!this.isOwnerSessionCurrent(session)) return false;
      captureDurableLocalWriteFailure(this.sentryLazyLoader, {
        operation: 'retry-queue.persist',
        stage: failure.stage,
        reason: failure.reason,
        entityType: failure.entityType ?? 'unknown',
        status: failure.status ?? 'failed',
        failurePath: failure.failurePath,
      });
      return true;
    } catch {
      return false;
    }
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
    removedItems: RetryQueueLoadedRemovalEntry[];
  } {
    const safeItems: RetryQueueItem[] = [];
    const removedItems: RetryQueueLoadedRemovalEntry[] = [];
    let removedCount = 0;
    let repairedOperationIdCount = 0;
    const recordRemoved = (rawItem: PersistedRetryQueueItem, safeItem: RetryQueueItem): void => {
      removedItems.push({
        ownerQueueKey: this.getLocallyRemovedRetryItemKey(safeItem),
        itemId: safeItem.id,
        ownerUserId: this.resolveItemOwnerUserId(safeItem),
        rawItem,
        safeItem,
      });
    };

    for (const item of items) {
      if (this.isRetryQueueItemLocallyRemoved(item)) {
        removedCount++;
        continue;
      }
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
        recordRemoved(item, safeItem);
        continue;
      }

      if (needsOperationIdRepair) repairedOperationIdCount++;
      if (this.hasCompletedRetryQueueOperation(safeItem)) {
        removedCount++;
        recordRemoved(item, safeItem);
        continue;
      }

      safeItems.push(safeItem);
    }

    return { safeItems, removedCount, repairedOperationIdCount, removedItems };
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
    const boundary: RetryQueuePersistBoundaryContext = {
      stage: 'queue-persist',
      entityType: this.resolveRetryQueuePersistenceEntityType(restoredItems),
    };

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
        saved = await this.persistNow(undefined, boundary);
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
  protected removeRetryQueueRowsByReference(
    rows: readonly RetryQueueItem[],
  ): ReadonlyMap<string, number> {
    const capturedPendingTokens = new Map<string, number>();
    if (rows.length === 0) return capturedPendingTokens;
    const remove = new Set(rows);
    const preparedRows = [...remove].map(row => {
      const ownerQueueKey = this.getLocallyRemovedRetryItemKey(row);
      return {
        row,
        ownerQueueKey,
        snapshots: this.collectLocalRemovalIdentitySnapshots(row, ownerQueueKey),
      } satisfies RetryQueuePreparedLocalRemoval;
    });

    const previousGeneration = this.pendingLocalRemovalGeneration;
    const preparedWithGenerations = preparedRows.map(row => ({
      ...row,
      generation: ++this.pendingLocalRemovalGeneration,
      recordedAt: Date.now(),
    }));
    if (!this.persistPendingRemovalFences(preparedWithGenerations)) {
      this.pendingLocalRemovalGeneration = previousGeneration;
      this.enterPressureMode('removal_fence_persistence_failed');
      this.logger.error('RetryQueue pending removal fence persistence failed; preserving original rows');
      throw new RetryQueueRemovalFenceLedgerError('persistence-failed');
    }

    this.queue = this.queue.filter(row => !remove.has(row));
    this.hiddenQueueItems = this.hiddenQueueItems.filter(row => !remove.has(row));
    for (const prepared of preparedWithGenerations) {
      this.locallyRemovedRetryItemIds.add(prepared.ownerQueueKey);
      const generation = this.recordPendingLocalRemovalKey(
        prepared.ownerQueueKey,
        prepared.generation,
      );
      this.markExactLocallyRemovedRetryItemAuthority(prepared.ownerQueueKey);
      for (const snapshot of prepared.snapshots) {
        this.storeExactLocallyRemovedRetryItemIdentity(
          snapshot,
          prepared.ownerQueueKey,
          generation,
          prepared.recordedAt,
        );
      }
      capturedPendingTokens.set(prepared.ownerQueueKey, generation);
    }
    this.touchQueueState();
    return capturedPendingTokens;
  }

  /**
   * Raw storage observations that belong to this in-memory row. The storage layer
   * overrides this so a repaired/unprovable in-memory clone keeps the original raw
   * operation identity for local-removal confirmation and readback.
   */
  protected getRetryQueueLocalRemovalRawObservations(
    _item: RetryQueueItem,
  ): readonly RetryQueueLocalRemovalRawObservation[] {
    return [];
  }

  protected registerLoadedRetryQueueLocalRemoval(
    entry: RetryQueueLoadedRemovalEntry,
    generation: number,
  ): void {
    const snapshots = this.collectLoadedLocalRemovalSnapshots(entry);
    const recordedAt = Date.now();
    if (!this.persistPendingRemovalFences([{
      ownerQueueKey: entry.ownerQueueKey,
      snapshots,
      generation,
      recordedAt,
    }])) {
      this.enterPressureMode('removal_fence_persistence_failed');
      throw new RetryQueueRemovalFenceLedgerError('persistence-failed');
    }
    this.locallyRemovedRetryItemIds.add(entry.ownerQueueKey);
    this.markExactLocallyRemovedRetryItemAuthority(entry.ownerQueueKey);
    for (const snapshot of snapshots) {
      this.storeExactLocallyRemovedRetryItemIdentity(
        snapshot,
        entry.ownerQueueKey,
        generation,
        recordedAt,
      );
    }
  }

  protected getLocallyRemovedRetryItemKey(
    item: Pick<RetryQueueItem, 'id' | 'sourceUserId'>,
  ): string {
    const ownerUserId = item.sourceUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    return `${ownerUserId}\u0000${item.id}`;
  }

  protected recordPendingLocalRemovalKey(key: string, capturedGeneration?: number): number {
    const generation = capturedGeneration ?? ++this.pendingLocalRemovalGeneration;
    this.pendingLocalRemovalGeneration = Math.max(this.pendingLocalRemovalGeneration, generation);
    this.pendingLocallyRemovedRetryItemIds.set(key, generation);
    this.locallyRemovedRetryItemGenerations.set(key, generation);
    return generation;
  }

  protected deleteLocallyRemovedRetryItemKey(key: string): void {
    const ownerQueueKeys = this.resolveExactRemovalOwnerQueueKeys(key);
    const recordsToCleanup: RetryQueueLocalRemovalDigestRecord[] = [];
    for (const ownerQueueKey of ownerQueueKeys) {
      const bucket = this.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.get(ownerQueueKey);
      if (!bucket) continue;
      recordsToCleanup.push(...bucket.values());
    }
    if (recordsToCleanup.length > 0) {
      // Never delete or rewrite settled evidence. Pending keys are cleaned only
      // when the matching immutably settled key can be read back; otherwise the
      // pending journal evidence remains for the next load's fail-closed audit.
      this.cleanupSettledBackedPendingRemovalFences(recordsToCleanup);
    }

    // This index only mirrors active in-memory removal state. Settled journal
    // entries remain durable and are still discovered by candidate lookup.
    this.locallyRemovedRetryItemIds.delete(key);
    this.locallyRemovedRetryItemGenerations.delete(key);
    for (const ownerQueueKey of ownerQueueKeys) {
      this.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.delete(ownerQueueKey);
    }
  }

  private resolveExactRemovalOwnerQueueKeys(key: string): string[] {
    if (key.includes('\u0000')) return [key];
    const matches: string[] = [];
    for (const ownerQueueKey of this.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.keys()) {
      if (ownerQueueKey.endsWith(`\u0000${key}`)) matches.push(ownerQueueKey);
    }
    return matches;
  }

  private collectLocalRemovalIdentitySnapshots(
    row: RetryQueueItem,
    ownerQueueKey: string,
  ): RetryQueueLocalRemovalIdentitySnapshot[] {
    const snapshots: RetryQueueLocalRemovalIdentitySnapshot[] = [];
    const ownSnapshot = this.buildRetryQueueLocalRemovalIdentity(row, ownerQueueKey);
    if (ownSnapshot) snapshots.push(ownSnapshot);
    for (const rawObservation of this.getRetryQueueLocalRemovalRawObservations(row)) {
      const rawSnapshot = this.buildRetryQueueLocalRemovalRawIdentitySnapshot(
        rawObservation,
        row,
        ownerQueueKey,
      );
      if (rawSnapshot) snapshots.push(rawSnapshot);
    }
    return this.dedupeLocalRemovalIdentitySnapshots(snapshots);
  }

  private collectLoadedLocalRemovalSnapshots(
    entry: RetryQueueLoadedRemovalEntry,
  ): RetryQueueLocalRemovalIdentitySnapshot[] {
    const snapshots: RetryQueueLocalRemovalIdentitySnapshot[] = [];
    const rawSnapshot = this.buildRetryQueueLocalRemovalIdentity(entry.rawItem, entry.ownerQueueKey);
    if (rawSnapshot) snapshots.push(rawSnapshot);
    if (entry.safeItem !== entry.rawItem) {
      const safeSnapshot = this.buildRetryQueueLocalRemovalIdentity(entry.safeItem, entry.ownerQueueKey);
      if (safeSnapshot) snapshots.push(safeSnapshot);
    }
    return this.dedupeLocalRemovalIdentitySnapshots(snapshots);
  }

  private dedupeLocalRemovalIdentitySnapshots(
    snapshots: readonly RetryQueueLocalRemovalIdentitySnapshot[],
  ): RetryQueueLocalRemovalIdentitySnapshot[] {
    const byDigest = new Map<string, RetryQueueLocalRemovalIdentitySnapshot>();
    for (const snapshot of snapshots) {
      if (!byDigest.has(snapshot.digest)) byDigest.set(snapshot.digest, snapshot);
    }
    return [...byDigest.values()];
  }

  private buildRetryQueueLocalRemovalIdentityCandidates(
    item: PersistedRetryQueueItem | RetryQueueItem,
    ownerQueueKey?: string,
  ): RetryQueueLocalRemovalIdentitySnapshot[] {
    if (!inspectRetryQueueValueDescriptors(item).ok) return [];
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || item.id.length === 0) {
      return [];
    }
    const ownerUserId = this.resolveItemOwnerUserId(item as RetryQueueItem);
    const key = ownerQueueKey ?? this.getLocallyRemovedRetryItemKey(item);
    const operationIdObservation = observeRetryQueueOperationId(item);
    let fingerprint: string | null = null;
    let structuredFingerprint: string | null = null;
    try {
      // displayId is display-only and stripped by minifyItem before IndexedDB writes;
      // fingerprint the persisted shape so a reloaded clone still matches exactly.
      fingerprint = buildMutationFingerprint(minifyItem(item as RetryQueueItem));
    } catch {
      fingerprint = null;
    }
    try {
      structuredFingerprint = buildStructuredMutationFingerprint(item as RetryQueueItem);
    } catch {
      structuredFingerprint = null;
    }
    const base = {
      ownerQueueKey: key,
      ownerUserId,
      queueId: item.id,
      operationIdPresence: operationIdObservation.presence,
      operationId: operationIdObservation.value,
    };
    const candidates: RetryQueueLocalRemovalIdentitySnapshot[] = [];
    if (fingerprint !== null) {
      const strict = this.buildRetryQueueLocalRemovalIdentitySnapshot({
        ...base,
        fingerprint,
        structuredFingerprint: null,
      });
      if (strict) candidates.push(strict);
    }
    if (structuredFingerprint !== null) {
      const structured = this.buildRetryQueueLocalRemovalIdentitySnapshot({
        ...base,
        fingerprint: null,
        structuredFingerprint,
      });
      if (structured) candidates.push(structured);
    }
    return this.dedupeLocalRemovalIdentitySnapshots(candidates);
  }

  private buildRetryQueueLocalRemovalIdentity(
    item: PersistedRetryQueueItem | RetryQueueItem,
    ownerQueueKey?: string,
  ): RetryQueueLocalRemovalIdentitySnapshot | null {
    return this.buildRetryQueueLocalRemovalIdentityCandidates(item, ownerQueueKey)[0] ?? null;
  }

  private buildRetryQueueLocalRemovalRawIdentitySnapshot(
    observation: RetryQueueLocalRemovalRawObservation,
    row: RetryQueueItem,
    ownerQueueKey: string,
  ): RetryQueueLocalRemovalIdentitySnapshot | null {
    return this.buildRetryQueueLocalRemovalIdentitySnapshot({
      ownerQueueKey,
      ownerUserId: this.resolveItemOwnerUserId(row),
      queueId: row.id,
      operationIdPresence: observation.operationId.presence,
      operationId: observation.operationId.value,
      fingerprint: observation.fingerprint,
      structuredFingerprint: observation.structuredFingerprint,
    });
  }

  private buildRetryQueueLocalRemovalIdentitySnapshot(input: {
    ownerQueueKey: string;
    ownerUserId: string;
    queueId: string;
    operationIdPresence: RetryQueueOperationIdPresence;
    operationId: string | null;
    fingerprint: string | null;
    structuredFingerprint: string | null;
  }): RetryQueueLocalRemovalIdentitySnapshot | null {
    if (input.fingerprint === null && input.structuredFingerprint === null) return null;
    const proofKind = input.fingerprint !== null ? 'strict' : 'structured';
    const proof = input.fingerprint !== null ? input.fingerprint : input.structuredFingerprint as string;
    const digest = createRetryQueueLocalRemovalIdentityDigest({
      ownerUserId: input.ownerUserId,
      queueId: input.queueId,
      operationIdPresence: input.operationIdPresence,
      operationId: input.operationId,
      proofKind,
      proof,
    });
    return {
      digest,
      ownerQueueKey: input.ownerQueueKey,
      ownerUserId: input.ownerUserId,
      queueId: input.queueId,
    };
  }

  private readPersistedExactSettledRemovalFence(
    identity: Pick<RetryQueueLocalRemovalIdentitySnapshot, 'ownerUserId' | 'queueId' | 'digest'>,
  ): RetryQueuePersistedRemovalFenceRecord | null {
    if (typeof localStorage === 'undefined') return null;
    const probe: RetryQueuePersistedRemovalFenceRecord = {
      schemaVersion: 1,
      ownerUserId: identity.ownerUserId,
      queueId: identity.queueId,
      digest: identity.digest,
      generation: 1,
      state: 'settled',
      recordedAt: 0,
    };
    let key: string;
    try {
      key = buildRetryQueueRemovalFenceStorageKey(probe);
    } catch {
      throw new RetryQueueRemovalFenceLedgerError('malformed');
    }
    let exactRaw: string | null;
    try {
      exactRaw = localStorage.getItem(key);
    } catch {
      throw new RetryQueueRemovalFenceLedgerError('read-error');
    }
    if (exactRaw === null) return null;
    const exact = parseRetryQueueRemovalFenceStorageEntry(key, exactRaw);
    if (exact.status !== 'parsed'
      || exact.record.state !== 'settled'
      || !this.sameRemovalFenceIdentityAndState(exact.record, probe)) {
      throw new RetryQueueRemovalFenceLedgerError('malformed');
    }
    return exact.record;
  }

  private readPersistedSettledRemovalFence(
    identity: Pick<RetryQueueLocalRemovalIdentitySnapshot, 'ownerUserId' | 'queueId' | 'digest'>,
  ): RetryQueuePersistedRemovalFenceRecord | null {
    if (typeof localStorage === 'undefined') return null;
    const exact = this.readPersistedExactSettledRemovalFence(identity);
    if (exact) return exact;
    let legacyRaw: string | null;
    try {
      legacyRaw = localStorage.getItem(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY);
    } catch {
      throw new RetryQueueRemovalFenceLedgerError('read-error');
    }
    if (legacyRaw === null) return null;
    const legacy = parseRetryQueueRemovalFenceLedger(legacyRaw);
    if (legacy.status === 'malformed') throw new RetryQueueRemovalFenceLedgerError('malformed');
    const probe: RetryQueuePersistedRemovalFenceRecord = {
      schemaVersion: 1,
      ownerUserId: identity.ownerUserId,
      queueId: identity.queueId,
      digest: identity.digest,
      generation: 1,
      state: 'settled',
      recordedAt: 0,
    };
    return legacy.records.find(record => record.state === 'settled'
      && this.sameRemovalFenceIdentityAndState(record, probe)) ?? null;
  }


  private storeExactLocallyRemovedRetryItemIdentity(
    snapshot: RetryQueueLocalRemovalIdentitySnapshot,
    ownerQueueKey: string,
    generation: number,
    recordedAt: number,
  ): void {
    const bucket = this.markExactLocallyRemovedRetryItemAuthority(ownerQueueKey);
    const existing = bucket.get(snapshot.digest);
    if (existing && existing.generation > generation) return;
    bucket.set(snapshot.digest, {
      ...snapshot,
      generation,
      settled: existing?.settled === true,
      recordedAt,
    });
  }

  private markExactLocallyRemovedRetryItemAuthority(
    ownerQueueKey: string,
  ): Map<string, RetryQueueLocalRemovalDigestRecord> {
    let bucket = this.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.get(ownerQueueKey);
    if (!bucket) {
      bucket = new Map<string, RetryQueueLocalRemovalDigestRecord>();
      this.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.set(ownerQueueKey, bucket);
    }
    return bucket;
  }

  /**
   * Loads only unresolved pending fences plus legacy pending records. Historical
   * settled fences are intentionally never enumerated or retained in memory; the
   * exact settled key is probed on demand for each concrete candidate.
   */
  protected loadPersistedRemovalFences(): void {
    if (typeof localStorage === 'undefined') return;
    const pendingPrefix = getRetryQueueRemovalFenceStorageKeyPrefix('pending');
    const pendingKeys: string[] = [];
    try {
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key?.startsWith(pendingPrefix)) pendingKeys.push(key);
      }
    } catch {
      throw new RetryQueueRemovalFenceLedgerError('read-error');
    }

    const pendingRecords: RetryQueuePersistedRemovalFenceRecord[] = [];
    for (const key of pendingKeys) {
      let raw: string | null;
      try {
        raw = localStorage.getItem(key);
      } catch {
        throw new RetryQueueRemovalFenceLedgerError('read-error');
      }
      const parsed = parseRetryQueueRemovalFenceStorageEntry(key, raw);
      if (parsed.status === 'missing') continue;
      if (parsed.status !== 'parsed' || parsed.record.state !== 'pending') {
        throw new RetryQueueRemovalFenceLedgerError('malformed');
      }
      pendingRecords.push(parsed.record);
    }

    let legacyRaw: string | null;
    try {
      legacyRaw = localStorage.getItem(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY);
    } catch {
      throw new RetryQueueRemovalFenceLedgerError('read-error');
    }
    if (legacyRaw !== null) {
      const legacy = parseRetryQueueRemovalFenceLedger(legacyRaw);
      if (legacy.status === 'malformed') throw new RetryQueueRemovalFenceLedgerError('malformed');
      pendingRecords.push(...legacy.records.filter(record => record.state === 'pending'));
    }
    if (pendingRecords.length === 0) return;

    let reducedRecords: RetryQueuePersistedRemovalFenceRecord[];
    try {
      reducedRecords = reduceRetryQueueRemovalFenceRecords(pendingRecords);
    } catch {
      throw new RetryQueueRemovalFenceLedgerError('malformed');
    }
    this.mergeLoadedRemovalFenceRecords(reducedRecords);
  }
  private mergeLoadedRemovalFenceRecords(
    records: readonly RetryQueuePersistedRemovalFenceRecord[],
  ): void {
    for (const record of records) {
      const ownerQueueKey = `${record.ownerUserId}\u0000${record.queueId}`;
      const bucket = this.markExactLocallyRemovedRetryItemAuthority(ownerQueueKey);
      const existing = bucket.get(record.digest);
      const loadedSettled = record.state === 'settled';
      if (!existing
        || (loadedSettled && !existing.settled)
        || (loadedSettled === existing.settled && record.generation > existing.generation)) {
        bucket.set(record.digest, {
          digest: record.digest,
          ownerQueueKey,
          ownerUserId: record.ownerUserId,
          queueId: record.queueId,
          generation: record.generation,
          settled: loadedSettled,
          recordedAt: record.recordedAt,
        });
      }
      this.locallyRemovedRetryItemIds.add(ownerQueueKey);
      const previousGeneration = this.locallyRemovedRetryItemGenerations.get(ownerQueueKey) ?? 0;
      this.locallyRemovedRetryItemGenerations.set(
        ownerQueueKey,
        Math.max(previousGeneration, record.generation),
      );
      this.pendingLocalRemovalGeneration = Math.max(
        this.pendingLocalRemovalGeneration,
        record.generation,
      );
      if (!loadedSettled) {
        const previousPending = this.pendingLocallyRemovedRetryItemIds.get(ownerQueueKey) ?? 0;
        if (previousPending === 0 || record.generation > previousPending) {
          this.pendingLocallyRemovedRetryItemIds.set(ownerQueueKey, record.generation);
        }
      }
    }
  }

  private persistPendingRemovalFences(
    preparations: ReadonlyArray<{
      ownerQueueKey: string;
      snapshots: readonly RetryQueueLocalRemovalIdentitySnapshot[];
      generation: number;
      recordedAt: number;
    }>,
  ): boolean {
    for (const preparation of preparations) {
      for (const snapshot of preparation.snapshots) {
        try {
          if (this.readPersistedSettledRemovalFence(snapshot)) continue;
        } catch {
          return false;
        }
        const record: RetryQueuePersistedRemovalFenceRecord = {
          schemaVersion: 1,
          ownerUserId: snapshot.ownerUserId,
          queueId: snapshot.queueId,
          digest: snapshot.digest,
          generation: preparation.generation,
          state: 'pending',
          recordedAt: preparation.recordedAt,
        };
        if (!this.persistPendingRemovalFenceRecord(record)) return false;
      }
    }
    return true;
  }

  protected persistSettledRemovalFenceRecords(
    records: readonly RetryQueueLocalRemovalDigestRecord[],
  ): boolean {
    const confirmed: RetryQueueLocalRemovalDigestRecord[] = [];
    for (const record of records) {
      const persisted: RetryQueuePersistedRemovalFenceRecord = {
        schemaVersion: 1,
        ownerUserId: record.ownerUserId,
        queueId: record.queueId,
        digest: record.digest,
        generation: record.generation,
        state: 'settled',
        recordedAt: record.recordedAt || Date.now(),
      };
      if (!this.persistSettledRemovalFenceRecord(persisted)) return false;
      confirmed.push(record);
    }
    for (const record of confirmed) {
      // Pending evidence may be removed only after the immutable settled key is
      // durably read back. Cleanup is best effort; failure keeps the pending key.
      if (!this.cleanupExactPendingRemovalFenceRecord(record)) {
        this.logger.warn('RetryQueue settled fence confirmed but pending evidence retained', {
          queueId: record.queueId,
          generation: record.generation,
        });
      }
    }
    return true;
  }

  private persistPendingRemovalFenceRecord(
    record: RetryQueuePersistedRemovalFenceRecord,
  ): boolean {
    if (typeof localStorage === 'undefined') return false;
    let key: string;
    try {
      key = buildRetryQueueRemovalFenceStorageKey(record);
    } catch (error) {
      this.logger.error('RetryQueue pending removal fence storage key failed', error);
      return false;
    }
    let existingRaw: string | null;
    try {
      existingRaw = localStorage.getItem(key);
    } catch {
      return false;
    }
    if (existingRaw !== null) {
      const existing = parseRetryQueueRemovalFenceStorageEntry(key, existingRaw);
      return existing.status === 'parsed' && this.sameRemovalFenceRecord(existing.record, record);
    }

    try {
      const serialized = JSON.stringify(record);
      localStorage.setItem(key, serialized);
      const readback = localStorage.getItem(key);
      if (readback === serialized) return true;
      const parsedReadback = parseRetryQueueRemovalFenceStorageEntry(key, readback);
      return parsedReadback.status === 'parsed'
        && this.sameRemovalFenceRecord(parsedReadback.record, record);
    } catch (error) {
      this.logger.error('RetryQueue pending removal fence persistence failed', error);
      return false;
    }
  }

  /**
   * Settled entries are write-once at an exact-digest key. Existing settled
   * evidence is never rewritten, even when another writer used a different
   * generation or timestamp; its identity is the fence.
   */
  private persistSettledRemovalFenceRecord(
    record: RetryQueuePersistedRemovalFenceRecord,
  ): boolean {
    if (typeof localStorage === 'undefined') return false;
    let key: string;
    try {
      key = buildRetryQueueRemovalFenceStorageKey(record);
    } catch (error) {
      this.logger.error('RetryQueue settled removal fence storage key failed', error);
      return false;
    }
    let existingRaw: string | null;
    try {
      existingRaw = localStorage.getItem(key);
    } catch {
      return false;
    }
    if (existingRaw !== null) {
      const existing = parseRetryQueueRemovalFenceStorageEntry(key, existingRaw);
      return existing.status === 'parsed'
        && this.sameRemovalFenceIdentityAndState(existing.record, record);
    }

    try {
      const serialized = JSON.stringify(record);
      localStorage.setItem(key, serialized);
      const readback = localStorage.getItem(key);
      const parsedReadback = parseRetryQueueRemovalFenceStorageEntry(key, readback);
      return parsedReadback.status === 'parsed'
        && this.sameRemovalFenceIdentityAndState(parsedReadback.record, record);
    } catch (error) {
      this.logger.error('RetryQueue settled removal fence persistence failed', error);
      return false;
    }
  }

  private cleanupExactPendingRemovalFenceRecord(
    record: RetryQueueLocalRemovalDigestRecord,
  ): boolean {
    if (typeof localStorage === 'undefined') return false;
    const pending: RetryQueuePersistedRemovalFenceRecord = {
      schemaVersion: 1,
      ownerUserId: record.ownerUserId,
      queueId: record.queueId,
      digest: record.digest,
      generation: record.generation,
      state: 'pending',
      recordedAt: record.recordedAt,
    };
    let key: string;
    try {
      key = buildRetryQueueRemovalFenceStorageKey(pending);
    } catch {
      return false;
    }
    let raw: string | null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      return false;
    }
    if (raw === null) return true;
    const parsed = parseRetryQueueRemovalFenceStorageEntry(key, raw);
    if (parsed.status !== 'parsed' || !this.sameRemovalFenceRecord(parsed.record, pending)) {
      return false;
    }
    return this.removeRemovalFenceStorageKey(key);
  }

  private cleanupSettledBackedPendingRemovalFences(
    records: readonly RetryQueueLocalRemovalDigestRecord[],
  ): boolean {
    if (records.length === 0) return true;
    for (const record of records) {
      let settled: RetryQueuePersistedRemovalFenceRecord | null;
      try {
        settled = this.readPersistedSettledRemovalFence(record);
      } catch {
        return false;
      }
      if (!settled) return false;
      if (!this.cleanupExactPendingRemovalFenceRecord(record)) {
        this.logger.warn('RetryQueue pending fence cleanup retained evidence', {
          queueId: record.queueId,
          generation: record.generation,
        });
      }
    }
    return true;
  }

  private removeRemovalFenceStorageKey(key: string): boolean {
    if (!key.startsWith(getRetryQueueRemovalFenceStorageKeyPrefix('pending'))) return false;
    try {
      localStorage.removeItem(key);
      return localStorage.getItem(key) === null;
    } catch {
      return false;
    }
  }

  private sameRemovalFenceIdentityAndState(
    left: RetryQueuePersistedRemovalFenceRecord,
    right: RetryQueuePersistedRemovalFenceRecord,
  ): boolean {
    return left.ownerUserId === right.ownerUserId
      && left.queueId === right.queueId
      && left.digest === right.digest
      && left.state === right.state;
  }

  private sameRemovalFenceRecord(
    left: RetryQueuePersistedRemovalFenceRecord,
    right: RetryQueuePersistedRemovalFenceRecord,
  ): boolean {
    return this.sameRemovalFenceIdentityAndState(left, right)
      && left.generation === right.generation
      && left.recordedAt === right.recordedAt;
  }

  private collectPersistedRemovalFenceEntriesForObservation(): {
    entries: Array<{
      storageKey: string;
      raw: string;
      source: 'per-key' | 'legacy';
      record: RetryQueuePersistedRemovalFenceRecord;
    }>;
    malformedEntries: number;
  } {
    const entries: Array<{
      storageKey: string;
      raw: string;
      source: 'per-key' | 'legacy';
      record: RetryQueuePersistedRemovalFenceRecord;
    }> = [];
    let malformedEntries = 0;
    if (typeof localStorage === 'undefined') return { entries, malformedEntries };

    const keys: string[] = [];
    try {
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key?.startsWith(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX)) keys.push(key);
      }
    } catch {
      return { entries, malformedEntries: malformedEntries + 1 };
    }
    for (const key of keys) {
      let raw: string | null;
      try {
        raw = localStorage.getItem(key);
      } catch {
        malformedEntries += 1;
        continue;
      }
      const parsed = parseRetryQueueRemovalFenceStorageEntry(key, raw);
      if (parsed.status === 'parsed') {
        entries.push({ storageKey: key, raw: parsed.raw, source: 'per-key', record: parsed.record });
      } else if (parsed.status === 'malformed') {
        malformedEntries += 1;
      }
    }

    let legacyRaw: string | null;
    try {
      legacyRaw = localStorage.getItem(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY);
    } catch {
      return { entries, malformedEntries: malformedEntries + 1 };
    }
    if (legacyRaw !== null) {
      const legacy = parseRetryQueueRemovalFenceLedger(legacyRaw);
      if (legacy.status === 'parsed') {
        for (const record of legacy.records) {
          entries.push({
            storageKey: RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
            raw: JSON.stringify(record),
            source: 'legacy',
            record,
          });
        }
      } else {
        malformedEntries += 1;
      }
    }
    return { entries, malformedEntries };
  }

  public getRetryQueueRemovalFenceCapacitySnapshot(): RetryQueueRemovalFenceCapacitySnapshot {
    const observation = this.collectPersistedRemovalFenceEntriesForObservation();
    const byIdentity = new Map<string, { pending: boolean; settled: boolean; ownerQueue: string }>();
    if (observation.entries.length > 0 || observation.malformedEntries > 0) {
      for (const entry of observation.entries) {
        const identity = `${entry.record.ownerUserId}\u0000${entry.record.queueId}\u0000${entry.record.digest}`;
        const current = byIdentity.get(identity) ?? {
          pending: false,
          settled: false,
          ownerQueue: `${entry.record.ownerUserId}\u0000${entry.record.queueId}`,
        };
        if (entry.record.state === 'settled') current.settled = true;
        else current.pending = true;
        byIdentity.set(identity, current);
      }
    } else if (typeof localStorage === 'undefined') {
      for (const bucket of this.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.values()) {
        for (const record of bucket.values()) {
          const identity = `${record.ownerUserId}\u0000${record.queueId}\u0000${record.digest}`;
          const current = byIdentity.get(identity) ?? {
            pending: false,
            settled: false,
            ownerQueue: `${record.ownerUserId}\u0000${record.queueId}`,
          };
          if (record.settled) current.settled = true;
          else current.pending = true;
          byIdentity.set(identity, current);
        }
      }
    }
    let pendingDigests = 0;
    let settledDigests = 0;
    const ownerQueueKeys = new Set<string>();
    for (const identity of byIdentity.values()) {
      if (identity.pending) pendingDigests += 1;
      if (identity.settled) settledDigests += 1;
      ownerQueueKeys.add(identity.ownerQueue);
    }
    const totalDigests = byIdentity.size;
    return {
      ownerQueueKeys: ownerQueueKeys.size,
      pendingDigests,
      settledDigests,
      totalDigests,
      observationThreshold: this.removalFenceObservationThreshold,
      overObservationThreshold: totalDigests >= this.removalFenceObservationThreshold,
      malformedEntries: observation.malformedEntries,
      pressureReason: this.queuePressureReason(),
    };
  }

  public getOwnerRetryQueueRemovalFenceSnapshot(
    ownerUserId: string,
  ): RetryQueueOwnerRemovalFenceSnapshot {
    const observation = this.collectPersistedRemovalFenceEntriesForObservation();
    const records: RetryQueueOwnerRemovalFenceRecord[] = observation.entries
      .filter(entry => entry.record.ownerUserId === ownerUserId)
      .map(entry => ({
        ...entry.record,
        storageKey: entry.storageKey,
        raw: entry.raw,
        source: entry.source,
      }));
    records.sort((left, right) => {
      if (left.storageKey !== right.storageKey) {
        return left.storageKey < right.storageKey ? -1 : 1;
      }
      return left.raw < right.raw ? -1 : left.raw > right.raw ? 1 : 0;
    });
    return {
      schemaVersion: 1,
      ownerUserId,
      records,
      capacity: this.getRetryQueueRemovalFenceCapacitySnapshot(),
    };
  }

  /**
   * Read-only, candidate-scoped restore preflight. It never writes storage,
   * mutates the queue, or filters rows. Settled fences are probed at the exact
   * digest key in O(1); only the pending key prefix is read as a bounded
   * snapshot. Any unprovable descriptor, malformed exact/pending evidence, read
   * error, or legacy global ledger makes the verdict "unknown" (fail-closed).
   */
  public classifyRetryQueueRestoreCandidate(
    item: unknown,
    ownerUserId: string,
  ): RetryQueueRestoreRemovalFenceVerdict {
    if (!ownerUserId) return 'unknown';
    if (!inspectRetryQueueValueDescriptors(item).ok) return 'unknown';
    if (!item || typeof item !== 'object') return 'unknown';
    const candidateRecord = item as Record<string, unknown>;
    if (typeof candidateRecord['id'] !== 'string' || candidateRecord['id'].length === 0) {
      return 'unknown';
    }
    const candidate = item as RetryQueueItem;
    let candidateOwner: string;
    try {
      candidateOwner = this.resolveItemOwnerUserId(candidate);
    } catch {
      return 'unknown';
    }
    if (candidateOwner !== ownerUserId) return 'unknown';

    const ownerQueueKey = `${ownerUserId}\u0000${candidateRecord['id']}`;
    const identities = this.buildRetryQueueLocalRemovalIdentityCandidates(candidate, ownerQueueKey);
    if (identities.length === 0) return 'unknown';

    const memoryBucket = this.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.get(ownerQueueKey);
    if (identities.some(identity => memoryBucket?.has(identity.digest) === true)) return 'matched';

    if (typeof localStorage === 'undefined') return 'unknown';
    let exactLookupUnknown = false;
    for (const identity of identities) {
      try {
        if (this.readPersistedExactSettledRemovalFence(identity)) return 'matched';
      } catch {
        exactLookupUnknown = true;
      }
    }
    if (exactLookupUnknown) return 'unknown';

    const pendingPrefix = getRetryQueueRemovalFenceStorageKeyPrefix('pending');
    const pendingKeys: string[] = [];
    try {
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (typeof key === 'string' && key.startsWith(pendingPrefix)) pendingKeys.push(key);
      }
    } catch {
      return 'unknown';
    }
    const identityKeys = new Set(identities.map(identity =>
      `${identity.ownerUserId}\u0000${identity.queueId}\u0000${identity.digest}`));
    for (const key of pendingKeys) {
      let raw: string | null;
      try {
        raw = localStorage.getItem(key);
      } catch {
        return 'unknown';
      }
      const parsed = parseRetryQueueRemovalFenceStorageEntry(key, raw);
      if (parsed.status !== 'parsed' || parsed.record.state !== 'pending') return 'unknown';
      const identityKey = `${parsed.record.ownerUserId}\u0000${parsed.record.queueId}\u0000${parsed.record.digest}`;
      if (identityKeys.has(identityKey)) return 'matched';
    }

    let legacyRaw: string | null;
    try {
      legacyRaw = localStorage.getItem(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY);
    } catch {
      return 'unknown';
    }
    if (legacyRaw !== null) return 'unknown';
    return 'unmatched';
  }
  /**
   * Persists trusted, owner-scoped journal originals restored by an explicit
   * export/backup path. It never mutates the queue or writes a pending removal
   * intent; existing keys are preserved without overwrite.
   */
  public restorePersistedRetryQueueRemovalFenceJournal(
    entries: readonly RetryQueueRemovalFenceRestoreEntry[],
    expectedOwnerUserId: string,
  ): RetryQueueRemovalFenceRestoreResult {
    if (!expectedOwnerUserId) throw new RetryQueueRemovalFenceLedgerError('malformed');
    if (typeof localStorage === 'undefined') {
      throw new RetryQueueRemovalFenceLedgerError('persistence-failed');
    }
    const validated: Array<{
      entry: RetryQueueRemovalFenceRestoreEntry;
      record: RetryQueuePersistedRemovalFenceRecord;
    }> = [];
    for (const entry of entries) {
      if (!entry.storageKey.startsWith(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX)) {
        throw new RetryQueueRemovalFenceLedgerError('malformed');
      }
      const parsed = parseRetryQueueRemovalFenceStorageEntry(entry.storageKey, entry.raw);
      if (parsed.status !== 'parsed' || parsed.record.ownerUserId !== expectedOwnerUserId) {
        throw new RetryQueueRemovalFenceLedgerError('malformed');
      }
      validated.push({ entry, record: parsed.record });
    }

    let restored = 0;
    let alreadyPresent = 0;
    for (const { entry, record } of validated) {
      let existingRaw: string | null;
      try {
        existingRaw = localStorage.getItem(entry.storageKey);
      } catch {
        throw new RetryQueueRemovalFenceLedgerError('read-error');
      }
      if (existingRaw !== null) {
        const existing = parseRetryQueueRemovalFenceStorageEntry(entry.storageKey, existingRaw);
        if (existing.status !== 'parsed'
          || !this.sameRemovalFenceIdentityAndState(existing.record, record)) {
          throw new RetryQueueRemovalFenceLedgerError('malformed');
        }
        alreadyPresent += 1;
        continue;
      }
      try {
        localStorage.setItem(entry.storageKey, entry.raw);
      } catch {
        throw new RetryQueueRemovalFenceLedgerError('persistence-failed');
      }
      let readback: string | null;
      try {
        readback = localStorage.getItem(entry.storageKey);
      } catch {
        throw new RetryQueueRemovalFenceLedgerError('read-error');
      }
      const persisted = parseRetryQueueRemovalFenceStorageEntry(entry.storageKey, readback);
      if (persisted.status !== 'parsed'
        || !this.sameRemovalFenceIdentityAndState(persisted.record, record)) {
        throw new RetryQueueRemovalFenceLedgerError('persistence-failed');
      }
      restored += 1;
    }
    return { restored, alreadyPresent };
  }
  protected capturePendingLocalRemovalTokens(): ReadonlyMap<string, number> {
    return new Map(this.pendingLocallyRemovedRetryItemIds);
  }

  protected capturePendingLocalRemovalIds(
    snapshot: ReadonlyMap<string, number> = this.pendingLocallyRemovedRetryItemIds,
    ownerUserId: string = this.getCurrentOwnerUserId(),
  ): ReadonlySet<string> {
    const ownerPrefix = `${ownerUserId}\u0000`;
    const pending = new Set<string>();
    for (const key of snapshot.keys()) {
      if (key.startsWith(ownerPrefix)) {
        const itemId = key.slice(ownerPrefix.length);
        if (itemId.length > 0) pending.add(itemId);
      }
    }
    return pending;
  }

  protected clearCapturedPendingLocalRemovalTokens(
    capturedPendingTokens: ReadonlyMap<string, number>,
  ): void {
    for (const [key, generation] of capturedPendingTokens) {
      if (this.pendingLocallyRemovedRetryItemIds.get(key) === generation) {
        this.pendingLocallyRemovedRetryItemIds.delete(key);
      }
    }
  }

  protected isCapturedPendingLocalRemovalCurrent(
    capturedPendingTokens: ReadonlyMap<string, number>,
    key: string,
  ): boolean {
    const capturedGeneration = capturedPendingTokens.get(key);
    if (capturedGeneration === undefined) return false;
    const tombstoneGeneration = this.locallyRemovedRetryItemGenerations.get(key);
    if (tombstoneGeneration !== undefined && tombstoneGeneration !== capturedGeneration) {
      return false;
    }
    const currentGeneration = this.pendingLocallyRemovedRetryItemIds.get(key);
    return currentGeneration === undefined || currentGeneration === capturedGeneration;
  }

  protected clearConfirmedPendingLocalRemovalTokens(
    capturedPendingTokens: ReadonlyMap<string, number>,
    confirmedRemovalIds: ReadonlySet<string>,
    ownerUserId: string = this.getCurrentOwnerUserId(),
  ): boolean {
    return this.settleConfirmedLocalRemovalTokens(
      capturedPendingTokens,
      confirmedRemovalIds,
      ownerUserId,
    );
  }

  protected settleConfirmedLocalRemovalTokens(
    capturedPendingTokens: ReadonlyMap<string, number>,
    confirmedRemovalIds?: ReadonlySet<string>,
    ownerUserId: string = this.getCurrentOwnerUserId(),
  ): boolean {
    const ownerPrefix = `${ownerUserId}\u0000`;
    const selectedKeys: Array<{ key: string; generation: number }> = [];
    for (const [key, generation] of capturedPendingTokens) {
      if (this.pendingLocallyRemovedRetryItemIds.get(key) !== generation) continue;
      if (confirmedRemovalIds) {
        const itemId = key.startsWith(ownerPrefix)
          ? key.slice(ownerPrefix.length)
          : !key.includes('\u0000')
            ? key
            : null;
        if (itemId === null || itemId.length === 0 || !confirmedRemovalIds.has(itemId)) continue;
      }
      selectedKeys.push({ key, generation });
    }

    const changed: Array<{
      record: RetryQueueLocalRemovalDigestRecord;
      previousSettled: boolean;
    }> = [];
    for (const { key, generation } of selectedKeys) {
      const bucket = this.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.get(key);
      if (!bucket) continue;
      for (const record of bucket.values()) {
        if (record.generation !== generation || record.settled) continue;
        changed.push({ record, previousSettled: record.settled });
        record.settled = true;
      }
    }
    if (changed.length > 0
      && !this.persistSettledRemovalFenceRecords(changed.map(entry => entry.record))) {
      for (const entry of changed) entry.record.settled = entry.previousSettled;
      this.enterPressureMode('removal_fence_persistence_failed');
      this.logger.error('RetryQueue removal fence settlement persistence failed; pending fence retained');
      return false;
    }

    for (const { key, generation } of selectedKeys) {
      if (this.pendingLocallyRemovedRetryItemIds.get(key) === generation) {
        this.pendingLocallyRemovedRetryItemIds.delete(key);
      }
    }
    if (this.queuePressureReason() === 'removal_fence_persistence_failed') {
      this.clearPressureMode();
    }
    return true;
  }

  protected isRetryQueueItemLocallyRemoved(item: PersistedRetryQueueItem | RetryQueueItem): boolean {
    const exactIdentity = this.buildRetryQueueLocalRemovalIdentity(item);
    if (exactIdentity === null) return false;
    if (this.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey
      .get(exactIdentity.ownerQueueKey)
      ?.has(exactIdentity.digest) === true) {
      return true;
    }
    // Candidate-scoped O(1) lookup: never enumerate or materialize lifetime
    // settled history in memory. Malformed/read failures propagate fail-closed.
    return this.readPersistedSettledRemovalFence(exactIdentity) !== null;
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

  protected removeItemsFromAllViews(itemIds: Set<string>): ReadonlyMap<string, number> {
    const capturedPendingTokens = new Map<string, number>();
    if (itemIds.size === 0) {
      return capturedPendingTokens;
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
    if (removableIds.size === 0) return capturedPendingTokens;

    const removableRows = [...new Set([...this.hiddenQueueItems, ...this.queue])]
      .filter(item => removableIds.has(item.id));
    if (removableRows.length === 0) return capturedPendingTokens;
    return this.removeRetryQueueRowsByReference(removableRows);
  }

  protected clearLocallyRemovedRetryItemIds(
    itemIds: Set<string>,
    ownerUserId?: string,
    capturedPendingTokens?: ReadonlyMap<string, number>,
  ): void {
    if (!capturedPendingTokens) {
      for (const itemId of itemIds) {
        if (ownerUserId === undefined) this.deleteLocallyRemovedRetryItemKey(itemId);
        const scopedKey = ownerUserId === undefined ? null : `${ownerUserId}\u0000${itemId}`;
        if (scopedKey !== null) this.deleteLocallyRemovedRetryItemKey(scopedKey);
        for (const key of [...this.locallyRemovedRetryItemIds]) {
          if (scopedKey !== null ? key === scopedKey : key.endsWith(`\u0000${itemId}`)) {
            this.deleteLocallyRemovedRetryItemKey(key);
          }
        }
      }
      return;
    }

    const capturedForRequest = new Map<string, number>();
    for (const [key, generation] of capturedPendingTokens) {
      const separatorIndex = key.indexOf('\u0000');
      const keyItemId = separatorIndex === -1 ? key : key.slice(separatorIndex + 1);
      if (!itemIds.has(keyItemId)) continue;
      if (ownerUserId !== undefined && key !== `${ownerUserId}\u0000${keyItemId}`) continue;
      capturedForRequest.set(key, generation);
      if (!this.isCapturedPendingLocalRemovalCurrent(capturedPendingTokens, key)) continue;
      this.deleteLocallyRemovedRetryItemKey(key);
    }
    this.clearCapturedPendingLocalRemovalTokens(capturedForRequest);
  }

  protected abstract saveToStorage(options?: { reportFailure?: boolean }): void;
  protected abstract saveToStorageImmediate(
    pendingRemovalIds?: ReadonlySet<string>,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean>;
  protected abstract saveToStorageSync(options?: { reportFailure?: boolean }): void;
  protected abstract saveToLocalStorage(
    options?: RetryQueueLocalStorageSaveOptions,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): boolean;
  protected abstract initDb(): Promise<IDBDatabase | null>;
  protected abstract loadFromStorage(): Promise<void>;
  abstract persistNow(
    pendingRemovalIds?: ReadonlySet<string>,
    boundary?: RetryQueuePersistBoundaryContext,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean>;
  abstract closeStorageConnections(): Promise<void>;
  abstract processQueue(maxItems?: number, manualTrigger?: boolean): Promise<RetryQueueSliceResult>;
  abstract processQueueSlice(options?: RetryQueueSliceOptions): Promise<RetryQueueSliceResult>;
  abstract checkCapacityWarning(options?: { reportStorageRecoveryFailure?: boolean }): void;
  abstract getTypeBreakdown(): Record<string, number>;
  abstract refreshLegacyReviewCount(): void;
  protected abstract reportEnqueueRejected(
    type: RetryableEntityType,
    operation: RetryableOperation,
    dataId: string,
    reason: string,
  ): void;
  protected abstract tryRecoverQueueFullPressure(
    force?: boolean,
    reportStorageRecoveryFailure?: boolean,
  ): void;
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
