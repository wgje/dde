import { saveConflictWithNotification } from './project-conflict-notification.helpers';
import { Injectable, Injector, inject } from '@angular/core';
import {
  FocusConsoleSyncService,
  RetryQueueService,
  TaskSyncOperationsService,
  UserPreferencesSyncService,
} from '../core-bridge';
import { AUTH_CONFIG } from '../config/auth.config';
import {
  FocusSessionRecord,
  RoutineCompletionMutation,
} from '../models/parking-dock';
import type { Project, Task } from '../models';
import {
  buildAuthPendingRetryError,
  buildOperationError,
  buildTaskProcessorRetryError,
  buildTaskStructureReconciliationPendingRetryError,
  buildTaskSyncRetryError,
  isDeferredQueueError,
  resolveActionSourceUserId,
} from './action-queue-retry-errors';
import {
  resolveDeferredEntityId,
  type TaskRetryItem,
  wasTaskDeleteTransferredToRetryQueue as wasTaskDeleteTransferredToRetryQueuePure,
} from './action-queue-task-focus-processors.helpers';
import {
  resolveRemoteVersionConflictEvidence,
  type RemoteVersionConflictEvidence,
} from './action-queue-operation-conflict.helpers';
import { buildActionQueuePayloadSignature } from './action-queue-identity.helpers';
import {
  buildInvalidPendingTaskConflictEvidenceError,
  buildTaskConflictEvidencePendingError,
  buildTaskReplayIdentityConflictError,
  createPendingTaskConflictEvidence,
  readPendingTaskConflictEvidence,
  type PendingTaskConflictEvidence,
} from './action-queue-task-conflict-evidence.helpers';
import { createSyncReplayReconciliationError } from '../utils/sync-replay-reconciliation-error';
import {
  buildTaskStructureDeclarationFromReadback,
  parseTaskStructureOperationManifest,
} from './task-structure-operation-manifest.adapter';
import {
  assertCanonicalUuid,
  assertSha256Digest,
  buildTaskStructureKeepChildrenRpcPayload,
  parseTaskStructureKeepChildrenAppliedReceipt,
  parseTaskStructureKeepChildrenRestoreReceipt,
} from '../models/task-structure-keep-children-manifest';
import type { QueueProcessorContext } from './action-queue-processing.types';
import { ActionQueueService, type ActionQueueProcessorResult } from './action-queue.service';
import {
  FocusSessionPayload,
  PreferencePayload,
  QueuedAction,
  RoutineCompletionPayload,
  RoutineTaskPayload,
  TaskDeletePayload,
  TaskPayload,
} from './action-queue.types';
import { AuthService } from './auth.service';
import { ConflictStorageService } from './conflict-storage.service';
import type { ConflictRecord, OperationConflictActionType, OperationConflictRecord } from './conflict-storage.helpers';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { ToastService } from './toast.service';
import { UserSessionService } from './user-session.service';
import { isQueuedEntityWriteFenced, isStructuralSettlementPayload, resolveStructuralQueueWriteGate } from './structural-queue-write-gate';
type FocusSessionActionType = 'focus-session:create' | 'focus-session:update';
type RoutineTaskActionType = 'routine-task:create' | 'routine-task:update';
type RoutineCompletionActionType = 'routine-completion:create' | 'routine-completion:update';

// Date.parse compares offset-adjusted milliseconds. PostgreSQL retains another three digits.
function matchesTaskOnlyDeletionInstant(value: unknown, expected: string): boolean {
  if (typeof value !== 'string' || Date.parse(value) !== Date.parse(expected)) return false;
  const remainingPrecision = (timestamp: string): string =>
    (timestamp.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i)?.[1] ?? '').padEnd(6, '0').slice(3);
  return remainingPrecision(value) === remainingPrecision(expected);
}

type TaskConflictPersistenceResult =
  | { status: 'saved' }
  | { status: 'stale' }
  | { status: 'unsupported' }
  | { status: 'persistence-failed'; evidence: PendingTaskConflictEvidence };

@Injectable({
  providedIn: 'root'
})
export class ActionQueueTaskFocusProcessorsService {
  private readonly loggerService = inject(LoggerService);
  private readonly logger = this.loggerService.category('ActionQueueTaskFocusProcessors');
  private readonly actionQueue = inject(ActionQueueService);
  private readonly taskSyncOps = inject(TaskSyncOperationsService);
  private readonly userPrefsSync = inject(UserPreferencesSyncService);
  private readonly focusConsoleSync = inject(FocusConsoleSyncService);
  private readonly retryQueue = inject(RetryQueueService);
  private readonly projectState = inject(ProjectStateService);
  private readonly authService = inject(AuthService);
  private readonly conflictStorage = inject(ConflictStorageService);
  private readonly toast = inject(ToastService);
  private readonly injector = inject(Injector);
  private legacyQueueWarningShown = false;

  setupProcessors(): void {
    this.setupTaskProcessors();
    this.setupPreferenceProcessors();
    this.setupFocusConsoleProcessors();
  }

  private deferAuthPending(
    action: QueuedAction,
    actionType: string,
    ...entityIdCandidates: unknown[]
  ): ActionQueueProcessorResult {
    return this.actionQueue.deferRetry(
      buildAuthPendingRetryError(
        actionType,
        resolveDeferredEntityId(action, ...entityIdCandidates),
      ),
    );
  }

  private logProcessorFailure(actionType: string, error: unknown, context?: Record<string, unknown>): void {
    if (isDeferredQueueError(error)) {
      const deferredReason = (error as { details?: Record<string, unknown> } | null)?.details?.['reason'];
      const retryContext = deferredReason === 'browser-network-suspended'
        ? '浏览器恢复中'
        : '等待可重试条件';
      this.logger.debug(`${actionType} 延后重试（${retryContext}）`, { error, ...context });
      return;
    }

    this.logger.error(`${actionType} 异常`, { error, ...context });
  }

  private markRemoteActionSuccess(actionId: string): true {
    this.actionQueue.markActionSyncedRemotely(actionId);
    return true;
  }

  private resolveQueueOwnerUserId(sourceUserId?: string | null): string {
    return resolveActionSourceUserId(sourceUserId, this.authService.currentUserId())
      ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  private getTaskRetryItem(taskId: string, sourceUserId?: string | null): TaskRetryItem | undefined {
    return this.retryQueue.findItemForOwner(
      'task',
      taskId,
      this.resolveQueueOwnerUserId(sourceUserId),
    ) as TaskRetryItem | undefined;
  }

  private wasTaskDeleteTransferredToRetryQueue(payload: TaskDeletePayload, operationId?: string): boolean {
    return wasTaskDeleteTransferredToRetryQueuePure(
      this.getTaskRetryItem(payload.taskId, payload.sourceUserId),
      payload,
      operationId,
    );
  }

  private async hasConflictingOwnerHints(
    action: QueuedAction,
    actionType: string,
    processorContext: QueueProcessorContext | undefined,
    ...candidates: Array<string | null | undefined>
  ): Promise<boolean | undefined> {
    const ownerHints = [...new Set(candidates.filter((candidate): candidate is string =>
      typeof candidate === 'string' && candidate.length > 0
    ))];
    if (ownerHints.length <= 1) {
      return undefined;
    }

    return await this.quarantineLegacyQueueAction(
      action,
      `${actionType} 队列 owner 元数据冲突 (${ownerHints.join(' vs ')})，已转入失败记录`,
      processorContext,
    );
  }

  private async shouldStopUserScopedQueueAction(
    action: QueuedAction,
    currentUserId: string,
    actionType: string,
    sourceUserId: string | null,
    processorContext?: QueueProcessorContext,
  ): Promise<boolean | undefined> {
    if (currentUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      this.logger.warn(`${actionType} 跳过：本地模式不进入云端队列`);
      return true;
    }

    if (sourceUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return await this.quarantineLegacyQueueAction(
        action,
        `${actionType} legacy local-user 队列项禁止自动上云，请人工确认后重试`,
        processorContext,
      );
    }

    if (!sourceUserId) {
      return await this.quarantineLegacyQueueAction(
        action,
        `${actionType} legacy 队列项缺少来源元数据，无法安全判断归属，已转入失败记录`,
        processorContext,
      );
    }

    if (sourceUserId !== currentUserId) {
      return await this.quarantineLegacyQueueAction(
        action,
        `${actionType} 队列来源用户 ${sourceUserId} 与当前账号 ${currentUserId} 不匹配，已转入失败记录`,
        processorContext,
      );
    }

    return undefined;
  }

  private setupTaskProcessors(): void {
    this.actionQueue.registerProcessor('task:create', async (action, context) => {
      return this.processTaskUpsert(action, 'task:create', context);
    });

    this.actionQueue.registerProcessor('task:update', async (action, context) => {
      return this.processTaskUpsert(action, 'task:update', context);
    });

    this.actionQueue.registerProcessor('task:delete', async (action, context) => {
      return this.processTaskDelete(action, context);
    });
  }

  private async processTaskUpsert(
    action: QueuedAction,
    actionType: 'task:create' | 'task:update',
    context?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    const payload = action.payload as TaskPayload;
    const userId = this.authService.currentUserId();
    if (!userId) {
      this.logger.warn(`${actionType} 延后：用户认证状态尚未就绪`);
      return this.actionQueue.deferRetry(buildAuthPendingRetryError(actionType, payload.task.id));
    }

    const leaseSignal = context?.leaseSignal;
    if ((!leaseSignal || leaseSignal.aborted) && typeof payload.sourceUserId === 'string') return this.deferTaskReplay(actionType, payload);
    const mutationType = actionType === 'task:create' ? 'create' : 'update';
    const stop = await this.shouldStopTaskMutation(action, userId, payload, mutationType, context);
    if (stop !== undefined) return stop;
    if (!leaseSignal || leaseSignal.aborted) return this.deferTaskReplay(actionType, payload);
    const isFenceCurrent = this.createTaskReplayFence(action, payload, userId, context!);
    if (!isFenceCurrent()) return this.deferTaskReplay(actionType, payload);
    const pendingConflict = readPendingTaskConflictEvidence({
      action,
      payload,
      actionType,
      expectedOwnerUserId: userId,
    });
    if (pendingConflict.status === 'invalid') {
      return this.actionQueue.failRetry(buildInvalidPendingTaskConflictEvidenceError({
        actionId: action.id,
        operationId: action.operationId ?? '',
        taskId: payload.task.id,
        projectId: payload.projectId,
        actionType,
        validationReason: pendingConflict.reason,
      }));
    }
    if (pendingConflict.status === 'valid') {
      return await this.flushPendingTaskConflictEvidence(
        action,
        actionType,
        pendingConflict.evidence,
        isFenceCurrent,
      );
    }
    // 结构计划依赖的 preimage 不允许被普通 task replay 改写；结算 action 自身豁免。
    if (!isStructuralSettlementPayload(payload)) {
      const gateStop = this.structuralQueueWriteGateStop(actionType, payload.task.id, payload.projectId, userId);
      if (gateStop) return gateStop;
    }
    try {
      return payload.structureTaskOnlyRestore
        ? await this.flushTaskTaskOnlyRestore(action, payload, leaseSignal, isFenceCurrent)
        : payload.structureRestore
          ? await this.flushTaskStructureRestore(action, payload.structureRestore, leaseSignal, isFenceCurrent)
          : await this.flushTaskUpsert(action, payload, actionType, leaseSignal, isFenceCurrent);
    } catch (error) {
      if (!isFenceCurrent()) return this.deferTaskReplay(actionType, payload);
      this.logProcessorFailure(actionType, error, { taskId: payload.task.id, projectId: payload.projectId });
      throw error;
    }
  }

  private async flushTaskUpsert(
    action: QueuedAction,
    payload: TaskPayload,
    actionType: 'task:create' | 'task:update',
    leaseSignal: AbortSignal,
    isFenceCurrent: () => boolean,
  ): Promise<ActionQueueProcessorResult> {
    const result = await this.taskSyncOps.pushTaskFromActionQueue({
      actionId: action.id,
      actionOperationId: action.operationId ?? '',
      task: payload.task,
      projectId: payload.projectId,
      sourceUserId: payload.sourceUserId ?? '',
      writeIntent: payload.writeIntent,
      ...(payload.recoveryBaseUpdatedAt !== undefined ? { recoveryBaseUpdatedAt: payload.recoveryBaseUpdatedAt } : {}),
      leaseSignal,
      isFenceCurrent,
    });
    if (!isFenceCurrent()) return this.deferTaskReplay(actionType, payload);
    if (result.outcome === 'applied') {
      return this.markRemoteActionSuccess(action.id);
    }
    if (result.outcome === 'converged') {
      this.actionQueue.markActionResolvedWithoutRemote(action.id);
      return true;
    }
    if (result.outcome === 'handoff') return true;
    if (result.outcome === 'blocked') {
      return this.actionQueue.failRetry(buildTaskReplayIdentityConflictError({
        actionId: action.id,
        operationId: action.operationId ?? '',
        actionType,
        taskId: payload.task.id,
        projectId: payload.projectId,
        sourceUserId: payload.sourceUserId,
        writeIntent: payload.writeIntent,
        conflictKind: result.reason,
        retryCandidates: result.retryCandidates ?? [],
      }));
    }
    if (result.outcome === 'deferred'
      && (result.reason === 'remote-outcome-unknown' || result.reason === 'handoff-deferred')) {
      // Remote/handoff state is not yet durable: keep the original action and wait
      // at the reconciliation cadence before the next authoritative preflight.
      // Never turn either failure into a generic 1s hot loop.
      return this.actionQueue.deferRetry(createSyncReplayReconciliationError(
        action.operationId ?? '',
        {
          reason: result.reason === 'remote-outcome-unknown'
            ? 'remote_outcome_unknown'
            : 'handoff_deferred',
          diagnostics: result.diagnostics,
        },
      ));
    }
    if (result.outcome === 'conflict') {
      const persistence = await this.persistTaskOperationConflict(
        action,
        payload,
        actionType,
        result.error,
        isFenceCurrent,
      );
      if (!isFenceCurrent() || persistence.status === 'stale') {
        return this.deferTaskReplay(actionType, payload);
      }
      if (persistence.status === 'saved') {
        this.actionQueue.markActionResolvedWithoutRemote(action.id);
        return true;
      }
      if (persistence.status === 'unsupported') {
        return this.actionQueue.failRetry(buildInvalidPendingTaskConflictEvidenceError({
          actionId: action.id,
          operationId: action.operationId ?? '',
          taskId: payload.task.id,
          projectId: payload.projectId,
          actionType,
          validationReason: 'unsupported-conflict-evidence',
        }));
      }
      return this.deferPendingTaskConflictEvidence(action, actionType, persistence.evidence);
    }
    return this.deferTaskReplay(actionType, payload);
  }

  private async flushPendingTaskConflictEvidence(
    action: QueuedAction,
    actionType: 'task:create' | 'task:update',
    evidence: PendingTaskConflictEvidence,
    isFenceCurrent: () => boolean,
  ): Promise<ActionQueueProcessorResult> {
    const persistence = await this.savePendingTaskConflictEvidence(evidence, isFenceCurrent);
    const payload = action.payload as TaskPayload;
    if (!isFenceCurrent() || persistence === 'stale') return this.deferTaskReplay(actionType, payload);
    if (persistence === 'saved') {
      this.actionQueue.markActionResolvedWithoutRemote(action.id);
      return true;
    }
    return this.deferPendingTaskConflictEvidence(action, actionType, evidence);
  }

  private deferPendingTaskConflictEvidence(
    action: QueuedAction,
    actionType: 'task:create' | 'task:update',
    evidence: PendingTaskConflictEvidence,
  ): ActionQueueProcessorResult {
    try {
      return this.actionQueue.deferRetry(buildTaskConflictEvidencePendingError(evidence));
    } catch (error) {
      this.logger.error('冲突证据恢复压缩失败，转入永久隔离', {
        actionId: action.id,
        operationId: action.operationId,
        error,
      });
      return this.actionQueue.failRetry(buildInvalidPendingTaskConflictEvidenceError({
        actionId: action.id,
        operationId: action.operationId ?? '',
        taskId: evidence.conflict.entityId,
        projectId: evidence.projectId,
        actionType,
        validationReason: 'evidence-serialization-failed',
      }));
    }
  }

  private async savePendingTaskConflictEvidence(
    evidence: PendingTaskConflictEvidence,
    isCurrent: () => boolean,
  ): Promise<'saved' | 'stale' | 'failed'> {
    const attemptedTask = evidence.conflict.localEntity as Task;
    const conflictDetails = this.asEvidenceDetails(evidence.conflict.details);
    const currentLocalEntity = conflictDetails['currentLocalEntity'];
    const localTask = conflictDetails['localSnapshotSource'] === 'current-store'
      && currentLocalEntity && typeof currentLocalEntity === 'object'
      ? currentLocalEntity as Task
      : attemptedTask;
    const currentProject = this.projectState.getProjectWithCurrentData(evidence.projectId);
    const localProject = currentProject
      ? this.buildTaskConflictProject({
        task: localTask,
        projectId: evidence.projectId,
        sourceUserId: evidence.ownerUserId,
      }, currentProject)
      : this.buildTaskConflictProject({
        task: localTask,
        projectId: evidence.projectId,
        sourceUserId: evidence.ownerUserId,
      }, null);
    if (!currentProject) localProject.version = evidence.localVersion;
    const record: ConflictRecord = {
      projectId: evidence.projectId,
      ownerUserId: evidence.ownerUserId,
      localProject,
      conflictedAt: evidence.conflictedAt,
      localVersion: localProject.version ?? evidence.localVersion,
      reason: 'version_mismatch',
      acknowledged: false,
      operationConflicts: [evidence.conflict],
    };
    try {
      const saved = await saveConflictWithNotification(
        record,
        this.conflictStorage,
        (title, message) => this.toast.warning(title, message),
        isCurrent,
        { pendingTaskDeleteIntent: 'preserve' },
      );
      return !isCurrent() ? 'stale' : saved ? 'saved' : 'failed';
    } catch (saveError) {
      this.logger.error('待恢复的冲突证据再次保存失败，保留原 ActionQueue 项与证据', {
        error: saveError,
        actionId: evidence.actionId,
        operationId: evidence.operationId,
        taskId: evidence.conflict.entityId,
        projectId: evidence.projectId,
      });
      return isCurrent() ? 'failed' : 'stale';
    }
  }

  /** 队列 replay 的结构写入门：只拦精确匹配的 task；unknown 状态 fail closed，保留原 payload/operationId。 */
  private structuralQueueWriteGateStop(
    actionType: 'task:create' | 'task:update' | 'task:delete',
    taskId: string,
    projectId: string,
    ownerUserId: string,
  ): ActionQueueProcessorResult | null {
    const gate = resolveStructuralQueueWriteGate(this.actionQueue, projectId, ownerUserId);
    if (!isQueuedEntityWriteFenced(gate, { taskId })) return null;
    this.logger.info(`${actionType} 延后：结构计划持有该 task 的 preimage`, {
      taskId,
      projectId,
      gate: gate.state,
    });
    return this.actionQueue.deferRetry(buildTaskSyncRetryError(actionType, taskId, projectId));
  }
  private deferTaskReplay(
    actionType: 'task:create' | 'task:update',
    payload: TaskPayload,
  ): ActionQueueProcessorResult {
    return this.actionQueue.deferRetry(
      buildTaskSyncRetryError(actionType, payload.task.id, payload.projectId),
    );
  }

  private createTaskReplayFence(
    action: QueuedAction,
    payload: TaskPayload,
    ownerUserId: string,
    context: QueueProcessorContext,
  ): () => boolean {
    const { id: actionId, operationId, type: queuedActionType } = action;
    const payloadSignature = buildActionQueuePayloadSignature(action.payload);
    const queueGeneration = this.actionQueue.getCurrentQueueViewGeneration();
    const projectGeneration = this.actionQueue.getProjectMutationViewGeneration(
      payload.projectId,
      ownerUserId,
    );
    const userSession = this.injector.get(UserSessionService, null);
    const sessionGeneration = userSession?.getCurrentSessionGeneration() ?? -1;
    const authFence = this.authService.captureAuthIdentityFence();
    let stale = false;
    return () => {
      stale ||= context.leaseSignal?.aborted !== false
        || context.isCurrent?.() !== true
        || action.id !== actionId
        || typeof actionId !== 'string'
        || actionId.length === 0
        || action.operationId !== operationId
        || typeof operationId !== 'string'
        || operationId.length === 0
        || action.type !== queuedActionType
        || action.entityType !== 'task'
        || action.entityId !== payload.task.id
        || payload.sourceUserId !== ownerUserId
        || payloadSignature !== buildActionQueuePayloadSignature(action.payload)
        || this.authService.currentUserId() !== ownerUserId
        || this.authService.captureAuthIdentityFence() !== authFence
        || userSession?.isSessionContextCurrent(sessionGeneration, ownerUserId) !== true
        || !this.actionQueue.isQueueViewCurrent(queueGeneration, ownerUserId)
        || this.actionQueue.getProjectMutationViewGeneration(payload.projectId, ownerUserId)
          !== projectGeneration;
      return !stale;
    };
  }

  private createTaskDeleteReplayFence(
    action: QueuedAction,
    payload: TaskDeletePayload,
    ownerUserId: string,
    context: QueueProcessorContext,
  ): (options?: { allowPreflightBindingMismatch?: boolean }) => boolean {
    const { id: actionId, operationId, type: queuedActionType } = action;
    const payloadSignature = buildActionQueuePayloadSignature(action.payload);
    const queueGeneration = this.actionQueue.getCurrentQueueViewGeneration();
    const projectGeneration = this.actionQueue.getProjectMutationViewGeneration(
      payload.projectId,
      ownerUserId,
    );
    const userSession = this.injector.get(UserSessionService, null);
    const sessionGeneration = userSession?.getCurrentSessionGeneration() ?? -1;
    const authFence = this.authService.captureAuthIdentityFence();
    let stale = false;
    return (options?: { allowPreflightBindingMismatch?: boolean }) => {
      stale ||= context.leaseSignal?.aborted !== false
        || context.isCurrent?.() !== true
        || action.id !== actionId
        || typeof actionId !== 'string'
        || actionId.length === 0
        || action.operationId !== operationId
        || typeof operationId !== 'string'
        || operationId.length === 0
        || action.type !== queuedActionType
        || action.entityType !== 'task'
        || action.entityId !== payload.taskId
        || (!options?.allowPreflightBindingMismatch && payload.sourceUserId !== ownerUserId)
        || payloadSignature !== buildActionQueuePayloadSignature(action.payload)
        || this.authService.currentUserId() !== ownerUserId
        || this.authService.captureAuthIdentityFence() !== authFence
        || userSession?.isSessionContextCurrent(sessionGeneration, ownerUserId) !== true
        || !this.actionQueue.isQueueViewCurrent(queueGeneration, ownerUserId)
        || this.actionQueue.getProjectMutationViewGeneration(payload.projectId, ownerUserId)
          !== projectGeneration;
      return !stale;
    };
  }

  private async persistTaskOperationConflict(
    action: QueuedAction,
    payload: TaskPayload,
    actionType: 'task:create' | 'task:update',
    error: unknown,
    isCurrent: () => boolean,
  ): Promise<TaskConflictPersistenceResult> {
    const evidence = resolveRemoteVersionConflictEvidence(error, [
      'TASK_REMOTE_NEWER',
      'TASK_REMOTE_TOMBSTONE_NEWER',
    ]);
    if (!evidence) {
      return { status: 'unsupported' };
    }

    const conflictedAt = new Date().toISOString();
    const currentProject = this.projectState.getProjectWithCurrentData(payload.projectId);
    const currentLocalEntity = currentProject?.tasks?.find(task => task.id === payload.task.id) ?? null;
    const attemptedPayloadIsNewer = !currentLocalEntity
      || this.isAttemptedTaskNewer(payload.task, currentLocalEntity);
    const localProject = this.buildTaskConflictProject(payload, currentProject);
    const ownerUserId = payload.sourceUserId ?? this.authService.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const operationConflict = this.buildTaskOperationConflict({
      action,
      payload,
      actionType,
      evidence,
      conflictedAt,
      currentLocalEntity,
      attemptedPayloadIsNewer,
    });
    const pendingEvidence = createPendingTaskConflictEvidence({
      ownerUserId,
      projectId: payload.projectId,
      actionId: action.id,
      actionType,
      operationId: action.operationId ?? '',
      conflictedAt,
      localVersion: localProject.version ?? 0,
      conflict: operationConflict,
    });
    try {
      const saved = await saveConflictWithNotification({
        projectId: payload.projectId,
        ownerUserId,
        localProject,
        conflictedAt,
        localVersion: localProject.version ?? 0,
        reason: 'version_mismatch',
        acknowledged: false,
        operationConflicts: [operationConflict],
      }, this.conflictStorage, (title, message) => this.toast.warning(title, message), isCurrent,
      { pendingTaskDeleteIntent: 'preserve' });
      if (!isCurrent()) return { status: 'stale' };
      return saved
        ? { status: 'saved' }
        : { status: 'persistence-failed', evidence: pendingEvidence };
    } catch (saveError) {
      if (!isCurrent()) return { status: 'stale' };
      this.logger.error(`${actionType} 冲突证据保存失败，保留原操作与双方快照等待恢复`, {
        error: saveError,
        actionId: action.id,
        operationId: action.operationId,
        taskId: payload.task.id,
        projectId: payload.projectId,
      });
      return { status: 'persistence-failed', evidence: pendingEvidence };
    }
  }

  private buildTaskOperationConflict(input: {
    action: QueuedAction;
    payload: TaskPayload;
    actionType: 'task:create' | 'task:update';
    evidence: RemoteVersionConflictEvidence;
    conflictedAt: string;
    currentLocalEntity: Task | null;
    attemptedPayloadIsNewer: boolean;
  }): OperationConflictRecord {
    const {
      action, payload, actionType, evidence, conflictedAt,
      currentLocalEntity, attemptedPayloadIsNewer,
    } = input;
    const currentStoreNewer = !!currentLocalEntity && !attemptedPayloadIsNewer;
    return {
      actionId: action.id,
      actionType: actionType as OperationConflictActionType,
      entityType: 'task',
      entityId: payload.task.id,
      projectId: payload.projectId,
      operationId: action.operationId,
      // 精确的尝试写入 payload；即使当前 Store 更新也原样保留。
      localEntity: payload.task,
      remoteEntity: evidence.remoteEntity,
      code: evidence.code,
      message: evidence.message,
      details: {
        ...this.asEvidenceDetails(evidence.details),
        // 两个版本分开保存：尝试写入 + 更新的当前 Store 版本，供恢复/解释。
        attemptedEntity: payload.task,
        ...(currentStoreNewer && currentLocalEntity ? { currentLocalEntity } : {}),
        currentStoreNewer,
        localSnapshotSource: currentLocalEntity
          ? (attemptedPayloadIsNewer ? 'attempted-payload' : 'current-store')
          : 'attempted-payload',
      },
      conflictedAt,
      reason: evidence.reason,
    };
  }

  private buildTaskConflictProject(
    payload: TaskPayload,
    currentProject?: Project | null,
  ): Project {
    if (currentProject) {
      return {
        ...currentProject,
        tasks: this.upsertTaskConflictSnapshot(currentProject.tasks ?? [], payload.task),
        connections: currentProject.connections ?? [],
      };
    }

    const now = new Date().toISOString();
    return {
      id: payload.projectId,
      name: '',
      description: '',
      createdDate: payload.task.createdDate ?? now,
      updatedAt: payload.task.updatedAt ?? now,
      version: 0,
      tasks: [payload.task],
      connections: [],
    };
  }

  private upsertTaskConflictSnapshot(tasks: Task[], attemptedTask: Task): Task[] {
    const existingIndex = tasks.findIndex(task => task.id === attemptedTask.id);
    if (existingIndex < 0) {
      return [...tasks, attemptedTask];
    }

    const currentTask = tasks[existingIndex];
    // 当前 Store 更新（或时间无法证明 attempted 更新）时保留 Store 版本，
    // 不用陈旧队列 payload 覆盖最新本地投影；attempted 版本仍在 operationConflicts 中。
    if (!this.isAttemptedTaskNewer(attemptedTask, currentTask)) {
      return tasks;
    }

    return tasks.map(task => task.id === attemptedTask.id ? attemptedTask : task);
  }

  /**
   * 仅当 attempted.updatedAt 严格晚于当前 Store 版本时，才允许替换 localProject 中的任务。
   * 时间缺失、相等或无法解析时保留当前 Store，避免证据保存造成本地投影回退。
   */
  private isAttemptedTaskNewer(attempted: Task, current: Task): boolean {
    const attemptedAt = typeof attempted.updatedAt === 'string'
      ? Date.parse(attempted.updatedAt) : Number.NaN;
    const currentAt = typeof current.updatedAt === 'string'
      ? Date.parse(current.updatedAt) : Number.NaN;
    return Number.isFinite(attemptedAt) && Number.isFinite(currentAt) && attemptedAt > currentAt;
  }

  private asEvidenceDetails(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  }

  private async processTaskDelete(
    action: QueuedAction,
    context?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    const payload = action.payload as TaskDeletePayload;
    const userId = this.authService.currentUserId();
    if (!userId) {
      this.logger.warn('task:delete 延后：用户认证状态尚未就绪');
      return this.actionQueue.deferRetry(buildAuthPendingRetryError('task:delete', payload.taskId));
    }
    const fenceContext: QueueProcessorContext = {
      leaseSignal: context?.leaseSignal ?? new AbortController().signal,
      isCurrent: context?.isCurrent ?? (() => true),
    };
    const isFenceCurrent = this.createTaskDeleteReplayFence(action, payload, userId, fenceContext);
    const stale = (): ActionQueueProcessorResult => this.actionQueue.deferRetry(
      buildTaskSyncRetryError('task:delete', payload.taskId, payload.projectId),
    );
    const isPreflightFenceCurrent = () => isFenceCurrent({
      allowPreflightBindingMismatch: true,
    });
    if (!isPreflightFenceCurrent()) return stale();

    const stop = await this.shouldStopTaskDelete(action, userId, payload, fenceContext);
    if (!isPreflightFenceCurrent()) return stale();
    if (stop !== undefined) {
      return stop;
    }
    if (!isFenceCurrent()) return stale();
    // keep-children 结算自身豁免；其余 task:delete 命中栅栏时必须延后回放。
    if (!isStructuralSettlementPayload(payload)) {
      const gateStop = this.structuralQueueWriteGateStop('task:delete', payload.taskId, payload.projectId, userId);
      if (gateStop) return gateStop;
    }

    try {
      if (payload.structureKeepChildren) {
        const structuralResult = await this.flushTaskStructureDelete(
          payload, payload.structureKeepChildren, action, fenceContext.leaseSignal, isFenceCurrent,
        );
        if (!isFenceCurrent()) {
          return this.actionQueue.deferRetry(
            buildTaskSyncRetryError('task:delete', payload.taskId, payload.projectId),
          );
        }
        if (structuralResult === true) return this.markRemoteActionSuccess(action.id);
        // Structural keep-children deletes must never fall back to a legacy task-only delete.
        return structuralResult;
      }
      const detailed = typeof this.taskSyncOps.deleteTaskForReplay === 'function'
        ? await this.taskSyncOps.deleteTaskForReplay(payload.taskId, payload.projectId, userId,
          payload.baseUpdatedAt, action.operationId!)
        : null;
      const success = detailed ? detailed.success : await this.taskSyncOps.deleteTask(
        payload.taskId,
        payload.projectId,
        payload.sourceUserId,
        false,
        payload.baseUpdatedAt,
        action.operationId,
      );
      if (!isFenceCurrent()) {
        return this.actionQueue.deferRetry(
          buildTaskSyncRetryError('task:delete', payload.taskId, payload.projectId),
        );
      }
      if (success) {
        return this.markRemoteActionSuccess(action.id);
      }
      if (detailed?.conflictPersisted === true
        && detailed.conflictTaskIds?.includes(payload.taskId)) {
        this.actionQueue.markActionResolvedWithoutRemote(action.id);
        return true;
      }
      if (this.wasTaskDeleteTransferredToRetryQueue(payload, action.operationId)) {
        this.logger.info('task:delete 已转交 RetryQueue，当前 ActionQueue 项视为完成', {
          taskId: payload.taskId,
          projectId: payload.projectId,
        });
        return true;
      }
      return this.actionQueue.failRetry(
        buildTaskSyncRetryError('task:delete', payload.taskId, payload.projectId),
      );
    } catch (error) {
      if (!isFenceCurrent()) {
        return this.actionQueue.deferRetry(
          buildTaskSyncRetryError('task:delete', payload.taskId, payload.projectId),
        );
      }
      this.logProcessorFailure('task:delete', error, { taskId: payload.taskId, projectId: payload.projectId });
      return this.actionQueue.failRetry(
        buildTaskProcessorRetryError(error, 'task:delete', payload.taskId, payload.projectId),
      );
    }
  }

  private async flushTaskStructureDelete(
    payload: TaskDeletePayload,
    plan: NonNullable<TaskDeletePayload['structureKeepChildren']>,
    action: QueuedAction,
    signal?: AbortSignal,
    isCurrent: () => boolean = () => true,
  ): Promise<ActionQueueProcessorResult> {
    if (!action.operationId) throw new Error('task structure delete requires operationId');
    const stale = (): ActionQueueProcessorResult => this.actionQueue.deferRetry(
      buildTaskSyncRetryError('task:delete', payload.taskId, payload.projectId),
    );

    // ACK-loss replay: the operation manifest, not the current row, is the
    // idempotency source. Re-reading after a lost ACK would observe the
    // postimage and could never match the declared preimage again.
    const existing = await this.taskSyncOps.getTaskStructureOperation(action.operationId, signal);
    if (!isCurrent()) return stale();
    if (existing.status === 'ok') {
      const manifest = parseTaskStructureOperationManifest(
        existing, plan, action.operationId, 'forward',
      );
      this.logger.info('结构删除已由 operation manifest 结算，跳过 preimage 重建', {
        operationId: action.operationId,
        taskId: payload.taskId,
        manifestStatus: manifest.manifestStatus,
      });
      return true;
    }
    if (existing.status !== 'rejected' || existing.reason !== 'manifest_not_found') {
      throw new Error(`structure manifest read failed: ${existing.status}/${existing.reason ?? 'unknown'}`);
    }

    const taskIds = plan.members.map(member => member.taskId);
    const read = await this.taskSyncOps.readTaskStructureMembers(
      plan.projectId, taskIds, action.operationId, signal,
    );
    if (!isCurrent()) return stale();
    if (read.status !== 'ok') {
      throw new Error(`structure preimage read failed: ${read.status}/${read.reason ?? 'unknown'}`);
    }
    const declaration = buildTaskStructureDeclarationFromReadback(read, plan, action.operationId);
    const result = await this.taskSyncOps.applyTaskStructureKeepChildren(
      buildTaskStructureKeepChildrenRpcPayload(declaration), signal,
    );
    if (!isCurrent()) return stale();
    if (result.status === 'applied' || result.status === 'idempotent-replay') {
      // The declaration (including its exact connection set) is the sole expected
      // binding for the forward receipt; a bare parse would accept a substituted peer.
      parseTaskStructureKeepChildrenAppliedReceipt(result.raw, declaration);
      return true;
    }
    if (result.reason === 'operation_already_restored') {
      const replay = await this.taskSyncOps.getTaskStructureOperation(action.operationId, signal);
      if (!isCurrent()) return stale();
      const manifest = parseTaskStructureOperationManifest(
        replay, plan, action.operationId, 'forward',
      );
      if (manifest.manifestStatus !== 'restored') {
        throw new Error('operation_already_restored did not resolve to restored manifest');
      }
      return true;
    }
    throw new Error(`structure keep-children rejected: ${result.status}/${result.reason ?? 'unknown'}`);
  }

  private async flushTaskTaskOnlyRestore(
    action: QueuedAction,
    payload: TaskPayload,
    signal?: AbortSignal,
    isCurrent: () => boolean = () => true,
  ): Promise<ActionQueueProcessorResult> {
    if (!action.operationId) throw new Error('task-only restore requires operationId');
    const binding = payload.structureTaskOnlyRestore;
    if (!binding) throw new Error('task-only restore binding missing');
    const stale = (): ActionQueueProcessorResult => this.actionQueue.deferRetry(
      buildTaskSyncRetryError('task:update', binding.deletedTaskId, payload.projectId),
    );

    const operation = await this.taskSyncOps.getTaskStructureOperation(binding.operationId, signal);
    if (!isCurrent()) return stale();
    if (operation.status !== 'ok') {
      throw new Error(`task-only manifest read failed: ${operation.status}/${operation.reason ?? 'unknown'}`);
    }
    const manifestBody = this.requireTaskOnlyRecord(operation.raw, 'malformed task-only manifest');
    if (manifestBody['status'] !== 'ok') throw new Error('unexpected task-only manifest envelope status');
    const manifestDigest = this.assertTaskOnlyManifestIdentity(manifestBody, payload.projectId, binding);
    if (manifestBody['manifest_status'] === 'restored') {
      // A full or task-only restore already settled this root. Do not replay
      // a task update that could overwrite a newer remote lifecycle.
      return this.markRemoteActionSuccess(action.id);
    }
    if (manifestBody['manifest_status'] !== 'applied') {
      throw new Error(`unexpected task-only manifest status: ${String(manifestBody['manifest_status'])}`);
    }

    const result = await this.taskSyncOps.restoreTaskOnly({
      operation_id: binding.operationId,
      restore_operation_id: action.operationId,
      project_id: payload.projectId,
      deleted_task_id: binding.deletedTaskId,
      expected_deleted_at: binding.expectedDeletedAt,
      manifest_digest: manifestDigest,
    }, signal);
    if (!isCurrent()) return stale();
    if (result.status === 'applied' || result.status === 'idempotent-replay') {
      this.assertTaskOnlyRestoreReceipt(result.raw, payload.projectId, binding, action.operationId, manifestDigest);
      return this.markRemoteActionSuccess(action.id);
    }
    if (result.status === 'reconciliation-pending') {
      return this.deferTaskStructureReconciliationPending(
        action, 'task-only restore', binding.deletedTaskId, payload.projectId,
        binding.operationId, manifestDigest, result,
      );
    }
    if (result.status === 'rejected' && result.reason === 'task_only_already_restored') {
      const terminal = this.requireTaskOnlyRecord(result.raw, 'malformed task-only terminal receipt');
      if (terminal['status'] !== 'rejected' || terminal['reason'] !== result.reason) {
        throw new Error('unexpected task-only terminal receipt status');
      }
      const settledBy = this.assertTaskOnlyReceiptIdentity(terminal, payload.projectId, binding, manifestDigest);
      if (settledBy === action.operationId.toLowerCase()) {
        throw new Error('task-only terminal receipt must belong to a different restore operation');
      }
      return this.markRemoteActionSuccess(action.id);
    }
    if (result.status === 'rejected' && result.reason === 'operation_already_restored') {
      const settled = await this.taskSyncOps.getTaskStructureOperation(binding.operationId, signal);
      if (!isCurrent()) return stale();
      const settledBody = this.requireTaskOnlyRecord(settled.raw, 'malformed settled task-only manifest');
      if (settled.status !== 'ok' || settledBody['status'] !== 'ok' || settledBody['manifest_status'] !== 'restored'
        || this.assertTaskOnlyManifestIdentity(settledBody, payload.projectId, binding) !== manifestDigest) {
        throw new Error('task-only operation_already_restored did not resolve to the same restored manifest');
      }
      return this.markRemoteActionSuccess(action.id);
    }
    throw new Error(`task-only restore rejected: ${result.status}/${result.reason ?? 'unknown'}`);
  }

  private assertTaskOnlyManifestIdentity(
    body: Record<string, unknown>,
    projectId: string,
    binding: NonNullable<TaskPayload['structureTaskOnlyRestore']>,
  ): string {
    if (assertCanonicalUuid(body['operation_id'], 'operationId').toLowerCase()
      !== binding.operationId.toLowerCase()) {
      throw new Error('task-only manifest operation mismatch');
    }
    if (assertCanonicalUuid(body['project_id'], 'projectId').toLowerCase()
      !== projectId.toLowerCase()) {
      throw new Error('task-only manifest project mismatch');
    }
    const deletedTaskId = body['deleted_task_id'];
    if (deletedTaskId !== undefined && (typeof deletedTaskId !== 'string'
      || assertCanonicalUuid(deletedTaskId, 'deletedTaskId').toLowerCase() !== binding.deletedTaskId.toLowerCase())) {
      throw new Error('task-only manifest deleted task mismatch');
    }
    const members = body['members'];
    if (!Array.isArray(members) || body['member_count'] !== members.length) {
      throw new Error('task-only manifest member count mismatch');
    }
    const roots = members.map(member => this.requireTaskOnlyRecord(member, 'malformed task-only manifest member'))
      .filter(member => member['pre_deleted_at'] === null && member['post_deleted_at'] != null);
    if (roots.length !== 1
      || assertCanonicalUuid(roots[0]['task_id'], 'rootTaskId').toLowerCase() !== binding.deletedTaskId.toLowerCase()
      || !matchesTaskOnlyDeletionInstant(roots[0]['post_deleted_at'], binding.expectedDeletedAt)) {
      throw new Error('task-only manifest root identity mismatch');
    }
    const digest = assertSha256Digest(body['manifest_digest']);
    if (body['manifest_status'] === 'restored') {
      assertCanonicalUuid(body['restore_operation_id'], 'restoreOperationId');
    }
    return digest;
  }

  private assertTaskOnlyRestoreReceipt(
    raw: unknown,
    projectId: string,
    binding: NonNullable<TaskPayload['structureTaskOnlyRestore']>,
    restoreOperationId: string,
    manifestDigest: string,
  ): void {
    const body = this.requireTaskOnlyRecord(raw, 'malformed task-only restore receipt');
    if (body['status'] !== 'applied' && body['status'] !== 'idempotent-replay') {
      throw new Error('unexpected task-only restore receipt status');
    }
    if (this.assertTaskOnlyReceiptIdentity(body, projectId, binding, manifestDigest) !== restoreOperationId.toLowerCase()) {
      throw new Error('task-only receipt restore operation mismatch');
    }
    if (body['restored_count'] !== 1 || body['connection_count'] !== 0
      || body['restored_connection_count'] !== 0) {
      throw new Error('task-only receipt changed more than the root');
    }
  }

  private assertTaskOnlyReceiptIdentity(
    body: Record<string, unknown>,
    projectId: string,
    binding: NonNullable<TaskPayload['structureTaskOnlyRestore']>,
    manifestDigest: string,
  ): string {
    if (assertCanonicalUuid(body['operation_id'], 'operationId').toLowerCase() !== binding.operationId.toLowerCase()) {
      throw new Error('task-only receipt operation mismatch');
    }
    if (assertCanonicalUuid(body['project_id'], 'projectId').toLowerCase() !== projectId.toLowerCase()) {
      throw new Error('task-only receipt project mismatch');
    }
    if (assertCanonicalUuid(body['deleted_task_id'], 'deletedTaskId').toLowerCase() !== binding.deletedTaskId.toLowerCase()) {
      throw new Error('task-only receipt deleted task mismatch');
    }
    if (!matchesTaskOnlyDeletionInstant(body['expected_deleted_at'], binding.expectedDeletedAt)) {
      throw new Error('task-only receipt deletion time mismatch');
    }
    if (assertSha256Digest(body['manifest_digest']) !== manifestDigest) {
      throw new Error('task-only receipt manifest digest mismatch');
    }
    return assertCanonicalUuid(body['restore_operation_id'], 'restoreOperationId').toLowerCase();
  }

  private requireTaskOnlyRecord(value: unknown, message: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
    return value as Record<string, unknown>;
  }

  private deferTaskStructureReconciliationPending(
    action: QueuedAction,
    label: string,
    taskId: string,
    projectId: string,
    sourceOperationId: string,
    manifestDigest: string,
    result: { raw: unknown; reason?: string },
  ): ActionQueueProcessorResult {
    if (!action.operationId) throw new Error(`${label} requires operationId`);
    const reconciliationSummary = this.assertTaskStructureReconciliationPending(
      result.raw, label, projectId, sourceOperationId, action.operationId, manifestDigest, result.reason,
    );
    return this.actionQueue.deferRetry(buildTaskStructureReconciliationPendingRetryError({
      taskId,
      projectId,
      sourceOperationId,
      restoreOperationId: action.operationId,
      rpcReason: result.reason ?? 'unknown',
      reconciliationSummary,
    }));
  }

  private assertTaskStructureReconciliationPending(
    raw: unknown,
    label: string,
    projectId: string,
    operationId: string,
    restoreOperationId: string,
    manifestDigest: string,
    rpcReason: string | undefined,
  ): string {
    const body = this.requireTaskOnlyRecord(raw, `malformed ${label} reconciliation receipt`);
    if (body['status'] !== 'reconciliation-pending'
      || body['reason'] !== 'dedicated_projection_reconciliation_pending'
      || rpcReason !== body['reason']) {
      throw new Error(`unexpected ${label} reconciliation status`);
    }
    this.assertReconciliationUuid(body['project_id'], projectId, `${label} reconciliation project mismatch`);
    this.assertReconciliationUuid(body['operation_id'], operationId, `${label} reconciliation operation mismatch`);
    this.assertReconciliationUuid(
      body['restore_operation_id'], restoreOperationId, `${label} reconciliation restore operation mismatch`,
    );
    const reconciliation = this.requireTaskOnlyRecord(
      body['reconciliation'], `malformed ${label} reconciliation evidence`,
    );
    const blockers = [
      ...this.taskStructureReconciliationBlockers(
        reconciliation['tasks'], 'task', label, operationId, restoreOperationId, manifestDigest,
      ),
      ...this.taskStructureReconciliationBlockers(
        reconciliation['connections'], 'connection', label, operationId, restoreOperationId, manifestDigest,
      ),
    ];
    if (blockers.length === 0) throw new Error(`${label} reconciliation evidence has no blocker`);
    return `${blockers.length} blocker(s) [${blockers.slice(0, 3).join('; ')}${blockers.length > 3 ? '; …' : ''}]`;
  }

  private taskStructureReconciliationBlockers(
    items: unknown,
    entityType: 'task' | 'connection',
    label: string,
    operationId: string,
    restoreOperationId: string,
    manifestDigest: string,
  ): string[] {
    if (!Array.isArray(items)) throw new Error(`malformed ${label} reconciliation ${entityType}s`);
    return items.map(item => {
      const blocker = this.requireTaskOnlyRecord(item, `malformed ${label} reconciliation blocker`);
      if (blocker['required'] !== true || blocker['cleared'] !== false) {
        throw new Error(`${label} reconciliation evidence contains a non-blocker`);
      }
      if (blocker['entity_type'] !== entityType) {
        throw new Error(`${label} reconciliation entity type mismatch`);
      }
      const entityId = assertCanonicalUuid(blocker['entity_id'], `${label} reconciliation entity`).toLowerCase();
      const reason = blocker['reason'];
      if (typeof reason !== 'string' || !/^[a-z0-9_]{1,80}$/.test(reason)) {
        throw new Error(`malformed ${label} reconciliation reason`);
      }
      if (blocker['source_operation_id'] !== undefined) {
        this.assertReconciliationUuid(
          blocker['source_operation_id'], operationId, `${label} blocker source operation mismatch`,
        );
      }
      if (blocker['restore_operation_id'] !== undefined) {
        this.assertReconciliationUuid(
          blocker['restore_operation_id'], restoreOperationId, `${label} blocker restore operation mismatch`,
        );
      }
      if (blocker['manifest_digest'] !== undefined
        && assertSha256Digest(blocker['manifest_digest']) !== manifestDigest) {
        throw new Error(`${label} blocker manifest digest mismatch`);
      }
      return `${entityType}:${entityId}=${reason}`;
    });
  }

  private assertReconciliationUuid(value: unknown, expected: string, message: string): void {
    if (typeof value !== 'string' || assertCanonicalUuid(value, 'reconciliation binding').toLowerCase()
      !== expected.toLowerCase()) throw new Error(message);
  }

  private async flushTaskStructureRestore(
    action: QueuedAction,
    plan: NonNullable<TaskPayload['structureRestore']>,
    signal?: AbortSignal,
    isCurrent: () => boolean = () => true,
  ): Promise<ActionQueueProcessorResult> {
    if (!action.operationId) throw new Error('task structure restore requires operationId');
    const stale = (): ActionQueueProcessorResult => this.actionQueue.deferRetry(
      buildTaskSyncRetryError('task:update', plan.deletedTaskId, plan.projectId),
    );

    const operation = await this.taskSyncOps.getTaskStructureOperation(plan.operationId, signal);
    if (!isCurrent()) return stale();
    if (operation.status !== 'ok') {
      throw new Error(`structure manifest read failed: ${operation.status}/${operation.reason ?? 'unknown'}`);
    }
    const manifest = parseTaskStructureOperationManifest(
      operation, plan, plan.operationId, 'inverse',
    );
    if (manifest.manifestStatus === 'restored') {
      // A different device may have completed this manifest first. The parsed
      // manifest is already bound to this project's full structural receipt.
      // Pull once before ACK so local state converges instead of retrying forever.
      if (manifest.restoreOperationId?.toLowerCase() !== action.operationId.toLowerCase()) {
        await this.taskSyncOps.pullTasks(plan.projectId);
        if (!isCurrent()) return stale();
      }
      return this.markRemoteActionSuccess(action.id);
    }
    const result = await this.taskSyncOps.restoreTaskStructureOperation({
      operation_id: plan.operationId,
      restore_operation_id: action.operationId,
      manifest_digest: manifest.manifestDigest,
    }, signal);
    if (!isCurrent()) return stale();
    if (result.status === 'applied' || result.status === 'idempotent-replay') {
      parseTaskStructureKeepChildrenRestoreReceipt(result.raw, {
        request: {
          operation_id: plan.operationId,
          restore_operation_id: action.operationId,
          manifest_digest: manifest.manifestDigest,
        },
        applied: manifest.receipt,
      });
      return this.markRemoteActionSuccess(action.id);
    }
    if (result.status === 'reconciliation-pending') {
      return this.deferTaskStructureReconciliationPending(
        action, 'structure restore', plan.deletedTaskId, plan.projectId,
        plan.operationId, manifest.manifestDigest, result,
      );
    }
    throw new Error(`structure restore rejected: ${result.status}/${result.reason ?? 'unknown'}`);
  }

  private async shouldStopTaskMutation(
    action: QueuedAction,
    userId: string,
    payload: TaskPayload,
    actionType: 'create' | 'update',
    processorContext?: QueueProcessorContext,
  ): Promise<boolean | undefined> {
    if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      this.logger.warn(`task:${actionType} 跳过：本地模式不进入云端队列`, {
        taskId: payload.task.id,
        projectId: payload.projectId,
      });
      return true;
    }

    if (payload.sourceUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return await this.quarantineLegacyQueueAction(
        action,
        `task:${actionType} legacy local-user 队列项禁止自动上云，请人工确认后重试`,
        processorContext,
      );
    }

    if (payload.sourceUserId && payload.sourceUserId !== userId) {
      return await this.quarantineLegacyQueueAction(
        action,
        `task:${actionType} 队列来源用户 ${payload.sourceUserId} 与当前账号 ${userId} 不匹配，已转入失败记录`,
        processorContext,
      );
    }

    const currentProject = this.projectState.getProject(payload.projectId);
    if (currentProject?.syncSource === 'local-only') {
      this.logger.warn(`task:${actionType} 跳过：local-only 项目不进入云端队列`, {
        taskId: payload.task.id,
        projectId: payload.projectId,
      });
      return true;
    }

    if (typeof payload.sourceUserId !== 'string') {
      return await this.quarantineLegacyQueueAction(
        action,
        `task:${actionType} legacy 队列项缺少来源元数据，无法安全判断归属，已转入失败记录`,
        processorContext,
      );
    }

    return await this.shouldQuarantineMissingTaskWriteIntent(
      action, actionType, payload, processorContext,
    );
  }

  private async shouldQuarantineMissingTaskWriteIntent(
    action: QueuedAction,
    actionType: 'create' | 'update',
    payload: TaskPayload,
    processorContext?: QueueProcessorContext,
  ): Promise<boolean | undefined> {
    if (actionType !== 'update' || payload.writeIntent) return undefined;
    return await this.quarantineLegacyQueueAction(
      action,
      'task:update legacy 队列项缺少 writeIntent，禁止猜测为 full upsert，已转入失败记录',
      processorContext,
    );
  }

  private async shouldStopTaskDelete(
    action: QueuedAction,
    userId: string,
    payload: TaskDeletePayload,
    processorContext?: QueueProcessorContext,
  ): Promise<boolean | undefined> {
    if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      this.logger.warn('task:delete 跳过：本地模式不进入云端队列', {
        taskId: payload.taskId,
        projectId: payload.projectId,
      });
      return true;
    }

    if (payload.sourceUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return await this.quarantineLegacyQueueAction(
        action,
        'task:delete legacy local-user 队列项禁止自动上云，请人工确认后重试',
        processorContext,
      );
    }

    if (payload.sourceUserId && payload.sourceUserId !== userId) {
      return await this.quarantineLegacyQueueAction(
        action,
        `task:delete 队列来源用户 ${payload.sourceUserId} 与当前账号 ${userId} 不匹配，已转入失败记录`,
        processorContext,
      );
    }

    const currentProject = this.projectState.getProject(payload.projectId);
    if (currentProject?.syncSource === 'local-only') {
      this.logger.warn('task:delete 跳过：local-only 项目不进入云端队列', {
        taskId: payload.taskId,
        projectId: payload.projectId,
      });
      return true;
    }

    if (typeof payload.sourceUserId !== 'string') {
      return await this.quarantineLegacyQueueAction(
        action,
        'task:delete legacy 队列项缺少来源元数据，无法安全判断归属，已转入失败记录',
        processorContext,
      );
    }

    return undefined;
  }

  private setupPreferenceProcessors(): void {
    this.actionQueue.registerProcessor('preference:update', async (action, context?: QueueProcessorContext) => {
      const leaseSignal = context?.leaseSignal;
      const isCurrent = context?.isCurrent;
      if (!leaseSignal || leaseSignal.aborted || !isCurrent?.()) return false;
      const payload = action.payload as PreferencePayload;
      const userId = this.authService.currentUserId();
      if (!userId) {
        this.logger.warn('preference:update 延后：用户认证状态尚未就绪');
        return this.deferAuthPending(action, 'preference:update', payload.sourceUserId, payload.userId);
      }
      if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
        this.logger.warn('preference:update 跳过：本地模式不进入云端队列');
        return true;
      }

      const conflict = await this.hasConflictingOwnerHints(
        action, 'preference:update', context, payload.sourceUserId, payload.userId,
      );
      if (conflict !== undefined) {
        return conflict;
      }

      const sourceUserId = resolveActionSourceUserId(payload.sourceUserId, payload.userId);
      const stop = await this.shouldStopUserScopedQueueAction(
        action, userId, 'preference:update', sourceUserId, context,
      );
      if (stop !== undefined) {
        return stop;
      }
      if (!sourceUserId) {
        return false;
      }
      try {
        const success = await this.userPrefsSync.saveUserPreferences(
          sourceUserId,
          payload.preferences,
          action.operationId,
          payload.baseUpdatedAt,
          context,
        );
        if (!isCurrent()) return false;
        if (success && isCurrent()) {
          this.actionQueue.markActionSyncedRemotely(action.id);
        }
        return success;
      } catch (error) {
        if (!isCurrent()) return false;
        if (isDeferredQueueError(error)) throw error;
        this.logger.error('preference:update 异常', { error });
        return false;
      }
    });
  }

  private async quarantineLegacyQueueAction(
    action: QueuedAction,
    reason: string,
    processorContext?: QueueProcessorContext,
  ): Promise<boolean> {
    const ownerUserId = this.authService.currentUserId();
    if (!ownerUserId) {
      this.logger.warn('离线队列项隔离延后：用户认证状态尚未就绪', { actionId: action.id, reason });
      return false;
    }

    this.logger.warn('检测到需人工确认的离线队列项，正在持久化转入失败记录', {
      actionId: action.id,
      entityType: action.entityType,
      entityId: action.entityId,
      reason,
    });
    const status = await this.actionQueue.moveToDeadLetterDurably(
      action,
      reason,
      () => this.isProcessorContextCurrent(processorContext)
        && this.authService.currentUserId() === ownerUserId,
    );
    if (!this.isProcessorContextCurrent(processorContext)
      || this.authService.currentUserId() !== ownerUserId) {
      return false;
    }
    if (status !== 'dead-letter') {
      this.logger.warn('离线队列项隔离未确认，保留原队列等待重试', {
        actionId: action.id, reason, status,
      });
      return false;
    }

    if (!this.legacyQueueWarningShown) {
      this.legacyQueueWarningShown = true;
      this.toast.warning('检测到待确认的离线变更', '旧版或跨账号的队列项已转入失败记录，请确认后再重试');
    }
    return true;
  }

  private isProcessorContextCurrent(processorContext?: QueueProcessorContext): boolean {
    return processorContext?.leaseSignal?.aborted !== true
      && processorContext?.isCurrent?.() !== false;
  }

  private setupFocusConsoleProcessors(): void {
    this.actionQueue.registerProcessor('focus-session:create', (action, context) =>
      this.processFocusSessionMutation(action, 'focus-session:create', context)
    );
    this.actionQueue.registerProcessor('focus-session:update', (action, context) =>
      this.processFocusSessionMutation(action, 'focus-session:update', context)
    );
    this.actionQueue.registerProcessor('routine-task:create', (action, context) =>
      this.processRoutineTaskMutation(action, 'routine-task:create', context)
    );
    this.actionQueue.registerProcessor('routine-task:update', (action, context) =>
      this.processRoutineTaskMutation(action, 'routine-task:update', context)
    );
    this.actionQueue.registerProcessor('routine-completion:create', (action, context) =>
      this.processRoutineCompletionMutation(action, 'routine-completion:create', context)
    );
    this.actionQueue.registerProcessor('routine-completion:update', (action, context) =>
      this.processRoutineCompletionMutation(action, 'routine-completion:update', context)
    );
  }

  private async processFocusSessionMutation(
    action: QueuedAction,
    actionType: FocusSessionActionType,
    context?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    if (!this.isFocusConsoleReplayCurrent(action, context)) return false;
    const payload = action.payload as FocusSessionPayload;
    const userId = this.authService.currentUserId();
    if (!userId) {
      this.logger.warn(`${actionType} 延后：用户认证状态尚未就绪`);
      const record = payload.record as (FocusSessionRecord & { sessionId?: unknown }) | undefined;
      return this.deferAuthPending(action, actionType, record?.id, record?.sessionId, payload.sourceUserId);
    }

    if (!payload.record) {
      this.logger.warn(`${actionType} 失败：缺少 record`);
      return false;
    }

    const sourceUserId = resolveActionSourceUserId(payload.sourceUserId, payload.record.userId);
    const focusStop = await this.shouldStopFocusConsoleAction(
      action, userId, actionType, sourceUserId, payload.record.userId, context,
    );
    if (focusStop !== undefined) {
      return focusStop;
    }
    if (!sourceUserId) {
      return false;
    }

    try {
      const record: FocusSessionRecord = payload.record.userId
        ? payload.record
        : { ...payload.record, userId: sourceUserId };
      const result = context
        ? await this.focusConsoleSync.saveFocusSession(record, action.operationId, context)
        : await this.focusConsoleSync.saveFocusSession(record, action.operationId);
      return this.resolveFocusConsoleResult(action, result, context);
    } catch (error) {
      return this.handleFocusConsoleReplayError(action, context, actionType, error);
    }
  }

  private async processRoutineTaskMutation(
    action: QueuedAction,
    actionType: RoutineTaskActionType,
    context?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    if (!this.isFocusConsoleReplayCurrent(action, context)) return false;
    const payload = action.payload as RoutineTaskPayload;
    const userId = this.authService.currentUserId();
    if (!userId) {
      this.logger.warn(`${actionType} 延后：用户认证状态尚未就绪`);
      const routineTask = payload.routineTask as { id?: unknown; routineId?: unknown } | undefined;
      return this.deferAuthPending(
        action,
        actionType,
        routineTask?.id,
        routineTask?.routineId,
        payload.sourceUserId,
        payload.userId,
      );
    }

    const sourceUserId = resolveActionSourceUserId(payload.sourceUserId, payload.userId);
    const routineTaskStop = await this.shouldStopFocusConsoleAction(
      action, userId, actionType, sourceUserId, payload.userId, context,
    );
    if (routineTaskStop !== undefined) {
      return routineTaskStop;
    }
    if (!sourceUserId) {
      return false;
    }

    try {
      const result = context
        ? await this.focusConsoleSync.upsertRoutineTask(sourceUserId, payload.routineTask, action.operationId, context)
        : await this.focusConsoleSync.upsertRoutineTask(sourceUserId, payload.routineTask, action.operationId);
      return this.resolveFocusConsoleResult(action, result, context);
    } catch (error) {
      return this.handleFocusConsoleReplayError(action, context, actionType, error);
    }
  }

  private async processRoutineCompletionMutation(
    action: QueuedAction,
    actionType: RoutineCompletionActionType,
    context?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    if (!this.isFocusConsoleReplayCurrent(action, context)) return false;
    const payload = action.payload as RoutineCompletionPayload;
    const userId = this.authService.currentUserId();
    if (!userId) {
      this.logger.warn(`${actionType} 延后：用户认证状态尚未就绪`);
      const completion = payload.completion as {
        completionId?: unknown;
        id?: unknown;
        routineTaskId?: unknown;
        routineId?: unknown;
      } | undefined;
      return this.deferAuthPending(
        action,
        actionType,
        completion?.completionId,
        completion?.id,
        completion?.routineTaskId,
        completion?.routineId,
        payload.sourceUserId,
      );
    }

    if (!payload.completion) {
      this.logger.warn(`${actionType} 失败：缺少 completion`);
      return false;
    }

    const sourceUserId = resolveActionSourceUserId(payload.sourceUserId, payload.completion.userId);
    const completionStop = await this.shouldStopFocusConsoleAction(
      action, userId, actionType, sourceUserId, payload.completion.userId, context,
    );
    if (completionStop !== undefined) {
      return completionStop;
    }
    if (!sourceUserId) {
      return false;
    }

    try {
      const completion: RoutineCompletionMutation = payload.completion.userId
        ? payload.completion
        : { ...payload.completion, userId: sourceUserId };
      const result = context
        ? await this.focusConsoleSync.incrementRoutineCompletion(completion, action.operationId, context)
        : await this.focusConsoleSync.incrementRoutineCompletion(completion, action.operationId);
      return this.resolveFocusConsoleResult(action, result, context);
    } catch (error) {
      return this.handleFocusConsoleReplayError(action, context, actionType, error);
    }
  }

  private async shouldStopFocusConsoleAction(
    action: QueuedAction,
    userId: string,
    actionType: string,
    sourceUserId: string | null,
    payloadUserId?: string,
    processorContext?: QueueProcessorContext,
  ): Promise<boolean | undefined> {
    const conflict = await this.hasConflictingOwnerHints(
      action, actionType, processorContext, sourceUserId, payloadUserId,
    );
    if (conflict !== undefined) {
      return conflict;
    }
    return await this.shouldStopUserScopedQueueAction(
      action, userId, actionType, sourceUserId, processorContext,
    );
  }

  private resolveFocusConsoleResult(
    action: QueuedAction,
    result: { ok: true } | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } },
    context?: QueueProcessorContext,
  ): ActionQueueProcessorResult {
    if (!this.isFocusConsoleReplayCurrent(action, context)) return false;
    if (!result.ok) {
      throw buildOperationError(result.error);
    }

    return this.markRemoteActionSuccess(action.id);
  }

  private isFocusConsoleReplayCurrent(action: QueuedAction, context?: QueueProcessorContext): boolean {
    const isDurableReplay = typeof action.id === 'string'
      && typeof action.operationId === 'string'
      && typeof action.entityId === 'string'
      && (action.type === 'create' || action.type === 'update')
      && ['focus-session', 'routine-task', 'routine-completion'].includes(action.entityType);
    if (!isDurableReplay && !context) return true;
    return !!context?.leaseSignal
      && !context.leaseSignal.aborted
      && context.isCurrent?.() === true;
  }

  private handleFocusConsoleReplayError(
    action: QueuedAction,
    context: QueueProcessorContext | undefined,
    actionType: string,
    error: unknown,
  ): false {
    if (!this.isFocusConsoleReplayCurrent(action, context)) return false;
    this.logProcessorFailure(actionType, error);
    throw error;
  }
}
