import type { Project } from '../models';
import type { TaskDeleteBaseUpdatedAtMap } from './action-queue.types';
import type { ProjectSessionContext } from './project-operation-conflict.types';

type ProjectValidator = (project: Project) => Project;

export function createProjectSessionContext(
  ownerUserId: string | null,
  sessionGeneration: number,
): ProjectSessionContext {
  return { ownerUserId, sessionGeneration };
}

export function canSettleStaleProjectLocally(
  context: ProjectSessionContext,
  currentUserId: string | null,
): boolean {
  return !!context.ownerUserId && context.ownerUserId === currentUserId;
}

export interface ResolvedProjectMergeOptions {
  version?: number;
  pendingSync: boolean;
}

export function mergeResolvedProjectState(
  current: Project,
  project: Project,
  options: ResolvedProjectMergeOptions,
): Project {
  return {
    ...current,
    ...project,
    version: options.version ?? project.version,
    syncSource: 'synced',
    pendingSync: options.pendingSync,
  };
}

export function settleProjectSyncState(
  current: Project,
  options: ResolvedProjectMergeOptions,
): Project {
  return {
    ...current,
    version: options.version ?? current.version,
    syncSource: 'synced',
    pendingSync: options.pendingSync,
  };
}

export function normalizeProjectForConflictComparison(
  project: Project,
  validateAndRebalance: ProjectValidator,
): string {
  return JSON.stringify({
    ...validateAndRebalance(project),
    updatedAt: undefined,
    version: undefined,
    pendingSync: undefined,
    syncSource: undefined,
  });
}

export function removePendingTaskDeletesFromProject(
  project: Project,
  pendingTaskDeleteIds: string[],
  validateAndRebalance: ProjectValidator,
): Project {
  if (pendingTaskDeleteIds.length === 0) {
    return project;
  }

  const deletedTaskIds = new Set(pendingTaskDeleteIds);
  return validateAndRebalance({
    ...project,
    tasks: project.tasks.filter(task => !deletedTaskIds.has(task.id)),
    connections: project.connections.filter(connection =>
      !deletedTaskIds.has(connection.source) && !deletedTaskIds.has(connection.target)
    ),
  });
}

export function pickTaskDeleteBaseUpdatedAtMap(
  taskDeleteBaseUpdatedAtMap: TaskDeleteBaseUpdatedAtMap | undefined,
  taskIds: string[],
): TaskDeleteBaseUpdatedAtMap | undefined {
  if (!taskDeleteBaseUpdatedAtMap) {
    return undefined;
  }

  const picked: TaskDeleteBaseUpdatedAtMap = {};
  for (const taskId of taskIds) {
    if (Object.prototype.hasOwnProperty.call(taskDeleteBaseUpdatedAtMap, taskId)) {
      picked[taskId] = taskDeleteBaseUpdatedAtMap[taskId] ?? null;
    }
  }

  return Object.keys(picked).length > 0 ? picked : undefined;
}

const CONFLICT_PROJECT_SYNC_FIELDS = new Set(['updatedAt', 'version', 'pendingSync', 'syncSource']);
const CONFLICT_TASK_SYNC_FIELDS = new Set([
  'updatedAt', 'structureToken', 'structureRevision', 'shortId', 'displayId', 'hasIncompleteTask',
]);
const CONFLICT_CONNECTION_SYNC_FIELDS = new Set(['updatedAt']);

function conflictContentRecord(value: object, ignored: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => !ignored.has(key) && item != null)
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

function stableConflictContentJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableConflictContentJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableConflictContentJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function conflictContentComparable(project: Project): unknown {
  if (!Array.isArray(project.tasks) || !Array.isArray(project.connections)) return null;
  const byId = (left: unknown, right: unknown): number => {
    const leftId = left && typeof left === 'object' ? (left as { id?: unknown }).id : undefined;
    const rightId = right && typeof right === 'object' ? (right as { id?: unknown }).id : undefined;
    return String(leftId ?? '').localeCompare(String(rightId ?? ''));
  };
  return {
    ...conflictContentRecord(project, CONFLICT_PROJECT_SYNC_FIELDS),
    tasks: project.tasks
      .map(task => conflictContentRecord(task, CONFLICT_TASK_SYNC_FIELDS))
      .sort(byId),
    connections: project.connections
      .map(connection => conflictContentRecord(connection, CONFLICT_CONNECTION_SYNC_FIELDS))
      .sort(byId),
  };
}

/**
 * Proves that two project snapshots carry the same substantive content while
 * ignoring only sync/derived bookkeeping. Any project metadata, task business
 * field or connection difference fails closed. Conflict history lives outside
 * Project and is retained by the durable settlement path rather than discarded.
 */
export function isConflictProjectContentAligned(local: Project, remote: Project): boolean {
  try {
    const left = conflictContentComparable(local);
    const right = conflictContentComparable(remote);
    return left !== null && right !== null
      && stableConflictContentJson(left) === stableConflictContentJson(right);
  } catch {
    return false;
  }
}
