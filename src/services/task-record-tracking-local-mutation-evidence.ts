import type { Connection, Project, Task } from '../models';
import type { EnqueueParams } from './action-queue.types';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import type { QueueBackupLocalMutationIntentInput } from './queue-backup-local-mutation-journal';

/** O(project entities + changed actions), retaining only changed entities in the journal. */
export function buildTaskRecordLocalMutationEvidence(input: {
  project: Project;
  beforeTasks: ReadonlyMap<string, Task>;
  beforeConnections: ReadonlyMap<string, Connection>;
  actions: EnqueueParams[];
}): Pick<QueueBackupLocalMutationIntentInput, 'projectIds' | 'touchedEntities' | 'structuralReceiptBindings' | 'baseline'> {
  const tasks = new Map(input.project.tasks.map(task => [task.id, task]));
  const connections = new Map(input.project.connections.map(connection => [connection.id, connection]));
  const seen = new Set<string>();
  const touchedEntities: QueueBackupLocalMutationIntentInput['touchedEntities'][number][] = [];
  for (const action of input.actions) {
    const key = `${action.entityType}:${action.entityId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const before = action.entityType === 'task' ? input.beforeTasks.get(action.entityId)
      : action.entityType === 'connection' ? input.beforeConnections.get(action.entityId) : null;
    const after = action.entityType === 'task' ? tasks.get(action.entityId)
      : action.entityType === 'connection' ? connections.get(action.entityId) : null;
    touchedEntities.push({ entityType: action.entityType, entityId: action.entityId,
      before: before ?? null, after: after ?? null, structuralReceiptBindings: action.entityType === 'task'
        ? [{ taskId: action.entityId, before: (before as Task | undefined)?.deletedMeta?.structureRecovery ?? null,
          after: (after as Task | undefined)?.deletedMeta?.structureRecovery ?? null }] : [] });
  }
  return { projectIds: [input.project.id], touchedEntities, structuralReceiptBindings: touchedEntities.flatMap(entity => [...entity.structuralReceiptBindings]),
    baseline: canonicalizePersistedValue(touchedEntities.map(entity => ({ entityType: entity.entityType, entityId: entity.entityId, updatedAt: (entity.before as Task | Connection | null)?.updatedAt ?? null }))) };
}
