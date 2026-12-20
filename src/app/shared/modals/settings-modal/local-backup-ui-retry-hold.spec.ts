import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalBackupUIService } from './local-backup-ui.service';
import { LocalBackupService } from '../../../../services/local-backup.service';
import { ImportService } from '../../../../services/import.service';
import { LoggerService } from '../../../../services/logger.service';
import { AuthService } from '../../../../services/auth.service';
import { AttachmentRestoreHoldService } from '../../../../services/attachment-restore-hold.service';
import { AttachmentRestoreHoldRegistryService } from '../../../../services/attachment-restore-hold-registry.service';
import { ActionQueueService } from '../../../../services/action-queue.service';
import { QueueBackupService } from '../../../../services/queue-backup.service';
import { BackupDataSafetyMetadataRestoreService } from '../../../../services/backup-data-safety-metadata-restore.service';
import { DisasterBackupService } from '../../../../services/disaster-backup.service';
import { LocalBackupUiRestoreTransactionService } from '../../../../services/local-backup-ui-restore-transaction.service';
import { LocalBackupUiRestoreStageService } from '../../../../services/local-backup-ui-restore-stage.service';
import {
  buildRetryQueueDualSourceHoldBundle,
  createRetryQueueDualSourceHoldOwnerFence,
} from '../../../../services/retry-queue-dual-source-hold-bundle';
import {
  readRetryQueueDualSourceHoldRecord,
  restoreRetryQueueDualSourceHoldBundle,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME,
} from '../../../../services/retry-queue-dual-source-hold-store';
import {
  readRetryQueueDualSourceRawSnapshot,
  type RetryQueueDualSourceRawSnapshot,
} from '../../../../services/data-safety-indexeddb-retry-queue-local-state';

const OWNER = 'owner-a';
const SHARED_ID = '11111111-1111-4111-8111-111111111111';
const SHARED_OPERATION_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';

function row(actionQueueSupersessions = true, content = 'synthetic') {
  return {
    id: SHARED_ID,
    operationId: SHARED_OPERATION_ID,
    sourceUserId: OWNER,
    type: 'task',
    operation: 'upsert',
    data: { id: TASK_ID, content, accessToken: 'synthetic-token' },
    retryCount: 0,
    createdAt: 100,
    ...(actionQueueSupersessions
      ? {
          actionQueueSupersessions: Array.from({ length: 5 }, (_, index) => ({
            token: `synthetic-${index}`,
          })),
        }
      : {}),
  };
}

function snapshot(content = 'synthetic'): RetryQueueDualSourceRawSnapshot {
  return {
    schemaVersion: 1,
    indexedDb: { status: 'captured', rows: [row(true, content)] },
    localStorage: {
      status: 'captured',
      rawValue: JSON.stringify({ version: 1, items: [row(false, content)], savedAt: 1 }),
    },
  };
}

function fence(owner = OWNER, authIdentityFence = 'auth-a', epoch = 1) {
  return createRetryQueueDualSourceHoldOwnerFence({
    ownerUserId: owner,
    authIdentityFence,
    epoch,
    verify: () => true,
  });
}

function deferredTransactionRequest(result?: unknown) {
  return {
    result,
    onsuccess: null as (() => void) | null,
    onerror: null as (() => void) | null,
  };
}

async function withAcceleratedHoldTimeout<T>(run: () => Promise<T>): Promise<T> {
  const originalSetTimeout = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (timeout === 10_000 || timeout === 1_000) {
      return originalSetTimeout(() => {
        if (typeof handler === 'function') handler(...args);
      }, 0);
    }
    return originalSetTimeout(handler, timeout, ...args as never[]);
  }) as unknown as typeof setTimeout);
  try {
    return await run();
  } finally {
    vi.stubGlobal('setTimeout', originalSetTimeout);
  }
}

function hangingHoldWriteFactory() {
  const pendingPuts: Array<ReturnType<typeof deferredTransactionRequest>> = [];
  const resolvedRequest = (result?: unknown) => {
    const request = deferredTransactionRequest(result);
    queueMicrotask(() => request.onsuccess?.());
    return request;
  };
  const primaryStore = {
    get: vi.fn(() => resolvedRequest(undefined)),
    index: vi.fn(() => ({ get: vi.fn(() => resolvedRequest(undefined)) })),
    put: vi.fn(() => {
      const request = deferredTransactionRequest('primary');
      pendingPuts.push(request);
      return request;
    }),
  };
  const transaction = {
    oncomplete: null as (() => void) | null,
    onabort: null as (() => void) | null,
    onerror: null as (() => void) | null,
    abort: vi.fn(() => {
      throw new Error('synthetic abort failure');
    }),
    objectStore: vi.fn((name: string) => {
      if (name !== RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME) {
        throw new Error(`unexpected store ${name}`);
      }
      return primaryStore;
    }),
  };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: vi.fn(() => transaction),
    close: vi.fn(),
  };
  const factory = {
    open: vi.fn(() => {
      const request = {
        result: db,
        error: null as Error | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    }),
  };
  return { factory, transaction, pendingPuts };
}

function fileFrom(text: string): File {
  const file = new File([text], 'retry-queue-hold.json', { type: 'application/json' });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => new TextEncoder().encode(text).buffer,
  });
  return file;
}

async function seedLiveQueue(source: RetryQueueDualSourceRawSnapshot): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('nanoflow-retry-queue', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('offline_mutation_queue', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('offline_mutation_queue', 'readwrite');
      tx.objectStore('offline_mutation_queue').put(source.indexedDb.rows![0]);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  localStorage.setItem('nanoflow.retry-queue', source.localStorage.rawValue!);
}

function deferredSnapshotFactory(sourceRow: Record<string, unknown>) {
  let releaseGetAll: (() => void) | null = null;
  let resolveReleaseReady: (() => void) | null = null;
  const releaseReady = new Promise<void>(resolve => {
    resolveReleaseReady = resolve;
  });
  const transaction = {
    oncomplete: null as (() => void) | null,
    onabort: null as (() => void) | null,
    onerror: null as (() => void) | null,
    abort: vi.fn(),
    objectStore: () => store,
  };
  const store = {
    count: () => {
      const result = {
        result: 1,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };
      setTimeout(() => result.onsuccess?.(), 0);
      return result;
    },
    getAll: () => {
      const result = {
        result: undefined as unknown,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };
      releaseGetAll = () => {
        result.result = [sourceRow];
        result.onsuccess?.();
        setTimeout(() => transaction.oncomplete?.(), 0);
      };
      resolveReleaseReady?.();
      return result;
    },
  };
  const factory = {
    databases: async () => [{ name: 'nanoflow-retry-queue' }],
    open: () => {
      const result = {
        result: {
          objectStoreNames: { contains: () => true },
          transaction: () => transaction,
          close: vi.fn(),
        },
        error: null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      setTimeout(() => result.onsuccess?.(), 0);
      return result;
    },
  };
  return {
    factory,
    releaseReady,
    release: () => {
      const release = releaseGetAll;
      releaseGetAll = null;
      release?.();
    },
  };
}
let currentOwner = OWNER;
let currentAuthFence = 'auth-a';
const authIdentityVersion = signal(0);

function configureRetryHoldTestBed(): void {
  TestBed.configureTestingModule({
    providers: [
      LocalBackupUIService,
      { provide: LocalBackupService, useValue: {} },
      { provide: ImportService, useValue: {} },
      {
        provide: LoggerService,
        useValue: {
          error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(),
          category: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
        },
      },
      {
        provide: AuthService,
        useValue: {
          currentUserId: () => {
            authIdentityVersion();
            return currentOwner;
          },
          captureAuthIdentityFence: () => {
            authIdentityVersion();
            return currentAuthFence;
          },
        },
      },
      { provide: AttachmentRestoreHoldService, useValue: {} },
      { provide: AttachmentRestoreHoldRegistryService, useValue: {} },
      { provide: ActionQueueService, useValue: {} },
      { provide: QueueBackupService, useValue: {} },
      { provide: BackupDataSafetyMetadataRestoreService, useValue: {} },
      { provide: DisasterBackupService, useValue: {} },
      { provide: LocalBackupUiRestoreTransactionService, useValue: {} },
      { provide: LocalBackupUiRestoreStageService, useValue: {} },
    ],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('confirm', vi.fn(() => true));
  localStorage.clear();
  currentOwner = OWNER;
  currentAuthFence = 'auth-a';
  authIdentityVersion.set(0);
  TestBed.resetTestingModule();
  configureRetryHoldTestBed();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('LocalBackupUIService RetryQueue dual-source hold', () => {
  it('exports the owner-private bundle and does not mutate live queue sources', async () => {
    const source = snapshot();
    await seedLiveQueue(source);
    const createObjectURL = vi.fn(() => 'blob:hold-export');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const service = TestBed.inject(LocalBackupUIService);

    await service.handleExportRetryQueueHoldBundle();

    expect(service.retryQueueHoldNotice()).toBe('本账号证据包已导出。');
    expect(service.retryQueueHoldStep()).toBe('idle');
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    const after = await readRetryQueueDualSourceRawSnapshot();
    expect(after).toEqual(source);
  });

  it('previews, restores to hold, reports retained first metadata on duplicate, and re-exports', async () => {
    const source = snapshot();
    await seedLiveQueue(source);
    const firstBundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: source,
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    const secondBundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: source,
      clientId: '88888888-8888-4888-8888-888888888888',
      capturedAt: '2026-12-16T08:01:00.000Z',
    });
    const createObjectURL = vi.fn(() => 'blob:hold-reexport');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const service = TestBed.inject(LocalBackupUIService);

    await service.loadRetryQueueHoldPreviewFromFile(fileFrom(JSON.stringify(firstBundle)));
    expect(service.retryQueueHoldStep()).toBe('preview');
    expect(service.retryQueueHoldPreview()).toMatchObject({
      indexedDbItemCount: 1,
      localStorageItemCount: 1,
      sharedQueueIdCount: 1,
      sharedSameOperationIdCount: 1,
      sharedChangedTopLevelKeys: ['actionQueueSupersessions'],
    });
    await service.confirmRetryQueueHoldRestore();
    expect(service.retryQueueHoldStep()).toBe('done');
    expect(service.retryQueueHoldResult()).toContain('未写回待同步队列');

    await service.loadRetryQueueHoldPreviewFromFile(fileFrom(JSON.stringify(secondBundle)));
    await service.confirmRetryQueueHoldRestore();
    expect(service.retryQueueHoldStep()).toBe('done');
    expect(service.retryQueueHoldResult()).toContain('保留首次元数据');

    await service.handleDownloadRetryQueueHoldBundle();
    expect(service.retryQueueHoldResult()).toContain('原件已重新导出');
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    const after = await readRetryQueueDualSourceRawSnapshot();
    expect(after).toEqual(source);
  });

  it('rejects foreign bundles and post-preview identity changes without live queue writes', async () => {
    const source = snapshot();
    await seedLiveQueue(source);
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: source,
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    const service = TestBed.inject(LocalBackupUIService);

    currentOwner = 'owner-b';
    await service.loadRetryQueueHoldPreviewFromFile(fileFrom(JSON.stringify(bundle)));
    expect(service.retryQueueHoldStep()).toBe('error');
    expect(service.retryQueueHoldError()).toContain('其他账号');
    await expect(readRetryQueueDualSourceHoldRecord(bundle.contentDigest, createRetryQueueDualSourceHoldOwnerFence({
      ownerUserId: OWNER,
      authIdentityFence: 'auth-a',
      epoch: 1,
      verify: () => true,
    }))).resolves.toBeNull();

    currentOwner = OWNER;
    currentAuthFence = 'auth-a';
    await service.loadRetryQueueHoldPreviewFromFile(fileFrom(JSON.stringify(bundle)));
    expect(service.retryQueueHoldStep()).toBe('preview');
    currentAuthFence = 'auth-b';
    await service.confirmRetryQueueHoldRestore();
    expect(service.retryQueueHoldStep()).toBe('error');
    expect(service.retryQueueHoldError()).toContain('账号或会话已变化');
    const after = await readRetryQueueDualSourceRawSnapshot();
    expect(after).toEqual(source);
  });

  it('cancels an in-flight export without downloading or clearing a newer export run', async () => {
    const source = snapshot();
    localStorage.setItem('nanoflow.retry-queue', source.localStorage.rawValue!);
    const createObjectURL = vi.fn(() => 'blob:hold-export');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const service = TestBed.inject(LocalBackupUIService);

    const firstFactory = deferredSnapshotFactory(source.indexedDb.rows![0] as Record<string, unknown>);
    vi.stubGlobal('indexedDB', firstFactory.factory);
    const firstExport = service.handleExportRetryQueueHoldBundle();
    await firstFactory.releaseReady;
    expect(service.isExportingRetryQueueHold()).toBe(true);

    service.cancelRetryQueueHold();
    expect(service.isExportingRetryQueueHold()).toBe(false);
    expect(service.isRetryQueueHoldBusy()).toBe(false);
    expect(service.retryQueueHoldStep()).toBe('idle');

    const secondFactory = deferredSnapshotFactory(source.indexedDb.rows![0] as Record<string, unknown>);
    vi.stubGlobal('indexedDB', secondFactory.factory);
    const secondExport = service.handleExportRetryQueueHoldBundle();
    await secondFactory.releaseReady;
    expect(service.isExportingRetryQueueHold()).toBe(true);

    firstFactory.release();
    await firstExport;
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(service.isExportingRetryQueueHold()).toBe(true);
    expect(service.retryQueueHoldNotice()).toBe('');

    secondFactory.release();
    await secondExport;
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    expect(service.isExportingRetryQueueHold()).toBe(false);
    expect(service.retryQueueHoldNotice()).toBe('本账号证据包已导出。');
  });

  it('clears loading when the auth fence changes during preview file read', async () => {
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: snapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    let resolveBytes: ((buffer: ArrayBuffer) => void) | null = null;
    const file = new File(['placeholder'], 'retry-queue-hold.json', { type: 'application/json' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => new Promise<ArrayBuffer>(resolve => {
        resolveBytes = resolve;
      }),
    });
    const service = TestBed.inject(LocalBackupUIService);
    const pending = service.loadRetryQueueHoldPreviewFromFile(file);
    await vi.waitFor(() => expect(resolveBytes).not.toBeNull());
    expect(service.retryQueueHoldStep()).toBe('loading');
    expect(service.isRetryQueueHoldBusy()).toBe(true);

    currentAuthFence = 'auth-b';
    resolveBytes!(new TextEncoder().encode(JSON.stringify(bundle)).buffer);
    await pending;

    expect(service.retryQueueHoldStep()).toBe('error');
    expect(service.retryQueueHoldError()).toContain('账号或会话已变化');
    expect(service.retryQueueHoldPreview()).toBeNull();
    expect(service.isRetryQueueHoldBusy()).toBe(false);
  });

  it('reloads saved holds after service recreation, revalidates the full record, and exports the selected digest', async () => {
    const source = snapshot();
    await seedLiveQueue(source);
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: source,
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    const firstService = TestBed.inject(LocalBackupUIService);
    await firstService.loadRetryQueueHoldPreviewFromFile(fileFrom(JSON.stringify(bundle)));
    await firstService.confirmRetryQueueHoldRestore();
    expect(firstService.retryQueueHoldStep()).toBe('done');

    TestBed.resetTestingModule();
    configureRetryHoldTestBed();
    const reloadedService = TestBed.inject(LocalBackupUIService);
    const createObjectURL = vi.fn(() => 'blob:saved-hold-export');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    await reloadedService.toggleRetryQueueHoldSavedList();
    const saved = reloadedService.retryQueueHoldSaved();
    expect(saved).toMatchObject({ open: true, loading: false, error: '', notice: '' });
    expect(saved.items).toHaveLength(1);
    expect(saved.items[0]).toBe(bundle.contentDigest);

    await reloadedService.exportSavedRetryQueueHoldRecord(saved.items[0]);
    expect(reloadedService.retryQueueHoldSaved().notice).toContain('已核对并导出原包');
    expect(reloadedService.retryQueueHoldSaved().exportingContentDigest).toBeNull();
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    expect(await readRetryQueueDualSourceRawSnapshot()).toEqual(source);
  });

  it('paginates saved holds and clears stale rows when the auth fence changes during load more', async () => {
    const bundles = [];
    for (let index = 0; index < 41; index += 1) {
      bundles.push(await buildRetryQueueDualSourceHoldBundle({
        ownerUserId: OWNER,
        snapshot: snapshot(`paginated-${index}`),
        clientId: crypto.randomUUID(),
        capturedAt: `2026-12-16T08:${String(index).padStart(2, '0')}:00.000Z`,
      }));
    }
    for (const bundle of bundles) {
      await restoreRetryQueueDualSourceHoldBundle(bundle, fence(OWNER, 'auth-a', 1));
    }

    const service = TestBed.inject(LocalBackupUIService);
    await service.toggleRetryQueueHoldSavedList();
    expect(service.retryQueueHoldSaved().items).toHaveLength(20);
    expect(service.retryQueueHoldSaved().nextCursor).not.toBeNull();

    await service.loadMoreRetryQueueHoldSaved();
    expect(service.retryQueueHoldSaved().items).toHaveLength(40);
    expect(service.retryQueueHoldSaved().nextCursor).not.toBeNull();

    const pendingPage = service.loadMoreRetryQueueHoldSaved();
    currentAuthFence = 'auth-b';
    await pendingPage;

    expect(service.retryQueueHoldSaved()).toMatchObject({
      open: true,
      items: [],
      nextCursor: null,
      loading: false,
      exportingContentDigest: null,
    });
    expect(service.retryQueueHoldSaved().error).toContain('账号或会话已变化');
    expect(service.isRetryQueueHoldBusy()).toBe(false);
  });

  it('isolates saved metadata by owner and refuses exporting a digest from another account', async () => {
    const ownerSource = snapshot();
    const ownerBundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: ownerSource,
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    await restoreRetryQueueDualSourceHoldBundle(ownerBundle, fence(OWNER, 'auth-a', 1));

    currentOwner = 'owner-b';
    currentAuthFence = 'auth-b';
    const service = TestBed.inject(LocalBackupUIService);
    const createObjectURL = vi.fn(() => 'blob:foreign-hold');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    await service.toggleRetryQueueHoldSavedList();
    expect(service.retryQueueHoldSaved().items).toEqual([]);
    await service.exportSavedRetryQueueHoldRecord(ownerBundle.contentDigest);
    expect(service.retryQueueHoldSaved().error).toContain('已保存记录损坏');
    expect(service.retryQueueHoldSaved().exportingContentDigest).toBeNull();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();

    service.closeRetryQueueHoldSavedList();
    currentOwner = OWNER;
    currentAuthFence = 'auth-a';
    await service.toggleRetryQueueHoldSavedList();
    expect(service.retryQueueHoldSaved().items).toEqual([ownerBundle.contentDigest]);

    currentOwner = 'owner-b';
    currentAuthFence = 'auth-b';
    authIdentityVersion.update(value => value + 1);
    expect(service.retryQueueHoldSaved()).toMatchObject({ open: true, items: [] });
    expect(service.retryQueueHoldSaved().error).toContain('账号或会话已变化');

    await service.toggleRetryQueueHoldSavedList();
    expect(service.retryQueueHoldSaved()).toMatchObject({
      open: true,
      items: [],
      loading: false,
      error: '',
    });
  });

  it('rejects a tampered saved payload on selected export and never downloads it', async () => {
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: snapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    await restoreRetryQueueDualSourceHoldBundle(bundle, fence(OWNER, 'auth-a', 1));

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME, RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, 'readwrite');
        const store = tx.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME);
        const get = store.get(bundle.contentDigest);
        get.onsuccess = () => {
          const record = structuredClone(get.result as {
            bundle: { sources: { indexedDb: { rawJson: string } } };
          });
          record.bundle.sources.indexedDb.rawJson = record.bundle.sources.indexedDb.rawJson
            .replace('synthetic', 'tampered');
          store.put(record);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    const service = TestBed.inject(LocalBackupUIService);
    const createObjectURL = vi.fn(() => 'blob:tampered-hold');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    await service.toggleRetryQueueHoldSavedList();
    expect(service.retryQueueHoldSaved().items).toHaveLength(1);
    await service.exportSavedRetryQueueHoldRecord(bundle.contentDigest);

    expect(service.retryQueueHoldSaved().error).toContain('摘要校验失败');
    expect(service.retryQueueHoldSaved().exportingContentDigest).toBeNull();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it('surfaces corrupt owner index keys instead of silently skipping saved holds', async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME, RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(
          RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME,
          { keyPath: 'contentDigest' },
        );
        store.createIndex('ownerUserId', 'ownerUserId', { unique: false });
        store.createIndex('clientId', 'clientId', { unique: false });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, 'readwrite');
        tx.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME).put({
          contentDigest: 'not-a-digest',
          ownerUserId: OWNER,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    const service = TestBed.inject(LocalBackupUIService);
    await service.toggleRetryQueueHoldSavedList();
    expect(service.retryQueueHoldSaved()).toMatchObject({ open: true, loading: false, items: [] });
    expect(service.retryQueueHoldSaved().error).toContain('已保存记录损坏');
    expect(service.isRetryQueueHoldBusy()).toBe(false);
  });

  it('rejects a selected digest when the full record disappeared after listing', async () => {
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: snapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    await restoreRetryQueueDualSourceHoldBundle(bundle, fence(OWNER, 'auth-a', 1));
    const service = TestBed.inject(LocalBackupUIService);
    const createObjectURL = vi.fn(() => 'blob:missing-hold');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    await service.toggleRetryQueueHoldSavedList();
    expect(service.retryQueueHoldSaved().items).toEqual([bundle.contentDigest]);

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_NAME, RETRY_QUEUE_DUAL_SOURCE_HOLD_DB_VERSION);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME, 'readwrite');
        tx.objectStore(RETRY_QUEUE_DUAL_SOURCE_HOLD_STORE_NAME).delete(bundle.contentDigest);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }

    await service.exportSavedRetryQueueHoldRecord(bundle.contentDigest);
    expect(service.retryQueueHoldSaved().error).toContain('已保存记录损坏');
    expect(service.retryQueueHoldSaved().exportingContentDigest).toBeNull();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it('cancels a pending saved-list request without allowing stale rows back into state', async () => {
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: snapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    await restoreRetryQueueDualSourceHoldBundle(bundle, fence(OWNER, 'auth-a', 1));
    const service = TestBed.inject(LocalBackupUIService);

    const pending = service.toggleRetryQueueHoldSavedList();
    service.cancelRetryQueueHold();
    await pending;

    expect(service.retryQueueHoldSaved()).toEqual({
      open: false,
      items: [],
      nextCursor: null,
      loading: false,
      exportingContentDigest: null,
      error: '',
      notice: '',
    });
    expect(service.isRetryQueueHoldBusy()).toBe(false);
  });

  it('reports hold-store-commit-unknown as an unknown write outcome and points to the saved list', async () => {
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: snapshot(),
      clientId: '77777777-7777-4777-8777-777777777777',
      capturedAt: '2026-12-16T08:00:00.000Z',
    });
    const service = TestBed.inject(LocalBackupUIService);
    await service.loadRetryQueueHoldPreviewFromFile(fileFrom(JSON.stringify(bundle)));
    expect(service.retryQueueHoldStep()).toBe('preview');

    const { factory, transaction, pendingPuts } = hangingHoldWriteFactory();
    vi.stubGlobal('indexedDB', factory);
    await withAcceleratedHoldTimeout(() => service.confirmRetryQueueHoldRestore());

    expect(service.retryQueueHoldStep()).toBe('error');
    expect(service.retryQueueHoldError()).toContain('写入结果未知');
    expect(service.retryQueueHoldError()).toContain('已保存列表核对');
    expect(service.isRetryQueueHoldBusy()).toBe(false);
    expect(transaction.abort).toHaveBeenCalledOnce();
    expect(pendingPuts).toHaveLength(1);
    transaction.oncomplete?.();
    for (const request of pendingPuts) request.onsuccess?.();
    expect(service.retryQueueHoldError()).toContain('写入结果未知');
  });
});
