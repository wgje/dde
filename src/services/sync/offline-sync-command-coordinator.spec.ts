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
  it.each([
    ['delete', 'concurrent', 'restore'],
    ['delete', 'restore', 'concurrent'],
    ['concurrent', 'delete', 'restore'],
    ['concurrent', 'restore', 'delete'],
    ['restore', 'delete', 'concurrent'],
    ['restore', 'concurrent', 'delete'],
  ] as const)('restores pre-delete content for receipt order %s → %s → %s', async (...order) => {
    const indexedDb = new IDBFactory();
    const dbName = 'coordinator-lifecycle-delivery-order';
    const store = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const first = new OfflineSyncCommandCoordinator({ store });
    const original = createOfflineSyncCommand(createCommandInput({
      operationId: 'original', command: 'task.create', normalizedResultPatch: { content: 'before deletion' },
      logicalClock: { physicalMs: 100, logical: 0 },
    }));
    const removed = createOfflineSyncCommand(createCommandInput({
      operationId: 'delete', command: 'task.delete', normalizedResultPatch: {},
      logicalClock: { physicalMs: 200, logical: 0 },
    }));
    const edit = createOfflineSyncCommand(createCommandInput({
      operationId: 'concurrent', deviceId: 'device-offline', normalizedResultPatch: { content: 'offline edit' },
      logicalClock: { physicalMs: 250, logical: 0 },
    }));
    const restore = createOfflineSyncCommand(createCommandInput({
      operationId: 'restore', command: 'task.restore', normalizedResultPatch: {},
      logicalClock: { physicalMs: 300, logical: 0 },
    }));
    const tail = { delete: removed, concurrent: edit, restore };
    await first.commitEnvelope(original);
    await first.commitEnvelope(tail[order[0]]);

    const reopenedStore = new IndexedDbOfflineCommandStore({ indexedDb, dbName });
    const reopened = new OfflineSyncCommandCoordinator({ store: reopenedStore });
    await reopened.commitEnvelope(tail[order[1]]);
    await reopened.commitEnvelope(tail[order[2]]);
    const exported = await reopenedStore.exportOwner('owner-1');
    const restoredStore = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName });
    await restoredStore.restoreOwner(exported);
    expect(await restoredStore.exportOwner('owner-1')).toEqual(exported);

    expect(exported.commands.map(record => record.operationId).sort())
      .toEqual(['concurrent', 'delete', 'original', 'restore']);
    expect(exported.projections[0]?.value).toMatchObject({ fields: { content: 'before deletion' } });
    expect(exported.projections[0]?.tombstone).toBe(false);
    expect(exported.conflictEvidence).toContainEqual(expect.objectContaining({
      losingOperationId: 'concurrent', winningOperationId: 'delete',
      evidence: expect.objectContaining({
        losingCommand: expect.objectContaining({ operationId: edit.operationId, normalizedResultPatch: edit.normalizedResultPatch }),
        winningCommand: expect.objectContaining({ operationId: removed.operationId, normalizedResultPatch: removed.normalizedResultPatch }),
      }),
    }));
  });
  it('persists a new restore and explains why an incomplete local suffix was not replayed', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'incomplete-task-history' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const initial = createOfflineSyncCommand(createCommandInput({
      command: 'task.create', operationId: 'original', normalizedResultPatch: { content: 'known content' },
    }));
    await coordinator.commitEnvelope(initial);
    const [projection] = await store.listProjections<TestProjectionValue & {
      taskHistory: { creationId: string; operationIds: string[] };
    }>('owner-1');
    await store.putProjection({
      ...projection,
      value: { ...projection.value, taskHistory: { creationId: 'original', operationIds: ['original', 'missing'] } },
    });

    const result = await coordinator.commit({ command: createCommandInput({
      command: 'task.restore', operationId: 'restore', normalizedResultPatch: {},
      logicalClock: { physicalMs: 2_000, logical: 0 },
    }) });
    expect(result.reconcile.historyIncomplete).toBe(true);
    expect(result.reconcile.state.fields.content).toBe('known content');
    expect((await store.getCommand('owner-1', 'restore'))?.command).toEqual(result.command);
    expect(await store.getAudit('owner-1', 'restore')).toMatchObject({ conflictDecision: 'task-history-incomplete' });
    expect((await store.getProjection<typeof projection.value>('owner-1', projection.key))?.value.taskHistory.operationIds)
      .toEqual(['original', 'missing', 'restore']);
    await expect(store.updateReplayResult({
      ownerUserId: 'owner-1', operationId: 'restore', status: 'sent',
      expectedStatus: 'pending', requireLifecycleEligibility: true,
    })).resolves.toBeNull();
    expect(await store.getCommand('owner-1', 'restore')).toMatchObject({ status: 'pending' });
  });

  it('keeps a delayed lifecycle command auditable when it predates the local creation anchor', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'invalidated-task-history' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commit({ command: createCommandInput({
      command: 'task.create', operationId: 'creation', logicalClock: { physicalMs: 200, logical: 0 },
    }) });
    const delayed = await coordinator.commit({ command: createCommandInput({
      command: 'task.delete', operationId: 'delayed-delete', normalizedResultPatch: {},
      logicalClock: { physicalMs: 100, logical: 0 },
    }) });
    expect(delayed.reconcile.historyIncomplete).toBe(true);
    expect(await store.getAudit('owner-1', 'delayed-delete')).toMatchObject({ conflictDecision: 'older-field-write,task-history-incomplete' });
    await expect(store.updateReplayResult({ ownerUserId: 'owner-1', operationId: 'delayed-delete',
      status: 'sent', expectedStatus: 'pending', requireLifecycleEligibility: true })).resolves.toBeNull();
    expect(await store.getCommand('owner-1', 'delayed-delete')).toMatchObject({ status: 'pending' });
  });

  it('accepts forward edits from a verified remote field checkpoint while holding older deletes', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'remote-checkpoint-invalidation' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commit({ command: createCommandInput({
      command: 'task.create', operationId: 'creation', logicalClock: { physicalMs: 100, logical: 0 },
    }) });
    await pullAndApplyOfflineSyncProjections({ ownerUserId: 'owner-1', store,
      transport: { fetchProjections: async () => [{
        entity_type: 'task', entity_id: 'task-1', fields: { title: 'remote' },
        field_versions: { title: { physicalMs: 200, logical: 0, deviceId: 'remote', operationId: 'remote-title' } },
        updated_at: '2026-11-14T00:00:03.000Z',
      }] },
    });
    const edit = await coordinator.commit({ command: createCommandInput({
      command: 'task.update', operationId: 'local-edit', logicalClock: { physicalMs: 300, logical: 0 },
      normalizedResultPatch: { content: 'local edit' },
    }) });
    expect(edit.reconcile.state.fields).toEqual({ title: 'remote', content: 'local edit' });
    await expect(store.updateReplayResult({ ownerUserId: 'owner-1', operationId: 'local-edit',
      status: 'sent', expectedStatus: 'pending', requireLifecycleEligibility: true })).resolves.toMatchObject({ status: 'sent' });

    const olderDelete = await coordinator.commit({ command: createCommandInput({
      command: 'task.delete', operationId: 'older-delete', logicalClock: { physicalMs: 150, logical: 0 },
      normalizedResultPatch: {},
    }) });
    expect(olderDelete.reconcile.historyIncomplete).toBe(true);
    expect(olderDelete.reconcile.state.tombstone).toBeUndefined();
    expect(await store.getCommand('owner-1', 'older-delete')).toMatchObject({ status: 'pending' });
    await expect(store.updateReplayResult({ ownerUserId: 'owner-1', operationId: 'older-delete',
      status: 'sent', expectedStatus: 'pending', requireLifecycleEligibility: true })).resolves.toBeNull();
  });

  it('releases a remote lifecycle checkpoint without losing older local operations', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'remote-lifecycle-checkpoint' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commit({ command: createCommandInput({
      command: 'task.create', operationId: 'creation', logicalClock: { physicalMs: 100, logical: 0 },
    }) });
    await pullAndApplyOfflineSyncProjections({ ownerUserId: 'owner-1', store,
      transport: { fetchProjections: async () => [{
        entity_type: 'task', entity_id: 'task-1', fields: { content: 'offline' },
        field_versions: { content: { physicalMs: 100, logical: 0, deviceId: 'device-1', operationId: 'creation' } },
        tombstone: { physicalMs: 200, logical: 0, deviceId: 'remote-device', operationId: 'remote-delete' },
        updated_at: '2026-11-14T00:00:02.000Z',
      }] },
    });
    const [projection] = await store.listProjections<{
      fields: Record<string, unknown>;
      taskHistory?: { checkpoint?: { frontier?: { operationId?: string } } };
      taskHistoryUnverified?: boolean;
    }>('owner-1');
    expect(projection?.value.taskHistory?.checkpoint?.frontier?.operationId).toBe('remote-delete');
    expect(projection?.value.taskHistoryUnverified).toBeUndefined();

    const older = await coordinator.commit({ command: createCommandInput({
      command: 'task.restore', operationId: 'older-restore', logicalClock: { physicalMs: 150, logical: 0 },
      normalizedResultPatch: {},
    }) });
    expect(older.command.status).toBe('pending');
    expect(older.reconcile.state.taskReplayHolds).toContain('older-restore');
    await expect(store.updateReplayResult({ ownerUserId: 'owner-1', operationId: 'older-restore',
      status: 'sent', expectedStatus: 'pending', requireLifecycleEligibility: true })).resolves.toBeNull();

    const newer = await coordinator.commit({ command: createCommandInput({
      command: 'task.restore', operationId: 'newer-restore', logicalClock: { physicalMs: 300, logical: 0 },
      normalizedResultPatch: {},
    }) });
    expect(newer.reconcile.state.tombstone).toBeUndefined();
    await expect(store.updateReplayResult({ ownerUserId: 'owner-1', operationId: 'newer-restore',
      status: 'sent', expectedStatus: 'pending', requireLifecycleEligibility: true })).resolves.toMatchObject({ status: 'sent' });
  });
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
    expect(older.command.status).toBe('pending');
    expect(older.reconcile.state.fields.content).toBe('remote');
    expect(older.reconcile.state.taskReplayHolds).toContain('operation-1');
    await expect(store.updateReplayResult({ ownerUserId: 'owner-1', operationId: 'operation-1',
      status: 'sent', expectedStatus: 'pending', requireLifecycleEligibility: true })).resolves.toBeNull();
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
