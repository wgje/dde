/**
 * ProjectOperationService - 项目操作服务
 * 
 * 【职责边界】
 * ✓ 项目 CRUD 操作（创建、删除、重命名、更新元数据）
 * ✓ 项目操作的乐观更新 + 离线队列
 * ✓ 数据冲突解决
 * ✗ 项目数据读取 → ProjectStateService
 * ✗ 任务操作 → TaskOperationAdapterService
 * ✗ 同步调度 → SyncCoordinatorService
 * 
 * 从 StoreService 中拆分，减少门面膨胀
 */
import { Injectable, inject } from '@angular/core';
import { ProjectStateService } from './project-state.service';
import { SyncCoordinatorService } from './sync-coordinator.service';
import { ProjectDataService } from '../core-bridge';
import { UserSessionService } from './user-session.service';
import { ActionQueueService } from './action-queue.service';
import { OptimisticStateService } from './optimistic-state.service';
import { LayoutService } from './layout.service';
import { ToastService } from './toast.service';
import { WriteGuardService } from './write-guard.service';
import { AuthService } from './auth.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import {
  captureDurableLocalWriteFailure,
  durableLocalWriteReasonFromError,
  type DurableLocalWriteOperation,
} from './durable-local-write-failure-telemetry';
import type { ConflictResolutionFailureView, RemoteTombstoneResolutionRequest } from './project-operation-conflict.types';
import type { ConflictResolutionFingerprint } from './project-operation-conflict-fingerprint';
import type { ConflictRecord } from './conflict-storage.service';
import { ProjectOperationConflictService } from './project-operation-conflict.service';
import { Project } from '../models';
import { type ConflictResolutionPlan } from './conflict-resolution.types';
import { AUTH_CONFIG } from '../config/auth.config';
import { EnqueueParams, type ProjectSaveWritePlan } from './action-queue.types';
import { blockProjectMutation } from './project-operation-write-guard.helpers';
import {
  localBackupUiRestoreWriterQuiescence,
  type LocalBackupUiRestoreWriterContinuation,
} from './local-backup-ui-restore-writer-quiescence.service';

interface ProjectOperationSessionContext {
  sessionGeneration: number;
  userId: string | null;
}

type ProjectMetadataPatch = Partial<Pick<Project, 'name' | 'description' | 'createdDate' | 'flowchartUrl' | 'flowchartThumbnailUrl'>>;

const PROJECT_METADATA_WRITE_PLAN: ProjectSaveWritePlan = {
  taskUpsertIds: [], taskDeleteIds: [], connectionUpsertIds: [], connectionDeleteIds: [], taskWriteIntents: {},
};

@Injectable({
  providedIn: 'root'
})
export class ProjectOperationService {
  private readonly projectState = inject(ProjectStateService);
  private readonly syncCoordinator = inject(SyncCoordinatorService);
  private readonly projectData = inject(ProjectDataService);
  private readonly userSession = inject(UserSessionService);
  private readonly actionQueue = inject(ActionQueueService);
  private readonly optimisticState = inject(OptimisticStateService);
  private readonly layoutService = inject(LayoutService);
  private readonly toastService = inject(ToastService);
  private readonly writeGuard = inject(WriteGuardService);
  private readonly authService = inject(AuthService);
  private readonly sentryLazyLoader = inject(SentryLazyLoaderService, { optional: true });
  private readonly projectConflict = inject(ProjectOperationConflictService);

  private captureSessionContext(): ProjectOperationSessionContext {
    return {
      sessionGeneration: this.userSession.getCurrentSessionGeneration(),
      userId: this.userSession.currentUserId(),
    };
  }

  private isSessionContextCurrent(context: ProjectOperationSessionContext): boolean {
    return this.userSession.isSessionContextCurrent(context.sessionGeneration, context.userId);
  }

  private discardStaleProjectOperation(
    snapshotId: string,
  ): { success: false; error: string } {
    this.optimisticState.discardSnapshot(snapshotId);
    return { success: false, error: '会话已切换' };
  }

  private blockProjectMutation(actionLabel: string): { success: false; error: string } | null {
    return blockProjectMutation(actionLabel, {
      isExportOnly: () => this.writeGuard.isExportOnly(),
      isHintOnlyStartupReadOnly: () => this.userSession.isHintOnlyStartupPlaceholderVisible?.() ?? false,
      toastInfo: (title, message) => this.toastService.info(title, message),
    });
  }

  private buildLocalProjectForUser(project: Project, isCloudBackedUser: boolean): Project {
    return {
      ...project,
      syncSource: isCloudBackedUser ? 'synced' : 'local-only',
      pendingSync: isCloudBackedUser,
    };
  }

  private currentProjects(): Project[] {
    return this.projectState.getProjectsWithCurrentData();
  }

  private runProjectStateMutation<T>(
    sessionContext: ProjectOperationSessionContext,
    mutation: (continuation: LocalBackupUiRestoreWriterContinuation) => Promise<T>,
  ): Promise<T> {
    const ownerUserId = sessionContext.userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const authenticatedOwnerUserId = this.authService.currentUserId()
      ?? this.authService.peekPersistedSessionIdentity?.()?.userId
      ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    if (ownerUserId !== authenticatedOwnerUserId) {
      throw new Error('project operation owner does not match the authenticated owner');
    }
    return localBackupUiRestoreWriterQuiescence.runAsync(
      ownerUserId,
      'project-state',
      mutation,
    );
  }

  private commitProjectUpdateDurably(
    snapshotId: string,
    project: Project,
    queueErrorMessage: string,
    sessionContext: ProjectOperationSessionContext,
    patch: ProjectMetadataPatch,
  ): Promise<{ success: boolean; error?: string }> {
    return this.runProjectStateMutation(sessionContext, async continuation => {
      if (!this.isSessionContextCurrent(sessionContext)) {
        return this.discardStaleProjectOperation(snapshotId);
      }

      const updateProjects = (projects: Project[]) => projects.map(current => current.id === project.id
        ? this.buildLocalProjectForUser({ ...current, ...patch }, project.syncSource === 'synced')
        : current);
      const failure = await this.prepareProjectUpdateCommit(
        snapshotId,
        project,
        queueErrorMessage,
        sessionContext,
        () => updateProjects(this.currentProjects()),
        'project-operation.update',
      );
      if (failure) {
        return failure;
      }

      if (!this.isSessionContextCurrent(sessionContext)) {
        return this.discardStaleProjectOperation(snapshotId);
      }
      this.projectState.updateProjectsForOwner(
        sessionContext.userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
        updateProjects,
        continuation,
      );
      this.finalizeDurableLocalProjectMutation(snapshotId, sessionContext.userId);
      return { success: true };
    });
  }

  private async prepareProjectUpdateCommit(
    snapshotId: string,
    project: Project,
    queueErrorMessage: string,
    sessionContext: ProjectOperationSessionContext,
    nextProjects: () => Project[],
    operation: DurableLocalWriteOperation,
  ): Promise<{ success: false; error: string } | null> {
    const userId = sessionContext.userId;
    const isCloudBackedUser = !!userId && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
    if (!isCloudBackedUser) {
      return this.persistProjectSnapshotBeforeCommit(snapshotId, nextProjects(), sessionContext, { operation });
    }

    const actionId = await this.actionQueue.enqueueDurably({
      type: 'update',
      entityType: 'project',
      entityId: project.id,
      payload: {
        project: { ...project, syncSource: 'synced', pendingSync: true },
        sourceUserId: userId,
        writePlan: PROJECT_METADATA_WRITE_PLAN,
      },
    });
    if (!this.isSessionContextCurrent(sessionContext)) {
      return this.discardStaleProjectOperation(snapshotId);
    }
    if (!actionId) {
      captureDurableLocalWriteFailure(this.sentryLazyLoader, {
        operation, stage: 'queue-enqueue', reason: 'enqueue-returned-empty',
        entityType: 'project', status: 'blocked',
      });
      this.optimisticState.rollbackSnapshot(snapshotId, false);
      this.toastService.error('本地保存失败', `${queueErrorMessage}，请释放浏览器存储空间后重试`);
      this.projectData.saveOfflineSnapshot(
        this.currentProjects(),
        userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
      );
      return { success: false, error: queueErrorMessage };
    }

    return this.persistProjectSnapshotBeforeCommit(
      snapshotId, nextProjects(), sessionContext, { queuedActionId: actionId, operation },
    );
  }

  private findProject(projectId: string): Project | null {
    return this.projectState.getProjectWithCurrentData(projectId) ?? null;
  }

  private buildDeleteQueueAction(projectId: string, userId: string | null): EnqueueParams {
    const projectToDelete = this.findProject(projectId);
    return {
      type: 'delete',
      entityType: 'project',
      entityId: projectId,
      payload: {
        projectId,
        userId: userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
        sourceUserId: userId ?? undefined,
        baseUpdatedAt: projectToDelete?.updatedAt ?? null,
      },
    };
  }

  private async persistProjectSnapshotBeforeCommit(
    snapshotId: string,
    nextProjects: Project[],
    sessionContext: ProjectOperationSessionContext,
    options: {
      queuedActionId?: string;
      canPublishUi?: () => boolean;
      operation?: DurableLocalWriteOperation;
    } = {},
  ): Promise<{ success: false; error: string } | null> {
    if (!this.isSessionContextCurrent(sessionContext)) {
      return this.discardStaleProjectOperation(snapshotId);
    }

    try {
      await this.projectData.saveOfflineSnapshotAndWait(
        nextProjects,
        sessionContext.userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
      );
      if (!this.isSessionContextCurrent(sessionContext)) {
        return this.discardStaleProjectOperation(snapshotId);
      }
      return null;
    } catch (error) {
      if (!this.isSessionContextCurrent(sessionContext)) {
        return this.discardStaleProjectOperation(snapshotId);
      }
      const operation = options.operation ?? 'project-operation.update';
      const reason = durableLocalWriteReasonFromError(error);
      captureDurableLocalWriteFailure(this.sentryLazyLoader, {
        operation, stage: 'offline-snapshot', reason,
        entityType: 'project', status: 'failed',
      });
      this.discardQueuedAction(options.queuedActionId);
      if (options.canPublishUi?.() === false) this.optimisticState.discardSnapshot(snapshotId);
      else {
        this.optimisticState.rollbackSnapshot(snapshotId, false);
        this.toastService.error('本地保存失败', '离线快照未能写入，请释放浏览器存储空间后重试');
      }
      return { success: false, error: '离线快照未能写入' };
    }
  }


  private discardQueuedAction(actionId: string | undefined): void {
    if (!actionId) {
      return;
    }

    try {
      this.actionQueue.discardActions(action =>
        action.id === actionId || action.operationId === actionId);
    } catch {
      // The visible mutation is still blocked; keep this path best-effort so the
      // original storage failure remains the user-facing error.
    }
  }

  private finalizeDurableLocalProjectMutation(snapshotId: string, ownerUserId: string | null): void {
    this.optimisticState.commitSnapshot(snapshotId);
    if (!ownerUserId || ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      this.syncCoordinator.markLocalChanges('structure');
      this.syncCoordinator.schedulePersist();
    }
    // Cloud project mutations already have a durable action. Scheduling a save
    // here would write the active project again, which may now be a different project.
    this.projectData.saveOfflineSnapshot(
      this.currentProjects(),
      ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
    );
  }

  // ========== 项目 CRUD 操作 ==========

  /**
   * 创建新项目
   * 
   * 实现乐观更新：
   * 1. 立即更新本地状态
   * 2. 后台同步到云端
   * 3. 失败时回滚或加入离线队列
   */
  async addProject(project: Project): Promise<{ success: boolean; error?: string }> {
    const blocked = this.blockProjectMutation('创建项目');
    if (blocked) return blocked;

    const sessionContext = this.captureSessionContext();
    return this.runProjectStateMutation(sessionContext, continuation =>
      this.addProjectUnderWriter(project, sessionContext, continuation),
    );
  }

  private async addProjectUnderWriter(
    project: Project,
    sessionContext: ProjectOperationSessionContext,
    continuation: LocalBackupUiRestoreWriterContinuation,
  ): Promise<{ success: boolean; error?: string }> {
    const balanced = this.layoutService.rebalance(project);
    const userId = sessionContext.userId;
    const isCloudBackedUser = !!userId && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const localProject = this.buildLocalProjectForUser(balanced, isCloudBackedUser);
    const createQueueAction: EnqueueParams = {
      type: 'create',
      entityType: 'project',
      entityId: localProject.id,
      payload: { project: localProject, sourceUserId: userId ?? undefined }
    };
    
    // 创建快照（乐观更新前）
    const snapshot = this.optimisticState.createSnapshot('project-create', '创建项目');
    
    const addProjectUpdater = (projects: Project[]) => [...projects, localProject];
    const nextProjects = addProjectUpdater(this.currentProjects());
    let actionId = '';
    if (isCloudBackedUser) {
      actionId = await this.actionQueue.enqueueDurably(createQueueAction);
      if (!this.isSessionContextCurrent(sessionContext)) {
        return this.discardStaleProjectOperation(snapshot.id);
      }
      if (!actionId) {
        captureDurableLocalWriteFailure(this.sentryLazyLoader, {
          operation: 'project-operation.create', stage: 'queue-enqueue',
          reason: 'enqueue-returned-empty', entityType: 'project', status: 'blocked',
        });
        this.optimisticState.rollbackSnapshot(snapshot.id, false);
        this.toastService.error('本地保存失败', '离线同步队列未能写入，请释放浏览器存储空间后重试');
        return { success: false, error: '离线同步队列未能写入' };
      }
    }

    const snapshotFailure = await this.persistProjectSnapshotBeforeCommit(
      snapshot.id,
      nextProjects,
      sessionContext,
      { queuedActionId: isCloudBackedUser ? actionId : undefined, operation: 'project-operation.create' },
    );
    if (snapshotFailure) {
      return snapshotFailure;
    }

    if (!this.isSessionContextCurrent(sessionContext)) {
      return this.discardStaleProjectOperation(snapshot.id);
    }
    this.projectState.updateProjectsForOwner(
      sessionContext.userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
      addProjectUpdater,
      continuation,
    );
    this.projectState.setActiveProjectIdForOwner(
      sessionContext.userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
      localProject.id,
      continuation,
    );
    this.finalizeDurableLocalProjectMutation(snapshot.id, sessionContext.userId);
    return { success: true };
  }

  /**
   * 删除项目
   */
  async deleteProject(
    projectId: string,
    options: { canPublishUi?: () => boolean } = {},
  ): Promise<{ success: boolean; error?: string }> {
    const blocked = this.blockProjectMutation('删除项目');
    if (blocked) return blocked;

    const sessionContext = this.captureSessionContext();
    return this.runProjectStateMutation(
      sessionContext,
      continuation => this.deleteProjectUnderWriter(projectId, options, sessionContext, continuation),
    );
  }

  private async deleteProjectUnderWriter(
    projectId: string,
    options: { canPublishUi?: () => boolean },
    sessionContext: ProjectOperationSessionContext,
    continuation: LocalBackupUiRestoreWriterContinuation,
  ): Promise<{ success: boolean; error?: string }> {
    const userId = sessionContext.userId;
    const isCloudBackedUser = !!userId && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const deleteQueueAction = this.buildDeleteQueueAction(projectId, userId);
    
    // 创建快照（乐观更新前）
    const snapshot = this.optimisticState.createSnapshot('project-delete', '删除项目');
    const deleteProjectUpdater = (projects: Project[]) => projects.filter(project => project.id !== projectId);
    const remainingProjects = deleteProjectUpdater(this.currentProjects());
    
    let actionId = '';
    if (isCloudBackedUser) {
      actionId = await this.actionQueue.enqueueDurably(deleteQueueAction);
      if (!this.isSessionContextCurrent(sessionContext)) {
        return this.discardStaleProjectOperation(snapshot.id);
      }
      if (!actionId) {
        captureDurableLocalWriteFailure(this.sentryLazyLoader, {
          operation: 'project-operation.delete', stage: 'queue-enqueue',
          reason: 'enqueue-returned-empty', entityType: 'project', status: 'blocked',
        });
        if (options.canPublishUi?.() === false) this.optimisticState.discardSnapshot(snapshot.id);
        else {
          this.optimisticState.rollbackSnapshot(snapshot.id, false);
          this.toastService.error('本地保存失败', '离线删除队列未能写入，请释放浏览器存储空间后重试');
        }
        this.projectData.saveOfflineSnapshot(
          this.currentProjects(),
          userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
        );
        return { success: false, error: '离线删除队列未能写入' };
      }
    }

    const snapshotFailure = await this.persistProjectSnapshotBeforeCommit(
      snapshot.id,
      remainingProjects,
      sessionContext,
      {
        queuedActionId: isCloudBackedUser ? actionId : undefined,
        canPublishUi: options.canPublishUi,
        operation: 'project-operation.delete',
      },
    );
    if (snapshotFailure) {
      return snapshotFailure;
    }

    if (!this.isSessionContextCurrent(sessionContext)) {
      return this.discardStaleProjectOperation(snapshot.id);
    }
    this.projectState.updateProjectsForOwner(
      sessionContext.userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
      deleteProjectUpdater,
      continuation,
    );

    if (this.projectState.activeProjectId() === projectId) {
      this.projectState.setActiveProjectIdForOwner(
        sessionContext.userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
        deleteProjectUpdater(this.currentProjects())[0]?.id ?? null,
        continuation,
      );
    }

    this.finalizeDurableLocalProjectMutation(snapshot.id, sessionContext.userId);
    return { success: true };
  }

  /**
   * 更新项目元数据（描述、创建日期）
   */
  async updateProjectMetadata(
    projectId: string,
    metadata: { description?: string; createdDate?: string },
  ): Promise<{ success: boolean; error?: string }> {
    const blocked = this.blockProjectMutation('保存项目设置');
    if (blocked) return blocked;

    const sessionContext = this.captureSessionContext();
    const snapshot = this.optimisticState.createSnapshot('project-update', '保存项目设置');
    const userId = sessionContext.userId;
    const isCloudBackedUser = !!userId && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const currentProject = this.findProject(projectId);
    const updatedProject = currentProject
      ? this.buildLocalProjectForUser({
        ...currentProject,
        description: metadata.description ?? currentProject.description,
        createdDate: metadata.createdDate ?? currentProject.createdDate,
      }, isCloudBackedUser)
      : null;

    if (!updatedProject) {
      this.optimisticState.rollbackSnapshot(snapshot.id, false);
      return { success: false, error: '项目不存在' };
    }

    return this.commitProjectUpdateDurably(
      snapshot.id,
      updatedProject,
      '离线项目更新队列未能写入',
      sessionContext,
      {
        ...(metadata.description !== undefined ? { description: metadata.description } : {}),
        ...(metadata.createdDate !== undefined ? { createdDate: metadata.createdDate } : {}),
      },
    );
  }

  /**
   * 重命名项目
   */
  async renameProject(projectId: string, newName: string): Promise<boolean> {
    if (this.blockProjectMutation('重命名项目')) {
      return false;
    }

    const trimmed = newName.trim();
    if (!trimmed) return false;

    const sessionContext = this.captureSessionContext();
    const snapshot = this.optimisticState.createSnapshot('project-update', '重命名项目');
    const userId = sessionContext.userId;
    const isCloudBackedUser = !!userId && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const currentProject = this.findProject(projectId);
    const updatedProject = currentProject
      ? this.buildLocalProjectForUser({ ...currentProject, name: trimmed }, isCloudBackedUser)
      : null;

    if (!updatedProject) {
      this.optimisticState.rollbackSnapshot(snapshot.id, false);
      return false;
    }

    const result = await this.commitProjectUpdateDurably(
      snapshot.id,
      updatedProject,
      '离线项目更新队列未能写入',
      sessionContext,
      { name: trimmed },
    );
    return result.success;
  }

  async upsertImportedProject(project: Project): Promise<{ success: boolean; error?: string }> {
    const blocked = this.blockProjectMutation('导入项目');
    if (blocked) return blocked;

    const sessionContext = this.captureSessionContext();
    const snapshot = this.optimisticState.createSnapshot('project-import', '导入项目');
    const userId = sessionContext.userId;
    const isCloudBackedUser = !!userId && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const existingProject = this.projectState.getProjectWithCurrentData(project.id);
    const localProject = this.buildLocalProjectForUser(project, isCloudBackedUser);

    if (!isCloudBackedUser || !userId) {
      return this.runProjectStateMutation(
        sessionContext,
        continuation => this.persistImportedLocalProject(snapshot.id, localProject, sessionContext, continuation),
      );
    }

    return this.runProjectStateMutation(
      sessionContext,
      continuation => this.persistImportedCloudProject(
        snapshot.id,
        localProject,
        !!existingProject,
        userId,
        sessionContext,
        continuation,
      ),
    );
  }

  private async persistImportedLocalProject(
    snapshotId: string,
    localProject: Project,
    sessionContext: ProjectOperationSessionContext,
    continuation: LocalBackupUiRestoreWriterContinuation,
  ): Promise<{ success: boolean; error?: string }> {
    const upsertProjectUpdater = (projects: Project[]) => this.upsertProjectList(projects, localProject);
    const failure = await this.persistProjectSnapshotBeforeCommit(
      snapshotId,
      upsertProjectUpdater(this.currentProjects()),
      sessionContext,
      { operation: 'project-operation.import' },
    );
    if (failure) {
      return failure;
    }
    if (!this.isSessionContextCurrent(sessionContext)) {
      return this.discardStaleProjectOperation(snapshotId);
    }
    this.projectState.updateProjectsForOwner(
      sessionContext.userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
      upsertProjectUpdater,
      continuation,
    );
    this.finalizeDurableLocalProjectMutation(snapshotId, sessionContext.userId);
    return { success: true };
  }

  private async persistImportedCloudProject(
    snapshotId: string,
    localProject: Project,
    hasExistingProject: boolean,
    userId: string,
    sessionContext: ProjectOperationSessionContext,
    continuation: LocalBackupUiRestoreWriterContinuation,
  ): Promise<{ success: boolean; error?: string }> {
    const importQueueAction: EnqueueParams = {
      type: hasExistingProject ? 'update' : 'create',
      entityType: 'project',
      entityId: localProject.id,
      payload: {
        project: { ...localProject, syncSource: 'synced', pendingSync: true },
        sourceUserId: userId,
      }
    };

    const actionId = await this.actionQueue.enqueueDurably(importQueueAction);
    if (!this.isSessionContextCurrent(sessionContext)) {
      return this.discardStaleProjectOperation(snapshotId);
    }
    if (!actionId) {
      captureDurableLocalWriteFailure(this.sentryLazyLoader, {
        operation: 'project-operation.import', stage: 'queue-enqueue',
        reason: 'enqueue-returned-empty', entityType: 'project', status: 'blocked',
      });
      this.optimisticState.rollbackSnapshot(snapshotId, false);
      this.toastService.error('本地保存失败', '离线导入队列未能写入，请释放浏览器存储空间后重试');
      this.projectData.saveOfflineSnapshot(this.currentProjects(), userId);
      return { success: false, error: '离线导入队列未能写入' };
    }
    const snapshotFailure = await this.persistProjectSnapshotBeforeCommit(
      snapshotId,
      this.upsertProjectList(this.currentProjects(), localProject),
      sessionContext,
      { queuedActionId: actionId, operation: 'project-operation.import' },
    );
    if (snapshotFailure) {
      return snapshotFailure;
    }

    if (!this.isSessionContextCurrent(sessionContext)) {
      return this.discardStaleProjectOperation(snapshotId);
    }
    this.upsertLocalProject(localProject, sessionContext.userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID, continuation);
    this.finalizeDurableLocalProjectMutation(snapshotId, sessionContext.userId);
    return { success: true };
  }

  private upsertLocalProject(
    localProject: Project,
    ownerUserId: string,
    continuation: LocalBackupUiRestoreWriterContinuation,
  ): void {
    this.projectState.updateProjectsForOwner(
      ownerUserId,
      projects => this.upsertProjectList(projects, localProject),
      continuation,
    );
  }

  private upsertProjectList(projects: Project[], localProject: Project): Project[] {
    const hasExistingProject = projects.some(current => current.id === localProject.id);
    if (!hasExistingProject) {
      return [...projects, localProject];
    }

    return projects.map(current =>
      current.id === localProject.id
        ? { ...current, ...localProject }
        : current
    );
  }

  /**
   * 更新项目的流程图缩略图 URL
   */
  async updateProjectFlowchartUrl(
    projectId: string,
    flowchartUrl: string,
    thumbnailUrl?: string,
  ): Promise<{ success: boolean; error?: string }> {
    const blocked = this.blockProjectMutation('更新流程图');
    if (blocked) return blocked;

    const sessionContext = this.captureSessionContext();
    const snapshot = this.optimisticState.createSnapshot('project-update', '更新流程图');
    const userId = sessionContext.userId;
    const isCloudBackedUser = !!userId && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const currentProject = this.findProject(projectId);
    const updatedProject = currentProject
      ? this.buildLocalProjectForUser({
        ...currentProject,
        flowchartUrl,
        flowchartThumbnailUrl: thumbnailUrl,
      }, isCloudBackedUser)
      : null;

    if (!updatedProject) {
      this.optimisticState.rollbackSnapshot(snapshot.id, false);
      return { success: false, error: '项目不存在' };
    }

    return this.commitProjectUpdateDurably(
      snapshot.id,
      updatedProject,
      '离线项目更新队列未能写入',
      sessionContext,
      { flowchartUrl, flowchartThumbnailUrl: thumbnailUrl },
    );
  }

  // ========== 冲突解决 ==========

  async resolveConflict(
    projectId: string,
    choice: 'local' | 'remote' | 'merge',
    options: { backgroundPersist?: boolean } = {}
  ): Promise<boolean> {
    return this.projectConflict.resolveConflict(projectId, choice, options);
  }

  async resumeConflictResolution(projectId: string): Promise<boolean> {
    return this.projectConflict.resumeConflictResolution(projectId);
  }

  async confirmAlignedConflict(
    projectId: string,
    options: { expectedResolutionFingerprint?: ConflictResolutionFingerprint } = {},
  ): Promise<boolean> {
    return this.projectConflict.confirmAlignedConflict(projectId, options);
  }

  async resolveRemoteTombstoneConflict(input: RemoteTombstoneResolutionRequest): Promise<boolean> {
    return this.projectConflict.resolveRemoteTombstoneConflict(input);
  }

  async resolveConflictWithPlan(
    projectId: string,
    plan: ConflictResolutionPlan,
    options: {
      backgroundPersist?: boolean;
      expectedResolutionFingerprint?: ConflictResolutionFingerprint;
    } = {}
  ): Promise<boolean> {
    return this.projectConflict.resolveConflictWithPlan(projectId, plan, options);
  }

  /** 结构化合并失败只读视图（per-owner/project，绑定 fence/session/全量指纹）。 */
  readConflictResolutionFailure(projectId: string): ConflictResolutionFailureView | null {
    return this.projectConflict.getConflictResolutionFailure(projectId);
  }

  doesConflictFailureMatchStoredConflict(
    failure: ConflictResolutionFailureView,
    record: ConflictRecord,
  ): boolean {
    return this.projectConflict.doesFailureMatchStoredConflict(failure, record);
  }
}
