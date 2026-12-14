/**
 * 冲突解决相关类型定义
 * 从 conflict-resolution.service.ts 提取
 */

import { Project } from '../models';

/**
 * 冲突解决策略（LWW 简化版）
 * - local: 使用本地版本（用户刚编辑的内容）
 * - remote: 使用远程版本（其他设备的内容）
 * - merge: 智能合并（保留双方新增的任务，冲突时本地优先）
 */
export type ConflictResolutionStrategy = 'local' | 'remote' | 'merge';

/**
 * 单个任务的冲突保留策略
 */
export type TaskResolutionChoice = 'local' | 'remote';

/** 单条连接的显式保留侧。v1 身份冲突不允许保留两边。 */
export type ConnectionResolutionChoice = 'local' | 'remote';

/**
 * 逐任务 / 逐连接冲突解决计划
 *
 * 用于把“系统建议 + 用户覆写”转成稳定的实体级决议，
 * 确保最终落盘结果与 UI 展示一致。
 */
export interface ConflictResolutionPlan {
  taskChoices: Record<string, TaskResolutionChoice>;
  /**
   * 以 connection.id 为键的显式侧选择。
   * 只有跨侧身份冲突需要它；键必须真实存在于所选侧，否则计划 fail-closed。
   */
  connectionChoices?: Record<string, ConnectionResolutionChoice>;
  appliedBy?: 'system' | 'user' | 'mixed';
}

/**
 * 合并结果
 */
export interface ConflictFieldEvidence {
  entityType: 'project' | 'task' | 'connection';
  entityId: string;
  field: string;
  localValue: string;
  remoteValue: string;
  localUpdatedAt?: string | null;
  remoteUpdatedAt?: string | null;
  baseUpdatedAt?: string | null;
  baseEvidence: 'unavailable';
  valueTruncated: boolean;
  source: 'project-sync';
}

export interface MergeResult {
  project: Project;
  issues: string[];
  conflictCount: number;
}
