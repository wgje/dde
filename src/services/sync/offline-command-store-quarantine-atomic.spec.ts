import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import {
  IndexedDbOfflineCommandStore,
  LocalStorageOfflineCommandStore,
  OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
  type OfflineQuarantineRecord,
  type OfflineQuarantineReconcileInput,
} from './offline-command-store';

const ownerA = 'owner-a';
const ownerB = 'owner-b';
const reason = 'attachment-cleanup-inspect-only';

function record(
  ownerUserId: string | null,
  key: string,
  raw: unknown,
  quarantinedAt = '2026-12-08T00:00:00.000Z',
): OfflineQuarantineRecord {
  return {
    key,
    ownerUserId,
    reason,
    raw,
    quarantinedAt,
    schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
  };
}

function sameRawValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right) return false;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((value, index) => sameRawValue(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  if (leftKeys.length !== rightKeys.length || leftKeys.some((key, index) => key !== rightKeys[index])) {
    return false;
  }
  return leftKeys.every(key => sameRawValue(leftRecord[key], rightRecord[key]));
}

function sameEvidence(retained: OfflineQuarantineRecord, incoming: OfflineQuarantineRecord): boolean {
  return retained.ownerUserId === incoming.ownerUserId
    && retained.reason === incoming.reason
    && retained.schemaVersion === incoming.schemaVersion
    && sameRawValue(retained.raw, incoming.raw);
}

function reconcileInput(
  candidate: OfflineQuarantineRecord,
  identityKeys: readonly string[] = [candidate.key],
  equivalentEvidence = sameEvidence,
): OfflineQuarantineReconcileInput {
  return { candidate, identityKeys, equivalentEvidence };
}

function memoryStorage() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => { values.clear(); },
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    get length() { return values.size; },
  } as unknown as Storage;
  return { storage, values };
}

type QuarantineAccess = {
  getAllCalls: number;
  getKeys: string[];
  putKeys: string[];
  aborts: number;
};

function emptyQuarantineAccess(): QuarantineAccess {
  return { getAllCalls: 0, getKeys: [], putKeys: [], aborts: 0 };
}

function resetQuarantineAccess(access: QuarantineAccess): void {
  access.getAllCalls = 0;
  access.getKeys.length = 0;
  access.putKeys.length = 0;
  access.aborts = 0;
}

/**
 * Build an IDBFactory proxy before the store opens its database. The opened
 * IDBDatabase is then observed at transaction/object-store method boundaries.
 */
function observingIndexedDb(
  indexedDb: IDBFactory,
  access: QuarantineAccess,
  options: { failGetKey?: string } = {},
): IDBFactory {
  return {
    open: (...args: Parameters<IDBFactory['open']>) => {
      const request = indexedDb.open(...args);
      request.addEventListener('success', () => {
        const db = request.result;
        const originalTransaction = db.transaction.bind(db);
        db.transaction = ((names: string | string[], mode?: IDBTransactionMode, transactionOptions?: IDBTransactionOptions) => {
          const transaction = originalTransaction(names, mode, transactionOptions);
          const originalObjectStore = transaction.objectStore.bind(transaction);
          transaction.objectStore = (name: string) => {
            const store = originalObjectStore(name);
            if (name !== 'quarantine') return store;
            const originalGetAll = store.getAll.bind(store);
            const originalGet = store.get.bind(store);
            const originalPut = store.put.bind(store);
            store.getAll = ((...getAllArgs: Parameters<IDBObjectStore['getAll']>) => {
              access.getAllCalls += 1;
              return originalGetAll(...getAllArgs);
            }) as IDBObjectStore['getAll'];
            store.get = ((key: IDBValidKey) => {
              access.getKeys.push(String(key));
              if (options.failGetKey !== undefined && String(key) === options.failGetKey) {
                throw new DOMException('synthetic identity-key read failure', 'DataError');
              }
              return originalGet(key);
            }) as IDBObjectStore['get'];
            store.put = ((...putArgs: Parameters<IDBObjectStore['put']>) => {
              const value = putArgs[0];
              access.putKeys.push(String(
                value && typeof value === 'object' && 'key' in value ? value.key : value,
              ));
              return originalPut(...putArgs);
            }) as IDBObjectStore['put'];
            return store;
          };
          const originalAbort = transaction.abort.bind(transaction);
          transaction.abort = () => {
            access.aborts += 1;
            originalAbort();
          };
          return transaction;
        }) as IDBDatabase['transaction'];
      }, { once: true });
      return request;
    },
    cmp: indexedDb.cmp.bind(indexedDb),
    deleteDatabase: indexedDb.deleteDatabase.bind(indexedDb),
  } as IDBFactory;
}

class TestLockManager {
  private readonly tails = new Map<string, Promise<void>>();

  request<T>(
    name: string,
    _options: { mode?: 'exclusive' | 'shared' },
    callback: (lock: null) => T | Promise<T>,
  ): Promise<T> {
    const previous = this.tails.get(name) ?? Promise.resolve();
    const run = previous.then(() => callback(null));
    this.tails.set(name, run.then(() => undefined, () => undefined));
    return run;
  }
}

const commandWrite = {
  ownerUserId: 'owner-a',
  projection: {
    ownerUserId: 'owner-a', entityType: 'task', entityId: 'task-1',
    value: { name: 'offline' }, version: 1, updatedAt: '2026-12-08T00:00:00.000Z',
  },
  command: {
    ownerUserId: 'owner-a', operationId: 'op-1', entityType: 'task', entityId: 'task-1',
    command: { type: 'updateTask' }, status: 'pending' as const,
    createdAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z',
  },
  audit: {
    ownerUserId: 'owner-a', operationId: 'op-1', entityType: 'task', entityId: 'task-1',
    operation: 'updateTask', localTimestamp: '2026-12-08T00:00:00.000Z',
  },
};

describe('offline command store atomic quarantine reconcile', () => {
  it('serializes two independent IDB instances with different evidence', async () => {
    const indexedDb = new IDBFactory();
    const dbName = 'atomic-quarantine-different';
    const first = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const second = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const key = 'attachment-cleanup-quarantine:checksum:owner:owner-a';
    const left = record(ownerA, key, { entries: ['left'] });
    const right = record(ownerA, key, { entries: ['right'] });

    const outcomes = await Promise.all([
      first.quarantineIfAbsentOrEqual!(reconcileInput(left)),
      second.quarantineIfAbsentOrEqual!(reconcileInput(right)),
    ]);

    expect(outcomes.map(outcome => outcome.status).sort()).toEqual(['conflict', 'inserted']);
    const stored = await first.exportOwner(ownerA);
    expect(stored.quarantine).toHaveLength(1);
    expect(stored.quarantine[0]?.raw).toEqual(
      outcomes.find(outcome => outcome.status === 'inserted')?.record.raw,
    );
  });

  it('treats identical concurrent IDB evidence as existing without a second write', async () => {
    const indexedDb = new IDBFactory();
    const dbName = 'atomic-quarantine-identical';
    const first = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const second = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const candidate = record(ownerA, 'attachment-cleanup-quarantine:same', { entries: ['same'] });

    const outcomes = await Promise.all([
      first.quarantineIfAbsentOrEqual!(reconcileInput(candidate)),
      second.quarantineIfAbsentOrEqual!(reconcileInput(candidate)),
    ]);

    expect(outcomes.map(outcome => outcome.status).sort()).toEqual(['existing', 'inserted']);
    await expect(first.exportOwner(ownerA)).resolves.toMatchObject({ quarantine: [candidate] });
  });

  it('returns the legacy record for a same-owner scoped candidate and does not add a duplicate', async () => {
    const indexedDb = new IDBFactory();
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'atomic-quarantine-legacy' });
    const legacy = record(ownerA, 'legacy-key', { entries: ['same'] }, '2026-12-07T00:00:00.000Z');
    const scoped = record(ownerA, 'scoped-key', { entries: ['same'] }, '2026-12-08T00:00:00.000Z');
    await store.quarantine({ ownerUserId: ownerA, reason, raw: legacy.raw, quarantinedAt: legacy.quarantinedAt, key: legacy.key });

    const outcome = await store.quarantineIfAbsentOrEqual!(reconcileInput(scoped, [legacy.key]));

    expect(outcome).toMatchObject({ status: 'existing', record: legacy });
    await expect(store.exportOwner(ownerA)).resolves.toMatchObject({ quarantine: [legacy] });
  });

  it('compares every matching legacy and scoped record before deciding equality', async () => {
    const indexedDb = new IDBFactory();
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'atomic-quarantine-all-match' });
    const legacy = record(ownerA, 'legacy-key', { entries: ['same'] });
    const scoped = record(ownerA, 'scoped-key', { entries: ['different'] });
    await store.quarantine({ ownerUserId: ownerA, reason, raw: legacy.raw, quarantinedAt: legacy.quarantinedAt, key: legacy.key });
    await store.quarantine({ ownerUserId: ownerA, reason, raw: scoped.raw, quarantinedAt: scoped.quarantinedAt, key: scoped.key });
    const candidate = record(ownerA, 'scoped-key', { entries: ['same'] });

    const outcome = await store.quarantineIfAbsentOrEqual!(reconcileInput(candidate, [legacy.key]));

    expect(outcome).toMatchObject({ status: 'conflict', record: scoped });
  });

  it('does not overwrite a foreign owner record at the same physical key', async () => {
    const indexedDb = new IDBFactory();
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'atomic-quarantine-foreign' });
    const foreign = record(ownerB, 'shared-key', { entries: ['foreign'] });
    await store.quarantine({ ownerUserId: ownerB, reason, raw: foreign.raw, quarantinedAt: foreign.quarantinedAt, key: foreign.key });
    const candidate = record(ownerA, 'shared-key', { entries: ['candidate'] });

    const outcome = await store.quarantineIfAbsentOrEqual!(reconcileInput(candidate));

    expect(outcome).toMatchObject({ status: 'conflict', record: foreign });
    await expect(store.exportOwner(ownerB)).resolves.toMatchObject({ quarantine: [foreign] });
    await expect(store.exportOwner(ownerA)).resolves.toMatchObject({ quarantine: [] });
  });

  it('reads only candidate and identity keys and never scans unrelated quarantine rows', async () => {
    const access = emptyQuarantineAccess();
    const indexedDb = observingIndexedDb(new IDBFactory(), access);
    const dbName = 'atomic-quarantine-targeted-get';
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const unrelated = Array.from({ length: 64 }, (_, index) => record(
      ownerA,
      `unrelated-${index}`,
      { entries: [`unrelated-${index}`] },
    ));
    for (const item of unrelated) {
      await store.quarantine({
        ownerUserId: ownerA, reason, raw: item.raw, quarantinedAt: item.quarantinedAt, key: item.key,
      });
    }
    const candidate = record(ownerA, 'candidate-key', { entries: ['candidate'] });
    const legacyKey = 'legacy-key';
    resetQuarantineAccess(access);

    const outcome = await store.quarantineIfAbsentOrEqual!(reconcileInput(
      candidate,
      [legacyKey, candidate.key],
    ));

    expect(outcome.status).toBe('inserted');
    expect(access.getAllCalls).toBe(0);
    expect(access.getKeys).toEqual([candidate.key, legacyKey, candidate.key]);
    expect(access.putKeys).toEqual([candidate.key]);
    expect(access.aborts).toBe(0);
    await expect(store.exportOwner(ownerA)).resolves.toMatchObject({
      quarantine: expect.arrayContaining([candidate]),
    });
  });

  it('aborts IDB write when the evidence comparator throws', async () => {
    const indexedDb = new IDBFactory();
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'atomic-quarantine-throw' });
    const candidate = record(ownerA, 'attachment-cleanup-quarantine:throw', { entries: [] });

    await expect(store.quarantineIfAbsentOrEqual!(reconcileInput(
      candidate,
      [candidate.key],
      () => { throw new Error('comparator failed'); },
    ))).rejects.toThrow('comparator failed');

    await expect(store.exportOwner(ownerA)).resolves.toMatchObject({ quarantine: [] });
  });

  it('aborts IDB write when read-back verification fails', async () => {
    const indexedDb = new IDBFactory();
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'atomic-quarantine-readback' });
    const candidate = record(ownerA, 'attachment-cleanup-quarantine:readback', { entries: [] });

    await expect(store.quarantineIfAbsentOrEqual!(reconcileInput(
      candidate,
      [candidate.key],
      () => false,
    ))).rejects.toMatchObject({ code: 'QUARANTINE_READBACK_MISMATCH' });

    await expect(store.exportOwner(ownerA)).resolves.toMatchObject({ quarantine: [] });
  });

  it('aborts instead of reporting success when an identity-key request fails', async () => {
    const access = emptyQuarantineAccess();
    const indexedDb = observingIndexedDb(new IDBFactory(), access, { failGetKey: 'legacy-key' });
    const dbName = 'atomic-quarantine-key-error';
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const candidate = record(ownerA, 'candidate-key', { entries: ['candidate'] });

    await expect(store.quarantineIfAbsentOrEqual!(reconcileInput(
      candidate,
      ['legacy-key'],
    ))).rejects.toThrow('synthetic identity-key read failure');

    expect(access.getAllCalls).toBe(0);
    expect(access.aborts).toBeGreaterThan(0);
    await expect(store.exportOwner(ownerA)).resolves.toMatchObject({ quarantine: [] });
  });

  it('fails closed without Web Locks for strict localStorage reconcile', async () => {
    const { storage, values } = memoryStorage();
    const navigatorPrototype = Object.getPrototypeOf(globalThis.navigator) as object;
    const hadOwnLocks = Object.prototype.hasOwnProperty.call(navigatorPrototype, 'locks');
    const previousLocks = Object.getOwnPropertyDescriptor(navigatorPrototype, 'locks');
    Object.defineProperty(navigatorPrototype, 'locks', {
      configurable: true,
      value: undefined,
    });
    try {
      expect(globalThis.navigator.locks).toBeUndefined();
      const store = new LocalStorageOfflineCommandStore({ storage, dbName: 'atomic-quarantine-no-lock' });
      await store.commitLocalChange(commandWrite);
      const before = values.get('atomic-quarantine-no-lock:local-storage');
      const candidate = record(ownerA, 'attachment-cleanup-quarantine:no-lock', { entries: [] });

      await expect(store.quarantineIfAbsentOrEqual!(reconcileInput(candidate)))
        .rejects.toMatchObject({ code: 'QUARANTINE_ATOMICITY_UNAVAILABLE' });
      expect(values.get('atomic-quarantine-no-lock:local-storage')).toBe(before);
    } finally {
      if (hadOwnLocks && previousLocks) {
        Object.defineProperty(navigatorPrototype, 'locks', previousLocks);
      } else {
        Reflect.deleteProperty(navigatorPrototype, 'locks');
      }
    }
  });

  it('rejects lossy localStorage evidence before any write', async () => {
    const { storage, values } = memoryStorage();
    const locks = new TestLockManager() as unknown as LockManager;
    const store = new LocalStorageOfflineCommandStore({ storage, locks, dbName: 'atomic-quarantine-lossy' });
    await store.commitLocalChange(commandWrite);
    const before = values.get('atomic-quarantine-lossy:local-storage');
    const candidate = record(ownerA, 'attachment-cleanup-quarantine:lossy', { value: Number.NaN });

    await expect(store.quarantineIfAbsentOrEqual!(reconcileInput(candidate)))
      .rejects.toMatchObject({ code: 'QUARANTINE_EVIDENCE_NOT_LOSSLESS' });
    expect(values.get('atomic-quarantine-lossy:local-storage')).toBe(before);
  });

  it('accepts normal JSON evidence through localStorage strict reconcile', async () => {
    const { storage } = memoryStorage();
    const locks = new TestLockManager() as unknown as LockManager;
    const store = new LocalStorageOfflineCommandStore({ storage, locks, dbName: 'atomic-quarantine-json' });
    const candidate = record(ownerA, 'attachment-cleanup-quarantine:json', { entries: ['ok'] });

    const outcome = await store.quarantineIfAbsentOrEqual!(reconcileInput(candidate));

    expect(outcome.status).toBe('inserted');
    await expect(store.exportOwner(ownerA)).resolves.toMatchObject({ quarantine: [candidate] });
  });

  it('serializes strict reconcile with other localStorage envelope writes through the same lock', async () => {
    const { storage, values } = memoryStorage();
    const locks = new TestLockManager();
    const first = new LocalStorageOfflineCommandStore({
      storage, locks: locks as unknown as LockManager, dbName: 'atomic-quarantine-shared-lock',
    });
    const second = new LocalStorageOfflineCommandStore({
      storage, locks: locks as unknown as LockManager, dbName: 'atomic-quarantine-shared-lock',
    });
    const lockName = 'atomic-quarantine-shared-lock:local-storage:write-lock';
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held = locks.request(lockName, { mode: 'exclusive' }, () => gate);
    const quarantine = first.quarantineIfAbsentOrEqual!(reconcileInput(
      record(ownerA, 'attachment-cleanup-quarantine:shared-lock', { entries: [] }),
    ));
    const command = second.commitLocalChange(commandWrite);

    await Promise.resolve();
    expect(JSON.parse(values.get('atomic-quarantine-shared-lock:local-storage') ?? '{}'))
      .toEqual({});

    release();
    await held;
    await Promise.all([quarantine, command]);
    const exported = await second.exportOwner(ownerA);
    expect(exported.commands).toHaveLength(1);
    expect(exported.quarantine).toHaveLength(1);
  });
});
