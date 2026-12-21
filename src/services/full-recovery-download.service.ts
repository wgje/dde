import { computed, Injectable, inject, signal } from '@angular/core';
import { AuthService } from './auth.service';
import { DisasterBackupService } from './disaster-backup.service';
import { isBackupPreferenceEvidenceIncompleteError } from './disaster-backup-preference-evidence';
import { buildRawEvidencePackage } from './data-safety-export-evidence';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { captureRecoveryExportFailure } from './recovery-export-failure-telemetry';
import {
  isRetryQueueRawEvidenceIncomplete,
  isRetryQueueRawInspectError,
  retryQueueRawInspectReasonOf,
  type RetryQueueRawInspectReason,
} from './retry-queue-raw-evidence';

const OBJECT_URL_REVOKE_DELAY_MS = 1_000;

type FullRecoveryExportStage = 'projects' | 'build-blob' | 'create-url' | 'dispatch';
type FullRecoveryExportErrorCategory =
  | 'project-state'
  | 'backup'
  | 'auth-fence'
  | 'url'
  | 'download';

type FullRecoveryRawEvidenceState =
  | {
      kind: 'retry-queue';
      ownerUserId: string;
      fence: string | null;
      reason: RetryQueueRawInspectReason;
    }
  | {
      kind: 'raw-export';
      ownerUserId: string;
      fence: string | null;
    };

function buildDownloadFilename(prefix: string): string {
  return `${prefix}-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`;
}

/**
 * Exports the complete local recovery package without changing Gate or queue state.
 * The operation is owner-fenced and serialised so a recovery click cannot race a user switch
 * or create two downloads. It deliberately does not call any Gate mutation method.
 */
@Injectable({ providedIn: 'root' })
export class FullRecoveryDownloadService {
  private readonly auth = inject(AuthService);
  private readonly backup = inject(DisasterBackupService);
  private readonly logger = inject(LoggerService).category('FullRecoveryDownload');
  private readonly projectState = inject(ProjectStateService);
  private readonly toast = inject(ToastService);
  private readonly sentry = inject(SentryLazyLoaderService, { optional: true });
  readonly exporting = signal(false);
  private readonly rawEvidenceState = signal<FullRecoveryRawEvidenceState | null>(null);
  readonly rawEvidenceAvailable = computed(() => {
    const state = this.rawEvidenceState();
    const ownerUserId = this.auth.currentUserId();
    if (!state || !ownerUserId || state.ownerUserId !== ownerUserId) return false;
    try {
      return state.fence === this.auth.captureAuthIdentityFence();
    } catch {
      return false;
    }
  });

  async export(): Promise<void> {
    if (this.exporting()) return;
    this.exporting.set(true);
    this.rawEvidenceState.set(null);
    let stage: FullRecoveryExportStage = 'projects';
    let errorCategory: FullRecoveryExportErrorCategory = 'auth-fence';
    let capturedFence: string | null = null;
    const capturedOwner = this.auth.currentUserId();
    let fenceCaptured = false;
    try {
      capturedFence = this.auth.captureAuthIdentityFence();
      fenceCaptured = true;
      errorCategory = 'project-state';
      const projects = this.projectState.getProjectsWithCurrentData();

      stage = 'build-blob';
      errorCategory = 'backup';
      const { blob, deferredCloudUserState } = await this.backup.buildLocalBlob(projects, {
        autoBackupEnabled: false,
        autoBackupIntervalMs: 0,
        requireRestorableMemoryCoverage: true,
      });

      errorCategory = 'auth-fence';
      if (this.auth.captureAuthIdentityFence() !== capturedFence) {
        throw new Error('恢复包导出期间会话已变化');
      }

      stage = 'create-url';
      errorCategory = 'url';
      const url = URL.createObjectURL(blob);

      stage = 'dispatch';
      errorCategory = 'download';
      this.dispatchDownload(url, 'nanoflow-full-recovery');
      this.rawEvidenceState.set(null);
      if (deferredCloudUserState) {
        this.toast.warning('完整恢复包已导出', '云端状态本次未完整读取，包内 coverage 已标明限制。');
      } else {
        this.toast.success('完整恢复包已导出', '本地队列、冲突证据与恢复材料已包含。');
      }
    } catch (error) {
      const ownerUserId = this.auth.currentUserId();
      const reason = isRetryQueueRawInspectError(error) ? retryQueueRawInspectReasonOf(error) : null;
      this.rawEvidenceState.set(
        !ownerUserId
          ? null
          : isBackupPreferenceEvidenceIncompleteError(error)
            ? { kind: 'raw-export', ownerUserId, fence: capturedFence }
            : reason
              ? { kind: 'retry-queue', ownerUserId, fence: capturedFence, reason }
              : null,
      );
      // Never log the thrown error: backup/export errors can contain payload or URL data.
      this.logger.warn('完整恢复包导出失败', { stage, errorCategory });
      this.reportFailure(capturedOwner, capturedFence, fenceCaptured, { mode: 'full', stage, errorCategory,
        reason: reason ?? (isBackupPreferenceEvidenceIncompleteError(error) ? 'preference-evidence-incomplete' : undefined) });
      this.toast.error('完整恢复包导出失败', '本地材料仍保留，请重试。');
      throw error;
    } finally {
      this.exporting.set(false);
    }
  }

  /**
   * Explicit inspect-only export for the two RetryQueue persistence surfaces.
   * This never selects a winner and never writes either source back into the queue.
   */
  async exportRawEvidence(): Promise<void> {
    if (this.exporting()) return;
    this.exporting.set(true);
    const stage = 'raw-evidence';
    let errorCategory: 'availability' | 'owner' | 'read' | 'download' = 'availability';
    const capturedOwner = this.auth.currentUserId();
    let capturedFence: string | null = null;
    let fenceCaptured = false;
    try {
      const rawState = this.rawEvidenceState();
      if (!this.rawEvidenceAvailable() || !rawState) {
        throw new Error('RetryQueue raw evidence is not available');
      }
      errorCategory = 'owner';
      const fence = this.auth.captureAuthIdentityFence();
      capturedFence = fence;
      fenceCaptured = true;
      const ownerUserId = this.auth.currentUserId();
      if (!ownerUserId) {
        throw new Error('RetryQueue raw evidence requires an owner');
      }

      errorCategory = 'read';
      let evidence: unknown;
      let incomplete = true;
      if (rawState.kind === 'retry-queue') {
        const queueEvidence = await this.backup.readRetryQueueRawEvidenceForFailure(
          { ownerUserId, authFence: fence },
          rawState.reason,
        );
        evidence = queueEvidence;
        incomplete = isRetryQueueRawEvidenceIncomplete(queueEvidence);
      } else {
        const raw = await this.backup.readRawExportEvidence(
          () => this.projectState.getProjectsWithCurrentData(),
          { ownerUserId, authFence: fence },
        );
        evidence = buildRawEvidencePackage({
          exportedAt: new Date().toISOString(),
          ownerUserId,
          reason: 'preference-evidence-incomplete',
          source: raw.source,
          localState: raw.localState,
        });
      }
      if (this.auth.captureAuthIdentityFence() !== fence || this.auth.currentUserId() !== ownerUserId) {
        errorCategory = 'owner';
        throw new Error('Raw evidence owner changed');
      }

      errorCategory = 'download';
      const blob = new Blob([JSON.stringify(evidence, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      this.dispatchDownload(url, 'nanoflow-retry-queue-raw-evidence');
      this.rawEvidenceState.set(null);
      this.toast.warning(
        incomplete ? '原始证据已导出（读取不完整）' : '原始证据已导出',
        '仅供检查，不能直接恢复。',
      );
    } catch (error) {
      // Never log the thrown error: queue evidence can contain payload data.
      this.logger.warn('RetryQueue 原始证据导出失败', { stage, errorCategory });
      if (errorCategory !== 'availability' && errorCategory !== 'owner') {
        this.reportFailure(capturedOwner, capturedFence, fenceCaptured, { mode: 'raw', stage, errorCategory });
      }
      this.toast.error('原始证据导出失败', '原始材料仍保留，请重试。');
      throw error;
    } finally {
      this.exporting.set(false);
    }
  }

  private reportFailure(owner: string | null, fence: string | null, fenceCaptured: boolean, metadata: Record<string, unknown>): void {
    try {
      if (!owner || this.auth.currentUserId() !== owner || !fenceCaptured
        || this.auth.captureAuthIdentityFence() !== fence) return;
      captureRecoveryExportFailure(this.sentry, metadata);
    } catch { /* Owner cancellation and observability failure stay local. */ }
  }

  private dispatchDownload(url: string, filenamePrefix: string): void {
    let anchor: HTMLAnchorElement | null = null;
    try {
      anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = buildDownloadFilename(filenamePrefix);
      document.body.appendChild(anchor);
      anchor.click();
    } finally {
      try {
        anchor?.remove();
      } finally {
        this.scheduleObjectUrlRevoke(url);
      }
    }
  }

  private scheduleObjectUrlRevoke(url: string): void {
    // Chrome may still be consuming the blob when click() returns.
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Cleanup is best effort; it must not turn a dispatched download into a failure.
      }
    }, OBJECT_URL_REVOKE_DELAY_MS);
  }
}
