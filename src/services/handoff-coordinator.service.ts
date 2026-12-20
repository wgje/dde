import { Injectable, inject, signal } from '@angular/core';
import { TIMEOUT_CONFIG } from '../config/timeout.config';
import type { LaunchSnapshot } from './launch-snapshot.service';
import { AuthService } from './auth.service';
import { BootStageService } from './boot-stage.service';
import { StartupGateHandoffReadinessService } from './startup-gate-handoff-readiness.service';
import { resolveRouteIntent } from '../utils/route-intent';
import { readRuntimePlatformSnapshot } from '../utils/runtime-platform';
import { resolveStartupEntryRouteIntent } from '../utils/startup-entry-intent';
import { pushStartupTrace } from '../utils/startup-trace';

export type HandoffResultKind =
  | 'pending'
  | 'full'
  | 'degraded-to-text'
  | 'degraded-to-project'
  | 'login-required'
  | 'empty-workspace';

export interface HandoffResult {
  kind: HandoffResultKind;
  degradeReason: string | null;
}

export interface HandoffDecisionInput {
  routeUrl: string;
  isMobile: boolean;
  hasProjects: boolean;
  activeProjectId: string | null;
  authConfigured: boolean;
  authRuntimeState: 'idle' | 'pending' | 'ready' | 'failed';
  isCheckingSession: boolean;
  showLoginRequired: boolean;
  bootstrapFailed: boolean;
  snapshot: LaunchSnapshot | null;
  snapshotProjectsTrusted: boolean;
  startupProjectCatalogStage?: 'unresolved' | 'partial' | 'resolved';
  requiresStartupContentView?: boolean;
}

export type HandoffTriggerSource = 'raf' | 'timeout100' | 'timeout0' | 'safety8s';

export interface HandoffOwnerScope {
  ownerId: string | null;
  ownerFence: string;
}

function isSameOwnerScope(
  left: HandoffOwnerScope | null,
  right: HandoffOwnerScope,
): boolean {
  return left?.ownerId === right.ownerId && left.ownerFence === right.ownerFence;
}

function applyNonBlockingLoginFallback(
  input: HandoffDecisionInput,
  result: HandoffResult
): HandoffResult {
  if (!(input.authConfigured && input.showLoginRequired && input.hasProjects)) {
    return result;
  }

  if (result.kind === 'full' && result.degradeReason === null) {
    return { kind: 'full', degradeReason: 'login-required-nonblocking' };
  }

  return result;
}

export function shouldDegradeMobileStartupRoute(routeUrl: string, isMobile: boolean): boolean {
  if (!isMobile) {
    return false;
  }

  return routeUrl.endsWith('/flow') || routeUrl.includes('/task/');
}

function hasEffectiveProjects(input: HandoffDecisionInput): boolean {
  // 【P0 秒开修复 2026-03-28】快照感知：快照中有项目时视为 hasProjects=true，
  // 避免 effect 异步时序导致 prehydrate 结果未被 signal 反映而卡在 pending。
  return input.hasProjects
    || (input.snapshotProjectsTrusted && (input.snapshot?.projects?.length ?? 0) > 0);
}

function shouldWaitForAuth(input: HandoffDecisionInput, effectiveHasProjects: boolean): boolean {
  return input.authConfigured &&
    !effectiveHasProjects &&
    (input.isCheckingSession || input.authRuntimeState === 'idle' || input.authRuntimeState === 'pending');
}

function resolveMobileDegradeState(
  input: HandoffDecisionInput,
  startupEntryRouteIntent: ReturnType<typeof resolveStartupEntryRouteIntent>,
): { degraded: boolean; reason: string } {
  if (startupEntryRouteIntent !== null) {
    return { degraded: false, reason: 'mobile-default-text' };
  }

  return {
    degraded: input.snapshot?.mobileDegraded === true || shouldDegradeMobileStartupRoute(input.routeUrl, input.isMobile),
    reason: input.snapshot?.degradeReason ?? 'mobile-default-text',
  };
}

function shouldRequireStartupContentView(
  input: HandoffDecisionInput,
  result: HandoffResult,
): boolean {
  if (
    input.requiresStartupContentView !== true
    || !hasEffectiveProjects(input)
    || result.degradeReason === 'bootstrap-failed'
  ) {
    return false;
  }

  return result.kind === 'full'
    || result.kind === 'degraded-to-text'
    || result.kind === 'degraded-to-project';
}

function resolveHandoffResult(input: HandoffDecisionInput): HandoffResult {
  const startupEntryRouteIntent = resolveStartupEntryRouteIntent(input.routeUrl);
  const routeIntent = startupEntryRouteIntent
    ?? input.snapshot?.routeIntent
    ?? resolveRouteIntent(input.routeUrl, input.activeProjectId);
  const wantsSpecificProject = routeIntent.kind !== 'projects';
  const mobileDegrade = resolveMobileDegradeState(input, startupEntryRouteIntent);
  const effectiveHasProjects = hasEffectiveProjects(input);

  if (input.bootstrapFailed) {
    return { kind: 'full', degradeReason: 'bootstrap-failed' };
  }

  if (!effectiveHasProjects && input.startupProjectCatalogStage === 'unresolved') {
    return { kind: 'pending', degradeReason: null };
  }

  if (input.authConfigured && input.showLoginRequired && !effectiveHasProjects) {
    return { kind: 'login-required', degradeReason: null };
  }

  if (shouldWaitForAuth(input, effectiveHasProjects)) {
    return { kind: 'pending', degradeReason: null };
  }

  if (!effectiveHasProjects) {
    return applyNonBlockingLoginFallback(input, { kind: 'empty-workspace', degradeReason: null });
  }

  if (wantsSpecificProject && routeIntent.projectId && !input.activeProjectId) {
    return applyNonBlockingLoginFallback(input, { kind: 'degraded-to-project', degradeReason: 'project-unavailable' });
  }

  if (mobileDegrade.degraded) {
    return applyNonBlockingLoginFallback(input, { kind: 'degraded-to-text', degradeReason: mobileDegrade.reason });
  }

  return applyNonBlockingLoginFallback(input, { kind: 'full', degradeReason: null });
}

@Injectable({
  providedIn: 'root',
})
export class HandoffCoordinatorService {
  private readonly auth = inject(AuthService);
  private readonly bootStage = inject(BootStageService);
  private readonly startupGateReadiness = inject(StartupGateHandoffReadinessService, {
    optional: true,
  });
  private readonly resultState = signal<HandoffResult>({ kind: 'pending', degradeReason: null });
  private readonly handoffTriggerSourceState = signal<HandoffTriggerSource | null>(null);
  private layoutStable = false;
  private handoffScheduled = false;
  private safetyTimer: ReturnType<typeof setTimeout> | null = null;
  private safetyTriggered = false;
  private gateReadinessUnsubscribe: (() => void) | null = null;
  private safetyOwnerScope: HandoffOwnerScope | null = null;
  private localDecisionHealthTimer: ReturnType<typeof setTimeout> | null = null;
  private localDecisionHealthOwnerScope: HandoffOwnerScope | null = null;
  private startupCatalogHealthTimer: ReturnType<typeof setTimeout> | null = null;
  private startupContentHealthTimer: ReturnType<typeof setTimeout> | null = null;
  private localDecisionTimeoutFailure: {
    scope: HandoffOwnerScope;
    degradeReason: 'local-probe-timeout' | 'gate-presentation-timeout';
  } | null = null;
  private startupContentViewState: 'default' | 'pending' | 'presented' | 'failed' = 'default';
  private startupCatalogPending = false;
  private startupContentOwnerScope: HandoffOwnerScope | null = null;

  /** 最大等待时间（ms），超时后强制 handoff 防止永久卡在 launch-shell */
  // 【P1 秒开优化 2026-03-31】从 800ms 降至 300ms。
  // 快照预填充 + provisional userId 使正常路径 handoff < 10ms，
  // 300ms 仅覆盖快照完全损坏的极端降级场景。
  private readonly HANDOFF_SAFETY_TIMEOUT_MS = 300;

  readonly result = this.resultState.asReadonly();
  readonly handoffTriggerSource = this.handoffTriggerSourceState.asReadonly();

  markLayoutStable(): void {
    this.layoutStable = true;
    this.scheduleHandoffIfReady();
    this.startSafetyTimer();
  }

  requireStartupContentView(): void {
    this.observeStartupContentOwnerScope();
    if (
      this.startupContentViewState === 'presented'
      || this.startupContentViewState === 'failed'
    ) {
      return;
    }

    this.startupContentViewState = 'pending';
    this.ensureStartupContentHealthTimer();
    this.scheduleHandoffIfReady();
  }

  captureStartupContentOwnerScope(): HandoffOwnerScope {
    return this.captureOwnerScope();
  }

  markStartupContentViewPresented(scope = this.captureOwnerScope()): void {
    if (!isSameOwnerScope(scope, this.captureOwnerScope())) {
      return;
    }
    this.observeStartupContentOwnerScope();
    this.startupContentViewState = 'presented';
    this.clearStartupContentHealthTimer();
    pushStartupTrace('handoff.content_presented', {
      layoutStable: this.layoutStable,
    });
    this.scheduleHandoffIfReady();
    this.startSafetyTimer();
  }

  reportStartupContentViewFailure(): void {
    this.startupContentViewState = 'failed';
    this.clearStartupContentHealthTimer();
    const currentScope = this.captureOwnerScope();
    if (this.startupGateReadiness && currentScope.ownerId) {
      this.startupGateReadiness.markLazyLoadFailed(
        currentScope.ownerId,
        currentScope.ownerFence,
      );
    }
    pushStartupTrace('handoff.content_failed', {
      ownerPresent: currentScope.ownerId !== null,
    });
    this.scheduleHandoffIfReady();
    this.startSafetyTimer();
  }

  /**
   * 安全超时：layoutStable 后若 handoff 在 8s 内仍未触发（result 一直 pending），
   * 强制将 result 设为 'full'（降级）并执行 handoff。
   * 防止任何状态机死锁导致用户永久卡在启动壳。
   */
  private startSafetyTimer(): void {
    if (!this.layoutStable || this.safetyTimer || this.handoffScheduled) {
      return;
    }
    const safetyScope = this.captureOwnerScope();
    this.safetyOwnerScope = safetyScope;
    this.safetyTimer = setTimeout(() => {
      this.safetyTimer = null;
      if (this.handoffScheduled) {
        return;
      }

      const currentScope = this.captureOwnerScope();
      const ownerPresent = currentScope.ownerId !== null;
      const readinessPresent = !!this.startupGateReadiness;
      if (this.startupGateReadiness && currentScope.ownerId) {
        // Safety may fire before the first resolve. Observe the current trusted
        // scope before classifying the readiness state.
        this.startupGateReadiness.canPublishHandoff(
          currentScope.ownerId,
          currentScope.ownerFence,
        );
      }
      const pendingGatePresentation = ownerPresent && readinessPresent
        && this.startupGateReadiness!.isPendingGatePresentation(
          currentScope.ownerId,
          currentScope.ownerFence,
        );
      const localDecisionUndecided = ownerPresent && readinessPresent
        && this.startupGateReadiness!.isLocalDecisionUndecided(
          currentScope.ownerId,
          currentScope.ownerFence,
        );
      const localDecisionFailed = ownerPresent && readinessPresent
        && this.startupGateReadiness!.isLocalDecisionFailed(
          currentScope.ownerId,
          currentScope.ownerFence,
        );
      const startupContentPending = this.isStartupContentPending();
      const ownerScopeChanged = !!this.safetyOwnerScope
        && (
          this.safetyOwnerScope.ownerId !== currentScope.ownerId
          || this.safetyOwnerScope.ownerFence !== currentScope.ownerFence
        );
      pushStartupTrace('handoff.safety_check', {
        ownerPresent,
        readinessPresent,
        pendingGatePresentation,
        localDecisionUndecided,
        localDecisionFailed,
        startupContentPending,
        startupCatalogPending: this.startupCatalogPending,
        action: ownerScopeChanged
          ? 'restart-owner-scope'
          : this.startupCatalogPending
            ? 'wait-catalog'
            : startupContentPending
              ? 'wait-content'
              : pendingGatePresentation
                ? 'wait-pending'
                : localDecisionUndecided
                  ? 'wait-undecided'
                  : 'force-release',
      });

      if (ownerScopeChanged) {
        this.safetyOwnerScope = null;
        this.localDecisionTimeoutFailure = null;
        this.scheduleHandoffIfReady();
        this.startSafetyTimer();
        return;
      }

      if (this.startupCatalogPending) {
        this.ensureStartupCatalogHealthTimer();
        return;
      }

      if (startupContentPending || pendingGatePresentation || localDecisionUndecided) {
        // Keep the loader closed until the deferred Text surface mounts, the
        // local Gate probe reaches a decision, or pending Gate presentation
        // settles. A later explicit failure triggers a fresh bounded window.
        this.ensureLocalDecisionHealthTimer();
        return;
      }

      // 显式失败或安全窗口内仍无法完成判定时强制降级，避免 loader 永久停留。
      const degradeReason = this.resolveSafetyDegradeReason(currentScope);
      this.safetyTriggered = true;
      this.resultState.set({
        kind: 'full',
        degradeReason,
      });
      if (
        this.startupGateReadiness
        && currentScope.ownerId
        && !this.startupGateReadiness.canPublishHandoff(
          currentScope.ownerId,
          currentScope.ownerFence,
        )
      ) {
        this.startupGateReadiness.forceRelease(
          currentScope.ownerId,
          currentScope.ownerFence,
        );
      }
      pushStartupTrace('handoff.safety_timeout', {
        layoutStable: this.layoutStable,
        resultKind: this.resultState().kind,
        degradeReason: this.resultState().degradeReason,
      });
      this.scheduleHandoffIfReady();
    }, this.HANDOFF_SAFETY_TIMEOUT_MS);
  }

  resolve(input: HandoffDecisionInput): HandoffResult {
    const next = resolveHandoffResult(input);
    this.startupCatalogPending = next.kind === 'pending'
      && input.startupProjectCatalogStage === 'unresolved'
      && !hasEffectiveProjects(input);
    if (!this.startupCatalogPending) {
      this.clearStartupCatalogHealthTimer();
    }
    const runtimePlatform = readRuntimePlatformSnapshot();
    this.resultState.set(next);
    this.syncStartupContentViewRequirement(input, next);
    pushStartupTrace('handoff.resolve', {
      routeUrl: input.routeUrl,
      hasProjects: input.hasProjects,
      activeProjectId: input.activeProjectId,
      authRuntimeState: input.authRuntimeState,
      isCheckingSession: input.isCheckingSession,
      showLoginRequired: input.showLoginRequired,
      bootstrapFailed: input.bootstrapFailed,
      resultKind: next.kind,
      degradeReason: next.degradeReason,
      runtimePlatform: runtimePlatform.surface,
      runtimeOs: runtimePlatform.os,
      runtimeDisplayModes: runtimePlatform.displayModes,
      runtimeAndroidHostPackage: runtimePlatform.androidHostPackage,
      hidden: typeof document !== 'undefined' ? document.hidden : null,
      online: typeof navigator !== 'undefined' ? navigator.onLine : null,
    });
    this.scheduleHandoffIfReady();
    return next;
  }

  private scheduleHandoffIfReady(): void {
    if (!this.layoutStable || this.handoffScheduled || this.resultState().kind === 'pending') {
      return;
    }

    if (this.isStartupContentPending()) {
      this.startSafetyTimer();
      return;
    }

    const currentScope = this.captureOwnerScope();
    if (
      this.startupGateReadiness
      && !this.startupGateReadiness.canPublishHandoff(
        currentScope.ownerId,
        currentScope.ownerFence,
      )
    ) {
      this.ensureGateReadinessSubscription();
      this.ensureLocalDecisionHealthTimer();
      this.startSafetyTimer();
      return;
    }

    this.clearGateReadinessWait();
    this.handoffScheduled = true;
    const trigger = (source: HandoffTriggerSource) => {
      this.handoffTriggerSourceState.set(source);
      pushStartupTrace('handoff.trigger', {
        source,
        resultKind: this.resultState().kind,
        degradeReason: this.resultState().degradeReason,
      });
      this.bootStage.markWorkspaceHandoffReady();
    };

    if (this.safetyTriggered) {
      setTimeout(() => trigger('safety8s'), 0);
      return;
    }

    // 【P1 秒开优化 2026-03-31】使用 microtask 即时触发 handoff，
    // 取代 rAF + setTimeout(100ms)。快照预填充使内容在构造函数阶段即可用，
    // 无需等待下一帧渲染。setTimeout(16ms) 作为 microtask 被吞掉时的兜底。
    if (typeof queueMicrotask === 'function') {
      let fired = false;
      const onceTrigger = (source: HandoffTriggerSource) => {
        if (!fired) {
          fired = true;
          trigger(source);
        }
      };
      queueMicrotask(() => onceTrigger('raf'));
      setTimeout(() => onceTrigger('timeout0'), 16);
      return;
    }

    setTimeout(() => trigger('timeout0'), 0);
  }

  private syncStartupContentViewRequirement(
    input: HandoffDecisionInput,
    result: HandoffResult,
  ): void {
    this.observeStartupContentOwnerScope();
    if (shouldRequireStartupContentView(input, result)) {
      if (this.startupContentViewState === 'default') {
        this.startupContentViewState = 'pending';
        this.ensureStartupContentHealthTimer();
      }
      return;
    }

    if (this.startupContentViewState === 'pending') {
      this.startupContentViewState = 'default';
      this.clearStartupContentHealthTimer();
    }
  }

  private resolveSafetyDegradeReason(
    scope: HandoffOwnerScope,
  ): 'handoff-safety-timeout' | 'local-probe-timeout' | 'gate-presentation-timeout' {
    const timeoutFailure = this.localDecisionTimeoutFailure;
    return timeoutFailure && isSameOwnerScope(timeoutFailure.scope, scope)
      ? timeoutFailure.degradeReason
      : 'handoff-safety-timeout';
  }

  private ensureLocalDecisionHealthTimer(): void {
    if (
      !this.startupGateReadiness
      || !this.layoutStable
      || this.handoffScheduled
      || this.isStartupContentPending()
    ) {
      return;
    }

    const currentScope = this.captureOwnerScope();
    if (!currentScope.ownerId) {
      return;
    }
    if (
      (
        this.localDecisionHealthTimer
        && isSameOwnerScope(this.localDecisionHealthOwnerScope, currentScope)
      )
      || (
        this.localDecisionTimeoutFailure
        && isSameOwnerScope(this.localDecisionTimeoutFailure.scope, currentScope)
      )
    ) {
      return;
    }

    this.clearLocalDecisionHealthTimer();
    this.localDecisionHealthOwnerScope = currentScope;
    this.localDecisionHealthTimer = setTimeout(() => {
      this.handleLocalDecisionHealthTimeout(currentScope);
    }, TIMEOUT_CONFIG.QUICK);
  }

  private handleLocalDecisionHealthTimeout(deadlineScope: HandoffOwnerScope): void {
    this.localDecisionHealthTimer = null;
    this.localDecisionHealthOwnerScope = null;
    if (this.handoffScheduled || !this.startupGateReadiness) {
      return;
    }

    const currentScope = this.captureOwnerScope();
    if (!isSameOwnerScope(deadlineScope, currentScope)) {
      this.scheduleHandoffIfReady();
      return;
    }

    const ownerId = currentScope.ownerId;
    if (
      !ownerId
      || this.startupGateReadiness.canPublishHandoff(ownerId, currentScope.ownerFence)
    ) {
      this.scheduleHandoffIfReady();
      return;
    }

    const pendingGatePresentation = this.startupGateReadiness.isPendingGatePresentation(
      ownerId,
      currentScope.ownerFence,
    );
    const localDecisionUndecided = this.startupGateReadiness.isLocalDecisionUndecided(
      ownerId,
      currentScope.ownerFence,
    );
    if (!pendingGatePresentation && !localDecisionUndecided) {
      this.scheduleHandoffIfReady();
      return;
    }

    const degradeReason = pendingGatePresentation
      ? 'gate-presentation-timeout'
      : 'local-probe-timeout';
    pushStartupTrace('handoff.local_health_timeout', {
      ownerPresent: true,
      pendingGatePresentation,
      localDecisionUndecided,
      timeoutMs: TIMEOUT_CONFIG.QUICK,
      degradeReason,
    });

    this.localDecisionTimeoutFailure = { scope: currentScope, degradeReason };
    this.safetyTriggered = true;
    this.resultState.set({ kind: 'full', degradeReason });
    this.startupGateReadiness.markLazyLoadFailed(ownerId, currentScope.ownerFence);
    this.scheduleHandoffIfReady();
  }

  private clearLocalDecisionHealthTimer(): void {
    if (this.localDecisionHealthTimer) {
      clearTimeout(this.localDecisionHealthTimer);
      this.localDecisionHealthTimer = null;
    }
    this.localDecisionHealthOwnerScope = null;
  }

  private ensureStartupCatalogHealthTimer(): void {
    if (this.startupCatalogHealthTimer || !this.startupCatalogPending || this.handoffScheduled) {
      return;
    }

    const ownerScope = this.captureOwnerScope();
    this.startupCatalogHealthTimer = setTimeout(() => {
      this.startupCatalogHealthTimer = null;
      if (!this.startupCatalogPending || this.handoffScheduled) {
        return;
      }
      if (!isSameOwnerScope(ownerScope, this.captureOwnerScope())) {
        this.ensureStartupCatalogHealthTimer();
        return;
      }

      this.startupCatalogPending = false;
      this.safetyTriggered = true;
      this.resultState.set({ kind: 'full', degradeReason: 'startup-catalog-timeout' });
      pushStartupTrace('handoff.startup_catalog_timeout', {
        timeoutMs: TIMEOUT_CONFIG.STANDARD,
      });
      this.scheduleHandoffIfReady();
    }, TIMEOUT_CONFIG.STANDARD);
  }

  private clearStartupCatalogHealthTimer(): void {
    if (!this.startupCatalogHealthTimer) {
      return;
    }

    clearTimeout(this.startupCatalogHealthTimer);
    this.startupCatalogHealthTimer = null;
  }

  private observeStartupContentOwnerScope(): void {
    const scope = this.captureOwnerScope();
    if (isSameOwnerScope(this.startupContentOwnerScope, scope)) {
      return;
    }
    this.startupContentOwnerScope = scope;
    this.startupContentViewState = 'default';
    this.clearStartupContentHealthTimer();
  }

  private ensureStartupContentHealthTimer(): void {
    if (this.startupContentHealthTimer || this.handoffScheduled || !this.isStartupContentPending()) {
      return;
    }
    const scope = this.captureOwnerScope();
    this.startupContentHealthTimer = setTimeout(() => {
      this.startupContentHealthTimer = null;
      if (!isSameOwnerScope(scope, this.captureOwnerScope())) {
        this.observeStartupContentOwnerScope();
        return;
      }
      if (!this.isStartupContentPending() || this.handoffScheduled) {
        return;
      }
      pushStartupTrace('handoff.content_timeout', { timeoutMs: TIMEOUT_CONFIG.STANDARD });
      this.reportStartupContentViewFailure();
    }, TIMEOUT_CONFIG.STANDARD);
  }

  private clearStartupContentHealthTimer(): void {
    if (this.startupContentHealthTimer) {
      clearTimeout(this.startupContentHealthTimer);
      this.startupContentHealthTimer = null;
    }
  }

  private ensureGateReadinessSubscription(): void {
    if (!this.startupGateReadiness || this.gateReadinessUnsubscribe) {
      return;
    }

    this.gateReadinessUnsubscribe = this.startupGateReadiness.subscribe(() => {
      if (!this.handoffScheduled) {
        this.scheduleHandoffIfReady();
      }
    });
  }

  private isStartupContentPending(): boolean {
    return this.startupContentViewState === 'pending';
  }

  private captureOwnerScope(): HandoffOwnerScope {
    const ownerId = this.auth.currentUserId();
    return {
      ownerId,
      ownerFence: `${ownerId ?? ''}:${this.auth.captureAuthIdentityFence?.() ?? ''}`,
    };
  }

  private clearGateReadinessWait(): void {
    this.safetyOwnerScope = null;
    this.localDecisionTimeoutFailure = null;
    this.clearLocalDecisionHealthTimer();
    this.clearStartupCatalogHealthTimer();
    this.clearStartupContentHealthTimer();
    this.gateReadinessUnsubscribe?.();
    this.gateReadinessUnsubscribe = null;
    if (this.safetyTimer) {
      clearTimeout(this.safetyTimer);
      this.safetyTimer = null;
    }
  }
}
