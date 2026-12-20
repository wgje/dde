import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createOfflineSyncCommand } from './offline-sync-command-envelope';
import {
  IndexedDbOfflineCommandStore,
  LocalStorageOfflineCommandStore,
  type OfflineCommandStore,
} from './offline-command-store';
import { OfflineSyncCommandCoordinator } from './offline-sync-command-coordinator';
import { pullAndApplyOfflineSyncProjections } from './offline-sync-projection-rpc-adapter';

function createCommandInput(overrides: Partial<Parameters<typeof createOfflineSyncCommand>[0]> = {}) {
  return {
    ownerUserId: 'owner-1',
    installationId: 'installation-1',
    deviceId: 'device-1',
    entityType: 'task' as const,
    entityId: 'task-1',
    command: 'task.update' as const,
    intent: { fields: ['content'] },
    normalizedResultPatch: { content: 'offline' },
    operationId: 'operation-1',
    nowMs: 1_000,
    ...overrides,
  };
}

type TestProjectionValue = {
  fields: Record<string, unknown>;
  fieldVersions: Record<string, unknown>;
};

function createMemoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => [...values.keys()][index] ?? null,
    removeItem: key => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
}

function pauseFirstProjectionRead(store: OfflineCommandStore): {
  reached: Promise<void>;
  release: () => void;
} {
  const original = store.getProjection.bind(store) as OfflineCommandStore['getProjection'];
  let first = true;
  let signal!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => { signal = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  store.getProjection = async <TProjection>(ownerUserId: string, key: string) => {
    const projection = await original<TProjection>(ownerUserId, key);
    if (first) {
      first = false;
      signal();
      await paused;
    }
    return projection;
  };
  return { reached, release };
}

function writeRemoteTitleProjection(store: OfflineCommandStore, key: string): Promise<boolean> {
  return store.updateProjection<TestProjectionValue>('owner-1', key, () => ({
    key,
    ownerUserId: 'owner-1',
    entityType: 'task',
    entityId: 'task-1',
    value: {
      fields: { title: 'remote' },
      fieldVersions: {
        title: {
          logicalClock: { physicalMs: 2_000, logical: 0 },
          deviceId: 'device-remote',
          operationId: 'remote-edit',
        },
      },
    },
    version: 1,
    updatedAt: '2026-11-14T00:00:02.000Z',
    tombstone: false,
  }));
}

describe('offline-sync-command-coordinator', () => {
  it('commits projection, command and audit atomically without network I/O', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'coordinator-test-1',
    });
    const coordinator = new OfflineSyncCommandCoordinator({
      store,
      now: () => '2026-11-14T00:00:00.000Z',
    });

    const result = await coordinator.commit({ command: createCommandInput() });
    const exported = await store.exportOwner<unknown, { fields: Record<string, unknown> }>('owner-1');

    expect(result.reconcile.applied).toBe(true);
    expect(result.command.operationId).toBe('operation-1');
    expect(exported.projections[0]?.value.fields).toEqual({ content: 'offline' });
    expect(exported.commands[0]?.status).toBe('pending');
    expect(exported.audits[0]?.lastSyncTimeEffect).toBe('unchanged');
  });

  it('reconciles after an interleaved remote update instead of overwriting it in IndexedDB', async () => {
    const indexedDb = new IDBFactory();
    const dbName = 'coordinator-projection-cas-indexeddb';
    const store = new IndexedDbOfflineCommandStore({
      indexedDb,
      dbName,
      now: () => '2026-11-14T00:00:03.000Z',
    });
    const remoteStore = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const coordinator = new OfflineSyncCommandCoordinator({
      store,
      now: () => '2026-11-14T00:00:03.000Z',
    });
    const pause = pauseFirstProjectionRead(store);
    const key = 'owner-1:projection:task:task-1';

    const commit = coordinator.commit({ command: createCommandInput({
      logicalClock: { physicalMs: 3_000, logical: 0 },
      normalizedResultPatch: { content: 'offline' },
    }) });
    await pause.reached;
    await expect(writeRemoteTitleProjection(remoteStore, key)).resolves.toBe(true);
    pause.release();

    const result = await commit;
    const exported = await store.exportOwner<unknown, TestProjectionValue>('owner-1');
    expect(result).toMatchObject({
      persistence: 'written',
      command: { status: 'pending' },
      persistedProjectionVersion: 2,
      reconcile: {
        applied: true,
        state: { fields: { title: 'remote', content: 'offline' } },
        evidence: [],
      },
    });
    expect(exported.projections[0]).toMatchObject({
      version: 2,
      value: { fields: { title: 'remote', content: 'offline' } },
    });
    expect(exported.audits[0]).toMatchObject({ queueResult: 'pending' });
  });

  it('reconciles after an interleaved remote update instead of overwriting it in LocalStorage', async () => {
    const storage = createMemoryStorage();
    const dbName = 'coordinator-projection-cas-localstorage';
    const store = new LocalStorageOfflineCommandStore({ storage, dbName });
    const remoteStore = new LocalStorageOfflineCommandStore({ storage, dbName });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const pause = pauseFirstProjectionRead(store);
    const key = 'owner-1:projection:task:task-1';

    const commit = coordinator.commit({ command: createCommandInput({
      logicalClock: { physicalMs: 3_000, logical: 0 },
      normalizedResultPatch: { content: 'offline' },
    }) });
    await pause.reached;
    await expect(writeRemoteTitleProjection(remoteStore, key)).resolves.toBe(true);
    pause.release();

    const result = await commit;
    const exported = await store.exportOwner<unknown, TestProjectionValue>('owner-1');
    expect(result).toMatchObject({
      persistence: 'written',
      command: { status: 'pending' },
      persistedProjectionVersion: 2,
      reconcile: {
        applied: true,
        state: { fields: { title: 'remote', content: 'offline' } },
        evidence: [],
      },
    });
    expect(exported.projections[0]).toMatchObject({
      version: 2,
      value: { fields: { title: 'remote', content: 'offline' } },
    });
    expect(exported.audits[0]).toMatchObject({ queueResult: 'pending' });
  });

  it('compares SQL projection clocks when the next local mutation is captured', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'coordinator-sql-projection-clocks',
    });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const version = { physicalMs: 2_000, logical: 0, deviceId: 'device-remote', operationId: 'remote-edit' };
    await pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1',
      store,
      transport: { fetchProjections: async () => [{
        entity_type: 'task', entity_id: 'task-1', fields: { content: 'remote' },
        field_versions: { content: version }, tombstone: null,
        updated_at: '2026-11-14T00:00:02.000Z',
      }] },
    });

    const older = await coordinator.commit({ command: createCommandInput({
      logicalClock: { physicalMs: 1_000, logical: 0 },
    }) });
    expect(older.command.status).toBe('rejected');
    expect(older.reconcile.state.fields.content).toBe('remote');
    expect(older.reconcile.evidence).toMatchObject([{ winningOperationId: 'remote-edit' }]);
    const newer = await coordinator.commit({ command: createCommandInput({
      logicalClock: { physicalMs: 3_000, logical: 0 }, operationId: 'newer-edit',
    }) });
    expect(newer.reconcile.state.fields.content).toBe('offline');
    expect(await store.getAudit('owner-1', 'newer-edit')).toMatchObject({ queueResult: 'pending' });
  });

  it('restores a SQL-shaped tombstone using a strictly newer local command', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'coordinator-sql-projection-tombstone',
    });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const tombstone = { physicalMs: 2_000, logical: 0, deviceId: 'device-remote', operationId: 'remote-delete' };
    await pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1',
      store,
      transport: { fetchProjections: async () => [{
        entity_type: 'task', entity_id: 'task-1', fields: { content: 'before' },
        field_versions: {}, tombstone, updated_at: '2026-11-14T00:00:02.000Z',
      }] },
    });

    const older = await coordinator.commit({ command: createCommandInput({
      command: 'task.restore', logicalClock: { physicalMs: 1_000, logical: 0 },
    }) });
    expect(older.command.status).toBe('rejected');
    expect(older.reconcile.evidence).toMatchObject([{ reason: 'tombstone-wins', winningOperationId: 'remote-delete' }]);
    const newer = await coordinator.commit({ command: createCommandInput({
      command: 'task.restore', logicalClock: { physicalMs: 3_000, logical: 0 }, operationId: 'newer-restore',
    }) });
    expect(newer.reconcile.state.tombstone).toBeUndefined();
    expect(newer.reconcile.state.fields.content).toBe('offline');
    expect(await store.getAudit('owner-1', 'newer-restore')).toMatchObject({
      queueResult: 'pending', conflictDecision: 'restore-wins',
    });
  });

  it('rejects a delayed delete after pulling the restore version with no field clocks', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'coordinator-remote-restore' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1', store,
      transport: { fetchProjections: async () => [{
        entity_type: 'task', entity_id: 'task-1', fields: { content: 'restored' },
        field_versions: {}, tombstone: null, updated_at: '2026-11-14T00:00:03.000Z',
        restore_version: { physicalMs: 3_000, logical: 0, deviceId: 'device-remote', operationId: 'restore' },
      }] },
    });
    const result = await coordinator.commit({ command: createCommandInput({
      command: 'task.delete', normalizedResultPatch: {}, logicalClock: { physicalMs: 2_000, logical: 0 },
    }) });
    expect(result.command.status).toBe('rejected');
    expect(result.reconcile.state.tombstone).toBeUndefined();
    expect(result.reconcile.evidence).toMatchObject([{
      reason: 'restore-supersedes-command', winningOperationId: 'restore',
    }]);
  });

  it('preserves the previous projection and audit when stored clock evidence is malformed', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'coordinator-malformed-projection-clock',
    });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await store.putProjection({
      key: 'owner-1:projection:task:task-1',
      ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'keep-me' },
        fieldVersions: { content: { physicalMs: 2_000 } },
      },
      version: 1,
      updatedAt: '2026-11-14T00:00:02.000Z',
      tombstone: false,
    });
    const before = await store.exportOwner('owner-1');
    await expect(coordinator.commit({ command: createCommandInput() }))
      .rejects.toThrow('Invalid stored offline projection version');
    await expect(store.exportOwner('owner-1')).resolves.toEqual(before);
  });

  it.each(['pending', 'acked', 'rejected'] as const)('reports a persisted %s command without recapturing it', async status => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'coordinator-recapture-fence',
    });
    const coordinator = new OfflineSyncCommandCoordinator({
      store,
      now: () => '2026-11-14T00:00:00.000Z',
    });
    const command = createCommandInput({ operationId: 'operation-recapture' });
    await coordinator.commit({ command });
    if (status !== 'pending') {
      await store.updateReplayResult({ ownerUserId: 'owner-1', operationId: 'operation-recapture', status });
    }
    const before = await store.exportOwner('owner-1');

    const replay = await coordinator.commit({ command });
    expect(replay).toMatchObject({
      persistence: 'already-recorded',
      command: { status },
      reconcile: { applied: false, appliedFields: [], evidence: [] },
      persistedProjectionVersion: before.projections[0]?.version,
    });
    await expect(store.exportOwner('owner-1')).resolves.toEqual(before);
  });

  it('settles replay status and remote evidence atomically across command and audit rows', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'coordinator-replay-settle-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store, now: () => '2026-11-14T00:00:00.000Z' });
    await coordinator.commit({ command: createCommandInput({ operationId: 'operation-replay' }) });
    const settled = await store.updateReplayResult({
      ownerUserId: 'owner-1', operationId: 'operation-replay', status: 'acked',
      decision: 'applied', rawResponse: { status: 'applied', auditId: 'audit-1' },
      serverUpdatedAt: '2026-11-14T00:00:01.000Z', lastSyncTimeEffect: 'advanced',
    });
    expect(settled?.status).toBe('acked');
    expect((settled?.command as Record<string, unknown>)['status']).toBe('acked');
    expect((settled?.command as Record<string, unknown>)['decision']).toBe('applied');
    const audit = await store.getAudit('owner-1', 'operation-replay');
    expect(audit).toMatchObject({
      queueResult: 'acked', remoteDecision: 'applied', serverUpdatedAt: '2026-11-14T00:00:01.000Z',
      lastSyncTimeEffect: 'advanced', remoteResponse: { status: 'applied', auditId: 'audit-1' },
    });
  });

  it('persists complete losing and winning command evidence with the audit in the commit', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'coordinator-conflict-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const losing = await coordinator.commit({ command: createCommandInput({
      operationId: 'operation-losing',
      normalizedResultPatch: { content: 'losing-value' },
      logicalClock: { physicalMs: 10, logical: 0 },
    }) });
    const winning = await coordinator.commit({ command: createCommandInput({
      operationId: 'operation-winning',
      normalizedResultPatch: { content: 'winning-value' },
      logicalClock: { physicalMs: 20, logical: 0 },
    }) });
    const evidenceRecords = await store.listConflictEvidence('owner-1');
    const audit = await store.getAudit('owner-1', 'operation-winning');

    expect(winning.reconcile.evidence).toHaveLength(1);
    expect(evidenceRecords).toHaveLength(1);
    expect(evidenceRecords[0]?.evidence).toMatchObject({
      losingCommand: losing.command,
      winningCommand: winning.command,
      losingValue: 'losing-value',
      winningValue: 'winning-value',
    });
    expect(audit?.conflictEvidenceKeys).toEqual([evidenceRecords[0]?.key]);
  });

  it('persists a tombstone and records a blocked edit as rejected evidence', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'coordinator-test-2',
    });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commit({
      command: createCommandInput({
        command: 'task.delete',
        normalizedResultPatch: {},
        operationId: 'operation-delete',
        nowMs: 2_000,
      }),
      initialProjection: { content: 'before' },
    });

    const blocked = await coordinator.commit({
      command: createCommandInput({
        operationId: 'operation-edit',
        normalizedResultPatch: { content: 'blocked' },
        nowMs: 3_000,
      }),
    });
    const commands = await store.listCommands('owner-1');

    expect(blocked.reconcile.applied).toBe(false);
    expect(blocked.reconcile.evidence[0]?.reason).toBe('edit-blocked-by-tombstone');
    expect(blocked.command.status).toBe('rejected');
    expect(commands.find(item => item.operationId === 'operation-edit')?.command).toMatchObject({
      status: 'rejected', normalizedResultPatch: { content: 'blocked' },
    });
    expect(await store.getAudit('owner-1', 'operation-edit')).toMatchObject({
      queueResult: 'rejected', conflictDecision: 'edit-blocked-by-tombstone', lastSyncTimeEffect: 'unchanged',
    });
    expect(commands.find(item => item.operationId === 'operation-edit')?.status).toBe('rejected');
  });
});
