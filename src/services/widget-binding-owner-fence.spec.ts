// @vitest-environment node
// The real supabase-js auth client only persists a session under a Node-like
// environment; happy-dom makes setSession resolve with a null session and no
// request, which would silently weaken this suite.
import 'fake-indexeddb/auto';
import '@angular/compiler';
// The global test setup mocks @supabase/supabase-js wholesale; this suite must
// exercise the real client so the per-request bearer resolution is genuine.
vi.unmock('@supabase/supabase-js');
import { Injector, runInInjectionContext } from '@angular/core';
import { createClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoggerService } from './logger.service';
import { SupabaseClientService } from './supabase-client.service';
import {
  WidgetBindingOutboxStore,
  type WidgetBindingOutboxOperation,
} from './widget-binding-outbox.store';
import { WidgetBindingService } from './widget-binding.service';

/**
 * Owner-identity boundary for queued widget revoke-all commands.
 *
 * The chain exercised here is the real product chain:
 *   WidgetBindingService -> WidgetBindingOutboxStore (real IndexedDB)
 *   -> @supabase/supabase-js functions.invoke -> per-request session bearer.
 * Only the HTTP transport is a recorder.
 */

const DB_NAME = 'spec-widget-binding-owner-fence';
const STORE = 'operations';

type RecorderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function b64url(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fakeJwt(userId: string, nonce: string): string {
  const now = Math.floor(Date.now() / 1000);
  return b64url({ alg: 'HS256', typ: 'JWT' }) + '.' + b64url({
    sub: userId,
    role: 'authenticated',
    aud: 'authenticated',
    iat: now - 60,
    exp: now + 3600,
    email: userId + '@example.test',
    jti: nonce,
  }) + '.c2lnbmF0dXJl';
}


function jwtSub(token: string | null): string | null {
  if (!token) return null;
  const raw = token.replace(/^Bearer\s+/i, '').split('.')[1];
  if (!raw) return null;
  try {
    const json = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const parsed = JSON.parse(json) as { sub?: string };
    return parsed.sub ?? null;
  } catch {
    return null;
  }
}

interface Captured {
  url: string;
  authorization: string | null;
  body: string;
}

interface Recorder {
  captured: Captured[];
  fetchImpl: ReturnType<typeof vi.fn>;
  state: { offline: boolean; currentUserId: string | null; failFunctionStatus: number | null };
}

function createRecorder(): Recorder {
  const captured: Captured[] = [];
  const state: Recorder['state'] = { offline: false, currentUserId: null, failFunctionStatus: null };

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers ?? {});
    const authorization = headers.get('authorization');
    const body = typeof init?.body === 'string' ? init.body : '';

    if (/\/auth\/v1\/user/.test(url)) {
      if (state.offline) throw new TypeError('Failed to fetch');
      // GoTrue validates the caller by returning the user for the presented token.
      const uid = jwtSub(authorization) ?? state.currentUserId ?? 'unknown';
      state.currentUserId = uid;
      return new Response(JSON.stringify({
        id: uid,
        aud: 'authenticated',
        role: 'authenticated',
        email: uid + '@example.test',
        email_confirmed_at: new Date().toISOString(),
        phone: '',
        app_metadata: { provider: 'email', providers: ['email'] },
        user_metadata: {},
        identities: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (state.offline) throw new TypeError('Failed to fetch');

    captured.push({ url, authorization, body });
    if (state.failFunctionStatus !== null) {
      return new Response(JSON.stringify({ error: 'boom', code: 'BOOM' }), {
        status: state.failFunctionStatus,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ revokedCount: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  return { captured, fetchImpl, state };
}

function createClientWithRecorder(fetchImpl: unknown) {
  return createClient('https://spec.supabase.co', 'sb_publishable_spec', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: fetchImpl as typeof fetch },
  });
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE, { keyPath: 'operationId' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function buildService(client: unknown, outbox: WidgetBindingOutboxStore): WidgetBindingService {
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const injector = Injector.create({
    providers: [
      { provide: WidgetBindingService, useClass: WidgetBindingService },
      { provide: LoggerService, useValue: { category: () => logger } },
      { provide: SupabaseClientService, useValue: { isConfigured: true, clientAsync: async () => client } },
      { provide: WidgetBindingOutboxStore, useValue: outbox },
    ],
  });
  return runInInjectionContext(injector, () => injector.get(WidgetBindingService));
}

const opened: IDBDatabase[] = [];

async function freshOutbox(): Promise<WidgetBindingOutboxStore> {
  const db = await openDb();
  opened.push(db);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return new WidgetBindingOutboxStore({
    dbProvider: () => Promise.resolve(db),
    storeName: STORE,
  });
}

afterEach(() => {
  while (opened.length > 0) opened.pop()!.close();
  vi.restoreAllMocks();
});

describe('widget binding revoke-all owner identity boundary', () => {
  it('A offline enqueue then B flush sends ZERO HTTP and never revokes B binding', async () => {
    const { captured, fetchImpl, state } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const outbox = await freshOutbox();
    const service = buildService(client, outbox);

    const tokenA = fakeJwt('owner-a', 'session-a');
    expect((await client.auth.setSession({ access_token: tokenA, refresh_token: 'ra' })).error).toBeNull();

    state.offline = true;
    const revokeA = await service.revokeAllBindings();
    state.offline = false;
    expect(revokeA.ok).toBe(true);
    if (!revokeA.ok) throw new Error('unreachable');
    // Persisted, but NOT remotely revoked.
    expect(revokeA.value.syncStatus).toBe('queued');
    expect(revokeA.value.remoteRevoked).toBe(false);

    await client.auth.signOut({ scope: 'local' });
    const tokenB = fakeJwt('owner-b', 'session-b');
    expect((await client.auth.setSession({ access_token: tokenB, refresh_token: 'rb' })).error).toBeNull();

    captured.length = 0;
    const flush = await service.flushPendingRevokeAllBindings();
    // ZERO HTTP: the queued A command must not be sent under B's session.
    expect(captured).toHaveLength(0);
    expect(flush.ok).toBe(true);

    // The command is preserved, not deleted, and marked non-executing.
    const pending = await outbox.readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].type).toBe('revoke-all');
    expect(pending[0].reconciliation?.reason).toBe('owner-mismatch');
    // The offline enqueue path made one real (failing) attempt, so the bounded
    // retry counter advanced exactly once; quarantining must not reset it.
    expect(pending[0].attemptCount).toBe(1);
  });

  it('same owner, same session fence resumes and retries', async () => {
    const { captured, fetchImpl, state } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const outbox = await freshOutbox();
    const service = buildService(client, outbox);

    const tokenA = fakeJwt('owner-a', 'session-a');
    await client.auth.setSession({ access_token: tokenA, refresh_token: 'ra' });

    state.offline = true;
    const first = await service.revokeAllBindings();
    state.offline = false;
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('unreachable');
    expect(first.value.remoteRevoked).toBe(false);
    expect(await outbox.readPending()).toHaveLength(1);

    captured.length = 0;
    const flush = await service.flushPendingRevokeAllBindings();
    expect(captured).toHaveLength(1);
    expect(captured[0].authorization).toBe('Bearer ' + tokenA);
    expect(flush.ok).toBe(true);
    if (!flush.ok) throw new Error('unreachable');
    expect(flush.value.remoteRevoked).toBe(true);
    expect(flush.value.revokedCount).toBe(1);
    expect(await outbox.readPending()).toHaveLength(0);
  });

  it('same owner but a NEW login session is non-executing (old exit intent must not revoke new binding)', async () => {
    const { captured, fetchImpl, state } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const outbox = await freshOutbox();
    const service = buildService(client, outbox);

    const tokenA1 = fakeJwt('owner-a', 'session-a1');
    await client.auth.setSession({ access_token: tokenA1, refresh_token: 'r1' });
    state.offline = true;
    const queued = await service.revokeAllBindings();
    state.offline = false;
    expect(queued.ok).toBe(true);

    // Same user signs out and signs back in -> new session, new token.
    await client.auth.signOut({ scope: 'local' });
    const tokenA2 = fakeJwt('owner-a', 'session-a2');
    await client.auth.setSession({ access_token: tokenA2, refresh_token: 'r2' });

    captured.length = 0;
    const flush = await service.flushPendingRevokeAllBindings();
    expect(captured).toHaveLength(0);
    expect(flush.ok).toBe(true);
    if (!flush.ok) throw new Error('unreachable');
    expect(flush.value.remoteRevoked).toBe(false);

    const pending = await outbox.readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].reconciliation?.reason).toBe('session-fence-mismatch');
  });

  it('legacy command with no owner metadata is quarantined, not executed or rewritten', async () => {
    const { captured, fetchImpl } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const outbox = await freshOutbox();
    const service = buildService(client, outbox);

    const legacy: WidgetBindingOutboxOperation = {
      operationId: 'legacy-op-0001',
      type: 'revoke-all',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      attemptCount: 3,
    };
    await outbox.put(legacy);

    await client.auth.setSession({ access_token: fakeJwt('owner-a', 's'), refresh_token: 'r' });

    captured.length = 0;
    const flush = await service.flushPendingRevokeAllBindings();
    expect(captured).toHaveLength(0);
    expect(flush.ok).toBe(true);

    const pending = await outbox.readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].operationId).toBe('legacy-op-0001');
    expect(pending[0].createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(pending[0].attemptCount).toBe(3);
    expect(pending[0].reconciliation?.reason).toBe('legacy-owner-unknown');
  });

  it('owner change during invoke preserves the command instead of acking it', async () => {
    const { captured, fetchImpl, state } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const outbox = await freshOutbox();
    const service = buildService(client, outbox);

    const tokenA = fakeJwt('owner-a', 'session-a');
    await client.auth.setSession({ access_token: tokenA, refresh_token: 'ra' });
    state.offline = true;
    await service.revokeAllBindings();
    state.offline = false;
    expect(await outbox.readPending()).toHaveLength(1);

    // Flip the session mid-invoke: B takes over while A's request is in flight.
    const originalFetch = fetchImpl.getMockImplementation()! as RecorderFetch;
    let flipped = false;
    state.currentUserId = 'owner-a';
    fetchImpl.mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      if (/\/functions\/v1\/widget-register/.test(url) && !flipped) {
        flipped = true;
        await client.auth.signOut({ scope: 'local' });
        await client.auth.setSession({
          access_token: fakeJwt('owner-b', 'session-b'),
          refresh_token: 'rb',
        });
      }
      return originalFetch(input, init);
    });

    captured.length = 0;
    const flush = await service.flushPendingRevokeAllBindings();
    expect(flush.ok).toBe(true);
    if (!flush.ok) throw new Error('unreachable');

    const pending = await outbox.readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].reconciliation?.reason).toBe('owner-changed-during-invoke');
    // The command was NOT acked (still present) even though one remote call ran.
    expect(pending[0].remoteRevokedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('pins the captured owner token when the session changes inside the transport getSession', async () => {
    const { captured, fetchImpl, state } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const outbox = await freshOutbox();
    const service = buildService(client, outbox);

    const tokenA = fakeJwt('owner-a', 'session-a');
    await client.auth.setSession({ access_token: tokenA, refresh_token: 'ra' });
    state.offline = true;
    await service.revokeAllBindings();
    state.offline = false;
    expect(await outbox.readPending()).toHaveLength(1);

    // Hold the *transport's* getSession call after the precheck already passed.
    // The request must be dispatched with the captured A token even though the
    // live session becomes B before the header is built.
    const originalGetSession = client.auth.getSession.bind(client.auth);
    let getSessionCalls = 0;
    let transportEntered = false;
    type SessionResult = Awaited<ReturnType<typeof originalGetSession>>;
    let releaseTransport!: (value: SessionResult) => void;
    const transportDeferred = new Promise<SessionResult>(resolve => { releaseTransport = resolve; });
    vi.spyOn(client.auth, 'getSession').mockImplementation(async () => {
      getSessionCalls += 1;
      if (getSessionCalls === 1) return originalGetSession();
      if (getSessionCalls === 2) {
        transportEntered = true;
        return transportDeferred;
      }
      return originalGetSession();
    });

    captured.length = 0;
    const flushing = service.flushPendingRevokeAllBindings();
    for (let i = 0; i < 200 && !transportEntered; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(transportEntered).toBe(true);

    await client.auth.signOut({ scope: 'local' });
    await client.auth.setSession({
      access_token: fakeJwt('owner-b', 'session-b'),
      refresh_token: 'rb',
    });
    // Hand the transport B's session; only the pinned invoke header may win.
    releaseTransport(await originalGetSession());

    const flush = await flushing;
    expect(flush.ok).toBe(true);
    if (!flush.ok) throw new Error('unreachable');

    // Exactly one request ran, and it carried A — B's token never hit the wire.
    const widgetCalls = captured.filter(request => request.url.includes('/functions/v1/widget-register'));
    expect(widgetCalls).toHaveLength(1);
    expect(jwtSub(widgetCalls[0].authorization)).toBe('owner-a');
    // No request of any kind may carry B's token.
    expect(captured.some(request => jwtSub(request.authorization) === 'owner-b')).toBe(false);
    expect(JSON.parse(widgetCalls[0].body)).toEqual({
      action: 'revoke-all',
      operationId: expect.any(String),
    });

    const pending = await outbox.readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].reconciliation?.reason).toBe('owner-changed-during-invoke');
    expect(pending[0].remoteRevokedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
  it('does not report remoteRevoked when the pinned call fails and the owner changed', async () => {
    const { fetchImpl, state } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const outbox = await freshOutbox();
    const service = buildService(client, outbox);

    await client.auth.setSession({ access_token: fakeJwt('owner-a', 'session-a'), refresh_token: 'ra' });
    state.offline = true;
    await service.revokeAllBindings();
    state.offline = false;

    const originalFetch = fetchImpl.getMockImplementation()! as RecorderFetch;
    fetchImpl.mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      if (/\/functions\/v1\/widget-register/.test(url)) {
        // Account flips while the failing request is in flight.
        await client.auth.signOut({ scope: 'local' });
        await client.auth.setSession({
          access_token: fakeJwt('owner-b', 'session-b'),
          refresh_token: 'rb',
        });
        // Network-level failure keeps this test on the remoteRevoked contract.
        // (Message extraction from a real FunctionsHttpError Response is a
        // separate, pre-existing concern outside this write set.)
        throw new TypeError('Failed to fetch');
      }
      return originalFetch(input, init);
    });

    const flush = await service.flushPendingRevokeAllBindings();
    expect(flush.ok).toBe(true);
    if (!flush.ok) throw new Error('unreachable');
    // Nothing remotely succeeded, so remoteRevoked must stay false.
    expect(flush.value.remoteRevoked).toBe(false);
    expect(flush.value.reconciledCount).toBe(1);
    const pending = await outbox.readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].reconciliation?.reason).toBe('owner-changed-during-invoke');
    expect(pending[0].remoteRevokedAt).toBeUndefined();
  });
  it('survives IndexedDB restart and keeps the original command exportable', async () => {
    const { fetchImpl, state } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const firstOutbox = await freshOutbox();
    const service = buildService(client, firstOutbox);

    await client.auth.setSession({ access_token: fakeJwt('owner-a', 'session-a'), refresh_token: 'ra' });
    state.offline = true;
    const queued = await service.revokeAllBindings();
    state.offline = false;
    expect(queued.ok).toBe(true);
    if (!queued.ok) throw new Error('unreachable');
    const operationId = queued.value.operationId!;
    const before = (await firstOutbox.readPending())[0];

    // Close and reopen: simulates a browser restart with the same IndexedDB.
    opened.pop()!.close();
    const reopened = await freshOutboxWithoutClear();
    const after = (await reopened.readPending())[0];

    expect(after.operationId).toBe(operationId);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.ownerUserId).toBe('owner-a');
    expect(after.identityFence).toMatch(/^[a-f0-9]{64}$/);
    // Exportable inspect metadata never contains a raw JWT.
    expect(JSON.stringify(after)).not.toContain('eyJ');
  });

  it('distinguishes persisted acceptance from remote revocation in the result contract', async () => {
    const { fetchImpl, state } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const outbox = await freshOutbox();
    const service = buildService(client, outbox);
    await client.auth.setSession({ access_token: fakeJwt('owner-a', 's'), refresh_token: 'r' });

    state.offline = true;
    const offline = await service.revokeAllBindings();
    state.offline = false;
    expect(offline.ok).toBe(true);
    if (!offline.ok) throw new Error('unreachable');
    expect(offline.value).toMatchObject({ syncStatus: 'queued', remoteRevoked: false });

    const flush = await service.flushPendingRevokeAllBindings();
    expect(flush.ok).toBe(true);
    if (!flush.ok) throw new Error('unreachable');
    expect(flush.value.remoteRevoked).toBe(true);
  });
});

async function freshOutboxWithoutClear(): Promise<WidgetBindingOutboxStore> {
  const db = await openDb();
  opened.push(db);
  return new WidgetBindingOutboxStore({
    dbProvider: () => Promise.resolve(db),
    storeName: STORE,
  });
}
