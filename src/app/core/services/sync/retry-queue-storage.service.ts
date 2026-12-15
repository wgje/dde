import { SYNC_CONFIG } from '../../../../config';
import { isValidUUID } from '../../../../utils/validation';
import {
  beginLocalBackupUiRestoreWriterContinuation,
  runLocalBackupUiRestoreWriterContinuationSync,
  trackLocalBackupUiRestoreWriterPromise,
  type LocalBackupUiRestoreWriterHandle,
} from '../../../../services/local-backup-ui-restore-writer-quiescence-tracker';
import {
  buildMutationFingerprint,
  buildStructuredMutationFingerprint,
  minifyItem as minifyItemPure,
} from './retry-queue-fingerprint';
import { canonicalizePersistedValue } from '../../../../services/action-queue-identity.helpers';
import type {
  DbInitFinalize,
  PersistedRetryQueueItem,
  RetryQueueItem,
  RetryQueueStorageLoadToken,
} from './retry-queue.types';
import { RetryQueueRunnerLayer } from './retry-queue-runner.service';

type RetryQueueLocalStorageEnvelope = { version: number; items: PersistedRetryQueueItem[]; savedAt: number; idbFallbackProof?: unknown };
type RetryQueueIdbFallbackProof = { version: 1; ownerUserId: string; savedAt: number; itemCount: number; snapshotDigest: string; recordedAt: number };
type RetryQueueIdbFallbackEnvelopeSnapshot = {
  envelope: RetryQueueLocalStorageEnvelope;
  proof: RetryQueueIdbFallbackProof;
  envelopeItemsDigest: string;
};
type RetryQueueIdbFallbackRecoveryPlan = { snapshot: RetryQueueIdbFallbackEnvelopeSnapshot; mergedItems: RetryQueueItem[]; idbDigest: string };
type RetryQueueIdbSaveCapture = { persistedDigest?: string; committedItems?: RetryQueueItem[]; pendingRemovalIds?: ReadonlySet<string> };
type RetryQueueIdbLoadResult = { clean: PersistedRetryQueueItem[]; dirtyKeys: string[] };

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

export abstract class RetryQueueStorageLayer extends RetryQueueRunnerLayer {
  protected saveDebounceWriter: LocalBackupUiRestoreWriterHandle | null = null;
  /** Last operation actually observed in durable storage for each queue id. */
  private durableOperationByQueueId = new Map<string, string>();
  private durablePayloadByQueueId = new Map<string, string | null>();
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
      const db = await this.initDb();
      if (!this.isStorageLoadTokenCurrent(loadToken)) {
        this.logStaleStorageLoad(loadToken, 'loadFromStorage:init-db');
        return;
      }

      if (db && await this.tryLoadQueueFromIdb(db, loadToken)) return;
      this.loadQueueFromLocalStorage(loadToken);
    } catch (error) {
      this.markOwnerStorageLoadFailed(loadToken);
      throw error;
    }
  }

  protected async tryLoadQueueFromIdb(db: IDBDatabase, loadToken: RetryQueueStorageLoadToken): Promise<boolean> {
    const items = await this.loadFromIdb(db);
    if (items === null) {
      return false;
    }

    if (!this.isStorageLoadTokenCurrent(loadToken)) {
      this.logStaleStorageLoad(loadToken, 'loadFromStorage:idb');
      return true;
    }

    const recoveryPlan = this.buildIdbFallbackRecoveryPlan(items);
    const loadItems = recoveryPlan?.mergedItems ?? items;
    const { safeItems, removedCount, repairedOperationIdCount, removedItemIds } = this.sanitizeLoadedItems(loadItems);
    if (!recoveryPlan) this.assertNoRetryQueueIdentityDivergence(safeItems, []);
    if (!this.isStorageLoadTokenCurrent(loadToken)) {
      this.logStaleStorageLoad(loadToken, 'loadFromStorage:idb-sanitized');
      return true;
    }

    const duplicateRemovedCount = this.applyLoadedItems(safeItems, { countAsLocalMutation: false });
    this.rememberDurableOperations(this.getPersistedItems());
    this.logger.info('从 IndexedDB 加载队列', {
      count: loadItems.length,
      visibleCount: this.queue.length,
      hiddenCount: this.hiddenQueueItems.length,
      removedCount: removedCount + duplicateRemovedCount,
      repairedOperationIdCount,
      ownerUserId: this.getCurrentOwnerUserId(),
    });
    this.finishLoadedQueueItems(removedCount + duplicateRemovedCount, repairedOperationIdCount, removedItemIds);
    this.markOwnerStorageLoadSucceeded(loadToken);
    if (recoveryPlan) {
      await this.settleRecoveredIdbFallback(db, recoveryPlan);
    }
    return true;
  }

  protected loadQueueFromLocalStorage(loadToken: RetryQueueStorageLoadToken): void {
    const localStorageItems = this.loadFromLocalStorage();
    if (!this.isStorageLoadTokenCurrent(loadToken)) {
      this.logStaleStorageLoad(loadToken, 'loadFromStorage:localStorage');
      return;
    }

    const { safeItems, removedCount, repairedOperationIdCount, removedItemIds } = this.sanitizeLoadedItems(localStorageItems);
    this.assertNoRetryQueueIdentityDivergence(safeItems, []);
    if (!this.isStorageLoadTokenCurrent(loadToken)) {
      this.logStaleStorageLoad(loadToken, 'loadFromStorage:localStorage-sanitized');
      return;
    }

    this.durableOperationByQueueId.clear();
    this.durablePayloadByQueueId.clear();
    const duplicateRemovedCount = this.applyLoadedItems(safeItems, { countAsLocalMutation: false });
    this.rememberLocalStorageObservedPreimage(this.getPersistedItems());
    this.finishLoadedQueueItems(removedCount + duplicateRemovedCount, repairedOperationIdCount, removedItemIds);
    this.markOwnerStorageLoadSucceeded(loadToken);
  }

  protected finishLoadedQueueItems(
    removedCount: number,
    repairedOperationIdCount = 0,
    removedItemIds: ReadonlySet<string> = new Set(),
  ): void {
    for (const itemId of removedItemIds) this.locallyRemovedRetryItemIds.add(itemId);
    if (removedCount > 0 || repairedOperationIdCount > 0) {
      this.saveToStorageSync();
      this.saveToStorage();
      void this.saveToStorageImmediate().then(success => {
        if (success) this.clearLocallyRemovedRetryItemIds(new Set(removedItemIds));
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
  protected saveToStorage(): void {
    if (this.saveDebounceTimer !== null) return; // 已有待执行的保存，跳过
    const writer = beginLocalBackupUiRestoreWriterContinuation(this.getCurrentOwnerUserId(), 'retry-queue');
    const saveDebounceTimer = setTimeout(() => {
      if (this.saveDebounceTimer !== saveDebounceTimer) return;
      this.saveDebounceTimer = null;
      const pendingWriter = this.saveDebounceWriter;
      this.saveDebounceWriter = null;
      if (!pendingWriter) return;
      void this.saveToStorageImmediate()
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
  }

  async persistNow(pendingRemovalIds?: ReadonlySet<string>): Promise<boolean> {
    if (this.saveDebounceTimer !== null) {
      clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
      const pendingWriter = this.saveDebounceWriter;
      this.saveDebounceWriter = null;
      if (pendingWriter) return this.saveToStorageImmediateWithHandle(pendingWriter, pendingRemovalIds);
    }

    return this.saveToStorageImmediate(pendingRemovalIds);
  }

  /**
   * 立即保存队列到存储（无防抖）
   * 用于组件销毁/beforeunload 等关键路径
   * 【P2-17 修复】添加 catch 处理，防止未捕获的 Promise rejection
   * 注意：调用方故意不 await，采用 fire-and-forget 模式以不阻塞主线程
   */
  protected saveToStorageImmediate(pendingRemovalIds?: ReadonlySet<string>): Promise<boolean> {
    return trackLocalBackupUiRestoreWriterPromise(
      this.getCurrentOwnerUserId(), 'retry-queue', () => this.saveToStorageImmediateCore(pendingRemovalIds),
      { continuation: true },
    );
  }

  private async saveToStorageImmediateWithHandle(
    writer: LocalBackupUiRestoreWriterHandle,
    pendingRemovalIds?: ReadonlySet<string>,
  ): Promise<boolean> {
    try {
      return await this.saveToStorageImmediate(pendingRemovalIds);
    } finally {
      writer.release();
    }
  }

  private async saveToStorageImmediateCore(pendingRemovalIds?: ReadonlySet<string>): Promise<boolean> {
    try {
      const db = await this.initDb();

      if (db) {
        const fallbackSnapshot = this.readIdbFallbackEnvelopeSnapshot();
        const previousDurableOperations = new Map(this.durableOperationByQueueId);
        const previousDurablePayloads = new Map(this.durablePayloadByQueueId);
        const saveCapture: RetryQueueIdbSaveCapture = pendingRemovalIds && pendingRemovalIds.size > 0
          ? { pendingRemovalIds }
          : {};
        const success = await this.saveToIdb(db, saveCapture);
        if (success) {
          if (!await this.verifyIdbRemovalReadback(db, saveCapture, pendingRemovalIds)) {
            return false;
          }
          await this.settleSavedIdbFallback(db, fallbackSnapshot, saveCapture.persistedDigest);
          this.rememberDurableOperations(saveCapture.committedItems ?? []);
          const mirrorSaved = this.refreshLocalStorageMirrorAfterIdbCommit(
            previousDurableOperations,
            previousDurablePayloads,
            pendingRemovalIds,
          );
          if (pendingRemovalIds && pendingRemovalIds.size > 0
            && (!mirrorSaved || !this.verifyLocalStorageRemovalReadback(pendingRemovalIds))) {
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
        });
      }

      // 没有 IndexedDB 时，localStorage 就是唯一存储：本地移除可以直接裁剪。
      return this.saveToLocalStorage({ unresolvedIdbFallback: true, pendingRemovalIds });
    } catch (e) {
      if (e instanceof RetryQueueStorageIdentityConflictError) {
        // A concurrent queue identity must not be resolved by the LS winner policy.
        throw e;
      }
      this.logger.warn('saveToStorage 失败，降级到 localStorage', e);
      try {
        return this.saveToLocalStorage({
        unresolvedIdbFallback: true, applyLocallyRemoved: false, pendingRemovalIds,
      });
      } catch {
        // 完全静默：localStorage 也失败时只能丢弃
        return false;
      }
    }
  }

  private refreshLocalStorageMirrorAfterIdbCommit(
    previousDurableOperations: ReadonlyMap<string, string>,
    previousDurablePayloads: ReadonlyMap<string, string | null>,
    pendingRemovalIds?: ReadonlySet<string>,
  ): boolean {
    const envelope = this.readLocalStorageEnvelope({ logErrors: false });
    // A proof that is still unresolved, or was replaced by a concurrent writer,
    // is evidence and must not be overwritten by this IDB success path.
    if (!envelope || envelope.idbFallbackProof !== undefined) return true;
    if (!this.localStorageMirrorMatchesObservedPredecessor(
      envelope, previousDurableOperations, previousDurablePayloads,
    )) return true;
    // Only a mirror whose observed operations match the predecessor we loaded
    // may be refreshed from the newly confirmed IDB state.
    return this.saveToLocalStorage({
      allowExpectedSupersession: true,
      allowCurrentDurableSupersession: true,
      expectedPredecessorPayloads: previousDurablePayloads,
      pendingRemovalIds,
    });
  }

  private localStorageMirrorMatchesObservedPredecessor(
    envelope: RetryQueueLocalStorageEnvelope,
    previousDurableOperations: ReadonlyMap<string, string>,
    previousDurablePayloads: ReadonlyMap<string, string | null>,
  ): boolean {
    const ownerUserId = this.getCurrentOwnerUserId();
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
      if (!actual || actual.operationId !== operationId) return false;
      if (!previousDurablePayloads.has(key)
        || previousDurablePayloads.get(key) !== this.canonicalRetryQueuePayload(actual)) return false;
    }
    return true;
  }

  /**
   * 同步保存（用于 beforeunload）
   */
  protected saveToStorageSync(): void {
    return runLocalBackupUiRestoreWriterContinuationSync(
      this.getCurrentOwnerUserId(), 'retry-queue', () => {
        // beforeunload cannot wait for IndexedDB. Mark this snapshot as an unresolved
        // fallback so the next startup can recover it instead of treating it as stale.
        this.saveToLocalStorage({
          unresolvedIdbFallback: true,
          applyLocallyRemoved: false,
          preserveExpiredMirrorRows: true,
        });
      },
    );
  }

  /**
   * 保存到 IndexedDB
   */
  protected async saveToIdb(
    db: IDBDatabase,
    capture: RetryQueueIdbSaveCapture = {},
  ): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      try {
        // The store is keyed by queue id: writing a view where one id carries two
        // distinct rows would silently overwrite one of them. Refuse the whole write
        // and leave the original durable bytes untouched.
        const collisions = this.getQueueIdCollisions();
        if (collisions.size > 0) {
          this.logger.error('RetryQueue 同一 queue id 对应多个 owner/operation，拒绝写入 IndexedDB 以保留原始行', {
            queueItemIds: [...collisions],
          });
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
          resolve(false);
        };

        transaction.onabort = () => {
          if (mergeError instanceof RetryQueueStorageIdentityConflictError) {
            reject(mergeError);
            return;
          }
          this.logger.error('保存到 IndexedDB 中止', transaction.error);
          resolve(false);
        };

        const existingItemsRequest = store.getAll();

        existingItemsRequest.onsuccess = () => {
          try {
            const existingItems = Array.isArray(existingItemsRequest.result)
              ? existingItemsRequest.result as PersistedRetryQueueItem[]
              : [];
            items = this.mergeStoredRetryQueueItems(existingItems, items, {
              allowExpectedSupersession: true,
              expectedPredecessorPayloads: this.durablePayloadByQueueId,
            });
            if (!this.validateStorageQueueIds(items)) {
              this.logger.error('RetryQueue 合并后 queue id 冲突，拒绝写入 IndexedDB 以保留原始行');
              resolve(false);
              return;
            }
            capture.committedItems = items.map(item => ({ ...item }));
            capture.persistedDigest = this.computeRetryQueueItemDigest(items);

            store.clear();

            for (const item of items) {
              store.put(this.minifyItem(item));
            }
          } catch (error) {
            mergeError = error;
            try {
              transaction.abort();
            } catch {
              if (mergeError instanceof RetryQueueStorageIdentityConflictError) {
                reject(mergeError);
              } else {
                resolve(false);
              }
            }
          }
        };

        existingItemsRequest.onerror = () => {
          this.handleIdbMergeReadError(transaction, existingItemsRequest, resolve);
        };
      } catch (err) {
        this.logger.error('IndexedDB 写入异常', err);
        resolve(false);
      }
    });
  }

  private handleIdbMergeReadError(
    transaction: IDBTransaction,
    request: IDBRequest<PersistedRetryQueueItem[]>,
    resolve: (value: boolean) => void,
  ): void {
    this.logger.error('IndexedDB 合并读取失败', request.error);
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
    options: {
      unresolvedIdbFallback?: boolean;
      allowExpectedSupersession?: boolean;
      allowCurrentDurableSupersession?: boolean;
      applyLocallyRemoved?: boolean;
      expectedPredecessorPayloads?: ReadonlyMap<string, string | null>;
      expectedPredecessorOperations?: ReadonlyMap<string, string>;
      pendingRemovalIds?: ReadonlySet<string>;
      /** Mirror writes default to raw rows; false would re-enable the age/quarantine filter. */
      preserveExpiredMirrorRows?: boolean;
    } = {},
  ): boolean {
    if (typeof localStorage === 'undefined') return false;
    // Same id-keyed store contract as IndexedDB: a colliding view is never written.
    const collisions = this.getQueueIdCollisions();
    if (collisions.size > 0) {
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
      const nextProof = options.unresolvedIdbFallback === true || existingProof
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
      const previousRaw = verifyRemovalReadback
        ? localStorage.getItem(this.STORAGE_KEY)
        : null;
      localStorage.setItem(this.STORAGE_KEY, json);
      if (verifyRemovalReadback) {
        const readback = this.readLocalStorageEnvelope({ logErrors: false });
        const readbackDigest = readback
          ? this.computeRetryQueueItemDigest(readback.items)
          : null;
        const expectedDigest = this.computeRetryQueueItemDigest(minifiedItems);
        const retainedRemoval = readback !== null
          && this.hasRetainedPendingOwnerRemoval(readback.items, options.pendingRemovalIds);
        if (!readback || readbackDigest !== expectedDigest || retainedRemoval) {
          this.restoreLocalStorageRawValue(previousRaw);
          this.logger.error('RetryQueue localStorage 写后回读不一致，已恢复原镜像', {
            expectedCount: minifiedItems.length,
            readbackCount: readback?.items.length ?? 0,
            retainedRemoval,
          });
          return false;
        }
      }
      this.rememberLocalStorageObservedPreimage(items);
      if ((this.queuePressureReason() ?? '').startsWith('storage_')) {
        this.clearPressureMode();
      }
      return true;
    } catch (e) {
      if (e instanceof RetryQueueStorageIdentityConflictError) {
        this.logger.warn('RetryQueue localStorage merge detected a concurrent queue identity; keeping original evidence', {
          code: 'retry-queue-storage-identity-conflict',
        });
        return false;
      }
      if ((e as Error).name === 'QuotaExceededError') {
        this.enterPressureMode('storage_quota_exceeded');
        this.logger.error('localStorage 配额超限，拒绝淘汰历史写入', {
          queueSize: this.queue.length
        });
        this.toast.error('存储空间不足', '同步队列写入已冻结，请清理浏览器存储后重试');
      } else {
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
    expectedPredecessorOperations?: ReadonlyMap<string, string>,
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
    expectedPredecessorOperations?: ReadonlyMap<string, string>,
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
      if (!stored || stored.operationId === currentOperationId) continue;
      const expected = (expectedPredecessorOperations ?? this.durableOperationByQueueId)
        .get(this.getQueueOperationKey(current as RetryQueueItem));
      if (allowCurrentDurableSupersession && expected === currentOperationId) continue;
      if (!expected || expected !== stored.operationId) {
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

  private getQueueOperationKey(item: RetryQueueItem): string {
    return [
      this.resolveItemOwnerUserId(item),
      item.id,
      item.type,
      item.data.id,
    ].join('\u0000');
  }

  private rememberDurableOperations(items: RetryQueueItem[]): void {
    const next = new Map<string, string>();
    for (const item of items) {
      if (typeof item.operationId === 'string' && item.operationId.length > 0) {
        next.set(this.getQueueOperationKey(item), item.operationId);
      }
    }
    this.durableOperationByQueueId = next;
    const payloads = new Map<string, string | null>();
    for (const item of items) {
      if (typeof item.operationId === 'string' && item.operationId.length > 0) {
        payloads.set(this.getQueueOperationKey(item), this.canonicalRetryQueuePayload(item));
      }
    }
    this.durablePayloadByQueueId = payloads;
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
      expectedPredecessorOperations?: ReadonlyMap<string, string>;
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

  private readLocalStorageEnvelope(
    options: { logErrors?: boolean } = {},
  ): RetryQueueLocalStorageEnvelope | null {
    if (typeof localStorage === 'undefined') return null;
    let parsed: Partial<RetryQueueLocalStorageEnvelope> | null = null;
    try {
      const data = localStorage.getItem(this.STORAGE_KEY);
      if (!data) return null;
      parsed = JSON.parse(data) as Partial<RetryQueueLocalStorageEnvelope>;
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
        if (this.quarantineLegacyRetryItem(safeItem, reason, true)) continue;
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

  private readIdbFallbackEnvelopeSnapshot(): RetryQueueIdbFallbackEnvelopeSnapshot | null {
    const envelope = this.readLocalStorageEnvelope({ logErrors: false });
    const proof = this.parseIdbFallbackProof(envelope?.idbFallbackProof);
    if (!envelope || !proof || proof.ownerUserId !== this.getCurrentOwnerUserId()) return null;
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
    this.replaceIdbFallbackEnvelopeIfCurrent(snapshot, reloadedItems);
  }

  private replaceIdbFallbackEnvelopeIfCurrent(
    snapshot: RetryQueueIdbFallbackEnvelopeSnapshot,
    durableItems: Array<PersistedRetryQueueItem | RetryQueueItem>,
  ): void {
    if (typeof localStorage === 'undefined') return;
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

  private validateStorageQueueIds(items: readonly RetryQueueItem[]): boolean {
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
  ): Promise<boolean> {
    if (!pendingRemovalIds || pendingRemovalIds.size === 0) return true;
    if (!capture.persistedDigest) {
      this.logger.error('RetryQueue IDB 移除写入后缺少持久化摘要，无法完成回读确认', {
        pendingRemovalCount: pendingRemovalIds.size,
      });
      return false;
    }
    const reloadedItems = await this.loadFromIdb(db);
    if (reloadedItems === null) {
      this.logger.error('RetryQueue IDB 移除写入后回读失败', {
        pendingRemovalCount: pendingRemovalIds.size,
      });
      return false;
    }
    if (this.computeRetryQueueItemDigest(reloadedItems) !== capture.persistedDigest) {
      this.logger.error('RetryQueue IDB 移除写入后回读摘要不一致', {
        pendingRemovalCount: pendingRemovalIds.size,
        readbackCount: reloadedItems.length,
      });
      return false;
    }
    if (this.hasRetainedPendingOwnerRemoval(reloadedItems, pendingRemovalIds)) {
      this.logger.error('RetryQueue IDB 回读仍包含当前 owner 的待移除项', {
        pendingRemovalCount: pendingRemovalIds.size,
      });
      return false;
    }
    return true;
  }

  private verifyLocalStorageRemovalReadback(
    pendingRemovalIds?: ReadonlySet<string>,
  ): boolean {
    if (!pendingRemovalIds || pendingRemovalIds.size === 0 || typeof localStorage === 'undefined') {
      return true;
    }
    const envelope = this.readLocalStorageEnvelope({ logErrors: false });
    if (!envelope) return true;
    if (!this.hasRetainedPendingOwnerRemoval(envelope.items, pendingRemovalIds)) return true;
    this.logger.error('RetryQueue localStorage 写后回读仍包含当前 owner 的待移除项', {
      pendingRemovalCount: pendingRemovalIds.size,
      readbackCount: envelope.items.length,
    });
    return false;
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
  ): boolean {
    if (!pendingRemovalIds || pendingRemovalIds.size === 0 || !pendingRemovalIds.has(item.id)) {
      return false;
    }
    const candidate = item as RetryQueueItem;
    if (typeof candidate.sourceUserId !== 'string'
      || candidate.sourceUserId.length === 0
      || candidate.sourceUserId !== this.getCurrentOwnerUserId()
      || this.isRetryQueueItemBlocked(candidate)) {
      return false;
    }
    // `pendingRemovalIds` is also used for affected-row write fences (for example
    // supersession reservations). Only an item that this instance actually marked
    // as locally removed is a deletion readback target.
    return this.isRetryQueueItemLocallyRemoved(candidate);
  }

  private restoreLocalStorageRawValue(raw: string | null): void {
    try {
      if (raw === null) {
        localStorage.removeItem(this.STORAGE_KEY);
      } else {
        localStorage.setItem(this.STORAGE_KEY, raw);
      }
    } catch (error) {
      this.logger.error('RetryQueue localStorage 回读失败后恢复原镜像失败', error);
    }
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
