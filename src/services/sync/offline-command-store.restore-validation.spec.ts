import { describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import {
  getOfflineCommandStoreLocalStorageKey,
  IndexedDbOfflineCommandStore,
  LocalStorageOfflineCommandStore,
  OFFLINE_COMMAND_STORE_DB_VERSION,
  OFFLINE_COMMAND_STORE_NAMES,
  validateOfflineCommandStoreRestorePayload,
  type OfflineCommandStore,
  type OfflineCommandStoreExport,
} from './offline-command-store';

const OWNER = 'user-1';
const FOREIGN_OWNER = 'user-2';
const TIMESTAMP = '2026-11-13T00:00:00.000Z';
const STORE_KINDS = ['IndexedDB', 'localStorage'] as const;

type TestCommand = { type: string };
type TestProjection = { name: string };
type TestExport = OfflineCommandStoreExport<TestCommand, TestProjection>;

function createMemoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => Array.from(values.keys())[index] ?? null,
    removeItem: key => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  } as Storage;
}

function createStore(kind: (typeof STORE_KINDS)[number]): OfflineCommandStore {
  return kind === 'IndexedDB'
    ? new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: `restore-validation-${crypto.randomUUID()}`,
    })
    : new LocalStorageOfflineCommandStore({ storage: createMemoryStorage() });
}

function validPayload(): TestExport {
  return {
    schemaVersion: 1,
    ownerUserId: OWNER,
    projections: [{
      key: `${OWNER}:projection:task:task-1`,
      ownerUserId: OWNER,
      entityType: 'task',
      entityId: 'task-1',
      value: { name: 'offline' },
      version: 1,
      updatedAt: TIMESTAMP,
      schemaVersion: 1,
    }],
    commands: [{
      key: `${OWNER}:command:op-1`,
      ownerUserId: OWNER,
      operationId: 'op-1',
      entityType: 'task',
      entityId: 'task-1',
      command: { type: 'updateTask' },
      status: 'pending',
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      schemaVersion: 1,
    }],
    audits: [{
      key: `${OWNER}:audit:op-1`,
      ownerUserId: OWNER,
      operationId: 'op-1',
      entityType: 'task',
      entityId: 'task-1',
      operation: 'updateTask',
      localTimestamp: TIMESTAMP,
      schemaVersion: 1,
    }],
    quarantine: [{
      key: `${OWNER}:quarantine:q-1`,
      ownerUserId: OWNER,
      reason: 'unknown-command',
      raw: { command: 'unknown' },
      quarantinedAt: TIMESTAMP,
      schemaVersion: 1,
    }],
    conflictEvidence: [{
      key: `${OWNER}:conflict:conflict-1`,
      ownerUserId: OWNER,
      conflictId: 'conflict-1',
      entityType: 'task',
      entityId: 'task-1',
      losingOperationId: 'op-loser',
      winningOperationId: 'op-winner',
      evidence: { reason: 'older-field-write' },
      capturedAt: TIMESTAMP,
      schemaVersion: 1,
    }],
  };
}

function foreignPayload(): TestExport {
  const payload = validPayload();
  payload.ownerUserId = FOREIGN_OWNER;
  payload.projections[0] = {
    ...payload.projections[0]!,
    key: `${FOREIGN_OWNER}:projection:task:task-1`,
    ownerUserId: FOREIGN_OWNER,
  };
  payload.commands[0] = {
    ...payload.commands[0]!,
    key: `${FOREIGN_OWNER}:command:op-1`,
    ownerUserId: FOREIGN_OWNER,
  };
  payload.audits[0] = {
    ...payload.audits[0]!,
    key: `${FOREIGN_OWNER}:audit:op-1`,
    ownerUserId: FOREIGN_OWNER,
  };
  payload.quarantine[0] = {
    ...payload.quarantine[0]!,
    key: `${FOREIGN_OWNER}:quarantine:q-1`,
    ownerUserId: FOREIGN_OWNER,
  };
  payload.conflictEvidence![0] = {
    ...payload.conflictEvidence![0]!,
    key: `${FOREIGN_OWNER}:conflict:conflict-1`,
    ownerUserId: FOREIGN_OWNER,
  };
  return payload;
}

function validPayloadWithTwoCommands(): TestExport {
  const payload = validPayload();
  payload.commands.push({
    ...payload.commands[0]!,
    key: `${OWNER}:command:op-2`,
    operationId: 'op-2',
    entityId: 'task-2',
  });
  return payload;
}

async function snapshot(store: OfflineCommandStore, owner = OWNER): Promise<TestExport> {
  return await store.exportOwner<TestCommand, TestProjection>(owner);
}

it('fails closed on a malformed existing localStorage envelope without overwriting it', async () => {
  const storage = createMemoryStorage();
  const storageKey = getOfflineCommandStoreLocalStorageKey();
  const malformed = '{"schemaVersion":1';
  storage.setItem(storageKey, malformed);
  const store = new LocalStorageOfflineCommandStore({ storage });

  await expect(store.restoreOwner(validPayload())).rejects.toThrow(/local storage envelope/i);
  expect(storage.getItem(storageKey)).toBe(malformed);
});

it('validates restore payloads into a detached, expected-owner-bound snapshot', () => {
  const original = validPayload();
  const validated = validateOfflineCommandStoreRestorePayload(original, OWNER);

  original.commands[0]!.ownerUserId = FOREIGN_OWNER;
  original.commands[0]!.key = `${FOREIGN_OWNER}:command:op-1`;

  expect(validated).toEqual(validPayload());
  expect(validated.commands[0]).not.toBe(original.commands[0]);
  expect(() => validateOfflineCommandStoreRestorePayload(foreignPayload(), OWNER))
    .toThrow(/restore owner mismatch/i);
});

describe.each(STORE_KINDS)('%s restore validation', kind => {
  it('rejects malformed top-level payloads before writing', async () => {
    const store = createStore(kind);
    await store.restoreOwner(validPayload());
    const before = await snapshot(store);

    const missingCollection = { ...validPayload(), commands: null } as unknown as TestExport;
    const whitespaceOwner = { ...validPayload(), ownerUserId: '   ' } as TestExport;
    await expect(store.restoreOwner(missingCollection))
      .rejects.toThrow(/restore payload/i);
    await expect(store.restoreOwner(whitespaceOwner))
      .rejects.toThrow(/restore payload/i);
    await expect(store.restoreOwner(null as unknown as TestExport))
      .rejects.toThrow(/restore payload/i);
    expect(await snapshot(store)).toEqual(before);
  });

  it('preflights malformed payloads and physical owner conflicts without mutating stored state', async () => {
    const store = createStore(kind);
    await store.restoreOwner(validPayload());
    const before = await snapshot(store);
    const malformed = validPayload();
    (malformed.commands[0] as { ownerUserId: string }).ownerUserId = FOREIGN_OWNER;

    await expect(store.preflightRestoreOwner(malformed))
      .rejects.toThrow(/restore record schema|owner mismatch/i);
    await expect(store.preflightRestoreOwner(validPayload()))
      .resolves.toBeUndefined();
    expect(await snapshot(store)).toEqual(before);
  });

  it('rejects an explicit expected-owner mismatch before preflight or restore writes', async () => {
    const store = createStore(kind);
    const before = await snapshot(store);

    await expect(store.preflightRestoreOwner(foreignPayload(), OWNER))
      .rejects.toThrow(/restore owner mismatch/i);
    await expect(store.restoreOwner(foreignPayload(), OWNER))
      .rejects.toThrow(/restore owner mismatch/i);

    expect(await snapshot(store)).toEqual(before);
    expect((await snapshot(store, FOREIGN_OWNER)).commands).toEqual([]);
  });

  it('deduplicates exact duplicate rows and never writes duplicate storage keys', async () => {
    const store = createStore(kind);
    const payload = validPayload();
    payload.projections.push(structuredClone(payload.projections[0]!));
    payload.commands.push(structuredClone(payload.commands[0]!));
    payload.audits.push(structuredClone(payload.audits[0]!));
    payload.quarantine.push(structuredClone(payload.quarantine[0]!));
    payload.conflictEvidence!.push(structuredClone(payload.conflictEvidence![0]!));

    await store.restoreOwner(payload);
    expect(await snapshot(store)).toEqual(validPayload());
  });

  it('allows a valid restore to replace the current owner slice', async () => {
    const store = createStore(kind);
    const current = validPayload();
    current.projections[0]!.value = { name: 'current' };
    current.commands[0]!.command = { type: 'current' };
    current.audits[0]!.operation = 'current';
    current.quarantine[0]!.raw = { current: true };
    current.conflictEvidence![0]!.evidence = { current: true };
    await store.restoreOwner(current);

    const restored = validPayload();
    await store.restoreOwner(restored);
    expect(await snapshot(store)).toEqual(restored);
  });

  it('rejects a conflicting cross-owner quarantine key without overwriting the other owner', async () => {
    const store = createStore(kind);
    const foreign = foreignPayload();
    foreign.quarantine = [{
      key: 'shared-quarantine-key',
      ownerUserId: FOREIGN_OWNER,
      reason: 'foreign-evidence',
      raw: { owner: FOREIGN_OWNER },
      quarantinedAt: TIMESTAMP,
      schemaVersion: 1,
    }];
    await store.restoreOwner(foreign);
    const before = await snapshot(store, FOREIGN_OWNER);

    const incoming = validPayload();
    incoming.quarantine = [{
      key: 'shared-quarantine-key',
      ownerUserId: null,
      reason: 'ownerless-evidence',
      raw: { owner: null },
      quarantinedAt: TIMESTAMP,
      schemaVersion: 1,
    }];
    await expect(store.restoreOwner(incoming)).rejects.toThrow(/restore key conflict/i);
    expect(await snapshot(store, FOREIGN_OWNER)).toEqual(before);
    expect((await snapshot(store)).quarantine).toEqual([]);
  });
});

it('does not create an IndexedDB database while preflighting an absent store', async () => {
  const indexedDb = new IDBFactory();
  const dbName = `restore-preflight-no-create-${crypto.randomUUID()}`;
  const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
  const open = vi.spyOn(indexedDb, 'open');

  await expect(store.preflightRestoreOwner(validPayload())).resolves.toBeUndefined();

  expect(open).not.toHaveBeenCalled();
  const databases = await indexedDb.databases?.();
  if (databases) expect(databases.some(database => database.name === dbName)).toBe(false);
});

it('fails closed without opening when IndexedDB database enumeration is unavailable', async () => {
  const open = vi.fn();
  const indexedDb = { open, databases: undefined } as unknown as IDBFactory;
  const store = new IndexedDbOfflineCommandStore({
    indexedDb,
    dbName: `restore-preflight-no-enumeration-${crypto.randomUUID()}`,
  });

  await expect(store.preflightRestoreOwner(validPayload()))
    .rejects.toThrow(/enumeration|databases|preflight/i);
  expect(open).not.toHaveBeenCalled();
});

it('fails closed without opening when IndexedDB database enumeration rejects', async () => {
  const open = vi.fn();
  const indexedDb = {
    open,
    databases: vi.fn(async () => { throw new Error('database enumeration denied'); }),
  } as unknown as IDBFactory;
  const store = new IndexedDbOfflineCommandStore({
    indexedDb,
    dbName: `restore-preflight-enumeration-error-${crypto.randomUUID()}`,
  });

  await expect(store.preflightRestoreOwner(validPayload()))
    .rejects.toThrow(/enumeration failed/i);
  expect(open).not.toHaveBeenCalled();
});

it('fails closed without upgrading an older IndexedDB version during preflight', async () => {
  const indexedDb = new IDBFactory();
  const dbName = `restore-preflight-old-version-${crypto.randomUUID()}`;
  const seeded = await openRawIndexedDb(indexedDb, dbName, 1);
  seeded.close();
  const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName, dbVersion: 2 });

  await expect(store.preflightRestoreOwner(validPayload()))
    .rejects.toThrow(/version|upgrade|preflight/i);

  const databases = await indexedDb.databases?.();
  expect(databases?.find(database => database.name === dbName)?.version).toBe(1);
  const rawDb = await openRawIndexedDb(indexedDb, dbName, 1);
  expect(rawDb.objectStoreNames.length).toBe(0);
  rawDb.close();
});

it('aborts an unexpected IndexedDB upgrade during preflight without creating the database', async () => {
  const realIndexedDb = new IDBFactory();
  const dbName = `restore-preflight-race-create-${crypto.randomUUID()}`;
  const open = vi.fn((name: string, version?: number) => realIndexedDb.open(name, version));
  const indexedDb = {
    open,
    databases: vi.fn(async () => [{ name: dbName, version: 2 }]),
  } as unknown as IDBFactory;
  const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName, dbVersion: 2 });

  await expect(store.preflightRestoreOwner(validPayload()))
    .rejects.toThrow(/refused database upgrade/i);

  expect(open).toHaveBeenCalledWith(dbName, 2);
  const databases = await realIndexedDb.databases?.();
  expect(databases?.some(database => database.name === dbName)).toBe(false);
});

it('fails closed without creating missing stores in an existing current-version database', async () => {
  const indexedDb = new IDBFactory();
  const dbName = `restore-preflight-missing-stores-${crypto.randomUUID()}`;
  const seeded = await openRawIndexedDb(indexedDb, dbName, 2);
  seeded.close();
  const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName, dbVersion: 2 });

  await expect(store.preflightRestoreOwner(validPayload()))
    .rejects.toThrow(/missing required stores/i);

  const rawDb = await openRawIndexedDb(indexedDb, dbName, 2);
  expect(rawDb.objectStoreNames.length).toBe(0);
  rawDb.close();
});

it('keeps preflight validation fixed while the payload mutates during database enumeration', async () => {
  const indexedDb = new IDBFactory();
  const dbName = `restore-preflight-mutation-${crypto.randomUUID()}`;
  const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
  await store.init();
  const rawDb = await openRawIndexedDb(indexedDb, dbName, OFFLINE_COMMAND_STORE_DB_VERSION);
  await new Promise<void>((resolve, reject) => {
    const transaction = rawDb.transaction(OFFLINE_COMMAND_STORE_NAMES.commands, 'readwrite');
    transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.commands).put({
      ...validPayload().commands[0]!,
      ownerUserId: FOREIGN_OWNER,
      operationId: 'foreign-op',
    });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  rawDb.close();
  const payload = validPayload();
  let resolveDatabases!: (databases: IDBDatabaseInfo[]) => void;
  const enumeration = vi.spyOn(indexedDb, 'databases').mockImplementationOnce(() => (
    new Promise(resolve => { resolveDatabases = resolve; })
  ));

  try {
    const pending = store.preflightRestoreOwner(payload, OWNER);
    payload.commands[0]!.ownerUserId = FOREIGN_OWNER;
    payload.commands[0]!.key = `${FOREIGN_OWNER}:command:op-1`;
    resolveDatabases([{ name: dbName, version: OFFLINE_COMMAND_STORE_DB_VERSION }]);

    await expect(pending).rejects.toThrow(/restore key conflict/i);
  } finally {
    enumeration.mockRestore();
  }
});

it('keeps restore validation fixed while the IndexedDB open await is in flight', async () => {
  const indexedDb = new IDBFactory();
  const dbName = `restore-open-mutation-${crypto.randomUUID()}`;
  const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
  const payload = validPayload();

  const pending = store.restoreOwner(payload, OWNER);
  payload.ownerUserId = FOREIGN_OWNER;
  payload.commands[0]!.ownerUserId = FOREIGN_OWNER;
  payload.commands[0]!.key = `${FOREIGN_OWNER}:command:op-1`;

  await expect(pending).resolves.toBeUndefined();
  expect(await snapshot(store, OWNER)).toEqual(validPayload());
  expect((await snapshot(store, FOREIGN_OWNER)).commands).toEqual([]);
});

it.each<[string, IDBObjectStoreParameters, RegExp]>([
  ['wrong keyPath', { keyPath: 'ownerUserId' }, /physical schema/i],
  ['unexpected autoIncrement', { keyPath: 'key', autoIncrement: true }, /physical schema/i],
])(
  'rejects %s before two command rows can collapse or be written',
  async (_label, commandsSchema, errorPattern) => {
    const indexedDb = new IDBFactory();
    const dbName = `restore-physical-schema-${crypto.randomUUID()}`;
    await seedRawDatabaseWithStores(indexedDb, dbName, commandsSchema);
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const payload = validPayloadWithTwoCommands();

    await expect(store.preflightRestoreOwner(payload, OWNER)).rejects.toThrow(errorPattern);
    await expect(store.restoreOwner(payload, OWNER)).rejects.toThrow(errorPattern);

    const rawDb = await openRawIndexedDb(indexedDb, dbName, OFFLINE_COMMAND_STORE_DB_VERSION);
    const transaction = rawDb.transaction(OFFLINE_COMMAND_STORE_NAMES.commands, 'readonly');
    const storeMetadata = transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.commands);
    const schema = { keyPath: storeMetadata.keyPath, autoIncrement: storeMetadata.autoIncrement };
    const count = await new Promise<number>((resolve, reject) => {
      const request = storeMetadata.count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    rawDb.close();

    expect(schema).toEqual({
      keyPath: commandsSchema.keyPath,
      autoIncrement: commandsSchema.autoIncrement === true,
    });
    expect(count).toBe(0);
  },
);

it('refuses to upgrade a database created in the restore-open microtask window', async () => {
  const realIndexedDb = new IDBFactory();
  const dbName = `restore-schema-drift-${crypto.randomUUID()}`;
  const indexedDb = {
    databases: vi.fn(async () => []),
    open: vi.fn((name: string, version?: number) => realIndexedDb.open(name, version)),
  } as unknown as IDBFactory;
  const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName, dbVersion: 2 });

  const pending = store.restoreOwner(validPayload(), OWNER);
  await new Promise<void>((resolve, reject) => {
    const request = realIndexedDb.open(dbName, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(OFFLINE_COMMAND_STORE_NAMES.commands, { keyPath: 'ownerUserId' });
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });

  await expect(pending).rejects.toThrow(/refused database upgrade/i);
  const databases = await realIndexedDb.databases();
  expect(databases.find(database => database.name === dbName)?.version).toBe(1);
  const rawDb = await openRawIndexedDb(realIndexedDb, dbName, 1);
  const transaction = rawDb.transaction(OFFLINE_COMMAND_STORE_NAMES.commands, 'readonly');
  expect(transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.commands).keyPath).toBe('ownerUserId');
  rawDb.close();
});

it('aborts queued writes on a synchronous put failure and preserves the original rows', async () => {
  const indexedDb = new IDBFactory();
  const store = new IndexedDbOfflineCommandStore({
    indexedDb,
    dbName: `restore-write-abort-${crypto.randomUUID()}`,
  });
  await store.restoreOwner(validPayload(), OWNER);
  const before = await snapshot(store, OWNER);
  const replacement = validPayloadWithTwoCommands();
  replacement.projections[0]!.value = { name: 'replacement' };
  replacement.commands[0]!.command = { type: 'replacement-1' };
  replacement.commands[1]!.command = { type: 'replacement-2' };
  const originalPut = IDBObjectStore.prototype.put;
  let putCalls = 0;
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
    putCalls += 1;
    if (putCalls === 2) throw new Error('injected second put failure');
    return originalPut.call(this, value, key);
  } as typeof IDBObjectStore.prototype.put;

  try {
    await expect(store.restoreOwner(replacement, OWNER)).rejects.toThrow(/injected second put failure/i);
  } finally {
    IDBObjectStore.prototype.put = originalPut;
  }
  await new Promise(resolve => setTimeout(resolve, 20));

  expect(putCalls).toBe(2);
  expect(await snapshot(store, OWNER)).toEqual(before);
});

function openRawIndexedDb(indexedDb: IDBFactory, dbName: string, version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDb.open(dbName, version);
    request.onupgradeneeded = () => undefined;
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function seedRawDatabaseWithStores(
  indexedDb: IDBFactory,
  dbName: string,
  commandsSchema: IDBObjectStoreParameters,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDb.open(dbName, OFFLINE_COMMAND_STORE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const storeName of Object.values(OFFLINE_COMMAND_STORE_NAMES)) {
        db.createObjectStore(storeName, storeName === OFFLINE_COMMAND_STORE_NAMES.commands
          ? commandsSchema
          : { keyPath: 'key' });
      }
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
}

const schemaCases: Array<[string, (payload: TestExport) => void]> = [
  ['projection key whitespace', payload => {
    payload.projections[0]!.key = '   ';
  }],
  ['projection owner whitespace', payload => {
    payload.projections[0]!.ownerUserId = '   ';
  }],
  ['projection schemaVersion', payload => {
    (payload.projections[0] as { schemaVersion: number }).schemaVersion = 2;
  }],
  ['command non-object payload', payload => {
    (payload.commands[0] as { command: unknown }).command = 'not-an-object';
  }],
  ['command invalid status', payload => {
    (payload.commands[0] as { status: string }).status = 'queued';
  }],
  ['audit invalid timestamp', payload => {
    payload.audits[0]!.localTimestamp = 'not-a-timestamp';
  }],
  ['quarantine missing raw evidence', payload => {
    delete (payload.quarantine[0] as { raw?: unknown }).raw;
  }],
  ['conflict evidence invalid timestamp', payload => {
    payload.conflictEvidence![0]!.capturedAt = 'not-a-timestamp';
  }],
];

describe.each(STORE_KINDS)('%s restore record schema', kind => {
  it.each(schemaCases)('rejects malformed record schema: %s', async (_name, mutate) => {
    const store = createStore(kind);
    await store.restoreOwner(validPayload());
    const before = await snapshot(store);
    const malformed = validPayload();
    mutate(malformed);

    await expect(store.restoreOwner(malformed))
      .rejects.toThrow(/restore record schema/i);
    expect(await snapshot(store)).toEqual(before);
  });
});

const keyMismatchCases: Array<[string, (payload: TestExport) => void]> = [
  ['projection key', payload => {
    payload.projections[0]!.key = `${OWNER}:projection:task:other`;
  }],
  ['command key', payload => {
    payload.commands[0]!.key = `${OWNER}:command:other`;
  }],
  ['audit key', payload => {
    payload.audits[0]!.key = `${OWNER}:audit:other`;
  }],
  ['conflict evidence key', payload => {
    payload.conflictEvidence![0]!.key = `${OWNER}:conflict:other`;
  }],
];

describe.each(STORE_KINDS)('%s restore key consistency', kind => {
  it.each(keyMismatchCases)('rejects a mismatched %s', async (_name, mutate) => {
    const store = createStore(kind);
    await store.restoreOwner(validPayload());
    const before = await snapshot(store);
    const malformed = validPayload();
    mutate(malformed);

    await expect(store.restoreOwner(malformed))
      .rejects.toThrow(/restore key mismatch/i);
    expect(await snapshot(store)).toEqual(before);
  });
});

const duplicateConflictCases: Array<[string, (payload: TestExport) => void]> = [
  ['projection', payload => {
    payload.projections.push({ ...payload.projections[0]!, value: { name: 'conflicting' } });
  }],
  ['command', payload => {
    payload.commands.push({ ...payload.commands[0]!, command: { type: 'conflicting' } });
  }],
  ['audit', payload => {
    payload.audits.push({ ...payload.audits[0]!, operation: 'conflicting' });
  }],
  ['quarantine', payload => {
    payload.quarantine.push({ ...payload.quarantine[0]!, raw: { conflicting: true } });
  }],
  ['conflict evidence', payload => {
    payload.conflictEvidence!.push({
      ...payload.conflictEvidence![0]!,
      evidence: { conflicting: true },
    });
  }],
];

describe.each(STORE_KINDS)('%s conflicting duplicate restore rows', kind => {
  it.each(duplicateConflictCases)('rejects conflicting duplicate %s rows without overwriting state', async (_name, mutate) => {
    const store = createStore(kind);
    await store.restoreOwner(validPayload());
    const before = await snapshot(store);
    const conflicting = validPayload();
    mutate(conflicting);

    await expect(store.restoreOwner(conflicting))
      .rejects.toThrow(/restore key conflict/i);
    expect(await snapshot(store)).toEqual(before);
  });
});
