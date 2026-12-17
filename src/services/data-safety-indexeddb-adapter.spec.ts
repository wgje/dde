import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { set as setKeyvalValue } from 'idb-keyval';

import type { Connection, Project, Task } from '../models';
import { PARKING_CONFIG } from '../config/parking.config';
import { DB_CONFIG } from '../app/core/state/persistence/indexeddb.service';
import { deleteRawIndexedDbDatabase } from '../app/core/state/persistence/backup-transaction.helpers';
import {
  exportDataSafetyPackageFromIndexedDb,
  recoverInterruptedDataSafetyRestoreFromIndexedDb,
  restoreDataSafetyPackageToIndexedDb,
} from './data-safety-indexeddb-adapter';
import { restoreLocalState } from './data-safety-indexeddb-local-state';
import { restoreLaunchSnapshotRestoreSnapshot } from './data-safety-indexeddb-local-state-snapshot.helpers';
import {
  buildDataSafetyExportPackage,
  validateDataSafetyExportPackage,
  type DataSafetyExportPackage,
  type DataSafetyLastWriteExplain,
  type DataSafetyReplayEntry,
} from './data-safety-package';
import { createDerivedSyncOperationId } from '../utils/sync-operation-id';
import { createOfflineSyncCommand } from './sync/offline-sync-command-envelope';
import type { OfflineSyncCommandEnvelope } from './sync/offline-sync-command-envelope';
import {
  PRIMARY_RAW_EVIDENCE_REQUIRED_CODE,
  PrimaryRawEvidenceRequiredError,
  readPrimaryRawEvidence,
} from './primary-raw-evidence';
import {
  buildOfflineCommandDataSafetyPackage,
  extractOfflineCommandStoreExportForRestore,
} from './sync/offline-command-data-safety-bridge';
import {
  createOfflineCommandStore,
  OFFLINE_COMMAND_STORE_DB_NAME,
  OFFLINE_COMMAND_STORE_NAMES,
  type OfflineCommandStoreExport,
} from './sync/offline-command-store';
import { OfflineSyncCommandCoordinator } from './sync/offline-sync-command-coordinator';
import { registerDataSafetyMalformedRestoreSpecs } from './data-safety-indexeddb-adapter-malformed-restore.spec-helpers';
import { registerDataSafetyRestoreRollbackSpecs } from './data-safety-indexeddb-adapter-restore-rollback.spec-helpers';
import { registerDataSafetyRestoreMarkerRaceSpecs } from './data-safety-indexeddb-adapter-marker-race.spec-helpers';
import { registerDataSafetyRetryQueueRaceSpecs } from './data-safety-indexeddb-adapter-retry-queue-race.spec-helpers';
import { registerDataSafetyConflictRestoreSpecs } from './data-safety-indexeddb-adapter-conflict-restore.spec-helpers';
import {
  registerDataSafetyOfflineSnapshotRestoreSpecs,
} from './data-safety-indexeddb-adapter-offline-snapshot-restore.spec-helpers';
import {
  DATA_SAFETY_RESTORE_MARKER_STORAGE_KEY_PREFIX,
  LEGACY_ACTION_QUEUE_OPERATION_ID_PURPOSE,
  LEGACY_RETRY_QUEUE_OPERATION_ID_PURPOSE,
  cleanupDataSafetyAdapterStorage,
  cleanupInterruptedRestoreProjectLocalState,
  connection,
  createInterruptedDataSafetyRestoreFixture,
  cursor,
  getAllStoreValues,
  getStoreValue,
  meta,
  openQueueBackupDatabase,
  openRetryQueueDatabase,
  project,
  putStoreValue,
  readServiceSource,
  readInterruptedRestoreDockSnapshot,
  readInterruptedRestoreParkedTaskCache,
  resetDataSafetyAdapterStorage,
  seedInterruptedRestoreParkedTaskCache,
  task,
} from './data-safety-indexeddb-adapter.spec-helpers';

describe('data-safety IndexedDB adapter', () => {
  let db: IDBDatabase;
  let retryDb: IDBDatabase | null = null;
  let queueBackupDb: IDBDatabase | null = null;

  it('keeps local-state restore internals behind the local-state adapter helper', () => {
    const adapterSource = readServiceSource('data-safety-indexeddb-adapter.ts');
    const localStateSource = readServiceSource('data-safety-indexeddb-local-state.ts');

    expect(adapterSource).toContain("from './data-safety-indexeddb-local-state'");
    expect(adapterSource).not.toContain('function restoreLocalState(');
    expect(adapterSource).not.toContain('function readLocalStateRestoreSnapshot(');
    expect(adapterSource).not.toContain('function restoreLocalStateSnapshot(');
    expect(adapterSource).not.toContain('function writeDataSafetyRestoreMarker(');
    expect(localStateSource).toContain('restoreLocalState');
    expect(localStateSource).toContain('readDataSafetyRestoreMarker');
  });

  it('preflights both launch slots before mutating either slot', async () => {
    const current = makeLaunchSnapshotFixture('user-1', '2026-07-27T00:00:00.000Z');
    const foreign = makeLaunchSnapshotFixture('user-2', '2026-07-27T00:01:00.000Z');
    const replacement = makeLaunchSnapshotFixture('user-1', '2026-07-27T00:02:00.000Z');
    localStorage.setItem('nanoflow.launch-snapshot.v1', current.v1);
    localStorage.setItem('nanoflow.launch-snapshot.v2', foreign.v2);
    const setItem = vi.spyOn(localStorage, 'setItem');

    await expect(restoreLaunchSnapshotRestoreSnapshot('user-1', {
      present: true,
      v1: replacement.v1,
      v2: replacement.v2,
    })).rejects.toThrow('belongs to another owner');

    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem('nanoflow.launch-snapshot.v1')).toBe(current.v1);
    expect(localStorage.getItem('nanoflow.launch-snapshot.v2')).toBe(foreign.v2);
  });

  beforeEach(async () => {
    db = await resetDataSafetyAdapterStorage();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupDataSafetyAdapterStorage(db, retryDb, queueBackupDb);
    await cleanupInterruptedRestoreProjectLocalState();
    retryDb = null;
    queueBackupDb = null;
  });

  it('exports a local data-safety package from IndexedDB with sync snapshot and audit metadata', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    await putStoreValue(db, DB_CONFIG.stores.tasks, task);
    await putStoreValue(db, DB_CONFIG.stores.connections, connection);
    await putStoreValue(db, DB_CONFIG.stores.syncCursors, cursor);
    await putStoreValue(db, DB_CONFIG.stores.meta, meta);

    const pkg = await exportDataSafetyPackageFromIndexedDb(db, {
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      retryQueue: [{ id: 'retry-1', operationId: 'op-1', type: 'task', operation: 'upsert', data: { id: 'task-1' }, retryCount: 0, createdAt: 1781539200000, sourceUserId: 'user-1' }],
      actionQueue: [{ id: 'action-1', operationId: 'op-2', entityType: 'task', entityId: 'task-1', type: 'update', payload: { taskId: 'task-1', projectId: 'project-1' }, retryCount: 0, timestamp: 1781539200000 }],
      deadLetters: [],
      conflicts: [],
      taskTombstones: { 'project-1': ['task-deleted'] },
      connectionTombstones: ['connection-deleted'],
      replayLog: [],
      lastWriteExplain: null,
    });

    expect(pkg.localData.projects).toEqual([project]);
    expect(pkg.localData.tasks).toEqual([task]);
    expect(pkg.localData.connections).toEqual([connection]);
    expect(pkg.localData.syncCursors).toEqual([cursor]);
    expect(pkg.localData.meta).toEqual(expect.objectContaining(meta));
    expect(pkg.localData.meta).toEqual(expect.objectContaining({ offlineCommandStore: expect.any(Object) }));
    expect(pkg.localState.retryQueue).toHaveLength(1);
    expect(pkg.replayPlan.summary).toMatchObject({
      replayable: 2,
      inspectOnly: 0,
      retryQueue: 1,
      actionQueue: 1,
      auditLog: 0,
    });
    expect(pkg.replayPlan.steps.map(step => step.source)).toEqual(['actionQueue', 'retryQueue']);
    expect(pkg.syncSnapshot).toMatchObject({
      syncState: { lastSyncTime: '2026-01-02T00:00:00.000Z', pendingCount: 2 },
      queueCounts: { retryQueue: 1, actionQueue: 1, deadLetters: 0 },
      projectCursors: [{ projectId: 'project-1', userId: 'user-1', cursor: cursor.cursor }],
    });
    expect(pkg.integrity.tableCounts).toEqual({
      projects: 1,
      tasks: 1,
      connections: 1,
      syncCursors: 1,
      retryQueue: 1,
      actionQueue: 1,
      deadLetters: 0,
    });
  });

  it('auto-captures owner review/archive bytes after async reads and validates an explicit envelope', async () => {
    const reviewKey = 'nanoflow.action-queue.legacy-review.user-1';
    const archiveKey = 'nanoflow.action-queue.legacy-review-archive.user-1';
    const legacyAction = {
      id: 'legacy-action-1',
      operationId: 'legacy-op-1',
      type: 'update',
      entityType: 'task',
      entityId: 'task-1',
      payload: { task: { id: 'task-1', content: 'legacy content' } },
      timestamp: 1,
      retryCount: 0,
    };
    const reviewRaw = JSON.stringify([{
      action: legacyAction,
      source: 'legacy-global-queue',
      capturedAt: '2026-12-07T00:00:00.000Z',
      ownerUserId: 'user-1',
    }]);
    const archiveRaw = JSON.stringify([{ archive: 'owner archive bytes' }]);
    localStorage.setItem(reviewKey, reviewRaw);
    localStorage.setItem(archiveKey, archiveRaw);
    const options = {
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      retryQueue: [],
      actionQueue: [],
      deadLetters: [],
      conflicts: [],
    };

    const pkg = await exportDataSafetyPackageFromIndexedDb(db, options);
    expect(pkg.localState.legacyActionReview).toMatchObject({ coverage: 'complete', verifiedAbsent: false });
    expect(pkg.localState.legacyActionReview?.snapshots).toEqual([
      expect.objectContaining({ storageKey: reviewKey, rawValue: reviewRaw, state: 'parsed' }),
      expect.objectContaining({ storageKey: archiveKey, rawValue: archiveRaw, state: 'opaque' }),
    ]);
    expect(pkg.integrity.tableCounts.legacyActionReview).toBe(2);

    const explicit = {
      schemaVersion: 1 as const,
      scope: 'owner' as const,
      ownerUserId: 'user-1',
      capturedAt: '2026-01-01T00:00:00.000Z',
      coverage: 'complete' as const,
      verifiedAbsent: true,
      unknownEvidenceCount: 0,
      foreignEvidenceCount: 0,
      snapshots: [],
    };
    const explicitPkg = await exportDataSafetyPackageFromIndexedDb(db, {
      ...options,
      legacyActionReview: explicit,
    });
    expect(explicitPkg.localState.legacyActionReview).toEqual(explicit);
    await expect(exportDataSafetyPackageFromIndexedDb(db, {
      ...options,
      legacyActionReview: { ...explicit, ownerUserId: 'user-2' },
    })).rejects.toThrow(/malformed/);
    await expect(exportDataSafetyPackageFromIndexedDb(db, {
      ...options,
      legacyActionReview: {
        ...explicit, coverage: 'complete', verifiedAbsent: false, unknownEvidenceCount: 1,
      },
    })).rejects.toThrow(/coverage is inconsistent/);
  });

  it('exports damaged owner review bytes as inspect-only evidence instead of blocking export', async () => {
    const reviewKey = 'nanoflow.action-queue.legacy-review.user-1';
    localStorage.setItem(reviewKey, '{damaged-raw');
    const pkg = await exportDataSafetyPackageFromIndexedDb(db, {
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      retryQueue: [],
      actionQueue: [],
      deadLetters: [],
      conflicts: [],
    });

    expect(pkg.localState.legacyActionReview).toMatchObject({
      coverage: 'blocked',
      verifiedAbsent: false,
      unknownEvidenceCount: 0,
      foreignEvidenceCount: 0,
    });
    expect(pkg.localState.legacyActionReview?.snapshots).toEqual([
      expect.objectContaining({ storageKey: reviewKey, rawValue: '{damaged-raw', state: 'damaged' }),
    ]);
    expect(validateDataSafetyExportPackage(pkg).valid).toBe(true);
    expect(JSON.stringify(pkg)).toContain('{damaged-raw');
  });

  it('rejects export instead of faking a complete package when review storage cannot be read', async () => {
    const reviewKey = 'nanoflow.action-queue.legacy-review.user-1';
    localStorage.setItem(reviewKey, JSON.stringify([{ action: { id: 'a' } }]));
    const originalGetItem = localStorage.getItem.bind(localStorage);
    const getItem = vi.spyOn(localStorage, 'getItem').mockImplementation((key: string) => {
      if (key === reviewKey) throw new Error('simulated review read failure');
      return originalGetItem(key);
    });
    try {
      await expect(exportDataSafetyPackageFromIndexedDb(db, {
        exportedAt: '2026-06-16T00:00:00.000Z',
        ownerUserId: 'user-1',
        app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
        retryQueue: [],
        actionQueue: [],
        deadLetters: [],
        conflicts: [],
      })).rejects.toThrow(/simulated review read failure/);
    } finally {
      getItem.mockRestore();
    }
  });

  it('rejects export when review storage changes between capture passes', async () => {
    const reviewKey = 'nanoflow.action-queue.legacy-review.user-1';
    const rawA = JSON.stringify([{ action: { id: 'a' }, changed: true }]);
    const rawB = JSON.stringify([{ action: { id: 'a' }, changed: false }]);
    localStorage.setItem(reviewKey, rawA);
    const originalGetItem = localStorage.getItem.bind(localStorage);
    let reads = 0;
    const getItem = vi.spyOn(localStorage, 'getItem').mockImplementation((key: string) => {
      if (key !== reviewKey) return originalGetItem(key);
      reads += 1;
      return reads === 1 ? rawA : rawB;
    });
    try {
      await expect(exportDataSafetyPackageFromIndexedDb(db, {
        exportedAt: '2026-06-16T00:00:00.000Z',
        ownerUserId: 'user-1',
        app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
        retryQueue: [],
        actionQueue: [],
        deadLetters: [],
        conflicts: [],
      })).rejects.toThrow(/changed during scan/);
    } finally {
      getItem.mockRestore();
    }
  });

  it('exports and restores the complete owner-scoped offline command store', async () => {
    const store = createOfflineCommandStore();
    const command = createOfflineSyncCommand({
      ownerUserId: 'user-1',
      installationId: 'installation-1',
      deviceId: 'device-1',
      entityType: 'task',
      entityId: 'task-offline',
      projectId: 'project-1',
      command: 'task.update',
      intent: { field: 'content' },
      normalizedResultPatch: { id: 'task-offline', projectId: 'project-1', content: 'offline edit' },
      operationId: 'offline-op-user-1',
      nowMs: Date.parse('2026-06-16T00:00:00.000Z'),
    });
    const foreignCommand = createOfflineSyncCommand({
      ownerUserId: 'user-2',
      installationId: 'installation-2',
      deviceId: 'device-2',
      entityType: 'task',
      entityId: 'task-foreign',
      command: 'task.update',
      intent: { field: 'content' },
      normalizedResultPatch: { id: 'task-foreign', projectId: 'project-1', content: 'foreign owner data' },
      operationId: 'offline-op-user-2',
      nowMs: Date.parse('2026-06-16T00:01:00.000Z'),
    });
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    await putStoreValue(db, DB_CONFIG.stores.tasks, {
      ...task,
      id: 'task-offline',
      title: 'Authoritative task title',
      content: 'authoritative baseline',
      updatedAt: '2026-06-15T00:00:00.000Z',
    });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const writeCommand = async (envelope: typeof command): Promise<void> => {
      const result = await coordinator.commitEnvelope(
        envelope,
        envelope.normalizedResultPatch,
        undefined,
        envelope.createdAtIso,
      );
      expect(result.reconcile.applied).toBe(true);
      expect(result.command).toEqual(envelope);
    };
    await writeCommand(command);
    await writeCommand(foreignCommand);

    const pkg = await exportDataSafetyPackageFromIndexedDb(db, {
      exportedAt: '2026-06-16T00:02:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    });
    const exportedStore = (pkg.localData.meta as Record<string, unknown> | null)?.['offlineCommandStore'] as {
      ownerUserId: string;
      commands: Array<{ operationId: string; ownerUserId: string }>;
      projections: Array<{ entityId: string; ownerUserId: string; value?: unknown }>;
      audits: Array<{ operationId: string; ownerUserId: string }>;
    };
    expect(exportedStore).toMatchObject({
      ownerUserId: 'user-1',
      commands: [{ operationId: 'offline-op-user-1', ownerUserId: 'user-1' }],
      projections: [{
        entityId: 'task-offline',
        ownerUserId: 'user-1',
        value: {
          fields: expect.objectContaining({ content: 'offline edit' }),
          fieldVersions: expect.objectContaining({ content: expect.any(Object) }),
        },
      }],
      audits: [{ operationId: 'offline-op-user-1', ownerUserId: 'user-1' }],
    });
    expect(pkg.localData.tasks).toEqual([
      expect.objectContaining({
        id: 'task-offline',
        projectId: 'project-1',
        title: 'Authoritative task title',
        content: 'offline edit',
        updatedAt: command.createdAtIso,
      }),
    ]);
    expect(pkg.localState.retryQueue).toEqual([]);
    expect(pkg.syncSnapshot.syncState.pendingCount).toBe(1);
    expect(pkg.syncSnapshot.queueCounts.retryQueue).toBe(pkg.localState.retryQueue.length);
    expect(pkg.syncSnapshot.queueCounts.retryQueue).toBe(0);
    expect(pkg.replayPlan.summary.retryQueue).toBe(0);

    const restore = await restoreDataSafetyPackageToIndexedDb(db, pkg);
    expect(restore.success).toBe(true);
    const restoredOwner = await store.exportOwner('user-1');
    const preservedForeignOwner = await store.exportOwner('user-2');
    expect(restoredOwner.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ operationId: 'offline-op-user-1', ownerUserId: 'user-1', command }),
    ]));
    expect(restoredOwner.projections).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityId: 'task-offline', ownerUserId: 'user-1' }),
    ]));
    expect(preservedForeignOwner.commands).toEqual([
      expect.objectContaining({ operationId: 'offline-op-user-2', ownerUserId: 'user-2' }),
    ]);
    expect(restoredOwner.commands.some(item => item.ownerUserId !== 'user-1')).toBe(false);
  });

  it('exports malformed command-store evidence verbatim while restore extraction rejects it', async () => {
    const rawRecord = {
      key: 'user-1:command:corrupt-op',
      ownerUserId: 'user-1',
      operationId: 'corrupt-op',
      entityType: 'task',
      entityId: 'task-1',
      command: { type: 'task.update' },
      status: 'corrupt-status',
      createdAt: '2026-06-16T00:00:00.000Z',
      updatedAt: '2026-06-16T00:00:00.000Z',
      schemaVersion: 1,
    };
    await putRawOfflineCommandRecord(rawRecord);

    const pkg = await exportMinimalDataSafetyPackage(db);
    const embedded = getEmbeddedCommandStoreExport(pkg);

    expect(embedded.commands).toEqual([rawRecord]);
    expect(JSON.stringify(embedded.commands[0])).toBe(JSON.stringify(rawRecord));
    expect(extractOfflineCommandStoreExportForRestore(pkg)).toBeNull();
  });

  it.each([
    [DB_CONFIG.stores.projects, { id: '', raw: 'invalid project' }],
    [DB_CONFIG.stores.tasks, { id: '', raw: 'invalid task' }],
    [DB_CONFIG.stores.connections, { id: '', raw: 'invalid connection' }],
    [DB_CONFIG.stores.syncCursors, { key: '', raw: 'invalid cursor' }],
    [DB_CONFIG.stores.meta, { key: 'unknown-meta', raw: 'unrepresented metadata' }],
  ])('preserves unrepresented current primary rows in %s before any replacement', async (storeName, raw) => {
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    const pkg = await exportMinimalDataSafetyPackage(db);
    await putStoreValue(db, storeName, raw);
    const before = await getAllStoreValues(db, storeName);
    const transaction = vi.spyOn(db, 'transaction');
    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);
    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toMatch(/current primary.*cannot safely restore/i);
    expect(transaction.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(false);
    expect(localStorage.getItem(DATA_SAFETY_RESTORE_MARKER_STORAGE_KEY_PREFIX + '.user-1')).toBeNull();
    expect(await getAllStoreValues(db, storeName)).toEqual(before);
  });

  it('aborts primary replacement on a synchronous put failure before observers see cleared data', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    await putStoreValue(db, DB_CONFIG.stores.tasks, task);
    const pkg = await exportMinimalDataSafetyPackage(db);
    pkg.localData.tasks = [{ ...task, id: 'new-task' }];
    const validPkg = buildDataSafetyExportPackage(pkg);
    let observed: Promise<unknown[]> | undefined;
    const originalPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === DB_CONFIG.stores.tasks && value?.id === 'new-task' && !observed) {
        observed = getAllStoreValues(db, DB_CONFIG.stores.tasks);
        throw new Error('forced synchronous primary put failure');
      }
      return key === undefined ? originalPut.call(this, value) : originalPut.call(this, value, key);
    });
    const result = await restoreDataSafetyPackageToIndexedDb(db, validPkg);
    expect(result.success).toBe(false);
    expect(observed).toBeDefined();
    expect(await observed).toEqual([task]);
    expect(await getAllStoreValues(db, DB_CONFIG.stores.tasks)).toEqual([task]);
  });

  it('rejects an unrestorable command-store rollback snapshot before creating a marker', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    const pkg = await exportMinimalDataSafetyPackage(db);
    const rawRecord = {
      key: 'user-1:command:corrupt-op', ownerUserId: 'user-1', operationId: 'corrupt-op',
      entityType: 'task', entityId: 'task-1', command: { type: 'task.update' },
      status: 'corrupt-status', createdAt: '2026-06-16T00:00:00.000Z',
      updatedAt: '2026-06-16T00:00:00.000Z', schemaVersion: 1,
    };
    await putRawOfflineCommandRecord(rawRecord);
    const transaction = vi.spyOn(db, 'transaction');
    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);
    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toMatch(/offline command store.*schema mismatch/i);
    expect(transaction.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(false);
    expect(localStorage.getItem(DATA_SAFETY_RESTORE_MARKER_STORAGE_KEY_PREFIX + '.user-1')).toBeNull();
    const exported = await createOfflineCommandStore().exportOwner('user-1');
    expect(exported.commands).toEqual([rawRecord]);
    await expect(getAllStoreValues<Project>(db, DB_CONFIG.stores.projects)).resolves.toEqual([project]);
  });

  it('preflights malformed embedded command-store records before marker, IndexedDB, or local-state writes', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    const pkg = await exportMinimalDataSafetyPackage(db);
    const embedded = getEmbeddedCommandStoreExport(pkg);
    embedded.projections.push({
      key: 'user-1:projection:task:wrong-task',
      ownerUserId: 'user-1',
      entityType: 'task',
      entityId: 'task-1',
      value: { fields: { id: 'task-1' }, fieldVersions: {} },
      version: 1,
      updatedAt: '2026-06-16T00:00:00.000Z',
      schemaVersion: 1,
    });
    const markerKey = `${DATA_SAFETY_RESTORE_MARKER_STORAGE_KEY_PREFIX}.user-1`;
    localStorage.removeItem(markerKey);
    const setItem = vi.spyOn(localStorage, 'setItem');
    const transaction = vi.spyOn(db, 'transaction');

    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toMatch(/offline command store/i);
    expect(setItem).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(localStorage.getItem(markerKey)).toBeNull();
    await expect(getAllStoreValues<Project>(db, DB_CONFIG.stores.projects)).resolves.toEqual([project]);
  });

  it('rejects a physical cross-owner command-store key collision before restore writes', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    const basePkg = await exportMinimalDataSafetyPackage(db);
    const embedded = getEmbeddedCommandStoreExport(basePkg);
    const collisionCommand = createOfflineSyncCommand({
      ownerUserId: 'user-1',
      installationId: 'installation-1',
      deviceId: 'device-1',
      entityType: 'task',
      entityId: 'task-1',
      projectId: 'project-1',
      command: 'task.update',
      intent: { field: 'content' },
      normalizedResultPatch: { id: 'task-1', projectId: 'project-1', content: 'collision' },
      operationId: 'collision-op',
      nowMs: Date.parse('2026-06-16T00:00:00.000Z'),
    });
    embedded.commands.push({
      key: 'user-1:command:collision-op',
      ownerUserId: 'user-1',
      operationId: 'collision-op',
      entityType: 'task',
      entityId: 'task-1',
      command: collisionCommand,
      status: 'pending',
      createdAt: '2026-06-16T00:00:00.000Z',
      updatedAt: '2026-06-16T00:00:00.000Z',
      schemaVersion: 1,
    });
    const pkg = buildOfflineCommandDataSafetyPackage({
      storeExport: embedded,
      exportedAt: basePkg.exportedAt,
      ownerUserId: 'user-1',
      app: basePkg.app,
      localData: basePkg.localData,
      localState: basePkg.localState,
      syncSnapshot: basePkg.syncSnapshot,
      replayLog: basePkg.replayLog,
      lastWriteExplain: basePkg.lastWriteExplain,
    });
    await putRawOfflineCommandRecord({
      key: 'user-1:command:collision-op',
      ownerUserId: 'user-2',
      operationId: 'foreign-operation',
      entityType: 'task',
      entityId: 'foreign-task',
      command: { type: 'task.update' },
      status: 'pending',
      createdAt: '2026-06-16T00:00:00.000Z',
      updatedAt: '2026-06-16T00:00:00.000Z',
      schemaVersion: 1,
    });
    const markerKey = `${DATA_SAFETY_RESTORE_MARKER_STORAGE_KEY_PREFIX}.user-1`;
    localStorage.removeItem(markerKey);
    const setItem = vi.spyOn(localStorage, 'setItem');
    const transaction = vi.spyOn(db, 'transaction');

    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toMatch(/restore key conflict/i);
    expect(setItem).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(localStorage.getItem(markerKey)).toBeNull();
    await expect(getAllStoreValues<Project>(db, DB_CONFIG.stores.projects)).resolves.toEqual([project]);
  });

  it('keeps malformed entity and cursor shapes with usable keys during strict export', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    await putStoreValue(db, DB_CONFIG.stores.tasks, task);
    await putStoreValue(db, DB_CONFIG.stores.connections, connection);
    await putStoreValue(db, DB_CONFIG.stores.syncCursors, cursor);
    await putStoreValue(db, DB_CONFIG.stores.projects, { id: 'project-malformed', name: 'valid id survives shape filter' });
    await putStoreValue(db, DB_CONFIG.stores.tasks, { id: 'task-malformed', content: 'valid id survives shape filter' });
    await putStoreValue(db, DB_CONFIG.stores.syncCursors, { key: 'project:user-1:project-malformed', cursor: null });

    const pkg = await exportDataSafetyPackageFromIndexedDb(db, {
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    });

    expect(pkg.localData.projects.map(item => item.id)).toEqual(['project-1', 'project-malformed']);
    expect(pkg.localData.tasks.map(item => item.id)).toEqual(['task-1', 'task-malformed']);
    expect(pkg.localData.connections.map(item => item.id)).toEqual(['connection-1']);
    expect(pkg.localData.syncCursors.map(item => item.key)).toEqual([
      'project:user-1:project-1',
      'project:user-1:project-malformed',
    ]);
  });

  it('rejects filtered primary rows and preserves their exact physical keys in raw evidence', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    await putStoreValue(db, DB_CONFIG.stores.tasks, task);
    await putStoreValue(db, DB_CONFIG.stores.connections, connection);
    await putStoreValue(db, DB_CONFIG.stores.syncCursors, cursor);
    await putStoreValue(db, DB_CONFIG.stores.meta, meta);
    const rawTransaction = db.transaction([
      DB_CONFIG.stores.projects,
      DB_CONFIG.stores.tasks,
      DB_CONFIG.stores.connections,
      DB_CONFIG.stores.syncCursors,
    ], 'readwrite');
    rawTransaction.objectStore(DB_CONFIG.stores.projects).put({ id: '', name: 'missing usable id' });
    rawTransaction.objectStore(DB_CONFIG.stores.tasks).put({ id: '', content: 'missing usable id' });
    rawTransaction.objectStore(DB_CONFIG.stores.connections).put({ id: '', source: 'task-1', target: 'task-1' });
    rawTransaction.objectStore(DB_CONFIG.stores.syncCursors).put({ key: '', cursor: {} });
    await new Promise<void>((resolve, reject) => {
      rawTransaction.oncomplete = () => resolve();
      rawTransaction.onerror = () => reject(rawTransaction.error);
      rawTransaction.onabort = () => reject(rawTransaction.error ?? new Error('transaction aborted'));
    });
    const before = await Promise.all([
      getAllStoreValues(db, DB_CONFIG.stores.projects),
      getAllStoreValues(db, DB_CONFIG.stores.tasks),
      getAllStoreValues(db, DB_CONFIG.stores.connections),
      getAllStoreValues(db, DB_CONFIG.stores.syncCursors),
    ]);

    const error = await exportDataSafetyPackageFromIndexedDb(db, {
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).code).toBe(PRIMARY_RAW_EVIDENCE_REQUIRED_CODE);
    expect((error as PrimaryRawEvidenceRequiredError).assessment.invalidEntityRowCounts).toMatchObject({
      projects: 1,
      tasks: 1,
      connections: 1,
    });
    expect((error as PrimaryRawEvidenceRequiredError).assessment.invalidCursorRowCount).toBe(1);
    const raw = await readPrimaryRawEvidence({ db });
    expect(raw.ownerProven).toBe(false);
    expect(raw.deviceScoped).toBe(true);
    expect(raw.stores.find(store => store.name === DB_CONFIG.stores.projects)?.rows)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ physicalKey: '', value: { id: '', name: 'missing usable id' } }),
      ]));
    expect(raw.stores.find(store => store.name === DB_CONFIG.stores.syncCursors)?.rows)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ physicalKey: '', value: { key: '', cursor: {} } }),
      ]));
    expect(await Promise.all([
      getAllStoreValues(db, DB_CONFIG.stores.projects),
      getAllStoreValues(db, DB_CONFIG.stores.tasks),
      getAllStoreValues(db, DB_CONFIG.stores.connections),
      getAllStoreValues(db, DB_CONFIG.stores.syncCursors),
    ])).toEqual(before);
  });

  it('rejects extra meta rows and retains their raw physical keys without mutation', async () => {
    await putStoreValue(db, DB_CONFIG.stores.meta, meta);
    await putStoreValue(db, DB_CONFIG.stores.meta, { key: 'extra-meta', raw: 'unrepresented metadata' });
    const before = await getAllStoreValues(db, DB_CONFIG.stores.meta);

    const error = await exportDataSafetyPackageFromIndexedDb(db, {
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment.unexpectedMetaRowCount).toBe(2);
    const raw = await readPrimaryRawEvidence({ db });
    expect(raw.stores.find(store => store.name === DB_CONFIG.stores.meta)?.rows)
      .toEqual([
        expect.objectContaining({ physicalKey: 'extra-meta', value: { key: 'extra-meta', raw: 'unrepresented metadata' } }),
        expect.objectContaining({ physicalKey: 'meta', value: meta }),
      ]);
    expect(await getAllStoreValues(db, DB_CONFIG.stores.meta)).toEqual(before);
  });

  it('rejects noncanonical primary key schemas and retains out-of-line physical keys in raw evidence', async () => {
    const dbName = `primary-raw-schema-${crypto.randomUUID()}`;
    const customDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(DB_CONFIG.stores.projects);
        request.result.createObjectStore(DB_CONFIG.stores.tasks, { keyPath: 'ownerUserId' });
        request.result.createObjectStore(DB_CONFIG.stores.connections, { keyPath: 'id' });
        request.result.createObjectStore(DB_CONFIG.stores.meta, { keyPath: 'key' });
        request.result.createObjectStore(DB_CONFIG.stores.syncCursors, { keyPath: 'key' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = customDb.transaction([DB_CONFIG.stores.projects, DB_CONFIG.stores.tasks], 'readwrite');
        tx.objectStore(DB_CONFIG.stores.projects).put({ name: 'date key' }, new Date('2026-12-17T00:00:00.000Z'));
        tx.objectStore(DB_CONFIG.stores.projects).put({ name: 'binary key' }, new Uint8Array([0, 1, 255]).buffer);
        tx.objectStore(DB_CONFIG.stores.tasks).put({ ownerUserId: 'user-1', id: 'task-1' });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
      });

      const error = await exportDataSafetyPackageFromIndexedDb(customDb, {
        exportedAt: '2026-06-16T00:00:00.000Z',
        ownerUserId: 'user-1',
        app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      }).then(() => null, (rejected: unknown) => rejected);

      expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
      expect((error as PrimaryRawEvidenceRequiredError).assessment.schemaMismatchStoreNames).toEqual(
        expect.arrayContaining([DB_CONFIG.stores.projects, DB_CONFIG.stores.tasks]),
      );
      const raw = await readPrimaryRawEvidence({ db: customDb });
      const projectRows = raw.stores.find(store => store.name === DB_CONFIG.stores.projects)?.rows ?? [];
      expect(projectRows).toEqual(expect.arrayContaining([
        expect.objectContaining({
          physicalKeyKind: 'date',
          physicalKey: {
            encoding: 'primary-date-key',
            encodingVersion: 1,
            milliseconds: Date.parse('2026-12-17T00:00:00.000Z'),
          },
        }),
        expect.objectContaining({
          physicalKeyKind: 'binary',
          physicalKey: expect.objectContaining({ bytes: [0, 1, 255] }),
        }),
      ]));
      expect(customDb.version).toBe(1);
    } finally {
      customDb.close();
      await new Promise<void>(resolve => {
        const request = indexedDB.deleteDatabase(dbName);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
        request.onblocked = () => resolve();
      });
    }
  });

  it('rejects foreign primary cursor and meta attribution without relabeling their raw rows', async () => {
    await putStoreValue(db, DB_CONFIG.stores.meta, {
      key: 'meta',
      lastAuthenticatedUser: { userId: 'user-2' },
    });
    await putStoreValue(db, DB_CONFIG.stores.syncCursors, {
      key: 'project:user-2:project-2',
      scope: 'project',
      userId: 'user-2',
      projectId: 'project-2',
      cursor: { updatedAt: '2026-12-17T00:00:00.000Z' },
    });
    await putStoreValue(db, DB_CONFIG.stores.syncCursors, {
      key: 'project:user-1:project-1',
      scope: 'project',
      userId: 'user-1',
      projectId: 'project-2',
      cursor: { updatedAt: '2026-12-17T00:00:00.000Z' },
    });
    const before = {
      meta: await getAllStoreValues(db, DB_CONFIG.stores.meta),
      cursors: await getAllStoreValues(db, DB_CONFIG.stores.syncCursors),
    };

    const error = await exportDataSafetyPackageFromIndexedDb(db, {
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment).toMatchObject({
      cursorOwnerMismatchRowCount: 2,
      metaOwnerMismatch: true,
    });
    const raw = await readPrimaryRawEvidence({ db });
    expect(raw.ownerProven).toBe(false);
    expect(raw.deviceScoped).toBe(true);
    expect(raw.stores.find(store => store.name === DB_CONFIG.stores.meta)?.rows)
      .toContainEqual(expect.objectContaining({
        physicalKey: 'meta',
        value: expect.objectContaining({ lastAuthenticatedUser: { userId: 'user-2' } }),
      }));
    expect(raw.stores.find(store => store.name === DB_CONFIG.stores.syncCursors)?.rows)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({
          physicalKey: 'project:user-2:project-2',
          value: expect.objectContaining({ userId: 'user-2', projectId: 'project-2' }),
        }),
        expect.objectContaining({
          physicalKey: 'project:user-1:project-1',
          value: expect.objectContaining({ userId: 'user-1', projectId: 'project-2' }),
        }),
      ]));
    expect(await getAllStoreValues(db, DB_CONFIG.stores.meta)).toEqual(before.meta);
    expect(await getAllStoreValues(db, DB_CONFIG.stores.syncCursors)).toEqual(before.cursors);
  });

  it('rejects foreign entity owner fields without mutating or relabeling rows', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, { ...project, ownerUserId: 'user-2' });
    await putStoreValue(db, DB_CONFIG.stores.tasks, { ...task, userId: 'user-1' });
    await putStoreValue(db, DB_CONFIG.stores.connections, {
      ...connection,
      ownerUserId: 'user-2',
      userId: 'user-2',
    });
    const before = {
      projects: await getAllStoreValues(db, DB_CONFIG.stores.projects),
      tasks: await getAllStoreValues(db, DB_CONFIG.stores.tasks),
      connections: await getAllStoreValues(db, DB_CONFIG.stores.connections),
    };

    const error = await exportDataSafetyPackageFromIndexedDb(db, {
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment).toMatchObject({
      entityOwnerMismatchRowCounts: { projects: 1, tasks: 0, connections: 1 },
      entityProjectScopeMismatchRowCounts: { projects: 0, tasks: 0, connections: 0 },
      metaOwnerMismatch: false,
    });
    expect((error as PrimaryRawEvidenceRequiredError).assessment.reasons).toEqual(
      expect.arrayContaining([
        'entity-owner-mismatch:projects:1',
        'entity-owner-mismatch:connections:1',
      ]),
    );
    const raw = await readPrimaryRawEvidence({ db });
    expect(raw.stores.find(store => store.name === DB_CONFIG.stores.projects)?.rows)
      .toContainEqual(expect.objectContaining({
        value: expect.objectContaining({ id: 'project-1', ownerUserId: 'user-2' }),
      }));
    expect(await getAllStoreValues(db, DB_CONFIG.stores.projects)).toEqual(before.projects);
    expect(await getAllStoreValues(db, DB_CONFIG.stores.tasks)).toEqual(before.tasks);
    expect(await getAllStoreValues(db, DB_CONFIG.stores.connections)).toEqual(before.connections);
  });

  it('rejects entity and cursor project scopes outside captured project rows', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, { ...project, ownerUserId: 'user-1' });
    await putStoreValue(db, DB_CONFIG.stores.tasks, {
      ...task,
      id: 'task-foreign-scope',
      userId: 'user-1',
      projectId: 'project-foreign',
    });
    await putStoreValue(db, DB_CONFIG.stores.connections, {
      ...connection,
      ownerUserId: 'user-1',
      projectId: 'project-1',
    });
    await putStoreValue(db, DB_CONFIG.stores.syncCursors, {
      key: 'project:user-1:project-foreign',
      scope: 'project',
      userId: 'user-1',
      projectId: 'project-foreign',
      cursor: { updatedAt: '2026-12-17T00:00:00.000Z', entityType: 'task', id: 'task-1' },
      committedAt: '2026-12-17T00:00:01.000Z',
    });
    const before = {
      tasks: await getAllStoreValues(db, DB_CONFIG.stores.tasks),
      cursors: await getAllStoreValues(db, DB_CONFIG.stores.syncCursors),
    };

    const error = await exportDataSafetyPackageFromIndexedDb(db, {
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    }).then(() => null, (rejected: unknown) => rejected);

    expect(error).toBeInstanceOf(PrimaryRawEvidenceRequiredError);
    expect((error as PrimaryRawEvidenceRequiredError).assessment).toMatchObject({
      entityOwnerMismatchRowCounts: { projects: 0, tasks: 0, connections: 0 },
      entityProjectScopeMismatchRowCounts: { projects: 0, tasks: 1, connections: 0 },
      cursorOwnerMismatchRowCount: 0,
      cursorProjectScopeMismatchRowCount: 1,
    });
    expect((error as PrimaryRawEvidenceRequiredError).assessment.reasons).toEqual(
      expect.arrayContaining([
        'entity-project-scope-mismatch:tasks:1',
        'cursor-project-scope-mismatch:1',
      ]),
    );
    const raw = await readPrimaryRawEvidence({ db });
    expect(raw.stores.find(store => store.name === DB_CONFIG.stores.tasks)?.rows)
      .toContainEqual(expect.objectContaining({
        value: expect.objectContaining({ projectId: 'project-foreign' }),
      }));
    expect(raw.stores.find(store => store.name === DB_CONFIG.stores.syncCursors)?.rows)
      .toContainEqual(expect.objectContaining({
        physicalKey: 'project:user-1:project-foreign',
      }));
    expect(await getAllStoreValues(db, DB_CONFIG.stores.tasks)).toEqual(before.tasks);
    expect(await getAllStoreValues(db, DB_CONFIG.stores.syncCursors)).toEqual(before.cursors);
  });

  it('validates before restore and keeps IndexedDB unchanged when the package is invalid', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, project);
    const invalidPackage = { schemaVersion: '0.0.0' } as unknown as DataSafetyExportPackage;

    const result = await restoreDataSafetyPackageToIndexedDb(db, invalidPackage);

    expect(result.success).toBe(false);
    expect(result.errors).toContain('schemaVersion must be 1.0.0');
    await expect(getAllStoreValues<Project>(db, DB_CONFIG.stores.projects)).resolves.toEqual([project]);
  });

  it('restores a valid package into IndexedDB without ID remapping', async () => {
    await putStoreValue(db, DB_CONFIG.stores.projects, { ...project, name: 'stale local project' });
    const retryQueueItem = {
      id: 'retry-1',
      operationId: 'op-retry-1',
      type: 'task',
      operation: 'upsert',
      data: task,
      retryCount: 1,
      createdAt: 1781539200000,
      sourceUserId: 'user-1',
      projectId: 'project-1',
    };
    const actionQueueItem = {
      id: 'action-1',
      operationId: 'op-action-1',
      entityType: 'task',
      entityId: 'task-1',
      type: 'update',
      payload: { taskId: 'task-1', projectId: 'project-1', task },
      retryCount: 0,
      timestamp: 1781539200000,
    };
    const deadLetterItem = {
      action: actionQueueItem,
      failedAt: '2026-06-16T00:00:00.000Z',
      reason: 'test dead letter',
    };
    const existingReviewItem = {
      item: {
        id: 'retry-review-existing',
        operationId: 'operation-review-existing',
        sourceUserId: 'user-1',
        type: 'task',
        operation: 'upsert',
        data: { id: 'task-review-existing', content: 'existing review' },
        retryCount: 3,
        createdAt: 1781539100000,
      },
      reason: 'existing terminal outcome',
      quarantinedAt: '2026-06-15T23:58:00.000Z',
      ownerUserId: 'user-1',
    };
    const incomingReviewItem = {
      item: {
        id: 'retry-review-backup',
        operationId: 'operation-review-backup',
        sourceUserId: 'user-1',
        type: 'task',
        operation: 'upsert',
        data: { id: 'task-review-backup', content: 'backup review' },
        retryCount: 3,
        createdAt: 1781539200000,
      },
      reason: 'backup terminal outcome',
      quarantinedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
    };
    const foreignReviewItem = {
      item: {
        id: 'retry-review-foreign',
        operationId: 'operation-review-foreign',
        sourceUserId: 'user-2',
        type: 'task',
        operation: 'upsert',
        data: { id: 'task-review-foreign', content: 'foreign review' },
        retryCount: 3,
        createdAt: 1781539200000,
      },
      reason: 'foreign owner review',
      quarantinedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-2',
    };
    const archiveMarkBase = {
      operationId: 'operation-review-existing',
      id: 'retry-review-existing',
      reason: 'existing terminal outcome',
      quarantinedAt: '2026-06-15T23:58:00.000Z',
      archivedAt: '2026-06-16T00:30:00.000Z',
      exportToken: 'export-token-existing',
      exportedAt: '2026-06-16T00:20:00.000Z',
    };
    const existingArchiveMark = { ...archiveMarkBase, evidenceDigest: `sha256:${'1'.repeat(64)}` };
    const incomingArchiveMark = {
      ...archiveMarkBase,
      evidenceDigest: `sha256:${'2'.repeat(64)}`,
      exportToken: 'export-token-backup',
      id: 'retry-review-backup',
      operationId: 'operation-review-backup',
    };
    const foreignArchiveMark = {
      ...archiveMarkBase,
      evidenceDigest: `sha256:${'3'.repeat(64)}`,
      exportToken: 'export-token-foreign',
      id: 'retry-review-foreign',
    };
    localStorage.setItem(
      'nanoflow.retry-queue.legacy-review.user-1',
      JSON.stringify([existingReviewItem]),
    );
    localStorage.setItem(
      'nanoflow.retry-queue.legacy-review.user-2',
      JSON.stringify([foreignReviewItem]),
    );
    localStorage.setItem('nanoflow.retry-queue.legacy-review-archive.user-1', JSON.stringify({
      schemaVersion: 1, marks: [existingArchiveMark],
    }));
    localStorage.setItem('nanoflow.retry-queue.legacy-review-archive.user-2', JSON.stringify({
      schemaVersion: 1, marks: [foreignArchiveMark],
    }));
    const replayEntry: DataSafetyReplayEntry = {
      operationId: 'op-retry-1',
      entityType: 'task',
      entityId: 'task-1',
      operation: 'upsert',
      sourceUserId: 'user-1',
      localCommittedAt: 1781539200000,
      baseUpdatedAt: '2026-01-02T00:00:00.000Z',
      queue: { enteredRetryQueue: true, retryCount: 1 },
      rpc: { status: 'unauthorized', reason: 'offline_restore_replay_pending' },
      lww: { decision: 'unknown', reason: 'retryQueue' },
      lastSyncTime: { before: meta.lastSyncTime, after: meta.lastSyncTime, advanced: false },
    };
    const lastWriteExplain: DataSafetyLastWriteExplain = {
      operationId: 'op-retry-1',
      actor: { sourceUserId: 'user-1' },
      entity: { type: 'task', id: 'task-1' },
      operation: 'upsert',
      localTimestamp: 1781539200000,
      updatedAtBaseline: '2026-01-02T00:00:00.000Z',
      beforeVersion: '2026-01-02T00:00:00.000Z',
      afterVersion: '2026-01-02T00:00:00.000Z',
      queueResult: { enteredRetryQueue: true, retryCount: 1 },
      rpcResult: { status: 'unauthorized', reason: 'offline_restore_replay_pending' },
      lwwDecision: { decision: 'unknown', reason: 'retryQueue' },
      lastSyncTime: { before: meta.lastSyncTime, after: meta.lastSyncTime, advanced: false },
    };
    const pkg = buildDataSafetyExportPackage({
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      localData: {
        projects: [project],
        tasks: [task],
        connections: [connection],
        syncCursors: [cursor],
        meta,
      },
      localState: {
        retryQueue: [retryQueueItem],
        legacyRetryReview: [incomingReviewItem],
        legacyRetryReviewArchive: [incomingArchiveMark],
        actionQueue: [actionQueueItem],
        deadLetters: [deadLetterItem],
        conflicts: [],
        taskTombstones: {},
        connectionTombstones: [],
      },
      syncSnapshot: {
        syncState: { lastSyncTime: meta.lastSyncTime, pendingCount: 2 },
        projectCursors: [{ projectId: 'project-1', userId: 'user-1', cursor: cursor.cursor }],
        queueCounts: { retryQueue: 1, actionQueue: 1, deadLetters: 1 },
      },
      replayLog: [replayEntry],
      lastWriteExplain,
    });

    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);

    expect(result.success).toBe(true);
    expect(result.plan.idRemappingRequired).toBe(false);
    await expect(getAllStoreValues<Project>(db, DB_CONFIG.stores.projects)).resolves.toEqual([project]);
    await expect(getAllStoreValues<Task>(db, DB_CONFIG.stores.tasks)).resolves.toEqual([task]);
    await expect(getAllStoreValues<Connection>(db, DB_CONFIG.stores.connections)).resolves.toEqual([connection]);
    await expect(getAllStoreValues<Record<string, unknown>>(db, DB_CONFIG.stores.syncCursors)).resolves.toEqual([cursor]);
    await expect(getStoreValue(db, DB_CONFIG.stores.meta, 'meta')).resolves.toEqual(meta);
    retryDb = await openRetryQueueDatabase();
    await expect(getAllStoreValues(retryDb, 'offline_mutation_queue')).resolves.toEqual([retryQueueItem]);
    expect(JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? '{}')).toMatchObject({
      version: 1,
      items: [retryQueueItem],
    });
    expect(JSON.parse(localStorage.getItem('nanoflow.retry-queue.legacy-review.user-1') ?? '[]'))
      .toEqual([existingReviewItem, incomingReviewItem]);
    expect(JSON.parse(localStorage.getItem('nanoflow.retry-queue.legacy-review.user-2') ?? '[]'))
      .toEqual([foreignReviewItem]);
    expect(JSON.parse(localStorage.getItem('nanoflow.retry-queue.legacy-review-archive.user-1') ?? '{}'))
      .toMatchObject({ schemaVersion: 1, marks: [existingArchiveMark, incomingArchiveMark] });
    expect(JSON.parse(localStorage.getItem('nanoflow.retry-queue.legacy-review-archive.user-2') ?? '{}'))
      .toMatchObject({ schemaVersion: 1, marks: [foreignArchiveMark] });
    expect(JSON.parse(localStorage.getItem('nanoflow.action-queue.user-1') ?? '[]')).toEqual([actionQueueItem]);
    queueBackupDb = await openQueueBackupDatabase();
    await expect(getStoreValue(queueBackupDb, 'queue-backup', 'queue-backup:user-1')).resolves.toMatchObject({
      ownerUserId: 'user-1',
      actions: [actionQueueItem],
    });
    await expect(getStoreValue(queueBackupDb, 'queue-backup', 'dead-letter-backup:user-1')).resolves.toMatchObject({
      ownerUserId: 'user-1',
      deadLetters: [deadLetterItem],
    });
    expect(JSON.parse(localStorage.getItem('nanoflow.dead-letter-queue.user-1') ?? '[]')).toEqual([deadLetterItem]);
    expect(JSON.parse(localStorage.getItem('nanoflow.data-safety-audit.user-1') ?? '{}')).toMatchObject({
      replayLog: [replayEntry],
      lastWriteExplain,
    });
  });

  it('restores project-scoped tombstones while preserving unrelated projects', async () => {
    localStorage.setItem('nanoflow.local-tombstones', JSON.stringify({
      'project-1': { 'task-old': 100 },
      'project-2': { 'task-keep': 150 },
    }));
    localStorage.setItem('nanoflow.local-connection-tombstones', JSON.stringify([
      { projectId: 'project-1', id: 'connection-old', timestamp: 100 },
      { projectId: 'project-2', id: 'connection-keep', timestamp: 150 },
    ]));
    const pkg = buildDataSafetyExportPackage({
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      localData: {
        projects: [project],
        tasks: [task],
        connections: [connection],
        syncCursors: [cursor],
        meta,
      },
      localState: {
        retryQueue: [],
        actionQueue: [],
        deadLetters: [],
        conflicts: [],
        taskTombstones: {
          'project-1': { 'task-deleted': 200 },
        },
        connectionTombstones: [{
          projectId: 'project-1',
          id: 'connection-deleted',
          timestamp: 200,
        }],
      },
      syncSnapshot: {
        syncState: { lastSyncTime: meta.lastSyncTime, pendingCount: 0 },
        projectCursors: [{ projectId: 'project-1', userId: 'user-1', cursor: cursor.cursor }],
        queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
      },
      replayLog: [],
      lastWriteExplain: null,
    });

    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);

    expect(result.success).toBe(true);
    expect(JSON.parse(localStorage.getItem('nanoflow.local-tombstones') ?? '{}')).toEqual({
      'project-1': { 'task-deleted': 200 },
      'project-2': { 'task-keep': 150 },
    });
    expect(JSON.parse(localStorage.getItem('nanoflow.local-connection-tombstones') ?? '[]')).toEqual([
      { projectId: 'project-2', id: 'connection-keep', timestamp: 150 },
      {
        projectId: 'project-1',
        id: 'connection-deleted',
        connectionId: 'connection-deleted',
        timestamp: 200,
      },
    ]);
  });

  it('preserves the original RetryQueue operationId across both durable replay stores', async () => {
    const retryQueueItem = {
      id: 'legacy-retry-1',
      operationId: 'legacy-operation-id',
      type: 'task',
      operation: 'upsert',
      data: task,
      retryCount: 0,
      createdAt: 1781539200000,
      sourceUserId: 'user-1',
      projectId: 'project-1',
    };
    const pkg = buildDataSafetyExportPackage({
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      localData: {
        projects: [project],
        tasks: [task],
        connections: [connection],
        syncCursors: [cursor],
        meta,
      },
      localState: {
        retryQueue: [retryQueueItem],
        actionQueue: [],
        deadLetters: [],
        conflicts: [],
        taskTombstones: {},
        connectionTombstones: [],
      },
      syncSnapshot: {
        syncState: { lastSyncTime: meta.lastSyncTime, pendingCount: 1 },
        projectCursors: [{ projectId: 'project-1', userId: 'user-1', cursor: cursor.cursor }],
        queueCounts: { retryQueue: 1, actionQueue: 0, deadLetters: 0 },
      },
      replayLog: [],
      lastWriteExplain: null,
    });

    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);

    expect(result.success).toBe(true);
    retryDb = await openRetryQueueDatabase();
    const [idbItem] = await getAllStoreValues<typeof retryQueueItem>(retryDb, 'offline_mutation_queue');
    const localStorageItems = JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? '{}').items;
    expect(idbItem.operationId).toBe(retryQueueItem.operationId);
    expect(localStorageItems).toEqual([
      expect.objectContaining({
        id: retryQueueItem.id,
        operationId: retryQueueItem.operationId,
      }),
    ]);
  });

  it('restoring one owner RetryQueue should replace only that owner and preserve other owners', async () => {
    const ownerAOld = {
      id: 'retry-owner-a-old',
      operationId: createDerivedSyncOperationId('retry-owner-a-old', 'test'),
      type: 'task',
      operation: 'upsert',
      data: { id: 'task-owner-a-old' },
      retryCount: 1,
      createdAt: 1781539200000,
      sourceUserId: 'user-1',
      projectId: 'project-owner-a',
    };
    const ownerBPending = {
      id: 'retry-owner-b-pending',
      operationId: createDerivedSyncOperationId('retry-owner-b-pending', 'test'),
      type: 'task',
      operation: 'upsert',
      data: { id: 'task-owner-b-pending' },
      retryCount: 2,
      createdAt: 1781539200001,
      sourceUserId: 'user-2',
      projectId: 'project-owner-b',
    };
    const ownerANew = {
      id: 'retry-owner-a-new',
      operationId: createDerivedSyncOperationId('retry-owner-a-new', 'test'),
      type: 'task',
      operation: 'upsert',
      data: { ...task, id: 'task-owner-a-new', projectId: 'project-owner-a' },
      retryCount: 0,
      createdAt: 1781539200002,
      sourceUserId: 'user-1',
      projectId: 'project-owner-a',
    };
    retryDb = await openRetryQueueDatabase();
    await putStoreValue(retryDb, 'offline_mutation_queue', ownerAOld);
    await putStoreValue(retryDb, 'offline_mutation_queue', ownerBPending);
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
      version: 1,
      items: [ownerAOld, ownerBPending],
      savedAt: 1781539200001,
    }));
    const pkg = buildDataSafetyExportPackage({
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      localData: {
        projects: [project],
        tasks: [task],
        connections: [connection],
        syncCursors: [cursor],
        meta,
      },
      localState: {
        retryQueue: [ownerANew],
        actionQueue: [],
        deadLetters: [],
        conflicts: [],
        taskTombstones: {},
        connectionTombstones: [],
      },
      syncSnapshot: {
        syncState: { lastSyncTime: meta.lastSyncTime, pendingCount: 1 },
        projectCursors: [{ projectId: 'project-1', userId: 'user-1', cursor: cursor.cursor }],
        queueCounts: { retryQueue: 1, actionQueue: 0, deadLetters: 0 },
      },
      replayLog: [],
      lastWriteExplain: null,
    });

    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);

    expect(result.success).toBe(true);
    await expect(getAllStoreValues(retryDb, 'offline_mutation_queue')).resolves.toEqual(
      expect.arrayContaining([ownerANew, ownerBPending]),
    );
    expect(await getAllStoreValues(retryDb, 'offline_mutation_queue')).toHaveLength(2);
    const localStorageItems = JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? '{}').items;
    expect(localStorageItems).toEqual(expect.arrayContaining([ownerANew, ownerBPending]));
    expect(localStorageItems).toHaveLength(2);
  });

  it('preserves the original ActionQueue operationId across both durable replay stores', async () => {
    const legacyActionQueueItem = {
      id: 'legacy-action-string-operation-id',
      operationId: 'legacy-action-operation-id',
      entityType: 'task',
      entityId: 'task-1',
      type: 'update',
      payload: { taskId: 'task-1', projectId: 'project-1', task },
      retryCount: 1,
      timestamp: 1781539200001,
    };
    const pkg = buildDataSafetyExportPackage({
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      localData: {
        projects: [project],
        tasks: [task],
        connections: [connection],
        syncCursors: [cursor],
        meta,
      },
      localState: {
        retryQueue: [],
        actionQueue: [legacyActionQueueItem],
        deadLetters: [],
        conflicts: [],
        taskTombstones: {},
        connectionTombstones: [],
      },
      syncSnapshot: {
        syncState: { lastSyncTime: meta.lastSyncTime, pendingCount: 1 },
        projectCursors: [{ projectId: 'project-1', userId: 'user-1', cursor: cursor.cursor }],
        queueCounts: { retryQueue: 0, actionQueue: 1, deadLetters: 0 },
      },
      replayLog: [],
      lastWriteExplain: null,
    });

    const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);

    expect(result.success).toBe(true);
    queueBackupDb = await openQueueBackupDatabase();
    const queueBackup = await getStoreValue<{ actions: typeof legacyActionQueueItem[] }>(
      queueBackupDb,
      'queue-backup',
      'queue-backup:user-1',
    );
    const localStorageItems = JSON.parse(localStorage.getItem('nanoflow.action-queue.user-1') ?? '[]');
    expect(queueBackup?.actions).toHaveLength(1);
    expect(localStorageItems).toEqual(queueBackup?.actions);
    expect(queueBackup?.actions[0]).toEqual(expect.objectContaining({
      id: legacyActionQueueItem.id,
      operationId: legacyActionQueueItem.operationId,
    }));
  });

  it('stops local-state restore before the next write when marker ownership is lost', async () => {
    const pkg = buildDataSafetyExportPackage({
      exportedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: 'user-1',
      app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
      localData: { projects: [project], tasks: [], connections: [], syncCursors: [], meta: null },
      localState: { retryQueue: [], actionQueue: [], deadLetters: [], conflicts: [], taskTombstones: {}, connectionTombstones: [] },
      syncSnapshot: { syncState: { lastSyncTime: null, pendingCount: 0 }, projectCursors: [], queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 } },
      replayLog: [],
      lastWriteExplain: null,
    });
    const originalSetItem = localStorage.setItem.bind(localStorage);
    let allowed = true;
    const writeSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(function (
      this: typeof localStorage,
      key: string,
      value: string,
    ) {
      if (allowed && key === 'nanoflow.retry-queue') allowed = false;
      return originalSetItem(key, value);
    });
    try {
      await expect(restoreLocalState(pkg, undefined, () => allowed))
        .rejects.toThrow(/ownership lost during local-state rollback/);
      expect(writeSpy).toHaveBeenCalled();
      expect(localStorage.getItem('nanoflow.action-queue.legacy-review.user-1')).toBeNull();
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('recovers local data and queue mirrors from a pending restore marker after an interrupted restore', async () => {
    const fixture = createInterruptedDataSafetyRestoreFixture();
    const {
      oldProject,
      oldTask,
      incomingProject,
      incomingTask,
      oldDockSnapshot,
      incomingDockSnapshot,
      oldLaunchSnapshot,
      incomingLaunchSnapshot,
      oldParkedTaskCache,
      incomingParkedTaskCache,
      oldRetryQueueItem,
      incomingRetryQueueItem,
      oldActionQueueItem,
      incomingActionQueueItem,
      oldDeadLetterItem,
      incomingDeadLetterItem,
      oldTaskTombstonesRaw,
      oldConnectionTombstonesRaw,
    } = fixture;
    await putStoreValue(db, DB_CONFIG.stores.projects, incomingProject);
    await putStoreValue(db, DB_CONFIG.stores.tasks, incomingTask);
    retryDb = await openRetryQueueDatabase();
    await putStoreValue(retryDb, 'offline_mutation_queue', incomingRetryQueueItem);
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
      version: 1,
      items: [incomingRetryQueueItem],
      savedAt: 1781539200000,
    }));
    queueBackupDb = await openQueueBackupDatabase();
    await putStoreValue(queueBackupDb, 'queue-backup', {
      id: 'queue-backup:user-1',
      ownerUserId: 'user-1',
      actions: [incomingActionQueueItem],
      savedAt: '2026-06-16T00:00:00.000Z',
    });
    await putStoreValue(queueBackupDb, 'queue-backup', {
      id: 'dead-letter-backup:user-1',
      ownerUserId: 'user-1',
      deadLetters: [incomingDeadLetterItem],
      savedAt: '2026-06-16T00:00:00.000Z',
    });
    localStorage.setItem('nanoflow.action-queue.user-1', JSON.stringify([incomingActionQueueItem]));
    localStorage.setItem('nanoflow.dead-letter-queue.user-1', JSON.stringify([incomingDeadLetterItem]));
    localStorage.setItem('nanoflow.data-safety-audit.user-1', JSON.stringify({
      replayLog: [{ operationId: 'incoming-audit' }],
      lastWriteExplain: null,
    }));
    localStorage.setItem('nanoflow.local-tombstones', JSON.stringify({
      'project-1': { 'incoming-task-tombstone': 1781539200000 },
    }));
    localStorage.setItem('nanoflow.local-connection-tombstones', JSON.stringify([
      { projectId: 'project-1', id: 'incoming-connection-tombstone', timestamp: 1781539200000 },
    ]));
    localStorage.setItem(`${PARKING_CONFIG.DOCK_SNAPSHOT_STORAGE_KEY}.user-1`, incomingDockSnapshot.localStorage);
    await setKeyvalValue('nanoflow.focus-session.v5.user-1', incomingDockSnapshot.indexedDb);
    localStorage.setItem('nanoflow.launch-snapshot.v1', incomingLaunchSnapshot.v1);
    localStorage.setItem('nanoflow.launch-snapshot.v2', incomingLaunchSnapshot.v2);
    await seedInterruptedRestoreParkedTaskCache(incomingParkedTaskCache.entries, incomingParkedTaskCache.syncMetadata);
    localStorage.setItem(`${DATA_SAFETY_RESTORE_MARKER_STORAGE_KEY_PREFIX}.user-1`, JSON.stringify({
      schemaVersion: 1,
      ownerUserId: 'user-1',
      createdAt: '2026-06-16T00:00:00.000Z',
      primaryStoreSnapshot: {
        projects: [oldProject],
        tasks: [oldTask],
        connections: [],
        syncCursors: [],
        meta,
      },
      localStateSnapshot: {
        retryQueueIndexedDbItems: [oldRetryQueueItem],
        retryQueueLocalStorageValue: JSON.stringify({
          version: 1,
          items: [oldRetryQueueItem],
          savedAt: 1781539100000,
        }),
        actionQueueBackupRecord: {
          id: 'queue-backup:user-1',
          ownerUserId: 'user-1',
          actions: [oldActionQueueItem],
          savedAt: '2026-06-15T00:00:00.000Z',
        },
        actionQueueLocalStorageValue: JSON.stringify([oldActionQueueItem]),
        deadLetterBackupRecord: {
          id: 'dead-letter-backup:user-1',
          ownerUserId: 'user-1',
          deadLetters: [oldDeadLetterItem],
          savedAt: '2026-06-15T00:00:00.000Z',
        },
        deadLetterLocalStorageValue: JSON.stringify([oldDeadLetterItem]),
        auditLocalStorageValue: JSON.stringify({
          replayLog: [{ operationId: 'old-audit' }],
          lastWriteExplain: null,
        }),
        taskTombstonesLocalStorageValue: oldTaskTombstonesRaw,
        connectionTombstonesLocalStorageValue: oldConnectionTombstonesRaw,
        dockSnapshotRestoreSnapshot: {
          present: true,
          localStorage: oldDockSnapshot.localStorage,
          indexedDb: oldDockSnapshot.indexedDb,
        },
        launchSnapshotRestoreSnapshot: {
          present: true,
          v1: oldLaunchSnapshot.v1,
          v2: oldLaunchSnapshot.v2,
        },
        parkedTaskCacheRestoreSnapshot: {
          present: true,
          entries: oldParkedTaskCache.entries,
          syncMetadata: oldParkedTaskCache.syncMetadata,
        },
      },
    }));

    const result = await recoverInterruptedDataSafetyRestoreFromIndexedDb(db, 'user-1');

    expect(result).toEqual({ recovered: true, errors: [] });
    await expect(getAllStoreValues<Project>(db, DB_CONFIG.stores.projects)).resolves.toEqual([oldProject]);
    await expect(getAllStoreValues<Task>(db, DB_CONFIG.stores.tasks)).resolves.toEqual([oldTask]);
    await expect(getAllStoreValues(retryDb, 'offline_mutation_queue')).resolves.toEqual([oldRetryQueueItem]);
    expect(JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? '{}')).toMatchObject({
      items: [oldRetryQueueItem],
    });
    await expect(getStoreValue(queueBackupDb, 'queue-backup', 'queue-backup:user-1')).resolves.toMatchObject({
      actions: [oldActionQueueItem],
    });
    expect(JSON.parse(localStorage.getItem('nanoflow.action-queue.user-1') ?? '[]')).toEqual([oldActionQueueItem]);
    await expect(getStoreValue(queueBackupDb, 'queue-backup', 'dead-letter-backup:user-1')).resolves.toMatchObject({
      deadLetters: [oldDeadLetterItem],
    });
    expect(JSON.parse(localStorage.getItem('nanoflow.dead-letter-queue.user-1') ?? '[]')).toEqual([oldDeadLetterItem]);
    expect(JSON.parse(localStorage.getItem('nanoflow.data-safety-audit.user-1') ?? '{}')).toMatchObject({
      replayLog: [{ operationId: 'old-audit' }],
    });
    expect(localStorage.getItem('nanoflow.local-tombstones')).toBe(oldTaskTombstonesRaw);
    expect(localStorage.getItem('nanoflow.local-connection-tombstones')).toBe(oldConnectionTombstonesRaw);
    expect(localStorage.getItem(`${PARKING_CONFIG.DOCK_SNAPSHOT_STORAGE_KEY}.user-1`))
      .toBe(oldDockSnapshot.localStorage);
    expect(await readInterruptedRestoreDockSnapshot()).toEqual(oldDockSnapshot.indexedDb);
    expect(localStorage.getItem('nanoflow.launch-snapshot.v1')).toBe(oldLaunchSnapshot.v1);
    expect(localStorage.getItem('nanoflow.launch-snapshot.v2')).toBe(oldLaunchSnapshot.v2);
    expect(await readInterruptedRestoreParkedTaskCache()).toEqual({
      entries: oldParkedTaskCache.entries,
      syncMetadata: oldParkedTaskCache.syncMetadata,
    });
    expect(localStorage.getItem(`${DATA_SAFETY_RESTORE_MARKER_STORAGE_KEY_PREFIX}.user-1`)).toBeNull();
  });
});

async function exportMinimalDataSafetyPackage(db: IDBDatabase): Promise<DataSafetyExportPackage> {
  await putStoreValue(db, DB_CONFIG.stores.meta, meta);
  return await exportDataSafetyPackageFromIndexedDb(db, {
    exportedAt: '2026-06-16T00:02:00.000Z',
    ownerUserId: 'user-1',
    app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
  });
}

function getEmbeddedCommandStoreExport(
  pkg: DataSafetyExportPackage,
): OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown> {
  const metaRecord = pkg.localData.meta as { offlineCommandStore?: unknown } | null;
  const embedded = metaRecord?.offlineCommandStore;
  if (!embedded || typeof embedded !== 'object' || Array.isArray(embedded)) {
    throw new Error('test package did not include an embedded offline command store');
  }
  return embedded as OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown>;
}

function putRawOfflineCommandRecord(record: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(OFFLINE_COMMAND_STORE_DB_NAME, 2);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      for (const storeName of Object.values(OFFLINE_COMMAND_STORE_NAMES)) {
        if (!request.result.objectStoreNames.contains(storeName)) {
          request.result.createObjectStore(storeName, { keyPath: 'key' });
        }
      }
    };
    request.onsuccess = () => {
      const rawDb = request.result;
      const tx = rawDb.transaction(OFFLINE_COMMAND_STORE_NAMES.commands, 'readwrite');
      tx.objectStore(OFFLINE_COMMAND_STORE_NAMES.commands).put(record);
      tx.oncomplete = () => { rawDb.close(); resolve(); };
      tx.onerror = () => { rawDb.close(); reject(tx.error); };
      tx.onabort = () => { rawDb.close(); reject(tx.error ?? new Error('raw command-store transaction aborted')); };
    };
  });
}

function makeLaunchSnapshotFixture(ownerUserId: string, savedAt: string): {
  v1: string;
  v2: string;
} {
  const common = {
    userId: ownerUserId,
    savedAt,
    activeProjectId: 'project-1',
    lastActiveView: 'text',
    theme: 'default',
    colorMode: 'light',
    projects: [],
  };
  return {
    v1: JSON.stringify({ version: 1, ...common }),
    v2: JSON.stringify({
      version: 2,
      ...common,
      preferredView: 'text',
      resolvedLaunchView: 'text',
      routeIntent: { kind: 'project', projectId: 'project-1', taskId: null },
      mobileDegraded: false,
      degradeReason: null,
      currentProject: null,
    }),
  };
}

registerDataSafetyRestoreRollbackSpecs();

registerDataSafetyRestoreMarkerRaceSpecs();

registerDataSafetyRetryQueueRaceSpecs();

registerDataSafetyMalformedRestoreSpecs();

registerDataSafetyConflictRestoreSpecs();

registerDataSafetyOfflineSnapshotRestoreSpecs();
