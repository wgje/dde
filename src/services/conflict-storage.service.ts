import { assertConflictRecordCapacity, ConflictEvidenceCapacityError } from './conflict-storage-capacity.helpers';
import { mergeConflictStorageSources } from './conflict-storage-source-merge.helpers';
import {
  archiveLegacyConflictDigestEvidence,
  collectLegacyConflictDigestArchiveReferences,
  readLegacyConflictDigestEvidenceForProject,
  type LegacyConflictDigestEvidence,
} from './conflict-legacy-digest-archive.helpers';
/**
 * ConflictStorageService - 冲突数据持久化服务
 *
 * 使用 IndexedDB 存储冲突时的完整本地数据，实现"隔离区"概念。
 *
 * 设计原则：
 * - 当冲突发生且无法自动解决时，完整序列化本地脏数据
 * - 即使应用崩溃、网络断开，用户数据都在等待处理
 * - 只存元数据就像只留路标却清理了事故现场 —— 不负责任
 */
import { Injectable, inject, signal, computed, effect } from '@angular/core';
import { mergeDeferredConflictSnapshots, toDeferredConflictSnapshot } from './conflict-storage-evidence.helpers';
import { LoggerService } from './logger.service';
import { AuthService } from './auth.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { AUTH_CONFIG } from '../config/auth.config';
import {
  beginLocalBackupUiRestoreWriter,
  trackLocalBackupUiRestoreWriterPromise,
} from './local-backup-ui-restore-writer-quiescence-tracker';
export {
  LEGACY_UNKNOWN_OWNER_USER_ID,
  type ConflictRecord,
  type OperationConflictRecord,
  type AdvanceProjectConflictLocalHandoffInput,
  type SupersedeStaleProjectConflictLocalHandoffInput,
  type ProjectConflictLocalHandoffMutationResult,
  type ProjectConflictLocalHandoffReservationResult,
  type PersistProjectConflictLocalHandoffRequirementInput,
  type ReserveProjectConflictLocalHandoffInput,
  type VerifyProjectConflictLocalHandoffInput,
  type StoredConflictRecord,
  createProjectConflictRecordFingerprint,
  toStoredConflictRecord,
} from './conflict-storage.helpers';
import {
  CONFLICT_FALLBACK_KEY_PREFIX,
  LEGACY_UNKNOWN_OWNER_USER_ID,
  type ConflictPendingTaskDeleteIntent,
  advanceStoredConflictLocalHandoff,
  supersedeStaleStoredConflictLocalHandoff,
  deleteCompletedStoredConflictLocalHandoff,
  compactLegacyConflictDigestEvidence,
  createProjectConflictRecordFingerprint,
  getConflictFallbackKey,
  getScopedConflictId,
  isConflictRecordVisible,
  mergeConflictOperationEvidence,
  mergeConflictRecords,
  persistStoredConflictLocalHandoffRequirement,
  planLegacyConflictDigestCompaction,
  reserveStoredConflictLocalHandoff,
  resolveConflictOwnerUserId,
  toStoredConflictRecord,
  type ConflictRecord,
  type AdvanceProjectConflictLocalHandoffInput,
  type SupersedeStaleProjectConflictLocalHandoffInput,
  type ProjectConflictLocalHandoffMutationResult,
  type ProjectConflictLocalHandoffReservationResult,
  type PersistProjectConflictLocalHandoffRequirementInput,
  type ReserveProjectConflictLocalHandoffInput,
  type StoredConflictRecord,
  type VerifyProjectConflictLocalHandoffInput,
  verifyStoredConflictLocalHandoffReservation,
} from './conflict-storage.helpers';
import {
  countConflictFallbackForOwner,
  getAllVisibleConflictFallbackRecords,
  getConflictFallbackStorage,
  ConflictFallbackStorageUnavailableError,
  getConflictFallbackKeysForOwner,
  hasConflictFallbackForOwner,
  listConflictFallbackKeys,
} from './conflict-storage-fallback.helpers';
import {
  createConflictObjectStore,
  ensureConflictIndexes,
  migrateConflictObjectStore,
} from './conflict-storage-schema.helpers';

const DB_NAME = 'nanoflow-conflicts';
const DB_VERSION = 2;
const STORE_NAME = 'conflicts';

export interface ConflictStorageMutationOptions {
  restoreWriterContinuation?: boolean;
  /** Explicit patch saves may preserve pending deletes they do not own; full captures replace the intent. */
  pendingTaskDeleteIntent?: ConflictPendingTaskDeleteIntent;
}

interface ConflictDeleteOptions extends ConflictStorageMutationOptions {
  /**
   * The exact conflict last shown to the user. When supplied, the record is
   * compared with the durable state inside the same IndexedDB transaction and
   * newer evidence is retained.
   */
  expectedRecord?: ConflictRecord;
}


/** 只读导出读取结果：绝不包含 promotion 或合并后的断言记录。 */
export type ConflictEvidenceReadResult =
  | { status: 'captured'; indexedDb: ConflictRecord | null; fallback: ConflictRecord | null }
  | {
    status: 'owner-changed' | 'fence-changed' | 'not-found' | 'db-missing' | 'storage-failed'
      | 'fallback-ambiguous';
  };

/** Scoped and legacy fallbacks both hold this owner's data and cannot share one slot. */
class ConflictEvidenceFallbackAmbiguityError extends Error {
  constructor(readonly kind: 'scoped-owner-mismatch' | 'scoped-legacy-differ') {
    super(kind);
    this.name = 'ConflictEvidenceFallbackAmbiguityError';
  }
}

class LegacyConflictDigestArchiveMissError extends Error {
  constructor(readonly missingCount: number) {
    super(`legacy conflict digest archive incomplete (${missingCount})`);
    this.name = 'LegacyConflictDigestArchiveMissError';
  }
}

interface ConflictCommitLegacyArchive {
  knownKeys: ReadonlySet<string>;
  archivedAt: string;
}

/** IDB 库存在性：只有列举成功且缺失才算 absent；失败为 unknown。 */
async function databasePresence(
  factory: IDBFactory,
  name: string,
): Promise<'present' | 'absent' | 'unknown'> {
  if (typeof factory?.databases !== 'function') return 'unknown';
  try {
    const databases = await factory.databases();
    return databases.some(database => database.name === name) ? 'present' : 'absent';
  } catch {
    return 'unknown';
  }
}
@Injectable({
  providedIn: 'root'
})
export class ConflictStorageService {
  private readonly loggerService = inject(LoggerService);
  private readonly logger = this.loggerService.category('ConflictStorage');
  private readonly authService = inject(AuthService);
  private readonly sentryLazyLoader = inject(SentryLazyLoaderService, { optional: true });
  private readonly reportedPersistenceFailures = new Map<string, number>();
  private static readonly PERSISTENCE_FAILURE_REPORT_COOLDOWN_MS = 60_000;
  private db: IDBDatabase | null = null;
  private dbPromise: Promise<IDBDatabase> | null = null;

  /**
   * 冲突数量信号
   * 用于在 UI 中显示冲突红点提示
   */
  private _conflictCount = signal(0);

  /** Monotonic publication guard: only the newest captured owner/fence may publish. */
  private conflictCountRefreshGeneration = 0;

  /** 冲突数量（响应式） */
  readonly conflictCount = this._conflictCount.asReadonly();

  /** 是否有未处理的冲突 */
  readonly hasUnresolvedConflicts = computed(() => this._conflictCount() > 0);

  constructor() {
    // 初始化时加载冲突数量
    this.refreshConflictCount();

    /**
     * 2026-05-15 修复：原构造里只调一次 refreshConflictCount，登出再换号登录后
     * `getCurrentOwnerUserId()` 变了，但 signal 仍是上一个账号的数。
     * 跟随 `currentUserId` 变化重新计数，避免侧边栏卡死在前一账号的"X 个冲突待处理"。
     *
     * 用 try/catch 包裹：单元测试用 bare `Injector.create()` 没有 ChangeDetectionScheduler，
     * 直接调 effect() 会抛 NullInjectorError。生产/TestBed 中正常生效。
     */
    try {
      let lastOwner: string | null = this.authService.currentUserId();
      effect(() => {
        const next = this.authService.currentUserId();
        if (next !== lastOwner) {
          lastOwner = next;
          void this.refreshConflictCount();
        }
      });
    } catch (e) {
      this.logger.debug('Auth 切换 effect 注册失败（通常在测试 bare injector 环境）', e);
    }
  }

  /**
   * 刷新冲突计数
   * 应在保存/删除冲突后调用
   */
  async refreshConflictCount(): Promise<void> {
    const generation = ++this.conflictCountRefreshGeneration;
    const ownerUserId = this.getCurrentOwnerUserId();
    let authFence: string;
    try {
      authFence = this.authService.captureAuthIdentityFence();
    } catch {
      return;
    }
    try {
      const count = await this.getConflictCount();
      if (generation !== this.conflictCountRefreshGeneration
        || this.getCurrentOwnerUserId() !== ownerUserId
        || this.authService.captureAuthIdentityFence() !== authFence) return;
      this._conflictCount.set(count);
    } catch (e) {
      this.logger.warn('刷新冲突计数失败', e);
    }
  }

  /**
   * 获取冲突数量
   */
  async getConflictCount(): Promise<number> {
    try {
      const conflicts = await this.getAllConflicts();
      return conflicts.length;
    } catch (e) {
      this.logger.debug('IndexedDB 不可用（getConflictCount），降级到 localStorage', { error: e });
      // 检查 localStorage 降级
      return this.countLocalStorageFallback();
    }
  }

  /**
   * 初始化数据库连接
   * 使用懒加载，首次调用时才创建连接
   */
  private async getDb(): Promise<IDBDatabase> {
    if (this.db) return this.db;

    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = this.openConflictDb();

    return this.dbPromise;
  }

  private openConflictDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB 不可用'));
        return;
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () => {
        this.logger.error('打开 IndexedDB 失败', request.error);
        reject(request.error);
      };
      request.onsuccess = () => {
        this.db = request.result;
        this.logger.info('IndexedDB 连接成功');
        resolve(this.db);
      };
      request.onupgradeneeded = (event) => this.upgradeConflictDb(request, event);
    });
  }

  private upgradeConflictDb(request: IDBOpenDBRequest, event: IDBVersionChangeEvent): void {
    const db = request.result;
    const transaction = request.transaction;
    if (!transaction) {
      return;
    }

    if (!db.objectStoreNames.contains(STORE_NAME)) {
      createConflictObjectStore(db, STORE_NAME);
      this.logger.info('创建 conflicts 存储');
      return;
    }

    const existingStore = transaction.objectStore(STORE_NAME);
    if (event.oldVersion < 2 || existingStore.keyPath !== 'scopedId') {
      migrateConflictObjectStore({
        db,
        existingStore,
        logger: this.logger,
        storeName: STORE_NAME,
      });
      return;
    }

    ensureConflictIndexes(existingStore);
  }

  /**
   * 保存冲突数据到隔离区
   *
   * 当检测到冲突时调用，完整保存本地数据
   * 这样即使用户下周才处理，数据也完好无损
   */
  async saveConflict(
    record: ConflictRecord,
    options: ConflictStorageMutationOptions = {},
  ): Promise<boolean> {
    const ownerUserId = record.ownerUserId ?? this.getCurrentOwnerUserId();
    return this.runConflictWriter(
      ownerUserId,
      () => this.saveConflictUntracked(record, options),
      options.restoreWriterContinuation === true,
    );
  }

  private async saveConflictUntracked(
    record: ConflictRecord,
    options: ConflictStorageMutationOptions = {},
  ): Promise<boolean> {
    const ownerUserId = record.ownerUserId ?? this.getCurrentOwnerUserId();
    const archivedAt = new Date().toISOString();
    let existingRecord: StoredConflictRecord | null = null;
    let fallbackRecord: ConflictRecord | null = null;
    let incomingRecord: ConflictRecord = record;
    let legacyDigestCompactionApplied = false;

    try {
      const db = await this.getDb();
      existingRecord = await this.readStoredConflictRecord(db, record.projectId, ownerUserId);
      fallbackRecord = this.fallbackLoadFromLocalStorage(record.projectId, ownerUserId, {
        bypassVisibility: true,
      });
      const prepared = await this.prepareLegacyConflictDigestRecords(
        [existingRecord, fallbackRecord, incomingRecord],
        archivedAt,
      );
      if (!prepared.ok) return false;
      legacyDigestCompactionApplied = prepared.knownKeys.size > 0;
      existingRecord = prepared.records[0] as StoredConflictRecord | null;
      fallbackRecord = prepared.records[1] as ConflictRecord | null;
      incomingRecord = prepared.records[2] as ConflictRecord;

      const recoveredRecord = this.mergeConflictStorageSources(existingRecord, fallbackRecord);
      const mergedRecord = mergeConflictOperationEvidence(
        mergeConflictRecords(recoveredRecord, {
          ...incomingRecord,
          ownerUserId,
        }, options),
        existingRecord,
        fallbackRecord,
        incomingRecord,
      );
      assertConflictRecordCapacity(mergedRecord);
      const scopedRecord = toStoredConflictRecord(mergedRecord, ownerUserId);
      const committed = await this.commitConflictRecord(
        db,
        scopedRecord,
        ownerUserId,
        options,
        { knownKeys: prepared.knownKeys, archivedAt },
      );

      if (!committed) {
        throw new Error('保存冲突数据事务未提交');
      }

      return true;
    } catch (e) {
      if (e instanceof ConflictEvidenceCapacityError) {
        this.logger.warn('冲突证据达到容量预算，保留已有证据和原待同步动作，请导出安全包', {
          projectId: record.projectId, ownerUserId, byteLength: e.byteLength,
        });
        this.reportPersistenceFailure(
          'capacity',
          record.projectId,
          { byteLength: e.byteLength, legacyCompacted: legacyDigestCompactionApplied },
        );
        return false;
      }
      if (e instanceof LegacyConflictDigestArchiveMissError) {
        this.logger.warn('冲突事务前像包含尚未归档的旧摘要，保留原记录等待下一轮迁移', {
          projectId: record.projectId, ownerUserId, missingCount: e.missingCount,
        });
        this.reportPersistenceFailure(
          'legacy-digest-archive',
          record.projectId,
          { missingCount: e.missingCount },
        );
        return false;
      }
      this.logger.error('保存冲突数据时发生异常', e);
      fallbackRecord = this.fallbackLoadFromLocalStorage(record.projectId, ownerUserId, {
        bypassVisibility: true,
      }) ?? fallbackRecord;
      const prepared = await this.prepareLegacyConflictDigestRecords(
        [existingRecord, fallbackRecord, incomingRecord],
        archivedAt,
      );
      if (!prepared.ok) return false;
      existingRecord = prepared.records[0] as StoredConflictRecord | null;
      fallbackRecord = prepared.records[1] as ConflictRecord | null;
      incomingRecord = prepared.records[2] as ConflictRecord;
      const recoveredRecord = this.mergeConflictStorageSources(existingRecord, fallbackRecord);
      const mergedRecord = mergeConflictOperationEvidence(
        mergeConflictRecords(recoveredRecord, {
          ...incomingRecord,
          ownerUserId,
        }, options),
        existingRecord,
        fallbackRecord,
        incomingRecord,
      );
      // Capacity backpressure must not be bypassed by writing a second full mirror.
      try { assertConflictRecordCapacity(mergedRecord); } catch { return false; }
      return this.fallbackSaveToLocalStorage(mergedRecord);
    }
  }

  /** Read-only cloud verification may replace a baseline, never a decision or the local draft. */
  async refreshConflictRemoteSnapshot(
    expected: ConflictRecord, remote: NonNullable<ConflictRecord['remoteProject']>, isCurrent: () => boolean,
  ): Promise<boolean> {
    const owner = expected.ownerUserId;
    if (!owner || owner !== this.getCurrentOwnerUserId() || expected.projectId !== remote.id
      || expected.localHandoff || expected.acknowledged || !isCurrent()) return false;
    const fingerprint = createProjectConflictRecordFingerprint(expected);
    return this.runConflictWriter(owner, async () => {
      const db = await this.getDb();
      if (!isCurrent()) return false;
      return new Promise<boolean>(resolve => {
        const tx = db.transaction([STORE_NAME], 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        let written = false;
        tx.oncomplete = () => resolve(written);
        tx.onabort = tx.onerror = () => resolve(false);
        const read = store.get(getScopedConflictId(remote.id, owner));
        read.onsuccess = () => {
          try {
            const current: StoredConflictRecord | undefined = read.result;
            // An independent fallback cannot be compared and swapped in this transaction.
            if (!current || current.ownerUserId !== owner || current.localHandoff || current.acknowledged
              || !isCurrent() || owner !== this.getCurrentOwnerUserId()
              || this.readRawFallbackConflictRecord(remote.id, owner)
              || createProjectConflictRecordFingerprint(current) !== fingerprint) return;
            const next = { ...current, remoteProject: remote, remoteVersion: remote.version, remoteSnapshotFresh: true };
            const previous = toDeferredConflictSnapshot(next, current);
            if (previous) next.historicalConflictSnapshots = mergeDeferredConflictSnapshots(
              current.historicalConflictSnapshots, previous,
            );
            assertConflictRecordCapacity(next);
            store.put(next).onsuccess = () => { written = true; };
          } catch {
            tx.abort();
          }
        };
      });
    });
  }

  async reserveProjectConflictLocalHandoff(
    input: ReserveProjectConflictLocalHandoffInput,
  ): Promise<ProjectConflictLocalHandoffReservationResult> {
    return this.runConflictWriter(input.ownerUserId, () => (
      this.reserveProjectConflictLocalHandoffUntracked(input)
    ));
  }

  private async reserveProjectConflictLocalHandoffUntracked(
    input: ReserveProjectConflictLocalHandoffInput,
  ): Promise<ProjectConflictLocalHandoffReservationResult> {
    try {
      return await reserveStoredConflictLocalHandoff(
        await this.getDb(), STORE_NAME, input,
      );
    } catch (error) {
      this.logger.error('预留冲突本地交接失败', error);
      return { status: 'storage-failed' };
    }
  }

  async persistProjectConflictLocalHandoffRequirement(
    input: PersistProjectConflictLocalHandoffRequirementInput,
  ): Promise<ProjectConflictLocalHandoffMutationResult> {
    return this.runConflictWriter(input.ownerUserId, () => (
      this.persistProjectConflictLocalHandoffRequirementUntracked(input)
    ));
  }

  private async persistProjectConflictLocalHandoffRequirementUntracked(
    input: PersistProjectConflictLocalHandoffRequirementInput,
  ): Promise<ProjectConflictLocalHandoffMutationResult> {
    try {
      return await persistStoredConflictLocalHandoffRequirement(
        await this.getDb(), STORE_NAME, input,
      );
    } catch (error) {
      this.logger.error('持久化冲突本地交接要求失败', error);
      return { status: 'storage-failed' };
    }
  }

  async verifyProjectConflictLocalHandoffReservation(
    input: VerifyProjectConflictLocalHandoffInput,
  ): Promise<ProjectConflictLocalHandoffMutationResult> {
    try {
      return await verifyStoredConflictLocalHandoffReservation(await this.getDb(), STORE_NAME, input);
    } catch {
      return { status: 'storage-failed' };
    }
  }

  async advanceProjectConflictLocalHandoff(
    input: AdvanceProjectConflictLocalHandoffInput,
  ): Promise<ProjectConflictLocalHandoffMutationResult> {
    return this.runConflictWriter(input.ownerUserId, () => (
      this.advanceProjectConflictLocalHandoffUntracked(input)
    ));
  }

  private async advanceProjectConflictLocalHandoffUntracked(
    input: AdvanceProjectConflictLocalHandoffInput,
  ): Promise<ProjectConflictLocalHandoffMutationResult> {
    try {
      return await advanceStoredConflictLocalHandoff(await this.getDb(), STORE_NAME, input);
    } catch {
      return { status: 'storage-failed' };
    }
  }

  async supersedeStaleProjectConflictLocalHandoff(
    input: SupersedeStaleProjectConflictLocalHandoffInput,
  ): Promise<ProjectConflictLocalHandoffMutationResult> {
    return this.runConflictWriter(input.ownerUserId, async () => {
      try {
        return await supersedeStaleStoredConflictLocalHandoff(await this.getDb(), STORE_NAME, input);
      } catch {
        return { status: 'storage-failed' };
      }
    });
  }
  async deleteCompletedProjectConflictLocalHandoff(
    input: VerifyProjectConflictLocalHandoffInput,
  ): Promise<ProjectConflictLocalHandoffMutationResult> {
    return this.runConflictWriter(input.ownerUserId, () => (
      this.deleteCompletedProjectConflictLocalHandoffUntracked(input)
    ));
  }

  private async deleteCompletedProjectConflictLocalHandoffUntracked(
    input: VerifyProjectConflictLocalHandoffInput,
  ): Promise<ProjectConflictLocalHandoffMutationResult> {
    try {
      const db = await this.getDb();
      const result = await deleteCompletedStoredConflictLocalHandoff(db, STORE_NAME, input);
      if (result.status !== 'committed') return result;
      // Retirement receipts remain durable/exportable but are excluded from pending views.
      void this.refreshConflictCount();
      return result;
    } catch {
      return { status: 'storage-failed' };
    }
  }


  private mergeConflictStorageSources(
    indexedRecord: ConflictRecord | null,
    fallbackRecord: ConflictRecord | null,
  ): ConflictRecord | null {
    return mergeConflictStorageSources(indexedRecord, fallbackRecord);
  }

  private readStoredConflictRecord(
    db: IDBDatabase,
    projectId: string,
    ownerUserId: string,
  ): Promise<StoredConflictRecord | null> {
    return new Promise<StoredConflictRecord | null>((resolve) => {
      let request: IDBRequest<unknown>;
      try {
        const transaction = db.transaction([STORE_NAME], 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        if (typeof store.get !== 'function') {
          resolve(null);
          return;
        }
        request = store.get(this.getScopedId(projectId, ownerUserId));
      } catch {
        resolve(null);
        return;
      }

      request.onsuccess = () => {
        resolve((request.result as StoredConflictRecord | null) ?? null);
      };

      request.onerror = () => {
        this.logger.warn('读取待合并冲突数据失败，将以当前冲突记录继续保存', request.error);
        resolve(null);
      };
    });
  }

  private async prepareLegacyConflictDigestRecords(
    records: Array<ConflictRecord | StoredConflictRecord | null | undefined>,
    archivedAt: string,
  ): Promise<{
    ok: boolean;
    records: Array<ConflictRecord | StoredConflictRecord | null | undefined>;
    knownKeys: Set<string>;
  }> {
    const plans = records.map(record => record
      ? planLegacyConflictDigestCompaction(
          record,
          record.ownerUserId ?? this.getCurrentOwnerUserId(),
          archivedAt,
        )
      : null);
    const invalidCount = plans.reduce(
      (count, plan) => count + (plan?.invalidEntries.length ?? 0),
      0,
    );
    if (invalidCount > 0) {
      this.logger.warn('旧冲突摘要归档校验失败，保留原始记录并拒绝写入', { invalidCount });
      this.reportPersistenceFailure(
        'legacy-digest-archive',
        records.find(record => record?.projectId)?.projectId ?? 'unknown',
        { invalidCount },
      );
      return { ok: false, records, knownKeys: new Set() };
    }

    const entries = new Map<string, LegacyConflictDigestEvidence>();
    for (const plan of plans) {
      for (const entry of plan?.archiveEntries ?? []) {
        entries.set(`${entry.kind}:${entry.digest}`, entry);
      }
    }
    const uniqueEntries = Array.from(entries.values());
    if (uniqueEntries.length > 0
      && !await archiveLegacyConflictDigestEvidence(uniqueEntries)) {
      this.logger.warn('旧冲突摘要归档失败，保留原始记录并拒绝写入', {
        entryCount: uniqueEntries.length,
      });
      this.reportPersistenceFailure(
        'legacy-digest-archive',
        records.find(record => record?.projectId)?.projectId ?? 'unknown',
        { entryCount: uniqueEntries.length },
      );
      return { ok: false, records, knownKeys: new Set() };
    }

    return {
      ok: true,
      records: plans.map((plan, index) => plan ? plan.record : records[index]),
      knownKeys: new Set(uniqueEntries.map(entry => `${entry.kind}:${entry.digest}`)),
    };
  }

  private reportPersistenceFailure(
    failureClass: 'capacity' | 'legacy-digest-archive',
    projectId: string,
    details: Record<string, unknown>,
  ): void {
    const now = Date.now();
    const key = `${failureClass}:${projectId}`;
    const last = this.reportedPersistenceFailures.get(key) ?? 0;
    if (now - last < ConflictStorageService.PERSISTENCE_FAILURE_REPORT_COOLDOWN_MS) return;
    if (this.reportedPersistenceFailures.size > 1000) {
      for (const [entryKey, reportedAt] of this.reportedPersistenceFailures) {
        if (now - reportedAt >= ConflictStorageService.PERSISTENCE_FAILURE_REPORT_COOLDOWN_MS) {
          this.reportedPersistenceFailures.delete(entryKey);
        }
      }
    }
    this.reportedPersistenceFailures.set(key, now);
    try {
      this.sentryLazyLoader?.captureMessage('conflict_storage_failure', {
        level: 'warning',
        tags: { operation: 'conflictStorage', failureClass },
        extra: details,
      });
    } catch {
      // Observability must never block conflict persistence.
    }
  }

  private async attachLegacyConflictDigestEvidence(record: ConflictRecord): Promise<ConflictRecord> {
    if (record.legacyDigestEvidence && record.legacyDigestEvidence.length > 0) return record;
    if (!record.ownerUserId || collectLegacyConflictDigestArchiveReferences(record).length === 0) {
      return record;
    }
    const evidence = await readLegacyConflictDigestEvidenceForProject(record.ownerUserId, record.projectId);
    if (evidence === null) {
      throw new Error('旧冲突摘要归档读取失败');
    }
    return evidence.length > 0 ? { ...record, legacyDigestEvidence: evidence } : record;
  }

  private commitConflictRecord(
    db: IDBDatabase,
    scopedRecord: StoredConflictRecord,
    ownerUserId: string,
    options: ConflictStorageMutationOptions = {},
    legacyArchive: ConflictCommitLegacyArchive = {
      knownKeys: new Set(),
      archivedAt: new Date().toISOString(),
    },
  ): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const transaction = db.transaction([STORE_NAME], 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      let requestCompleted = false;
      // The earlier read is only a candidate preimage. Another tab/save may
      // have committed evidence or advanced a handoff while it was being merged.
      // Re-read and merge under this SAME readwrite transaction before put.
      const readRequest = store.get(scopedRecord.scopedId);
      readRequest.onsuccess = () => {
        try {
          const current = readRequest.result as StoredConflictRecord | undefined;
          let compactedCurrent = current;
          if (current) {
            const compacted = compactLegacyConflictDigestEvidence(
              current,
              legacyArchive.knownKeys,
              legacyArchive.archivedAt,
            );
            if (compacted.missingKeys.length > 0) {
              throw new LegacyConflictDigestArchiveMissError(compacted.missingKeys.length);
            }
            compactedCurrent = toStoredConflictRecord(compacted.record, ownerUserId);
          }
          const next = toStoredConflictRecord(mergeConflictOperationEvidence(
            mergeConflictRecords(compactedCurrent, scopedRecord, options),
            compactedCurrent,
            scopedRecord,
          ), ownerUserId);
          assertConflictRecordCapacity(next);
          const request = store.put(next);
          request.onsuccess = () => { requestCompleted = true; };
          request.onerror = () => {
            this.logger.error('保存冲突数据失败', request.error);
            resolve(false);
          };
        } catch (error) {
          this.logger.error('合并冲突数据失败，保留原事务状态', error);
          if (error instanceof ConflictEvidenceCapacityError
            || error instanceof LegacyConflictDigestArchiveMissError) reject(error);
          transaction.abort();
        }
      };
      readRequest.onerror = () => {
        this.logger.error('读取冲突事务前像失败', readRequest.error);
        transaction.abort();
      };
      transaction.oncomplete = () => {
        this.completeConflictTransaction({
          ownerUserId,
          requestCompleted,
          resolve,
          scopedRecord,
        });
      };
      transaction.onerror = () => {
        this.logger.error('保存冲突数据事务失败', transaction.error);
        resolve(false);
      };
      transaction.onabort = () => {
        this.logger.error('保存冲突数据事务中止', transaction.error);
        resolve(false);
      };
    });
  }

  private completeConflictTransaction(options: {
    ownerUserId: string;
    requestCompleted: boolean;
    resolve: (value: boolean) => void;
    scopedRecord: StoredConflictRecord;
  }): void {
    const { ownerUserId, requestCompleted, resolve, scopedRecord } = options;

    if (!requestCompleted) {
      resolve(false);
      return;
    }

    this.logger.info('冲突数据已保存到隔离区', {
      projectId: scopedRecord.projectId,
      ownerUserId,
      localVersion: scopedRecord.localVersion,
      taskCount: scopedRecord.localProject.tasks.length,
    });
    void this.refreshConflictCount();
    resolve(true);
  }

  /**
   * 获取指定项目的冲突数据
   */
  async getConflict(projectId: string, options: { includeResolved?: boolean; requireCompleteRead?: boolean } = {}): Promise<ConflictRecord | null> {
    try {
      const db = await this.getDb();

      const indexedRecord = await new Promise<StoredConflictRecord | null>((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME], 'readonly');
        transaction.onabort = () => reject(transaction.error ?? new Error('Conflict read aborted'));
        transaction.onerror = () => reject(transaction.error ?? new Error('Conflict read failed'));
        const store = transaction.objectStore(STORE_NAME);

        const request = store.get(this.getScopedId(projectId));

        request.onsuccess = () => {
          resolve((request.result as StoredConflictRecord | null) ?? null);
        };

        request.onerror = () => {
          this.logger.error('读取冲突数据失败', request.error);
          reject(request.error);
        };
      });

      const fallbackRecord = options.requireCompleteRead
        ? this.readRawFallbackConflictRecord(projectId, this.getCurrentOwnerUserId())
        : this.fallbackLoadFromLocalStorage(projectId);
      const visibleIndexedRecord = this.isRecordVisible(indexedRecord) ? indexedRecord : null;
      let mergedRecord = this.mergeConflictStorageSources(visibleIndexedRecord, fallbackRecord);

      if (mergedRecord && fallbackRecord) {
        const promoted = await this.promoteFallbackRecordToIndexedDb(db, mergedRecord);
        if (promoted !== null) {
          // Promotion may have raced with settlement. Project its durable result,
          // not the pre-transaction snapshot that could still contain a handoff.
          const current = await this.readStoredConflictRecord(db, projectId, this.getCurrentOwnerUserId());
          mergedRecord = this.mergeConflictStorageSources(current, promoted ?? mergedRecord);
        }
      }

      return mergedRecord?.acknowledged && !options.includeResolved ? null : mergedRecord;
    } catch (e) {
      this.logger.error('读取冲突数据时发生异常', e);
      if (options.requireCompleteRead) throw e;
      // 降级：尝试从 localStorage 读取
      const fallback = this.fallbackLoadFromLocalStorage(projectId);
      return fallback?.acknowledged && !options.includeResolved ? null : fallback;
    }
  }

  /**
   * 只读导出：分别读取精确的 IDB 与 fallback 原件，绝不做 fallback promotion。
   *
   * - 数据库不存在时返回 `db-missing`，不打开（打开会创建库）。
   * - 只使用 readonly 事务；不 put/delete/clear，不刷新计数。
   * - 两侧都存在但内容不同时不合并，交给上层标记 storage-ambiguous 并保留两份。
   */
  async readConflictEvidenceForExport(
    projectId: string,
    expected: { ownerUserId: string; authFence: string },
  ): Promise<ConflictEvidenceReadResult> {
    const fenceCurrent = (): boolean => {
      try {
        return this.getCurrentOwnerUserId() === expected.ownerUserId
          && this.authService.captureAuthIdentityFence() === expected.authFence;
      } catch {
        return false;
      }
    };
    if (!fenceCurrent()) return { status: 'owner-changed' };

    let indexedDb: ConflictRecord | null = null;
    const presence = await databasePresence(indexedDB, DB_NAME);
    if (presence === 'unknown') return { status: 'storage-failed' };
    if (presence === 'present') {
      const read = await this.readRawIndexedConflictRecord(projectId, expected.ownerUserId);
      if (read.status !== 'captured') return read.status === 'db-missing'
        ? { status: 'not-found' } : read;
      indexedDb = read.record;
    }
    if (!fenceCurrent()) return { status: 'owner-changed' };

    let fallback: ConflictRecord | null;
    try {
      fallback = this.readRawFallbackConflictRecord(projectId, expected.ownerUserId);
    } catch (error) {
      if (error instanceof ConflictEvidenceFallbackAmbiguityError) {
        return { status: 'fallback-ambiguous' };
      }
      // Corrupt/blocked fallback must fail closed instead of aborting the export.
      return { status: 'storage-failed' };
    }
    if (!fenceCurrent()) return { status: 'owner-changed' };
    if (!indexedDb && !fallback) return { status: 'not-found' };
    try {
      if (indexedDb) indexedDb = await this.attachLegacyConflictDigestEvidence(indexedDb);
      if (fallback) fallback = await this.attachLegacyConflictDigestEvidence(fallback);
    } catch {
      return { status: 'storage-failed' };
    }
    if (!fenceCurrent()) return { status: 'owner-changed' };
    return { status: 'captured', indexedDb, fallback };
  }

  private readRawIndexedConflictRecord(
    projectId: string,
    ownerUserId: string,
  ): Promise<{ status: 'captured'; record: ConflictRecord | null }
    | { status: 'db-missing' | 'storage-failed' }> {
    return new Promise(resolve => {
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch {
        resolve({ status: 'storage-failed' });
        return;
      }
      // 只读语义：即使库缺失，也不得借本次打开触发 upgrade/建库。
      request.onupgradeneeded = () => {
        try { request.transaction?.abort(); } catch { /* nothing to abort */ }
        resolve({ status: 'db-missing' });
      };
      request.onerror = () => resolve({ status: 'storage-failed' });
      request.onblocked = () => resolve({ status: 'storage-failed' });
      request.onsuccess = () => {
        const opened = request.result;
        let settled = false;
        const finish = (result: { status: 'captured'; record: ConflictRecord | null } | { status: 'storage-failed' }): void => {
          if (settled) return;
          settled = true;
          try { opened.close(); } catch { /* close is best-effort for a readonly snapshot */ }
          resolve(result);
        };
        try {
          const transaction = opened.transaction([STORE_NAME], 'readonly');
          const store = transaction.objectStore(STORE_NAME);
          const getRequest = store.get(getScopedConflictId(projectId, ownerUserId));
          transaction.onabort = () => finish({ status: 'storage-failed' });
          transaction.onerror = () => finish({ status: 'storage-failed' });
          getRequest.onerror = () => finish({ status: 'storage-failed' });
          getRequest.onsuccess = () => {
            const stored = (getRequest.result as StoredConflictRecord | null) ?? null;
            finish({ status: 'captured', record: stored ?? null });
          };
        } catch {
          finish({ status: 'storage-failed' });
        }
      };
    });
  }

  /**
   * Read-only fallback probe. Throws on unavailable storage or corrupt JSON so the
   * caller can return `storage-failed` without deleting or rewriting the bytes.
   *
   * Scoped key first. The legacy unscoped key is only collected when the record
   * itself names exactly the requested owner; ambiguous or foreign legacy data is
   * left untouched and never rebound to the current owner.
   */
  private readRawFallbackConflictRecord(projectId: string, ownerUserId: string): ConflictRecord | null {
    const storage = getConflictFallbackStorage();
    const scopedRaw = storage.getItem(this.getFallbackKey(projectId, ownerUserId));
    const legacyRaw = storage.getItem(`${CONFLICT_FALLBACK_KEY_PREFIX}${projectId}`);

    const scoped = scopedRaw === null ? null : this.parseFallbackConflict(scopedRaw, ownerUserId);
    if (scopedRaw !== null && scoped === null) {
      // A key scoped to this owner must not hide a record that names another owner.
      throw new ConflictEvidenceFallbackAmbiguityError('scoped-owner-mismatch');
    }

    // Foreign or ownerless legacy data is rejected (null), never rebound or deleted.
    const legacy = legacyRaw === null ? null : this.parseFallbackConflict(legacyRaw, ownerUserId);
    if (scoped && legacy
      && createProjectConflictRecordFingerprint(scoped) !== createProjectConflictRecordFingerprint(legacy)) {
      // Two owner-matching fallbacks cannot share the single fallback slot.
      throw new ConflictEvidenceFallbackAmbiguityError('scoped-legacy-differ');
    }
    return scoped ?? legacy;
  }

  private parseFallbackConflict(raw: string, ownerUserId: string): ConflictRecord | null {
    const parsed = JSON.parse(raw) as ConflictRecord;
    // 只读 owner 校验；不调用 isRecordVisible（那里绑定“当前” owner）。
    return resolveConflictOwnerUserId(parsed) === ownerUserId ? parsed : null;
  }

  /**
   * 获取所有待处理的冲突
   */
  async getAllConflicts(options: {
    includeResolved?: boolean;
    requireCompleteRead?: boolean;
    includeLegacyDigestEvidence?: boolean;
  } = {}): Promise<ConflictRecord[]> {
    try {
      const db = await this.getDb();

      const indexedRecords = await new Promise<StoredConflictRecord[]>((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME], 'readonly');
        transaction.onabort = () => reject(transaction.error ?? new Error('Conflict list read aborted'));
        transaction.onerror = () => reject(transaction.error ?? new Error('Conflict list read failed'));
        const store = transaction.objectStore(STORE_NAME);
        const ownerIndex = store.index('ownerUserId');
        const request = ownerIndex.getAll(this.getCurrentOwnerUserId());

        request.onsuccess = () => {
          const records = (request.result || []) as StoredConflictRecord[];
          resolve(records.filter(record => this.isRecordVisible(record)));
        };

        request.onerror = () => {
          this.logger.error('读取所有冲突数据失败', request.error);
          reject(request.error);
        };
      });

      const mergedRecords = new Map<string, ConflictRecord>();
      indexedRecords.forEach(record => {
        mergedRecords.set(record.projectId, record);
      });

      const fallbackRecords = this.getAllLocalStorageFallback();
      const fallbackRecordsToPromote: ConflictRecord[] = [];
      fallbackRecords.forEach(record => {
        const existing = mergedRecords.get(record.projectId) ?? null;
        const mergedRecord = this.mergeConflictStorageSources(existing, record);
        if (mergedRecord) {
          mergedRecords.set(record.projectId, mergedRecord);
          fallbackRecordsToPromote.push(mergedRecord);
        }
      });

      if (fallbackRecordsToPromote.length > 0) {
        await Promise.all(
          fallbackRecordsToPromote.map(async record => {
            const promoted = await this.promoteFallbackRecordToIndexedDb(db, record);
            if (promoted === null) return;
            const current = await this.readStoredConflictRecord(
              db, record.projectId, this.getCurrentOwnerUserId(),
            );
            const merged = this.mergeConflictStorageSources(current, promoted ?? record);
            if (merged) mergedRecords.set(record.projectId, merged);
          })
        );
      }

      const records = Array.from(mergedRecords.values())
        .filter(record => options.includeResolved || !record.acknowledged);
      if (!options.includeLegacyDigestEvidence) return records;
      return await Promise.all(records.map(record => this.attachLegacyConflictDigestEvidence(record)));
    } catch (e) {
      this.logger.error('读取所有冲突数据时发生异常', e);
      if (options.requireCompleteRead) throw e;
      const fallbackRecords = this.getAllLocalStorageFallback()
        .filter(record => options.includeResolved || !record.acknowledged);
      if (!options.includeLegacyDigestEvidence) return fallbackRecords;
      return await Promise.all(
        fallbackRecords.map(record => this.attachLegacyConflictDigestEvidence(record)),
      );
    }
  }

  /**
   * 冲突解决后删除记录
   */
  async deleteConflict(
    projectId: string,
    ownerUserId?: string | null,
    options: ConflictDeleteOptions = {},
  ): Promise<boolean> {
    const writerOwnerUserId = ownerUserId ?? this.getCurrentOwnerUserId();
    return this.runConflictWriter(
      writerOwnerUserId,
      () => this.deleteConflictUntracked(projectId, ownerUserId, options.expectedRecord),
      options.restoreWriterContinuation === true,
    );
  }

  private async deleteConflictUntracked(
    projectId: string,
    ownerUserId?: string | null,
    expectedRecord?: ConflictRecord,
  ): Promise<boolean> {
    const explicitOwnerUserId = typeof ownerUserId === 'string' && ownerUserId.length > 0
      ? ownerUserId
      : undefined;
    const fallbackOwnerUserId = explicitOwnerUserId ?? this.getCurrentOwnerUserId();
    const expectedFingerprint = expectedRecord
      ? createProjectConflictRecordFingerprint(expectedRecord)
      : null;
    try {
      const db = await this.getDb();
      const bypassVisibility = explicitOwnerUserId !== undefined
        && explicitOwnerUserId !== this.getCurrentOwnerUserId();

      return await new Promise<boolean>(resolve => {
        let settled = false;
        let outcome = false;
        let clearFallback = false;
        let resolvedOwnerUserId = fallbackOwnerUserId;
        let fallbackFingerprintAtRead: string | null = null;
        const finish = (value: boolean): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const transaction = db.transaction([STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const scopedId = this.getScopedId(projectId, explicitOwnerUserId);
        const readFallback = (): ConflictRecord | null => this.fallbackLoadFromLocalStorage(
          projectId,
          fallbackOwnerUserId,
          { bypassVisibility: bypassVisibility },
        );
        const fallbackMatchesExpected = (fallback: ConflictRecord | null): boolean => (
          expectedFingerprint === null
          || (!!fallback && createProjectConflictRecordFingerprint(fallback) === expectedFingerprint)
        );

        transaction.oncomplete = () => {
          if (!outcome) return finish(false);
          if (clearFallback) {
            const currentFallback = readFallback();
            if (!fallbackMatchesExpected(currentFallback)
              || (fallbackFingerprintAtRead !== null
                && (!currentFallback
                  || createProjectConflictRecordFingerprint(currentFallback) !== fallbackFingerprintAtRead))) {
              return finish(false);
            }
            this.clearLocalStorageFallback(projectId, {
              ownerUserId: resolvedOwnerUserId,
              includeLegacyKey: resolvedOwnerUserId === LEGACY_UNKNOWN_OWNER_USER_ID,
            });
            if (this.fallbackLoadFromLocalStorage(projectId, fallbackOwnerUserId, {
              bypassVisibility: bypassVisibility,
            })) {
              void this.refreshConflictCount();
              return finish(false);
            }
          }
          void this.refreshConflictCount();
          finish(true);
        };
        transaction.onerror = () => finish(false);
        transaction.onabort = () => finish(false);

        const getRequest = store.get(scopedId);
        getRequest.onsuccess = () => {
          const record = getRequest.result as StoredConflictRecord | null;
          const fallbackRecord = readFallback();
          fallbackFingerprintAtRead = fallbackRecord
            ? createProjectConflictRecordFingerprint(fallbackRecord)
            : null;
          if (!record) {
            if (expectedFingerprint !== null) {
              outcome = !fallbackRecord || fallbackMatchesExpected(fallbackRecord);
              if (!outcome) return;
              clearFallback = !!fallbackRecord;
              resolvedOwnerUserId = fallbackOwnerUserId;
              return;
            }
            outcome = !!fallbackRecord;
            clearFallback = !!fallbackRecord;
            resolvedOwnerUserId = fallbackOwnerUserId;
            return;
          }

          resolvedOwnerUserId = explicitOwnerUserId ?? this.resolveLegacyConflictOwnerUserId(record);
          const canDelete = bypassVisibility || this.isRecordVisible(record);

          if (!canDelete) {
            outcome = explicitOwnerUserId === undefined && !!fallbackRecord;
            clearFallback = outcome;
            return;
          }

          if (expectedFingerprint !== null) {
            const durableRecord = this.mergeConflictStorageSources(record, fallbackRecord);
            if (!durableRecord
              || createProjectConflictRecordFingerprint(durableRecord) !== expectedFingerprint) {
              outcome = false;
              return;
            }
          }

          const deleteRequest = store.delete(scopedId);
          deleteRequest.onsuccess = () => {
            outcome = true;
            clearFallback = !!fallbackRecord;
          };
          deleteRequest.onerror = () => finish(false);
        };

        getRequest.onerror = () => finish(false);
      });
    } catch (e) {
      this.logger.error('删除冲突数据时发生异常', e);
      if (expectedRecord) return false;
      return this.deleteFallbackConflict(projectId, ownerUserId ?? undefined);
    }
  }

  /**
   * 检查是否有待处理的冲突
   */
  async hasConflicts(): Promise<boolean> {
    try {
      const conflicts = await this.getAllConflicts();
      return conflicts.length > 0;
    } catch (e) {
      this.logger.debug('IndexedDB 不可用（hasConflicts），降级到 localStorage', { error: e });
      // 检查 localStorage 降级
      return this.hasLocalStorageFallback();
    }
  }

  clearFallbackStorageForOwner(ownerUserId = this.getCurrentOwnerUserId()): void {
    let writer: ReturnType<typeof beginLocalBackupUiRestoreWriter> | null = null;
    try {
      writer = beginLocalBackupUiRestoreWriter(ownerUserId, 'conflicts', { heartbeat: false });
      this.getFallbackKeysForOwner(ownerUserId)
        .forEach(key => localStorage.removeItem(key));
    } catch (e) {
      this.logger.warn('清理 owner 作用域的 conflict fallback 失败', { ownerUserId, error: e });
    } finally {
      try {
        writer?.release();
      } catch (error) {
        this.logger.warn('释放 conflict fallback writer 失败', { ownerUserId, error });
      }
    }
  }

  clearAllFallbackStorage(): void {
    try {
      this.listFallbackKeys()
        .forEach(key => localStorage.removeItem(key));
    } catch (e) {
      this.logger.warn('清理全部 conflict fallback 失败', e);
    }
  }

  async closeStorageConnections(): Promise<void> {
    const pendingDbPromise = this.dbPromise;
    this.dbPromise = null;

    if (pendingDbPromise) {
      try {
        const pendingDb = await pendingDbPromise;
        pendingDb.close();
      } catch {
        // 忽略打开失败：此时没有需要关闭的连接
      }
    }

    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  // ========== LocalStorage 降级处理 ==========

  private readonly FALLBACK_KEY_PREFIX = CONFLICT_FALLBACK_KEY_PREFIX;

  private resolveLegacyConflictOwnerUserId(record: ConflictRecord): string {
    return resolveConflictOwnerUserId(record);
  }

  private getScopedId(projectId: string, ownerUserId = this.getCurrentOwnerUserId()): string {
    return getScopedConflictId(projectId, ownerUserId);
  }

  private getCurrentOwnerUserId(): string {
    return this.authService.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  private runConflictWriter<T>(
    ownerUserId: string,
    write: () => Promise<T>,
    continuation = false,
  ): Promise<T> {
    return trackLocalBackupUiRestoreWriterPromise(ownerUserId, 'conflicts', write, { continuation });
  }

  private isRecordVisible(record: ConflictRecord | null | undefined): record is ConflictRecord {
    return isConflictRecordVisible(record, this.getCurrentOwnerUserId());
  }

  private getFallbackKey(projectId: string, ownerUserId = this.getCurrentOwnerUserId()): string {
    return getConflictFallbackKey(projectId, ownerUserId, this.FALLBACK_KEY_PREFIX);
  }

  private async promoteFallbackRecordToIndexedDb(
    db: IDBDatabase,
    record: ConflictRecord,
  ): Promise<ConflictRecord | null> {
    const ownerUserId = this.resolveLegacyConflictOwnerUserId(record);
    return this.runConflictWriter(
      ownerUserId,
      () => this.promoteFallbackRecordToIndexedDbUntracked(db, record),
    );
  }

  private async promoteFallbackRecordToIndexedDbUntracked(
    db: IDBDatabase,
    record: ConflictRecord,
  ): Promise<ConflictRecord | null> {
    const ownerUserId = this.resolveLegacyConflictOwnerUserId(record);
    const archivedAt = new Date().toISOString();
    const prepared = await this.prepareLegacyConflictDigestRecords([record], archivedAt);
    if (!prepared.ok) return null;
    const compactedRecord = prepared.records[0] as ConflictRecord;
    const scopedRecord = toStoredConflictRecord(compactedRecord, ownerUserId);

    try {
      // A fallback read is only a candidate preimage. Use the same atomic merge
      // as saves, and clear the mirror only after transaction.oncomplete.
      if (!await this.commitConflictRecord(
        db,
        scopedRecord,
        ownerUserId,
        {},
        { knownKeys: prepared.knownKeys, archivedAt },
      )) return null;

      this.clearLocalStorageFallback(compactedRecord.projectId, {
        ownerUserId,
        includeLegacyKey: ownerUserId === LEGACY_UNKNOWN_OWNER_USER_ID,
      });
      return compactedRecord;
    } catch (error) {
      this.logger.warn('迁移 fallback 冲突到 IndexedDB 失败', {
        projectId: compactedRecord.projectId,
        ownerUserId,
        error,
      });
      // eslint-disable-next-line no-restricted-syntax -- null keeps the fallback mirror in place after a failed promotion.
      return null;
    }
  }

  private fallbackSaveToLocalStorage(record: ConflictRecord): boolean {
    try {
      const key = this.getFallbackKey(record.projectId, record.ownerUserId ?? this.getCurrentOwnerUserId());
      getConflictFallbackStorage().setItem(key, JSON.stringify(record));
      this.logger.warn('使用 localStorage 降级保存冲突数据');
      return true;
    } catch (e) {
      this.logger.error('localStorage 降级保存也失败了', e);
      return false;
    }
  }

  private fallbackLoadFromLocalStorage(
    projectId: string,
    ownerUserId = this.getCurrentOwnerUserId(),
    options?: { bypassVisibility?: boolean }
  ): ConflictRecord | null {
    const storage = getConflictFallbackStorage();
    try {
      const key = this.getFallbackKey(projectId, ownerUserId);
      const data = storage.getItem(key);
      if (data) {
        const record = JSON.parse(data) as ConflictRecord;
        if (options?.bypassVisibility) {
          return record;
        }

        return this.isRecordVisible(record) ? record : null;
      }

      return null;
    } catch (e) {
      this.logger.warn('从 localStorage 加载冲突数据失败', { projectId, error: e });
      // eslint-disable-next-line no-restricted-syntax -- 返回 null 语义正确：回退加载失败表示无冲突记录
      return null;
    }
  }

  private clearLocalStorageFallback(
    projectId: string,
    options?: { includeLegacyKey?: boolean; ownerUserId?: string }
  ): void {
    try {
      const storage = getConflictFallbackStorage();
      storage.removeItem(this.getFallbackKey(projectId, options?.ownerUserId ?? this.getCurrentOwnerUserId()));
      if (options?.includeLegacyKey) {
        storage.removeItem(`${this.FALLBACK_KEY_PREFIX}${projectId}`);
      }
    } catch (e) {
      this.logger.debug('清理 localStorage 失败，忽略', { projectId, error: e });
    }
  }
  private deleteFallbackConflict(projectId: string, ownerUserId = this.getCurrentOwnerUserId()): boolean {
    const existing = this.fallbackLoadFromLocalStorage(projectId, ownerUserId, {
      bypassVisibility: ownerUserId !== this.getCurrentOwnerUserId(),
    });
    if (!existing) {
      return false;
    }

    this.clearLocalStorageFallback(projectId, {
      ownerUserId,
      includeLegacyKey: ownerUserId === LEGACY_UNKNOWN_OWNER_USER_ID,
    });
    void this.refreshConflictCount();
    return true;
  }

  private getFallbackKeysForOwner(ownerUserId: string): string[] {
    return getConflictFallbackKeysForOwner(ownerUserId, this.FALLBACK_KEY_PREFIX);
  }

  private listFallbackKeys(): string[] {
    return listConflictFallbackKeys(this.FALLBACK_KEY_PREFIX);
  }

  private getAllLocalStorageFallback(): ConflictRecord[] {
    try {
      return getAllVisibleConflictFallbackRecords(
        this.getCurrentOwnerUserId(),
        this.FALLBACK_KEY_PREFIX,
      );
    } catch (e) {
      if (e instanceof ConflictFallbackStorageUnavailableError) throw e;
      this.logger.debug('读取 localStorage 冲突列表失败，返回空列表', { error: e });
      return [];
    }
  }

  private hasLocalStorageFallback(): boolean {
    try {
      return hasConflictFallbackForOwner(this.getCurrentOwnerUserId(), this.FALLBACK_KEY_PREFIX);
    } catch (e) {
      if (e instanceof ConflictFallbackStorageUnavailableError) throw e;
      this.logger.debug('localStorage 访问失败，返回 false', { error: e });
      return false;
    }
  }

  private countLocalStorageFallback(): number {
    try {
      return countConflictFallbackForOwner(this.getCurrentOwnerUserId(), this.FALLBACK_KEY_PREFIX);
    } catch (e) {
      if (e instanceof ConflictFallbackStorageUnavailableError) throw e;
      this.logger.debug('localStorage 访问失败，返回 0', { error: e });
      return 0;
    }
  }

  // ========== 测试支持 ==========

  /**
   * 重置服务状态（用于测试）
   */
  reset(): void {
    void this.closeStorageConnections();
  }
}
