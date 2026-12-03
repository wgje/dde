/**
 * 冲突解决后待删除任务的回放（从 ProjectOperationConflictService 下切）。
 *
 * 逐条删除，每次删除前后校验会话 fence；会话过期时把剩余任务写回原 owner 队列，
 * 保证“已确认的删除”不会因为登录态切换而丢失。
 */
import type { Project } from '../models';
import type { TaskDeleteBaseUpdatedAtMap } from './action-queue.types';
import { createPendingTaskDeleteOperationId } from './project-operation-conflict-pending-task-deletes';

export interface PendingTaskDeleteHandoffResult {
  ok: boolean;
  actionId?: string;
}

export interface PendingTaskDeleteReplayDeps {
  isSessionCurrent: (stage: string, projectId: string) => boolean;
  deleteTask: (
    taskId: string,
    projectId: string,
    ownerUserId: string | undefined,
    skipLocalRemoval: boolean,
    baseUpdatedAt: string | null | undefined,
    operationId: string,
  ) => Promise<boolean>;
  handoffRemaining: (
    project: Project,
    taskIds: string[],
    baseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap,
  ) => Promise<PendingTaskDeleteHandoffResult>;
  warn: (message: string, context: Record<string, unknown>) => void;
}

export async function replayPendingTaskDeletes(
  project: Project,
  pendingTaskDeleteIds: string[],
  ownerUserId: string | null,
  pendingTaskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined,
  deps: PendingTaskDeleteReplayDeps,
): Promise<PendingTaskDeleteHandoffResult & { sessionStale: boolean }> {
  if (pendingTaskDeleteIds.length === 0) return { ok: true, sessionStale: false };

  for (let index = 0; index < pendingTaskDeleteIds.length; index++) {
    const remaining = pendingTaskDeleteIds.slice(index);
    if (!deps.isSessionCurrent('resolveConflict:replayPendingTaskDeletes', project.id)) {
      return { ...await deps.handoffRemaining(project, remaining, pendingTaskDeleteBaseUpdatedAtMap), sessionStale: true };
    }
    const taskId = remaining[0];
    const hasBase = !!pendingTaskDeleteBaseUpdatedAtMap
      && Object.prototype.hasOwnProperty.call(pendingTaskDeleteBaseUpdatedAtMap, taskId);
    const baseUpdatedAt = hasBase ? pendingTaskDeleteBaseUpdatedAtMap[taskId] ?? null : undefined;
    const deleted = await deps.deleteTask(
      taskId, project.id, ownerUserId ?? undefined, false, baseUpdatedAt,
      createPendingTaskDeleteOperationId(project, taskId, ownerUserId, baseUpdatedAt),
    );
    if (!deleted) {
      deps.warn('冲突解决后待删除任务未立即完成，已交由补偿链路接管', {
        projectId: project.id, taskId, userId: ownerUserId,
      });
    }
    if (!deps.isSessionCurrent('resolveConflict:after-pending-task-delete', project.id)) {
      return {
        ...await deps.handoffRemaining(project, remaining.slice(1), pendingTaskDeleteBaseUpdatedAtMap),
        sessionStale: true,
      };
    }
  }
  return { ok: true, sessionStale: false };
}
