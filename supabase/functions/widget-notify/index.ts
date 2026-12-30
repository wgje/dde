import { Webhook } from 'https://esm.sh/standardwebhooks@1.0.0';

import { serveWithSentry, withSentryFailure } from '../_shared/edge-sentry.ts';

import {
  buildWidgetWebhookSigningMessage,
  normalizeWidgetWebhookSecret,
} from '../_shared/widget-normalization.ts';

import {
  consumeWidgetRateLimit,
  createServiceRoleClient,
  evaluateWidgetCapabilities,
  extractWidgetClientVersion,
  getClientIp,
  getCorsHeaders,
  hasServiceRoleConfig,
  isWidgetRequestBodyTooLargeError,
  jsonResponse,
  loadWidgetCapabilities,
  loadWidgetLimits,
  logWidgetEvent,
  readWidgetRequestText,
  redactId,
  serviceNotConfiguredPayload,
  sha256Hex,
  verifyJwtUser,
  withPrivateNoStoreHeaders,
} from '../_shared/widget-common.ts';
import {
  FcmOAuthTokenError,
  getFcmAccessToken,
  invalidateFcmAccessTokenCache,
  loadFcmServiceAccount,
  sendFcmDataPush,
} from '../_shared/widget-fcm.ts';
import {
  mapWithConcurrency,
  WIDGET_NOTIFY_DEVICE_LIMIT,
  WIDGET_NOTIFY_FCM_CONCURRENCY,
} from './fanout.ts';
import {
  buildFocusHintPayload,
  isCommittedActiveFocusChange,
  isFocusHintTimestamp,
  type WidgetNotifySource,
} from './focus-hint-payload.ts';
import { buildFocusSemanticEventId } from './semantic-event-id.ts';

type DatabaseWebhookEventType = 'INSERT' | 'UPDATE' | 'DELETE';
type AllowedWidgetNotifyTable = 'focus_sessions' | 'black_box_entries' | 'tasks' | 'projects';
type WidgetNotifyStatus =
  | 'processing'
  | 'duplicate'
  | 'skipped-disabled'
  | 'skipped-no-user'
  | 'skipped-no-devices'
  | 'throttled'
  | 'rate-limited'
  | 'rate-deferred'
  | 'quota-disabled'
  | 'provider-unavailable'
  | 'internal-error'
  | 'accepted-dry-run'
  | 'accepted-fanout'
  | 'fanout-failed';

interface DatabaseWebhookPayload {
  type: DatabaseWebhookEventType;
  table: AllowedWidgetNotifyTable;
  schema: string;
  record: Record<string, unknown> | null;
  old_record: Record<string, unknown> | null;
  widget_focus_changed: boolean;
  expected_owner_id: string | null;
  durable_dispatch: boolean;
}

interface WidgetNotifyEventRow {
  webhook_id?: string | null;
  semantic_event_id?: string | null;
  last_status?: string | null;
  updated_at?: string | null;
}

interface WidgetNotifyThrottleRow {
  user_id?: string;
  last_notified_at?: string | null;
  last_summary_version?: string | null;
  last_event_id?: string | null;
  updated_at?: string | null;
}

type NotifyThrottleClaim =
  | { kind: 'claimed'; claimedAt: string; previous: WidgetNotifyThrottleRow | null }
  | { kind: 'throttled'; retryAfterSeconds: number };

interface WidgetDeviceRow {
  id: string;
  binding_generation: number;
  installation_id: string;
  capabilities: Record<string, unknown> | null;
  push_token: string | null;
  expires_at: string;
}

type BeginNotifyEventResult =
  | {
    kind: 'created';
    claimWebhookId: string;
    deliveryEventId: string;
    claimUpdatedAt: string;
    acceptedBindings?: ReadonlySet<string>;
  }
  | { kind: 'duplicate'; deliveryEventId: string }
  | { kind: 'retry-later'; deliveryEventId: string; retryAfterSeconds: number };

const ALLOWED_TABLES = new Set<AllowedWidgetNotifyTable>([
  'focus_sessions',
  'black_box_entries',
  'tasks',
  'projects',
]);

const NOTIFY_WINDOW_SECONDS = 10;
const SEMANTIC_RECEIPT_HEADER = 'X-NanoFlow-Widget-Semantic-Receipt';
// 关键状态变更（专注会话、项目软删 / 归档）对小组件语义至关重要，即使处于 10s 节流窗口
// 内也必须放行，避免「结束专注后立即开启新专注」这类场景被前一条 black_box_entries
// 事件把 last_notified_at 压到窗口里，从而吞掉 focus_sessions 的 INSERT / UPDATE。
const MAX_WEBHOOK_AGE_MS = 5 * 60 * 1000;
const STALE_PROCESSING_RECLAIM_MS = 60 * 1000;
// Leave time for outcome persistence before the database webhook's 30-second HTTP timeout.
const PUSH_PROVIDER_DEADLINE_MS = 20_000;
const PUSH_PROVIDER_ENV_KEYS = ['FCM_PROJECT_ID', 'FCM_CLIENT_EMAIL', 'FCM_PRIVATE_KEY'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyText(value: unknown, maxLength = 256): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return trimmed;
}

function hexEncode(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function hmacSha256Hex(secret: string, value: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(value));
  return hexEncode(new Uint8Array(signature));
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }

  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }

  return diff === 0;
}

function parseWebhookTimestamp(value: string | null): number | null {
  const timestamp = asNonEmptyText(value, 64);
  if (!timestamp) {
    return null;
  }

  if (/^\d+$/.test(timestamp)) {
    const parsed = Number(timestamp);
    if (!Number.isFinite(parsed)) {
      return null;
    }
    return timestamp.length <= 10 ? parsed * 1000 : parsed;
  }

  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : null;
}

function hasStandardWebhookHeaders(req: Request): boolean {
  return Boolean(req.headers.get('webhook-id') || req.headers.get('svix-id'));
}

async function verifyCustomWebhook(
  rawBody: string,
  req: Request,
  webhookSecret: string,
): Promise<{ eventId: string; payload: unknown } | null> {
  const eventId = asNonEmptyText(req.headers.get('x-widget-webhook-event-id'), 256);
  const timestamp = asNonEmptyText(req.headers.get('x-widget-webhook-timestamp'), 64);
  const signature = asNonEmptyText(req.headers.get('x-widget-webhook-signature'), 256);
  if (!eventId || !timestamp || !signature) {
    return null;
  }

  const timestampMs = parseWebhookTimestamp(timestamp);
  if (timestampMs === null || Math.abs(Date.now() - timestampMs) > MAX_WEBHOOK_AGE_MS) {
    return null;
  }

  const expectedSignature = await hmacSha256Hex(
    webhookSecret,
    buildWidgetWebhookSigningMessage(eventId, timestamp, rawBody),
  );
  if (!constantTimeEqual(expectedSignature, signature.toLowerCase())) {
    return null;
  }

  try {
    return {
      eventId,
      payload: JSON.parse(rawBody) as unknown,
    };
  } catch {
    return null;
  }
}

function normalizeDatabaseWebhookPayload(value: unknown): DatabaseWebhookPayload | null {
  if (!isPlainObject(value)) return null;

  const type = asNonEmptyText(value.type, 16);
  const table = asNonEmptyText(value.table, 64);
  const schema = asNonEmptyText(value.schema, 64);
  const record = value.record;
  const oldRecord = value.old_record;

  if (type !== 'INSERT' && type !== 'UPDATE' && type !== 'DELETE') {
    return null;
  }

  if (!table || !ALLOWED_TABLES.has(table as AllowedWidgetNotifyTable) || !schema) {
    return null;
  }

  if (record !== null && !isPlainObject(record)) {
    return null;
  }

  if (oldRecord !== null && !isPlainObject(oldRecord)) {
    return null;
  }

  const expectedOwner = value.expected_owner_id;
  if (expectedOwner !== undefined && (table !== 'tasks' || typeof expectedOwner !== 'string'
    || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(expectedOwner))) return null;

  return {
    type,
    table: table as AllowedWidgetNotifyTable,
    expected_owner_id: expectedOwner ?? null,
    durable_dispatch: value.durable_dispatch === true,
    schema,
    record: isPlainObject(record) ? record : null,
    old_record: isPlainObject(oldRecord) ? oldRecord : null,
    widget_focus_changed: value.widget_focus_changed === true,
  };
}

type DirectFocusCommitState =
  | { kind: 'committed'; updatedAt: string; endedAt: string | null }
  | { kind: 'not-committed' | 'state-check-failed' };

async function readDirectFocusCommitState(
  client: ReturnType<typeof createServiceRoleClient>,
  userId: string,
  focusSessionId: string,
  focusActive: boolean,
): Promise<DirectFocusCommitState> {
  const { data, error } = await client
    .from('focus_sessions')
    .select('updated_at,ended_at')
    .eq('id', focusSessionId)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) return { kind: 'state-check-failed' };
  if (!isPlainObject(data)) return { kind: 'not-committed' };
  const { ended_at: endedAt, updated_at: updatedAt } = data;
  if (focusActive !== (endedAt === null)) return { kind: 'not-committed' };
  if (!isFocusHintTimestamp(updatedAt) || (endedAt !== null && !isFocusHintTimestamp(endedAt))) {
    return { kind: 'state-check-failed' };
  }
  return { kind: 'committed', updatedAt, endedAt };
}
function extractSummaryCursor(payload: DatabaseWebhookPayload): string | null {
  const candidates = [
    payload.record?.updated_at,
    payload.record?.deleted_at,
    payload.record?.created_at,
    payload.old_record?.updated_at,
    payload.old_record?.deleted_at,
    payload.old_record?.created_at,
  ];

  for (const candidate of candidates) {
    const value = asNonEmptyText(candidate, 128);
    if (value) {
      return value;
    }
  }

  return null;
}

function hasConfiguredPushProvider(): boolean {
  return PUSH_PROVIDER_ENV_KEYS.every((envKey) => Boolean(Deno.env.get(envKey)?.trim()));
}

async function beginNotifyEvent(
  client: ReturnType<typeof createServiceRoleClient>,
  webhookId: string,
  semanticEventId: string | null,
  payload: DatabaseWebhookPayload,
  summaryCursor: string | null,
  durableDispatch: boolean,
): Promise<BeginNotifyEventResult> {
  const { data: inserted, error } = await client
    .from('widget_notify_events')
    .insert({
      webhook_id: webhookId,
      semantic_event_id: semanticEventId,
      source_table: payload.table,
      event_type: payload.type,
      summary_cursor: summaryCursor,
      last_status: 'processing',
    }).select('updated_at').single();

  if (!error) {
    return {
      kind: 'created',
      claimWebhookId: webhookId,
      deliveryEventId: semanticEventId ?? webhookId,
      claimUpdatedAt: requireNotifyClaimTime(inserted),
    };
  }

  if (error.code === '23505') {
    const selectColumns = durableDispatch
      ? 'webhook_id,semantic_event_id,last_status,updated_at,accepted_device_bindings'
      : 'webhook_id,semantic_event_id,last_status,updated_at';

    // Transport idempotency wins when an insert conflicts with both primary and
    // semantic uniqueness. Otherwise a reused event id could be bound to another
    // transport's semantic row and finish/reclaim the wrong receipt.
    let existingData: unknown = null;
    const { data: transportData, error: transportLookupError } = await client
      .from('widget_notify_events')
      .select(selectColumns)
      .eq('webhook_id', webhookId)
      .maybeSingle();
    if (transportLookupError) {
      throw new Error(`load existing widget_notify_event failed: ${transportLookupError.message}`);
    }
    const transportHasExistingRow = isPlainObject(transportData);
    existingData = transportData;

    if (!transportHasExistingRow && semanticEventId) {
      const { data, error: semanticLookupError } = await client
        .from('widget_notify_events')
        .select(selectColumns)
        .eq('semantic_event_id', semanticEventId)
        .maybeSingle();
      if (semanticLookupError) {
        throw new Error(`load semantic widget_notify_event failed: ${semanticLookupError.message}`);
      }
      existingData = data;
    }

    const existing = isPlainObject(existingData) ? existingData as WidgetNotifyEventRow : null;
    const claimWebhookId = asNonEmptyText(existing?.webhook_id, 256) ?? webhookId;
    // A transport retry must never inherit a conflicting semantic identity from a
    // different receipt. Only a semantic-only conflict may bind the incoming key.
    const canonicalSemanticEventId = asNonEmptyText(existing?.semantic_event_id, 256)
      ?? (transportHasExistingRow ? null : semanticEventId);
    const deliveryEventId = canonicalSemanticEventId ?? claimWebhookId;
    const existingStatus = existing?.last_status ?? null;
    const existingUpdatedAt = typeof existing?.updated_at === 'string' ? existing.updated_at : null;
    const existingUpdatedAtMs = typeof existing?.updated_at === 'string'
      ? Date.parse(existing.updated_at)
      : Number.NaN;
    const canReclaim = existingStatus === 'internal-error'
      || existingStatus === 'provider-unavailable'
      || (durableDispatch && (existingStatus === 'rate-deferred' || existingStatus === 'rate-limited'))
      || (existingStatus === 'processing'
        && Number.isFinite(existingUpdatedAtMs)
        && Date.now() - existingUpdatedAtMs >= STALE_PROCESSING_RECLAIM_MS);
    if (existingStatus === 'processing' && Number.isFinite(existingUpdatedAtMs) && !canReclaim) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((STALE_PROCESSING_RECLAIM_MS - (Date.now() - existingUpdatedAtMs)) / 1000),
      );
      return { kind: 'retry-later', deliveryEventId, retryAfterSeconds };
    }
    if (!canReclaim || !existingStatus || !existingUpdatedAt) {
      return { kind: 'duplicate', deliveryEventId };
    }

    const nowIso = new Date().toISOString();
    const { data: reclaimedRow, error: reclaimError } = await client
      .from('widget_notify_events')
      .update({
        user_id: null,
        semantic_event_id: canonicalSemanticEventId,
        source_table: payload.table,
        event_type: payload.type,
        summary_cursor: summaryCursor,
        last_status: 'processing',
        processed_at: nowIso,
        updated_at: nowIso,
      })
      .eq('webhook_id', claimWebhookId)
      .eq('last_status', existingStatus)
      .eq('updated_at', existingUpdatedAt)
      .select('updated_at')
      .maybeSingle();

    if (reclaimError) {
      throw new Error(`reclaim widget_notify_event failed: ${reclaimError.message}`);
    }

    return reclaimedRow
      ? {
        kind: 'created',
        claimWebhookId,
        deliveryEventId,
        claimUpdatedAt: requireNotifyClaimTime(reclaimedRow),
        acceptedBindings: durableDispatch ? readAcceptedDeviceBindings(existingData) : undefined,
      }
      : { kind: 'retry-later', deliveryEventId, retryAfterSeconds: 1 };
  }

  throw new Error(`beginNotifyEvent failed: ${error.message}`);
}
function requireNotifyClaimTime(row: unknown): string {
  if (!isPlainObject(row) || typeof row.updated_at !== 'string' || !row.updated_at) {
    throw new Error('Widget notify claim did not return its update timestamp');
  }
  return row.updated_at;
}

function readAcceptedDeviceBindings(row: unknown): ReadonlySet<string> {
  const bindings = isPlainObject(row) ? row.accepted_device_bindings : undefined;
  return new Set(Array.isArray(bindings) ? bindings.filter((value): value is string => typeof value === 'string') : []);
}

function deviceBindingKey(device: WidgetDeviceRow): string {
  return device.id + ':' + device.binding_generation;
}

class NotifyAttemptSuperseded extends Error {}

async function finishNotifyEvent(
  client: ReturnType<typeof createServiceRoleClient>,
  webhookId: string,
  claimUpdatedAt: string,
  status: WidgetNotifyStatus,
  userId: string | null,
  summaryCursor: string | null,
  acceptedBindings?: string[],
): Promise<void> {
  const { data, error } = await client
    .from('widget_notify_events')
    .update({
      user_id: userId,
      summary_cursor: summaryCursor,
      last_status: status,
      ...(acceptedBindings === undefined ? {} : { accepted_device_bindings: acceptedBindings }),
      processed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('webhook_id', webhookId)
    .eq('last_status', 'processing')
    .eq('updated_at', claimUpdatedAt)
    .select('webhook_id')
    .maybeSingle();

  if (error) {
    throw new Error(`finishNotifyEvent failed: ${error.message}`);
  }
  if (!data) throw new NotifyAttemptSuperseded();
}

async function resolveUserId(
  client: ReturnType<typeof createServiceRoleClient>,
  payload: DatabaseWebhookPayload,
): Promise<string | null> {
  if (payload.table === 'focus_sessions' || payload.table === 'black_box_entries') {
    return asNonEmptyText(payload.record?.user_id, 64)
      ?? asNonEmptyText(payload.old_record?.user_id, 64);
  }

  if (payload.table === 'projects') {
    return asNonEmptyText(payload.record?.owner_id, 64)
      ?? asNonEmptyText(payload.old_record?.owner_id, 64);
  }

  const projectId = asNonEmptyText(payload.record?.project_id, 64)
    ?? asNonEmptyText(payload.old_record?.project_id, 64);
  if (!projectId) {
    return null;
  }

  const { data, error } = await client
    .from('projects')
    .select('owner_id')
    .eq('id', projectId)
    .limit(1);

  if (error) {
    throw new Error(`resolveUserId(project) failed: ${error.message}`);
  }

  const row = Array.isArray(data) ? data[0] as { owner_id?: unknown } | undefined : undefined;
  const currentOwner = asNonEmptyText(row?.owner_id, 64);
  return payload.expected_owner_id === null || payload.expected_owner_id === currentOwner ? currentOwner : null;
}

async function loadNotifyThrottle(
  client: ReturnType<typeof createServiceRoleClient>,
  userId: string,
): Promise<WidgetNotifyThrottleRow | null> {
  const { data, error } = await client
    .from('widget_notify_throttle')
    .select('user_id,last_notified_at,last_summary_version,last_event_id,updated_at')
    .eq('user_id', userId)
    .limit(1);

  if (error) {
    throw new Error(`loadNotifyThrottle failed: ${error.message}`);
  }

  return Array.isArray(data) && data[0]
    ? data[0] as WidgetNotifyThrottleRow
    : null;
}

function isWithinNotifyWindow(lastNotifiedAt: string | null | undefined, nowMs: number): boolean {
  if (!lastNotifiedAt) {
    return false;
  }

  const parsed = Date.parse(lastNotifiedAt);
  if (!Number.isFinite(parsed)) {
    return false;
  }

  return nowMs - parsed < NOTIFY_WINDOW_SECONDS * 1000;
}

function normalizeScalarDeltaValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  return null;
}

function didScalarFieldChange(payload: DatabaseWebhookPayload, field: string): boolean {
  return normalizeScalarDeltaValue(payload.record?.[field])
    !== normalizeScalarDeltaValue(payload.old_record?.[field]);
}

function shouldBypassNotifyWindow(payload: DatabaseWebhookPayload): boolean {
  if (payload.table === 'focus_sessions') {
    return payload.type === 'INSERT'
      || (payload.type === 'UPDATE' && didScalarFieldChange(payload, 'ended_at'));
  }

  if (payload.table === 'projects') {
    return payload.type === 'UPDATE' && didScalarFieldChange(payload, 'deleted_at');
  }

  return false;
}

async function claimNotifyThrottle(
  client: ReturnType<typeof createServiceRoleClient>,
  userId: string,
  webhookId: string,
  summaryCursor: string | null,
  nowIso: string,
  existing: WidgetNotifyThrottleRow | null,
): Promise<NotifyThrottleClaim> {
  const claimPatch = {
    last_notified_at: nowIso,
    last_summary_version: summaryCursor,
    last_event_id: webhookId,
    updated_at: nowIso,
  };
  if (existing) {
    if (typeof existing.updated_at !== 'string' || existing.updated_at.length === 0) {
      throw new Error('loadNotifyThrottle returned a row without updated_at');
    }
    const { data, error } = await client
      .from('widget_notify_throttle')
      .update(claimPatch)
      .eq('user_id', userId)
      .eq('updated_at', existing.updated_at)
      .select('user_id');
    if (error) {
      throw new Error(`claimNotifyThrottle update failed: ${error.message}`);
    }
    return Array.isArray(data) && data.length > 0
      ? { kind: 'claimed', claimedAt: nowIso, previous: existing }
      : { kind: 'throttled', retryAfterSeconds: NOTIFY_WINDOW_SECONDS };
  }

  const { data, error } = await client
    .from('widget_notify_throttle')
    .insert({ user_id: userId, ...claimPatch })
    .select('user_id');
  if (error?.code === '23505') {
    return { kind: 'throttled', retryAfterSeconds: NOTIFY_WINDOW_SECONDS };
  }
  if (error) {
    throw new Error(`claimNotifyThrottle insert failed: ${error.message}`);
  }
  return Array.isArray(data) && data.length > 0
    ? { kind: 'claimed', claimedAt: nowIso, previous: null }
    : { kind: 'throttled', retryAfterSeconds: NOTIFY_WINDOW_SECONDS };
}

async function commitNotifyThrottleBestEffort(
  client: ReturnType<typeof createServiceRoleClient>,
  userId: string,
  webhookId: string,
  summaryCursor: string | null,
  claim: NotifyThrottleClaim,
  nowIso: string,
): Promise<void> {
  if (claim.kind !== 'claimed') return;
  try {
    const { error } = await client
      .from('widget_notify_throttle')
      .update({
        last_summary_version: summaryCursor,
        updated_at: nowIso,
      })
      .eq('user_id', userId)
      .eq('last_event_id', webhookId)
      .eq('last_notified_at', claim.claimedAt);
    if (error) throw new Error(error.message);
  } catch {
    logWidgetEvent('widget_notify_throttle_persist_failed', {
      userId,
      webhookId,
      reason: 'throttle-persist-failed',
    });
  }
}

async function releaseNotifyThrottleBestEffort(
  client: ReturnType<typeof createServiceRoleClient>,
  userId: string,
  webhookId: string,
  claim: NotifyThrottleClaim | null,
): Promise<void> {
  if (claim?.kind !== 'claimed') return;
  try {
    let error: { message?: string } | null = null;
    if (claim.previous) {
      const result = await client
        .from('widget_notify_throttle')
        .update({
          last_notified_at: claim.previous.last_notified_at,
          last_summary_version: claim.previous.last_summary_version ?? null,
          last_event_id: claim.previous.last_event_id ?? null,
        })
        .eq('user_id', userId)
        .eq('last_event_id', webhookId)
        .eq('last_notified_at', claim.claimedAt);
      error = result.error;
    } else {
      const result = await client
        .from('widget_notify_throttle')
        .delete()
        .eq('user_id', userId)
        .eq('last_event_id', webhookId)
        .eq('last_notified_at', claim.claimedAt);
      error = result.error;
    }
    if (error) throw new Error(error.message);
  } catch {
    logWidgetEvent('widget_notify_throttle_release_failed', {
      userId,
      webhookId,
      reason: 'throttle-release-failed',
    });
  }
}

async function loadActiveAndroidDevices(
  client: ReturnType<typeof createServiceRoleClient>,
  userId: string,
): Promise<WidgetDeviceRow[]> {
  const { data, error } = await client.rpc<WidgetDeviceRow[]>('list_widget_notify_devices', {
    p_user_id: userId,
    p_limit: WIDGET_NOTIFY_DEVICE_LIMIT,
  });

  if (error) {
    throw new Error(`loadActiveAndroidDevices failed: ${error.message}`);
  }

  return (Array.isArray(data) ? data : [])
    .filter((row): row is WidgetDeviceRow => isPlainObject(row)
      && typeof row.id === 'string'
      && typeof row.binding_generation === 'number'
      && Number.isFinite(row.binding_generation)
      && typeof row.installation_id === 'string'
      && typeof row.expires_at === 'string'
      && typeof row.push_token === 'string'
      && row.push_token.trim().length > 0)
    .slice(0, WIDGET_NOTIFY_DEVICE_LIMIT);
}

interface RejectedPushTokenCleanup {
  invalidatedTokenCount: number;
  cleanupFailed: boolean;
}

async function clearRejectedPushTokens(
  client: ReturnType<typeof createServiceRoleClient>,
  userId: string,
  devices: readonly WidgetDeviceRow[],
): Promise<RejectedPushTokenCleanup> {
  if (devices.length === 0) return { invalidatedTokenCount: 0, cleanupFailed: false };

  try {
    const candidates = await Promise.all(devices.map(async (device) => ({
      device_id: device.id,
      binding_generation: device.binding_generation,
      token_sha256: await sha256Hex(device.push_token as string),
    })));
    const { data, error } = await client.rpc<number>('clear_widget_push_tokens_if_current', {
      p_user_id: userId,
      p_candidates: candidates,
    });
    if (error) {
      console.error('widget-notify push token cleanup failed', error.code);
      return { invalidatedTokenCount: 0, cleanupFailed: true };
    }
    return {
      invalidatedTokenCount: typeof data === 'number' ? data : 0,
      cleanupFailed: false,
    };
  } catch (_error) {
    console.error('widget-notify push token cleanup failed');
    return { invalidatedTokenCount: 0, cleanupFailed: true };
  }
}

serveWithSentry('widget-notify', async (req) => {
  const startedAt = performance.now();
  const origin = req.headers.get('Origin');
  const corsHeaders = getCorsHeaders(origin, 'POST, OPTIONS');
  const responseHeaders = withPrivateNoStoreHeaders(corsHeaders);

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: responseHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, responseHeaders, 405);
  }

  if (!hasServiceRoleConfig()) {
    return jsonResponse(serviceNotConfiguredPayload(), responseHeaders, 503);
  }

  const client = createServiceRoleClient();
  const limits = await loadWidgetLimits(client);
  let rawBody: string;
  try {
    rawBody = await readWidgetRequestText(req);
  } catch (error) {
    if (isWidgetRequestBodyTooLargeError(error)) {
      return jsonResponse(
        { error: 'Request body too large', code: 'REQUEST_BODY_TOO_LARGE' },
        responseHeaders,
        413,
      );
    }
    throw error;
  }
  const webhookSecret = normalizeWidgetWebhookSecret(Deno.env.get('WIDGET_NOTIFY_WEBHOOK_SECRET') ?? null);
  if (!webhookSecret) {
    return jsonResponse({ error: 'Webhook secret is not configured', code: 'WEBHOOK_SECRET_MISSING' }, responseHeaders, 503);
  }

  let verifiedPayload: unknown;
  let webhookId: string | null = null;
  let notifySource: WidgetNotifySource;
  // 2026-04-22 颠覆性压缩 (plan D)：新增 JWT 直调路径。PWA 在 focus 翻转瞬间可并行
  // 调用本函数（带 Authorization: Bearer <user_jwt>）绕过 DB trigger + pg_net 的 ~3s 轮询，
  // 端到端从「ended_at → FCM 抵达」压缩 2-5s。
  //
  // 请求体格式：
  // - Focus: { directNotify: true, focusActive: boolean, focusSessionId: string,
  //            webhookId: string /* 幂等键，由 PWA 生成 uuid */, updatedAt?: string }
  // - BlackBox: { directNotify: true, table: 'black_box_entries', entryId: string,
  //               webhookId: string, updatedAt?: string }
  //
  // JWT verification supplies the owner. Retries reuse their transport's event ID;
  // direct and database events generated for a single write have different IDs.
  const usesStandardWebhookHeaders = hasStandardWebhookHeaders(req);
  const hasBearer = Boolean(req.headers.get('Authorization'));
  let directNotifyUserId: string | null = null;

  if (usesStandardWebhookHeaders) {
    try {
      const webhook = new Webhook(webhookSecret);
      verifiedPayload = webhook.verify(rawBody, Object.fromEntries(req.headers));
      notifySource = 'committed-db-webhook';
      webhookId = asNonEmptyText(req.headers.get('webhook-id'), 256)
        ?? asNonEmptyText(req.headers.get('svix-id'), 256);
    } catch {
      return jsonResponse({ error: 'Invalid webhook signature', code: 'INVALID_SIGNATURE' }, responseHeaders, 401);
    }
  } else if (hasBearer) {
    const authResult = await verifyJwtUser(req);
    if (!authResult) {
      return jsonResponse({ error: 'Invalid user session', code: 'INVALID_JWT' }, responseHeaders, 401);
    }
    let parsedBody: unknown;
    try {
      parsedBody = rawBody.length > 0 ? JSON.parse(rawBody) : null;
    } catch {
      return jsonResponse({ error: 'Malformed direct notify body', code: 'INVALID_PAYLOAD' }, responseHeaders, 400);
    }
    if (!isPlainObject(parsedBody) || parsedBody['directNotify'] !== true) {
      return jsonResponse({ error: 'Direct notify flag required', code: 'INVALID_PAYLOAD' }, responseHeaders, 400);
    }
    notifySource = 'direct-notify';

    const directWebhookId = asNonEmptyText(parsedBody['webhookId'], 256);
    const directTable = asNonEmptyText(parsedBody['table'], 64) ?? 'focus_sessions';
    const updatedAt = asNonEmptyText(parsedBody['updatedAt'], 128) ?? new Date().toISOString();
    if (!directWebhookId) {
      return jsonResponse({ error: 'Direct notify payload invalid', code: 'INVALID_PAYLOAD' }, responseHeaders, 400);
    }

    if (directTable === 'black_box_entries') {
      const entryId = asNonEmptyText(parsedBody['entryId'], 64);
      if (!entryId) {
        return jsonResponse({ error: 'Direct notify payload invalid', code: 'INVALID_PAYLOAD' }, responseHeaders, 400);
      }

      verifiedPayload = {
        type: 'UPDATE' as const,
        table: 'black_box_entries' as const,
        schema: 'public',
        record: {
          id: entryId,
          user_id: authResult.userId,
          updated_at: updatedAt,
        },
        old_record: {
          id: entryId,
          user_id: authResult.userId,
          updated_at: updatedAt,
        },
      };
    } else {
      const focusActiveRaw = parsedBody['focusActive'];
      const focusSessionId = asNonEmptyText(parsedBody['focusSessionId'], 64);
      if (directTable !== 'focus_sessions' || typeof focusActiveRaw !== 'boolean' || !focusSessionId) {
        return jsonResponse({ error: 'Direct notify payload invalid', code: 'INVALID_PAYLOAD' }, responseHeaders, 400);
      }

      const commitState = await readDirectFocusCommitState(
        client,
        authResult.userId,
        focusSessionId,
        focusActiveRaw,
      );
      if (commitState.kind !== 'committed') {
        const reason = commitState.kind === 'state-check-failed'
          ? 'focus-state-check-failed'
          : 'focus-not-committed';
        logWidgetEvent('widget_push_dirty_dropped', {
          userId: authResult.userId,
          webhookId: directWebhookId,
          reason,
          extra: { source: 'direct-notify-focus-preflight' },
        });
        return jsonResponse({
          status: 'deferred',
          reason,
          webhookId: directWebhookId,
        }, responseHeaders, 202);
      }

      // Use the committed row as the revision source. The prior-state marker
      // represents the direct lifecycle transition for the shared throttle rule.
      verifiedPayload = {
        type: 'UPDATE' as const,
        table: 'focus_sessions' as const,
        schema: 'public',
        record: {
          id: focusSessionId,
          user_id: authResult.userId,
          ended_at: commitState.endedAt,
          updated_at: commitState.updatedAt,
        },
        old_record: {
          id: focusSessionId,
          user_id: authResult.userId,
          ended_at: focusActiveRaw ? commitState.updatedAt : null,
          updated_at: commitState.updatedAt,
        },
      };
    }
    webhookId = directWebhookId;
    directNotifyUserId = authResult.userId;
  } else {
    const customWebhook = await verifyCustomWebhook(rawBody, req, webhookSecret);
    if (!customWebhook) {
      return jsonResponse({ error: 'Invalid webhook signature', code: 'INVALID_SIGNATURE' }, responseHeaders, 401);
    }
    verifiedPayload = customWebhook.payload;
    notifySource = 'committed-db-webhook';
    webhookId = customWebhook.eventId;
  }

  const payload = normalizeDatabaseWebhookPayload(verifiedPayload);
  if (!payload || payload.schema !== 'public') {
    return jsonResponse({ error: 'Unsupported webhook payload', code: 'INVALID_PAYLOAD' }, responseHeaders, 400);
  }

  if (!webhookId) {
    return jsonResponse({ error: 'Missing webhook id', code: 'WEBHOOK_ID_REQUIRED' }, responseHeaders, 400);
  }

  const summaryCursor = extractSummaryCursor(payload);
  const durableDispatch = notifySource === 'committed-db-webhook' && !usesStandardWebhookHeaders && payload.durable_dispatch;
  const semanticEventId = buildFocusSemanticEventId(notifySource, payload);
  const beginResult = await beginNotifyEvent(client, webhookId, semanticEventId, payload, summaryCursor, durableDispatch);
  if (durableDispatch && semanticEventId && beginResult.deliveryEventId === semanticEventId) {
    responseHeaders[SEMANTIC_RECEIPT_HEADER] = semanticEventId;
  }
  if (beginResult.kind === 'retry-later') {
    return jsonResponse({
      status: 'processing',
      reason: 'event-in-progress',
      webhookId,
      deliveryEventId: beginResult.deliveryEventId,
      retryAfterSeconds: beginResult.retryAfterSeconds,
    }, responseHeaders, 409, { 'Retry-After': String(beginResult.retryAfterSeconds) });
  }
  if (beginResult.kind === 'duplicate') {
    return jsonResponse({
      status: 'duplicate',
      webhookId,
      deliveryEventId: beginResult.deliveryEventId,
    }, responseHeaders, 200);
  }

  const eventWebhookId = beginResult.claimWebhookId;
  const deliveryEventId = beginResult.deliveryEventId;
  let userId: string | null = null;
  try {
    // directNotify 路径：JWT 已经 authoritative 地给出 user_id，跳过 resolveUserId 的额外 DB 查询，
    // 节省一跳；非 directNotify 仍走原路径（从 webhook payload 反查）。
    userId = directNotifyUserId ?? await resolveUserId(client, payload);
    if (!userId) {
      await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'skipped-no-user', null, summaryCursor);
      logWidgetEvent('widget_push_dirty_dropped', { webhookId, reason: 'no-user' });
      return jsonResponse({ status: 'skipped', reason: 'no-user', webhookId }, responseHeaders, 202);
    }

    const capabilities = await loadWidgetCapabilities(client);
    const nowIso = new Date().toISOString();
    const devices = await loadActiveAndroidDevices(client, userId);
    if (devices.length === 0) {
      await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'skipped-no-devices', userId, summaryCursor);
      logWidgetEvent('widget_push_dirty_dropped', { userId, webhookId, reason: 'no-active-android-devices' });
      return jsonResponse({
        status: 'skipped',
        reason: 'no-active-android-devices',
        webhookId,
        userId: redactId(userId),
      }, responseHeaders, 200);
    }

    const deviceDecisions = devices.map((device) => ({
      device,
      decision: evaluateWidgetCapabilities(capabilities, {
        platform: 'android-widget',
        installationId: device.installation_id,
        deviceId: device.id,
        clientVersion: extractWidgetClientVersion(device.capabilities),
      }),
    }));
    const eligibleDevices = deviceDecisions
      .filter(({ decision }) => decision.widgetEnabled && decision.pushAllowed)
      .map(({ device }) => device);
    const suppressedDecisions = deviceDecisions.filter(({ decision }) => !decision.widgetEnabled || !decision.pushAllowed);
    if (eligibleDevices.length === 0) {
      const suppressedReasons = [...new Set(
        suppressedDecisions.map(({ decision }) => decision.reason ?? (decision.widgetEnabled ? 'push-disabled' : 'widget-disabled')),
      )];
      await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'skipped-disabled', userId, summaryCursor);
      logWidgetEvent('widget_push_dirty_dropped', {
        userId,
        webhookId,
        reason: suppressedReasons[0] ?? 'push-disabled',
        extra: {
          eligibleDeviceCount: 0,
          suppressedDeviceCount: suppressedDecisions.length,
          suppressedReasons: suppressedReasons.join(','),
        },
      });
      return jsonResponse({
        status: 'skipped',
        reason: suppressedReasons[0] ?? 'push-disabled',
        webhookId,
        userId: redactId(userId),
        eligibleDeviceCount: 0,
      }, responseHeaders, 202);
    }

    const previousAcceptances = beginResult.acceptedBindings;
    const remainingDevices = eligibleDevices.filter(device => !previousAcceptances?.has(deviceBindingKey(device)));
    const alreadyAcceptedCount = eligibleDevices.length - remainingDevices.length;
    if (remainingDevices.length === 0) {
      await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'accepted-fanout', userId, summaryCursor);
      return jsonResponse({
        status: 'accepted', deliveryMode: 'fcm-v1', webhookId,
        eligibleDeviceCount: eligibleDevices.length, successCount: alreadyAcceptedCount, failureCount: 0,
      }, responseHeaders, 202);
    }

    const committedFocusChange = isCommittedActiveFocusChange(notifySource, payload);
    // Another event's window cannot settle the outstanding recipients of a partial fanout.
    const hasPartialFanout = (previousAcceptances?.size ?? 0) > 0;
    const throttleBypass = hasPartialFanout || committedFocusChange || shouldBypassNotifyWindow(payload);
    const throttleRow = throttleBypass ? null : await loadNotifyThrottle(client, userId);
    const nowMs = Date.now();
    if (!throttleBypass && isWithinNotifyWindow(throttleRow?.last_notified_at, nowMs)) {
      await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'throttled', userId, summaryCursor);
      logWidgetEvent('widget_push_dirty_dropped', {
        userId,
        webhookId,
        reason: 'deduped-within-window',
      });
      return jsonResponse({
        status: 'skipped',
        reason: 'deduped-within-window',
        webhookId,
        userId: redactId(userId),
        windowSeconds: NOTIFY_WINDOW_SECONDS,
      }, responseHeaders, 202);
    }

    if (!hasConfiguredPushProvider()) {
      await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'provider-unavailable', userId, summaryCursor);
      logWidgetEvent('widget_push_dirty_dropped', { userId, webhookId, reason: 'push-provider-unavailable' });
      return jsonResponse({
        status: 'skipped',
        reason: 'push-provider-unavailable',
        code: 'PUSH_PROVIDER_UNAVAILABLE',
        retryable: false,
        webhookId,
        userId: redactId(userId),
      }, responseHeaders, 202);
    }

    const notifyUserScopeKey = await sha256Hex(`widget-notify-user:${userId}`);
    if (limits.notifyUserPerMinute === 0) {
      await finishNotifyEvent(
        client, eventWebhookId, beginResult.claimUpdatedAt, durableDispatch ? 'quota-disabled' : 'rate-limited', userId, summaryCursor,
      );
      logWidgetEvent('widget_push_dirty_dropped', { userId, webhookId, reason: 'notify-rate-limited', extra: { scope: 'user-zero' } });
      return jsonResponse({
        status: 'skipped',
        reason: 'notify-rate-limited',
        webhookId,
        userId: redactId(userId),
        retryAfterSeconds: limits.blockSeconds,
      }, responseHeaders, 202, { 'Retry-After': String(limits.blockSeconds) });
    }
    const notifyUserLimitResult = await consumeWidgetRateLimit(
      client,
      'user',
      notifyUserScopeKey,
      limits.notifyUserPerMinute,
      limits.blockSeconds,
    );
    if (!notifyUserLimitResult.allowed) {
      await finishNotifyEvent(
        client, eventWebhookId, beginResult.claimUpdatedAt, durableDispatch ? 'rate-deferred' : 'rate-limited', userId, summaryCursor,
      );
      logWidgetEvent('widget_push_dirty_dropped', { userId, webhookId, reason: 'notify-rate-limited', extra: { scope: 'user', retryable: durableDispatch } });
      return jsonResponse({
        status: durableDispatch ? 'retryable-failure' : 'skipped',
        reason: 'notify-rate-limited',
        webhookId,
        userId: redactId(userId),
        retryAfterSeconds: notifyUserLimitResult.retryAfterSeconds,
      }, responseHeaders, durableDispatch ? 429 : 202, { 'Retry-After': String(notifyUserLimitResult.retryAfterSeconds) });
    }

    if (usesStandardWebhookHeaders) {
      const ip = getClientIp(req);
      const notifyIpScopeKey = await sha256Hex(`widget-notify:${ip}`);
      if (limits.notifyIpPerMinute === 0) {
        await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'rate-limited', userId, summaryCursor);
        logWidgetEvent('widget_push_dirty_dropped', { userId, webhookId, reason: 'notify-rate-limited', extra: { scope: 'ip-zero' } });
        return jsonResponse({
          status: 'skipped',
          reason: 'notify-rate-limited',
          webhookId,
          userId: redactId(userId),
          retryAfterSeconds: limits.blockSeconds,
        }, responseHeaders, 202, { 'Retry-After': String(limits.blockSeconds) });
      }

      const ipLimitResult = await consumeWidgetRateLimit(
        client,
        'ip',
        notifyIpScopeKey,
        limits.notifyIpPerMinute,
        limits.blockSeconds,
      );
      if (!ipLimitResult.allowed) {
        await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'rate-limited', userId, summaryCursor);
        logWidgetEvent('widget_push_dirty_dropped', { userId, webhookId, reason: 'notify-rate-limited', extra: { scope: 'ip' } });
        return jsonResponse({
          status: 'skipped',
          reason: 'notify-rate-limited',
          webhookId,
          userId: redactId(userId),
          retryAfterSeconds: ipLimitResult.retryAfterSeconds,
        }, responseHeaders, 202, { 'Retry-After': String(ipLimitResult.retryAfterSeconds) });
      }
    }

    let notifyThrottleClaim: NotifyThrottleClaim | null = null;
    if (!throttleBypass) {
      notifyThrottleClaim = await claimNotifyThrottle(
        client,
        userId,
        eventWebhookId,
        summaryCursor,
        nowIso,
        throttleRow,
      );
      if (notifyThrottleClaim.kind === 'throttled') {
        await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'throttled', userId, summaryCursor);
        logWidgetEvent('widget_push_dirty_dropped', {
          userId,
          webhookId,
          reason: 'deduped-within-window',
        });
        return jsonResponse({
          status: 'skipped',
          reason: 'deduped-within-window',
          webhookId,
          userId: redactId(userId),
          windowSeconds: NOTIFY_WINDOW_SECONDS,
        }, responseHeaders, 202);
      }
    }

    const serviceAccount = loadFcmServiceAccount();
    if (!serviceAccount) {
      // 理论上不会到达此分支：上方 hasConfiguredPushProvider 已校验；防御性回退到 dry-run。
      // 注入后若仍触发，多为 isolate 冷启动缓存了旧环境变量，需要重部署。
      const envDiag = {
        hasProjectId: Boolean(Deno.env.get('FCM_PROJECT_ID')?.trim()),
        hasClientEmail: Boolean(Deno.env.get('FCM_CLIENT_EMAIL')?.trim()),
        hasPrivateKey: Boolean(Deno.env.get('FCM_PRIVATE_KEY')?.trim()),
      };
      await releaseNotifyThrottleBestEffort(client, userId, eventWebhookId, notifyThrottleClaim);
      await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'accepted-dry-run', userId, summaryCursor);
      logWidgetEvent('widget_push_dirty_sent', {
        userId,
        webhookId,
        eligibleDeviceCount: eligibleDevices.length,
        extra: { deliveryMode: 'dry-run', reason: 'service-account-missing', ...envDiag },
      });
      return jsonResponse({
        status: 'accepted',
        deliveryMode: 'dry-run',
        webhookId,
        userId: redactId(userId),
        eligibleDeviceCount: eligibleDevices.length,
      }, responseHeaders, 202);
    }

    const providerRemainingMs = Math.floor(PUSH_PROVIDER_DEADLINE_MS - (performance.now() - startedAt));
    const providerSignal = providerRemainingMs > 0
      ? AbortSignal.timeout(providerRemainingMs)
      : AbortSignal.abort(new DOMException('Widget push provider deadline expired', 'TimeoutError'));
    let accessToken: string;
    try {
      accessToken = await getFcmAccessToken(serviceAccount, providerSignal);
    } catch (tokenError) {
      await releaseNotifyThrottleBestEffort(client, userId, eventWebhookId, notifyThrottleClaim);
      const retryable = tokenError instanceof FcmOAuthTokenError ? tokenError.retryable : true;
      const oauthStatusCode = tokenError instanceof FcmOAuthTokenError ? tokenError.statusCode : null;
      const retryAfterSeconds = retryable ? 15 : 0;
      await finishNotifyEvent(
        client,
        eventWebhookId,
        beginResult.claimUpdatedAt,
        retryable ? 'provider-unavailable' : 'fanout-failed',
        userId,
        summaryCursor,
      );
      logWidgetEvent('widget_push_dirty_dropped', {
        userId,
        webhookId,
        reason: 'push-provider-unavailable',
        extra: {
          deliveryMode: 'fcm-v1',
          phase: 'oauth-token',
          oauthStatusCode,
          retryable,
        },
      });
      return jsonResponse({
        status: retryable ? 'retryable-failure' : 'skipped',
        reason: 'push-provider-unavailable',
        code: 'PUSH_PROVIDER_UNAVAILABLE',
        message: retryable
          ? 'Widget push provider is temporarily unavailable'
          : 'Widget push provider configuration is unavailable',
        retryable,
        ...(retryable ? { retryAfterSeconds } : {}),
        webhookId,
        userId: redactId(userId),
      }, responseHeaders, retryable ? 503 : 202, retryable ? { 'Retry-After': String(retryAfterSeconds) } : undefined);
    }

    const sendWidgetDirty = async (
      device: WidgetDeviceRow,
      accessTokenForSend: string,
    ) => {
      const focusHintForDevice = buildFocusHintPayload({
        source: notifySource === 'direct-notify' && payload.table === 'focus_sessions'
          ? 'verified-direct-focus'
          : notifySource,
        payload,
        eventId: deliveryEventId,
        deviceId: device.id,
        bindingGeneration: device.binding_generation,
      });
      return sendFcmDataPush({
        account: serviceAccount,
        accessToken: accessTokenForSend,
        deviceToken: device.push_token as string,
        signal: providerSignal,
        data: {
          webhookId: deliveryEventId,
          type: 'widget_dirty',
          table: payload.table,
          eventType: payload.type,
          summaryCursor: summaryCursor ?? '',
          action: 'widget-refresh',
          ...(focusHintForDevice ? focusHintForDevice : {}),
        },
      });
    };
    let fanoutResults = await mapWithConcurrency(
      remainingDevices,
      WIDGET_NOTIFY_FCM_CONCURRENCY,
      async (device) => ({ device, result: await sendWidgetDirty(device, accessToken) }),
    );
    const unauthorizedDeviceIds = new Set(
      fanoutResults
        .filter(({ result }) => !result.ok && result.statusCode === 401)
        .map(({ device }) => device.id),
    );
    let refreshedOAuthRetryable = false;
    if (unauthorizedDeviceIds.size > 0) {
      invalidateFcmAccessTokenCache();
      try {
        const refreshedAccessToken = await getFcmAccessToken(serviceAccount, providerSignal);
        const retried = await mapWithConcurrency(
          remainingDevices.filter(device => unauthorizedDeviceIds.has(device.id)),
          WIDGET_NOTIFY_FCM_CONCURRENCY,
          async (device) => ({ device, result: await sendWidgetDirty(device, refreshedAccessToken) }),
        );
        const retriedByDevice = new Map(retried.map(entry => [entry.device.id, entry]));
        fanoutResults = fanoutResults.map(entry => retriedByDevice.get(entry.device.id) ?? entry);
        logWidgetEvent('widget_notify_access_token_refreshed', {
          userId,
          webhookId,
          extra: { retriedDeviceCount: retried.length },
        });
      } catch (refreshError) {
        refreshedOAuthRetryable = refreshError instanceof FcmOAuthTokenError
          ? refreshError.retryable
          : true;
        logWidgetEvent('widget_notify_access_token_refresh_failed', {
          userId,
          webhookId,
          reason: refreshedOAuthRetryable ? 'push-provider-unavailable' : 'push-provider-config-error',
          extra: {
            oauthStatusCode: refreshError instanceof FcmOAuthTokenError
              ? refreshError.statusCode
              : null,
            retryable: refreshedOAuthRetryable,
          },
        });
      }
    }

    // 清理失效 token：unregistered / invalid-token 触发 push_token 置空。
    const rejectedRegistrations = fanoutResults.filter(
      ({ result }) => !result.ok && (result.failure === 'unregistered' || result.failure === 'invalid-token'),
    );
    const pushTokenCleanup = await clearRejectedPushTokens(
      client,
      userId,
      rejectedRegistrations.map(({ device }) => device),
    );
    const invalidatedTokenCount = pushTokenCleanup.invalidatedTokenCount;
    const cleanupFailed = pushTokenCleanup.cleanupFailed;

    const newlyAccepted = fanoutResults.filter(({ result }) => result.ok).map(({ device }) => deviceBindingKey(device));
    const successCount = alreadyAcceptedCount + newlyAccepted.length;
    const failureByReason = fanoutResults.reduce<Record<string, number>>((acc, { result }) => {
      if (!result.ok) {
        const key = result.failure ?? 'provider-error';
        acc[key] = (acc[key] ?? 0) + 1;
      }
      return acc;
    }, {});
    const failureByReasonJson = JSON.stringify(failureByReason);

    const anySuccess = successCount > 0;
    const retryableProviderFailure = refreshedOAuthRetryable || fanoutResults.some(({ result }) =>
      !result.ok && (result.failure === 'provider-unavailable'
        || result.failure === 'provider-quota-exceeded'));
    const quotaLimited = fanoutResults.some(({ result }) =>
      !result.ok && result.failure === 'provider-quota-exceeded');
    const retryAfterSeconds = retryableProviderFailure ? (quotaLimited ? 60 : 15) : 0;
    const finalStatus: WidgetNotifyStatus = retryableProviderFailure
      ? 'provider-unavailable'
      : anySuccess
        ? 'accepted-fanout'
        : 'fanout-failed';
    if (notifyThrottleClaim) {
      if (anySuccess && !retryableProviderFailure) {
        await commitNotifyThrottleBestEffort(client, userId, eventWebhookId, summaryCursor, notifyThrottleClaim, new Date().toISOString());
      } else {
        await releaseNotifyThrottleBestEffort(client, userId, eventWebhookId, notifyThrottleClaim);
      }
    }
    // Keep at most six batches of provider acceptances. A process crash before this commit can still cause a resend.
    const acceptedBindings = durableDispatch && newlyAccepted.length > 0
      ? Array.from(new Set([...(previousAcceptances ?? []), ...newlyAccepted])).slice(-6 * WIDGET_NOTIFY_DEVICE_LIMIT)
      : undefined;
    await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, finalStatus, userId, summaryCursor, acceptedBindings);

    if (anySuccess && !retryableProviderFailure) {
      logWidgetEvent('widget_push_dirty_sent', {
        userId,
        webhookId,
        eligibleDeviceCount: eligibleDevices.length,
        extra: {
          deliveryMode: 'fcm-v1',
          successCount,
          failureCount: eligibleDevices.length - successCount,
          invalidatedTokenCount,
          cleanupFailed,
          suppressedDeviceCount: suppressedDecisions.length,
          failureByReasonJson,
        },
      });
      return jsonResponse({
        status: 'accepted',
        deliveryMode: 'fcm-v1',
        webhookId,
        userId: redactId(userId),
        eligibleDeviceCount: eligibleDevices.length,
        successCount,
        failureCount: eligibleDevices.length - successCount,
        invalidatedTokenCount,
        cleanupFailed,
      }, responseHeaders, 202);
    }

    logWidgetEvent('widget_push_dirty_dropped', {
      userId,
      webhookId,
      reason: retryableProviderFailure ? 'push-provider-unavailable' : 'fanout-failed',
      extra: {
        deliveryMode: 'fcm-v1',
        failureByReasonJson,
        eligibleDeviceCount: eligibleDevices.length,
        successCount,
        failureCount: eligibleDevices.length - successCount,
        invalidatedTokenCount,
        cleanupFailed,
        suppressedDeviceCount: suppressedDecisions.length,
        retryable: retryableProviderFailure,
      },
    });
    return jsonResponse({
      status: retryableProviderFailure ? 'retryable-failure' : 'skipped',
      reason: retryableProviderFailure ? 'push-provider-unavailable' : 'fanout-failed',
      code: 'PUSH_PROVIDER_UNAVAILABLE',
      message: retryableProviderFailure
        ? 'Widget push provider is temporarily unavailable'
        : 'Widget push provider rejected every device token',
      retryable: retryableProviderFailure,
      ...(retryableProviderFailure ? { retryAfterSeconds } : {}),
      webhookId,
      userId: redactId(userId),
      failureByReason,
      eligibleDeviceCount: eligibleDevices.length,
      successCount,
      failureCount: eligibleDevices.length - successCount,
      invalidatedTokenCount,
      cleanupFailed,
    }, responseHeaders, retryableProviderFailure ? 503 : 202,
    retryableProviderFailure ? { 'Retry-After': String(retryAfterSeconds) } : undefined);
  } catch (error) {
    if (error instanceof NotifyAttemptSuperseded) {
      return jsonResponse({ status: 'processing', reason: 'attempt-superseded', webhookId }, responseHeaders, 409);
    }
    try {
      await finishNotifyEvent(client, eventWebhookId, beginResult.claimUpdatedAt, 'internal-error', userId, summaryCursor);
    } catch (finishError) {
      console.error('widget-notify failed-state persist failed', {
        webhookId,
        userId: redactId(userId),
        error: finishError instanceof Error ? finishError.message : String(finishError),
      });
    }
    console.error('widget-notify failed', {
      webhookId,
      userId: redactId(userId),
      error: error instanceof Error ? error.message : String(error),
    });
    return withSentryFailure(
      jsonResponse({ error: 'Internal webhook processing error', code: 'INTERNAL_ERROR' }, responseHeaders, 500),
      error,
    );
  }
});
