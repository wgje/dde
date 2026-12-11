/**
 * TaskTrashService - 任务回收站管理服务
 * 
 * 从 TaskOperationService 拆分出的职责：
 * - 软删除任务（移动到回收站）
 * - 永久删除任务
 * - 从回收站恢复任务
 * - 清空回收站
 * - 自动清理过期回收站项目
 * 
 * 设计原则：
 * - 依赖 TaskOperationService 提供回调机制
 * - 使用 LayoutService 进行重排版
 * - 保持与原服务的接口兼容
 */

import { Injectable, inject } from '@angular/core';
import { LoggerService } from './logger.service';
import { LayoutService } from './layout.service';
import { ProjectStateService, type ActiveProjectOwner } from './project-state.service';
import { AuthService } from './auth.service';
import { TaskRecordTrackingService } from './task-record-tracking.service';
import { ParkingService } from './parking.service';
import { TombstoneService } from '../core-bridge';
import { TaskStructureManifestRecoveryService } from './task-structure-manifest-recovery.service';
import {
  applyTaskStructureRestorePlanToProject,
  type TaskStructureRestoreApplicationRefusal,
} from './task-structure-restore-application';
import type { TaskStructureRestorePlan } from './task-structure-keep-children-plan';
import {
  canRestoreTaskOnlyFromManifest,
  canRestoreTaskOnlyFromReceipt,
  restoreTaskToUnassigned,
  type TaskOnlyRestoreBinding,
} from './task-structure-task-only-restore';
import { Project, Task, Connection, type TaskStructureRecoveryReceipt } from '../models';
import { AUTH_CONFIG, TRASH_CONFIG } from '../config';
import {
  applyTrashRestoreMutation,
  buildTrashChildrenByParent,
  collectTrashRestoreMissingMetadataTaskIds,
  collectTrashRestoreTaskIds,
  collectTrashSavedConnections,
  collectTrashCascadeTaskIds,
  collectTrashSubtreeIds,
  createTrashTaskMap,
  groupTrashConnectionsByTaskId,
  normalizeTrashActiveTaskIds,
} from './task-trash-helpers';
import {
  applyTaskStructureRecoveryPlan,
  captureTaskStructureRecoveryReceipt,
  planTaskStructureRecovery,
  type TaskStructureRecoveryBlockedReason,
  type TaskStructureRecoveryRefusal,
} from './task-structure-recovery';

/**
 * 删除操作结果
 */
export interface DeleteResult {
  deletedTaskIds: Set<string>;
  deletedConnectionIds: string[];
}

/**
 * 恢复操作结果
 */
export type TrashRestoreRefusal = TaskStructureRecoveryBlockedReason | TaskStructureRestoreApplicationRefusal['reason'];

export interface RestoreResult {
  restoredTaskIds: Set<string>;
  restoredConnectionIds: string[];
  blockedReason?: 'missing-deleted-meta' | 'structure-recovery-rejected';
  structureRefusal?: TrashRestoreRefusal;
  blockedTaskIds?: Set<string>;
}

export interface DurableDeleteResult extends DeleteResult {
  saved: boolean;
}

export interface DurableRestoreResult extends RestoreResult {
  saved: boolean;
}

export type TrashRestorePreview =
  | { kind: 'legacy' }
  | { kind: 'standalone'; operationId?: string }
  | { kind: 'structure'; operationId: string; taskTitles: string[]; connectionCount: number; canRestoreTaskOnly?: true }
  | { kind: 'blocked'; reason: 'missing-deleted-meta' | 'structure-recovery-rejected' };

interface SingleDeleteSelection {
  idsToDelete: Set<string>;
  childrenToPromote: Task[];
}

interface SingleDeleteMutationContext {
  deletedTask: Task;
  activeTasks: Task[];
  keepChildren: boolean;
  promotedChildIds: Set<string>;
  idsToDelete: Set<string>;
  deletedConnections: Connection[];
  now: string;
}

@Injectable({
  providedIn: 'root'
})
export class TaskTrashService {
  private readonly loggerService = inject(LoggerService);
  private readonly logger = this.loggerService.category('TaskTrash');
  private readonly layoutService = inject(LayoutService);
  private readonly projectState = inject(ProjectStateService);
  private readonly recorder = inject(TaskRecordTrackingService);
  private readonly parkingService = inject(ParkingService);
  private readonly tombstoneService = inject(TombstoneService);
  private readonly authService = inject(AuthService);
  private readonly manifestRecovery = inject(TaskStructureManifestRecoveryService, { optional: true });
  private readonly restoreInFlight = new Set<string>();

  private getActiveProject(): Project | null {
    return this.projectState.activeProject();
  }

  private createRestoreInFlightKey(projectId: string, taskId: string): string {
    const owner = this.projectState.captureActiveProjectOwner?.();
    const generation = owner?.projectId === projectId ? owner.generation : 'none';
    const authFence = this.authService.captureAuthIdentityFence?.()
      ?? this.authService.currentUserId()
      ?? '';
    return [projectId.toLowerCase(), taskId.toLowerCase(), String(generation), authFence].join('\u0000');
  }

  private resolveStructureRecoveryOwner(project: Project): string | null {
    const currentUserId = this.authService.currentUserId();
    if (currentUserId) return currentUserId;
    return project.syncSource === 'local-only' ? AUTH_CONFIG.LOCAL_MODE_USER_ID : null;
  }
  
  private recordAndUpdate(mutator: (project: Project) => Project): void {
    this.recorder.recordAndUpdate(mutator);
  }

  private recordAndUpdateDurably(
    mutator: (project: Project) => Project,
    options: {
      structureRecoveryBinding?: { deletedTaskId: string; operationId: string };
      structureRecoveryConsumption?: { deletedTaskId: string; operationId: string };
      structureRestore?: TaskStructureRestorePlan;
      structureTaskOnlyRestore?: TaskOnlyRestoreBinding;
    } = {},
  ): Promise<boolean> {
    return this.recorder.recordAndUpdateDurably(mutator, {
      updateType: 'structure',
      ...options,
    });
  }

  private captureRecoveryDraft(
    before: Project,
    mutated: Project,
    deletedTaskId: string,
    operationId: string,
    now: string,
    connections: Connection[],
  ): Project {
    const deletion = mutated.tasks.find(task => task.id === deletedTaskId);
    if (!deletion?.deletedMeta || deletion.deletedMeta.structureRecovery) return mutated;
    const ownerUserId = this.resolveStructureRecoveryOwner(mutated);
    if (!ownerUserId) {
      this.logger.warn('结构恢复收据未生成：当前项目没有可验证的 owner', {
        taskId: deletedTaskId,
        projectId: mutated.id,
      });
      return mutated;
    }
    const receipt = captureTaskStructureRecoveryReceipt({
      ownerUserId,
      projectId: mutated.id,
      projectGeneration: this.projectState.captureActiveProjectOwner?.().generation ?? mutated.version ?? 0,
      operationId,
      deletedTaskId,
      createdAt: now,
      before: before.tasks,
      after: mutated.tasks,
      connections,
    });
    return {
      ...mutated,
      tasks: mutated.tasks.map(task => task.id === deletedTaskId
        ? { ...task, deletedMeta: { ...task.deletedMeta!, structureRecovery: receipt } }
        : task),
    };
  }
  private createEmptyDeleteResult(): DeleteResult {
    return { deletedTaskIds: new Set(), deletedConnectionIds: [] };
  }

  private createEmptyRestoreResult(): RestoreResult {
    return { restoredTaskIds: new Set(), restoredConnectionIds: [] };
  }

  private createDurableDeleteResult(result: DeleteResult, saved: boolean): DurableDeleteResult {
    return { ...result, saved };
  }

  private createDurableRestoreResult(result: RestoreResult, saved: boolean): DurableRestoreResult {
    return { ...result, saved };
  }

  private rejectRestoreForMissingMetadata(
    taskId: string,
    projectId: string,
    blockedTaskIds: Set<string>
  ): DurableRestoreResult {
    this.logger.warn('任务恢复缺少原始结构元数据，已拒绝恢复', {
      taskId,
      projectId,
      blockedTaskIds: [...blockedTaskIds],
      reason: 'missing-deleted-meta',
    });
    return this.createDurableRestoreResult({
      ...this.createEmptyRestoreResult(),
      blockedReason: 'missing-deleted-meta',
      blockedTaskIds,
    }, false);
  }

  private createDeletedTaskDraft(
    task: Task,
    now: string,
    connectionsByTaskId: Map<string, Connection[]>
  ): Task {
    const taskConnections = connectionsByTaskId.get(task.id) ?? [];
    return {
      ...task,
      deletedAt: now,
      updatedAt: now,
      deletedMeta: {
        parentId: task.parentId,
        stage: task.stage,
        order: task.order,
        rank: task.rank,
        x: task.x,
        y: task.y,
        parkingMeta: task.parkingMeta ?? null,
      },
      parkingMeta: null,
      stage: null,
      deletedConnections: taskConnections.length > 0 ? taskConnections : undefined,
    };
  }

  private createSingleDeletedTaskDraft(
    task: Task,
    now: string,
    deletedConnections: Connection[],
    omitEmptyConnections: boolean
  ): Task {
    return {
      ...task,
      deletedAt: now,
      updatedAt: now,
      deletedMeta: {
        parentId: task.parentId,
        stage: task.stage,
        order: task.order,
        rank: task.rank,
        x: task.x,
        y: task.y,
        parkingMeta: task.parkingMeta ?? null,
      },
      parkingMeta: null,
      stage: null,
      deletedConnections: omitEmptyConnections && deletedConnections.length === 0
        ? undefined
        : deletedConnections,
    };
  }

  private resolvePromotedChildStage(task: Task, tasks: Task[]): number {
    const parentTask = task.parentId
      ? tasks.find(candidate => candidate.id === task.parentId) ?? null
      : null;
    return parentTask?.stage !== null && parentTask?.stage !== undefined
      ? parentTask.stage + 1
      : 1;
  }

  private createPromotedChildDraft(child: Task, deletedParent: Task, tasks: Task[], now: string): Task {
    return {
      ...child,
      parentId: deletedParent.parentId,
      stage: this.resolvePromotedChildStage(deletedParent, tasks),
      displayId: '?',
      updatedAt: now,
    };
  }

  private applyBatchSoftDeleteMutation(
    project: Project,
    idsToDelete: Set<string>,
    now: string,
    connectionsByTaskId: Map<string, Connection[]>
  ): Project {
    return this.layoutService.rebalance({
      ...project,
      tasks: project.tasks.map(task => idsToDelete.has(task.id)
        ? this.createDeletedTaskDraft(task, now, connectionsByTaskId)
        : task),
      connections: project.connections.filter(
        connection => !idsToDelete.has(connection.source) && !idsToDelete.has(connection.target)
      )
    });
  }

  private createSingleDeleteSelection(
    activeProject: Project,
    taskId: string,
    keepChildren: boolean
  ): SingleDeleteSelection {
    if (keepChildren) {
      return {
        idsToDelete: new Set([taskId]),
        childrenToPromote: activeProject.tasks.filter(task => task.parentId === taskId && !task.deletedAt),
      };
    }

    const childrenByParent = buildTrashChildrenByParent(activeProject.tasks, false);
    return {
      idsToDelete: collectTrashSubtreeIds(taskId, childrenByParent),
      childrenToPromote: [],
    };
  }

  private createSingleSoftDeleteTaskDraft(
    task: Task,
    context: SingleDeleteMutationContext
  ): Task {
    if (context.keepChildren && context.promotedChildIds.has(task.id)) {
      return this.createPromotedChildDraft(
        task,
        context.deletedTask,
        context.activeTasks,
        context.now
      );
    }

    if (task.id === context.deletedTask.id) {
      return this.createSingleDeletedTaskDraft(task, context.now, context.deletedConnections, false);
    }

    if (!context.idsToDelete.has(task.id)) {
      return task;
    }

    const childConnections = context.deletedConnections.filter(
      connection => connection.source === task.id || connection.target === task.id
    );
    return this.createSingleDeletedTaskDraft(task, context.now, childConnections, true);
  }

  private applySingleSoftDeleteMutation(
    project: Project,
    context: SingleDeleteMutationContext
  ): Project {
    return this.layoutService.rebalance({
      ...project,
      tasks: project.tasks.map(task => this.createSingleSoftDeleteTaskDraft(task, context)),
      connections: project.connections.filter(
        connection => connection.deletedAt
          || (!context.idsToDelete.has(connection.source) && !context.idsToDelete.has(connection.target))
      )
    });
  }

  // ========== 公开方法 ==========
  
  /**
   * 软删除任务（移动到回收站）
   * @param taskId 要删除的任务 ID
   * @param keepChildren 是否保留子任务（提升到被删除任务的父级）
   * @returns 删除的任务 ID 集合
   */
  deleteTask(taskId: string, keepChildren: boolean = false): Promise<DurableDeleteResult> {
    return this.deleteTaskDurably(taskId, keepChildren);
  }

  async deleteTaskDurably(taskId: string, keepChildren: boolean = false): Promise<DurableDeleteResult> {
    const activeP = this.getActiveProject();
    if (!activeP) {
      return this.createDurableDeleteResult(this.createEmptyDeleteResult(), false);
    }

    const task = activeP.tasks.find(candidate => candidate.id === taskId);
    if (!task || task.deletedAt) {
      this.logger.warn(`任务不存在或已在回收站: ${taskId}`);
      return this.createDurableDeleteResult(this.createEmptyDeleteResult(), false);
    }

    const now = new Date().toISOString();
    const plannedSelection = this.createSingleDeleteSelection(activeP, taskId, keepChildren);
    const plannedDeletedConnections = activeP.connections.filter(
      connection => !connection.deletedAt
        && (plannedSelection.idsToDelete.has(connection.source) || plannedSelection.idsToDelete.has(connection.target))
    );
    const operationId = crypto.randomUUID();
    let committedIdsToDelete = plannedSelection.idsToDelete;
    let committedConnectionIds: string[] = plannedDeletedConnections.map(connection => connection.id);
    const saved = await this.recordAndUpdateDurably(project => {
      const authoritativeTask = project.tasks.find(candidate => candidate.id === taskId);
      if (!authoritativeTask || authoritativeTask.deletedAt) return project;

      const selection = this.createSingleDeleteSelection(project, taskId, keepChildren);
      const idsToDelete = selection.idsToDelete;
      const deletedConnections = project.connections.filter(
        connection => !connection.deletedAt
          && (idsToDelete.has(connection.source) || idsToDelete.has(connection.target))
      );
      const mutationContext: SingleDeleteMutationContext = {
        deletedTask: authoritativeTask,
        activeTasks: project.tasks,
        keepChildren,
        promotedChildIds: new Set(selection.childrenToPromote.map(child => child.id)),
        idsToDelete,
        deletedConnections,
        now,
      };
      const mutated = this.applySingleSoftDeleteMutation(project, mutationContext);
      committedIdsToDelete = idsToDelete;
      committedConnectionIds = deletedConnections.map(connection => connection.id);
      if (!keepChildren) return mutated;
      const staged = this.captureRecoveryDraft(
        project, mutated, taskId, operationId, now, deletedConnections,
      );
      return staged;
    }, keepChildren ? { structureRecoveryBinding: { deletedTaskId: taskId, operationId } } : {});
    const result: DeleteResult = {
      deletedTaskIds: committedIdsToDelete,
      deletedConnectionIds: committedConnectionIds,
    };

    if (!saved) {
      return this.createDurableDeleteResult(result, false);
    }
    if (committedIdsToDelete.size === 0) {
      return this.createDurableDeleteResult(this.createEmptyDeleteResult(), false);
    }

    this.logger.info(`软删除任务: ${taskId}, 共删除 ${committedIdsToDelete.size} 个任务, ${committedConnectionIds.length} 条连接`);

    for (const id of committedIdsToDelete) {
      this.parkingService.handleTaskSoftDelete(id);
    }

    return this.createDurableDeleteResult(result, true);
  }

  /**
   * 批量软删除任务（移动到回收站）
   *
   * 父子任务同时选中时只写入一次，避免二次软删覆盖 deletedMeta / deletedConnections。
   */
  deleteTasksBatch(explicitIds: string[]): Promise<DurableDeleteResult> {
    return this.deleteTasksBatchDurably(explicitIds);
  }

  async deleteTasksBatchDurably(explicitIds: string[]): Promise<DurableDeleteResult> {
    const activeP = this.getActiveProject();
    if (!activeP || explicitIds.length === 0) {
      return this.createDurableDeleteResult(this.createEmptyDeleteResult(), false);
    }

    const tasksById = createTrashTaskMap(activeP.tasks);
    const normalizedExplicitIds = normalizeTrashActiveTaskIds(explicitIds, tasksById);
    if (normalizedExplicitIds.length === 0) {
      return this.createDurableDeleteResult(this.createEmptyDeleteResult(), false);
    }

    const childrenByParent = buildTrashChildrenByParent(activeP.tasks, false);
    const idsToDelete = collectTrashCascadeTaskIds(normalizedExplicitIds, tasksById, childrenByParent);
    if (idsToDelete.size === 0) {
      return this.createDurableDeleteResult(this.createEmptyDeleteResult(), false);
    }

    const now = new Date().toISOString();
    const deletedConnections = activeP.connections.filter(
      (connection) => idsToDelete.has(connection.source) || idsToDelete.has(connection.target)
    );
    const connectionsByTaskId = groupTrashConnectionsByTaskId(deletedConnections);
    const result: DeleteResult = {
      deletedTaskIds: idsToDelete,
      deletedConnectionIds: deletedConnections.map(connection => connection.id),
    };

    const saved = await this.recordAndUpdateDurably(project => this.applyBatchSoftDeleteMutation(
      project,
      idsToDelete,
      now,
      connectionsByTaskId
    ));

    if (!saved) {
      return this.createDurableDeleteResult(result, false);
    }

    this.logger.info(`批量软删除任务: 显式 ${normalizedExplicitIds.length} 个, 共删除 ${idsToDelete.size} 个任务, ${deletedConnections.length} 条连接`);

    for (const id of idsToDelete) {
      this.parkingService.handleTaskSoftDelete(id);
    }

    return this.createDurableDeleteResult(result, true);
  }
  
  /**
   * 永久删除任务（不可恢复）
   * @param taskId 要删除的任务 ID
   * @returns 删除的任务 ID 集合
   */
  permanentlyDeleteTask(taskId: string): Promise<DurableDeleteResult> {
    return this.permanentlyDeleteTaskDurably(taskId);
  }

  async permanentlyDeleteTaskDurably(taskId: string): Promise<DurableDeleteResult> {
    const activeP = this.getActiveProject();
    if (!activeP) {
      return this.createDurableDeleteResult(this.createEmptyDeleteResult(), false);
    }

    if (!activeP.tasks.some(task => task.id === taskId)) {
      this.logger.warn(`任务不存在: ${taskId}`);
      return this.createDurableDeleteResult(this.createEmptyDeleteResult(), false);
    }

    // Include already-deleted descendants, preserving permanent-delete semantics.
    // One adjacency index avoids O(tasks * subtree size) scans on wide trees.
    const idsToDelete = collectTrashSubtreeIds(
      taskId, buildTrashChildrenByParent(activeP.tasks, true),
    );

    const deletedConnections = activeP.connections.filter(
      c => idsToDelete.has(c.source) || idsToDelete.has(c.target)
    );
    const result: DeleteResult = {
      deletedTaskIds: idsToDelete,
      deletedConnectionIds: deletedConnections.map(c => c.id),
    };

    const saved = await this.recordAndUpdateDurably(p => this.layoutService.rebalance({
      ...p,
      tasks: p.tasks.filter(t => !idsToDelete.has(t.id)),
      connections: p.connections.filter(c => !idsToDelete.has(c.source) && !idsToDelete.has(c.target))
    }));

    if (!saved) {
      return this.createDurableDeleteResult(result, false);
    }

    this.logger.info(`永久删除任务: ${taskId}, 共删除 ${idsToDelete.size} 个任务`);
    return this.createDurableDeleteResult(result, true);
  }
  
  /**
   * 从回收站恢复任务
   * @param taskId 要恢复的任务 ID
   * @returns 恢复的任务 ID 集合
   */
  restoreTask(taskId: string): Promise<DurableRestoreResult> {
    return this.restoreTaskDurably(taskId);
  }
  async previewRestoreTask(taskId: string): Promise<TrashRestorePreview> {
    const project = this.getActiveProject();
    const root = project?.tasks.find(task => task.id === taskId);
    if (!project || !root?.deletedAt) return { kind: 'blocked', reason: 'missing-deleted-meta' };
    if (root.deletedMeta?.unverifiedStructureRecovery !== undefined) {
      return { kind: 'blocked', reason: 'structure-recovery-rejected' };
    }

    const receipt = root.deletedMeta?.structureRecovery;
    if (receipt) {
      const ownerUserId = this.resolveStructureRecoveryOwner(project);
      const plan = planTaskStructureRecovery(project, receipt, { ownerUserId: ownerUserId ?? '' });
      const canRestoreTaskOnly = canRestoreTaskOnlyFromReceipt(project, root, receipt, ownerUserId);
      if (plan.ok) {
        return this.describeRestorePlan(project, receipt.operationId,
          plan.tasks.map(task => task.taskId), plan.connections.length, canRestoreTaskOnly);
      }
      const connectionEvidenceFailure = plan.reason === 'duplicate-connection-id'
        || plan.reason === 'connection-id-collision'
        || plan.reason === 'missing-connection-endpoint'
        || plan.reason === 'connection-endpoint-missing';
      return canRestoreTaskOnly
        && (connectionEvidenceFailure
          || plan.reason === 'stale-structural-change'
          || plan.reason === 'missing-structural-witness')
        ? { kind: 'standalone', operationId: receipt.operationId }
        : { kind: 'blocked', reason: 'structure-recovery-rejected' };
    }

    if (project.syncSource !== 'local-only' && this.manifestRecovery) {
      return this.previewSyncedRestore(project, root, this.manifestRecovery);
    }
    return this.previewLegacyRestore(project, root);
  }

  private async previewSyncedRestore(
    project: Project,
    root: Task,
    recovery: TaskStructureManifestRecoveryService,
  ): Promise<TrashRestorePreview> {
    const blocked: TrashRestorePreview = { kind: 'blocked', reason: 'structure-recovery-rejected' };
    const runtimeTicket = this.projectState.captureActiveProjectOwner?.() ?? null;
    const authFence = this.authService.captureAuthIdentityFence?.() ?? this.authService.currentUserId();
    try {
      const manifest = await recovery.loadRestorePlan(project.id, root.id);
      const current = this.getActiveProject();
      if (!current || current.id !== project.id
        || !sameRecoveryRuntimeTicket(runtimeTicket, this.projectState.captureActiveProjectOwner?.() ?? null)
        || authFence !== (this.authService.captureAuthIdentityFence?.() ?? this.authService.currentUserId())) {
        return blocked;
      }
      const currentRoot = current.tasks.find(task => task.id === root.id);
      if (!currentRoot?.deletedAt || currentRoot.deletedAt !== root.deletedAt || currentRoot.deletedMeta?.structureRecovery) {
        return blocked;
      }
      if (!manifest) return this.previewLegacyRestore(current, currentRoot);
      const plan = manifest.restorePlan;
      const checked = applyTaskStructureRestorePlanToProject({ project: current, plan, now: currentRoot.deletedAt });
      const canRestoreTaskOnly = canRestoreTaskOnlyFromManifest(current, currentRoot, plan);
      if (checked.ok) {
        return this.describeRestorePlan(current, plan.operationId,
          plan.members.map(member => member.taskId), checked.restoredConnectionIds.length, canRestoreTaskOnly);
      }
      const connectionEvidenceFailure = checked.reason === 'missing-plan-connection'
        || checked.reason === 'missing-connection-endpoint'
        || checked.reason === 'connection-identity-mismatch'
        || checked.reason === 'ambiguous-connection-tombstone'
        || checked.reason === 'connection-postimage-mismatch';
      return canRestoreTaskOnly
        && (checked.reason === 'stale-structural-change' || connectionEvidenceFailure)
        ? { kind: 'standalone', operationId: plan.operationId }
        : blocked;
    } catch (error) {
      this.logger.warn('无法读取任务恢复凭证', { projectId: project.id, taskId: root.id, error });
      return blocked;
    }
  }

  private previewLegacyRestore(project: Project, root: Task): TrashRestorePreview {
    const ids = collectTrashRestoreTaskIds(root.id, project.tasks);
    if (collectTrashRestoreMissingMetadataTaskIds(project.tasks, ids).size === 0) return { kind: 'legacy' };
    return this.canRestoreStandaloneTask(project, root) ? { kind: 'standalone' }
      : { kind: 'blocked', reason: 'missing-deleted-meta' };
  }

  private canRestoreStandaloneTask(project: Project, root: Task): boolean {
    return project.syncSource === 'local-only'
      && !!root.deletedAt && !root.deletedMeta?.structureRecovery
      && root.deletedMeta?.unverifiedStructureRecovery === undefined && !root.deletedConnections?.length
      && !project.tasks.some(task => !task.deletedAt && task.parentId === root.id);
  }

  async restoreStandaloneTaskDurably(taskId: string, operationId?: string): Promise<boolean> {
    if (operationId !== undefined) return this.restoreTaskOnlyWithEvidence(taskId, operationId);
    const project = this.getActiveProject();
    const root = project?.tasks.find(task => task.id === taskId);
    if (!project || !root || !this.canRestoreStandaloneTask(project, root)) return false;
    const runtimeTicket = this.projectState.captureActiveProjectOwner?.() ?? null;
    const authFence = this.authService.captureAuthIdentityFence?.() ?? this.authService.currentUserId();
    const expected = new Set([taskId]);
    if (collectTrashRestoreMissingMetadataTaskIds(project.tasks, expected).size === 0) return false;

    let applied = false;
    const saved = await this.recordAndUpdateDurably(current => {
      const task = current.tasks.find(candidate => candidate.id === taskId);
      if (current.id !== project.id || !task || task.deletedAt !== root.deletedAt
        || !sameRecoveryRuntimeTicket(runtimeTicket, this.projectState.captureActiveProjectOwner?.() ?? null)
        || authFence !== (this.authService.captureAuthIdentityFence?.() ?? this.authService.currentUserId())
        || !this.canRestoreStandaloneTask(current, task)
        || collectTrashRestoreMissingMetadataTaskIds(current.tasks, expected).size === 0) return current;
      const restored: Task = {
        ...task,
        title: task.title.trim() || task.content.trim() ? task.title : '新任务',
        deletedAt: null,
        parentId: null,
        stage: null,
        updatedAt: new Date().toISOString(),
      };
      applied = true;
      return { ...current, tasks: current.tasks.map(candidate => candidate.id === taskId ? restored : candidate) };
    });
    if (!saved || !applied) return false;
    this.tombstoneService.clearLocalTombstones(project.id, [taskId]);
    return true;
  }

  private async restoreTaskOnlyWithEvidence(taskId: string, operationId: string): Promise<boolean> {
    const project = this.getActiveProject();
    const root = project?.tasks.find(task => task.id === taskId);
    if (!project || !root?.deletedAt) return false;
    const key = this.createRestoreInFlightKey(project.id, taskId);
    if (this.restoreInFlight.has(key)) return false;
    this.restoreInFlight.add(key);
    try {
      return await this.restoreTaskOnlyOnce(project, root, operationId, root.deletedAt);
    } finally {
      this.restoreInFlight.delete(key);
    }
  }

  private async restoreTaskOnlyOnce(
    project: Project, root: Task, operationId: string, expectedDeletedAt: string,
  ): Promise<boolean> {
    const runtimeTicket = this.projectState.captureActiveProjectOwner?.() ?? null;
    const authFence = this.authService.captureAuthIdentityFence?.() ?? this.authService.currentUserId();
    const scopeCurrent = () => sameRecoveryRuntimeTicket(
      runtimeTicket, this.projectState.captureActiveProjectOwner?.() ?? null,
    ) && authFence === (this.authService.captureAuthIdentityFence?.() ?? this.authService.currentUserId());
    const receipt = root.deletedMeta?.structureRecovery;
    const evidence = await this.taskOnlyEvidence(project, root, operationId);
    if (!evidence || !scopeCurrent()) return false;

    const binding = { operationId, deletedTaskId: root.id, expectedDeletedAt };
    let applied = false;
    const saved = await this.recordAndUpdateDurably(current => {
      const task = current.tasks.find(candidate => candidate.id === root.id);
      if (current.id !== project.id || !task || task.deletedAt !== expectedDeletedAt
        || !scopeCurrent() || !evidence(current, task)) return current;
      const restoredAt = new Date().toISOString();
      const restored = restoreTaskToUnassigned(task, restoredAt);
      if (task.deletedMeta?.structureRecovery) {
        restored.lastTaskOnlyRestore = { restoredAt, receipt: task.deletedMeta.structureRecovery };
      }
      restored.deletedMeta = undefined;
      restored.deletedConnections = undefined;
      applied = true;
      return { ...current, tasks: current.tasks.map(candidate => candidate.id === root.id ? restored : candidate) };
    }, {
      structureTaskOnlyRestore: binding,
      ...(receipt ? { structureRecoveryConsumption: { deletedTaskId: root.id, operationId } } : {}),
    });
    if (!saved || !applied || !scopeCurrent()) return false;
    this.tombstoneService.clearLocalTombstones(project.id, [root.id]);
    return true;
  }

  private async taskOnlyEvidence(
    project: Project, root: Task, operationId: string,
  ): Promise<((project: Project, task: Task) => boolean) | null> {
    const receipt = root.deletedMeta?.structureRecovery;
    if (receipt) {
      if (receipt.operationId !== operationId) return null;
      const expectedIdentity = stableRecoveryReceiptIdentity(receipt);
      return (current, task) => {
        const evidence = task.deletedMeta?.structureRecovery;
        return !!evidence && stableRecoveryReceiptIdentity(evidence) === expectedIdentity
          && canRestoreTaskOnlyFromReceipt(current, task, evidence, this.resolveStructureRecoveryOwner(current));
      };
    }
    if (project.syncSource === 'local-only' || !this.manifestRecovery) return null;
    const manifest = await this.manifestRecovery.loadRestorePlan(project.id, root.id).catch(error => {
      this.logger.warn('无法读取仅恢复任务的凭证', { projectId: project.id, taskId: root.id, error });
      return null;
    });
    if (!manifest || manifest.restorePlan.operationId !== operationId) return null;
    return (current, task) => !task.deletedMeta?.structureRecovery
      && canRestoreTaskOnlyFromManifest(current, task, manifest.restorePlan);
  }

  private describeRestorePlan(
    project: Project,
    operationId: string,
    taskIds: readonly string[],
    connectionCount: number,
    canRestoreTaskOnly: boolean,
  ): TrashRestorePreview {
    const titlesById = new Map(project.tasks.map(task => [task.id.toLowerCase(), task.title]));
    const taskTitles = taskIds.map(id => titlesById.get(id.toLowerCase()) || '未命名任务');
    return { kind: 'structure', operationId, taskTitles, connectionCount,
      ...(canRestoreTaskOnly ? { canRestoreTaskOnly: true } : {}) };
  }

  async restoreTaskDurably(taskId: string, expectedOperationId?: string | null): Promise<DurableRestoreResult> {
    const activeP = this.getActiveProject();
    if (!activeP) {
      return this.createDurableRestoreResult(this.createEmptyRestoreResult(), false);
    }

    if (!activeP.tasks.some(task => task.id === taskId && task.deletedAt)) {
      this.logger.warn(`任务不存在: ${taskId}`);
      return this.createDurableRestoreResult(this.createEmptyRestoreResult(), false);
    }

    const restoreKey = this.createRestoreInFlightKey(activeP.id, taskId);
    if (this.restoreInFlight.has(restoreKey)) {
      return this.createDurableRestoreResult(this.createEmptyRestoreResult(), false);
    }
    this.restoreInFlight.add(restoreKey);
    try {
      return await this.restoreTaskDurablyOnce(taskId, activeP, expectedOperationId);
    } finally {
      this.restoreInFlight.delete(restoreKey);
    }
  }

  private async restoreTaskDurablyOnce(
    taskId: string,
    activeP: Project,
    expectedOperationId?: string | null,
  ): Promise<DurableRestoreResult> {
    const idsToRestore = collectTrashRestoreTaskIds(taskId, activeP.tasks);
    const blockedTaskIds = collectTrashRestoreMissingMetadataTaskIds(activeP.tasks, idsToRestore);
    const rootTask = activeP.tasks.find(task => task.id === taskId);
    if (rootTask?.deletedMeta?.unverifiedStructureRecovery !== undefined) {
      return this.rejectStructureRecovery(taskId, activeP.id, {
        ok: false, reason: 'malformed-receipt', taskIds: [taskId], connectionIds: [],
      });
    }
    const structureReceipt = rootTask?.deletedMeta?.structureRecovery;
    const restoreRuntimeTicket = this.projectState.captureActiveProjectOwner?.() ?? null;
    const restoreAuthFence = this.authService.captureAuthIdentityFence?.() ?? this.authService.currentUserId();
    const currentRestoreScope = () => sameRecoveryRuntimeTicket(
      restoreRuntimeTicket, this.projectState.captureActiveProjectOwner?.() ?? null,
    ) && restoreAuthFence === (this.authService.captureAuthIdentityFence?.() ?? this.authService.currentUserId());
    let crossDevicePlan: TaskStructureRestorePlan | null = null;

    if (!structureReceipt && activeP.syncSource === 'local-only' && blockedTaskIds.size > 0) {
      return this.rejectRestoreForMissingMetadata(taskId, activeP.id, blockedTaskIds);
    }

    // Legacy deletedMeta can be shape-complete without a structural receipt.
    // For synced projects the owner-bound server manifest is still authoritative.
    if (!structureReceipt && activeP.syncSource !== 'local-only') {
      if (!this.manifestRecovery) {
        if (blockedTaskIds.size > 0) {
          return this.rejectRestoreForMissingMetadata(taskId, activeP.id, blockedTaskIds);
        }
      } else {
        try {
          const manifest = await this.manifestRecovery.loadRestorePlan(activeP.id, taskId);
          if (!currentRestoreScope()) {
            return this.rejectCrossDeviceRestore(taskId, activeP.id, {
              ok: false, reason: 'stale-structural-change', taskIds: [taskId], connectionIds: [],
            });
          }
          if (!manifest) {
            if (blockedTaskIds.size > 0) {
              return this.rejectRestoreForMissingMetadata(taskId, activeP.id, blockedTaskIds);
            }
          } else {
            crossDevicePlan = manifest.restorePlan;
          }
        } catch (error) {
          this.logger.warn('跨设备结构恢复 manifest 查询失败，未提交本地恢复', {
            taskId,
            projectId: activeP.id,
            error,
          });
          return this.rejectCrossDeviceRestore(taskId, activeP.id, {
            ok: false, reason: 'stale-structural-change', taskIds: [taskId], connectionIds: [],
          });
        }
      }
    }

    if (expectedOperationId !== undefined
      && (structureReceipt?.operationId ?? crossDevicePlan?.operationId ?? null) !== expectedOperationId) {
      return this.rejectCrossDeviceRestore(taskId, activeP.id, {
        ok: false, reason: 'stale-structural-change', taskIds: [taskId], connectionIds: [],
      });
    }

    const savedConnections = collectTrashSavedConnections(activeP.tasks, idsToRestore);
    const admittedStructureReceiptIdentity = structureReceipt
      ? stableRecoveryReceiptIdentity(structureReceipt)
      : null;
    const restoreOwnerUserId = this.resolveStructureRecoveryOwner(activeP);
    const structurePlan = structureReceipt
      ? planTaskStructureRecovery(activeP, structureReceipt, { ownerUserId: restoreOwnerUserId ?? '' })
      : null;
    if (structureReceipt && structurePlan?.ok === false) {
      return this.rejectStructureRecovery(taskId, activeP.id, structurePlan);
    }
    let restoredConnectionIds: string[] = [];
    let restoredTaskIds = idsToRestore;
    let structureRefusal: TaskStructureRecoveryRefusal | null = null;
    const now = new Date().toISOString();

    let saved: boolean;
    try {
      saved = await this.recordAndUpdateDurably(project => {
        if (!currentRestoreScope() || project.id !== activeP.id) {
          throw new TaskStructureRestoreMutationRefusal({
            ok: false, reason: 'stale-structural-change', taskIds: [taskId], connectionIds: [],
          });
        }
        if (structureReceipt) {
          const currentReceipt = project.tasks.find(task => task.id === taskId)?.deletedMeta?.structureRecovery;
          if (!currentReceipt || stableRecoveryReceiptIdentity(currentReceipt) !== admittedStructureReceiptIdentity) {
            structureRefusal = reconstructStructureRecoveryRefusal('stale-structural-change', taskId, currentReceipt, structureReceipt);
            return project;
          }
          const revalidated = planTaskStructureRecovery(project, currentReceipt, {
            ownerUserId: this.resolveStructureRecoveryOwner(project) ?? '',
          });
          if (!revalidated.ok) {
            structureRefusal = revalidated;
            return project;
          }
          const structural = applyTaskStructureRecoveryPlan(project, revalidated);
          if (structural.ok === false) {
            structureRefusal = structural;
            return project;
          }
          const projectForRestore: Project = { ...structural.project, tasks: structural.project.tasks, connections: structural.project.connections };
          const mutation = applyTrashRestoreMutation({
            idsToRestore,
            now,
            project: projectForRestore,
            rebalance: draft => this.layoutService.rebalance(draft),
            savedConnections,
          });
          restoredConnectionIds = [...new Set([...structural.restoredConnectionIds, ...mutation.restoredConnectionIds])];
          restoredTaskIds = new Set([...idsToRestore, ...structural.restoredTaskIds]);
          return mutation.project;
        }

        if (crossDevicePlan) {
          const applied = applyTaskStructureRestorePlanToProject({ project, plan: crossDevicePlan, now });
          if (applied.ok === false) throw new TaskStructureRestoreMutationRefusal(applied);
          restoredConnectionIds = applied.restoredConnectionIds;
          restoredTaskIds = new Set(applied.restoredTaskIds);
          return applied.project;
        }

        const mutation = applyTrashRestoreMutation({
          idsToRestore,
          now,
          project,
          rebalance: draft => this.layoutService.rebalance(draft),
          savedConnections,
        });
        restoredConnectionIds = mutation.restoredConnectionIds;
        return mutation.project;
      }, structureReceipt
        ? { structureRecoveryConsumption: { deletedTaskId: taskId, operationId: structureReceipt.operationId } }
        : crossDevicePlan
          ? { structureRestore: crossDevicePlan }
          : {});
    } catch (error) {
      if (error instanceof TaskStructureRestoreMutationRefusal) {
        return this.rejectCrossDeviceRestore(taskId, activeP.id, error.refusal);
      }
      throw error;
    }

    const result: RestoreResult = {
      restoredTaskIds,
      restoredConnectionIds,
    };
    if (structureRefusal) {
      return this.rejectStructureRecovery(taskId, activeP.id, structureRefusal);
    }
    if (!saved) {
      return this.createDurableRestoreResult(result, false);
    }
    this.logger.info(`恢复任务: ${taskId}, 共恢复 ${restoredTaskIds.size} 个任务, ${restoredConnectionIds.length} 条连接`);

    const projectId = activeP.id;
    this.tombstoneService.clearLocalTombstones(projectId, [...restoredTaskIds]);

    return this.createDurableRestoreResult(result, true);
  }

  private rejectCrossDeviceRestore(
    taskId: string,
    projectId: string,
    refusal: TaskStructureRestoreApplicationRefusal,
  ): DurableRestoreResult {
    this.logger.warn('跨设备结构恢复被拒绝，未提交 UI 更新', {
      taskId,
      projectId,
      reason: refusal.reason,
      taskIds: refusal.taskIds,
      connectionIds: refusal.connectionIds,
    });
    return this.createDurableRestoreResult({
      ...this.createEmptyRestoreResult(),
      blockedReason: 'structure-recovery-rejected',
      structureRefusal: refusal.reason,
      blockedTaskIds: new Set(refusal.taskIds.length > 0 ? refusal.taskIds : [taskId]),
    }, false);
  }
  



  private rejectStructureRecovery(
    taskId: string,
    projectId: string,
    refusal: TaskStructureRecoveryRefusal,
  ): DurableRestoreResult {
    this.logger.warn('任务结构恢复被拒绝，未提交 UI 更新', {
      taskId,
      projectId,
      reason: refusal.reason,
      taskIds: refusal.taskIds,
      connectionIds: refusal.connectionIds,
    });
    return this.createDurableRestoreResult({
      ...this.createEmptyRestoreResult(),
      blockedReason: 'structure-recovery-rejected',
      structureRefusal: refusal.reason,
      blockedTaskIds: new Set(refusal.taskIds.length > 0 ? refusal.taskIds : [taskId]),
    }, false);
  }

  /**
   * 清空回收站
   * @returns 删除的任务 ID 集合
   */
  emptyTrash(): Promise<DurableDeleteResult> {
    return this.emptyTrashDurably();
  }

  async emptyTrashDurably(): Promise<DurableDeleteResult> {
    const activeP = this.getActiveProject();
    if (!activeP) {
      return this.createDurableDeleteResult(this.createEmptyDeleteResult(), false);
    }

    const deletedIds = new Set(activeP.tasks.filter(t => t.deletedAt).map(t => t.id));
    const deletedConnections = activeP.connections.filter(
      c => deletedIds.has(c.source) || deletedIds.has(c.target)
    );
    const result: DeleteResult = {
      deletedTaskIds: deletedIds,
      deletedConnectionIds: deletedConnections.map(c => c.id),
    };

    const saved = await this.recordAndUpdateDurably(p => this.layoutService.rebalance({
      ...p,
      tasks: p.tasks.filter(t => !t.deletedAt),
      connections: p.connections.filter(c => !deletedIds.has(c.source) && !deletedIds.has(c.target))
    }));

    if (!saved) {
      return this.createDurableDeleteResult(result, false);
    }

    this.logger.info(`清空回收站, 永久删除 ${deletedIds.size} 个任务`);
    return this.createDurableDeleteResult(result, true);
  }
  
  /**
   * 清理超过保留期限的回收站项目
   * @returns 清理的任务数量
   */
  cleanupOldTrashItems(): Promise<number> {
    return this.cleanupOldTrashItemsDurably();
  }

  async cleanupOldTrashItemsDurably(): Promise<number> {
    const activeP = this.getActiveProject();
    if (!activeP) return 0;
    
    const now = new Date();
    const cutoffDate = new Date(now.getTime() - TRASH_CONFIG.AUTO_CLEANUP_DAYS * 24 * 60 * 60 * 1000);
    
    let cleanedCount = 0;
    const idsToDelete = new Set<string>();
    
    // 找出所有过期的回收站项目
    activeP.tasks.forEach(task => {
      if (task.deletedAt) {
        const deletedDate = new Date(task.deletedAt);
        if (deletedDate < cutoffDate) {
          idsToDelete.add(task.id);
          cleanedCount++;
        }
      }
    });
    
    if (cleanedCount === 0) {
      return 0;
    }
    
    const saved = await this.recordAndUpdateDurably(p => this.layoutService.rebalance({
      ...p,
      tasks: p.tasks.filter(t => !idsToDelete.has(t.id)),
      connections: p.connections.filter(c => !idsToDelete.has(c.source) && !idsToDelete.has(c.target))
    }));

    if (!saved) {
      return 0;
    }
    
    this.logger.info(`自动清理回收站, 删除 ${cleanedCount} 个过期任务`);
    
    return cleanedCount;
  }
  
  /**
   * 获取回收站中的任务列表
   * @returns 回收站任务数组
   */
  getTrashTasks(): Task[] {
    const activeP = this.getActiveProject();
    if (!activeP) return [];
    
    return activeP.tasks.filter(t => t.deletedAt != null);
  }
  
  /**
   * 获取回收站任务数量
   */
  getTrashCount(): number {
    const activeP = this.getActiveProject();
    if (!activeP) return 0;
    
    return activeP.tasks.filter(t => t.deletedAt != null).length;
  }

  /**
   * 计算批量删除的影响（预览用）
   * 
   * 用于在执行批量删除前，向用户展示将会删除多少任务
   * 
   * @param explicitIds 用户显式选中的任务 ID 列表
   * @returns { total: 总删除数, explicit: 显式选中数, cascaded: 级联删除数 }
   */
  calculateBatchDeleteImpact(explicitIds: string[]): { total: number; explicit: number; cascaded: number } {
    const activeP = this.getActiveProject();
    if (!activeP || explicitIds.length === 0) {
      return { total: 0, explicit: 0, cascaded: 0 };
    }
    
    const tasksById = createTrashTaskMap(activeP.tasks);
    const normalizedExplicitIds = normalizeTrashActiveTaskIds(explicitIds, tasksById);
    const childrenByParent = buildTrashChildrenByParent(activeP.tasks, false);
    const allIdsToDelete = collectTrashCascadeTaskIds(normalizedExplicitIds, tasksById, childrenByParent);
    const explicitCount = normalizedExplicitIds.filter(id => allIdsToDelete.has(id)).length;
    const cascadedCount = allIdsToDelete.size - explicitCount;
    
    return {
      total: allIdsToDelete.size,
      explicit: explicitCount,
      cascaded: cascadedCount
    };
  }
}

class TaskStructureRestoreMutationRefusal extends Error {
  constructor(readonly refusal: TaskStructureRestoreApplicationRefusal) {
    super(refusal.reason);
    this.name = 'TaskStructureRestoreMutationRefusal';
  }
}

function sameRecoveryRuntimeTicket(
  expected: ActiveProjectOwner | null,
  current: ActiveProjectOwner | null,
): boolean {
  if (!expected || !current) return expected === current;
  return expected.projectId === current.projectId && expected.generation === current.generation;
}
function stableRecoveryReceiptIdentity(receipt: TaskStructureRecoveryReceipt): string {
  return JSON.stringify(canonicalRecoveryValue(receipt));
}

function canonicalRecoveryValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalRecoveryValue);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) result[key] = canonicalRecoveryValue(entry);
  }
  return result;
}

function reconstructStructureRecoveryRefusal(
  reason: TaskStructureRecoveryBlockedReason,
  taskId: string,
  currentReceipt: TaskStructureRecoveryReceipt | null | undefined,
  admittedReceipt: TaskStructureRecoveryReceipt,
): TaskStructureRecoveryRefusal {
  const admittedIds = new Set(admittedReceipt.witness.taskIds);
  const taskIds = currentReceipt
    ? currentReceipt.witness.taskIds.filter(candidate => admittedIds.has(candidate))
    : [taskId];
  return { ok: false, reason, taskIds: taskIds.length > 0 ? taskIds : [taskId], connectionIds: [] };
}
