import {
  pendingUnknownOutcomeFenceKey,
  readRetryQueuePendingUnknownOutcomeFences,
  type RetryQueueLastFailure,
  type RetryQueuePendingUnknownOutcomeFence,
} from '../utils/retry-queue-pending-unknown-outcome-fence';

const RETRY_QUEUE_DB_NAME = 'nanoflow-retry-queue';
const RETRY_QUEUE_STORE_NAME = 'offline_mutation_queue';
const RETRY_QUEUE_STORAGE_KEY = 'nanoflow.retry-queue';

export const RETRY_QUEUE_EXPORT_DIVERGENCE_CODE = 'RETRY_QUEUE_EXPORT_DIVERGENCE' as const;

export type RetryQueueExportDivergenceError = Error & {
  readonly code: typeof RETRY_QUEUE_EXPORT_DIVERGENCE_CODE;
};

export function isRetryQueueExportDivergenceError(
  value: unknown,
): value is RetryQueueExportDivergenceError {
  return value instanceof Error
    && (value as { code?: unknown }).code === RETRY_QUEUE_EXPORT_DIVERGENCE_CODE;
}

export const RETRY_QUEUE_FENCE_UNRESOLVED_CODE = 'RETRY_QUEUE_FENCE_UNRESOLVED' as const;
export const RETRY_QUEUE_FENCE_UNREADABLE_CODE = 'RETRY_QUEUE_FENCE_UNREADABLE' as const;

export type RetryQueueRawInspectReason =
  | 'retry-queue-export-divergence'
  | 'retry-queue-fence-unresolved'
  | 'retry-queue-fence-unreadable';

export type RetryQueueRawInspectErrorCode =
  | typeof RETRY_QUEUE_EXPORT_DIVERGENCE_CODE
  | typeof RETRY_QUEUE_FENCE_UNRESOLVED_CODE
  | typeof RETRY_QUEUE_FENCE_UNREADABLE_CODE;

export interface RetryQueueRawInspectError extends Error {
  readonly code: RetryQueueRawInspectErrorCode;
  readonly reason: RetryQueueRawInspectReason;
}

const RAW_INSPECT_ERROR_MESSAGES: Record<RetryQueueRawInspectErrorCode, string> = {
  [RETRY_QUEUE_EXPORT_DIVERGENCE_CODE]: 'RetryQueue export divergence between persisted sources',
  [RETRY_QUEUE_FENCE_UNRESOLVED_CODE]: 'RetryQueue pending unknown-outcome fence has no matching owner-scoped backup item',
  [RETRY_QUEUE_FENCE_UNREADABLE_CODE]: 'RetryQueue pending unknown-outcome fence evidence is unreadable',
};

const RAW_INSPECT_REASONS: Record<RetryQueueRawInspectErrorCode, RetryQueueRawInspectReason> = {
  [RETRY_QUEUE_EXPORT_DIVERGENCE_CODE]: 'retry-queue-export-divergence',
  [RETRY_QUEUE_FENCE_UNRESOLVED_CODE]: 'retry-queue-fence-unresolved',
  [RETRY_QUEUE_FENCE_UNREADABLE_CODE]: 'retry-queue-fence-unreadable',
};

/** Stable classification for the raw inspect entry; messages never carry source payloads. */
export function createRetryQueueRawInspectError(
  code: typeof RETRY_QUEUE_FENCE_UNRESOLVED_CODE | typeof RETRY_QUEUE_FENCE_UNREADABLE_CODE,
): RetryQueueRawInspectError {
  const error = new Error(RAW_INSPECT_ERROR_MESSAGES[code]) as Error & {
    code: RetryQueueRawInspectErrorCode;
    reason: RetryQueueRawInspectReason;
  };
  error.name = 'RetryQueueRawInspectError';
  error.code = code;
  error.reason = RAW_INSPECT_REASONS[code];
  return error;
}

export function isRetryQueueRawInspectError(value: unknown): value is RetryQueueRawInspectError {
  if (!(value instanceof Error)) return false;
  const code = (value as { code?: unknown }).code;
  return code === RETRY_QUEUE_EXPORT_DIVERGENCE_CODE
    || code === RETRY_QUEUE_FENCE_UNRESOLVED_CODE
    || code === RETRY_QUEUE_FENCE_UNREADABLE_CODE;
}

export function retryQueueRawInspectReasonOf(value: unknown): RetryQueueRawInspectReason | null {
  if (!isRetryQueueRawInspectError(value)) return null;
  const explicit = (value as { reason?: unknown }).reason;
  if (explicit === 'retry-queue-export-divergence'
    || explicit === 'retry-queue-fence-unresolved'
    || explicit === 'retry-queue-fence-unreadable') {
    return explicit;
  }
  return RAW_INSPECT_REASONS[value.code];
}

type RawRetryQueueOpenResult =
  | { state: 'opened'; db: IDBDatabase }
  | { state: 'missing' }
  | { state: 'error' };

export interface RetryQueueRawSourceEvidence {
  source: 'indexedDB' | 'localStorage';
  readStatus: 'parsed' | 'partial' | 'missing' | 'malformed' | 'read-error' | 'store-missing';
  ownerStatus: 'owner-proven' | 'mixed' | 'unverified';
  items: Record<string, unknown>[];
  itemCount: number;
  ownerItemCount: number;
  foreignItemCount: number;
  unknownOwnerItemCount: number;
  unsupportedItemCount: number;
  rawTextIncluded: false;
}

export type RetryQueueRawFenceReadStatus = 'parsed' | 'missing' | 'malformed' | 'read-error';

export interface RetryQueueRawFenceProjection {
  queueItemId: string;
  entityType: string;
  operation: string;
  entityId: string;
  sourceUserId: string | null;
  operationId: string;
  lastFailure: RetryQueueLastFailure;
  createdAt: number;
}

export interface RetryQueueRawFenceEvidence {
  source: 'localStorage' | 'sessionStorage';
  readStatus: RetryQueueRawFenceReadStatus;
  ownerStatus: 'owner-proven' | 'unverified';
  fence: RetryQueueRawFenceProjection | null;
  rawTextIncluded: false;
}

export interface RetryQueueRawFenceDivergence {
  state: 'none' | 'identity' | 'recordedAt' | 'lastFailure';
  localRecordedAt: number | null;
  sessionRecordedAt: number | null;
}

export interface RetryQueueRawFenceCoverage {
  bothStoragesRead: boolean;
  ownerScoped: boolean;
  present: boolean;
  orphanStatus: 'matched' | 'orphan' | 'unverified';
  divergence: RetryQueueRawFenceDivergence;
  state: 'clear' | 'present' | 'divergent' | 'orphan' | 'unreadable';
  foreignFenceCount: number;
}

export interface RetryQueueRawFenceSection {
  localStorage: RetryQueueRawFenceEvidence;
  sessionStorage: RetryQueueRawFenceEvidence;
  coverage: RetryQueueRawFenceCoverage;
}

export interface RetryQueueRawEvidencePackage {
  /** v2 adds owner-scoped unknown-outcome fence evidence; v1 remains readable. */
  schemaVersion: 1 | 2;
  exportKind: 'retry-queue-raw-evidence';
  restorable: false;
  selection: 'none';
  ownerUserId: string;
  exportedAt: string;
  reason: RetryQueueRawInspectReason;
  sources: {
    indexedDB: RetryQueueRawSourceEvidence;
    localStorage: RetryQueueRawSourceEvidence;
  };
  /** Omitted only by legacy v1 packages. */
  fences?: RetryQueueRawFenceSection;
  coverage: {
    ownerScoped: boolean;
    bothSourcesRead: boolean;
  };
}

/**
 * Shared completeness predicate for the raw inspect entry and the full-recovery caller.
 * v2 requires fence evidence to be readable and owner-scoped; divergent/orphan fences are
 * known states, not incompleteness. v1 keeps the legacy queue-source-only semantics.
 */
export function isRetryQueueRawEvidenceIncomplete(
  evidence: RetryQueueRawEvidencePackage,
): boolean {
  const queueSourcesIncomplete = !evidence.coverage.ownerScoped
    || !evidence.coverage.bothSourcesRead
    || Object.values(evidence.sources).some(source =>
      source.readStatus !== 'parsed' || source.ownerStatus !== 'owner-proven');
  if (evidence.schemaVersion < 2) return queueSourcesIncomplete;
  if (!evidence.fences) return true;
  const fenceCoverage = evidence.fences.coverage;
  return queueSourcesIncomplete
    || fenceCoverage.state === 'unreadable'
    || !fenceCoverage.bothStoragesRead
    || !fenceCoverage.ownerScoped;
}

/**
 * Reads both RetryQueue persistence surfaces without merging, repairing, or writing.
 * Items are owner-scoped projections, not a claim that the whole raw envelope is owned.
 */
export async function readRetryQueueRawEvidence(options: {
  ownerUserId: string;
  exportedAt?: string;
  reason?: RetryQueueRawInspectReason;
}): Promise<RetryQueueRawEvidencePackage> {
  const ownerUserId = options.ownerUserId.trim();
  if (!ownerUserId) {
    throw new Error('RetryQueue raw evidence requires an owner');
  }

  const [indexedDB, localStorageEvidence] = await Promise.all([
    readIndexedDbSource(ownerUserId),
    readLocalStorageSource(ownerUserId),
  ]);
  return {
    schemaVersion: 2,
    exportKind: 'retry-queue-raw-evidence',
    restorable: false,
    selection: 'none',
    ownerUserId,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    reason: options.reason ?? 'retry-queue-export-divergence',
    sources: { indexedDB, localStorage: localStorageEvidence },
    fences: readFenceEvidence(ownerUserId, indexedDB, localStorageEvidence),
    coverage: {
      ownerScoped: isOwnerScoped(indexedDB) && isOwnerScoped(localStorageEvidence),
      bothSourcesRead: indexedDB.readStatus === 'parsed' && localStorageEvidence.readStatus === 'parsed',
    },
  };
}

async function readIndexedDbSource(ownerUserId: string): Promise<RetryQueueRawSourceEvidence> {
  const opened = await openRetryQueueDatabase();
  if (opened.state === 'missing') return emptySource('indexedDB', 'missing');
  if (opened.state === 'error') return emptySource('indexedDB', 'read-error');

  const db = opened.db;
  try {
    if (!db.objectStoreNames.contains(RETRY_QUEUE_STORE_NAME)) {
      return emptySource('indexedDB', 'store-missing');
    }
    const rows = await readAllFromStore(db);
    return classifySource('indexedDB', rows, ownerUserId);
  } catch {
    return emptySource('indexedDB', 'read-error');
  } finally {
    db.close();
  }
}

async function readLocalStorageSource(ownerUserId: string): Promise<RetryQueueRawSourceEvidence> {
  if (typeof localStorage === 'undefined') return emptySource('localStorage', 'read-error');

  let rawText: string | null;
  try {
    rawText = localStorage.getItem(RETRY_QUEUE_STORAGE_KEY);
  } catch {
    return emptySource('localStorage', 'read-error');
  }
  if (rawText === null) return emptySource('localStorage', 'missing');

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return emptySource('localStorage', 'malformed');
  }

  const items = readQueueItems(parsed);
  if (!items) return emptySource('localStorage', 'malformed');
  return classifySource('localStorage', items, ownerUserId);
}

function readFenceEvidence(
  ownerUserId: string,
  indexedDB: RetryQueueRawSourceEvidence,
  localStorageEvidence: RetryQueueRawSourceEvidence,
): RetryQueueRawFenceSection {
  const snapshot = readRetryQueuePendingUnknownOutcomeFences();
  const ownerKey = pendingUnknownOutcomeFenceKey(ownerUserId);
  const localRecord = snapshot.records.find(record =>
    record.storageKind === 'local' && record.fence.ownerUserId === ownerUserId) ?? null;
  const sessionRecord = snapshot.records.find(record =>
    record.storageKind === 'session' && record.fence.ownerUserId === ownerUserId) ?? null;
  const localUnreadable = !isFenceStorageAvailable('local') || snapshot.malformedKeys.includes('local:*');
  const sessionUnreadable = !isFenceStorageAvailable('session') || snapshot.malformedKeys.includes('session:*');
  const localMalformed = snapshot.malformedKeys.includes(`local:${ownerKey}`);
  const sessionMalformed = snapshot.malformedKeys.includes(`session:${ownerKey}`);
  const localEvidence = fenceEvidence('localStorage', localRecord?.fence ?? null, localUnreadable, localMalformed);
  const sessionEvidence = fenceEvidence('sessionStorage', sessionRecord?.fence ?? null, sessionUnreadable, sessionMalformed);
  const foreignFenceCount = snapshot.records.filter(record => record.fence.ownerUserId !== ownerUserId).length;
  const foreignMalformed = snapshot.malformedKeys.some(key =>
    !key.endsWith(`:${ownerKey}`) && !key.endsWith(':*'));
  const divergence = resolveFenceDivergence(localEvidence.fence, sessionEvidence.fence);
  const present = localEvidence.fence !== null || sessionEvidence.fence !== null;
  const queueViewComplete = [indexedDB, localStorageEvidence].every(source =>
    (source.readStatus === 'parsed' || source.readStatus === 'missing') && isOwnerScoped(source));
  const orphanStatus = !present
    ? 'unverified'
    : !queueViewComplete
      ? 'unverified'
      : everyFenceHasQueueItem(localEvidence.fence, sessionEvidence.fence, indexedDB, localStorageEvidence)
        ? 'matched'
        : 'orphan';
  const unreadable = localEvidence.readStatus === 'read-error'
    || sessionEvidence.readStatus === 'read-error'
    || localEvidence.readStatus === 'malformed'
    || sessionEvidence.readStatus === 'malformed';
  return {
    localStorage: localEvidence,
    sessionStorage: sessionEvidence,
    coverage: {
      bothStoragesRead: localEvidence.readStatus !== 'read-error' && sessionEvidence.readStatus !== 'read-error',
      ownerScoped: foreignFenceCount === 0 && !foreignMalformed
        && localEvidence.readStatus !== 'read-error' && localEvidence.readStatus !== 'malformed'
        && sessionEvidence.readStatus !== 'read-error' && sessionEvidence.readStatus !== 'malformed',
      present,
      orphanStatus,
      divergence,
      state: unreadable
        ? 'unreadable'
        : orphanStatus === 'orphan'
          ? 'orphan'
          : divergence.state !== 'none'
            ? 'divergent'
            : present
              ? 'present'
              : 'clear',
      foreignFenceCount,
    },
  };
}

function fenceEvidence(
  source: 'localStorage' | 'sessionStorage',
  fence: RetryQueuePendingUnknownOutcomeFence | null,
  unreadable: boolean,
  malformed: boolean,
): RetryQueueRawFenceEvidence {
  if (unreadable) {
    return { source, readStatus: 'read-error', ownerStatus: 'unverified', fence: null, rawTextIncluded: false };
  }
  if (malformed) {
    return { source, readStatus: 'malformed', ownerStatus: 'unverified', fence: null, rawTextIncluded: false };
  }
  if (!fence) {
    return { source, readStatus: 'missing', ownerStatus: 'unverified', fence: null, rawTextIncluded: false };
  }
  return {
    source,
    readStatus: 'parsed',
    ownerStatus: 'owner-proven',
    fence: projectFence(fence),
    rawTextIncluded: false,
  };
}

function projectFence(fence: RetryQueuePendingUnknownOutcomeFence): RetryQueueRawFenceProjection {
  return {
    queueItemId: fence.queueItemId,
    entityType: fence.entityType,
    operation: fence.operation,
    entityId: fence.entityId,
    sourceUserId: fence.sourceUserId,
    operationId: fence.operationId,
    lastFailure: { ...fence.lastFailure },
    createdAt: fence.createdAt,
  };
}

function resolveFenceDivergence(
  local: RetryQueueRawFenceProjection | null,
  session: RetryQueueRawFenceProjection | null,
): RetryQueueRawFenceDivergence {
  const localRecordedAt = local?.lastFailure.recordedAt ?? null;
  const sessionRecordedAt = session?.lastFailure.recordedAt ?? null;
  if (!local || !session) return { state: 'none', localRecordedAt, sessionRecordedAt };
  if (local.queueItemId !== session.queueItemId || local.operationId !== session.operationId) {
    return { state: 'identity', localRecordedAt, sessionRecordedAt };
  }
  if (localRecordedAt !== sessionRecordedAt) {
    return { state: 'recordedAt', localRecordedAt, sessionRecordedAt };
  }
  if (local.lastFailure.errorType !== session.lastFailure.errorType
    || local.lastFailure.message !== session.lastFailure.message
    || local.lastFailure.remoteOutcome !== session.lastFailure.remoteOutcome) {
    return { state: 'lastFailure', localRecordedAt, sessionRecordedAt };
  }
  return { state: 'none', localRecordedAt, sessionRecordedAt };
}

function everyFenceHasQueueItem(
  localFence: RetryQueueRawFenceProjection | null,
  sessionFence: RetryQueueRawFenceProjection | null,
  indexedDB: RetryQueueRawSourceEvidence,
  localStorageEvidence: RetryQueueRawSourceEvidence,
): boolean {
  const fences = [localFence, sessionFence].filter(
    (fence): fence is RetryQueueRawFenceProjection => fence !== null,
  );
  if (fences.length === 0) return false;
  const queueItems = [...indexedDB.items, ...localStorageEvidence.items];
  return fences.every(fence => queueItems.some(item => fenceMatchesQueueItem(fence, item)));
}

function fenceMatchesQueueItem(
  fence: RetryQueueRawFenceProjection,
  item: Record<string, unknown>,
): boolean {
  const data = item['data'];
  return item['id'] === fence.queueItemId
    && item['type'] === fence.entityType
    && item['operation'] === fence.operation
    && isRecord(data)
    && data['id'] === fence.entityId
    && (item['sourceUserId'] ?? null) === fence.sourceUserId
    && item['operationId'] === fence.operationId;
}

function isFenceStorageAvailable(kind: 'local' | 'session'): boolean {
  try {
    return kind === 'local' ? !!globalThis.localStorage : !!globalThis.sessionStorage;
  } catch {
    return false;
  }
}

function readQueueItems(value: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(value)) {
    return value.every(isRecord) ? value as Record<string, unknown>[] : null;
  }
  if (!isRecord(value) || !Array.isArray(value['items'])) return null;
  return value['items'].every(isRecord) ? value['items'] as Record<string, unknown>[] : null;
}

function classifySource(
  source: 'indexedDB' | 'localStorage',
  rows: unknown[],
  ownerUserId: string,
): RetryQueueRawSourceEvidence {
  const ownerItems: Record<string, unknown>[] = [];
  let foreignItemCount = 0;
  let unknownOwnerItemCount = 0;
  let unsupportedItemCount = 0;
  for (const row of rows) {
    if (!isRecord(row)) {
      unknownOwnerItemCount += 1;
      continue;
    }
    if (!isJsonSafe(row)) {
      unsupportedItemCount += 1;
      continue;
    }
    const itemOwner = row['sourceUserId'];
    if (itemOwner === ownerUserId) {
      ownerItems.push(structuredClone(row));
    } else if (typeof itemOwner === 'string' && itemOwner.length > 0) {
      foreignItemCount += 1;
    } else {
      unknownOwnerItemCount += 1;
    }
  }

  const ownerStatus = ownerItems.length === 0
    ? (foreignItemCount > 0 || unknownOwnerItemCount > 0 ? 'mixed' : 'unverified')
    : (foreignItemCount > 0 || unknownOwnerItemCount > 0 ? 'mixed' : 'owner-proven');
  return {
    source,
    readStatus: ownerStatus === 'mixed' || unsupportedItemCount > 0 ? 'partial' : 'parsed',
    ownerStatus,
    items: ownerItems,
    itemCount: rows.length,
    ownerItemCount: ownerItems.length,
    foreignItemCount,
    unknownOwnerItemCount,
    unsupportedItemCount,
    rawTextIncluded: false,
  };
}

function emptySource(
  source: 'indexedDB' | 'localStorage',
  readStatus: RetryQueueRawSourceEvidence['readStatus'],
): RetryQueueRawSourceEvidence {
  return {
    source,
    readStatus,
    ownerStatus: 'unverified',
    items: [],
    itemCount: 0,
    ownerItemCount: 0,
    foreignItemCount: 0,
    unknownOwnerItemCount: 0,
    unsupportedItemCount: 0,
    rawTextIncluded: false,
  };
}

function isOwnerScoped(source: RetryQueueRawSourceEvidence): boolean {
  return source.readStatus === 'missing' || source.ownerStatus === 'owner-proven';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const MAX_JSON_SAFE_DEPTH = 100;
const EVIDENCE_IO_TIMEOUT_MS = 10_000;

function isJsonSafe(value: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number; exiting?: boolean }> = [{ value, depth: 0 }];
  const active = new WeakSet<object>();
  while (stack.length > 0) {
    const entry = stack.pop()!;
    if (entry.exiting) {
      active.delete(entry.value as object);
      continue;
    }
    const current = entry.value;
    if (current === null || typeof current === 'string' || typeof current === 'boolean') continue;
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (entry.depth > MAX_JSON_SAFE_DEPTH) return false;
    if (Array.isArray(current)) {
      if (active.has(current)) return false;
      active.add(current);
      stack.push({ value: current, depth: entry.depth, exiting: true });
      for (let index = current.length - 1; index >= 0; index -= 1) {
        stack.push({ value: current[index], depth: entry.depth + 1 });
      }
      continue;
    }
    if (!isRecord(current)) return false;
    const prototype = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if (active.has(current)) return false;
    active.add(current);
    stack.push({ value: current, depth: entry.depth, exiting: true });
    const keys = Object.keys(current);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      stack.push({ value: current[keys[index]], depth: entry.depth + 1 });
    }
  }
  return true;
}

async function openRetryQueueDatabase(): Promise<RawRetryQueueOpenResult> {
  if (typeof indexedDB === 'undefined') return { state: 'error' };
  const databases = (indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }).databases;
  if (typeof databases !== 'function') return { state: 'error' };
  const names = await withTimeout(databases.call(indexedDB), EVIDENCE_IO_TIMEOUT_MS);
  if (names === null) return { state: 'error' };
  if (!names.some(database => database.name === RETRY_QUEUE_DB_NAME)) return { state: 'missing' };

  return new Promise(resolve => {
    let settled = false;
    let request: IDBOpenDBRequest;
    const settle = (result: RawRetryQueueOpenResult): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      resolve(result);
    };
    const timeout = setTimeout(() => settle({ state: 'error' }), EVIDENCE_IO_TIMEOUT_MS);
    try {
      request = indexedDB.open(RETRY_QUEUE_DB_NAME);
    } catch {
      settle({ state: 'error' });
      return;
    }
    request.onupgradeneeded = () => {
      try { request.transaction?.abort(); } catch { /* no write is allowed */ }
    };
    request.onsuccess = () => {
      if (settled) {
        request.result.close();
        return;
      }
      settle({ state: 'opened', db: request.result });
    };
    request.onerror = () => settle({ state: 'error' });
    request.onblocked = () => settle({ state: 'error' });
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: T | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    promise.then(value => finish(value), () => finish(null));
  });
}

function readAllFromStore(db: IDBDatabase): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(RETRY_QUEUE_STORE_NAME, 'readonly');
    } catch (error) {
      reject(error);
      return;
    }
    let rows: unknown[] = [];
    let settled = false;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(rows);
    };
    const timeout = setTimeout(() => finish(new Error('RetryQueue readonly transaction timed out')), 10_000);
    transaction.oncomplete = () => finish();
    transaction.onabort = () => finish(transaction.error ?? new Error('RetryQueue readonly transaction aborted'));
    transaction.onerror = () => finish(transaction.error ?? new Error('RetryQueue readonly transaction failed'));
    const request = transaction.objectStore(RETRY_QUEUE_STORE_NAME).getAll();
    request.onsuccess = () => { rows = Array.isArray(request.result) ? request.result : []; };
    request.onerror = () => finish(request.error);
  });
}
