// ============================================================
// Widget FCM (Firebase Cloud Messaging) HTTP v1 客户端
// ----------------------------------------------------------------
// 用于 widget-notify Edge Function 的 Android Widget 推送。
// - 使用 Service Account JSON (FCM_PROJECT_ID / FCM_CLIENT_EMAIL / FCM_PRIVATE_KEY)
//   通过 RS256 签名 JWT 换取 OAuth2 access token。
// - 缓存 access token 到进程内存（TTL < 55 分钟）。
// - 调用 https://fcm.googleapis.com/v1/projects/{PROJECT_ID}/messages:send。
// - 对失败的设备 token（UNREGISTERED / INVALID_ARGUMENT 涉及 token），
//   返回专用错误码，供调用方把 push_token 置空 / 吊销设备。
// ============================================================

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SEND_URL_PREFIX = 'https://fcm.googleapis.com/v1/projects/';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const ACCESS_TOKEN_SAFETY_MARGIN_MS = 5 * 60 * 1000; // 提前 5 分钟过期

export type FcmPushFailureReason =
  | 'unregistered'
  | 'invalid-token'
  | 'provider-quota-exceeded'
  | 'provider-unavailable'
  | 'provider-error';

export interface FcmPushResult {
  ok: boolean;
  failure?: FcmPushFailureReason;
  statusCode?: number;
  messageName?: string;
  errorStatus?: string;
}

interface AccessTokenCache {
  token: string;
  expiresAtMs: number;
}

let accessTokenCache: AccessTokenCache | null = null;

export interface FcmServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export function loadFcmServiceAccount(): FcmServiceAccount | null {
  const projectId = Deno.env.get('FCM_PROJECT_ID')?.trim();
  const clientEmail = Deno.env.get('FCM_CLIENT_EMAIL')?.trim();
  const privateKey = Deno.env.get('FCM_PRIVATE_KEY')?.trim();
  if (!projectId || !clientEmail || !privateKey) {
    return null;
  }
  // 允许传入 `\n` 转义（Supabase Secret 常见用法），统一为真实换行。
  return {
    projectId,
    clientEmail,
    privateKey: privateKey.includes('\\n') ? privateKey.replace(/\\n/g, '\n') : privateKey,
  };
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlEncodeString(value: string): string {
  return base64UrlEncode(new TextEncoder().encode(value));
}

function pemToPkcs8Bytes(pem: string): Uint8Array {
  const normalized = pem.replace(/-----BEGIN [^-]+-----|-----END [^-]+-----/g, '').replace(/\s+/g, '');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function importServiceAccountPrivateKey(privateKey: string): Promise<CryptoKey> {
  const keyBytes = pemToPkcs8Bytes(privateKey);
  const keyBuffer = keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer;
  return await crypto.subtle.importKey(
    'pkcs8',
    keyBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

async function signRs256(key: CryptoKey, data: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    new TextEncoder().encode(data),
  );
  return base64UrlEncode(new Uint8Array(signature));
}

export class FcmOAuthTokenError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly statusCode: number | null,
  ) {
    super(message);
    this.name = 'FcmOAuthTokenError';
  }
}

export function isRetryableFcmOAuthStatus(statusCode: number | null): boolean {
  return statusCode === null || statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

async function fetchFreshAccessToken(account: FcmServiceAccount, signal?: AbortSignal): Promise<AccessTokenCache> {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: account.clientEmail,
    scope: FCM_SCOPE,
    aud: GOOGLE_OAUTH_TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600,
  };

  const unsigned = `${base64UrlEncodeString(JSON.stringify(header))}.${base64UrlEncodeString(JSON.stringify(claim))}`;
  let signature: string;
  try {
    const key = await importServiceAccountPrivateKey(account.privateKey);
    signature = await signRs256(key, unsigned);
  } catch {
    throw new FcmOAuthTokenError('FCM OAuth signing configuration is invalid', false, null);
  }
  const assertion = `${unsigned}.${signature}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  let response: Response;
  try {
    signal?.throwIfAborted();
    response = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal,
    });
  } catch {
    throw new FcmOAuthTokenError('FCM OAuth token request failed', true, null);
  }

  if (!response.ok) {
    throw new FcmOAuthTokenError(
      `FCM OAuth token exchange failed (${response.status})`,
      isRetryableFcmOAuthStatus(response.status),
      response.status,
    );
  }

  let json: { access_token?: unknown; expires_in?: unknown };
  try {
    json = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
  } catch {
    throw new FcmOAuthTokenError('FCM OAuth response was unreadable', true, response.status);
  }
  const token = typeof json.access_token === 'string' ? json.access_token : null;
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : null;
  if (!token || !expiresIn) {
    throw new FcmOAuthTokenError('FCM OAuth response was incomplete', true, response.status);
  }

  return {
    token,
    expiresAtMs: Date.now() + expiresIn * 1000 - ACCESS_TOKEN_SAFETY_MARGIN_MS,
  };
}

export async function getFcmAccessToken(account: FcmServiceAccount, signal?: AbortSignal): Promise<string> {
  const now = Date.now();
  if (accessTokenCache && accessTokenCache.expiresAtMs > now) {
    return accessTokenCache.token;
  }
  accessTokenCache = await fetchFreshAccessToken(account, signal);
  return accessTokenCache.token;
}

function classifyFcmErrorStatus(
  statusCode: number,
  errorStatus: string | null,
  details: unknown[],
): FcmPushFailureReason {
  let tokenErrorCode: unknown;
  let hasBadRequest = false;
  for (const detail of details) {
    if (typeof detail !== 'object' || detail === null) continue;
    const error = detail as Record<string, unknown>;
    if (error['@type'] === 'type.googleapis.com/google.rpc.BadRequest') hasBadRequest = true;
    if (error['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError') {
      tokenErrorCode = error.errorCode;
    }
  }
  if (!hasBadRequest && statusCode === 404 && tokenErrorCode === 'UNREGISTERED') {
    return 'unregistered';
  }
  if (!hasBadRequest && statusCode === 400 && tokenErrorCode === 'INVALID_ARGUMENT') {
    return 'invalid-token';
  }
  if (statusCode === 429 || errorStatus === 'QUOTA_EXCEEDED' || errorStatus === 'RESOURCE_EXHAUSTED') {
    return 'provider-quota-exceeded';
  }
  if (statusCode === 408 || (statusCode >= 500 && statusCode <= 599)) {
    return 'provider-unavailable';
  }
  return 'provider-error';
}

export interface FcmDataPushInput {
  account: FcmServiceAccount;
  accessToken: string;
  deviceToken: string;
  data: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * 发送一条 data-only 推送（无 notification payload，避免系统托盘干扰）。
 * 所有 value 必须为字符串，FCM v1 约束。
 */
export async function sendFcmDataPush(input: FcmDataPushInput): Promise<FcmPushResult> {
  const url = `${FCM_SEND_URL_PREFIX}${input.account.projectId}/messages:send`;
  const body = {
    message: {
      token: input.deviceToken,
      data: input.data,
      android: {
        priority: 'HIGH',
        ttl: '300s',
      },
    },
  };

  let response: Response;
  try {
    input.signal?.throwIfAborted();
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${input.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: input.signal,
    });
  } catch (_err) {
    return { ok: false, failure: 'provider-unavailable' };
  }

  if (response.ok) {
    const json = (await response.json().catch(() => null)) as { name?: unknown } | null;
    return {
      ok: true,
      statusCode: response.status,
      messageName: json && typeof json.name === 'string' ? json.name : undefined,
    };
  }

  let errorStatus: string | null = null;
  let details: unknown[] = [];
  try {
    const errJson = (await response.json()) as { error?: { status?: unknown; details?: unknown } };
    if (typeof errJson?.error?.status === 'string') errorStatus = errJson.error.status;
    if (Array.isArray(errJson?.error?.details)) details = errJson.error.details;
  } catch (_err) {
    // 忽略解析失败
  }

  return {
    ok: false,
    statusCode: response.status,
    errorStatus: errorStatus ?? undefined,
    failure: classifyFcmErrorStatus(response.status, errorStatus, details),
  };
}

/**
 * 单元测试钩子：清空内存缓存。
 */
export function invalidateFcmAccessTokenCache(): void {
  accessTokenCache = null;
}

export function resetFcmAccessTokenCacheForTests(): void {
  invalidateFcmAccessTokenCache();
}
