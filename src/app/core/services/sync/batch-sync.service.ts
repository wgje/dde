/**
 * BatchSyncService - 批量同步门面
 *
 * 职责：
 * - 接收 SimpleSyncService 注入的同步回调
 * - 构造项目保存运行上下文
 * - 委托 preflight 与 batch executor 执行项目云端保存
 *
 * 从 SimpleSyncService 提取，Sprint 9 技术债务修复。
 */

import { Injectable, Injector, inject } from '@angular/core';
import type { Project } from '../../../../models';
import { ChangeTrackerService } from '../../../../services/change-tracker.service';
import type { ProjectChangeSummary } from '../../../../services/change-tracker.types';
import { LoggerService } from '../../../../services/logger.service';
import { SessionRuntimeResetRegistry } from '../../../../services/session-runtime-reset.service';
import { ActionQueueService } from '../../../../services/action-queue.service';
import {
  type BatchSyncCallbacks,
  type BatchSyncResult,
  type ProjectSaveBatchContext,
  type ProjectSaveRetryTracker,
  type ProjectSaveRuntimeContext,
  type ProjectSaveState,
  type TaskDeleteBaseUpdatedAtMap,
} from './batch-sync.types';
import { buildProjectSavePreparation } from './project-save-plan';
import type { ProjectSaveWritePlan } from '../../../../services/action-queue.types';
import {
  collectStructuralFenceFootprint,
  createStructuralFenceFootprint,
  isConnectionFenced,
  isTaskFenced,
  type StructuralFenceFootprint,
} from '../../../../services/project-save-structural-fence';
import { ProjectSaveBatchExecutorService } from './project-save-batch-executor.service';
import { ProjectSaveEntityStateService } from './project-save-entity-state.service';
import { ProjectSaveRuntimeService } from './project-save-runtime.service';

export type { BatchSyncCallbacks, BatchSyncResult } from './batch-sync.types';

@Injectable({
  providedIn: 'root'
})
export class BatchSyncService {
  private readonly injector = inject(Injector);
  private readonly logger = inject(LoggerService).category('BatchSync');
  private readonly changeTracker = inject(ChangeTrackerService);
  private readonly entityState = inject(ProjectSaveEntityStateService);
  private readonly runtime = inject(ProjectSaveRuntimeService);
  private readonly batchExecutor = inject(ProjectSaveBatchExecutorService);
  private readonly sessionRuntimeReset = inject(SessionRuntimeResetRegistry);
  private sessionGeneration = 0;

  /** 回调函数（由 SimpleSyncService 注入） */
  private callbacks: BatchSyncCallbacks | null = null;

  constructor() {
    this.sessionRuntimeReset.register('BatchSyncService', () => {
      this.sessionGeneration += 1;
    });
  }

  /**
   * 设置回调函数（由 SimpleSyncService 调用）
   */
  setCallbacks(callbacks: BatchSyncCallbacks): void {
    this.callbacks = callbacks;
  }

  /**
   * 批量保存项目到云端
   *
   * 【关键修复】推送前检查 tombstones，防止已删除任务复活。
   * 【P0 熔断层】推送前进行熔断校验。
   */
  async saveProjectToCloud(
    project: Project,
    userId: string,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): Promise<BatchSyncResult> {
    const sessionGeneration = this.sessionGeneration;
    const state = this.createProjectSaveState();
    const callbacks = this.callbacks;
    if (!callbacks) {
      return this.callbacksNotInitializedResult(state);
    }

    // 变更快照只读一次：栅栏判定与写集构建必须基于同一份 changes。
    const changes = this.normalizeProjectChanges(this.changeTracker.getProjectChanges(project.id));
    const ingressFence = this.resolveIngressFence(project, userId, changes, taskIdsToDelete, writePlan);
    if ('success' in ingressFence) return ingressFence;

    const runtimeContext = this.createProjectSaveRuntimeContext(
      callbacks,
      project,
      userId,
      changes,
      state,
      taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap,
      operationId,
      writePlan,
      ingressFence,
      () => sessionGeneration === this.sessionGeneration,
    );
    runtimeContext.resolveStructuralFence = () => this.resolveStructuralFence(project.id, userId);
    const preflight = await this.runtime.runProjectSavePreflight(runtimeContext);
    if (preflight.result) {
      return preflight.result;
    }

    // preflight 期间可能捕获新的结构计划，或 owner 已切换；真实写入口前必须重读。
    const boundaryFence = this.resolveBoundaryFence(project, userId, changes, runtimeContext);
    if ('success' in boundaryFence) return boundaryFence;
    runtimeContext.structuralFence = boundaryFence;

    return this.runPreparedProjectSave(runtimeContext, changes, preflight.client);
  }

  private runPreparedProjectSave(
    runtimeContext: ProjectSaveRuntimeContext,
    changes: ProjectChangeSummary,
    client: ProjectSaveBatchContext['client'],
  ): Promise<BatchSyncResult> {
    const preparation = buildProjectSavePreparation({
      project: runtimeContext.project,
      changes,
      pendingTaskIdsToDelete: runtimeContext.pendingTaskIdsToDelete,
      writePlan: runtimeContext.writePlan,
      structuralFence: runtimeContext.structuralFence,
    });
    return this.batchExecutor.runProjectSaveBatch({
      ...runtimeContext,
      client,
      batchChangeRevision: this.entityState.getBatchChangeRevision(),
      preparation,
      projectSnapshot: preparation.snapshot,
    });
  }

  private resolveBoundaryFence(
    project: Project,
    userId: string,
    changes: ProjectChangeSummary,
    runtimeContext: ProjectSaveRuntimeContext,
  ): StructuralFenceFootprint | BatchSyncResult {
    const fence = this.resolveStructuralFence(project.id, userId);
    if (fence === 'unknown') {
      this.logger.warn('项目云端持久化延后：preflight 后结构栅栏状态未知', { projectId: project.id, userId });
      return this.structuralFenceUnknownResult();
    }
    const blocked = this.collectFencedWriteIds(
      project, changes, runtimeContext.pendingTaskIdsToDelete, runtimeContext.writePlan, fence,
    );
    if (!blocked.blocked) return fence;
    this.logger.info('结构操作未结算，项目保存零写入延后', { projectId: project.id, ...blocked });
    return this.structuralFenceBlockedResult(blocked.taskIds, blocked.connectionIds);
  }

  private createProjectSaveRuntimeContext(
    callbacks: BatchSyncCallbacks,
    project: Project,
    userId: string,
    changes: ProjectChangeSummary,
    state: ProjectSaveState,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
    structuralFence?: StructuralFenceFootprint,
    isSessionCurrent: () => boolean = () => true,
  ): ProjectSaveRuntimeContext {
    const pendingTaskIdsToDelete = (taskIdsToDelete ?? changes.taskIdsToDelete)
      .filter(taskId => !isTaskFenced(structuralFence, taskId));
    const effectiveTaskDeleteBaseUpdatedAtMap = taskDeleteBaseUpdatedAtMap
      ?? this.getNonEmptyTaskDeleteBaseUpdatedAtMap(changes.taskDeleteBaseUpdatedAtMap);
    const retryTracker = this.createProjectSaveRetryTracker(
      callbacks,
      project,
      userId,
      pendingTaskIdsToDelete,
      effectiveTaskDeleteBaseUpdatedAtMap,
      state,
      operationId,
    );

    return {
      callbacks,
      project,
      userId,
      operationId,
      writePlan,
      changes,
      pendingTaskIdsToDelete,
      taskDeleteBaseUpdatedAtMap: effectiveTaskDeleteBaseUpdatedAtMap,
      structuralFence,
      state,
      retryTracker,
      isSessionCurrent,
    };
  }

  private createProjectSaveState(): ProjectSaveState {
    return {
      failedTaskIds: [],
      failedConnectionIds: [],
      retryEnqueued: [],
      projectPushed: false,
      taskPurgeSucceeded: true,
    };
  }

  private normalizeProjectChanges(rawChanges: ProjectChangeSummary): ProjectChangeSummary {
    return {
      ...rawChanges,
      tasksToCreate: rawChanges.tasksToCreate ?? [],
      tasksToUpdate: rawChanges.tasksToUpdate ?? [],
      taskIdsToDelete: rawChanges.taskIdsToDelete ?? [],
      taskDeleteBaseUpdatedAtMap: rawChanges.taskDeleteBaseUpdatedAtMap ?? {},
      connectionsToCreate: rawChanges.connectionsToCreate ?? [],
      connectionsToUpdate: rawChanges.connectionsToUpdate ?? [],
      connectionsToDelete: rawChanges.connectionsToDelete ?? [],
      taskUpdateFieldsById: rawChanges.taskUpdateFieldsById ?? {},
    };
  }

  private getNonEmptyTaskDeleteBaseUpdatedAtMap(
    map: TaskDeleteBaseUpdatedAtMap | undefined,
  ): TaskDeleteBaseUpdatedAtMap | undefined {
    return map && Object.keys(map).length > 0 ? map : undefined;
  }

  private createProjectSaveRetryTracker(
    callbacks: BatchSyncCallbacks,
    project: Project,
    userId: string,
    pendingTaskIdsToDelete: string[],
    taskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined,
    state: ProjectSaveState,
    operationId?: string,
  ): ProjectSaveRetryTracker {
    const durablyConfirmedRetryMarkers = new Set<string>();
    const recordRetryMarker = (marker: string): void => {
      if (!state.retryEnqueued.includes(marker)) {
        state.retryEnqueued.push(marker);
      }
    };
    const recordDurableRetryMarker = (marker: string): void => {
      recordRetryMarker(marker);
      durablyConfirmedRetryMarkers.add(marker);
    };

    return {
      recordRetryMarker,
      recordDurableRetryMarker,
      enqueueProjectRetry: async (): Promise<boolean> => {
        const confirmed = await this.enqueueProjectRetryDurably(
          callbacks,
          project,
          userId,
          pendingTaskIdsToDelete,
          taskDeleteBaseUpdatedAtMap,
          operationId,
        );
        if (!confirmed) {
          return false;
        }

        recordDurableRetryMarker(`project:${project.id}`);
        return true;
      },
      confirmAccumulatedRetryMarkers: () => this.confirmProjectSaveRetryMarkers(
        callbacks,
        state,
        durablyConfirmedRetryMarkers,
      ),
    };
  }

  private enqueueProjectRetryDurably(
    callbacks: BatchSyncCallbacks,
    project: Project,
    userId: string,
    pendingTaskIdsToDelete: string[],
    taskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined,
    operationId?: string,
  ): Promise<boolean> {
    if (operationId === undefined) {
      return callbacks.addToRetryQueueDurably(
        'project',
        'upsert',
        project,
        undefined,
        userId,
        pendingTaskIdsToDelete,
        undefined,
        taskDeleteBaseUpdatedAtMap,
      );
    }

    return callbacks.addToRetryQueueDurably(
      'project',
      'upsert',
      project,
      undefined,
      userId,
      pendingTaskIdsToDelete,
      undefined,
      taskDeleteBaseUpdatedAtMap,
      operationId,
    );
  }

  private async confirmProjectSaveRetryMarkers(
    callbacks: BatchSyncCallbacks,
    state: ProjectSaveState,
    durablyConfirmedRetryMarkers: Set<string>,
  ): Promise<void> {
    const pendingMarkers = state.retryEnqueued.filter(marker => !durablyConfirmedRetryMarkers.has(marker));
    if (pendingMarkers.length === 0) {
      return;
    }

    const confirmed = await callbacks.confirmRetryQueuePersistence();
    if (confirmed) {
      pendingMarkers.forEach(marker => durablyConfirmedRetryMarkers.add(marker));
      return;
    }

    const durableMarkers = state.retryEnqueued.filter(marker => durablyConfirmedRetryMarkers.has(marker));
    state.retryEnqueued.splice(0, state.retryEnqueued.length, ...durableMarkers);
  }

  /**
   * 同一 owner/project 的 pending 或 in-flight 结构计划决定 mirror 写集边界。
   * 队列 owner 状态未知时 fail-closed（保留重试），不得假设“没有结构计划”。
   */
  private resolveStructuralFence(projectId: string, userId: string): StructuralFenceFootprint | 'unknown' {
    const queue = this.injector.get(ActionQueueService, null);
    if (!queue) return createStructuralFenceFootprint();
    const pendingWriteState = typeof queue.getProjectPendingWriteState === 'function'
      ? queue.getProjectPendingWriteState(projectId, userId)
      : 'unknown';
    if (pendingWriteState === 'unknown') return 'unknown';
    return collectStructuralFenceFootprint(
      queue.getPendingActionsForProject(projectId),
      { userId, projectId },
    );
  }

  /**
   * 执行期解析结构栅栏：payload 冻结的 writePlan 可能早于结构计划，不能只在入队时判定。
   * 命中栅栏时零写入延后——先消费 operation_id 再丢迟发 delete 会被服务端
   * `operation_id_payload_mismatch` 或去重结果永久断链。
   */
  private resolveIngressFence(
    project: Project,
    userId: string,
    changes: ProjectChangeSummary,
    taskIdsToDelete: string[] | undefined,
    writePlan: ProjectSaveWritePlan | undefined,
  ): StructuralFenceFootprint | BatchSyncResult {
    const fence = this.resolveStructuralFence(project.id, userId);
    if (fence === 'unknown') {
      this.logger.warn('项目云端持久化延后：结构操作栅栏状态未知', { projectId: project.id, userId });
      return this.structuralFenceUnknownResult();
    }
    const blocked = this.collectFencedWriteIds(project, changes, taskIdsToDelete, writePlan, fence);
    if (!blocked.blocked) return fence;
    this.logger.info('结构操作未结算，项目保存零写入延后', { projectId: project.id, ...blocked });
    return this.structuralFenceBlockedResult(blocked.taskIds, blocked.connectionIds);
  }

  /** 栅栏足迹与本次真实写集的交集；命中即零写入延后。 */
  private collectFencedWriteIds(
    project: Project,
    changes: ProjectChangeSummary,
    taskIdsToDelete: string[] | undefined,
    writePlan: ProjectSaveWritePlan | undefined,
    fence: StructuralFenceFootprint,
  ): { blocked: boolean; taskIds: string[]; connectionIds: string[] } {
    const taskCandidates = new Set<string>([
      ...(writePlan?.taskUpsertIds ?? []),
      ...(writePlan?.taskDeleteIds ?? []),
      ...(taskIdsToDelete ?? []),
      ...changes.tasksToCreate.map(task => task.id),
      ...changes.tasksToUpdate.map(task => task.id),
      ...changes.taskIdsToDelete,
    ]);
    const connectionCandidates = new Set<string>([
      ...(writePlan?.connectionUpsertIds ?? []),
      ...(writePlan?.connectionDeleteIds ?? []),
      ...changes.connectionsToCreate.map(connection => connection.id),
      ...changes.connectionsToUpdate.map(connection => connection.id),
      ...changes.connectionsToDelete.map(connection => connection.id),
      ...project.connections.filter(connection => !!connection.deletedAt).map(connection => connection.id),
    ]);
    const taskIds = [...taskCandidates].filter(id => isTaskFenced(fence, id));
    const connectionIds = [...connectionCandidates].filter(id => isConnectionFenced(fence, id));
    return { blocked: taskIds.length > 0 || connectionIds.length > 0, taskIds, connectionIds };
  }

  private structuralFenceBlockedResult(taskIds: string[], connectionIds: string[]): BatchSyncResult {
    return {
      success: false,
      projectPushed: false,
      failedTaskIds: taskIds,
      failedConnectionIds: connectionIds,
      retryEnqueued: [],
      partialRetryHandoff: true,
      failureReason: 'blocked by pending structural operation',
    };
  }

  private structuralFenceUnknownResult(): BatchSyncResult {
    return {
      success: false,
      projectPushed: false,
      failedTaskIds: [],
      failedConnectionIds: [],
      retryEnqueued: [],
      partialRetryHandoff: true,
      failureReason: 'structural fence state unknown: pending structural operation cannot be ruled out',
    };
  }

  private callbacksNotInitializedResult(state: ProjectSaveState): BatchSyncResult {
    this.logger.error('BatchSyncService: 回调未初始化');
    return {
      success: false,
      failedTaskIds: state.failedTaskIds,
      failedConnectionIds: state.failedConnectionIds,
      retryEnqueued: state.retryEnqueued,
      projectPushed: state.projectPushed,
      failureReason: 'BatchSync callbacks not initialized',
    };
  }
}
