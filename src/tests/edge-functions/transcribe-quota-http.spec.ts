import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const ownerId = '90c00200-0000-4000-8000-000000000001';
const usageId = '90c00200-0000-4000-8000-000000000002';
type Handler = (request: Request) => Promise<Response>;
type Options = {
  quota?: unknown;
  quotaError?: boolean;
  missingGroqKey?: boolean;
  invalidUser?: boolean;
  upstreamStatus?: number;
  upstreamError?: Error;
};

function loadHandler(options: Options = {}) {
  const sourcePath = process.env.NANOFLOW_TRANSCRIBE_QUOTA_TEST_SOURCE
    ?? path.join(process.cwd(), 'supabase/functions/transcribe/index.ts');
  const source = fs.readFileSync(sourcePath, 'utf8');
  const rpc = vi.fn(async (name: string) => name === 'consume_transcription_quota'
    ? { data: options.quota ?? { allowed: true, usage_count: 1, usage_id: usageId },
      error: options.quotaError ? { message: 'synthetic quota unavailable' } : null }
    : { data: { released: true, deleted_count: 1 }, error: null });
  const getUser = vi.fn(async () => ({ data: { user: options.invalidUser ? null : { id: ownerId } },
    error: options.invalidUser ? { message: 'synthetic rejected JWT' } : null }));
  const from = vi.fn(() => { throw new Error('quota check must use the atomic RPC, never table count/write'); });
  const trace = vi.fn(async () => {
    if (options.upstreamError) throw options.upstreamError;
    return new Response(JSON.stringify(options.upstreamStatus ? { error: 'synthetic upstream failure' }
      : { text: 'synthetic transcription', duration: 1, language: 'zh' }), { status: options.upstreamStatus ?? 200 });
  });
  let handler: Handler | undefined;
  const serve = (callback: Handler) => { handler = callback; };
  const deno = { env: { get: (name: string) => ({
    SUPABASE_URL: 'https://synthetic.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-placeholder',
    GROQ_API_KEY: options.missingGroqKey ? '' : 'synthetic-groq-placeholder',
  } as Record<string, string>)[name] } };
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependency = (name: string) => name.includes('supabase-js')
    ? { createClient: () => ({ auth: { getUser }, rpc, from }) }
    : name.includes('langfuse') ? { traceGroqTranscription: trace } : { serve };
  new Function('require', 'Deno', 'exports', 'fetch', compiled)(dependency, deno, {}, trace);
  if (!handler) throw new Error('transcribe entry point did not register an HTTP handler');
  return { handler, rpc, getUser, from, trace };
}

function request(auth = true, includeFile = true) {
  const form = new FormData();
  if (includeFile) form.append('file', new File(['synthetic-audio'], 'synthetic.webm', { type: 'audio/webm' }));
  return new Request('https://synthetic.invalid/transcribe', { method: 'POST', body: form,
    headers: auth ? { Authorization: 'Bearer synthetic-user-jwt' } : {} });
}

describe('transcribe handler atomic quota boundary', () => {
  it('binds the 50/day reservation to the authenticated owner before transcription', async () => {
    const { handler, rpc, getUser, trace, from } = loadHandler();
    const response = await handler(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: 'synthetic transcription' });
    expect(getUser).toHaveBeenCalledWith('synthetic-user-jwt');
    expect(rpc).toHaveBeenCalledWith('consume_transcription_quota', expect.objectContaining({
      p_user_id: ownerId, p_daily_limit: 50, p_usage_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    }));
    expect(rpc).not.toHaveBeenCalledWith('release_transcription_quota', expect.anything());
    expect(trace).toHaveBeenCalledOnce();
    expect(from).not.toHaveBeenCalled();
  });

  it('refuses quota errors before an upstream request', async () => {
    const { handler, rpc, trace } = loadHandler({ quotaError: true });
    const response = await handler(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'QUOTA_UNAVAILABLE', retryable: true });
    expect(trace).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('denies an exhausted daily quota without calling or refunding the upstream service', async () => {
    const { handler, rpc, trace } = loadHandler({ quota: { allowed: false, usage_count: 50, reason: 'quota_exceeded' } });
    const response = await handler(request());
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect(trace).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it.each([
    { missingGroqKey: true },
    { upstreamStatus: 429 },
    { upstreamStatus: 500 },
    { upstreamError: new Error('synthetic unavailable') },
    { upstreamError: new DOMException('synthetic abort', 'AbortError') },
  ])('refunds the exact reservation/owner after a post-reservation failure: %j', async options => {
    const { handler, rpc } = loadHandler(options);
    const response = await handler(request());
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(rpc).toHaveBeenCalledWith('release_transcription_quota', { p_usage_id: usageId, p_user_id: ownerId });
    expect(rpc.mock.calls.filter(call => call[0] === 'release_transcription_quota')).toHaveLength(1);
  });

  it.each([
    { auth: false, includeFile: true, invalidUser: false },
    { auth: true, includeFile: false, invalidUser: false },
    { auth: true, includeFile: true, invalidUser: true },
  ])('does not consume quota before request and identity checks: %j', async options => {
    const { handler, rpc, trace } = loadHandler(options);
    const response = await handler(request(options.auth, options.includeFile));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(rpc).not.toHaveBeenCalled();
    expect(trace).not.toHaveBeenCalled();
  });

  it.each([
    { allowed: true },
    { allowed: true, usage_count: 1, usage_id: null },
    { allowed: true, usage_count: -1, usage_id: usageId },
    { allowed: true, usage_count: 51, usage_id: usageId },
    { allowed: true, usage_count: 1, usage_id: 'not-a-reservation-uuid' },
  ])('holds malformed reservation proof before spending upstream quota: %j', async quota => {
    const { handler, trace } = loadHandler({ quota });
    const response = await handler(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'QUOTA_UNAVAILABLE' });
    expect(trace).not.toHaveBeenCalled();
  });
});
