import type { LaunchRouteIntent } from '../models/launch-shell';
import { resolveRouteIntent } from './route-intent';
import { hasWidgetBootstrapFlag, readStartupEntryParams } from './startup-route-params';

export type StartupEntrySource = 'shortcut' | 'widget' | 'twa';
export type AndroidWidgetBootstrapPhase = 'owner-context' | 'register';
export type StartupEntryIntentKind =
  | 'open-workspace'
  | 'open-focus-tools'
  | 'open-blackbox-recorder'
  | 'mark-gate-read'
  | 'mark-gate-complete';

const UUID_LIKE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BOOTSTRAP_TICKET_PATTERN = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,8192}$/;
const POSITIVE_ANDROID_INT_PATTERN = /^[1-9][0-9]{0,9}$/;
const ANDROID_WIDGET_BOOTSTRAP_CALLBACK_SCHEME = 'nanoflow-widget:';
const ANDROID_WIDGET_BOOTSTRAP_CALLBACK_HOST = 'bootstrap';
const ANDROID_WIDGET_BOOTSTRAP_PARAMS = [
  'widgetBootstrap',
  'widgetBootstrapReturnUri',
  'widgetInstallationId',
  'widgetDeviceId',
  'widgetDeviceSecret',
  'widgetBootstrapTicket',
  'widgetBootstrapTicketId',
  'widgetBootstrapActionExpiresAtMs',
  'widgetClientVersion',
  'widgetInstanceId',
  'widgetHostInstanceId',
  'widgetSizeBucket',
  'widgetBootstrapNonce',
  'widgetUninstallFence',
  'widgetPendingPushToken',
  'widgetBootstrapPhase',
  'widgetOriginOwnerUserId',
  'widgetOwnerUserId',
] as const;

export interface StartupEntryIntent {
  entry: StartupEntrySource;
  intent: StartupEntryIntentKind | null;
  rawIntent: string | null;
  /** Android 小组件经 TWA bootstrap 进入时，entry 会是 twa，这里保留小组件来源语义。 */
  androidWidgetBootstrap?: true;
  /** 历史小组件 gate entry ID 兼容字段；Web 启动入口不执行 gate mutation，解析结果恒为 null。 */
  widgetGateEntryId: string | null;
  widgetFocusSessionId?: string;
}

export interface AndroidWidgetBootstrapRequest {
  callbackUri: string;
  installationId: string;
  deviceId: string;
  deviceSecret: string | null;
  clientVersion: string | null;
  instanceId: string;
  hostInstanceId: string;
  sizeBucket: string;
  bootstrapNonce: string;
  uninstallFence?: true;
  pendingPushToken: string | null;
  originOwnerUserId?: string;
  bootstrapPhase?: AndroidWidgetBootstrapPhase;
  /** Short-lived opaque ticket. Mutually exclusive with deviceSecret. */
  bootstrapTicket?: string;
  bootstrapTicketId?: string;
  /** Native action deadline for the return button. Server and native checks remain authoritative. */
  bootstrapActionExpiresAtMs?: number;
}

function buildAndroidWidgetBootstrapRequest(input: {
  callbackUri: string | null;
  installationId: string | null;
  deviceId: string | null;
  deviceSecret: string | null;
  clientVersion: string | null;
  instanceId: string | null;
  hostInstanceId: string | null;
  sizeBucket: string | null;
  bootstrapNonce: string | null;
  uninstallFence: unknown;
  pendingPushToken: string | null;
  originOwnerUserId: string | null;
  bootstrapPhase: AndroidWidgetBootstrapPhase | null;
  bootstrapTicket: string | null;
  bootstrapTicketId: string | null;
  bootstrapActionExpiresAtMs: unknown;
}): AndroidWidgetBootstrapRequest | null {
  if (!isAndroidBootstrapCallbackUri(input.callbackUri)) {
    return null;
  }

  if (!isUuidLike(input.installationId) || !isUuidLike(input.deviceId) || !isUuidLike(input.instanceId) || !isUuidLike(input.bootstrapNonce)) {
    return null;
  }

  const ticketMode = input.bootstrapTicket !== null || input.bootstrapTicketId !== null;
  if (!isNonEmptyText(input.hostInstanceId, 128) || !isNonEmptyText(input.sizeBucket, 32)) {
    return null;
  }

  if (input.bootstrapPhase !== null && input.originOwnerUserId !== null && !isUuidLike(input.originOwnerUserId)) {
    return null;
  }
  if (input.uninstallFence != null && (
    input.uninstallFence !== true || input.bootstrapPhase !== 'register'
    || !isCanonicalUuid(input.bootstrapNonce) || input.bootstrapNonce[14] !== '4'
  )) return null;
  if (input.bootstrapPhase === 'register' && input.originOwnerUserId === null) {
    return null;
  }

  const actionExpiry = input.bootstrapActionExpiresAtMs;
  if (actionExpiry != null && (!ticketMode || typeof actionExpiry !== 'number'
    || !Number.isSafeInteger(actionExpiry) || actionExpiry <= 0)) return null;

  if (ticketMode) {
    // New clients never send the long-lived device secret or a raw push token.
    if (input.deviceSecret !== null || input.pendingPushToken !== null) return null;
    if (input.bootstrapPhase === null) return null;
    if (!isCanonicalUuid(input.installationId)
      || !isCanonicalUuid(input.deviceId)
      || !isCanonicalUuid(input.instanceId)
      || !isCanonicalUuid(input.bootstrapNonce)) return null;
    if (!isNonEmptyText(input.bootstrapTicket, 8192) || input.bootstrapTicket !== input.bootstrapTicket.trim()) return null;
    if (!BOOTSTRAP_TICKET_PATTERN.test(input.bootstrapTicket)) return null;
    if (!isCanonicalUuid(input.bootstrapTicketId)) return null;
    if (input.originOwnerUserId !== null && !isCanonicalUuid(input.originOwnerUserId)) return null;
    if (!isPositiveAndroidInt(input.hostInstanceId)) return null;
    if (!isNonEmptyText(input.clientVersion, 128)) return null;
  } else if (!isNonEmptyText(input.deviceSecret, 128)) {
    return null;
  }

  const request: AndroidWidgetBootstrapRequest = {
    callbackUri: input.callbackUri,
    installationId: input.installationId,
    deviceId: input.deviceId,
    deviceSecret: ticketMode ? null : input.deviceSecret!.trim(),
    clientVersion: isNonEmptyText(input.clientVersion, 256) ? input.clientVersion.trim() : null,
    instanceId: input.instanceId,
    hostInstanceId: input.hostInstanceId.trim(),
    sizeBucket: input.sizeBucket.trim(),
    bootstrapNonce: input.bootstrapNonce,
    ...(input.uninstallFence === true ? { uninstallFence: true as const } : {}),
    pendingPushToken: isNonEmptyText(input.pendingPushToken, 4096) ? input.pendingPushToken.trim() : null,
  };

  if (isNonEmptyText(input.originOwnerUserId, 128)) {
    request.originOwnerUserId = input.originOwnerUserId.trim();
  }
  if (input.bootstrapPhase) request.bootstrapPhase = input.bootstrapPhase;
  if (ticketMode) {
    request.bootstrapTicket = input.bootstrapTicket!;
    request.bootstrapTicketId = input.bootstrapTicketId!;
    if (typeof actionExpiry === 'number') request.bootstrapActionExpiresAtMs = actionExpiry;
  }

  return request;
}

function isStartupEntrySource(value: string | null): value is StartupEntrySource {
  return value === 'shortcut' || value === 'widget' || value === 'twa';
}

function isStartupEntryIntentKind(value: string | null): value is StartupEntryIntentKind {
  return value === 'open-workspace'
    || value === 'open-focus-tools'
    || value === 'open-blackbox-recorder'
    || value === 'mark-gate-read'
    || value === 'mark-gate-complete';
}

function isWidgetGateMutationIntent(value: StartupEntryIntentKind | null): value is 'mark-gate-read' | 'mark-gate-complete' {
  return value === 'mark-gate-read' || value === 'mark-gate-complete';
}

function normalizeWebStartupEntryIntentKind(
  value: StartupEntryIntentKind | null,
): StartupEntryIntentKind | null {
  // Web URL 和持久化启动意图没有合法的 gate mutation 生产者：真实小组件按钮由原生接收器
  // 持久化重放执行。伪造或历史遗留的 mark-gate-* 一律降级为只读导航，绝不触发写入。
  return isWidgetGateMutationIntent(value) ? 'open-focus-tools' : value;
}

function isUuidLike(value: string | null): value is string {
  return typeof value === 'string' && UUID_LIKE_PATTERN.test(value);
}

function isCanonicalUuid(value: string | null): value is string {
  return isUuidLike(value) && value === value.toLowerCase();
}

function isPositiveAndroidInt(value: string | null): value is string {
  return typeof value === 'string'
    && POSITIVE_ANDROID_INT_PATTERN.test(value)
    && Number(value) <= 2_147_483_647;
}

function isAndroidWidgetBootstrapPhase(value: string | null): value is AndroidWidgetBootstrapPhase {
  return value === 'owner-context' || value === 'register';
}

function readSingleParam(params: URLSearchParams, name: string): string | null | 'duplicate' {
  const values = params.getAll(name);
  if (values.length > 1) return 'duplicate';
  return values[0] ?? null;
}

function readAndroidWidgetBootstrapParams(routeUrl: string | null): URLSearchParams | null {
  const params = readStartupEntryParams(routeUrl);
  if (!params) return null;
  if (ANDROID_WIDGET_BOOTSTRAP_PARAMS.some(name => params.getAll(name).length > 1)) return null;
  return params;
}

function readAndroidWidgetOriginOwnerUserId(params: URLSearchParams): string | null | 'invalid' {
  const canonical = readSingleParam(params, 'widgetOriginOwnerUserId');
  const legacy = readSingleParam(params, 'widgetOwnerUserId');
  if (canonical === 'duplicate' || legacy === 'duplicate') return 'invalid';
  if (canonical !== null && legacy !== null && canonical !== legacy) return 'invalid';
  return canonical !== null ? canonical : legacy;
}

function isNonEmptyText(value: string | null, maxLength = 256): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength;
}

function isAndroidBootstrapCallbackUri(value: string | null): value is string {
  if (!isNonEmptyText(value, 512)) {
    return false;
  }

  try {
    const uri = new URL(value);
    return uri.protocol === ANDROID_WIDGET_BOOTSTRAP_CALLBACK_SCHEME
      && uri.host === ANDROID_WIDGET_BOOTSTRAP_CALLBACK_HOST
      && (uri.pathname === '' || uri.pathname === '/');
  } catch {
    return false;
  }
}

export function hasAndroidWidgetBootstrapFlag(routeUrl: string | null): boolean {
  return hasWidgetBootstrapFlag(routeUrl);
}

export function resolveStartupEntryIntent(routeUrl: string | null): StartupEntryIntent | null {
  const params = readStartupEntryParams(routeUrl);
  if (!params) {
    return null;
  }

  const rawEntry = params.get('entry');
  if (!isStartupEntrySource(rawEntry)) {
    return null;
  }

  const rawIntent = params.get('intent');
  const parsedIntent = isStartupEntryIntentKind(rawIntent) ? rawIntent : null;
  const intent: StartupEntryIntent = {
    entry: rawEntry,
    intent: normalizeWebStartupEntryIntentKind(parsedIntent),
    rawIntent,
    widgetGateEntryId: null,
  };

  if (rawEntry === 'twa' && params.get('widgetBootstrap') === '1') {
    intent.androidWidgetBootstrap = true;
  }

  const targets = params.getAll('widgetFocusSessionId');
  if (rawEntry === 'widget' && parsedIntent === 'open-workspace' && targets.length === 1
    && isWidgetFocusSessionId(targets[0])) {
    intent.widgetFocusSessionId = targets[0];
  }

  return intent;
}

function isWidgetFocusSessionId(value: unknown): value is string {
  return typeof value === 'string' && UUID_LIKE_PATTERN.test(value) && value === value.toLowerCase();
}

export function normalizeStartupEntryIntent(value: unknown): StartupEntryIntent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  const rawEntry = typeof record.entry === 'string' ? record.entry : null;
  if (!isStartupEntrySource(rawEntry)) {
    return null;
  }

  const rawIntent = typeof record.rawIntent === 'string'
    ? record.rawIntent
    : typeof record.intent === 'string'
      ? record.intent
      : null;
  const parsedIntent = typeof record.intent === 'string' && isStartupEntryIntentKind(record.intent)
    ? record.intent
    : null;

  const intentValue: StartupEntryIntent = {
    entry: rawEntry,
    intent: normalizeWebStartupEntryIntentKind(parsedIntent),
    rawIntent,
    widgetGateEntryId: null,
  };

  if (rawEntry === 'twa' && record.androidWidgetBootstrap === true) {
    intentValue.androidWidgetBootstrap = true;
  }

  if (rawEntry === 'widget' && parsedIntent === 'open-workspace' && isWidgetFocusSessionId(record.widgetFocusSessionId)) {
    intentValue.widgetFocusSessionId = record.widgetFocusSessionId;
  }

  return intentValue;
}

export function resolveAndroidWidgetBootstrapRequest(routeUrl: string | null): AndroidWidgetBootstrapRequest | null {
  const startupEntryIntent = resolveStartupEntryIntent(routeUrl);
  if (!startupEntryIntent || startupEntryIntent.entry !== 'twa') {
    return null;
  }

  const params = readAndroidWidgetBootstrapParams(routeUrl);
  if (!params || params.get('widgetBootstrap') !== '1') {
    return null;
  }

  const rawPhase = readSingleParam(params, 'widgetBootstrapPhase');
  if (rawPhase === 'duplicate' || (rawPhase !== null && !isAndroidWidgetBootstrapPhase(rawPhase))) {
    return null;
  }
  const callbackUri = params.get('widgetBootstrapReturnUri');
  const installationId = params.get('widgetInstallationId');
  const deviceId = params.get('widgetDeviceId');
  const deviceSecret = params.get('widgetDeviceSecret');
  const clientVersion = params.get('widgetClientVersion');
  const instanceId = params.get('widgetInstanceId');
  const hostInstanceId = params.get('widgetHostInstanceId');
  const sizeBucket = params.get('widgetSizeBucket');
  const bootstrapNonce = params.get('widgetBootstrapNonce');
  const uninstallFence = params.get('widgetUninstallFence');
  if (uninstallFence !== null && uninstallFence !== '1') return null;
  const pendingPushToken = params.get('widgetPendingPushToken');
  const originOwnerUserId = readAndroidWidgetOriginOwnerUserId(params);
  if (originOwnerUserId === 'invalid') return null;
  const bootstrapTicket = params.get('widgetBootstrapTicket');
  const bootstrapTicketId = params.get('widgetBootstrapTicketId');
  const actionExpiry = params.get('widgetBootstrapActionExpiresAtMs');
  if (actionExpiry !== null && !/^[1-9][0-9]{0,15}$/.test(actionExpiry)) return null;

  return buildAndroidWidgetBootstrapRequest({
    callbackUri,
    installationId,
    deviceId,
    deviceSecret,
    clientVersion,
    instanceId,
    hostInstanceId,
    sizeBucket,
    bootstrapNonce,
    uninstallFence: uninstallFence === '1' ? true : undefined,
    pendingPushToken,
    originOwnerUserId,
    bootstrapPhase: rawPhase,
    bootstrapTicket,
    bootstrapTicketId,
    bootstrapActionExpiresAtMs: actionExpiry === null ? null : Number(actionExpiry),
  });
}

export function normalizeAndroidWidgetBootstrapRequest(value: unknown): AndroidWidgetBootstrapRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  const rawPhase = typeof record.bootstrapPhase === 'string' ? record.bootstrapPhase : null;
  const bootstrapPhase = isAndroidWidgetBootstrapPhase(rawPhase) ? rawPhase : null;
  if (record.bootstrapPhase != null && !bootstrapPhase) return null;
  const rawOriginOwnerUserId = record.originOwnerUserId;
  if (rawOriginOwnerUserId != null
    && (typeof rawOriginOwnerUserId !== 'string' || (bootstrapPhase !== null && !isUuidLike(rawOriginOwnerUserId)))) return null;
  if (record.deviceSecret != null && typeof record.deviceSecret !== 'string') return null;
  if (record.pendingPushToken != null && typeof record.pendingPushToken !== 'string') return null;
  if (record.bootstrapTicket != null && typeof record.bootstrapTicket !== 'string') return null;
  if (record.bootstrapTicketId != null && typeof record.bootstrapTicketId !== 'string') return null;
  return buildAndroidWidgetBootstrapRequest({
    callbackUri: typeof record.callbackUri === 'string' ? record.callbackUri : null,
    installationId: typeof record.installationId === 'string' ? record.installationId : null,
    deviceId: typeof record.deviceId === 'string' ? record.deviceId : null,
    deviceSecret: typeof record.deviceSecret === 'string' ? record.deviceSecret : null,
    clientVersion: typeof record.clientVersion === 'string' ? record.clientVersion : null,
    instanceId: typeof record.instanceId === 'string' ? record.instanceId : null,
    hostInstanceId: typeof record.hostInstanceId === 'string' ? record.hostInstanceId : null,
    sizeBucket: typeof record.sizeBucket === 'string' ? record.sizeBucket : null,
    bootstrapNonce: typeof record.bootstrapNonce === 'string' ? record.bootstrapNonce : null,
    uninstallFence: record.uninstallFence,
    pendingPushToken: typeof record.pendingPushToken === 'string' ? record.pendingPushToken : null,
    originOwnerUserId: typeof rawOriginOwnerUserId === 'string' ? rawOriginOwnerUserId : null,
    bootstrapPhase,
    bootstrapTicket: typeof record.bootstrapTicket === 'string' ? record.bootstrapTicket : null,
    bootstrapTicketId: typeof record.bootstrapTicketId === 'string' ? record.bootstrapTicketId : null,
    bootstrapActionExpiresAtMs: record.bootstrapActionExpiresAtMs,
  });
}

export function resolveStartupEntryRouteIntent(routeUrl: string | null): LaunchRouteIntent | null {
  if (!resolveStartupEntryIntent(routeUrl)) {
    return null;
  }

  return resolveRouteIntent(routeUrl, null);
}
