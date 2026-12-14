import { Injectable, inject } from '@angular/core';
import { ProjectStateService } from './project-state.service';
import { SyncCoordinatorService } from './sync-coordinator.service';
import {
  ProjectDataService,
  RetryQueueService,
  TaskSyncOperationsService,
} from '../core-bridge';
import { UserSessionService } from './user-session.service';
import { ActionQueueService } from './action-queue.service';
import { ConflictStorageService, type ConflictRecord } from './conflict-storage.service';
import { AuthService } from './auth.service';
import { UndoService } from './undo.service';
import { ToastService } from './toast.service';
import { LoggerService } from './logger.service';
import { ChangeTrackerService } from './change-tracker.service';
import { ProjectConflictCaptureService } from './project-conflict-capture.service';
import { ProjectConflictDirectSyncService, type ProjectConflictDurableSyncResult } from './project-conflict-direct-sync.service';
import { createProjectConflictHandoffSettlement } from './project-operation-conflict-retry-settlement.controller';
import { createStoredConflictHandoffResume } from './project-operation-conflict-handoff-resume.controller';
import { createRemoteProjectSelection, readRemoteProjectSelection, settleRemoteProjectSelection, type RemoteProjectSelection } from './project-operation-conflict-remote-settlement.controller';
import {
  localBackupUiRestoreWriterQuiescence,
  type LocalBackupUiRestoreWriterContinuation,
} from './local-backup-ui-restore-writer-quiescence.service';
import { Project } from '../models';
import {
  captureConflictFingerprint,
  doesStoredConflictMatchFingerprint,
  doesActiveConflictMatchSnapshot,
} from './project-operation-conflict-fingerprint';
import {
  canSettleStaleProjectLocally,
  createProjectSessionContext,
  mergeResolvedProjectState,
  normalizeProjectForConflictComparison,
  pickTaskDeleteBaseUpdatedAtMap,
  removePendingTaskDeletesFromProject,
  settleProjectSyncState,
} from './project-operation-conflict-project-state';
import {
  resolveEffectivePendingTaskDeleteBaseUpdatedAtMap,
  resolveEffectivePendingTaskDeleteIds,
} from './project-operation-conflict-pending-task-deletes';
import { isProjectMutationForProject } from './project-operation-conflict-queue.helpers';
import { type ConflictResolutionPlan } from './conflict-resolution.types';
import { isFailure, type OperationError } from '../utils/result';
import { AUTH_CONFIG } from '../config/auth.config';
import { EnqueueParams, TaskDeleteBaseUpdatedAtMap } from './action-queue.types';
import { replayPendingTaskDeletes as replayPendingTaskDeletesForConflict } from './project-operation-conflict-pending-task-delete-replay';
import type {
  ConflictResolutionContext,
  ConflictResolutionFailureView,
  ProjectConflictFingerprint,
  ProjectConflictSnapshot,
  ProjectSessionContext,
  ResolveConflictInternalOptions,
  ResolvedConflictSaveContext,
} from './project-operation-conflict.types';
import { ConflictResolutionFailureRegistry } from './conflict-resolution-failure-registry';
type RemoteAwareConflictContext = ConflictResolutionContext & { remoteOriginalConflict?: ConflictRecord };
type PendingTaskDeleteHandoffResult = { ok: boolean; actionId?: string };
@Injectable({ providedIn: 'root' })
export class ProjectOperationConflictService {
  private readonly loggerService = inject(LoggerService);
  private readonly logger = this.loggerService.category('ProjectOps');
  private readonly projectState = inject(ProjectStateService);
  private readonly syncCoordinator = inject(SyncCoordinatorService);
  private readonly projectData = inject(ProjectDataService);
  private readonly taskSyncOps = inject(TaskSyncOperationsService);
  private readonly userSession = inject(UserSessionService);
  private readonly actionQueue = inject(ActionQueueService);
  private readonly conflictStorage = inject(ConflictStorageService);
  private readonly undoService = inject(UndoService);
  private readonly toastService = inject(ToastService);
  private readonly changeTracker = inject(ChangeTrackerService);
  private readonly retryQueue = inject(RetryQueueService);
  private readonly conflictCapture = inject(ProjectConflictCaptureService);
  private readonly auth = inject(AuthService);
  private readonly directConflictSync = inject(ProjectConflictDirectSyncService);
  /**
   * 结构化合并失败的 volatile 注册表（按 owner+project，绑定 fence/session/全量指纹）。
   * 从不写入 ConflictRecord，也不跨 owner 复用。
   */
  private readonly conflictFailures = new ConflictResolutionFailureRegistry({
    currentOwnerUserId: () => this.userSession.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
    sessionGeneration: () => this.userSession.getCurrentSessionGeneration(),
    authFence: () => this.auth.captureAuthIdentityFence(),
  });
  private readonly resumeStoredConflictHandoff = createStoredConflictHandoffResume({
    isSessionCurrent: context => this.isProjectSessionContextCurrent(context, 'resumeStoredConflictHandoff', 'stored-conflict'),
    getActionQueue: () => this.actionQueue,
    getRemainingConflict: projectId => this.conflictStorage.getConflict(projectId),
    getRetiredConflict: projectId => this.conflictStorage.getConflict(projectId, { includeResolved: true }),
    clearCompleted: input => this.conflictStorage.deleteCompletedProjectConflictLocalHandoff(input),
    getActiveConflict: () => this.syncCoordinator.conflictData(),
    clearActiveConflict: () => this.syncCoordinator.clearActiveConflict(),
    toast: this.toastService,
    logger: this.logger,
  });
  private readonly settleProjectConflictHandoff = createProjectConflictHandoffSettlement({
    isFenceCurrent: input => this.auth.currentUserId() === input.ownerUserId
      && this.auth.captureAuthIdentityFence() === input.authFence
      && this.userSession.isSessionContextCurrent(input.sessionGeneration, input.ownerUserId),
    getCurrentProjects: () => this.projectState.getProjectsWithCurrentData(),
    getPendingProjectActions: projectId => this.actionQueue.getPendingActionsForProject(projectId),
    persistProjects: (projects, ownerUserId) => this.projectData.saveOfflineSnapshotAndWait(projects, ownerUserId),
    publishProjects: (projects, ownerUserId, continuation) => this.projectState.updateProjects(
      () => projects,
      ownerUserId,
      continuation,
    ),
    reserveConflictLocalHandoff: input => this.conflictStorage.reserveProjectConflictLocalHandoff(input),
    transitionActionLocalHandoff: input => this.actionQueue.transitionLocalHandoffStrictlyForOwner(input),
    verifyConflictReservation: input => this.conflictStorage.verifyProjectConflictLocalHandoffReservation(input),
    advanceConflictLocalHandoff: input => this.conflictStorage.advanceProjectConflictLocalHandoff(input),
    clearCompletedConflict: input => this.conflictStorage.deleteCompletedProjectConflictLocalHandoff(input),
    removeCompletedAction: input => this.actionQueue.removeCompletedLocalHandoffStrictlyForOwner(input),
    settleResolvedDeadLetters: (input, isCurrent) => this.actionQueue.settleResolvedProjectDeadLetters(input, isCurrent),
    now: () => new Date().toISOString(),
  });
  isProjectSessionContextCurrent(
    context: ProjectSessionContext,
    stage: string,
    projectId: string
  ): boolean {
    const authCurrent = !context.authFence || (
      this.auth.currentUserId() === context.ownerUserId
      && this.auth.captureAuthIdentityFence() === context.authFence
    );
    if (authCurrent && this.userSession.isSessionContextCurrent(context.sessionGeneration, context.ownerUserId)) {
      return true;
    }
    this.logger.debug('忽略过期的项目操作结果', {
      stage,
      projectId,
      expectedOwnerUserId: context.ownerUserId,
      currentUserId: this.userSession.currentUserId(),
      sessionGeneration: context.sessionGeneration,
      currentGeneration: this.userSession.getCurrentSessionGeneration(),
    });
    return false;
  }
  private recordConflictFailure(
    options: ResolveConflictInternalOptions,
    context: RemoteAwareConflictContext,
    error: OperationError,
  ): void {
    const details = error.details;
    if (details?.['failureKind'] !== 'strict-connection-merge-blocked') return;
    this.conflictFailures.record({
      projectId: options.projectId,
      action: details['action'] === 'plan' ? 'plan' : 'merge',
      ownerUserId: context.sessionContext.ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
      sessionGeneration: context.sessionContext.sessionGeneration,
      authFence: context.sessionContext.authFence,
      conflictRecord: context.conflictRecord,
      message: error.message,
      issues: Array.isArray(details['issues']) ? details['issues'] as Array<Record<string, unknown>> : [],
      createdAt: new Date().toISOString(),
    });
  }

  getConflictResolutionFailure(projectId: string): ConflictResolutionFailureView | null {
    return this.conflictFailures.read(projectId);
  }

  /** 存储记录推进/被替换后，全量指纹不一致即视为过期。 */
  doesFailureMatchStoredConflict(
    failure: ConflictResolutionFailureView,
    storedConflict: ConflictRecord | null,
  ): boolean {
    return this.conflictFailures.matchesStoredConflict(failure, storedConflict);
  }


  private async settleStaleProjectCrudFailure(
    context: ProjectSessionContext,
    action: EnqueueParams,
    stage: string
  ): Promise<string | null> {
    if (!context.ownerUserId || context.ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return null;
    }
    try {
      const actionId = await this.actionQueue.enqueueForOwner(context.ownerUserId, action);
      if (!actionId) {
        this.logger.error('过期项目 CRUD 写回原 owner 队列未确认持久化', {
          stage,
          ownerUserId: context.ownerUserId,
          actionType: action.type,
          entityId: action.entityId,
        });
        return null;
      }
      this.logger.info('过期项目 CRUD 已写回原 owner 队列', {
        stage,
        ownerUserId: context.ownerUserId,
        actionType: action.type,
        entityId: action.entityId,
        actionId,
      });
      return actionId;
    } catch (error) {
      this.logger.error('过期项目 CRUD 写回原 owner 队列失败', {
        stage,
        ownerUserId: context.ownerUserId,
        actionType: action.type,
        entityId: action.entityId,
        error,
      });
    }
    return null;
  }
  private async clearResolvedConflictState(
    projectId: string,
    ownerUserId: string | null,
    activeConflict?: ProjectConflictSnapshot,
    conflictFingerprint?: ProjectConflictFingerprint,
    sessionContext?: ProjectSessionContext,
  ): Promise<boolean> {
    if (sessionContext && !this.canSettleConflictStateForOwner(sessionContext, projectId, 'resolveConflict:delete-conflict')) {
      return false;
    }
    let currentStoredConflict: ConflictRecord | null;
    try {
      currentStoredConflict = await this.conflictStorage.getConflict(projectId);
    } catch {
      // A read failure is ambiguous (absent vs. storage failure); keep the active conflict.
      return false;
    }
    if (sessionContext && !this.canSettleConflictStateForOwner(sessionContext, projectId, 'resolveConflict:after-get-conflict')) {
      return false;
    }
    // A fingerprint means the caller made a decision from a concrete stored
    // record. A missing read is ambiguous (storage failure vs. already absent),
    // so fail closed and retain the active conflict evidence.
    if (conflictFingerprint && !currentStoredConflict) return false;
    const canDeleteStoredConflict = !conflictFingerprint
      || (!!currentStoredConflict && doesStoredConflictMatchFingerprint(currentStoredConflict, conflictFingerprint));
    if (conflictFingerprint && !canDeleteStoredConflict) return false;
    if (currentStoredConflict && canDeleteStoredConflict) {
      let deleted = false;
      try {
        deleted = await this.conflictStorage.deleteConflict(projectId, ownerUserId, {
          expectedRecord: currentStoredConflict,
        });
      } catch {
        // Transaction abort/rejection must stay a failed cleanup, never a completed resolution.
        return false;
      }
      if (!deleted) return false;
      if (sessionContext && !this.canSettleConflictStateForOwner(sessionContext, projectId, 'resolveConflict:after-delete-conflict')) {
        return false;
      }
    }
    if (sessionContext && !this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:clear-active-conflict', projectId)) {
      return false;
    }
    const currentActiveConflict = this.syncCoordinator.conflictData();
    if (doesActiveConflictMatchSnapshot(currentActiveConflict, activeConflict)) {
      this.syncCoordinator.clearActiveConflict();
    }
    return true;
  }
  private canSettleConflictStateForOwner(
    sessionContext: ProjectSessionContext,
    projectId: string,
    stage: string,
  ): boolean {
    return this.isProjectSessionContextCurrent(sessionContext, stage, projectId)
      || canSettleStaleProjectLocally(sessionContext, this.userSession.currentUserId());
  }
  async resolveConflict(
    projectId: string,
    choice: 'local' | 'remote' | 'merge',
    options: { backgroundPersist?: boolean } = {}
  ): Promise<boolean> {
    return this.resolveConflictInternal({
      projectId,
      preservePendingTaskDeletes: choice !== 'remote',
      requiresRemoteProject: choice !== 'local',
      finalizeAsRemote: choice === 'remote',
      backgroundPersist: options.backgroundPersist ?? false,
      runResolution: (localProject, remoteProject) =>
        this.syncCoordinator.resolveConflict(projectId, choice, localProject, remoteProject),
    });
  }
  async resumeConflictResolution(projectId: string): Promise<boolean> {
    return this.resolveConflictInternal({
      projectId, preservePendingTaskDeletes: true, requiresRemoteProject: false,
      finalizeAsRemote: false, backgroundPersist: false, resumeOnly: true,
      runResolution: async () => { throw new Error('Resume must not create a replacement decision'); },
    });
  }
  async resolveConflictWithPlan(
    projectId: string,
    plan: ConflictResolutionPlan,
    options: { backgroundPersist?: boolean } = {}
  ): Promise<boolean> {
    return this.resolveConflictInternal({
      projectId,
      preservePendingTaskDeletes: true,
      requiresRemoteProject: true,
      finalizeAsRemote: false,
      backgroundPersist: options.backgroundPersist ?? false,
      filterPendingTaskDeletes: taskIds =>
        taskIds.filter(taskId => plan.taskChoices[taskId] !== 'remote'),
      runResolution: (localProject, remoteProject) =>
        this.syncCoordinator.resolveConflictWithPlan(projectId, plan, localProject, remoteProject),
    });
  }
  private async resolveConflictInternal(options: ResolveConflictInternalOptions): Promise<boolean> {
    const sessionContext = {
      ...createProjectSessionContext(
        this.userSession.currentUserId(), this.userSession.getCurrentSessionGeneration(),
      ),
      authFence: this.auth.captureAuthIdentityFence(),
    };
    // 新一轮解决尝试开始即作废旧失败；owner/fence/session 绑定由写入时重新捕获决定。
    this.conflictFailures.clear(options.projectId);
    const initialStoredConflict = await this.conflictStorage.getConflict(options.projectId);
    if (!this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:resume', options.projectId)) return false;
    if (initialStoredConflict?.localHandoff) {
      // 已有耐久决策时不能重算，也不能先 load remote（那会重写记录、改变
      // fingerprint 让旧 handoff 失效）；只能恢复原决策。
      const selection = options.finalizeAsRemote || options.resumeOnly
        ? readRemoteProjectSelection(initialStoredConflict) : null;
      if (!selection) {
        // 本地/合并决策不能被一次 remote 点击覆盖，也不能静默失败。
        return this.resumeStoredConflictHandoff(options.projectId, initialStoredConflict, sessionContext);
      }
      const owner = sessionContext.ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
      if (selection.ownerUserId !== owner) return false;
      const active = this.syncCoordinator.conflictData();
      const canClearActive = doesStoredConflictMatchFingerprint(
        initialStoredConflict, captureConflictFingerprint(null, active, selection.ownerUserId));
      const completed = await localBackupUiRestoreWriterQuiescence.runAsync(selection.ownerUserId, 'project-state',
        continuation => this.persistRemoteSelection(selection, sessionContext, continuation));
      if (completed && canClearActive && doesActiveConflictMatchSnapshot(this.syncCoordinator.conflictData(), active)) {
        this.syncCoordinator.clearActiveConflict();
      }
      return completed;
    }
    if (options.resumeOnly) return false;
    const context = await this.loadConflictResolutionContext(options, sessionContext, initialStoredConflict);
    if (!context) return false;
    const handoff = context.conflictRecord.localHandoff;
    if (handoff) {
      return this.resumeStoredConflictHandoff(options.projectId, context.conflictRecord, sessionContext);
    }
    const resolvedProject = await this.resolveAndApplyConflictProject(options, context);
    if (!resolvedProject) return false;
    const committed = await this.finalizeResolvedConflict(options, context, resolvedProject);
    if (committed) this.conflictFailures.clear(options.projectId, context.sessionContext.ownerUserId);
    return committed;
  }

  private async loadConflictResolutionContext(
    options: ResolveConflictInternalOptions,
    sessionContext: ProjectSessionContext,
    storedConflictHint?: ConflictRecord | null,
  ): Promise<RemoteAwareConflictContext | null> {
    const { projectId } = options;
    const activeConflict = this.syncCoordinator.conflictData();
    const storedConflict = storedConflictHint === undefined ? await this.conflictStorage.getConflict(projectId) : storedConflictHint;
    if (!this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:get-stored-conflict', projectId)) return null;
    const conflictData = activeConflict && activeConflict.projectId === projectId
      ? activeConflict
      : null;
    const pendingTaskDeleteIds = resolveEffectivePendingTaskDeleteIds(options, conflictData, storedConflict);
    const pendingTaskDeleteBaseUpdatedAtMap = resolveEffectivePendingTaskDeleteBaseUpdatedAtMap(
      conflictData,
      storedConflict,
      pendingTaskDeleteIds,
    );
    const localProject = this.projectState.getProjectWithCurrentData(projectId) ?? storedConflict?.localProject;
    if (!localProject) return null;

    const remoteOriginalConflict = options.finalizeAsRemote
      ? this.buildConflictRecord(projectId, sessionContext.ownerUserId, localProject, conflictData?.remote,
        pendingTaskDeleteIds, pendingTaskDeleteBaseUpdatedAtMap, storedConflict, conflictData)
      : undefined;
    const remoteProject = await this.resolveConflictRemoteProject(
      options, sessionContext, conflictData, storedConflict?.decisionGeneration !== undefined,
    );
    if (remoteProject === null) return null;

    const latestStoredConflict = await this.conflictStorage.getConflict(projectId);
    if (!this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:get-latest-conflict', projectId)) {
      return null;
    }
    const conflictFingerprint = captureConflictFingerprint(latestStoredConflict, conflictData, sessionContext.ownerUserId);
    const conflictRecord = this.buildConflictRecord(
      projectId, sessionContext.ownerUserId, localProject, remoteProject,
      pendingTaskDeleteIds, pendingTaskDeleteBaseUpdatedAtMap, latestStoredConflict, conflictData,
    );

    return {
      projectId,
      sessionContext,
      localProject,
      remoteProject,
      pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap,
      activeConflict,
      conflictFingerprint,
      conflictRecord,
      remoteOriginalConflict,
    };
  }

  private buildConflictRecord(
    projectId: string,
    ownerUserId: string | null,
    localProject: Project,
    remoteProject: Project | undefined,
    pendingTaskDeleteIds: string[],
    pendingTaskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined,
    storedConflict: ConflictRecord | null,
    activeConflict: ProjectConflictSnapshot,
  ): ConflictRecord {
    if (storedConflict) return { ...storedConflict, ownerUserId: ownerUserId ?? undefined };
    return {
      projectId, ownerUserId: ownerUserId ?? undefined, localProject, remoteProject,
      remoteSnapshotFresh: remoteProject !== undefined,
      conflictedAt: activeConflict?.conflictedAt ?? new Date().toISOString(),
      localVersion: localProject.version ?? 0, remoteVersion: remoteProject?.version,
      reason: 'version_mismatch', pendingTaskDeleteIds, pendingTaskDeleteBaseUpdatedAtMap,
      operationConflicts: activeConflict?.operationConflicts, acknowledged: false,
    };
  }

  private async resolveConflictRemoteProject(
    options: ResolveConflictInternalOptions,
    sessionContext: ProjectSessionContext,
    conflictData: ProjectConflictSnapshot,
    forceFreshRemote = false,
  ): Promise<Project | undefined | null> {
    const { projectId } = options;
    // 只有本轮 active 冲突携带的 remote 才能作为 baseUpdatedAt。持久化记录里的
    // remoteSnapshotFresh 只说明“捕获当时抓过远端”，重启后云端可能已变化，
    // 直接复用会让 remote/merge 基于过期版本，必须重新拉取。
    const activeRemote = conflictData?.remote as Project | undefined;
    // A superseded decision keeps the active signal for evidence/clear fencing,
    // but its old remote cannot be reused as the next decision baseline.
    const remoteProject = forceFreshRemote || conflictData?.remoteSnapshotFresh === false
      ? undefined : activeRemote;
    // Local choices also need the newest observed baseline when online. A
    // missing snapshot must not silently skip the pull and reuse an old write.
    // Keep local/offline decisions available if the pull itself is unavailable.
    const cloudOwner = sessionContext.ownerUserId
      && sessionContext.ownerUserId !== AUTH_CONFIG.LOCAL_MODE_USER_ID;
    if (!forceFreshRemote && (remoteProject || (!options.requiresRemoteProject && !cloudOwner))) {
      return remoteProject;
    }

    const loadedRemoteProject = await this.conflictCapture.loadRemoteProjectForResolution(projectId, sessionContext);
    if (!this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:load-remote-project', projectId)) {
      return null;
    }
    if (!loadedRemoteProject && !options.requiresRemoteProject && !forceFreshRemote) return undefined;
    if (!loadedRemoteProject) {
      this.toastService.error('冲突解决失败', '远端版本暂不可用，请稍后重试，或先保留本地版本');
      return null;
    }
    return loadedRemoteProject;
  }

  private async resolveAndApplyConflictProject(
    options: ResolveConflictInternalOptions,
    context: RemoteAwareConflictContext,
  ): Promise<Project | null> {
    const result = await options.runResolution(context.localProject, context.remoteProject);
    if (!this.isProjectSessionContextCurrent(context.sessionContext, 'resolveConflict:resolve', context.projectId)) {
      return null;
    }

    if (isFailure(result)) {
      this.recordConflictFailure(options, context, result.error);
      this.toastService.error('冲突解决失败', result.error.message);
      return null;
    }

    return this.applyPendingTaskDeletes(
      this.syncCoordinator.validateAndRebalance(result.value),
      context.pendingTaskDeleteIds,
    );
  }

  private finalizeResolvedConflict(
    options: ResolveConflictInternalOptions,
    context: RemoteAwareConflictContext,
    resolvedProject: Project,
  ): Promise<boolean> {
    const ownerUserId = context.sessionContext.ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    return localBackupUiRestoreWriterQuiescence.runAsync(
      ownerUserId,
      'project-state',
      continuation => this.finalizeResolvedConflictUnderWriter(
        options,
        context,
        resolvedProject,
        continuation,
      ),
    );
  }

  private async finalizeResolvedConflictUnderWriter(
    options: ResolveConflictInternalOptions,
    context: RemoteAwareConflictContext,
    resolvedProject: Project,
    continuation: LocalBackupUiRestoreWriterContinuation,
  ): Promise<boolean> {
    if (options.finalizeAsRemote) {
      const owner = context.sessionContext.ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
      const selection = createRemoteProjectSelection(owner, context.conflictRecord, resolvedProject, context.localProject, context.remoteOriginalConflict);
      const completed = await this.persistRemoteSelection(selection, context.sessionContext, continuation);
      if (completed && doesActiveConflictMatchSnapshot(this.syncCoordinator.conflictData(), context.activeConflict)) {
        this.syncCoordinator.clearActiveConflict();
      }
      return completed;
    }

    const userId = context.sessionContext.ownerUserId;
    if (!userId || userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      const persisted = await this.persistResolvedLocalProjectSnapshot(context.sessionContext, context.projectId, resolvedProject, {
        pendingSync: false,
      });
      if (!persisted || !this.isProjectSessionContextCurrent(
        context.sessionContext,
        'resolveConflict:after-local-snapshot',
        context.projectId,
      )) {
        return false;
      }
      this.finalizeResolvedProject(
        context.projectId,
        resolvedProject,
        { pendingSync: false },
        context.sessionContext.ownerUserId,
        undefined,
        continuation,
      );
      return this.clearResolvedConflictSaveState(this.toResolvedConflictSaveContext(context, resolvedProject, AUTH_CONFIG.LOCAL_MODE_USER_ID));
    }

    const saveContext = this.toResolvedConflictSaveContext(context, resolvedProject, userId);
    return this.persistResolvedConflictDurably(saveContext, options.backgroundPersist, continuation);
  }

  private async persistRemoteSelection(
    selection: RemoteProjectSelection,
    sessionContext: ProjectSessionContext,
    continuation: LocalBackupUiRestoreWriterContinuation,
  ): Promise<boolean> {
    const activeConflict = this.syncCoordinator.conflictData();
    const activeIsUnchanged = () => {
      const current = this.syncCoordinator.conflictData();
      return current === activeConflict || doesActiveConflictMatchSnapshot(current, activeConflict);
    };
    return settleRemoteProjectSelection(selection, {
      isCurrent: () => this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:settle-remote', selection.projectId)
        && activeIsUnchanged(),
      getCurrentProjects: () => this.projectState.getProjectsWithCurrentData(),
      hasPendingProjectActions: () => this.actionQueue.getPendingActionsForProject(selection.projectId).length > 0,
      supersedePendingProjectActions: () => {
        try {
          this.discardStaleProjectMutations(selection.projectId, selection.ownerUserId);
          const hasPendingAction = this.actionQueue.getPendingActionsForProject(selection.projectId).length > 0;
          const hasPendingRetry = typeof this.retryQueue.hasProjectRetryForOwner === 'function'
            && this.retryQueue.hasProjectRetryForOwner(selection.projectId, selection.ownerUserId);
          return !hasPendingAction && !hasPendingRetry;
        } catch {
          return false;
        }
      },
      getConflict: () => this.conflictStorage.getConflict(selection.projectId),
      persistRequirement: input => this.conflictStorage.persistProjectConflictLocalHandoffRequirement(input),
      reserve: input => this.conflictStorage.reserveProjectConflictLocalHandoff(input),
      verify: input => this.conflictStorage.verifyProjectConflictLocalHandoffReservation(input),
      advance: input => this.conflictStorage.advanceProjectConflictLocalHandoff(input),
      clearCompleted: input => this.conflictStorage.deleteCompletedProjectConflictLocalHandoff(input),
      persistProjects: (projects, owner) => this.projectData.saveOfflineSnapshotAndWait(projects, owner),
      publishProjects: (projects, owner) => this.projectState.updateProjects(() => projects, owner, continuation),
      settleDeadLetters: (input, isCurrent) => this.actionQueue.settleResolvedProjectDeadLetters(input, isCurrent),
    });
  }

  private toResolvedConflictSaveContext(
    context: RemoteAwareConflictContext,
    resolvedProject: Project,
    userId: string,
  ): ResolvedConflictSaveContext {
    return {
      projectId: context.projectId,
      userId,
      resolvedProject,
      remoteProject: context.remoteProject,
      pendingTaskDeleteIds: context.pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap: context.pendingTaskDeleteBaseUpdatedAtMap,
      sessionContext: context.sessionContext,
      activeConflict: context.activeConflict,
      conflictFingerprint: context.conflictFingerprint,
      conflictRecord: context.conflictRecord,
    };
  }

  private async persistResolvedConflictDurably(
    context: ResolvedConflictSaveContext,
    background: boolean,
    continuation?: LocalBackupUiRestoreWriterContinuation,
  ): Promise<boolean> {
    const { sessionContext } = context;
    if (!sessionContext.authFence
      || !this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:before-durable-sync', context.projectId)) {
      return false;
    }
    try {
      const result = await this.directConflictSync.executeDurably({
        resolvedProject: context.resolvedProject,
        remoteProject: context.remoteProject,
        ownerUserId: context.userId,
        sessionGeneration: sessionContext.sessionGeneration,
        authFence: sessionContext.authFence,
        conflictRecord: context.conflictRecord,
        taskIdsToDelete: context.pendingTaskDeleteIds,
        taskDeleteBaseUpdatedAtMap: context.pendingTaskDeleteBaseUpdatedAtMap ?? {},
        background,
      }, async (input, additionalFence) => {
        const settled = await this.settleProjectConflictHandoff(input, additionalFence, continuation);
        const remaining = settled === 'complete'
          ? await this.conflictStorage.getConflict(context.projectId, { requireCompleteRead: true }).catch(() => undefined) : undefined;
        if (settled === 'complete' && remaining === null && additionalFence()
          && this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:after-settlement', context.projectId)
          && doesActiveConflictMatchSnapshot(this.syncCoordinator.conflictData(), context.activeConflict)) {
          this.syncCoordinator.clearActiveConflict();
        }
        return settled;
      });
      if (!this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:after-durable-sync', context.projectId)) {
        return false;
      }
      this.reportDurableConflictSyncFailure(result.status);
      // Durable queue acceptance is not remote settlement. The settlement
      // controller already retired the exact stored record before 'complete'.
      // Clear only this captured active conflict, never a replacement conflict.
      if (result.status !== 'complete') return false;
      const remaining = await this.conflictStorage.getConflict(context.projectId, { requireCompleteRead: true }).catch(() => undefined);
      if (remaining !== null || !this.isProjectSessionContextCurrent(
        sessionContext, 'resolveConflict:after-retirement-readback', context.projectId)) return false;
      if (doesActiveConflictMatchSnapshot(this.syncCoordinator.conflictData(), context.activeConflict)) {
        this.syncCoordinator.clearActiveConflict();
      }
      return true;
    } catch (error) {
      this.logger.error('冲突解决 durable handoff 失败', { projectId: context.projectId, error });
      this.toastService.error(
        '本地保存失败',
        '冲突解决结果未能写入离线同步队列，请释放浏览器存储空间后重试',
      );
      return false;
    }
  }

  private reportDurableConflictSyncFailure(status: ProjectConflictDurableSyncResult['status']): void {
    if (status === 'contended') {
      this.toastService.warning('冲突决策待恢复', '已有决策已保留，本次新选择未提交。请重试恢复，无需清理存储。');
    } else if (status === 'storage-failed') {
      this.toastService.error('本地保存失败', '冲突解决结果未能写入离线同步队列，请释放浏览器存储空间后重试');
    } else if (status === 'review-required') {
      this.toastService.warning('远端已更新，请重新选择', '本次选择未覆盖并发更新；旧决策和双方数据已保留，请基于最新云端内容重新确认。');
    }
  }

  private async clearResolvedConflictSaveState(context: ResolvedConflictSaveContext): Promise<boolean> {
    const { projectId, sessionContext, activeConflict, conflictFingerprint } = context;
    return this.clearResolvedConflictState(
      projectId,
      sessionContext.ownerUserId,
      activeConflict,
      conflictFingerprint,
      sessionContext,
    );
  }

  private async persistResolvedLocalProjectSnapshot(
    sessionContext: ProjectSessionContext,
    projectId: string,
    project: Project,
    options: { version?: number; pendingSync: boolean },
  ): Promise<boolean> {
    if (!this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:before-local-snapshot', projectId)) {
      return false;
    }
    const currentProjects = this.projectState.getProjectsWithCurrentData();
    const hasExistingProject = currentProjects.some(current => current.id === projectId);
    const nextProjects = hasExistingProject
      ? currentProjects.map(current =>
        current.id === projectId
          ? mergeResolvedProjectState(current, project, options)
          : current
      )
      : [
        ...currentProjects,
        mergeResolvedProjectState(project, project, options),
      ];

    try {
      await this.projectData.saveOfflineSnapshotAndWait(
        nextProjects,
        sessionContext.ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
      );
      return this.isProjectSessionContextCurrent(sessionContext, 'resolveConflict:after-local-snapshot', projectId);
    } catch {
      this.toastService.error('本地保存失败', '离线快照未能写入，请释放浏览器存储空间后重试');
      return false;
    }
  }

  async captureConflictWithRemoteFallback(
    localProject: Project,
    remoteProject?: Project,
    fallbackRemoteProject?: Project,
    sessionContext?: ProjectSessionContext,
    pendingTaskDeleteIds?: string[],
    pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
  ): Promise<boolean> {
    return this.conflictCapture.captureConflictWithRemoteFallback(
      localProject,
      remoteProject,
      fallbackRemoteProject,
      sessionContext,
      pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap,
    );
  }

  private finalizeResolvedProject(
    projectId: string,
    project: Project,
    options: { version?: number; pendingSync: boolean },
    ownerUserId: string | null,
    preservedActionId?: string,
    continuation?: LocalBackupUiRestoreWriterContinuation,
  ): void {
    this.projectState.updateProjects(projects => {
      const hasExistingProject = projects.some(current => current.id === projectId);
      if (!hasExistingProject) {
        return [
          ...projects,
          mergeResolvedProjectState(project, project, options),
        ];
      }

      return projects.map(current =>
        current.id === projectId
          ? mergeResolvedProjectState(current, project, options)
          : current
      );
    }, ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID, continuation);
    this.projectData.saveOfflineSnapshot(
      this.projectState.getProjectsWithCurrentData(),
      ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
    );
    if (this.projectState.activeProjectId() === projectId) {
      this.undoService.clearHistory(projectId);
    }
    this.discardStaleProjectMutations(projectId, ownerUserId, preservedActionId);
    this.changeTracker.clearProjectFieldLocks(projectId);
    this.changeTracker.clearProjectChanges(projectId);
  }

  private finalizeResolvedProjectCurrentState(
    projectId: string,
    options: { pendingSync: boolean; clearProjectChanges?: boolean; version?: number },
    ownerUserId?: string | null,
    preservedActionId?: string,
  ): void {
    this.projectState.updateProjects(projects => projects.map(current =>
      current.id === projectId
        ? settleProjectSyncState(current, options)
        : current
    ), ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID);
    this.projectData.saveOfflineSnapshot(
      this.projectState.getProjectsWithCurrentData(),
      ownerUserId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
    );
    this.discardStaleProjectMutations(projectId, ownerUserId, preservedActionId);
    this.changeTracker.clearProjectFieldLocks(projectId);
    if (options.clearProjectChanges !== false) {
      this.changeTracker.clearProjectChanges(projectId);
    }
  }

  settleCurrentProjectSyncState(
    projectId: string,
    options: { pendingSync: boolean; version?: number },
  ): void {
    const ownerUserId = this.auth.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    this.projectState.updateProjects(projects => projects.map(current =>
      current.id === projectId
        ? settleProjectSyncState(current, options)
        : current
    ), ownerUserId);
    this.projectData.saveOfflineSnapshot(this.projectState.getProjectsWithCurrentData(), ownerUserId);
  }

  doesCurrentProjectMatchSnapshot(projectId: string, snapshot: Project): boolean {
    const currentProject = this.projectState.getProjectWithCurrentData(projectId);
    if (!currentProject) {
      return false;
    }

    const normalize = (project: Project): string => normalizeProjectForConflictComparison(
      project,
      candidate => this.syncCoordinator.validateAndRebalance(candidate),
    );

    return normalize(currentProject) === normalize(snapshot);
  }

  persistTerminalProjectState(projectId: string): void {
    this.finalizeResolvedProjectCurrentState(projectId, { pendingSync: false });
  }

  private applyPendingTaskDeletes(project: Project, pendingTaskDeleteIds: string[]): Project {
    return removePendingTaskDeletesFromProject(
      project,
      pendingTaskDeleteIds,
      candidate => this.syncCoordinator.validateAndRebalance(candidate),
    );
  }

  replayPendingTaskDeletes(
    project: Project,
    pendingTaskDeleteIds: string[],
    sessionContext: { ownerUserId: string | null; sessionGeneration: number },
    pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
  ): Promise<PendingTaskDeleteHandoffResult & { sessionStale: boolean }> {
    return replayPendingTaskDeletesForConflict(
      project, pendingTaskDeleteIds, sessionContext.ownerUserId, pendingTaskDeleteBaseUpdatedAtMap,
      {
        isSessionCurrent: (stage, projectId) =>
          this.isProjectSessionContextCurrent(sessionContext, stage, projectId),
        deleteTask: (taskId, projectId, targetOwner, skip, base, operationId) =>
          this.taskSyncOps.deleteTask(taskId, projectId, targetOwner, skip, base, operationId),
        handoffRemaining: (targetProject, taskIds, baseMap) =>
          this.handoffPendingTaskDeletes(sessionContext, targetProject, taskIds, baseMap),
        warn: (message, context) => this.logger.warn(message, context),
      },
    );
  }

  private async handoffPendingTaskDeletes(
    sessionContext: { ownerUserId: string | null; sessionGeneration: number },
    project: Project,
    pendingTaskDeleteIds: string[],
    pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
  ): Promise<PendingTaskDeleteHandoffResult> {
    if (pendingTaskDeleteIds.length === 0) return { ok: true };
    const actionId = await this.settleStaleProjectCrudFailure(
      sessionContext,
      {
        type: 'update', entityType: 'project', entityId: project.id,
        payload: {
          project, sourceUserId: sessionContext.ownerUserId ?? undefined,
          taskIdsToDelete: pendingTaskDeleteIds,
          taskDeleteBaseUpdatedAtMap: pickTaskDeleteBaseUpdatedAtMap(
            pendingTaskDeleteBaseUpdatedAtMap, pendingTaskDeleteIds,
          ),
        },
      },
      'resolveConflict:replayPendingTaskDeletes',
    );
    return actionId ? { ok: true, actionId } : { ok: false };
  }

  discardStaleProjectMutations(
    projectId: string,
    ownerUserId?: string | null,
    preservedActionId?: string,
  ): void {
    const discardedCount = this.actionQueue.discardActions(action =>
      action.id !== preservedActionId && isProjectMutationForProject(action, projectId)
    );
    if (discardedCount > 0) {
      this.actionQueue.invalidateProjectMutationView(projectId, ownerUserId);
    }
    if (ownerUserId) {
      this.retryQueue.removeByProjectIdForOwner(projectId, ownerUserId);
      return;
    }
    this.retryQueue.removeByProjectId(projectId);
  }
}
