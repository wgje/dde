import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbOfflineCommandStore } from './offline-command-store';
import { pullAndApplyOfflineSyncProjections } from './offline-sync-projection-rpc-adapter';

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
            field_versions: { content: { physicalMs: 10 } }, updated_at: '2026-11-14T00:00:10.000Z', version: 4,
          },
          { entity_type: 'task', entity_id: 'task-2', fields: null, field_versions: {}, updated_at: 'bad' },
        ],
      },
    });
    expect(result).toEqual({ applied: 1, skipped: 0 });
    await expect(store.getProjection('owner-1', 'owner-1:projection:task:task-1'))
      .resolves.toMatchObject({ value: { fields: { content: 'remote' } }, version: 4 });
  });

  it('uses updated_at for consecutive SQL-shaped rows without a server version', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-rpc-versionless' });
    const responses = [
      [{
        entity_type: 'task', entity_id: 'task-1', fields: { content: 'first' },
        field_versions: { content: { physicalMs: 10 } }, updated_at: '2026-11-14T00:00:10.000Z',
      }],
      [{
        entity_type: 'task', entity_id: 'task-1', fields: { content: 'second' },
        field_versions: { content: { physicalMs: 20 } }, updated_at: '2026-11-14T00:00:20.000Z',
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
    })).resolves.toEqual({ applied: 0, skipped: 0 });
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
    { owner_user_id: 'owner-a', userId: 'owner-a', entity_type: 'task', entity_id: 'own', fields: { content: 'own' }, field_versions: {}, updated_at: '2026-12-06T00:00:00Z' },
    { owner_user_id: 'owner-a', userId: 'owner-b', entity_type: 'task', entity_id: 'conflicting', fields: { content: 'foreign' }, field_versions: {}, updated_at: '2026-12-06T00:00:00Z' },
  ] } });
  expect((await store.exportOwner('owner-a')).projections.map(record => record.entityId)).toEqual(['own']);
});