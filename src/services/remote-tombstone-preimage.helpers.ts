import type { Connection, Project, Task } from '../models';
import { sha256HexSync } from '../utils/sha256-sync';

/**
 * Exact local deletion preimage for a remote-tombstone acceptance.
 *
 * The digest covers only entities that the accept operation may mutate:
 * target tasks, incident connections, and direct children whose parent will
 * be reparented. Unrelated project changes do not invalidate it.
 */
export interface RemoteTombstonePreimage {
  schemaVersion: 1;
  projectId: string;
  /** `sha256:<hex>` over the canonical entity projection below. */
  digest: string;
  taskIds: string[];
  missingTaskIds: string[];
  connectionIds: string[];
  childTaskIds: string[];
  tasks: Task[];
  connections: Connection[];
  childTasks: Task[];
}

export type RemoteTombstonePreimageErrorCode =
  | 'REMOTE_TOMBSTONE_PREIMAGE_EMPTY_TARGETS';

export class RemoteTombstonePreimageError extends Error {
  readonly name = 'RemoteTombstonePreimageError';

  constructor(readonly code: RemoteTombstonePreimageErrorCode, message: string) {
    super(message);
  }
}

export function captureRemoteTombstonePreimage(
  project: Project,
  taskIds: readonly string[],
): RemoteTombstonePreimage {
  const targetTaskIds = [...new Set(taskIds
    .filter((taskId): taskId is string => typeof taskId === 'string' && taskId.length > 0))]
    .sort();
  if (targetTaskIds.length === 0) {
    throw new RemoteTombstonePreimageError(
      'REMOTE_TOMBSTONE_PREIMAGE_EMPTY_TARGETS',
      'remote tombstone preimage requires at least one target task',
    );
  }

  const taskById = new Map((project.tasks ?? []).map(task => [task.id, task]));
  const missingTaskIds = targetTaskIds.filter(taskId => !taskById.has(taskId));
  const targetSet = new Set(targetTaskIds);
  const tasks = targetTaskIds
    .filter(taskId => taskById.has(taskId))
    .map(taskId => clonePlain(taskById.get(taskId)!));
  const connections = [...(project.connections ?? [])]
    .filter(connection => targetSet.has(connection.source) || targetSet.has(connection.target))
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(connection => clonePlain(connection));
  const childTasks = [...(project.tasks ?? [])]
    .filter(task => !!task.parentId && targetSet.has(task.parentId) && !targetSet.has(task.id))
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(task => clonePlain(task));

  const canonicalProjection = {
    schemaVersion: 1 as const,
    projectId: project.id,
    taskIds: targetTaskIds,
    missingTaskIds,
    tasks,
    connections,
    childTasks,
  };
  const digest = `sha256:${sha256HexSync(canonicalStableJson(canonicalProjection))}`;

  return {
    ...canonicalProjection,
    digest,
    taskIds: targetTaskIds,
    missingTaskIds,
    connectionIds: connections.map(connection => connection.id),
    childTaskIds: childTasks.map(task => task.id),
  };
}

function clonePlain<T>(value: T): T {
  const clone = globalThis.structuredClone;
  return clone ? clone(value) : JSON.parse(JSON.stringify(value)) as T;
}

function canonicalStableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalStableJson(item)).join(',')}]`;
  if (value === null || value === undefined) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonical preimage requires finite numbers');
    return JSON.stringify(value);
  }
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type !== 'object') throw new Error(`canonical preimage does not support ${type}`);
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(key =>
    `${JSON.stringify(key)}:${canonicalStableJson(object[key])}`).join(',')}}`;
}
