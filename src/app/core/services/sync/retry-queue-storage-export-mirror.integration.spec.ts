import 'fake-indexeddb/auto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DataSafetyAuditPersistence } from '../../../../services/data-safety-audit-persistence';
import { DisasterBackupLocalStateReader } from '../../../../services/disaster-backup-local-state.reader';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { selectRetryQueueEntityWinner } from './retry-queue-item-selection';
import { createBlackBoxEntry, createProject, createTask } from './retry-queue-test-data.spec-helpers';
import type { RetryQueueItem } from './retry-queue.types';

const RETRY_QUEUE_DB = 'nanoflow-retry-queue';
const RETRY_QUEUE_STORE = 'offline_mutation_queue';
const OWNER = 'test-user';
const PROJECT_ID = 'project-1';
const OLD_OPERATION = '11111111-1111-4111-8111-111111111111';
const CURRENT_OPERATION = '22222222-2222-4222-8222-222222222222';

let harness: RetryQueueServiceSpecHarness | null = null;

beforeEach(async () => {
  localStorage.clear();
  await clearRetryQueueStore();
}, 10_000);

afterEach(async () => {
  await harness?.teardown();
  harness = null;
  localStorage.clear();
  await clearRetryQueueStore();
  vi.restoreAllMocks();
}, 10_000);

function createReader(): DisasterBackupLocalStateReader {
  return new DisasterBackupLocalStateReader({
    conflictStorage: { getAllConflicts: vi.fn().mockResolvedValue([]) },
    externalSourceCache: { loadPendingLinks: vi.fn().mockResolvedValue([]) },
    attachmentUploadOutbox: {
      snapshotPendingUploadsForExport: vi.fn().mockResolvedValue({ records: [], legacyEvidence: [] }),
    },
    dataSafetyAuditPersistence: new DataSafetyAuditPersistence(),
  });
}

function createItem(
  taskId: string,
  operationId: string,
  updatedAt: string,
  queueId: string = crypto.randomUUID(),
): RetryQueueItem {
  return {
    id: queueId,
    operationId,
    sourceUserId: OWNER,
    type: 'task',
    operation: 'upsert',
    data: {
      id: taskId,
      title: 'Mirror task',
      content: 'mirror content',
      stage: null,
      parentId: null,
      order: 0,
      rank: 0,
      status: 'active',
      x: 0,
      y: 0,
      createdDate: '2020-01-01T00:00:00.000Z',
      displayId: 'mirror',
      updatedAt,
    },
    projectId: PROJECT_ID,
    retryCount: 0,
    createdAt: Date.parse(updatedAt),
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

function writeLocalMirror(items: RetryQueueItem[], savedAt = 1): void {
  localStorage.setItem('nanoflow.retry-queue', JSON.stringify({ version: 1, items, savedAt }));
}

function readLocalMirror(): { version: number; items: RetryQueueItem[]; savedAt: number; idbFallbackProof?: unknown } {
  return JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? '{}') as {
    version: number;
    items: RetryQueueItem[];
    savedAt: number;
    idbFallbackProof?: unknown;
  };
}

async function createLoadedHarness(expectedItems: number): Promise<RetryQueueServiceSpecHarness> {
  const created = createRetryQueueServiceSpecHarness({
    clearLocalStorage: false,
    initDb: openRetryQueueDb,
    useRealLoadFromStorage: true,
  });
  harness = created;
  await vi.waitFor(() => expect(created.loadFromStorageSpy).toHaveBeenCalled());
  await vi.waitFor(() => expect(created.service.getItems()).toHaveLength(expectedItems));
  return created;
}

function setMemoryQueue(service: RetryQueueServiceSpecHarness['service'], items: RetryQueueItem[]): void {
  const internals = service as unknown as {
    queue: RetryQueueItem[];
    hiddenQueueItems: RetryQueueItem[];
  };
  internals.queue = items;
  internals.hiddenQueueItems = [];
}

describe('RetryQueue storage to strict export mirror', () => {
  it('fails closed on a different queue identity and preserves memory plus original DB/LS evidence', async () => {
    const task = createTask(crypto.randomUUID());
    // Keep the persisted fixture loadable: production storage rejects non-UUID
    // entity IDs and items older than MAX_ITEM_AGE before evaluating identity.
    const oldItem = createItem(
      task.id,
      OLD_OPERATION,
      '2026-12-14T00:00:00.000Z',
      'old-queue-item',
    );
    // updatedAt stays old for winner ordering, but createdAt must stay inside
    // MAX_RETRY_ITEM_AGE so loadFromLocalStorage does not age-filter the evidence.
    oldItem.createdAt = Date.now();
    const currentItem = createItem(task.id, CURRENT_OPERATION, '2020-01-01T00:00:00.000Z', 'current-queue-item');
    await seedRetryQueueDb([oldItem]);
    writeLocalMirror([oldItem]);

    harness = await createLoadedHarness(1);
    setMemoryQueue(harness.service, [currentItem]);

    await expect(harness.service.persistNow()).rejects.toThrow(/RetryQueue storage identity conflict/);

    const idbItems = await readRetryQueueDb();
    const localMirror = readLocalMirror();
    expect(harness.service.getItems()).toEqual([
      expect.objectContaining({ id: currentItem.id, operationId: currentItem.operationId }),
    ]);
    expect(idbItems).toHaveLength(1);
    expect(idbItems[0]?.id).toBe(oldItem.id);
    expect(idbItems[0]?.operationId).toBe(oldItem.operationId);
    expect(localMirror.items).toHaveLength(1);
    expect(localMirror.items[0]?.id).toBe(oldItem.id);
    expect(localMirror.items[0]?.operationId).toBe(oldItem.operationId);

    // beforeunload must not throw or overwrite the two raw evidences when the
    // current memory item still conflicts with the persisted queue.
    const storage = harness.service as unknown as { saveToStorageSync(): void };
    expect(() => storage.saveToStorageSync()).not.toThrow();
    expect(readLocalMirror().items[0]?.operationId).toBe(oldItem.operationId);
  });

  it('keeps an expired project mirror row when quota makes archival fail synchronously', async () => {
    const project = createProject('expired-mirror-project');
    const expiredItem: RetryQueueItem = {
      id: 'expired-queue-item',
      type: 'project',
      operation: 'upsert',
      data: project as RetryQueueItem['data'],
      projectId: project.id,
      retryCount: 0,
      createdAt: Date.now() - 25 * 60 * 60 * 1000,
      sourceUserId: OWNER,
      operationId: OLD_OPERATION,
      actionQueueSupersessions: [{
        token: 'r1',
        ownerUserId: OWNER,
        entityType: 'project',
        entityId: project.id,
        actionId: 'action-1',
        actionOperationId: 'action-op-1',
        retryItems: [{ id: 'expired-queue-item', operationId: OLD_OPERATION }],
      }],
    };
    writeLocalMirror([expiredItem]);

    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      loadFromStorage: async () => undefined,
    });
    const archive = vi.spyOn(
      harness.service as unknown as { persistTerminalRetryEvidence(item: RetryQueueItem, reason: string): Promise<boolean> },
      'persistTerminalRetryEvidence',
    ).mockResolvedValue(false);
    const freshProject = createProject('fresh-mirror-project');
    const freshItem: RetryQueueItem = {
      id: 'fresh-queue-item',
      type: 'project',
      operation: 'upsert',
      data: freshProject as RetryQueueItem['data'],
      projectId: freshProject.id,
      retryCount: 0,
      createdAt: Date.now(),
      sourceUserId: OWNER,
      operationId: CURRENT_OPERATION,
    };
    setMemoryQueue(harness.service, [freshItem]);

    (harness.service as unknown as { saveToStorageSync(): void }).saveToStorageSync();

    expect(archive).not.toHaveBeenCalled();
    const mirror = readLocalMirror();
    expect(mirror.items).toEqual(expect.arrayContaining([expiredItem, freshItem]));
  });

  it('keeps an expired blackbox mirror row while archival is deferred and unconfirmed', async () => {
    const entry = createBlackBoxEntry('expired-blackbox');
    const expiredItem: RetryQueueItem = {
      id: 'expired-blackbox-item',
      type: 'blackbox',
      operation: 'upsert',
      data: entry as RetryQueueItem['data'],
      projectId: 'project-1',
      retryCount: 0,
      createdAt: Date.now() - 25 * 60 * 60 * 1000,
      sourceUserId: OWNER,
      operationId: OLD_OPERATION,
    };
    writeLocalMirror([expiredItem]);

    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      loadFromStorage: async () => undefined,
    });
    const archive = vi.spyOn(
      harness.service as unknown as { persistTerminalRetryEvidence(item: RetryQueueItem, reason: string): Promise<boolean> },
      'persistTerminalRetryEvidence',
    ).mockReturnValue(new Promise<boolean>(() => undefined));
    const freshProject = createProject('fresh-blackbox-project');
    const freshItem: RetryQueueItem = {
      id: 'fresh-blackbox-item',
      type: 'project',
      operation: 'upsert',
      data: freshProject as RetryQueueItem['data'],
      projectId: freshProject.id,
      retryCount: 0,
      createdAt: Date.now(),
      sourceUserId: OWNER,
      operationId: CURRENT_OPERATION,
    };
    setMemoryQueue(harness.service, [freshItem]);

    (harness.service as unknown as { saveToStorageSync(): void }).saveToStorageSync();

    expect(archive).not.toHaveBeenCalled();
    const mirror = readLocalMirror();
    expect(mirror.items).toEqual(expect.arrayContaining([expiredItem, freshItem]));
  });
  it('keeps an expired project mirror row on an ordinary immediate fallback when quota archival fails', async () => {
    const project = createProject('ordinary-expired-project');
    const expiredItem: RetryQueueItem = {
      id: 'ordinary-expired-item',
      type: 'project',
      operation: 'upsert',
      data: project as RetryQueueItem['data'],
      projectId: project.id,
      retryCount: 0,
      createdAt: Date.now() - 25 * 60 * 60 * 1000,
      sourceUserId: OWNER,
      operationId: OLD_OPERATION,
      actionQueueSupersessions: [{
        token: 'r1', ownerUserId: OWNER, entityType: 'project', entityId: project.id,
        actionId: 'action-1', actionOperationId: 'action-op-1',
        retryItems: [{ id: 'ordinary-expired-item', operationId: OLD_OPERATION }],
      }],
    };
    writeLocalMirror([expiredItem]);
    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      loadFromStorage: async () => undefined,
    });
    const archive = vi.spyOn(
      harness.service as unknown as { persistTerminalRetryEvidence(item: RetryQueueItem, reason: string): Promise<boolean> },
      'persistTerminalRetryEvidence',
    ).mockResolvedValue(false);
    vi.spyOn(harness.service as unknown as { saveToIdb(db: IDBDatabase): Promise<boolean> }, 'saveToIdb')
      .mockResolvedValue(false);
    const freshProject = createProject('ordinary-fresh-project');
    const freshItem: RetryQueueItem = {
      id: 'ordinary-fresh-item', type: 'project', operation: 'upsert',
      data: freshProject as RetryQueueItem['data'], projectId: freshProject.id,
      retryCount: 0, createdAt: Date.now(), sourceUserId: OWNER, operationId: CURRENT_OPERATION,
    };
    setMemoryQueue(harness.service, [freshItem]);

    await expect(harness.service.persistNow()).resolves.toBe(true);

    expect(archive).not.toHaveBeenCalled();
    expect(readLocalMirror().items).toEqual(expect.arrayContaining([expiredItem, freshItem]));
  });

  it('keeps an expired blackbox mirror row on an ordinary immediate fallback while archival is deferred', async () => {
    const entry = createBlackBoxEntry('ordinary-expired-blackbox');
    const expiredItem: RetryQueueItem = {
      id: 'ordinary-expired-blackbox-item', type: 'blackbox', operation: 'upsert',
      data: entry as RetryQueueItem['data'], projectId: 'project-1',
      retryCount: 0, createdAt: Date.now() - 25 * 60 * 60 * 1000,
      sourceUserId: OWNER, operationId: OLD_OPERATION,
    };
    writeLocalMirror([expiredItem]);
    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      loadFromStorage: async () => undefined,
    });
    const archive = vi.spyOn(
      harness.service as unknown as { persistTerminalRetryEvidence(item: RetryQueueItem, reason: string): Promise<boolean> },
      'persistTerminalRetryEvidence',
    ).mockReturnValue(new Promise<boolean>(() => undefined));
    vi.spyOn(harness.service as unknown as { saveToIdb(db: IDBDatabase): Promise<boolean> }, 'saveToIdb')
      .mockResolvedValue(false);
    const freshProject = createProject('ordinary-fresh-blackbox-project');
    const freshItem: RetryQueueItem = {
      id: 'ordinary-fresh-blackbox-item', type: 'project', operation: 'upsert',
      data: freshProject as RetryQueueItem['data'], projectId: freshProject.id,
      retryCount: 0, createdAt: Date.now(), sourceUserId: OWNER, operationId: CURRENT_OPERATION,
    };
    setMemoryQueue(harness.service, [freshItem]);

    await expect(harness.service.persistNow()).resolves.toBe(true);

    expect(archive).not.toHaveBeenCalled();
    expect(readLocalMirror().items).toEqual(expect.arrayContaining([expiredItem, freshItem]));
  });
  it('accepts a legitimate no-IDB refresh when the mirror equals the observed preimage', async () => {
    const task = createTask('no-idb-refresh');
    const oldItem = createItem(task.id, OLD_OPERATION, '2020-01-01T00:00:00.000Z', 'no-idb-refresh-item');
    oldItem.createdAt = Date.now();
    writeLocalMirror([oldItem]);
    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: async () => null,
      useRealLoadFromStorage: true,
    });
    await vi.waitFor(() => expect(harness!.service.getItems()).toHaveLength(1));
    const currentItem = createItem(task.id, CURRENT_OPERATION, new Date().toISOString(), 'no-idb-refresh-item');
    setMemoryQueue(harness.service, [currentItem]);

    await expect(harness.service.persistNow()).resolves.toBe(true);
    expect(readLocalMirror().items[0]?.operationId).toBe(CURRENT_OPERATION);
  });

  it('rejects a no-IDB refresh when the mirror drifted away from the observed preimage', async () => {
    const task = createTask('no-idb-drift');
    const oldItem = createItem(task.id, OLD_OPERATION, '2020-01-01T00:00:00.000Z', 'no-idb-drift-item');
    oldItem.createdAt = Date.now();
    writeLocalMirror([oldItem]);
    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: async () => null,
      useRealLoadFromStorage: true,
    });
    await vi.waitFor(() => expect(harness!.service.getItems()).toHaveLength(1));
    const driftedItem = createItem(task.id, '33333333-3333-4333-8333-333333333333', '2026-12-15T00:00:00.000Z', 'no-idb-drift-item');
    writeLocalMirror([driftedItem]);
    const currentItem = createItem(task.id, CURRENT_OPERATION, new Date().toISOString(), 'no-idb-drift-item');
    setMemoryQueue(harness.service, [currentItem]);

    await expect(harness.service.persistNow()).resolves.toBe(false);
    expect(readLocalMirror().items[0]?.operationId).toBe('33333333-3333-4333-8333-333333333333');
  });
  it('fails closed on same-operation payload drift in the localStorage-only world', async () => {
    const task = createTask('no-idb-same-op-drift');
    const oldItem = createItem(task.id, OLD_OPERATION, new Date().toISOString(), 'no-idb-same-op-queue');
    writeLocalMirror([oldItem]);
    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: async () => null,
      useRealLoadFromStorage: true,
    });
    await vi.waitFor(() => expect(harness!.service.getItems()).toHaveLength(1));
    const driftedItem = createItem(task.id, OLD_OPERATION, new Date().toISOString(), 'no-idb-same-op-queue');
    driftedItem.data = { ...driftedItem.data, content: 'divergent payload' } as RetryQueueItem['data'];
    setMemoryQueue(harness.service, [driftedItem]);

    await expect(harness.service.persistNow()).resolves.toBe(false);
    expect(harness.loggerCategory.warn).toHaveBeenCalledWith(
      'RetryQueue localStorage merge detected a concurrent queue identity; keeping original evidence',
      expect.objectContaining({ code: 'retry-queue-storage-identity-conflict' }),
    );
    expect(readLocalMirror().items[0]).toEqual(oldItem);
  });

  it('does not reuse a mirror preimage observed before a later IDB load', async () => {
    const task = createTask('stale-preimage');
    const oldItem = createItem(task.id, OLD_OPERATION, new Date().toISOString(), 'stale-preimage-queue');
    writeLocalMirror([oldItem]);
    let dbAvailable = false;
    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: async () => (dbAvailable ? openRetryQueueDb() : null),
      useRealLoadFromStorage: true,
    });
    await vi.waitFor(() => expect(harness!.service.getItems()).toHaveLength(1));

    dbAvailable = true;
    await (harness.service as unknown as { loadFromStorage(): Promise<void> }).loadFromStorage();
    expect(harness.service.getItems()).toHaveLength(0);
    writeLocalMirror([oldItem]);
    setMemoryQueue(harness.service, [createItem(task.id, CURRENT_OPERATION, new Date().toISOString(), 'stale-preimage-queue')]);
    vi.spyOn(harness.service as unknown as { saveToIdb(db: IDBDatabase): Promise<boolean> }, 'saveToIdb')
      .mockResolvedValue(false);

    await expect(harness.service.persistNow()).resolves.toBe(false);
    expect(readLocalMirror().items[0]?.operationId).toBe(OLD_OPERATION);
  });

  it('rejects a stored row whose payload drifted while keeping the observed operation id', async () => {
    const task = createTask('stored-payload-drift');
    const oldItem = createItem(task.id, OLD_OPERATION, new Date().toISOString(), 'stored-payload-drift-queue');
    writeLocalMirror([oldItem]);
    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: async () => null,
      useRealLoadFromStorage: true,
    });
    await vi.waitFor(() => expect(harness!.service.getItems()).toHaveLength(1));
    const mutatedMirrorItem = createItem(task.id, OLD_OPERATION, new Date().toISOString(), 'stored-payload-drift-queue');
    mutatedMirrorItem.data = { ...mutatedMirrorItem.data, content: 'externally mutated payload' } as RetryQueueItem['data'];
    writeLocalMirror([mutatedMirrorItem]);
    setMemoryQueue(harness.service, [createItem(task.id, CURRENT_OPERATION, new Date().toISOString(), 'stored-payload-drift-queue')]);

    await expect(harness.service.persistNow()).resolves.toBe(false);
    expect(readLocalMirror().items[0]?.data).toEqual(expect.objectContaining({ content: 'externally mutated payload' }));
  });
  it('does not treat same queue id alone as proof when this writer has no expected predecessor', async () => {
    const task = createTask('same-id-without-predecessor');
    const oldItem = createItem(task.id, OLD_OPERATION, '2026-12-14T00:00:00.000Z', 'same-queue-id');
    const currentItem = createItem(task.id, CURRENT_OPERATION, '2020-01-01T00:00:00.000Z', 'same-queue-id');
    await seedRetryQueueDb([oldItem]);
    writeLocalMirror([oldItem]);

    harness = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: openRetryQueueDb,
      loadFromStorage: async () => undefined,
    });
    setMemoryQueue(harness.service, [currentItem]);

    await expect(harness.service.persistNow()).rejects.toThrow(/storage identity conflict/);
    expect((await readRetryQueueDb())[0]?.operationId).toBe(OLD_OPERATION);
    expect(harness.service.getItems()).toEqual([
      expect.objectContaining({ id: currentItem.id, operationId: CURRENT_OPERATION }),
    ]);
  });

  it('treats the same queue id as an explicit refresh and never lets an older data timestamp win', async () => {
    const task = createTask('same-queue-refresh');
    const oldItem = createItem(task.id, OLD_OPERATION, '2026-12-14T00:00:00.000Z', 'same-queue-id');
    const currentItem = createItem(task.id, CURRENT_OPERATION, '2020-01-01T00:00:00.000Z', 'same-queue-id');
    await seedRetryQueueDb([oldItem]);
    writeLocalMirror([oldItem]);

    harness = await createLoadedHarness(1);
    setMemoryQueue(harness.service, [currentItem]);

    await expect(harness.service.persistNow()).resolves.toBe(true);

    const idbItems = await readRetryQueueDb();
    const localMirror = readLocalMirror();
    expect(idbItems).toHaveLength(1);
    expect(idbItems[0]?.id).toBe(currentItem.id);
    expect(idbItems[0]?.operationId).toBe(currentItem.operationId);
    expect(localMirror.items).toHaveLength(1);
    expect(localMirror.items[0]?.id).toBe(currentItem.id);
    expect(localMirror.items[0]?.operationId).toBe(currentItem.operationId);

    const localState = await createReader().readLocalState(OWNER, new Set([PROJECT_ID]));
    expect(localState.retryQueue).toEqual([
      expect.objectContaining({ id: currentItem.id, operationId: currentItem.operationId }),
    ]);
  });

  it('fails closed when same operation identity has a different payload', async () => {
    const task = createTask('same-op-payload');
    const oldItem = createItem(task.id, OLD_OPERATION, '2026-12-14T00:00:00.000Z', 'same-op-queue');
    const currentItem = createItem(task.id, OLD_OPERATION, '2026-12-14T00:00:00.000Z', 'same-op-queue');
    currentItem.data = { ...currentItem.data, content: 'divergent payload' } as RetryQueueItem['data'];
    await seedRetryQueueDb([oldItem]);
    writeLocalMirror([oldItem]);

    harness = await createLoadedHarness(1);
    setMemoryQueue(harness.service, [currentItem]);

    await expect(harness.service.persistNow()).rejects.toThrow(/storage identity conflict/);
    expect((await readRetryQueueDb())[0]).toEqual(oldItem);
    expect(readLocalMirror().items[0]).toEqual(oldItem);
    expect(harness.service.getItems()).toEqual([
      expect.objectContaining({ operationId: OLD_OPERATION, data: expect.objectContaining({ content: 'divergent payload' }) }),
    ]);
  });

  it('allows safe retry metadata changes for the same operation identity', async () => {
    const task = createTask('same-op-retry-metadata');
    const oldItem = createItem(task.id, OLD_OPERATION, '2026-12-14T00:00:00.000Z', 'same-op-retry-queue');
    const currentItem = {
      ...oldItem,
      retryCount: 2,
      lastFailure: { errorType: 'network', message: 'retry-safe', recordedAt: 2 },
    };
    await seedRetryQueueDb([oldItem]);
    writeLocalMirror([oldItem]);

    harness = await createLoadedHarness(1);
    setMemoryQueue(harness.service, [currentItem]);

    await expect(harness.service.persistNow()).resolves.toBe(true);
    expect((await readRetryQueueDb())[0]).toEqual(expect.objectContaining({ retryCount: 2 }));
    expect(readLocalMirror().items[0]).toEqual(expect.objectContaining({ retryCount: 2 }));
  });

  it('does not refresh LS from a predecessor set with missing keys', async () => {
    const firstTask = createTask('mirror-first');
    const secondTask = createTask('mirror-second');
    const first = createItem(firstTask.id, OLD_OPERATION, '2026-12-14T00:00:00.000Z', 'mirror-first-queue');
    const second = createItem(secondTask.id, CURRENT_OPERATION, '2026-12-14T00:00:00.000Z', 'mirror-second-queue');
    await seedRetryQueueDb([first, second]);
    writeLocalMirror([first]);

    harness = await createLoadedHarness(2);
    setMemoryQueue(harness.service, [first]);

    await expect(harness.service.persistNow()).resolves.toBe(true);
    const localMirror = readLocalMirror();
    expect(localMirror.items).toHaveLength(1);
    expect(localMirror.items[0]?.id).toBe(first.id);
  });

  it('marks a beforeunload localStorage write as an unresolved fallback proof', async () => {
    harness = await createLoadedHarness(0);
    const task = createTask('sync-proof-entity');
    expect(harness.service.add('task', 'upsert', task, PROJECT_ID)).toBe(true);

    const storage = harness.service as unknown as { saveToStorageSync(): void };
    storage.saveToStorageSync();

    const localMirror = readLocalMirror();
    expect(localMirror.items).toHaveLength(1);
    expect(localMirror.idbFallbackProof).toMatchObject({
      version: 1,
      ownerUserId: OWNER,
      itemCount: 1,
      savedAt: expect.any(Number),
      snapshotDigest: expect.any(String),
      recordedAt: expect.any(Number),
    });
  });

  it('demonstrates that a different operation can be dropped by the existing entity winner', () => {
    const task = createTask('winner-entity');
    const oldItem = createItem(task.id, 'old-operation', '2026-12-14T00:00:00.000Z', 'old-winner');
    const currentItem = createItem(task.id, 'current-operation', '2020-01-01T00:00:00.000Z', 'current-winner');
    const winner = selectRetryQueueEntityWinner(oldItem, currentItem);

    expect(winner.operationId).toBe(oldItem.operationId);
    expect(winner.operationId).not.toBe(currentItem.operationId);
  });
});
