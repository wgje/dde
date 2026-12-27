import { inject, signal } from '@angular/core';
import { ConflictStorageService } from '../../../../services/conflict-storage.service';
import { capturePermanentRetryConflict } from './retry-queue-conflict-capture';
import { ProjectDataService } from './project-data.service';
import { AUTH_CONFIG } from '../../../../config/auth.config';
import type { BlackBoxEntry } from '../../../../models';
import { buildMutationFingerprint, buildStrictJsonMirrorSignature } from './retry-queue-fingerprint';
import {
  exportLegacyRetryReviewDeviceEvidenceJson,
  extractLegacyRetryReviewFromPackage,
  getLegacyRetryReviewDeviceState,
  mergeLegacyRetryReviewArchiveMarks,
  ownerScopedLegacyRetryReviewArchiveStorageKey,
  ownerScopedLegacyRetryReviewExportStorageKey,
  parseLegacyRetryReviewArchiveStorageValue,
  parseLegacyRetryReviewItems,
  serializeLegacyRetryReviewArchiveMarks,
  type LegacyRetryReviewArchiveMark,
  type LegacyRetryReviewDeviceState,
} from '../../../../services/legacy-retry-review-backup.helpers';
import { sha256HexSync } from '../../../../utils/sha256-sync';
import { isValidUUID } from '../../../../utils/validation';
import { localBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';
import type { LeaseHandle } from '../../../../services/sync-writer-lease.service';
import {
  durableLocalWriteReasonFromError,
  type DurableLocalWriteReason,
} from '../../../../services/durable-local-write-failure-telemetry';
import {
  LEGACY_UNKNOWN_OWNER_USER_ID,
  type LegacyRetryReviewArchiveRecord,
  type LegacyRetryReviewEntry,
  type LegacyRetryReviewExportSnapshot,
  type LegacyRetryReviewExportToken,
  type LegacyRetryReviewItem,
  type LegacyReviewArchiveResult,
  type LegacyBlackBoxReviewRecoveryInput,
  type LegacyBlackBoxReviewRecoveryResult,
  type LegacyBlackBoxReviewRecoveryStatus,
  type LegacyTaskUpsertReviewRecoveryInput,
  type LegacyTaskUpsertReviewRecoveryResult,
  type LegacyTaskUpsertReviewRecoveryStatus,
  type RetryQueueItem,
} from './retry-queue.types';
import { RetryQueueCapacityLayer } from './retry-queue-capacity.service';
import {
  createEmptyLegacyRetryReviewProjection,
  projectLegacyRetryReview,
  type LegacyRetryReviewArchiveRead,
  type LegacyRetryReviewProjection,
  type LegacyRetryReviewStorageRead,
} from './retry-queue-legacy-review-projection';
import { appendLegacyRetryReviewReconcileEvidence } from '../../../../services/legacy-retry-review-reconcile-evidence';

export abstract class RetryQueueLegacyReviewLayer extends RetryQueueCapacityLayer {
  readonly legacyReviewProjection = signal<LegacyRetryReviewProjection>(
    createEmptyLegacyRetryReviewProjection(),
  );
  private legacyReviewProjectionOwnerUserId: string | null = null;
  private readonly conflictStorage = inject(ConflictStorageService, { optional: true });
  private readonly projectData = inject(ProjectDataService, { optional: true });
  private readonly conflictCenterCaptured = new WeakSet<RetryQueueItem>();

  protected async capturePermanentRetryConflict(item: RetryQueueItem, error: unknown): Promise<boolean> {
    const ownerUserId = this.authService.currentUserId();
    const authFence = this.authService.captureAuthIdentityFence();
    const projectData = this.projectData;
    try {
      const captured = await capturePermanentRetryConflict(item, error, {
        storage: this.conflictStorage,
        project: item.projectId ? this.projectState.getProjectWithCurrentData?.(item.projectId) : undefined,
        loadRemoteProject: projectData
          ? (projectId, expectedOwnerUserId, minimumUpdatedAt) =>
            projectData.loadFullProjectFresh(projectId, expectedOwnerUserId, minimumUpdatedAt)
          : undefined,
        warn: (title, message) => this.toast.warning(title, message),
        isCurrent: () => !!ownerUserId && item.sourceUserId === ownerUserId
          && this.authService.currentUserId() === ownerUserId
          && this.authService.captureAuthIdentityFence() === authFence,
      });
      if (captured === true) this.conflictCenterCaptured.add(item);
      return captured !== false;
    } catch (captureError) {
      this.logger.warn('RetryQueue 冲突证据保存失败，保留原始操作', { queueItemId: item.id, operationId: item.operationId, error: captureError });
      return false;
    }
  }

  protected getLegacyReviewStorageKey(ownerUserId = this.authService.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID): string {
    return `${this.LEGACY_REVIEW_STORAGE_KEY_PREFIX}${ownerUserId}`;
  }

  protected resolveLegacyReviewOwnerUserId(item: RetryQueueItem): string {
    if (item.sourceUserId && item.sourceUserId !== AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return item.sourceUserId;
    }

    return LEGACY_UNKNOWN_OWNER_USER_ID;
  }

  /** Existence only: unknown-owner payloads must never be claimed by the signed-in account. */
  hasUnknownOwnerLegacyReview(): boolean {
    if (typeof localStorage === 'undefined') return false;
    try {
      const raw = localStorage.getItem(this.getLegacyReviewStorageKey(LEGACY_UNKNOWN_OWNER_USER_ID));
      if (!raw) return false;
      const records: unknown = JSON.parse(raw);
      return !Array.isArray(records) || records.length > 0;
    } catch { return true; }
  }

  refreshLegacyReviewCount(): void {
    this.applyLegacyReviewProjection(this.getCurrentOwnerUserId());
  }

  /** Return the same count/list projection used by the status signal. */
  getLegacyReviewProjection(): LegacyRetryReviewProjection {
    return this.applyLegacyReviewProjection(this.getCurrentOwnerUserId());
  }

  private applyLegacyReviewProjection(ownerUserId: string): LegacyRetryReviewProjection {
    const projection = projectLegacyRetryReview({
      ownerUserId,
      recordsRead: this.readOwnerLegacyReviewStorage(ownerUserId),
      archiveRead: this.readLegacyReviewArchivedDigests(ownerUserId),
      computeEvidenceDigest: record => this.computeLegacyReviewDigest(record),
    });
    if (projection.count !== null) {
      this.legacyReviewCount.set(projection.count);
    } else if (this.legacyReviewProjectionOwnerUserId !== ownerUserId) {
      // Do not carry another owner's last confirmed count across an owner switch.
      this.legacyReviewCount.set(0);
    }
    this.legacyReviewProjectionOwnerUserId = ownerUserId;
    this.legacyReviewProjection.set(projection);
    return projection;
  }
  getLegacyReviewItems(): LegacyRetryReviewItem[] {
    if (typeof localStorage === 'undefined') {
      return [];
    }

    try {
      const raw = localStorage.getItem(this.getLegacyReviewStorageKey());
      if (!raw) {
        return [];
      }

      const items = JSON.parse(raw) as LegacyRetryReviewItem[];
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  /**
   * 核对视图：当前 owner 的活动隔离记录 + 内容指纹。
   * 已归档（overlay 标记命中）的记录不再出现在活动列表；原始字节仍保留。
   */
  async getLegacyReviewEntries(): Promise<LegacyRetryReviewEntry[]> {
    const ownerUserId = this.getCurrentOwnerUserId();
    const projection = this.applyLegacyReviewProjection(ownerUserId);
    if (this.getCurrentOwnerUserId() !== ownerUserId) return [];
    if (projection.status === 'malformed' || projection.status === 'unavailable') {
      throw new Error(projection.errors[0] ?? `legacy retry review projection ${projection.status}`);
    }
    return projection.entries;
  }

  /** 最近一次登记成功、尚未被裁剪的导出许可。 */
  getLegacyReviewExportState(): LegacyRetryReviewExportToken | null {
    if (typeof localStorage === 'undefined') return null;
    const ownerUserId = this.getCurrentOwnerUserId();
    const registry = this.readLegacyReviewExportRegistry(ownerUserId);
    if (!registry.ok || registry.exports.length === 0) return null;
    const latest = registry.exports[registry.exports.length - 1];
    return {
      token: latest.token,
      ownerUserId,
      exportedAt: latest.exportedAt,
      itemCount: latest.itemCount,
      digests: [...latest.digests],
    };
  }

  /** 导出前快照：必须在构建恢复包 blob 之前调用，深拷贝当前隔离证据。 */
  captureLegacyReviewExportSnapshot(now: Date = new Date()): LegacyRetryReviewExportSnapshot | null {
    if (typeof localStorage === 'undefined') return null;
    const ownerUserId = this.getCurrentOwnerUserId();
    const read = this.readOwnerLegacyReviewRecords(ownerUserId);
    if (!read.ok) return null;
    let records: LegacyRetryReviewItem[] | null = null;
    try {
      records = JSON.parse(JSON.stringify(read.records)) as LegacyRetryReviewItem[];
    } catch {
      records = null;
    }
    if (records === null) return null;
    return { ownerUserId, capturedAt: now.toISOString(), records };
  }

  /** Device-only inspect-only state: existence/count only, never raw payload. */
  getLegacyDeviceReviewState(): LegacyRetryReviewDeviceState {
    try {
      return getLegacyRetryReviewDeviceState();
    } catch {
      return {
        present: false,
        recordCount: 0,
        archivedEvidenceCount: 0,
        exportable: false,
        coverage: 'blocked',
        damaged: false,
      };
    }
  }

  /** Explicit inspect-only device export; never authorizes owner archive or replay. */
  exportLegacyDeviceReviewEvidence(): string {
    return exportLegacyRetryReviewDeviceEvidenceJson();
  }

  /**
   * 恢复包写出后登记导出许可。
   *
   * 只登记 blob 中实际包含的 `localState.legacyRetryReview` 证据，并要求它覆盖
   * 导出前快照；导出之后新增/变更的记录不会被误标为已导出。无 blob 校验的
   * 调用一律返回 null（fail-closed）。
   */
  async markLegacyReviewExported(input: {
    snapshot: LegacyRetryReviewExportSnapshot;
    packageJson: string | Record<string, unknown>;
  }): Promise<LegacyRetryReviewExportToken | null> {
    if (typeof localStorage === 'undefined') return null;
    const ownerUserId = this.getCurrentOwnerUserId();
    if (!input || !input.snapshot || input.snapshot.ownerUserId !== ownerUserId) return null;


    const blobDigests = this.readExportedLegacyReviewDigests(input.packageJson, input.snapshot, ownerUserId);
    if (!blobDigests) return null;
    if (this.getCurrentOwnerUserId() !== ownerUserId) return null;

    const registry = this.readLegacyReviewExportRegistry(ownerUserId);
    if (!registry.ok) {
      this.logger.warn('登记隔离证据导出失败：导出许可存储不可解析，保留原始字节', { ownerUserId });
      return null;
    }

    const token = crypto.randomUUID();
    const exportedAt = new Date().toISOString();
    const entry = {
      token,
      exportedAt,
      itemCount: blobDigests.size,
      digests: [...blobDigests],
    };
    const exports = [...registry.exports, entry]
      .slice(-RetryQueueLegacyReviewLayer.LEGACY_REVIEW_EXPORT_LIMIT);
    const envelope = { schemaVersion: 1 as const, exports };
    if (!this.writeJsonWithReadback(ownerScopedLegacyRetryReviewExportStorageKey(ownerUserId), envelope)) {
      this.logger.warn('登记隔离证据导出失败：写入回读不一致', { ownerUserId });
      return null;
    }

    return { token, ownerUserId, exportedAt, itemCount: entry.itemCount, digests: entry.digests };
  }

  /** 从恢复包提取并校验导出证据；快照中的每条记录都必须包含在包内。 */
  private readExportedLegacyReviewDigests(
    packageJson: string | Record<string, unknown>,
    snapshot: LegacyRetryReviewExportSnapshot,
    ownerUserId: string,
  ): Set<string> | null {
    const packageRecords = extractLegacyRetryReviewFromPackage(packageJson);
    if (packageRecords === null) {
      this.logger.warn('登记隔离证据导出失败：恢复包缺少 legacyRetryReview', { ownerUserId });
      return null;
    }

    let blobRecords: LegacyRetryReviewItem[] | null = null;
    try {
      blobRecords = parseLegacyRetryReviewItems(
        packageRecords,
        ownerUserId,
        'package legacyRetryReview',
      ) as unknown as LegacyRetryReviewItem[];
    } catch (error) {
      this.logger.warn('登记隔离证据导出失败：恢复包 legacyRetryReview 校验失败', { ownerUserId, error });
      blobRecords = null;
    }
    if (blobRecords === null) return null;

    const blobDigests = new Set<string>();
    for (const record of blobRecords) {
      const digest = this.computeLegacyReviewDigest(record);
      if (!digest) return null;
      blobDigests.add(digest);
    }
    for (const snapshotRecord of snapshot.records) {
      const digest = this.computeLegacyReviewDigest(snapshotRecord);
      if (!digest || !blobDigests.has(digest)) {
        this.logger.warn('登记隔离证据导出失败：恢复包未包含导出前快照证据', { ownerUserId });
        return null;
      }
    }
    return blobDigests.size === 0 ? null : blobDigests;
  }
  /**
   * 窄恢复入口：只处理当前 owner 的 legacy task upsert。
   *
   * 顺序固定为：owner/auth fence -> operationId+digest -> 已导出许可 ->
   * writer lease -> 显式 handler 对账能力 -> settled 证据或原身份持久化入队。
   * 原始隔离记录永不删除；入队成功只返回 replay-queued，不冒充 settled。
   */
  async recoverLegacyTaskUpsertReview(
    input: LegacyTaskUpsertReviewRecoveryInput,
  ): Promise<LegacyTaskUpsertReviewRecoveryResult> {
    const operationId = typeof input?.operationId === 'string' ? input.operationId.trim() : '';
    const evidenceDigest = typeof input?.evidenceDigest === 'string' ? input.evidenceDigest.trim() : '';
    const failure = (
      status: LegacyTaskUpsertReviewRecoveryStatus,
      extra: Partial<LegacyTaskUpsertReviewRecoveryResult> = {},
    ): LegacyTaskUpsertReviewRecoveryResult => ({
      status,
      operationId,
      evidenceDigest,
      ...extra,
    });

    if (!operationId || !evidenceDigest) return failure('evidence-changed');
    if (typeof localStorage === 'undefined') return failure('storage-unavailable');

    const ownerUserId = this.getCurrentOwnerUserId();
    const authFence = this.captureLegacyReviewAuthFence();
    const isCurrent = (): boolean => this.getCurrentOwnerUserId() === ownerUserId
      && authFence.length > 0
      && this.authService.captureAuthIdentityFence?.() === authFence;

    const read = this.readOwnerLegacyReviewRecords(ownerUserId);
    if (!read.ok) return failure('storage-unavailable');
    const targetIndex = this.findLegacyReviewRecordIndex(read.records, operationId, evidenceDigest, ownerUserId);
    if (typeof targetIndex !== 'number') return failure(targetIndex);
    const record = read.records[targetIndex];
    const item = record.item;
    if (record.ownerUserId !== ownerUserId || item.sourceUserId !== ownerUserId) {
      return failure('owner-mismatch');
    }
    if (item.type !== 'task' || item.operation !== 'upsert' || !item.projectId
      || !isValidUUID(item.id) || !isValidUUID(item.data.id)) {
      return failure('unsupported');
    }

    const registry = this.readLegacyReviewExportRegistry(ownerUserId);
    if (!registry.ok) return failure('storage-unavailable');
    const exportEntry = findLegacyReviewExportForDigest(registry.exports, evidenceDigest);
    if (!exportEntry) return failure('not-exported');

    const reconcile = this.operationHandler?.reconcileLegacyTaskUpsertReview;
    if (!reconcile) return failure('handler-unavailable');

    let lease: LeaseHandle | null = null;
    if (this.isSyncWriterLeaseRequired()) {
      lease = await this.acquireSyncWriterLease();
      if (!lease || lease.mode === 'memory-only') {
        if (lease) await lease.release().catch(() => undefined);
        return failure('lease-unavailable');
      }
    }

    try {
      if (!isCurrent()) return failure('owner-changed');
      let reconciled;
      try {
        reconciled = await reconcile({
          item,
          ownerUserId,
          operationId: item.operationId,
          evidenceDigest,
        });
      } catch (error) {
        this.logger.warn('Legacy task upsert 核对能力执行失败，保留隔离证据', {
          operationId,
          evidenceDigest,
          error: error instanceof Error ? error.message : String(error),
        });
        return failure('reconcile-failed');
      }
      if (!isCurrent()) return failure('owner-changed');

      if (reconciled.status === 'unknown') {
        return failure('unknown', { reason: reconciled.reason });
      }
      if (reconciled.status === 'settled') {
        const reviewMarked = await this.markLegacyReviewRecovered(
          ownerUserId,
          operationId,
          evidenceDigest,
          exportEntry,
          'reconciled-settled',
          authFence,
        );
        return failure('settled', {
          ownerUserId,
          taskId: item.data.id,
          reviewMarked,
          reason: reconciled.reason,
        });
      }

      const restored = await this.enqueueLegacyReviewItemDurably(item, ownerUserId);
      if (restored !== 'queued' && restored !== 'already-present') {
        return failure(restored === 'identity-conflict'
          ? 'identity-conflict'
          : restored === 'persistence-failed'
            ? 'persistence-failed'
            : restored === 'owner-changed'
              ? 'owner-changed'
              : 'storage-unavailable');
      }
      if (!isCurrent()) return failure('owner-changed', { queued: true });
      const reviewMarked = await this.markLegacyReviewRecovered(
        ownerUserId,
        operationId,
        evidenceDigest,
        exportEntry,
        'replay-queued',
        authFence,
      );
      return failure('replay-queued', {
        ownerUserId,
        taskId: item.data.id,
        queued: true,
        reviewMarked,
        reason: reconciled.reason,
      });
    } finally {
      if (lease) await lease.release().catch(() => undefined);
    }
  }

  /**
   * Narrow recovery for owner-scoped, exported legacy BlackBox upserts.
   * Remote equality settles; only an older remote row with no consumed receipt
   * may be queued with its original operation identity. An absent row, a
   * consumed receipt, divergent state, or an unreadable read remains unknown.
   */
  async recoverLegacyBlackBoxReview(
    input: LegacyBlackBoxReviewRecoveryInput,
  ): Promise<LegacyBlackBoxReviewRecoveryResult> {
    const operationId = typeof input?.operationId === 'string' ? input.operationId.trim() : '';
    const evidenceDigest = typeof input?.evidenceDigest === 'string' ? input.evidenceDigest.trim() : '';
    const failure = (
      status: LegacyBlackBoxReviewRecoveryStatus,
      extra: Partial<LegacyBlackBoxReviewRecoveryResult> = {},
    ): LegacyBlackBoxReviewRecoveryResult => ({ status, operationId, evidenceDigest, ...extra });
    if (!operationId || !evidenceDigest) return failure('evidence-changed');
    if (typeof localStorage === 'undefined') return failure('storage-unavailable');

    const ownerUserId = this.getCurrentOwnerUserId();
    const authFence = this.captureLegacyReviewAuthFence();
    const isCurrent = (): boolean => this.getCurrentOwnerUserId() === ownerUserId
      && authFence.length > 0
      && this.authService.captureAuthIdentityFence?.() === authFence;
    const read = this.readOwnerLegacyReviewRecords(ownerUserId);
    if (!read.ok) return failure('storage-unavailable');
    const targetIndex = this.findLegacyReviewRecordIndex(read.records, operationId, evidenceDigest, ownerUserId);
    if (typeof targetIndex !== 'number') return failure(targetIndex);
    const record = read.records[targetIndex];
    const item = record.item;
    const blackBoxData = item.type === 'blackbox' ? item.data as BlackBoxEntry : null;
    if (record.ownerUserId !== ownerUserId || item.sourceUserId !== ownerUserId) return failure('owner-mismatch');
    if (item.type !== 'blackbox' || item.operation !== 'upsert'
      || !blackBoxData || !isValidUUID(item.id) || !isValidUUID(blackBoxData.id)
      || blackBoxData.userId !== ownerUserId || typeof blackBoxData.content !== 'string') {
      return failure('unsupported');
    }

    const registry = this.readLegacyReviewExportRegistry(ownerUserId);
    if (!registry.ok) return failure('storage-unavailable');
    const exportEntry = findLegacyReviewExportForDigest(registry.exports, evidenceDigest);
    if (!exportEntry) return failure('not-exported');
    const reconcile = this.operationHandler?.reconcileLegacyBlackBoxReview;
    if (!reconcile) return failure('handler-unavailable');

    let lease: LeaseHandle | null = null;
    if (this.isSyncWriterLeaseRequired()) {
      lease = await this.acquireSyncWriterLease();
      if (!lease || lease.mode === 'memory-only') {
        if (lease) await lease.release().catch(() => undefined);
        return failure('lease-unavailable');
      }
    }

    try {
      if (!isCurrent()) return failure('owner-changed');
      let reconciled;
      try {
        reconciled = await reconcile({ item, ownerUserId, operationId: item.operationId, evidenceDigest });
      } catch (error) {
        this.logger.warn('Legacy BlackBox upsert 核对执行失败，保留隔离证据', {
          operationId,
          error: error instanceof Error ? error.message : String(error),
        });
        return failure('reconcile-failed');
      }
      if (!isCurrent()) return failure('owner-changed');
      if (reconciled.evidence) {
        try {
          appendLegacyRetryReviewReconcileEvidence(ownerUserId, reconciled.evidence);
        } catch (error) {
          this.logger.warn('Legacy BlackBox 核对证据无法持久化，阻止后续恢复动作', {
            operationId,
            error: error instanceof Error ? error.message : String(error),
          });
          return failure('storage-unavailable', { reason: 'evidence-persistence-failed' });
        }
        if (!isCurrent()) return failure('owner-changed');
      }
      if (reconciled.status === 'missing') {
        return failure('cloud-missing', {
          reason: reconciled.reason,
          receiptConsumed: reconciled.receiptConsumed,
        });
      }
      if (reconciled.status === 'divergent') {
        return failure('remote-divergent', {
          reason: reconciled.reason,
          receiptConsumed: reconciled.receiptConsumed,
        });
      }
      if (reconciled.status === 'unknown') return failure('unknown', { reason: reconciled.reason });

      if (reconciled.status === 'settled') {
        const reviewMarked = await this.markLegacyReviewRecovered(
          ownerUserId, operationId, evidenceDigest, exportEntry, 'reconciled-settled', authFence,
        );
        return failure('settled', { ownerUserId, entryId: item.data.id, reviewMarked, reason: reconciled.reason });
      }

      const restored = await this.enqueueLegacyReviewItemDurably(item, ownerUserId);
      if (restored !== 'queued' && restored !== 'already-present') {
        return failure(restored === 'identity-conflict'
          ? 'identity-conflict'
          : restored === 'persistence-failed'
            ? 'persistence-failed'
            : restored === 'owner-changed' ? 'owner-changed' : 'storage-unavailable');
      }
      if (!isCurrent()) return failure('owner-changed', { queued: true });
      const reviewMarked = await this.markLegacyReviewRecovered(
        ownerUserId, operationId, evidenceDigest, exportEntry, 'replay-queued', authFence,
      );
      return failure('replay-queued', {
        ownerUserId, entryId: item.data.id, queued: true, reviewMarked, reason: reconciled.reason,
      });
    } finally {
      if (lease) await lease.release().catch(() => undefined);
    }
  }

  /** Explicitly restore a retained local BlackBox entry as a new cloud operation. */
  async restoreLegacyBlackBoxReview(
    input: LegacyBlackBoxReviewRecoveryInput,
  ): Promise<LegacyBlackBoxReviewRecoveryResult> {
    const operationId = typeof input?.operationId === 'string' ? input.operationId.trim() : '';
    const evidenceDigest = typeof input?.evidenceDigest === 'string' ? input.evidenceDigest.trim() : '';
    const failure = (
      status: LegacyBlackBoxReviewRecoveryStatus,
      extra: Partial<LegacyBlackBoxReviewRecoveryResult> = {},
    ): LegacyBlackBoxReviewRecoveryResult => ({ status, operationId, evidenceDigest, ...extra });
    if (!operationId || !evidenceDigest) return failure('evidence-changed');
    if (typeof localStorage === 'undefined') return failure('storage-unavailable');

    const ownerUserId = this.getCurrentOwnerUserId();
    const authFence = this.captureLegacyReviewAuthFence();
    const isCurrent = (): boolean => this.getCurrentOwnerUserId() === ownerUserId
      && authFence.length > 0
      && this.authService.captureAuthIdentityFence?.() === authFence;
    const read = this.readOwnerLegacyReviewRecords(ownerUserId);
    if (!read.ok) return failure('storage-unavailable');
    const targetIndex = this.findLegacyReviewRecordIndex(read.records, operationId, evidenceDigest, ownerUserId);
    if (typeof targetIndex !== 'number') return failure(targetIndex);
    const record = read.records[targetIndex];
    const item = record.item;
    const entry = item.type === 'blackbox' ? item.data as BlackBoxEntry : null;
    if (record.ownerUserId !== ownerUserId || item.sourceUserId !== ownerUserId) return failure('owner-mismatch');
    if (item.type !== 'blackbox' || item.operation !== 'upsert' || !entry
      || !isValidUUID(item.id) || !isValidUUID(entry.id)
      || entry.userId !== ownerUserId || typeof entry.content !== 'string' || entry.deletedAt != null) {
      return failure('unsupported');
    }

    const registry = this.readLegacyReviewExportRegistry(ownerUserId);
    if (!registry.ok) return failure('storage-unavailable');
    const exportEntry = findLegacyReviewExportForDigest(registry.exports, evidenceDigest);
    if (!exportEntry) return failure('not-exported');
    const reconcile = this.operationHandler?.reconcileLegacyBlackBoxReview;
    if (!reconcile) return failure('handler-unavailable');

    let lease: LeaseHandle | null = null;
    if (this.isSyncWriterLeaseRequired()) {
      lease = await this.acquireSyncWriterLease();
      if (!lease || lease.mode === 'memory-only') {
        if (lease) await lease.release().catch(() => undefined);
        return failure('lease-unavailable');
      }
    }
    const hasWriterLease = (): boolean => lease?.signal?.aborted !== true;

    try {
      if (!isCurrent()) return failure('owner-changed');
      if (!hasWriterLease()) return failure('lease-unavailable');
      let reconciled;
      try {
        reconciled = await reconcile({ item, ownerUserId, operationId, evidenceDigest });
      } catch {
        return failure('reconcile-failed');
      }
      if (!isCurrent()) return failure('owner-changed');
      if (!hasWriterLease()) return failure('lease-unavailable');
      if (reconciled.status !== 'missing' && reconciled.status !== 'divergent') {
        return failure(reconciled.status === 'unknown' ? 'unknown' : 'identity-conflict', {
          reason: reconciled.reason ?? 'remote-state-changed',
        });
      }

      const existing = this.findItemForOwner('blackbox', entry.id, ownerUserId);
      if (existing) {
        return failure('already-queued', { entryId: entry.id, newOperationId: existing.operationId, queued: true });
      }

      const newOperationId = crypto.randomUUID();
      const { lastFailure: _lastFailure, actionQueueSupersessions: _supersessions, ...baseItem } = item;
      const newItem: RetryQueueItem = {
        ...baseItem,
        id: crypto.randomUUID(),
        operationId: newOperationId,
        data: {
          ...entry,
          updatedAt: new Date().toISOString(),
          syncStatus: 'pending',
          clientOperationId: newOperationId,
        },
        sourceUserId: ownerUserId,
        retryCount: 0,
        createdAt: Date.now(),
      };
      const queued = await this.enqueueLegacyReviewItemDurably(newItem, ownerUserId);
      if (queued !== 'queued' && queued !== 'already-present') {
        return failure(queued === 'owner-changed' ? 'owner-changed'
          : queued === 'identity-conflict' ? 'identity-conflict'
            : queued === 'persistence-failed' ? 'persistence-failed'
              : queued === 'persistence-unknown' ? 'persistence-unknown' : 'storage-unavailable');
      }
      if (!isCurrent()) return failure('owner-changed', { queued: true, newOperationId });
      if (!hasWriterLease()) return failure('lease-unavailable', { queued: true, newOperationId });

      const reviewMarked = await this.markLegacyReviewRecovered(
        ownerUserId, operationId, evidenceDigest, exportEntry, 'restored-as-new', authFence, newOperationId,
      );
      return failure('restore-queued', {
        ownerUserId, entryId: entry.id, newOperationId, queued: true, reviewMarked,
      });
    } finally {
      if (lease) await lease.release().catch(() => undefined);
    }
  }

  private captureLegacyReviewAuthFence(): string {
    try {
      const capture = this.authService.captureAuthIdentityFence;
      return typeof capture === 'function' ? capture.call(this.authService) : '';
    } catch {
      // Missing auth fence is not a usable owner proof; the caller fails closed.
      return '';
    }
  }

  private async markLegacyReviewRecovered(
    ownerUserId: string,
    operationId: string,
    evidenceDigest: string,
    exportEntry: LegacyReviewExportEntry,
    reason: 'reconciled-settled' | 'replay-queued' | 'restored-as-new',
    authFence: string,
    replacementOperationId?: string,
  ): Promise<boolean> {
    return await localBackupUiRestoreWriterQuiescence.runAsync(ownerUserId, 'retry-queue', async () => {
      if (this.getCurrentOwnerUserId() !== ownerUserId
        || !authFence || this.captureLegacyReviewAuthFence() !== authFence) return false;
      const read = this.readOwnerLegacyReviewRecords(ownerUserId);
      if (!read.ok) return false;
      const targetIndex = this.findLegacyReviewRecordIndex(
        read.records,
        operationId,
        evidenceDigest,
        ownerUserId,
      );
      if (typeof targetIndex !== 'number') return false;
      const target = read.records[targetIndex];
      if (target.ownerUserId !== ownerUserId
        || target.item.sourceUserId !== ownerUserId
        || this.computeLegacyReviewDigest(target) !== evidenceDigest) return false;
      return this.commitLegacyReviewArchiveMark(
        ownerUserId,
        operationId,
        evidenceDigest,
        target,
        exportEntry,
        reason,
        replacementOperationId,
      ).archived;
    });
  }

  /**
   * 归档一条“已导出且内容未变化”的活动隔离记录。
   *
   * 非破坏性 overlay：从不改写隔离记录本身（多标签页追加的证据不可能被覆盖），
   * 只追加精确 digest 标记；计数与核对列表排除命中标记。写入优先使用 Web Locks
   * 串行化同 owner 的归档标记写入。
   */
  async archiveLegacyReviewItem(
    operationId: string,
    evidenceDigest: string,
  ): Promise<LegacyReviewArchiveResult> {
    if (typeof localStorage === 'undefined') return archiveFailure('storage-unavailable', operationId);
    if (!operationId || !evidenceDigest) return archiveFailure('evidence-changed', operationId);

    const ownerUserId = this.getCurrentOwnerUserId();
    const read = this.readOwnerLegacyReviewRecords(ownerUserId);
    if (!read.ok) return archiveFailure('storage-unavailable', operationId);

    const targetIndex = this.findLegacyReviewRecordIndex(read.records, operationId, evidenceDigest, ownerUserId);
    if (typeof targetIndex !== 'number') return archiveFailure(targetIndex, operationId);
    const target = read.records[targetIndex];
    if (target.ownerUserId !== ownerUserId) return archiveFailure('owner-mismatch', operationId);

    const registry = this.readLegacyReviewExportRegistry(ownerUserId);
    if (!registry.ok) return archiveFailure('not-exported', operationId);
    const exportEntry = findLegacyReviewExportForDigest(registry.exports, evidenceDigest);
    if (!exportEntry) return archiveFailure('not-exported', operationId);

    const commit = (): LegacyReviewArchiveResult => this.commitLegacyReviewArchiveMark(
      ownerUserId, operationId, evidenceDigest, target, exportEntry,
    );
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks?.request) return commit();

    return locks.request(`nanoflow:legacy-review-archive:${ownerUserId}`, commit);
  }

  /** 当前 owner 的归档证据：overlay 标记 + 原始隔离记录完整字节。 */
  getLegacyReviewArchive(): LegacyRetryReviewArchiveRecord[] {
    if (typeof localStorage === 'undefined') return [];
    const ownerUserId = this.getCurrentOwnerUserId();
    const read = this.readOwnerLegacyReviewRecords(ownerUserId);
    const marks = this.readLegacyReviewArchiveMarks(ownerUserId);
    if (!read.ok || !marks.ok) return [];

    const byDigest = new Map<string, LegacyRetryReviewItem>();
    for (const record of read.records) {
      if (!record || typeof record !== 'object' || !record.item) continue;
      const digest = this.computeLegacyReviewDigest(record);
      if (digest) byDigest.set(digest, record);
    }

    const archived: LegacyRetryReviewArchiveRecord[] = [];
    for (const mark of marks.marks) {
      const record = byDigest.get(mark.evidenceDigest);
      if (record) archived.push({ ...mark, record });
    }
    return archived;
  }
  /**
   * 启动时修复历史上已被隔离的黑匣子 pending 条目，避免 UI 永远停留在“待同步”。
   */
  protected repairQuarantinedBlackBoxEntriesFromStorage(): void {
    if (typeof localStorage === 'undefined') {
      return;
    }

    const currentOwnerUserId = this.getCurrentOwnerUserId();
    if (!this.isCloudBackedUserId(currentOwnerUserId)) {
      return;
    }

    const candidateRecords = this.loadLegacyReviewRecordsForRepair([
      currentOwnerUserId,
      LEGACY_UNKNOWN_OWNER_USER_ID,
    ]);

    candidateRecords
      .sort((left, right) => this.getLegacyBlackBoxRepairRank(right) - this.getLegacyBlackBoxRepairRank(left))
      .forEach(record => {
        this.repairBlackBoxConflictForLegacyItem(record.item, currentOwnerUserId);
      });
  }

  protected loadLegacyReviewRecordsForRepair(ownerUserIds: string[]): LegacyRetryReviewItem[] {
    const dedupedByEntryId = new Map<string, LegacyRetryReviewItem>();

    for (const ownerUserId of ownerUserIds) {
      const key = this.getLegacyReviewStorageKey(ownerUserId);
      try {
        const raw = localStorage.getItem(key);
        if (!raw) {
          continue;
        }

        const records = JSON.parse(raw) as LegacyRetryReviewItem[];
        if (!Array.isArray(records)) {
          continue;
        }

        for (const record of records) {
          if (record.item.type !== 'blackbox') {
            continue;
          }

          const entry = record.item.data as BlackBoxEntry;
          if (!entry?.id) {
            continue;
          }

          const existing = dedupedByEntryId.get(entry.id);
          if (!existing || this.getLegacyBlackBoxRepairRank(record) > this.getLegacyBlackBoxRepairRank(existing)) {
            dedupedByEntryId.set(entry.id, record);
          }
        }
      } catch (error) {
        this.logger.debug('扫描 legacy review 黑匣子修复记录失败', {
          key,
          error,
        });
      }
    }

    return Array.from(dedupedByEntryId.values());
  }

  protected getLegacyBlackBoxRepairRank(record: LegacyRetryReviewItem): number {
    const entry = record.item.data as Partial<BlackBoxEntry> | undefined;
    const updatedAtMs = typeof entry?.updatedAt === 'string'
      ? Date.parse(entry.updatedAt)
      : Number.NaN;
    if (Number.isFinite(updatedAtMs)) {
      return updatedAtMs;
    }

    const quarantinedAtMs = Date.parse(record.quarantinedAt);
    return Number.isFinite(quarantinedAtMs) ? quarantinedAtMs : 0;
  }

  protected repairBlackBoxConflictForLegacyItem(
    item: RetryQueueItem,
    expectedUserId: string,
  ): void {
    if (item.type !== 'blackbox') {
      return;
    }

    const entry = item.data as BlackBoxEntry;
    if (!entry?.id || entry.userId !== expectedUserId) {
      return;
    }

    void this.blackBoxSync.markEntrySyncConflict(entry).catch((error: unknown) => {
      this.logger.warn('黑匣子隔离项本地 conflict 修复失败', {
        queueItemId: item.id,
        entryId: entry.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  protected isPendingBlackBoxEntry(value: unknown): value is BlackBoxEntry {
    if (!value || typeof value !== 'object') {
      return false;
    }

    const entry = value as Partial<BlackBoxEntry>;
    return typeof entry.id === 'string'
      && typeof entry.userId === 'string'
      && typeof entry.content === 'string'
      && typeof entry.date === 'string'
      && typeof entry.createdAt === 'string'
      && typeof entry.updatedAt === 'string'
      && typeof entry.isRead === 'boolean'
      && typeof entry.isCompleted === 'boolean'
      && typeof entry.isArchived === 'boolean'
      && (typeof entry.deletedAt === 'string' || entry.deletedAt === null)
      && entry.syncStatus === 'pending';
  }

  protected async markBlackBoxTerminalConflict(item: RetryQueueItem, reason: string): Promise<boolean> {
    if (item.type !== 'blackbox') {
      return true;
    }

    if (!this.isPendingBlackBoxEntry(item.data)) {
      return true;
    }

    const session = this.captureOwnerSession();
    try {
      await this.blackBoxSync.markEntrySyncConflict(item.data);
      return true;
    } catch (error) {
      this.captureTerminalRetryEvidenceFailure(
        session,
        item,
        this.legacyReviewFailureReasonFromError(error),
      );
      this.logger.warn('黑匣子终止态重试项本地 conflict 修复失败', {
        queueItemId: item.id,
        entryId: item.data.id,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  protected async persistTerminalRetryEvidence(item: RetryQueueItem, reason: string): Promise<boolean> {
    if (item.type === 'blackbox') {
      return await this.markBlackBoxTerminalConflict(item, reason);
    }

    const retryWindowEnded = reason === 'expired' || reason === 'max-retries';
    return this.quarantineLegacyRetryItem(item, reason, !retryWindowEnded && !this.conflictCenterCaptured.has(item));
  }

  private legacyReviewFailureReasonFromError(
    error: unknown,
    fallback: DurableLocalWriteReason = 'storage-failed',
  ): DurableLocalWriteReason {
    if (error instanceof SyntaxError) return 'corrupt-metadata';
    const reason = durableLocalWriteReasonFromError(error);
    return reason === 'generic-error' || reason === 'unknown' ? fallback : reason;
  }

  private captureTerminalRetryEvidenceFailure(
    session: { ownerUserId: string; epoch: number },
    item: RetryQueueItem,
    reason: DurableLocalWriteReason,
  ): void {
    try {
      // Never attribute terminal-evidence failures for a foreign or unknown owner
      // to the currently signed-in session.
      if (!item.sourceUserId || item.sourceUserId !== session.ownerUserId) return;
      this.captureDurableRetryQueueFailure(session, {
        stage: 'terminal-evidence',
        reason,
        entityType: item.type,
      });
    } catch {
      // Telemetry must not alter quarantine results or exception propagation.
    }
  }


  protected quarantineLegacyRetryItem(item: RetryQueueItem, reason: string, notify = true): boolean {
    const session = this.captureOwnerSession();
    const expectedFingerprint = buildMutationFingerprint(item);
    if (expectedFingerprint === null) {
      this.captureTerminalRetryEvidenceFailure(session, item, 'serialization-failed');
      this.logger.warn('保存 legacy retry 隔离记录失败：载荷无法通过无损 JSON 镜像校验', {
        itemId: item.id,
        reason,
      });
      return false;
    }
    const ownerUserId = this.resolveLegacyReviewOwnerUserId(item);
    const record: LegacyRetryReviewItem = {
      item: { ...item },
      reason,
      quarantinedAt: new Date().toISOString(),
      ownerUserId,
    };

    if (typeof localStorage === 'undefined') {
      this.captureTerminalRetryEvidenceFailure(session, item, 'unsupported');
      this.logger.warn('保存 legacy retry 隔离记录失败：localStorage 不可用', {
        itemId: item.id,
        reason,
      });
      return false;
    }

    const key = this.getLegacyReviewStorageKey(ownerUserId);
    try {
      const existing = localStorage.getItem(key);
      const records = existing ? JSON.parse(existing) as Array<LegacyRetryReviewItem & { retainedVersions?: LegacyRetryReviewItem[] }> : [];
      if (!Array.isArray(records)) {
        const shapeError = new Error('legacy review storage is not an array');
        this.captureTerminalRetryEvidenceFailure(session, item, 'corrupt-metadata');
        this.logger.warn('保存 legacy retry 隔离记录失败', { error: shapeError, itemId: item.id, reason });
        return false;
      }
      const previous = records.find(entry => entry.item.id === item.id);
      if (previous) {
        const versions = [previous, ...(previous.retainedVersions ?? [])];
        const strictFingerprint = buildMutationFingerprint(item);
        // A payload the strict serializer cannot prove is never treated as identical:
        // keep it as a retained version instead of silently swallowing it.
        if (strictFingerprint !== null
          && versions.some(version => version.reason === reason
            && buildMutationFingerprint(version.item) === strictFingerprint)) {
          this.refreshLegacyReviewCount();
          const currentOwner = this.getCurrentOwnerUserId();
          if (this.isCloudBackedUserId(currentOwner)) this.repairBlackBoxConflictForLegacyItem(item, currentOwner);
          return true;
        }
        // Keep the original queue/operation IDs, and retain later evidence inside
        // the same review envelope so existing backup identity contracts stay valid.
        previous.retainedVersions = [...(previous.retainedVersions ?? []), record];
      } else {
        records.push(record);
      }
      const serialized = JSON.stringify(records);
      const roundTrip: unknown = JSON.parse(serialized);
      // Never overwrite quarantine bytes with a lossy JSON projection (for example
      // a Map/Set/Date payload becoming {}); the caller will keep the source row.
      if (!this.hasMatchingLegacyReviewRecord(roundTrip, item, reason)) {
        this.captureTerminalRetryEvidenceFailure(session, item, 'serialization-failed');
        this.logger.warn('保存 legacy retry 隔离记录失败：JSON 往返后证据指纹不一致', {
          itemId: item.id,
          reason,
        });
        return false;
      }
      localStorage.setItem(key, serialized);
    } catch (error) {
      this.captureTerminalRetryEvidenceFailure(
        session,
        item,
        this.legacyReviewFailureReasonFromError(error),
      );
      this.logger.warn('保存 legacy retry 隔离记录失败', { error, itemId: item.id, reason });
      return false;
    }

    // setItem not throwing is not proof the record survived (quota eviction, another
    // tab overwriting, storage shims). Only a readback of the exact evidence may
    // authorize the caller to drop the active queue row.
    if (!this.isLegacyReviewQuarantinePersisted(key, item, reason)) {
      this.captureTerminalRetryEvidenceFailure(session, item, 'readback-mismatch');
      this.logger.warn('保存 legacy retry 隔离记录后读回不一致，保留原始行等待重试', {
        itemId: item.id,
        type: item.type,
        operation: item.operation,
        ownerUserId,
        reason,
      });
      // Reflect what storage really holds instead of an optimistically incremented count.
      this.refreshLegacyReviewCount();
      return false;
    }
    this.refreshLegacyReviewCount();

    const currentOwnerUserId = this.getCurrentOwnerUserId();
    if (this.isCloudBackedUserId(currentOwnerUserId)) {
      this.repairBlackBoxConflictForLegacyItem(item, currentOwnerUserId);
    }

    this.logger.warn('检测到需人工确认的 legacy retry 项，已隔离保留', {
      itemId: item.id,
      type: item.type,
      operation: item.operation,
      ownerUserId,
      reason,
    });

    if (notify && !this.legacyReviewWarningShown) {
      this.legacyReviewWarningShown = true;
      this.toast.warning('检测到待确认的离线同步数据', '旧版或跨账号的重试项已隔离保留，不会被静默丢弃');
    }

    return true;
  }

  /**
   * Readback proof for a quarantine write: the exact record for this queue id,
   * reason and evidence fingerprint must be readable from the same owner key.
   * Unprovable stored versions (throwing serializer) simply do not count as proof;
   * they never turn a failed readback into a success.
   */
  private isLegacyReviewQuarantinePersisted(
    key: string,
    item: RetryQueueItem,
    reason: string,
  ): boolean {
    let raw: string | null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      return false;
    }
    if (raw === null) return false;
    try {
      return this.hasMatchingLegacyReviewRecord(JSON.parse(raw) as unknown, item, reason);
    } catch {
      return false;
    }
  }

  private hasMatchingLegacyReviewRecord(
    parsed: unknown,
    item: RetryQueueItem,
    reason: string,
  ): boolean {
    if (!Array.isArray(parsed)) return false;
    // Strict mutation identity is required: an unprovable payload (null) can never
    // be confirmed by readback, so the caller keeps the original row.
    const expected = buildMutationFingerprint(item);
    if (expected === null) return false;
    const matches = (candidate: unknown): boolean => {
      if (!candidate || typeof candidate !== 'object' || !('item' in candidate)) return false;
      const version = candidate as LegacyRetryReviewItem;
      if (version.reason !== reason || !version.item || version.item.id !== item.id) return false;
      return buildMutationFingerprint(version.item) === expected;
    };
    return parsed.some(candidate => {
      if (matches(candidate)) return true;
      if (!candidate || typeof candidate !== 'object') return false;
      const retained = (candidate as { retainedVersions?: unknown }).retainedVersions;
      return Array.isArray(retained) && retained.some(matches);
    });
  }

  // ==================== 导出许可 / 归档标记存储 ====================

  private static readonly LEGACY_REVIEW_EXPORT_LIMIT = 8;

  private readOwnerLegacyReviewStorage(ownerUserId: string): LegacyRetryReviewStorageRead {
    if (typeof localStorage === 'undefined') {
      return { ok: false, error: 'localStorage is unavailable' };
    }
    try {
      return { ok: true, raw: localStorage.getItem(this.getLegacyReviewStorageKey(ownerUserId)) };
    } catch (error) {
      return {
        ok: false,
        error: `legacy retry review storage read failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** 严格读取当前 owner 的活动隔离记录；任何解析失败都返回 ok:false（fail-closed）。 */
  private readOwnerLegacyReviewRecords(
    ownerUserId: string,
  ): { ok: true; records: LegacyRetryReviewItem[] } | { ok: false } {
    let raw: string | null;
    try {
      raw = localStorage.getItem(this.getLegacyReviewStorageKey(ownerUserId));
    } catch {
      return { ok: false };
    }
    if (raw === null) return { ok: true, records: [] };

    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? { ok: true, records: parsed as LegacyRetryReviewItem[] }
        : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  private readLegacyReviewArchiveMarks(
    ownerUserId: string,
  ): { ok: true; marks: LegacyRetryReviewArchiveMark[] } | { ok: false; error: string } {
    let raw: string | null;
    try {
      raw = localStorage.getItem(ownerScopedLegacyRetryReviewArchiveStorageKey(ownerUserId));
    } catch (error) {
      return {
        ok: false,
        error: `legacy retry review archive read failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    try {
      return { ok: true, marks: parseLegacyRetryReviewArchiveStorageValue(raw, ownerUserId) };
    } catch (error) {
      return {
        ok: false,
        error: `legacy retry review archive is invalid: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private readLegacyReviewArchivedDigests(ownerUserId: string): LegacyRetryReviewArchiveRead {
    const marks = this.readLegacyReviewArchiveMarks(ownerUserId);
    return marks.ok
      ? { ok: true, digests: new Set(marks.marks.map(mark => mark.evidenceDigest)) }
      : { ok: false, error: marks.error };
  }

  private readLegacyReviewExportRegistry(
    ownerUserId: string,
  ): { ok: true; exports: LegacyReviewExportEntry[] } | { ok: false } {
    let raw: string | null;
    try {
      raw = localStorage.getItem(ownerScopedLegacyRetryReviewExportStorageKey(ownerUserId));
    } catch {
      return { ok: false };
    }
    if (raw === null) return { ok: true, exports: [] };

    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed['schemaVersion'] !== 1 || !Array.isArray(parsed['exports'])) {
        return { ok: false };
      }
      const exports = parsed['exports'];
      if (!exports.every(isLegacyReviewExportEntry)) return { ok: false };
      return { ok: true, exports };
    } catch {
      return { ok: false };
    }
  }

  private writeSerializedWithReadback(key: string, serialized: string): boolean {
    try {
      localStorage.setItem(key, serialized);
      return localStorage.getItem(key) === serialized;
    } catch {
      return false;
    }
  }

  private writeJsonWithReadback(key: string, value: unknown): boolean {
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch {
      return false;
    }
    return this.writeSerializedWithReadback(key, serialized);
  }

  /** 追加 overlay 标记（调用方已持有 owner 栅栏/锁）；从不改写活动隔离记录。 */
  private commitLegacyReviewArchiveMark(
    ownerUserId: string,
    operationId: string,
    evidenceDigest: string,
    target: LegacyRetryReviewItem,
    exportEntry: LegacyReviewExportEntry,
    markReason = target.reason,
    replacementOperationId?: string,
  ): LegacyReviewArchiveResult {
    const marksRead = this.readLegacyReviewArchiveMarks(ownerUserId);
    if (!marksRead.ok) return archiveFailure('archive-corrupt', operationId);

    const already = marksRead.marks.find(mark => mark.evidenceDigest === evidenceDigest);
    if (already) {
      if (already.replacementOperationId !== replacementOperationId) {
        return archiveFailure('identity-conflict', operationId);
      }
      this.refreshLegacyReviewCount();
      return { archived: true, reason: 'archived', operationId, archivedAt: already.archivedAt };
    }

    const archivedAt = new Date().toISOString();
    const mark: LegacyRetryReviewArchiveMark = {
      evidenceDigest,
      operationId: typeof target.item.operationId === 'string' && target.item.operationId.length > 0
        ? target.item.operationId
        : operationId,
      ...(replacementOperationId ? { replacementOperationId } : {}),
      id: target.item.id,
      reason: markReason,
      quarantinedAt: target.quarantinedAt,
      archivedAt,
      exportToken: exportEntry.token,
      exportedAt: exportEntry.exportedAt,
    };
    const merged = mergeLegacyRetryReviewArchiveMarks(marksRead.marks, [mark]);
    if (merged.overflow) return archiveFailure('archive-capacity', operationId);
    if (!this.writeSerializedWithReadback(
      ownerScopedLegacyRetryReviewArchiveStorageKey(ownerUserId),
      serializeLegacyRetryReviewArchiveMarks(merged.marks),
    )) {
      return archiveFailure('archive-write-failed', operationId);
    }

    this.refreshLegacyReviewCount();
    this.logger.warn('隔离证据已归档保留', { operationId, ownerUserId, archivedAt });
    return { archived: true, reason: 'archived', operationId, archivedAt };
  }

  /**
   * 指纹输入：保留记录/版本上的全部未知字段，仅剔除易变的 `item.retryCount`。
   */
  private legacyReviewEvidenceSnapshot(record: LegacyRetryReviewItem): unknown {
    const stripVolatile = (item: RetryQueueItem): Omit<RetryQueueItem, 'retryCount'> => {
      const { retryCount: _retryCount, ...evidence } = item;
      return evidence;
    };
    const { retainedVersions, ...recordRest } = record;
    return {
      ...recordRest,
      item: stripVolatile(record.item),
      retainedVersions: (retainedVersions ?? []).map(version => ({
        ...version,
        item: stripVolatile(version.item),
      })),
    };
  }

  /** 同步 SHA-256；无 await 窗口，避免摘要与写入之间被其他标签页改写。 */
  private computeLegacyReviewDigest(record: LegacyRetryReviewItem): string {
    try {
      // Only a value that survives a JSON round-trip unchanged may be digested:
      // Map/Set/Date/non-finite/class instances would otherwise collapse to a shared
      // canonical form and let an unproven archive mark hide (and later delete) source
      // bytes. Unprovable records return '' so every caller treats them as active.
      const strict = buildStrictJsonMirrorSignature(this.legacyReviewEvidenceSnapshot(record));
      return strict === null ? '' : `sha256:${sha256HexSync(strict)}`;
    } catch {
      return '';
    }
  }

  private findLegacyReviewRecordIndex(
    records: readonly LegacyRetryReviewItem[],
    operationId: string,
    evidenceDigest: string,
    ownerUserId: string,
  ): number | 'not-found' | 'evidence-changed' | 'owner-changed' {
    let locatorFound = false;
    let digestFound = false;
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!record || typeof record !== 'object' || !record.item) continue;
      const locatorMatches = record.item.operationId === operationId || record.item.id === operationId;
      if (locatorMatches) locatorFound = true;
      const digest = this.computeLegacyReviewDigest(record);
      if (this.getCurrentOwnerUserId() !== ownerUserId) return 'owner-changed';
      if (digest === evidenceDigest) {
        if (locatorMatches) return index;
        digestFound = true;
      }
    }
    return locatorFound || digestFound ? 'evidence-changed' : 'not-found';
  }
}

interface LegacyReviewExportEntry {
  token: string;
  exportedAt: string;
  itemCount: number;
  digests: string[];
}

function archiveFailure(
  reason: LegacyReviewArchiveResult['reason'],
  operationId: string,
): LegacyReviewArchiveResult {
  return { archived: false, reason, operationId };
}

function findLegacyReviewExportForDigest(
  exports: readonly LegacyReviewExportEntry[],
  evidenceDigest: string,
): LegacyReviewExportEntry | null {
  for (let index = exports.length - 1; index >= 0; index -= 1) {
    if (exports[index].digests.includes(evidenceDigest)) return exports[index];
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLegacyReviewExportEntry(value: unknown): value is LegacyReviewExportEntry {
  if (!isRecord(value)) return false;
  return typeof value['token'] === 'string' && value['token'].length > 0
    && typeof value['exportedAt'] === 'string'
    && typeof value['itemCount'] === 'number' && Number.isInteger(value['itemCount'])
    && Array.isArray(value['digests'])
    && value['digests'].every(digest => typeof digest === 'string' && digest.startsWith('sha256:'));
}
