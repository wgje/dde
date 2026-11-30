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
function material(action: Row): string {
  return canonicalizePersistedValue({ type: action['type'], entityType: action['entityType'],
    entityId: action['entityId'], payload: action['payload'] });
}

/** Match stable operation identity and business material, independent of retry/sync-state normalization. */
export function filterArchivedFocusActions<T>(items: readonly T[], archive: FocusConflictArchiveRecord | null): T[] {
  if (!archive?.archives.length) return [...items];
  const archived = new Map<string, { signature: string; operation: string | null }>();
  for (const entry of archive.archives) {
    const action = entry.item.action as unknown as Row;
    for (const alias of aliases(action)) {
      const signature = material(action);
      if (archived.has(alias) && (archived.get(alias)?.signature !== signature
        || archived.get(alias)?.operation !== getQueuedActionOperationIdentity(action['operationId']))) throw new Error('Focus archive action identity conflict');
      archived.set(alias, { signature, operation: getQueuedActionOperationIdentity(action['operationId']) });
    }
  }
  return items.filter(item => {
    const action = row(item);
    if (!action) return true;
    const matches = aliases(action).flatMap(alias => archived.has(alias) ? [archived.get(alias)!] : []);
    if (matches.length === 0) return true;
    if (matches.some(entry => entry.signature !== material(action)
      || entry.operation !== getQueuedActionOperationIdentity(action['operationId']))) {
      throw new Error('Focus archive action identity has different payload; refusing replay');
    }
    return false;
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
