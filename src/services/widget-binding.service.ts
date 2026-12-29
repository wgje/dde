import { Injectable, inject } from '@angular/core';
import { TIMEOUT_CONFIG } from '../config/timeout.config';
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
import {
  WidgetBootstrapProtocolClient,
  type RegisterDeviceParams,
} from '../widget-bootstrap/widget-bootstrap-protocol.client';
import { LoggerService } from './logger.service';
import { SupabaseClientService } from './supabase-client.service';
import {
  WidgetBindingOutboxStore,
  type WidgetBindingOutboxCommandIdentity,
  type WidgetBindingOutboxOperation,
  type WidgetBindingOutboxReconciliationReason,
} from './widget-binding-outbox.store';

/**
 * revoke-all 重试封顶：4xx 业务拒绝（401/408/429 除外）或达到上限的操作放弃重试。
 * 服务端 widget token 本身有 expiresAt 兜底，无限重放只会让每次重连 flush 永远失败
 */
const WIDGET_REVOKE_ALL_MAX_ATTEMPTS = 12;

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
  activationId?: string;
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
  private bootstrapProtocol: WidgetBootstrapProtocolClient | null = null;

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

  private androidWidgetBootstrapProtocol(): WidgetBootstrapProtocolClient {
    this.bootstrapProtocol ??= new WidgetBootstrapProtocolClient({
      supabase: this.supabase,
      logger: this.logger,
      ownerReader: () => this.currentAppOwner(),
      legacyRegisterDevice: params => this.registerDevice(params),
    });
    return this.bootstrapProtocol;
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
  async registerDevice(
    params: RegisterDeviceParams,
  ): Promise<Result<WidgetRegisterResult, OperationError>> {
    return this.androidWidgetBootstrapProtocol().registerDevice(params);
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

  async completeAndroidBootstrap(
    request: AndroidWidgetBootstrapRequest,
  ): Promise<Result<AndroidWidgetBootstrapCallbackResult, OperationError>> {
    return this.androidWidgetBootstrapProtocol().completeAndroidBootstrap(request);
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
}
