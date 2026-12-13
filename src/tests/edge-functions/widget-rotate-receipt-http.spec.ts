import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, webcrypto } from 'node:crypto';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const OWNER_A = 'e1380000-0000-4000-8000-000000000001';
const OWNER_B = 'e1380000-0000-4000-8000-000000000002';
const DEVICE_ID = 'e1380000-0000-4000-8000-000000000101';
const INSTANCE_ID = 'e1380000-0000-4000-8000-000000000201';
const INSTALLATION_ID = 'synthetic-r138-installation';
const SECRET = 'synthetic-r138-device-secret';
const OPERATION_ID = 'e1380000-0000-4000-8000-000000000301';
const SIGNING_KEY = 'c3'.repeat(32);
const OTHER_SIGNING_KEY = 'd4'.repeat(32);
const EXPIRES_AT = '2099-01-01T00:00:00.000Z';
const HANDLER_PATH = 'supabase/functions/widget-register/index.ts';
const COMMON_PATH = 'supabase/functions/_shared/widget-common.ts';

type Handler = (request: Request) => Promise<Response>;
type Row = Record<string, unknown>;

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

function assertSyntacticClean(relativePath: string): void {
  const source = readSource(relativePath);
  const absolutePath = path.join(process.cwd(), relativePath).replace(/\\/g, '/');
  const compilerOptions: ts.CompilerOptions = {
    noEmit: true, noResolve: true, allowJs: false, skipLibCheck: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  };
  const host: ts.CompilerHost = {
    fileExists: file => file === absolutePath,
    readFile: file => file === absolutePath ? source : undefined,
    getSourceFile: (file, languageVersion) => file === absolutePath
      ? ts.createSourceFile(file, source, languageVersion, true, ts.ScriptKind.TS)
      : undefined,
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => undefined,
    getCurrentDirectory: () => '',
    getDirectories: () => [],
    getCanonicalFileName: file => file,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  };
  const program = ts.createProgram([absolutePath], compilerOptions, host);
  const sourceFile = program.getSourceFile(absolutePath);
  expect(sourceFile, `${relativePath} must load`).toBeTruthy();
  expect(program.getSyntacticDiagnostics(sourceFile).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
}

function transpileChecked(relativePath: string): string {
  assertSyntacticClean(relativePath);
  return ts.transpileModule(readSource(relativePath), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function tokenFor(input: {
  userId: string;
  deviceId: string;
  installationId: string;
  generation: number;
  secret: string;
  signingKey: string;
}): string {
  return createHmac('sha256', Buffer.from(input.signingKey, 'hex'))
    .update(JSON.stringify([
      'nanoflow/widget-bearer/v1',
      input.userId,
      input.deviceId,
      'android-widget',
      input.installationId,
      input.generation,
      sha256Hex(input.secret),
    ]))
    .digest('base64url');
}

interface FakeOptions {
  owner?: string;
  signingKey?: string | null;
  deviceOwner?: string;
  deviceGeneration?: number;
  rotateResponse?: (args: Row) => Row;
}

function createFake(options: FakeOptions = {}) {
  const owner = options.owner ?? OWNER_A;
  const deviceOwner = options.deviceOwner ?? OWNER_A;
  const deviceGeneration = options.deviceGeneration ?? 1;
  const tables: Record<string, Row[]> = {
    app_config: [
      { key: 'widget_capabilities', value: { widgetEnabled: true, installAllowed: true, refreshAllowed: true, pushAllowed: false, reason: null, rules: [] } },
      { key: 'widget_limits', value: { registerUserPerMinute: 10, registerIpPerMinute: 20, summaryDevicePerMinute: 30, summaryUserPerMinute: 60, summaryIpPerMinute: 120, notifyUserPerMinute: 20, notifyIpPerMinute: 40, blockSeconds: 60, tokenTtlDays: 30, freshThresholdMinutes: 15, agingThresholdMinutes: 60 } },
    ],
    widget_devices: [{
      id: DEVICE_ID,
      user_id: deviceOwner,
      platform: 'android-widget',
      installation_id: INSTALLATION_ID,
      secret_hash: sha256Hex(SECRET),
      token_hash: sha256Hex('old-token'),
      push_token: null,
      capabilities: {},
      binding_generation: deviceGeneration,
      revoked_at: null,
      expires_at: EXPIRES_AT,
      last_bound_user_hash: sha256Hex(owner),
    }],
    widget_instances: [],
  };

  function matches(row: Row, filters: Array<[string, unknown]>): boolean {
    return filters.every(([key, value]) => row[key] === value);
  }

  function query(table: string) {
    const state: { table: string; filters: Array<[string, unknown]> } = { table, filters: [] };
    const api: Record<string, unknown> = {};
    api.select = () => api;
    api.eq = (key: string, value: unknown) => { state.filters.push([key, value]); return api; };
    api.is = (key: string, value: unknown) => { state.filters.push([key, value]); return api; };
    api.maybeSingle = async () => {
      const rows = (tables[table] ?? []).filter(row => matches(row, state.filters));
      if (table === 'app_config') return { data: rows[0] ? { value: rows[0].value } : null, error: null };
      return { data: rows[0] ?? null, error: null };
    };
    api.single = api.maybeSingle;
    return api;
  }

  const rotateCalls: Array<{ name: string; args: Row }> = [];
  const rpc = vi.fn(async (name: string, args: Row = {}) => {
    if (name === 'consume_widget_rate_limit') {
      return { data: { allowed: true, retry_after_seconds: 0, remaining_calls: 9 }, error: null };
    }
    if (name === 'apply_widget_rotate_with_receipt') {
      rotateCalls.push({ name, args });
      const response = options.rotateResponse
        ? options.rotateResponse(args)
        : args['p_expected_generation'] !== deviceGeneration
          ? {
              ok: false,
              status: 409,
              code: 'STALE_BINDING_GENERATION',
              error: 'Widget binding generation changed before rotate',
              binding_generation: deviceGeneration,
            }
          : {
              ok: true,
              replayed: false,
              device_id: DEVICE_ID,
              binding_generation: deviceGeneration + 1,
              instance_id: INSTANCE_ID,
              token_hash: sha256Hex(tokenFor({
                userId: owner, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
                generation: deviceGeneration + 1, secret: SECRET, signingKey: SIGNING_KEY,
              })),
              binding_expires_at: args['p_binding_expires_at'],
            };
      return { data: response, error: null };
    }
    return { data: null, error: { message: `unexpected rpc ${name}` } };
  });

  return {
    client: {
      auth: { getUser: async () => ({ data: { user: { id: owner } }, error: null }) },
      from: (table: string) => query(table),
      rpc,
    },
    tables,
    rotateCalls,
  };
}

function loadCommon(fake: ReturnType<typeof createFake>, signingKey: string | null = SIGNING_KEY): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  const env: Record<string, string> = {
    SUPABASE_URL: 'https://synthetic.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-key',
    ALLOWED_ORIGINS: 'http://edge.test',
    ALLOW_PREVIEW_ORIGINS: 'false',
    ...(signingKey === null ? {} : { WIDGET_TOKEN_SIGNING_KEY: signingKey }),
  };
  const dependency = (specifier: string): unknown => {
    if (specifier.includes('supabase-js')) return { createClient: () => fake.client };
    if (specifier.includes('cors-headers.ts')) return { buildSupabaseCorsAllowHeaders: () => 'authorization, content-type' };
    if (specifier.includes('widget-normalization.ts')) return {
      normalizeWidgetLimitNumber: (value: unknown, fallback: number, allowZero = false) => {
        const number = typeof value === 'number' ? value : Number(value);
        return Number.isFinite(number) && (allowZero ? number >= 0 : number > 0) ? number : fallback;
      },
    };
    throw new Error(`fixture: unexpected common dependency ${specifier}`);
  };
  new Function('Deno', 'require', 'exports', 'crypto', 'console', transpileChecked(COMMON_PATH))(
    { env: { get: (name: string) => env[name] } },
    dependency, module.exports, webcrypto,
    { log: () => undefined, warn: () => undefined, error: () => undefined },
  );
  return module.exports;
}

function loadHandler(fake: ReturnType<typeof createFake>, signingKey: string | null = SIGNING_KEY): Handler {
  const common = loadCommon(fake, signingKey);
  let handler: Handler | undefined;
  const env: Record<string, string> = {
    SUPABASE_URL: 'https://synthetic.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-key',
    ALLOWED_ORIGINS: 'http://edge.test',
    ALLOW_PREVIEW_ORIGINS: 'false',
    ...(signingKey === null ? {} : { WIDGET_TOKEN_SIGNING_KEY: signingKey }),
  };
  const dependency = (specifier: string): unknown => {
    if (specifier.includes('widget-common.ts')) return common;
    if (specifier.includes('widget-owner-context.ts')) {
      const module = { exports: {} as Record<string, unknown> };
      new Function('require', 'exports', transpileChecked('supabase/functions/widget-register/widget-owner-context.ts'))(dependency, module.exports);
      return module.exports;
    }
    throw new Error(`fixture: unexpected register dependency ${specifier}`);
  };
  new Function('Deno', 'require', 'exports', 'crypto', 'fetch', 'console', transpileChecked(HANDLER_PATH))(
    { env: { get: (name: string) => env[name] }, serve: (callback: Handler) => { handler = callback; } },
    dependency, {}, webcrypto,
    async () => { throw new Error('fixture: unexpected fetch'); },
    { log: () => undefined, warn: () => undefined, error: () => undefined },
  );
  if (!handler) throw new Error('fixture: handler not registered');
  return handler;
}

function rotateBody(overrides: Row = {}): Row {
  return {
    action: 'rotate',
    operationId: OPERATION_ID,
    expectedBindingGeneration: 1,
    deviceId: DEVICE_ID,
    installationId: INSTALLATION_ID,
    deviceSecret: SECRET,
    platform: 'android-widget',
    instance: { id: INSTANCE_ID, hostInstanceId: 'host-r138', sizeBucket: 'small' },
    ...overrides,
  };
}

function request(body: Row): Request {
  return new Request('https://synthetic.invalid/functions/v1/widget-register', {
    method: 'POST',
    headers: { Authorization: 'Bearer synthetic-owner-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('widget-register explicit rotate receipt HTTP', () => {
  it('rejects rotate without operationId before any RPC', async () => {
    const fake = createFake();
    const response = await loadHandler(fake)(request(rotateBody({ operationId: undefined })));
    expect(response.status).toBe(400);
    expect((await response.json() as Row).code).toBe('WIDGET_ROTATE_OPERATION_REQUIRED');
    expect(fake.rotateCalls).toHaveLength(0);
  });

  it('rejects invalid operationId before any RPC', async () => {
    const fake = createFake();
    const response = await loadHandler(fake)(request(rotateBody({ operationId: 'not-a-uuid' })));
    expect(response.status).toBe(400);
    expect((await response.json() as Row).code).toBe('INVALID_OPERATION_ID');
    expect(fake.rotateCalls).toHaveLength(0);
  });

  it('requires expectedBindingGeneration for rotate', async () => {
    const fake = createFake();
    const response = await loadHandler(fake)(request(rotateBody({ expectedBindingGeneration: undefined })));
    expect(response.status).toBe(400);
    expect((await response.json() as Row).code).toBe('EXPECTED_BINDING_GENERATION_REQUIRED');
    expect(fake.rotateCalls).toHaveLength(0);
  });

  it('lets the receipt RPC decide stale and returns the current generation', async () => {
    const fake = createFake({ deviceGeneration: 2 });
    const response = await loadHandler(fake)(request(rotateBody()));
    expect(response.status).toBe(409);
    const body = await response.json() as Row;
    expect(body.code).toBe('STALE_BINDING_GENERATION');
    expect(body.bindingGeneration).toBe(2);
    expect(fake.rotateCalls).toHaveLength(1);
  });

  it('passes operationId, digest and expected generation to the receipt RPC and returns fresh token metadata', async () => {
    const fake = createFake();
    const response = await loadHandler(fake)(request(rotateBody()));
    expect(response.status).toBe(200);
    const body = await response.json() as Row;
    expect(body.replayed).toBe(false);
    expect(body.operationId).toBe(OPERATION_ID);
    expect(body.bindingGeneration).toBe(2);
    expect(body.expiresAt).toBe(fake.rotateCalls[0].args['p_binding_expires_at']);
    expect(typeof body.widgetToken).toBe('string');
    expect(fake.rotateCalls).toHaveLength(1);
    const args = fake.rotateCalls[0].args;
    expect(args['p_operation_id']).toBe(OPERATION_ID);
    expect(args['p_expected_generation']).toBe(1);
    expect(args['p_request_digest']).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof args['p_binding_expires_at']).toBe('string');
  });

  it('returns the stored token on a replayed receipt without changing generation', async () => {
    const candidate = tokenFor({
      userId: OWNER_A, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
      generation: 2, secret: SECRET, signingKey: SIGNING_KEY,
    });
    const fake = createFake({
      deviceGeneration: 2,
      rotateResponse: () => ({
        ok: true, replayed: true, device_id: DEVICE_ID, binding_generation: 2,
        instance_id: INSTANCE_ID, token_hash: sha256Hex(candidate), binding_expires_at: EXPIRES_AT,
      }),
    });
    const response = await loadHandler(fake)(request(rotateBody()));
    expect(response.status).toBe(200);
    const body = await response.json() as Row;
    expect(body.replayed).toBe(true);
    expect(body.widgetToken).toBe(candidate);
    expect(body.bindingGeneration).toBe(2);
    expect(body.expiresAt).toBe(EXPIRES_AT);
    expect(fake.rotateCalls).toHaveLength(1);
    expect(fake.rotateCalls[0].args['p_expected_generation']).toBe(1);
  });

  it('does not return a replayed token when the current signing key cannot reproduce the receipt hash', async () => {
    const oldToken = tokenFor({
      userId: OWNER_A, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
      generation: 2, secret: SECRET, signingKey: OTHER_SIGNING_KEY,
    });
    const fake = createFake({
      deviceGeneration: 2,
      rotateResponse: () => ({
        ok: true, replayed: true, device_id: DEVICE_ID, binding_generation: 2,
        instance_id: INSTANCE_ID, token_hash: sha256Hex(oldToken), binding_expires_at: EXPIRES_AT,
      }),
    });
    const response = await loadHandler(fake)(request(rotateBody()));
    expect(response.status).toBe(409);
    expect((await response.json() as Row).code).toBe('WIDGET_ROTATE_REPLAY_SIGNER_CHANGED');
  });

  it('preserves cross-owner takeover when the secret matches', async () => {
    const fake = createFake({ owner: OWNER_B, deviceOwner: OWNER_A });
    const response = await loadHandler(fake)(request(rotateBody()));
    expect(response.status).toBe(200);
    expect(fake.rotateCalls).toHaveLength(1);
  });

  it('maps an operation conflict from the receipt RPC without returning a token', async () => {
    const fake = createFake({
      rotateResponse: () => ({
        ok: false, status: 409, code: 'WIDGET_ROTATE_OPERATION_CONFLICT',
        error: 'Rotate operationId was reused with a different request identity',
      }),
    });
    const response = await loadHandler(fake)(request(rotateBody()));
    expect(response.status).toBe(409);
    const body = await response.json() as Row;
    expect(body.code).toBe('WIDGET_ROTATE_OPERATION_CONFLICT');
    expect(body).not.toHaveProperty('widgetToken');
  });

  it('fails closed before RPC when the signing key is missing', async () => {
    const fake = createFake();
    const response = await loadHandler(fake, null)(request(rotateBody()));
    expect(response.status).toBe(503);
    expect((await response.json() as Row).code).toBe('WIDGET_TOKEN_SIGNING_UNAVAILABLE');
    expect(fake.rotateCalls).toHaveLength(0);
  });

  it('rejects a fresh result whose token_hash does not match the minted token', async () => {
    const fake = createFake({
      rotateResponse: (args) => ({
        ok: true, replayed: false, device_id: DEVICE_ID, binding_generation: 2,
        instance_id: INSTANCE_ID, token_hash: sha256Hex('different-token'),
        binding_expires_at: args['p_binding_expires_at'],
      }),
    });
    const response = await loadHandler(fake)(request(rotateBody()));
    expect(response.status).toBe(500);
    expect((await response.json() as Row).code).toBe('REGISTER_RESULT_INVALID');
  });

  it('binds the operation digest to the rotate request identity', async () => {
    const firstFake = createFake();
    const handler = loadHandler(firstFake);
    await handler(request(rotateBody()));
    await handler(request(rotateBody()));
    const firstDigest = firstFake.rotateCalls[0].args['p_request_digest'];
    expect(firstFake.rotateCalls[1].args['p_request_digest']).toBe(firstDigest);

    const otherFake = createFake({ deviceGeneration: 2 });
    await loadHandler(otherFake)(request(rotateBody({ expectedBindingGeneration: 2 })));
    expect(otherFake.rotateCalls[0].args['p_request_digest']).not.toBe(firstDigest);
  });

  it('rejects a fresh result that does not advance exactly one generation', async () => {
    const fake = createFake({
      rotateResponse: (args) => ({
        ok: true, replayed: false, device_id: DEVICE_ID, binding_generation: 3,
        instance_id: INSTANCE_ID, token_hash: sha256Hex(tokenFor({
          userId: OWNER_A, deviceId: DEVICE_ID, installationId: INSTALLATION_ID,
          generation: 3, secret: SECRET, signingKey: SIGNING_KEY,
        })),
        binding_expires_at: args['p_binding_expires_at'],
      }),
    });
    const response = await loadHandler(fake)(request(rotateBody()));
    expect(response.status).toBe(500);
    expect((await response.json() as Row).code).toBe('REGISTER_RESULT_INVALID');
  });
});