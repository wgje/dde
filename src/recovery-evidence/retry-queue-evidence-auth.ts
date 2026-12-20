import { resolvePersistedSessionRecord } from '../services/auth-session-identity';
import { resolveSupabaseStorageKey } from '../services/supabase-client-configuration';
import {
  getCanonicalAuthStorageAuthority,
  type CanonicalAuthStorageAuthority,
} from '../services/supabase-auth-client-lifecycle.controller';

export const RECOVERY_AUTH_TIMEOUT_MS = 8_000;
export const RECOVERY_AUTH_EXPIRY_MARGIN_MS = 60_000;
const RECOVERY_TIMEOUT_ERROR_NAME = 'RecoveryEvidenceTimeoutError';

export type RecoveryAuthFailureCode =
  | 'configuration'
  | 'missing-session'
  | 'expired-session'
  | 'invalid-session'
  | 'identity-mismatch'
  | 'session-changed'
  | 'unauthorized'
  | 'timeout'
  | 'network';

export interface RecoveryAuthFailure {
  readonly ok: false;
  readonly code: RecoveryAuthFailureCode;
  readonly message: string;
}

export interface RecoveryAuthSuccess {
  readonly ok: true;
  readonly ownerUserId: string;
  readonly expiresAt: number | null;
  /** Read-only fence: re-peeks the canonical bundle; never writes or exposes the token. */
  readonly isCurrent: () => boolean;
}

export type RecoveryAuthResult = RecoveryAuthSuccess | RecoveryAuthFailure;

export interface PersistedRecoverySession {
  readonly accessToken: string;
  readonly expiresAt: number | null;
  readonly sessionUserId: string | null;
}

export interface VerifyRecoveryOwnerInput {
  readonly supabaseUrl: string;
  readonly supabaseAnonKey: string;
  readonly expectedSupabaseUrl?: string;
  readonly authority?: CanonicalAuthStorageAuthority | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

interface VerifiedTarget {
  readonly ok: true;
  readonly origin: string;
  readonly storageKey: string;
}

function failure(code: RecoveryAuthFailureCode, message: string): RecoveryAuthFailure {
  return { ok: false, code, message };
}

function normalizeSupabaseOrigin(value: string): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return null;
    if (parsed.search || parsed.hash) return null;
    if (parsed.pathname !== '' && parsed.pathname !== '/') return null;
    if (parsed.protocol === 'https:') return parsed.origin;
    if (parsed.protocol === 'http:'
      && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null; // eslint-disable-line no-restricted-syntax -- invalid URL maps to unconfigured origin.
  }
}

function resolveVerifiedTarget(input: VerifyRecoveryOwnerInput): VerifiedTarget | RecoveryAuthFailure {
  if (!input.supabaseUrl || !input.supabaseAnonKey
    || input.supabaseUrl === 'YOUR_SUPABASE_URL'
    || input.supabaseAnonKey === 'YOUR_SUPABASE_ANON_KEY') {
    return failure('configuration', 'Supabase 配置不可用，无法确认账号。');
  }
  const actualOrigin = normalizeSupabaseOrigin(input.supabaseUrl);
  const expectedOrigin = normalizeSupabaseOrigin(input.expectedSupabaseUrl ?? input.supabaseUrl);
  if (!actualOrigin || !expectedOrigin || actualOrigin !== expectedOrigin) {
    return failure('configuration', '账号校验目标与构建配置不一致，已停止读取。');
  }
  const storageKey = resolveSupabaseStorageKey(actualOrigin);
  if (!storageKey) return failure('configuration', '无法解析当前站点的登录存储位置。');
  return { ok: true, origin: actualOrigin, storageKey };
}

export function readPersistedRecoverySession(
  storageKey: string,
  authority: CanonicalAuthStorageAuthority | null,
): PersistedRecoverySession | null {
  if (!storageKey || !authority) return null;

  let bundle: { session: string | null };
  try {
    bundle = authority.peekBundle(storageKey);
  } catch {
    return null; // eslint-disable-line no-restricted-syntax -- unreadable canonical storage is explicit missing-session.
  }
  if (!bundle?.session) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(bundle.session);
  } catch {
    return null; // eslint-disable-line no-restricted-syntax -- malformed session JSON is explicit missing-session.
  }

  const record = resolvePersistedSessionRecord(parsed);
  if (!record) return null;

  const accessToken = record['access_token'];
  if (typeof accessToken !== 'string' || !accessToken) return null;

  const rawExpiresAt = record['expires_at'];
  const expiresAt = typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt)
    ? (rawExpiresAt > 1e12 ? Math.floor(rawExpiresAt / 1000) : rawExpiresAt)
    : null;

  const user = record['user'];
  const sessionUserId = user && typeof user === 'object'
    && typeof (user as Record<string, unknown>)['id'] === 'string'
    ? (user as Record<string, unknown>)['id'] as string
    : null;

  return { accessToken, expiresAt, sessionUserId };
}

export function isRecoverySessionCurrent(
  storageKey: string,
  authority: CanonicalAuthStorageAuthority | null,
  captured: PersistedRecoverySession,
): boolean {
  const current = readPersistedRecoverySession(storageKey, authority);
  if (!current) return false;
  if (current.accessToken !== captured.accessToken) return false;
  if (captured.sessionUserId && current.sessionUserId !== captured.sessionUserId) return false;
  return true;
}

function resolveRecoveryUserId(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (typeof record['id'] === 'string' && record['id']) return record['id'];
  const user = record['user'];
  if (user && typeof user === 'object') {
    const nested = user as Record<string, unknown>;
    if (typeof nested['id'] === 'string' && nested['id']) return nested['id'];
  }
  return null;
}

function createTimeoutError(): Error {
  const error = new Error('Recovery evidence operation timed out');
  error.name = RECOVERY_TIMEOUT_ERROR_NAME;
  return error;
}

async function raceRecoveryTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          try {
            onTimeout?.();
          } catch {
            // Abort is best effort; the timeout rejection below is authoritative.
          }
          reject(createTimeoutError());
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function isTimeoutOrAbort(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === RECOVERY_TIMEOUT_ERROR_NAME || name === 'AbortError';
}

async function fetchVerifiedOwner(input: {
  readonly request: VerifyRecoveryOwnerInput;
  readonly target: VerifiedTarget;
  readonly stored: PersistedRecoverySession;
  readonly isCurrent: () => boolean;
  readonly timeoutMs: number;
}): Promise<RecoveryAuthResult> {
  const fetchImpl = input.request.fetchImpl
    ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return failure('network', '浏览器不支持网络校验，无法确认账号。');

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const now = input.request.now ?? Date.now;
  const deadline = now() + input.timeoutMs;
  const remainingTimeout = (): number => Math.max(0, deadline - now());
  try {
    const response = await raceRecoveryTimeout(
      fetchImpl(`${input.target.origin}/auth/v1/user`, {
        method: 'GET',
        headers: {
          apikey: input.request.supabaseAnonKey,
          Authorization: `Bearer ${input.stored.accessToken}`,
        },
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller?.signal,
      }),
      remainingTimeout(),
      () => controller?.abort(),
    );

    if (response.status === 401 || response.status === 403) {
      return failure('unauthorized', '当前已存会话无效。请保留原页面，通过正常账号续期后再重试。');
    }
    if (!response.ok) {
      return failure('network', '账号校验服务暂时不可用，未读取本地队列。');
    }

    let body: unknown;
    try {
      body = await raceRecoveryTimeout(
        response.json(),
        remainingTimeout(),
        () => controller?.abort(),
      );
    } catch (error) {
      return isTimeoutOrAbort(error)
        ? failure('timeout', '账号校验超时，未读取本地队列。')
        : failure('invalid-session', '账号校验返回了无法识别的结果。');
    }

    if (!input.isCurrent()) {
      return failure('session-changed', '登录会话在校验期间已变化，已停止读取。');
    }

    const ownerUserId = resolveRecoveryUserId(body);
    if (!ownerUserId) return failure('invalid-session', '账号校验未返回有效用户。');
    if (input.stored.sessionUserId && input.stored.sessionUserId !== ownerUserId) {
      return failure('identity-mismatch', '本地会话与校验账号不一致，已停止读取。');
    }

    return {
      ok: true,
      ownerUserId,
      expiresAt: input.stored.expiresAt,
      isCurrent: input.isCurrent,
    };
  } catch (error) {
    return isTimeoutOrAbort(error)
      ? failure('timeout', '账号校验超时，未读取本地队列。')
      : failure('network', '账号校验网络失败，未读取本地队列。');
  }
}

export async function verifyRecoveryOwner(
  input: VerifyRecoveryOwnerInput,
): Promise<RecoveryAuthResult> {
  const target = resolveVerifiedTarget(input);
  if (!target.ok) return target;

  const authority = input.authority === undefined
    ? getCanonicalAuthStorageAuthority()
    : input.authority;
  const stored = readPersistedRecoverySession(target.storageKey, authority);
  if (!stored) {
    return failure('missing-session', '未找到当前登录会话。请保留原页面，先在同一浏览器用正常账号登录后再重试。');
  }

  const isCurrent = (): boolean => isRecoverySessionCurrent(target.storageKey, authority, stored);
  const now = input.now ?? Date.now;
  if (stored.expiresAt !== null
    && stored.expiresAt * 1000 <= now() + RECOVERY_AUTH_EXPIRY_MARGIN_MS) {
    return failure('expired-session', '当前已存会话已失效。请保留原页面，通过正常账号续期后再重试；本页不会改写登录状态。');
  }
  if (!isCurrent()) {
    return failure('session-changed', '登录会话在读取期间已变化，已停止读取。');
  }

  const timeoutMs = Number.isFinite(input.timeoutMs) && (input.timeoutMs ?? 0) > 0
    ? input.timeoutMs as number
    : RECOVERY_AUTH_TIMEOUT_MS;

  return fetchVerifiedOwner({ request: input, target, stored, isCurrent, timeoutMs });
}