import type { DataSafetyRetryQueueItem } from './data-safety-package';

const RETRY_QUEUE_DB_NAME = 'nanoflow-retry-queue';
const RETRY_QUEUE_STORE_NAME = 'offline_mutation_queue';
const RETRY_QUEUE_LOCAL_STORAGE_KEY = 'nanoflow.retry-queue';
const RETRY_QUEUE_LOCAL_STORAGE_VERSION = 1;

type UnknownRecord = Record<string, unknown>;
type RestoreContinuation = () => boolean;

export function prepareRetryQueueRestoreItems(
  ownerUserId: string,
  items: DataSafetyRetryQueueItem[],
): UnknownRecord[] {
  return assertRestorableRetryQueueItems(
    ownerUserId,
    items.map(item => ({ ...item })),
  );
}

export async function restoreRetryQueue(
  ownerUserId: string,
  preparedItems: UnknownRecord[],
): Promise<void> {
  const restorableItems = assertRestorableRetryQueueItems(ownerUserId, preparedItems);
  await restoreRetryQueueToIndexedDb(ownerUserId, restorableItems);
  if (typeof localStorage === 'undefined') return;

  const mergedItems = mergeRetryQueueItemsForOwner(
    readRetryQueueLocalStorageItems(),
    restorableItems,
    ownerUserId,
  );
  writeRetryQueueLocalStorageItems(mergedItems);
}

export async function readRetryQueueIndexedDbItems(): Promise<UnknownRecord[] | null> {
  if (typeof indexedDB === 'undefined') return null;

  const retryDb = await openRetryQueueDatabase();
  try {
    return await readRetryQueueItems(retryDb, 'readonly');
  } finally {
    retryDb.close();
  }
}

export async function rollbackRetryQueueIndexedDb(
  ownerUserId: string,
  snapshotItems: UnknownRecord[],
  restoredItems: UnknownRecord[] | undefined,
  canContinue: RestoreContinuation,
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;

  const retryDb = await openRetryQueueDatabase();
  try {
    await updateRetryQueueItems(retryDb, currentItems => {
      assertRestoreContinuation(canContinue);
      return buildRetryQueueRollbackItems(
        currentItems,
        snapshotItems,
        restoredItems,
        ownerUserId,
      );
    });
  } finally {
    retryDb.close();
  }
}

export function rollbackRetryQueueLocalStorage(
  ownerUserId: string,
  snapshotValue: string | null,
  restoredItems: UnknownRecord[] | undefined,
  canContinue: RestoreContinuation,
): void {
  if (typeof localStorage === 'undefined') return;
  assertRestoreContinuation(canContinue);
  const snapshotItems = parseRetryQueueLocalStorageItems(snapshotValue, 'snapshot');
  const currentItems = readRetryQueueLocalStorageItems();
  const rollbackItems = buildRetryQueueRollbackItems(
    currentItems,
    snapshotItems,
    restoredItems,
    ownerUserId,
  );
  assertRestoreContinuation(canContinue);
  if (snapshotValue === null && rollbackItems.length === 0) {
    localStorage.removeItem(RETRY_QUEUE_LOCAL_STORAGE_KEY);
    return;
  }
  writeRetryQueueLocalStorageItems(rollbackItems);
}

function assertRestorableRetryQueueItems(
  ownerUserId: string,
  items: UnknownRecord[],
): UnknownRecord[] {
  const invalidItems = items.filter(item => (
    !isRestorableRetryQueueItem(item) || item['sourceUserId'] !== ownerUserId
  ));
  if (invalidItems.length > 0) {
    throw new Error(
      `unrestorable retryQueue item(s): ${invalidItems.map(describeRetryQueueItem).join(', ')}`,
    );
  }
  return items;
}

function describeRetryQueueItem(item: UnknownRecord): string {
  const id = nonEmptyStringOrFallback(item['id'], 'missing-id');
  const operationId = nonEmptyStringOrFallback(item['operationId'], 'missing-operationId');
  const type = nonEmptyStringOrFallback(item['type'], 'missing-type');
  const operation = nonEmptyStringOrFallback(item['operation'], 'missing-operation');
  return `${id} (${operationId}, ${type}:${operation})`;
}

function isRestorableRetryQueueItem(item: UnknownRecord): boolean {
  return isNonEmptyString(item['id'])
    && isNonEmptyString(item['operationId'])
    && isNonEmptyString(item['sourceUserId'])
    && isNonEmptyString(item['type'])
    && isNonEmptyString(item['operation'])
    && isUnknownRecord(item['data'])
    && isNonEmptyString(item['data']['id'])
    && Number.isInteger(item['retryCount'])
    && (item['retryCount'] as number) >= 0
    && typeof item['createdAt'] === 'number'
    && Number.isFinite(item['createdAt']);
}

function readRetryQueueLocalStorageItems(): UnknownRecord[] {
  return parseRetryQueueLocalStorageItems(
    localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY),
    'existing',
  );
}

function parseRetryQueueLocalStorageItems(
  raw: string | null,
  label: 'existing' | 'snapshot',
): UnknownRecord[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} retryQueue localStorage is invalid JSON: ${formatRestoreError(error)}`);
  }
  if (!isUnknownRecord(parsed) || !Array.isArray(parsed['items'])) {
    throw new Error(`${label} retryQueue localStorage has invalid shape`);
  }
  if (parsed['version'] !== RETRY_QUEUE_LOCAL_STORAGE_VERSION) {
    throw new Error(`${label} retryQueue localStorage has unsupported version: ${String(parsed['version'])}`);
  }
  if (parsed['items'].some(item => !isUnknownRecord(item))) {
    throw new Error(`${label} retryQueue localStorage contains invalid item(s)`);
  }
  return parsed['items'] as UnknownRecord[];
}

function writeRetryQueueLocalStorageItems(items: UnknownRecord[]): void {
  localStorage.setItem(RETRY_QUEUE_LOCAL_STORAGE_KEY, JSON.stringify({
    version: RETRY_QUEUE_LOCAL_STORAGE_VERSION,
    items,
    savedAt: Date.now(),
  }));
}

function mergeRetryQueueItemsForOwner(
  existingItems: UnknownRecord[],
  restoredItems: UnknownRecord[],
  ownerUserId: string,
): UnknownRecord[] {
  const preservedItems = existingItems.filter(item => item['sourceUserId'] !== ownerUserId);
  assertNoRetryQueueIdentityConflicts(preservedItems, restoredItems);
  return [...preservedItems, ...restoredItems];
}

function assertNoRetryQueueIdentityConflicts(
  preservedItems: UnknownRecord[],
  restoredItems: UnknownRecord[],
): void {
  const preservedIds = stringFieldSet(preservedItems, 'id');
  const conflictingIds = stringFieldValues(restoredItems, 'id').filter(id => preservedIds.has(id));
  if (conflictingIds.length > 0) {
    throw new Error(`retryQueue item id conflicts with another owner: ${conflictingIds.join(', ')}`);
  }
  const preservedOperationIds = stringFieldSet(preservedItems, 'operationId');
  const conflictingOperationIds = stringFieldValues(restoredItems, 'operationId')
    .filter(operationId => preservedOperationIds.has(operationId));
  if (conflictingOperationIds.length > 0) {
    throw new Error(
      `retryQueue operationId conflicts with another owner: ${conflictingOperationIds.join(', ')}`,
    );
  }
}

function buildRetryQueueRollbackItems(
  currentItems: UnknownRecord[],
  snapshotItems: UnknownRecord[],
  restoredItems: UnknownRecord[] | undefined,
  ownerUserId: string,
): UnknownRecord[] {
  const expectedRestoredItems = new Map(
    (restoredItems ?? [])
      .filter(item => item['sourceUserId'] === ownerUserId)
      .map(item => [retryQueueIdentity(item), item]),
  );
  const snapshotOwnerItems = snapshotItems.filter(item => item['sourceUserId'] === ownerUserId);
  const preservedItems = currentItems.filter(item => shouldPreserveRollbackItem(
    item,
    snapshotOwnerItems,
    expectedRestoredItems,
    ownerUserId,
    restoredItems !== undefined,
  ));
  return appendNonConflictingSnapshotItems(preservedItems, snapshotOwnerItems);
}

function shouldPreserveRollbackItem(
  item: UnknownRecord,
  snapshotOwnerItems: UnknownRecord[],
  expectedRestoredItems: Map<string, UnknownRecord>,
  ownerUserId: string,
  hasRestoreIdentity: boolean,
): boolean {
  if (item['sourceUserId'] !== ownerUserId) return true;
  const expected = expectedRestoredItems.get(retryQueueIdentity(item));
  if (expected) return stableStringify(item) !== stableStringify(expected);
  if (hasRestoreIdentity) return true;
  const snapshotItem = snapshotOwnerItems.find(candidate => candidate['id'] === item['id']);
  return snapshotItem !== undefined && snapshotItem['operationId'] !== item['operationId'];
}

function appendNonConflictingSnapshotItems(
  preservedItems: UnknownRecord[],
  snapshotOwnerItems: UnknownRecord[],
): UnknownRecord[] {
  const result = [...preservedItems];
  const ids = stringFieldSet(result, 'id');
  const operationIds = stringFieldSet(result, 'operationId');
  for (const item of snapshotOwnerItems) {
    const id = item['id'];
    const operationId = item['operationId'];
    if ((typeof id === 'string' && ids.has(id))
      || (typeof operationId === 'string' && operationIds.has(operationId))) {
      continue;
    }
    result.push(item);
    if (typeof id === 'string') ids.add(id);
    if (typeof operationId === 'string') operationIds.add(operationId);
  }
  return result;
}

async function restoreRetryQueueToIndexedDb(
  ownerUserId: string,
  items: UnknownRecord[],
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const retryDb = await openRetryQueueDatabase();
  try {
    await updateRetryQueueItems(
      retryDb,
      existingItems => mergeRetryQueueItemsForOwner(existingItems, items, ownerUserId),
    );
  } finally {
    retryDb.close();
  }
}

function updateRetryQueueItems(
  retryDb: IDBDatabase,
  update: (items: UnknownRecord[]) => UnknownRecord[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = retryDb.transaction(RETRY_QUEUE_STORE_NAME, 'readwrite');
    const store = tx.objectStore(RETRY_QUEUE_STORE_NAME);
    const request = store.getAll();
    let updateError: unknown = null;
    request.onsuccess = () => {
      try {
        const items = update(request.result as UnknownRecord[]);
        store.clear();
        items.forEach(item => store.put(item));
      } catch (error) {
        updateError = error;
        tx.abort();
      }
    };
    request.onerror = () => {
      updateError = request.error ?? new Error('Failed to read RetryQueue items');
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(updateError ?? tx.error ?? new Error('RetryQueue update failed'));
    tx.onabort = () => reject(updateError ?? tx.error ?? new Error('RetryQueue update aborted'));
  });
}

function readRetryQueueItems(
  retryDb: IDBDatabase,
  mode: IDBTransactionMode,
): Promise<UnknownRecord[]> {
  return new Promise((resolve, reject) => {
    const tx = retryDb.transaction(RETRY_QUEUE_STORE_NAME, mode);
    const request = tx.objectStore(RETRY_QUEUE_STORE_NAME).getAll();
    request.onsuccess = () => resolve(request.result as UnknownRecord[]);
    request.onerror = () => reject(request.error);
    tx.onabort = () => reject(tx.error ?? new Error('RetryQueue read aborted'));
  });
}

function openRetryQueueDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(RETRY_QUEUE_DB_NAME, 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const retryDb = request.result;
      if (!retryDb.objectStoreNames.contains(RETRY_QUEUE_STORE_NAME)) {
        const store = retryDb.createObjectStore(RETRY_QUEUE_STORE_NAME, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
        store.createIndex('type', 'type', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

function assertRestoreContinuation(canContinue: RestoreContinuation): void {
  if (!canContinue()) {
    throw new Error('data-safety restore marker ownership lost during RetryQueue rollback');
  }
}

function retryQueueIdentity(item: UnknownRecord): string {
  return `${String(item['id'])}\u0000${String(item['operationId'])}`;
}

function stringFieldSet(items: UnknownRecord[], field: string): Set<string> {
  return new Set(stringFieldValues(items, field));
}

function stringFieldValues(items: UnknownRecord[], field: string): string[] {
  return items
    .map(item => item[field])
    .filter((value): value is string => typeof value === 'string');
}

function nonEmptyStringOrFallback(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isUnknownRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`;
  if (isUnknownRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function formatRestoreError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const RETRY_QUEUE_DUAL_SOURCE_RAW_SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const RETRY_QUEUE_DUAL_SOURCE_RAW_LIMITS = Object.freeze({
  maxSourceBytes: 4 * 1024 * 1024,
  maxItemsPerSource: 2_000,
} as const);
const RETRY_QUEUE_DUAL_SOURCE_SNAPSHOT_IO_TIMEOUT_MS = 10_000;

export type RetryQueueDualSourceRawSourceStatus = 'captured' | 'missing' | 'unavailable' | 'too-large';
export type RetryQueueDualSourceRawSnapshotErrorCode =
  | 'indexeddb-discovery-failed'
  | 'indexeddb-open-failed'
  | 'indexeddb-store-missing'
  | 'indexeddb-count-invalid'
  | 'indexeddb-rows-invalid'
  | 'indexeddb-read-failed'
  | 'local-storage-read-failed';

export class RetryQueueDualSourceRawSnapshotError extends Error {
  constructor(readonly code: RetryQueueDualSourceRawSnapshotErrorCode) {
    super(`RetryQueue dual-source raw snapshot rejected: ${code}`);
    this.name = 'RetryQueueDualSourceRawSnapshotError';
  }
}

export interface RetryQueueDualSourceRawSnapshot {
  schemaVersion: typeof RETRY_QUEUE_DUAL_SOURCE_RAW_SNAPSHOT_SCHEMA_VERSION;
  indexedDb: {
    status: RetryQueueDualSourceRawSourceStatus;
    rows: unknown[];
  };
  localStorage: {
    status: RetryQueueDualSourceRawSourceStatus;
    rawValue: string | null;
  };
}

/**
 * Read-only, owner-independent capture of both RetryQueue persistence surfaces.
 * It never creates or upgrades the live RetryQueue database and never merges sources.
 */
export async function readRetryQueueDualSourceRawSnapshot(): Promise<RetryQueueDualSourceRawSnapshot> {
  const [indexedDb, localStorageSnapshot] = await Promise.all([
    readRetryQueueDualSourceIndexedDbSnapshot(),
    readRetryQueueDualSourceLocalStorageSnapshot(),
  ]);
  return {
    schemaVersion: RETRY_QUEUE_DUAL_SOURCE_RAW_SNAPSHOT_SCHEMA_VERSION,
    indexedDb,
    localStorage: localStorageSnapshot,
  };
}

export function boundedRetryQueueDualSourceUtf8ByteLength(
  value: string,
  maxBytes: number,
): number | null {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return null;
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return null;
  }
  return bytes;
}

async function readRetryQueueDualSourceIndexedDbSnapshot(): Promise<
  RetryQueueDualSourceRawSnapshot['indexedDb']
> {
  if (typeof indexedDB === 'undefined') return { status: 'unavailable', rows: [] };
  const opened = await openExistingRetryQueueSnapshotDatabase();
  if (opened.state === 'missing') return { status: 'missing', rows: [] };

  const db = opened.db;
  try {
    if (!db.objectStoreNames.contains(RETRY_QUEUE_STORE_NAME)) {
      throw new RetryQueueDualSourceRawSnapshotError('indexeddb-store-missing');
    }
    return await readRetryQueueSnapshotRows(db);
  } catch (error) {
    if (error instanceof RetryQueueDualSourceRawSnapshotError) throw error;
    throw new RetryQueueDualSourceRawSnapshotError('indexeddb-read-failed');
  } finally {
    db.close();
  }
}

function readRetryQueueDualSourceLocalStorageSnapshot(): RetryQueueDualSourceRawSnapshot['localStorage'] {
  if (typeof localStorage === 'undefined') return { status: 'unavailable', rawValue: null };
  let rawValue: string | null;
  try {
    rawValue = localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY);
  } catch {
    throw new RetryQueueDualSourceRawSnapshotError('local-storage-read-failed');
  }
  if (rawValue === null) return { status: 'missing', rawValue: null };
  if (boundedRetryQueueDualSourceUtf8ByteLength(
    rawValue,
    RETRY_QUEUE_DUAL_SOURCE_RAW_LIMITS.maxSourceBytes,
  ) === null) {
    return { status: 'too-large', rawValue: null };
  }
  return { status: 'captured', rawValue };
}

type SnapshotDatabaseOpenResult = { state: 'opened'; db: IDBDatabase } | { state: 'missing' };

async function openExistingRetryQueueSnapshotDatabase(): Promise<SnapshotDatabaseOpenResult> {
  const databases = (indexedDB as IDBFactory & {
    databases?: () => Promise<Array<{ name?: string }>>;
  }).databases;
  if (typeof databases === 'function') {
    let names: Array<{ name?: string }> | null;
    try {
      names = await withSnapshotTimeout(databases.call(indexedDB));
    } catch {
      throw new RetryQueueDualSourceRawSnapshotError('indexeddb-discovery-failed');
    }
    if (names === null) throw new RetryQueueDualSourceRawSnapshotError('indexeddb-discovery-failed');
    if (!names.some(database => database.name === RETRY_QUEUE_DB_NAME)) return { state: 'missing' };
  }
  return openRetryQueueSnapshotWithoutCreate();
}

function openRetryQueueSnapshotWithoutCreate(): Promise<SnapshotDatabaseOpenResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let intentionalAbort = false;
    const finish = (result: SnapshotDatabaseOpenResult | null, error?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result) resolve(result);
      else reject(error instanceof Error
        ? error
        : new RetryQueueDualSourceRawSnapshotError('indexeddb-open-failed'));
    };
    const timer = setTimeout(
      () => finish(null, new RetryQueueDualSourceRawSnapshotError('indexeddb-open-failed')),
      RETRY_QUEUE_DUAL_SOURCE_SNAPSHOT_IO_TIMEOUT_MS,
    );
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(RETRY_QUEUE_DB_NAME);
    } catch {
      finish(null, new RetryQueueDualSourceRawSnapshotError('indexeddb-open-failed'));
      return;
    }
    request.onupgradeneeded = () => {
      intentionalAbort = true;
      try {
        request.transaction?.abort();
      } catch {
        intentionalAbort = false;
      }
    };
    request.onsuccess = () => {
      if (settled) {
        request.result.close();
        return;
      }
      finish({ state: 'opened', db: request.result });
    };
    request.onerror = () => {
      if (intentionalAbort && request.error?.name === 'AbortError') {
        finish({ state: 'missing' });
        return;
      }
      finish(null, new RetryQueueDualSourceRawSnapshotError('indexeddb-open-failed'));
    };
    request.onblocked = () => finish(null, new RetryQueueDualSourceRawSnapshotError('indexeddb-open-failed'));
  });
}

function readRetryQueueSnapshotRows(
  db: IDBDatabase,
): Promise<RetryQueueDualSourceRawSnapshot['indexedDb']> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let rows: unknown[] = [];
    let tooLarge = false;
    let transaction: IDBTransaction | null = null;
    const settle = (
      result: RetryQueueDualSourceRawSnapshot['indexedDb'] | null,
      error?: unknown,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (result) resolve(result);
      else reject(error instanceof Error
        ? error
        : new RetryQueueDualSourceRawSnapshotError('indexeddb-read-failed'));
    };
    const fail = (code: RetryQueueDualSourceRawSnapshotErrorCode): void => {
      settle(null, new RetryQueueDualSourceRawSnapshotError(code));
      if (transaction) {
        try { transaction.abort(); } catch { /* already aborted */ }
      }
    };
    const failSynchronously = (code: RetryQueueDualSourceRawSnapshotErrorCode): void => {
      const error = new RetryQueueDualSourceRawSnapshotError(code);
      setTimeout(() => settle(null, error), 0);
      if (transaction) {
        try { transaction.abort(); } catch { /* already aborted */ }
      }
    };
    const timeout = setTimeout(
      () => fail('indexeddb-read-failed'),
      RETRY_QUEUE_DUAL_SOURCE_SNAPSHOT_IO_TIMEOUT_MS,
    );
    try {
      transaction = db.transaction(RETRY_QUEUE_STORE_NAME, 'readonly');
    } catch {
      failSynchronously('indexeddb-read-failed');
      return;
    }
    let store: IDBObjectStore;
    try {
      store = transaction.objectStore(RETRY_QUEUE_STORE_NAME);
    } catch {
      failSynchronously('indexeddb-read-failed');
      return;
    }
    let countRequest: IDBRequest<number>;
    try {
      countRequest = store.count();
    } catch {
      failSynchronously('indexeddb-read-failed');
      return;
    }
    if (!countRequest || typeof countRequest !== 'object') {
      fail('indexeddb-read-failed');
      return;
    }
    countRequest.onerror = () => fail('indexeddb-read-failed');
    countRequest.onsuccess = () => {
      const count = countRequest.result;
      if (!Number.isSafeInteger(count) || count < 0) {
        fail('indexeddb-count-invalid');
        return;
      }
      if (count > RETRY_QUEUE_DUAL_SOURCE_RAW_LIMITS.maxItemsPerSource) {
        tooLarge = true;
        return;
      }
      let readRequest: IDBRequest<unknown[]>;
      try {
        readRequest = store.getAll();
      } catch {
        fail('indexeddb-read-failed');
        return;
      }
      if (!readRequest || typeof readRequest !== 'object') {
        fail('indexeddb-read-failed');
        return;
      }
      readRequest.onerror = () => fail('indexeddb-read-failed');
      readRequest.onsuccess = () => {
        if (!Array.isArray(readRequest.result)) {
          fail('indexeddb-rows-invalid');
          return;
        }
        rows = readRequest.result;
      };
    };
    transaction.oncomplete = () => settle({
      status: tooLarge ? 'too-large' : 'captured',
      rows: tooLarge ? [] : rows,
    });
    transaction.onabort = transaction.onerror = () => fail('indexeddb-read-failed');
  });
}
function withSnapshotTimeout<T>(promise: Promise<T>): Promise<T | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: T | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(
      () => finish(null),
      RETRY_QUEUE_DUAL_SOURCE_SNAPSHOT_IO_TIMEOUT_MS,
    );
    promise.then(value => finish(value), () => finish(null));
  });
}