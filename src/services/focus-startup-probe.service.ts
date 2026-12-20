import { Injectable, inject, signal } from '@angular/core';
import { AuthService } from './auth.service';
import { BlackBoxSyncService } from './black-box-sync.service';
import { GateService } from './gate.service';
import { LoggerService } from './logger.service';
import { StartupGateHandoffReadinessService } from './startup-gate-handoff-readiness.service';
import { getTodayDate } from '../state/focus-stores';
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
  private readonly logger = inject(LoggerService).category('FocusStartupProbe');

  private readonly probeDoneSignal = signal(false);
  private readonly pendingGateWorkSignal = signal(false);

  private probePromise: Promise<void> | null = null;
  private projectEntryProbePromise: Promise<void> | null = null;
  private projectEntryWarmupPromise: Promise<void> | null = null;
  private projectEntryWarmupUserId: string | null = null;
  private projectEntryWarmupOwnerFence: string | null = null;
  private projectEntryWarmupHydratedUserId: string | null = null;
  private projectEntryWarmupHydratedOwnerFence: string | null = null;
  private initializedForUser: string | null = null;
  private initializedForOwnerFence: string | null = null;
  private automaticDecisionScope: string | null = null;
  private widgetWorkspaceRemoteFirst = false;
  /** 【修复 P1-06】版本号递增，异步完成后对比确保不写入过期用户数据 */
  private probeVersion = 0;

  initialize(): void {
    if (!this.auth.currentUserId()) {
      this.resetOwnerScope();
      return;
    }
    void this.startProbe({ force: false, reloadLocal: true, source: 'startup' });
  }

  private resetOwnerScope(): void {
    this.probeVersion += 1;
    this.probePromise = null;
    this.projectEntryProbePromise = null;
    this.projectEntryWarmupPromise = null;
    this.projectEntryWarmupUserId = null;
    this.projectEntryWarmupOwnerFence = null;
    this.projectEntryWarmupHydratedUserId = null;
    this.projectEntryWarmupHydratedOwnerFence = null;
    this.initializedForUser = null;
    this.initializedForOwnerFence = null;
    this.automaticDecisionScope = null;
    this.widgetWorkspaceRemoteFirst = false;
    this.resetProbeSignals();
  }

  isProbeDone(): boolean {
    return this.probeDoneSignal();
  }

  hasPendingGateWork(): boolean {
    return this.pendingGateWorkSignal();
  }

  warmProjectEntryGateSnapshot(): void {
    if (!FEATURE_FLAGS.FOCUS_STARTUP_THROTTLED_CHECK_V1) {
      return;
    }

    const userId = this.auth.currentUserId();
    if (!userId) {
      return;
    }

    const ownerFence = this.captureLocalReadinessFence(userId);
    if (this.projectEntryWarmupPromise
      && this.projectEntryWarmupUserId === userId
      && this.projectEntryWarmupOwnerFence === ownerFence) return;
    this.projectEntryWarmupUserId = userId;
    this.projectEntryWarmupOwnerFence = ownerFence;
    const warmup = this.blackBoxSync.loadFromLocal({
      expectedUserId: userId,
      requireCurrentUser: true,
    })
      .then(() => {
        if (!this.isProbeUserStillValid(userId, 'project-entry', ownerFence)) {
          this.logger.debug('项目入口 gate 预热结果已过期，忽略本次本地快照');
          return;
        }
        this.projectEntryWarmupHydratedUserId = userId;
        this.projectEntryWarmupHydratedOwnerFence = ownerFence;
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
          this.projectEntryWarmupOwnerFence = null;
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

    const ownerFence = this.captureLocalReadinessFence(projectEntryUserId);
    const warmupForCurrentUser = this.projectEntryWarmupUserId === projectEntryUserId
      && this.projectEntryWarmupOwnerFence === ownerFence
      ? this.projectEntryWarmupPromise
      : null;

    if (!this.projectEntryProbePromise) {
      const runProjectEntryProbe = () => {
        if (!this.isProbeUserStillValid(projectEntryUserId, 'project-entry', ownerFence)) return Promise.resolve();
        const localSnapshotReady = this.projectEntryWarmupHydratedUserId === projectEntryUserId
          && this.projectEntryWarmupHydratedOwnerFence === ownerFence;
        return this.startProbe({
          force: true,
          reloadLocal: !localSnapshotReady,
          source: 'project-entry',
          localFirstWhileInFlight: !localSnapshotReady,
        });
      };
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
        if (this.isProbeUserStillValid(projectEntryUserId, 'project-entry', ownerFence)) {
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
      this.resetOwnerScope();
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
    if (ownerScopeChanged) {
      if (this.initializedForUser !== userId) this.automaticDecisionScope = null;
      this.projectEntryProbePromise = null;
      this.projectEntryWarmupHydratedUserId = null;
      this.projectEntryWarmupHydratedOwnerFence = null;
      if (this.probePromise) {
        this.probeVersion++;
        this.probePromise = null;
      }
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
          ownerFence,
        );
      }

      await this.probePromise;
      if (!options.force) {
        return;
      }

      if (this.initializedForUser !== userId
        || this.initializedForOwnerFence !== ownerFence
        || this.captureLocalReadinessFence(userId) !== ownerFence) {
        return;
      }
      return this.startProbe({ ...options, localFirstWhileInFlight: false });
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
    const ownerFence = this.captureLocalReadinessFence(userId);
    const readinessGeneration = options.reloadLocal || options.source === 'widget-open-workspace'
      ? this.beginLocalReadinessDecision(userId)
      : null;
    const probePromise = this.runProbe(
      capturedVersion,
      userId,
      options,
      readinessGeneration,
      ownerFence,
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
    ownerFence: string,
  ): Promise<void> {
    const version = this.probeVersion;
    try {
      await this.loadLocalSnapshotForProbe(userId, source);

      if (version !== this.probeVersion || !this.isProbeUserStillValid(userId, source, ownerFence)) {
        this.logger.debug('项目入口本地 gate 快照已过期，忽略本次结果');
        return;
      }

      this.applyGateSnapshot(userId, source, 'local', readinessGeneration);
    } catch (error) {
      if (version !== this.probeVersion || !this.isProbeUserStillValid(userId, source, ownerFence)) return;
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
    ownerFence: string,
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

      if (!this.isProbeUserStillValid(userId, options.source, ownerFence)) {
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

      if (!this.isProbeUserStillValid(userId, options.source, ownerFence)) {
        this.logger.debug('远端 gate 复核结果用户作用域已变化，忽略本次结果');
        return;
      }

      this.applyGateSnapshot(
        userId, options.source, 'remote', options.reloadLocal ? null : readinessGeneration,
      );
    } catch (error) {
      if (version !== this.probeVersion || !this.isProbeUserStillValid(userId, options.source, ownerFence)) return;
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
        if (readinessGeneration !== null) {
          this.handoffReadiness?.markLocalDecisionFailed(userId, readinessGeneration);
        }
      }
    } finally {
      this.markProbeDoneIfCurrent(version, userId, options.source, ownerFence);
    }
  }

  private markProbeDoneIfCurrent(
    version: number, userId: string, source: FocusProbeSource, ownerFence: string,
  ): void {
    if (version !== this.probeVersion || !this.isProbeUserStillValid(userId, source, ownerFence)) {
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
    const automatic = source === 'startup' || source === 'resume-local' || source === 'resume-remote';
    const decisionScope = `${userId}:${getTodayDate()}`;
    // Local data chooses the automatic entry once. Later sync and resume keep
    // that presentation stable while preserving fresh data for explicit entry.
    const deferActivation = automatic
      && this.automaticDecisionScope === decisionScope
      && this.gateService.state() !== 'reviewing';
    if (deferActivation) {
      pushStartupTrace('focus.presentation_deferred', { source, phase });
    } else {
      this.gateService.checkGate({
        ignoreHandledToday: source === 'widget-open-workspace',
      });
      if (automatic) this.automaticDecisionScope = decisionScope;
    }
    const pendingGateWork = this.gateService.state() === 'reviewing';
    this.pendingGateWorkSignal.set(pendingGateWork);
    if (phase === 'local') {
      pushStartupTrace('focus.local_decision', {
        source,
        decision: pendingGateWork ? 'pending' : 'clear',
      });
    }
    if (readinessGeneration !== null) {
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

  private isProbeUserStillValid(userId: string, source: FocusProbeSource, ownerFence?: string): boolean {
    const currentUserId = source === 'project-entry' || source === 'startup'
      ? this.auth.currentUserId()
      : this.resolveProbeUserId(true);
    return currentUserId === userId
      && (ownerFence === undefined || this.captureLocalReadinessFence(userId) === ownerFence);
  }
}
