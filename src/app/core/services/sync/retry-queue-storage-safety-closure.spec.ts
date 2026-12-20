import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

import type { RetryQueueItem, RetryQueueService } from './retry-queue.service';
import type { RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createRetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createTask } from './retry-queue-test-data.spec-helpers';

const DB_NAME = 'nanoflow-retry-queue';
const STORE_NAME = 'offline_mutation_queue';
const MIRROR_KEY = 'nanoflow.retry-queue';
const LEGACY_REVIEW_KEY = 'nanoflow.retry-queue.legacy-review.test-user';

type ServiceInternals = {
  queue: RetryQueueItem[];
  hiddenQueueItems: RetryQueueItem[];
  loadFromStorage(): Promise<void>;
  persistNow(): Promise<boolean>;
  saveToLocalStorage(): boolean;
  quarantineLegacyRetryItem(item: RetryQueueItem, reason: string): boolean;
  blockQueueItemFromExecution(item: RetryQueueItem): void;
  computeRetryQueueItemDigest(items: unknown[]): string;
};

const activeHarnesses: RetryQueueServiceSpecHarness[] = [];

function makeItem(label: string, data: unknown = createTask(label)): RetryQueueItem {
  const task = data as RetryQueueItem['data'];
  return {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: task,
    sourceUserId: 'test-user',
    projectId: 'project-a',
    retryCount: 0,
    createdAt: Date.now(),
  };
}

function internals(service: RetryQueueService): ServiceInternals {
  return service as unknown as ServiceInternals;
}

function makeHarness(
  useRealLoadFromStorage = false,
  clearLocalStorage = true,
  initDb?: () => Promise<IDBDatabase | null>,
): RetryQueueServiceSpecHarness {
  const harness = createRetryQueueServiceSpecHarness({
    useRealLoadFromStorage,
    clearLocalStorage,
    ...(initDb ? { initDb } : {}),
  });
  activeHarnesses.push(harness);
  return harness;
}

function openRetryDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
        store.createIndex('type', 'type', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function seedRetryDb(items: RetryQueueItem[]): Promise<void> {
  const db = await openRetryDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      for (const item of items) store.put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function readRetryDbItems(): Promise<unknown[]> {
  const db = await openRetryDb();
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).getAll();
      request.onsuccess = () => resolve(request.result as unknown[]);
      request.onerror = () => reject(request.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function loadRealStorage(harness: RetryQueueServiceSpecHarness): Promise<void> {
  harness.initDbSpy.mockResolvedValue(await openRetryDb());
  await internals(harness.service).loadFromStorage();
}

async function loadLocalStorageOnly(harness: RetryQueueServiceSpecHarness): Promise<void> {
  harness.initDbSpy.mockResolvedValue(null);
  await internals(harness.service).loadFromStorage();
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) await harness.teardown();
  await new Promise<void>(resolve => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('RetryQueue storage safety closure', () => {
  it('refuses to overwrite the localStorage mirror when an item cannot survive JSON', () => {
    const harness = makeHarness();
    const task = { ...createTask('map-mirror'), metadata: new Map([['priority', 'high']]) };
    const row = makeItem('map-mirror', task);
    const service = internals(harness.service);
    service.queue = [row];
    localStorage.setItem(MIRROR_KEY, '{"original":"evidence"}');

    const saved = service.saveToLocalStorage();

    expect(saved).toBe(false);
    expect(localStorage.getItem(MIRROR_KEY)).toBe('{"original":"evidence"}');
    expect(service.queue).toContain(row);
  });

  it('refuses to write an unprovable row into quarantine and leaves existing bytes untouched', () => {
    const harness = makeHarness();
    const service = internals(harness.service);
    const existing = JSON.stringify([{
      item: makeItem('existing-fresh'),
      reason: 'legacy',
      quarantinedAt: '2026-12-15T00:00:00.000Z',
      ownerUserId: 'test-user',
    }]);
    localStorage.setItem(LEGACY_REVIEW_KEY, existing);
    const row = makeItem('map-quarantine', {
      ...createTask('map-quarantine'),
      metadata: new Map([['priority', 'high']]),
    });

    expect(service.quarantineLegacyRetryItem(row, 'legacy')).toBe(false);
    expect(localStorage.getItem(LEGACY_REVIEW_KEY)).toBe(existing);
    expect(localStorage.getItem(LEGACY_REVIEW_KEY)).not.toContain('map-quarantine');
  });

  it('does not derive equal digests for different payloads JSON would flatten to {}', () => {
    const harness = makeHarness();
    const service = internals(harness.service);
    const left = makeItem('map-digest-left', {
      ...createTask('map-digest-left'),
      metadata: new Map([['priority', 'high']]),
    });
    const right = makeItem('map-digest-right', {
      ...createTask('map-digest-right'),
      metadata: new Map([['priority', 'low']]),
    });

    expect(service.computeRetryQueueItemDigest([left]))
      .not.toBe(service.computeRetryQueueItemDigest([right]));
  });

  it('keeps an unprovable IDB row hidden on load, on restart, and once executable work is processed', async () => {
    const task = { ...createTask('map-idb'), metadata: new Map([['priority', 'high']]) };
    const row = makeItem('map-idb', task);
    await seedRetryDb([row]);

    const first = makeHarness(true);
    await loadRealStorage(first);
    const firstService = internals(first.service);
    expect(firstService.queue.map(item => item.id)).not.toContain(row.id);
    expect(firstService.hiddenQueueItems.map(item => item.id)).toContain(row.id);
    expect(await readRetryDbItems()).toEqual([row]);
    await first.teardown();
    activeHarnesses.splice(activeHarnesses.indexOf(first), 1);

    const restarted = makeHarness(true);
    await loadRealStorage(restarted);
    const restartedService = internals(restarted.service);
    expect(restartedService.queue.map(item => item.id)).not.toContain(row.id);
    expect(restartedService.hiddenQueueItems.map(item => item.id)).toContain(row.id);
    restarted.setOnline(true);
    await restarted.service.processQueue(undefined, true);
    expect(restarted.handler.pushTask).not.toHaveBeenCalled();
    expect(await readRetryDbItems()).toEqual([row]);
  });

  it('preserves an invalid-entity-id IDB row instead of deleting it at startup', async () => {
    const row = makeItem('invalid-id-row', { ...createTask('invalid-id-row'), id: 'not-a-uuid' });
    await seedRetryDb([row]);

    const harness = makeHarness(true);
    await loadRealStorage(harness);
    const service = internals(harness.service);

    expect(service.queue.map(item => item.id)).not.toContain(row.id);
    expect(service.hiddenQueueItems.map(item => item.id)).toContain(row.id);
    expect(await readRetryDbItems()).toEqual([row]);
  });

  it('does not drop a hidden blocked IDB row when a later durable write commits', async () => {
    const blockedRow = makeItem('map-preserve-write', {
      ...createTask('map-preserve-write'),
      metadata: new Map([['priority', 'high']]),
    });
    await seedRetryDb([blockedRow]);
    const harness = makeHarness(true);
    await loadRealStorage(harness);
    const service = internals(harness.service);
    const freshRow = makeItem('fresh-idb-write');

    service.queue = [freshRow];
    await expect(service.persistNow()).resolves.toBe(true);

    const persisted = await readRetryDbItems() as Array<{ id: string; data?: { metadata?: unknown } }>;
    expect(persisted.map(item => item.id)).toEqual(
      expect.arrayContaining([blockedRow.id, freshRow.id]),
    );
    expect(persisted).toHaveLength(2);
    expect(persisted.find(item => item.id === blockedRow.id)?.data?.metadata).toBeInstanceOf(Map);
    expect(service.hiddenQueueItems.map(item => item.id)).toContain(blockedRow.id);
  });

  it('refuses a durable write when the same queue id carries a different unprovable payload', async () => {
    const original = makeItem('map-divergent-idb', {
      ...createTask('map-divergent-idb'),
      metadata: new Map([['priority', 'high']]),
    });
    await seedRetryDb([original]);
    const harness = makeHarness(true);
    await loadRealStorage(harness);
    const service = internals(harness.service);
    const different: RetryQueueItem = {
      ...original,
      data: {
        ...createTask('map-divergent-idb'),
        metadata: new Map([['priority', 'low']]),
      } as unknown as RetryQueueItem['data'],
    };
    service.queue = [different];

    await expect(service.persistNow()).resolves.toBe(false);

    const persisted = await readRetryDbItems() as Array<{ data?: { metadata?: Map<string, string> } }>;
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.data?.metadata?.get('priority')).toBe('high');
  });

  it('blocks colliding queue-id rows from execution when projected into memory', async () => {
    const first = makeItem('queue-collision-a');
    const second: RetryQueueItem = {
      ...first,
      operationId: crypto.randomUUID(),
      data: createTask('queue-collision-b'),
    };
    const harness = makeHarness();
    const service = internals(harness.service);
    (service as unknown as { applyLoadedItems(items: RetryQueueItem[]): void })
      .applyLoadedItems([first, second]);

    expect(service.queue).toEqual([]);
    expect(service.hiddenQueueItems.map(item => item.id)).toEqual([first.id, first.id]);
    harness.setOnline(true);
    await harness.service.processQueue(undefined, true);
    expect(harness.handler.pushTask).not.toHaveBeenCalled();
  });

  it('routes a newly enqueued unprovable payload into the non-executable view', async () => {
    const harness = makeHarness();
    const task = {
      ...createTask('map-new-enqueue'),
      metadata: new Map([['priority', 'high']]),
    } as unknown as RetryQueueItem['data'];
    const accepted = harness.service.add('task', 'upsert', task, 'project-a', 'test-user');
    const service = internals(harness.service);

    expect(accepted).toBe(true);
    expect(service.queue).toEqual([]);
    expect(service.hiddenQueueItems).toHaveLength(1);
    harness.setOnline(true);
    await harness.service.processQueue(undefined, true);
    expect(harness.handler.pushTask).not.toHaveBeenCalled();
  });

  it('excludes blocked rows from durable project cleanup and still completes for normal rows', async () => {
    const blockedRow = makeItem('durable-blocked-project-row', {
      ...createTask('durable-blocked-project-row'),
      metadata: new Map([['priority', 'high']]),
    });
    const normalRow = makeItem('durable-normal-project-row');
    await seedRetryDb([blockedRow, normalRow]);
    const harness = makeHarness(true);
    await loadRealStorage(harness);

    await expect(harness.service.removeByProjectIdDurablyForOwner(
      'project-a',
      'test-user',
    )).resolves.toBe(true);

    const persisted = await readRetryDbItems() as Array<{ id: string; data?: { metadata?: Map<string, string> } }>;
    expect(persisted.map(item => item.id)).toEqual([blockedRow.id]);
    expect(persisted[0]?.data?.metadata?.get('priority')).toBe('high');
  });

  it('quarantines and reads back an invalid-id remove-terminal row before removal', async () => {
    const harness = makeHarness();
    const service = internals(harness.service);
    const invalid = makeItem('preflight-invalid-id', {
      ...createTask('preflight-invalid-id'),
      id: 'not-a-uuid',
    });
    service.queue = [invalid];
    harness.setOnline(true);

    const result = await harness.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });

    expect(harness.handler.pushTask).not.toHaveBeenCalled();
    expect(service.queue).toEqual([]);
    expect(result.completed).toBe(true);
    expect(localStorage.getItem(LEGACY_REVIEW_KEY)).toContain(invalid.id);
  });

  it('keeps an unprovable remove-terminal row blocked when quarantine readback is impossible', async () => {
    const harness = makeHarness();
    const service = internals(harness.service);
    const task = {
      ...createTask('preflight-map-unprovable'),
      metadata: new Map([['priority', 'high']]),
    } as unknown as RetryQueueItem['data'];
    delete (task as unknown as Record<string, unknown>)['updatedAt'];
    const unprovable = makeItem('preflight-map-unprovable', task);
    service.queue = [unprovable];
    harness.setOnline(true);

    const result = await harness.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });

    expect(harness.handler.pushTask).not.toHaveBeenCalled();
    expect(service.queue.map(item => item.id)).not.toContain(unprovable.id);
    expect(service.hiddenQueueItems.map(item => item.id)).toContain(unprovable.id);
    expect(result.completed).toBe(false);
    expect(localStorage.getItem(LEGACY_REVIEW_KEY)).toBeNull();
  });

  it('keeps blocked evidence when automatic expiration cleanup or project cleanup runs', () => {
    const harness = makeHarness();
    const service = internals(harness.service);
    const expired = makeItem('blocked-expired');
    expired.createdAt = Date.now() - (24 * 60 * 60 * 1000) - 1;
    service.hiddenQueueItems = [expired];
    service.blockQueueItemFromExecution(expired);

    expect(harness.service.cleanExpired()).toBe(0);
    expect(service.hiddenQueueItems.map(item => item.id)).toContain(expired.id);

    expect(harness.service.removeByProjectId('project-a')).toBe(0);
    expect(service.hiddenQueueItems.map(item => item.id)).toContain(expired.id);
  });

  it('counts hidden blocked rows in hard capacity and rejects new work without evicting them', () => {
    const harness = makeHarness();
    const service = internals(harness.service) as ServiceInternals & {
      maxQueueSize: number;
      MAX_QUEUE_OVERFLOW_FACTOR: number;
    };
    const blocked = makeItem('blocked-capacity');
    service.hiddenQueueItems = [blocked];
    service.blockQueueItemFromExecution(blocked);
    service.maxQueueSize = 1;
    service.MAX_QUEUE_OVERFLOW_FACTOR = 1;

    const accepted = harness.service.add(
      'task', 'upsert', createTask('overflow-rejected'), 'project-a', 'test-user',
    );

    expect(accepted).toBe(false);
    expect(service.hiddenQueueItems.map(item => item.id)).toContain(blocked.id);
    expect(service.queue).toEqual([]);
  });

  it('does not remove a blocked row sharing a queue id with a normal cleanup target', () => {
    const harness = makeHarness();
    const service = internals(harness.service);
    const blocked = makeItem('shared-blocked-id');
    const normal: RetryQueueItem = {
      ...blocked,
      operationId: crypto.randomUUID(),
      data: { ...createTask('shared-blocked-id'), content: 'normal row' },
    };
    service.hiddenQueueItems = [blocked];
    service.queue = [normal];
    service.blockQueueItemFromExecution(blocked);

    harness.service.removeByEntityId(blocked.data.id);

    const remaining = [...service.queue, ...service.hiddenQueueItems]
      .filter(item => item.id === blocked.id);
    expect(remaining).toHaveLength(2);
    expect(service.hiddenQueueItems.map(item => item.id)).toContain(blocked.id);
  });

  it('removes only the captured owner row by reference when another owner reuses its queue id', () => {
    const harness = makeHarness();
    const service = internals(harness.service);
    const ownerRow = makeItem('owner-shared-queue-id');
    const foreignRow: RetryQueueItem = {
      ...ownerRow,
      operationId: crypto.randomUUID(),
      sourceUserId: 'other-user',
      data: createTask('other-owner-shared-queue-id'),
    };
    service.queue = [ownerRow];
    service.hiddenQueueItems = [foreignRow];
    localStorage.setItem(MIRROR_KEY, JSON.stringify({
      version: 1,
      items: [ownerRow, foreignRow],
      savedAt: 1,
    }));

    const removed = harness.service.removeByEntities('task', [ownerRow.data.id]);
    const mirrorSaved = service.saveToLocalStorage();

    expect(removed).toEqual([ownerRow.data.id]);
    expect(service.queue).toEqual([]);
    expect(service.hiddenQueueItems.map(item => item.id)).toEqual([foreignRow.id]);
    expect(mirrorSaved).toBe(true);
    const persisted = JSON.parse(localStorage.getItem(MIRROR_KEY) ?? '{}') as {
      items?: RetryQueueItem[];
    };
    expect(persisted.items?.map(item => item.sourceUserId)).toEqual(['other-user']);
  });

  it('keeps blocked hidden rows visible to the owner export snapshot', async () => {
    const harness = makeHarness(true);
    await loadRealStorage(harness);
    const service = internals(harness.service);
    const blocked = makeItem('blocked-export');
    service.hiddenQueueItems = [blocked];
    service.blockQueueItemFromExecution(blocked);

    const snapshot = harness.service.getOwnerItemsSnapshot('test-user');

    expect(snapshot.status).toBe('ready');
    if (snapshot.status === 'ready') {
      expect(snapshot.items.map(item => item.id)).toContain(blocked.id);
    }
  });

  it('clear 移除当前 owner 的 localStorage 可见与 hidden 项，保留同 queue id 的其它 owner 与 blocked evidence，并在 reopen 后不复活', async () => {
    const sharedQueueId = crypto.randomUUID();
    const hiddenQueueId = crypto.randomUUID();
    const visible = { ...makeItem('clear-ls-visible'), id: sharedQueueId };
    const hiddenCurrent = { ...makeItem('clear-ls-hidden-current'), id: hiddenQueueId };
    const foreign = {
      ...makeItem('clear-ls-foreign', createTask('clear-ls-foreign')),
      id: sharedQueueId,
      sourceUserId: 'other-user',
      projectId: 'project-other-owner',
    };
    const blocked = makeItem('clear-ls-blocked', {
      ...createTask('clear-ls-blocked'),
      id: 'not-a-uuid',
    });

    const first = makeHarness(true, false);
    await loadLocalStorageOnly(first);
    const firstService = internals(first.service);
    // Populate both live views after load so the current-owner row is not marked
    // blocked by the load-time same-queue-id collision projection; clear itself
    // must still remove it by owner-scoped reference without touching foreign rows.
    firstService.queue = [visible, hiddenCurrent];
    firstService.hiddenQueueItems = [foreign, blocked];
    localStorage.setItem(MIRROR_KEY, JSON.stringify({
      version: 1,
      items: [visible, hiddenCurrent, foreign, blocked],
      savedAt: 1,
    }));

    await first.service.clear();

    expect(firstService.queue).toEqual([]);
    expect(firstService.hiddenQueueItems.map(item => item.id).sort())
      .toEqual([foreign.id, blocked.id].sort());
    const mirrorAfterClear = JSON.parse(localStorage.getItem(MIRROR_KEY) ?? '{}') as {
      items?: RetryQueueItem[];
    };
    const mirrorItems = mirrorAfterClear.items ?? [];
    expect(mirrorItems.map(item => item.operationId)).not.toContain(visible.operationId);
    expect(mirrorItems.map(item => item.operationId)).not.toContain(hiddenCurrent.operationId);
    expect(mirrorItems).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: sharedQueueId,
        operationId: foreign.operationId,
        sourceUserId: 'other-user',
        data: expect.objectContaining({ id: foreign.data.id }),
      }),
      expect.objectContaining({
        id: blocked.id,
        operationId: blocked.operationId,
        sourceUserId: 'test-user',
        data: expect.objectContaining({ id: 'not-a-uuid' }),
      }),
    ]));
    expect(mirrorItems.filter(item => item.id === sharedQueueId)).toHaveLength(1);

    await first.teardown();
    activeHarnesses.splice(activeHarnesses.indexOf(first), 1);
    const reopened = makeHarness(true, false);
    await loadLocalStorageOnly(reopened);
    const reopenedService = internals(reopened.service);
    expect(reopenedService.queue).toEqual([]);
    expect(reopenedService.hiddenQueueItems.map(item => item.id).sort())
      .toEqual([foreign.id, blocked.id].sort());

    reopened.authServiceMock.currentUserId.mockReturnValue('other-user');
    await reopened.service.reloadFromStorageForCurrentOwner();
    expect(reopened.service.getItems().map(item => item.id)).toEqual([foreign.id]);
  });

  it('clear 写入后回读 IDB，移除当前 owner 可执行项并在 reopen 后保留其它 owner 与 blocked raw evidence', async () => {
    const current = makeItem('clear-idb-current');
    const foreign = {
      ...makeItem('clear-idb-foreign'),
      sourceUserId: 'other-user',
      projectId: 'project-other-idb-owner',
    };
    const blockedRawTask = {
      ...createTask('clear-idb-blocked-raw'),
      metadata: new Map([['priority', 'high']]),
    };
    const blockedRaw = makeItem('clear-idb-blocked-raw', blockedRawTask);
    await seedRetryDb([current, foreign, blockedRaw]);

    const first = makeHarness(true);
    await loadRealStorage(first);
    const firstService = internals(first.service);
    expect(firstService.queue.map(item => item.id)).toContain(current.id);
    expect(firstService.hiddenQueueItems.map(item => item.id))
      .toEqual(expect.arrayContaining([foreign.id, blockedRaw.id]));

    await first.service.clear();

    expect(firstService.queue).toEqual([]);
    expect(firstService.hiddenQueueItems.map(item => item.id).sort())
      .toEqual([foreign.id, blockedRaw.id].sort());
    const persisted = await readRetryDbItems() as Array<{
      id: string;
      sourceUserId?: string;
      data?: { id?: string; metadata?: Map<string, unknown> };
    }>;
    expect(persisted).toHaveLength(2);
    expect(persisted.map(item => item.id).sort()).toEqual([foreign.id, blockedRaw.id].sort());
    expect(persisted.find(item => item.id === blockedRaw.id)?.data?.metadata).toBeInstanceOf(Map);
    expect(persisted.find(item => item.id === blockedRaw.id)?.data?.metadata?.get('priority')).toBe('high');

    await first.teardown();
    activeHarnesses.splice(activeHarnesses.indexOf(first), 1);
    const reopened = makeHarness(true);
    await loadRealStorage(reopened);
    const reopenedService = internals(reopened.service);
    expect(reopenedService.queue).toEqual([]);
    expect(reopenedService.hiddenQueueItems.map(item => item.id).sort())
      .toEqual([foreign.id, blockedRaw.id].sort());
    const reopenedBlocked = reopenedService.hiddenQueueItems.find(item => item.id === blockedRaw.id);
    const reopenedBlockedData = reopenedBlocked?.data as { metadata?: Map<string, unknown> } | undefined;
    expect(reopenedBlockedData?.metadata).toBeInstanceOf(Map);
    expect(reopenedBlockedData?.metadata?.get('priority')).toBe('high');
  });

  it('clear 与构造器首次加载交叠时等待加载与持久化完成，重启后 durable 行不复活', async () => {
    const row = makeItem('clear-overlaps-constructor-load');
    await seedRetryDb([row]);
    let initStarted = false;
    let releaseInit!: () => void;
    const initGate = new Promise<void>(resolve => { releaseInit = resolve; });
    const first = makeHarness(true, false, async () => {
      initStarted = true;
      await initGate;
      return openRetryDb();
    });

    expect(initStarted).toBe(true);
    let clearSettled = false;
    const clearPromise = first.service.clear().finally(() => { clearSettled = true; });
    await Promise.resolve();
    await Promise.resolve();
    const pendingBeforeInitRelease = clearSettled;
    expect(await readRetryDbItems()).toHaveLength(1);

    releaseInit();
    expect(pendingBeforeInitRelease).toBe(false);
    await clearPromise;
    expect(clearSettled).toBe(true);
    expect(internals(first.service).queue).toEqual([]);
    expect(await readRetryDbItems()).toEqual([]);

    await first.teardown();
    activeHarnesses.splice(activeHarnesses.indexOf(first), 1);
    const reopened = makeHarness(true, false, async () => openRetryDb());
    await reopened.storageInitializationPromise;
    expect(internals(reopened.service).queue).toEqual([]);
    expect(internals(reopened.service).hiddenQueueItems).toEqual([]);
    expect(await readRetryDbItems()).toEqual([]);
  });

  it('交叠 clear 共享初始化并等待前一次持久化提交后再返回', async () => {
    const row = makeItem('clear-overlaps-clear');
    await seedRetryDb([row]);
    const harness = makeHarness(true, false, async () => openRetryDb());
    await harness.storageInitializationPromise;
    const service = internals(harness.service) as ServiceInternals & {
      saveToIdb: (
        db: IDBDatabase,
        capture?: { persistedDigest?: string; committedItems?: RetryQueueItem[] },
      ) => Promise<boolean>;
    };
    let signalSaveStarted!: () => void;
    const saveStarted = new Promise<void>(resolve => { signalSaveStarted = resolve; });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
    const originalSaveToIdb = service.saveToIdb.bind(service);
    const saveToIdbSpy = vi.spyOn(service, 'saveToIdb').mockImplementation(async (db, capture) => {
      signalSaveStarted();
      await saveGate;
      return originalSaveToIdb(db, capture);
    });

    const firstClear = harness.service.clear();
    await saveStarted;
    let secondSettled = false;
    const secondClear = harness.service.clear().finally(() => { secondSettled = true; });
    await Promise.resolve();
    await Promise.resolve();
    const secondSettledBeforeRelease = secondSettled;
    let persistedBeforeRelease: unknown[] = [];
    try {
      persistedBeforeRelease = await readRetryDbItems();
    } finally {
      releaseSave();
    }

    expect(secondSettledBeforeRelease).toBe(false);
    expect(persistedBeforeRelease).toHaveLength(1);
    await Promise.all([firstClear, secondClear]);
    expect(secondSettled).toBe(true);
    expect(await readRetryDbItems()).toEqual([]);
    saveToIdbSpy.mockRestore();
  });

  it('clear 等待初始化期间 owner 切换时拒绝且保留所有 owner 的 durable 行', async () => {
    const ownerRow = makeItem('clear-owner-switch-a');
    const nextOwnerRow = {
      ...makeItem('clear-owner-switch-b'),
      sourceUserId: 'other-user',
      projectId: 'project-other-owner',
    };
    await seedRetryDb([ownerRow, nextOwnerRow]);
    let initStarted = false;
    let releaseInit!: () => void;
    const initGate = new Promise<void>(resolve => { releaseInit = resolve; });
    const harness = makeHarness(true, false, async () => {
      initStarted = true;
      await initGate;
      return openRetryDb();
    });

    expect(initStarted).toBe(true);
    const clearOutcome = harness.service.clear().catch((error: unknown) => error);
    harness.authServiceMock.currentUserId.mockReturnValue('other-user');
    releaseInit();

    const caught = await clearOutcome;
    expect(caught).toMatchObject({
      name: 'RetryQueueClearPersistenceError',
      code: 'RETRY_QUEUE_CLEAR_PERSISTENCE_FAILED',
      ownerUserId: 'test-user',
      removedCount: 0,
      reason: 'owner_changed',
    });
    expect(internals(harness.service).queue).toEqual([]);
    const persisted = await readRetryDbItems() as Array<{ id: string }>;
    expect(persisted.map(item => item.id).sort()).toEqual([ownerRow.id, nextOwnerRow.id].sort());

    const nextOwnerCaught = await harness.service.clear().catch((error: unknown) => error);
    expect(nextOwnerCaught).toMatchObject({
      name: 'RetryQueueClearPersistenceError',
      code: 'RETRY_QUEUE_CLEAR_PERSISTENCE_FAILED',
      ownerUserId: 'other-user',
      removedCount: 0,
      reason: 'owner_storage_load_unconfirmed',
    });
    expect((await readRetryDbItems() as Array<{ id: string }>).map(item => item.id).sort())
      .toEqual([ownerRow.id, nextOwnerRow.id].sort());
  });

  it('clear 在构造器首次加载失败时保留说明性 cause、拒绝提交并保留 durable 行', async () => {
    const row = makeItem('clear-initial-load-failed');
    await seedRetryDb([row]);
    const loadError = new Error('constructor init db failed before clear');
    const harness = makeHarness(true, false, async () => { throw loadError; });
    await harness.storageInitializationPromise;

    const caught = await harness.service.clear().catch((error: unknown) => error);
    expect(caught).toMatchObject({
      name: 'RetryQueueClearPersistenceError',
      code: 'RETRY_QUEUE_CLEAR_PERSISTENCE_FAILED',
      ownerUserId: 'test-user',
      removedCount: 0,
      reason: 'initial_storage_load_failed',
    });
    expect((caught as Error & { cause?: unknown }).cause).toBe(loadError);
    expect((await readRetryDbItems() as Array<{ id: string }>).map(item => item.id)).toEqual([row.id]);
  });

  it('clear 在写后回读失败时拒绝、回滚内存状态并清理本次 removal marker', async () => {
    const row = makeItem('clear-stale-readback');
    await seedRetryDb([row]);
    const harness = makeHarness(true);
    await loadRealStorage(harness);
    const service = internals(harness.service) as ServiceInternals & {
      saveToIdb: (
        db: IDBDatabase,
        capture?: { persistedDigest?: string; committedItems?: RetryQueueItem[] },
      ) => Promise<boolean>;
      loadFromIdb: (db: IDBDatabase) => Promise<RetryQueueItem[] | null>;
    };
    const saveToIdbSpy = vi.spyOn(service, 'saveToIdb').mockImplementation(async (_db, capture) => {
      if (capture) {
        capture.committedItems = [];
        capture.persistedDigest = service.computeRetryQueueItemDigest([]);
      }
      return true;
    });
    const loadFromIdbSpy = vi.spyOn(service, 'loadFromIdb').mockResolvedValue([row]);
    try {
      const caught = await harness.service.clear().catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(Error);
      expect(caught).toMatchObject({
        name: 'RetryQueueClearPersistenceError',
        code: 'RETRY_QUEUE_CLEAR_PERSISTENCE_FAILED',
        ownerUserId: 'test-user',
        removedCount: 1,
      });
      expect(service.queue.map(item => item.id)).toContain(row.id);
      expect((service as unknown as { locallyRemovedRetryItemIds: Set<string> })
        .locallyRemovedRetryItemIds.size).toBe(0);
      const persisted = await readRetryDbItems() as Array<{ id?: string }>;
      expect(persisted.map(item => item.id)).toContain(row.id);
    } finally {
      saveToIdbSpy.mockRestore();
      loadFromIdbSpy.mockRestore();
    }
  });

  it('clear 在 persistNow 拒绝时保留原始 cause、回滚内存并拒绝', async () => {
    const row = makeItem('clear-persist-reject');
    const harness = makeHarness(true);
    await harness.storageInitializationPromise;
    const service = internals(harness.service) as ServiceInternals & {
      locallyRemovedRetryItemIds: Set<string>;
    };
    service.queue = [row];
    const originalError = new Error('RetryQueue storage identity conflict');
    const persistNowSpy = vi.spyOn(service, 'persistNow').mockRejectedValueOnce(originalError);
    try {
      const caught = await harness.service.clear().catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(Error);
      expect(caught).toMatchObject({
        name: 'RetryQueueClearPersistenceError',
        code: 'RETRY_QUEUE_CLEAR_PERSISTENCE_FAILED',
        ownerUserId: 'test-user',
        removedCount: 1,
      });
      expect((caught as Error & { cause?: unknown }).cause).toBe(originalError);
      expect(service.queue.map(item => item.id)).toEqual([row.id]);
      expect(service.locallyRemovedRetryItemIds.size).toBe(0);
    } finally {
      persistNowSpy.mockRestore();
    }
  });
});
