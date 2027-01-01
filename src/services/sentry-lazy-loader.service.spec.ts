import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Router } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { environment } from '../environments/environment';
import { resetBrowserNetworkSuspensionTrackingForTests } from '../utils/browser-network-suspension';
import { buildDurableLocalWriteFailureTelemetry } from './durable-local-write-failure-telemetry';
import { buildSyncReconciliationTelemetry } from './sync-reconciliation-telemetry';

type MutableService = {
  pendingEvents: Array<Record<string, unknown>>;
  pendingUser: { id: string } | null;
  sentryModule: { set: (value: unknown) => void };
  flushPendingEvents: () => void;
  cleanupPendingFlushResume: () => void;
  buildRelease: () => string;
  buildSentryInitOptions: (sentry: unknown) => Parameters<typeof import('@sentry/angular').init>[0];
};

/** 绕过 private 访问限制的测试辅助 */
const mut = (s: SentryLazyLoaderService): MutableService => s as unknown as MutableService;
const createdServices: SentryLazyLoaderService[] = [];
const createService = (): SentryLazyLoaderService => {
  const service = new SentryLazyLoaderService();
  createdServices.push(service);
  return service;
};

type SentryLazyLoaderStatic = {
  sanitizeUrlForTelemetry: (rawUrl: string) => string;
  sanitizeTelemetryString: (value: string) => string;
  shouldDropNonActionableSentryEvent: (event: {
    message?: string | null;
    environment?: string | null;
    tags?: Record<string, string | number | boolean | null | undefined> | null;
    extra?: Record<string, unknown> | null;
    request?: { url?: string | null } | null;
    exception?: {
      values?: Array<{
        type?: string | null;
        value?: string | null;
        stacktrace?: { frames?: Array<{ filename?: string | null; absPath?: string | null }> } | null;
      }>;
    } | null;
  }) => boolean;
  redactTelemetryRecord: <T extends Record<string, unknown> | undefined>(record: T) => T;
  sanitizeSentryEventUser: (user: unknown) => unknown;
};

/** 绕过 private static 访问限制，验证 Sentry 隐私清洗合同 */
const sentryStatic = SentryLazyLoaderService as unknown as SentryLazyLoaderStatic;

type ScopeMock = {
  setUser: ReturnType<typeof vi.fn>;
  setLevel: ReturnType<typeof vi.fn>;
  setTag: ReturnType<typeof vi.fn>;
  setExtra: ReturnType<typeof vi.fn>;
  setFingerprint: ReturnType<typeof vi.fn>;
};

const createScopeMock = (): ScopeMock => ({
  setUser: vi.fn(),
  setLevel: vi.fn(),
  setTag: vi.fn(),
  setExtra: vi.fn(),
  setFingerprint: vi.fn(),
});

const createSentryMock = (scope: ScopeMock) => ({
  init: vi.fn(),
  browserTracingIntegration: vi.fn(),
  spanStreamingIntegration: vi.fn(),
  withStreamedSpan: vi.fn((callback: (span: unknown) => unknown) => callback),
  startNewTrace: vi.fn((callback: () => unknown) => callback()),
  startSpan: vi.fn((_options: unknown, callback: () => unknown) => callback()),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  withScope: vi.fn((callback: (mockScope: ScopeMock) => void) => callback(scope)),
  setTag: vi.fn(),
  setUser: vi.fn(),
  setContext: vi.fn(),
  setExtra: vi.fn(),
  addBreadcrumb: vi.fn(),
  setMeasurement: vi.fn(),
  metrics: {
    count: vi.fn(),
    gauge: vi.fn(),
    distribution: vi.fn(),
  },
  makeBrowserOfflineTransport: vi.fn(() => vi.fn()),
  makeFetchTransport: vi.fn(),
  replayIntegration: vi.fn(),
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
  },
});

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

afterEach(() => {
  for (const createdService of createdServices.splice(0)) {
    mut(createdService).cleanupPendingFlushResume();
  }
});

describe('SentryLazyLoaderService', () => {
  let service: SentryLazyLoaderService;
  const originalDsn = environment.SENTRY_DSN;

  beforeEach(() => {
    localStorage.clear();
    (environment as { SENTRY_DSN: string }).SENTRY_DSN = 'https://dsn.example.invalid/1';
    service = createService();
    vi.spyOn(service, 'triggerLazyInit').mockImplementation(() => {});
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
    resetBrowserNetworkSuspensionTrackingForTests();
    setVisibilityState('visible');
    (environment as { SENTRY_DSN: string }).SENTRY_DSN = originalDsn;
  });

  it('captureMessage 在未初始化时应缓存为 message 事件', () => {
    service.captureMessage('性能告警: FCP 超出阈值', { level: 'warning' });

    const pendingEvents = mut(service).pendingEvents;
    expect(pendingEvents).toHaveLength(1);
    expect(pendingEvents[0]).toMatchObject({
      type: 'message',
      message: '性能告警: FCP 超出阈值',
    });
    expect('error' in pendingEvents[0]).toBe(false);
  });

  it('binds runtime events to the same deployment dist used by private source-map uploads', () => {
    const originalTarget = environment.deploymentTarget;
    (environment as { deploymentTarget: string }).deploymentTarget = 'production';
    try {
      const options = mut(service).buildSentryInitOptions({
        browserTracingIntegration: vi.fn(), spanStreamingIntegration: vi.fn(),
        withStreamedSpan: vi.fn((callback: (span: unknown) => unknown) => callback),
        replayIntegration: vi.fn(), makeBrowserOfflineTransport: vi.fn(() => vi.fn()), makeFetchTransport: vi.fn(),
      });
      expect(options.dist).toBe('production');
    } finally {
      (environment as { deploymentTarget: string }).deploymentTarget = originalTarget;
    }
  });

  it('enables unsampled errors and bounded privacy-safe structured logs', () => {
    const options = mut(service).buildSentryInitOptions({
      browserTracingIntegration: vi.fn(), spanStreamingIntegration: vi.fn(), withStreamedSpan: vi.fn((callback: (span: unknown) => unknown) => callback), replayIntegration: vi.fn(),
      makeBrowserOfflineTransport: vi.fn(() => vi.fn()), makeFetchTransport: vi.fn(),
    });
    expect(options.sampleRate).toBe(1);
    expect(options.attachStacktrace).toBe(true);
    expect(options.enableLogs).toBe(true);
    expect(options.transport).toBeDefined();
    expect(options.transportOptions).toMatchObject({ dbName: 'nanoflow-sentry-offline', maxQueueSize: 30 });
    const safe = options.beforeSendLog?.({
      level: 'error',
      message: 'unsafe body with customer text',
      attributes: { eventType: 'local_persistence_failure', stage: 'before-reserve', reason: 'queue-frozen',
        entityType: 'task', operation: 'task-record.durable-commit', payload: { content: 'customer text' }, email: 'private@example.com' },
    });
    expect(safe).toMatchObject({ message: 'Local durable mutation failed' });
    expect(JSON.stringify(safe)).not.toContain('customer text');
    expect(JSON.stringify(safe)).not.toContain('private@example.com');
    expect(options.beforeSendLog?.({ level: 'error', message: 'console body', attributes: {} })).toBeNull();
  });

  it('scrubs sampled transactions without removing trace correlation or account attribution', () => {
    const options = mut(service).buildSentryInitOptions({
      browserTracingIntegration: vi.fn(), spanStreamingIntegration: vi.fn(), withStreamedSpan: vi.fn((callback: (span: unknown) => unknown) => callback), replayIntegration: vi.fn(),
      makeBrowserOfflineTransport: vi.fn(() => vi.fn()), makeFetchTransport: vi.fn(),
    });
    const safe = options.beforeSendTransaction?.({
      type: 'transaction', transaction: '/project/private@example.com',
      contexts: { trace: { trace_id: 'trace-correlation', span_id: 'span-correlation' } },
      user: { id: 'account-id', email: 'private@example.com' },
      spans: [{ description: 'https://example.com/path?token=secret-value',
        data: { project_id: 'business-id', content: 'private body' } }],
    } as never, {});
    expect(safe).toBeDefined();
    expect(safe).toMatchObject({
      contexts: { trace: { trace_id: 'trace-correlation', span_id: 'span-correlation' } },
      user: { id: 'account-id' },
    });
    for (const value of ['private@example.com', 'business-id', 'private body', 'secret-value']) {
      expect(JSON.stringify(safe)).not.toContain(value);
    }
  });

  it('emits a local persistence failure as both an issue event and a structured log after deferred initialization', () => {
    const telemetry = buildDurableLocalWriteFailureTelemetry({ operation: 'task-record.durable-commit',
      stage: 'before-reserve', reason: 'queue-frozen', entityType: 'task', status: 'blocked' });
    service.captureMessage(telemetry.message, telemetry.options);
    const sentry = { ...createSentryMock(createScopeMock()), logger: { error: vi.fn() } };
    mut(service).sentryModule.set(sentry);
    mut(service).flushPendingEvents();
    expect(sentry.captureMessage).toHaveBeenCalledWith('Local durable mutation failed');
    expect(sentry.logger.error).toHaveBeenCalledWith('Local durable mutation failed', telemetry.options.tags);
    expect(mut(service).pendingEvents).toHaveLength(0);
  });

  it('records poor Web Vitals thresholds as stable warning logs without creating message Issues', () => {
    const sentry = createSentryMock(createScopeMock());
    mut(service).sentryModule.set(sentry);

    service.captureMessage('性能告警: CLS 超出阈值', {
      level: 'warning',
      tags: {
        eventType: 'performance_warning',
        'web-vital': 'CLS',
        rating: 'poor',
        'network-quality': 'fast',
      },
      extra: { value: 0.3, id: 'private-metric-id' },
    });

    expect(sentry.captureMessage).not.toHaveBeenCalled();
    expect(sentry.logger.warn).toHaveBeenCalledWith(
      'Performance warning: CLS exceeded threshold',
      {
        eventType: 'performance_warning',
        'web-vital': 'CLS',
        rating: 'poor',
        'network-quality': 'fast',
      },
    );
    expect(JSON.stringify(sentry.logger.warn.mock.calls)).not.toContain('private-metric-id');
  });

  it('records pending sync reconciliation as a warning log and expected-state metric without an Issue', () => {
    const telemetry = buildSyncReconciliationTelemetry({
      version: 1,
      phase: 'remote-row',
      reason: 'remote-row-incomplete',
      receipt: 'missing',
    });
    const sentry = createSentryMock(createScopeMock());
    mut(service).sentryModule.set(sentry);

    service.captureMessage(telemetry.message, telemetry.options);

    expect(sentry.captureMessage).not.toHaveBeenCalled();
    expect(sentry.logger.warn).toHaveBeenCalledWith('Sync reconciliation needs evidence', {
      eventType: 'sync_reconciliation_pending',
      operation: 'task-replay',
      entityType: 'task',
      phase: 'remote-row',
      reason: 'remote-row-incomplete',
      receipt: 'missing',
    });
    expect(sentry.metrics.count).toHaveBeenCalledWith(
      'operation.expected_state_total',
      1,
      { attributes: { operation: 'task-replay', status: 'retrying' } },
    );
  });

  it('folds repeated serialized issues and logs while preserving a different root reason', () => {
    const options = mut(service).buildSentryInitOptions({
      browserTracingIntegration: vi.fn(), spanStreamingIntegration: vi.fn(), withStreamedSpan: vi.fn((callback: (span: unknown) => unknown) => callback), replayIntegration: vi.fn(),
      makeBrowserOfflineTransport: vi.fn(() => vi.fn()), makeFetchTransport: vi.fn(),
    });
    const telemetry = buildDurableLocalWriteFailureTelemetry({ operation: 'task-record.durable-commit',
      stage: 'before-reserve', reason: 'queue-frozen', entityType: 'task', status: 'blocked' });
    const event = (tags: Record<string, string>) => ({ type: undefined, message: telemetry.message, tags });
    expect(options.beforeSend?.(event(telemetry.options.tags), {})).not.toBeNull();
    expect(options.beforeSend?.(event(telemetry.options.tags), {})).toBeNull();
    expect(options.beforeSend?.(event({ ...telemetry.options.tags, reason: 'quota-exceeded' }), {})).not.toBeNull();
    const log = { level: 'error' as const, message: telemetry.message, attributes: telemetry.options.tags };
    expect(options.beforeSendLog?.(log)).not.toBeNull();
    expect(options.beforeSendLog?.(log)).toBeNull();
  });

  it('routes only errors and logs through offline storage, never replay or performance envelopes', async () => {
    const online = { send: vi.fn().mockResolvedValue({ statusCode: 200 }), flush: vi.fn().mockResolvedValue(true) };
    const offline = { send: vi.fn().mockResolvedValue({}), flush: vi.fn().mockResolvedValue(true) };
    const options = mut(service).buildSentryInitOptions({
      browserTracingIntegration: vi.fn(), spanStreamingIntegration: vi.fn(), withStreamedSpan: vi.fn((callback: (span: unknown) => unknown) => callback), replayIntegration: vi.fn(),
      makeBrowserOfflineTransport: vi.fn(() => () => offline), makeFetchTransport: vi.fn(() => online),
    });
    const transport = options.transport?.({ url: 'https://dsn.example.invalid/envelope/', recordDroppedEvent: vi.fn() });
    const sendEnvelope = async (type: string) => {
      await transport?.send([{}, [[{ type } as never, {} as never] as never]] as never);
    };
    for (const type of ['event', 'log']) await sendEnvelope(type);
    for (const type of ['replay_event', 'transaction', 'session', 'client_report']) await sendEnvelope(type);
    expect(offline.send).toHaveBeenCalledTimes(2);
    expect(online.send).toHaveBeenCalledTimes(4);
    expect(await transport?.flush(100)).toBe(true);
  });

  it('flushPendingEvents 应将缓存消息按 message 发送而非 exception', () => {
    service.captureMessage('性能告警: FCP 超出阈值', {
      level: 'warning',
      tags: { 'web-vital': 'FCP' },
    });

    const scope = createScopeMock();
    const sentryMock = createSentryMock(scope);
    mut(service).sentryModule.set(sentryMock);

    mut(service).flushPendingEvents();

    expect(sentryMock.captureMessage).toHaveBeenCalledWith('性能告警: FCP 超出阈值');
    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(scope.setExtra).toHaveBeenCalledWith('delayedCapture', true);
    expect(scope.setExtra).toHaveBeenCalledWith('captureDelay', expect.any(Number));
    expect(mut(service).pendingEvents).toHaveLength(0);
  });

  it('flushPendingEvents 应保持异常事件仍走 captureException', () => {
    const error = new Error('sync failed');
    service.captureException(error, { operation: 'sync' });

    const scope = createScopeMock();
    const sentryMock = createSentryMock(scope);
    mut(service).sentryModule.set(sentryMock);

    mut(service).flushPendingEvents();

    expect(sentryMock.captureException).toHaveBeenCalledWith(error);
    expect(sentryMock.captureMessage).not.toHaveBeenCalled();
    expect(scope.setTag).toHaveBeenCalledWith('operation', 'sync');
    expect(scope.setExtra).toHaveBeenCalledWith('delayedCapture', true);
  });

  it('queues allowlisted application metrics until SDK initialization', () => {
    service.recordMetricDistribution('browser.web_vitals.lcp', 1820, {
      rating: 'good',
      synthetic: false,
    });
    service.recordMetricDistribution('browser.web_vitals.cls', 0.3, {
      rating: 'poor',
      synthetic: false,
    });
    service.recordMetricCount('resume.fast_path', 1, {
      reason: 'online',
      hit: true,
    });

    const sentry = createSentryMock(createScopeMock());
    mut(service).sentryModule.set(sentry);
    mut(service).flushPendingEvents();

    expect(sentry.metrics.distribution).toHaveBeenCalledWith(
      'browser.web_vitals.lcp',
      1820,
      {
        unit: 'millisecond',
        attributes: { rating: 'good', synthetic: false },
      },
    );
    expect(sentry.metrics.distribution).toHaveBeenCalledWith(
      'browser.web_vitals.cls',
      0.3,
      { attributes: { rating: 'poor', synthetic: false } },
    );
    expect(sentry.metrics.count).toHaveBeenCalledWith(
      'resume.fast_path',
      1,
      { attributes: { reason: 'online', hit: true } },
    );

    sentry.metrics.distribution.mockClear();
    sentry.metrics.count.mockClear();
    mut(service).flushPendingEvents();
    expect(sentry.metrics.distribution).not.toHaveBeenCalled();
    expect(sentry.metrics.count).not.toHaveBeenCalled();
  });

  it('filters metrics to registered names, units, and privacy-safe attributes', () => {
    const sentry = createSentryMock(createScopeMock());
    const options = mut(service).buildSentryInitOptions(sentry);
    const beforeSendMetric = options.beforeSendMetric as unknown as (
      metric: Record<string, unknown>,
    ) => Record<string, unknown> | null;

    const accepted = beforeSendMetric({
      name: 'browser.web_vitals.lcp',
      type: 'distribution',
      value: 1820,
      unit: 'millisecond',
      attributes: {
        rating: 'good',
        network_quality: 'fast',
        synthetic: false,
        'sentry.release': 'nanoflow@abc',
        'sentry.environment': 'production',
        'user.id': 'user-1',
        'user.email': 'user@example.invalid',
        'sentry.replay_id': 'replay-1',
        token: 'secret',
      },
    });

    expect(accepted?.attributes).toEqual({
      rating: 'good',
      network_quality: 'fast',
      synthetic: false,
      'sentry.release': 'nanoflow@abc',
      'sentry.environment': 'production',
    });
    expect(beforeSendMetric({
      name: 'unregistered.metric',
      type: 'counter',
      value: 1,
    })).toBeNull();
    expect(beforeSendMetric({
      name: 'browser.web_vitals.lcp',
      type: 'distribution',
      value: 1820,
      unit: 'second',
    })).toBeNull();
  });


  it('converts filtered offline and cancellation exceptions into expected-state logs and metrics', () => {
    const service = createService();
    const sentry = createSentryMock(createScopeMock());
    const options = mut(service).buildSentryInitOptions(sentry);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      expect(options.beforeSend?.({
        exception: { values: [{ type: 'TypeError', value: 'Failed to fetch' }] },
      } as never, {})).toBeNull();
      expect(sentry.metrics.count).toHaveBeenCalledWith(
        'operation.expected_state_total',
        1,
        { attributes: { operation: 'network.request', status: 'offline' } },
      );
      expect(sentry.logger.warn).toHaveBeenCalledWith(
        'Expected state: offline',
        { eventType: 'expected_state', operation: 'network.request', status: 'offline' },
      );

      online.mockReturnValue(true);
      expect(options.beforeSend?.({
        exception: { values: [{ type: 'AbortError', value: 'The user aborted a request.' }] },
      } as never, {})).toBeNull();
      expect(sentry.metrics.count).toHaveBeenCalledWith(
        'operation.expected_state_total',
        1,
        { attributes: { operation: 'network.request', status: 'aborted' } },
      );
      expect(options.beforeSend?.({
        exception: { values: [{ type: 'NetworkError', value: 'NetworkError: Device is offline' }] },
      } as never, {})).toBeNull();
      expect(options.beforeSend?.({
        exception: { values: [{ type: 'Error', value: '请求被取消' }] },
      } as never, {})).toBeNull();
      expect(sentry.metrics.count).toHaveBeenCalledTimes(4);
    } finally {
      online.mockRestore();
    }
  });

  it('normalizes non-Error captures into stacked errors with a redacted cause', () => {
    const scope = createScopeMock();
    const sentry = createSentryMock(scope);
    mut(service).sentryModule.set(sentry);
    service.captureException({
      name: 'SupabaseAdapterFailure',
      code: 'PGRST000',
      message: { message: 'pending local removal is not durably confirmed' },
      accessToken: 'secret-token-value',
    }, { operation: 'loadFullProject' });

    const captured = sentry.captureException.mock.calls[0]?.[0] as Error;
    expect(captured).toBeInstanceOf(Error);
    expect(captured.name).toBe('SupabaseAdapterFailure');
    expect(captured.message).toBe('pending local removal is not durably confirmed');
    expect(captured.stack).toContain('pending local removal is not durably confirmed');
    expect(captured.cause).toMatchObject({
      errorCode: 'PGRST000',
      message: { message: 'pending local removal is not durably confirmed' },
    });
    expect(JSON.stringify(captured.cause)).not.toContain('PGRST000,"accessToken"');
    expect(JSON.stringify(captured.cause)).toContain('[REDACTED]');
    expect(JSON.stringify(captured.cause)).not.toContain('secret-token-value');
    expect((captured as Error & { code?: string }).code).toBe('PGRST000');
    expect(scope.setTag).toHaveBeenCalledWith('errorCode', 'PGRST000');
  });

  it('replaces a stack-bearing Error with an unreadable object message instead of sending object coercion', () => {
    const sentry = createSentryMock(createScopeMock());
    const error = new Error('[object Object]');
    error.name = 'AdapterFailure';
    mut(service).sentryModule.set(sentry);

    service.captureException(error);

    const captured = sentry.captureException.mock.calls[0]?.[0] as Error;
    expect(captured).not.toBe(error);
    expect(captured.message).toBe('Unreadable AdapterFailure payload');
    expect(captured.name).toBe('AdapterFailure');
    expect(captured.stack).toBe(error.stack);
    expect(captured.message).not.toContain('[object Object]');
  });

  it('keeps a capture stack and stable code when the original Error has no usable stack', () => {
    const scope = createScopeMock();
    const sentry = createSentryMock(scope);
    const error = Object.assign(new Error('[object Object]', { cause: { message: 'adapter failed' } }), {
      stack: undefined,
      code: 'PGRST000',
    });
    mut(service).sentryModule.set(sentry);

    service.captureException(error, { tags: { operation: 'loadFullProject' } });

    const captured = sentry.captureException.mock.calls[0]?.[0] as Error;
    expect(captured.message).toBe('adapter failed');
    expect(captured.stack).toContain('captureException');
    expect(captured.cause).toBe(error.cause);
    expect(scope.setTag).toHaveBeenCalledWith('errorCode', 'PGRST000');
  });

  it('attaches a sanitized cause object and stable error code to normal Error captures', () => {
    const scope = createScopeMock();
    const sentry = createSentryMock(scope);
    const cause = Object.assign(new Error('socket closed before response'), {
      name: 'NetworkCause',
      code: 'ECONNRESET',
      accessToken: 'cause-secret',
    });
    const error = Object.assign(new Error('network request failed'), { cause });
    mut(service).sentryModule.set(sentry);

    service.captureException(error, { tags: { operation: 'loadProjectsFromCloud' } });

    expect(sentry.captureException).toHaveBeenCalledWith(error);
    expect(scope.setTag).toHaveBeenCalledWith('operation', 'loadProjectsFromCloud');
    expect(scope.setTag).toHaveBeenCalledWith('errorCode', 'ECONNRESET');
    const extraCalls = scope.setExtra.mock.calls as Array<[string, unknown]>;
    const causeExtra = extraCalls.find(([key]) => key === 'cause')?.[1];
    expect(causeExtra).toEqual({
      name: 'NetworkCause',
      message: 'socket closed before response',
      errorCode: 'ECONNRESET',
    });
    expect(JSON.stringify(causeExtra)).not.toContain('cause-secret');
  });

  it('attributes buffered errors to their capture-time user across account switches', () => {
    const scope = createScopeMock();
    const sentry = createSentryMock(scope);
    service.setUser({ id: 'owner-a' });
    service.captureException(new Error('a failure'));
    service.setUser({ id: 'owner-b' });
    mut(service).sentryModule.set(sentry);
    mut(service).flushPendingEvents();
    expect(scope.setUser).toHaveBeenCalledWith({ id: 'owner-a' });
    expect(sentry.setUser).toHaveBeenCalledWith({ id: 'owner-b' });
  });

  it('subscribes the Angular router after lazy SDK initialization and tears down the subscription', async () => {
    const router = {} as Router;
    const loader = new SentryLazyLoaderService(null, router);
    createdServices.push(loader);
    const teardown = vi.fn();
    const TraceService = vi.fn(function () {
      return { ngOnDestroy: teardown };
    });
    const sentry = { ...createSentryMock(createScopeMock()), TraceService };
    const internals = loader as unknown as {
      initSentry: () => Promise<void>;
      loadSentryModule: () => Promise<unknown>;
    };
    vi.spyOn(internals, 'loadSentryModule').mockResolvedValue(sentry);

    expect(TraceService).not.toHaveBeenCalled();
    await internals.initSentry();
    await internals.initSentry();
    expect(TraceService).toHaveBeenCalledExactlyOnceWith(router);
    expect(sentry.init.mock.invocationCallOrder[0]).toBeLessThan(TraceService.mock.invocationCallOrder[0]);
    mut(loader).cleanupPendingFlushResume();
    expect(teardown).toHaveBeenCalledOnce();
  });

  it('retries a failed SDK import without losing the buffered event or creating a retry storm', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => setTimeout(callback, 0));
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(service.triggerLazyInit).mockRestore();
    const internals = service as unknown as {
      loadSentryModule: () => Promise<unknown>;
      buildSentryInitOptions: () => unknown;
    };
    const sentry = createSentryMock(createScopeMock());
    const load = vi.spyOn(internals, 'loadSentryModule')
      .mockRejectedValueOnce(new Error('temporary chunk network failure'))
      .mockResolvedValue(sentry);
    vi.spyOn(internals, 'buildSentryInitOptions').mockReturnValue({});
    try {
      service.captureException(new Error('original local failure'));
      await vi.advanceTimersByTimeAsync(1);
      expect(load).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 10; i++) service.triggerLazyInit();
      expect(load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(load).toHaveBeenCalledTimes(2);
      expect(sentry.captureException).toHaveBeenCalledOnce();
      expect(mut(service).pendingEvents).toHaveLength(0);
    } finally { warn.mockRestore(); vi.unstubAllGlobals(); }
  });

  it('挂起窗口内 captureMessage 不应立即发送到 Sentry', () => {
    vi.useFakeTimers();
    setVisibilityState('hidden');

    const scope = createScopeMock();
    const sentryMock = createSentryMock(scope);
    mut(service).sentryModule.set(sentryMock);

    service.captureMessage('resume warning', { level: 'warning' });

    expect(sentryMock.captureMessage).not.toHaveBeenCalled();
    expect(mut(service).pendingEvents).toHaveLength(1);

    vi.useRealTimers();
    setVisibilityState('visible');
  });

  it('恢复可见后应在 grace 窗口结束后冲刷挂起期间的消息', async () => {
    vi.useFakeTimers();
    setVisibilityState('hidden');

    const scope = createScopeMock();
    const sentryMock = createSentryMock(scope);
    mut(service).sentryModule.set(sentryMock);

    service.captureMessage('resume warning', { level: 'warning' });

    setVisibilityState('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1800);

    expect(sentryMock.captureMessage).toHaveBeenCalledWith('resume warning');
    expect(mut(service).pendingEvents).toHaveLength(0);

    vi.useRealTimers();
  });

  it('pending flush timer id 为 0 时不应重复调度且 cleanup 应清理该 timer', () => {
    const scope = createScopeMock();
    const sentryMock = createSentryMock(scope);
    mut(service).sentryModule.set(sentryMock);
    mut(service).pendingEvents.push({
      type: 'message',
      message: 'resume warning',
      timestamp: Date.now(),
    });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
      .mockImplementation(() => 0 as unknown as ReturnType<typeof setTimeout>);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
      .mockImplementation(() => undefined);

    setVisibilityState('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

    mut(service).cleanupPendingFlushResume();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(0);
  });

  it('DestroyRef 销毁时应移除恢复事件监听器', () => {
    const documentRemoveSpy = vi.spyOn(document, 'removeEventListener');
    const windowRemoveSpy = vi.spyOn(window, 'removeEventListener');

    TestBed.configureTestingModule({
      providers: [SentryLazyLoaderService],
    });
    TestBed.inject(SentryLazyLoaderService);

    TestBed.resetTestingModule();

    expect(documentRemoveSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(windowRemoveSpy).toHaveBeenCalledWith('online', expect.any(Function));
    expect(windowRemoveSpy).toHaveBeenCalledWith('pageshow', expect.any(Function));
  });
});

describe('SentryLazyLoaderService triggerLazyInit', () => {
  it('缺少 DSN 时默认静默，不向控制台输出噪音', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    (environment as { SENTRY_DSN: string }).SENTRY_DSN = '';
    const service = createService();

    service.triggerLazyInit();
    service.triggerLazyInit();

    expect(warnSpy).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
  });

  it('缺少 DSN 时不再缓存待发送事件', () => {
    (environment as { SENTRY_DSN: string }).SENTRY_DSN = '';
    const disabledService = createService();

    disabledService.captureMessage('should be dropped');
    disabledService.captureException(new Error('should also be dropped'));

    expect(mut(disabledService).pendingEvents).toHaveLength(0);
  });

  it('verbose 模式下缺少 DSN 仅输出一次诊断信息', () => {
    localStorage.setItem('nanoflow.verbose', 'true');
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    (environment as { SENTRY_DSN: string }).SENTRY_DSN = '';
    const service = createService();

    service.triggerLazyInit();
    service.triggerLazyInit();

    expect(infoSpy).toHaveBeenCalledTimes(1);
  });
});

describe('SentryLazyLoaderService release', () => {
  const mutableEnvironment = environment as typeof environment & {
    sentryRelease?: string;
    deploymentEpoch?: number | string;
  };
  const originalRelease = mutableEnvironment.sentryRelease;
  const originalDeploymentEpoch = mutableEnvironment.deploymentEpoch;

  afterEach(() => {
    mutableEnvironment.sentryRelease = originalRelease;
    mutableEnvironment.deploymentEpoch = originalDeploymentEpoch;
    delete (document as unknown as { currentScript?: unknown }).currentScript;
    delete (document as unknown as { scripts?: unknown }).scripts;
  });

  it('应优先使用显式注入的 release', () => {
    mutableEnvironment.sentryRelease = 'commit-sha-123';

    const service = createService();

    expect(mut(service).buildRelease()).toBe('nanoflow@commit-sha-123');
  });

  it('缺少显式 release 时应优先使用 main 脚本指纹', () => {
    mutableEnvironment.sentryRelease = '';
    mutableEnvironment.deploymentEpoch = 0;

    const lazyChunkScript = document.createElement('script');
    lazyChunkScript.src = 'https://nanoflow.pages.dev/chunk-45V5LS6K.js';
    const mainScript = document.createElement('script');
    mainScript.src = 'https://nanoflow.pages.dev/main-ABC12345.js';
    Object.defineProperty(document, 'currentScript', {
      configurable: true,
      value: lazyChunkScript,
    });
    Object.defineProperty(document, 'scripts', {
      configurable: true,
      value: [lazyChunkScript, mainScript],
    });

    const service = createService();

    expect(mut(service).buildRelease()).toBe('nanoflow@main-ABC12345');
  });
});

describe('SentryLazyLoaderService setUser', () => {
  let service: SentryLazyLoaderService;
  const originalDsn = environment.SENTRY_DSN;

  beforeEach(() => {
    localStorage.clear();
    (environment as { SENTRY_DSN: string }).SENTRY_DSN = 'https://dsn.example.invalid/1';
    service = createService();
    vi.spyOn(service, 'triggerLazyInit').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetBrowserNetworkSuspensionTrackingForTests();
    setVisibilityState('visible');
    (environment as { SENTRY_DSN: string }).SENTRY_DSN = originalDsn;
  });

  it('Sentry 已初始化时直接调用 setUser', () => {
    const scope = createScopeMock();
    const sentryMock = createSentryMock(scope);
    mut(service).sentryModule.set(sentryMock);

    service.setUser({ id: 'user-123', email: 'test@example.com' });

    expect(sentryMock.setUser).toHaveBeenCalledWith({ id: 'user-123' });
  });

  it('Sentry 未初始化时缓存用户信息', () => {
    service.setUser({ id: 'user-456', email: 'cached@example.com' });

    expect(mut(service).pendingUser).toEqual({ id: 'user-456' });
  });

  it('setUser(null) 清除缓存的用户信息', () => {
    service.setUser({ id: 'user-789' });
    expect(mut(service).pendingUser).not.toBeNull();

    service.setUser(null);
    expect(mut(service).pendingUser).toBeNull();
  });

  it('Sentry 已初始化时 setUser(null) 直接清除', () => {
    const scope = createScopeMock();
    const sentryMock = createSentryMock(scope);
    mut(service).sentryModule.set(sentryMock);

    service.setUser(null);

    expect(sentryMock.setUser).toHaveBeenCalledWith(null);
  });
});

describe('SentryLazyLoaderService telemetry scrubber', () => {
  const originalTelemetryDsn = environment.SENTRY_DSN;
  beforeEach(() => {
    localStorage.clear();
    (environment as { SENTRY_DSN: string }).SENTRY_DSN = 'https://dsn.example.invalid/1';
    resetBrowserNetworkSuspensionTrackingForTests();
    setVisibilityState('visible');
  });
  afterEach(() => {
    resetBrowserNetworkSuspensionTrackingForTests();
    setVisibilityState('visible');
    (environment as { SENTRY_DSN: string }).SENTRY_DSN = originalTelemetryDsn;
  });

  it('应丢弃可恢复的 chunk/JIT/NG0750 版本偏移事件', () => {
    expect(sentryStatic.shouldDropNonActionableSentryEvent({
      exception: {
        values: [{ value: 'Failed to fetch dynamically imported module: https://dde-eight.vercel.app/chunk-ABC.js' }],
      },
    })).toBe(true);

    expect(sentryStatic.shouldDropNonActionableSentryEvent({
      exception: {
        values: [{ value: 'JIT compiler unavailable' }],
      },
    })).toBe(true);

    expect(sentryStatic.shouldDropNonActionableSentryEvent({ message: 'Error: NG0750' })).toBe(true);
  });

  it('应丢弃本地开发和浏览器网络挂起事件但保留业务异常', () => {
    expect(sentryStatic.shouldDropNonActionableSentryEvent({
      environment: 'development',
      request: { url: 'http://localhost:3000/#/projects' },
      exception: { values: [{ value: 'TypeError: Cannot read properties of undefined' }] },
    })).toBe(true);

    expect(sentryStatic.shouldDropNonActionableSentryEvent({
      exception: {
        values: [{ value: 'BrowserNetworkSuspendedError: Browser network IO suspended' }],
      },
    })).toBe(true);

    expect(sentryStatic.shouldDropNonActionableSentryEvent({
      message: '任务存在性查询失败',
      tags: {
        operation: 'pushConnection',
        errorType: 'BrowserNetworkSuspendedError',
      },
      extra: {
        message: 'BrowserNetworkSuspendedError: Browser network IO suspended',
      },
    })).toBe(true);

    expect(sentryStatic.shouldDropNonActionableSentryEvent({
      exception: {
        values: [{ type: 'SupabaseError', value: 'column tasks.completed_at does not exist' }],
      },
    })).toBe(false);
  });

  it('应移除 hash 并脱敏认证相关 query 参数', () => {
    const sanitized = sentryStatic.sanitizeUrlForTelemetry(
      'https://nanoflow.pages.dev/callback?code=abc123&accessToken=camel&token_hash=secret&apiKey=key&statusCode=200&projectId=project-1#access_token=hidden'
    );

    expect(sanitized).toContain('code=%5BREDACTED%5D');
    expect(sanitized).toContain('accessToken=%5BREDACTED%5D');
    expect(sanitized).toContain('token_hash=%5BREDACTED%5D');
    expect(sanitized).toContain('apiKey=%5BREDACTED%5D');
    expect(sanitized).toContain('statusCode=200');
    expect(sanitized).toContain('projectId=%5BREDACTED%5D');
    expect(sanitized).not.toContain('project-1');
    expect(sanitized).not.toContain('abc123');
    expect(sanitized).not.toContain('camel');
    expect(sanitized).not.toContain('secret');
    expect(sanitized).not.toContain('key');
    expect(sanitized).not.toContain('hidden');
  });

  it('应递归脱敏 extra/context 中的敏感字段', () => {
    const redacted = sentryStatic.redactTelemetryRecord({
      access_token: 'secret-token',
      safe: 'kept',
      nested: {
        email: 'user@example.com',
        values: [{
          refreshToken: 'refresh-secret',
          apiKey: 'api-secret',
          statusCode: 200,
          url: 'https://nanoflow.pages.dev/callback?code=abc123&token_hash=secret',
          description: 'email=user@example.com access_token=plain-secret',
          count: 1,
        }],
      },
    });

    expect(redacted).toEqual({
      access_token: '[REDACTED]',
      safe: 'kept',
      nested: {
        email: '[REDACTED]',
        values: [{
          refreshToken: '[REDACTED]',
          apiKey: '[REDACTED]',
          statusCode: 200,
          url: 'https://nanoflow.pages.dev/callback?code=[REDACTED]&token_hash=[REDACTED]',
          description: 'email=[REDACTED] access_token=[REDACTED]',
          count: 1,
        }],
      },
    });
  });

  it('应脱敏普通字符串中的 URL、query token 和邮箱', () => {
    const sanitized = sentryStatic.sanitizeTelemetryString(
      'Login failed for user@example.com at https://nanoflow.pages.dev/callback?code=abc123#access_token=hidden accessToken=camel-secret'
    );

    expect(sanitized).toContain('[REDACTED_EMAIL]');
    expect(sanitized).toContain('code=[REDACTED]');
    expect(sanitized).toContain('accessToken=[REDACTED]');
    expect(sanitized).not.toContain('user@example.com');
    expect(sanitized).not.toContain('abc123');
    expect(sanitized).not.toContain('hidden');
    expect(sanitized).not.toContain('camel-secret');
  });

  it('应脱敏 JSON/冒号形式的认证字段和 Bearer token', () => {
    const jwt = 'eyJaaaaaaaaaaaa.bbbbbbbbbbbb.cccccccccccc';
    const sanitized = sentryStatic.sanitizeTelemetryString(
      `{"access_token":"${jwt}","refresh_token":"refresh-secret","email":"user@example.com"} Authorization: Bearer ${jwt}`
    );

    expect(sanitized).toContain('"access_token":"[REDACTED]"');
    expect(sanitized).toContain('"refresh_token":"[REDACTED]"');
    expect(sanitized).toContain('"email":"[REDACTED]"');
    expect(sanitized).toContain('Authorization: Bearer [REDACTED]');
    expect(sanitized).not.toContain(jwt);
    expect(sanitized).not.toContain('refresh-secret');
    expect(sanitized).not.toContain('user@example.com');
  });

  it('应从 Sentry user 事件中移除邮箱、用户名和 IP', () => {
    const sanitized = sentryStatic.sanitizeSentryEventUser({
      id: 'user-1',
      email: 'user@example.com',
      username: 'display-name',
      ip_address: '127.0.0.1',
      plan: 'pro',
    });

    expect(sanitized).toEqual({ id: 'user-1', plan: 'pro' });
  });
  it('enables streamed spans, excludes static resources, and samples critical flows separately', () => {
    const service = createService();
    const surface = vi.fn(() => ({ name: 'surface' }));
    const stream = vi.fn(() => ({ name: 'SpanStreaming' }));
    const options = mut(service).buildSentryInitOptions({
      browserTracingIntegration: surface,
      spanStreamingIntegration: stream,
      withStreamedSpan: vi.fn((callback: (span: unknown) => unknown) => callback),
      replayIntegration: vi.fn(),
      makeBrowserOfflineTransport: vi.fn(() => vi.fn()),
      makeFetchTransport: vi.fn(),
    });
    const sampler = options.tracesSampler as (context: {
      name: string;
      attributes?: Record<string, unknown>;
      inheritOrSampleWith: (fallback: number) => number;
    }) => number;
    const sample = (name: string, op: string) => sampler({
      name,
      attributes: { 'sentry.op': op },
      inheritOrSampleWith: fallback => fallback,
    });

    expect(options.traceLifecycle).toBe('stream');
    expect(surface).toHaveBeenCalledWith({
      ignoreResourceSpans: ['resource.script', 'resource.css', 'resource.img', 'resource.font', 'resource.media'],
    });
    expect(stream).toHaveBeenCalledOnce();
    expect(sample('/projects', 'pageload')).toBe(0.5);
    expect(sample('acceptance.release_probe', 'observability.probe')).toBe(1);
    expect(sample('resume.recovery', 'resume')).toBe(1);
    expect(sample('GET https://project.supabase.co/rest/v1/tasks', 'http.client')).toBe(0.25);
    expect(sample('resource.img', 'resource.img')).toBe(0.01);
  });

  it('sanitizes streamed span names, adds stable routes, and removes private identifiers', () => {
    const service = createService();
    const options = mut(service).buildSentryInitOptions(createSentryMock(createScopeMock()));
    const safe = options.beforeSendSpan?.({
      trace_id: 'trace-id',
      span_id: 'span-id',
      name: 'GET https://project.supabase.co/rest/v1/tasks/123e4567-e89b-12d3-a456-426614174000?project_id=private-project&email=user%40example.com',
      attributes: {
        'sentry.op': 'http.client',
        'http.url': 'https://project.supabase.co/rest/v1/tasks?token=secret-value',
        'nanoflow.operation': 'task-sync',
        payload: 'private-body',
      },
    } as never);
    expect(safe).toMatchObject({
      name: 'GET https://project.supabase.co/rest/v1/tasks/:record',
      attributes: {
        'sentry.op': 'http.client',
        'http.route': 'https://project.supabase.co/rest/v1/tasks/:record',
      },
    });
    expect(JSON.stringify(safe)).not.toContain('private-project');
    expect(JSON.stringify(safe)).not.toContain('secret-value');
    expect(JSON.stringify(safe)).not.toContain('private-body');
  });

  it('records expected states as structured warnings and low-cardinality metrics without creating issues', () => {
    const service = createService();
    const sentry = createSentryMock(createScopeMock());
    mut(service).sentryModule.set(sentry);
    service.captureExpectedState('pushTask', 'conflict', { taskId: 'private-task' });

    expect(sentry.captureMessage).not.toHaveBeenCalled();
    expect(sentry.logger.warn).toHaveBeenCalledWith(
      'Expected state: conflict',
      { eventType: 'expected_state', operation: 'pushTask', status: 'conflict' },
    );
    expect(sentry.metrics.count).toHaveBeenCalledWith(
      'operation.expected_state_total',
      1,
      { attributes: { operation: 'pushTask', status: 'conflict' } },
    );
  });

  it('attributes expected-state logs to the initialized release without accepting caller data', () => {
    const service = createService();
    const options = mut(service).buildSentryInitOptions({
      browserTracingIntegration: vi.fn(), spanStreamingIntegration: vi.fn(),
      withStreamedSpan: vi.fn((fn: unknown) => fn), replayIntegration: vi.fn(),
      makeBrowserOfflineTransport: vi.fn(() => vi.fn()), makeFetchTransport: vi.fn(),
    });
    const attributes = { eventType: 'expected_state', operation: 'focus.base_revision', status: 'conflict' };
    const log = { message: 'private', level: 'warn' as const, attributes: { ...attributes,
      userId: 'private', 'sentry.release': 'spoofed', 'sentry.environment': 'spoofed' } };
    expect(options.beforeSendLog?.(log)).toEqual({ level: 'warn', message: 'Expected state: conflict',
      attributes: { ...attributes, 'sentry.release': options.release, 'sentry.environment': options.environment } });
    expect(options.beforeSendLog?.(log)).toBeNull();
    expect(options.beforeSendLog?.({ ...log, attributes: { ...attributes, operation: 'focus.private' } })).toBeNull();
    expect(options.beforeSendMetric?.({ name: 'operation.expected_state_total', type: 'counter', value: 1,
      attributes: { ...attributes, sessionId: 'private' } } as never)).toMatchObject({
      attributes: { operation: 'focus.base_revision', status: 'conflict' },
    });
  });

  it('runs traced operations through Sentry startSpan while preserving synchronous fallback', () => {
    const service = createService();
    const sentry = createSentryMock(createScopeMock());
    sentry.startSpan.mockImplementation((_options: unknown, callback: () => unknown) => callback());
    mut(service).sentryModule.set(sentry);

    expect(service.traceOperation({ name: 'sync.retry_queue', op: 'sync.round' }, () => 42)).toBe(42);
    expect(sentry.startNewTrace).not.toHaveBeenCalled();
    expect(sentry.startSpan).toHaveBeenCalledWith({
      name: 'sync.retry_queue',
      op: 'sync.round',
      attributes: undefined,
    }, expect.any(Function));

    mut(service).sentryModule.set(null);
    expect(service.traceOperation({ name: 'sync.retry_queue', op: 'sync.round' }, () => 7)).toBe(7);
  });

  it('resets the inherited Sentry propagation context for an explicit local root span', () => {
    const service = createService();
    const sentry = createSentryMock(createScopeMock());
    mut(service).sentryModule.set(sentry);
    const callback = vi.fn(() => 42);

    expect(service.traceOperation({ name: 'app.resume', op: 'app.resume', parentSpan: null }, callback)).toBe(42);

    expect(sentry.startNewTrace).toHaveBeenCalledOnce();
    expect(sentry.startNewTrace.mock.invocationCallOrder[0]).toBeLessThan(sentry.startSpan.mock.invocationCallOrder[0]);
    expect(sentry.startSpan).toHaveBeenCalledWith(expect.objectContaining({ parentSpan: null }), callback);
  });

  it('keeps waiting for delayed Sentry initialization before emitting the trace probe', () => {
    vi.useFakeTimers();
    const service = createService();
    const sentry = createSentryMock(createScopeMock());
    sentry.startSpan.mockImplementation((_options: unknown, callback: () => unknown) => callback());
    const mutableEnvironment = environment as typeof environment & {
      production: boolean;
      deploymentTarget: string;
    };
    const previousProduction = mutableEnvironment.production;
    const previousTarget = mutableEnvironment.deploymentTarget;
    mutableEnvironment.production = true;
    mutableEnvironment.deploymentTarget = 'production';
    window.history.replaceState(null, '', '/?nanoflow_sentry_error_probe=deadbeefcafebabe&nanoflow_sentry_trace_probe=1#/projects');
    try {
      service.runReleaseAcceptanceProbeFromLocation();
      vi.advanceTimersByTime(15_000);
      expect(sentry.captureException).not.toHaveBeenCalled();
      mut(service).sentryModule.set(sentry);
      vi.advanceTimersByTime(500);
      expect(sentry.captureException).toHaveBeenCalledOnce();
      expect((window as unknown as Record<string, unknown>).__nanoflowSentryProbeCaptured).toBe(true);
    } finally {
      vi.clearAllTimers();
      mutableEnvironment.production = previousProduction;
      mutableEnvironment.deploymentTarget = previousTarget;
      window.history.replaceState(null, '', '/');
    }
  });

  it('runs the probe from an early URL snapshot after router initialization removes query parameters', () => {
    const service = createService();
    const sentry = createSentryMock(createScopeMock());
    sentry.startSpan.mockImplementation((_options: unknown, callback: () => unknown) => callback());
    mut(service).sentryModule.set(sentry);
    const mutableEnvironment = environment as typeof environment & {
      production: boolean;
      deploymentTarget: string;
    };
    const previousProduction = mutableEnvironment.production;
    const previousTarget = mutableEnvironment.deploymentTarget;
    mutableEnvironment.production = true;
    mutableEnvironment.deploymentTarget = 'production';
    window.history.replaceState(null, '', '/#/projects');
    try {
      service.runReleaseAcceptanceProbeFromLocation({
        errorNonce: '1234567890abcdef',
        traceProbe: true,
      });
      expect(sentry.captureException).toHaveBeenCalledOnce();
      expect(window.location.search).toBe('');
      expect((window as unknown as Record<string, unknown>).__nanoflowSentryProbeCaptured).toBe(true);
    } finally {
      mutableEnvironment.production = previousProduction;
      mutableEnvironment.deploymentTarget = previousTarget;
      window.history.replaceState(null, '', '/');
    }
  });

  it.each([
    ['1234567890abcdef01', 'attempt-01'],
    ['1234567890abcdef02', 'attempt-02'],
    ['1234567890abcdef00', null],
    ['000000000000000002', null],
  ])('scopes a synthetic issue to its release and valid workflow attempt (%s)', (nonce, attempt) => {
    const service = createService();
    const scope = createScopeMock();
    mut(service).sentryModule.set(createSentryMock(scope));
    const config = environment as { production: boolean; deploymentTarget: string; sentryRelease?: string };
    const previous = { production: config.production, deploymentTarget: config.deploymentTarget, sentryRelease: config.sentryRelease };
    const sha = '1234567890abcdef1234567890abcdef12345678';
    Object.assign(config, { production: true, deploymentTarget: 'production', sentryRelease: sha });
    window.history.replaceState(null, '', '/?nanoflow_sentry_error_probe=' + nonce);

    try {
      service.runReleaseAcceptanceProbeFromLocation();
      if (attempt) {
        expect(scope.setFingerprint).toHaveBeenCalledExactlyOnceWith([
          'nanoflow', 'automation', 'release.acceptance', 'nanoflow-' + sha, attempt,
        ]);
      } else {
        expect(scope.setFingerprint).not.toHaveBeenCalled();
      }
    } finally {
      Object.assign(config, previous);
      window.history.replaceState(null, '', '/');
    }
  });

  it('emits a one-shot release error and trace probe without leaking the probe token in the URL', () => {
    const service = createService();
    const sentry = createSentryMock(createScopeMock());
    sentry.startSpan.mockImplementation((options: unknown, callback: () => unknown) => {
      void options;
      return callback();
    });
    mut(service).sentryModule.set(sentry);
    const mutableEnvironment = environment as typeof environment & {
      production: boolean;
      deploymentTarget: string;
    };
    const previousProduction = mutableEnvironment.production;
    const previousTarget = mutableEnvironment.deploymentTarget;
    mutableEnvironment.production = true;
    mutableEnvironment.deploymentTarget = 'production';
    window.history.replaceState(
      null,
      '',
      '/?nanoflow_sentry_error_probe=1234567890abcdef&nanoflow_sentry_trace_probe=1#/projects',
    );

    try {
      service.runReleaseAcceptanceProbeFromLocation();

      const captured = sentry.captureException.mock.calls[0]?.[0] as Error;
      expect(captured).toBeInstanceOf(Error);
      expect(captured.name).toBe('SentryAcceptanceProbeError');
      expect(captured.message).toBe('NANOFLOW release acceptance error 1234567890abcdef');
      expect(captured.stack).toContain('runReleaseAcceptanceProbeFromLocation');
      expect(captured.cause).toBeInstanceOf(Error);
      expect(sentry.startSpan.mock.calls.map(call => (call[0] as { name: string }).name)).toEqual([
        'acceptance.release_probe',
        'acceptance.child_span',
      ]);
      expect(sentry.startSpan.mock.calls[0]?.[0]).toMatchObject({
        name: 'acceptance.release_probe',
        forceTransaction: true,
        parentSpan: null,
      });
      expect(sentry.logger.warn).toHaveBeenCalledWith(
        'Expected state: retrying',
        { eventType: 'expected_state', operation: 'startup.recovery', status: 'retrying' },
      );
      expect(window.location.search).toBe('');
      expect(window.location.hash).toBe('#/projects');
      expect((window as unknown as Record<string, unknown>).__nanoflowSentryProbeCaptured).toBe(true);
      service.runReleaseAcceptanceProbeFromLocation();
      expect(sentry.captureException).toHaveBeenCalledOnce();
    } finally {
      mutableEnvironment.production = previousProduction;
      mutableEnvironment.deploymentTarget = previousTarget;
      window.history.replaceState(null, '', '/');
    }
  });

});
