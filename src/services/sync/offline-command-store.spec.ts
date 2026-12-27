import { describe, expect, it, beforeEach, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import {
  IndexedDbOfflineCommandStore,
  LocalStorageOfflineCommandStore,
  createOfflineProjectionKey,
  type OfflineCommandStoreWrite,
} from './offline-command-store';

const write: OfflineCommandStoreWrite<{ type: string }, { name: string }> = {
  ownerUserId: 'user-1',
  projection: {
    ownerUserId: 'user-1', entityType: 'task', entityId: 'task-1', value: { name: 'offline' }, version: 1, updatedAt: '2026-11-13T00:00:00.000Z',
  },
  command: {
    ownerUserId: 'user-1', operationId: 'op-1', entityType: 'task', entityId: 'task-1', command: { type: 'updateTask' }, status: 'pending', createdAt: '2026-11-13T00:00:00.000Z', updatedAt: '2026-11-13T00:00:00.000Z',
  },
  audit: {
    ownerUserId: 'user-1', operationId: 'op-1', entityType: 'task', entityId: 'task-1', operation: 'updateTask', localTimestamp: '2026-11-13T00:00:00.000Z',
  },
};

describe('offline command stores', () => {
  let indexedDb: IDBFactory;
  beforeEach(() => { indexedDb = new IDBFactory(); });

  it.each(['indexeddb', 'local-storage'] as const)('looks up the exact owner and operation in %s', async backend => {
    const store = backend === 'indexeddb'
      ? new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'exact-command-identity' })
      : new LocalStorageOfflineCommandStore({ storage: localStorage, dbName: 'exact-command-identity' });
    await store.commitLocalChange(write);
    await expect(store.getCommand('user-1', 'op-1')).resolves.toMatchObject({ entityId: 'task-1', status: 'pending' });
    await expect(store.getCommand('user-2', 'op-1')).resolves.toBeNull();
    await expect(store.getCommand('user-1', 'different-operation')).resolves.toBeNull();
  });

  it('commits projection, command and audit in one transaction', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: `test-${Math.random()}` });
    await store.commitLocalChange(write);
    const projection = await store.getProjection('user-1', createOfflineProjectionKey('user-1', 'task', 'task-1'));
    expect(projection?.value).toEqual({ name: 'offline' });
    await expect(store.listCommands('user-1')).resolves.toHaveLength(1);
    await expect(store.getAudit('user-1', 'op-1')).resolves.toMatchObject({ operation: 'updateTask' });
  });

  it('enforces owner fences for reads and atomic writes', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: `test-${Math.random()}` });
    await store.commitLocalChange(write);

    await expect(store.getProjection('user-2', createOfflineProjectionKey('user-1', 'task', 'task-1'))).resolves.toBeNull();
    await expect(store.commitLocalChange({
      ...write,
      projection: { ...write.projection, ownerUserId: 'user-2' },
    })).rejects.toThrow('owner mismatch');
  });

  it('exports only owner-scoped records and quarantines unknown data', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: `test-${Math.random()}`, idFactory: () => 'q-1' });
    await store.commitLocalChange(write);
    await store.quarantine({ ownerUserId: 'user-1', reason: 'unknown-schema', raw: { x: 1 }, quarantinedAt: '2026-11-13T00:00:00.000Z' });
    const exported = await store.exportOwner('user-1');
    expect(exported.schemaVersion).toBe(1);
    expect(exported.projections).toHaveLength(1);
    expect(exported.quarantine[0]?.reason).toBe('unknown-schema');
  });

  it('restores an owner export atomically without touching another owner', async () => {
    const indexedDb = new IDBFactory();
    const source = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'restore-test' });
    await source.commitLocalChange(write);
    const exported = await source.exportOwner<{ type: string }, { name: string }>('user-1');

    const target = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'restore-target-test' });
    await target.restoreOwner(exported);
    const restored = await target.exportOwner<{ type: string }, { name: string }>('user-1');

    expect(restored.projections).toHaveLength(1);
    expect(restored.commands[0]?.operationId).toBe('op-1');
    await expect(target.restoreOwner({ ...exported, ownerUserId: 'user-2' })).rejects.toThrow('owner mismatch');
  });

  it('commits, lists, exports, and restores full conflict evidence with the owner data', async () => {
    const indexedDb = new IDBFactory();
    const source = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'conflict-evidence-store' });
    const evidence = {
      reason: 'older-field-write',
      losingOperationId: 'op-loser',
      winningOperationId: 'op-winner',
      losingCommand: { command: 'task.update', intent: { source: 'device-a' }, normalizedResultPatch: { content: 'lost' } },
      winningCommand: { command: 'task.update', intent: { source: 'device-b' }, normalizedResultPatch: { content: 'won' } },
      losingValue: 'lost',
      winningValue: 'won',
    };
    await source.commitLocalChange({
      ...write,
      conflictEvidence: [{
        ownerUserId: 'user-1', conflictId: 'conflict-1', entityType: 'task', entityId: 'task-1',
        losingOperationId: 'op-loser', winningOperationId: 'op-winner', evidence,
        capturedAt: '2026-11-14T00:00:00.000Z',
      }],
    });

    const records = await source.listConflictEvidence('user-1');
    expect(records).toHaveLength(1);
    expect(records[0]?.evidence).toEqual(evidence);
    const exported = await source.exportOwner('user-1');
    const target = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'conflict-evidence-restore' });
    await target.restoreOwner(exported);
    await expect(target.listConflictEvidence('user-1')).resolves.toEqual(exported.conflictEvidence);
    await expect(source.commitLocalChange({
      ...write,
      conflictEvidence: [{
        ownerUserId: 'user-2', conflictId: 'conflict-2', entityType: 'task', entityId: 'task-1',
        losingOperationId: 'op-loser', winningOperationId: 'op-winner', evidence,
        capturedAt: '2026-11-14T00:00:00.000Z',
      }],
    })).rejects.toThrow('owner mismatch');
  });

  it('upgrades a v1 database by adding the conflict evidence store without deleting old records', async () => {
    const indexedDb = new IDBFactory();
    const dbName = 'conflict-evidence-v1-upgrade';
    const oldDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDb.open(dbName, 1);
      request.onupgradeneeded = () => {
        for (const name of ['projections', 'commands', 'audits', 'quarantine']) {
          request.result.createObjectStore(name, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const oldTx = oldDb.transaction('projections', 'readwrite');
    oldTx.objectStore('projections').put({
      key: createOfflineProjectionKey('user-1', 'task', 'task-1'), ownerUserId: 'user-1',
      entityType: 'task', entityId: 'task-1', value: { name: 'legacy' }, version: 1,
      updatedAt: '2026-11-13T00:00:00.000Z', schemaVersion: 1,
    });
    await new Promise<void>((resolve, reject) => {
      oldTx.oncomplete = () => resolve();
      oldTx.onerror = () => reject(oldTx.error);
    });
    oldDb.close();

    const upgraded = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    await upgraded.init();
    await expect(upgraded.getProjection('user-1', createOfflineProjectionKey('user-1', 'task', 'task-1')))
      .resolves.toMatchObject({ value: { name: 'legacy' } });
    await expect(upgraded.listConflictEvidence('user-1')).resolves.toEqual([]);
  });

  it('upgrades an existing v1 IndexedDB database without losing legacy rows', async () => {
    const indexedDb = new IDBFactory();
    const dbName = 'offline-command-store-v1-upgrade';
    const legacyDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDb.open(dbName, 1);
      request.onupgradeneeded = () => {
        for (const name of ['projections', 'commands', 'audits', 'quarantine']) {
          request.result.createObjectStore(name, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const legacyTransaction = legacyDb.transaction('projections', 'readwrite');
    legacyTransaction.objectStore('projections').put({
      key: createOfflineProjectionKey('user-1', 'task', 'task-1'),
      ownerUserId: 'user-1', entityType: 'task', entityId: 'task-1', value: { name: 'legacy' },
      version: 1, updatedAt: '2026-11-13T00:00:00.000Z', schemaVersion: 1,
    });
    await new Promise<void>((resolve, reject) => {
      legacyTransaction.oncomplete = () => resolve();
      legacyTransaction.onerror = () => reject(legacyTransaction.error);
    });
    legacyDb.close();

    const upgraded = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    await upgraded.init();
    await expect(upgraded.getProjection('user-1', createOfflineProjectionKey('user-1', 'task', 'task-1')))
      .resolves.toMatchObject({ value: { name: 'legacy' } });
    await expect(upgraded.listConflictEvidence('user-1')).resolves.toEqual([]);
  });

  it('preserves ownerless quarantine diagnostics in every owner export without exposing business records', async () => {
    const indexedDb = new IDBFactory();
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'ownerless-quarantine-test' });
    await store.commitLocalChange(write);
    await store.quarantine({ ownerUserId: null, reason: 'unknown-command', raw: { command: 'future.v2' }, quarantinedAt: '2026-11-14T00:00:00.000Z' });

    const userExport = await store.exportOwner('user-1');
    const otherExport = await store.exportOwner('user-2');
    expect(userExport.projections).toHaveLength(1);
    expect(userExport.commands).toHaveLength(1);
    expect(userExport.quarantine).toEqual([expect.objectContaining({ ownerUserId: null, reason: 'unknown-command' })]);
    expect(otherExport.projections).toHaveLength(0);
    expect(otherExport.commands).toHaveLength(0);
    expect(otherExport.quarantine).toEqual([expect.objectContaining({ ownerUserId: null, reason: 'unknown-command' })]);

    const restored = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'ownerless-quarantine-restore-test' });
    await restored.restoreOwner(userExport);
    await expect(restored.exportOwner('user-1')).resolves.toMatchObject({ projections: [{ ownerUserId: 'user-1' }], commands: [{ ownerUserId: 'user-1' }], quarantine: [expect.objectContaining({ ownerUserId: null })] });
    await restored.restoreOwner(userExport);
    const repeated = await restored.exportOwner('user-1');
    expect(repeated.quarantine).toHaveLength(1);
    expect(repeated.quarantine[0]).toMatchObject({ ownerUserId: null, reason: 'unknown-command' });
  });

  it('writes an owner-scoped remote projection without creating a local command', async () => {
    const indexedDb = new IDBFactory();
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'remote-projection-write' });
    await store.putProjection({
      key: 'user-1:projection:task:task-1', ownerUserId: 'user-1', entityType: 'task', entityId: 'task-1',
      value: { content: 'remote' }, version: 3, updatedAt: '2026-11-14T00:00:00.000Z',
    });
    await expect(store.getProjection('user-1', 'user-1:projection:task:task-1')).resolves.toMatchObject({ value: { content: 'remote' }, version: 3 });
    await expect(store.listCommands('user-1')).resolves.toEqual([]);
    await expect(store.putProjection({
      key: 'user-2:projection:task:task-1', ownerUserId: 'user-1', entityType: 'task', entityId: 'task-1',
      value: {}, version: 1, updatedAt: '2026-11-14T00:00:00.000Z',
    })).rejects.toThrow('owner mismatch');
  });

  it('rejects LocalStorage owner mismatch before writing any business record', async () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0 } as unknown as Storage;
    const store = new LocalStorageOfflineCommandStore({ storage });
    await store.commitLocalChange(write);
    const before = values.get('nanoflow-offline-command-store:local-storage') ?? '';
    await expect(store.commitLocalChange({ ...write, projection: { ...write.projection, ownerUserId: 'user-2' } })).rejects.toThrow('owner mismatch');
    expect(values.get('nanoflow-offline-command-store:local-storage')).toBe(before);
    await expect(store.listCommands('user-1')).resolves.toHaveLength(1);
  });

  it('does not capture ambient Web Locks for an injected storage, but honors explicit locks', async () => {
    const ambientRequest = vi.fn(async (
      _name: string,
      _options: { mode?: string },
      callback: () => Promise<unknown>,
    ) => callback());
    const navigatorWithLocks = navigator as Navigator & { locks?: unknown };
    const hadOwnLocks = Object.prototype.hasOwnProperty.call(navigatorWithLocks, 'locks');
    const previousLocks = Object.getOwnPropertyDescriptor(navigatorWithLocks, 'locks');
    Object.defineProperty(navigatorWithLocks, 'locks', { configurable: true, value: { request: ambientRequest } });
    try {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); },
        removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0,
      } as unknown as Storage;
      const injected = new LocalStorageOfflineCommandStore({ storage });
      await injected.commitLocalChange(write);
      expect(ambientRequest).not.toHaveBeenCalled();

      const explicitRequest = vi.fn(async (
        _name: string,
        _options: { mode?: string },
        callback: () => Promise<unknown>,
      ) => callback());
      const explicit = new LocalStorageOfflineCommandStore({
        storage, locks: { request: explicitRequest } as unknown as LockManager,
      });
      await explicit.commitLocalChange(write);
      expect(explicitRequest).toHaveBeenCalledTimes(1);
    } finally {
      if (hadOwnLocks && previousLocks) Object.defineProperty(navigatorWithLocks, 'locks', previousLocks);
      else Reflect.deleteProperty(navigatorWithLocks, 'locks');
    }
  });

  it('fences a stale projection preimage without writing command or audit in IndexedDB', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'projection-cas-indexeddb' });
    await store.putProjection({
      key: 'user-1:projection:task:task-1', ownerUserId: 'user-1', entityType: 'task', entityId: 'task-1',
      value: { name: 'remote' }, version: 2, updatedAt: '2026-11-14T00:00:02.000Z',
    });
    const before = await store.exportOwner('user-1');

    await expect(store.commitLocalChange({ ...write, expectedProjection: null })).resolves.toEqual({
      kind: 'projection-changed', projection: before.projections[0],
    });
    await expect(store.exportOwner('user-1')).resolves.toEqual(before);
  });

  it('fences a stale projection preimage without writing command or audit in LocalStorage', async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0,
    } as unknown as Storage;
    const store = new LocalStorageOfflineCommandStore({ storage });
    await store.putProjection({
      key: 'user-1:projection:task:task-1', ownerUserId: 'user-1', entityType: 'task', entityId: 'task-1',
      value: { name: 'remote' }, version: 2, updatedAt: '2026-11-14T00:00:02.000Z',
    });
    const before = await store.exportOwner('user-1');

    await expect(store.commitLocalChange({ ...write, expectedProjection: null })).resolves.toEqual({
      kind: 'projection-changed', projection: before.projections[0],
    });
    await expect(store.exportOwner('user-1')).resolves.toEqual(before);
  });

  it('accepts duplicate idempotent writes and rejects conflicting operation collisions', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'idempotent-' + Math.random() });
    await store.commitLocalChange(write);
    await expect(store.commitLocalChange(write)).resolves.toMatchObject({ kind: 'already-recorded' });
    await expect(store.commitLocalChange({ ...write, command: { ...write.command, command: { type: 'different' } } })).rejects.toThrow('operationId collision');
  });

  it('fences a terminal command from recapture in IndexedDB', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'terminal-recapture-indexeddb' });
    await store.commitLocalChange(write);
    await store.updateReplayResult({
      ownerUserId: 'user-1', operationId: 'op-1', status: 'rejected', decision: 'domain-rejected',
    });
    const before = await store.exportOwner('user-1');

    await expect(store.commitLocalChange(write)).resolves.toMatchObject({
      kind: 'already-recorded', command: before.commands[0], projection: before.projections[0],
    });
    await expect(store.exportOwner('user-1')).resolves.toEqual(before);
  });

  it('fences a terminal command from recapture in LocalStorage', async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0,
    } as unknown as Storage;
    const store = new LocalStorageOfflineCommandStore({ storage });
    await store.commitLocalChange(write);
    await store.updateReplayResult({
      ownerUserId: 'user-1', operationId: 'op-1', status: 'rejected', decision: 'domain-rejected',
    });
    const before = await store.exportOwner('user-1');

    await expect(store.commitLocalChange(write)).resolves.toMatchObject({
      kind: 'already-recorded', command: before.commands[0], projection: before.projections[0],
    });
    await expect(store.exportOwner('user-1')).resolves.toEqual(before);
  });

  it('rejects concurrent operation collisions across connections without overwriting committed evidence', async () => {
    const dbName = 'concurrent-command-collision';
    const first = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const second = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    await Promise.all([first.init(), second.init()]);
    const conflictingWrite: OfflineCommandStoreWrite<{ type: string }, { name: string }> = {
      ...write,
      projection: { ...write.projection, value: { name: 'overwritten' }, version: 2 },
      command: { ...write.command, command: { type: 'different' } },
      audit: { ...write.audit, operation: 'different', localTimestamp: '2026-11-14T00:00:00.000Z' },
      conflictEvidence: [{
        ownerUserId: 'user-1', conflictId: 'rejected-conflict', entityType: 'task', entityId: 'task-1',
        losingOperationId: 'op-1', winningOperationId: 'op-other', evidence: { rejected: true },
        capturedAt: '2026-11-14T00:00:00.000Z',
      }],
    };

    const outcomes = await Promise.allSettled([
      first.commitLocalChange(write),
      second.commitLocalChange(conflictingWrite),
    ]);

    expect(outcomes[0]).toEqual({ status: 'fulfilled', value: { kind: 'written' } });
    expect(outcomes[1]).toEqual({ status: 'rejected', reason: expect.objectContaining({ message: 'Offline command operationId collision' }) });
    const exported = await second.exportOwner('user-1');
    expect(exported.projections).toEqual([expect.objectContaining({ value: { name: 'offline' }, version: 1 })]);
    expect(exported.commands).toEqual([expect.objectContaining({ command: write.command.command })]);
    expect(exported.audits).toEqual([expect.objectContaining({ operation: 'updateTask', localTimestamp: write.audit.localTimestamp })]);
    expect(exported.conflictEvidence).toEqual([]);
  });

  it('rolls back every record if a later write fails after the identity check', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'atomic-command-write-failure' });
    await store.commitLocalChange(write);
    const before = await store.exportOwner('user-1');

    await expect(store.commitLocalChange({
      ...write,
      projection: { ...write.projection, value: { name: 'must roll back' }, version: 2 },
      command: { ...write.command, operationId: 'op-2', command: { type: 'updateTask', uncloneable: () => undefined } },
      audit: { ...write.audit, operationId: 'op-2' },
    })).rejects.toThrow();

    await expect(store.exportOwner('user-1')).resolves.toEqual(before);
  });

  it('accepts concurrent identical commands across connections as idempotent writes', async () => {
    const dbName = 'concurrent-idempotent-command';
    const first = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const second = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    await Promise.all([first.init(), second.init()]);

    await expect(Promise.all([
      first.commitLocalChange(write),
      second.commitLocalChange(write),
    ])).resolves.toEqual([{ kind: 'written' }, expect.objectContaining({ kind: 'already-recorded' })]);

    const exported = await first.exportOwner('user-1');
    expect(exported.projections).toHaveLength(1);
    expect(exported.commands).toHaveLength(1);
    expect(exported.audits).toHaveLength(1);
  });

  it('commits rejected replay status, audit, and quarantine evidence atomically with expected-status fencing', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'replay-atomic-quarantine' });
    await store.commitLocalChange(write);
    const evidence = {
      reason: 'remote-replay-not-applied:domain-rejected',
      raw: { command: write.command.command, replay: { success: false } },
      quarantinedAt: '2026-11-14T00:00:01.000Z',
      key: 'user-1:quarantine:replay:op-1',
    };

    await expect(store.updateReplayResult({
      ownerUserId: 'user-1', operationId: 'op-1', status: 'rejected', expectedStatus: 'pending',
      decision: 'domain-rejected', rawResponse: { applied: false }, quarantineEvidence: evidence,
    })).resolves.toMatchObject({ status: 'rejected' });
    const exported = await store.exportOwner('user-1');
    expect(exported.commands[0]).toMatchObject({ status: 'rejected' });
    expect(exported.audits[0]).toMatchObject({ queueResult: 'rejected', remoteDecision: 'domain-rejected' });
    expect(exported.quarantine).toEqual([expect.objectContaining(evidence)]);

    await expect(store.updateReplayResult({
      ownerUserId: 'user-1', operationId: 'op-1', status: 'rejected', expectedStatus: 'pending',
      quarantineEvidence: { ...evidence, key: 'user-1:quarantine:replay:op-1-stale' },
    })).resolves.toBeNull();
    await expect(store.updateReplayResult({
      ownerUserId: 'user-2', operationId: 'op-1', status: 'rejected', expectedStatus: 'pending',
      quarantineEvidence: { ...evidence, key: 'user-2:quarantine:replay:op-1' },
    })).resolves.toBeNull();
    const after = await store.exportOwner('user-1');
    expect(after.commands[0]).toMatchObject({ status: 'rejected' });
    expect(after.quarantine).toHaveLength(1);
  });

  it('rolls back replay status and audit when quarantine evidence cannot be committed', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName: 'replay-atomic-quarantine-failure' });
    await store.commitLocalChange(write);
    const before = await store.exportOwner('user-1');

    await expect(store.updateReplayResult({
      ownerUserId: 'user-1', operationId: 'op-1', status: 'rejected', expectedStatus: 'pending',
      decision: 'domain-rejected',
      quarantineEvidence: {
        reason: 'remote-replay-not-applied:domain-rejected',
        raw: { uncloneable: () => undefined },
        quarantinedAt: '2026-11-14T00:00:01.000Z',
        key: 'user-1:quarantine:replay:op-1',
      },
    })).rejects.toThrow();

    await expect(store.exportOwner('user-1')).resolves.toEqual(before);
  });

  it('commits replay status and quarantine evidence in one LocalStorage envelope and fences stale status', async () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0 } as unknown as Storage;
    const store = new LocalStorageOfflineCommandStore({ storage });
    await store.commitLocalChange(write);
    const evidence = {
      reason: 'remote-replay-not-applied:domain-rejected',
      raw: { command: write.command.command, replay: { success: false } },
      quarantinedAt: '2026-11-14T00:00:01.000Z',
      key: 'user-1:quarantine:replay:op-1',
    };

    await expect(store.updateReplayResult({
      ownerUserId: 'user-1', operationId: 'op-1', status: 'rejected', expectedStatus: 'pending',
      decision: 'domain-rejected', rawResponse: { applied: false }, quarantineEvidence: evidence,
    })).resolves.toMatchObject({ status: 'rejected' });
    const exported = await store.exportOwner('user-1');
    expect(exported.commands[0]).toMatchObject({ status: 'rejected' });
    expect(exported.audits[0]).toMatchObject({ queueResult: 'rejected', remoteDecision: 'domain-rejected' });
    expect(exported.quarantine).toEqual([expect.objectContaining(evidence)]);

    const before = values.get('nanoflow-offline-command-store:local-storage') ?? '';
    await expect(store.updateReplayResult({
      ownerUserId: 'user-1', operationId: 'op-1', status: 'rejected', expectedStatus: 'pending',
      quarantineEvidence: { ...evidence, key: 'user-1:quarantine:replay:op-1-stale' },
    })).resolves.toBeNull();
    expect(values.get('nanoflow-offline-command-store:local-storage')).toBe(before);
    expect((await store.exportOwner('user-1')).quarantine).toHaveLength(1);
  });

  it('keeps LocalStorage replay status pending when the envelope write fails', async () => {
    const values = new Map<string, string>();
    let failWrites = false;
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (failWrites) throw new Error('storage write failed');
        values.set(key, value);
      },
      removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0,
    } as unknown as Storage;
    const store = new LocalStorageOfflineCommandStore({ storage });
    await store.commitLocalChange(write);
    const before = values.get('nanoflow-offline-command-store:local-storage') ?? '';

    failWrites = true;
    await expect(store.updateReplayResult({
      ownerUserId: 'user-1', operationId: 'op-1', status: 'rejected', expectedStatus: 'pending',
      quarantineEvidence: {
        reason: 'remote-replay-not-applied:domain-rejected',
        raw: { command: write.command.command },
        quarantinedAt: '2026-11-14T00:00:01.000Z',
        key: 'user-1:quarantine:replay:op-1',
      },
    })).rejects.toThrow('storage write failed');
    failWrites = false;

    expect(values.get('nanoflow-offline-command-store:local-storage')).toBe(before);
    const exported = await store.exportOwner('user-1');
    expect(exported.commands[0]).toMatchObject({ status: 'pending' });
    expect(exported.quarantine).toEqual([]);
  });

  it('supports localStorage fallback with a versioned envelope', async () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0 } as unknown as Storage;
    const store = new LocalStorageOfflineCommandStore({ storage });
    await store.commitLocalChange(write);
    await expect(store.listCommands('user-1')).resolves.toHaveLength(1);
    expect(JSON.parse(values.values().next().value ?? '{}').schemaVersion).toBe(1);
  });

  it('keeps ownerless quarantine idempotent across repeated LocalStorage restores', async () => {
    const makeStorage = () => {
      const values = new Map<string, string>();
      return { values, storage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0 } as unknown as Storage };
    };
    const sourceStorage = makeStorage();
    const source = new LocalStorageOfflineCommandStore({ storage: sourceStorage.storage });
    await source.commitLocalChange(write);
    await source.quarantine({ ownerUserId: null, reason: 'unknown-command', raw: { command: 'future.v2' }, quarantinedAt: '2026-11-14T00:00:00.000Z' });
    const payload = await source.exportOwner('user-1');

    const target = new LocalStorageOfflineCommandStore({ storage: makeStorage().storage });
    await target.restoreOwner(payload);
    await target.restoreOwner(payload);
    const restored = await target.exportOwner('user-1');
    expect(restored.quarantine).toHaveLength(1);
    expect(restored.quarantine[0]).toMatchObject({ ownerUserId: null, reason: 'unknown-command' });
  });
});
