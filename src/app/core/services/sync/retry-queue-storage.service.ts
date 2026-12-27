import { SYNC_CONFIG } from '../../../../config';
import { isValidUUID } from '../../../../utils/validation';
import { isSyncOperationId } from '../../../../utils/sync-operation-id';
import {
  beginLocalBackupUiRestoreWriterContinuation,
  runLocalBackupUiRestoreWriterContinuationSync,
  trackLocalBackupUiRestoreWriterPromise,
  type LocalBackupUiRestoreWriterHandle,
} from '../../../../services/local-backup-ui-restore-writer-quiescence-tracker';
import {
  buildMutationFingerprint,
  buildStrictJsonMirrorSignature,
  buildStructuredMutationFingerprint,
  inspectRetryQueueValueDescriptors,
  minifyItem as minifyItemPure,
  RetryQueueLocalRemovalDigestError,
  RetryQueueUnprovableDescriptorError,
} from './retry-queue-fingerprint';
import { canonicalizePersistedValue } from '../../../../services/action-queue-identity.helpers';
import type {
  DbInitFinalize,
  PersistedRetryQueueItem,
  RetryQueueItem,
  RetryQueueStorageLoadToken,
} from './retry-queue.types';
import {
  observeRetryQueueOperationId,
  RetryQueueRemovalFenceLedgerError,
  type RetryQueueLoadedRemovalEntry,
  type RetryQueueLocalRemovalRawObservation,
  type RetryQueueLocalStorageSaveOptions,
  type RetryQueueOperationIdObservation,
  type RetryQueuePersistBoundaryContext,
  type RetryQueuePersistenceFailureReporter,
  type RetryQueuePersistenceFailureSignal,
} from './retry-queue-base.service';
import {
  type DurableLocalWriteReason,
} from '../../../../services/durable-local-write-failure-telemetry';
import { RetryQueueRunnerLayer } from './retry-queue-runner.service';
import {
  matchesRetryQueuePendingUnknownOutcomeFence,
  type RetryQueuePendingUnknownOutcomeFence,
} from './retry-queue-pending-unknown-outcome-fence';

type RetryQueueLocalStorageEnvelope = { version: number; items: PersistedRetryQueueItem[]; savedAt: number; idbFallbackProof?: unknown };
type RetryQueueIdbFallbackProof = { version: 1; ownerUserId: string; savedAt: number; itemCount: number; snapshotDigest: string; recordedAt: number };
type RetryQueueIdbFallbackEnvelopeSnapshot = {
  envelope: RetryQueueLocalStorageEnvelope;
  proof: RetryQueueIdbFallbackProof;
  envelopeItemsDigest: string;
};
type RetryQueueIdbFallbackRecoveryPlan = { snapshot: RetryQueueIdbFallbackEnvelopeSnapshot; mergedItems: RetryQueueItem[]; idbDigest: string };
type RetryQueueIdbSaveCapture = {
  persistedDigest?: string;
  committedItems?: RetryQueueItem[];
  verifyRemovalWrite?: boolean;
};
type RetryQueueIdbLoadResult = { clean: PersistedRetryQueueItem[]; dirtyKeys: string[] };
type RetryQueueDurableOperationIdObservation = RetryQueueOperationIdObservation;
type RetryQueueDurableOperationExpectation = string | RetryQueueDurableOperationIdObservation;
type RetryQueueDurableRowObservation = {
  queueId: string;
  ownerUserId: string;
  operationId: RetryQueueDurableOperationIdObservation;
  mutationFingerprint: string | null;
  structuredFingerprint: string | null;
};
type RetryQueuePendingLocalRemovalToken = {
  readonly key: string;
  readonly ownerUserId: string;
  readonly queueId: string;
  readonly generation: number;
};
type RetryQueueRepairedOperationLineage = {
  readonly ownerQueueKey: string;
  readonly queueId: string;
  readonly repairedOperationId: string;
  readonly logicalPayloadFingerprint: string | null;
  readonly logicalStructuredFingerprint: string | null;
};

export class RetryQueueStorageIdentityConflictError extends Error {
  constructor(
    readonly entityKey: string,
    readonly queueIds: string[],
    readonly operationIds: string[],
  ) {
    super('RetryQueue storage identity conflict');
    this.name = 'RetryQueueStorageIdentityConflictError';
  }
}

export class RetryQueueDurablePredecessorMissingError extends Error {
  constructor(
    readonly entityKey: string,
    readonly queueId: string,
    readonly ownerUserId: string,
    readonly operationId: string,
  ) {
    super(
      'RetryQueue durable predecessor missing for ' + entityKey + ': ' +
      'writer still intends to persist operation ' + operationId + ', ' +
      'but that observed identity is absent from the current IndexedDB snapshot',
    );
    this.name = 'RetryQueueDurablePredecessorMissingError';
  }
}

export class RetryQueuePendingLocalRemovalUnconfirmedError extends Error {
  constructor(
    readonly pendingRemovals: ReadonlyArray<{ ownerUserId: string; queueId: string }>,
  ) {
    super(
      'RetryQueue load refused: pending local removal is not durably confirmed for '
      + pendingRemovals.map(({ ownerUserId, queueId }) => `${ownerUserId}:${queueId}`).join(', '),
    );
    this.name = 'RetryQueuePendingLocalRemovalUnconfirmedError';
  }
}

export class RetryQueueIdbPersistedRepresentationError extends Error {
  constructor(
    readonly queueId: string,
    readonly reason: string,
  ) {
    super(`RetryQueue IndexedDB persisted representation rejected for ${queueId}: ${reason}`);
    this.name = 'RetryQueueIdbPersistedRepresentationError';
  }
}

export abstract class RetryQueueStorageLayer extends RetryQueueRunnerLayer {
  protected saveDebounceWriter: LocalBackupUiRestoreWriterHandle | null = null;
  /** Last operation actually observed in durable storage for each queue id. */
  private durableOperationByQueueId = new Map<string, RetryQueueDurableOperationIdObservation>();
  private durablePayloadByQueueId = new Map<string, string | null>();
  /** Raw storage rows observed by primary key, including blocked/unprovable/legacy rows. */
  private durableRowObservationByQueueId = new Map<string, RetryQueueDurableRowObservation>();
  /** Links sanitized/repaired in-memory clones back to the raw storage row they came from. */
  private durableRowProvenanceByItem = new WeakMap<RetryQueueItem, RetryQueueDurableRowObservation>();
  /** Last immutable raw observation per owner+queue, used when refresh replaces the in-memory row object. */
  private lastRawRowObservationByOwnerQueueKey = new Map<string, RetryQueueDurableRowObservation>();
  /** Repaired legacy operation association that survives WeakMap loss on refresh object replacement. */
  private repairedOperationLineageByOwnerQueueKey = new Map<string, RetryQueueRepairedOperationLineage>();
  private unprovableDigestSequence = 0;
  /** LS-only world: exact payload/operation preimage observed at the last mirror load/write. */
  private lsObservedPreimageOperations = new Map<string, string>();
  private lsObservedPreimagePayloads = new Map<string, string | null>();
  // ==================== IndexedDB 支持 ====================

  /**
   * 初始化 IndexedDB
   */
  protected async initDb(): Promise<IDBDatabase | null> {
    if (this.db) return this.db;
    if (this.idbUnsupported) return null;

    if (!this.dbInitPromise) {
      this.dbInitPromise = this.createDbInitPromise();
    }

    return this.dbInitPromise;
  }

  protected createDbInitPromise(): Promise<IDBDatabase | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finalize: DbInitFinalize = (db) => {
        if (settled) return;
        settled = true;
        resolve(db);
      };

      if (typeof indexedDB === 'undefined') {
        this.handleIndexedDbUnsupported(finalize);
        return;
      }

      try {
        this.attachDbOpenHandlers(indexedDB.open(this.DB_CONFIG.name, this.DB_CONFIG.version), finalize);
      } catch (err) {
        this.logger.error('IndexedDB 初始化异常', err);
        this.dbInitPromise = null;
        finalize(null);
      }
    });
  }

  protected handleIndexedDbUnsupported(finalize: DbInitFinalize): void {
    this.logger.warn('IndexedDB 不可用，将使用 localStorage');
    this.idbUnsupported = true;
    this.dbInitPromise = null;
    finalize(null);
  }

  protected attachDbOpenHandlers(request: IDBOpenDBRequest, finalize: DbInitFinalize): void {
    request.onblocked = () => {
      this.logger.warn('IndexedDB 打开被阻塞，暂时降级到 localStorage');
      this.dbInitPromise = null;
      finalize(null);
    };
    request.onerror = () => {
      this.logger.warn('IndexedDB 打开失败，降级到 localStorage', request.error);
      this.dbInitPromise = null;
      finalize(null);
    };
    request.onsuccess = () => this.handleDbOpenSuccess(request, finalize);
    request.onupgradeneeded = event => this.ensureDbObjectStore((event.target as IDBOpenDBRequest).result);
  }

  protected handleDbOpenSuccess(request: IDBOpenDBRequest, finalize: DbInitFinalize): void {
    this.db = request.result;
    this.maxQueueSize = this.MAX_SIZE_INDEXEDDB;
    this.logger.info('IndexedDB 初始化成功');
    finalize(request.result);
  }

  protected ensureDbObjectStore(db: IDBDatabase): void {
    if (db.objectStoreNames.contains(this.DB_CONFIG.storeName)) return;
    const store = db.createObjectStore(this.DB_CONFIG.storeName, { keyPath: 'id' });
    store.createIndex('createdAt', 'createdAt', { unique: false });
    store.createIndex('type', 'type', { unique: false });
    this.logger.info('IndexedDB store 创建成功');
  }

  /**
   * 从存储加载队列（优先 IndexedDB，降级 localStorage）
   */
  protected async loadFromStorage(): Promise<void> {
    // A same-owner reload replaces the queue view; in-flight mutations must not
    // restore or roll back into the newly loaded state.
    this.advanceOwnerSessionEpoch();
    // Preimage evidence is only valid for the load that observed it.
    this.lsObservedPreimageOperations.clear();
    this.lsObservedPreimagePayloads.clear();
    const loadToken = this.captureStorageLoadToken();
    this.markOwnerStorageLoadStarted(loadToken);
    try {
      this.loadPersistedRemovalFences();
      const pendingRemovalTokens = this.capturePendingLocalRemovalTokens();
      const db = await this.initDb();
      if (!this.isStorageLoadTokenCurrent(loadToken)) {
        this.logStaleStorageLoad(loadToken, 'loadFromStorage:init-db');
        return;
      }

      if (db && await this.tryLoadQueueFromIdb(db, loadToken, pendingRemovalTokens)) return;
      this.loadQueueFromLocalStorage(loadToken, pendingRemovalTokens);
    } catch (error) {
      this.markOwnerStorageLoadFailed(loadToken);
      throw error;
    }
  }

  protected async tryLoadQueueFromIdb(
    db: IDBDatabase,
    loadToken: RetryQueueStorageLoadToken,
    pendingRemovalTokens: ReadonlyMap<string, number> = new Map(),
  ): Promise<boolean> {
    const items = await this.loadFromIdb(db);
    if (items === null) {
      if (pendingRemovalTokens.size > 0) {
        throw new RetryQueuePendingLocalRemovalUnconfirmedError(
          this.collectPendingRemovalDescriptors(pendingRemovalTokens),
        );
      }
      return false;
    }

    if (!this.isStorageLoadTokenCurrent(loadToken)) {
      this.logStaleStorageLoad(loadToken, 'loadFromStorage:idb');
      return true;
    }

    if (pendingRemovalTokens.size > 0) {
      const mirror = this.readRawLocalStorageItemsForPendingConfirmation();
      if (mirror === null) {
        throw new RetryQueuePendingLocalRemovalUnconfirmedError(
          this.collectPendingRemovalDescriptors(pendingRemovalTokens),
        );
      }
      this.confirmPendingLocalRemovalsAbsentBeforeLoad([...items, ...mirror], pendingRemovalTokens);
    }
    const recoveryPlan = this.buildIdbFallbackRecoveryPlan(items);
    const loadItems = recoveryPlan?.mergedItems ?? items;
    const { safeItems, removedCount, repairedOperationIdCount, removedItems } = this.sanitizeLoadedItems(loadItems);
    if (!recoveryPlan) this.assertNoRetryQueueIdentityDivergence(safeItems, []);
    if (!this.isStorageLoadTokenCurrent(loadToken)) {
      this.logStaleStorageLoad(loadToken, 'loadFromStorage:idb-sanitized');
      return true;
    }

    const duplicateRemovedCount = this.applyLoadedItems(safeItems, { countAsLocalMutation: false });
    // Durable observations must describe the raw IndexedDB rows. Sanitized rows may
    // carry repaired operationIds or blocked evidence that was never written back.
    this.rememberDurableOperations(items, this.getPersistedItems());
    this.logger.info('从 IndexedDB 加载队列', {
      count: loadItems.length,
      visibleCount: this.queue.length,
      hiddenCount: this.hiddenQueueItems.length,
      removedCount: removedCount + duplicateRemovedCount,
      repairedOperationIdCount,
      ownerUserId: this.getCurrentOwnerUserId(),
    });
    this.finishLoadedQueueItems(removedCount + duplicateRemovedCount, repairedOperationIdCount, removedItems);
    this.markOwnerStorageLoadSucceeded(loadToken);
    if (recoveryPlan) {
      await this.settleRecoveredIdbFallback(db, recoveryPlan);
    }
    return true;
  }

  protected loadQueueFromLocalStorage(
    loadToken: RetryQueueStorageLoadToken,
    pendingRemovalTokens: ReadonlyMap<string, number> = new Map(),
  ): void {
    const rawLocalStorageItems = this.readRawLocalStorageItemsForPendingConfirmation();
    if (rawLocalStorageItems === null) {
      if (pendingRemovalTokens.size > 0) {
        throw new RetryQueuePendingLocalRemovalUnconfirmedError(
          this.collectPendingRemovalDescriptors(pendingRemovalTokens),
        );
      }
    } else {
      this.confirmPendingLocalRemovalsAbsentBeforeLoad(rawLocalStorageItems, pendingRemovalTokens);
    }
    const localStorageItems = this.loadFromLocalStorage();
    if (!this.isStorageLoadTokenCurrent(loadToken)) {
      this.logStaleStorageLoad(loadToken, 'loadFromStorage:localStorage');
      return;
    }

    const { safeItems, removedCount, repairedOperationIdCount, removedItems } = this.sanitizeLoadedItems(localStorageItems);
    this.assertNoRetryQueueIdentityDivergence(safeItems, []);
    if (!this.isStorageLoadTokenCurrent(loadToken)) {
      this.logStaleStorageLoad(loadToken, 'loadFromStorage:localStorage-sanitized');
      return;
    }

    this.durableOperationByQueueId.clear();
    this.durablePayloadByQueueId.clear();
    this.durableRowObservationByQueueId.clear();
    this.durableRowProvenanceByItem = new WeakMap();
    this.lastRawRowObservationByOwnerQueueKey.clear();
    this.repairedOperationLineageByOwnerQueueKey.clear();
    const duplicateRemovedCount = this.applyLoadedItems(safeItems, { countAsLocalMutation: false });
    if (rawLocalStorageItems !== null) {
      this.rememberRawRowProvenance(rawLocalStorageItems, this.getPersistedItems());
    }
    this.rememberLocalStorageObservedPreimage(this.getPersistedItems());
    this.finishLoadedQueueItems(removedCount + duplicateRemovedCount, repairedOperationIdCount, removedItems);
    this.markOwnerStorageLoadSucceeded(loadToken);
  }

  protected finishLoadedQueueItems(
    removedCount: number,
    repairedOperationIdCount = 0,
    removedItems: readonly RetryQueueLoadedRemovalEntry[] = [],
  ): void {
    for (const entry of removedItems) {
      const generation = this.recordPendingLocalRemovalKey(entry.ownerQueueKey);
      this.registerLoadedRetryQueueLocalRemoval(entry, generation);
    }
    if (removedCount > 0 || repairedOperationIdCount > 0) {
      // The immediate readback below is the final authority for this repair; report
      // only its final outcome instead of a preliminary compatibility write failure.
      this.saveToStorageSync({ reportFailure: false });
      // Keep the synchronous compatibility write, then have `persistNow` consume
      // the debounce handle it just created before the immediate readback path.
      // Once readback settles the removal, storage clears only its pending token:
      // the exact owner+queue+operation tombstone stays settled so later unrelated
      // persists cannot resurrect this old row, while a new operation or owner
      // keeps a distinct key.
      this.saveToStorage();
      void this.persistNow().then(success => {
        if (!success) {
          this.logger.warn('RetryQueue 加载修复后立即持久化失败，修复结果可能仅保留在内存中', {
            removedCount,
            repairedOperationIdCount,
          });
        }
      }).catch(error => {
        this.logger.warn('RetryQueue 加载修复后立即持久化异常，修复结果可能仅保留在内存中', {
          removedCount,
          repairedOperationIdCount,
          error,
        });
      });
    }
    this.checkCapacityWarning();
    this.syncPendingCountToState();
  }

  /** readonly complete 后发布 IndexedDB 结果，脏条目再由独立事务清理。 */
  protected async loadFromIdb(db: IDBDatabase): Promise<PersistedRetryQueueItem[] | null> {
    return new Promise((resolve) => {
      let settled = false;
      const settle = (items: PersistedRetryQueueItem[] | null): boolean => {
        if (settled) return false;
        settled = true;
        resolve(items);
        return true;
      };
      try {
        const transaction = db.transaction(this.DB_CONFIG.storeName, 'readonly');
        const store = transaction.objectStore(this.DB_CONFIG.storeName);
        const request = store.getAll();
        let loaded: RetryQueueIdbLoadResult | null = null;
        request.onsuccess = () => {
          loaded = this.filterLoadedIdbItems(request.result || []);
        };
        request.onerror = () => {
          if (settle(null)) this.logger.error('IndexedDB 加载失败', request.error);
        };
        transaction.onerror = () => {
          if (settle(null)) this.logger.error('IndexedDB 加载事务失败', transaction.error);
        };
        transaction.onabort = () => {
          if (settle(null)) this.logger.warn('IndexedDB 加载事务已中止', transaction.error);
        };
        transaction.oncomplete = () => {
          if (loaded === null) {
            settle(null);
            return;
          }
          if (!settle(loaded.clean)) return;
          this.logger.debug('从 IndexedDB 加载', { count: loaded.clean.length });
        };
      } catch (err) {
        if (settle(null)) this.logger.error('IndexedDB 读取异常', err);
      }
    });
  }

  private filterLoadedIdbItems(raw: PersistedRetryQueueItem[]): RetryQueueIdbLoadResult {
    // Invalid IDs and unprovable payloads are evidence, not disposable rows. The
    // sanitize/partition step marks them non-executable without deleting durable bytes.
    return { clean: raw, dirtyKeys: [] };
  }

  protected override async readPersistedUnknownOutcomeMarkerFromStorage(
    fence: RetryQueuePendingUnknownOutcomeFence,
  ): Promise<boolean> {
    if (fence.ownerUserId !== this.getCurrentOwnerUserId()) return false;
    const matches = (item: PersistedRetryQueueItem | RetryQueueItem): boolean =>
      matchesRetryQueuePendingUnknownOutcomeFence(item as RetryQueueItem, fence)
      && item.lastFailure?.remoteOutcome === 'unknown';
    const envelope = this.readLocalStorageEnvelope({ logErrors: false });
    if (envelope && Array.isArray(envelope.items) && envelope.items.some(matches)) return true;
    try {
      const db = await this.initDb();
      if (!db) return false;
      const items = await this.loadFromIdb(db);
      return items !== null && items.some(matches);
    } catch {
      return false;
    }
  }
  protected readRawLocalStorageItemsForPendingConfirmation(): PersistedRetryQueueItem[] | null {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(this.STORAGE_KEY);
    if (raw === null) return [];
    const envelope = this.parseLocalStorageEnvelope(raw, { logErrors: false });
    return envelope && this.validateStorageQueueIds(envelope.items) ? envelope.items : null;
  }

  protected canReserveAgainstLocalStorageMirror(selected: readonly PersistedRetryQueueItem[]): boolean {
    if (typeof localStorage === 'undefined') return true;
    try {
      const mirror = this.readRawLocalStorageItemsForPendingConfirmation();
      if (!mirror) return false;
      return selected.every(item => {
        const matches = mirror.filter(row => row?.id === item.id);
        if (matches.length === 0) return true;
        if (matches.length !== 1) return false;
        const [row] = matches;
        const durablePayload = this.canonicalRetryQueuePayload(item);
        return row.sourceUserId === item.sourceUserId
          && row.operationId === item.operationId
          && durablePayload !== null
          && durablePayload === this.canonicalRetryQueuePayload(row);
      });
    } catch {
      return false;
    }
  }

  private confirmPendingLocalRemovalsAbsentBeforeLoad(
    items: ReadonlyArray<PersistedRetryQueueItem | RetryQueueItem>,
    pendingRemovalTokens: ReadonlyMap<string, number>,
  ): void {
    if (pendingRemovalTokens.size === 0) return;
    const retained = new Map<string, { ownerUserId: string; queueId: string }>();
    for (const item of items) {
      if (!item || typeof item !== 'object'
        || typeof item.id !== 'string' || item.id.length === 0) {
        continue;
      }
      const ownerQueueKey = this.getLocallyRemovedRetryItemKey(item as RetryQueueItem);
      const pendingKey = pendingRemovalTokens.has(ownerQueueKey)
        ? ownerQueueKey
        : pendingRemovalTokens.has(item.id)
          ? item.id
          : null;
      if (!pendingKey
        || !this.isCapturedPendingLocalRemovalCurrent(pendingRemovalTokens, pendingKey)
        || !this.isRetryQueueItemLocallyRemoved(item as RetryQueueItem)) {
        continue;
      }
      const ownerUserId = this.resolveItemOwnerUserId(item as RetryQueueItem);
      retained.set(`${ownerUserId}\u0000${item.id}`, { ownerUserId, queueId: item.id });
    }
    if (retained.size > 0) {
      throw new RetryQueuePendingLocalRemovalUnconfirmedError([...retained.values()]);
    }
    if (!this.clearAllCapturedPendingLocalRemovals(pendingRemovalTokens)) {
      throw new RetryQueueRemovalFenceLedgerError('persistence-failed');
    }
  }

  private collectPendingRemovalDescriptors(
    pendingRemovalTokens: ReadonlyMap<string, number>,
  ): Array<{ ownerUserId: string; queueId: string }> {
    const descriptors = new Map<string, { ownerUserId: string; queueId: string }>();
    for (const key of pendingRemovalTokens.keys()) {
      const separatorIndex = key.indexOf('\u0000');
      const ownerUserId = separatorIndex === -1
        ? this.getCurrentOwnerUserId()
        : key.slice(0, separatorIndex);
      const queueId = separatorIndex === -1 ? key : key.slice(separatorIndex + 1);
      if (ownerUserId.length === 0 || queueId.length === 0) continue;
      descriptors.set(`${ownerUserId}\u0000${queueId}`, { ownerUserId, queueId });
    }
    return [...descriptors.values()];
  }

  private clearAllCapturedPendingLocalRemovals(
    pendingRemovalTokens: ReadonlyMap<string, number>,
  ): boolean {
    const byOwner = new Map<string, Set<string>>();
    for (const descriptor of this.collectPendingRemovalDescriptors(pendingRemovalTokens)) {
      const ids = byOwner.get(descriptor.ownerUserId) ?? new Set<string>();
      ids.add(descriptor.queueId);
      byOwner.set(descriptor.ownerUserId, ids);
    }
    let allCleared = true;
    for (const [ownerUserId, ids] of byOwner) {
      allCleared = this.clearConfirmedPendingLocalRemovalTokens(
        pendingRemovalTokens,
        ids,
        ownerUserId,
      ) && allCleared;
    }
    return allCleared;
  }

  /**
   * 从 localStorage 加载
   */
  protected loadFromLocalStorage(): PersistedRetryQueueItem[] {
    const envelope = this.readLocalStorageEnvelope();
    if (!envelope) return [];
    return this.extractLoadableLocalStorageItems(envelope.items);
  }

  /**
   * 保存队列到存储（防抖版）
   * 在 500ms 内的多次调用会合并为一次实际写入操作
   *
   * 【2026-02-15 修复】解决 processQueueSlice 循环中每处理一个项就触发一次
   * IndexedDB 全量序列化+写入的性能问题
   */
  protected saveToStorage(options: { reportFailure?: boolean } = {}): void {
    if (this.saveDebounceTimer !== null) return; // 已有待执行的保存，跳过
    const ownerSession = this.captureOwnerSession();
    const writer = beginLocalBackupUiRestoreWriterContinuation(this.getCurrentOwnerUserId(), 'retry-queue');
    const reportFailure = options.reportFailure !== false;
    const saveDebounceTimer = setTimeout(() => {
      if (this.saveDebounceTimer !== saveDebounceTimer) return;
      this.saveDebounceTimer = null;
      const pendingWriter = this.saveDebounceWriter;
      const pendingOwnerSession = this.saveDebounceOwnerSession;
      this.saveDebounceWriter = null;
      this.saveDebounceOwnerSession = null;
      if (!pendingWriter) return;
      const ownerCurrent = pendingOwnerSession === null
        || this.isOwnerSessionCurrent(pendingOwnerSession);
      const immediateSave = reportFailure && ownerCurrent
        ? this.saveToStorageImmediate()
        : this.saveToStorageImmediate(undefined, () => undefined);
      void immediateSave
        .catch(error => {
          this.logger.warn('RetryQueue 防抖保存失败', error);
        })
        .finally(() => pendingWriter.release())
        .catch(error => {
          this.logger.warn('RetryQueue 防抖 writer 释放失败', error);
        });
    }, this.SAVE_DEBOUNCE_MS);
    this.saveDebounceTimer = saveDebounceTimer;
    this.saveDebounceWriter = writer;
    this.saveDebounceOwnerSession = ownerSession;
  }

  async persistNow(
    pendingRemovalIds?: ReadonlySet<string>,
    boundary: RetryQueuePersistBoundaryContext = {
      stage: 'queue-persist',
      entityType: this.resolveRetryQueuePersistenceEntityType(),
    },
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean> {
    if (this.saveDebounceTimer !== null) {
      clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
      const pendingWriter = this.saveDebounceWriter;
      this.saveDebounceWriter = null;
      this.saveDebounceOwnerSession = null;
      if (pendingWriter) {
        return await this.persistWithContext(
          pendingRemovalIds,
          boundary,
          this.captureOwnerSession(),
          pendingWriter,
          reportFailure,
        );
      }
    }

    return await this.persistWithContext(
      pendingRemovalIds,
      boundary,
      this.captureOwnerSession(),
      null,
      reportFailure,
    );
  }

  private async persistWithContext(
    pendingRemovalIds: ReadonlySet<string> | undefined,
    boundary: RetryQueuePersistBoundaryContext,
    session: { ownerUserId: string; epoch: number },
    writer: LocalBackupUiRestoreWriterHandle | null,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean> {
    const failureState: { latest: RetryQueuePersistenceFailureSignal | null } = { latest: null };
    const report: RetryQueuePersistenceFailureReporter = failure => {
      failureState.latest = failure;
    };
    const captureFinalFailure = reportFailure
      ?? this.createRetryQueuePersistenceFailureReporter(boundary, { session });
    try {
      const persisted = writer
        ? await this.saveToStorageImmediateWithHandle(writer, pendingRemovalIds, report)
        : await this.saveToStorageImmediate(pendingRemovalIds, report);
      if (!persisted) {
        captureFinalFailure(
          failureState.latest ?? { stage: boundary.stage, reason: 'storage-failed' },
        );
      }
      return persisted;
    } catch (error) {
      const errorReason = this.durablePersistenceReasonFromError(error);
      const genericFailure = errorReason === 'storage-failed'
        || errorReason === 'generic-error'
        || errorReason === 'unknown';
      captureFinalFailure(
        failureState.latest && genericFailure
          ? failureState.latest
          : { stage: boundary.stage, reason: errorReason },
      );
      throw error;
    }
  }

  private idbTransactionFailureReason(
    error: unknown,
    fallback: DurableLocalWriteReason = 'storage-failed',
  ): DurableLocalWriteReason {
    const reason = this.durablePersistenceReasonFromError(error, fallback);
    // IndexedDB transaction/request aborts are storage failures, not user
    // cancellations. Keep an explicit non-abort classifier result, but never
    // suppress an engine abort solely because DOMException.name is AbortError.
    return reason === 'aborted' ? fallback : reason;
  }
  /**
   * 立即保存队列到存储（无防抖）
   * 用于组件销毁/beforeunload 等关键路径
   * 【P2-17 修复】添加 catch 处理，防止未捕获的 Promise rejection
   * 注意：调用方故意不 await，采用 fire-and-forget 模式以不阻塞主线程
   */
  protected async saveToStorageImmediate(
    pendingRemovalIds?: ReadonlySet<string>,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean> {
    const boundary: RetryQueuePersistBoundaryContext = {
      stage: 'queue-persist',
      entityType: this.resolveRetryQueuePersistenceEntityType(),
    };
    const defaultCapture = reportFailure
      ? null
      : this.createRetryQueuePersistenceFailureReporter(boundary);
    const failureState: { latest: RetryQueuePersistenceFailureSignal | null } = { latest: null };
    const collectFailure: RetryQueuePersistenceFailureReporter = failure => {
      if (reportFailure) {
        try {
          reportFailure(failure);
        } catch {
          // Telemetry must not alter persistence results or exception propagation.
        }
        return;
      }
      failureState.latest = failure;
    };
    try {
      const descriptorError = this.findQueueDescriptorProofError();
      if (descriptorError) throw descriptorError;
      const pendingOwnerUserId = this.getCurrentOwnerUserId();
      const pendingRemovalTokens = this.capturePendingLocalRemovalTokens();
      const effectivePendingRemovalIds = new Set(pendingRemovalIds ?? []);
      for (const itemId of this.capturePendingLocalRemovalIds(pendingRemovalTokens, pendingOwnerUserId)) {
        effectivePendingRemovalIds.add(itemId);
      }
      const pendingRemovalIdsForCore = effectivePendingRemovalIds.size > 0
        ? effectivePendingRemovalIds
        : undefined;
      const persisted = await trackLocalBackupUiRestoreWriterPromise(
        this.getCurrentOwnerUserId(),
        'retry-queue',
        () => this.saveToStorageImmediateCore(
          pendingRemovalIdsForCore,
          pendingRemovalTokens,
          pendingOwnerUserId,
          collectFailure,
        ),
        { continuation: true },
      );
      if (!reportFailure && !persisted) {
        defaultCapture!(
          failureState.latest ?? { stage: boundary.stage, reason: 'storage-failed' },
        );
      }
      return persisted;
    } catch (error) {
      if (!reportFailure) {
        const errorReason = this.durablePersistenceReasonFromError(error);
        const genericFailure = errorReason === 'storage-failed'
          || errorReason === 'generic-error'
          || errorReason === 'unknown';
        defaultCapture!(
          failureState.latest && genericFailure
            ? failureState.latest
            : { stage: boundary.stage, reason: errorReason },
        );
      }
      throw error;
    }
  }

  private async saveToStorageImmediateWithHandle(
    writer: LocalBackupUiRestoreWriterHandle,
    pendingRemovalIds?: ReadonlySet<string>,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean> {
    try {
      return await this.saveToStorageImmediate(pendingRemovalIds, reportFailure);
    } finally {
      writer.release();
    }
  }

  private async saveToStorageImmediateCore(
    pendingRemovalIds?: ReadonlySet<string>,
    pendingRemovalTokens: ReadonlyMap<string, number> = new Map(),
    pendingOwnerUserId: string = this.getCurrentOwnerUserId(),
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean> {
    const descriptorError = this.findQueueDescriptorProofError();
    if (descriptorError) throw descriptorError;
    const mirrorRecoverySession = this.captureOwnerSession();
    try {
      const db = await this.initDb();
      const hasPendingRemovalReadback = (pendingRemovalIds?.size ?? 0) > 0
        || pendingRemovalTokens.size > 0;
      const previousDurableOperations = new Map(this.durableOperationByQueueId);
      const previousDurablePayloads = new Map(this.durablePayloadByQueueId);

      if (db) {
        if (!this.isOwnerSessionCurrent(mirrorRecoverySession)) {
          reportFailure?.({ stage: 'queue-persist', reason: 'owner-stale' });
          return false;
        }
        const fallbackSnapshot = this.readIdbFallbackEnvelopeSnapshot();
        const saveCapture: RetryQueueIdbSaveCapture = { verifyRemovalWrite: hasPendingRemovalReadback };
        const success = await this.saveToIdb(db, saveCapture, reportFailure);
        if (!this.isOwnerSessionCurrent(mirrorRecoverySession)) {
          reportFailure?.({ stage: 'queue-persist', reason: 'owner-stale' });
          return false;
        }
        if (success) {
          // Record the transaction's committed observation before any later await.
          // Readback can fail after a concurrent commit, but that must not erase what
          // this writer has already observed as durable.
          this.rememberDurableOperations(
            saveCapture.committedItems ?? [],
            this.getPersistedItems(),
          );
          if (!await this.verifyIdbRemovalReadback(
            db,
            saveCapture,
            pendingRemovalIds,
            pendingRemovalTokens,
            pendingOwnerUserId,
            reportFailure,
          )) {
            return false;
          }
          await this.settleSavedIdbFallback(db, fallbackSnapshot, saveCapture.persistedDigest);
          const mirrorSaved = this.refreshLocalStorageMirrorAfterIdbCommit(
            previousDurableOperations,
            previousDurablePayloads,
            pendingRemovalIds,
            reportFailure,
            mirrorRecoverySession.ownerUserId === pendingOwnerUserId
              ? { tokens: pendingRemovalTokens, session: mirrorRecoverySession }
              : undefined,
            pendingOwnerUserId,
          );
          if (hasPendingRemovalReadback && (!mirrorSaved
            || !this.verifyLocalStorageRemovalReadback(
              pendingRemovalIds,
              pendingRemovalTokens,
              {
                pendingOwnerUserId,
                previousDurableOperations,
                previousDurablePayloads,
              },
              reportFailure,
            ))) {
            return false;
          }
          if (!this.clearConfirmedCapturedPendingRemovals(pendingRemovalTokens)) {
            reportFailure?.({ stage: 'storage-readback', reason: 'storage-failed' });
            return false;
          }
          if ((this.queuePressureReason() ?? '').startsWith('storage_')) {
            this.clearPressureMode();
          }
          return true;
        }
        // IDB 存在但写入失败：localStorage 只是镜像，不能裁掉尚未在 IDB 删除的条目。
        return this.saveToLocalStorage({
          unresolvedIdbFallback: true, applyLocallyRemoved: false, pendingRemovalIds,
        }, reportFailure);
      }

      // 没有 IndexedDB 时，localStorage 就是唯一存储：本地移除可以直接裁剪。
      const saved = this.saveToLocalStorage(
        { unresolvedIdbFallback: true, pendingRemovalIds },
        reportFailure,
      );
      if (saved) {
        if (hasPendingRemovalReadback && !this.verifyLocalStorageRemovalReadback(
          pendingRemovalIds,
          pendingRemovalTokens,
          {
            requireEnvelope: true,
            pendingOwnerUserId,
            previousDurableOperations,
            previousDurablePayloads,
          },
          reportFailure,
        )) {
          return false;
        }
        if (!this.clearConfirmedCapturedPendingRemovals(pendingRemovalTokens)) {
          reportFailure?.({ stage: 'storage-readback', reason: 'storage-failed' });
          return false;
        }
        this.rememberRawRowProvenance(this.getPersistedItems(), this.getPersistedItems());
      }      return saved;
    } catch (e) {
      if (e instanceof RetryQueueStorageIdentityConflictError
        || e instanceof RetryQueueDurablePredecessorMissingError
        || e instanceof RetryQueueIdbPersistedRepresentationError
        || e instanceof RetryQueueUnprovableDescriptorError
        || e instanceof RetryQueueLocalRemovalDigestError
        || e instanceof RetryQueueRemovalFenceLedgerError) {
        // A concurrent identity, missing durable predecessor, lossy IDB
        // representation, or unprovable descriptor must not be resolved by the
        // localStorage winner policy.
        throw e;
      }
      this.logger.warn('saveToStorage 失败，降级到 localStorage', e);
      reportFailure?.({
        stage: 'storage-write',
        reason: this.durablePersistenceReasonFromError(e),
      });
      try {
        return this.saveToLocalStorage({
          unresolvedIdbFallback: true, applyLocallyRemoved: false, pendingRemovalIds,
        }, reportFailure);
      } catch {
        // 完全静默：localStorage 也失败时只能丢弃
        return false;
      }
    }
  }

  protected prepareInterruptedRemovalWrite(durable: PersistedRetryQueueItem[]): boolean {
    const mirror = this.readLocalStorageEnvelope({ logErrors: false });
    if (mirror?.idbFallbackProof !== undefined) {
      if (!this.readIdbFallbackEnvelopeSnapshot()) return false;
      // The fallback writer replaces the entire mirror. Prove that it has no independent rows,
      // including rows for other owners, before using the normal IDB readback path.
      const signature = (item: PersistedRetryQueueItem) => buildStrictJsonMirrorSignature(this.minifyItem(item as RetryQueueItem));
      const prior = new Map(durable.map(item => [item.id, signature(item)]));
      if (prior.size !== durable.length || !this.validateStorageQueueIds(mirror.items as RetryQueueItem[])
        || mirror.items.length !== durable.length || mirror.items.some(item => {
          const expected = prior.get(item.id);
          return !expected || expected !== signature(item);
        })) return false;
    }
    // A blocked startup has not installed the IndexedDB preimage needed by the mirror writer.
    // Capture it from the authoritative read, not from the potentially older mirror.
    this.rememberDurableOperations(durable, []);
    // Fallback settlement already proved every row against its JSON representation.
    // The ordinary mirror guard deliberately compares structured field presence.
    if (!mirror || mirror.idbFallbackProof !== undefined) return true;
    if (this.localStorageMirrorMatchesObservedPredecessor(
      mirror, this.durableOperationByQueueId, this.durablePayloadByQueueId,
    )) return true;

    return this.findInterruptedMirrorRemovalRows(
      mirror, this.durableOperationByQueueId, this.durablePayloadByQueueId,
      this.capturePendingLocalRemovalTokens(), this.getCurrentOwnerUserId(),
    ) !== null;
  }

  private refreshLocalStorageMirrorAfterIdbCommit(
    previousDurableOperations: ReadonlyMap<string, RetryQueueDurableOperationIdObservation>,
    previousDurablePayloads: ReadonlyMap<string, string | null>,
    pendingRemovalIds?: ReadonlySet<string>,
    reportFailure?: RetryQueuePersistenceFailureReporter,
    recovery?: {
      tokens: ReadonlyMap<string, number>;
      session: { ownerUserId: string; epoch: number };
    },
    pendingOwnerUserId: string = this.getCurrentOwnerUserId(),
  ): boolean {
    if (pendingOwnerUserId !== this.getCurrentOwnerUserId()) {
      reportFailure?.({ stage: 'storage-readback', reason: 'owner-stale' });
      return false;
    }
    const hasPendingRemovalReadback = (pendingRemovalIds?.size ?? 0) > 0
      || (recovery?.tokens.size ?? 0) > 0;
    const rawPreimage = recovery?.tokens.size && typeof localStorage !== 'undefined'
      ? localStorage.getItem(this.STORAGE_KEY)
      : null;
    const envelope = this.readLocalStorageEnvelope({ logErrors: false });
    if (!envelope) return true;
    if (hasPendingRemovalReadback && !this.validateStorageQueueIds(envelope.items as RetryQueueItem[])) {
      reportFailure?.({
        stage: 'storage-readback',
        reason: 'readback-mismatch',
        failurePath: 'retry-queue.mirror-envelope-unreadable',
      });
      return false;
    }
    const lifecycleDrifted = hasPendingRemovalReadback && this.hasLifecycleDriftedPendingRemoval(
      envelope.items,
      recovery?.tokens,
      pendingOwnerUserId,
      previousDurableOperations,
      previousDurablePayloads,
    );
    if (lifecycleDrifted) {
      reportFailure?.({
        stage: 'storage-readback',
        reason: 'readback-mismatch',
        failurePath: 'retry-queue.mirror-removal-lifecycle-drift',
      });
      return false;
    }
    // A proof that is still unresolved, or was replaced by a concurrent writer,
    // is evidence and must not be overwritten by this IDB success path.
    if (envelope.idbFallbackProof !== undefined) {
      if (!hasPendingRemovalReadback) return true;
      const fallback = this.readIdbFallbackEnvelopeSnapshot(pendingOwnerUserId);
      if (!fallback) {
        reportFailure?.({
          stage: 'storage-readback',
          reason: 'corrupt-metadata',
          failurePath: 'retry-queue.mirror-fallback-proof-invalid',
        });
        return false;
      }
      const retained = this.hasRetainedPendingRemoval(
        envelope.items,
        pendingRemovalIds,
        recovery?.tokens,
        pendingOwnerUserId,
      );
      if (!retained) return true;
      const pendingTokens = this.collectPendingLocalRemovalTokens(
        recovery?.tokens,
        pendingOwnerUserId,
      );
      const onlyPendingTargets = envelope.items.every(item =>
        this.isPendingOwnerRemovalItem(item, pendingRemovalIds, pendingOwnerUserId)
        || pendingTokens.some(token => this.pendingRemovalTokenMatchesItem(token, item)));
      if (!onlyPendingTargets) {
        reportFailure?.({
          stage: 'storage-readback',
          reason: 'readback-mismatch',
          failurePath: 'retry-queue.mirror-removal-retained',
        });
        return false;
      }
      const refreshed = this.saveToLocalStorage({
        allowExpectedSupersession: true,
        allowCurrentDurableSupersession: true,
        expectedPredecessorPayloads: previousDurablePayloads,
        pendingRemovalIds,
        clearIdbFallbackProof: true,
      }, reportFailure);
      if (refreshed && this.getPersistedItems().length === 0 && typeof localStorage !== 'undefined') {
        localStorage.removeItem(this.STORAGE_KEY);
        this.rememberLocalStorageObservedPreimage([]);
      }
      return refreshed;
    }

    const predecessorMatches = this.localStorageMirrorMatchesObservedPredecessor(
      envelope, previousDurableOperations, previousDurablePayloads, pendingOwnerUserId,
    );
    if (!predecessorMatches) {
      if (!recovery || rawPreimage === null || !this.isOwnerSessionCurrent(recovery.session)
        || localStorage.getItem(this.STORAGE_KEY) !== rawPreimage
        || !this.canResumeInterruptedMirrorRemoval(
          envelope, previousDurableOperations, previousDurablePayloads, recovery.tokens,
          recovery.session.ownerUserId,
        )
        || !this.isOwnerSessionCurrent(recovery.session)
        || localStorage.getItem(this.STORAGE_KEY) !== rawPreimage) {
        if (this.hasRetainedPendingRemoval(
          envelope.items,
          pendingRemovalIds,
          recovery?.tokens,
          recovery?.session.ownerUserId ?? pendingOwnerUserId,
        )) {
          reportFailure?.({
            stage: 'storage-readback',
            reason: 'readback-mismatch',
            failurePath: 'retry-queue.mirror-predecessor-diverged',
          });
          return false;
        }
        return true;
      }
    }
    // Only a mirror whose observed operations match the predecessor we loaded
    // may be refreshed from the newly confirmed IDB state.
    return this.saveToLocalStorage({
      allowExpectedSupersession: true,
      allowCurrentDurableSupersession: true,
      expectedPredecessorPayloads: previousDurablePayloads,
      pendingRemovalIds,
    }, reportFailure);
  }

  private hasLifecycleDriftedPendingRemoval(
    items: ReadonlyArray<PersistedRetryQueueItem | RetryQueueItem>,
    pendingRemovalTokens: ReadonlyMap<string, number> | undefined,
    pendingOwnerUserId: string,
    previousDurableOperations: ReadonlyMap<string, RetryQueueDurableOperationIdObservation>,
    previousDurablePayloads: ReadonlyMap<string, string | null>,
  ): boolean {
    const pendingByOwner = new Map<string, Set<string>>();
    const addPending = (ownerUserId: string, queueId: string): void => {
      const bucket = pendingByOwner.get(ownerUserId) ?? new Set<string>();
      bucket.add(queueId);
      pendingByOwner.set(ownerUserId, bucket);
    };
    for (const token of this.collectPendingLocalRemovalTokens(pendingRemovalTokens, pendingOwnerUserId)) {
      addPending(token.ownerUserId, token.queueId);
    }
    if (pendingByOwner.size === 0) return false;
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const ownerUserId = this.resolveItemOwnerUserId(raw as RetryQueueItem);
      if (!pendingByOwner.get(ownerUserId)?.has(raw.id)) continue;
      const candidate = raw as RetryQueueItem;
      if (this.isRetryQueueItemLocallyRemoved(candidate)) continue;
      const key = this.tryGetQueueOperationKey(candidate);
      if (!key) return true;
      const priorOperation = previousDurableOperations.get(key);
      const priorPayload = previousDurablePayloads.get(key);
      if (!priorOperation || priorPayload === undefined) continue;
      const candidatePayload = this.canonicalRetryQueuePayload(candidate);
      if (priorPayload === null || candidatePayload === null) return true;
      if (this.durableOperationMatchesItem(priorOperation, candidate)
        && priorPayload === candidatePayload) return true;
    }
    return false;
  }

  private hasAllFallbackItemsInDurableState(
    snapshot: RetryQueueIdbFallbackEnvelopeSnapshot,
    durableItems: Array<PersistedRetryQueueItem | RetryQueueItem>,
  ): boolean {
    if (!this.validateStorageQueueIds(snapshot.envelope.items as RetryQueueItem[])
      || !this.validateStorageQueueIds(durableItems as RetryQueueItem[])) return false;
    const durableById = new Map(durableItems.map(item => [item.id, item]));
    for (const item of snapshot.envelope.items) {
      if (this.isRetryQueueItemLocallyRemoved(item as RetryQueueItem)) continue;
      const durable = durableById.get(item.id);
      if (!durable) return false;
      try {
        const expected = buildStrictJsonMirrorSignature(this.minifyItem(item as RetryQueueItem));
        const actual = buildStrictJsonMirrorSignature(this.minifyItem(durable as RetryQueueItem));
        if (expected !== actual) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  private canResumeInterruptedMirrorRemoval(
    envelope: RetryQueueLocalStorageEnvelope,
    previousDurableOperations: ReadonlyMap<string, RetryQueueDurableOperationIdObservation>,
    previousDurablePayloads: ReadonlyMap<string, string | null>,
    pendingRemovalTokens: ReadonlyMap<string, number>,
    ownerUserId: string,
  ): boolean {
    const retained = this.findInterruptedMirrorRemovalRows(
      envelope, previousDurableOperations, previousDurablePayloads, pendingRemovalTokens, ownerUserId,
    );
    return retained !== null && retained.every(item =>
      this.quarantineLegacyRetryItem(item, 'unconfirmed-local-removal', false));
  }

  private findInterruptedMirrorRemovalRows(
    envelope: RetryQueueLocalStorageEnvelope,
    previousDurableOperations: ReadonlyMap<string, RetryQueueDurableOperationIdObservation>,
    previousDurablePayloads: ReadonlyMap<string, string | null>,
    pendingRemovalTokens: ReadonlyMap<string, number>,
    ownerUserId: string,
  ): RetryQueueItem[] | null {
    if (!pendingRemovalTokens.size
      || !this.validateStorageQueueIds(envelope.items as RetryQueueItem[])) return null;
    const tokens = new Map(this.collectPendingLocalRemovalTokens(pendingRemovalTokens, ownerUserId)
      .filter(token => token.ownerUserId === ownerUserId)
      .map(token => [token.queueId, token]));
    const retained: RetryQueueItem[] = [];
    const items = envelope.items.filter(item => {
      const token = tokens.get(item.id);
      if (!token || !this.isCapturedPendingLocalRemovalCurrent(pendingRemovalTokens, token.key)
        || !this.pendingRemovalTokenMatchesItem(token, item)
        || previousDurableOperations.has(this.getQueueOperationKey(item as RetryQueueItem))) return true;
      retained.push(item as RetryQueueItem);
      return false;
    });
    // Allow only exact old rows covered by the still-pending removal fence.
    // Other owner rows and divergent operation or payload versions stay intact.
    if (retained.length === 0 || !this.localStorageMirrorMatchesObservedPredecessor(
      { ...envelope, items }, previousDurableOperations, previousDurablePayloads, ownerUserId,
    )) return null;
    return retained;
  }

  private localStorageMirrorMatchesObservedPredecessor(
    envelope: RetryQueueLocalStorageEnvelope,
    previousDurableOperations: ReadonlyMap<string, RetryQueueDurableOperationIdObservation>,
    previousDurablePayloads: ReadonlyMap<string, string | null>,
    ownerUserId: string = this.getCurrentOwnerUserId(),
  ): boolean {
    const expectedKeys = new Set([...previousDurableOperations.keys()].filter(key =>
      key.startsWith(`${ownerUserId}\u0000`),
    ));
    const actualItems = new Map<string, RetryQueueItem>();
    for (const item of envelope.items) {
      if (item.sourceUserId !== ownerUserId) continue;
      const key = this.getQueueOperationKey(item as RetryQueueItem);
      // Preserve the previous first-match behavior if malformed input repeats a key.
      if (!actualItems.has(key)) actualItems.set(key, item as RetryQueueItem);
    }
    const actualKeys = new Set(actualItems.keys());
    if (expectedKeys.size !== actualKeys.size) return false;
    for (const expectedKey of expectedKeys) {
      if (!actualKeys.has(expectedKey)) return false;
    }
    for (const [key, operationId] of previousDurableOperations) {
      if (!key.startsWith(`${ownerUserId}\u0000`)) continue;
      const actual = actualItems.get(key);
      if (!actual || !this.durableOperationMatchesItem(operationId, actual)) return false;
      if (!previousDurablePayloads.has(key)
        || previousDurablePayloads.get(key) !== this.canonicalRetryQueuePayload(actual)) return false;
    }
    return true;
  }

  /**
   * 同步保存（用于 beforeunload）
   */
  protected saveToStorageSync(options: { reportFailure?: boolean } = {}): void {
    const session = this.captureOwnerSession();
    const boundary: RetryQueuePersistBoundaryContext = {
      stage: 'queue-persist',
      entityType: this.resolveRetryQueuePersistenceEntityType(),
    };
    return runLocalBackupUiRestoreWriterContinuationSync(
      this.getCurrentOwnerUserId(), 'retry-queue', () => {
        // beforeunload cannot wait for IndexedDB. Mark this snapshot as an unresolved
        // fallback so the next startup can recover it instead of treating it as stale.
        const saveOptions: RetryQueueLocalStorageSaveOptions = {
          unresolvedIdbFallback: true,
          applyLocallyRemoved: false,
          preserveExpiredMirrorRows: true,
        };
        if (options.reportFailure === false) {
          this.saveToLocalStorage(saveOptions, () => undefined);
          return;
        }
        this.saveToLocalStorageWithFinalReport(saveOptions, boundary, session);
      },
    );
  }

  /**
   * 保存到 IndexedDB
   */
  protected async saveToIdb(
    db: IDBDatabase,
    capture: RetryQueueIdbSaveCapture = {},
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      let reported = false;
      const report: RetryQueuePersistenceFailureReporter = failure => {
        if (reported) return;
        reported = true;
        reportFailure?.(failure);
      };
      const descriptorError = this.findQueueDescriptorProofError();
      if (descriptorError) {
        reject(descriptorError);
        return;
      }
      const observedOperations = new Map(this.durableOperationByQueueId);
      const observedPayloads = new Map(this.durablePayloadByQueueId);
      const observedRows = new Map(this.durableRowObservationByQueueId);
      try {
        // The store is keyed by queue id: writing a view where one id carries two
        // distinct rows would silently overwrite one of them. Refuse the whole write
        // and leave the original durable bytes untouched.
        const collisions = this.getQueueIdCollisions();
        if (collisions.size > 0) {
          this.logger.error('RetryQueue 同一 queue id 对应多个 owner/operation，拒绝写入 IndexedDB 以保留原始行', {
            queueItemIds: [...collisions],
          });
          report({ stage: 'storage-write', reason: 'contention' });
          resolve(false);
          return;
        }
        const transaction = db.transaction(this.DB_CONFIG.storeName, 'readwrite');
        const store = transaction.objectStore(this.DB_CONFIG.storeName);
        let items = this.getPersistedItems();
        let mergeError: unknown = null;

        transaction.oncomplete = () => {
          this.logger.debug('保存到 IndexedDB 成功', {
            count: items.length,
            visibleCount: this.queue.length,
            hiddenCount: this.hiddenQueueItems.length,
          });
          resolve(true);
        };

        transaction.onerror = () => {
          this.logger.error('保存到 IndexedDB 失败', transaction.error);
          report({
            stage: 'storage-write',
            reason: this.idbTransactionFailureReason(transaction.error),
          });
          resolve(false);
        };

        transaction.onabort = () => {
          if (mergeError instanceof RetryQueueStorageIdentityConflictError
            || mergeError instanceof RetryQueueDurablePredecessorMissingError
            || mergeError instanceof RetryQueueIdbPersistedRepresentationError
            || mergeError instanceof RetryQueueUnprovableDescriptorError
            || mergeError instanceof RetryQueueLocalRemovalDigestError
            || mergeError instanceof RetryQueueRemovalFenceLedgerError) {
            reject(mergeError);
            return;
          }
          this.logger.error('保存到 IndexedDB 中止', transaction.error);
          report({
            stage: 'storage-write',
            reason: mergeError !== null
              ? this.durablePersistenceReasonFromError(mergeError)
              : this.idbTransactionFailureReason(transaction.error),
          });
          resolve(false);
        };

        const abortMerge = (error: unknown) => {
          mergeError = error;
          try {
            transaction.abort();
          } catch {
            if (error instanceof RetryQueueStorageIdentityConflictError
              || error instanceof RetryQueueDurablePredecessorMissingError
              || error instanceof RetryQueueIdbPersistedRepresentationError
              || error instanceof RetryQueueUnprovableDescriptorError
              || error instanceof RetryQueueLocalRemovalDigestError
              || error instanceof RetryQueueRemovalFenceLedgerError) {
              reject(error);
            } else {
              report({
                stage: 'storage-write',
                reason: this.durablePersistenceReasonFromError(error),
              });
              resolve(false);
            }
          }
        };

        const existingItemsRequest = store.getAll();

        existingItemsRequest.onsuccess = () => {
          try {
            const existingItems = Array.isArray(existingItemsRequest.result)
              ? existingItemsRequest.result as PersistedRetryQueueItem[]
              : [];
            const existingDescriptorError = this.findRowsDescriptorProofError(existingItems);
            if (existingDescriptorError) throw existingDescriptorError;
            this.assertObservedDurablePredecessorsPresent(
              existingItems,
              items,
              observedOperations,
              observedRows,
            );
            items = this.mergeStoredRetryQueueItems(existingItems, items, {
              allowExpectedSupersession: true,
              expectedPredecessorPayloads: observedPayloads,
              expectedPredecessorOperations: observedOperations,
            });
            if (!this.validateStorageQueueIds(items)) {
              this.logger.error('RetryQueue 合并后 queue id 冲突，拒绝写入 IndexedDB 以保留原始行');
              report({ stage: 'storage-write', reason: 'corrupt-metadata' });
              resolve(false);
              return;
            }
            const persisted = this.prepareIdbPersistedItems(items);
            capture.committedItems = persisted.persistedItems;
            capture.persistedDigest = persisted.persistedDigest;

            store.clear();

            for (const persistedItem of persisted.persistedItems) {
              store.put(persistedItem);
            }

            if (capture.verifyRemovalWrite) {
              // Verify the whole write while this transaction still excludes other writers.
              const readback = store.getAll();
              readback.onsuccess = () => {
                try {
                  if (this.computeRetryQueueItemDigest(readback.result) !== persisted.persistedDigest) {
                    abortMerge(new RetryQueueIdbPersistedRepresentationError(
                      'batch',
                      'transaction readback does not match the queue write',
                    ));
                  }
                } catch (error) {
                  abortMerge(error);
                }
              };
            }
          } catch (error) {
            abortMerge(error);
          }
        };

        existingItemsRequest.onerror = () => {
          this.handleIdbMergeReadError(transaction, existingItemsRequest, resolve, report);
        };
      } catch (err) {
        this.logger.error('IndexedDB 写入异常', err);
        report({
          stage: 'storage-write',
          reason: this.idbTransactionFailureReason(err),
        });
        resolve(false);
      }
    });
  }

  private findQueueDescriptorProofError(): RetryQueueUnprovableDescriptorError | null {
    return this.findRowsDescriptorProofError([...this.hiddenQueueItems, ...this.queue]);
  }

  private findRowsDescriptorProofError(rows: readonly unknown[]): RetryQueueUnprovableDescriptorError | null {
    for (const row of rows) {
      const inspection = inspectRetryQueueValueDescriptors(row);
      if (!inspection.ok) {
        return new RetryQueueUnprovableDescriptorError(
          inspection.reason,
          inspection.path,
          inspection.queueId,
        );
      }
    }
    return null;
  }

  private prepareIdbPersistedItems(items: RetryQueueItem[]): {
    persistedItems: RetryQueueItem[];
    persistedDigest: string;
  } {
    const preparedItems = items.map(item => {
      const inspection = inspectRetryQueueValueDescriptors(item);
      if (!inspection.ok) {
        throw new RetryQueueUnprovableDescriptorError(
          inspection.reason,
          inspection.path,
          inspection.queueId,
        );
      }
      const candidate = buildMutationFingerprint(item) === null
        ? item
        : this.minifyItem(item);
      if (!this.isLosslessIdbMinification(item, candidate)) {
        throw new RetryQueueIdbPersistedRepresentationError(
          inspection.queueId ?? item.id,
          'minification changed fields beyond task.data.displayId or lost structured evidence',
        );
      }
      return candidate;
    });

    const expectedDigest = this.computeRetryQueueItemDigest(preparedItems);
    if (expectedDigest.startsWith('unprovable:')) {
      throw new RetryQueueIdbPersistedRepresentationError(
        'batch',
        'prepared representation has no provable structural digest',
      );
    }

    let persistedItems: RetryQueueItem[];
    try {
      persistedItems = preparedItems.map(item => structuredClone(item));
    } catch (error) {
      throw new RetryQueueIdbPersistedRepresentationError(
        'batch',
        `structured clone failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const persistedDigest = this.computeRetryQueueItemDigest(persistedItems);
    if (expectedDigest !== persistedDigest) {
      throw new RetryQueueIdbPersistedRepresentationError(
        'batch',
        'final persisted digest drifted during structured cloning',
      );
    }
    return { persistedItems, persistedDigest };
  }

  private isLosslessIdbMinification(
    source: RetryQueueItem,
    candidate: RetryQueueItem,
  ): boolean {
    if (source === candidate) return true;
    if (!source || !candidate || source.type !== 'task' || candidate.type !== 'task') {
      return false;
    }
    if (buildMutationFingerprint(source) === null
      || !this.isPlainRecord(source.data)
      || !this.isPlainRecord(candidate.data)) return false;

    const sourceRecord = source as unknown as Record<string, unknown>;
    const candidateRecord = candidate as unknown as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(sourceRecord, 'data')
      || !Object.prototype.hasOwnProperty.call(candidateRecord, 'data')
      || !this.hasSameRetainedKeysAndValues(sourceRecord, candidateRecord, 'data')
      || !this.isDisplayIdOnlyTaskDataProjection(source.data, candidate.data)) return false;

    const sourceFingerprint = buildStructuredMutationFingerprint(source);
    const candidateFingerprint = buildStructuredMutationFingerprint(candidate);
    return sourceFingerprint !== null && sourceFingerprint === candidateFingerprint;
  }

  private hasSameRetainedKeysAndValues(
    source: Record<string, unknown>,
    candidate: Record<string, unknown>,
    omittedKey: string,
  ): boolean {
    const sourceKeys = Object.keys(source).filter(key => key !== omittedKey);
    const candidateKeys = Object.keys(candidate).filter(key => key !== omittedKey);
    return sourceKeys.length === candidateKeys.length
      && sourceKeys.every(key => Object.prototype.hasOwnProperty.call(candidate, key)
        && Object.is(source[key], candidate[key]));
  }

  private isDisplayIdOnlyTaskDataProjection(
    source: Record<string, unknown>,
    candidate: Record<string, unknown>,
  ): boolean {
    if (!Object.prototype.hasOwnProperty.call(source, 'displayId')
      || Object.prototype.hasOwnProperty.call(candidate, 'displayId')) return false;
    return this.hasSameRetainedKeysAndValues(source, candidate, 'displayId');
  }

  private isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  private handleIdbMergeReadError(
    transaction: IDBTransaction,
    request: IDBRequest<PersistedRetryQueueItem[]>,
    resolve: (value: boolean) => void,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): void {
    this.logger.error('IndexedDB 合并读取失败', request.error);
    reportFailure?.({
      stage: 'storage-readback',
      reason: this.idbTransactionFailureReason(request.error),
    });
    try {
      transaction.abort();
    } catch (abortError) {
      try {
        this.logger.error('IndexedDB 合并读取失败后中止事务失败，降级到 localStorage', abortError);
      } catch {
        // 日志不可用时仍继续降级，避免关键保存挂起。
      }
      resolve(false);
    }
  }

  /**
   * 保存到 localStorage
   */
  protected saveToLocalStorage(
    options: RetryQueueLocalStorageSaveOptions = {},
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): boolean {
    const effectiveReportFailure = reportFailure
      ?? this.createRetryQueuePersistenceFailureReporter({
        stage: 'queue-persist',
        entityType: this.resolveRetryQueuePersistenceEntityType(),
      });
    const descriptorError = this.findQueueDescriptorProofError();
    if (descriptorError) {
      effectiveReportFailure({
        stage: 'storage-write',
        reason: this.durablePersistenceReasonFromError(descriptorError),
      });
      this.logger.error('RetryQueue localStorage 写入拒绝不可证明的描述符图', descriptorError);
      return false;
    }
    if (typeof localStorage === 'undefined') {
      effectiveReportFailure({ stage: 'storage-write', reason: 'unsupported' });
      return false;
    }
    // Same id-keyed store contract as IndexedDB: a colliding view is never written.
    const collisions = this.getQueueIdCollisions();
    if (collisions.size > 0) {
      effectiveReportFailure({ stage: 'storage-write', reason: 'contention' });
      this.logger.error('RetryQueue 同一 queue id 对应多个 owner/operation，拒绝写入 localStorage 以保留原始行', {
        queueItemIds: [...collisions],
      });
      return false;
    }
    // A fallback that keeps unconfirmed removals must not first write the new
    // snapshot (which could add unrelated items). Leave the original LS evidence
    // untouched and report failure for this removal call only.
    if (options.applyLocallyRemoved === false && options.pendingRemovalIds !== undefined
      && options.pendingRemovalIds.size > 0) {
      if (!reportFailure) {
        this.logger.debug('RetryQueue 镜像写入等待待移除操作确认');
      }
      return false;
    }

    try {
      const lsOnlyWorld = this.durablePayloadByQueueId.size === 0;
      const items = this.mergeLocalStorageItemsForFallback(
        this.getPersistedItems(),
        options.allowExpectedSupersession === true || lsOnlyWorld,
        options.allowCurrentDurableSupersession === true,
        options.applyLocallyRemoved !== false,
        options.expectedPredecessorPayloads
          ?? (lsOnlyWorld ? this.lsObservedPreimagePayloads : undefined),
        options.preserveExpiredMirrorRows !== false,
        options.expectedPredecessorOperations
          ?? (lsOnlyWorld ? this.lsObservedPreimageOperations : undefined),
      );
      const unprovableItem = items.find(item => buildMutationFingerprint(item as RetryQueueItem) === null);
      if (unprovableItem || !this.validateStorageQueueIds(items)) {
        effectiveReportFailure({
          stage: 'storage-write',
          reason: unprovableItem ? 'serialization-failed' : 'corrupt-metadata',
        });
        this.enterPressureMode('storage_unprovable_payload');
        this.logger.error('RetryQueue localStorage 写入会丢弃或覆盖原始证据，已拒绝覆盖', {
          reason: unprovableItem ? 'unprovable-payload' : 'queue-id-collision',
        });
        return false;
      }
      const minifiedItems = items.map(item => this.minifyItem(item));
      const savedAt = Date.now();
      const existingProof = this.parseIdbFallbackProof(
        this.readLocalStorageEnvelope({ logErrors: false })?.idbFallbackProof,
      );
      const nextProof = options.clearIdbFallbackProof === true
        ? undefined
        : options.unresolvedIdbFallback === true || existingProof
          ? this.buildIdbFallbackProof(minifiedItems, savedAt)
          : undefined;
      const data: RetryQueueLocalStorageEnvelope = {
        version: this.VERSION,
        items: minifiedItems,
        savedAt,
        ...(nextProof ? { idbFallbackProof: nextProof } : {}),
      };

      const json = JSON.stringify(data);

      // 检查大小
      if (json.length > SYNC_CONFIG.RETRY_QUEUE_SIZE_LIMIT_BYTES) {
        effectiveReportFailure({ stage: 'storage-write', reason: 'payload-overflow' });
        this.enterPressureMode('storage_size_limit');
        this.logger.error('队列数据过大，拒绝覆盖存储以保护历史写入', {
          size: json.length,
          limit: SYNC_CONFIG.RETRY_QUEUE_SIZE_LIMIT_BYTES
        });
        this.toast.error('本地存储压力过高', '同步队列写入已冻结，请释放存储空间');
        return false;
      }

      const verifyRemovalReadback = options.pendingRemovalIds !== undefined
        && options.pendingRemovalIds.size > 0;
      const verifyEnvelopeReadback = options.verifyEnvelopeReadback === true || verifyRemovalReadback;
      if (verifyRemovalReadback && this.hasRetainedPendingOwnerRemoval(minifiedItems, options.pendingRemovalIds)) {
        effectiveReportFailure({ stage: 'storage-readback', reason: 'readback-mismatch',
          failurePath: 'retry-queue.mirror-removal-retained' });
        this.logger.error('RetryQueue localStorage 写入仍包含待移除项，已保留当前镜像');
        return false;
      }
      localStorage.setItem(this.STORAGE_KEY, json);
      if (verifyEnvelopeReadback && localStorage.getItem(this.STORAGE_KEY) !== json) {
        // A different tab may have written since setItem. It owns the observed bytes.
        effectiveReportFailure({ stage: 'storage-readback', reason: 'readback-mismatch',
          failurePath: 'retry-queue.mirror-write-byte-mismatch' });
        this.logger.error('RetryQueue localStorage 写后回读不一致，已保留当前镜像');
        return false;
      }
      this.rememberLocalStorageObservedPreimage(items);
      if ((this.queuePressureReason() ?? '').startsWith('storage_')) {
        this.clearPressureMode();
      }
      return true;
    } catch (e) {
      if (e instanceof RetryQueueStorageIdentityConflictError) {
        effectiveReportFailure({ stage: 'storage-write', reason: 'contention' });
        this.logger.warn('RetryQueue localStorage merge detected a concurrent queue identity; keeping original evidence', {
          code: 'retry-queue-storage-identity-conflict',
        });
        return false;
      }
      if ((e as Error).name === 'QuotaExceededError') {
        effectiveReportFailure({ stage: 'storage-write', reason: 'quota-exceeded' });
        this.enterPressureMode('storage_quota_exceeded');
        this.logger.error('localStorage 配额超限，拒绝淘汰历史写入', {
          queueSize: this.queue.length
        });
        this.toast.error('存储空间不足', '同步队列写入已冻结，请清理浏览器存储后重试');
      } else {
        effectiveReportFailure({
          stage: 'storage-write',
          reason: this.durablePersistenceReasonFromError(e),
        });
        this.logger.error('localStorage 保存失败', e);
      }
      return false;
    }
  }

  private mergeLocalStorageItemsForFallback(
    currentItems: RetryQueueItem[],
    allowExpectedSupersession = false,
    allowCurrentDurableSupersession = false,
    applyLocallyRemoved = true,
    expectedPredecessorPayloads?: ReadonlyMap<string, string | null>,
    preserveExpiredMirrorRows = false,
    expectedPredecessorOperations?: ReadonlyMap<string, RetryQueueDurableOperationExpectation>,
  ): RetryQueueItem[] {
    // The unload path merges raw rows so evidence that cannot be archived
    // synchronously is preserved; every other write keeps the load-path filter.
    return this.mergeStoredRetryQueueItems(
      preserveExpiredMirrorRows
        ? this.loadLocalStorageRowsForMirrorMerge()
        : this.loadFromLocalStorage(),
      currentItems,
      {
        allowExpectedSupersession,
        allowCurrentDurableSupersession,
        applyLocallyRemoved,
        expectedPredecessorPayloads,
        expectedPredecessorOperations,
      },
    );
  }

  private assertSameQueueOperationPrecondition(
    storedItems: PersistedRetryQueueItem[],
    currentItems: Array<PersistedRetryQueueItem | RetryQueueItem>,
    allowExpectedSupersession: boolean,
    allowCurrentDurableSupersession: boolean,
    expectedPredecessorOperations?: ReadonlyMap<string, RetryQueueDurableOperationExpectation>,
  ): void {
    const storedByQueueIdentity = new Map<string, PersistedRetryQueueItem>();
    for (const stored of storedItems) {
      storedByQueueIdentity.set(
        this.getQueueOperationKey(stored as RetryQueueItem),
        stored,
      );
    }
    for (const current of currentItems) {
      const currentOperationId = typeof current.operationId === 'string' ? current.operationId : '';
      const stored = storedByQueueIdentity.get(
        this.getQueueOperationKey(current as RetryQueueItem),
      );
      if (!stored) continue;
      const storedOperation = observeRetryQueueOperationId(stored);
      if (this.durableOperationMatchesCurrentString(storedOperation, currentOperationId)) continue;
      const expected = this.normalizeDurableOperationExpectation(
        (expectedPredecessorOperations ?? this.durableOperationByQueueId)
          .get(this.getQueueOperationKey(current as RetryQueueItem)),
      );
      if (allowCurrentDurableSupersession
        && expected
        && expected.presence === 'value'
        && expected.value === currentOperationId) continue;
      if (!expected || !this.durableOperationsMatch(expected, storedOperation)) {
        throw new RetryQueueStorageIdentityConflictError(
          this.getRetryQueueItemStorageKey(current as RetryQueueItem),
          [stored.id, current.id],
          [stored.operationId ?? '', currentOperationId],
        );
      }
      if (!allowExpectedSupersession && !allowCurrentDurableSupersession) {
        throw new RetryQueueStorageIdentityConflictError(
          this.getRetryQueueItemStorageKey(current as RetryQueueItem),
          [stored.id, current.id],
          [stored.operationId ?? '', currentOperationId],
        );
      }
    }
  }

  private assertSameQueueOperationPayloadEquality(
    storedItems: Array<PersistedRetryQueueItem | RetryQueueItem>,
    currentItems: Array<PersistedRetryQueueItem | RetryQueueItem>,
    expectedPredecessorPayloads?: ReadonlyMap<string, string | null>,
  ): void {
    const storedByQueueIdentity = new Map<string, PersistedRetryQueueItem | RetryQueueItem>();
    for (const stored of storedItems) {
      storedByQueueIdentity.set(this.getQueueOperationKey(stored as RetryQueueItem), stored);
    }
    for (const current of currentItems) {
      const queueKey = this.getQueueOperationKey(current as RetryQueueItem);
      const stored = storedByQueueIdentity.get(queueKey);
      if (!stored) continue;
      const storedPayload = this.canonicalRetryQueuePayload(stored);
      const currentPayload = this.canonicalRetryQueuePayload(current);
      const expectedPredecessor = expectedPredecessorPayloads?.get(queueKey);
      // An observed preimage anchors the stored row itself: when this writer saw a
      // payload for the queue identity, the on-disk row must still be that payload.
      // A payload edited under the same operation id is drift, not a refresh.
      if (expectedPredecessor !== undefined
        && (storedPayload === null || storedPayload !== expectedPredecessor)) {
        this.throwStorageIdentityConflict(stored, current);
      }
      if (stored.operationId !== current.operationId) continue;
      if (storedPayload === null || currentPayload === null) {
        this.throwStorageIdentityConflict(stored, current);
      }
      if (storedPayload === currentPayload) continue;
      // A same-operation payload rewrite is not a refresh; only an explicit
      // action-queue reservation transition that still matches the observed
      // predecessor may change it in place.
      if (expectedPredecessor !== undefined
        && storedPayload === expectedPredecessor
        && this.isControlledActionQueueSupersessionTransition(stored, current)) {
        continue;
      }
      this.throwStorageIdentityConflict(stored, current);
    }
  }

  private throwStorageIdentityConflict(
    stored: PersistedRetryQueueItem | RetryQueueItem,
    current: PersistedRetryQueueItem | RetryQueueItem,
  ): never {
    throw new RetryQueueStorageIdentityConflictError(
      this.getRetryQueueItemStorageKey(current as RetryQueueItem),
      [stored.id, current.id],
      [stored.operationId ?? '', current.operationId ?? ''],
    );
  }

  private canonicalRetryQueuePayload(
    item: PersistedRetryQueueItem | RetryQueueItem,
    includeActionQueueSupersessions = true,
  ): string | null {
    let payload: string | null = null;
    try {
      const data = item.data && typeof item.data === 'object'
        ? { ...(item.data as unknown as Record<string, unknown>) }
        : item.data;
      if (item.type === 'task' && data && typeof data === 'object') {
        delete (data as Record<string, unknown>)['displayId'];
      }
      // createdAt/retryCount/lastFailure are queue lifecycle metadata, not the
      // business payload. Keep operation/project/CAS fields in the comparison.
      // Presence is carried separately so a missing field can never collide with a
      // malformed persisted value, and an explicit null stays different from both.
      const actionQueueSupersessionsPresent = item.actionQueueSupersessions !== undefined;
      const actionQueueSupersessions = Array.isArray(item.actionQueueSupersessions)
        ? [...item.actionQueueSupersessions].sort((left, right) => left.token.localeCompare(right.token))
        : item.actionQueueSupersessions ?? null;
      payload = canonicalizePersistedValue({
        type: item.type,
        operation: item.operation,
        projectId: item.projectId ?? null,
        data,
        taskIdsToDelete: item.taskIdsToDelete ?? null,
        taskDeleteBaseUpdatedAtMap: item.taskDeleteBaseUpdatedAtMap ?? null,
        writeIntent: item.writeIntent ?? null,
        ...(includeActionQueueSupersessions
          ? { actionQueueSupersessionsPresent, actionQueueSupersessions }
          : {}),
      });
    } catch {
      // A non-canonical payload is treated as unsafe by the caller; no fallback
      // equality or winner is inferred here.
    }
    return payload;
  }

  /**
   * Authorizes only the two controlled shapes of an action-queue supersession change:
   * a reserve appends tokens, a settle removes exact tokens. A first reserve may start
   * from a missing field and the final settle removes it, but the directions stay
   * explicit and strict: every surviving token must keep an identical reservation and
   * the token count must move in the reserve/settle direction. A generic set
   * difference, a token rewrite, or turning a legacy missing field into `[]` is never
   * authorized, because that would guess away recorded evidence.
   */
  private isControlledActionQueueSupersessionTransition(
    stored: PersistedRetryQueueItem | RetryQueueItem,
    current: PersistedRetryQueueItem | RetryQueueItem,
  ): boolean {
    if (this.canonicalRetryQueuePayload(stored, false)
      !== this.canonicalRetryQueuePayload(current, false)) return false;
    const storedReservations = stored.actionQueueSupersessions;
    const currentReservations = current.actionQueueSupersessions;
    const storedTokens = this.indexSupersessionReservations(storedReservations);
    const currentTokens = this.indexSupersessionReservations(currentReservations);
    if (storedReservations === undefined) {
      // First reserve: the observed mirror carried no reservation record at all.
      return currentTokens !== null && currentTokens.size > 0;
    }
    if (storedTokens === null) return false;
    if (currentReservations === undefined) {
      // Final settle: every admitted reservation was released, so the field is gone.
      return storedTokens.size > 0;
    }
    if (currentTokens === null) return false;
    const storedTokensSurvive = [...storedTokens].every(([token, payload]) =>
      currentTokens.get(token) === payload);
    if (storedTokensSurvive && currentTokens.size > storedTokens.size) return true;
    const currentTokensSurvive = [...currentTokens].every(([token, payload]) =>
      storedTokens.get(token) === payload);
    return currentTokensSurvive && currentTokens.size < storedTokens.size;
  }

  private indexSupersessionReservations(
    reservations: RetryQueueItem['actionQueueSupersessions'],
  ): Map<string, string> | null {
    if (!Array.isArray(reservations)) return null;
    const byToken = new Map<string, string>();
    for (const reservation of reservations) {
      if (typeof reservation?.token !== 'string' || reservation.token.length === 0) return null;
      if (byToken.has(reservation.token)) return null;
      byToken.set(reservation.token, canonicalizePersistedValue(reservation));
    }
    return byToken;
  }

  private assertObservedDurablePredecessorsPresent(
    storedItems: PersistedRetryQueueItem[],
    currentItems: RetryQueueItem[],
    observedOperations: ReadonlyMap<string, RetryQueueDurableOperationIdObservation>,
    observedRows: ReadonlyMap<string, RetryQueueDurableRowObservation>,
  ): void {
    if (observedOperations.size === 0 && observedRows.size === 0) return;

    const storedQueueOperationKeys = new Set<string>();
    const storedByQueueId = new Map<string, PersistedRetryQueueItem>();
    for (const stored of storedItems) {
      if (!stored
        || typeof stored.id !== 'string' || stored.id.length === 0) {
        continue;
      }
      if (!storedByQueueId.has(stored.id)) storedByQueueId.set(stored.id, stored);
      const queueOperationKey = this.tryGetQueueOperationKey(stored);
      if (queueOperationKey) storedQueueOperationKeys.add(queueOperationKey);
    }

    const checkedKeys = new Set<string>();
    for (const current of currentItems) {
      if (!current
        || typeof current.id !== 'string' || current.id.length === 0) {
        continue;
      }
      const queueOperationKey = this.tryGetQueueOperationKey(current);
      if (queueOperationKey && typeof current.operationId === 'string'
        && current.operationId.length > 0
        && !checkedKeys.has(queueOperationKey)) {
        checkedKeys.add(queueOperationKey);
        const observedOperation = observedOperations.get(queueOperationKey);
        if (observedOperation
          && this.durableOperationMatchesCurrentString(observedOperation, current.operationId)
          && !storedQueueOperationKeys.has(queueOperationKey)) {
          throw new RetryQueueDurablePredecessorMissingError(
            this.getRetryQueueItemStorageKey(current),
            current.id,
            this.resolveItemOwnerUserId(current),
            current.operationId,
          );
        }
      }
      this.assertObservedRawRowStillPresent(current, storedByQueueId, observedRows);
    }
  }

  private assertObservedRawRowStillPresent(
    current: RetryQueueItem,
    storedByQueueId: ReadonlyMap<string, PersistedRetryQueueItem>,
    observedRows: ReadonlyMap<string, RetryQueueDurableRowObservation>,
  ): void {
    const provenance = this.durableRowProvenanceByItem.get(current);
    const ownerUserId = this.resolveItemOwnerUserId(current);
    const ownerQueueKey = `${ownerUserId}\u0000${current.id}`;
    const repairedLineage = provenance
      ? undefined
      : this.repairedOperationLineageByOwnerQueueKey.get(ownerQueueKey);
    const observedRow = provenance
      ?? this.lastRawRowObservationByOwnerQueueKey.get(ownerQueueKey)
      ?? observedRows.get(current.id);

    if (!provenance) {
      const stored = storedByQueueId.get(current.id);
      // A replaced/refreshed object can still be allowed after an external delete, but an
      // existing predecessor must still be the exact raw value this writer observed.
      if (!stored) {
        if (repairedLineage && this.isSameRepairedOperation(current, repairedLineage)) {
          throw new RetryQueueDurablePredecessorMissingError(
            this.getRetryQueueItemStorageKey(current),
            current.id,
            ownerUserId,
            typeof current.operationId === 'string' ? current.operationId : '',
          );
        }
        return;
      }
      if (!observedRow) return;
      if (!this.durableRowMatchesObservedPredecessor(observedRow, stored)) {
        throw new RetryQueueStorageIdentityConflictError(
          this.getRetryQueueItemStorageKey(current),
          [observedRow.queueId, stored.id],
          [this.describeDurableOperationId(observedRow.operationId), stored.operationId ?? ''],
        );
      }
      return;
    }
    if (!observedRow) return;

    const isUnprovable = buildMutationFingerprint(current) === null
      || this.isRetryQueueItemBlocked(current);
    const provenanceNeedsRawCheck = (
      isUnprovable
      || !this.durableOperationMatchesCurrentString(
        provenance.operationId,
        typeof current.operationId === 'string' ? current.operationId : '',
      )
    );
    if (!provenanceNeedsRawCheck && !isUnprovable) return;

    const stored = storedByQueueId.get(current.id);
    if (!stored) {
      throw new RetryQueueDurablePredecessorMissingError(
        this.getRetryQueueItemStorageKey(current),
        current.id,
        this.resolveItemOwnerUserId(current),
        typeof current.operationId === 'string' ? current.operationId : '',
      );
    }
    if (!this.durableRowMatchesObservation(observedRow, stored)) {
      throw new RetryQueueStorageIdentityConflictError(
        this.getRetryQueueItemStorageKey(current),
        [observedRow.queueId, stored.id],
        [this.describeDurableOperationId(observedRow.operationId), stored.operationId ?? ''],
      );
    }
  }

  private durableRowMatchesObservedPredecessor(
    observed: RetryQueueDurableRowObservation,
    candidate: PersistedRetryQueueItem | RetryQueueItem,
  ): boolean {
    if (!candidate || typeof candidate !== 'object'
      || candidate.id !== observed.queueId
      || !this.durableOperationMatchesItem(observed.operationId, candidate)) {
      return false;
    }
    if (observed.mutationFingerprint === null) {
      return this.durableRowMatchesObservation(observed, candidate);
    }
    let candidateMutationFingerprint: string | null = null;
    try {
      candidateMutationFingerprint = buildMutationFingerprint(
        this.minifyItem(candidate as RetryQueueItem),
      );
    } catch {
      candidateMutationFingerprint = null;
    }
    return candidateMutationFingerprint !== null
      && candidateMutationFingerprint === observed.mutationFingerprint;
  }

  private isSameRepairedOperation(
    current: RetryQueueItem,
    lineage: RetryQueueRepairedOperationLineage,
  ): boolean {
    if (current.id !== lineage.queueId
      || typeof current.operationId !== 'string'
      || current.operationId.length === 0
      || current.operationId !== lineage.repairedOperationId) {
      return false;
    }
    const currentLogicalFingerprint = this.canonicalRetryQueuePayload(current);
    if (lineage.logicalPayloadFingerprint !== null || currentLogicalFingerprint !== null) {
      return lineage.logicalPayloadFingerprint !== null
        && currentLogicalFingerprint !== null
        && lineage.logicalPayloadFingerprint === currentLogicalFingerprint;
    }
    const currentStructuredFingerprint = this.buildLogicalRetryQueuePayloadFingerprint(current);
    return lineage.logicalStructuredFingerprint !== null
      && currentStructuredFingerprint !== null
      && lineage.logicalStructuredFingerprint === currentStructuredFingerprint;
  }

  private buildLogicalRetryQueuePayloadFingerprint(item: RetryQueueItem): string | null {
    let fingerprint: string | null = null;
    try {
      fingerprint = buildStructuredMutationFingerprint({
        ...item,
        operationId: '\u0000retry-queue-logical-operation\u0000',
        createdAt: 0,
        retryCount: 0,
        lastFailure: undefined,
      } as RetryQueueItem);
    } catch {
      fingerprint = null;
    }
    return fingerprint;
  }

  private getQueueOperationKey(item: RetryQueueItem): string {
    return [
      this.resolveItemOwnerUserId(item),
      item.id,
      item.type,
      item.data.id,
    ].join('\u0000');
  }

  private tryGetQueueOperationKey(
    item: PersistedRetryQueueItem | RetryQueueItem,
  ): string | null {
    if (!item || typeof item !== 'object'
      || typeof item.id !== 'string' || item.id.length === 0
      || typeof item.type !== 'string' || item.type.length === 0
      || !item.data || typeof item.data !== 'object'
      || typeof item.data.id !== 'string' || item.data.id.length === 0) {
      return null;
    }
    return this.getQueueOperationKey(item as RetryQueueItem);
  }

  private rememberDurableOperations(
    items: Array<PersistedRetryQueueItem | RetryQueueItem>,
    loadedItems?: RetryQueueItem[],
  ): void {
    const operations = new Map<string, RetryQueueDurableOperationIdObservation>();
    const payloads = new Map<string, string | null>();
    const rows = new Map<string, RetryQueueDurableRowObservation>();
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const observation = this.buildDurableRowObservation(item);
      if (!observation) continue;
      const operationId = observation.operationId;
      rows.set(observation.queueId, observation);
      const queueOperationKey = this.tryGetQueueOperationKey(item);
      if (!queueOperationKey) continue;
      operations.set(queueOperationKey, operationId);
      if (typeof item.operationId === 'string' && item.operationId.length > 0) {
        payloads.set(queueOperationKey, this.canonicalRetryQueuePayload(item));
      }
    }
    this.durableOperationByQueueId = operations;
    this.durablePayloadByQueueId = payloads;
    this.durableRowObservationByQueueId = rows;
    this.rememberRawRowProvenance(items, loadedItems);
  }

  private buildDurableRowObservation(
    item: PersistedRetryQueueItem | RetryQueueItem,
  ): RetryQueueDurableRowObservation | null {
    if (!item || typeof item !== 'object'
      || typeof item.id !== 'string' || item.id.length === 0) {
      return null;
    }
    let mutationFingerprint: string | null = null;
    try {
      mutationFingerprint = buildMutationFingerprint(this.minifyItem(item as RetryQueueItem));
    } catch {
      mutationFingerprint = null;
    }
    let structuredFingerprint: string | null = null;
    try {
      structuredFingerprint = buildStructuredMutationFingerprint(item as RetryQueueItem);
    } catch {
      structuredFingerprint = null;
    }
    return {
      queueId: item.id,
      ownerUserId: this.resolveItemOwnerUserId(item as RetryQueueItem),
      operationId: observeRetryQueueOperationId(item),
      mutationFingerprint,
      structuredFingerprint,
    };
  }

  private rememberRawRowProvenance(
    rawItems: ReadonlyArray<PersistedRetryQueueItem | RetryQueueItem>,
    loadedItems?: RetryQueueItem[],
  ): void {
    const observationsByQueueId = new Map<string, RetryQueueDurableRowObservation[]>();
    const observationsByOwnerQueueKey = new Map<string, RetryQueueDurableRowObservation[]>();
    for (const rawItem of rawItems) {
      const observation = this.buildDurableRowObservation(rawItem);
      if (!observation) continue;
      const observations = observationsByQueueId.get(observation.queueId) ?? [];
      observations.push(observation);
      observationsByQueueId.set(observation.queueId, observations);
      const ownerQueueKey = `${observation.ownerUserId}\u0000${observation.queueId}`;
      const ownerQueueObservations = observationsByOwnerQueueKey.get(ownerQueueKey) ?? [];
      ownerQueueObservations.push(observation);
      observationsByOwnerQueueKey.set(ownerQueueKey, ownerQueueObservations);
    }
    const lastByOwnerQueueKey = new Map<string, RetryQueueDurableRowObservation>();
    for (const [ownerQueueKey, observations] of observationsByOwnerQueueKey) {
      // Ambiguous duplicate raw rows must not become a fallback predecessor.
      if (observations.length === 1) lastByOwnerQueueKey.set(ownerQueueKey, observations[0]);
    }
    this.lastRawRowObservationByOwnerQueueKey = lastByOwnerQueueKey;
    if (!loadedItems) {
      this.repairedOperationLineageByOwnerQueueKey.clear();
      return;
    }
    const provenance = new WeakMap<RetryQueueItem, RetryQueueDurableRowObservation>();
    const repairedLineage = new Map<string, RetryQueueRepairedOperationLineage>();
    for (const item of loadedItems) {
      if (!item || typeof item.id !== 'string' || item.id.length === 0) continue;
      const candidates = observationsByQueueId.get(item.id);
      if (!candidates) continue;
      const ownerUserId = this.resolveItemOwnerUserId(item);
      const ownerCandidates = candidates.filter(candidate => candidate.ownerUserId === ownerUserId);
      if (ownerCandidates.length !== 1) continue;
      const rawObservation = ownerCandidates[0];
      provenance.set(item, rawObservation);

      const loadedOperationId = typeof item.operationId === 'string' && item.operationId.length > 0
        ? item.operationId
        : null;
      const rawOperationId = rawObservation.operationId;
      const rawOperationIdIsAlreadySync = rawOperationId.presence === 'value'
        && rawOperationId.value !== null
        && isSyncOperationId(rawOperationId.value);
      if (loadedOperationId === null
        || rawOperationIdIsAlreadySync
        || rawOperationId.value === loadedOperationId) {
        continue;
      }

      const ownerQueueKey = `${ownerUserId}\u0000${item.id}`;
      const loadedOwnerQueueMatches = loadedItems.filter(other =>
        other && other.id === item.id && this.resolveItemOwnerUserId(other) === ownerUserId);
      if (loadedOwnerQueueMatches.length !== 1) continue;
      repairedLineage.set(ownerQueueKey, {
        ownerQueueKey,
        queueId: item.id,
        repairedOperationId: loadedOperationId,
        logicalPayloadFingerprint: this.canonicalRetryQueuePayload(item),
        logicalStructuredFingerprint: this.buildLogicalRetryQueuePayloadFingerprint(item),
      });
    }
    this.durableRowProvenanceByItem = provenance;
    this.repairedOperationLineageByOwnerQueueKey = repairedLineage;
  }

  protected override getRetryQueueLocalRemovalRawObservations(
    item: RetryQueueItem,
  ): readonly RetryQueueLocalRemovalRawObservation[] {
    const ownerUserId = this.resolveItemOwnerUserId(item);
    const observation = this.durableRowProvenanceByItem.get(item)
      ?? this.lastRawRowObservationByOwnerQueueKey.get(`${ownerUserId}\u0000${item.id}`);
    if (!observation
      || observation.queueId !== item.id
      || observation.ownerUserId !== ownerUserId) {
      return [];
    }
    return [{
      operationId: observation.operationId,
      fingerprint: observation.mutationFingerprint,
      structuredFingerprint: observation.structuredFingerprint,
    }];
  }

  private normalizeDurableOperationExpectation(
    expected: RetryQueueDurableOperationExpectation | undefined,
  ): RetryQueueDurableOperationIdObservation | undefined {
    if (expected === undefined) return undefined;
    return typeof expected === 'string' ? { presence: 'value', value: expected } : expected;
  }

  private durableOperationsMatch(
    left: RetryQueueDurableOperationIdObservation,
    right: RetryQueueDurableOperationIdObservation,
  ): boolean {
    if (left.presence !== right.presence) return false;
    if (left.presence === 'value' || left.presence === 'empty') {
      return left.value === right.value;
    }
    return true;
  }

  private durableOperationMatchesItem(
    observed: RetryQueueDurableOperationIdObservation,
    item: PersistedRetryQueueItem | RetryQueueItem,
  ): boolean {
    return this.durableOperationsMatch(observed, observeRetryQueueOperationId(item));
  }

  private durableOperationMatchesCurrentString(
    observed: RetryQueueDurableOperationIdObservation,
    currentOperationId: string,
  ): boolean {
    return currentOperationId.length > 0
      && observed.presence === 'value'
      && observed.value === currentOperationId;
  }

  private durableRowMatchesObservation(
    observed: RetryQueueDurableRowObservation,
    candidate: PersistedRetryQueueItem | RetryQueueItem,
  ): boolean {
    if (!candidate || typeof candidate !== 'object'
      || candidate.id !== observed.queueId
      || observed.structuredFingerprint === null) {
      return false;
    }
    const candidateFingerprint = buildStructuredMutationFingerprint(candidate as RetryQueueItem);
    if (candidateFingerprint === null || candidateFingerprint !== observed.structuredFingerprint) {
      return false;
    }
    return this.durableOperationMatchesItem(observed.operationId, candidate);
  }

  private describeDurableOperationId(
    observed: RetryQueueDurableOperationIdObservation,
  ): string {
    return observed.presence === 'value' && observed.value !== null ? observed.value : '';
  }

  private rememberLocalStorageObservedPreimage(items: RetryQueueItem[]): void {
    const operations = new Map<string, string>();
    const payloads = new Map<string, string | null>();
    for (const item of items) {
      const key = this.getQueueOperationKey(item);
      operations.set(key, typeof item.operationId === 'string' ? item.operationId : '');
      payloads.set(key, this.canonicalRetryQueuePayload(item));
    }
    this.lsObservedPreimageOperations = operations;
    this.lsObservedPreimagePayloads = payloads;
  }

  private assertNoRetryQueueIdentityDivergence(
    storedItems: PersistedRetryQueueItem[],
    currentItems: Array<PersistedRetryQueueItem | RetryQueueItem>,
    allowSameQueueIdSupersession = false,
    applyLocallyRemoved = true,
  ): void {
    const byEntity = new Map<string, { ids: Set<string>; operationIds: Set<string> }>();
    const append = (items: Array<PersistedRetryQueueItem | RetryQueueItem>): void => {
      for (const item of items) {
        if (!this.isMergeableStoredRetryQueueItem(item)
          || (applyLocallyRemoved && this.isRetryQueueItemLocallyRemoved(item as RetryQueueItem))) continue;
        const key = this.getRetryQueueItemStorageKey(item as RetryQueueItem);
        const group = byEntity.get(key) ?? { ids: new Set<string>(), operationIds: new Set<string>() };
        group.ids.add(item.id);
        if (typeof item.operationId === 'string' && item.operationId.length > 0) {
          group.operationIds.add(item.operationId);
        }
        byEntity.set(key, group);
      }
    };
    append(storedItems);
    append(currentItems);

    for (const [entityKey, group] of byEntity) {
      if (group.ids.size <= 1) {
        if (!allowSameQueueIdSupersession && group.operationIds.size > 1) {
          throw new RetryQueueStorageIdentityConflictError(entityKey, [...group.ids], [...group.operationIds]);
        }
        continue;
      }
      throw new RetryQueueStorageIdentityConflictError(entityKey, [...group.ids], [...group.operationIds]);
    }
  }

  private mergeStoredRetryQueueItems(
    storedItems: PersistedRetryQueueItem[],
    currentItems: RetryQueueItem[],
    options: {
      allowExpectedSupersession?: boolean;
      allowCurrentDurableSupersession?: boolean;
      applyLocallyRemoved?: boolean;
      expectedPredecessorPayloads?: ReadonlyMap<string, string | null>;
      expectedPredecessorOperations?: ReadonlyMap<string, RetryQueueDurableOperationExpectation>;
    } = {},
  ): RetryQueueItem[] {
    const applyLocallyRemoved = options.applyLocallyRemoved !== false;
    const merged = new Map<string, RetryQueueItem>();
    const preservedRows = new Map<string, RetryQueueItem>();
    const mergeableStored = this.collectMergeableStoredRows(
      storedItems,
      preservedRows,
      applyLocallyRemoved,
    );
    const mergeableCurrent = this.collectMergeableCurrentRows(currentItems, preservedRows);
    this.assertNoRetryQueueIdentityDivergence(mergeableStored, mergeableCurrent, true, applyLocallyRemoved);
    this.assertSameQueueOperationPrecondition(
      mergeableStored, mergeableCurrent,
      options.allowExpectedSupersession === true,
      options.allowCurrentDurableSupersession === true,
      options.expectedPredecessorOperations,
    );
    this.assertSameQueueOperationPayloadEquality(
      mergeableStored, mergeableCurrent, options.expectedPredecessorPayloads,
    );
    for (const item of mergeableStored) {
      this.mergeRetryQueueItemByEntityKey(merged, this.ensureLoadedItemOperationId(item));
    }
    for (const item of mergeableCurrent) {
      this.mergeRetryQueueItemByEntityKey(merged, item, { preferExistingOnTie: true });
    }
    return [...Array.from(merged.values()), ...preservedRows.values()]
      .sort((a, b) => (Number.isFinite(a?.createdAt) ? a.createdAt : 0) - (Number.isFinite(b?.createdAt) ? b.createdAt : 0));
  }

  private buildIdbFallbackRecoveryPlan(
    idbItems: PersistedRetryQueueItem[],
  ): RetryQueueIdbFallbackRecoveryPlan | null {
    const snapshot = this.readIdbFallbackEnvelopeSnapshot();
    if (!snapshot) return null;
    return {
      snapshot,
      mergedItems: this.mergeRecoveredIdbFallbackItems(
        idbItems,
        this.extractLoadableLocalStorageItems(snapshot.envelope.items),
      ),
      idbDigest: this.computeRetryQueueItemDigest(idbItems),
    };
  }

  private async settleRecoveredIdbFallback(
    db: IDBDatabase,
    recoveryPlan: RetryQueueIdbFallbackRecoveryPlan,
  ): Promise<void> {
    const currentDigest = this.computeRetryQueueItemDigest(this.getPersistedItems());
    if (recoveryPlan.idbDigest === currentDigest) {
      this.replaceIdbFallbackEnvelopeIfCurrent(
        recoveryPlan.snapshot,
        this.getPersistedItems(),
      );
      return;
    }
    const saveCapture: RetryQueueIdbSaveCapture = {};
    if (!await this.saveToIdb(db, saveCapture)) {
      this.logger.warn('RetryQueue unresolved IDB fallback 恢复后提升失败，保留 localStorage proof', { ownerUserId: recoveryPlan.snapshot.proof.ownerUserId, itemCount: recoveryPlan.snapshot.proof.itemCount });
      return;
    }
    this.rememberDurableOperations(
      saveCapture.committedItems ?? [],
      this.getPersistedItems(),
    );
    await this.clearIdbFallbackProofAfterReadback(
      db,
      recoveryPlan.snapshot,
      saveCapture.persistedDigest,
      '提升',
    );
  }

  private mergeRecoveredIdbFallbackItems(
    idbItems: PersistedRetryQueueItem[],
    fallbackItems: PersistedRetryQueueItem[],
  ): RetryQueueItem[] {
    // Proof identifies the fallback bytes, not an operation predecessor. Do not
    // let recovery silently choose a winner across divergent queue identities.
    this.assertNoRetryQueueIdentityDivergence(idbItems, fallbackItems);
    this.assertSameQueueOperationPrecondition(idbItems, fallbackItems, false, false);
    this.assertSameQueueOperationPayloadEquality(idbItems, fallbackItems);
    const merged = new Map<string, RetryQueueItem>();
    const appendItems = (items: PersistedRetryQueueItem[]): void => {
      for (const item of items) {
        if (!this.isMergeableStoredRetryQueueItem(item)
          || this.isRetryQueueItemLocallyRemoved(item as RetryQueueItem)) continue;
        this.mergeRetryQueueItemByEntityKey(merged, this.ensureLoadedItemOperationId(item));
      }
    };
    appendItems(idbItems);
    appendItems(fallbackItems);
    return Array.from(merged.values()).sort((a, b) => a.createdAt - b.createdAt);
  }

  protected readLocalStorageEnvelope(
    options: { logErrors?: boolean } = {},
  ): RetryQueueLocalStorageEnvelope | null {
    if (typeof localStorage === 'undefined') return null;
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(this.STORAGE_KEY);
    } catch (error) {
      if (options.logErrors !== false) this.logger.error('localStorage 加载失败', error);
    }
    return raw === null ? null : this.parseLocalStorageEnvelope(raw, options);
  }

  private parseLocalStorageEnvelope(
    raw: string,
    options: { logErrors?: boolean },
  ): RetryQueueLocalStorageEnvelope | null {
    let parsed: Partial<RetryQueueLocalStorageEnvelope> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<RetryQueueLocalStorageEnvelope>;
    } catch (error) {
      if (options.logErrors !== false) this.logger.error('localStorage 加载失败', error);
    }
    return parsed && parsed.version === this.VERSION && Array.isArray(parsed.items)
      ? { version: parsed.version, items: parsed.items as PersistedRetryQueueItem[], savedAt: Number.isFinite(parsed.savedAt) ? parsed.savedAt as number : 0, idbFallbackProof: parsed.idbFallbackProof }
      : null;
  }

  /**
   * Raw mirror rows for mirror writes. Age filtering would drop evidence that cannot
   * be archived synchronously (quota failure, blackbox async), so keep every
   * structurally valid row and let the load path decide how to archive it.
   */
  private loadLocalStorageRowsForMirrorMerge(): PersistedRetryQueueItem[] {
    const envelope = this.readLocalStorageEnvelope({ logErrors: false });
    if (!envelope) return [];
    // Keep raw rows (including ownerless/invalid-ID rows) so a mirror rewrite cannot
    // silently erase evidence that the merge below cannot interpret.
    return envelope.items;
  }

  private extractLoadableLocalStorageItems(
    items: PersistedRetryQueueItem[],
  ): PersistedRetryQueueItem[] {
    const now = Date.now();
    const loadableItems: PersistedRetryQueueItem[] = [];
    let blockedEvidenceCount = 0;
    for (const item of items) {
      const expired = now - item.createdAt >= this.MAX_ITEM_AGE || item.retryCount >= this.MAX_RETRIES;
      if (expired) {
        const reason = now - item.createdAt >= this.MAX_ITEM_AGE ? 'expired-on-load' : 'max-retries-on-load';
        const safeItem = this.ensureLoadedItemOperationId({ ...item, data: { ...item.data } });
        // The row may only disappear once its evidence is confirmed on disk.
        // The confirmed review record drives the persistent sync status after hydration.
        if (this.quarantineLegacyRetryItem(safeItem, reason, false)) continue;
        // Only record the block here: moving rows would invalidate the in-flight load
        // token. The partition step publishes it to the non-executable view.
        this.blockQueueItemRowForExecution(item);
        loadableItems.push(item);
        blockedEvidenceCount++;
        continue;
      }
      if (item.data?.id && !isValidUUID(item.data.id)) {
        this.logger.warn('RetryQueue localStorage 加载：非法实体 ID，保留为不可执行原始 evidence', {
          type: item.type,
          queueItemId: item.id,
          entityId: item.data.id,
        });
        this.blockQueueItemRowForExecution(item);
        loadableItems.push(item);
        blockedEvidenceCount++;
        continue;
      }
      loadableItems.push(item);
    }
    this.logger.info('从 localStorage 加载队列', {
      count: loadableItems.length,
      blockedEvidenceCount,
    });
    return loadableItems;
  }

  private buildIdbFallbackProof(
    items: PersistedRetryQueueItem[],
    savedAt: number,
  ): RetryQueueIdbFallbackProof {
    return { version: 1, ownerUserId: this.getCurrentOwnerUserId(), savedAt, itemCount: items.length, snapshotDigest: this.computeRetryQueueItemDigest(items), recordedAt: Date.now() };
  }

  private readIdbFallbackEnvelopeSnapshot(
    expectedOwnerUserId: string = this.getCurrentOwnerUserId(),
  ): RetryQueueIdbFallbackEnvelopeSnapshot | null {
    const envelope = this.readLocalStorageEnvelope({ logErrors: false });
    const proof = this.parseIdbFallbackProof(envelope?.idbFallbackProof);
    if (!envelope || !proof || proof.ownerUserId !== expectedOwnerUserId) return null;
    const envelopeItemsDigest = this.computeRetryQueueItemDigest(envelope.items);
    if (proof.savedAt !== envelope.savedAt || proof.itemCount !== envelope.items.length) return null;
    if (proof.snapshotDigest !== envelopeItemsDigest) return null;
    return { envelope, proof, envelopeItemsDigest };
  }

  private parseIdbFallbackProof(proof: unknown): RetryQueueIdbFallbackProof | null {
    const candidate = proof as Partial<RetryQueueIdbFallbackProof>;
    return proof && typeof proof === 'object'
      && candidate.version === 1
      && typeof candidate.ownerUserId === 'string' && candidate.ownerUserId.length > 0
      && Number.isFinite(candidate.savedAt) && Number.isFinite(candidate.itemCount)
      && typeof candidate.snapshotDigest === 'string' && candidate.snapshotDigest.length > 0
      && Number.isFinite(candidate.recordedAt)
      ? { version: 1, ownerUserId: candidate.ownerUserId, savedAt: candidate.savedAt as number, itemCount: candidate.itemCount as number, snapshotDigest: candidate.snapshotDigest, recordedAt: candidate.recordedAt as number }
      : null;
  }

  private computeRetryQueueItemDigest(
    items: Array<PersistedRetryQueueItem | RetryQueueItem>,
  ): string {
    this.unprovableDigestSequence += 1;
    const normalizedItems: string[] = [];
    for (const item of items) {
      // A digest is used as a proof/readback equality check. JSON.stringify would
      // flatten Map/Set/Date/cycle values to {}, making different payloads compare
      // equal; return a unique non-matching proof instead of a false equality.
      if (buildMutationFingerprint(item as RetryQueueItem) === null) {
        // Structured-clone values (Map/Set/Date/cycles) are valid in IndexedDB even
        // though JSON cannot mirror them. Use their structural identity for durable
        // readback equality; unsupported values still get a unique fail-closed marker.
        const structured = buildStructuredMutationFingerprint(item as RetryQueueItem);
        if (structured === null) {
          return `unprovable:${items.length}:${this.unprovableDigestSequence}`;
        }
        normalizedItems.push(structured);
        continue;
      }
      try {
        normalizedItems.push(JSON.stringify(this.minifyItem(item as RetryQueueItem)));
      } catch {
        return `unprovable:${items.length}:${this.unprovableDigestSequence}`;
      }
    }
    normalizedItems.sort();
    let hash = 2166136261;
    for (const normalizedItem of normalizedItems) {
      for (let index = 0; index < normalizedItem.length; index += 1) {
        hash ^= normalizedItem.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
      }
    }
    return `${normalizedItems.length}:${(hash >>> 0).toString(16)}`;
  }

  private async settleSavedIdbFallback(
    db: IDBDatabase,
    snapshot: RetryQueueIdbFallbackEnvelopeSnapshot | null,
    persistedDigest: string | undefined,
  ): Promise<void> {
    if (!snapshot) return;
    await this.clearIdbFallbackProofAfterReadback(db, snapshot, persistedDigest, '当前写入');
  }

  private async clearIdbFallbackProofAfterReadback(
    db: IDBDatabase,
    snapshot: RetryQueueIdbFallbackEnvelopeSnapshot,
    persistedDigest: string | undefined,
    phase: string,
  ): Promise<void> {
    if (!persistedDigest) {
      this.logger.warn(`RetryQueue unresolved IDB fallback ${phase}后缺少持久化摘要，保留 localStorage proof`, { ownerUserId: snapshot.proof.ownerUserId });
      return;
    }
    const reloadedItems = await this.loadFromIdb(db);
    if (reloadedItems === null) {
      this.logger.warn(`RetryQueue unresolved IDB fallback ${phase}后回读失败，保留 localStorage proof`, { ownerUserId: snapshot.proof.ownerUserId });
      return;
    }
    if (this.computeRetryQueueItemDigest(reloadedItems) !== persistedDigest) {
      this.logger.warn(`RetryQueue unresolved IDB fallback ${phase}后回读不一致，保留 localStorage proof`, { ownerUserId: snapshot.proof.ownerUserId });
      return;
    }
    if (snapshot.proof.ownerUserId !== this.getCurrentOwnerUserId()) {
      this.logger.warn(`RetryQueue unresolved IDB fallback ${phase}后 owner 已切换，保留 localStorage proof`, { ownerUserId: snapshot.proof.ownerUserId });
      return;
    }
    if (!this.hasAllFallbackItemsInDurableState(snapshot, reloadedItems)) {
      this.logger.warn(`RetryQueue unresolved IDB fallback ${phase}后仍有未进入 IDB 的独立行，保留 localStorage proof`, { ownerUserId: snapshot.proof.ownerUserId });
      return;
    }
    this.replaceIdbFallbackEnvelopeIfCurrent(snapshot, reloadedItems);
  }

  private replaceIdbFallbackEnvelopeIfCurrent(
    snapshot: RetryQueueIdbFallbackEnvelopeSnapshot,
    durableItems: Array<PersistedRetryQueueItem | RetryQueueItem>,
  ): void {
    if (typeof localStorage === 'undefined') return;
    if (snapshot.proof.ownerUserId !== this.getCurrentOwnerUserId()) return;
    if (!this.validateStorageQueueIds(durableItems as RetryQueueItem[])
      || durableItems.some(item => buildMutationFingerprint(item as RetryQueueItem) === null)) {
      this.logger.warn('RetryQueue fallback proof 清理会丢失不可证明载荷，保留原 proof 与镜像');
      return;
    }
    const envelope = this.readLocalStorageEnvelope({ logErrors: false });
    const currentProof = this.parseIdbFallbackProof(envelope?.idbFallbackProof);
    if (!envelope || !currentProof || !this.isSameIdbFallbackProof(currentProof, snapshot.proof)) return;
    if (envelope.version !== snapshot.envelope.version || envelope.savedAt !== snapshot.envelope.savedAt) return;
    if (this.computeRetryQueueItemDigest(envelope.items) !== snapshot.envelopeItemsDigest) return;
    try {
      const settledItems = durableItems.map(item => this.minifyItem(item as RetryQueueItem));
      if (settledItems.length === 0) {
        localStorage.removeItem(this.STORAGE_KEY);
        return;
      }
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify({
        version: envelope.version,
        items: settledItems,
        savedAt: Date.now(),
      } as RetryQueueLocalStorageEnvelope));
    } catch (error) {
      this.logger.warn('RetryQueue 清理 unresolved IDB fallback proof 失败，保留下次启动恢复能力', error);
    }
  }

  private isSameIdbFallbackProof(
    left: RetryQueueIdbFallbackProof,
    right: RetryQueueIdbFallbackProof,
  ): boolean {
    return left.version === right.version && left.ownerUserId === right.ownerUserId && left.savedAt === right.savedAt
      && left.itemCount === right.itemCount && left.snapshotDigest === right.snapshotDigest && left.recordedAt === right.recordedAt;
  }

  private collectMergeableStoredRows(
    storedItems: PersistedRetryQueueItem[],
    preservedRows: Map<string, RetryQueueItem>,
    applyLocallyRemoved: boolean,
  ): PersistedRetryQueueItem[] {
    const mergeable: PersistedRetryQueueItem[] = [];
    for (const item of storedItems) {
      if (!item || typeof item !== 'object'
        || !this.isMergeableStoredRetryQueueItem(item)
        || buildMutationFingerprint(item as RetryQueueItem) === null) {
        if (!(applyLocallyRemoved && item && typeof item === 'object'
          && this.isRetryQueueItemLocallyRemoved(item as RetryQueueItem))) {
          this.preserveRetainedRow(preservedRows, item as RetryQueueItem);
        }
        continue;
      }
      if (applyLocallyRemoved && this.isRetryQueueItemLocallyRemoved(item)) continue;
      mergeable.push(item);
    }
    return mergeable;
  }

  private collectMergeableCurrentRows(
    currentItems: RetryQueueItem[],
    preservedRows: Map<string, RetryQueueItem>,
  ): RetryQueueItem[] {
    const mergeable: RetryQueueItem[] = [];
    for (const item of currentItems) {
      if (buildMutationFingerprint(item) === null) this.preserveRetainedRow(preservedRows, item);
      else mergeable.push(item);
    }
    return mergeable;
  }

  private preserveRetainedRow(
    preserved: Map<string, RetryQueueItem>,
    item: RetryQueueItem,
  ): void {
    const structured = buildStructuredMutationFingerprint(item);
    const queueId = item && typeof item === 'object' && typeof item.id === 'string' ? item.id : '';
    const key = structured === null
      ? `unstructured:${queueId}:${preserved.size}`
      : [queueId, this.resolveItemOwnerUserId(item), item.operationId ?? '', structured].join('\u0000');
    if (!preserved.has(key)) preserved.set(key, item);
  }

  private validateStorageQueueIds(items: readonly Pick<RetryQueueItem, 'id'>[]): boolean {
    const ids = new Set<string>();
    for (const item of items) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || item.id.length === 0) return false;
      if (ids.has(item.id)) return false;
      ids.add(item.id);
    }
    return true;
  }

  private async verifyIdbRemovalReadback(
    db: IDBDatabase,
    capture: RetryQueueIdbSaveCapture,
    pendingRemovalIds?: ReadonlySet<string>,
    pendingRemovalTokens?: ReadonlyMap<string, number>,
    pendingOwnerUserId: string = this.getCurrentOwnerUserId(),
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean> {
    const pendingRemovalCount = (pendingRemovalIds?.size ?? 0)
      + (pendingRemovalTokens?.size ?? 0);
    if (pendingRemovalCount === 0) return true;
    if (!capture.persistedDigest) {
      reportFailure?.({ stage: 'storage-readback', reason: 'readback-mismatch',
        failurePath: 'retry-queue.idb-removal-digest-missing' });
      this.logger.error('RetryQueue IDB 移除写入后缺少持久化摘要，无法完成回读确认', {
        pendingRemovalCount,
      });
      return false;
    }
    const reloadedItems = await this.loadFromIdb(db);
    if (reloadedItems === null) {
      reportFailure?.({ stage: 'storage-readback', reason: 'readback-mismatch',
        failurePath: 'retry-queue.idb-removal-readback-unavailable' });
      this.logger.error('RetryQueue IDB 移除写入后回读失败', {
        pendingRemovalCount,
      });
      return false;
    }
    // Other transactions can commit after ours. Only the exact removal is
    // required to still hold when settling its durable fence.
    if (this.hasRetainedPendingRemoval(
      reloadedItems,
      pendingRemovalIds,
      pendingRemovalTokens,
      pendingOwnerUserId,
    )) {
      reportFailure?.({ stage: 'storage-readback', reason: 'readback-mismatch',
        failurePath: 'retry-queue.idb-removal-retained' });
      this.logger.error('RetryQueue IDB 回读仍包含待移除项', {
        pendingRemovalCount,
      });
      return false;
    }
    return true;
  }

  private verifyLocalStorageRemovalReadback(
    pendingRemovalIds?: ReadonlySet<string>,
    pendingRemovalTokens?: ReadonlyMap<string, number>,
    options: {
      requireEnvelope?: boolean;
      pendingOwnerUserId?: string;
      previousDurableOperations?: ReadonlyMap<string, RetryQueueDurableOperationIdObservation>;
      previousDurablePayloads?: ReadonlyMap<string, string | null>;
    } = {},
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): boolean {
    const pendingRemovalCount = (pendingRemovalIds?.size ?? 0)
      + (pendingRemovalTokens?.size ?? 0);
    if (pendingRemovalCount === 0) return true;
    if (typeof localStorage === 'undefined') {
      if (options.requireEnvelope === true) {
        reportFailure?.({ stage: 'storage-readback', reason: 'unsupported',
          failurePath: 'retry-queue.mirror-unsupported' });
      }
      return options.requireEnvelope !== true;
    }
    let envelope: RetryQueueLocalStorageEnvelope | null;
    try {
      const raw = localStorage.getItem(this.STORAGE_KEY);
      if (raw === null && !options.requireEnvelope) return true;
      envelope = raw === null ? null : this.parseLocalStorageEnvelope(raw, { logErrors: false });
    } catch {
      envelope = null;
    }
    if (!envelope || !this.validateStorageQueueIds(envelope.items)) {
      reportFailure?.({ stage: 'storage-readback', reason: 'readback-mismatch',
        failurePath: 'retry-queue.mirror-envelope-unreadable' });
      return false;
    }
    const pendingOwnerUserId = options.pendingOwnerUserId ?? this.getCurrentOwnerUserId();
    if (pendingOwnerUserId !== this.getCurrentOwnerUserId()) {
      reportFailure?.({ stage: 'storage-readback', reason: 'owner-stale' });
      return false;
    }
    if (envelope.idbFallbackProof !== undefined
      && !this.readIdbFallbackEnvelopeSnapshot(pendingOwnerUserId)) {
      reportFailure?.({ stage: 'storage-readback', reason: 'corrupt-metadata',
        failurePath: 'retry-queue.mirror-fallback-proof-invalid' });
      return false;
    }
    const lifecycleDrifted = this.hasLifecycleDriftedPendingRemoval(
      envelope.items,
      pendingRemovalTokens,
      pendingOwnerUserId,
      options.previousDurableOperations ?? new Map(),
      options.previousDurablePayloads ?? new Map(),
    );
    if (lifecycleDrifted) {
      reportFailure?.({ stage: 'storage-readback', reason: 'readback-mismatch',
        failurePath: 'retry-queue.mirror-removal-lifecycle-drift' });
      return false;
    }
    if (this.hasRetainedPendingRemoval(
      envelope.items,
      pendingRemovalIds,
      pendingRemovalTokens,
      pendingOwnerUserId,
    )) {
      reportFailure?.({ stage: 'storage-readback', reason: 'readback-mismatch',
        failurePath: 'retry-queue.mirror-removal-retained' });
      this.logger.error('RetryQueue localStorage 写后回读仍包含待移除项', {
        pendingRemovalCount,
        readbackCount: envelope.items.length,
      });
      return false;
    }
    return true;
  }
  private collectPendingLocalRemovalTokens(
    pendingRemovalTokens: ReadonlyMap<string, number> | undefined,
    pendingOwnerUserId: string,
  ): RetryQueuePendingLocalRemovalToken[] {
    if (!pendingRemovalTokens || pendingRemovalTokens.size === 0) return [];
    const tokens: RetryQueuePendingLocalRemovalToken[] = [];
    for (const [key, generation] of pendingRemovalTokens) {
      const separatorIndex = key.indexOf('\u0000');
      const ownerUserId = separatorIndex >= 0
        ? key.slice(0, separatorIndex)
        : pendingOwnerUserId;
      const queueId = separatorIndex >= 0
        ? key.slice(separatorIndex + 1)
        : key;
      if (!ownerUserId || !queueId) continue;
      tokens.push({ key, ownerUserId, queueId, generation });
    }
    return tokens;
  }

  private hasRetainedPendingRemoval(
    items: ReadonlyArray<PersistedRetryQueueItem | RetryQueueItem>,
    pendingRemovalIds: ReadonlySet<string> | undefined,
    pendingRemovalTokens: ReadonlyMap<string, number> | undefined,
    pendingOwnerUserId: string,
  ): boolean {
    const tokens = this.collectPendingLocalRemovalTokens(pendingRemovalTokens, pendingOwnerUserId);
    return items.some(item => this.isPendingOwnerRemovalItem(item, pendingRemovalIds, pendingOwnerUserId)
      || tokens.some(token => this.pendingRemovalTokenMatchesItem(token, item)));
  }

  private pendingRemovalTokenMatchesItem(
    token: RetryQueuePendingLocalRemovalToken,
    item: PersistedRetryQueueItem | RetryQueueItem,
  ): boolean {
    if (!item || typeof item !== 'object' || item.id !== token.queueId) return false;
    const candidate = item as RetryQueueItem;
    if (this.resolveItemOwnerUserId(candidate) !== token.ownerUserId) return false;
    return this.isRetryQueueItemLocallyRemoved(candidate);
  }

  private clearConfirmedCapturedPendingRemovals(
    pendingRemovalTokens: ReadonlyMap<string, number>,
  ): boolean {
    return this.settleConfirmedLocalRemovalTokens(pendingRemovalTokens);
  }

  private hasRetainedPendingOwnerRemoval(
    items: ReadonlyArray<PersistedRetryQueueItem | RetryQueueItem>,
    pendingRemovalIds?: ReadonlySet<string>,
  ): boolean {
    return items.some(item => this.isPendingOwnerRemovalItem(item, pendingRemovalIds));
  }

  private isPendingOwnerRemovalItem(
    item: PersistedRetryQueueItem | RetryQueueItem,
    pendingRemovalIds?: ReadonlySet<string>,
    pendingOwnerUserId: string = this.getCurrentOwnerUserId(),
  ): boolean {
    if (!pendingRemovalIds || pendingRemovalIds.size === 0 || !pendingRemovalIds.has(item.id)) {
      return false;
    }
    const candidate = item as RetryQueueItem;
    if (this.resolveItemOwnerUserId(candidate) !== pendingOwnerUserId) {
      return false;
    }
    // `pendingRemovalIds` is also used for affected-row write fences (for example
    // supersession reservations). Only an item that this instance actually marked
    // as locally removed is a deletion readback target.
    return this.isRetryQueueItemLocallyRemoved(candidate);
  }

  private isMergeableStoredRetryQueueItem(item: PersistedRetryQueueItem): boolean {
    return typeof item.id === 'string'
      && item.id.length > 0
      && typeof item.sourceUserId === 'string'
      && item.sourceUserId.length > 0
      && typeof item.data?.id === 'string'
      && item.data.id.length > 0;
  }

  private mergeRetryQueueItemByEntityKey(
    merged: Map<string, RetryQueueItem>,
    item: RetryQueueItem,
    options: { preferExistingOnTie?: boolean } = {},
  ): void {
    const key = this.getRetryQueueItemStorageKey(item);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, item);
      return;
    }
    if (existing.id === item.id && existing.operationId !== item.operationId) {
      // Same queue identity is an explicit refresh/supersession. The incoming
      // in-memory item is the current intent, regardless of an older data timestamp.
      merged.set(key, item);
      return;
    }
    merged.set(key, this.selectRetryQueueEntityWinner(existing, item, {
      preferCurrentOnTie: options.preferExistingOnTie,
    }));
  }

  private getRetryQueueItemStorageKey(item: RetryQueueItem): string {
    return [
      this.resolveItemOwnerUserId(item),
      item.type,
      item.data.id,
    ].join('::');
  }

  /**
   * 压缩队列项（移除不必要的数据以节省空间）
   *
   * displayId 是动态计算值，不需要持久化。
   * 通过解构显式排除，避免 `undefined as unknown as string` 类型谎言。
   */
  protected minifyItem(item: RetryQueueItem): RetryQueueItem {
    return minifyItemPure(item);
  }
}
