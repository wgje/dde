import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, webcrypto } from 'node:crypto';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const OWNER_ID = 'f1300000-0000-4000-8000-000000000001';
const OTHER_OWNER_ID = 'f1300000-0000-4000-8000-000000000002';
const DEVICE_ID = 'f1300000-0000-4000-8000-000000000101';
const INSTANCE_ID = 'f1300000-0000-4000-8000-000000000201';
const INSTALLATION_ID = 'synthetic-summary-installation';
const HOST_ID = 'synthetic-summary-host';
const TOKEN = 'synthetic-opaque-widget-token';
const ROTATED_TOKEN = 'synthetic-rotated-widget-token';
const SECRET = 'synthetic-device-secret-for-summary';
const ROTATED_SECRET = 'synthetic-rotated-device-secret-for-summary';
const INITIAL_SEEN_AT = '2026-12-14T00:00:00.000Z';
const RACE_SEEN_AT = '2026-12-15T01:00:00.000Z';
const FUNCTIONS_ROOT = process.env['NANOFLOW_WIDGET_SUMMARY_TEST_ROOT'] ?? 'supabase/functions';
const HANDLER_PATH = path.join(FUNCTIONS_ROOT, 'widget-summary/index.ts');
const COMMON_PATH = path.join(FUNCTIONS_ROOT, '_shared/widget-common.ts');
const SUMMARY_VERSION_PATH = path.join(FUNCTIONS_ROOT, 'widget-summary/summary-version.ts');

type Handler = (request: Request) => Promise<Response>;
type Row = Record<string, unknown>;
type TableStore = Record<string, Row[]>;
interface Filter { op: 'eq' | 'is' | 'gt' | 'in'; column: string; value: unknown; }
interface WriteRecord { table: string; values: Row; filters: Filter[]; matchedRowIds: string[]; }
interface FakeOptions {
  tokenHash?: string | null;
  duringSummaryRead?: (tables: TableStore) => void;
  beforeFinalize?: (tables: TableStore) => void;
  finalizeError?: string;
  finalizeInPostgres?: (args: Row) => Row;
  refreshDisabled?: boolean;
  beforeDisabledTouch?: (tables: TableStore) => void;
}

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

function legacyToken(secret = SECRET): string {
  return Buffer.from(JSON.stringify({ deviceId: DEVICE_ID, bindingGeneration: 1, secret })).toString('base64url');
}

function activeDevice(tokenHash: string | null): Row {
  return {
    id: DEVICE_ID,
    installation_id: INSTALLATION_ID,
    user_id: OWNER_ID,
    platform: 'android-widget',
    secret_hash: sha256Hex(SECRET),
    token_hash: tokenHash,
    push_token: null,
    capabilities: { existing: true },
    binding_generation: 1,
    revoked_at: null,
    expires_at: '2099-01-01T00:00:00.000Z',
    last_seen_at: INITIAL_SEEN_AT,
    updated_at: INITIAL_SEEN_AT,
  };
}

function activeInstance(): Row {
  return {
    id: INSTANCE_ID,
    device_id: DEVICE_ID,
    user_id: OWNER_ID,
    platform: 'android-widget',
    host_instance_id: HOST_ID,
    binding_generation: 1,
    uninstalled_at: null,
    last_seen_at: INITIAL_SEEN_AT,
    updated_at: INITIAL_SEEN_AT,
  };
}

function createFake(options: FakeOptions = {}) {
  const tokenHash = options.tokenHash === undefined ? sha256Hex(TOKEN) : options.tokenHash;
  const tables: TableStore = {
    app_config: [{
      key: 'widget_capabilities',
      value: { refreshAllowed: !options.refreshDisabled },
    }, {
      key: 'widget_limits',
      value: {
        registerUserPerMinute: 10, registerIpPerMinute: 20,
        summaryDevicePerMinute: 30, summaryUserPerMinute: 60, summaryIpPerMinute: 120,
        notifyUserPerMinute: 20, notifyIpPerMinute: 40, blockSeconds: 60,
        tokenTtlDays: 30, freshThresholdMinutes: 15, agingThresholdMinutes: 60,
      },
    }],
    widget_devices: [activeDevice(tokenHash)],
    widget_instances: [activeInstance()],
  };
  const writes: WriteRecord[] = [];

  function matches(row: Row, filters: Filter[]): boolean {
    return filters.every(filter => {
      const actual = row[filter.column];
      if (filter.op === 'eq') return actual === filter.value;
      if (filter.op === 'is') return actual === filter.value;
      if (filter.op === 'in') return Array.isArray(filter.value) && filter.value.includes(actual);
      const actualMs = Date.parse(String(actual));
      const expectedMs = Date.parse(String(filter.value));
      if (Number.isFinite(actualMs) && Number.isFinite(expectedMs)) return actualMs > expectedMs;
      return String(actual) > String(filter.value);
    });
  }

  function query(table: string) {
    const state: { filters: Filter[]; mutation: Row | null; selection: string | null; order?: { column: string; ascending: boolean } } = {
      filters: [], mutation: null, selection: null,
    };
    const execute = (single: boolean) => {
      if (table === 'widget_devices' && state.mutation) {
        options.beforeDisabledTouch?.(tables);
      }
      const rows = tables[table] ?? [];
      const matched = rows.filter(row => matches(row, state.filters));
      if (state.order) {
        const { column, ascending } = state.order;
        matched.sort((a, b) => {
          const order = String(a[column]).localeCompare(String(b[column]));
          return ascending ? order : -order;
        });
      }
      if (state.mutation) {
        for (const row of matched) Object.assign(row, state.mutation);
        const write: WriteRecord = {
          table,
          values: { ...state.mutation },
          filters: state.filters.map(filter => ({ ...filter })),
          matchedRowIds: matched.map(row => String(row.id)),
        };
        writes.push(write);
        return {
          data: state.selection && matched[0] ? structuredClone(matched[0]) : null,
          error: null,
        };
      }
      // PostgREST returns serialized row snapshots, never shared references to
      // later mutations. Keep race injection from retroactively rewriting the
      // handler's already-loaded authorization snapshot.
      return {
        data: single
          ? (matched[0] ? structuredClone(matched[0]) : null)
          : matched.map(row => structuredClone(row)),
        error: null,
      };
    };
    const api: Record<string, unknown> = {};
    api.select = (columns: string) => { state.selection = columns; return api; };
    api.update = (values: Row) => { state.mutation = values; return api; };
    api.eq = (column: string, value: unknown) => { state.filters.push({ op: 'eq', column, value }); return api; };
    api.is = (column: string, value: unknown) => { state.filters.push({ op: 'is', column, value }); return api; };
    api.gt = (column: string, value: unknown) => { state.filters.push({ op: 'gt', column, value }); return api; };
    api.in = (column: string, value: unknown[]) => { state.filters.push({ op: 'in', column, value }); return api; };
    api.order = (column: string, options: { ascending: boolean }) => {
      state.order = { column, ascending: options.ascending };
      return api;
    };
    api.limit = async (count: number) => {
      const { data, error } = execute(false);
      return { data: Array.isArray(data) ? data.slice(0, count) : data, error };
    };
    api.maybeSingle = async () => execute(true);
    api.single = api.maybeSingle;
    api.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => (
      Promise.resolve(execute(false)).then(resolve, reject)
    );
    return api;
  }

  const rpc = vi.fn(async (name: string, args: Row = {}) => {
    if (name === 'consume_widget_rate_limit') {
      return { data: { allowed: true, retry_after_seconds: 0, remaining_calls: 9 }, error: null };
    }
    if (name === 'widget_summary_wave1') {
      if (args.p_user_id !== OWNER_ID) {
        return { data: null, error: { message: 'unexpected summary owner' } };
      }
      options.duringSummaryRead?.(tables);
      return {
        data: {
          focusSession: null,
          accessibleProjectIds: [],
          pendingBlackBoxCount: 0,
          unreadBlackBoxCount: 0,
          nextGateReviewAt: null,
          blackBoxPreview: [],
          blackBoxWatermark: null,
          dockCount: 0,
          dockWatermark: null,
        },
        error: null,
      };
    }
    if (name === 'finalize_widget_summary_binding') {
      if (options.finalizeInPostgres) return { data: options.finalizeInPostgres(args), error: null };
      options.beforeFinalize?.(tables);
      if (options.finalizeError) {
        return { data: null, error: { message: options.finalizeError } };
      }

      const device = tables.widget_devices.find(row => row.id === args.p_device_id);
      const tokenMatched = device && (
        args.p_require_null_token_hash === true
          ? device.token_hash === null
          : typeof args.p_token_hash === 'string' && device.token_hash === args.p_token_hash
      );
      const deviceMatched = Boolean(
        device
        && device.user_id === args.p_user_id
        && device.platform === args.p_platform
        && device.installation_id === args.p_installation_id
        && device.secret_hash === args.p_secret_hash
        && device.binding_generation === args.p_binding_generation
        && device.revoked_at === null
        && Number.isFinite(Date.parse(String(device.expires_at)))
        && Date.parse(String(device.expires_at)) > Date.now()
        && tokenMatched
        && args.p_capabilities !== null
        && typeof args.p_capabilities === 'object',
      );
      if (!deviceMatched) {
        return { data: { status: 'device_mismatch' }, error: null };
      }

      const instance = tables.widget_instances.find(row => row.id === args.p_instance_id);
      const instanceMatched = Boolean(
        instance
        && instance.device_id === args.p_device_id
        && instance.user_id === args.p_user_id
        && instance.platform === args.p_platform
        && instance.host_instance_id === args.p_host_instance_id
        && instance.binding_generation === args.p_binding_generation
        && instance.uninstalled_at === null,
      );
      if (!instanceMatched) {
        return { data: { status: 'instance_mismatch' }, error: null };
      }

      const nowIso = new Date().toISOString();
      Object.assign(device!, {
        last_seen_at: nowIso,
        updated_at: nowIso,
        capabilities: structuredClone(args.p_capabilities),
      });
      Object.assign(instance!, {
        last_seen_at: nowIso,
        updated_at: nowIso,
      });
      writes.push(
        {
          table: 'widget_devices',
          values: {
            last_seen_at: nowIso,
            updated_at: nowIso,
            capabilities: structuredClone(args.p_capabilities),
          },
          filters: [{ op: 'eq', column: 'id', value: args.p_device_id }],
          matchedRowIds: [String(device!.id)],
        },
        {
          table: 'widget_instances',
          values: { last_seen_at: nowIso, updated_at: nowIso },
          filters: [{ op: 'eq', column: 'id', value: args.p_instance_id }],
          matchedRowIds: [String(instance!.id)],
        },
      );
      return { data: { status: 'matched' }, error: null };
    }
    return { data: null, error: { message: `unexpected rpc ${name}` } };
  });

  const client = {
    auth: { getUser: async () => ({ data: { user: { id: OWNER_ID } }, error: null }) },
    rpc,
    from: (table: string) => query(table),
  } as Record<string, unknown>;
  return { client, tables, writes, rpc };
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

function loadSummaryVersion(): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  new Function('require', 'exports', transpileChecked(SUMMARY_VERSION_PATH))(
    (specifier: string) => { throw new Error(`fixture: unexpected summary-version dependency ${specifier}`); },
    module.exports,
  );
  return module.exports;
}

function loadHandler(fake: ReturnType<typeof createFake>): Handler {
  const common = loadCommon(fake.client);
  const summaryVersion = loadSummaryVersion();
  let handler: Handler | undefined;
  const deno = {
    env: { get: readDenoEnv },
    serve: (callback: Handler) => { handler = callback; },
  };
  const dependency = (specifier: string): unknown => {
    if (specifier.includes('edge-sentry.ts')) {
      return {
        serveWithSentry: (_name: string, callback: Handler) => { handler = callback; },
        withSentryFailure: (response: Response) => response,
      };
    }
    if (specifier.includes('widget-common.ts')) return common;
    if (specifier.includes('summary-version.ts')) return summaryVersion;
    throw new Error(`fixture: unexpected handler dependency ${specifier}`);
  };
  new Function('Deno', 'require', 'exports', 'crypto', 'console', transpileChecked(HANDLER_PATH))(
    deno, dependency, { exports: {} }, webcrypto, silentConsole,
  );
  if (!handler) throw new Error('fixture: handler did not register');
  return handler;
}

function request(token = TOKEN): Request {
  return new Request('https://synthetic.invalid/functions/v1/widget-summary', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Origin: 'http://edge.test',
    },
    body: JSON.stringify({
      clientSchemaVersion: 1,
      clientVersion: '1.0.0',
      supportsPush: false,
      instanceId: INSTANCE_ID,
      hostInstanceId: HOST_ID,
      platform: 'android-widget',
    }),
  });
}

function rpcArgsFor(fake: ReturnType<typeof createFake>, name: string): Row | undefined {
  const call = fake.rpc.mock.calls.find(([calledName]) => calledName === name);
  return call?.[1] as Row | undefined;
}

describe('widget-summary binding fence HTTP boundary', () => {
  it('finalizes device and instance touches through one authorized atomic RPC', async () => {
    const fake = createFake();

    const response = await loadHandler(fake)(request());

    expect(response.status).toBe(200);
    expect(fake.tables.widget_devices[0].last_seen_at).not.toBe(INITIAL_SEEN_AT);
    expect(fake.tables.widget_instances[0].last_seen_at).not.toBe(INITIAL_SEEN_AT);

    const finalizeCalls = fake.rpc.mock.calls.filter(([name]) => name === 'finalize_widget_summary_binding');
    expect(finalizeCalls).toHaveLength(1);
    expect(finalizeCalls[0]?.[1]).toMatchObject({
      p_device_id: DEVICE_ID,
      p_user_id: OWNER_ID,
      p_platform: 'android-widget',
      p_installation_id: INSTALLATION_ID,
      p_secret_hash: sha256Hex(SECRET),
      p_token_hash: sha256Hex(TOKEN),
      p_require_null_token_hash: false,
      p_binding_generation: 1,
      p_capabilities: expect.objectContaining({
        existing: true,
        clientContext: expect.objectContaining({
          platform: 'android-widget',
          clientVersion: '1.0.0',
        }),
      }),
      p_instance_id: INSTANCE_ID,
      p_host_instance_id: HOST_ID,
    });

    expect(fake.writes.filter(write => write.table === 'widget_devices')).toEqual([
      expect.objectContaining({ matchedRowIds: [DEVICE_ID] }),
    ]);
    expect(fake.writes.filter(write => write.table === 'widget_instances')).toEqual([
      expect.objectContaining({ matchedRowIds: [INSTANCE_ID] }),
    ]);
  });

  it('rejects a device revoked during summary read without touching either row', async () => {
    const fake = createFake({
      duringSummaryRead: tables => {
        Object.assign(tables.widget_devices[0], {
          revoked_at: RACE_SEEN_AT,
        });
      },
    });

    const response = await loadHandler(fake)(request());
    const body = await response.json() as Row;

    expect(response.status).toBe(401);
    expect(body).toMatchObject({ code: 'BINDING_MISMATCH', trustState: 'auth-required' });
    expect(fake.tables.widget_devices[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.tables.widget_devices[0].capabilities).toEqual({ existing: true });
    expect(fake.tables.widget_instances[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.writes).toHaveLength(0);
  });

  it('rejects a device-only revocation that wins the lock race before atomic finalization', async () => {
    const fake = createFake({
      beforeFinalize: tables => {
        Object.assign(tables.widget_devices[0], {
          revoked_at: RACE_SEEN_AT,
          revoke_reason: 'user-revoke',
          expires_at: RACE_SEEN_AT,
          push_token: null,
          push_token_updated_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
        });
      },
    });

    const response = await loadHandler(fake)(request());
    const body = await response.json() as Row;

    expect(response.status).toBe(401);
    expect(body).toMatchObject({ code: 'BINDING_MISMATCH', trustState: 'auth-required' });
    expect(fake.tables.widget_devices[0]).toMatchObject({
      revoked_at: RACE_SEEN_AT,
      revoke_reason: 'user-revoke',
      expires_at: RACE_SEEN_AT,
    });
    expect(fake.tables.widget_instances[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.writes).toHaveLength(0);
  });

  it('rejects an atomic rotation that wins the lock race before finalization', async () => {
    const fake = createFake({
      beforeFinalize: tables => {
        Object.assign(tables.widget_devices[0], {
          token_hash: sha256Hex(ROTATED_TOKEN),
          secret_hash: sha256Hex(ROTATED_SECRET),
          binding_generation: 2,
          last_seen_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
          capabilities: { replacement: true },
        });
        Object.assign(tables.widget_instances[0], {
          binding_generation: 2,
          last_seen_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
        });
      },
    });

    const response = await loadHandler(fake)(request());

    expect(response.status).toBe(401);
    expect((await response.json() as Row).code).toBe('BINDING_MISMATCH');
    expect(fake.tables.widget_devices[0]).toMatchObject({
      binding_generation: 2,
      token_hash: sha256Hex(ROTATED_TOKEN),
      last_seen_at: RACE_SEEN_AT,
      capabilities: { replacement: true },
    });
    expect(fake.tables.widget_instances[0]).toMatchObject({
      binding_generation: 2,
      last_seen_at: RACE_SEEN_AT,
    });
    expect(fake.writes).toHaveLength(0);
  });

  it('rejects an atomic owner rebind that wins the lock race before finalization', async () => {
    const fake = createFake({
      beforeFinalize: tables => {
        Object.assign(tables.widget_devices[0], {
          user_id: OTHER_OWNER_ID,
          token_hash: sha256Hex(ROTATED_TOKEN),
          secret_hash: sha256Hex(ROTATED_SECRET),
          binding_generation: 2,
          last_seen_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
          capabilities: { rebound: true },
        });
        Object.assign(tables.widget_instances[0], {
          user_id: OTHER_OWNER_ID,
          binding_generation: 2,
          uninstalled_at: RACE_SEEN_AT,
          last_seen_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
        });
      },
    });

    const response = await loadHandler(fake)(request());

    expect(response.status).toBe(401);
    expect((await response.json() as Row).code).toBe('BINDING_MISMATCH');
    expect(fake.tables.widget_devices[0]).toMatchObject({
      user_id: OTHER_OWNER_ID,
      binding_generation: 2,
      capabilities: { rebound: true },
    });
    expect(fake.tables.widget_instances[0]).toMatchObject({
      user_id: OTHER_OWNER_ID,
      binding_generation: 2,
      uninstalled_at: RACE_SEEN_AT,
    });
    expect(fake.writes).toHaveLength(0);
  });

  it('rejects a rotated binding during summary read without mutating the replacement binding', async () => {
    const fake = createFake({
      duringSummaryRead: tables => {
        Object.assign(tables.widget_devices[0], {
          token_hash: sha256Hex(ROTATED_TOKEN),
          secret_hash: sha256Hex(ROTATED_SECRET),
          binding_generation: 2,
          last_seen_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
          capabilities: { replacement: true },
        });
        Object.assign(tables.widget_instances[0], {
          binding_generation: 2,
          last_seen_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
        });
      },
    });

    const response = await loadHandler(fake)(request());

    expect(response.status).toBe(401);
    expect((await response.json() as Row).code).toBe('BINDING_MISMATCH');
    expect(fake.tables.widget_devices[0]).toMatchObject({
      binding_generation: 2,
      token_hash: sha256Hex(ROTATED_TOKEN),
      last_seen_at: RACE_SEEN_AT,
      capabilities: { replacement: true },
    });
    expect(fake.tables.widget_instances[0].last_seen_at).toBe(RACE_SEEN_AT);
    expect(fake.writes).toHaveLength(0);
  });

  it('rejects an owner rebind during summary read without mutating the replacement owner row', async () => {
    const fake = createFake({
      duringSummaryRead: tables => {
        Object.assign(tables.widget_devices[0], {
          user_id: OTHER_OWNER_ID,
          token_hash: sha256Hex(ROTATED_TOKEN),
          secret_hash: sha256Hex(ROTATED_SECRET),
          binding_generation: 2,
          last_seen_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
          capabilities: { rebound: true },
        });
        Object.assign(tables.widget_instances[0], {
          user_id: OTHER_OWNER_ID,
          binding_generation: 2,
          last_seen_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
        });
      },
    });

    const response = await loadHandler(fake)(request());

    expect(response.status).toBe(401);
    expect((await response.json() as Row).code).toBe('BINDING_MISMATCH');
    expect(fake.tables.widget_devices[0]).toMatchObject({
      user_id: OTHER_OWNER_ID,
      binding_generation: 2,
      last_seen_at: RACE_SEEN_AT,
      capabilities: { rebound: true },
    });
    expect(fake.writes).toHaveLength(0);
  });

  it('rejects an instance uninstalled during summary read without partial device touch', async () => {
    const fake = createFake({
      duringSummaryRead: tables => {
        Object.assign(tables.widget_instances[0], {
          uninstalled_at: RACE_SEEN_AT,
          last_seen_at: RACE_SEEN_AT,
          updated_at: RACE_SEEN_AT,
        });
      },
    });

    const response = await loadHandler(fake)(request());

    expect(response.status).toBe(401);
    expect((await response.json() as Row).code).toBe('INSTANCE_BINDING_MISMATCH');
    expect(fake.tables.widget_devices[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.tables.widget_devices[0].capabilities).toEqual({ existing: true });
    expect(fake.tables.widget_instances[0].last_seen_at).toBe(RACE_SEEN_AT);
    expect(fake.writes).toHaveLength(0);
  });

  it('rejects a token that expires during summary read without touching either row', async () => {
    const fake = createFake({
      duringSummaryRead: tables => {
        Object.assign(tables.widget_devices[0], {
          expires_at: new Date(Date.now() - 1000).toISOString(),
        });
      },
    });

    const response = await loadHandler(fake)(request());

    expect(response.status).toBe(401);
    expect((await response.json() as Row).code).toBe('BINDING_MISMATCH');
    expect(fake.tables.widget_devices[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.tables.widget_instances[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.writes).toHaveLength(0);
  });

  it('requires null token_hash in the atomic finalizer for active legacy token bindings', async () => {
    const token = legacyToken();
    const fake = createFake({ tokenHash: null });

    const response = await loadHandler(fake)(request(token));

    expect(response.status).toBe(200);
    expect(rpcArgsFor(fake, 'finalize_widget_summary_binding')).toMatchObject({
      p_token_hash: null,
      p_require_null_token_hash: true,
      p_binding_generation: 1,
    });
  });

  it('rejects a legacy token when a replacement token_hash appears before finalization', async () => {
    const token = legacyToken();
    const fake = createFake({
      tokenHash: null,
      duringSummaryRead: tables => {
        Object.assign(tables.widget_devices[0], {
          token_hash: sha256Hex(ROTATED_TOKEN),
        });
      },
    });

    const response = await loadHandler(fake)(request(token));

    expect(response.status).toBe(401);
    expect((await response.json() as Row).code).toBe('BINDING_MISMATCH');
    expect(fake.tables.widget_devices[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.writes).toHaveLength(0);
  });

  it('preserves the disabled response and only touches the authorized device', async () => {
    const fake = createFake({ refreshDisabled: true });
    const response = await loadHandler(fake)(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'WIDGET_REFRESH_DISABLED' });
    expect(fake.writes.map(write => [write.table, write.matchedRowIds])).toEqual([['widget_devices', [DEVICE_ID]]]);
    expect(fake.rpc.mock.calls.some(([name]) => name === 'widget_summary_wave1')).toBe(false);
    expect(fake.rpc.mock.calls.some(([name]) => name === 'finalize_widget_summary_binding')).toBe(false);
  });

  it('guards the disabled device touch if its binding changed after admission', async () => {
    const fake = createFake({
      refreshDisabled: true,
      beforeDisabledTouch(tables) { tables.widget_devices[0].token_hash = sha256Hex(ROTATED_TOKEN); },
    });
    const response = await loadHandler(fake)(request());
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'BINDING_MISMATCH' });
    expect(fake.writes.flatMap(write => write.matchedRowIds)).toEqual([]);
    expect(fake.tables.widget_devices[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.tables.widget_instances[0].last_seen_at).toBe(INITIAL_SEEN_AT);
  });


  it('returns 503 without partial touches when atomic finalization fails', async () => {
    const fake = createFake({ finalizeError: 'synthetic finalizer outage' });

    const response = await loadHandler(fake)(request());

    expect(response.status).toBe(503);
    expect((await response.json() as Row).code).toBe('SUMMARY_TOUCH_FAILED');
    expect(fake.tables.widget_devices[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.tables.widget_instances[0].last_seen_at).toBe(INITIAL_SEEN_AT);
    expect(fake.writes).toHaveLength(0);
  });
});
const sandboxContainer = process.env['NANOFLOW_WIDGET_FINALIZE_SANDBOX_CONTAINER'];
const sandboxId = process.env['NANOFLOW_WIDGET_FINALIZE_SANDBOX_ID'];

describe.skipIf(!sandboxContainer && !sandboxId)('widget-summary against the real isolated PostgreSQL finalizer', () => {
  it.each([
    { state: 'matched', revoked: false, uninstalled: false, expected: 200, code: null },
    { state: 'device_mismatch', revoked: true, uninstalled: false, expected: 401, code: 'BINDING_MISMATCH' },
    { state: 'instance_mismatch', revoked: false, uninstalled: true, expected: 401, code: 'INSTANCE_BINDING_MISMATCH' },
  ])('settles $state in PostgreSQL before sending the Edge response', async fixture => {
    if (!sandboxContainer || !/^[a-f0-9]{64}$/.test(sandboxContainer) ||
        !sandboxId || !/^[a-f0-9-]{36}$/.test(sandboxId)) {
      throw new Error('An exact managed sandbox container and sandbox ID are required');
    }

    const docker = (args: string[], input?: string) => execFileSync('docker', ['--context', 'desktop-linux', ...args], {
      input, encoding: 'utf8', timeout: 10_000, windowsHide: true,
    }).trim();
    const inspection = JSON.parse(docker(['inspect', '--format', '{{json .}}', sandboxContainer]));
    expect(inspection.Id).toBe(sandboxContainer);
    expect(inspection.State.Running).toBe(true);
    expect(inspection.Config.Labels['codex.postgres-sandbox.managed']).toBe('true');
    expect(inspection.Config.Labels['codex.postgres-sandbox.id']).toBe(sandboxId);
    expect(inspection.HostConfig.NetworkMode).toBe('none');
    expect(inspection.HostConfig.RestartPolicy.Name).toBe('no');

    const finalizeInPostgres = vi.fn((args: Row): Row => {
      // Transfer request arguments as data. The sandbox only receives synthetic IDs and tokens.
      const data = Buffer.from(JSON.stringify(args), 'utf8').toString('hex');
      const result = docker([
        'exec', '-i', sandboxContainer, 'psql', '-X', '-h', '/tmp', '-U', 'postgres', '-d', 'sandbox',
        '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-f', '-',
      ], `
        BEGIN;
        SET LOCAL statement_timeout = '5s';
        INSERT INTO auth.users (id) VALUES ('${OWNER_ID}');
        INSERT INTO public.widget_devices (
          id, user_id, platform, installation_id, token_hash, secret_hash, capabilities,
          binding_generation, expires_at, revoked_at, last_seen_at, last_bound_user_hash
        ) VALUES (
          '${DEVICE_ID}', '${OWNER_ID}', 'android-widget', '${INSTALLATION_ID}', '${sha256Hex(TOKEN)}',
          '${sha256Hex(SECRET)}', '{"existing":true}', 1,
          now() + interval '1 hour', ${fixture.revoked ? 'now()' : 'NULL'}, '${INITIAL_SEEN_AT}', repeat('a', 64)
        );
        INSERT INTO public.widget_instances (
          id, device_id, user_id, platform, host_instance_id, size_bucket, binding_generation, last_seen_at, uninstalled_at
        ) VALUES (
          '${INSTANCE_ID}', '${DEVICE_ID}', '${OWNER_ID}', 'android-widget', '${HOST_ID}',
          '2x2', 1, '${INITIAL_SEEN_AT}', ${fixture.uninstalled ? 'now()' : 'NULL'}
        );
        SET LOCAL ROLE service_role;
        SELECT public.finalize_widget_summary_binding(
          p_device_id => a.p_device_id, p_user_id => a.p_user_id, p_platform => a.p_platform,
          p_installation_id => a.p_installation_id, p_secret_hash => a.p_secret_hash, p_token_hash => a.p_token_hash,
          p_require_null_token_hash => a.p_require_null_token_hash, p_binding_generation => a.p_binding_generation,
          p_capabilities => a.p_capabilities, p_instance_id => a.p_instance_id, p_host_instance_id => a.p_host_instance_id
        )
        FROM jsonb_to_record(convert_from(decode('${data}', 'hex'), 'UTF8')::jsonb) AS a(
          p_device_id uuid, p_user_id uuid, p_platform text, p_installation_id text, p_secret_hash text,
          p_token_hash text, p_require_null_token_hash boolean, p_binding_generation integer,
          p_capabilities jsonb, p_instance_id uuid, p_host_instance_id text
        );
        SELECT jsonb_build_object(
          'deviceTouched', d.last_seen_at > '${INITIAL_SEEN_AT}'::timestamptz,
          'instanceTouched', i.last_seen_at > '${INITIAL_SEEN_AT}'::timestamptz,
          'sameTouch', d.last_seen_at = i.last_seen_at,
          'capabilities', d.capabilities
        ) FROM public.widget_devices d JOIN public.widget_instances i ON i.device_id = d.id
        WHERE d.id = '${DEVICE_ID}' AND i.id = '${INSTANCE_ID}';
        ROLLBACK;
      `);
      const [rpc, readback] = result.split(/\r?\n/).map(line => JSON.parse(line));
      const matched = fixture.state === 'matched';
      expect(rpc).toEqual({ status: fixture.state });
      expect(readback).toEqual({
        deviceTouched: matched, instanceTouched: matched, sameTouch: true,
        capabilities: matched ? args.p_capabilities : { existing: true },
      });
      return rpc;
    });

    const response = await loadHandler(createFake({ finalizeInPostgres }))(request());
    expect(response.status).toBe(fixture.expected);
    expect(finalizeInPostgres).toHaveBeenCalledOnce();
    if (fixture.code) {
      const body = await response.json();
      expect(body.code).toBe(fixture.code);
      expect(body.focus?.active ?? false).toBe(false);
    }
  });
});
