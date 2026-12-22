import type { Connection, Project, Task } from '../../../../models';
import { saveConflictWithNotification, type ConflictNotificationStorage } from '../../../../services/project-conflict-notification.helpers';
import { resolveRemoteVersionConflictEvidence } from '../../../../services/action-queue-operation-conflict.helpers';
import type { ConflictRecord } from '../../../../services/conflict-storage.helpers';
import type { RetryQueueItem } from './retry-queue.types';

export type RemoteConflictProjectLoader = (
  projectId: string,
  ownerUserId: string,
  minimumUpdatedAt?: string,
) => Promise<Project | null>;

/** A terminal replay may leave the queue only after conflict-center evidence is durable. */
export async function capturePermanentRetryConflict(
  item: RetryQueueItem,
  error: unknown,
  deps: {
    storage: ConflictNotificationStorage | null;
    project: Project | undefined;
    loadRemoteProject?: RemoteConflictProjectLoader;
    warn: (title: string, message: string) => void;
    isCurrent: () => boolean;
  },
): Promise<boolean | null> {
  if (item.type === 'blackbox') return null;
  const evidence = resolveRemoteVersionConflictEvidence(error, [
    'TASK_REMOTE_NEWER', 'TASK_REMOTE_TOMBSTONE_NEWER',
    'CONNECTION_REMOTE_NEWER', 'CONNECTION_REMOTE_TOMBSTONE_NEWER',
    'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
    'PROJECT_REMOTE_NEWER', 'PROJECT_REMOTE_TOMBSTONE_NEWER', 'SYNC_RPC_REMOTE_NEWER',
  ]);
  const original = (error as { originalError?: { errorType?: string; name?: string } })?.originalError;
  if (!evidence && original?.errorType !== 'VersionConflictError' && original?.name !== 'VersionConflictError') return null;
  if (!deps.storage || !deps.isCurrent() || !item.sourceUserId) return false;
  const projectId = item.type === 'project' ? item.data.id : item.projectId;
  if (!projectId) return false;
  const conflictedAt = new Date().toISOString();
  const current = item.type === 'project' ? item.data as Project : deps.project;
  const project: Project = current ? { ...current } : {
    id: projectId, name: '', description: '', createdDate: conflictedAt, tasks: [], connections: [],
  };
  const localEntity = item.data as Task | Connection;
  if (item.type === 'task' && item.operation === 'upsert') {
    project.tasks = [...(project.tasks ?? []).filter(task => task.id !== localEntity.id), localEntity as Task];
  }
  if (item.type === 'connection' && item.operation === 'upsert') {
    project.connections = [...(project.connections ?? []).filter(connection => connection.id !== localEntity.id), localEntity as Connection];
  }
  let remoteProject: Project | undefined;
  const minimumUpdatedAt = readRemoteUpdatedAt(evidence?.details);
  const hasOperationRemoteEntity = isRecord(evidence?.remoteEntity);
  if (deps.loadRemoteProject && deps.isCurrent() && (item.type === 'project' || !hasOperationRemoteEntity)) {
    const candidate = await deps.loadRemoteProject(projectId, item.sourceUserId, minimumUpdatedAt).catch(() => null);
    if (deps.isCurrent() && isCompleteProject(candidate, projectId, minimumUpdatedAt)) remoteProject = candidate;
  }
  const record: ConflictRecord = {
    projectId, ownerUserId: item.sourceUserId, localProject: project,
    conflictedAt, localVersion: project.version ?? 0, reason: 'version_mismatch', acknowledged: false,
    pendingTaskDeleteIds: item.taskIdsToDelete,
    pendingTaskDeleteBaseUpdatedAtMap: item.taskDeleteBaseUpdatedAtMap,
    ...(remoteProject ? { remoteProject, remoteSnapshotFresh: true, remoteVersion: remoteProject.version } : { remoteSnapshotFresh: false }),
    ...(item.type === 'project' ? {} : { operationConflicts: [{
      actionId: item.id, operationId: item.operationId,
      actionType: item.type === 'task' ? (item.operation === 'delete' ? 'task:delete' : 'task:update')
        : (item.operation === 'delete' ? 'connection:delete' : 'connection:update'),
      entityType: item.type, entityId: item.data.id, projectId, localEntity,
      remoteEntity: evidence?.remoteEntity, code: evidence?.code,
      message: evidence?.message ?? (error instanceof Error ? error.message : String(error)),
      details: evidence?.details, conflictedAt, reason: evidence?.reason ?? 'version_mismatch',
    }] }),
  };
  const saved = await saveConflictWithNotification(
    record,
    deps.storage,
    deps.warn,
    deps.isCurrent,
    { pendingTaskDeleteIntent: item.type === 'project' ? 'replace' : 'preserve' },
  );
  return saved && deps.isCurrent();
}

function readRemoteUpdatedAt(details: unknown): string | undefined {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const value = (details as Record<string, unknown>)['remoteUpdatedAt'];
  return typeof value === 'string' ? value : undefined;
}

function isCompleteProject(project: Project | null, projectId: string, minimumUpdatedAt?: string): project is Project {
  if (!project || project.id !== projectId || typeof project.name !== 'string'
    || typeof project.description !== 'string' || !Array.isArray(project.tasks) || !Array.isArray(project.connections)) return false;
  if (!project.tasks.every(task => typeof task?.id === 'string' && typeof task.content === 'string')) return false;
  if (!project.connections.every(connection => typeof connection?.id === 'string'
    && typeof connection.source === 'string' && typeof connection.target === 'string')) return false;
  const remoteTime = Date.parse(project.updatedAt ?? '');
  if (!Number.isFinite(remoteTime)) return false;
  if (!minimumUpdatedAt) return true;
  const minimumTime = Date.parse(minimumUpdatedAt);
  return Number.isFinite(remoteTime) && Number.isFinite(minimumTime) && remoteTime >= minimumTime;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
