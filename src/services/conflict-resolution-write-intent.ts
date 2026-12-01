import type { Connection, Project, Task } from '../models';

type TimestampedEntity = Pick<Task | Connection, 'updatedAt' | 'deletedAt'>;

/** Prepare one explicit user decision before the durable operation payload is finalized.
 * The result is persisted once and replayed unchanged; source conflict evidence is untouched.
 */
export function prepareConflictResolutionWriteIntent(
  project: Project,
  remoteProject: Project | undefined,
  decisionTime: Date,
  preserveRemoteSelections = false,
): Project {
  // A conflict choice does not authorize restoring a remotely deleted project.
  if (remoteProject?.deletedAt && !project.deletedAt) return project;

  const decisionMs = decisionTime.getTime();
  const timestamp = (remoteUpdatedAt?: string): string => {
    const remoteMs = remoteUpdatedAt ? Date.parse(remoteUpdatedAt) : Number.NaN;
    return new Date(Math.max(decisionMs, Number.isFinite(remoteMs) ? remoteMs : decisionMs)).toISOString();
  };
  const stamp = <T extends TimestampedEntity>(entity: T, remote?: T): T => {
    // A timestamp refresh must never turn a conflict choice into an implicit restore.
    if (remote?.deletedAt && !entity.deletedAt) return entity;
    if (preserveRemoteSelections && remote
      && (entity === remote || JSON.stringify(entity) === JSON.stringify(remote))) return entity;
    return { ...entity, updatedAt: timestamp(remote?.updatedAt) };
  };
  const remoteTasks = new Map((remoteProject?.tasks ?? []).map(task => [task.id, task]));
  const remoteConnections = new Map((remoteProject?.connections ?? []).map(connection => [connection.id, connection]));
  return {
    ...project,
    updatedAt: timestamp(remoteProject?.updatedAt),
    tasks: project.tasks.map(task => stamp(task, remoteTasks.get(task.id))),
    connections: project.connections.map(connection => stamp(connection, remoteConnections.get(connection.id))),
  };
}
