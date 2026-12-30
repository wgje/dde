import { signal } from '@angular/core';
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { AndroidWidgetBootstrapCallbackResult } from '../../../services/widget-binding.service';
import type { AndroidWidgetBootstrapRequest, StartupEntryIntent } from '../../../utils/startup-entry-intent';
import { WorkspaceShellAndroidWidgetLazyLoadController } from './workspace-shell-android-widget-lazy-load.controller';
import { startWidgetBootstrapAttempt } from './workspace-shell-android-widget-bootstrap-processing.controller';

const VALID_BOOTSTRAP_ROUTE =
  '/projects?entry=twa&intent=open-workspace&widgetBootstrap=1'
  + '&widgetBootstrapReturnUri=nanoflow-widget%3A%2F%2Fbootstrap'
  + '&widgetInstallationId=11111111-1111-4111-8111-111111111111'
  + '&widgetDeviceId=22222222-2222-4222-8222-222222222222'
  + '&widgetDeviceSecret=super-secret-device-key'
  + '&widgetInstanceId=33333333-3333-4333-8333-333333333333'
  + '&widgetHostInstanceId=42'
  + '&widgetSizeBucket=4x2'
  + '&widgetBootstrapNonce=44444444-4444-4444-8444-444444444444';

const VALID_BOOTSTRAP_REQUEST: AndroidWidgetBootstrapRequest = {
  callbackUri: 'nanoflow-widget://bootstrap',
  clientVersion: null,
  installationId: '11111111-1111-4111-8111-111111111111',
  deviceId: '22222222-2222-4222-8222-222222222222',
  deviceSecret: 'super-secret-device-key',
  instanceId: '33333333-3333-4333-8333-333333333333',
  hostInstanceId: '42',
  sizeBucket: '4x2',
  bootstrapNonce: '44444444-4444-4444-8444-444444444444',
  pendingPushToken: null,
};

const STARTUP_ENTRY_INTENT: StartupEntryIntent = {
  entry: 'twa',
  intent: 'open-workspace',
  rawIntent: 'open-workspace',
  androidWidgetBootstrap: true,
  widgetGateEntryId: null,
};

afterEach(() => {
  vi.useRealTimers();
  window.sessionStorage.removeItem('nanoflow.android-widget-bootstrap');
  window.sessionStorage.removeItem('nanoflow.android-widget-startup-intent');
});

describe('WorkspaceShellAndroidWidgetLazyLoadController', () => {
  it.each([false, true])('enforces bootstrap retry backoff on repeated sync (exhaust: %s)', async exhaust => {
    vi.useFakeTimers();
    const request = { ...VALID_BOOTSTRAP_REQUEST, originOwnerUserId: 'user-a' };
    const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(request);
    const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    const completeAndroidBootstrap = vi.fn()
      .mockRejectedValue(new Error('transient native bridge failure'));
    if (!exhaust) completeAndroidBootstrap.mockRejectedValueOnce(new Error('transient native bridge failure'))
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'expected-test-stop', message: 'stop after retry evidence' },
      });
    const warningToast = vi.fn();
    const clearWarning = vi.fn();
    const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => window.sessionStorage,
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent: signal<StartupEntryIntent | null>(null),
      currentUserId: () => 'user-a',
      isSessionInitialized: () => true,
      completeAndroidBootstrap,
      consumeStartupEntryIntent: vi.fn(),
      beforeUnloadManager: { suppressNextConfirmation: vi.fn() },
      logger: { warn: vi.fn() },
      getWindow: () => ({ location: { assign: vi.fn(), replace: vi.fn() } }),
      getDocument: () => ({}),
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }),
      warningToast,
      clearWarning,
    });

    try {
      controller.persistPendingBootstrap(request);
      await controller.complete(request);
      expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1);
      expect(warningToast).toHaveBeenCalledWith(
        '小组件初始化暂未完成',
        '正在自动重试；仍失败时请刷新页面',
      );

      // The real route and auth effects may run again while retry is pending.
      controller.syncProcessing();
      await controller.complete(request);
      await vi.advanceTimersByTimeAsync(999);
      expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(completeAndroidBootstrap).toHaveBeenCalledTimes(2);
      expect(completeAndroidBootstrap).toHaveBeenLastCalledWith(request);
      if (exhaust) {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(completeAndroidBootstrap).toHaveBeenCalledTimes(7);
        expect(warningToast).toHaveBeenLastCalledWith('小组件初始化失败', '自动重试未成功，请刷新页面继续');
        expect(pendingBootstrap()).toEqual(request);
        controller.syncProcessing();
        await controller.complete(request);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(completeAndroidBootstrap).toHaveBeenCalledTimes(7);
      } else {
        expect(clearWarning).toHaveBeenCalledTimes(1);
      }
    } finally {
      controller.teardown();
    }
  });
  it('clears a transient retry notice when the owner changes before retry', async () => {
    vi.useFakeTimers();
    const request = { ...VALID_BOOTSTRAP_REQUEST, originOwnerUserId: 'user-a' };
    const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(request);
    const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    let currentUser = 'user-a';
    const completeAndroidBootstrap = vi.fn().mockRejectedValueOnce(new Error('transient completion failure'));
    const warningToast = vi.fn();
    const clearWarning = vi.fn();
    const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => window.sessionStorage,
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent: signal<StartupEntryIntent | null>(null),
      currentUserId: () => currentUser,
      isSessionInitialized: () => true,
      completeAndroidBootstrap,
      consumeStartupEntryIntent: vi.fn(),
      beforeUnloadManager: { suppressNextConfirmation: vi.fn() },
      logger: { warn: vi.fn() },
      getWindow: () => ({ location: { assign: vi.fn(), replace: vi.fn() } }),
      getDocument: () => ({}),
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }),
      warningToast,
      clearWarning,
    });

    try {
      controller.persistPendingBootstrap(request);
      await controller.complete(request);
      expect(warningToast).toHaveBeenCalledWith(
        '小组件初始化暂未完成',
        '正在自动重试；仍失败时请刷新页面',
      );

      currentUser = 'user-b';
      controller.syncProcessing();
      expect(pendingBootstrap()).toBeNull();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1);
      expect(clearWarning).toHaveBeenCalledTimes(1);
    } finally {
      controller.teardown();
    }
  });
  it.each(['bootstrapTicket', 'bootstrapTicketId'] as const)(
    'does not publish an old callback or stall a renewed %s with the same nonce', async field => {
      const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const request: AndroidWidgetBootstrapRequest = {
        ...VALID_BOOTSTRAP_REQUEST, deviceSecret: null, clientVersion: '1.0',
        originOwnerUserId: owner, bootstrapPhase: 'register',
        bootstrapTicket: 'v1.abcdefghijklmnop.abcdefghijklmnopqrstuv',
        bootstrapTicketId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      };
      const renewed = { ...request, [field]: field === 'bootstrapTicket'
        ? 'v1.ponmlkjihgfedcba.abcdefghijklmnopqrstuv'
        : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
      const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(request);
      const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
      let resolveFirst!: (value: unknown) => void;
      let resolveSecond!: (value: unknown) => void;
      const completeAndroidBootstrap = vi.fn()
        .mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }))
        .mockReturnValueOnce(new Promise(resolve => { resolveSecond = resolve; }));
      const assign = vi.fn();
      const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
        getStorage: () => window.sessionStorage, pendingBootstrap, pendingCallback,
        deferredStartupEntryIntent: signal<StartupEntryIntent | null>(null),
        currentUserId: () => owner, isSessionInitialized: () => true, completeAndroidBootstrap,
        consumeStartupEntryIntent: vi.fn(),
        beforeUnloadManager: { suppressNextConfirmation: vi.fn() }, logger: { warn: vi.fn() },
        getWindow: () => ({ location: { assign, replace: vi.fn() } }),
        getDocument: () => ({}), readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }),
        warningToast: vi.fn(),
      });
      const first = controller.complete(request);
      pendingBootstrap.set(renewed);
      resolveFirst({ ok: true, value: {
        callbackUrl: 'nanoflow-widget://bootstrap?old=1', callbackIntentUrl: 'intent://bootstrap',
        deviceId: request.deviceId, instanceId: request.instanceId, bindingGeneration: 1,
        expiresAt: '2099-01-01T00:00:00.000Z', widgetToken: 'old-token',
      } });
      try {
        await first;
        expect(pendingCallback()).toBeNull();
        expect(assign).not.toHaveBeenCalled();
        expect(pendingBootstrap()).toEqual(renewed);
        expect(completeAndroidBootstrap).toHaveBeenCalledTimes(2);
        expect(completeAndroidBootstrap).toHaveBeenLastCalledWith(renewed);
      } finally {
        controller.teardown();
        resolveSecond?.({ ok: false, error: { code: 'test-stop', message: 'stop' } });
      }
    },
  );

  it('keeps pre-auth capture local, then stamps and completes the settled owner exactly once', async () => {
    const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(null);
    const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    const deferredStartupEntryIntent = signal<StartupEntryIntent | null>(null);
    const currentUserId = signal<string | null>(null);
    const sessionInitialized = signal(false);
    const consumeStartupEntryIntent = vi.fn();
    const completeAndroidBootstrap = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'expected-test-stop', message: 'stop after accepted preparation' },
    });
    const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => window.sessionStorage,
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent,
      currentUserId,
      isSessionInitialized: sessionInitialized,
      completeAndroidBootstrap,
      consumeStartupEntryIntent,
      beforeUnloadManager: { suppressNextConfirmation: vi.fn() },
      logger: { warn: vi.fn() },
      getWindow: () => undefined,
      getDocument: () => undefined,
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: false }),
      warningToast: vi.fn(),
    });

    expect(controller.captureFromRoute(
      `${VALID_BOOTSTRAP_ROUTE}&originOwnerUserId=route-attacker`,
    )).toBe(true);

    expect(pendingBootstrap()).toEqual(VALID_BOOTSTRAP_REQUEST);
    expect(deferredStartupEntryIntent()).toEqual(STARTUP_ENTRY_INTENT);
    expect(window.sessionStorage.getItem('nanoflow.android-widget-bootstrap')).toBeNull();
    expect(window.sessionStorage.getItem('nanoflow.android-widget-startup-intent')).toBeNull();
    // The startup query survives until the settled owner capture is persisted and read back.
    expect(consumeStartupEntryIntent).not.toHaveBeenCalled();

    controller.syncProcessing();
    expect(completeAndroidBootstrap).not.toHaveBeenCalled();

    sessionInitialized.set(true);
    currentUserId.set('user-a');
    controller.syncProcessing();
    controller.syncProcessing();

    expect(consumeStartupEntryIntent).toHaveBeenCalledTimes(1);
    expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1);
    expect(completeAndroidBootstrap).toHaveBeenCalledWith({
      ...VALID_BOOTSTRAP_REQUEST,
      originOwnerUserId: 'user-a',
    });
    await vi.waitFor(() => expect(pendingBootstrap()).toBeNull());
    controller.syncProcessing();
    expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1);
  });

  it('keeps the durable request and does not re-complete while the callback waits for a gesture', async () => {
    const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(null);
    const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    const deferredStartupEntryIntent = signal<StartupEntryIntent | null>(null);
    const currentUserId = signal<string | null>('user-a');
    const sessionInitialized = signal(true);
    const assign = vi.fn();
    const callback: AndroidWidgetBootstrapCallbackResult = {
      callbackIntentUrl: 'intent://bootstrap',
      callbackUrl: 'nanoflow-widget://bootstrap?ok=1',
      deviceId: VALID_BOOTSTRAP_REQUEST.deviceId,
      bindingGeneration: 1,
      expiresAt: '2026-08-01T00:00:00.000Z',
      instanceId: VALID_BOOTSTRAP_REQUEST.instanceId,
      widgetToken: 'widget-token',
    };
    const completeAndroidBootstrap = vi.fn().mockResolvedValue({ ok: true, value: callback });
    const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => window.sessionStorage,
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent,
      currentUserId,
      isSessionInitialized: sessionInitialized,
      completeAndroidBootstrap,
      consumeStartupEntryIntent: vi.fn(),
      beforeUnloadManager: { suppressNextConfirmation: vi.fn() },
      logger: { warn: vi.fn() },
      getWindow: () => ({ location: { assign, replace: vi.fn() } }),
      getDocument: () => ({}),
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }),
      warningToast: vi.fn(),
    });

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    controller.syncProcessing();
    await vi.waitFor(() => expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(pendingCallback()).toEqual(callback));
    expect(assign).not.toHaveBeenCalled();
    expect(pendingBootstrap()).toEqual({ ...VALID_BOOTSTRAP_REQUEST, originOwnerUserId: 'user-a' });
    expect(window.sessionStorage.getItem('nanoflow.android-widget-bootstrap')).not.toBeNull();

    controller.syncProcessing();
    expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1);

    controller.dismissManualCallback();
    expect(pendingCallback()).toBeNull();
    expect(pendingBootstrap()).toBeNull();
    expect(window.sessionStorage.getItem('nanoflow.android-widget-bootstrap')).toBeNull();
  });

  it.each(['new-capture', 'new-owner', 'stale-dismiss', 'session-resume'] as const)(
    'does not dispatch or settle a stale manual callback after %s', async change => {
      const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(null);
      const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
      const currentUserId = signal('user-a');
      const sessionInitialized = signal(true);
      const assign = vi.fn();
      const replace = vi.fn();
      const suppressNextConfirmation = vi.fn();
      const callback: AndroidWidgetBootstrapCallbackResult = {
        callbackIntentUrl: 'intent://bootstrap',
        callbackUrl: 'nanoflow-widget://bootstrap?ok=1',
        deviceId: VALID_BOOTSTRAP_REQUEST.deviceId,
        bindingGeneration: 1,
        expiresAt: '2099-01-01T00:00:00.000Z',
        instanceId: VALID_BOOTSTRAP_REQUEST.instanceId,
        widgetToken: 'widget-token',
      };
      const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
        getStorage: () => window.sessionStorage, pendingBootstrap, pendingCallback,
        deferredStartupEntryIntent: signal<StartupEntryIntent | null>(null),
        currentUserId, isSessionInitialized: sessionInitialized,
        completeAndroidBootstrap: vi.fn().mockResolvedValue({ ok: true, value: callback }),
        consumeStartupEntryIntent: vi.fn(),
        beforeUnloadManager: { suppressNextConfirmation }, logger: { warn: vi.fn() },
        getWindow: () => ({ location: { assign, replace } }), getDocument: () => ({}),
        readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }), warningToast: vi.fn(),
      });
      try {
        expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
        controller.syncProcessing();
        await vi.waitFor(() => expect(pendingCallback()).toEqual(callback));
        if (change === 'new-capture') {
          const newRoute = VALID_BOOTSTRAP_ROUTE.replace(VALID_BOOTSTRAP_REQUEST.bootstrapNonce,
            '55555555-5555-4555-8555-555555555555');
          expect(controller.captureFromRoute(newRoute)).toBe(true);
          expect(pendingCallback()).toBeNull();
        } else if (change === 'new-owner') {
          currentUserId.set('user-b');
        } else if (change === 'session-resume') {
          sessionInitialized.set(false);
          controller.syncProcessing();
          expect(pendingCallback()).toBeNull();
        } else {
          pendingBootstrap.set({ ...VALID_BOOTSTRAP_REQUEST, hostInstanceId: '43' });
        }
        const latestRequest = pendingBootstrap();
        if (change === 'stale-dismiss') controller.dismissManualCallback();
        else controller.continueManualCallback();
        controller.useIntentFallback();
        expect(pendingCallback()).toBeNull();
        expect(pendingBootstrap()).toEqual(latestRequest);
        expect(assign).not.toHaveBeenCalled();
        expect(replace).not.toHaveBeenCalled();
        expect(suppressNextConfirmation).not.toHaveBeenCalled();
        if (change === 'session-resume') {
          sessionInitialized.set(true);
          controller.syncProcessing();
          await vi.waitFor(() => expect(pendingCallback()).toEqual(callback));
        }
      } finally {
        controller.teardown();
      }
    },
  );

  it.each(['timer', 'click-after-clock-change', 'already-expired', 'queued-old-timer'] as const)(
    'retires only the expired manual return for %s', async expiryPath => {
      vi.useFakeTimers();
      const schedule = vi.spyOn(globalThis, 'setTimeout');
      const request = {
        ...VALID_BOOTSTRAP_REQUEST, originOwnerUserId: 'user-a',
        bootstrapActionExpiresAtMs: Date.now() + (expiryPath === 'already-expired' ? -1 : 5000),
      };
      const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(request);
      const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
      const assign = vi.fn();
      const replace = vi.fn();
      const warningToast = vi.fn();
      const completeAndroidBootstrap = vi.fn().mockResolvedValue({ ok: true, value: {
        callbackIntentUrl: 'intent://bootstrap', callbackUrl: 'nanoflow-widget://bootstrap',
        deviceId: request.deviceId, bindingGeneration: 7, expiresAt: '2099-01-01T00:00:00Z',
        instanceId: request.instanceId, widgetToken: 'test-widget-token',
      } });
      const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
        getStorage: () => window.sessionStorage, pendingBootstrap, pendingCallback,
        deferredStartupEntryIntent: signal<StartupEntryIntent | null>(null),
        currentUserId: () => 'user-a', isSessionInitialized: () => true, completeAndroidBootstrap,
        consumeStartupEntryIntent: vi.fn(),
        beforeUnloadManager: { suppressNextConfirmation: vi.fn() }, logger: { warn: vi.fn() },
        getWindow: () => ({ location: { assign, replace } }), getDocument: () => ({}),
        readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }), warningToast,
      });
      try {
        controller.persistPendingBootstrap(request);
        await controller.complete(request);
        if (expiryPath !== 'already-expired') expect(pendingCallback()).not.toBeNull();
        if (expiryPath === 'queued-old-timer') {
          const oldTimer = schedule.mock.calls.find(([, delay]) => delay === 5000)?.[0];
          if (typeof oldTimer !== 'function') throw new Error('Old return timer was not scheduled');
          const renewed = {
            ...request, bootstrapNonce: '55555555-5555-4555-8555-555555555555',
            bootstrapActionExpiresAtMs: Date.now() + 10000,
          };
          pendingBootstrap.set(renewed);
          await controller.complete(renewed);
          vi.setSystemTime(request.bootstrapActionExpiresAtMs);
          const callsBeforeRace = schedule.mock.calls.length;
          oldTimer();
          expect(schedule).toHaveBeenCalledTimes(callsBeforeRace);
          expect(pendingBootstrap()).toEqual(renewed);
          expect(pendingCallback()).not.toBeNull();
          expect(warningToast).not.toHaveBeenCalled();
          return;
        }
        if (expiryPath === 'timer') await vi.advanceTimersByTimeAsync(5000);
        if (expiryPath === 'click-after-clock-change') vi.setSystemTime(request.bootstrapActionExpiresAtMs);
        controller.continueManualCallback();
        controller.useIntentFallback();
        expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1);
        expect(assign).not.toHaveBeenCalled();
        expect(replace).not.toHaveBeenCalled();
        expect(pendingCallback()).toBeNull();
        expect(pendingBootstrap()).toEqual(request);
        expect(window.sessionStorage.getItem('nanoflow.android-widget-bootstrap')).not.toBeNull();
        expect(warningToast).toHaveBeenCalledExactlyOnceWith('绑定请求已失效', '请从桌面重新打开 NanoFlow 小组件');
      } finally {
        controller.teardown();
        schedule.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it('keeps the durable request after a no-throw dispatch and resumes after a reload', async () => {
    const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(null);
    const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    const deferredStartupEntryIntent = signal<StartupEntryIntent | null>(null);
    const assign = vi.fn();
    const callback: AndroidWidgetBootstrapCallbackResult = {
      callbackIntentUrl: 'intent://bootstrap',
      callbackUrl: 'nanoflow-widget://bootstrap?ok=1',
      deviceId: VALID_BOOTSTRAP_REQUEST.deviceId,
      bindingGeneration: 1,
      expiresAt: '2026-08-01T00:00:00.000Z',
      instanceId: VALID_BOOTSTRAP_REQUEST.instanceId,
      widgetToken: 'widget-token',
    };
    const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => window.sessionStorage,
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent,
      currentUserId: () => 'user-a',
      isSessionInitialized: () => true,
      completeAndroidBootstrap: vi.fn().mockResolvedValue({ ok: true, value: callback }),
      consumeStartupEntryIntent: vi.fn(),
      beforeUnloadManager: { suppressNextConfirmation: vi.fn() },
      logger: { warn: vi.fn() },
      getWindow: () => ({ location: { assign, replace: vi.fn() } }),
      getDocument: () => ({}),
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }),
      warningToast: vi.fn(),
    });

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    controller.syncProcessing();
    await vi.waitFor(() => expect(pendingCallback()).not.toBeNull());
    controller.continueManualCallback();

    expect(assign).toHaveBeenCalledWith(callback.callbackIntentUrl);
    expect(pendingBootstrap()).not.toBeNull();
    expect(window.sessionStorage.getItem('nanoflow.android-widget-bootstrap')).not.toBeNull();
    controller.teardown();

    const reloadedPending = signal<AndroidWidgetBootstrapRequest | null>(null);
    const reloadedCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    const reloadedIntent = signal<StartupEntryIntent | null>(null);
    const reloadedComplete = vi.fn().mockResolvedValue({ ok: true, value: callback });
    const reloaded = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => window.sessionStorage,
      pendingBootstrap: reloadedPending,
      pendingCallback: reloadedCallback,
      deferredStartupEntryIntent: reloadedIntent,
      currentUserId: () => 'user-a',
      isSessionInitialized: () => true,
      completeAndroidBootstrap: reloadedComplete,
      consumeStartupEntryIntent: vi.fn(),
      beforeUnloadManager: { suppressNextConfirmation: vi.fn() },
      logger: { warn: vi.fn() },
      getWindow: () => ({ location: { assign: vi.fn(), replace: vi.fn() } }),
      getDocument: () => ({}),
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }),
      warningToast: vi.fn(),
    });
    reloaded.restoreAll();
    reloaded.syncProcessing();

    await vi.waitFor(() => expect(reloadedComplete).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(reloadedCallback()).toEqual(callback));
    expect(reloadedPending()).not.toBeNull();
  });
  it('keeps newest A state when generation changes after the inner completion check', async () => {
    const request = { ...VALID_BOOTSTRAP_REQUEST, originOwnerUserId: 'user-a' };
    const newestNonce = '55555555-5555-4555-8555-555555555555';
    const newestRequest = { ...VALID_BOOTSTRAP_REQUEST, bootstrapNonce: newestNonce };
    const newestRoute = VALID_BOOTSTRAP_ROUTE.replace(request.bootstrapNonce, newestNonce);
    const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(request);
    const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    const deferredStartupEntryIntent = signal<StartupEntryIntent | null>(null);
    const currentUserId = signal<string | null>('user-a');
    const sessionInitialized = signal(true);
    const warningToast = vi.fn();
    const assign = vi.fn();
    let resolveFirst!: (result: { ok: true; value: AndroidWidgetBootstrapCallbackResult }) => void;
    const firstResult = new Promise<{ ok: true; value: AndroidWidgetBootstrapCallbackResult }>(resolve => {
      resolveFirst = resolve;
    });
    const callback: AndroidWidgetBootstrapCallbackResult = {
      callbackIntentUrl: 'intent://bootstrap',
      callbackUrl: 'nanoflow-widget://bootstrap?ok=1',
      deviceId: request.deviceId,
      bindingGeneration: 1,
      expiresAt: '2026-08-01T00:00:00.000Z',
      instanceId: request.instanceId,
      widgetToken: 'widget-token',
    };
    const completeAndroidBootstrap = vi.fn()
      .mockReturnValueOnce(firstResult)
      .mockResolvedValue({ ok: true as const, value: callback });
    const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => window.sessionStorage,
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent,
      currentUserId,
      isSessionInitialized: sessionInitialized,
      completeAndroidBootstrap,
      consumeStartupEntryIntent: vi.fn(),
      beforeUnloadManager: { suppressNextConfirmation: vi.fn() },
      logger: { warn: vi.fn() },
      getWindow: () => ({ location: { assign, replace: vi.fn() } }),
      getDocument: () => undefined,
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: false }),
      warningToast,
    });
    const boundary = controller as unknown as {
      completeCurrentBootstrap: typeof completeAndroidBootstrap;
    };
    const completeCurrentBootstrap = boundary.completeCurrentBootstrap.bind(boundary);
    let markInnerPassed!: () => void;
    let releaseSettlement!: () => void;
    const innerPassed = new Promise<void>(resolve => { markInnerPassed = resolve; });
    const settlementGate = new Promise<void>(resolve => { releaseSettlement = resolve; });
    vi.spyOn(boundary, 'completeCurrentBootstrap').mockImplementation(async nextRequest => {
      const result = await completeCurrentBootstrap(nextRequest);
      markInnerPassed();
      await settlementGate;
      return result;
    });

    const staleCompletion = controller.complete(request);
    resolveFirst({ ok: true, value: callback });
    await innerPassed;
    currentUserId.set('user-b');
    startWidgetBootstrapAttempt(() => controller.syncProcessing());
    currentUserId.set('user-a');
    startWidgetBootstrapAttempt(() => controller.syncProcessing());
    expect(controller.captureFromRoute(newestRoute)).toBe(true);
    releaseSettlement();
    await staleCompletion;

    expect(assign).not.toHaveBeenCalled();
    expect(pendingCallback()).toBeNull();
    expect(warningToast).not.toHaveBeenCalled();
    expect(pendingBootstrap()).toEqual({ ...newestRequest, originOwnerUserId: 'user-a' });
    expect(deferredStartupEntryIntent()).toEqual(STARTUP_ENTRY_INTENT);
  });
});


describe('WorkspaceShellAndroidWidgetLazyLoadController teardown fencing', () => {
  afterEach(() => {
    window.sessionStorage.removeItem('nanoflow.android-widget-bootstrap');
    window.sessionStorage.removeItem('nanoflow.android-widget-startup-intent');
  });

  it('ignores late capture, persistence, completion, and processing after teardown', async () => {
    const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(null);
    const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    const deferredStartupEntryIntent = signal<StartupEntryIntent | null>(null);
    const currentUserId = signal<string | null>('user-a');
    const sessionInitialized = signal(true);
    const completeAndroidBootstrap = vi.fn();
    const assign = vi.fn();
    const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => window.sessionStorage,
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent,
      currentUserId,
      isSessionInitialized: sessionInitialized,
      completeAndroidBootstrap,
      consumeStartupEntryIntent: vi.fn(),
      beforeUnloadManager: { suppressNextConfirmation: vi.fn() },
      logger: { warn: vi.fn() },
      getWindow: () => ({ location: { assign, replace: vi.fn() } }),
      getDocument: () => undefined,
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: true }),
      warningToast: vi.fn(),
    });

    controller.teardown();
    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(false);
    expect(pendingBootstrap()).toBeNull();
    expect(window.sessionStorage.getItem('nanoflow.android-widget-bootstrap')).toBeNull();

    controller.persistPendingBootstrap(VALID_BOOTSTRAP_REQUEST);
    expect(window.sessionStorage.getItem('nanoflow.android-widget-bootstrap')).toBeNull();

    await controller.complete(VALID_BOOTSTRAP_REQUEST);
    controller.syncProcessing();
    expect(completeAndroidBootstrap).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it('skips startup query cleanup when the live route already left the captured route', async () => {
    const pendingBootstrap = signal<AndroidWidgetBootstrapRequest | null>(null);
    const pendingCallback = signal<AndroidWidgetBootstrapCallbackResult | null>(null);
    const deferredStartupEntryIntent = signal<StartupEntryIntent | null>(null);
    const consumeStartupEntryIntent = vi.fn();
    const completeAndroidBootstrap = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'expected-test-stop', message: 'stop after accepted preparation' },
    });
    const controller = new WorkspaceShellAndroidWidgetLazyLoadController({
      getStorage: () => window.sessionStorage,
      pendingBootstrap,
      pendingCallback,
      deferredStartupEntryIntent,
      currentUserId: () => 'user-a',
      isSessionInitialized: () => true,
      completeAndroidBootstrap,
      consumeStartupEntryIntent,
      beforeUnloadManager: { suppressNextConfirmation: vi.fn() },
      logger: { warn: vi.fn() },
      getWindow: () => undefined,
      getDocument: () => undefined,
      readRuntimePlatform: () => ({ isAndroid: true, isTwa: false }),
      routeUrl: () => '/projects/other',
      warningToast: vi.fn(),
    });

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    controller.syncProcessing();

    expect(consumeStartupEntryIntent).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(completeAndroidBootstrap).toHaveBeenCalledTimes(1));
  });
});
