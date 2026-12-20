// ============================================
// 统一的 beforeunload 管理服务
// 解决 app.component.ts 和 persistence-failure-handler.service.ts 
// 两个独立监听器冲突的问题
// ============================================

import { Injectable, inject, DestroyRef } from '@angular/core';
import { LoggerService } from './logger.service';

/**
 * beforeunload 回调接口
 * 返回 true 表示需要显示确认对话框
 */
export type BeforeUnloadCallback = () => boolean | void;

/**
 * 回调注册项
 */
interface CallbackRegistration {
  /** 唯一标识符 */
  id: string;
  /** 回调函数 */
  callback: BeforeUnloadCallback;
  /** 优先级（数字越小越先执行） */
  priority: number;
}

/**
 * 统一的 beforeunload 管理服务
 * 
 * 设计目标：
 * 1. 单一监听器：只注册一个 beforeunload 事件处理器，避免执行顺序不可控
 * 2. 优先级机制：允许多个模块按优先级注册回调
 * 3. 确认对话框：任一回调返回 true 则显示确认对话框
 * 4. 跨浏览器兼容：同时监听 pagehide 和 visibilitychange 事件
 * 
 * 优先级定义：
 * - 0-10: 核心数据保存（同步服务、撤销服务）
 * - 11-20: 辅助数据保存（脏数据逃生舱）
 * - 21+: 其他清理操作
 */
@Injectable({ providedIn: 'root' })
export class BeforeUnloadManagerService {
  private readonly loggerService = inject(LoggerService);
  private readonly logger = this.loggerService.category('BeforeUnloadManager');
  private readonly destroyRef = inject(DestroyRef);

  /** 已注册的回调列表 */
  private callbacks: CallbackRegistration[] = [];

  /** 事件处理器引用（用于清理） */
  private beforeUnloadHandler: ((e: BeforeUnloadEvent) => void) | null = null;
  private pagehideHandler: ((e: PageTransitionEvent) => void) | null = null;
  private visibilityChangeHandler: (() => void) | null = null;

  /** 是否已初始化 */
  private initialized = false;
  private suppressNextBeforeUnloadConfirmationUntil: number | null = null;
  private static readonly SUPPRESS_CONFIRMATION_DEFAULT_MS = 1000;
  private static readonly SUPPRESS_CONFIRMATION_MAX_MS = 5000;
  private passiveUnloadFlushedThisTask = false;
  private passiveUnloadDedupeResetTimer: ReturnType<typeof setTimeout> | null = null;
  private listenerGeneration = 0;
  private pendingListenerCleanups: Array<() => void> = [];

  constructor() {
    this.destroyRef.onDestroy(() => this.cleanup());
  }

  /**
   * 初始化事件监听器
   * 应在应用启动时调用一次
   */
  initialize(): void {
    if (this.initialized || typeof window === 'undefined') return;

    const generation = this.listenerGeneration + 1;
    this.listenerGeneration = generation;
    try {
      this.setupEventListeners(generation);
      this.initialized = true;
      this.debugSafely('BeforeUnloadManager 已初始化');
    } catch (error) {
      this.listenerGeneration += 1;
      this.teardownEventListeners();
      this.initialized = false;
      this.suppressNextBeforeUnloadConfirmationUntil = null;
      throw error;
    }
  }

  /**
   * 注册 beforeunload 回调
   * 
   * @param id 唯一标识符（用于取消注册）
   * @param callback 回调函数，返回 true 表示需要确认
   * @param priority 优先级，数字越小越先执行（默认 10）
   */
  register(id: string, callback: BeforeUnloadCallback, priority = 10): void {
    // 移除已存在的同 ID 注册
    this.unregister(id);

    this.callbacks.push({ id, callback, priority });
    // 按优先级排序
    this.callbacks.sort((a, b) => a.priority - b.priority);

    this.debugSafely(`BeforeUnload 回调已注册: ${id}`, { priority });
  }

  /**
   * 取消注册回调
   * 
   * @param id 注册时使用的唯一标识符
   */
  unregister(id: string): void {
    const index = this.callbacks.findIndex(c => c.id === id);
    if (index !== -1) {
      this.callbacks.splice(index, 1);
      this.debugSafely(`BeforeUnload 回调已取消注册: ${id}`);
    }
  }

  /**
   * 手动触发所有保存回调
   * 用于程序化触发保存（如切换项目前）
   */
  triggerSave(): boolean {
    return this.executeCallbacks();
  }

  /**
   * 跳过下一次 beforeunload 确认弹窗，但仍执行保存回调。
   * 用于用户已明确点击的系统回跳/深链跳转，避免浏览器二次确认拦截业务回调。
   */
  suppressNextConfirmation(ttlMs = BeforeUnloadManagerService.SUPPRESS_CONFIRMATION_DEFAULT_MS): void {
    const boundedTtl = Number.isFinite(ttlMs)
      ? Math.min(Math.max(ttlMs, 0), BeforeUnloadManagerService.SUPPRESS_CONFIRMATION_MAX_MS)
      : BeforeUnloadManagerService.SUPPRESS_CONFIRMATION_DEFAULT_MS;
    this.suppressNextBeforeUnloadConfirmationUntil = Date.now() + boundedTtl;
    this.debugSafely('下一次 BeforeUnload 确认弹窗已跳过', { ttlMs: boundedTtl });
  }

  /**
   * 取消尚未消费的确认跳过。
   * 导航派发抛错或被用户放弃时调用，避免后续真实卸载误跳过未保存确认。
   */
  clearSuppressedConfirmation(): void {
    if (this.suppressNextBeforeUnloadConfirmationUntil === null) return;
    this.suppressNextBeforeUnloadConfirmationUntil = null;
    this.debugSafely('BeforeUnload 确认跳过已取消');
  }

  // ==================== 私有方法 ====================

  /**
   * 设置事件监听器
   */
  private setupEventListeners(generation: number): void {
    // 统一的保存逻辑
    const handleUnload = (e?: BeforeUnloadEvent): void => {
      if (!this.isCurrentListenerGeneration(generation)) {
        return;
      }

      const needConfirm = this.executeCallbacks();
      // Active unload consumes the one-shot suppression; passive pagehide keeps it
      // for the beforeunload that may follow. Expiry prevents a silently blocked
      // external-scheme navigation from suppressing a much later real unload.
      const suppressConfirmation = e
        ? this.consumeSuppressedConfirmation()
        : this.isSuppressedConfirmationActive();

      if (needConfirm && e) {
        if (suppressConfirmation) {
          return;
        }

        // 显示浏览器确认对话框
        e.preventDefault();
        e.returnValue = '您有未保存的内容，确定要离开吗？';
      }
    };
    const handlePassiveUnload = (): void => {
      if (!this.isCurrentListenerGeneration(generation)) {
        return;
      }

      if (this.passiveUnloadFlushedThisTask) {
        return;
      }

      this.passiveUnloadFlushedThisTask = true;
      this.schedulePassiveUnloadDedupeReset();
      handleUnload();
    };

    this.beforeUnloadHandler = (e: BeforeUnloadEvent) => handleUnload(e);
    this.pagehideHandler = () => handlePassiveUnload();
    this.visibilityChangeHandler = () => {
      if (document.visibilityState === 'hidden') {
        handlePassiveUnload();
      }
    };

    // 注册事件监听器
    window.addEventListener('beforeunload', this.beforeUnloadHandler);
    window.addEventListener('pagehide', this.pagehideHandler as EventListener, { capture: true });
    document.addEventListener('visibilitychange', this.visibilityChangeHandler);
  }

  /**
   * 按优先级执行所有回调
   * 
   * @returns 是否需要显示确认对话框
   */
  private executeCallbacks(): boolean {
    let needConfirm = false;

    for (const registration of this.callbacks) {
      try {
        const result = registration.callback();
        if (result === true) {
          needConfirm = true;
        }
      } catch (e) {
        this.errorSafely(`BeforeUnload 回调执行失败: ${registration.id}`, { error: e });
        // 继续执行其他回调
      }
    }

    return needConfirm;
  }

  /**
   * 清理事件监听器
   */
  private cleanup(): void {
    if (typeof window === 'undefined') return;

    this.listenerGeneration += 1;
    this.callbacks = [];
    this.suppressNextBeforeUnloadConfirmationUntil = null;
    this.resetPassiveUnloadDedupe();
    this.initialized = false;
    this.teardownEventListeners();
    this.debugSafely('BeforeUnloadManager 已清理');
  }

  private isSuppressedConfirmationActive(): boolean {
    const until = this.suppressNextBeforeUnloadConfirmationUntil;
    if (until === null) return false;
    if (Date.now() > until) {
      this.suppressNextBeforeUnloadConfirmationUntil = null;
      return false;
    }
    return true;
  }

  private consumeSuppressedConfirmation(): boolean {
    const active = this.isSuppressedConfirmationActive();
    this.suppressNextBeforeUnloadConfirmationUntil = null;
    return active;
  }

  private schedulePassiveUnloadDedupeReset(): void {
    if (this.passiveUnloadDedupeResetTimer !== null) {
      return;
    }

    this.passiveUnloadDedupeResetTimer = setTimeout(() => {
      this.passiveUnloadDedupeResetTimer = null;
      this.passiveUnloadFlushedThisTask = false;
    }, 0);
  }

  private resetPassiveUnloadDedupe(): void {
    if (this.passiveUnloadDedupeResetTimer !== null) {
      const timer = this.passiveUnloadDedupeResetTimer;
      this.passiveUnloadDedupeResetTimer = null;
      this.clearTimeoutSafely(timer);
    }
    this.passiveUnloadFlushedThisTask = false;
  }

  private teardownEventListeners(): void {
    this.retryPendingListenerCleanups();

    if (this.beforeUnloadHandler) {
      const handler = this.beforeUnloadHandler;
      this.beforeUnloadHandler = null;
      this.removeBrowserListener(() => window.removeEventListener('beforeunload', handler));
    }
    if (this.pagehideHandler) {
      const handler = this.pagehideHandler;
      this.pagehideHandler = null;
      this.removeBrowserListener(() =>
        window.removeEventListener('pagehide', handler as EventListener, { capture: true }));
    }
    if (this.visibilityChangeHandler) {
      const handler = this.visibilityChangeHandler;
      this.visibilityChangeHandler = null;
      this.removeBrowserListener(() => document.removeEventListener('visibilitychange', handler));
    }

    this.retryPendingListenerCleanups();
  }

  private isCurrentListenerGeneration(generation: number): boolean {
    return this.initialized && generation === this.listenerGeneration;
  }

  private removeBrowserListener(removeListener: () => void): void {
    try {
      removeListener();
    } catch (error) {
      this.warnSafely('BeforeUnload listener cleanup failed', { error });
      this.pendingListenerCleanups.push(removeListener);
    }
  }

  private retryPendingListenerCleanups(): void {
    if (this.pendingListenerCleanups.length === 0) {
      return;
    }

    const pendingCleanups = this.pendingListenerCleanups;
    this.pendingListenerCleanups = [];
    for (const cleanup of pendingCleanups) {
      this.removeBrowserListener(cleanup);
    }
  }

  private clearTimeoutSafely(timer: ReturnType<typeof setTimeout>): void {
    try {
      clearTimeout(timer);
    } catch (error) {
      this.warnSafely('BeforeUnload passive unload dedupe reset failed', { error });
    }
  }

  private debugSafely(message: string, context?: Record<string, unknown>): void {
    try {
      this.logger.debug(message, context);
    } catch {
      // Diagnostic sinks must not interrupt unload persistence state.
    }
  }

  private warnSafely(message: string, context: Record<string, unknown>): void {
    try {
      this.logger.warn(message, context);
    } catch {
      // Diagnostic sinks must not interrupt listener cleanup.
    }
  }

  private errorSafely(message: string, context: Record<string, unknown>): void {
    try {
      this.logger.error(message, context);
    } catch {
      // Diagnostic sinks must not interrupt remaining beforeunload callbacks.
    }
  }
}
