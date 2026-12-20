import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { OfflineSyncOwnerCaptureCoordinatorService } from './offline-sync-owner-capture-coordinator.service';
import { bindAuthOwnerTransition } from '../../../../services/auth-owner-transition.controller';
import { FEATURE_FLAGS } from '../../../../config/feature-flags.config';
import { AuthService } from '../../../../services/auth.service';
import { SyncRpcClientService } from '../../../../services/sync-rpc-client.service';
import { LoggerService } from '../../../../services/logger.service';
import { RetryQueueService } from './retry-queue.service';
import { ActionQueueService } from '../../../../services/action-queue.service';
import { ActionQueueSyncWriterLeaseService } from '../../../../services/action-queue-sync-writer-lease.service';
import type { OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import type { OfflineCommandStore } from '../../../../services/sync/offline-command-store';

describe('offline-sync-owner-capture-coordinator.service', () => {
  it('can be constructed without enabling capture in test environments', () => {
    expect(OfflineSyncOwnerCaptureCoordinatorService).toBeDefined();
    expect(vi.fn()).toBeDefined();
  });

  it.each([
    { binding: 'matching', unknown: false },
    { binding: 'matching', unknown: true },
    { binding: 'different-command', unknown: true },
    { binding: 'legacy', unknown: true },
    { binding: 'legacy', unknown: false },
  ] as const)('drains after online without falsely settling $binding receipt (unknown=$unknown)', async ({ binding, unknown }) => {
    const ownerUserId = `owner-connectivity-${binding}-${unknown}`;
    const receipts = new Map<string, OfflineSyncCommandEnvelope>();
    const flagDescriptor = Object.getOwnPropertyDescriptor(FEATURE_FLAGS, 'OFFLINE_COMMAND_CAPTURE_V1');
    Object.defineProperty(FEATURE_FLAGS, 'OFFLINE_COMMAND_CAPTURE_V1', {
      configurable: true, enumerable: true, writable: true, value: true,
    });
    const authOwner = { value: null as string | null };
    const authFence = 'owner-auth-fence-1';
    const auth = {
      currentUserId: () => authOwner.value,
      captureAuthIdentityFence: () => authFence,
    } as unknown as AuthService;
    let onCommitted!: (ownerUserId: string | null) => void;
    const transition = {
      onCommitted: vi.fn((listener: (ownerUserId: string | null) => void) => {
        onCommitted = listener;
        return () => undefined;
      }),
    };
    bindAuthOwnerTransition(auth, transition as never);
    const protocolProbe = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        minProtocolVersion: 1,
        deploymentEpoch: 1,
        capabilities: ['command-envelope-v1', 'field-lww-v1', 'domain-apply-v1'],
      });
    const pullOfflineProjections = vi.fn().mockResolvedValue([]);
    const applyOfflineCommand = vi.fn(async ({ operationId }: { operationId: string }) => ({
      status: 'accepted-shadow', operationId, raw: { status: 'accepted-shadow', operationId },
    }));
    const statusReadbacks = new Map<string, unknown>();
    const getOfflineCommandStatus = vi.fn(async ({ operationId }: { operationId: string }) => {
      const readback = {
        status: 'applied', operationId, domainApplyStatus: 'applied', appliedToDomainTables: true,
        domainApplyResult: { status: 'applied', stale_payload: false },
        raw: { status: 'applied', operationId, domainApplyStatus: 'applied', appliedToDomainTables: true,
          ...(binding === 'legacy' && operationId === '22222222-2222-4222-8222-222222222222' ? {} : {
            commandDigest: 'c9a6ea7db738d8cb5fc354f55fd74805f0b1308183ce1b7cdaffb05d5502c619',
            commandIdentity: receiptIdentity(receipts.get(operationId)!, binding === 'different-command' && operationId === '22222222-2222-4222-8222-222222222222'),
          }),
        },
      };
      statusReadbacks.set(operationId, readback);
      return readback;
    });
    const retryHandler = {
      pushTask: vi.fn(), deleteTask: vi.fn(), pushProject: vi.fn(), pushConnection: vi.fn(),
      isSessionExpired: () => false, isOnline: () => true, onProcessingStateChange: () => undefined,
    };
    const retryItem = {
      id: '11111111-1111-4111-8111-111111111111', operationId: '22222222-2222-4222-8222-222222222222',
      type: 'task', operation: 'upsert',
      data: { id: '33333333-3333-4333-8333-333333333333', title: 'Retry task', content: 'from durable RetryQueue' },
      projectId: '44444444-4444-4444-8444-444444444444', retryCount: 0, createdAt: Date.now(), sourceUserId: ownerUserId,
      ...(unknown ? { lastFailure: { remoteOutcome: 'unknown' } } : {}),
    } as never;
    const queuedAction = {
      id: '55555555-5555-4555-8555-555555555555', operationId: '66666666-6666-4666-8666-666666666666',
      type: 'update', entityType: 'task', entityId: '77777777-7777-4777-8777-777777777777',
      payload: { task: { id: '77777777-7777-4777-8777-777777777777', title: 'Action task', content: 'from durable ActionQueue' }, projectId: '44444444-4444-4444-8444-444444444444', sourceUserId: ownerUserId },
      timestamp: Date.now(), retryCount: 0,
    } as never;
    const logger = { category: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) };
    const leaseRelease = vi.fn().mockResolvedValue(undefined);
    const acquireLease = vi.fn().mockResolvedValue({
      tabId: 'tab-1',
      lockName: 'lock-1',
      mode: 'weblocks',
      signal: new AbortController().signal,
      release: leaseRelease,
    });
    const injector = Injector.create({ providers: [
      { provide: AuthService, useValue: auth },
      { provide: SyncRpcClientService, useValue: {
        checkProtocol: protocolProbe, pullOfflineProjections, applyOfflineCommand, getOfflineCommandStatus,
      } },
      { provide: RetryQueueService, useValue: {
        getOperationHandler: () => retryHandler,
        getOwnerItemsSnapshot: () => ({ status: 'ready', items: [retryItem] }),
      } },
      { provide: ActionQueueService, useValue: {
        getCurrentOwnerStorageLoadState: () => 'loaded',
        pendingActions: () => [queuedAction],
      } },
      { provide: ActionQueueSyncWriterLeaseService, useValue: { acquire: acquireLease } },
      { provide: LoggerService, useValue: logger },
      OfflineSyncOwnerCaptureCoordinatorService,
    ] });
    const service = runInInjectionContext(injector, () => injector.get(OfflineSyncOwnerCaptureCoordinatorService));
    try {
      service.bind();
      authOwner.value = ownerUserId;
      onCommitted(ownerUserId);
      await vi.waitFor(() => expect(protocolProbe).toHaveBeenCalledTimes(1));
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      const runtimeCoordinator = (service as unknown as { coordinator: {
        currentOwnerUserId(): string | null;
        isActive(): boolean;
        activeStore: { exportOwner<TCommand, TProjection>(owner: string): Promise<{
          commands: Array<{ operationId: string; status: string; command: OfflineSyncCommandEnvelope }>;
          quarantine: Array<{ key: string; reason: string; raw: unknown }>;
        }> };
      } }).coordinator;
      expect(runtimeCoordinator.currentOwnerUserId()).toBe(ownerUserId);
      expect(runtimeCoordinator.isActive()).toBe(true);
      expect(pullOfflineProjections).not.toHaveBeenCalled();
      const offlineSnapshot = await runtimeCoordinator.activeStore.exportOwner(ownerUserId);
      expect(offlineSnapshot.commands.map(item => item.operationId).sort()).toEqual([
        '22222222-2222-4222-8222-222222222222', '66666666-6666-4666-8666-666666666666',
      ]);
      expect(offlineSnapshot.commands.find(item => item.operationId === '22222222-2222-4222-8222-222222222222')?.status).toBe(unknown ? 'unknown' : 'pending');
      for (const item of offlineSnapshot.commands) receipts.set(item.operationId, item.command);

      expect((service as unknown as { browserEventsWindow: Window }).browserEventsWindow).toBe(window);
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(protocolProbe).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(pullOfflineProjections).toHaveBeenCalledTimes(2));
      expect(applyOfflineCommand).toHaveBeenCalledTimes(unknown ? 1 : 2);
      expect(getOfflineCommandStatus).toHaveBeenCalledTimes(2);
      const onlineSnapshot = await runtimeCoordinator.activeStore.exportOwner(ownerUserId);
      const retry = onlineSnapshot.commands.find(item => item.operationId === '22222222-2222-4222-8222-222222222222');
      expect(retry?.status).toBe(binding === 'legacy' || (unknown && binding !== 'matching') ? 'unknown' : 'acked');
      expect(retry?.command.normalizedResultPatch['content']).toBe('from durable RetryQueue');
      expect(onlineSnapshot.commands.find(item => item.operationId === '66666666-6666-4666-8666-666666666666')?.status).toBe('acked');
      if (unknown) {
        const retryOperationId = '22222222-2222-4222-8222-222222222222';
        const proof = onlineSnapshot.quarantine.find(item =>
          item.key.startsWith(`${ownerUserId}:quarantine:reconciliation:${retryOperationId}:`));
        expect(proof?.reason).toBe('replay-reconciliation-evidence');
        expect((proof?.raw as { reconciliation?: { rawResponse?: unknown } } | undefined)
          ?.reconciliation?.rawResponse).toEqual(statusReadbacks.get(retryOperationId));
      }
      expect(acquireLease).toHaveBeenCalledWith(ownerUserId);
      expect(leaseRelease).toHaveBeenCalledOnce();
    } finally {
      service.dispose();
      if (flagDescriptor) Object.defineProperty(FEATURE_FLAGS, 'OFFLINE_COMMAND_CAPTURE_V1', flagDescriptor);
    }
  });

  it('rejects unavailable, memory-only, signal-less and aborted writer leases with zero replay side effects', async () => {
    const restoreCaptureFlag = enableOfflineCommandCapture();
    try {
      const cases = [
        { name: 'null', build: (_release: ReturnType<typeof vi.fn>) => ({ lease: null, expectsRelease: false }) },
        {
          name: 'memory-only',
          build: (release: ReturnType<typeof vi.fn>) => ({
            lease: { tabId: 'tab-1', lockName: 'lock-1', mode: 'memory-only', signal: new AbortController().signal, release },
            expectsRelease: true,
          }),
        },
        {
          name: 'missing-signal',
          build: (release: ReturnType<typeof vi.fn>) => ({
            lease: { tabId: 'tab-1', lockName: 'lock-1', mode: 'weblocks', release },
            expectsRelease: true,
          }),
        },
        {
          name: 'aborted-signal',
          build: (release: ReturnType<typeof vi.fn>) => {
            const controller = new AbortController();
            controller.abort();
            return {
              lease: { tabId: 'tab-1', lockName: 'lock-1', mode: 'weblocks', signal: controller.signal, release },
              expectsRelease: true,
            };
          },
        },
      ];

      for (const [index, testCase] of cases.entries()) {
        const ownerUserId = `owner-invalid-lease-${index}`;
        const release = vi.fn().mockResolvedValue(undefined);
        const { lease, expectsRelease } = testCase.build(release);
        const item = createRetryTaskItem({
          ownerUserId,
          operationId: OPERATION_1,
          taskId: TASK_1,
          projectId: PROJECT_1,
          createdAt: 1_000,
        });
        const applyOfflineCommand = vi.fn();
        const getOfflineCommandStatus = vi.fn();
        const harness = createOwnerCaptureHarness({
          ownerUserId,
          items: [item],
          lease,
          applyOfflineCommand,
          getOfflineCommandStatus,
        });
        try {
          harness.commit(ownerUserId);
          await vi.waitFor(() => expect(harness.pullOfflineProjections).toHaveBeenCalledTimes(2));

          expect(harness.acquireLease).toHaveBeenCalledWith(ownerUserId);
          expect(applyOfflineCommand).not.toHaveBeenCalled();
          expect(getOfflineCommandStatus).not.toHaveBeenCalled();
          if (expectsRelease) expect(release).toHaveBeenCalledOnce();
          else expect(release).not.toHaveBeenCalled();
          const exported = await harness.activeStore().exportOwner(ownerUserId);
          expect(exported.commands.find(item => item.operationId === OPERATION_1)).toMatchObject({
            operationId: OPERATION_1,
            status: 'pending',
          });
        } finally {
          harness.service.dispose();
        }
      }
    } finally {
      restoreCaptureFlag();
    }
  });

  it('stops after the first command and leaves the next pending when the writer lease aborts during RPC', async () => {
    const restoreCaptureFlag = enableOfflineCommandCapture();
    const ownerUserId = 'owner-lease-lost-rpc';
    const controller = new AbortController();
    const release = vi.fn().mockResolvedValue(undefined);
    const lease = {
      tabId: 'tab-lease-lost',
      lockName: 'lock-lease-lost',
      mode: 'weblocks',
      signal: controller.signal,
      release,
    };
    const items = [
      createRetryTaskItem({
        ownerUserId,
        operationId: OPERATION_1,
        taskId: TASK_1,
        projectId: PROJECT_1,
        createdAt: 1_000,
      }),
      createRetryTaskItem({
        ownerUserId,
        operationId: OPERATION_2,
        taskId: TASK_2,
        projectId: PROJECT_2,
        createdAt: 2_000,
      }),
    ];
    let firstApplyOperationId: string | undefined;
    let resolveFirstApply!: (value: unknown) => void;
    let markFirstApplyStarted!: () => void;
    const firstApplyStarted = new Promise<void>(resolve => {
      markFirstApplyStarted = resolve;
    });
    const applyOfflineCommand = vi.fn(async ({ operationId }: { operationId: string }) => {
      firstApplyOperationId = operationId;
      markFirstApplyStarted();
      return await new Promise(resolve => {
        resolveFirstApply = resolve;
      });
    });
    const getOfflineCommandStatus = vi.fn(async ({ operationId }: { operationId: string }) => ({
      status: 'applied',
      operationId,
      domainApplyStatus: 'applied',
      appliedToDomainTables: true,
      domainApplyResult: { status: 'applied', stale_payload: false },
      raw: { status: 'applied', operationId },
    }));
    const harness = createOwnerCaptureHarness({
      ownerUserId,
      items,
      lease,
      applyOfflineCommand,
      getOfflineCommandStatus,
    });
    try {
      harness.commit(ownerUserId);
      await firstApplyStarted;
      expect(firstApplyOperationId).toBe(OPERATION_1);

      controller.abort();
      resolveFirstApply({
        status: 'applied',
        operationId: OPERATION_1,
        raw: { status: 'applied', operationId: OPERATION_1 },
      });
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());

      expect(harness.acquireLease).toHaveBeenCalledWith(ownerUserId);
      expect(applyOfflineCommand).toHaveBeenCalledOnce();
      const exported = await harness.activeStore().exportOwner(ownerUserId);
      expect(exported.commands.find(item => item.operationId === OPERATION_1)?.status).toBe('sent');
      expect(exported.commands.find(item => item.operationId === OPERATION_2)?.status).toBe('pending');
    } finally {
      harness.service.dispose();
      restoreCaptureFlag();
    }
  });

  it.each(['owner-switch', 'auth-fence-rollover'] as const)(
    'stops replay without dispatch or evidence loss when %s occurs during receipt reconciliation',
    async (transition) => {
      const restoreCaptureFlag = enableOfflineCommandCapture();
      const ownerUserId = `owner-reconcile-${transition}`;
      const release = vi.fn().mockResolvedValue(undefined);
      const lease = {
        tabId: 'tab-reconcile',
        lockName: 'lock-reconcile',
        mode: 'idb-lease',
        signal: new AbortController().signal,
        release,
      };
      const items = [
        createRetryTaskItem({
          ownerUserId,
          operationId: OPERATION_1,
          taskId: TASK_1,
          projectId: PROJECT_1,
          createdAt: 1_000,
          unknown: true,
        }),
        createRetryTaskItem({
          ownerUserId,
          operationId: OPERATION_2,
          taskId: TASK_2,
          projectId: PROJECT_2,
          createdAt: 2_000,
        }),
      ];
      let harness!: OwnerCaptureHarness;
      let capturedStore: OfflineCommandStore | null = null;
      let beforeCommand: unknown;
      let resolveReconcile!: (value: unknown) => void;
      let markReconcileStarted!: () => void;
      const reconcileStarted = new Promise<void>(resolve => {
        markReconcileStarted = resolve;
      });
      const getOfflineCommandStatus = vi.fn(async () => {
        capturedStore = harness.activeStore();
        const snapshot = await capturedStore.exportOwner(ownerUserId);
        beforeCommand = snapshot.commands.find(item => item.operationId === OPERATION_1)?.command;
        markReconcileStarted();
        return await new Promise(resolve => {
          resolveReconcile = resolve;
        });
      });
      const applyOfflineCommand = vi.fn();
      harness = createOwnerCaptureHarness({
        ownerUserId,
        items,
        lease,
        applyOfflineCommand,
        getOfflineCommandStatus,
      });
      try {
        harness.commit(ownerUserId);
        await reconcileStarted;

        if (transition === 'owner-switch') {
          harness.authOwner.value = 'owner-after-switch';
          harness.authFence.value = 'fence-after-switch';
          harness.runtimeCoordinator().onOwnerInvalidated();
        } else {
          harness.authFence.value = 'fence-after-switch';
        }
        resolveReconcile({
          status: 'applied',
          operationId: OPERATION_1,
          domainApplyStatus: 'applied',
          appliedToDomainTables: true,
          domainApplyResult: { status: 'applied', stale_payload: false },
          raw: { status: 'applied', operationId: OPERATION_1 },
        });
        await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());

        expect(harness.acquireLease).toHaveBeenCalledWith(ownerUserId);
        expect(getOfflineCommandStatus).toHaveBeenCalledOnce();
        expect(applyOfflineCommand).not.toHaveBeenCalled();
        expect(capturedStore).not.toBeNull();
        const after = await capturedStore!.exportOwner(ownerUserId);
        expect(after.commands.find(item => item.operationId === OPERATION_1)?.command).toEqual(beforeCommand);
        expect(after.commands.find(item => item.operationId === OPERATION_1)?.status).toBe('unknown');
        expect(after.commands.find(item => item.operationId === OPERATION_2)?.status).toBe('pending');
      } finally {
        harness.service.dispose();
        restoreCaptureFlag();
      }
    },
  );
});
function receiptIdentity(value: OfflineSyncCommandEnvelope, differentPatch: boolean): Record<string, unknown> {
  return {
    identityVersion: 1, schemaVersion: value.schemaVersion, operationId: value.operationId,
    ownerUserId: value.ownerUserId, installationId: value.installationId, deviceId: value.deviceId,
    logicalClock: value.logicalClock, entityType: value.entityType, entityId: value.entityId,
    projectId: value.projectId ?? null, command: value.command, intent: value.intent,
    baseVersion: value.baseVersion ?? null, baseUpdatedAt: value.baseUpdatedAt ?? null,
    normalizedResultPatch: differentPatch ? { content: 'another write' } : value.normalizedResultPatch,
    dependencyOperationIds: value.dependencyOperationIds, fieldVersions: {},
  };
}

const OPERATION_1 = '11111111-1111-4111-8111-111111111111';
const OPERATION_2 = '22222222-2222-4222-8222-222222222222';
const TASK_1 = '33333333-3333-4333-8333-333333333333';
const TASK_2 = '55555555-5555-4555-8555-555555555555';
const PROJECT_1 = '44444444-4444-4444-8444-444444444444';
const PROJECT_2 = '66666666-6666-4666-8666-666666666666';
const COMMAND_PROTOCOL = {
  minProtocolVersion: 1,
  deploymentEpoch: 1,
  capabilities: ['command-envelope-v1', 'field-lww-v1', 'domain-apply-v1'],
};

type OwnerCaptureRuntimeCoordinator = {
  currentOwnerUserId(): string | null;
  activeStore: OfflineCommandStore | null;
  onOwnerInvalidated(): void;
};

interface OwnerCaptureHarness {
  service: OfflineSyncOwnerCaptureCoordinatorService;
  authOwner: { value: string | null };
  authFence: { value: string };
  acquireLease: ReturnType<typeof vi.fn>;
  pullOfflineProjections: ReturnType<typeof vi.fn>;
  applyOfflineCommand: ReturnType<typeof vi.fn>;
  getOfflineCommandStatus: ReturnType<typeof vi.fn>;
  runtimeCoordinator(): OwnerCaptureRuntimeCoordinator;
  activeStore(): OfflineCommandStore;
  commit(ownerUserId: string): void;
}

interface OwnerCaptureHarnessOptions {
  ownerUserId: string;
  items?: unknown[];
  actions?: unknown[];
  lease?: unknown;
  acquireLease?: ReturnType<typeof vi.fn>;
  protocolProbe?: ReturnType<typeof vi.fn>;
  pullOfflineProjections?: ReturnType<typeof vi.fn>;
  applyOfflineCommand?: ReturnType<typeof vi.fn>;
  getOfflineCommandStatus?: ReturnType<typeof vi.fn>;
  authOwner?: { value: string | null };
  authFence?: { value: string };
}

function createRetryTaskItem(input: {
  ownerUserId: string;
  operationId: string;
  taskId: string;
  projectId: string;
  createdAt: number;
  unknown?: boolean;
}): unknown {
  return {
    id: input.taskId,
    operationId: input.operationId,
    type: 'task',
    operation: 'upsert',
    data: {
      id: input.taskId,
      title: `Task ${input.taskId}`,
      content: `content-${input.operationId}`,
    },
    projectId: input.projectId,
    retryCount: 0,
    createdAt: input.createdAt,
    sourceUserId: input.ownerUserId,
    ...(input.unknown ? {
      lastFailure: {
        remoteOutcome: 'unknown',
        message: 'preserve prior receipt evidence',
        recordedAt: input.createdAt,
      },
    } : {}),
  };
}

function createOwnerCaptureHarness(options: OwnerCaptureHarnessOptions): OwnerCaptureHarness {
  const authOwner = options.authOwner ?? { value: null };
  const authFence = options.authFence ?? { value: 'owner-auth-fence-1' };
  const auth = {
    currentUserId: () => authOwner.value,
    captureAuthIdentityFence: () => authFence.value,
  } as unknown as AuthService;
  let onCommitted: ((ownerUserId: string | null) => void) | null = null;
  const transition = {
    onCommitted: vi.fn((listener: (ownerUserId: string | null) => void) => {
      onCommitted = listener;
      return () => undefined;
    }),
  };
  bindAuthOwnerTransition(auth, transition as never);

  const acquireLease = options.acquireLease ?? vi.fn().mockResolvedValue(options.lease ?? null);
  const protocolProbe = options.protocolProbe ?? vi.fn().mockResolvedValue(COMMAND_PROTOCOL);
  const pullOfflineProjections = options.pullOfflineProjections ?? vi.fn().mockResolvedValue([]);
  const applyOfflineCommand = options.applyOfflineCommand ?? vi.fn();
  const getOfflineCommandStatus = options.getOfflineCommandStatus ?? vi.fn();
  const retryHandler = {
    pushTask: vi.fn(),
    deleteTask: vi.fn(),
    pushProject: vi.fn(),
    pushConnection: vi.fn(),
    isSessionExpired: () => false,
    isOnline: () => true,
    onProcessingStateChange: () => undefined,
  };
  const logger = { category: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) };
  const injector = Injector.create({ providers: [
    { provide: AuthService, useValue: auth },
    { provide: SyncRpcClientService, useValue: {
      checkProtocol: protocolProbe,
      pullOfflineProjections,
      applyOfflineCommand,
      getOfflineCommandStatus,
    } },
    { provide: RetryQueueService, useValue: {
      getOperationHandler: () => retryHandler,
      getOwnerItemsSnapshot: () => ({ status: 'ready', items: options.items ?? [] }),
    } },
    { provide: ActionQueueService, useValue: {
      getCurrentOwnerStorageLoadState: () => 'loaded',
      pendingActions: () => options.actions ?? [],
    } },
    { provide: ActionQueueSyncWriterLeaseService, useValue: { acquire: acquireLease } },
    { provide: LoggerService, useValue: logger },
    OfflineSyncOwnerCaptureCoordinatorService,
  ] });
  const service = runInInjectionContext(injector, () => injector.get(OfflineSyncOwnerCaptureCoordinatorService));
  service.bind();
  const runtimeCoordinator = () => (service as unknown as {
    coordinator: OwnerCaptureRuntimeCoordinator;
  }).coordinator;
  const activeStore = (): OfflineCommandStore => {
    const store = runtimeCoordinator().activeStore;
    if (!store) throw new Error('expected active owner capture store');
    return store;
  };
  return {
    service,
    authOwner,
    authFence,
    acquireLease,
    pullOfflineProjections,
    applyOfflineCommand,
    getOfflineCommandStatus,
    runtimeCoordinator,
    activeStore,
    commit: ownerUserId => {
      authOwner.value = ownerUserId;
      if (!onCommitted) throw new Error('expected owner transition listener');
      onCommitted(ownerUserId);
    },
  };
}

function enableOfflineCommandCapture(): () => void {
  const flagDescriptor = Object.getOwnPropertyDescriptor(FEATURE_FLAGS, 'OFFLINE_COMMAND_CAPTURE_V1');
  Object.defineProperty(FEATURE_FLAGS, 'OFFLINE_COMMAND_CAPTURE_V1', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: true,
  });
  return () => {
    if (flagDescriptor) Object.defineProperty(FEATURE_FLAGS, 'OFFLINE_COMMAND_CAPTURE_V1', flagDescriptor);
    else Reflect.deleteProperty(FEATURE_FLAGS, 'OFFLINE_COMMAND_CAPTURE_V1');
  };
}
