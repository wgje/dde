import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import {
  IndexedDbOfflineCommandStore,
  LocalStorageOfflineCommandStore,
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

async function snapshot(store: OfflineCommandStore, owner = OWNER): Promise<TestExport> {
  return await store.exportOwner<TestCommand, TestProjection>(owner);
}

describe.each(STORE_KINDS)('%s restore validation', kind => {
  it('rejects malformed top-level payloads before writing', async () => {
    const store = createStore(kind);
    await store.restoreOwner(validPayload());
    const before = await snapshot(store);

    const missingCollection = { ...validPayload(), commands: null } as unknown as TestExport;
    await expect(store.restoreOwner(missingCollection))
      .rejects.toThrow(/restore payload/i);
    await expect(store.restoreOwner(null as unknown as TestExport))
      .rejects.toThrow(/restore payload/i);
    expect(await snapshot(store)).toEqual(before);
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


  it('validates owner and nested records through the shared pure entrypoint', () => {
    const payload = validPayload();
    expect(validateOfflineCommandStoreRestorePayload<TestCommand, TestProjection>(payload, OWNER))
      .toEqual(payload);
    expect(() => validateOfflineCommandStoreRestorePayload(payload, FOREIGN_OWNER))
      .toThrow(/owner mismatch/i);
    const malformed = validPayload();
    delete (malformed.quarantine[0] as { raw?: unknown }).raw;
    expect(() => validateOfflineCommandStoreRestorePayload(malformed, OWNER))
      .toThrow(/restore record schema/i);
  });

  it('preflights schema and stored conflicts without changing the owner slice', async () => {
    const store = createStore(kind);
    const foreignWithSharedKey = foreignPayload();
    foreignWithSharedKey.quarantine = [{
      key: 'shared-quarantine-key',
      ownerUserId: FOREIGN_OWNER,
      reason: 'foreign-sentinel',
      raw: { owner: FOREIGN_OWNER },
      quarantinedAt: TIMESTAMP,
      schemaVersion: 1,
    }];
    await store.restoreOwner(foreignWithSharedKey);
    const ownerBefore = await snapshot(store, OWNER);
    const foreignBefore = await snapshot(store, FOREIGN_OWNER);
    const incoming = validPayload();
    incoming.quarantine = [{
      key: 'shared-quarantine-key',
      ownerUserId: null,
      reason: 'ownerless-incoming',
      raw: { owner: null },
      quarantinedAt: TIMESTAMP,
      schemaVersion: 1,
    }];

    await expect(store.preflightRestoreOwner(incoming, OWNER)).rejects.toThrow(/restore key conflict/i);
    await expect(store.preflightRestoreOwner({ ...validPayload(), commands: null }, OWNER))
      .rejects.toThrow(/restore payload/i);
    expect(await snapshot(store, OWNER)).toEqual(ownerBefore);
    expect(await snapshot(store, FOREIGN_OWNER)).toEqual(foreignBefore);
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

const schemaCases: Array<[string, (payload: TestExport) => void]> = [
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