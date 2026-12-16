import { isResolvedProjectConflictSource, type ProjectConflictResolutionArchive } from './project-conflict-resolution-settlement.helpers';
import { projectArchiveJsonValue } from './project-conflict-archive-json.helpers';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import type { FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { getQueuedActionOperationIdentity } from './action-queue-outbox-normalization.helpers';

type Row = Record<string, unknown>;
function row(value: unknown): Row | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
}
function aliases(action: Row): string[] {
  const operation = getQueuedActionOperationIdentity(action['operationId']);
  return [...(operation ? [`operation:${operation}`] : []),
    ...(typeof action['id'] === 'string' ? [`action:${action['id']}`] : [])];
}
function material(action: Row, json = false): string {
  const value = { type: action['type'], entityType: action['entityType'],
    entityId: action['entityId'], payload: action['payload'] };
  return canonicalizePersistedValue(json ? projectArchiveJsonValue(value) : value);
}

/** Match stable operation identity and business material, independent of retry/sync-state normalization. */
export function filterArchivedFocusActions<T>(items: readonly T[], archive: FocusConflictArchiveRecord | null): T[] {
  if (!archive || (!archive.archives.length && !archive.projectResolutions?.length
    && !archive.supersededAttempts?.length)) return [...items];
  const archived = new Map<string, { signature: string; operation: string | null; project?: ProjectConflictResolutionArchive }>();
  const addArchived = (source: DeadLetterItem, project?: ProjectConflictResolutionArchive): void => {
    const action = source.action as unknown as Row;
    for (const alias of aliases(action)) {
      const signature = material(action, !!project);
      if (archived.has(alias) && (archived.get(alias)?.signature !== signature
        || archived.get(alias)?.operation !== getQueuedActionOperationIdentity(action['operationId']))) throw new Error('Focus archive action identity conflict');
      archived.set(alias, { signature, operation: getQueuedActionOperationIdentity(action['operationId']), project });
    }
  };
  for (const entry of archive.archives) addArchived(entry.item);
  for (const entry of archive.projectResolutions ?? []) {
    addArchived(entry.item, entry.decision === 'superseded-by-user-conflict-resolution' ? entry : undefined);
  }
  for (const attempt of archive.supersededAttempts ?? []) addArchived(attempt.item);
  return items.filter(item => {
    const action = row(item);
    if (!action) return true;
    const matches = aliases(action).flatMap(alias => archived.has(alias) ? [archived.get(alias)!] : []);
    if (matches.length === 0) return true;
    if (matches.some(entry => entry.signature !== material(action, !!entry.project)
      || entry.operation !== getQueuedActionOperationIdentity(action['operationId']))) {
      throw new Error('Focus archive action identity has different payload; refusing replay');
    }
    // A later local commit sharing the old operation is new, unproven intent.
    // Retry counters and failure timestamps may lag; they do not change business intent.
    return matches.some(entry => entry.project && !isResolvedProjectConflictSource({
      action: action as unknown as QueuedAction,
      failedAt: entry.project.item.failedAt, reason: entry.project.item.reason,
    }, entry.project.resolutionEvidence));
  });
}

export function filterArchivedFocusDeadLetters<T>(items: readonly T[], archive: FocusConflictArchiveRecord | null): T[] {
  return items.filter(item => {
    const candidate = row(item);
    return !candidate || filterArchivedFocusActions([candidate['action']], archive).length > 0;
  });
}

export function focusActionQueueSourceItems(source: unknown): unknown[] {
  if (source === null || source === undefined) return [];
  if (Array.isArray(source)) return source;
  const value = row(source);
  if (Array.isArray(value?.['actions'])) return value['actions'];
  if (Array.isArray(value?.['queue'])) return value['queue'];
  throw new Error('Invalid Focus archive action queue envelope');
}

/** Keep the historical array/envelope shape while removing inspect-only archive material. */
export function filterArchivedFocusQueueSource(source: unknown, archive: FocusConflictArchiveRecord | null): unknown {
  if (source === null || source === undefined) return source;
  const filtered = filterArchivedFocusActions(focusActionQueueSourceItems(source), archive);
  if (Array.isArray(source)) return filtered;
  const value = row(source)!;
  return Array.isArray(value['actions']) ? { ...value, actions: filtered } : { ...value, queue: filtered };
}
