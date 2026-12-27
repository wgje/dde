import 'fake-indexeddb/auto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';

import {
  applyLocalBackupUiBlackBoxRestore,
  decodeLocalBackupUiBlackBoxRestoreSnapshot,
  prepareLocalBackupUiBlackBoxRestore,
  readLocalBackupUiBlackBoxRestoreOwnerState,
  rollbackLocalBackupUiBlackBoxRestore,
} from './local-backup-ui-black-box-restore.service';
import {
  createBlackBoxRestoreDependencies,
  makeBackup,
  makeBlackBoxEntry,
  OWNER_A,
  OWNER_B,
  readBlackBoxCursor,
  readBlackBoxMetadata,
  readBlackBoxRows,
  resetBlackBoxRestoreSpecDatabase,
  seedBlackBoxCursor,
  seedBlackBoxRows,
  SOURCE_DIGEST,
  toBackupEntry,
} from './local-backup-ui-black-box-restore.spec-helpers';

describe('LocalBackupUiBlackBoxRestoreService', () => {
  beforeEach(resetBlackBoxRestoreSpecDatabase);
  afterEach(resetBlackBoxRestoreSpecDatabase);

  it('prepares an exact owner-scoped before/target snapshot and preserves unrelated rows', async () => {
    const current = makeBlackBoxEntry('current');
    const foreign = makeBlackBoxEntry('foreign', { userId: OWNER_B });
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current, foreign]);
    const dependencies = createBlackBoxRestoreDependencies([]);

    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);

    expect(snapshot.before).toEqual([current]);
    expect(snapshot.target.map(entry => entry.id).sort()).toEqual([current.id, restored.id].sort());
    expect(await readBlackBoxRows()).toEqual(expect.arrayContaining([current, foreign]));
  });

  it('accepts the live UUID generation and replaces it with a fresh opaque generation', async () => {
    const oldGeneration = crypto.randomUUID();
    const newGeneration = crypto.randomUUID();
    const current = makeBlackBoxEntry('current', { _localVersion: oldGeneration });
    await seedBlackBoxRows([current]);
    const dependencies = createBlackBoxRestoreDependencies([], [], () => newGeneration);

    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry({ ...current, content: 'restored' })]),
    }, dependencies);

    expect(snapshot.before).toEqual([current]);
    expect(snapshot.target).toEqual([{ ...current, content: 'restored', _localVersion: newGeneration }]);
  });

  it('accepts a legacy numeric generation but never increments it arithmetically', async () => {
    const newGeneration = crypto.randomUUID();
    const current = makeBlackBoxEntry('legacy', { _localVersion: 2 });
    await seedBlackBoxRows([current]);

    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry({ ...current, content: 'restored' })]),
    }, createBlackBoxRestoreDependencies([], [], () => newGeneration));

    expect(snapshot.before).toEqual([current]);
    expect(snapshot.target[0]._localVersion).toBe(newGeneration);
  });

  it.each(['', 'generation', Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, {}, []])(
    'rejects malformed persisted generation %j', generation => {
      const row = makeBlackBoxEntry('malformed', { _localVersion: generation as never });
      expect(() => decodeLocalBackupUiBlackBoxRestoreSnapshot({
        schemaVersion: 1,
        ownerUserId: OWNER_A,
        sourceDigest: SOURCE_DIGEST,
        before: [row],
        target: [],
      }, OWNER_A, SOURCE_DIGEST)).toThrow(/invalid/);
    },
  );

  it.each([
    ['count mismatch', (backup: BackupData) => { backup.tableCounts.blackBoxEntries = 2; }],
    ['owner mismatch', (backup: BackupData) => { backup.blackBoxEntries[0].userId = OWNER_B; }],
    ['duplicate id', (backup: BackupData) => {
      backup.blackBoxEntries.push({ ...backup.blackBoxEntries[0] });
    }],
    ['malformed entry', (backup: BackupData) => { backup.blackBoxEntries[0].updatedAt = 'invalid'; }],
  ])('rejects %s before mutation', async (_name, mutate) => {
    const entry = makeBlackBoxEntry('restored');
    const backup = makeBackup([toBackupEntry(entry)]);
    mutate(backup);
    await expect(prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup,
    }, createBlackBoxRestoreDependencies([]))).rejects.toThrow();
    expect(await readBlackBoxRows()).toEqual([]);
  });

  it('commits the owner merge, independently reads it back, then publishes', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current]);
    const published: Parameters<typeof createBlackBoxRestoreDependencies>[0] = [];
    const events: string[] = [];
    const dependencies = createBlackBoxRestoreDependencies(published, events);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);

    const restoredCount = await applyLocalBackupUiBlackBoxRestore(
      snapshot,
      dependencies,
      async () => { events.push('checkpoint'); },
    );

    expect(restoredCount).toBe(1);
    expect(await readLocalBackupUiBlackBoxRestoreOwnerState(OWNER_A, dependencies))
      .toEqual(snapshot.target);
    expect(published).toHaveLength(1);
    expect(published[0].map(entry => entry.id).sort()).toEqual(
      snapshot.target.map(entry => entry.id).sort(),
    );
    expect(events.at(-1)).toBe('publish');
  });

  it('does zero writes when the prepared preimage is stale', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current]);
    const dependencies = createBlackBoxRestoreDependencies([]);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    const successor = makeBlackBoxEntry('successor');
    await seedBlackBoxRows([current, successor]);

    await expect(applyLocalBackupUiBlackBoxRestore(
      snapshot,
      dependencies,
      async () => undefined,
    )).rejects.toThrow(/preimage/i);
    expect(await readBlackBoxRows()).toEqual(expect.arrayContaining([current, successor]));
  });

  it('keeps exported Black Box checkpoint evidence out of the active cursor during restore', async () => {
    const restored = makeBlackBoxEntry('restored');
    const activeKey = 'black_box_last_sync_time:' + OWNER_A;
    const backup = makeBackup([toBackupEntry(restored)]);
    backup.localState = { blackBoxCheckpointEvidence: {
      schemaVersion: 1, ownerUserId: OWNER_A, quarantine: [],
      active: { key: activeKey, exportState: 'captured', recordJson: JSON.stringify({
        key: activeKey, value: '2026-08-05T00:00:00.000Z',
      }) },
    } };
    const dependencies = createBlackBoxRestoreDependencies([]);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({ ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST, backup }, dependencies);
    await applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
    expect(await readBlackBoxRows()).toEqual(snapshot.target);
    expect(await readBlackBoxMetadata(activeKey)).toBeUndefined();
  });

  it('captures, invalidates and restores the owner timestamp cursor atomically with Black Box rows', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    const cursor = { updatedAt: '2026-08-04T00:00:00.000Z', id: crypto.randomUUID() };
    await seedBlackBoxRows([current]);
    await seedBlackBoxCursor(OWNER_A, cursor);
    const dependencies = createBlackBoxRestoreDependencies([]);
    const invalidated: string[] = [];
    dependencies.invalidateSyncCursor = owner => invalidated.push(owner);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    expect(snapshot.schemaVersion).toBe(4);
    expect(snapshot.schemaVersion === 4 && snapshot.cursor).toEqual({ beforeCursor: cursor });

    await applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
    expect(await readLocalBackupUiBlackBoxRestoreOwnerState(OWNER_A, dependencies))
      .toEqual(snapshot.target);
    expect(await readBlackBoxCursor(OWNER_A)).toBeNull();
    expect(invalidated).toEqual([OWNER_A]);

    await rollbackLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
    expect(await readLocalBackupUiBlackBoxRestoreOwnerState(OWNER_A, dependencies))
      .toEqual(snapshot.before);
    expect(await readBlackBoxCursor(OWNER_A)).toEqual(cursor);
    expect(invalidated).toEqual([OWNER_A, OWNER_A]);
  });

  it('preserves a foreign cursor and restores a legacy timestamp cursor without converting it', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    const cursor = '2026-08-04T00:00:00.000Z';
    const foreignCursor = { updatedAt: cursor, id: crypto.randomUUID() };
    await seedBlackBoxRows([current]);
    await seedBlackBoxCursor(OWNER_A, cursor);
    await seedBlackBoxCursor(OWNER_B, foreignCursor);
    const dependencies = createBlackBoxRestoreDependencies([]);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);

    await applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
    expect(await readBlackBoxCursor(OWNER_A)).toBeNull();
    expect(await readBlackBoxCursor(OWNER_B)).toEqual(foreignCursor);
    await rollbackLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
    expect(await readBlackBoxCursor(OWNER_A)).toBe(cursor);
    expect(await readBlackBoxCursor(OWNER_B)).toEqual(foreignCursor);
  });

  it('preserves a damaged owner checkpoint across journal serialization, apply and rollback', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    const damaged = { updatedAt: 'garbled', id: '', oldField: ['raw', null] };
    const foreign = '2026-08-05T00:00:00.000Z';
    await seedBlackBoxRows([current]);
    await seedBlackBoxCursor(OWNER_A, damaged);
    await seedBlackBoxCursor(OWNER_B, foreign);
    const dependencies = createBlackBoxRestoreDependencies([]);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    const marker = decodeLocalBackupUiBlackBoxRestoreSnapshot(
      JSON.parse(JSON.stringify(snapshot)), OWNER_A, SOURCE_DIGEST,
    );
    if (marker.schemaVersion !== 4) throw new Error('Expected a quarantine marker');
    const archivedKey = 'black_box_cursor_quarantine:' + OWNER_A + ':' + marker.restoreId;
    await applyLocalBackupUiBlackBoxRestore(marker, dependencies, async () => undefined);
    await expect(applyLocalBackupUiBlackBoxRestore(marker, dependencies, async () => undefined)).resolves.toBe(0);
    expect(await readBlackBoxRows()).toEqual(expect.arrayContaining(marker.target));
    expect(await readBlackBoxCursor(OWNER_A)).toBeNull();
    expect(await readBlackBoxMetadata(archivedKey)).toEqual(expect.objectContaining({
      ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST,
      value: { key: 'black_box_last_sync_time:' + OWNER_A, value: damaged },
    }));
    expect(await readBlackBoxCursor(OWNER_B)).toEqual(foreign);

    await rollbackLocalBackupUiBlackBoxRestore(marker, dependencies, async () => undefined);
    await rollbackLocalBackupUiBlackBoxRestore(marker, dependencies, async () => undefined);
    expect(await readBlackBoxRows()).toEqual([current]);
    expect(await readBlackBoxMetadata(archivedKey)).toBeUndefined();
    expect(await readBlackBoxCursor(OWNER_A)).toEqual(damaged);
    expect(await readBlackBoxCursor(OWNER_B)).toEqual(foreign);
  });

  it.each(['before apply', 'before rollback'])('leaves a successor alone %s for a damaged checkpoint', async phase => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current]);
    await seedBlackBoxCursor(OWNER_A, { version: 17, position: 42 });
    const dependencies = createBlackBoxRestoreDependencies([]);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    if (phase === 'before rollback') {
      await applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
    }
    const successor = '2026-08-05T00:00:00.000Z';
    await seedBlackBoxCursor(OWNER_A, successor);
    const run = phase === 'before apply' ? applyLocalBackupUiBlackBoxRestore : rollbackLocalBackupUiBlackBoxRestore;
    await expect(run(snapshot, dependencies, async () => undefined)).rejects.toThrow(/preimage|successor/);
    expect(await readBlackBoxRows()).toEqual(expect.arrayContaining(phase === 'before apply' ? snapshot.before : snapshot.target));
    expect(await readBlackBoxCursor(OWNER_A)).toEqual(successor);
  });

  it('retains damaged cursor evidence it cannot preserve losslessly in the restore marker', async () => {
    const damaged = { position: new Map([[1, 'raw']]) };
    await seedBlackBoxCursor(OWNER_A, damaged);
    const preparation = prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST, backup: makeBackup([]),
    }, createBlackBoxRestoreDependencies([]));
    await expect(preparation).rejects.toThrow(/unsupported|round-trip/i);
    expect(await readBlackBoxCursor(OWNER_A)).toEqual(damaged);
  });
  it('rejects a changed cursor preimage before mutating any entries', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current]);
    await seedBlackBoxCursor(OWNER_A, '2026-08-04T00:00:00.000Z');
    const dependencies = createBlackBoxRestoreDependencies([]);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    const successor = '2026-08-05T00:00:00.000Z';
    await seedBlackBoxCursor(OWNER_A, successor);

    await expect(applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined))
      .rejects.toThrow(/preimage/);
    expect(await readBlackBoxRows()).toEqual([current]);
    expect(await readBlackBoxCursor(OWNER_A)).toBe(successor);
  });

  it('preserves a cursor committed after restore instead of rolling back over it', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current]);
    const dependencies = createBlackBoxRestoreDependencies([]);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    await applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
    const successor = '2026-08-05T00:00:00.000Z';
    await seedBlackBoxCursor(OWNER_A, successor);

    await expect(rollbackLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined))
      .rejects.toThrow(/successor/);
    expect(await readLocalBackupUiBlackBoxRestoreOwnerState(OWNER_A, dependencies)).toEqual(snapshot.target);
    expect(await readBlackBoxCursor(OWNER_A)).toBe(successor);
  });

  it('rejects rollback after a newer restore returns rows and the cursor to the same values', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current]);
    const oldCursor = '2026-08-04T00:00:00.000Z';
    await seedBlackBoxCursor(OWNER_A, oldCursor);
    const dependencies = createBlackBoxRestoreDependencies([]);
    const prepare = () => prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    const checkpoint = async () => undefined;
    const first = await prepare();
    await applyLocalBackupUiBlackBoxRestore(first, dependencies, checkpoint);
    const second = await prepare();
    await applyLocalBackupUiBlackBoxRestore(second, dependencies, checkpoint);
    await rollbackLocalBackupUiBlackBoxRestore(second, dependencies, checkpoint);

    expect(await readBlackBoxRows()).toEqual(expect.arrayContaining(first.target));
    expect(await readBlackBoxCursor(OWNER_A)).toBeNull();
    await expect(rollbackLocalBackupUiBlackBoxRestore(first, dependencies, checkpoint)).rejects.toThrow(/successor/);
    expect(await readBlackBoxCursor(OWNER_A)).toBeNull();
  });

  it('accepts a v1 recovery marker and clears its unknown cursor when replacing entries', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current]);
    await seedBlackBoxCursor(OWNER_A, '2026-08-04T00:00:00.000Z');
    const dependencies = createBlackBoxRestoreDependencies([]);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A, sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    const legacy = decodeLocalBackupUiBlackBoxRestoreSnapshot({
      schemaVersion: 1, ownerUserId: snapshot.ownerUserId, sourceDigest: snapshot.sourceDigest,
      before: snapshot.before, target: snapshot.target,
    }, OWNER_A, SOURCE_DIGEST);

    await seedBlackBoxCursor(OWNER_A, 'unusable-legacy-cursor');

    await applyLocalBackupUiBlackBoxRestore(legacy, dependencies, async () => undefined);
    expect(await readBlackBoxCursor(OWNER_A)).toBeNull();
    await rollbackLocalBackupUiBlackBoxRestore(legacy, dependencies, async () => undefined);
    expect(await readBlackBoxCursor(OWNER_A)).toBeNull();
    expect(await readBlackBoxRows()).toEqual([current]);
  });

  it('rolls back only the exact applied target and is idempotent on the original preimage', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current]);
    const published: Parameters<typeof createBlackBoxRestoreDependencies>[0] = [];
    const dependencies = createBlackBoxRestoreDependencies(published);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    const remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
    try {
      await applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
      expect(put.mock.calls).toEqual([
        [expect.objectContaining({ id: restored.id })],
        [{ key: 'black_box_cursor_generation:' + OWNER_A, value: expect.stringMatching(/^apply:/) }],
      ]);
      expect(remove).not.toHaveBeenCalled();
      put.mockClear();

      await rollbackLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
      await rollbackLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
      expect(remove).toHaveBeenCalledExactlyOnceWith(restored.id);
      expect(put).toHaveBeenCalledExactlyOnceWith({
        key: 'black_box_cursor_generation:' + OWNER_A,
        value: expect.stringMatching(/^rollback:/),
      });
    } finally {
      put.mockRestore();
      remove.mockRestore();
    }

    expect(await readLocalBackupUiBlackBoxRestoreOwnerState(OWNER_A, dependencies))
      .toEqual(snapshot.before);
    const { _localVersion: _ignored, ...publishedCurrent } = current;
    expect(published.at(-1)).toEqual([publishedCurrent]);
  });

  it('retains a concurrent successor instead of overwriting it during rollback', async () => {
    const current = makeBlackBoxEntry('current');
    const restored = makeBlackBoxEntry('restored');
    await seedBlackBoxRows([current]);
    const dependencies = createBlackBoxRestoreDependencies([]);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    await applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
    const successor = makeBlackBoxEntry('successor');
    await seedBlackBoxRows([...snapshot.target, successor]);

    await expect(rollbackLocalBackupUiBlackBoxRestore(
      snapshot,
      dependencies,
      async () => undefined,
    )).rejects.toThrow(/successor/i);
    expect(await readBlackBoxRows()).toEqual(expect.arrayContaining([...snapshot.target, successor]));
  });

  it('rejects same-business-bytes rollback after an opaque generation ABA', async () => {
    const generationA = crypto.randomUUID();
    const generationB = crypto.randomUUID();
    const current = makeBlackBoxEntry('current', { _localVersion: generationA });
    await seedBlackBoxRows([current]);
    const dependencies = createBlackBoxRestoreDependencies([], [], () => generationB);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry({ ...current, content: 'restored' })]),
    }, dependencies);
    await applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => undefined);
    const generationC = crypto.randomUUID();
    await seedBlackBoxRows(snapshot.target.map(row => ({ ...row, _localVersion: generationC })));

    await expect(rollbackLocalBackupUiBlackBoxRestore(
      snapshot, dependencies, async () => undefined,
    )).rejects.toThrow(/successor/i);
    expect((await readBlackBoxRows())[0]._localVersion).toBe(generationC);
  });

  it('does not publish when the owner generation checkpoint fails after durable commit', async () => {
    const restored = makeBlackBoxEntry('restored');
    const published: Parameters<typeof createBlackBoxRestoreDependencies>[0] = [];
    const dependencies = createBlackBoxRestoreDependencies(published);
    const snapshot = await prepareLocalBackupUiBlackBoxRestore({
      ownerUserId: OWNER_A,
      sourceDigest: SOURCE_DIGEST,
      backup: makeBackup([toBackupEntry(restored)]),
    }, dependencies);
    let checkpoints = 0;

    await expect(applyLocalBackupUiBlackBoxRestore(snapshot, dependencies, async () => {
      checkpoints += 1;
      if (checkpoints >= 2) throw new Error('owner generation changed');
    })).rejects.toThrow(/owner generation changed/);

    expect(await readLocalBackupUiBlackBoxRestoreOwnerState(OWNER_A, dependencies))
      .toEqual(snapshot.target);
    expect(published).toEqual([]);
  });
});
