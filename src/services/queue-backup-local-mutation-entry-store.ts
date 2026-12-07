/**
 * Per-entry persistence for the local mutation journal.
 *
 * Rows live in the SAME object store as the owner's queue record, under a
 * reserved id prefix, so prepare/seal/snapshot stay in one transaction and the
 * database version does not change. The owner record keeps only a bounded
 * window; every historical entry remains a row and is exportable.
 */
import type { QueueBackupRecord } from './queue-backup.service';
import {
  type QueueBackupLocalMutationJournal,
  type QueueBackupLocalMutationJournalEntry,
} from './queue-backup-local-mutation-journal';

/** Newest N entries kept inline on the owner record (hot path bound). */
export const QUEUE_BACKUP_LOCAL_MUTATION_HOT_WINDOW = 64;
/** Maximum accepted inline window when reading an older record. */
export const QUEUE_BACKUP_LOCAL_MUTATION_MAX_INLINE_WINDOW = 256;

const ROW_PREFIX = 'queue-backup-entry:';
const ownerKey = (owner: string): string => encodeURIComponent(owner);
export function queueBackupLocalMutationEntryRowId(ownerUserId: string, intentIdentity: string): string {
  return `${ROW_PREFIX}${ownerKey(ownerUserId)}:${intentIdentity}`;
}
export function queueBackupLocalMutationEntryRowPrefix(ownerUserId: string): string {
  return `${ROW_PREFIX}${ownerKey(ownerUserId)}:`;
}

interface EntryRow {
  id: string;
  kind: 'local-mutation-entry';
  schemaVersion: 1;
  ownerUserId: string;
  intentIdentity: string;
  entry: QueueBackupLocalMutationJournalEntry;
}

function isEntryRow(value: unknown, ownerUserId: string): value is EntryRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row['kind'] === 'local-mutation-entry'
    && row['schemaVersion'] === 1
    && row['ownerUserId'] === ownerUserId
    && typeof row['intentIdentity'] === 'string'
    && typeof row['id'] === 'string'
    && row['id'] === queueBackupLocalMutationEntryRowId(ownerUserId, row['intentIdentity'] as string)
    && row['entry'] !== null && typeof row['entry'] === 'object';
}

/** Bounded hot window: newest entries only, oldest first to preserve existing ordering. */
export function boundQueueBackupLocalMutationJournal(
  journal: QueueBackupLocalMutationJournal,
): QueueBackupLocalMutationJournal {
  if (journal.entries.length <= QUEUE_BACKUP_LOCAL_MUTATION_HOT_WINDOW) {
    return { ...journal, journalEntryCount: journal.journalEntryCount ?? journal.entries.length, journalEntryRows: 1 };
  }
  return {
    ...journal,
    entries: journal.entries.slice(-QUEUE_BACKUP_LOCAL_MUTATION_HOT_WINDOW),
    journalEntryCount: journal.journalEntryCount ?? journal.entries.length,
    journalEntryRows: 1,
  };
}

export function queueBackupLocalMutationEntryRow(
  ownerUserId: string,
  entry: QueueBackupLocalMutationJournalEntry,
): EntryRow {
  return {
    id: queueBackupLocalMutationEntryRowId(ownerUserId, entry.intentIdentity),
    kind: 'local-mutation-entry',
    schemaVersion: 1,
    ownerUserId,
    intentIdentity: entry.intentIdentity,
    entry,
  };
}

/** Rows for every entry, including the ones already inside the inline window (idempotent put). */
export function queueBackupLocalMutationEntryRows(
  ownerUserId: string,
  journal: QueueBackupLocalMutationJournal,
): EntryRow[] {
  const seen = new Set<string>();
  const rows: EntryRow[] = [];
  for (const entry of journal.entries) {
    if (seen.has(entry.intentIdentity)) continue;
    seen.add(entry.intentIdentity);
    rows.push(queueBackupLocalMutationEntryRow(ownerUserId, entry));
  }
  return rows;
}

/** Merge the inline window with row-backed history. Inline wins for identical identity. */
export function mergeQueueBackupLocalMutationJournalRows(
  ownerUserId: string,
  inline: QueueBackupLocalMutationJournal | undefined,
  rows: readonly unknown[],
): QueueBackupLocalMutationJournal {
  const byIdentity = new Map<string, QueueBackupLocalMutationJournalEntry>();
  for (const row of rows) {
    if (isEntryRow(row, ownerUserId)) byIdentity.set(row.intentIdentity, row.entry);
  }
  const inlineEntries = inline?.entries ?? [];
  for (const entry of inlineEntries) byIdentity.set(entry.intentIdentity, entry);
  const entries = [...byIdentity.values()].sort((left, right) =>
    left.preparedAt.localeCompare(right.preparedAt) || left.intentIdentity.localeCompare(right.intentIdentity));
  return {
    schemaVersion: 1,
    entries,
    // Keep the header total: a lower row count is evidence of a missing row,
    // never a reason to silently shrink the recorded history.
    journalEntryCount: Math.max(inline?.journalEntryCount ?? 0, entries.length),
    journalEntryRows: 1,
    ...(inline?.journalRetirementGeneration !== undefined
      ? { journalRetirementGeneration: inline.journalRetirementGeneration }
      : {}),
    ...(inline?.journalRetiredAt ? { journalRetiredAt: inline.journalRetiredAt } : {}),
    ...(inline?.legacyInlineSha256 ? { legacyInlineSha256: inline.legacyInlineSha256 } : {}),
    ...(inline?.legacyInlineCount !== undefined ? { legacyInlineCount: inline.legacyInlineCount } : {}),
  };
}

/** Store-only readers used inside an already-open readwrite/readonly transaction. */
export function readQueueBackupLocalMutationEntryRows(
  store: IDBObjectStore,
  ownerUserId: string,
): Promise<unknown[]> {
  const prefix = queueBackupLocalMutationEntryRowPrefix(ownerUserId);
  return new Promise((resolve, reject) => {
    const rows: unknown[] = [];
    const request = store.openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) { resolve(rows); return; }
      rows.push(cursor.value);
      cursor.continue();
    };
  });
}

export function putQueueBackupLocalMutationEntryRows(
  store: IDBObjectStore,
  ownerUserId: string,
  journal: QueueBackupLocalMutationJournal,
): void {
  for (const row of queueBackupLocalMutationEntryRows(ownerUserId, journal)) store.put(row);
}

/** Strict, owner-scoped row check used by exact-entry inspection. */
export function isQueueBackupLocalMutationEntryRow(
  value: unknown,
  ownerUserId: string,
  intentIdentity: string,
): value is EntryRow {
  if (!isEntryRow(value, ownerUserId)) return false;
  return value.intentIdentity === intentIdentity
    && value.entry.intentIdentity === intentIdentity
    && value.entry.intent.ownerUserId === ownerUserId;
}


/**
 * Fixed-size migration witness. It proves the original legacy inline array can
 * be recomputed from the migrated entry rows without duplicating every identity
 * into the bounded owner header.
 */
const LEGACY_WITNESS_PREFIX = 'queue-backup-legacy-witness:';
export function queueBackupLocalMutationLegacyWitnessRowId(ownerUserId: string): string {
  return `${LEGACY_WITNESS_PREFIX}${ownerKey(ownerUserId)}`;
}
export interface QueueBackupLocalMutationLegacyWitnessRow {
  id: string;
  kind: 'local-mutation-legacy-witness';
  schemaVersion: 1;
  ownerUserId: string;
  legacyInlineSha256: string;
  legacyInlineCount: number;
  legacyInlineIdentities: string[];
}
export function queueBackupLocalMutationLegacyWitnessRow(
  ownerUserId: string,
  journal: QueueBackupLocalMutationJournal,
): QueueBackupLocalMutationLegacyWitnessRow {
  const identities = journal.entries.map(entry => entry.intentIdentity);
  if (!journal.legacyInlineSha256 || journal.legacyInlineCount !== identities.length) {
    throw new TypeError('Malformed legacy migration witness');
  }
  return {
    id: queueBackupLocalMutationLegacyWitnessRowId(ownerUserId),
    kind: 'local-mutation-legacy-witness',
    schemaVersion: 1,
    ownerUserId,
    legacyInlineSha256: journal.legacyInlineSha256,
    legacyInlineCount: journal.legacyInlineCount,
    legacyInlineIdentities: identities,
  };
}
export function isQueueBackupLocalMutationLegacyWitnessRow(
  value: unknown,
  ownerUserId: string,
): value is QueueBackupLocalMutationLegacyWitnessRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row['id'] === queueBackupLocalMutationLegacyWitnessRowId(ownerUserId)
    && row['kind'] === 'local-mutation-legacy-witness'
    && row['schemaVersion'] === 1
    && row['ownerUserId'] === ownerUserId
    && typeof row['legacyInlineSha256'] === 'string'
    && Number.isInteger(row['legacyInlineCount'])
    && Array.isArray(row['legacyInlineIdentities'])
    && row['legacyInlineIdentities'].every(identity => typeof identity === 'string');
}
export function isQueueBackupLocalMutationLegacyWitnessRowId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(LEGACY_WITNESS_PREFIX);
}
export function isQueueBackupLocalMutationEntryRowId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(ROW_PREFIX);
}

/**
 * Identity claims: one tiny row per operationId and per actionId, so a new
 * prepare can detect identity reuse in O(1) instead of scanning history.
 * Claims are derived data; they can always be rebuilt from entry rows.
 */
const CLAIM_PREFIX = 'queue-backup-entry-claim:';
export function queueBackupLocalMutationOperationClaimId(ownerUserId: string, operationId: string): string {
  return `${CLAIM_PREFIX}${ownerKey(ownerUserId)}:op:${encodeURIComponent(operationId)}`;
}
export function queueBackupLocalMutationActionClaimId(ownerUserId: string, actionId: string): string {
  return `${CLAIM_PREFIX}${ownerKey(ownerUserId)}:act:${encodeURIComponent(actionId)}`;
}

export interface QueueBackupLocalMutationClaimRow {
  id: string;
  kind: 'local-mutation-claim';
  schemaVersion: 1;
  ownerUserId: string;
  intentIdentity: string;
}

export function queueBackupLocalMutationClaimRows(
  ownerUserId: string,
  entries: readonly QueueBackupLocalMutationJournalEntry[],
): QueueBackupLocalMutationClaimRow[] {
  const rows = new Map<string, QueueBackupLocalMutationClaimRow>();
  for (const entry of entries) {
    for (const operationId of entry.intent.operationIds) {
      const id = queueBackupLocalMutationOperationClaimId(ownerUserId, operationId);
      rows.set(id, { id, kind: 'local-mutation-claim', schemaVersion: 1, ownerUserId, intentIdentity: entry.intentIdentity });
    }
    for (const actionId of entry.intent.actionIds) {
      const id = queueBackupLocalMutationActionClaimId(ownerUserId, actionId);
      rows.set(id, { id, kind: 'local-mutation-claim', schemaVersion: 1, ownerUserId, intentIdentity: entry.intentIdentity });
    }
  }
  return [...rows.values()];
}

export function isQueueBackupLocalMutationClaimRowId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(CLAIM_PREFIX);
}
export function isQueueBackupLocalMutationClaimRowIdOwned(
  value: unknown,
  expectedId: string,
  ownerUserId: string,
): value is QueueBackupLocalMutationClaimRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row['id'] === expectedId
    && row['kind'] === 'local-mutation-claim'
    && row['schemaVersion'] === 1
    && row['ownerUserId'] === ownerUserId
    && typeof row['intentIdentity'] === 'string'
    && row['intentIdentity'].length > 0;
}

/** Keys a prepare must claim. Duplicates are collapsed. */
export function queueBackupLocalMutationClaimIds(
  ownerUserId: string,
  operationIds: readonly string[],
  actionIds: readonly string[],
): string[] {
  return [...new Set([
    ...operationIds.map(operationId => queueBackupLocalMutationOperationClaimId(ownerUserId, operationId)),
    ...actionIds.map(actionId => queueBackupLocalMutationActionClaimId(ownerUserId, actionId)),
  ])];
}

export type { EntryRow as QueueBackupLocalMutationEntryRow };
export type { QueueBackupRecord };
