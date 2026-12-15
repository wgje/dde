import { Injectable, inject } from '@angular/core';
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
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SupabaseClientService } from './supabase-client.service';
import {
  WidgetBindingOutboxStore,
  type WidgetBindingOutboxCommandIdentity,
  type WidgetBindingOutboxOperation,
  type WidgetBindingOutboxReconciliationReason,
} from './widget-binding-outbox.store';

const ANDROID_WIDGET_HOST_PACKAGE = 'app.nanoflow.twa';
/**
 * revoke-all 重试封顶：4xx 业务拒绝（401/408/429 除外）或达到上限的操作放弃重试。
 * 服务端 widget token 本身有 expiresAt 兜底，无限重放只会让每次重连 flush 永远失败
 */
const WIDGET_REVOKE_ALL_MAX_ATTEMPTS = 12;
const WIDGET_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WIDGET_BOOTSTRAP_TICKET_PATTERN = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,8192}$/;

/**
 * Digest the auth session identity without ever persisting the JWT.
 * sha256(ownerUserId NUL accessToken) changes on a new login session, which is
 * exactly the boundary that must not be crossed by a queued revoke-all.
 */
async function digestSessionIdentity(ownerUserId: string, accessToken: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${ownerUserId}\u0000${accessToken}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * In-memory only: the access token is never persisted with the command.
 * It is used to pin the outgoing Authorization header to the captured owner.
 */
interface CapturedCommandSession extends WidgetBindingOutboxCommandIdentity {
  accessToken: string;
}


export interface WidgetRevokeAllResult {
  revokedCount: number;
  syncStatus?: 'queued' | 'synced';
  operationId?: string;
  /** True only when a remote revoke-all call actually completed successfully. */
  remoteRevoked?: boolean;
  /** Commands that were dispatched to the network in this flush. */
  executedCount?: number;
  /** Commands quarantined because their owner boundary was not provable at dispatch or ack time. */
  reconciledCount?: number;
}

export interface WidgetRegisterResult {
  deviceId: string;
  bindingGeneration: number;
  expiresAt: string;
  widgetToken: string;
  instanceId: string | null;
}

export interface WidgetOwnerContextResult {
  protocolVersion: 2 | 3;
  ownerUserId: string;
  deviceId: string;
  installationId: string;
  hostInstanceId: string;
  instanceId: string | null;
  ticketId?: string;
}

export interface AndroidWidgetBootstrapCallbackNavigation {
  callbackUrl: string;
  callbackIntentUrl: string;
}

export interface AndroidWidgetBootstrapRegisteredCallbackResult
  extends WidgetRegisterResult, AndroidWidgetBootstrapCallbackNavigation {
  bootstrapPhase?: 'register';
  ownerUserId?: string;
}

export interface AndroidWidgetBootstrapOwnerContextCallbackResult
  extends WidgetOwnerContextResult, AndroidWidgetBootstrapCallbackNavigation {
  bootstrapPhase: 'owner-context';
}

export type AndroidWidgetBootstrapCallbackResult =
  | AndroidWidgetBootstrapRegisteredCallbackResult
  | AndroidWidgetBootstrapOwnerContextCallbackResult;

@Injectable({ providedIn: 'root' })
export class WidgetBindingService {
  private readonly logger = inject(LoggerService).category('WidgetBinding');
  private readonly supabase = inject(SupabaseClientService);
  private readonly outbox = inject(WidgetBindingOutboxStore);
  /** Optional so focused specs can exercise the transport without full app auth wiring. */
  private readonly auth = inject(AuthService, { optional: true });

  async revokeAllBindings(): Promise<Result<WidgetRevokeAllResult, OperationError>> {
    if (!this.supabase.isConfigured) {
      return success({ revokedCount: 0 });
    }

    try {
      const identity = await this.captureCommandIdentity();
      if (!identity) {
        // No trustworthy owner evidence: still durably record the intent so the
        // sign-out is never blocked, but mark it non-executing.
        const queuedOperation = await this.enqueueUnidentifiedRevokeAll();
        this.logger.warn('Widget revoke-all 缺少可校验的会话身份，已隔离且不执行', {
          operationId: queuedOperation.operationId,
        });
        return success({
          revokedCount: 0,
          syncStatus: 'queued',
          remoteRevoked: false,
          operationId: queuedOperation.operationId,
        });
      }

      const queuedOperation = await this.outbox.enqueueRevokeAll({
        ownerUserId: identity.ownerUserId,
        identityFence: identity.identityFence,
        fenceCapturedAt: identity.fenceCapturedAt,
      });
      const flushResult = await this.flushPendingRevokeAllBindings();
      if (flushResult.ok) {
        return success({
          ...flushResult.value,
          operationId: queuedOperation.operationId,
        });
      }

      // 永久失败（4xx 业务拒绝/重试封顶）时操作已被放弃，不能再向调用方谎报 queued
      const stillQueued = (await this.outbox.readPending())
        .some(operation => operation.operationId === queuedOperation.operationId);
      if (!stillQueued) {
        return flushResult;
      }

      this.logger.warn('Widget revoke-all 已入本地队列，等待后台同步', {
        operationId: queuedOperation.operationId,
        message: flushResult.error.message,
      });
      return success({
        revokedCount: 0,
        syncStatus: 'queued',
        remoteRevoked: false,
        operationId: queuedOperation.operationId,
      });
    } catch (error) {
      const message = humanizeErrorMessage(
        await extractSupabaseFunctionErrorMessage(error, extractErrorMessage(error)),
      );
      this.logger.warn('Widget revoke-all 本地队列写入失败', { message, error });
      return failure(ErrorCodes.OPERATION_FAILED, message);
    }
  }

  /**
   * Execute every queued revoke-all command whose owner + session fence still match.
   * Commands that cannot prove their origin are quarantined verbatim, never resent.
   */
  async flushPendingRevokeAllBindings(): Promise<Result<WidgetRevokeAllResult, OperationError>> {
    if (!this.supabase.isConfigured) {
      return success({ revokedCount: 0, syncStatus: 'synced', remoteRevoked: false });
    }

    try {
      const client = await this.supabase.clientAsync();
      if (!client) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Supabase 客户端未就绪，无法吊销 Widget 绑定');
      }

      const operations = (await this.outbox.readPending())
        .filter(operation => operation.type === 'revoke-all'
          && operation.reconciliation === undefined
          && operation.remoteRevokedAt === undefined);
      const totals = {
        revokedCount: 0,
        reconciledCount: 0,
        executedCount: 0,
        remoteRevokedCount: 0,
      };

      for (const operation of operations) {
        const outcome = await this.executeRevokeAllCommand(client, operation);
        if (outcome.kind === 'failed') {
          totals.executedCount += 1;
          return outcome.result;
        }
        if (outcome.kind === 'reconciled') {
          totals.reconciledCount += 1;
          continue;
        }
        if (outcome.kind === 'quarantined') {
          // Dispatch happened, but the call failed or could not be acked.
          totals.executedCount += 1;
          totals.reconciledCount += 1;
          if (outcome.remoteRevoked) totals.remoteRevokedCount += 1;
          continue;
        }
        totals.revokedCount += outcome.revokedCount;
        totals.remoteRevokedCount += 1;
        totals.executedCount += 1;
      }
      const { revokedCount, reconciledCount, executedCount, remoteRevokedCount } = totals;

      if (operations.length > 0) {
        // OBS-11: widget_account_switch_cleanup — 记录 Web 端登出/换号清理结果
        this.logger.info('[WidgetTelemetry] widget_account_switch_cleanup', {
          surface: 'web',
          revokedCount,
          operationCount: operations.length,
          executedCount,
          reconciledCount,
        });
      }
      return success({
        revokedCount,
        syncStatus: 'synced',
        // Honest distinction: a failed dispatch or quarantine is NOT a remote revocation.
        remoteRevoked: remoteRevokedCount > 0,
        executedCount,
        reconciledCount,
      });
    } catch (error) {
      const message = humanizeErrorMessage(
        await extractSupabaseFunctionErrorMessage(error, extractErrorMessage(error)),
      );
      this.logger.warn('Widget revoke-all 异常', { message, error });
      return failure(ErrorCodes.OPERATION_FAILED, message);
    }
  }

  /**
   * Read the app-level owner snapshot. This is synchronous and independent of
   * the async SDK bearer resolution, so it cannot be moved by a transport-time
   * login swap. Null means "no app auth wiring in this context" (focused specs).
   */
  private currentAppOwner(): string | null {
    return this.auth ? this.auth.currentUserId() : null;
  }

  /**
   * Execute or quarantine one revoke-all command.
   * `reconciled` means the command was quarantined before any dispatch;
   * `quarantined` carries whether a dispatch actually produced a success.
   */
  private async executeRevokeAllCommand(
    client: { functions: { invoke: (name: string, options: { body: Record<string, unknown>; headers?: Record<string, string> }) => Promise<{ data: unknown; error: { message?: string } | null }> } },
    operation: WidgetBindingOutboxOperation,
  ): Promise<
    | { kind: 'reconciled' }
    | { kind: 'quarantined'; remoteRevoked: boolean }
    | { kind: 'revoked'; revokedCount: number }
    | { kind: 'failed'; result: Result<WidgetRevokeAllResult, OperationError> }
  > {
    const current = await this.captureCommandIdentity(client);
    const mismatch = this.resolveIdentityMismatch(operation, current);
    if (mismatch) {
      await this.quarantine(operation, mismatch, current);
      return { kind: 'reconciled' };
    }

    // Pin the request to the captured A session. supabase-js gives invoke-level
    // headers precedence over the mutable session token, so a B login before
    // the transport dispatches can never borrow B's JWT.
    const { data, error } = await this.invokeRevokeAll(client, operation, current!.accessToken);

    if (!error) {
      const postInvoke = await this.captureCommandIdentity(client);
      if (this.resolveIdentityMismatch(operation, postInvoke)) {
        // The remote call ran under the captured owner, but we must not ack a
        // command whose owner changed while it was in flight.
        await this.quarantine(operation, 'owner-changed-during-invoke', postInvoke, {
          remoteRevokedAt: new Date().toISOString(),
        });
        return { kind: 'quarantined', remoteRevoked: true };
      }
      const revokedCount = this.extractRevokedCount(data);
      await this.outbox.delete(operation.operationId);
      return { kind: 'revoked', revokedCount };
    }

    const failure = await this.handleRevokeAllInvokeError(operation, error);
    const postInvoke = await this.captureCommandIdentity(client);
    if (this.resolveIdentityMismatch(operation, postInvoke)) {
      await this.quarantine(operation, 'owner-changed-during-invoke', postInvoke);
      return { kind: 'quarantined', remoteRevoked: false };
    }
    return { kind: 'failed', result: failure };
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
      this.logger.warn('Widget 会话 owner 与应用 owner 快照不一致，拒绝取用', {
        expectedOwnerUserId,
      });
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
    operation: WidgetBindingOutboxOperation,
    current: WidgetBindingOutboxCommandIdentity | null,
  ): WidgetBindingOutboxReconciliationReason | null {
    if (!operation.ownerUserId || !operation.identityFence) return 'legacy-owner-unknown';
    if (!current) return 'identity-fence-unavailable';
    if (operation.ownerUserId !== current.ownerUserId) return 'owner-mismatch';
    if (operation.identityFence !== current.identityFence) return 'session-fence-mismatch';
    return null;
  }

  private async quarantine(
    operation: WidgetBindingOutboxOperation,
    reason: WidgetBindingOutboxReconciliationReason,
    current: WidgetBindingOutboxCommandIdentity | null,
    options: { remoteRevokedAt?: string } = {},
  ): Promise<void> {
    await this.outbox.markReconciliation(operation.operationId, {
      reason,
      detectedAt: new Date().toISOString(),
      observedOwnerUserId: current?.ownerUserId ?? null,
      observedIdentityFence: current?.identityFence ?? null,
    }, options);
    this.logger.warn('Widget revoke-all 已隔离为不可执行命令', {
      operationId: operation.operationId,
      reason,
      ownerUserId: operation.ownerUserId ?? null,
    });
  }

  private async enqueueUnidentifiedRevokeAll(): Promise<WidgetBindingOutboxOperation> {
    const now = new Date().toISOString();
    const operation: WidgetBindingOutboxOperation = {
      operationId: crypto.randomUUID(),
      type: 'revoke-all',
      createdAt: now,
      updatedAt: now,
      attemptCount: 0,
      reconciliation: {
        reason: 'identity-fence-unavailable',
        detectedAt: now,
        observedOwnerUserId: null,
        observedIdentityFence: null,
      },
    };
    await this.outbox.put(operation);
    return operation;
  }

  /**
   * 注册 Widget 设备绑定并返回宿主后续所需的只读 token / binding 元数据。
   */
  async registerDevice(params: {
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
    expectedOwnerUserId?: string | null;
  }): Promise<Result<WidgetRegisterResult, OperationError>> {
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
        const message = humanizeErrorMessage(
          await extractSupabaseFunctionErrorMessage(error, 'Widget register 调用失败'),
        );
        this.logger.warn('Widget register 调用失败', { message });
        return failure(ErrorCodes.OPERATION_FAILED, message);
      }

      // Re-check after the call: the response must not be handed to a request
      // whose session already changed under it.
      const appOwnerAfterInvoke = this.currentAppOwner();
      if (appOwnerAfterInvoke !== null && appOwnerAfterInvoke !== identity.ownerUserId) {
        this.logger.warn('Widget register 调用期间应用 owner 已变化，丢弃结果', {
          ownerUserId: identity.ownerUserId,
        });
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
        this.logger.warn('Widget register 调用期间会话身份已变化，丢弃结果', {
          ownerUserId: identity.ownerUserId,
        });
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget register 调用期间会话已变化，请重新登录后再绑定');
      }

      const result = this.parseRegisterResponse(data, params);
      if (!result) {
        return failure(ErrorCodes.OPERATION_FAILED, 'Widget register 响应格式异常');
      }

      return success(result);
    } catch (error) {
      const message = humanizeErrorMessage(
        await extractSupabaseFunctionErrorMessage(error, extractErrorMessage(error)),
      );
      this.logger.warn('Widget register 异常', { message, error });
      return failure(ErrorCodes.OPERATION_FAILED, message);
    }
  }

  private async invokeRegisterDevice(
    client: { functions: { invoke: (name: string, options: { body: Record<string, unknown>; headers?: Record<string, string> }) => Promise<{ data: unknown; error: { message?: string } | null }> } },
    params: Parameters<WidgetBindingService['registerDevice']>[0],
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
    client: { functions: { invoke: (name: string, options: { body: Record<string, unknown>; headers?: Record<string, string> }) => Promise<{ data: unknown; error: { message?: string } | null }> } },
    request: AndroidWidgetBootstrapRequest,
    accessToken: string,
  ): Promise<{ data: unknown; error: { message?: string } | null }> {
    return withTimeout(
      client.functions.invoke('widget-bootstrap-ticket', {
        body: {
          action: 'redeem',
          ticketId: request.bootstrapTicketId,
          ticket: request.bootstrapTicket,
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }),
      {
        timeout: TIMEOUT_CONFIG.STANDARD,
        timeoutMessage: 'Widget bootstrap ticket 超时',
      },
    );
  }

  private async invokeRevokeAll(
    client: { functions: { invoke: (name: string, options: { body: Record<string, unknown>; headers?: Record<string, string> }) => Promise<{ data: unknown; error: { message?: string } | null }> } },
    operation: WidgetBindingOutboxOperation,
    accessToken: string,
  ): Promise<{ data: unknown; error: { message?: string } | null }> {
    return withTimeout(
      client.functions.invoke('widget-register', {
        body: {
          action: 'revoke-all',
          operationId: operation.operationId,
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }),
      {
        timeout: TIMEOUT_CONFIG.QUICK,
        timeoutMessage: 'Widget revoke-all 超时',
      },
    );
  }

  private buildRegisterPayload(params: Parameters<WidgetBindingService['registerDevice']>[0]): Record<string, unknown> {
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
    };
  }

  private buildRegisterCapabilities(params: Parameters<WidgetBindingService['registerDevice']>[0]): Record<string, unknown> | undefined {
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
    params: Parameters<WidgetBindingService['registerDevice']>[0],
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
    ) {
      return null;
    }
    return {
      deviceId: params.deviceId,
      bindingGeneration: response.bindingGeneration as number,
      expiresAt: response.expiresAt,
      widgetToken: response.widgetToken,
      instanceId: expectedInstanceId,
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
      this.logger.warn('Android Widget bootstrap owner hint 格式无效，拒绝注册');
      return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Android Widget bootstrap 发起绑定账号标记无效，请重新登录后再绑定');
    }
    const currentOwnerUserId = this.currentAppOwner();
    if (hintedOwnerUserId && currentOwnerUserId !== null && currentOwnerUserId !== hintedOwnerUserId) {
      this.logger.warn('Android Widget bootstrap owner hint 与当前会话不一致，拒绝注册', {
        hintedOwnerUserId,
        currentOwnerUserId,
      });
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
    const registerResult = await this.registerDevice({
      deviceId: request.deviceId,
      installationId: request.installationId,
      deviceSecret,
      platform: 'android-widget',
      pushToken: request.pendingPushToken,
      clientVersion: request.clientVersion,
      clientSurface: request.clientVersion ? 'android-host' : null,
      persistRuntimeBinding: false,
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
        const message = humanizeErrorMessage(
          await extractSupabaseFunctionErrorMessage(error, 'Widget owner context 调用失败'),
        );
        this.logger.warn('Widget owner context 调用失败', { message });
        return failure(ErrorCodes.OPERATION_FAILED, message);
      }

      const appOwnerAfterInvoke = this.currentAppOwner();
      if (appOwnerBeforeInvoke !== null && appOwnerAfterInvoke !== appOwnerBeforeInvoke) {
        this.logger.warn('Widget owner context 调用期间应用 owner 已变化，丢弃结果', {
          ownerUserId: identity.ownerUserId,
        });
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
        this.logger.warn('Widget owner context 调用期间会话身份已变化，丢弃结果', {
          ownerUserId: identity.ownerUserId,
        });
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
      const message = humanizeErrorMessage(
        await extractSupabaseFunctionErrorMessage(error, extractErrorMessage(error)),
      );
      this.logger.warn('Widget owner context 异常', { message, error });
      return failure(ErrorCodes.OPERATION_FAILED, message);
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
      const client = await this.supabase.clientAsync();
      if (!client) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Supabase 客户端未就绪');
      }

      const appOwnerBeforeInvoke = this.currentAppOwner();
      const expectedOwnerUserId = hintedOwnerUserId ?? appOwnerBeforeInvoke;
      const identity = await this.captureCommandIdentity(client, expectedOwnerUserId);
      if (!identity) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget bootstrap 缺少可校验的会话身份');
      }
      if (request.bootstrapPhase === 'register' && identity.ownerUserId !== hintedOwnerUserId) {
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget bootstrap 最终注册账号不一致');
      }

      const { data, error } = await this.invokeRedeemBootstrapTicket(
        client,
        request,
        identity.accessToken,
      );
      if (error) {
        const message = humanizeErrorMessage(
          await extractSupabaseFunctionErrorMessage(error, 'Widget bootstrap ticket 调用失败'),
        );
        this.logger.warn('Widget bootstrap ticket 调用失败', { message });
        return failure(ErrorCodes.OPERATION_FAILED, message);
      }

      const appOwnerAfterInvoke = this.currentAppOwner();
      if (appOwnerBeforeInvoke !== null && appOwnerAfterInvoke !== appOwnerBeforeInvoke) {
        this.logger.warn('Widget bootstrap ticket 调用期间应用 owner 已变化，丢弃结果', {
          ownerUserId: identity.ownerUserId,
        });
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget bootstrap 调用期间会话已变化，请重新登录后再绑定');
      }
      const postInvoke = await this.captureCommandIdentity(client);
      if (this.resolveIdentityMismatch({
        operationId: 'redeem-widget-bootstrap-ticket',
        type: 'revoke-all',
        createdAt: identity.fenceCapturedAt,
        updatedAt: identity.fenceCapturedAt,
        attemptCount: 0,
        ownerUserId: identity.ownerUserId,
        identityFence: identity.identityFence,
      }, postInvoke)) {
        this.logger.warn('Widget bootstrap ticket 调用期间会话身份已变化，丢弃结果', {
          ownerUserId: identity.ownerUserId,
        });
        return failure(ErrorCodes.SYNC_AUTH_EXPIRED, 'Widget bootstrap 调用期间会话已变化，请重新登录后再绑定');
      }

      if (request.bootstrapPhase === 'owner-context') {
        const context = this.parseTicketOwnerContextResponse(data, request, identity.ownerUserId);
        if (!context) {
          return failure(ErrorCodes.OPERATION_FAILED, 'Widget bootstrap owner context 响应格式异常');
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
      }

      const registerResult = this.parseTicketRegisterResponse(data, request, identity.ownerUserId);
      if (!registerResult) {
        return failure(ErrorCodes.OPERATION_FAILED, 'Widget bootstrap register 响应格式异常');
      }
      const callbackUrls = this.buildAndroidBootstrapCallbackUrls(
        request,
        registerResult,
        identity.ownerUserId,
      );
      if (!callbackUrls) {
        return failure(ErrorCodes.OPERATION_FAILED, 'Android Widget bootstrap 回调地址无效');
      }
      return success({
        ...registerResult,
        ...callbackUrls,
        bootstrapPhase: 'register',
        ownerUserId: identity.ownerUserId,
      });
    } catch (error) {
      const message = humanizeErrorMessage(
        await extractSupabaseFunctionErrorMessage(error, extractErrorMessage(error)),
      );
      this.logger.warn('Widget bootstrap ticket 异常', {
        message,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return failure(ErrorCodes.OPERATION_FAILED, message);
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
    };
  }

  private async handleRevokeAllInvokeError(
    operation: WidgetBindingOutboxOperation,
    error: unknown,
  ): Promise<Result<WidgetRevokeAllResult, OperationError>> {
    const message = humanizeErrorMessage(
      await extractSupabaseFunctionErrorMessage(error, 'Widget revoke-all 调用失败'),
    );

    if (this.isPermanentRevokeAllFailure(operation, error)) {
      await this.outbox.delete(operation.operationId);
      this.logger.warn('Widget revoke-all 永久失败，已放弃重试', {
        operationId: operation.operationId,
        attemptCount: operation.attemptCount + 1,
        message,
      });
      return failure(ErrorCodes.OPERATION_FAILED, message);
    }

    await this.markRevokeAllAttempt(operation);
    this.logger.warn('Widget revoke-all 调用失败', {
      operationId: operation.operationId,
      message,
    });
    return failure(ErrorCodes.OPERATION_FAILED, message);
  }

  private isPermanentRevokeAllFailure(
    operation: WidgetBindingOutboxOperation,
    error: unknown,
  ): boolean {
    if (operation.attemptCount + 1 >= WIDGET_REVOKE_ALL_MAX_ATTEMPTS) {
      return true;
    }

    const status = readSupabaseFunctionErrorStatus(error);
    if (status === null) {
      return false;
    }

    return status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
  }

  private async markRevokeAllAttempt(operation: WidgetBindingOutboxOperation): Promise<void> {
    try {
      await this.outbox.markAttempt(operation.operationId);
    } catch (error) {
      this.logger.warn('Widget revoke-all 重试计数写入失败', {
        operationId: operation.operationId,
        error,
      });
    }
  }

  private extractRevokedCount(value: unknown): number {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return 0;
    }

    const revokedCount = (value as { revokedCount?: unknown }).revokedCount;
    return typeof revokedCount === 'number' && Number.isFinite(revokedCount)
      ? Math.max(0, Math.trunc(revokedCount))
      : 0;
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
    return `intent://${callbackBaseUrl.host}${callbackPath}${queryString ? `?${queryString}` : ''}#Intent;scheme=${callbackScheme};package=${ANDROID_WIDGET_HOST_PACKAGE};end`;
  }

  private normalizeOptionalText(value: string | null | undefined, maxLength = 256): string | null {
    if (typeof value !== 'string') {
      return null;
    }

    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
  }

}
