import { mergeQueueBackupLocalMutationJournalRows, queueBackupLocalMutationEntryRow, queueBackupLocalMutationEntryRowPrefix } from './queue-backup-local-mutation-entry-store';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { SnapshotDurableAuthority, type SnapshotOwnerExport } from './offline-snapshot-durable-authority';
import { isQueueBackupLocalMutationJournal, validateQueueBackupLocalMutationJournalEntry } from './queue-backup-local-mutation-journal';
import { QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_DB_VERSION, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';

export interface LocalMutationRecoveryEvidence {
  /** Content binding of inspect-only metadata; not a business entity ID. */
  binding: string;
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
const prefix = (owner: string): string => `__local-mutation-inspect:${encodeURIComponent(owner)}:`;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizePersistedValue(value));
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
function evidencePayload(value: { journal: unknown; snapshotAuthority: unknown; sourceJournal?: unknown }) {
  return { journal: value.journal, snapshotAuthority: value.snapshotAuthority,
    ...(value.sourceJournal !== undefined ? { sourceJournal: value.sourceJournal } : {}) };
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
    if (isRecord(row) && row['ownerUserId'] === owner && row['kind'] === 'local-mutation-inspect' && isRecord(row['evidence'])) {
      const value = row['evidence'] as unknown as LocalMutationRecoveryEvidence;
      if (typeof value.binding === 'string' && row['id'] === `${prefix(owner)}${value.binding}`
        && await digest(evidencePayload(value)) === value.binding) {
        evidence.set(value.binding, value); continue;
      }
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

      const binding = await digest(value); evidence.set(binding, { binding, ...value });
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
  if (!isRecord(raw) || typeof raw['binding'] !== 'string' || !isQueueBackupLocalMutationJournal(raw['journal'])) return false;
  if (!isSnapshotEvidenceForOwner(raw['snapshotAuthority'], owner)) return false;
  const source = raw['sourceJournal'];
  if (!validateSourceJournal(source, owner, raw['journal'])) return false;
  if (await digest(evidencePayload({ journal: raw['journal'], snapshotAuthority: raw['snapshotAuthority'], sourceJournal: source })) !== raw['binding']) return false;
  for (const entry of raw['journal'].entries) {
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
        const id = `${prefix(owner)}${evidence.binding}`; const request = store.get(id);
        request.onsuccess = () => {
          const next = { id, kind: 'local-mutation-inspect', schemaVersion: 1, ownerUserId: owner, evidence };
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
