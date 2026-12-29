import { TIMEOUT_CONFIG } from '../config/timeout.config';
import { environment } from '../environments/environment';
import {
  ErrorCodes,
  extractErrorMessage,
  failure,
  humanizeErrorMessage,
  success,
  type OperationError,
  type Result,
} from '../utils/result';
import type { AndroidWidgetBootstrapRequest } from '../utils/startup-entry-intent';
import {
  extractSupabaseFunctionErrorMessage,
  readSupabaseFunctionErrorStatus,
} from '../utils/supabase-functions-error';
import { withTimeout } from '../utils/timeout';
import type { SupabaseClientService } from '../services/supabase-client.service';
import type {
  AndroidWidgetBootstrapCallbackResult,
  WidgetOwnerContextResult,
  WidgetRegisterResult,
} from '../services/widget-binding.service';
export type { AndroidWidgetBootstrapCallbackResult } from '../services/widget-binding.service';

async function isInvalidWidgetBootstrapTicket(error: unknown): Promise<boolean> {
  if (readSupabaseFunctionErrorStatus(error) !== 400) return false;
  const context = (error as { context: unknown }).context;
  if (!(context instanceof Response)) return false;
  try {
    const body: unknown = await withTimeout(context.clone().json(), { timeout: TIMEOUT_CONFIG.QUICK });
    return typeof body === 'object' && body !== null && 'code' in body
      && (body.code === 'INVALID_TICKET' || body.code === 'TICKET_ID_MISMATCH');
  } catch {
    return false;
  }
}

export type RegisterDeviceParams = {
  deviceId: string;
  installationId: string;
  deviceSecret: string;
  platform: string;
  pushToken?: string | null;
  clientVersion?: string | null;
  clientSurface?: string | null;
  expectedBindingGeneration?: number | null;
  persistRuntimeBinding?: boolean;
  instance?: { id: string; hostInstanceId: string; sizeBucket: string };
  activationId?: string;
  expectedOwnerUserId?: string | null;
};

export interface WidgetBootstrapProtocolLogger {
  warn(message: string, context?: unknown): void;
}

export interface WidgetBootstrapProtocolClientOptions {
  readonly supabase: Pick<SupabaseClientService, 'isConfigured' | 'clientAsync'>;
  readonly logger: WidgetBootstrapProtocolLogger;
  readonly ownerReader: () => string | null;
  readonly loginRevisionReader?: () => number;
  /** Minimal-island mode: fixed diagnostics and fixed failures only. */
  readonly safeDiagnostics?: boolean;
  readonly legacyRegisterDevice?: (
    params: RegisterDeviceParams,
  ) => Promise<Result<WidgetRegisterResult, OperationError>>;
}

const ANDROID_WIDGET_HOST_PACKAGE = 'app.nanoflow.twa';
declare const NANOFLOW_LOCAL_WIDGET_LAB: boolean | undefined;
const WIDGET_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WIDGET_BOOTSTRAP_TICKET_PATTERN = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,8192}$/;
const SAFE_REGISTER_FAILURE_MESSAGE = 'Android 小组件绑定暂不可用，请稍后重试。';
const SAFE_BOOTSTRAP_FAILURE_MESSAGE = 'Android 小组件初始化暂不可用，请稍后重试。';
const SAFE_DIAGNOSTIC_MESSAGE = 'Android widget bootstrap diagnostic';
const SAFE_DIAGNOSTIC_ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'AbortError',
  'TimeoutError',
  'FunctionsFetchError',
  'FunctionsHttpError',
  'FunctionsRelayError',
  'AuthApiError',
  'AuthRetryableFetchError',
  'AuthSessionMissingError',
]);

type WidgetBootstrapDiagnosticStage =
  | 'owner-snapshot-mismatch'
  | 'register-invoke-error'
  | 'register-owner-changed'
  | 'register-session-changed'
  | 'register-exception'
  | 'owner-hint-invalid'
  | 'owner-hint-mismatch'
  | 'owner-context-invoke-error'
  | 'owner-context-owner-changed'
  | 'owner-context-session-changed'
  | 'owner-context-exception'
  | 'ticket-invoke-error'
  | 'ticket-owner-changed'
  | 'ticket-session-changed'
  | 'ticket-session-unconfirmed'
  | 'ticket-response-invalid'
  | 'ticket-callback-invalid'
  | 'ticket-exception';

type WidgetBootstrapDiagnosticCategory =
  | 'identity-mismatch'
  | 'validation'
  | 'transport-error'
  | 'exception';

function safeDiagnosticErrorType(error: unknown): string {
  if (error === undefined) return 'none';
  if (error === null) return 'null';
  if (error instanceof Error) {
    return SAFE_DIAGNOSTIC_ERROR_TYPES.has(error.name) ? error.name : 'Error';
  }
  return typeof error;
}

interface CapturedCommandSession {
  readonly ownerUserId: string;
  readonly identityFence: string;
  readonly fenceCapturedAt: string;
  readonly accessToken: string;
}

/**
 * Digest the auth session identity without ever persisting the JWT.
 * sha256(ownerUserId NUL accessToken) changes on a new login session, which is
 * exactly the boundary that must not be crossed during bootstrap or revocation.
 */
async function digestSessionIdentity(ownerUserId: string, accessToken: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${ownerUserId}\u0000${accessToken}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Pure Android widget bootstrap protocol client. Kept outside WidgetBindingService
 * so the minimal island never imports AuthService or its DI graph.
 */
export class WidgetBootstrapProtocolClient {
  private readonly logger: WidgetBootstrapProtocolLogger;
  private readonly supabase: WidgetBootstrapProtocolClientOptions['supabase'];

  constructor(private readonly options: WidgetBootstrapProtocolClientOptions) {
    this.logger = options.logger;
    this.supabase = options.supabase;
  }

  private currentAppOwner(): string | null {
    return this.options.ownerReader();
  }

  private warnDiagnostic(
    stage: WidgetBootstrapDiagnosticStage,
    category: WidgetBootstrapDiagnosticCategory,
    legacyMessage: string,
    legacyContext?: unknown,
    error?: unknown,
  ): void {
    if (this.options.safeDiagnostics) {
      this.logger.warn(SAFE_DIAGNOSTIC_MESSAGE, {
        stage,
        category,
        errorType: safeDiagnosticErrorType(error),
      });
      return;
    }
    if (legacyContext === undefined) {
      this.logger.warn(legacyMessage);
    } else {
      this.logger.warn(legacyMessage, legacyContext);
    }
  }

  private async failTransport<T>(
    stage: WidgetBootstrapDiagnosticStage,
    legacyMessage: string,
    fallbackMessage: string,
    safeMessage: string,
    error: unknown,
  ): Promise<Result<T, OperationError>> {
    if (this.options.safeDiagnostics) {
      this.warnDiagnostic(stage, 'transport-error', legacyMessage, undefined, error);
      return failure(ErrorCodes.OPERATION_FAILED, safeMessage);
    }
    const message = humanizeErrorMessage(
      await extractSupabaseFunctionErrorMessage(error, fallbackMessage),
    );
    this.warnDiagnostic(stage, 'transport-error', legacyMessage, { message }, error);
    return failure(ErrorCodes.OPERATION_FAILED, message);
  }

  private async failException<T>(
    stage: WidgetBootstrapDiagnosticStage,
    legacyMessage: string,
    safeMessage: string,
    error: unknown,
    legacyContext: 'error' | 'errorType' = 'error',
  ): Promise<Result<T, OperationError>> {
    if (this.options.safeDiagnostics) {
      this.warnDiagnostic(stage, 'exception', legacyMessage, undefined, error);
      return failure(ErrorCodes.OPERATION_FAILED, safeMessage);
    }
    const message = humanizeErrorMessage(
      await extractSupabaseFunctionErrorMessage(error, extractErrorMessage(error)),
    );
    this.warnDiagnostic(
      stage,
      'exception',
      legacyMessage,
      legacyContext === 'errorType'
        ? { message, errorType: error instanceof Error ? error.name : typeof error }
        : { message, error },
      error,
    );
    return failure(ErrorCodes.OPERATION_FAILED, message);
  }

  /**
   * Session identity used to fence a command.
   * The digest is sha256(ownerUserId NUL accessToken): the raw JWT never leaves memory.
   * A token refresh yields a new digest, so commands are matched against the exact
   * session that created them rather than the mutable `authIdentityGeneration`.
   */
  private async captureCommandIdentity(
    resolvedClient?: unknown,
    expectedOwnerUserId: string | null = null,
  ): Promise<CapturedCommandSession | null> {
    // Read the session from the same client that supabase-js will use for the
    // bearer header, so the captured fence is the exact request identity.
    // When an application owner snapshot is supplied, a session whose user no
    // longer matches it must not be adopted as the command's origin.
    let client = resolvedClient as { auth?: { getSession?: () => Promise<unknown> } } | null | undefined;
    if (!client) {
      client = await this.supabase.clientAsync().catch(() => null);
    }
    if (!client?.auth?.getSession) return null;

    type SessionShape = { user?: { id?: string } | null; access_token?: string };
    const result = await (client.auth.getSession() as Promise<{
      data?: { session?: SessionShape };
      error?: unknown;
    }>).catch(() => null);
    if (!result || result.error) return null;
    const session: SessionShape | null = result.data?.session ?? null;

    const ownerUserId = session?.user?.id?.trim();
    const accessToken = session?.access_token?.trim();
    if (!ownerUserId || !accessToken) return null;
    if (expectedOwnerUserId && ownerUserId !== expectedOwnerUserId) {
      this.warnDiagnostic(
        'owner-snapshot-mismatch',
        'identity-mismatch',
        'Widget 会话 owner 与应用 owner 快照不一致，拒绝取用',
        { expectedOwnerUserId },
      );
      return null;
    }

    return {
      ownerUserId,
      identityFence: await digestSessionIdentity(ownerUserId, accessToken),
      fenceCapturedAt: new Date().toISOString(),
      accessToken,
    };
  }

  private resolveIdentityMismatch(
    operation: { readonly ownerUserId?: string; readonly identityFence?: string; readonly [key: string]: unknown },
    current: CapturedCommandSession | null,
  ): 'legacy-owner-unknown' | 'identity-fence-unavailable' | 'owner-mismatch' | 'session-fence-mismatch' | null {
    if (!operation.ownerUserId || !operation.identityFence) return 'legacy-owner-unknown';
    if (!current) return 'identity-fence-unavailable';
    if (operation.ownerUserId !== current.ownerUserId) return 'owner-mismatch';
    if (operation.identityFence !== current.identityFence) return 'session-fence-mismatch';
    return null;
  }

  /**
   * 注册 Widget 设备绑定并返回宿主后续所需的只读 token / binding 元数据。
   */
  async registerDevice(params: RegisterDeviceParams): Promise<Result<WidgetRegisterResult, OperationError>> {
    if (!this.supabase.isConfigured) {
      return failure(ErrorCodes.OPERATION_FAILED, 'Supabase 未配置');
    }

    try {
      const client = await this.supabase.clientAsync();
      if (!client) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Supabase 客户端未就绪');
      }

      // Bind the registration to the owner/session that initiated it. Without
      // this, supabase-js resolves the bearer asynchronously and an A->B login
      // swap would create or rotate the binding under B.
      // A caller-supplied owner hint is an expected-session fence, not an
      // authorization source. It must match the pinned authenticated session;
      // otherwise fail before any register dispatch or mutable side effect.
      const expectedOwnerUserId = this.normalizeOptionalText(params.expectedOwnerUserId, 128)
        ?? this.currentAppOwner();
      const identity = await this.captureCommandIdentity(client, expectedOwnerUserId);
      if (!identity) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget register 缺少可校验的会话身份');
      }

      const { data, error } = await this.invokeRegisterDevice(client, params, identity.accessToken);

      if (error) {
        return this.failTransport(
          'register-invoke-error',
          'Widget register 调用失败',
          'Widget register 调用失败',
          SAFE_REGISTER_FAILURE_MESSAGE,
          error,
        );
      }

      // Re-check after the call: the response must not be handed to a request
      // whose session already changed under it.
      const appOwnerAfterInvoke = this.currentAppOwner();
      if (appOwnerAfterInvoke !== null && appOwnerAfterInvoke !== identity.ownerUserId) {
        this.warnDiagnostic(
          'register-owner-changed',
          'identity-mismatch',
          'Widget register 调用期间应用 owner 已变化，丢弃结果',
          { ownerUserId: identity.ownerUserId },
        );
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget register 调用期间会话已变化，请重新登录后再绑定');
      }
      const postInvoke = await this.captureCommandIdentity(client);
      if (this.resolveIdentityMismatch({
        operationId: 'register-device',
        type: 'revoke-all',
        createdAt: identity.fenceCapturedAt,
        updatedAt: identity.fenceCapturedAt,
        attemptCount: 0,
        ownerUserId: identity.ownerUserId,
        identityFence: identity.identityFence,
      }, postInvoke)) {
        this.warnDiagnostic(
          'register-session-changed',
          'identity-mismatch',
          'Widget register 调用期间会话身份已变化，丢弃结果',
          { ownerUserId: identity.ownerUserId },
        );
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget register 调用期间会话已变化，请重新登录后再绑定');
      }

      const result = this.parseRegisterResponse(data, params);
      if (!result) {
        return failure(ErrorCodes.OPERATION_FAILED, 'Widget register 响应格式异常');
      }

      return success(result);
    } catch (error) {
      return this.failException<WidgetRegisterResult>(
        'register-exception',
        'Widget register 异常',
        SAFE_REGISTER_FAILURE_MESSAGE,
        error,
        'error',
      );
    }
  }

  private async invokeRegisterDevice(
    client: { functions: { invoke: (name: string, options: { body: Record<string, unknown>; headers?: Record<string, string> }) => Promise<{ data: unknown; error: { message?: string } | null }> } },
    params: Parameters<WidgetBootstrapProtocolClient['registerDevice']>[0],
    accessToken: string,
  ): Promise<{ data: unknown; error: { message?: string } | null }> {
    return withTimeout(
      client.functions.invoke('widget-register', {
        body: this.buildRegisterPayload(params),
        // Same owner-pinning rule as revoke-all: invoke-level headers win over
        // the mutable session token resolved later by supabase-js.
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }),
      {
        timeout: TIMEOUT_CONFIG.STANDARD,
        timeoutMessage: 'Widget register 超时',
      },
    );
  }

  private async invokeResolveOwnerContext(
    client: { functions: { invoke: (name: string, options: { body: Record<string, unknown>; headers?: Record<string, string> }) => Promise<{ data: unknown; error: { message?: string } | null }> } },
    request: AndroidWidgetBootstrapRequest,
    accessToken: string,
    deviceSecret: string,
  ): Promise<{ data: unknown; error: { message?: string } | null }> {
    return withTimeout(
      client.functions.invoke('widget-register', {
        body: {
          action: 'resolve-instance',
          deviceId: request.deviceId,
          installationId: request.installationId,
          deviceSecret,
          platform: 'android-widget',
          instance: {
            id: request.instanceId,
            hostInstanceId: request.hostInstanceId,
            sizeBucket: request.sizeBucket,
          },
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }),
      {
        timeout: TIMEOUT_CONFIG.STANDARD,
        timeoutMessage: 'Widget owner context 超时',
      },
    );
  }

  private async invokeRedeemBootstrapTicket(
    client: { functions: { invoke: (
      name: string,
      options: { body: Record<string, unknown>; headers?: Record<string, string>; signal?: AbortSignal },
    ) => Promise<{ data: unknown; error: { name?: string; message?: string } | null }> } },
    request: AndroidWidgetBootstrapRequest,
    accessToken: string,
    timeoutMs: number,
  ): Promise<{ data: unknown; error: { name?: string; message?: string } | null }> {
    const abortController = new AbortController();
    try {
      // This budget includes the SDK's session lookup before fetch and receipt verification.
      return await withTimeout(
        client.functions.invoke('widget-bootstrap-ticket', {
          body: {
            action: 'redeem',
            ticketId: request.bootstrapTicketId,
            ticket: request.bootstrapTicket,
            ...(request.uninstallFence ? { uninstallFence: true } : {}),
          },
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
          signal: abortController.signal,
        }),
        {
          timeout: timeoutMs,
          timeoutMessage: 'Widget bootstrap ticket 超时',
        },
      );
    } catch (error) {
      // Prevent an SDK call still waiting on auth from dispatching after the UI gives up.
      abortController.abort();
      throw error;
    }
  }


  private buildRegisterPayload(params: Parameters<WidgetBootstrapProtocolClient['registerDevice']>[0]): Record<string, unknown> {
    const capabilities = this.buildRegisterCapabilities(params);
    return {
      action: 'register',
      deviceId: params.deviceId,
      installationId: params.installationId,
      deviceSecret: params.deviceSecret,
      platform: params.platform,
      pushToken: params.pushToken,
      ...(Number.isSafeInteger(params.expectedBindingGeneration) && Number(params.expectedBindingGeneration) > 0
        ? { expectedBindingGeneration: params.expectedBindingGeneration }
        : {}),
      ...(capabilities ? { capabilities } : {}),
      instance: params.instance ?? null,
      ...(params.activationId === undefined ? {} : { activationId: params.activationId }),
    };
  }

  private buildRegisterCapabilities(params: Parameters<WidgetBootstrapProtocolClient['registerDevice']>[0]): Record<string, unknown> | undefined {
    const clientVersion = this.normalizeOptionalText(params.clientVersion);
    const clientSurface = this.normalizeOptionalText(params.clientSurface, 128)
      ?? (params.platform === 'android-widget'
        ? (clientVersion ? 'android-host' : null)
        : 'web-app');

    return clientVersion || clientSurface
      ? {
          clientContext: {
            clientVersion,
            clientSurface,
          },
        }
      : undefined;
  }

  private parseRegisterResponse(
    data: unknown,
    params: Parameters<WidgetBootstrapProtocolClient['registerDevice']>[0],
  ): WidgetRegisterResult | null {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return null;
    }
    const response = data as Record<string, unknown>;
    const expectedInstanceId = params.instance?.id ?? null;
    if (
      typeof response.deviceId !== 'string'
      || response.deviceId.length === 0
      || response.deviceId !== params.deviceId
      || !Number.isSafeInteger(response.bindingGeneration)
      || Number(response.bindingGeneration) < 1
      || typeof response.expiresAt !== 'string'
      || !Number.isFinite(Date.parse(response.expiresAt))
      || typeof response.widgetToken !== 'string'
      || response.widgetToken.trim().length === 0
      || !this.isRegisterInstanceInScope(response.instance, expectedInstanceId)
      || response.activationId !== params.activationId
    ) {
      return null;
    }
    return {
      deviceId: params.deviceId,
      bindingGeneration: response.bindingGeneration as number,
      expiresAt: response.expiresAt,
      widgetToken: response.widgetToken,
      instanceId: expectedInstanceId,
      ...(params.activationId === undefined ? {} : { activationId: params.activationId }),
    };
  }

  private isRegisterInstanceInScope(instance: unknown, expectedInstanceId: string | null): boolean {
    if (expectedInstanceId === null) {
      return instance === null;
    }
    return instance !== null
      && typeof instance === 'object'
      && !Array.isArray(instance)
      && typeof (instance as { id?: unknown }).id === 'string'
      && WIDGET_UUID_PATTERN.test((instance as { id: string }).id)
      && (instance as { id: string }).id === expectedInstanceId;
  }

  private parseOwnerContextResponse(
    data: unknown,
    request: AndroidWidgetBootstrapRequest,
    expectedOwnerUserId: string,
  ): WidgetOwnerContextResult | null {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return null;
    }
    const response = data as Record<string, unknown>;
    if (response.protocolVersion !== 2
      || response.ownerUserId !== expectedOwnerUserId
      || response.deviceId !== request.deviceId
      || response.installationId !== request.installationId
      || response.hostInstanceId !== request.hostInstanceId) {
      return null;
    }
    const instanceId = response.instanceId;
    if (instanceId !== null
      && (typeof instanceId !== 'string'
        || !WIDGET_UUID_PATTERN.test(instanceId)
        || instanceId !== instanceId.toLowerCase())) {
      return null;
    }
    // The authenticated owner-context response may legally return the local UUID
    // already stored for this owner/device/host tuple. Binding authority remains
    // with the verified owner, bootstrap nonce, and final register callback.
    return {
      protocolVersion: 2,
      ownerUserId: expectedOwnerUserId,
      deviceId: request.deviceId,
      installationId: request.installationId,
      hostInstanceId: request.hostInstanceId,
      instanceId,
    };
  }

  async completeAndroidBootstrap(
    request: AndroidWidgetBootstrapRequest,
  ): Promise<Result<AndroidWidgetBootstrapCallbackResult, OperationError>> {
    if (request.bootstrapPhase !== undefined
      && request.bootstrapPhase !== 'owner-context'
      && request.bootstrapPhase !== 'register') {
      return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget bootstrap 阶段无效');
    }

    const ticketMode = request.bootstrapTicket != null || request.bootstrapTicketId != null;
    if (ticketMode) {
      if (!request.bootstrapTicket
        || request.bootstrapTicket.length > 8192
        || !WIDGET_BOOTSTRAP_TICKET_PATTERN.test(request.bootstrapTicket)
        || !request.bootstrapTicketId
        || !WIDGET_UUID_PATTERN.test(request.bootstrapTicketId)
        || request.bootstrapTicketId !== request.bootstrapTicketId.toLowerCase()
        || request.deviceSecret !== null
        || request.pendingPushToken !== null
        || !request.bootstrapPhase
        || (request.originOwnerUserId != null
          && (!WIDGET_UUID_PATTERN.test(request.originOwnerUserId)
            || request.originOwnerUserId !== request.originOwnerUserId.toLowerCase()))) {
        return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget bootstrap 票据参数无效');
      }
    } else if (!request.deviceSecret) {
      return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget bootstrap 设备凭据无效');
    }

    // `originOwnerUserId` is a client hint for the Web session that initiated
    // the bootstrap. It is never authorization; the server still derives the
    // owner from the JWT. A non-null hint that contradicts the current app
    // owner must stop before any remote registration or callback side effect.
    const hintedOwnerUserId = this.normalizeOptionalText(request.originOwnerUserId, 128);
    if (request.originOwnerUserId != null && hintedOwnerUserId === null) {
      this.warnDiagnostic(
        'owner-hint-invalid',
        'validation',
        'Android Widget bootstrap owner hint 格式无效，拒绝注册',
      );
      return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Android Widget bootstrap 发起绑定账号标记无效，请重新登录后再绑定');
    }
    const currentOwnerUserId = this.currentAppOwner();
    if (hintedOwnerUserId && currentOwnerUserId !== null && currentOwnerUserId !== hintedOwnerUserId) {
      this.warnDiagnostic(
        'owner-hint-mismatch',
        'identity-mismatch',
        'Android Widget bootstrap owner hint 与当前会话不一致，拒绝注册',
        { hintedOwnerUserId, currentOwnerUserId },
      );
      return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Android Widget bootstrap 会话与发起绑定账号不一致，请重新登录后再绑定');
    }

    if (request.bootstrapPhase === 'register' && !hintedOwnerUserId) {
      return failure(
        ErrorCodes.SYNC_AUTH_EXPIRED,
        'Android Widget bootstrap 最终注册缺少账号绑定标记，请重新登录后再绑定',
      );
    }

    if (ticketMode) {
      return this.completeAndroidTicketBootstrap(request, hintedOwnerUserId);
    }

    if (request.bootstrapPhase === 'owner-context') {
      return this.completeAndroidOwnerContextBootstrap(request, hintedOwnerUserId);
    }

    const deviceSecret = request.deviceSecret;
    if (!deviceSecret) {
      return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget bootstrap 设备凭据无效');
    }
    const registerDevice = this.options.legacyRegisterDevice
      ?? ((params: RegisterDeviceParams) => this.registerDevice(params));
    const registerResult = await registerDevice({
      deviceId: request.deviceId,
      installationId: request.installationId,
      deviceSecret,
      platform: 'android-widget',
      pushToken: request.pendingPushToken,
      clientVersion: request.clientVersion,
      clientSurface: request.clientVersion ? 'android-host' : null,
      persistRuntimeBinding: false,
      ...(request.uninstallFence ? { activationId: request.bootstrapNonce } : {}),
      instance: {
        id: request.instanceId,
        hostInstanceId: request.hostInstanceId,
        sizeBucket: request.sizeBucket,
      },
      ...(hintedOwnerUserId ? { expectedOwnerUserId: hintedOwnerUserId } : {}),
    });

    if (!registerResult.ok) {
      return registerResult;
    }

    const callbackOwnerUserId = request.bootstrapPhase === 'register' ? hintedOwnerUserId : null;
    const callbackUrls = this.buildAndroidBootstrapCallbackUrls(
      request,
      registerResult.value,
      callbackOwnerUserId,
    );
    if (!callbackUrls) {
      return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget bootstrap 回调地址无效');
    }

    return success({
      ...registerResult.value,
      ...(callbackOwnerUserId
        ? { bootstrapPhase: 'register' as const, ownerUserId: callbackOwnerUserId }
        : {}),
      ...callbackUrls,
    });
  }

  private async completeAndroidOwnerContextBootstrap(
    request: AndroidWidgetBootstrapRequest,
    hintedOwnerUserId: string | null,
  ): Promise<Result<AndroidWidgetBootstrapCallbackResult, OperationError>> {
    if (!this.supabase.isConfigured) {
      return failure(ErrorCodes.OPERATION_FAILED, 'Supabase 未配置');
    }

    try {
      const client = await this.supabase.clientAsync();
      if (!client) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Supabase 客户端未就绪');
      }

      const appOwnerBeforeInvoke = this.currentAppOwner();
      const expectedOwnerUserId = hintedOwnerUserId ?? appOwnerBeforeInvoke;
      const identity = await this.captureCommandIdentity(client, expectedOwnerUserId);
      if (!identity) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget owner context 缺少可校验的会话身份');
      }

      const deviceSecret = request.deviceSecret;
      if (!deviceSecret) {
        return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget bootstrap 设备凭据无效');
      }
      const { data, error } = await this.invokeResolveOwnerContext(
        client,
        request,
        identity.accessToken,
        deviceSecret,
      );
      if (error) {
        return this.failTransport<AndroidWidgetBootstrapCallbackResult>(
          'owner-context-invoke-error',
          'Widget owner context 调用失败',
          'Widget owner context 调用失败',
          SAFE_BOOTSTRAP_FAILURE_MESSAGE,
          error,
        );
      }

      const appOwnerAfterInvoke = this.currentAppOwner();
      if (appOwnerBeforeInvoke !== null && appOwnerAfterInvoke !== appOwnerBeforeInvoke) {
        this.warnDiagnostic(
          'owner-context-owner-changed',
          'identity-mismatch',
          'Widget owner context 调用期间应用 owner 已变化，丢弃结果',
          { ownerUserId: identity.ownerUserId },
        );
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget owner context 调用期间会话已变化，请重新登录后再绑定');
      }
      const postInvoke = await this.captureCommandIdentity(client);
      if (this.resolveIdentityMismatch({
        operationId: 'resolve-owner-context',
        type: 'revoke-all',
        createdAt: identity.fenceCapturedAt,
        updatedAt: identity.fenceCapturedAt,
        attemptCount: 0,
        ownerUserId: identity.ownerUserId,
        identityFence: identity.identityFence,
      }, postInvoke)) {
        this.warnDiagnostic(
          'owner-context-session-changed',
          'identity-mismatch',
          'Widget owner context 调用期间会话身份已变化，丢弃结果',
          { ownerUserId: identity.ownerUserId },
        );
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget owner context 调用期间会话已变化，请重新登录后再绑定');
      }

      const context = this.parseOwnerContextResponse(data, request, identity.ownerUserId);
      if (!context) {
        return failure(ErrorCodes.OPERATION_FAILED, 'Widget owner context 响应格式异常');
      }

      const callbackUrls = this.buildAndroidOwnerContextCallbackUrls(request, context);
      if (!callbackUrls) {
        return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget owner context 回调地址无效');
      }

      return success({
        ...context,
        ...callbackUrls,
        bootstrapPhase: 'owner-context',
      });
    } catch (error) {
      return this.failException<AndroidWidgetBootstrapCallbackResult>(
        'owner-context-exception',
        'Widget owner context 异常',
        SAFE_BOOTSTRAP_FAILURE_MESSAGE,
        error,
        'error',
      );
    }
  }

  private async completeAndroidTicketBootstrap(
    request: AndroidWidgetBootstrapRequest,
    hintedOwnerUserId: string | null,
  ): Promise<Result<AndroidWidgetBootstrapCallbackResult, OperationError>> {
    if (!this.supabase.isConfigured) {
      return failure(ErrorCodes.OPERATION_FAILED, 'Supabase 未配置');
    }

    try {
      const appOwnerBeforeInvoke = this.currentAppOwner();
      const loginRevision = this.options.loginRevisionReader?.();
      const client = await this.supabase.clientAsync();
      if (!client) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Supabase 客户端未就绪');
      }

      const expectedOwnerUserId = hintedOwnerUserId ?? appOwnerBeforeInvoke;
      const identity = await this.captureCommandIdentity(client, expectedOwnerUserId);
      if (!identity) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget bootstrap 缺少可校验的会话身份');
      }
      if (request.bootstrapPhase === 'register' && identity.ownerUserId !== hintedOwnerUserId) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget bootstrap 最终注册账号不一致');
      }
      if (loginRevision !== this.options.loginRevisionReader?.()) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget bootstrap 调用期间会话已变化，请重新登录后再绑定');
      }

      const deadline = performance.now() + TIMEOUT_CONFIG.HEAVY;
      const hasSameConfirmedLogin = () => loginRevision !== undefined
        && appOwnerBeforeInvoke === identity.ownerUserId
        && this.currentAppOwner() === identity.ownerUserId
        && this.options.loginRevisionReader?.() === loginRevision;
      let redemption: Awaited<ReturnType<WidgetBootstrapProtocolClient['invokeRedeemBootstrapTicket']>>;
      try {
        redemption = await this.invokeRedeemBootstrapTicket(client, request, identity.accessToken, TIMEOUT_CONFIG.HEAVY);
        // Replaying this exact ticket can retrieve its receipt without applying the binding again.
        const retryBudget = Math.floor(deadline - performance.now());
        if (redemption.error?.name === 'FunctionsFetchError' && retryBudget > 0 && hasSameConfirmedLogin()) {
          const retryIdentity = await withTimeout(
            this.captureCommandIdentity(client, identity.ownerUserId),
            { timeout: retryBudget },
          );
          const remainingBudget = Math.floor(deadline - performance.now());
          if (retryIdentity && remainingBudget > 0 && hasSameConfirmedLogin()) {
            redemption = await this.invokeRedeemBootstrapTicket(client, request, retryIdentity.accessToken, remainingBudget);
          }
        }
      } catch (error) {
        if (!hasSameConfirmedLogin()) throw error;
        this.warnDiagnostic('ticket-exception', 'exception', 'Widget bootstrap ticket 结果未知', undefined, error);
        return failure(ErrorCodes.WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN, SAFE_BOOTSTRAP_FAILURE_MESSAGE);
      }

      const { data, error } = redemption;
      const status = readSupabaseFunctionErrorStatus(error);
      // A gateway failure can arrive after the binding transaction commits.
      // Leave the original ticket available for an exact receipt replay.
      const outcomeUnknown = error?.name === 'FunctionsFetchError'
        || (status !== null && status >= 500 && status < 600);
      if (outcomeUnknown && hasSameConfirmedLogin()) {
        this.warnDiagnostic('ticket-invoke-error', 'transport-error', 'Widget bootstrap ticket 结果未知', undefined, error);
        return failure(ErrorCodes.WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN, SAFE_BOOTSTRAP_FAILURE_MESSAGE);
      }
      if (error) {
        if (await isInvalidWidgetBootstrapTicket(error)) {
          this.warnDiagnostic('ticket-invoke-error', 'validation', 'Widget bootstrap ticket 已失效');
          return failure(ErrorCodes.WIDGET_BOOTSTRAP_TICKET_INVALID, '小组件绑定请求已失效');
        }
        return this.failTransport<AndroidWidgetBootstrapCallbackResult>(
          'ticket-invoke-error',
          'Widget bootstrap ticket 调用失败',
          'Widget bootstrap ticket 调用失败',
          SAFE_BOOTSTRAP_FAILURE_MESSAGE,
          error,
        );
      }

      const confirmationBudget = Math.floor(deadline - performance.now());
      const postInvoke = confirmationBudget > 0
        ? await withTimeout(this.captureCommandIdentity(client), { timeout: confirmationBudget }).catch(() => null)
        : null;
      const appOwnerAfterInvoke = this.currentAppOwner();
      if ((appOwnerBeforeInvoke !== null && appOwnerAfterInvoke !== appOwnerBeforeInvoke)
        || (postInvoke && postInvoke.ownerUserId !== identity.ownerUserId)) {
        this.warnDiagnostic(
          'ticket-owner-changed',
          'identity-mismatch',
          'Widget bootstrap ticket 调用期间应用 owner 已变化，丢弃结果',
          { ownerUserId: identity.ownerUserId },
        );
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget bootstrap 调用期间会话已变化，请重新登录后再绑定');
      }
      const confirmedLogin = hasSameConfirmedLogin();
      if (!postInvoke && confirmedLogin) {
        // The issued request may already have a receipt. Keep the exact ticket
        // for recovery without publishing the result under an unverified session.
        this.warnDiagnostic('ticket-session-unconfirmed', 'identity-mismatch', 'Widget bootstrap 回执待核对');
        return failure(ErrorCodes.WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN, SAFE_BOOTSTRAP_FAILURE_MESSAGE);
      }
      if (!postInvoke
        || loginRevision !== this.options.loginRevisionReader?.()
        || (!confirmedLogin && postInvoke.identityFence !== identity.identityFence)) {
        this.warnDiagnostic(
          'ticket-session-changed',
          'identity-mismatch',
          'Widget bootstrap ticket 调用期间会话身份已变化，丢弃结果',
          { ownerUserId: identity.ownerUserId },
        );
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget bootstrap 调用期间会话已变化，请重新登录后再绑定');
      }

      if (request.bootstrapPhase === 'owner-context') {
        const context = this.parseTicketOwnerContextResponse(data, request, identity.ownerUserId);
        if (!context) {
          this.warnDiagnostic('ticket-response-invalid', 'validation', 'Widget bootstrap owner context 响应格式异常');
          return failure(ErrorCodes.WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN, SAFE_BOOTSTRAP_FAILURE_MESSAGE);
        }
        const callbackUrls = this.buildAndroidOwnerContextCallbackUrls(request, context);
        if (!callbackUrls) {
          this.warnDiagnostic('ticket-callback-invalid', 'validation', 'Android Widget owner context 回调地址无效');
          return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget owner context 回调地址无效');
        }
        return success({
          ...context,
          ...callbackUrls,
          bootstrapPhase: 'owner-context',
        });
      }

      const registerResult = this.parseTicketRegisterResponse(data, request, identity.ownerUserId);
      if (!registerResult) {
        this.warnDiagnostic('ticket-response-invalid', 'validation', 'Widget bootstrap register 响应格式异常');
        return failure(ErrorCodes.WIDGET_BOOTSTRAP_OUTCOME_UNKNOWN, SAFE_BOOTSTRAP_FAILURE_MESSAGE);
      }
      const callbackUrls = this.buildAndroidBootstrapCallbackUrls(
        request,
        registerResult,
        identity.ownerUserId,
      );
      if (!callbackUrls) {
        this.warnDiagnostic('ticket-callback-invalid', 'validation', 'Android Widget bootstrap 回调地址无效');
        return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget bootstrap 回调地址无效');
      }
      return success({
        ...registerResult,
        ...callbackUrls,
        bootstrapPhase: 'register',
        ownerUserId: identity.ownerUserId,
      });
    } catch (error) {
      return this.failException<AndroidWidgetBootstrapCallbackResult>(
        'ticket-exception',
        'Widget bootstrap ticket 异常',
        SAFE_BOOTSTRAP_FAILURE_MESSAGE,
        error,
        'errorType',
      );
    }
  }

  private parseTicketOwnerContextResponse(
    data: unknown,
    request: AndroidWidgetBootstrapRequest,
    expectedOwnerUserId: string,
  ): WidgetOwnerContextResult | null {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return null;
    }
    const response = data as Record<string, unknown>;
    if (response.ok !== true
      || response.protocolVersion !== 3
      || response.phase !== 'owner-context'
      || response.ticketId !== request.bootstrapTicketId
      || response.ownerUserId !== expectedOwnerUserId
      || response.deviceId !== request.deviceId
      || response.installationId !== request.installationId
      || response.hostInstanceId !== request.hostInstanceId
      || response.bootstrapNonce !== request.bootstrapNonce
      || Object.prototype.hasOwnProperty.call(response, 'widgetToken')) {
      return null;
    }
    const instanceId = response.instanceId;
    if (instanceId !== null
      && (typeof instanceId !== 'string'
        || !WIDGET_UUID_PATTERN.test(instanceId)
        || instanceId !== instanceId.toLowerCase())) {
      return null;
    }
    return {
      protocolVersion: 3,
      ticketId: request.bootstrapTicketId,
      ownerUserId: expectedOwnerUserId,
      deviceId: request.deviceId,
      installationId: request.installationId,
      hostInstanceId: request.hostInstanceId,
      instanceId,
    };
  }

  private parseTicketRegisterResponse(
    data: unknown,
    request: AndroidWidgetBootstrapRequest,
    expectedOwnerUserId: string,
  ): WidgetRegisterResult | null {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return null;
    }
    const response = data as Record<string, unknown>;
    const instance = response.instance;
    if (response.ok !== true
      || response.protocolVersion !== 3
      || response.phase !== 'register'
      || response.ticketId !== request.bootstrapTicketId
      || response.ownerUserId !== expectedOwnerUserId
      || response.deviceId !== request.deviceId
      || response.installationId !== request.installationId
      || response.hostInstanceId !== request.hostInstanceId
      || response.bootstrapNonce !== request.bootstrapNonce
      || (request.uninstallFence && response.activationId !== request.bootstrapNonce)
      || (response.activationId !== undefined && response.activationId !== request.bootstrapNonce)
      || !instance
      || typeof instance !== 'object'
      || Array.isArray(instance)
      || typeof (instance as { id?: unknown }).id !== 'string'
      || !WIDGET_UUID_PATTERN.test((instance as { id: string }).id)
      || (instance as { id: string }).id !== request.instanceId
      || !Number.isSafeInteger(response.bindingGeneration)
      || Number(response.bindingGeneration) < 1
      || typeof response.expiresAt !== 'string'
      || !Number.isFinite(Date.parse(response.expiresAt))
      || typeof response.widgetToken !== 'string'
      || response.widgetToken.length === 0) {
      return null;
    }
    return {
      deviceId: request.deviceId,
      bindingGeneration: response.bindingGeneration as number,
      expiresAt: response.expiresAt,
      widgetToken: response.widgetToken,
      instanceId: (instance as { id: string }).id,
      ...(request.uninstallFence ? { activationId: request.bootstrapNonce } : {}),
    };
  }

  private buildAndroidBootstrapCallbackUrls(
    request: AndroidWidgetBootstrapRequest,
    registerResult: WidgetRegisterResult,
    ownerUserId: string | null,
  ): { callbackUrl: string; callbackIntentUrl: string } | null {
    try {
      const callbackBaseUrl = new URL(request.callbackUri);
      const callbackParams = new URLSearchParams({
        widgetToken: registerResult.widgetToken,
        widgetInstallationId: request.installationId,
        widgetDeviceId: registerResult.deviceId,
        widgetSupabaseUrl: environment.supabaseUrl,
        bindingGeneration: String(registerResult.bindingGeneration),
        expiresAt: registerResult.expiresAt,
        widgetInstanceId: registerResult.instanceId ?? request.instanceId,
        widgetHostInstanceId: request.hostInstanceId,
        widgetBootstrapNonce: request.bootstrapNonce,
      });
      if (request.uninstallFence) {
        if (registerResult.activationId !== request.bootstrapNonce) return null;
        callbackParams.set('widgetActivationId', registerResult.activationId);
      }
      if (request.bootstrapPhase === 'register') {
        if (!ownerUserId) return null;
        callbackParams.set('widgetBootstrapPhase', 'register');
        callbackParams.set('widgetOwnerUserId', ownerUserId);
      }
      return this.buildAndroidCallbackUrls(callbackBaseUrl, callbackParams);
    } catch {
      return null; // eslint-disable-line no-restricted-syntax -- 回调 URL 构造失败时无法继续回跳，返回 null 交由上层失败处理
    }
  }

  private buildAndroidOwnerContextCallbackUrls(
    request: AndroidWidgetBootstrapRequest,
    context: WidgetOwnerContextResult,
  ): { callbackUrl: string; callbackIntentUrl: string } | null {
    try {
      const callbackBaseUrl = new URL(request.callbackUri);
      const callbackParams = new URLSearchParams({
        widgetBootstrapPhase: 'owner-context',
        widgetOwnerUserId: context.ownerUserId,
        widgetInstallationId: context.installationId,
        widgetDeviceId: context.deviceId,
        widgetHostInstanceId: context.hostInstanceId,
        widgetBootstrapNonce: request.bootstrapNonce,
      });
      if (context.instanceId) {
        callbackParams.set('widgetInstanceId', context.instanceId);
      }
      return this.buildAndroidCallbackUrls(callbackBaseUrl, callbackParams);
    } catch {
      return null; // eslint-disable-line no-restricted-syntax -- 回调 URL 构造失败时无法继续回跳，返回 null 交由上层失败处理
    }
  }

  private buildAndroidCallbackUrls(
    callbackBaseUrl: URL,
    callbackParams: URLSearchParams,
  ): { callbackUrl: string; callbackIntentUrl: string } {
    const callbackUrl = new URL(callbackBaseUrl.toString());
    callbackUrl.search = callbackParams.toString();
    callbackUrl.hash = '';
    return {
      callbackUrl: callbackUrl.toString(),
      callbackIntentUrl: this.buildAndroidBootstrapIntentUrl(callbackBaseUrl, callbackParams),
    };
  }

  private buildAndroidBootstrapIntentUrl(
    callbackBaseUrl: URL,
    callbackParams: URLSearchParams,
  ): string {
    const callbackScheme = callbackBaseUrl.protocol.replace(/:$/, '');
    const callbackPath = callbackBaseUrl.pathname && callbackBaseUrl.pathname !== '/'
      ? callbackBaseUrl.pathname
      : '';
    const queryString = callbackParams.toString();
    const hostPackage = typeof NANOFLOW_LOCAL_WIDGET_LAB !== 'undefined'
      && NANOFLOW_LOCAL_WIDGET_LAB
      && globalThis.location?.origin === 'http://localhost:4200'
      ? 'app.nanoflow.widgetbindlab'
      : ANDROID_WIDGET_HOST_PACKAGE;
    return `intent://${callbackBaseUrl.host}${callbackPath}${queryString ? `?${queryString}` : ''}#Intent;scheme=${callbackScheme};package=${hostPackage};end`;
  }

  private normalizeOptionalText(value: string | null | undefined, maxLength = 256): string | null {
    if (typeof value !== 'string') {
      return null;
    }

    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
  }
}
