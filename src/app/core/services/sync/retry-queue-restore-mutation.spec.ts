import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRetryQueueServiceSpecHarness,
  resetRetryQueueServiceSpecEnvironment,
} from './retry-queue-service.spec-fixture';
import type { RetryQueueItem } from './retry-queue.types';
import type { RetryQueueSupersessionReservation } from '../../../../services/action-queue.types';

type RestoreInternals = { saveToStorageImmediate(): Promise<boolean> };

function backupItem(owner: string, suffix: string): RetryQueueItem {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: {
      id: crypto.randomUUID(),
      content: `restored-${suffix}`,
      updatedAt: new Date(now).toISOString(),
    } as RetryQueueItem['data'],
    projectId: `project-${suffix}`,
    retryCount: 0,
    createdAt: now - 1000,
    sourceUserId: owner,
    operationId: crypto.randomUUID(),
  };
}

function localTask(suffix: string): RetryQueueItem['data'] {
  return {
    id: crypto.randomUUID(),
    content: `local-${suffix}`,
    updatedAt: new Date().toISOString(),
  } as RetryQueueItem['data'];
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => {
  resetRetryQueueServiceSpecEnvironment();
  vi.restoreAllMocks();
});

describe('retry queue restore mutation safety', () => {
  it('keeps a concurrent ordinary add when a restore save fails', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    harness.authServiceMock.currentUserId.mockReturnValue('user-1');
    await tick();
    try {
      const concurrent = localTask('concurrent');
      vi.spyOn(service as unknown as RestoreInternals, 'saveToStorageImmediate').mockImplementation(async () => {
        service.add('task', 'upsert', concurrent, 'project-concurrent');
        return false;
      });

      const restored = await service.restoreFromBackupItems([backupItem('user-1', 'a')], 'user-1');

      expect(restored).toBe(0);
      expect(service.getItems().some(item => item.data.id === concurrent.id)).toBe(true);
    } finally {
      await harness.teardown();
    }
  });

  it('does not restore the old owner queue after an owner switch during a failed restore', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    harness.authServiceMock.currentUserId.mockReturnValue('user-1');
    await tick();
    try {
      service.add('task', 'upsert', localTask('existing'), 'project-existing');

      vi.spyOn(service as unknown as RestoreInternals, 'saveToStorageImmediate').mockImplementation(async () => {
        // Simulate the real owner transition: the shell switches the owner and clears
        // the visible queue before the failed restore finishes its save.
        harness.authServiceMock.currentUserId.mockReturnValue('user-2');
        (service as unknown as { clearCurrentView(): void }).clearCurrentView();
        return false;
      });

      const restored = await service.restoreFromBackupItems([backupItem('user-1', 'b')], 'user-1');

      expect(restored).toBe(0);
      expect(service.getItems().filter(item => item.sourceUserId === 'user-1')).toHaveLength(0);
    } finally {
      await harness.teardown();
    }
  });

  it('rejects a queued restore when the owner switched while it waited for the slot', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    harness.authServiceMock.currentUserId.mockReturnValue('user-1');
    await tick();
    try {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const internals = service as unknown as {
        runQueueMutation<T>(mutation: () => Promise<T>): Promise<T>;
        clearCurrentView(): void;
      };
      const blocker = internals.runQueueMutation(async () => { await gate; });
      const pendingRestore = service.restoreFromBackupItems([backupItem('user-1', 'queued')], 'user-1');
      harness.authServiceMock.currentUserId.mockReturnValue('user-2');
      internals.clearCurrentView();
      release();
      await blocker;

      await expect(pendingRestore).resolves.toBe(0);
      expect(service.getItems().filter(item => item.sourceUserId === 'user-1')).toHaveLength(0);
    } finally {
      await harness.teardown();
    }
  });

  it('rejects a queued restore after an owner A -> B -> A round trip (ABA epoch)', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    harness.authServiceMock.currentUserId.mockReturnValue('user-1');
    await tick();
    try {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const internals = service as unknown as {
        runQueueMutation<T>(mutation: () => Promise<T>): Promise<T>;
        clearCurrentView(): void;
      };
      const blocker = internals.runQueueMutation(async () => { await gate; });
      const pendingRestore = service.restoreFromBackupItems([backupItem('user-1', 'aba')], 'user-1');

      harness.authServiceMock.currentUserId.mockReturnValue('user-2');
      internals.clearCurrentView();
      harness.authServiceMock.currentUserId.mockReturnValue('user-1');
      internals.clearCurrentView();

      release();
      await blocker;

      await expect(pendingRestore).resolves.toBe(0);
      expect(service.getItems().some(item =>
        (item.data as { content?: string }).content === 'restored-aba')).toBe(false);
    } finally {
      await harness.teardown();
    }
  });

  it('treats a throwing save as a failed restore and reverts only its own identity', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    harness.authServiceMock.currentUserId.mockReturnValue('user-1');
    await tick();
    try {
      const concurrent = localTask('throw-concurrent');
      vi.spyOn(service as unknown as RestoreInternals, 'saveToStorageImmediate').mockImplementation(async () => {
        service.add('task', 'upsert', concurrent, 'project-concurrent');
        throw new Error('identity-conflict');
      });

      await expect(service.restoreFromBackupItems([backupItem('user-1', 'throw')], 'user-1')).resolves.toBe(0);
      expect(service.getItems().some(item => item.data.id === concurrent.id)).toBe(true);
      expect(service.getItems().some(item =>
        (item.data as { content?: string }).content === 'restored-throw')).toBe(false);
    } finally {
      await harness.teardown();
    }
  });

  it('does not overwrite a concurrent AQS refresh on the restored identity', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    harness.authServiceMock.currentUserId.mockReturnValue('user-1');
    await tick();
    try {
      const restored = backupItem('user-1', 'aqs');
      const reservation: RetryQueueSupersessionReservation = {
        token: 'concurrent-reservation',
        ownerUserId: 'user-1',
        entityType: 'task',
        entityId: restored.data.id,
        actionId: crypto.randomUUID(),
        actionOperationId: crypto.randomUUID(),
        retryItems: [{ id: restored.id, operationId: restored.operationId }],
      };
      vi.spyOn(service as unknown as RestoreInternals, 'saveToStorageImmediate').mockImplementation(async () => {
        const target = service.getItems().find(item => item.data.id === restored.data.id);
        if (target) target.actionQueueSupersessions = [reservation];
        return false;
      });

      await expect(service.restoreFromBackupItems([restored], 'user-1')).resolves.toBe(0);
      const survivor = service.getItems().find(item => item.data.id === restored.data.id);
      expect(survivor?.actionQueueSupersessions).toEqual([reservation]);
    } finally {
      await harness.teardown();
    }
  });

  it('keeps an addDurably queued right after restore valid', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    harness.authServiceMock.currentUserId.mockReturnValue('user-1');
    await tick();
    try {
      const afterRestore = localTask('after-restore');
      let saveCalls = 0;
      vi.spyOn(service as unknown as RestoreInternals, 'saveToStorageImmediate').mockImplementation(async () => {
        saveCalls += 1;
        return saveCalls > 1; // the restore save fails; the following add save succeeds
      });

      const restorePromise = service.restoreFromBackupItems([backupItem('user-1', 'p1')], 'user-1');
      const addPromise = service.addDurably('task', 'upsert', afterRestore, 'project-after-restore');

      await expect(restorePromise).resolves.toBe(0);
      await expect(addPromise).resolves.toBe(true);
      expect(service.getItems().some(item => item.data.id === afterRestore.id)).toBe(true);
    } finally {
      await harness.teardown();
    }
  });

  it('does not leave locally-removed tombstones after a failed restore', async () => {
    const harness = createRetryQueueServiceSpecHarness();
    const service = harness.service;
    harness.authServiceMock.currentUserId.mockReturnValue('user-1');
    await tick();
    try {
      vi.spyOn(service as unknown as RestoreInternals, 'saveToStorageImmediate').mockResolvedValue(false);

      await expect(service.restoreFromBackupItems([backupItem('user-1', 'c')], 'user-1')).resolves.toBe(0);
      const tombstones = (service as unknown as { locallyRemovedRetryItemIds?: Set<string> })
        .locallyRemovedRetryItemIds;
      expect(tombstones?.size ?? 0).toBe(0);
    } finally {
      await harness.teardown();
    }
  });
});
