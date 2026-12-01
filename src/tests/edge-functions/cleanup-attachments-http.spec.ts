import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as outbox from '../../../supabase/functions/cleanup-attachments/cleanup-outbox';

const ownerId = 'f93f4f49-a536-4646-987c-46312f068377';
const projectId = '494e5e63-0896-4d93-854d-0a6d34b2756a';
const taskId = '75931cf8-e474-45ce-b1d9-c88902e875db';
const attachmentId = '065139f1-6e60-48fe-a613-922bfe41a918';
const claimToken = '8f707843-5d6b-42fe-8dbb-9285131c7e51';
const objectPath = `${ownerId}/${projectId}/${taskId}/${attachmentId}.png`;
const bearer = 'synthetic-cleanup-maintenance-bearer';
const dispatchRef = `cleanup-dispatch-v1-${'a'.repeat(64)}`;

type Handler = (request: Request) => Promise<Response>;
type TestOptions = {
  tasks?: unknown[];
  outboxJobs?: boolean;
  storageFailure?: boolean;
  claimFailure?: boolean;
  checkpointFailure?: boolean;
  missingSecret?: boolean;
};

function createClient(options: TestOptions) {
  const checkpointInsert = vi.fn(async (_values: Record<string, unknown>) => ({ error: options.checkpointFailure
    ? { message: `synthetic checkpoint failure ${bearer} ${objectPath}` } : null }));
  const remove = vi.fn(async () => ({ error: options.storageFailure ? { message: 'synthetic storage failure' } : null }));
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'claim_attachment_cleanup_jobs') return {
      data: options.outboxJobs ? [{ bucket: 'attachments', object_path: objectPath, claim_token: claimToken, attempt_count: 0 }] : [],
      error: null,
    };
    if (name === 'claim_task_attachment_cleanup') return {
      data: !options.claimFailure,
      error: options.claimFailure ? { message: 'synthetic CAS failure' } : null,
    };
    if (name === 'retire_attachment_objects') {
      const objects = args['p_objects'] as Array<{ object_path: string; operation_id: string }>;
      return { data: {
        status: 'retired', ownerId: args['p_owner_id'],
        objects: objects.map(row => ({ path: row.object_path, operationId: row.operation_id, status: 'retired' })),
      }, error: null };
    }
    return { data: true, error: null };
  });
  return {
    rpc, remove, checkpointInsert,
    storage: { from: () => ({ remove }) },
    from: (table: string) => {
      const query: Record<string, unknown> = {
        limit: async () => ({ data: table === 'tasks' ? options.tasks ?? [] : [], error: null }),
      };
      for (const method of ['not', 'neq', 'gt', 'eq', 'order']) query[method] = () => query;
      return {
        select: () => query,
        insert: checkpointInsert,
      };
    },
  };
}

function loadHandler(options: TestOptions = {}) {
  const client = createClient(options);
  const sourcePath = process.env.NANOFLOW_CLEANUP_HTTP_TEST_SOURCE
    ?? path.join(process.cwd(), 'supabase/functions/cleanup-attachments/index.ts');
  const source = fs.readFileSync(sourcePath, 'utf8');
  let handler: Handler | undefined;
  const deno = {
    env: { get: (name: string) => ({
      CLEANUP_ATTACHMENTS_SECRET: options.missingSecret ? '' : bearer,
      SUPABASE_URL: 'https://synthetic.invalid',
      SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-placeholder',
    } as Record<string, string>)[name] },
    serve: (callback: Handler) => { handler = callback; },
  };
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() };
  const constructClient = vi.fn(() => client);
  const evaluate = new Function('require', 'Deno', 'crypto', 'exports', 'console', compiled);
  evaluate((name: string) => name.includes('supabase-js') ? { createClient: constructClient } : outbox,
    deno, webcrypto, {}, logger);
  if (!handler) throw new Error('cleanup Edge entry point did not register an HTTP handler');
  return { handler, client, logger, constructClient };
}

function request(headers: Record<string, string> = { Authorization: `Bearer ${bearer}` }) {
  return new Request('https://synthetic.invalid/functions/v1/cleanup-attachments', { method: 'POST', headers });
}

function expiredTask() {
  return {
    id: taskId, project_id: projectId, updated_at: '2026-11-30T00:00:00Z',
    attachments: [{ id: attachmentId, name: 'sample.png', deletedAt: '2020-01-01T00:00:00Z' }],
    projects: { owner_id: ownerId },
  };
}

describe('cleanup attachments HTTP outcome', () => {
  it('links an authenticated zero-work response, private checkpoint and final console event with the exact ref', async () => {
    const { handler, client, logger } = loadHandler();
    const response = await handler(request({ Authorization: `Bearer ${bearer}`, 'x-nanoflow-dispatch-ref': dispatchRef }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, dispatchRef, dispatchAttribution: 'attributed' });
    expect(client.checkpointInsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'attachment_cleanup', details: expect.objectContaining({ dispatchRef, dispatchAttribution: 'attributed', storageDeletedCount: 0 }),
    }));
    expect(logger.info).toHaveBeenCalledExactlyOnceWith('nanoflow_cleanup_checkpoint', expect.objectContaining({
      dispatchRef, dispatchAttribution: 'attributed', checkpointPersisted: true, status: 200,
    }));
    expect(JSON.stringify(client.rpc.mock.calls)).not.toContain(dispatchRef);
    expect(client.remove).not.toHaveBeenCalled();
  });
  it.each([undefined, 'untrusted-ref', `cleanup-dispatch-v1-${'a'.repeat(63)}`, `cleanup-dispatch-v1-${'a'.repeat(65)}`,
    `cleanup-dispatch-v1-${'A'.repeat(64)}`, `${dispatchRef},${dispatchRef}`])('keeps a missing or invalid diagnostic ref unattributed: %s', async header => {
    const { handler, client, logger } = loadHandler();
    const response = await handler(request({ Authorization: `Bearer ${bearer}`,
      ...(header === undefined ? {} : { 'x-nanoflow-dispatch-ref': header }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, dispatchRef: null, dispatchAttribution: 'unattributed' });
    expect(client.checkpointInsert).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ dispatchRef: null, dispatchAttribution: 'unattributed' }) }));
    expect(logger.info).toHaveBeenCalledWith('nanoflow_cleanup_checkpoint', expect.objectContaining({ dispatchRef: null, dispatchAttribution: 'unattributed' }));
    if (header !== undefined) {
      expect(JSON.stringify({ checkpoints: client.checkpointInsert.mock.calls, events: logger.info.mock.calls })).not.toContain(header);
    }
  });
  it('does not accept a diagnostic ref as authentication or inspect it before bearer verification', async () => {
    const { handler, client, logger, constructClient } = loadHandler();
    const req = request({ 'x-nanoflow-dispatch-ref': dispatchRef });
    const readHeader = vi.spyOn(req.headers, 'get');
    const response = await handler(req);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(readHeader).not.toHaveBeenCalledWith('x-nanoflow-dispatch-ref');
    expect(constructClient).not.toHaveBeenCalled();
    expect(client.checkpointInsert).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });
  it('keeps checkpoint failure at 503 with correlation and without echoing a secret or storage path', async () => {
    const { handler, logger } = loadHandler({ checkpointFailure: true });
    const response = await handler(request({ Authorization: `Bearer ${bearer}`, 'x-nanoflow-dispatch-ref': dispatchRef }));
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ success: false, checkpointPersisted: false, dispatchRef, dispatchAttribution: 'attributed' });
    expect(logger.info).toHaveBeenCalledWith('nanoflow_cleanup_checkpoint', expect.objectContaining({ dispatchRef, checkpointPersisted: false, status: 503 }));
    expect(JSON.stringify({ body, logs: logger.info.mock.calls })).not.toContain(bearer);
    expect(JSON.stringify({ body, logs: logger.info.mock.calls })).not.toContain(objectPath);
  });
  it('keeps partial work failure at 500 with the same ref and original outbox claim token', async () => {
    const { handler, client, logger } = loadHandler({ outboxJobs: true, storageFailure: true });
    const response = await handler(request({ Authorization: `Bearer ${bearer}`, 'x-nanoflow-dispatch-ref': dispatchRef }));
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ success: false, dispatchRef, dispatchAttribution: 'attributed' });
    expect(client.rpc).toHaveBeenCalledWith('fail_attachment_cleanup_job', expect.objectContaining({ p_claim_token: claimToken }));
    expect(JSON.stringify(client.rpc.mock.calls)).not.toContain(dispatchRef);
    expect(logger.info).toHaveBeenCalledWith('nanoflow_cleanup_checkpoint', expect.objectContaining({ dispatchRef, checkpointPersisted: true, status: 500 }));
  });
  it('rejects requests without the dedicated maintenance bearer before constructing a client', async () => {
    const { handler, client } = loadHandler();
    expect((await handler(request({}))).status).toBe(401);
    expect(client.rpc).not.toHaveBeenCalled();
  });
  it('returns 503 when maintenance authentication is not configured', async () => {
    const { handler } = loadHandler({ missingSecret: true });
    expect((await handler(request())).status).toBe(503);
  });
  it('returns an explicit successful no-op when no tasks or queued cleanup jobs exist', async () => {
    const { handler, client } = loadHandler();
    const response = await handler(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, storageDeletedCount: 0 });
    expect(client.remove).not.toHaveBeenCalled();
  });
  it('reports a failed Storage deletion as HTTP failure and retains it through the outbox retry acknowledgement', async () => {
    const { handler, client } = loadHandler({ outboxJobs: true, storageFailure: true });
    const response = await handler(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ success: false, storageDeletedCount: 0 });
    expect(client.rpc).toHaveBeenCalledWith('fail_attachment_cleanup_job', expect.objectContaining({ p_claim_token: claimToken }));
    expect(client.rpc.mock.calls.some(([name]) => name === 'complete_attachment_cleanup_job')).toBe(false);
  });
  it('reports a failed task CAS as HTTP failure and never deletes the referenced object', async () => {
    const { handler, client } = loadHandler({ tasks: [expiredTask()], claimFailure: true });
    const response = await handler(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ success: false, dbUpdatedCount: 0 });
    expect(client.remove).not.toHaveBeenCalled();
  });
  it('returns 503 for a missing durable checkpoint even after the cleanup scan completes', async () => {
    const { handler } = loadHandler({ checkpointFailure: true });
    const response = await handler(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ success: false, checkpointPersisted: false });
  });
});
