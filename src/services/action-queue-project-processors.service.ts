import { Injectable, Injector, inject, type OnDestroy } from '@angular/core';
import { ProjectDataService, ProjectDeleteCoordinatorService, ProjectSaveFlightCoordinatorService, RetryQueueService, SyncStateService, TaskSyncOperationsService } from '../core-bridge';
import { AUTH_CONFIG } from '../config/auth.config';
import type { Project } from '../models';
import {
  buildAuthPendingRetryError as buildAuthPendingRetryErrorPure,
  buildOperationError as buildOperationErrorPure,
  buildPartialRetryHandoffError as buildPartialRetryHandoffErrorPure,
  buildProjectProcessorRetryError as buildProjectProcessorRetryErrorPure,
  buildProjectSyncRetryError as buildProjectSyncRetryErrorPure,
  isDeferredQueueError as isDeferredQueueErrorPure,
  resolveActionSourceUserId as resolveActionSourceUserIdPure,
  type ProjectSyncResult,
} from './action-queue-retry-errors';
import {
  collectDeferredTaskDeleteIds,
  pickTaskDeleteBaseUpdatedAtMap as pickTaskDeleteBaseUpdatedAtMapPure,
  resolveDeferredTaskDeleteReplayAction as resolveDeferredTaskDeleteReplayActionPure,
  type DeferredTaskDeleteReplayAction,
  type ResolveDeferredTaskDeleteReplayActionOptions,
} from './action-queue-project-deferred-task-delete.helpers';
import {
  doesProjectRetryPayloadMatch as doesProjectRetryPayloadMatchPure,
  resolveProjectRetryOwnerUserId,
  wasProjectFailureTransferredToRetryQueue as wasProjectFailureTransferredToRetryQueuePure,
  type ProjectRetryPayloadCandidate,
} from './action-queue-project-retry-payload.helpers';
import { ActionQueueService, type ActionQueueProcessorResult } from './action-queue.service';
import { ActionQueueSyncWriterLeaseService } from './action-queue-sync-writer-lease.service';
import type { QueueProcessorContext } from './action-queue-processing.types';
import type { ProjectDeletePayload, ProjectPayload, QueuedAction } from './action-queue.types';
import {
  buildProjectDeleteDependentCleanupError,
  buildConflictingOwnerHintsReason,
  resolveProjectDeleteStopDecision,
  resolveProjectMutationStopDecision,
  settleProjectDeleteDependentMutations,
  type ProjectProcessorStopDecision,
} from './action-queue-project-processors.helpers';
import type {
  ProjectConflictHandler,
  ProjectMutationActionType,
  ProjectMutationContext,
  ProjectMutationKind,
  ProjectMutationStaleness,
} from './action-queue-project-processors.types';
import { AuthService } from './auth.service';
import {
  ConflictStorageService,
} from './conflict-storage.service';
import { LoggerService } from './logger.service';
import { captureActionQueueConflict } from './project-conflict-capture.service';
import { ProjectConflictDirectSyncService } from './project-conflict-direct-sync.service';
import {
  createProjectTaskDeleteHandoffOperationId,
  createProjectTaskDeleteOperationId,
} from './project-operation-child-operation-id';
import { createDerivedSyncOperationId } from '../utils/sync-operation-id';
import { normalizeQueuedActionOperationId } from './action-queue-outbox-normalization.helpers';
import { rebaseFrozenProjectMirror } from './project-save-frozen-replay-rebase';
import {
  isQueuedEntityWriteFenced,
  isWholeProjectWriteFenced,
  resolveStructuralQueueWriteGate,
} from './structural-queue-write-gate';
import { ProjectStateService } from './project-state.service';
import { doesActiveConflictMatchSnapshot } from './project-operation-conflict-fingerprint';
import { ToastService } from './toast.service';
import { UserSessionService } from './user-session.service';
import { localBackupUiRestoreWriterQuiescence } from './local-backup-ui-restore-writer-quiescence.service';
import {
  ActionQueueProjectConflictHandoffRecoveryController,
  createActionQueueProjectConflictHandoffSettlement,
  runActivatedProjectHandoff,
  type ActionQueueProjectConflictHandoffInput,
} from './project-operation-conflict-retry-settlement.controller';

@Injectable({ providedIn: 'root' })
export class ActionQueueProjectProcessorsService implements OnDestroy {
  private readonly loggerService = inject(LoggerService);
  private readonly logger = this.loggerService.category('ActionQueueProjectProcessors');
  private readonly actionQueue = inject(ActionQueueService);
  private readonly syncState = inject(SyncStateService, { optional: true });
  private readonly syncWriterLease = inject(ActionQueueSyncWriterLeaseService, { optional: true });
  private readonly taskSyncOps = inject(TaskSyncOperationsService);
  private readonly projectSaveCoordinator = inject(ProjectSaveFlightCoordinatorService);
  private readonly projectDelete = inject(ProjectDeleteCoordinatorService);
  private readonly projectData = inject(ProjectDataService);
  private readonly retryQueue = inject(RetryQueueService);
  private readonly projectState = inject(ProjectStateService);
  private readonly authService = inject(AuthService);
  private readonly conflictStorage = inject(ConflictStorageService);
  private readonly toast = inject(ToastService);
  private readonly injector = inject(Injector);
  private readonly settleProjectConflictHandoff = createActionQueueProjectConflictHandoffSettlement({
    isFenceCurrent: input => this.isProjectHandoffFenceCurrent(input),
    getCurrentProjects: () => this.projectState.getProjectsWithCurrentData(),
    getPendingProjectActions: projectId => this.actionQueue.getPendingActionsForProject(projectId),
    persistProjects: (projects, ownerUserId) => this.projectData.saveOfflineSnapshotAndWait(projects, ownerUserId),
    publishProjects: (projects, ownerUserId, continuation) =>
      this.projectState.updateProjects(() => projects, ownerUserId, continuation),
    runProjectStateMutation: (ownerUserId, write) =>
      localBackupUiRestoreWriterQuiescence.runAsync(ownerUserId, 'project-state', write),
    reserveConflictLocalHandoff: input => this.conflictStorage.reserveProjectConflictLocalHandoff(input),
    transitionActionLocalHandoff: input => this.actionQueue.transitionLocalHandoffStrictlyForOwner(input),
    verifyConflictReservation: input => this.conflictStorage.verifyProjectConflictLocalHandoffReservation(input),
    advanceConflictLocalHandoff: input => this.conflictStorage.advanceProjectConflictLocalHandoff(input),
    clearCompletedConflict: input => this.conflictStorage.deleteCompletedProjectConflictLocalHandoff(input),
    removeCompletedAction: input => this.actionQueue.removeCompletedLocalHandoffStrictlyForOwner(input),
    settleResolvedDeadLetters: (input, isCurrent) => this.actionQueue.settleResolvedProjectDeadLetters(input, isCurrent),
    now: () => new Date().toISOString(),
  });
  private projectConflictHandler: ProjectConflictHandler | null = null;
  private legacyQueueWarningShown = false;
  private processorsInitialized = false;
  private ownerStorageUnsubscribe: (() => void) | null = null;
  private readonly heldHandoffRecovery = new ActionQueueProjectConflictHandoffRecoveryController({
    isOwnerStorageLoaded: () => this.actionQueue.getCurrentOwnerStorageLoadState() === 'loaded',
    isQueueFrozen: () => this.actionQueue.queueFrozen(),
    getCurrentOwnerUserId: () => this.authService.currentUserId(),
    getSessionGeneration: () => this.resolveUserSession()?.getCurrentSessionGeneration() ?? -1,
    captureAuthFence: () => this.authService.captureAuthIdentityFence(),
    getQueueViewGeneration: () => this.actionQueue.getCurrentQueueViewGeneration(),
    isSessionContextCurrent: (generation, ownerUserId) =>
      this.resolveUserSession()?.isSessionContextCurrent(generation, ownerUserId) === true,
    isQueueViewCurrent: (generation, ownerUserId) =>
      this.actionQueue.isQueueViewCurrent(generation, ownerUserId),
    getPendingActions: () => this.actionQueue.pendingActions(),
    acquireLease: ownerUserId => this.syncWriterLease?.acquire(ownerUserId) ?? Promise.resolve(null),
    persistRequirement: input => this.conflictStorage.persistProjectConflictLocalHandoffRequirement(input),
    reserveConflictHandoff: input => this.conflictStorage.reserveProjectConflictLocalHandoff(input),
    verifyConflictReservation: input =>
      this.conflictStorage.verifyProjectConflictLocalHandoffReservation(input),
    transitionActionHandoff: input => this.actionQueue.transitionLocalHandoffStrictlyForOwner(input),
    activateHandoff: input => this.actionQueue.activateLocalHandoffStrictlyForOwner(input),
    processQueue: () => this.actionQueue.processQueue(),
    scheduleRetry: (callback, delayMs) => setTimeout(callback, delayMs),
    clearRetry: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => new Date().toISOString(),
  });

  setupProcessors(): void {
    if (this.processorsInitialized) return;

    this.actionQueue.registerProcessor('project:update', (action, context?: QueueProcessorContext) =>
      this.processProjectMutation(action, 'project:update', 'update', context)
    );
    this.actionQueue.registerProcessor('project:delete', (action, context?: QueueProcessorContext) =>
      this.processProjectDelete(action, context)
    );
    this.actionQueue.registerProcessor('project:create', action =>
      this.processProjectMutation(action, 'project:create', 'create')
    );
    this.ownerStorageUnsubscribe = this.actionQueue.subscribeToOwnerStorageLoadStateChanges(() =>
      queueMicrotask(() => this.heldHandoffRecovery.request()));
    // 前台“已有决策”入口必须复用同一个恢复控制器；仅调用 processQueue
    // 在 memory-only 租约下会静默跳过 held 交接，用户看到“恢复中”却永远不恢复。
    const setRecoveryRequester = this.actionQueue.setProjectConflictHandoffRecoveryRequester;
    if (typeof setRecoveryRequester === 'function') {
      setRecoveryRequester.call(this.actionQueue, () => this.heldHandoffRecovery.request());
    }
    this.processorsInitialized = true;
    queueMicrotask(() => this.heldHandoffRecovery.request());
  }

  ngOnDestroy(): void {
    this.ownerStorageUnsubscribe?.();
    this.ownerStorageUnsubscribe = null;
    this.heldHandoffRecovery.destroy();
  }

  private resolveUserSession(): UserSessionService | null {
    return this.injector.get(UserSessionService, null);
  }

  setProjectConflictHandler(handler: ProjectConflictHandler): void {
    this.projectConflictHandler = handler;
  }

  private logProcessorFailure(actionType: string, error: unknown, context?: Record<string, unknown>): void {
    if (isDeferredQueueErrorPure(error)) {
      this.logger.debug(`${actionType} 延后重试（浏览器恢复中）`, { error, ...context });
      return;
    }

    this.logger.error(`${actionType} 异常`, { error, ...context });
  }

  private async clearMatchingActiveConflict(action: QueuedAction, context: ProjectMutationContext): Promise<void> {
    const record = (action.payload as ProjectPayload).conflictHandoff?.conflictRecord;
    if (!record || record.ownerUserId !== context.ownerUserId
      || record.projectId !== context.projectId || !this.isProjectHandoffFenceCurrent({
      action, resolvedProject: (action.payload as ProjectPayload).project, ...context,
    })) return;
    // A completed decision may have promoted late evidence into a new conflict.
    // Do not clear that replacement merely because the old active view still matches.
    const remaining = await this.conflictStorage.getConflict(context.projectId).catch(() => undefined);
    if (remaining !== null || !this.isProjectHandoffFenceCurrent({
      action, resolvedProject: (action.payload as ProjectPayload).project, ...context,
    })) return;
    const current = this.syncState?.syncState().conflictData ?? null;
    if (doesActiveConflictMatchSnapshot(current, {
      projectId: record.projectId,
      conflictedAt: record.conflictedAt,
      local: record.localProject,
      remote: record.remoteProject,
      pendingTaskDeleteIds: record.pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap: record.pendingTaskDeleteBaseUpdatedAtMap,
      operationConflicts: record.operationConflicts,
    })) this.syncState?.clearConflict();
  }

  private markRemoteActionSuccess(actionId: string): true { this.actionQueue.markActionSyncedRemotely(actionId); return true; }

  private async quarantineConflictingOwnerHints(
    action: QueuedAction, actionType: string, context: QueueProcessorContext | undefined,
    ...candidates: Array<string | null | undefined>
  ): Promise<ActionQueueProcessorResult | null> {
    const reason = buildConflictingOwnerHintsReason(actionType, candidates);
    return reason ? await this.quarantineLegacyQueueAction(action, reason, context) : null;
  }

  private async replayDeferredTaskDeletes(
    project: Project,
    taskIdsToDelete: string[] | undefined,
    sourceUserId: string | undefined,
    taskDeleteBaseUpdatedAtMap?: ProjectPayload['taskDeleteBaseUpdatedAtMap'],
    mutationContext?: ProjectMutationContext,
    operationId?: string,
    replayIdentity?: DeferredDeleteReplayIdentity,
  ): Promise<boolean> {
    if (!taskIdsToDelete || taskIdsToDelete.length === 0) return true;

    const uniqueTaskIds = collectDeferredTaskDeleteIds(taskIdsToDelete);
    const replayOwnerUserId = sourceUserId ?? mutationContext?.ownerUserId;
    const preservedOriginalTaskIds = collectPreservedDeleteTaskIds(uniqueTaskIds, taskDeleteBaseUpdatedAtMap, replayIdentity);
    const resolveDeleteParent = (taskIds: string[]): string | undefined => (
      taskIds.every(taskId => preservedOriginalTaskIds.has(normalizeTaskId(taskId)))
        ? replayIdentity?.originalOperationId ?? operationId
        : operationId
    );

    for (let index = 0; index < uniqueTaskIds.length; index++) {
      const remainingTaskIds = uniqueTaskIds.slice(index);
      const action = this.resolveDeferredTaskDeleteReplayAction(
        replayOwnerUserId,
        mutationContext,
        remainingTaskIds,
      );
      if (action === 'handoff') {
        await this.handoffRemainingDeferredTaskDeletes(
          replayOwnerUserId,
          project,
          remainingTaskIds,
          taskDeleteBaseUpdatedAtMap,
          resolveDeleteParent(remainingTaskIds),
        );
        return true;
      }
      if (action === 'stop') return true;

      const taskId = remainingTaskIds[0];
      const gate = resolveStructuralQueueWriteGate(this.actionQueue, project.id, replayOwnerUserId);
      if (isQueuedEntityWriteFenced(gate, { taskId })) return false;

      await this.replaySingleDeferredTaskDelete(
        project,
        taskId,
        sourceUserId,
        taskDeleteBaseUpdatedAtMap,
        resolveDeleteParent([taskId]),
      );
    }
    return true;
  }

  private resolveDeferredTaskDeleteReplayAction(
    replayOwnerUserId: string | undefined,
    mutationContext: ProjectMutationContext | undefined,
    remainingTaskIds: string[],
  ): DeferredTaskDeleteReplayAction {
    const options: ResolveDeferredTaskDeleteReplayActionOptions = {
      staleness: mutationContext ? this.getProjectMutationStaleness(mutationContext) : 'none',
      currentUserId: this.authService.currentUserId(),
      replayOwnerUserId,
      remainingTaskIds,
    };
    return resolveDeferredTaskDeleteReplayActionPure(options);
  }

  private async handoffRemainingDeferredTaskDeletes(
    ownerUserId: string | undefined,
    project: Project,
    taskIdsToDelete: string[],
    taskDeleteBaseUpdatedAtMap?: ProjectPayload['taskDeleteBaseUpdatedAtMap'],
    operationId?: string,
  ): Promise<void> {
    await this.handoffDeferredTaskDeletes(
      ownerUserId,
      project,
      taskIdsToDelete,
      pickTaskDeleteBaseUpdatedAtMapPure(taskDeleteBaseUpdatedAtMap, taskIdsToDelete),
      operationId,
    );
  }

  private async replaySingleDeferredTaskDelete(
    project: Project,
    taskId: string,
    sourceUserId: string | undefined,
    taskDeleteBaseUpdatedAtMap?: ProjectPayload['taskDeleteBaseUpdatedAtMap'],
    operationId?: string,
  ): Promise<void> {
    const hasBaseUpdatedAt = !!taskDeleteBaseUpdatedAtMap
      && Object.prototype.hasOwnProperty.call(taskDeleteBaseUpdatedAtMap, taskId);
    const taskDeleteOperationId = operationId === undefined
      ? undefined
      : createProjectTaskDeleteOperationId(
          operationId,
          project.id,
          taskId,
          hasBaseUpdatedAt ? taskDeleteBaseUpdatedAtMap[taskId] ?? null : undefined,
        );
    const deleted = hasBaseUpdatedAt
      ? await this.deleteTaskWithOptionalOperationId(
          taskId,
          project.id,
          sourceUserId,
          taskDeleteBaseUpdatedAtMap[taskId] ?? null,
          taskDeleteOperationId,
        )
      : taskDeleteOperationId === undefined
        ? await this.taskSyncOps.deleteTask(taskId, project.id, sourceUserId)
        : await this.taskSyncOps.deleteTask(taskId, project.id, sourceUserId, false, undefined, taskDeleteOperationId);
    if (!deleted) {
      this.logger.warn('project 持久化成功，但后置 task:delete 未立即完成，已交给补偿链路', {
        projectId: project.id,
        taskId,
        sourceUserId,
      });
    }
  }

  private deleteTaskWithOptionalOperationId(
    taskId: string,
    projectId: string,
    sourceUserId: string | undefined,
    baseUpdatedAt: string | null,
    operationId: string | undefined,
  ): Promise<boolean> {
    return operationId === undefined
      ? this.taskSyncOps.deleteTask(taskId, projectId, sourceUserId, false, baseUpdatedAt)
      : this.taskSyncOps.deleteTask(taskId, projectId, sourceUserId, false, baseUpdatedAt, operationId);
  }

  private async handoffDeferredTaskDeletes(
    ownerUserId: string | undefined,
    project: Project,
    taskIdsToDelete: string[],
    taskDeleteBaseUpdatedAtMap?: ProjectPayload['taskDeleteBaseUpdatedAtMap'],
    operationId?: string,
  ): Promise<void> {
    if (!ownerUserId || ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID || taskIdsToDelete.length === 0) {
      return;
    }
    const handoffOperationId = operationId === undefined
      ? undefined
      : createProjectTaskDeleteHandoffOperationId(
          operationId,
          project.id,
          taskIdsToDelete,
          taskDeleteBaseUpdatedAtMap,
        );

    await this.actionQueue.enqueueForOwner(ownerUserId, {
      ...(handoffOperationId === undefined ? {} : { operationId: handoffOperationId }),
      type: 'update',
      entityType: 'project',
      entityId: project.id,
      payload: {
        project,
        sourceUserId: ownerUserId,
        taskIdsToDelete,
        taskDeleteBaseUpdatedAtMap,
      },
    });
    this.logger.info('project 后置删除已写回原 owner 队列', {
      ownerUserId,
      projectId: project.id,
      pendingTaskDeleteCount: taskIdsToDelete.length,
    });
  }

  private captureProjectMutationContext(
    ownerUserId: string,
    projectId: string,
    actionType: ProjectMutationActionType,
    requiresIdentityFence: boolean,
  ): ProjectMutationContext {
    return {
      actionType,
      ownerUserId,
      projectId,
      queueViewGeneration: this.actionQueue.getCurrentQueueViewGeneration(),
      projectMutationViewGeneration: this.actionQueue.getProjectMutationViewGeneration(projectId, ownerUserId),
      sessionGeneration: requiresIdentityFence
        ? this.resolveUserSession()?.getCurrentSessionGeneration() ?? -1
        : 0,
      authFence: this.authService.captureAuthIdentityFence(),
    };
  }

  private isProjectHandoffFenceCurrent(input: ActionQueueProjectConflictHandoffInput): boolean {
    return this.authService.currentUserId() === input.ownerUserId
      && this.authService.captureAuthIdentityFence() === input.authFence
      && this.resolveUserSession()?.isSessionContextCurrent(input.sessionGeneration, input.ownerUserId) === true
      && this.actionQueue.isQueueViewCurrent(input.queueViewGeneration, input.ownerUserId)
      && this.actionQueue.getProjectMutationViewGeneration(input.resolvedProject.id, input.ownerUserId)
        === input.projectMutationViewGeneration;
  }

  private isProjectDeleteReplayCurrent(context?: QueueProcessorContext): boolean {
    return context === undefined
      || (context.leaseSignal?.aborted !== true && context.isCurrent?.() === true);
  }

  private deferProjectDeleteReplay(action: QueuedAction, projectId: string): ActionQueueProcessorResult {
    return this.actionQueue.deferRetry({
      code: 'SYNC_PROJECT_DELETE_REPLAY_STALE',
      message: '项目删除回放已过期，已保留删除意图等待重试',
      details: {
        reason: 'replay_fence_stale',
        actionType: 'project:delete',
        actionId: action.id,
        operationId: action.operationId,
        projectId,
      },
    });
  }

  private getProjectMutationStaleness(context: ProjectMutationContext): ProjectMutationStaleness {
    if (!this.actionQueue.isQueueViewCurrent(context.queueViewGeneration, context.ownerUserId)) {
      this.logger.debug(`${context.actionType} 结果已过期，跳过本地副作用`, {
        projectId: context.projectId,
        ownerUserId: context.ownerUserId,
        queueViewGeneration: context.queueViewGeneration,
        staleReason: 'queue-view-stale',
      });
      return 'queue-view-stale';
    }

    const currentProjectMutationViewGeneration = this.actionQueue.getProjectMutationViewGeneration(
      context.projectId,
      context.ownerUserId,
    );
    if (currentProjectMutationViewGeneration !== context.projectMutationViewGeneration) {
      this.logger.debug(`${context.actionType} 结果已过期，跳过本地副作用`, {
        projectId: context.projectId,
        ownerUserId: context.ownerUserId,
        projectMutationViewGeneration: context.projectMutationViewGeneration,
        currentProjectMutationViewGeneration,
        staleReason: 'project-view-stale',
      });
      return 'project-view-stale';
    }

    return 'current';
  }

  private async processProjectDelete(
    action: QueuedAction, processorContext?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    const payload = action.payload as ProjectDeletePayload;
    const projectId = payload.projectId ?? action.entityId;
    const userId = this.authService.currentUserId();
    if (!userId) {
      this.logger.warn('project:delete 延后：用户认证状态尚未就绪');
      return this.actionQueue.deferRetry(buildAuthPendingRetryErrorPure('project:delete', projectId));
    }
    const sourceUserId = resolveActionSourceUserIdPure(payload.sourceUserId, payload.userId);
    const stopDecision = await this.guardProjectDelete(action, userId, payload, sourceUserId, processorContext);
    if (stopDecision !== null) return stopDecision;
    if (!sourceUserId) {
      return false;
    }
    if (!this.isProjectDeleteReplayCurrent(processorContext)) {
      return this.deferProjectDeleteReplay(action, projectId);
    }

    try {
      const result = processorContext === undefined
        ? await this.projectDelete.deleteProjectFromCloud(
          projectId,
          sourceUserId,
          action.operationId,
          payload.baseUpdatedAt,
        )
        : await this.projectDelete.deleteProjectFromCloud(
          projectId,
          sourceUserId,
          action.operationId,
          payload.baseUpdatedAt,
          processorContext,
        );
      if (!this.isProjectDeleteReplayCurrent(processorContext)) {
        return this.deferProjectDeleteReplay(action, projectId);
      }
      if (result.ok) {
        const settled = await settleProjectDeleteDependentMutations(
          async () => {
            if (!this.isProjectDeleteReplayCurrent(processorContext)) return false;
            const removed = await this.retryQueue.removeByProjectIdDurablyForOwner(projectId, sourceUserId);
            return this.isProjectDeleteReplayCurrent(processorContext) && removed;
          },
          async () => {
            if (!this.isProjectDeleteReplayCurrent(processorContext)) return 0;
            const settlement = await this.actionQueue.settleExactCurrentProjectDeleteSuccess(
              sourceUserId,
              projectId,
              action.id,
              action.operationId,
            );
            return this.isProjectDeleteReplayCurrent(processorContext) ? settlement : 0;
          },
        );
        if (!settled) {
          return this.actionQueue.deferRetry(
            buildProjectDeleteDependentCleanupError(projectId, action.operationId),
          );
        }
        if (!this.isProjectDeleteReplayCurrent(processorContext)) {
          return this.deferProjectDeleteReplay(action, projectId);
        }
        return this.markRemoteActionSuccess(action.id);
      }

      if (result.error.details?.['reason'] === 'replay_fence_stale') {
        return this.deferProjectDeleteReplay(action, projectId);
      }

      throw buildOperationErrorPure(result.error);
    } catch (error) {
      this.logger.error('project:delete 异常', { error, projectId: action.entityId });
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  private async guardProjectDelete(
    action: QueuedAction, userId: string, payload: ProjectDeletePayload, sourceUserId: string | null,
    context?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult | null> {
    const conflict = await this.quarantineConflictingOwnerHints(
      action, 'project:delete', context, payload.sourceUserId, payload.userId,
    );
    if (conflict !== null) return conflict;
    const stop = await this.applyProjectStopDecision(action, resolveProjectDeleteStopDecision({
      projectId: payload.projectId ?? action.entityId, sourceUserId, userId,
    }), context);
    return stop === false ? null : stop;
  }
  private async processProjectMutation(
    action: QueuedAction, actionType: ProjectMutationActionType, mutationKind: ProjectMutationKind,
    processorContext?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    const userId = this.authService.currentUserId();
    const payload = action.payload as ProjectPayload;
    if (!userId) {
      this.logger.warn(`${actionType} 延后：用户认证状态尚未就绪`);
      return this.actionQueue.deferRetry(buildAuthPendingRetryErrorPure(actionType, payload.project.id));
    }

    const mutationContext = this.captureProjectMutationContext(
      userId, payload.project.id, actionType, action.localHandoff !== undefined,
    );
    if (action.localHandoff || payload.conflictHandoff) {
      const fenceStop = this.structuralFenceStopForHandoff(payload);
      if (fenceStop) return fenceStop;
      return this.processActivatedProjectHandoff(action, payload, mutationContext, processorContext);
    }
    const stop = await this.shouldStopProjectMutation(action, userId, payload, mutationKind, processorContext);
    if (stop !== false) return stop;
    try {
      const reconciled = this.reconcileFrozenProjectMirror(action, payload, actionType);
      if (reconciled.deferred) return reconciled.deferred;
      const effectiveOperationId = reconciled.operationId ?? action.operationId;
      const result = await this.saveProjectMutation(reconciled.payload, userId, effectiveOperationId);
      const failureTransferred = reconciled.payload.writePlan === undefined
        && this.wasProjectFailureTransferredToRetryQueue(result, reconciled.payload);
      return await this.resolveProjectMutationResult(
        action, reconciled.payload, result, mutationContext, failureTransferred, processorContext, effectiveOperationId,
      );
    } catch (error) {
      return this.handleProjectMutationError(action.id, actionType, payload, mutationContext, error);
    }
  }

  /**
   * conflict handoff 直接走 SyncRpcClient，不经过 BatchSync 结构栅栏；
   * 结构计划未结算时先延后，避免同一批成员被 handoff 直写。
   */
  private structuralFenceStopForHandoff(payload: ProjectPayload): ActionQueueProcessorResult | null {
    const gate = resolveStructuralQueueWriteGate(
      this.actionQueue, payload.project.id, this.authService.currentUserId(),
    );
    return isWholeProjectWriteFenced(gate)
      ? this.deferStructuralFenceWrite(payload.project.id)
      : null;
  }

  private deferStructuralFenceWrite(projectId: string): ActionQueueProcessorResult {
    return this.actionQueue.deferRetry({
      code: 'SYNC_STRUCTURAL_FENCE_PENDING',
      message: '结构操作尚未结算，项目写入已延后',
      details: { projectId, reason: 'structural_fence_pending' },
    });
  }

  /**
   * 结构操作结算后，frozen mirror 的 tombstone/parent/connection 状态可能已过期。
   *
   * 只有当前 store 确实存在、且可证明不旧于冻结行的行才参与重建（由 rebase 单调校验）；
   * 缺失行保留冻结快照（无时间证据的连接整体延后），由服务端 server-arrival LWW 结算；
   * 只有显式墓碑或 writePlan 的
   * 删除意图才移除实体。catalog 级标记只用于判断本地 catalog 是否就绪，不能证明单个
   * 项目的实体完整性，因此不在此处授权 per-project 剪枝。
   */
  private reconcileFrozenProjectMirror(
    action: QueuedAction,
    payload: ProjectPayload,
    actionType: ProjectMutationActionType,
  ): { payload: ProjectPayload; operationId?: string; deferred?: ActionQueueProcessorResult } {
    if (actionType !== 'project:update') return { payload };
    const ownerUserId = payload.sourceUserId ?? this.authService.currentUserId();
    if (!ownerUserId) return { payload };
    if (!this.hasAuthoritativeProjectCatalog(ownerUserId)) {
      // catalog 尚未就绪（启动恢复/水合未完成）时整体延后；任一 setProjects 恢复
      // catalog 后即可解锁，避免首次水合之后永久无法回放。
      return { payload, deferred: this.deferFrozenMirrorHydration(payload, action) };
    }
    const authoritative = this.projectState.getProjectWithCurrentData(payload.project.id);
    if (!authoritative) {
      // 无权威项目时不能跑单调重建，但未带 wire 时间的连接 upsert 仍不得照旧发出。
      const untimedConnectionIds = collectUntimedConnectionUpsertIds(payload);
      return untimedConnectionIds.length > 0
        ? { payload, deferred: this.deferFrozenMirrorConnectionFreshness(payload, untimedConnectionIds) }
        : { payload };
    }
    const rebased = rebaseFrozenProjectMirror({ payload, authoritative });
    if (rebased.unprovenConnectionIds.length > 0) {
      // 缺失连接没有时间证据时服务端无法识别陈旧身份字段，整体延后而不是照旧发出。
      return { payload, deferred: this.deferFrozenMirrorConnectionFreshness(payload, rebased.unprovenConnectionIds) };
    }
    if (rebased.rebasedTaskIds.length === 0 && rebased.rebasedConnectionIds.length === 0) {
      return { payload };
    }
    // 已消费的 operation_id 不接受变更后的业务 payload（服务端 operation_id_payload_mismatch），
    // 因此为重建结果派生稳定幂等键：同一权威状态重试仍会去重。
    const sourceOperationId = this.resolveFrozenReplayOperationId(action);
    if (sourceOperationId === null) {
      // 持久冻结样本既无 operationId 也无稳定 action id：没有可复用身份，不新造。
      return { payload, deferred: this.deferFrozenMirrorIdentity(payload, action) };
    }
    const operationId = createDerivedSyncOperationId(
      sourceOperationId,
      `frozen-mirror-rebase:${payload.project.id}:${rebased.rebaseKey}`,
    );
    this.logger.info('结构结算后的 frozen mirror 已按当前权威状态重建', {
      projectId: payload.project.id,
      actionId: action.id,
      operationId,
      rebasedTaskIds: rebased.rebasedTaskIds,
      rebasedConnectionIds: rebased.rebasedConnectionIds,
    });
    return { payload: rebased.payload, operationId };
  }


  private deferFrozenMirrorHydration(payload: ProjectPayload, action: QueuedAction): ActionQueueProcessorResult {
    this.logger.info('权威 catalog 未证明，项目 mirror 回放延后', {
      projectId: payload.project.id,
      actionId: action.id,
    });
    return this.actionQueue.deferRetry({
      code: 'SYNC_PROJECT_MIRROR_HYDRATION_PENDING',
      message: '权威本地数据尚未就绪，项目镜像回放延后',
      details: { projectId: payload.project.id, reason: 'authoritative_catalog_pending' },
    });
  }

  private deferFrozenMirrorConnectionFreshness(
    payload: ProjectPayload,
    connectionIds: string[],
  ): ActionQueueProcessorResult {
    return this.actionQueue.deferRetry({
      code: 'SYNC_PROJECT_MIRROR_CONNECTION_FRESHNESS_PENDING',
      message: '缺失连接缺少时间证据，项目镜像回放延后',
      details: { projectId: payload.project.id, connectionIds, reason: 'connection_freshness_pending' },
    });
  }

  private deferFrozenMirrorIdentity(payload: ProjectPayload, action: QueuedAction): ActionQueueProcessorResult {
    return this.actionQueue.deferRetry({
      code: 'SYNC_PROJECT_MIRROR_IDENTITY_PENDING',
      message: '项目镜像缺少可复用身份，回放延后',
      details: { projectId: payload.project.id, actionId: action.id, reason: 'operation_identity_pending' },
    });
  }

  /** 缺 operationId 的持久化样本复用既有兼容身份（action.id → 派生 id）；无证据则返回 null。 */
  private resolveFrozenReplayOperationId(action: QueuedAction): string | null {
    if (typeof action.operationId === 'string' && action.operationId.length > 0) return action.operationId;
    if (typeof action.id === 'string' && action.id.length > 0) {
      return normalizeQueuedActionOperationId(action.operationId, action.id);
    }
    return null;
  }

  private hasAuthoritativeProjectCatalog(ownerUserId: string): boolean {
    const projectState = this.projectState as ProjectStateService & {
      hasAuthoritativeProjectCatalog?: (targetOwnerUserId?: string) => boolean;
    };
    return typeof projectState.hasAuthoritativeProjectCatalog === 'function'
      ? projectState.hasAuthoritativeProjectCatalog(ownerUserId)
      : false;
  }

  private async processActivatedProjectHandoff(
    action: QueuedAction,
    payload: ProjectPayload,
    mutationContext: ProjectMutationContext,
    processorContext?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    return runActivatedProjectHandoff<ActionQueueProcessorResult>({
      leaseSignal: processorContext?.leaseSignal, action, ownerUserId: mutationContext.ownerUserId,
      execute: async signal => await this.injector.get(ProjectConflictDirectSyncService, null)
        ?.executeActivatedHandoff({ action, abortSignal: signal, ...mutationContext }) ?? null,
      settle: (fence, confirmedProject) => this.settleProjectConflictHandoff({
        action, resolvedProject: confirmedProject ?? payload.project, ...mutationContext,
      }, fence),
      complete: async () => {
        this.markRemoteActionSuccess(action.id);
        await this.clearMatchingActiveConflict(action, mutationContext);
        return true;
      },
      defer: outcome => this.actionQueue.deferRetry(buildProjectProcessorRetryErrorPure(
        new Error(`project conflict local handoff ${outcome}`),
        mutationContext.actionType, mutationContext.projectId,
      )),
      blocked: () => {
        // A permanent remote tombstone, or a stale decision that was replaced
        // against a fresh baseline, cannot be replayed with the same payload.
        // Retire this queue action without clearing the replacement conflict
        // evidence published by the direct sync layer.
        this.actionQueue.markActionResolvedWithoutRemote(action.id);
        return true;
      },
    });
  }

  private saveProjectMutation(
    payload: ProjectPayload,
    userId: string,
    operationId?: string,
  ): Promise<ProjectSyncResult> {
    if (operationId !== undefined && payload.writePlan !== undefined) {
      return this.projectSaveCoordinator.save(
        payload.project, userId, payload.taskIdsToDelete, payload.taskDeleteBaseUpdatedAtMap, operationId, payload.writePlan,
      );
    }
    if (operationId !== undefined) {
      return this.projectSaveCoordinator.save(
        payload.project, userId, payload.taskIdsToDelete, payload.taskDeleteBaseUpdatedAtMap, operationId,
      );
    }
    if (payload.taskDeleteBaseUpdatedAtMap !== undefined) {
      return this.projectSaveCoordinator.save(
        payload.project, userId, payload.taskIdsToDelete, payload.taskDeleteBaseUpdatedAtMap,
      );
    }
    return this.projectSaveCoordinator.save(payload.project, userId, payload.taskIdsToDelete);
  }

  /**
   * 后置删除的父 operationId 选择：未变更的单个删除保留原始父 id（此前 RPC 幂等），
   * 仅新增/基线变化的删除使用重建后的父 id；batch handoff 的 id 已绑定实际子集 payload。
   */
  private async resolveProjectMutationResult(
    action: QueuedAction, payload: ProjectPayload, result: ProjectSyncResult,
    mutationContext: ProjectMutationContext, failureTransferred: boolean,
    processorContext: QueueProcessorContext | undefined,
    effectiveOperationId: string | undefined,
  ): Promise<ActionQueueProcessorResult> {
    if (result.conflict) {
      return this.handleProjectMutationConflict(payload, result, mutationContext);
    }

    if (result.success) {
      const persistedProject = result.newVersion !== undefined
        ? { ...payload.project, version: result.newVersion }
        : payload.project;
      const originalPayload = action.payload as ProjectPayload;
      const deletesHandled = await this.replayDeferredTaskDeletes(
        persistedProject,
        payload.taskIdsToDelete,
        payload.sourceUserId,
        payload.taskDeleteBaseUpdatedAtMap,
        mutationContext,
        effectiveOperationId,
        {
          originalOperationId: action.operationId,
          originalTaskIds: originalPayload.taskIdsToDelete ?? [],
          originalBaseMap: originalPayload.taskDeleteBaseUpdatedAtMap,
        },
      );
      if (!deletesHandled) return this.deferStructuralFenceWrite(payload.project.id);
    }

    const stale = this.resolveStaleProjectMutation(
      action, result, mutationContext, failureTransferred, processorContext,
    );
    if (stale !== null) return stale;
    return this.resolveCurrentProjectMutationResult(
      action, payload, result, mutationContext, failureTransferred, processorContext,
    );
  }

  private resolveStaleProjectMutation(
    action: QueuedAction, result: ProjectSyncResult, mutationContext: ProjectMutationContext,
    failureTransferred: boolean, context?: QueueProcessorContext,
  ): ActionQueueProcessorResult | null {
    const retryError = () => buildProjectSyncRetryErrorPure(
      result, mutationContext.actionType, mutationContext.projectId,
    );
    if (!this.isProcessorContextCurrent(context)) return this.actionQueue.deferRetry(retryError());
    const staleness = this.getProjectMutationStaleness(mutationContext);
    if (staleness === 'project-view-stale') {
      this.actionQueue.markActionResolvedWithoutRemote(action.id);
      return true;
    }
    if (staleness !== 'queue-view-stale') return null;
    if (result.success || result.conflict === true || failureTransferred) return true;
    if (result.terminal === true) return this.actionQueue.deferRetry(retryError());
    return this.actionQueue.failRetry(retryError());
  }

  private async quarantineTerminalProjectMutation(
    action: QueuedAction, result: ProjectSyncResult, mutationContext: ProjectMutationContext,
    context?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    const confirmed = await this.confirmDeadLetterDurably(
      mutationContext.ownerUserId, action, result.failureReason ?? '项目同步失败',
      () => this.getProjectMutationStaleness(mutationContext) === 'current'
        && this.isProcessorContextCurrent(context),
    );
    return confirmed || this.actionQueue.deferRetry(
      buildProjectSyncRetryErrorPure(result, mutationContext.actionType, mutationContext.projectId),
    );
  }

  private confirmDeadLetterDurably(
    ownerUserId: string, action: QueuedAction, reason: string, fence: () => boolean,
  ): Promise<boolean> {
    return this.actionQueue.moveToDeadLetterDurablyForOwner(ownerUserId, action, reason, fence)
      .then(status => status === 'dead-letter');
  }
  private async resolveCurrentProjectMutationResult(
    action: QueuedAction, payload: ProjectPayload, result: ProjectSyncResult,
    mutationContext: ProjectMutationContext, failureTransferred: boolean,
    processorContext?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    if (result.success) {
      this.updateProjectVersionIfNeeded(payload.project.id, result.newVersion);
      return this.markRemoteActionSuccess(action.id);
    }

    if (result.deferred && failureTransferred) {
      this.logProjectRetryQueueHandoff(payload, result, mutationContext.actionType);
      return true;
    }

    if (result.deferred) {
      return this.actionQueue.deferRetry(
        buildProjectSyncRetryErrorPure(result, mutationContext.actionType, payload.project.id),
      );
    }

    if (result.terminal) {
      return await this.quarantineTerminalProjectMutation(
        action, result, mutationContext, processorContext,
      );
    }

    if (result.hasTerminalConflicts) return this.handleProjectMutationConflict(payload, result, mutationContext);

    if (result.partialRetryHandoff) {
      return this.deferPartialProjectRetryHandoff(payload, result, mutationContext.actionType);
    }

    if (failureTransferred) {
      this.logProjectRetryQueueHandoff(payload, result, mutationContext.actionType);
      return true;
    }

    this.logger.warn(`${mutationContext.actionType} 同步未完成，保留 ActionQueue 重试`, {
      projectId: payload.project.id,
      failureReason: result.failureReason,
      failedTaskIds: result.failedTaskIds,
      failedConnectionIds: result.failedConnectionIds,
      retryEnqueued: result.retryEnqueued,
    });
    return this.actionQueue.failRetry(
      buildProjectSyncRetryErrorPure(result, mutationContext.actionType, payload.project.id),
    );
  }

  private updateProjectVersionIfNeeded(projectId: string, newVersion: number | undefined): void {
    if (newVersion === undefined) return;

    this.projectState.updateProjects(projects => projects.map(project =>
      project.id === projectId ? { ...project, version: newVersion } : project
    ));
  }

  private async handleProjectMutationConflict(
    payload: ProjectPayload,
    result: ProjectSyncResult,
    mutationContext: ProjectMutationContext,
  ): Promise<ActionQueueProcessorResult> {
    this.logger.warn(`${mutationContext.actionType} 冲突`, { projectId: payload.project.id });
    try {
      const saved = await this.persistProjectConflictEvidence(
        payload.project, mutationContext, payload.taskIdsToDelete,
        payload.taskDeleteBaseUpdatedAtMap, result.remoteData,
      );
      if (saved) return result.partialRetryHandoff
        ? this.deferPartialProjectRetryHandoff(payload, result, mutationContext.actionType) : true;
    } catch (error) {
      this.logger.warn('项目冲突未能耐久保存，保留原队列项', { error, projectId: payload.project.id });
    }
    return this.actionQueue.deferRetry({
      code: 'SYNC_PROJECT_CONFLICT_PERSISTENCE_PENDING',
      message: '项目冲突尚未耐久保存，已保留原始离线变更',
      details: { actionType: mutationContext.actionType, projectId: payload.project.id },
    });
  }

  private deferPartialProjectRetryHandoff(
    payload: ProjectPayload,
    result: ProjectSyncResult,
    actionType: ProjectMutationActionType,
  ): ActionQueueProcessorResult {
    this.logger.info(`${actionType} 部分转交 RetryQueue，等待下一轮回放`, {
      projectId: payload.project.id,
      retryEnqueued: result.retryEnqueued,
      failedTaskIds: result.failedTaskIds,
      failedConnectionIds: result.failedConnectionIds,
      failureReason: result.failureReason,
    });
    return this.actionQueue.deferRetry(buildPartialRetryHandoffErrorPure(result));
  }

  private logProjectRetryQueueHandoff(
    payload: ProjectPayload,
    result: ProjectSyncResult,
    actionType: ProjectMutationActionType,
  ): void {
    this.logger.info(`${actionType} 已转交 RetryQueue，当前 ActionQueue 项视为完成`, {
      projectId: payload.project.id,
      retryEnqueued: result.retryEnqueued,
      failedTaskIds: result.failedTaskIds,
      failedConnectionIds: result.failedConnectionIds,
    });
  }

  private handleProjectMutationError(
    actionId: string,
    actionType: ProjectMutationActionType,
    payload: ProjectPayload,
    mutationContext: ProjectMutationContext,
    error: unknown,
  ): ActionQueueProcessorResult {
    const staleness = this.getProjectMutationStaleness(mutationContext);
    if (staleness === 'project-view-stale') {
      this.actionQueue.markActionResolvedWithoutRemote(actionId);
      return true;
    }

    this.logProcessorFailure(actionType, error, { projectId: payload.project.id });
    return this.actionQueue.failRetry(
      buildProjectProcessorRetryErrorPure(error, actionType, payload.project.id),
    );
  }

  private wasProjectFailureTransferredToRetryQueue(
    result: ProjectSyncResult,
    payload: ProjectPayload,
  ): boolean {
    return wasProjectFailureTransferredToRetryQueuePure(result, payload, {
      projectRetryPayloadMatches: candidate => this.doesProjectRetryPayloadMatch(candidate),
    });
  }

  private doesProjectRetryPayloadMatch(payload: ProjectPayload): boolean {
    const ownerUserId = resolveProjectRetryOwnerUserId(
      payload.sourceUserId,
      this.authService.currentUserId(),
    );
    const queuedProjectRetry = this.retryQueue.findItemForOwner(
      'project',
      payload.project.id,
      ownerUserId,
    ) as ProjectRetryPayloadCandidate | null | undefined;

    return doesProjectRetryPayloadMatchPure(payload, queuedProjectRetry);
  }

  private async applyProjectStopDecision(
    action: QueuedAction, decision: ProjectProcessorStopDecision, context?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    if (decision.kind === 'continue') return false;
    if (decision.kind === 'warn') {
      this.logger.warn(decision.message, decision.data);
      return true;
    }
    return await this.quarantineLegacyQueueAction(action, decision.reason, context);
  }

  private shouldStopProjectMutation(
    action: QueuedAction, userId: string, payload: ProjectPayload, actionType: 'create' | 'update',
    context?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    return this.applyProjectStopDecision(action, resolveProjectMutationStopDecision({
      actionType, currentProjectSyncSource: this.projectState.getProject(payload.project.id)?.syncSource,
      payloadProjectSyncSource: payload.project.syncSource, projectId: payload.project.id,
      sourceUserId: payload.sourceUserId, userId,
    }), context);
  }

  private async persistProjectConflictEvidence(
    localProject: Project,
    mutationContext: ProjectMutationContext,
    pendingTaskDeleteIds?: string[],
    pendingTaskDeleteBaseUpdatedAtMap?: ProjectPayload['taskDeleteBaseUpdatedAtMap'],
    remoteProject?: Project,
  ): Promise<boolean> {
    return captureActionQueueConflict({
      localProject,
      ownerUserId: mutationContext.ownerUserId,
      pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap,
      isCurrent: () => this.authService.currentUserId() === mutationContext.ownerUserId
        && this.authService.captureAuthIdentityFence() === mutationContext.authFence
        && this.getProjectMutationStaleness(mutationContext) === 'current',
      loadRemoteProject: () => this.projectData.loadFullProjectOptimized(localProject.id),
      remoteHandler: this.projectConflictHandler,
      remoteProject,
    }, {
      storage: this.conflictStorage,
      saveConflict: record => this.conflictStorage.saveConflict(record),
      warn: (title, message) => this.toast.warning(title, message),
    });
  }



  private async quarantineLegacyQueueAction(
    action: QueuedAction, reason: string, processorContext?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    const ownerUserId = this.authService.currentUserId();
    if (!ownerUserId) return this.deferQuarantine(action, reason);
    this.logger.warn('检测到需人工确认的离线队列项，正在持久化转入失败记录', {
      actionId: action.id, entityType: action.entityType, entityId: action.entityId, reason,
    });
    if (!await this.confirmDeadLetterDurably(
      ownerUserId, action, reason, () => this.isProcessorContextCurrent(processorContext),
    )) return this.deferQuarantine(action, reason);
    if (!this.legacyQueueWarningShown) {
      this.legacyQueueWarningShown = true;
      this.toast.warning('检测到待确认的离线变更', '旧版或跨账号的队列项已转入失败记录，请确认后再重试');
    }
    return true;
  }

  private isProcessorContextCurrent(context?: QueueProcessorContext): boolean {
    return !context || (context.leaseSignal?.aborted !== true && context.isCurrent?.() !== false);
  }

  private deferQuarantine(action: QueuedAction, reason: string): ActionQueueProcessorResult {
    return this.actionQueue.deferRetry({
      code: 'SYNC_ACTION_QUARANTINE_PENDING', message: '离线队列项尚未完成持久化隔离，已保留原队列',
      details: { reason: 'quarantine_not_confirmed', actionId: action.id, quarantineReason: reason },
    });
  }
}

interface DeferredDeleteReplayIdentity {
  originalOperationId: string | undefined;
  originalTaskIds: readonly string[];
  originalBaseMap: ProjectPayload['taskDeleteBaseUpdatedAtMap'];
}

/** 未变更的单个删除沿用原父 operationId，保证此前 RPC 的幂等；仅新增/基线变化的删除使用新父 id。 */
function collectPreservedDeleteTaskIds(
  effectiveTaskIds: string[],
  effectiveBaseMap: ProjectPayload['taskDeleteBaseUpdatedAtMap'],
  identity: DeferredDeleteReplayIdentity | undefined,
): Set<string> {
  const preserved = new Set<string>();
  if (!identity || !identity.originalOperationId) return preserved;
  const originalTaskIds = new Set(identity.originalTaskIds.map(normalizeTaskId));
  for (const taskId of effectiveTaskIds) {
    const normalized = normalizeTaskId(taskId);
    if (!originalTaskIds.has(normalized)) continue;
    if (sameDeleteBase(identity.originalBaseMap, effectiveBaseMap, taskId)) preserved.add(normalized);
  }
  return preserved;
}

function sameDeleteBase(
  original: ProjectPayload['taskDeleteBaseUpdatedAtMap'],
  effective: ProjectPayload['taskDeleteBaseUpdatedAtMap'],
  taskId: string,
): boolean {
  const originalHas = !!original && Object.prototype.hasOwnProperty.call(original, taskId);
  const effectiveHas = !!effective && Object.prototype.hasOwnProperty.call(effective, taskId);
  if (originalHas !== effectiveHas) return false;
  if (!originalHas) return true;
  return (original?.[taskId] ?? null) === (effective?.[taskId] ?? null);
}

function normalizeTaskId(taskId: string): string {
  return taskId.toLowerCase();
}

/** 无权威项目早退前检查：计划 upsert 的连接若没有任何 wire 时间（updated_at/deleted_at），不得照旧发出。 */
function collectUntimedConnectionUpsertIds(payload: ProjectPayload): string[] {
  const connections = payload.project.connections ?? [];
  const planned = payload.writePlan?.connectionUpsertIds
    ?? connections.filter(connection => !connection.deletedAt).map(connection => connection.id);
  const byId = new Map(connections.map(connection => [normalizeTaskId(connection.id), connection]));
  const untimed: string[] = [];
  for (const connectionId of planned) {
    const connection = byId.get(normalizeTaskId(connectionId));
    if (!connection) continue;
    if (hasWireTimestamp(connection.updatedAt) || hasWireTimestamp(connection.deletedAt)) continue;
    untimed.push(connectionId);
  }
  return untimed;
}

function hasWireTimestamp(value: string | null | undefined): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  return Number.isFinite(Date.parse(value));
}
