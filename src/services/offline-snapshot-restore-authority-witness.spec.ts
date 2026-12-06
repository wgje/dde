import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  SnapshotDurableAuthority,
  type SnapshotRestoreCurrentRequest,
} from './offline-snapshot-durable-authority';
import {
  readOfflineSnapshotRestoreSnapshot,
  restoreOfflineSnapshotRestoreSnapshot,
  type RestoreAuthorityWitness,
} from './data-safety-offline-snapshot-restore.helpers';

const SNAPSHOT_KEY = 'nanoflow.offline-cache-v2';

function envelope(ownerUserId: string, savedAt: string, name: string): string {
  return JSON.stringify({ projects: [{ id: crypto.randomUUID(), name }], version: 2, ownerUserId, savedAt });
}

async function openDb(factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return await new Promise((resolve, reject) => {
    const open = factory.open('nanoflow-offline-snapshots', 1);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains('snapshots')) {
        open.result.createObjectStore('snapshots', { keyPath: 'id' });
      }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function rawRow(ownerUserId: string, factory: IDBFactory = indexedDB): Promise<unknown> {
  const db = await openDb(factory);
  try {
    return await new Promise((resolve, reject) => {
      const get = db.transaction('snapshots', 'readonly').objectStore('snapshots').get('offline-snapshot:' + ownerUserId);
      get.onsuccess = () => resolve(get.result);
      get.onerror = () => reject(get.error);
    });
  } finally { db.close(); }
}

async function commitSnapshot(authority: SnapshotDurableAuthority, ownerUserId: string, savedAt: string, name: string): Promise<string> {
  const id = crypto.randomUUID();
  const reservation = await authority.reserve({ id, ownerUserId, savedAt, payload: envelope(ownerUserId, savedAt, name) });
  const result = await authority.commit(reservation);
  if (result.status !== 'committed') throw new Error('expected a committed snapshot');
  return id;
}

describe('snapshot authority restore request validation', () => {
  function restoreRequest(owner: string, overrides: Partial<SnapshotRestoreCurrentRequest>): SnapshotRestoreCurrentRequest {
    const savedAt = '2026-12-06T00:00:00.000Z';
    return {
      ownerUserId: owner,
      candidateId: crypto.randomUUID(),
      savedAt,
      payload: envelope(owner, savedAt, 'restored'),
      allowAbsent: true,
      ...overrides,
    };
  }

  it('rejects malformed, zero-ordinal and duplicate expected lineage entries before mutating', async () => {
    const factory = new IDBFactory();
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const forwardId = await commitSnapshot(authority, owner, '2026-12-06T00:00:01.000Z', 'forward');
      const before = await authority.exportOwner(owner);
      for (const acceptCurrent of [
        [{ candidateId: 'not-a-uuid', ordinal: 1 }],
        [{ candidateId: forwardId, ordinal: 0 }],
        [{ candidateId: forwardId, ordinal: 1.5 }],
        [{ candidateId: forwardId, ordinal: 1 }, { candidateId: forwardId, ordinal: 1 }],
        [],
      ] as unknown as SnapshotRestoreCurrentRequest['acceptCurrent'][]) {
        await expect(authority.restoreCommittedCurrent(restoreRequest(owner, {
          acceptCurrent,
          allowAbsent: false,
        }))).rejects.toMatchObject({ code: 'invalid-request' });
        expect(await authority.exportOwner(owner)).toEqual(before);
      }
    } finally { authority.close(); }
  });

  it('requires an explicit absence proof instead of implicitly accepting a missing current', async () => {
    const factory = new IDBFactory();
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      await expect(authority.restoreCommittedCurrent(restoreRequest(owner, { allowAbsent: false })))
        .rejects.toMatchObject({ code: 'invalid-request' });
      expect(await authority.readCommittedCurrent(owner)).toBeNull();
    } finally { authority.close(); }
  });

  it('re-verifies the full receipt and snapshot lineage when the same restore candidate is retried', async () => {
    const factory = new IDBFactory();
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const request = restoreRequest(owner, {});
      const first = await authority.restoreCommittedCurrent(request);
      if (first.status !== 'restored') throw new Error('expected a fresh restore');
      const retried = await authority.restoreCommittedCurrent(request);
      expect(retried).toMatchObject({ status: 'already-restored', ordinal: first.ordinal });
      expect((await authority.readCommittedCurrent(owner))!.ordinal).toBe(first.ordinal);

      const db = await openDb(factory);
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('snapshots', 'readwrite');
          tx.objectStore('snapshots').delete('__snapshot-authority:receipt:' + owner + ':' + first.ordinal);
          tx.oncomplete = () => resolve();
          tx.onabort = tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
      await expect(authority.restoreCommittedCurrent(request)).rejects.toMatchObject({ code: 'corrupt-metadata' });
    } finally { authority.close(); }
  });

  it('refuses to re-ACK a retried restore whose authoritative snapshot bytes were replaced', async () => {
    const factory = new IDBFactory();
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const request = restoreRequest(owner, {});
      await authority.restoreCommittedCurrent(request);
      const db = await openDb(factory);
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('snapshots', 'readwrite');
          tx.objectStore('snapshots').put({
            id: 'offline-snapshot:' + owner,
            ownerUserId: owner,
            data: envelope(owner, request.savedAt, 'legacy overwrite'),
          });
          tx.oncomplete = () => resolve();
          tx.onabort = tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
      await expect(authority.restoreCommittedCurrent(request)).rejects.toMatchObject({ code: 'corrupt-metadata' });
    } finally { authority.close(); }
  });

  it('rejects same candidate ID reused with different bytes and keeps the original evidence', async () => {
    const factory = new IDBFactory();
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
    try {
      const request = restoreRequest(owner, {});
      await authority.restoreCommittedCurrent(request);
      const before = await authority.exportOwner(owner);
      await expect(authority.restoreCommittedCurrent({
        ...request,
        payload: envelope(owner, request.savedAt, 'different bytes'),
      })).rejects.toMatchObject({ code: 'rebinding' });
      expect(await authority.exportOwner(owner)).toEqual(before);
    } finally { authority.close(); }
  });
});

describe('controlled snapshot restore witness', () => {
  async function seed(prefix: string): Promise<{
    owner: string;
    authority: SnapshotDurableAuthority;
    beforeSnapshot: Awaited<ReturnType<typeof readOfflineSnapshotRestoreSnapshot>>;
    forwardCandidateId: string;
  }> {
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB });
    await commitSnapshot(authority, owner, '2026-12-06T00:00:00.000Z', prefix + ' before');
    const beforeSnapshot = await readOfflineSnapshotRestoreSnapshot(owner);
    const forwardCandidateId = await commitSnapshot(authority, owner, '2026-12-06T00:00:05.000Z', prefix + ' forward');
    return { owner, authority, beforeSnapshot, forwardCandidateId };
  }

  async function observe(owner: string): Promise<{ localStorage: string | null; raw: unknown }> {
    return {
      localStorage: localStorage.getItem(SNAPSHOT_KEY + '.' + owner),
      raw: await rawRow(owner),
    };
  }

  it('rejects without a marker witness when a durable current exists, mutating nothing', async () => {
    const { owner, authority, beforeSnapshot } = await seed('no-witness');
    try {
      const before = await observe(owner);
      await expect(restoreOfflineSnapshotRestoreSnapshot(owner, beforeSnapshot))
        .rejects.toThrow(/no marker witness/);
      expect(await observe(owner)).toEqual(before);
      expect((await authority.readCommittedCurrent(owner))!.payload).toContain('forward');
    } finally { authority.close(); }
  });

  it('rejects a stale witness before effects and retains the newer current', async () => {
    const { owner, authority, beforeSnapshot, forwardCandidateId } = await seed('stale');
    let newerCandidate: string | null = null;
    try {
      newerCandidate = await commitSnapshot(authority, owner, '2026-12-06T00:00:09.000Z', 'newer writer');
      const before = await observe(owner);
      const witness: RestoreAuthorityWitness = {
        restoreCandidateId: crypto.randomUUID(),
        plannedForwardCandidateId: forwardCandidateId,
        beforeCurrent: beforeSnapshot.authorityBefore ?? null,
      };
      await expect(restoreOfflineSnapshotRestoreSnapshot(owner, beforeSnapshot, witness))
        .rejects.toThrow(/not the marker-captured lineage/);
      expect(await observe(owner)).toEqual(before);
      const live = await authority.readCommittedCurrent(owner);
      expect(live!.candidateId).toBe(newerCandidate);
      expect(live!.payload).toContain('newer writer');
    } finally { authority.close(); }
  });

  it('rejects a malformed witness before mutating anything', async () => {
    const { owner, authority, beforeSnapshot, forwardCandidateId } = await seed('malformed');
    try {
      const before = await observe(owner);
      await expect(restoreOfflineSnapshotRestoreSnapshot(owner, beforeSnapshot, {
        restoreCandidateId: 'not-a-uuid',
        plannedForwardCandidateId: forwardCandidateId,
        beforeCurrent: beforeSnapshot.authorityBefore ?? null,
      })).rejects.toThrow(/restore candidate UUID/);
      expect(await observe(owner)).toEqual(before);
    } finally { authority.close(); }
  });

  it('restores the captured before bytes when the witness matches the planned forward candidate', async () => {
    const { owner, authority, beforeSnapshot, forwardCandidateId } = await seed('restore');
    try {
      const witness: RestoreAuthorityWitness = {
        restoreCandidateId: crypto.randomUUID(),
        plannedForwardCandidateId: forwardCandidateId,
        beforeCurrent: beforeSnapshot.authorityBefore ?? null,
      };
      await restoreOfflineSnapshotRestoreSnapshot(owner, beforeSnapshot, witness);
      const live = await authority.readCommittedCurrent(owner);
      expect(live!.candidateId).toBe(witness.restoreCandidateId);
      expect(JSON.parse(live!.payload).projects[0].name).toContain('before');
      expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY + '.' + owner) ?? '{}').projects[0].name)
        .toContain('before');
    } finally { authority.close(); }
  });

  it('returns already-restored evidence when the same restore candidate is replayed', async () => {
    const { owner, authority, beforeSnapshot, forwardCandidateId } = await seed('replay');
    try {
      const witness: RestoreAuthorityWitness = {
        restoreCandidateId: crypto.randomUUID(),
        plannedForwardCandidateId: forwardCandidateId,
        beforeCurrent: beforeSnapshot.authorityBefore ?? null,
      };
      await restoreOfflineSnapshotRestoreSnapshot(owner, beforeSnapshot, witness);
      const first = await authority.readCommittedCurrent(owner);
      await restoreOfflineSnapshotRestoreSnapshot(owner, beforeSnapshot, witness);
      const second = await authority.readCommittedCurrent(owner);
      expect(second!.ordinal).toBe(first!.ordinal);
      expect(second!.candidateId).toBe(witness.restoreCandidateId);
    } finally { authority.close(); }
  });

  it('writes an authoritative empty envelope for a captured absence instead of a dangling current', async () => {
    const owner = crypto.randomUUID();
    const authority = new SnapshotDurableAuthority({ indexedDB });
    try {
      const witness: RestoreAuthorityWitness = {
        restoreCandidateId: crypto.randomUUID(),
        beforeCurrent: null,
      };
      await restoreOfflineSnapshotRestoreSnapshot(owner, {
        scopedLocalStorageValue: null,
        scopedIndexedDbRecord: null,
      }, witness);
      const live = await authority.readCommittedCurrent(owner);
      expect(live!.candidateId).toBe(witness.restoreCandidateId);
      expect(JSON.parse(live!.payload)).toMatchObject({ ownerUserId: owner, projects: [] });
    } finally { authority.close(); }
  });

  it('keeps the legacy raw path for an owner with no durable authority current', async () => {
    const owner = crypto.randomUUID();
    const savedAt = '2026-12-06T00:00:00.000Z';
    const payload = envelope(owner, savedAt, 'legacy');
    await restoreOfflineSnapshotRestoreSnapshot(owner, {
      scopedLocalStorageValue: payload,
      scopedIndexedDbRecord: { id: 'offline-snapshot:' + owner, ownerUserId: owner, data: payload },
    });
    expect(localStorage.getItem(SNAPSHOT_KEY + '.' + owner)).toBe(payload);
    const row = await rawRow(owner) as { data?: string } | undefined;
    expect(row?.data).toBe(payload);
  });
});
