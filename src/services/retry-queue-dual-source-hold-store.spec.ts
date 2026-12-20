import { IDBCursor, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRetryQueueDualSourceHoldBundle,
  createRetryQueueDualSourceHoldOwnerFence,
  decodeRetryQueueDualSourceHoldBundle,
  RetryQueueDualSourceHoldError,
  type RetryQueueDualSourceHoldOwnerFence,
} from './retry-queue-dual-source-hold-bundle';
import {
  listRetryQueueDualSourceHoldDigests,
  readRetryQueueDualSourceHoldRecord,
  restoreRetryQueueDualSourceHoldBundle,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_DEFAULT_LIMIT,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_MAX_LIMIT,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME,
  serializeRetryQueueDualSourceHoldRecordForExport,
} from './retry-queue-dual-source-hold-store';
import {
  readRetryQueueDualSourceRawSnapshot,
  RetryQueueDualSourceRawSnapshotError,
  type RetryQueueDualSourceRawSnapshot,
} from './data-safety-indexeddb-retry-queue-local-state';

const OWNER = 'owner-a';
const SHARED_ID = '11111111-1111-4111-8111-111111111111';
const SHARED_OPERATION_ID = '22222222-2222-4222-8222-222222222222';
const UNIQUE_ID = '44444444-4444-4444-8444-444444444444';
const UNIQUE_OPERATION_ID = '55555555-5555-4555-8555-555555555555';

function ownerRow(
  id = SHARED_ID,
  operationId = SHARED_OPERATION_ID,
  owner = OWNER,
  content = 'synthetic',
) {
  return {
    id,
    operationId,
    sourceUserId: owner,
    type: 'task',
    operation: 'upsert',
    data: { id: crypto.randomUUID(), content },
    retryCount: 0,
    createdAt: 100,
    actionQueueSupersessions: Array.from({ length: 5 }, (_, index) => ({
      token: `synthetic-${index}`,
      actionId: `synthetic-action-${index}`,
    })),
  };
}

function fixtureSnapshot(owner = OWNER, content = 'synthetic'): RetryQueueDualSourceRawSnapshot {
  const idbShared = ownerRow(SHARED_ID, SHARED_OPERATION_ID, owner, content);
  const idbOnly = {
    id: UNIQUE_ID,
    operationId: UNIQUE_OPERATION_ID,
    sourceUserId: owner,
    type: 'project',
    operation: 'upsert',
    data: { id: crypto.randomUUID(), name: content },
    retryCount: 0,
    createdAt: 1,
  };
  const lsShared = { ...idbShared } as Record<string, unknown>;
  delete lsShared['actionQueueSupersessions'];
  return {
    schemaVersion: 1,
    indexedDb: { status: 'captured', rows: [idbShared, idbOnly] },
    localStorage: {
      status: 'captured',
      rawValue: JSON.stringify({ version: 1, items: [lsShared], savedAt: 1_000_000_001 }),
    },
  };
}

async function openDatabase(
  name: string,
  version: number,
  upgrade: (db: IDBDatabase) => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => upgrade(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function fence(owner = OWNER, epoch = 1, authIdentityFence = 'auth-a', verify = () => true) {
  return createRetryQueueDualSourceHoldOwnerFence({
    ownerUserId: owner,
    authIdentityFence,
    epoch,
    verify: () => verify(),
  });
}

function mockIndexedDbRead(
  countResult: unknown,
  rowsResult: unknown,
  throwAt?: 'objectStore' | 'count' | 'getAll',
) {
  const request = (result: unknown) => {
    return {
      result,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
  };
  const abort = vi.fn();
  const transaction = {
    oncomplete: null as (() => void) | null,
    onabort: null as (() => void) | null,
    onerror: null as (() => void) | null,
    abort,
    objectStore: () => {
      if (throwAt === 'objectStore') throw new Error('synthetic objectStore throw');
      return store;
    },
  };
  const store = {
    count: () => {
      if (throwAt === 'count') throw new Error('synthetic count throw');
      const result = request(countResult);
      setTimeout(() => result.onsuccess?.(), 0);
      return result;
    },
    getAll: () => {
      if (throwAt === 'getAll') throw new Error('synthetic getAll throw');
      const result = request(rowsResult);
      setTimeout(() => {
        result.onsuccess?.();
        setTimeout(() => transaction.oncomplete?.(), 0);
      }, 0);
      return result;
    },
  };
  return {
    abort,
    databases: async () => [{ name: 'nanoflow-retry-queue' }],
    open: () => {
      const result = {
        result: {
          objectStoreNames: { contains: () => true },
          transaction: () => transaction,
          close: vi.fn(),
        },
        error: null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      setTimeout(() => result.onsuccess?.(), 0);
      return result;
    },
  };
}
async function validHoldBundle(
  owner = OWNER,
  content = 'synthetic',
  clientId = crypto.randomUUID(),
  capturedAt = '2026-12-16T08:00:00.000Z',
) {
  return buildRetryQueueDualSourceHoldBundle({
    ownerUserId: owner,
    snapshot: fixtureSnapshot(owner, content),
    clientId,
    capturedAt,
  });
}

async function withAcceleratedHoldTimeout<T>(run: () => Promise<T>): Promise<T> {
  const originalSetTimeout = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (timeout === 10_000 || timeout === 1_000) {
      return originalSetTimeout(() => {
        if (typeof handler === 'function') handler(...args);
      }, 0);
    }
    return originalSetTimeout(handler, timeout, ...args as never[]);
  }) as unknown as typeof setTimeout);
  try {
    return await run();
  } finally {
    vi.stubGlobal('setTimeout', originalSetTimeout);
  }
}

function deferredTransactionRequest(result?: unknown) {
  return {
    result,
    onsuccess: null as (() => void) | null,
    onerror: null as (() => void) | null,
  };
}

function holdWriteFactory(resolveLookup = true) {
  let existingRequest: ReturnType<typeof deferredTransactionRequest> | null = null;
  let putRequest: ReturnType<typeof deferredTransactionRequest> | null = null;
  const resolvedRequest = () => {
    const request = deferredTransactionRequest(undefined);
    queueMicrotask(() => request.onsuccess?.());
    return request;
  };
  const primaryStore = {
    get: vi.fn(() => {
      if (!resolveLookup) {
        existingRequest = deferredTransactionRequest(undefined);
        return existingRequest;
      }
      return resolvedRequest();
    }),
    index: vi.fn(() => ({ get: vi.fn(() => resolvedRequest()) })),
    put: vi.fn(() => {
      putRequest = deferredTransactionRequest('put');
      return putRequest;
    }),
  };
  const transaction = {
    oncomplete: null as (() => void) | null,
    onabort: null as (() => void) | null,
    onerror: null as (() => void) | null,
    abort: vi.fn(),
    objectStore: vi.fn(() => primaryStore),
  };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: vi.fn(() => transaction),
    close: vi.fn(),
  };
  const factory = {
    open: vi.fn(() => {
      const request = fakeOpenRequest(db);
      queueMicrotask(() => request.onsuccess?.());
      return request;
    }),
  };
  return {
    factory,
    transaction,
    primaryStore,
    db,
    getExistingRequest: () => existingRequest,
    getPutRequest: () => putRequest,
  };
}

function fakeOpenRequest(result: unknown) {
  return {
    result,
    error: null as (Error & { name?: string }) | null,
    transaction: null as { abort: () => void } | null,
    onsuccess: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onupgradeneeded: null as (() => void) | null,
    onblocked: null as (() => void) | null,
  };
}
beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('RetryQueue dual-source hold store', () => {
  it('restores hold idempotently by contentDigest while retaining first envelope metadata and live bytes', async () => {
    const snapshot = fixtureSnapshot();
    const liveDb = await openDatabase('nanoflow-retry-queue', 1, db => {
      db.createObjectStore('offline_mutation_queue', { keyPath: 'id' });
    });
    await new Promise<void>((resolve, reject) => {
      const tx = liveDb.transaction('offline_mutation_queue', 'readwrite');
      tx.objectStore('offline_mutation_queue').put(snapshot.indexedDb.rows![0]);
      tx.objectStore('offline_mutation_queue').put(snapshot.indexedDb.rows![1]);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    liveDb.close();
    localStorage.setItem('nanoflow.retry-queue', snapshot.localStorage.rawValue!);

    const read = await readRetryQueueDualSourceRawSnapshot();
    expect(read.indexedDb.status).toBe('captured');
    expect(read.indexedDb.rows).toHaveLength(2);
    expect(read.localStorage).toEqual({ status: 'captured', rawValue: snapshot.localStorage.rawValue });

    const firstBundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: read,
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    const secondBundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: read,
      clientId: '88888888-8888-4888-8888-888888888888',
      capturedAt: '2026-12-16T08:01:00.000Z',
    });
    expect(secondBundle.contentDigest).toBe(firstBundle.contentDigest);
    expect(secondBundle.bundleDigest).not.toBe(firstBundle.bundleDigest);

    const validFence = fence();
    const first = await restoreRetryQueueDualSourceHoldBundle(firstBundle, validFence);
    const second = await restoreRetryQueueDualSourceHoldBundle(secondBundle, validFence);
    expect(first.status).toBe('persisted');
    expect(second.status).toBe('idempotent');
    expect(second.metadataRetained).toBe(true);
    expect(second.incomingBundleDigest).toBe(secondBundle.bundleDigest);
    expect(second.retainedBundleDigest).toBe(firstBundle.bundleDigest);
    expect(second.record.clientId).toBe(firstBundle.clientId);
    expect(second.record.bundle.capturedAt).toBe(firstBundle.capturedAt);
    expect(second.record.bundleDigest).toBe(firstBundle.bundleDigest);

    const readBack = await readRetryQueueDualSourceHoldRecord(firstBundle.contentDigest, validFence);
    expect(readBack?.contentDigest).toBe(firstBundle.contentDigest);
    expect(readBack?.ownerUserId).toBe(OWNER);
    const exported = await serializeRetryQueueDualSourceHoldRecordForExport(second.record);
    expect(exported).toContain(firstBundle.contentDigest);
    expect((await decodeRetryQueueDualSourceHoldBundle(exported)).sources.indexedDbRows).toHaveLength(2);

    const liveRead = await readRetryQueueDualSourceRawSnapshot();
    expect(liveRead.indexedDb.rows).toEqual(read.indexedDb.rows);
    expect(liveRead.localStorage).toEqual(read.localStorage);
  });

  it('keeps foreign and unknown-owner live bytes untouched while the owner bundle contains only counts', async () => {
    const snapshot = fixtureSnapshot();
    const foreign = {
      ...ownerRow(crypto.randomUUID(), crypto.randomUUID()),
      sourceUserId: 'foreign-owner',
      data: { id: crypto.randomUUID(), secret: 'FOREIGN_PAYLOAD_SENTINEL' },
      actionQueueSupersessions: undefined,
    };
    const unknown = {
      ...ownerRow(crypto.randomUUID(), crypto.randomUUID()),
      sourceUserId: '',
      data: { id: crypto.randomUUID(), secret: 'UNKNOWN_PAYLOAD_SENTINEL' },
      actionQueueSupersessions: undefined,
    };
    const liveSnapshot: RetryQueueDualSourceRawSnapshot = {
      schemaVersion: 1,
      indexedDb: { status: 'captured', rows: [...snapshot.indexedDb.rows!, foreign, unknown] },
      localStorage: {
        status: 'captured',
        rawValue: JSON.stringify({
          version: 1,
          items: [
            ...(JSON.parse(snapshot.localStorage.rawValue!) as { items: unknown[] }).items,
            foreign,
          ],
          savedAt: 1,
        }),
      },
    };
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: liveSnapshot,
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain('FOREIGN_PAYLOAD_SENTINEL');
    expect(serialized).not.toContain('UNKNOWN_PAYLOAD_SENTINEL');
    expect(serialized).not.toContain('foreign-owner');
    expect(bundle.coverage.quarantinedForeignItemCount).toBe(2);
    expect(bundle.coverage.quarantinedUnknownOwnerItemCount).toBe(1);
    const decoded = await decodeRetryQueueDualSourceHoldBundle(bundle);
    expect(decoded.sources.indexedDbRows).toHaveLength(2);
    expect(decoded.sources.localStorageRows).toHaveLength(1);

    const before = JSON.stringify(liveSnapshot);
    await restoreRetryQueueDualSourceHoldBundle(bundle, fence());
    expect(JSON.stringify(liveSnapshot)).toBe(before);
  });

  it('rejects reuse of the same clientId for different content without overwriting the first record', async () => {
    const first = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: fixtureSnapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    const second = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: fixtureSnapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:01:00.000Z',
    });
    expect(second.contentDigest).not.toBe(first.contentDigest);
    await restoreRetryQueueDualSourceHoldBundle(first, fence());
    await expect(restoreRetryQueueDualSourceHoldBundle(second, fence()))
      .rejects.toMatchObject({ code: 'hold-store-conflict' });
    await expect(readRetryQueueDualSourceHoldRecord(first.contentDigest, fence()))
      .resolves.toMatchObject({ bundleDigest: first.bundleDigest, state: 'held' });
    await expect(readRetryQueueDualSourceHoldRecord(second.contentDigest, fence()))
      .resolves.toBeNull();
  });
  it('detects an A to B to A identity transition after opening the hold store and before put', async () => {
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: fixtureSnapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    let current = { owner: OWNER, auth: 'auth-a', epoch: 1 };
    let calls = 0;
    const changingFence = createRetryQueueDualSourceHoldOwnerFence({
      ownerUserId: OWNER,
      authIdentityFence: 'auth-a',
      epoch: 1,
      verify: captured => {
        calls += 1;
        if (calls === 3) {
          current = { owner: 'owner-b', auth: 'auth-b', epoch: 2 };
          current = { owner: OWNER, auth: 'auth-a-returned', epoch: 3 };
        }
        return current.owner === captured.ownerUserId
          && current.auth === captured.authIdentityFence
          && current.epoch === captured.epoch;
      },
    });
    await expect(restoreRetryQueueDualSourceHoldBundle(bundle, changingFence))
      .rejects.toMatchObject({ code: 'owner-fence-changed' });
    expect(calls).toBe(3);
    await expect(readRetryQueueDualSourceHoldRecord(bundle.contentDigest, fence()))
      .resolves.toBeNull();
  });

  it('marks postcommit fence loss as persisted instead of pretending the write was prevented', async () => {
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: fixtureSnapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    let calls = 0;
    const postCommitLoss = createRetryQueueDualSourceHoldOwnerFence({
      ownerUserId: OWNER,
      authIdentityFence: 'auth-a',
      epoch: 1,
      verify: () => {
        calls += 1;
        return calls <= 4;
      },
    });
    await expect(restoreRetryQueueDualSourceHoldBundle(bundle, postCommitLoss))
      .rejects.toMatchObject({
        code: 'owner-fence-changed-after-commit',
        persisted: true,
        restoreStatus: 'persisted',
      });
    expect(calls).toBe(5);
    await expect(readRetryQueueDualSourceHoldRecord(bundle.contentDigest, fence()))
      .resolves.toMatchObject({
        contentDigest: bundle.contentDigest,
        bundleDigest: bundle.bundleDigest,
        state: 'held',
      });
  });

  it('uses full stored-bundle decode and digest validation for readback, read and re-export', async () => {
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: fixtureSnapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    const restored = await restoreRetryQueueDualSourceHoldBundle(bundle, fence());
    await expect(readRetryQueueDualSourceHoldRecord(bundle.contentDigest, fence('owner-b')))
      .resolves.toBeNull();

    const db = await openDatabase(RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME, RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION, () => undefined);
    let tamperedRecord: unknown;
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, 'readwrite');
        const store = tx.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME);
        const get = store.get(bundle.contentDigest);
        get.onsuccess = () => {
          const record = structuredClone(get.result as typeof restored.record);
          record.bundle.sources.indexedDb.rawJson = record.bundle.sources.indexedDb.rawJson
            .replace('synthetic', 'tamperd');
          tamperedRecord = record;
          store.put(record);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    const listed = await listRetryQueueDualSourceHoldDigests(fence());
    expect(listed.digests).toEqual([bundle.contentDigest]);
    await expect(readRetryQueueDualSourceHoldRecord(bundle.contentDigest, fence()))
      .rejects.toMatchObject({ code: 'digest-mismatch' });
    await expect(serializeRetryQueueDualSourceHoldRecordForExport(
      tamperedRecord as typeof restored.record,
    )).rejects.toMatchObject({ code: 'digest-mismatch' });
  });

  it('throws typed errors when snapshot count or getAll results have invalid types', async () => {
    const invalidCount = mockIndexedDbRead('not-a-number', []);
    vi.stubGlobal('indexedDB', invalidCount);
    await expect(readRetryQueueDualSourceRawSnapshot())
      .rejects.toMatchObject({ code: 'indexeddb-count-invalid' });
    expect(invalidCount.abort).toHaveBeenCalled();

    const invalidRows = mockIndexedDbRead(1, 'not-an-array');
    vi.stubGlobal('indexedDB', invalidRows);
    await expect(readRetryQueueDualSourceRawSnapshot())
      .rejects.toMatchObject({ code: 'indexeddb-rows-invalid' });
    expect(invalidRows.abort).toHaveBeenCalled();
    expect(new RetryQueueDualSourceRawSnapshotError('indexeddb-rows-invalid'))
      .toBeInstanceOf(Error);
  });

  it.each(['objectStore', 'count', 'getAll'] as const)(
    'turns a synchronous %s throw into typed indexeddb-read-failed and aborts',
    async throwAt => {
      const reader = mockIndexedDbRead(1, [], throwAt);
      vi.stubGlobal('indexedDB', reader);
      const pending = new Promise<RetryQueueDualSourceRawSnapshot>((resolve, reject) => {
        setTimeout(() => {
          void readRetryQueueDualSourceRawSnapshot().then(resolve, reject);
        }, 0);
      });
      await expect(pending).rejects.toMatchObject({ code: 'indexeddb-read-failed' });
      expect(reader.abort).toHaveBeenCalled();
    },
  );
  it('treats only an explicit AbortError create abort as a missing IndexedDB source', async () => {
    const abortingFactory = {
      open: () => {
        const request = {
          result: null,
          error: null as Error | null,
          transaction: { abort: vi.fn() },
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onupgradeneeded: null as (() => void) | null,
          onblocked: null as (() => void) | null,
        };
        request.transaction.abort.mockImplementation(() => {
          request.error = Object.assign(new Error('aborted'), { name: 'AbortError' });
          setTimeout(() => request.onerror?.(), 0);
        });
        setTimeout(() => request.onupgradeneeded?.(), 0);
        return request;
      },
    };
    vi.stubGlobal('indexedDB', abortingFactory);
    await expect(readRetryQueueDualSourceRawSnapshot()).resolves.toMatchObject({
      indexedDb: { status: 'missing', rows: [] },
    });

    const failingFactory = {
      open: () => {
        const request = {
          result: null,
          error: null as Error | null,
          transaction: undefined,
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onupgradeneeded: null as (() => void) | null,
          onblocked: null as (() => void) | null,
        };
        setTimeout(() => {
          request.error = Object.assign(new Error('denied'), { name: 'UnknownError' });
          request.onerror?.();
        }, 0);
        return request;
      },
    };
    vi.stubGlobal('indexedDB', failingFactory);
    await expect(readRetryQueueDualSourceRawSnapshot())
      .rejects.toMatchObject({ code: 'indexeddb-open-failed' });
  });

  it('closes a late open success after a blocked create and aborts a late upgrade', async () => {
    const bundle = await validHoldBundle();
    const db = {
      close: vi.fn(),
      objectStoreNames: { contains: vi.fn(() => false) },
      createObjectStore: vi.fn(),
    };
    const transaction = { abort: vi.fn(), objectStore: vi.fn() };
    const request = fakeOpenRequest(db);
    request.transaction = transaction;
    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        setTimeout(() => request.onblocked?.(), 0);
        return request;
      }),
    });

    await expect(restoreRetryQueueDualSourceHoldBundle(bundle, fence()))
      .rejects.toMatchObject({ code: 'hold-store-unavailable' });
    request.onupgradeneeded?.();
    expect(transaction.abort).toHaveBeenCalledOnce();
    expect(db.createObjectStore).not.toHaveBeenCalled();
    request.onsuccess?.();
    expect(db.close).toHaveBeenCalledOnce();
  });

  it('closes a late open success after the create timeout without creating a store', async () => {
    const bundle = await validHoldBundle();
    const db = {
      close: vi.fn(),
      objectStoreNames: { contains: vi.fn(() => false) },
      createObjectStore: vi.fn(),
    };
    const request = fakeOpenRequest(db);
    request.transaction = { abort: vi.fn() };
    vi.stubGlobal('indexedDB', { open: vi.fn(() => request) });
    const originalSetTimeout = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 10_000) {
        return originalSetTimeout(() => {
          if (typeof handler === 'function') handler(...args);
        }, 0);
      }
      return originalSetTimeout(handler, timeout, ...args as never[]);
    }) as unknown as typeof setTimeout);
    try {
      await expect(restoreRetryQueueDualSourceHoldBundle(bundle, fence()))
        .rejects.toMatchObject({ code: 'hold-store-unavailable' });
      request.onupgradeneeded?.();
      expect(request.transaction.abort).toHaveBeenCalledOnce();
      expect(db.createObjectStore).not.toHaveBeenCalled();
      request.onsuccess?.();
      expect(db.close).toHaveBeenCalledOnce();
    } finally {
      vi.stubGlobal('setTimeout', originalSetTimeout);
    }
  });

  it('aborts and rejects with a typed error when createStore or createIndex throws', async () => {
    const bundle = await validHoldBundle();
    for (const mode of ['createStore', 'createIndex'] as const) {
      const abort = vi.fn();
      const transaction = {
        abort,
        objectStore: vi.fn(() => {
          if (mode === 'createIndex') {
            return {
              indexNames: { contains: () => false },
              createIndex: vi.fn(() => { throw new Error('synthetic index failure'); }),
            };
          }
          return { indexNames: { contains: () => true }, createIndex: vi.fn() };
        }),
      };
      const db = {
        close: vi.fn(),
        objectStoreNames: { contains: vi.fn(() => mode === 'createIndex') },
        createObjectStore: vi.fn(() => { throw new Error('synthetic store failure'); }),
      };
      const request = fakeOpenRequest(db);
      request.transaction = transaction;
      vi.stubGlobal('indexedDB', {
        open: vi.fn(() => {
          setTimeout(() => request.onupgradeneeded?.(), 0);
          return request;
        }),
      });
      await expect(restoreRetryQueueDualSourceHoldBundle(bundle, fence()))
        .rejects.toMatchObject({ code: 'hold-store-unavailable' });
      expect(abort).toHaveBeenCalledOnce();
    }
  });

  it('lists owner-scoped digest pages by cursor without reading primary payloads', async () => {
    const ownerBundles = await Promise.all([
      validHoldBundle(OWNER, 'owner-a-0'),
      validHoldBundle(OWNER, 'owner-a-1'),
      validHoldBundle(OWNER, 'owner-a-2'),
    ]);
    const foreignBundle = await validHoldBundle('owner-b', 'owner-b-0');
    for (const bundle of ownerBundles) {
      await restoreRetryQueueDualSourceHoldBundle(bundle, fence());
    }
    await restoreRetryQueueDualSourceHoldBundle(foreignBundle, fence('owner-b'));

    const getAllSpy = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get');
    const openCursorSpy = vi.spyOn(IDBObjectStore.prototype, 'openCursor');
    const firstPage = await listRetryQueueDualSourceHoldDigests(fence(), { limit: 2 });
    expect(firstPage.digests).toHaveLength(2);
    expect(firstPage.nextCursor).not.toBeNull();
    expect(firstPage.digests.every(digest => ownerBundles.some(bundle => bundle.contentDigest === digest))).toBe(true);

    const secondPage = await listRetryQueueDualSourceHoldDigests(fence(), {
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.digests).toHaveLength(1);
    expect(secondPage.nextCursor).toBeNull();
    expect(new Set([...firstPage.digests, ...secondPage.digests]))
      .toEqual(new Set(ownerBundles.map(bundle => bundle.contentDigest)));

    const fullOwnerPage = await listRetryQueueDualSourceHoldDigests(fence(), { limit: 10 });
    expect(fullOwnerPage.digests).toHaveLength(3);
    expect(fullOwnerPage.nextCursor).toBeNull();

    const foreignPage = await listRetryQueueDualSourceHoldDigests(fence('owner-b'), { limit: 10 });
    expect(foreignPage.digests).toEqual([foreignBundle.contentDigest]);
    expect(getAllSpy).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();
    expect(openCursorSpy).not.toHaveBeenCalled();
  });

  it('seeks past a deleted digest cursor with continuePrimaryKey instead of returning a false empty page', async () => {
    const bundles = [];
    for (let index = 0; index < 6; index += 1) {
      bundles.push(await validHoldBundle(OWNER, `seek-${index}`));
    }
    for (const bundle of bundles) {
      await restoreRetryQueueDualSourceHoldBundle(bundle, fence());
    }

    const seekSpy = vi.spyOn(IDBCursor.prototype, 'continuePrimaryKey');
    const firstPage = await listRetryQueueDualSourceHoldDigests(fence(), { limit: 2 });
    const deletedCursor = firstPage.nextCursor;
    expect(deletedCursor).not.toBeNull();

    const db = await openDatabase(
      RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME,
      RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION,
      () => undefined,
    );
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, 'readwrite');
        tx.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME).delete(deletedCursor!);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    const secondPage = await listRetryQueueDualSourceHoldDigests(fence(), {
      limit: 2,
      cursor: deletedCursor,
    });
    expect(secondPage.digests).toHaveLength(2);
    expect(secondPage.digests).not.toContain(deletedCursor);
    expect(secondPage.nextCursor).not.toBeNull();
    expect(seekSpy).toHaveBeenCalled();

    const thirdPage = await listRetryQueueDualSourceHoldDigests(fence(), {
      limit: 2,
      cursor: secondPage.nextCursor,
    });
    expect(thirdPage.digests).toHaveLength(2);
    expect(thirdPage.nextCursor).toBeNull();

    const observed = new Set(
      [...firstPage.digests, ...secondPage.digests, ...thirdPage.digests]
        .filter(digest => digest !== deletedCursor),
    );
    const remaining = new Set(
      bundles.map(bundle => bundle.contentDigest).filter(digest => digest !== deletedCursor),
    );
    expect(observed).toEqual(remaining);

    const pageBeforeFirst = await listRetryQueueDualSourceHoldDigests(fence(), {
      limit: 2,
      cursor: `sha256:${'0'.repeat(64)}`,
    });
    expect(pageBeforeFirst.digests).toHaveLength(2);
    expect(pageBeforeFirst.digests).not.toContain(deletedCursor);
  });

  it('normalizes digest page limits and cursors before opening IndexedDB', async () => {
    const defaultPage = await listRetryQueueDualSourceHoldDigests(fence());
    expect(defaultPage).toEqual({
      digests: [],
      nextCursor: null,
      limit: RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_DEFAULT_LIMIT,
    });
    await expect(listRetryQueueDualSourceHoldDigests(fence(), {
      limit: RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_MAX_LIMIT,
    })).resolves.toMatchObject({ limit: RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_MAX_LIMIT });

    for (const limit of [0, -1, 1.5, RETRY_QUEUE_DUAL_SOURCE_HOLD_LIST_MAX_LIMIT + 1, Number.NaN]) {
      await expect(listRetryQueueDualSourceHoldDigests(fence(), { limit }))
        .rejects.toMatchObject({ code: 'invalid-bundle' });
    }
    for (const cursor of ['', 'sha256:bad', { contentDigest: `sha256:${'a'.repeat(64)}` }]) {
      await expect(listRetryQueueDualSourceHoldDigests(fence(), { cursor: cursor as never }))
        .rejects.toMatchObject({ code: 'invalid-bundle' });
    }
  });

  it('rejects malformed primary keys in the owner index instead of listing them', async () => {
    const db = await openDatabase(RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME, 1, database => {
      const store = database.createObjectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, { keyPath: 'contentDigest' });
      store.createIndex('ownerUserId', 'ownerUserId', { unique: false });
      store.createIndex('clientId', 'clientId', { unique: false });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, 'readwrite');
        tx.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME).put({
          contentDigest: 'not-a-digest',
          ownerUserId: OWNER,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    await expect(listRetryQueueDualSourceHoldDigests(fence()))
      .rejects.toMatchObject({ code: 'hold-store-conflict' });
  });

  it('aborts an unresolved write before put with hold-store-unavailable and ignores late callbacks', async () => {
    const bundle = await validHoldBundle();
    const harness = holdWriteFactory(false);
    vi.stubGlobal('indexedDB', harness.factory);

    await withAcceleratedHoldTimeout(async () => {
      await expect(restoreRetryQueueDualSourceHoldBundle(bundle, fence()))
        .rejects.toMatchObject({ code: 'hold-store-unavailable' });
      expect(harness.transaction.abort).toHaveBeenCalledOnce();
      expect(harness.primaryStore.put).not.toHaveBeenCalled();
      harness.getExistingRequest()!.result = undefined;
      harness.getExistingRequest()!.onsuccess?.();
      harness.transaction.onabort?.();
      harness.transaction.oncomplete?.();
      expect(harness.db.close).toHaveBeenCalledOnce();
    });
  });

  it('waits for abort confirmation after put and reports hold-store-unavailable on rollback', async () => {
    const bundle = await validHoldBundle();
    const harness = holdWriteFactory(true);
    harness.transaction.abort.mockImplementation(() => {
      queueMicrotask(() => harness.transaction.onabort?.());
    });
    vi.stubGlobal('indexedDB', harness.factory);

    await withAcceleratedHoldTimeout(async () => {
      await expect(restoreRetryQueueDualSourceHoldBundle(bundle, fence()))
        .rejects.toMatchObject({ code: 'hold-store-unavailable' });
      expect(harness.transaction.abort).toHaveBeenCalledOnce();
      expect(harness.getPutRequest()).not.toBeNull();
      harness.getPutRequest()!.result = 'put';
      harness.getPutRequest()!.onsuccess?.();
      harness.transaction.oncomplete?.();
      expect(harness.db.close).toHaveBeenCalledOnce();
    });
  });

  it.each(['abort-throws', 'abort-unconfirmed'] as const)(
    'reports hold-store-commit-unknown when an issued put cannot be confirmed rolled back (%s)',
    async mode => {
      const bundle = await validHoldBundle();
      const harness = holdWriteFactory(true);
      if (mode === 'abort-throws') {
        harness.transaction.abort.mockImplementation(() => {
          throw new Error('synthetic abort failure');
        });
      }
      vi.stubGlobal('indexedDB', harness.factory);

      await withAcceleratedHoldTimeout(async () => {
        await expect(restoreRetryQueueDualSourceHoldBundle(bundle, fence()))
          .rejects.toMatchObject({ code: 'hold-store-commit-unknown' });
        expect(harness.transaction.abort).toHaveBeenCalledOnce();
        expect(harness.getPutRequest()).not.toBeNull();
        harness.getPutRequest()!.result = 'put';
        harness.getPutRequest()!.onsuccess?.();
        harness.transaction.oncomplete?.();
        expect(harness.db.close).toHaveBeenCalledOnce();
      });
    },
  );

  it('aborts an unresolved digest page with typed unavailable and ignores late cursor callbacks', async () => {
    const request = deferredTransactionRequest(null);
    const transaction = {
      oncomplete: null as (() => void) | null,
      onabort: null as (() => void) | null,
      onerror: null as (() => void) | null,
      abort: vi.fn(),
      objectStore: vi.fn(() => ({
        index: vi.fn(() => ({ openKeyCursor: vi.fn(() => request) })),
      })),
    };
    const db = {
      objectStoreNames: { contains: () => true },
      transaction: vi.fn(() => transaction),
      close: vi.fn(),
    };
    vi.stubGlobal('indexedDB', {
      databases: async () => [{ name: RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME }],
      open: vi.fn(() => {
        const openRequest = fakeOpenRequest(db);
        queueMicrotask(() => openRequest.onsuccess?.());
        return openRequest;
      }),
    });

    await withAcceleratedHoldTimeout(async () => {
      await expect(listRetryQueueDualSourceHoldDigests(fence()))
        .rejects.toMatchObject({ code: 'hold-store-unavailable' });
      expect(transaction.abort).toHaveBeenCalledOnce();
      request.result = { key: OWNER, primaryKey: `sha256:${'a'.repeat(64)}` };
      request.onsuccess?.();
      transaction.onabort?.();
      transaction.oncomplete?.();
      expect(db.close).toHaveBeenCalledOnce();
    });
  });

  it('aborts an unresolved read with typed unavailable and ignores late callbacks', async () => {
    const bundle = await validHoldBundle();
    const request = deferredTransactionRequest(undefined);
    const transaction = {
      oncomplete: null as (() => void) | null,
      onabort: null as (() => void) | null,
      onerror: null as (() => void) | null,
      abort: vi.fn(),
      objectStore: vi.fn(() => ({ get: vi.fn(() => request) })),
    };
    const db = {
      objectStoreNames: { contains: () => true },
      transaction: vi.fn(() => transaction),
      close: vi.fn(),
    };
    vi.stubGlobal('indexedDB', {
      databases: async () => [{ name: RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME }],
      open: vi.fn(() => {
        const openRequest = fakeOpenRequest(db);
        queueMicrotask(() => openRequest.onsuccess?.());
        return openRequest;
      }),
    });

    await withAcceleratedHoldTimeout(async () => {
      await expect(readRetryQueueDualSourceHoldRecord(bundle.contentDigest, fence()))
        .rejects.toMatchObject({ code: 'hold-store-unavailable' });
      expect(transaction.abort).toHaveBeenCalledOnce();
      request.onsuccess?.();
      transaction.onabort?.();
      transaction.oncomplete?.();
      expect(db.close).toHaveBeenCalledOnce();
    });
  });

  it('closes a late open success on the existing-database read path', async () => {
    const bundle = await validHoldBundle();
    const db = { close: vi.fn(), objectStoreNames: { contains: vi.fn(() => true) } };
    const request = fakeOpenRequest(db);
    vi.stubGlobal('indexedDB', {
      databases: async () => [{ name: RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME }],
      open: vi.fn(() => {
        setTimeout(() => request.onblocked?.(), 0);
        return request;
      }),
    });
    await expect(readRetryQueueDualSourceHoldRecord(bundle.contentDigest, fence()))
      .rejects.toMatchObject({ code: 'hold-store-unavailable' });
    request.onsuccess?.();
    expect(db.close).toHaveBeenCalledOnce();
  });
});
