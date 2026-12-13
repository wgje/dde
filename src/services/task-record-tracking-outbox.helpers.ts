import type { Connection, Project, Task } from '../models';
import type { EnqueueParams, TaskStructureTaskOnlyRestoreBinding } from './action-queue.types';
import type { TaskWriteIntent } from './sync-rpc-client.service';
import { TRACKED_CONNECTION_FIELDS, TRACKED_TASK_FIELDS } from './task-record-tracking-fields';
import {
  buildTaskStructureKeepChildrenPlan,
  buildTaskStructureRestorePlan,
  type TaskStructureKeepChildrenPlan,
  type TaskStructureRestorePlan,
} from './task-structure-keep-children-plan';

interface TaskRecordOutboxLogger {
  warn(message: string, data?: Record<string, unknown>): void;
  debug(message: string, data?: Record<string, unknown>): void;
}

export interface TaskRecordTrackingOutboxContext {
  sourceUserId: string | null | undefined;
  logger: TaskRecordOutboxLogger;
}

export interface CollectTaskRecordTrackingOutboxActionsInput {
  project: Project;
  beforeTaskMap: Map<string, Task>;
  beforeConnectionMap: Map<string, Connection>;
  sourceUserId: string | null | undefined;
  logger: TaskRecordOutboxLogger;
  structureRestore?: TaskStructureRestorePlan;
  structureTaskOnlyRestore?: TaskStructureTaskOnlyRestoreBinding;
}

export interface HasTaskRecordTrackingOutboxMutationsInput {
  project: Project;
  beforeTaskMap: Map<string, Task>;
  beforeConnectionMap: Map<string, Connection>;
  logger: TaskRecordOutboxLogger;
}

export interface HasMissingRecoverableTaskRecordTrackingOutboxIntentInput
  extends HasTaskRecordTrackingOutboxMutationsInput {
  outboxActions: EnqueueParams[];
}

export function collectTaskRecordTrackingOutboxActions({
  project,
  beforeTaskMap,
  beforeConnectionMap,
  sourceUserId,
  logger,
  structureRestore,
  structureTaskOnlyRestore,
}: CollectTaskRecordTrackingOutboxActionsInput): EnqueueParams[] {
  const structural = collectStructuralOutboxActions(
    project, beforeTaskMap, beforeConnectionMap, sourceUserId, logger, structureRestore, structureTaskOnlyRestore,
  );
  const ordinary = [
    ...collectTaskOutboxActions(project, beforeTaskMap, sourceUserId, logger),
    ...collectConnectionOutboxActions(project, beforeConnectionMap, sourceUserId, logger),
  ].filter(action => !isCoveredOrdinaryAction(action, structural));
  return [...structural.actions, ...ordinary];
}

interface StructuralOutboxResult {
  actions: EnqueueParams[];
  coveredTaskIds: Set<string>;
  coveredConnectionIds: Set<string>;
}

function collectStructuralOutboxActions(
  project: Project,
  beforeTaskMap: Map<string, Task>,
  beforeConnectionMap: Map<string, Connection>,
  sourceUserId: string | null | undefined,
  logger: TaskRecordOutboxLogger,
  structureRestore?: TaskStructureRestorePlan,
  structureTaskOnlyRestore?: TaskStructureTaskOnlyRestoreBinding,
): StructuralOutboxResult {
  const beforeProject: Project = {
    ...project,
    tasks: [...beforeTaskMap.values()],
    connections: [...beforeConnectionMap.values()],
  };
  const actions: EnqueueParams[] = [];
  const coveredTaskIds = new Set<string>();
  const coveredConnectionIds = new Set<string>();

  for (const task of project.tasks) {
    const beforeTask = beforeTaskMap.get(task.id);
    if (!beforeTask) continue;
    const beforeReceipt = beforeTask.deletedMeta?.structureRecovery ?? null;
    const afterReceipt = task.deletedMeta?.structureRecovery ?? null;

    if (!beforeTask.deletedAt && !!task.deletedAt && !beforeReceipt && afterReceipt) {
      let plan: TaskStructureKeepChildrenPlan | null;
      try {
        plan = buildTaskStructureKeepChildrenPlan({
          beforeProject, afterProject: project, deletedTaskId: task.id,
        });
      } catch (error) {
        logger.warn('keep-children outbox plan rejected', { projectId: project.id, taskId: task.id, error });
        throw error;
      }
      if (!plan) continue;
      coveredTaskIds.add(task.id);
      for (const member of plan.members) coveredTaskIds.add(member.taskId);
      for (const connectionId of plan.connectionIds) coveredConnectionIds.add(connectionId);
      actions.push({
        type: 'delete',
        entityType: 'task',
        entityId: task.id,
        // Same-source binding: the 110 manifest is keyed by the local recovery
        // receipt operation id. A regenerated queue id would orphan restore lookup.
        operationId: afterReceipt.operationId,
        payload: {
          taskId: task.id,
          projectId: project.id,
          sourceUserId: sourceUserId ?? undefined,
          baseUpdatedAt: beforeTask.updatedAt,
          structureKeepChildren: plan,
        },
      });
      continue;
    }

    const explicitTaskOnly = structureTaskOnlyRestore
      && !!beforeTask.deletedAt && !task.deletedAt
      && sameUuidIdentity(structureTaskOnlyRestore.deletedTaskId, task.id)
      && beforeTask.deletedAt === structureTaskOnlyRestore.expectedDeletedAt
      && (!beforeReceipt || sameUuidIdentity(beforeReceipt.operationId, structureTaskOnlyRestore.operationId))
      ? structureTaskOnlyRestore
      : null;

    if (structureTaskOnlyRestore && beforeTask.deletedAt && !task.deletedAt && !explicitTaskOnly) {
      throw new Error('task-only restore binding does not match the local lifecycle');
    }

    if (explicitTaskOnly) {
      if (project.syncSource === 'local-only') continue;
      coveredTaskIds.add(task.id);
      actions.push({
        type: 'update',
        entityType: 'task',
        entityId: task.id,
        payload: {
          task,
          projectId: project.id,
          sourceUserId: sourceUserId ?? undefined,
          writeIntent: 'task_soft_delete',
          structureTaskOnlyRestore: explicitTaskOnly,
        },
      });
      continue;
    }

    const explicitRestore = structureRestore
      && !beforeReceipt && !afterReceipt
      && !!beforeTask.deletedAt && !task.deletedAt
      && sameUuidIdentity(structureRestore.deletedTaskId, task.id)
      ? structureRestore
      : null;

    if (!!beforeTask.deletedAt && !task.deletedAt
      && ((beforeReceipt && !afterReceipt) || explicitRestore)) {
      let plan: TaskStructureRestorePlan;
      try {
        plan = explicitRestore ?? buildTaskStructureRestorePlan({
          beforeProject, afterProject: project, deletedTaskId: task.id,
        });
      } catch (error) {
        logger.warn('keep-children restore outbox plan rejected', { projectId: project.id, taskId: task.id, error });
        throw error;
      }
      for (const member of plan.members) coveredTaskIds.add(member.taskId);
      for (const connectionId of plan.connectionIds) coveredConnectionIds.add(connectionId);
      actions.push({
        type: 'update',
        entityType: 'task',
        entityId: task.id,
        payload: {
          task,
          projectId: project.id,
          sourceUserId: sourceUserId ?? undefined,
          writeIntent: 'task_structure_update',
          structureRestore: plan,
        },
      });
    }
  }

  return { actions, coveredTaskIds, coveredConnectionIds };
}

function isCoveredOrdinaryAction(action: EnqueueParams, structural: StructuralOutboxResult): boolean {
  if (action.entityType === 'connection') {
    return structural.coveredConnectionIds.has(action.entityId);
  }
  if (action.entityType !== 'task' || !structural.coveredTaskIds.has(action.entityId)) return false;
  if (action.type === 'create') return false;
  if (action.type === 'delete') return true;
  const writeIntent = (action.payload as { writeIntent?: string }).writeIntent;
  return writeIntent !== 'task_text_update' && writeIntent !== 'task_attachment_update';
}

export function buildTaskRecordTrackingTaskOutboxAction(
  project: Project,
  type: 'create' | 'update',
  task: Task,
  context: TaskRecordTrackingOutboxContext,
): EnqueueParams | null {
  return buildTaskOutboxAction(project, type, task, context.sourceUserId, context.logger);
}

export function buildTaskRecordTrackingTaskDeleteOutboxAction(
  project: Project,
  taskId: string,
  baseUpdatedAt: string | null | undefined,
  context: TaskRecordTrackingOutboxContext,
): EnqueueParams | null {
  return buildTaskDeleteOutboxAction(project, taskId, context.sourceUserId, context.logger, baseUpdatedAt);
}

export function buildTaskRecordTrackingConnectionOutboxAction(
  project: Project,
  type: 'create' | 'update' | 'delete',
  connection: Connection,
  context: TaskRecordTrackingOutboxContext,
): EnqueueParams | null {
  return buildConnectionOutboxAction(project, type, connection, context.sourceUserId, context.logger);
}

export function hasTaskRecordTrackingOutboxMutations({
  project,
  beforeTaskMap,
  beforeConnectionMap,
  logger,
}: HasTaskRecordTrackingOutboxMutationsInput): boolean {
  if (project.syncSource === 'local-only') {
    return false;
  }

  const afterTaskIds = new Set<string>();
  for (const task of project.tasks) {
    afterTaskIds.add(task.id);
    const beforeTask = beforeTaskMap.get(task.id);
    if (!beforeTask || getTaskRecordChangedFields(beforeTask, task).length > 0) {
      return true;
    }
  }

  for (const taskId of beforeTaskMap.keys()) {
    if (!afterTaskIds.has(taskId)) {
      return true;
    }
  }

  return hasTrackedConnectionMutations(project, beforeConnectionMap, logger);
}

export function hasMissingRecoverableTaskRecordTrackingOutboxIntent({
  project,
  beforeTaskMap,
  beforeConnectionMap,
  outboxActions,
  logger,
}: HasMissingRecoverableTaskRecordTrackingOutboxIntentInput): boolean {
  return outboxActions.length === 0 && hasTaskRecordTrackingOutboxMutations({
    project,
    beforeTaskMap,
    beforeConnectionMap,
    logger,
  });
}

export function createTaskRecordTrackingConnectionTombstone(connection: Connection): Connection {
  return createConnectionTombstone(connection);
}

export function getTaskRecordChangedFields(before: Task, after: Task): string[] {
  const fields = TRACKED_TASK_FIELDS.filter(field => before[field] !== after[field]);

  if (stringArrayChanged(before.tags, after.tags)) fields.push('tags');
  if (attachmentsChanged(before, after)) fields.push('attachments');
  if (jsonFieldChanged(before.attentionMeta ?? null, after.attentionMeta ?? null)) {
    fields.push('attentionMeta');
  }

  return fields;
}

function collectTaskOutboxActions(
  project: Project,
  beforeTaskMap: Map<string, Task>,
  sourceUserId: string | null | undefined,
  logger: TaskRecordOutboxLogger,
): EnqueueParams[] {
  const actions: EnqueueParams[] = [];
  const afterTaskIds = new Set<string>();

  for (const task of project.tasks) {
    afterTaskIds.add(task.id);
    const beforeTask = beforeTaskMap.get(task.id);
    const action = !beforeTask
      ? buildTaskOutboxAction(project, 'create', task, sourceUserId, logger)
      : buildChangedTaskOutboxAction(project, beforeTask, task, sourceUserId, logger);
    if (action) actions.push(action);
  }

  for (const [taskId, beforeTask] of beforeTaskMap) {
    if (!afterTaskIds.has(taskId)) {
      const action = buildTaskDeleteOutboxAction(project, taskId, sourceUserId, logger, beforeTask.updatedAt);
      if (action) actions.push(action);
    }
  }

  return actions;
}

function buildChangedTaskOutboxAction(
  project: Project,
  beforeTask: Task,
  task: Task,
  sourceUserId: string | null | undefined,
  logger: TaskRecordOutboxLogger,
): EnqueueParams | null {
  const changedFields = getTaskRecordChangedFields(beforeTask, task);
  if (changedFields.length === 0) return null;

  return !beforeTask.deletedAt && !!task.deletedAt
    ? buildTaskDeleteOutboxAction(project, task.id, sourceUserId, logger, beforeTask.updatedAt)
    : buildTaskOutboxAction(
      project,
      'update',
      task,
      sourceUserId,
      logger,
      resolveTaskRecordWriteIntent(changedFields),
    );
}

function resolveTaskRecordWriteIntent(changedFields: string[]): TaskWriteIntent {
  const hasOnly = (allowed: string[]): boolean => changedFields.every(field => allowed.includes(field));
  if (hasOnly(['attachments'])) return 'task_attachment_update';
  if (hasOnly(['title', 'content'])) return 'task_text_update';
  if (hasOnly(['stage', 'parentId', 'parent_id', 'order', 'rank', 'x', 'y'])) {
    return 'task_structure_update';
  }
  if (changedFields.includes('deletedAt') || changedFields.includes('deleted_at')) {
    return 'task_soft_delete';
  }
  return 'task_full_upsert';
}

function buildTaskOutboxAction(
  project: Project,
  type: 'create' | 'update',
  task: Task,
  sourceUserId: string | null | undefined,
  logger: TaskRecordOutboxLogger,
  writeIntent: TaskWriteIntent = 'task_full_upsert',
): EnqueueParams | null {
  if (!sourceUserId) {
    logger.warn('任务变更未写入 ActionQueue：用户认证状态尚未就绪', {
      projectId: project.id,
      taskId: task.id,
      type,
    });
    return null;
  }

  if (project.syncSource === 'local-only') {
    logger.debug('local-only 项目跳过任务 ActionQueue 入队', {
      projectId: project.id,
      taskId: task.id,
      type,
    });
    return null;
  }

  return {
    type,
    entityType: 'task',
    entityId: task.id,
    payload: {
      task,
      projectId: project.id,
      sourceUserId,
      writeIntent,
    },
  };
}

function buildTaskDeleteOutboxAction(
  project: Project,
  taskId: string,
  sourceUserId: string | null | undefined,
  logger: TaskRecordOutboxLogger,
  baseUpdatedAt?: string | null,
): EnqueueParams | null {
  if (!sourceUserId) {
    logger.warn('任务删除未写入 ActionQueue：用户认证状态尚未就绪', {
      projectId: project.id,
      taskId,
    });
    return null;
  }

  if (project.syncSource === 'local-only') {
    logger.debug('local-only 项目跳过任务删除 ActionQueue 入队', {
      projectId: project.id,
      taskId,
    });
    return null;
  }

  return {
    type: 'delete',
    entityType: 'task',
    entityId: taskId,
    payload: {
      taskId,
      projectId: project.id,
      sourceUserId,
      baseUpdatedAt,
    },
  };
}

function collectConnectionOutboxActions(
  project: Project,
  beforeConnectionMap: Map<string, Connection>,
  sourceUserId: string | null | undefined,
  logger: TaskRecordOutboxLogger,
): EnqueueParams[] {
  const actions: EnqueueParams[] = [];
  const afterConnectionMap = new Map<string, Connection>();

  for (const connection of project.connections) {
    if (!connection.id) continue;

    afterConnectionMap.set(connection.id, connection);
    const beforeConnection = beforeConnectionMap.get(connection.id);
    if (!beforeConnection) {
      const action = buildConnectionOutboxAction(project, 'create', connection, sourceUserId, logger);
      if (action) actions.push(action);
      continue;
    }

    if (hasTrackedConnectionFieldChanged(beforeConnection, connection)) {
      const action = buildConnectionOutboxAction(
        project,
        !beforeConnection.deletedAt && !!connection.deletedAt ? 'delete' : 'update',
        connection,
        sourceUserId,
        logger,
      );
      if (action) actions.push(action);
    }
  }

  for (const [connectionId, beforeConnection] of beforeConnectionMap) {
    if (!afterConnectionMap.has(connectionId)) {
      const action = buildConnectionOutboxAction(
        project,
        'delete',
        createConnectionTombstone(beforeConnection),
        sourceUserId,
        logger,
      );
      if (action) actions.push(action);
    }
  }

  return actions;
}

function buildConnectionOutboxAction(
  project: Project,
  type: 'create' | 'update' | 'delete',
  connection: Connection,
  sourceUserId: string | null | undefined,
  logger: TaskRecordOutboxLogger,
): EnqueueParams | null {
  if (!sourceUserId) {
    logger.warn('连接变更未写入 ActionQueue：用户认证状态尚未就绪', {
      projectId: project.id,
      connectionId: connection.id,
      type,
    });
    return null;
  }

  if (project.syncSource === 'local-only') {
    logger.debug('local-only 项目跳过连接 ActionQueue 入队', {
      projectId: project.id,
      connectionId: connection.id,
      type,
    });
    return null;
  }

  return {
    type,
    entityType: 'connection',
    entityId: connection.id,
    payload: {
      connection,
      projectId: project.id,
      sourceUserId,
    },
  };
}

export function hasTrackedConnectionFieldChanged(before: Connection, after: Connection): boolean {
  return TRACKED_CONNECTION_FIELDS.some(field => before[field] !== after[field]);
}

function hasTrackedConnectionMutations(
  project: Project,
  beforeConnectionMap: Map<string, Connection>,
  logger: TaskRecordOutboxLogger,
): boolean {
  const afterConnectionMap = new Map<string, Connection>();
  for (const connection of project.connections) {
    if (!connection.id) continue;

    afterConnectionMap.set(connection.id, connection);
    const beforeConnection = beforeConnectionMap.get(connection.id);
    if (!beforeConnection || hasTrackedConnectionFieldChanged(beforeConnection, connection)) {
      return true;
    }
  }

  for (const connectionId of beforeConnectionMap.keys()) {
    if (!afterConnectionMap.has(connectionId)) {
      logger.debug('检测到连接删除需要写入 ActionQueue', {
        projectId: project.id,
        connectionId,
      });
      return true;
    }
  }

  return false;
}

function createConnectionTombstone(connection: Connection): Connection {
  const deletedAt = connection.deletedAt ?? new Date().toISOString();
  return {
    ...connection,
    deletedAt,
    updatedAt: deletedAt,
  };
}

function sameUuidIdentity(left: string | null | undefined, right: string | null | undefined): boolean {
  return typeof left === 'string' && typeof right === 'string'
    && left.toLowerCase() === right.toLowerCase();
}

function stringArrayChanged(before?: string[], after?: string[]): boolean {
  return (before?.length ?? 0) !== (after?.length ?? 0) ||
    (before ?? []).some((value, index) => value !== (after ?? [])[index]);
}

function attachmentsChanged(before: Task, after: Task): boolean {
  return (before.attachments?.length ?? 0) !== (after.attachments?.length ?? 0) ||
    (before.attachments ?? []).some((attachment, index) => attachment.id !== (after.attachments ?? [])[index]?.id);
}

function jsonFieldChanged(before: unknown, after: unknown): boolean {
  return JSON.stringify(before) !== JSON.stringify(after);
}
