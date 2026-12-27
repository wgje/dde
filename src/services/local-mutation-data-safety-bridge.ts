import { mergeQueueBackupLocalMutationJournalRows, queueBackupLocalMutationEntryRow, queueBackupLocalMutationEntryRowPrefix } from './queue-backup-local-mutation-entry-store';
import { CANONICAL_VALUE_BUDGET, canonicalizePersistedValue, canonicalizeValueWithBudget } from './action-queue-identity.helpers';
import { projectArchiveJsonValue, projectArchiveUndefinedPaths, restoreProjectArchiveUndefined } from './project-conflict-archive-json.helpers';
import { localMutationPersistedTypes, restoreLocalMutationPersistedTypes, type LocalMutationPersistedType } from './local-mutation-recovery-json.helpers';
import { SnapshotDurableAuthority, type SnapshotOwnerExport } from './offline-snapshot-durable-authority';
import { isQueueBackupLocalMutationJournal, validateQueueBackupLocalMutationJournalEntry } from './queue-backup-local-mutation-journal';
import { QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_DB_VERSION, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';

export interface LocalMutationRecoveryEvidence {
  /** Content binding of inspect-only metadata; not a business entity ID. */
  binding: string;
  /** Own undefined properties omitted by JSON; preserve exact original identity on download. */
  undefinedPaths?: string[][];
  persistedTypes?: LocalMutationPersistedType[];
  journal: unknown;
  snapshotAuthority: SnapshotOwnerExport | null;
  /** Exact hot header and per-entry rows, retained even when malformed or divergent. */
  sourceJournal?: { inline: unknown; entryRows: unknown[] };
}
export interface DataSafetyLocalMutationRecovery {
  schemaVersion: 1;
  ownerUserId: string;
  evidence: LocalMutationRecoveryEvidence[];
  /** Unreadable imported metadata is retained for export, never admitted for execution. */
  unreadableImports?: unknown[];
}
export interface LocalMutationRecoveryStoreSnapshot {
  schemaVersion: 1;
  ownerUserId: string;
  /** Exact owner-scoped historical rows, including corrupt bytes, for atomic rollback. */
  rows: unknown[];
  /** Rows this restore may insert; rollback deletes only these CAS-matching rows and preserves concurrent writes. */
  expectedWrites?: unknown[];
}
const prefix = (owner: string): string => `__local-mutation-inspect:${encodeURIComponent(owner)}:`;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function localMutationRecoveryInspectRow(
  owner: string,
  evidence: LocalMutationRecoveryEvidence,
): { id: string; kind: 'local-mutation-inspect'; schemaVersion: 1; ownerUserId: string; evidence: LocalMutationRecoveryEvidence } {
  return {
    id: `${prefix(owner)}${evidence.binding}`,
    kind: 'local-mutation-inspect',
    schemaVersion: 1,
    ownerUserId: owner,
    evidence,
  };
}
function hasUniqueOwnerScopedRows(rows: unknown[], owner: string): boolean {
  const scope = prefix(owner);
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row['id'] !== 'string' || !row['id'].startsWith(scope) || seen.has(row['id'])) {
      return false;
    }
    seen.add(row['id']);
  }
  return true;
}
function isExpectedRecoveryWriteRow(row: unknown, owner: string): row is { id: string } {
  if (!isRecord(row) || !isRecord(row['evidence']) || typeof row['evidence']['binding'] !== 'string') {
    return false;
  }
  const expected = localMutationRecoveryInspectRow(owner, row['evidence'] as unknown as LocalMutationRecoveryEvidence);
  return canonicalizePersistedValue(row) === canonicalizePersistedValue(expected);
}
export function isLocalMutationRecoveryStoreSnapshotForOwner(
  value: unknown,
  owner: string,
): value is LocalMutationRecoveryStoreSnapshot {
  if (!isRecord(value) || value['schemaVersion'] !== 1 || value['ownerUserId'] !== owner || !Array.isArray(value['rows'])) {
    return false;
  }
  if (!hasUniqueOwnerScopedRows(value['rows'], owner)) return false;
  const expectedWrites = value['expectedWrites'];
  return expectedWrites === undefined || (
    Array.isArray(expectedWrites)
    && expectedWrites.every(row => isExpectedRecoveryWriteRow(row, owner))
    && new Set(expectedWrites.map(row => (row as { id: string }).id)).size === expectedWrites.length
  );
}
/**
 * Full recovery exports include the complete owner-scoped snapshot authority.
 * That history can legitimately exceed the generic 64 MiB identity budget while
 * still being a valid local backup, so the digest keeps the same canonical
 * encoding but uses a larger bounded budget for this explicit export path.
 */
export const LOCAL_MUTATION_RECOVERY_DIGEST_BUDGET = Object.freeze({
  ...CANONICAL_VALUE_BUDGET,
  maxBytes: 128 * 1024 * 1024,
});

async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizeValueWithBudget(
    value,
    'persisted',
    LOCAL_MUTATION_RECOVERY_DIGEST_BUDGET,
  ));
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
function evidencePayload(value: { journal: unknown; snapshotAuthority: unknown; sourceJournal?: unknown }) {
  return { journal: value.journal, snapshotAuthority: value.snapshotAuthority,
    ...(value.sourceJournal !== undefined ? { sourceJournal: value.sourceJournal } : {}) };
}
function decodeEvidencePayload(value: LocalMutationRecoveryEvidence) {
  return restoreLocalMutationPersistedTypes(
    restoreProjectArchiveUndefined(evidencePayload(value), value.undefinedPaths), value.persistedTypes);
}
function assertOwner(owner: string): void {
  if (typeof owner !== 'string' || !owner.trim() || owner.length > 256) throw new Error('Invalid local mutation recovery owner');
}
function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_DB_VERSION);
    const fail = (error: unknown): void => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } };
    const timer = setTimeout(() => fail(new Error('Local mutation evidence store open timed out')), 5000);
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(QUEUE_BACKUP_STORE_NAME)) request.result.createObjectStore(QUEUE_BACKUP_STORE_NAME, { keyPath: 'id' }); };
    request.onerror = () => fail(request.error); request.onblocked = () => fail(new Error('Local mutation evidence store blocked'));
    request.onsuccess = () => { if (settled) { request.result.close(); return; } settled = true; clearTimeout(timer); resolve(request.result); };
  });
}

async function collectImportedEvidence(imported: unknown[], owner: string,
  evidence: Map<string, LocalMutationRecoveryEvidence>, unreadableImports: unknown[]): Promise<void> {
  for (const row of imported) {
    try {
    if (isRecord(row) && row['ownerUserId'] === owner && row['kind'] === 'local-mutation-inspect' && isRecord(row['evidence'])) {
      const value = row['evidence'] as unknown as LocalMutationRecoveryEvidence;
      if (typeof value.binding === 'string' && row['id'] === `${prefix(owner)}${value.binding}`
        && await digest(decodeEvidencePayload(value)) === value.binding) {
        evidence.set(value.binding, value); continue;
      }
    }
    } catch {
      // Preserve malformed imported evidence in the export envelope for diagnosis.
    }
    unreadableImports.push(row);
  }
}

/** Causal export cut: journal first, then authority candidates (reserved BEFORE journal prepare). */
export async function exportLocalMutationRecoveryEvidence(owner: string): Promise<DataSafetyLocalMutationRecovery | undefined> {
  assertOwner(owner);
  if (typeof indexedDB === 'undefined') return undefined;
  const db = await open();
  let queue: unknown; let imported: unknown[]; let entryRows: unknown[];
  try {
    ({ queue, imported, entryRows } = await new Promise<{ queue: unknown; imported: unknown[]; entryRows: unknown[] }>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly'); const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
      const current = store.get(`queue-backup:${owner}`); const scope = prefix(owner);
      const imports = store.getAll(IDBKeyRange.bound(scope, `${scope}\uffff`));
      const rowScope = queueBackupLocalMutationEntryRowPrefix(owner);
      const history = store.getAll(IDBKeyRange.bound(rowScope, `${rowScope}\uffff`));
      tx.oncomplete = () => resolve({ queue: current.result, imported: imports.result, entryRows: history.result });
      tx.onabort = () => reject(tx.error ?? new Error('Mutation evidence read aborted')); tx.onerror = () => reject(tx.error);
    }));
  } finally { db.close(); }
  const evidence = new Map<string, LocalMutationRecoveryEvidence>(); const unreadableImports: unknown[] = [];
  if ((isRecord(queue) && Object.prototype.hasOwnProperty.call(queue, 'localMutationJournal')) || entryRows.length > 0) {
    const authority = new SnapshotDurableAuthority({ indexedDB });
    try {
      const inline = isRecord(queue) ? queue['localMutationJournal'] : undefined;
      const value = { journal: entryRows.length > 0 && (inline === undefined || isQueueBackupLocalMutationJournal(inline))
          ? mergeQueueBackupLocalMutationJournalRows(owner, inline, entryRows) : inline,
        snapshotAuthority: await authority.exportOwner(owner),
        ...(entryRows.length > 0 ? { sourceJournal: { inline: inline ?? null, entryRows } } : {}) };

      const binding = await digest(value);
      const undefinedPaths = projectArchiveUndefinedPaths(value);
      const persistedTypes = localMutationPersistedTypes(value);
      evidence.set(binding, { binding, ...projectArchiveJsonValue(value),
        ...(undefinedPaths.length ? { undefinedPaths } : {}),
        ...(persistedTypes.length ? { persistedTypes } : {}) });
    } finally { authority.close(); }
  }
  await collectImportedEvidence(imported, owner, evidence, unreadableImports);
  if (!evidence.size && !unreadableImports.length) return undefined;
  return { schemaVersion: 1, ownerUserId: owner, evidence: [...evidence.values()].sort((a, b) => a.binding.localeCompare(b.binding)),
    ...(unreadableImports.length ? { unreadableImports } : {}) };
}

function isRecoveryEnvelope(value: unknown, owner: string): value is DataSafetyLocalMutationRecovery {
  if (!isRecord(value) || value['schemaVersion'] !== 1 || value['ownerUserId'] !== owner || !Array.isArray(value['evidence'])) return false;
  const unreadable = value['unreadableImports'];
  return unreadable === undefined || (Array.isArray(unreadable) && unreadable.length === 0);
}
function isSnapshotEvidenceForOwner(value: unknown, owner: string): boolean {
  return value === null || (isRecord(value) && value['schemaVersion'] === 1 && value['ownerUserId'] === owner && Array.isArray(value['candidates']));
}
function isSourceEntryRow(row: unknown, owner: string): boolean {
  if (!isRecord(row) || row['ownerUserId'] !== owner
    || !isQueueBackupLocalMutationJournal({ schemaVersion: 1, entries: [row['entry']] })) return false;
  const entry = row['entry'] as import('./queue-backup-local-mutation-journal').QueueBackupLocalMutationJournalEntry;
  return canonicalizePersistedValue(row) === canonicalizePersistedValue(queueBackupLocalMutationEntryRow(owner, entry));
}
function validateSourceJournal(source: unknown, owner: string, journal: unknown): boolean {
  if (source === undefined) return true;
  if (!isRecord(source) || !Array.isArray(source['entryRows'])
    || (source['inline'] !== null && !isQueueBackupLocalMutationJournal(source['inline']))) return false;
  const rows = source['entryRows'];
  const seenRowIds = new Set<string>();
  for (const rawRow of rows) {
    if (!isRecord(rawRow) || typeof rawRow['id'] !== 'string' || seenRowIds.has(rawRow['id'])) return false;
    seenRowIds.add(rawRow['id']);
  }
  if (!rows.every(row => isSourceEntryRow(row, owner))) return false;
  const inline = source['inline'] === null ? undefined : source['inline'];
  const complete = mergeQueueBackupLocalMutationJournalRows(owner, inline as import('./queue-backup-local-mutation-journal').QueueBackupLocalMutationJournal | undefined, rows);
  if (canonicalizePersistedValue(complete) !== canonicalizePersistedValue(journal)) return false;
  if (isRecord(inline) && inline['journalEntryRows'] === 1 && inline['journalEntryCount'] !== complete.entries.length) return false;
  // Diverging copies are preserved in exports, never accepted as valid restore evidence.
  const completeByIdentity = new Map(complete.entries.map(entry => [entry.intentIdentity, entry]));
  for (const row of rows) {
    const entry = (row as Record<string, unknown>)['entry'];
    if (!isRecord(entry)) return false;
    const merged = completeByIdentity.get(entry['intentIdentity'] as string);
    if (canonicalizePersistedValue(merged) !== canonicalizePersistedValue(entry)) return false;
  }
  return true;
}
async function validateRecoveryEvidence(raw: unknown, owner: string): Promise<boolean> {
  if (!isRecord(raw) || typeof raw['binding'] !== 'string') return false;
  const decoded = decodeEvidencePayload(raw as unknown as LocalMutationRecoveryEvidence);
  if (!isQueueBackupLocalMutationJournal(decoded.journal)) return false;
  if (!isSnapshotEvidenceForOwner(raw['snapshotAuthority'], owner)) return false;
  const source = decoded.sourceJournal;
  if (!validateSourceJournal(source, owner, decoded.journal)) return false;
  if (await digest(decoded) !== raw['binding']) return false;
  for (const entry of decoded.journal.entries) {
    if (entry.intent.ownerUserId !== owner || !await validateQueueBackupLocalMutationJournalEntry(entry)) return false;
  }
  return true;
}
/** Validation never promotes a candidate/receipt or treats an imported journal as runnable work. */
export async function collectLocalMutationRecoveryValidationErrors(value: unknown, owner: string): Promise<string[]> {
  if (value === undefined || value === null) return [];
  const fail = ['local mutation recovery evidence is malformed, rebound, or foreign-owned'];
  if (!isRecoveryEnvelope(value, owner)) return fail;
  const seen = new Set<string>();
  try {
    for (const evidence of value.evidence) {
      if (!await validateRecoveryEvidence(evidence, owner) || seen.has(evidence.binding)) return fail;
      seen.add(evidence.binding);
    }
  } catch { return fail; }
  return [];
}

/** Exact owner-scoped historical row cut used by the full-restore marker rollback. */
export async function captureLocalMutationRecoveryStoreSnapshot(
  owner: string,
  pendingRecovery?: DataSafetyLocalMutationRecovery,
): Promise<LocalMutationRecoveryStoreSnapshot> {
  assertOwner(owner);
  const pendingEvidence = Array.isArray(pendingRecovery?.evidence) ? pendingRecovery.evidence : [];
  const expectedCandidates = pendingEvidence.map(evidence => localMutationRecoveryInspectRow(owner, evidence));
  if (typeof indexedDB === 'undefined') {
    return {
      schemaVersion: 1,
      ownerUserId: owner,
      rows: [],
      ...(expectedCandidates.length ? { expectedWrites: expectedCandidates } : {}),
    };
  }
  const db = await open();
  try {
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
      const scope = prefix(owner);
      const request = store.getAll(IDBKeyRange.bound(scope, `${scope}\uffff`));
      let captured: unknown[] = [];
      request.onsuccess = () => { captured = Array.isArray(request.result) ? request.result : []; };
      request.onerror = () => reject(request.error ?? new Error('Mutation evidence snapshot read failed'));
      tx.oncomplete = () => resolve(captured);
      tx.onabort = () => reject(tx.error ?? new Error('Mutation evidence snapshot read aborted'));
      tx.onerror = () => reject(tx.error);
    });
    const existingIds = new Set(rows.flatMap(row => (
      isRecord(row) && typeof row['id'] === 'string' ? [row['id']] : []
    )));
    const expectedWrites = [...new Map(
      expectedCandidates
        .filter(row => !existingIds.has(row.id))
        .map(row => [row.id, row] as const),
    ).values()];
    return {
      schemaVersion: 1,
      ownerUserId: owner,
      rows,
      ...(expectedWrites.length ? { expectedWrites } : {}),
    };
  } finally { db.close(); }
}

function buildMutationRecoveryRollbackPlan(
  currentRows: unknown[],
  snapshotRows: unknown[],
  expectedWrites: unknown[],
): { puts: unknown[]; deletes: string[] } {
  const snapshotById = new Map(snapshotRows.map(row => [(row as { id: string }).id, row] as const));
  const expectedById = new Map(expectedWrites.map(row => [(row as { id: string }).id, row] as const));
  const currentById = new Map(currentRows.map(row => [(row as { id: string }).id, row] as const));
  for (const [id, snapshotRow] of snapshotById) {
    const current = currentById.get(id);
    if (current !== undefined
      && canonicalizePersistedValue(current) !== canonicalizePersistedValue(snapshotRow)) {
      throw new Error('Concurrent mutation recovery evidence changed during rollback');
    }
  }
  const deletes: string[] = [];
  for (const [id, expectedRow] of expectedById) {
    if (snapshotById.has(id)) continue;
    const current = currentById.get(id);
    if (current === undefined) continue;
    if (canonicalizePersistedValue(current) !== canonicalizePersistedValue(expectedRow)) {
      throw new Error('Concurrent mutation recovery evidence changed during rollback');
    }
    deletes.push(id);
  }
  const puts = [...snapshotById]
    .filter(([id]) => !currentById.has(id))
    .map(([, row]) => row);
  return { puts, deletes };
}

/** Restore the pre-marker snapshot with expected-write CAS; concurrent new evidence is preserved. */
export async function restoreLocalMutationRecoveryStoreSnapshot(
  owner: string,
  snapshot: LocalMutationRecoveryStoreSnapshot,
): Promise<void> {
  assertOwner(owner);
  if (!isLocalMutationRecoveryStoreSnapshotForOwner(snapshot, owner)) {
    throw new Error('Invalid local mutation recovery store snapshot');
  }
  const snapshotRows = structuredClone(snapshot.rows);
  const expectedWrites = structuredClone(snapshot.expectedWrites ?? []);
  const db = await open();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
      const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
      const scope = prefix(owner);
      const request = store.getAll(IDBKeyRange.bound(scope, `${scope}\uffff`));
      let failure: Error | undefined;
      request.onsuccess = () => {
        try {
          const plan = buildMutationRecoveryRollbackPlan(
            Array.isArray(request.result) ? request.result : [],
            snapshotRows,
            expectedWrites,
          );
          for (const row of plan.puts) store.put(row);
          for (const id of plan.deletes) store.delete(id);
        } catch (error) {
          failure = error instanceof Error ? error : new Error('Mutation evidence rollback plan failed');
          tx.abort();
        }
      };
      request.onerror = () => {
        failure = request.error ?? new Error('Mutation evidence snapshot read failed');
        tx.abort();
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('Mutation evidence snapshot restore aborted'));
      tx.onerror = () => reject(failure ?? tx.error);
    });
  } finally { db.close(); }
}

/** Immutable inspect-only import, in one queue-DB transaction; never touches active queue/snapshot. */
export async function restoreLocalMutationRecoveryEvidence(owner: string, supplied: unknown): Promise<void> {
  assertOwner(owner);
  const captured: unknown = supplied === undefined ? undefined : structuredClone(supplied);
  const errors = await collectLocalMutationRecoveryValidationErrors(captured, owner);
  if (errors.length) throw new Error(errors.join('; '));
  if (!captured) return;
  const recovery = captured as DataSafetyLocalMutationRecovery;
  const db = await open();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite'); const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME); let failure: Error | undefined;
      for (const evidence of recovery.evidence) {
        const next = localMutationRecoveryInspectRow(owner, evidence);
        const id = next.id; const request = store.get(id);
        request.onsuccess = () => {
          if (request.result !== undefined && canonicalizePersistedValue(request.result) !== canonicalizePersistedValue(next)) {
            failure = new Error('Existing mutation recovery evidence cannot be rebound'); tx.abort(); return;
          }
          if (request.result === undefined) store.put(next);
        };
        request.onerror = () => tx.abort();
      }
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(failure ?? tx.error ?? new Error('Mutation evidence import aborted')); tx.onerror = () => reject(failure ?? tx.error);
    });
  } finally { db.close(); }
}
