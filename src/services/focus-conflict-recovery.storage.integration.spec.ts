import { Injector, runInInjectionContext, signal } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FocusConsoleSyncService } from '../core-bridge';
import { createMockDestroyRef } from '../test-setup.mocks';
import { ActionQueueService } from './action-queue.service';
import { ActionQueueEnqueueMutationService } from './action-queue-enqueue-mutation.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { ActionQueueStorageService, LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { ActionQueueSyncWriterLeaseService } from './action-queue-sync-writer-lease.service';
import { ActionQueueViewStateService } from './action-queue-view-state.service';
import { AuthService } from './auth.service';
import { ClockSyncService } from './clock-sync.service';
import { FocusConflictRecoveryService } from './focus-conflict-recovery.service';
import { LocalMutationStartupRecoveryService } from './local-mutation-startup-recovery.service';
import { QueueBackupService } from './queue-backup.service';
import { UserSessionService } from './user-session.service';
import {
  createActionQueueServiceTestInjector,
  resetActionQueueServiceMocks,
} from './action-queue-service-test-harness.spec-helpers';
import {
  focusConflictItem,
  focusRemoteEvidence,
} from './queue-backup-focus-conflict-archive.spec-helpers';

describe('FocusConflictRecoveryService durable storage integration', () => {
  const owner = signal<string | null>('user-1');
  const harnesses: Array<{ service: ActionQueueService; destroy: () => void }> = [];

  function createHarness() {
    const destroyRef = createMockDestroyRef();
    const base = createActionQueueServiceTestInjector(owner, destroyRef.destroyRef);
    const focusSync = { readFocusSessionById: vi.fn() };
    const injector = Injector.create({ parent: base, providers: [
      ActionQueueService,
      LocalMutationStartupRecoveryService,
      ActionQueueEnqueueMutationService,
      ActionQueueSyncWriterLeaseService,
      ActionQueueViewStateService,
      ActionQueueStorageService,
      ActionQueueOwnerStorageService,
      ActionQueueSchedulerService,
      QueueBackupService,
      FocusConflictRecoveryService,
      { provide: AuthService, useValue: { currentUserId: owner,
        captureAuthIdentityFence: () => `auth:${owner()}` } },
      { provide: UserSessionService, useValue: { getCurrentSessionGeneration: () => 1,
        isSessionContextCurrent: (generation: number, userId: string) =>
          generation === 1 && userId === owner() } },
      { provide: FocusConsoleSyncService, useValue: focusSync },
      { provide: ClockSyncService, useValue: {
        getEstimatedServerTime: () => new Date('2026-01-01T00:04:04.000Z'),
      } },
    ] });
    const service = runInInjectionContext(injector, () => injector.get(ActionQueueService));
    const recovery = injector.get(FocusConflictRecoveryService);
    const entry = { service, destroy: destroyRef.destroy };
    harnesses.push(entry);
    return { ...entry, recovery, focusSync, backup: injector.get(QueueBackupService) };
  }

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    resetActionQueueServiceMocks();
    owner.set('user-1');
  });

  afterEach(() => {
    for (const harness of harnesses.splice(0)) {
      harness.service.reset();
      harness.destroy();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('seals the original conflict only after the new local action survives real enqueue/readback', async () => {
    const harness = createHarness();
    await harness.service.reloadFromStorageForCurrentOwner();
    const item = focusConflictItem('user-1', 'one');
    item.action.id = '11111111-1111-4111-8111-111111111111';
    item.action.operationId = '22222222-2222-4222-8222-222222222222';
    harness.service.storage.deadLetterQueue.set([structuredClone(item)]);
    harness.service.storage.deadLetterSize.set(1);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`,
      JSON.stringify([item]));
    await harness.backup.backupDeadLetters([item], 'user-1');
    harness.focusSync.readFocusSessionById.mockResolvedValue({
      ok: true, value: focusRemoteEvidence(item).record,
    });

    const result = await harness.recovery.recoverRemoteFocusConflict(
      item.action.id, item, 'apply-local',
    );

    expect(result).toMatchObject({
      status: 'resolved',
      decision: 'apply-local-as-new-operation',
      replacement: { actionId: expect.any(String), operationId: expect.any(String) },
    });
    if (result.status !== 'resolved') throw new Error('recovery did not resolve');
    const pending = harness.service.pendingActions();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: result.replacement?.actionId,
      operationId: result.replacement?.operationId,
      type: 'update',
      entityType: 'focus-session',
      entityId: item.action.entityId,
      syncState: 'pending_sync',
    });
    expect(await harness.backup.restoreQueue('user-1')).toHaveLength(1);
    expect(harness.service.storage.deadLetterQueue()).toEqual([]);
    expect(await harness.backup.restoreDeadLetters('user-1')).toEqual([]);
    expect(await harness.backup.restoreFocusConflictArchives('user-1')).toHaveLength(1);
  });
});