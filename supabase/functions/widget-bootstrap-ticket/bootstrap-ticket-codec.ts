const TICKET_DOMAIN = 'nanoflow/widget-bootstrap-ticket/v1';
const TICKET_KEY_SALT = 'nanoflow/widget-bootstrap-ticket/v1';
const TICKET_KEY_INFO = 'aes-gcm';
const TICKET_VERSION = 1;
const TICKET_TTL_MS = 300_000;
const TICKET_CLOCK_SKEW_MS = 15_000;
const TICKET_MAX_LENGTH = 8_192;
const SIGNING_KEY_HEX = /^[0-9a-f]{64}$/i;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const POSITIVE_ANDROID_INT = /^[1-9][0-9]{0,9}$/;

export type BootstrapTicketPhase = 'owner-context' | 'register';

export interface BootstrapTicketPayload {
  v: 1;
  ticketId: string;
  phase: BootstrapTicketPhase;
  deviceId: string;
  installationId: string;
  hostInstanceId: string;
  bootstrapNonce: string;
  instanceId: string;
  sizeBucket: string;
  clientVersion: string;
  pendingPushToken: string | null;
  originOwnerUserId: string | null;
  secretHash: string;
  deviceOwnerUserId: string | null;
  deviceBindingGeneration: number | null;
  deviceTokenHash: string | null;
  issuedAtMs: number;
  expiresAtMs: number;
}

const PAYLOAD_KEYS = [
  'v', 'ticketId', 'phase', 'deviceId', 'installationId', 'hostInstanceId',
  'bootstrapNonce', 'instanceId', 'sizeBucket', 'clientVersion',
  'pendingPushToken', 'originOwnerUserId', 'secretHash', 'deviceOwnerUserId',
  'deviceBindingGeneration', 'deviceTokenHash', 'issuedAtMs', 'expiresAtMs',
].sort();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_UUID.test(value);
}

export function isPositiveAndroidInt(value: unknown): value is string {
  return typeof value === 'string'
    && POSITIVE_ANDROID_INT.test(value)
    && Number(value) <= 2_147_483_647;
}

function isBoundedTrimmedText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && value.trim() === value;
}

function assertPayloadShape(value: unknown, nowMs: number): asserts value is BootstrapTicketPayload {
  if (!isRecord(value)) throw new Error('ticket payload is not an object');
  const keys = Object.keys(value).sort();
  if (keys.length !== PAYLOAD_KEYS.length || keys.some((key, index) => key !== PAYLOAD_KEYS[index])) {
    throw new Error('ticket payload has an unexpected shape');
  }
  if (value.v !== TICKET_VERSION) throw new Error('ticket version is invalid');
  if (!isCanonicalUuid(value.ticketId)) throw new Error('ticket id is invalid');
  if (value.phase !== 'owner-context' && value.phase !== 'register') throw new Error('ticket phase is invalid');
  if (!isCanonicalUuid(value.deviceId)) throw new Error('ticket device id is invalid');
  if (!isCanonicalUuid(value.installationId)) throw new Error('ticket installation id is invalid');
  if (!isPositiveAndroidInt(value.hostInstanceId)) throw new Error('ticket host instance id is invalid');
  if (!isCanonicalUuid(value.bootstrapNonce)) throw new Error('ticket nonce is invalid');
  if (!isCanonicalUuid(value.instanceId)) throw new Error('ticket instance id is invalid');
  if (!isBoundedTrimmedText(value.sizeBucket, 32)) throw new Error('ticket size bucket is invalid');
  if (!isBoundedTrimmedText(value.clientVersion, 128)) throw new Error('ticket client version is invalid');
  if (value.pendingPushToken !== null
    && !(typeof value.pendingPushToken === 'string'
      && value.pendingPushToken.length <= 4_096
      && value.pendingPushToken.trim() === value.pendingPushToken)) {
    throw new Error('ticket push token is invalid');
  }
  if (value.originOwnerUserId !== null && !isCanonicalUuid(value.originOwnerUserId)) {
    throw new Error('ticket owner is invalid');
  }
  if (value.phase === 'register' && value.originOwnerUserId === null) {
    throw new Error('ticket owner is required for registration');
  }
  if (typeof value.secretHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.secretHash)) {
    throw new Error('ticket secret hash is invalid');
  }
  if (value.deviceOwnerUserId !== null && !isCanonicalUuid(value.deviceOwnerUserId)) {
    throw new Error('ticket device owner is invalid');
  }
  const deviceGeneration = value.deviceBindingGeneration;
  if (deviceGeneration !== null
    && (typeof deviceGeneration !== 'number'
      || !Number.isSafeInteger(deviceGeneration)
      || deviceGeneration < 1
      || deviceGeneration > 2_147_483_647)) {
    throw new Error('ticket device generation is invalid');
  }
  if (value.deviceTokenHash !== null
    && (typeof value.deviceTokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.deviceTokenHash))) {
    throw new Error('ticket device token hash is invalid');
  }
  if (value.deviceOwnerUserId === null) {
    if (value.deviceBindingGeneration !== null || value.deviceTokenHash !== null) {
      throw new Error('ticket absent-device snapshot is invalid');
    }
  } else if (deviceGeneration === null) {
    throw new Error('ticket present-device snapshot is incomplete');
  }
  if (typeof value.issuedAtMs !== 'number' || !Number.isSafeInteger(value.issuedAtMs) || value.issuedAtMs < 0
    || typeof value.expiresAtMs !== 'number' || !Number.isSafeInteger(value.expiresAtMs) || value.expiresAtMs <= value.issuedAtMs
    || value.expiresAtMs - value.issuedAtMs !== TICKET_TTL_MS) {
    throw new Error('ticket timestamps are invalid');
  }
  if (value.issuedAtMs > nowMs + TICKET_CLOCK_SKEW_MS || value.expiresAtMs <= nowMs) {
    throw new Error('ticket is expired or not yet valid');
  }
}

export function validateBootstrapTicketPayload(
  value: unknown,
  nowMs = Date.now(),
): BootstrapTicketPayload {
  assertPayloadShape(value, nowMs);
  return value;
}

function parseSigningKey(keyHex: string): Uint8Array<ArrayBuffer> {
  if (!SIGNING_KEY_HEX.test(keyHex)) throw new Error('ticket signing key is unavailable');
  const bytes = new Uint8Array(new ArrayBuffer(32));
  for (let index = 0; index < keyHex.length; index += 2) {
    bytes[index / 2] = Number.parseInt(keyHex.slice(index, index + 2), 16);
  }
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('ticket encoding is invalid');
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error('ticket encoding is invalid');
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  if (bytesToBase64Url(bytes) !== value) throw new Error('ticket encoding is not canonical');
  return bytes;
}

async function deriveTicketKey(keyHex: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    parseSigningKey(keyHex),
    'HKDF',
    false,
    ['deriveKey'],
  );
  const encoder = new TextEncoder();
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(TICKET_KEY_SALT),
      info: encoder.encode(TICKET_KEY_INFO),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function sealBootstrapTicket(
  payload: BootstrapTicketPayload,
  signingKeyHex: string,
  nowMs = Date.now(),
): Promise<string> {
  validateBootstrapTicketPayload(payload, nowMs);
  const key = await deriveTicketKey(signingKeyHex);
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const encoder = new TextEncoder();
  const plaintext = encoder.encode(JSON.stringify(payload));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(TICKET_DOMAIN) },
    key,
    plaintext,
  );
  return `v1.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`;
}

export async function openBootstrapTicket(
  ticket: string,
  signingKeyHex: string,
  nowMs = Date.now(),
): Promise<BootstrapTicketPayload> {
  if (typeof ticket !== 'string' || ticket.length === 0 || ticket.length > TICKET_MAX_LENGTH) {
    throw new Error('ticket is invalid');
  }
  const parts = ticket.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('ticket is invalid');
  const iv = base64UrlToBytes(parts[1] ?? '');
  if (iv.byteLength !== 12) throw new Error('ticket is invalid');
  const ciphertext = base64UrlToBytes(parts[2] ?? '');
  if (ciphertext.byteLength < 16) throw new Error('ticket is invalid');
  const key = await deriveTicketKey(signingKeyHex);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(TICKET_DOMAIN) },
      key,
      ciphertext,
    );
  } catch {
    throw new Error('ticket is invalid');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new Error('ticket is invalid');
  }
  return validateBootstrapTicketPayload(parsed, nowMs);
}

export const BOOTSTRAP_TICKET_LIMITS = {
  ttlMs: TICKET_TTL_MS,
  maxLength: TICKET_MAX_LENGTH,
  clockSkewMs: TICKET_CLOCK_SKEW_MS,
} as const;
