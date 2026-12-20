import { describe, expect, it, vi, afterEach } from 'vitest';
import type { CanonicalAuthStorageAuthority } from '../services/supabase-auth-client-lifecycle.controller';
import {
  readPersistedRecoverySession,
  verifyRecoveryOwner,
  type VerifyRecoveryOwnerInput,
} from './retry-queue-evidence-auth';

const SUPABASE_URL = 'https://project.supabase.co';
const ANON_KEY = 'public-anon-key';
const OWNER_ID = '11111111-1111-1111-1111-111111111111';

function authorityWith(session: string | null): CanonicalAuthStorageAuthority {
  return {
    peekBundle: () => ({ session, codeVerifier: null, user: null }),
    readBundle: async () => ({ session, codeVerifier: null, user: null }),
    createGeneration: async () => { throw new Error('not used'); },
    compareAndSwap: async () => 'noop',
    startSessionPrewarm: async () => undefined,
  } as unknown as CanonicalAuthStorageAuthority;
}

function mutableAuthority(initial: string | null): {
  authority: CanonicalAuthStorageAuthority;
  setSession: (next: string | null) => void;
} {
  let session = initial;
  return {
    authority: {
      peekBundle: () => ({ session, codeVerifier: null, user: null }),
      readBundle: async () => ({ session, codeVerifier: null, user: null }),
      createGeneration: async () => { throw new Error('not used'); },
      compareAndSwap: async () => 'noop',
      startSessionPrewarm: async () => undefined,
    } as unknown as CanonicalAuthStorageAuthority,
    setSession: next => { session = next; },
  };
}

function sessionFor(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    access_token: 'access-token-value',
    refresh_token: 'refresh-token-value',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: OWNER_ID },
    ...overrides,
  });
}

function baseInput(overrides: Partial<VerifyRecoveryOwnerInput> = {}): VerifyRecoveryOwnerInput {
  return {
    supabaseUrl: SUPABASE_URL,
    expectedSupabaseUrl: SUPABASE_URL,
    supabaseAnonKey: ANON_KEY,
    authority: authorityWith(sessionFor()),
    fetchImpl: vi.fn(async () => new Response(JSON.stringify({ id: OWNER_ID }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch,
    now: () => Date.now(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('readPersistedRecoverySession', () => {
  it('reads the stored session without writing storage', () => {
    const setItem = vi.spyOn(window.localStorage, 'setItem');
    const removeItem = vi.spyOn(window.localStorage, 'removeItem');
    const result = readPersistedRecoverySession(
      'sb-project-auth-token',
      authorityWith(sessionFor()),
    );

    expect(result?.accessToken).toBe('access-token-value');
    expect(result?.sessionUserId).toBe(OWNER_ID);
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
  });

  it('accepts currentSession/session envelopes through the shared resolver', () => {
    const nested = JSON.stringify({
      currentSession: {
        access_token: 'nested-token',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        user: { id: OWNER_ID },
      },
    });
    const result = readPersistedRecoverySession('key', authorityWith(nested));
    expect(result?.accessToken).toBe('nested-token');
  });
});

describe('verifyRecoveryOwner', () => {
  it('returns the server-validated owner from one explicit GET', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: OWNER_ID }), { status: 200 }));
    const result = await verifyRecoveryOwner(baseInput({ fetchImpl: fetchImpl as unknown as typeof fetch }));

    expect(result).toMatchObject({ ok: true, ownerUserId: OWNER_ID });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${SUPABASE_URL}/auth/v1/user`);
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('error');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer access-token-value');
    expect(init.credentials).toBe('omit');
    if (!result.ok) throw new Error('expected auth success');
    expect(result.isCurrent()).toBe(true);
  });

  it('rejects a target that does not match the build config before sending a bearer token', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const result = await verifyRecoveryOwner(baseInput({
      supabaseUrl: 'https://attacker.example',
      expectedSupabaseUrl: SUPABASE_URL,
      fetchImpl,
    }));

    expect(result).toMatchObject({ ok: false, code: 'configuration' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects non-local HTTP and URL userinfo/query targets', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    for (const supabaseUrl of [
      'http://project.supabase.co',
      'https://user:pass@project.supabase.co',
      'https://project.supabase.co?next=1',
      'https://project.supabase.co/extra',
    ]) {
      const result = await verifyRecoveryOwner(baseInput({
        supabaseUrl,
        expectedSupabaseUrl: supabaseUrl,
        fetchImpl,
      }));
      expect(result).toMatchObject({ ok: false, code: 'configuration' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails explicitly when no persisted session exists', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const result = await verifyRecoveryOwner(baseInput({
      authority: authorityWith(null),
      fetchImpl,
    }));

    expect(result).toMatchObject({ ok: false, code: 'missing-session' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not refresh an expired session and does not instruct page refresh', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T00:00:00.000Z'));
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const result = await verifyRecoveryOwner(baseInput({
      authority: authorityWith(sessionFor({
        expires_at: Math.floor(Date.now() / 1000) - 10,
      })),
      fetchImpl,
    }));

    expect(result).toMatchObject({ ok: false, code: 'expired-session' });
    if (result.ok) throw new Error('expected failure');
    expect(result.message).not.toContain('刷新');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps 401/403 to an explicit auth failure', async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 401 })) as unknown as typeof fetch;
    const result = await verifyRecoveryOwner(baseInput({ fetchImpl }));
    expect(result).toMatchObject({ ok: false, code: 'unauthorized' });
  });

  it('fails closed when the stored user and server user differ', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: 'different-owner' }), { status: 200 })) as unknown as typeof fetch;
    const result = await verifyRecoveryOwner(baseInput({ fetchImpl }));
    expect(result).toMatchObject({ ok: false, code: 'identity-mismatch' });
  });

  it('detects a session change after the auth response and before returning owner', async () => {
    const mutable = mutableAuthority(sessionFor());
    const fetchImpl = vi.fn(async () => {
      mutable.setSession(sessionFor({ access_token: 'changed-token' }));
      return new Response(JSON.stringify({ id: OWNER_ID }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await verifyRecoveryOwner(baseInput({
      authority: mutable.authority,
      fetchImpl,
    }));
    expect(result).toMatchObject({ ok: false, code: 'session-changed' });
  });

  it('aborts a stalled auth request without refreshing or writing storage', async () => {
    vi.useFakeTimers();
    const setItem = vi.spyOn(window.localStorage, 'setItem');
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    })) as unknown as typeof fetch;

    const pending = verifyRecoveryOwner(baseInput({ fetchImpl, timeoutMs: 50 }));
    await vi.advanceTimersByTimeAsync(50);
    const result = await pending;

    expect(result).toMatchObject({ ok: false, code: 'timeout' });
    expect(setItem).not.toHaveBeenCalled();
  });

  it('times out even when a fake fetch ignores the abort signal', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;

    const pending = verifyRecoveryOwner(baseInput({ fetchImpl, timeoutMs: 50 }));
    await vi.advanceTimersByTimeAsync(50);
    const result = await pending;

    expect(result).toMatchObject({ ok: false, code: 'timeout' });
  });

  it('times out when response.json never settles', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: () => new Promise<unknown>(() => undefined),
    }) as unknown as Response) as unknown as typeof fetch;

    const pending = verifyRecoveryOwner(baseInput({ fetchImpl, timeoutMs: 50 }));
    await vi.advanceTimersByTimeAsync(50);
    const result = await pending;

    expect(result).toMatchObject({ ok: false, code: 'timeout' });
  });

  it('never echoes the access token in a failure message', async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 500 })) as unknown as typeof fetch;
    const result = await verifyRecoveryOwner(baseInput({ fetchImpl }));
    expect(JSON.stringify(result)).not.toContain('access-token-value');
  });
});
describe('recovery auth single deadline', () => {
  it('uses one budget across fetch and response.json', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(() => new Promise<Response>(resolve => {
      setTimeout(() => resolve({
        ok: true,
        status: 200,
        json: () => new Promise<unknown>(() => undefined),
      } as unknown as Response), 40);
    })) as unknown as typeof fetch;

    const pending = verifyRecoveryOwner(baseInput({ fetchImpl, timeoutMs: 50 }));
    await vi.advanceTimersByTimeAsync(40);
    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;

    expect(result).toMatchObject({ ok: false, code: 'timeout' });
  });
});