import { serveWithSentry, withSentryFailure } from '../_shared/edge-sentry.ts';
import {
  createServiceRoleClient,
  getBearerToken,
  getCorsHeaders,
  hasServiceRoleConfig,
  isWidgetRequestBodyTooLargeError,
  isUuidLike,
  jsonResponse,
  parseWidgetToken,
  readWidgetRequestJson,
  serviceNotConfiguredPayload,
  sha256Hex,
  withPrivateNoStoreHeaders,
} from '../_shared/widget-common.ts';
import {
  completeFrontTask,
  FOCUS_WAIT_MINUTES_MAX,
  FOCUS_WAIT_MINUTES_MIN,
  isValidFocusWaitMinutes,
  promoteSecondaryTaskToC2,
  suspendFrontTask,
} from './focus-reorder.ts';

interface WidgetDeviceRow {
  id: string;
  user_id: string;
  secret_hash: string;
  token_hash: string | null;
  binding_generation: number;
  revoked_at: string | null;
  expires_at: string;
}

interface FocusSessionRow {
  id: string;
  user_id: string;
  started_at: string;
  ended_at: string | null;
  session_state: unknown;
  updated_at: string;
}

interface RequestBody {
  action?: string;
  receiptAction?: unknown;
  taskId?: string;
  waitMinutes?: number;
  actionAt?: unknown;
  focusSessionUpdatedAt?: unknown;
  focusSessionId?: string;
  operationId?: string;
  originBindingGeneration?: unknown;
  receiptOnly?: boolean;
  instanceId?: string;
  activationId?: string;
}

interface WidgetFocusActionRpcResult {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
  [key: string]: unknown;
}

type SupabaseAdminClient = ReturnType<typeof createServiceRoleClient>;

const WIDGET_DEVICE_SELECT = 'id,user_id,secret_hash,token_hash,binding_generation,revoked_at,expires_at';
const FOCUS_SESSION_SELECT = 'id,user_id,started_at,ended_at,session_state,updated_at';
const FRONT_ACTIONS = new Set(['complete-front', 'wait-front']);
const INSPECT_RECEIPT_ACTION = 'inspect-receipt';

const DURABLE_REJECTION_DETAIL_KEYS = [
  'operationId',
  'resolution',
  'failureStage',
  'resolutionVersion',
  'resolvedAt',
  'reason',
  'originalStatus',
  'expired',
] as const;

function readDurableRejectionDetails(
  payload: Record<string, unknown> | null,
): Record<string, unknown> {
  if (!payload) return {};
  const details: Record<string, unknown> = {};
  for (const key of DURABLE_REJECTION_DETAIL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) {
      details[key] = payload[key];
    }
  }
  return details;
}

function errorResponse(
  headers: Record<string, string>,
  status: number,
  code: string,
  error: string,
  details: Record<string, unknown> = {},
): Response {
  return jsonResponse({ ...details, ok: false, code, error }, headers, status);
}
function hasExactSuccessEnvelopeFields(
  result: Record<string, unknown>,
  expectedReceiptOnly: boolean,
  requireReceiptOnly: boolean,
): boolean {
  if (Object.prototype.hasOwnProperty.call(result, 'status')) {
    if (
      typeof result.status !== 'number'
      || !Number.isInteger(result.status)
      || result.status < 200
      || result.status > 299
    ) {
      return false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(result, 'resolution')) {
    if (typeof result.resolution !== 'string' || result.resolution !== 'completed') {
      return false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(result, 'receiptOnly')) {
    return typeof result.receiptOnly === 'boolean'
      && result.receiptOnly === expectedReceiptOnly;
  }
  return !requireReceiptOnly;
}

function isExactFocusActionSuccess(
  result: Record<string, unknown> | null,
  expectedOperationId: string,
  expectedAction: string,
  requestedTaskId: string | undefined,
  expectedReceiptOnly = false,
  requireReceiptOnly = false,
): boolean {
  if (
    !result
    || result.ok !== true
    || result.operationId !== expectedOperationId
    || result.action !== expectedAction
    || typeof result.taskId !== 'string'
    || !isUuidLike(result.taskId)
    || !hasExactSuccessEnvelopeFields(
      result,
      expectedReceiptOnly,
      requireReceiptOnly,
    )
  ) {
    return false;
  }
  return requestedTaskId === undefined || result.taskId === requestedTaskId;
}

function invalidDurableSuccess(
  headers: Record<string, string>,
  operationId: string,
  receiptOnly: boolean,
): Response {
  return errorResponse(
    headers,
    502,
    'INVALID_DURABLE_RESPONSE',
    'Durable focus action returned an invalid success acknowledgement',
    { operationId, ...(receiptOnly ? { receiptOnly: true } : {}) },
  );
}

async function loadDevice(
  client: SupabaseAdminClient,
  rawToken: string,
): Promise<WidgetDeviceRow | null> {
  const tokenHash = await sha256Hex(rawToken);
  const byHash = await client
    .from('widget_devices')
    .select(WIDGET_DEVICE_SELECT)
    .eq('token_hash', tokenHash)
    .maybeSingle();
  if (byHash.error) {
    throw new Error(`load widget device by token_hash failed: ${byHash.error.message}`);
  }
  if (byHash.data) return byHash.data as unknown as WidgetDeviceRow;

  const parsed = parseWidgetToken(rawToken);
  if (!parsed) return null;

  const byId = await client
    .from('widget_devices')
    .select(WIDGET_DEVICE_SELECT)
    .eq('id', parsed.deviceId)
    .maybeSingle();
  if (byId.error) {
    throw new Error(`load widget device by id failed: ${byId.error.message}`);
  }
  const row = byId.data as unknown as WidgetDeviceRow | null;
  if (!row) return null;
  if (row.token_hash) return null;

  if (row.binding_generation !== parsed.bindingGeneration) return null;
  const secretHash = await sha256Hex(parsed.secret);
  if (secretHash !== row.secret_hash) return null;
  return row;
}

async function loadActiveFocusSessionById(
  client: SupabaseAdminClient,
  userId: string,
  focusSessionId: string,
): Promise<FocusSessionRow | null> {
  const result = await client
    .from('focus_sessions')
    .select(FOCUS_SESSION_SELECT)
    .eq('user_id', userId)
    .eq('id', focusSessionId)
    .is('ended_at', null)
    .maybeSingle();

  if (result.error) {
    throw new Error(`load focus session failed: ${result.error.message}`);
  }
  return result.data as FocusSessionRow | null;
}

async function loadActiveFocusSessions(
  client: SupabaseAdminClient,
  userId: string,
): Promise<FocusSessionRow[]> {
  const result = await client
    .from('focus_sessions')
    .select(FOCUS_SESSION_SELECT)
    .eq('user_id', userId)
    .is('ended_at', null)
    .order('updated_at', { ascending: false })
    .limit(2);

  if (result.error) {
    throw new Error(`load focus sessions failed: ${result.error.message}`);
  }
  if (Array.isArray(result.data)) return result.data as FocusSessionRow[];
  return result.data ? [result.data as FocusSessionRow] : [];
}

function readOptionalStringField(source: unknown, key: string): string | null {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    return null;
  }

  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

type TaskSourceKind = 'project-task' | 'dock-created';

type TaskPatchProvenance =
  | {
      ok: true;
      targetTaskId: string;
      sourceKind: TaskSourceKind;
      taskPatchId: string | null;
    }
  | {
      ok: false;
      code: 'TASK_SOURCE_PROVENANCE_UNRESOLVED';
      error: string;
    };

function unresolvedTaskProvenance(error: string): TaskPatchProvenance {
  return {
    ok: false,
    code: 'TASK_SOURCE_PROVENANCE_UNRESOLVED',
    error,
  };
}

function resolveTaskPatchProvenance(
  snapshot: unknown,
  targetTaskId: string | null,
): TaskPatchProvenance {
  if (!targetTaskId || targetTaskId.trim().length === 0) {
    return unresolvedTaskProvenance(
      'Target task is missing from the focus snapshot; sourceKind cannot be verified',
    );
  }
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) {
    return unresolvedTaskProvenance(
      'Focus snapshot is invalid; target task sourceKind cannot be verified',
    );
  }

  const rawEntries = (snapshot as { entries?: unknown }).entries;
  if (!Array.isArray(rawEntries)) {
    return unresolvedTaskProvenance(
      'Focus snapshot has no entries array; target task sourceKind cannot be verified',
    );
  }
  const matches = rawEntries.filter(
    entry => readOptionalStringField(entry, 'taskId') === targetTaskId,
  );
  if (matches.length === 0) {
    return unresolvedTaskProvenance(
      'Target task is missing from the focus snapshot; sourceKind cannot be verified',
    );
  }
  if (matches.length > 1) {
    return unresolvedTaskProvenance(
      'Target task appears more than once in the focus snapshot; sourceKind is ambiguous',
    );
  }

  const sourceKind = readOptionalStringField(matches[0], 'sourceKind');
  const sourceProjectId = (matches[0] as Record<string, unknown>).sourceProjectId;
  const hasOwnSourceProjectId = Object.prototype.hasOwnProperty.call(matches[0], 'sourceProjectId');
  if (sourceKind === 'project-task') {
    if (!isUuidLike(sourceProjectId)) {
      return unresolvedTaskProvenance(
        'project-task provenance requires sourceProjectId to be a non-empty UUID',
      );
    }
    return {
      ok: true,
      targetTaskId,
      sourceKind,
      taskPatchId: targetTaskId,
    };
  }
  if (sourceKind === 'dock-created') {
    if (!hasOwnSourceProjectId || sourceProjectId !== null) {
      return unresolvedTaskProvenance(
        'dock-created provenance requires sourceProjectId to be explicitly null',
      );
    }
    return {
      ok: true,
      targetTaskId,
      sourceKind,
      taskPatchId: null,
    };
  }
  return unresolvedTaskProvenance(
    "Target task sourceKind must be 'project-task' or 'dock-created'",
  );
}

function actionErrorStatus(code: string): number {
  if (code === 'SECONDARY_TASK_NOT_FOUND' || code === 'FOCUS_TARGET_NOT_FOUND') return 404;
  if (code === 'INVALID_WAIT_MINUTES' || code === 'INVALID_SESSION_STATE') return 400;
  return 409;
}

async function handleRequest(req: Request): Promise<Response> {
  const corsHeaders = getCorsHeaders(req.headers.get('Origin'), 'POST, OPTIONS', 'pages');
  const responseHeaders = withPrivateNoStoreHeaders(corsHeaders);

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: responseHeaders });
  }

  if (req.method !== 'POST') {
    return errorResponse(responseHeaders, 405, 'METHOD_NOT_ALLOWED', 'Only POST is supported');
  }

  const token = getBearerToken(req);
  if (!token) {
    return errorResponse(responseHeaders, 401, 'AUTH_REQUIRED', 'Missing widget bearer token');
  }

  let body: RequestBody;
  try {
    const parsedBody = await readWidgetRequestJson<unknown>(req);
    if (typeof parsedBody !== 'object' || parsedBody === null || Array.isArray(parsedBody)) {
      return errorResponse(
        responseHeaders,
        400,
        'INVALID_BODY',
        'Request body must be a JSON object',
      );
    }
    body = parsedBody as RequestBody;
  } catch (error) {
    if (isWidgetRequestBodyTooLargeError(error)) {
      return errorResponse(responseHeaders, 413, 'REQUEST_BODY_TOO_LARGE', 'Request body too large');
    }

    return errorResponse(responseHeaders, 400, 'INVALID_BODY', 'Request body must be valid JSON');
  }

  if (
    Object.prototype.hasOwnProperty.call(body, 'receiptOnly')
    && typeof body.receiptOnly !== 'boolean'
  ) {
    return errorResponse(
      responseHeaders,
      400,
      'INVALID_RECEIPT_ONLY',
      'receiptOnly must be a boolean when provided',
    );
  }

  const requestAction = body.action;
  const requestedReceiptAction = typeof body.receiptAction === 'string'
    ? body.receiptAction
    : undefined;
  const hasReceiptAction = Object.prototype.hasOwnProperty.call(body, 'receiptAction')
    && body.receiptAction !== undefined
    && body.receiptAction !== null;
  const inspectReceipt = requestAction === INSPECT_RECEIPT_ACTION;
  if (inspectReceipt) {
    if (
      requestedReceiptAction !== 'promote-secondary'
      && !FRONT_ACTIONS.has(requestedReceiptAction ?? '')
    ) {
      return errorResponse(
        responseHeaders,
        400,
        'INVALID_RECEIPT_ACTION',
        "receiptAction must be 'promote-secondary', 'complete-front', or 'wait-front'",
      );
    }
  } else if (requestAction !== 'promote-secondary' && !FRONT_ACTIONS.has(requestAction ?? '')) {
    return errorResponse(
      responseHeaders,
      400,
      'INVALID_ACTION',
      "action must be 'promote-secondary', 'complete-front', or 'wait-front'",
    );
  }
  if (!inspectReceipt && body.receiptOnly === true) {
    return errorResponse(
      responseHeaders,
      400,
      'RECEIPT_ONLY_ACTION_REQUIRED',
      'Use action "inspect-receipt" with receiptAction for receipt-only reconciliation',
    );
  }
  if (!inspectReceipt && hasReceiptAction) {
    return errorResponse(
      responseHeaders,
      400,
      'INVALID_ACTION_PAYLOAD',
      'receiptAction is only valid for action "inspect-receipt"',
    );
  }

  // inspect-receipt is intentionally outside the legacy business-action allowlist: pre-upgrade
  // Edge handlers reject it as INVALID_ACTION before touching device or receipt state.
  const action = inspectReceipt ? requestedReceiptAction : requestAction;
  const requestedTaskId = typeof body.taskId === 'string' ? body.taskId : undefined;
  const requestedWaitMinutes = typeof body.waitMinutes === 'number'
    ? body.waitMinutes
    : undefined;
  const hasFocusSessionId = Object.prototype.hasOwnProperty.call(body, 'focusSessionId')
    && body.focusSessionId !== undefined
    && body.focusSessionId !== null;
  const requestedFocusSessionId = hasFocusSessionId && typeof body.focusSessionId === 'string'
    ? body.focusSessionId.trim()
    : undefined;
  if (hasFocusSessionId && (!requestedFocusSessionId || !isUuidLike(requestedFocusSessionId))) {
    return errorResponse(
      responseHeaders,
      400,
      'INVALID_FOCUS_SESSION_ID',
      'focusSessionId must be a UUID when provided',
    );
  }
  if (action === 'promote-secondary') {
    if (!isUuidLike(requestedTaskId)) {
      return errorResponse(responseHeaders, 400, 'INVALID_TASK_ID', 'taskId must be a UUID');
    }
  } else if (requestedTaskId !== undefined && !isUuidLike(requestedTaskId)) {
    return errorResponse(responseHeaders, 400, 'INVALID_TASK_ID', 'taskId must be a UUID');
  }
  if (action === 'wait-front') {
    if (!isValidFocusWaitMinutes(requestedWaitMinutes)) {
      return errorResponse(
        responseHeaders,
        400,
        'INVALID_WAIT_MINUTES',
        `waitMinutes must be a safe integer between ${FOCUS_WAIT_MINUTES_MIN} and ${FOCUS_WAIT_MINUTES_MAX}`,
      );
    }
  } else if (body.waitMinutes !== undefined && body.waitMinutes !== null) {
    return errorResponse(
      responseHeaders,
      400,
      'INVALID_ACTION_PAYLOAD',
      'waitMinutes is only valid for wait-front',
    );
  }
  let requestedWaitStartedAt: string | undefined;
  const expectedTapRevision = body.focusSessionUpdatedAt;
  if (expectedTapRevision !== undefined && (inspectReceipt || action !== 'wait-front'
    || typeof expectedTapRevision !== 'string' || expectedTapRevision.length > 40
    || !Number.isFinite(Date.parse(expectedTapRevision)))) {
    return errorResponse(responseHeaders, 400, 'INVALID_ACTION_PAYLOAD', 'Invalid Focus session revision');
  }
  if (body.actionAt !== undefined && body.actionAt !== null) {
    const actionAt = body.actionAt;
    const parsedActionAt = typeof actionAt === 'string' && (actionAt.length === 20 || actionAt.length === 24)
      ? Date.parse(actionAt) : Number.NaN;
    const canonical = Number.isFinite(parsedActionAt) ? new Date(parsedActionAt).toISOString() : undefined;
    if (inspectReceipt || action !== 'wait-front' || !canonical || typeof actionAt !== 'string'
      || (actionAt !== canonical && actionAt !== canonical.replace('.000Z', 'Z'))
      || parsedActionAt > Date.now() + 60_000) {
      return errorResponse(
        responseHeaders,
        400,
        'INVALID_ACTION_TIMESTAMP',
        'actionAt must be a UTC timestamp for wait-front within clock-skew tolerance',
      );
    }
    requestedWaitStartedAt = canonical;
  }
  if (typeof body.operationId !== 'string' || body.operationId.trim().length === 0) {
    return errorResponse(responseHeaders, 400, 'OPERATION_ID_REQUIRED', 'operationId is required');
  }
  const operationId = body.operationId.trim();
  if (!isUuidLike(operationId)) {
    return errorResponse(responseHeaders, 400, 'INVALID_OPERATION_ID', 'operationId must be a UUID');
  }
  const { instanceId, activationId } = body;
  if ((instanceId !== undefined && (!isUuidLike(instanceId) || inspectReceipt))
    || (activationId !== undefined && (!isUuidLike(activationId) || instanceId === undefined))) {
    return errorResponse(responseHeaders, 400, 'INVALID_WIDGET_INSTALLATION', 'Invalid widget installation scope');
  }
  const receiptOnlyErrorDetails = inspectReceipt
    ? { operationId, receiptOnly: true }
    : {};
  const hasOriginBindingGeneration = Object.prototype.hasOwnProperty.call(
    body,
    'originBindingGeneration',
  );
  const requestedOriginBindingGeneration = body.originBindingGeneration;
  if (
    hasOriginBindingGeneration
    && (
      typeof requestedOriginBindingGeneration !== 'number'
      || !Number.isSafeInteger(requestedOriginBindingGeneration)
      || requestedOriginBindingGeneration < 1
    )
  ) {
    return errorResponse(
      responseHeaders,
      400,
      'INVALID_BINDING_GENERATION',
      'originBindingGeneration must be a positive safe integer when provided',
      receiptOnlyErrorDetails,
    );
  }

  if (!hasServiceRoleConfig()) {
    return jsonResponse({ ok: false, ...serviceNotConfiguredPayload() }, responseHeaders, 503);
  }

  const client = createServiceRoleClient();
  let device: WidgetDeviceRow | null = null;
  try {
    device = await loadDevice(client, token);
  } catch (error) {
    console.error('[widget-focus-action] load device failed', error);
    return errorResponse(responseHeaders, 500, 'DEVICE_LOOKUP_FAILED', 'Failed to verify widget token', receiptOnlyErrorDetails);
  }

  if (!device) {
    return errorResponse(responseHeaders, 401, 'TOKEN_INVALID', 'Widget token is invalid', receiptOnlyErrorDetails);
  }
  if (device.revoked_at) {
    return errorResponse(responseHeaders, 401, 'DEVICE_REVOKED', 'Widget binding has been revoked', receiptOnlyErrorDetails);
  }
  if (new Date(device.expires_at).getTime() <= Date.now()) {
    return errorResponse(responseHeaders, 401, 'TOKEN_EXPIRED', 'Widget token has expired', receiptOnlyErrorDetails);
  }

  // Legacy clients omit this field. Newer clients bind a new operation to the
  // exact binding generation observed at origin; never substitute the current token.
  if (
    hasOriginBindingGeneration
    && requestedOriginBindingGeneration !== device.binding_generation
  ) {
    return errorResponse(
      responseHeaders,
      409,
      'BINDING_GENERATION_MISMATCH',
      'Widget action originated from a stale binding generation',
      receiptOnlyErrorDetails,
    );
  }

  // inspect-receipt reuses the same p_apply:false receipt probe as normal replay and maps
  // p_action from receiptAction. It never applies a new action, but resolving an existing
  // unknown receipt may append its normal resolution audit row in SQL; it is not strictly read-only.
  const replayProbe = await client.rpc<WidgetFocusActionRpcResult>('apply_widget_focus_action', {
    p_user_id: device.user_id,
    p_device_id: device.id,
    p_binding_generation: hasOriginBindingGeneration
      ? requestedOriginBindingGeneration
      : device.binding_generation,
    p_operation_id: operationId,
    p_action: action,
    p_task_id: requestedTaskId ?? null,
    p_wait_minutes: requestedWaitMinutes ?? null,
    p_apply: false,
    p_focus_session_id: requestedFocusSessionId ?? null,
    p_expected_updated_at: null,
    p_next_session_state: null,
    p_action_result: null,
    p_action_now: null,
    p_task_patch_id: null,
    p_task_patch_kind: null,
    p_task_patch_wait_minutes: null,
  });
  if (replayProbe.error) {
    console.error('[widget-focus-action] durable replay probe failed', replayProbe.error);
    return errorResponse(
      responseHeaders,
      503,
      'RECEIPT_LOOKUP_FAILED',
      'Failed to verify operation receipt',
      receiptOnlyErrorDetails,
    );
  }
  const { receiptFocusSessionId, ...replay } = (replayProbe.data ?? {}) as Record<string, unknown>;
  const replayIsReceiptMiss = replay.ok === false && replay.code === 'RECEIPT_NOT_FOUND';
  // The RPC proves the session from the owner-scoped locked receipt. A successful
  // explicit-session replay from an older RPC is retryable until proof is present.
  if (requestedFocusSessionId && replay.ok === true) {
    if (receiptFocusSessionId === undefined) {
      return errorResponse(
        responseHeaders,
        503,
        'RECEIPT_IDENTITY_LOOKUP_FAILED',
        'Failed to verify durable focus receipt identity',
        { operationId, ...(inspectReceipt ? { receiptOnly: true } : {}) },
      );
    }
    if (receiptFocusSessionId !== requestedFocusSessionId) {
      return errorResponse(
        responseHeaders,
        409,
        'OPERATION_ID_CONFLICT',
        'operationId is already bound to a different focus session',
        { operationId, ...(inspectReceipt ? { receiptOnly: true } : {}) },
      );
    }
  }
  if (inspectReceipt) {
    // This branch terminates immediately after the existing p_apply:false receipt lookup:
    // it must never load the latest focus session, build a new snapshot, or call p_apply:true.
    if (replay?.ok === true) {
      if (!hasExactSuccessEnvelopeFields(replay, true, false)) {
        return invalidDurableSuccess(responseHeaders, operationId, true);
      }
      const inspectionSuccess = { ...replay, receiptOnly: true };
      if (!isExactFocusActionSuccess(
        inspectionSuccess,
        operationId,
        action!,
        requestedTaskId,
        true,
        true,
      )) {
        return invalidDurableSuccess(responseHeaders, operationId, true);
      }
      return jsonResponse(inspectionSuccess, responseHeaders, 200);
    }
    if (replayIsReceiptMiss) {
      return errorResponse(
        responseHeaders,
        404,
        'RECEIPT_NOT_FOUND',
        'No durable receipt was found for this operation; the original action is missing or not recorded, and is not known to be cancelled',
        { operationId, receiptOnly: true },
      );
    }
    const status = typeof replay?.status === 'number' ? replay.status : 409;
    const code = typeof replay?.code === 'string' ? replay.code : 'DURABLE_REPLAY_REJECTED';
    const error = typeof replay?.error === 'string' ? replay.error : 'Durable focus action replay was rejected';
    const details = readDurableRejectionDetails(replay);
    const responseOperationId = typeof details.operationId === 'string' && details.operationId.trim().length > 0
      ? details.operationId
      : operationId;
    return errorResponse(
      responseHeaders,
      status,
      code,
      error,
      { ...details, operationId: responseOperationId, receiptOnly: true },
    );
  }
  if (replay?.ok === true) {
    if (!isExactFocusActionSuccess(replay, operationId, action!, requestedTaskId, false, false)) {
      return invalidDurableSuccess(responseHeaders, operationId, false);
    }
    return jsonResponse(replay, responseHeaders, 200);
  }
  if (!replayIsReceiptMiss) {
    const status = typeof replay?.status === 'number' ? replay.status : 409;
    const code = typeof replay?.code === 'string' ? replay.code : 'DURABLE_REPLAY_REJECTED';
    const error = typeof replay?.error === 'string' ? replay.error : 'Durable focus action replay was rejected';
    return errorResponse(
      responseHeaders,
      status,
      code,
      error,
      readDurableRejectionDetails(replay),
    );
  }

  let session: FocusSessionRow | null = null;
  try {
    if (requestedFocusSessionId) {
      session = await loadActiveFocusSessionById(client, device.user_id, requestedFocusSessionId);
    } else {
      const activeSessions = await loadActiveFocusSessions(client, device.user_id);
      if (activeSessions.length > 1) {
        return errorResponse(
          responseHeaders,
          409,
          'AMBIGUOUS_ACTIVE_SESSION',
          'Multiple active focus sessions exist; provide focusSessionId',
        );
      }
      session = activeSessions[0] ?? null;
    }
  } catch (error) {
    console.error('[widget-focus-action] load focus session failed', error);
    return errorResponse(responseHeaders, 500, 'FOCUS_SESSION_LOOKUP_FAILED', 'Failed to load focus session');
  }
  if (!session) {
    if (requestedFocusSessionId) {
      return errorResponse(
        responseHeaders,
        409,
        'FOCUS_SESSION_MISMATCH',
        'focusSessionId does not match the active focus session',
      );
    }
    return errorResponse(responseHeaders, 404, 'ACTIVE_FOCUS_SESSION_NOT_FOUND', 'No active focus session found');
  }

  // Both summary and this lookup preserve the exact PostgREST value. Comparing parsed
  // milliseconds would erase the microseconds that can distinguish an A→B→A transition.
  if ((expectedTapRevision !== undefined && expectedTapRevision !== session.updated_at)
    || (requestedWaitStartedAt !== undefined && expectedTapRevision === undefined)) {
    return errorResponse(responseHeaders, 409, 'FOCUS_SESSION_REVISION_CHANGED', 'Focus changed since the widget action');
  }
  if (requestedWaitStartedAt && Date.parse(requestedWaitStartedAt) < Date.parse(session.started_at)) {
    return errorResponse(responseHeaders, 400, 'INVALID_ACTION_TIMESTAMP', 'actionAt predates the Focus session');
  }
  // A client tap timestamp is limited to the wait fields, never the server CAS/version or receipt time.
  const nowIso = new Date().toISOString();
  const actionResult = (() => {
    if (action === 'promote-secondary') {
      if (requestedTaskId === undefined) {
        return { ok: false, code: 'INVALID_TASK_ID', error: 'taskId must be a UUID' } as const;
      }
      const promoteTaskId = requestedTaskId as string;
      return promoteSecondaryTaskToC2(session.session_state, promoteTaskId, nowIso);
    }

    if (action === 'complete-front') {
      return completeFrontTask(session.session_state, requestedTaskId, nowIso);
    }

    if (requestedWaitMinutes === undefined) {
      return {
        ok: false,
        code: 'INVALID_WAIT_MINUTES',
        error: 'waitMinutes must be a safe integer between 1 and 14400',
      } as const;
    }

    const waitMinutes = requestedWaitMinutes as number;
    return suspendFrontTask(session.session_state, requestedTaskId, waitMinutes, nowIso, requestedWaitStartedAt);
  })();
  if (!actionResult.ok) {
    return errorResponse(responseHeaders, actionErrorStatus(actionResult.code), actionResult.code, actionResult.error);
  }

  let responseTaskId = requestedTaskId ?? null;
  let taskPatchId: string | null = null;
  if (FRONT_ACTIONS.has(action ?? '')) {
    const actionTargetTaskId = action === 'complete-front'
      ? readOptionalStringField(actionResult, 'completedTaskId')
      : readOptionalStringField(actionResult, 'suspendedTaskId');
    const taskProvenance = resolveTaskPatchProvenance(
      session.session_state,
      actionTargetTaskId,
    );
    if (!taskProvenance.ok) {
      return errorResponse(
        responseHeaders,
        409,
        taskProvenance.code,
        taskProvenance.error,
        { operationId },
      );
    }
    responseTaskId = taskProvenance.targetTaskId;
    taskPatchId = taskProvenance.taskPatchId;
  }

  const taskPatchKind = taskPatchId
    ? action === 'complete-front'
      ? 'complete'
      : action === 'wait-front'
        ? 'wait'
        : null
    : null;
  const actionArgs = {
    p_user_id: device.user_id,
    p_device_id: device.id,
    p_binding_generation: hasOriginBindingGeneration
      ? requestedOriginBindingGeneration
      : device.binding_generation,
    p_operation_id: operationId,
    p_action: action,
    p_task_id: requestedTaskId ?? null,
    p_wait_minutes: requestedWaitMinutes ?? null,
    p_focus_session_id: session.id,
    p_expected_updated_at: session.updated_at,
    p_next_session_state: actionResult.snapshot,
    p_action_result: {
      action,
      taskId: responseTaskId,
      mainTaskId: actionResult.mainTaskId,
      comboSelectIds: actionResult.comboSelectIds,
      backupIds: actionResult.backupIds,
      ...('waitEndAt' in actionResult && actionResult.waitEndAt ? { waitEndAt: actionResult.waitEndAt } : {}),
    },
    p_action_now: nowIso,
    p_task_patch_id: taskPatchId,
    p_task_patch_kind: taskPatchKind,
    p_task_patch_wait_minutes: taskPatchKind === 'wait' ? requestedWaitMinutes ?? null : null,
  };
  const rpcResult = instanceId === undefined
    ? await client.rpc<WidgetFocusActionRpcResult>('apply_widget_focus_action', { ...actionArgs, p_apply: true })
    : await client.rpc<WidgetFocusActionRpcResult>('apply_widget_focus_action_for_instance', {
      ...actionArgs, p_instance_id: instanceId, p_activation_id: activationId ?? null,
    });
  if (rpcResult.error) {
    console.error('[widget-focus-action] durable action RPC failed', rpcResult.error);
    return withSentryFailure(
      errorResponse(responseHeaders, 503, 'DURABLE_ACTION_FAILED', 'Failed to commit durable focus action'),
      rpcResult.error,
    );
  }
  const result = rpcResult.data as Record<string, unknown> | null;
  if (!result || result.ok !== true) {
    const status = typeof result?.status === 'number' ? result.status : 409;
    const code = typeof result?.code === 'string' ? result.code : 'DURABLE_ACTION_REJECTED';
    const error = typeof result?.error === 'string' ? result.error : 'Durable focus action was rejected';
    return errorResponse(
      responseHeaders,
      status,
      code,
      error,
      readDurableRejectionDetails(result),
    );
  }
  if (!isExactFocusActionSuccess(result, operationId, action!, requestedTaskId, false, false)) {
    return invalidDurableSuccess(responseHeaders, operationId, false);
  }
  return jsonResponse(result, responseHeaders, 200);
}

serveWithSentry('widget-focus-action', async (req) => {
  try {
    return await handleRequest(req);
  } catch (error) {
    console.error('[widget-focus-action] unhandled', error);
    const corsHeaders = getCorsHeaders(req.headers.get('Origin'), 'POST, OPTIONS', 'pages');
    const responseHeaders = withPrivateNoStoreHeaders(corsHeaders);
    return withSentryFailure(
      errorResponse(responseHeaders, 500, 'INTERNAL_ERROR', 'Unexpected error'),
      error,
    );
  }
});
