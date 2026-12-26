/**
 * RetryQueueService - 重试队列管理
 *
 * 公开 Angular 服务入口。具体职责按层下切到同目录的 queue item、capacity、legacy review、
 * circuit breaker、runner 和 storage 层，保持单实例状态与原公开 API 不变。
 */
import { Injectable, Injector, inject } from '@angular/core';
import type { Connection, Task } from '../../../../models';
import { TIMEOUT_CONFIG } from '../../../../config';
import { localBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';
import { RetryQueueMemorySnapshotRegistry } from '../../../../services/retry-queue-memory-snapshot-provider';
import type { LeaseHandle } from '../../../../services/sync-writer-lease.service';
import type { RetryQueueValidatedRestorePolicy } from './retry-queue-backup-restore.helpers';
import type {
  RetryQueuePersistBoundaryContext,
  RetryQueuePersistenceFailureReporter,
} from './retry-queue-base.service';
import type {
  QueuedAction,
  RetryQueueSupersessionEntityType,
  RetryQueueSupersessionItemIdentity,
  RetryQueueSupersessionReservation,
} from '../../../../services/action-queue.types';
import { RetryQueuePendingLocalRemovalUnconfirmedError, RetryQueueStorageLayer } from './retry-queue-storage.service';
import type {
  PersistedRetryQueueItem,
  RetryQueueItem,
  RetryQueueStorageLoadToken,
} from './retry-queue.types';
import {
  RetryQueueActionQueueSupersessionController,
  type RetryQueueActionQueueSupersessionBridge,
  type RetryQueueActionQueueSupersessionContext,
  type RetryQueueSupersessionReplayDecision,
} from './retry-queue-action-queue-supersession.controller';
import { buildConnectionReplayPayloadSignature } from './connection-sync-operations.helpers';
import { RetryQueueProjectCleanupController } from './retry-queue-project-cleanup.controller';
import { buildActionQueuePayloadSignature, canonicalizePersistedValue } from '../../../../services/action-queue-identity.helpers';

interface RetryQueueSupersessionContext {
  storageLoad: RetryQueueStorageLoadToken;
  bridge: RetryQueueActionQueueSupersessionBridge | null;
  actionQueue: RetryQueueActionQueueSupersessionContext | null;
}

export type RetryQueueSupersessionSelection =
  | { status: 'unknown' }
  | { status: 'ready'; retryItems: RetryQueueSupersessionItemIdentity[] };

export type RetryQueueConnectionReplayCommitInput = {
  actionId: string;
  actionOperationId: string;
  connection: Connection;
  projectId: string;
  sourceUserId: string;
  payloadSignature: string;
  leaseSignal: AbortSignal;
  isFenceCurrent: () => boolean;
};

export type RetryQueueConnectionReplayCommitResult = {
  status: 'current' | 'committed' | 'deferred';
};

export type RetryQueueTaskReplayCommitBlockReason =
  | 'invalid-replay-identity'
  | 'duplicate-retry-candidates'
  | 'retry-identity-mismatch';

export type RetryQueueTaskReplayCommitResult =
  | RetryQueueConnectionReplayCommitResult
  | { status: 'blocked'; reason: RetryQueueTaskReplayCommitBlockReason; retryCandidates?: RetryQueueItem[] };

export type RetryQueueTaskReplayCommitInput = Omit<
  RetryQueueConnectionReplayCommitInput,
  'connection'
> & {
  task: Task;
  writeIntent?: RetryQueueItem['writeIntent'];
};

type RetryQueueReplayCommitInput = Omit<
  RetryQueueConnectionReplayCommitInput,
  'connection'
> & {
  entityType: 'connection' | 'task';
  data: Connection | Task;
  writeIntent?: RetryQueueItem['writeIntent'];
};

export type {
  LegacyRetryReviewItem,
  RetryOperationHandler,
  RetryQueueItem,
  RetryQueueLastFailure,
  RetryQueueProjectPendingWriteState,
  RetryQueueSliceOptions,
  RetryQueueSliceResult,
  RetryQueueUnknownOutcomeReconcileResult,
  TaskDeleteBaseUpdatedAtMap,
  RetryableEntityType,
  RetryableOperation,
} from './retry-queue.types';
export { RetryQueueClearPersistenceError } from './retry-queue-items.service';

@Injectable({
  providedIn: 'root'
})
export class RetryQueueService extends RetryQueueStorageLayer {
  private actionQueueSupersessionBridge: RetryQueueActionQueueSupersessionBridge | null = null;
  private readonly locallyClearedSupersessionTokens = new Set<string>();
  private pendingRemovalLoadBlock: { ownerUserId: string; epoch: number } | null = null;
  private readonly actionQueueSupersession = new RetryQueueActionQueueSupersessionController({
    getBridge: () => this.actionQueueSupersessionBridge,
    clearOrphanReservations: (item, tokens, signal) =>
      this.clearOrphanActionQueueSupersessions(item, tokens, signal),
  });
  private readonly projectCleanup: RetryQueueProjectCleanupController;
  private readonly injector = inject(Injector);
  private readonly memorySnapshotRegistry = inject(RetryQueueMemorySnapshotRegistry, { optional: true });

  constructor() {
    super();
    this.projectCleanup = new RetryQueueProjectCleanupController({
      storeName: this.DB_CONFIG.storeName,
      captureStorageLoadToken: () => this.captureStorageLoadToken(),
      isStorageLoadTokenCurrent: token => this.isStorageLoadTokenCurrent(token),
      isOwnerStorageLoadConfirmed: ownerUserId => this.isOwnerStorageLoadConfirmed(ownerUserId),
      resolveItemOwnerUserId: item => this.resolveItemOwnerUserId(item),
      initDb: () => this.initDb(),
      getVisibleQueue: () => this.queue,
      getHiddenQueue: () => this.hiddenQueueItems,
      isRetryQueueItemBlocked: item => this.isRetryQueueItemBlocked(item),
      readPersistedItems: db => this.readPersistedItems(db),
      persistNow: () => this.persistNow(),
      removeRetryItemsDurably: (itemIds, persistNow) =>
        this.removeRetryItemsDurably(itemIds, persistNow),
      saveToStorage: () => this.saveToStorage(),
    });

    // 初始化时加载队列；共享给 clear() 的屏障，避免空视图抢先成功返回。
    // 构造器不能留下未处理的异步拒绝。
    const initialStorageLoad = this.initializeStorageLoad();
    this.trackInitialStorageLoad(initialStorageLoad);
    void initialStorageLoad.catch(error => {
      this.markInitialStorageLoadFailed(error);
      this.logger.warn('RetryQueue 初始化加载异步任务失败，已跳过本次启动加载', error);
    });
    
    // 【P2-19 修复】恢复熔断器状态
    this.loadCircuitState();
    this.refreshLegacyReviewCount();
    this.repairQuarantinedBlackBoxEntriesFromStorage();

    let unregisterMemorySnapshotProvider: (() => void) | null = null;
    this.destroyRef.onDestroy(() => {
      unregisterMemorySnapshotProvider?.();
      this.lifecycleClosed = true;
      this.stopLoop();
      void this.flushStorageOnDestroy();
    });
    unregisterMemorySnapshotProvider = this.memorySnapshotRegistry?.register(
      this.injector,
      this,
      ownerUserId => this.getOwnerRawEvidenceSnapshot(ownerUserId),
    ) ?? null;
  }

  private async flushStorageOnDestroy(): Promise<void> {
    const settled = await this.whenQueueMutationsSettled(TIMEOUT_CONFIG.QUICK);
    if (!settled) {
      // Destroy drain timed out: keep the already persisted evidence, skip a racy flush,
      // then close connections. Closing IDB does not abort transactions already in flight.
      this.logger.warn('RetryQueue 销毁等待队列变更超时，跳过本次持久化并保留已有证据');
      try {
        await this.closeStorageConnections();
      } catch (error) {
        this.logger.warn('RetryQueue 销毁关闭存储连接失败', error);
      }
      return;
    }

    try {
      await this.persistNow();
    } catch (error) {
      this.logger.warn('RetryQueue 销毁持久化失败，继续关闭存储连接', error);
    }

    try {
      await this.closeStorageConnections();
    } catch (error) {
      this.logger.warn('RetryQueue 销毁关闭存储连接失败', error);
    }
  }

  private async initializeStorageLoad(): Promise<void> {
    return localBackupUiRestoreWriterQuiescence.runAsync(this.getCurrentOwnerUserId(), 'retry-queue', async () => {
    const loadToken = this.captureStorageLoadToken();

    try {
      await this.initDb();
      if (!this.isStorageLoadTokenCurrent(loadToken)) {
        this.logStaleStorageLoad(loadToken, 'constructor:init-db');
        return;
      }

      await this.loadFromStorage();
    } catch (error) {
      this.markInitialStorageLoadFailed(error);
      this.logger.warn('RetryQueue 初始化加载失败，已跳过本次启动加载', error);
    }
    });
  }
  
  async closeStorageConnections(): Promise<void> {
    if (this.saveDebounceTimer !== null) {
      clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
      this.saveDebounceWriter?.release();
      this.saveDebounceWriter = null;
    }
    this.saveDebounceOwnerSession = null;

    const pendingDbInit = this.dbInitPromise;
    this.dbInitPromise = null;

    if (pendingDbInit) {
      try {
        const pendingDb = await pendingDbInit;
        pendingDb?.close();
      } catch {
        // 忽略打开失败：此时不存在可关闭连接
      }
    }

    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  protected override async initDb(): Promise<IDBDatabase | null> {
    return await super.initDb();
  }

  protected override async loadFromStorage(): Promise<void> {
    await localBackupUiRestoreWriterQuiescence.runContinuationAsync(
      this.getCurrentOwnerUserId(),
      'retry-queue',
      async () => {
        const loadToken = this.captureStorageLoadToken();
        this.pendingRemovalLoadBlock = null;
        try {
          await super.loadFromStorage();
        } catch (error) {
          if (error instanceof RetryQueuePendingLocalRemovalUnconfirmedError
            && this.isStorageLoadTokenCurrent(loadToken)) {
            this.pendingRemovalLoadBlock = this.captureOwnerSession();
          }
          throw error;
        }
        this.restorePendingUnknownOutcomeFenceAfterStorageLoad();
      },
    );
  }

  override async reloadFromStorageForCurrentOwner(
    options?: { recoverPendingRemovals?: boolean },
  ): Promise<void> {
    const ownerUserId = this.getCurrentOwnerUserId();
    const authFence = this.authService.captureAuthIdentityFence?.();
    await super.reloadFromStorageForCurrentOwner();
    const blocked = this.pendingRemovalLoadBlock;
    if (!options?.recoverPendingRemovals || !blocked || blocked.ownerUserId !== ownerUserId || !authFence) return;

    const token = this.captureStorageLoadToken();
    const isCurrent = () => this.pendingRemovalLoadBlock === blocked
      && this.isOwnerSessionCurrent(blocked)
      && this.isStorageLoadTokenCurrent(token)
      && this.authService.captureAuthIdentityFence?.() === authFence;
    const recovered = await localBackupUiRestoreWriterQuiescence.runAsync(
      ownerUserId, 'retry-queue', () => this.recoverInterruptedRemovals(ownerUserId, isCurrent),
    );
    if (recovered && isCurrent()) {
      await super.reloadFromStorageForCurrentOwner();
    }
  }

  private async recoverInterruptedRemovals(ownerUserId: string, isCurrent: () => boolean): Promise<boolean> {
    if (!isCurrent()) return false;
    const requiresLease = this.isSyncWriterLeaseRequired();
    const lease = requiresLease ? await this.acquireSyncWriterLease() : null;
    const canWrite = () => isCurrent() && !lease?.signal?.aborted;
    try {
      if (!canWrite() || (requiresLease && (!lease || lease.mode === 'memory-only'))) return false;
      return await this.runQueueMutation(async () => {
        if (!canWrite() || this.getPersistedItems().length > 0) return false;

        const db = await this.initDb();
        const durable = db ? await this.readPersistedItems(db) : null;
        if (!durable || !canWrite()) return false;

        this.loadPersistedRemovalFences();
        const tokens = this.capturePendingLocalRemovalTokens();
        const prefix = ownerUserId + '\u0000';
        if (tokens.size === 0 || [...tokens.keys()].some(key => !key.startsWith(prefix))) return false;

        const mirror = this.readRawLocalStorageItemsForPendingConfirmation();
        if (!mirror || !this.prepareInterruptedRemovalWrite(durable)) return false;
        const retained = [...durable, ...mirror].filter(item => item?.sourceUserId === ownerUserId
          && this.isCapturedPendingLocalRemovalCurrent(tokens, prefix + item.id)
          && this.isRetryQueueItemLocallyRemoved(item));
        // Retain an exportable, owner-bound copy before resuming the interrupted local removal.
        if (!retained.every(item => canWrite()
          && this.quarantineLegacyRetryItem(item as RetryQueueItem, 'unconfirmed-local-removal', false))) {
          return false;
        }
        return canWrite() && await this.persistNow();
      });
    } catch (error) {
      this.logger.warn('RetryQueue interrupted local removal remains unconfirmed', error);
      return false;
    } finally {
      if (lease) await lease.release().catch(() => undefined);
    }
  }

  protected override saveToStorage(options?: { reportFailure?: boolean }): void {
    super.saveToStorage(options);
  }

  protected override async saveToStorageImmediate(
    pendingRemovalIds?: ReadonlySet<string>,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean> {
    return await super.saveToStorageImmediate(pendingRemovalIds, reportFailure);
  }

  configureActionQueueSupersessionBridge(
    bridge: RetryQueueActionQueueSupersessionBridge,
  ): void {
    this.actionQueueSupersessionBridge = bridge;
  }

  async inspectTaskReplayIdentityConflictCandidates(input: {
    ownerUserId: string;
    taskId: string;
    projectId: string;
  }, signal: AbortSignal = new AbortController().signal): Promise<
    | { status: 'ready'; candidates: RetryQueueItem[] }
    | { status: 'unknown' }
  > {
    if (!input.ownerUserId || !input.taskId || !input.projectId) return { status: 'unknown' };
    const authoritative = await this.readAuthoritativeSupersessionItems(input.ownerUserId, signal);
    if (!authoritative || signal.aborted) return { status: 'unknown' };
    return {
      status: 'ready',
      candidates: authoritative
        .filter(item => item.type === 'task'
          && item.data.id === input.taskId
          && item.sourceUserId === input.ownerUserId
          && item.projectId === input.projectId)
        .map(item => structuredClone(item) as RetryQueueItem)
        .sort((left, right) => left.id.localeCompare(right.id)),
    };
  }

  async inspectActionQueueSupersessionTargets(action: Pick<
    QueuedAction,
    'entityType' | 'entityId' | 'operationId'
  > & Partial<Pick<QueuedAction, 'type' | 'payload'>>,
  ownerUserId: string, signal: AbortSignal): Promise<RetryQueueSupersessionSelection> {
    if (!this.isSupersessionEntityType(action.entityType)) return { status: 'unknown' };
    if (!this.isOwnerStorageLoadConfirmed(ownerUserId)) {
      return await this.inspectUnrelatedTaskDuringPendingRemoval(action, ownerUserId, signal);
    }
    const authoritative = await this.readAuthoritativeSupersessionItems(ownerUserId, signal);
    if (!authoritative) return { status: 'unknown' };
    const retryItems = authoritative
      .filter((item): item is PersistedRetryQueueItem & { operationId: string } =>
        typeof item.operationId === 'string'
        && item.type === action.entityType
        && item.data.id === action.entityId
        && item.sourceUserId === ownerUserId
        && item.operationId !== action.operationId)
      .map(item => ({ id: item.id, operationId: item.operationId }))
      .sort((left, right) => left.id.localeCompare(right.id));
    return { status: 'ready', retryItems };
  }

  /**
   * A retained removal blocks normal RetryQueue restore. An unrelated task edit can
   * still prove absence of a predecessor without admitting or changing any retry row.
   */
  private async inspectUnrelatedTaskDuringPendingRemoval(
    action: Parameters<RetryQueueService['inspectActionQueueSupersessionTargets']>[0],
    ownerUserId: string,
    signal: AbortSignal,
  ): Promise<RetryQueueSupersessionSelection> {
    const blockedLoad = this.pendingRemovalLoadBlock;
    const payload = action.payload;
    if (!blockedLoad || blockedLoad.ownerUserId !== ownerUserId
      || action.entityType !== 'task' || action.type !== 'update'
      || !payload || !('task' in payload) || !('projectId' in payload)
      || !('writeIntent' in payload) || payload.writeIntent !== 'task_structure_update'
      || payload.task?.id !== action.entityId
      || typeof payload.projectId !== 'string' || !payload.projectId
      || !('sourceUserId' in payload) || payload.sourceUserId !== ownerUserId) {
      return { status: 'unknown' };
    }

    const context = this.captureSupersessionContext(ownerUserId);
    const isCurrent = () => this.pendingRemovalLoadBlock === blockedLoad
      && this.isOwnerSessionCurrent(blockedLoad)
      && this.isSupersessionContextCurrent(context, ownerUserId, signal, false);
    return await this.verifyNoTaskRecoveryPredecessor(ownerUserId, payload.projectId, action.entityId, isCurrent)
      ? { status: 'ready', retryItems: [] } : { status: 'unknown' };
  }

  /** Historical recovery requires absence in all retry stores, even if the in-memory view is unavailable. */
  verifyHistoricalPositionRecoveryScope(
    ownerUserId: string, projectId: string, taskId: string, isWriterCurrent: () => boolean,
  ): Promise<boolean> {
    const session = this.captureOwnerSession();
    const storageLoad = this.captureStorageLoadToken();
    const authFence = this.authService.captureAuthIdentityFence?.();
    const isCurrent = () => !!authFence && session.ownerUserId === ownerUserId
      && this.isOwnerSessionCurrent(session) && this.isStorageLoadTokenCurrent(storageLoad)
      && this.authService.captureAuthIdentityFence?.() === authFence && isWriterCurrent();
    return this.verifyNoTaskRecoveryPredecessor(ownerUserId, projectId, taskId, isCurrent);
  }

  private async verifyNoTaskRecoveryPredecessor(
    ownerUserId: string, projectId: string, taskId: string, isCurrent: () => boolean,
  ): Promise<boolean> {
    try {
      if (!ownerUserId || !projectId || !taskId || !isCurrent()) return false;
      const db = await this.initDb();
      if (!db || !isCurrent()) return false;
      const stored = await this.readPersistedItems(db);
      if (!stored || !isCurrent()) return false;
      const mirror = this.readRawLocalStorageItemsForPendingConfirmation();
      return !!mirror && ![...stored, ...mirror, ...this.getPersistedItems()].some(item => {
        if (!item || typeof item.sourceUserId !== 'string' || !item.sourceUserId) return true;
        if (item.sourceUserId !== ownerUserId) return false;
        if (!item.data || typeof item.data.id !== 'string' || !item.data.id) return true;
        if (item.type === 'project') return item.data.id === projectId;
        if (item.type === 'task' && item.data.id === taskId) return true;
        if (!item.projectId) return true;
        return item.projectId === projectId && (item.type !== 'task' || item.operation !== 'upsert');
      }) && isCurrent();
    } catch {
      return false;
    }
  }

  private async readAuthoritativeSupersessionItems(
    ownerUserId: string,
    signal: AbortSignal,
  ): Promise<PersistedRetryQueueItem[] | null> {
    const token = this.captureSupersessionContext(ownerUserId);
    if (!this.isSupersessionContextCurrent(token, ownerUserId, signal)) return null;
    const db = await this.initDb().catch(() => null);
    if (!db || !this.isSupersessionContextCurrent(token, ownerUserId, signal)) return null;
    const items = await this.readPersistedItems(db).catch(() => null);
    return items && this.isSupersessionContextCurrent(token, ownerUserId, signal)
      ? items
      : null;
  }

  async reserveActionQueueSupersession(
    reservation: RetryQueueSupersessionReservation,
    signal: AbortSignal,
    expectedItems?: readonly RetryQueueItem[],
  ): Promise<boolean> {
    if (signal.aborted || !this.isReservationCanonical(reservation)) return false;
    const authoritative = await this.readAuthoritativeSupersessionItems(
      reservation.ownerUserId,
      signal,
    );
    if (!authoritative) return false;
    const identities = new Map(reservation.retryItems.map(identity => [identity.id, identity.operationId]));
    const selected = authoritative.filter(item => identities.get(item.id) === item.operationId);
    if (selected.length !== identities.size || selected.some(item =>
      item.sourceUserId !== reservation.ownerUserId
      || item.type !== reservation.entityType
      || item.data.id !== reservation.entityId
      || item.operationId === reservation.actionOperationId)) {
      return false;
    }
    // A stale mirror cannot acknowledge this reservation. Check before mutating the
    // live queue or committing another token to IndexedDB.
    if (!this.canReserveAgainstLocalStorageMirror(selected)) {
      this.createRetryQueuePersistenceFailureReporter(
        { stage: 'storage-readback', entityType: reservation.entityType },
        { session: this.captureOwnerSession(), expectedOwnerUserId: reservation.ownerUserId },
      )({ stage: 'storage-readback', reason: 'readback-mismatch' });
      return false;
    }
    if (expectedItems !== undefined) {
      if (expectedItems.length !== selected.length) return false;
      const expectedById = new Map(expectedItems.map(item => [item.id, item]));
      for (const item of selected) {
        const expected = expectedById.get(item.id);
        if (!expected || expected.operationId !== item.operationId
          || ((item.actionQueueSupersessions?.length ?? 0) > 0
            && item.actionQueueSupersessions?.some(current => current.token !== reservation.token) !== false)
          || canonicalizePersistedValue(withoutSupersessions(item))
            !== canonicalizePersistedValue(withoutSupersessions(expected))) {
          return false;
        }
      }
    }
    this.mapQueueViews(item => identities.get(item.id) === item.operationId
      ? { ...item, actionQueueSupersessions: this.mergeReservations(item.actionQueueSupersessions, [reservation]) }
      : item);
    return await this.persistSupersessionState(
      reservation.ownerUserId,
      signal,
      items => reservation.retryItems.every(identity => {
        const item = items.find(current =>
          current.id === identity.id && current.operationId === identity.operationId
          && current.sourceUserId === reservation.ownerUserId
          && current.type === reservation.entityType && current.data?.id === reservation.entityId);
        return item?.actionQueueSupersessions?.some(current => current.token === reservation.token) === true;
      }),
      // IDs this mutation must confirm in IDB before any localStorage fallback write.
      // They are affected reservations, not deletion intents.
      new Set(reservation.retryItems.map(identity => identity.id)),
      reservation.entityType,
    );
  }

  async settleActionQueueSupersessions(
    action: QueuedAction,
    signal: AbortSignal,
  ): Promise<boolean> {
    const reservations = action.retryQueueSupersessions ?? [];
    if (reservations.length === 0) return true;
    if (signal.aborted || reservations.some(current =>
      !this.isReservationForAction(current, action))) return false;
    const ownerUserId = reservations[0].ownerUserId;
    if (reservations.some(current => current.ownerUserId !== ownerUserId)) return false;
    const authoritative = await this.readAuthoritativeSupersessionItems(ownerUserId, signal);
    if (!authoritative) return false;
    const reservationsByToken = new Map(reservations.map(current => [current.token, current]));
    const currentItems = authoritative;
    const exactItemIds = new Set<string>();
    const carriedTokensByItemId = new Map<string, Set<string>>();
    const clearedReservationsByItemId = new Map<string, RetryQueueSupersessionReservation[]>();
    for (const item of currentItems) {
      const attached = item.actionQueueSupersessions?.filter(current =>
        reservationsByToken.has(current.token)) ?? [];
      if (attached.length === 0) continue;
      if (item.sourceUserId !== ownerUserId
        || item.type !== action.entityType
        || item.data.id !== action.entityId
        || attached.some(current => !this.sameReservation(
          current,
          reservationsByToken.get(current.token),
        ))) {
        return false;
      }
      const allExact = attached.every(reservation => reservation.retryItems.some(identity =>
        identity.id === item.id && identity.operationId === item.operationId));
      if (allExact) {
        exactItemIds.add(item.id);
        continue;
      }
      const carriedTokens = new Set(attached.map(reservation => reservation.token));
      carriedTokensByItemId.set(item.id, carriedTokens);
      clearedReservationsByItemId.set(item.id, attached);
    }
    if (reservations.some(reservation => reservation.retryItems.some(identity => {
      const exact = currentItems.find(item =>
        item.id === identity.id && item.operationId === identity.operationId);
      return exact !== undefined && !exact.actionQueueSupersessions?.some(current =>
        this.sameReservation(current, reservation));
    }))) {
      return false;
    }
    for (const tokens of carriedTokensByItemId.values()) {
      for (const token of tokens) this.locallyClearedSupersessionTokens.add(token);
    }
    if (carriedTokensByItemId.size > 0) {
      this.mapQueueViews(item => {
        const tokens = carriedTokensByItemId.get(item.id);
        return tokens ? this.withoutReservations(item, tokens) : item;
      });
    }
    const settledItemIds = new Set<string>([...exactItemIds, ...carriedTokensByItemId.keys()]);
    const persistSettlement = () => this.persistSupersessionState(
      ownerUserId,
      signal,
      items => this.isSupersessionSettlementPersisted(
        items,
        reservations,
      ),
      settledItemIds,
      action.entityType,
    );
    const committed = exactItemIds.size > 0
      ? await this.removeRetryItemsDurably(exactItemIds, persistSettlement)
      : await persistSettlement();
    for (const tokens of carriedTokensByItemId.values()) {
      for (const token of tokens) this.locallyClearedSupersessionTokens.delete(token);
    }
    if (committed) return true;
    if (clearedReservationsByItemId.size > 0) {
      this.mapQueueViews(item => {
        const cleared = clearedReservationsByItemId.get(item.id);
        return cleared ? {
          ...item,
          actionQueueSupersessions: this.mergeReservations(item.actionQueueSupersessions, cleared),
        } : item;
      });
      this.saveToStorage();
    }
    return false;
  }

  private isSupersessionSettlementPersisted(
    items: readonly PersistedRetryQueueItem[],
    reservations: RetryQueueSupersessionReservation[],
  ): boolean {
    const tokens = new Set(reservations.map(current => current.token));
    return items.every(item =>
      !item.actionQueueSupersessions?.some(current => tokens.has(current.token))
      && !reservations.some(reservation => reservation.retryItems.some(identity =>
        identity.id === item.id && identity.operationId === item.operationId)));
  }

  protected override selectRetryQueueEntityWinner(
    currentWinner: RetryQueueItem,
    incoming: RetryQueueItem,
    options: { preferCurrentOnTie?: boolean } = {},
  ): RetryQueueItem {
    const winner = super.selectRetryQueueEntityWinner(currentWinner, incoming, options);
    const actionQueueSupersessions = this.mergeReservations(
      currentWinner.actionQueueSupersessions,
      incoming.actionQueueSupersessions,
    ).filter(reservation => !this.locallyClearedSupersessionTokens.has(reservation.token));
    if (actionQueueSupersessions.length > 0) {
      return { ...winner, actionQueueSupersessions };
    }
    if (currentWinner.actionQueueSupersessions || incoming.actionQueueSupersessions) {
      const { actionQueueSupersessions: _removed, ...withoutReservations } = winner;
      return withoutReservations;
    }
    return winner;
  }

  protected async handleActionQueueSupersessionBeforeReplay(
    item: RetryQueueItem,
    lease: LeaseHandle | null,
  ): Promise<RetryQueueSupersessionReplayDecision> {
    return await this.actionQueueSupersession.beforeReplay(item, lease);
  }

  private async clearOrphanActionQueueSupersessions(
    item: RetryQueueItem,
    reservationTokens: string[],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return false;
    const isSameItem = (current: PersistedRetryQueueItem) =>
      current.id === item.id && current.operationId === item.operationId
      && current.sourceUserId === item.sourceUserId && current.type === item.type
      && current.data?.id === item.data.id && current.projectId === item.projectId;
    const authoritative = await this.readAuthoritativeSupersessionItems(item.sourceUserId ?? '', signal);
    const latest = authoritative?.find(isSameItem);
    const removedTokens = new Set(reservationTokens);
    const removedReservations = latest?.actionQueueSupersessions?.filter(current =>
      removedTokens.has(current.token)) ?? [];
    if (!latest || removedReservations.length !== removedTokens.size) return false;
    for (const token of removedTokens) this.locallyClearedSupersessionTokens.add(token);
    this.mapQueueViews(current => isSameItem(current)
      ? this.withoutReservations(current, removedTokens)
      : current);
    const committed = await this.persistSupersessionState(
      item.sourceUserId ?? '',
      signal,
      items => {
        const persisted = items.find(isSameItem);
        return persisted !== undefined && reservationTokens.every(token =>
          !persisted.actionQueueSupersessions?.some(current => current.token === token));
      },
      new Set([item.id]),
      item.type,
    );
    for (const token of removedTokens) this.locallyClearedSupersessionTokens.delete(token);
    if (committed) return true;
    this.mapQueueViews(current => isSameItem(current)
      ? {
          ...current,
          actionQueueSupersessions: this.mergeReservations(
            current.actionQueueSupersessions,
            removedReservations,
          ),
        }
      : current);
    this.saveToStorage();
    return false;
  }

  private async persistSupersessionState(
    ownerUserId: string,
    signal: AbortSignal,
    verify: (items: readonly PersistedRetryQueueItem[]) => boolean,
    pendingRemovalIds?: ReadonlySet<string>,
    entityType?: string,
  ): Promise<boolean> {
    const token = this.captureSupersessionContext(ownerUserId);
    if (!this.isSupersessionContextCurrent(token, ownerUserId, signal)) return false;
    const session = this.captureOwnerSession();
    const boundary: RetryQueuePersistBoundaryContext = {
      stage: 'queue-persist',
      entityType: entityType ?? this.resolveRetryQueuePersistenceEntityType(),
    };
    const reportFailure = this.createRetryQueuePersistenceFailureReporter(boundary, {
      session,
      expectedOwnerUserId: ownerUserId,
    });
    try {
      if (!await this.persistNow(pendingRemovalIds, boundary)) return false;
    } catch {
      return false;
    }
    if (!this.isSupersessionContextCurrent(token, ownerUserId, signal)) return false;

    try {
      const db = await this.initDb();
      if (!this.isSupersessionContextCurrent(token, ownerUserId, signal)) return false;
      if (!db) {
        reportFailure({ stage: 'queue-persist', reason: 'storage-failed' });
        return false;
      }
      const idbItems = await this.readPersistedItems(db);
      if (!this.isSupersessionContextCurrent(token, ownerUserId, signal)) return false;
      if (!idbItems || !verify(idbItems)) {
        reportFailure({ stage: 'storage-readback', reason: 'readback-mismatch' });
        return false;
      }
      if (typeof localStorage === 'undefined') return true;
      if (!this.saveToLocalStorageWithFinalReport({}, boundary, session)) return false;
      if (!this.isSupersessionContextCurrent(token, ownerUserId, signal)) return false;
      // Verify the exact mirror write. Loading the executable queue can
      // archive and filter an expired row while its reservations are being cleared.
      const mirror = this.readLocalStorageEnvelope({ logErrors: false });
      if (!mirror || !verify(mirror.items)) {
        reportFailure({ stage: 'storage-readback', reason: 'readback-mismatch' });
        return false;
      }
      return true;
    } catch (error) {
      if (this.isSupersessionContextCurrent(token, ownerUserId, signal)) {
        reportFailure({
          stage: 'queue-persist',
          reason: this.durablePersistenceReasonFromError(error),
        });
      }
      return false;
    }
  }

  private isSupersessionContextCurrent(
    token: RetryQueueSupersessionContext | null,
    ownerUserId: string,
    signal: AbortSignal,
    requireLoaded = true,
  ): boolean {
    if (!token || signal.aborted
      || token.storageLoad.ownerUserId !== ownerUserId
      || !this.isStorageLoadTokenCurrent(token.storageLoad)
      || (requireLoaded && !this.isOwnerStorageLoadConfirmed(ownerUserId))
      || token.bridge !== this.actionQueueSupersessionBridge) return false;
    try {
      return token.bridge === null
        || (token.actionQueue !== null && token.bridge.isContextCurrent(token.actionQueue));
    } catch {
      return false;
    }
  }

  private captureSupersessionContext(ownerUserId: string): RetryQueueSupersessionContext | null {
    const bridge = this.actionQueueSupersessionBridge;
    try {
      return {
        storageLoad: this.captureStorageLoadToken(),
        bridge,
        actionQueue: bridge?.captureContext(ownerUserId) ?? null,
      };
    } catch {
      // Missing bridge identity evidence fails closed.
    }
    return null;
  }

  private mapQueueViews(mapper: (item: RetryQueueItem) => RetryQueueItem): void {
    this.queue = this.queue.map(mapper);
    this.hiddenQueueItems = this.hiddenQueueItems.map(mapper);
    this.touchQueueState();
  }

  private withoutReservations(item: RetryQueueItem, removedTokens: Set<string>): RetryQueueItem {
    const remaining = item.actionQueueSupersessions?.filter(current => !removedTokens.has(current.token)) ?? [];
    if (remaining.length > 0) return { ...item, actionQueueSupersessions: remaining };
    const { actionQueueSupersessions: _removed, ...without } = item;
    return without;
  }

  private mergeReservations(
    left: RetryQueueSupersessionReservation[] | undefined,
    right: RetryQueueSupersessionReservation[] | undefined,
  ): RetryQueueSupersessionReservation[] {
    const merged = new Map<string, RetryQueueSupersessionReservation>();
    for (const reservation of [...(left ?? []), ...(right ?? [])]) {
      merged.set(reservation.token, reservation);
    }
    return Array.from(merged.values()).sort((a, b) => a.token.localeCompare(b.token));
  }

  private isReservationCanonical(reservation: RetryQueueSupersessionReservation): boolean {
    return reservation.token.length > 0
      && reservation.ownerUserId.length > 0
      && reservation.entityId.length > 0
      && reservation.actionId.length > 0
      && reservation.actionOperationId.length > 0
      && reservation.retryItems.length > 0
      && new Set(reservation.retryItems.map(identity => identity.id)).size === reservation.retryItems.length;
  }

  private isReservationForAction(
    reservation: RetryQueueSupersessionReservation,
    action: QueuedAction,
  ): boolean {
    return this.isReservationCanonical(reservation)
      && reservation.actionId === action.id
      && reservation.actionOperationId === action.operationId
      && reservation.entityType === action.entityType
      && reservation.entityId === action.entityId;
  }

  private sameReservation(
    left: RetryQueueSupersessionReservation,
    right: RetryQueueSupersessionReservation | undefined,
  ): boolean {
    return right !== undefined
      && left.token === right.token
      && left.ownerUserId === right.ownerUserId
      && left.entityType === right.entityType
      && left.entityId === right.entityId
      && left.actionId === right.actionId
      && left.actionOperationId === right.actionOperationId
      && left.retryItems.length === right.retryItems.length
      && left.retryItems.every((identity, index) =>
        identity.id === right.retryItems[index]?.id
        && identity.operationId === right.retryItems[index]?.operationId);
  }

  private isSupersessionEntityType(value: string): value is RetryQueueSupersessionEntityType {
    return value === 'project' || value === 'task' || value === 'connection';
  }

  async commitConnectionReplay(
    input: RetryQueueConnectionReplayCommitInput,
  ): Promise<RetryQueueConnectionReplayCommitResult> {
    const result = await this.commitReplay({ ...input, entityType: 'connection', data: input.connection });
    return result.status === 'blocked' ? { status: 'deferred' } : result;
  }

  async commitTaskReplay(
    input: RetryQueueTaskReplayCommitInput,
  ): Promise<RetryQueueTaskReplayCommitResult> {
    return this.commitReplay({ ...input, entityType: 'task', data: input.task });
  }

  private async commitReplay(
    input: RetryQueueReplayCommitInput,
  ): Promise<RetryQueueTaskReplayCommitResult> {
    return localBackupUiRestoreWriterQuiescence.runAsync(
      input.sourceUserId,
      'retry-queue',
      async () => {
        if (!this.hasValidReplayCommitIdentity(input)) {
          return this.blockedReplayResult(input, 'invalid-replay-identity');
        }
        if (!input.isFenceCurrent() || input.leaseSignal.aborted) return { status: 'deferred' };
        const readContext = this.captureSupersessionContext(input.sourceUserId);
        if (!this.isReplayCommitContextCurrent(input, readContext)) return { status: 'deferred' };
        const db = await this.initDb().catch(() => null);
        if (!db || !this.isReplayCommitContextCurrent(input, readContext)) return { status: 'deferred' };
        const persistedBefore = await this.readPersistedItems(db).catch(() => null);
        if (!persistedBefore || !this.isReplayCommitContextCurrent(input, readContext)) {
          return { status: 'deferred' };
        }
        const beforeStatus = this.classifyReplayItems(persistedBefore, input);
        if (beforeStatus === 'current') return { status: 'current' };
        if (beforeStatus === 'blocked-duplicate') {
          return this.blockedReplayResult(
            input, 'duplicate-retry-candidates', this.selectReplayCandidates(persistedBefore, input),
          );
        }
        if (beforeStatus === 'blocked-mismatch') {
          return this.blockedReplayResult(
            input, 'retry-identity-mismatch', this.selectReplayCandidates(persistedBefore, input),
          );
        }
        if (!this.addInternal(
          input.entityType, 'upsert', input.data, input.projectId, input.sourceUserId,
          undefined, input.writeIntent, undefined, input.actionOperationId, undefined, 'manual',
        ) || !input.isFenceCurrent() || input.leaseSignal.aborted) {
          return { status: 'deferred' };
        }
        const writeContext = this.captureSupersessionContext(input.sourceUserId);
        if (!this.isReplayCommitContextCurrent(input, writeContext)) return { status: 'deferred' };
        if (!await this.persistNow() || !this.isReplayCommitContextCurrent(input, writeContext)) {
          return { status: 'deferred' };
        }
        const readbackDb = await this.initDb().catch(() => null);
        if (!readbackDb || !this.isReplayCommitContextCurrent(input, writeContext)) {
          return { status: 'deferred' };
        }
        const persistedAfter = await this.readPersistedItems(readbackDb).catch(() => null);
        if (!persistedAfter || !this.isReplayCommitContextCurrent(input, writeContext)) {
          return { status: 'deferred' };
        }
        const afterStatus = this.classifyReplayItems(persistedAfter, input);
        if (afterStatus === 'current') return { status: 'committed' };
        if (afterStatus === 'blocked-duplicate') {
          return this.blockedReplayResult(
            input, 'duplicate-retry-candidates', this.selectReplayCandidates(persistedAfter, input),
          );
        }
        return afterStatus === 'blocked-mismatch'
          ? this.blockedReplayResult(
            input, 'retry-identity-mismatch', this.selectReplayCandidates(persistedAfter, input),
          )
          : { status: 'deferred' };
      },
    );
  }

  private blockedReplayResult(
    input: RetryQueueReplayCommitInput,
    reason: RetryQueueTaskReplayCommitBlockReason,
    retryCandidates: RetryQueueItem[] = [],
  ): RetryQueueTaskReplayCommitResult {
    return input.entityType === 'task'
      ? {
        status: 'blocked',
        reason,
        ...(retryCandidates.length > 0 ? { retryCandidates: structuredClone(retryCandidates) } : {}),
      }
      : { status: 'deferred' };
  }

  private selectReplayCandidates(
    items: readonly PersistedRetryQueueItem[],
    input: RetryQueueReplayCommitInput,
  ): RetryQueueItem[] {
    return items
      .filter(item => item.type === input.entityType
        && item.data.id === input.data.id
        && item.sourceUserId === input.sourceUserId)
      .map(item => structuredClone(item) as RetryQueueItem)
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  private classifyReplayItems(
    items: readonly PersistedRetryQueueItem[],
    input: RetryQueueReplayCommitInput,
  ): 'absent' | 'current' | 'blocked-duplicate' | 'blocked-mismatch' | 'deferred' {
    const candidates = items.filter(item => item.type === input.entityType
      && item.data.id === input.data.id
      && item.sourceUserId === input.sourceUserId);
    if (candidates.length === 0) return 'absent';
    if (candidates.length !== 1) return 'blocked-duplicate';
    const item = candidates[0];
    return item.operation === 'upsert'
      && item.projectId === input.projectId
      && item.operationId === input.actionOperationId
      && (input.entityType === 'connection' || item.writeIntent === input.writeIntent)
      && this.buildReplayPayloadSignature(input.entityType, item.data as Connection | Task,
        input.projectId, input.sourceUserId, item.writeIntent)
        === input.payloadSignature
      ? 'current'
      : 'blocked-mismatch';
  }

  private buildReplayPayloadSignature(
    entityType: 'connection' | 'task',
    data: Connection | Task,
    projectId: string,
    sourceUserId: string,
    writeIntent?: RetryQueueItem['writeIntent'],
  ): string {
    if (entityType === 'connection') return buildConnectionReplayPayloadSignature(data, projectId, sourceUserId);
    const { displayId: _displayId, ...persistedTask } = data as Task;
    return buildActionQueuePayloadSignature({ task: persistedTask, projectId, sourceUserId, writeIntent });
  }

  private hasValidReplayCommitIdentity(input: RetryQueueReplayCommitInput): boolean {
    return input.actionId.length > 0
      && input.actionOperationId.length > 0
      && input.projectId.length > 0
      && input.sourceUserId.length > 0
      && input.data.id.length > 0
      && input.payloadSignature === this.buildReplayPayloadSignature(
        input.entityType, input.data, input.projectId, input.sourceUserId, input.writeIntent,
      );
  }

  private isReplayCommitContextCurrent(
    input: RetryQueueReplayCommitInput,
    context: RetryQueueSupersessionContext | null,
  ): boolean {
    return context?.bridge !== null
      && context?.actionQueue !== null
      && !input.leaseSignal.aborted
      && input.isFenceCurrent()
      && this.isSupersessionContextCurrent(context, input.sourceUserId, input.leaseSignal);
  }

  async removeByProjectIdDurablyForOwner(
    projectId: string,
    ownerUserId: string,
  ): Promise<boolean> {
    return this.projectCleanup.removeByProjectIdDurablyForOwner(projectId, ownerUserId);
  }

  private readPersistedItems(db: IDBDatabase): Promise<PersistedRetryQueueItem[] | null> {
    return new Promise((resolve) => {
      let capturedItems: PersistedRetryQueueItem[] | null = null;
      let settled = false;
      const finish = (items: PersistedRetryQueueItem[] | null): void => {
        if (settled) return;
        settled = true;
        resolve(items);
      };
      try {
        const transaction = db.transaction(this.DB_CONFIG.storeName, 'readonly');
        const request = transaction.objectStore(this.DB_CONFIG.storeName).getAll();
        request.onsuccess = () => {
          capturedItems = Array.isArray(request.result) ? request.result : null;
        };
        request.onerror = () => finish(null);
        transaction.oncomplete = () => finish(capturedItems);
        transaction.onerror = () => finish(null);
        transaction.onabort = () => finish(null);
      } catch {
        finish(null);
      }
    });
  }

  override async restoreFromBackupItems(
    items: unknown[],
    ownerUserId: string,
    policy?: RetryQueueValidatedRestorePolicy,
  ): Promise<number> {
    return localBackupUiRestoreWriterQuiescence.runAsync(
      ownerUserId, 'retry-queue', () => super.restoreFromBackupItems(items, ownerUserId, policy),
    );
  }
}

function withoutSupersessions(item: RetryQueueItem | PersistedRetryQueueItem): unknown {
  const { actionQueueSupersessions: _reservations, ...rest } = item as RetryQueueItem;
  if (!rest.data || typeof rest.data !== 'object' || Array.isArray(rest.data)) return rest;
  const { displayId: _displayId, ...persistedData } = rest.data as Task & { displayId?: string };
  return { ...rest, data: persistedData };
}
