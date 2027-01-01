import { saveConflictWithNotification } from './project-conflict-notification.helpers';
import { AuthService } from './auth.service';
import { ToastService } from './toast.service';
import { AUTH_CONFIG } from '../config/auth.config';
import { Injectable, inject } from '@angular/core';
import { Subject } from 'rxjs';
import { Project } from '../models';
import { ProjectDataService, SyncStateService, type SyncConflictData } from '../core-bridge';
import { ConflictResolutionService } from './conflict-resolution.service';
import { ConflictStorageService, createProjectConflictRecordFingerprint } from './conflict-storage.service';
import { compareLwwTimestamp } from '../utils/timestamp-order';
import type { ProjectResyncResult } from './project-sync-operations.service';
import { type ConflictResolutionPlan } from './conflict-resolution.types';
import { LoggerService } from './logger.service';
import { Result, OperationError } from '../utils/result';
import { buildConflictSnapshotSignature, captureLocalProjectRefreshState } from './sync-coordinator-signatures';
import type { TaskDeleteBaseUpdatedAtMap } from './action-queue.types';
import type { ConflictRecord, OperationConflictRecord } from './conflict-storage.helpers';
import type { TaskTombstones } from './conflict-resolution-merge.helpers';

/**
 * 冲突事件数据
 * 用于发布-订阅模式的冲突通知
 */
export interface ConflictEvent {
  localProject: Project;
  remoteProject: Project;
  projectId: string;
  /** remoteProject 是否为本轮冲突新鲜获取；缺省为未确认。 */
  remoteSnapshotFresh?: boolean;
  pendingTaskDeleteIds?: string[];
  pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
  operationConflicts?: OperationConflictRecord[];
}

@Injectable({ providedIn: 'root' })
export class SyncCoordinatorConflictService {
  private readonly logger = inject(LoggerService).category('SyncCoordinatorConflict');
  private readonly conflictStorage = inject(ConflictStorageService);
  private readonly conflictService = inject(ConflictResolutionService);
  private readonly syncStateService = inject(SyncStateService);
  private readonly projectData = inject(ProjectDataService);
  private readonly toast = inject(ToastService, { optional: true });
  private readonly auth = inject(AuthService, { optional: true });

  private readonly conflict$ = new Subject<ConflictEvent>();
  readonly onConflict$ = this.conflict$.asObservable();

  /** Publish an already-persisted replacement to the currently open conflict UI.
   * Persistence is intentionally owned by the caller; this method only updates
   * the in-memory state and event stream so a stale modal cannot keep old data. */
  publishPersistedConflict(conflictData: SyncConflictData): void {
    this.syncStateService.setConflict(conflictData);
    this.conflict$.next({
      localProject: conflictData.local,
      remoteProject: conflictData.remote,
      projectId: conflictData.projectId,
      remoteSnapshotFresh: conflictData.remoteSnapshotFresh,
      pendingTaskDeleteIds: conflictData.pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap: conflictData.pendingTaskDeleteBaseUpdatedAtMap,
      operationConflicts: conflictData.operationConflicts,
    });
  }

  async saveConflictSilently(
    localProject: Project,
    remoteProject: Project | undefined,
    conflictedFields: string[],
    ownerUserId?: string | null,
    pendingTaskDeleteIds?: string[],
    pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    conflictedAt?: string,
    isCurrent?: () => boolean,
  ): Promise<boolean> {
    const owner = ownerUserId ?? this.auth?.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const current = this.createConflictFence(owner, isCurrent);
    if (!current()) return false;
    const saved = await saveConflictWithNotification({
      projectId: localProject.id,
      localProject,
      remoteProject,
      ownerUserId: owner,
      remoteSnapshotFresh: !!remoteProject,
      conflictedAt: conflictedAt ?? new Date().toISOString(),
      localVersion: localProject.version ?? 0,
      remoteVersion: remoteProject?.version ?? 0,
      reason: 'version_mismatch',
      conflictedFields,
      pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap,
      acknowledged: false,
    }, this.conflictStorage, this.toast ? (title, message) => this.toast!.warning(title, message) : undefined, current);
    return saved && current();
  }

  private createConflictFence(ownerUserId: string, isCurrent?: () => boolean): () => boolean {
    const authFence = this.auth?.captureAuthIdentityFence?.();
    return () => isCurrent?.() !== false && (!this.auth || (
      (this.auth.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID) === ownerUserId
      && this.auth.captureAuthIdentityFence?.() === authFence
    ));
  }

  async publishConflict(
    localProject: Project,
    remoteProject: Project,
    ownerUserId?: string | null,
    pendingTaskDeleteIds?: string[],
    pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    isCurrent?: () => boolean,
  ): Promise<boolean> {
    isCurrent = this.createConflictFence(ownerUserId ?? this.auth?.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID, isCurrent);
    if (!isCurrent()) return false;
    const activeConflict = this.syncStateService.syncState().conflictData;
    if (this.isDuplicateActiveConflict(
      activeConflict, localProject, remoteProject, pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap,
    )) {
      try {
        const saved = await this.saveConflictSilently(
          localProject, remoteProject, [], ownerUserId, pendingTaskDeleteIds,
          pendingTaskDeleteBaseUpdatedAtMap, activeConflict?.conflictedAt, isCurrent,
        );
        if (!saved || isCurrent?.() === false) return false;
      } catch (error) {
        this.logger.warn('保存重复冲突隔离区记录失败', { error, projectId: localProject.id });
        return false;
      }
      this.logger.debug('跳过重复冲突发布', { projectId: localProject.id });
      return true;
    }
    return this.publishNewConflict(
      localProject, remoteProject, ownerUserId, pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap, isCurrent,
    );
  }

  private async publishNewConflict(
    localProject: Project,
    remoteProject: Project,
    ownerUserId: string | null | undefined,
    pendingTaskDeleteIds: string[] | undefined,
    pendingTaskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined,
    isCurrent?: () => boolean,
  ): Promise<boolean> {
    if (isCurrent?.() === false) return false;
    const conflictedAt = new Date().toISOString();
    let saved = false;
    try {
      saved = await this.saveConflictSilently(
        localProject, remoteProject, [], ownerUserId, pendingTaskDeleteIds,
        pendingTaskDeleteBaseUpdatedAtMap, conflictedAt, isCurrent,
      );
    } catch (error) {
      this.logger.warn('保存冲突隔离区记录失败', { error, projectId: localProject.id });
    }
    if (isCurrent?.() === false) return false;
    if (!saved) {
      this.logger.warn('冲突隔离区记录未持久化，跳过 active conflict 发布以避免刷新后丢失双方数据', {
        projectId: localProject.id,
      });
      return false;
    }
    const conflictData: SyncConflictData = {
      local: localProject, remote: remoteProject, projectId: localProject.id,
      remoteSnapshotFresh: true, conflictedAt,
      pendingTaskDeleteIds, pendingTaskDeleteBaseUpdatedAtMap,
    };
    this.syncStateService.setConflict(conflictData);
    this.conflict$.next({
      localProject, remoteProject, projectId: localProject.id, remoteSnapshotFresh: true,
      pendingTaskDeleteIds, pendingTaskDeleteBaseUpdatedAtMap,
    });
    return true;
  }

  /** An inactive conflict card must never dispatch a save or replace the active workspace. */
  async refreshConflictSnapshot(
    projectId: string, fingerprint: string, signal: AbortSignal,
  ): Promise<ProjectResyncResult> {
    const owner = this.auth?.currentUserId();
    const unavailable = { success: false, message: '云端状态未能确认，原冲突记录已保留；请稍后重试' };
    if (!owner || owner === AUTH_CONFIG.LOCAL_MODE_USER_ID || !fingerprint || signal.aborted) return unavailable;
    const isCurrent = this.createConflictFence(owner, () => !signal.aborted);
    const prior = await this.conflictStorage.getConflict(projectId, { requireCompleteRead: true });
    if (!isCurrent() || !prior || !this.cardMatches(prior, projectId, owner, fingerprint)) return unavailable;

    // Bypass the normal request cache; a graph moving between full reads is not a decision baseline.
    const first = await this.projectData.loadFullProjectFresh(projectId, owner);
    if (!isCurrent() || !first || first.id !== projectId || !this.isUsableCardSnapshot(first)) return unavailable;
    const signature = captureLocalProjectRefreshState(first).signature;
    const remote = await this.projectData.loadFullProjectFresh(projectId, owner);
    if (!isCurrent() || !remote || !this.matchesStableRead(prior, remote, signature)) return unavailable;

    const saved = await this.conflictStorage.refreshConflictRemoteSnapshot(prior, remote, isCurrent);
    if (!saved || !isCurrent()) return unavailable;
    const active = this.syncStateService.syncState().conflictData;
    if (active?.projectId === projectId && active.conflictedAt === prior.conflictedAt) {
      this.syncStateService.setConflict({ ...active, remote, remoteSnapshotFresh: true });
    }
    return { success: true, message: '已重新读取云端，原始记录已保留，请核对差异', conflictDetected: true };
  }

  private cardMatches(prior: ConflictRecord, projectId: string, owner: string, fingerprint: string): boolean {
    return prior.ownerUserId === owner && prior.projectId === projectId && prior.localProject.id === projectId
      && !prior.localHandoff && !prior.acknowledged && createProjectConflictRecordFingerprint(prior) === fingerprint;
  }

  private matchesStableRead(prior: ConflictRecord, remote: Project, signature: string): boolean {
    if (!this.isUsableCardSnapshot(remote) || signature !== captureLocalProjectRefreshState(remote).signature) return false;
    if ((remote.version ?? 0) < (prior.remoteVersion ?? prior.remoteProject?.version ?? 0)) return false;
    const baseline = prior.remoteProject?.updatedAt;
    return !baseline || compareLwwTimestamp(remote.updatedAt, baseline) >= 0;
  }

  private isUsableCardSnapshot(project: Project): boolean {
    if (!Array.isArray(project.tasks) || !Array.isArray(project.connections) || project.deletedAt
      || !Number.isSafeInteger(project.version) || !Number.isFinite(Date.parse(project.updatedAt ?? ''))) return false;
    return project.tasks.every(task => !!task?.id && typeof task.content === 'string')
      && project.connections.every(connection => !!connection?.id)
      && new Set(project.tasks.map(task => task.id)).size === project.tasks.length
      && new Set(project.connections.map(connection => connection.id)).size === project.connections.length;
  }

  async tryReloadConflictData(
    userId: string,
    _findProject: (id: string) => Project | undefined,
  ): Promise<Project | undefined> {
    const state = this.syncStateService.syncState();
    if (!state.hasConflict || !state.conflictData) return undefined;
    const project = await this.projectData.loadFullProject(state.conflictData.projectId, userId);
    return project ?? undefined;
  }

  async restorePersistedConflictState(): Promise<boolean> {
    const state = this.syncStateService.syncState();
    if (state.hasConflict && state.conflictData) {
      return false;
    }

    try {
      const conflicts = await this.conflictStorage.getAllConflicts();
      const restorableConflict = conflicts.find(conflict =>
        conflict.remoteSnapshotFresh === true && !!conflict.remoteProject
      );
      if (!restorableConflict?.remoteProject) {
        return false;
      }

      this.syncStateService.setConflict({
        local: restorableConflict.localProject,
        remote: restorableConflict.remoteProject,
        projectId: restorableConflict.projectId,
        // 持久化记录里的 remote 只是捕获当时的基线；恢复时没有重新拉取，
        // 因此不能宣称“本轮新鲜”，否则系统建议会基于过期云端快照。
        remoteSnapshotFresh: false,
        conflictedAt: restorableConflict.conflictedAt,
        pendingTaskDeleteIds: restorableConflict.pendingTaskDeleteIds,
        pendingTaskDeleteBaseUpdatedAtMap: restorableConflict.pendingTaskDeleteBaseUpdatedAtMap,
        operationConflicts: restorableConflict.operationConflicts,
      });
      this.conflict$.next({
        localProject: restorableConflict.localProject,
        remoteProject: restorableConflict.remoteProject,
        projectId: restorableConflict.projectId,
        remoteSnapshotFresh: false,
        pendingTaskDeleteIds: restorableConflict.pendingTaskDeleteIds,
        pendingTaskDeleteBaseUpdatedAtMap: restorableConflict.pendingTaskDeleteBaseUpdatedAtMap,
        operationConflicts: restorableConflict.operationConflicts,
      });
      this.logger.info('已从冲突隔离区恢复待解决冲突状态', {
        projectId: restorableConflict.projectId,
      });
      return true;
    } catch (error) {
      this.logger.warn('恢复冲突隔离区状态失败', { error });
      return false;
    }
  }

  resolveConflict(
    projectId: string,
    choice: 'local' | 'remote' | 'merge',
    localProject: Project,
    remoteProject: Project | undefined,
  ): Promise<Result<Project, OperationError>> {
    return this.conflictService.resolveConflict(projectId, choice, localProject, remoteProject);
  }

  resolveConflictWithPlan(
    projectId: string,
    plan: ConflictResolutionPlan,
    localProject: Project,
    remoteProject: Project | undefined,
  ): Promise<Result<Project, OperationError>> {
    return this.conflictService.resolveConflictWithPlan(projectId, plan, localProject, remoteProject);
  }

  async captureConflict(
    localProject: Project,
    remoteProject?: Project,
    ownerUserId?: string | null,
    pendingTaskDeleteIds?: string[],
    pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
    isCurrent?: () => boolean,
  ): Promise<boolean> {
    if (isCurrent?.() === false) return false;
    if (remoteProject) {
      return this.publishConflict(
        localProject, remoteProject, ownerUserId, pendingTaskDeleteIds,
        pendingTaskDeleteBaseUpdatedAtMap, isCurrent,
      );
    }
    const saved = await this.saveConflictSilently(
      localProject, undefined, [], ownerUserId, pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap, undefined, isCurrent,
    );
    return saved && isCurrent?.() !== false;
  }

  async clearActiveConflict(): Promise<void> {
    const activeConflict = this.syncStateService.syncState().conflictData;
    this.syncStateService.clearConflict();
    if (!activeConflict) return;
    const getConflict = this.conflictStorage.getConflict;
    if (typeof getConflict !== 'function') return;
    let remaining: unknown;
    try {
      remaining = await getConflict.call(
        this.conflictStorage,
        activeConflict.projectId,
        { requireCompleteRead: true },
      );
    } catch {
      return;
    }
    if (remaining !== null) return;
    const current = this.syncStateService.syncState();
    if (current.hasConflict || current.conflictData) return;
    this.syncStateService.clearCapturedConflictSyncError?.({
      projectId: activeConflict.projectId,
      ...(activeConflict.conflictedAt === undefined ? {} : { conflictedAt: activeConflict.conflictedAt }),
    });
  }

  smartMerge(localProject: Project, remoteProject: Project, tombstoneIds: TaskTombstones) {
    return this.conflictService.smartMerge(localProject, remoteProject, tombstoneIds);
  }

  destroy(): void {
    this.conflict$.complete();
  }

  private isDuplicateActiveConflict(
    activeConflict: SyncConflictData | null,
    localProject: Project,
    remoteProject: Project,
    pendingTaskDeleteIds?: string[],
    pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
  ): boolean {
    if (!activeConflict || activeConflict.projectId !== localProject.id) {
      return false;
    }

    return buildConflictSnapshotSignature(
      activeConflict.local,
      activeConflict.remote,
      activeConflict.pendingTaskDeleteIds,
      activeConflict.pendingTaskDeleteBaseUpdatedAtMap,
    ) === buildConflictSnapshotSignature(
      localProject,
      remoteProject,
      pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap,
    );
  }
}
