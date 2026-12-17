import { saveConflictWithNotification } from './project-conflict-notification.helpers';
import { Injectable, Injector, inject } from '@angular/core';
import { ConnectionSyncOperationsService } from '../core-bridge';
import { AUTH_CONFIG } from '../config/auth.config';
import type { Connection, Project } from '../models';
import { resolveRemoteVersionConflictEvidence } from './action-queue-operation-conflict.helpers';
import { ActionQueueService, type ActionQueueProcessorResult } from './action-queue.service';
import type { QueueProcessorContext } from './action-queue-processing.types';
import { isUpgradeRequiredError } from '../utils/supabase-error';
import type { QueueRetryError } from './action-queue-storage.service';
import type { ConnectionPayload, QueuedAction } from './action-queue.types';
import { AuthService } from './auth.service';
import { ConflictStorageService } from './conflict-storage.service';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { ToastService } from './toast.service';
import { UserSessionService } from './user-session.service';
import { isQueuedEntityWriteFenced, resolveStructuralQueueWriteGate } from './structural-queue-write-gate';

type ConnectionActionType = 'connection:create' | 'connection:update' | 'connection:delete';

@Injectable({ providedIn: 'root' })
export class ActionQueueConnectionProcessorsService {
  private readonly logger = inject(LoggerService).category('ActionQueueConnectionProcessors');
  private readonly actionQueue = inject(ActionQueueService);
  private readonly connectionSyncOps = inject(ConnectionSyncOperationsService);
  private readonly projectState = inject(ProjectStateService);
  private readonly authService = inject(AuthService);
  private readonly conflictStorage = inject(ConflictStorageService);
  private readonly toast = inject(ToastService);
  private readonly injector = inject(Injector);
  private legacyQueueWarningShown = false;

  setupProcessors(): void {
    this.actionQueue.registerProcessor('connection:create', async (action, context?: QueueProcessorContext) => {
      return this.processConnectionMutation(action, 'connection:create', 'create', context);
    });

    this.actionQueue.registerProcessor('connection:update', async (action, context?: QueueProcessorContext) => {
      return this.processConnectionMutation(action, 'connection:update', 'update', context);
    });

    this.actionQueue.registerProcessor('connection:delete', async (action, context?: QueueProcessorContext) => {
      return this.processConnectionMutation(action, 'connection:delete', 'delete', context);
    });
  }

  private async processConnectionMutation(
    action: QueuedAction,
    actionType: ConnectionActionType,
    mutationType: 'create' | 'update' | 'delete',
    processorContext?: QueueProcessorContext,
  ): Promise<ActionQueueProcessorResult> {
    const payload = action.payload as ConnectionPayload;
    const leaseSignal = processorContext?.leaseSignal;
    if (!leaseSignal || leaseSignal.aborted) {
      return this.actionQueue.deferRetry(
        this.buildConnectionSyncRetryError(actionType, payload.connection.id, payload.projectId),
      );
    }

    const userId = this.authService.currentUserId();
    if (!userId) {
      this.logger.warn(`${actionType} 延后：用户认证状态尚未就绪`);
      return this.actionQueue.deferRetry(this.buildAuthPendingRetryError(actionType, payload.connection.id));
    }

    const stopResult = await this.shouldStopConnectionMutation(
      action, userId, payload, mutationType, processorContext,
    );
    if (stopResult !== undefined) {
      return stopResult;
    }

    const isFenceCurrent = this.createConnectionReplayFence(
      action, payload, userId, leaseSignal,
    );
    if (!isFenceCurrent()) {
      return this.actionQueue.deferRetry(
        this.buildConnectionSyncRetryError(actionType, payload.connection.id, payload.projectId),
      );
    }

    // 结构计划持有的 manifest connection 不得被普通 connection replay 改写。
    const gateStop = this.structuralQueueWriteGateStop(actionType, payload.connection.id, payload.projectId, userId);
    if (gateStop) return gateStop;

    try {
      return await this.flushConnectionMutation(action, payload, actionType, leaseSignal, isFenceCurrent);
    } catch (error) {
      if (isFenceCurrent() && await this.persistConnectionOperationConflict(action, payload, actionType, error, isFenceCurrent) && isFenceCurrent()) {
        this.actionQueue.markActionResolvedWithoutRemote(action.id);
        return true;
      }
      this.logger.error(`${actionType} 异常`, {
        error,
        connectionId: payload.connection.id,
        projectId: payload.projectId,
      });
      return this.actionQueue.failRetry(
        this.buildConnectionProcessorRetryError(error, actionType, payload.connection.id, payload.projectId),
      );
    }
  }

  private async persistConnectionOperationConflict(
    action: QueuedAction,
    payload: ConnectionPayload,
    actionType: ConnectionActionType,
    error: unknown,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const evidence = resolveRemoteVersionConflictEvidence(error, [
      'CONNECTION_REMOTE_NEWER',
      'CONNECTION_REMOTE_TOMBSTONE_NEWER',
      'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
    ]);
    if (!evidence) {
      return false;
    }

    const conflictedAt = new Date().toISOString();
    const localProject = this.buildConnectionConflictProject(payload);
    const saved = await saveConflictWithNotification({
      projectId: payload.projectId,
      ownerUserId: payload.sourceUserId ?? this.authService.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
      localProject,
      conflictedAt,
      localVersion: localProject.version ?? 0,
      reason: 'version_mismatch',
      acknowledged: false,
      operationConflicts: [{
        actionId: action.id,
        actionType,
        entityType: 'connection',
        entityId: payload.connection.id,
        projectId: payload.projectId,
        operationId: action.operationId,
        localEntity: payload.connection,
        remoteEntity: evidence.remoteEntity,
        code: evidence.code,
        message: evidence.message,
        details: evidence.details,
        conflictedAt,
        reason: evidence.reason,
      }],
    }, this.conflictStorage, (title, message) => this.toast.warning(title, message), isCurrent,
    { pendingTaskDeleteIntent: 'preserve' }).catch((saveError) => {
      this.logger.error(`${actionType} 冲突证据保存失败，保留 ActionQueue 项等待恢复`, {
        error: saveError,
        connectionId: payload.connection.id,
        projectId: payload.projectId,
      });
      return false;
    });

    return saved;
  }

  private buildConnectionConflictProject(payload: ConnectionPayload): Project {
    const currentProject = this.projectState.getProjectWithCurrentData(payload.projectId);
    if (currentProject) {
      return {
        ...currentProject,
        tasks: currentProject.tasks ?? [],
        connections: this.upsertConnectionConflictSnapshot(
          currentProject.connections ?? [],
          payload.connection,
        ),
      };
    }

    const now = new Date().toISOString();
    return {
      id: payload.projectId,
      name: '',
      description: '',
      createdDate: payload.connection.updatedAt ?? now,
      updatedAt: payload.connection.updatedAt ?? now,
      version: 0,
      tasks: [],
      connections: [payload.connection],
    };
  }

  private upsertConnectionConflictSnapshot(
    connections: Connection[],
    localConnection: Connection,
  ): Connection[] {
    const existingIndex = connections.findIndex(connection => connection.id === localConnection.id);
    if (existingIndex < 0) {
      return [...connections, localConnection];
    }

    return connections.map(connection => connection.id === localConnection.id ? localConnection : connection);
  }

  private async flushConnectionMutation(
    action: QueuedAction,
    payload: ConnectionPayload,
    actionType: ConnectionActionType,
    leaseSignal: AbortSignal,
    isFenceCurrent: () => boolean,
  ): Promise<ActionQueueProcessorResult> {
    const result = await this.connectionSyncOps.pushConnectionFromActionQueue({
      actionId: action.id,
      actionOperationId: action.operationId ?? '',
      connection: payload.connection,
      projectId: payload.projectId,
      sourceUserId: payload.sourceUserId ?? '',
      leaseSignal,
      isFenceCurrent,
    });
    if (!isFenceCurrent()) return this.deferConnectionReplay(actionType, payload);
    if (result.outcome === 'applied') {
      this.actionQueue.markActionSyncedRemotely(action.id);
      return true;
    }
    if (result.outcome === 'handoff') {
      this.logger.info(`${actionType} 已转交 RetryQueue，当前 ActionQueue 项视为完成`, {
        connectionId: payload.connection.id,
        projectId: payload.projectId,
      });
      return true;
    }
    if (result.outcome === 'conflict'
      && await this.persistConnectionOperationConflict(action, payload, actionType, result.error, isFenceCurrent)
      && isFenceCurrent()) {
      this.actionQueue.markActionResolvedWithoutRemote(action.id);
      return true;
    }
    return this.deferConnectionReplay(actionType, payload);
  }

  /** 队列 replay 的结构写入门：只拦精确匹配的 connection；unknown 状态 fail closed，保留原 payload/operationId。 */
  private structuralQueueWriteGateStop(
    actionType: ConnectionActionType,
    connectionId: string,
    projectId: string,
    ownerUserId: string,
  ): ActionQueueProcessorResult | null {
    const gate = resolveStructuralQueueWriteGate(this.actionQueue, projectId, ownerUserId);
    if (!isQueuedEntityWriteFenced(gate, { connectionId })) return null;
    this.logger.info(`${actionType} 延后：结构计划持有该 connection 的 preimage`, {
      connectionId,
      projectId,
      gate: gate.state,
    });
    return this.actionQueue.deferRetry(
      this.buildConnectionSyncRetryError(actionType, connectionId, projectId),
    );
  }
  private deferConnectionReplay(
    actionType: ConnectionActionType,
    payload: ConnectionPayload,
  ): ActionQueueProcessorResult {
    return this.actionQueue.deferRetry(
      this.buildConnectionSyncRetryError(actionType, payload.connection.id, payload.projectId),
    );
  }

  private async shouldStopConnectionMutation(
    action: QueuedAction,
    userId: string,
    payload: ConnectionPayload,
    actionType: 'create' | 'update' | 'delete',
    processorContext?: QueueProcessorContext,
  ): Promise<boolean | undefined> {
    if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      this.logger.warn(`connection:${actionType} 跳过：本地模式不进入云端队列`, {
        connectionId: payload.connection.id,
        projectId: payload.projectId,
      });
      return true;
    }

    if (payload.sourceUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return await this.quarantineLegacyQueueAction(
        action,
        `connection:${actionType} legacy local-user 队列项禁止自动上云，请人工确认后重试`,
        processorContext,
      );
    }

    if (payload.sourceUserId && payload.sourceUserId !== userId) {
      return await this.quarantineLegacyQueueAction(
        action,
        `connection:${actionType} 队列来源用户 ${payload.sourceUserId} 与当前账号 ${userId} 不匹配，已转入失败记录`,
        processorContext,
      );
    }

    const currentProject = this.projectState.getProject(payload.projectId);
    if (currentProject?.syncSource === 'local-only') {
      this.logger.warn(`connection:${actionType} 跳过：local-only 项目不进入云端队列`, {
        connectionId: payload.connection.id,
        projectId: payload.projectId,
      });
      return true;
    }

    if (typeof payload.sourceUserId !== 'string') {
      return await this.quarantineLegacyQueueAction(
        action,
        `connection:${actionType} legacy 队列项缺少来源元数据，无法安全判断归属，已转入失败记录`,
        processorContext,
      );
    }

    return undefined;
  }

  private createConnectionReplayFence(
    action: QueuedAction,
    payload: ConnectionPayload,
    ownerUserId: string,
    leaseSignal: AbortSignal,
  ): () => boolean {
    const actionId = action.id;
    const operationId = action.operationId;
    const payloadSignature = this.connectionSyncOps.buildActionQueueReplayPayloadSignature(
      payload.connection,
      payload.projectId,
      payload.sourceUserId,
    );
    const queueGeneration = this.actionQueue.getCurrentQueueViewGeneration();
    const projectGeneration = this.actionQueue.getProjectMutationViewGeneration(
      payload.projectId,
      ownerUserId,
    );
    const sessionGeneration = this.resolveUserSession()?.getCurrentSessionGeneration() ?? -1;
    const authFence = this.authService.captureAuthIdentityFence();
    return () => !leaseSignal.aborted
      && action.id === actionId
      && action.operationId === operationId
      && action.entityType === 'connection'
      && action.entityId === payload.connection.id
      && typeof actionId === 'string'
      && actionId.length > 0
      && typeof operationId === 'string'
      && operationId.length > 0
      && payload.sourceUserId === ownerUserId
      && payloadSignature === this.connectionSyncOps.buildActionQueueReplayPayloadSignature(
        payload.connection,
        payload.projectId,
        payload.sourceUserId,
      )
      && this.authService.currentUserId() === ownerUserId
      && this.authService.captureAuthIdentityFence() === authFence
      && this.resolveUserSession()?.isSessionContextCurrent(sessionGeneration, ownerUserId) === true
      && this.actionQueue.isQueueViewCurrent(queueGeneration, ownerUserId)
      && this.actionQueue.getProjectMutationViewGeneration(payload.projectId, ownerUserId)
        === projectGeneration;
  }

  private resolveUserSession(): UserSessionService | null {
    return this.injector.get(UserSessionService, null);
  }

  private buildAuthPendingRetryError(actionType: string, connectionId: string): QueueRetryError {
    return {
      code: 'SYNC_AUTH_PENDING',
      message: '认证状态尚未就绪，请稍后重试',
      details: {
        reason: 'auth-pending',
        actionType,
        connectionId,
      },
    };
  }

  private buildConnectionSyncRetryError(
    actionType: ConnectionActionType,
    connectionId: string,
    projectId: string,
  ): QueueRetryError {
    return {
      code: 'SYNC_CONNECTION_WRITE_FAILED',
      message: `${actionType} 未完成，且未发现 RetryQueue 接管项`,
      details: {
        reason: 'connection-sync-failed',
        actionType,
        connectionId,
        projectId,
      },
    };
  }

  private buildConnectionProcessorRetryError(
    error: unknown,
    actionType: ConnectionActionType,
    connectionId: string,
    projectId: string,
  ): QueueRetryError {

  if (isUpgradeRequiredError(error as { code?: unknown; message?: unknown; errorType?: unknown })) {
    return {
      code: 'UPGRADE_REQUIRED',
      message: 'UPGRADE_REQUIRED',
      details: { reason: 'upgrade-required', deferred: true, retryable: true, actionType, connectionId, projectId },
    };
  }

    const maybeError = error && typeof error === 'object'
      ? error as { code?: unknown; message?: unknown; details?: unknown }
      : null;
    const details = maybeError?.details && typeof maybeError.details === 'object'
      ? maybeError.details as Record<string, unknown>
      : {};

    return {
      code: typeof maybeError?.code === 'string' ? maybeError.code : undefined,
      message: error instanceof Error
        ? error.message
        : typeof maybeError?.message === 'string'
          ? maybeError.message
          : String(error ?? `${actionType} 未提供失败原因`),
      details: {
        ...details,
        reason: details['reason'] ?? 'connection-processor-failed',
        actionType,
        connectionId,
        projectId,
      },
    };
  }

  private async quarantineLegacyQueueAction(
    action: QueuedAction,
    reason: string,
    processorContext?: QueueProcessorContext,
  ): Promise<boolean> {
    const ownerUserId = this.authService.currentUserId();
    if (!ownerUserId) {
      this.logger.warn('连接离线队列项隔离延后：用户认证状态尚未就绪', { actionId: action.id, reason });
      return false;
    }

    this.logger.warn('检测到需人工确认的连接离线队列项，正在持久化转入失败记录', {
      actionId: action.id,
      entityType: action.entityType,
      entityId: action.entityId,
      reason,
    });
    const status = await this.actionQueue.moveToDeadLetterDurably(
      action,
      reason,
      () => this.isProcessorContextCurrent(processorContext)
        && this.authService.currentUserId() === ownerUserId,
    );
    if (!this.isProcessorContextCurrent(processorContext)
      || this.authService.currentUserId() !== ownerUserId) {
      return false;
    }
    if (status !== 'dead-letter') {
      this.logger.warn('连接离线队列项隔离未确认，保留原队列等待重试', {
        actionId: action.id, reason, status,
      });
      return false;
    }

    if (!this.legacyQueueWarningShown) {
      this.legacyQueueWarningShown = true;
      this.toast.warning('检测到待确认的离线变更', '旧版或跨账号的连接队列项已转入失败记录，请确认后再重试');
    }
    return true;
  }

  private isProcessorContextCurrent(processorContext?: QueueProcessorContext): boolean {
    return processorContext?.leaseSignal?.aborted !== true
      && processorContext?.isCurrent?.() !== false;
  }
}
