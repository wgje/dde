import {
  assertOwnerFence,
  decodeRetryQueueDualSourceHoldBundle,
  RetryQueueDualSourceHoldError,
  RetryQueueDualSourceHoldPostCommitError,
  serializeRetryQueueDualSourceHoldBundle,
  type RetryQueueDualSourceHoldBundle,
  type RetryQueueDualSourceHoldCoverage,
  type RetryQueueDualSourceHoldOwnerFence,
  type RetryQueueDualSourceHoldSource,
} from './retry-queue-dual-source-hold-bundle';

export const RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME = 'nanoflow-retry-queue-dual-source-hold' as const;
export const RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME = 'dual_source_hold_bundles' as const;
export const RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION = 1 as const;
const OWNER_USER_ID_INDEX = 'ownerUserId';
const CLIENT_ID_INDEX = 'clientId';
export const RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_DEFAULT_LIMIT = 20 as const;
export const RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_MAX_LIMIT = 50 as const;
const HOLD_STORE_IO_TIMEOUT_MS = 10_000;
const HOLD_STORE_ABORT_CONFIRM_TIMEOUT_MS = 1_000;
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;

export interface RetryQueueDualSourceHoldRecord {
  schemaVersion: 1;
  contentDigest: string;
  bundleDigest: string;
  clientId: string;
  ownerUserId: string;
  state: 'held';
  heldAt: string;
  bundle: RetryQueueDualSourceHoldBundle;
}

export interface RetryQueueDualSourceHoldRestoreResult {
  status: 'persisted' | 'idempotent';
  record: RetryQueueDualSourceHoldRecord;
  incomingBundleDigest: string;
  retainedBundleDigest: string;
  metadataRetained: boolean;
}

export interface RetryQueueDualSourceHoldDigestPage {
  digests: string[];
  nextCursor: string | null;
  limit: number;
}

function rejectHold(
  code: ConstructorParameters<typeof RetryQueueDualSourceHoldError>[0],
): never {
  throw new RetryQueueDualSourceHoldError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isHoldRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
    && value['schemaVersion'] === 1
    && typeof value['contentDigest'] === 'string'
    && SHA256_PATTERN.test(value['contentDigest'])
    && typeof value['bundleDigest'] === 'string'
    && SHA256_PATTERN.test(value['bundleDigest'])
    && typeof value['clientId'] === 'string'
    && value['clientId'].length > 0
    && typeof value['ownerUserId'] === 'string'
    && value['ownerUserId'].length > 0
    && value['state'] === 'held'
    && typeof value['heldAt'] === 'string'
    && Number.isFinite(Date.parse(value['heldAt']))
    && isRecord(value['bundle']);
}

function createHoldStore(db: IDBDatabase): IDBObjectStore {
  const store = db.createObjectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, { keyPath: 'contentDigest' });
  store.createIndex(OWNER_USER_ID_INDEX, 'ownerUserId', { unique: false });
  store.createIndex(CLIENT_ID_INDEX, 'clientId', { unique: false });
  return store;
}

function ensureHoldStoreIndexes(store: IDBObjectStore): void {
  if (!store.indexNames.contains(OWNER_USER_ID_INDEX)) {
    store.createIndex(OWNER_USER_ID_INDEX, 'ownerUserId', { unique: false });
  }
  if (!store.indexNames.contains(CLIENT_ID_INDEX)) {
    store.createIndex(CLIENT_ID_INDEX, 'clientId', { unique: false });
  }
}

function closeLateHoldDatabase(request: IDBOpenDBRequest): void {
  try {
    request.result?.close();
  } catch {
    // The connection is already unusable after a timeout/blocked open.
  }
}

function openHoldDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') rejectHold('hold-store-unavailable');
  return new Promise((resolve, reject) => {
    let settled = false;
    let upgradeTransaction: IDBTransaction | null = null;
    const finish = (db: IDBDatabase | null, error?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (db) resolve(db);
      else reject(error instanceof Error ? error : new RetryQueueDualSourceHoldError('hold-store-unavailable'));
    };
    const timeout = setTimeout(() => {
      finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      try { upgradeTransaction?.abort(); } catch { /* upgrade may already have completed */ }
    }, HOLD_STORE_IO_TIMEOUT_MS);
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME, RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION);
    } catch {
      finish(null);
      return;
    }
    request.onblocked = () => finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
    request.onerror = () => {
      if (!settled) finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
    };
    request.onupgradeneeded = () => {
      const transaction = request.transaction;
      upgradeTransaction = transaction;
      if (settled) {
        try { transaction?.abort(); } catch { /* timed out before upgrade */ }
        return;
      }
      try {
        if (!transaction) throw new Error('hold store upgrade transaction unavailable');
        const store = request.result.objectStoreNames.contains(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME)
          ? transaction.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME)
          : createHoldStore(request.result);
        ensureHoldStoreIndexes(store);
      } catch {
        finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
        try { transaction?.abort(); } catch { /* upgrade may already have aborted */ }
      }
    };
    request.onsuccess = () => {
      if (settled) {
        closeLateHoldDatabase(request);
        return;
      }
      if (!request.result.objectStoreNames.contains(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME)) {
        try { request.result.close(); } catch { /* already closed */ }
        finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
        return;
      }
      finish(request.result);
    };
  });
}

async function openExistingHoldDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') rejectHold('hold-store-unavailable');
  const databases = (indexedDB as IDBFactory & {
    databases?: () => Promise<Array<{ name?: string }>>;
  }).databases;
  if (typeof databases === 'function') {
    let names: Array<{ name?: string }> | null;
    try {
      names = await withHoldTimeout(databases.call(indexedDB));
    } catch {
      rejectHold('hold-store-unavailable');
    }
    if (names === null) rejectHold('hold-store-unavailable');
    if (!names.some(database => database.name === RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME)) return null;
  }
  return openHoldDatabaseWithoutCreate();
}

function openHoldDatabaseWithoutCreate(): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let intentionalAbort = false;
    let upgradeTransaction: IDBTransaction | null = null;
    const finish = (db: IDBDatabase | null, error?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error instanceof Error ? error : new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      else resolve(db);
    };
    const timeout = setTimeout(() => {
      finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      try { upgradeTransaction?.abort(); } catch { /* upgrade may already have completed */ }
    }, HOLD_STORE_IO_TIMEOUT_MS);
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(
        RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME,
        RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION,
      );
    } catch {
      finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      return;
    }
    request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
      const transaction = request.transaction;
      upgradeTransaction = transaction;
      if (settled) {
        try { transaction?.abort(); } catch { /* timed out before late upgrade */ }
        return;
      }
      if (event.oldVersion === 0) {
        intentionalAbort = true;
        try {
          if (!transaction) throw new Error('hold store upgrade transaction unavailable');
          transaction.abort();
        } catch {
          intentionalAbort = false;
          if (!settled) finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
        }
        return;
      }
      try {
        if (!transaction) throw new Error('hold store upgrade transaction unavailable');
        const store = request.result.objectStoreNames.contains(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME)
          ? transaction.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME)
          : createHoldStore(request.result);
        ensureHoldStoreIndexes(store);
      } catch {
        if (!settled) finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
        try { transaction?.abort(); } catch { /* upgrade may already have aborted */ }
      }
    };
    request.onsuccess = () => {
      if (settled) {
        closeLateHoldDatabase(request);
        return;
      }
      if (!request.result.objectStoreNames.contains(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME)) {
        try { request.result.close(); } catch { /* already closed */ }
        finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
        return;
      }
      finish(request.result);
    };
    request.onerror = () => {
      if (settled) return;
      if (intentionalAbort && request.error?.name === 'AbortError') {
        finish(null);
        return;
      }
      finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
    };
    request.onblocked = () => finish(null, new RetryQueueDualSourceHoldError('hold-store-unavailable'));
  });
}

async function withHoldTimeout<T>(promise: Promise<T>): Promise<T | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: T | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), HOLD_STORE_IO_TIMEOUT_MS);
    promise.then(value => finish(value), () => finish(null));
  });
}

async function writeHoldRecordIfAbsent(
  db: IDBDatabase,
  bundle: RetryQueueDualSourceHoldBundle,
  fence: RetryQueueDualSourceHoldOwnerFence,
): Promise<{ status: 'persisted' | 'idempotent' }> {
  const incoming: RetryQueueDualSourceHoldRecord = {
    schemaVersion: 1,
    contentDigest: bundle.contentDigest,
    bundleDigest: bundle.bundleDigest,
    clientId: bundle.clientId,
    ownerUserId: bundle.ownerUserId,
    state: 'held',
    heldAt: new Date().toISOString(),
    bundle,
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let putIssued = false;
    let timeoutAbortPending = false;
    let abortConfirmTimer: ReturnType<typeof setTimeout> | null = null;
    let outcome: { status: 'persisted' | 'idempotent' } | null = null;
    let transaction: IDBTransaction | null = null;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (abortConfirmTimer !== null) {
        clearTimeout(abortConfirmTimer);
        abortConfirmTimer = null;
      }
      if (error) reject(error);
      else if (outcome) resolve(outcome);
      else reject(new RetryQueueDualSourceHoldError('hold-store-conflict'));
    };
    const timeout = setTimeout(() => {
      if (!putIssued) {
        finish(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
        if (transaction) {
          try { transaction.abort(); } catch { /* transaction may already be complete */ }
        }
        return;
      }
      timeoutAbortPending = true;
      abortConfirmTimer = setTimeout(() => {
        abortConfirmTimer = null;
        finish(new RetryQueueDualSourceHoldError('hold-store-commit-unknown'));
      }, HOLD_STORE_ABORT_CONFIRM_TIMEOUT_MS);
      if (!transaction) {
        finish(new RetryQueueDualSourceHoldError('hold-store-commit-unknown'));
        return;
      }
      try {
        transaction.abort();
      } catch {
        finish(new RetryQueueDualSourceHoldError('hold-store-commit-unknown'));
      }
    }, HOLD_STORE_IO_TIMEOUT_MS);
    try {
      transaction = db.transaction(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, 'readwrite');
    } catch {
      finish(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      return;
    }
    transaction.oncomplete = () => {
      if (settled) return;
      finish(timeoutAbortPending
        ? new RetryQueueDualSourceHoldError('hold-store-commit-unknown')
        : undefined);
    };
    transaction.onabort = () => {
      if (settled) return;
      finish(new RetryQueueDualSourceHoldError(
        timeoutAbortPending ? 'hold-store-unavailable' : 'hold-store-conflict',
      ));
    };
    transaction.onerror = () => {
      if (!settled && !timeoutAbortPending) {
        finish(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      }
    };
    let store: IDBObjectStore;
    try {
      store = transaction.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME);
    } catch {
      abortTransaction(transaction, new RetryQueueDualSourceHoldError('hold-store-unavailable'), finish);
      return;
    }
    const existingRequest = store.get(bundle.contentDigest);
    existingRequest.onerror = () => {
      if (!settled) abortTransaction(
        transaction!,
        new RetryQueueDualSourceHoldError('hold-store-unavailable'),
        finish,
      );
    };
    existingRequest.onsuccess = () => {
      if (settled) return;
      const existing = existingRequest.result as unknown;
      if (existing !== undefined) {
        if (!isHoldRecord(existing)
          || existing['ownerUserId'] !== bundle.ownerUserId
          || existing['contentDigest'] !== bundle.contentDigest) {
          abortTransaction(transaction!, new RetryQueueDualSourceHoldError('hold-store-conflict'), finish);
          return;
        }
        outcome = { status: 'idempotent' };
        return;
      }
      let byClientRequest: IDBRequest<unknown>;
      try {
        byClientRequest = store.index(CLIENT_ID_INDEX).get(bundle.clientId);
      } catch {
        abortTransaction(transaction!, new RetryQueueDualSourceHoldError('hold-store-unavailable'), finish);
        return;
      }
      byClientRequest.onerror = () => {
        if (!settled) abortTransaction(
          transaction!,
          new RetryQueueDualSourceHoldError('hold-store-unavailable'),
          finish,
        );
      };
      byClientRequest.onsuccess = () => {
        if (settled) return;
        if (byClientRequest.result !== undefined) {
          abortTransaction(transaction!, new RetryQueueDualSourceHoldError('hold-store-conflict'), finish);
          return;
        }
        try {
          assertOwnerFence(fence);
        } catch (error) {
          abortTransaction(transaction!, error, finish);
          return;
        }
        let putRequest: IDBRequest<IDBValidKey>;
        try {
          putRequest = store.put(incoming);
          putIssued = true;
        } catch {
          abortTransaction(transaction!, new RetryQueueDualSourceHoldError('hold-store-unavailable'), finish);
          return;
        }
        putRequest.onerror = () => {
          if (!settled && !timeoutAbortPending) abortTransaction(
            transaction!,
            new RetryQueueDualSourceHoldError('hold-store-unavailable'),
            finish,
          );
        };
        putRequest.onsuccess = () => {
          if (!settled && !timeoutAbortPending) outcome = { status: 'persisted' };
        };
      };
    };
  });
}

function abortTransaction(
  transaction: IDBTransaction,
  error: unknown,
  finish: (error?: unknown) => void,
): void {
  finish(error);
  try {
    transaction.abort();
  } catch {
    // Transaction may already be aborting.
  }
}

function readHoldRecordFromDatabase(
  db: IDBDatabase,
  contentDigest: string,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let result: unknown = undefined;
    let transaction: IDBTransaction | null = null;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(result);
    };
    const fail = (error: unknown): void => {
      finish(error);
      if (transaction) {
        try { transaction.abort(); } catch { /* transaction may already be complete */ }
      }
    };
    const timeout = setTimeout(
      () => fail(new RetryQueueDualSourceHoldError('hold-store-unavailable')),
      HOLD_STORE_IO_TIMEOUT_MS,
    );
    try {
      transaction = db.transaction(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, 'readonly');
    } catch {
      finish(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      return;
    }
    let request: IDBRequest<unknown>;
    try {
      request = transaction.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME)
        .get(contentDigest) as IDBRequest<unknown>;
    } catch {
      fail(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      return;
    }
    request.onsuccess = () => {
      if (settled) return;
      result = request.result as unknown;
    };
    request.onerror = () => {
      fail(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
    };
    transaction.oncomplete = () => {
      if (!settled) finish();
    };
    transaction.onabort = transaction.onerror = () => {
      fail(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
    };
  });
}

function normalizeHoldListLimit(limit: unknown): number {
  const value = limit === undefined ? RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_DEFAULT_LIMIT : limit;
  if (typeof value !== 'number'
    || !Number.isInteger(value)
    || value < 1
    || value > RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_MAX_LIMIT) {
    rejectHold('invalid-bundle');
  }
  return value;
}

function normalizeHoldListCursor(cursor: unknown): string | null {
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== 'string' || !SHA256_PATTERN.test(cursor)) {
    rejectHold('invalid-bundle');
  }
  return cursor;
}

function readHoldDigestPage(
  db: IDBDatabase,
  ownerUserId: string,
  limit: number,
  cursor: string | null,
): Promise<RetryQueueDualSourceHoldDigestPage> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let transaction: IDBTransaction | null = null;
    let hasMore = false;
    let seekingCursor = cursor !== null;
    let skipEqualCursor = false;
    const digests: string[] = [];
    const finish = (error?: unknown, page?: RetryQueueDualSourceHoldDigestPage): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(page!);
    };
    const fail = (error: unknown): void => {
      finish(error);
      if (transaction) {
        try { transaction.abort(); } catch { /* transaction may already be complete */ }
      }
    };
    const timeout = setTimeout(
      () => fail(new RetryQueueDualSourceHoldError('hold-store-unavailable')),
      HOLD_STORE_IO_TIMEOUT_MS,
    );
    try {
      transaction = db.transaction(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, 'readonly');
    } catch {
      finish(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      return;
    }
    if (typeof IDBKeyRange === 'undefined') {
      fail(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      return;
    }
    let store: IDBObjectStore;
    try {
      store = transaction.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME);
    } catch {
      fail(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
      return;
    }
    const request = store
      .index(OWNER_USER_ID_INDEX)
      .openKeyCursor(IDBKeyRange.only(ownerUserId), 'next');
    request.onerror = () => fail(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
    request.onsuccess = () => {
      if (settled) return;
      const result = request.result;
      if (!result) return;
      if (result.key !== ownerUserId
        || typeof result.primaryKey !== 'string'
        || !SHA256_PATTERN.test(result.primaryKey)) {
        fail(new RetryQueueDualSourceHoldError('hold-store-conflict'));
        return;
      }
      if (seekingCursor && cursor !== null) {
        seekingCursor = false;
        if (result.primaryKey === cursor) {
          result.continue();
          return;
        }
        if (result.primaryKey < cursor) {
          skipEqualCursor = true;
          try {
            result.continuePrimaryKey(ownerUserId, cursor);
          } catch {
            fail(new RetryQueueDualSourceHoldError('hold-store-conflict'));
          }
          return;
        }
      }
      if (skipEqualCursor) {
        skipEqualCursor = false;
        if (cursor !== null && result.primaryKey === cursor) {
          result.continue();
          return;
        }
      }
      if (digests.length >= limit) {
        hasMore = true;
        return;
      }
      digests.push(result.primaryKey);
      result.continue();
    };
    transaction.oncomplete = () => {
      if (settled) return;
      const last = digests[digests.length - 1];
      finish(undefined, {
        digests,
        nextCursor: hasMore && last ? last : null,
        limit,
      });
    };
    transaction.onabort = transaction.onerror = () => {
      if (!settled) fail(new RetryQueueDualSourceHoldError('hold-store-unavailable'));
    };
  });
}

function sourcesMatch(
  stored: RetryQueueDualSourceHoldBundle,
  expected: RetryQueueDualSourceHoldBundle,
): boolean {
  return stored.contentDigest === expected.contentDigest
    && stored.ownerUserId === expected.ownerUserId
    && stored.coverage.complete === expected.coverage.complete
    && stored.coverage.ownerScopedPayloadsOnly === expected.coverage.ownerScopedPayloadsOnly
    && stored.coverage.bothSourcesCaptured === expected.coverage.bothSourcesCaptured
    && stored.coverage.indexedDbStatus === expected.coverage.indexedDbStatus
    && stored.coverage.localStorageStatus === expected.coverage.localStorageStatus
    && stored.coverage.quarantinedForeignItemCount === expected.coverage.quarantinedForeignItemCount
    && stored.coverage.quarantinedUnknownOwnerItemCount === expected.coverage.quarantinedUnknownOwnerItemCount
    && sourceMatches(stored.sources.indexedDb, expected.sources.indexedDb)
    && sourceMatches(stored.sources.localStorage, expected.sources.localStorage);
}

function sourceMatches(
  stored: RetryQueueDualSourceHoldSource,
  expected: RetryQueueDualSourceHoldSource,
): boolean {
  return stored.status === expected.status
    && stored.encoding === expected.encoding
    && stored.itemCount === expected.itemCount
    && stored.byteLength === expected.byteLength
    && stored.rawJson === expected.rawJson
    && stored.rawDigest === expected.rawDigest;
}

async function validateStoredHoldRecord(
  record: unknown,
  expected?: RetryQueueDualSourceHoldBundle,
): Promise<RetryQueueDualSourceHoldRecord> {
  if (!isHoldRecord(record)) rejectHold('hold-store-conflict');
  const decoded = await decodeRetryQueueDualSourceHoldBundle(record['bundle']);
  const bundle = decoded.bundle;
  if (record['contentDigest'] !== bundle.contentDigest
    || record['bundleDigest'] !== bundle.bundleDigest
    || record['clientId'] !== bundle.clientId
    || record['ownerUserId'] !== bundle.ownerUserId
    || record['state'] !== 'held') {
    rejectHold('hold-store-conflict');
  }
  if (expected && !sourcesMatch(bundle, expected)) rejectHold('hold-store-conflict');
  return record as unknown as RetryQueueDualSourceHoldRecord;
}

export async function restoreRetryQueueDualSourceHoldBundle(
  bundle: RetryQueueDualSourceHoldBundle,
  fence: RetryQueueDualSourceHoldOwnerFence,
): Promise<RetryQueueDualSourceHoldRestoreResult> {
  assertOwnerFence(fence);
  const decoded = await decodeRetryQueueDualSourceHoldBundle(bundle);
  if (decoded.bundle.ownerUserId !== fence.ownerUserId) rejectHold('owner-mismatch');
  assertOwnerFence(fence);
  const db = await openHoldDatabase();
  try {
    assertOwnerFence(fence);
    const outcome = await writeHoldRecordIfAbsent(db, decoded.bundle, fence);
    try {
      assertOwnerFence(fence);
    } catch {
      throw new RetryQueueDualSourceHoldPostCommitError(outcome.status);
    }
    const stored = await readHoldRecordFromDatabase(db, decoded.bundle.contentDigest);
    const record = await validateStoredHoldRecord(stored, decoded.bundle);
    try {
      assertOwnerFence(fence);
    } catch {
      throw new RetryQueueDualSourceHoldPostCommitError(outcome.status);
    }
    return {
      status: outcome.status,
      record,
      incomingBundleDigest: decoded.bundle.bundleDigest,
      retainedBundleDigest: record.bundleDigest,
      metadataRetained: record.bundleDigest !== decoded.bundle.bundleDigest,
    };
  } finally {
    db.close();
  }
}

export async function readRetryQueueDualSourceHoldRecord(
  contentDigest: string,
  fence: RetryQueueDualSourceHoldOwnerFence,
): Promise<RetryQueueDualSourceHoldRecord | null> {
  assertOwnerFence(fence);
  if (typeof contentDigest !== 'string' || !SHA256_PATTERN.test(contentDigest)) {
    rejectHold('invalid-bundle');
  }
  const db = await openExistingHoldDatabase();
  if (!db) return null;
  try {
    const stored = await readHoldRecordFromDatabase(db, contentDigest);
    if (stored === undefined) return null;
    if (!isRecord(stored) || stored['ownerUserId'] !== fence.ownerUserId) return null;
    const record = await validateStoredHoldRecord(stored);
    if (record.contentDigest !== contentDigest) rejectHold('hold-store-conflict');
    assertOwnerFence(fence);
    return record;
  } finally {
    db.close();
  }
}

export async function listRetryQueueDualSourceHoldDigests(
  fence: RetryQueueDualSourceHoldOwnerFence,
  options: {
    limit?: number;
    cursor?: string | null;
  } = {},
): Promise<RetryQueueDualSourceHoldDigestPage> {
  assertOwnerFence(fence);
  const limit = normalizeHoldListLimit(options.limit);
  const cursor = normalizeHoldListCursor(options.cursor);
  const db = await openExistingHoldDatabase();
  if (!db) {
    assertOwnerFence(fence);
    return { digests: [], nextCursor: null, limit };
  }
  try {
    const page = await readHoldDigestPage(db, fence.ownerUserId, limit, cursor);
    assertOwnerFence(fence);
    return page;
  } catch (error) {
    if (error instanceof RetryQueueDualSourceHoldError) throw error;
    rejectHold('hold-store-unavailable');
  } finally {
    db.close();
  }
}

export async function restoreRetryQueueDualSourceHoldBundleJson(
  rawText: string,
  fence: RetryQueueDualSourceHoldOwnerFence,
): Promise<RetryQueueDualSourceHoldRestoreResult> {
  assertOwnerFence(fence);
  const decoded = await decodeRetryQueueDualSourceHoldBundle(rawText);
  if (decoded.bundle.ownerUserId !== fence.ownerUserId) rejectHold('owner-mismatch');
  return restoreRetryQueueDualSourceHoldBundle(decoded.bundle, fence);
}

export async function serializeRetryQueueDualSourceHoldRecordForExport(
  record: RetryQueueDualSourceHoldRecord,
): Promise<string> {
  const validated = await validateStoredHoldRecord(record);
  return serializeRetryQueueDualSourceHoldBundle(validated.bundle);
}

export type { RetryQueueDualSourceHoldCoverage };
