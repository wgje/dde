/**
 * 结构操作栅栏的队列写入门（task/connection 单实体 replay 与整图 direct sync 共用）。
 *
 * 同一 owner/project 存在 pending 或 in-flight 的 keep-children / restore 结构计划时，
 * 普通 mirror 写入不得改写该计划依赖的 preimage。门只返回判定，不修改 action
 * payload/operationId；调用方必须用 deferRetry 延后，保留原始队列证据等待回放。
 */
import { isStructuralTaskPayload, type QueuedAction } from './action-queue.types';
import {
  collectStructuralFenceFootprint,
  hasStructuralFenceIds,
  hasUnknownStructuralCoverage,
  isConnectionFenced,
  isTaskFenced,
  type StructuralFenceFootprint,
} from './project-save-structural-fence';

export interface StructuralQueueWriteGateSource {
  /**
   * 首选判定：owner 存储未加载、owner 不匹配或存在无 project 归属的写时必须返回
   * unknown。具体 ActionQueueService 始终提供此方法。
   */
  getProjectPendingWriteState?: (
    projectId: string,
    ownerUserId: string,
  ) => 'unknown' | 'pending' | 'clear';
  /** 旧 harness/队列门面只暴露 pending 列表时作为回退证据。 */
  getPendingActionsForProject?: (projectId: string) => QueuedAction[];
}

export type StructuralQueueWriteGate =
  | { state: 'clear' }
  | { state: 'fenced'; footprint: StructuralFenceFootprint }
  | { state: 'unknown' };

export function resolveStructuralQueueWriteGate(
  queue: StructuralQueueWriteGateSource,
  projectId: unknown,
  ownerUserId: unknown,
): StructuralQueueWriteGate {
  if (!isNonEmptyString(projectId) || !isNonEmptyString(ownerUserId)) return { state: 'unknown' };

  const pendingState = queue.getProjectPendingWriteState?.(projectId, ownerUserId);
  if (pendingState === 'unknown') {
    return { state: 'unknown' };
  }
  if (typeof queue.getPendingActionsForProject !== 'function') {
    // 有状态 API 且判定 clear 时不需要枚举；任何其他情况都缺少可判定证据。
    return pendingState === 'clear'
      ? { state: 'clear' }
      : { state: 'unknown' };
  }

  const footprint = collectStructuralFenceFootprint(
    queue.getPendingActionsForProject(projectId),
    { userId: ownerUserId, projectId },
  );
  // Structural evidence that cannot be fully enumerated must not collapse to clear,
  // even when the queue reports pending ordinary writes only.
  if (hasUnknownStructuralCoverage(footprint)) return { state: 'unknown' };
  if (hasStructuralFenceIds(footprint)) return { state: 'fenced', footprint };
  // Owner evidence is missing and no entity evidence exists: fail closed.
  if (footprint.hasUnresolvedOwner) return { state: 'unknown' };
  return { state: 'clear' };
}

/** 单实体 replay：只拦精确匹配的 task/connection；unknown 状态整体 fail closed。 */
export function isQueuedEntityWriteFenced(
  gate: StructuralQueueWriteGate,
  entity: { taskId?: unknown; connectionId?: unknown },
): boolean {
  if (gate.state === 'unknown') return true;
  if (gate.state === 'clear') return false;
  return (typeof entity.taskId === 'string' && entity.taskId.length > 0
      && isTaskFenced(gate.footprint, entity.taskId))
    || (typeof entity.connectionId === 'string' && entity.connectionId.length > 0
      && isConnectionFenced(gate.footprint, entity.connectionId));
}

/** 整图写入（project + 全部 task/connection）：任何非 clear 状态都不得开始。 */
export function isWholeProjectWriteFenced(gate: StructuralQueueWriteGate): boolean {
  return gate.state !== 'clear';
}

/** keep-children / restore 结算 action 自身必须放行，否则结构计划永远无法结算。 */
export function isStructuralSettlementPayload(payload: unknown): boolean {
  return isStructuralTaskPayload(payload);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}