import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readActiveLocalBackupUiRestoreWriters } from '../../../../services/local-backup-ui-restore-writer-quiescence-tracker';
import { RetryQueueItem, RetryQueueService, RetryOperationHandler } from './retry-queue.service';
import {
  registerRetryQueueBlackBoxReplaySpecs,
  type RetryQueueBlackBoxReplaySpecContext,
} from './retry-queue-blackbox-replay.spec-helpers';
import {
  registerRetryQueueBackupRestoreSpecs,
  type RetryQueueBackupRestoreSpecContext,
} from './retry-queue-backup-restore.spec-helpers';
import {
  registerRetryQueueCapacityAndSliceSpecs,
  type RetryQueueCapacityAndSliceSpecContext,
} from './retry-queue-capacity-and-slice.spec-helpers';
import {
  registerRetryQueueDrainFlagSpecs,
  type RetryQueueDrainFlagSpecContext,
} from './retry-queue-drain-flag.spec-helpers';
import {
  registerRetryQueueOwnerIsolationSpecs,
  type RetryQueueOwnerIsolationSpecContext,
} from './retry-queue-owner-isolation.spec-helpers';
import {
  registerRetryQueueOperationIdSpecs,
  type RetryQueueOperationIdSpecContext,
} from './retry-queue-operation-id.spec-helpers';
import {
  registerRetryQueueReplayBehaviorSpecs,
  type RetryQueueReplayBehaviorSpecContext,
} from './retry-queue-replay-behavior.spec-helpers';
import {
  registerRetryQueueServiceLifecycleSpecs,
  type RetryQueueServiceLifecycleSpecContext,
} from './retry-queue-service-lifecycle.spec-helpers';
import {
  registerRetryQueueStorageLifecycleSpecs,
  type RetryQueueStorageLifecycleSpecContext,
} from './retry-queue-storage-lifecycle.spec-helpers';
import {
  createBlackBoxEntry,
  createConnection,
  createProject,
  createTask,
  setVisibilityState,
  stableUUID,
} from './retry-queue-test-data.spec-helpers';
import { asTimeoutHandle, type FakeIdbTransaction } from './retry-queue-indexeddb.spec-helpers';
import {
  createRetryQueueServiceSpecHarness,
  resetRetryQueueServiceSpecEnvironment,
  type RetryQueueServiceSpecHarness,
} from './retry-queue-service.spec-fixture';

describe('RetryQueueService', () => {
  let harness: RetryQueueServiceSpecHarness;
  let service: RetryQueueService;
  let loggerCategory: RetryQueueServiceSpecHarness['loggerCategory'];
  let handler: RetryOperationHandler;
  let authServiceMock: RetryQueueServiceSpecHarness['authServiceMock'];
  let projectStateMock: RetryQueueServiceSpecHarness['projectStateMock'];
  let toastMock: RetryQueueServiceSpecHarness['toastMock'];
  let blackBoxSyncMock: RetryQueueServiceSpecHarness['blackBoxSyncMock'];
  let initDbSpy: RetryQueueServiceSpecHarness['initDbSpy'];
  let loadFromStorageSpy: RetryQueueServiceSpecHarness['loadFromStorageSpy'];
  let saveToStorageSpy: RetryQueueServiceSpecHarness['saveToStorageSpy'];
  let releaseLeaseMock: RetryQueueServiceSpecHarness['releaseLeaseMock'];
  let syncWriterLeaseMock: RetryQueueServiceSpecHarness['syncWriterLeaseMock'];
  let sentryLazyLoaderMock: RetryQueueServiceSpecHarness['sentryLazyLoaderMock'];

  beforeEach(() => {
    harness = createRetryQueueServiceSpecHarness();
    ({
      service,
      loggerCategory,
      handler,
      authServiceMock,
      projectStateMock,
      toastMock,
      blackBoxSyncMock,
      initDbSpy,
      loadFromStorageSpy,
      saveToStorageSpy,
      releaseLeaseMock,
      syncWriterLeaseMock,
      sentryLazyLoaderMock,
    } = harness);
  });

  afterEach(async () => {
    await harness.teardown();
    expect(readActiveLocalBackupUiRestoreWriters('test-user')).toEqual([]);
    resetRetryQueueServiceSpecEnvironment();
  });

  function getCapacityAndSliceSpecContext(): RetryQueueCapacityAndSliceSpecContext {
    return {
      service,
      handler,
      authServiceMock,
      initDbSpy,
      saveToStorageSpy,
      loggerCategory,
      syncWriterLeaseMock,
      sentryLazyLoaderMock,
      toastMock,
      setOnline: harness.setOnline,
      createTask,
      createConnection,
      stableUUID,
      setVisibilityState,
    };
  }

  function getOwnerIsolationSpecContext(): RetryQueueOwnerIsolationSpecContext {
    return {
      service,
      handler,
      authServiceMock,
      projectStateMock,
      blackBoxSyncMock,
      toastMock,
      initDbSpy,
      loadFromStorageSpy,
      saveToStorageSpy,
      setOnline: harness.setOnline,
      createTask,
      createBlackBoxEntry,
      stableUUID,
    };
  }

  function getOperationIdSpecContext(): RetryQueueOperationIdSpecContext {
    return {
      service,
      handler,
      authServiceMock,
      loadFromStorageSpy,
      saveToStorageSpy,
      setOnline: harness.setOnline,
      createTask,
      createProject,
      createConnection,
      createBlackBoxEntry,
      stableUUID,
    };
  }

  function getDrainFlagSpecContext(): RetryQueueDrainFlagSpecContext {
    return {
      service,
      handler,
      toastMock,
      setOnline: harness.setOnline,
      createTask,
      createProject,
    };
  }

  function getBlackBoxReplaySpecContext(): RetryQueueBlackBoxReplaySpecContext {
    return {
      service,
      handler,
      setOnline: harness.setOnline,
      createBlackBoxEntry,
      stableUUID,
    };
  }

  function getBackupRestoreSpecContext(): RetryQueueBackupRestoreSpecContext {
    return {
      service,
      createTask,
    };
  }

  function getReplayBehaviorSpecContext(): RetryQueueReplayBehaviorSpecContext {
    return {
      service,
      handler,
      authServiceMock,
      setOnline: harness.setOnline,
      createTask,
      createProject,
      stableUUID,
      setVisibilityState,
    };
  }

  function getServiceLifecycleSpecContext(): RetryQueueServiceLifecycleSpecContext {
    return {
      service,
      handler,
      loggerCategory,
      initDbSpy,
      loadFromStorageSpy,
      saveToStorageSpy,
      releaseLeaseMock,
      syncWriterLeaseMock,
      destroy: harness.destroy,
      setOnline: harness.setOnline,
      createTask,
    };
  }

  function getStorageLifecycleSpecContext(): RetryQueueStorageLifecycleSpecContext {
    return {
      service,
      loggerCategory,
      loadFromStorageSpy,
      saveToStorageSpy,
    };
  }

  it('setOperationHandler 即使 queue 为空也应主动同步 pendingCount=0 到 SyncState（防止切账号 stale 漂移）', () => {
    // 模拟切账号场景：clearCurrentView 已把 queue 清空，但 SyncState 残留旧 pendingCount。
    // 此时上层 SimpleSyncService 重新 setOperationHandler 必须把 pendingCount 主动归零。
    const freshHandler = {
      pushTask: vi.fn().mockResolvedValue(true),
      deleteTask: vi.fn().mockResolvedValue(true),
      pushProject: vi.fn().mockResolvedValue(true),
      pushConnection: vi.fn().mockResolvedValue(true),
      pushBlackBoxEntry: vi.fn().mockResolvedValue(true),
      isSessionExpired: vi.fn().mockReturnValue(false),
      isOnline: vi.fn(() => false),
      onProcessingStateChange: vi.fn(),
    };

    expect(service.length).toBe(0);

    service.setOperationHandler(freshHandler);

    expect(freshHandler.onProcessingStateChange).toHaveBeenCalledWith(false, 0);
  });

  it('入队时应记录来源用户，避免跨账号重放', () => {
    service.add('task', 'upsert', createTask('t-source-user'), 'p-1');

    expect(service.getItems()[0]?.sourceUserId).toBe('test-user');
  });

  it('getOwnerItemsSnapshot should require a confirmed current-owner load and include every owner queue view', async () => {
    expect(service.getOwnerItemsSnapshot('test-user')).toEqual({ status: 'unknown' });

    loadFromStorageSpy.mockRestore();
    initDbSpy.mockResolvedValue(null);
    await service.reloadFromStorageForCurrentOwner();
    expect(service.getProjectPendingWriteState('p-snapshot', 'test-user')).toBe('clear');

    const ownerTask = createTask('owner-snapshot');
    const ownerOperationId = stableUUID('owner-snapshot-operation');
    await expect(service.addDurably(
      'task', 'upsert', ownerTask, 'p-snapshot', 'test-user', undefined,
      'task_text_update', undefined, ownerOperationId,
    )).resolves.toBe(true);

    const foreignTask = createTask('foreign-snapshot');
    service.add(
      'task', 'upsert', foreignTask, 'p-snapshot', 'other-user', undefined,
      'task_text_update', undefined, stableUUID('foreign-snapshot-operation'),
    );
    const hiddenOwnerTask = createTask('hidden-owner-snapshot');
    (service as unknown as { hiddenQueueItems: RetryQueueItem[] }).hiddenQueueItems.push({
      id: stableUUID('hidden-owner-snapshot-item'),
      type: 'task',
      operation: 'upsert',
      data: hiddenOwnerTask,
      projectId: 'p-snapshot',
      retryCount: 0,
      createdAt: Date.now(),
      sourceUserId: 'test-user',
      operationId: stableUUID('hidden-owner-snapshot-operation'),
      writeIntent: 'task_text_update',
    });
    const legacyTask = createTask('legacy-owner-snapshot');
    (service as unknown as { hiddenQueueItems: RetryQueueItem[] }).hiddenQueueItems.push({
      id: stableUUID('legacy-owner-snapshot-item'),
      type: 'task',
      operation: 'upsert',
      data: legacyTask,
      projectId: 'p-snapshot',
      retryCount: 0,
      createdAt: Date.now(),
      operationId: stableUUID('legacy-owner-snapshot-operation'),
      writeIntent: 'task_text_update',
    });

    const snapshot = service.getOwnerItemsSnapshot('test-user');
    expect(snapshot.status).toBe('ready');
    if (snapshot.status === 'ready') {
      expect(snapshot.items.map(item => item.data.id).sort()).toEqual(
        [ownerTask.id, hiddenOwnerTask.id].sort(),
      );
      expect(snapshot.items).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ id: ownerTask.id }),
        projectId: 'p-snapshot',
        sourceUserId: 'test-user',
        operationId: ownerOperationId,
        writeIntent: 'task_text_update',
      }));
    }
    expect(service.getOwnerItemsSnapshot('other-user')).toEqual({ status: 'unknown' });

    const queueViews = service as unknown as {
      queue: RetryQueueItem[];
      hiddenQueueItems: RetryQueueItem[];
    };
    const visibleOwnerItem = queueViews.queue.find(item => item.data.id === ownerTask.id);
    const hiddenForeignItem = queueViews.hiddenQueueItems.find(item => item.data.id === foreignTask.id);
    expect(visibleOwnerItem).toBeDefined();
    expect(hiddenForeignItem).toBeDefined();
    const hiddenForeignId = hiddenForeignItem?.id;
    if (!visibleOwnerItem || !hiddenForeignItem || !hiddenForeignId) return;
    hiddenForeignItem.id = visibleOwnerItem.id;
    expect(service.getOwnerItemsSnapshot('test-user')).toEqual({ status: 'unknown' });
    hiddenForeignItem.id = hiddenForeignId;

    const duplicateOwnerItem = queueViews.hiddenQueueItems.find(item => item.data.id === hiddenOwnerTask.id);
    expect(duplicateOwnerItem).toBeDefined();
    if (!duplicateOwnerItem) return;
    queueViews.queue.push({
      ...duplicateOwnerItem,
      operationId: stableUUID('duplicate-owner-snapshot-operation'),
    });
    expect(service.getOwnerItemsSnapshot('test-user')).toEqual({ status: 'unknown' });
  });

  it('getOwnerRawEvidenceSnapshot preserves owner duplicates while strict execution snapshots stay fail-closed', async () => {
    const duplicateId = stableUUID('raw-evidence-duplicate-row');
    const ownerTaskA = createTask(crypto.randomUUID());
    const ownerTaskB = createTask(crypto.randomUUID());
    const ownerRowA: RetryQueueItem = {
      id: duplicateId,
      type: 'task',
      operation: 'upsert',
      data: ownerTaskA,
      projectId: 'p-raw-evidence',
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'test-user',
      operationId: stableUUID('raw-evidence-owner-a'),
    };
    const ownerRowB: RetryQueueItem = {
      ...ownerRowA,
      data: ownerTaskB,
      operationId: stableUUID('raw-evidence-owner-b'),
    };
    const queueViews = service as unknown as {
      hiddenQueueItems: RetryQueueItem[];
      queue: RetryQueueItem[];
    };
    queueViews.hiddenQueueItems.push(ownerRowA);
    service.clearCurrentView();

    expect(service.getOwnerRawEvidenceSnapshot('test-user')).toEqual({
      status: 'unknown',
      items: [ownerRowA],
    });
    expect(service.getOwnerItemsSnapshot('test-user')).toEqual({ status: 'unknown' });

    loadFromStorageSpy.mockRestore();
    initDbSpy.mockResolvedValue(null);
    await service.reloadFromStorageForCurrentOwner();
    queueViews.hiddenQueueItems.push(ownerRowA, ownerRowB, {
      ...ownerRowA,
      sourceUserId: 'other-user',
      operationId: stableUUID('raw-evidence-foreign-row'),
    });

    const rawSnapshot = service.getOwnerRawEvidenceSnapshot('test-user');
    expect(rawSnapshot.status).toBe('partial');
    if (rawSnapshot.status === 'partial') {
      expect(rawSnapshot.items).toEqual([ownerRowA, ownerRowB]);
      expect(rawSnapshot.items.map(item => item.id)).toEqual([duplicateId, duplicateId]);
      expect(rawSnapshot.foreignItemCount).toBe(1);
      expect(rawSnapshot.unknownOwnerItemCount).toBe(0);
    }
    expect(service.getOwnerRawEvidenceSnapshot('other-user')).toEqual({ status: 'unknown' });
    expect(service.getOwnerItemsSnapshot('test-user')).toEqual({ status: 'unknown' });
  });

  it('registers the read-only export snapshot provider and unregisters it on destroy', async () => {
    const readMemorySnapshot = harness.memorySnapshotRegistry.peek(harness.injector);
    expect(readMemorySnapshot).not.toBeNull();
    expect(readMemorySnapshot!('test-user')).toEqual(service.getOwnerRawEvidenceSnapshot('test-user'));

    await harness.destroy();

    expect(harness.memorySnapshotRegistry.peek(harness.injector)).toBeNull();
    expect(readMemorySnapshot!('test-user')).toEqual({ status: 'unknown' });
    expect(service.getOwnerRawEvidenceSnapshot('test-user')).toEqual({ status: 'unknown' });
  });

  it('getOwnerRawEvidenceSnapshot uses explicit own data owners without invoking accessors', async () => {
    loadFromStorageSpy.mockRestore();
    initDbSpy.mockResolvedValue(null);
    await service.reloadFromStorageForCurrentOwner();
    const ownerRow: RetryQueueItem = {
      id: stableUUID('raw-snapshot-owner'),
      type: 'task',
      operation: 'upsert',
      data: createTask(crypto.randomUUID()),
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'test-user',
      operationId: stableUUID('raw-snapshot-owner-operation'),
    };
    let accessorCalls = 0;
    const accessorRow = {
      ...ownerRow,
      id: stableUUID('raw-snapshot-accessor'),
      operationId: stableUUID('raw-snapshot-accessor-operation'),
    };
    Object.defineProperty(accessorRow, 'sourceUserId', {
      enumerable: true,
      configurable: true,
      get() {
        accessorCalls += 1;
        authServiceMock.currentUserId.mockReturnValue('other-user');
        return 'test-user';
      },
    });
    const inheritedRow = Object.assign(
      Object.create({ sourceUserId: 'test-user' }) as RetryQueueItem,
      {
        ...ownerRow,
        id: stableUUID('raw-snapshot-inherited'),
        operationId: stableUUID('raw-snapshot-inherited-operation'),
      },
    );
    delete (inheritedRow as Partial<RetryQueueItem>).sourceUserId;
    const missingOwnerRow = {
      ...ownerRow,
      id: stableUUID('raw-snapshot-missing-owner'),
      operationId: stableUUID('raw-snapshot-missing-owner-operation'),
    };
    delete (missingOwnerRow as Partial<RetryQueueItem>).sourceUserId;
    const foreignRow = {
      ...ownerRow,
      id: stableUUID('raw-snapshot-foreign'),
      sourceUserId: 'other-user',
      operationId: stableUUID('raw-snapshot-foreign-operation'),
    };
    (service as unknown as { hiddenQueueItems: RetryQueueItem[] }).hiddenQueueItems.push(
      accessorRow,
      inheritedRow,
      missingOwnerRow,
      foreignRow,
      ownerRow,
    );

    expect(service.getOwnerRawEvidenceSnapshot('test-user')).toEqual({
      status: 'partial',
      items: [ownerRow],
      foreignItemCount: 1,
      unknownOwnerItemCount: 3,
    });
    expect(accessorCalls).toBe(0);
    const readCurrentUserId = authServiceMock.currentUserId as unknown as () => string | null;
    expect(readCurrentUserId()).toBe('test-user');
  });

  it('getOwnerRawEvidenceSnapshot does not infer local-user from a missing source owner', async () => {
    loadFromStorageSpy.mockRestore();
    initDbSpy.mockResolvedValue(null);
    authServiceMock.currentUserId.mockReturnValue('local-user');
    await service.reloadFromStorageForCurrentOwner();
    const ownerRow: RetryQueueItem = {
      id: stableUUID('raw-snapshot-local-owner'),
      type: 'task',
      operation: 'upsert',
      data: createTask(crypto.randomUUID()),
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'local-user',
      operationId: stableUUID('raw-snapshot-local-owner-operation'),
    };
    const missingOwnerRow = {
      ...ownerRow,
      id: stableUUID('raw-snapshot-local-missing-owner'),
      operationId: stableUUID('raw-snapshot-local-missing-owner-operation'),
    };
    delete (missingOwnerRow as Partial<RetryQueueItem>).sourceUserId;
    (service as unknown as { hiddenQueueItems: RetryQueueItem[] }).hiddenQueueItems.push(
      missingOwnerRow,
      ownerRow,
    );

    expect(service.getOwnerRawEvidenceSnapshot('local-user')).toEqual({
      status: 'partial',
      items: [ownerRow],
      foreignItemCount: 0,
      unknownOwnerItemCount: 1,
    });
  });

  it('显式传入来源用户时应优先使用捕获 owner，避免晚到失败被当前 auth 污染', () => {
    authServiceMock.currentUserId.mockReturnValue('new-user');

    service.add('task', 'upsert', createTask('t-captured-owner'), 'p-1', 'old-user');

    expect((service as unknown as { hiddenQueueItems: RetryQueueItem[] }).hiddenQueueItems[0]?.sourceUserId).toBe('old-user');
  });

  it('跨账号来源的新重试项应直接进入 hidden bucket，不污染当前可见队列', () => {
    authServiceMock.currentUserId.mockReturnValue('new-user');

    service.add('task', 'delete', { id: stableUUID('task-hidden-owner') }, 'p-1', 'old-user');

    expect(service.length).toBe(0);
    expect((service as unknown as { hiddenQueueItems: RetryQueueItem[] }).hiddenQueueItems).toEqual([
      expect.objectContaining({
        projectId: 'p-1',
        sourceUserId: 'old-user',
        data: expect.objectContaining({ id: stableUUID('task-hidden-owner') }),
      }),
    ]);
  });

  it('findItemForOwner 应能命中 hidden bucket 中的旧 owner 重试项', () => {
    const hiddenProject = createProject('hidden-owner-project');
    authServiceMock.currentUserId.mockReturnValue('new-user');

    service.add('project', 'upsert', hiddenProject, undefined, 'old-user');

    expect(service.findItemForOwner('project', hiddenProject.id, 'old-user')).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ id: hiddenProject.id }),
        sourceUserId: 'old-user',
      }),
    );
  });

  it('removeByEntity 不应移除来源 owner 不属于当前账号的可见重试项', () => {
    authServiceMock.currentUserId.mockReturnValue('test-user');
    const oldOwnerTask = createTask('t-remove-by-entity-old-owner-visible');
    (service as unknown as { queue: RetryQueueItem[] }).queue = [
      {
        id: crypto.randomUUID(),
        type: 'task',
        operation: 'upsert',
        data: oldOwnerTask,
        projectId: 'p-old-owner-visible',
        retryCount: 0,
        createdAt: Date.now(),
        sourceUserId: 'old-user',
        operationId: `test-retry-${crypto.randomUUID()}`,
      },
    ];

    const removed = service.removeByEntity('task', oldOwnerTask.id);

    expect(removed).toBe(false);
    expect(service.getItems()).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ id: oldOwnerTask.id }),
        sourceUserId: 'old-user',
      }),
    ]);
    expect(saveToStorageSpy).not.toHaveBeenCalled();
  });

  it('removeByEntityForOwner 应从 hidden bucket 移除捕获 owner 条目并保留当前 owner 同实体条目', () => {
    const task = createTask('t-remove-by-entity-captured-owner');
    const currentOwnerItem: RetryQueueItem = {
      id: crypto.randomUUID(),
      type: 'task',
      operation: 'upsert',
      data: task,
      projectId: 'p-current-owner',
      retryCount: 0,
      createdAt: Date.now(),
      sourceUserId: 'test-user',
      operationId: `test-retry-${crypto.randomUUID()}`,
    };
    const capturedOwnerItem: RetryQueueItem = {
      ...currentOwnerItem,
      id: crypto.randomUUID(),
      projectId: 'p-captured-owner',
      sourceUserId: 'old-user',
      operationId: `test-retry-${crypto.randomUUID()}`,
    };
    (service as unknown as { queue: RetryQueueItem[] }).queue = [currentOwnerItem];
    (service as unknown as { hiddenQueueItems: RetryQueueItem[] }).hiddenQueueItems = [capturedOwnerItem];

    const removed = service.removeByEntityForOwner('task', task.id, 'old-user');

    expect(removed).toBe(true);
    expect(service.getItems()).toEqual([currentOwnerItem]);
    expect(service.findItemForOwner('task', task.id, 'old-user')).toBeUndefined();
    expect(saveToStorageSpy).toHaveBeenCalledTimes(1);
  });

  registerRetryQueueStorageLifecycleSpecs(getStorageLifecycleSpecContext);

  it('persistNow 应在 IndexedDB 事务中止时降级写入 localStorage，避免刷新恢复队列丢失', async () => {
    saveToStorageSpy.mockRestore();
    const task = createTask('retry-idb-abort-fallback');
    const abortError = new Error('idb transaction aborted');
    const transaction: FakeIdbTransaction = {
      objectStore: vi.fn(() => ({
        clear: vi.fn(),
        put: vi.fn(),
      })),
      oncomplete: null,
      onerror: null,
      onabort: null,
      error: abortError,
    };
    const db = {
      transaction: vi.fn(() => transaction),
    } as unknown as IDBDatabase;
    initDbSpy.mockResolvedValue(db);

    service.add('task', 'upsert', task, 'p-idb-abort', 'test-user');
    const persisted = service.persistNow();
    await vi.waitFor(() => {
      expect(db.transaction).toHaveBeenCalled();
    });
    transaction.onabort?.();

    await expect(persisted).resolves.toBe(true);
    expect(loggerCategory.error).toHaveBeenCalledWith('保存到 IndexedDB 中止', abortError);
    expect(localStorage.getItem('nanoflow.retry-queue')).toContain(task.id);
  });

  it('persistNow 在 IndexedDB 合并读取失败且中止事务失败时仍应降级写入 localStorage', async () => {
    saveToStorageSpy.mockRestore();
    const task = createTask('retry-idb-merge-read-abort-fallback');
    const readError = new Error('idb getAll failed');
    const abortError = new Error('idb abort failed');
    const getAllRequest: {
      result: RetryQueueItem[];
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      error: DOMException | Error | null;
    } = {
      result: [],
      onsuccess: null,
      onerror: null,
      error: readError,
    };
    const store = {
      getAll: vi.fn(() => getAllRequest),
      clear: vi.fn(),
      put: vi.fn(),
    };
    const transaction: FakeIdbTransaction & { abort: () => void } = {
      objectStore: vi.fn(() => store),
      oncomplete: null,
      onerror: null,
      onabort: null,
      error: readError,
      abort: vi.fn(() => {
        throw abortError;
      }),
    };
    const db = {
      transaction: vi.fn(() => transaction),
    } as unknown as IDBDatabase;
    initDbSpy.mockResolvedValue(db);

    service.add('task', 'upsert', task, 'p-idb-merge-read-abort', 'test-user');
    const persisted = service.persistNow();
    await vi.waitFor(() => {
      expect(store.getAll).toHaveBeenCalled();
    });

    expect(() => getAllRequest.onerror?.()).not.toThrow();

    await expect(persisted).resolves.toBe(true);
    expect(loggerCategory.error).toHaveBeenCalledWith('IndexedDB 合并读取失败', readError);
    expect(localStorage.getItem('nanoflow.retry-queue')).toContain(task.id);
  });

  it('persistNow 降级写入 localStorage 时应合并已有项，避免覆盖其它标签队列', async () => {
    saveToStorageSpy.mockRestore();
    const currentTask = createTask('retry-localstorage-current-tab');
    const otherTabTask = createTask('retry-localstorage-other-tab');
    const otherTabItem: RetryQueueItem = {
      id: crypto.randomUUID(),
      type: 'task',
      operation: 'upsert',
      data: otherTabTask,
      projectId: 'p-other-tab',
      retryCount: 0,
      createdAt: Date.now(),
      sourceUserId: 'test-user',
      operationId: `retry-other-tab-${crypto.randomUUID()}`,
    };
    const abortError = new Error('idb transaction aborted');
    const transaction: FakeIdbTransaction = {
      objectStore: vi.fn(() => ({
        clear: vi.fn(),
        put: vi.fn(),
      })),
      oncomplete: null,
      onerror: null,
      onabort: null,
      error: abortError,
    };
    const db = {
      transaction: vi.fn(() => transaction),
    } as unknown as IDBDatabase;
    initDbSpy.mockResolvedValue(db);
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
      version: 1,
      items: [otherTabItem],
      savedAt: Date.now(),
    }));

    service.add('task', 'upsert', currentTask, 'p-current-tab', 'test-user');
    const persisted = service.persistNow();
    await vi.waitFor(() => {
      expect(db.transaction).toHaveBeenCalled();
    });
    transaction.onabort?.();

    await expect(persisted).resolves.toBe(true);
    const stored = JSON.parse(localStorage.getItem('nanoflow.retry-queue') ?? '{}') as { items?: RetryQueueItem[] };
    expect(stored.items?.map(item => item.data.id)).toEqual(
      expect.arrayContaining([otherTabTask.id, currentTask.id])
    );
  });

  it('persistNow 写入 IndexedDB 时应合并未本地移除的已有项，避免 clear+put 覆盖其它标签队列', async () => {
    saveToStorageSpy.mockRestore();
    const currentTask = createTask('retry-idb-current-tab');
    const otherTabTask = createTask('retry-idb-other-tab');
    const otherTabItem: RetryQueueItem = {
      id: crypto.randomUUID(),
      type: 'task',
      operation: 'upsert',
      data: otherTabTask,
      projectId: 'p-idb-other-tab',
      retryCount: 0,
      createdAt: Date.now(),
      sourceUserId: 'test-user',
      operationId: `retry-idb-other-tab-${crypto.randomUUID()}`,
    };
    const persistedItems = new Map<string, RetryQueueItem>([
      [otherTabItem.id, otherTabItem],
    ]);
    const getAllRequest: {
      result: RetryQueueItem[];
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      error: DOMException | Error | null;
    } = {
      result: Array.from(persistedItems.values()),
      onsuccess: null,
      onerror: null,
      error: null,
    };
    const store = {
      getAll: vi.fn(() => getAllRequest),
      clear: vi.fn(() => {
        persistedItems.clear();
      }),
      put: vi.fn((item: RetryQueueItem) => {
        persistedItems.set(item.id, item);
      }),
    };
    const transaction: FakeIdbTransaction = {
      objectStore: vi.fn(() => store),
      oncomplete: null,
      onerror: null,
      onabort: null,
      error: null,
    };
    const db = {
      transaction: vi.fn(() => transaction),
    } as unknown as IDBDatabase;
    initDbSpy.mockResolvedValue(db);

    service.add('task', 'upsert', currentTask, 'p-idb-current-tab', 'test-user');
    const persisted = service.persistNow();
    await vi.waitFor(() => {
      expect(db.transaction).toHaveBeenCalled();
    });
    expect(store.getAll).toHaveBeenCalled();
    getAllRequest.onsuccess?.();
    transaction.oncomplete?.();

    await expect(persisted).resolves.toBe(true);
    expect(Array.from(persistedItems.values()).map(item => item.data.id)).toEqual(
      expect.arrayContaining([otherTabTask.id, currentTask.id])
    );
  });

  it('persistNow 对同 entity 不同 queue identity 应 fail closed，并保留当前内存与旧存储证据', async () => {
    saveToStorageSpy.mockRestore();
    const task = createTask('retry-idb-duplicate-entity');
    const staleStoredItem: RetryQueueItem = {
      id: crypto.randomUUID(),
      type: 'task',
      operation: 'delete',
      data: { id: task.id },
      projectId: 'p-idb-duplicate-old',
      retryCount: 1,
      createdAt: Date.now() - 1000,
      sourceUserId: 'test-user',
      operationId: `retry-idb-duplicate-old-${crypto.randomUUID()}`,
    };
    const persistedItems = new Map<string, RetryQueueItem>([
      [staleStoredItem.id, staleStoredItem],
    ]);
    const getAllRequest: {
      result: RetryQueueItem[];
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      error: DOMException | Error | null;
    } = {
      result: Array.from(persistedItems.values()),
      onsuccess: null,
      onerror: null,
      error: null,
    };
    const store = {
      getAll: vi.fn(() => getAllRequest),
      clear: vi.fn(() => {
        persistedItems.clear();
      }),
      put: vi.fn((item: RetryQueueItem) => {
        persistedItems.set(item.id, item);
      }),
    };
    const transaction: FakeIdbTransaction = {
      objectStore: vi.fn(() => store),
      oncomplete: null,
      onerror: null,
      onabort: null,
      error: null,
    };
    const db = {
      transaction: vi.fn(() => transaction),
    } as unknown as IDBDatabase;
    initDbSpy.mockResolvedValue(db);

    service.add('task', 'upsert', task, 'p-idb-duplicate-new', 'test-user');
    const currentItem = service.getItems()[0];
    const persisted = service.persistNow();
    await vi.waitFor(() => {
      expect(db.transaction).toHaveBeenCalled();
    });
    getAllRequest.onsuccess?.();
    transaction.oncomplete?.();

    await expect(persisted).rejects.toThrow(/storage identity conflict/);
    expect(service.getItems()).toEqual([
      expect.objectContaining({ id: currentItem?.id, operationId: currentItem?.operationId }),
    ]);
    expect(Array.from(persistedItems.values())).toEqual([staleStoredItem]);
  });

  it('persistNow 不得让旧存储 winner 覆盖不同 queue identity 的当前操作', async () => {
    saveToStorageSpy.mockRestore();
    const task = createTask('retry-idb-current-wins-over-stored-created-at');
    const staleStoredItem: RetryQueueItem = {
      id: crypto.randomUUID(),
      type: 'task',
      operation: 'delete',
      data: { id: task.id },
      projectId: 'p-idb-current-wins-old',
      retryCount: 1,
      createdAt: Date.now() + 60_000,
      sourceUserId: 'test-user',
      operationId: 'retry-idb-current-wins-old-op',
    };
    const persistedItems = new Map<string, RetryQueueItem>([
      [staleStoredItem.id, staleStoredItem],
    ]);
    const getAllRequest: {
      result: RetryQueueItem[];
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      error: DOMException | Error | null;
    } = {
      result: Array.from(persistedItems.values()),
      onsuccess: null,
      onerror: null,
      error: null,
    };
    const store = {
      getAll: vi.fn(() => getAllRequest),
      clear: vi.fn(() => {
        persistedItems.clear();
      }),
      put: vi.fn((item: RetryQueueItem) => {
        persistedItems.set(item.id, item);
      }),
    };
    const transaction: FakeIdbTransaction = {
      objectStore: vi.fn(() => store),
      oncomplete: null,
      onerror: null,
      onabort: null,
      error: null,
    };
    const db = {
      transaction: vi.fn(() => transaction),
    } as unknown as IDBDatabase;
    initDbSpy.mockResolvedValue(db);

    service.add('task', 'upsert', task, 'p-idb-current-wins-new', 'test-user');
    const currentItem = service.getItems()[0];
    const persisted = service.persistNow();
    await vi.waitFor(() => {
      expect(db.transaction).toHaveBeenCalled();
    });
    getAllRequest.onsuccess?.();
    transaction.oncomplete?.();

    await expect(persisted).rejects.toThrow(/storage identity conflict/);
    expect(service.getItems()).toEqual([
      expect.objectContaining({ id: currentItem?.id, operationId: currentItem?.operationId }),
    ]);
    expect(Array.from(persistedItems.values())).toEqual([staleStoredItem]);
  });

  it('旧实例延后 persistNow 遇到同 entity 不同 queue identity 时应 fail closed 并保留两份证据', async () => {
    saveToStorageSpy.mockRestore();
    const staleTask = {
      ...createTask('retry-idb-stale-writer'),
      title: 'Stale writer task',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    service.add('task', 'upsert', staleTask, 'p-stale-writer', 'test-user');
    const staleCurrentItem = service.getItems()[0]!;
    staleCurrentItem.createdAt = Date.now() + 120_000;

    const storedNewerItem: RetryQueueItem = {
      ...staleCurrentItem,
      id: crypto.randomUUID(),
      data: {
        ...staleTask,
        title: 'Stored newer task',
        updatedAt: '2026-02-01T00:00:00.000Z',
      },
      createdAt: Date.now(),
      operationId: `test-retry-${crypto.randomUUID()}`,
    };
    const persistedItems = new Map<string, RetryQueueItem>([
      [storedNewerItem.id, storedNewerItem],
    ]);
    const getAllRequest: {
      result: RetryQueueItem[];
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      error: DOMException | Error | null;
    } = {
      result: Array.from(persistedItems.values()),
      onsuccess: null,
      onerror: null,
      error: null,
    };
    const store = {
      getAll: vi.fn(() => getAllRequest),
      clear: vi.fn(() => persistedItems.clear()),
      put: vi.fn((item: RetryQueueItem) => persistedItems.set(item.id, item)),
    };
    const transaction: FakeIdbTransaction = {
      objectStore: vi.fn(() => store),
      oncomplete: null,
      onerror: null,
      onabort: null,
      error: null,
    };
    const db = {
      transaction: vi.fn(() => transaction),
    } as unknown as IDBDatabase;
    initDbSpy.mockResolvedValue(db);

    const persisted = service.persistNow();
    await vi.waitFor(() => expect(db.transaction).toHaveBeenCalled());
    getAllRequest.onsuccess?.();
    transaction.oncomplete?.();

    await expect(persisted).rejects.toThrow(/storage identity conflict/);
    const matchingItems = Array.from(persistedItems.values())
      .filter(item => item.data.id === staleTask.id);
    expect(matchingItems).toHaveLength(1);
    expect(matchingItems[0]).toEqual(expect.objectContaining({
      id: storedNewerItem.id,
      data: expect.objectContaining({ title: 'Stored newer task' }),
    }));
    expect(service.getItems()).toEqual([
      expect.objectContaining({ id: staleCurrentItem.id, operationId: staleCurrentItem.operationId }),
    ]);
  });

  registerRetryQueueBackupRestoreSpecs(getBackupRestoreSpecContext);

  registerRetryQueueBlackBoxReplaySpecs(getBlackBoxReplaySpecContext);

  registerRetryQueueServiceLifecycleSpecs(getServiceLifecycleSpecContext);

  registerRetryQueueDrainFlagSpecs(getDrainFlagSpecContext);

  registerRetryQueueOperationIdSpecs(getOperationIdSpecContext);

  registerRetryQueueReplayBehaviorSpecs(getReplayBehaviorSpecContext);

  registerRetryQueueOwnerIsolationSpecs(getOwnerIsolationSpecContext);

  registerRetryQueueCapacityAndSliceSpecs(getCapacityAndSliceSpecContext);
});

describe('RetryQueueService constructor background initialization', () => {
  it('logs writer ownership loss instead of leaking an unhandled rejection', async () => {
    let signalInitStarted!: () => void;
    const initStarted = new Promise<void>(resolve => { signalInitStarted = resolve; });
    let releaseInit!: () => void;
    const initGate = new Promise<void>(resolve => { releaseInit = resolve; });
    const failingHarness = createRetryQueueServiceSpecHarness({
      initDb: async () => {
        signalInitStarted();
        await initGate;
        return null;
      },
    });

    await initStarted;
    expect(readActiveLocalBackupUiRestoreWriters('test-user')).toHaveLength(1);
    localStorage.clear();
    releaseInit();

    await vi.waitFor(() => {
      const logged = failingHarness.loggerCategory.warn.mock.calls.some(([message, error]) => (
        message === 'RetryQueue 初始化加载异步任务失败，已跳过本次启动加载'
        && error instanceof Error
        && error.message === 'local backup UI restore writer ownership lost'
      ));
      expect(logged).toBe(true);
    }, { timeout: 1000, interval: 10 });

    await failingHarness.teardown().catch(() => undefined);
  });
});
