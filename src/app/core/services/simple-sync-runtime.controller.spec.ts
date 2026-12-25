import type { DestroyRef } from '@angular/core';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SimpleSyncRuntimeController,
  type SimpleSyncRuntimeControllerDeps,
} from './simple-sync-runtime.controller';
import { FEATURE_FLAGS } from '../../../config/feature-flags.config';
import type { Project } from '../../../models';
import type { RetryOperationHandler } from './sync';
import type { SyncWriterLeaseCapability } from '../../../services/sync-writer-lease.service';
import { isRetryDeferredError } from '../../../utils/retry-deferred-error';
import type { RetryQueueItem } from './sync/retry-queue.types';

function retryProject(id = 'project-retry'): Project {
  return { id, name: 'Retry project', description: '', createdDate: '2026-12-17T00:00:00.000Z',
    tasks: [], connections: [] } as Project;
}

describe('SimpleSyncRuntimeController', () => {
  let controller: SimpleSyncRuntimeController;
  let deps: SimpleSyncRuntimeControllerDeps;
  const originalLifecycleRecovery = FEATURE_FLAGS.LIFECYCLE_RECOVERY_V1;

  const flushMicrotasks = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };

  const createDeps = (): SimpleSyncRuntimeControllerDeps => ({
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    },
    eventBus: {
      onSessionRestored$: new Subject<void>(),
    },
    destroyRef: {
      onDestroy: vi.fn(),
    } as unknown as DestroyRef,
    supabase: {
      isConfigured: false,
      isOfflineMode: vi.fn().mockReturnValue(false),
      onConnectivityChange: vi.fn().mockReturnValue(vi.fn()),
    },
    realtimePollingService: {
      initializeRuntime: vi.fn(),
      teardownRuntime: vi.fn(),
      suspendTransport: vi.fn().mockResolvedValue(undefined),
      resetRealtimeCircuit: vi.fn().mockResolvedValue(undefined),
    },
    retryQueueService: {
      length: 0,
      add: vi.fn().mockReturnValue(true),
      startLoop: vi.fn(),
      stopLoop: vi.fn(),
      processQueue: vi.fn().mockResolvedValue(undefined),
      setOperationHandler: vi.fn(),
      hasSuccessfulDrainFlag: vi.fn().mockReturnValue(false),
      clearSuccessfulDrainFlag: vi.fn(),
    },
    syncStateService: {
      setOnline: vi.fn(),
      setOfflineMode: vi.fn(),
      registerIdleChecker: vi.fn(),
      registerSyncErrorListener: vi.fn(),
      update: vi.fn(),
    },
    connectivityRecovery: {
      startRuntime: vi.fn(),
      stopRuntime: vi.fn(),
      cancelScheduledRecovery: vi.fn(),
      scheduleConnectivityRecovery: vi.fn(),
      flushPendingConnectivityRecovery: vi.fn().mockReturnValue(false),
      restoreRemoteConnectivity: vi.fn().mockResolvedValue(undefined),
      handleSupabaseConnectivityChange: vi.fn(),
    },
    blackBoxSync: {
      setRetryQueueHandler: vi.fn(),
      markEntrySyncConflict: vi.fn().mockResolvedValue(undefined),
      pushToServer: vi.fn().mockResolvedValue(true),
    },
    getActionQueue: vi.fn().mockReturnValue(null),
    syncState: vi.fn().mockReturnValue({ isOnline: true, sessionExpired: false }),
    state: vi.fn().mockReturnValue({ isOnline: true, sessionExpired: false }),
    pushTask: vi.fn().mockResolvedValue(true),
    deleteTask: vi.fn().mockResolvedValue(true),
    pushConnection: vi.fn().mockResolvedValue(true),
    addToRetryQueueDurably: vi.fn().mockResolvedValue(true),
    markSyncRecoveredIfIdle: vi.fn().mockReturnValue(true),
    resetSessionExpired: vi.fn(),
  } as unknown as SimpleSyncRuntimeControllerDeps);

  beforeEach(() => {
    deps = createDeps();
    controller = new SimpleSyncRuntimeController(deps);
  });

  afterEach(() => {
    controller.stopRuntime();
    (FEATURE_FLAGS as unknown as Record<string, boolean>).LIFECYCLE_RECOVERY_V1 = originalLifecycleRecovery;
    vi.clearAllMocks();
  });

  it('online 事件触发的恢复拒绝时应隔离并记录', async () => {
    (FEATURE_FLAGS as unknown as Record<string, boolean>).LIFECYCLE_RECOVERY_V1 = false;
    controller.startRuntime();
    const restoreError = new Error('restore failed');
    vi.mocked(deps.connectivityRecovery.restoreRemoteConnectivity).mockRejectedValueOnce(restoreError);

    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();

    expect(deps.logger.warn).toHaveBeenCalledWith(
      '网络恢复后的远端连接恢复失败',
      expect.objectContaining({ reason: 'online-event', error: restoreError }),
    );
  });

  it('lifecycle recovery 接管 online 恢复时 runtime 不应重复触发远端连接恢复', async () => {
    (FEATURE_FLAGS as unknown as Record<string, boolean>).LIFECYCLE_RECOVERY_V1 = true;
    controller.startRuntime();

    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();

    expect(deps.syncStateService.setOnline).toHaveBeenCalledWith(true);
    expect(deps.connectivityRecovery.restoreRemoteConnectivity).not.toHaveBeenCalled();
  });


  it('schedules remote recovery when the browser returns online while the SDK is still offline', () => {
    (FEATURE_FLAGS as unknown as Record<string, boolean>).LIFECYCLE_RECOVERY_V1 = true;
    Object.defineProperty(deps.supabase, 'isConfigured', { value: true });
    controller.startRuntime();
    window.dispatchEvent(new Event('offline'));
    vi.mocked(deps.supabase.isOfflineMode).mockReturnValue(true);
    vi.mocked(deps.connectivityRecovery.scheduleConnectivityRecovery).mockClear();
    vi.mocked(deps.syncStateService.setOfflineMode).mockClear();

    window.dispatchEvent(new Event('online'));

    expect(deps.syncStateService.setOnline).toHaveBeenCalledWith(true);
    expect(deps.syncStateService.setOfflineMode).not.toHaveBeenCalledWith(false);
    expect(deps.connectivityRecovery.scheduleConnectivityRecovery).toHaveBeenCalledWith('online-event-sdk-offline', 0);
    expect(deps.connectivityRecovery.restoreRemoteConnectivity).not.toHaveBeenCalled();
  });
  it('在线启动时也应调度一次连接恢复以回放崩溃前留下的本地 outbox', () => {
    Object.defineProperty(deps.supabase, 'isConfigured', {
      value: true,
      configurable: true,
    });
    vi.mocked(deps.supabase.isOfflineMode).mockReturnValue(false);

    controller.startRuntime();

    expect(deps.connectivityRecovery.scheduleConnectivityRecovery).toHaveBeenCalledWith(
      'runtime-start-online',
      0,
    );
  });

  it('offline 事件触发的传输挂起拒绝时应隔离并记录', async () => {
    controller.startRuntime();
    const suspendError = new Error('suspend failed');
    vi.mocked(deps.realtimePollingService.suspendTransport).mockRejectedValueOnce(suspendError);

    window.dispatchEvent(new Event('offline'));
    await flushMicrotasks();

    expect(deps.logger.warn).toHaveBeenCalledWith(
      '网络断开后的 Realtime 传输挂起失败',
      expect.objectContaining({ reason: 'offline-event', error: suspendError }),
    );
  });

  describe('project retry handoff deferral', () => {
    function projectHandler(): RetryOperationHandler {
      controller.setupRetryQueueHandler();
      return vi.mocked(deps.retryQueueService.setOperationHandler).mock.calls[0]?.[0] as RetryOperationHandler;
    }

    it.each([
      ['ActionQueue unavailable', () => null],
      ['ActionQueue owner storage loading', () => ({
        getCurrentOwnerStorageLoadState: () => 'loading',
        enqueueDurablyForOwner: vi.fn(),
      })],
      ['ActionQueue owner storage unknown', () => ({
        getCurrentOwnerStorageLoadState: () => 'unknown',
        enqueueDurablyForOwner: vi.fn(),
      })],
    ])('treats %s as controlled deferred without consuming retry budget', async (_label, getQueue) => {
      const actionQueue = getQueue();
      vi.mocked(deps.getActionQueue).mockReturnValue(actionQueue as never);
      const project = retryProject();

      await expect(projectHandler().pushProject(project, 'owner-a'))
        .rejects.toSatisfy(isRetryDeferredError);

      if (actionQueue && 'enqueueDurablyForOwner' in actionQueue) {
        expect(actionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      }
    });

    it('defers a project retry with missing owner identity instead of treating it as a failed retry', async () => {
      const enqueueDurablyForOwner = vi.fn();
      vi.mocked(deps.getActionQueue).mockReturnValue({
        getCurrentOwnerStorageLoadState: () => 'loaded',
        enqueueDurablyForOwner,
      } as never);

      await expect(projectHandler().pushProject(retryProject(), undefined))
        .rejects.toSatisfy(isRetryDeferredError);
      expect(enqueueDurablyForOwner).not.toHaveBeenCalled();
    });

    it('defers when durable ActionQueue acceptance returns no action id', async () => {
      const enqueueDurablyForOwner = vi.fn(async () => '');
      vi.mocked(deps.getActionQueue).mockReturnValue({
        getCurrentOwnerStorageLoadState: () => 'loaded',
        enqueueDurablyForOwner,
      } as never);
      const project = retryProject('project-empty-action');

      await expect(projectHandler().pushProject(project, 'owner-a', ['task-delete'], {
        'task-delete': '2026-12-17T00:01:00.000Z',
      }, 'operation-project-retry')).rejects.toSatisfy(isRetryDeferredError);
      expect(enqueueDurablyForOwner).toHaveBeenCalledWith('owner-a', {
        operationId: 'operation-project-retry',
        type: 'update',
        entityType: 'project',
        entityId: project.id,
        payload: {
          project,
          sourceUserId: 'owner-a',
          taskIdsToDelete: ['task-delete'],
          taskDeleteBaseUpdatedAtMap: { 'task-delete': '2026-12-17T00:01:00.000Z' },
        },
      }, { deferProcessing: true });
    });

    it('reloads a lazily-created ActionQueue before handing off a project retry', async () => {
      let ownerStorageState: 'unknown' | 'loaded' = 'unknown';
      const reloadFromStorageForCurrentOwner = vi.fn(async () => {
        ownerStorageState = 'loaded';
      });
      const enqueueDurablyForOwner = vi.fn(async () => 'lazy-reloaded-action');
      vi.mocked(deps.getActionQueue).mockReturnValue({
        getCurrentOwnerStorageLoadState: () => ownerStorageState,
        reloadFromStorageForCurrentOwner,
        enqueueDurablyForOwner,
      } as never);
      const project = retryProject('project-lazy-action-queue');

      await expect(projectHandler().pushProject(project, 'owner-a'))
        .resolves.toBe(true);

      expect(reloadFromStorageForCurrentOwner).toHaveBeenCalledOnce();
      expect(enqueueDurablyForOwner).toHaveBeenCalledOnce();
    });

    it('returns true only after durable ActionQueue acceptance and defers automatic processing', async () => {
      const enqueueDurablyForOwner = vi.fn(async () => 'durable-action-id');
      vi.mocked(deps.getActionQueue).mockReturnValue({
        getCurrentOwnerStorageLoadState: () => 'loaded',
        enqueueDurablyForOwner,
      } as never);
      const project = retryProject('project-accepted');

      await expect(projectHandler().pushProject(project, 'owner-a', [], undefined, 'operation-accepted'))
        .resolves.toBe(true);

      expect(enqueueDurablyForOwner).toHaveBeenCalledWith('owner-a', {
        operationId: 'operation-accepted',
        type: 'update',
        entityType: 'project',
        entityId: project.id,
        payload: { project, sourceUserId: 'owner-a', taskIdsToDelete: [], taskDeleteBaseUpdatedAtMap: undefined },
      }, { deferProcessing: true });
    });

    it('passes an explicit outer writer lease capability through the durable project handoff', async () => {
      const enqueueDurablyForOwner = vi.fn(async () => 'durable-action-with-capability');
      vi.mocked(deps.getActionQueue).mockReturnValue({
        getCurrentOwnerStorageLoadState: () => 'loaded',
        enqueueDurablyForOwner,
      } as never);
      const project = retryProject('project-capability');
      const writerLeaseCapability = {
        lockName: 'nanoflow-sync:test:owner-a:__global__',
        signal: new AbortController().signal,
      } as SyncWriterLeaseCapability;

      await expect(projectHandler().pushProject(
        project,
        'owner-a',
        undefined,
        undefined,
        'operation-capability',
        writerLeaseCapability,
      )).resolves.toBe(true);

      expect(enqueueDurablyForOwner).toHaveBeenCalledWith('owner-a', {
        operationId: 'operation-capability',
        type: 'update',
        entityType: 'project',
        entityId: project.id,
        payload: {
          project,
          sourceUserId: 'owner-a',
          taskIdsToDelete: undefined,
          taskDeleteBaseUpdatedAtMap: undefined,
        },
      }, { deferProcessing: true, writerLeaseCapability });
    });
  });

  it('offline 事件应作废已排队或在途的连接恢复', async () => {
    controller.startRuntime();

    window.dispatchEvent(new Event('offline'));
    await flushMicrotasks();

    expect(deps.connectivityRecovery.cancelScheduledRecovery).toHaveBeenCalledTimes(1);
  });

  it('stopRuntime 后迟到的 Supabase connectivity 回调不应再改写同步状态或恢复链', () => {
    type ConnectivityCallback = (change: { offline: boolean; source: 'request' | 'realtime' }) => void;
    let connectivityCallback: ConnectivityCallback | null = null;
    vi.mocked(deps.supabase.onConnectivityChange).mockImplementationOnce((callback) => {
      connectivityCallback = callback as ConnectivityCallback;
      return vi.fn();
    });

    controller.setupLifecycleListeners(vi.fn());
    controller.startRuntime();
    controller.stopRuntime();

    expect(connectivityCallback).not.toBeNull();
    connectivityCallback!({ offline: false, source: 'request' });

    expect(deps.syncStateService.setOfflineMode).not.toHaveBeenCalledWith(false);
    expect(deps.connectivityRecovery.handleSupabaseConnectivityChange).not.toHaveBeenCalled();
  });

  it('stopRuntime 后迟到的 session restored 事件不应触发会话重置或 realtime 熔断恢复', () => {
    const sessionRestored$ = deps.eventBus.onSessionRestored$ as unknown as Subject<void>;

    controller.setupSyncStateListeners();
    controller.startRuntime();
    controller.stopRuntime();

    sessionRestored$.next();

    expect(deps.resetSessionExpired).not.toHaveBeenCalled();
    expect(deps.realtimePollingService.resetRealtimeCircuit).not.toHaveBeenCalled();
  });

  it('setupSyncStateListeners 重复调用不应叠加 session restored 监听或状态回调', () => {
    const sessionRestored$ = deps.eventBus.onSessionRestored$ as unknown as Subject<void>;

    controller.setupSyncStateListeners();
    controller.setupSyncStateListeners();
    controller.startRuntime();

    sessionRestored$.next();

    expect(deps.syncStateService.registerIdleChecker).toHaveBeenCalledTimes(1);
    expect(deps.syncStateService.registerSyncErrorListener).toHaveBeenCalledTimes(1);
    expect(deps.resetSessionExpired).toHaveBeenCalledTimes(1);
    expect(deps.realtimePollingService.resetRealtimeCircuit).toHaveBeenCalledTimes(1);
  });

  it('同页 session restore 应重启已停掉的 retry loop 并继续派发在线 pending queue', async () => {
    vi.useFakeTimers();
    const sessionRestored$ = deps.eventBus.onSessionRestored$ as unknown as Subject<void>;
    const retryQueue = deps.retryQueueService;
    let pendingCount = 1;
    let retryTimer: ReturnType<typeof setInterval> | null = null;

    Object.defineProperty(retryQueue, 'length', {
      configurable: true,
      get: () => pendingCount,
    });
    vi.mocked(retryQueue.startLoop).mockImplementation((intervalMs = 5000) => {
      if (retryTimer !== null) {
        clearInterval(retryTimer);
      }
      retryTimer = setInterval(() => {
        if (deps.state().isOnline && !deps.supabase.isOfflineMode() && retryQueue.length > 0) {
          void retryQueue.processQueue();
        }
      }, intervalMs);
    });
    vi.mocked(retryQueue.stopLoop).mockImplementation(() => {
      if (retryTimer !== null) {
        clearInterval(retryTimer);
        retryTimer = null;
      }
    });

    try {
      controller.setupSyncStateListeners();
      controller.startRuntime();
      retryQueue.stopLoop();
      vi.mocked(retryQueue.startLoop).mockClear();
      vi.mocked(retryQueue.processQueue).mockClear();

      sessionRestored$.next();

      expect(retryQueue.startLoop).toHaveBeenCalledOnce();
      expect(retryQueue.startLoop).toHaveBeenCalledWith(5000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(retryQueue.processQueue).toHaveBeenCalledTimes(2);

      sessionRestored$.next();
      expect(retryQueue.startLoop).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5000);
      expect(retryQueue.processQueue).toHaveBeenCalledTimes(3);

      pendingCount = 0;
      await vi.advanceTimersByTimeAsync(5000);
      expect(retryQueue.processQueue).toHaveBeenCalledTimes(3);

      pendingCount = 1;
      vi.mocked(deps.state).mockReturnValue({ isOnline: false } as ReturnType<typeof deps.state>);
      await vi.advanceTimersByTimeAsync(5000);
      expect(retryQueue.processQueue).toHaveBeenCalledTimes(3);
    } finally {
      controller.stopRuntime();
      vi.useRealTimers();
    }
  });

  it('stopRuntime 清理网络监听失败时仍应停止重试循环和 realtime runtime', () => {
    const cleanupError = new Error('remove listener failed');
    const removeEventListenerSpy = vi.spyOn(window, 'removeEventListener').mockImplementation(() => {
      throw cleanupError;
    });

    controller.startRuntime();
    try {
      expect(() => controller.stopRuntime()).not.toThrow();

      expect(deps.connectivityRecovery.stopRuntime).toHaveBeenCalledTimes(1);
      expect(deps.retryQueueService.stopLoop).toHaveBeenCalledTimes(1);
      expect(deps.realtimePollingService.teardownRuntime).toHaveBeenCalledTimes(1);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        '同步运行时网络监听清理失败，已继续停止其他运行时资源',
        cleanupError,
      );

      vi.mocked(deps.syncStateService.setOnline).mockClear();
      vi.mocked(deps.syncStateService.setOfflineMode).mockClear();
      vi.mocked(deps.connectivityRecovery.cancelScheduledRecovery).mockClear();
      vi.mocked(deps.connectivityRecovery.restoreRemoteConnectivity).mockClear();
      vi.mocked(deps.realtimePollingService.suspendTransport).mockClear();
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('offline'));

      expect(deps.syncStateService.setOnline).not.toHaveBeenCalled();
      expect(deps.syncStateService.setOfflineMode).not.toHaveBeenCalled();
      expect(deps.connectivityRecovery.cancelScheduledRecovery).not.toHaveBeenCalled();
      expect(deps.connectivityRecovery.restoreRemoteConnectivity).not.toHaveBeenCalled();
      expect(deps.realtimePollingService.suspendTransport).not.toHaveBeenCalled();
    } finally {
      removeEventListenerSpy.mockRestore();
      controller.startRuntime();
      controller.stopRuntime();
    }
  });

  it('rolls back partial runtime startup after initialization fails so startup can be retried', () => {
    const startupError = new Error('realtime runtime failed');
    vi.mocked(deps.realtimePollingService.initializeRuntime)
      .mockImplementationOnce(() => {
        throw startupError;
      });

    expect(() => controller.startRuntime()).toThrow(startupError);
    controller.startRuntime();

    expect(deps.connectivityRecovery.startRuntime).toHaveBeenCalledTimes(2);
    expect(deps.connectivityRecovery.stopRuntime).toHaveBeenCalledTimes(1);
    expect(deps.realtimePollingService.initializeRuntime).toHaveBeenCalledTimes(2);
    expect(deps.retryQueueService.startLoop).toHaveBeenCalledTimes(1);
  });

  it('rolls back partially attached network listeners when runtime startup fails during listener setup', () => {
    const startupError = new Error('offline listener unavailable');
    const originalAddEventListener = window.addEventListener.bind(window);
    const originalRemoveEventListener = window.removeEventListener.bind(window);
    vi.spyOn(window, 'addEventListener')
      .mockImplementationOnce((...args: Parameters<typeof window.addEventListener>) => {
        originalAddEventListener(...args);
      })
      .mockImplementationOnce(() => {
        throw startupError;
      });
    vi.spyOn(window, 'removeEventListener').mockImplementation((...args: Parameters<typeof window.removeEventListener>) => {
      originalRemoveEventListener(...args);
    });

    expect(() => controller.startRuntime()).toThrow(startupError);

    expect(deps.connectivityRecovery.stopRuntime).toHaveBeenCalledTimes(1);
    expect(deps.realtimePollingService.teardownRuntime).toHaveBeenCalledTimes(1);

    vi.mocked(deps.syncStateService.setOnline).mockClear();
    vi.mocked(deps.connectivityRecovery.restoreRemoteConnectivity).mockClear();
    window.dispatchEvent(new Event('online'));

    expect(deps.syncStateService.setOnline).not.toHaveBeenCalledWith(true);
    expect(deps.connectivityRecovery.restoreRemoteConnectivity).not.toHaveBeenCalled();

    controller.startRuntime();

    expect(deps.retryQueueService.startLoop).toHaveBeenCalledTimes(1);
  });

  it('exposes an explicit legacy task-upsert capability and rejects non-task identities', async () => {
    const reconcileTaskPushUnknownOutcome = vi.fn().mockResolvedValue('settled' as const);
    (deps as unknown as { reconcileTaskPushUnknownOutcome: typeof reconcileTaskPushUnknownOutcome })
      .reconcileTaskPushUnknownOutcome = reconcileTaskPushUnknownOutcome;
    controller.setupRetryQueueHandler();
    const handler = vi.mocked(deps.retryQueueService.setOperationHandler).mock.calls[0]?.[0] as
      | {
          reconcileLegacyTaskUpsertReview?: (input: {
            item: {
              type: string;
              operation: string;
              projectId?: string;
              sourceUserId?: string;
              operationId: string;
              data: { id: string };
            };
            ownerUserId: string;
            operationId: string;
            evidenceDigest: string;
          }) => Promise<{ status: string; reason?: string }>;
        }
      | undefined;
    const operationId = '00000000-0000-4000-8000-000000000404';
    const taskItem = {
      type: 'task',
      operation: 'upsert',
      projectId: 'project-1',
      sourceUserId: 'user-1',
      operationId,
      data: { id: 'task-1' },
    };

    await expect(handler!.reconcileLegacyTaskUpsertReview!({
      item: taskItem,
      ownerUserId: 'user-1',
      operationId,
      evidenceDigest: 'sha256:test',
    })).resolves.toEqual({ status: 'settled' });
    expect(reconcileTaskPushUnknownOutcome).toHaveBeenCalledWith(taskItem.data, 'project-1');

    await expect(handler!.reconcileLegacyTaskUpsertReview!({
      item: { ...taskItem, type: 'connection' },
      ownerUserId: 'user-1',
      operationId,
      evidenceDigest: 'sha256:test',
    })).resolves.toMatchObject({ status: 'unknown' });
    expect(reconcileTaskPushUnknownOutcome).toHaveBeenCalledTimes(1);
    reconcileTaskPushUnknownOutcome.mockResolvedValueOnce('replay');
    await expect(handler!.reconcileLegacyTaskUpsertReview!({
      item: taskItem,
      ownerUserId: 'user-1',
      operationId,
      evidenceDigest: 'sha256:test',
    })).resolves.toEqual({ status: 'unknown', reason: 'legacy-replay-unproven' });

    // The active queue still owns the original send attempt and uses its normal reconciliation contract.
    reconcileTaskPushUnknownOutcome.mockResolvedValueOnce('replay');
    const activeHandler = handler as RetryOperationHandler;
    await expect(activeHandler.reconcileUnknownOutcome?.(taskItem as RetryQueueItem)).resolves.toBe('replay');
  });

  it('所有未覆盖实体的 unknown outcome 都 fail closed，不会回落到 replay', async () => {
    const reconcileTaskPushUnknownOutcome = vi.fn().mockResolvedValue('replay' as const);
    (deps as unknown as { reconcileTaskPushUnknownOutcome: typeof reconcileTaskPushUnknownOutcome })
      .reconcileTaskPushUnknownOutcome = reconcileTaskPushUnknownOutcome;
    controller.setupRetryQueueHandler();
    const handler = vi.mocked(deps.retryQueueService.setOperationHandler).mock.calls[0]?.[0] as
      | RetryOperationHandler
      | undefined;
    const base = {
      id: 'queue-item', operationId: '00000000-0000-4000-8000-000000000909',
      sourceUserId: 'user-1', createdAt: Date.now(), retryCount: 1, nextRetryAt: Date.now(),
      lastFailure: { message: 'network outcome unknown', remoteOutcome: 'unknown' },
    };
    const items = [
      { ...base, type: 'project', operation: 'upsert', data: retryProject(), projectId: 'project-retry' },
      { ...base, type: 'connection', operation: 'upsert', data: { id: 'connection-1', source: 'a', target: 'b' }, projectId: 'project-retry' },
      { ...base, type: 'blackbox', operation: 'upsert', data: { id: 'blackbox-1', userId: 'user-1' } },
      { ...base, type: 'task', operation: 'delete', data: { id: 'task-1' }, projectId: 'project-retry' },
    ] as unknown as RetryQueueItem[];

    for (const item of items) {
      await expect(handler!.reconcileUnknownOutcome!(item)).resolves.toBe('unknown');
    }
    expect(reconcileTaskPushUnknownOutcome).not.toHaveBeenCalled();
  });

  it('only settles eligible online legacy upserts when the receipt verifier proves success', async () => {
    const reconcile = vi.fn().mockResolvedValueOnce('settled').mockResolvedValueOnce('replay');
    deps.reconcileCapturedLegacyUpsert = reconcile;
    controller.setupRetryQueueHandler();
    const handler = vi.mocked(deps.retryQueueService.setOperationHandler).mock.calls[0]?.[0] as RetryOperationHandler;
    const item: RetryQueueItem = {
      id: 'queue-item', operationId: '00000000-0000-4000-8000-000000000909',
      sourceUserId: 'user-1', createdAt: 1000, retryCount: 1,
      type: 'connection', operation: 'upsert', data: { id: 'connection-1' }, projectId: 'project-retry',
      lastFailure: { errorType: 'timeout', message: 'outcome unknown', recordedAt: 2000, remoteOutcome: 'unknown' },
    };

    await expect(handler.reconcileUnknownOutcome!(item)).resolves.toBe('settled');
    await expect(handler.reconcileUnknownOutcome!(item)).resolves.toBe('unknown');
    await expect(handler.reconcileUnknownOutcome!({ ...item, type: 'project' })).resolves.toBe('unknown');
    vi.mocked(deps.syncState).mockReturnValue({ ...deps.syncState(), sessionExpired: true });
    await expect(handler.reconcileUnknownOutcome!(item)).resolves.toBe('unknown');
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it('connection retry handler should require sync RPC to preserve operationId idempotency', async () => {
    controller.setupRetryQueueHandler();
    const handler = vi.mocked(deps.retryQueueService.setOperationHandler).mock.calls[0]?.[0] as
      | {
          pushConnection: (
            connection: { id: string; source: string; target: string },
            projectId: string,
            sourceUserId?: string,
            operationId?: string,
          ) => Promise<boolean>;
        }
      | undefined;
    const connection = {
      id: 'connection-retry-requires-sync-rpc',
      source: 'task-a',
      target: 'task-b',
    };
    const operationId = '00000000-0000-4000-8000-000000000303';

    expect(handler).toBeDefined();
    await handler!.pushConnection(connection, 'project-1', 'user-1', operationId);

    expect(deps.pushConnection).toHaveBeenCalledWith(
      connection,
      'project-1',
      false,
      false,
      true,
      'user-1',
      operationId,
      true,
    );
  });

  it('blackbox retry handler should persist through the durable retry facade before acknowledging', async () => {
    controller.setupBlackBoxRetryHandler();
    const handler = vi.mocked(deps.blackBoxSync.setRetryQueueHandler).mock.calls[0]?.[0] as
      | ((entry: {
          id: string;
          projectId?: string | null;
          userId?: string | null;
          content: string;
          updatedAt: string;
          syncStatus: 'pending';
        }) => Promise<boolean>)
      | undefined;
    const entry = {
      id: 'blackbox-durable-entry',
      projectId: 'project-1',
      userId: 'user-1',
      content: 'pending thought',
      updatedAt: '2026-06-27T00:00:00.000Z',
      syncStatus: 'pending' as const,
    };

    expect(handler).toBeDefined();
    const result = await handler!(entry);
    expect(result).toBe(true);

    expect(deps.addToRetryQueueDurably).toHaveBeenCalledWith(
      'blackbox',
      'upsert',
      entry,
      'project-1',
      'user-1',
    );
    expect(deps.retryQueueService.add).not.toHaveBeenCalled();
  });
});
