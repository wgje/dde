import { Injectable, Injector, inject } from '@angular/core';
import { APP_LIFECYCLE_CONFIG } from '../config/app-lifecycle.config';
import { withLifecycleTimeout } from './app-lifecycle-timing.helpers';
import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { ToastService } from './toast.service';
import { BeforeUnloadManagerService } from './before-unload-manager.service';
import { SyncCoordinatorService } from './sync-coordinator.service';
import { verifyReloadCheckpoint, type ReloadCapturedWitness } from './local-reload-checkpoint.helpers';
import { ProjectStateService } from './project-state.service';
import { DisasterBackupService } from './disaster-backup.service';
import type { AppResumeReason } from './app-lifecycle-orchestrator.service';

type LifecycleBreadcrumb = (
  message: 'lifecycle.version-reload.activate-ok' | 'lifecycle.version-reload.activate-failed',
  reason: 'manual',
  extra?: Record<string, unknown>,
) => void;

const AUTO_RELOAD_COUNTER_KEY = 'nanoflow.lifecycle.auto-reload';

@Injectable({ providedIn: 'root' })
export class AppLifecycleReloadCoordinator {
  private readonly logger = inject(LoggerService).category('LifecycleOrchestrator');
  private readonly sentryLazyLoader = inject(SentryLazyLoaderService);
  private readonly toast = inject(ToastService);
  private readonly beforeUnloadManager = inject(BeforeUnloadManagerService);
  private readonly syncCoordinator = inject(SyncCoordinatorService, { optional: true });
  private readonly injector = inject(Injector);

  private autoReloadQuotaReserved = false;
  private autoReloadTimer: ReturnType<typeof setTimeout> | null = null;

  triggerVersionReload(
    _addLifecycleBreadcrumb: LifecycleBreadcrumb,
    resetVersionPrompt: () => void,
  ): Promise<void> {
    return this.performManualReload(resetVersionPrompt);
  }

  triggerAssetRecovery(): Promise<void> {
    return this.performManualReload(() => {}, () => this.reloadAssetRecoveryPage());
  }

  private async performManualReload(resetVersionPrompt: () => void, navigate?: () => void): Promise<void> {
    const syncCoordinator = this.syncCoordinator;
    let barrier: Awaited<ReturnType<SyncCoordinatorService['beginReloadCheckpointBarrier']>> | null = null;
    let witness: ReloadCapturedWitness | null = null;
    let allowReload = false;
    let deferred = false;
    const defer = (reason: string, message: string, error?: unknown): void => {
      if (deferred) return;
      deferred = true;
      this.deferManualReload(reason, message, error);
    };
    try {
      if (!this.isOnlineForReload()) {
        defer('offline-before-barrier', '当前处于离线状态，本地改动与待同步队列已保留');
        resetVersionPrompt();
        return;
      }
      if (!syncCoordinator) {
        defer('sync-unavailable', '本地同步状态尚未就绪，请稍后重试');
        resetVersionPrompt();
        return;
      }
      barrier = await syncCoordinator.beginReloadCheckpointBarrier(
        APP_LIFECYCLE_CONFIG.SW_UPDATE_CHECK_TIMEOUT_MS,
      );
      witness = await this.buildReloadWitness(syncCoordinator);
      if (!witness) {
        defer('witness-missing', '本地改动尚未保存完成，请稍后重试');
        resetVersionPrompt();
        return;
      }
      if (!syncCoordinator.isReloadWitnessStillCurrent(witness)) {
        defer('witness-changed', '检测到新的本地输入，请保存后再更新');
        resetVersionPrompt();
        return;
      }
      if (!this.isOnlineForReload()) {
        defer('offline-after-witness', '当前处于离线状态，本地改动与待同步队列已保留');
        resetVersionPrompt();
        return;
      }
      allowReload = true;
    } catch (err) {
      defer('checkpoint-failed', '本地改动尚未完成安全验证，请保存后再更新', err);
      resetVersionPrompt();
    } finally {
      if (barrier) {
        try { await barrier.release(); } catch (releaseError) {
          allowReload = false;
          defer('barrier-release-failed', '本地改动尚未完成安全验证，请保存后再更新', releaseError);
          resetVersionPrompt();
        }
      }
    }
    try {
      if (!allowReload || !syncCoordinator || !witness) return;
      // No await may appear between this post-release fence and navigation.
      if (!syncCoordinator.isReloadWitnessStillCurrentAfterBarrierRelease(witness)) {
        defer('witness-changed-after-release', '释放更新屏障期间检测到新的本地输入，请保存后再更新');
        resetVersionPrompt();
        return;
      }
      // Normal deployment upgrades must preserve NGSW's ready assets, offline
      // caches and the user's durable queues. Cache repair is a separate path.
      this.reloadVerifiedVersionPage(navigate);
    } catch (err) {
      defer('navigation-failed', '页面更新失败，本地数据已保留，请重试', err);
      resetVersionPrompt();
    }
  }

  /**
   * Capture, snapshot write, durable read-back and activation all run under the
   * same writer barrier. The witness never crosses a releasable quiescence gap.
   */
  private async buildReloadWitness(
    syncCoordinator: SyncCoordinatorService,
  ): Promise<ReloadCapturedWitness | null> {
    const witness = await this.prepareReloadWitness(syncCoordinator);
    const projectState = this.injector.get(ProjectStateService, null);
    const disasterBackup = this.injector.get(DisasterBackupService, null);
    if (!projectState || !disasterBackup) return null;
    const projects = projectState.getProjectsWithCurrentData();
    await withLifecycleTimeout(
      syncCoordinator.persistLocalSnapshotForReload('pwa-version-reload'),
      APP_LIFECYCLE_CONFIG.SW_UPDATE_CHECK_TIMEOUT_MS,
    );
    const [durableQueue, backup] = await Promise.all([
      withLifecycleTimeout(
        syncCoordinator.readDurableQueueWitness(witness.ownerUserId),
        APP_LIFECYCLE_CONFIG.SW_UPDATE_CHECK_TIMEOUT_MS,
      ),
      withLifecycleTimeout(
        disasterBackup.buildLocalReloadCheckpoint(projects, witness.ownerUserId),
        APP_LIFECYCLE_CONFIG.SW_UPDATE_CHECK_TIMEOUT_MS,
      ),
    ]);
    const proof = verifyReloadCheckpoint(witness, {
      projects: backup.projects,
      actionQueue: durableQueue.actionQueue,
      retryQueue: backup.retryQueue,
      deadLetters: durableQueue.deadLetters,
      cursors: backup.cursors,
      metadata: backup.metadata,
    });
    if (!proof.ok) {
      this.logger.warn('Version reload local checkpoint incomplete', {
        reason: proof.reason,
        projectCount: proof.projectCount,
        actionQueueCount: proof.actionQueueCount,
        retryQueueCount: proof.retryQueueCount,
        deadLetterCount: proof.deadLetterCount,
        cursorCount: proof.cursorCount,
      });
      return null;
    }
    return witness;
  }

  private async prepareReloadWitness(
    syncCoordinator: SyncCoordinatorService,
  ): Promise<ReloadCapturedWitness> {
    const hasPending = syncCoordinator.hasPendingLocalChanges();
    if (hasPending) await this.persistRetryQueue(syncCoordinator);
    let witness = await withLifecycleTimeout(
      syncCoordinator.captureReloadWitness(), APP_LIFECYCLE_CONFIG.SW_UPDATE_CHECK_TIMEOUT_MS,
    );
    if (!hasPending && witness.retryQueue.length > 0) {
      await this.persistRetryQueue(syncCoordinator);
      witness = await withLifecycleTimeout(
        syncCoordinator.captureReloadWitness(), APP_LIFECYCLE_CONFIG.SW_UPDATE_CHECK_TIMEOUT_MS,
      );
    }
    return witness;
  }

  private persistRetryQueue(syncCoordinator: SyncCoordinatorService): Promise<void> {
    return withLifecycleTimeout(
      syncCoordinator.persistRetryQueueForReload(),
      APP_LIFECYCLE_CONFIG.SW_UPDATE_CHECK_TIMEOUT_MS,
    );
  }

  private reloadVersionPage(): void {
    window.location.reload();
  }

  private reloadAssetRecoveryPage(): void {
    const url = new URL(window.location.href);
    // This is an explicit retry of the document. The startup watchdog keeps
    // its own one-retry guard if boot fails after this navigation.
    url.searchParams.set('ngsw-bypass', '');
    window.location.replace(url.href);
  }

  /**
   * Verified navigation: every witness/owner fence has passed, so exactly one unload
   * confirmation may be skipped. A failed navigation must not leave the skip armed.
   */
  private reloadVerifiedVersionPage(navigate: () => void = () => this.reloadVersionPage()): void {
    this.beforeUnloadManager.suppressNextConfirmation();
    try {
      navigate();
    } catch (error) {
      this.beforeUnloadManager.clearSuppressedConfirmation();
      throw error;
    }
  }

  maybeScheduleAutoReload(
    reason: AppResumeReason,
    error: unknown,
    consecutiveFailures: number,
  ): void {
    if (this.autoReloadQuotaReserved) return;
    if (consecutiveFailures < APP_LIFECYCLE_CONFIG.AUTO_RELOAD_FAILURE_THRESHOLD) return;
    if (!this.isOnlineForReload()) return;
    if (!this.consumeAutoReloadQuota()) return;

    this.autoReloadQuotaReserved = true;

    this.toast.warning(
      '恢复失败',
      '系统将自动刷新页面以恢复稳定状态',
      { duration: 2500 },
    );

    this.sentryLazyLoader.captureMessage('Lifecycle auto reload scheduled', {
      level: 'warning',
      tags: {
        operation: 'lifecycle.auto-reload',
        reason,
        failureKind: 'pipeline-exception',
      },
      extra: {
        errorType: error instanceof Error ? 'Error' : 'non-error',
        consecutiveFailures,
      },
    });

    this.autoReloadTimer = setTimeout(() => {
      this.autoReloadTimer = null;
      void this.performAutomaticReload(reason);
    }, 1500);
  }

  private async performAutomaticReload(_reason: AppResumeReason): Promise<void> {
    const syncCoordinator = this.syncCoordinator;
    if (!this.isOnlineForReload() || !syncCoordinator) {
      this.autoReloadQuotaReserved = false;
      this.restoreAutoReloadQuota();
      return;
    }
    let barrier: Awaited<ReturnType<SyncCoordinatorService['beginReloadCheckpointBarrier']>> | null = null;
    try {
      barrier = await syncCoordinator.beginReloadCheckpointBarrier(
        APP_LIFECYCLE_CONFIG.SW_UPDATE_CHECK_TIMEOUT_MS,
      );
      const witness = await this.buildReloadWitness(syncCoordinator);
      if (!witness || !syncCoordinator.isReloadWitnessStillCurrent(witness)) {
        await barrier.release();
        barrier = null;
        this.autoReloadQuotaReserved = false;
        this.restoreAutoReloadQuota();
        this.toast.warning('自动恢复已暂缓', '本地改动尚未安全落盘，请稍后重试', { duration: 3000 });
        return;
      }
      await barrier.release();
      barrier = null;
      if (!syncCoordinator.isReloadWitnessStillCurrentAfterBarrierRelease(witness)) {
        this.autoReloadQuotaReserved = false;
        this.restoreAutoReloadQuota();
        this.toast.warning('自动恢复已暂缓', '释放更新屏障期间本地状态发生变化', { duration: 3000 });
        return;
      }
      this.autoReloadQuotaReserved = false;
      this.reloadVerifiedVersionPage();
    } catch (error) {
      if (barrier) {
        try { await barrier.release(); } catch (releaseError) {
          this.warnSafely('Lifecycle auto reload barrier release failed', releaseError);
        }
      }
      this.autoReloadQuotaReserved = false;
      this.restoreAutoReloadQuota();
      this.warnSafely('Lifecycle auto reload failed', error);
    }
  }

  private isOnlineForReload(): boolean {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  resetSessionRuntime(): void {
    if (this.autoReloadTimer !== null) {
      clearTimeout(this.autoReloadTimer);
      this.autoReloadTimer = null;
    }
    if (this.autoReloadQuotaReserved) this.restoreAutoReloadQuota();
    this.autoReloadQuotaReserved = false;
  }

  private consumeAutoReloadQuota(): boolean {
    if (typeof localStorage === 'undefined') return false;

    const today = new Date().toISOString().slice(0, 10);

    try {
      const raw = localStorage.getItem(AUTO_RELOAD_COUNTER_KEY);
      const parsed = raw ? JSON.parse(raw) as { date?: string; count?: number } : {};
      const count = parsed.date === today ? (parsed.count ?? 0) : 0;

      if (count >= APP_LIFECYCLE_CONFIG.MAX_AUTO_RELOAD_PER_DAY) {
        return false;
      }

      localStorage.setItem(
        AUTO_RELOAD_COUNTER_KEY,
        JSON.stringify({ date: today, count: count + 1 }),
      );

      return true;
    } catch {
      return false;
    }
  }

  private restoreAutoReloadQuota(): void {
    if (typeof localStorage === 'undefined') return;

    const today = new Date().toISOString().slice(0, 10);

    try {
      const raw = localStorage.getItem(AUTO_RELOAD_COUNTER_KEY);
      const parsed = raw ? JSON.parse(raw) as { date?: string; count?: number } : {};
      if (parsed.date !== today) {
        return;
      }

      const count = parsed.count ?? 0;
      if (count <= 1) {
        localStorage.removeItem(AUTO_RELOAD_COUNTER_KEY);
        return;
      }

      localStorage.setItem(
        AUTO_RELOAD_COUNTER_KEY,
        JSON.stringify({ date: today, count: count - 1 }),
      );
    } catch {
      // If quota persistence is unavailable, the existing consume path already fails closed.
    }
  }

  /** Manual reload feedback: one user-visible deferral; diagnostics carry stable reason/error category only. */
  private deferManualReload(reason: string, userMessage: string, error?: unknown): void {
    this.toast.warning('更新已暂缓', userMessage, { duration: 3000 });
    this.warnManualReload(`triggerVersionReload ${reason}`, reason, error);
  }

  private warnManualReload(message: string, reason: string, error?: unknown): void {
    this.warnSafely(message, null, {
      reason,
      errorType: error instanceof Error ? 'Error' : 'non-error',
    });
  }

  /** Diagnostics never carry raw error payloads; callers may supply their own stable fields. */
  private warnSafely(message: string, error: unknown, context?: Record<string, unknown>): void {
    try {
      const fields: Record<string, unknown> = { ...(context ?? {}) };
      if (fields.errorType === undefined) {
        fields.errorType = error instanceof Error ? 'Error' : 'non-error';
      }
      this.logger.warn(message, fields);
    } catch {
      // Diagnostic sinks must not prevent a failed auto-reload from becoming retryable.
    }
  }

}
