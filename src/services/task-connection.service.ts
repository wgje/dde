import { Injectable, Injector, inject } from '@angular/core';
import type { Connection, Project } from '../models';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { TaskRecordTrackingService } from './task-record-tracking.service';
import { ConnectionIdentityCapabilityService } from './connection-identity-rollout.service';

export const CONNECTION_RELATION_AMBIGUOUS = 'CONNECTION_RELATION_AMBIGUOUS';

/**
 * Legacy callers may still identify a relation by endpoints only. When more
 * than one active relation shares those endpoints, guessing would mutate or
 * delete unrelated user data, so callers must surface an explicit failure.
 */
export class ConnectionRelationAmbiguousError extends Error {
  readonly code = CONNECTION_RELATION_AMBIGUOUS;

  constructor(
    readonly sourceId: string,
    readonly targetId: string,
    readonly matchCount: number,
  ) {
    super(`Multiple active connections match ${sourceId} -> ${targetId}`);
    this.name = 'ConnectionRelationAmbiguousError';
  }
}

/**
 * 任务连接服务 - 负责跨树连接的管理
 *
 * 从 TaskOperationService 提取，专门处理：
 * - 添加连接
 * - 重连连接
 * - 删除连接（软删除）
 * - 更新连接内容
 */
@Injectable({ providedIn: 'root' })
export class TaskConnectionService {
  private readonly loggerService = inject(LoggerService);
  private readonly logger = this.loggerService.category('TaskConnection');
  private readonly projectState = inject(ProjectStateService);
  private readonly recorder = inject(TaskRecordTrackingService);
  private readonly injector = inject(Injector);

  private resolveConnectionIdentityCapability(): ConnectionIdentityCapabilityService {
    return this.injector.get(ConnectionIdentityCapabilityService);
  }

  private getActiveConnectionByIdentity(
    project: Project,
    sourceId: string,
    targetId: string,
    connectionId: string,
  ): Connection | undefined {
    return project.connections.find(connection => (
      connection.id === connectionId
      && connection.source === sourceId
      && connection.target === targetId
      && !connection.deletedAt
    ));
  }

  private getActiveConnectionsByPair(project: Project, sourceId: string, targetId: string): Connection[] {
    return project.connections.filter(
      connection => connection.source === sourceId && connection.target === targetId && !connection.deletedAt
    );
  }

  private resolveActiveConnectionForLegacyMutation(
    project: Project,
    sourceId: string,
    targetId: string,
    connectionId: string | undefined,
  ): Connection | null {
    if (connectionId) {
      return this.getActiveConnectionByIdentity(project, sourceId, targetId, connectionId) ?? null;
    }

    const matches = this.getActiveConnectionsByPair(project, sourceId, targetId);
    if (matches.length > 1) {
      throw new ConnectionRelationAmbiguousError(sourceId, targetId, matches.length);
    }
    return matches[0] ?? null;
  }

  private hasValidConnectionEndpoints(project: Project, sourceId: string, targetId: string): boolean {
    if (sourceId === targetId) {
      return false;
    }

    const sourceTask = project.tasks.find(task => task.id === sourceId);
    const targetTask = project.tasks.find(task => task.id === targetId);

    if (!sourceTask || !!sourceTask.deletedAt || !targetTask || !!targetTask.deletedAt) {
      return false;
    }

    return true;
  }

  // ========== 公共 API ==========

  /**
   * 获取任务的连接（包括入度和出度）
   */
  getTaskConnections(project: Project | null, taskId: string): {
    incoming: Connection[];
    outgoing: Connection[];
  } {
    if (!project) return { incoming: [], outgoing: [] };

    const activeConnections = project.connections.filter(c => !c.deletedAt);
    return {
      incoming: activeConnections.filter(c => c.target === taskId),
      outgoing: activeConnections.filter(c => c.source === taskId)
    };
  }

  /**
   * 添加跨树连接。
   * 端点相同不代表关系相同：已有 active/tombstone 关系全部保留，新关系使用新的 UUID。
   */
  addCrossTreeConnection(
    sourceId: string,
    targetId: string,
    relationKind: NonNullable<Connection['relationKind']> = 'reference',
  ): Promise<boolean> {
    return this.addCrossTreeConnectionDurably(sourceId, targetId, relationKind);
  }

  async addCrossTreeConnectionDurably(
    sourceId: string,
    targetId: string,
    relationKind: NonNullable<Connection['relationKind']> = 'reference',
  ): Promise<boolean> {
    const activeP = this.getActiveProject();
    if (!activeP) return false;
    if (!this.hasValidConnectionEndpoints(activeP, sourceId, targetId)) return false;

    const now = new Date().toISOString();
    const connectionId = crypto.randomUUID();
    const identityVersion = this.resolveConnectionIdentityCapability().currentWriteVersion();
    let mutationApplied = false;

    const saved = await this.recordAndUpdateDurably(p => {
      if (!this.hasValidConnectionEndpoints(p, sourceId, targetId)) return p;
      if (p.connections.some(connection => connection.id === connectionId)) return p;

      mutationApplied = true;
      return {
        ...p,
        connections: [...p.connections, {
          id: connectionId,
          source: sourceId,
          target: targetId,
          updatedAt: now,
          identityVersion,
          relationKind,
        }],
      };
    });

    return saved && mutationApplied;
  }

  /**
   * 重连跨树连接（同一关系身份原地更新）。
   * 只修改 source/target/updatedAt，原 ID、内容与未知 metadata 保持不变。
   */
  relinkCrossTreeConnection(
    oldSourceId: string,
    oldTargetId: string,
    newSourceId: string,
    newTargetId: string,
    connectionId?: string,
  ): Promise<boolean> {
    return this.relinkCrossTreeConnectionDurably(
      oldSourceId, oldTargetId, newSourceId, newTargetId, connectionId,
    );
  }

  async relinkCrossTreeConnectionDurably(
    oldSourceId: string,
    oldTargetId: string,
    newSourceId: string,
    newTargetId: string,
    connectionId?: string,
  ): Promise<boolean> {
    const activeP = this.getActiveProject();
    if (!activeP) return false;

    // Resolve the exact legacy relation first so endpoint-only ambiguity is
    // reported distinctly from an invalid destination.
    const resolved = this.resolveActiveConnectionForLegacyMutation(
      activeP, oldSourceId, oldTargetId, connectionId,
    );
    if (!resolved) return false;
    if (!this.hasValidConnectionEndpoints(activeP, newSourceId, newTargetId)) return false;
    if (oldSourceId === newSourceId && oldTargetId === newTargetId) return true;

    const now = new Date().toISOString();
    let mutationApplied = false;

    const saved = await this.recordAndUpdateDurably(p => {
      const current = this.resolveActiveConnectionForLegacyMutation(
        p, oldSourceId, oldTargetId, connectionId,
      );
      if (!current) return p;
      if (!this.hasValidConnectionEndpoints(p, newSourceId, newTargetId)) return p;

      mutationApplied = true;
      return {
        ...p,
        connections: p.connections.map(connection => connection.id === current.id
          ? { ...connection, source: newSourceId, target: newTargetId, updatedAt: now }
          : connection),
      };
    });

    return saved && mutationApplied;
  }

  /**
   * 移除连接（使用软删除策略）
   */
  removeConnection(sourceId: string, targetId: string, connectionId?: string): Promise<boolean> {
    return this.removeConnectionDurably(sourceId, targetId, connectionId);
  }

  async removeConnectionDurably(sourceId: string, targetId: string, connectionId?: string): Promise<boolean> {
    const activeP = this.getActiveProject();
    if (!activeP) return false;
    if (!this.resolveActiveConnectionForLegacyMutation(activeP, sourceId, targetId, connectionId)) {
      return false;
    }

    const now = new Date().toISOString();
    let mutationApplied = false;

    const saved = await this.recordAndUpdateDurably(p => {
      const current = this.resolveActiveConnectionForLegacyMutation(p, sourceId, targetId, connectionId);
      if (!current) return p;

      mutationApplied = true;
      return {
        ...p,
        connections: p.connections.map(connection => connection.id === current.id
          ? { ...connection, deletedAt: now, updatedAt: now }
          : connection),
      };
    });

    return saved && mutationApplied;
  }

  /**
   * 更新连接内容（标题和描述）
   */
  updateConnectionContent(
    sourceId: string,
    targetId: string,
    title: string,
    description: string,
    connectionId?: string,
    relationKind?: NonNullable<Connection['relationKind']>,
  ): Promise<boolean> {
    return this.updateConnectionContentDurably(sourceId, targetId, title, description, connectionId, relationKind);
  }

  async updateConnectionContentDurably(
    sourceId: string,
    targetId: string,
    title: string,
    description: string,
    connectionId?: string,
    relationKind?: NonNullable<Connection['relationKind']>,
  ): Promise<boolean> {
    if (relationKind !== undefined && !connectionId) return false;
    const activeP = this.getActiveProject();
    if (!activeP) return false;
    if (!this.resolveActiveConnectionForLegacyMutation(activeP, sourceId, targetId, connectionId)) {
      return false;
    }

    const now = new Date().toISOString();
    let mutationApplied = false;

    const saved = await this.recordAndUpdateDurably(p => {
      const current = this.resolveActiveConnectionForLegacyMutation(p, sourceId, targetId, connectionId);
      if (!current) return p;

      mutationApplied = true;
      return {
        ...p,
        connections: p.connections.map(connection => connection.id === current.id
          ? { ...connection, title, description, ...(relationKind ? { relationKind } : {}), updatedAt: now }
          : connection),
      };
    });

    return saved && mutationApplied;
  }

  // ========== 私有辅助方法 ==========

  private getActiveProject(): Project | null {
    return this.projectState.activeProject();
  }

  private recordAndUpdateDurably(mutator: (project: Project) => Project): Promise<boolean> {
    return this.recorder.recordAndUpdateDurably(mutator, { updateType: 'structure' });
  }
}
