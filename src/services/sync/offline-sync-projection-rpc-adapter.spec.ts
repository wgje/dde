import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbOfflineCommandStore } from './offline-command-store';
import { pullAndApplyOfflineSyncProjections } from './offline-sync-projection-rpc-adapter';

function version(physicalMs: number, operationId = 'op-' + physicalMs, deviceId = 'device-1') {
  return { physicalMs, logical: 0, deviceId, operationId };
}

describe('offline-sync-projection-rpc-adapter', () => {
  it('normalizes server row names and applies only valid projection records', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-adapter' });
    const result = await pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1',
      store,
      transport: {
        fetchProjections: async () => [
          {
            entity_type: 'task', entity_id: 'task-1', fields: { content: 'remote' },
            field_versions: { content: version(10, 'op-10') }, updated_at: '2026-11-14T00:00:10.000Z', version: 4,
          },
          { entity_type: 'task', entity_id: 'task-2', fields: null, field_versions: {}, updated_at: 'bad' },
        ],
      },
    });
    expect(result).toEqual({ applied: 1, skipped: 1 });
    expect((await store.exportOwner('owner-1')).quarantine).toEqual([expect.objectContaining({
      reason: 'offline-projection-rpc-invalid-row-shape',
      raw: { entity_type: 'task', entity_id: 'task-2', fields: null, field_versions: {}, updated_at: 'bad' },
    })]);
    await expect(store.getProjection('owner-1', 'owner-1:projection:task:task-1'))
      .resolves.toMatchObject({ value: { fields: { content: 'remote' } }, version: 4 });
  });

  it('preserves restore_version from the additive server projection shape', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-restore-version' });
    await pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1', store,
      transport: { fetchProjections: async () => [{
        user_id: 'owner-1', entity_type: 'task', entity_id: 'task-1', fields: { content: 'restored' },
        field_versions: { content: version(20, 'op-restored') }, tombstone: null,
        restore_version: { physicalMs: 20, logical: 0, deviceId: 'device-a', operationId: 'restore-1' },
        updated_at: '2026-11-14T00:00:20.000Z',
      }] },
    });
    await expect(store.getProjection('owner-1', 'owner-1:projection:task:task-1'))
      .resolves.toMatchObject({ value: { restoreVersion: { operationId: 'restore-1' } } });
  });

  it('does not regress a newer stored restore frontier from an older v2 readback', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-restore-frontier' });
    const key = 'owner-1:projection:task:task-1';
    await store.putProjection({
      key, ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'restored' },
        fieldVersions: { content: version(300, 'restore-300') },
        restoreVersion: version(300, 'restore-300'),
      },
      version: 2,
      updatedAt: '2026-11-14T00:00:03.000Z',
      tombstone: false,
    });

    await pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1', store,
      transport: { fetchProjections: async () => [{
        user_id: 'owner-1', entity_type: 'task', entity_id: 'task-1', fields: { title: 'remote-title' },
        field_versions: { title: version(100, 'remote-title', 'device-remote') }, tombstone: null,
        restore_version: version(200, 'restore-200', 'device-remote'),
        updated_at: '2026-11-14T00:00:04.000Z',
      }] },
    });

    await expect(store.getProjection('owner-1', key)).resolves.toMatchObject({
      value: {
        fields: { content: 'restored', title: 'remote-title' },
        restoreVersion: { operationId: 'restore-300' },
      },
    });
  });
  it('uses updated_at for consecutive SQL-shaped rows without a server version', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-versionless' });
    const responses = [
      [{
        entity_type: 'task', entity_id: 'task-1', fields: { content: 'first' },
        field_versions: { content: version(10, 'op-10') }, updated_at: '2026-11-14T00:00:10.000Z',
      }],
      [{
        entity_type: 'task', entity_id: 'task-1', fields: { content: 'second' },
        field_versions: { content: version(20, 'op-20') }, updated_at: '2026-11-14T00:00:20.000Z',
      }],
    ];
    const transport = { fetchProjections: async () => responses.shift() ?? [] };

    await expect(pullAndApplyOfflineSyncProjections({ ownerUserId: 'owner-1', store, transport }))
      .resolves.toEqual({ applied: 1, skipped: 0 });
    await expect(pullAndApplyOfflineSyncProjections({ ownerUserId: 'owner-1', store, transport }))
      .resolves.toEqual({ applied: 1, skipped: 0 });
    await expect(store.getProjection('owner-1', 'owner-1:projection:task:task-1'))
      .resolves.toMatchObject({ value: { fields: { content: 'second' } }, updatedAt: '2026-11-14T00:00:20.000Z' });
  });

  it('fails closed on a non-array transport response', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-invalid' });
    await expect(pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1', store,
      transport: { fetchProjections: async () => ({ data: [] }) },
    })).rejects.toThrow('offline-projection-rpc-invalid-response');
    const exported = await store.exportOwner('owner-1');
    expect(exported.projections).toEqual([]);
    expect(exported.quarantine).toEqual([expect.objectContaining({ raw: { data: [] } })]);
  });

  it('retains each malformed row independently even when entity identity is identical', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-evidence' });
    const rows = [
      { entity_type: 'task', entity_id: 'task-1', fields: null, evidence: 'first' },
      { entity_type: 'task', entity_id: 'task-1', fields: null, evidence: 'second' },
    ];
    await expect(pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1', store, transport: { fetchProjections: async () => rows },
    })).resolves.toEqual({ applied: 0, skipped: 2 });
    const exported = await store.exportOwner('owner-1');
    expect(exported.quarantine.map(row => row.raw)).toEqual(expect.arrayContaining(rows));
    expect(new Set(exported.quarantine.map(row => row.key)).size).toBe(2);
  });

  it('does not apply valid rows when rejected-row evidence cannot be persisted', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-quota' });
    vi.spyOn(store, 'quarantine').mockRejectedValue(new Error('quota'));
    const apply = vi.spyOn(store, 'updateProjection');
    await expect(pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1', store, transport: { fetchProjections: async () => [
        { entity_type: 'task', entity_id: 'task-1', fields: {}, field_versions: {}, updated_at: '2026-12-18T00:00:00Z' },
        { entity_type: 'task', entity_id: 'task-2', fields: null },
      ] },
    })).rejects.toThrow('quota');
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(['invalid', null, -1, 0.5])('retains an explicitly malformed version %j instead of treating it as legacy', async invalidVersion => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-malformed-version' });
    const raw = { entity_type: 'task', entity_id: 'task-1', fields: { content: 'evidence' },
      field_versions: { content: version(10) }, updated_at: '2026-12-18T00:00:00Z', version: invalidVersion };
    await expect(pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1', store, transport: { fetchProjections: async () => [raw] },
    })).resolves.toEqual({ applied: 0, skipped: 1 });
    const exported = await store.exportOwner('owner-1');
    expect(exported.projections).toEqual([]);
    expect(exported.quarantine).toEqual([expect.objectContaining({ raw })]);
  });

  it('does not retain foreign payloads as evidence under the current owner', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-foreign-evidence' });
    await pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1', store, transport: { fetchProjections: async () => [
        { owner_user_id: 'owner-2', fields: null, content: 'foreign bytes' },
      ] },
    });
    expect((await store.exportOwner('owner-1')).quarantine).toEqual([]);
  });

  it('stops remaining evidence writes and projection updates when owner changes during quarantine', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-owner-retired' });
    let current = true;
    const save = store.quarantine.bind(store);
    const capture = vi.spyOn(store, 'quarantine').mockImplementation(async row => {
      await save(row);
      current = false;
    });
    const apply = vi.spyOn(store, 'updateProjection');
    await expect(pullAndApplyOfflineSyncProjections({
      ownerUserId: 'owner-1', store, isCurrentOwner: () => current,
      transport: { fetchProjections: async () => [null, 42] },
    })).resolves.toEqual({ applied: 0, skipped: 0 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect((await store.exportOwner('owner-1')).quarantine).toHaveLength(1);
    expect((await store.exportOwner('owner-2')).quarantine).toEqual([]);
  });
});

it.each(['owner_user_id', 'ownerUserId', 'user_id', 'userId'])('does not relabel an explicitly foreign %s projection as the captured owner', async ownerField => {
  const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: `projection-foreign-${ownerField}` });
  await pullAndApplyOfflineSyncProjections({ ownerUserId: 'owner-a', store, transport: { fetchProjections: async () => [{
    [ownerField]: 'owner-b', entity_type: 'task', entity_id: 'foreign-task', fields: { content: 'foreign private bytes' },
    field_versions: {}, updated_at: '2026-12-06T00:00:00Z', version: 1,
  }] } });
  expect((await store.exportOwner('owner-a')).projections).toEqual([]);
});
it.each([null, '', 7, { userId: 'owner-a' }])('refuses malformed explicit owner binding %j instead of coercing or discarding it', async binding => {
  const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-malformed-owner' });
  await pullAndApplyOfflineSyncProjections({ ownerUserId: 'owner-a', store, transport: { fetchProjections: async () => [{
    owner_user_id: binding, entity_type: 'task', entity_id: 'foreign-task', fields: { content: 'must not publish' },
    field_versions: {}, updated_at: '2026-12-06T00:00:00Z', version: 1,
  }] } });
  expect((await store.exportOwner('owner-a')).projections).toEqual([]);
});

it('keeps explicit matching bindings compatible but rejects conflicting owner aliases', async () => {
  const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-mixed-owner-bindings' });
  await pullAndApplyOfflineSyncProjections({ ownerUserId: 'owner-a', store, transport: { fetchProjections: async () => [
    { owner_user_id: 'owner-a', userId: 'owner-a', entity_type: 'task', entity_id: 'own', fields: { content: 'own' }, field_versions: { content: version(10, 'op-own') }, updated_at: '2026-12-06T00:00:00Z' },
    { owner_user_id: 'owner-a', userId: 'owner-b', entity_type: 'task', entity_id: 'conflicting', fields: { content: 'foreign' }, field_versions: {}, updated_at: '2026-12-06T00:00:00Z' },
  ] } });
  expect((await store.exportOwner('owner-a')).projections.map(record => record.entityId)).toEqual(['own']);
});

it('preserves the stored restore frontier when a legacy server omits restore_version', async () => {
  const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-preserve-restore-version' });
  const key = 'owner-a:projection:task:task-1';
  await store.putProjection({
    key, ownerUserId: 'owner-a', entityType: 'task', entityId: 'task-1',
    value: { fields: {}, fieldVersions: {}, restoreVersion: version(2000, 'restore-2', 'device-a') },
    version: 1, updatedAt: '2026-12-06T00:00:00Z', tombstone: false,
  });
  await pullAndApplyOfflineSyncProjections({ ownerUserId: 'owner-a', store, transport: { fetchProjections: async () => [{
    entity_type: 'task', entity_id: 'task-1', fields: { content: 'newer field payload' }, field_versions: { content: version(3000, 'op-field-3') },
    updated_at: '2026-12-07T00:00:00Z',
  }] } });
  await expect(store.getProjection('owner-a', key)).resolves.toMatchObject({
    value: { restoreVersion: { operationId: 'restore-2' } },
  });
});
