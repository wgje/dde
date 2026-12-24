import { describe, expect, it, vi } from 'vitest';
import type { AndroidWidgetBootstrapCallbackResult } from '../services/widget-binding.service';
import { LoggerService } from '../services/logger.service';
import { SupabaseClientService } from '../services/supabase-client.service';
import type { AndroidWidgetBootstrapRequest } from '../utils/startup-entry-intent';
import { WidgetBootstrapProtocolClient, type RegisterDeviceParams } from './widget-bootstrap-protocol.client';
import { createWidgetBootstrapRuntime } from './widget-bootstrap-runtime';

const OWNER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INSTALLATION_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const NONCE = '44444444-4444-4444-8444-444444444444';
const TICKET_ID = '55555555-5555-4555-8555-555555555555';
const TOKEN_SENTINEL = 'SYNTHETIC_ACCESS_TOKEN_SENTINEL';
const DEVICE_SECRET_SENTINEL = 'SYNTHETIC_DEVICE_SECRET_SENTINEL';
const TICKET_SENTINEL = 'SYNTHETIC_TICKET_SENTINEL_1234567890';
const ERROR_SENTINEL = `token=${TOKEN_SENTINEL} ticket=${TICKET_SENTINEL} secret=${DEVICE_SECRET_SENTINEL}`;
const TICKET = `v1.${'A'.repeat(16)}.${TICKET_SENTINEL}${'B'.repeat(24)}`;
const SAFE_REGISTER_FAILURE = 'Android 小组件绑定暂不可用，请稍后重试。';
const SAFE_BOOTSTRAP_FAILURE = 'Android 小组件初始化暂不可用，请稍后重试。';

const legacyOwnerContextRequest: AndroidWidgetBootstrapRequest = {
  callbackUri: 'nanoflow-widget://bootstrap',
  installationId: INSTALLATION_ID,
  deviceId: DEVICE_ID,
  deviceSecret: DEVICE_SECRET_SENTINEL,
  clientVersion: 'test/1',
  instanceId: INSTANCE_ID,
  hostInstanceId: '342',
  sizeBucket: '2x2',
  bootstrapNonce: NONCE,
  pendingPushToken: null,
  bootstrapPhase: 'owner-context',
};

const ticketOwnerContextRequest: AndroidWidgetBootstrapRequest = {
  callbackUri: 'nanoflow-widget://bootstrap',
  installationId: INSTALLATION_ID,
  deviceId: DEVICE_ID,
  deviceSecret: null,
  clientVersion: 'test/1',
  instanceId: INSTANCE_ID,
  hostInstanceId: '342',
  sizeBucket: '2x2',
  bootstrapNonce: NONCE,
  pendingPushToken: null,
  originOwnerUserId: OWNER_ID,
  bootstrapPhase: 'owner-context',
  bootstrapTicket: TICKET,
  bootstrapTicketId: TICKET_ID,
};

const registerParams: RegisterDeviceParams = {
  deviceId: DEVICE_ID,
  installationId: INSTALLATION_ID,
  deviceSecret: DEVICE_SECRET_SENTINEL,
  platform: 'android-widget',
};

function createClient(errorMode: 'return' | 'throw') {
  return {
    auth: {
      getSession: vi.fn(async () => ({
        data: {
          session: {
            user: { id: OWNER_ID },
            access_token: TOKEN_SENTINEL,
          },
        },
        error: null,
      })),
      onAuthStateChange: vi.fn(() => ({
        data: { subscription: { unsubscribe: vi.fn() } },
      })),
    },
    functions: {
      invoke: vi.fn(async (): Promise<{ data: unknown; error: { message: string } | null }> => {
        if (errorMode === 'throw') throw new Error(ERROR_SENTINEL);
        return { data: null, error: { message: ERROR_SENTINEL } };
      }),
    },
  };
}

function createCaptureLogger() {
  const entries: Array<{ message: string; context: unknown }> = [];
  return {
    entries,
    logger: {
      warn(message: string, context?: unknown) {
        entries.push({ message, context });
      },
    },
  };
}

function createProtocol(
  client: ReturnType<typeof createClient>,
  captured: ReturnType<typeof createCaptureLogger>,
  safeDiagnostics = true,
  loginRevisionReader?: () => number,
) {
  return new WidgetBootstrapProtocolClient({
    supabase: {
      isConfigured: true,
      clientAsync: vi.fn(async () => client),
    } as unknown as SupabaseClientService,
    logger: captured.logger,
    ownerReader: () => OWNER_ID,
    loginRevisionReader,
    safeDiagnostics,
  });
}

it.each([false, true])('requires the initiating login throughout ticket redemption (login changed: %s)', async loginChanged => {
  const client = createClient('return');
  const capture = createCaptureLogger();
  let revision = 1;
  const protocol = createProtocol(client, capture, true, () => revision);
  client.functions.invoke.mockImplementationOnce(async () => {
    client.auth.getSession.mockResolvedValue({
      data: { session: { user: { id: OWNER_ID }, access_token: 'refreshed-token' } },
      error: null,
    });
    if (loginChanged) revision += 1;
    return {
      error: null,
      data: {
        ok: true, protocolVersion: 3, phase: 'owner-context', ticketId: TICKET_ID,
        ownerUserId: OWNER_ID, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
        hostInstanceId: '342', bootstrapNonce: NONCE, instanceId: null,
      },
    };
  });
  const result = await protocol.completeAndroidBootstrap(ticketOwnerContextRequest);
  if (loginChanged) {
    expect(result).toMatchObject({ ok: false, error: { code: 'SYNC_AUTH_EXPIRED' } });
  } else {
    expect(result).toMatchObject({ ok: true, value: { bootstrapPhase: 'owner-context', ownerUserId: OWNER_ID } });
  }
});

function expectNoSentinels(value: unknown): void {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(TOKEN_SENTINEL);
  expect(serialized).not.toContain(DEVICE_SECRET_SENTINEL);
  expect(serialized).not.toContain(TICKET_SENTINEL);
  expect(serialized).not.toContain('SYNTHETIC_ACCESS_TOKEN');
}

type SafeCase = {
  name: string;
  errorMode: 'return' | 'throw';
  stage: string;
  category: 'transport-error' | 'exception';
  safeMessage: string;
  execute(protocol: WidgetBootstrapProtocolClient): Promise<unknown>;
};

const safeCases: SafeCase[] = [
  {
    name: 'register transport error',
    errorMode: 'return',
    stage: 'register-invoke-error',
    category: 'transport-error',
    safeMessage: SAFE_REGISTER_FAILURE,
    execute: protocol => protocol.registerDevice(registerParams),
  },
  {
    name: 'register exception',
    errorMode: 'throw',
    stage: 'register-exception',
    category: 'exception',
    safeMessage: SAFE_REGISTER_FAILURE,
    execute: protocol => protocol.registerDevice(registerParams),
  },
  {
    name: 'owner-context transport error',
    errorMode: 'return',
    stage: 'owner-context-invoke-error',
    category: 'transport-error',
    safeMessage: SAFE_BOOTSTRAP_FAILURE,
    execute: protocol => protocol.completeAndroidBootstrap(legacyOwnerContextRequest),
  },
  {
    name: 'owner-context exception',
    errorMode: 'throw',
    stage: 'owner-context-exception',
    category: 'exception',
    safeMessage: SAFE_BOOTSTRAP_FAILURE,
    execute: protocol => protocol.completeAndroidBootstrap(legacyOwnerContextRequest),
  },
  {
    name: 'ticket transport error',
    errorMode: 'return',
    stage: 'ticket-invoke-error',
    category: 'transport-error',
    safeMessage: SAFE_BOOTSTRAP_FAILURE,
    execute: protocol => protocol.completeAndroidBootstrap(ticketOwnerContextRequest),
  },
  {
    name: 'ticket exception',
    errorMode: 'throw',
    stage: 'ticket-exception',
    category: 'exception',
    safeMessage: SAFE_BOOTSTRAP_FAILURE,
    execute: protocol => protocol.completeAndroidBootstrap(ticketOwnerContextRequest),
  },
];

describe('WidgetBootstrapProtocolClient safe diagnostics', () => {
  it.each(safeCases)('$name: fixed result and fixed diagnostics only', async testCase => {
    const captured = createCaptureLogger();
    const client = createClient(testCase.errorMode);
    const protocol = createProtocol(client, captured);

    const result = await testCase.execute(protocol);

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'OPERATION_FAILED',
        message: testCase.safeMessage,
      },
    });
    expect(captured.entries).toHaveLength(1);
    expect(captured.entries[0]).toEqual({
      message: 'Android widget bootstrap diagnostic',
      context: {
        stage: testCase.stage,
        category: testCase.category,
        errorType: testCase.errorMode === 'throw' ? 'Error' : 'object',
      },
    });
    expectNoSentinels({ result, logs: captured.entries });
  });

  it('keeps normal-service business error messages and legacy diagnostics unchanged', async () => {
    const legacyBusinessMessage = '设备密钥无效，请重新绑定小组件';
    const captured = createCaptureLogger();
    const client = {
      auth: {
        getSession: vi.fn(async () => ({
          data: { session: { user: { id: OWNER_ID }, access_token: TOKEN_SENTINEL } },
          error: null,
        })),
        onAuthStateChange: vi.fn(() => ({
          data: { subscription: { unsubscribe: vi.fn() } },
        })),
      },
      functions: {
        invoke: vi.fn(async () => ({
          data: null,
          error: { message: legacyBusinessMessage },
        })),
      },
    };
    const protocol = createProtocol(client, captured, false);

    const result = await protocol.registerDevice(registerParams);

    expect(result).toEqual({
      ok: false,
      error: {
        code: 'OPERATION_FAILED',
        message: legacyBusinessMessage,
      },
    });
    expect(captured.entries).toEqual([
      { message: 'Widget register 调用失败', context: { message: legacyBusinessMessage } },
    ]);
  });

  function createRuntimeHarness(options: {
    assign?: () => void;
    replace?: () => void;
  } = {}) {
    const storage = new Map<string, string>();
    const assign = vi.fn(options.assign ?? (() => undefined));
    const replace = vi.fn(options.replace ?? (() => undefined));
    const windowRef = {
      location: {
        href: 'https://nanoflow.test/#/widget-bootstrap',
        assign,
        replace,
      },
      history: { state: null, replaceState: vi.fn() },
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
      },
    } as unknown as Window;
    return { windowRef, storage, assign, replace };
  }

  function callbackResult(): AndroidWidgetBootstrapCallbackResult {
    return {
      protocolVersion: 3,
      ticketId: TICKET_ID,
      ownerUserId: OWNER_ID,
      deviceId: DEVICE_ID,
      installationId: INSTALLATION_ID,
      hostInstanceId: '342',
      instanceId: INSTANCE_ID,
      bootstrapPhase: 'owner-context',
      callbackUrl: 'nanoflow-widget://bootstrap?widgetToken=synthetic-widget-token',
      callbackIntentUrl: 'intent://bootstrap?widgetToken=synthetic-widget-token#Intent;scheme=nanoflow-widget;package=app.nanoflow.twa;end',
    };
  }

  it('sanitizes unexpected completion throws through the runtime controller logger', async () => {
    const captured = createCaptureLogger();
    const client = createClient('return');
    const harness = createRuntimeHarness();
    const runtime = await createWidgetBootstrapRuntime({
      windowRef: harness.windowRef,
      documentRef: document,
      providers: [
        {
          provide: SupabaseClientService,
          useValue: {
            isConfigured: true,
            clientAsync: vi.fn(async () => client),
          } as unknown as SupabaseClientService,
        },
        {
          provide: LoggerService,
          useValue: { category: () => captured.logger },
        },
      ],
      completeAndroidBootstrap: async () => {
        throw new Error(ERROR_SENTINEL);
      },
    });

    try {
      runtime.pendingBootstrap.set(ticketOwnerContextRequest);
      await runtime.startSession();
      await vi.waitFor(() => expect(captured.entries).toContainEqual({
        message: 'Android widget bootstrap controller diagnostic',
        context: {
          stage: 'controller-warning',
          category: 'controller',
          errorType: 'Error',
        },
      }));
      expectNoSentinels({
        logs: captured.entries,
        warning: runtime.warningMessage(),
        pendingCallback: runtime.pendingCallback(),
      });
    } finally {
      runtime.dispose();
    }
  });

  it('sanitizes manual assign and replace throws without exposing secret sentinels', async () => {
    const captured = createCaptureLogger();
    const client = createClient('return');
    const expectedCallback = callbackResult();
    const harness = createRuntimeHarness({
      assign: () => { throw new Error(ERROR_SENTINEL); },
      replace: () => { throw new Error(ERROR_SENTINEL); },
    });
    const runtime = await createWidgetBootstrapRuntime({
      windowRef: harness.windowRef,
      documentRef: document,
      providers: [
        {
          provide: SupabaseClientService,
          useValue: {
            isConfigured: true,
            clientAsync: vi.fn(async () => client),
          } as unknown as SupabaseClientService,
        },
        {
          provide: LoggerService,
          useValue: { category: () => captured.logger },
        },
      ],
      completeAndroidBootstrap: async () => ({
        ok: true as const,
        value: expectedCallback,
      }),
    });

    try {
      runtime.pendingBootstrap.set(ticketOwnerContextRequest);
      await runtime.startSession();
      await vi.waitFor(() => expect(runtime.pendingCallback()).toEqual(expectedCallback));
      captured.entries.length = 0;

      expect(() => runtime.controller.continueManualCallback()).not.toThrow();
      expect(harness.assign).toHaveBeenCalledOnce();
      expect(captured.entries.some(entry =>
        entry.message === 'Android widget bootstrap controller diagnostic'
        && (entry.context as { errorType?: string } | undefined)?.errorType === 'Error')).toBe(true);
      expect(captured.entries.every(entry =>
        entry.message === 'Android widget bootstrap controller diagnostic'
        && (entry.context as { stage?: string; category?: string } | undefined)?.stage === 'controller-warning'
        && (entry.context as { category?: string } | undefined)?.category === 'controller')).toBe(true);
      expect(runtime.pendingCallback()).toEqual(expectedCallback);
      expectNoSentinels({
        logs: captured.entries,
        warning: runtime.warningMessage(),
        pendingCallback: runtime.pendingCallback(),
      });

      captured.entries.length = 0;
      expect(() => runtime.controller.useIntentFallback()).not.toThrow();
      expect(harness.replace).toHaveBeenCalledOnce();
      expect(captured.entries.some(entry =>
        entry.message === 'Android widget bootstrap controller diagnostic'
        && (entry.context as { errorType?: string } | undefined)?.errorType === 'Error')).toBe(true);
      expect(runtime.pendingCallback()).toEqual(expectedCallback);
      expectNoSentinels({
        logs: captured.entries,
        warning: runtime.warningMessage(),
        pendingCallback: runtime.pendingCallback(),
      });
    } finally {
      runtime.dispose();
    }
  });

  it('minimal runtime exposes no sentinel in logs, callback state, or warning state', async () => {
    const captured = createCaptureLogger();
    const client = createClient('return');
    const storage = new Map<string, string>();
    const windowRef = {
      location: {
        href: 'https://nanoflow.test/#/widget-bootstrap',
        assign: vi.fn(),
        replace: vi.fn(),
      },
      history: { state: null, replaceState: vi.fn() },
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
      },
    } as unknown as Window;

    const runtime = await createWidgetBootstrapRuntime({
      windowRef,
      documentRef: document,
      providers: [
        {
          provide: SupabaseClientService,
          useValue: {
            isConfigured: true,
            clientAsync: vi.fn(async () => client),
          } as unknown as SupabaseClientService,
        },
        {
          provide: LoggerService,
          useValue: { category: () => captured.logger },
        },
      ],
    });

    try {
      runtime.pendingBootstrap.set(ticketOwnerContextRequest);
      await runtime.startSession();
      await vi.waitFor(() => expect(runtime.warningMessage()).toContain('Android 小组件初始化失败'));

      const state = {
        warning: runtime.warningMessage(),
        pendingCallback: runtime.pendingCallback(),
        pendingBootstrap: runtime.pendingBootstrap(),
        deferredStartupEntryIntent: runtime.deferredStartupEntryIntent(),
        storage: Array.from(storage.entries()),
        logs: captured.entries,
      };
      expect(runtime.pendingCallback()).toBeNull();
      expect(runtime.pendingBootstrap()).toBeNull();
      expect(storage.size).toBe(0);
      expect(runtime.warningMessage()).toBe('Android 小组件初始化失败：绑定未完成，请重新打开 NanoFlow 小组件');
      expect(captured.entries.some(entry =>
        entry.message === 'Android widget bootstrap diagnostic'
        && (entry.context as { stage?: string } | undefined)?.stage === 'ticket-invoke-error')).toBe(true);
      expectNoSentinels(state);
    } finally {
      runtime.dispose();
    }
  });
});
