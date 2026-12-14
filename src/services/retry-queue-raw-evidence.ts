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

export interface RetryQueueRawEvidencePackage {
  schemaVersion: 1;
  exportKind: 'retry-queue-raw-evidence';
  restorable: false;
  selection: 'none';
  ownerUserId: string;
  exportedAt: string;
  reason: 'retry-queue-export-divergence';
  sources: {
    indexedDB: RetryQueueRawSourceEvidence;
    localStorage: RetryQueueRawSourceEvidence;
  };
  coverage: {
    ownerScoped: boolean;
    bothSourcesRead: boolean;
  };
}

/**
 * Reads both RetryQueue persistence surfaces without merging, repairing, or writing.
 * Items are owner-scoped projections, not a claim that the whole raw envelope is owned.
 */
export async function readRetryQueueRawEvidence(options: {
  ownerUserId: string;
  exportedAt?: string;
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
    schemaVersion: 1,
    exportKind: 'retry-queue-raw-evidence',
    restorable: false,
    selection: 'none',
    ownerUserId,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    reason: 'retry-queue-export-divergence',
    sources: { indexedDB, localStorage: localStorageEvidence },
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
