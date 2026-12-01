/** 同一 owner/project 的云端保存单飞、折叠与 durable retry 协调器。 */
import { Injectable, inject, Injector } from '@angular/core';
import { Task, Project, Connection } from '../../../../models';
import { AUTH_CONFIG } from '../../../../config';
import { LoggerService } from '../../../../services/logger.service';
import { ActionQueueService } from '../../../../services/action-queue.service';
import type { ConnectionPayload, ProjectPayload, ProjectSaveWritePlan, TaskPayload } from '../../../../services/action-queue.types';
import { ChangeTrackerService } from '../../../../services/change-tracker.service';
import { SessionRuntimeResetRegistry } from '../../../../services/session-runtime-reset.service';
import { BatchSyncService } from './batch-sync.service';
import {
  RetryQueueService,
  type TaskDeleteBaseUpdatedAtMap,
  type RetryableEntityType,
  type RetryableOperation,
} from './retry-queue.service';
import { SyncStateService } from './sync-state.service';
import { SessionManagerService } from './session-manager.service';
import { buildProjectSaveFlightKey, buildProjectSaveSignature } from './project-save-keys';
import { isProjectSaveNewer } from './project-save-freshness';
import { buildProjectSaveWritePlan } from './project-save-plan';

function buildProjectSaveRequestSignature(project: Project, taskIdsToDelete: string[] | undefined, taskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined, writePlan: ProjectSaveWritePlan): string {
  return buildProjectSaveSignature(project, taskIdsToDelete, taskDeleteBaseUpdatedAtMap) + JSON.stringify(writePlan);
}
import {
  decideFailedProjectSaveFlightSettlement,
  decideQueuedProjectSaveRequestMerge,
  parseProjectSaveFlightKey,
} from './project-save-flight-flow';

/** 项目保存结果 */
export type ProjectSaveResult = {
  success: boolean;
  conflict?: boolean;
  remoteData?: Project;
  newVersion?: number;
  validationWarnings?: string[];
  projectPushed?: boolean;
  failedTaskIds?: string[];
  failedConnectionIds?: string[];
  retryEnqueued?: string[];
  failureReason?: string;
  terminal?: boolean;
  /** Durable entity conflict evidence requires explicit resolution, not network retries. */
  hasTerminalConflicts?: boolean;
  partialRetryHandoff?: boolean;
};

/**
 * durable 重试入队回调 —— 由 SimpleSyncService 注入。
 * 保留门面 `addToRetryQueueDurably` 的完整语义（session 守卫、校验、pendingCount 更新等），
 * 协调器只负责在失败折叠时调用它刷新最新快照。
 */
export type DurableRetryHandler = (
  type: RetryableEntityType,
  operation: RetryableOperation,
  data: Task | Project | Connection | { id: string },
  projectId?: string,
  sourceUserId?: string,
  taskIdsToDelete?: string[],
  writeIntent?: undefined,
  taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
  operationId?: string,
) => Promise<boolean>;

interface QueuedProjectSaveRequest {
  project: Project;
  userId: string;
  operationId?: string;
  writePlan?: ProjectSaveWritePlan;
  signature: string;
  taskIdsToDelete?: string[];
  taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
  promise: Promise<ProjectSaveResult>;
  resolve: (result: ProjectSaveResult) => void;
  reject: (error: unknown) => void;
}

interface ProjectSaveFlight {
  activeSignature: string;
  activeTaskIdsToDelete?: string[];
  activeTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
  activePromise: Promise<ProjectSaveResult>;
  queuedRequest: QueuedProjectSaveRequest | null;
}

interface ProjectSaveRequestSnapshot {
  signature: string;
  taskIdsToDelete?: string[];
  taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
}

const addOperationIdToSaveSignature = (signature: string, operationId?: string): string =>
  `${operationId ?? 'legacy'}|${signature}`;

@Injectable({ providedIn: 'root' })
export class ProjectSaveFlightCoordinatorService {
  private readonly injector = inject(Injector);
  private readonly logger = inject(LoggerService).category('ProjectSaveFlight');
  private readonly changeTracker = inject(ChangeTrackerService);
  private readonly batchSyncService = inject(BatchSyncService);
  private readonly retryQueueService = inject(RetryQueueService);
  private readonly syncStateService = inject(SyncStateService);
  private readonly sessionManager = inject(SessionManagerService);
  private readonly sessionRuntimeReset = inject(SessionRuntimeResetRegistry);
  private sessionGeneration = 0;

  /** 由 SimpleSyncService 在构造期注入：durable 重试入队（避免循环 DI）。 */
  durableRetryHandler: DurableRetryHandler | null = null;

  private readonly projectSaveFlights = new Map<string, ProjectSaveFlight>();
  private readonly durableIngressFlights = new Map<string, Promise<ProjectSaveResult>>();

  constructor() {
    this.sessionRuntimeReset.register('ProjectSaveFlightCoordinatorService', () => {
      this.sessionGeneration += 1;
      this.durableIngressFlights.clear();
    });
  }

  /** 公开入口：单飞 + 折叠 + 重试协调地保存项目到云端。 */
  save(
    project: Project,
    userId: string,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): Promise<ProjectSaveResult> {
    if (!userId || userId === AUTH_CONFIG.LOCAL_MODE_USER_ID || project.syncSource === 'local-only') {
      return Promise.resolve({ success: false, failureReason: 'local-only project does not cloud sync' });
    }
    if (operationId === undefined) return this.enqueueNewProjectSaveCoalesced(project, userId, taskIdsToDelete, taskDeleteBaseUpdatedAtMap);
    return this.saveProjectToCloudSingleFlight(project, userId, taskIdsToDelete, taskDeleteBaseUpdatedAtMap, operationId, writePlan);
  }

  private enqueueNewProjectSaveCoalesced(project: Project, userId: string, taskIdsToDelete?: string[], taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap): Promise<ProjectSaveResult> {
    const key = userId + '|' + project.id + '|' + buildProjectSaveSignature(project, taskIdsToDelete, taskDeleteBaseUpdatedAtMap);
    const existing = this.durableIngressFlights.get(key);
    if (existing) return existing;
    const pending = this.enqueueNewProjectSave(project, userId, taskIdsToDelete, taskDeleteBaseUpdatedAtMap);
    this.durableIngressFlights.set(key, pending);
    const clear = (): void => { if (this.durableIngressFlights.get(key) === pending) this.durableIngressFlights.delete(key); };
    void pending.then(clear, clear);
    return pending;
  }

  private async enqueueNewProjectSave(project: Project, userId: string, taskIdsToDelete?: string[], taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap): Promise<ProjectSaveResult> {
    const generation = this.sessionGeneration;
    const queue = this.injector.get(ActionQueueService, null);
    if (!queue) return { success: false, failureReason: 'project save durable queue unavailable' };
    // Freeze the command before any asynchronous storage boundary.
    project = structuredClone(project);
    const pendingProjectActions = queue.getActionsForEntity('project', project.id);
    const changes = this.changeTracker.getProjectChanges(project.id);
    const effectiveDeleteBaseMap = taskDeleteBaseUpdatedAtMap ?? changes.taskDeleteBaseUpdatedAtMap;
    const pendingLeafActions = [...project.tasks.flatMap(task => queue.getActionsForEntity('task', task.id)), ...project.connections.flatMap(connection => queue.getActionsForEntity('connection', connection.id))];
    const coveredTaskIds = new Set<string>();
    const coveredConnectionIds = new Set<string>();
    for (const action of pendingLeafActions) {
      if (action.entityType === 'task') {
        const payload = action.payload as TaskPayload;
        if (action.type !== 'delete' && payload.sourceUserId === userId && action.operationId
          && payload.writeIntent && payload.projectId === project.id
          && JSON.stringify(payload.task) === JSON.stringify(project.tasks.find(task => task.id === action.entityId))) {
          coveredTaskIds.add(action.entityId);
        }
      }
      if (action.entityType === 'connection') {
        const payload = action.payload as ConnectionPayload;
        if (action.type !== 'delete' && payload.sourceUserId === userId && action.operationId
          && payload.projectId === project.id
          && JSON.stringify(payload.connection) === JSON.stringify(project.connections.find(connection => connection.id === action.entityId))) {
          coveredConnectionIds.add(action.entityId);
        }
      }
    }
    const writePlan = buildProjectSaveWritePlan(changes, taskIdsToDelete ?? changes.taskIdsToDelete, coveredTaskIds, coveredConnectionIds);
    const knownTaskIds = new Set([...writePlan.taskUpsertIds, ...writePlan.taskDeleteIds, ...coveredTaskIds]);
    if ((changes.tasksToUpdate ?? []).some(task => !knownTaskIds.has(task.id))) {
      return { success: false, failureReason: 'project save requires explicit task write intent' };
    }
    const signature = buildProjectSaveRequestSignature(project, writePlan.taskDeleteIds, effectiveDeleteBaseMap, writePlan);
    const duplicatePending = pendingProjectActions.find(action => {
      if (action.entityType !== 'project' || action.type === 'delete') return false;
      const payload = action.payload as ProjectPayload;
      return payload.sourceUserId === userId && !!action.operationId && !!payload.writePlan
        && buildProjectSaveRequestSignature(payload.project, payload.taskIdsToDelete, payload.taskDeleteBaseUpdatedAtMap, payload.writePlan) === signature;
    });
    if (duplicatePending) return { success: false, retryEnqueued: ['project:' + project.id], failureReason: 'project save already durably queued' };
    const durableDeleteIds = [...writePlan.taskDeleteIds];
    let actionId: string;
    try {
      actionId = await queue.enqueueDurablyForOwner(userId, { type: 'update', entityType: 'project', entityId: project.id, priority: 'critical', payload: { project, sourceUserId: userId, taskIdsToDelete: durableDeleteIds, taskDeleteBaseUpdatedAtMap: effectiveDeleteBaseMap ? { ...effectiveDeleteBaseMap } : undefined, writePlan } });
    } catch (error) {
      this.logger.warn('项目保存操作未完成本地耐久入队，保留本地变更', { projectId: project.id, error });
      return { success: false, failureReason: 'project save durable enqueue failed' };
    }
    if (!actionId) return { success: false, failureReason: 'project save durable enqueue failed' };
    if (generation !== this.sessionGeneration) return { success: false, retryEnqueued: ['project:' + project.id], failureReason: 'project save durably queued for original owner after session change' };
    return { success: false, retryEnqueued: ['project:' + project.id], failureReason: 'project save queued for durable replay' };
  }

  private captureEffectiveTaskIdsToDelete(
    projectId: string,
    taskIdsToDelete?: string[],
    fallbackTaskIdsToDelete?: string[],
  ): string[] | undefined {
    if (taskIdsToDelete !== undefined) {
      return [...taskIdsToDelete];
    }

    const trackedTaskIdsToDelete = this.changeTracker.getProjectChanges(projectId).taskIdsToDelete;
    if (trackedTaskIdsToDelete.length > 0) {
      return [...trackedTaskIdsToDelete];
    }

    if (fallbackTaskIdsToDelete !== undefined) {
      return [...fallbackTaskIdsToDelete];
    }

    return undefined;
  }

  private captureEffectiveTaskDeleteBaseUpdatedAtMap(
    projectId: string,
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    fallbackTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
  ): TaskDeleteBaseUpdatedAtMap | undefined {
    if (taskDeleteBaseUpdatedAtMap !== undefined) {
      return { ...taskDeleteBaseUpdatedAtMap };
    }

    const trackedTaskDeleteBaseUpdatedAtMap = this.changeTracker.getProjectChanges(projectId).taskDeleteBaseUpdatedAtMap;
    if (trackedTaskDeleteBaseUpdatedAtMap && Object.keys(trackedTaskDeleteBaseUpdatedAtMap).length > 0) {
      return { ...trackedTaskDeleteBaseUpdatedAtMap };
    }

    return fallbackTaskDeleteBaseUpdatedAtMap === undefined
      ? undefined
      : { ...fallbackTaskDeleteBaseUpdatedAtMap };
  }

  private getExistingProjectRetryTaskIdsToDelete(projectId: string, sourceUserId?: string): string[] | undefined {
    const retryQueue = this.retryQueueService as RetryQueueService & {
      getProjectRetryTaskIdsToDeleteForOwner?: (targetProjectId: string, targetSourceUserId?: string) => string[] | undefined;
    };

    return typeof retryQueue.getProjectRetryTaskIdsToDeleteForOwner === 'function'
      ? retryQueue.getProjectRetryTaskIdsToDeleteForOwner(projectId, sourceUserId)
      : undefined;
  }

  private createQueuedProjectSaveRequest(
    project: Project,
    userId: string,
    signature: string,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): QueuedProjectSaveRequest {
    let resolve!: (result: ProjectSaveResult) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<ProjectSaveResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    return {
      project,
      userId,
      operationId,
      writePlan,
      signature,
      taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap,
      promise,
      resolve,
      reject,
    };
  }

  private hasProjectRetryMarker(projectId: string, sourceUserId?: string, retryEnqueued?: string[]): boolean {
    const retryQueue = this.retryQueueService as RetryQueueService & {
      hasProjectRetryForOwner?: (targetProjectId: string, targetSourceUserId?: string) => boolean;
      hasEntity?: (entityType: RetryableEntityType, targetEntityId: string) => boolean;
    };

    if (retryEnqueued?.includes(`project:${projectId}`) === true) {
      return true;
    }

    if (typeof retryQueue.hasProjectRetryForOwner === 'function') {
      return retryQueue.hasProjectRetryForOwner(projectId, sourceUserId);
    }

    return typeof retryQueue.hasEntity === 'function'
      ? retryQueue.hasEntity('project', projectId)
      : false;
  }

  private clearProjectRetryMarker(projectId: string, sourceUserId?: string): void {
    const retryQueue = this.retryQueueService as RetryQueueService & {
      removeByProjectIdForOwner?: (projectId: string, sourceUserId?: string) => number;
    };
    const removedCount = typeof retryQueue.removeByProjectIdForOwner === 'function'
      ? retryQueue.removeByProjectIdForOwner(projectId, sourceUserId)
      : 0;

    if (removedCount === 0) {
      return;
    }

    this.syncStateService.update({ pendingCount: this.retryQueueService.length });
    this.logger.debug('项目云端持久化已终止，已清理遗留 project retry marker', {
      projectId,
      sourceUserId: sourceUserId ?? null,
      removedCount,
    });
  }

  private async refreshQueuedProjectRetryPayload(
    queuedRequest: QueuedProjectSaveRequest,
    retryEnqueued?: string[],
    force = false,
  ): Promise<boolean> {
    if (!force && !this.hasProjectRetryMarker(queuedRequest.project.id, queuedRequest.userId, retryEnqueued)) {
      return false;
    }

    const latestTaskIdsToDelete = queuedRequest.taskIdsToDelete
      ?? this.getExistingProjectRetryTaskIdsToDelete(queuedRequest.project.id, queuedRequest.userId)
      ?? (queuedRequest.userId === this.sessionManager.getRecentValidationSnapshot(60_000)?.userId
        ? this.captureEffectiveTaskIdsToDelete(queuedRequest.project.id)
        : undefined);
    let refreshed = false;
    try {
      refreshed = this.durableRetryHandler
        ? await this.durableRetryHandler(
            'project',
            'upsert',
            queuedRequest.project,
            undefined,
            queuedRequest.userId,
            latestTaskIdsToDelete,
            undefined,
            queuedRequest.taskDeleteBaseUpdatedAtMap,
            queuedRequest.operationId,
          )
        : false;
    } catch (error) {
      this.logger.warn('刷新项目重试队列 payload 失败，将继续执行排队中的项目云端持久化', {
        projectId: queuedRequest.project.id,
        userId: queuedRequest.userId,
        error,
      });
      return false;
    }
    if (!refreshed) {
      return false;
    }

    this.logger.debug('项目云端持久化失败后已刷新重试队列为最新折叠快照', {
      projectId: queuedRequest.project.id,
      userId: queuedRequest.userId,
      taskDeleteCount: latestTaskIdsToDelete?.length ?? 0,
    });

    return true;
  }

  private startProjectSaveFlight(
    key: string,
    project: Project,
    userId: string,
    request: ProjectSaveRequestSnapshot,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
    flight?: ProjectSaveFlight,
    queuedRequest?: QueuedProjectSaveRequest,
  ): Promise<ProjectSaveResult> {
    const targetFlight = flight ?? {
      activeSignature: request.signature,
      activeTaskIdsToDelete: request.taskIdsToDelete,
      activeTaskDeleteBaseUpdatedAtMap: request.taskDeleteBaseUpdatedAtMap,
      activePromise: Promise.resolve({ success: false }),
      queuedRequest: null,
    };
    const effectiveTaskIdsToDelete = request.taskIdsToDelete;
    const effectiveTaskDeleteBaseUpdatedAtMap = request.taskDeleteBaseUpdatedAtMap;
    const effectiveOperationId = operationId ?? queuedRequest?.operationId;
    const basePromise = this.startProjectSaveRequest(
      project,
      userId,
      effectiveTaskIdsToDelete,
      effectiveTaskDeleteBaseUpdatedAtMap,
      effectiveOperationId,
      writePlan,
    );
    const activePromise = this.bindQueuedProjectSaveResult(basePromise, queuedRequest);

    targetFlight.activeSignature = request.signature;
    targetFlight.activeTaskIdsToDelete = effectiveTaskIdsToDelete;
    targetFlight.activeTaskDeleteBaseUpdatedAtMap = effectiveTaskDeleteBaseUpdatedAtMap;
    targetFlight.activePromise = activePromise;
    this.projectSaveFlights.set(key, targetFlight);

    this.watchProjectSaveFlightSettlement(key, targetFlight, activePromise);
    return activePromise;
  }

  private startProjectSaveRequest(
    project: Project,
    userId: string,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): Promise<ProjectSaveResult> {
    if (operationId !== undefined) {
      return writePlan === undefined
        ? this.batchSyncService.saveProjectToCloud(project, userId, taskIdsToDelete, taskDeleteBaseUpdatedAtMap, operationId)
        : this.batchSyncService.saveProjectToCloud(project, userId, taskIdsToDelete, taskDeleteBaseUpdatedAtMap, operationId, writePlan);
    }
    return taskDeleteBaseUpdatedAtMap === undefined
      ? this.batchSyncService.saveProjectToCloud(project, userId, taskIdsToDelete)
      : this.batchSyncService.saveProjectToCloud(project, userId, taskIdsToDelete, taskDeleteBaseUpdatedAtMap);
  }

  private bindQueuedProjectSaveResult(
    basePromise: Promise<ProjectSaveResult>,
    queuedRequest?: QueuedProjectSaveRequest,
  ): Promise<ProjectSaveResult> {
    if (!queuedRequest) return basePromise;

    return basePromise.then(
      (result) => {
        queuedRequest.resolve(result);
        return result;
      },
      (error) => {
        queuedRequest.reject(error);
        throw error;
      }
    );
  }

  private watchProjectSaveFlightSettlement(
    key: string,
    targetFlight: ProjectSaveFlight,
    activePromise: Promise<ProjectSaveResult>,
  ): void {
    void activePromise
      .then(
        (result) => this.settleProjectSaveFlight(key, targetFlight, result),
        (error) => this.abortProjectSaveFlight(key, targetFlight, error),
      )
      .catch((error) => {
        this.logger.warn('推进项目云端持久化单飞队列失败', { error, key });
      });
  }

  private async settleProjectSaveFlight(
    key: string,
    flight: ProjectSaveFlight,
    result: ProjectSaveResult,
  ): Promise<void> {
    if (this.projectSaveFlights.get(key) !== flight) {
      return;
    }

    if (await this.settleStaleProjectSaveFlight(key, flight, result)) {
      return;
    }

    if (!result.success) {
      const queuedRequest = flight.queuedRequest;
      const retryPayloadRefreshed = queuedRequest && !result.conflict && !result.terminal && !result.hasTerminalConflicts
        ? await this.refreshQueuedProjectRetryPayload(queuedRequest, result.retryEnqueued)
        : false;
      const settlement = decideFailedProjectSaveFlightSettlement({
        conflict: result.conflict === true,
        terminal: result.terminal === true,
        hasQueuedRequest: queuedRequest !== null,
        retryPayloadRefreshed,
      });

      if (settlement.clearRetryMarker) {
        const { projectId, userId } = parseProjectSaveFlightKey(key);
        this.clearProjectRetryMarker(projectId, userId);
      }

      if (settlement.kind === 'delete-flight' || !queuedRequest) {
        this.projectSaveFlights.delete(key);
        return;
      }

      if (settlement.kind === 'settle-queued') {
        this.settleQueuedProjectSaveRequest(key, flight, queuedRequest, result, settlement.logKind);
        return;
      }

      this.logProjectSaveFlightAdvanceAfterFailure(queuedRequest, result);
      await this.advanceProjectSaveFlight(key, flight);
      return;
    }

    await this.advanceProjectSaveFlight(key, flight);
  }

  private async settleStaleProjectSaveFlight(
    key: string,
    flight: ProjectSaveFlight,
    result: ProjectSaveResult,
  ): Promise<boolean> {
    const { sessionGeneration } = parseProjectSaveFlightKey(key);
    if (sessionGeneration === undefined || sessionGeneration === this.sessionGeneration) return false;

    const queuedRequest = flight.queuedRequest;
    if (!queuedRequest) {
      this.projectSaveFlights.delete(key);
      return true;
    }
    const retryPayloadRefreshed = await this.refreshQueuedProjectRetryPayload(queuedRequest, result.retryEnqueued, true);
    const staleResult: ProjectSaveResult = { success: false, failureReason: 'project sync session changed' };
    if (retryPayloadRefreshed) staleResult.retryEnqueued = [`project:${queuedRequest.project.id}`];
    else if (result.retryEnqueued) staleResult.retryEnqueued = result.retryEnqueued;
    this.settleQueuedProjectSaveRequest(key, flight, queuedRequest, staleResult, 'retry-handoff');
    return true;
  }

  private settleQueuedProjectSaveRequest(
    key: string,
    flight: ProjectSaveFlight,
    queuedRequest: QueuedProjectSaveRequest,
    result: ProjectSaveResult,
    logKind: 'conflict' | 'terminal' | 'retry-handoff',
  ): void {
    flight.queuedRequest = null;
    this.projectSaveFlights.delete(key);
    queuedRequest.resolve(result);
    this.logger.debug(this.getQueuedProjectSaveSettlementMessage(logKind), {
      projectId: queuedRequest.project.id,
      userId: queuedRequest.userId,
      failureReason: result.failureReason ?? null,
    });
  }

  private getQueuedProjectSaveSettlementMessage(logKind: 'conflict' | 'terminal' | 'retry-handoff'): string {
    if (logKind === 'terminal') {
      return '项目云端持久化命中终止失败，折叠队列停止自动重放';
    }

    if (logKind === 'conflict') {
      return '项目云端持久化冲突，折叠队列等待显式冲突解决';
    }

    return '项目级重试已接管，折叠队列与当前失败结果一起结算';
  }

  private logProjectSaveFlightAdvanceAfterFailure(
    queuedRequest: QueuedProjectSaveRequest,
    result: ProjectSaveResult,
  ): void {
    this.logger.debug('项目级失败未覆盖最新折叠快照，继续执行排队中的项目云端持久化', {
      projectId: queuedRequest.project.id,
      userId: queuedRequest.userId,
      failureReason: result.failureReason ?? null,
    });
  }

  private async abortProjectSaveFlight(
    key: string,
    flight: ProjectSaveFlight,
    error: unknown,
  ): Promise<void> {
    if (this.projectSaveFlights.get(key) !== flight) {
      return;
    }

    const queuedRequest = flight.queuedRequest;
    flight.queuedRequest = null;
    this.projectSaveFlights.delete(key);

    if (queuedRequest) {
      await this.refreshQueuedProjectRetryPayload(queuedRequest);
      queuedRequest.reject(error);
      this.logger.debug('项目云端持久化异常，取消排队中的折叠快照', {
        projectId: queuedRequest.project.id,
        userId: queuedRequest.userId,
      });
    }
  }

  private async advanceProjectSaveFlight(key: string, flight: ProjectSaveFlight): Promise<void> {
    if (this.projectSaveFlights.get(key) !== flight) {
      return;
    }

    const queuedRequest = flight.queuedRequest;
    if (!queuedRequest) {
      this.projectSaveFlights.delete(key);
      return;
    }

    flight.queuedRequest = null;
    this.logger.debug('执行折叠后的项目云端持久化', {
      projectId: queuedRequest.project.id,
      userId: queuedRequest.userId,
    });
    this.startProjectSaveFlight(
      key,
      queuedRequest.project,
      queuedRequest.userId,
      queuedRequest,
      queuedRequest.operationId,
      queuedRequest.writePlan,
      flight,
      queuedRequest,
    );
  }

  private startNewProjectSaveFlight(
    key: string,
    project: Project,
    userId: string,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): Promise<ProjectSaveResult> {
    const requestSnapshot = this.buildProjectSaveRequestSnapshot(
      project,
      taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap,
      operationId,
    );
    return this.startProjectSaveFlight(
      key,
      project,
      userId,
      requestSnapshot,
      operationId,
      writePlan,
    );
  }

  private queueProjectSaveRequest(
    existingFlight: ProjectSaveFlight,
    project: Project,
    userId: string,
    signature: string,
    taskIdsToDelete: string[] | undefined,
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): Promise<ProjectSaveResult> {
    const queuedRequest = this.createQueuedProjectSaveRequest(
      project,
      userId,
      signature,
      taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap,
      operationId,
      writePlan,
    );
    existingFlight.queuedRequest = queuedRequest;
    this.logger.debug('项目云端持久化排队等待单飞窗口结束', {
      projectId: project.id,
      userId,
    });
    return queuedRequest.promise;
  }

  private buildProjectSaveRequestSnapshot(
    project: Project,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    fallbackTaskIdsToDelete?: string[],
    fallbackTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
  ): ProjectSaveRequestSnapshot {
    const effectiveTaskIdsToDelete = this.captureEffectiveTaskIdsToDelete(
      project.id,
      taskIdsToDelete,
      fallbackTaskIdsToDelete,
    );
    const effectiveTaskDeleteBaseUpdatedAtMap = this.captureEffectiveTaskDeleteBaseUpdatedAtMap(
      project.id,
      taskDeleteBaseUpdatedAtMap,
      fallbackTaskDeleteBaseUpdatedAtMap,
    );

    return {
      signature: addOperationIdToSaveSignature(
        buildProjectSaveSignature(project, effectiveTaskIdsToDelete, effectiveTaskDeleteBaseUpdatedAtMap),
        operationId,
      ),
      taskIdsToDelete: effectiveTaskIdsToDelete,
      taskDeleteBaseUpdatedAtMap: effectiveTaskDeleteBaseUpdatedAtMap,
    };
  }

  private saveProjectToCloudSingleFlight(
    project: Project,
    userId: string,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): Promise<ProjectSaveResult> {
    const key = `${this.sessionGeneration}|${buildProjectSaveFlightKey(project.id, userId)}`;
    const existingFlight = this.projectSaveFlights.get(key);

    if (!existingFlight) {
      return this.startNewProjectSaveFlight(key, project, userId, taskIdsToDelete, taskDeleteBaseUpdatedAtMap, operationId, writePlan);
    }

    const requestSnapshot = this.buildProjectSaveRequestSnapshot(
      project,
      taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap,
      operationId,
      existingFlight.activeTaskIdsToDelete,
      existingFlight.activeTaskDeleteBaseUpdatedAtMap,
    );

    if (existingFlight.activeSignature === requestSnapshot.signature) {
      this.logger.debug('复用进行中的项目云端持久化', {
        projectId: project.id,
        userId,
      });
      return existingFlight.activePromise;
    }

    if (existingFlight.queuedRequest) {
      return this.mergeQueuedProjectSaveRequest(
        existingFlight,
        project,
        userId,
        requestSnapshot.signature,
        requestSnapshot.taskIdsToDelete,
        requestSnapshot.taskDeleteBaseUpdatedAtMap,
        operationId,
        writePlan,
      );
    }

    return this.queueProjectSaveRequest(
      existingFlight,
      project,
      userId,
      requestSnapshot.signature,
      requestSnapshot.taskIdsToDelete,
      requestSnapshot.taskDeleteBaseUpdatedAtMap,
      operationId,
      writePlan,
    );
  }

  private mergeQueuedProjectSaveRequest(
    existingFlight: ProjectSaveFlight,
    project: Project,
    userId: string,
    signature: string,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): Promise<ProjectSaveResult> {
    const queuedRequest = existingFlight.queuedRequest;
    if (!queuedRequest) {
      return existingFlight.activePromise;
    }

    const queuedSnapshot = this.buildProjectSaveRequestSnapshot(
      project,
      taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap,
      operationId,
      queuedRequest.taskIdsToDelete ?? existingFlight.activeTaskIdsToDelete,
      queuedRequest.taskDeleteBaseUpdatedAtMap ?? existingFlight.activeTaskDeleteBaseUpdatedAtMap,
    );
    const refreshedQueuedSignature = addOperationIdToSaveSignature(
      buildProjectSaveSignature(
        queuedRequest.project,
        queuedSnapshot.taskIdsToDelete,
        queuedSnapshot.taskDeleteBaseUpdatedAtMap,
      ),
      queuedRequest.operationId,
    );
    const mergeDecision = decideQueuedProjectSaveRequestMerge({
      incomingSignature: signature,
      queuedSignature: queuedRequest.signature,
      queuedRefreshedSignature: refreshedQueuedSignature,
      incomingIsNewer: isProjectSaveNewer(project, queuedRequest.project),
    });

    return this.applyQueuedProjectSaveRequestMerge(
      queuedRequest,
      project,
      userId,
      queuedSnapshot,
      refreshedQueuedSignature,
      mergeDecision,
      operationId,
      writePlan,
    );
  }

  private applyQueuedProjectSaveRequestMerge(
    queuedRequest: QueuedProjectSaveRequest,
    project: Project,
    userId: string,
    queuedSnapshot: ProjectSaveRequestSnapshot,
    refreshedQueuedSignature: string,
    mergeDecision: ReturnType<typeof decideQueuedProjectSaveRequestMerge>,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): Promise<ProjectSaveResult> {

    if (mergeDecision.kind === 'reuse-queued') {
      return queuedRequest.promise;
    }

    if (mergeDecision.kind === 'replace-queued') {
      this.replaceQueuedProjectSaveRequest(
        queuedRequest,
        project,
        userId,
        queuedSnapshot.signature,
        queuedSnapshot.taskIdsToDelete,
        queuedSnapshot.taskDeleteBaseUpdatedAtMap,
        operationId,
        writePlan,
      );
      return queuedRequest.promise;
    }

    this.keepQueuedProjectSaveRequest(
      queuedRequest,
      project,
      userId,
      queuedSnapshot.taskIdsToDelete,
      queuedSnapshot.taskDeleteBaseUpdatedAtMap,
      refreshedQueuedSignature,
      mergeDecision.refreshQueuedPayload,
    );
    return queuedRequest.promise;
  }

  private replaceQueuedProjectSaveRequest(
    queuedRequest: QueuedProjectSaveRequest,
    project: Project,
    userId: string,
    signature: string,
    taskIdsToDelete?: string[],
    taskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    operationId?: string,
    writePlan?: ProjectSaveWritePlan,
  ): void {
    queuedRequest.project = project;
    queuedRequest.userId = userId;
    queuedRequest.operationId = operationId;
    queuedRequest.writePlan = writePlan;
    queuedRequest.signature = signature;
    queuedRequest.taskIdsToDelete = taskIdsToDelete;
    queuedRequest.taskDeleteBaseUpdatedAtMap = taskDeleteBaseUpdatedAtMap;
    this.logger.debug('合并项目云端持久化请求到更新/同等新鲜度的后到快照', {
      projectId: project.id,
      userId,
    });
  }

  private keepQueuedProjectSaveRequest(
    queuedRequest: QueuedProjectSaveRequest,
    project: Project,
    userId: string,
    taskIdsToDelete: string[] | undefined,
    taskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined,
    refreshedSignature: string,
    refreshQueuedPayload: boolean,
  ): void {
    if (refreshQueuedPayload) {
      queuedRequest.signature = refreshedSignature;
      queuedRequest.taskIdsToDelete = taskIdsToDelete;
      queuedRequest.taskDeleteBaseUpdatedAtMap = taskDeleteBaseUpdatedAtMap ?? queuedRequest.taskDeleteBaseUpdatedAtMap;
      this.logger.debug('保留排队中的更新快照，并刷新后到请求携带的删除 payload', {
        projectId: project.id,
        userId,
        taskDeleteCount: taskIdsToDelete?.length ?? 0,
      });
    }
    this.logger.debug('保留排队中的更新快照，忽略更旧的项目云端持久化请求', {
      projectId: project.id,
      userId,
    });
  }
}
