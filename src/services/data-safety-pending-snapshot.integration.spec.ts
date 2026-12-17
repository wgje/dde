import { IDBFactory } from 'fake-indexeddb';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DB_CONFIG } from '../app/core/state/persistence/indexeddb.service';
import { deleteRawIndexedDbDatabase } from '../app/core/state/persistence/backup-transaction.helpers';
import {
  exportDataSafetyPackageFromIndexedDb,
  restoreDataSafetyPackageToIndexedDb,
} from './data-safety-indexeddb-adapter';
import {
  buildDataSafetyExportPackage,
  type DataSafetyExportPackage,
} from './data-safety-package';
import { offlineSnapshotWriteOrder } from './offline-snapshot-write-order.controller';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';

const PRIMARY_DB = 'data-safety-pending-snapshot-integration-test';
const SNAPSHOT_DB = 'nanoflow-offline-snapshots';
const SNAPSHOT_STORAGE_KEY = 'nanoflow.offline-cache-v2';

interface Harness {
  db: IDBDatabase;
}

let harness: Harness | null = null;

function openPrimary(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const store of [DB_CONFIG.stores.projects, DB_CONFIG.stores.tasks,
        DB_CONFIG.stores.connections]) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(DB_CONFIG.stores.meta)) {
        db.createObjectStore(DB_CONFIG.stores.meta, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(DB_CONFIG.stores.syncCursors)) {
        db.createObjectStore(DB_CONFIG.stores.syncCursors, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

/**
 * Uses the test environment's shared fake IndexedDB with unique, freshly-deleted databases per test.
 * Never swaps globalThis.indexedDB: under isolate:false that would contaminate other spec files.
 */
async function createHarness(): Promise<Harness> {
  await deleteRawIndexedDbDatabase(PRIMARY_DB).catch(() => undefined);
  await deleteRawIndexedDbDatabase(SNAPSHOT_DB).catch(() => undefined);
  const db = await openPrimary(indexedDB, PRIMARY_DB);
  return { db };
}

function put(db: IDBDatabase, store: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
  });
}

function readAll(db: IDBDatabase, store: string): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const request = tx.objectStore(store).getAll();
    request.onsuccess = () => resolve(request.result ?? []);
    request.onerror = () => reject(request.error);
  });
}

function owner(tag: string): string {
  return `synthetic-${tag}-${randomUUID()}`;
}

function projectRow(ownerUserId: string, name: string) {
  return {
    id: randomUUID(), name, description: '', createdDate: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z', tasks: [], connections: [], ownerUserId,
  };
}

function taskRow(ownerUserId: string, projectId: string, content: string) {
  return {
    id: randomUUID(), title: content, content, stage: null, parentId: null, order: 0, rank: 0,
    status: 'active', x: 0, y: 0, displayId: 'T1', projectId, ownerUserId,
    createdDate: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z',
  };
}

function snapshotPayload(ownerUserId: string, savedAt: string, content: string): string {
  return JSON.stringify({
    ownerUserId, savedAt, version: 2,
    projects: [{
      id: randomUUID(), name: content, tasks: [{ id: randomUUID(), content }], connections: [],
    }],
  });
}

function pendingRecord(ownerUserId: string, savedAt = '2026-12-06T00:00:00.000Z', content = 'pending body') {
  return {
    id: randomUUID(), ownerUserId, savedAt, payload: snapshotPayload(ownerUserId, savedAt, content),
    state: 'failed' as const, reason: 'write-failed' as const,
  };
}

async function exportPackage(db: IDBDatabase, ownerUserId: string): Promise<DataSafetyExportPackage> {
  return await exportDataSafetyPackageFromIndexedDb(db, {
    exportedAt: '2026-12-06T00:00:00.000Z',
    ownerUserId,
    app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    retryQueue: [], actionQueue: [], deadLetters: [], conflicts: [],
    taskTombstones: {}, connectionTombstones: [], replayLog: [], lastWriteExplain: null,
  });
}

async function exportPackageWith(
  db: IDBDatabase,
  ownerUserId: string,
  extra: { offlineSnapshots?: DataSafetyExportPackage['localState']['offlineSnapshots'] },
): Promise<DataSafetyExportPackage> {
  return await exportDataSafetyPackageFromIndexedDb(db, {
    exportedAt: '2026-12-06T00:00:00.000Z',
    ownerUserId,
    app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    retryQueue: [], actionQueue: [], deadLetters: [], conflicts: [],
    taskTombstones: {}, connectionTombstones: [], replayLog: [], lastWriteExplain: null,
    offlineSnapshots: extra.offlineSnapshots,
  });
}

function packageFrom(pkg: DataSafetyExportPackage, patch: Partial<DataSafetyExportPackage>): DataSafetyExportPackage {
  return buildDataSafetyExportPackage({
    exportedAt: patch.exportedAt ?? pkg.exportedAt,
    ownerUserId: pkg.ownerUserId,
    app: pkg.app,
    localData: { ...pkg.localData, meta: pkg.localData.meta },
    localState: patch.localState ?? pkg.localState,
    syncSnapshot: patch.syncSnapshot ?? pkg.syncSnapshot,
    replayLog: patch.replayLog ?? pkg.replayLog,
    lastWriteExplain: patch.lastWriteExplain ?? pkg.lastWriteExplain,
  });
}

async function seedWorkingState(db: IDBDatabase, ownerUserId: string, label: string) {
  const project = projectRow(ownerUserId, `${label} project`);
  const task = taskRow(ownerUserId, project.id as string, `${label} content`);
  await put(db, DB_CONFIG.stores.projects, project);
  await put(db, DB_CONFIG.stores.tasks, task);
  await put(db, DB_CONFIG.stores.syncCursors, {
    key: `project:${ownerUserId}:${project.id}`,
    cursor: { updatedAt: '2026-12-06T00:00:00.000Z', entityType: 'task', id: task.id },
  });
  await put(db, DB_CONFIG.stores.meta, { key: 'meta', version: 3, lastSyncTime: '2026-12-06T00:00:00.000Z' });
  return { project, task };
}

async function workingSnapshot(db: IDBDatabase) {
  return {
    projects: await readAll(db, DB_CONFIG.stores.projects),
    tasks: await readAll(db, DB_CONFIG.stores.tasks),
    cursors: await readAll(db, DB_CONFIG.stores.syncCursors),
    meta: await readAll(db, DB_CONFIG.stores.meta),
  };
}

describe('pending snapshot evidence through the direct DataSafety adapter', () => {
  beforeEach(async () => {
    localStorage.clear();
    harness = await createHarness();
  });

  afterEach(async () => {
    harness?.db.close();
    harness = null;
    localStorage.clear();
    await deleteRawIndexedDbDatabase(PRIMARY_DB).catch(() => undefined);
    await deleteRawIndexedDbDatabase(SNAPSHOT_DB).catch(() => undefined);
  });

  it('exports the captured owner registry into the actual public package and keeps the legacy shape otherwise', async () => {
    const current = harness!;
    const ownerUserId = owner('export');
    const record = pendingRecord(ownerUserId);
    offlineSnapshotWriteOrder.restoreOwner(ownerUserId, [record]);
    const { project } = await seedWorkingState(current.db, ownerUserId, 'export');

    const pkg = await exportPackage(current.db, ownerUserId);

    expect(pkg.localState.offlineSnapshots).toMatchObject({
      pendingWrites: [{ id: record.id, ownerUserId, payload: record.payload, state: 'failed', reason: 'write-failed' }],
    });
    expect(pkg.localState.offlineSnapshots?.pendingWrites?.[0].payload).toBe(record.payload);
    expect(pkg.integrity.tableCounts.pendingSnapshots).toBe(1);
    expect(pkg.replayPlan.steps.filter(step => step.source === 'pendingSnapshot')).toHaveLength(1);
    expect(pkg.replayPlan.summary.inspectOnly).toBe(1);
    expect(pkg.replayPlan.summary.pendingSnapshot).toBe(1);
    // Registry is never cleared by an export.
    expect(offlineSnapshotWriteOrder.exportOwner(ownerUserId)).toHaveLength(1);
    expect(pkg.localData.projects.map(row => row.id)).toEqual([project.id]);

    current.db.close();
    await deleteRawIndexedDbDatabase(PRIMARY_DB);
    harness = await createHarness();
    const cleanOwner = owner('clean');
    const clean = await exportPackage(harness.db, cleanOwner);
    // Legacy shape preserved for an owner without working rows or pending evidence.
    expect(clean.localState.offlineSnapshots ?? null).toBeNull();
    expect(clean.integrity.tableCounts.pendingSnapshots).toBeUndefined();
    expect(clean.replayPlan.steps.some(step => step.source === 'pendingSnapshot')).toBe(false);
  });

  it('never creates the snapshot database as a read side effect of export', async () => {
    const current = harness!;
    const ownerUserId = owner('absent');
    await deleteRawIndexedDbDatabase(SNAPSHOT_DB).catch(() => undefined);
    await exportPackage(current.db, ownerUserId);
    const databases = await indexedDB.databases();
    expect(databases.some(database => database.name === SNAPSHOT_DB)).toBe(false);
  });

  it('includes the durable journal when it exists and restores it inspect-only without replay or pointer advance', async () => {
    const current = harness!;
    const ownerUserId = owner('journal');
    const savedAt = '2026-12-06T01:00:00.000Z';
    const authority = new SnapshotDurableAuthority({ indexedDB, ownerUserId });
    const candidate = {
      id: randomUUID(), ownerUserId, savedAt,
      payload: snapshotPayload(ownerUserId, savedAt, 'durable current'),
    };
    await authority.reserve(candidate);
    const committed = await authority.commit({ ownerUserId, candidateId: candidate.id });
    expect(committed.status).toBe('committed');
    const before = await authority.exportOwner(ownerUserId);
    authority.close();

    const pkg = await exportPackage(current.db, ownerUserId);
    expect(pkg.localState.offlineSnapshots?.pendingJournal).toMatchObject({
      schemaVersion: 1, ownerUserId, export: { current: { candidateId: candidate.id } },
    });
    expect(pkg.replayPlan.steps.filter(step => step.entityType === 'offline-snapshot-journal')).toHaveLength(1);

    const { project } = await seedWorkingState(current.db, ownerUserId, 'journal');
    const restore = await restoreDataSafetyPackageToIndexedDb(current.db, pkg);
    expect(restore.success).toBe(true);

    const verifier = new SnapshotDurableAuthority({ indexedDB, ownerUserId });
    const after = await verifier.exportOwner(ownerUserId);
    verifier.close();
    expect(after.current).toEqual(before.current);
    expect(after.receipts).toEqual(before.receipts);
    expect(after.snapshot).toEqual(before.snapshot);
    expect(after.candidates.map(row => row.candidateId)).toEqual(before.candidates.map(row => row.candidateId));
    expect(JSON.parse(localStorage.getItem(`${SNAPSHOT_STORAGE_KEY}.${ownerUserId}`) ?? 'null')).toBeNull();
  });

  it('imports pending evidence inspect-only with original IDs and raw bytes, leaving the working graph untouched', async () => {
    const current = harness!;
    const ownerUserId = owner('import');
    const source = projectRow(ownerUserId, 'source');
    const existing = await seedWorkingState(current.db, ownerUserId, 'current');
    const incoming = [pendingRecord(ownerUserId, undefined, 'retained evidence')];
    const pkg = packageFrom(await exportPackage(current.db, ownerUserId), {
      localState: {
        retryQueue: [], actionQueue: [], deadLetters: [], conflicts: [],
        taskTombstones: {}, connectionTombstones: [],
        offlineSnapshots: { localStorage: null, indexedDb: null, pendingWrites: incoming },
      },
    });
    expect(pkg.localState.offlineSnapshots?.pendingWrites?.[0].id).toBe(incoming[0].id);

    const restore = await restoreDataSafetyPackageToIndexedDb(current.db, pkg);

    expect(restore.success).toBe(true);
    const registry = offlineSnapshotWriteOrder.exportOwner(ownerUserId);
    expect(registry.map(record => [record.id, record.payload])).toEqual([[incoming[0].id, incoming[0].payload]]);
    const working = await workingSnapshot(current.db);
    expect(working.projects.map(row => row.id)).toEqual([existing.project.id]);
    expect(working.tasks.map(row => row.id)).toEqual([existing.task.id]);
    expect(JSON.parse(localStorage.getItem(`${SNAPSHOT_STORAGE_KEY}.${ownerUserId}`) ?? 'null')).toBeNull();
    expect(source.id).not.toBe(existing.project.id);
  });

  it('rejects malformed, foreign-scope, and same-ID-different-bytes evidence before any working-state write', async () => {
    const current = harness!;
    const ownerUserId = owner('reject');
    const existing = await seedWorkingState(current.db, ownerUserId, 'current');
    const provenance = await exportPackage(current.db, ownerUserId);

    const malformed = pendingRecord(ownerUserId);
    const malformedCase = packageFrom(provenance, {
      localState: { ...provenance.localState, offlineSnapshots: {
        localStorage: null, indexedDb: null,
        pendingWrites: [{ ...malformed, payload: '{"ownerUserId":' }],
      } },
    });
    const foreign = pendingRecord(owner('foreign'));
    const foreignCase = packageFrom(provenance, {
      localState: { ...provenance.localState, offlineSnapshots: {
        localStorage: null, indexedDb: null, pendingWrites: [foreign],
      } },
    });
    const reboundTarget = pendingRecord(ownerUserId);
    offlineSnapshotWriteOrder.restoreOwner(ownerUserId, [reboundTarget]);
    const reboundCase = packageFrom(provenance, {
      localState: { ...provenance.localState, offlineSnapshots: {
        localStorage: null, indexedDb: null,
        pendingWrites: [{ ...reboundTarget, payload: snapshotPayload(ownerUserId, reboundTarget.savedAt, 'rebound') }],
      } },
    });

    // Positive control: the same fixture shape with valid evidence must restore, so a fail-closed
    // rejection below is attributable to the evidence defect, not to the optional field being unknown.
    const validControl = packageFrom(provenance, {
      localState: { ...provenance.localState, offlineSnapshots: {
        localStorage: null, indexedDb: null, pendingWrites: [pendingRecord(ownerUserId)],
      } },
    });
    expect((await restoreDataSafetyPackageToIndexedDb(current.db, validControl)).success).toBe(true);
    offlineSnapshotWriteOrder.exportOwner(ownerUserId).forEach(record => {
      expect(record.ownerUserId).toBe(ownerUserId);
    });
    // Baseline after a legitimate restore (it rewrites the same graph and enriches meta with the
    // embedded command-store export), so negative cases below prove no further mutation occurs.
    const postControl = await workingSnapshot(current.db);
    expect(postControl.projects.map(row => row.id)).toEqual([existing.project.id]);
    expect(postControl.tasks.map(row => row.id)).toEqual([existing.task.id]);

    for (const pkg of [malformedCase, foreignCase, reboundCase]) {
      const result = await restoreDataSafetyPackageToIndexedDb(current.db, pkg);
      expect(result.success).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(await workingSnapshot(current.db)).toEqual(postControl);
      expect(JSON.parse(localStorage.getItem(`${SNAPSHOT_STORAGE_KEY}.${ownerUserId}`) ?? 'null')).toBeNull();
    }
    expect(await workingSnapshot(current.db)).toEqual(postControl);
    // Rebound attempt never overwrote the original evidence.
    expect(offlineSnapshotWriteOrder.exportOwner(ownerUserId)[0].payload).toBe(reboundTarget.payload);
  });

  it('fails closed when retained pending bytes are altered after export (checksum + binding)', async () => {
    const current = harness!;
    const ownerUserId = owner('checksum');
    const record = pendingRecord(ownerUserId);
    offlineSnapshotWriteOrder.restoreOwner(ownerUserId, [record]);
    const pkg = await exportPackage(current.db, ownerUserId);
    const tampered = structuredClone(pkg);
    (tampered.localState.offlineSnapshots!.pendingWrites![0] as { payload: string }).payload =
      snapshotPayload(ownerUserId, record.savedAt, 'tampered');

    const result = await restoreDataSafetyPackageToIndexedDb(current.db, tampered);

    expect(result.success).toBe(false);
    expect(result.errors.some(error => /checksum|different bytes/i.test(error))).toBe(true);
    expect(offlineSnapshotWriteOrder.exportOwner(ownerUserId)[0].payload).toBe(record.payload);
  });

  it('exports malformed supplied evidence verbatim instead of dropping it, then refuses to restore it', async () => {
    const current = harness!;
    const ownerUserId = owner('malformed-export');
    const { project } = await seedWorkingState(current.db, ownerUserId, 'malformed-export');
    const brokenRaw = { ...pendingRecord(ownerUserId), payload: '{"ownerUserId":' };

    const pkg = await exportPackageWith(current.db, ownerUserId, {
      offlineSnapshots: { localStorage: null, indexedDb: null, pendingWrites: [brokenRaw] },
    });

    // Exportable: raw recovery bytes survive into the package even though they are unusable as state.
    expect(pkg.localState.offlineSnapshots?.pendingWrites?.[0].payload).toBe('{"ownerUserId":');
    expect(JSON.stringify(pkg)).toContain('\\"ownerUserId\\":');

    const restore = await restoreDataSafetyPackageToIndexedDb(current.db, pkg);
    expect(restore.success).toBe(false);
    expect(restore.errors.some(error => /pendingWrites/.test(error))).toBe(true);
    expect((await workingSnapshot(current.db)).projects.map(row => row.id)).toEqual([project.id]);
  });

  it('preserves full journal metadata (receipts/journal/unreadable) in the package and reports it source-only', async () => {
    const current = harness!;
    const ownerUserId = owner('journal-meta');
    const savedAt = '2026-12-06T01:00:00.000Z';
    const authority = new SnapshotDurableAuthority({ indexedDB, ownerUserId });
    const candidate = {
      id: randomUUID(), ownerUserId, savedAt,
      payload: snapshotPayload(ownerUserId, savedAt, 'meta current'),
    };
    await authority.reserve(candidate);
    await authority.commit({ ownerUserId, candidateId: candidate.id });
    authority.close();

    // Seed a second owner-scoped unreadable row so the journal export carries one, without touching current.
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(SNAPSHOT_DB, 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('snapshots', 'readwrite');
        tx.objectStore('snapshots').put({ id: `__snapshot-authority:receipt:${ownerUserId}:broken`, kind: 'receipt', schemaVersion: 1 });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });

    const { project } = await seedWorkingState(current.db, ownerUserId, 'journal-meta');
    const pkg = await exportPackage(current.db, ownerUserId);
    const journal = pkg.localState.offlineSnapshots?.pendingJournal!;
    expect(journal.export.current?.candidateId).toBe(candidate.id);
    expect(journal.export.receipts.length).toBeGreaterThan(0);
    expect(journal.export.journal.length).toBeGreaterThan(0);
    // Unreadable raw bytes are preserved in the artifact, not silently dropped.
    expect(journal.export.unreadable.length).toBeGreaterThan(0);
    expect(journal.export.unreadable.some(row => row.key.includes('broken'))).toBe(true);

    const restore = await restoreDataSafetyPackageToIndexedDb(current.db, pkg);
    expect(restore.success).toBe(true);
    expect((await workingSnapshot(current.db)).projects.map(row => row.id)).toEqual([project.id]);

    // Restoring candidates must not advance the durable current pointer or counter.
    const verifier = new SnapshotDurableAuthority({ indexedDB, ownerUserId });
    const after = await verifier.exportOwner(ownerUserId);
    verifier.close();
    expect(after.current?.candidateId).toBe(candidate.id);
    expect(after.counter).toEqual(journal.export.counter);
    expect(after.receipts.length).toBe(journal.export.receipts.length);
    expect(after.unreadable.some(row => row.key.includes('broken'))).toBe(true);
  });

  it('keeps legacy packages without pending evidence compatible and the registry additive', async () => {
    const current = harness!;
    const ownerUserId = owner('legacy');
    const { project } = await seedWorkingState(current.db, ownerUserId, 'legacy');
    const other = pendingRecord(ownerUserId, undefined, 'other evidence');
    offlineSnapshotWriteOrder.restoreOwner(ownerUserId, [other]);
    const legacy = await exportPackage(current.db, ownerUserId);
    const first = pendingRecord(ownerUserId, '2026-12-06T02:00:00.000Z', 'first import');
    const importedPackage = packageFrom(legacy, {
      localState: { ...legacy.localState, offlineSnapshots: {
        localStorage: null, indexedDb: null, pendingWrites: [first],
      } },
    });

    const restore = await restoreDataSafetyPackageToIndexedDb(current.db, importedPackage);

    expect(restore.success).toBe(true);
    const ids = offlineSnapshotWriteOrder.exportOwner(ownerUserId).map(record => record.id).sort();
    expect(ids).toEqual([other.id, first.id].sort());
    expect((await workingSnapshot(current.db)).projects.map(row => row.id)).toEqual([project.id]);
  });
});
