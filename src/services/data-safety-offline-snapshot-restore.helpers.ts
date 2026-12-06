import { AUTH_CONFIG } from '../config/auth.config';
import { CACHE_CONFIG } from '../config/sync.config';
import type { DataSafetyExportPackage } from './data-safety-package';
import {
  SnapshotDurableAuthority,
  type SnapshotCommittedCurrent,
} from './offline-snapshot-durable-authority';
import {
  collectPendingSnapshotJournalRestoreConflicts,
  collectPendingSnapshotRestoreValidationErrors,
  describePendingSnapshotJournalSourceOnly,
  importPendingSnapshotEvidenceInspectOnly,
  restorePendingSnapshotJournalInspectOnly,
  type PendingSnapshotJournalSourceOnly,
} from './data-safety-pending-snapshot.helpers';

const OFFLINE_SNAPSHOT_DB_NAME = 'nanoflow-offline-snapshots';
const OFFLINE_SNAPSHOT_STORE_NAME = 'snapshots';
const OFFLINE_SNAPSHOT_STORAGE_KEY = 'nanoflow.offline-cache-v2';
const OFFLINE_SNAPSHOT_RECORD_PREFIX = 'offline-snapshot:';
const LEGACY_OFFLINE_SNAPSHOT_RECORD_ID = 'offline-snapshot';
const OFFLINE_SNAPSHOT_ENVELOPE_VERSION = CACHE_CONFIG.CACHE_VERSION;

type UnknownRecord = Record<string, unknown>;

export interface DataSafetyOfflineSnapshotRecord extends UnknownRecord {
  id: string;
}

export interface DataSafetyOfflineSnapshotRestoreSnapshot {
  scopedLocalStorageValue: string | null;
  scopedIndexedDbRecord: DataSafetyOfflineSnapshotRecord | null;
  legacyLocalStorageValue?: string | null;
  legacyIndexedDbRecord?: DataSafetyOfflineSnapshotRecord | null;
  /** Pre-image capture of the durable authority current that owns the before bytes. */
  authorityBefore?: { candidateId: string; ordinal: number } | null;
}

export function collectOfflineSnapshotRestoreValidationErrors(pkg: DataSafetyExportPackage): string[] {
  const pendingErrors = collectPendingSnapshotRestoreValidationErrors(
    pkg.ownerUserId,
    pkg.localState.offlineSnapshots?.pendingWrites,
  );
  try {
    readCanonicalOfflineSnapshotPayload(pkg);
    return pendingErrors;
  } catch (error) {
    return [...pendingErrors, error instanceof Error ? error.message : String(error)];
  }
}

/** Async journal fence: rejects same-ID different-bytes durable evidence before any working-state write. */
export async function collectOfflineSnapshotPendingJournalRestoreConflicts(
  pkg: DataSafetyExportPackage,
): Promise<string[]> {
  return await collectPendingSnapshotJournalRestoreConflicts(
    pkg.localState.offlineSnapshots?.pendingJournal,
  );
}

export async function readOfflineSnapshotRestoreSnapshot(
  ownerUserId: string,
): Promise<DataSafetyOfflineSnapshotRestoreSnapshot> {
  const db = await openOfflineSnapshotDatabase();
  try {
    const snapshot: DataSafetyOfflineSnapshotRestoreSnapshot = {
      scopedLocalStorageValue: readLocalStorageValue(getScopedStorageKey(ownerUserId)),
      scopedIndexedDbRecord: db
        ? await readSnapshotRecord(db, getScopedRecordId(ownerUserId))
        : null,
    };
    if (ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      snapshot.legacyLocalStorageValue = readLocalStorageValue(OFFLINE_SNAPSHOT_STORAGE_KEY);
      snapshot.legacyIndexedDbRecord = db
        ? await readSnapshotRecord(db, LEGACY_OFFLINE_SNAPSHOT_RECORD_ID)
        : null;
    }
    // Capture the durable current that owns these before bytes so a controlled restore can CAS on
    // it instead of trusting the legacy raw bytes. Absence (no current) is recorded as null; a
    // corrupt current is left UNDEFINED so the restore path fails closed rather than guessing.
    const authority = typeof indexedDB === 'undefined' ? null : new SnapshotDurableAuthority({ indexedDB });
    if (authority) {
      try {
        const current = await authority.readCommittedCurrent(ownerUserId);
        snapshot.authorityBefore = current ? { candidateId: current.candidateId, ordinal: current.ordinal } : null;
      } catch {
        // leave authorityBefore undefined (unknown/corrupt) -> restore will refuse raw promotion
      } finally {
        authority.close();
      }
    }
    return snapshot;
  } finally {
    db?.close();
  }
}

export interface PendingSnapshotRestoreReceipt {
  pendingWrites: { imported: string[]; retained: string[] };
  journal: PendingSnapshotJournalSourceOnly | null;
}

/**
 * Marker-captured authority witness for a controlled snapshot restore.
 *
 * - `restoreCandidateId` is this restore's OWN client UUID, reused verbatim by every retry so a
 *   repeated attempt re-verifies its full receipt/snapshot lineage instead of minting a new current.
 * - `plannedForwardCandidateId` is the forward candidate the interrupted restore committed (or was
 *   about to commit) and MUST be persisted in the durable marker BEFORE that commit. It is the only
 *   live lineage besides `beforeCurrent` this restore accepts; the ordinal is read from the live
 *   current ONLY when its candidate UUID equals this marker-captured value.
 * - `beforeCurrent` is the durable current that owned the captured before bytes; `null` is an
 *   explicit absence proof (no current existed at capture time).
 */
export interface RestoreAuthorityWitness {
  readonly restoreCandidateId: string;
  readonly plannedForwardCandidateId?: string;
  readonly beforeCurrent: { candidateId: string; ordinal: number } | null;
}

export async function restoreOfflineSnapshot(pkg: DataSafetyExportPackage): Promise<PendingSnapshotRestoreReceipt> {
  // A package carries no marker witness, so this path is only valid when the owner has no durable
  // authority current. Decide that BEFORE any evidence import write so a rejection is effect-free.
  const canonical = readCanonicalOfflineSnapshotPayload(pkg);
  if (canonical !== undefined) await assertNoDurableCurrent(pkg.ownerUserId);
  // Inspect-only evidence import: original IDs/raw bytes into the pending registry, never a working graph.
  const pendingWrites = pkg.localState.offlineSnapshots?.pendingWrites;
  const writesReceipt = pendingWrites === undefined
    ? { imported: [] as string[], retained: [] as string[] }
    : importPendingSnapshotEvidenceInspectOnly(pkg.ownerUserId, pendingWrites);
  const pendingJournal = pkg.localState.offlineSnapshots?.pendingJournal;
  const journalSourceOnly = pendingJournal
    ? describePendingSnapshotJournalSourceOnly(pendingJournal)
    : null;
  if (pendingJournal) {
    await restorePendingSnapshotJournalInspectOnly(pendingJournal);
  }
  const receipt: PendingSnapshotRestoreReceipt = {
    pendingWrites: { imported: writesReceipt.imported, retained: writesReceipt.retained },
    journal: journalSourceOnly,
  };
  if (canonical === undefined) return receipt;
  // A package carries no marker witness, so this path may only promote bytes that have no durable
  // authority current to overwrite. With a live current it rejects BEFORE any raw mutation.
  const clearsLegacy = pkg.ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID;
  await restoreOfflineSnapshotRestoreSnapshot(pkg.ownerUserId, {
    scopedLocalStorageValue: canonical,
    scopedIndexedDbRecord: canonical === null
      ? null
      : {
        id: getScopedRecordId(pkg.ownerUserId),
        ownerUserId: pkg.ownerUserId,
        data: canonical,
      },
    // Preserve the previous canonical-restore semantics: local-mode restore clears legacy copies.
    ...(clearsLegacy ? { legacyLocalStorageValue: null, legacyIndexedDbRecord: null } : {}),
  });
  return receipt;
}

/**
 * Controlled restore of captured snapshot bytes.
 *
 * Order is authoritative: the durable authority CAS (candidate + receipt + snapshot + current in one
 * transaction) runs BEFORE any localStorage/IndexedDB mutation, and the localStorage mirror runs in a
 * second verifying transaction that skips (and fails) when a newer current already exists. Dropping an
 * existing current by raw-writing the shared snapshot row is never allowed: without a witness this
 * path rejects when a live current exists, and only an absent lineage may fall back to a raw legacy
 * write. An absent before-image restores an authoritative empty envelope rather than leaving a
 * dangling current.
 */
export async function restoreOfflineSnapshotRestoreSnapshot(
  ownerUserId: string,
  snapshot: DataSafetyOfflineSnapshotRestoreSnapshot,
  witness?: RestoreAuthorityWitness,
): Promise<void> {
  const controlled = await reconcileRestoredAuthority(ownerUserId, snapshot, witness);
  if (!controlled) {
    restoreLocalStorageValue(getScopedStorageKey(ownerUserId), snapshot.scopedLocalStorageValue);
  }
  if (snapshot.legacyLocalStorageValue !== undefined) {
    restoreLocalStorageValue(OFFLINE_SNAPSHOT_STORAGE_KEY, snapshot.legacyLocalStorageValue);
  }
  if (!controlled) {
    const db = await requireOfflineSnapshotDatabase();
    try {
      const tx = db.transaction(OFFLINE_SNAPSHOT_STORE_NAME, 'readwrite');
      const store = tx.objectStore(OFFLINE_SNAPSHOT_STORE_NAME);
      restoreSnapshotRecord(store, getScopedRecordId(ownerUserId), snapshot.scopedIndexedDbRecord);
      if (snapshot.legacyIndexedDbRecord !== undefined) {
        restoreSnapshotRecord(store, LEGACY_OFFLINE_SNAPSHOT_RECORD_ID, snapshot.legacyIndexedDbRecord);
      }
      await waitForTransaction(tx);
    } finally {
      db.close();
    }
    return;
  }
  if (snapshot.legacyIndexedDbRecord !== undefined) {
    const db = await requireOfflineSnapshotDatabase();
    try {
      const tx = db.transaction(OFFLINE_SNAPSHOT_STORE_NAME, 'readwrite');
      restoreSnapshotRecord(
        tx.objectStore(OFFLINE_SNAPSHOT_STORE_NAME),
        LEGACY_OFFLINE_SNAPSHOT_RECORD_ID,
        snapshot.legacyIndexedDbRecord,
      );
      await waitForTransaction(tx);
    } finally {
      db.close();
    }
  }
}

export function normalizeOfflineSnapshotRestoreSnapshot(
  value: unknown,
): DataSafetyOfflineSnapshotRestoreSnapshot | null {
  if (!isUnknownRecord(value)
    || !isNullableString(value['scopedLocalStorageValue'])
    || !isNullableSnapshotRecord(value['scopedIndexedDbRecord'])) {
    return null;
  }
  if (value['legacyLocalStorageValue'] !== undefined
    && !isNullableString(value['legacyLocalStorageValue'])) {
    return null;
  }
  if (value['legacyIndexedDbRecord'] !== undefined
    && !isNullableSnapshotRecord(value['legacyIndexedDbRecord'])) {
    return null;
  }
  const authorityBefore = normalizeAuthorityBefore(value['authorityBefore']);
  return {
    scopedLocalStorageValue: value['scopedLocalStorageValue'],
    scopedIndexedDbRecord: value['scopedIndexedDbRecord'],
    ...(value['authorityBefore'] === undefined ? {} : { authorityBefore }),
    ...(value['legacyLocalStorageValue'] === undefined
      ? {}
      : { legacyLocalStorageValue: value['legacyLocalStorageValue'] }),
    ...(value['legacyIndexedDbRecord'] === undefined
      ? {}
      : { legacyIndexedDbRecord: value['legacyIndexedDbRecord'] }),
  };
}

function readCanonicalOfflineSnapshotPayload(pkg: DataSafetyExportPackage): string | null | undefined {
  const value = pkg.localState.offlineSnapshots;
  if (value === undefined || value === null) return undefined;
  if (!isUnknownRecord(value)) {
    throw new Error('localState.offlineSnapshots must be an object');
  }
  const keys = Object.keys(value);
  const unknownKeys = keys.filter(key => key !== 'localStorage' && key !== 'indexedDb'
    && key !== 'pendingWrites' && key !== 'pendingJournal');
  if (unknownKeys.length > 0) {
    throw new Error(`localState.offlineSnapshots contains unsupported key(s): ${unknownKeys.join(', ')}`);
  }
  const hasLocalStorage = Object.prototype.hasOwnProperty.call(value, 'localStorage');
  const hasIndexedDb = Object.prototype.hasOwnProperty.call(value, 'indexedDb');
  if (!hasLocalStorage && !hasIndexedDb) return undefined;
  const localStorageValue = value['localStorage'];
  const indexedDbValue = value['indexedDb'];
  if (hasLocalStorage && !isNullableString(localStorageValue)) {
    throw new Error('localState.offlineSnapshots.localStorage must be a string or null');
  }
  if (hasIndexedDb && !isNullableString(indexedDbValue)) {
    throw new Error('localState.offlineSnapshots.indexedDb must be a string or null');
  }
  if (typeof localStorageValue === 'string'
    && typeof indexedDbValue === 'string'
    && localStorageValue !== indexedDbValue) {
    throw new Error('localState.offlineSnapshots mirrors differ');
  }
  const canonical = typeof localStorageValue === 'string'
    ? localStorageValue
    : typeof indexedDbValue === 'string'
      ? indexedDbValue
      : null;
  return canonical === null
    ? null
    : validateAndNormalizeOfflineSnapshotPayload(canonical, pkg);
}

function validateAndNormalizeOfflineSnapshotPayload(
  raw: string,
  pkg: DataSafetyExportPackage,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('localState.offlineSnapshots payload is invalid JSON');
  }
  if (!isUnknownRecord(parsed) || !Array.isArray(parsed['projects'])) {
    throw new Error('localState.offlineSnapshots payload must contain projects');
  }
  const ownerUserId = parsed['ownerUserId'];
  if (ownerUserId !== pkg.ownerUserId) {
    if (!(ownerUserId === undefined && pkg.ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID)) {
      throw new Error('localState.offlineSnapshots.ownerUserId does not match restore owner');
    }
    parsed['ownerUserId'] = pkg.ownerUserId;
  }
  if (typeof parsed['savedAt'] !== 'string' || Number.isNaN(Date.parse(parsed['savedAt']))) {
    throw new Error('localState.offlineSnapshots.savedAt must be an ISO timestamp');
  }
  const visibleProjectIds = new Set(pkg.localData.projects.map(project => project.id));
  parsed['projects'].forEach((project, projectIndex) => {
    const prefix = `localState.offlineSnapshots.projects[${projectIndex}]`;
    if (!isUnknownRecord(project)
      || typeof project['id'] !== 'string'
      || !visibleProjectIds.has(project['id'])
      || !Array.isArray(project['tasks'])
      || !Array.isArray(project['connections'])) {
      throw new Error(`${prefix} is invalid or outside the package project scope`);
    }
    project['tasks'].forEach((task, taskIndex) => {
      if (!isUnknownRecord(task) || typeof task['content'] !== 'string') {
        throw new Error(`${prefix}.tasks[${taskIndex}].content must be a string`);
      }
    });
  });
  return JSON.stringify(parsed);
}

function openOfflineSnapshotDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(OFFLINE_SNAPSHOT_DB_NAME, 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(OFFLINE_SNAPSHOT_STORE_NAME)) {
        request.result.createObjectStore(OFFLINE_SNAPSHOT_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

async function requireOfflineSnapshotDatabase(): Promise<IDBDatabase> {
  const db = await openOfflineSnapshotDatabase();
  if (!db) throw new Error('IndexedDB unavailable for offline snapshot restore');
  return db;
}

function readSnapshotRecord(
  db: IDBDatabase,
  id: string,
): Promise<DataSafetyOfflineSnapshotRecord | null> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OFFLINE_SNAPSHOT_STORE_NAME, 'readonly');
    const request = tx.objectStore(OFFLINE_SNAPSHOT_STORE_NAME).get(id);
    request.onsuccess = () => resolve((request.result as DataSafetyOfflineSnapshotRecord | undefined) ?? null);
    request.onerror = () => reject(request.error);
  });
}

function restoreSnapshotRecord(
  store: IDBObjectStore,
  id: string,
  record: DataSafetyOfflineSnapshotRecord | null,
): void {
  if (record === null) {
    store.delete(id);
    return;
  }
  store.put(record);
}

function readLocalStorageValue(key: string): string | null {
  return typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
}

function restoreLocalStorageValue(key: string, value: string | null): void {
  if (typeof localStorage === 'undefined') {
    if (value !== null) throw new Error('localStorage unavailable for offline snapshot restore');
    return;
  }
  if (value === null) {
    localStorage.removeItem(key);
    return;
  }
  localStorage.setItem(key, value);
}

function getScopedStorageKey(ownerUserId: string): string {
  return `${OFFLINE_SNAPSHOT_STORAGE_KEY}.${ownerUserId}`;
}

function getScopedRecordId(ownerUserId: string): string {
  return `${OFFLINE_SNAPSHOT_RECORD_PREFIX}${ownerUserId}`;
}

function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('offline snapshot transaction aborted'));
  });
}

function isNullableString(value: unknown): value is string | null {
  return typeof value === 'string' || value === null;
}

function isNullableSnapshotRecord(value: unknown): value is DataSafetyOfflineSnapshotRecord | null {
  return value === null || (isUnknownRecord(value) && typeof value['id'] === 'string');
}

function isUnknownRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Typed, effect-free rejection when a durable current exists and no witness can bind to it. */
async function assertNoDurableCurrent(ownerUserId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const authority = new SnapshotDurableAuthority({ indexedDB });
  try {
    const live = await authority.readCommittedCurrent(ownerUserId);
    if (live !== null) {
      throw new Error(
        'offline snapshot restore refused: a durable authority current exists but no marker witness was supplied',
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('offline snapshot restore refused')) throw error;
    throw new Error('offline snapshot restore refused: durable authority lineage is unreadable', { cause: error });
  } finally {
    authority.close();
  }
}

/**
 * CAS the restored bytes into durable authority BEFORE any raw storage mutation.
 *
 * Returns true when the authority now owns the restored bytes (raw mirrors are then only allowed
 * through a verifying mirror transaction); returns false ONLY for a proven no-authority legacy
 * state (no current and no witness), where a raw legacy write remains compatible.
 */
async function reconcileRestoredAuthority(
  ownerUserId: string,
  snapshot: DataSafetyOfflineSnapshotRestoreSnapshot,
  witness: RestoreAuthorityWitness | undefined,
): Promise<boolean> {
  if (typeof indexedDB === 'undefined') {
    // No durable authority in this environment: legacy raw restore is the only path.
    return false;
  }
  const authority = new SnapshotDurableAuthority({ indexedDB });
  try {
    let live: SnapshotCommittedCurrent | null;
    try {
      live = await authority.readCommittedCurrent(ownerUserId);
    } catch (error) {
      // Corrupt/unreadable lineage must fail closed: never manufacture or overwrite authority.
      throw new Error(
        'offline snapshot restore refused: durable authority lineage is unreadable',
        { cause: error },
      );
    }
    if (live === null && witness === undefined) {
      // Proven absence of any durable current: legacy-compatible raw restore.
      return false;
    }
    const lineage = resolveRestoreLineage(live, ownerUserId, witness);
    const payload = resolveRestorePayload(ownerUserId, snapshot, live);
    await authority.restoreCommittedCurrent({
      ownerUserId,
      candidateId: witness?.restoreCandidateId ?? crypto.randomUUID(),
      savedAt: payload.savedAt,
      payload: payload.raw,
      acceptCurrent: lineage.acceptCurrent,
      allowAbsent: lineage.allowAbsent,
    });
    await mirrorRestoredCurrent(authority, ownerUserId, witness?.restoreCandidateId ?? '', payload.raw);
    return true;
  } finally {
    authority.close();
  }
}

interface ResolvedRestoreLineage {
  acceptCurrent: { candidateId: string; ordinal: number }[];
  allowAbsent: boolean;
}

/**
 * The marker witness is authoritative; the live read is used ONLY to verify a marker-captured UUID
 * and to read its ordinal. A live current that is not the witness (or the captured before current)
 * rejects BEFORE any mutation, so a newer writer can never be evicted by a restore.
 */
function resolveRestoreLineage(
  live: SnapshotCommittedCurrent | null,
  ownerUserId: string,
  witness: RestoreAuthorityWitness | undefined,
): ResolvedRestoreLineage {
  if (witness === undefined) {
    throw new Error(
      'offline snapshot restore refused: a durable authority current exists but no marker witness was supplied',
    );
  }
  validateRestoreWitness(witness);
  if (live === null) {
    // No current at all. Disappearance of a captured before-current fails closed, but a forward
    // candidate that never committed (crash before the commit) leaves a genuine absence.
    if (witness.beforeCurrent !== null) {
      throw new Error('offline snapshot restore refused: durable authority current disappeared');
    }
    return { acceptCurrent: [], allowAbsent: true };
  }
  const before = witness.beforeCurrent;
  const planned = witness.plannedForwardCandidateId;
  const matchesBefore = before !== null
    && live.candidateId === before.candidateId
    && live.ordinal === before.ordinal;
  const matchesPlanned = planned !== undefined && live.candidateId === planned;
  // A retry of our OWN restore lands on our restore candidate; the authority then re-verifies the
  // full receipt/snapshot lineage and reports already-restored (or fails closed if tampered).
  const matchesSelf = live.candidateId === witness.restoreCandidateId;
  if (!matchesBefore && !matchesPlanned && !matchesSelf) {
    throw new Error(
      'offline snapshot restore refused: live authority current is not the marker-captured lineage',
    );
  }
  if (before !== null && before.candidateId === live.candidateId && before.ordinal !== live.ordinal) {
    throw new Error('offline snapshot restore refused: captured lineage ordinal does not match');
  }
  return { acceptCurrent: [{ candidateId: live.candidateId, ordinal: live.ordinal }], allowAbsent: false };
}

function validateRestoreWitness(witness: RestoreAuthorityWitness): void {
  if (typeof witness !== 'object' || witness === null) {
    throw new Error('offline snapshot restore witness must be an object');
  }
  if (!isClientUuid(witness.restoreCandidateId)) {
    throw new Error('offline snapshot restore witness requires a client-generated restore candidate UUID');
  }
  if (witness.plannedForwardCandidateId !== undefined
    && !isClientUuid(witness.plannedForwardCandidateId)) {
    throw new Error('offline snapshot restore witness plannedForwardCandidateId must be a client UUID');
  }
  const before = witness.beforeCurrent;
  if (before !== null) {
    if (typeof before !== 'object'
      || !isClientUuid(before.candidateId)
      || typeof before.ordinal !== 'number'
      || !Number.isSafeInteger(before.ordinal)
      || before.ordinal <= 0) {
      throw new Error('offline snapshot restore witness beforeCurrent must be a captured candidate UUID and positive ordinal');
    }
  }
}

function resolveRestorePayload(
  ownerUserId: string,
  snapshot: DataSafetyOfflineSnapshotRestoreSnapshot,
  live: SnapshotCommittedCurrent | null,
): { raw: string; savedAt: string } {
  const record = snapshot.scopedIndexedDbRecord;
  let indexedDbRaw: string | null = null;
  if (record !== null) {
    const value = record['data'];
    if (typeof value !== 'string') {
      throw new Error('offline snapshot restore refused: captured IndexedDB record has no payload bytes');
    }
    indexedDbRaw = value;
  }
  const mirrorRaw = snapshot.scopedLocalStorageValue;
  if (indexedDbRaw !== null && mirrorRaw !== null && mirrorRaw !== indexedDbRaw) {
    // Divergent mirrors: guessing which side is the pre-image would silently drop the other.
    throw new Error('offline snapshot restore refused: captured snapshot mirrors disagree');
  }
  const raw = indexedDbRaw ?? mirrorRaw;
  if (raw !== null) {
    return { raw, savedAt: readRestoreEnvelopeSavedAt(raw, ownerUserId) };
  }
  // Absent before-image: restore an authoritative empty envelope for this owner instead of leaving
  // the previous current pointing at bytes the user removed.
  const savedAt = live?.savedAt ?? new Date().toISOString();
  return {
    raw: JSON.stringify({ projects: [], version: OFFLINE_SNAPSHOT_ENVELOPE_VERSION, ownerUserId, savedAt }),
    savedAt,
  };
}

function readRestoreEnvelopeSavedAt(raw: string, ownerUserId: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('offline snapshot restore refused: captured bytes are not valid JSON');
  }
  if (!isUnknownRecord(parsed) || !Array.isArray(parsed['projects'])) {
    throw new Error('offline snapshot restore refused: captured bytes are not a snapshot envelope');
  }
  if (parsed['ownerUserId'] !== ownerUserId) {
    // The authority binds payload owner to the candidate; rewriting the captured bytes would break
    // the before-image, so an unbound/foreign capture fails closed instead.
    throw new Error('offline snapshot restore refused: captured bytes are not bound to this owner');
  }
  const savedAt = parsed['savedAt'];
  if (typeof savedAt !== 'string' || Number.isNaN(Date.parse(savedAt))) {
    throw new Error('offline snapshot restore refused: captured bytes lack a valid savedAt');
  }
  return savedAt;
}

/** Second, verifying transaction: mirror authoritative bytes and refuse if a newer current landed. */
async function mirrorRestoredCurrent(
  authority: SnapshotDurableAuthority,
  ownerUserId: string,
  restoreCandidateId: string,
  payload: string,
): Promise<void> {
  const restored = await authority.readCommittedCurrent(ownerUserId);
  if (restored === null) throw new Error('offline snapshot restore failed: restored authority current is missing');
  if (restoreCandidateId === '' || restored.candidateId !== restoreCandidateId) {
    // A newer commit won after our CAS: report failure instead of mirroring someone else's bytes.
    throw new Error('offline snapshot restore refused: a newer authority current replaced the restore');
  }
  const mirrored = await authority.mirrorCurrent(
    { ownerUserId, candidateId: restored.candidateId },
    candidate => {
      if (candidate !== payload) return false;
      restoreLocalStorageValue(getScopedStorageKey(ownerUserId), candidate);
      return true;
    },
  );
  if (mirrored.status === 'skipped-newer-current') {
    throw new Error('offline snapshot restore refused: a newer authority current replaced the restore');
  }
  if (mirrored.status !== 'mirrored') {
    throw new Error('offline snapshot restore refused: authoritative bytes could not be mirrored');
  }
}

function isClientUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function normalizeAuthorityBefore(value: unknown): { candidateId: string; ordinal: number } | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const record = value as { candidateId?: unknown; ordinal?: unknown };
  if (typeof record.candidateId !== 'string' || typeof record.ordinal !== 'number' || !Number.isSafeInteger(record.ordinal)) return undefined;
  return { candidateId: record.candidateId, ordinal: record.ordinal };
}
