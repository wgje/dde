import type { Task, Project, Connection, BlackBoxEntry } from '../../../../models';
import type { TaskWriteIntent } from '../../../../services/sync-rpc-client.service';
import { localBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';
import { isValidUUID } from '../../../../utils/validation';
import { canonicalizePersistedValue } from '../../../../services/action-queue-identity.helpers';
import {
  areStringArraysEqual as areStringArraysEqualPure,
  buildBlackBoxRetryDataFingerprint as buildBlackBoxRetryDataFingerprintPure,
  buildMutationFingerprint as buildMutationFingerprintPure,
} from './retry-queue-fingerprint';
import {
  buildRefreshedRetryQueueDraft,
  buildRefreshedRetryQueueOperationContext,
} from './retry-queue-item-refresh.helpers';
import {
  getRetryQueueItemsForSelection,
  hasProtectiveRetryQueueWriteForProject,
} from './retry-queue-item-selectors.helpers';
import { RetryQueueOwnerCleanupLayer } from './retry-queue-owner-cleanup.layer';
import type {
  RefreshedRetryQueueItemDraft,
  LegacyReviewQueueRestoreResult,
  RetryQueueAddRequest,
  RetryQueueAddTarget,
  RetryQueueData,
  RetryQueueItem,
  RetryQueueLastFailure,
  RetryQueueProjectPendingWriteState,
  TaskDeleteBaseUpdatedAtMap,
  RetryableEntityType,
  RetryableOperation,
} from './retry-queue.types';

export type RetryQueueClearFailureReason =
  | 'persistence_failed'
  | 'initial_storage_load_failed'
  | 'owner_changed'
  | 'owner_storage_load_unconfirmed';

export class RetryQueueClearPersistenceError extends Error {
  readonly code = 'RETRY_QUEUE_CLEAR_PERSISTENCE_FAILED';

  constructor(
    readonly ownerUserId: string,
    readonly removedCount: number,
    cause?: unknown,
    readonly reason: RetryQueueClearFailureReason = 'persistence_failed',
  ) {
    super(
      reason === 'persistence_failed'
        ? 'RetryQueue.clear 持久化失败，当前 owner 的队列清理未提交'
        : 'RetryQueue.clear 未能确认当前 owner 的持久化队列已清空，清理未提交',
    );
    this.name = 'RetryQueueClearPersistenceError';
    if (cause !== undefined) this.cause = cause;
  }
}

export abstract class RetryQueueItemsLayer extends RetryQueueOwnerCleanupLayer {
  // ==================== 公共 API ====================

  /**
   * 获取队列长度
   */
  get length(): number {
    return this.queue.length;
  }

  get pressureEvents(): number {
    return this.pressureEventCount;
  }

  /**
   * 获取队列副本
   */
  getItems(): RetryQueueItem[] {
    return [...this.queue];
  }

  getOwnerItemsSnapshot(
    ownerUserId: string,
  ): { status: 'unknown' } | { status: 'ready'; items: RetryQueueItem[] } {
    if (ownerUserId !== this.getCurrentOwnerUserId() || !this.isOwnerStorageLoadConfirmed(ownerUserId)) {
      return { status: 'unknown' };
    }

    const rawItems = [...this.hiddenQueueItems, ...this.queue];
    const seenItemIds = new Set<string>();
    for (const item of rawItems) {
      if (seenItemIds.has(item.id)) return { status: 'unknown' };
      seenItemIds.add(item.id);
    }

    const items = rawItems
      .filter(item => this.resolveItemOwnerUserId(item) === ownerUserId);
    return { status: 'ready', items };
  }

  /**
   * Read-only raw evidence projection for export. Unlike the executable snapshot above,
   * duplicate queue ids are preserved for inspection and owner isolation is applied
   * before any identity checks. An unconfirmed owner load remains explicitly unknown
   * while still returning only already owner-proven in-memory rows. Owner proof requires
   * an own enumerable data property; accessors, inherited/missing owners and foreign rows
   * are counted as partial exclusions without being returned or invoked.
   */
  getOwnerRawEvidenceSnapshot(
    ownerUserId: string,
  ):
    | {
        status: 'unknown';
        items?: RetryQueueItem[];
        foreignItemCount?: number;
        unknownOwnerItemCount?: number;
      }
    | {
        status: 'partial';
        items: RetryQueueItem[];
        foreignItemCount: number;
        unknownOwnerItemCount: number;
      }
    | { status: 'ready'; items: RetryQueueItem[] } {
    if (this.lifecycleClosed || ownerUserId !== this.getCurrentOwnerUserId()) {
      return { status: 'unknown' };
    }
    const items: RetryQueueItem[] = [];
    let foreignItemCount = 0;
    let unknownOwnerItemCount = 0;
    for (const item of [...this.hiddenQueueItems, ...this.queue]) {
      const ownerKind = this.classifyExplicitRawEvidenceOwner(item, ownerUserId);
      if (ownerKind === 'owner') items.push(item);
      else if (ownerKind === 'foreign') foreignItemCount += 1;
      else unknownOwnerItemCount += 1;
    }
    const hasExcludedRows = foreignItemCount > 0 || unknownOwnerItemCount > 0;
    if (!this.isOwnerStorageLoadConfirmed(ownerUserId)) {
      if (hasExcludedRows) {
        return { status: 'unknown', items, foreignItemCount, unknownOwnerItemCount };
      }
      return items.length > 0 ? { status: 'unknown', items } : { status: 'unknown' };
    }
    return hasExcludedRows
      ? { status: 'partial', items, foreignItemCount, unknownOwnerItemCount }
      : { status: 'ready', items };
  }

  /** Export-only proof: owner must be an own enumerable data property; never invoke an accessor. */
  private classifyExplicitRawEvidenceOwner(
    item: RetryQueueItem,
    ownerUserId: string,
  ): 'owner' | 'foreign' | 'unknown' {
    if (!item || typeof item !== 'object') return 'unknown';
    try {
      const descriptor = Object.getOwnPropertyDescriptor(item, 'sourceUserId');
      if (!descriptor
        || descriptor.enumerable !== true
        || !('value' in descriptor)
        || typeof descriptor.value !== 'string'
        || descriptor.value.trim().length === 0) {
        return 'unknown';
      }
      return descriptor.value === ownerUserId ? 'owner' : 'foreign';
    } catch {
      return 'unknown';
    }
  }

  getProjectPendingWriteState(
    projectId: string,
    ownerUserId: string,
  ): RetryQueueProjectPendingWriteState {
    const items = getRetryQueueItemsForSelection(this.queue, this.hiddenQueueItems);
    if (hasProtectiveRetryQueueWriteForProject(items, projectId, ownerUserId)) {
      return 'pending';
    }
    return this.isOwnerStorageLoadConfirmed(ownerUserId) ? 'clear' : 'unknown';
  }

  findItemForOwner(
    type: RetryableEntityType,
    entityId: string,
    ownerUserId: string,
  ): RetryQueueItem | undefined {
    return this.getPersistedItems().find(
      item => item.type === type
        && item.data.id === entityId
        && this.resolveItemOwnerUserId(item) === ownerUserId
    );
  }

  /**
   * 检查队列中是否存在指定实体的待重试操作
   */
  hasEntity(type: RetryableEntityType, entityId: string): boolean {
    return this.queue.some(item => item.type === type && item.data.id === entityId);
  }

  /**
   * 清空当前 owner 的可执行队列，并保留其它 owner 与 blocked raw evidence。
   *
   * 队列视图与持久化采用合并写入；清理前必须捕获当前 owner（含 hidden 视图）的
   * 移除目标，再以完整行引用标记 owner-scoped removal，避免合并旧快照时复活条目。
   * 返回的 Promise 在写后回读确认完成后 resolve；失败时回滚本次内存清理并以
   * RetryQueueClearPersistenceError reject，避免调用方把未提交清理当作成功。
   */
  clear(): Promise<void> {
    const ownerUserId = this.getCurrentOwnerUserId();
    // Keep the restore-writer gate synchronous for callers while deferring the
    // actual owner capture until the constructor load has settled.
    return localBackupUiRestoreWriterQuiescence.runSync(ownerUserId, 'retry-queue', () =>
      this.clearAfterInitialStorageLoad(ownerUserId));
  }

  /**
   * 仅清空当前 owner 的内存视图，不覆盖持久化中的其它账号条目。
   * 用于切账号时立即断开旧账号的可见重试项，再按新 owner 重新加载。
   */
  clearCurrentView(): void { return localBackupUiRestoreWriterQuiescence.runSync(this.getCurrentOwnerUserId(), 'retry-queue', () => {
    this.advanceOwnerSessionEpoch();
    this.hiddenQueueItems = this.getPersistedItems();
    this.queue = [];
    this.touchQueueState();
    this.markCurrentOwnerStorageLoadUnknown();
    this.queueViewGeneration += 1;
    this.isProcessingQueue = false;
    this.lastProcessTime = 0;
    this.refreshLegacyReviewCount();
    this.clearPressureMode();
    if (this.operationHandler) {
      this.lastDrainCompletedBySuccess = false;
      try {
        this.operationHandler.onProcessingStateChange(false, 0);
      } catch (error) {
        this.logger.warn('clearCurrentView: 同步处理状态失败', error);
      }
    }
  }); }

  async reloadFromStorageForCurrentOwner(): Promise<void> { return localBackupUiRestoreWriterQuiescence.runAsync(this.getCurrentOwnerUserId(), 'retry-queue', async () => {
    if (this.lifecycleClosed) {
      this.logger.debug('RetryQueue 已销毁，跳过重新加载持久化队列');
      return;
    }

    this.clearCurrentView();
    this.refreshLegacyReviewCount();
    try {
      await this.loadFromStorage();
    } catch (error) {
      this.safeItemsWarn('RetryQueue owner 队列重新加载失败，已保留清空后的当前视图', error);
    }
  }); }

  /**
   * 添加项到队列
   *
   * 特性：
   * - 去重：同一实体只保留最新操作
   * - 容量限制：达到上限时进入压力模式，但继续接收新写入（软上限）
   */
  add(
    type: RetryableEntityType,
    operation: RetryableOperation,
    data: Task | Project | Connection | BlackBoxEntry | { id: string },
    projectId?: string,
    sourceUserId?: string,
    taskIdsToDelete?: string[],
    writeIntent?: TaskWriteIntent,
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    lastFailure?: RetryQueueLastFailure,
  ): boolean { return localBackupUiRestoreWriterQuiescence.runSync(sourceUserId ?? this.getCurrentOwnerUserId(), 'retry-queue', () =>
    this.addInternal(type, operation, data, projectId, sourceUserId, taskIdsToDelete, writeIntent, taskDeleteBaseUpdatedAtMap, operationId, lastFailure, 'debounced')); }

  async addDurably(
    type: RetryableEntityType,
    operation: RetryableOperation,
    data: Task | Project | Connection | BlackBoxEntry | { id: string },
    projectId?: string,
    sourceUserId?: string,
    taskIdsToDelete?: string[],
    writeIntent?: TaskWriteIntent,
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    lastFailure?: RetryQueueLastFailure,
  ): Promise<boolean> {
    const session = this.captureOwnerSession();
    const scopedOwnerUserId = sourceUserId ?? session.ownerUserId;
    return localBackupUiRestoreWriterQuiescence.runAsync(
      sourceUserId ?? this.getCurrentOwnerUserId(),
      'retry-queue',
      async () => this.runQueueMutation(async () => {
        if (!this.isOwnerSessionCurrent(session)) return false;
        const before = this.captureEntityQueueItems(scopedOwnerUserId, type, data.id)
          .map(item => ({ item: { ...item }, fingerprint: buildMutationFingerprintPure(item) }));
        const accepted = this.addInternal(type, operation, data, projectId, sourceUserId, taskIdsToDelete, writeIntent, taskDeleteBaseUpdatedAtMap, operationId, lastFailure, 'manual');
        if (!accepted) {
          return false;
        }
        const after = new Map(this.captureEntityQueueItems(scopedOwnerUserId, type, data.id)
          .map(item => [item.id, buildMutationFingerprintPure(item)] as const));

        let persisted = false;
        try {
          persisted = await this.persistNow(undefined, {
            stage: 'durable-add',
            entityType: type,
          });
        } catch (error) {
          this.logger.warn('RetryQueue.addDurably: 持久化抛错，按本次实体回滚', {
            type,
            operation,
            dataId: data.id,
            sourceUserId,
            error,
          });
        }
        if (persisted) {
          return this.isOwnerSessionCurrent(session);
        }
        if (!this.isOwnerSessionCurrent(session)) return false;

        this.rollbackEntityAddition(scopedOwnerUserId, type, data.id, before, after);
        this.touchQueueState();
        // The failed durable-add already reported its final outcome. Persist and
        // recover the rolled-back snapshot without emitting a second recovery event.
        this.saveToStorage({ reportFailure: false });
        this.checkCapacityWarning({ reportStorageRecoveryFailure: false });
        this.logger.warn('RetryQueue.addDurably: 持久化确认失败，已按本次实体回滚', {
          type,
          operation,
          dataId: data.id,
          sourceUserId,
        });
        return false;
      }),
    );
  }

  /** Queue items of one entity in the given owner scope, visible and hidden. */
  private captureEntityQueueItems(
    ownerUserId: string,
    type: RetryableEntityType,
    entityId: string,
  ): RetryQueueItem[] {
    return this.getPersistedItems().filter(item =>
      item.type === type
      && item.data.id === entityId
      && this.resolveItemOwnerUserId(item) === ownerUserId);
  }

  /**
   * Rolls back only this call's write. A queue id may be reused by a refresh, so the
   * current fingerprint must equal the fingerprint this call wrote before anything is
   * removed or restored; a concurrent write to the same entity is left untouched.
   */
  private rollbackEntityAddition(
    ownerUserId: string,
    type: RetryableEntityType,
    entityId: string,
    before: ReadonlyArray<{ item: RetryQueueItem; fingerprint: string | null }>,
    after: ReadonlyMap<string, string | null>,
  ): void {
    // Apply by full identity, never by queue id alone: an imported/malformed backup
    // may repeat a queue id across owners, and a rollback must not touch that item.
    const identityKey = (item: RetryQueueItem): string =>
      JSON.stringify([item.id, this.resolveItemOwnerUserId(item), item.type, item.data.id]);
    const current = this.captureEntityQueueItems(ownerUserId, type, entityId);
    const beforeById = new Map(before.map(entry => [entry.item.id, entry]));
    const removableKeys = new Set<string>();
    const restore = new Map<string, RetryQueueItem>();
    for (const item of current) {
      const writtenFingerprint = after.get(item.id);
      const currentFingerprint = buildMutationFingerprintPure(item);
      // Unknown or changed postimage: we cannot prove this call's write, keep it.
      if (writtenFingerprint === undefined
        || writtenFingerprint === null
        || currentFingerprint === null
        || currentFingerprint !== writtenFingerprint) continue;
      const previous = beforeById.get(item.id);
      if (!previous) removableKeys.add(identityKey(item));
      else if (previous.fingerprint !== null) restore.set(identityKey(previous.item), previous.item);
      // A null preimage cannot be proven either: neither delete nor restore it.
    }
    // A rollback is not a deletion intent: drop only this call's items so a later
    // legitimate add or a concurrent durable copy is not trimmed by the merge.
    this.queue = this.queue
      .filter(item => !removableKeys.has(identityKey(item)))
      .map(item => restore.get(identityKey(item)) ?? item);
    this.hiddenQueueItems = this.hiddenQueueItems
      .filter(item => !removableKeys.has(identityKey(item)))
      .map(item => restore.get(identityKey(item)) ?? item);
  }


  /**
   * Legacy-review-only recovery: preserve the original queue id, entity id and
   * operationId while proving one durable write. This deliberately bypasses
   * entity-level coalescing; any existing identity must be inspected by the caller.
   */
  protected async enqueueLegacyReviewItemDurably(
    item: RetryQueueItem,
    ownerUserId: string,
  ): Promise<LegacyReviewQueueRestoreResult> {
    return localBackupUiRestoreWriterQuiescence.runAsync(ownerUserId, 'retry-queue', async () => {
      if (this.getCurrentOwnerUserId() !== ownerUserId) return 'owner-changed';

      const allItems = [...this.queue, ...this.hiddenQueueItems];
      const identity = this.buildLegacyReviewItemIdentity(item);
      if (!identity) return 'identity-conflict';
      const sameQueueId = allItems.find(candidate => candidate.id === item.id);
      if (sameQueueId) {
        return sameQueueId.operationId === item.operationId
          && sameQueueId.data.id === item.data.id
          && this.resolveItemOwnerUserId(sameQueueId) === ownerUserId
          && this.buildLegacyReviewItemIdentity(sameQueueId) === identity
          ? 'already-present'
          : 'identity-conflict';
      }

      const sameOperation = allItems.filter(candidate =>
        candidate.operationId === item.operationId
        && candidate.data.id === item.data.id
        && this.resolveItemOwnerUserId(candidate) === ownerUserId);
      if (sameOperation.length > 0) {
        return sameOperation.length === 1
          && this.buildLegacyReviewItemIdentity(sameOperation[0]) === identity
          ? 'already-present'
          : 'identity-conflict';
      }

      const sameEntity = allItems.find(candidate =>
        candidate.type === item.type
        && candidate.data.id === item.data.id
        && this.resolveItemOwnerUserId(candidate) === ownerUserId);
      if (sameEntity) return 'identity-conflict';

      const previousVisibleQueue = [...this.queue];
      const previousHiddenQueue = [...this.hiddenQueueItems];
      this.queue.push({
        ...item,
        sourceUserId: ownerUserId,
        retryCount: 0,
        createdAt: Date.now(),
      });
      this.touchQueueState();
      let persistence: 'confirmed' | 'failed' | 'unknown' = 'failed';
      try {
        if (await this.persistNow()) persistence = 'confirmed';
      } catch (error) {
        persistence = 'unknown';
        this.logger.warn('LegacyReview 恢复入队持久化结果未确认；回滚内存队列并保留原始证据', {
          itemId: item.id,
          operationId: item.operationId,
          dataId: item.data.id,
          ownerUserId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (persistence === 'confirmed') {
        this.checkCapacityWarning();
        return 'queued';
      }

      this.queue = previousVisibleQueue;
      this.hiddenQueueItems = previousHiddenQueue;
      this.touchQueueState();
      this.saveToStorage();
      this.checkCapacityWarning();
      this.logger.warn('LegacyReview 恢复入队持久化未确认，已回滚内存队列', {
        itemId: item.id,
        operationId: item.operationId,
        dataId: item.data.id,
        ownerUserId,
      });
      return persistence === 'unknown' ? 'persistence-unknown' : 'persistence-failed';
    });
  }

  private buildLegacyReviewItemIdentity(item: RetryQueueItem): string {
    try {
      return canonicalizePersistedValue({
        type: item.type,
        operation: item.operation,
        data: item.data,
        projectId: item.projectId,
        sourceUserId: item.sourceUserId,
        operationId: item.operationId,
        writeIntent: item.writeIntent,
        taskIdsToDelete: item.taskIdsToDelete,
        taskDeleteBaseUpdatedAtMap: item.taskDeleteBaseUpdatedAtMap,
      });
    } catch {
      return '';
    }
  }

  protected addInternal(
    type: RetryableEntityType, operation: RetryableOperation, data: RetryQueueData,
    projectId?: string, sourceUserId?: string,
    taskIdsToDelete?: string[],
    writeIntent?: TaskWriteIntent,
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string, lastFailure?: RetryQueueLastFailure,
    persistMode: 'debounced' | 'manual' = 'debounced',
  ): boolean {
    const request: RetryQueueAddRequest = {
      type,
      operation,
      data,
      projectId,
      sourceUserId,
      taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap,
      writeIntent,
      operationId,
      lastFailure,
      persistMode,
    };
    if (!this.validateEnqueueData(request)) return false;

    this.tryRecoverQueueFullPressure();
    const target = this.resolveAddTargetQueue(request.sourceUserId);
    const existingIndex = this.findExistingQueueItemIndex(target, request);

    if (existingIndex !== -1) {
      return this.refreshExistingQueueItem(
        target.targetQueue,
        existingIndex,
        request.type,
        request.operation,
        request.data,
        request.projectId,
        target.targetOwnerUserId,
        request.taskIdsToDelete,
        request.writeIntent,
        request.taskDeleteBaseUpdatedAtMap,
        request.operationId,
        request.lastFailure,
        request.persistMode,
      );
    }

    if (!this.prepareForNewQueueItem(request)) return false;
    this.appendNewQueueItem(request, target);
    return true;
  }

  protected validateEnqueueData(request: RetryQueueAddRequest): boolean {
    if (!request.data?.id) {
      this.safeItemsWarn('RetryQueue.add：拒绝缺少 ID 的入队请求', { type: request.type });
      return false;
    }
    if (!isValidUUID(request.data.id)) {
      this.safeItemsWarn('RetryQueue.add：拒绝非法 UUID 格式的 ID', { type: request.type, id: request.data.id });
      return false;
    }
    return true;
  }

  protected resolveAddTargetQueue(sourceUserId: string | undefined): RetryQueueAddTarget {
    const currentOwnerUserId = this.getCurrentOwnerUserId();
    const targetOwnerUserId = sourceUserId ?? currentOwnerUserId;
    return {
      targetOwnerUserId,
      targetQueue: targetOwnerUserId !== currentOwnerUserId ? this.hiddenQueueItems : this.queue,
    };
  }

  protected findExistingQueueItemIndex(target: RetryQueueAddTarget, request: RetryQueueAddRequest): number {
    return target.targetQueue.findIndex(
      item =>
        item.type === request.type &&
        item.data.id === request.data.id &&
        this.resolveItemOwnerUserId(item) === target.targetOwnerUserId
    );
  }

  protected prepareForNewQueueItem(request: RetryQueueAddRequest): boolean {
    const absoluteLimit = this.maxQueueSize * this.MAX_QUEUE_OVERFLOW_FACTOR;
    if (this.queue.length + this.hiddenQueueItems.length >= absoluteLimit) {
      this.reportEnqueueRejected(request.type, request.operation, request.data.id, 'absolute_limit');
      this.checkCapacityWarning();
      return false;
    }

    this.warnIfQueueIsAlreadyUnderPressure();
    this.enterPressureModeWhenSoftLimitReached();
    return true;
  }

  protected warnIfQueueIsAlreadyUnderPressure(): void {
    if (!this.queuePressure()) return;
    const reason = this.queuePressureReason() ?? 'pressure_mode';
    this.safeItemsWarn('重试队列处于压力模式，仍继续接收新写入', {
      reason,
      queueSize: this.queue.length,
      maxSize: this.maxQueueSize
    });
    if (reason === 'queue_full') {
      this.triggerEmergencyProcessQueue('pressure_reject');
    }
  }

  protected enterPressureModeWhenSoftLimitReached(): void {
    if (this.queue.length < this.maxQueueSize) return;
    this.enterPressureMode('queue_full');
    this.safeItemsWarn('重试队列达到软上限，进入压力模式但继续入队', {
      queueSize: this.queue.length,
      maxSize: this.maxQueueSize
    });
    this.triggerEmergencyProcessQueue('queue_full');
  }

  private safeItemsWarn(message: string, data?: unknown): void {
    try {
      if (data === undefined) {
        this.logger.warn(message);
        return;
      }
      this.logger.warn(message, data);
    } catch {
      // RetryQueue add flow must not depend on observability sinks.
    }
  }

  protected appendNewQueueItem(request: RetryQueueAddRequest, target: RetryQueueAddTarget): void {
    const operationId = this.resolveOperationId(request);
    const newItem: RetryQueueItem = {
      id: crypto.randomUUID(),
      type: request.type,
      operation: request.operation,
      data: request.data,
      projectId: request.projectId,
      retryCount: 0,
      createdAt: Date.now(),
      sourceUserId: target.targetOwnerUserId,
      operationId,
      taskIdsToDelete: request.taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap: request.taskDeleteBaseUpdatedAtMap,
      writeIntent: request.writeIntent,
      lastFailure: request.lastFailure,
    };
    // An unprovable payload can still be retained in memory/IndexedDB, but it must
    // never enter the executable view merely because it was enqueued directly.
    if (this.isRetryQueueItemBlocked(newItem)) this.hiddenQueueItems.push(newItem);
    else target.targetQueue.push(newItem);
    this.lastDrainCompletedBySuccess = false;
    this.touchQueueState();
    if (request.persistMode === 'debounced') {
      this.saveToStorage();
    }

    this.logger.debug('添加到重试队列', {
      type: request.type,
      operation: request.operation,
      dataId: request.data.id,
      hidden: target.targetQueue === this.hiddenQueueItems,
      targetOwnerUserId: target.targetOwnerUserId,
    });
    this.checkCapacityWarning();
    if (target.targetQueue === this.queue && this.queue.length >= Math.floor(this.maxQueueSize * 0.9)) {
      this.triggerEmergencyProcessQueue('high_watermark');
    }
  }

  protected resolveOperationId(request: RetryQueueAddRequest): string {
    return this.normalizeRetryQueueOperationId(request.operationId);
  }

  protected refreshExistingQueueItem(
    targetQueue: RetryQueueItem[], existingIndex: number, type: RetryableEntityType,
    operation: RetryableOperation, data: RetryQueueData, projectId: string | undefined,
    targetOwnerUserId: string, taskIdsToDelete: string[] | undefined,
    writeIntent: TaskWriteIntent | undefined,
    taskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined,
    operationId: string | undefined,
    lastFailure: RetryQueueLastFailure | undefined,
    persistMode: 'debounced' | 'manual',
  ): boolean {
    const existing = targetQueue[existingIndex];
    const draft = this.buildRefreshedQueueItemDraft(
      existing,
      type,
      operation,
      data,
      projectId,
      targetOwnerUserId,
      taskIdsToDelete,
      writeIntent,
      taskDeleteBaseUpdatedAtMap,
      operationId,
      lastFailure,
    );

    const isBlackBoxNoop = this.isBlackBoxRetryRefreshNoop(
      existing, operation, draft.safeData, draft.item.projectId, draft.sourceUserId, draft.taskIdsToDelete,
    );
    if (isBlackBoxNoop) {
      this.logger.debug('黑匣子重试项重复入队但 payload 未变化，跳过队列刷新', {
        entryId: data.id,
        sourceUserId: draft.sourceUserId,
      });
      return true;
    }

    if (this.isStaleRetryQueueRefresh(existing, operation, draft.safeData)) {
      this.logger.debug('忽略较旧的重试队列快照刷新，保留队列中的较新本地操作', {
        type,
        operation,
        dataId: data.id,
        sourceUserId: draft.sourceUserId,
      });
      return true;
    }

    this.applyRefreshedQueueItem(targetQueue, existingIndex, draft.item, existing, persistMode);
    return true;
  }

  private applyRefreshedQueueItem(
    targetQueue: RetryQueueItem[],
    existingIndex: number,
    item: RetryQueueItem,
    existing: RetryQueueItem,
    persistMode: 'debounced' | 'manual',
  ): void {
    targetQueue[existingIndex] = item;
    if (targetQueue === this.queue && this.isRetryQueueItemBlocked(item)) {
      // A refresh that became unprovable must leave the executable view immediately,
      // while preserving the exact row in the non-executable evidence view.
      this.queue.splice(existingIndex, 1);
      this.hiddenQueueItems.push(item);
    }
    this.lastDrainCompletedBySuccess = false;
    this.touchQueueState();
    this.logger.debug('更新队列中的现有项', {
      type: item.type,
      operation: item.operation,
      dataId: item.data.id,
      retryCount: existing.retryCount,
      hidden: targetQueue === this.hiddenQueueItems || this.isRetryQueueItemBlocked(item),
    });
    if (persistMode === 'debounced') {
      this.saveToStorage();
    }
    this.checkCapacityWarning();
  }

  protected buildRefreshedQueueItemDraft(
    existing: RetryQueueItem, type: RetryableEntityType, operation: RetryableOperation,
    data: RetryQueueData, projectId: string | undefined, targetOwnerUserId: string,
    taskIdsToDelete: string[] | undefined,
    writeIntent: TaskWriteIntent | undefined,
    taskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined,
    operationId: string | undefined, lastFailure: RetryQueueLastFailure | undefined,
  ): RefreshedRetryQueueItemDraft {
    const safeData = this.preserveBlackBoxContentWhenBlankSnapshot(type, data, existing.data);
    const { operationId: nextOperationIdInput, ...nextFields } = buildRefreshedRetryQueueOperationContext({
      existing,
      operation,
      data: safeData,
      projectId,
      targetOwnerUserId,
      taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap,
      writeIntent,
      explicitOperationId: operationId,
    });
    const nextOperationId = this.resolveOperationId({
      type,
      operation,
      data: safeData,
      projectId: nextFields.projectId,
      sourceUserId: nextFields.sourceUserId,
      taskIdsToDelete: nextFields.taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap: nextFields.taskDeleteBaseUpdatedAtMap,
      writeIntent: nextFields.writeIntent,
      operationId: nextOperationIdInput,
      lastFailure,
      persistMode: 'debounced',
    });
    return {
      ...buildRefreshedRetryQueueDraft({
        operation,
        data: safeData,
        existing,
        nextFields,
        nextOperationId,
        lastFailure,
        createdAt: Date.now(),
      }),
      safeData,
    };
  }

  private isStaleRetryQueueRefresh(
    existing: RetryQueueItem,
    operation: RetryableOperation,
    incoming: RetryQueueData,
  ): boolean {
    if (operation !== 'upsert') {
      return false;
    }

    const existingVersion = this.resolveRetryQueueDataVersion(existing.data);
    const incomingVersion = this.resolveRetryQueueDataVersion(incoming);
    return existingVersion !== null
      && incomingVersion !== null
      && incomingVersion < existingVersion;
  }

  private resolveRetryQueueDataVersion(data: RetryQueueData): number | null {
    const versions = [
      this.parseRetryQueueDataTimestamp(data, 'updatedAt'),
      this.parseRetryQueueDataTimestamp(data, 'deletedAt'),
      this.parseRetryQueueDataTimestamp(data, 'baseUpdatedAt'),
    ].filter((timestamp): timestamp is number => timestamp !== null);

    return versions.length === 0 ? null : Math.max(...versions);
  }

  private parseRetryQueueDataTimestamp(data: RetryQueueData, field: 'updatedAt' | 'deletedAt' | 'baseUpdatedAt'): number | null {
    if (!data || typeof data !== 'object' || !(field in data)) {
      return null;
    }

    const value = (data as unknown as Record<string, unknown>)[field];
    if (typeof value !== 'string' || value.trim().length === 0) {
      return null;
    }

    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? timestamp : null;
  }

  protected isBlackBoxRetryRefreshNoop(
    existing: RetryQueueItem,
    operation: RetryableOperation,
    incoming: RetryQueueData,
    projectId: string | undefined,
    sourceUserId: string,
    taskIdsToDelete: string[] | undefined,
  ): boolean {
    if (existing.type !== 'blackbox' || operation !== existing.operation) {
      return false;
    }

    if (existing.projectId !== projectId || this.resolveItemOwnerUserId(existing) !== sourceUserId) {
      return false;
    }

    if (!this.areStringArraysEqual(existing.taskIdsToDelete, taskIdsToDelete)) {
      return false;
    }

    return this.buildBlackBoxRetryDataFingerprint(existing.data as BlackBoxEntry)
      === this.buildBlackBoxRetryDataFingerprint(incoming as BlackBoxEntry);
  }

  protected areStringArraysEqual(left: string[] | undefined, right: string[] | undefined): boolean {
    return areStringArraysEqualPure(left, right);
  }

  protected buildBlackBoxRetryDataFingerprint(entry: BlackBoxEntry): string {
    return buildBlackBoxRetryDataFingerprintPure(entry);
  }

  protected preserveBlackBoxContentWhenBlankSnapshot(
    type: RetryableEntityType,
    incoming: RetryQueueData,
    existing: RetryQueueData,
  ): RetryQueueData {
    if (type !== 'blackbox') {
      return incoming;
    }

    const incomingEntry = incoming as BlackBoxEntry;
    const existingEntry = existing as BlackBoxEntry;
    const incomingBlank = typeof incomingEntry.content !== 'string' || incomingEntry.content.trim().length === 0;
    const existingHasContent = typeof existingEntry.content === 'string' && existingEntry.content.trim().length > 0;

    if (!incomingBlank || !existingHasContent) {
      return incoming;
    }

    this.logger.warn('RetryQueue: 黑匣子空正文快照未覆盖队列中已有正文', {
      entryId: incomingEntry.id,
    });

    return {
      ...incomingEntry,
      content: existingEntry.content,
    };
  }

  protected isTaskUpsertMissingUpdatedAt(item: RetryQueueItem): boolean {
    if (item.type !== 'task' || item.operation !== 'upsert') {
      return false;
    }

    const updatedAt = (item.data as Partial<Task>).updatedAt;
    return typeof updatedAt !== 'string' || updatedAt.trim().length === 0;
  }

  private async clearAfterInitialStorageLoad(ownerUserId: string): Promise<void> {
    let initialLoadError: { error: unknown } | null = null;
    try {
      await this.waitForInitialStorageLoad();
    } catch (error) {
      initialLoadError = { error };
    }

    if (initialLoadError && !this.isOwnerStorageLoadConfirmed(ownerUserId)) {
      if (this.getCurrentOwnerUserId() !== ownerUserId) {
        return this.rejectClear(ownerUserId, 'owner_changed');
      }
      return this.rejectClear(ownerUserId, 'initial_storage_load_failed', initialLoadError.error);
    }

    return this.runQueueMutation(() =>
      localBackupUiRestoreWriterQuiescence.runSync(ownerUserId, 'retry-queue', () => {
        if (this.getCurrentOwnerUserId() !== ownerUserId) {
          return this.rejectClear(ownerUserId, 'owner_changed');
        }
        if (!this.isOwnerStorageLoadConfirmed(ownerUserId)) {
          return this.rejectClear(ownerUserId, 'owner_storage_load_unconfirmed');
        }

        const isRemovableOwnerRow = (item: RetryQueueItem): boolean =>
          typeof item.sourceUserId === 'string'
          && item.sourceUserId.length > 0
          && item.sourceUserId === ownerUserId
          && !this.isRetryQueueItemBlocked(item);
        const visibleRows = this.queue.filter(isRemovableOwnerRow);
        const hiddenRows = this.hiddenQueueItems.filter(isRemovableOwnerRow);
        return this.clearCapturedOwnerRows(
          ownerUserId,
          visibleRows,
          hiddenRows,
          [...new Set([...visibleRows, ...hiddenRows])],
        );
      }),
    );
  }

  private rejectClear(
    ownerUserId: string,
    reason: Exclude<RetryQueueClearFailureReason, 'persistence_failed'>,
    cause?: unknown,
  ): never {
    const error = new RetryQueueClearPersistenceError(ownerUserId, 0, cause, reason);
    this.logger.warn('RetryQueue.clear 拒绝提交未确认的清理', {
      ownerUserId,
      reason,
      error,
    });
    throw error;
  }

  private clearCapturedOwnerRows(
    ownerUserId: string,
    visibleRows: readonly RetryQueueItem[],
    hiddenRows: readonly RetryQueueItem[],
    removedRows: readonly RetryQueueItem[],
  ): Promise<void> {
    const removedIds = new Set(removedRows.map(item => item.id));
    const previousRemovalKeys = new Set(this.locallyRemovedRetryItemIds);
    this.advanceOwnerSessionEpoch();
    this.clearPressureMode();
    if (removedRows.length === 0) {
      this.touchQueueState();
      this.logger.info('重试队列已清空');
      return Promise.resolve();
    }

    const capturedPendingTokens = this.removeRetryQueueRowsByReference(removedRows);
    const addedRemovalKeys = new Set(
      [...this.locallyRemovedRetryItemIds].filter(key => !previousRemovalKeys.has(key)),
    );
    const removedEntityTypes = new Set(removedRows.map(item => item.type));
    const entityType = removedEntityTypes.size === 1 ? removedRows[0]?.type : 'unknown';
    const clearSession = this.captureOwnerSession();
    const settleClear = (persisted: boolean, error?: unknown): Promise<void> => {
      const failure = this.finishClearPersistence(
        persisted,
        clearSession,
        ownerUserId,
        visibleRows,
        hiddenRows,
        removedRows.length,
        addedRemovalKeys,
        capturedPendingTokens,
        error,
      );
      return failure ? Promise.reject(failure) : Promise.resolve();
    };
    try {
      return this.persistNow(removedIds, {
        stage: 'durable-remove',
        entityType,
      }).then(
        persisted => settleClear(persisted),
        error => settleClear(false, error),
      );
    } catch (error) {
      return settleClear(false, error);
    }
  }

  private finishClearPersistence(
    persisted: boolean,
    clearSession: { ownerUserId: string; epoch: number },
    ownerUserId: string,
    visibleRows: readonly RetryQueueItem[],
    hiddenRows: readonly RetryQueueItem[],
    removedCount: number,
    addedRemovalKeys: ReadonlySet<string>,
    capturedPendingTokens: ReadonlyMap<string, number>,
    error?: unknown,
  ): RetryQueueClearPersistenceError | null {
    this.discardLocallyRemovedKeys(addedRemovalKeys, capturedPendingTokens);
    const ownerSessionCurrent = this.isOwnerSessionCurrent(clearSession);
    if (!persisted) {
      if (ownerSessionCurrent) {
        this.restoreClearedQueueRows(visibleRows, hiddenRows);
        this.touchQueueState();
      }
      this.logger.warn('RetryQueue.clear 持久化失败，拒绝本次清理', {
        ownerUserId,
        removedCount,
        error,
        restored: ownerSessionCurrent,
      });
      return new RetryQueueClearPersistenceError(ownerUserId, removedCount, error);
    }
    if (!ownerSessionCurrent) return null;
    this.logger.info('重试队列已清空');
    return null;
  }

  private discardLocallyRemovedKeys(
    keys: ReadonlySet<string>,
    capturedPendingTokens?: ReadonlyMap<string, number>,
  ): void {
    for (const key of keys) {
      if (capturedPendingTokens && !this.isCapturedPendingLocalRemovalCurrent(capturedPendingTokens, key)) {
        continue;
      }
      this.deleteLocallyRemovedRetryItemKey(key);
    }
    if (capturedPendingTokens) {
      this.clearCapturedPendingLocalRemovalTokens(capturedPendingTokens);
    }
  }

  private restoreClearedQueueRows(
    visibleRows: readonly RetryQueueItem[],
    hiddenRows: readonly RetryQueueItem[],
  ): void {
    const visible = new Set(this.queue);
    for (const row of visibleRows) {
      if (!visible.has(row)) {
        this.queue.push(row);
        visible.add(row);
      }
    }
    const hidden = new Set(this.hiddenQueueItems);
    for (const row of hiddenRows) {
      if (!hidden.has(row)) {
        this.hiddenQueueItems.push(row);
        hidden.add(row);
      }
    }
  }

}
