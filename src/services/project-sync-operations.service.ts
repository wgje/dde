/**
 * ProjectSyncOperationsService - 项目同步操作服务
 * 
 * 职责：
 * - 重新同步活动项目
 * - 离线数据重连合并
 * - 项目验证和重平衡
 * 
 * 从 SyncCoordinatorService 提取，作为 Sprint 9 技术债务修复的一部分
 */

import { Injectable, inject } from '@angular/core';
import { ProjectDataService, ProjectSaveFlightCoordinatorService } from '../core-bridge';
import { ConflictResolutionService } from './conflict-resolution.service';
import { ConflictStorageService } from './conflict-storage.service';
import { ProjectStateService } from './project-state.service';
import { AuthService } from './auth.service';
import { ChangeTrackerService } from './change-tracker.service';
import { LayoutService } from './layout.service';
import { ToastService } from './toast.service';
import { LoggerService } from './logger.service';
import { DeltaSyncCoordinatorService } from './delta-sync-coordinator.service';
import { buildConflictFieldEvidence } from './conflict-field-evidence.helpers';
import { Project } from '../models';
import { AUTH_CONFIG } from '../config/auth.config';
import { TIMEOUT_CONFIG } from '../config/timeout.config';
import { Result, success, failure, isFailure, ErrorCodes, OperationError } from '../utils/result';
import { validateProject, sanitizeProject } from '../utils/validation';
import type { TaskTombstones } from './conflict-resolution-merge.helpers';
import type { MergeResult } from './conflict-resolution.types';
import { ConnectionMergeBlockedError } from '../utils/connection-merge-blocked-error';

export type ProjectResyncResult =
  | { queued: true; message: string; success?: never; conflictDetected?: never }
  | { queued?: false; success: boolean; message: string; conflictDetected?: boolean };

export interface ProjectResyncOptions {
  /** Deadline for the remote read phase. Write reconciliation keeps its own outcome contract. */
  timeoutMs?: number;
  /** Cancels reads and fences UI application; an in-flight remote write is reported as unconfirmed. */
  signal?: AbortSignal;
}

type OfflineMergeResult = {
  project?: Project;
  conflictProject?: Project;
  synced: boolean;
  queued?: boolean;
  conflictEvidenceFailed?: boolean;
};

type OfflineConflictCallback = (
  local: Project,
  remote: Project,
) => void | boolean | Promise<void | boolean>;

type OfflineProjectToSync = {
  project: Project;
  reason: string;
  conflictEvidenceFailed?: boolean;
  conflictRequiresResolution?: boolean;
};

const CONFLICT_EVIDENCE_SAVE_FAILED_MESSAGE = '发现冲突，但冲突证据保存失败，本地数据已保留';
const RESYNC_TIMEOUT_MESSAGE = '同步读取超时，本地数据未改动；请检查网络后重试';
const RESYNC_CANCELLED_MESSAGE = '同步已取消，本次结果未应用到界面';
const RESYNC_SUPERSEDED_MESSAGE = '账号或项目已切换，本次结果未应用到界面；请重新同步核对云端状态';
const RESYNC_WRITE_UNCONFIRMED_MESSAGE = '云端写入结果尚未确认，本地数据已保留；请重新同步核对云端状态';

type ResyncFenceReason = 'timeout' | 'cancelled' | 'superseded';

interface ResyncFence {
  readonly sequence: number;
  readonly projectId: string;
  readonly ownerUserId: string;
  readonly authFence: string | null;
  readonly externalSignal?: AbortSignal;
  readonly controller: AbortController;
  reason: ResyncFenceReason | null;
  remoteWriteStarted: boolean;
  remoteWriteOutcome: 'none' | 'queued' | 'success' | 'conflict' | 'failure';
}

class ResyncFenceError extends Error {
  constructor(readonly reason: ResyncFenceReason) {
    super(reason);
    this.name = 'ResyncFenceError';
  }
}

@Injectable({
  providedIn: 'root'
})
export class ProjectSyncOperationsService {
  private readonly projectData = inject(ProjectDataService);
  private readonly projectSaveCoordinator = inject(ProjectSaveFlightCoordinatorService);
  private readonly conflictService = inject(ConflictResolutionService);
  private readonly conflictStorage = inject(ConflictStorageService);
  private readonly projectState = inject(ProjectStateService);
  private readonly authService = inject(AuthService);
  private readonly changeTracker = inject(ChangeTrackerService);
  private readonly layoutService = inject(LayoutService);
  private readonly toastService = inject(ToastService);
  private readonly deltaSyncCoordinator = inject(DeltaSyncCoordinatorService);
  private readonly loggerService = inject(LoggerService);
  private readonly logger = this.loggerService.category('ProjectSyncOps');
  private resyncSequence = 0;

  /**
   * 重新同步当前活动项目
   */
  async resyncActiveProject(
    getTombstoneIds: (projectId: string, signal?: AbortSignal) => Promise<TaskTombstones>,
    options: ProjectResyncOptions = {},
  ): Promise<ProjectResyncResult> {
    const projectId = this.projectState.activeProjectId();
    const userId = this.authService.currentUserId();
    const authFence = this.authService.captureAuthIdentityFence?.() ?? null;
    
    if (!projectId || !userId) {
      return { success: false, message: '无活动项目或未登录' };
    }
    
    const activeProject = this.projectState.activeProject();
    const localProject = this.projectState.getProjectWithCurrentData(projectId)
      ?? (activeProject?.id === projectId ? activeProject : null);
    if (!localProject) {
      return { success: false, message: '本地项目不存在' };
    }

    const fence = this.createResyncFence(projectId, userId, authFence, options.signal);
    const detachExternalAbort = this.monitorExternalResyncAbort(fence);
    
    this.logger.info('开始重新同步项目', { projectId });
    
    try {
      const readResult = await this.runReadPhaseWithDeadline(
        () => this.readResyncProjectInputs(getTombstoneIds, projectId, userId, fence),
        fence,
        options.timeoutMs ?? TIMEOUT_CONFIG.HEAVY,
      );
      return await this.performResyncActiveProject(
        projectId, userId, authFence, localProject, readResult, fence,
      );
    } catch (error) {
      if (error instanceof ResyncFenceError) {
        this.logger.warn('重新同步已停止，未应用迟到结果', {
          projectId,
          reason: error.reason,
          remoteWriteStarted: fence.remoteWriteStarted,
          remoteWriteOutcome: fence.remoteWriteOutcome,
        });
        return {
          success: false,
          message: error.reason === 'timeout'
            ? RESYNC_TIMEOUT_MESSAGE
            : fence.remoteWriteStarted
              ? RESYNC_WRITE_UNCONFIRMED_MESSAGE
              : error.reason === 'cancelled'
              ? RESYNC_CANCELLED_MESSAGE
              : RESYNC_SUPERSEDED_MESSAGE,
        };
      }
      this.logger.error('重新同步失败', {
        error,
        remoteWriteStarted: fence.remoteWriteStarted,
        remoteWriteOutcome: fence.remoteWriteOutcome,
      });
      return {
        success: false,
        message: fence.remoteWriteStarted
          ? RESYNC_WRITE_UNCONFIRMED_MESSAGE
          : '同步时发生错误，本地数据未改动',
      };
    } finally {
      detachExternalAbort();
      if (!fence.controller.signal.aborted) fence.controller.abort();
    }
  }

  private async readResyncProjectInputs(
    getTombstoneIds: (projectId: string, signal?: AbortSignal) => Promise<TaskTombstones>,
    projectId: string,
    userId: string,
    fence: ResyncFence,
  ): Promise<{ remoteProject: Project | null; tombstoneIds?: TaskTombstones }> {
    this.assertResyncFenceCurrent(fence);
    const remoteProject = await this.projectData.loadFullProject(projectId, userId, fence.controller.signal);
    this.assertResyncFenceCurrent(fence);
    if (!remoteProject) return { remoteProject: null };

    const tombstoneIds = await getTombstoneIds(projectId, fence.controller.signal);
    this.assertResyncFenceCurrent(fence);
    return { remoteProject, tombstoneIds };
  }

  private async performResyncActiveProject(
    projectId: string,
    userId: string,
    authFence: string | null,
    localProject: Project,
    readResult: { remoteProject: Project | null; tombstoneIds?: TaskTombstones },
    fence: ResyncFence,
  ): Promise<ProjectResyncResult> {
    this.assertResyncFenceCurrent(fence);
    const { remoteProject, tombstoneIds } = readResult;

    if (!remoteProject) {
      return { success: false, message: '云端项目不存在' };
    }

    if (!tombstoneIds) {
      return { success: false, message: '云端删除状态未能确认，本地数据未改动；请稍后重试' };
    }
    const localVersion = localProject.version ?? 0;
    const remoteVersion = remoteProject.version ?? 0;

    if (localVersion === remoteVersion) {
      return await this.applySameVersionResync(
        projectId, localProject, remoteProject, tombstoneIds, userId, authFence, fence,
      );
    }

    if (remoteVersion > localVersion) {
      return await this.applyRemoteNewerResync(
        projectId, localProject, remoteProject, tombstoneIds, userId, authFence, fence,
      );
    }

    return await this.pushLocalNewerProject(projectId, userId, localProject, authFence, fence);
  }

  private async applySameVersionResync(
    projectId: string,
    localProject: Project,
    remoteProject: Project,
    tombstoneIds: TaskTombstones,
    ownerUserId: string,
    authFence: string | null,
    fence: ResyncFence,
  ): Promise<ProjectResyncResult> {
    this.assertResyncFenceCurrent(fence);
    const mergeAttempt = await this.mergeResyncProject(
      projectId, localProject, remoteProject, tombstoneIds, ownerUserId, authFence, fence,
    );
    if (!mergeAttempt.ok) return mergeAttempt.result;
    const mergeResult = mergeAttempt.result;
    if (mergeResult.conflictCount > 0) {
      const conflictPersisted = await this.saveConflictSilently(
        localProject, remoteProject, mergeResult.issues, ownerUserId, authFence, fence,
      );
      if (!conflictPersisted) {
        return this.createConflictEvidenceSaveFailedResult(projectId, mergeResult.conflictCount);
      }
      // Do not publish a merged project before the user resolves the captured conflict.
      return {
        success: true,
        message: `检测到 ${mergeResult.conflictCount} 处冲突，已保存双方原始证据，等待你在冲突中心处理`,
        conflictDetected: true,
      };
    }

    this.assertResyncFenceCurrent(fence);
    this.updateProjectInState(projectId, mergeResult.project, ownerUserId, fence);
    return { success: true, message: '数据已是最新', conflictDetected: false };
  }

  private async applyRemoteNewerResync(
    projectId: string,
    localProject: Project,
    remoteProject: Project,
    tombstoneIds: TaskTombstones,
    ownerUserId: string,
    authFence: string | null,
    fence: ResyncFence,
  ): Promise<ProjectResyncResult> {
    this.assertResyncFenceCurrent(fence);
    const mergeAttempt = await this.mergeResyncProject(
      projectId, localProject, remoteProject, tombstoneIds, ownerUserId, authFence, fence,
    );
    if (!mergeAttempt.ok) return mergeAttempt.result;
    const mergeResult = mergeAttempt.result;
    if (mergeResult.conflictCount > 0) {
      const conflictPersisted = await this.saveConflictSilently(
        localProject, remoteProject, mergeResult.issues, ownerUserId, authFence, fence,
      );
      if (!conflictPersisted) {
        return this.createConflictEvidenceSaveFailedResult(projectId, mergeResult.conflictCount);
      }
      this.logger.info('检测到冲突，已保存到冲突仓库', {
        projectId,
        conflictCount: mergeResult.conflictCount
      });
      return {
        success: true,
        message: `检测到 ${mergeResult.conflictCount} 处冲突，已保存双方原始证据，等待你在冲突中心处理`,
        conflictDetected: true,
      };
    }

    this.assertResyncFenceCurrent(fence);
    this.updateProjectInState(projectId, mergeResult.project, ownerUserId, fence);
    this.changeTracker.clearProjectFieldLocks(projectId);
    return { success: true, message: '已与云端同步', conflictDetected: false };
  }

  /**
   * Resync must preserve both sides when strict connection identity merging
   * refuses to auto-merge. The storage write happens before surfacing conflict.
   */
  private async mergeResyncProject(
    projectId: string,
    localProject: Project,
    remoteProject: Project,
    tombstoneIds: TaskTombstones,
    ownerUserId: string,
    authFence: string | null,
    fence: ResyncFence,
  ): Promise<{ ok: true; result: MergeResult } | { ok: false; result: ProjectResyncResult }> {
    try {
      return {
        ok: true,
        result: this.conflictService.smartMerge(localProject, remoteProject, tombstoneIds),
      };
    } catch (error) {
      if (!(error instanceof ConnectionMergeBlockedError)) throw error;
      const issues = error.issues.map(issue => issue.message);
      const conflictPersisted = await this.saveConflictSilently(
        localProject, remoteProject, issues, ownerUserId, authFence, fence,
      );
      if (!conflictPersisted) {
        return {
          ok: false,
          result: this.createConflictEvidenceSaveFailedResult(
            projectId,
            Math.max(1, error.issues.length),
          ),
        };
      }
      return {
        ok: false,
        result: {
          success: true,
          message: `检测到 ${Math.max(1, error.issues.length)} 处连接身份冲突，已保存双方原始证据，等待你在冲突中心处理`,
          conflictDetected: true,
        },
      };
    }
  }

  private async pushLocalNewerProject(
    projectId: string,
    userId: string,
    localProject: Project,
    authFence: string | null,
    fence: ResyncFence,
  ): Promise<ProjectResyncResult> {
    this.assertResyncFenceCurrent(fence);
    fence.remoteWriteStarted = true;
    const saveResult = await this.projectSaveCoordinator.save(localProject, userId);
    fence.remoteWriteOutcome = isQueuedSaveResult(saveResult)
      ? 'queued'
      : saveResult.conflict
        ? 'conflict'
        : saveResult.success
          ? 'success'
          : 'failure';
    this.assertResyncFenceCurrent(fence);
    if (isQueuedSaveResult(saveResult)) {
      return { queued: true, message: '本地更改已排队，等待云端同步' };
    }
    if (saveResult.success) {
      this.changeTracker.clearProjectFieldLocks(projectId);
      return { success: true, message: '本地更改已推送到云端' };
    }

    if (!saveResult.conflict) {
      return { success: false, message: '同步失败' };
    }

    if (!saveResult.remoteData) {
      return this.createConflictEvidenceSaveFailedResult(projectId, 1);
    }
    const conflictPersisted = await this.saveConflictSilently(
      localProject, saveResult.remoteData, [], userId, authFence, fence,
    );
    if (!conflictPersisted) {
      return this.createConflictEvidenceSaveFailedResult(projectId, 1);
    }
    return {
      success: false,
      message: '发现版本冲突，已保存到冲突仓库',
      conflictDetected: true
    };
  }

  private updateProjectInState(
    projectId: string,
    project: Project,
    ownerUserId: string,
    fence: ResyncFence,
  ): void {
    this.assertResyncFenceCurrent(fence);
    const validated = this.validateAndRebalance(project);
    this.projectState.updateProjects(ps =>
      ps.map(p => p.id === projectId ? validated : p),
      ownerUserId,
    );
  }

  /**
   * 离线数据重连合并
   */
  async mergeOfflineDataOnReconnect(
    cloudProjects: Project[], 
    offlineProjects: Project[],
    userId: string,
    getTombstoneIds: (projectId: string) => Promise<TaskTombstones>,
    onConflict: OfflineConflictCallback,
  ): Promise<{
    projects: Project[];
    syncedCount: number;
    conflictProjects: Project[];
    queuedCount?: number;
    conflictEvidenceFailedCount?: number;
  }> {
    const authFence = this.authService.captureAuthIdentityFence?.() ?? null;
    const cloudMap = new Map(cloudProjects.map(p => [p.id, p]));
    const mergedProjects: Project[] = [...cloudProjects];
    const conflictProjects: Project[] = [];
    let syncedCount = 0;
    let queuedCount = 0;
    let conflictEvidenceFailedCount = 0;
    
    for (const offlineProject of offlineProjects) {
      if (!this.isAuthOwnerCurrent(userId, authFence)) break;
      const cloudProject = cloudMap.get(offlineProject.id);

      if (!cloudProject) {
        const mergeResult = await this.syncNewOfflineProject(offlineProject, userId, authFence);
        if (mergeResult.project) mergedProjects.push(mergeResult.project);
        if (mergeResult.synced) syncedCount++;
        if (mergeResult.queued) queuedCount++;
        if (mergeResult.conflictEvidenceFailed) conflictEvidenceFailedCount++;
        continue;
      }

      const mergeResult = await this.syncExistingOfflineProject(
        offlineProject,
        cloudProject,
        userId,
        authFence,
        getTombstoneIds,
        onConflict,
      );
      if (mergeResult.project) {
        this.replaceMergedProject(mergedProjects, offlineProject.id, mergeResult.project);
      }
      if (mergeResult.conflictProject) {
        conflictProjects.push(mergeResult.conflictProject);
        // Keep the user's local draft visible until the conflict is resolved.
        this.replaceMergedProject(mergedProjects, offlineProject.id, mergeResult.conflictProject);
      }
      if (mergeResult.synced) syncedCount++;
      if (mergeResult.queued) queuedCount++;
      if (mergeResult.conflictEvidenceFailed) conflictEvidenceFailedCount++;
    }

    return {
      projects: mergedProjects,
      syncedCount,
      conflictProjects,
      ...(queuedCount > 0 ? { queuedCount } : {}),
      ...(conflictEvidenceFailedCount > 0 ? { conflictEvidenceFailedCount } : {}),
    };
  }

  private async syncNewOfflineProject(
    offlineProject: Project,
    userId: string,
    authFence: string | null,
  ): Promise<OfflineMergeResult> {
    if (!this.isAuthOwnerCurrent(userId, authFence)) return { synced: false };
    const result = await this.projectSaveCoordinator.save(offlineProject, userId);
    if (!this.isAuthOwnerCurrent(userId, authFence)) return { synced: false };
    if (isQueuedSaveResult(result)) {
      return { project: offlineProject, queued: true, synced: false };
    }
    if (!result.success) return { synced: false };

    this.logger.info('离线新建项目已同步:', offlineProject.name);
    return {
      project: { ...offlineProject, version: result.newVersion ?? offlineProject.version },
      synced: true,
    };
  }

  private async syncExistingOfflineProject(
    offlineProject: Project,
    cloudProject: Project,
    userId: string,
    authFence: string | null,
    getTombstoneIds: (projectId: string) => Promise<TaskTombstones>,
    onConflict: OfflineConflictCallback,
  ): Promise<OfflineMergeResult> {
    const projectToSync = await this.selectOfflineProjectToSync(
      offlineProject,
      cloudProject,
      userId,
      authFence,
      getTombstoneIds,
    );
    if (!projectToSync || !this.isAuthOwnerCurrent(userId, authFence)) {
      return { synced: false };
    }
    if (projectToSync.conflictEvidenceFailed || projectToSync.conflictRequiresResolution) {
      return this.returnOfflineConflict(
        offlineProject,
        cloudProject,
        projectToSync.conflictEvidenceFailed === true,
        onConflict,
      );
    }
    return this.pushOfflineProject(
      projectToSync.project,
      offlineProject,
      cloudProject,
      userId,
      authFence,
      onConflict,
    );
  }

  private async pushOfflineProject(
    projectToSync: Project,
    offlineProject: Project,
    cloudProject: Project,
    userId: string,
    authFence: string | null,
    onConflict: OfflineConflictCallback,
  ): Promise<OfflineMergeResult> {
    const projectWithVersion = {
      ...projectToSync,
      version: Math.max(offlineProject.version ?? 0, cloudProject.version ?? 0) + 1,
    };
    const result = await this.projectSaveCoordinator.save(projectWithVersion, userId);
    if (!this.isAuthOwnerCurrent(userId, authFence)) return { synced: false };
    if (isQueuedSaveResult(result)) {
      return { project: offlineProject, queued: true, synced: false };
    }
    if (result.success) {
      this.logger.info('离线修改已同步:', offlineProject.name);
      return {
        project: { ...projectWithVersion, version: result.newVersion ?? projectWithVersion.version },
        synced: true,
      };
    }
    if (result.conflict && result.remoteData) {
      this.logger.warn('离线数据存在冲突', { projectName: offlineProject.name });
      const published = await this.publishOfflineConflict(offlineProject, result.remoteData, onConflict);
      return {
        conflictProject: offlineProject,
        synced: false,
        ...(published === false ? { conflictEvidenceFailed: true } : {}),
      };
    }
    return { synced: false };
  }

  private async returnOfflineConflict(
    offlineProject: Project,
    cloudProject: Project,
    evidenceFailed: boolean,
    onConflict: OfflineConflictCallback,
  ): Promise<OfflineMergeResult> {
    this.logger.warn('离线合并存在未解决冲突，跳过云端推送', {
      projectId: offlineProject.id,
      evidenceFailed,
    });
    const published = await this.publishOfflineConflict(offlineProject, cloudProject, onConflict);
    const conflictEvidenceFailed = published === false || (evidenceFailed && published !== true);
    return {
      conflictProject: offlineProject,
      synced: false,
      ...(conflictEvidenceFailed ? { conflictEvidenceFailed: true } : {}),
    };
  }

  private async publishOfflineConflict(
    offlineProject: Project,
    cloudProject: Project,
    onConflict: OfflineConflictCallback,
  ): Promise<boolean | void> {
    try {
      return await onConflict(offlineProject, cloudProject);
    } catch {
      return false;
    }
  }

  private async selectOfflineProjectToSync(
    offlineProject: Project,
    cloudProject: Project,
    userId: string,
    authFence: string | null,
    getTombstoneIds: (projectId: string) => Promise<TaskTombstones>,
  ): Promise<OfflineProjectToSync | null> {
    const offlineVersion = offlineProject.version ?? 0;
    const cloudVersion = cloudProject.version ?? 0;
    if (offlineVersion > cloudVersion) {
      return { project: offlineProject, reason: '版本号更高' };
    }

    if (offlineVersion !== cloudVersion) {
      return null;
    }

    return await this.selectSameVersionOfflineProjectToSync(
      offlineProject, cloudProject, userId, authFence, getTombstoneIds,
    );
  }

  private async selectSameVersionOfflineProjectToSync(
    offlineProject: Project,
    cloudProject: Project,
    userId: string,
    authFence: string | null,
    getTombstoneIds: (projectId: string) => Promise<TaskTombstones>,
  ): Promise<OfflineProjectToSync | null> {
    const hasContentDiff = this.deltaSyncCoordinator.hasProjectContentDifference(offlineProject, cloudProject);
    if (!hasContentDiff) {
      return null;
    }

    const offlineTime = new Date(offlineProject.updatedAt || 0).getTime();
    const cloudTime = new Date(cloudProject.updatedAt || 0).getTime();
    if (offlineTime >= cloudTime) {
      return { project: offlineProject, reason: '本地有未同步的修改' };
    }

    this.logger.info('检测到本地修改可能被覆盖', {
      projectId: offlineProject.id,
      offlineTime: new Date(offlineTime).toISOString(),
      cloudTime: new Date(cloudTime).toISOString()
    });
    const tombstoneIds = await getTombstoneIds(offlineProject.id);
    let mergeResult: MergeResult;
    try {
      mergeResult = this.conflictService.smartMerge(offlineProject, cloudProject, tombstoneIds);
    } catch (error) {
      if (!(error instanceof ConnectionMergeBlockedError)) throw error;
      const conflictPersisted = await this.saveConflictSilently(
        offlineProject,
        cloudProject,
        error.issues.map(issue => issue.message),
        userId,
        authFence,
      );
      if (!conflictPersisted) {
        return {
          project: offlineProject,
          reason: '冲突证据保存失败',
          conflictEvidenceFailed: true,
        };
      }
      return {
        project: offlineProject,
        reason: '冲突待用户处理',
        conflictRequiresResolution: true,
      };
    }
    if (mergeResult.conflictCount > 0) {
      const conflictPersisted = await this.saveConflictSilently(
        offlineProject,
        cloudProject,
        mergeResult.issues,
        userId,
        authFence,
      );
      if (!conflictPersisted) {
        return {
          project: offlineProject,
          reason: '冲突证据保存失败',
          conflictEvidenceFailed: true,
        };
      }
      return {
        project: offlineProject,
        reason: '冲突待用户处理',
        conflictRequiresResolution: true,
      };
    }
    return { project: mergeResult.project, reason: '智能合并本地和云端修改' };
  }

  private replaceMergedProject(projects: Project[], projectId: string, project: Project): void {
    const idx = projects.findIndex(p => p.id === projectId);
    if (idx !== -1) {
      projects[idx] = project;
    }
  }

  /**
   * 验证并重新平衡项目（Result 版本）
   */
  validateAndRebalanceWithResult(project: Project): Result<Project, OperationError> {
    const validation = validateProject(project);
    
    const fatalErrors = validation.errors.filter(e =>
      e.includes('项目 ID 无效或缺失') ||
      e.includes('项目任务列表必须是数组')
    );
    
    if (fatalErrors.length > 0) {
      this.logger.error('项目数据致命错误，无法恢复', { 
        projectId: project.id, 
        fatalErrors 
      });
      return failure(
        ErrorCodes.VALIDATION_ERROR,
        `项目数据损坏无法修复: ${fatalErrors.join('; ')}`,
        { projectId: project.id, errors: fatalErrors }
      );
    }
    
    if (!validation.valid) {
      this.logger.warn('项目数据验证失败，尝试清理修复', { 
        projectId: project.id, 
        errors: validation.errors 
      });
      project = sanitizeProject(project);
      
      const revalidation = validateProject(project);
      if (!revalidation.valid) {
        this.logger.error('清理后数据仍然无效', { errors: revalidation.errors });
        return failure(
          ErrorCodes.VALIDATION_ERROR,
          `项目数据清理后仍然无效: ${revalidation.errors.join('; ')}`,
          { projectId: project.id, errors: revalidation.errors }
        );
      }
    }
    
    if (validation.warnings.length > 0) {
      this.logger.warn('项目数据警告', { projectId: project.id, warnings: validation.warnings });
    }
    
    const { project: fixedProject, issues } = this.layoutService.validateAndFixTree(project);
    if (issues.length > 0) {
      this.logger.info('已修复数据问题', { projectId: project.id, issues });
    }
    
    return success(this.layoutService.rebalance(fixedProject));
  }

  /**
   * 验证并重新平衡项目（简化版）
   */
  validateAndRebalance(project: Project): Project {
    const result = this.validateAndRebalanceWithResult(project);
    if (isFailure(result)) {
      const errorMsg = result.error.message;
      this.logger.error('validateAndRebalance 失败', { error: errorMsg });
      this.toastService.error('数据验证失败', errorMsg);
      return sanitizeProject(project);
    }
    return result.value;
  }

  private isAuthOwnerCurrent(ownerUserId: string, authFence: string | null): boolean {
    const currentOwner = this.authService.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    if (currentOwner !== ownerUserId) return false;
    if (authFence === null) return true;
    return this.authService.captureAuthIdentityFence?.() === authFence;
  }

  private createResyncFence(
    projectId: string,
    ownerUserId: string,
    authFence: string | null,
    externalSignal?: AbortSignal,
  ): ResyncFence {
    return {
      sequence: ++this.resyncSequence,
      projectId,
      ownerUserId,
      authFence,
      externalSignal,
      controller: new AbortController(),
      reason: null,
      remoteWriteStarted: false,
      remoteWriteOutcome: 'none',
    };
  }

  private monitorExternalResyncAbort(fence: ResyncFence): () => void {
    const signal = fence.externalSignal;
    if (!signal) return () => {};

    const onAbort = (): void => {
      if (!fence.reason) fence.reason = 'cancelled';
      if (!fence.controller.signal.aborted) fence.controller.abort();
    };
    if (signal.aborted) {
      onAbort();
      return () => {};
    }
    signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
  }

  private runReadPhaseWithDeadline<T>(
    operation: () => Promise<T>,
    fence: ResyncFence,
    timeoutMs: number,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer: { id?: ReturnType<typeof setTimeout> } = {};

      const cleanup = (): void => {
        if (timer.id !== undefined) clearTimeout(timer.id);
        fence.controller.signal.removeEventListener('abort', onAbort);
      };
      const stop = (reason: ResyncFenceReason): void => {
        if (settled) return;
        settled = true;
        if (!fence.reason) fence.reason = reason;
        if (!fence.controller.signal.aborted) fence.controller.abort();
        cleanup();
        reject(new ResyncFenceError(fence.reason));
      };
      const onAbort = (): void => stop(fence.reason ?? 'cancelled');

      timer.id = setTimeout(() => stop('timeout'), Math.max(1, timeoutMs));
      fence.controller.signal.addEventListener('abort', onAbort, { once: true });
      if (fence.controller.signal.aborted) {
        onAbort();
        return;
      }

      void operation().then(
        value => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  }

  private assertResyncFenceCurrent(fence: ResyncFence): void {
    const reason = fence.reason
      ?? (fence.externalSignal?.aborted ? 'cancelled' : null)
      ?? (fence.controller.signal.aborted ? 'cancelled' : null);
    if (reason) throw new ResyncFenceError(reason);

    if (
      fence.sequence !== this.resyncSequence
      || this.projectState.activeProjectId() !== fence.projectId
      || !this.isAuthOwnerCurrent(fence.ownerUserId, fence.authFence)
    ) {
      fence.reason = 'superseded';
      fence.controller.abort();
      throw new ResyncFenceError('superseded');
    }
  }

  /**
   * Capture one conflict under the owner/fence that started the sync operation.
   * The durable record is written before the caller may surface or apply a merge.
   */
  private async saveConflictSilently(
    localProject: Project,
    remoteProject: Project,
    fallbackFields: string[],
    ownerUserId: string,
    authFence: string | null,
    fence?: ResyncFence,
  ): Promise<boolean> {
    if (fence) this.assertResyncFenceCurrent(fence);
    else if (!this.isAuthOwnerCurrent(ownerUserId, authFence)) return false;
    try {
      const fieldConflicts = buildConflictFieldEvidence(localProject, remoteProject);
      const conflictedFields = fieldConflicts.length > 0
        ? [...new Set(fieldConflicts.map(field => field.field))]
        : fallbackFields;
      const saved = await this.conflictStorage.saveConflict({
        projectId: localProject.id,
        ownerUserId,
        localProject,
        remoteProject,
        remoteSnapshotFresh: true,
        conflictedAt: new Date().toISOString(),
        localVersion: localProject.version ?? 0,
        remoteVersion: remoteProject.version ?? 0,
        reason: 'version_mismatch',
        conflictedFields,
        fieldConflicts,
        acknowledged: false
      });
      if (!saved) return false;
      if (fence) this.assertResyncFenceCurrent(fence);
      else if (!this.isAuthOwnerCurrent(ownerUserId, authFence)) return false;
      return true;
    } catch (error) {
      if (error instanceof ResyncFenceError) throw error;
      this.logger.error('保存冲突证据失败', { projectId: localProject.id, ownerUserId, error });
      return false;
    }
  }

  private createConflictEvidenceSaveFailedResult(
    projectId: string,
    conflictCount: number,
  ): ProjectResyncResult {
    this.logger.warn('冲突证据保存失败，保留本地项目状态', { projectId, conflictCount });
    return {
      success: false,
      message: CONFLICT_EVIDENCE_SAVE_FAILED_MESSAGE,
      conflictDetected: true,
    };
  }
}

function isQueuedSaveResult(result: { success: boolean; retryEnqueued?: string[] }): boolean {
  return result.success === false && Array.isArray(result.retryEnqueued) && result.retryEnqueued.length > 0;
}
