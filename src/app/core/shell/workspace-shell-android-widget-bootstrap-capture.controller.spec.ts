import { describe, expect, it, vi } from 'vitest';

import type {
  AndroidWidgetBootstrapRequest,
  StartupEntryIntent,
} from '../../../utils/startup-entry-intent';
import {
  WorkspaceShellAndroidWidgetBootstrapCaptureController,
  type WorkspaceShellAndroidWidgetBootstrapCaptureControllerOptions,
} from './workspace-shell-android-widget-bootstrap-capture.controller';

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

const CORRUPT_BOOTSTRAP_ROUTE =
  '/projects?entry=twa&intent=open-workspace&widgetBootstrap=1'
  + '&widgetBootstrapReturnUri=https%3A%2F%2Fevil.invalid%2Fcallback'
  + '&widgetInstallationId=11111111-1111-4111-8111-111111111111';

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

function createController(
  overrides: Partial<WorkspaceShellAndroidWidgetBootstrapCaptureControllerOptions> = {},
) {
  let pendingBootstrap: AndroidWidgetBootstrapRequest | null = null;
  let deferredStartupEntryIntent: StartupEntryIntent | null = null;
  const setPendingBootstrap = vi.fn((request: AndroidWidgetBootstrapRequest | null) => {
    pendingBootstrap = request;
  });
  const setDeferredStartupEntryIntent = vi.fn((intent: StartupEntryIntent | null) => {
    deferredStartupEntryIntent = intent;
  });
  const consumeStartupEntryIntent = vi.fn();
  const persistDeferredStartupEntryIntent = vi.fn();
  const persistPendingBootstrap = vi.fn();
  const warn = vi.fn();
  const controller = new WorkspaceShellAndroidWidgetBootstrapCaptureController({
    getPendingBootstrap: () => pendingBootstrap,
    setPendingBootstrap,
    setDeferredStartupEntryIntent,
    persistPendingBootstrap,
    persistDeferredStartupEntryIntent,
    consumeStartupEntryIntent,
    readRuntimePlatform: () => ({ isAndroid: true, isTwa: false }),
    warn,
    ...overrides,
  });

  return {
    consumeStartupEntryIntent,
    controller,
    deferredStartupEntryIntent: () => deferredStartupEntryIntent,
    pendingBootstrap: () => pendingBootstrap,
    persistDeferredStartupEntryIntent,
    persistPendingBootstrap,
    setDeferredStartupEntryIntent,
    setPendingBootstrap,
    warn,
  };
}

describe('WorkspaceShellAndroidWidgetBootstrapCaptureController', () => {
  it('captures trusted routes and defers the startup query until persistence is confirmed', () => {
    const {
      consumeStartupEntryIntent,
      controller,
      deferredStartupEntryIntent,
      pendingBootstrap,
      persistDeferredStartupEntryIntent,
      persistPendingBootstrap,
    } = createController();

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);

    expect(pendingBootstrap()).toEqual(VALID_BOOTSTRAP_REQUEST);
    expect(deferredStartupEntryIntent()).toEqual(STARTUP_ENTRY_INTENT);
    expect(persistPendingBootstrap).toHaveBeenCalledWith(VALID_BOOTSTRAP_REQUEST);
    expect(persistDeferredStartupEntryIntent).toHaveBeenCalledWith(STARTUP_ENTRY_INTENT);
    expect(consumeStartupEntryIntent).not.toHaveBeenCalled();

    controller.consumeCapturedStartupEntryIntent();
    controller.consumeCapturedStartupEntryIntent();
    expect(consumeStartupEntryIntent).toHaveBeenCalledTimes(1);
  });

  it('lets a reload before owner-bound persistence capture the same route again', () => {
    const first = createController();
    expect(first.controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    expect(first.consumeStartupEntryIntent).not.toHaveBeenCalled();

    const second = createController();
    expect(second.controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    expect(second.pendingBootstrap()).toEqual(VALID_BOOTSTRAP_REQUEST);
    expect(second.consumeStartupEntryIntent).not.toHaveBeenCalled();
  });

  it('reports a capture as stale once the live route changes', () => {
    const { controller } = createController();

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    expect(controller.isCapturedRouteCurrent(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    expect(controller.isCapturedRouteCurrent('/projects/other')).toBe(false);
  });

  it('consumes exactly once while the live route still matches the capture', () => {
    const { consumeStartupEntryIntent, controller } = createController();

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    controller.consumeCapturedStartupEntryIntent(VALID_BOOTSTRAP_ROUTE);
    controller.consumeCapturedStartupEntryIntent(VALID_BOOTSTRAP_ROUTE);

    expect(consumeStartupEntryIntent).toHaveBeenCalledTimes(1);
  });

  it('drops a stale consume without navigating and releases the capture key', () => {
    const { consumeStartupEntryIntent, controller } = createController();

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    controller.consumeCapturedStartupEntryIntent('/projects/other');

    expect(consumeStartupEntryIntent).not.toHaveBeenCalled();
    expect(controller.isCapturedRouteCurrent(VALID_BOOTSTRAP_ROUTE)).toBe(false);
  });

  it('retains the startup query when pending bootstrap persistence fails', () => {
    const persistError = new Error('storage unavailable');
    const persistPendingBootstrap = vi.fn(() => {
      throw persistError;
    });
    const {
      consumeStartupEntryIntent,
      controller,
      deferredStartupEntryIntent,
      pendingBootstrap,
      persistDeferredStartupEntryIntent,
      warn,
    } = createController({ persistPendingBootstrap });

    expect(() => controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).not.toThrow();

    expect(pendingBootstrap()).toEqual(VALID_BOOTSTRAP_REQUEST);
    expect(deferredStartupEntryIntent()).toEqual(STARTUP_ENTRY_INTENT);
    expect(persistPendingBootstrap).toHaveBeenCalledWith(VALID_BOOTSTRAP_REQUEST);
    expect(persistDeferredStartupEntryIntent).toHaveBeenCalledWith(STARTUP_ENTRY_INTENT);
    expect(consumeStartupEntryIntent).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Android widget bootstrap pending state persistence failed', {
      errorType: 'Error',
      hostInstanceId: '42',
    });
  });

  it('retains the startup query when deferred startup intent persistence fails', () => {
    const persistError = new Error('startup intent storage unavailable');
    const persistDeferredStartupEntryIntent = vi.fn(() => {
      throw persistError;
    });
    const {
      consumeStartupEntryIntent,
      controller,
      deferredStartupEntryIntent,
      pendingBootstrap,
      persistPendingBootstrap,
      warn,
    } = createController({ persistDeferredStartupEntryIntent });

    expect(() => controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).not.toThrow();

    expect(pendingBootstrap()).toEqual(VALID_BOOTSTRAP_REQUEST);
    expect(deferredStartupEntryIntent()).toEqual(STARTUP_ENTRY_INTENT);
    expect(persistPendingBootstrap).toHaveBeenCalledWith(VALID_BOOTSTRAP_REQUEST);
    expect(persistDeferredStartupEntryIntent).toHaveBeenCalledWith(STARTUP_ENTRY_INTENT);
    expect(consumeStartupEntryIntent).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Android widget bootstrap startup intent persistence failed', {
      errorType: 'Error',
      startupEntryIntent: STARTUP_ENTRY_INTENT,
    });
  });

  it('releases the capture key for retry when query cleanup navigation fails', () => {
    const consumeStartupEntryIntent = vi.fn((onCleanupFailed?: () => void) => {
      onCleanupFailed?.();
    });
    const { controller, setPendingBootstrap } = createController({ consumeStartupEntryIntent });

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    expect(consumeStartupEntryIntent).not.toHaveBeenCalled();

    controller.consumeCapturedStartupEntryIntent();
    expect(consumeStartupEntryIntent).toHaveBeenCalledTimes(1);

    // The failed cleanup released the capture key, so the same route registers again.
    setPendingBootstrap.mockClear();
    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    expect(setPendingBootstrap).toHaveBeenCalledWith(VALID_BOOTSTRAP_REQUEST);

    controller.consumeCapturedStartupEntryIntent();
    expect(consumeStartupEntryIntent).toHaveBeenCalledTimes(2);
  });

  it('keeps an owner-stamped pending capture when the query is re-captured', () => {
    const consumeStartupEntryIntent = vi.fn((onCleanupFailed?: () => void) => {
      onCleanupFailed?.();
    });
    const { controller, pendingBootstrap, setPendingBootstrap } = createController({ consumeStartupEntryIntent });

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);
    const stamped = { ...VALID_BOOTSTRAP_REQUEST, originOwnerUserId: 'user-a' };
    setPendingBootstrap(stamped);
    setPendingBootstrap.mockClear();

    controller.consumeCapturedStartupEntryIntent();
    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);

    expect(setPendingBootstrap).not.toHaveBeenCalled();
    expect(pendingBootstrap()).toEqual(stamped);
  });
  it('contains startup query cleanup entry failures and keeps cleanup retryable', () => {
    const cleanupError = new Error('startup cleanup unavailable');
    const consumeStartupEntryIntent = vi.fn(() => {
      throw cleanupError;
    });
    const { controller, warn } = createController({ consumeStartupEntryIntent });

    expect(() => controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).not.toThrow();
    expect(() => controller.consumeCapturedStartupEntryIntent()).not.toThrow();

    // Cleanup failure released the capture key, so a reload-style re-capture retries cleanup.
    expect(() => controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).not.toThrow();
    expect(() => controller.consumeCapturedStartupEntryIntent()).not.toThrow();

    expect(consumeStartupEntryIntent).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      'Android widget bootstrap startup query cleanup failed',
      { errorType: 'Error' },
    );
  });

  it('rejects untrusted bootstrap routes while preserving the startup intent', () => {
    const {
      consumeStartupEntryIntent,
      controller,
      deferredStartupEntryIntent,
      persistDeferredStartupEntryIntent,
      persistPendingBootstrap,
      warn,
    } = createController({
      readRuntimePlatform: () => ({ isAndroid: false, isTwa: false }),
    });

    expect(controller.captureFromRoute(VALID_BOOTSTRAP_ROUTE)).toBe(true);

    expect(deferredStartupEntryIntent()).toEqual(STARTUP_ENTRY_INTENT);
    expect(persistPendingBootstrap).toHaveBeenCalledWith(null);
    expect(persistDeferredStartupEntryIntent).toHaveBeenCalledWith(STARTUP_ENTRY_INTENT);
    expect(warn).toHaveBeenCalledWith('忽略不可信环境中的 Android widget bootstrap 请求');
    expect(consumeStartupEntryIntent).toHaveBeenCalledTimes(1);
  });

  it('clears corrupt bootstrap payloads and consumes the sensitive startup query', () => {
    const {
      consumeStartupEntryIntent,
      controller,
      deferredStartupEntryIntent,
      persistDeferredStartupEntryIntent,
      persistPendingBootstrap,
      warn,
    } = createController();

    expect(controller.captureFromRoute(CORRUPT_BOOTSTRAP_ROUTE)).toBe(true);

    expect(deferredStartupEntryIntent()).toEqual(STARTUP_ENTRY_INTENT);
    expect(persistPendingBootstrap).toHaveBeenCalledWith(null);
    expect(persistDeferredStartupEntryIntent).toHaveBeenCalledWith(STARTUP_ENTRY_INTENT);
    expect(warn).toHaveBeenCalledWith('忽略损坏的 Android widget bootstrap 参数');
    expect(consumeStartupEntryIntent).toHaveBeenCalledTimes(1);
  });

  it('still consumes corrupt bootstrap startup query when warning fails', () => {
    const {
      consumeStartupEntryIntent,
      controller,
      deferredStartupEntryIntent,
      persistDeferredStartupEntryIntent,
      persistPendingBootstrap,
      warn,
    } = createController();
    warn.mockImplementationOnce(() => {
      throw new Error('warning sink failed');
    });

    expect(() => controller.captureFromRoute(CORRUPT_BOOTSTRAP_ROUTE)).not.toThrow();

    expect(deferredStartupEntryIntent()).toEqual(STARTUP_ENTRY_INTENT);
    expect(persistPendingBootstrap).toHaveBeenCalledWith(null);
    expect(persistDeferredStartupEntryIntent).toHaveBeenCalledWith(STARTUP_ENTRY_INTENT);
    expect(warn).toHaveBeenCalledWith('忽略损坏的 Android widget bootstrap 参数');
    expect(consumeStartupEntryIntent).toHaveBeenCalledTimes(1);
  });

  it('ignores routes without bootstrap payloads', () => {
    const { consumeStartupEntryIntent, controller, persistPendingBootstrap } = createController();

    expect(controller.captureFromRoute('/projects')).toBe(false);

    expect(consumeStartupEntryIntent).not.toHaveBeenCalled();
    expect(persistPendingBootstrap).not.toHaveBeenCalled();
  });

  it('clears persisted pending and deferred state after completion', () => {
    const {
      controller,
      persistDeferredStartupEntryIntent,
      persistPendingBootstrap,
      setDeferredStartupEntryIntent,
      setPendingBootstrap,
    } = createController();

    controller.clearCompletedBootstrapState();

    expect(setDeferredStartupEntryIntent).toHaveBeenCalledWith(null);
    expect(persistDeferredStartupEntryIntent).toHaveBeenCalledWith(null);
    expect(setPendingBootstrap).toHaveBeenCalledWith(null);
    expect(persistPendingBootstrap).toHaveBeenCalledWith(null);
  });

  it('contains pending clear persistence failures', () => {
    const persistError = new Error('storage clear unavailable');
    const persistPendingBootstrap = vi.fn((request: AndroidWidgetBootstrapRequest | null) => {
      if (request === null) {
        throw persistError;
      }
    });
    const {
      controller,
      setDeferredStartupEntryIntent,
      setPendingBootstrap,
      warn,
    } = createController({ persistPendingBootstrap });

    expect(() => controller.clearCompletedBootstrapState()).not.toThrow();

    expect(setDeferredStartupEntryIntent).toHaveBeenCalledWith(null);
    expect(setPendingBootstrap).toHaveBeenCalledWith(null);
    expect(persistPendingBootstrap).toHaveBeenCalledWith(null);
    expect(warn).toHaveBeenCalledWith('Android widget bootstrap pending state persistence failed', {
      errorType: 'Error',
      hostInstanceId: null,
    });
  });
});
