import { LocalMutationStartupRecoveryService } from './local-mutation-startup-recovery.service';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { QUEUE_CONFIG, SYNC_CONFIG } from '../config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDestroyRef } from '../test-setup.mocks';
import { getRemainingBrowserNetworkResumeDelayMs, resetBrowserNetworkSuspensionTrackingForTests } from '../utils/browser-network-suspension';
import { FocusConsoleSyncService } from '../app/core/services/sync/focus-console-sync.service';
import { SessionManagerService } from '../app/core/services/sync/session-manager.service';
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
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';
import { LoggerService } from './logger.service';
import { SupabaseClientService } from './supabase-client.service';
import { SyncRpcClientService } from './sync-rpc-client.service';
import { SessionRuntimeResetRegistry } from './session-runtime-reset.service';
import { buildService, installSyncRpcClientSpecEnv, syncRpcEnv } from './sync-rpc-client.service.spec-context';
import { createActionQueueServiceTestInjector, mockLoggerService,
  resetActionQueueServiceMocks, mockSyncWriterLeaseService } from './action-queue-service-test-harness.spec-helpers';
import { getProcessor, mockActionQueueService, mockAuthService, mockSyncService,
  setupActionQueueProcessorsHarness } from './action-queue-processors.spec-helpers';
import { UserPreferencesSyncService } from '../app/core/services/sync/user-preferences-sync.service';
import type { EnqueueParams, RoutineTaskPayload, RoutineCompletionPayload, PreferencePayload } from './action-queue.types';
import { UserPreferencesBaselineStore } from './user-preferences-baseline.store';

// Real RPC parser -> Focus result mapping -> registered Focus processor -> queue
// processing/storage -> actual IndexedDB reopen. Remote transport and unrelated
// external-service dependencies are synthetic; these queue/Focus runtime layers are real.
describe('Routine/Preferences receipt reconciliation durable queue integration', () => {
  installSyncRpcClientSpecEnv();
  const owner = signal<string | null>('test-user');
  const queues: Array<{ service: ActionQueueService; destroy: () => void }> = [];
  const focusServices: FocusConsoleSyncService[] = [];

  function createQueue() {
    const destroyRef = createMockDestroyRef();
    const base = createActionQueueServiceTestInjector(owner, destroyRef.destroyRef);
    const injector = Injector.create({ parent: base, providers: [
      ActionQueueService, LocalMutationStartupRecoveryService, ActionQueueEnqueueMutationService, ActionQueueSyncWriterLeaseService,
      ActionQueueViewStateService, ActionQueueStorageService, ActionQueueOwnerStorageService,
      ActionQueueSchedulerService, QueueBackupService,
      { provide: AuthService, useValue: { currentUserId: owner,
        captureAuthIdentityFence: () => 'auth:' + owner() } },
      { provide: UserSessionService, useValue: { getCurrentSessionGeneration: () => 1,
        isSessionContextCurrent: (generation: number, userId: string) =>
          generation === 1 && userId === owner() } },
    ] });
    const service = runInInjectionContext(injector, () => injector.get(ActionQueueService));
    const entry = { service, destroy: destroyRef.destroy };
    queues.push(entry);
    return { ...entry, backup: injector.get(QueueBackupService), scheduler: injector.get(ActionQueueSchedulerService) };
  }

  function attachFocusPipeline(queue: ActionQueueService, transport: (name: string, payload: unknown) =>
    Promise<{ data: unknown; error: null }>) {
    syncRpcEnv().syncRpcEnabled = true;
    const rpc = buildService((name, payload) => {
      const response = transport(name, payload);
      return Object.assign(response, { abortSignal: () => response });
    });
    const auth = { currentUserId: owner, sessionInitialized: () => true,
      authState: () => ({ isCheckingSession: false }), runtimeState: () => 'ready',
      peekPersistedSessionIdentity: () => ({ userId: owner() }) };
    const injector = Injector.create({ providers: [FocusConsoleSyncService, UserPreferencesSyncService,
      { provide: UserPreferencesBaselineStore, useValue: { read: vi.fn(async () => null), save: vi.fn(async () => undefined) } },
      { provide: SyncRpcClientService, useValue: rpc },
      { provide: AuthService, useValue: auth },
      { provide: SupabaseClientService, useValue: { isConfigured: true, client: () => ({}) } },
      { provide: LoggerService, useValue: mockLoggerService },
      { provide: SessionManagerService, useValue: { isSessionExpiredError: () => false } },
      { provide: SessionRuntimeResetRegistry, useValue: { register: () => () => undefined } },
    ] });
    const focus = runInInjectionContext(injector, () => injector.get(FocusConsoleSyncService));
    focusServices.push(focus);
    setupActionQueueProcessorsHarness();
    mockAuthService.currentUserId.mockImplementation(() => owner());
    const preferences = runInInjectionContext(injector, () => injector.get(UserPreferencesSyncService));
    mockSyncService.upsertRoutineTask.mockImplementation(focus.upsertRoutineTask.bind(focus));
    mockSyncService.incrementRoutineCompletion.mockImplementation(focus.incrementRoutineCompletion.bind(focus));
    mockSyncService.saveUserPreferences.mockImplementation(preferences.saveUserPreferences.bind(preferences));
    for (const key of ['routine-task:update', 'routine-completion:create', 'preference:update']) {
      queue.registerProcessor(key, getProcessor(key));
    }
  }


  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    resetBrowserNetworkSuspensionTrackingForTests();
    resetActionQueueServiceMocks();
    owner.set('test-user');
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  afterEach(() => {
    for (const entry of queues.splice(0)) { entry.service.reset(); entry.destroy(); }
    for (const focus of focusServices.splice(0)) focus.ngOnDestroy();
    resetBrowserNetworkSuspensionTrackingForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['routine-task', 'legacy_receipt_identity_unproven'], ['routine-task', 'operation_in_progress'],
    ['routine-completion', 'legacy_receipt_identity_unproven'], ['routine-completion', 'operation_in_progress'],
    ['preference', 'legacy_receipt_identity_unproven'], ['preference', 'operation_in_progress'],
  ] as const)('keeps %s / %s past the retry cap across IDB reopen and escape export', async (entityType, reason) => {
    const first = createQueue();
    await first.service.reloadFromStorageForCurrentOwner();
    const transport = vi.fn(async (_name: string, request: unknown) => ({ data: {
      status: 'reconciliation-pending', reason,
      operation_id: (request as { operation_id: string }).operation_id,
      payload_digest: 'incoming-raw', existing_payload_digest: null, replay_payload_digest: 'incoming-logical',
    }, error: null }));
    attachFocusPipeline(first.service, transport);
    const entityId = entityType === 'preference' ? 'test-user' : '00000000-0000-4000-8000-00000000f002';
    const payload = entityType === 'preference'
      ? { preferences: { theme: 'default' as const }, baseUpdatedAt: null, sourceUserId: 'test-user', userId: 'test-user' }
      : entityType === 'routine-completion'
        ? { completion: { completionId: entityId, routineId: '00000000-0000-4000-8000-00000000f003', userId: 'test-user', dateKey: '2026-12-01' }, sourceUserId: 'test-user' }
        : { routineTask: { routineId: entityId, title: 'original local intent', triggerCondition: 'any-blank-period' as const, maxTimesPerDay: 1, isEnabled: true, updatedAt: '2026-12-01T00:00:00Z' }, sourceUserId: 'test-user', userId: 'test-user' };
    const command: EnqueueParams = entityType === 'preference'
      ? { type: 'update', entityType, entityId, payload: payload as PreferencePayload }
      : entityType === 'routine-completion'
        ? { type: 'create', entityType, entityId, payload: payload as RoutineCompletionPayload }
        : { type: 'update', entityType, entityId, payload: payload as RoutineTaskPayload };
    const id = await first.service.enqueueDurably(command);
    expect(id).not.toBe('');
    const originalAction = structuredClone(first.service.pendingActions()[0]);
    const atBudget = { ...originalAction, retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES };
    await first.service.storage.persistQueueSnapshotForOwner('test-user', [atBudget]);
    first.service.pendingActions.set([atBudget]);
    first.service.storage.isOnline = true;
    const outcome = await first.service.processQueue();
    expect(transport).toHaveBeenCalledOnce();
    expect(outcome.processed).toBe(0);
    expect(outcome.movedToDeadLetter).toBe(0);
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
    const pending = first.service.pendingActions()[0];
    expect(pending).toMatchObject({ id, operationId: originalAction.operationId, payload,
      retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES, syncState: 'retry_scheduled', errorType: 'deferred' });
    expect(first.service.storage.deadLetterQueue()).toEqual([]);
    expect(await first.backup.restoreQueue('test-user')).toEqual([pending]);
    const audit = new DataSafetyAuditPersistence().loadForExport('test-user');
    expect(audit.lastWriteExplain).toMatchObject({ operationId: originalAction.operationId,
      rpcResult: { status: 'reconciliation-pending', reason, payloadDigest: 'incoming-raw',
        existingPayloadDigest: null, replayPayloadDigest: 'incoming-logical' } });
    first.service.reset(); first.destroy(); queues.splice(queues.findIndex(entry => entry.service === first.service), 1);
    localStorage.removeItem('nanoflow.action-queue.test-user');
    const reopened = createQueue();
    await reopened.service.reloadFromStorageForCurrentOwner();
    expect(reopened.service.pendingActions()).toEqual([pending]);
    const exported = JSON.parse(reopened.service.storage.exportPendingActionsAsJson());
    expect(exported.pendingActions).toEqual([pending]);
    expect(exported.deadLetterQueue).toEqual([]);
    attachFocusPipeline(reopened.service, transport);
    reopened.service.storage.isOnline = true;
    await reopened.service.processQueue();
    expect(transport).toHaveBeenCalledOnce();
    expect((transport.mock.calls[0][1] as { operation_id: string }).operation_id).toBe(originalAction.operationId);
    expect(reopened.service.pendingActions()[0]).toMatchObject({ id, operationId: originalAction.operationId,
      payload, retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES, errorType: 'deferred' });
    expect(reopened.service.storage.deadLetterQueue()).toEqual([]);
  });

  async function advanceQueueClock(milliseconds: number, settle: () => Promise<unknown>): Promise<void> {
    let remaining = milliseconds;
    do {
      const step = Math.min(QUEUE_CONFIG.RETRY_BASE_DELAY, remaining);
      await vi.advanceTimersByTimeAsync(step);
      // IndexedDB uses real event-loop callbacks. Await the actual queue promise after
      // each timer step so the virtual clock cannot outrun durable settlement.
      await settle();
      remaining -= step;
    } while (remaining > 0);
  }

  it.each(['routine-task', 'preference'] as const)(
    'slow-polls immutable %s reconciliation with the real scheduler, including IDB reopen', async entityType => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
      const first = createQueue();
      await first.service.reloadFromStorageForCurrentOwner();
      const transport = vi.fn(async (_name: string, request: unknown) => ({ data: {
        status: 'reconciliation-pending', reason: 'legacy_receipt_identity_unproven',
        operation_id: (request as { operation_id: string }).operation_id,
        payload_digest: 'incoming-raw', existing_payload_digest: null, replay_payload_digest: 'incoming-logical',
      }, error: null }));
      attachFocusPipeline(first.service, transport);
      const command: EnqueueParams = entityType === 'preference'
        ? { type: 'update', entityType, entityId: 'test-user', payload: {
          preferences: { theme: 'default' }, baseUpdatedAt: null, sourceUserId: 'test-user', userId: 'test-user',
        } }
        : { type: 'update', entityType, entityId: '00000000-0000-4000-8000-00000000f004', payload: {
          routineTask: { routineId: '00000000-0000-4000-8000-00000000f004', title: 'original local intent',
            triggerCondition: 'any-blank-period', maxTimesPerDay: 1, isEnabled: true,
            updatedAt: '2026-12-01T00:00:00Z' }, sourceUserId: 'test-user', userId: 'test-user',
        } };
      await first.service.enqueueDurably(command);
      const original = structuredClone(first.service.pendingActions()[0]);
      first.service.storage.isOnline = true;
      const schedule = vi.spyOn(first.scheduler, 'scheduleRetry');
      const process = vi.spyOn(first.service, 'processQueue');
      await first.service.processQueue();
      await advanceQueueClock(60_000, () => Promise.all(process.mock.results.map(result => result.value)));
      expect(transport, 'immutable legacy evidence must not poll once per second').toHaveBeenCalledTimes(1);
      expect(schedule).toHaveBeenLastCalledWith(SYNC_CONFIG.POLLING_INTERVAL, expect.any(Function));
      await advanceQueueClock(SYNC_CONFIG.POLLING_INTERVAL - 60_000, () => Promise.all(process.mock.results.map(result => result.value)));
      expect(transport).toHaveBeenCalledTimes(2);
      expect(first.service.pendingActions()[0]).toMatchObject({
        id: original.id, operationId: original.operationId,
        payload: original.payload, retryCount: 0, errorType: 'deferred',
      });
      expect(owner()).toBe('test-user');
      expect(first.service.storage.deadLetterQueue()).toEqual([]);
      const pending = structuredClone(first.service.pendingActions()[0]);
      expect(await first.backup.restoreQueue('test-user')).toEqual([pending]);
      first.service.reset(); first.destroy(); queues.splice(queues.findIndex(entry => entry.service === first.service), 1);
      localStorage.removeItem('nanoflow.action-queue.test-user');
      const reopened = createQueue();
      await reopened.service.reloadFromStorageForCurrentOwner();
      expect(reopened.service.pendingActions()).toEqual([pending]);
      expect(JSON.parse(reopened.service.storage.exportPendingActionsAsJson()).pendingActions).toEqual([pending]);
      // Reopen must preserve the persisted slow-poll deadline. Automatic and environment
      // triggers cannot turn immutable evidence back into a hot loop; explicit manual
      // sync is the only path allowed to inspect the retained operation early.
      attachFocusPipeline(reopened.service, transport);
      reopened.service.storage.isOnline = true;
      const reopenedProcess = vi.spyOn(reopened.service, 'processQueue');
      reopened.service.storage.scheduleRetry(0);
      await advanceQueueClock(0, () => Promise.all(reopenedProcess.mock.results.map(result => result.value)));
      expect(transport).not.toHaveBeenCalled();
      expect(reopened.service.pendingActions()[0]).toHaveProperty('syncReplayReconciliationRetry',
        expect.objectContaining({ version: 1, ownerUserId: 'test-user', operationId: original.operationId }));
      await reopened.service.processQueue();
      await advanceQueueClock(60_000, () => Promise.all(reopenedProcess.mock.results.map(result => result.value)));
      expect(transport, 'reopen must not reset the persisted slow-poll deadline').not.toHaveBeenCalled();
      await reopened.service.processQueue({ trigger: 'manual' });
      expect(transport, 'explicit manual sync must inspect the retained operation before its automatic deadline').toHaveBeenCalledTimes(1);
      reopened.service.storage.setupNetworkListeners();
      window.dispatchEvent(new Event('online'));
      await advanceQueueClock(getRemainingBrowserNetworkResumeDelayMs() + 50,
        () => Promise.all(reopenedProcess.mock.results.map(result => result.value)));
      expect(transport, 'online recovery must not bypass the persisted automatic reconciliation deadline').toHaveBeenCalledTimes(1);
      const persistedDeadline = (reopened.service.pendingActions()[0] as {
        syncReplayReconciliationRetry?: { nextAutomaticAttemptAt?: number };
      }).syncReplayReconciliationRetry?.nextAutomaticAttemptAt;
      expect(persistedDeadline).toEqual(expect.any(Number));
      await advanceQueueClock(Math.max(0, (persistedDeadline ?? 0) - Date.now()),
        () => Promise.all(reopenedProcess.mock.results.map(result => result.value)));
      expect(transport, 'the exact persisted automatic deadline must trigger the slow poll').toHaveBeenCalledTimes(2);
      await reopened.service.processQueue({ trigger: 'manual' });
      expect(transport, 'manual sync remains independently usable before the next deadline').toHaveBeenCalledTimes(3);
      expect(reopened.service.pendingActions()[0]).toMatchObject({
        id: original.id, operationId: original.operationId,
        payload: original.payload, retryCount: 0, errorType: 'deferred',
      });
      for (const [, request] of transport.mock.calls) {
        expect(request).toMatchObject({ operation_id: original.operationId });
      }
      expect(owner()).toBe('test-user');
      expect(reopened.service.storage.deadLetterQueue()).toEqual([]);
    },
  );

  it('retries an in-progress operation at the existing short interval without consuming budget', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const queue = createQueue();
    await queue.service.reloadFromStorageForCurrentOwner();
    const transport = vi.fn(async (_name: string, request: unknown) => ({ data: {
      status: 'reconciliation-pending', reason: 'operation_in_progress',
      operation_id: (request as { operation_id: string }).operation_id,
    }, error: null }));
    attachFocusPipeline(queue.service, transport);
    await queue.service.enqueueDurably({ type: 'update', entityType: 'preference', entityId: 'test-user', payload: {
      preferences: { theme: 'default' }, baseUpdatedAt: null, sourceUserId: 'test-user', userId: 'test-user',
    } });
    const original = structuredClone(queue.service.pendingActions()[0]);
    queue.service.storage.isOnline = true;
    const process = vi.spyOn(queue.service, 'processQueue');
    await queue.service.processQueue();
    await advanceQueueClock(5 * QUEUE_CONFIG.RETRY_BASE_DELAY, () => Promise.all(process.mock.results.map(result => result.value)));
    expect(transport).toHaveBeenCalledTimes(6);
    expect(queue.service.pendingActions()[0]).toMatchObject({ id: original.id,
      operationId: original.operationId, payload: original.payload, retryCount: 0, errorType: 'deferred' });
    expect(owner()).toBe('test-user');
    expect(queue.service.storage.deadLetterQueue()).toEqual([]);
  });


  it('does not let a busy operation pull legacy reconciliation into its short timer', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const queue = createQueue();
    await queue.service.reloadFromStorageForCurrentOwner();
    const transport = vi.fn(async (name: string, request: unknown) => ({ data: {
      status: 'reconciliation-pending',
      reason: name.includes('routine') ? 'legacy_receipt_identity_unproven' : 'operation_in_progress',
      operation_id: (request as { operation_id: string }).operation_id,
    }, error: null }));
    attachFocusPipeline(queue.service, transport);
    await queue.service.enqueueDurably({ type: 'update', entityType: 'routine-task',
      entityId: '00000000-0000-4000-8000-00000000f005', payload: {
        routineTask: { routineId: '00000000-0000-4000-8000-00000000f005', title: 'retained immutable intent',
          triggerCondition: 'any-blank-period', maxTimesPerDay: 1, isEnabled: true, updatedAt: '2026-12-01T00:00:00Z' },
        sourceUserId: 'test-user', userId: 'test-user',
      } });
    await queue.service.enqueueDurably({ type: 'update', entityType: 'preference', entityId: 'test-user', payload: {
      preferences: { theme: 'default' }, baseUpdatedAt: null, sourceUserId: 'test-user', userId: 'test-user',
    } });
    queue.service.storage.isOnline = true;
    const process = vi.spyOn(queue.service, 'processQueue');
    await queue.service.processQueue();
    await advanceQueueClock(60_000, () => Promise.all(process.mock.results.map(result => result.value)));
    expect(transport.mock.calls.filter(([name]) => name.includes('routine'))).toHaveLength(1);
    expect(transport.mock.calls.filter(([name]) => !name.includes('routine'))).toHaveLength(61);
  });

});
