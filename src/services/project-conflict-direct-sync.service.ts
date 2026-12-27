import { Injectable, Injector, inject } from '@angular/core';
import type { Project } from '../models';
import { ProjectDataService, SyncStateService } from '../core-bridge';
import { ActionQueueService } from './action-queue.service';
import {
  ConflictHandoffContendedError,
  type LocalHandoffIdentity,
  type LocalHandoffQueueMutationResult,
} from './action-queue-held-action.controller';
import type { ProjectPayload, QueuedAction } from './action-queue.types';
import { AuthService } from './auth.service';
import {
  ConflictStorageService,
  createProjectConflictRecordFingerprint,
  type ConflictRecord,
} from './conflict-storage.service';
import {
  createProjectConnectionUpsertOperationId,
  createProjectTaskDeleteBatchOperationId,
  createProjectTaskUpsertOperationId,
} from './project-operation-child-operation-id';
import { SyncRpcClientService, type SyncRpcResult } from './sync-rpc-client.service';
import { SyncWriterLeaseService, type LeaseHandle } from './sync-writer-lease.service';
import { SyncCoordinatorConflictService } from './sync-coordinator-conflicts.service';
import { UserSessionService } from './user-session.service';
import { LoggerService } from './logger.service';
import { createDerivedSyncOperationId } from '../utils/sync-operation-id';
import { toDeferredConflictSnapshot } from './conflict-storage-evidence.helpers';
import { isWholeProjectWriteFenced, resolveStructuralQueueWriteGate } from './structural-queue-write-gate';
import {
  areProjectConflictDigestsEquivalent,
} from './conflict-storage.helpers';
import {
  createProjectConflictHandoffPayloadDigest,
  createProjectConflictHandoffReservationId,
  isCanonicalProjectConflictHandoffAction,
  type ProjectConflictRetrySettlementInput,
  type ProjectConflictRetrySettlementResult,
} from './project-operation-conflict-retry-settlement.controller';

export interface ProjectConflictDirectSyncRequest {
  resolvedProject: Project;
  remoteProject?: Project;
  ownerUserId: string;
  sessionGeneration: number;
  authFence: string;
  operationId: string;
  taskIdsToDelete: string[];
  taskDeleteBaseUpdatedAtMap: Record<string, string | null | undefined>;
  abortSignal: AbortSignal;
}

export interface ProjectConflictActivatedHandoffRequest {
  action: QueuedAction;
  ownerUserId: string;
  sessionGeneration: number;
  authFence: string;
  abortSignal?: AbortSignal;
}

export type ProjectConflictDirectSyncResult =
  | { status: 'applied'; confirmedProject?: Project }
  | { status: 'aborted' }
  | { status: 'fence-pending' }
  | { status: 'conflict'; result: SyncRpcResult }
  | { status: 'partial'; skippedIds: string[] }
  | { status: 'review-required'; reason?: 'remote-tombstone' | 'stale-decision' | 'archive-pending' };

export interface ProjectConflictDurableSyncRequest {
  resolvedProject: Project;
  remoteProject?: Project;
  ownerUserId: string;
  sessionGeneration: number;
  authFence: string;
  conflictRecord: ConflictRecord;
  taskIdsToDelete: string[];
  taskDeleteBaseUpdatedAtMap: Record<string, string | null | undefined>;
  background: boolean;
}

export type ProjectConflictDurableSyncResult =
  | { status: 'complete' | 'queued' | 'deferred' | 'stale' | 'storage-failed' | 'contended' | 'review-required'; reason?: 'remote-tombstone' | 'stale-decision' };

type SettleProjectConflictHandoff = (
  input: ProjectConflictRetrySettlementInput,
  additionalFence: () => boolean,
) => Promise<ProjectConflictRetrySettlementResult>;

interface PreparedDurableHandoff extends ProjectConflictRetrySettlementInput {
  conflictRecord: ConflictRecord;
  remoteProject?: Project;
  taskIdsToDelete: string[];
  taskDeleteBaseUpdatedAtMap: Record<string, string | null | undefined>;
}

@Injectable({ providedIn: 'root' })
export class ProjectConflictDirectSyncService {
  private readonly syncRpcClient = inject(SyncRpcClientService);
  private readonly projectData = inject(ProjectDataService, { optional: true });
  private readonly actionQueue = inject(ActionQueueService);
  private readonly auth = inject(AuthService);
  private readonly conflictStorage = inject(ConflictStorageService);
  private readonly userSession = inject(UserSessionService);
  private readonly syncState = inject(SyncStateService, { optional: true });
  private readonly injector = inject(Injector);
  private readonly writerLease = inject(SyncWriterLeaseService);
  private readonly logger = inject(LoggerService, { optional: true })?.category('ProjectConflictDirectSync')
    ?? { warn: (_message: string, _context?: unknown): void => undefined };

  async executeDurably(
    input: ProjectConflictDurableSyncRequest,
    settle: SettleProjectConflictHandoff,
  ): Promise<ProjectConflictDurableSyncResult> {
    const conflictRecord = { ...input.conflictRecord, ownerUserId: input.ownerUserId };
    const conflictFingerprint = createProjectConflictRecordFingerprint(conflictRecord);
    const remoteProject = input.remoteProject ? structuredClone(input.remoteProject) : null;
    const payload: ProjectPayload = {
      project: input.resolvedProject,
      sourceUserId: input.ownerUserId,
      taskIdsToDelete: input.taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap: input.taskDeleteBaseUpdatedAtMap,
      conflictHandoff: { conflictRecord, remoteProject },
    };
    const payloadDigest = createProjectConflictHandoffPayloadDigest(payload);
    const handoffOperationId = createDerivedSyncOperationId(
      `${input.ownerUserId}:${input.resolvedProject.id}`,
      `project-conflict-handoff:${conflictFingerprint}`,
    );
    let receipt;
    try {
      receipt = await this.actionQueue.enqueueHeldDurablyForOwner(
        input.ownerUserId,
        {
          type: 'update', entityType: 'project', entityId: input.resolvedProject.id,
          operationId: handoffOperationId,
          payload,
        },
        { projectId: input.resolvedProject.id, payloadDigest, conflictFingerprint },
      );
    } catch (error) {
      if (error instanceof ConflictHandoffContendedError) return { status: 'contended' };
      throw error;
    }
    if (!receipt) {
      const getConflict = this.conflictStorage.getConflict;
      if (typeof getConflict === 'function') {
        const current = await getConflict.call(this.conflictStorage, input.resolvedProject.id).catch(() => null);
        if (current?.localHandoff
          && areProjectConflictDigestsEquivalent(current.localHandoff.conflictFingerprint, conflictFingerprint)
          && current.localHandoff.state !== 'complete') {
          return { status: 'deferred' };
        }
      }
      return { status: 'storage-failed' };
    }
    if (!this.isFenceCurrent(input)) return { status: 'stale' };

    const reservationId = createProjectConflictHandoffReservationId(
      receipt.operationId, payloadDigest, conflictFingerprint,
    );
    const prepared: PreparedDurableHandoff = {
      ownerUserId: input.ownerUserId,
      sessionGeneration: input.sessionGeneration,
      authFence: input.authFence,
      projectId: input.resolvedProject.id,
      actionId: receipt.actionId,
      operationId: receipt.operationId,
      payloadDigest,
      conflictFingerprint,
      reservationId,
      conflictRecord,
      resolvedProject: input.resolvedProject,
      remoteProject: remoteProject ?? undefined,
      taskIdsToDelete: input.taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap: input.taskDeleteBaseUpdatedAtMap,
    };
    const required = await this.conflictStorage.persistProjectConflictLocalHandoffRequirement({
      ...this.identity(prepared),
      conflictRecord,
    });
    if (!this.isFenceCurrent(input)) return { status: 'stale' };
    if (required.status !== 'committed') return { status: 'deferred' };

    const continuation = this.runPreparedHandoff(prepared, settle);
    if (!input.background) return continuation;
    void continuation.catch(() => undefined);
    await Promise.resolve();
    return { status: 'queued' };
  }

  private async runPreparedHandoff(
    input: PreparedDurableHandoff,
    settle: SettleProjectConflictHandoff,
  ): Promise<ProjectConflictDurableSyncResult> {
    let lease: LeaseHandle | null = null;
    let processActivatedAction = false;
    try {
      try {
        lease = await this.writerLease.requestLease({
          userId: input.ownerUserId,
          projectId: input.projectId,
        });
      } catch {
        return await this.deferPreparedHandoff(input);
      }
      if (!this.isFenceCurrent(input, lease)) return { status: 'stale' };
      if (lease.mode === 'memory-only' || !lease.signal) {
        processActivatedAction = await this.prepareAndActivateHandoff(input, lease);
        if (!this.isFenceCurrent(input, lease)) return { status: 'stale' };
        return { status: 'deferred' };
      }

      let result: ProjectConflictDirectSyncResult;
      try {
        result = await this.execute({
          resolvedProject: input.resolvedProject,
          remoteProject: input.remoteProject,
          ownerUserId: input.ownerUserId,
          sessionGeneration: input.sessionGeneration,
          authFence: input.authFence,
          operationId: input.operationId,
          taskIdsToDelete: input.taskIdsToDelete,
          taskDeleteBaseUpdatedAtMap: input.taskDeleteBaseUpdatedAtMap,
          abortSignal: lease.signal,
        });
      } catch {
        if (!this.isFenceCurrent(input, lease)) return { status: 'stale' };
        processActivatedAction = await this.prepareAndActivateHandoff(input, lease);
        if (!this.isFenceCurrent(input, lease)) return { status: 'stale' };
        return { status: 'deferred' };
      }
      if (!this.isFenceCurrent(input, lease)) return { status: 'stale' };
      if (result.status === 'conflict' && isRemoteTombstoneConflictResult(result.result)) {
        return { status: 'review-required', reason: 'remote-tombstone' };
      }
      if (result.status === 'conflict' && isStaleConflictResult(result.result)) {
        const refreshed = await this.refreshStaleDecision(
          input,
          result.result.reason ?? 'stale_payload',
          result.result.remoteUpdatedAt,
          () => this.isFenceCurrent(input, lease),
        );
        if (!this.isFenceCurrent(input, lease)) return { status: 'stale' };
        return refreshed ? { status: 'review-required', reason: 'stale-decision' } : { status: 'deferred' };
      }
      if (result.status !== 'applied') {
        processActivatedAction = await this.prepareAndActivateHandoff(input, lease);
        if (!this.isFenceCurrent(input, lease)) return { status: 'stale' };
        return { status: 'deferred' };
      }

      const settled = await settle({ ...input,
        resolvedProject: result.confirmedProject ?? input.resolvedProject,
      }, () => this.isFenceCurrent(input, lease));
      if (!this.isFenceCurrent(input, lease)) return { status: 'stale' };
      if (settled === 'retry') {
        processActivatedAction = await this.prepareAndActivateHandoff(input, lease);
        if (!this.isFenceCurrent(input, lease)) return { status: 'stale' };
        return { status: 'deferred' };
      }
      return { status: settled === 'complete' ? 'complete' : 'stale' };
    } finally {
      if (lease) {
        try { await lease.release(); } catch { /* Durable evidence remains retryable. */ }
      }
      if (processActivatedAction && this.isFenceCurrent(input)) {
        void this.actionQueue.processQueue();
      }
    }
  }

  private async supersedeStaleDecision(
    input: PreparedDurableHandoff,
    reason: string,
    isCurrent: () => boolean = () => this.isFenceCurrent(input),
  ): Promise<boolean> {
    if (!isCurrent()) return false;
    if (typeof this.conflictStorage.getConflict !== 'function') return false;
    const stored = await this.conflictStorage.getConflict(input.projectId).catch(() => null);
    if (!isCurrent() || !stored) return false;
    if (!stored.localHandoff) {
      const retired = stored.retiredLocalHandoffs?.some(receipt =>
        receipt.ownerUserId === input.ownerUserId
        && receipt.projectId === input.projectId
        && receipt.actionId === input.actionId
        && receipt.operationId === input.operationId
        && areProjectConflictDigestsEquivalent(receipt.payloadDigest, input.payloadDigest)
        && areProjectConflictDigestsEquivalent(receipt.conflictFingerprint, input.conflictFingerprint)
        && receipt.reservationId === input.reservationId,
      );
      if (!retired) return false;
      try {
        return await this.archiveSupersededAction(input, reason, isCurrent);
      } catch (error) {
        this.logger.warn('已退休冲突凭据待恢复归档', {
          projectId: input.projectId, actionId: input.actionId, reason, error,
        });
        return false;
      }
    }
    const handoff = stored.localHandoff;
    if (handoff.ownerUserId !== input.ownerUserId
      || handoff.projectId !== input.projectId
      || handoff.actionId !== input.actionId
      || handoff.operationId !== input.operationId
      || !areProjectConflictDigestsEquivalent(handoff.payloadDigest, input.payloadDigest)
      || !areProjectConflictDigestsEquivalent(handoff.conflictFingerprint, input.conflictFingerprint)
      || (handoff.state !== 'required' && handoff.reservationId !== input.reservationId)) return false;
    const decisionGeneration = createDerivedSyncOperationId(
      input.operationId,
      `stale-decision:${reason}:${handoff.conflictFingerprint}`,
    );
    const released = await this.conflictStorage.supersedeStaleProjectConflictLocalHandoff?.({
      ownerUserId: input.ownerUserId,
      projectId: input.projectId,
      actionId: input.actionId,
      operationId: input.operationId,
      payloadDigest: input.payloadDigest,
      conflictFingerprint: input.conflictFingerprint,
      reservationId: input.reservationId,
      decisionGeneration,
      supersededAt: new Date().toISOString(),
      reason,
    });
    if (!isCurrent() || released?.status !== 'committed') return false;
    try {
      if (!await this.archiveSupersededAction(input, reason, isCurrent)) return false;
    } catch (error) {
      // Never report a committed replacement while the original payload has not
      // been durably archived. The caller will defer and recover via the retired
      // receipt without deleting or replaying the old action.
      this.logger.warn('远端基线拒绝后，旧冲突动作归档异常', {
        projectId: input.projectId, actionId: input.actionId, reason, error,
      });
      return false;
    }
    return true;
  }

  /**
   * A stale conflict decision is not a terminal failure. Re-read the owner-scoped
   * remote project, retire the old decision, and publish a fresh conflict record
   * so the user's choice can be reconsidered against the actual baseline.
   */
  private async refreshStaleDecision(
    input: PreparedDurableHandoff,
    reason: string,
    remoteUpdatedAt: string | undefined,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    if (!isCurrent() || !this.projectData) return false;
    if (!remoteUpdatedAt || !Number.isFinite(Date.parse(remoteUpdatedAt))) {
      this.logger.warn('远端拒绝未提供可验证的更新时间，保留原决策等待对账', {
        projectId: input.projectId, reason,
      });
      return false;
    }
    const previousRecord = typeof this.conflictStorage.getConflict === 'function'
      ? await this.conflictStorage.getConflict(input.projectId).catch(() => null)
      : null;
    let remoteProject: Project | null = null;
    try {
      // A stale response carries the server watermark. Bypass the 5s request
      // dedupe cache and retry once if the first snapshot is still behind it.
      // Two identical full reads form a lightweight entity-graph stability
      // barrier; a moving project/task/connection set stays deferred.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const freshLoader = this.projectData as ProjectDataService & {
          loadFullProjectFresh?: (projectId: string, ownerUserId?: string, minUpdatedAt?: string) => Promise<Project | null>;
        };
        const first = freshLoader.loadFullProjectFresh
          ? await freshLoader.loadFullProjectFresh(input.projectId, input.ownerUserId, remoteUpdatedAt)
          : await this.projectData.loadFullProjectOptimized(input.projectId, input.ownerUserId);
        if (!first || (remoteUpdatedAt && !hasProjectWatermark(first, remoteUpdatedAt))) continue;
        const second = freshLoader.loadFullProjectFresh
          ? await freshLoader.loadFullProjectFresh(input.projectId, input.ownerUserId, remoteUpdatedAt)
          : await this.projectData.loadFullProjectOptimized(input.projectId, input.ownerUserId);
        if (second && stableProjectSnapshot(first) === stableProjectSnapshot(second)
          && (!remoteUpdatedAt || hasProjectWatermark(second, remoteUpdatedAt))) {
          remoteProject = second;
          break;
        }
      }
    } catch (error) {
      this.logger.warn('远端基线拒绝后重新读取项目失败，保留原决策等待恢复', {
        projectId: input.projectId, reason, error,
      });
      return false;
    }
    if (!isCurrent() || !remoteProject || (remoteUpdatedAt && !hasProjectWatermark(remoteProject, remoteUpdatedAt))) {
      this.logger.warn('远端基线读取仍低于拒绝水位，保留原冲突证据等待下一轮对账', {
        projectId: input.projectId, reason, remoteUpdatedAt,
      });
      return false;
    }

    const superseded = await this.supersedeStaleDecision(input, reason, isCurrent);
    if (!superseded || !isCurrent()) return false;

    const conflictedAt = new Date().toISOString();
    const refreshedRecord: ConflictRecord = {
      projectId: input.projectId,
      ownerUserId: input.ownerUserId,
      localProject: structuredClone(input.resolvedProject),
      remoteProject: structuredClone(remoteProject),
      remoteSnapshotFresh: true,
      conflictedAt,
      localVersion: input.resolvedProject.version ?? 0,
      remoteVersion: remoteProject.version,
      reason: 'version_mismatch',
      pendingTaskDeleteIds: [...input.taskIdsToDelete],
      pendingTaskDeleteBaseUpdatedAtMap: { ...input.taskDeleteBaseUpdatedAtMap },
      acknowledged: false,
    };
    const priorSnapshot = previousRecord
      ? toDeferredConflictSnapshot(refreshedRecord, previousRecord)
      : null;
    if (priorSnapshot) refreshedRecord.historicalConflictSnapshots = [
      ...(previousRecord?.historicalConflictSnapshots ?? []),
      priorSnapshot,
    ];
    const saved = await this.conflictStorage.saveConflict(refreshedRecord);
    if (!saved || !isCurrent()) return false;

    const refreshedConflictData = {
      local: refreshedRecord.localProject,
      remote: refreshedRecord.remoteProject!,
      projectId: refreshedRecord.projectId,
      remoteSnapshotFresh: true,
      conflictedAt,
      pendingTaskDeleteIds: refreshedRecord.pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap: refreshedRecord.pendingTaskDeleteBaseUpdatedAtMap,
    };
    const conflictPublisher = this.injector.get(SyncCoordinatorConflictService, null);
    if (conflictPublisher) conflictPublisher.publishPersistedConflict(refreshedConflictData);
    else this.syncState?.setConflict(refreshedConflictData);
    return true;
  }

  private async archiveSupersededAction(
    input: PreparedDurableHandoff,
    reason: string,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const getPending = this.actionQueue.getPendingActionsForProject;
    if (typeof getPending !== 'function') throw new Error('pending action reader unavailable');
    const action = getPending.call(this.actionQueue, input.projectId).find(item =>
      item.id === input.actionId
      && item.operationId === input.operationId
      && (item.localHandoff?.state === 'required'
        || item.localHandoff?.reservationId === input.reservationId)
    );
    if (!action?.localHandoff) {
      const deadLetters = (this.actionQueue as unknown as { deadLetterQueue?: () => QueuedAction[] }).deadLetterQueue?.() ?? [];
      const alreadyArchived = deadLetters.some(item => item.id === input.actionId && item.operationId === input.operationId);
      if (alreadyArchived) return true;
      throw new Error('pending action evidence unavailable');
    }
    if (!isCurrent()) throw new Error('stale archive fence');
    let terminalAction = action;
    if (action.localHandoff.state !== 'complete') {
      const transitioned = await this.actionQueue.transitionLocalHandoffStrictlyForOwner({
        ownerUserId: input.ownerUserId,
        projectId: input.projectId,
        actionId: input.actionId,
        operationId: input.operationId,
        payloadDigest: input.payloadDigest,
        conflictFingerprint: input.conflictFingerprint,
        reservationId: input.reservationId,
        expectedState: action.localHandoff.state,
        nextState: 'complete',
        transitionedAt: new Date().toISOString(),
        staleRejectionReason: reason,
      });
      if (transitioned.status !== 'committed' || !transitioned.action) {
        this.logger.warn('远端基线拒绝后，旧冲突动作未能标记为终止', {
          projectId: input.projectId, actionId: input.actionId, reason,
        });
        throw new Error(`handoff transition failed: ${transitioned.status}`);
      }
      terminalAction = transitioned.action;
    }
    if (!isCurrent()) throw new Error('stale archive fence');
    const archived = await this.actionQueue.moveToDeadLetterDurablyForOwner(
      input.ownerUserId,
      terminalAction,
      `冲突决策因远端基线更新被替换：${reason}`,
      isCurrent,
    );
    if (archived !== 'dead-letter') {
      this.logger.warn('远端基线拒绝后，旧冲突动作未能移入隔离区', {
        projectId: input.projectId, actionId: input.actionId, reason, archived,
      });
      throw new Error(`dead-letter archive failed: ${archived}`);
    }
    return true;
  }

  private preparedFromActivatedAction(
    input: ProjectConflictActivatedHandoffRequest,
    request: ProjectConflictDirectSyncRequest,
  ): PreparedDurableHandoff | null {
    const payload = input.action.payload as ProjectPayload;
    const handoff = input.action.localHandoff;
    const conflictRecord = payload.conflictHandoff?.conflictRecord;
    if (!handoff || !conflictRecord || !handoff.reservationId) return null;
    return {
      ownerUserId: input.ownerUserId,
      sessionGeneration: input.sessionGeneration,
      authFence: input.authFence,
      projectId: request.resolvedProject.id,
      actionId: input.action.id,
      operationId: input.action.operationId,
      payloadDigest: handoff.payloadDigest,
      conflictFingerprint: handoff.conflictFingerprint,
      reservationId: handoff.reservationId,
      conflictRecord,
      resolvedProject: request.resolvedProject,
      remoteProject: request.remoteProject,
      taskIdsToDelete: request.taskIdsToDelete,
      taskDeleteBaseUpdatedAtMap: request.taskDeleteBaseUpdatedAtMap,
    };
  }
  private async deferPreparedHandoff(
    input: PreparedDurableHandoff,
  ): Promise<ProjectConflictDurableSyncResult> {
    const activated = await this.prepareAndActivateHandoff(input);
    if (activated && this.isFenceCurrent(input)) void this.actionQueue.processQueue();
    return { status: 'deferred' };
  }

  private async prepareAndActivateHandoff(
    input: PreparedDurableHandoff,
    lease?: LeaseHandle | null,
  ): Promise<boolean> {
    if (!this.isFenceCurrent(input, lease)) return false;
    try {
      const identity = this.identity(input);
      const required = await this.conflictStorage.persistProjectConflictLocalHandoffRequirement({
        ...identity, conflictRecord: input.conflictRecord,
      });
      if (!this.isFenceCurrent(input, lease) || required.status !== 'committed') return false;
      const reservation = await this.conflictStorage.reserveProjectConflictLocalHandoff({
        ...identity, reservedAt: new Date().toISOString(),
      });
      if (!this.isFenceCurrent(input, lease)
        || reservation.status !== 'committed'
        || reservation.reservationId !== identity.reservationId) return false;
      const transitioned = await this.actionQueue.transitionLocalHandoffStrictlyForOwner({
        ...identity, expectedState: 'required', nextState: 'reserved',
        transitionedAt: new Date().toISOString(),
      });
      if (!this.isFenceCurrent(input, lease)
        || !this.matchesPreparedAction(transitioned, identity)) return false;
      const activated = await this.actionQueue.activateLocalHandoffStrictlyForOwner(identity);
      return this.isFenceCurrent(input, lease)
        && this.matchesPreparedAction(activated, identity, 'pending_sync');
    } catch {
      return false;
    }
  }

  private matchesPreparedAction(
    result: LocalHandoffQueueMutationResult,
    identity: LocalHandoffIdentity,
    syncState?: QueuedAction['syncState'],
  ): boolean {
    const action = result.status === 'committed' ? result.action : undefined;
    const handoff = action?.localHandoff;
    return !!action && !!handoff && action.id === identity.actionId
      && action.operationId === identity.operationId
      && handoff.ownerUserId === identity.ownerUserId
      && handoff.projectId === identity.projectId
      && handoff.actionId === identity.actionId
      && handoff.operationId === identity.operationId
      && areProjectConflictDigestsEquivalent(handoff.payloadDigest, identity.payloadDigest)
      && areProjectConflictDigestsEquivalent(handoff.conflictFingerprint, identity.conflictFingerprint)
      && handoff.state !== 'required'
      && handoff.reservationId === identity.reservationId
      && (!syncState || action.syncState === syncState);
  }

  private isFenceCurrent(
    input: Pick<ProjectConflictRetrySettlementInput, 'ownerUserId' | 'sessionGeneration' | 'authFence'>,
    lease?: LeaseHandle | null,
  ): boolean {
    return lease?.signal?.aborted !== true
      && this.auth.currentUserId() === input.ownerUserId
      && this.auth.captureAuthIdentityFence() === input.authFence
      && this.userSession.isSessionContextCurrent(input.sessionGeneration, input.ownerUserId);
  }

  private identity(input: PreparedDurableHandoff) {
    const {
      ownerUserId, projectId, actionId, operationId,
      payloadDigest, conflictFingerprint, reservationId,
    } = input;
    return {
      ownerUserId, projectId, actionId, operationId,
      payloadDigest, conflictFingerprint, reservationId,
    };
  }

  async executeActivatedHandoff(
    input: ProjectConflictActivatedHandoffRequest,
  ): Promise<ProjectConflictDirectSyncResult> {
    const handoff = input.action.localHandoff;
    if (handoff?.state === 'complete' && typeof handoff.staleRejectedAt === 'string'
      && handoff.staleRejectedAt.length > 0) return { status: 'review-required', reason: 'stale-decision' };
    const request = this.createActivatedHandoffRequest(input);
    if (!request) return { status: 'aborted' };
    const prepared = this.preparedFromActivatedAction(input, request);
    if (prepared && await this.hasRetiredReceipt(prepared)) {
      const archived = await this.supersedeStaleDecision(prepared, 'retired-stale-decision');
      return archived
        ? { status: 'review-required', reason: 'stale-decision' }
        : { status: 'review-required', reason: 'archive-pending' };
    }
    const result = await this.execute(request);
    if (result.status === 'conflict' && isRemoteTombstoneConflictResult(result.result)) {
      return { status: 'review-required', reason: 'remote-tombstone' };
    }
    if (result.status !== 'conflict' || !isStaleConflictResult(result.result)) return result;
    const refreshed = prepared
      ? await this.refreshStaleDecision(
        prepared,
        result.result.reason ?? 'stale_payload',
        result.result.remoteUpdatedAt,
        () => this.isFenceCurrent(prepared),
      )
      : false;
    return refreshed ? { status: 'review-required', reason: 'stale-decision' } : result;
  }

  private async hasRetiredReceipt(input: PreparedDurableHandoff): Promise<boolean> {
    if (typeof this.conflictStorage.getConflict !== 'function') return false;
    const stored = await this.conflictStorage.getConflict(input.projectId).catch(() => null);
    return stored?.retiredLocalHandoffs?.some(receipt =>
      receipt.ownerUserId === input.ownerUserId
      && receipt.projectId === input.projectId
      && receipt.actionId === input.actionId
      && receipt.operationId === input.operationId
      && areProjectConflictDigestsEquivalent(receipt.payloadDigest, input.payloadDigest)
      && areProjectConflictDigestsEquivalent(receipt.conflictFingerprint, input.conflictFingerprint)
      && receipt.reservationId === input.reservationId,
    ) === true;
  }

  private createActivatedHandoffRequest(
    input: ProjectConflictActivatedHandoffRequest,
  ): ProjectConflictDirectSyncRequest | null {
    const { abortSignal, ownerUserId } = input;
    if (!abortSignal || abortSignal.aborted) return null;
    const action: QueuedAction = structuredClone(input.action);
    const payload = action.payload as ProjectPayload;
    const handoff = action.localHandoff;
    const conflictHandoff = payload.conflictHandoff;
    const conflictRecord = conflictHandoff?.conflictRecord;
    if (!conflictRecord || !conflictHandoff || !handoff
      || !isCanonicalProjectConflictHandoffAction(action, ownerUserId)) return null;
    const reservationId = createProjectConflictHandoffReservationId(
      action.operationId, handoff.payloadDigest, handoff.conflictFingerprint,
    );
    if (handoff.reservationId !== reservationId) return null;
    const remoteProject = 'remoteProject' in conflictHandoff
      ? conflictHandoff.remoteProject ?? undefined
      : conflictRecord.remoteSnapshotFresh ? conflictRecord.remoteProject : undefined;
    if (remoteProject && remoteProject.id !== payload.project.id) return null;
    return {
      resolvedProject: payload.project,
      remoteProject,
      ownerUserId, sessionGeneration: input.sessionGeneration, authFence: input.authFence,
      operationId: action.operationId, taskIdsToDelete: payload.taskIdsToDelete ?? [],
      taskDeleteBaseUpdatedAtMap: payload.taskDeleteBaseUpdatedAtMap ?? {}, abortSignal,
    };
  }

  async execute(input: ProjectConflictDirectSyncRequest): Promise<ProjectConflictDirectSyncResult> {
    // 整图写入：任何结构栅栏/unknown 都必须整体延后，不能只按本次 writePlan 子集判断。
    const initialFence = this.structuralFenceStop(input);
    if (initialFence) return initialFence;
    if (!this.isDirectSyncFenceCurrent(input)) return { status: 'aborted' };

    const projectResult = await this.syncRpcClient.upsertProject({
      operationId: input.operationId,
      project: input.resolvedProject,
      ownerId: input.ownerUserId,
      baseUpdatedAt: input.remoteProject?.updatedAt ?? null,
      abortSignal: input.abortSignal,
    });
    if (!this.isDirectSyncFenceCurrent(input)) return { status: 'aborted' };
    const afterProjectFence = this.structuralFenceStop(input);
    if (afterProjectFence) return afterProjectFence;
    if (!isApplied(projectResult)) return this.confirmConvergedDecision(input, projectResult, 'project', input.resolvedProject.id);

    const remoteTasks = new Map((input.remoteProject?.tasks ?? []).map(task => [task.id, task]));
    for (const task of [...input.resolvedProject.tasks].sort(byId)) {
      const taskFence = this.structuralFenceStop(input);
      if (taskFence) return taskFence;
      const result = await this.syncRpcClient.upsertTask({
        operationId: createProjectTaskUpsertOperationId(
          input.operationId, input.resolvedProject.id, task,
        ),
        task,
        projectId: input.resolvedProject.id,
        baseUpdatedAt: remoteTasks.get(task.id)?.updatedAt ?? null,
        writeIntent: 'task_full_upsert',
        abortSignal: input.abortSignal,
      });
      if (!this.isDirectSyncFenceCurrent(input)) return { status: 'aborted' };
      if (!isApplied(result)) return this.confirmConvergedDecision(input, result, 'task', task.id);
    }

    if (input.taskIdsToDelete.length > 0) {
      const deleteFence = this.structuralFenceStop(input);
      if (deleteFence) return deleteFence;
      const result = await this.syncRpcClient.deleteTasks({
        operationId: createProjectTaskDeleteBatchOperationId(
          input.operationId,
          input.resolvedProject.id,
          input.taskIdsToDelete,
          input.taskDeleteBaseUpdatedAtMap,
        ),
        projectId: input.resolvedProject.id,
        taskIds: input.taskIdsToDelete,
        baseUpdatedAt: input.remoteProject?.updatedAt ?? null,
        baseUpdatedAtMap: input.taskDeleteBaseUpdatedAtMap,
        abortSignal: input.abortSignal,
      });
      if (!this.isDirectSyncFenceCurrent(input)) return { status: 'aborted' };
      if (!isApplied(result)) return { status: 'conflict', result };
      if (result.skippedIds?.length) {
        return { status: 'partial', skippedIds: result.skippedIds };
      }
    }

    const remoteConnections = new Map(
      (input.remoteProject?.connections ?? []).map(connection => [connection.id, connection]),
    );
    for (const connection of [...input.resolvedProject.connections].sort(byId)) {
      const connectionFence = this.structuralFenceStop(input);
      if (connectionFence) return connectionFence;
      const result = await this.syncRpcClient.upsertConnection({
        operationId: createProjectConnectionUpsertOperationId(
          input.operationId, input.resolvedProject.id, connection,
        ),
        connection,
        projectId: input.resolvedProject.id,
        baseUpdatedAt: remoteConnections.get(connection.id)?.updatedAt ?? null,
        abortSignal: input.abortSignal,
      });
      if (!this.isDirectSyncFenceCurrent(input)) return { status: 'aborted' };
      if (!isApplied(result)) return this.confirmConvergedDecision(input, result, 'connection', connection.id);
    }

    return { status: 'applied' };
  }

  /**
   * 每个真实写入口之前重读结构栅栏。整图 direct sync 会 upsert 全部 task/connection，
   * 因此任何非 clear（含 unknown）都必须整体延后；action/payload/operationId 保持不变，
   * 交由调用方转回队列或已有 handoff 重试。
   */
  private structuralFenceStop(input: ProjectConflictDirectSyncRequest): ProjectConflictDirectSyncResult | null {
    const gate = resolveStructuralQueueWriteGate(
      this.actionQueue, input.resolvedProject.id, input.ownerUserId,
    );
    return isWholeProjectWriteFenced(gate) ? { status: 'fence-pending' } : null;
  }
  private async confirmConvergedDecision(
    input: ProjectConflictDirectSyncRequest,
    result: SyncRpcResult,
    entityType: 'project' | 'task' | 'connection',
    entityId: string,
  ): Promise<ProjectConflictDirectSyncResult> {
    // Older write RPCs may acknowledge a stale no-op as `applied` while retaining
    // the remote row. That is not evidence that the conflict decision reached the
    // cloud. Normalize it through the same fresh-read proof used for explicit
    // stale rejections, and never let it continue child routes as success.
    const conflictResult = this.normalizeStaleAppliedResult(result);
    // A rejected idempotent operation will replay that rejection forever. Do
    // not re-stamp or replace its payload. Only an independently read complete
    // matching graph proves that the selected outcome is already in the cloud.
    if (conflictResult.status !== 'remote-newer' || ![
      'stale_payload', 'stale_project_payload', 'stale_task_payload', 'stale_connection_payload',
    ].includes(conflictResult.reason ?? '') || !this.projectData) {
      return { status: 'conflict', result: conflictResult };
    }
    const rejectedAt = Date.parse(conflictResult.remoteUpdatedAt ?? '');
    if (!Number.isFinite(rejectedAt)) return { status: 'conflict', result: conflictResult };
    let remote: Project | null;
    try {
      const freshLoader = this.projectData as ProjectDataService & {
        loadFullProjectFresh?: (projectId: string, ownerUserId?: string, minUpdatedAt?: string) => Promise<Project | null>;
      };
      remote = freshLoader.loadFullProjectFresh
        ? await freshLoader.loadFullProjectFresh(input.resolvedProject.id, input.ownerUserId, conflictResult.remoteUpdatedAt)
        : await this.projectData.loadFullProjectOptimized(input.resolvedProject.id, input.ownerUserId);
    } catch { return { status: 'conflict', result: conflictResult }; }
    if (!this.isDirectSyncFenceCurrent(input)) return { status: 'aborted' };
    const observedEntity = entityType === 'project' ? remote
      : entityType === 'task' ? remote?.tasks.find(item => item.id === entityId)
        : remote?.connections.find(item => item.id === entityId);
    const observedAt = Date.parse(observedEntity?.updatedAt ?? '');
    if (!remote || !Number.isFinite(observedAt) || observedAt < rejectedAt
      || !hasProjectWatermark(remote, conflictResult.remoteUpdatedAt ?? '')) {
      return { status: 'conflict', result: conflictResult };
    }
    const matches = this.syncRpcClient.matchesProjectWriteState(
      input.resolvedProject, remote, input.ownerUserId, input.taskIdsToDelete,
    );
    if (!matches) return { status: 'conflict', result: conflictResult };
    return { status: 'applied', confirmedProject: structuredClone(remote) };
  }

  private normalizeStaleAppliedResult(result: SyncRpcResult): SyncRpcResult {
    if (result.stalePayload !== true || !isAppliedRpcStatus(result)) return result;
    return {
      ...result,
      status: 'remote-newer',
      reason: result.reason ?? 'stale_payload',
      remoteUpdatedAt: result.remoteUpdatedAt ?? result.serverUpdatedAt,
    };
  }

  private isDirectSyncFenceCurrent(input: ProjectConflictDirectSyncRequest): boolean {
    return !input.abortSignal.aborted && this.isFenceCurrent(input);
  }
}

function isAppliedRpcStatus(result: SyncRpcResult): boolean {
  return result.status === 'applied' || result.status === 'idempotent-replay';
}

function isApplied(result: SyncRpcResult): boolean {
  return isAppliedRpcStatus(result) && result.stalePayload !== true;
}

function isRemoteTombstoneConflictResult(result: SyncRpcResult): boolean {
  return (result.status === 'remote-newer' && result.reason === 'remote-tombstone')
    || result.status === 'tombstoned';
}

function isStaleConflictResult(result: SyncRpcResult): boolean {
  return result.stalePayload === true || [
    'stale_payload', 'stale_project_payload', 'stale_task_payload', 'stale_connection_payload',
  ].includes(result.reason ?? '');
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id.localeCompare(b.id);
}

function hasProjectWatermark(project: Project, minimumUpdatedAt: string): boolean {
  const minimum = Date.parse(minimumUpdatedAt);
  if (!Number.isFinite(minimum)) return true;
  const observed = [project.updatedAt, ...project.tasks.map(task => task.updatedAt),
    ...project.connections.map(connection => connection.updatedAt)]
    .map(value => Date.parse(value ?? ''))
    .filter(Number.isFinite);
  return observed.length > 0 && Math.max(...observed) >= minimum;
}

function stableProjectSnapshot(project: Project): string {
  const normalized = structuredClone(project);
  normalized.tasks = [...normalized.tasks].sort(byId);
  normalized.connections = [...normalized.connections].sort(byId);
  return JSON.stringify(normalized);
}
