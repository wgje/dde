// @vitest-environment node
// Real supabase-js client + real transport resolution. happy-dom makes
// setSession resolve without a session, and the global test setup mocks
// @supabase/supabase-js wholesale, so both overrides are required here.
import 'fake-indexeddb/auto';
import '@angular/compiler';
vi.unmock('@supabase/supabase-js');

import { Injector, runInInjectionContext, signal } from '@angular/core';
import { createClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SupabaseClientService } from './supabase-client.service';
import { WidgetBindingOutboxStore } from './widget-binding-outbox.store';
import { WidgetBindingService } from './widget-binding.service';

/**
 * registerDevice must be owner-bound even though supabase-js resolves the
 * bearer asynchronously inside its fetch wrapper.
 *
 * Two distinct races are covered:
 *  1. the account changes before the service captures its identity -> refuse
 *     to dispatch at all (zero widget HTTP);
 *  2. the account changes after dispatch starts, at the transport's own
 *     getSession -> the request is sealed with the captured A token and B's
 *     bootstrap result is never surfaced to the A caller.
 */

function b64url(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fakeJwt(userId: string, nonce: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({
    sub: userId, role: 'authenticated', aud: 'authenticated',
    iat: now - 60, exp: now + 3600, email: `${userId}@example.test`, jti: nonce,
  })}.c2lnbmF0dXJl`;
}

function jwtSub(token: string | null): string | null {
  if (!token) return null;
  const raw = token.replace(/^Bearer\s+/i, '').split('.')[1];
  if (!raw) return null;
  try {
    return (JSON.parse(Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { sub?: string }).sub ?? null;
  } catch {
    return null;
  }
}

interface Captured { url: string; authorization: string | null; body: string }

type RecorderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function createRecorder() {
  const captured: Captured[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers ?? {});
    const authorization = headers.get('authorization');
    const body = typeof init?.body === 'string' ? init.body : '';

    if (/\/auth\/v1\/user/.test(url)) {
      const uid = jwtSub(authorization) ?? 'unknown';
      return new Response(JSON.stringify({
        id: uid, aud: 'authenticated', role: 'authenticated', email: `${uid}@example.test`,
        email_confirmed_at: new Date().toISOString(), phone: '', app_metadata: {}, user_metadata: {},
        identities: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    captured.push({ url, authorization, body });
    if (url.includes('/functions/v1/widget-register')) {
      return new Response(JSON.stringify({
        deviceId: 'dev-1', bindingGeneration: 7, expiresAt: '2030-01-01T00:00:00.000Z',
        widgetToken: 'wt-1', instance: null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return { captured, fetchImpl };
}

function createClientWithRecorder(fetchImpl: unknown) {
  return createClient('https://supabase.invalid', 'sb_publishable_spec', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: fetchImpl as typeof fetch },
  });
}

function buildService(client: unknown, currentUserId: string | null): WidgetBindingService {
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const outbox = {
    readPending: vi.fn(async () => []),
    enqueueRevokeAll: vi.fn(),
    put: vi.fn(),
    markAttempt: vi.fn(),
    markReconciliation: vi.fn(),
    delete: vi.fn(),
  } as unknown as WidgetBindingOutboxStore;
  const injector = Injector.create({
    providers: [
      { provide: WidgetBindingService, useClass: WidgetBindingService },
      { provide: LoggerService, useValue: { category: () => logger } },
      { provide: SupabaseClientService, useValue: { isConfigured: true, clientAsync: async () => client } },
      { provide: WidgetBindingOutboxStore, useValue: outbox },
      // The app-level owner snapshot is independent of the async SDK session.
      { provide: AuthService, useValue: { currentUserId: () => currentUserId } },
    ],
  });
  return runInInjectionContext(injector, () => injector.get(WidgetBindingService));
}

const REGISTER_PARAMS = {
  deviceId: 'dev-1',
  installationId: 'install-1',
  deviceSecret: 'secret-1',
  platform: 'android-widget',
};

const opened: IDBDatabase[] = [];

afterEach(() => {
  while (opened.length > 0) opened.pop()!.close();
  vi.restoreAllMocks();
});

describe('registerDevice owner fence', () => {
  it('refuses to dispatch when the account changed before identity capture', async () => {
    const { captured, fetchImpl } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    // App still thinks A owns this screen, but the SDK session is already B.
    const service = buildService(client, 'owner-a');

    await client.auth.setSession({ access_token: fakeJwt('owner-b', 'sess-b'), refresh_token: 'rb' });

    const result = await service.registerDevice(REGISTER_PARAMS);

    expect(result.ok).toBe(false);
    expect(captured.filter(c => c.url.includes('/functions/v1/widget-register'))).toHaveLength(0);
  });

  it('seals the captured A token when the session turns into B at transport resolution', async () => {
    const { captured, fetchImpl } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const service = buildService(client, 'owner-a');

    await client.auth.setSession({ access_token: fakeJwt('owner-a', 'sess-a'), refresh_token: 'ra' });

    // swap on the *second* getSession: the first is the service's own capture,
    // the second is supabase-js resolving the bearer inside its fetch wrapper.
    const originalGetSession = client.auth.getSession.bind(client.auth);
    let calls = 0;
    let transportEntered = false;
    type SessionResult = Awaited<ReturnType<typeof originalGetSession>>;
    let releaseTransport!: (value: SessionResult) => void;
    const transportDeferred = new Promise<SessionResult>(resolve => { releaseTransport = resolve; });
    vi.spyOn(client.auth, 'getSession').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return originalGetSession();
      if (calls === 2) {
        transportEntered = true;
        return transportDeferred;
      }
      return originalGetSession();
    });

    const registering = service.registerDevice(REGISTER_PARAMS);
    for (let i = 0; i < 200 && !transportEntered; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(transportEntered).toBe(true);

    await client.auth.signOut({ scope: 'local' });
    await client.auth.setSession({ access_token: fakeJwt('owner-b', 'sess-b'), refresh_token: 'rb' });
    releaseTransport(await originalGetSession());

    const result = await registering;

    const widgetCalls = captured.filter(c => c.url.includes('/functions/v1/widget-register'));
    expect(widgetCalls).toHaveLength(1);
    expect(jwtSub(widgetCalls[0].authorization)).toBe('owner-a');
    expect(captured.some(c => jwtSub(c.authorization) === 'owner-b')).toBe(false);
    // The B result must not be handed back to the A request.
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('wt-1');
  });

  it('rejects a B bootstrap result when the app owner changes mid-call (completeAndroidBootstrap wrapper)', async () => {
    const { captured, fetchImpl } = createRecorder();
    const client = createClientWithRecorder(fetchImpl);
    const owner = signal<string | null>('owner-a');
    const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const outbox = {
      readPending: vi.fn(async () => []),
      enqueueRevokeAll: vi.fn(),
      put: vi.fn(),
      markAttempt: vi.fn(),
      markReconciliation: vi.fn(),
      delete: vi.fn(),
    } as unknown as WidgetBindingOutboxStore;
    const injector = Injector.create({
      providers: [
        { provide: WidgetBindingService, useClass: WidgetBindingService },
        { provide: LoggerService, useValue: { category: () => logger } },
        { provide: SupabaseClientService, useValue: { isConfigured: true, clientAsync: async () => client } },
        { provide: WidgetBindingOutboxStore, useValue: outbox },
        { provide: AuthService, useValue: { currentUserId: () => owner() } },
      ],
    });
    const service = runInInjectionContext(injector, () => injector.get(WidgetBindingService));

    await client.auth.setSession({ access_token: fakeJwt('owner-a', 'sess-a'), refresh_token: 'ra' });

    const originalFetch = fetchImpl.getMockImplementation()! as RecorderFetch;
    fetchImpl.mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      if (/\/functions\/v1\/widget-register/.test(url)) {
        owner.set('owner-b');
        await client.auth.signOut({ scope: 'local' });
        await client.auth.setSession({ access_token: fakeJwt('owner-b', 'sess-b'), refresh_token: 'rb' });
      }
      return originalFetch(input, init);
    });

    const result = await service.completeAndroidBootstrap({
      callbackUri: 'nanoflow-widget://bootstrap',
      installationId: 'install-1',
      deviceId: 'dev-1',
      deviceSecret: 'secret-1',
      clientVersion: 'android-widget/0.1.0',
      instanceId: 'instance-1',
      hostInstanceId: '42',
      sizeBucket: '4x2',
      bootstrapNonce: '44444444-4444-4444-8444-444444444444',
      pendingPushToken: null,
    });

    expect(captured.filter(c => c.url.includes('/functions/v1/widget-register'))).toHaveLength(1);
    expect(captured.some(c => jwtSub(c.authorization) === 'owner-b')).toBe(false);
    expect(result.ok).toBe(false);
    // No callback URL / bootstrap payload may leak to the A request.
    expect(JSON.stringify(result)).not.toContain('widgetToken');
  });
});