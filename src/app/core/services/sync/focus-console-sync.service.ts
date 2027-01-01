import { Injectable, inject, type OnDestroy } from '@angular/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseClientService } from '../../../../services/supabase-client.service';
import { AuthService } from '../../../../services/auth.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { SyncRpcClientService, type SyncRpcResult } from '../../../../services/sync-rpc-client.service';
import { DataSafetyWriteAuditService } from '../../../../services/data-safety-write-audit.service';
import { FOCUS_BASE_RECOVERY_REQUIRED_MESSAGE } from '../../../../services/action-queue-dead-letter-counts.helpers';
import { SessionRuntimeResetRegistry } from '../../../../services/session-runtime-reset.service';
import { SessionManagerService } from './session-manager.service';
import {
  DockSnapshot,
  FocusSessionRecord,
  RoutineCompletionMutation,
  RoutineTask,
} from '../../../../models/parking-dock';
import { buildSyncReplayReconciliationDetails } from '../../../../utils/sync-replay-reconciliation-error';
import {
  FOCUS_REPLAY_IDENTITY_CONFLICT_RPC_REASON,
  buildFocusReplayIdentityConflictErrorMessage,
  createFocusReplayIdentityConflictEvidence,
} from '../../../../services/focus-replay-identity-conflict.helpers';
import { supabaseErrorToError } from '../../../../utils/supabase-error';
import {
  isBrowserNetworkSuspendedError,
  isBrowserNetworkSuspendedWindow,
} from '../../../../utils/browser-network-suspension';
import {
  type Result,
  type OperationError,
  type ErrorCode,
  success,
  failure,
  ErrorCodes,
} from '../../../../utils/result';
import {
  buildSupabaseKeysetOrFilter,
  fetchAllSupabaseKeysetPagesByCursor,
  isSupabaseKeysetCursorAfter,
  supabaseKeysetCursorKey,
  type SupabaseKeysetCursor,
} from '../../../../utils/supabase-pagination';
import { selectRemoteFocusSnapshot } from './focus-console-load';

interface FocusSessionRow {
  id: string;
  user_id: string;
  started_at: string;
  ended_at: string | null;
  session_state: unknown;
  updated_at: string;
}

interface RoutineTaskRow {
  id: string;
  user_id: string;
  title: string;
  max_times_per_day: number;
  is_enabled: boolean;
  updated_at: string;
}

type FocusConsoleReplayFence = {
  leaseSignal?: AbortSignal;
  isCurrent?: () => boolean;
};

function readRoutineTaskCursor(row: RoutineTaskRow): SupabaseKeysetCursor | null {
  if (!row.id || Number.isNaN(Date.parse(row.updated_at))) return null;
  return { updatedAt: row.updated_at, id: row.id };
}

function normalizeRoutineTaskRows(rows: RoutineTaskRow[]): RoutineTaskRow[] {
  const rowsById = new Map<string, RoutineTaskRow>();
  for (const row of rows) rowsById.set(row.id, row);
  return [...rowsById.values()].sort((left, right) => {
    const updatedOrder = right.updated_at.localeCompare(left.updated_at);
    return updatedOrder !== 0 ? updatedOrder : left.id.localeCompare(right.id);
  });
}

function mapRoutineTaskRow(row: RoutineTaskRow): RoutineTask {
  return {
    routineId: row.id,
    title: row.title,
    triggerCondition: 'any-blank-period',
    maxTimesPerDay: row.max_times_per_day,
    isEnabled: row.is_enabled,
    updatedAt: row.updated_at,
  };
}

class StaleFocusConsoleReadError extends Error {
  constructor() {
    super('Focus console read no longer belongs to the active session');
    this.name = 'StaleFocusConsoleReadError';
  }
}

@Injectable({
  providedIn: 'root',
})
export class FocusConsoleSyncService implements OnDestroy {
  private readonly supabase = inject(SupabaseClientService);
  private readonly syncRpc = inject(SyncRpcClientService);
  private readonly auth = inject(AuthService);
  private readonly logger = inject(LoggerService).category('FocusConsoleSync');
  private readonly sentry = inject(SentryLazyLoaderService, { optional: true });
  private readonly observedRevisionConflicts = new Set<string>();
  private readonly sessionManager = inject(SessionManagerService);
  private readonly dataSafetyWriteAudit = new DataSafetyWriteAuditService();

  /** 短时请求去重：同一 owner 与 LWW 基线的 inflight loadFocusSession 共享同一 Promise。 */
  private readonly loadInflight = new Map<string, Promise<Result<DockSnapshot | null, OperationError>>>();
  private readGeneration = 0;
  private readonly unregisterSessionRuntimeReset = inject(SessionRuntimeResetRegistry).register(
    'FocusConsoleSyncService',
    () => this.resetReadRuntime(),
  );

  ngOnDestroy(): void {
    this.unregisterSessionRuntimeReset();
    this.resetReadRuntime();
  }

  private buildBrowserSuspendedFailure<T>(): Result<T, OperationError> {
    return failure(ErrorCodes.SYNC_OFFLINE, '浏览器恢复连接中，请稍后重试', {
      retryable: true,
      deferred: true,
      reason: 'browser-network-suspended',
    });
  }

  private buildStalePayloadFailure<T>(
    code: ErrorCode,
    message: string,
    result: SyncRpcResult,
  ): Result<T, OperationError> {
    return failure(code, message, {
      retryable: false,
      reason: 'stale-payload-preserved-remotely',
      rpcStatus: result.status,
      rpcReason: result.reason,
      remoteUpdatedAt: result.remoteUpdatedAt,
      serverUpdatedAt: result.serverUpdatedAt,
    });
  }

  private buildReplayIdentityConflictFailure<T>(
    record: FocusSessionRecord,
    operationId: string,
    result: SyncRpcResult,
  ): Result<T, OperationError> {
    const evidence = createFocusReplayIdentityConflictEvidence({
      operationId,
      serverOperationId: result.operationId ?? null,
      entityId: record.id,
      rpcStatus: result.status,
      rpcReason: result.reason ?? FOCUS_REPLAY_IDENTITY_CONFLICT_RPC_REASON,
      payloadDigest: result.payloadDigest ?? null,
      existingPayloadDigest: result.existingPayloadDigest ?? null,
      replayPayloadDigest: result.replayPayloadDigest ?? null,
      baseUpdatedAt: record.updatedAt ?? null,
    });
    return failure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, buildFocusReplayIdentityConflictErrorMessage(evidence), {
      retryable: false,
      deferred: false,
      reason: FOCUS_REPLAY_IDENTITY_CONFLICT_RPC_REASON,
      rpcStatus: result.status,
      rpcReason: evidence.rpcReason,
      operationId,
      serverOperationId: evidence.serverOperationId,
      entityId: evidence.entityId,
      payloadDigest: evidence.payloadDigest,
      existingPayloadDigest: evidence.existingPayloadDigest,
      replayPayloadDigest: evidence.replayPayloadDigest,
      baseUpdatedAt: evidence.baseUpdatedAt,
      conflictEvidenceEncoding: 'uri-json-v1',
    });
  }

  private buildSyncRpcRequiredFailure<T>(
    code: ErrorCode,
    message: string,
    operationId: string | undefined,
    context: string,
  ): Result<T, OperationError> {
    const hasOperationId = typeof operationId === 'string' && operationId.length > 0;
    const reason = hasOperationId ? 'sync-rpc-unavailable' : 'missing-operation-id';
    this.logWarn(`${context}: 跳过 legacy 远端直写，保留本地操作等待队列重试`, {
      operationId,
      reason,
      featureEnabled: this.syncRpc.isFeatureEnabled(),
      clientRejected: this.syncRpc.isClientRejected(),
    });
    return failure(code, message, {
      retryable: true,
      deferred: true,
      reason,
      operationId,
      featureEnabled: this.syncRpc.isFeatureEnabled(),
      clientRejected: this.syncRpc.isClientRejected(),
    });
  }

  /**
   * 远端读请求执行器：在检测到 JWT 过期/401 时自动刷新 session 并重试一次。
   * 与 ProjectDataService.withAuthRetry 语义一致：使用 tryRefreshSessionWithSession
   * (allowWhenExpired: true) 绕过 syncState.sessionExpired 短路，避免写路径一旦
   * 将 flag 设为 true 后读路径永远无法触发刷新的死锁。
   */
  private async withAuthRetry<T>(
    context: string,
    userId: string,
    generation: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    this.assertReadRequestCurrent(userId, generation);
    try {
      const result = await fn();
      this.assertReadRequestCurrent(userId, generation);
      return result;
    } catch (error) {
      if (error instanceof StaleFocusConsoleReadError) {
        throw error;
      }
      this.assertReadRequestCurrent(userId, generation);
      const enhanced = supabaseErrorToError(error);
      if (!this.sessionManager.isSessionExpiredError(enhanced)) {
        throw error;
      }
      const refreshResult = await this.sessionManager.tryRefreshSessionWithSession(context);
      this.assertReadRequestCurrent(userId, generation);
      if (!refreshResult.refreshed) {
        throw error;
      }
      this.logInfo('会话已刷新，重试远端读请求', { context });
      const result = await fn();
      this.assertReadRequestCurrent(userId, generation);
      return result;
    }
  }

  private logDebug(message: string): void;
  private logDebug(message: string, data: unknown): void;
  private logDebug(message: string, data?: unknown): void {
    try {
      if (arguments.length > 1) {
        this.logger.debug(message, data);
      } else {
        this.logger.debug(message);
      }
    } catch {
      // Diagnostic sinks must not affect focus console sync behavior.
    }
  }

  private logInfo(message: string): void;
  private logInfo(message: string, data: unknown): void;
  private logInfo(message: string, data?: unknown): void {
    try {
      if (arguments.length > 1) {
        this.logger.info(message, data);
      } else {
        this.logger.info(message);
      }
    } catch {
      // Diagnostic sinks must not affect focus console sync behavior.
    }
  }

  private logWarn(message: string): void;
  private logWarn(message: string, data: unknown): void;
  private logWarn(message: string, data?: unknown): void {
    try {
      if (arguments.length > 1) {
        this.logger.warn(message, data);
      } else {
        this.logger.warn(message);
      }
    } catch {
      // Diagnostic sinks must not affect focus console sync behavior.
    }
  }


  /**
   * Supabase client 安全获取：未就绪或未配置时返回 null，
   * 调用方以 SYNC_OFFLINE 错误处理。
   */
  private resolveRemoteSessionUserId(): string | null {
    const currentUserId = this.auth.currentUserId();
    if (currentUserId) {
      return currentUserId;
    }

    const authSettling = !this.auth.sessionInitialized()
      || this.auth.authState().isCheckingSession
      || this.auth.runtimeState() === 'pending';

    return authSettling
      ? (this.auth.peekPersistedSessionIdentity()?.userId ?? null)
      : null;
  }

  private getSupabaseClient(userId: string): SupabaseClient | null {
    if (!this.supabase.isConfigured) return null;
    if (this.resolveRemoteSessionUserId() !== userId) return null;
    try {
      return this.supabase.client();
    } catch {
      return null; // eslint-disable-line no-restricted-syntax -- Supabase 未就绪时返回 null，调用方统一转为离线分支
    }
  }

  private shouldUseSyncRpc(operationId?: string): operationId is string {
    return typeof operationId === 'string'
      && operationId.length > 0
      && this.syncRpc.isFeatureEnabled()
      && !this.syncRpc.isClientRejected();
  }

  private async primeFocusSyncRpcCapability(
    ownerUserId: string,
    operationId: string | undefined,
    replayFence?: FocusConsoleReplayFence,
  ): Promise<boolean> {
    const generation = this.readGeneration;
    const isCurrent = () => this.isReplayFenceCurrent(replayFence)
      && this.isReadRequestCurrent(ownerUserId, generation);
    if (!isCurrent()) return false;
    if (!operationId || this.syncRpc.isFeatureEnabled() || this.syncRpc.isClientRejected()) return true;
    try {
      await this.syncRpc.checkProtocol();
    } catch (error) {
      this.logWarn('focus sync protocol probe failed; keeping the local operation queued', error);
    }
    return isCurrent();
  }

  private isReplayFenceCurrent(replayFence?: FocusConsoleReplayFence): boolean {
    return !replayFence || (!!replayFence.leaseSignal
      && !replayFence.leaseSignal.aborted
      && replayFence.isCurrent?.() === true);
  }

  private buildReplayFenceFailure<T>(code: ErrorCode, message: string): Result<T, OperationError> {
    return failure(code, message, {
      retryable: true,
      deferred: true,
      reason: 'replay-fence-stale',
    });
  }

  private async saveFocusSessionViaSyncRpc(
    record: FocusSessionRecord,
    operationId: string,
    replayFence?: FocusConsoleReplayFence,
  ): Promise<Result<void, OperationError>> {
    if (!this.isReplayFenceCurrent(replayFence)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '专注会话重放上下文已失效');
    }
    const localTimestamp = Date.now();
    const updatedAtBaseline = record.baseOperationId !== undefined
      ? null
      : record.baseUpdatedAt === undefined ? record.updatedAt || null : record.baseUpdatedAt;
    const result = await this.syncRpc.upsertFocusSession({
      operationId,
      record,
      ...(replayFence ? { abortSignal: replayFence.leaseSignal, isCurrent: replayFence.isCurrent } : {}),
    });
    if (!this.isReplayFenceCurrent(replayFence)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '专注会话重放上下文已失效');
    }
    this.recordFocusConsoleRpcWriteAudit({
      ownerUserId: record.userId,
      operationId,
      entityType: 'focus-session',
      entityId: record.id,
      result,
      localTimestamp,
      updatedAtBaseline,
    });
    if (result.status === 'unauthorized' && result.reason === FOCUS_REPLAY_IDENTITY_CONFLICT_RPC_REASON) return this.buildReplayIdentityConflictFailure(record, operationId, result);
    if (result.status === 'reconciliation-pending') {
      return this.resolvePendingFocusRevision(record, operationId, result);
    }
    if (result.stalePayload === true) {
      return this.buildStalePayloadFailure(
        ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED,
        '远端专注会话已更新，本地变更已保留等待处理',
        result,
      );
    }
    const revisionCommitFailure = this.buildFocusRevisionCommitFailure(record, operationId, result);
    if (revisionCommitFailure) return revisionCommitFailure;
    if (result.status === 'applied' || result.status === 'idempotent-replay') {
      return success(undefined);
    }
    this.logWarn('saveFocusSession RPC 未应用', {
      operationId, status: result.status, reason: result.reason,
      stalePayload: result.stalePayload,
    });
    return failure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '保存专注会话失败');
  }

  private buildFocusRevisionCommitFailure(
    record: FocusSessionRecord,
    operationId: string,
    result: SyncRpcResult,
  ): Result<void, OperationError> | null {
    const requiresRevisionCommit = record.baseUpdatedAt !== undefined || record.baseOperationId !== undefined;
    if (!requiresRevisionCommit || (result.status !== 'applied' && result.status !== 'idempotent-replay')
      || result.focusRevisionCommitted === true) {
      return null;
    }
    return failure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, FOCUS_BASE_RECOVERY_REQUIRED_MESSAGE, {
      retryable: false,
      reason: 'focus-base-recovery-required',
      rpcReason: 'focus-revision-commit-unverified',
      rpcStatus: result.status,
      operationId,
      ...(result.serverUpdatedAt === undefined ? {} : { serverUpdatedAt: result.serverUpdatedAt }),
    });
  }
  private resolvePendingFocusRevision(
    record: FocusSessionRecord, operationId: string, result: SyncRpcResult,
  ): Result<void, OperationError> {
    const evidence = { operationId, rpcReason: result.reason, serverUpdatedAt: result.serverUpdatedAt };
    if (result.operationId === operationId && result.entityId === record.id) {
      if (result.reason === 'focus-base-revision-changed' && record.userId === this.auth.currentUserId()) {
        this.reportRevisionConflict(operationId);
      }
      if (result.reason === 'focus-base-revision-changed' && result.serverUpdatedAt
        && (record.baseUpdatedAt !== undefined || record.baseOperationId !== undefined)) {
        return this.buildStalePayloadFailure(
          ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '远端专注会话已更新，本地变更已保留等待处理', result,
        );
      }
      switch (result.reason) {
        case 'focus-base-operation-pending':
          // This operation was not claimed. Use the queue's bounded retry budget.
          return failure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '专注会话的前序操作待同步', {
            ...evidence, reason: result.reason, retryable: true,
          });
        case 'focus-base-revision-changed':
        case 'focus-base-revision-required':
        case 'focus-base-revision-invalid':
          // A stored reconciliation result for this operation is immutable.
          return failure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, FOCUS_BASE_RECOVERY_REQUIRED_MESSAGE, {
            ...evidence, reason: 'focus-base-recovery-required', retryable: false,
          });
      }
    }
    return failure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '专注快照版本待核对，本地操作已保留', {
      ...evidence, reason: 'focus-snapshot-reconciliation-pending', retryable: true, deferred: true,
    });
  }

  private async upsertRoutineTaskViaSyncRpc(
    userId: string,
    task: RoutineTask,
    operationId: string,
    replayFence?: FocusConsoleReplayFence,
  ): Promise<Result<void, OperationError>> {
    if (!this.isReplayFenceCurrent(replayFence)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED, '日常任务重放上下文已失效');
    }
    const localTimestamp = Date.now();
    const updatedAtBaseline = task.updatedAt ?? null;
    const result = await this.syncRpc.upsertRoutineTask({
      operationId,
      userId,
      task,
      ...(replayFence ? { abortSignal: replayFence.leaseSignal, isCurrent: replayFence.isCurrent } : {}),
    });
    if (!this.isReplayFenceCurrent(replayFence)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED, '日常任务重放上下文已失效');
    }
    this.recordFocusConsoleRpcWriteAudit({
      ownerUserId: userId,
      operationId,
      entityType: 'routine-task',
      entityId: task.routineId,
      result,
      localTimestamp,
      updatedAtBaseline,
    });
    if (result.status === 'reconciliation-pending') return failure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED,
      '日常任务回执待对账，本地操作已保留', buildSyncReplayReconciliationDetails(operationId, result));
    if (result.stalePayload === true) {
      return this.buildStalePayloadFailure(
        ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED,
        '远端日常任务已更新，本地变更已保留等待处理',
        result,
      );
    }

    if (result.status === 'applied' || result.status === 'idempotent-replay') {
      return success(undefined);
    }

    this.logWarn('upsertRoutineTask RPC 未应用', {
      userId,
      operationId,
      status: result.status,
      reason: result.reason,
      stalePayload: result.stalePayload,
    });
    return failure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED, '更新日常任务失败');
  }

  private recordFocusConsoleRpcWriteAudit(input: {
    ownerUserId: string;
    operationId: string;
    entityType: 'focus-session' | 'routine-task' | 'routine-completion';
    entityId: string;
    result: SyncRpcResult;
    localTimestamp: number;
    updatedAtBaseline: string | null;
  }): void {
    this.dataSafetyWriteAudit.recordWrite({
      ownerUserId: input.ownerUserId,
      operationId: input.operationId,
      sourceUserId: input.ownerUserId,
      entityType: input.entityType,
      entityId: input.entityId,
      operation: 'upsert',
      localTimestamp: input.localTimestamp,
      updatedAtBaseline: input.updatedAtBaseline,
      beforeVersion: input.updatedAtBaseline,
      rpcResult: input.result,
      enteredRetryQueue: false,
      retryCount: 0,
      lastSyncTimeBefore: null,
      lastSyncTimeAfter: null,
    });
  }

  /**
   * 加载远端专注会话快照。
   * 【HR-2 LWW 修复】当提供 localUpdatedAt 时，仅在远端更新时间严格晚于本地时返回，
   * 否则返回 null 表示本地数据更新（Last-Write-Wins）。
   * 【性能优化】同一 userId 的并发请求自动去重，避免重复网络调用。
   */
  async readFocusSessionById(
    userId: string,
    sessionId: string,
  ): Promise<Result<FocusSessionRecord | null, OperationError>> {
    const generation = this.readGeneration;
    if (!sessionId || !this.isReadRequestCurrent(userId, generation)) return success(null);
    const client = this.getSupabaseClient(userId);
    if (!client) return failure(ErrorCodes.SYNC_OFFLINE, '当前离线，无法读取远端专注快照', { retryable: true });
    try {
      const row = await this.withAuthRetry('readFocusSessionById', userId, generation, async () => {
        const { data, error } = await client
          .from('focus_sessions')
          .select('id,user_id,started_at,ended_at,session_state,updated_at')
          .eq('user_id', userId)
          .eq('id', sessionId)
          .maybeSingle();
        if (error) throw supabaseErrorToError(error);
        return data as FocusSessionRow | null;
      });
      if (!row) return success(null);
      const snapshot = selectRemoteFocusSnapshot(row);
      if (!snapshot) return failure(ErrorCodes.FOCUS_CONSOLE_LOAD_FAILED, '远端专注快照格式无效');
      return success({
        id: row.id,
        userId: row.user_id,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        snapshot,
        updatedAt: row.updated_at,
        baseUpdatedAt: row.updated_at,
      });
    } catch (error) {
      this.logWarn('readFocusSessionById failed', error);
      return failure(ErrorCodes.FOCUS_CONSOLE_LOAD_FAILED, '加载远端专注会话失败', { retryable: true });
    }
  }

  async loadFocusSession(
    userId: string,
    localUpdatedAt?: string,
    afterServerRevision?: string,
    sessionId?: string,
  ): Promise<Result<DockSnapshot | null, OperationError>> {
    const generation = this.readGeneration;
    if (!this.isReadRequestCurrent(userId, generation)) {
      return success(null);
    }

    const inflightKey = this.buildLoadInflightKey(userId, localUpdatedAt, afterServerRevision, sessionId);
    const existing = this.loadInflight.get(inflightKey);
    if (existing) {
      this.logDebug('loadFocusSession: 复用已有 inflight 请求', { userId: userId.substring(0, 8) });
      return existing;
    }

    const promise = this.doLoadFocusSession(userId, generation, localUpdatedAt, afterServerRevision, sessionId);
    this.loadInflight.set(inflightKey, promise);
    try {
      return await promise;
    } finally {
      if (this.loadInflight.get(inflightKey) === promise) {
        this.loadInflight.delete(inflightKey);
      }
    }
  }

  private async fetchLatestFocusSessionRow(
    client: SupabaseClient,
    userId: string,
    generation: number,
    afterServerRevision?: string,
    sessionId?: string,
  ): Promise<FocusSessionRow | null> {
    return this.withAuthRetry('loadFocusSession', userId, generation, async () => {
      const query = client
        .from('focus_sessions')
        .select('id,user_id,started_at,ended_at,session_state,updated_at')
        .eq('user_id', userId);
      const scopedRows = sessionId === undefined ? query : query.eq('id', sessionId);
      const matchingRows = afterServerRevision === undefined ? scopedRows : scopedRows.gt('updated_at', afterServerRevision);
      const { data: row, error } = await matchingRows
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw supabaseErrorToError(error);
      return row as FocusSessionRow | null;
    });
  }

  private async doLoadFocusSession(
    userId: string,
    generation: number,
    localUpdatedAt?: string,
    afterServerRevision?: string,
    sessionId?: string,
  ): Promise<Result<DockSnapshot | null, OperationError>> {
    if (isBrowserNetworkSuspendedWindow()) {
      this.logDebug('loadFocusSession: 浏览器网络挂起窗口内跳过远端读取');
      return this.buildBrowserSuspendedFailure();
    }

    if (!this.isReadRequestCurrent(userId, generation)) {
      return success(null);
    }

    const client = this.getSupabaseClient(userId);
    if (!client) {
      // 离线时返回 null，让调用方使用本地数据继续工作
      this.logDebug('离线模式，跳过远端专注会话加载');
      return success(null);
    }

    try {
      const row = await this.fetchLatestFocusSessionRow(client, userId, generation, afterServerRevision, sessionId);
      if (sessionId !== undefined && row?.id !== sessionId) return success(null);
      return success(selectRemoteFocusSnapshot(row, localUpdatedAt));
    } catch (error) {
      if (error instanceof StaleFocusConsoleReadError) {
        this.logDebug('loadFocusSession: 会话已切换，丢弃旧 owner 远端结果');
        return success(null);
      }
      if (isBrowserNetworkSuspendedError(error)) {
        this.logDebug('loadFocusSession: 浏览器网络挂起窗口内跳过远端读取');
        return this.buildBrowserSuspendedFailure();
      }

      const enhanced = supabaseErrorToError(error);
      if (this.sessionManager.isSessionExpiredError(enhanced)) {
        this.logInfo('loadFocusSession: 会话不可用，保留本地专注会话快照', {
          code: enhanced.code,
          message: enhanced.message,
        });
        return success(null);
      }

      this.logWarn('loadFocusSession failed', error);
      return failure(ErrorCodes.FOCUS_CONSOLE_LOAD_FAILED, '加载专注会话失败');
    }
  }

  /**
   * 保存专注会话快照到远端。
   * 写入必须走带 operationId 的 Sync RPC；否则返回 deferred failure，
   * 由已持久化的本地队列恢复同步，避免 legacy REST 直写绕过幂等协议。
   */
  async saveFocusSession(
    record: FocusSessionRecord,
    operationId?: string,
    replayFence?: FocusConsoleReplayFence,
  ): Promise<Result<void, OperationError>> {
    if (!this.isReplayFenceCurrent(replayFence)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '专注会话重放上下文已失效');
    }
    if (isBrowserNetworkSuspendedWindow()) {
      this.logDebug('saveFocusSession: 浏览器网络挂起窗口内跳过远端写入');
      return this.buildBrowserSuspendedFailure();
    }

    try {
      const replayGeneration = this.readGeneration;
      if (!await this.primeFocusSyncRpcCapability(record.userId, operationId, replayFence)
        || !this.isReadRequestCurrent(record.userId, replayGeneration)) {
        return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '专注会话重放上下文已失效');
      }
      if (isBrowserNetworkSuspendedWindow()) return this.buildBrowserSuspendedFailure();
      if (this.shouldUseSyncRpc(operationId)) {
        return await this.saveFocusSessionViaSyncRpc(record, operationId, replayFence);
      }

      return this.buildSyncRpcRequiredFailure(
        ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED,
        '保存专注会话等待后台同步',
        operationId,
        'saveFocusSession',
      );
    } catch (error) {
      if (!this.isReplayFenceCurrent(replayFence)) {
        return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '专注会话重放上下文已失效');
      }
      if (isBrowserNetworkSuspendedError(error)) {
        this.logDebug('saveFocusSession: 浏览器网络挂起窗口内跳过远端写入');
        return this.buildBrowserSuspendedFailure();
      }

      this.logWarn('saveFocusSession failed', error);
      return failure(ErrorCodes.FOCUS_CONSOLE_SAVE_FAILED, '保存专注会话失败');
    }
  }

  async listRoutineTasks(userId: string): Promise<Result<RoutineTask[], OperationError>> {
    if (isBrowserNetworkSuspendedWindow()) {
      this.logDebug('listRoutineTasks: 浏览器网络挂起窗口内跳过远端读取');
      return this.buildBrowserSuspendedFailure();
    }

    const generation = this.readGeneration;
    if (!this.isReadRequestCurrent(userId, generation)) {
      return success([]);
    }

    const client = this.getSupabaseClient(userId);
    if (!client) {
      // 离线时返回空列表，让调用方使用本地缓存的日常任务
      this.logDebug('离线模式，跳过远端日常任务加载');
      return success([]);
    }

    try {
      const data = await this.withAuthRetry('listRoutineTasks', userId, generation, async () => {
        const { data: rows, error } = await fetchAllSupabaseKeysetPagesByCursor<
          RoutineTaskRow,
          SupabaseKeysetCursor
        >((cursor) => {
          let query = client
            .from('routine_tasks')
            .select('id,user_id,title,max_times_per_day,is_enabled,updated_at')
            .eq('user_id', userId);
          if (cursor) query = query.or(buildSupabaseKeysetOrFilter(cursor));
          return query
            .order('updated_at', { ascending: true })
            .order('id', { ascending: true });
        }, { readCursor: readRoutineTaskCursor, cursorKey: supabaseKeysetCursorKey, isCursorAfter: isSupabaseKeysetCursorAfter });
        if (error) throw supabaseErrorToError(error);
        return normalizeRoutineTaskRows(rows ?? []);
      });

      const rows = Array.isArray(data) ? (data as RoutineTaskRow[]) : [];
      return success(rows.map(mapRoutineTaskRow));
    } catch (error) {
      if (error instanceof StaleFocusConsoleReadError) {
        this.logDebug('listRoutineTasks: 会话已切换，丢弃旧 owner 远端结果');
        return success([]);
      }
      if (isBrowserNetworkSuspendedError(error)) {
        this.logDebug('listRoutineTasks: 浏览器网络挂起窗口内跳过远端读取');
        return this.buildBrowserSuspendedFailure();
      }

      this.logWarn('listRoutineTasks failed', error);
      return failure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED, '获取日常任务失败');
    }
  }

  private buildLoadInflightKey(userId: string, localUpdatedAt?: string, afterServerRevision?: string, sessionId?: string): string {
    return `${userId}\u0000${localUpdatedAt ?? ''}\u0000${afterServerRevision ?? ''}\u0000${sessionId ?? ''}`;
  }

  private isReadRequestCurrent(userId: string, generation: number): boolean {
    return generation === this.readGeneration && this.resolveRemoteSessionUserId() === userId;
  }

  private assertReadRequestCurrent(userId: string, generation: number): void {
    if (!this.isReadRequestCurrent(userId, generation)) {
      throw new StaleFocusConsoleReadError();
    }
  }

  /** Immutable receipts can be read more than once. IDs never leave this bounded, session-local set. */
  private reportRevisionConflict(operationId: string): void {
    if (this.observedRevisionConflicts.has(operationId)) return;
    if (this.observedRevisionConflicts.size >= 64) {
      const oldest = this.observedRevisionConflicts.values().next().value;
      if (oldest !== undefined) this.observedRevisionConflicts.delete(oldest);
    }
    this.observedRevisionConflicts.add(operationId);
    try {
      this.sentry?.captureExpectedState('focus.base_revision', 'conflict');
    } catch {
      // An unavailable telemetry transport must not turn a retained conflict into a retry.
    }
  }

  private resetReadRuntime(): void {
    this.readGeneration += 1;
    this.loadInflight.clear();
    this.observedRevisionConflicts.clear();
  }

  /**
   * 保存日常任务到远端。
   * 写入必须走带 operationId 的 Sync RPC；否则返回 deferred failure，
   * 由已持久化的本地队列恢复同步，避免 legacy REST 直写绕过幂等协议。
   */
  async upsertRoutineTask(
    userId: string,
    task: RoutineTask,
    operationId?: string,
    replayFence?: FocusConsoleReplayFence,
  ): Promise<Result<void, OperationError>> {
    if (!this.isReplayFenceCurrent(replayFence)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED, '日常任务重放上下文已失效');
    }
    if (isBrowserNetworkSuspendedWindow()) {
      this.logDebug('upsertRoutineTask: 浏览器网络挂起窗口内跳过远端写入');
      return this.buildBrowserSuspendedFailure();
    }

    try {
      const replayGeneration = this.readGeneration;
      if (!await this.primeFocusSyncRpcCapability(userId, operationId, replayFence)
        || !this.isReadRequestCurrent(userId, replayGeneration)) {
        return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED, '日常任务重放上下文已失效');
      }
      if (isBrowserNetworkSuspendedWindow()) return this.buildBrowserSuspendedFailure();
      if (this.shouldUseSyncRpc(operationId)) {
        return await this.upsertRoutineTaskViaSyncRpc(userId, task, operationId, replayFence);
      }

      return this.buildSyncRpcRequiredFailure(
        ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED,
        '更新日常任务等待后台同步',
        operationId,
        'upsertRoutineTask',
      );
    } catch (error) {
      if (!this.isReplayFenceCurrent(replayFence)) {
        return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED, '日常任务重放上下文已失效');
      }
      if (isBrowserNetworkSuspendedError(error)) {
        this.logDebug('upsertRoutineTask: 浏览器网络挂起窗口内跳过远端写入');
        return this.buildBrowserSuspendedFailure();
      }

      this.logWarn('upsertRoutineTask failed', error);
      return failure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED, '更新日常任务失败');
    }
  }

  /**
   * 递增日常任务完成计数。
   * 通过幂等事件 + 原子聚合 RPC 避免并发丢增量和队列重放双计数。
   */
  async incrementRoutineCompletion(
    mutation: RoutineCompletionMutation,
    operationId?: string,
    replayFence?: FocusConsoleReplayFence,
  ): Promise<Result<void, OperationError>> {
    if (!this.isReplayFenceCurrent(replayFence)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_INCREMENT_FAILED, '日常完成重放上下文已失效');
    }
    if (isBrowserNetworkSuspendedWindow()) {
      this.logDebug('incrementRoutineCompletion: 浏览器网络挂起窗口内跳过远端写入');
      return this.buildBrowserSuspendedFailure();
    }

    const replayGeneration = this.readGeneration;
    if (!await this.primeFocusSyncRpcCapability(mutation.userId, operationId, replayFence)
      || !this.isReadRequestCurrent(mutation.userId, replayGeneration)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_INCREMENT_FAILED, '日常完成重放上下文已失效');
    }
    if (isBrowserNetworkSuspendedWindow()) return this.buildBrowserSuspendedFailure();
    if (this.shouldUseSyncRpc(operationId)) {
      return await this.incrementRoutineCompletionViaSyncRpc(mutation, operationId, replayFence);
    }

    return this.buildSyncRpcRequiredFailure(
      ErrorCodes.FOCUS_CONSOLE_INCREMENT_FAILED,
      '完成记录等待后台同步',
      operationId,
      'incrementRoutineCompletion',
    );
  }

  private async incrementRoutineCompletionViaSyncRpc(
    mutation: RoutineCompletionMutation,
    operationId: string,
    replayFence?: FocusConsoleReplayFence,
  ): Promise<Result<void, OperationError>> {
    if (!this.isReplayFenceCurrent(replayFence)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_INCREMENT_FAILED, '日常完成重放上下文已失效');
    }
    const localTimestamp = Date.now();
    const result = await this.syncRpc.incrementRoutineCompletion({
      operationId,
      mutation,
      ...(replayFence ? { abortSignal: replayFence.leaseSignal, isCurrent: replayFence.isCurrent } : {}),
    });
    if (!this.isReplayFenceCurrent(replayFence)) {
      return this.buildReplayFenceFailure(ErrorCodes.FOCUS_CONSOLE_INCREMENT_FAILED, '日常完成重放上下文已失效');
    }
    this.recordFocusConsoleRpcWriteAudit({
      ownerUserId: mutation.userId,
      operationId,
      entityType: 'routine-completion',
      entityId: mutation.completionId,
      result,
      localTimestamp,
      updatedAtBaseline: null,
    });
    if (result.status === 'quarantined' && result.reason === 'routine_completion_identity_conflict') {
      // Retain the original payload and receipt with bounded reconciliation polling.
      // A collision must never be certified as applied or assigned a replacement ID.
      return failure(ErrorCodes.FOCUS_CONSOLE_INCREMENT_FAILED, '完成记录待核对，本地操作已保留', {
        ...buildSyncReplayReconciliationDetails(operationId, result), rpcResult: result,
      });
    }
    if (result.status === 'reconciliation-pending') {
      return failure(ErrorCodes.FOCUS_CONSOLE_ROUTINE_FAILED, '日常完成回执待对账，本地操作已保留',
        buildSyncReplayReconciliationDetails(operationId, result));
    }
    if (result.status === 'applied' || result.status === 'idempotent-replay') {
      return success(undefined);
    }

    this.logWarn('incrementRoutineCompletion RPC 未应用', {
      userId: mutation.userId,
      operationId,
      status: result.status,
      reason: result.reason,
    });
    return failure(ErrorCodes.FOCUS_CONSOLE_INCREMENT_FAILED, '完成记录更新失败');
  }
}
