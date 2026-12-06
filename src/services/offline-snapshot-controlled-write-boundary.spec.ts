import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectOfflineSnapshotService } from '../app/core/services/sync/project-offline-snapshot.service';
import type { Project } from '../models';
import { AuthService } from './auth.service';
import {
  readOfflineSnapshotRestoreSnapshot,
  restoreOfflineSnapshot,
  restoreOfflineSnapshotRestoreSnapshot,
} from './data-safety-offline-snapshot-restore.helpers';
import { buildDataSafetyExportPackage, type DataSafetyExportPackage } from './data-safety-package';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { StartupPlaceholderStateService } from './startup-placeholder-state.service';

/**
 * Controlled-write boundary across every public offline-snapshot writer.
 *
 * Invariant: a public write either (a) leaves an authority lineage that startup can verify and
 * read back as the intended bytes, or (b) rejects before mutating raw bytes. "Resolves, then
 * startup fail-closes empty" is never acceptable, and neither is silently discarding a newer
 * committed current.
 */
const DB_NAME = 'nanoflow-offline-snapshots';
const STORE = 'snapshots';
const STORAGE_KEY = 'nanoflow.offline-cache-v2';
const SAVED_AT = '2026-12-06T00:00:00.000Z';

const snapshotKey = (owner: string) => `offline-snapshot:${owner}`;
const mirrorKey = (owner: string) => `${STORAGE_KEY}.${owner}`;

let factory: IDBFactory;
let owner: string;

beforeEach(() => {
  factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  localStorage.clear();
  owner = crypto.randomUUID();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

function project(name: string): Project {
  return {
    id: crypto.randomUUID(), name, description: '', createdDate: SAVED_AT,
    tasks: [], connections: [],
  } as unknown as Project;
}

function envelope(name: string, ownerUserId = owner, savedAt = SAVED_AT) {
  const row = project(name);
  return {
    row,
    raw: JSON.stringify({ ownerUserId, savedAt, version: 2, projects: [row] }),
  };
}

function makeService(): ProjectOfflineSnapshotService {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({
    providers: [
      ProjectOfflineSnapshotService,
      { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: StartupPlaceholderStateService, useValue: { isHintOnlyActive: () => false } },
      { provide: LoggerService, useValue: { category: () => log } },
      { provide: SentryLazyLoaderService, useValue: { captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() } },
    ],
  });
  return runInInjectionContext(injector, () => injector.get(ProjectOfflineSnapshotService));
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readRow(id: string): Promise<{ id: string; data?: string } | null> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get(id);
      tx.oncomplete = () => resolve((request.result as { id: string; data?: string } | undefined) ?? null);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function readRawPayload(ownerUserId: string): Promise<string | null> {
  return readRow(snapshotKey(ownerUserId)).then(row => row?.data ?? null);
}

async function commitCurrent(authority: SnapshotDurableAuthority, payload: string) {
  const reservation = await authority.reserve({
    id: crypto.randomUUID(), ownerUserId: owner, savedAt: SAVED_AT, payload,
  });
  const result = await authority.commit(reservation);
  if (result.status !== 'committed') throw new Error(`unexpected commit status ${result.status}`);
  return result;
}

/** Polls until `check()` is true (bounded), so fire-and-forget writers can finish. */
async function until(check: () => Promise<boolean>, label: string, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function packageFor(ownerUserId: string, raw: string, row: Project): DataSafetyExportPackage {
  return buildDataSafetyExportPackage({
    exportedAt: SAVED_AT,
    ownerUserId,
    app: { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 },
    localData: {
      projects: [row as unknown as Record<string, unknown> & { id: string }],
      tasks: [], connections: [], syncCursors: [], meta: null,
    },
    localState: {
      retryQueue: [], actionQueue: [], deadLetters: [], conflicts: [],
      taskTombstones: {}, connectionTombstones: [],
      offlineSnapshots: { localStorage: raw, indexedDb: raw },
    },
    syncSnapshot: {
      syncState: { lastSyncTime: null, pendingCount: 0 },
      projectCursors: [],
      queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
    },
    replayLog: [],
    lastWriteExplain: null,
  });
}

describe('offline snapshot controlled-write boundary', () => {
  it('clearOfflineSnapshot never leaves a dangling current/receipt over a deleted snapshot row', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const original = envelope('clear-before');
      await commitCurrent(authority, original.raw);
      localStorage.setItem(mirrorKey(owner), original.raw);

      makeService().clearOfflineSnapshot(owner);

      // Fire-and-forget IDB delete: wait until the raw row is no longer the committed bytes.
      await until(async () => (await readRawPayload(owner)) !== original.raw, 'clear to remove or replace the committed bytes');

      const evidence = await authority.exportOwner(owner);
      expect(evidence.candidates.map(candidate => candidate.payload)).toContain(original.raw);

      let current: Awaited<ReturnType<SnapshotDurableAuthority['readCommittedCurrent']>> | 'corrupt';
      try {
        current = await authority.readCommittedCurrent(owner);
      } catch {
        current = 'corrupt';
      }
      expect(current, 'clear must leave either no current or a verifiable one, never dangling lineage')
        .not.toBe('corrupt');

      const startup = await makeService().loadStartupOfflineSnapshot({ ownerUserId: owner });
      expect(startup.projectCount).toBe(0);
      // The 'corrupt' sentinel was already excluded above; narrow it so the assertions below are
      // type-safe without weakening the never-dangling-lineage check.
      if (current !== null && current !== 'corrupt') {
        // Authoritative-empty is the only acceptable non-absent semantics.
        expect(JSON.parse(current.payload).projects).toEqual([]);
        expect(current.payload).toBe((await readRow(snapshotKey(owner)))?.data);
      }
    } finally {
      authority.close();
    }
  });

  it('DataSafety restoreOfflineSnapshot either verifies through authority or rejects before raw mutation', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const before = envelope('datasafety-before');
      await commitCurrent(authority, before.raw);
      localStorage.setItem(mirrorKey(owner), before.raw);

      const desired = envelope('datasafety-desired');
      const pkg = packageFor(owner, desired.raw, desired.row);
      const rawBefore = await readRawPayload(owner);
      const mirrorBefore = localStorage.getItem(mirrorKey(owner));
      const evidenceBefore = await authority.exportOwner(owner);

      let outcome: 'resolved' | 'rejected' = 'resolved';
      try {
        await restoreOfflineSnapshot(pkg);
      } catch {
        outcome = 'rejected';
      }

      if (outcome === 'rejected') {
        // Fail-closed is acceptable only if nothing was written.
        expect(await readRawPayload(owner)).toBe(rawBefore);
        expect(localStorage.getItem(mirrorKey(owner))).toBe(mirrorBefore);
        expect(await authority.exportOwner(owner)).toEqual(evidenceBefore);
        return;
      }

      // Success must be a controlled restore whose bytes startup actually reads back.
      let current: Awaited<ReturnType<SnapshotDurableAuthority['readCommittedCurrent']>>;
      try {
        current = await authority.readCommittedCurrent(owner);
      } catch (error) {
        throw new Error(`restore resolved but left a corrupt authority lineage: ${String(error)}`);
      }
      expect(current, 'resolved restore must leave a verifiable committed current').not.toBeNull();
      expect(JSON.parse(current!.payload).projects.map((row: Project) => row.name))
        .toEqual(['datasafety-desired']);
      const startup = await makeService().loadStartupOfflineSnapshot({ ownerUserId: owner });
      expect(startup.source).toBe('idb');
      expect(startup.projects.map(row => row.name)).toEqual(['datasafety-desired']);
    } finally {
      authority.close();
    }
  });

  it('restoreOfflineSnapshotRestoreSnapshot rejects a stale authorityBefore and keeps state intact', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const first = envelope('stale-first');
      await commitCurrent(authority, first.raw);
      localStorage.setItem(mirrorKey(owner), first.raw);

      const snapshot = await readOfflineSnapshotRestoreSnapshot(owner);
      expect(snapshot.authorityBefore).not.toBeNull();

      // A newer commit lands after the capture: current, snapshot row and mirror all move on.
      const newer = envelope('stale-newer');
      await commitCurrent(authority, newer.raw);
      localStorage.setItem(mirrorKey(owner), newer.raw);

      const rawBefore = await readRawPayload(owner);
      const mirrorBefore = localStorage.getItem(mirrorKey(owner));
      const evidenceBefore = await authority.exportOwner(owner);

      await expect(restoreOfflineSnapshotRestoreSnapshot(owner, snapshot)).rejects.toBeDefined();

      expect(await readRawPayload(owner)).toBe(rawBefore);
      expect(localStorage.getItem(mirrorKey(owner))).toBe(mirrorBefore);
      expect(await authority.exportOwner(owner)).toEqual(evidenceBefore);
      const current = await authority.readCommittedCurrent(owner);
      expect(current?.payload).toBe(newer.raw);
      expect(await makeService().loadStartupOfflineSnapshot({ ownerUserId: owner }))
        .toMatchObject({ projectCount: 1 });
    } finally {
      authority.close();
    }
  });

  it('negative: stale raw restore leaves the exact pre-image bytes untouched', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const first = envelope('negative-first');
      await commitCurrent(authority, first.raw);
      const snapshot = await readOfflineSnapshotRestoreSnapshot(owner);

      const newer = envelope('negative-newer');
      await commitCurrent(authority, newer.raw);
      const rawBefore = await readRawPayload(owner);
      const mirrorBefore = localStorage.getItem(mirrorKey(owner));

      await expect(restoreOfflineSnapshotRestoreSnapshot(owner, snapshot)).rejects.toBeDefined();
      expect(await readRawPayload(owner)).toBe(rawBefore);
      expect(localStorage.getItem(mirrorKey(owner))).toBe(mirrorBefore);
    } finally {
      authority.close();
    }
  });
});



