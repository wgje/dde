import 'fake-indexeddb/auto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createRetryQueueServiceSpecHarness,
  type RetryQueueServiceSpecHarness,
} from './retry-queue-service.spec-fixture';
import { RetryQueueRemovalFenceLedgerError } from './retry-queue-base.service';
import {
  RetryQueueDurablePredecessorMissingError,
  RetryQueueStorageIdentityConflictError,
} from './retry-queue-storage.service';
import {
  parseRetryQueueRemovalFenceRecord,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX,
  RetryQueueUnprovableDescriptorError,
  type RetryQueuePersistedRemovalFenceRecord,
} from './retry-queue-fingerprint';
import { createBlackBoxEntry, createTask } from './retry-queue-test-data.spec-helpers';
import { isSyncOperationId } from '../../../../utils/sync-operation-id';
import type { RetryQueueItem } from './retry-queue.types';

const RETRY_QUEUE_DB = 'nanoflow-retry-queue';
const RETRY_QUEUE_STORE = 'offline_mutation_queue';
const RETRY_QUEUE_LOCAL_STORAGE_KEY = 'nanoflow.retry-queue';
const RETRY_QUEUE_COMPLETED_OPERATIONS_KEY = 'nanoflow.retry-queue.completed-operations';
const OWNER = 'test-user';
const PROJECT_ID = 'project-stale-predecessor';
const OLD_OPERATION = '11111111-1111-4111-8111-111111111111';

type OperationIdPresence = 'absent' | 'undefined' | 'null' | 'empty';

const OPERATION_ID_PRESENCES: OperationIdPresence[] = ['absent', 'undefined', 'null', 'empty'];

type DescriptorUnprovableCase = 'enumerable-getter' | 'non-enumerable-data' | 'symbol-getter';
const DESCRIPTOR_UNPROVABLE_CASES: DescriptorUnprovableCase[] = [
  'enumerable-getter',
  'non-enumerable-data',
  'symbol-getter',
];
const STRUCTURED_TOP_LEVEL_CASES = [
  {
    label: 'Map',
    original: () => new Map([['probe', 'old']]),
    replacement: () => new Map([['probe', 'changed']]),
    expectValue: (value: unknown) => {
      expect(value).toBeInstanceOf(Map);
      expect((value as Map<string, string>).get('probe')).toBe('changed');
    },
  },
  {
    label: 'Set',
    original: () => new Set(['old']),
    replacement: () => new Set(['changed']),
    expectValue: (value: unknown) => {
      expect(value).toBeInstanceOf(Set);
      expect((value as Set<string>).has('changed')).toBe(true);
    },
  },
  {
    label: 'Date',
    original: () => new Date(0),
    replacement: () => new Date(1),
    expectValue: (value: unknown) => {
      expect(value).toBeInstanceOf(Date);
      expect((value as Date).getTime()).toBe(1);
    },
  },
  {
    label: 'Array',
    original: () => ['old'],
    replacement: () => ['changed'],
    expectValue: (value: unknown) => {
      expect(Array.isArray(value)).toBe(true);
      expect(value).toEqual(['changed']);
    },
  },
] as const;

const harnesses: RetryQueueServiceSpecHarness[] = [];

beforeEach(async () => {
  localStorage.clear();
  await clearRetryQueueStore();
}, 10_000);

afterEach(async () => {
  for (const harness of harnesses.splice(0).reverse()) {
    await harness.teardown();
  }
  localStorage.clear();
  await clearRetryQueueStore();
  vi.restoreAllMocks();
}, 10_000);

function createItem(
  taskId: string,
  operationId: string,
  queueId: string = crypto.randomUUID(),
  sourceUserId: string = OWNER,
): RetryQueueItem {
  return {
    id: queueId,
    operationId,
    sourceUserId,
    type: 'task',
    operation: 'upsert',
    data: {
      id: taskId,
      title: 'Stale predecessor task',
      content: 'original content',
      stage: null,
      parentId: null,
      order: 0,
      rank: 0,
      status: 'active',
      x: 0,
      y: 0,
      createdDate: '2020-01-01T00:00:00.000Z',
      displayId: 'stale',
      updatedAt: '2026-12-14T00:00:00.000Z',
    },
    projectId: PROJECT_ID,
    retryCount: 0,
    createdAt: Date.now(),
  } as RetryQueueItem;
}

async function openRetryQueueDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(RETRY_QUEUE_DB, 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(RETRY_QUEUE_STORE)) {
        const store = db.createObjectStore(RETRY_QUEUE_STORE, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
        store.createIndex('type', 'type', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

async function readRetryQueueDb(): Promise<RetryQueueItem[]> {
  const db = await openRetryQueueDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(RETRY_QUEUE_STORE, 'readonly');
      const request = tx.objectStore(RETRY_QUEUE_STORE).getAll();
      request.onsuccess = () => resolve(request.result as RetryQueueItem[]);
      request.onerror = () => reject(request.error);
      tx.onabort = () => reject(tx.error ?? new Error('RetryQueue read aborted'));
    });
  } finally {
    db.close();
  }
}

async function seedRetryQueueDb(items: RetryQueueItem[]): Promise<void> {
  const db = await openRetryQueueDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(RETRY_QUEUE_STORE, 'readwrite');
      const store = tx.objectStore(RETRY_QUEUE_STORE);
      items.forEach(item => store.put(item));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('RetryQueue seed aborted'));
    });
  } finally {
    db.close();
  }
}

async function clearRetryQueueStore(): Promise<void> {
  const db = await openRetryQueueDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(RETRY_QUEUE_STORE, 'readwrite');
      tx.objectStore(RETRY_QUEUE_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('RetryQueue clear aborted'));
    });
  } finally {
    db.close();
  }
}

function writeLocalMirror(items: RetryQueueItem[]): void {
  localStorage.setItem(RETRY_QUEUE_LOCAL_STORAGE_KEY, JSON.stringify({
    version: 1,
    items,
    savedAt: Date.now(),
  }));
}

function readLocalMirror(): { version: number; items: RetryQueueItem[]; savedAt: number } {
  return JSON.parse(localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY) ?? '{}') as {
    version: number;
    items: RetryQueueItem[];
    savedAt: number;
  };
}

function createDescriptorUnprovableRawItem(
  descriptorCase: DescriptorUnprovableCase,
  taskId: string,
): { item: RetryQueueItem; getterReads: () => number } {
  let reads = 0;
  const item = createItem(taskId, OLD_OPERATION, crypto.randomUUID());
  const data = { ...(item.data as unknown as Record<string, unknown>) };
  if (descriptorCase === 'enumerable-getter') {
    Object.defineProperty(data, 'content', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return 'getter content';
      },
    });
  } else if (descriptorCase === 'non-enumerable-data') {
    Object.defineProperty(data, 'hiddenEvidence', {
      value: 'must survive',
      enumerable: false,
      configurable: true,
    });
  } else {
    Object.defineProperty(data, Symbol('raw-symbol-evidence'), {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return 'symbol getter';
      },
    });
  }
  item.data = data as unknown as RetryQueueItem['data'];
  return { item, getterReads: () => reads };
}

function readRemovalFenceEntries(): Array<{
  key: string;
  raw: string;
  record: RetryQueuePersistedRemovalFenceRecord;
}> {
  const entries: Array<{
    key: string;
    raw: string;
    record: RetryQueuePersistedRemovalFenceRecord;
  }> = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (!key?.startsWith(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX)) continue;
    const raw = localStorage.getItem(key);
    expect(raw).not.toBeNull();
    const parsed = parseRetryQueueRemovalFenceRecord(raw);
    expect(parsed.status).toBe('parsed');
    if (parsed.status === 'parsed') entries.push({ key, raw: raw as string, record: parsed.record });
  }
  return entries.sort((left, right) => left.key.localeCompare(right.key));
}

function readRemovalFenceEntriesSnapshot(): Array<{ key: string; raw: string }> {
  return readRemovalFenceEntries().map(({ key, raw }) => ({ key, raw }));
}

function withOperationIdPresence(
  item: RetryQueueItem,
  presence: OperationIdPresence,
): RetryQueueItem {
  const copy: Record<string, unknown> = { ...item };
  if (presence === 'absent') {
    delete copy['operationId'];
  } else if (presence === 'undefined') {
    copy['operationId'] = undefined;
  } else if (presence === 'null') {
    copy['operationId'] = null;
  } else {
    copy['operationId'] = '';
  }
  return copy as unknown as RetryQueueItem;
}

function expectStoredOperationIdPresence(
  item: unknown,
  presence: OperationIdPresence,
  storage: 'idb' | 'localStorage',
): void {
  const record = item as Record<string, unknown>;
  const hasOwn = Object.prototype.hasOwnProperty.call(record, 'operationId');
  if (presence === 'absent' || (storage === 'localStorage' && presence === 'undefined')) {
    expect(hasOwn).toBe(false);
    return;
  }
  expect(hasOwn).toBe(true);
  if (presence === 'undefined') expect(record['operationId']).toBeUndefined();
  if (presence === 'null') expect(record['operationId']).toBeNull();
  if (presence === 'empty') expect(record['operationId']).toBe('');
}

async function createLoadedHarness(expectedItems: number): Promise<RetryQueueServiceSpecHarness> {
  const created = createRetryQueueServiceSpecHarness({
    clearLocalStorage: false,
    initDb: openRetryQueueDb,
    useRealLoadFromStorage: true,
  });
  harnesses.push(created);
  await vi.waitFor(() => expect(created.service.getItems()).toHaveLength(expectedItems));
  return created;
}

async function restartWithInterruptedRemoval(original: RetryQueueServiceSpecHarness): Promise<RetryQueueServiceSpecHarness> {
  await original.service.closeStorageConnections();
  const restarted = createRetryQueueServiceSpecHarness({
    clearLocalStorage: false,
    initDb: openRetryQueueDb,
    useRealLoadFromStorage: true,
  });
  harnesses.push(restarted);
  await restarted.storageInitializationPromise;
  return restarted;
}

async function runLoadTimeRemovalReplacementRace(
  replacementItem: RetryQueueItem,
): Promise<RetryQueueItem[]> {
  const harness = createRetryQueueServiceSpecHarness({
    clearLocalStorage: false,
    initDb: openRetryQueueDb,
    useRealLoadFromStorage: true,
  });
  harnesses.push(harness);
  const internals = harness.service as unknown as {
    saveToIdb: (db: IDBDatabase, capture?: unknown) => Promise<boolean>;
    pendingLocallyRemovedRetryItemIds: Map<string, number>;
  };
  const realSaveToIdb = internals.saveToIdb.bind(internals);
  let resolveSaveFinished!: () => void;
  const saveFinished = new Promise<void>(resolve => {
    resolveSaveFinished = resolve;
  });
  const saveSpy = vi.spyOn(internals, 'saveToIdb').mockImplementationOnce(async (db, capture) => {
    await seedRetryQueueDb([replacementItem]);
    try {
      return await realSaveToIdb(db, capture);
    } finally {
      resolveSaveFinished();
    }
  });
  try {
    await harness.storageInitializationPromise;
    await saveFinished;
    await vi.waitFor(() => {
      expect(internals.pendingLocallyRemovedRetryItemIds.size).toBe(0);
    });
    return await readRetryQueueDb();
  } finally {
    saveSpy.mockRestore();
  }
}

describe('RetryQueue IndexedDB stale-predecessor guard', () => {
  it('fails closed instead of resurrecting an externally deleted observed row during an unrelated persist', async () => {
    const staleTask = createTask(crypto.randomUUID());
    const staleItem = createItem(staleTask.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([staleItem]);
    writeLocalMirror([staleItem]);

    const tabA = await createLoadedHarness(1);
    const tabB = await createLoadedHarness(1);

    tabB.service.removeByEntityId(staleTask.id);
    await expect(tabB.service.persistNow(new Set([staleItem.id]))).resolves.toBe(true);
    await expect(readRetryQueueDb()).resolves.toEqual([]);
    expect(readLocalMirror().items).toEqual([]);

    const unrelatedTask = createTask(crypto.randomUUID());
    expect(tabA.service.add('task', 'upsert', unrelatedTask, PROJECT_ID)).toBe(true);

    const failure = await tabA.service.persistNow().catch(error => error);
    expect(failure).toBeInstanceOf(RetryQueueDurablePredecessorMissingError);
    expect(failure).toMatchObject({
      queueId: staleItem.id,
      ownerUserId: OWNER,
      operationId: OLD_OPERATION,
    });
    expect((failure as Error).message).toContain('durable predecessor missing');

    expect(await readRetryQueueDb()).toEqual([]);
    expect(readLocalMirror().items).toEqual([]);
    expect(tabA.service.getItems().map(item => item.id)).toEqual([
      staleItem.id,
      expect.any(String),
    ]);
    expect(tabA.service.getItems()[0]).toMatchObject({
      id: staleItem.id,
      operationId: OLD_OPERATION,
      data: expect.objectContaining({
        id: staleTask.id,
        title: 'Stale predecessor task',
        content: 'original content',
      }),
    });
  });

  it('allows a fresh add after the writer confirms its own predecessor deletion', async () => {
    const staleTask = createTask(crypto.randomUUID());
    const staleItem = createItem(staleTask.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([staleItem]);
    writeLocalMirror([staleItem]);

    const harness = await createLoadedHarness(1);
    harness.service.removeByEntityId(staleTask.id);
    await expect(harness.service.persistNow(new Set([staleItem.id]))).resolves.toBe(true);
    expect(await readRetryQueueDb()).toEqual([]);

    const freshTask = createTask(crypto.randomUUID());
    expect(harness.service.add('task', 'upsert', freshTask, PROJECT_ID)).toBe(true);
    await expect(harness.service.persistNow()).resolves.toBe(true);

    expect((await readRetryQueueDb()).map(item => item.data.id)).toEqual([freshTask.id]);
    expect(readLocalMirror().items.map(item => item.data.id)).toEqual([freshTask.id]);
  });

  it('allows a new operation to replace the observed entity while retaining its queue id', async () => {
    const task = createTask(crypto.randomUUID());
    const staleItem = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([staleItem]);
    writeLocalMirror([staleItem]);

    const harness = await createLoadedHarness(1);
    const replacement = {
      ...task,
      title: 'Replacement operation',
      content: 'replacement content',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };
    expect(harness.service.add('task', 'upsert', replacement, PROJECT_ID)).toBe(true);

    const refreshed = harness.service.getItems()[0];
    expect(refreshed?.id).toBe(staleItem.id);
    expect(refreshed?.operationId).not.toBe(OLD_OPERATION);
    expect(refreshed?.data).toEqual(expect.objectContaining({
      id: task.id,
      title: 'Replacement operation',
      content: 'replacement content',
    }));

    await expect(harness.service.persistNow()).resolves.toBe(true);

    const [persisted] = await readRetryQueueDb();
    expect(persisted).toMatchObject({
      id: staleItem.id,
      operationId: refreshed?.operationId,
      data: expect.objectContaining({
        id: task.id,
        title: 'Replacement operation',
        content: 'replacement content',
      }),
    });
  });

  it('allows a genuinely new operation after the externally deleted old predecessor', async () => {
    const task = createTask(crypto.randomUUID());
    const staleItem = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([staleItem]);
    writeLocalMirror([staleItem]);

    const tabA = await createLoadedHarness(1);
    const tabB = await createLoadedHarness(1);
    tabB.service.removeByEntityId(task.id);
    await expect(tabB.service.persistNow(new Set([staleItem.id]))).resolves.toBe(true);
    expect(await readRetryQueueDb()).toEqual([]);

    const replacement = {
      ...task,
      title: 'Fresh operation after external delete',
      content: 'fresh content',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };
    expect(tabA.service.add('task', 'upsert', replacement, PROJECT_ID)).toBe(true);
    const refreshed = tabA.service.getItems()[0];
    expect(refreshed?.id).toBe(staleItem.id);
    expect(refreshed?.operationId).not.toBe(OLD_OPERATION);

    await expect(tabA.service.persistNow()).resolves.toBe(true);

    const [persisted] = await readRetryQueueDb();
    expect(persisted).toMatchObject({
      id: staleItem.id,
      operationId: refreshed?.operationId,
      data: expect.objectContaining({
        id: task.id,
        title: 'Fresh operation after external delete',
        content: 'fresh content',
      }),
    });
  });

  it('fails closed when a same-payload refresh keeps a valid observed operation UUID after external delete', async () => {
    const task = createTask(crypto.randomUUID());
    const staleItem = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([staleItem]);
    writeLocalMirror([staleItem]);

    const harness = await createLoadedHarness(1);
    const observed = harness.service.getItems()[0];
    expect(observed?.operationId).toBe(OLD_OPERATION);

    await clearRetryQueueStore();
    localStorage.clear();
    const samePayload = {
      ...staleItem.data,
      content: 'original content',
    } as RetryQueueItem['data'];
    expect(harness.service.add('task', 'upsert', samePayload, PROJECT_ID)).toBe(true);
    const refreshed = harness.service.getItems()[0];
    expect(refreshed).not.toBe(observed);
    expect(refreshed?.operationId).toBe(OLD_OPERATION);

    await expect(harness.service.persistNow()).rejects.toBeInstanceOf(
      RetryQueueDurablePredecessorMissingError,
    );
    expect(await readRetryQueueDb()).toEqual([]);
  });

  it('scopes the missing predecessor guard to the row owner and protects hidden owner rows', async () => {
    const ownerATask = createTask(crypto.randomUUID());
    const ownerBTask = createTask(crypto.randomUUID());
    const ownerAItem = createItem(ownerATask.id, OLD_OPERATION, crypto.randomUUID(), OWNER);
    const ownerBItem = createItem(ownerBTask.id, OLD_OPERATION, crypto.randomUUID(), 'other-user');
    await seedRetryQueueDb([ownerAItem, ownerBItem]);
    writeLocalMirror([ownerAItem, ownerBItem]);

    const harness = await createLoadedHarness(1);
    await clearRetryQueueStore();
    await seedRetryQueueDb([ownerAItem]);
    writeLocalMirror([ownerAItem]);

    const unrelatedTask = createTask(crypto.randomUUID());
    expect(harness.service.add('task', 'upsert', unrelatedTask, PROJECT_ID)).toBe(true);

    const failure = await harness.service.persistNow().catch(error => error);
    expect(failure).toBeInstanceOf(RetryQueueDurablePredecessorMissingError);
    expect(failure).toMatchObject({
      queueId: ownerBItem.id,
      ownerUserId: 'other-user',
      operationId: OLD_OPERATION,
    });
    expect((await readRetryQueueDb()).map(item => item.id)).toEqual([ownerAItem.id]);
    expect(readLocalMirror().items.map(item => item.id)).toEqual([ownerAItem.id]);
  });

  it('records its committed rows before readback failure so a later external delete still fails closed', async () => {
    const taskX = createTask(crypto.randomUUID());
    const taskY = createTask(crypto.randomUUID());
    const taskZ = createTask(crypto.randomUUID());
    const itemX = createItem(taskX.id, OLD_OPERATION, crypto.randomUUID());
    const itemZ = createItem(taskZ.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([itemX]);
    writeLocalMirror([itemX]);

    const harness = await createLoadedHarness(1);
    expect(harness.service.add('task', 'upsert', taskY, PROJECT_ID)).toBe(true);
    harness.service.removeByEntityId(taskX.id);
    const committedY = harness.service.getItems().find(item => item.data.id === taskY.id);
    expect(committedY).toBeDefined();

    const internals = harness.service as unknown as {
      saveToIdb: (...args: unknown[]) => Promise<boolean>;
    };
    const realSaveToIdb = internals.saveToIdb.bind(internals);
    const saveSpy = vi.spyOn(internals, 'saveToIdb').mockImplementationOnce(async (...args) => {
      const saved = await realSaveToIdb(...args);
      if (saved) {
        // Reintroduce the exact removed operation so the removal postcondition fails.
        await seedRetryQueueDb([itemX, itemZ]);
      }
      return saved;
    });

    await expect(harness.service.persistNow(new Set([itemX.id]))).resolves.toBe(false);
    saveSpy.mockRestore();
    expect(new Set((await readRetryQueueDb()).map(item => item.data.id))).toEqual(
      new Set([taskX.id, taskY.id, taskZ.id]),
    );

    // External deletion removes the row this writer just committed while another row remains.
    await clearRetryQueueStore();
    await seedRetryQueueDb([itemZ]);
    writeLocalMirror([itemZ]);

    const failure = await harness.service.persistNow().catch(error => error);
    expect(failure).toBeInstanceOf(RetryQueueDurablePredecessorMissingError);
    expect(failure).toMatchObject({
      queueId: committedY!.id,
      ownerUserId: OWNER,
      operationId: committedY!.operationId,
    });
    expect((await readRetryQueueDb()).map(item => item.id)).toEqual([itemZ.id]);
    expect(readLocalMirror().items.map(item => item.id)).toEqual([itemZ.id]);
    expect(harness.service.getItems().map(item => item.id)).toContain(committedY!.id);
  });

  it('retains an externally quarantined blocked row in memory only while export closure remains open', async () => {
    const legacyTask = createTask(crypto.randomUUID());
    const legacyItem = {
      ...createItem(legacyTask.id, '', crypto.randomUUID()),
      operationId: '',
      sourceUserId: OWNER,
      data: {
        ...legacyTask,
        unprovableLegacyMetadata: new Map([['source', 'legacy']]),
      },
    } as RetryQueueItem;
    await seedRetryQueueDb([legacyItem]);
    localStorage.clear();

    const harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(harness);
    await harness.storageInitializationPromise;
    const internals = harness.service as unknown as {
      hiddenQueueItems: RetryQueueItem[];
    };
    await vi.waitFor(() => {
      expect(internals.hiddenQueueItems.map(item => item.id)).toContain(legacyItem.id);
    });
    const preservedMemoryRow = internals.hiddenQueueItems.find(item => item.id === legacyItem.id);
    expect(preservedMemoryRow).toMatchObject({ id: legacyItem.id, operationId: '' });
    expect(preservedMemoryRow?.data).toHaveProperty('unprovableLegacyMetadata');

    // External quarantine/delete removes the source row from IndexedDB; current memory
    // still holds the original blocked evidence. Full-recovery/raw-evidence readers only
    // inspect IndexedDB and localStorage, so hidden-only export coverage remains open.
    await clearRetryQueueStore();
    const unrelatedTask = createTask(crypto.randomUUID());
    expect(harness.service.add('task', 'upsert', unrelatedTask, PROJECT_ID)).toBe(true);

    await harness.service.persistNow().catch(() => undefined);

    expect((await readRetryQueueDb()).some(item => item.id === legacyItem.id)).toBe(false);
    expect(internals.hiddenQueueItems.map(item => item.id)).toContain(legacyItem.id);
    expect(localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY)).toBeNull();
  });

  it('removes an unprovable raw IDB row by its captured raw provenance instead of rewriting it', async () => {
    const taskId = crypto.randomUUID();
    const unprovableTask = {
      ...createTask(taskId),
      metadata: new Map([['blocked', true]]),
    } as unknown as RetryQueueItem['data'];
    const item = createItem(taskId, OLD_OPERATION, crypto.randomUUID());
    item.data = unprovableTask;
    await seedRetryQueueDb([item]);
    localStorage.clear();

    const harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(harness);
    await harness.storageInitializationPromise;
    const internals = harness.service as unknown as {
      hiddenQueueItems: RetryQueueItem[];
      removeRetryQueueRowsByReference(rows: readonly RetryQueueItem[]): ReadonlyMap<string, number>;
      pendingLocallyRemovedRetryItemIds: Map<string, number>;
    };
    await vi.waitFor(() => {
      expect(internals.hiddenQueueItems.map(row => row.id)).toContain(item.id);
    });
    const memoryRow = internals.hiddenQueueItems.find(row => row.id === item.id)!;

    internals.removeRetryQueueRowsByReference([memoryRow]);
    await expect(harness.service.persistNow(new Set([item.id]))).resolves.toBe(true);

    expect(await readRetryQueueDb()).toEqual([]);
    expect(internals.hiddenQueueItems.map(row => row.id)).not.toContain(item.id);
    expect(internals.pendingLocallyRemovedRetryItemIds.has(`${OWNER}\u0000${item.id}`)).toBe(false);
  });

  it('does not resubmit a repaired legacy raw row after removal and reload', async () => {
    const task = createTask(crypto.randomUUID());
    const legacyItem = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    delete (legacyItem as unknown as Record<string, unknown>)['operationId'];
    await seedRetryQueueDb([legacyItem]);
    localStorage.clear();

    const originalSetItem = localStorage.setItem.bind(localStorage);
    let blockMirrorWrites = true;
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (blockMirrorWrites && key === RETRY_QUEUE_LOCAL_STORAGE_KEY) {
        throw Object.assign(new Error('blocked during repair'), { name: 'QuotaExceededError' });
      }
      originalSetItem(key, value);
    });
    const harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(harness);
    const internals = harness.service as unknown as {
      saveToIdb: (db: IDBDatabase, capture?: unknown) => Promise<boolean>;
      removeByEntityId(entityId: string): void;
      pendingLocallyRemovedRetryItemIds: Map<string, number>;
    };
    const realSaveToIdb = internals.saveToIdb.bind(internals);
    let failRepair = true;
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb').mockImplementation(async (db, capture) => {
      if (failRepair) {
        failRepair = false;
        return false;
      }
      return realSaveToIdb(db, capture);
    });

    try {
      await harness.storageInitializationPromise;
      await vi.waitFor(() => {
        expect(harness.loggerCategory.warn).toHaveBeenCalledWith(
          'RetryQueue 加载修复后立即持久化失败，修复结果可能仅保留在内存中',
          expect.objectContaining({ repairedOperationIdCount: 1 }),
        );
      });
    } finally {
      blockMirrorWrites = false;
      setItemSpy.mockRestore();
    }

    const repaired = harness.service.getItems()[0];
    expect(repaired.id).toBe(legacyItem.id);
    expect(typeof repaired.operationId).toBe('string');
    internals.removeByEntityId(task.id);
    expect(internals.pendingLocallyRemovedRetryItemIds.has(`${OWNER}\u0000${legacyItem.id}`)).toBe(true);

    await harness.service.reloadFromStorageForCurrentOwner();
    expect(harness.service.getItems().map(row => row.id)).not.toContain(legacyItem.id);
    expect(internals.pendingLocallyRemovedRetryItemIds.has(`${OWNER}\u0000${legacyItem.id}`)).toBe(true);

    await expect(harness.service.persistNow(new Set([legacyItem.id]))).resolves.toBe(true);
    expect(await readRetryQueueDb()).toEqual([]);
    expect(localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY)).toBeNull();
    saveToIdbSpy.mockRestore();
  });

  it('keeps raw legacy provenance when a refreshed object replaces the repaired queue item', async () => {
    const task = createTask(crypto.randomUUID());
    const legacyItem = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    delete (legacyItem as unknown as Record<string, unknown>)['operationId'];
    await seedRetryQueueDb([legacyItem]);
    localStorage.clear();

    const originalSetItem = localStorage.setItem.bind(localStorage);
    let blockMirrorWrites = true;
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (blockMirrorWrites && key === RETRY_QUEUE_LOCAL_STORAGE_KEY) {
        throw Object.assign(new Error('blocked during repair'), { name: 'QuotaExceededError' });
      }
      originalSetItem(key, value);
    });
    const harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(harness);
    const internals = harness.service as unknown as {
      saveToIdb: (db: IDBDatabase, capture?: unknown) => Promise<boolean>;
      removeByEntityId(entityId: string): void;
      pendingLocallyRemovedRetryItemIds: Map<string, number>;
    };
    const realSaveToIdb = internals.saveToIdb.bind(internals);
    let failRepair = true;
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb').mockImplementation(async (db, capture) => {
      if (failRepair) {
        failRepair = false;
        return false;
      }
      return realSaveToIdb(db, capture);
    });

    try {
      await harness.storageInitializationPromise;
      await vi.waitFor(() => {
        expect(harness.loggerCategory.warn).toHaveBeenCalledWith(
          'RetryQueue 加载修复后立即持久化失败，修复结果可能仅保留在内存中',
          expect.objectContaining({ repairedOperationIdCount: 1 }),
        );
      });
    } finally {
      blockMirrorWrites = false;
      setItemSpy.mockRestore();
    }

    const repaired = harness.service.getItems()[0];
    const refreshedTask = {
      ...task,
      title: 'Refreshed after failed repair',
      content: 'refreshed content',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };
    expect(harness.service.add('task', 'upsert', refreshedTask, PROJECT_ID)).toBe(true);
    const refreshed = harness.service.getItems()[0];
    expect(refreshed.id).toBe(legacyItem.id);
    expect(refreshed.operationId).not.toBe(repaired.operationId);

    internals.removeByEntityId(task.id);
    const pendingKey = `${OWNER}\u0000${legacyItem.id}`;
    expect(internals.pendingLocallyRemovedRetryItemIds.has(pendingKey)).toBe(true);

    await harness.service.reloadFromStorageForCurrentOwner();
    expect(harness.service.getItems().map(row => row.id)).not.toContain(legacyItem.id);
    expect(internals.pendingLocallyRemovedRetryItemIds.has(pendingKey)).toBe(true);

    await expect(harness.service.persistNow(new Set([legacyItem.id]))).resolves.toBe(true);
    expect(await readRetryQueueDb()).toEqual([]);
    saveToIdbSpy.mockRestore();
  });

  it('does not delete an external new operation when refreshed removal falls back to raw legacy provenance', async () => {
    const task = createTask(crypto.randomUUID());
    const legacyItem = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    delete (legacyItem as unknown as Record<string, unknown>)['operationId'];
    await seedRetryQueueDb([legacyItem]);
    localStorage.clear();

    const originalSetItem = localStorage.setItem.bind(localStorage);
    let blockMirrorWrites = true;
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (blockMirrorWrites && key === RETRY_QUEUE_LOCAL_STORAGE_KEY) {
        throw Object.assign(new Error('blocked during repair'), { name: 'QuotaExceededError' });
      }
      originalSetItem(key, value);
    });
    const harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(harness);
    const internals = harness.service as unknown as {
      saveToIdb: (db: IDBDatabase, capture?: unknown) => Promise<boolean>;
      removeByEntityId(entityId: string): void;
    };
    const realSaveToIdb = internals.saveToIdb.bind(internals);
    let failRepair = true;
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb').mockImplementation(async (db, capture) => {
      if (failRepair) {
        failRepair = false;
        return false;
      }
      return realSaveToIdb(db, capture);
    });

    try {
      await harness.storageInitializationPromise;
      await vi.waitFor(() => {
        expect(harness.loggerCategory.warn).toHaveBeenCalledWith(
          'RetryQueue 加载修复后立即持久化失败，修复结果可能仅保留在内存中',
          expect.objectContaining({ repairedOperationIdCount: 1 }),
        );
      });
    } finally {
      blockMirrorWrites = false;
      setItemSpy.mockRestore();
    }

    const refreshed = {
      ...task,
      content: 'local refreshed value',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };
    expect(harness.service.add('task', 'upsert', refreshed, PROJECT_ID)).toBe(true);
    const replacement = harness.service.getItems()[0];
    const externalItem = createItem(task.id, crypto.randomUUID(), legacyItem.id);
    externalItem.data = {
      ...externalItem.data,
      title: 'External device value',
      content: 'external new content',
      updatedAt: '2026-12-16T01:00:00.000Z',
    };
    await seedRetryQueueDb([externalItem]);

    internals.removeByEntityId(task.id);
    await expect(harness.service.persistNow(new Set([legacyItem.id]))).resolves.toBe(true);

    const persisted = await readRetryQueueDb();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      id: legacyItem.id,
      operationId: externalItem.operationId,
      data: expect.objectContaining({
        title: 'External device value',
        content: 'external new content',
      }),
    });
    expect(persisted[0]?.operationId).not.toBe(replacement.operationId);
    saveToIdbSpy.mockRestore();
  });

  it('keeps the observed raw predecessor fence for a refreshed new operation', async () => {
    const task = createTask(crypto.randomUUID());
    const legacyItem = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    delete (legacyItem as unknown as Record<string, unknown>)['operationId'];
    await seedRetryQueueDb([legacyItem]);
    localStorage.clear();

    const originalSetItem = localStorage.setItem.bind(localStorage);
    let blockMirrorWrites = true;
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (blockMirrorWrites && key === RETRY_QUEUE_LOCAL_STORAGE_KEY) {
        throw Object.assign(new Error('blocked during repair'), { name: 'QuotaExceededError' });
      }
      originalSetItem(key, value);
    });
    const harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(harness);
    const internals = harness.service as unknown as {
      saveToIdb: (db: IDBDatabase, capture?: unknown) => Promise<boolean>;
    };
    const realSaveToIdb = internals.saveToIdb.bind(internals);
    let failRepair = true;
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb').mockImplementation(async (db, capture) => {
      if (failRepair) {
        failRepair = false;
        return false;
      }
      return realSaveToIdb(db, capture);
    });

    try {
      await harness.storageInitializationPromise;
      await vi.waitFor(() => {
        expect(harness.loggerCategory.warn).toHaveBeenCalledWith(
          'RetryQueue 加载修复后立即持久化失败，修复结果可能仅保留在内存中',
          expect.objectContaining({ repairedOperationIdCount: 1 }),
        );
      });
    } finally {
      blockMirrorWrites = false;
      setItemSpy.mockRestore();
    }

    const refreshed = {
      ...task,
      content: 'local refreshed before external drift',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };
    expect(harness.service.add('task', 'upsert', refreshed, PROJECT_ID)).toBe(true);
    const externalItem = createItem(task.id, OLD_OPERATION, legacyItem.id);
    delete (externalItem as unknown as Record<string, unknown>)['operationId'];
    externalItem.data = {
      ...externalItem.data,
      title: 'External legacy drift',
      content: 'external legacy drift content',
      updatedAt: '2026-12-16T01:00:00.000Z',
    };
    await seedRetryQueueDb([externalItem]);

    await expect(harness.service.persistNow()).rejects.toBeInstanceOf(
      RetryQueueStorageIdentityConflictError,
    );
    const persisted = await readRetryQueueDb();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      id: legacyItem.id,
      data: expect.objectContaining({
        title: 'External legacy drift',
        content: 'external legacy drift content',
      }),
    });
    expect(persisted[0]).not.toHaveProperty('operationId');
    saveToIdbSpy.mockRestore();
  });

  it('blocks the same repaired logical operation after refresh and external predecessor deletion', async () => {
    const task = createTask(crypto.randomUUID());
    const legacyItem = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    delete (legacyItem as unknown as Record<string, unknown>)['operationId'];
    await seedRetryQueueDb([legacyItem]);
    localStorage.clear();

    const originalSetItem = localStorage.setItem.bind(localStorage);
    let blockMirrorWrites = true;
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (blockMirrorWrites && key === RETRY_QUEUE_LOCAL_STORAGE_KEY) {
        throw Object.assign(new Error('blocked during repair'), { name: 'QuotaExceededError' });
      }
      originalSetItem(key, value);
    });
    const harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(harness);
    const internals = harness.service as unknown as {
      saveToIdb: (db: IDBDatabase, capture?: unknown) => Promise<boolean>;
    };
    const realSaveToIdb = internals.saveToIdb.bind(internals);
    let failRepair = true;
    const saveToIdbSpy = vi.spyOn(internals, 'saveToIdb').mockImplementation(async (db, capture) => {
      if (failRepair) {
        failRepair = false;
        return false;
      }
      return realSaveToIdb(db, capture);
    });

    try {
      await harness.storageInitializationPromise;
      await vi.waitFor(() => {
        expect(harness.loggerCategory.warn).toHaveBeenCalledWith(
          'RetryQueue 加载修复后立即持久化失败，修复结果可能仅保留在内存中',
          expect.objectContaining({ repairedOperationIdCount: 1 }),
        );
      });
    } finally {
      blockMirrorWrites = false;
      setItemSpy.mockRestore();
    }

    const repaired = harness.service.getItems()[0];
    const sameLogicalPayload = { ...legacyItem.data } as RetryQueueItem['data'];
    expect(harness.service.add('task', 'upsert', sameLogicalPayload, PROJECT_ID)).toBe(true);
    const refreshed = harness.service.getItems()[0];
    expect(refreshed.operationId).toBe(repaired.operationId);
    expect(refreshed).not.toBe(repaired);

    await clearRetryQueueStore();
    await expect(harness.service.persistNow()).rejects.toBeInstanceOf(
      RetryQueueDurablePredecessorMissingError,
    );
    expect(await readRetryQueueDb()).toEqual([]);

    const genuinelyNewPayload = {
      ...sameLogicalPayload,
      content: 'genuinely new after predecessor deletion',
      updatedAt: '2026-12-16T02:00:00.000Z',
    } as RetryQueueItem['data'];
    expect(harness.service.add('task', 'upsert', genuinelyNewPayload, PROJECT_ID)).toBe(true);
    const newOperation = harness.service.getItems()[0];
    expect(newOperation.operationId).not.toBe(repaired.operationId);
    await expect(harness.service.persistNow()).resolves.toBe(true);
    const persisted = await readRetryQueueDb();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.operationId).toBe(newOperation.operationId);
    saveToIdbSpy.mockRestore();
  });

  it('preserves a foreign-owner same-id operation written during a load-time removal', async () => {
    const removedTask = createTask(crypto.randomUUID());
    const loadRemovedItem = createItem(removedTask.id, OLD_OPERATION, crypto.randomUUID());
    delete (loadRemovedItem as unknown as Record<string, unknown>)['sourceUserId'];
    await seedRetryQueueDb([loadRemovedItem]);
    localStorage.clear();

    const replacementTask = createTask(crypto.randomUUID());
    const replacement = createItem(
      replacementTask.id,
      crypto.randomUUID(),
      loadRemovedItem.id,
      'other-user',
    );
    const persisted = await runLoadTimeRemovalReplacementRace(replacement);

    expect(persisted.map(item => item.id)).toEqual([replacement.id]);
    expect(persisted[0]).toMatchObject({
      id: replacement.id,
      operationId: replacement.operationId,
      sourceUserId: 'other-user',
    });
  });

  it('preserves a same-owner new operation with the same id during a load-time removal', async () => {
    const task = createTask(crypto.randomUUID());
    const loadRemovedItem = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([loadRemovedItem]);
    localStorage.clear();
    localStorage.setItem(RETRY_QUEUE_COMPLETED_OPERATIONS_KEY, JSON.stringify([{
      key: `${OWNER}::task::upsert::${task.id}::${OLD_OPERATION}`,
      ownerUserId: OWNER,
      operationId: OLD_OPERATION,
      type: 'task',
      operation: 'upsert',
      entityId: task.id,
      completedAt: Date.now(),
    }]));

    const replacement = createItem(
      task.id,
      crypto.randomUUID(),
      loadRemovedItem.id,
    );
    replacement.data = {
      ...replacement.data,
      content: 'replacement new operation',
      updatedAt: '2026-12-16T03:00:00.000Z',
    };
    const persisted = await runLoadTimeRemovalReplacementRace(replacement);

    expect(persisted.map(item => item.id)).toEqual([replacement.id]);
    expect(persisted[0]).toMatchObject({
      id: replacement.id,
      operationId: replacement.operationId,
      data: expect.objectContaining({ content: 'replacement new operation' }),
    });
  });

  it('confirms and clears foreign-owner pending removals after readback', async () => {
    const ownerATask = createTask(crypto.randomUUID());
    const ownerBTask = createTask(crypto.randomUUID());
    const itemA = createItem(ownerATask.id, OLD_OPERATION, crypto.randomUUID(), OWNER);
    const itemB = createItem(ownerBTask.id, OLD_OPERATION, crypto.randomUUID(), 'other-user');
    await seedRetryQueueDb([itemA, itemB]);
    writeLocalMirror([itemA, itemB]);

    const harness = await createLoadedHarness(1);
    const internals = harness.service as unknown as {
      hiddenQueueItems: RetryQueueItem[];
      removeRetryQueueRowsByReference(rows: readonly RetryQueueItem[]): ReadonlyMap<string, number>;
      pendingLocallyRemovedRetryItemIds: Map<string, number>;
    };
    await vi.waitFor(() => {
      expect(internals.hiddenQueueItems.map(row => row.id)).toContain(itemB.id);
    });
    const foreignRow = internals.hiddenQueueItems.find(row => row.id === itemB.id)!;
    internals.removeRetryQueueRowsByReference([foreignRow]);
    const foreignPendingKey = `other-user\u0000${itemB.id}`;
    expect(internals.pendingLocallyRemovedRetryItemIds.has(foreignPendingKey)).toBe(true);

    await expect(harness.service.persistNow()).resolves.toBe(true);
    expect((await readRetryQueueDb()).map(item => item.id)).toEqual([itemA.id]);
    expect(internals.pendingLocallyRemovedRetryItemIds.has(foreignPendingKey)).toBe(false);
  });

  it.each([
    { raw: '{"version":', confirmed: false },
    { raw: '{"version":999,"items":[]}', confirmed: false },
    { raw: JSON.stringify({ version: 1, items: [17] }), confirmed: false },
    { raw: null, confirmed: true },
  ])('distinguishes a missing mirror from an unreadable one after IDB commit ($raw)', async ({ raw, confirmed }) => {
    const removed = createItem(crypto.randomUUID(), OLD_OPERATION);
    await seedRetryQueueDb([removed]);
    writeLocalMirror([removed]);
    const harness = await createLoadedHarness(1);
    const storage = harness.service as unknown as {
      saveToIdb(db: IDBDatabase, capture?: unknown): Promise<boolean>;
    };
    const saveToIdb = storage.saveToIdb.bind(storage);
    vi.spyOn(storage, 'saveToIdb').mockImplementationOnce(async (db, capture) => {
      const saved = await saveToIdb(db, capture);
      if (saved) {
        if (raw === null) localStorage.removeItem(RETRY_QUEUE_LOCAL_STORAGE_KEY);
        else localStorage.setItem(RETRY_QUEUE_LOCAL_STORAGE_KEY, raw);
      }
      return saved;
    });
    harness.service.removeByEntityId(removed.data.id);

    await expect(harness.service.persistNow()).resolves.toBe(confirmed);
    expect(await readRetryQueueDb()).toEqual([]);
    expect(localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY)).toBe(raw);
    const fences = harness.service.getOwnerRetryQueueRemovalFenceSnapshot(OWNER).records;
    expect(fences).toMatchObject([{ queueId: removed.id, state: confirmed ? 'settled' : 'pending' }]);
    expect(harness.handler.pushTask).not.toHaveBeenCalled();

    if (!confirmed) {
      const restarted = await restartWithInterruptedRemoval(harness);
      expect(restarted.service.getOwnerItemsSnapshot(OWNER)).toEqual({ status: 'unknown' });
      expect(restarted.service.getOwnerRetryQueueRemovalFenceSnapshot(OWNER).records)
        .toMatchObject([{ queueId: removed.id, state: 'pending' }]);
      expect(localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY)).toBe(raw);
      expect(restarted.handler.pushTask).not.toHaveBeenCalled();
    }
  });

  it('confirms removal when a different operation commits before the IDB readback', async () => {
    const settledEntry = createBlackBoxEntry('settled-before-concurrent-write');
    const settledRow: RetryQueueItem = {
      ...createItem(settledEntry.id, OLD_OPERATION),
      type: 'blackbox',
      data: settledEntry,
    };
    const concurrent = createItem(crypto.randomUUID(), crypto.randomUUID());
    await seedRetryQueueDb([settledRow]);
    writeLocalMirror([settledRow]);

    const harness = await createLoadedHarness(1);
    const storage = harness.service as unknown as {
      saveToIdb(db: IDBDatabase, capture?: unknown): Promise<boolean>;
    };
    const originalSave = storage.saveToIdb.bind(storage);
    vi.spyOn(storage, 'saveToIdb').mockImplementationOnce(async (db, capture) => {
      const saved = await originalSave(db, capture);
      if (saved) await seedRetryQueueDb([concurrent]);
      return saved;
    });

    await expect(harness.service.clear()).resolves.toBeUndefined();

    const persisted = await readRetryQueueDb();
    expect(persisted).toEqual([concurrent]);
    expect(harness.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
    await harness.service.reloadFromStorageForCurrentOwner();
    expect(harness.service.getItems().map(item => item.id)).toEqual([concurrent.id]);
  });

  it('aborts the removal and retains the old queue when the transaction writes different data', async () => {
    const removed = createItem(crypto.randomUUID(), OLD_OPERATION);
    const kept = createItem(crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), 'other-user');
    await seedRetryQueueDb([removed, kept]);
    writeLocalMirror([removed, kept]);

    const harness = await createLoadedHarness(1);
    const originalPut = IDBObjectStore.prototype.put;
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore, value, key,
    ) {
      const candidate = this.name === RETRY_QUEUE_STORE && value.id === kept.id
        ? { ...value, data: { ...value.data, content: 'changed during write' } }
        : value;
      return originalPut.call(this, candidate, key);
    });

    await expect(harness.service.clear()).rejects.toThrow(/RetryQueue\.clear 持久化失败/);
    put.mockRestore();

    const persisted = await readRetryQueueDb();
    expect(persisted).toHaveLength(2);
    expect(persisted).toEqual(expect.arrayContaining([removed, kept]));
    expect(harness.service.getItems().map(item => item.id)).toEqual([removed.id]);
  });

  it('keeps a concurrent localStorage snapshot when removal readback differs', async () => {
    const settled = createItem(crypto.randomUUID(), OLD_OPERATION);
    const concurrent = createItem(crypto.randomUUID(), crypto.randomUUID());
    writeLocalMirror([settled]);

    const harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: async () => null,
      useRealLoadFromStorage: true,
    });
    harnesses.push(harness);
    await vi.waitFor(() => expect(harness.service.getItems()).toHaveLength(1));

    // Simulate a second writer persisting its operation between setItem and getItem.
    const originalSetItem = localStorage.setItem.bind(localStorage);
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((
      key, value,
    ) => {
      originalSetItem(key, value);
      if (key === RETRY_QUEUE_LOCAL_STORAGE_KEY && JSON.parse(value).items.length === 0) {
        originalSetItem(key, JSON.stringify({
          version: 1,
          items: [concurrent],
          savedAt: Date.now(),
        }));
      }
    });

    await expect(harness.service.clear()).rejects.toThrow(/RetryQueue\.clear 持久化失败/);
    setItem.mockRestore();
    expect(readLocalMirror().items).toEqual([concurrent]);
  });

  it('fails readback when a foreign-owner removed row is reinserted after commit', async () => {
    const ownerATask = createTask(crypto.randomUUID());
    const ownerBTask = createTask(crypto.randomUUID());
    const itemA = createItem(ownerATask.id, OLD_OPERATION, crypto.randomUUID(), OWNER);
    const itemB = createItem(ownerBTask.id, OLD_OPERATION, crypto.randomUUID(), 'other-user');
    await seedRetryQueueDb([itemA, itemB]);
    writeLocalMirror([itemA, itemB]);

    const harness = await createLoadedHarness(1);
    const internals = harness.service as unknown as {
      hiddenQueueItems: RetryQueueItem[];
      saveToIdb: (db: IDBDatabase, capture?: unknown) => Promise<boolean>;
      removeRetryQueueRowsByReference(rows: readonly RetryQueueItem[]): ReadonlyMap<string, number>;
      pendingLocallyRemovedRetryItemIds: Map<string, number>;
    };
    await vi.waitFor(() => {
      expect(internals.hiddenQueueItems.map(row => row.id)).toContain(itemB.id);
    });
    const foreignRow = internals.hiddenQueueItems.find(row => row.id === itemB.id)!;
    internals.removeRetryQueueRowsByReference([foreignRow]);
    const foreignPendingKey = `other-user\u0000${itemB.id}`;
    const realSaveToIdb = internals.saveToIdb.bind(internals);
    const saveSpy = vi.spyOn(internals, 'saveToIdb').mockImplementationOnce(async (db, capture) => {
      const saved = await realSaveToIdb(db, capture);
      if (saved) await seedRetryQueueDb([itemA, itemB]);
      return saved;
    });

    await expect(harness.service.persistNow()).resolves.toBe(false);
    saveSpy.mockRestore();

    const persisted = await readRetryQueueDb();
    expect(persisted.map(item => item.id)).toEqual(expect.arrayContaining([itemA.id, itemB.id]));
    expect(internals.pendingLocallyRemovedRetryItemIds.has(foreignPendingKey)).toBe(true);
  });

  it('does not reapply a pending-removal row as current after same-owner reload and later owner switch', async () => {
    const ownerATask = createTask(crypto.randomUUID());
    const itemA = createItem(ownerATask.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([itemA]);
    writeLocalMirror([itemA]);

    const harness = await createLoadedHarness(1);
    harness.service.removeByEntityId(ownerATask.id);
    expect(await readRetryQueueDb()).toEqual([itemA]);

    // The pending removal leaves the durable row in place; reload must not turn it
    // into a current row that a later owner can commit back.
    await harness.service.reloadFromStorageForCurrentOwner();

    harness.authServiceMock.currentUserId.mockReturnValue('other-user');
    await harness.service.reloadFromStorageForCurrentOwner();
    const ownerBTask = createTask(crypto.randomUUID());
    expect(harness.service.add('task', 'upsert', ownerBTask, PROJECT_ID)).toBe(true);

    const internals = harness.service as unknown as {
      saveToIdb: (
        db: IDBDatabase,
        capture?: { committedItems?: RetryQueueItem[] },
      ) => Promise<boolean>;
    };
    const realSaveToIdb = internals.saveToIdb.bind(internals);
    const committedIds: string[] = [];
    const saveSpy = vi.spyOn(internals, 'saveToIdb').mockImplementation(async (db, capture) => {
      const saved = await realSaveToIdb(db, capture);
      if (saved && capture?.committedItems) {
        committedIds.push(...capture.committedItems.map(item => item.id));
      }
      return saved;
    });

    await harness.service.persistNow().catch(() => undefined);
    saveSpy.mockRestore();

    expect(committedIds).not.toContain(itemA.id);
  });

  it('does not apply a still-durable pending-removal row as current on same-owner reload', async () => {
    const ownerATask = createTask(crypto.randomUUID());
    const itemA = createItem(ownerATask.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([itemA]);
    writeLocalMirror([itemA]);

    const harness = await createLoadedHarness(1);
    harness.service.removeByEntityId(ownerATask.id);
    expect(await readRetryQueueDb()).toEqual([itemA]);

    let reloadFailed = false;
    try {
      await harness.service.reloadFromStorageForCurrentOwner();
    } catch {
      reloadFailed = true;
    }

    if (!reloadFailed) {
      expect(harness.service.getItems().map(item => item.id)).not.toContain(itemA.id);
    }
  });

  it.each([false, true])('rechecks a blocked removal with fallback=%s after retaining evidence', async withFallback => {
    const removed = createItem(crypto.randomUUID(), OLD_OPERATION);
    if (withFallback) {
      // A historical IDB row may carry optional properties absent from its JSON mirror.
      removed.data = { ...removed.data, parkingMeta: undefined } as RetryQueueItem['data'];
    }
    const unrelated = createItem(crypto.randomUUID(), crypto.randomUUID());
    await seedRetryQueueDb([removed, unrelated]);
    writeLocalMirror([removed, unrelated]);
    const original = await createLoadedHarness(2);
    original.service.removeByEntityId(removed.data.id);
    if (withFallback) {
      const writer = original.service as unknown as { saveToStorageSync(): void };
      writer.saveToStorageSync();
      expect(readLocalMirror()).toHaveProperty('idbFallbackProof');
    }
    const harness = await restartWithInterruptedRemoval(original);
    expect(harness.service.getOwnerItemsSnapshot(OWNER)).toEqual({ status: 'unknown' });

    await harness.service.reloadFromStorageForCurrentOwner({ recoverPendingRemovals: true });

    const expectedUnrelatedRow = expect.objectContaining({
      id: unrelated.id, operationId: unrelated.operationId, sourceUserId: OWNER,
      data: expect.objectContaining({ id: unrelated.data.id, content: 'original content' }),
    });
    expect(harness.service.getOwnerItemsSnapshot(OWNER)).toEqual({ status: 'ready', items: [expectedUnrelatedRow] });
    expect(await readRetryQueueDb()).toEqual([expectedUnrelatedRow]);
    expect(readLocalMirror().items).toEqual([expectedUnrelatedRow]);
    const evidence = JSON.parse(localStorage.getItem('nanoflow.retry-queue.legacy-review.' + OWNER) ?? '[]');
    expect(evidence).toContainEqual(expect.objectContaining({
      item: removed, reason: 'unconfirmed-local-removal', ownerUserId: OWNER,
    }));
    expect(harness.handler.pushTask).not.toHaveBeenCalled();
  });

  it('confirms an interrupted removal whose old row remains only in the mirror after restart', async () => {
    const removed = createItem(crypto.randomUUID(), OLD_OPERATION);
    const unrelated = createItem(crypto.randomUUID(), crypto.randomUUID());
    await seedRetryQueueDb([removed, unrelated]);
    writeLocalMirror([removed, unrelated]);
    const original = await createLoadedHarness(2);
    original.service.removeByEntityId(removed.data.id);
    const setItem = localStorage.setItem.bind(localStorage);
    const write = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === RETRY_QUEUE_LOCAL_STORAGE_KEY) throw new DOMException('Mirror quota', 'QuotaExceededError');
      setItem(key, value);
    });
    await expect(original.service.persistNow()).resolves.toBe(false);
    write.mockRestore();
    const durableUnrelated = expect.objectContaining({
      id: unrelated.id, operationId: unrelated.operationId, sourceUserId: OWNER,
      data: expect.objectContaining({ id: unrelated.data.id, content: 'original content' }),
    });
    expect(await readRetryQueueDb()).toEqual([durableUnrelated]);
    expect(readLocalMirror().items).toEqual([removed, unrelated]);

    const restarted = await restartWithInterruptedRemoval(original);
    expect(restarted.service.getOwnerItemsSnapshot(OWNER)).toEqual({ status: 'unknown' });
    await restarted.service.reloadFromStorageForCurrentOwner({ recoverPendingRemovals: true });

    expect(restarted.service.getOwnerItemsSnapshot(OWNER)).toEqual({ status: 'ready', items: [durableUnrelated] });
    expect(await readRetryQueueDb()).toEqual([durableUnrelated]);
    expect(readLocalMirror().items).toEqual([durableUnrelated]);
    const evidence = JSON.parse(localStorage.getItem('nanoflow.retry-queue.legacy-review.' + OWNER) ?? '[]');
    expect(evidence).toContainEqual(expect.objectContaining({
      item: removed, reason: 'unconfirmed-local-removal', ownerUserId: OWNER,
    }));
    expect(restarted.handler.pushTask).not.toHaveBeenCalled();
  });

  it('keeps the durable removal row and fence when review evidence cannot be read back', async () => {
    const removed = createItem(crypto.randomUUID(), OLD_OPERATION);
    await seedRetryQueueDb([removed]);
    writeLocalMirror([removed]);
    const original = await createLoadedHarness(1);
    original.service.removeByEntityId(removed.data.id);
    const harness = await restartWithInterruptedRemoval(original);
    const setItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key !== 'nanoflow.retry-queue.legacy-review.' + OWNER) setItem(key, value);
    });

    await harness.service.reloadFromStorageForCurrentOwner({ recoverPendingRemovals: true });

    expect(harness.service.getOwnerItemsSnapshot(OWNER)).toEqual({ status: 'unknown' });
    expect(await readRetryQueueDb()).toEqual([removed]);
    expect(readLocalMirror().items).toEqual([removed]);
    expect(harness.handler.pushTask).not.toHaveBeenCalled();
  });

  it('preserves a divergent mirror during an explicit removal recheck', async () => {
    const removed = createItem(crypto.randomUUID(), OLD_OPERATION);
    const newer = { ...removed, data: { ...removed.data, content: 'newer edit in mirror' } } as RetryQueueItem;
    await seedRetryQueueDb([removed]);
    writeLocalMirror([removed]);
    const original = await createLoadedHarness(1);
    original.service.removeByEntityId(removed.data.id);
    const harness = await restartWithInterruptedRemoval(original);
    writeLocalMirror([newer]);

    await harness.service.reloadFromStorageForCurrentOwner({ recoverPendingRemovals: true });

    expect(harness.service.getOwnerItemsSnapshot(OWNER)).toEqual({ status: 'unknown' });
    expect(await readRetryQueueDb()).toEqual([removed]);
    expect(readLocalMirror().items).toEqual([newer]);
    expect(harness.handler.pushTask).not.toHaveBeenCalled();
  });

  it('does not archive or remove the previous owner row when the account switches during recheck', async () => {
    const removed = createItem(crypto.randomUUID(), OLD_OPERATION);
    await seedRetryQueueDb([removed]);
    writeLocalMirror([removed]);
    const original = await createLoadedHarness(1);
    original.service.removeByEntityId(removed.data.id);
    const harness = await restartWithInterruptedRemoval(original);
    const reader = harness.service as unknown as {
      readPersistedItems(db: IDBDatabase): Promise<RetryQueueItem[] | null>;
    };
    vi.spyOn(reader, 'readPersistedItems').mockImplementationOnce(async () => {
      harness.authServiceMock.currentUserId.mockReturnValue('other-user');
      harness.authServiceMock.captureAuthIdentityFence.mockReturnValue('other-auth-fence');
      return [removed];
    });

    await harness.service.reloadFromStorageForCurrentOwner({ recoverPendingRemovals: true });

    expect(await readRetryQueueDb()).toEqual([removed]);
    expect(readLocalMirror().items).toEqual([removed]);
    expect(localStorage.getItem('nanoflow.retry-queue.legacy-review.' + OWNER)).toBeNull();
    expect(harness.handler.pushTask).not.toHaveBeenCalled();
  });

  it('admits an unrelated task update while preserving a retry row with an unconfirmed removal', async () => {
    const blockedTask = createTask(crypto.randomUUID());
    const otherTask = createTask(crypto.randomUUID());
    const oldRetry = createItem(blockedTask.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([oldRetry]);
    writeLocalMirror([oldRetry]);

    const harness = await createLoadedHarness(1);
    harness.service.removeByEntityId(blockedTask.id);
    await harness.service.reloadFromStorageForCurrentOwner();

    const action = {
      type: 'update' as const,
      entityType: 'task' as const,
      entityId: otherTask.id,
      operationId: crypto.randomUUID(),
      payload: { task: otherTask, projectId: PROJECT_ID, sourceUserId: OWNER, writeIntent: 'task_structure_update' as const },
    };
    const signal = new AbortController().signal;

    await expect(harness.service.inspectActionQueueSupersessionTargets(action, OWNER, signal))
      .resolves.toEqual({ status: 'ready', retryItems: [] });
    await expect(harness.service.verifyHistoricalPositionRecoveryScope(OWNER, PROJECT_ID, otherTask.id, () => true))
      .resolves.toBe(true);
    await expect(harness.service.verifyHistoricalPositionRecoveryScope(OWNER, PROJECT_ID, blockedTask.id, () => true))
      .resolves.toBe(false);
    await expect(harness.service.verifyHistoricalPositionRecoveryScope(OWNER, PROJECT_ID, otherTask.id, () => false))
      .resolves.toBe(false);
    await expect(harness.service.inspectActionQueueSupersessionTargets({
      ...action, entityId: blockedTask.id, payload: { ...action.payload, task: blockedTask },
    }, OWNER, signal)).resolves.toEqual({ status: 'unknown' });
    expect(harness.service.getItems()).toEqual([]);
    expect(await readRetryQueueDb()).toEqual([oldRetry]);
    expect(readLocalMirror().items).toEqual([oldRetry]);

    const mirrorOnlyRetry = createItem(otherTask.id, crypto.randomUUID(), crypto.randomUUID());
    writeLocalMirror([oldRetry, mirrorOnlyRetry]);
    await expect(harness.service.verifyHistoricalPositionRecoveryScope(OWNER, PROJECT_ID, otherTask.id, () => true))
      .resolves.toBe(false);
    await expect(harness.service.inspectActionQueueSupersessionTargets(action, OWNER, signal))
      .resolves.toEqual({ status: 'unknown' });
    expect(await readRetryQueueDb()).toEqual([oldRetry]);
    expect(readLocalMirror().items).toEqual([oldRetry, mirrorOnlyRetry]);

    writeLocalMirror([oldRetry]);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(harness.service.inspectActionQueueSupersessionTargets(action, OWNER, cancelled.signal))
      .resolves.toEqual({ status: 'unknown' });
  });

  it.each(STRUCTURED_TOP_LEVEL_CASES)(
    'preserves a top-level $label replacement during a removed-row IndexedDB persist',
    async (testCase) => {
      const task = createTask(crypto.randomUUID());
      const queueId = crypto.randomUUID();
      const original = {
        ...createItem(task.id, OLD_OPERATION, queueId),
        data: testCase.original(),
      } as unknown as RetryQueueItem;
      await seedRetryQueueDb([original]);
      localStorage.clear();

      const harness = createRetryQueueServiceSpecHarness({
        clearLocalStorage: false,
        initDb: openRetryQueueDb,
        useRealLoadFromStorage: true,
      });
      harnesses.push(harness);
      const internals = harness.service as unknown as {
        hiddenQueueItems: RetryQueueItem[];
        removeRetryQueueRowsByReference(rows: readonly RetryQueueItem[]): ReadonlyMap<string, number>;
      };
      await harness.storageInitializationPromise;
      await vi.waitFor(() => {
        expect(internals.hiddenQueueItems.map(row => row.id)).toContain(queueId);
      });

      const memoryRow = internals.hiddenQueueItems.find(row => row.id === queueId)!;
      internals.removeRetryQueueRowsByReference([memoryRow]);
      const external = {
        ...createItem(task.id, crypto.randomUUID(), queueId),
        data: testCase.replacement(),
      } as unknown as RetryQueueItem;
      await clearRetryQueueStore();
      await seedRetryQueueDb([external]);

      await expect(harness.service.persistNow(new Set([queueId]))).resolves.toBe(true);

      const persisted = await readRetryQueueDb();
      expect(persisted).toHaveLength(1);
      expect(persisted[0]?.id).toBe(queueId);
      expect(persisted[0]?.operationId).toBe(external.operationId);
      testCase.expectValue(persisted[0]?.data);
    },
  );

  it('rejects a lossy IndexedDB minification before clearing the durable store', async () => {
    const task = createTask(crypto.randomUUID());
    const original = createItem(task.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([original]);
    writeLocalMirror([original]);

    const harness = await createLoadedHarness(1);
    const internals = harness.service as unknown as {
      minifyItem(item: RetryQueueItem): RetryQueueItem;
    };
    const realMinify = internals.minifyItem.bind(internals);
    const minifySpy = vi.spyOn(internals, 'minifyItem').mockImplementation(item =>
      item.id === original.id ? { ...item, data: {} as RetryQueueItem['data'] } : realMinify(item),
    );

    const unrelatedTask = createTask(crypto.randomUUID());
    expect(harness.service.add('task', 'upsert', unrelatedTask, PROJECT_ID)).toBe(true);
    try {
      await expect(harness.service.persistNow()).rejects.toThrow(/IndexedDB persisted representation/i);
    } finally {
      minifySpy.mockRestore();
    }

    expect(await readRetryQueueDb()).toEqual([original]);
    expect(readLocalMirror().items).toEqual([original]);
  });

  it('settles a load-time removal without a replay debounce and keeps its exact tombstone across unrelated persists', async () => {
    const task = createTask(crypto.randomUUID());
    const operationId = OLD_OPERATION;
    const queueId = crypto.randomUUID();
    const completed = createItem(task.id, operationId, queueId);
    await seedRetryQueueDb([completed]);
    localStorage.clear();
    localStorage.setItem(RETRY_QUEUE_COMPLETED_OPERATIONS_KEY, JSON.stringify([{
      key: `${OWNER}::task::upsert::${task.id}::${operationId}`,
      ownerUserId: OWNER,
      operationId,
      type: 'task',
      operation: 'upsert',
      entityId: task.id,
      completedAt: Date.now(),
    }]));

    const harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harness.saveToStorageSpy.mockRestore();
    harnesses.push(harness);
    const internals = harness.service as unknown as {
      pendingLocallyRemovedRetryItemIds: Map<string, number>;
      saveDebounceTimer: ReturnType<typeof setTimeout> | null;
      isRetryQueueItemLocallyRemoved(item: RetryQueueItem): boolean;
    };
    await harness.storageInitializationPromise;
    await vi.waitFor(async () => {
      expect(await readRetryQueueDb()).toEqual([]);
      expect(internals.pendingLocallyRemovedRetryItemIds.size).toBe(0);
    }, { timeout: 5000 });
    await Promise.resolve();

    expect(internals.saveDebounceTimer).toBeNull();
    expect(internals.isRetryQueueItemLocallyRemoved(completed)).toBe(true);
    const newOperation = {
      ...completed,
      operationId: crypto.randomUUID(),
      data: { ...completed.data, content: 'new operation after load cleanup' },
    } as RetryQueueItem;
    const otherOwner = {
      ...completed,
      data: { ...completed.data, content: 'other owner after load cleanup' },
      sourceUserId: 'other-user',
    } as RetryQueueItem;
    expect(internals.isRetryQueueItemLocallyRemoved(newOperation)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(otherOwner)).toBe(false);

    await seedRetryQueueDb([completed]);
    const unrelatedTask = createTask(crypto.randomUUID());
    expect(harness.service.add('task', 'upsert', unrelatedTask, PROJECT_ID)).toBe(true);
    await expect(harness.service.persistNow()).resolves.toBe(true);

    expect((await readRetryQueueDb()).map(row => row.data.id)).toEqual([unrelatedTask.id]);
    await new Promise(resolve => setTimeout(resolve, 650));
    expect((await readRetryQueueDb()).map(row => row.data.id)).toEqual([unrelatedTask.id]);
    expect(internals.saveDebounceTimer).toBeNull();
  });

  it.each(OPERATION_ID_PRESENCES)(
    'removes a real IndexedDB row whose raw operationId presence is %s',
    async (presence) => {
      const task = createTask(crypto.randomUUID());
      const rawItem = withOperationIdPresence(
        createItem(task.id, OLD_OPERATION, crypto.randomUUID()),
        presence,
      );
      await seedRetryQueueDb([rawItem]);
      localStorage.clear();

      const harness = createRetryQueueServiceSpecHarness({
        clearLocalStorage: false,
        initDb: openRetryQueueDb,
        useRealLoadFromStorage: true,
      });
      harnesses.push(harness);

      await harness.storageInitializationPromise;
      await vi.waitFor(() => expect(harness.service.getItems()).toHaveLength(1));
      await vi.waitFor(() => {
        const mirrorItems = readLocalMirror().items;
        expect(mirrorItems).toHaveLength(1);
        expect(isSyncOperationId(mirrorItems[0]?.operationId)).toBe(true);
      });
      expect(isSyncOperationId(harness.service.getItems()[0]?.operationId)).toBe(true);
      const rawRows = await readRetryQueueDb();
      expect(rawRows).toHaveLength(1);
      expectStoredOperationIdPresence(rawRows[0], presence, 'idb');

      harness.service.removeByEntityId(task.id);
      await expect(harness.service.persistNow()).resolves.toBe(true);
      expect(await readRetryQueueDb()).toEqual([]);
      expect(localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY)).toBeNull();
    },
  );

  it.each(OPERATION_ID_PRESENCES)(
    'removes a real localStorage row whose raw operationId presence is %s',
    async (presence) => {
      const task = createTask(crypto.randomUUID());
      const rawItem = withOperationIdPresence(
        createItem(task.id, OLD_OPERATION, crypto.randomUUID()),
        presence,
      );
      writeLocalMirror([rawItem]);

      const harness = createRetryQueueServiceSpecHarness({
        clearLocalStorage: false,
        initDb: () => Promise.resolve(null),
        useRealLoadFromStorage: true,
      });
      harnesses.push(harness);
      const internals = harness.service as unknown as {
        pendingLocallyRemovedRetryItemIds: Map<string, number>;
      };

      await harness.storageInitializationPromise;
      await vi.waitFor(() => expect(harness.service.getItems()).toHaveLength(1));
      await vi.waitFor(() => {
        expect(harness.loggerCategory.warn).toHaveBeenCalledWith(
          'RetryQueue 加载修复后立即持久化失败，修复结果可能仅保留在内存中',
          expect.objectContaining({ repairedOperationIdCount: 1 }),
        );
      });
      expect(isSyncOperationId(harness.service.getItems()[0]?.operationId)).toBe(true);
      const rawMirrorRows = readLocalMirror().items;
      expect(rawMirrorRows).toHaveLength(1);
      expectStoredOperationIdPresence(rawMirrorRows[0], presence, 'localStorage');

      harness.service.removeByEntityId(task.id);
      await expect(harness.service.persistNow()).resolves.toBe(true);
      expect(readLocalMirror().items ?? []).toEqual([]);
      expect(internals.pendingLocallyRemovedRetryItemIds.size).toBe(0);
    },
  );

  it.each(DESCRIPTOR_UNPROVABLE_CASES)(
    'refuses a real IndexedDB write for %s without invoking its getter',
    async (descriptorCase) => {
      const sentinel = createItem(
        createTask(crypto.randomUUID()).id,
        OLD_OPERATION,
        crypto.randomUUID(),
      );
      await seedRetryQueueDb([sentinel]);
      writeLocalMirror([sentinel]);

      // Load/sanitize has already completed on the plain sentinel. The raw
      // descriptor-invalid row enters at this persistence boundary, so getter
      // reads are counted from here and must remain zero.
      const harness = await createLoadedHarness(1);
      const beforeDb = await readRetryQueueDb();
      const beforeMirror = localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY);
      const raw = createDescriptorUnprovableRawItem(
        descriptorCase,
        createTask(crypto.randomUUID()).id,
      );
      const internals = harness.service as unknown as { queue: RetryQueueItem[] };
      internals.queue.push(raw.item);
      expect(raw.getterReads()).toBe(0);

      const failure = await harness.service.persistNow().then(
        () => null,
        error => error,
      );
      expect(failure).toBeInstanceOf(RetryQueueUnprovableDescriptorError);
      expect(failure).toMatchObject({
        reason: descriptorCase === 'non-enumerable-data'
          ? 'non-enumerable'
          : descriptorCase === 'symbol-getter'
            ? 'symbol-key'
            : 'accessor',
        path: expect.stringContaining('$.data'),
      });

      expect(raw.getterReads()).toBe(0);
      expect(await readRetryQueueDb()).toEqual(beforeDb);
      expect(localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY)).toBe(beforeMirror);
      expect(internals.queue).toContain(raw.item);
      internals.queue.pop();
    },
  );

  it.each(DESCRIPTOR_UNPROVABLE_CASES)(
    'refuses a real localStorage write for %s without invoking its getter',
    async (descriptorCase) => {
      const sentinel = createItem(
        createTask(crypto.randomUUID()).id,
        OLD_OPERATION,
        crypto.randomUUID(),
      );
      writeLocalMirror([sentinel]);

      // Same zero-getter entrypoint as IDB: raw descriptor-invalid input is
      // injected after the real localStorage load/sanitize phase has completed.
      const harness = createRetryQueueServiceSpecHarness({
        clearLocalStorage: false,
        initDb: () => Promise.resolve(null),
        useRealLoadFromStorage: true,
      });
      harnesses.push(harness);
      await harness.storageInitializationPromise;
      await vi.waitFor(() => expect(harness.service.getItems()).toHaveLength(1));
      const beforeMirror = localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY);
      const raw = createDescriptorUnprovableRawItem(
        descriptorCase,
        createTask(crypto.randomUUID()).id,
      );
      const internals = harness.service as unknown as { queue: RetryQueueItem[] };
      internals.queue.push(raw.item);
      expect(raw.getterReads()).toBe(0);

      const failure = await harness.service.persistNow().then(
        () => null,
        error => error,
      );
      expect(failure).toBeInstanceOf(RetryQueueUnprovableDescriptorError);
      expect(failure).toMatchObject({
        reason: descriptorCase === 'non-enumerable-data'
          ? 'non-enumerable'
          : descriptorCase === 'symbol-getter'
            ? 'symbol-key'
            : 'accessor',
        path: expect.stringContaining('$.data'),
      });

      expect(raw.getterReads()).toBe(0);
      expect(localStorage.getItem(RETRY_QUEUE_LOCAL_STORAGE_KEY)).toBe(beforeMirror);
      expect(internals.queue).toContain(raw.item);
      internals.queue.pop();
    },
  );

  it('persists per-key fences and probes exact settled fences after an IndexedDB restart', async () => {
    const task = createTask(crypto.randomUUID());
    const queueId = crypto.randomUUID();
    const item = createItem(task.id, OLD_OPERATION, queueId);
    item.data = {
      ...item.data,
      content: 'restart-secret-payload',
    } as RetryQueueItem['data'];
    await seedRetryQueueDb([item]);
    writeLocalMirror([item]);

    const first = await createLoadedHarness(1);
    first.service.removeByEntityId(task.id);
    const pendingEntries = readRemovalFenceEntries();
    expect(pendingEntries).toHaveLength(1);
    const pendingEntry = pendingEntries[0];
    expect(pendingEntry?.record).toMatchObject({
      schemaVersion: 1,
      ownerUserId: OWNER,
      queueId,
      state: 'pending',
    });
    expect(pendingEntry?.record.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(pendingEntry?.raw).not.toContain('restart-secret-payload');

    await expect(first.service.persistNow(new Set([queueId]))).resolves.toBe(true);
    expect(await readRetryQueueDb()).toEqual([]);
    const ledgerEntries = readRemovalFenceEntries();
    expect(ledgerEntries).toHaveLength(1);
    const settledRecord = ledgerEntries.find(entry => entry.record.state === 'settled')?.record;
    expect(settledRecord).toBeDefined();
    expect(settledRecord).toMatchObject({
      ownerUserId: OWNER,
      queueId,
      digest: pendingEntry?.record.digest,
      generation: pendingEntry?.record.generation,
    });
    expect(pendingEntry?.key ? localStorage.getItem(pendingEntry.key) : null).toBeNull();
    expect(ledgerEntries.every(entry => !entry.raw.includes('restart-secret-payload'))).toBe(true);
    expect(first.service.getOwnerRetryQueueRemovalFenceSnapshot(OWNER).records).toMatchObject([{
      queueId,
      state: 'settled',
      digest: settledRecord?.digest,
    }]);
    const ledgerSnapshot = readRemovalFenceEntriesSnapshot();

    await first.teardown();
    await seedRetryQueueDb([item]);
    writeLocalMirror([item]);

    const restarted = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(restarted);
    await restarted.storageInitializationPromise;
    await vi.waitFor(async () => {
      expect(await readRetryQueueDb()).toEqual([]);
      expect(readLocalMirror().items ?? []).toEqual([]);
      expect(restarted.service.getItems()).toEqual([]);
    }, { timeout: 5000 });
    expect(readRemovalFenceEntriesSnapshot()).toEqual(ledgerSnapshot);
    expect(restarted.service.getOwnerRetryQueueRemovalFenceSnapshot(OWNER).records).toMatchObject([{
      queueId,
      state: 'settled',
      digest: settledRecord?.digest,
    }]);

    const restartedInternals = restarted.service as unknown as {
      removalFenceObservationThreshold: number;
      exactLocallyRemovedRetryItemDigestsByOwnerQueueKey: Map<string, Map<string, unknown>>;
      isRetryQueueItemLocallyRemoved(row: RetryQueueItem): boolean;
    };
    expect(restartedInternals.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.size).toBe(0);
    expect(restartedInternals.isRetryQueueItemLocallyRemoved(item)).toBe(true);
    expect(restarted.service.getRetryQueueRemovalFenceCapacitySnapshot()).toMatchObject({
      totalDigests: 1,
      pendingDigests: 0,
      settledDigests: 1,
    });
    restartedInternals.removalFenceObservationThreshold = 1;
    const freshTask = createTask(crypto.randomUUID());
    expect(restarted.service.add('task', 'upsert', freshTask, PROJECT_ID)).toBe(true);
    await expect(restarted.service.persistNow()).resolves.toBe(true);
    expect((await readRetryQueueDb()).map(row => row.data.id)).toEqual([freshTask.id]);

    expect(() => restarted.service.removeByEntityId(freshTask.id)).not.toThrow();
    expect(restarted.service.getItems().map(row => row.data.id)).not.toContain(freshTask.id);
    await expect(restarted.service.persistNow(new Set([freshTask.id]))).resolves.toBe(true);
    expect(await readRetryQueueDb()).toEqual([]);
    expect(readRemovalFenceEntries().filter(entry => entry.record.state === 'settled')).toHaveLength(2);
    expect(restarted.service.getRetryQueueRemovalFenceCapacitySnapshot()).toMatchObject({
      totalDigests: 2,
      settledDigests: 2,
      observationThreshold: 1,
      overObservationThreshold: true,
      pressureReason: null,
    });
  });

  it('persists and reloads pending/settled per-key fences in localStorage-only mode', async () => {
    const task = createTask(crypto.randomUUID());
    const queueId = crypto.randomUUID();
    const item = createItem(task.id, OLD_OPERATION, queueId);
    item.data = {
      ...item.data,
      content: 'localstorage-restart-secret',
    } as RetryQueueItem['data'];
    writeLocalMirror([item]);

    const first = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: () => Promise.resolve(null),
      useRealLoadFromStorage: true,
    });
    harnesses.push(first);
    await first.storageInitializationPromise;
    await vi.waitFor(() => expect(first.service.getItems()).toHaveLength(1));
    first.service.removeByEntityId(task.id);
    expect(readRemovalFenceEntries().map(entry => entry.record.state)).toEqual(['pending']);
    await expect(first.service.persistNow(new Set([queueId]))).resolves.toBe(true);
    expect(readLocalMirror().items ?? []).toEqual([]);

    const ledgerEntries = readRemovalFenceEntries();
    expect(ledgerEntries.map(entry => entry.record.state)).toEqual(['settled']);
    expect(ledgerEntries.every(entry => !entry.raw.includes('localstorage-restart-secret'))).toBe(true);
    expect(ledgerEntries.filter(entry => entry.record.state === 'settled')[0]?.record)
      .toMatchObject({ schemaVersion: 1, ownerUserId: OWNER, queueId, state: 'settled' });
    const ledgerSnapshot = readRemovalFenceEntriesSnapshot();
    await first.teardown();

    writeLocalMirror([item]);
    const restarted = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: () => Promise.resolve(null),
      useRealLoadFromStorage: true,
    });
    harnesses.push(restarted);
    await restarted.storageInitializationPromise;
    await vi.waitFor(() => {
      expect(restarted.service.getItems()).toEqual([]);
      expect(readLocalMirror().items ?? []).toEqual([]);
    }, { timeout: 5000 });
    expect(readRemovalFenceEntriesSnapshot()).toEqual(ledgerSnapshot);
  });

  it('keeps distinct settled fences when two writers interleave per-identity ledger writes', async () => {
    const taskA = createTask(crypto.randomUUID());
    const taskB = createTask(crypto.randomUUID());
    const itemA = createItem(taskA.id, OLD_OPERATION, crypto.randomUUID());
    const itemB = createItem(taskB.id, OLD_OPERATION, crypto.randomUUID());
    await seedRetryQueueDb([itemA, itemB]);
    writeLocalMirror([itemA, itemB]);

    const tabA = await createLoadedHarness(2);
    const tabB = await createLoadedHarness(2);
    tabA.service.removeByEntityId(taskA.id);
    tabB.service.removeByEntityId(taskB.id);
    const initialPending = readRemovalFenceEntries();
    expect(initialPending).toHaveLength(2);
    expect(initialPending.every(entry => entry.record.state === 'pending')).toBe(true);

    const tabAInternals = tabA.service as unknown as {
      capturePendingLocalRemovalTokens(): ReadonlyMap<string, number>;
      settleConfirmedLocalRemovalTokens(tokens: ReadonlyMap<string, number>): boolean;
    };
    const tabBInternals = tabB.service as unknown as {
      capturePendingLocalRemovalTokens(): ReadonlyMap<string, number>;
      settleConfirmedLocalRemovalTokens(tokens: ReadonlyMap<string, number>): boolean;
    };
    expect(tabAInternals.settleConfirmedLocalRemovalTokens(tabAInternals.capturePendingLocalRemovalTokens())).toBe(true);
    const settledARaw = readRemovalFenceEntriesSnapshot()
      .find(entry => entry.raw.includes('"queueId":"' + itemA.id + '"') && entry.raw.includes('"state":"settled"'))?.raw;
    expect(settledARaw).toBeDefined();
    expect(tabBInternals.settleConfirmedLocalRemovalTokens(tabBInternals.capturePendingLocalRemovalTokens())).toBe(true);

    const entries = readRemovalFenceEntries();
    const settledRecords = entries.filter(entry => entry.record.state === 'settled').map(entry => entry.record);
    expect(settledRecords).toHaveLength(2);
    expect(new Set(settledRecords.map(record => record.queueId))).toEqual(new Set([itemA.id, itemB.id]));
    expect(settledRecords.every(record => /^[0-9a-f]{64}$/.test(record.digest))).toBe(true);
    expect(entries.every(entry => !entry.key.includes(itemA.id) && !entry.key.includes(itemB.id))).toBe(true);
    expect(entries.find(entry => entry.record.queueId === itemA.id && entry.record.state === 'settled')?.raw)
      .toBe(settledARaw);

    const restarted = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(restarted);
    await restarted.storageInitializationPromise;
    await vi.waitFor(async () => {
      expect(await readRetryQueueDb()).toEqual([]);
      expect(readLocalMirror().items ?? []).toEqual([]);
      expect(restarted.service.getOwnerRetryQueueRemovalFenceSnapshot(OWNER).records).toHaveLength(2);
    }, { timeout: 5000 });
  });

  it('keeps an immutable settled fence through same-digest/same-generation dual-writer cleanup', async () => {
    const task = createTask(crypto.randomUUID());
    const queueId = crypto.randomUUID();
    const item = createItem(task.id, OLD_OPERATION, queueId);
    await seedRetryQueueDb([item]);
    writeLocalMirror([item]);

    const oldTab = await createLoadedHarness(1);
    const newTab = await createLoadedHarness(1);
    vi.spyOn(Date, 'now').mockReturnValue(1_777_000_000_000);
    oldTab.service.removeByEntityId(task.id);
    const oldPendingEntry = readRemovalFenceEntries()
      .find(entry => entry.record.state === 'pending');
    expect(oldPendingEntry?.raw).toBeDefined();
    newTab.service.removeByEntityId(task.id);
    expect(readRemovalFenceEntries().filter(entry => entry.record.state === 'pending')).toHaveLength(1);
    await expect(newTab.service.persistNow(new Set([queueId]))).resolves.toBe(true);
    const settledBefore = readRemovalFenceEntries()
      .find(entry => entry.record.state === 'settled');
    expect(settledBefore?.record).toMatchObject({
      ownerUserId: OWNER,
      queueId,
      digest: oldPendingEntry?.record.digest,
      generation: oldPendingEntry?.record.generation,
      state: 'settled',
    });
    expect(oldPendingEntry?.key ? localStorage.getItem(oldPendingEntry.key) : null).toBeNull();

    await expect(oldTab.service.persistNow(new Set([queueId]))).resolves.toBe(true);
    const entries = readRemovalFenceEntries();
    const settledAfter = entries.find(entry => entry.record.state === 'settled');
    expect(entries.filter(entry => entry.record.state === 'settled')).toHaveLength(1);
    expect(entries.filter(entry => entry.record.state === 'pending')).toHaveLength(0);
    expect(settledAfter?.key).toBe(settledBefore?.key);
    expect(settledAfter?.raw).toBe(settledBefore?.raw);
    expect(settledAfter?.record.digest).toBe(oldPendingEntry?.record.digest);
    expect(await readRetryQueueDb()).toEqual([]);
    expect(readLocalMirror().items ?? []).toEqual([]);
  });

  it('reads the legacy global removal fence snapshot without rewriting it', async () => {
    const task = createTask(crypto.randomUUID());
    const queueId = crypto.randomUUID();
    const item = createItem(task.id, OLD_OPERATION, queueId);
    await seedRetryQueueDb([item]);
    writeLocalMirror([item]);

    const first = await createLoadedHarness(1);
    first.service.removeByEntityId(task.id);
    await expect(first.service.persistNow(new Set([queueId]))).resolves.toBe(true);
    const settled = readRemovalFenceEntries()
      .find(entry => entry.record.state === 'settled')?.record;
    expect(settled).toBeDefined();
    for (const entry of readRemovalFenceEntriesSnapshot()) {
      localStorage.removeItem(entry.key);
    }
    const legacyRaw = JSON.stringify({
      version: 1,
      records: [{
        ownerUserId: settled!.ownerUserId,
        queueId: settled!.queueId,
        digest: settled!.digest,
        generation: settled!.generation,
        state: 'settled',
        recordedAt: settled!.recordedAt,
      }],
    });
    localStorage.setItem(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY, legacyRaw);
    await first.teardown();

    await seedRetryQueueDb([item]);
    writeLocalMirror([item]);
    const restarted = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      useRealLoadFromStorage: true,
    });
    harnesses.push(restarted);
    await restarted.storageInitializationPromise;
    await vi.waitFor(async () => {
      expect(await readRetryQueueDb()).toEqual([]);
      expect(restarted.service.getItems()).toEqual([]);
    }, { timeout: 5000 });
    expect(localStorage.getItem(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY)).toBe(legacyRaw);
    expect(restarted.service.getOwnerRetryQueueRemovalFenceSnapshot(OWNER).records).toMatchObject([{
      queueId,
      state: 'settled',
      digest: settled!.digest,
    }]);
  });

  it('restores owner-scoped journal originals directly without enqueueing or overwriting existing keys', async () => {
    const task = createTask(crypto.randomUUID());
    const queueId = crypto.randomUUID();
    const item = createItem(task.id, OLD_OPERATION, queueId);
    await seedRetryQueueDb([item]);
    writeLocalMirror([item]);

    const first = await createLoadedHarness(1);
    first.service.removeByEntityId(task.id);
    await expect(first.service.persistNow(new Set([queueId]))).resolves.toBe(true);
    const exported = first.service.getOwnerRetryQueueRemovalFenceSnapshot(OWNER).records;
    expect(exported).toHaveLength(1);
    expect(exported[0]).toMatchObject({
      ownerUserId: OWNER,
      queueId,
      state: 'settled',
      source: 'per-key',
    });
    expect(exported[0]?.storageKey).toContain('nanoflow.retry-queue.removal-fences.v1.settled.');
    expect(exported[0]?.raw).toContain('"state":"settled"');
    await first.teardown();

    localStorage.clear();
    await clearRetryQueueStore();
    const restoredHarness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: () => Promise.resolve(null),
      useRealLoadFromStorage: true,
    });
    harnesses.push(restoredHarness);
    await restoredHarness.storageInitializationPromise;
    expect(restoredHarness.service.getItems()).toEqual([]);

    const journalEntries = exported.map(entry => ({
      storageKey: entry.storageKey,
      raw: entry.raw,
    }));
    expect(restoredHarness.service.restorePersistedRetryQueueRemovalFenceJournal(
      journalEntries,
      OWNER,
    )).toEqual({ restored: 1, alreadyPresent: 0 });
    expect(restoredHarness.service.getItems()).toEqual([]);
    expect(localStorage.getItem(exported[0]!.storageKey)).toBe(exported[0]!.raw);

    expect(restoredHarness.service.restorePersistedRetryQueueRemovalFenceJournal(
      journalEntries,
      OWNER,
    )).toEqual({ restored: 0, alreadyPresent: 1 });
    expect(localStorage.getItem(exported[0]!.storageKey)).toBe(exported[0]!.raw);

    expect(() => restoredHarness.service.restorePersistedRetryQueueRemovalFenceJournal(
      journalEntries,
      'foreign-owner',
    )).toThrow(RetryQueueRemovalFenceLedgerError);
    expect(localStorage.getItem(exported[0]!.storageKey)).toBe(exported[0]!.raw);
    expect(restoredHarness.service.getItems()).toEqual([]);
  });
});
