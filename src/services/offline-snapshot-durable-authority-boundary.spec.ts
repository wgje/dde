import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';

it('refuses candidate owner/savedAt rebinding hidden inside original snapshot bytes', async () => {
  const factory = new IDBFactory(); const owner = randomUUID(); const foreignOwner = randomUUID();
  const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
  try {
    await expect(authority.reserve({ id: randomUUID(), ownerUserId: owner, savedAt: '2026-12-06T00:00:00Z',
      payload: JSON.stringify({ ownerUserId: foreignOwner, savedAt: '2026-12-06T00:00:00Z', projects: [] }) })).rejects.toBeDefined();
  } finally { authority.close(); }
});

it('does not ACK already-committed when a legacy writer replaced its authoritative snapshot bytes', async () => {
  const factory = new IDBFactory(); const owner = randomUUID(); const savedAt = '2026-12-06T00:00:00Z';
  const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
  const candidate = { id: randomUUID(), ownerUserId: owner, savedAt,
    payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [{ id: randomUUID(), name: 'original' }] }) };
  try {
    const reserved = await authority.reserve(candidate); const result = await authority.commit(reserved);
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const open = factory.open('nanoflow-offline-snapshots', 1);
      open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
    try { await new Promise<void>((resolve, reject) => { const tx = db.transaction('snapshots', 'readwrite');
      tx.objectStore('snapshots').put({ id: result.status === 'stale' ? '' : result.snapshotRecordId, ownerUserId: owner,
        data: JSON.stringify({ ownerUserId: owner, savedAt, projects: [{ id: randomUUID(), name: 'legacy changed image' }] }) });
      tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error); });
    } finally { db.close(); }
    await expect(authority.commit(reserved)).rejects.toBeDefined();
  } finally { authority.close(); }
});

it('does not ACK a matching current pointer after its immutable receipt row disappeared', async () => {
  const factory = new IDBFactory(); const owner = randomUUID(); const savedAt = '2026-12-06T00:00:00Z';
  const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
  try {
    const reserved = await authority.reserve({ id: randomUUID(), ownerUserId: owner, savedAt,
      payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [] }) });
    const result = await authority.commit(reserved);
    if (result.status === 'stale') throw new Error('Fresh own reservation unexpectedly stale');
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const open = factory.open('nanoflow-offline-snapshots', 1);
      open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
    try { await new Promise<void>((resolve, reject) => { const tx = db.transaction('snapshots', 'readwrite');
      tx.objectStore('snapshots').delete(result.receiptId);
      tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error); });
    } finally { db.close(); }
    await expect(authority.commit(reserved)).rejects.toBeDefined();
  } finally { authority.close(); }
});
it('controlled restoration never rebinds an existing candidate ID or destroys its original evidence', async () => {
  const factory = new IDBFactory(); const owner = randomUUID(); const savedAt = '2026-12-06T00:00:00Z';
  const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: owner });
  const id = randomUUID();
  const original = JSON.stringify({ ownerUserId: owner, savedAt, projects: [{ id: randomUUID(), name: 'immutable original' }] });
  try {
    const reserved = await authority.reserve({ id, ownerUserId: owner, savedAt, payload: original });
    await authority.commit(reserved);
    const before = await authority.exportOwner(owner);
    await expect(authority.restoreCommittedCurrent({
      ownerUserId: owner, candidateId: id, savedAt,
      payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [] }),
      acceptCurrent: [{ candidateId: id, ordinal: 1 }],
    })).rejects.toBeDefined();
    expect(await authority.exportOwner(owner)).toEqual(before);
    expect((await authority.readCommittedCurrent(owner))!.payload).toBe(original);
  } finally { authority.close(); }
});
