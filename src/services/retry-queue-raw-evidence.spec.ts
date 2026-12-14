import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RETRY_QUEUE_EXPORT_DIVERGENCE_CODE,
  isRetryQueueExportDivergenceError,
  readRetryQueueRawEvidence,
} from './retry-queue-raw-evidence';

const DB_NAME = 'nanoflow-retry-queue';
const STORE_NAME = 'offline_mutation_queue';
const STORAGE_KEY = 'nanoflow.retry-queue';

function item(id: string, operationId: string, ownerUserId = 'user-1', content = id) {
  return {
    id,
    operationId,
    sourceUserId: ownerUserId,
    type: 'task',
    operation: 'upsert',
    data: { id: `task-${id}`, content },
    projectId: 'project-1',
    retryCount: 0,
    createdAt: 1,
  };
}

async function seedIndexedDb(items: ReturnType<typeof item>[]): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    items.forEach(entry => tx.objectStore(STORE_NAME).put(entry));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function readIndexedDbItems(): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).getAll();
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}
describe('RetryQueueRawEvidence', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('preserves both source records without selecting a winner', async () => {
    const indexedDbItem = item('idb-1', '11111111-1111-4111-8111-111111111111');
    const localStorageItem = item('local-1', '22222222-2222-4222-8222-222222222222');
    await seedIndexedDb([indexedDbItem]);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, items: [localStorageItem], savedAt: 2 }));

    const beforeIdb = await readIndexedDbItems();
    const beforeLocal = localStorage.getItem(STORAGE_KEY);
    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(await readIndexedDbItems()).toEqual(beforeIdb);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(beforeLocal);
    expect(evidence.restorable).toBe(false);
    expect(evidence.selection).toBe('none');
    expect(evidence.sources.indexedDB.items).toEqual([
      expect.objectContaining({ operationId: indexedDbItem.operationId }),
    ]);
    expect(evidence.sources.localStorage.items).toEqual([
      expect.objectContaining({ operationId: localStorageItem.operationId }),
    ]);
    expect(evidence.sources.indexedDB.items[0]?.id).toBe('idb-1');
    expect(evidence.sources.localStorage.items[0]?.id).toBe('local-1');
  });

  it('does not export foreign envelope fields or raw bytes', async () => {
    const ownerItem = item('local-owner-only', '88888888-8888-4888-8888-888888888888');
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      items: [ownerItem],
      savedAt: 2,
      foreignSecret: 'must-not-leak',
    }));

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const serialized = JSON.stringify(evidence);

    expect(evidence.sources.localStorage.items).toHaveLength(1);
    expect(evidence.sources.localStorage.rawTextIncluded).toBe(false);
    expect(serialized).not.toContain('foreignSecret');
    expect(serialized).not.toContain('must-not-leak');
  });
  it('keeps owner items but omits raw text when the source contains foreign owners', async () => {
    const ownerItem = item('idb-owner', '33333333-3333-4333-8333-333333333333');
    const foreignItem = item('idb-foreign', '44444444-4444-4444-8444-444444444444', 'user-2');
    await seedIndexedDb([ownerItem, foreignItem]);
    const localOwner = item('local-owner', '55555555-5555-4555-8555-555555555555');
    const localForeign = item('local-foreign', '66666666-6666-4666-8666-666666666666', 'user-2');
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      items: [localOwner, localForeign],
      savedAt: 2,
    }));

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.readStatus).toBe('partial');
    expect(evidence.sources.localStorage.readStatus).toBe('partial');
    expect(evidence.sources.indexedDB.items.map(entry => entry.id)).toEqual(['idb-owner']);
    expect(evidence.sources.indexedDB.foreignItemCount).toBe(1);
    expect(evidence.sources.localStorage.items.map(entry => entry.id)).toEqual(['local-owner']);
    expect(evidence.sources.localStorage.foreignItemCount).toBe(1);
    expect(evidence.sources.localStorage.rawTextIncluded).toBe(false);
    expect(evidence.coverage.ownerScoped).toBe(false);
  });


  it('marks non-JSON-safe owner rows partial and does not project them', async () => {
    const unsafe = item('idb-unsafe', '77777777-7777-4777-8777-777777777777');
    unsafe.data = { ...unsafe.data, bytes: new Uint8Array([1, 2]) } as unknown as typeof unsafe.data;
    await seedIndexedDb([unsafe]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.readStatus).toBe('partial');
    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(1);
    expect(evidence.sources.indexedDB.items).toEqual([]);
  });
  it('recognizes divergence by safe code only, never by message', () => {
    const divergent = Object.assign(new Error('message may contain private data'), {
      code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE,
    });
    expect(isRetryQueueExportDivergenceError(divergent)).toBe(true);
    expect(isRetryQueueExportDivergenceError(new Error('RetryQueue export divergence'))).toBe(false);
    expect(isRetryQueueExportDivergenceError({ code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE })).toBe(false);
  });

  it('reports missing and malformed sources explicitly without writing or throwing', async () => {
    localStorage.setItem(STORAGE_KEY, '{broken-json');

    const before = (await indexedDB.databases()).map(database => database.name);
    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const after = (await indexedDB.databases()).map(database => database.name);

    expect(after).toEqual(before);
    expect(evidence.sources.indexedDB.readStatus).toBe('missing');
    expect(evidence.sources.localStorage.readStatus).toBe('malformed');
    expect(evidence.sources.localStorage.items).toEqual([]);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('{broken-json');
  });
});
