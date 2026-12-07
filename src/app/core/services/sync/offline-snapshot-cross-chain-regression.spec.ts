import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectOfflineSnapshotService } from './project-offline-snapshot.service';
import { AuthService } from '../../../../services/auth.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { StartupPlaceholderStateService } from '../../../../services/startup-placeholder-state.service';

/**
 * Offline-snapshot persistence and owner-isolation regression (real service, real IndexedDB).
 *
 * Scope is deliberately narrow. These three cases exercise only
 * ProjectOfflineSnapshotService: saveOfflineSnapshotAndWait -> loadStartupOfflineSnapshot, plus
 * per-owner raw-row/mirror separation and forward re-save visibility. They do NOT drive the
 * restore-stage authority witness, the offline command-capture registry, or a rollback path, so
 * this file must not be cited as proof of that composed causal chain. State from those chains is
 * still covered by their own specs; a shared run of several spec files is not end-to-end evidence
 * for any one of them. Production code is untouched here: assertions are on durable state only.
 */
const DB_NAME = 'nanoflow-offline-snapshots';
const STORE = 'snapshots';
const STORAGE_KEY = 'nanoflow.offline-cache-v2';
const SAVED_AT = '2026-12-06T00:00:00.000Z';

const snapshotKey = (owner: string) => `offline-snapshot:${owner}`;
const mirrorKey = (owner: string) => `${STORAGE_KEY}.${owner}`;

let factory: IDBFactory;
let owner: string;
let foreignOwner: string;

beforeEach(() => {
  factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  localStorage.clear();
  owner = `cross-chain-${crypto.randomUUID()}`;
  foreignOwner = `cross-chain-foreign-${crypto.randomUUID()}`;
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

function makeService(forOwner: string): ProjectOfflineSnapshotService {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({
    providers: [
      ProjectOfflineSnapshotService,
      { provide: AuthService, useValue: { currentUserId: () => forOwner } },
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

function project(name: string, forOwner: string) {
  return {
    id: crypto.randomUUID(), name, description: '', createdDate: SAVED_AT,
    updatedAt: SAVED_AT, version: 1, tasks: [], connections: [], ownerUserId: forOwner,
  };
}

function envelope(name: string, forOwner: string) {
  const row = project(name, forOwner);
  return { row, raw: JSON.stringify({ ownerUserId: forOwner, savedAt: SAVED_AT, version: 2, projects: [row] }) };
}

describe('cross-chain: startup snapshot + authority + owner isolation', () => {
  it('a committed snapshot survives a fresh service instance and stays owner-scoped', async () => {
    const mine = envelope('mine', owner);
    const theirs = envelope('theirs', foreignOwner);

    await makeService(owner).saveOfflineSnapshotAndWait([mine.row] as never, owner);
    await makeService(foreignOwner).saveOfflineSnapshotAndWait([theirs.row] as never, foreignOwner);

    // Startup through a brand-new instance (no shared in-memory state) must read the committed bytes.
    const mineStartup = await makeService(owner).loadStartupOfflineSnapshot({ ownerUserId: owner });
    expect(mineStartup.projectCount).toBe(1);
    expect(mineStartup.projects.map(p => (p as { name?: string }).name)).toEqual(['mine']);

    const theirsStartup = await makeService(foreignOwner).loadStartupOfflineSnapshot({ ownerUserId: foreignOwner });
    expect(theirsStartup.projects.map(p => (p as { name?: string }).name)).toEqual(['theirs']);

    // Owner isolation: neither owner hint may surface the other's project.
    expect(mineStartup.projects.map(p => (p as { name?: string }).name)).not.toContain('theirs');
    expect(theirsStartup.projects.map(p => (p as { name?: string }).name)).not.toContain('mine');
  });

  it('raw rows and mirrors are per-owner so a foreign write cannot rewrite the other snapshot', async () => {
    const mine = envelope('mine', owner);
    const theirs = envelope('theirs', foreignOwner);
    await makeService(owner).saveOfflineSnapshotAndWait([mine.row] as never, owner);
    await makeService(foreignOwner).saveOfflineSnapshotAndWait([theirs.row] as never, foreignOwner);

    // The writer normalizes the envelope (fresh savedAt, key order), so compare the stable
    // semantics: owner binding + the project set actually persisted for that owner.
    const parse = (raw: string | null | undefined) => {
      expect(typeof raw).toBe('string');
      return JSON.parse(raw as string) as {
        ownerUserId: string;
        projects: Array<{ name?: string; ownerUserId?: string }>;
      };
    };

    const mineRow = parse((await readRow(snapshotKey(owner)))?.data);
    const theirsRow = parse((await readRow(snapshotKey(foreignOwner)))?.data);
    expect(mineRow.ownerUserId).toBe(owner);
    expect(mineRow.projects.map(project => project.name)).toEqual(['mine']);
    expect(theirsRow.ownerUserId).toBe(foreignOwner);
    expect(theirsRow.projects.map(project => project.name)).toEqual(['theirs']);

    // Mirrors must agree with their owner's row, and must never carry the other owner's project.
    expect(parse(localStorage.getItem(mirrorKey(owner))).projects.map(project => project.name)).toEqual(['mine']);
    expect(parse(localStorage.getItem(mirrorKey(foreignOwner))).projects.map(project => project.name)).toEqual(['theirs']);
  });

  it('re-saves the same owner forward and startup reads the newer committed bytes', async () => {
    const first = envelope('first', owner);
    const second = envelope('second', owner);
    await makeService(owner).saveOfflineSnapshotAndWait([first.row] as never, owner);
    await makeService(owner).saveOfflineSnapshotAndWait([second.row] as never, owner);

    const startup = await makeService(owner).loadStartupOfflineSnapshot({ ownerUserId: owner });
    expect(startup.projects.map(p => (p as { name?: string }).name)).toEqual(['second']);
  });
});
