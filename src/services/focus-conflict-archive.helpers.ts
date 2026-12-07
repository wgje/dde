import { assertProjectConflictResolutionArchives, createProjectConflictResolutionArchive, projectConflictResolutionEvidence, selectProjectConflictResolutionSources, verifyProjectConflictResolutionArchive, type ProjectConflictResolutionArchive, type ProjectConflictResolutionSettlementInput } from './project-conflict-resolution-settlement.helpers';
import type { FocusSessionRecord } from '../models/parking-dock';
import type { DeadLetterItem, FocusSessionPayload } from './action-queue.types';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { filterArchivedFocusDeadLetters } from './focus-conflict-archive-queue.helpers';
import { writeDeadLetterSnapshotTransaction } from './queue-backup-deadletter-write.helpers';

export interface FocusConflictRemoteEvidence {
  record: FocusSessionRecord;
  readAt: string;
}
export interface FocusConflictArchive {
  archiveId: string;
  ownerUserId: string;
  identityKey: string;
  actionDigest: string;
  itemDigest: string;
  /** Absent only on legacy schema-1 archives created before remote evidence was covered. */
  remoteEvidenceDigest?: string;
  decision: 'keep-remote-preserve-local';
  archivedAt: string;
  item: DeadLetterItem;
  remoteEvidence: FocusConflictRemoteEvidence;
}
export interface FocusConflictArchiveRecord {
  id: string;
  kind: 'focus-conflict-archive';
  schemaVersion: 1;
  ownerUserId: string;
  archives: FocusConflictArchive[];
  /** Independent project decisions share the existing atomic archive/export envelope. */
  projectResolutions?: ProjectConflictResolutionArchive[];
}
interface DeadLetterRecord {
  id: string;
  ownerUserId: string;
  deadLetters: DeadLetterItem[];
  savedAt: string;
}
export type FocusConflictArchiveResult =
  | { status: 'archived' | 'already-archived'; archive: FocusConflictArchive; deadLetters: DeadLetterItem[] }
  | { status: 'owner-stale' | 'storage-failed' }
  | { status: 'rejected'; reason: 'invalid-evidence' | 'source-missing' | 'identity-conflict' };
type StoreOptions = { storeName: string; ownerUserId: string; deadLetterId: string; archiveRecordId: string };
type Snapshot = { deadLetters?: DeadLetterRecord; archiveRecord?: FocusConflictArchiveRecord };

export function getFocusConflictArchiveRecordId(ownerUserId: string): string {
  return `focus-conflict-archive:${ownerUserId}`;
}
export function isPreservedRemoteFocusConflict(item: DeadLetterItem): boolean {
  return item.action.entityType === 'focus-session'
    && (item.reason === 'remote-newer'
      || item.action.lastError?.includes('远端专注会话已更新，本地变更已保留等待处理') === true);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function timestamp(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
function validDockEntry(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const finiteOrNull = (candidate: unknown) => candidate === null
    || (typeof candidate === 'number' && Number.isFinite(candidate));
  return typeof value['taskId'] === 'string' && value['taskId'].length > 0
    && typeof value['title'] === 'string'
    && (value['sourceProjectId'] === null || typeof value['sourceProjectId'] === 'string')
    && ['pending_start', 'focusing', 'suspended_waiting', 'wait_finished', 'stalled', 'completed'].includes(String(value['status']))
    && ['high', 'low'].includes(String(value['load']))
    && finiteOrNull(value['expectedMinutes']) && finiteOrNull(value['waitMinutes'])
    && (value['waitStartedAt'] === null || timestamp(value['waitStartedAt']))
    && ['combo-select', 'backup'].includes(String(value['lane']))
    && ['auto', 'manual'].includes(String(value['zoneSource']))
    && typeof value['isMain'] === 'boolean' && Number.isFinite(value['dockedOrder'])
    && typeof value['detail'] === 'string'
    && ['project-task', 'dock-created'].includes(String(value['sourceKind']))
    && typeof value['systemSelected'] === 'boolean'
    && finiteOrNull(value['recommendedScore']);
}
function validDockIdList(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(id => typeof id === 'string'));
}
function validDockSession(value: unknown): boolean {
  return isRecord(value)
    && validDockIdList(value['comboSelectIds'])
    && validDockIdList(value['backupIds']);
}
function validDockSnapshot(value: unknown): boolean {
  if (!isRecord(value) || !Number.isInteger(value['version'])
    || Number(value['version']) < 2 || Number(value['version']) > 7
    || !timestamp(value['savedAt']) || !Array.isArray(value['entries'])
    || !value['entries'].every(validDockEntry) || typeof value['focusMode'] !== 'boolean') return false;
  return validDockSession(value['session']);
}
function validSession(value: unknown, owner: string, sessionId: string): value is FocusSessionRecord {
  return isRecord(value) && value['id'] === sessionId && value['userId'] === owner
    && timestamp(value['startedAt']) && timestamp(value['updatedAt'])
    && (value['endedAt'] === null || timestamp(value['endedAt']))
    && validDockSnapshot(value['snapshot']);
}
function identityKey(owner: string, item: DeadLetterItem): string {
  return canonicalizePersistedValue({ owner, sessionId: item.action.entityId, operationId: item.action.operationId });
}
function actionIdentity(item: DeadLetterItem): unknown {
  const action = item.action;
  return { id: action.id, operationId: action.operationId, type: action.type,
    entityType: action.entityType, entityId: action.entityId, payload: action.payload,
    timestamp: action.timestamp, localCommittedAt: action.localCommittedAt };
}
async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizePersistedValue(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
function validEvidence(owner: string, item: DeadLetterItem, evidence: FocusConflictRemoteEvidence): boolean {
  if (!owner || !isRecord(item) || !isRecord(item.action) || !isPreservedRemoteFocusConflict(item)
    || !item.action.id || !item.action.operationId || item.action.type !== 'update'
    || !isRecord(item.action.payload) || !timestamp(item.failedAt)) return false;
  const payload = item.action.payload as unknown as FocusSessionPayload;
  if (payload.sourceUserId !== undefined && payload.sourceUserId !== owner) return false;
  if (!validSession(payload.record, owner, item.action.entityId) || !isRecord(evidence)
    || !timestamp(evidence.readAt) || !validSession(evidence.record, owner, item.action.entityId)) return false;
  return Date.parse(evidence.record.snapshot.savedAt) >= Date.parse(payload.record.snapshot.savedAt)
    && (evidence.record.endedAt === null || (evidence.record.snapshot.focusMode === false
      && Date.parse(evidence.record.snapshot.savedAt) >= Date.parse(evidence.record.endedAt)));
}
function readValues(db: IDBDatabase, storeName: string, ids: string[]): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const requests = ids.map(id => tx.objectStore(storeName).get(id));
    tx.oncomplete = () => resolve(requests.map(request => request.result));
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Focus conflict read aborted'));
  });
}
/** Synchronous marker decoder; cryptographic verification is required before any write. */
export function assertFocusConflictArchiveRecordShape(
  value: unknown,
  ownerUserId: string,
): asserts value is FocusConflictArchiveRecord {
  if (!isRecord(value) || value['id'] !== getFocusConflictArchiveRecordId(ownerUserId)
    || value['ownerUserId'] !== ownerUserId || value['kind'] !== 'focus-conflict-archive'
    || value['schemaVersion'] !== 1 || !Array.isArray(value['archives'])) throw new Error('Invalid Focus archive');
  assertProjectConflictResolutionArchives(value['projectResolutions'], ownerUserId);
  const identities = new Set<string>(); const ids = new Set<string>();
  for (const candidate of value['archives']) {
    if (!isRecord(candidate) || !isRecord(candidate['item']) || !isRecord(candidate['remoteEvidence'])) throw new Error('Invalid Focus archive entry');
    const entry = candidate as unknown as FocusConflictArchive;
    if (entry.ownerUserId !== ownerUserId || entry.decision !== 'keep-remote-preserve-local'
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(entry.archiveId)
      || !timestamp(entry.archivedAt) || !validEvidence(ownerUserId, entry.item, entry.remoteEvidence)
      || entry.identityKey !== identityKey(ownerUserId, entry.item)
      || !/^sha256:[a-f0-9]{64}$/.test(entry.actionDigest) || !/^sha256:[a-f0-9]{64}$/.test(entry.itemDigest)
      || (entry.remoteEvidenceDigest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(entry.remoteEvidenceDigest))
      || identities.has(entry.identityKey) || ids.has(entry.archiveId)) {
      throw new Error('Focus archive identity mismatch');
    }
    identities.add(entry.identityKey); ids.add(entry.archiveId);
  }
}

export async function decodeFocusConflictArchiveRecord(
  value: unknown,
  ownerUserId: string,
): Promise<FocusConflictArchiveRecord | null> {
  if (value === null || value === undefined) return null;
  assertFocusConflictArchiveRecordShape(value, ownerUserId);
  for (const entry of value.archives) {
    const remoteEvidenceDigest = entry.remoteEvidenceDigest === undefined
      ? null
      : await digest(entry.remoteEvidence);
    if (entry.actionDigest !== await digest(actionIdentity(entry.item)) || entry.itemDigest !== await digest(entry.item)
      || (remoteEvidenceDigest !== null && entry.remoteEvidenceDigest !== remoteEvidenceDigest)) {
      throw new Error('Focus archive digest mismatch');
    }
  }
  for (const entry of value.projectResolutions ?? []) await verifyProjectConflictResolutionArchive(entry);
  return structuredClone(value);
}

async function validateArchiveRecord(value: unknown, options: StoreOptions): Promise<FocusConflictArchiveRecord | undefined> {
  return (await decodeFocusConflictArchiveRecord(value, options.ownerUserId)) ?? undefined;
}

async function readSnapshot(db: IDBDatabase, options: StoreOptions): Promise<Snapshot> {
  const [deadLetters, archive] = await readValues(db, options.storeName, [options.deadLetterId, options.archiveRecordId]);
  if (deadLetters !== undefined && (!isRecord(deadLetters) || deadLetters['id'] !== options.deadLetterId
    || deadLetters['ownerUserId'] !== options.ownerUserId || !Array.isArray(deadLetters['deadLetters']))) {
    throw new Error('Invalid owner dead-letter record');
  }
  return { deadLetters: deadLetters as DeadLetterRecord | undefined,
    archiveRecord: await validateArchiveRecord(archive, options) };
}
function signature(item: DeadLetterItem): string { return canonicalizePersistedValue(item); }
function withoutArchived(items: DeadLetterItem[], record: FocusConflictArchiveRecord | undefined): DeadLetterItem[] {
  return filterArchivedFocusDeadLetters(items, record ?? null);
}
function compareAndWrite(
  db: IDBDatabase, options: StoreOptions, snapshot: Snapshot,
  nextDeadLetters: DeadLetterRecord, nextArchive: FocusConflictArchiveRecord | undefined, isCurrent: () => boolean,
): Promise<'committed' | 'retry' | 'owner-stale' | 'storage-failed'> {
  return new Promise(resolve => {
    const tx = db.transaction(options.storeName, 'readwrite');
    const store = tx.objectStore(options.storeName);
    const deadRequest = store.get(options.deadLetterId); const archiveRequest = store.get(options.archiveRecordId);
    let remaining = 2; let failure: 'retry' | 'owner-stale' | 'storage-failed' = 'storage-failed';
    const write = (): void => {
      if (--remaining !== 0) return;
      try {
        if (!isCurrent()) { failure = 'owner-stale'; tx.abort(); return; }
        if (canonicalizePersistedValue(deadRequest.result) !== canonicalizePersistedValue(snapshot.deadLetters)
          || canonicalizePersistedValue(archiveRequest.result) !== canonicalizePersistedValue(snapshot.archiveRecord)) {
          failure = 'retry'; tx.abort(); return;
        }
        if (nextArchive) store.put(nextArchive);
        store.put(nextDeadLetters);
      } catch { tx.abort(); }
    };
    deadRequest.onsuccess = write; archiveRequest.onsuccess = write;
    tx.oncomplete = () => resolve('committed');
    tx.onerror = () => resolve(failure);
    tx.onabort = () => resolve(failure);
  });
}

export async function archiveFocusConflictInDatabase(
  db: IDBDatabase, options: StoreOptions, original: DeadLetterItem,
  remoteEvidence: FocusConflictRemoteEvidence, isCurrent: () => boolean,
): Promise<FocusConflictArchiveResult> {
  try {
    const item = structuredClone(original); const remote = structuredClone(remoteEvidence);
    if (!validEvidence(options.ownerUserId, item, remote)) return { status: 'rejected', reason: 'invalid-evidence' };
    if (!isCurrent()) return { status: 'owner-stale' };
    const entry: FocusConflictArchive = {
      archiveId: crypto.randomUUID(), ownerUserId: options.ownerUserId, identityKey: identityKey(options.ownerUserId, item),
      actionDigest: await digest(actionIdentity(item)), itemDigest: await digest(item),
      remoteEvidenceDigest: await digest(remote),
      decision: 'keep-remote-preserve-local', archivedAt: new Date().toISOString(), item, remoteEvidence: remote,
    };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!isCurrent()) return { status: 'owner-stale' };
      const snapshot = await readSnapshot(db, options);
      const existing = snapshot.archiveRecord?.archives.find(value => value.identityKey === entry.identityKey);
      if (existing) {
        const existingEvidenceDigest = existing.remoteEvidenceDigest ?? await digest(existing.remoteEvidence);
        return existing.actionDigest === entry.actionDigest && existing.itemDigest === entry.itemDigest
          && existingEvidenceDigest === entry.remoteEvidenceDigest
          ? { status: 'already-archived', archive: existing, deadLetters: withoutArchived(snapshot.deadLetters?.deadLetters ?? [], snapshot.archiveRecord) }
          : { status: 'rejected', reason: 'identity-conflict' };
      }
      const current = snapshot.deadLetters?.deadLetters ?? [];
      const source = current.filter(value => value.action?.entityType === 'focus-session'
        && identityKey(options.ownerUserId, value) === entry.identityKey);
      if (source.length === 0) return { status: 'rejected', reason: 'source-missing' };
      if (source.some(value => signature(value) !== signature(item))) return { status: 'rejected', reason: 'identity-conflict' };
      const nextArchive: FocusConflictArchiveRecord = { ...snapshot.archiveRecord, id: options.archiveRecordId, kind: 'focus-conflict-archive',
        schemaVersion: 1, ownerUserId: options.ownerUserId, archives: [...(snapshot.archiveRecord?.archives ?? []), entry] };
      const deadLetters = current.filter(value => signature(value) !== signature(item));
      const nextDeadLetters: DeadLetterRecord = { ...snapshot.deadLetters, id: options.deadLetterId,
        ownerUserId: options.ownerUserId, deadLetters, savedAt: new Date().toISOString() };
      const committed = await compareAndWrite(db, options, snapshot, nextDeadLetters, nextArchive, isCurrent);
      if (committed === 'retry') continue;
      if (committed !== 'committed') return { status: committed };
      const readback = await readSnapshot(db, options);
      const archive = readback.archiveRecord?.archives.find(value => value.archiveId === entry.archiveId);
      if (!archive || canonicalizePersistedValue(archive) !== canonicalizePersistedValue(entry)
        || readback.deadLetters?.deadLetters.some(value => signature(value) === signature(item))) return { status: 'storage-failed' };
      return { status: 'archived', archive, deadLetters: readback.deadLetters?.deadLetters ?? [] };
    }
  } catch { /* A failed transaction/readback must retain the caller's source. */ }
  return { status: 'storage-failed' };
}
export async function readFocusConflictArchivesInDatabase(db: IDBDatabase, options: StoreOptions): Promise<FocusConflictArchive[]> {
  return (await readSnapshot(db, options)).archiveRecord?.archives ?? [];
}
export async function filterArchivedFocusConflictsInDatabase(db: IDBDatabase, options: StoreOptions, items: DeadLetterItem[]): Promise<DeadLetterItem[]> {
  return withoutArchived(items, (await readSnapshot(db, options)).archiveRecord);
}
/**
 * Generic snapshots stay additive and capacity-exact; only archived Focus material is filtered.
 * A removal tombstone may not be bypassed by a stale snapshot.
 */
function deadLetterBelongsToOwner(item: DeadLetterItem, owner: string): boolean {
  if (!isRecord(item) || !isRecord(item.action)) return false;
  const payload = item.action.payload;
  if (!isRecord(payload)) return true;
  return [payload['sourceUserId'], payload['userId'], item.action.localHandoff?.ownerUserId]
    .every(binding => binding === undefined || binding === owner);
}
export async function backupDeadLettersWithFocusArchives(db: IDBDatabase, options: StoreOptions, items: DeadLetterItem[]): Promise<DeadLetterItem[] | null> {
  if (!items.every(item => deadLetterBelongsToOwner(item, options.ownerUserId))) return null;
  let archive: FocusConflictArchiveRecord | null | undefined;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    archive = await validateArchiveRecord(
      (await readValues(db, options.storeName, [options.archiveRecordId]))[0], options) ?? null;
    const filtered = withoutArchived(items, archive ?? undefined);
    const record = await writeDeadLetterSnapshotTransaction(db, options.storeName, options.deadLetterId,
      `dead-letter-removal:${options.ownerUserId}`, options.ownerUserId, filtered);
    if (record !== null) return withoutArchived(record, archive ?? undefined);
  }
  return null;
}

export type ProjectConflictResolutionArchiveResult =
  | { status: 'committed'; record: FocusConflictArchiveRecord | null; deadLetters: DeadLetterItem[]; retainedActionIds: string[] }
  | { status: 'unproven' | 'owner-stale' | 'storage-failed' };

/** Archive superseded failed intentions atomically; never label their original RPC successful. */
export async function archiveResolvedProjectConflictsInDatabase(
  db: IDBDatabase, options: StoreOptions, input: ProjectConflictResolutionSettlementInput,
  isCurrent: () => boolean, additionalDeadLetters: DeadLetterItem[] = [],
): Promise<ProjectConflictResolutionArchiveResult> {
  const evidence = projectConflictResolutionEvidence(input);
  if (!evidence || evidence.ownerUserId !== options.ownerUserId) return { status: 'unproven' };
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!isCurrent()) return { status: 'owner-stale' };
      const snapshot = await readSnapshot(db, options);
      const merged = [...new Map([...(snapshot.deadLetters?.deadLetters ?? []), ...additionalDeadLetters]
        .map(item => [canonicalizePersistedValue(item), item])).values()];
      const current = withoutArchived(merged, snapshot.archiveRecord);
      const selected: ProjectConflictResolutionArchive[] = [];
      const { sources, retainedActionIds } = selectProjectConflictResolutionSources(current, evidence);
      for (const source of sources) {
        const entry = await createProjectConflictResolutionArchive(source.item, evidence, source.copies);
        if (selected.some(previous => previous.identityKey === entry.identityKey)) return { status: 'storage-failed' };
        selected.push(entry);
      }
      if (!selected.length) return { status: 'committed', record: snapshot.archiveRecord ?? null,
        deadLetters: current, retainedActionIds };
      const nextArchive: FocusConflictArchiveRecord = { ...snapshot.archiveRecord,
        id: options.archiveRecordId, kind: 'focus-conflict-archive', schemaVersion: 1,
        ownerUserId: options.ownerUserId, archives: snapshot.archiveRecord?.archives ?? [],
        projectResolutions: [...(snapshot.archiveRecord?.projectResolutions ?? []), ...selected] };
      const deadLetters = withoutArchived(current, nextArchive);
      const nextDeadLetters: DeadLetterRecord = { ...snapshot.deadLetters, id: options.deadLetterId,
        ownerUserId: options.ownerUserId, deadLetters, savedAt: new Date().toISOString() };
      const committed = await compareAndWrite(db, options, snapshot, nextDeadLetters, nextArchive, isCurrent);
      if (committed === 'retry') continue;
      if (committed !== 'committed') return { status: committed };
      const readback = await readSnapshot(db, options);
      for (const entry of selected) {
        const observed = readback.archiveRecord?.projectResolutions?.find(value => value.archiveId === entry.archiveId);
        if (canonicalizePersistedValue(observed) !== canonicalizePersistedValue(entry)) return { status: 'storage-failed' };
      }
      const remaining = readback.deadLetters?.deadLetters ?? [];
      if (withoutArchived(remaining, readback.archiveRecord).length !== remaining.length) return { status: 'storage-failed' };
      return { status: 'committed', record: readback.archiveRecord ?? null, deadLetters: remaining, retainedActionIds };
    }
  } catch { /* Source remains recoverable unless the archive and removal both committed. */ }
  return { status: 'storage-failed' };
}
