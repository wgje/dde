import { serveWithSentry, withSentryFailure } from '../_shared/edge-sentry.ts';

import {
  buildWidgetClientCapabilitiesPatch,
  buildWidgetToken,
  consumeWidgetRateLimit,
  createServiceRoleClient,
  evaluateWidgetCapabilities,
  getClientIp,
  getCorsHeaders,
  hasServiceRoleConfig,
  hasWidgetTokenSigningKey,
  isWidgetRequestBodyTooLargeError,
  jsonResponse,
  loadWidgetCapabilities,
  loadWidgetLimits,
  mergeJsonObjects,
  readWidgetRequestJson,
  serviceNotConfiguredPayload,
  sha256Hex,
  toPublicWidgetCapabilities,
  verifyJwtUser,
  withPrivateNoStoreHeaders,
  type Json,
  type WidgetCapabilities,
} from '../_shared/widget-common.ts';
import {
  BOOTSTRAP_TICKET_LIMITS,
  isCanonicalUuid,
  isPositiveAndroidInt,
  openBootstrapTicket,
  sealBootstrapTicket,
  type BootstrapTicketPayload,
  type BootstrapTicketPhase,
} from './bootstrap-ticket-codec.ts';

const MAX_BODY_BYTES = 16 * 1024;
const WIDGET_DEVICE_SELECT = 'id,user_id,platform,installation_id,secret_hash,token_hash,push_token,push_token_updated_at,capabilities,binding_generation,revoked_at,expires_at,last_bound_user_hash';
const ISSUE_KEYS = new Set([
  'action', 'ticketId', 'deviceId', 'installationId', 'deviceSecret', 'phase',
  'hostInstanceId', 'bootstrapNonce', 'instanceId', 'sizeBucket', 'clientVersion',
  'pendingPushToken', 'originOwnerUserId',
]);
const REDEEM_KEYS = new Set(['action', 'ticketId', 'ticket', 'uninstallFence']);
const HEX64 = /^[0-9a-f]{64}$/;
const RPC_CODE = /^[A-Z][A-Z0-9_]{2,95}$/;
const TICKET_TIMING_MAX_MS = 600_000;

type TicketIssueTimingStages = {
  limitsMs: number | null;
  ipRateLimitMs: number | null;
  deviceRateLimitMs: number | null;
  deviceLookupMs: number | null;
  sealMs: number | null;
};

let widgetLimitsInFlight: ReturnType<typeof loadWidgetLimits> | null = null;

/**
 * Coalesce only in-flight reads. Completed reads are intentionally not reused: a stale higher
 * rate limit after config rollback would weaken enforcement for the cache TTL.
 */
function loadWidgetLimitsShared(client: Client): ReturnType<typeof loadWidgetLimits> {
  if (widgetLimitsInFlight !== null) return widgetLimitsInFlight;
  const pending = loadWidgetLimits(client);
  widgetLimitsInFlight = pending;
  const clear = () => {
    if (widgetLimitsInFlight === pending) widgetLimitsInFlight = null;
  };
  void pending.then(clear, clear);
  return pending;
}

function boundedElapsedMs(startedAt: number): number {
  const elapsed = performance.now() - startedAt;
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 0;
  return Math.min(TICKET_TIMING_MAX_MS, Math.round(elapsed));
}

function classifyIssueTimingOutcome(error: unknown): string {
  if (!(error instanceof RequestError)) return 'failed';
  if (error.status === 429) return 'rate-limited';
  if (error.status === 409) return 'conflict';
  if (error.status === 503) return 'unavailable';
  return error.status >= 500 ? 'failed' : 'rejected';
}

function emitIssueTiming(
  phase: BootstrapTicketPhase,
  outcome: string,
  startedAt: number,
  stages: TicketIssueTimingStages,
): void {
  const payload = {
    surface: 'edge',
    phase,
    outcome,
    totalMs: boundedElapsedMs(startedAt),
    stages: {
      limitsMs: stages.limitsMs,
      ipRateLimitMs: stages.ipRateLimitMs,
      deviceRateLimitMs: stages.deviceRateLimitMs,
      deviceLookupMs: stages.deviceLookupMs,
      sealMs: stages.sealMs,
    },
  };
  console.log(`[WidgetTelemetry] widget_ticket_issue_timing ${JSON.stringify(payload)}`);
}

type Client = ReturnType<typeof createServiceRoleClient>;
type DeviceRow = {
  id: string;
  user_id: string;
  platform: string;
  installation_id: string;
  secret_hash: string;
  token_hash?: string | null;
  push_token: string | null;
  push_token_updated_at?: string | null;
  capabilities: Json;
  binding_generation: number;
  revoked_at: string | null;
  expires_at: string;
  last_bound_user_hash: string;
};

interface IssueRequest {
  ticketId: string;
  deviceId: string;
  installationId: string;
  deviceSecret: string;
  phase: BootstrapTicketPhase;
  hostInstanceId: string;
  bootstrapNonce: string;
  instanceId: string;
  sizeBucket: string;
  clientVersion: string;
  pendingPushToken: string | null;
  originOwnerUserId: string | null;
}

interface RedeemRequest {
  ticketId: string;
  ticket: string;
  uninstallFence: boolean;
}

interface RpcFailure {
  status: number;
  code: string;
  error: string;
  bindingGeneration?: number;
}

interface RegisterReceipt {
  instanceId: string;
  bindingGeneration: number;
  expiresAt: string;
  tokenHash: string;
  activationId?: string;
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'RequestError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: Set<string>): void {
  if (Object.keys(value).some(key => !allowed.has(key))) {
    throw new RequestError(400, 'INVALID_TICKET_REQUEST', 'Invalid widget bootstrap request');
  }
}

function requiredUuid(value: unknown): string {
  if (!isCanonicalUuid(value)) {
    throw new RequestError(400, 'INVALID_TICKET_REQUEST', 'Invalid widget bootstrap request');
  }
  return value;
}

function requiredText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new RequestError(400, 'INVALID_TICKET_REQUEST', 'Invalid widget bootstrap request');
  }
  const text = value.trim();
  if (!text || text.length > maxLength) {
    throw new RequestError(400, 'INVALID_TICKET_REQUEST', 'Invalid widget bootstrap request');
  }
  return text;
}

function optionalUuid(value: unknown): string | null {
  if (value === null) return null;
  return requiredUuid(value);
}

function normalizePushToken(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 4_096) {
    throw new RequestError(400, 'INVALID_TICKET_REQUEST', 'Invalid widget bootstrap request');
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function parseIssueRequest(body: Record<string, unknown>): IssueRequest {
  assertOnlyKeys(body, ISSUE_KEYS);
  if (body.action !== 'issue') {
    throw new RequestError(400, 'INVALID_ACTION', 'Unsupported widget bootstrap action');
  }
  const phase = body.phase;
  if (phase !== 'owner-context' && phase !== 'register') {
    throw new RequestError(400, 'INVALID_TICKET_REQUEST', 'Invalid widget bootstrap request');
  }
  if (!isPositiveAndroidInt(body.hostInstanceId)) {
    throw new RequestError(400, 'INVALID_TICKET_REQUEST', 'Invalid widget bootstrap request');
  }
  if (typeof body.deviceSecret !== 'string') {
    throw new RequestError(400, 'DEVICE_SECRET_REQUIRED', 'deviceSecret is required');
  }
  const deviceSecret = body.deviceSecret.trim();
  if (deviceSecret.length < 16 || deviceSecret.length > 128) {
    throw new RequestError(400, 'DEVICE_SECRET_INVALID', 'deviceSecret is invalid');
  }
  const originOwnerUserId = optionalUuid(body.originOwnerUserId);
  if (phase === 'register' && originOwnerUserId === null) {
    throw new RequestError(400, 'INVALID_TICKET_REQUEST', 'Invalid widget bootstrap request');
  }
  return {
    ticketId: requiredUuid(body.ticketId),
    deviceId: requiredUuid(body.deviceId),
    installationId: requiredUuid(body.installationId),
    deviceSecret,
    phase,
    hostInstanceId: body.hostInstanceId,
    bootstrapNonce: requiredUuid(body.bootstrapNonce),
    instanceId: requiredUuid(body.instanceId),
    sizeBucket: requiredText(body.sizeBucket, 32),
    clientVersion: requiredText(body.clientVersion, 128),
    pendingPushToken: normalizePushToken(body.pendingPushToken),
    originOwnerUserId,
  };
}

function parseRedeemRequest(body: Record<string, unknown>): RedeemRequest {
  assertOnlyKeys(body, REDEEM_KEYS);
  if (body.action !== 'redeem') {
    throw new RequestError(400, 'INVALID_ACTION', 'Unsupported widget bootstrap action');
  }
  if (typeof body.ticket !== 'string'
    || body.ticket.length === 0
    || body.ticket.length > BOOTSTRAP_TICKET_LIMITS.maxLength) {
    throw new RequestError(400, 'INVALID_TICKET', 'Invalid widget bootstrap ticket');
  }
  if (body.uninstallFence !== undefined && body.uninstallFence !== true) {
    throw new RequestError(400, 'INVALID_ACTIVATION_ID', 'Invalid widget uninstall fence capability');
  }
  return {
    ticketId: requiredUuid(body.ticketId),
    ticket: body.ticket,
    uninstallFence: body.uninstallFence === true,
  };
}

function requireSigningKey(): string {
  if (!hasWidgetTokenSigningKey()) {
    throw new RequestError(503, 'WIDGET_TOKEN_SIGNING_UNAVAILABLE', 'Widget token signing is unavailable');
  }
  return Deno.env.get('WIDGET_TOKEN_SIGNING_KEY') ?? '';
}

async function enforceRateLimit(
  client: Client,
  scope: 'device' | 'user' | 'ip',
  key: string,
  maxCalls: number,
  blockSeconds: number,
): Promise<void> {
  const result = await consumeWidgetRateLimit(client, scope, key, maxCalls, blockSeconds);
  if (!result.allowed) {
    throw new RequestError(
      429,
      'RATE_LIMITED',
      'Too many widget bootstrap requests',
      result.retryAfterSeconds,
    );
  }
}

async function findDeviceByInstallation(client: Client, installationId: string): Promise<DeviceRow | null> {
  const { data, error } = await client
    .from('widget_devices')
    .select(WIDGET_DEVICE_SELECT)
    .eq('platform', 'android-widget')
    .eq('installation_id', installationId)
    .maybeSingle();
  if (error) throw new RequestError(500, 'WIDGET_DEVICE_LOOKUP_FAILED', 'Failed to inspect widget device');
  return (data as DeviceRow | null) ?? null;
}

async function findDeviceById(client: Client, deviceId: string): Promise<DeviceRow | null> {
  const { data, error } = await client
    .from('widget_devices')
    .select(WIDGET_DEVICE_SELECT)
    .eq('id', deviceId)
    .maybeSingle();
  if (error) throw new RequestError(500, 'WIDGET_DEVICE_LOOKUP_FAILED', 'Failed to inspect widget device');
  return (data as DeviceRow | null) ?? null;
}

async function findDevice(
  client: Client,
  deviceId: string,
  installationId: string,
): Promise<DeviceRow | null> {
  const [byInstallation, byId] = await Promise.all([
    findDeviceByInstallation(client, installationId),
    findDeviceById(client, deviceId),
  ]);
  if (byInstallation && byId && byInstallation.id !== byId.id) {
    throw new RequestError(409, 'WIDGET_DEVICE_IDENTITY_CONFLICT', 'Widget device identity conflict');
  }
  const existing = byInstallation ?? byId;
  if (existing && (existing.id !== deviceId
    || existing.installation_id !== installationId
    || existing.platform !== 'android-widget')) {
    throw new RequestError(409, 'WIDGET_DEVICE_IDENTITY_CONFLICT', 'Widget device identity conflict');
  }
  return existing;
}

async function handleIssue(
  req: Request,
  client: Client,
  request: IssueRequest,
  headers: Record<string, string>,
): Promise<Response> {
  const startedAt = performance.now();
  const stages: TicketIssueTimingStages = {
    limitsMs: null,
    ipRateLimitMs: null,
    deviceRateLimitMs: null,
    deviceLookupMs: null,
    sealMs: null,
  };
  let outcome = 'failed';
  try {
    const signingKey = requireSigningKey();
    const limitsStartedAt = performance.now();
    const limits = await loadWidgetLimitsShared(client);
    stages.limitsMs = boundedElapsedMs(limitsStartedAt);

    const ipLimitStartedAt = performance.now();
    try {
      await enforceRateLimit(
        client,
        'ip',
        await sha256Hex(`widget-bootstrap-ticket-ip:${getClientIp(req)}`),
        limits.registerIpPerMinute,
        limits.blockSeconds,
      );
    } finally {
      stages.ipRateLimitMs = boundedElapsedMs(ipLimitStartedAt);
    }

    // IP rejection must not consume device quota. After that boundary, overlap the
    // existing device charge with read-only lookup, preserving error priority.
    const deviceRateKey = await sha256Hex(`widget-bootstrap-ticket-device:${request.deviceId}`);
    const deviceLimitStartedAt = performance.now();
    const deviceLimit = enforceRateLimit(
      client, 'device', deviceRateKey, limits.registerUserPerMinute, limits.blockSeconds,
    );
    // Attach both handlers immediately: a denied quota must not await a slow read,
    // and a lookup rejection must remain handled even when quota returns first.
    const deviceLookupStartedAt = performance.now();
    const deviceLookup = findDevice(client, request.deviceId, request.installationId).then(
      value => ({ ok: true as const, value, elapsedMs: boundedElapsedMs(deviceLookupStartedAt) }),
      error => ({ ok: false as const, error, elapsedMs: boundedElapsedMs(deviceLookupStartedAt) }),
    );
    try {
      await deviceLimit;
    } finally {
      stages.deviceRateLimitMs = boundedElapsedMs(deviceLimitStartedAt);
    }
    const lookup = await deviceLookup;
    stages.deviceLookupMs = lookup.elapsedMs;
    if (!lookup.ok) throw lookup.error;
    const existing = lookup.value;
    const secretHash = await sha256Hex(request.deviceSecret);
    if (existing && existing.secret_hash !== secretHash) {
      throw new RequestError(409, 'WIDGET_DEVICE_IDENTITY_CONFLICT', 'Widget device identity conflict');
    }

    const nowMs = Date.now();
    const payload: BootstrapTicketPayload = {
      v: 1,
      ticketId: request.ticketId,
      phase: request.phase,
      deviceId: request.deviceId,
      installationId: request.installationId,
      hostInstanceId: request.hostInstanceId,
      bootstrapNonce: request.bootstrapNonce,
      instanceId: request.instanceId,
      sizeBucket: request.sizeBucket,
      clientVersion: request.clientVersion,
      pendingPushToken: request.pendingPushToken,
      originOwnerUserId: request.originOwnerUserId,
      secretHash,
      deviceOwnerUserId: existing?.user_id ?? null,
      deviceBindingGeneration: existing?.binding_generation ?? null,
      deviceTokenHash: existing?.token_hash ?? null,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + BOOTSTRAP_TICKET_LIMITS.ttlMs,
    };
    const sealStartedAt = performance.now();
    const ticket = await sealBootstrapTicket(payload, signingKey, nowMs);
    stages.sealMs = boundedElapsedMs(sealStartedAt);
    outcome = 'issued';
    return jsonResponse({
      ok: true,
      protocolVersion: 3,
      ticketId: request.ticketId,
      ticket,
      phase: request.phase,
      deviceId: request.deviceId,
      installationId: request.installationId,
      hostInstanceId: request.hostInstanceId,
      bootstrapNonce: request.bootstrapNonce,
      instanceId: request.instanceId,
      originOwnerUserId: request.originOwnerUserId,
      expiresAtMs: payload.expiresAtMs,
    }, headers, 200);
  } catch (error) {
    outcome = classifyIssueTimingOutcome(error);
    throw error;
  } finally {
    emitIssueTiming(request.phase, outcome, startedAt, stages);
  }
}

function readRpcFailure(value: unknown): RpcFailure | null {
  if (!isRecord(value) || value.ok !== false) return null;
  const status = value.status;
  const code = value.code;
  const error = value.error;
  if (!Number.isInteger(status) || (status as number) < 400 || (status as number) > 499
    || typeof code !== 'string' || !RPC_CODE.test(code)
    || typeof error !== 'string' || !error || error.length > 512) {
    return null;
  }
  const generation = value.binding_generation ?? value.bindingGeneration;
  return {
    status: status as number,
    code,
    error,
    ...(Number.isInteger(generation) && (generation as number) >= 1
      ? { bindingGeneration: generation as number }
      : {}),
  };
}

function rpcFailureResponse(failure: RpcFailure, headers: Record<string, string>): Response {
  return jsonResponse({
    error: failure.error,
    code: failure.code,
    ...(failure.bindingGeneration ? { bindingGeneration: failure.bindingGeneration } : {}),
  }, headers, failure.status);
}

function assertContextResult(
  value: unknown,
  ticket: BootstrapTicketPayload,
  ownerUserId: string,
): Record<string, unknown> {
  if (!isRecord(value) || value.ok !== true || value.protocolVersion !== 3
    || value.phase !== 'owner-context'
    || value.ticketId !== ticket.ticketId
    || value.ownerUserId !== ownerUserId
    || value.deviceId !== ticket.deviceId
    || value.installationId !== ticket.installationId
    || value.hostInstanceId !== ticket.hostInstanceId
    || value.bootstrapNonce !== ticket.bootstrapNonce
    || (value.instanceId !== null && !isCanonicalUuid(value.instanceId))) {
    throw new RequestError(500, 'TICKET_RESULT_INVALID', 'Widget bootstrap result is invalid');
  }
  return {
    ok: true,
    protocolVersion: 3,
    phase: 'owner-context',
    ticketId: ticket.ticketId,
    ownerUserId,
    deviceId: ticket.deviceId,
    installationId: ticket.installationId,
    hostInstanceId: ticket.hostInstanceId,
    bootstrapNonce: ticket.bootstrapNonce,
    instanceId: value.instanceId,
  };
}

function assertRegisterReceipt(
  value: unknown,
  ticket: BootstrapTicketPayload,
  ownerUserId: string,
): RegisterReceipt {
  if (!isRecord(value) || value.ok !== true || value.protocolVersion !== 3
    || value.phase !== 'register'
    || value.ticketId !== ticket.ticketId
    || value.ownerUserId !== ownerUserId
    || value.deviceId !== ticket.deviceId
    || value.installationId !== ticket.installationId
    || value.hostInstanceId !== ticket.hostInstanceId
    || value.bootstrapNonce !== ticket.bootstrapNonce
    || value.instanceId !== ticket.instanceId
    || (value.activationId !== undefined && value.activationId !== ticket.bootstrapNonce)
    || !Number.isInteger(value.bindingGeneration) || (value.bindingGeneration as number) < 1
    || (value.bindingGeneration as number) > 2_147_483_647
    || typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt))
    || typeof value.tokenHash !== 'string' || !HEX64.test(value.tokenHash)) {
    throw new RequestError(500, 'TICKET_RESULT_INVALID', 'Widget bootstrap result is invalid');
  }
  return {
    instanceId: value.instanceId as string,
    bindingGeneration: value.bindingGeneration as number,
    expiresAt: value.expiresAt,
    tokenHash: value.tokenHash,
    ...(value.activationId === ticket.bootstrapNonce ? { activationId: ticket.bootstrapNonce } : {}),
  };
}

async function buildRegisterSuccess(
  receipt: RegisterReceipt,
  ticket: BootstrapTicketPayload,
  ownerUserId: string,
  capabilities: WidgetCapabilities,
): Promise<Record<string, unknown>> {
  const widgetToken = await buildWidgetToken({
    userId: ownerUserId,
    installationId: ticket.installationId,
    platform: 'android-widget',
    deviceId: ticket.deviceId,
    bindingGeneration: receipt.bindingGeneration,
    deviceSecretHash: ticket.secretHash,
  });
  const tokenHash = await sha256Hex(widgetToken);
  if (tokenHash !== receipt.tokenHash) {
    throw new RequestError(
      409,
      'WIDGET_BOOTSTRAP_REPLAY_SIGNER_CHANGED',
      'Widget bootstrap receipt cannot be reproduced with the current signing key',
    );
  }
  return {
    ok: true,
    protocolVersion: 3,
    phase: 'register',
    ticketId: ticket.ticketId,
    ownerUserId,
    deviceId: ticket.deviceId,
    installationId: ticket.installationId,
    hostInstanceId: ticket.hostInstanceId,
    bootstrapNonce: ticket.bootstrapNonce,
    instance: { id: receipt.instanceId },
    ...(receipt.activationId === undefined ? {} : { activationId: receipt.activationId }),
    bindingGeneration: receipt.bindingGeneration,
    expiresAt: receipt.expiresAt,
    widgetToken,
    capabilities,
  };
}

async function prepareBinding(
  client: Client,
  ticket: BootstrapTicketPayload,
  ownerUserId: string,
  limits: { tokenTtlDays: number },
  pushAllowed: boolean,
): Promise<{
  devicePatch: Record<string, unknown>;
  observedDevice: Record<string, unknown> | null;
  instancePatch: Record<string, unknown>;
}> {
  const existing = await findDevice(client, ticket.deviceId, ticket.installationId);
  if (existing && existing.secret_hash !== ticket.secretHash) {
    throw new RequestError(409, 'WIDGET_DEVICE_IDENTITY_CONFLICT', 'Widget device identity conflict');
  }
  const now = new Date();
  const existingExpiresAt = existing ? Date.parse(existing.expires_at) : Number.NaN;
  const needsRotation = existing
    ? existing.user_id !== ownerUserId
      || existing.secret_hash !== ticket.secretHash
      || existing.revoked_at !== null
      || !Number.isFinite(existingExpiresAt)
      || existingExpiresAt <= now.getTime()
    : false;
  const bindingGeneration = existing
    ? (needsRotation ? existing.binding_generation + 1 : existing.binding_generation)
    : 1;
  if (bindingGeneration > 2_147_483_647) {
    throw new RequestError(409, 'WIDGET_BINDING_GENERATION_EXHAUSTED', 'Widget binding generation is exhausted');
  }
  const expiresAt = new Date(now.getTime() + limits.tokenTtlDays * 24 * 60 * 60 * 1000).toISOString();
  const widgetToken = await buildWidgetToken({
    userId: ownerUserId,
    installationId: ticket.installationId,
    platform: 'android-widget',
    deviceId: ticket.deviceId,
    bindingGeneration,
    deviceSecretHash: ticket.secretHash,
  });
  const tokenHash = await sha256Hex(widgetToken);
  const capabilities = mergeJsonObjects(
    existing?.capabilities ?? null,
    buildWidgetClientCapabilitiesPatch({
      platform: 'android-widget',
      clientVersion: ticket.clientVersion,
      clientSurface: 'android-host',
      supportsPush: null,
      observedAt: now.toISOString(),
    }),
  );
  const devicePatch: Record<string, unknown> = {
    action: needsRotation ? 'rotate' : 'register',
    id: ticket.deviceId,
    user_id: ownerUserId,
    platform: 'android-widget',
    installation_id: ticket.installationId,
    secret_hash: ticket.secretHash,
    token_hash: tokenHash,
    capabilities,
    binding_generation: bindingGeneration,
    expires_at: expiresAt,
    last_bound_user_hash: await sha256Hex(ownerUserId),
    ...(pushAllowed && ticket.pendingPushToken !== null ? { push_token: ticket.pendingPushToken } : {}),
  };
  const observedDevice = existing
    ? {
        id: existing.id,
        user_id: existing.user_id,
        platform: existing.platform,
        installation_id: existing.installation_id,
        binding_generation: existing.binding_generation,
        token_hash: existing.token_hash ?? null,
        secret_hash: existing.secret_hash,
        revoked_at: existing.revoked_at,
        expires_at: existing.expires_at,
      }
    : null;
  const instancePatch: Record<string, unknown> = {
    id: ticket.instanceId,
    host_instance_id: ticket.hostInstanceId,
    size_bucket: ticket.sizeBucket,
    config_scope: 'global-summary',
    privacy_mode: 'minimal',
    binding_generation: bindingGeneration,
  };
  return { devicePatch, observedDevice, instancePatch };
}

type TicketRedeemTrace = {
  phase: BootstrapTicketPhase | 'unknown';
  stage: 'auth' | 'config' | 'ip-rate-limit' | 'ticket-proof' | 'owner-check' | 'user-rate-limit'
    | 'context-settlement' | 'register-inspect' | 'register-capabilities' | 'register-replay'
    | 'register-prepare' | 'register-settlement';
};

async function redeemWithTiming(
  req: Request,
  request: RedeemRequest,
  headers: Record<string, string>,
): Promise<Response> {
  const startedAt = performance.now();
  const trace: TicketRedeemTrace = { phase: 'unknown', stage: 'auth' };
  let status = 500;
  try {
    const response = await handleRedeem(req, request, headers, trace);
    status = response.status;
    return response;
  } catch (error) {
    if (error instanceof RequestError) status = error.status;
    throw error;
  } finally {
    const payload = { surface: 'edge', phase: trace.phase, stage: trace.stage, status, totalMs: boundedElapsedMs(startedAt) };
    console.log(`[WidgetTelemetry] widget_ticket_redeem_timing ${JSON.stringify(payload)}`);
  }
}

async function handleRedeem(
  req: Request,
  request: RedeemRequest,
  headers: Record<string, string>,
  trace: TicketRedeemTrace,
): Promise<Response> {
  let auth: { userId: string } | null;
  try {
    auth = await verifyJwtUser(req);
  } catch {
    throw new RequestError(500, 'AUTH_CHECK_FAILED', 'Failed to verify widget bootstrap owner');
  }
  if (!auth) {
    throw new RequestError(401, 'AUTH_REQUIRED', 'Unauthorized');
  }
  trace.stage = 'config';
  const signingKey = requireSigningKey();
  // Construct privileged RPC authority in this lexical flow, once and only after JWT verification.
  const client = createServiceRoleClient();
  const limits = await loadWidgetLimitsShared(client);
  trace.stage = 'ip-rate-limit';
  await enforceRateLimit(
    client,
    'ip',
    await sha256Hex(`widget-bootstrap-ticket-redeem-ip:${getClientIp(req)}`),
    limits.registerIpPerMinute,
    limits.blockSeconds,
  );

  trace.stage = 'ticket-proof';
  let ticket: BootstrapTicketPayload;
  try {
    ticket = await openBootstrapTicket(request.ticket, signingKey);
  } catch {
    throw new RequestError(400, 'INVALID_TICKET', 'Invalid widget bootstrap ticket');
  }
  if (request.ticketId !== ticket.ticketId) {
    throw new RequestError(400, 'TICKET_ID_MISMATCH', 'Widget bootstrap ticket identity does not match');
  }
  trace.phase = ticket.phase;
  if (request.uninstallFence && ticket.phase !== 'register') {
    throw new RequestError(400, 'INVALID_ACTIVATION_ID', 'Widget activation requires a register ticket');
  }
  trace.stage = 'owner-check';
  if (ticket.phase === 'register') {
    if (ticket.originOwnerUserId !== auth.userId) {
      throw new RequestError(409, 'WIDGET_BOOTSTRAP_OWNER_MISMATCH', 'Widget bootstrap owner does not match');
    }
  } else if (ticket.originOwnerUserId !== null && ticket.originOwnerUserId !== auth.userId) {
    throw new RequestError(409, 'WIDGET_BOOTSTRAP_OWNER_MISMATCH', 'Widget bootstrap owner does not match');
  }
  trace.stage = 'user-rate-limit';
  await enforceRateLimit(
    client,
    'user',
    await sha256Hex(`widget-bootstrap-ticket-redeem-user:${auth.userId}`),
    limits.registerUserPerMinute,
    limits.blockSeconds,
  );

  if (ticket.phase === 'owner-context') {
    trace.stage = 'context-settlement';
    const { data, error } = await client.rpc('redeem_widget_bootstrap_context', {
      p_ticket: ticket,
      p_user_id: auth.userId,
    });
    if (error) {
      throw new RequestError(500, 'TICKET_REDEEM_FAILED', 'Failed to redeem widget bootstrap ticket');
    }
    const failure = readRpcFailure(data);
    if (failure) return rpcFailureResponse(failure, headers);
    return jsonResponse(assertContextResult(data, ticket, auth.userId), headers, 200);
  }

  trace.stage = 'register-inspect';
  const inspect = await client.rpc('inspect_widget_bootstrap_ticket', {
    p_ticket: ticket,
    p_user_id: auth.userId,
  });
  if (inspect.error) {
    throw new RequestError(500, 'TICKET_INSPECT_FAILED', 'Failed to inspect widget bootstrap ticket');
  }
  const inspectFailure = readRpcFailure(inspect.data);
  if (inspectFailure) return rpcFailureResponse(inspectFailure, headers);
  if (!isRecord(inspect.data) || inspect.data.ok !== true || typeof inspect.data.consumed !== 'boolean') {
    throw new RequestError(500, 'TICKET_RESULT_INVALID', 'Widget bootstrap result is invalid');
  }

  trace.stage = 'register-capabilities';
  const capabilitiesConfig = await loadWidgetCapabilities(client);
  const decision = evaluateWidgetCapabilities(capabilitiesConfig, {
    platform: 'android-widget',
    installationId: ticket.installationId,
    deviceId: ticket.deviceId,
    clientVersion: ticket.clientVersion,
  });
  const publicCapabilities = toPublicWidgetCapabilities(decision);

  if (inspect.data.consumed) {
    trace.stage = 'register-replay';
    const receipt = assertRegisterReceipt(inspect.data.result, ticket, auth.userId);
    if (request.uninstallFence && receipt.activationId !== ticket.bootstrapNonce) {
      throw new RequestError(409, 'WIDGET_ACTIVATION_MISMATCH', 'Start a fresh widget registration');
    }
    return jsonResponse(
      await buildRegisterSuccess(receipt, ticket, auth.userId, publicCapabilities),
      headers,
      200,
    );
  }

  if (!decision.widgetEnabled || !decision.installAllowed) {
    const code = decision.widgetEnabled ? 'WIDGET_INSTALL_DISABLED' : 'WIDGET_DISABLED';
    return jsonResponse({
      error: decision.widgetEnabled
        ? 'Widget install is currently disabled'
        : 'Widget backend is currently disabled',
      code,
      capabilities: publicCapabilities,
    }, headers, 503);
  }

  trace.stage = 'register-prepare';
  const prepared = await prepareBinding(client, ticket, auth.userId, limits, decision.pushAllowed);
  trace.stage = 'register-settlement';
  const apply = await client.rpc('apply_widget_bootstrap_ticket_binding', {
    p_ticket: ticket,
    p_user_id: auth.userId,
    p_device_patch: prepared.devicePatch,
    p_observed_device: prepared.observedDevice,
    p_instance: {
      ...prepared.instancePatch,
      ...(request.uninstallFence ? { activation_id: ticket.bootstrapNonce } : {}),
    },
  });
  if (apply.error) {
    throw new RequestError(500, 'TICKET_REDEEM_FAILED', 'Failed to redeem widget bootstrap ticket');
  }
  const applyFailure = readRpcFailure(apply.data);
  if (applyFailure) return rpcFailureResponse(applyFailure, headers);
  const receipt = assertRegisterReceipt(apply.data, ticket, auth.userId);
  if (request.uninstallFence && receipt.activationId !== ticket.bootstrapNonce) {
    throw new RequestError(409, 'WIDGET_ACTIVATION_MISMATCH', 'Start a fresh widget registration');
  }
  return jsonResponse(
    await buildRegisterSuccess(receipt, ticket, auth.userId, publicCapabilities),
    headers,
    200,
  );
}

serveWithSentry('widget-bootstrap-ticket', async (req: Request) => {
  const corsHeaders = getCorsHeaders(req.headers.get('Origin'), 'POST, OPTIONS');
  const headers = withPrivateNoStoreHeaders(corsHeaders);
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, headers, 405);
  }
  if (!hasServiceRoleConfig()) {
    return jsonResponse(serviceNotConfiguredPayload(), headers, 503);
  }

  try {
    const body = await readWidgetRequestJson<unknown>(req, MAX_BODY_BYTES);
    if (!isRecord(body)) {
      throw new RequestError(400, 'INVALID_JSON_BODY', 'Invalid JSON body');
    }
    if (body.action === 'issue') {
      const request = parseIssueRequest(body);
      return await handleIssue(req, createServiceRoleClient(), request, headers);
    }
    if (body.action === 'redeem') {
      const request = parseRedeemRequest(body);
      return await redeemWithTiming(req, request, headers);
    }
    throw new RequestError(400, 'INVALID_ACTION', 'Unsupported widget bootstrap action');
  } catch (error) {
    if (error instanceof RequestError) {
      return jsonResponse({
        error: error.message,
        code: error.code,
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      }, headers, error.status);
    }
    if (isWidgetRequestBodyTooLargeError(error)) {
      return jsonResponse({
        error: 'Request body too large',
        code: 'REQUEST_BODY_TOO_LARGE',
      }, headers, 413);
    }
    if (error instanceof SyntaxError) {
      return jsonResponse({ error: 'Invalid JSON body', code: 'INVALID_JSON' }, headers, 400);
    }
    console.error('[WidgetBootstrapTicket] request failed');
    return withSentryFailure(
      jsonResponse({
        error: 'Widget bootstrap request failed',
        code: 'WIDGET_BOOTSTRAP_FAILED',
      }, headers, 500),
      error,
    );
  }
});
