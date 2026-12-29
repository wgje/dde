import { describe, expect, it, vi } from 'vitest';
import { TIMEOUT_CONFIG } from '../config/timeout.config';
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

it('carries a versioned activation through the direct register fallback', async () => {
  const client = createClient('return');
  const protocol = createProtocol(client, createCaptureLogger(), true, () => 1);
  client.functions.invoke.mockResolvedValueOnce({
    error: null,
    data: {
      deviceId: DEVICE_ID, instance: { id: INSTANCE_ID }, bindingGeneration: 1,
      expiresAt: '2099-01-01T00:00:00Z', widgetToken: TOKEN_SENTINEL, activationId: NONCE,
    },
  });
  const result = await protocol.completeAndroidBootstrap({
    ...legacyOwnerContextRequest, originOwnerUserId: OWNER_ID,
    bootstrapPhase: 'register', uninstallFence: true,
  });
  expect(client.functions.invoke).toHaveBeenCalledWith('widget-register',
    expect.objectContaining({ body: expect.objectContaining({ activationId: NONCE }) }));
  expect(result.ok).toBe(true);
  if (result.ok) expect(new URL(result.value.callbackUrl).searchParams.get('widgetActivationId')).toBe(NONCE);
});

it.each([NONCE, undefined, TICKET_ID])('requires the activation echo before native callback (%s)', async activationId => {
  const client = createClient('return');
  const capture = createCaptureLogger();
  const protocol = createProtocol(client, capture, true, () => 1);
  client.functions.invoke.mockResolvedValueOnce({
    error: null,
    data: {
      ok: true, protocolVersion: 3, phase: 'register', ticketId: TICKET_ID,
      ownerUserId: OWNER_ID, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
      hostInstanceId: '342', bootstrapNonce: NONCE, instance: { id: INSTANCE_ID },
      bindingGeneration: 1, expiresAt: '2099-01-01T00:00:00Z',
      widgetToken: TOKEN_SENTINEL, activationId,
    },
  });
  const result = await protocol.completeAndroidBootstrap({
    ...ticketOwnerContextRequest, bootstrapPhase: 'register', uninstallFence: true,
  });
  expect(client.functions.invoke).toHaveBeenCalledWith('widget-bootstrap-ticket',
    expect.objectContaining({ body: expect.objectContaining({ uninstallFence: true }) }));
  if (activationId === NONCE) {
    expect(result.ok).toBe(true);
    if (result.ok) expect(new URL(result.value.callbackUrl).searchParams.get('widgetActivationId')).toBe(NONCE);
  } else {
    expect(result.ok).toBe(false);
  }
});

it.each(['session-unavailable', 'different-owner', 'session-timeout'] as const)(
  'does not publish a successful receipt during %s', async scenario => {
    vi.useFakeTimers();
    try {
      const client = createClient('return');
      const captured = createCaptureLogger();
      const protocol = createProtocol(client, captured, true, () => 1);
      const data = {
        ok: true, protocolVersion: 3, phase: 'owner-context', ticketId: TICKET_ID,
        ownerUserId: OWNER_ID, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
        hostInstanceId: '342', bootstrapNonce: NONCE, instanceId: null,
      };
      let markConfirmationStarted!: () => void;
      const confirmationStarted = new Promise<void>(resolve => { markConfirmationStarted = resolve; });
      client.functions.invoke.mockImplementationOnce(async () => {
        client.auth.getSession.mockImplementationOnce(async () => {
          markConfirmationStarted();
          if (scenario === 'session-timeout') return new Promise(() => {});
          if (scenario === 'session-unavailable') throw new Error(ERROR_SENTINEL);
          return {
            data: { session: { user: { id: DEVICE_ID }, access_token: TOKEN_SENTINEL } },
            error: null,
          };
        });
        return { data, error: null };
      });

      const completion = protocol.completeAndroidBootstrap(ticketOwnerContextRequest);
      if (scenario === 'session-timeout') {
        await confirmationStarted;
        await vi.advanceTimersByTimeAsync(TIMEOUT_CONFIG.HEAVY);
      }
      const result = await completion;
      const expected = scenario === 'different-owner' ? 'SYNC_AUTH_EXPIRED' : 'WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN';
      expect(result).toMatchObject({ ok: false, error: { code: expected } });
      expect(client.functions.invoke).toHaveBeenCalledTimes(1);
      expectNoSentinels({ result, logs: captured.entries });
      if (scenario !== 'different-owner') {
        client.functions.invoke.mockResolvedValueOnce({ data, error: null });
        expect(await protocol.completeAndroidBootstrap(ticketOwnerContextRequest))
          .toMatchObject({ ok: true, value: { bootstrapPhase: 'owner-context' } });
        const originalRequest = expect.objectContaining({ body: { action: 'redeem', ticketId: TICKET_ID, ticket: TICKET } });
        expect(client.functions.invoke).toHaveBeenNthCalledWith(1, 'widget-bootstrap-ticket', originalRequest);
        expect(client.functions.invoke).toHaveBeenNthCalledWith(2, 'widget-bootstrap-ticket', originalRequest);
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  [400, 'INVALID_TICKET', 'WIDGET_BOOTSTRAP_TICKET_INVALID'],
  [400, 'TICKET_ID_MISMATCH', 'WIDGET_BOOTSTRAP_TICKET_INVALID'],
  [400, 'UNRELATED_ERROR', 'OPERATION_FAILED'],
  [500, 'INVALID_TICKET', 'WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN'],
  [502, 'BAD_GATEWAY', 'WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN'],
  [504, 'GATEWAY_TIMEOUT', 'WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN'],
])('classifies ticket HTTP %s %s without exposing the response body', async (status, code, expected) => {
  const client = createClient('return');
  const captured = createCaptureLogger();
  const error = {
    name: 'FunctionsHttpError',
    message: ERROR_SENTINEL,
    context: new Response(JSON.stringify({ code, error: ERROR_SENTINEL }), { status }),
  };
  client.functions.invoke.mockResolvedValueOnce({ data: null, error });

  const result = await createProtocol(client, captured, true, () => 1).completeAndroidBootstrap(ticketOwnerContextRequest);

  expect(result).toMatchObject({ ok: false, error: { code: expected } });
  expectNoSentinels({ result, logs: captured.entries });
});

it('accepts a valid ticket response beyond the ordinary API deadline', async () => {
  vi.useFakeTimers();
  try {
    const client = createClient('return');
    const protocol = createProtocol(client, createCaptureLogger());
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    client.functions.invoke.mockImplementationOnce(async () => {
      markStarted();
      await new Promise(resolve => setTimeout(resolve, TIMEOUT_CONFIG.STANDARD + 2_000));
      return {
        error: null,
        data: {
          ok: true, protocolVersion: 3, phase: 'owner-context', ticketId: TICKET_ID,
          ownerUserId: OWNER_ID, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
          hostInstanceId: '342', bootstrapNonce: NONCE, instanceId: null,
        },
      };
    });

    const completion = protocol.completeAndroidBootstrap(ticketOwnerContextRequest);
    await started;
    await vi.advanceTimersByTimeAsync(TIMEOUT_CONFIG.STANDARD + 2_000);

    expect(await completion).toMatchObject({
      ok: true,
      value: { bootstrapPhase: 'owner-context', ownerUserId: OWNER_ID },
    });
    expect(client.functions.invoke).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});


it.each([false, true])('only replays a lost receipt in the initiating login (login changed: %s)', async loginChanged => {
  const client = createClient('return');
  let revision = 1;
  const protocol = createProtocol(client, createCaptureLogger(), true, () => revision);
  const outcome = {
    ok: true, protocolVersion: 3, phase: 'owner-context', ticketId: TICKET_ID,
    ownerUserId: OWNER_ID, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
    hostInstanceId: '342', bootstrapNonce: NONCE, instanceId: null,
  };
  client.functions.invoke.mockImplementationOnce(async () => {
    if (loginChanged) revision += 1;
    const error = Object.assign(new Error(ERROR_SENTINEL), { name: 'FunctionsFetchError' });
    return { data: null, error };
  });
  client.functions.invoke.mockResolvedValueOnce({ data: outcome, error: null });

  const result = await protocol.completeAndroidBootstrap(ticketOwnerContextRequest);

  if (loginChanged) {
    expect(result.ok).toBe(false);
    expect(client.functions.invoke).toHaveBeenCalledOnce();
  } else {
    expect(result).toMatchObject({ ok: true, value: { bootstrapPhase: 'owner-context' } });
    expect(client.functions.invoke).toHaveBeenCalledTimes(2);
    const sameTicket = expect.objectContaining({
      body: { action: 'redeem', ticketId: TICKET_ID, ticket: TICKET },
      headers: { Authorization: `Bearer ${TOKEN_SENTINEL}` },
    });
    expect(client.functions.invoke).toHaveBeenNthCalledWith(1, 'widget-bootstrap-ticket', sameTicket);
    expect(client.functions.invoke).toHaveBeenNthCalledWith(2, 'widget-bootstrap-ticket', sameTicket);
  }
});


it('uses the remaining time budget for a receipt replay', async () => {
  vi.useFakeTimers();
  try {
    const client = createClient('return');
    const protocol = createProtocol(client, createCaptureLogger(), true, () => 1);
    let firstStarted!: () => void;
    let replayStarted!: (signal: AbortSignal) => void;
    const first = new Promise<void>(resolve => { firstStarted = resolve; });
    const replay = new Promise<AbortSignal>(resolve => { replayStarted = resolve; });
    client.functions.invoke.mockImplementationOnce(async () => {
      firstStarted();
      await new Promise(resolve => setTimeout(resolve, TIMEOUT_CONFIG.HEAVY - TIMEOUT_CONFIG.QUICK));
      return {
        data: null,
        error: Object.assign(new Error(ERROR_SENTINEL), { name: 'FunctionsFetchError' }),
      };
    });
    client.functions.invoke.mockImplementationOnce(async (...args: unknown[]) => {
      const { signal } = args[1] as { signal: AbortSignal };
      replayStarted(signal);
      return new Promise(resolve => {
        signal.addEventListener('abort', () => resolve({ data: null, error: null }), { once: true });
      });
    });

    const completion = protocol.completeAndroidBootstrap(ticketOwnerContextRequest);
    await first;
    await vi.advanceTimersByTimeAsync(TIMEOUT_CONFIG.HEAVY - TIMEOUT_CONFIG.QUICK);
    const signal = await replay;
    await vi.advanceTimersByTimeAsync(TIMEOUT_CONFIG.QUICK);

    expect(await completion).toMatchObject({ ok: false, error: { code: 'WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN' } });
    expect(signal.aborted).toBe(true);
    expect(client.functions.invoke).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});


it('preserves an unknown result for invalid success payloads without opening a callback or logging response data', async () => {
  const client = createClient('return');
  const captured = createCaptureLogger();
  const protocol = createProtocol(client, captured);
  client.functions.invoke.mockResolvedValueOnce({
    error: null,
    data: {
      ok: true, protocolVersion: 3, phase: 'owner-context', ticketId: TICKET_ID,
      ownerUserId: OWNER_ID, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
      hostInstanceId: '342', bootstrapNonce: NONCE, instanceId: null,
      widgetToken: TOKEN_SENTINEL,
    },
  });

  const result = await protocol.completeAndroidBootstrap(ticketOwnerContextRequest);

  expect(result).toMatchObject({ ok: false, error: { code: 'WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN' } });
  expect(client.functions.invoke).toHaveBeenCalledOnce();
  expect(captured.entries).toEqual([{
    message: 'Android widget bootstrap diagnostic',
    context: { stage: 'ticket-response-invalid', category: 'validation', errorType: 'none' },
  }]);
  expectNoSentinels(captured.entries);
});


it('aborts a stalled redemption and does not submit another ticket', async () => {
  vi.useFakeTimers();
  try {
    const client = createClient('return');
    const protocol = createProtocol(client, createCaptureLogger());
    let markStarted!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>(resolve => { markStarted = resolve; });
    client.functions.invoke.mockImplementationOnce(async (...args: unknown[]) => {
      const { signal } = args[1] as { signal: AbortSignal };
      markStarted(signal);
      return new Promise(resolve => {
        signal.addEventListener('abort', () => resolve({ data: null, error: null }), { once: true });
      });
    });

    const completion = protocol.completeAndroidBootstrap(ticketOwnerContextRequest);
    const signal = await started;
    await vi.advanceTimersByTimeAsync(TIMEOUT_CONFIG.HEAVY);

    expect(await completion).toMatchObject({ ok: false, error: { code: 'OPERATION_FAILED' } });
    expect(signal.aborted).toBe(true);
    expect(client.functions.invoke).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});


it.each([
  [true, 'http://localhost:4200', 'app.nanoflow.widgetbindlab'],
  [false, 'http://localhost:4200', 'app.nanoflow.twa'],
  [true, 'https://nanoflow.pages.dev', 'app.nanoflow.twa'],
  [true, 'http://127.0.0.1:4200', 'app.nanoflow.twa'],
] as const)('pins callback package by build and origin (%s, %s)', async (lab, origin, expectedPackage) => {
  vi.stubGlobal('NANOFLOW_LOCAL_WIDGET_LAB', lab);
  vi.stubGlobal('location', { origin });
  try {
    const client = createClient('return');
    const protocol = createProtocol(client, createCaptureLogger());
    client.functions.invoke.mockResolvedValueOnce({
      error: null,
      data: {
        ok: true, protocolVersion: 3, phase: 'owner-context', ticketId: TICKET_ID,
        ownerUserId: OWNER_ID, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
        hostInstanceId: '342', bootstrapNonce: NONCE, instanceId: null,
      },
    });

    const result = await protocol.completeAndroidBootstrap(ticketOwnerContextRequest);

    expect(result).toMatchObject({
      ok: true,
      value: { callbackIntentUrl: expect.stringContaining(`;package=${expectedPackage};end`) },
    });
  } finally {
    vi.unstubAllGlobals();
  }
});


it('aborts redemption while the real SDK is waiting for its access token', async () => {
  const { createClient: createSupabaseClient } = await vi.importActual<typeof import('@supabase/supabase-js')>(
    '@supabase/supabase-js',
  );
  vi.useFakeTimers();
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return Response.json({});
  });
  let releaseAccessToken!: (token: string) => void;
  const pendingAccessToken = new Promise<string>(resolve => { releaseAccessToken = resolve; });
  let markWaiting!: () => void;
  const waiting = new Promise<void>(resolve => { markWaiting = resolve; });
  const accessToken = vi.fn<() => Promise<string>>()
    .mockResolvedValueOnce(TOKEN_SENTINEL)
    .mockImplementation(() => {
      markWaiting();
      return pendingAccessToken;
    });
  const sdk = createSupabaseClient('https://widget-test.invalid', 'synthetic-anon-key', {
    accessToken,
    global: { fetch },
  });
  const client = { auth: createClient('return').auth, functions: sdk.functions };
  const protocol = new WidgetBootstrapProtocolClient({
    supabase: { isConfigured: true, clientAsync: async () => client } as unknown as SupabaseClientService,
    logger: createCaptureLogger().logger,
    ownerReader: () => OWNER_ID,
    loginRevisionReader: () => 1,
    safeDiagnostics: true,
  });

  try {
    const completion = protocol.completeAndroidBootstrap(ticketOwnerContextRequest);
    await Promise.race([
      waiting,
      completion.then(() => { throw new Error('Redemption finished before the SDK requested the token'); }),
    ]);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(TIMEOUT_CONFIG.HEAVY);
    expect(await completion).toMatchObject({ ok: false, error: { code: 'WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN' } });

    releaseAccessToken(TOKEN_SENTINEL);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  } finally {
    releaseAccessToken(TOKEN_SENTINEL);
    vi.useRealTimers();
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
