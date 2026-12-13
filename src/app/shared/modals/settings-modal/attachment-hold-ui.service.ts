import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { ActionQueueService } from '../../../../services/action-queue.service';
import { AttachmentUploadOutboxService } from '../../../../services/attachment-upload-outbox.service';
import { AttachmentRestoreHoldRegistryService } from '../../../../services/attachment-restore-hold-registry.service';
import { RetryQueueService } from '../../../core/services/sync/retry-queue.service';
import { AuthService } from '../../../../services/auth.service';
import {
  AttachmentRestoreHoldReconcileIdentityError,
  AttachmentRestoreHoldReconciliationService,
  type AttachmentRestoreHoldReconcileOutcome,
  type AttachmentRestoreHoldVerifyOutcome,
} from '../../../../services/attachment-restore-hold-reconciliation.service';
import type {
  AttachmentRestoreHoldRegistryPhase,
  AttachmentRestoreHoldRegistryRecord,
  AttachmentRestoreHoldRegistryReleaseMode,
} from '../../../../services/attachment-restore-hold-registry.types';

const TERMINAL_PHASES = new Set<AttachmentRestoreHoldRegistryPhase>(['released', 'abandoned', 'settled', 'not-required']);
export interface AttachmentHoldEntryView {
  runId: string;
  status: string;
  detail: string;
  modes: readonly AttachmentRestoreHoldRegistryReleaseMode[];
  /** Read-back only; never repeats a release or adopts an unknown digest. */
  canVerify: boolean;
  /** Set only after a fresh read-back proved the same abandoned hold is still holding. */
  canRetryAbandoned?: boolean;
}

export type AttachmentHoldAction =
  | { kind: 'release'; runId: string; mode: AttachmentRestoreHoldRegistryReleaseMode }
  | { kind: 'verify'; runId: string }
  | { kind: 'retry-abandoned'; runId: string }
  | { kind: 'refresh' };

/** Only a durable unknown/not-ready release has server evidence worth reading back. */
export function attachmentHoldCanVerify(record: AttachmentRestoreHoldRegistryRecord): boolean {
  return record.origin === 'live' && record.expectedDigest !== null && record.release !== null
    && (record.phase === 'needs-review' || record.phase === 'release-pending')
    && (record.release.result === 'unknown' || record.release.result === 'not-ready');
}

/** Retry only after verify proved the same uncertain abandoned hold is still holding. */
export function attachmentHoldCanRetryAbandoned(
  record: AttachmentRestoreHoldRegistryRecord,
  verifiedHolding: boolean,
): boolean {
  return verifiedHolding && record.origin === 'live' && record.expectedDigest !== null
    && record.objectCount !== null && record.abandonEvidence !== null
    && (record.phase === 'needs-review' || record.phase === 'release-pending')
    && record.release?.mode === 'abandoned'
    && (record.release.result === 'unknown' || record.release.result === 'not-ready');
}

/** Only live, holding, digest-backed records with local completion can be released. */
export function attachmentHoldReleaseModes(
  record: AttachmentRestoreHoldRegistryRecord,
  settlement: 'unknown' | 'pending' | 'settled',
): readonly AttachmentRestoreHoldRegistryReleaseMode[] {
  if (record.origin !== 'live' || TERMINAL_PHASES.has(record.phase)) return [];
  if (!record.expectedDigest || record.serverState !== 'holding') return [];
  if (record.phase === 'abandon-pending') return record.abandonEvidence ? ['abandoned'] : [];
  if (record.phase !== 'restored-local' && record.phase !== 'release-pending') return [];
  if (!record.history.some(entry => entry.code === 'restore-completed')) return [];
  return settlement === 'settled' ? ['published', 'settled'] : ['settled'];
}

export function attachmentHoldStatus(record: AttachmentRestoreHoldRegistryRecord): string {
  if (record.origin !== 'live') return '导入证据（只读）';
  if (TERMINAL_PHASES.has(record.phase)) return '已结束';
  switch (record.phase) {
    case 'restored-local': return '本地已恢复';
    case 'release-pending': return '待释放';
    case 'abandon-pending': return '待放弃';
    case 'restore-running': return '恢复进行中';
    case 'held': return '保护中';
    case 'acquiring': return '建立保护中';
    case 'unconfirmed': return '结果未确认';
    case 'stale': return '服务端不一致';
    case 'conflict':
    case 'needs-review': return '需人工核对';
    case 'server-missing': return '服务端缺失';
    case 'imported-unverified': return '导入未核对';
    default: return '需人工核对';
  }
}

function describeOutcome(outcome: AttachmentRestoreHoldReconcileOutcome): string {
  switch (outcome.kind) {
    case 'released': return '保护已释放';
    case 'already-released': return '保护已释放';
    case 'held': return '服务端仍保留保护，请稍后再试';
    case 'unconfirmed': return outcome.persisted ? '释放结果未确认，已保留记录' : '释放结果未确认，记录未写入，请勿重复操作';
    case 'refused':
      switch (outcome.reason) {
        case 'owner-mismatch':
        case 'identity-changed': return '登录状态已变化，请重新打开';
        case 'imported-evidence-read-only': return '导入证据只读';
        case 'release-authority-missing': return '缺少本地恢复完成凭证';
        case 'abandon-evidence-missing': return '缺少回滚凭证';
        case 'missing-expected-digest': return '缺少校验摘要';
        case 'release-inflight-conflict': return '已有其他释放操作进行中';
        case 'registry-integrity-error': return '记录损坏，请先导出核对';
        default: return '当前状态不可释放，请刷新后再看';
      }
  }
}

@Injectable()
export class AttachmentHoldUiService {
  private readonly auth = inject(AuthService);
  private readonly reconciliation = inject(AttachmentRestoreHoldReconciliationService);
  private readonly registry = inject(AttachmentRestoreHoldRegistryService);
  private readonly retryQueue = inject(RetryQueueService, { optional: true });
  private readonly actionQueue = inject(ActionQueueService);
  private readonly uploads = inject(AttachmentUploadOutboxService);
  private refreshGeneration = 0;
  private releaseGeneration = 0;
  private verifyGeneration = 0;
  private readonly retryableAbandonedRunIds = signal<ReadonlySet<string>>(new Set());

  readonly records = signal<readonly AttachmentRestoreHoldRegistryRecord[]>([]);
  readonly settlement = signal<'unknown' | 'pending' | 'settled'>('unknown');
  readonly loading = signal(false);
  readonly busyRunId = signal<string | null>(null);
  readonly notice = signal('');
  readonly error = signal('');
  readonly malformedCount = signal(0);
  readonly visible = computed(() => this.records().length > 0 || this.malformedCount() > 0
    || this.error() !== '' || this.notice() !== '');

  readonly entries = computed<readonly AttachmentHoldEntryView[]>(() => {
    const settlement = this.settlement();
    const rows: AttachmentHoldEntryView[] = this.records().map(record => ({
      runId: record.runId,
      status: attachmentHoldStatus(record),
      detail: [
        record.objectCount === null ? null : `${record.objectCount} 个对象`,
        record.missingCount ? `缺失 ${record.missingCount}` : null,
        record.updatedAt.slice(5, 16).replace('T', ' '),
      ].filter(Boolean).join(' · '),
      modes: attachmentHoldReleaseModes(record, settlement),
      canVerify: attachmentHoldCanVerify(record)
        && !attachmentHoldCanRetryAbandoned(record, this.retryableAbandonedRunIds().has(record.runId)),
      canRetryAbandoned: attachmentHoldCanRetryAbandoned(record, this.retryableAbandonedRunIds().has(record.runId)),
    }));
    if (this.malformedCount() > 0) {
      rows.push({ runId: 'malformed', status: '记录损坏', detail: `${this.malformedCount()} 条无法解析`, modes: [], canVerify: false, canRetryAbandoned: false });
    }
    return rows;
  });

  constructor() {
    effect(() => {
      const owner = this.auth.currentUserId();
      if (!owner) {
        this.clearForOwnerChange();
        return;
      }
      void this.refresh(false);
    });
  }

  async refresh(clearMessages = true): Promise<void> {
    const owner = this.auth.currentUserId();
    if (!owner) {
      this.clearForOwnerChange();
      return;
    }
    const fence = this.auth.captureAuthIdentityFence();
    const generation = ++this.refreshGeneration;
    this.loading.set(true);
    if (clearMessages) {
      this.notice.set('');
      this.error.set('');
    }
    try {
      const result = await this.readUnresolved(owner, fence, generation);
      if (!this.isRefreshCurrent(owner, fence, generation)) {
        if (generation === this.refreshGeneration && !this.isIdentityCurrent(owner, fence)) this.clearForOwnerChange();
        return;
      }
      this.records.set(result.records);
      this.malformedCount.set(result.malformedCount);
      if (result.migrationRejected > 0) this.error.set('部分历史保护记录无法解析，请导出核对');
      await this.readSettlement(owner, fence, generation);
      if (!this.isRefreshCurrent(owner, fence, generation)) {
        if (generation === this.refreshGeneration && !this.isIdentityCurrent(owner, fence)) this.clearForOwnerChange();
        return;
      }
    } catch (error) {
      if (generation !== this.refreshGeneration) return;
      if (error instanceof AttachmentRestoreHoldReconcileIdentityError
        || !this.isIdentityCurrent(owner, fence)) {
        this.clearForOwnerChange();
        return;
      }
      this.error.set('附件恢复保护状态读取失败');
    } finally {
      if (generation === this.refreshGeneration) this.loading.set(false);
    }
  }

  async release(runId: string, mode: AttachmentRestoreHoldRegistryReleaseMode): Promise<void> {
    const owner = this.auth.currentUserId();
    if (!owner || this.busyRunId()) return;
    const fence = this.auth.captureAuthIdentityFence();
    const generation = ++this.releaseGeneration;
    const record = this.records().find(candidate => candidate.runId === runId);
    if (!record) {
      this.notice.set('当前状态不可释放，请刷新后再看');
      return;
    }
    this.busyRunId.set(runId);
    this.notice.set('');
    this.error.set('');
    try {
      // The rendered settlement is advisory. Re-measure after the outbox wait
      // so a queue item that arrived after the last refresh cannot be released.
      const currentSettlement = await this.measureSettlement(owner, fence);
      if (!this.isReleaseCurrent(owner, fence, generation)) {
        if (generation === this.releaseGeneration && !this.isIdentityCurrent(owner, fence)) this.clearForOwnerChange();
        return;
      }
      if (!attachmentHoldReleaseModes(record, currentSettlement).includes(mode)) {
        this.notice.set('当前状态不可释放，请刷新后再看');
        return;
      }
      const outcome = await this.reconciliation.release({ ownerUserId: owner, runId, mode });
      if (!this.isReleaseCurrent(owner, fence, generation)) {
        if (generation === this.releaseGeneration && !this.isIdentityCurrent(owner, fence)) this.clearForOwnerChange();
        return;
      }
      this.notice.set(describeOutcome(outcome));
    } catch {
      if (generation !== this.releaseGeneration) return;
      if (!this.isIdentityCurrent(owner, fence)) {
        this.clearForOwnerChange();
        return;
      }
      this.error.set('释放请求未完成，请保留现场后重试');
    } finally {
      if (generation !== this.releaseGeneration) return;
      if (!this.isIdentityCurrent(owner, fence)) {
        this.clearForOwnerChange();
        return;
      }
      this.busyRunId.set(null);
      void this.refresh(false);
    }
  }

  /** Retry only a verified-holding abandoned intent; the coordinator reads again. */
  async retryAbandoned(runId: string): Promise<void> {
    const owner = this.auth.currentUserId();
    if (!owner || this.busyRunId()) return;
    const fence = this.auth.captureAuthIdentityFence();
    const generation = ++this.releaseGeneration;
    const record = this.records().find(candidate => candidate.runId === runId);
    if (!record || !attachmentHoldCanRetryAbandoned(record, this.retryableAbandonedRunIds().has(runId))) {
      this.notice.set('请先核对，确认服务端仍在保护后再重试');
      return;
    }
    this.busyRunId.set(runId);
    this.notice.set('');
    this.error.set('');
    try {
      const outcome = await this.reconciliation.retryAbandonedAfterHolding(owner, runId);
      if (!this.isReleaseCurrent(owner, fence, generation)) {
        if (generation === this.releaseGeneration && !this.isIdentityCurrent(owner, fence)) this.clearForOwnerChange();
        return;
      }
      this.forgetRetryableAbandoned(runId);
      this.notice.set(describeOutcome(outcome));
    } catch {
      if (generation !== this.releaseGeneration) return;
      if (!this.isIdentityCurrent(owner, fence)) {
        this.clearForOwnerChange();
        return;
      }
      this.error.set('重试放弃未完成，请保留现场后再核对');
    } finally {
      if (generation !== this.releaseGeneration) return;
      if (!this.isIdentityCurrent(owner, fence)) {
        this.clearForOwnerChange();
        return;
      }
      this.busyRunId.set(null);
      void this.refresh(false);
    }
  }

  /** Read server evidence and settle a durable unknown receipt; never retries release. */
  async verifyServerRelease(runId: string): Promise<void> {
    const owner = this.auth.currentUserId();
    if (!owner || this.busyRunId()) return;
    const fence = this.auth.captureAuthIdentityFence();
    const generation = ++this.verifyGeneration;
    const record = this.records().find(candidate => candidate.runId === runId);
    if (!record || !attachmentHoldCanVerify(record)) {
      this.notice.set('当前状态不可核对，请刷新后再看');
      return;
    }
    this.busyRunId.set(runId);
    this.notice.set('');
    this.error.set('');
    try {
      const outcome = await this.reconciliation.verifyServerRelease(owner, runId);
      if (!this.isVerifyCurrent(owner, fence, generation)) {
        if (generation === this.verifyGeneration && !this.isIdentityCurrent(owner, fence)) this.clearForOwnerChange();
        return;
      }
      this.applyVerifyOutcome(runId, outcome);
    } catch {
      if (generation !== this.verifyGeneration) return;
      if (!this.isIdentityCurrent(owner, fence)) {
        this.clearForOwnerChange();
        return;
      }
      this.error.set('核对未完成，已保留记录');
    } finally {
      if (generation !== this.verifyGeneration) return;
      if (!this.isIdentityCurrent(owner, fence)) {
        this.clearForOwnerChange();
        return;
      }
      this.busyRunId.set(null);
      void this.refresh(false);
    }
  }

  /** One owner snapshot; no terminal history can hide a later unresolved run. */
  private async readUnresolved(
    ownerUserId: string,
    fence: string,
    generation: number,
  ): Promise<{
    records: readonly AttachmentRestoreHoldRegistryRecord[];
    malformedCount: number;
    migrationRejected: number;
  }> {
    const migration = await this.registry.migrateLegacyUnconfirmed(ownerUserId);
    this.assertRefreshIdentity(ownerUserId, fence, generation);
    const snapshot = await this.registry.exportSnapshot(ownerUserId);
    this.assertRefreshIdentity(ownerUserId, fence, generation);
    return {
      records: snapshot.records.filter(record => !TERMINAL_PHASES.has(record.phase)),
      malformedCount: snapshot.malformed.length,
      migrationRejected: migration.rejected,
    };
  }

  /** Sync queue, retries, dead letters and attachment uploads must all be settled. */
  private async readSettlement(ownerUserId: string, fence: string, generation: number): Promise<void> {
    const settlement = await this.measureSettlement(ownerUserId, fence);
    if (!this.isRefreshCurrent(ownerUserId, fence, generation)) return;
    this.settlement.set(settlement);
  }

  /** Read every settlement input only after the asynchronous outbox count. */
  private async measureSettlement(
    ownerUserId: string,
    fence: string,
  ): Promise<'unknown' | 'pending' | 'settled'> {
    let pendingUploads: number;
    try {
      pendingUploads = await this.uploads.countPendingUploads(ownerUserId);
    } catch {
      return 'unknown';
    }
    if (!this.isIdentityCurrent(ownerUserId, fence)) return 'unknown';
    const queueLoaded = this.actionQueue.getCurrentOwnerStorageLoadState() === 'loaded';
    const queueEmpty = this.actionQueue.pendingActions().length === 0;
    const deadLettersEmpty = this.actionQueue.deadLetterQueue().length === 0;
    const queueHealthy = !this.actionQueue.queueFrozen() && !this.actionQueue.storageFailure();
    const retrySnapshot = this.retryQueue?.getOwnerItemsSnapshot(ownerUserId);
    const retryReady = retrySnapshot?.status === 'ready';
    const retryEmpty = retryReady && retrySnapshot.items.length === 0;
    if (!queueLoaded || !queueHealthy || !retryReady) return 'unknown';
    return queueEmpty && deadLettersEmpty && retryEmpty && pendingUploads === 0 ? 'settled' : 'pending';
  }

  private isIdentityCurrent(ownerUserId: string, fence: string): boolean {
    return this.auth.currentUserId() === ownerUserId
      && this.auth.captureAuthIdentityFence() === fence;
  }

  private isRefreshCurrent(ownerUserId: string, fence: string, generation: number): boolean {
    return generation === this.refreshGeneration && this.isIdentityCurrent(ownerUserId, fence);
  }

  private isReleaseCurrent(ownerUserId: string, fence: string, generation: number): boolean {
    return generation === this.releaseGeneration && this.isIdentityCurrent(ownerUserId, fence);
  }

  private isVerifyCurrent(ownerUserId: string, fence: string, generation: number): boolean {
    return generation === this.verifyGeneration && this.isIdentityCurrent(ownerUserId, fence);
  }

  private assertRefreshIdentity(ownerUserId: string, fence: string, generation: number): void {
    if (!this.isRefreshCurrent(ownerUserId, fence, generation)) {
      throw new AttachmentRestoreHoldReconcileIdentityError('identity-changed');
    }
  }

  private applyVerifyOutcome(runId: string, outcome: AttachmentRestoreHoldVerifyOutcome): void {
    if (outcome.kind === 'confirmed') {
      this.forgetRetryableAbandoned(runId);
      this.notice.set('已确认保护已释放');
      return;
    }
    if (outcome.kind === 'holding') {
      const current = this.records().find(candidate => candidate.runId === runId);
      if (current && attachmentHoldCanRetryAbandoned(current, true)) {
        this.rememberRetryableAbandoned(runId);
        this.notice.set('服务端仍保留保护，可重试放弃');
      } else {
        this.forgetRetryableAbandoned(runId);
        this.notice.set('服务端仍保留保护');
      }
      return;
    }
    this.forgetRetryableAbandoned(runId);
    this.notice.set(outcome.kind === 'refused'
      ? '当前记录不支持核对，请刷新后再看'
      : '仍无法确认释放结果，已保留记录');
  }

  private rememberRetryableAbandoned(runId: string): void {
    const next = new Set(this.retryableAbandonedRunIds());
    next.add(runId);
    this.retryableAbandonedRunIds.set(next);
  }

  private forgetRetryableAbandoned(runId: string): void {
    if (!this.retryableAbandonedRunIds().has(runId)) return;
    const next = new Set(this.retryableAbandonedRunIds());
    next.delete(runId);
    this.retryableAbandonedRunIds.set(next);
  }

  private clearForOwnerChange(): void {
    this.refreshGeneration += 1;
    this.releaseGeneration += 1;
    this.verifyGeneration += 1;
    this.records.set([]);
    this.malformedCount.set(0);
    this.settlement.set('unknown');
    this.notice.set('');
    this.error.set('');
    this.busyRunId.set(null);
    this.loading.set(false);
    this.retryableAbandonedRunIds.set(new Set());
  }
}
