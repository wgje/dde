import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { STARTUP_PERF_CONFIG } from '../config/startup-performance.config';
import { FEATURE_FLAGS } from '../config/feature-flags.config';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';

type StartupTier = 'p0' | 'p1' | 'p2';

type TriggerReason =
  | 'initialize'
  | 'auth-ready'
  | 'timer'
  | 'visible'
  | 'online'
  | 'focus'
  | 'manual';

type TriggerSkipReason =
  | 'handoff_not_ready'
  | 'cooldown'
  | 'auth_not_ready'
  | 'offline'
  | 'hidden'
  | 'min_visible_not_reached';

type TriggerRunResult = 'activated' | 'skipped' | 'ready';

@Injectable({
  providedIn: 'root'
})
export class StartupTierOrchestratorService {
  private readonly sentry = inject(SentryLazyLoaderService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly tierP0 = signal(false);
  private readonly tierP1 = signal(false);
  private readonly tierP2 = signal(false);

  private initialized = false;
  private handoffReady = false;
  private authReady = false;
  private destroyed = false;

  private p1Timer: ReturnType<typeof setTimeout> | null = null;
  private p2Timer: ReturnType<typeof setTimeout> | null = null;
  private p2SafetyTimer: ReturnType<typeof setTimeout> | null = null;
  private minVisibleTimer: ReturnType<typeof setTimeout> | null = null;

  private visibleSince = typeof document !== 'undefined' && !document.hidden ? Date.now() : 0;
  private lastTriggerAt = new Map<StartupTier, number>();
  private triggerPromise = new Map<StartupTier, Promise<void>>();

  private readonly visibilityListener = () => {
    if (document.hidden) return;
    this.visibleSince = Date.now();
    void this.triggerNow('p2', 'visible');
  };

  private readonly onlineListener = () => {
    void this.triggerNow('p2', 'online');
  };

  private readonly focusListener = () => {
    void this.triggerNow('p2', 'focus');
  };

  initialize(): void {
    if (this.initialized || this.destroyed) return;
    this.initialized = true;

    this.setTier('p0', true, 'initialize');

    if (!FEATURE_FLAGS.TIERED_STARTUP_HYDRATION_V1) {
      this.setTier('p1', true, 'initialize');
      this.setTier('p2', true, 'initialize');
      return;
    }

    // P1/P2 都改为 handoff 后才启动，避免在真实内容尚未稳定时抢占主线程。
    // markHandoffReady() 会负责立即打开 P1，并启动 P2 的延时/安全兜底。

    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onlineListener, { passive: true });
      window.addEventListener('focus', this.focusListener, { passive: true });
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.visibilityListener, { passive: true });
    }

    this.destroyRef.onDestroy(() => this.destroy());
    if (this.handoffReady) {
      this.startHandoffTiers();
    }
  }

  markAuthReady(): void {
    if (this.destroyed) return;
    this.authReady = true;
    if (this.initialized && this.handoffReady) {
      void this.triggerNow('p2', 'auth-ready');
    }
  }

  /**
   * 【P1 秒开优化 2026-03-28】handoff 完成时立即激活 P1，
   * 不再等固定 150ms 定时器。P2 定时器也提前到 handoff 完成后开始计算。
   */
  markHandoffReady(): void {
    if (this.destroyed || this.handoffReady) return;
    // The shell can finish handoff before the lazy startup controller initializes.
    this.handoffReady = true;
    if (this.initialized && FEATURE_FLAGS.TIERED_STARTUP_HYDRATION_V1) {
      this.startHandoffTiers();
    }
  }

  private startHandoffTiers(): void {
    // P1：handoff 完成即可安全预热交互层
    void this.triggerNow('p1', 'manual');

    if (!this.p2Timer) {
      this.p2Timer = setTimeout(() => {
        void this.triggerNow('p2', 'timer');
      }, STARTUP_PERF_CONFIG.P2_SYNC_HYDRATE_DELAY_MS);
    }

    if (!this.p2SafetyTimer) {
      // 安全兜底：handoff 后若 P2 在 8s 内仍未激活，则强制推进，避免同步层永久饿死。
      this.p2SafetyTimer = setTimeout(() => {
        if (this.destroyed) return;
        if (this.isTierReady('p2')) return;
        this.addBreadcrumb('startup.tier.p2.safety_force', { reason: 'timeout_8s' });
        this.authReady = true;
        this.setTier('p2', true, 'timer');
      }, 8000);
    }

    // P2：如果 authReady 也已满足，立即激活
    if (this.authReady) {
      void this.triggerNow('p2', 'auth-ready');
    }
  }

  isTierReady(tier: StartupTier): boolean {
    if (tier === 'p0') return this.tierP0();
    if (tier === 'p1') return this.tierP1();
    return this.tierP2();
  }

  async triggerNow(tier: StartupTier, reason: TriggerReason): Promise<void> {
    if (!this.initialized || this.destroyed) return;

    const current = this.triggerPromise.get(tier);
    if (current) return current;

    const running = Promise.resolve().finally(() => {
      if (this.triggerPromise.get(tier) === running) {
        this.triggerPromise.delete(tier);
      }
    });

    this.triggerPromise.set(tier, running);
    let result: TriggerRunResult;
    try {
      result = this.runTrigger(tier, reason);
    } catch {
      if (this.triggerPromise.get(tier) === running) {
        this.triggerPromise.delete(tier);
      }
      // 编排层仅做 gating，失败不向上抛，避免阻断主流程
      return;
    }

    // 只让真实激活路径保留 single-flight；同步 skip 不能挡住同 tick 的状态变化触发。
    if (result !== 'activated') {
      if (this.triggerPromise.get(tier) === running) {
        this.triggerPromise.delete(tier);
      }
      return;
    }

    return running;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.p1Timer !== null) {
      clearTimeout(this.p1Timer);
      this.p1Timer = null;
    }
    if (this.p2Timer !== null) {
      clearTimeout(this.p2Timer);
      this.p2Timer = null;
    }
    if (this.p2SafetyTimer !== null) {
      clearTimeout(this.p2SafetyTimer);
      this.p2SafetyTimer = null;
    }
    if (this.minVisibleTimer !== null) {
      clearTimeout(this.minVisibleTimer);
      this.minVisibleTimer = null;
    }

    if (typeof window !== 'undefined') {
      this.runDestroyCleanup('window.online', () => {
        window.removeEventListener('online', this.onlineListener);
      });
      this.runDestroyCleanup('window.focus', () => {
        window.removeEventListener('focus', this.focusListener);
      });
    }
    if (typeof document !== 'undefined') {
      this.runDestroyCleanup('document.visibilitychange', () => {
        document.removeEventListener('visibilitychange', this.visibilityListener);
      });
    }
  }

  private runTrigger(tier: StartupTier, reason: TriggerReason): TriggerRunResult {
    if (this.isTierReady(tier)) return 'ready';

    const now = Date.now();
    if (this.shouldSkipTrigger(tier, reason, now)) {
      return 'skipped';
    }

    if (tier === 'p1') {
      this.activateTier('p1', reason, now);
      return 'activated';
    }

    if (tier === 'p2' && this.canActivateP2(reason, now)) {
      this.activateTier('p2', reason, now);
      return 'activated';
    }

    return 'skipped';
  }

  private shouldSkipTrigger(tier: StartupTier, reason: TriggerReason, now: number): boolean {
    if (tier !== 'p0' && !this.handoffReady) {
      this.addSkipBreadcrumb(tier, reason, 'handoff_not_ready');
      return true;
    }

    const cooldown = STARTUP_PERF_CONFIG.SYNC_EVENT_COOLDOWN_MS;
    const last = this.lastTriggerAt.get(tier) ?? 0;
    if (now - last < cooldown) {
      this.addSkipBreadcrumb(tier, reason, 'cooldown');
      return true;
    }

    return false;
  }

  private canActivateP2(reason: TriggerReason, now: number): boolean {
    if (!this.authReady) {
      this.addSkipBreadcrumb('p2', reason, 'auth_not_ready');
      return false;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.addSkipBreadcrumb('p2', reason, 'offline');
      return false;
    }

    if (typeof document !== 'undefined' && document.hidden) {
      this.addSkipBreadcrumb('p2', reason, 'hidden');
      return false;
    }

    return this.hasMetMinimumVisibleTime(reason, now);
  }

  private hasMetMinimumVisibleTime(reason: TriggerReason, now: number): boolean {
    const visibleElapsed = now - this.visibleSince;
    const minVisible = STARTUP_PERF_CONFIG.P2_SYNC_MIN_VISIBLE_MS;
    if (visibleElapsed >= minVisible) {
      return true;
    }

    const waitMs = minVisible - visibleElapsed;
    if (this.minVisibleTimer) clearTimeout(this.minVisibleTimer);
    const minVisibleTimer = setTimeout(() => {
      if (this.minVisibleTimer !== minVisibleTimer) return;
      this.minVisibleTimer = null;
      void this.triggerNow('p2', 'visible');
    }, waitMs);
    this.minVisibleTimer = minVisibleTimer;
    this.addSkipBreadcrumb('p2', reason, 'min_visible_not_reached', { waitMs });
    return false;
  }

  private activateTier(tier: StartupTier, reason: TriggerReason, now: number): void {
    this.lastTriggerAt.set(tier, now);
    this.setTier(tier, true, reason);
  }

  private runDestroyCleanup(resource: string, cleanup: () => void): void {
    try {
      cleanup();
      return;
    } catch (error) {
      this.addBreadcrumb('startup.tier.cleanup_failed', {
        resource,
        error: error instanceof Error ? error.message : String(error),
      }, 'warning');
    }

    try {
      cleanup();
    } catch (error) {
      this.addBreadcrumb('startup.tier.cleanup_failed', {
        resource,
        error: error instanceof Error ? error.message : String(error),
      }, 'warning');
    }
  }

  private addSkipBreadcrumb(
    tier: StartupTier,
    reason: TriggerReason,
    skip: TriggerSkipReason,
    data: Record<string, unknown> = {},
  ): void {
    this.addBreadcrumb('startup.tier.skip_reason', {
      tier,
      reason,
      skip,
      ...data,
    });
  }

  private setTier(tier: StartupTier, ready: boolean, reason: TriggerReason): void {
    this.addBreadcrumb(`startup.tier.${tier}.start`, { tier, reason });

    if (tier === 'p0') this.tierP0.set(ready);
    if (tier === 'p1') this.tierP1.set(ready);
    if (tier === 'p2') {
      this.tierP2.set(ready);
      // P2 已激活，清除安全兜底定时器
      if (ready && this.p2SafetyTimer) {
        clearTimeout(this.p2SafetyTimer);
        this.p2SafetyTimer = null;
      }
    }

    this.addBreadcrumb(`startup.tier.${tier}.done`, { tier, reason, ready });
  }

  private addBreadcrumb(
    message: string,
    data: Record<string, unknown>,
    level: 'info' | 'warning' = 'info',
  ): void {
    try {
      this.sentry.addBreadcrumb({
        category: 'startup',
        message,
        level,
        data,
      });
    } catch {
      // Startup breadcrumbs are observational and must not block tier progression or cleanup.
    }
  }
}
