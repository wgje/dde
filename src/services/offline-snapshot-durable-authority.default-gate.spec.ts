import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SnapshotDurableAuthority, type SnapshotCandidate } from './offline-snapshot-durable-authority';

const DB = 'nanoflow-offline-snapshots';
const STORE = 'snapshots';
const OWNER = 'default-gate-owner';
let factory: IDBFactory;

beforeEach(() => { factory = new IDBFactory(); vi.stubGlobal('indexedDB', factory); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function payload(edit: number, taskCount = 80): string {
  const savedAt = new Date(Date.UTC(2026, 11, 7, 0, 0, edit)).toISOString();
  const tasks = Array.from({ length: taskCount }, (_, index) => ({
    id: `task-${index}`, title: `task ${index}`, content: `stable block ${index} `.repeat(80),
  }));
  if (edit > 0) tasks.unshift({ id: `inserted-${edit}`, title: `front ${edit}`, content: 'front insertion '.repeat(40) });
  return JSON.stringify({ ownerUserId: OWNER, savedAt, projects: [{ id: 'project-1', name: 'project', tasks }] });
}

function candidate(edit: number): SnapshotCandidate {
  const body = payload(edit);
  const savedAt = (JSON.parse(body) as { savedAt: string }).savedAt;
  return { id: crypto.randomUUID(), ownerUserId: OWNER, savedAt, payload: body };
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function rows(): Promise<Record<string, unknown>[]> {
  const db = await open();
  try { return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const request = tx.objectStore(STORE).getAll();
    request.onsuccess = () => resolve(request.result as Record<string, unknown>[]);
    request.onerror = () => reject(request.error);
  }); } finally { db.close(); }
}

async function raw(id: string): Promise<unknown> {
  const db = await open();
  try { return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const request = tx.objectStore(STORE).get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }); } finally { db.close(); }
}

async function putRaw(value: Record<string, unknown>): Promise<void> {
  const db = await open();
  try { await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  }); } finally { db.close(); }
}

async function expectCorrupt(promise: Promise<unknown>): Promise<void> {
  let failure: unknown;
  try { await promise; } catch (error) { failure = error; }
  expect(failure).toMatchObject({ name: 'SnapshotAuthorityError', code: 'corrupt-metadata' });
}

describe('SnapshotDurableAuthority default bounded gate', () => {
  it('keeps storage amplification bounded across front insertions that move chunk boundaries', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: OWNER });
    try {
      const inputs = Array.from({ length: 16 }, (_, index) => candidate(index));
      for (const input of inputs) {
        const reserved = await authority.reserve(input);
        expect((await authority.commit(reserved)).status).toBe('committed');
      }
      const stored = await rows();
      const candidates = stored.filter(row => row['kind'] === 'candidate')
        .sort((left, right) => Number(left['ordinal']) - Number(right['ordinal']));
      const chunks = stored.filter(row => row['kind'] === 'chunk');
      const firstManifest = candidates[0]['payloadRef'] as { chunks: unknown[] };
      const storedBytes = new TextEncoder().encode(JSON.stringify(stored)).byteLength;
      const payloadBytes = new TextEncoder().encode(inputs[0].payload).byteLength;
      console.log('SNAPSHOT_STORAGE ' + JSON.stringify({ edits: inputs.length, payloadBytes, storedBytes, chunks: chunks.length, firstChunks: firstManifest.chunks.length }));
      expect(chunks.length).toBeLessThanOrEqual(firstManifest.chunks.length + inputs.length * 2);
      expect(storedBytes).toBeLessThan(payloadBytes * 5);
      const exported = await authority.exportOwner(OWNER);
      for (const input of inputs) {
        expect(exported.candidates.find(row => row.candidateId === input.id)?.payload).toBe(input.payload);
      }
    } finally { authority.close(); }
  });

  it('bounds commit reads by manifest length instead of owner history', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: OWNER });
    try {
      for (let index = 0; index < 4; index += 1) {
        const input = candidate(index);
        const reserved = await authority.reserve(input);
        await authority.commit(reserved);
      }
      const input = candidate(4);
      const reserved = await authority.reserve(input);
      const row = await raw(`__snapshot-authority:candidate:${OWNER}:${input.id}`) as { payloadRef: { chunks: unknown[] } };
      const chunkCount = row.payloadRef.chunks.length;
      const originalGet = IDBObjectStore.prototype.get;
      const originalGetAll = IDBObjectStore.prototype.getAll;
      let gets = 0;
      let scans = 0;
      IDBObjectStore.prototype.get = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
        gets += 1;
        return originalGet.apply(this, args);
      } as IDBObjectStore['get'];
      IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['getAll']>) {
        scans += 1;
        return originalGetAll.apply(this, args);
      } as IDBObjectStore['getAll'];
      try { expect((await authority.commit(reserved)).status).toBe('committed'); }
      finally {
        IDBObjectStore.prototype.get = originalGet;
        IDBObjectStore.prototype.getAll = originalGetAll;
      }
      console.log('SNAPSHOT_READS ' + JSON.stringify({ chunkCount, gets, scans }));
      expect(scans).toBe(0);
      expect(gets).toBeLessThanOrEqual(chunkCount * 2 + 4);
    } finally { authority.close(); }
  });

  it('fails closed when a referenced chunk is damaged', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: OWNER });
    try {
      const input = candidate(1);
      const reserved = await authority.reserve(input);
      await authority.commit(reserved);
      const row = await raw(`__snapshot-authority:candidate:${OWNER}:${input.id}`) as { payloadRef: { chunks: { digest: string }[] } };
      const key = `__snapshot-authority:chunk:${OWNER}:${row.payloadRef.chunks[0].digest}`;
      const chunk = await raw(key) as { data: string };
      await putRaw({ ...chunk, data: `${chunk.data.slice(0, -1)}x` });
      await expectCorrupt(authority.readCommittedCurrent(OWNER));
    } finally { authority.close(); }
  });

  it('fails closed when chunk order is rearranged under a stale whole digest', async () => {
    const authority = new SnapshotDurableAuthority({ indexedDB: factory, ownerUserId: OWNER });
    try {
      const input = candidate(1);
      const reserved = await authority.reserve(input);
      await authority.commit(reserved);
      const key = `__snapshot-authority:candidate:${OWNER}:${input.id}`;
      const row = await raw(key) as { payloadRef: { chunks: { digest: string }[] } };
      expect(row.payloadRef.chunks.length).toBeGreaterThan(1);
      const reversed = [...row.payloadRef.chunks].reverse();
      await putRaw({ ...row, payloadRef: { ...row.payloadRef, chunks: reversed } });
      const stored = await rows();
      const chunkData = new Map(stored.filter(item => item['kind'] === 'chunk').map(item => [String(item['id']), String(item['data'])]));
      const reorderedPayload = reversed.map(ref => chunkData.get(`__snapshot-authority:chunk:${OWNER}:${ref.digest}`)).join('');
      const snapshotId = `offline-snapshot:${OWNER}`;
      const snapshot = await raw(snapshotId) as Record<string, unknown>;
      await putRaw({ ...snapshot, data: reorderedPayload });
      await expectCorrupt(authority.readCommittedCurrent(OWNER));
    } finally { authority.close(); }
  });
});
