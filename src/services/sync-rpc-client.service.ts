/**
 * SyncRpcClientService - 同步写入保护 RPC 客户端封装
 *
 * 计划 §6.4 / §16.26：服务端写入保护（CAS + idempotency + protocol fence）的客户端入口。
 *
 * 服务端契约见 supabase/migrations/20260429080000_sync_write_protection_rpcs.sql：
 * - `sync_check_protocol()` —— 启动时获取最小 protocol；
 * - `sync_upsert_task(payload)` —— task 写入；
 * - `sync_upsert_connection(payload)` —— connection 写入；
 * - `sync_upsert_blackbox_entry(payload)` —— blackbox 写入。
 * - `sync_upsert_project(payload)` / `sync_delete_project(payload)` —— project 写入/删除；
 * - `sync_delete_tasks(payload)` —— task 批量软删或 purge。
 *
 * 返回 `status`：`applied` / `idempotent-replay` / `remote-newer` /
 * `client-version-rejected` / `quarantined` / `unauthorized`。调用方按 status 走不同重试策略：
 * - `remote-newer` —— 必须先 pull+merge 再重新发起，**不能**简单重试；
 * - `client-version-rejected` —— 旧前端必须停止 flush 并提示更新；
 * - 网络错误 —— 调用方走原有 RetryQueue + circuit breaker 路径。
 *
 * Feature flag：`NG_APP_SYNC_RPC_ENABLED` (`environment.syncRpcEnabled`)。默认 false。
 * task / connection / blackbox push 路径在 flag 开启后通过本服务写入；默认 false 保持现有 PostgREST 路径。
 * 对已迁移环境，调用方可先执行 `checkProtocol()` 做能力探测，探测成功后会自动开启 RPC 写入。
 */

import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import type { TaskStructureKeepChildrenRpcPayload, TaskStructureKeepChildrenRestoreRpcPayload } from '../models/task-structure-keep-children-manifest';
import { Injectable, inject, computed, signal } from '@angular/core';
import { LoggerService } from './logger.service';
import { SupabaseClientService } from './supabase-client.service';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../types/supabase';
import { environment } from '../environments/environment';
import { TIMEOUT_CONFIG } from '../config/timeout.config';
import type { Task, Connection, BlackBoxEntry, Project, UserPreferences } from '../models';
import type { FocusSessionRecord, RoutineCompletionMutation, RoutineTask } from '../models/parking-dock';
import { assertSyncOperationId } from '../utils/sync-operation-id';
import { createSyncReplayReconciliationError } from '../utils/sync-replay-reconciliation-error';
import {
  isBrowserNetworkSuspendedError,
  isBrowserNetworkSuspendedWindow,
} from '../utils/browser-network-suspension';

export type SyncRpcStatus =
  | 'ok'
  | 'applied'
  | 'idempotent-replay'
  | 'remote-newer'
  | 'deleted-remote-newer'
  | 'client-version-rejected'
  | 'tombstoned'
  | 'quarantined'
  | 'accepted-shadow'
  | 'rejected'
  | 'unauthorized'
  | 'reconciliation-pending';

export interface TaskStructureTaskOnlyRestoreRpcPayload {
  operation_id: string;
  restore_operation_id: string;
  project_id: string;
  deleted_task_id: string;
  expected_deleted_at: string;
  manifest_digest?: string;
}

export interface SyncRpcResult {
  status: SyncRpcStatus;
  reason?: string;
  /** 服务端写入判定，保留用于 replay / last-write explain。 */
  decision?: string;
  /** 服务端确认的幂等 operation_id；null 表示服务端未能关联写入操作。 */
  operationId?: string | null;
  /** 服务端判定本次写入涉及的实体字段。 */
  changedFields?: string[];
  /** 服务端隔离记录 ID；null 表示没有对应隔离记录。 */
  quarantineId?: string | null;
  /** 服务端写入审计记录 ID；null 表示没有对应审计记录。 */
  auditId?: string | null;
  /** 服务端无法验证写入来源时为 true。 */
  originUnverified?: boolean;
  /** 当前请求 payload 的服务端摘要。 */
  payloadDigest?: string | null;
  /** 写入前服务端 payload 的摘要。 */
  existingPayloadDigest?: string | null;
  /** 幂等重放记录中的 payload 摘要。 */
  replayPayloadDigest?: string | null;
  /** `remote-newer` 时返回服务端当前 updated_at —— 调用方据此触发 pull。 */
  remoteUpdatedAt?: string;
  /** `applied` / `idempotent-replay` 时服务端写入后的 updated_at（若 RPC 返回）。 */
  serverUpdatedAt?: string;
  /** `client-version-rejected` 时返回服务端要求的最小 protocol。 */
  minProtocolVersion?: number;
  /** `applied` / `idempotent-replay` 时返回的实体 ID。 */
  entityId?: string;
  /** Shadow command ingest reports whether a server field-LWW projection was updated. */
  projectionApplied?: boolean;
  domainApplyStatus?: string;
  domainApplyResult?: unknown;
  /** Dedicated structure-restore projection reconciliation evidence. */
  reconciliation?: unknown;
  appliedToDomainTables?: boolean;
  /** 服务端判定 payload 陈旧并保留了远端权威状态。 */
  stalePayload?: boolean;
  /** Focus CAS RPC proved that the write committed against an explicit base revision. */
  focusRevisionCommitted?: boolean;
  /** delete/batch RPC 返回的影响行数。 */
  affectedCount?: number;
  /** 任务 purge 时服务端返回、客户端后续异步清理的附件路径。 */
  attachmentPaths?: string[];
  /**
   * `sync_delete_tasks` 返回：服务端发现 existing.updated_at > base + 1s 而拒绝删除的 task id 列表。
   * 调用方应把这些 id 重排入 RetryQueue（走 pull+merge 路径），避免用陈旧 delete 覆盖远端最新状态。
   */
  skippedIds?: string[];
  raw: unknown;
}

export interface SyncProtocolInfo {
  minProtocolVersion: number;
  deploymentEpoch: number;
  /** Optional additive capabilities; absent on legacy servers. */
  capabilities?: string[];
}

export type TaskWriteIntent =
  | 'task_full_upsert'
  | 'task_text_update'
  | 'task_structure_update'
  | 'task_soft_delete'
  | 'task_attachment_update';

export type SyncRpcName =
  | 'sync_upsert_task'
  | 'sync_upsert_connection'
  | 'sync_upsert_blackbox_entry'
  | 'sync_upsert_project'
  | 'sync_upsert_user_preferences'
  | 'sync_upsert_focus_session'
  | 'sync_upsert_routine_task'
  | 'sync_increment_routine_completion'
  | 'sync_delete_project'
  | 'sync_delete_tasks'
  | 'sync_apply_offline_command'
  | 'sync_pull_offline_projections'
  | 'sync_get_offline_command_status'
  | 'get_connection_identity_capability'
  | 'sync_read_task_structure_members_v1'
  | 'sync_apply_task_structure_keep_children_v1'
  | 'sync_get_task_structure_operation_v1'
  | 'sync_get_task_structure_operation_for_task_v1'
  | 'sync_restore_task_structure_operation_v1'
  | 'sync_restore_task_only_v1';

const SYNC_RPC_NAMES: ReadonlySet<string> = new Set<SyncRpcName>([
  'sync_upsert_task',
  'sync_upsert_connection',
  'sync_upsert_blackbox_entry',
  'sync_upsert_project',
  'sync_upsert_user_preferences',
  'sync_upsert_focus_session',
  'sync_upsert_routine_task',
  'sync_increment_routine_completion',
  'sync_delete_project',
  'sync_delete_tasks',
  'sync_apply_offline_command',
  'sync_pull_offline_projections',
  'sync_get_offline_command_status',
  'get_connection_identity_capability',
  'sync_read_task_structure_members_v1',
  'sync_apply_task_structure_keep_children_v1',
  'sync_get_task_structure_operation_v1',
  'sync_get_task_structure_operation_for_task_v1',
  'sync_restore_task_structure_operation_v1',
  'sync_restore_task_only_v1',
]);

function isSyncRpcName(name: string): name is SyncRpcName {
  return SYNC_RPC_NAMES.has(name);
}

interface SyncRpcEnvironmentSlice {
  syncRpcEnabled?: boolean;
  syncProtocolVersion?: number;
  deploymentEpoch?: number;
  deploymentTarget?: string;
  sentryRelease?: string;
  canonicalOrigin?: string;
}

/** Minimal identity + payload contract for the owner-pinned attachment-restore hold RPCs. */
export interface PinnedAttachmentRestoreHoldParams {
  ownerUserId: string;
  runId: string;
  pageSize: number;
  cursor: string | null;
  tasks: readonly unknown[];
  isCurrent: () => boolean;
}

/** Explicit release request for one durable attachment-restore hold run. */
export interface PinnedAttachmentRestoreHoldReleaseParams {
  ownerUserId: string;
  runId: string;
  expectedDigest: string;
  mode: 'published' | 'abandoned' | 'settled';
  isCurrent: () => boolean;
}

export type ConnectionIdentityRolloutMode = 'legacy' | 'dual' | 'hard';

export interface ConnectionIdentityCapabilitySnapshot {
  mode: ConnectionIdentityRolloutMode;
  floor: 1 | 2;
  v2WriteAllowed: boolean;
}

/** Protocol probes are read-only: bound the wait and abort the transport on the same deadline. */
async function runAbortableProtocolProbe<T>(
  timeoutMs: number,
  execute: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const error = new Error(`sync_check_protocol timed out after ${timeoutMs}ms`);
      error.name = 'TimeoutError';
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    const settle = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      complete();
    };
    try {
      Promise.resolve(execute(controller.signal)).then(
        value => settle(() => resolve(value)),
        error => settle(() => reject(error)),
      );
    } catch (error) {
      settle(() => reject(error));
    }
  });
}

function throwIfProtocolProbeAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const reason: unknown = signal.reason;
  throw reason instanceof Error ? reason : new Error('sync_check_protocol aborted', { cause: reason });
}

@Injectable({ providedIn: 'root' })
export class SyncRpcClientService {
  private readonly logger = inject(LoggerService).category('SyncRpc');
  private readonly supabase = inject(SupabaseClientService);

  /** 当前客户端 protocol 版本（来自 environment，未配置时默认 1）。 */
  private readonly clientProtocolVersion = signal<number>(this.readClientProtocolVersion());

  /** 当前客户端 deployment epoch（来自 environment，未配置时默认 0）。 */
  private readonly clientDeploymentEpoch = signal<number>(this.readDeploymentEpoch());

  /** Feature flag（环境标志）。 */
  private readonly featureEnabled = signal<boolean>(this.readFeatureFlag());

  /** protocol 探测结果缓存；undefined 表示尚未探测（或上次为瞬时失败，可再探）。 */
  private protocolProbeResult: SyncProtocolInfo | null | undefined;
  private nextProjectionV2ProbeAt = 0;

  /** in-flight protocol 探测去重。 */
  private protocolProbePromise: Promise<SyncProtocolInfo | null> | null = null;

  /**
   * 瞬时探测失败（网络/超时/无客户端）时间戳。
   * 弱网下一次失败不能被当成"服务端没有该 RPC"缓存整个会话——
   * 那会让 task 写入路径永远 blocked；只做短冷却，之后允许重探。
   */
  private protocolProbeTransientFailureAtMs: number | null = null;
  private protocolProbeDeferredByBrowser = false;

  /** 瞬时探测失败后的再探测冷却窗口（避免每次写入都探测一次）。 */
  private static readonly PROTOCOL_PROBE_RETRY_COOLDOWN_MS = 60_000;
  /** 协议探测本地截止时间；早于全局 fetch 的最后防线。 */
  private static readonly PROTOCOL_PROBE_TIMEOUT_MS = TIMEOUT_CONFIG.STANDARD;

  /** 上次拉到的服务端 protocol 信息（启动时探测一次）。 */
  private readonly serverProtocol = signal<SyncProtocolInfo | null>(null);

  /** 客户端是否被服务端拒绝（min_protocol_version > clientProtocolVersion）。 */
  readonly isClientRejected = computed<boolean>(() => {
    const server = this.serverProtocol();
    if (server == null) return false;
    return server.minProtocolVersion > this.clientProtocolVersion()
      || server.deploymentEpoch > this.clientDeploymentEpoch();
  });

  readonly isFeatureEnabled = computed<boolean>(() => this.featureEnabled());

  /**
   * 启动探测：拉取服务端 minProtocolVersion / deploymentEpoch。
   *
   * - 失败时不抛错（保持向后兼容），仅记录 logger.warn；
   * - 服务端拒绝时调用方应停止 cloud push 并显示更新提示。
   */
  async checkProtocol(): Promise<SyncProtocolInfo | null> {
    if (this.protocolProbeResult !== undefined) {
      return this.protocolProbeResult;
    }

    // Chromium can report `online` before its network channel is usable. Do not
    // spend the normal protocol cooldown on this lifecycle grace window; the
    // exact operation must be retried as soon as the browser resumes.
    if (isBrowserNetworkSuspendedWindow()) {
      this.protocolProbeDeferredByBrowser = true;
      return null;
    }

    if (this.isWithinProtocolProbeRetryCooldown()) {
      return null;
    }

    if (this.protocolProbePromise) {
      return this.protocolProbePromise;
    }

    this.protocolProbePromise = this.checkProtocolInternal();
    return this.protocolProbePromise;
  }

  isProtocolProbeTemporarilyUnavailable(): boolean {
    return this.protocolProbeResult === undefined
      && (this.protocolProbeDeferredByBrowser || this.protocolProbeTransientFailureAtMs !== null);
  }

  private isWithinProtocolProbeRetryCooldown(): boolean {
    return this.protocolProbeTransientFailureAtMs !== null
      && Date.now() - this.protocolProbeTransientFailureAtMs
        < SyncRpcClientService.PROTOCOL_PROBE_RETRY_COOLDOWN_MS;
  }

  private recordTransientProtocolProbeFailure(message: string): void {
    this.protocolProbeDeferredByBrowser = false;
    this.protocolProbeTransientFailureAtMs = Date.now();
    this.logger.warn(
      `sync_check_protocol_transient_failure: ${message}（瞬时失败不缓存，冷却后允许重探）`,
    );
  }

  /** 服务端确定性"没有该 RPC"的错误码：PGRST202（schema cache 未找到函数）/ 42883（undefined_function）。 */
  private isMissingRpcError(error: { code?: unknown }): boolean {
    return error.code === 'PGRST202' || error.code === '42883';
  }

  private async attemptProtocolProbe(signal: AbortSignal) {
    const client = await this.supabase.clientAsync();
    throwIfProtocolProbeAborted(signal);
    if (client == null) return { kind: 'unavailable' as const };
    const builder = client.rpc('sync_check_protocol' as never);
    const abortable = builder as unknown as { abortSignal?: (attemptSignal: AbortSignal) => typeof builder };
    if (typeof abortable.abortSignal !== 'function') {
      throw new Error('sync_check_protocol RPC builder does not support abortSignal');
    }
    const response = await abortable.abortSignal(signal);
    throwIfProtocolProbeAborted(signal);
    return { kind: 'response' as const, response };
  }

  private async checkProtocolInternal(): Promise<SyncProtocolInfo | null> {
    try {
      const attempt = await runAbortableProtocolProbe(
        SyncRpcClientService.PROTOCOL_PROBE_TIMEOUT_MS,
        signal => this.attemptProtocolProbe(signal),
      );
      if (attempt.kind === 'unavailable') {
        this.recordTransientProtocolProbeFailure('supabase client unavailable');
        return null;
      }
      const { data, error } = attempt.response;
      if (error) {
        if (isBrowserNetworkSuspendedError(error)) {
          this.protocolProbeDeferredByBrowser = true;
          return null;
        }
        if (this.isMissingRpcError(error)) {
          this.logger.warn(`sync_check_protocol_failed: ${error.message}`);
          this.protocolProbeResult = null;
          return null;
        }
        this.recordTransientProtocolProbeFailure(error.message);
        return null;
      }
      const parsed = this.parseProtocolInfo(data);
      if (!parsed) {
        this.recordTransientProtocolProbeFailure('invalid protocol response');
        return null;
      }
      this.serverProtocol.set(parsed);
      const accepted = parsed.minProtocolVersion <= this.clientProtocolVersion()
        && parsed.deploymentEpoch <= this.clientDeploymentEpoch();
      if (!this.featureEnabled() && accepted) {
        this.featureEnabled.set(true);
        this.logger.info(
          `sync_rpc_auto_enabled: server_min=${parsed.minProtocolVersion}, client=${this.clientProtocolVersion()}, server_epoch=${parsed.deploymentEpoch}, client_epoch=${this.clientDeploymentEpoch()}`,
        );
      }
      if (!accepted) {
        this.logger.info(
          `sync_protocol_rejected: server_min=${parsed.minProtocolVersion}, client=${this.clientProtocolVersion()}, server_epoch=${parsed.deploymentEpoch}, client_epoch=${this.clientDeploymentEpoch()}`,
        );
      }
      this.protocolProbeResult = parsed;
      this.protocolProbeTransientFailureAtMs = null;
      this.protocolProbeDeferredByBrowser = false;
      return parsed;
    } catch (err) {
      // 抛异常 = 网络/超时/取消类瞬时失败，不缓存整个会话；冷却后允许重探。
      // 启动探测失败不应阻塞应用启动；返回 null 让调用方按未探测处理。
      if (isBrowserNetworkSuspendedError(err)) {
        this.protocolProbeDeferredByBrowser = true;
        return null;
      }
      this.recordTransientProtocolProbeFailure((err as Error)?.message ?? String(err));
      // eslint-disable-next-line no-restricted-syntax
      return null;
    } finally {
      this.protocolProbePromise = null;
    }
  }

  /** 客户端 task upsert RPC 包装。abortSignal 来自 throttle 超时 abort（终止幽灵写入）。 */
  async upsertTask(params: {
    operationId: string;
    task: Task;
    projectId?: string;
    baseUpdatedAt: string | null;
    writeIntent?: TaskWriteIntent;
    abortSignal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<SyncRpcResult> {
    assertSyncOperationId(params.operationId);
    if (params.task.content !== undefined && typeof params.task.content !== 'string') {
      const error = createSyncReplayReconciliationError(params.operationId, { reason: 'task_content_type_invalid' });
      error.message = 'Task content must be a string; original local operation retained for reconciliation';
      throw error;
    }
    const result = await this.invokeRpc('sync_upsert_task', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      base_updated_at: params.baseUpdatedAt,
      task: this.serializeTask(params.task, params.projectId, params.writeIntent),
      ...this.buildAuditFields(),
    }, params.abortSignal, params.isCurrent);
    if (result.status === 'reconciliation-pending' && result.reason === 'task_content_type_invalid') {
      const error = createSyncReplayReconciliationError(params.operationId, result);
      error.message = 'Server refused malformed task content; original local operation retained for reconciliation';
      throw error;
    }
    return result;
  }

  /** 客户端 connection upsert RPC 包装。 */
  async upsertConnection(params: {
    operationId: string;
    connection: Connection;
    projectId?: string;
    baseUpdatedAt: string | null;
    abortSignal?: AbortSignal;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_upsert_connection', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      base_updated_at: params.baseUpdatedAt,
      connection: this.serializeConnection(params.connection, params.projectId),
      ...this.buildAuditFields(),
    }, params.abortSignal);
  }

  /** 客户端 blackbox entry upsert RPC 包装。 */
  async upsertBlackboxEntry(params: {
    operationId: string;
    entry: BlackBoxEntry;
    baseUpdatedAt: string | null;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_upsert_blackbox_entry', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      base_updated_at: params.baseUpdatedAt,
      entry: this.serializeBlackboxEntry(params.entry),
      ...this.buildAuditFields(),
    });
  }

  /** 客户端 project upsert RPC 包装。 */
  async upsertProject(params: {
    operationId: string;
    project: Project;
    ownerId: string;
    baseUpdatedAt: string | null;
    abortSignal?: AbortSignal;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_upsert_project', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      base_updated_at: params.baseUpdatedAt,
      project: this.serializeProject(params.project, params.ownerId),
      ...this.buildAuditFields(),
    }, params.abortSignal);
  }

  /** 客户端 user_preferences upsert RPC 包装。 */
  async upsertUserPreferences(params: {
    operationId: string;
    userId: string;
    baseUpdatedAt: string | null;
    preferences: Partial<UserPreferences>;
    abortSignal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_upsert_user_preferences', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      base_updated_at: params.baseUpdatedAt,
      user_id: params.userId,
      preferences: this.serializeUserPreferences(params.preferences),
      ...this.buildAuditFields(),
    }, params.abortSignal, params.isCurrent);
  }

  /** 客户端 focus session upsert RPC 包装。 */
  async upsertFocusSession(params: {
    operationId: string;
    record: FocusSessionRecord;
    abortSignal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_upsert_focus_session', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      focus_session: this.serializeFocusSession(params.record),
      ...(params.record.baseUpdatedAt === undefined ? {} : { base_updated_at: params.record.baseUpdatedAt }),
      ...(params.record.baseOperationId === undefined ? {} : { base_operation_id: params.record.baseOperationId }),
      ...this.buildAuditFields(),
    }, params.abortSignal, params.isCurrent);
  }

  /** 客户端 routine task upsert RPC 包装。 */
  async upsertRoutineTask(params: {
    operationId: string;
    userId: string;
    task: RoutineTask;
    abortSignal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_upsert_routine_task', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      user_id: params.userId,
      routine_task: this.serializeRoutineTask(params.task),
      ...this.buildAuditFields(),
    }, params.abortSignal, params.isCurrent);
  }

  /** 客户端 routine completion increment RPC 包装。 */
  async incrementRoutineCompletion(params: {
    operationId: string;
    mutation: RoutineCompletionMutation;
    abortSignal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_increment_routine_completion', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      user_id: params.mutation.userId,
      routine_completion: this.serializeRoutineCompletion(params.mutation),
      ...this.buildAuditFields(),
    }, params.abortSignal, params.isCurrent);
  }

  /** 客户端 project delete RPC 包装。 */
  async deleteProject(params: {
    operationId: string;
    projectId: string;
    baseUpdatedAt: string | null;
    abortSignal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_delete_project', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      base_updated_at: params.baseUpdatedAt,
      project_id: params.projectId,
      ...this.buildAuditFields(),
    }, params.abortSignal, params.isCurrent);
  }

  /** 客户端 task batch delete / purge RPC 包装。 */
  async deleteTasks(params: {
    operationId: string;
    projectId: string;
    taskIds: string[];
    baseUpdatedAt: string | null;
    deleteMode?: 'soft' | 'purge';
    /**
     * 可选：每个 task 在本地的 `updated_at` 快照。服务端用它做 stale-write 判定
     * （existing.updated_at > base + 1s 即跳过该 task 并写入 `skipped_ids`）。
     * null 表示缺少可靠基线；服务端必须跳过该 task，避免无保护删除。
     */
    baseUpdatedAtMap?: Record<string, string | null | undefined>;
    abortSignal?: AbortSignal;
  }): Promise<SyncRpcResult> {
    const explicitBaseMap = this.buildBaseUpdatedAtMap(params.taskIds, params.baseUpdatedAtMap);
    const singleTaskReplayBaseMap = params.baseUpdatedAtMap === undefined
      && params.taskIds.length === 1
      && typeof params.baseUpdatedAt === 'string'
      && params.baseUpdatedAt.trim().length > 0
      ? { [params.taskIds[0]]: params.baseUpdatedAt }
      : null;
    const baseMap = explicitBaseMap ?? singleTaskReplayBaseMap;
    return this.invokeRpc('sync_delete_tasks', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      base_updated_at: params.baseUpdatedAt,
      project_id: params.projectId,
      task_ids: params.taskIds,
      delete_mode: params.deleteMode ?? 'purge',
      ...(baseMap ? { base_updated_at_map: baseMap } : {}),
      ...this.buildAuditFields(),
    }, params.abortSignal);
  }

  /**
   * 仅保留 `task_ids` 范围内的条目；null 表示客户端知道该 task 缺少可靠基线。
   * 服务端必须把缺失基线视为 skipped，避免退化为无保护删除。
   */
  private buildBaseUpdatedAtMap(
    taskIds: string[],
    map: Record<string, string | null | undefined> | undefined,
  ): Record<string, string | null> | null {
    if (!map) return null;
    const filtered: Record<string, string | null> = {};
    let count = 0;
    for (const id of taskIds) {
      const value = map[id];
      if (typeof value === 'string' && value.length > 0) {
        filtered[id] = value;
        count++;
      } else if (value === null) {
        filtered[id] = null;
        count++;
      }
    }
    return count > 0 ? filtered : null;
  }

  /** Owner-scoped exact structural preimage/revision readback. */
  async readTaskStructureMembers(params: {
    operationId: string;
    projectId: string;
    taskIds: string[];
    abortSignal?: AbortSignal;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_read_task_structure_members_v1', {
      operation_id: params.operationId,
      project_id: params.projectId,
      task_ids: params.taskIds,
      protocol_version: this.clientProtocolVersion(),
      ...this.buildAuditFields(),
    }, params.abortSignal);
  }

  /** Atomic keep-children forward with a server-authored structural manifest. */
  async applyTaskStructureKeepChildren(params: {
    payload: TaskStructureKeepChildrenRpcPayload;
    abortSignal?: AbortSignal;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_apply_task_structure_keep_children_v1', {
      ...params.payload,
      protocol_version: this.clientProtocolVersion(),
      ...this.buildAuditFields(),
    }, params.abortSignal);
  }

  /** Owner-scoped manifest readback used to bind restore to the exact forward operation. */
  async getTaskStructureOperation(params: {
    operationId: string;
    abortSignal?: AbortSignal;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_get_task_structure_operation_v1', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      ...this.buildAuditFields(),
    }, params.abortSignal);
  }

  /** Owner/project/task-scoped manifest lookup for a device without the local receipt. */
  async getTaskStructureOperationForTask(params: {
    projectId: string;
    deletedTaskId: string;
    abortSignal?: AbortSignal;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_get_task_structure_operation_for_task_v1', {
      project_id: params.projectId,
      deleted_task_id: params.deletedTaskId,
      protocol_version: this.clientProtocolVersion(),
      ...this.buildAuditFields(),
    }, params.abortSignal);
  }

  /** Root-only recovery for a stale keep-children inverse; children and connections stay put. */
  async restoreTaskOnly(params: {
    payload: TaskStructureTaskOnlyRestoreRpcPayload;
    abortSignal?: AbortSignal;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_restore_task_only_v1', {
      ...params.payload,
      protocol_version: this.clientProtocolVersion(),
      ...this.buildAuditFields(),
    }, params.abortSignal);
  }

  /** Exact structural inverse; content and later non-structural edits are preserved. */
  async restoreTaskStructureOperation(params: {
    payload: TaskStructureKeepChildrenRestoreRpcPayload;
    abortSignal?: AbortSignal;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_restore_task_structure_operation_v1', {
      ...params.payload,
      protocol_version: this.clientProtocolVersion(),
      ...this.buildAuditFields(),
    }, params.abortSignal);
  }

  // ---------------- internals ----------------

  /** Owner-scoped field-LWW projection pull; callers must gate this by field-lww capability. */
  async pullOfflineProjections(ownerUserId: string): Promise<unknown[]> {
    const client = await this.supabase.clientAsync();
    if (client == null) return [];
    if (Date.now() >= this.nextProjectionV2ProbeAt) {
      const current = await client.rpc('sync_pull_offline_projections_v2');
      if (!current.error) return Array.isArray(current.data) ? current.data : [];
      if (!this.isMissingRpcError(current.error)) throw current.error;
      this.nextProjectionV2ProbeAt = Date.now() + SyncRpcClientService.PROTOCOL_PROBE_RETRY_COOLDOWN_MS;
    }
    // Legacy rows omit owner identity, so pin this request to the verified session.
    const sessionResult = await client.auth.getSession();
    if (sessionResult.error) throw sessionResult.error;
    const session = sessionResult.data.session;
    if (!session?.access_token || session.user.id !== ownerUserId) {
      throw new Error('Offline projection request owner changed');
    }
    const { data, error } = await client.rpc('sync_pull_offline_projections' as never)
      .setHeader('Authorization', `Bearer ${session.access_token}`);
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  }

  /** Additive command-envelope ingest. The server keeps this shadow-only until capabilities are explicitly enabled. */
  async applyOfflineCommand(params: {
    operationId: string;
    command: Record<string, unknown>;
  }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_apply_offline_command', {
      ...params.command,
      operationId: params.operationId,
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      ...this.buildAuditFields(),
    });
  }

  /** Owner-scoped readback; accepted-shadow alone is never treated as a domain ACK. */
  async getOfflineCommandStatus(params: { operationId: string }): Promise<SyncRpcResult> {
    return this.invokeRpc('sync_get_offline_command_status', {
      operation_id: params.operationId,
      protocol_version: this.clientProtocolVersion(),
      ...this.buildAuditFields(),
    });
  }

  /**
   * Owner-pinned acquire for the attachment-restore durable hold.
   *
   * Authorization is resolved once from the shared client, cross-checked against the
   * caller's owner, and pinned onto this single PostgREST request. isCurrent is
   * evaluated before any dispatch, after client resolution, and after the session
   * read; a failed check dispatches nothing.
   */
  async acquireAttachmentRestoreHoldPinned(params: PinnedAttachmentRestoreHoldParams): Promise<unknown> {
    return await this.invokePinnedHoldRpc('acquire', params);
  }

  /** Owner-pinned bounded page read for the attachment-restore durable hold. */
  async readAttachmentRestoreHoldPinned(params: PinnedAttachmentRestoreHoldParams): Promise<unknown> {
    return await this.invokePinnedHoldRpc('read', params);
  }

  /**
   * Owner-pinned digest-CAS release for the attachment-restore durable hold.
   * The server verifies the exact cumulative hold-set digest; the client never
   * re-derives or relaxes it. A failed fence check dispatches nothing.
   */
  async releaseAttachmentRestoreHoldPinned(params: PinnedAttachmentRestoreHoldReleaseParams): Promise<unknown> {
    const dispatch = () => {
      if (!params.isCurrent()) throw new Error('attachment restore hold identity changed');
    };
    dispatch();
    const client = await this.supabase.clientAsync();
    dispatch();
    if (!client) throw new Error('supabase unavailable');
    const session = await this.readPinnedHoldSession(client, params.ownerUserId);
    dispatch();
    const builder = client.rpc('release_attachment_restore_hold', {
      p_owner_id: params.ownerUserId,
      p_restore_run_id: params.runId,
      p_expected_digest: params.expectedDigest,
      p_mode: params.mode,
    });
    const { data, error } = await builder.setHeader('Authorization', 'Bearer ' + session.access_token);
    dispatch();
    if (error) throw error;
    return data;
  }

  private async invokePinnedHoldRpc(
    kind: 'acquire' | 'read',
    params: PinnedAttachmentRestoreHoldParams,
  ): Promise<unknown> {
    const dispatch = () => {
      if (!params.isCurrent()) throw new Error('attachment restore hold identity changed');
    };
    dispatch();
    if (kind === 'acquire') return await this.callPinnedHoldAcquire(params, dispatch);
    return await this.callPinnedHoldRead(params, dispatch);
  }

  private async readPinnedHoldSession(
    client: SupabaseClient<Database>,
    ownerUserId: string,
  ): Promise<{ access_token: string; user: { id: string } }> {
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    const session = data.session;
    if (!session?.access_token || !session.user?.id) {
      throw new Error('attachment restore hold session unavailable');
    }
    if (session.user.id !== ownerUserId) {
      throw new Error('attachment restore hold owner mismatch');
    }
    return { access_token: session.access_token, user: { id: session.user.id } };
  }

  private async callPinnedHoldAcquire(
    params: PinnedAttachmentRestoreHoldParams,
    dispatch: () => void,
  ): Promise<unknown> {
    const client = await this.supabase.clientAsync();
    dispatch();
    if (!client) throw new Error('supabase unavailable');
    const session = await this.readPinnedHoldSession(client, params.ownerUserId);
    dispatch();
    const builder = client.rpc('acquire_attachment_restore_hold', {
      p_owner_id: params.ownerUserId,
      p_restore_run_id: params.runId,
      p_tasks: params.tasks as never,
    });
    const { data, error } = await builder.setHeader('Authorization', 'Bearer ' + session.access_token);
    dispatch();
    if (error) throw error;
    return data;
  }

  private async callPinnedHoldRead(
    params: PinnedAttachmentRestoreHoldParams,
    dispatch: () => void,
  ): Promise<unknown> {
    const client = await this.supabase.clientAsync();
    dispatch();
    if (!client) throw new Error('supabase unavailable');
    const session = await this.readPinnedHoldSession(client, params.ownerUserId);
    dispatch();
    const builder = client.rpc('read_attachment_restore_hold', {
      p_owner_id: params.ownerUserId,
      p_restore_run_id: params.runId,
      p_page_size: params.pageSize,
      p_cursor: params.cursor,
    });
    const { data, error } = await builder.setHeader('Authorization', 'Bearer ' + session.access_token);
    dispatch();
    if (error) throw error;
    return data;
  }

  /** Owner-scoped connection identity capability; read-only and side-effect free. */
  async readConnectionIdentityCapability(): Promise<ConnectionIdentityCapabilitySnapshot> {
    const client = await this.supabase.clientAsync();
    if (client == null) {
      return { mode: 'legacy', floor: 1, v2WriteAllowed: false };
    }
    const { data, error } = await client.rpc('get_connection_identity_capability' as never);
    if (error) throw error;
    const raw = Array.isArray(data) ? data[0] : data;
    if (!raw || typeof raw !== 'object') {
      return { mode: 'legacy', floor: 1, v2WriteAllowed: false };
    }
    const row = raw as { mode?: unknown; floor?: unknown; v2_write_allowed?: unknown };
    const mode = row.mode === 'dual' || row.mode === 'hard' ? row.mode : 'legacy';
    const floor = row.floor === 2 ? 2 : 1;
    return {
      mode,
      floor,
      v2WriteAllowed: row.v2_write_allowed === true && mode !== 'legacy',
    };
  }
  private async invokeRpc(
    name: SyncRpcName,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    isCurrent?: () => boolean,
  ): Promise<SyncRpcResult> {
    assertSyncOperationId(payload['operation_id']);
    if (!isSyncRpcName(name)) {
      this.logger.error('sync_rpc_name_rejected', { name });
      throw new Error(`unsupported sync RPC name: ${name}`);
    }
    if (isCurrent && !isCurrent()) return this.replayFenceStaleResult();
    const client = await this.supabase.clientAsync();
    if (isCurrent && !isCurrent()) return this.replayFenceStaleResult();
    if (client == null) {
      return {
        status: 'unauthorized',
        reason: 'supabase_client_unavailable',
        raw: null,
      };
    }
    if (isCurrent && !isCurrent()) return this.replayFenceStaleResult();
    const rpcBuilder = client.rpc(name as never, { payload } as never);
    if (signal && typeof (rpcBuilder as { abortSignal?: unknown }).abortSignal !== 'function') {
      throw new Error(`${name} RPC builder does not support abortSignal`);
    }
    const abortableBuilder = signal
      ? (rpcBuilder as unknown as { abortSignal: (signal: AbortSignal) => typeof rpcBuilder }).abortSignal(signal)
      : rpcBuilder;
    const { data, error } = await abortableBuilder;
    if (isCurrent && !isCurrent()) return this.replayFenceStaleResult();
    if (error) {
      // 网络/服务端错误：保持原始错误向上抛，调用方走 RetryQueue 路径。
      throw error;
    }
    return this.parseRpcResult(data);
  }

  private replayFenceStaleResult(): SyncRpcResult {
    return {
      status: 'unauthorized',
      reason: 'replay_fence_stale',
      raw: null,
    };
  }

  private parseRpcResult(raw: unknown): SyncRpcResult {
    const obj = (raw && typeof raw === 'object') ? (raw as Record<string, unknown>) : {};
    const status = this.parseStatus(obj['status']);
    const result: SyncRpcResult = { status, raw, ...this.parseRpcDiagnostics(obj) };
    if (typeof obj['reason'] === 'string') result.reason = obj['reason'] as string;
    if (typeof obj['remote_updated_at'] === 'string') result.remoteUpdatedAt = obj['remote_updated_at'] as string;
    if (typeof obj['updated_at'] === 'string') result.serverUpdatedAt = obj['updated_at'] as string;
    if (typeof obj['minProtocolVersion'] === 'number') result.minProtocolVersion = obj['minProtocolVersion'] as number;
    if (typeof obj['stale_payload'] === 'boolean') result.stalePayload = obj['stale_payload'] as boolean;
    if (typeof obj['focus_revision_committed'] === 'boolean') result.focusRevisionCommitted = obj['focus_revision_committed'] as boolean;
    if (typeof obj['projectionApplied'] === 'boolean') result.projectionApplied = obj['projectionApplied'];
    else if (typeof obj['projection_applied'] === 'boolean') result.projectionApplied = obj['projection_applied'];
    const domainApplyStatus = obj['domainApplyStatus'] ?? obj['domain_apply_status'];
    if (typeof domainApplyStatus === 'string') result.domainApplyStatus = domainApplyStatus;
    if (Object.prototype.hasOwnProperty.call(obj, 'domainApplyResult')) result.domainApplyResult = obj['domainApplyResult'];
    else if (Object.prototype.hasOwnProperty.call(obj, 'domain_apply_result')) result.domainApplyResult = obj['domain_apply_result'];
    const appliedToDomainTables = obj['appliedToDomainTables'] ?? obj['applied_to_domain_tables'];
    if (typeof appliedToDomainTables === 'boolean') result.appliedToDomainTables = appliedToDomainTables;
    if (typeof obj['task_id'] === 'string') result.entityId = obj['task_id'] as string;
    else if (typeof obj['connection_id'] === 'string') result.entityId = obj['connection_id'] as string;
    else if (typeof obj['entry_id'] === 'string') result.entityId = obj['entry_id'] as string;
    else if (typeof obj['project_id'] === 'string') result.entityId = obj['project_id'] as string;
    else if (typeof obj['user_id'] === 'string') result.entityId = obj['user_id'] as string;
    else if (typeof obj['focus_session_id'] === 'string') result.entityId = obj['focus_session_id'] as string;
    else if (typeof obj['routine_task_id'] === 'string') result.entityId = obj['routine_task_id'] as string;
    else if (typeof obj['routine_completion_id'] === 'string') result.entityId = obj['routine_completion_id'] as string;
    if (typeof obj['deleted_count'] === 'number') result.affectedCount = obj['deleted_count'] as number;
    if (Array.isArray(obj['attachment_paths'])) {
      result.attachmentPaths = obj['attachment_paths'].filter((value): value is string => typeof value === 'string');
    }
    if (Array.isArray(obj['skipped_ids'])) {
      result.skippedIds = obj['skipped_ids'].filter((value): value is string => typeof value === 'string');
    }
    return result;
  }

  private parseRpcDiagnostics(obj: Record<string, unknown>): Partial<SyncRpcResult> {
    const diagnostics: Partial<SyncRpcResult> = {};
    if (typeof obj['decision'] === 'string') diagnostics.decision = obj['decision'];
    if (typeof obj['operation_id'] === 'string' || obj['operation_id'] === null) diagnostics.operationId = obj['operation_id'];
    if (Array.isArray(obj['changed_fields'])) {
      diagnostics.changedFields = obj['changed_fields'].filter((value): value is string => typeof value === 'string');
    }
    if (typeof obj['quarantine_id'] === 'string' || obj['quarantine_id'] === null) diagnostics.quarantineId = obj['quarantine_id'];
    if (typeof obj['audit_id'] === 'string' || obj['audit_id'] === null) diagnostics.auditId = obj['audit_id'];
    if (typeof obj['origin_unverified'] === 'boolean') diagnostics.originUnverified = obj['origin_unverified'];
    if (typeof obj['payload_digest'] === 'string' || obj['payload_digest'] === null) diagnostics.payloadDigest = obj['payload_digest'];
    if (typeof obj['existing_payload_digest'] === 'string' || obj['existing_payload_digest'] === null) diagnostics.existingPayloadDigest = obj['existing_payload_digest'];
    if (typeof obj['replay_payload_digest'] === 'string' || obj['replay_payload_digest'] === null) diagnostics.replayPayloadDigest = obj['replay_payload_digest'];
    return diagnostics;
  }

  private parseStatus(raw: unknown): SyncRpcStatus {
    const known: SyncRpcStatus[] = [
      'ok',
      'applied',
      'idempotent-replay',
      'remote-newer',
      'deleted-remote-newer',
      'client-version-rejected',
      'tombstoned',
      'quarantined',
      'accepted-shadow',
      'rejected',
      'unauthorized',
      'reconciliation-pending',
    ];
    if (typeof raw === 'string' && (known as string[]).includes(raw)) {
      return raw as SyncRpcStatus;
    }
    return 'unauthorized';
  }

  private parseProtocolInfo(raw: unknown): SyncProtocolInfo | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const min = obj['minProtocolVersion'];
    const epoch = obj['deploymentEpoch'] ?? 0;
    if (typeof min !== 'number' || !Number.isSafeInteger(min) || min < 1
      || typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return null;
    const rawCapabilities = obj['capabilities'] ?? obj['supportedCapabilities'];
    const capabilities = Array.isArray(rawCapabilities)
      ? rawCapabilities.filter((value): value is string => typeof value === 'string')
      : undefined;
    return {
      minProtocolVersion: min,
      deploymentEpoch: epoch,
      ...(capabilities === undefined ? {} : { capabilities }),
    };
  }

  /** Compare the complete persisted write surface, never the UI's task diff.
   * Only clocks/version counters are excluded; identity, deletion and every
   * serialized business field must agree with a fresh owner-scoped cloud read.
   */
  matchesProjectWriteState(selected: Project, remote: Project, ownerId: string, deleteIds: string[]): boolean {
    if (selected.id !== remote.id || selected.deletedAt || remote.deletedAt
      || !Number.isFinite(Date.parse(remote.updatedAt ?? ''))) return false;
    const equal = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => {
      const strip = (row: Record<string, unknown>) => Object.fromEntries(
        Object.entries(row).filter(([key]) => key !== 'updated_at' && key !== 'version'));
      return canonicalizePersistedValue(strip(a)) === canonicalizePersistedValue(strip(b));
    };
    if (!equal(this.serializeProject(selected, ownerId), this.serializeProject(remote, ownerId))) return false;
    if (selected.tasks.some(task => typeof task.content !== 'string')
      || remote.tasks.some(task => typeof task.content !== 'string')) return false;
    const deleted = new Set(deleteIds);
    if (selected.tasks.some(task => deleted.has(task.id))
      || deleteIds.some(id => !remote.tasks.some(task => task.id === id && !!task.deletedAt))) return false;
    const sameEntities = <T extends { id: string; updatedAt?: string }>(
      left: T[], right: T[], serialize: (value: T) => Record<string, unknown>,
    ): boolean => {
      const rows = new Map(right.map(item => [item.id, item]));
      return left.length === right.length && rows.size === right.length
        && new Set(left.map(item => item.id)).size === left.length
        && left.every(item => {
          const current = rows.get(item.id);
          return !!current && Number.isFinite(Date.parse(current.updatedAt ?? ''))
            && equal(serialize(item), serialize(current));
        });
    };
    return sameEntities(selected.tasks, remote.tasks.filter(task => !deleted.has(task.id)),
      task => this.serializeTask(task, selected.id))
      && sameEntities(selected.connections, remote.connections,
        connection => this.serializeConnection(connection, selected.id));
  }

  private serializeTask(task: Task, projectId?: string, writeIntent?: TaskWriteIntent): Record<string, unknown> {
    // 仅传递服务端关心的字段，避免泄漏额外内部状态。
    const taskWithProject = task as Task & { projectId?: string; updatedAt?: string | null };
    const serialized: Record<string, unknown> = {
      ...this.serializeTaskIdentity(task, taskWithProject, projectId),
      ...this.serializeTaskStructure(task),
      ...this.serializeTaskPlanning(task),
      ...this.serializeTaskLifecycle(task, taskWithProject),
      ...this.serializeTaskCollections(task),
    };
    if (writeIntent) {
      serialized['write_intent'] = writeIntent;
      serialized['writeIntent'] = writeIntent;
    }
    return serialized;
  }

  private serializeTaskIdentity(
    task: Task,
    taskWithProject: Task & { projectId?: string },
    projectId?: string,
  ): Record<string, unknown> {
    return {
      id: task.id,
      project_id: projectId ?? taskWithProject.projectId,
      title: task.title,
      ...(task.content === undefined ? {} : { content: task.content }),
    };
  }

  private serializeTaskStructure(task: Task): Record<string, unknown> {
    return {
      stage: task.stage ?? null,
      parent_id: task.parentId ?? null,
      parentId: task.parentId ?? null,
      order: task.order ?? 0,
      rank: task.rank ?? 10000,
      status: task.status ?? 'active',
      x: (task as unknown as { x?: number }).x ?? null,
      y: (task as unknown as { y?: number }).y ?? null,
      short_id: task.shortId ?? null,
      shortId: task.shortId ?? null,
    };
  }

  private serializeTaskPlanning(task: Task): Record<string, unknown> {
    return {
      priority: task.priority ?? null,
      due_date: task.dueDate ?? null,
      dueDate: task.dueDate ?? null,
      expected_minutes: task.expected_minutes ?? null,
      expectedMinutes: task.expected_minutes ?? null,
      cognitive_load: task.cognitive_load ?? null,
      cognitiveLoad: task.cognitive_load ?? null,
      wait_minutes: task.wait_minutes ?? null,
      waitMinutes: task.wait_minutes ?? null,
    };
  }

  private serializeTaskLifecycle(
    task: Task,
    taskWithProject: Task & { updatedAt?: string | null },
  ): Record<string, unknown> {
    return {
      completed_at: task.completedAt ?? null,
      completedAt: task.completedAt ?? null,
      updated_at: taskWithProject.updatedAt ?? null,
      deleted_at: task.deletedAt ?? null,
      deletedAt: task.deletedAt ?? null,
    };
  }

  private serializeTaskCollections(task: Task): Record<string, unknown> {
    return {
      tags: task.tags ?? [],
      attachments: task.attachments ?? [],
      parking_meta: task.parkingMeta ?? null,
      parkingMeta: task.parkingMeta ?? null,
      attention_meta: task.attentionMeta ?? null,
      attentionMeta: task.attentionMeta ?? null,
    };
  }

  private serializeConnection(conn: Connection, projectId?: string): Record<string, unknown> {
    const aliased = conn as Connection & {
      projectId?: string;
      sourceId?: string;
      targetId?: string;
      from?: string;
      to?: string;
      updatedAt?: string | null;
    };
    return {
      id: conn.id,
      project_id: projectId ?? aliased.projectId,
      source_id: aliased.sourceId ?? conn.source ?? aliased.from,
      target_id: aliased.targetId ?? conn.target ?? aliased.to,
      title: conn.title ?? null,
      description: conn.description ?? null,
      updated_at: aliased.updatedAt ?? null,
      deleted_at: conn.deletedAt ?? null,
      ...(conn.identityVersion === undefined ? {} : { identity_version: conn.identityVersion }),
      ...(conn.relationKind === undefined ? {} : { relation_kind: conn.relationKind }),
    };
  }

  private serializeBlackboxEntry(entry: BlackBoxEntry): Record<string, unknown> {
    const content = (entry as unknown as { content?: unknown }).content;
    if (typeof content !== 'string') {
      throw new Error('BlackBox entry content is missing');
    }

    return {
      id: entry.id,
      project_id: entry.projectId,
      user_id: entry.userId,
      content,
      date: entry.date,
      created_at: (entry as unknown as { createdAt?: string }).createdAt ?? null,
      updated_at: entry.updatedAt,
      completed_at: entry.completedAt ?? null,
      completedAt: entry.completedAt ?? null,
      is_read: entry.isRead,
      is_completed: entry.isCompleted,
      is_archived: entry.isArchived,
      snooze_until: entry.snoozeUntil ?? null,
      snooze_count: entry.snoozeCount ?? 0,
      deleted_at: (entry as unknown as { deletedAt?: string }).deletedAt ?? null,
      focus_meta: entry.focusMeta ?? null,
    };
  }

  private serializeProject(project: Project, ownerId: string): Record<string, unknown> {
    const projectWithTimestamp = project as Project & { updatedAt?: string | null };
    return {
      id: project.id,
      owner_id: ownerId,
      title: project.name,
      description: project.description ?? null,
      version: project.version ?? 1,
      migrated_to_v2: true,
      updated_at: projectWithTimestamp.updatedAt ?? null,
      deleted_at: project.deletedAt ?? null,
    };
  }

  private serializeUserPreferences(preferences: Partial<UserPreferences>): Record<string, unknown> {
    const serialized: Record<string, unknown> = {};
    if (preferences.theme !== undefined) serialized['theme'] = preferences.theme;
    if (preferences.layoutDirection !== undefined) serialized['layout_direction'] = preferences.layoutDirection;
    if (preferences.floatingWindowPref !== undefined) serialized['floating_window_pref'] = preferences.floatingWindowPref;
    if (preferences.colorMode !== undefined) serialized['color_mode'] = preferences.colorMode;
    if (preferences.autoResolveConflicts !== undefined) serialized['auto_resolve_conflicts'] = preferences.autoResolveConflicts;
    if (preferences.localBackupEnabled !== undefined) serialized['local_backup_enabled'] = preferences.localBackupEnabled;
    if (preferences.localBackupIntervalMs !== undefined) serialized['local_backup_interval_ms'] = preferences.localBackupIntervalMs;
    if (preferences.lastBackupProofAt !== undefined) serialized['last_backup_proof_at'] = preferences.lastBackupProofAt;
    if (preferences.focusPreferences !== undefined) serialized['focus_preferences'] = preferences.focusPreferences;
    return serialized;
  }

  private serializeFocusSession(record: FocusSessionRecord): Record<string, unknown> {
    let snapshot = record.snapshot;
    if (snapshot?.session && Object.hasOwn(snapshot.session, 'focusSessionBaseUpdatedAt')) {
      const session = { ...snapshot.session };
      delete session.focusSessionBaseUpdatedAt;
      snapshot = { ...snapshot, session };
    }
    return {
      id: record.id,
      user_id: record.userId,
      started_at: record.startedAt,
      ended_at: record.endedAt,
      session_state: snapshot,
      updated_at: record.updatedAt,
    };
  }

  private serializeRoutineTask(task: RoutineTask): Record<string, unknown> {
    return {
      id: task.routineId,
      title: task.title,
      max_times_per_day: task.maxTimesPerDay,
      is_enabled: task.isEnabled,
      updated_at: task.updatedAt ?? null,
    };
  }

  private serializeRoutineCompletion(mutation: RoutineCompletionMutation): Record<string, unknown> {
    return {
      id: mutation.completionId,
      routine_id: mutation.routineId,
      date_key: mutation.dateKey,
    };
  }

  private buildAuditFields(): Record<string, unknown> {
    const env = environment as unknown as SyncRpcEnvironmentSlice;
    return {
      client_git_sha: env.sentryRelease ?? null,
      client_origin: env.canonicalOrigin ?? (typeof location !== 'undefined' ? location.origin : null),
      deployment_epoch: typeof env.deploymentEpoch === 'number' ? env.deploymentEpoch : 0,
      deployment_target: env.deploymentTarget ?? null,
    };
  }

  private readFeatureFlag(): boolean {
    const env = environment as unknown as SyncRpcEnvironmentSlice;
    return env.syncRpcEnabled === true;
  }

  private readClientProtocolVersion(): number {
    const env = environment as unknown as SyncRpcEnvironmentSlice;
    const v = env.syncProtocolVersion;
    if (typeof v === 'number' && v > 0) return v;
    return 1;
  }

  private readDeploymentEpoch(): number {
    const env = environment as unknown as SyncRpcEnvironmentSlice;
    const value = env.deploymentEpoch;
    if (typeof value === 'number' && value >= 0) return value;
    return 0;
  }
}
