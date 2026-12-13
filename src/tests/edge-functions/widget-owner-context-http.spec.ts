import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const A = '10000000-0000-4000-8000-000000000001';
const B = '10000000-0000-4000-8000-000000000002';
const DEVICE = '20000000-0000-4000-8000-000000000001';
const INSTALL = '30000000-0000-4000-8000-000000000001';
const IA = '40000000-0000-4000-8000-000000000001';
const IB = '40000000-0000-4000-8000-000000000002';
const SECRET = 'synthetic-owner-context-secret';
type Row = Record<string, unknown>;
type Handler = (request: Request) => Promise<Response>;
async function sha256Hex(value: string): Promise<string> {
  const buffer = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(buffer)].map(v => v.toString(16).padStart(2, '0')).join('');
}

async function harness(options: { noDevice?: boolean; rows?: Row[]; failDevice?: boolean; failInstances?: boolean; bypassFilters?: boolean } = {}) {
  const rows = options.rows ?? [{ id: IA, device_id: DEVICE, user_id: A, host_instance_id: '42', revoked_at: '2026-01-01T00:00:00Z' },
    { id: IB, device_id: DEVICE, user_id: B, host_instance_id: '42', revoked_at: null }];
  const tables: Record<string, Row[]> = {
    widget_devices: options.noDevice ? [] : [{ id: DEVICE, installation_id: INSTALL, platform: 'android-widget', user_id: B, secret_hash: await sha256Hex(SECRET), binding_generation: 7 }],
    widget_instances: rows,
  };
  const before = JSON.stringify(tables);
  const queries: { table: string; select: string; filters: [string, unknown][]; limit: number | null }[] = [];
  const audit = { rateCalls: 0, businessWrites: 0, authUser: A as string | null };
  const client = { from: (table: string) => {
    if (!(table in tables)) throw new Error(`unexpected table ${table}`);
    const q = { table, select: '', filters: [] as [string, unknown][], limit: null as number | null };
    const execute = (single: boolean) => {
      queries.push(q);
      const error = table === 'widget_devices' ? options.failDevice : options.failInstances;
      const selected = options.bypassFilters && table === 'widget_instances' ? tables[table]
        : tables[table].filter(row => q.filters.every(([k, v]) => row[k] === v));
      return { data: single ? selected[0] ?? null : selected.slice(0, q.limit ?? undefined), error: error ? { message: 'private database failure' } : null };
    };
    const query = {
      select: (fields: string) => { q.select = fields; return query; },
      eq: (key: string, value: unknown) => { q.filters.push([key, value]); return query; },
      maybeSingle: async () => execute(true),
      limit: async (value: number) => { q.limit = value; return execute(false); },
      update: () => { audit.businessWrites++; throw new Error('business write forbidden'); },
      insert: () => { audit.businessWrites++; throw new Error('business write forbidden'); },
      upsert: () => { audit.businessWrites++; throw new Error('business write forbidden'); },
      delete: () => { audit.businessWrites++; throw new Error('business write forbidden'); },
    };
    return query;
  }, rpc: () => { audit.businessWrites++; throw new Error('binding RPC forbidden'); } };
  let handler: Handler | undefined;
  const common = {
    getCorsHeaders: () => ({ 'Access-Control-Allow-Origin': 'https://synthetic.invalid' }),
    withPrivateNoStoreHeaders: (headers: Row) => ({ ...headers, 'Cache-Control': 'private, no-store' }),
    jsonResponse: (body: unknown, headers: HeadersInit, status = 200) => new Response(JSON.stringify(body), { status, headers }),
    hasServiceRoleConfig: () => true,
    verifyJwtUser: async () => audit.authUser ? { userId: audit.authUser } : null,
    createServiceRoleClient: () => client,
    loadWidgetLimits: async () => ({ registerUserPerMinute: 10, registerIpPerMinute: 20, blockSeconds: 60 }),
    getClientIp: () => '127.0.0.1',
    sha256Hex,
    consumeWidgetRateLimit: async () => { audit.rateCalls++; return { allowed: true }; },
    readWidgetRequestJson: async (req: Request) => JSON.parse(await req.text()),
    isWidgetRequestBodyTooLargeError: () => false,
    hasWidgetTokenSigningKey: () => false,
    logWidgetEvent: () => undefined,
  };
  const cache = new Map<string, Record<string, unknown>>();
  const load = (relative: string): Record<string, unknown> => {
    if (cache.has(relative)) return cache.get(relative)!;
    const exports: Record<string, unknown> = {};
    cache.set(relative, exports);
    const source = fs.readFileSync(path.join(process.cwd(), relative), 'utf8');
    const js = ts.transpileModule(source, { fileName: relative, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    const dependency = (name: string) => {
      if (name.endsWith('widget-common.ts')) return common;
      if (name.endsWith('widget-owner-context.ts')) return load('supabase/functions/widget-register/widget-owner-context.ts');
      throw new Error(`unexpected dependency ${name}`);
    };
    new Function('Deno', 'require', 'exports', 'crypto', js)(
      { serve: (value: Handler) => { handler = value; } }, dependency, exports, webcrypto,
    );
    return exports;
  };
  load('supabase/functions/widget-register/index.ts');
  if (!handler) throw new Error('real handler was not registered');
  const invoke = async (body: unknown = {}, owner: string | null = A) => {
    audit.authUser = owner;
    const response = await handler!(new Request('https://synthetic.invalid/functions/v1/widget-register', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer synthetic' },
      body: JSON.stringify(body),
    }));
    return { status: response.status, headers: response.headers, body: await response.json() as Row };
  };
  const request = (patch: Row = {}) => ({ action: 'resolve-instance', platform: 'android-widget',
    deviceId: DEVICE, installationId: INSTALL, deviceSecret: SECRET,
    instance: { hostInstanceId: '42' }, ...patch });
  return { invoke, request, tables, before, queries, audit };
}

describe('widget register owner context: authenticated binding-read-only negotiation', () => {
  it('recovers A retired UUID while device currently belongs to B, without rotating or writing', async () => {
    const h = await harness();
    const result = await h.invoke(h.request({ ownerUserId: B }));
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ protocolVersion: 2, ownerUserId: A, deviceId: DEVICE, installationId: INSTALL, hostInstanceId: '42', instanceId: IA });
    expect(result.headers.get('Cache-Control')).toBe('private, no-store');
    expect(h.audit.businessWrites).toBe(0);
    expect(JSON.stringify(h.tables)).toBe(h.before);
    expect(h.queries[1]).toEqual({ table: 'widget_instances', select: 'id,user_id,device_id,host_instance_id',
      filters: [['device_id', DEVICE], ['user_id', A], ['host_instance_id', '42']], limit: 2 });
    expect(JSON.stringify(result.body)).not.toMatch(/secret|token|generation|revoked|binding/i);
  });
  it('returns only B identity when JWT owner is B', async () => {
    const h = await harness(); const r = await h.invoke(h.request(), B);
    expect(r.status).toBe(200); expect(r.body.instanceId).toBe(IB); expect(r.body.ownerUserId).toBe(B);
  });
  it('returns no instance for a new device and does not create a row or UUID', async () => {
    const h = await harness({ noDevice: true }); const r = await h.invoke(h.request());
    expect(r.status).toBe(200); expect(r.body.instanceId).toBeNull(); expect(h.queries).toHaveLength(1);
    expect(JSON.stringify(h.tables)).toBe(h.before); expect(h.audit.businessWrites).toBe(0);
  });
  it('rejects unauthenticated lookup before device reads', async () => {
    const h = await harness(); const r = await h.invoke(h.request(), null);
    expect(r.status).toBe(401); expect(h.queries).toHaveLength(0);
  });
  it.each([
    { deviceId: 'invalid' }, { installationId: 'invalid' }, { deviceSecret: 'short' },
    { instance: { hostInstanceId: '0' } }, { instance: { hostInstanceId: '2147483648' } },
    { instance: { hostInstanceId: '42 OR 1=1' } }, { instance: { hostInstanceId: '042' } },
  ])('rejects malformed negotiation before any device read %j', async patch => {
    const h = await harness(); const r = await h.invoke(h.request(patch));
    expect(r.status).toBe(400); expect(h.queries).toHaveLength(0); expect(h.audit.businessWrites).toBe(0);
  });
  it('rejects an incorrect device proof without querying owner history', async () => {
    const h = await harness(); const r = await h.invoke(h.request({ deviceSecret: SECRET + '-wrong' }));
    expect(r.status).toBe(401); expect(h.queries).toHaveLength(1); expect(h.audit.businessWrites).toBe(0);
  });
  it('rejects installation mismatch even when device currently belongs to another owner', async () => {
    const h = await harness(); const r = await h.invoke(h.request({ installationId: IA }));
    expect(r.status).toBe(409); expect(h.queries).toHaveLength(1);
  });
  it('fails closed on duplicate owner history rather than selecting the first row', async () => {
    const row = { id: IA, device_id: DEVICE, user_id: A, host_instance_id: '42' };
    const h = await harness({ rows: [row, { ...row, id: IB }] }); const r = await h.invoke(h.request());
    expect(r.status).toBe(409); expect(r.body.code).toBe('OWNER_INSTANCE_IDENTITY_AMBIGUOUS');
  });
  it('rejects an SDK row outside the requested owner scope', async () => {
    const h = await harness({ rows: [{ id: IB, device_id: DEVICE, user_id: B, host_instance_id: '42' }], bypassFilters: true });
    const r = await h.invoke(h.request()); expect(r.status).toBe(409);
  });
  it.each([{ failDevice: true }, { failInstances: true }])('lookup failure cannot fall through to registration %j', async options => {
    const h = await harness(options); const r = await h.invoke(h.request());
    expect(r.status).toBe(500); expect(h.audit.businessWrites).toBe(0);
    expect(JSON.stringify(r.body)).not.toContain('private database failure');
  });
  it('rejects a null JSON root rather than throwing through the handler', async () => {
    const h = await harness(); const r = await h.invoke(null); expect(r.status).toBe(400); expect(h.audit.businessWrites).toBe(0);
  });
});
