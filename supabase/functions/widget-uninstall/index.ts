import {
  consumeWidgetRateLimit,
  createServiceRoleClient,
  getBearerToken,
  getCorsHeaders,
  hasServiceRoleConfig,
  isUuidLike,
  isWidgetRequestBodyTooLargeError,
  jsonResponse,
  loadWidgetLimits,
  logWidgetEvent,
  normalizeWidgetPlatform,
  readWidgetRequestJson,
  redactId,
  serviceNotConfiguredPayload,
  sha256Hex,
  withPrivateNoStoreHeaders,
  type WidgetPlatform,
} from '../_shared/widget-common.ts';

interface WidgetDeviceRow {
  id: string;
  user_id: string;
  platform: WidgetPlatform;
  installation_id: string;
  secret_hash: string;
  token_hash: string | null;
  binding_generation: number;
  revoked_at: string | null;
  expires_at: string;
}

interface WidgetUninstallRequest {
  action?: string;
  deviceId?: string;
  installationId?: string;
  deviceSecret?: string;
  platform?: WidgetPlatform;
  bindingGeneration?: number;
  instanceId?: string;
  hostInstanceId?: string;
  sizeBucket?: string;
  operationId?: string;
  activationId?: string;
}

type UninstallSettlementStatus =
  | 'uninstalled'
  | 'already_uninstalled'
  | 'stale_binding'
  | 'instance_conflict'
  | 'instance_not_found'
  | 'activation_mismatch';

interface UninstallSettlementRow {
  status?: UninstallSettlementStatus;
}

type SupabaseAdminClient = ReturnType<typeof createServiceRoleClient>;

const WIDGET_DEVICE_SELECT =
  'id,user_id,platform,installation_id,secret_hash,token_hash,binding_generation,revoked_at,expires_at';

function errorResponse(headers: Record<string, string>, status: number, code: string, error: string): Response {
  return jsonResponse({ ok: false, code, error }, headers, status);
}

function isNonEmptyText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

async function loadDeviceByTokenHash(
  client: SupabaseAdminClient,
  tokenHash: string,
): Promise<WidgetDeviceRow | null> {
  const { data, error } = await client
    .from('widget_devices')
    .select(WIDGET_DEVICE_SELECT)
    .eq('token_hash', tokenHash)
    .maybeSingle();
  if (error) throw new Error(`load widget device by token_hash failed: ${error.message}`);
  return (data as unknown as WidgetDeviceRow | null) ?? null;
}

Deno.serve(async (req: Request) => {
  const corsHeaders = getCorsHeaders(req.headers.get('Origin'), 'POST, OPTIONS');
  const responseHeaders = withPrivateNoStoreHeaders(corsHeaders);

  if (req.method === 'OPTIONS') return new Response('ok', { headers: responseHeaders });
  if (req.method !== 'POST') {
    return errorResponse(responseHeaders, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
  }
  if (!hasServiceRoleConfig()) {
    return jsonResponse(serviceNotConfiguredPayload(), responseHeaders, 503);
  }

  let body: WidgetUninstallRequest;
  try {
    body = await readWidgetRequestJson<WidgetUninstallRequest>(req);
  } catch (error) {
    if (isWidgetRequestBodyTooLargeError(error)) {
      return errorResponse(responseHeaders, 413, 'REQUEST_BODY_TOO_LARGE', 'Request body too large');
    }
    return errorResponse(responseHeaders, 400, 'INVALID_JSON', 'Invalid JSON body');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse(responseHeaders, 400, 'INVALID_JSON_BODY', 'Invalid JSON body');
  }
  if (body.action !== 'uninstall-instance') {
    return errorResponse(responseHeaders, 400, 'INVALID_ACTION', 'action must be uninstall-instance');
  }

  const token = getBearerToken(req);
  if (!isNonEmptyText(token, 4096)) {
    return errorResponse(responseHeaders, 401, 'WIDGET_TOKEN_REQUIRED', 'Widget token is required');
  }
  const platform = normalizeWidgetPlatform(body.platform);
  if (!platform) {
    return errorResponse(responseHeaders, 400, 'INVALID_PLATFORM', 'platform must be android-widget');
  }
  if (!isUuidLike(body.deviceId)) {
    return errorResponse(responseHeaders, 400, 'INVALID_DEVICE_ID', 'deviceId must be a UUID');
  }
  if (!isNonEmptyText(body.installationId, 256)) {
    return errorResponse(responseHeaders, 400, 'INVALID_INSTALLATION_ID', 'installationId is required');
  }
  if (!isUuidLike(body.instanceId)) {
    return errorResponse(responseHeaders, 400, 'INVALID_INSTANCE_ID', 'instanceId must be a UUID');
  }
  if (!isNonEmptyText(body.hostInstanceId, 128)) {
    return errorResponse(responseHeaders, 400, 'INVALID_HOST_INSTANCE_ID', 'hostInstanceId is required');
  }
  // sizeBucket remains part of the deployed transport contract, but it is rendering
  // metadata only. It is validated for compatibility and intentionally not sent to
  // settlement, so a layout resize cannot fence a legitimate uninstall.
  if (!isNonEmptyText(body.sizeBucket, 32)) {
    return errorResponse(responseHeaders, 400, 'INVALID_SIZE_BUCKET', 'sizeBucket is required');
  }
  if (!isUuidLike(body.operationId)) {
    return errorResponse(responseHeaders, 400, 'INVALID_OPERATION_ID', 'operationId must be a UUID');
  }
  if (body.activationId !== undefined && !isUuidLike(body.activationId)) {
    return errorResponse(responseHeaders, 400, 'INVALID_ACTIVATION_ID', 'activationId must be a UUID');
  }
  if (!positiveInteger(body.bindingGeneration)) {
    return errorResponse(responseHeaders, 400, 'INVALID_BINDING_GENERATION', 'bindingGeneration must be a positive integer');
  }
  if (!isNonEmptyText(body.deviceSecret, 4096)) {
    return errorResponse(responseHeaders, 400, 'INVALID_DEVICE_SECRET', 'deviceSecret is required');
  }

  const client = createServiceRoleClient();
  const tokenHash = await sha256Hex(token);
  let device: WidgetDeviceRow | null;
  try {
    // Opaque widget tokens are the only accepted bearer here: the settlement RPC
    // requires the stored token_hash to match and is not reachable with legacy
    // parsed tokens. Legacy bindings must re-bootstrap before they can uninstall.
    device = await loadDeviceByTokenHash(client, tokenHash);
  } catch (error) {
    console.error('[WidgetUninstall] device lookup failed', {
      message: error instanceof Error ? error.message : 'unknown',
    });
    return errorResponse(responseHeaders, 500, 'DEVICE_LOOKUP_FAILED', 'Failed to verify widget binding');
  }
  if (!device) {
    return errorResponse(responseHeaders, 401, 'TOKEN_INVALID', 'Widget token is invalid');
  }
  if (device.revoked_at) {
    return errorResponse(responseHeaders, 401, 'DEVICE_REVOKED', 'Widget binding has been revoked');
  }
  if (new Date(device.expires_at).getTime() <= Date.now()) {
    return errorResponse(responseHeaders, 401, 'TOKEN_EXPIRED', 'Widget token has expired');
  }
  if (device.id !== body.deviceId || device.installation_id !== body.installationId || device.platform !== platform) {
    return errorResponse(responseHeaders, 409, 'DEVICE_INSTALLATION_MISMATCH', 'Widget binding does not match this device');
  }
  if (device.binding_generation !== body.bindingGeneration) {
    return errorResponse(responseHeaders, 409, 'BINDING_GENERATION_MISMATCH', 'Widget binding generation is stale');
  }
  const secretHash = await sha256Hex(body.deviceSecret);
  if (secretHash !== device.secret_hash) {
    return errorResponse(responseHeaders, 401, 'TOKEN_INVALID', 'Widget token is invalid');
  }

  try {
    const limits = await loadWidgetLimits(client);
    const rate = await consumeWidgetRateLimit(
      client,
      'device',
      await sha256Hex(`widget-uninstall-device:${device.id}`),
      limits.summaryDevicePerMinute,
      limits.blockSeconds,
    );
    if (!rate.allowed) {
      return jsonResponse({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'Too many widget uninstall requests',
        retryAfterSeconds: rate.retryAfterSeconds,
      }, responseHeaders, 429);
    }
  } catch (error) {
    console.error('[WidgetUninstall] rate limit check failed', {
      message: error instanceof Error ? error.message : 'unknown',
    });
    return errorResponse(responseHeaders, 503, 'RATE_LIMIT_UNAVAILABLE', 'Widget rate limit is unavailable');
  }

  let settlement: UninstallSettlementRow | null;
  try {
    const settlementArgs = {
      p_device_id: device.id,
      p_user_id: device.user_id,
      p_platform: platform,
      p_installation_id: device.installation_id,
      p_token_hash: tokenHash,
      p_secret_hash: secretHash,
      p_binding_generation: body.bindingGeneration,
      p_instance_id: body.instanceId,
      p_host_instance_id: body.hostInstanceId,
    };
    const { data, error } = body.activationId === undefined
      ? await client.rpc('apply_widget_uninstall_instance', settlementArgs)
      : await client.rpc('apply_widget_uninstall_instance_v2', {
        ...settlementArgs, p_activation_id: body.activationId,
      });
    if (error) {
      console.error('[WidgetUninstall] settlement RPC failed', {
        code: error.code ?? 'UNKNOWN',
        message: error.message,
      });
      return errorResponse(responseHeaders, 500, 'INSTANCE_UNINSTALL_FAILED', 'Failed to uninstall widget instance');
    }
    settlement = (Array.isArray(data) ? data[0] : data) as UninstallSettlementRow | null;
  } catch (error) {
    console.error('[WidgetUninstall] settlement RPC threw', {
      message: error instanceof Error ? error.message : 'unknown',
    });
    return errorResponse(responseHeaders, 500, 'INSTANCE_UNINSTALL_FAILED', 'Failed to uninstall widget instance');
  }

  const result = {
    deviceId: device.id,
    instanceId: body.instanceId,
    bindingGeneration: body.bindingGeneration,
    operationId: body.operationId,
  };

  switch (settlement?.status) {
    case 'uninstalled':
      logWidgetEvent('widget_instance_uninstall', {
        userId: device.user_id,
        deviceId: device.id,
        instanceId: body.instanceId,
        platform,
        action: 'uninstall-instance',
        extra: { alreadyUninstalled: false, operationId: body.operationId },
      });
      return jsonResponse({ ok: true, uninstalled: true, alreadyUninstalled: false, ...result }, responseHeaders, 200);
    case 'already_uninstalled':
      logWidgetEvent('widget_instance_uninstall', {
        userId: device.user_id,
        deviceId: device.id,
        instanceId: body.instanceId,
        platform,
        action: 'uninstall-instance',
        extra: { alreadyUninstalled: true, operationId: body.operationId },
      });
      return jsonResponse({ ok: true, uninstalled: false, alreadyUninstalled: true, ...result }, responseHeaders, 200);
    case 'stale_binding':
      return errorResponse(responseHeaders, 409, 'BINDING_GENERATION_MISMATCH', 'Widget binding generation is stale');
    case 'activation_mismatch':
      return errorResponse(responseHeaders, 409, 'WIDGET_ACTIVATION_MISMATCH', 'Widget installation changed during uninstall');
    case 'instance_conflict':
      return errorResponse(responseHeaders, 409, 'INSTANCE_UNINSTALL_CONFLICT', 'Widget instance changed during uninstall');
    case 'instance_not_found':
      return errorResponse(responseHeaders, 404, 'INSTANCE_NOT_FOUND', 'Widget instance was not found for this binding');
    default:
      console.error('[WidgetUninstall] unexpected settlement status', {
        deviceId: redactId(device.id),
        status: settlement?.status ?? 'missing',
      });
      return errorResponse(responseHeaders, 500, 'INSTANCE_UNINSTALL_FAILED', 'Failed to uninstall widget instance');
  }
});
