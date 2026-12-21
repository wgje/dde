import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SYNC_CONFIG } from '../../../../config';
import type {
  RetryQueuePersistBoundaryContext,
  RetryQueuePersistenceFailureReporter,
} from './retry-queue-base.service';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createTask } from './retry-queue-test-data.spec-helpers';
import {
  createRetryQueuePendingUnknownOutcomeFence,
  pendingUnknownOutcomeFenceKey,
} from './retry-queue-pending-unknown-outcome-fence';
import type { PersistedRetryQueueItem, RetryQueueItem } from './retry-queue.types';

const RETRY_QUEUE_STORAGE_KEY = 'nanoflow.retry-queue';

type RetryQueueTelemetryInternals = {
  queue: RetryQueueItem[];
  hiddenQueueItems: RetryQueueItem[];
  saveToStorageImmediate(
    pendingRemovalIds?: ReadonlySet<string>,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean>;
  saveToIdb(
    db: IDBDatabase,
    capture: { persistedDigest?: string; committedItems?: RetryQueueItem[] },
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): Promise<boolean>;
  loadFromIdb(db: IDBDatabase): Promise<PersistedRetryQueueItem[] | null>;
  saveToLocalStorage(
    options?: Record<string, unknown>,
    reportFailure?: RetryQueuePersistenceFailureReporter,
  ): boolean;
  saveToStorageSync(options?: { reportFailure?: boolean }): void;
  checkCapacityWarning(options?: { reportStorageRecoveryFailure?: boolean }): void;
  enterPressureMode(reason: string): void;
  tryRecoverQueueFullPressure(force?: boolean, reportStorageRecoveryFailure?: boolean): void;
  pendingLocallyRemovedRetryItemIds: Map<string, number>;
  persistNow(
    pendingRemovalIds?: ReadonlySet<string>,
    boundary?: RetryQueuePersistBoundaryContext,
  ): Promise<boolean>;
  persistNormalizedQueueSliceOperationIds(itemsSnapshot: readonly RetryQueueItem[]): Promise<boolean>;
  persistSupersessionState(
    ownerUserId: string,
    signal: AbortSignal,
    verify: (items: readonly PersistedRetryQueueItem[]) => boolean,
    pendingRemovalIds?: ReadonlySet<string>,
    entityType?: string,
  ): Promise<boolean>;
  readPersistedItems(db: IDBDatabase): Promise<PersistedRetryQueueItem[] | null>;
  restorePendingUnknownOutcomeFenceAfterStorageLoad(): void;
};

const telemetryInternals = (harness: RetryQueueServiceSpecHarness): RetryQueueTelemetryInternals =>
  harness.service as unknown as RetryQueueTelemetryInternals;

const expectSingleFailureTelemetry = (
  harness: RetryQueueServiceSpecHarness,
  tags: { stage: string; reason: string; entityType?: string },
): void => {
  expect(harness.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledOnce();
  expect(harness.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledWith(
    'Local durable mutation failed',
    expect.objectContaining({
      tags: expect.objectContaining({
        eventType: 'local_persistence_failure',
        operation: 'retry-queue.persist',
        ...tags,
      }),
    }),
  );
};

function createQuotaExceededError(): Error {
  return Object.assign(new Error('quota exhausted'), { name: 'QuotaExceededError' });
}

function createUnknownOutcomeTimeoutError(): Error {
  return Object.assign(new Error('请求超时 (30000ms): push-task:durable-telemetry'), {
    name: 'TimeoutError',
    errorType: 'TimeoutError',
    isRetryable: true,
    remoteOutcome: 'unknown' as const,
  });
}

function createBackupRetryItem(ownerUserId: string, label: string): RetryQueueItem {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: createTask(`restore-${label}`),
    projectId: `project-restore-${label}`,
    retryCount: 0,
    createdAt: now - 1_000,
    sourceUserId: ownerUserId,
    operationId: crypto.randomUUID(),
  };
}

function createPendingFence(ownerUserId: string, label: string) {
  const task = createTask(`fence-${label}`);
  return createRetryQueuePendingUnknownOutcomeFence({
    id: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: task,
    projectId: `project-fence-${label}`,
    retryCount: 0,
    createdAt: 1,
    sourceUserId: ownerUserId,
    operationId: crypto.randomUUID(),
  }, ownerUserId, 1_000);
}

describe('RetryQueue durable persistence telemetry', () => {
  let harness: RetryQueueServiceSpecHarness;

  beforeEach(async () => {
    sessionStorage.clear();
    harness = createRetryQueueServiceSpecHarness({ useRealLoadFromStorage: true });
    await harness.storageInitializationPromise;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await harness.teardown();
    sessionStorage.clear();
  });

  it('captures an exact quota failure from durable add once without changing the rollback result', async () => {
    harness.initDbSpy.mockResolvedValue(null);
    harness.sentryLazyLoaderMock.captureMessage.mockImplementationOnce(() => {
      throw new Error('telemetry unavailable');
    });
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = Object.assign(new Error('quota exhausted'), { name: 'QuotaExceededError' });
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      await expect(harness.service.addDurably(
        'task',
        'upsert',
        createTask('durable-add-quota'),
        'project-quota',
        'test-user',
        undefined,
        'task_full_upsert',
      )).resolves.toBe(false);
    } finally {
      localStorage.setItem = originalSet;
    }

    expect(harness.service.getItems()).toEqual([]);
    expect(harness.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledOnce();
    expect(harness.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        tags: expect.objectContaining({
          eventType: 'local_persistence_failure',
          operation: 'retry-queue.persist',
          stage: 'storage-write',
          reason: 'quota-exceeded',
          entityType: 'task',
        }),
      }),
    );
    const serializedCalls = JSON.stringify(harness.sentryLazyLoaderMock.captureMessage.mock.calls);
    expect(serializedCalls).not.toContain('Task durable-add-quota');
    expect(serializedCalls).not.toContain('project-quota');
    expect(serializedCalls).not.toContain('test-user');
  });

  it('captures one removal readback mismatch while retaining the queue when telemetry itself fails', async () => {
    harness.initDbSpy.mockResolvedValue(null);
    const task = createTask('durable-clear-readback');
    harness.service.add('task', 'upsert', task, 'project-readback', 'test-user', undefined, 'task_full_upsert');
    expect(harness.service.getItems()).toHaveLength(1);
    harness.sentryLazyLoaderMock.captureMessage.mockImplementationOnce(() => {
      throw new Error('telemetry unavailable');
    });
    const originalSet = localStorage.setItem.bind(localStorage);
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) return;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      await expect(harness.service.clear()).rejects.toThrow(
        /RetryQueue\.clear 持久化失败/,
      );
    } finally {
      localStorage.setItem = originalSet;
    }

    expect(harness.service.getItems()).toHaveLength(1);
    expect(harness.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledOnce();
    expect(harness.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        tags: expect.objectContaining({
          operation: 'retry-queue.persist',
          stage: 'storage-readback',
          reason: 'readback-mismatch',
        }),
      }),
    );
  });

  it('captures an exact descriptor failure through the durable-add boundary without reading or leaking it', async () => {
    harness.initDbSpy.mockResolvedValue(null);
    const secret = 'descriptor-payload-secret-never-upload';
    let getterReads = 0;
    const task = createTask('durable-descriptor-secret');
    Object.defineProperty(task, 'metadata', {
      enumerable: true,
      configurable: true,
      get: () => {
        getterReads += 1;
        return secret;
      },
    });
    const internal = telemetryInternals(harness);

    try {
      await expect(harness.service.addDurably(
        'task',
        'upsert',
        task,
        'project-descriptor',
        'test-user',
        undefined,
        'task_full_upsert',
      )).resolves.toBe(false);
    } finally {
      internal.queue = [];
      internal.hiddenQueueItems = [];
    }

    expect(getterReads).toBe(0);
    expectSingleFailureTelemetry(harness, {
      stage: 'durable-add',
      reason: 'serialization-failed',
      entityType: 'task',
    });
    expect(JSON.stringify(harness.sentryLazyLoaderMock.captureMessage.mock.calls))
      .not.toContain(secret);
  });

  it('reports descriptor rejection directly at the saveToLocalStorage boundary', () => {
    const internal = telemetryInternals(harness);
    let getterReads = 0;
    const task = createTask('durable-direct-descriptor');
    Object.defineProperty(task, 'metadata', {
      enumerable: true,
      configurable: true,
      get: () => {
        getterReads += 1;
        return 'never-read';
      },
    });
    internal.queue = [{
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      type: 'task',
      operation: 'upsert',
      data: task,
      sourceUserId: 'test-user',
      projectId: 'project-direct-descriptor',
      retryCount: 0,
      createdAt: 1,
    }];
    internal.hiddenQueueItems = [];
    const reportFailure = vi.fn();
    try {
      expect(internal.saveToLocalStorage({}, reportFailure)).toBe(false);
    } finally {
      internal.queue = [];
      internal.hiddenQueueItems = [];
    }

    expect(getterReads).toBe(0);
    expect(reportFailure).toHaveBeenCalledOnce();
    expect(reportFailure).toHaveBeenCalledWith({
      stage: 'storage-write',
      reason: 'serialization-failed',
    });
  });

  it('captures an unprovable payload as serialization failure while retaining rollback semantics', async () => {
    harness.initDbSpy.mockResolvedValue(null);
    const task = createTask('durable-unprovable-map') as unknown as Record<string, unknown>;
    task['metadata'] = new Map([['secret', 'payload-map-secret']]);
    const internal = telemetryInternals(harness);

    try {
      await expect(harness.service.addDurably(
        'task',
        'upsert',
        task as unknown as ReturnType<typeof createTask>,
        'project-map',
        'test-user',
        undefined,
        'task_full_upsert',
      )).resolves.toBe(false);
    } finally {
      internal.queue = [];
      internal.hiddenQueueItems = [];
    }

    expectSingleFailureTelemetry(harness, {
      stage: 'storage-write',
      reason: 'serialization-failed',
      entityType: 'task',
    });
    expect(JSON.stringify(harness.sentryLazyLoaderMock.captureMessage.mock.calls))
      .not.toContain('payload-map-secret');
  });

  it('captures payload overflow once without committing the oversized durable add', async () => {
    harness.initDbSpy.mockResolvedValue(null);
    const mutableConfig = SYNC_CONFIG as unknown as { RETRY_QUEUE_SIZE_LIMIT_BYTES: number };
    const originalLimit = mutableConfig.RETRY_QUEUE_SIZE_LIMIT_BYTES;
    mutableConfig.RETRY_QUEUE_SIZE_LIMIT_BYTES = 1;
    try {
      await expect(harness.service.addDurably(
        'task',
        'upsert',
        createTask('durable-payload-overflow'),
        'project-overflow',
        'test-user',
        undefined,
        'task_full_upsert',
      )).resolves.toBe(false);
    } finally {
      mutableConfig.RETRY_QUEUE_SIZE_LIMIT_BYTES = originalLimit;
    }

    expect(harness.service.getItems()).toEqual([]);
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-write',
      reason: 'payload-overflow',
      entityType: 'task',
    });
  });

  it('captures a generic localStorage failure as storage-failed once', async () => {
    harness.initDbSpy.mockResolvedValue(null);
    const originalSet = localStorage.setItem.bind(localStorage);
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw new Error('disk backend unavailable');
      originalSet(key, value);
    }) as typeof localStorage.setItem;
    try {
      await expect(harness.service.addDurably(
        'task',
        'upsert',
        createTask('durable-generic-failure'),
        'project-generic',
        'test-user',
        undefined,
        'task_full_upsert',
      )).resolves.toBe(false);
    } finally {
      localStorage.setItem = originalSet;
    }

    expect(harness.service.getItems()).toEqual([]);
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-write',
      reason: 'storage-failed',
      entityType: 'task',
    });
  });

  it('captures corrupted queue ids as corrupt-metadata without writing them', async () => {
    harness.initDbSpy.mockResolvedValue(null);
    const internal = telemetryInternals(harness);
    const corrupted = {
      id: '',
      operationId: crypto.randomUUID(),
      type: 'task',
      operation: 'upsert',
      data: createTask('durable-corrupt-id'),
      sourceUserId: 'test-user',
      projectId: 'project-corrupt',
      retryCount: 0,
      createdAt: 1,
    } as RetryQueueItem;
    internal.queue = [corrupted];
    internal.hiddenQueueItems = [];
    try {
      await expect(internal.persistNow(undefined, {
        stage: 'queue-persist',
        entityType: 'task',
      })).resolves.toBe(false);
    } finally {
      internal.queue = [];
      internal.hiddenQueueItems = [];
    }

    expect(localStorage.getItem(RETRY_QUEUE_STORAGE_KEY)).toBeNull();
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-write',
      reason: 'corrupt-metadata',
      entityType: 'task',
    });
  });

  it('does not emit a preliminary IDB failure when the localStorage fallback commits', async () => {
    const internal = telemetryInternals(harness);
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    vi.spyOn(internal, 'saveToIdb').mockImplementation(async (_db, capture, reportFailure) => {
      capture.committedItems = [];
      reportFailure?.({ stage: 'storage-write', reason: 'storage-failed' });
      return false;
    });

    await expect(harness.service.addDurably(
      'task',
      'upsert',
      createTask('durable-successful-fallback'),
      'project-fallback',
      'test-user',
      undefined,
      'task_full_upsert',
    )).resolves.toBe(true);

    expect(harness.service.getItems()).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(RETRY_QUEUE_STORAGE_KEY) ?? '{}').items)
      .toHaveLength(1);
    expect(harness.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
  });

  it('captures IDB removal readback mismatch once and restores the queue', async () => {
    const internal = telemetryInternals(harness);
    const task = createTask('durable-idb-readback');
    harness.service.add('task', 'upsert', task, 'project-idb-readback', 'test-user', undefined, 'task_full_upsert');
    const row = internal.queue[0];
    expect(row).toBeDefined();
    harness.initDbSpy.mockResolvedValue({} as IDBDatabase);
    vi.spyOn(internal, 'saveToIdb').mockImplementation(async (_db, capture) => {
      capture.committedItems = [];
      capture.persistedDigest = 'digest-that-does-not-match-readback';
      return true;
    });
    vi.spyOn(internal, 'loadFromIdb').mockResolvedValue([row]);

    await expect(harness.service.clear()).rejects.toThrow(/RetryQueue\.clear 持久化失败/);

    expect(internal.queue.map(item => item.id)).toContain(row.id);
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-readback',
      reason: 'readback-mismatch',
      entityType: 'task',
    });
  });

  it('captures localStorage removal readback mismatch once when the mirror write claims success', async () => {
    const internal = telemetryInternals(harness);
    const task = createTask('durable-ls-outer-readback');
    harness.service.add('task', 'upsert', task, 'project-ls-readback', 'test-user', undefined, 'task_full_upsert');
    const row = internal.queue[0];
    expect(row).toBeDefined();
    harness.initDbSpy.mockResolvedValue(null);
    vi.spyOn(internal, 'saveToLocalStorage').mockReturnValue(true);

    await expect(harness.service.clear()).rejects.toThrow(/RetryQueue\.clear 持久化失败/);

    expect(internal.queue.map(item => item.id)).toContain(row.id);
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-readback',
      reason: 'readback-mismatch',
      entityType: 'task',
    });
  });

  it('uses the durable-remove boundary stage when clear persistence throws before a specific report', async () => {
    const internal = telemetryInternals(harness);
    const task = createTask('durable-clear-boundary');
    harness.service.add('task', 'upsert', task, 'project-clear-boundary', 'test-user', undefined, 'task_full_upsert');
    const row = internal.queue[0];
    vi.spyOn(internal, 'saveToStorageImmediate').mockRejectedValueOnce(new Error('persist transport exploded'));

    await expect(harness.service.clear()).rejects.toThrow(/RetryQueue\.clear 持久化失败/);

    expect(internal.queue.map(item => item.id)).toContain(row.id);
    expectSingleFailureTelemetry(harness, {
      stage: 'durable-remove',
      reason: 'storage-failed',
      entityType: 'task',
    });
  });

  it('treats an IndexedDB transaction AbortError as a real storage failure', async () => {
    const internal = telemetryInternals(harness);
    const abortError = Object.assign(new Error('IndexedDB transaction aborted'), { name: 'AbortError' });
    harness.initDbSpy.mockResolvedValue({
      transaction: () => {
        throw abortError;
      },
    } as unknown as IDBDatabase);
    vi.spyOn(internal, 'saveToLocalStorage').mockReturnValue(false);

    await expect(harness.service.addDurably(
      'task',
      'upsert',
      createTask('durable-idb-tx-abort'),
      'project-idb-abort',
      'test-user',
      undefined,
      'task_full_upsert',
    )).resolves.toBe(false);

    expect(harness.service.getItems()).toEqual([]);
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-write',
      reason: 'storage-failed',
      entityType: 'task',
    });
  });

  it('keeps contention and offline failures local while preserving the original rejection', async () => {
    const internal = telemetryInternals(harness);
    const expected = [
      Object.assign(new Error('queue identity contention'), { name: 'RetryQueueStorageIdentityConflictError' }),
      Object.assign(new Error('network suspended'), { name: 'BrowserNetworkSuspendedError' }),
    ];

    for (const error of expected) {
      const spy = vi.spyOn(internal, 'saveToStorageImmediate').mockRejectedValueOnce(error);
      await expect(harness.service.persistNow()).rejects.toBe(error);
      spy.mockRestore();
    }

    expect(harness.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
  });

  it('keeps a stale-owner persistence failure in local logs without emitting to Sentry', async () => {
    harness.initDbSpy.mockImplementationOnce(async () => {
      harness.authServiceMock.currentUserId.mockReturnValue('replacement-owner');
      return null;
    });
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = Object.assign(new Error('quota exhausted'), { name: 'QuotaExceededError' });
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      await expect(harness.service.persistNow()).resolves.toBe(false);
    } finally {
      localStorage.setItem = originalSet;
    }

    expect(harness.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
    expect(harness.loggerCategory.error).toHaveBeenCalledWith(
      'localStorage 配额超限，拒绝淘汰历史写入',
      expect.objectContaining({ queueSize: 0 }),
    );
  });

  it('keeps an expected abort failure local and preserves the original rejection', async () => {
    const abortError = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    const internal = harness.service as unknown as {
      saveToStorageImmediate(pendingRemovalIds?: ReadonlySet<string>): Promise<boolean>;
    };
    vi.spyOn(internal, 'saveToStorageImmediate').mockRejectedValueOnce(abortError);

    await expect(harness.service.persistNow()).rejects.toBe(abortError);

    expect(harness.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
  });

  it('captures a default debounced add failure once through the real timer path', async () => {
    harness.saveToStorageSpy.mockRestore();
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = createQuotaExceededError();
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      expect(harness.service.add(
        'task',
        'upsert',
        createTask('durable-debounce-quota'),
        'project-debounce',
        'test-user',
      )).toBe(true);
      await vi.waitFor(
        () => expect(harness.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledOnce(),
        { timeout: 3_000, interval: 25 },
      );
    } finally {
      localStorage.setItem = originalSet;
    }

    expect(harness.service.getItems()).toHaveLength(1);
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-write',
      reason: 'quota-exceeded',
      entityType: 'task',
    });
  });

  it('suppresses debounced failure telemetry after the owner session changes', async () => {
    harness.saveToStorageSpy.mockRestore();
    const internal = telemetryInternals(harness);
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = createQuotaExceededError();
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      expect(harness.service.add(
        'task',
        'upsert',
        createTask('durable-debounce-stale-owner'),
        'project-debounce-stale',
        'test-user',
      )).toBe(true);
      harness.authServiceMock.currentUserId.mockReturnValue('replacement-owner');
      harness.service.clearCurrentView();
      await new Promise(resolve => setTimeout(resolve, 650));
    } finally {
      localStorage.setItem = originalSet;
    }

    expect((internal as unknown as { saveDebounceTimer: unknown }).saveDebounceTimer).toBeNull();
    expect(harness.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
  });

  it('captures saveToStorageSync final failure once and honors compatibility suppression', () => {
    const internal = telemetryInternals(harness);
    expect(harness.service.add(
      'task',
      'upsert',
      createTask('durable-sync-save'),
      'project-sync-save',
      'test-user',
    )).toBe(true);
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = createQuotaExceededError();
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      internal.saveToStorageSync();
      expectSingleFailureTelemetry(harness, {
        stage: 'storage-write',
        reason: 'quota-exceeded',
        entityType: 'task',
      });
      internal.saveToStorageSync({ reportFailure: false });
      expect(harness.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledOnce();
    } finally {
      localStorage.setItem = originalSet;
    }
  });

  it('captures pressure recovery failure once without clearing the active pressure state', () => {
    const internal = telemetryInternals(harness);
    expect(harness.service.add(
      'task',
      'upsert',
      createTask('durable-pressure-recovery'),
      'project-pressure',
      'test-user',
    )).toBe(true);
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = createQuotaExceededError();
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      internal.enterPressureMode('storage_quota_exceeded');
      internal.tryRecoverQueueFullPressure(true);
      expect(harness.service.queuePressure()).toBe(true);
      expect(harness.service.queuePressureReason()).toBe('storage_quota_exceeded');
      expectSingleFailureTelemetry(harness, {
        stage: 'storage-write',
        reason: 'quota-exceeded',
        entityType: 'task',
      });
    } finally {
      localStorage.setItem = originalSet;
    }
  });

  it('captures backup restore persistence failure once and preserves rollback', async () => {
    const backup = createBackupRetryItem('test-user', 'failure');
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = createQuotaExceededError();
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      await expect(harness.service.restoreFromBackupItems([backup], 'test-user')).resolves.toBe(0);
    } finally {
      localStorage.setItem = originalSet;
    }

    expect(harness.service.getItems()).toEqual([]);
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-write',
      reason: 'quota-exceeded',
      entityType: 'task',
    });
  });

  it('does not emit when backup restore commits through localStorage fallback', async () => {
    const backup = createBackupRetryItem('test-user', 'fallback-success');

    await expect(harness.service.restoreFromBackupItems([backup], 'test-user')).resolves.toBe(1);

    expect(harness.service.getItems().map(item => item.data.id)).toContain(backup.data.id);
    expect(harness.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
  });

  it('captures pre-replay operationId repair failure once and blocks replay', async () => {
    harness.setOnline(true);
    const internal = telemetryInternals(harness);
    expect(harness.service.add(
      'task',
      'upsert',
      createTask('durable-pre-replay-repair'),
      'project-pre-replay-repair',
      'test-user',
      undefined,
      'task_full_upsert',
    )).toBe(true);
    const row = internal.queue[0];
    expect(row).toBeDefined();
    delete (row as Partial<RetryQueueItem>).operationId;

    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = createQuotaExceededError();
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      const result = await harness.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1_000 });
      expect(result.completed).toBe(false);
    } finally {
      localStorage.setItem = originalSet;
    }

    expect(harness.handler.pushTask).not.toHaveBeenCalled();
    expect(harness.service.getItems()).toHaveLength(1);
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-write',
      reason: 'quota-exceeded',
      entityType: 'task',
    });
  });

  it('captures unknown-outcome fence readback and recovery failures without clearing pressure', async () => {
    harness.setOnline(true);
    const internal = telemetryInternals(harness);
    expect(harness.service.add(
      'task',
      'upsert',
      createTask('durable-unknown-fence'),
      'project-unknown-fence',
      'test-user',
      undefined,
      'task_full_upsert',
    )).toBe(true);
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = createQuotaExceededError();
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;
    const immediateSpy = vi.spyOn(internal, 'saveToStorageImmediate').mockResolvedValueOnce(true);

    try {
      (harness.handler.pushTask as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(createUnknownOutcomeTimeoutError());
      await harness.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1_000 });

      expect(harness.handler.pushTask).toHaveBeenCalledOnce();
      expect(harness.service.queuePressureReason()).toBe('storage_unknown_outcome');
      expect(localStorage.getItem(pendingUnknownOutcomeFenceKey('test-user'))).not.toBeNull();
      expectSingleFailureTelemetry(harness, {
        stage: 'storage-readback',
        reason: 'readback-mismatch',
        entityType: 'task',
      });

      immediateSpy.mockRestore();
      harness.sentryLazyLoaderMock.captureMessage.mockClear();
      harness.handler.reconcileUnknownOutcome = vi.fn().mockResolvedValue('settled');
      internal.tryRecoverQueueFullPressure(true);

      expect(harness.service.queuePressureReason()).toBe('storage_unknown_outcome');
      expectSingleFailureTelemetry(harness, {
        stage: 'storage-write',
        reason: 'quota-exceeded',
        entityType: 'task',
      });
    } finally {
      localStorage.setItem = originalSet;
    }
  });

  it('does not emit when strict supersession settles across a verified mirror', async () => {
    const internal = telemetryInternals(harness);
    vi.spyOn(internal, 'persistNow').mockResolvedValueOnce(true);
    harness.initDbSpy.mockResolvedValueOnce({} as IDBDatabase);
    vi.spyOn(internal, 'readPersistedItems').mockResolvedValueOnce([]);
    const verify = vi.fn(() => true);

    await expect(internal.persistSupersessionState(
      'test-user',
      new AbortController().signal,
      verify,
      new Set<string>(),
      'task',
    )).resolves.toBe(true);

    expect(verify).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(RETRY_QUEUE_STORAGE_KEY)).not.toBeNull();
    expect(harness.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
  });

  it('captures strict supersession mirror write failure once', async () => {
    const internal = telemetryInternals(harness);
    vi.spyOn(internal, 'persistNow').mockResolvedValueOnce(true);
    harness.initDbSpy.mockResolvedValueOnce({} as IDBDatabase);
    vi.spyOn(internal, 'readPersistedItems').mockResolvedValueOnce([]);
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = createQuotaExceededError();
    localStorage.setItem = ((key: string, value: string) => {
      if (key === RETRY_QUEUE_STORAGE_KEY) throw quotaError;
      originalSet(key, value);
    }) as typeof localStorage.setItem;

    try {
      await expect(internal.persistSupersessionState(
        'test-user',
        new AbortController().signal,
        () => true,
        new Set<string>(),
        'task',
      )).resolves.toBe(false);
    } finally {
      localStorage.setItem = originalSet;
    }

    expectSingleFailureTelemetry(harness, {
      stage: 'storage-write',
      reason: 'quota-exceeded',
      entityType: 'task',
    });
  });

  it('captures strict supersession mirror readback verification failure once', async () => {
    const internal = telemetryInternals(harness);
    vi.spyOn(internal, 'persistNow').mockResolvedValueOnce(true);
    harness.initDbSpy.mockResolvedValueOnce({} as IDBDatabase);
    vi.spyOn(internal, 'readPersistedItems').mockResolvedValueOnce([]);
    const verify = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);

    await expect(internal.persistSupersessionState(
      'test-user',
      new AbortController().signal,
      verify,
      new Set<string>(),
      'task',
    )).resolves.toBe(false);

    expect(verify).toHaveBeenCalledTimes(2);
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-readback',
      reason: 'readback-mismatch',
      entityType: 'task',
    });
  });

  it('captures multiple current-owner unknown-outcome fences as corrupt-metadata without writing or leaking ids', () => {
    const key = pendingUnknownOutcomeFenceKey('test-user');
    const localFence = createPendingFence('test-user', 'multiple-local');
    const sessionFence = createPendingFence('test-user', 'multiple-session');
    const localRaw = JSON.stringify(localFence);
    const sessionRaw = JSON.stringify(sessionFence);
    localStorage.setItem(key, localRaw);
    sessionStorage.setItem(key, sessionRaw);

    telemetryInternals(harness).restorePendingUnknownOutcomeFenceAfterStorageLoad();

    expect(harness.service.queuePressureReason()).toBe('storage_unknown_outcome');
    expect(localStorage.getItem(key)).toBe(localRaw);
    expect(sessionStorage.getItem(key)).toBe(sessionRaw);
    expect(localStorage.getItem(RETRY_QUEUE_STORAGE_KEY)).toBeNull();
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-readback',
      reason: 'corrupt-metadata',
    });
    const telemetryBytes = JSON.stringify(harness.sentryLazyLoaderMock.captureMessage.mock.calls);
    for (const fence of [localFence, sessionFence]) {
      expect(telemetryBytes).not.toContain(fence.queueItemId);
      expect(telemetryBytes).not.toContain(fence.entityId);
      expect(telemetryBytes).not.toContain(fence.operationId);
    }
  });

  it('captures an unknown-outcome fence identity mismatch as readback-mismatch without modifying data', () => {
    const key = pendingUnknownOutcomeFenceKey('test-user');
    const fence = createPendingFence('test-user', 'identity-mismatch');
    const raw = JSON.stringify(fence);
    localStorage.setItem(key, raw);

    telemetryInternals(harness).restorePendingUnknownOutcomeFenceAfterStorageLoad();

    expect(harness.service.queuePressureReason()).toBe('storage_unknown_outcome');
    expect(localStorage.getItem(key)).toBe(raw);
    expect(localStorage.getItem(RETRY_QUEUE_STORAGE_KEY)).toBeNull();
    expectSingleFailureTelemetry(harness, {
      stage: 'storage-readback',
      reason: 'readback-mismatch',
    });
    const telemetryBytes = JSON.stringify(harness.sentryLazyLoaderMock.captureMessage.mock.calls);
    expect(telemetryBytes).not.toContain(fence.queueItemId);
    expect(telemetryBytes).not.toContain(fence.entityId);
    expect(telemetryBytes).not.toContain(fence.operationId);
  });

  it.each([
    {
      name: 'multiple fence records',
      install: (key: string) => {
        localStorage.setItem(key, JSON.stringify(createPendingFence('test-user', 'stale-multiple-local')));
        sessionStorage.setItem(key, JSON.stringify(createPendingFence('test-user', 'stale-multiple-session')));
      },
    },
    {
      name: 'fence identity mismatch',
      install: (key: string) => {
        localStorage.setItem(key, JSON.stringify(createPendingFence('test-user', 'stale-mismatch')));
      },
    },
  ])('suppresses stale-owner telemetry for $name while preserving fail-closed pressure', ({ install }) => {
    const key = pendingUnknownOutcomeFenceKey('test-user');
    install(key);
    const originalGet = localStorage.getItem.bind(localStorage);
    let switchedOwner = false;
    localStorage.getItem = ((storageKey: string) => {
      const value = originalGet(storageKey);
      if (!switchedOwner && storageKey === key) {
        switchedOwner = true;
        harness.authServiceMock.currentUserId.mockReturnValue('replacement-owner');
      }
      return value;
    }) as typeof localStorage.getItem;

    try {
      telemetryInternals(harness).restorePendingUnknownOutcomeFenceAfterStorageLoad();
    } finally {
      localStorage.getItem = originalGet;
      harness.authServiceMock.currentUserId.mockReturnValue('test-user');
    }

    expect(switchedOwner).toBe(true);
    expect(harness.service.queuePressureReason()).toBe('storage_unknown_outcome');
    expect(harness.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
  });
});
