import { isResolvedProjectConflictSource, type ProjectConflictResolutionArchive } from './project-conflict-resolution-settlement.helpers';
import { projectArchiveJsonValue } from './project-conflict-archive-json.helpers';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import type { FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { getQueuedActionOperationIdentity } from './action-queue-outbox-normalization.helpers';
import { decodeFocusConflictSourceObservation, encodeFocusConflictSourceObservation } from './focus-conflict-source-observation.helpers';
import { getDeadLetterRecoveryMatchDigest } from './queue-backup-deadletter-write.helpers';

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
  const archived = new Map<string, { signatures: Set<string>; comparison: string; operation: string | null; project?: ProjectConflictResolutionArchive }>();
  const addArchived = (source: DeadLetterItem, project?: ProjectConflictResolutionArchive, observations = false): void => {
    const action = source.action as unknown as Row;
    const signatures = new Set([material(action, !!project)]);
    let comparison = material(action, !!project);
    if (source.action.entityType === 'focus-session' && observations) {
      const observation = encodeFocusConflictSourceObservation(source);
      if (!observation) throw new Error('Invalid Focus archived representation');
      comparison = material(observation.item.action as unknown as Row);
      signatures.add(comparison);
    }
    for (const alias of aliases(action)) {
      const existing = archived.get(alias);
      const operation = getQueuedActionOperationIdentity(action['operationId']);
      if (existing && (existing.comparison !== comparison || existing.operation !== operation)) {
        throw new Error('Focus archive action identity conflict');
      }
      if (existing) for (const signature of signatures) existing.signatures.add(signature);
      else archived.set(alias, { signatures, comparison, operation, project });
    }
  };
  const addObservations = (source: { sourceObservations?: unknown[] }): void => {
    for (const observation of source.sourceObservations ?? []) {
      const item = decodeFocusConflictSourceObservation(observation);
      if (!item) throw new Error('Invalid Focus archived source observation');
      addArchived(item, undefined, true);
    }
  };
  for (const entry of archive.archives) { addArchived(entry.item, undefined, entry.sourceObservations !== undefined); addObservations(entry); }
  for (const entry of archive.projectResolutions ?? []) {
    addArchived(entry.item, entry.decision === 'superseded-by-user-conflict-resolution' ? entry : undefined);
  }
  for (const attempt of archive.supersededAttempts ?? []) { addArchived(attempt.item, undefined, attempt.sourceObservations !== undefined); addObservations(attempt); }
  return items.filter(item => {
    const action = row(item);
    if (!action) return true;
    const matches = aliases(action).flatMap(alias => archived.has(alias) ? [archived.get(alias)!] : []);
    if (matches.length === 0) return true;
    if (matches.some(entry => !entry.signatures.has(material(action, !!entry.project))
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
  const removedTaskSources = new Set(archive?.taskReplayIdentityConflicts
    ?.filter(entry => entry.decision === 'keep-retry-candidate-preserve-action')
    .map(entry => getDeadLetterRecoveryMatchDigest(entry.ownerUserId, entry.item)));
  return items.filter(item => {
    const candidate = row(item);
    if (!candidate) return true;
    if (archive && removedTaskSources.size > 0 && row(candidate['action'])?.['entityType'] === 'task') {
      try {
        if (removedTaskSources.has(getDeadLetterRecoveryMatchDigest(archive.ownerUserId, item as DeadLetterItem))) {
          return false;
        }
      } catch {
        // Unreadable evidence stays available for inspection.
      }
    }
    return filterArchivedFocusActions([candidate['action']], archive).length > 0;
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
