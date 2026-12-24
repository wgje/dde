import { inject } from '@angular/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Task } from '../../../../models';
import type { TaskTombstoneRow } from '../../../../models/supabase-auxiliary-types';
import type { TaskRow } from '../../../../models/supabase-types';
import { ClockSyncService } from '../../../../services/clock-sync.service';
import { DataSafetyWriteAuditService } from '../../../../services/data-safety-write-audit.service';
import { LoggerService } from '../../../../services/logger.service';
import { RequestThrottleService } from '../../../../services/request-throttle.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import {
  SyncRpcClientService,
  type SyncRpcResult,
  type TaskWriteIntent,
} from '../../../../services/sync-rpc-client.service';
import { SupabaseClientService } from '../../../../services/supabase-client.service';
import { PermanentFailureError } from '../../../../utils/permanent-failure-error';
import { createRetryDeferredError, isRetryDeferredError } from '../../../../utils/retry-deferred-error';
import {
  createBrowserNetworkSuspendedError,
  isBrowserNetworkSuspendedWindow,
} from '../../../../utils/browser-network-suspension';
import { createSyncOperationId } from '../../../../utils/sync-operation-id';
import {
  classifySupabaseClientFailure,
  type EnhancedError,
  supabaseErrorToError,
} from '../../../../utils/supabase-error';
import { TaskStore } from '../../state/stores';
import { createProjectTaskDeleteOperationId } from '../../../../services/project-operation-child-operation-id';
import { ProjectDataService } from './project-data.service';
import { RetryQueueService, type RetryQueueLastFailure } from './retry-queue.service';
import { SessionManagerService } from './session-manager.service';
import { SyncOperationHelperService } from './sync-operation-helper.service';
import { SyncStateService } from './sync-state.service';
import { TombstoneService } from './tombstone.service';
import {
  isSyncResponseVersionCurrent,
  type SyncResponseVersionSnapshot,
} from './sync-response-version-guard';
import { TaskSyncPositionSnapshotController } from './task-sync-position-snapshot.controller';
import {
  MISSING_TASK_TIMESTAMP_REASON,
  type TaskConflictErrorContext,
  createClockUncertainError as createClockUncertainErrorPure,
  createMissingTaskTimestampConflictError as createMissingTaskTimestampConflictErrorPure,
  createRemoteNewerConflictError as createRemoteNewerConflictErrorPure,
  isMissingTaskTimestampRejection as isMissingTaskTimestampRejectionPure,
} from './task-sync-conflict-errors';
import type { RetryTaskDeleteData } from './retry-queue.types';
import { buildActionQueuePayloadSignature } from '../../../../services/action-queue-identity.helpers';
import type { RemoteTaskFreshness, TaskActionQueueReplayFence, TaskActionQueueReplayInput,
  TaskActionQueueReplayResult, TaskPushRequest } from './task-sync-operations.types';
import { loadRemoteTaskWriteSnapshot } from './task-sync-push-write-snapshot.helpers';
import type { SyncReconciliationDiagnostics } from '../../../../utils/sync-reconciliation-diagnostics';
import { captureSyncReconciliationPending } from '../../../../services/sync-reconciliation-telemetry';

const STALE_ATTACHMENT_CHANGED_FIELDS: ReadonlySet<string> = new Set([
  'title', 'content', 'stage', 'parent_id', 'order', 'rank', 'status', 'x', 'y',
  'short_id', 'priority', 'due_date', 'expected_minutes', 'cognitive_load',
  'wait_minutes', 'tags', 'completed_at', 'parking_meta', 'attention_meta', 'attachments',
]);
const durableTaskAuditFailures = new WeakSet<TaskPushRequest>();

export interface TaskRpcReconciliationComparison {
  localRow: Record<string, unknown>;
  remoteRow: Record<string, unknown>;
  differingFields: string[];
  ignoredDifferingFields?: string[];
}

export interface TaskRpcReconciliationEvidence {
  ownerUserId: string;
  taskId: string;
  projectId: string;
  operationId: string;
  remoteUpdatedAt: string | null;
  reason: string;
  authoritativeSource: string;
  originalResponsePresent: boolean;
  receipt: { present: boolean };
  proof: Record<string, boolean>;
  fieldCoverage: {
    mode: string;
    complete: boolean;
    fields: string[];
  };
  comparison?: TaskRpcReconciliationComparison;
}

export interface TaskRpcReconciliationComparisonEvidence extends TaskRpcReconciliationEvidence {
  comparison: TaskRpcReconciliationComparison;
}

export type TaskWriteReceiptClassification = 'exact' | 'missing' | 'invalid';

export interface TaskRpcReconciliationProofInput {
  client: SupabaseClient;
  task: Task;
  projectId: string;
  ownerUserId: string;
  operationId: string;
  originalResponsePresent: boolean;
  receiptPresent: boolean;
  reason: string;
  responseUpdatedAt?: string | null;
  baselineUpdatedAt?: string | null;
  requireStrictlyNewerThanBaseline?: boolean;
  allowMatchingOlderStructuralState?: boolean;
  writeIntent?: TaskWriteIntent;
  isStillCurrent?: () => boolean;
}

export type TaskRpcReconciliationProofOutcome =
  | { status: 'proven' | 'converged'; evidence: TaskRpcReconciliationEvidence }
  | { status: 'different'; evidence: TaskRpcReconciliationComparisonEvidence }
  | { status: 'deleted'; evidence: TaskRpcReconciliationComparisonEvidence }
  | { status: 'absent' }
  | { status: 'tombstoned'; tombstone: TaskTombstoneRow }
  | { status: 'unknown'; diagnostics?: SyncReconciliationDiagnostics };

export type TaskStaleReconciliationOutcome =
  | { status: 'reconciled' }
  | { status: 'conflict'; evidence: TaskRpcReconciliationComparisonEvidence }
  | { status: 'tombstoned'; tombstone: TaskTombstoneRow }
  | { status: 'unknown'; diagnostics?: SyncReconciliationDiagnostics };

export abstract class TaskSyncOperationsBase {

  protected readonly sentryLazyLoader = inject(SentryLazyLoaderService);
  protected readonly supabase = inject(SupabaseClientService);
  protected readonly loggerService = inject(LoggerService);
  protected readonly logger = this.loggerService.category('TaskSyncOps');
  protected readonly throttle = inject(RequestThrottleService);
  protected readonly clockSync = inject(ClockSyncService);
  protected readonly syncOpHelper = inject(SyncOperationHelperService);
  protected readonly sessionManager = inject(SessionManagerService);
  protected readonly tombstoneService = inject(TombstoneService);
  protected readonly projectDataService = inject(ProjectDataService);
  protected readonly retryQueueService = inject(RetryQueueService);
  protected readonly syncStateService = inject(SyncStateService);
  protected readonly taskStore = inject(TaskStore, { optional: true });
  protected readonly syncRpcClient = inject(SyncRpcClientService, { optional: true });
  protected readonly dataSafetyWriteAudit = new DataSafetyWriteAuditService();
  private readonly taskPositionSnapshotController = new TaskSyncPositionSnapshotController({
    taskStore: this.taskStore,
    logDebug: (message, context) => this.logger.debug(message, context),
  });

  /**
   * 安全添加到重试队列（含会话和数据有效性检查）
   * 替代之前的 setCallbacks 回调模式，直接使用注入的服务
   */
  protected async safeAddToRetryQueue(
    type: 'task' | 'project' | 'connection',
    operation: 'upsert' | 'delete',
    data: Task | RetryTaskDeleteData,
    projectId?: string,
    sourceUserId?: string,
    allowWhenSessionExpired = false,
    writeIntent?: TaskWriteIntent,
    operationId?: string,
    lastFailure?: RetryQueueLastFailure,
  ): Promise<boolean> {
    if (this.syncStateService.isSessionExpired() && !allowWhenSessionExpired) return false;
    if (!data?.id) {
      this.logger.warn('safeAddToRetryQueue: 跳过无效数据（缺少 id）', { type, operation });
      return false;
    }
    if ((type === 'task' || type === 'connection') && !projectId) {
      this.logger.warn('safeAddToRetryQueue: 跳过无效数据（缺少 projectId）', { type, operation, id: data.id });
      return false;
    }
    const addArgs = [
      type,
      operation,
      data,
      projectId,
      sourceUserId,
      undefined,
      writeIntent,
      undefined,
      operationId,
    ] as const;
    const enqueued = lastFailure === undefined
      ? await this.retryQueueService.addDurably(...addArgs)
      : await this.retryQueueService.addDurably(...addArgs, lastFailure);
    if (enqueued) {
      this.syncStateService.setPendingCount(this.retryQueueService.length);
    } else {
      this.syncStateService.setSyncError('同步队列已满，暂未写入重试队列');
    }
    return enqueued;
  }

  /** 获取 Supabase 客户端，离线返回 null */
  protected getSupabaseClient(): SupabaseClient | null {
    if (!this.supabase.isConfigured) {
      const failure = classifySupabaseClientFailure(false);
      this.logger.warn('无法获取 Supabase 客户端', failure);
      this.syncStateService.setSyncError(failure.message);
      return null;
    }
    try {
      return this.supabase.client();
    } catch (error) {
      const failure = classifySupabaseClientFailure(true, error);
      this.logger.warn('无法获取 Supabase 客户端', {
        category: failure.category,
        message: failure.message
      });
      this.syncStateService.setSyncError(failure.message);
      // eslint-disable-next-line no-restricted-syntax -- 调用方以 null 识别客户端不可用并走重试/降级路径
      return null;
    }
  }

  /** Sentry 异常捕获（自动清洗 PII） */
  protected captureExceptionWithContext(
    error: unknown,
    operation: string,
    extra?: Record<string, unknown>
  ): void {
    const sanitizedExtra: Record<string, unknown> = {};
    if (extra) {
      for (const [key, value] of Object.entries(extra)) {
        if (['title', 'content', 'description', 'name'].includes(key)) {
          continue;
        }
        sanitizedExtra[key] = value;
      }
    }

    this.sentryLazyLoader.captureException(error, {
      tags: { operation },
      extra: sanitizedExtra
    });
  }

  protected settleDeletedTaskDependencies(projectId: string, taskIds: string[]): void {
    const removedTaskIds = this.retryQueueService.removeByEntities('task', taskIds);
    const removedConnectionIds = this.retryQueueService.removeConnectionsReferencingTasks(projectId, taskIds);
    if (removedTaskIds.length === 0 && removedConnectionIds.length === 0) {
      return;
    }

    this.logger.info('任务删除成功后已清理关联重试项', {
      projectId,
      taskCount: taskIds.length,
      removedTaskRetryCount: removedTaskIds.length,
      removedConnectionCount: removedConnectionIds.length,
    });
  }

  protected addLocalTombstones(
    projectId: string,
    taskIds: string[],
    timestampsByTaskId?: Record<string, string | number | null | undefined>,
  ): void {
    this.tombstoneService.addLocalTombstones(projectId, taskIds, timestampsByTaskId);
    this.logger.debug('添加本地 tombstones', { projectId, count: taskIds.length });
  }

  protected normalizeLocalTaskUpdatedAt(
    task: Task,
    projectId: string,
    serverUpdatedAt: string | null | undefined,
    requestVersion: SyncResponseVersionSnapshot,
  ): void {
    if (!serverUpdatedAt) {
      return;
    }

    const currentTask = this.taskStore?.getTask(task.id);
    const currentEntities = currentTask ? [task, currentTask] : [task];
    if (!isSyncResponseVersionCurrent(requestVersion, currentEntities)) {
      this.logger.debug('跳过旧 task 成功响应的 updatedAt 回写', {
        taskId: task.id,
        projectId,
        requestUpdatedAt: requestVersion.updatedAt,
        requestDeletedAt: requestVersion.deletedAt,
        taskUpdatedAt: task.updatedAt ?? null,
        currentUpdatedAt: currentTask?.updatedAt ?? null,
        serverUpdatedAt,
      });
      this.clockSync.recordServerTimestamp(serverUpdatedAt, task.id);
      return;
    }

    if (currentTask) {
      this.taskStore?.setTask({ ...currentTask, updatedAt: serverUpdatedAt }, projectId);
    }
    task.updatedAt = serverUpdatedAt;
    this.clockSync.recordServerTimestamp(serverUpdatedAt, task.id);
  }

  protected createRemoteNewerConflictError(
    taskId: string,
    projectId: string,
    remoteUpdatedAt: string | null,
    reason: 'remote-newer' | 'remote-tombstone',
    context?: TaskConflictErrorContext,
  ): EnhancedError {
    return createRemoteNewerConflictErrorPure(taskId, projectId, remoteUpdatedAt, reason, context);
  }

  protected createMissingTaskTimestampConflictError(
    taskId: string,
    projectId: string,
    remoteUpdatedAt: string | null,
  ): EnhancedError {
    return createMissingTaskTimestampConflictErrorPure(taskId, projectId, remoteUpdatedAt);
  }

  protected isMissingTaskTimestampRejection(result: SyncRpcResult): boolean {
    return isMissingTaskTimestampRejectionPure(result);
  }

  protected throwMissingTaskTimestampPermanentFailure(
    task: Task,
    projectId: string,
    result: SyncRpcResult,
  ): never {
    this.logger.info('pushTask: 丢弃缺少 updatedAt 的旧任务写入，等待远端权威数据覆盖', {
      taskId: task.id,
      projectId,
      remoteUpdatedAt: result.remoteUpdatedAt,
      reason: result.reason,
    });

    throw new PermanentFailureError(
      'Task missing local updatedAt rejected by sync RPC',
      this.createMissingTaskTimestampConflictError(task.id, projectId, result.remoteUpdatedAt ?? null),
      {
        operation: 'pushTask',
        taskId: task.id,
        projectId,
        reason: MISSING_TASK_TIMESTAMP_REASON,
        remoteUpdatedAt: result.remoteUpdatedAt ?? null,
      },
    );
  }

  protected async handleTaskSyncRpcResult(
    result: SyncRpcResult,
    task: Task,
    projectId: string,
    requestVersion: SyncResponseVersionSnapshot,
    fromRetryQueue: boolean,
    sourceUserId: string | undefined,
    writeIntent: TaskWriteIntent | undefined,
    operationId?: string,
    auditRequest?: TaskPushRequest,
    normalizeAppliedTaskUpdatedAt = true,
    requestTaskSnapshot?: Task,
  ): Promise<boolean> {
    if (result.status === 'applied' || result.status === 'idempotent-replay') {
      return this.handleAppliedTaskSyncRpcResult(
        result,
        task,
        projectId,
        requestVersion,
        normalizeAppliedTaskUpdatedAt,
      );
    }

    if (result.status === 'remote-newer') {
      return await this.handleRemoteNewerTaskSyncRpcResult(
        result,
        task,
        requestTaskSnapshot ?? task,
        projectId,
        requestVersion,
        sourceUserId,
        writeIntent,
        operationId,
        auditRequest,
      );
    }

    if (result.status === 'quarantined') {
      return this.handleQuarantinedTaskSyncRpcResult(result, task, projectId);
    }

    return await this.handleRejectedTaskSyncRpcResult(
      result,
      task,
      projectId,
      fromRetryQueue,
      sourceUserId,
      writeIntent,
      operationId,
      auditRequest,
    );
  }

  protected createTaskReplayFence(input: TaskActionQueueReplayInput): TaskActionQueueReplayFence {
    const durableTask = structuredClone(input.task);
    const { displayId: _displayId, ...persistedTask } = durableTask;
    const payloadSignature = buildActionQueuePayloadSignature({
      task: persistedTask,
      projectId: input.projectId,
      sourceUserId: input.sourceUserId,
      writeIntent: input.writeIntent,
    });
    let rejected = false;
    const isCurrent = (): boolean => {
      rejected ||= input.leaseSignal.aborted
        || !input.isFenceCurrent()
        || payloadSignature !== buildActionQueuePayloadSignature({
          task: persistedTask,
          projectId: input.projectId,
          sourceUserId: input.sourceUserId,
          writeIntent: input.writeIntent,
        });
      return !rejected;
    };
    return { ...input, task: durableTask, durableTask, payloadSignature, isCurrent };
  }

  protected classifyTaskReplayResult(
    result: SyncRpcResult,
    fence: TaskActionQueueReplayFence,
  ): TaskActionQueueReplayResult | null {
    if (!fence.isCurrent() || result.reason === 'replay_fence_stale') return { outcome: 'stale' };
    const exactReceipt = this.hasExactTaskReplayReceipt(result, fence);
    if (result.status === 'remote-newer') {
      if (!exactReceipt) return null;
      return {
        outcome: 'conflict',
        error: this.createRemoteNewerConflictError(
          fence.durableTask.id,
          fence.projectId,
          result.remoteUpdatedAt ?? null,
          'remote-newer',
          { operationId: result.operationId, localUpdatedAt: fence.durableTask.updatedAt ?? null, rpcReason: result.reason },
        ),
      };
    }
    return (result.status === 'applied' || result.status === 'idempotent-replay')
      && exactReceipt
      ? { outcome: 'applied' }
      : null;
  }

  protected async handoffTaskReplay(fence: TaskActionQueueReplayFence): Promise<TaskActionQueueReplayResult> {
    if (!fence.isCurrent()) return { outcome: 'stale' };
    const result = await this.retryQueueService.commitTaskReplay({
      actionId: fence.actionId,
      actionOperationId: fence.actionOperationId,
      task: fence.durableTask,
      projectId: fence.projectId,
      sourceUserId: fence.sourceUserId,
      writeIntent: fence.writeIntent,
      payloadSignature: fence.payloadSignature,
      leaseSignal: fence.leaseSignal,
      isFenceCurrent: fence.isCurrent,
    });
    if (!fence.isCurrent()) return { outcome: 'stale' };
    if (result.status === 'current' || result.status === 'committed') return { outcome: 'handoff' };
    return result.status === 'blocked'
      ? {
        outcome: 'blocked',
        reason: result.reason,
        ...(result.retryCandidates?.length ? { retryCandidates: result.retryCandidates } : {}),
      }
      : { outcome: 'deferred', reason: 'handoff-deferred' };
  }

  protected handleAppliedTaskSyncRpcResult(
    result: SyncRpcResult,
    task: Task,
    projectId: string,
    requestVersion: SyncResponseVersionSnapshot,
    normalizeUpdatedAt = true,
  ): boolean {
    if (normalizeUpdatedAt && result.serverUpdatedAt) {
      this.normalizeLocalTaskUpdatedAt(task, projectId, result.serverUpdatedAt, requestVersion);
    }
    this.logger.debug('pushTask: sync RPC 写入成功', {
      taskId: task.id,
      projectId,
      status: result.status,
    });
    return true;
  }

  protected async handleRejectedTaskSyncRpcResult(
    result: SyncRpcResult,
    task: Task,
    projectId: string,
    fromRetryQueue: boolean,
    sourceUserId: string | undefined,
    writeIntent: TaskWriteIntent | undefined,
    operationId?: string,
    auditRequest?: TaskPushRequest,
  ): Promise<boolean> {
    const message = result.status === 'client-version-rejected'
      ? '当前客户端同步协议已过期，请刷新后重试'
      : '同步写入被服务端拒绝，已保留本地变更等待重试';
    this.syncStateService.setSyncError(message);
    this.logger.warn('pushTask: sync RPC 拒绝写入', {
      taskId: task.id,
      projectId,
      status: result.status,
      reason: result.reason,
      minProtocolVersion: result.minProtocolVersion,
    });
    this.sentryLazyLoader.captureMessage('sync_rpc_task_rejected', {
      level: 'warning',
      tags: { operation: 'pushTask', entityType: 'task', status: result.status },
      extra: { taskId: task.id, projectId, reason: result.reason, minProtocolVersion: result.minProtocolVersion },
    });
    if (!fromRetryQueue) {
      const enteredRetryQueue = await this.safeAddToRetryQueue('task', 'upsert', task, projectId, sourceUserId, false, writeIntent, operationId);
      if (auditRequest) {
        this.markTaskRpcWriteAuditRetryQueued(auditRequest, enteredRetryQueue);
      }
    }
    return false;
  }

  protected beginTaskRpcWriteAudit(
    request: TaskPushRequest,
    operationId: string,
    result: SyncRpcResult,
    requestVersion: SyncResponseVersionSnapshot,
  ): void {
    request.dataSafetyRpcAudit = {
      operationId,
      result,
      localTimestamp: Date.now(),
      updatedAtBaseline: requestVersion.updatedAt,
      beforeVersion: requestVersion.updatedAt,
      enteredRetryQueue: false,
      retryCount: 0,
      lastSyncTimeBefore: this.syncStateService.syncState().lastSyncTime,
    };
    request.dataSafetyRpcAuditRecorded = false;
  }

  /**
   * There was no RPC response (transport rejection/throw). Preserve that absence
   * explicitly in the audit envelope; never synthesize a server receipt or IDs.
   */
  protected beginTaskReplayTransportAudit(
    request: TaskPushRequest,
    operationId: string,
    requestVersion: SyncResponseVersionSnapshot,
  ): void {
    if (request.dataSafetyRpcAudit) return;
    this.beginTaskRpcWriteAudit(
      request,
      operationId,
      {
        status: 'reconciliation-pending',
        reason: 'rpc_response_unavailable',
        raw: null,
      },
      requestVersion,
    );
  }

  protected markTaskRpcWriteAuditRetryQueued(request: TaskPushRequest, enteredRetryQueue: boolean): void {
    if (!request.dataSafetyRpcAudit) {
      return;
    }

    request.dataSafetyRpcAudit = {
      ...request.dataSafetyRpcAudit,
      enteredRetryQueue,
      retryCount: enteredRetryQueue ? 1 : 0,
    };
  }

  protected recordTaskRpcWriteAudit(request: TaskPushRequest): void {
    const audit = request.dataSafetyRpcAudit;
    if (!audit || request.dataSafetyRpcAuditRecorded) {
      return;
    }
    if (durableTaskAuditFailures.has(request)) {
      throw createRetryDeferredError(
        'Task reconciliation audit is not durable; retaining the original operation.',
      );
    }

    const requireDurable = (
      audit.result as SyncRpcResult & { reconciliation?: { status?: unknown } }
    ).reconciliation?.status === 'reconciled';
    const input = {
      ownerUserId: request.dataSafetyOwnerUserId ?? request.sourceUserId,
      operationId: audit.operationId,
      sourceUserId: request.sourceUserId,
      entityType: 'task',
      entityId: request.task.id,
      operation: 'upsert',
      writeIntent: request.writeIntent,
      localTimestamp: audit.localTimestamp,
      updatedAtBaseline: audit.updatedAtBaseline,
      beforeVersion: audit.beforeVersion,
      rpcResult: audit.result,
      enteredRetryQueue: audit.enteredRetryQueue,
      retryCount: audit.retryCount,
      lastSyncTimeBefore: audit.lastSyncTimeBefore,
      lastSyncTimeAfter: this.syncStateService.syncState().lastSyncTime,
    };

    try {
      if (requireDurable) {
        this.dataSafetyWriteAudit.recordWrite(input, { requireDurable: true });
      } else {
        this.dataSafetyWriteAudit.recordWrite(input);
      }
    } catch (error) {
      if (requireDurable && isRetryDeferredError(error)) {
        durableTaskAuditFailures.add(request);
      }
      throw error;
    }
    request.dataSafetyRpcAuditRecorded = true;
  }

  private async handleRemoteNewerTaskSyncRpcResult(
    result: SyncRpcResult,
    task: Task,
    requestTaskSnapshot: Task,
    projectId: string,
    requestVersion: SyncResponseVersionSnapshot,
    sourceUserId: string | undefined,
    writeIntent: TaskWriteIntent | undefined,
    operationId: string | undefined,
    auditRequest: TaskPushRequest | undefined,
  ): Promise<boolean> {
    if (this.isMissingTaskTimestampRejection(result)) {
      this.throwMissingTaskTimestampPermanentFailure(task, projectId, result);
    }
    if (this.isUnsupportedAttachmentStaleTaskPayload(result, writeIntent)) {
      throw createRetryDeferredError(
        'Task attachment stale payload reported unsupported fields; retaining the original operation.',
      );
    }

    const reconciliation = await this.reconcileStaleTaskPayloadNoop({
      result,
      task,
      requestTaskSnapshot,
      currentTask: this.taskStore?.getTask(task.id) ?? null,
      projectId,
      requestVersion,
      sourceUserId,
      ownerUserId: auditRequest?.dataSafetyOwnerUserId ?? auditRequest?.sourceUserId ?? sourceUserId,
      writeIntent,
      operationId,
      auditRequest,
    });
    if (reconciliation.status === 'reconciled') {
      return true;
    }
    if (reconciliation.status === 'unknown'
      && this.isStaleTaskPayloadRejection(result, writeIntent)) {
      const diagnostics = reconciliation.diagnostics
        ?? { version: 1 as const, phase: 'comparison' as const, reason: 'proof-inconclusive' as const };
      const audit = auditRequest?.dataSafetyRpcAudit;
      if (auditRequest && audit && !auditRequest.dataSafetyRpcAuditRecorded) {
        auditRequest.dataSafetyRpcAudit = { ...audit,
          result: { ...audit.result, reconciliation: { status: 'pending', diagnostics } } as SyncRpcResult };
      }
      captureSyncReconciliationPending(this.sentryLazyLoader, diagnostics);
      throw Object.assign(createRetryDeferredError(
        'Task stale payload reconciliation is inconclusive; retaining the original operation.',
      ), { details: { reason: 'task-proof-inconclusive', diagnostics } });
    }

    this.logger.warn('pushTask: sync RPC CAS 拒绝，远端版本更新', {
      taskId: task.id,
      projectId,
      remoteUpdatedAt: result.remoteUpdatedAt,
      reason: result.reason,
    });
    this.sentryLazyLoader.captureMessage('sync_rpc_task_remote_newer', {
      level: 'warning',
      tags: { operation: 'pushTask', entityType: 'task', status: result.status },
      extra: { taskId: task.id, projectId, remoteUpdatedAt: result.remoteUpdatedAt, reason: result.reason },
    });
    const conflictError = reconciliation.status === 'conflict'
      ? this.createTaskRpcReconciliationConflictError(
        task,
        projectId,
        result,
        reconciliation.evidence,
        operationId,
      )
      : this.createRemoteNewerConflictError(
        task.id,
        projectId,
        result.remoteUpdatedAt ?? null,
        'remote-newer',
        { operationId: result.operationId, localUpdatedAt: task.updatedAt ?? null, rpcReason: result.reason },
      );
    this.throwTaskSyncVersionConflict(conflictError, task, projectId);
  }

  protected hasExactTaskReplayReceipt(
    result: SyncRpcResult,
    fence: TaskActionQueueReplayFence,
  ): boolean {
    return this.classifyTaskWriteReceipt(
      result,
      fence.durableTask.id,
      fence.actionOperationId,
      fence.projectId,
    ) === 'exact';
  }

  protected hasExactTaskWriteReceipt(
    result: SyncRpcResult,
    taskId: string,
    operationId: string,
    projectId?: string,
  ): boolean {
    return this.classifyTaskWriteReceipt(result, taskId, operationId, projectId) === 'exact';
  }

  protected classifyTaskWriteReceipt(
    result: SyncRpcResult,
    taskId: string,
    operationId: string,
    projectId?: string,
  ): TaskWriteReceiptClassification {
    const raw = result.raw;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return 'invalid';
    }
    const record = raw as Record<string, unknown>;
    const taskFields = ['task_id', 'taskId', 'entity_id', 'entityId'] as const;
    const operationFields = ['operation_id', 'operationId'] as const;
    const projectFields = ['project_id', 'projectId'] as const;
    const hasRawReceiptField = [...taskFields, ...operationFields, ...projectFields]
      .some(key => record[key] !== undefined);
    const hasTopLevelReceiptField = result.entityId !== undefined || result.operationId !== undefined;

    if (!hasRawReceiptField && !hasTopLevelReceiptField) {
      return 'missing';
    }

    const taskReceiptMatches = taskFields.every(key => (
      record[key] === undefined || record[key] === taskId
    ));
    const operationReceiptMatches = operationFields.every(key => (
      record[key] === undefined || record[key] === operationId
    ));
    const projectReceiptMatches = projectFields.every(key => (
      record[key] === undefined || projectId === undefined || record[key] === projectId
    ));
    const exact = result.entityId === taskId
      && result.operationId === operationId
      && record['task_id'] === taskId
      && taskReceiptMatches
      && operationReceiptMatches
      && projectReceiptMatches;
    return exact ? 'exact' : 'invalid';
  }

  protected isStaleTaskPayloadResponse(result: SyncRpcResult): boolean {
    return result.status === 'remote-newer'
      && result.decision === 'rejected'
      && result.reason === 'stale_task_payload';
  }

  protected isStaleTaskPayloadRejection(result: SyncRpcResult, writeIntent?: TaskWriteIntent): boolean {
    return this.isStaleTaskPayloadResponse(result)
      && Array.isArray(result.changedFields)
      && (result.changedFields.length === 0
        || (writeIntent === 'task_attachment_update'
          && result.changedFields.every(field => STALE_ATTACHMENT_CHANGED_FIELDS.has(field))));
  }

  protected isUnsupportedAttachmentStaleTaskPayload(
    result: SyncRpcResult,
    writeIntent?: TaskWriteIntent,
  ): boolean {
    return writeIntent === 'task_attachment_update'
      && this.isStaleTaskPayloadResponse(result)
      && !this.isStaleTaskPayloadRejection(result, writeIntent);
  }

  protected async reconcileStaleTaskPayloadNoop(input: {
    client?: SupabaseClient | null;
    result: SyncRpcResult;
    task: Task;
    requestTaskSnapshot: Task;
    currentTask: Task | null;
    projectId: string;
    requestVersion: SyncResponseVersionSnapshot;
    sourceUserId?: string;
    ownerUserId?: string;
    writeIntent?: TaskWriteIntent;
    operationId?: string;
    auditRequest?: TaskPushRequest;
    isStillCurrent?: () => boolean;
  }): Promise<TaskStaleReconciliationOutcome> {
    const unknown = (phase: SyncReconciliationDiagnostics['phase'], reason: SyncReconciliationDiagnostics['reason'],
      receipt?: TaskWriteReceiptClassification): TaskStaleReconciliationOutcome => ({
      status: 'unknown', diagnostics: { version: 1, phase, reason, ...(receipt ? { receipt } : {}) },
    });
    if (!this.isStaleTaskPayloadRejection(input.result, input.writeIntent)
      || !input.task?.id
      || !input.requestTaskSnapshot?.id
      || input.task.id !== input.requestTaskSnapshot.id
      || !input.projectId
      || !input.operationId
      || input.writeIntent === 'task_soft_delete'
      || (input.writeIntent === 'task_attachment_update' && !!input.requestTaskSnapshot.deletedAt)) {
      return unknown('input', 'invalid-input');
    }

    if (input.isStillCurrent && !input.isStillCurrent()) {
      return unknown('input', 'lease-stale');
    }

    const ownerUserId = input.ownerUserId ?? input.sourceUserId;
    const client = input.client === undefined ? this.getSupabaseClient() : input.client;
    if (!ownerUserId || !client) {
      return unknown(!client ? 'client' : 'session', !client ? 'client-unavailable' : 'session-mismatch');
    }

    const receipt = this.classifyTaskWriteReceipt(
      input.result,
      input.task.id,
      input.operationId,
      input.projectId,
    );
    if (receipt === 'invalid') {
      return unknown('receipt', 'receipt-invalid', receipt);
    }
    if (!this.isExactRemoteTimestampStrictlyNewer(
      input.requestVersion.updatedAt,
      input.result.remoteUpdatedAt,
    )) {
      return unknown('comparison', 'timestamp-unproven', receipt);
    }

    const proof = await this.proveTaskRpcReconciliation({
      client,
      task: input.requestTaskSnapshot,
      projectId: input.projectId,
      ownerUserId,
      operationId: input.operationId,
      originalResponsePresent: true,
      receiptPresent: receipt === 'exact',
      reason: 'stale_task_payload_remote_row_match',
      responseUpdatedAt: input.result.remoteUpdatedAt,
      baselineUpdatedAt: input.requestVersion.updatedAt,
      requireStrictlyNewerThanBaseline: true,
      ...(input.writeIntent === 'task_attachment_update' ? { writeIntent: input.writeIntent } : {}),
      isStillCurrent: input.isStillCurrent,
    });

    if (proof.status === 'proven') {
      if (input.auditRequest) {
        this.attachTaskRpcReconciliationEvidence(input.auditRequest, proof.evidence, 'reconciled');
        this.recordTaskRpcWriteAudit(input.auditRequest);
      }
      const latestCurrentTask = this.taskStore?.getTask(input.task.id) ?? input.currentTask;
      const remoteUpdatedAt = input.result.remoteUpdatedAt!;
      if (input.writeIntent === 'task_attachment_update'
        && (proof.evidence.comparison?.ignoredDifferingFields?.length ?? 0) > 0) {
        this.clockSync.recordServerTimestamp(remoteUpdatedAt, input.task.id);
      } else {
        this.absorbVerifiedStaleTaskTimestamp(
          { ...input, currentTask: latestCurrentTask },
          remoteUpdatedAt,
        );
      }
      this.logger.info('pushTask: verified stale_task_payload no-op reconciled to authoritative remote row', {
        taskId: input.task.id,
        projectId: input.projectId,
        operationId: input.operationId,
        remoteUpdatedAt,
        reconciliationReason: proof.evidence.reason,
        writeIntent: input.writeIntent,
      });
      return { status: 'reconciled' };
    }

    if (proof.status === 'different' || proof.status === 'deleted') {
      this.attachTaskRpcReconciliationEvidence(input.auditRequest, proof.evidence, 'conflict');
      this.logger.warn('pushTask: stale_task_payload reconciliation proved a different authoritative remote row', {
        taskId: input.task.id,
        projectId: input.projectId,
        operationId: input.operationId,
        proofStatus: proof.status,
        differingFields: proof.evidence.comparison.differingFields,
        receipt,
      });
      return { status: 'conflict', evidence: proof.evidence };
    }

    if (proof.status === 'tombstoned') {
      this.logger.warn('pushTask: stale_task_payload reconciliation observed a fresh remote tombstone', {
        taskId: input.task.id,
        projectId: input.projectId,
        operationId: input.operationId,
        receipt,
      });
      return { status: 'tombstoned', tombstone: proof.tombstone };
    }

    this.logger.warn('pushTask: stale_task_payload no-op reconciliation proof remained unknown', {
      taskId: input.task.id,
      projectId: input.projectId,
      operationId: input.operationId,
      proofStatus: proof.status,
      receipt,
      diagnostics: proof.status === 'unknown' ? proof.diagnostics : undefined,
    });
    return proof.status === 'unknown' && proof.diagnostics
      ? { status: 'unknown', diagnostics: { ...proof.diagnostics, receipt } }
      : unknown('remote-row', proof.status === 'absent' ? 'remote-absent' : 'proof-inconclusive', receipt);
  }

  protected async proveTaskRpcReconciliation(
    input: TaskRpcReconciliationProofInput,
  ): Promise<TaskRpcReconciliationProofOutcome> {
    let phase: SyncReconciliationDiagnostics['phase'] = 'input';
    const unknown = (reason: SyncReconciliationDiagnostics['reason']): TaskRpcReconciliationProofOutcome => ({
      status: 'unknown', diagnostics: { version: 1, phase, reason },
    });
    if (!input.task?.id
      || !input.projectId
      || !input.ownerUserId
      || !input.operationId
      || (input.isStillCurrent && !input.isStillCurrent())) {
      return unknown(input.isStillCurrent && !input.isStillCurrent() ? 'lease-stale' : 'invalid-input');
    }

    try {
      phase = 'session';
      const sessionBefore = await this.readClientSessionIdentity(input.client);
      if (sessionBefore.userId !== input.ownerUserId || sessionBefore.fence === null) {
        return unknown('session-mismatch');
      }

      const verifySessionStable = async (): Promise<boolean> => {
        if (input.isStillCurrent && !input.isStillCurrent()) {
          return false;
        }
        const sessionAfter = await this.readClientSessionIdentity(input.client);
        return sessionAfter.userId === input.ownerUserId
          && sessionAfter.fence !== null
          && sessionAfter.fence === sessionBefore.fence;
      };

      phase = 'tombstone';
      const tombstone = await this.readTaskTombstoneForReconciliation(input.client, input.task.id);
      if (tombstone) {
        return await verifySessionStable()
          ? { status: 'tombstoned', tombstone }
          : { status: 'unknown', diagnostics: { version: 1, phase: 'session', reason: 'session-changed' } };
      }

      phase = 'remote-row';
      const { remoteRow, expectedRow } = await loadRemoteTaskWriteSnapshot(
        input.client,
        input.task,
        input.projectId,
      );
      if (!(await verifySessionStable())) {
        return { status: 'unknown', diagnostics: { version: 1, phase: 'session', reason: 'session-changed' } };
      }
      if (!remoteRow) {
        return { status: 'absent' };
      }
      if (!this.isExactTaskRemoteIdentity(remoteRow, input.task.id, input.projectId)) {
        return unknown('remote-identity-mismatch');
      }

      const normalizedExpectedRow = this.normalizeStrictTaskWriteExpectedRow(expectedRow);
      if (!normalizedExpectedRow) {
        return unknown('expected-row-invalid');
      }
      const expectedFields = Object.keys(normalizedExpectedRow);
      const attachmentIntentScoped = input.writeIntent === 'task_attachment_update';
      const comparedFields = attachmentIntentScoped
        ? ['id', 'project_id', 'attachments', 'deleted_at']
        : expectedFields;
      const hasCompleteExpectedRow = expectedFields.every(key => (
        Object.hasOwn(remoteRow, key) && remoteRow[key] !== undefined
      ));
      const rowUpdatedAt = remoteRow['updated_at'];
      if (!hasCompleteExpectedRow || typeof rowUpdatedAt !== 'string' || rowUpdatedAt.length === 0) {
        return unknown('remote-row-incomplete');
      }

      const allDifferingFields = expectedFields.filter(key => (
        buildActionQueuePayloadSignature(remoteRow[key])
        !== buildActionQueuePayloadSignature(normalizedExpectedRow[key])
      ));
      const comparedFieldSet = new Set(comparedFields);
      const differingFields = allDifferingFields.filter(field => comparedFieldSet.has(field));
      const ignoredDifferingFields = allDifferingFields.filter(field => !comparedFieldSet.has(field));
      const normalizedRowMatched = differingFields.length === 0;
      const remoteTimestampMatched = input.responseUpdatedAt === undefined || input.responseUpdatedAt === null
        ? true
        : this.areEquivalentReliableTimestamps(rowUpdatedAt, input.responseUpdatedAt);
      const comparison: TaskRpcReconciliationComparison = {
        localRow: structuredClone(normalizedExpectedRow),
        remoteRow: structuredClone(remoteRow),
        differingFields,
        ignoredDifferingFields,
      };
      const evidence: TaskRpcReconciliationComparisonEvidence = {
        ownerUserId: input.ownerUserId,
        taskId: input.task.id,
        projectId: input.projectId,
        operationId: input.operationId,
        remoteUpdatedAt: input.responseUpdatedAt ?? rowUpdatedAt,
        reason: input.reason,
        authoritativeSource: 'fresh-remote-task-row',
        originalResponsePresent: input.originalResponsePresent,
        receipt: { present: input.receiptPresent },
        proof: {
          ownerMatched: true,
          sessionFenceStable: true,
          leaseCurrent: true,
          tombstoneAbsent: true,
          normalizedRowMatched,
          remoteTimestampMatched,
        },
        fieldCoverage: {
          mode: attachmentIntentScoped ? 'intent-write-fields' : 'full-write-row',
          complete: true,
          fields: [...new Set([...comparedFields, 'updated_at'])].sort(),
        },
        comparison,
      };

      if (remoteRow['deleted_at'] !== null) {
        return { status: 'deleted', evidence };
      }
      if (!normalizedRowMatched) {
        return { status: 'different', evidence };
      }

      phase = 'comparison';
      const rowMicros = this.parseExactRfc3339ToMicros(rowUpdatedAt);
      const baselineMicros = this.parseExactRfc3339ToMicros(input.baselineUpdatedAt);
      if (rowMicros === null
        || baselineMicros === null
        || !remoteTimestampMatched
        || (input.requireStrictlyNewerThanBaseline && rowMicros <= baselineMicros)) {
        return unknown('timestamp-unproven');
      }
      if (rowMicros < baselineMicros) {
        if (!input.allowMatchingOlderStructuralState || attachmentIntentScoped
          || input.originalResponsePresent || input.receiptPresent || input.responseUpdatedAt != null) {
          return unknown('timestamp-unproven');
        }
        // All writable fields already match. The older timestamp proves state equality, not an RPC receipt.
        return {
          status: 'converged',
          evidence: {
            ...evidence,
            reason: 'preflight_matching_structural_state',
            proof: { ...evidence.proof, remoteVersionCoversBaseline: false },
          },
        };
      }

      return { status: 'proven', evidence };
    } catch {
      return unknown('proof-read-failed');
    }
  }

  protected createTaskRpcReconciliationConflictError(
    task: Task,
    projectId: string,
    result: SyncRpcResult | undefined,
    evidence: TaskRpcReconciliationComparisonEvidence,
    requestOperationId?: string,
  ): EnhancedError {
    const remoteRow = evidence.comparison.remoteRow;
    const deleted = remoteRow['deleted_at'] !== null && remoteRow['deleted_at'] !== undefined;
    const remoteUpdatedAt = typeof remoteRow['updated_at'] === 'string'
      ? remoteRow['updated_at']
      : evidence.remoteUpdatedAt;
    const enhanced = this.createRemoteNewerConflictError(
      task.id,
      projectId,
      remoteUpdatedAt,
      'remote-newer',
      {
        ...(typeof result?.operationId === 'string' ? { operationId: result.operationId } : {}),
        localUpdatedAt: task.updatedAt ?? null,
        rpcReason: result?.reason ?? evidence.reason,
      },
    );
    const details = (enhanced as unknown as { details: Record<string, unknown> }).details;
    Object.assign(details, {
      ...(requestOperationId ? { requestContextOperationId: requestOperationId } : {}),
      localEntity: structuredClone(task),
      remoteEntity: this.projectDataService.rowToTask(
        remoteRow as unknown as Partial<TaskRow>,
      ),
      localSnapshot: structuredClone(evidence.comparison.localRow),
      remoteSnapshot: structuredClone(evidence.comparison.remoteRow),
      remoteEvidenceKind: deleted ? 'deleted-task-row' : 'task-row',
      remoteDeletedAt: deleted ? remoteRow['deleted_at'] : null,
      reconciliation: { status: 'conflict', ...evidence },
    });
    return enhanced;
  }
  private async readTaskTombstoneForReconciliation(
    client: SupabaseClient,
    taskId: string,
  ): Promise<TaskTombstoneRow | null> {
    const { data, error } = await client
      .from('task_tombstones')
      .select('task_id, project_id, deleted_at, deleted_by')
      .eq('task_id', taskId)
      .maybeSingle();
    if (error) {
      throw supabaseErrorToError(error);
    }
    return (data as TaskTombstoneRow | null) ?? null;
  }

  private isExactTaskRemoteIdentity(
    remoteRow: Record<string, unknown>,
    taskId: string,
    projectId: string,
  ): boolean {
    return remoteRow['id'] === taskId && remoteRow['project_id'] === projectId;
  }

  private normalizeStrictTaskWriteExpectedRow(
    expectedRow: Record<string, unknown>,
  ): Record<string, unknown> | null {
    const normalized = { ...expectedRow };
    if (normalized['short_id'] === undefined) {
      normalized['short_id'] = null;
    }
    return Object.values(normalized).some(value => value === undefined) ? null : normalized;
  }

  private async readClientSessionIdentity(client: SupabaseClient): Promise<{
    userId: string | null;
    fence: string | null;
  }> {
    const { data: { session } } = await client.auth.getSession();
    const userId = typeof session?.user?.id === 'string' && session.user.id.length > 0
      ? session.user.id
      : null;
    if (!userId) {
      return { userId: null, fence: null };
    }
    const sessionRecord = session as unknown as Record<string, unknown>;
    const accessToken = typeof sessionRecord['access_token'] === 'string' ? sessionRecord['access_token'] : '';
    const refreshToken = typeof sessionRecord['refresh_token'] === 'string' ? sessionRecord['refresh_token'] : '';
    const expiresAt = typeof sessionRecord['expires_at'] === 'number'
      ? String(sessionRecord['expires_at'])
      : '';
    const fence = accessToken || refreshToken
      ? `${userId}|${accessToken}|${refreshToken}|${expiresAt}`
      : `${userId}|session-without-token`;
    return { userId, fence };
  }

  private isExactRemoteTimestampStrictlyNewer(
    localUpdatedAt: string | null | undefined,
    remoteUpdatedAt: string | null | undefined,
  ): boolean {
    const localMicros = this.parseExactRfc3339ToMicros(localUpdatedAt);
    const remoteMicros = this.parseExactRfc3339ToMicros(remoteUpdatedAt);
    return localMicros !== null && remoteMicros !== null && remoteMicros > localMicros;
  }

  private areEquivalentReliableTimestamps(
    left: unknown,
    right: string | null | undefined,
  ): boolean {
    if (typeof left !== 'string') {
      return false;
    }
    const leftMicros = this.parseExactRfc3339ToMicros(left);
    const rightMicros = this.parseExactRfc3339ToMicros(right);
    return leftMicros !== null && rightMicros !== null && leftMicros === rightMicros;
  }

  private parseExactRfc3339ToMicros(value: string | null | undefined): bigint | null {
    if (typeof value !== 'string') {
      return null;
    }
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match) {
      return null;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    if (month < 1 || month > 12 || day < 1 || day > 31
      || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    const baseMs = Date.UTC(year, month - 1, day, hour, minute, second);
    const probe = new Date(baseMs);
    if (probe.getUTCFullYear() !== year
      || probe.getUTCMonth() !== month - 1
      || probe.getUTCDate() !== day
      || probe.getUTCHours() !== hour
      || probe.getUTCMinutes() !== minute
      || probe.getUTCSeconds() !== second) {
      return null;
    }
    const zone = match[8];
    let offsetMinutes = 0;
    if (zone !== 'Z') {
      const sign = zone.startsWith('+') ? 1 : -1;
      const offsetHours = Number(zone.slice(1, 3));
      const offsetRemainingMinutes = Number(zone.slice(4, 6));
      if (offsetHours > 23 || offsetRemainingMinutes > 59) {
        return null;
      }
      offsetMinutes = sign * (offsetHours * 60 + offsetRemainingMinutes);
    }
    const fractionMicros = BigInt((match[7] ?? '').padEnd(6, '0') || '0');
    return BigInt(baseMs - offsetMinutes * 60_000) * 1_000n + fractionMicros;
  }

  protected attachTaskRpcReconciliationEvidence(
    request: TaskPushRequest | undefined,
    evidence: TaskRpcReconciliationEvidence,
    status: 'reconciled' | 'conflict' = 'reconciled',
  ): void {
    const audit = request?.dataSafetyRpcAudit;
    if (!request || !audit || request.dataSafetyRpcAuditRecorded) {
      return;
    }
    request.dataSafetyRpcAudit = {
      ...audit,
      result: {
        ...audit.result,
        reconciliation: {
          status,
          ...evidence,
        },
      } as SyncRpcResult,
    };
  }

  private absorbVerifiedStaleTaskTimestamp(
    input: {
      task: Task;
      requestTaskSnapshot: Task;
      currentTask: Task | null;
      projectId: string;
      requestVersion: SyncResponseVersionSnapshot;
      sourceUserId?: string;
      writeIntent?: TaskWriteIntent;
    },
    remoteUpdatedAt: string | undefined,
  ): void {
    if (!remoteUpdatedAt) {
      return;
    }
    const payloadSignature = (task: Task): string => buildActionQueuePayloadSignature({
      task,
      projectId: input.projectId,
      sourceUserId: input.sourceUserId,
      writeIntent: input.writeIntent,
    });
    const requestSignature = payloadSignature(input.requestTaskSnapshot);
    const requestObjectMatchesSnapshot = payloadSignature(input.task) === requestSignature;
    const currentObjectMatchesSnapshot = input.currentTask === null
      || payloadSignature(input.currentTask) === requestSignature;
    const versionsCurrent = isSyncResponseVersionCurrent(
      input.requestVersion,
      input.currentTask ? [input.task, input.currentTask] : [input.task],
    );

    if (requestObjectMatchesSnapshot && currentObjectMatchesSnapshot && versionsCurrent) {
      this.normalizeLocalTaskUpdatedAt(input.task, input.projectId, remoteUpdatedAt, input.requestVersion);
      return;
    }

    this.clockSync.recordServerTimestamp(remoteUpdatedAt, input.task.id);
    this.logger.info('pushTask: skip stale no-op timestamp absorption over newer local task state', {
      taskId: input.task.id,
      projectId: input.projectId,
      remoteUpdatedAt,
    });
  }

  private handleQuarantinedTaskSyncRpcResult(
    result: SyncRpcResult,
    task: Task,
    projectId: string,
  ): never {
    const message = '同步写入已被服务端隔离，等待管理员审核或重新拉取后处理';
    this.syncStateService.setSyncError(message);
    this.logger.warn('pushTask: sync RPC 写入已进入服务端隔离区', {
      taskId: task.id,
      projectId,
      reason: result.reason,
    });
    this.sentryLazyLoader.captureMessage('sync_rpc_task_quarantined', {
      level: 'warning',
      tags: { operation: 'pushTask', entityType: 'task', status: result.status },
      extra: { taskId: task.id, projectId, reason: result.reason },
    });

    throw new PermanentFailureError(
      'Task write quarantined by sync RPC',
      new Error(message),
      {
        operation: 'pushTask',
        taskId: task.id,
        projectId,
        reason: result.reason ?? 'quarantined',
      },
    );
  }

  protected throwTaskSyncVersionConflict(
    enhanced: EnhancedError,
    task: Task,
    projectId: string,
  ): never {
    this.logger.warn('推送任务版本冲突', { taskId: task.id, projectId });
    this.sentryLazyLoader.captureMessage('Optimistic lock conflict in pushTask', {
      level: 'warning',
      tags: { operation: 'pushTask', taskId: task.id, projectId },
      extra: { taskUpdatedAt: task.updatedAt }
    });
    throw new PermanentFailureError(
      'Version conflict',
      enhanced,
      { operation: 'pushTask', taskId: task.id, projectId }
    );
  }

  protected createClockUncertainError(
    taskId: string,
    projectId: string,
    localUpdatedAt: string | null,
    remoteUpdatedAt: string | null,
  ): EnhancedError {
    return createClockUncertainErrorPure(taskId, projectId, localUpdatedAt, remoteUpdatedAt);
  }

  protected async loadRemoteTaskFreshness(
    client: SupabaseClient,
    taskId: string,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<RemoteTaskFreshness | null> {
    const freshnessQuery = client
      .from('tasks')
      .select('id,updated_at,deleted_at')
      .eq('id', taskId)
      .eq('project_id', projectId);
    // throttle 超时 abort：mock/旧 builder 不支持 abortSignal 时按原样等待
    const abortableQuery = signal && typeof (freshnessQuery as { abortSignal?: unknown }).abortSignal === 'function'
      ? (freshnessQuery as unknown as { abortSignal: (signal: AbortSignal) => typeof freshnessQuery }).abortSignal(signal)
      : freshnessQuery;
    const { data, error } = await abortableQuery.maybeSingle();

    if (error) {
      throw supabaseErrorToError(error);
    }

    if (!data) {
      return null;
    }

    const row = data as { updated_at?: string | null; deleted_at?: string | null };
    return {
      updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
      deletedAt: typeof row.deleted_at === 'string' ? row.deleted_at : null,
    };
  }

  protected applyTaskPositionSnapshot(
    taskId: string,
    projectId: string | undefined,
    fallbackTask: Task | undefined,
    x: number,
    y: number,
    serverUpdatedAt?: string | null,
    requestVersion?: SyncResponseVersionSnapshot,
  ): void {
    this.taskPositionSnapshotController.applySnapshot({
      taskId,
      projectId,
      fallbackTask,
      x,
      y,
      serverUpdatedAt,
      requestVersion,
    });
  }

  protected markSessionExpiredWithoutThrow(
    context: string,
    details?: Record<string, unknown>,
  ): void {
    try {
      this.sessionManager.handleSessionExpired(context, details);
    } catch (error) {
      this.logger.debug('会话已标记为过期，保留当前变更等待恢复后重试', {
        context,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  protected async preserveTaskUpsertForSessionExpiry(
    task: Task,
    projectId: string,
    fromRetryQueue: boolean,
    sourceUserId: string | undefined,
    writeIntent: TaskWriteIntent | undefined,
    operationId: string | undefined,
    context: string,
    details?: Record<string, unknown>,
  ): Promise<boolean> {
    if (isBrowserNetworkSuspendedWindow()) {
      if (fromRetryQueue) {
        throw createBrowserNetworkSuspendedError();
      }

      if (!fromRetryQueue) {
        await this.safeAddToRetryQueue('task', 'upsert', task, projectId, sourceUserId, true, writeIntent, operationId);
      }
      this.logger.info('浏览器网络挂起，延后任务同步', {
        taskId: task.id,
        projectId,
        context,
        ...details,
      });
      return false;
    }

    if (!fromRetryQueue) {
      await this.safeAddToRetryQueue('task', 'upsert', task, projectId, sourceUserId, true, writeIntent, operationId);
    }
    this.markSessionExpiredWithoutThrow(context, details);
    return false;
  }

  protected async queueTaskDeletesForRetry(
    taskIds: string[],
    projectId: string,
    fromRetryQueue: boolean,
    sourceUserId: string | undefined,
    allowWhenSessionExpired = false,
    baseUpdatedAtMap?: Record<string, string | null | undefined>,
    operationId?: string,
  ): Promise<string[]> {
    if (fromRetryQueue) {
      return [];
    }

    const queuedTaskIds: string[] = [];
    const shouldDeriveChildOperationIds = operationId !== undefined && taskIds.length > 1;
    for (const taskId of taskIds) {
      const retryData = this.createTaskDeleteRetryData(taskId, baseUpdatedAtMap?.[taskId]);
      const retryOperationId = shouldDeriveChildOperationIds
        ? createProjectTaskDeleteOperationId(operationId, projectId, taskId, retryData.baseUpdatedAt)
        : operationId;
      const enqueued = await this.safeAddToRetryQueue(
        'task',
        'delete',
        retryData,
        projectId,
        sourceUserId,
        allowWhenSessionExpired,
        undefined,
        retryOperationId,
      );
      if (enqueued) {
        queuedTaskIds.push(taskId);
      }
    }
    return queuedTaskIds;
  }

  private createTaskDeleteRetryData(taskId: string, baseUpdatedAt?: string | null): RetryTaskDeleteData {
    const capturedBaseUpdatedAt = baseUpdatedAt !== undefined
      ? baseUpdatedAt
      : this.readTaskDeleteBaseUpdatedAt(taskId);
    return capturedBaseUpdatedAt !== undefined
      ? { id: taskId, baseUpdatedAt: capturedBaseUpdatedAt }
      : { id: taskId };
  }

  private readTaskDeleteBaseUpdatedAt(taskId: string): string | null | undefined {
    const updatedAt = this.taskStore?.getTask(taskId)?.updatedAt;
    if (typeof updatedAt === 'string' && updatedAt.length > 0) {
      return updatedAt;
    }
    return updatedAt === null ? null : undefined;
  }

  protected async preserveTaskDeleteForSessionExpiry(
    taskIds: string[],
    projectId: string,
    fromRetryQueue: boolean,
    sourceUserId: string | undefined,
    context: string,
    details?: Record<string, unknown>,
    baseUpdatedAtMap?: Record<string, string | null | undefined>,
    operationId?: string,
  ): Promise<boolean> {
    if (isBrowserNetworkSuspendedWindow()) {
      if (fromRetryQueue) {
        throw createBrowserNetworkSuspendedError();
      }

      await this.queueTaskDeletesForRetry(taskIds, projectId, fromRetryQueue, sourceUserId, true, baseUpdatedAtMap, operationId);
      this.logger.info('浏览器网络挂起，延后任务删除同步', {
        taskIds,
        projectId,
        context,
        ...details,
      });
      return false;
    }

    await this.queueTaskDeletesForRetry(taskIds, projectId, fromRetryQueue, sourceUserId, true, baseUpdatedAtMap, operationId);
    this.markSessionExpiredWithoutThrow(context, details);
    return false;
  }

  protected shouldUseSyncRpc(): boolean {
    return this.syncRpcClient?.isFeatureEnabled() === true && this.syncRpcClient.isClientRejected() === false;
  }

  protected async primeTaskSyncRpcCapability(): Promise<void> {
    if (!this.syncRpcClient) {
      return;
    }

    if (this.shouldUseSyncRpc() || this.syncRpcClient.isClientRejected() === true) {
      return;
    }

    await this.syncRpcClient.checkProtocol();
  }

  protected reportTaskSyncRpcClientRejected(
    operation: 'pushTask' | 'pushTaskPosition' | 'softDeleteTasksBatch' | 'purgeTasksFromCloud',
    extra: Record<string, unknown>,
  ): void {
    const message = '当前客户端同步协议已过期，请刷新后重试';

    this.syncStateService.setSyncError(message);
    this.logger.warn(`${operation}: sync RPC 探测判定客户端已过期`, extra);
    this.sentryLazyLoader.captureMessage('sync_rpc_task_probe_rejected', {
      level: 'warning',
      tags: { operation, entityType: 'task', status: 'client-version-rejected' },
      extra,
    });
  }

  protected createSyncRpcOperationId(): string {
    return createSyncOperationId();
  }
}
