import fs from 'node:fs';
import path from 'node:path';
import { createHash, webcrypto } from 'node:crypto';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const OWNER_A = '11111111-1111-4111-8111-111111111111';
const OWNER_B = '22222222-2222-4222-8222-222222222222';
const DEVICE_ID = '33333333-3333-4333-8333-333333333333';
const INSTALLATION_ID = '44444444-4444-4444-8444-444444444444';
const CONTEXT_TICKET_ID = '55555555-5555-4555-8555-555555555555';
const REGISTER_TICKET_ID = '66666666-6666-4666-8666-666666666666';
const NONCE_ID = '77777777-7777-4777-8777-777777777777';
const CONTEXT_INSTANCE_ID = '88888888-8888-4888-8888-888888888888';
const REGISTER_INSTANCE_ID = '99999999-9999-4999-8999-999999999999';
const SECRET = 'synthetic-widget-bootstrap-secret';
const SIGNING_KEY = 'a1'.repeat(32);
const OTHER_SIGNING_KEY = 'b2'.repeat(32);
const HANDLER_PATH = 'supabase/functions/widget-bootstrap-ticket/index.ts';
const CODEC_PATH = 'supabase/functions/widget-bootstrap-ticket/bootstrap-ticket-codec.ts';
const COMMON_PATH = 'supabase/functions/_shared/widget-common.ts';
const OWNER_TOKEN_A = 'owner-a-token';
const OWNER_TOKEN_B = 'owner-b-token';
const DEVICE_TOKEN_HASH = 'c'.repeat(64);

type Handler = (request: Request) => Promise<Response>;
type Row = Record<string, unknown>;
type RpcCall = { name: string; args: Row | undefined };
type RpcResult = { data: unknown; error: { message: string } | null };
type FakeOptions = {
  devices?: Row[];
  inspect?: RpcResult;
  context?: RpcResult;
  apply?: RpcResult;
  pushAllowed?: boolean;
  rateLimit?: (scopeType: string, args: Row | undefined) => RpcResult | Promise<RpcResult>;
  onDeviceLookup?: () => void;
  deviceLookupGate?: Promise<void>;
  onAppConfigLookup?: () => void;
  appConfigLookupGate?: Promise<void>;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

function rateLimitResult(allowed: boolean, retryAfterSeconds = 0): RpcResult {
  return {
    data: { allowed, retry_after_seconds: retryAfterSeconds, remaining_calls: allowed ? 9 : 0 },
    error: null,
  };
}

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

function transpile(relativePath: string): string {
  return ts.transpileModule(readSource(relativePath), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function createFake(options: FakeOptions = {}) {
  const tables: Record<string, Row[]> = {
    app_config: [
      {
        key: 'widget_capabilities',
        value: {
          widgetEnabled: true,
          installAllowed: true,
          refreshAllowed: true,
          pushAllowed: options.pushAllowed === true,
          reason: null,
          rules: [],
        },
      },
      {
        key: 'widget_limits',
        value: {
          registerUserPerMinute: 10,
          registerIpPerMinute: 20,
          summaryDevicePerMinute: 30,
          summaryUserPerMinute: 60,
          summaryIpPerMinute: 120,
          notifyUserPerMinute: 20,
          notifyIpPerMinute: 40,
          blockSeconds: 60,
          tokenTtlDays: 30,
          freshThresholdMinutes: 15,
          agingThresholdMinutes: 60,
        },
      },
    ],
    widget_devices: structuredClone(options.devices ?? []),
  };
  const calls: RpcCall[] = [];
  const authGetUser = vi.fn(async (token: string) => {
    if (token === OWNER_TOKEN_A) return { data: { user: { id: OWNER_A } }, error: null };
    if (token === OWNER_TOKEN_B) return { data: { user: { id: OWNER_B } }, error: null };
    return { data: { user: null }, error: { message: 'invalid token' } };
  });

  const query = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    const api = {
      select: () => api,
      eq: (key: string, value: unknown) => {
        filters.push([key, value]);
        return api;
      },
      maybeSingle: async () => {
        if (table === 'app_config') {
          options.onAppConfigLookup?.();
          await options.appConfigLookupGate;
        }
        if (table === 'widget_devices') {
          options.onDeviceLookup?.();
          await options.deviceLookupGate;
        }
        const row = (tables[table] ?? []).find(candidate => (
          filters.every(([key, value]) => candidate[key] === value)
        ));
        return { data: row ? structuredClone(row) : null, error: null };
      },
      single: async () => {
        const row = (tables[table] ?? []).find(candidate => (
          filters.every(([key, value]) => candidate[key] === value)
        ));
        return { data: row ? structuredClone(row) : null, error: null };
      },
    };
    return api;
  };

  const rpc = vi.fn(async (name: string, args?: Row) => {
    calls.push({ name, args });
    if (name === 'consume_widget_rate_limit') {
      const scopeType = String(args?.['p_scope_type'] ?? '');
      return options.rateLimit?.(scopeType, args) ?? rateLimitResult(true);
    }
    if (name === 'inspect_widget_bootstrap_ticket') {
      return options.inspect ?? { data: { ok: true, consumed: false }, error: null };
    }
    if (name === 'redeem_widget_bootstrap_context') {
      return options.context ?? { data: null, error: { message: 'context not configured' } };
    }
    if (name === 'apply_widget_bootstrap_ticket_binding') {
      return options.apply ?? { data: null, error: { message: 'apply not configured' } };
    }
    return { data: null, error: { message: `unexpected rpc ${name}` } };
  });

  return {
    client: { auth: { getUser: authGetUser }, rpc, from: query },
    tables,
    calls,
    authGetUser,
    rpc,
  };
}

function loadCommon(fake: ReturnType<typeof createFake>, signingKey: string | null): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  const env: Record<string, string> = {
    SUPABASE_URL: 'https://synthetic.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-key',
    ALLOWED_ORIGINS: 'http://edge.test',
    ALLOW_PREVIEW_ORIGINS: 'false',
    ...(signingKey === null ? {} : { WIDGET_TOKEN_SIGNING_KEY: signingKey }),
  };
  const deno = { env: { get: (name: string) => env[name] } };
  const dependency = (specifier: string): unknown => {
    if (specifier.includes('supabase-js')) return { createClient: () => fake.client };
    if (specifier.includes('cors-headers.ts')) {
      return { buildSupabaseCorsAllowHeaders: () => 'authorization, x-client-info, apikey, content-type' };
    }
    if (specifier.includes('widget-normalization.ts')) {
      return {
        normalizeWidgetLimitNumber: (value: unknown, fallback: number, allowZero = false) => {
          const number = typeof value === 'number' ? value : Number(value);
          return Number.isFinite(number) && (allowZero ? number >= 0 : number > 0) ? number : fallback;
        },
      };
    }
    throw new Error(`fixture: unexpected widget-common dependency ${specifier}`);
  };
  new Function('Deno', 'require', 'exports', 'crypto', 'console', transpile(COMMON_PATH))(
    deno,
    dependency,
    module.exports,
    webcrypto,
    { log: () => undefined, warn: () => undefined, error: () => undefined },
  );
  return module.exports;
}

function loadCodec(): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  // The transpiled module uses CommonJS exports; evaluate it with a local require-free wrapper.
  const wrapper = new Function('crypto', 'exports', transpile(CODEC_PATH));
  wrapper(webcrypto, module.exports);
  return module.exports;
}

function loadHandler(
  fake: ReturnType<typeof createFake>,
  signingKey: string | null = SIGNING_KEY,
  logs?: string[],
): Handler {
  const common = loadCommon(fake, signingKey);
  const codec = loadCodec();
  let handler: Handler | undefined;
  const env: Record<string, string> = {
    SUPABASE_URL: 'https://synthetic.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-key',
    ALLOWED_ORIGINS: 'http://edge.test',
    ALLOW_PREVIEW_ORIGINS: 'false',
    ...(signingKey === null ? {} : { WIDGET_TOKEN_SIGNING_KEY: signingKey }),
  };
  const deno = {
    env: { get: (name: string) => env[name] },
    serve: (callback: Handler) => { handler = callback; },
  };
  const dependency = (specifier: string): unknown => {
    if (specifier.includes('edge-sentry.ts')) {
      return {
        serveWithSentry: (_name: string, callback: Handler) => deno.serve(callback),
        withSentryFailure: (response: Response) => response,
      };
    }
    if (specifier.includes('widget-common.ts')) return common;
    if (specifier.includes('bootstrap-ticket-codec.ts')) return codec;
    throw new Error(`fixture: unexpected widget-bootstrap-ticket dependency ${specifier}`);
  };
  new Function('Deno', 'require', 'exports', 'crypto', 'console', transpile(HANDLER_PATH))(
    deno,
    dependency,
    {},
    webcrypto,
    {
      log: (...parts: unknown[]) => logs?.push(parts.map(String).join(' ')),
      warn: (...parts: unknown[]) => logs?.push(parts.map(String).join(' ')),
      error: (...parts: unknown[]) => logs?.push(parts.map(String).join(' ')),
    },
  );
  if (!handler) throw new Error('fixture: handler was not registered');
  return handler;
}

function expectRedeemTiming(logs: string[], phase: string, stage: string, status: number): void {
  const prefix = '[WidgetTelemetry] widget_ticket_redeem_timing ';
  const entries = logs.filter(line => line.startsWith(prefix))
    .map(line => JSON.parse(line.slice(prefix.length)) as Row);
  expect(entries).toEqual([{ surface: 'edge', phase, stage, status, totalMs: expect.any(Number) }]);
  expect(entries[0]?.['totalMs']).toBeGreaterThanOrEqual(0);
  expect(entries[0]?.['totalMs']).toBeLessThanOrEqual(600_000);
}

function issueTimingEntries(logs: string[]): Row[] {
  const prefix = '[WidgetTelemetry] widget_ticket_issue_timing ';
  return logs
    .filter(line => line.startsWith(prefix))
    .map(line => JSON.parse(line.slice(prefix.length)) as Row);
}

function issueBody(overrides: Row = {}): Row {
  return {
    action: 'issue',
    ticketId: CONTEXT_TICKET_ID,
    deviceId: DEVICE_ID,
    installationId: INSTALLATION_ID,
    deviceSecret: SECRET,
    phase: 'owner-context',
    hostInstanceId: '42',
    bootstrapNonce: NONCE_ID,
    instanceId: CONTEXT_INSTANCE_ID,
    sizeBucket: 'small',
    clientVersion: '1.2.3',
    pendingPushToken: null,
    originOwnerUserId: null,
    ...overrides,
  };
}

function registerIssueBody(overrides: Row = {}): Row {
  return issueBody({
    ticketId: REGISTER_TICKET_ID,
    phase: 'register',
    instanceId: REGISTER_INSTANCE_ID,
    originOwnerUserId: OWNER_A,
    ...overrides,
  });
}

function request(body: unknown, ownerToken?: string): Request {
  return new Request('https://synthetic.invalid/functions/v1/widget-bootstrap-ticket', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(ownerToken ? { Authorization: `Bearer ${ownerToken}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function validContextResult(): Row {
  return {
    ok: true,
    protocolVersion: 3,
    phase: 'owner-context',
    ticketId: CONTEXT_TICKET_ID,
    ownerUserId: OWNER_A,
    deviceId: DEVICE_ID,
    installationId: INSTALLATION_ID,
    hostInstanceId: '42',
    bootstrapNonce: NONCE_ID,
    instanceId: null,
  };
}

async function expectedTokenHash(): Promise<string> {
  const fake = createFake();
  const common = loadCommon(fake, SIGNING_KEY) as {
    buildWidgetToken: (input: Row) => Promise<string>;
    sha256Hex: (value: string) => Promise<string>;
  };
  const token = await common.buildWidgetToken({
    userId: OWNER_A,
    installationId: INSTALLATION_ID,
    platform: 'android-widget',
    deviceId: DEVICE_ID,
    bindingGeneration: 1,
    deviceSecretHash: sha256(SECRET),
  });
  return common.sha256Hex(token);
}

function validRegisterResult(tokenHash: string): Row {
  return {
    ok: true,
    protocolVersion: 3,
    phase: 'register',
    ticketId: REGISTER_TICKET_ID,
    ownerUserId: OWNER_A,
    deviceId: DEVICE_ID,
    installationId: INSTALLATION_ID,
    hostInstanceId: '42',
    bootstrapNonce: NONCE_ID,
    instanceId: REGISTER_INSTANCE_ID,
    bindingGeneration: 1,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    tokenHash,
  };
}

function knownDevice(secret = SECRET): Row {
  return {
    id: DEVICE_ID,
    user_id: OWNER_A,
    platform: 'android-widget',
    installation_id: INSTALLATION_ID,
    secret_hash: sha256(secret),
    token_hash: null,
    push_token: null,
    push_token_updated_at: null,
    capabilities: {},
    binding_generation: 1,
    revoked_at: null,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    last_bound_user_hash: sha256(OWNER_A),
  };
}

describe('widget-bootstrap-ticket Edge contract', () => {
  it('encrypts and opens a ticket without exposing the device secret', async () => {
    const codec = loadCodec() as {
      sealBootstrapTicket: (payload: Row, key: string, nowMs: number) => Promise<string>;
      openBootstrapTicket: (ticket: string, key: string, nowMs: number) => Promise<Row>;
    };
    const now = 1_800_000_000_000;
    const payload = {
      v: 1,
      ticketId: CONTEXT_TICKET_ID,
      phase: 'owner-context',
      deviceId: DEVICE_ID,
      installationId: INSTALLATION_ID,
      hostInstanceId: '42',
      bootstrapNonce: NONCE_ID,
      instanceId: CONTEXT_INSTANCE_ID,
      sizeBucket: 'small',
      clientVersion: '1.2.3',
      pendingPushToken: null,
      originOwnerUserId: null,
      secretHash: sha256(SECRET),
      deviceOwnerUserId: null,
      deviceBindingGeneration: null,
      deviceTokenHash: null,
      issuedAtMs: now,
      expiresAtMs: now + 300_000,
    };
    const ticket = await codec.sealBootstrapTicket(payload, SIGNING_KEY, now);
    expect(ticket).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(ticket).not.toContain(SECRET);
    expect(await codec.openBootstrapTicket(ticket, SIGNING_KEY, now)).toMatchObject({
      ticketId: CONTEXT_TICKET_ID,
      deviceId: DEVICE_ID,
      secretHash: sha256(SECRET),
      deviceOwnerUserId: null,
      deviceBindingGeneration: null,
      deviceTokenHash: null,
    });
    await expect(codec.openBootstrapTicket(ticket, OTHER_SIGNING_KEY, now)).rejects.toThrow();
    await expect(codec.openBootstrapTicket(`${ticket}.extra`, SIGNING_KEY, now)).rejects.toThrow();
    await expect(codec.openBootstrapTicket(ticket.slice(0, -1) + (ticket.endsWith('a') ? 'b' : 'a'), SIGNING_KEY, now)).rejects.toThrow();
    await expect(codec.openBootstrapTicket(ticket, SIGNING_KEY, now + 300_001)).rejects.toThrow();
  });

  it('pins issuance to the exact existing device owner generation and token snapshot', async () => {
    const device = knownDevice();
    device.token_hash = DEVICE_TOKEN_HASH;
    const fake = createFake({ devices: [device] });
    const handler = loadHandler(fake);
    const issued = await handler(request(registerIssueBody()));
    expect(issued.status).toBe(200);
    const issuedBody = await issued.json() as Row;
    const codec = loadCodec() as {
      openBootstrapTicket: (ticket: string, key: string) => Promise<Row>;
    };
    const payload = await codec.openBootstrapTicket(issuedBody['ticket'] as string, SIGNING_KEY);
    expect(payload).toMatchObject({
      deviceOwnerUserId: OWNER_A,
      deviceBindingGeneration: 1,
      deviceTokenHash: DEVICE_TOKEN_HASH,
    });
  });

  it('returns a device-changed conflict without applying when the namespace moved after issue', async () => {
    const fake = createFake({
      devices: [knownDevice()],
      inspect: {
        data: {
          ok: false,
          status: 409,
          code: 'WIDGET_BOOTSTRAP_DEVICE_CHANGED',
          error: 'Widget device namespace changed; start a fresh bootstrap attempt',
        },
        error: null,
      },
    });
    const handler = loadHandler(fake);
    const issued = await handler(request(registerIssueBody()));
    const issuedBody = await issued.json() as Row;
    const response = await handler(request({
      action: 'redeem',
      ticketId: REGISTER_TICKET_ID,
      ticket: issuedBody['ticket'],
    }, OWNER_TOKEN_A));
    expect(response.status).toBe(409);
    expect((await response.json() as Row)['code']).toBe('WIDGET_BOOTSTRAP_DEVICE_CHANGED');
    expect(fake.calls.filter(call => call.name === 'apply_widget_bootstrap_ticket_binding')).toHaveLength(0);
  });

  it('requires an exact 300000ms bootstrap ticket TTL', async () => {
    const codec = loadCodec() as {
      sealBootstrapTicket: (payload: Row, key: string, nowMs: number) => Promise<string>;
      openBootstrapTicket: (ticket: string, key: string, nowMs: number) => Promise<Row>;
    };
    const now = 1_800_000_000_000;
    const base = {
      v: 1,
      ticketId: CONTEXT_TICKET_ID,
      phase: 'owner-context',
      deviceId: DEVICE_ID,
      installationId: INSTALLATION_ID,
      hostInstanceId: '42',
      bootstrapNonce: NONCE_ID,
      instanceId: CONTEXT_INSTANCE_ID,
      sizeBucket: 'small',
      clientVersion: '1.2.3',
      pendingPushToken: null,
      originOwnerUserId: null,
      secretHash: sha256(SECRET),
      deviceOwnerUserId: null,
      deviceBindingGeneration: null,
      deviceTokenHash: null,
    };
    const exact = await codec.sealBootstrapTicket({
      ...base, issuedAtMs: now, expiresAtMs: now + 300_000,
    }, SIGNING_KEY, now);
    expect(await codec.openBootstrapTicket(exact, SIGNING_KEY, now)).toMatchObject({
      issuedAtMs: now,
      expiresAtMs: now + 300_000,
    });
    await expect(codec.sealBootstrapTicket({
      ...base, issuedAtMs: now, expiresAtMs: now + 299_999,
    }, SIGNING_KEY, now)).rejects.toThrow();
    await expect(codec.sealBootstrapTicket({
      ...base, issuedAtMs: now, expiresAtMs: now + 300_001,
    }, SIGNING_KEY, now)).rejects.toThrow();
  });

  it('issues a context ticket for a new device without binding or receipt writes', async () => {
    const fake = createFake();
    const handler = loadHandler(fake);
    const response = await handler(request(issueBody()));
    expect(response.status).toBe(200);
    const body = await response.json() as Row;
    expect(body['ok']).toBe(true);
    expect(body['protocolVersion']).toBe(3);
    expect(body['ticketId']).toBe(CONTEXT_TICKET_ID);
    expect(typeof body['ticket']).toBe('string');
    expect(body['originOwnerUserId']).toBeNull();
    expect(fake.calls.filter(call => call.name === 'apply_widget_bootstrap_ticket_binding')).toHaveLength(0);
    expect(fake.calls.filter(call => call.name === 'inspect_widget_bootstrap_ticket')).toHaveLength(0);
    expect(fake.tables.widget_devices).toHaveLength(0);
  });

  it('records bounded phase-only issue timing without identifiers or ticket material', async () => {
    const logs: string[] = [];
    const fake = createFake({
      rateLimit: async scopeType => {
        if (scopeType === 'ip') await new Promise(resolve => setTimeout(resolve, 25));
        return rateLimitResult(true);
      },
    });
    const response = await loadHandler(fake, SIGNING_KEY, logs)(request(issueBody()));
    expect(response.status).toBe(200);

    const entries = issueTimingEntries(logs);
    expect(entries).toHaveLength(1);
    const entry = entries[0] ?? {};
    expect(entry).toMatchObject({ surface: 'edge', phase: 'owner-context', outcome: 'issued' });
    expect(Object.keys(entry).sort()).toEqual(['outcome', 'phase', 'stages', 'surface', 'totalMs']);
    const stages = entry['stages'] as Row;
    expect(Object.keys(stages).sort()).toEqual([
      'deviceLookupMs', 'deviceRateLimitMs', 'ipRateLimitMs', 'limitsMs', 'sealMs',
    ]);
    for (const value of Object.values(stages)) {
      expect(typeof value).toBe('number');
      expect(value as number).toBeGreaterThanOrEqual(0);
      expect(value as number).toBeLessThanOrEqual(600_000);
    }
    expect(stages['ipRateLimitMs'] as number).toBeGreaterThanOrEqual(15);
    expect(entry['totalMs'] as number).toBeGreaterThanOrEqual(stages['ipRateLimitMs'] as number);

    const serialized = JSON.stringify(entry);
    for (const forbidden of [DEVICE_ID, INSTALLATION_ID, CONTEXT_TICKET_ID, NONCE_ID, OWNER_A, SECRET, 'v1.']) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).not.toContain('ticketId');
    expect(serialized).not.toContain('deviceSecret');
  });

  it('records rate-limited issue timing without measuring skipped downstream stages', async () => {
    const logs: string[] = [];
    const fake = createFake({
      rateLimit: scopeType => rateLimitResult(scopeType !== 'ip', 17),
    });
    const response = await loadHandler(fake, SIGNING_KEY, logs)(request(issueBody()));
    expect(response.status).toBe(429);

    const entries = issueTimingEntries(logs);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ phase: 'owner-context', outcome: 'rate-limited' });
    const stages = entries[0]?.['stages'] as Row;
    expect(typeof stages['limitsMs']).toBe('number');
    expect(typeof stages['ipRateLimitMs']).toBe('number');
    expect(stages['deviceRateLimitMs']).toBeNull();
    expect(stages['deviceLookupMs']).toBeNull();
    expect(stages['sealMs']).toBeNull();
  });

  it('coalesces only concurrent limits reads and never reuses a completed snapshot', async () => {
    const gate = deferred<void>();
    let appConfigLookups = 0;
    const ipLimits: number[] = [];
    const fake = createFake({
      onAppConfigLookup: () => { appConfigLookups += 1; },
      appConfigLookupGate: gate.promise,
      rateLimit: (scopeType, args) => {
        if (scopeType === 'ip') ipLimits.push(Number(args?.['p_max_calls']));
        return rateLimitResult(true);
      },
    });
    const handler = loadHandler(fake);
    const first = handler(request(issueBody()));
    await vi.waitFor(() => expect(appConfigLookups).toBe(1));
    const second = handler(request(issueBody({
      ticketId: '56565656-5656-4656-8656-565656565656',
    })));
    await new Promise(resolve => setTimeout(resolve, 0));
    gate.resolve();
    const responses = await Promise.all([first, second]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(appConfigLookups).toBe(1);

    const limitsRow = fake.tables.app_config.find(row => row['key'] === 'widget_limits');
    const limitsValue = limitsRow?.['value'] as Row;
    limitsValue['registerIpPerMinute'] = 3;
    const refreshed = await handler(request(issueBody({
      ticketId: '57575757-5757-4757-8757-575757575757',
    })));
    expect(refreshed.status).toBe(200);
    expect(appConfigLookups).toBe(2);
    expect(ipLimits).toEqual([20, 20, 3]);
  });

  it('issues a ticket for a known matching device and rejects a secret mismatch', async () => {
    const fake = createFake({ devices: [knownDevice()] });
    const handler = loadHandler(fake);
    const ok = await handler(request(issueBody()));
    expect(ok.status).toBe(200);
    const bad = await handler(request(issueBody({ deviceSecret: 'wrong-widget-secret-value' })));
    expect(bad.status).toBe(409);
    expect((await bad.json() as Row)['code']).toBe('WIDGET_DEVICE_IDENTITY_CONFLICT');
  });

  it('rejects an IP rate limit before touching device quota or lookup', async () => {
    let lookupCalls = 0;
    const fake = createFake({
      rateLimit: scopeType => rateLimitResult(scopeType !== 'ip', scopeType === 'ip' ? 17 : 0),
      onDeviceLookup: () => { lookupCalls += 1; },
    });
    const response = await loadHandler(fake)(request(issueBody()));
    expect(response.status).toBe(429);
    expect((await response.json() as Row)['code']).toBe('RATE_LIMITED');
    const scopes = fake.calls
      .filter(call => call.name === 'consume_widget_rate_limit')
      .map(call => call.args?.['p_scope_type']);
    expect(scopes).toEqual(['ip']);
    expect(lookupCalls).toBe(0);
  });

  it('starts device lookup while the device rate limiter is still pending', async () => {
    const deviceRate = deferred<RpcResult>();
    let lookupStarted = false;
    const fake = createFake({
      rateLimit: scopeType => scopeType === 'device'
        ? deviceRate.promise
        : rateLimitResult(true),
      onDeviceLookup: () => { lookupStarted = true; },
    });
    const responsePromise = loadHandler(fake)(request(issueBody()));
    await vi.waitFor(() => expect(lookupStarted).toBe(true));
    deviceRate.resolve(rateLimitResult(true));
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect((await response.json() as Row)['ok']).toBe(true);
  });

  it('prioritizes device rate rejection over a concurrent lookup conflict', async () => {
    let lookupCalls = 0;
    const fake = createFake({
      devices: [
        { ...knownDevice(), installation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
        { ...knownDevice(), id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      ],
      rateLimit: scopeType => rateLimitResult(scopeType !== 'device', scopeType === 'device' ? 23 : 0),
      onDeviceLookup: () => { lookupCalls += 1; },
    });
    const response = await loadHandler(fake)(request(issueBody()));
    expect(response.status).toBe(429);
    expect((await response.json() as Row)['code']).toBe('RATE_LIMITED');
    expect(lookupCalls).toBe(2);
  });

  it('returns device rate rejection without waiting for a stalled lookup', async () => {
    const lookupGate = deferred<void>();
    const fake = createFake({
      rateLimit: scopeType => rateLimitResult(scopeType !== 'device', 23),
      deviceLookupGate: lookupGate.promise,
    });
    try {
      const response = await Promise.race([
        loadHandler(fake)(request(issueBody())),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('rate response blocked by lookup')), 250)),
      ]);
      expect(response.status).toBe(429);
      expect((await response.json() as Row)['code']).toBe('RATE_LIMITED');
    } finally {
      lookupGate.resolve();
    }
  });

  it('contains a lookup conflict without an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const fake = createFake({
        devices: [
          { ...knownDevice(), installation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
          { ...knownDevice(), id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        ],
      });
      const response = await loadHandler(fake)(request(issueBody()));
      expect(response.status).toBe(409);
      expect((await response.json() as Row)['code']).toBe('WIDGET_DEVICE_IDENTITY_CONFLICT');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('rejects an installation/device namespace conflict before ticket issuance', async () => {
    const fake = createFake({
      devices: [knownDevice()],
    });
    const handler = loadHandler(fake);
    const response = await handler(request(issueBody({ deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })));
    expect(response.status).toBe(409);
    expect((await response.json() as Row)['code']).toBe('WIDGET_DEVICE_IDENTITY_CONFLICT');
  });

  it('requires a verified JWT for redeem and does not call binding RPCs', async () => {
    const fake = createFake();
    const logs: string[] = [];
    const handler = loadHandler(fake, SIGNING_KEY, logs);
    const response = await handler(request({ action: 'redeem', ticketId: CONTEXT_TICKET_ID, ticket: 'v1.invalid.invalid' }));
    expect(response.status).toBe(401);
    expect((await response.json() as Row)['code']).toBe('AUTH_REQUIRED');
    expect(fake.calls.filter(call => call.name === 'apply_widget_bootstrap_ticket_binding')).toHaveLength(0);
    expect(fake.calls.filter(call => call.name === 'redeem_widget_bootstrap_context')).toHaveLength(0);
    expectRedeemTiming(logs, 'unknown', 'auth', 401);
  });

  it('redeems owner-context with the JWT owner and returns no widget token', async () => {
    const fake = createFake({ context: { data: validContextResult(), error: null } });
    const logs: string[] = [];
    const handler = loadHandler(fake, SIGNING_KEY, logs);
    const issued = await handler(request(issueBody()));
    const issuedBody = await issued.json() as Row;
    const response = await handler(request({
      action: 'redeem',
      ticketId: CONTEXT_TICKET_ID,
      ticket: issuedBody['ticket'],
    }, OWNER_TOKEN_A));
    expect(response.status).toBe(200);
    const body = await response.json() as Row;
    expect(body['phase']).toBe('owner-context');
    expect(body['ownerUserId']).toBe(OWNER_A);
    expect(body['widgetToken']).toBeUndefined();
    expect(fake.calls.filter(call => call.name === 'redeem_widget_bootstrap_context')).toHaveLength(1);
    expect(fake.calls.filter(call => call.name === 'apply_widget_bootstrap_ticket_binding')).toHaveLength(0);
    expectRedeemTiming(logs, 'owner-context', 'context-settlement', 200);
  });

  it('rejects a register ticket redeemed by a different owner before RPC side effects', async () => {
    const fake = createFake();
    const logs: string[] = [];
    const handler = loadHandler(fake, SIGNING_KEY, logs);
    const issued = await handler(request(registerIssueBody()));
    const issuedBody = await issued.json() as Row;
    const response = await handler(request({
      action: 'redeem',
      ticketId: REGISTER_TICKET_ID,
      ticket: issuedBody['ticket'],
    }, OWNER_TOKEN_B));
    expect(response.status).toBe(409);
    expect((await response.json() as Row)['code']).toBe('WIDGET_BOOTSTRAP_OWNER_MISMATCH');
    expect(fake.calls.filter(call => call.name === 'apply_widget_bootstrap_ticket_binding')).toHaveLength(0);
    expectRedeemTiming(logs, 'register', 'owner-check', 409);
  });

  it('binds uninstall fencing to the verified register ticket and the persisted receipt', async () => {
    const fake = createFake({
      apply: { data: { ...validRegisterResult(await expectedTokenHash()), activationId: NONCE_ID }, error: null },
    });
    const handler = loadHandler(fake);
    const issued = await handler(request(registerIssueBody()));
    const issuedBody = await issued.json() as Row;
    const response = await handler(request({
      action: 'redeem', ticketId: REGISTER_TICKET_ID, ticket: issuedBody['ticket'], uninstallFence: true,
    }, OWNER_TOKEN_A));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ activationId: NONCE_ID, instance: { id: REGISTER_INSTANCE_ID } });
    const apply = fake.calls.find(call => call.name === 'apply_widget_bootstrap_ticket_binding');
    expect(apply?.args?.['p_instance']).toMatchObject({ activation_id: NONCE_ID });
  });

  it('applies a register binding with a prebuilt deterministic token and no raw secret', async () => {
    const tokenHash = await expectedTokenHash();
    const fake = createFake({
      inspect: { data: { ok: true, consumed: false }, error: null },
      apply: { data: validRegisterResult(tokenHash), error: null },
    });
    const logs: string[] = [];
    const handler = loadHandler(fake, SIGNING_KEY, logs);
    const issued = await handler(request(registerIssueBody()));
    const issuedBody = await issued.json() as Row;
    const response = await handler(request({
      action: 'redeem',
      ticketId: REGISTER_TICKET_ID,
      ticket: issuedBody['ticket'],
    }, OWNER_TOKEN_A));
    expect(response.status).toBe(200);
    const body = await response.json() as Row;
    expect(body['phase']).toBe('register');
    expect(body['ownerUserId']).toBe(OWNER_A);
    expect(typeof body['widgetToken']).toBe('string');
    expect(body['instance']).toEqual({ id: REGISTER_INSTANCE_ID });
    expect(body['bindingGeneration']).toBe(1);
    const apply = fake.calls.find(call => call.name === 'apply_widget_bootstrap_ticket_binding');
    expect(apply).toBeDefined();
    const args = apply?.args as Row;
    const patch = args['p_device_patch'] as Row;
    expect(patch['action']).toBe('register');
    expect(patch['user_id']).toBe(OWNER_A);
    expect(patch['secret_hash']).toBe(sha256(SECRET));
    expect(patch['token_hash']).toBe(tokenHash);
    expect(patch).not.toHaveProperty('push_token');
    expect((patch['capabilities'] as Row)['clientContext']).toMatchObject({
      platform: 'android-widget', clientVersion: '1.2.3', clientSurface: 'android-host', supportsPush: null,
    });
    expect(Date.parse(patch['expires_at'] as string)).toBeGreaterThan(Date.now());
    expect(args['p_observed_device']).toBeNull();
    expect((args['p_instance'] as Row)['host_instance_id']).toBe('42');
    expect(JSON.stringify(args)).not.toContain(SECRET);
    expect(fake.calls.filter(call => call.name === 'apply_widget_bootstrap_ticket_binding')).toHaveLength(1);
    expectRedeemTiming(logs, 'register', 'register-settlement', 200);
  });

  it('captures real apply binding arguments for the r160 SQL harness when requested', async () => {
    const tokenHash = await expectedTokenHash();
    const codec = loadCodec() as {
      openBootstrapTicket: (ticket: string, key: string, nowMs: number) => Promise<Row>;
    };
    const capture = async (pendingPushToken: string | null): Promise<Row> => {
      const fake = createFake({
        inspect: { data: { ok: true, consumed: false }, error: null },
        apply: { data: validRegisterResult(tokenHash), error: null },
        pushAllowed: true,
      });
      const handler = loadHandler(fake);
      const issued = await handler(request(registerIssueBody({ pendingPushToken })));
      expect(issued.status).toBe(200);
      const issuedBody = await issued.json() as Row;
      const ticket = issuedBody['ticket'] as string;
      const decoded = await codec.openBootstrapTicket(ticket, SIGNING_KEY, Date.now());
      const redeemed = await handler(request({
        action: 'redeem',
        ticketId: REGISTER_TICKET_ID,
        ticket,
      }, OWNER_TOKEN_A));
      expect(redeemed.status).toBe(200);
      const apply = fake.calls.find(call => call.name === 'apply_widget_bootstrap_ticket_binding');
      expect(apply).toBeDefined();
      const args = apply?.args as Row;
      return {
        user_id: OWNER_A,
        ticket: decoded,
        p_device_patch: args['p_device_patch'],
        p_observed_device: args['p_observed_device'],
        p_instance: args['p_instance'],
      };
    };
    const withoutPush = await capture(null);
    const withPush = await capture('synthetic-push-token');
    expect(withoutPush['p_device_patch'] as Row).not.toHaveProperty('push_token');
    expect(withPush['p_device_patch'] as Row).toHaveProperty('push_token', 'synthetic-push-token');
    const exportPath = process.env.R160_EDGE_PATCH_EXPORT_PATH;
    if (exportPath) {
      const resolved = path.resolve(process.cwd(), exportPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      const output = `${JSON.stringify({
        round: 'r160',
        syntheticOnly: true,
        entries: [withoutPush, withPush],
      }, null, 2)}\n`;
      fs.writeFileSync(resolved, output, 'utf8');
    }
  });

  it('passes a pending push token only when the ticket contains one and push is allowed', async () => {
    const tokenHash = await expectedTokenHash();
    const fake = createFake({
      inspect: { data: { ok: true, consumed: false }, error: null },
      apply: { data: validRegisterResult(tokenHash), error: null },
      pushAllowed: true,
    });
    const handler = loadHandler(fake);
    const issued = await handler(request(registerIssueBody({ pendingPushToken: 'synthetic-push-token' })));
    const issuedBody = await issued.json() as Row;
    const response = await handler(request({
      action: 'redeem',
      ticketId: REGISTER_TICKET_ID,
      ticket: issuedBody['ticket'],
    }, OWNER_TOKEN_A));
    expect(response.status).toBe(200);
    const apply = fake.calls.find(call => call.name === 'apply_widget_bootstrap_ticket_binding');
    const args = apply?.args as Row;
    const patch = args['p_device_patch'] as Row;
    expect(patch['push_token']).toBe('synthetic-push-token');
  });

  it('drops a stale pending push token when server push capability is disabled', async () => {
    const tokenHash = await expectedTokenHash();
    const fake = createFake({
      inspect: { data: { ok: true, consumed: false }, error: null },
      apply: { data: validRegisterResult(tokenHash), error: null },
      pushAllowed: false,
    });
    const handler = loadHandler(fake);
    const issued = await handler(request(registerIssueBody({ pendingPushToken: 'synthetic-push-token' })));
    const issuedBody = await issued.json() as Row;
    const response = await handler(request({
      action: 'redeem',
      ticketId: REGISTER_TICKET_ID,
      ticket: issuedBody['ticket'],
    }, OWNER_TOKEN_A));
    expect(response.status).toBe(200);
    const apply = fake.calls.find(call => call.name === 'apply_widget_bootstrap_ticket_binding');
    const patch = (apply?.args as Row)['p_device_patch'] as Row;
    expect(patch).not.toHaveProperty('push_token');
  });

  it('returns a consumed receipt without applying the binding twice', async () => {
    const tokenHash = await expectedTokenHash();
    const fake = createFake({
      inspect: {
        data: { ok: true, consumed: true, result: validRegisterResult(tokenHash) },
        error: null,
      },
    });
    const logs: string[] = [];
    const handler = loadHandler(fake, SIGNING_KEY, logs);
    const issued = await handler(request(registerIssueBody()));
    const issuedBody = await issued.json() as Row;
    const response = await handler(request({
      action: 'redeem',
      ticketId: REGISTER_TICKET_ID,
      ticket: issuedBody['ticket'],
    }, OWNER_TOKEN_A));
    expect(response.status).toBe(200);
    expect((await response.json() as Row)['bindingGeneration']).toBe(1);
    expect(fake.calls.filter(call => call.name === 'apply_widget_bootstrap_ticket_binding')).toHaveLength(0);
    expectRedeemTiming(logs, 'register', 'register-replay', 200);
  });

  it('maps a SQL binding conflict without leaking internal details', async () => {
    const fake = createFake({
      inspect: { data: { ok: true, consumed: false }, error: null },
      apply: {
        data: { ok: false, status: 409, code: 'WIDGET_DEVICE_STALE', error: 'Observed widget device identity is stale' },
        error: null,
      },
    });
    const logs: string[] = [];
    const handler = loadHandler(fake, SIGNING_KEY, logs);
    const issued = await handler(request(registerIssueBody()));
    const issuedBody = await issued.json() as Row;
    const response = await handler(request({
      action: 'redeem',
      ticketId: REGISTER_TICKET_ID,
      ticket: issuedBody['ticket'],
    }, OWNER_TOKEN_A));
    expect(response.status).toBe(409);
    const body = await response.json() as Row;
    expect(body['code']).toBe('WIDGET_DEVICE_STALE');
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expectRedeemTiming(logs, 'register', 'register-settlement', 409);
  });

  it('rejects unknown body fields and oversized bodies before side effects', async () => {
    const fake = createFake();
    const handler = loadHandler(fake);
    const unknown = await handler(request(issueBody({ user_id: OWNER_B })));
    expect(unknown.status).toBe(400);
    const large = await handler(new Request('https://synthetic.invalid/functions/v1/widget-bootstrap-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'issue', padding: 'x'.repeat(17_000) }),
    }));
    expect(large.status).toBe(413);
    expect(fake.calls.filter(call => call.name === 'apply_widget_bootstrap_ticket_binding')).toHaveLength(0);
  });

  it('returns private no-store CORS headers and method guards', async () => {
    const fake = createFake();
    const handler = loadHandler(fake);
    const options = await handler(new Request('https://synthetic.invalid/functions/v1/widget-bootstrap-ticket', {
      method: 'OPTIONS',
      headers: { Origin: 'http://edge.test' },
    }));
    expect(options.status).toBe(200);
    expect(options.headers.get('Access-Control-Allow-Origin')).toBe('http://edge.test');
    expect(options.headers.get('Cache-Control')).toContain('no-store');
    const get = await handler(new Request('https://synthetic.invalid/functions/v1/widget-bootstrap-ticket', {
      method: 'GET',
    }));
    expect(get.status).toBe(405);
  });

  it('fails closed when the signing key is unavailable and does not mutate', async () => {
    const fake = createFake();
    const handler = loadHandler(fake, null);
    const response = await handler(request(issueBody()));
    expect(response.status).toBe(503);
    expect((await response.json() as Row)['code']).toBe('WIDGET_TOKEN_SIGNING_UNAVAILABLE');
    expect(fake.calls).toHaveLength(0);
  });
});
