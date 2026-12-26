import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { runInInjectionContext } from '@angular/core';

import { SYNC_CONFIG } from '../../../../config/sync.config';
import { createMockDestroyRef } from '../../../../test-setup.mocks';
import { ActionQueueService } from '../../../../services/action-queue.service';
import type {
  EnqueueParams,
  QueuedAction,
  RetryQueueSupersessionReservation,
} from '../../../../services/action-queue.types';
import {
  ActionQueueRetrySupersessionController,
  type ActionQueueRetrySupersessionControllerOptions,
} from '../../../../services/action-queue-retry-supersession.controller';
import {
  mockQueueBackupService,
  mockQueueBackupState,
  mockRetryQueueService,
  mockSyncWriterLeaseService,
  resetActionQueueServiceMocks,
} from '../../../../services/action-queue-service-test-harness.spec-helpers';
import {
  RetryQueueActionQueueSupersessionController,
} from './retry-queue-action-queue-supersession.controller';
import {
  createRetryQueueActionQueueSupersessionBridge,
  createSupersessionActionQueueTestInjector,
  createSupersessionLease,
  currentSupersessionIdentity,
  registerEmptyRetrySelectionSupersessionSpecs,
} from './retry-queue-operation-id-replay.spec-helpers';
import type { RetryQueueItem } from './retry-queue.types';
import type { SyncWriterLeaseCapability } from '../../../../services/sync-writer-lease.service';
import { createTask } from './retry-queue-test-data.spec-helpers';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';

const OWNER = 'owner-a';
const planValues = {
  parentId: null,
  stage: 1,
  order: 0,
  rank: 500,
  x: 0,
  y: 0,
  shortId: null,
  deletedAt: null,
  parkingMeta: null,
};
const ENTITY_ID = '10000000-0000-4000-8000-000000000001';
const ACTION_ID = '10000000-0000-4000-8000-000000000002';
const ACTION_OPERATION_ID = '10000000-0000-4000-8000-000000000003';
const RETRY_ID = '10000000-0000-4000-8000-000000000004';
const RETRY_OPERATION_ID = '10000000-0000-4000-8000-000000000005';
const TOKEN = '10000000-0000-4000-8000-000000000006';
const MEMBER_TASK_ID = '10000000-0000-4000-8000-000000000011';
const OTHER_TASK_ID = '10000000-0000-4000-8000-000000000012';
const MANIFEST_CONNECTION_ID = '10000000-0000-4000-8000-000000000013';

function reservation(): RetryQueueSupersessionReservation {
  return {
    token: TOKEN,
    ownerUserId: OWNER,
    entityType: 'task',
    entityId: ENTITY_ID,
    actionId: ACTION_ID,
    actionOperationId: ACTION_OPERATION_ID,
    retryItems: [{ id: RETRY_ID, operationId: RETRY_OPERATION_ID }],
  };
}

function retryItem(): RetryQueueItem {
  return {
    id: RETRY_ID,
    type: 'task',
    operation: 'upsert',
    data: { id: ENTITY_ID } as RetryQueueItem['data'],
    projectId: 'project-a',
    retryCount: 0,
    createdAt: 1,
    sourceUserId: OWNER,
    operationId: RETRY_OPERATION_ID,
    actionQueueSupersessions: [reservation()],
  };
}

function reservationForItem(item: Pick<RetryQueueItem, 'id' | 'operationId'>): RetryQueueSupersessionReservation {
  return { ...reservation(), retryItems: [{ id: item.id, operationId: item.operationId }] };
}

function action(): QueuedAction {
  return {
    id: ACTION_ID,
    operationId: ACTION_OPERATION_ID,
    type: 'update',
    entityType: 'task',
    entityId: ENTITY_ID,
    payload: { task: { id: ENTITY_ID }, projectId: 'project-a' } as QueuedAction['payload'],
    timestamp: 1,
    retryCount: 0,
    retryQueueSupersessions: [reservation()],
  };
}

function structuralKeepChildrenAction(overrides: {
  owner?: string | null;
  projectId?: string;
  memberTaskId?: string;
  keepChildren?: unknown;
} = {}): QueuedAction {
  const projectId = overrides.projectId ?? 'project-a';
  return {
    id: '10000000-0000-4000-8000-000000000014',
    operationId: '10000000-0000-4000-8000-000000000015',
    type: 'delete',
    entityType: 'task',
    entityId: '10000000-0000-4000-8000-000000000016',
    payload: {
      taskId: '10000000-0000-4000-8000-000000000016',
      projectId,
      sourceUserId: overrides.owner === undefined ? OWNER : overrides.owner ?? undefined,
      structureKeepChildren: overrides.keepChildren ?? {
        version: 1,
        kind: 'keep-children',
        projectId,
        deletedTaskId: '10000000-0000-4000-8000-000000000016',
        members: [{
          taskId: overrides.memberTaskId ?? MEMBER_TASK_ID,
          pre: planValues,
          post: planValues,
        }],
        connectionIds: [MANIFEST_CONNECTION_ID],
      },
    },
  } as unknown as QueuedAction;
}

function untaggedTaskItem(taskId = MEMBER_TASK_ID, projectId = 'project-a'): RetryQueueItem {
  return {
    id: '10000000-0000-4000-8000-000000000017',
    type: 'task',
    operation: 'upsert',
    data: { id: taskId } as RetryQueueItem['data'],
    projectId,
    retryCount: 0,
    createdAt: 1,
    sourceUserId: OWNER,
    operationId: '10000000-0000-4000-8000-000000000018',
  };
}

function untaggedConnectionItem(connectionId = MANIFEST_CONNECTION_ID): RetryQueueItem {
  return {
    id: '10000000-0000-4000-8000-000000000020',
    type: 'connection',
    operation: 'upsert',
    data: { id: connectionId } as RetryQueueItem['data'],
    projectId: 'project-a',
    retryCount: 0,
    createdAt: 1,
    sourceUserId: OWNER,
    operationId: '10000000-0000-4000-8000-000000000021',
  };
}

function enableSupersessionHarness(harness: RetryQueueServiceSpecHarness): void {
  harness.setOnline(true);
  harness.authServiceMock.currentUserId.mockReturnValue(OWNER);
  harness.syncWriterLeaseMock.isFeatureEnabled.mockReturnValue(true);
  harness.syncWriterLeaseMock.requestLease.mockResolvedValue({
    tabId: 'tab-test',
    lockName: 'nanoflow-sync:test:owner-a:__global__',
    mode: 'idb-lease' as const,
    signal: new AbortController().signal,
    release: vi.fn(async () => undefined),
  });
  vi.spyOn(
    harness.service as unknown as { saveToStorageImmediate(): Promise<boolean> },
    'saveToStorageImmediate',
  ).mockResolvedValue(true);
}

async function createLoadedRetryQueueHarness(clearLocalStorage = true) {
  vi.restoreAllMocks();
  const harness = createRetryQueueServiceSpecHarness({ clearLocalStorage, useRealLoadFromStorage: true });
  harness.initDbSpy.mockRestore();
  harness.loadFromStorageSpy.mockRestore();
  harness.authServiceMock.currentUserId.mockReturnValue(OWNER);
  await (harness.service as unknown as { loadFromStorage(): Promise<void> }).loadFromStorage();
  return harness;
}

async function runRegisteredProcessorCase(actionCount: number): Promise<string[]> {
  localStorage.clear();
  vi.clearAllMocks();
  resetActionQueueServiceMocks();
  Object.defineProperty(navigator, 'onLine', {
    value: false,
    writable: true,
    configurable: true,
  });
  mockQueueBackupState.recordFound = true;
  const retryQueueMethods = mockRetryQueueService as unknown as Record<string, unknown>;
  const queueBackupMethods = mockQueueBackupService as unknown as Record<string, unknown>;
  const previousRetrySupersessionMethods = {
    configureActionQueueSupersessionBridge:
      retryQueueMethods.configureActionQueueSupersessionBridge,
    inspectActionQueueSupersessionTargets:
      retryQueueMethods.inspectActionQueueSupersessionTargets,
    reserveActionQueueSupersession: retryQueueMethods.reserveActionQueueSupersession,
    settleActionQueueSupersessions: retryQueueMethods.settleActionQueueSupersessions,
  };
  const previousRestoreQueueSnapshot = queueBackupMethods.restoreQueueSnapshot;
  const events: string[] = [];
  let leaseSequence = 0;
  const updateQueueStrictly = vi.fn(async (
    _ownerUserId: string,
    updater: (queue: QueuedAction[]) => QueuedAction[],
  ) => {
    const previous = mockQueueBackupState.persistedQueue;
    const next = updater(previous);
    const previousTokens = previous.flatMap(current => current.retryQueueSupersessions ?? []);
    const nextTokens = next.flatMap(current => current.retryQueueSupersessions ?? []);
    if (nextTokens.length > previousTokens.length) {
      events.push('b-reserved');
    } else if (nextTokens.length < previousTokens.length) {
      const settled = previous.find(current =>
        current.retryQueueSupersessions?.length
        && !next.find(candidate => candidate.id === current.id)?.retryQueueSupersessions?.length);
      events.push(`b-settled:${settled?.entityId}`);
    }
    mockQueueBackupState.persistedQueue = next;
    mockQueueBackupState.recordFound = true;
    return { status: 'committed' as const, queue: next };
  });
  const strictUpdateDescriptor = Object.getOwnPropertyDescriptor(
    mockQueueBackupService,
    'updateQueueStrictly',
  );
  Object.defineProperty(mockQueueBackupService, 'updateQueueStrictly', {
    configurable: true,
    get: () => updateQueueStrictly,
  });
  Object.assign(mockQueueBackupService, {
    restoreQueueSnapshot: vi.fn(async () => ({
      recordFound: true,
      actions: mockQueueBackupState.persistedQueue,
      savedAt: 'now',
    })),
  });
  Object.assign(mockRetryQueueService, {
    configureActionQueueSupersessionBridge: vi.fn(),
    inspectActionQueueSupersessionTargets: vi.fn((current: QueuedAction) => ({
      status: 'ready',
      retryItems: [{ id: current.entityId, operationId: RETRY_OPERATION_ID }],
    })),
    reserveActionQueueSupersession: vi.fn(async (current: RetryQueueSupersessionReservation) => {
      events.push(`reserve:${current.entityId}`);
      return true;
    }),
    settleActionQueueSupersessions: vi.fn(async (current: QueuedAction) => {
      events.push(`settle:${current.entityId}`);
      return true;
    }),
  });
  mockSyncWriterLeaseService.isFeatureEnabled.mockReturnValue(true);
  mockSyncWriterLeaseService.requestLease.mockImplementation(async () => {
    leaseSequence += 1;
    const sequence = leaseSequence;
    events.push(`lease-acquire:${sequence}`);
    return {
      tabId: `tab-${sequence}`,
      lockName: `global-${sequence}`,
      mode: 'idb-lease' as const,
      signal: new AbortController().signal,
      release: vi.fn(async () => { events.push(`lease-release:${sequence}`); }),
    };
  });
  const { destroyRef, destroy } = createMockDestroyRef();
  const injector = createSupersessionActionQueueTestInjector(OWNER, destroyRef);
  const service = runInInjectionContext(injector, () => injector.get(ActionQueueService));
  try {
    await service.reloadFromStorageForCurrentOwner();
    await vi.waitFor(() => expect(service.getCurrentOwnerStorageLoadState()).toBe('loaded'));
    events.length = 0;
    leaseSequence = 0;
    mockSyncWriterLeaseService.requestLease.mockClear();
    service.storage.isOnline = false;
    const actions: EnqueueParams[] = Array.from({ length: actionCount }, (_value, index) => {
      const task = createTask(`registered-${actionCount}-${index}`);
      return {
        type: 'update',
        entityType: 'task',
        entityId: task.id,
        operationId: `10000000-0000-4000-8000-00000000002${index}`,
        payload: { task, projectId: 'project-a' },
      };
    });
    if (actionCount === 1) {
      await service.enqueueDurably(actions[0]);
    } else {
      await service.enqueueManyDurably(actions);
    }
    service.registerProcessor('task:update', async current => {
      events.push(`processor:${current.entityId}`);
      return true;
    });
    service.storage.isOnline = true;
    await service.processQueue();
    for (const current of actions) {
      expect(events.indexOf(`settle:${current.entityId}`))
        .toBeLessThan(events.indexOf(`b-settled:${current.entityId}`));
      expect(events.indexOf(`b-settled:${current.entityId}`))
        .toBeLessThan(events.indexOf(`processor:${current.entityId}`));
    }
    expect(events.indexOf('lease-release:1')).toBeLessThan(events.indexOf('lease-acquire:2'));
    return events;
  } finally {
    service.reset();
    destroy();
    Object.assign(mockRetryQueueService, previousRetrySupersessionMethods);
    Object.assign(mockQueueBackupService, {
      restoreQueueSnapshot: previousRestoreQueueSnapshot,
    });
    if (strictUpdateDescriptor) {
      Object.defineProperty(mockQueueBackupService, 'updateQueueStrictly', strictUpdateDescriptor);
    }
  }
}

describe('registered ActionQueue processor supersession ordering', () => {
  it.each([
    ['single', 1],
    ['batch', 2],
  ] as const)('orders %s reservation and settlement before processor dispatch', async (_label, count) => {
    const events = await runRegisteredProcessorCase(count);
    const reservations = events.filter(event => event.startsWith('reserve:'));

    expect(reservations).toHaveLength(count);
    expect(events.indexOf(reservations.at(-1) ?? '')).toBeLessThan(events.indexOf('b-reserved'));
  });
});

describe('RetryQueue / ActionQueue supersession boundary', () => {
  it('defers a reserved retry item when the exact B token is durable', async () => {
    const clearOrphans = vi.fn().mockResolvedValue(true);
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, [action()]),
      clearOrphanReservations: clearOrphans,
    });

    await expect(controller.beforeReplay(retryItem(), createSupersessionLease())).resolves.toBe('defer');
    const untagged = retryItem();
    delete untagged.actionQueueSupersessions;
    await expect(controller.beforeReplay(untagged, createSupersessionLease())).resolves.toBe('defer');
    expect(clearOrphans).not.toHaveBeenCalled();
  });

  it('clears an orphan only after authoritative absence under the live lease', async () => {
    const clearOrphans = vi.fn().mockResolvedValue(true);
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, []),
      clearOrphanReservations: clearOrphans,
    });
    const handle = createSupersessionLease();
    const successor = {
      ...retryItem(),
      id: '10000000-0000-4000-8000-000000000008',
      operationId: '10000000-0000-4000-8000-000000000007',
    };

    await expect(controller.beforeReplay(successor, handle)).resolves.toBe('proceed-after-clear');
    expect(clearOrphans).toHaveBeenCalledWith(successor, [TOKEN], handle.signal);
  });

  it('treats unavailable or unloaded ActionQueue storage as unknown', async () => {
    const unavailable = createRetryQueueActionQueueSupersessionBridge(OWNER, null);
    unavailable.isOwnerStorageLoaded = vi.fn(() => false);
    const clearOrphans = vi.fn().mockResolvedValue(true);
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => unavailable,
      clearOrphanReservations: clearOrphans,
    });

    await expect(controller.beforeReplay(retryItem(), createSupersessionLease())).resolves.toBe('defer');
    expect(clearOrphans).not.toHaveBeenCalled();
  });

  it('fails closed on memory-only or aborted leases', async () => {
    const clearOrphans = vi.fn().mockResolvedValue(true);
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, []),
      clearOrphanReservations: clearOrphans,
    });
    const memoryOnly = { ...createSupersessionLease(), mode: 'memory-only' as const };
    const aborted = new AbortController();
    aborted.abort();

    await expect(controller.beforeReplay(retryItem(), memoryOnly)).resolves.toBe('defer');
    await expect(controller.beforeReplay(
      retryItem(), createSupersessionLease(aborted.signal),
    )).resolves.toBe('defer');
    expect(clearOrphans).not.toHaveBeenCalled();
  });

  it('uses authoritative IDB selection while excluding the same operationId', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const harness = await createLoadedRetryQueueHarness();
    try {
      const task = createTask('same-operation');
      task.id = ENTITY_ID;
      harness.service.add(
        'task',
        'upsert',
        task,
        'project-a',
        OWNER,
        undefined,
        'task_full_upsert',
        undefined,
        RETRY_OPERATION_ID,
      );
      expect(await harness.service.persistNow()).toBe(true);

      expect(await harness.service.inspectActionQueueSupersessionTargets({
        entityType: 'task',
        entityId: ENTITY_ID,
        operationId: RETRY_OPERATION_ID,
      }, OWNER, new AbortController().signal)).toEqual({ status: 'ready', retryItems: [] });
      const retryIdentity = { id: harness.service.getItems()[0].id, operationId: RETRY_OPERATION_ID };
      (harness.service as unknown as { queue: RetryQueueItem[] }).queue = [];
      expect(await harness.service.inspectActionQueueSupersessionTargets({
        entityType: 'task', entityId: ENTITY_ID, operationId: ACTION_OPERATION_ID,
      }, OWNER, new AbortController().signal))
        .toEqual({ status: 'ready', retryItems: [retryIdentity] });
      let identityChecks = 0;
      harness.service.configureActionQueueSupersessionBridge(
        createRetryQueueActionQueueSupersessionBridge(OWNER, [], () => ++identityChecks === 1),
      );
      expect(await harness.service.inspectActionQueueSupersessionTargets({
        entityType: 'task', entityId: ENTITY_ID, operationId: ACTION_OPERATION_ID,
      }, OWNER, new AbortController().signal)).toEqual({ status: 'unknown' });
    } finally {
      await harness.teardown();
      vi.unstubAllGlobals();
    }
  });

  it('restores a durable reservation, defers for B, then clears an orphan before replay', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const first = await createLoadedRetryQueueHarness();
    const task = createTask('supersession-restart');
    task.id = ENTITY_ID;
    first.service.add(
      'task',
      'upsert',
      task,
      'project-a',
      OWNER,
      undefined,
      'task_full_upsert',
      undefined,
      RETRY_OPERATION_ID,
    );
    expect(await first.service.persistNow()).toBe(true);
    const durableReservation = reservationForItem(first.service.getItems()[0]);
    expect(await first.service.reserveActionQueueSupersession(
      durableReservation,
      new AbortController().signal,
    )).toBe(true);
    await first.teardown();

    const restarted = await createLoadedRetryQueueHarness(false);
    restarted.syncWriterLeaseMock.isFeatureEnabled.mockReturnValue(true);
    restarted.syncWriterLeaseMock.requestLease.mockResolvedValue({
      tabId: 'tab-restart',
      lockName: 'global-owner-a',
      mode: 'idb-lease',
      signal: new AbortController().signal,
      release: restarted.releaseLeaseMock,
    });
    restarted.setOnline(true);
    const durableAction = action();
    durableAction.retryQueueSupersessions = [durableReservation];
    restarted.service.configureActionQueueSupersessionBridge(
      createRetryQueueActionQueueSupersessionBridge(OWNER, [durableAction]),
    );

    expect(restarted.service.getItems()[0]?.actionQueueSupersessions).toEqual([durableReservation]);
    await restarted.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
    expect(restarted.handler.pushTask).not.toHaveBeenCalled();
    expect(restarted.service.getItems()[0]?.retryCount).toBe(0);

    restarted.service.configureActionQueueSupersessionBridge(
      createRetryQueueActionQueueSupersessionBridge(OWNER, []),
    );
    const orphanReplay = await restarted.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
    expect(orphanReplay.processed).toBe(1);
    expect(restarted.service.getItems()[0]?.actionQueueSupersessions).toBeUndefined();
    expect(restarted.handler.pushTask).toHaveBeenCalledOnce();
    const { displayId: _displayId, ...persistedTask } = task;
    expect(restarted.handler.pushTask).toHaveBeenCalledWith(
      persistedTask,
      'project-a',
      OWNER,
      'task_full_upsert',
      RETRY_OPERATION_ID,
    );
    await restarted.teardown();
    vi.unstubAllGlobals();
  });

  it('clears a proven orphan from an expired item and archives it without replay', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const harness = await createLoadedRetryQueueHarness();
    const { service, handler, syncWriterLeaseMock } = harness;
    harness.setOnline(true);
    syncWriterLeaseMock.isFeatureEnabled.mockReturnValue(true);
    syncWriterLeaseMock.requestLease.mockResolvedValue(createSupersessionLease());
    service.configureActionQueueSupersessionBridge(createRetryQueueActionQueueSupersessionBridge(OWNER, []));
    let clock: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const task = createTask('expired-orphan');
      task.id = ENTITY_ID;
      service.add('task', 'upsert', task, 'project-a', OWNER, undefined, 'task_full_upsert', undefined, RETRY_OPERATION_ID);
      const original = service.getItems()[0];
      expect(await service.persistNow()).toBe(true);
      expect(await service.reserveActionQueueSupersession(
        reservationForItem(original), new AbortController().signal,
      )).toBe(true);

      clock = vi.spyOn(Date, 'now').mockReturnValue(original.createdAt + SYNC_CONFIG.MAX_RETRY_ITEM_AGE + 1);
      const cleanup = await service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
      expect(cleanup.completed).toBe(false);
      expect(service.getItems()).toEqual([expect.objectContaining({ operationId: RETRY_OPERATION_ID })]);
      expect(service.getItems()[0].actionQueueSupersessions).toBeUndefined();
      expect(handler.pushTask).not.toHaveBeenCalled();

      const archiveWrite = vi.spyOn(service as unknown as {
        persistTerminalRetryEvidence(item: RetryQueueItem, reason: string): Promise<boolean>;
      }, 'persistTerminalRetryEvidence').mockResolvedValueOnce(false);
      const pending = await service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
      expect(pending).toMatchObject({ completed: false, remaining: 1 });
      expect(service.getItems()[0]).toMatchObject({ id: original.id, data: original.data });
      expect(handler.pushTask).not.toHaveBeenCalled();
      archiveWrite.mockRestore();

      const settled = await service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
      expect(settled).toMatchObject({ completed: true, remaining: 0, remoteSuccessCount: 0 });
      expect(service.getItems()).toHaveLength(0);
      expect(handler.pushTask).not.toHaveBeenCalled();
      const archive = JSON.parse(localStorage.getItem('nanoflow.retry-queue.legacy-review.' + OWNER) ?? '[]');
      expect(archive).toContainEqual(expect.objectContaining({
        reason: 'expired',
        item: expect.objectContaining({
          id: original.id,
          operationId: original.operationId,
          sourceUserId: OWNER,
          data: original.data,
        }),
      }));
      const restarted = await createLoadedRetryQueueHarness(false);
      try {
        expect(restarted.service.getItems()).toHaveLength(0);
        expect(localStorage.getItem('nanoflow.retry-queue.legacy-review.' + OWNER)).not.toBeNull();
      } finally {
        await restarted.teardown();
      }
    } finally {
      clock?.mockRestore();
      await harness.teardown();
      vi.unstubAllGlobals();
    }
  });

  it('retains a refreshed successor until B settles its historical reservation', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const harness = await createLoadedRetryQueueHarness();
    try {
      const task = createTask('supersession-refresh');
      task.id = ENTITY_ID;
      harness.service.add(
        'task', 'upsert', task, 'project-a', OWNER, undefined,
        'task_full_upsert', undefined, RETRY_OPERATION_ID,
      );
      expect(await harness.service.persistNow()).toBe(true);
      const original = harness.service.getItems()[0];
      const durableReservation = reservationForItem(original);
      expect(await harness.service.reserveActionQueueSupersession(
        durableReservation,
        new AbortController().signal,
      )).toBe(true);

      const selectWinner = harness.service as unknown as {
        selectRetryQueueEntityWinner(left: RetryQueueItem, right: RetryQueueItem): RetryQueueItem;
      };
      const deleteSuccessor = {
        ...harness.service.getItems()[0],
        id: '10000000-0000-4000-8000-000000000008',
        operation: 'delete' as const,
        operationId: '10000000-0000-4000-8000-000000000007',
        actionQueueSupersessions: undefined,
        createdAt: Date.now() + 1,
      };
      expect(selectWinner.selectRetryQueueEntityWinner(harness.service.getItems()[0], deleteSuccessor))
        .toEqual(expect.objectContaining({ id: deleteSuccessor.id, actionQueueSupersessions: [durableReservation] }));

      const refreshedOperationId = '10000000-0000-4000-8000-000000000007';
      const refreshedTask = { ...task, title: 'Task supersession refresh successor' };
      expect(harness.service.add(
        'task', 'upsert', refreshedTask, 'project-a', OWNER, undefined,
        'task_full_upsert', undefined, refreshedOperationId,
      )).toBe(true);
      expect(await harness.service.persistNow()).toBe(true);
      expect(harness.service.getItems()[0]).toEqual(expect.objectContaining({
        id: original.id,
        operationId: refreshedOperationId,
        actionQueueSupersessions: [durableReservation],
      }));

      const durableAction = action();
      durableAction.retryQueueSupersessions = [durableReservation];
      harness.service.configureActionQueueSupersessionBridge(
        createRetryQueueActionQueueSupersessionBridge(OWNER, [durableAction]),
      );
      harness.syncWriterLeaseMock.isFeatureEnabled.mockReturnValue(true);
      harness.syncWriterLeaseMock.requestLease.mockResolvedValue(createSupersessionLease());
      harness.setOnline(true);
      await harness.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
      expect(harness.handler.pushTask).not.toHaveBeenCalled();

      const persistNow = vi.spyOn(harness.service, 'persistNow').mockResolvedValueOnce(false);
      expect(await harness.service.settleActionQueueSupersessions(
        durableAction,
        new AbortController().signal,
      )).toBe(false);
      expect(harness.service.getItems()[0]?.actionQueueSupersessions).toEqual([durableReservation]);
      persistNow.mockRestore();
      expect(await harness.service.settleActionQueueSupersessions(
        durableAction,
        new AbortController().signal,
      )).toBe(true);
      expect(harness.service.getItems()[0]?.operationId).toBe(refreshedOperationId);
      expect(harness.service.getItems()[0]?.actionQueueSupersessions).toBeUndefined();
      harness.service.configureActionQueueSupersessionBridge(
        createRetryQueueActionQueueSupersessionBridge(OWNER, []),
      );
      await harness.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
      expect(harness.handler.pushTask).toHaveBeenCalledWith(
        expect.objectContaining({ title: refreshedTask.title }),
        'project-a', OWNER, 'task_full_upsert', refreshedOperationId,
      );
    } finally {
      await harness.teardown();
      vi.unstubAllGlobals();
    }
  });
  it('defers an untagged member task while its keep-children plan is durable', async () => {
    const clearOrphans = vi.fn().mockResolvedValue(true);
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, [structuralKeepChildrenAction()]),
      clearOrphanReservations: clearOrphans,
    });

    await expect(controller.beforeReplay(untaggedTaskItem(), createSupersessionLease()))
      .resolves.toBe('defer-entity');
    await expect(controller.beforeReplay(untaggedTaskItem(OTHER_TASK_ID), createSupersessionLease()))
      .resolves.toBe('proceed');
    await expect(controller.beforeReplay(untaggedTaskItem(MEMBER_TASK_ID, 'project-b'), createSupersessionLease()))
      .resolves.toBe('proceed');
    expect(clearOrphans).not.toHaveBeenCalled();
  });

  it('defers a manifest connection replay and leaves foreign owners alone', async () => {
    const foreignOwnerController = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(
        OWNER,
        [structuralKeepChildrenAction({ owner: 'owner-b' })],
      ),
      clearOrphanReservations: vi.fn().mockResolvedValue(true),
    });
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, [structuralKeepChildrenAction()]),
      clearOrphanReservations: vi.fn().mockResolvedValue(true),
    });

    await expect(controller.beforeReplay(untaggedConnectionItem(), createSupersessionLease()))
      .resolves.toBe('defer-entity');
    await expect(controller.beforeReplay(untaggedConnectionItem('connection-other'), createSupersessionLease()))
      .resolves.toBe('proceed');
    await expect(foreignOwnerController.beforeReplay(untaggedConnectionItem(), createSupersessionLease()))
      .resolves.toBe('proceed');
  });

  it('defers a fenced successor before clearing its orphan reservation', async () => {
    const clearOrphans = vi.fn().mockResolvedValue(true);
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, [
        structuralKeepChildrenAction({ memberTaskId: ENTITY_ID }),
      ]),
      clearOrphanReservations: clearOrphans,
    });
    const successor = {
      ...retryItem(),
      id: '10000000-0000-4000-8000-000000000008',
      operationId: '10000000-0000-4000-8000-000000000007',
    };

    await expect(controller.beforeReplay(successor, createSupersessionLease())).resolves.toBe('defer-entity');
    expect(clearOrphans).not.toHaveBeenCalled();
  });

  it('parks a task replay without project receipt as an entity fence', async () => {
    const item = untaggedTaskItem();
    delete item.projectId;
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, []),
      clearOrphanReservations: vi.fn().mockResolvedValue(true),
    });

    await expect(controller.beforeReplay(item, createSupersessionLease())).resolves.toBe('defer-entity');
  });

  it('re-checks the structural fence after an awaited unknown-outcome reconciliation', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    try {
      harness.setOnline(true);
      harness.authServiceMock.currentUserId.mockReturnValue(OWNER);
      harness.syncWriterLeaseMock.isFeatureEnabled.mockReturnValue(true);
      harness.syncWriterLeaseMock.requestLease.mockResolvedValue({
        tabId: 'tab-test',
        lockName: 'nanoflow-sync:test:owner-a:__global__',
        mode: 'idb-lease' as const,
        signal: new AbortController().signal,
        release: vi.fn(async () => undefined),
      });
      vi.spyOn(
        harness.service as unknown as { saveToStorageImmediate(): Promise<boolean> },
        'saveToStorageImmediate',
      ).mockResolvedValue(true);

      const task = createTask('fence-after-reconcile');
      let fenceVisible = false;
      const bridge = createRetryQueueActionQueueSupersessionBridge(OWNER, []);
      bridge.restoreQueueSnapshot = vi.fn(async () => ({
        recordFound: true,
        actions: fenceVisible ? [structuralKeepChildrenAction({ memberTaskId: task.id })] : [],
        savedAt: 'now',
      }));
      harness.service.configureActionQueueSupersessionBridge(bridge);
      harness.handler.reconcileUnknownOutcome = vi.fn(async () => {
        fenceVisible = true;
        return 'replay' as const;
      });
      harness.service.add(
        'task',
        'upsert',
        task,
        'project-a',
        OWNER,
        undefined,
        'task_full_upsert',
        undefined,
        '10000000-0000-4000-8000-000000000019',
        { errorType: 'TimeoutError', message: 'timeout', remoteOutcome: 'unknown', recordedAt: 1 },
      );

      await harness.service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });

      expect(harness.handler.reconcileUnknownOutcome).toHaveBeenCalledTimes(1);
      expect(harness.handler.pushTask).not.toHaveBeenCalled();
      expect(harness.service.getItems()).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ id: task.id }), retryCount: 0 }),
      ]);
    } finally {
      await harness.teardown();
      vi.restoreAllMocks();
    }
  });
  it('defers an entity covered by a legacy owner-less structural plan', async () => {
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, [
        structuralKeepChildrenAction({ owner: null }),
      ]),
      clearOrphanReservations: vi.fn().mockResolvedValue(true),
    });

    await expect(controller.beforeReplay(untaggedTaskItem(MEMBER_TASK_ID), createSupersessionLease()))
      .resolves.toBe('defer-entity');
    await expect(controller.beforeReplay(untaggedTaskItem(OTHER_TASK_ID), createSupersessionLease()))
      .resolves.toBe('proceed');
  });

  it('fails closed when an owner-less structural plan cannot be enumerated', async () => {
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, [
        structuralKeepChildrenAction({ owner: null, keepChildren: 'corrupt' }),
      ]),
      clearOrphanReservations: vi.fn().mockResolvedValue(true),
    });

    await expect(controller.beforeReplay(untaggedTaskItem(OTHER_TASK_ID), createSupersessionLease()))
      .resolves.toBe('defer-project');
  });

  it('uses the plan scope when the envelope receipt is unusable', async () => {
    for (const envelopeProjectId of [undefined, null, '', '   ', 42, {}]) {
      const action = structuralKeepChildrenAction();
      const payload = {
        ...(action.payload as unknown as Record<string, unknown>),
        projectId: envelopeProjectId,
      };
      const controller = new RetryQueueActionQueueSupersessionController({
        getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, [
          { ...action, payload } as unknown as QueuedAction,
        ]),
        clearOrphanReservations: vi.fn().mockResolvedValue(true),
      });

      await expect(controller.beforeReplay(untaggedTaskItem(MEMBER_TASK_ID, 'project-a'), createSupersessionLease()))
        .resolves.toBe('defer-entity');
      await expect(controller.beforeReplay(untaggedTaskItem(OTHER_TASK_ID, 'project-a'), createSupersessionLease()))
        .resolves.toBe('proceed');
      await expect(controller.beforeReplay(untaggedTaskItem(OTHER_TASK_ID, 'project-b'), createSupersessionLease()))
        .resolves.toBe('proceed');
    }
  });

  it('parks every project when no structural scope is provable', async () => {
    const action = structuralKeepChildrenAction({ projectId: '' });
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, [action]),
      clearOrphanReservations: vi.fn().mockResolvedValue(true),
    });

    for (const projectId of ['project-a', 'project-b']) {
      await expect(controller.beforeReplay(untaggedTaskItem(OTHER_TASK_ID, projectId), createSupersessionLease()))
        .resolves.toBe('defer-project');
    }
  });
  it('drains unrelated entities while a known entity fence parks only its item', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    try {
      enableSupersessionHarness(harness);
      const fenced = createTask('fenced-entity');
      const unrelated = createTask('unrelated-entity');
      const bridge = createRetryQueueActionQueueSupersessionBridge(OWNER, [
        structuralKeepChildrenAction({ memberTaskId: fenced.id }),
      ]);
      harness.service.configureActionQueueSupersessionBridge(bridge);
      harness.service.add('task', 'upsert', fenced, 'project-a', OWNER, undefined, 'task_full_upsert', undefined,
        '10000000-0000-4000-8000-000000000022');
      harness.service.add('task', 'upsert', unrelated, 'project-a', OWNER, undefined, 'task_full_upsert', undefined,
        '10000000-0000-4000-8000-000000000023');

      const slice = await harness.service.processQueueSlice({ maxItems: 10, maxDurationMs: 1000 });

      expect(harness.handler.pushTask).toHaveBeenCalledTimes(1);
      expect(harness.handler.pushTask).toHaveBeenCalledWith(
        expect.objectContaining({ id: unrelated.id }),
        'project-a', OWNER, 'task_full_upsert', '10000000-0000-4000-8000-000000000023',
      );
      expect(harness.service.getItems()).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ id: fenced.id }), retryCount: 0 }),
      ]);
      expect(slice.completed).toBe(false);

      bridge.restoreQueueSnapshot = vi.fn(async () => ({ recordFound: true, actions: [], savedAt: 'now' }));
      await harness.service.processQueueSlice({ maxItems: 10, maxDurationMs: 1000 });

      expect(harness.handler.pushTask).toHaveBeenCalledTimes(2);
      expect(harness.handler.pushTask).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: fenced.id }),
        'project-a', OWNER, 'task_full_upsert', '10000000-0000-4000-8000-000000000022',
      );
      expect(harness.service.getItems()).toEqual([]);
    } finally {
      await harness.teardown();
      vi.restoreAllMocks();
    }
  });

  it('parks an ambiguous project without starving another project', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    try {
      enableSupersessionHarness(harness);
      const blocked = createTask('ambiguous-project-task');
      const sibling = createTask('ambiguous-project-sibling');
      const other = createTask('other-project-task');
      const bridge = createRetryQueueActionQueueSupersessionBridge(OWNER, [
        structuralKeepChildrenAction({ projectId: 'project-a', keepChildren: 'corrupt' }),
      ]);
      harness.service.configureActionQueueSupersessionBridge(bridge);
      harness.service.add('task', 'upsert', blocked, 'project-a', OWNER, undefined, 'task_full_upsert', undefined,
        '10000000-0000-4000-8000-000000000024');
      harness.service.add('task', 'upsert', sibling, 'project-a', OWNER, undefined, 'task_full_upsert', undefined,
        '10000000-0000-4000-8000-000000000025');
      harness.service.add('task', 'upsert', other, 'project-b', OWNER, undefined, 'task_full_upsert', undefined,
        '10000000-0000-4000-8000-000000000026');

      await harness.service.processQueueSlice({ maxItems: 10, maxDurationMs: 1000 });

      expect(harness.handler.pushTask).toHaveBeenCalledTimes(1);
      expect(harness.handler.pushTask).toHaveBeenCalledWith(
        expect.objectContaining({ id: other.id }),
        'project-b', OWNER, 'task_full_upsert', '10000000-0000-4000-8000-000000000026',
      );
      expect(harness.service.getItems().map(item => item.data.id)).toEqual([blocked.id, sibling.id]);

      bridge.restoreQueueSnapshot = vi.fn(async () => ({ recordFound: true, actions: [], savedAt: 'now' }));
      await harness.service.processQueueSlice({ maxItems: 10, maxDurationMs: 1000 });

      expect(harness.handler.pushTask).toHaveBeenCalledTimes(3);
      expect(harness.service.getItems()).toEqual([]);
    } finally {
      await harness.teardown();
      vi.restoreAllMocks();
    }
  });

  it('keeps the whole-slice stop when the global supersession gate is unavailable', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    try {
      harness.setOnline(true);
      harness.authServiceMock.currentUserId.mockReturnValue(OWNER);
      harness.syncWriterLeaseMock.isFeatureEnabled.mockReturnValue(false);
      harness.service.configureActionQueueSupersessionBridge(
        createRetryQueueActionQueueSupersessionBridge(OWNER, []),
      );
      harness.service.add('task', 'upsert', createTask('global-gate-a'), 'project-a', OWNER,
        undefined, 'task_full_upsert', undefined, '10000000-0000-4000-8000-000000000027');
      harness.service.add('task', 'upsert', createTask('global-gate-b'), 'project-b', OWNER,
        undefined, 'task_full_upsert', undefined, '10000000-0000-4000-8000-000000000028');

      const slice = await harness.service.processQueueSlice({ maxItems: 10, maxDurationMs: 1000 });

      expect(harness.handler.pushTask).not.toHaveBeenCalled();
      expect(harness.service.getItems()).toHaveLength(2);
      expect(slice.completed).toBe(false);
    } finally {
      await harness.teardown();
      vi.restoreAllMocks();
    }
  });
  it('parks both observed scopes when the structural envelope and plan project disagree', async () => {
    const action = structuralKeepChildrenAction();
    const payload = action.payload as unknown as Record<string, unknown>;
    (payload.structureKeepChildren as Record<string, unknown>).projectId = 'project-b';
    const controller = new RetryQueueActionQueueSupersessionController({
      getBridge: () => createRetryQueueActionQueueSupersessionBridge(OWNER, [action]),
      clearOrphanReservations: vi.fn().mockResolvedValue(true),
    });

    await expect(controller.beforeReplay(untaggedTaskItem(MEMBER_TASK_ID, 'project-a'), createSupersessionLease()))
      .resolves.toBe('defer-entity');
    await expect(controller.beforeReplay(untaggedTaskItem(MEMBER_TASK_ID, 'project-b'), createSupersessionLease()))
      .resolves.toBe('defer-entity');
    await expect(controller.beforeReplay(untaggedTaskItem(MEMBER_TASK_ID, 'project-c'), createSupersessionLease()))
      .resolves.toBe('proceed');
  });
});

describe('ActionQueue cross-queue supersession orchestration', () => {
  registerEmptyRetrySelectionSupersessionSpecs(OWNER, action);
  registerEmptyRetrySelectionSupersessionSpecs(OWNER, () => ({
    ...action(),
    entityType: 'preference',
    entityId: OWNER,
    payload: { sourceUserId: OWNER, userId: OWNER, preferences: { theme: 'ocean' } },
  }));

  it('rejects same-token RetryQueue identity drift after B commit and releases after readback', async () => {
    const events: string[] = [];
    const handle = createSupersessionLease();
    handle.release = vi.fn(async () => { events.push('release'); });
    let storedQueue: QueuedAction[] = [];
    const controller = new ActionQueueRetrySupersessionController({ ...currentSupersessionIdentity,
      getCurrentOwnerUserId: () => OWNER,
      getQueueGeneration: () => 3,
      isQueueContextCurrent: () => true,
      isOwnerStorageLoaded: () => true,
      acquireWriterLease: vi.fn(async () => handle),
      restoreQueueSnapshot: vi.fn(async () => {
        events.push('readback');
        return { recordFound: true, actions: storedQueue, savedAt: 'now' };
      }),
      persistQueueMutationStrictlyForOwner: vi.fn<
        ActionQueueRetrySupersessionControllerOptions['persistQueueMutationStrictlyForOwner']
      >(async (_owner, updater) => {
        storedQueue = updater(storedQueue).map(current => ({
          ...current,
          retryQueueSupersessions: current.retryQueueSupersessions?.map(value => ({
            ...value,
            retryItems: [{ id: RETRY_ID, operationId: ACTION_OPERATION_ID }],
          })),
        }));
        events.push('b-commit');
        return { status: 'committed', queue: storedQueue };
      }),
      inspectRetryTargets: () => ({
        status: 'ready',
        retryItems: [{ id: RETRY_ID, operationId: RETRY_OPERATION_ID }],
      }),
      reserveRetrySupersession: vi.fn(async () => {
        events.push('reservation-commit');
        return true;
      }),
      settleRetrySupersessions: vi.fn().mockResolvedValue(true),
      applyPersistedCurrentOwnerQueue: vi.fn(),
      warn: vi.fn(),
    });
    const queued = action();
    delete queued.retryQueueSupersessions;
    let candidateIds: string[] = [];

    const result = await controller.persistMutation({
      ownerUserId: OWNER,
      mutateQueue: queue => {
        candidateIds = [queued.id];
        return [...queue.filter(current => current.id !== queued.id), queued];
      },
      getCandidateActionIds: () => candidateIds,
      persistWithoutSupersession: vi.fn().mockResolvedValue(null),
    });

    expect(events.indexOf('reservation-commit')).toBeLessThan(events.indexOf('b-commit'));
    expect(events.indexOf('b-commit')).toBeLessThan(events.lastIndexOf('readback'));
    expect(events.lastIndexOf('readback')).toBeLessThan(events.indexOf('release'));
    expect(result).toBeNull();
  });

  it('reserves every batch retry identity before the single B commit', async () => {
    const events: string[] = [];
    const handle = createSupersessionLease();
    handle.release = vi.fn(async () => { events.push('release'); });
    const first = action();
    delete first.retryQueueSupersessions;
    const second: QueuedAction = {
      ...action(),
      id: '10000000-0000-4000-8000-000000000012',
      entityId: '10000000-0000-4000-8000-000000000011',
      operationId: '10000000-0000-4000-8000-000000000013',
    };
    delete second.retryQueueSupersessions;
    let storedQueue: QueuedAction[] = [];
    const controller = new ActionQueueRetrySupersessionController({ ...currentSupersessionIdentity,
      getCurrentOwnerUserId: () => OWNER,
      getQueueGeneration: () => 5,
      isQueueContextCurrent: () => true,
      isOwnerStorageLoaded: () => true,
      acquireWriterLease: vi.fn(async () => handle),
      restoreQueueSnapshot: vi.fn(async () => ({
        recordFound: true,
        actions: storedQueue,
        savedAt: 'now',
      })),
      persistQueueMutationStrictlyForOwner: vi.fn<
        ActionQueueRetrySupersessionControllerOptions['persistQueueMutationStrictlyForOwner']
      >(async (_owner, updater) => {
        storedQueue = updater(storedQueue);
        events.push('b-commit');
        return { status: 'committed', queue: storedQueue };
      }),
      inspectRetryTargets: current => ({
        status: 'ready',
        retryItems: [{
          id: current.id === first.id ? RETRY_ID : '10000000-0000-4000-8000-000000000014',
          operationId: current.id === first.id
            ? RETRY_OPERATION_ID
            : '10000000-0000-4000-8000-000000000015',
        }],
      }),
      reserveRetrySupersession: vi.fn(async current => {
        events.push(`reserve:${current.actionId}`);
        return true;
      }),
      settleRetrySupersessions: vi.fn(),
      applyPersistedCurrentOwnerQueue: vi.fn(),
      warn: vi.fn(),
    });

    const result = await controller.persistMutation({
      ownerUserId: OWNER,
      mutateQueue: () => [first, second],
      getCandidateActionIds: () => [first.id, second.id],
      persistWithoutSupersession: vi.fn(),
    });

    expect(events).toEqual([
      `reserve:${first.id}`,
      `reserve:${second.id}`,
      'b-commit',
      'release',
    ]);
    expect(result?.every(current => current.retryQueueSupersessions?.length === 1)).toBe(true);
  });

  it('retains reservations and returns null when B persistence fails', async () => {
    const handle = createSupersessionLease();
    const queued = action();
    delete queued.retryQueueSupersessions;
    const reserveRetrySupersession = vi.fn().mockResolvedValue(true);
    const persistQueueMutationStrictlyForOwner = vi.fn()
      .mockResolvedValue({ status: 'storage-failed' });
    const controller = new ActionQueueRetrySupersessionController({ ...currentSupersessionIdentity,
      getCurrentOwnerUserId: () => OWNER,
      getQueueGeneration: () => 6,
      isQueueContextCurrent: () => true,
      isOwnerStorageLoaded: () => true,
      acquireWriterLease: vi.fn(async () => handle),
      restoreQueueSnapshot: vi.fn(async () => ({
        recordFound: true,
        actions: [],
        savedAt: 'now',
      })),
      persistQueueMutationStrictlyForOwner,
      inspectRetryTargets: () => ({
        status: 'ready',
        retryItems: [{ id: RETRY_ID, operationId: RETRY_OPERATION_ID }],
      }),
      reserveRetrySupersession,
      settleRetrySupersessions: vi.fn(),
      applyPersistedCurrentOwnerQueue: vi.fn(),
      warn: vi.fn(),
    });

    await expect(controller.persistMutation({
      ownerUserId: OWNER,
      mutateQueue: () => [queued],
      getCandidateActionIds: () => [queued.id],
      persistWithoutSupersession: vi.fn(),
    })).resolves.toBeNull();
    expect(reserveRetrySupersession).toHaveBeenCalledOnce();
    expect(persistQueueMutationStrictlyForOwner).toHaveBeenCalledOnce();
    expect(handle.release).toHaveBeenCalledOnce();
  });

  it.each(['queue', 'session', 'auth'] as const)(
    'does not commit B after %s drift across reservation', async drift => {
    const handle = createSupersessionLease();
    let queueCurrent = true;
    let sessionGeneration = 1;
    let authFence = 'auth-a';
    const persistQueueMutationStrictlyForOwner = vi.fn();
    const queued = action();
    delete queued.retryQueueSupersessions;
    const controller = new ActionQueueRetrySupersessionController({ ...currentSupersessionIdentity,
      getCurrentOwnerUserId: () => OWNER,
      getQueueGeneration: () => 7,
      isQueueContextCurrent: () => queueCurrent,
      getSessionGeneration: () => sessionGeneration,
      captureAuthFence: () => authFence,
      isSessionContextCurrent: generation => generation === sessionGeneration,
      isOwnerStorageLoaded: () => true,
      acquireWriterLease: vi.fn(async () => handle),
      restoreQueueSnapshot: vi.fn(async () => ({
        recordFound: true,
        actions: [],
        savedAt: 'now',
      })),
      persistQueueMutationStrictlyForOwner,
      inspectRetryTargets: () => ({
        status: 'ready',
        retryItems: [{ id: RETRY_ID, operationId: RETRY_OPERATION_ID }],
      }),
      reserveRetrySupersession: vi.fn(async () => {
        if (drift === 'queue') queueCurrent = false;
        if (drift === 'session') sessionGeneration += 1;
        if (drift === 'auth') authFence = 'auth-b';
        return true;
      }),
      settleRetrySupersessions: vi.fn(),
      applyPersistedCurrentOwnerQueue: vi.fn(),
      warn: vi.fn(),
    });

    await expect(controller.persistMutation({
      ownerUserId: OWNER,
      mutateQueue: () => [queued],
      getCandidateActionIds: () => [queued.id],
      persistWithoutSupersession: vi.fn(),
    })).resolves.toBeNull();
    expect(persistQueueMutationStrictlyForOwner).not.toHaveBeenCalled();
    expect(handle.release).toHaveBeenCalledOnce();
  });

  it('settles RetryQueue evidence before clearing B for processor dispatch', async () => {
    const events: string[] = [];
    let storedQueue = [action()];
    const applyPersistedCurrentOwnerQueue = vi.fn();
    const controller = new ActionQueueRetrySupersessionController({ ...currentSupersessionIdentity,
      getCurrentOwnerUserId: () => OWNER,
      getQueueGeneration: () => 4,
      isQueueContextCurrent: () => true,
      isOwnerStorageLoaded: () => true,
      acquireWriterLease: vi.fn(),
      restoreQueueSnapshot: vi.fn(async () => ({
        recordFound: true,
        actions: storedQueue,
        savedAt: 'now',
      })),
      persistQueueMutationStrictlyForOwner: vi.fn<
        ActionQueueRetrySupersessionControllerOptions['persistQueueMutationStrictlyForOwner']
      >(async (_owner, updater) => {
        storedQueue = updater(storedQueue);
        events.push('b-settled');
        return { status: 'committed', queue: storedQueue };
      }),
      inspectRetryTargets: vi.fn(),
      reserveRetrySupersession: vi.fn(),
      settleRetrySupersessions: vi.fn(async () => {
        events.push('retry-settled');
        return true;
      }),
      applyPersistedCurrentOwnerQueue,
      warn: vi.fn(),
    });

    const settled = await controller.settleBeforeProcessing(
      action(),
      OWNER,
      4,
      new AbortController().signal,
    );

    expect(events).toEqual(['retry-settled', 'b-settled']);
    expect(settled?.retryQueueSupersessions).toBeUndefined();
    expect(applyPersistedCurrentOwnerQueue).toHaveBeenCalledWith(storedQueue);
  });

  it('refuses a reservation when the live candidate payload drifted from inspected evidence', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const harness = await createLoadedRetryQueueHarness();
    try {
      const task = createTask('supersession-expected-evidence');
      task.id = ENTITY_ID;
      harness.service.add(
        'task', 'upsert', task, 'project-a', OWNER, undefined,
        'task_full_upsert', undefined, RETRY_OPERATION_ID,
      );
      expect(await harness.service.persistNow()).toBe(true);
      const original = structuredClone(harness.service.getItems()[0]);
      const drifted = structuredClone(original);
      drifted.data = { ...drifted.data, title: 'changed after inspection' };
      const durableReservation = reservationForItem(original);
      const signal = new AbortController().signal;

      expect(await harness.service.reserveActionQueueSupersession(
        durableReservation, signal, [drifted],
      )).toBe(false);
      expect(harness.service.getItems()[0]?.actionQueueSupersessions).toBeUndefined();

      expect(await harness.service.reserveActionQueueSupersession(
        durableReservation, signal, [original],
      )).toBe(true);
      expect(harness.service.getItems()[0]?.actionQueueSupersessions).toEqual([durableReservation]);
    } finally {
      await harness.teardown();
      vi.unstubAllGlobals();
    }
  });

  it('does not clear B when RetryQueue settlement is not durable', async () => {
    const persistQueueMutationStrictlyForOwner = vi.fn();
    const controller = new ActionQueueRetrySupersessionController({ ...currentSupersessionIdentity,
      getCurrentOwnerUserId: () => OWNER,
      getQueueGeneration: () => 8,
      isQueueContextCurrent: () => true,
      isOwnerStorageLoaded: () => true,
      acquireWriterLease: vi.fn(),
      restoreQueueSnapshot: vi.fn(),
      persistQueueMutationStrictlyForOwner,
      inspectRetryTargets: vi.fn(),
      reserveRetrySupersession: vi.fn(),
      settleRetrySupersessions: vi.fn().mockResolvedValue(false),
      applyPersistedCurrentOwnerQueue: vi.fn(),
      warn: vi.fn(),
    });

    await expect(controller.settleBeforeProcessing(
      action(),
      OWNER,
      8,
      new AbortController().signal,
    )).resolves.toBeNull();
    expect(persistQueueMutationStrictlyForOwner).not.toHaveBeenCalled();
  });
  it('preserves both copies when an older mirror is missing a committed reservation', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const harness = await createLoadedRetryQueueHarness();
    try {
      const task = createTask('reservation-mirror-drift');
      task.id = ENTITY_ID;
      harness.service.add(
        'task', 'upsert', task, 'project-a', OWNER, undefined, 'task_full_upsert', undefined, RETRY_OPERATION_ID,
      );
      expect(await harness.service.persistNow()).toBe(true);
      const original = harness.service.getItems()[0];
      const first = reservationForItem(original);
      const signal = new AbortController().signal;
      expect(await harness.service.reserveActionQueueSupersession(first, signal)).toBe(true);
      const mirrorKey = 'nanoflow.retry-queue';
      const mirror = JSON.parse(localStorage.getItem(mirrorKey)!);
      delete mirror.items[0].actionQueueSupersessions;
      const olderMirror = JSON.stringify(mirror);
      localStorage.setItem(mirrorKey, olderMirror);

      const storage = harness.service as unknown as {
        initDb(): Promise<IDBDatabase>;
        readPersistedItems(db: IDBDatabase): Promise<RetryQueueItem[]>;
      };
      const db = await storage.initDb();
      for (let attempt = 0; attempt < 2; attempt++) {
        const newer = { ...first, token: crypto.randomUUID(), actionId: crypto.randomUUID(),
          actionOperationId: crypto.randomUUID() };
        expect(await harness.service.reserveActionQueueSupersession(newer, signal)).toBe(false);
      }

      expect(harness.service.getItems()[0].actionQueueSupersessions).toEqual([first]);
      expect((await storage.readPersistedItems(db))[0].actionQueueSupersessions).toEqual([first]);
      expect(localStorage.getItem(mirrorKey)).toBe(olderMirror);
    } finally {
      await harness.teardown();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the LS mirror missing and IDB unchanged when a reserve persist fails', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const harness = await createLoadedRetryQueueHarness();
    try {
      const task = createTask('reserve-fallback');
      task.id = ENTITY_ID;
      harness.service.add(
        'task', 'upsert', task, 'project-a', OWNER, undefined, 'task_full_upsert', undefined, RETRY_OPERATION_ID,
      );
      expect(await harness.service.persistNow()).toBe(true);
      const item = harness.service.getItems()[0];
      expect(item.actionQueueSupersessions).toBeUndefined();
      localStorage.clear();

      const saveToIdb = vi.spyOn(
        harness.service as unknown as { saveToIdb: (db: IDBDatabase) => Promise<boolean> },
        'saveToIdb',
      ).mockResolvedValueOnce(false);
      try {
        await expect(harness.service.reserveActionQueueSupersession(
          reservationForItem(item),
          new AbortController().signal,
        )).resolves.toBe(false);
      } finally {
        saveToIdb.mockRestore();
      }

      expect(localStorage.getItem('nanoflow.retry-queue')).toBeNull();
      // The in-memory view keeps the attempted reservation for a later retry; only
      // the durable evidence must stay untouched.
      expect(harness.service.getItems()[0].actionQueueSupersessions).toBeDefined();
    } finally {
      await harness.teardown();
    }

    const restarted = await createLoadedRetryQueueHarness(false);
    try {
      expect(restarted.service.getItems()).toHaveLength(1);
      expect(restarted.service.getItems()[0].actionQueueSupersessions).toBeUndefined();
    } finally {
      await restarted.teardown();
      vi.unstubAllGlobals();
    }
  });

  it('validates an explicit writer lease capability before any active ActionQueue lease', async () => {
    const activeLease = createSupersessionLease();
    const capabilityLease = createSupersessionLease();
    const capability = {
      lockName: capabilityLease.lockName,
      signal: capabilityLease.signal,
    } as SyncWriterLeaseCapability;
    const acquireWriterLease = vi.fn(async (_ownerUserId: string, supplied?: SyncWriterLeaseCapability) =>
      supplied === capability ? capabilityLease : null);
    const borrowActiveWriterLease = vi.fn(() => activeLease);
    const queued = action();
    delete queued.retryQueueSupersessions;
    let storedQueue: QueuedAction[] = [];
    const controller = new ActionQueueRetrySupersessionController({ ...currentSupersessionIdentity,
      isRetrySupersessionSupported: () => false,
      getCurrentOwnerUserId: () => OWNER,
      getQueueGeneration: () => 8,
      isQueueContextCurrent: () => true,
      isOwnerStorageLoaded: () => true,
      acquireWriterLease,
      borrowActiveWriterLease,
      restoreQueueSnapshot: vi.fn(async () => ({
        recordFound: true,
        actions: storedQueue,
        savedAt: 'now',
      })),
      persistQueueMutationStrictlyForOwner: vi.fn<
        ActionQueueRetrySupersessionControllerOptions['persistQueueMutationStrictlyForOwner']
      >(async (_owner, updater) => {
        storedQueue = updater(storedQueue);
        return { status: 'committed', queue: storedQueue };
      }),
      inspectRetryTargets: () => ({ status: 'ready', retryItems: [] }),
      reserveRetrySupersession: vi.fn(async () => true),
      settleRetrySupersessions: vi.fn(async () => true),
      applyPersistedCurrentOwnerQueue: vi.fn(),
      warn: vi.fn(),
    });

    await expect(controller.persistMutation({
      ownerUserId: OWNER,
      writerLeaseCapability: capability,
      mutateQueue: queue => [...queue.filter(current => current.id !== queued.id), queued],
      getCandidateActionIds: () => [queued.id],
      persistWithoutSupersession: vi.fn(),
    })).resolves.toEqual([queued]);

    expect(acquireWriterLease).toHaveBeenCalledWith(OWNER, capability);
    expect(borrowActiveWriterLease).not.toHaveBeenCalled();
    expect(activeLease.release).not.toHaveBeenCalled();
    expect(capabilityLease.release).toHaveBeenCalledOnce();
  });

  it('fails an explicit forged writer lease capability closed without using an active ActionQueue lease', async () => {
    const activeLease = createSupersessionLease();
    const acquireWriterLease = vi.fn(async () => null);
    const borrowActiveWriterLease = vi.fn(() => activeLease);
    const capability = {
      lockName: activeLease.lockName,
      signal: activeLease.signal,
    } as SyncWriterLeaseCapability;
    const controller = new ActionQueueRetrySupersessionController({ ...currentSupersessionIdentity,
      isRetrySupersessionSupported: () => false,
      getCurrentOwnerUserId: () => OWNER,
      getQueueGeneration: () => 9,
      isQueueContextCurrent: () => true,
      isOwnerStorageLoaded: () => true,
      acquireWriterLease,
      borrowActiveWriterLease,
      restoreQueueSnapshot: vi.fn(async () => ({ recordFound: true, actions: [], savedAt: 'now' })),
      persistQueueMutationStrictlyForOwner: vi.fn(),
      inspectRetryTargets: () => ({ status: 'ready', retryItems: [] }),
      reserveRetrySupersession: vi.fn(),
      settleRetrySupersessions: vi.fn(),
      applyPersistedCurrentOwnerQueue: vi.fn(),
      warn: vi.fn(),
    });

    await expect(controller.persistMutation({
      ownerUserId: OWNER,
      writerLeaseCapability: capability,
      mutateQueue: queue => queue,
      getCandidateActionIds: () => [],
      persistWithoutSupersession: vi.fn(),
    })).resolves.toBeNull();

    expect(acquireWriterLease).toHaveBeenCalledWith(OWNER, capability);
    expect(borrowActiveWriterLease).not.toHaveBeenCalled();
    expect(activeLease.release).not.toHaveBeenCalled();
  });

  it('borrows the active RetryQueue writer lease for a nested project enqueue without self-reserving the source', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    resetActionQueueServiceMocks();
    mockQueueBackupState.recordFound = true;
    mockQueueBackupState.persistedQueue = [];
    const retryQueueRecord = mockRetryQueueService as unknown as Record<string, unknown>;
    const leaseRecord = mockSyncWriterLeaseService as unknown as Record<string, unknown>;
    const previousInspect = retryQueueRecord['inspectActionQueueSupersessionTargets'];
    const previousReserve = retryQueueRecord['reserveActionQueueSupersession'];
    const previousSettle = retryQueueRecord['settleActionQueueSupersessions'];
    const previousBorrow = leaseRecord['borrowHeldLease'];
    const outer = createSupersessionLease();
    const writerLeaseCapability = {
      lockName: outer.lockName,
      signal: outer.signal,
    } as SyncWriterLeaseCapability;
    const borrowed = { ...outer, release: vi.fn(async () => undefined) };
    const inspect = vi.fn(() => ({ status: 'ready' as const, retryItems: [] }));
    const reserve = vi.fn(async () => true);
    const settle = vi.fn(async () => true);
    const borrowHeldLease = vi.fn(() => borrowed);
    Object.assign(retryQueueRecord, {
      inspectActionQueueSupersessionTargets: inspect,
      reserveActionQueueSupersession: reserve,
      settleActionQueueSupersessions: settle,
    });
    leaseRecord['borrowHeldLease'] = borrowHeldLease;
    mockSyncWriterLeaseService.isFeatureEnabled.mockReturnValue(true);
    mockSyncWriterLeaseService.requestLease.mockRejectedValueOnce(
      new Error('SyncWriterLease 已持有 lease；同一服务实例禁止重入'),
    );
    const { destroyRef, destroy } = createMockDestroyRef();
    const injector = createSupersessionActionQueueTestInjector(OWNER, destroyRef);
    const service = runInInjectionContext(injector, () => injector.get(ActionQueueService));
    try {
      await service.reloadFromStorageForCurrentOwner();
      await vi.waitFor(() => expect(service.getCurrentOwnerStorageLoadState()).toBe('loaded'));
      service.storage.isOnline = false;
      const project = {
        id: '10000000-0000-4000-8000-000000000099',
        name: 'Retry project', description: '', createdDate: '2026-12-17T00:00:00.000Z',
        tasks: [], connections: [],
      };
      const actionId = await service.enqueueDurablyForOwner(OWNER, {
        operationId: '10000000-0000-4000-8000-000000000098',
        type: 'update', entityType: 'project', entityId: project.id,
        payload: { project, sourceUserId: OWNER },
      }, { deferProcessing: true, writerLeaseCapability });

      expect(actionId).toBeTruthy();
      expect(service.pendingActions()).toHaveLength(1);
      expect(borrowHeldLease).toHaveBeenCalledWith(
        { userId: OWNER, projectId: '__global__' },
        writerLeaseCapability,
      );
      expect(mockSyncWriterLeaseService.requestLease).not.toHaveBeenCalled();
      expect(inspect).toHaveBeenCalledWith(expect.objectContaining({
        entityType: 'project', entityId: project.id, operationId: '10000000-0000-4000-8000-000000000098',
      }), OWNER, expect.any(AbortSignal));
      expect(reserve).not.toHaveBeenCalled();
      expect(outer.release).not.toHaveBeenCalled();
    } finally {
      service.reset();
      destroy();
      if (previousInspect === undefined) delete retryQueueRecord['inspectActionQueueSupersessionTargets'];
      else retryQueueRecord['inspectActionQueueSupersessionTargets'] = previousInspect;
      if (previousReserve === undefined) delete retryQueueRecord['reserveActionQueueSupersession'];
      else retryQueueRecord['reserveActionQueueSupersession'] = previousReserve;
      if (previousSettle === undefined) delete retryQueueRecord['settleActionQueueSupersessions'];
      else retryQueueRecord['settleActionQueueSupersessions'] = previousSettle;
      if (previousBorrow === undefined) delete leaseRecord['borrowHeldLease'];
      else leaseRecord['borrowHeldLease'] = previousBorrow;
      resetActionQueueServiceMocks();
      vi.unstubAllGlobals();
    }
  });
});
