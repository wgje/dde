import { Injectable, inject } from '@angular/core';
import { CircuitBreakerService } from '../../../../services/circuit-breaker.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { RECOVERABLE_SYNC_ERROR_MESSAGES } from '../../../../config';
import { nowISO } from '../../../../utils/date';
import type { Project, Task } from '../../../../models';
import { createProjectTaskDeleteBatchOperationId } from '../../../../services/project-operation-child-operation-id';
import { RetryQueueService } from './retry-queue.service';
import { SyncStateService } from './sync-state.service';
import type {
  BatchSyncResult,
  PreparedProjectSaveBatch,
  ProjectSaveBatchContext,
} from './batch-sync.types';
import { classifyProjectSaveFailures } from './project-save-plan';
import { ProjectSaveConnectionBatchService } from './project-save-connection-batch.service';
import { ProjectSaveEntityStateService } from './project-save-entity-state.service';
import { ProjectSaveTaskBatchService } from './project-save-task-batch.service';
import {
  type StructuralFenceFootprint,
  hasStructuralFence,
  isConnectionFenced,
  isTaskFenced,
} from '../../../../services/project-save-structural-fence';

@Injectable({ providedIn: 'root' })
export class ProjectSaveBatchExecutorService {
  private readonly logger = inject(LoggerService).category('BatchSync');
  private readonly sentryLazyLoader = inject(SentryLazyLoaderService);
  private readonly circuitBreaker = inject(CircuitBreakerService);
  private readonly retryQueue = inject(RetryQueueService);
  private readonly syncState = inject(SyncStateService);
  private readonly entityState = inject(ProjectSaveEntityStateService);
  private readonly taskBatch = inject(ProjectSaveTaskBatchService);
  private readonly connectionBatch = inject(ProjectSaveConnectionBatchService);

  async runProjectSaveBatch(context: ProjectSaveBatchContext): Promise<BatchSyncResult> {
    try {
      const prepared = await this.prepareProjectSaveBatch(context);
      this.recordStructuralFenceBlocks(context, prepared);
      if (!context.isSessionCurrent()) {
        return this.createProjectSessionChangedResult(context);
      }
      const projectPushResult = await this.projectPushWithFenceBoundary(context);
      if (projectPushResult) {
        return projectPushResult;
      }

      const beforePurgeStop = this.refreshStructuralFence(context);
      if (beforePurgeStop) return beforePurgeStop;
      await this.purgeDeletedTasks(context);
      if (!context.isSessionCurrent()) {
        return this.createProjectSessionChangedResult(context);
      }
      const afterPurgeStop = this.refreshStructuralFence(context);
      if (afterPurgeStop) return afterPurgeStop;
      await this.connectionBatch.pushDeletedConnections(context, prepared.connectionTombstoneIds);
      if (!context.isSessionCurrent()) {
        return this.createProjectSessionChangedResult(context);
      }
      const beforeTaskPushStop = this.refreshStructuralFence(context);
      if (beforeTaskPushStop) return beforeTaskPushStop;
      const successfulTaskIds = await this.taskBatch.pushProjectTasks(
        context,
        this.filterFencedTasks(context, prepared.tasksToSync),
      );
      if (!context.isSessionCurrent()) {
        return this.createProjectSessionChangedResult(context);
      }
      const beforeActiveConnectionStop = this.refreshStructuralFence(context);
      if (beforeActiveConnectionStop) return beforeActiveConnectionStop;
      await this.connectionBatch.pushActiveConnections(
        context,
        this.filterFencedConnectionUpserts(context, prepared),
        successfulTaskIds,
      );
      if (!context.isSessionCurrent()) {
        return this.createProjectSessionChangedResult(context);
      }
      const beforeFinishStop = this.refreshStructuralFence(context);
      if (beforeFinishStop) return beforeFinishStop;

      return this.finishProjectSaveBatch(context, prepared.tasksToSync.length);
    } catch (error) {
      return this.handleProjectSaveBatchError(error, context);
    }
  }

  private async prepareProjectSaveBatch(context: ProjectSaveBatchContext): Promise<PreparedProjectSaveBatch> {
    const tombstoneIds = await context.callbacks.getTombstoneIds(context.projectSnapshot.id);
    if (!context.isSessionCurrent()) {
      return {
        tasksToSync: [],
        connectionTombstoneIds: new Set<string>(),
        connectionUpsertIds: new Set<string>(),
        blockedTaskIds: [],
        blockedConnectionIds: [],
      };
    }
    const { preparation, projectSnapshot, project, state } = context;
    const savePlan = preparation.savePlan;
    const taskUpsertIds = new Set(savePlan.taskUpsertIds);
    const connectionUpsertIds = new Set(savePlan.connectionUpsertIds);

    state.failedTaskIds.push(...this.reconcileSuppressedProjectTasks(context));
    state.failedConnectionIds.push(...this.reconcileSuppressedProjectConnections(context));

    const tasksToSync = projectSnapshot.tasks.filter(task => {
      if (!taskUpsertIds.has(task.id) || tombstoneIds.has(task.id)) {
        return false;
      }

      return !this.entityState.isTaskSuppressedUntilFreshEdit(
        project.id,
        task.id,
        preparation.changedTaskIds,
      );
    });
    const connectionTombstoneIds = await context.callbacks.getConnectionTombstoneIds(projectSnapshot.id);
    return {
      tasksToSync,
      connectionTombstoneIds,
      connectionUpsertIds,
      blockedTaskIds: preparation.blockedTaskIds,
      blockedConnectionIds: this.collectBlockedConnectionIds(context, projectSnapshot),
    };
  }

  private async projectPushWithFenceBoundary(
    context: ProjectSaveBatchContext,
  ): Promise<BatchSyncResult | null> {
    const fenceStop = this.refreshStructuralFence(context);
    if (fenceStop) return fenceStop;
    return this.pushProjectMetadata(context);
  }

  /**
   * 每个真实写入口在异步边界后以当前 owner/project 重读栅栏。
   * owner 切换会让队列状态变为 unknown，必须 fail-closed 停止整批；
   * 已知足迹并入批次上下文，只过滤受影响的写，不再整批停机。
   */
  private refreshStructuralFence(context: ProjectSaveBatchContext): BatchSyncResult | null {
    if (!context.resolveStructuralFence) return null;
    const fence = context.resolveStructuralFence();
    if (fence === 'unknown') {
      context.state.structuralFenceBlocked = true;
      return this.createStructuralFenceStopResult(context, 'structural fence state unknown');
    }
    this.mergeStructuralFence(context, fence);
    return null;
  }

  private mergeStructuralFence(context: ProjectSaveBatchContext, fence: StructuralFenceFootprint): void {
    if (!hasStructuralFence(fence)) return;
    if (!context.structuralFence) {
      context.structuralFence = fence;
      return;
    }
    for (const taskId of fence.taskIds) context.structuralFence.taskIds.add(taskId);
    for (const connectionId of fence.connectionIds) context.structuralFence.connectionIds.add(connectionId);
  }

  /** 已知栅栏只过滤过期写；被拦下的实体保留为未完成，交给重试回放。 */
  private filterFencedTasks(context: ProjectSaveBatchContext, tasks: Task[]): Task[] {
    const fence = context.structuralFence;
    if (!hasStructuralFence(fence)) return tasks;
    return tasks.filter(task => {
      if (!isTaskFenced(fence, task.id)) return true;
      this.markTaskFenceBlocked(context, task.id);
      return false;
    });
  }

  private filterFencedConnectionUpserts(
    context: ProjectSaveBatchContext,
    prepared: PreparedProjectSaveBatch,
  ): PreparedProjectSaveBatch {
    const fence = context.structuralFence;
    if (!hasStructuralFence(fence)) return prepared;
    const connectionUpsertIds = new Set<string>();
    for (const connectionId of prepared.connectionUpsertIds) {
      if (isConnectionFenced(fence, connectionId)) {
        this.markConnectionFenceBlocked(context, connectionId);
        continue;
      }
      connectionUpsertIds.add(connectionId);
    }
    return { ...prepared, connectionUpsertIds };
  }

  private filterFencedTaskDeletes(context: ProjectSaveBatchContext, taskDeleteIds: string[]): string[] {
    const fence = context.structuralFence;
    if (!hasStructuralFence(fence)) return taskDeleteIds;
    return taskDeleteIds.filter(taskId => {
      if (!isTaskFenced(fence, taskId)) return true;
      this.markTaskFenceBlocked(context, taskId);
      return false;
    });
  }

  private markTaskFenceBlocked(context: ProjectSaveBatchContext, taskId: string): void {
    context.state.structuralFenceBlocked = true;
    if (!context.state.failedTaskIds.includes(taskId)) context.state.failedTaskIds.push(taskId);
  }

  private markConnectionFenceBlocked(context: ProjectSaveBatchContext, connectionId: string): void {
    context.state.structuralFenceBlocked = true;
    if (!context.state.failedConnectionIds.includes(connectionId)) {
      context.state.failedConnectionIds.push(connectionId);
    }
  }

  private createStructuralFenceStopResult(
    context: ProjectSaveBatchContext,
    failureReason: string,
  ): BatchSyncResult {
    this.syncState.setSyncing(false);
    return {
      success: false,
      projectPushed: context.state.projectPushed,
      failedTaskIds: Array.from(new Set(context.state.failedTaskIds)),
      failedConnectionIds: Array.from(new Set(context.state.failedConnectionIds)),
      retryEnqueued: Array.from(new Set(context.state.retryEnqueued)),
      partialRetryHandoff: true,
      failureReason,
    };
  }

  /** deletedAt 连接由快照驱动删除，不经过 savePlan.connectionDeleteIds，必须单独栅栏。 */
  private collectBlockedConnectionIds(context: ProjectSaveBatchContext, projectSnapshot: Project): string[] {
    const fence = context.structuralFence;
    if (!hasStructuralFence(fence)) return [];
    const blocked = new Set<string>(context.preparation.blockedConnectionIds);
    for (const connection of projectSnapshot.connections) {
      if (connection.deletedAt && isConnectionFenced(fence, connection.id)) blocked.add(connection.id);
    }
    return [...blocked];
  }

  private recordStructuralFenceBlocks(context: ProjectSaveBatchContext, prepared: PreparedProjectSaveBatch): void {
    if (prepared.blockedTaskIds.length === 0 && prepared.blockedConnectionIds.length === 0) return;
    context.state.structuralFenceBlocked = true;
    context.state.failedTaskIds.push(...prepared.blockedTaskIds);
    context.state.failedConnectionIds.push(...prepared.blockedConnectionIds);
    this.logger.info('结构操作未结算，已栅栏普通 mirror 写入', {
      projectId: context.project.id,
      blockedTaskIds: prepared.blockedTaskIds,
      blockedConnectionIds: prepared.blockedConnectionIds,
    });
  }

  private reconcileSuppressedProjectTasks(context: ProjectSaveBatchContext): string[] {
    return this.entityState.reconcileSuppressedTasks(
      context.project.id,
      (id, fingerprint) => {
        if (context.preparation.changedTaskIds.has(id)) {
          return false;
        }

        const task = context.preparation.taskSnapshotById.get(id);
        return !!task && this.entityState.createTaskConflictFingerprint(task) === fingerprint;
      },
    );
  }

  private reconcileSuppressedProjectConnections(context: ProjectSaveBatchContext): string[] {
    return this.entityState.reconcileSuppressedConnections(
      context.project.id,
      (id, fingerprint) => {
        if (context.preparation.changedConnectionIds.has(id)) {
          return false;
        }

        const connection = context.preparation.connectionSnapshotById.get(id);
        return !!connection && this.entityState.createConnectionConflictFingerprint(connection) === fingerprint;
      },
    );
  }

  private async pushProjectMetadata(context: ProjectSaveBatchContext): Promise<BatchSyncResult | null> {
    const projectPushResult = await this.pushProjectForMetadata(context);
    if (!context.isSessionCurrent()) {
      return this.createProjectSessionChangedResult(context);
    }
    context.state.projectPushed = projectPushResult.success;

    if (projectPushResult.conflict) {
      return this.createProjectMetadataConflictResult(context, projectPushResult);
    }

    if (context.state.projectPushed) {
      return null;
    }

    if (projectPushResult.retryEnqueued) {
      context.retryTracker.recordDurableRetryMarker(`project:${context.projectSnapshot.id}`);
    }
    const failureReason = projectPushResult.failureReason ?? 'project metadata sync failed';
    return this.createProjectMetadataFailureResult(context, projectPushResult, failureReason);
  }

  private async createProjectSessionChangedResult(context: ProjectSaveBatchContext): Promise<BatchSyncResult> {
    if (!context.state.retryEnqueued.includes(`project:${context.project.id}`)) {
      await context.retryTracker.enqueueProjectRetry();
    }
    this.logger.info('项目批同步会话已切换，旧批次停止并回退到原 owner 重试队列', {
      projectId: context.project.id,
      userId: context.userId,
    });
    return {
      success: false,
      projectPushed: false,
      failedTaskIds: context.state.failedTaskIds,
      failedConnectionIds: context.state.failedConnectionIds,
      retryEnqueued: context.state.retryEnqueued,
      failureReason: 'project sync session changed',
    };
  }

  private pushProjectForMetadata(
    context: ProjectSaveBatchContext,
  ): ReturnType<ProjectSaveBatchContext['callbacks']['pushProject']> {
    // sync_upsert_project 携带删除列表；结构栅栏成员不得经 project RPC 删除。
    const pendingTaskIdsToDelete = this.filterFencedTaskDeletes(context, context.pendingTaskIdsToDelete);
    if (context.taskDeleteBaseUpdatedAtMap !== undefined) {
      return context.operationId === undefined
        ? context.callbacks.pushProject(
            context.projectSnapshot,
            false,
            context.userId,
            pendingTaskIdsToDelete,
            context.taskDeleteBaseUpdatedAtMap,
          )
        : context.callbacks.pushProject(
            context.projectSnapshot,
            false,
            context.userId,
            pendingTaskIdsToDelete,
            context.taskDeleteBaseUpdatedAtMap,
            context.operationId,
          );
    }

    return context.operationId === undefined
      ? context.callbacks.pushProject(
          context.projectSnapshot,
          false,
          context.userId,
          pendingTaskIdsToDelete,
        )
      : context.callbacks.pushProject(
          context.projectSnapshot,
          false,
          context.userId,
          pendingTaskIdsToDelete,
          undefined,
          context.operationId,
        );
  }

  private createProjectMetadataConflictResult(
    context: ProjectSaveBatchContext,
    projectPushResult: Awaited<ReturnType<ProjectSaveBatchContext['callbacks']['pushProject']>>,
  ): BatchSyncResult {
    this.syncState.setSyncing(false);
    this.syncState.setSyncError('检测到版本冲突', { conflictProjectId: context.project.id });
    return {
      success: false,
      conflict: true,
      remoteData: projectPushResult.remoteData,
      projectPushed: context.state.projectPushed,
      failedTaskIds: context.state.failedTaskIds,
      failedConnectionIds: context.state.failedConnectionIds,
      retryEnqueued: context.state.retryEnqueued,
      failureReason: projectPushResult.failureReason ?? 'project sync version conflict',
    };
  }

  private createProjectMetadataFailureResult(
    context: ProjectSaveBatchContext,
    projectPushResult: Awaited<ReturnType<ProjectSaveBatchContext['callbacks']['pushProject']>>,
    failureReason: string,
  ): BatchSyncResult {
    this.syncState.setSyncing(false);
    if (projectPushResult.terminal) {
      this.syncState.setSyncError(failureReason);
    } else if (projectPushResult.retryEnqueued) {
      this.syncState.setSyncError(null);
    } else {
      this.syncState.setSyncError('项目元数据同步失败，已停止批量同步并等待重试');
    }
    return {
      success: false,
      projectPushed: context.state.projectPushed,
      failedTaskIds: context.state.failedTaskIds,
      failedConnectionIds: context.state.failedConnectionIds,
      retryEnqueued: context.state.retryEnqueued,
      failureReason,
      terminal: projectPushResult.terminal,
    };
  }

  private async purgeDeletedTasks(context: ProjectSaveBatchContext): Promise<void> {
    const taskDeleteIds = this.filterFencedTaskDeletes(context, context.preparation.savePlan.taskDeleteIds);
    if (taskDeleteIds.length === 0) {
      return;
    }

    const trackedTaskDeleteIds = new Set(context.changes.taskIdsToDelete);
    for (const taskId of taskDeleteIds) {
      this.retryQueue.removeByEntityForOwner('task', taskId, context.userId);
    }
    const taskDeleteBaseUpdatedAtMap = this.buildTaskDeleteBaseUpdatedAtMap(context, taskDeleteIds);
    const purgeResult = taskDeleteBaseUpdatedAtMap === undefined
      ? await this.purgeTasksWithoutBaseUpdatedAtMap(context, taskDeleteIds)
      : await this.purgeTasksWithBaseUpdatedAtMap(context, taskDeleteIds, taskDeleteBaseUpdatedAtMap);
    if (!context.isSessionCurrent()) {
      return;
    }
    const deletedTaskIds = purgeResult.deletedTaskIds ?? (purgeResult.success ? taskDeleteIds : []);
    context.state.taskPurgeSucceeded = purgeResult.success;
    for (const taskId of deletedTaskIds) {
      if (trackedTaskDeleteIds.has(taskId)) {
        this.entityState.clearTaskChangeAfterSuccessfulPush(
          context.projectSnapshot.id,
          taskId,
          context.batchChangeRevision,
        );
      }
    }

    if (context.state.taskPurgeSucceeded) {
      return;
    }

    const skippedTaskIds = purgeResult.skippedTaskIds ?? [];
    const skippedTaskIdSet = new Set(skippedTaskIds);
    const failedTaskIds = taskDeleteIds.filter(
      taskId => !deletedTaskIds.includes(taskId) && !skippedTaskIdSet.has(taskId),
    );
    this.handleSkippedTaskDeletes(context, skippedTaskIds);
    context.state.failedTaskIds.push(...failedTaskIds);
    context.state.failedTaskIds.push(...skippedTaskIds);
    context.state.retryEnqueued.push(
      ...(purgeResult.retriedTaskIds ?? []).map(taskId => `task:${taskId}`),
    );
  }

  private handleSkippedTaskDeletes(context: ProjectSaveBatchContext, skippedTaskIds: string[]): void {
    for (const taskId of skippedTaskIds) {
      const task = context.preparation.taskSnapshotById.get(taskId);
      const fallbackBaseUpdatedAt = context.taskDeleteBaseUpdatedAtMap?.[taskId];
      const fingerprint = task
        ? this.entityState.createTaskConflictFingerprint(task)
        : `delete:${fallbackBaseUpdatedAt ?? ''}`;

      this.entityState.suppressTaskUntilFingerprintChanges(
        context.projectSnapshot.id,
        taskId,
        fingerprint,
      );
      this.entityState.clearTaskChangeAfterSuccessfulPush(
        context.projectSnapshot.id,
        taskId,
        context.batchChangeRevision,
      );
    }
  }

  private purgeTasksWithoutBaseUpdatedAtMap(context: ProjectSaveBatchContext, taskDeleteIds: string[]) {
    if (context.operationId !== undefined) {
      const taskDeleteOperationId = createProjectTaskDeleteBatchOperationId(
        context.operationId,
        context.projectSnapshot.id,
        taskDeleteIds,
      );
      return context.callbacks.purgeTasksFromCloud(
        context.projectSnapshot.id,
        taskDeleteIds,
        context.userId,
        undefined,
        taskDeleteOperationId,
      );
    }

    return context.callbacks.purgeTasksFromCloud(
      context.projectSnapshot.id,
      taskDeleteIds,
      context.userId,
    );
  }

  private purgeTasksWithBaseUpdatedAtMap(
    context: ProjectSaveBatchContext,
    taskDeleteIds: string[],
    taskDeleteBaseUpdatedAtMap: Record<string, string | null | undefined>,
  ) {
    if (context.operationId !== undefined) {
      const taskDeleteOperationId = createProjectTaskDeleteBatchOperationId(
        context.operationId,
        context.projectSnapshot.id,
        taskDeleteIds,
        taskDeleteBaseUpdatedAtMap,
      );
      return context.callbacks.purgeTasksFromCloud(
        context.projectSnapshot.id,
        taskDeleteIds,
        context.userId,
        taskDeleteBaseUpdatedAtMap,
        taskDeleteOperationId,
      );
    }

    return context.callbacks.purgeTasksFromCloud(
      context.projectSnapshot.id,
      taskDeleteIds,
      context.userId,
      taskDeleteBaseUpdatedAtMap,
    );
  }

  private buildTaskDeleteBaseUpdatedAtMap(
    context: ProjectSaveBatchContext,
    taskIds: string[],
  ): Record<string, string | null | undefined> | undefined {
    const map: Record<string, string | null | undefined> = {};
    for (const taskId of taskIds) {
      if (context.taskDeleteBaseUpdatedAtMap && Object.prototype.hasOwnProperty.call(context.taskDeleteBaseUpdatedAtMap, taskId)) {
        map[taskId] = context.taskDeleteBaseUpdatedAtMap[taskId] ?? null;
        continue;
      }

      const task = context.preparation.taskSnapshotById.get(taskId);
      if (typeof task?.updatedAt === 'string' && task.updatedAt.length > 0) {
        map[taskId] = task.updatedAt;
      }
    }

    return Object.keys(map).length > 0 ? map : undefined;
  }

  private async finishProjectSaveBatch(
    context: ProjectSaveBatchContext,
    syncedTaskCount: number,
  ): Promise<BatchSyncResult> {
    const success =
      context.state.projectPushed &&
      context.state.taskPurgeSucceeded &&
      context.state.failedTaskIds.length === 0 &&
      context.state.failedConnectionIds.length === 0;

    if (!success) {
      await context.retryTracker.confirmAccumulatedRetryMarkers();
      if (!context.isSessionCurrent()) {
        return this.createProjectSessionChangedResult(context);
      }
    }

    const failureClassification = classifyProjectSaveFailures({
      projectId: context.project.id,
      failedTaskIds: context.state.failedTaskIds,
      failedConnectionIds: context.state.failedConnectionIds,
      retryEnqueued: context.state.retryEnqueued,
      terminalTaskIds: this.entityState.getTerminalTaskIds(context.project.id),
      terminalConnectionIds: this.entityState.getTerminalConnectionIds(context.project.id),
      projectPushed: context.state.projectPushed,
    });

    this.syncState.setSyncing(false);
    if (success) {
      this.markBatchSyncSuccess();
      this.syncState.setSyncError(null);
    } else {
      this.applyProjectSaveFailureState(context.project.id, failureClassification);
    }

    this.circuitBreaker.updateLastKnownTaskCount(context.project.id, syncedTaskCount);

    return {
      success,
      newVersion: context.project.version,
      projectPushed: context.state.projectPushed,
      failedTaskIds: failureClassification.failedTaskIds,
      failedConnectionIds: failureClassification.failedConnectionIds,
      retryEnqueued: failureClassification.retryEnqueued,
      ...(failureClassification.hasTerminalConflicts ? { hasTerminalConflicts: true } : {}),
      partialRetryHandoff: success ? undefined : failureClassification.partialRetryHandoff,
      failureReason: success
        ? undefined
        : context.state.structuralFenceBlocked
          ? 'blocked by pending structural operation'
          : failureClassification.failureReason,
    };
  }

  private markBatchSyncSuccess(): void {
    this.syncState.clearPendingRecoverableSyncError();
    this.syncState.clearBackgroundSyncNotice();
    this.syncState.advanceLastSyncTimeIfIdle(nowISO());
  }

  private applyProjectSaveFailureState(
    projectId: string,
    failureClassification: ReturnType<typeof classifyProjectSaveFailures>,
  ): void {
    if (failureClassification.fullyResolved) {
      if (failureClassification.hasTerminalConflicts) {
        this.syncState.setSyncError('检测到版本冲突，请刷新后重试', { conflictProjectId: projectId });
      } else {
        this.syncState.setSyncError(null);
        this.syncState.clearBackgroundSyncNotice();
      }
      return;
    }

    if (failureClassification.hasTerminalConflicts) {
      this.syncState.setSyncError('部分同步失败，且存在版本冲突，请刷新后重试', { conflictProjectId: projectId });
      return;
    }

    this.notifyBackgroundSyncHandoff(RECOVERABLE_SYNC_ERROR_MESSAGES.PARTIAL_RETRY_HANDOFF, {
      projectId,
      failedTaskCount: failureClassification.failedTaskIds.length,
      failedConnectionCount: failureClassification.failedConnectionIds.length,
      retryEnqueuedCount: failureClassification.retryEnqueued.length,
    });
  }

  private notifyBackgroundSyncHandoff(message: string, context: {
    projectId: string;
    failedTaskCount: number;
    failedConnectionCount: number;
    retryEnqueuedCount: number;
  }): void {
    this.logger.info('部分同步失败已交接 RetryQueue 自愈，UI 进入后台同步态', context);
    this.syncState.setBackgroundSyncNotice(message);
  }

  private async handleProjectSaveBatchError(
    error: unknown,
    context: ProjectSaveBatchContext,
  ): Promise<BatchSyncResult> {
    if (!context.isSessionCurrent()) {
      return this.createProjectSessionChangedResult(context);
    }
    if (!context.state.retryEnqueued.includes(`project:${context.project.id}`)) {
      await context.retryTracker.enqueueProjectRetry();
    }
    await context.retryTracker.confirmAccumulatedRetryMarkers();
    if (!context.isSessionCurrent()) {
      return this.createProjectSessionChangedResult(context);
    }
    this.logger.error('保存项目失败', error);
    this.sentryLazyLoader.captureException(error, {
      tags: { operation: 'saveProjectToCloud' },
      extra: { projectId: context.project.id }
    });
    this.syncState.setSyncing(false);
    this.syncState.setSyncError('保存失败');
    return {
      success: false,
      projectPushed: context.state.projectPushed,
      failedTaskIds: Array.from(new Set(context.state.failedTaskIds)),
      failedConnectionIds: Array.from(new Set(context.state.failedConnectionIds)),
      retryEnqueued: Array.from(new Set(context.state.retryEnqueued)),
      failureReason: error instanceof Error ? error.message : 'project batch sync failed unexpectedly'
    };
  }
}
