import fs from 'node:fs';
import path from 'node:path';
import { createHash, webcrypto } from 'node:crypto';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const OWNER_ID = 'f1290000-0000-4000-8000-000000000001';
const DEVICE_ID = 'f1290000-0000-4000-8000-000000000101';
const INSTANCE_ID = 'f1290000-0000-4000-8000-000000000201';
const OPERATION_ID = 'f1290000-0000-4000-8000-000000000301';
const INSTALLATION_ID = 'synthetic-uninstall-installation';
const HOST_ID = 'synthetic-widget-host';
const SIZE_BUCKET = '4x2';
const TOKEN = 'synthetic-opaque-widget-token';
const SECRET = 'synthetic-device-secret-for-uninstall';
const HANDLER_PATH = 'supabase/functions/widget-uninstall/index.ts';
const COMMON_PATH = 'supabase/functions/_shared/widget-common.ts';
const CONFIG_PATH = 'supabase/config.toml';
const SETTLEMENT_RPC = 'apply_widget_uninstall_instance';
const VERSIONED_SETTLEMENT_RPC = 'apply_widget_uninstall_instance_v2';
const ACTIVATION_ID = 'f1290000-0000-4000-8000-000000000401';

type Handler = (request: Request) => Promise<Response>;
type Row = Record<string, unknown>;
interface Filter { op: 'eq' | 'is'; column: string; value: unknown; }
interface RpcCall { name: string; args: Row; }

const silentConsole = { log: () => undefined, warn: () => undefined, error: () => undefined };

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

function transpileChecked(relativePath: string): string {
  const source = readSource(relativePath);
  const absolutePath = path.join(process.cwd(), relativePath).replace(/\\/g, '/');
  const options: ts.CompilerOptions = {
    noEmit: true, noResolve: true, allowJs: false, skipLibCheck: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  };
  const program = ts.createProgram([absolutePath], options, {
    fileExists: file => file === absolutePath,
    readFile: () => source,
    getSourceFile: file => file === absolutePath
      ? ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
      : undefined,
    getDefaultLibFileName: () => 'lib.d.ts', writeFile: () => undefined,
    getCurrentDirectory: () => '', getDirectories: () => [],
    getCanonicalFileName: file => file, useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  });
  const file = program.getSourceFile(absolutePath);
  expect(file, `${relativePath} must load`).toBeTruthy();
  expect(program.getSyntacticDiagnostics(file).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface FakeOptions {
  rateLimited?: boolean;
  settlementStatuses?: string[];
  settlementError?: { message: string; code?: string };
}

function createFake(options: FakeOptions = {}) {
  const tables: Record<string, Row[]> = {
    app_config: [{
      key: 'widget_limits',
      value: {
        registerUserPerMinute: 10, registerIpPerMinute: 20,
        summaryDevicePerMinute: 30, summaryUserPerMinute: 60, summaryIpPerMinute: 120,
        notifyUserPerMinute: 20, notifyIpPerMinute: 40, blockSeconds: 60,
        tokenTtlDays: 30, freshThresholdMinutes: 15, agingThresholdMinutes: 60,
      },
    }],
    widget_devices: [{
      id: DEVICE_ID, user_id: OWNER_ID, platform: 'android-widget',
      installation_id: INSTALLATION_ID, secret_hash: sha256Hex(SECRET),
      token_hash: sha256Hex(TOKEN), binding_generation: 1,
      revoked_at: null, expires_at: '2099-01-01T00:00:00.000Z',
    }],
  };
  const statuses = [...(options.settlementStatuses ?? ['uninstalled'])];
  const rpcCalls: RpcCall[] = [];
  const writes: Row[] = [];
  const authGetUser = vi.fn(async () => ({ data: { user: { id: OWNER_ID } }, error: null }));

  const rpc = vi.fn(async (name: string, args: Row = {}) => {
    rpcCalls.push({ name, args });
    if (name === 'consume_widget_rate_limit') {
      return {
        data: options.rateLimited
          ? { allowed: false, retry_after_seconds: 11, remaining_calls: 0 }
          : { allowed: true, retry_after_seconds: 0, remaining_calls: 9 },
        error: null,
      };
    }
    if (name === SETTLEMENT_RPC || name === VERSIONED_SETTLEMENT_RPC) {
      if (options.settlementError) return { data: null, error: options.settlementError };
      const status = statuses.length > 1 ? statuses.shift() : statuses[0];
      return { data: { status }, error: null };
    }
    return { data: null, error: { message: `unexpected rpc ${name}` } };
  });

  function matches(row: Row, filters: Filter[]): boolean {
    return filters.every(filter => row[filter.column] === filter.value);
  }

  function query(table: string) {
    const state: { table: string; filters: Filter[] } = { table, filters: [] };
    const api: Record<string, unknown> = {};
    api.select = () => api;
    api.eq = (column: string, value: unknown) => { state.filters.push({ op: 'eq', column, value }); return api; };
    api.is = (column: string, value: unknown) => { state.filters.push({ op: 'is', column, value }); return api; };
    api.maybeSingle = async () => {
      const rows = (tables[table] ?? []).filter(row => matches(row, state.filters));
      if (table === 'app_config') return { data: rows[0] ? { value: rows[0].value } : null, error: null };
      return { data: rows[0] ?? null, error: null };
    };
    api.single = api.maybeSingle;
    return api;
  }

  const client = {
    auth: { getUser: authGetUser },
    rpc,
    from: (table: string) => query(table),
  } as Record<string, unknown>;
  return { client, tables, writes, authGetUser, rpc, rpcCalls };
}

function readDenoEnv(name: string): string | undefined {
  return ({
    SUPABASE_URL: 'https://synthetic.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-key',
    ALLOWED_ORIGINS: 'http://edge.test',
    ALLOW_PREVIEW_ORIGINS: 'false',
  } as Record<string, string>)[name];
}

function loadCommon(client: Record<string, unknown>): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  const dependency = (specifier: string): unknown => {
    if (specifier.includes('supabase-js')) return { createClient: () => client };
    if (specifier.includes('cors-headers.ts')) {
      return { buildSupabaseCorsAllowHeaders: () => 'authorization, content-type' };
    }
    if (specifier.includes('widget-normalization.ts')) {
      return {
        normalizeWidgetLimitNumber: (value: unknown, fallback: number, allowZero = false) => {
          const parsed = typeof value === 'number' ? value : Number(value);
          return Number.isFinite(parsed) && (allowZero ? parsed >= 0 : parsed > 0) ? parsed : fallback;
        },
      };
    }
    throw new Error(`fixture: unexpected common dependency ${specifier}`);
  };
  new Function('Deno', 'require', 'exports', 'crypto', 'console', transpileChecked(COMMON_PATH))(
    { env: { get: readDenoEnv } }, dependency, module.exports, webcrypto, silentConsole,
  );
  return module.exports;
}

function loadHandler(fake: ReturnType<typeof createFake>): Handler {
  const common = loadCommon(fake.client);
  let handler: Handler | undefined;
  const deno = {
    env: { get: readDenoEnv },
    serve: (callback: Handler) => { handler = callback; },
  };
  const dependency = (specifier: string): unknown => {
    if (specifier.includes('widget-common.ts')) return common;
    throw new Error(`fixture: unexpected handler dependency ${specifier}`);
  };
  new Function('Deno', 'require', 'exports', 'crypto', 'console', transpileChecked(HANDLER_PATH))(
    deno, dependency, { exports: {} }, webcrypto, silentConsole,
  );
  if (!handler) throw new Error('fixture: handler did not register');
  return handler;
}

function request(body: Row = {}, authorization: string | null = `Bearer ${TOKEN}`): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Origin: 'http://edge.test' };
  if (authorization) headers.Authorization = authorization;
  return new Request('https://synthetic.invalid/functions/v1/widget-uninstall', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'uninstall-instance',
      deviceId: DEVICE_ID,
      installationId: INSTALLATION_ID,
      deviceSecret: SECRET,
      platform: 'android-widget',
      bindingGeneration: 1,
      instanceId: INSTANCE_ID,
      hostInstanceId: HOST_ID,
      sizeBucket: SIZE_BUCKET,
      operationId: OPERATION_ID,
      ...body,
    }),
  });
}

function settlementCalls(fake: ReturnType<typeof createFake>): RpcCall[] {
  return fake.rpcCalls.filter(call => call.name === SETTLEMENT_RPC || call.name === VERSIONED_SETTLEMENT_RPC);
}

describe('widget-uninstall deployment contract', () => {
  it('disables platform JWT pre-validation and settles only through the atomic RPC', () => {
    const config = readSource(CONFIG_PATH);
    expect(config).toMatch(/\[functions\.widget-uninstall\][\s\S]*?verify_jwt = false/);
    const handler = readSource(HANDLER_PATH);
    expect(handler).toContain("client.rpc(");
    expect(handler).toContain("'apply_widget_uninstall_instance_v2'");
    expect(handler).toContain("'apply_widget_uninstall_instance'");
    expect(handler).not.toContain("from('widget_instances')");
    expect(handler).not.toContain('widget-register');
    expect(handler).not.toContain('verifyJwtUser');
    expect(handler).not.toContain('auth.getUser');
    expect(handler).not.toContain('p_size_bucket');
    expect(handler).toContain("eq('token_hash', tokenHash)");
  });
});

describe('widget-uninstall HTTP boundary', () => {
  it('settles the exact owned instance through the RPC without a direct table write', async () => {
    const fake = createFake({ settlementStatuses: ['uninstalled'] });
    const response = await loadHandler(fake)(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true, uninstalled: true, alreadyUninstalled: false,
      deviceId: DEVICE_ID, instanceId: INSTANCE_ID,
      bindingGeneration: 1, operationId: OPERATION_ID,
    });
    const calls = settlementCalls(fake);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual({
      p_device_id: DEVICE_ID,
      p_user_id: OWNER_ID,
      p_platform: 'android-widget',
      p_installation_id: INSTALLATION_ID,
      p_token_hash: sha256Hex(TOKEN),
      p_secret_hash: sha256Hex(SECRET),
      p_binding_generation: 1,
      p_instance_id: INSTANCE_ID,
      p_host_instance_id: HOST_ID,
    });
    expect(calls[0].args).not.toHaveProperty('p_size_bucket');
    expect(fake.writes).toHaveLength(0);
  });

  it('settles only the captured activation and returns a terminal conflict for a stale installation', async () => {
    const fake = createFake({ settlementStatuses: ['activation_mismatch'] });
    const handler = loadHandler(fake);
    const invalid = await handler(request({ activationId: 'invalid' }));
    expect(invalid.status).toBe(400);
    expect(settlementCalls(fake)).toHaveLength(0);

    const response = await handler(request({ activationId: ACTIVATION_ID }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: 'WIDGET_ACTIVATION_MISMATCH' });
    expect(settlementCalls(fake)).toEqual([
      { name: VERSIONED_SETTLEMENT_RPC, args: expect.objectContaining({ p_activation_id: ACTIVATION_ID, p_instance_id: INSTANCE_ID }) },
    ]);
    expect(fake.writes).toHaveLength(0);
  });

  it('replays a lost response as already_uninstalled without a second direct write', async () => {
    const fake = createFake({ settlementStatuses: ['uninstalled', 'already_uninstalled'] });
    const handler = loadHandler(fake);
    const first = await handler(request());
    expect(first.status).toBe(200);
    const second = await handler(request());
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, uninstalled: false, alreadyUninstalled: true });
    expect(settlementCalls(fake)).toHaveLength(2);
    expect(fake.writes).toHaveLength(0);
  });

  it('returns stale binding as a 409 without any success fields', async () => {
    const fake = createFake({ settlementStatuses: ['stale_binding'] });
    const response = await loadHandler(fake)(request());
    expect(response.status).toBe(409);
    const body = await response.json() as Row;
    expect(body).toMatchObject({ ok: false, code: 'BINDING_GENERATION_MISMATCH' });
    expect(body.uninstalled).toBeUndefined();
    expect(body.alreadyUninstalled).toBeUndefined();
  });

  it('maps instance conflict to 409 and missing instance to 404', async () => {
    const conflict = createFake({ settlementStatuses: ['instance_conflict'] });
    const conflictResponse = await loadHandler(conflict)(request());
    expect(conflictResponse.status).toBe(409);
    expect((await conflictResponse.json() as Row).code).toBe('INSTANCE_UNINSTALL_CONFLICT');

    const missing = createFake({ settlementStatuses: ['instance_not_found'] });
    const missingResponse = await loadHandler(missing)(request());
    expect(missingResponse.status).toBe(404);
    expect((await missingResponse.json() as Row).code).toBe('INSTANCE_NOT_FOUND');
  });

  it('treats sizeBucket as rendering metadata and never fences settlement on it', async () => {
    const fake = createFake({ settlementStatuses: ['uninstalled'] });
    const response = await loadHandler(fake)(request({ sizeBucket: '2x2' }));
    expect(response.status).toBe(200);
    expect(settlementCalls(fake)).toHaveLength(1);
    expect(settlementCalls(fake)[0].args).not.toHaveProperty('p_size_bucket');
  });

  it('rejects invalid, revoked, expired or mismatched credentials before settlement', async () => {
    const wrongBearer = createFake();
    expect((await loadHandler(wrongBearer)(request({}, 'Bearer wrong-token'))).status).toBe(401);
    expect(settlementCalls(wrongBearer)).toHaveLength(0);

    const wrongSecret = createFake();
    expect((await loadHandler(wrongSecret)(request({ deviceSecret: 'wrong-secret' }))).status).toBe(401);
    expect(settlementCalls(wrongSecret)).toHaveLength(0);

    const revoked = createFake();
    revoked.tables.widget_devices[0].revoked_at = '2026-12-10T00:00:00.000Z';
    expect((await loadHandler(revoked)(request())).status).toBe(401);
    expect(settlementCalls(revoked)).toHaveLength(0);

    const expired = createFake();
    expired.tables.widget_devices[0].expires_at = '2000-01-01T00:00:00.000Z';
    expect((await loadHandler(expired)(request())).status).toBe(401);
    expect(settlementCalls(expired)).toHaveLength(0);

    const wrongDevice = createFake();
    expect((await loadHandler(wrongDevice)(request({ deviceId: 'f1290000-0000-4000-8000-000000000999' }))).status).toBe(409);
    expect(settlementCalls(wrongDevice)).toHaveLength(0);
  });

  it('returns 429 without settlement when the device rate limit is exhausted', async () => {
    const fake = createFake({ rateLimited: true });
    const response = await loadHandler(fake)(request());
    expect(response.status).toBe(429);
    expect(settlementCalls(fake)).toHaveLength(0);
  });

  it('returns 500 when the settlement RPC fails or returns an unknown status', async () => {
    const failed = createFake({ settlementError: { message: 'synthetic rpc failure', code: 'XX000' } });
    expect((await loadHandler(failed)(request())).status).toBe(500);

    const unknown = createFake({ settlementStatuses: ['unexpected'] });
    expect((await loadHandler(unknown)(request())).status).toBe(500);
  });
});
