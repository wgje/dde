import { mergeProjectConflictResolutionArchives } from './project-conflict-resolution-settlement.helpers';
import { mergeTaskReplayIdentityConflictArchives } from './queue-conflict-recovery.helpers';
import { filterArchivedFocusActions, filterArchivedFocusDeadLetters, filterArchivedFocusQueueSource, focusActionQueueSourceItems } from './focus-conflict-archive-queue.helpers';
import { getQueuedActionOperationIdentity, normalizeQueuedActionForOutbox } from './action-queue-outbox-normalization.helpers';
import type { DeadLetterItem } from './action-queue.types';
import type { DeadLetterBackupRecord, QueueBackupRecord } from './queue-backup.service';
import {
  decodeFocusConflictArchiveRecord,
  getFocusConflictArchiveRecordId,
  type FocusConflictArchiveRecord,
  type FocusConflictSupersededAttempt,
} from './focus-conflict-archive.helpers';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { normalizeDeadLetterBackupRecord } from './data-safety-indexeddb-action-queue-local-state';
import { extractRestorableDeadLetters, mergeRestoredDeadLetters } from './action-queue-owner-dead-letter-restore.helpers';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import { readDeadLetterRemovalDigests } from './queue-backup-deadletter-write.helpers';

const DB_NAME = 'nanoflow-queue-backup';
const STORE_NAME = 'queue-backup';
export interface FocusArchiveDeadLetterRestoreSnapshot {
  indexedDb: DeadLetterBackupRecord | null;
  localStorage: string | null;
  /** Undefined is a legacy marker that did not capture this record; null is captured absence. */
  focusConflictArchives?: FocusConflictArchiveRecord | null;
}
interface DatabaseSnapshot {
  deadLetters: DeadLetterBackupRecord | null;
  archive: FocusConflictArchiveRecord | null;
}
class ConcurrentArchiveRestoreError extends Error {}

function openArchiveDb(create: boolean): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') throw new Error('Focus archive IndexedDB is unavailable');
  return new Promise((resolve, reject) => {
    const request = create ? indexedDB.open(DB_NAME, 1) : indexedDB.open(DB_NAME);
    let absent = false;
    request.onupgradeneeded = () => {
      if (!create) { absent = true; request.transaction?.abort(); return; }
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) { db.close(); reject(new Error('Focus archive store is missing')); return; }
      resolve(db);
    };
    request.onerror = () => { if (absent) resolve(null); else reject(request.error ?? new Error('Focus archive open failed')); };
    request.onblocked = () => reject(new Error('Focus archive database open blocked'));
  });
}
function readValues(db: IDBDatabase, ids: string[]): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const requests = ids.map(id => tx.objectStore(STORE_NAME).get(id));
    tx.oncomplete = () => resolve(requests.map(request => request.result ?? null));
    tx.onerror = () => reject(tx.error ?? new Error('Focus archive read failed'));
    tx.onabort = () => reject(tx.error ?? new Error('Focus archive read aborted'));
  });
}
function extractOwnerScopedDeadLetters(items: unknown[], owner: string): DeadLetterItem[] {
  const restored = extractRestorableDeadLetters(items, owner, item => {
    const payload: unknown = item.action.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
    const source = (payload as Record<string, unknown>)['sourceUserId'];
    // Legacy owner-scoped records may omit sourceUserId. An explicit source is
    // authoritative and cannot be replaced by the destination envelope's owner.
    return source === undefined ? owner : typeof source === 'string' ? source : '';
  });
  if (restored.length !== items.length) {
    throw new Error('Focus archive dead letters contain invalid or foreign owner payloads');
  }
  return restored;
}
function decodeDeadLetters(value: unknown, owner: string): DeadLetterBackupRecord | null {
  if (value === null) return null;
  const record = normalizeDeadLetterBackupRecord(value);
  if (!record || record.id !== `dead-letter-backup:${owner}` || record.ownerUserId !== owner
    || canonicalizePersistedValue(record) !== canonicalizePersistedValue(value)) {
    throw new Error('Invalid Focus archive dead-letter preimage');
  }
  extractOwnerScopedDeadLetters(record.deadLetters, owner);
  return record;
}
async function readDatabaseSnapshot(db: IDBDatabase, owner: string): Promise<DatabaseSnapshot> {
  const [deadLetters, archive] = await readValues(db, [`dead-letter-backup:${owner}`, getFocusConflictArchiveRecordId(owner)]);
  return { deadLetters: decodeDeadLetters(deadLetters, owner), archive: await decodeFocusConflictArchiveRecord(archive, owner) };
}
/** Capture all records changed by queue/archive transitions in one readonly transaction. */
export async function readFocusArchiveQueueRestoreSnapshot(owner: string): Promise<{
  actionQueueBackupRecord: QueueBackupRecord | null;
  deadLetterBackupRecord: DeadLetterBackupRecord | null;
  focusConflictArchiveRecord: FocusConflictArchiveRecord | null;
}> {
  const db = await openArchiveDb(false);
  try {
    const [queue, deadLetters, archive] = db ? await readValues(db, [
      `queue-backup:${owner}`, `dead-letter-backup:${owner}`, getFocusConflictArchiveRecordId(owner),
    ]) : [null, null, null];
    return {
      actionQueueBackupRecord: queue as QueueBackupRecord | null,
      deadLetterBackupRecord: deadLetters as DeadLetterBackupRecord | null,
      focusConflictArchiveRecord: await decodeFocusConflictArchiveRecord(archive, owner),
    };
  } finally { db?.close(); }
}

export async function readFocusConflictArchiveBackupRecord(owner: string): Promise<FocusConflictArchiveRecord | null> {
  const db = await openArchiveDb(false);
  if (!db) return null;
  try {
    const [archive] = await readValues(db, [getFocusConflictArchiveRecordId(owner)]);
    return await decodeFocusConflictArchiveRecord(archive, owner);
  } finally { db.close(); }
}

/** Capture the archive and its source queue in one transaction, retaining original export IDs/bytes. */
export async function readFocusArchiveDeadLetterExportSnapshot(owner: string): Promise<{
  focusConflictArchives: FocusConflictArchiveRecord | null; deadLetters: unknown[]; actionQueue: unknown;
  removalEvidence: string[];
}> {
  const db = await openArchiveDb(false);
  try {
    const removalId = 'dead-letter-removal:' + owner;
    const [rawDeadLetters, rawArchive, rawQueue, rawRemovals] = db ? await readValues(db, [
      'dead-letter-backup:' + owner, getFocusConflictArchiveRecordId(owner), 'queue-backup:' + owner, removalId,
    ]) : [null, null, null, null];
    const removed = readDeadLetterRemovalDigests(rawRemovals ?? undefined, removalId, owner);
    if (removed === null) throw new Error('Invalid dead-letter removal evidence');
    const archive = await decodeFocusConflictArchiveRecord(rawArchive, owner);
    let durable: unknown[] = [];
    if (rawDeadLetters !== null) {
      const record = rawDeadLetters as Partial<DeadLetterBackupRecord>;
      if (!record || record.id !== `dead-letter-backup:${owner}` || record.ownerUserId !== owner
        || !Array.isArray(record.deadLetters)) throw new Error('Invalid dead-letter export envelope');
      durable = record.deadLetters;
    }
    const raw = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
    const mirror: unknown = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(mirror)) throw new Error('Invalid dead-letter export mirror');
    const signatures = new Set<string>();
    const deadLetters = filterArchived([...durable, ...mirror], archive).filter(item => {
      const action = item && typeof item === 'object' ? (item as { action?: unknown }).action : null;
      const payload = action && typeof action === 'object' ? (action as { payload?: unknown }).payload : null;
      const source = payload && typeof payload === 'object' ? (payload as { sourceUserId?: unknown }).sourceUserId : undefined;
      if (source !== undefined && source !== owner) throw new Error('Dead-letter export has a foreign owner payload');
      const signature = canonicalizePersistedValue(item);
      if (removed.has(canonicalizePersistedValue({ owner, item })) || signatures.has(signature)) return false;
      signatures.add(signature); return true;
    });
    const queueRecord = rawQueue as QueueBackupRecord | null;
    if (queueRecord && (queueRecord.id !== `queue-backup:${owner}` || queueRecord.ownerUserId !== owner
      || !Array.isArray(queueRecord.actions))) throw new Error('Invalid Focus action queue export envelope');
    const rawQueueMirror = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`);
    const queueMirror: unknown = rawQueueMirror === null ? null : JSON.parse(rawQueueMirror);
    const combined = [...focusActionQueueSourceItems(queueMirror), ...(queueRecord?.actions ?? [])];
    const queueSignatures = new Set<string>();
    const queueItems = combined.filter(item => {
      const signature = canonicalizePersistedValue(item);
      if (queueSignatures.has(signature)) return false;
      queueSignatures.add(signature); return true;
    });
    const actionQueue = queueMirror === null && !queueRecord ? null
      : filterArchivedFocusQueueSource(Array.isArray(queueMirror) || queueMirror === null ? queueItems
        : { ...(queueMirror as Record<string, unknown>),
          ...(Array.isArray((queueMirror as Record<string, unknown>)['actions']) ? { actions: queueItems } : { queue: queueItems }) }, archive);
    return { focusConflictArchives: archive, deadLetters, actionQueue, removalEvidence: [...removed] };
  } finally { db?.close(); }
}

/** Cryptographically validate both inputs before any restore writer is opened. */
export async function preflightFocusArchiveRestore(owner: string, incoming: unknown): Promise<FocusConflictArchiveRecord | null> {
  const decoded = await decodeFocusConflictArchiveRecord(incoming, owner);
  const snapshot = await readFocusArchiveQueueRestoreSnapshot(owner);
  const archive = mergeArchives(snapshot.focusConflictArchiveRecord, decoded);
  filterArchivedFocusActions(snapshot.actionQueueBackupRecord?.actions ?? [], archive);
  const mirror = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`);
  if (mirror !== null) filterArchivedFocusActions(focusActionQueueSourceItems(JSON.parse(mirror)), archive);
  return archive;
}

export async function preflightFocusArchiveActionQueue(owner: string, incoming: unknown, actions: unknown): Promise<FocusConflictArchiveRecord | null> {
  const archive = await preflightFocusArchiveRestore(owner, incoming);
  filterArchivedFocusActions(focusActionQueueSourceItems(actions), archive);
  return archive;
}

function mergeFocusRestoreDeadLetters(current: DeadLetterItem[], incoming: DeadLetterItem[]) {
  const identities = new Map<string, string>();
  for (const item of [...current, ...incoming]) {
    const identity = getQueuedActionOperationIdentity(item.action.operationId) ?? `action:${item.action.id}`;
    const signature = canonicalizePersistedValue({ ...item,
      action: { ...normalizeQueuedActionForOutbox(item.action), syncState: 'dead_letter' } });
    const previous = identities.get(identity);
    if (previous !== undefined && previous !== signature) {
      throw new Error('Focus archive dead-letter restore identity conflict');
    }
    identities.set(identity, signature);
  }
  if (identities.size > LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE) {
    throw new Error('Focus archive restore exceeds dead-letter capacity; refusing to discard items');
  }
  const merged = mergeRestoredDeadLetters(current, incoming);
  if (merged.queue.length !== identities.size) throw new Error('Focus archive restore would discard dead letters');
  return merged;
}

/** Read the verified durable restore result without trusting the previous runtime queue. */
export async function readFocusArchiveRestoredDeadLetters(owner: string): Promise<DeadLetterItem[]> {
  const db = await openArchiveDb(false);
  try {
    const state = db ? await readDatabaseSnapshot(db, owner) : { deadLetters: null, archive: null };
    const raw = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
    const items = extractOwnerScopedDeadLetters(filterArchived(state.deadLetters?.deadLetters ?? [], state.archive), owner);
    return mergeFocusRestoreDeadLetters(items, parseLocalDeadLetters(raw, owner, state.archive)).queue;
  } finally { db?.close(); }
}

function mergeArchives(current: FocusConflictArchiveRecord | null, incoming: FocusConflictArchiveRecord | null): FocusConflictArchiveRecord | null {
  if (!incoming) return current;
  if (!current) return incoming;
  const entries = [...current.archives];
  for (const candidate of incoming.archives) {
    const collisions = entries.filter(entry => entry.archiveId === candidate.archiveId || entry.identityKey === candidate.identityKey);
    if (collisions.length > 0) {
      if (collisions.length !== 1 || canonicalizePersistedValue(collisions[0]) !== canonicalizePersistedValue(candidate)) {
        throw new Error('Focus archive restore identity conflict');
      }
      continue;
    }
    entries.push(candidate);
  }
  const projectResolutions = mergeProjectConflictResolutionArchives(current.projectResolutions, incoming.projectResolutions);
  const taskReplayIdentityConflicts = mergeTaskReplayIdentityConflictArchives(
    current.taskReplayIdentityConflicts,
    incoming.taskReplayIdentityConflicts,
  );
  const supersededAttempts = mergeFocusSupersededAttempts(
    current.supersededAttempts,
    incoming.supersededAttempts,
  );
  return {
    ...current,
    archives: entries,
    ...(projectResolutions.length ? { projectResolutions } : {}),
    ...(taskReplayIdentityConflicts.length ? { taskReplayIdentityConflicts } : {}),
    ...(supersededAttempts.length ? { supersededAttempts } : {}),
  };
}

function mergeFocusSupersededAttempts(
  current: FocusConflictSupersededAttempt[] | undefined,
  incoming: FocusConflictSupersededAttempt[] | undefined,
): FocusConflictSupersededAttempt[] {
  const merged = new Map<string, FocusConflictSupersededAttempt>();
  for (const attempt of [...(current ?? []), ...(incoming ?? [])]) {
    const key = `${attempt.sourceActionId}\u0000${attempt.sourceOperationId}\u0000${attempt.item.action.id}\u0000${attempt.item.action.operationId}`;
    const existing = merged.get(key);
    if (existing && canonicalizePersistedValue(existing) !== canonicalizePersistedValue(attempt)) {
      throw new Error('Focus superseded attempt restore identity conflict');
    }
    merged.set(key, attempt);
  }
  return [...merged.values()].sort((left, right) =>
    left.sourceOperationId.localeCompare(right.sourceOperationId)
    || left.item.action.id.localeCompare(right.item.action.id));
}
function parseLocalDeadLetters(raw: string | null, owner: string, archive: FocusConflictArchiveRecord | null): DeadLetterItem[] {
  if (raw === null) return [];
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value)) throw new Error('Focus archive restore has malformed local dead letters');
  return extractOwnerScopedDeadLetters(filterArchived(value, archive), owner);
}
function filterArchived<T>(items: T[], archive: FocusConflictArchiveRecord | null): T[] {
  return filterArchivedFocusDeadLetters(items, archive);
}

function writeRecords(
  db: IDBDatabase, owner: string, expected: DatabaseSnapshot | undefined,
  target: DatabaseSnapshot, includeArchive: boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const ids = [`dead-letter-backup:${owner}`, getFocusConflictArchiveRecordId(owner)];
    const requests = ids.map(id => store.get(id));
    let remaining = requests.length;
    let cause: Error | null = null;
    const write = () => {
      if (--remaining !== 0) return;
      try {
        if (expected && (canonicalizePersistedValue(requests[0].result ?? null) !== canonicalizePersistedValue(expected.deadLetters)
          || canonicalizePersistedValue(requests[1].result ?? null) !== canonicalizePersistedValue(expected.archive))) {
          cause = new ConcurrentArchiveRestoreError('Focus archive restore snapshot changed'); tx.abort(); return;
        }
        if (includeArchive) {
          if (target.archive) store.put(target.archive);
          else store.delete(ids[1]);
        }
        if (target.deadLetters) store.put(target.deadLetters);
        else store.delete(ids[0]);
      } catch (error) { cause = error instanceof Error ? error : new Error(String(error)); tx.abort(); }
    };
    requests.forEach(request => { request.onsuccess = write; });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(cause ?? tx.error ?? new Error('Focus archive restore write failed'));
    tx.onabort = () => reject(cause ?? tx.error ?? new Error('Focus archive restore write aborted'));
  });
}
async function verifyRecords(db: IDBDatabase, owner: string, target: DatabaseSnapshot, includeArchive: boolean): Promise<void> {
  const actual = await readDatabaseSnapshot(db, owner);
  if (canonicalizePersistedValue(actual.deadLetters) !== canonicalizePersistedValue(target.deadLetters)
    || (includeArchive && canonicalizePersistedValue(actual.archive) !== canonicalizePersistedValue(target.archive))) {
    throw new Error('Focus archive restore readback mismatch');
  }
}
function writeLocalMirror(owner: string, raw: string | null): void {
  if (typeof localStorage === 'undefined') throw new Error('Focus archive local mirror unavailable');
  const key = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`;
  if (raw === null) localStorage.removeItem(key);
  else localStorage.setItem(key, raw);
  if (localStorage.getItem(key) !== raw) throw new Error('Focus archive local mirror readback mismatch');
}

/** Restore archive and dead letters together; exact archive material is inspect-only, never replayed. */
export async function applyFocusConflictArchiveBackup(
  owner: string, incomingArchive: unknown, incomingDeadLetters: unknown[],
  checkpoint: () => Promise<void>,
): Promise<number> {
  const incoming = await decodeFocusConflictArchiveRecord(incomingArchive, owner);
  const db = await openArchiveDb(true);
  if (!db) throw new Error('Focus archive restore database is missing');
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await checkpoint();
      const before = await readDatabaseSnapshot(db, owner);
      const rawMirror = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
      const archive = mergeArchives(before.archive, incoming);
      const existing = extractOwnerScopedDeadLetters([
        ...filterArchived(before.deadLetters?.deadLetters ?? [], archive), ...parseLocalDeadLetters(rawMirror, owner, archive),
      ], owner);
      const imported = extractOwnerScopedDeadLetters(filterArchived(incomingDeadLetters, archive), owner);
      const merged = mergeFocusRestoreDeadLetters(existing, imported);
      const deadLetters = filterArchived(merged.queue, archive);
      const target: DatabaseSnapshot = { archive, deadLetters: { id: `dead-letter-backup:${owner}`,
        ownerUserId: owner, savedAt: new Date().toISOString(), deadLetters } };
      await checkpoint();
      // The restore writer-quiescence contract keeps localStorage writers drained here.
      if (localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`) !== rawMirror) continue;
      try { await writeRecords(db, owner, before, target, true); }
      catch (error) { if (error instanceof ConcurrentArchiveRestoreError) continue; throw error; }
      await checkpoint();
      await verifyRecords(db, owner, target, true);
      writeLocalMirror(owner, JSON.stringify(deadLetters));
      await checkpoint();
      return (incoming?.archives.length ?? 0) + (incoming?.projectResolutions?.length ?? 0)
        + (incoming?.taskReplayIdentityConflicts?.length ?? 0) + merged.restoredCount;
    }
    throw new Error('Focus archive restore changed repeatedly');
  } finally { db.close(); }
}

/** Undefined archive slot preserves records outside a legacy marker's captured footprint. */
export async function restoreFocusArchiveDeadLetterSnapshot(
  owner: string, snapshot: FocusArchiveDeadLetterRestoreSnapshot,
  checkpoint: () => Promise<void>,
): Promise<void> {
  const includeArchive = snapshot.focusConflictArchives !== undefined;
  const target: DatabaseSnapshot = { deadLetters: decodeDeadLetters(snapshot.indexedDb, owner),
    archive: includeArchive ? await decodeFocusConflictArchiveRecord(snapshot.focusConflictArchives, owner) : null };
  const db = await openArchiveDb(true);
  if (!db) throw new Error('Focus archive restore database is missing');
  try {
    await checkpoint();
    await writeRecords(db, owner, undefined, target, includeArchive);
    await checkpoint();
    await verifyRecords(db, owner, target, includeArchive);
    writeLocalMirror(owner, snapshot.localStorage);
    await checkpoint();
  } finally { db.close(); }
}
