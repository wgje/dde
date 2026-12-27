import { WritableSignal, signal } from '@angular/core';
import { AUTH_CONFIG } from '../config/auth.config';
import type { SupabaseClientService } from '../services/supabase-client.service';
import { withTimeout } from '../utils/timeout';

export type WidgetBootstrapSupabaseReader = Pick<SupabaseClientService, 'clientAsync'>;

interface SessionIdentity {
  readonly user?: { readonly id?: string | null } | null;
  readonly access_token?: string;
}

interface SessionResult {
  readonly data?: { readonly session?: SessionIdentity | null } | null;
  readonly error?: unknown;
}

interface AuthClientLike {
  readonly auth: {
    getSession(): Promise<SessionResult>;
    onAuthStateChange(
      callback: (event: unknown, session: SessionIdentity | null) => void,
    ): { readonly data?: { readonly subscription?: { unsubscribe(): void } } } | undefined;
  };
}

export interface WidgetBootstrapSessionBridge {
  readonly sessionInitialized: WritableSignal<boolean>;
  readonly currentUserId: WritableSignal<string | null>;
  readonly sessionUnavailable: WritableSignal<boolean>;
  readLoginRevision(): number;
  start(): Promise<void>;
  dispose(): void;
}

/**
 * Minimal official-Supabase session reader for the widget bootstrap island.
 * It never instantiates AuthService, never returns a token, and never writes
 * storage. The full AuthService remains responsible for normal workspace auth.
 */
export function createWidgetBootstrapSessionBridge(
  supabase: WidgetBootstrapSupabaseReader,
  onChange?: () => void,
  onStartupTimeout?: (stage: 'client-initialization' | 'session-read') => void,
): WidgetBootstrapSessionBridge {
  const sessionInitialized = signal(false);
  const currentUserId = signal<string | null>(null);
  const sessionUnavailable = signal(false);
  let subscription: { unsubscribe(): void } | null = null;
  let disposed = false;
  let startPromise: Promise<void> | null = null;
  let authRevision = 0;
  let loginRevision = 0;
  let lastAccessToken: string | undefined;
  let postAuthNotifyTimer: ReturnType<typeof setTimeout> | null = null;

  const notifyNow = (): void => {
    if (disposed) return;
    try {
      onChange?.();
    } catch {
      // Diagnostics must not interrupt the bootstrap session state.
    }
  };

  const clearPostAuthNotify = (): void => {
    if (postAuthNotifyTimer === null) return;
    clearTimeout(postAuthNotifyTimer);
    postAuthNotifyTimer = null;
  };

  /**
   * Supabase runs auth callbacks while holding its auth lock. Do not start
   * business work from that stack; schedule it after the callback unwinds.
   */
  const scheduleNotifyAfterAuthCallback = (): void => {
    if (disposed || postAuthNotifyTimer !== null) return;
    postAuthNotifyTimer = setTimeout(() => {
      postAuthNotifyTimer = null;
      notifyNow();
    }, 0);
  };

  const applySessionEvent = (event: unknown, session: SessionIdentity | null): void => {
    if (disposed) return;
    authRevision += 1;
    const owner = session?.user?.id?.trim() || null;
    const accessToken = owner ? session?.access_token : undefined;
    const repeatedSignIn = !!accessToken && accessToken === lastAccessToken;
    if (owner !== currentUserId() || event === 'SIGNED_OUT' || (event === 'SIGNED_IN' && !repeatedSignIn)) {
      loginRevision += 1;
    }
    lastAccessToken = accessToken;
    currentUserId.set(owner);
    sessionUnavailable.set(false);
    sessionInitialized.set(true);
  };

  const start = async (): Promise<void> => {
    if (startPromise) return startPromise;
    let stage: Parameters<NonNullable<typeof onStartupTimeout>>[0] = 'client-initialization';
    const initialRead = (async () => {
      const revisionBeforeSubscribe = authRevision;
      try {
        const client = await supabase.clientAsync() as unknown as AuthClientLike | null;
        if (disposed) return;
        if (!client) {
          sessionUnavailable.set(true);
          sessionInitialized.set(true);
          notifyNow();
          return;
        }

        // Subscribe before reading so an account switch during getSession cannot be
        // overwritten by the late read result. Without a live subscription the island
        // cannot prove the owner will remain current, so fail closed.
        try {
          const authSubscription = client.auth.onAuthStateChange((event, session) => {
            applySessionEvent(event, session);
            scheduleNotifyAfterAuthCallback();
          });
          const candidate = authSubscription?.data?.subscription;
          if (!candidate || typeof candidate.unsubscribe !== 'function') {
            currentUserId.set(null);
            sessionUnavailable.set(true);
            sessionInitialized.set(true);
            notifyNow();
            return;
          }
          subscription = candidate;
        } catch {
          currentUserId.set(null);
          sessionUnavailable.set(true);
          sessionInitialized.set(true);
          notifyNow();
          return;
        }

        stage = 'session-read';
        const result = await client.auth.getSession();
        if (disposed) return;
        // Any auth event observed after subscription (including synchronous
        // INITIAL_SESSION) is newer than this read.
        if (authRevision !== revisionBeforeSubscribe) return;

        if (result.error) {
          sessionUnavailable.set(true);
          sessionInitialized.set(true);
          notifyNow();
          return;
        }

        applySessionEvent('INITIAL_SESSION', result.data?.session ?? null);
        notifyNow();
      } catch {
        if (disposed || authRevision !== revisionBeforeSubscribe) return;
        sessionUnavailable.set(true);
        sessionInitialized.set(true);
        notifyNow();
      }
    })();
    // Bound the loading state without aborting the SDK's shared auth initialization.
    // A later auth event or a still-current read can recover the same pending request.
    startPromise = withTimeout(initialRead, { timeout: AUTH_CONFIG.SESSION_CHECK_TIMEOUT }).catch(() => {
      if (disposed || sessionInitialized()) return;
      sessionUnavailable.set(true);
      sessionInitialized.set(true);
      notifyNow();
      try {
        onStartupTimeout?.(stage);
      } catch {
        // Diagnostics must not interrupt recovery.
      }
    });
    return startPromise;
  };

  return {
    sessionInitialized,
    currentUserId,
    sessionUnavailable,
    readLoginRevision: () => loginRevision,
    start,
    dispose: () => {
      disposed = true;
      loginRevision += 1;
      lastAccessToken = undefined;
      clearPostAuthNotify();
      try {
        subscription?.unsubscribe();
      } catch {
        // Best effort cleanup only.
      }
      subscription = null;
    },
  };
}
