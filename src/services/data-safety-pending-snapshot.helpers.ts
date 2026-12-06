import type { BackupPendingOfflineSnapshotWrite } from '../../supabase/functions/_shared/backup-utils';
import { normalizePendingOfflineSnapshotWrites } from './offline-snapshot-pending-record.helpers';
import { offlineSnapshotWriteOrder } from './offline-snapshot-write-order.controller';
import {
  SnapshotDurableAuthority,
  type SnapshotOwnerExport,
  type SnapshotRestoreResult,
} from './offline-snapshot-durable-authority';

/** Same database the snapshot service and durable authority use. */
export const PENDING_SNAPSHOT_DB_NAME = 'nanoflow-offline-snapshots';
export const PENDING_SNAPSHOT_JOURNAL_SCHEMA_VERSION = 1 as const;

type UnknownRecord = Record<string, unknown>;

/** Versioned, inspect-only export of the durable authority journal. */
export interface DataSafetyPendingSnapshotJournal {
  schemaVersion: typeof PENDING_SNAPSHOT_JOURNAL_SCHEMA_VERSION;
  ownerUserId: string;
  export: SnapshotOwnerExport;
}

export interface PendingSnapshotEvidenceImportReceipt {
  ownerUserId: string;
  imported: string[];
  retained: string[];
}

/** Absence-safe journal read outcome: UNKNOWN must never be reported as proven absence. */
export type PendingSnapshotJournalReadResult =
  | { status: 'exported'; journal: DataSafetyPendingSnapshotJournal }
  | { status: 'absent' }
  | { status: 'unknown'; reason: string };

/**
 * Authority metadata the inspect-only import cannot re-write. It stays in the package artifact;
 * this description is the explicit receipt that says so, instead of dropping it silently.
 */
export interface PendingSnapshotJournalSourceOnly {
  currentCandidateId: string | null;
  counterNextOrdinal: number | null;
  hasSnapshot: boolean;
  receipts: string[];
  journalEntries: number;
  unreadable: number;
}

const WRITES_PREFIX = 'localState.offlineSnapshots.pendingWrites';
const JOURNAL_PREFIX = 'localState.offlineSnapshots.pendingJournal';

/** Synchronous owner fence: copies the in-memory inspection registry without clearing it. */
export function capturePendingSnapshotEvidence(ownerUserId: string): BackupPendingOfflineSnapshotWrite[] {
  return offlineSnapshotWriteOrder.exportOwner(ownerUserId)
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(record => Object.freeze({ ...record }));
}

/** Union of captured registry evidence and supplied evidence; rejects foreign or rebound records before any output. */
export function resolveExportPendingWrites(
  ownerUserId: string,
  supplied: readonly BackupPendingOfflineSnapshotWrite[] = [],
): BackupPendingOfflineSnapshotWrite[] {
  // Registry evidence first (deterministically ordered), then supplied evidence in its given order.
  return normalizePendingOfflineSnapshotWrites(
    [...capturePendingSnapshotEvidence(ownerUserId), ...supplied],
    ownerUserId,
  );
}

/** Structural + registry-collision validation. Runs before any restore stage mutates working state. */
export function collectPendingSnapshotRestoreValidationErrors(
  ownerUserId: string,
  value: unknown,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return [`${WRITES_PREFIX} must be an array`];

  const errors: string[] = [];
  value.forEach((candidate, index) => {
    try {
      normalizePendingOfflineSnapshotWrites([candidate], ownerUserId);
    } catch (error) {
      errors.push(`${WRITES_PREFIX}[${index}]: ${errorMessage(error)}`);
    }
  });
  if (errors.length > 0) return errors;

  let normalized: BackupPendingOfflineSnapshotWrite[];
  try {
    normalized = normalizePendingOfflineSnapshotWrites(value, ownerUserId);
  } catch (error) {
    return [`${WRITES_PREFIX}: ${errorMessage(error)}`];
  }
  const current = new Map(
    offlineSnapshotWriteOrder.exportOwner(ownerUserId).map(record => [record.id, record]),
  );
  for (const record of normalized) {
    const prior = current.get(record.id);
    if (prior && !samePendingBinding(prior, record)) {
      errors.push(`${WRITES_PREFIX}: Same candidate ID carries different bytes: ${record.id}`);
    }
  }
  return errors;
}

export function collectPendingSnapshotJournalValidationErrors(
  ownerUserId: string,
  value: unknown,
): string[] {
  if (value === undefined) return [];
  if (!isRecord(value)) return [`${JOURNAL_PREFIX} must be an object`];

  const errors: string[] = [];
  if (value['schemaVersion'] !== PENDING_SNAPSHOT_JOURNAL_SCHEMA_VERSION) {
    errors.push(`${JOURNAL_PREFIX}.schemaVersion must be ${PENDING_SNAPSHOT_JOURNAL_SCHEMA_VERSION}`);
  }
  if (value['ownerUserId'] !== ownerUserId) {
    errors.push(`${JOURNAL_PREFIX}.ownerUserId must match ownerUserId`);
  }
  const exported = value['export'];
  if (!isRecord(exported)) {
    errors.push(`${JOURNAL_PREFIX}.export must be an object`);
    return errors;
  }
  if (exported['schemaVersion'] !== 1) errors.push(`${JOURNAL_PREFIX}.export.schemaVersion must be 1`);
  if (exported['ownerUserId'] !== ownerUserId) {
    errors.push(`${JOURNAL_PREFIX}.export.ownerUserId must match ownerUserId`);
  }

  const candidateIds = validateJournalCandidates(ownerUserId, exported['candidates'], errors);
  validateJournalCurrent(exported['current'], candidateIds, errors);
  validateJournalCounter(exported['counter'], errors);
  validateJournalSnapshot(exported['snapshot'], errors);
  validateJournalReceipts(exported['receipts'], errors);
  validateJournalEntries(exported['journal'], errors);
  validateJournalUnreadable(exported['unreadable'], errors);
  return errors;
}

function validateJournalCandidates(
  ownerUserId: string,
  candidates: unknown,
  errors: string[],
): Set<string> {
  const ids = new Set<string>();
  const byId = new Map<string, { savedAt: string; payload: string }>();
  if (!Array.isArray(candidates)) {
    errors.push(`${JOURNAL_PREFIX}.export.candidates must be an array`);
    return ids;
  }
  candidates.forEach((candidate, index) => {
    const prefix = `${JOURNAL_PREFIX}.export.candidates[${index}]`;
    if (!isRecord(candidate)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    if (!isUuid(candidate['candidateId'])) errors.push(`${prefix}.candidateId must be a UUID`);
    if (candidate['ownerUserId'] !== ownerUserId) {
      errors.push(`${prefix}.ownerUserId must match ownerUserId`);
    }
    if (!isIsoTimestamp(candidate['savedAt'])) errors.push(`${prefix}.savedAt must be an ISO timestamp`);
    if (typeof candidate['payload'] !== 'string') errors.push(`${prefix}.payload must be a string`);
    if (!isPositiveOrdinal(candidate['ordinal'])) {
      errors.push(`${prefix}.ordinal must be a positive integer`);
    }
    if (candidate['origin'] !== 'reservation' && candidate['origin'] !== 'restore-inspect') {
      errors.push(`${prefix}.origin must be reservation or restore-inspect`);
    }
    if (typeof candidate['candidateId'] === 'string'
      && typeof candidate['savedAt'] === 'string'
      && typeof candidate['payload'] === 'string') {
      const bindingError = payloadBindingError(ownerUserId, candidate['savedAt'], candidate['payload']);
      if (bindingError) errors.push(`${prefix}.${bindingError}`);
      const previous = byId.get(candidate['candidateId']);
      if (previous && (previous.savedAt !== candidate['savedAt'] || previous.payload !== candidate['payload'])) {
        errors.push(`${prefix}: Same candidate ID carries different bytes: ${candidate['candidateId']}`);
      } else if (!previous) {
        byId.set(candidate['candidateId'], {
          savedAt: candidate['savedAt'],
          payload: candidate['payload'],
        });
      }
      ids.add(candidate['candidateId']);
    }
  });
  return ids;
}

function validateJournalCurrent(value: unknown, candidateIds: ReadonlySet<string>, errors: string[]): void {
  if (value === null || value === undefined) return;
  const prefix = `${JOURNAL_PREFIX}.export.current`;
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object or null`);
    return;
  }
  if (!isUuid(value['candidateId'])) errors.push(`${prefix}.candidateId must be a UUID`);
  else if (!candidateIds.has(value['candidateId'] as string)) {
    errors.push(`${prefix}.candidateId must reference export.candidates`);
  }
  if (!isPositiveOrdinal(value['ordinal'])) errors.push(`${prefix}.ordinal must be a positive integer`);
  if (!isIsoTimestamp(value['savedAt'])) errors.push(`${prefix}.savedAt must be an ISO timestamp`);
  if (!isNonEmptyString(value['snapshotRecordId'])) errors.push(`${prefix}.snapshotRecordId is required`);
  if (!isNonEmptyString(value['receiptId'])) errors.push(`${prefix}.receiptId is required`);
}

function validateJournalCounter(value: unknown, errors: string[]): void {
  if (value === null || value === undefined) return;
  const prefix = `${JOURNAL_PREFIX}.export.counter`;
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object or null`);
    return;
  }
  if (!isPositiveOrdinal(value['nextOrdinal'])) errors.push(`${prefix}.nextOrdinal must be a positive integer`);
}

function validateJournalSnapshot(value: unknown, errors: string[]): void {
  if (value === null || value === undefined) return;
  const prefix = `${JOURNAL_PREFIX}.export.snapshot`;
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object or null`);
    return;
  }
  if (!isNonEmptyString(value['recordId'])) errors.push(`${prefix}.recordId is required`);
  if (typeof value['payload'] !== 'string') errors.push(`${prefix}.payload must be a string`);
}

function validateJournalReceipts(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push(`${JOURNAL_PREFIX}.export.receipts must be an array`);
    return;
  }
  value.forEach((receipt, index) => {
    const prefix = `${JOURNAL_PREFIX}.export.receipts[${index}]`;
    if (!isRecord(receipt)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    if (!isPositiveOrdinal(receipt['ordinal'])) errors.push(`${prefix}.ordinal must be a positive integer`);
    if (!isUuid(receipt['candidateId'])) errors.push(`${prefix}.candidateId must be a UUID`);
    if (!isIsoTimestamp(receipt['savedAt'])) errors.push(`${prefix}.savedAt must be an ISO timestamp`);
    if (!isNonNegativeInteger(receipt['payloadLength'])) {
      errors.push(`${prefix}.payloadLength must be a non-negative integer`);
    }
    if (!isNonEmptyString(receipt['snapshotRecordId'])) errors.push(`${prefix}.snapshotRecordId is required`);
  });
}

function validateJournalEntries(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push(`${JOURNAL_PREFIX}.export.journal must be an array`);
    return;
  }
  value.forEach((entry, index) => {
    const prefix = `${JOURNAL_PREFIX}.export.journal[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    if (!isPositiveOrdinal(entry['ordinal'])) errors.push(`${prefix}.ordinal must be a positive integer`);
    if (!isUuid(entry['candidateId'])) errors.push(`${prefix}.candidateId must be a UUID`);
    if (entry['outcome'] !== 'committed' && entry['outcome'] !== 'stale') {
      errors.push(`${prefix}.outcome must be committed or stale`);
    }
    if (entry['receiptId'] !== null && !isNonEmptyString(entry['receiptId'])) {
      errors.push(`${prefix}.receiptId must be a string or null`);
    }
  });
}

function validateJournalUnreadable(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push(`${JOURNAL_PREFIX}.export.unreadable must be an array`);
    return;
  }
  value.forEach((entry, index) => {
    const prefix = `${JOURNAL_PREFIX}.export.unreadable[${index}]`;
    if (!isRecord(entry) || !isNonEmptyString(entry['key'])) {
      errors.push(`${prefix} must be an object with a key`);
    }
  });
}

/** Import original IDs and raw bytes into the inspection registry only; never touches the working graph. */
export function importPendingSnapshotEvidenceInspectOnly(
  ownerUserId: string,
  incoming: readonly BackupPendingOfflineSnapshotWrite[],
): PendingSnapshotEvidenceImportReceipt {
  const normalized = normalizePendingOfflineSnapshotWrites(incoming, ownerUserId);
  const before = new Set(offlineSnapshotWriteOrder.exportOwner(ownerUserId).map(record => record.id));
  offlineSnapshotWriteOrder.restoreOwner(ownerUserId, normalized);
  const imported = offlineSnapshotWriteOrder.exportOwner(ownerUserId)
    .filter(record => !before.has(record.id))
    .map(record => record.id)
    .sort();
  const retained = normalized
    .filter(record => before.has(record.id))
    .map(record => record.id)
    .sort();
  return { ownerUserId, imported, retained };
}

/** Absence-safe journal read: never creates the snapshot database and reports UNKNOWN explicitly. */
export async function readPendingSnapshotJournalExportResult(
  ownerUserId: string,
  factory: IDBFactory | null | undefined = typeof indexedDB === 'undefined' ? null : indexedDB,
): Promise<PendingSnapshotJournalReadResult> {
  if (!factory) return { status: 'unknown', reason: 'IndexedDB is unavailable' };
  const presence = await databasePresence(factory, PENDING_SNAPSHOT_DB_NAME);
  if (presence === 'absent') return { status: 'absent' };
  if (presence === 'unknown') return { status: 'unknown', reason: 'IndexedDB database listing failed' };
  const authority = new SnapshotDurableAuthority({
    indexedDB: factory,
    ownerUserId,
    dbName: PENDING_SNAPSHOT_DB_NAME,
  });
  try {
    const exported = await authority.exportOwner(ownerUserId);
    if (!hasJournalEvidence(exported)) return { status: 'absent' };
    return {
      status: 'exported',
      journal: {
        schemaVersion: PENDING_SNAPSHOT_JOURNAL_SCHEMA_VERSION,
        ownerUserId,
        export: exported,
      },
    };
  } catch (error) {
    return { status: 'unknown', reason: errorMessage(error) };
  } finally {
    authority.close();
  }
}

/** Backwards-compatible convenience wrapper: only a proven export is returned, absence/UNKNOWN become null. */
export async function readPendingSnapshotJournalExport(
  ownerUserId: string,
  factory: IDBFactory | null | undefined = typeof indexedDB === 'undefined' ? null : indexedDB,
): Promise<DataSafetyPendingSnapshotJournal | null> {
  const result = await readPendingSnapshotJournalExportResult(ownerUserId, factory);
  return result.status === 'exported' ? result.journal : null;
}

/** Rejects same-ID different-bytes journal candidates before any working-state write. */
export async function collectPendingSnapshotJournalRestoreConflicts(
  journal: unknown,
  factory: IDBFactory | null | undefined = typeof indexedDB === 'undefined' ? null : indexedDB,
): Promise<string[]> {
  if (journal === undefined) return [];
  const ownerUserId = isRecord(journal) && typeof journal['ownerUserId'] === 'string'
    ? journal['ownerUserId']
    : '';
  const errors = collectPendingSnapshotJournalValidationErrors(ownerUserId, journal);
  if (errors.length > 0) return errors;
  const typed = journal as DataSafetyPendingSnapshotJournal;
  const result = await readPendingSnapshotJournalExportResult(typed.ownerUserId, factory);
  // UNKNOWN is fail-closed: we cannot prove the caller has not rebound a same-ID candidate.
  if (result.status === 'unknown') return [`${JOURNAL_PREFIX}: durable journal presence UNKNOWN (${result.reason})`];
  if (result.status === 'absent') return [];
  const known = new Map(result.journal.export.candidates.map(record => [record.candidateId, record]));
  for (const candidate of typed.export.candidates) {
    const prior = known.get(candidate.candidateId);
    if (prior && !sameCandidateBinding(prior, candidate)) {
      return [`${JOURNAL_PREFIX}: Same candidate ID carries different bytes: ${candidate.candidateId}`];
    }
  }
  return [];
}

/**
 * Inspect-only journal import. Candidate evidence is written with original IDs/raw bytes; current
 * pointer, counter, receipts and journal are never advanced and are reported as source-only.
 */
export async function restorePendingSnapshotJournalInspectOnly(
  journal: DataSafetyPendingSnapshotJournal,
  factory: IDBFactory | null | undefined = typeof indexedDB === 'undefined' ? null : indexedDB,
): Promise<SnapshotRestoreResult | null> {
  // Validate before any factory/open effect: a direct helper call must never bypass envelope
  // binding, and malformed evidence must stay a raw artifact rather than become valid lineage.
  assertJournalRestorable(journal);
  if (!factory) return null;
  const authority = new SnapshotDurableAuthority({
    indexedDB: factory,
    ownerUserId: journal.ownerUserId,
    dbName: PENDING_SNAPSHOT_DB_NAME,
  });
  try {
    return await authority.restoreInspectOnly({
      ownerUserId: journal.ownerUserId,
      candidates: journal.export.candidates,
    });
  } finally {
    authority.close();
  }
}

/** Fail closed with the first structural error. The parameter is required; undefined is rejected. */
function assertJournalRestorable(journal: unknown): asserts journal is DataSafetyPendingSnapshotJournal {
  if (journal === undefined) throw new Error(`${JOURNAL_PREFIX} is required`);
  const ownerUserId = isRecord(journal) && typeof journal['ownerUserId'] === 'string' ? journal['ownerUserId'] : '';
  const errors = collectPendingSnapshotJournalValidationErrors(ownerUserId, journal);
  if (errors.length > 0) throw new Error(errors[0]);
}

/** Explicit receipt that authority metadata stays in the package artifact rather than being rewritten. */
export function describePendingSnapshotJournalSourceOnly(
  journal: DataSafetyPendingSnapshotJournal,
): PendingSnapshotJournalSourceOnly {
  const { current, counter, snapshot, receipts, journal: entries, unreadable } = journal.export;
  return {
    currentCandidateId: current?.candidateId ?? null,
    counterNextOrdinal: counter?.nextOrdinal ?? null,
    hasSnapshot: snapshot !== null,
    receipts: receipts.map(receipt => receipt.candidateId),
    journalEntries: entries.length,
    unreadable: unreadable.length,
  };
}

function samePendingBinding(
  left: BackupPendingOfflineSnapshotWrite,
  right: BackupPendingOfflineSnapshotWrite,
): boolean {
  return left.ownerUserId === right.ownerUserId
    && left.savedAt === right.savedAt
    && left.payload === right.payload;
}

function sameCandidateBinding(
  left: SnapshotOwnerExport['candidates'][number],
  right: SnapshotOwnerExport['candidates'][number],
): boolean {
  return left.ownerUserId === right.ownerUserId
    && left.savedAt === right.savedAt
    && left.payload === right.payload;
}

function hasJournalEvidence(exported: SnapshotOwnerExport): boolean {
  return exported.counter !== null
    || exported.current !== null
    || exported.snapshot !== null
    || exported.candidates.length > 0
    || exported.receipts.length > 0
    || exported.journal.length > 0
    || exported.unreadable.length > 0;
}

/** 'absent' only when listing succeeded and the name was not present; failures are UNKNOWN. */
async function databasePresence(factory: IDBFactory, name: string): Promise<'present' | 'absent' | 'unknown'> {
  if (typeof factory.databases !== 'function') return 'unknown';
  try {
    const databases = await factory.databases();
    return databases.some(database => database.name === name) ? 'present' : 'absent';
  } catch {
    return 'unknown';
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUuid(value: unknown): boolean {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isIsoTimestamp(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isPositiveOrdinal(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isNonNegativeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

/** Candidate payload must itself be bound to the same owner and savedAt (no rebinding via journal). */
function payloadBindingError(owner: string, savedAt: string, payload: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return 'payload must be valid JSON';
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['projects'])) {
    return 'payload must be an object with projects';
  }
  if (parsed['ownerUserId'] !== owner) return 'payload.ownerUserId must match ownerUserId';
  if (parsed['savedAt'] !== savedAt) return 'payload.savedAt must match candidate savedAt';
  return null;
}
