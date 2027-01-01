import { DestroyRef, Inject, Injectable, Optional, computed, signal } from '@angular/core';
import { Router } from '@angular/router';
import { environment } from '../environments/environment';
import { IDLE_SCHEDULE_CONFIG } from '../config/timeout.config';
import {
  getRemainingBrowserNetworkResumeDelayMs,
  isBrowserNetworkSuspendedWindow,
} from '../utils/browser-network-suspension';
import * as sentryTelemetry from './sentry-lazy-loader-telemetry.helpers';
import { SentryEventBudget } from './sentry-event-budget';
import {
  getSentryMetricUnit,
  isSentryMetricName,
  normalizeSentryMetricAttributes,
  prepareSentryMetric,
  type SentryExpectedStateOperation,
  type SentryExpectedStateStatus,
  type SentryMetricAttributeValue,
  type SentryMetricCounterName,
  type SentryMetricDistributionName,
} from './sentry-metrics-policy';

/**
 * Sentry 客户端类型定义
 * 用于类型安全的动态导入
 */
interface SentryModule {
  init: typeof import('@sentry/angular').init;
  TraceService: typeof import('@sentry/angular').TraceService;
  browserTracingIntegration: typeof import('@sentry/angular').browserTracingIntegration;
  replayIntegration: typeof import('@sentry/angular').replayIntegration;
  makeBrowserOfflineTransport: typeof import('@sentry/angular').makeBrowserOfflineTransport;
  makeFetchTransport: typeof import('@sentry/angular').makeFetchTransport;
  startNewTrace: typeof import('@sentry/angular').startNewTrace;
  captureException: typeof import('@sentry/angular').captureException;
  captureMessage: typeof import('@sentry/angular').captureMessage;
  startSpan: typeof import('@sentry/angular').startSpan;
  spanStreamingIntegration: typeof import('@sentry/angular').spanStreamingIntegration;
  withStreamedSpan: typeof import('@sentry/angular').withStreamedSpan;
  withScope: typeof import('@sentry/angular').withScope;
  setTag: typeof import('@sentry/angular').setTag;
  setUser: typeof import('@sentry/angular').setUser;
  setContext: typeof import('@sentry/angular').setContext;
  setExtra: typeof import('@sentry/angular').setExtra;
  addBreadcrumb: typeof import('@sentry/angular').addBreadcrumb;
  setMeasurement: typeof import('@sentry/angular').setMeasurement;
  metrics: typeof import('@sentry/angular').metrics;
  logger: typeof import('@sentry/angular').logger;
}

type SentryInitOptions = Parameters<SentryModule['init']>[0];
type SentryBeforeSendEvent = Parameters<NonNullable<SentryInitOptions['beforeSend']>>[0];
type SentryBreadcrumb = Parameters<NonNullable<SentryInitOptions['beforeBreadcrumb']>>[0];

/**
 * 消息上报配置
 */
type SentryMessageLevel = 'fatal' | 'error' | 'warning' | 'log' | 'info' | 'debug';

interface CaptureMessageOptions {
  level?: SentryMessageLevel;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  fingerprint?: string[];
}

/**
 * 待发送事件：异常
 */
interface PendingExceptionEvent {
  type: 'exception';
  error: unknown;
  context?: Record<string, unknown>;
  timestamp: number;
  capturedUser?: { id: string } | null;
}

/**
 * 待发送事件：消息
 */
interface PendingMessageEvent {
  type: 'message';
  message: string;
  options?: CaptureMessageOptions;
  timestamp: number;
  capturedUser?: { id: string } | null;
}

type PendingSentryEvent = PendingExceptionEvent | PendingMessageEvent;

/**
 * Sentry 懒加载服务
 * 
 * 延迟加载 Sentry SDK 以避免阻塞首屏渲染
 * 
 * 优化策略：
 * 1. 首屏渲染完成后（requestIdleCallback 或 2s 后备）
 * 2. 动态导入 @sentry/angular
 * 3. 初始化配置
 * 4. 发送队列中的待处理错误
 * 
 * 预期收益：减少 Render Delay 200~300ms
 * 
 * @example
 * // 在服务中使用
 * private readonly sentryLoader = inject(SentryLazyLoaderService);
 * 
 * // 触发懒加载
 * this.sentryLoader.triggerLazyInit();
 * 
 * // 捕获错误（初始化前后均可）
 * this.sentryLoader.captureException(error, { component: 'MyComponent' });
 */
@Injectable({ providedIn: 'root' })
export class SentryLazyLoaderService {
  /** Sentry trace propagation targets for retained NanoFlow origins. */
  private static readonly TRACE_PROPAGATION_TARGETS: ReadonlyArray<string | RegExp> = [
    'localhost',
    /^https:\/\/(?:[a-z0-9-]+\.)?nanoflow\.pages\.dev/,
    /^https:\/\/(?:[a-z0-9-]+\.)?nanoflow\.app/,
  ];

  private readonly sentryDsn = environment.SENTRY_DSN?.trim() ?? '';
  private readonly isConfiguredFlag = this.sentryDsn.length > 0;

  /** Sentry 模块实例（懒加载后可用） */
  private sentryModule = signal<SentryModule | null>(null);
  
  /** Sentry 是否已初始化 */
  readonly isInitialized = computed(() => this.sentryModule() !== null);
  
  /** 是否正在初始化中（同步设置，防止 requestIdleCallback 窗口期内重复调度）*/
  private isInitializing = false;
  
  /** 待发送事件队列（初始化前捕获的消息/异常） */
  private pendingEvents: PendingSentryEvent[] = [];

  /** SDK 初始化前待发送的 Application Metrics，复用事件队列上限。 */
  private pendingMetricUpdates: Array<(sentry: SentryModule) => void> = [];
  
  /** 待发送事件队列最大长度（防止内存泄漏） */
  private readonly MAX_PENDING_EVENTS = 50;
  
  /** 初始化 Promise（防止重复初始化） */
  private initPromise: Promise<void> | null = null;
  private initRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private initFailures = 0;
  private nextInitAttemptAt = 0;
  private disposed = false;
  private pendingFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingFlushResumeListener: EventListener | null = null;
  private pendingFlushListenersBound = false;
  private hasLoggedMissingDsn = false;
  private readonly eventBudget = new SentryEventBudget();
  private readonly logBudget = new SentryEventBudget(30);

  private routerTracing: InstanceType<SentryModule['TraceService']> | null = null;

  constructor(
    @Optional() @Inject(DestroyRef) destroyRef: DestroyRef | null = null,
    @Optional() @Inject(Router) private readonly router: Router | null = null,
  ) {
    this.bindPendingFlushResumeListeners();
    destroyRef?.onDestroy(() => this.cleanupPendingFlushResume());
  }

  isConfigured(): boolean {
    return this.isConfiguredFlag;
  }

  private bindPendingFlushResumeListeners(): void {
    if (this.pendingFlushListenersBound || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    const tryFlush: EventListener = () => {
      if (document.visibilityState === 'visible') {
        if (!this.sentryModule() && this.pendingEvents.length > 0) this.triggerLazyInit();
        this.schedulePendingFlush();
      }
    };

    document.addEventListener('visibilitychange', tryFlush);
    window.addEventListener('online', tryFlush);
    window.addEventListener('pageshow', tryFlush);
    this.pendingFlushResumeListener = tryFlush;
    this.pendingFlushListenersBound = true;
  }

  private cleanupPendingFlushResume(): void {
    this.disposed = true;
    this.routerTracing?.ngOnDestroy();
    this.routerTracing = null;
    if (this.initRetryTimer !== null) {
      clearTimeout(this.initRetryTimer);
      this.initRetryTimer = null;
    }
    if (this.pendingFlushTimer !== null) {
      clearTimeout(this.pendingFlushTimer);
      this.pendingFlushTimer = null;
    }

    const listener = this.pendingFlushResumeListener;
    if (!listener || typeof window === 'undefined' || typeof document === 'undefined') {
      this.pendingFlushListenersBound = false;
      this.pendingFlushResumeListener = null;
      return;
    }

    document.removeEventListener('visibilitychange', listener);
    window.removeEventListener('online', listener);
    window.removeEventListener('pageshow', listener);
    this.pendingFlushResumeListener = null;
    this.pendingFlushListenersBound = false;
  }

  private schedulePendingFlush(): void {
    if (this.pendingFlushTimer !== null || this.pendingEvents.length === 0 || !this.sentryModule()) {
      return;
    }

    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      return;
    }

    const delayMs = Math.max(50, getRemainingBrowserNetworkResumeDelayMs() + 50);
    this.pendingFlushTimer = setTimeout(() => {
      this.pendingFlushTimer = null;
      this.flushPendingEvents();
    }, delayMs);
  }

  private deferPendingException(error: unknown, context?: Record<string, unknown>): void {
    this.addPendingEvent({
      type: 'exception',
      error,
      context,
      timestamp: Date.now(),
    });
    this.schedulePendingFlush();
  }

  private deferPendingMessage(message: string, options?: CaptureMessageOptions): void {
    this.addPendingEvent({
      type: 'message',
      message,
      options,
      timestamp: Date.now(),
    });
    this.schedulePendingFlush();
  }

  /**
   * 待应用的用户身份（Sentry 初始化前调用 setUser 时缓存）
   * undefined = 未曾调用过；null = 显式登出；object = 用户信息
   */
  private pendingUser: { id: string } | null | undefined = undefined;

  /**
   * 触发 Sentry 懒加载初始化
   * 使用 requestIdleCallback 确保不阻塞主线程
   * 
   * 调用时机：
   * 1. APP_INITIALIZER 中通过 queueMicrotask 调用
   * 2. 首次错误发生时自动触发
   */
  triggerLazyInit(): void {
    if (this.disposed || this.sentryModule() || this.initPromise || this.isInitializing || Date.now() < this.nextInitAttemptAt) {
      return;
    }
    
    if (!this.isConfigured()) {
      if (this.hasLoggedMissingDsn) {
        return;
      }
      this.hasLoggedMissingDsn = true;
      this.logDiagnostic('[SentryLazyLoader] 无 SENTRY_DSN，Sentry 已禁用');
      return;
    }

    // 同步设置 isInitializing，防止在 requestIdleCallback 调度窗口期（最长 5s）内重复调度
    this.isInitializing = true;

    const initCallback = () => {
      this.isInitializing = false;
      if (this.disposed) return;
      this.initPromise = this.initSentry().finally(() => { this.initPromise = null; });
    };

    // 使用 requestIdleCallback 在浏览器空闲时初始化
    // 超时 5s 确保 Sentry 不在关键渲染路径上
    // 【性能优化 2026-02-05】从 2s 增加到 5s，减少对 LCP 的影响
    // 【超时治理 2026-04-16】常量化为 IDLE_SCHEDULE_CONFIG.LONG_MS
    if (typeof requestIdleCallback !== 'undefined') {
      requestIdleCallback(initCallback, { timeout: IDLE_SCHEDULE_CONFIG.LONG_MS });
    } else {
      // Safari 等不支持 requestIdleCallback 的浏览器
      setTimeout(initCallback, IDLE_SCHEDULE_CONFIG.LONG_MS);
    }
  }

  /**
   * 异步初始化 Sentry
   */
  private async initSentry(): Promise<void> {
    if (this.sentryModule()) {
      return;
    }

    this.isInitializing = true;

    try {
      const Sentry = await this.loadSentryModule();
      if (this.disposed) return;
      Sentry.init(this.buildSentryInitOptions(Sentry));
      // Angular's browser integration delegates navigation tracking to TraceService.
      if (this.router) this.routerTracing = new Sentry.TraceService(this.router);
      this.sentryModule.set(Sentry as SentryModule);
      this.initFailures = 0;
      this.nextInitAttemptAt = 0;
      this.flushPendingEvents();
      this.logDiagnostic('[SentryLazyLoader] Sentry 初始化完成');
    } catch (error) {
      console.error('[SentryLazyLoader] Sentry 初始化失败:', error);
      this.initFailures++;
      const delay = Math.min(5_000 * 2 ** (this.initFailures - 1), 60_000);
      this.nextInitAttemptAt = Date.now() + delay;
      if (!this.disposed && this.initFailures <= 3 && this.initRetryTimer === null) {
        this.initRetryTimer = setTimeout(() => {
          this.initRetryTimer = null;
          this.triggerLazyInit();
        }, delay);
      }
    } finally {
      this.isInitializing = false;
    }
  }

  private loadSentryModule(): Promise<SentryModule> {
    return import('@sentry/angular');
  }

  private buildSentryInitOptions(Sentry: SentryModule): SentryInitOptions {
    const offlineTransport = Sentry.makeBrowserOfflineTransport(Sentry.makeFetchTransport);
    const isDiagnosticEnvelope = (envelope: Parameters<ReturnType<typeof offlineTransport>['send']>[0]) =>
      envelope[1].length > 0 && envelope[1].every(([item]) => item.type === 'event' || item.type === 'log');
    const transport: typeof offlineTransport = options => {
      const offline = offlineTransport(options);
      const online = Sentry.makeFetchTransport(options);
      return {
        // The SDK buffers replay envelopes before consulting shouldStore. Route
        // them directly, otherwise replay can evict scarce error queue slots.
        send: envelope => isDiagnosticEnvelope(envelope) ? offline.send(envelope) : online.send(envelope),
        flush: async timeout => {
          const results = await Promise.all([offline.flush(timeout), online.flush(timeout)]);
          return results.every(Boolean);
        },
      };
    };
    const transportOptions: Partial<Parameters<typeof offlineTransport>[0]> = {
      dbName: 'nanoflow-sentry-offline',
      storeName: 'events',
      maxQueueSize: 30,
      flushAtStartup: true,
      // Replay/performance envelopes must not fill the diagnostic offline store.
      shouldStore: isDiagnosticEnvelope,
    };
    const release = this.buildRelease();
    const sentryEnvironment = this.resolveSentryEnvironment();
    return {
      dsn: this.sentryDsn,
      release,
      dist: environment.deploymentTarget,
      integrations: this.buildSentryIntegrations(Sentry),
      // Keep only bounded diagnostic envelopes while offline; business data never enters this store.
      transport,
      transportOptions,
      tracePropagationTargets: [...SentryLazyLoaderService.TRACE_PROPAGATION_TARGETS],
      traceLifecycle: 'stream',
      tracesSampler: this.buildTracesSampler(),
      beforeSendSpan: Sentry.withStreamedSpan(span => sentryTelemetry.sanitizeStreamedSpan(
        span as unknown as Record<string, unknown>,
      ) as unknown as typeof span),
      // Error sampling is independent of tracing: local commit failures must not be sampled out.
      sampleRate: 1,
      // Explicitly retain call-site stacks for captureMessage events so Sentry can
      // resolve the source-mapped handler instead of showing a stackless warning.
      attachStacktrace: true,
      enableLogs: true,
      beforeSendLog: log => {
        const safe = sentryTelemetry.sanitizeBeforeSendLog(log);
        if (!safe) return null;
        if (!this.logBudget.admit(JSON.stringify(safe.attributes)).allowed) return null;
        // The privacy filter strips arbitrary attributes. Bind attribution to this SDK instance, not the caller.
        return { ...safe, attributes: { ...safe.attributes, 'sentry.release': release, 'sentry.environment': sentryEnvironment } };
      },
      beforeSendMetric: metric => prepareSentryMetric(metric),
      replaysSessionSampleRate: 0,
      replaysOnErrorSampleRate: 0.1,
      environment: sentryEnvironment,
      sendDefaultPii: false,
      ignoreErrors: this.buildIgnoredSentryErrors(),
      beforeSend: event => {
        const expectedDrop = sentryTelemetry.classifyExpectedSentryStateDrop(event);
        if (expectedDrop) {
          try {
            Sentry.metrics.count('operation.expected_state_total', 1, { attributes: expectedDrop });
            Sentry.logger.warn(`Expected state: ${expectedDrop.status}`, {
              eventType: 'expected_state',
              ...expectedDrop,
            });
          } catch {
            // Telemetry failure must not change the filtered event outcome.
          }
          return null;
        }
        const safe = SentryLazyLoaderService.sanitizeBeforeSendEvent(event);
        if (!safe) return null;
        const decision = this.eventBudget.admit(sentryTelemetry.sentryEventBudgetKey(safe));
        if (!decision.allowed) return null;
        if (decision.suppressed > 0) {
          safe.extra = { ...safe.extra, telemetry_suppressed_repeats: decision.suppressed };
        }
        return safe;
      },
      beforeSendTransaction: event => {
        // Error hooks do not run for sampled transactions. Scrub this separate
        // envelope path too, preserving only explicit account attribution.
        const user = sentryTelemetry.sanitizeSentryEventUser(event.user) as typeof event.user;
        const safe = sentryTelemetry.redactTelemetryRecord(
          event as unknown as Record<string, unknown>,
        ) as unknown as typeof event;
        safe.user = user;
        return safe;
      },
      beforeBreadcrumb: breadcrumb => SentryLazyLoaderService.sanitizeBreadcrumb(breadcrumb),
    };
  }

  private buildSentryIntegrations(Sentry: SentryModule): SentryInitOptions['integrations'] {
    return [
      Sentry.browserTracingIntegration({
        ignoreResourceSpans: ['resource.script', 'resource.css', 'resource.img', 'resource.font', 'resource.media'],
      }),
      Sentry.spanStreamingIntegration(),
      Sentry.replayIntegration({
        maskAllText: true,
        blockAllMedia: true,
      }),
    ];
  }

  private buildTracesSampler(): SentryInitOptions['tracesSampler'] {
    return samplingContext => {
      if (!environment.production) return 0;
      const name = String(samplingContext.name || '').toLowerCase();
      const attributes = samplingContext.attributes as Record<string, unknown> | undefined;
      const op = String(attributes?.['sentry.op'] ?? attributes?.op ?? '').toLowerCase();
      const origin = String(attributes?.['sentry.origin'] ?? '').toLowerCase();
      const text = `${name} ${op} ${origin}`;
      if (/acceptance\.release_probe/.test(text)) return 1;
      let fallbackRate = 0.05;
      if (/resource\.(?:script|css|img|font|media)|static\/asset/.test(text)) {
        fallbackRate = 0.01;
      } else if (/resume|recover|retry|manual.?sync|sync\.round/.test(text)) {
        fallbackRate = 1;
      } else if (/pageload|navigation|startup|initial.?load/.test(text)) {
        fallbackRate = 0.5;
      } else if (/sync/.test(text)) {
        fallbackRate = 0.5;
      } else if (/rest\/v1|functions\/v1|auth\/v1|storage\/v1|supabase|http\.client|browser\.request/.test(text)) {
        fallbackRate = 0.25;
      }
      return samplingContext.inheritOrSampleWith(fallbackRate);
    };
  }

  private buildIgnoredSentryErrors(): NonNullable<SentryInitOptions['ignoreErrors']> {
    return [
      /^ResizeObserver loop/,
      // Generic fetch/constraint/abort messages can also be real online or
      // storage failures. Context-aware filtering belongs in beforeSend.
    ];
  }

  private static sanitizeBeforeSendEvent(event: SentryBeforeSendEvent): SentryBeforeSendEvent | null {
    return sentryTelemetry.sanitizeBeforeSendEvent(
      event as sentryTelemetry.SentryBeforeSendEventLike,
    ) as SentryBeforeSendEvent | null;
  }

  private static sanitizeEventExceptions(event: SentryBeforeSendEvent): void {
    sentryTelemetry.sanitizeEventExceptions(event as sentryTelemetry.SentryBeforeSendEventLike);
  }

  private static sanitizeBreadcrumb(breadcrumb: SentryBreadcrumb): SentryBreadcrumb {
    return sentryTelemetry.sanitizeBreadcrumb(
      breadcrumb as sentryTelemetry.SentryBreadcrumbLike,
    ) as SentryBreadcrumb;
  }

  private static sanitizeNavigationBreadcrumbData(breadcrumb: SentryBreadcrumb): void {
    sentryTelemetry.sanitizeNavigationBreadcrumbData(breadcrumb as sentryTelemetry.SentryBreadcrumbLike);
  }

  /**
   * 捕获错误（支持初始化前后）
   * 
   * 如果 Sentry 尚未初始化，错误会被加入队列，
   * 待初始化完成后自动发送
   * 
   * @param error 错误对象
   * @param context 额外上下文信息
   */
  captureException(error: unknown, context?: Record<string, unknown>): void {
    if (!this.isConfigured()) {
      return;
    }
    const normalizedError = SentryLazyLoaderService.normalizeCapturedError(error);

    const sentry = this.sentryModule();
    
    if (sentry) {
      if (isBrowserNetworkSuspendedWindow()) {
        this.deferPendingException(normalizedError, context);
        return;
      }

      // Sentry 已初始化，直接发送
      this.sendExceptionToSentry(sentry, normalizedError, context);
    } else {
      // 加入待处理队列
      this.addPendingEvent({
        type: 'exception',
        error: normalizedError,
        context,
        timestamp: Date.now(),
      });
      
      // 触发初始化（如果尚未触发）
      this.triggerLazyInit();
    }
  }

  private static normalizeCapturedError(error: unknown): Error {
    if (error instanceof Error) {
      const unreadable = /^(?:\[object object\]|undefined|null)$/i.test(error.message.trim());
      const originalStack = error.stack;
      const hasOriginalStack = typeof originalStack === 'string' && originalStack.trim().length > 0;
      if (!unreadable && hasOriginalStack) return error;
      const recoveredMessage = unreadable
        ? SentryLazyLoaderService.extractReadableErrorMessage(error.cause)
          ?? `Unreadable ${error.name || 'Error'} payload`
        : error.message;
      const normalized = new Error(recoveredMessage);
      normalized.name = error.name || 'Error';
      // Keep the capture-time stack when the original Error cannot supply one.
      if (hasOriginalStack) normalized.stack = originalStack;
      if (error.cause !== undefined) normalized.cause = error.cause;
      const errorCode = SentryLazyLoaderService.extractStableErrorCode((error as Error & { code?: unknown }).code);
      if (errorCode) (normalized as Error & { code?: string }).code = errorCode;
      return normalized;
    }

    if (typeof error === 'string' && error.trim()) return new Error(error.trim());

    const recoveredMessage = SentryLazyLoaderService.extractReadableErrorMessage(error)
      ?? 'Non-Error value thrown without a readable message';
    const normalized = new Error(recoveredMessage);
    const record = error && typeof error === 'object'
      ? error as Record<string, unknown>
      : null;
    normalized.name = typeof record?.name === 'string' && record.name.trim()
      ? record.name.trim()
      : 'NonErrorException';
    if (record) {
      const errorCode = SentryLazyLoaderService.extractStableErrorCode(record.code);
      if (errorCode) (normalized as Error & { code?: string }).code = errorCode;
      normalized.cause = SentryLazyLoaderService.buildSafeCapturedErrorCause(record);
    }
    return normalized;
  }

  private static buildSafeCapturedErrorCause(record: Record<string, unknown>): Record<string, unknown> {
    const safeCause = sentryTelemetry.redactTelemetryRecord(record);
    SentryLazyLoaderService.attachStableErrorCodes(record, safeCause);
    return safeCause;
  }

  private static attachStableErrorCodes(
    source: Record<string, unknown>,
    target: Record<string, unknown>,
    depth = 0,
  ): void {
    if (depth > 6) return;

    const errorCode = SentryLazyLoaderService.extractStableErrorCode(source.code);
    if (errorCode) {
      delete target.code;
      if (!target.errorCode) target.errorCode = errorCode;
    }

    for (const [key, nestedSource] of Object.entries(source)) {
      if (key === 'code' || !nestedSource || typeof nestedSource !== 'object') continue;
      const nestedTarget = target[key];
      if (Array.isArray(nestedSource) && Array.isArray(nestedTarget)) {
        nestedSource.forEach((item, index) => {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const nestedRecord = nestedTarget[index];
            if (nestedRecord && typeof nestedRecord === 'object' && !Array.isArray(nestedRecord)) {
              SentryLazyLoaderService.attachStableErrorCodes(
                item as Record<string, unknown>,
                nestedRecord as Record<string, unknown>,
                depth + 1,
              );
            }
          }
        });
      } else if (!Array.isArray(nestedSource) && !Array.isArray(nestedTarget)
        && nestedTarget && typeof nestedTarget === 'object') {
        SentryLazyLoaderService.attachStableErrorCodes(
          nestedSource as Record<string, unknown>,
          nestedTarget as Record<string, unknown>,
          depth + 1,
        );
      }
    }
  }

  private static extractStableErrorCode(value: unknown): string | undefined {
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;
    const normalized = String(value).trim();
    if (!normalized || normalized.length > 64) return undefined;
    // Named/network/HTTP/SQLSTATE codes are safe diagnostics. Bare numeric
    // values of arbitrary length are rejected because they can be OTPs or IDs.
    if (/^(?:[A-Z][A-Z0-9_.-]{1,63}|[0-9A-Z]{5}|[1-5][0-9]{2})$/.test(normalized)) {
      return normalized;
    }
    return undefined;
  }

  private static extractReadableErrorMessage(value: unknown, depth = 0): string | undefined {
    if (depth > 3 || value === null || value === undefined) return undefined;
    if (typeof value === 'string') {
      const normalized = value.trim();
      return normalized && !/^(?:\[object object\]|undefined|null)$/i.test(normalized)
        ? normalized.slice(0, 500)
        : undefined;
    }
    if (value instanceof Error) return SentryLazyLoaderService.extractReadableErrorMessage(value.message, depth + 1);
    if (typeof value !== 'object') return undefined;
    const record = value as Record<string, unknown>;
    for (const key of ['message', 'error_description', 'details', 'hint', 'statusText', 'error', 'code', 'name'] as const) {
      const candidate = SentryLazyLoaderService.extractReadableErrorMessage(record[key], depth + 1);
      if (candidate) return candidate;
    }
    return undefined;
  }

  /**
   * 发送错误到 Sentry
   */
  private sendExceptionToSentry(
    sentry: SentryModule,
    error: unknown,
    context?: Record<string, unknown>
  ): void {
    try {
      const normalized = SentryLazyLoaderService.normalizeExceptionContext(context ?? {});
      const errorRecord = error && typeof error === 'object' ? error as Record<string, unknown> : null;
      const causeCode = errorRecord?.cause && typeof errorRecord.cause === 'object'
        ? (errorRecord.cause as Record<string, unknown>).code
        : undefined;
      const errorCode = SentryLazyLoaderService.extractStableErrorCode(errorRecord?.code)
        ?? SentryLazyLoaderService.extractStableErrorCode(causeCode);
      if (errorCode && !normalized.tags.errorCode) normalized.tags.errorCode = errorCode;
      if (errorRecord && errorRecord.cause !== undefined && !('cause' in normalized.extra)) {
        normalized.extra.cause = SentryLazyLoaderService.buildContextCause(errorRecord.cause);
      }
      if (Object.keys(normalized.tags).length > 0 || Object.keys(normalized.extra).length > 0
        || normalized.fingerprint.length > 0 || normalized.level) {
        sentry.withScope(scope => {
          if (normalized.level) scope.setLevel(normalized.level);
          for (const [key, value] of Object.entries(normalized.tags)) scope.setTag(key, value);
          for (const [key, value] of Object.entries(normalized.extra)) scope.setExtra(key, value);
          if (normalized.fingerprint.length > 0) scope.setFingerprint(normalized.fingerprint);
          sentry.captureException(error);
        });
      } else {
        sentry.captureException(error);
      }
    } catch (e) {
      console.error('[SentryLazyLoader] 发送错误失败:', e);
    }
  }

  private static buildContextCause(cause: unknown): unknown {
    if (cause instanceof Error) {
      const record = cause as Error & { code?: unknown };
      const errorCode = SentryLazyLoaderService.extractStableErrorCode(record.code);
      return {
        name: sentryTelemetry.sanitizeTelemetryString(record.name || 'Error').slice(0, 80),
        message: sentryTelemetry.sanitizeTelemetryString(record.message || '').slice(0, 500),
        ...(errorCode ? { errorCode } : {}),
      };
    }
    if (cause && typeof cause === 'object' && !Array.isArray(cause)) {
      return SentryLazyLoaderService.buildSafeCapturedErrorCause(cause as Record<string, unknown>);
    }
    return typeof cause === 'string' || typeof cause === 'number' || typeof cause === 'boolean'
      ? sentryTelemetry.sanitizeTelemetryString(String(cause)).slice(0, 500)
      : undefined;
  }

  private static normalizeExceptionContext(context: Record<string, unknown>): {
    level?: SentryMessageLevel;
    tags: Record<string, string>;
    extra: Record<string, unknown>;
    fingerprint: string[];
  } {
    const tags: Record<string, string> = {};
    const extra: Record<string, unknown> = {};
    const directTagKeys = new Set([
      'operation', 'component', 'severity', 'reason', 'eventType', 'surface',
      'errorCode', 'status', 'purpose', 'entityType', 'phase', 'source',
    ]);
    const addTags = (value: unknown): void => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        if (typeof nested === 'string' || typeof nested === 'number' || typeof nested === 'boolean') {
          tags[key] = String(nested);
        }
      }
    };
    const addExtra = (value: unknown): void => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      Object.assign(extra, value as Record<string, unknown>);
    };

    addTags(context.tags);
    addExtra(context.extra);
    addExtra(context.contexts);
    for (const [key, value] of Object.entries(context)) {
      if (key === 'tags' || key === 'extra' || key === 'contexts' || key === 'fingerprint' || key === 'level') continue;
      if (directTagKeys.has(key)
        && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
        tags[key] = String(value);
      } else {
        extra[key] = value;
      }
    }
    const allowedLevels = new Set(['fatal', 'error', 'warning', 'log', 'info', 'debug']);
    const level = typeof context.level === 'string' && allowedLevels.has(context.level)
      ? context.level as SentryMessageLevel
      : undefined;
    const fingerprint = Array.isArray(context.fingerprint)
      ? context.fingerprint.filter((part): part is string => typeof part === 'string' && part.length > 0)
      : [];
    return { level, tags, extra, fingerprint };
  }

  /**
   * 发送消息到 Sentry
   */
  private sendMessageToSentry(
    sentry: SentryModule,
    message: string,
    options?: CaptureMessageOptions
  ): void {
    const expectedState = SentryLazyLoaderService.isExpectedStateOptions(options);
    const reconciliationPending = options?.tags?.eventType === 'sync_reconciliation_pending';
    const performanceWarning = options?.tags?.eventType === 'performance_warning';
    this.sendOperationalLogToSentry(sentry, message, options);
    if (reconciliationPending) {
      this.recordMetricCount('operation.expected_state_total', 1, {
        operation: 'task-replay',
        status: 'retrying',
      });
    }
    if (expectedState || reconciliationPending || performanceWarning) return;
    try {
      if (options) {
        sentry.withScope(scope => {
          if (options.level) {
            scope.setLevel(options.level);
          }
          if (options.tags) {
            Object.entries(options.tags).forEach(([key, value]) => {
              scope.setTag(key, value);
            });
          }
          if (options.extra) {
            Object.entries(options.extra).forEach(([key, value]) => {
              scope.setExtra(key, value);
            });
          }
          if (options.fingerprint) {
            scope.setFingerprint(options.fingerprint);
          }
          sentry.captureMessage(message);
        });
      } else {
        sentry.captureMessage(message);
      }
    } catch (e) {
      console.error('[SentryLazyLoader] 发送消息失败:', e);
    }
  }

  private sendOperationalLogToSentry(sentry: SentryModule, message: string, options?: CaptureMessageOptions): void {
    const log = sentryTelemetry.sanitizeBeforeSendLog({ message, attributes: options?.tags });
    if (!log) return;
    try {
      if (SentryLazyLoaderService.isExpectedStateOptions(options)
        || options?.tags?.eventType === 'sync_reconciliation_pending'
        || options?.tags?.eventType === 'performance_warning') {
        sentry.logger.warn(log.message, log.attributes);
      } else {
        sentry.logger.error(log.message, log.attributes);
      }
    } catch {
      // A Logs transport failure must not suppress the independent issue event or local operation.
    }
  }

  private static isExpectedStateOptions(options?: CaptureMessageOptions): boolean {
    return options?.tags?.eventType === 'expected_state';
  }

  /**
   * 添加到待处理队列
   */
  private addPendingEvent(event: PendingSentryEvent): void {
    event.capturedUser = this.pendingUser ? { ...this.pendingUser } : null;
    // 队列大小限制（防止内存泄漏）
    if (this.pendingEvents.length >= this.MAX_PENDING_EVENTS) {
      // 移除最旧的事件
      this.pendingEvents.shift();
    }
    
    this.pendingEvents.push(event);
  }

  /**
   * 为延迟发送的消息补充上下文
   */
  private buildDelayedMessageOptions(
    options: CaptureMessageOptions | undefined,
    captureDelay: number
  ): CaptureMessageOptions {
    return {
      ...options,
      extra: {
        ...options?.extra,
        delayedCapture: true,
        captureDelay,
      },
    };
  }

  /**
   * 发送待处理事件队列
   * 同时应用初始化前缓存的用户身份信息
   */
  private flushPendingEvents(): void {
    const sentry = this.sentryModule();
    if (!sentry) {
      return;
    }

    if (isBrowserNetworkSuspendedWindow()) {
      this.schedulePendingFlush();
      return;
    }

    // 应用初始化前缓存的用户身份（undefined 表示未曾调用过 setUser，跳过）
    if (this.pendingUser !== undefined) {
      sentry.setUser(this.pendingUser);
    }

    if (this.pendingMetricUpdates.length > 0) {
      for (const update of this.pendingMetricUpdates.splice(0)) update(sentry);
    }

    if (this.pendingEvents.length === 0) {
      return;
    }

    this.logDiagnostic(`[SentryLazyLoader] 发送 ${this.pendingEvents.length} 个待处理事件`);
    
    const now = Date.now();

    for (const event of this.pendingEvents) {
      const captureDelay = now - event.timestamp;

      sentry.withScope(scope => {
        // Events buffered as A or anonymous must never inherit a later B account.
        scope.setUser(event.capturedUser ?? null);
      if (event.type === 'exception') {
        const enrichedContext = {
          ...event.context,
          delayedCapture: true,
          captureDelay,
        };
        this.sendExceptionToSentry(sentry, event.error, enrichedContext);
        return;
      }

      const enrichedOptions = this.buildDelayedMessageOptions(event.options, captureDelay);
      this.sendMessageToSentry(sentry, event.message, enrichedOptions);
      });
    }

    // 清空队列
    this.pendingEvents = [];
  }

  /**
   * 设置用户信息（登录后调用）
   *
   * 若 Sentry 尚未初始化，用户信息会被缓存，
   * 待初始化完成后在 flushPendingEvents 中一并应用。
   */
  setUser(user: { id: string; email?: string } | null): void {
    // 始终缓存脱敏后的用户标识，确保 Sentry 初始化后可以应用且不上传邮箱等 PII
    const sanitizedUser = sentryTelemetry.sanitizeSentryUser(user);
    this.pendingUser = sanitizedUser;
    const sentry = this.sentryModule();
    if (sentry) {
      sentry.setUser(sanitizedUser);
    }
  }

  /**
   * 设置标签
   */
  setTag(key: string, value: string): void {
    const sentry = this.sentryModule();
    if (sentry) {
      sentry.setTag(key, value);
    }
  }

  /**
   * 在初始化后创建业务根 Span；流式 Span 下没有活动父级时仍是独立根 Span。
   * SDK 尚未初始化时不延迟业务执行，自动 fetch Span 仍可覆盖后续请求。
   */
  traceOperation<T>(
    options: {
      name: string;
      op: string;
      attributes?: Record<string, string | number | boolean>;
      forceTransaction?: boolean;
      parentSpan?: null;
    },
    callback: () => T,
  ): T {
    const sentry = this.sentryModule();
    if (!sentry || this.disposed) return callback();
    const start = () => sentry.startSpan({
      name: options.name,
      op: options.op,
      attributes: options.attributes,
      forceTransaction: options.forceTransaction,
      parentSpan: options.parentSpan,
    }, callback);
    // A null parent clears the active span, while startNewTrace also resets
    // propagation and sampling inherited from the previous browser trace.
    return options.parentSpan === null ? sentry.startNewTrace(start) : start();
  }

  /**
   * Controlled production release probe. A one-time hex nonce creates a real
   * source-mapped error + linked cause; an explicit trace flag creates a root
   * span, child span, correlated structured log, and allowlisted metric.
   * Query parameters are stripped before any capture to avoid reload loops.
   */
  runReleaseAcceptanceProbeFromLocation(initialProbe?: {
    errorNonce?: string | null;
    traceProbe?: boolean;
  }): void {
    if (!this.isConfigured() || !environment.production
      || environment.deploymentTarget !== 'production' || typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const errorNonce = initialProbe
      ? String(initialProbe.errorNonce ?? '').trim()
      : url.searchParams.get('nanoflow_sentry_error_probe')?.trim() ?? '';
    const traceProbe = initialProbe
      ? initialProbe.traceProbe === true
      : url.searchParams.get('nanoflow_sentry_trace_probe') === '1';
    const validNonce = /^[a-f0-9]{16,32}$/i.test(errorNonce);
    if (!validNonce && !traceProbe) return;
    url.searchParams.delete('nanoflow_sentry_error_probe');
    url.searchParams.delete('nanoflow_sentry_trace_probe');
    window.history.replaceState(window.history.state, '', url.toString());
    if (traceProbe) {
      (window as unknown as Record<string, unknown>).__nanoflowSentryProbeCaptured = false;
      this.scheduleReleaseAcceptanceTraceProbe(0, validNonce ? errorNonce : '');
    } else if (validNonce) {
      this.captureReleaseAcceptanceError(errorNonce);
    }
  }

  private captureReleaseAcceptanceError(nonce: string): void {
    const cause = new Error('Synthetic acceptance cause');
    cause.name = 'SentryAcceptanceCause';
    (cause as Error & { code?: string }).code = 'NANOFLOW_CAUSE';
    const error = new Error(`NANOFLOW release acceptance error ${nonce}`, { cause });
    error.name = 'SentryAcceptanceProbeError';
    const release = this.buildRelease().toLowerCase();
    const sha = release.slice('nanoflow@'.length);
    const attempt = nonce.slice(16);
    const probeFingerprint = /^[a-f0-9]{40}$/.test(sha)
      && nonce.startsWith(sha.slice(0, 16)) && /^0[1-9]$/.test(attempt)
      ? ['nanoflow', 'automation', 'release.acceptance', 'nanoflow-' + sha, 'attempt-' + attempt]
      : undefined;
    this.captureException(error, {
      fingerprint: probeFingerprint,
      tags: {
        operation: 'release.acceptance',
        surface: 'automation',
        errorCode: 'NANOFLOW_ACCEPTANCE',
      },
      level: 'fatal',
      extra: { releaseProbe: true },
    });
  }

  private scheduleReleaseAcceptanceTraceProbe(attempt: number, nonce: string): void {
    if (this.disposed) return;
    if (!this.sentryModule()) {
      if (attempt < 120) {
        setTimeout(() => this.scheduleReleaseAcceptanceTraceProbe(attempt + 1, nonce), 500);
      }
      return;
    }
    this.traceOperation({
      name: 'acceptance.release_probe',
      op: 'observability.probe',
      forceTransaction: true,
      parentSpan: null,
    }, () => {
      if (nonce) this.captureReleaseAcceptanceError(nonce);
      this.captureExpectedState('startup.recovery', 'retrying', { releaseProbe: true });
      this.traceOperation({ name: 'acceptance.child_span', op: 'observability.child' }, () => undefined);
    });
    (window as unknown as Record<string, unknown>).__nanoflowSentryProbeCaptured = true;
  }

  /**
   * 设置性能测量值（用于 Web Vitals）
   */
  setMeasurement(name: string, value: number, unit: string): void {
    const sentry = this.sentryModule();
    if (sentry) {
      sentry.setMeasurement(name, value, unit);
    }
  }

  /**
   * 记录已注册的分布型 Application Metric。
   * SDK 初始化前的调用进入有界队列，初始化后由 beforeSendMetric 再做最终过滤。
   */
  recordMetricDistribution(
    name: SentryMetricDistributionName,
    value: number,
    attributes?: Readonly<Record<string, SentryMetricAttributeValue>>,
  ): void {
    if (!isSentryMetricName(name) || !Number.isFinite(value) || value < 0 || this.disposed) return;
    const unit = getSentryMetricUnit(name);
    const normalizedAttributes = normalizeSentryMetricAttributes(name, attributes);
    const update = (sentry: SentryModule): void => {
      try {
        sentry.metrics.distribution(name, value, {
          ...(unit ? { unit } : {}),
          ...(normalizedAttributes ? { attributes: normalizedAttributes } : {}),
        });
      } catch {
        // Application metrics are best-effort and must not alter user flows.
      }
    };
    this.enqueueMetricUpdate(update);
  }

  /**
   * 记录已注册的计数型 Application Metric。
   */
  recordMetricCount(
    name: SentryMetricCounterName,
    value = 1,
    attributes?: Readonly<Record<string, SentryMetricAttributeValue>>,
  ): void {
    if (!isSentryMetricName(name) || !Number.isFinite(value) || value < 0 || this.disposed) return;
    const normalizedAttributes = normalizeSentryMetricAttributes(name, attributes);
    const update = (sentry: SentryModule): void => {
      try {
        sentry.metrics.count(name, value, normalizedAttributes
          ? { attributes: normalizedAttributes }
          : undefined);
      } catch {
        // Application metrics are best-effort and must not alter user flows.
      }
    };
    this.enqueueMetricUpdate(update);
  }

  private enqueueMetricUpdate(update: (sentry: SentryModule) => void): void {
    if (!this.isConfigured()) return;
    const sentry = this.sentryModule();
    if (sentry) {
      update(sentry);
      return;
    }
    if (this.pendingMetricUpdates.length >= this.MAX_PENDING_EVENTS) {
      this.pendingMetricUpdates.shift();
    }
    this.pendingMetricUpdates.push(update);
    this.triggerLazyInit();
  }

  /**
   * 设置上下文
   */
  setContext(name: string, context: Record<string, unknown> | null): void {
    const sentry = this.sentryModule();
    if (sentry) {
      sentry.setContext(name, context);
    }
  }

  /**
   * 设置额外信息
   */
  setExtra(key: string, extra: unknown): void {
    const sentry = this.sentryModule();
    if (sentry) {
      sentry.setExtra(key, extra);
    }
  }

  /**
   * 添加面包屑
   */
  addBreadcrumb(breadcrumb: {
    category?: string;
    message?: string;
    level?: SentryMessageLevel;
    data?: Record<string, unknown>;
  }): void {
    const sentry = this.sentryModule();
    if (sentry) {
      sentry.addBreadcrumb(breadcrumb);
    }
  }

  /**
   * 捕获预期状态（冲突、限流、离线、取消、可重试状态），只写结构化日志和低基数指标。
   * 这些状态不创建 Sentry Issue；最终耗尽/持久化失败仍必须走 captureException。
   */
  captureExpectedState(
    operation: SentryExpectedStateOperation,
    status: SentryExpectedStateStatus,
    extra?: Record<string, unknown>,
  ): void {
    this.recordMetricCount('operation.expected_state_total', 1, { operation, status });
    this.captureMessage(`Expected state: ${status}`, {
      level: 'info',
      tags: { eventType: 'expected_state', operation, status },
      extra,
    });
  }

  /**
   * 捕获消息
   */
  captureMessage(
    message: string,
    options?: CaptureMessageOptions
  ): void {
    if (!this.isConfigured()) {
      return;
    }

    const sentry = this.sentryModule();
    if (sentry) {
      if (isBrowserNetworkSuspendedWindow()) {
        this.deferPendingMessage(message, options);
        return;
      }

      this.sendMessageToSentry(sentry, message, options);
    } else {
      this.addPendingEvent({
        type: 'message',
        message,
        options,
        timestamp: Date.now(),
      });
      this.triggerLazyInit();
    }
  }

  /**
   * 使用作用域
   */
  withScope(callback: (scope: { setTag: (key: string, value: string) => void; setExtra: (key: string, value: unknown) => void }) => void): void {
    const sentry = this.sentryModule();
    if (sentry) {
      sentry.withScope(callback);
    }
  }

  private logDiagnostic(message: string): void {
    if (!this.isVerboseConsoleEnabled()) {
      return;
    }

    // eslint-disable-next-line no-console -- 仅在显式 verbose 时输出诊断信息，避免误判为 warning/error
    console.info(message);
  }

  private static sanitizeUrlForTelemetry(rawUrl: string): string {
    return sentryTelemetry.sanitizeUrlForTelemetry(rawUrl);
  }

  private static sanitizeTelemetryString(value: string): string {
    return sentryTelemetry.sanitizeTelemetryString(value);
  }

  private static shouldDropNonActionableSentryEvent(event: sentryTelemetry.SentryBeforeSendEventLike): boolean {
    return sentryTelemetry.shouldDropNonActionableSentryEvent(event);
  }

  private static redactTelemetryRecord<T extends Record<string, unknown> | undefined>(record: T): T {
    return sentryTelemetry.redactTelemetryRecord(record);
  }

  private static sanitizeSentryEventUser(user: unknown): unknown {
    return sentryTelemetry.sanitizeSentryEventUser(user);
  }

  private isVerboseConsoleEnabled(): boolean {
    if (typeof window === 'undefined') {
      return false;
    }

    try {
      return window.localStorage.getItem('nanoflow.verbose') === 'true';
    } catch {
      return false;
    }
  }

  /**
   * 构建 release 标识符
   * 使用入口 chunk URL 的 hash 作为部署指纹，确保每次构建唯一
   */
  private buildRelease(): string {
    // 优先使用显式注入的 sentryRelease（GitHub Actions 注入 git SHA）
    const explicitRelease = (environment as { sentryRelease?: string }).sentryRelease;
    if (explicitRelease) {
      return `nanoflow@${explicitRelease}`;
    }

    const runtimeFingerprint = this.resolveRuntimeScriptFingerprint();
    if (runtimeFingerprint) {
      return `nanoflow@${runtimeFingerprint}`;
    }

    const deploymentEpoch = (environment as { deploymentEpoch?: number | string }).deploymentEpoch;
    if (deploymentEpoch) {
      return `nanoflow@epoch-${deploymentEpoch}`;
    }

    return 'nanoflow@unknown';
  }

  private resolveRuntimeScriptFingerprint(): string | null {
    if (typeof document === 'undefined') {
      return null;
    }

    const currentScriptSrc = (document.currentScript as HTMLScriptElement | null)?.src;
    const scriptSources = [
      currentScriptSrc,
      ...Array.from(document.scripts).map(script => script.src),
    ].filter((src): src is string => typeof src === 'string' && src.length > 0);

    const fingerprints = scriptSources
      .map(src => SentryLazyLoaderService.extractScriptFingerprint(src))
      .filter((fingerprint): fingerprint is string => fingerprint !== null);

    return fingerprints.find(fingerprint => /^main[-.]/i.test(fingerprint)) ?? fingerprints[0] ?? null;
  }

  private static extractScriptFingerprint(scriptUrl: string): string | null {
    let scriptPath = '';
    try {
      const base = typeof window !== 'undefined' ? window.location.href : 'https://placeholder.invalid';
      scriptPath = new URL(scriptUrl, base).pathname;
    } catch {
      scriptPath = '';
    }

    const fileName = scriptPath.split('/').pop() ?? '';
    const fingerprint = fileName.replace(/\.(?:mjs|js)$/i, '');
    return fingerprint.length > 0 ? fingerprint : null;
  }

  /**
   * 解析 Sentry environment 标识符。
   * 优先使用 environment.sentryEnvironment（GitHub Actions 显式注入），否则
   * 降级到 production/development 推断（保持向后兼容）。
   */
  private resolveSentryEnvironment(): string {
    const explicit = (environment as { sentryEnvironment?: string }).sentryEnvironment;
    if (explicit && typeof explicit === 'string' && explicit.trim().length > 0) {
      return explicit.trim();
    }
    return environment.production ? 'production' : 'development';
  }
}
