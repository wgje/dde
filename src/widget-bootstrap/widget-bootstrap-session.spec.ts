import { describe, expect, it, vi } from 'vitest';
import { createWidgetBootstrapSessionBridge } from './widget-bootstrap-session';

function fakeClient(session: { user?: { id?: string | null } } | null, error: unknown = null) {
  const authChange = createAuthChangeChannel();
  const unsubscribe = vi.fn();
  return {
    client: {
      auth: {
        getSession: vi.fn(async () => ({ data: { session }, error })),
        onAuthStateChange: vi.fn(callback => {
          authChange.register(callback);
          return { data: { subscription: { unsubscribe } } };
        }),
      },
    },
    unsubscribe,
    emit: (next: { user?: { id?: string | null } } | null) => authChange.emit(null, next),
  };
}

type AuthChangeCallback = (event: unknown, next: { user?: { id?: string | null } } | null) => void;

function createAuthChangeChannel() {
  const callbacks: AuthChangeCallback[] = [];
  return {
    register(callback: AuthChangeCallback): void {
      callbacks.push(callback);
    },
    emit(event: unknown, next: { user?: { id?: string | null } } | null): void {
      const callback = callbacks[0];
      if (!callback) throw new Error('auth callback not registered');
      callback(event, next);
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('widget bootstrap minimal session bridge', () => {
  it('reads one official Supabase session without exposing a token', async () => {
    const fake = fakeClient({ user: { id: '  synthetic-owner  ' } } as never);
    const onChange = vi.fn();
    const bridge = createWidgetBootstrapSessionBridge(
      { clientAsync: vi.fn(async () => fake.client as never) },
      onChange,
    );

    await bridge.start();

    expect(bridge.sessionInitialized()).toBe(true);
    expect(bridge.currentUserId()).toBe('synthetic-owner');
    expect(bridge.sessionUnavailable()).toBe(false);
    expect(onChange).toHaveBeenCalled();
    expect(JSON.stringify({
      initialized: bridge.sessionInitialized(),
      owner: bridge.currentUserId(),
      unavailable: bridge.sessionUnavailable(),
    })).not.toContain('token');
  });

  it('tracks auth changes and unsubscribes on disposal', async () => {
    const fake = fakeClient({ user: { id: 'owner-a' } } as never);
    const bridge = createWidgetBootstrapSessionBridge(
      { clientAsync: vi.fn(async () => fake.client as never) },
    );

    await bridge.start();
    expect(bridge.currentUserId()).toBe('owner-a');
    fake.emit({ user: { id: 'owner-b' } });
    expect(bridge.currentUserId()).toBe('owner-b');
    fake.emit(null);
    expect(bridge.currentUserId()).toBeNull();
    bridge.dispose();
    expect(fake.unsubscribe).toHaveBeenCalledOnce();
  });

  it('marks an unavailable Supabase client as unavailable without inventing a local owner', async () => {
    const bridge = createWidgetBootstrapSessionBridge({
      clientAsync: vi.fn(async () => null),
    });

    await bridge.start();

    expect(bridge.sessionInitialized()).toBe(true);
    expect(bridge.currentUserId()).toBeNull();
    expect(bridge.sessionUnavailable()).toBe(true);
  });

  it('subscribes before getSession and keeps a synchronous INITIAL_SESSION ahead of the late read', async () => {
    const order: string[] = [];
    const pendingRead = deferred<{ data: { session: { user: { id: string } } }; error: null }>();
    const unsubscribe = vi.fn();
    const client = {
      auth: {
        getSession: vi.fn(() => {
          order.push('getSession');
          return pendingRead.promise;
        }),
        onAuthStateChange: vi.fn((callback: (event: unknown, session: { user?: { id?: string } } | null) => void) => {
          order.push('subscribe');
          callback('INITIAL_SESSION', { user: { id: 'owner-b' } });
          return { data: { subscription: { unsubscribe } } };
        }),
      },
    };
    const bridge = createWidgetBootstrapSessionBridge({
      clientAsync: vi.fn(async () => client as never),
    });

    const startPromise = bridge.start();
    await vi.waitFor(() => expect(order).toContain('getSession'));
    expect(order.slice(0, 2)).toEqual(['subscribe', 'getSession']);
    expect(bridge.currentUserId()).toBe('owner-b');
    expect(bridge.sessionInitialized()).toBe(true);

    pendingRead.resolve({ data: { session: { user: { id: 'owner-a' } } }, error: null });
    await startPromise;
    expect(bridge.currentUserId()).toBe('owner-b');
    bridge.dispose();
  });

  it('does not let a stale getSession result overwrite an account switch that happened first', async () => {
    const pendingRead = deferred<{ data: { session: { user: { id: string } } }; error: null }>();
    const authChange = createAuthChangeChannel();
    const unsubscribe = vi.fn();
    const client = {
      auth: {
        getSession: vi.fn(() => pendingRead.promise),
        onAuthStateChange: vi.fn(callback => {
          authChange.register(callback);
          return { data: { subscription: { unsubscribe } } };
        }),
      },
    };
    const onChange = vi.fn();
    const bridge = createWidgetBootstrapSessionBridge(
      { clientAsync: vi.fn(async () => client as never) },
      onChange,
    );

    const startPromise = bridge.start();
    await vi.waitFor(() => expect(client.auth.getSession).toHaveBeenCalledOnce());
    authChange.emit('SIGNED_IN', { user: { id: 'owner-b' } });

    expect(bridge.currentUserId()).toBe('owner-b');
    expect(onChange).not.toHaveBeenCalled();
    pendingRead.resolve({ data: { session: { user: { id: 'owner-a' } } }, error: null });
    await startPromise;
    expect(bridge.currentUserId()).toBe('owner-b');
    expect(bridge.sessionInitialized()).toBe(true);
    expect(bridge.sessionUnavailable()).toBe(false);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    bridge.dispose();
  });

  it('keeps a newer auth event when the superseded getSession read rejects', async () => {
    const pendingRead = deferred<{ data: { session: { user: { id: string } } }; error: null }>();
    const authChange = createAuthChangeChannel();
    const client = {
      auth: {
        getSession: vi.fn(() => pendingRead.promise),
        onAuthStateChange: vi.fn(callback => {
          authChange.register(callback);
          return { data: { subscription: { unsubscribe: vi.fn() } } };
        }),
      },
    };
    const bridge = createWidgetBootstrapSessionBridge({
      clientAsync: vi.fn(async () => client as never),
    });

    const startPromise = bridge.start();
    await vi.waitFor(() => expect(client.auth.getSession).toHaveBeenCalledOnce());
    authChange.emit('SIGNED_IN', { user: { id: 'owner-b' } });
    pendingRead.reject(new Error('stale read failed'));
    await startPromise;

    expect(bridge.currentUserId()).toBe('owner-b');
    expect(bridge.sessionInitialized()).toBe(true);
    expect(bridge.sessionUnavailable()).toBe(false);
    bridge.dispose();
  });

  it('ignores a late getSession result after disposal', async () => {
    const pendingRead = deferred<{ data: { session: { user: { id: string } } }; error: null }>();
    const unsubscribe = vi.fn();
    const client = {
      auth: {
        getSession: vi.fn(() => pendingRead.promise),
        onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe } } })),
      },
    };
    const onChange = vi.fn();
    const bridge = createWidgetBootstrapSessionBridge(
      { clientAsync: vi.fn(async () => client as never) },
      onChange,
    );

    const startPromise = bridge.start();
    await vi.waitFor(() => expect(client.auth.getSession).toHaveBeenCalledOnce());
    bridge.dispose();
    pendingRead.resolve({ data: { session: { user: { id: 'owner-a' } } }, error: null });
    await startPromise;

    expect(bridge.sessionInitialized()).toBe(false);
    expect(bridge.currentUserId()).toBeNull();
    expect(bridge.sessionUnavailable()).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('fails closed when the auth subscription cannot be established', async () => {
    const getSession = vi.fn(async () => ({ data: { session: { user: { id: 'owner-a' } } }, error: null }));
    const client = {
      auth: {
        getSession,
        onAuthStateChange: vi.fn(() => {
          throw new Error('subscription unavailable');
        }),
      },
    };
    const bridge = createWidgetBootstrapSessionBridge({
      clientAsync: vi.fn(async () => client as never),
    });

    await bridge.start();

    expect(getSession).not.toHaveBeenCalled();
    expect(bridge.sessionInitialized()).toBe(true);
    expect(bridge.currentUserId()).toBeNull();
    expect(bridge.sessionUnavailable()).toBe(true);
  });

  it('fails closed when onAuthStateChange returns no subscription', async () => {
    const getSession = vi.fn(async () => ({ data: { session: { user: { id: 'owner-a' } } }, error: null }));
    const client = {
      auth: {
        getSession,
        onAuthStateChange: vi.fn(() => undefined),
      },
    };
    const bridge = createWidgetBootstrapSessionBridge({
      clientAsync: vi.fn(async () => client as never),
    });

    await bridge.start();

    expect(getSession).not.toHaveBeenCalled();
    expect(bridge.sessionInitialized()).toBe(true);
    expect(bridge.currentUserId()).toBeNull();
    expect(bridge.sessionUnavailable()).toBe(true);
  });

  it('fails closed when getSession reports an error', async () => {
    const fake = fakeClient({ user: { id: 'owner-a' } } as never, new Error('auth failed'));
    const bridge = createWidgetBootstrapSessionBridge({
      clientAsync: vi.fn(async () => fake.client as never),
    });

    await bridge.start();

    expect(bridge.sessionInitialized()).toBe(true);
    expect(bridge.currentUserId()).toBeNull();
    expect(bridge.sessionUnavailable()).toBe(true);
    expect(fake.client.auth.onAuthStateChange).toHaveBeenCalledOnce();
    bridge.dispose();
    expect(fake.unsubscribe).toHaveBeenCalledOnce();
  });
});