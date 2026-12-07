import { LocalMutationStartupRecoveryService } from './local-mutation-startup-recovery.service';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../models';
import { createMockDestroyRef } from '../test-setup.mocks';
import { ActionQueueService } from './action-queue.service';
import { ActionQueueEnqueueMutationService } from './action-queue-enqueue-mutation.service';
import { ActionQueueSyncWriterLeaseService } from './action-queue-sync-writer-lease.service';
import { ActionQueueViewStateService } from './action-queue-view-state.service';
import { ActionQueueStorageService, LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { QueueBackupService } from './queue-backup.service';
import { AuthService } from './auth.service';
import { UserSessionService } from './user-session.service';
import { createActionQueueServiceTestInjector, resetActionQueueServiceMocks } from './action-queue-service-test-harness.spec-helpers';
import { buildService, installSyncRpcClientSpecEnv } from './sync-rpc-client.service.spec-context';
import { resetBrowserNetworkSuspensionTrackingForTests } from '../utils/browser-network-suspension';
import type { TaskPayload } from './action-queue.types';

describe('task content RPC rejection retains actual durable ActionQueue evidence', () => {
  installSyncRpcClientSpecEnv();
  const owner = signal<string | null>('test-user');
  const queues: Array<{ service: ActionQueueService; destroy: () => void }> = [];
  function queue() {
    const destroy = createMockDestroyRef();
    const parent = createActionQueueServiceTestInjector(owner, destroy.destroyRef);
    const injector = Injector.create({ parent, providers: [ActionQueueService, LocalMutationStartupRecoveryService, ActionQueueEnqueueMutationService,
      ActionQueueSyncWriterLeaseService, ActionQueueViewStateService, ActionQueueStorageService,
      ActionQueueOwnerStorageService, ActionQueueSchedulerService, QueueBackupService,
      { provide: AuthService, useValue: { currentUserId: owner, captureAuthIdentityFence: () => 'test-owner-fence' } },
      { provide: UserSessionService, useValue: { getCurrentSessionGeneration: () => 1,
        isSessionContextCurrent: (generation: number, userId: string) => generation === 1 && userId === owner() } },
    ] });
    const service = runInInjectionContext(injector, () => injector.get(ActionQueueService));
    const result = { service, destroy: destroy.destroy, backup: injector.get(QueueBackupService) };
    queues.push(result);
    return result;
  }
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    resetBrowserNetworkSuspensionTrackingForTests();
    resetActionQueueServiceMocks();
    owner.set('test-user');
  });
  afterEach(() => {
    for (const current of queues.splice(0)) { current.service.reset(); current.destroy(); }
    resetBrowserNetworkSuspensionTrackingForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['local-null', 'server-rejection'] as const)('keeps %s past retry cap, through IDB reopen and export', async mode => {
    const current = queue();
    await current.service.reloadFromStorageForCurrentOwner();
    const transport = vi.fn(async (_name: string, request: unknown) => ({ data: {
      status: 'reconciliation-pending', reason: 'task_content_type_invalid',
      operation_id: (request as { operation_id: string }).operation_id,
      payload_digest: 'original-invalid-raw', replay_payload_digest: 'original-invalid-logical',
    }, error: null }));
    const rpc = buildService(transport);
    current.service.registerProcessor('task:update', async action => {
      const payload = action.payload as TaskPayload;
      await rpc.upsertTask({ operationId: action.operationId, task: payload.task, projectId: payload.projectId,
        baseUpdatedAt: payload.task.updatedAt ?? null, writeIntent: payload.writeIntent });
      return true;
    });
    const task = { id: '25000000-0000-4000-8000-000000000301', title: 'retained title',
      content: mode === 'local-null' ? null : 'original local body', stage: 1, parentId: null, order: 1,
      rank: 100, status: 'active', x: 0, y: 0, displayId: '1', createdDate: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z' } as unknown as Task;
    await current.service.enqueueDurably({ type: 'update', entityType: 'task', entityId: task.id,
      payload: { task, projectId: '25000000-0000-4000-8000-000000000302', sourceUserId: 'test-user', writeIntent: 'task_text_update' } });
    const original = structuredClone(current.service.pendingActions()[0]);
    expect(original).toBeDefined();
    const atCap = { ...original, retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES };
    await current.service.storage.persistQueueSnapshotForOwner('test-user', [atCap]);
    current.service.pendingActions.set([atCap]);
    current.service.storage.isOnline = true;
    const result = await current.service.processQueue();
    expect(result.processed).toBe(0);
    expect(result.movedToDeadLetter).toBe(0);
    if (mode === 'local-null') expect(transport).not.toHaveBeenCalled();
    else expect(transport).toHaveBeenCalledOnce();
    const pending = structuredClone(current.service.pendingActions()[0]);
    expect(pending).toMatchObject({ id: original.id, operationId: original.operationId, payload: original.payload,
      retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES, errorType: 'deferred', syncState: 'retry_scheduled' });
    expect(pending).toHaveProperty('syncReplayReconciliationRetry', expect.objectContaining({
      version: 1, ownerUserId: 'test-user', operationId: original.operationId,
    }));
    expect(await current.backup.restoreQueue('test-user')).toEqual([pending]);
    expect(current.service.storage.deadLetterQueue()).toEqual([]);
    current.service.reset(); current.destroy(); queues.splice(queues.findIndex(entry => entry.service === current.service), 1);
    localStorage.removeItem('nanoflow.action-queue.test-user');
    const reopened = queue();
    await reopened.service.reloadFromStorageForCurrentOwner();
    expect(reopened.service.pendingActions()).toEqual([pending]);
    expect(JSON.parse(reopened.service.storage.exportPendingActionsAsJson()).pendingActions).toEqual([pending]);
    expect(reopened.service.storage.deadLetterQueue()).toEqual([]);
  });
});
