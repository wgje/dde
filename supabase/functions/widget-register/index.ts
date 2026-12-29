import { resolveWidgetOwnerContext } from './widget-owner-context.ts';
import {
  buildWidgetClientCapabilitiesPatch,
  buildWidgetToken,
  consumeWidgetRateLimit,
  createServiceRoleClient,
  evaluateWidgetCapabilities,
  extractWidgetClientSurface,
  extractWidgetClientVersion,
  getClientIp,
  getCorsHeaders,
  hasServiceRoleConfig,
  hasWidgetTokenSigningKey,
  jsonResponse,
  loadWidgetCapabilities,
  loadWidgetLimits,
  logWidgetEvent,
  mergeJsonObjects,
  normalizeWidgetPlatform,
  redactId,
  readWidgetRequestJson,
  serviceNotConfiguredPayload,
  sha256Hex,
  toPublicWidgetCapabilities,
  verifyJwtUser,
  withPrivateNoStoreHeaders,
  isWidgetRequestBodyTooLargeError,
  type Json,
  type WidgetCapabilities,
  type WidgetPlatform,
} from '../_shared/widget-common.ts';

type WidgetRegisterAction = 'register' | 'rotate' | 'revoke' | 'revoke-all' | 'uninstall-instance' | 'resolve-instance';

interface WidgetInstancePayload {
  id: string;
  hostInstanceId: string;
  sizeBucket: string;
  configScope?: string;
  privacyMode?: string;
}

interface WidgetRegisterRequest {
  action?: WidgetRegisterAction;
  deviceId?: string;
  installationId?: string;
  deviceSecret?: string;
  platform?: WidgetPlatform;
  pushToken?: string | null;
  expectedBindingGeneration?: number | null;
  operationId?: string;
  activationId?: string;
  capabilities?: Json;
  instance?: WidgetInstancePayload | null;
}

interface WidgetDeviceRow {
  id: string;
  user_id: string;
  platform: WidgetPlatform;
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
}

const WIDGET_DEVICE_SELECT = 'id,user_id,platform,installation_id,secret_hash,token_hash,push_token,push_token_updated_at,capabilities,binding_generation,revoked_at,expires_at,last_bound_user_hash';

interface WidgetInstanceRow {
  id: string;
}

function isUuidLike(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isNonEmptyText(value: unknown, maxLength = 256): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength;
}

function isExpectedBindingGenerationProvided(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function normalizeExpectedBindingGeneration(value: unknown): number | null {
  if (!isExpectedBindingGenerationProvided(value)) return null;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function buildRotateRequestDigest(input: {
  userId: string;
  deviceId: string;
  installationId: string;
  platform: WidgetPlatform;
  expectedGeneration: number;
  secretHash: string;
  instance: WidgetInstancePayload | null;
}): Promise<string> {
  return sha256Hex(JSON.stringify([
    'nanoflow/widget-rotate-request/v1',
    input.userId,
    input.deviceId,
    input.installationId,
    input.platform,
    input.expectedGeneration,
    input.secretHash,
    input.instance
      ? [input.instance.id, input.instance.hostInstanceId, input.instance.sizeBucket,
          input.instance.configScope, input.instance.privacyMode]
      : null,
  ]));
}

function normalizeInstancePayload(value: unknown): WidgetInstancePayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const record = value as Record<string, unknown>;
  if (!isUuidLike(record.id)) return null;
  if (!isNonEmptyText(record.hostInstanceId, 128)) return null;
  if (!isNonEmptyText(record.sizeBucket, 32)) return null;

  return {
    id: record.id.toLowerCase(),
    hostInstanceId: record.hostInstanceId.trim(),
    sizeBucket: record.sizeBucket.trim(),
    configScope: record.configScope === 'global-summary' ? 'global-summary' : 'global-summary',
    privacyMode: record.privacyMode === 'minimal' ? 'minimal' : 'minimal',
  };
}

function tokenNeedsRotation(
  existing: WidgetDeviceRow | null,
  userId: string,
  secretHash: string,
  action: WidgetRegisterAction,
): boolean {
  if (!existing) return false;
  if (action === 'rotate') return true;
  if (existing.user_id !== userId) return true;
  if (existing.secret_hash !== secretHash) return true;
  if (existing.revoked_at) return true;

  return new Date(existing.expires_at).getTime() <= Date.now();
}

function buildDisabledPayload(code: 'WIDGET_DISABLED' | 'WIDGET_INSTALL_DISABLED', capabilities: WidgetCapabilities) {
  return {
    code,
    error: code === 'WIDGET_INSTALL_DISABLED'
      ? 'Widget install is currently disabled'
      : 'Widget backend is currently disabled',
    capabilities,
  };
}

function buildStaleBindingGenerationPayload(existing: WidgetDeviceRow, capabilities: WidgetCapabilities) {
  return {
    error: 'Widget binding generation is stale',
    code: 'STALE_BINDING_GENERATION',
    deviceId: existing.id,
    bindingGeneration: existing.binding_generation,
    capabilities,
  };
}

async function findDeviceByInstallation(
  client: ReturnType<typeof createServiceRoleClient>,
  platform: WidgetPlatform,
  installationId: string,
): Promise<WidgetDeviceRow | null> {
  const { data, error } = await client
    .from('widget_devices')
    .select(WIDGET_DEVICE_SELECT)
    .eq('platform', platform)
    .eq('installation_id', installationId)
    .maybeSingle();

  if (error) throw new Error(`findDeviceByInstallation failed: ${error.message}`);
  return (data as WidgetDeviceRow | null) ?? null;
}

async function findDeviceById(
  client: ReturnType<typeof createServiceRoleClient>,
  deviceId: string,
): Promise<WidgetDeviceRow | null> {
  const { data, error } = await client
    .from('widget_devices')
    .select(WIDGET_DEVICE_SELECT)
    .eq('id', deviceId)
    .maybeSingle();

  if (error) throw new Error(`findDeviceById failed: ${error.message}`);
  return (data as WidgetDeviceRow | null) ?? null;
}

Deno.serve(async (req: Request) => {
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

  const auth = await verifyJwtUser(req);
  if (!auth) {
    logWidgetEvent('widget_register_failure', { code: 'AUTH_REQUIRED', status: 401 });
    return jsonResponse({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }, responseHeaders, 401);
  }

  const client = createServiceRoleClient();
  const limits = await loadWidgetLimits(client);
  const userScopeKey = await sha256Hex(`widget-register-user:${auth.userId}`);
  const ipScopeKey = await sha256Hex(`widget-register-ip:${getClientIp(req)}`);

  for (const [scopeType, scopeKey, maxCalls] of [
    ['user', userScopeKey, limits.registerUserPerMinute],
    ['ip', ipScopeKey, limits.registerIpPerMinute],
  ] as const) {
    const rate = await consumeWidgetRateLimit(client, scopeType, scopeKey, maxCalls, limits.blockSeconds);
    if (!rate.allowed) {
      return jsonResponse({
        error: 'Too many widget registration requests',
        code: 'RATE_LIMITED',
        retryAfterSeconds: rate.retryAfterSeconds,
      }, responseHeaders, 429);
    }
  }

  let body: WidgetRegisterRequest;
  try {
    body = await readWidgetRequestJson<WidgetRegisterRequest>(req);
  } catch (error) {
    if (isWidgetRequestBodyTooLargeError(error)) {
      return jsonResponse({
        error: 'Request body too large',
        code: 'REQUEST_BODY_TOO_LARGE',
      }, responseHeaders, 413);
    }

    return jsonResponse({ error: 'Invalid JSON body', code: 'INVALID_JSON' }, responseHeaders, 400);
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid JSON body', code: 'INVALID_JSON_BODY' }, responseHeaders, 400);
  }

  const action: WidgetRegisterAction = body.action ?? 'register';
  if (action !== 'register' && action !== 'rotate' && action !== 'revoke' && action !== 'revoke-all' && action !== 'uninstall-instance' && action !== 'resolve-instance') {
    return jsonResponse({ error: 'Unsupported action', code: 'INVALID_ACTION' }, responseHeaders, 400);
  }
  // Identity negotiation may read the authenticated owner's retired UUID, but
  // must return before capabilities, signing, registration or retirement writes.
  if (action === 'resolve-instance') {
    if (body.platform !== 'android-widget') {
      return jsonResponse({ error: 'Invalid platform', code: 'INVALID_PLATFORM' }, responseHeaders, 400);
    }
    const resolved = await resolveWidgetOwnerContext({
      client, userId: auth.userId, deviceId: body.deviceId,
      installationId: body.installationId, deviceSecret: body.deviceSecret,
      hostInstanceId: body.instance?.hostInstanceId,
    });
    return jsonResponse(resolved.body, responseHeaders, resolved.status);
  }

  const expectedBindingGeneration = normalizeExpectedBindingGeneration(body.expectedBindingGeneration);
  if (isExpectedBindingGenerationProvided(body.expectedBindingGeneration) && expectedBindingGeneration === null) {
    return jsonResponse({ error: 'expectedBindingGeneration must be a positive integer', code: 'INVALID_BINDING_GENERATION' }, responseHeaders, 400);
  }

  const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : null;
  if (action === 'rotate') {
    if (!operationId) {
      return jsonResponse({ error: 'operationId is required for rotate', code: 'WIDGET_ROTATE_OPERATION_REQUIRED' }, responseHeaders, 400);
    }
    if (!isUuidLike(operationId)) {
      return jsonResponse({ error: 'operationId must be a UUID', code: 'INVALID_OPERATION_ID' }, responseHeaders, 400);
    }
    if (expectedBindingGeneration === null) {
      return jsonResponse({ error: 'expectedBindingGeneration is required for rotate', code: 'EXPECTED_BINDING_GENERATION_REQUIRED' }, responseHeaders, 400);
    }
  }

  if ((action === 'register' || action === 'rotate') && !hasWidgetTokenSigningKey()) {
    logWidgetEvent('widget_register_failure', {
      userId: auth.userId,
      action,
      code: 'WIDGET_TOKEN_SIGNING_UNAVAILABLE',
      status: 503,
    });
    return jsonResponse({
      error: 'Widget token signing is unavailable',
      code: 'WIDGET_TOKEN_SIGNING_UNAVAILABLE',
    }, responseHeaders, 503);
  }

  const capabilities = await loadWidgetCapabilities(client);

  if (action === 'revoke-all') {
    const now = new Date().toISOString();
    const { data, error } = await client
      .from('widget_devices')
      .update({
        revoked_at: now,
        revoke_reason: 'user-revoke-all',
        expires_at: now,
        push_token: null,
        push_token_updated_at: now,
        updated_at: now,
      })
      .eq('user_id', auth.userId)
      .is('revoked_at', null)
      .select('id');

    if (error) {
      logWidgetEvent('widget_register_failure', {
        userId: auth.userId,
        action: 'revoke-all',
        code: 'REVOKE_ALL_FAILED',
        status: 500,
      });
      return jsonResponse({ error: 'Failed to revoke widget devices', code: 'REVOKE_ALL_FAILED' }, responseHeaders, 500);
    }

    const revokedCount = Array.isArray(data) ? data.length : 0;
    logWidgetEvent('widget_account_switch_cleanup', {
      userId: auth.userId,
      action: 'revoke-all',
      extra: { revokedCount },
    });
    return jsonResponse({
      revokedCount,
      capabilities,
    }, responseHeaders, 200);
  }

  const platform = normalizeWidgetPlatform(body.platform);
  if (!platform) {
    return jsonResponse({ error: 'Invalid platform', code: 'INVALID_PLATFORM' }, responseHeaders, 400);
  }

  if (!isNonEmptyText(body.installationId, 128)) {
    return jsonResponse({ error: 'installationId is required', code: 'INSTALLATION_ID_REQUIRED' }, responseHeaders, 400);
  }

  const installationId = body.installationId.trim();
  const existingByInstallation = await findDeviceByInstallation(client, platform, installationId);
  const existingById = isUuidLike(body.deviceId)
    ? await findDeviceById(client, body.deviceId)
    : null;
  if (existingByInstallation && existingById && existingByInstallation.id !== existingById.id) {
    return jsonResponse({ error: 'deviceId does not match installationId', code: 'DEVICE_INSTALLATION_MISMATCH' }, responseHeaders, 409);
  }

  if (action !== 'rotate' && !existingByInstallation && existingById && existingById.user_id !== auth.userId) {
    return jsonResponse({ error: 'deviceId is already bound to another account', code: 'DEVICE_ALREADY_BOUND' }, responseHeaders, 409);
  }

  if (
    existingById
    && existingById.user_id === auth.userId
    && (existingById.installation_id !== installationId || existingById.platform !== platform)
  ) {
    return jsonResponse({ error: 'deviceId is already bound to another installation', code: 'DEVICE_INSTALLATION_CONFLICT' }, responseHeaders, 409);
  }

  const existing = existingByInstallation ?? existingById;
  const instance = normalizeInstancePayload(body.instance);
  if (body.instance && !instance) {
    return jsonResponse({ error: 'instance payload is invalid', code: 'INVALID_INSTANCE' }, responseHeaders, 400);
  }
  const activationId = body.activationId;
  if (activationId !== undefined && (
    !isUuidLike(activationId) || activationId !== activationId.toLowerCase() || activationId[14] !== '4'
    || action !== 'register' || platform !== 'android-widget' || !instance
  )) {
    return jsonResponse({ error: 'Widget activation is invalid', code: 'INVALID_ACTIVATION_ID' }, responseHeaders, 400);
  }
  if (action === 'rotate' && !existing) {
    return jsonResponse({ error: 'Widget device is not registered', code: 'WIDGET_ROTATE_DEVICE_NOT_FOUND' }, responseHeaders, 409);
  }
  // Explicit rotate must reach the receipt RPC before any stale decision:
  // a retry of an already-committed operation carries the pre-rotate generation.
  if (
    expectedBindingGeneration !== null
    && existing
    && action === 'register'
    && existing.user_id === auth.userId
    && existing.binding_generation !== expectedBindingGeneration
  ) {
    return jsonResponse(buildStaleBindingGenerationPayload(existing, capabilities), responseHeaders, 409);
  }

  if (action === 'revoke') {
    if (!existing || existing.user_id !== auth.userId) {
      return jsonResponse({ revoked: false, capabilities }, responseHeaders, 200);
    }

    const now = new Date().toISOString();
    const { data, error } = await client
      .from('widget_devices')
      .update({
        revoked_at: now,
        revoke_reason: 'user-revoke',
        expires_at: now,
        push_token: null,
        push_token_updated_at: now,
        updated_at: now,
      })
      .eq('id', existing.id)
      .eq('user_id', auth.userId)
      .eq('binding_generation', existing.binding_generation)
      .select('id,binding_generation')
      .maybeSingle();

    if (error) {
      logWidgetEvent('widget_register_failure', {
        userId: auth.userId,
        deviceId: existing.id,
        action: 'revoke',
        code: 'REVOKE_FAILED',
        status: 500,
      });
      return jsonResponse({ error: 'Failed to revoke widget device', code: 'REVOKE_FAILED' }, responseHeaders, 500);
    }
    if (!data) {
      return jsonResponse(buildStaleBindingGenerationPayload(existing, capabilities), responseHeaders, 409);
    }

    logWidgetEvent('widget_register_success', {
      userId: auth.userId,
      deviceId: existing.id,
      action: 'revoke',
    });
    return jsonResponse({
      revoked: true,
      deviceId: existing.id,
      capabilities,
    }, responseHeaders, 200);
  }

  if (action === 'uninstall-instance') {
    if (!existing || existing.user_id !== auth.userId) {
      return jsonResponse({ uninstalled: false, capabilities }, responseHeaders, 200);
    }

    if (!instance) {
      return jsonResponse({ error: 'instance payload is invalid', code: 'INVALID_INSTANCE' }, responseHeaders, 400);
    }

    const now = new Date().toISOString();
    const { data, error } = await client
      .from('widget_instances')
      .update({
        uninstalled_at: now,
        last_seen_at: now,
        updated_at: now,
      })
      .eq('id', instance.id)
      .eq('device_id', existing.id)
      .eq('user_id', auth.userId)
      .eq('platform', platform)
      .is('uninstalled_at', null)
      .is('activation_id', null)
      .select('id')
      .maybeSingle();

    if (error) {
      logWidgetEvent('widget_register_failure', {
        userId: auth.userId,
        deviceId: existing.id,
        instanceId: instance.id,
        platform,
        action,
        code: 'INSTANCE_UNINSTALL_FAILED',
        status: 500,
      });
      return jsonResponse({ error: 'Failed to uninstall widget instance', code: 'INSTANCE_UNINSTALL_FAILED' }, responseHeaders, 500);
    }

    const uninstalled = Boolean((data as WidgetInstanceRow | null)?.id);
    if (uninstalled) {
      logWidgetEvent('widget_instance_uninstall', {
        userId: auth.userId,
        deviceId: existing.id,
        instanceId: instance.id,
        platform,
        action,
      });
    }

    return jsonResponse({
      uninstalled,
      deviceId: existing.id,
      instanceId: uninstalled ? instance.id : null,
      capabilities,
    }, responseHeaders, 200);
  }

  if (!isUuidLike(body.deviceId)) {
    return jsonResponse({ error: 'deviceId must be a UUID', code: 'INVALID_DEVICE_ID' }, responseHeaders, 400);
  }
  if (!isNonEmptyText(body.deviceSecret, 128)) {
    return jsonResponse({ error: 'deviceSecret is required', code: 'DEVICE_SECRET_REQUIRED' }, responseHeaders, 400);
  }

  const deviceId = body.deviceId.toLowerCase();
  const deviceSecret = body.deviceSecret.trim();
  if (deviceSecret.length < 16) {
    return jsonResponse({ error: 'deviceSecret must be at least 16 characters', code: 'DEVICE_SECRET_TOO_SHORT' }, responseHeaders, 400);
  }
  const secretHash = await sha256Hex(deviceSecret);

  if (existingByInstallation && existingByInstallation.user_id !== auth.userId) {
    const matchesExistingInstallation = existingByInstallation.id === deviceId
      && existingByInstallation.secret_hash === secretHash;
    if (!matchesExistingInstallation) {
      return jsonResponse({ error: 'installationId is already bound to another account', code: 'DEVICE_ALREADY_BOUND' }, responseHeaders, 409);
    }
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const requestedClientVersion = extractWidgetClientVersion(body.capabilities ?? null);
  const requestedClientSurface = extractWidgetClientSurface(body.capabilities ?? null);
  const requestedCapabilities = mergeJsonObjects(
    body.capabilities ?? null,
    buildWidgetClientCapabilitiesPatch({
      platform,
      clientVersion: requestedClientVersion,
      clientSurface: requestedClientSurface,
      observedAt: nowIso,
    }),
  );
  const capabilityDecision = evaluateWidgetCapabilities(capabilities, {
    platform,
    installationId,
    deviceId,
    clientVersion: requestedClientVersion,
  });
  const publicCapabilities = toPublicWidgetCapabilities(capabilityDecision);
  if (!capabilityDecision.widgetEnabled || !capabilityDecision.installAllowed) {
    const disableCode = capabilityDecision.widgetEnabled ? 'WIDGET_INSTALL_DISABLED' : 'WIDGET_DISABLED';
    logWidgetEvent('widget_killswitch_applied', {
      userId: auth.userId,
      deviceId,
      platform,
      code: disableCode,
      reason: capabilityDecision.reason ?? 'widget-install-disabled',
      status: 503,
      extra: {
        clientVersion: capabilityDecision.clientVersion,
        matchedRuleIds: capabilityDecision.matchedRuleIds.join(','),
        rolloutBucket: capabilityDecision.rolloutBucket,
      },
    });
    logWidgetEvent('widget_register_failure', {
      userId: auth.userId,
      deviceId,
      platform,
      code: disableCode,
      reason: capabilityDecision.reason ?? 'widget-install-disabled',
      status: 503,
      extra: {
        clientVersion: capabilityDecision.clientVersion,
        matchedRuleIds: capabilityDecision.matchedRuleIds.join(','),
        rolloutBucket: capabilityDecision.rolloutBucket,
      },
    });
    return jsonResponse(buildDisabledPayload(disableCode, publicCapabilities), responseHeaders, 503);
  }

  const userHash = await sha256Hex(auth.userId);
  const needsRotation = tokenNeedsRotation(existing, auth.userId, secretHash, action);
  const bindingGeneration = existing
    ? (needsRotation ? existing.binding_generation + 1 : existing.binding_generation)
    : 1;
  const expiresAt = new Date(now.getTime() + (limits.tokenTtlDays * 24 * 60 * 60 * 1000)).toISOString();
  const canonicalDeviceId = existing?.id ?? deviceId;
  const rotateRequestDigest = action === 'rotate'
    ? await buildRotateRequestDigest({
        userId: auth.userId,
        deviceId: canonicalDeviceId,
        installationId,
        platform,
        expectedGeneration: expectedBindingGeneration as number,
        secretHash,
        instance,
      })
    : null;
  const widgetToken = await buildWidgetToken({
    userId: auth.userId,
    installationId,
    platform,
    deviceId: canonicalDeviceId,
    bindingGeneration,
    deviceSecretHash: secretHash,
  });
  const tokenHash = await sha256Hex(widgetToken);
  const trimmedPushToken = typeof body.pushToken === 'string' ? body.pushToken.trim() : null;
  const deviceUpsert: Record<string, unknown> = {
    id: canonicalDeviceId,
    user_id: auth.userId,
    platform,
    installation_id: installationId,
    secret_hash: secretHash,
    token_hash: tokenHash,
    capabilities: mergeJsonObjects(existing?.capabilities, requestedCapabilities),
    binding_generation: bindingGeneration,
    expires_at: expiresAt,
    last_bound_user_hash: userHash,
  };

  if (body.pushToken !== undefined) {
    deviceUpsert.push_token = trimmedPushToken;
  }

  const effectiveAction = action === 'rotate' || needsRotation ? 'rotate' : 'register';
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
  const devicePatch = {
    ...deviceUpsert,
    action: effectiveAction,
    binding_generation: bindingGeneration,
  };
  const instancePatch = instance
    ? {
        id: instance.id,
        host_instance_id: instance.hostInstanceId,
        size_bucket: instance.sizeBucket,
        config_scope: instance.configScope ?? 'global-summary',
        privacy_mode: instance.privacyMode ?? 'minimal',
        binding_generation: bindingGeneration,
        ...(activationId === undefined ? {} : { activation_id: activationId }),
      }
    : null;
  const bindingResult = action === 'rotate'
    ? await client.rpc('apply_widget_rotate_with_receipt', {
        p_user_id: auth.userId,
        p_operation_id: operationId,
        p_request_digest: rotateRequestDigest,
        p_expected_generation: expectedBindingGeneration,
        p_device_patch: devicePatch,
        p_observed_device: observedDevice,
        p_instance: instancePatch,
        p_binding_expires_at: expiresAt,
      })
    : await client.rpc('apply_widget_register_binding', {
        p_user_id: auth.userId,
        p_device_patch: devicePatch,
        p_observed_device: observedDevice,
        p_instance: instancePatch,
      });
  if (bindingResult.error) {
    const errorMessage = bindingResult.error.message ?? '';
    const conflict = bindingResult.error.code === '23505'
      || /WIDGET_REGISTER|WIDGET_ROTATE|WIDGET_DEVICE|WIDGET_INSTANCE|duplicate|unique/i.test(errorMessage);
    if (conflict) {
      return jsonResponse({
        error: 'Widget registration identity conflict',
        code: 'WIDGET_REGISTER_IDENTITY_CONFLICT',
      }, responseHeaders, 409);
    }
    console.error('[WidgetRegister] atomic binding failed', {
      userId: redactId(auth.userId),
      platform,
      installationId: redactId(installationId),
      message: errorMessage,
    });
    logWidgetEvent('widget_register_failure', {
      userId: auth.userId,
      deviceId: canonicalDeviceId,
      platform,
      action,
      code: 'REGISTER_FAILED',
      status: 500,
    });
    return jsonResponse({ error: 'Failed to register widget device', code: 'REGISTER_FAILED' }, responseHeaders, 500);
  }

  const invalidBindingResult = () => jsonResponse({
    error: 'Widget registration returned an invalid result',
    code: 'REGISTER_RESULT_INVALID',
  }, responseHeaders, 500);
  const bindingPayload = bindingResult.data;
  if (!bindingPayload || typeof bindingPayload !== 'object' || Array.isArray(bindingPayload)) {
    logWidgetEvent('widget_register_failure', {
      userId: auth.userId, deviceId: canonicalDeviceId, platform, action,
      code: 'REGISTER_RESULT_INVALID', status: 500,
    });
    return invalidBindingResult();
  }
  const bindingRecord = bindingPayload as Record<string, unknown>;
  if (bindingRecord.ok === false) {
    const status = bindingRecord.status;
    const code = bindingRecord.code;
    const error = bindingRecord.error;
    if (
      !Number.isInteger(status) || (status as number) < 400 || (status as number) > 499
      || typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{2,95}$/.test(code)
      || typeof error !== 'string' || !error || error.length > 512
    ) {
      logWidgetEvent('widget_register_failure', {
        userId: auth.userId, deviceId: canonicalDeviceId, platform, action,
        code: 'REGISTER_RESULT_INVALID', status: 500,
      });
      return invalidBindingResult();
    }
    if (
      code === 'STALE_BINDING_GENERATION'
      && typeof bindingRecord.binding_generation === 'number'
      && Number.isInteger(bindingRecord.binding_generation)
      && bindingRecord.binding_generation >= 1
    ) {
      return jsonResponse({
        error,
        code,
        deviceId: canonicalDeviceId,
        bindingGeneration: bindingRecord.binding_generation,
        capabilities,
      }, responseHeaders, status as number);
    }
    return jsonResponse({ error, code }, responseHeaders, status as number);
  }
  if (bindingRecord.ok !== true) {
    logWidgetEvent('widget_register_failure', {
      userId: auth.userId, deviceId: canonicalDeviceId, platform, action,
      code: 'REGISTER_RESULT_INVALID', status: 500,
    });
    return invalidBindingResult();
  }

  const canonicalBindingGeneration = bindingRecord.binding_generation;
  const canonicalDeviceIdResult = bindingRecord.device_id;
  const canonicalInstanceId = bindingRecord.instance_id;
  const validInstanceResult = instance
    ? canonicalInstanceId === instance.id
    : canonicalInstanceId === null || canonicalInstanceId === undefined;
  if (
    canonicalDeviceIdResult !== canonicalDeviceId
    || typeof canonicalBindingGeneration !== 'number'
    || !Number.isInteger(canonicalBindingGeneration) || canonicalBindingGeneration < 1
    || (action !== 'rotate' && canonicalBindingGeneration !== bindingGeneration)
    || !validInstanceResult
    || (activationId !== undefined && bindingRecord.activation_id !== activationId)
  ) {
    logWidgetEvent('widget_register_failure', {
      userId: auth.userId, deviceId: canonicalDeviceId, platform, action,
      code: 'REGISTER_RESULT_INVALID', status: 500,
    });
    return invalidBindingResult();
  }

  let responseExpiresAt = expiresAt;
  let responseWidgetToken = widgetToken;
  let rotateReplayed = false;
  if (action === 'rotate') {
    const replayed = bindingRecord.replayed;
    const receiptTokenHash = bindingRecord.token_hash;
    const receiptExpiresAt = bindingRecord.binding_expires_at;
    if (
      typeof replayed !== 'boolean'
      || typeof receiptTokenHash !== 'string'
      || !/^[0-9a-f]{64}$/.test(receiptTokenHash)
      || typeof receiptExpiresAt !== 'string'
      || !Number.isFinite(Date.parse(receiptExpiresAt))
    ) {
      logWidgetEvent('widget_register_failure', {
        userId: auth.userId, deviceId: canonicalDeviceId, platform, action,
        code: 'REGISTER_RESULT_INVALID', status: 500,
      });
      return invalidBindingResult();
    }
    if (
      (replayed && canonicalBindingGeneration < 2)
      || (!replayed && canonicalBindingGeneration !== (expectedBindingGeneration as number) + 1)
    ) {
      logWidgetEvent('widget_register_failure', {
        userId: auth.userId, deviceId: canonicalDeviceId, platform, action,
        code: 'REGISTER_RESULT_INVALID', status: 500,
      });
      return invalidBindingResult();
    }
    // The pre-RPC mint targets the locally observed next generation. A replay
    // must instead reproduce the receipt's canonical generation and token hash.
    const canonicalWidgetToken = await buildWidgetToken({
      userId: auth.userId,
      installationId,
      platform,
      deviceId: canonicalDeviceId,
      bindingGeneration: canonicalBindingGeneration,
      deviceSecretHash: secretHash,
    });
    const canonicalTokenHash = await sha256Hex(canonicalWidgetToken);
    if (canonicalTokenHash !== receiptTokenHash) {
      if (replayed) {
        logWidgetEvent('widget_register_failure', {
          userId: auth.userId, deviceId: canonicalDeviceId, platform, action,
          code: 'WIDGET_ROTATE_REPLAY_SIGNER_CHANGED', status: 409,
        });
        return jsonResponse({
          error: 'Widget rotate replay cannot be reproduced with the current signing key',
          code: 'WIDGET_ROTATE_REPLAY_SIGNER_CHANGED',
          deviceId: canonicalDeviceId,
          bindingGeneration: canonicalBindingGeneration,
          operationId,
        }, responseHeaders, 409);
      }
      return invalidBindingResult();
    }
    responseWidgetToken = canonicalWidgetToken;
    rotateReplayed = replayed;
    responseExpiresAt = receiptExpiresAt;
  }

  const instanceRow = instance ? { id: instance.id } : null;
  logWidgetEvent('widget_register_success', {
    userId: auth.userId,
    deviceId: canonicalDeviceIdResult,
    platform,
    action,
    bindingGeneration: canonicalBindingGeneration,
  });
  if (instance && instanceRow) {
    logWidgetEvent('widget_instance_install', {
      userId: auth.userId,
      deviceId: canonicalDeviceIdResult,
      instanceId: instanceRow.id,
      platform,
      bindingGeneration: canonicalBindingGeneration,
    });
  }

  return jsonResponse({
    deviceId: canonicalDeviceIdResult,
    bindingGeneration: canonicalBindingGeneration,
    expiresAt: responseExpiresAt,
    widgetToken: responseWidgetToken,
    summaryPath: '/functions/v1/widget-summary',
    capabilities: publicCapabilities,
    instance: instanceRow ? { id: instanceRow.id } : null,
    ...(activationId === undefined ? {} : { activationId }),
    ...(action === 'rotate' ? { operationId, replayed: rotateReplayed } : {}),
  }, responseHeaders, 200);
});
