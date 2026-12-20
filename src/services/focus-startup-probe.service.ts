import { Injectable, inject, signal } from '@angular/core';
import { AuthService } from './auth.service';
import { BlackBoxSyncService } from './black-box-sync.service';
import { GateService } from './gate.service';
import { LoggerService } from './logger.service';
import { StartupGateHandoffReadinessService } from './startup-gate-handoff-readiness.service';
import { BootStageService } from './boot-stage.service';
import { FEATURE_FLAGS } from '../config/feature-flags.config';
import { pushStartupTrace } from '../utils/startup-trace';

type FocusProbeSource = 'startup' | 'resume-local' | 'resume-remote' | 'manual' | 'widget-open-workspace' | 'project-entry';
type FocusStartupLazyLoadSource =
  | 'signal-effects-controller-load'
  | 'focus-probe-controller-load'
  | 'focus-mode-chunk-load';
interface FocusStartupLazyLoadOwnerScope {
  readonly ownerId: string;
  readonly ownerFence: string;
}

@Injectable({ providedIn: 'root' })
export class FocusStartupProbeService {
  private readonly auth = inject(AuthService);
  private readonly blackBoxSync = inject(BlackBoxSyncService);
  private readonly gateService = inject(GateService);
  private readonly handoffReadiness = inject(StartupGateHandoffReadinessService, {
    optional: true,
  });
  private readonly bootStage = inject(BootStageService, { optional: true });
  private readonly logger = inject(LoggerService).category('FocusStartupProbe');

  private readonly probeDoneSignal = signal(false);
  private readonly pendingGateWorkSignal = signal(false);

  private probePromise: Promise<void> | null = null;
  private projectEntryProbePromise: Promise<void> | null = null;
  private projectEntryWarmupPromise: Promise<void> | null = null;
  private projectEntryWarmupUserId: string | null = null;
  private projectEntryWarmupHydratedUserId: string | null = null;
  private initializedForUser: string | null = null;
  private initializedForOwnerFence: string | null = null;
  private widgetWorkspaceRemoteFirst = false;
  /** 【修复 P1-06】版本号递增，异步完成后对比确保不写入过期用户数据 */
  private probeVersion = 0;

  initialize(): void {
    void this.startProbe({ force: false, reloadLocal: true, source: 'startup' });
  }

  isProbeDone(): boolean {
    return this.probeDoneSignal();
  }

  hasPendingGateWork(): boolean {
    return this.pendingGateWorkSignal();
  }

  warmProjectEntryGateSnapshot(): void {
    if (!FEATURE_FLAGS.FOCUS_STARTUP_THROTTLED_CHECK_V1 || this.projectEntryWarmupPromise) {
      return;
    }

    const userId = this.auth.currentUserId();
    if (!userId) {
      return;
    }

    this.projectEntryWarmupUserId = userId;
    const warmup = this.blackBoxSync.loadFromLocal({
      expectedUserId: userId,
      requireCurrentUser: true,
    })
      .then(() => {
        if (this.auth.currentUserId() !== userId) {
          this.logger.debug('项目入口 gate 预热结果已过期，忽略本次本地快照');
          return;
        }
        this.projectEntryWarmupHydratedUserId = userId;
      })
      .catch((error) => {
        this.logger.warn('项目入口 gate 本地快照预热失败，等待点击时按需加载', {
          error,
        });
      })
      .finally(() => {
        if (this.projectEntryWarmupPromise === warmup) {
          this.projectEntryWarmupPromise = null;
          this.projectEntryWarmupUserId = null;
        }
      });

    this.projectEntryWarmupPromise = warmup;
  }

  checkGateForProjectEntry(): void {
    const projectEntryUserId = this.auth.currentUserId();
    if (!FEATURE_FLAGS.FOCUS_STARTUP_THROTTLED_CHECK_V1) {
      if (projectEntryUserId) {
        this.markStartupGateCheckSkipped(projectEntryUserId, 'project-entry');
      }
      this.probeDoneSignal.set(true);
      this.pendingGateWorkSignal.set(false);
      return;
    }

    if (!projectEntryUserId) {
      this.probeDoneSignal.set(false);
      this.pendingGateWorkSignal.set(false);
      return;
    }

    const warmupForCurrentUser = this.projectEntryWarmupUserId === projectEntryUserId
      ? this.projectEntryWarmupPromise
      : null;

    if (!this.projectEntryProbePromise) {
      const runProjectEntryProbe = () => this.startProbe({
        force: true,
        reloadLocal: this.projectEntryWarmupHydratedUserId !== projectEntryUserId,
        source: 'project-entry',
        localFirstWhileInFlight: this.projectEntryWarmupHydratedUserId !== projectEntryUserId,
      });
      const projectEntryProbe = (warmupForCurrentUser
        ? warmupForCurrentUser.then(runProjectEntryProbe)
        : runProjectEntryProbe()
      ).finally(() => {
        if (this.projectEntryProbePromise === projectEntryProbe) {
          this.projectEntryProbePromise = null;
        }
      });
      this.projectEntryProbePromise = projectEntryProbe;
    }

    this.applyGateSnapshot(projectEntryUserId, 'project-entry', 'memory');

    if (warmupForCurrentUser) {
      const warmupReadinessGeneration = this.beginLocalReadinessDecision(projectEntryUserId);
      void warmupForCurrentUser.then(() => {
        if (this.auth.currentUserId() === projectEntryUserId) {
          this.applyGateSnapshot(
            projectEntryUserId,
            'project-entry',
            'local',
            warmupReadinessGeneration,
          );
        }
      });
    }
  }

  async recheckGate(options: { reloadLocal?: boolean; source?: FocusProbeSource } = {}): Promise<void> {
    await this.startProbe({
      force: true,
      reloadLocal: options.reloadLocal ?? true,
      source: options.source ?? 'manual',
    });
  }

  primeWidgetWorkspaceGateSync(): void {
    this.widgetWorkspaceRemoteFirst = true;
  }

  reportFocusModeLoadFailure(): void {
    this.reportStartupLazyLoadFailure('focus-mode-chunk-load');
  }

  reportStartupLazyLoadFailure(
    source: FocusStartupLazyLoadSource,
    originScope?: FocusStartupLazyLoadOwnerScope | null,
  ): void {
    const ownerId = this.auth.currentUserId();
    if (!ownerId) {
      return;
    }

    const ownerFence = this.captureLocalReadinessFence(ownerId);
    if (
      originScope !== undefined
      && (
        !originScope
        || originScope.ownerId !== ownerId
        || originScope.ownerFence !== ownerFence
      )
    ) {
      return;
    }

    pushStartupTrace('focus.lazy_load_failed', { source });
    this.handoffReadiness?.markLazyLoadFailed(ownerId, ownerFence);
  }


  private async startProbe(options: {
    force: boolean;
    reloadLocal: boolean;
    source: FocusProbeSource;
    localFirstWhileInFlight?: boolean;
  }): Promise<void> {
    if (!FEATURE_FLAGS.FOCUS_STARTUP_THROTTLED_CHECK_V1) {
      const currentOwnerId = this.auth.currentUserId();
      if (currentOwnerId) {
        this.markStartupGateCheckSkipped(currentOwnerId, options.source);
      }
      this.probeDoneSignal.set(true);
      this.pendingGateWorkSignal.set(false);
      return;
    }

    const userId = this.resolveProbeUserId(options.force);
    if (!userId) {
      this.initializedForUser = null;
      this.initializedForOwnerFence = null;
      this.probeDoneSignal.set(false);
      this.pendingGateWorkSignal.set(false);
      return;
    }

    const ownerFence = this.captureLocalReadinessFence(userId);
    if (
      !options.force
      && this.initializedForUser === userId
      && this.initializedForOwnerFence === ownerFence
      && (this.probeDoneSignal() || this.probePromise)
    ) {
      return;
    }

    // 用户或同一用户的身份确认代次变化时，中止旧探测并重新执行本地判定。
    const ownerScopeChanged = this.initializedForUser !== null
      && (
        this.initializedForUser !== userId
        || this.initializedForOwnerFence !== ownerFence
      );
    if (ownerScopeChanged && this.probePromise) {
      this.probeVersion++;
      this.probePromise = null;
    }

    this.initializedForUser = userId;
    this.initializedForOwnerFence = ownerFence;
    if (options.reloadLocal) {
      pushStartupTrace('focus.local_probe_start', { source: options.source });
    }
    this.resetProbeSignals();

    if (this.probePromise) {
      if (options.force && options.reloadLocal && options.localFirstWhileInFlight) {
        const inFlightReadinessGeneration = this.beginLocalReadinessDecision(userId);
        await this.applyLocalGateSnapshotDuringInFlight(
          userId,
          options.source,
          inFlightReadinessGeneration,
        );
      }

      await this.probePromise;
      if (!options.force) {
        return;
      }

      if (this.initializedForUser !== userId) {
        return;
      }
    }

    const remoteFirst = this.widgetWorkspaceRemoteFirst;
    this.widgetWorkspaceRemoteFirst = false;
    this.probePromise = this.createProbePromise(userId, {
      ...options,
      reloadLocal: remoteFirst ? false : options.reloadLocal,
      source: remoteFirst ? 'widget-open-workspace' : options.source,
    });

    await this.probePromise;
  }

  private resetProbeSignals(): void {
    this.probeDoneSignal.set(false);
    this.pendingGateWorkSignal.set(false);
  }

  private createProbePromise(
    userId: string,
    options: { reloadLocal: boolean; source: FocusProbeSource },
  ): Promise<void> {
    const capturedVersion = ++this.probeVersion;
    const readinessGeneration = options.reloadLocal
      ? this.beginLocalReadinessDecision(userId)
      : null;
    const probePromise = this.runProbe(
      capturedVersion,
      userId,
      options,
      readinessGeneration,
    ).finally(() => {
      if (this.probePromise === probePromise) {
        this.probePromise = null;
      }
    });
    return probePromise;
  }

  private resolveProbeUserId(force: boolean): string | null {
    return this.auth.currentUserId() ?? (force
      ? this.auth.peekPersistedSessionIdentity?.()?.userId
        ?? this.auth.peekPersistedOwnerHint?.()
        ?? this.initializedForUser
      : null);
  }

  private async applyLocalGateSnapshotDuringInFlight(
    userId: string,
    source: FocusProbeSource,
    readinessGeneration: number | null,
  ): Promise<void> {
    try {
      await this.loadLocalSnapshotForProbe(userId, source);

      if (!this.isProbeUserStillValid(userId, source)) {
        this.logger.debug('项目入口本地 gate 快照已过期，忽略本次结果');
        return;
      }

      this.applyGateSnapshot(userId, source, 'local', readinessGeneration);
    } catch (error) {
      pushStartupTrace('focus.local_decision', {
        source,
        decision: 'failed',
      });
      if (readinessGeneration !== null) {
        this.handoffReadiness?.markLocalDecisionFailed(userId, readinessGeneration);
      }
      this.logger.warn('项目入口本地 gate 快照加载失败，等待常规探针继续', {
        source,
        error,
      });
    }
  }

  private async runProbe(
    version: number,
    userId: string,
    options: { reloadLocal: boolean; source: FocusProbeSource },
    readinessGeneration: number | null,
  ): Promise<void> {
    let hasLocalGateSnapshot = false;

    try {
      if (options.reloadLocal) {
        await this.loadLocalSnapshotForProbe(userId, options.source);
      }

      // 【修复 P1-06】探测期间用户已切换，版本号不匹配则放弃本次结果
      if (version !== this.probeVersion) {
        this.logger.debug('探测被中止（用户已切换，版本号不匹配）');
        return;
      }

      if (!this.isProbeUserStillValid(userId, options.source)) {
        this.logger.debug('探测被中止（用户作用域已变化）');
        return;
      }

      if (options.reloadLocal) {
        this.applyGateSnapshot(userId, options.source, 'local', readinessGeneration);
        hasLocalGateSnapshot = true;
      }

      await this.blackBoxSync.pullChanges({
        reason: 'gate-review',
        force: true,
        expectedUserId: userId,
      });

      if (version !== this.probeVersion) {
        this.logger.debug('远端 gate 复核结果已过期，忽略本次结果');
        return;
      }

      if (!this.isProbeUserStillValid(userId, options.source)) {
        this.logger.debug('远端 gate 复核结果用户作用域已变化，忽略本次结果');
        return;
      }

      const isBackgroundCheck = options.source === 'startup'
        || options.source === 'resume-local'
        || options.source === 'resume-remote';
      if (isBackgroundCheck
        && this.bootStage?.isWorkspaceHandoffReady?.()
        && this.gateService.state() !== 'reviewing') {
        pushStartupTrace('focus.remote_decision_deferred', {
          source: options.source,
          reason: 'workspace-already-presented',
        });
        return;
      }

      this.applyGateSnapshot(userId, options.source, 'remote');
    } catch (error) {
      this.logger.warn('Focus 大门探针失败', {
        source: options.source,
        reloadLocal: options.reloadLocal,
        hasLocalGateSnapshot,
        error,
      });
      if (!hasLocalGateSnapshot) {
        this.pendingGateWorkSignal.set(false);
        if (options.reloadLocal) {
          pushStartupTrace('focus.local_decision', {
            source: options.source,
            decision: 'failed',
          });
        }
        if (options.reloadLocal && readinessGeneration !== null) {
          this.handoffReadiness?.markLocalDecisionFailed(userId, readinessGeneration);
        }
      }
    } finally {
      this.markProbeDoneIfCurrent(version, userId, options.source);
    }
  }

  private markProbeDoneIfCurrent(version: number, userId: string, source: FocusProbeSource): void {
    if (version !== this.probeVersion || !this.isProbeUserStillValid(userId, source)) {
      return;
    }

    this.probeDoneSignal.set(true);
  }

  private loadLocalSnapshotForProbe(userId: string, source: FocusProbeSource): Promise<unknown> {
    if (source !== 'project-entry' && source !== 'startup') {
      return this.blackBoxSync.loadFromLocal();
    }

    return this.blackBoxSync.loadFromLocal({
      expectedUserId: userId,
      requireCurrentUser: true,
    });
  }

  private markStartupGateCheckSkipped(userId: string, source: FocusProbeSource): void {
    pushStartupTrace('focus.local_decision', {
      source,
      decision: 'clear',
      reason: 'feature-disabled',
    });
    const readinessGeneration = this.beginLocalReadinessDecision(userId);
    if (readinessGeneration !== null) {
      this.handoffReadiness?.markLocalDecision(userId, readinessGeneration, 'clear');
    }
  }

  private beginLocalReadinessDecision(userId: string): number | null {
    return this.handoffReadiness?.beginLocalDecision(
      userId,
      this.captureLocalReadinessFence(userId),
    ) ?? null;
  }

  private captureLocalReadinessFence(userId: string): string {
    return `${userId}:${this.auth.captureAuthIdentityFence?.() ?? ''}`;
  }

  private applyGateSnapshot(
    userId: string,
    source: FocusProbeSource,
    phase: 'memory' | 'local' | 'remote',
    readinessGeneration: number | null = null,
  ): void {
    this.gateService.checkGate({
      ignoreHandledToday: source === 'widget-open-workspace',
    });
    const pendingGateWork = this.gateService.state() === 'reviewing';
    this.pendingGateWorkSignal.set(pendingGateWork);
    if (phase === 'local') {
      pushStartupTrace('focus.local_decision', {
        source,
        decision: pendingGateWork ? 'pending' : 'clear',
      });
    }
    if (phase === 'local' && readinessGeneration !== null) {
      this.handoffReadiness?.markLocalDecision(
        userId,
        readinessGeneration,
        pendingGateWork ? 'pending' : 'clear',
      );
    }

    this.logger.debug('Focus 大门探针完成', {
      source,
      phase,
      pendingGateWork: this.pendingGateWorkSignal(),
    });
  }

  private isProbeUserStillValid(userId: string, source: FocusProbeSource): boolean {
    if (source === 'project-entry' || source === 'startup') {
      return this.auth.currentUserId() === userId;
    }

    return this.resolveProbeUserId(true) === userId;
  }
}
