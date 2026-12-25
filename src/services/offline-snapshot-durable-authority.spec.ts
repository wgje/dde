import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SnapshotAuthorityError,
  SnapshotDurableAuthority,
  type SnapshotCandidate,
  type SnapshotEvidenceRecord,
} from './offline-snapshot-durable-authority';

const DB = 'nanoflow-offline-snapshots';
const STORE = 'snapshots';
let factory: IDBFactory;
let owner: string;

beforeEach(() => { factory = new IDBFactory(); owner = crypto.randomUUID(); });
afterEach(() => { vi.restoreAllMocks(); });

function candidate(name: string, extra: Partial<SnapshotCandidate> = {}): SnapshotCandidate {
  const savedAt = `2026-12-06T00:00:0${Math.floor(Math.random() * 9)}Z`;
  return { id: crypto.randomUUID(), ownerUserId: owner, savedAt, payload: JSON.stringify({ name, ownerUserId: owner, savedAt, projects: [] }), ...extra };
}
function authority(options: { ownerUserId?: string; maxPayloadBytes?: number } = {}) {
  return new SnapshotDurableAuthority({ indexedDB: factory, ...options });
}
function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
}
async function rows<T = Record<string, unknown>>(): Promise<T[]> {
  const db = await open();
  try { return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly'); const all = tx.objectStore(STORE).getAll();
    all.onsuccess = () => resolve(all.result as T[]); all.onerror = () => reject(all.error);
  }); } finally { db.close(); }
}
async function raw(id: string): Promise<unknown> {
  const db = await open();
  try { return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly'); const get = tx.objectStore(STORE).get(id);
    get.onsuccess = () => resolve(get.result); get.onerror = () => reject(get.error);
  }); } finally { db.close(); }
}
const keys = () => rows().then(items => items.map(item => String(item['id'])));
function bigCandidate(edit: number, taskCount = 180): SnapshotCandidate {
  const savedAt = new Date(Date.UTC(2026, 11, 6, 0, 0, edit)).toISOString();
  const tasks = Array.from({ length: taskCount }, (_, index) => ({ id: `task-${index}`, title: `任务 ${index}`, content: `稳定内容 ${index} `.repeat(180) }));
  tasks[tasks.length - 1] = { ...tasks[tasks.length - 1], title: `任务 ${edit}` };
  return { id: crypto.randomUUID(), ownerUserId: owner, savedAt, payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [{ id: 'project-1', name: 'project', tasks }] }) };
}
async function deleteRaw(id: string): Promise<void> {
  const db = await open();
  try { await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
  }); } finally { db.close(); }
}
async function putRaw(value: Record<string, unknown>): Promise<void> {
  const db = await open();
  try { await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).put(value);
    tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
  }); } finally { db.close(); }
}
const nameOf = async (ownerUserId = owner): Promise<string | null> => {
  const record = await raw(`offline-snapshot:${ownerUserId}`) as { data?: string } | undefined;
  return record?.data ? (JSON.parse(record.data) as { name: string }).name : null;
};

async function expectCode(promise: Promise<unknown>, code: SnapshotAuthorityError['code']): Promise<void> {
  let failure: unknown;
  try { await promise; } catch (error) { failure = error; }
  expect(failure).toMatchObject({ name: 'SnapshotAuthorityError', code });
}

describe('SnapshotDurableAuthority reservation and commit', () => {
  it('shares one per-owner ordinal across independent instances with a real fake-IDB', async () => {
    const a = authority(); const b = authority();
    try {
      const first = await a.reserve(candidate('A')); const second = await b.reserve(candidate('B'));
      expect(second.ordinal).toBe(first.ordinal + 1);
      expect((await authority().reserve(candidate('C'))).ordinal).toBe(first.ordinal + 2);
    } finally { a.close(); b.close(); }
  });

  it('accepts B then A while A is older: A stale, snapshot and receipt stay B', async () => {
    const a = authority(); const b = authority();
    try {
      const ca = candidate('A'); const cb = candidate('B');
      const ra = await a.reserve(ca); const rb = await b.reserve(cb);
      expect(await a.commit({ ownerUserId: owner, candidateId: cb.id })).toMatchObject({ status: 'committed', ordinal: rb.ordinal });
      const stale = await b.commit({ ownerUserId: owner, candidateId: ca.id });
      expect(stale).toMatchObject({ status: 'stale', ordinal: ra.ordinal, currentCandidateId: cb.id });
      expect(await nameOf()).toBe('B');
      const exported = await a.exportOwner(owner);
      expect(exported.current?.candidateId).toBe(cb.id);
      expect(exported.receipts.map(receipt => receipt.candidateId)).toEqual([cb.id]);
      expect(exported.journal).toEqual(expect.arrayContaining([
        expect.objectContaining({ candidateId: cb.id, outcome: 'committed' }),
        expect.objectContaining({ candidateId: ca.id, outcome: 'stale' }),
      ]));
      expect(exported.candidates.map(row => row.candidateId)).toEqual([ca.id, cb.id]);
    } finally { a.close(); b.close(); }
  });

  it('fails B commit: snapshot untouched, only A becomes eligible, then A commit advances', async () => {
    const a = authority(); const b = authority();
    try {
      const ca = candidate('A'); const cb = candidate('B');
      const ra = await a.reserve(ca); const rb = await b.reserve(cb);
      expect(rb.ordinal).toBeGreaterThan(ra.ordinal);
      let aborted = false;
      const original = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        if (!aborted && (args[0] as { id?: string }).id === `__snapshot-authority:current:${owner}`) { aborted = true; this.transaction.abort(); }
        return original.apply(this, args as Parameters<IDBObjectStore['put']>);
      });
      let failure: unknown;
      try { await b.commit({ ownerUserId: owner, candidateId: cb.id }); } catch (error) { failure = error; }
      spy.mockRestore();
      expect(aborted).toBe(true); expect(failure).toMatchObject({ code: 'storage-failure' });
      expect(await nameOf()).toBeNull();
      expect(await a.commit({ ownerUserId: owner, candidateId: ca.id })).toMatchObject({ status: 'committed', ordinal: ra.ordinal });
      expect(await nameOf()).toBe('A');
    } finally { a.close(); b.close(); }
  });
});

describe('SnapshotDurableAuthority resident binding and ordering', () => {
  it('rejects a rebased snapshot when a newer writer changes its verified baseline', async () => {
    const a = authority();
    const b = authority();
    try {
      const baseline = await a.reserve(candidate('original baseline'));
      await a.commit(baseline);
      const concurrent = await b.reserve(candidate('edit from another writer'));
      const recovery = await a.reserve(candidate('recovery based on the original baseline'));
      await b.commit(concurrent);
      expect(recovery.ordinal).toBeGreaterThan(concurrent.ordinal);
      const before = await a.exportOwner(owner);

      await expect(a.commit(recovery, { expectedCurrent: baseline })).rejects.toMatchObject({ code: 'restore-stale' });

      expect(await a.exportOwner(owner)).toEqual(before);
      const rebuilt = await a.reserve(candidate('recovery rebuilt from the verified current projection'));
      await expect(a.commit(rebuilt, { expectedCurrent: concurrent })).resolves.toMatchObject({ status: 'committed' });
      await expect(a.commit(rebuilt, { expectedCurrent: concurrent })).resolves.toMatchObject({ status: 'already-committed' });
    } finally {
      a.close();
      b.close();
    }
  });

  it('is idempotent per binding and fails closed on rebinding', async () => {
    const a = authority(); const b = authority();
    try {
      const first = candidate('First');
      const r1 = await a.reserve(first); const r2 = await b.reserve({ ...first });
      expect(r2).toEqual(r1);
      await expectCode(b.reserve({ ...first, payload: JSON.stringify({ name: 'changed', ownerUserId: owner, projects: [] }) }), 'rebinding');
      await expectCode(b.reserve({ ...first, savedAt: '2027-01-01T00:00:00Z' }), 'rebinding');
      expect((await a.reserve(candidate('Second'))).ordinal).toBe(r1.ordinal + 1);
    } finally { a.close(); b.close(); }
  });

  it('is idempotent on commit; a stale older B never displaces committed A, even after a failed newer commit', async () => {
    const a = authority(); const b = authority();
    try {
      const ca = candidate('A'); const cb = candidate('B'); const cc = candidate('C');
      await b.reserve(cb);
      const ra = await a.reserve(ca);
      expect(ra.ordinal).toBe(2);
      expect(await a.commit({ ownerUserId: owner, candidateId: ca.id })).toMatchObject({ status: 'committed' });
      expect(await a.commit({ ownerUserId: owner, candidateId: ca.id })).toMatchObject({ status: 'already-committed', receiptId: `__snapshot-authority:receipt:${owner}:${ra.ordinal}` });
      const rc = await b.reserve(cc);
      expect(rc.ordinal).toBe(3);
      let aborted = false;
      const original = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        if (!aborted && (args[0] as { id?: string }).id === `__snapshot-authority:current:${owner}`) { aborted = true; this.transaction.abort(); }
        return original.apply(this, args as Parameters<IDBObjectStore['put']>);
      });
      try { await expectCode(b.commit({ ownerUserId: owner, candidateId: cc.id }), 'storage-failure'); } finally { spy.mockRestore(); }
      expect(aborted).toBe(true);
      expect(await b.commit({ ownerUserId: owner, candidateId: cb.id })).toMatchObject({ status: 'stale', currentCandidateId: ca.id });
      const exported = await a.exportOwner(owner);
      expect(await nameOf()).toBe('A');
      expect(exported.current?.candidateId).toBe(ca.id);
      expect(exported.receipts).toEqual([expect.objectContaining({ candidateId: ca.id, ordinal: ra.ordinal })]);
      expect(exported.candidates.find(row => row.candidateId === cb.id)?.payload).toContain('B');
      expect(exported.candidates.find(row => row.candidateId === cc.id)?.payload).toContain('C');
    } finally { a.close(); b.close(); }
  });
});

describe('SnapshotDurableAuthority validation and lifecycle', () => {
  it('rejects foreign owner, non-UUID ID, bad savedAt, non-string payload and overflow before writes', async () => {
    const a = authority({ ownerUserId: owner });
    const tiny = authority({ maxPayloadBytes: 8 });
    try {
      await expectCode(a.reserve(candidate('foreign', { ownerUserId: crypto.randomUUID() })), 'foreign-owner');
      await expectCode(a.reserve(candidate('id', { id: 'not-a-uuid' })), 'invalid-request');
      await expectCode(a.reserve(candidate('time', { savedAt: 'not-a-date' })), 'invalid-request');
      await expectCode(a.reserve(candidate('bytes', { payload: 42 as unknown as string })), 'invalid-request');
      await expectCode(tiny.reserve(candidate('overflow')), 'payload-overflow');
      expect(await rows()).toEqual([]);
    } finally { a.close(); tiny.close(); }
  });

  it('enforces owner scope, foreign resume restore and closed lifecycle', async () => {
    const a = authority({ ownerUserId: owner });
    try {
      await expectCode(a.exportOwner(crypto.randomUUID()), 'foreign-owner');
      await expectCode(a.restoreInspectOnly({ ownerUserId: crypto.randomUUID(), candidates: [] }), 'foreign-owner');

    } finally { a.close(); }
    await expectCode(a.reserve(candidate('closed')), 'closed');
    await expectCode(a.exportOwner(owner), 'closed');
    a.close();
  });

  it('reports schema-unavailable without an injected or global IndexedDB', async () => {
    const saved = globalThis.indexedDB;
    Reflect.deleteProperty(globalThis, 'indexedDB');
    const isolated = new SnapshotDurableAuthority({ dbName: 'x' });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try { await expectCode(isolated.reserve(candidate('none')), 'schema-unavailable'); }
    finally { quiet.mockRestore(); isolated.close(); Object.defineProperty(globalThis, 'indexedDB', { configurable: true, writable: true, value: saved }); }
  });
});

describe('SnapshotDurableAuthority export and inspect-only restore', () => {
  it('exports deterministic raw evidence and does not import inspect-only rows as authority', async () => {
    const a = authority(); const b = authority();
    try {
      const reserved = await a.reserve(candidate('Committed'));
      await a.commit({ ownerUserId: owner, candidateId: reserved.candidateId });
      const first = await a.exportOwner(owner); const second = await a.exportOwner(owner);
      expect(second).toEqual(first);
      expect(first.snapshot?.payload).toBe(reserved.payload);
      expect(first.candidates).toEqual([expect.objectContaining({ candidateId: reserved.candidateId, ordinal: reserved.ordinal, origin: 'reservation', payload: reserved.payload })]);
      const inspect: SnapshotEvidenceRecord = { ...reserved, candidateId: crypto.randomUUID(), ordinal: reserved.ordinal + 5, origin: 'restore-inspect' };
      const restored = await b.restoreInspectOnly({ ownerUserId: owner, candidates: [inspect] });
      expect(restored.imported).toEqual([inspect.candidateId]);
      await expectCode(b.commit({ ownerUserId: owner, candidateId: inspect.candidateId }), 'invalid-request');
      expect(await nameOf()).toBe('Committed');
      expect((await b.exportOwner(owner)).candidates).toEqual(expect.arrayContaining([
        expect.objectContaining({ candidateId: inspect.candidateId, origin: 'restore-inspect' }),
      ]));
    } finally { a.close(); b.close(); }
  });

  it('rejects the entire restore union on a same-ID different binding before any effect', async () => {
    const a = authority();
    try {
      const existing = await a.reserve(candidate('Existing'));
      const conflict: SnapshotEvidenceRecord = { ...existing, payload: JSON.stringify({ name: 'tampered', ownerUserId: owner, savedAt: existing.savedAt, projects: [] }), origin: 'restore-inspect' };
      const fresh: SnapshotEvidenceRecord = { ...existing, candidateId: crypto.randomUUID(), ordinal: existing.ordinal + 9, origin: 'restore-inspect' };
      await expectCode(a.restoreInspectOnly({ ownerUserId: owner, candidates: [fresh, conflict] }), 'restore-conflict');
      expect(await keys()).not.toContain(`__snapshot-authority:candidate:${owner}:${fresh.candidateId}`);
      expect((await a.exportOwner(owner)).candidates.map(row => row.candidateId)).toEqual([existing.candidateId]);
    } finally { a.close(); }
  });

  it('retains original bytes and surfaces malformed owner rows as unreadable without wiping them', async () => {
    const a = authority();
    try {
      const ok = await a.reserve(candidate('Ok'));
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite'); const store = tx.objectStore(STORE);
        store.put({ id: `__snapshot-authority:candidate:${owner}:${crypto.randomUUID()}`, kind: 'candidate', schemaVersion: 1, ownerUserId: owner, candidateId: 'broken', savedAt: 'x', payload: 'raw-bytes-kept', ordinal: 99, origin: 'reservation' });
        tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
      });
      db.close();
      const exported = await a.exportOwner(owner);
      expect(exported.candidates.map(row => row.candidateId)).toEqual([ok.candidateId]);
      expect(exported.unreadable).toHaveLength(1);
      expect((exported.unreadable[0].raw as { payload: string }).payload).toBe('raw-bytes-kept');
      expect(await keys()).toContain(exported.unreadable[0].key);
    } finally { a.close(); }
  });
});

describe('SnapshotDurableAuthority storage compatibility', () => {
  it('reuses the existing v1 snapshots store without a version upgrade and coexists with the legacy record', async () => {
    const legacyId = `offline-snapshot:${owner}`;
    const seeded = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = seeded.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ id: legacyId, ownerUserId: owner, data: JSON.stringify({ name: 'legacy' }) });
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
    });
    seeded.close();
    const a = authority();
    try {
      const [registered, current] = await Promise.all([a.reserve(candidate('next')), a.commit({ ownerUserId: owner, candidateId: crypto.randomUUID() }).catch(() => null)]);
      expect(registered.ordinal).toBe(1); expect(current).toBeNull();
      const db = await open();
      const version = db.version; db.close();
      expect(version).toBe(1);
      expect((await raw(legacyId) as { data: string }).data).toContain('legacy');
      expect(await nameOf()).toBe('legacy');
    } finally { a.close(); }
  });
});
describe('SnapshotDurableAuthority chunked history', () => {
  it('deduplicates immutable edit history instead of storing a full payload per candidate', async () => {
    const a = authority();
    try {
      const inputs = Array.from({ length: 12 }, (_, index) => bigCandidate(index));
      for (const input of inputs) {
        const reserved = await a.reserve(input);
        expect((await a.commit(reserved)).status).toBe('committed');
      }
      const stored = await rows();
      const candidates = stored.filter(row => row['kind'] === 'candidate');
      expect(candidates).toHaveLength(inputs.length);
      expect(candidates.every(row => row['payload'] == null && row['payloadRef'] !== undefined)).toBe(true);
      const chunkCount = stored.filter(row => row['kind'] === 'chunk').length;
      const firstRefs = (candidates[0]['payloadRef'] as { chunks: unknown[] }).chunks.length;
      expect(chunkCount).toBeLessThanOrEqual(firstRefs + inputs.length * 2);
      const storedBytes = new TextEncoder().encode(JSON.stringify(stored)).byteLength;
      expect(storedBytes).toBeLessThan(new TextEncoder().encode(inputs[0].payload).byteLength * 5);
      const exported = await a.exportOwner(owner);
      for (const input of inputs) expect(exported.candidates.find(row => row.candidateId === input.id)?.payload).toBe(input.payload);
    } finally { a.close(); }
  });

  it('fails committed reads closed when a chunk is missing or damaged', async () => {
    const a = authority();
    try {
      const input = bigCandidate(1);
      const reserved = await a.reserve(input);
      await a.commit(reserved);
      const candidateRow = await raw(`__snapshot-authority:candidate:${owner}:${input.id}`) as { payloadRef: { chunks: { digest: string; length: number }[] } };
      const victim = candidateRow.payloadRef.chunks[1];
      const chunkId = `__snapshot-authority:chunk:${owner}:${victim.digest}`;
      await deleteRaw(chunkId);
      await expectCode(a.readCommittedCurrent(owner), 'corrupt-metadata');
      const missingExport = await a.exportOwner(owner);
      expect(missingExport.candidates).toHaveLength(0);
      expect(missingExport.unreadable.some(row => row.key.includes(input.id))).toBe(true);

      const damagedInput = bigCandidate(2);
      const damagedReserved = await a.reserve(damagedInput);
      await a.commit(damagedReserved);
      const damagedRow = await raw(`__snapshot-authority:candidate:${owner}:${damagedInput.id}`) as { payloadRef: { chunks: { digest: string; length: number }[] } };
      const target = damagedRow.payloadRef.chunks[0];
      const damagedId = `__snapshot-authority:chunk:${owner}:${target.digest}`;
      const chunk = await raw(damagedId) as { data: string };
      await putRaw({ ...chunk, data: `${chunk.data.slice(0, -1)}x` });
      await expectCode(a.readCommittedCurrent(owner), 'corrupt-metadata');
    } finally { a.close(); }
  });

  it('rolls back candidate rows and chunks when reservation aborts before the counter write', async () => {
    const a = authority();
    try {
      const input = bigCandidate(3);
      const original = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        if ((args[0] as { id?: string }).id === `__snapshot-authority:counter:${owner}`) this.transaction.abort();
        return original.apply(this, args as Parameters<IDBObjectStore['put']>);
      });
      let failure: unknown;
      try { await a.reserve(input); } catch (error) { failure = error; }
      spy.mockRestore();
      expect(failure).toMatchObject({ code: 'storage-failure' });
      expect(await raw(`__snapshot-authority:candidate:${owner}:${input.id}`)).toBeUndefined();
      expect((await rows()).some(row => row['kind'] === 'chunk')).toBe(false);
    } finally { a.close(); }
  });

  it('uses manifest chunk keys instead of scanning owner history on reserve and commit', async () => {
    const a = authority();
    try {
      await a.reserve(bigCandidate(10));
      const original = IDBObjectStore.prototype.getAll;
      let scans = 0;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args) {
        scans += 1;
        return original.apply(this, args as Parameters<IDBObjectStore['getAll']>);
      });
      const next = await a.reserve(bigCandidate(11));
      await a.commit(next);
      spy.mockRestore();
      expect(scans).toBe(0);
    } finally { a.close(); }
  });

  it('verifies the whole payload digest before a candidate can commit durably', async () => {
    const a = authority();
    try {
      const input = bigCandidate(12);
      await a.reserve(input);
      const key = `__snapshot-authority:candidate:${owner}:${input.id}`;
      const row = await raw(key) as { payloadRef: { wholeDigest: string } };
      await putRaw({ ...row, payloadRef: { ...row.payloadRef, wholeDigest: `sha256:${'0'.repeat(64)}` } });
      await expectCode(a.commit({ ownerUserId: owner, candidateId: input.id }), 'corrupt-metadata');
      expect(await nameOf()).toBeNull();
    } finally { a.close(); }
  });

  it('reads legacy candidate payload rows and preserves exact bytes through inspect-only restore', async () => {
    const a = authority();
    try {
      const legacy = candidate('legacy-row');
      await putRaw({
        id: `__snapshot-authority:candidate:${owner}:${legacy.id}`, kind: 'candidate', schemaVersion: 1,
        ownerUserId: owner, candidateId: legacy.id, savedAt: legacy.savedAt, payload: legacy.payload, ordinal: 1, origin: 'reservation',
      });
      const legacyExport = await a.exportOwner(owner);
      expect(legacyExport.candidates.find(row => row.candidateId === legacy.id)?.payload).toBe(legacy.payload);

      const restored = bigCandidate(4);
      await a.restoreInspectOnly({ ownerUserId: owner, candidates: [{ ...restored, candidateId: restored.id, ordinal: 2, origin: 'restore-inspect' }] });
      const stored = await raw(`__snapshot-authority:candidate:${owner}:${restored.id}`) as Record<string, unknown>;
      expect(stored['payload']).toBeNull();
      expect(stored['payloadRef']).toBeDefined();
      const after = await a.exportOwner(owner);
      expect(after.candidates.find(row => row.candidateId === restored.id)?.payload).toBe(restored.payload);
    } finally { a.close(); }
  });
});

describe('SnapshotDurableAuthority payload binding', () => {
  it('refuses payload owner/savedAt/projects that disagree with the candidate binding', async () => {
    const a = authority();
    try {
      await expectCode(a.reserve(candidate('owner-mismatch', { payload: JSON.stringify({ ownerUserId: crypto.randomUUID(), savedAt: '2026-12-06T00:00:00Z', projects: [] }) })), 'rebinding');
      await expectCode(a.reserve(candidate('not-json', { payload: 'raw' })), 'invalid-request');
      const savedAt = '2026-12-06T01:02:03Z';
      const expected = { id: crypto.randomUUID(), ownerUserId: owner, savedAt, payload: JSON.stringify({ ownerUserId: owner, savedAt, projects: [] }) };
      expect(await a.reserve(expected)).toEqual({ candidateId: expected.id, ownerUserId: owner, ordinal: 1, savedAt, payload: expected.payload });
      expect(await rows()).toEqual(expect.arrayContaining([expect.objectContaining({ id: `__snapshot-authority:candidate:${owner}:${expected.id}` })]));
    } finally { a.close(); }
  });
});
describe('SnapshotDurableAuthority order property (overlap)', () => {
  it('exactly one overlapping reservation per owner wins the commit, abandoned candidates are retained', async () => {
    for (let round = 0; round < 8; round++) {
      factory = new IDBFactory(); owner = crypto.randomUUID();
      const a = authority(); const b = authority();
      const [first, second] = await Promise.all([a.reserve(candidate(`r${round}-a`)), b.reserve(candidate(`r${round}-b`))]);
      const winner = first.ordinal > second.ordinal ? first : second;
      const loser = winner === first ? second : first;
      const committed = await authority().commit({ ownerUserId: owner, candidateId: winner.candidateId });
      const stale = await authority().commit({ ownerUserId: owner, candidateId: loser.candidateId });
      expect(committed).toMatchObject({ status: 'committed', ordinal: winner.ordinal });
      expect(stale).toMatchObject({ status: 'stale', currentCandidateId: winner.candidateId });
      const exported = await authority().exportOwner(owner);
      expect(exported.candidates).toHaveLength(2);
      expect(exported.candidates.find(row => row.candidateId === loser.candidateId)?.payload).toBe(loser.payload);
      expect(exported.journal.filter(row => row.outcome === 'committed')).toHaveLength(1);
      a.close(); b.close();
    }
  });
});
describe('SnapshotDurableAuthority controlled restore CAS', () => {
  function restorePayload(name: string, savedAt: string, ownerUserId = owner): string {
    return JSON.stringify({ name, ownerUserId, savedAt, projects: [] });
  }

  it('rejects a live current that is not an expected lineage and mutates nothing', async () => {
    const auth = authority();
    try {
      const current = authority();
      const forward = current;
      const after = await forward.reserve({ id: crypto.randomUUID(), ownerUserId: owner, savedAt: '2026-12-06T00:00:02Z', payload: restorePayload('after', '2026-12-06T00:00:02Z') });
      expect((await forward.commit(after)).status).toBe('committed');
      const before = restorePayload('before', '2026-12-06T00:00:00Z');
      await expect(auth.restoreCommittedCurrent({
        ownerUserId: owner, candidateId: crypto.randomUUID(), savedAt: '2026-12-06T00:00:00Z',
        payload: before, acceptCurrent: [{ candidateId: crypto.randomUUID(), ordinal: 1 }],
      })).rejects.toMatchObject({ code: 'restore-stale' });
      const live = await forward.readCommittedCurrent(owner);
      expect(live && JSON.parse(live.payload).name).toBe('after');
      current.close();
    } finally { auth.close(); }
  });

  it('restores before bytes when the live current is the exact expected forward candidate, preserving history', async () => {
    const auth = authority();
    try {
      const forward = authority();
      const afterReservation = await forward.reserve({ id: crypto.randomUUID(), ownerUserId: owner, savedAt: '2026-12-06T00:00:02Z', payload: restorePayload('after', '2026-12-06T00:00:02Z') });
      expect((await forward.commit(afterReservation)).status).toBe('committed');
      const restoreId = crypto.randomUUID();
      const before = restorePayload('before', '2026-12-06T00:00:00Z');
      const result = await auth.restoreCommittedCurrent({
        ownerUserId: owner, candidateId: restoreId, savedAt: '2026-12-06T00:00:00Z',
        payload: before, acceptCurrent: [{ candidateId: afterReservation.candidateId, ordinal: 1 }],
      });
      expect(result.status).toBe('restored');
      const live = await forward.readCommittedCurrent(owner);
      expect(live && JSON.parse(live.payload).name).toBe('before');
      expect(live!.savedAt).toBe('2026-12-06T00:00:00Z');
      // History: the forward candidate row and the now restored candidate are both retained.
      const exported = await forward.exportOwner(owner);
      const ids = exported.candidates.map(c => c.candidateId);
      expect(ids).toContain(afterReservation.candidateId);
      expect(ids).toContain(restoreId);
      forward.close();
    } finally { auth.close(); }
  });

  it('accepts an explicitly-absent current (null) only when there truly is no current', async () => {
    const auth = authority();
    try {
      const restoreId = crypto.randomUUID();
      const result = await auth.restoreCommittedCurrent({
        ownerUserId: owner, candidateId: restoreId, savedAt: '2026-12-06T00:00:00Z',
        payload: restorePayload('before', '2026-12-06T00:00:00Z'), acceptCurrent: null,
      });
      expect(result.status).toBe('restored');
      const live = await auth.readCommittedCurrent(owner);
      expect(live && JSON.parse(live.payload).name).toBe('before');
    } finally { auth.close(); }
  });

  it('mirrors a restored current inside the authoritative CAS transaction', async () => {
    const auth = authority();
    try {
      const restoreId = crypto.randomUUID();
      await auth.restoreCommittedCurrent({
        ownerUserId: owner, candidateId: restoreId, savedAt: '2026-12-06T00:00:00Z',
        payload: restorePayload('before', '2026-12-06T00:00:00Z'), acceptCurrent: null,
      });
      const mirrored = await auth.mirrorCurrent({ ownerUserId: owner, candidateId: restoreId }, () => true);
      expect(mirrored.status).toBe('mirrored');
    } finally { auth.close(); }
  });
});
