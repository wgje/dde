import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbOfflineCommandStore, LocalStorageOfflineCommandStore } from './offline-command-store';
import { createOfflineSyncCommand } from './offline-sync-command-envelope';
import {
  applyOfflineSyncProjectionPull,
  type OfflineSyncRemoteProjectionRow,
} from './offline-sync-projection-pull';
import {
  reconcileOfflineSyncCommand,
  type OfflineSyncProjectionState,
} from './offline-sync-reconcile-policy';

function version(physicalMs: number, operationId = `op-${physicalMs}`, deviceId = 'device-1') {
  return { physicalMs, logical: 0, deviceId, operationId };
}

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
function command(
  operationId: string,
  physicalMs: number,
  kind: 'task.update' | 'task.delete' | 'task.restore' = 'task.update',
  patch: Record<string, string> = { content: 'older' },
) {
  return createOfflineSyncCommand({
    ownerUserId: 'owner-1',
    installationId: 'installation-1',
    deviceId: 'device-1',
    entityType: 'task',
    entityId: 'task-1',
    command: kind,
    intent: { fields: Object.keys(patch) },
    normalizedResultPatch: patch,
    operationId,
    logicalClock: { physicalMs, logical: 0 },
    nowMs: physicalMs,
  });
}

describe('offline-sync-projection-pull', () => {
  it('applies owner-scoped projections in deterministic order without creating commands', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-pull' });
    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [
        {
          ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-2',
          fields: { content: 'b' }, fieldVersions: { content: version(2, 'op-2') },
          updatedAt: '2026-11-14T00:00:02.000Z', version: 2,
        },
        {
          ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
          fields: { content: 'a' }, fieldVersions: { content: version(1, 'op-1') },
          updatedAt: '2026-11-14T00:00:01.000Z', version: 1,
        },
      ],
    });
    expect(result).toEqual({ applied: 2, skipped: 0 });
    expect(await store.listCommands('owner-1')).toEqual([]);
    expect(await store.listProjections('owner-1')).toHaveLength(2);
  });

  it('merges remote fields by HLC and preserves a newer local field frontier', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-pull-hlc-merge' });
    const key = 'owner-1:projection:task:task-1';
    await store.putProjection({
      key, ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'local-pending' },
        fieldVersions: { content: version(200, 'op-local-200') },
      },
      version: 1,
      updatedAt: '2026-11-14T00:00:02.000Z',
      tombstone: false,
    });

    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [{
        ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
        fields: { title: 'remote-title' },
        fieldVersions: { title: version(100, 'op-remote-title', 'device-remote') },
        updatedAt: '2026-11-14T00:00:03.000Z',
      }],
    });

    expect(result).toEqual({ applied: 1, skipped: 0 });
    const projection = await store.getProjection<OfflineSyncProjectionState>('owner-1', key);
    expect(projection?.value.fields).toEqual({ content: 'local-pending', title: 'remote-title' });
    expect(projection?.value.fieldVersions.content).toMatchObject({
      operationId: 'op-local-200',
      logicalClock: { physicalMs: 200, logical: 0 },
    });
    expect(projection?.value.fieldVersions.title).toMatchObject({
      operationId: 'op-remote-title',
      logicalClock: { physicalMs: 100, logical: 0 },
    });

    const older = reconcileOfflineSyncCommand(
      projection!.value,
      command('op-local-150', 150, 'task.update', { content: 'older-local' }),
    );
    expect(older.applied).toBe(false);
    expect(older.evidence).toMatchObject([{
      reason: 'older-field-write',
      winningOperationId: 'op-local-200',
    }]);
  });

  it('merges clocks through the LocalStorage projection store without regressing restoreVersion', async () => {
    const store = new LocalStorageOfflineCommandStore({ storage: createMemoryStorage() });
    const key = 'owner-1:projection:task:task-1';
    await store.putProjection({
      key, ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'restored' },
        fieldVersions: { content: version(300, 'op-restore-300') },
        restoreVersion: version(300, 'op-restore-300'),
      },
      version: 2,
      updatedAt: '2026-11-14T00:00:03.000Z',
      tombstone: false,
    });

    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [{
        ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
        fields: { title: 'remote-title' },
        fieldVersions: { title: version(100, 'op-remote-title', 'device-remote') },
        restoreVersion: version(200, 'op-restore-200', 'device-remote'),
        updatedAt: '2026-11-14T00:00:04.000Z',
      }],
    });

    expect(result).toEqual({ applied: 1, skipped: 0 });
    await expect(store.getProjection('owner-1', key)).resolves.toMatchObject({
      value: {
        fields: { content: 'restored', title: 'remote-title' },
        restoreVersion: { operationId: 'op-restore-300' },
      },
    });
  });
  it('does not regress a newer local restore frontier from an older remote restoreVersion', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-pull-restore-frontier' });
    const key = 'owner-1:projection:task:task-1';
    await store.putProjection({
      key, ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'restored' },
        fieldVersions: { content: version(300, 'op-restore-300') },
        restoreVersion: version(300, 'op-restore-300'),
      },
      version: 2,
      updatedAt: '2026-11-14T00:00:03.000Z',
      tombstone: false,
    });

    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [{
        ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
        fields: { title: 'remote-title' },
        fieldVersions: { title: version(100, 'op-remote-title', 'device-remote') },
        restoreVersion: version(200, 'op-restore-200', 'device-remote'),
        updatedAt: '2026-11-14T00:00:04.000Z',
      }],
    });

    expect(result).toEqual({ applied: 1, skipped: 0 });
    const projection = await store.getProjection<OfflineSyncProjectionState>('owner-1', key);
    expect(projection?.value.restoreVersion).toMatchObject({
      operationId: 'op-restore-300',
      logicalClock: { physicalMs: 300, logical: 0 },
    });
    const delayedDelete = reconcileOfflineSyncCommand(
      projection!.value,
      command('op-delete-250', 250, 'task.delete', {}),
    );
    expect(delayedDelete.applied).toBe(false);
    expect(delayedDelete.evidence).toMatchObject([{
      reason: 'restore-supersedes-command',
      winningOperationId: 'op-restore-300',
    }]);
  });

  it('advances a remote restoreVersion and clears an older tombstone', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-pull-restore-clears-tombstone' });
    const key = 'owner-1:projection:task:task-1';
    await store.putProjection({
      key, ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'before' },
        fieldVersions: { content: version(100, 'op-edit-100') },
        tombstone: version(300, 'op-delete-300'),
      },
      version: 2,
      updatedAt: '2026-11-14T00:00:03.000Z',
      tombstone: true,
    });

    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [{
        ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
        fields: { content: 'restored' },
        fieldVersions: { content: version(400, 'op-restore-400') },
        tombstone: null,
        restoreVersion: version(400, 'op-restore-400'),
        updatedAt: '2026-11-14T00:00:04.000Z',
      }],
    });

    expect(result).toEqual({ applied: 1, skipped: 0 });
    const projection = await store.getProjection<OfflineSyncProjectionState>('owner-1', key);
    expect(projection?.value.tombstone).toBeUndefined();
    expect(projection?.value.restoreVersion).toMatchObject({ operationId: 'op-restore-400' });
    expect(projection?.value.fields.content).toBe('restored');
    expect(projection?.value.fieldVersions.content).toMatchObject({ operationId: 'op-restore-400' });
    expect(projection?.tombstone).toBe(false);
  });

  it('does not let an unversioned remote field overwrite an existing local field', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-pull-unversioned-existing' });
    const key = 'owner-1:projection:task:task-1';
    await store.putProjection({
      key, ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'local-pending' },
        fieldVersions: { content: version(200, 'op-local-200') },
      },
      version: 1,
      updatedAt: '2026-11-14T00:00:02.000Z',
      tombstone: false,
    });
    const before = await store.getProjection('owner-1', key);

    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [{
        ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
        fields: { content: 'legacy-unversioned' },
        fieldVersions: {},
        updatedAt: '2026-11-14T00:00:03.000Z',
      }],
    });

    expect(result).toEqual({ applied: 0, skipped: 1 });
    await expect(store.getProjection('owner-1', key)).resolves.toEqual(before);
    expect((await store.exportOwner('owner-1')).quarantine).toEqual([]);
  });

  it('accepts a legacy unversioned field only when no local field or frontier exists', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-pull-unversioned-new' });
    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [{
        ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
        fields: { content: 'legacy-new' },
        fieldVersions: {},
        updatedAt: '2026-11-14T00:00:03.000Z',
      }],
    });

    expect(result).toEqual({ applied: 1, skipped: 0 });
    await expect(store.getProjection('owner-1', 'owner-1:projection:task:task-1')).resolves.toMatchObject({
      value: { fields: { content: 'legacy-new' }, fieldVersions: {} },
    });
  });

  const malformedProjectionCases: Array<[string, Partial<OfflineSyncRemoteProjectionRow>, string]> = [
    [
      'malformed field clock',
      { fieldVersions: { content: { physicalMs: 'bad', logical: 0, deviceId: 'device-1', operationId: 'op-bad' } } },
      'invalid-field-version',
    ],
    [
      'malformed tombstone',
      { fields: {}, fieldVersions: {}, tombstone: { physicalMs: 1, logical: 0, deviceId: 'device-1' } },
      'invalid-tombstone',
    ],
    [
      'field version without value',
      { fields: {}, fieldVersions: { content: version(300, 'op-version-only') } },
      'field-version-without-value',
    ],
  ];
  it.each(malformedProjectionCases)('rejects %s fail-closed and quarantines the row', async (_label, overrides, reason) => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: `projection-pull-invalid-${reason}` });
    const key = 'owner-1:projection:task:task-1';
    await store.putProjection({
      key, ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'local-pending' },
        fieldVersions: { content: version(200, 'op-local-200') },
      },
      version: 1,
      updatedAt: '2026-11-14T00:00:02.000Z',
      tombstone: false,
    });
    const before = await store.getProjection('owner-1', key);
    const row: OfflineSyncRemoteProjectionRow = {
      ownerUserId: 'owner-1',
      entityType: 'task',
      entityId: 'task-1',
      fields: overrides.fields ?? { content: 'remote' },
      fieldVersions: overrides.fieldVersions ?? { content: version(100, 'op-remote') },
      updatedAt: overrides.updatedAt ?? '2026-11-14T00:00:03.000Z',
      tombstone: overrides.tombstone,
      restoreVersion: overrides.restoreVersion,
      version: overrides.version,
    };

    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [row],
      now: () => '2026-11-14T00:00:04.000Z',
    });

    expect(result).toEqual({ applied: 0, skipped: 1 });
    await expect(store.getProjection('owner-1', key)).resolves.toEqual(before);
    const exported = await store.exportOwner('owner-1');
    expect(exported.quarantine).toEqual([expect.objectContaining({
      reason: expect.stringContaining(reason),
      quarantinedAt: '2026-11-14T00:00:04.000Z',
    })]);
  });

  it.each(['__proto__', 'prototype', 'constructor'])('rejects unsafe field name %s before merging', async field => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: `projection-pull-unsafe-${field}` });
    const fields = JSON.parse(JSON.stringify({ [field]: { polluted: true } })) as Record<string, unknown>;
    const fieldVersions = JSON.parse(JSON.stringify({ [field]: version(100, 'op-unsafe') })) as Record<string, unknown>;

    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [{
        ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
        fields, fieldVersions, updatedAt: '2026-11-14T00:00:03.000Z',
      }],
      now: () => '2026-11-14T00:00:04.000Z',
    });

    expect(result).toEqual({ applied: 0, skipped: 1 });
    expect((await store.exportOwner('owner-1')).projections).toEqual([]);
    expect((await store.exportOwner('owner-1')).quarantine).toEqual([expect.objectContaining({
      reason: expect.stringContaining('unsafe-field'),
    })]);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('bounds repeated identical malformed-row quarantine evidence', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-pull-quarantine-dedupe' });
    const row: OfflineSyncRemoteProjectionRow = {
      ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      fields: { content: 'remote' },
      fieldVersions: { content: { physicalMs: 'bad', logical: 0, deviceId: 'device-1', operationId: 'op-bad' } },
      updatedAt: '2026-11-14T00:00:03.000Z',
    };

    await applyOfflineSyncProjectionPull({ ownerUserId: 'owner-1', store, rows: [row], now: () => '2026-11-14T00:00:04.000Z' });
    await applyOfflineSyncProjectionPull({ ownerUserId: 'owner-1', store, rows: [row], now: () => '2026-11-14T00:00:05.000Z' });

    const exported = await store.exportOwner('owner-1');
    expect(exported.quarantine).toHaveLength(1);
    expect(exported.quarantine[0]).toMatchObject({
      reason: expect.stringContaining('invalid-field-version'),
      quarantinedAt: '2026-11-14T00:00:05.000Z',
    });
  });
  it('fails closed when the stored projection frontier is malformed', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-pull-invalid-current' });
    const key = 'owner-1:projection:task:task-1';
    await store.putProjection({
      key, ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'local-pending' },
        fieldVersions: { content: { physicalMs: 200 } },
      },
      version: 1,
      updatedAt: '2026-11-14T00:00:02.000Z',
      tombstone: false,
    });
    const before = await store.getProjection('owner-1', key);

    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1',
      store,
      rows: [{
        ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
        fields: { title: 'remote-title' },
        fieldVersions: { title: version(100, 'op-remote-title', 'device-remote') },
        updatedAt: '2026-11-14T00:00:03.000Z',
      }],
      now: () => '2026-11-14T00:00:04.000Z',
    });

    expect(result).toEqual({ applied: 0, skipped: 1 });
    await expect(store.getProjection('owner-1', key)).resolves.toEqual(before);
    const exported = await store.exportOwner('owner-1');
    expect(exported.quarantine).toEqual([expect.objectContaining({
      reason: expect.stringContaining('invalid-current-projection'),
    })]);
  });

  it('rejects foreign or malformed rows and preserves newer local projections', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-pull-fences' });
    await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1', store, rows: [{
        ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1', fields: { content: 'new' },
        fieldVersions: { content: version(2, 'op-2') }, updatedAt: '2026-11-14T00:00:02.000Z', version: 2,
      }],
    });
    const result = await applyOfflineSyncProjectionPull({
      ownerUserId: 'owner-1', store, rows: [
        {
          ownerUserId: 'owner-2', entityType: 'task', entityId: 'task-2', fields: {}, fieldVersions: {},
          updatedAt: '2026-11-14T00:00:03.000Z', version: 3,
        },
        {
          ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1', fields: { content: 'old' },
          fieldVersions: { content: version(1, 'op-1') }, updatedAt: '2026-11-14T00:00:01.000Z', version: 1,
        },
        {
          ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-3', fields: {}, fieldVersions: {},
          updatedAt: 'not-a-date', version: 1,
        },
      ],
      now: () => '2026-11-14T00:00:04.000Z',
    });
    expect(result).toEqual({ applied: 0, skipped: 3 });
    await expect(store.getProjection('owner-1', 'owner-1:projection:task:task-1'))
      .resolves.toMatchObject({ value: { fields: { content: 'new' } }, version: 2 });
    const exported = await store.exportOwner('owner-1');
    expect(exported.quarantine).toEqual([expect.objectContaining({
      reason: expect.stringContaining('invalid-updated-at'),
    })]);
  });
  it('holds an incomplete lifecycle pull and clears it with a complete checkpoint', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'projection-lifecycle-checkpoint-release' });
    const key = 'owner-1:projection:task:task-1';
    await store.putProjection({
      key, ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      value: {
        fields: { content: 'legacy local content' }, fieldVersions: {},
        taskHistory: { creationId: 'creation', operationIds: ['creation'] },
      },
      version: 1, updatedAt: '2026-11-14T00:00:02.000Z', tombstone: false,
    });

    await applyOfflineSyncProjectionPull({ ownerUserId: 'owner-1', store, rows: [{
      ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      fields: { content: 'legacy local content' }, fieldVersions: {},
      tombstone: version(200, 'remote-delete', 'remote-device'),
      updatedAt: '2026-11-14T00:00:03.000Z',
    }] });
    const held = await store.getProjection<Record<string, unknown>>('owner-1', key);
    expect(held?.value).toMatchObject({
      taskHistoryUnverified: true,
      taskHistory: { creationId: 'creation' },
    });

    await applyOfflineSyncProjectionPull({ ownerUserId: 'owner-1', store, rows: [{
      ownerUserId: 'owner-1', entityType: 'task', entityId: 'task-1',
      fields: { content: 'remote content' }, fieldVersions: { content: version(250, 'remote-edit', 'remote-device') },
      tombstone: version(200, 'remote-delete', 'remote-device'),
      updatedAt: '2026-11-14T00:00:04.000Z',
    }] });
    const released = await store.getProjection<Record<string, unknown>>('owner-1', key);
    expect(released?.value).toMatchObject({
      taskHistory: { operationIds: [], checkpoint: { frontier: { operationId: 'remote-edit' } } },
      fields: { content: 'remote content' },
    });
    expect(released?.value).not.toHaveProperty('taskHistoryUnverified');
  });});