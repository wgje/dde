import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectOfflineSnapshotService } from '../app/core/services/sync/project-offline-snapshot.service';
import type { Project } from '../models';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { StartupPlaceholderStateService } from './startup-placeholder-state.service';

/**
 * Regression: clearing the offline snapshot must be a durable-authority transition, never a raw row
 * delete under a live current. Invariants proven here:
 *  - after clear, the authority lineage is verifiable (no current -> missing snapshot row),
 *  - startup reads back an empty snapshot instead of fail-closing,
 *  - the previous candidate/receipt/journal stay exportable and explainable,
 *  - a clear never touches another owner's lineage or evicts a newer save,
 *  - a stale/expected-generation clear and a corrupt lineage are refused without mutation.
 */
const DB_NAME = 'nanoflow-offline-snapshots';
const STORE = 'snapshots';
const STORAGE_KEY = 'nanoflow.offline-cache-v2';
const SAVED_AT = '2026-12-06T00:00:00.000Z';
const CLEARED_AT = '2026-12-06T00:10:00.000Z';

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
  return JSON.stringify({
    projects: [project(name)], version: 2, ownerUserId, savedAt,
  });
}

function makeService(): ProjectOfflineSnapshotService {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({
    providers: [
      ProjectOfflineSnapshotService,
      { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: StartupPlaceholderStateService, useValue: { isHintOnlyActive: () => false } },
      { provide: LoggerService, useValue: { category: () => log } },
      {
        provide: SentryLazyLoaderService,
        useValue: { captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() },
      },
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

const readRawPayload = (ownerUserId: string) => readRow(snapshotKey(ownerUserId)).then(row => row?.data ?? null);

async function commitCurrent(authority: SnapshotDurableAuthority, payload: string, ownerUserId = owner) {
  const reservation = await authority.reserve({
    id: crypto.randomUUID(), ownerUserId, savedAt: SAVED_AT, payload,
  });
  const result = await authority.commit(reservation);
  if (result.status !== 'committed') throw new Error(`unexpected commit status ${result.status}`);
  return result;
}

async function until(check: () => Promise<boolean>, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('offline snapshot clear keeps a verifiable authority lineage', () => {
  it('clears a live current into a verifiable empty lineage that startup reads back', async () => {
    const original = envelope('before-clear');
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const committed = await commitCurrent(authority, original);
      localStorage.setItem(mirrorKey(owner), original);

      makeService().clearOfflineSnapshot(owner);
      await until(async () => {
        const mirrored = localStorage.getItem(mirrorKey(owner));
        if (mirrored === null) return false;
        try {
          return JSON.parse(mirrored).projects.length === 0;
        } catch {
          return false;
        }
      }, 'clear to publish the empty mirror');

      const current = await authority.readCommittedCurrent(owner);
      expect(current, 'clear must leave a verifiable current, not a dangling one').not.toBeNull();
      expect(JSON.parse(current!.payload).projects).toEqual([]);
      expect(current!.payload).toBe((await readRow(snapshotKey(owner)))?.data);

      const startup = await makeService().loadStartupOfflineSnapshot({ ownerUserId: owner });
      expect(startup.source).toBe('idb');
      expect(startup.projectCount).toBe(0);
      expect(startup.projects).toEqual([]);

      expect(JSON.parse(localStorage.getItem(mirrorKey(owner)) ?? '{}').projects).toEqual([]);

      const evidence = await authority.exportOwner(owner);
      expect(evidence.candidates.map(candidate => candidate.candidateId)).toContain(committed.candidateId);
      expect(evidence.receipts.map(receipt => receipt.candidateId)).toContain(committed.candidateId);
      expect(evidence.journal.some(row => row.candidateId === committed.candidateId && row.outcome === 'committed'))
        .toBe(true);
    } finally {
      authority.close();
    }
  });

  it('activates the cleared empty state immediately, before any startup fallback', async () => {
    const original = envelope('sync-mirror');
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      await commitCurrent(authority, original);
      localStorage.setItem(mirrorKey(owner), original);

      makeService().clearOfflineSnapshot(owner);
      await until(async () => (await authority.readCommittedCurrent(owner)) !== null
        && JSON.parse((await authority.readCommittedCurrent(owner))!.payload).projects.length === 0,
      'authority to hold the cleared empty state');
      const cleared = await authority.readCommittedCurrent(owner);
      expect(localStorage.getItem(mirrorKey(owner))).toBe(cleared!.payload);
    } finally {
      authority.close();
    }
  });

  it('keeps the legacy raw path when the owner has no durable current', async () => {
    const legacy = envelope('legacy-only');
    const db = await openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({
          id: snapshotKey(owner), ownerUserId: owner, data: legacy,
        });
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    localStorage.setItem(mirrorKey(owner), legacy);

    makeService().clearOfflineSnapshot(owner);
    await until(async () => (await readRawPayload(owner)) === null, 'legacy raw row to be cleared');

    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      expect(await authority.readCommittedCurrent(owner), 'a legacy clear must not invent authority state').toBeNull();
      const startup = await makeService().loadStartupOfflineSnapshot({ ownerUserId: owner });
      expect(startup.projectCount).toBe(0);
    } finally {
      authority.close();
    }
  });

  it('never touches another owner lineage while clearing one owner', async () => {
    const otherOwner = crypto.randomUUID();
    const mine = envelope('mine');
    const theirs = envelope('theirs', otherOwner);
    const authority = new SnapshotDurableAuthority({ indexedDB: factory });
    try {
      await commitCurrent(authority, mine, owner);
      await commitCurrent(authority, theirs, otherOwner);
      localStorage.setItem(mirrorKey(owner), mine);
      localStorage.setItem(mirrorKey(otherOwner), theirs);

      makeService().clearOfflineSnapshot(owner);
      await until(async () => {
        try {
          const current = await authority.readCommittedCurrent(owner);
          return current !== null && JSON.parse(current.payload).projects.length === 0;
        } catch {
          return false;
        }
      }, 'owner clear to settle');

      const otherCurrent = await authority.readCommittedCurrent(otherOwner);
      expect(otherCurrent, 'the other owner must stay verifiable').not.toBeNull();
      expect(JSON.parse(otherCurrent!.payload).projects[0].name).toBe('theirs');
      expect(localStorage.getItem(mirrorKey(otherOwner))).toBe(theirs);
      const otherStartup = await makeService().loadStartupOfflineSnapshot({ ownerUserId: otherOwner });
      expect(otherStartup.projects.map(row => row.name)).toEqual(['theirs']);
    } finally {
      authority.close();
    }
  });

  it('survives a concurrent save: the surviving lineage is always verifiable', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      await commitCurrent(authority, envelope('concurrent-base'));
      const service = makeService();
      const save = service.saveOfflineSnapshotAndWait([project('concurrent-save')], owner);
      service.clearOfflineSnapshot(owner);
      // Either the save wins (then clear loses its CAS) or clear wins (then the save is superseded).
      // Both are legal; a dangling lineage or an error escaping as a raw write is not.
      const saveOutcome = await save.then(() => 'saved' as const, () => 'deferred' as const);
      await until(async () => {
        const current = await authority.readCommittedCurrent(owner).catch(() => null);
        return current !== null && localStorage.getItem(mirrorKey(owner)) === current.payload;
      }, 'mirror to match the surviving lineage');

      const current = await authority.readCommittedCurrent(owner);
      expect(current, 'no interleaving may leave a dangling current').not.toBeNull();
      const names = JSON.parse(current!.payload).projects.map((row: Project) => row.name);
      expect(names.length === 0 || names[0] === 'concurrent-save').toBe(true);
      expect(current!.payload).toBe((await readRow(snapshotKey(owner)))?.data);
      const startup = await makeService().loadStartupOfflineSnapshot({ ownerUserId: owner });
      expect(startup.projects.map(row => row.name)).toEqual(names);
      expect(['saved', 'deferred']).toContain(saveOutcome);
    } finally {
      authority.close();
    }
  });

  it('lets a later save replace the cleared empty state with real bytes', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      await commitCurrent(authority, envelope('before-clear'));
      const service = makeService();
      service.clearOfflineSnapshot(owner);
      await until(async () => {
        try {
          const current = await authority.readCommittedCurrent(owner);
          return current !== null && JSON.parse(current.payload).projects.length === 0;
        } catch {
          return false;
        }
      }, 'clear to settle');

      await service.saveOfflineSnapshotAndWait([project('after-clear')], owner);
      const current = await authority.readCommittedCurrent(owner);
      expect(current).not.toBeNull();
      expect(JSON.parse(current!.payload).projects.map((row: Project) => row.name)).toEqual(['after-clear']);
      const startup = await makeService().loadStartupOfflineSnapshot({ ownerUserId: owner });
      expect(startup.projects.map(row => row.name)).toEqual(['after-clear']);
    } finally {
      authority.close();
    }
  });
});

describe('clear mirror ordering across realms (no post-commit deletion)', () => {
  function clearPayload(ownerUserId: string, savedAt: string): string {
    return JSON.stringify({ projects: [], version: 2, ownerUserId, savedAt });
  }

  it('publishes the cleared mirror inside the transaction, so a later save owns the mirror', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const committed = await commitCurrent(authority, envelope('mirror-base'));
      localStorage.setItem(mirrorKey(owner), envelope('mirror-base'));
      const savedAt = CLEARED_AT;
      const cleared = clearPayload(owner, savedAt);
      const result = await authority.clearCommittedCurrent({
        ownerUserId: owner, clearId: crypto.randomUUID(), savedAt, payload: cleared,
        expectCurrent: [{ candidateId: committed.candidateId, ordinal: committed.ordinal }],
        publishSync: payload => { localStorage.setItem(mirrorKey(owner), payload); return true; },
      });
      expect(result.status).toBe('cleared');
      expect(localStorage.getItem(mirrorKey(owner))).toBe(cleared);

      // A save that commits afterwards publishes its own mirror; nothing may delete it later.
      const savedAfterClear = envelope('save-after-clear');
      await commitCurrent(authority, savedAfterClear);
      localStorage.setItem(mirrorKey(owner), savedAfterClear);
      const live = await authority.readCommittedCurrent(owner);
      expect(localStorage.getItem(mirrorKey(owner))).toBe(live!.payload);
    } finally {
      authority.close();
    }
  });

  it('mirrorAbsence refuses to delete the mirror once a save has committed', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const saved = envelope('absence-race');
      await commitCurrent(authority, saved);
      localStorage.setItem(mirrorKey(owner), saved);
      const absence = await authority.mirrorAbsence(owner, () => {
        localStorage.removeItem(mirrorKey(owner));
        return true;
      });
      expect(absence.status).toBe('skipped-newer-current');
      expect(localStorage.getItem(mirrorKey(owner))).toBe(saved);
    } finally {
      authority.close();
    }
  });

  it('removes the mirror inside the absence transaction when no current exists', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      localStorage.setItem(mirrorKey(owner), envelope('stale-legacy-mirror'));
      const absence = await authority.mirrorAbsence(owner, () => {
        localStorage.removeItem(mirrorKey(owner));
        return true;
      });
      expect(absence.status).toBe('absence-mirrored');
      expect(localStorage.getItem(mirrorKey(owner))).toBeNull();
    } finally {
      authority.close();
    }
  });

  it('a stale captured generation yields to a save instead of deleting its mirror', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const first = await commitCurrent(authority, envelope('stale-base'));
      const captured = [{ candidateId: first.candidateId, ordinal: first.ordinal }];
      // The save lands after capture and before the CAS.
      await commitCurrent(authority, envelope('winner-after-capture'));
      const winnerMirror = envelope('winner-after-capture');
      localStorage.setItem(mirrorKey(owner), winnerMirror);

      let mirrorWrites = 0;
      await expect(authority.clearCommittedCurrent({
        ownerUserId: owner, clearId: crypto.randomUUID(), savedAt: CLEARED_AT,
        payload: clearPayload(owner, CLEARED_AT), expectCurrent: captured,
        publishSync: payload => { mirrorWrites += 1; localStorage.setItem(mirrorKey(owner), payload); return true; },
      })).rejects.toMatchObject({ code: 'restore-stale' });

      expect(mirrorWrites, 'a losing clear must never touch the winner mirror').toBe(0);
      expect(localStorage.getItem(mirrorKey(owner))).toBe(winnerMirror);
    } finally {
      authority.close();
    }
  });
});

describe('clear failure modes keep bytes and report truthfully', () => {
  function unopenableFactory(): IDBFactory {
    const stub = {
      open: () => {
        const request: Record<string, unknown> = {};
        // Never fires success/upgradeneeded: the authority open times out or rejects.
        setTimeout(() => {
          const onerror = request['onerror'] as (() => void) | undefined;
          if (typeof onerror === 'function') onerror();
        }, 5);
        return request as unknown as IDBOpenDBRequest;
      },
    };
    return stub as unknown as IDBFactory;
  }

  it('an unavailable authority keeps every byte and reports deferred (no raw delete)', async () => {
    vi.stubGlobal('indexedDB', unopenableFactory());
    const existing = envelope('must-survive-unavailable');
    localStorage.setItem(mirrorKey(owner), existing);
    const service = makeService();
    const outcome = await service.clearOfflineSnapshotAndWait(owner);
    expect(outcome).toEqual({ status: 'deferred', reason: expect.any(String) });
    expect(localStorage.getItem(mirrorKey(owner)), 'mirror must not be dropped on a defer').toBe(existing);
  }, 15000);

  it('reports legacy-cleared only after absence is proven and rows are removed', async () => {
    const db = await openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({ id: snapshotKey(owner), ownerUserId: owner, data: envelope('legacy') });
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    localStorage.setItem(mirrorKey(owner), envelope('legacy'));
    const outcome = await makeService().clearOfflineSnapshotAndWait(owner);
    expect(outcome).toEqual({ status: 'legacy-cleared' });
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      expect(await authority.readCommittedCurrent(owner), 'legacy clear must not mint authority').toBeNull();
    } finally {
      authority.close();
    }
    expect(await readRawPayload(owner)).toBeNull();
    expect(localStorage.getItem(mirrorKey(owner))).toBeNull();
  });

  it('reports superseded when a save wins the generation race', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      await commitCurrent(authority, envelope('before-race'));
      const service = makeService();
      const save = service.saveOfflineSnapshotAndWait([project('race-winner')], owner);
      const outcome = await service.clearOfflineSnapshotAndWait(owner);
      await save.catch(() => undefined);
      expect(['superseded', 'cleared']).toContain(outcome.status);
      const current = await authority.readCommittedCurrent(owner);
      expect(current).not.toBeNull();
      expect(current!.payload).toBe((await readRow(snapshotKey(owner)))?.data);
    } finally {
      authority.close();
    }
  });
});

describe('clear generation fencing (no unconditional clear)', () => {
  function clearPayload(ownerUserId: string, savedAt: string): string {
    return JSON.stringify({ projects: [], version: 2, ownerUserId, savedAt });
  }

  it('has no "clear whatever is live" mode: omitting expectCurrent is rejected', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const committed = await commitCurrent(authority, envelope('must-not-clear'));
      const before = await authority.exportOwner(owner);
      await expect((authority.clearCommittedCurrent as unknown as (request: {
        ownerUserId: string; clearId: string; savedAt: string; payload: string;
      }) => Promise<unknown>)({
        ownerUserId: owner, clearId: crypto.randomUUID(), savedAt: CLEARED_AT,
        payload: clearPayload(owner, CLEARED_AT),
      })).rejects.toMatchObject({ code: 'invalid-request' });
      expect(await authority.exportOwner(owner)).toEqual(before);
      expect((await authority.readCommittedCurrent(owner))!.candidateId).toBe(committed.candidateId);
    } finally {
      authority.close();
    }
  });

  it('deletes legacy rows inside the same absence-proving transaction', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    const legacyId = 'offline-snapshot';
    const db = await openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({ id: legacyId, ownerUserId: owner, data: 'legacy-bytes' });
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    try {
      const result = await authority.clearCommittedCurrent({
        ownerUserId: owner, clearId: crypto.randomUUID(), savedAt: CLEARED_AT,
        payload: clearPayload(owner, CLEARED_AT), expectCurrent: null,
        legacyRecordIdsToDelete: [snapshotKey(owner), legacyId],
      });
      expect(result.status).toBe('nothing-to-clear');
      expect(await readRow(snapshotKey(owner))).toBeNull();
      expect(await readRow(legacyId)).toBeNull();
    } finally {
      authority.close();
    }
  });
});

describe('durable authority clear transitions', () => {
  function clearPayload(ownerUserId: string, savedAt: string): string {
    return JSON.stringify({ projects: [], version: 2, ownerUserId, savedAt });
  }

  it('is retry-idempotent for the same clear binding and refuses a rebind', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const committed = await commitCurrent(authority, envelope('retry-before'));
      const clearId = crypto.randomUUID();
      const savedAt = CLEARED_AT;
      const payload = clearPayload(owner, savedAt);
      const generation = [{ candidateId: committed.candidateId, ordinal: committed.ordinal }];
      const first = await authority.clearCommittedCurrent({ ownerUserId: owner, clearId, savedAt, payload, expectCurrent: generation });
      expect(first.status).toBe('cleared');
      expect(first.previousCandidateId).toBe(committed.candidateId);
      expect(first.ordinal).toBeGreaterThan(committed.ordinal);

      const before = await authority.exportOwner(owner);
      const again = await authority.clearCommittedCurrent({
        ownerUserId: owner, clearId, savedAt, payload,
        expectCurrent: [{ candidateId: first.candidateId, ordinal: first.ordinal }],
      });
      expect(again).toMatchObject({ status: 'already-cleared', ordinal: first.ordinal });
      expect((await authority.exportOwner(owner)).candidates.length).toBe(before.candidates.length);

      const rebindAt = '2026-12-06T00:20:00.000Z';
      await expect(authority.clearCommittedCurrent({
        ownerUserId: owner, clearId, savedAt: rebindAt, payload: clearPayload(owner, rebindAt),
        expectCurrent: [{ candidateId: first.candidateId, ordinal: first.ordinal }],
      })).rejects.toMatchObject({ code: 'rebinding' });
      expect((await authority.exportOwner(owner)).candidates.length).toBe(before.candidates.length);
      expect((await authority.readCommittedCurrent(owner))!.ordinal).toBe(first.ordinal);
    } finally {
      authority.close();
    }
  });

  it('refuses a stale expected generation and mutates nothing', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const first = await commitCurrent(authority, envelope('generation-1'));
      const newer = await commitCurrent(authority, envelope('generation-2'));
      const before = await authority.exportOwner(owner);
      const rawBefore = await readRawPayload(owner);

      await expect(authority.clearCommittedCurrent({
        ownerUserId: owner,
        clearId: crypto.randomUUID(),
        savedAt: CLEARED_AT,
        payload: clearPayload(owner, CLEARED_AT),
        expectCurrent: [{ candidateId: first.candidateId, ordinal: first.ordinal }],
      })).rejects.toBeDefined();

      expect(await authority.exportOwner(owner)).toEqual(before);
      expect(await readRawPayload(owner)).toBe(rawBefore);
      expect((await authority.readCommittedCurrent(owner))!.candidateId).toBe(newer.candidateId);
    } finally {
      authority.close();
    }
  });

  it('refuses to clear a corrupt lineage and deletes no evidence', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      await commitCurrent(authority, envelope('corrupt-before'));
      const db = await openDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).delete(snapshotKey(owner));
          tx.oncomplete = () => resolve();
          tx.onabort = tx.onerror = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
      const evidenceBefore = await authority.exportOwner(owner);

      await expect(authority.clearCommittedCurrent({
        ownerUserId: owner, clearId: crypto.randomUUID(), savedAt: CLEARED_AT,
        payload: clearPayload(owner, CLEARED_AT), expectCurrent: null,
      })).rejects.toMatchObject({ code: 'corrupt-metadata' });

      expect(await authority.exportOwner(owner)).toEqual(evidenceBefore);
      expect(await readRawPayload(owner)).toBeNull();
    } finally {
      authority.close();
    }
  });

  it('reports nothing-to-clear for an owner with no durable current and writes nothing', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const result = await authority.clearCommittedCurrent({
        ownerUserId: owner, clearId: crypto.randomUUID(), savedAt: CLEARED_AT,
        payload: clearPayload(owner, CLEARED_AT), expectCurrent: null,
        legacyRecordIdsToDelete: [snapshotKey(owner)],
      });
      expect(result.status).toBe('nothing-to-clear');
      expect(result.legacyRecordsDeleted).toEqual([snapshotKey(owner)]);
      expect(result.previousCandidateId).toBeNull();
      expect(await authority.readCommittedCurrent(owner)).toBeNull();
      const evidence = await authority.exportOwner(owner);
      expect(evidence.candidates).toEqual([]);
      expect(evidence.current).toBeNull();
    } finally {
      authority.close();
    }
  });
});
