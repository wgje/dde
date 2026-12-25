import { Injectable } from '@angular/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import { REQUEST_THROTTLE_CONFIG } from '../../../../config';
import type { Task } from '../../../../models';
import type { TaskTombstoneRow } from '../../../../models/supabase-auxiliary-types';
import { nowISO } from '../../../../utils/date';
import { isPermanentFailureError, PermanentFailureError } from '../../../../utils/permanent-failure-error';
import { createRetryDeferredError, isRetryDeferredError } from '../../../../utils/retry-deferred-error';
import { isBrowserNetworkSuspendedWindow } from '../../../../utils/browser-network-suspension';
import { supabaseErrorToError, type EnhancedError } from '../../../../utils/supabase-error';
import { TaskSyncOperationsBase } from './task-sync-operations-base.service';
import type {
  TaskActionQueueReplayInput,
  TaskActionQueueReplayFence,
  TaskActionQueueReplayResult,
  TaskPushExecutionOutcome,
  TaskPushRequest,
} from './task-sync-operations.types';
import type { SyncRpcResult, TaskWriteIntent } from '../../../../services/sync-rpc-client.service';
import type { TaskReplayRemoteEvidenceReadResult } from '../../../../services/queue-conflict-recovery.helpers';
import type { RetryQueueUnknownOutcomeReconcileResult } from './retry-queue.types';
import { TaskSyncPushFailureController } from './task-sync-push-failure.controller';
import { captureSyncResponseVersion } from './sync-response-version-guard';
import type { SyncReconciliationDiagnostics } from '../../../../utils/sync-reconciliation-diagnostics';
import { captureSyncReconciliationPending } from '../../../../services/sync-reconciliation-telemetry';
import {
  assertTaskWritePayloadSafe,
  doesRemoteTaskMatchExpectedWrite,
  loadRemoteTaskWriteSnapshot,
} from './task-sync-push-write-snapshot.helpers';

type TaskPushEntryGuardResult =
  | { status: 'blocked'; result: boolean }
  | { status: 'ready'; client: SupabaseClient };

@Injectable({ providedIn: 'root' })
export class TaskSyncPushService extends TaskSyncOperationsBase {
  private readonly pushFailureController = new TaskSyncPushFailureController({
    isSessionExpiredError: error => this.sessionManager.isSessionExpiredError(error),
    isRlsPolicyViolation: error => this.sessionManager.isRlsPolicyViolation(error),
    preserveForSessionExpiry: (request, context, details) =>
      this.preserveTaskPushForSessionExpiry(request, context, details),
    throwVersionConflict: (error, task, projectId) =>
      this.throwTaskSyncVersionConflict(error, task, projectId),
    recordCircuitFailure: errorType =>
      this.retryQueueService.recordCircuitFailure(errorType),
    reportFailure: (error, task, projectId) =>
      this.reportPushTaskFailure(error, task, projectId),
    queueForRetry: async (request, options) => {
      await this.safeAddToRetryQueue(
        'task',
        'upsert',
        request.task,
        request.projectId,
        request.sourceUserId,
        options.allowWhenSessionExpired,
        request.writeIntent,
        request.operationId,
        options.lastFailure,
      );
    },
    logInfo: (message, context) => this.logger.info(message, context),
    logWarn: (message, context) => this.logger.warn(message, context),
    signalUpgradeRequired: () => this.syncStateService.setCloudSyncPausedReason('upgrade-required'),
  });

  /** 推送任务到云端（LWW upsert，支持 tombstone 检查和重试队列） */
  async pushTask(
    task: Task,
    projectId: string,
    skipTombstoneCheck = false,
    fromRetryQueue = false,
    sourceUserId?: string,
    treatTombstoneAsPermanent = false,
    writeIntent?: TaskWriteIntent,
    operationId?: string,
  ): Promise<boolean> {
    assertTaskWritePayloadSafe(task, projectId);

    const request: TaskPushRequest = {
      task,
      projectId,
      skipTombstoneCheck,
      fromRetryQueue,
      sourceUserId,
      treatTombstoneAsPermanent,
      writeIntent,
      operationId,
    };

    const entryGuard = await this.guardTaskPushEntry(request);
    if (entryGuard.status === 'blocked') {
      return entryGuard.result;
    }
    const { client } = entryGuard;

    try {
      return await this.executeTaskPush(client, request);
    } catch (e) {
      if (isRetryDeferredError(e)) {
        throw e;
      }
      if (isPermanentFailureError(e)) {
        throw e;
      }

      const enhanced = this.toEnhancedError(e);
      if (!this.sessionManager.isSessionExpiredError(enhanced)) {
        return await this.pushFailureController.handlePushError(enhanced, request);
      }

      return await this.retryTaskPushAfterAuthError(client, request, enhanced);
    }
  }

  async readTaskReplayRemoteEvidence(
    task: Task,
    projectId: string,
    ownerUserId: string,
  ): Promise<TaskReplayRemoteEvidenceReadResult> {
    if (!task?.id || !projectId || !ownerUserId) {
      return { status: 'unavailable', reason: 'invalid-identity' };
    }
    if (isBrowserNetworkSuspendedWindow()) {
      return { status: 'unavailable', reason: 'browser-suspended' };
    }
    const client = this.getSupabaseClient();
    if (!client) return { status: 'unavailable', reason: 'client-unavailable' };
    let sessionUserId: string | undefined;
    try {
      const { data: { session } } = await client.auth.getSession();
      sessionUserId = session?.user?.id;
    } catch {
      return { status: 'unavailable', reason: 'session-unavailable' };
    }
    if (sessionUserId !== ownerUserId) {
      return { status: 'unavailable', reason: 'owner-mismatch' };
    }
    try {
      const { remoteRow } = await loadRemoteTaskWriteSnapshot(client, task, projectId);
      if (remoteRow && (remoteRow['id'] !== task.id || remoteRow['project_id'] !== projectId)) {
        return { status: 'unavailable', reason: 'remote-identity-mismatch' };
      }
      return {
        status: 'ready',
        evidence: {
          ownerUserId,
          projectId,
          taskId: task.id,
          readAt: new Date().toISOString(),
          row: remoteRow ? structuredClone(remoteRow) : null,
        },
      };
    } catch {
      return { status: 'unavailable', reason: 'read-failed' };
    }
  }

  async pushTaskFromActionQueue(
    input: TaskActionQueueReplayInput,
  ): Promise<TaskActionQueueReplayResult> {
    assertTaskWritePayloadSafe(input.task, input.projectId);
    const fence = this.createTaskReplayFence(input);
    if (!fence.isCurrent()) return { outcome: 'stale' };
    const recoveryBase = fence.recoveryBaseUpdatedAt;
    if (recoveryBase !== undefined && (fence.writeIntent !== 'task_structure_update'
      || typeof recoveryBase !== 'string' || !Number.isFinite(Date.parse(recoveryBase)))) {
      return { outcome: 'blocked', reason: 'invalid-replay-identity' };
    }

    let client: SupabaseClient | null = null;
    let clientError: unknown;
    try {
      client = this.supabase.isConfigured ? this.supabase.client() : null;
    } catch (error) {
      client = null;
      clientError = error;
    }
    if (!fence.isCurrent()) return { outcome: 'stale' };
    if (!client) return this.handleTaskReplayAmbiguousFailure(fence, 'client-unavailable', clientError);
    const activeClient = client;

    await this.primeTaskSyncRpcCapability();
    if (!fence.isCurrent()) return { outcome: 'stale' };

    let sessionUserId: string | undefined;
    try {
      const { data: { session } } = await activeClient.auth.getSession();
      sessionUserId = session?.user?.id;
    } catch (error) {
      return this.handleTaskReplayAmbiguousFailure(fence, 'session-read', error);
    }
    if (!fence.isCurrent()) return { outcome: 'stale' };
    if (sessionUserId !== fence.sourceUserId) {
      return this.handleTaskReplayAmbiguousFailure(fence, 'session-mismatch');
    }

    const request: TaskPushRequest = {
      task: fence.durableTask,
      projectId: fence.projectId,
      skipTombstoneCheck: false,
      fromRetryQueue: false,
      sourceUserId: fence.sourceUserId,
      treatTombstoneAsPermanent: true,
      writeIntent: fence.writeIntent,
      operationId: fence.actionOperationId,
      replayFence: fence,
    };

    let observedTombstone: TaskTombstoneRow | null;
    try {
      observedTombstone = await this.readTaskRemoteTombstone(
        activeClient,
        request,
        fence.leaseSignal,
      );
    } catch (error) {
      return this.handleTaskReplayAmbiguousFailure(fence, 'tombstone-read', error);
    }
    if (!fence.isCurrent()) return { outcome: 'stale' };
    if (observedTombstone) {
      return this.createRemoteTombstoneReplayConflict(fence, observedTombstone);
    }

    // 每次 ActionQueue 重放前先核对完整远端快照：只有 owner/session/fence/tombstone
    // 与完整 normalized row 全部成立时，才允许把“上一轮响应缺失”结算为 applied。
    const requestVersion = captureSyncResponseVersion(fence.durableTask);
    requestVersion.updatedAt = recoveryBase ?? requestVersion.updatedAt;
    const requestTaskSnapshot = structuredClone(fence.durableTask);
    const preflightProof = await this.proveTaskRpcReconciliation({
      client: activeClient,
      task: requestTaskSnapshot,
      projectId: fence.projectId,
      ownerUserId: fence.sourceUserId,
      operationId: fence.actionOperationId,
      originalResponsePresent: false,
      receiptPresent: false,
      reason: 'preflight_remote_row_match',
      responseUpdatedAt: null,
      baselineUpdatedAt: requestVersion.updatedAt,
      requireStrictlyNewerThanBaseline: false,
      allowMatchingOlderStructuralState: fence.writeIntent === 'task_structure_update',
      isStillCurrent: fence.isCurrent,
    });
    if (!fence.isCurrent()) return { outcome: 'stale' };
    if (preflightProof.status === 'proven' || preflightProof.status === 'converged') {
      this.beginTaskReplayTransportAudit(request, fence.actionOperationId, requestVersion);
      this.attachTaskRpcReconciliationEvidence(request, preflightProof.evidence, 'reconciled');
      this.recordTaskRpcWriteAudit(request);
      this.logger.info('queue-only task replay preflight reconciled fresh remote state', {
        taskId: fence.durableTask.id,
        projectId: fence.projectId,
        operationId: fence.actionOperationId,
        stage: 'preflight',
        reconciliationReason: preflightProof.evidence.reason,
      });
      return { outcome: preflightProof.status === 'converged' ? 'converged' : 'applied' };
    }
    if (preflightProof.status === 'deleted') {
      this.beginTaskReplayTransportAudit(request, fence.actionOperationId, requestVersion);
      this.attachTaskRpcReconciliationEvidence(request, preflightProof.evidence, 'conflict');
      this.recordTaskRpcWriteAudit(request);
      return {
        outcome: 'conflict',
        error: this.createTaskRpcReconciliationConflictError(
          fence.durableTask,
          fence.projectId,
          undefined,
          preflightProof.evidence,
          fence.actionOperationId,
        ),
      };
    }
    if (preflightProof.status === 'tombstoned') {
      return this.createRemoteTombstoneReplayConflict(fence, preflightProof.tombstone);
    }
    if (preflightProof.status === 'unknown') {
      return this.deferUnprovenTaskReplay(preflightProof.diagnostics);
    }
    if (!this.shouldUseSyncRpc()) {
      const reason = this.syncRpcClient?.isProtocolProbeTemporarilyUnavailable()
        ? 'protocol-probe-deferred'
        : 'protocol-unavailable';
      return this.deferUnprovenTaskReplay({ version: 1, phase: 'protocol', reason });
    }
    let result: SyncRpcResult;
    try {
      result = await this.syncRpcClient!.upsertTask({
        operationId: fence.actionOperationId,
        task: fence.durableTask,
        projectId: fence.projectId,
        baseUpdatedAt: requestVersion.updatedAt,
        writeIntent: fence.writeIntent,
        abortSignal: fence.leaseSignal,
        isCurrent: fence.isCurrent,
      });
    } catch (error) {
      this.beginTaskReplayTransportAudit(request, fence.actionOperationId, requestVersion);
      return await this.settleTaskReplayAfterUncertainDispatch(
        activeClient,
        fence,
        request,
        { error },
      );
    }

    const receipt = this.classifyTaskWriteReceipt(
      result,
      fence.durableTask.id,
      fence.actionOperationId,
      fence.projectId,
    );
    if ((result.status === 'applied' || result.status === 'idempotent-replay')
      && receipt === 'exact'
      && result.reason !== 'replay_fence_stale'
      && fence.isCurrent()) {
      return { outcome: 'applied' };
    }

    this.beginTaskRpcWriteAudit(request, fence.actionOperationId, result, requestVersion);
    if (!fence.isCurrent() || result.reason === 'replay_fence_stale') {
      this.recordTaskRpcWriteAudit(request);
      return { outcome: 'stale' };
    }

    if (this.isUnsupportedAttachmentStaleTaskPayload(result, fence.writeIntent)) {
      this.recordTaskRpcWriteAudit(request);
      if (!fence.isCurrent()) return { outcome: 'stale' };
      return this.deferUnprovenTaskReplay({ version: 1, phase: 'comparison', reason: 'unsupported-fields', receipt });
    }

    if (this.isStaleTaskPayloadRejection(result, fence.writeIntent)) {
      if (receipt === 'invalid') {
        this.recordTaskRpcWriteAudit(request);
        return this.deferUnprovenTaskReplay({ version: 1, phase: 'receipt', reason: 'receipt-invalid', receipt });
      }
      const reconciliation = await this.reconcileStaleTaskPayloadNoop({
        client: activeClient,
        result,
        task: fence.durableTask,
        requestTaskSnapshot,
        currentTask: this.taskStore?.getTask(fence.durableTask.id) ?? null,
        projectId: fence.projectId,
        requestVersion,
        sourceUserId: fence.sourceUserId,
        ownerUserId: fence.sourceUserId,
        writeIntent: fence.writeIntent,
        operationId: fence.actionOperationId,
        auditRequest: request,
        isStillCurrent: fence.isCurrent,
      });
      this.recordTaskRpcWriteAudit(request);
      if (!fence.isCurrent()) return { outcome: 'stale' };
      if (reconciliation.status === 'reconciled') {
        this.logger.info('queue-only task replay reconciled verified stale_task_payload no-op', {
          taskId: fence.durableTask.id,
          projectId: fence.projectId,
          operationId: fence.actionOperationId,
          remoteUpdatedAt: result.remoteUpdatedAt,
          reconciliationReason: 'stale_task_payload_remote_row_match',
        });
        return { outcome: 'applied' };
      }
      if (reconciliation.status === 'conflict') {
        return {
          outcome: 'conflict',
          error: this.createTaskRpcReconciliationConflictError(
            fence.durableTask,
            fence.projectId,
            result,
            reconciliation.evidence,
            fence.actionOperationId,
          ),
        };
      }
      if (reconciliation.status === 'tombstoned') {
        return this.createRemoteTombstoneReplayConflict(fence, reconciliation.tombstone);
      }
      // An exact receipt binds the rejected operation, not a fresh losing version.
      // An inconclusive no-op proof must not manufacture a conflict or dispatch again.
      return this.deferUnprovenTaskReplay(reconciliation.diagnostics);
    }

    const classified = this.classifyTaskReplayResult(result, fence);
    if (classified) {
      this.recordTaskRpcWriteAudit(request);
      return classified;
    }
    return await this.settleTaskReplayAfterUncertainDispatch(
      activeClient,
      fence,
      request,
      { response: result },
    );
  }

  private async settleTaskReplayAfterUncertainDispatch(
    client: SupabaseClient,
    fence: TaskActionQueueReplayFence,
    request: TaskPushRequest,
    dispatch: { response?: SyncRpcResult; error?: unknown },
  ): Promise<TaskActionQueueReplayResult> {
    if (!fence.isCurrent()) {
      this.recordTaskRpcWriteAudit(request);
      return { outcome: 'stale' };
    }

    const response = dispatch.response;
    const responseReceipt = response
      ? this.classifyTaskWriteReceipt(
        response,
        fence.durableTask.id,
        fence.actionOperationId,
        fence.projectId,
      )
      : 'missing';
    const responseUpdatedAt = response?.remoteUpdatedAt ?? response?.serverUpdatedAt ?? null;
    const proof = await this.proveTaskRpcReconciliation({
      client,
      task: fence.durableTask,
      projectId: fence.projectId,
      ownerUserId: fence.sourceUserId,
      operationId: fence.actionOperationId,
      originalResponsePresent: response !== undefined,
      receiptPresent: responseReceipt === 'exact',
      reason: 'post_dispatch_remote_row_match',
      responseUpdatedAt,
      baselineUpdatedAt: fence.recoveryBaseUpdatedAt ?? fence.durableTask.updatedAt ?? null,
      requireStrictlyNewerThanBaseline: false,
      allowMatchingOlderStructuralState: fence.writeIntent === 'task_structure_update',
      isStillCurrent: fence.isCurrent,
    });

    if (!fence.isCurrent()) {
      this.recordTaskRpcWriteAudit(request);
      return { outcome: 'stale' };
    }
    if (proof.status === 'converged') {
      this.attachTaskRpcReconciliationEvidence(request, {
        ...proof.evidence,
        reason: 'post_dispatch_matching_structural_state',
      });
      this.recordTaskRpcWriteAudit(request);
      return { outcome: 'converged' };
    }
    if (proof.status === 'proven' && responseReceipt !== 'invalid') {
      this.attachTaskRpcReconciliationEvidence(request, proof.evidence);
      this.recordTaskRpcWriteAudit(request);
      this.logger.info('queue-only task replay reconciled committed remote write', {
        taskId: fence.durableTask.id,
        projectId: fence.projectId,
        operationId: fence.actionOperationId,
        stage: 'post-dispatch',
        reconciliationReason: proof.evidence.reason,
      });
      return { outcome: 'applied' };
    }
    if (proof.status === 'deleted') {
      this.attachTaskRpcReconciliationEvidence(request, proof.evidence, 'conflict');
      this.recordTaskRpcWriteAudit(request);
      this.logger.warn('queue-only task replay observed a fresh deleted task row during reconciliation', {
        taskId: fence.durableTask.id,
        projectId: fence.projectId,
        operationId: fence.actionOperationId,
      });
      return {
        outcome: 'conflict',
        error: this.createTaskRpcReconciliationConflictError(
          fence.durableTask,
          fence.projectId,
          response,
          proof.evidence,
          fence.actionOperationId,
        ),
      };
    }
    if (proof.status === 'tombstoned') {
      this.recordTaskRpcWriteAudit(request);
      this.logger.warn('queue-only task replay observed a fresh remote tombstone during reconciliation', {
        taskId: fence.durableTask.id,
        projectId: fence.projectId,
        operationId: fence.actionOperationId,
      });
      return this.createRemoteTombstoneReplayConflict(fence, proof.tombstone);
    }
    if (((proof.status === 'different' || proof.status === 'absent')
      || (proof.status === 'proven' && responseReceipt === 'invalid'))
      && this.shouldUseSyncRpc()) {
      try {
        return await this.handoffTaskReplay(fence);
      } finally {
        this.recordTaskRpcWriteAudit(request);
      }
    }

    this.recordTaskRpcWriteAudit(request);
    this.logger.warn('queue-only task replay blocked because remote outcome is unknown', {
      taskId: fence.durableTask.id,
      projectId: fence.projectId,
      operationId: fence.actionOperationId,
      stage: 'post-dispatch',
      proofStatus: proof.status,
      error: dispatch.error === undefined ? undefined : this.describeReplayError(dispatch.error),
    });
    const diagnostics: SyncReconciliationDiagnostics = proof.status === 'unknown'
      ? proof.diagnostics ?? { version: 1, phase: 'comparison', reason: 'proof-inconclusive' }
      : { version: 1, phase: 'protocol', reason: 'protocol-unavailable' };
    return this.deferUnprovenTaskReplay({ ...diagnostics, receipt: responseReceipt });
  }

  private handleTaskReplayAmbiguousFailure(
    fence: TaskActionQueueReplayFence,
    stage: 'client-unavailable' | 'session-read' | 'session-mismatch' | 'tombstone-read',
    error?: unknown,
  ): TaskActionQueueReplayResult {
    if (!fence.isCurrent()) return { outcome: 'stale' };
    this.logger.warn('queue-only task replay withheld; remote state is not proven', {
      taskId: fence.durableTask.id,
      projectId: fence.projectId,
      operationId: fence.actionOperationId,
      stage,
      ...(error === undefined ? {} : { error: this.describeReplayError(error) }),
    });
    return this.deferUnprovenTaskReplay({ version: 1,
      phase: stage === 'client-unavailable' ? 'client' : stage === 'tombstone-read' ? 'tombstone' : 'session',
      reason: stage === 'client-unavailable' ? 'client-unavailable'
        : stage === 'session-mismatch' ? 'session-mismatch' : 'proof-read-failed' });
  }

  private deferUnprovenTaskReplay(diagnostics: SyncReconciliationDiagnostics = {
    version: 1, phase: 'comparison', reason: 'proof-inconclusive',
  }): TaskActionQueueReplayResult {
    captureSyncReconciliationPending(this.sentryLazyLoader, diagnostics);
    return { outcome: 'deferred', reason: 'remote-outcome-unknown', diagnostics };
  }

  private describeReplayError(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (error && typeof error === 'object') {
      const record = error as { status?: unknown; reason?: unknown };
      const status = typeof record.status === 'string' ? record.status : null;
      const reason = typeof record.reason === 'string' ? record.reason : null;
      if (status || reason) return [status, reason].filter(Boolean).join(':');
    }
    return String(error);
  }

  private async guardTaskPushEntry(request: TaskPushRequest): Promise<TaskPushEntryGuardResult> {
    // 会话过期检查
    if (this.syncStateService.isSessionExpired()) {
      return {
        status: 'blocked',
        result: await this.preserveTaskPushForSessionExpiry(request, 'pushTask'),
      };
    }

    // Circuit Breaker 检查
    if (!this.retryQueueService.checkCircuitBreaker()) {
      this.logger.debug('Circuit Breaker: 熔断中，跳过推送', { taskId: request.task.id });
      if (!request.fromRetryQueue) {
        await this.safeAddToRetryQueue(
          'task',
          'upsert',
          request.task,
          request.projectId,
          request.sourceUserId,
          false,
          request.writeIntent,
          request.operationId,
        );
      }
      return { status: 'blocked', result: false };
    }

    const client = this.getSupabaseClient();
    if (!client) {
      if (!request.fromRetryQueue) {
        await this.safeAddToRetryQueue(
          'task',
          'upsert',
          request.task,
          request.projectId,
          request.sourceUserId,
          false,
          request.writeIntent,
          request.operationId,
        );
      }
      return { status: 'blocked', result: false };
    }

    return { status: 'ready', client };
  }

  private toEnhancedError(error: unknown): EnhancedError {
    return error && typeof error === 'object' && 'errorType' in error
      ? error as EnhancedError
      : supabaseErrorToError(error);
  }

  private async preserveTaskPushForSessionExpiry(
    request: TaskPushRequest,
    context: string,
    details?: Record<string, unknown>,
  ): Promise<boolean> {
    return await this.preserveTaskUpsertForSessionExpiry(
      request.task,
      request.projectId,
      request.fromRetryQueue,
      request.sourceUserId,
      request.writeIntent,
      request.operationId,
      context,
      details ?? { taskId: request.task.id, projectId: request.projectId },
    );
  }

  private async resolveTaskPushSessionUserId(client: SupabaseClient): Promise<string | null> {
    const { data: { session } } = await client.auth.getSession();
    const sessionUserId = session?.user?.id ?? null;
    if (sessionUserId) {
      return sessionUserId;
    }

    const refreshed = await this.sessionManager.tryRefreshSession('pushTask.getSession');
    if (!refreshed) {
      return null;
    }

    const { data: { session: newSession } } = await client.auth.getSession();
    return newSession?.user?.id ?? null;
  }

  private async rejectTaskPushOwnerMismatch(
    request: TaskPushRequest,
    sessionUserId: string,
  ): Promise<boolean> {
    this.logger.warn('检测到任务同步归属与当前会话不匹配，已拒绝云端写入', {
      taskId: request.task.id,
      projectId: request.projectId,
      sourceUserId: request.sourceUserId,
      sessionUserId,
    });
    if (!request.fromRetryQueue) {
      await this.safeAddToRetryQueue(
        'task',
        'upsert',
        request.task,
        request.projectId,
        request.sourceUserId,
        false,
        request.writeIntent,
        request.operationId,
      );
    }
    return false;
  }

  private async executeTaskPush(client: SupabaseClient, request: TaskPushRequest): Promise<boolean> {
    const sessionUserId = await this.resolveTaskPushSessionUserId(client);
    if (!sessionUserId) {
      return await this.preserveTaskPushForSessionExpiry(request, 'pushTask.getSession');
    }

    if (request.sourceUserId && sessionUserId !== request.sourceUserId) {
      return await this.rejectTaskPushOwnerMismatch(request, sessionUserId);
    }

    request.dataSafetyOwnerUserId = request.sourceUserId ?? sessionUserId;

    return await this.doTaskPush(client, request);
  }

  private async retryTaskPushAfterAuthError(
    client: SupabaseClient,
    request: TaskPushRequest,
    enhanced: EnhancedError,
  ): Promise<boolean> {
    this.logger.info('检测到认证错误，尝试刷新会话后重试', {
      taskId: request.task.id,
      projectId: request.projectId,
      errorCode: enhanced.code,
    });

    const canRetry = await this.sessionManager.handleAuthErrorWithRefresh('pushTask', {
      taskId: request.task.id,
      projectId: request.projectId,
      errorCode: enhanced.code,
    });

    if (!canRetry) {
      return await this.preserveTaskPushForSessionExpiry(request, 'pushTask', {
        taskId: request.task.id,
        projectId: request.projectId,
        errorCode: enhanced.code,
      });
    }

    try {
      return await this.executeTaskPush(client, request);
    } catch (retryError) {
      return await this.pushFailureController.handleRetryError(
        request,
        this.toEnhancedError(retryError),
      );
    }
  }

  /** 执行任务推送操作 */
  private async doTaskPush(
    client: SupabaseClient,
    request: TaskPushRequest,
  ): Promise<boolean> {
    // throttle 超时会 abort 该信号，终止底层 REST 请求：
    // 幽灵写入在超时后于服务端 applied 会把用户随后的编辑打成假版本冲突
    const outcome = await this.throttle.execute(
      `push-task:${request.task.id}`,
      (signal) => this.executeThrottledTaskPush(client, request, signal),
      { priority: 'normal', retries: 0, timeout: REQUEST_THROTTLE_CONFIG.INDIVIDUAL_OPERATION_TIMEOUT }
    );

    if (outcome === 'blocked-by-tombstone') {
      if (request.fromRetryQueue || request.treatTombstoneAsPermanent) {
        throw new PermanentFailureError(
          'Task tombstone prevented remote upsert',
          new Error('Task tombstone prevented remote upsert'),
          { operation: 'pushTaskTombstone', taskId: request.task.id, projectId: request.projectId }
        );
      }
      return false;
    }

    if (outcome !== 'pushed') {
      return false;
    }

    this.retryQueueService.recordCircuitSuccess();
    this.syncStateService.advanceLastSyncTimeIfIdle(nowISO());
    this.recordTaskRpcWriteAudit(request);
    return true;
  }

  private async executeThrottledTaskPush(
    client: SupabaseClient,
    request: TaskPushRequest,
    signal?: AbortSignal,
  ): Promise<TaskPushExecutionOutcome> {
    if (!request.skipTombstoneCheck && await this.isTaskRemoteTombstoned(client, request, signal)) {
      return 'blocked-by-tombstone';
    }

    let outcome: TaskPushExecutionOutcome = 'not-pushed';
    await this.syncOpHelper.retryWithBackoff(async () => {
      outcome = await this.executeTaskPushAttempt(request, signal);
    });
    return outcome;
  }

  /** mock/旧 builder 不支持 abortSignal 时按原样返回（throttle 超时 abort 用）。 */
  private applyOptionalAbortSignal<Query>(query: Query, signal: AbortSignal | undefined): Query {
    if (!signal) return query;
    const abortable = query as Query & { abortSignal?: (signal: AbortSignal) => Query };
    return typeof abortable.abortSignal === 'function' ? abortable.abortSignal(signal) : query;
  }

  private async isTaskRemoteTombstoned(
    client: SupabaseClient,
    request: TaskPushRequest,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const tombstone = await this.readTaskRemoteTombstone(client, request, signal);
    if (!tombstone) {
      return false;
    }

    this.logger.info('pushTask: 跳过已删除任务（tombstone 防护）', {
      taskId: request.task.id,
      projectId: request.projectId,
    });
    return true;
  }

  private async readTaskRemoteTombstone(
    client: SupabaseClient,
    request: TaskPushRequest,
    signal?: AbortSignal,
  ): Promise<TaskTombstoneRow | null> {
    const { data: tombstone, error: tombstoneError } = await this.applyOptionalAbortSignal(
      client
        .from('task_tombstones')
        .select('task_id, project_id, deleted_at, deleted_by')
        .eq('task_id', request.task.id),
      signal,
    ).maybeSingle();

    if (tombstoneError) {
      throw supabaseErrorToError(tombstoneError);
    }
    return (tombstone as TaskTombstoneRow | null) ?? null;
  }

  private createRemoteTombstoneReplayConflict(
    fence: TaskActionQueueReplayFence,
    tombstone: TaskTombstoneRow,
  ): TaskActionQueueReplayResult {
    const remoteUpdatedAt = tombstone.deleted_at;
    const conflict = this.createRemoteNewerConflictError(
      fence.durableTask.id,
      fence.projectId,
      remoteUpdatedAt,
      'remote-tombstone',
      {
        operationId: fence.actionOperationId,
        localUpdatedAt: fence.durableTask.updatedAt ?? null,
        rpcReason: 'remote_tombstone_guard',
      },
    );
    conflict.message = '云端任务已删除，本地写入未应用';
    const details = (conflict as unknown as { details: Record<string, unknown> }).details;
    details.localEntity = fence.durableTask;
    details.remoteEntity = this.buildRemoteTombstoneTask(tombstone);
    details.remoteTombstone = { ...tombstone };
    details.remoteEvidenceKind = 'tombstone';
    this.logger.info('queue-only task replay observed remote tombstone', {
      taskId: fence.durableTask.id,
      projectId: fence.projectId,
      operationId: fence.actionOperationId,
      remoteDeletedAt: remoteUpdatedAt,
      remoteDeletedBy: tombstone.deleted_by,
    });
    return { outcome: 'conflict', error: conflict };
  }

  private buildRemoteTombstoneTask(tombstone: TaskTombstoneRow): Task {
    return {
      id: tombstone.task_id,
      title: '',
      content: '',
      stage: null,
      parentId: null,
      order: 0,
      rank: 0,
      status: 'active',
      x: 0,
      y: 0,
      createdDate: tombstone.deleted_at,
      updatedAt: tombstone.deleted_at,
      displayId: '',
      deletedAt: tombstone.deleted_at,
    };
  }

  private async executeTaskPushAttempt(
    request: TaskPushRequest,
    signal?: AbortSignal,
  ): Promise<TaskPushExecutionOutcome> {
    signal?.throwIfAborted();
    await this.primeTaskSyncRpcCapability();
    signal?.throwIfAborted();

    if (this.syncRpcClient?.isClientRejected() === true) {
      return await this.blockTaskPushForRejectedClient(request);
    }

    if (!this.shouldUseSyncRpc()) {
      return await this.deferTaskPushForUnavailableSyncRpc(request);
    }

    if (!request.operationId) {
      await this.deferTaskPushMissingOperationId(request);
      return 'blocked-by-sync-rpc';
    }

    const pushed = await this.pushTaskViaSyncRpc(request, signal);
    return pushed ? 'pushed' : 'blocked-by-sync-rpc';
  }

  /** sync RPC 探测判定客户端已过期：停止云端写入，非回放路径保留到 RetryQueue。 */
  private async blockTaskPushForRejectedClient(request: TaskPushRequest): Promise<TaskPushExecutionOutcome> {
    this.reportTaskSyncRpcClientRejected('pushTask', {
      taskId: request.task.id,
      projectId: request.projectId,
    });
    if (request.fromRetryQueue) {
      throw createRetryDeferredError(
        'Task sync RPC client was rejected; keeping the original RetryQueue item.',
      );
    }
    await this.safeAddToRetryQueue(
      'task',
      'upsert',
      request.task,
      request.projectId,
      request.sourceUserId,
      false,
      request.writeIntent,
      request.operationId,
    );
    return 'blocked-by-sync-rpc';
  }

  private async deferTaskPushForUnavailableSyncRpc(
    request: TaskPushRequest,
  ): Promise<TaskPushExecutionOutcome> {
    this.logger.warn('pushTask: sync RPC 不可用，已禁止 tasks 直接写入', {
      taskId: request.task.id,
      projectId: request.projectId,
      fromRetryQueue: request.fromRetryQueue,
    });

    if (request.fromRetryQueue) {
      throw createRetryDeferredError(
        'Task sync RPC is unavailable; keeping the original RetryQueue item.',
      );
    }

    await this.safeAddToRetryQueue(
      'task',
      'upsert',
      request.task,
      request.projectId,
      request.sourceUserId,
      false,
      request.writeIntent,
      request.operationId ?? this.createSyncRpcOperationId(),
    );
    return 'blocked-by-sync-rpc';
  }

  private async deferTaskPushMissingOperationId(request: TaskPushRequest): Promise<void> {
    this.logger.warn('pushTask: 缺少 operationId，已延后到 RetryQueue 以避免临时 RPC 幂等键', {
      taskId: request.task.id,
      projectId: request.projectId,
      fromRetryQueue: request.fromRetryQueue,
    });

    if (request.fromRetryQueue) {
      throw createRetryDeferredError(
        'Task retry item is missing operationId; keeping it in RetryQueue until repair can persist.',
      );
    }

    await this.safeAddToRetryQueue(
      'task',
      'upsert',
      request.task,
      request.projectId,
      request.sourceUserId,
      false,
      request.writeIntent,
      this.createSyncRpcOperationId(),
    );
  }

  private async pushTaskViaSyncRpc(request: TaskPushRequest, signal?: AbortSignal): Promise<boolean> {
    const operationId = request.operationId;
    if (!operationId) {
      this.logger.warn('pushTask: 缺少 operationId，拒绝直接调用 sync RPC', {
        taskId: request.task.id,
        projectId: request.projectId,
      });
      return false;
    }
    const requestVersion = captureSyncResponseVersion(request.task);
    const requestTaskSnapshot = structuredClone(request.task);
    const result = await this.syncRpcClient!.upsertTask({
      operationId,
      task: request.task,
      projectId: request.projectId,
      baseUpdatedAt: requestVersion.updatedAt,
      writeIntent: request.writeIntent,
      abortSignal: signal,
    });

    this.beginTaskRpcWriteAudit(request, operationId, result, requestVersion);
    try {
      signal?.throwIfAborted();
      const pushed = await this.handleTaskSyncRpcResult(
        result,
        request.task,
        request.projectId,
        requestVersion,
        request.fromRetryQueue,
        request.sourceUserId,
        request.writeIntent,
        operationId,
        request,
        true,
        requestTaskSnapshot,
      );
      if (!pushed) {
        this.recordTaskRpcWriteAudit(request);
      }
      return pushed;
    } catch (error) {
      this.recordTaskRpcWriteAudit(request);
      throw error;
    }
  }


  /** pushTask 失败的可观测性上报（日志 + Sentry，自动清洗 PII）。 */
  private reportPushTaskFailure(enhanced: EnhancedError, task: Task, projectId: string): void {
    if (enhanced.isRetryable) {
      this.logger.debug(`推送任务失败 (${enhanced.errorType})，已加入重试队列`, enhanced.message);
    } else {
      this.logger.error('推送任务失败', enhanced);
    }

    this.captureExceptionWithContext(enhanced, 'pushTask', {
      taskId: task.id,
      projectId,
      errorType: enhanced.errorType,
      isRetryable: enhanced.isRetryable
    });
  }

  /**
   * unknown-outcome（timeout/abort 后远端结果未知）任务写入的重放前探测（§5.2/§5.6）。
   *
   * 完整远端 payload 与本地写入意图一致时可安全结算；不一致时仅在 RPC 幂等边界
   * 可用时进入 replay。RPC 不可用或查询失败时保持 `unknown`，不得用时间戳或
   * 已退役的 REST CAS 边界冒充本次 payload 的身份证明。
   */
  async reconcileTaskPushUnknownOutcome(
    task: Task,
    projectId: string,
  ): Promise<RetryQueueUnknownOutcomeReconcileResult> {
    await this.primeTaskSyncRpcCapability();
    const syncRpcAvailable = this.shouldUseSyncRpc();
    const client = this.getSupabaseClient();
    if (!client) {
      return 'unknown';
    }
    return await this.reconcileTaskWriteAgainstRemote(client, task, projectId, syncRpcAvailable);
  }

  private async reconcileTaskWriteAgainstRemote(
    client: SupabaseClient,
    task: Task,
    projectId: string,
    syncRpcAvailable: boolean,
  ): Promise<RetryQueueUnknownOutcomeReconcileResult> {
    try {
      const { remoteRow, expectedRow } = await loadRemoteTaskWriteSnapshot(
        client,
        task,
        projectId,
        { timeoutMs: REQUEST_THROTTLE_CONFIG.INDIVIDUAL_OPERATION_TIMEOUT },
      );
      if (remoteRow && doesRemoteTaskMatchExpectedWrite(remoteRow, expectedRow)) {
        return 'settled';
      }
      if (syncRpcAvailable) {
        return 'replay';
      }

      this.logger.info('pushTask unknown-outcome 对账时 sync RPC 不可用，保持结果未知状态', {
        taskId: task.id,
        projectId,
        remoteRowFound: remoteRow !== null,
      });
      return 'unknown';
    } catch (error) {
      this.logger.info('pushTask unknown-outcome 对账查询失败，保持结果未知状态等待下一轮', {
        taskId: task.id,
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      return 'unknown';
    }
  }

}
