import { Connection, Task } from '../models';

function getConnectionPairKey(sourceId: string, targetId: string): string {
  return `${sourceId}->${targetId}`;
}

/** The parentId relation is authoritative; connections are never inferred from it. */
export function buildActiveParentChildEdgeSet(tasks: Task[]): Set<string> {
  const edgeSet = new Set<string>();
  for (const task of tasks) {
    if (task.deletedAt || !task.parentId || task.parentId === task.id) continue;
    edgeSet.add(getConnectionPairKey(task.parentId, task.id));
  }
  return edgeSet;
}

/**
 * Kept for view-only callers. Persisted connections must not be deleted or
 * filtered from storage merely because their endpoints resemble a parentId.
 */
export function isParentChildDuplicateConnection(
  tasks: Task[],
  sourceId: string,
  targetId: string,
): boolean {
  return buildActiveParentChildEdgeSet(tasks).has(getConnectionPairKey(sourceId, targetId));
}

/** View projection only: never pass persisted connections here for import/normalize writes. */
export function filterParentChildDuplicateConnections(
  _tasks: Task[],
  connections: Connection[],
): Connection[] {
  return connections;
}

/** Persisted relations are preserved; view-only dedupe lives in the projection layer. */
export function softDeleteParentChildDuplicateConnections(
  _tasks: Task[],
  connections: Connection[],
  _now: string,
): Connection[] {
  return connections;
}
