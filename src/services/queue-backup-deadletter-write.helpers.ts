import type { DeadLetterItem } from './action-queue.types';
import type { DeadLetterBackupRecord, DeadLetterRemovalRecord } from './queue-backup.service';
import { canonicalizeJsonValue, canonicalizePersistedValue, dedupeExactPersistedValues, hasExactActionIdentity, isPersistedQueuedAction } from './action-queue-identity.helpers';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';

function validItem(value: unknown, owner: string): value is DeadLetterItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<DeadLetterItem>;
  if (!isPersistedQueuedAction(item.action) || typeof item.failedAt !== 'string' || !item.failedAt
    || typeof item.reason !== 'string') return false;
  const payload = item.action.payload as unknown as Record<string, unknown>;
  return [payload['sourceUserId'], payload['userId'], item.action.localHandoff?.ownerUserId]
    .every(binding => binding === undefined || binding === owner);
}

/**
 * Complete recovery identity: owner + action/operation/entity/payload + failedAt/reason/handoff.
 * A removal must never match a replacement that merely reuses the same action id.
 */
export function getDeadLetterRecoveryDigest(owner: string, item: DeadLetterItem): string {
  return canonicalizePersistedValue({ owner, item });
}

/**
 * Recovery matching across JSON mirrors and IndexedDB structured clone. Explicit undefined
 * object fields and missing fields describe the same persisted fact; real value changes
 * (payload, reason, failedAt, operation identity, etc.) remain distinct.
 */
export function getDeadLetterRecoveryMatchDigest(owner: string, item: DeadLetterItem): string {
  return canonicalizeJsonValue({ owner, item });
}

export function dedupeDeadLettersByMatchDigest(
  owner: string,
  items: readonly DeadLetterItem[],
): DeadLetterItem[] {
  const seen = new Set<string>();
  const unique: DeadLetterItem[] = [];
  for (const item of items) {
    let digest: string;
    try {
      digest = getDeadLetterRecoveryMatchDigest(owner, item);
    } catch {
      unique.push(item);
      continue;
    }
    if (seen.has(digest)) continue;
    seen.add(digest);
    unique.push(item);
  }
  return unique;
}

export function readDeadLetterRemovalDigests(
  value: unknown,
  removalRecordId: string,
  owner: string,
): Set<string> | null {
  if (value === undefined) return new Set();
  const record = value as Partial<DeadLetterRemovalRecord> | null;
  if (!record || typeof record !== 'object' || record.id !== removalRecordId
    || record.ownerUserId !== owner || typeof record.savedAt !== 'string'
    || !Array.isArray(record.removed)
    || !record.removed.every((digest: unknown): digest is string => typeof digest === 'string' && digest.length > 0)) return null;
  return new Set(record.removed);
}

function withoutRemoved(
  owner: string,
  items: readonly DeadLetterItem[],
  removed: ReadonlySet<string>,
): DeadLetterItem[] | null {
  let filtered: DeadLetterItem[] | null = null;
  try {
    filtered = items.filter(item => !removed.has(getDeadLetterRecoveryDigest(owner, item)));
  } catch {
    filtered = null;
  }
  return filtered;
}

function collectDigests(owner: string, items: readonly DeadLetterItem[]): Set<string> | null {
  let digests: Set<string> | null = null;
  try {
    digests = new Set(items.map(item => getDeadLetterRecoveryDigest(owner, item)));
  } catch {
    digests = null;
  }
  return digests;
}

function collectMatchDigests(owner: string, items: readonly DeadLetterItem[]): Set<string> | null {
  let digests: Set<string> | null = null;
  try {
    digests = new Set(items.map(item => getDeadLetterRecoveryMatchDigest(owner, item)));
  } catch {
    digests = null;
  }
  return digests;
}

/** No age/cap eviction: a generic snapshot has no freshness proof authorizing resurrection.
 * If persistence reaches quota, the surrounding transaction fails without acknowledging removal.
 */
function mergeRemovalDigests(removed: Iterable<string>): string[] {
  return [...new Set(removed)];
}

interface DeadLetterAppendIndex {
  byId: Map<string, DeadLetterItem[]>;
  byOperation: Map<string, DeadLetterItem[]>;
}

function indexDeadLetterIdentity(index: DeadLetterAppendIndex, item: DeadLetterItem): void {
  for (const [matchesByKey, key] of [
    [index.byId, item.action.id],
    [index.byOperation, item.action.operationId],
  ] as const) {
    const matches = matchesByKey.get(key) ?? [];
    matches.push(item);
    matchesByKey.set(key, matches);
  }
}

function haveExactDeadLetterSettlementIdentity(existing: DeadLetterItem, incoming: DeadLetterItem): boolean {
  return hasExactActionIdentity(existing.action, incoming.action)
    && existing.action.timestamp === incoming.action.timestamp
    && existing.action.localCommittedAt === incoming.action.localCommittedAt
    && canonicalizePersistedValue(existing.action.localHandoff)
      === canonicalizePersistedValue(incoming.action.localHandoff);
}

function classifyDeadLetterAppend(index: DeadLetterAppendIndex, incoming: DeadLetterItem): 'append' | 'replay' | 'conflict' {
  const idMatches = index.byId.get(incoming.action.id) ?? [];
  const operationMatches = index.byOperation.get(incoming.action.operationId) ?? [];
  if (idMatches.length === 0 && operationMatches.length === 0) return 'append';
  const matches = new Set([...idMatches, ...operationMatches]);
  if (matches.size !== 1) return 'conflict';
  const existing = matches.values().next().value as DeadLetterItem;
  return haveExactDeadLetterSettlementIdentity(existing, incoming) ? 'replay' : 'conflict';
}

/** No cap eviction and no winner selection for identity collisions: keep both pending and raw recovery evidence. */
export function planDeadLetterRecoveryAppend(value: unknown, recordId: string, owner: string, incoming: readonly DeadLetterItem[], seed: readonly DeadLetterItem[] = []): DeadLetterItem[] | null {
  const record = value as Partial<DeadLetterBackupRecord> | undefined;
  if (record !== undefined && (!record || record.id !== recordId || record.ownerUserId !== owner
    || !Array.isArray(record.deadLetters))) return null;
  const rawExisting = record?.deadLetters ?? seed;
  if (![...rawExisting, ...incoming].every(item => validItem(item, owner))) return null;
  const existing = dedupeExactPersistedValues(rawExisting);
  const next = [...existing];
  const identityIndex: DeadLetterAppendIndex = { byId: new Map(), byOperation: new Map() };
  // Exact canonical duplicates are idempotent copies of one failure and are coalesced
  // before identity indexing. Distinct same-identity representations remain verbatim
  // raw ambiguity and must not prevent an unrelated recovery item from being appended.
  for (const item of existing) indexDeadLetterIdentity(identityIndex, item);
  for (const item of incoming) {
    const decision = classifyDeadLetterAppend(identityIndex, item);
    // A unique exact match is an idempotent replay. Any cross-collision, changed payload,
    // or ambiguous match against existing duplicate evidence fails closed.
    if (decision === 'conflict') return null;
    if (decision === 'append') {
      next.push(item);
      indexDeadLetterIdentity(identityIndex, item);
    }
  }
  return next.length <= LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE ? next : null;
}

/**
 * Generic snapshots are additive: they may add missing recovery evidence but never remove an item that
 * another writer appended after the snapshot was read. Exact removal is a separate authorized operation.
 * Identity collisions are preserved as raw evidence rather than resolved by id/operation winner selection.
 */
export function planDeadLetterSnapshot(
  value: unknown,
  removalValue: unknown,
  recordId: string,
  removalRecordId: string,
  owner: string,
  incoming: readonly DeadLetterItem[],
): DeadLetterItem[] | null {
  const record = value as Partial<DeadLetterBackupRecord> | undefined;
  if (record !== undefined && (!record || record.id !== recordId || record.ownerUserId !== owner
    || !Array.isArray(record.deadLetters))) return null;
  const removed = readDeadLetterRemovalDigests(removalValue, removalRecordId, owner);
  if (!removed) return null;
  const existing = record?.deadLetters ?? [];
  if (![...existing, ...incoming].every(item => validItem(item, owner))) return null;
  const currentRaw = withoutRemoved(owner, existing, removed);
  const candidatesRaw = withoutRemoved(owner, incoming, removed);
  if (!currentRaw || !candidatesRaw) return null;
  const current = dedupeExactPersistedValues(currentRaw);
  const candidates = dedupeExactPersistedValues(candidatesRaw);
  const next = [...current];
  const seen = collectDigests(owner, current);
  if (!seen) return null;
  for (const item of candidates) {
    let digest = '';
    try { digest = getDeadLetterRecoveryDigest(owner, item); } catch { digest = ''; }
    if (!digest) return null;
    if (seen.has(digest)) continue;
    seen.add(digest);
    next.push(item);
  }
  return next.length <= LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE ? next : null;
}

export interface DeadLetterRemovalPlan {
  remaining: DeadLetterItem[];
  removed: string[];
  recordChanged: boolean;
  removalChanged: boolean;
}

/**
 * Exact authorized removal. Only complete observed evidence digests are removed and tombstoned; a
 * concurrent replacement with the same id/operation but different bytes is retained. The dead-letter
 * record and tombstone record are written in one transaction by the caller.
 */
export function planDeadLetterRecoveryRemoval(
  value: unknown,
  removalValue: unknown,
  recordId: string,
  removalRecordId: string,
  owner: string,
  observed: readonly DeadLetterItem[],
): DeadLetterRemovalPlan | null {
  const record = value as Partial<DeadLetterBackupRecord> | undefined;
  if (record !== undefined && (!record || record.id !== recordId || record.ownerUserId !== owner
    || !Array.isArray(record.deadLetters))) return null;
  const existingRemoved = readDeadLetterRemovalDigests(removalValue, removalRecordId, owner);
  if (!existingRemoved) return null;
  const rawCurrent = record?.deadLetters ?? [];
  if (![...rawCurrent, ...observed].every(item => validItem(item, owner))) return null;
  const current = dedupeExactPersistedValues(rawCurrent);
  const observedExactDigests = collectDigests(owner, observed);
  if (!observedExactDigests) return null;
  const observedMatchDigests = collectMatchDigests(owner, observed);
  if (!observedMatchDigests) return null;
  const removedByMatch = new Set<string>();
  const remaining = current.filter(item => {
    try {
      if (!observedMatchDigests.has(getDeadLetterRecoveryMatchDigest(owner, item))) return true;
      removedByMatch.add(getDeadLetterRecoveryDigest(owner, item));
      return false;
    } catch {
      return false;
    }
  });
  const removed = mergeRemovalDigests([
    ...existingRemoved,
    ...observedExactDigests,
    ...removedByMatch,
  ]);
  const recordChanged = record === undefined ? observedExactDigests.size > 0
    : canonicalizePersistedValue(rawCurrent) !== canonicalizePersistedValue(remaining);
  const removalChanged = removed.length !== existingRemoved.size
    || removed.some(digest => !existingRemoved.has(digest));
  return { remaining, removed, recordChanged, removalChanged };
}

export function filterDeadLettersByRemovals(
  owner: string,
  items: readonly DeadLetterItem[],
  removed: ReadonlySet<string>,
): DeadLetterItem[] | null {
  const visible = withoutRemoved(owner, items, removed);
  return visible ? dedupeExactPersistedValues(visible) : null;
}

/** Resolve only from transaction completion, never from request success. Read/merge/write share one transaction. */
export function appendDeadLetterRecoveryTransaction(
  db: IDBDatabase, storeName: string, recordId: string, removalRecordId: string,
  owner: string, incoming: readonly DeadLetterItem[], seed: readonly DeadLetterItem[] = [],
): Promise<DeadLetterItem[] | null> {
  return new Promise(resolve => {
    const transaction = db.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    let next: DeadLetterItem[] | null = null;
    transaction.oncomplete = () => resolve(next);
    transaction.onabort = transaction.onerror = () => resolve(null);
    readTwoRecords(transaction, store, recordId, removalRecordId, ({ record, removal }) => {
      const existing = record as Partial<DeadLetterBackupRecord> | undefined;
      const removed = readDeadLetterRemovalDigests(removal, removalRecordId, owner);
      if (!removed || (existing !== undefined && (!existing || existing.id !== recordId
        || existing.ownerUserId !== owner || !Array.isArray(existing.deadLetters)))) {
        transaction.abort(); return;
      }
      const current = existing?.deadLetters ?? seed;
      if (![...current, ...incoming].every(item => validItem(item, owner))) {
        transaction.abort(); return;
      }
      const visible = withoutRemoved(owner, current, removed);
      const candidates = withoutRemoved(owner, incoming, removed);
      if (!visible || !candidates) { transaction.abort(); return; }
      // Append has no authority to undo an exact dismissal, even through a stale seed.
      next = planDeadLetterRecoveryAppend(
        existing === undefined ? undefined : { ...existing, deadLetters: visible },
        recordId, owner, candidates, visible,
      );
      if (!next) { transaction.abort(); return; }
      if (canonicalizePersistedValue(existing?.deadLetters) === canonicalizePersistedValue(next)) return;
      store.put({ id: recordId, ownerUserId: owner, deadLetters: next, savedAt: new Date().toISOString() } satisfies DeadLetterBackupRecord);
    });
  });
}

type TwoRecordResult = { record: unknown; removal: unknown };

function readTwoRecords(
  transaction: IDBTransaction,
  store: IDBObjectStore,
  recordId: string,
  removalRecordId: string,
  onBoth: (result: TwoRecordResult) => void,
): void {
  const recordRequest = store.get(recordId);
  const removalRequest = store.get(removalRecordId);
  let pending = 2;
  const settle = () => {
    pending -= 1;
    if (pending !== 0) return;
    try { onBoth({ record: recordRequest.result, removal: removalRequest.result }); } catch { abort(); }
  };
  const abort = () => {
    try { transaction.abort(); } catch { /* already settled */ }
  };
  recordRequest.onsuccess = settle;
  removalRequest.onsuccess = settle;
  recordRequest.onerror = abort;
  removalRequest.onerror = abort;
}

export function writeDeadLetterSnapshotTransaction(
  db: IDBDatabase, storeName: string, recordId: string, removalRecordId: string,
  owner: string, incoming: readonly DeadLetterItem[],
): Promise<DeadLetterItem[] | null> {
  return new Promise(resolve => {
    const transaction = db.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    let next: DeadLetterItem[] | null = null;
    let settled = false;
    const settle = (value: DeadLetterItem[] | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    transaction.oncomplete = () => settle(next);
    transaction.onabort = transaction.onerror = () => settle(null);
    readTwoRecords(transaction, store, recordId, removalRecordId, ({ record, removal }) => {
      next = planDeadLetterSnapshot(record, removal, recordId, removalRecordId, owner, incoming);
      if (!next) { transaction.abort(); return; }
      if (canonicalizePersistedValue((record as DeadLetterBackupRecord | undefined)?.deadLetters)
        === canonicalizePersistedValue(next)) return;
      store.put({ id: recordId, ownerUserId: owner, deadLetters: next, savedAt: new Date().toISOString() } satisfies DeadLetterBackupRecord);
    });
  });
}

export function removeDeadLetterRecoveryTransaction(
  db: IDBDatabase, storeName: string, recordId: string, removalRecordId: string,
  owner: string, observed: readonly DeadLetterItem[],
): Promise<DeadLetterItem[] | null> {
  return new Promise(resolve => {
    const transaction = db.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    let remaining: DeadLetterItem[] | null = null;
    let settled = false;
    const settle = (value: DeadLetterItem[] | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    transaction.oncomplete = () => settle(remaining);
    transaction.onabort = transaction.onerror = () => settle(null);
    readTwoRecords(transaction, store, recordId, removalRecordId, ({ record, removal }) => {
      const plan = planDeadLetterRecoveryRemoval(record, removal, recordId, removalRecordId, owner, observed);
      if (!plan) { transaction.abort(); return; }
      remaining = plan.remaining;
      const savedAt = new Date().toISOString();
      if (plan.recordChanged) {
        store.put({ id: recordId, ownerUserId: owner, deadLetters: plan.remaining, savedAt } satisfies DeadLetterBackupRecord);
      }
      if (plan.removalChanged) {
        store.put({ id: removalRecordId, ownerUserId: owner, removed: plan.removed, savedAt } satisfies DeadLetterRemovalRecord);
      }
    });
  });
}