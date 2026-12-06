import { LocalMutationStartupRecoveryService } from './local-mutation-startup-recovery.service';
/**
 * Durable quarantine facade contract against the real ActionQueueService public API.
 *
 * The service, storage owner fences, retry settlement and identity checks are real.
 * Only the IndexedDB/localStorage backup boundary is the existing spec harness mock.
 */
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockDestroyRef } from '../test-setup.mocks';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import { ActionQueueService } from './action-queue.service';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { ActionQueueViewStateService } from './action-queue-view-state.service';
import { AuthService } from './auth.service';
import { UserSessionService } from './user-session.service';
import {
  createActionQueueServiceTestInjector,
  markActionQueueCurrentOwnerStorageLoadedForTests,
  mockQueueBackupService,
  resetActionQueueServiceMocks,
} from './action-queue-service-test-harness.spec-helpers';

const OWNER = 'owner-a';

function projectDeleteAction(overrides: Partial<QueuedAction> = {}): QueuedAction {
  const projectId = overrides.entityId ?? 'project-quarantine';
  return {
    id: '11111111-1111-4111-8111-111111111111',
    operationId: '22222222-2222-4222-8222-222222222222',
    type: 'delete',
    entityType: 'project',
    entityId: projectId,
    payload: { projectId, userId: OWNER, sourceUserId: OWNER, baseUpdatedAt: null },
    timestamp: 1,
    localCommittedAt: 1,
    syncState: 'pending_sync',
    retryCount: 0,
    priority: 'critical',
    ...overrides,
  } as QueuedAction;
}

function withHandoff(
  action: QueuedAction,
  state: 'required' | 'reserved' | 'effects-applied' | 'complete',
  ownerUserId = OWNER,
): QueuedAction {
  action.localHandoff = {
    kind: 'resolved-project-conflict',
    state,
    ownerUserId,
    projectId: action.entityId,
    actionId: action.id,
    operationId: action.operationId,
    payloadDigest: 'payload-digest',
    conflictFingerprint: 'conflict-fingerprint',
  };
  return action;
}

function queueKey(ownerUserId = OWNER): string {
  return `${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${ownerUserId}`;
}

function deadLetterKey(ownerUserId = OWNER): string {
  return `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerUserId}`;
}

function persistedQueue(ownerUserId = OWNER): QueuedAction[] | null {
  return JSON.parse(localStorage.getItem(queueKey(ownerUserId)) ?? 'null') as QueuedAction[] | null;
}

function persistedDeadLetters(ownerUserId = OWNER): DeadLetterItem[] | null {
  return JSON.parse(localStorage.getItem(deadLetterKey(ownerUserId)) ?? 'null') as DeadLetterItem[] | null;
}

describe('durable quarantine facade (real ActionQueueService)', () => {
  let service: ActionQueueService;
  let currentUserId: ReturnType<typeof signal<string | null>>;
  let destroy: () => void;

  beforeEach(() => {
    localStorage.clear();
    resetActionQueueServiceMocks();
    currentUserId = signal<string | null>(OWNER);
    const mockDestroy = createMockDestroyRef();
    destroy = mockDestroy.destroy;
    const base = createActionQueueServiceTestInjector(currentUserId, mockDestroy.destroyRef);
    const injector = Injector.create({
      parent: base,
      providers: [
        ActionQueueService, LocalMutationStartupRecoveryService,
        {
          provide: AuthService,
          useValue: {
            currentUserId,
            captureAuthIdentityFence: () => 'auth:' + currentUserId(),
          },
        },
        {
          provide: UserSessionService,
          useValue: {
            getCurrentSessionGeneration: () => 0,
            isSessionContextCurrent: (_generation: number, owner: string) =>
              owner === currentUserId(),
          },
        },
      ],
    });
    service = runInInjectionContext(injector, () => injector.get(ActionQueueService));
  });

  afterEach(() => {
    service.reset();
    destroy();
    localStorage.clear();
  });

  async function installLoadedQueue(action: QueuedAction, ownerUserId = OWNER): Promise<void> {
    if (ownerUserId === OWNER) {
      service.pendingActions.set([action]);
      service.queueSize.set(1);
    }
    await mockQueueBackupService.backupQueue([action], ownerUserId);
    localStorage.setItem(queueKey(ownerUserId), JSON.stringify([action]));
    markActionQueueCurrentOwnerStorageLoadedForTests(service);
  }

  it('durably quarantines a legal complete handoff and preserves the original action', async () => {
    const action = withHandoff(projectDeleteAction(), 'complete');
    await installLoadedQueue(action);

    await expect(service.moveToDeadLetterDurablyForOwner(OWNER, action, 'manual quarantine'))
      .resolves.toBe('dead-letter');

    expect(persistedQueue()).toEqual([]);
    const recovery = persistedDeadLetters();
    expect(recovery).toHaveLength(1);
    expect(recovery![0].reason).toBe('manual quarantine');
    expect(recovery![0].action).toEqual(expect.objectContaining({
      id: action.id,
      operationId: action.operationId,
      type: action.type,
      entityType: action.entityType,
      entityId: action.entityId,
      payload: action.payload,
      syncState: 'dead_letter',
    }));
    expect(recovery![0].action.localHandoff).toEqual(expect.objectContaining({
      state: 'complete',
      removalAuthorization: expect.objectContaining({
        kind: 'dead-letter',
        actionId: action.id,
        operationId: action.operationId,
      }),
    }));
    expect(service.queueFrozen()).toBe(false);
  });

  it('rejects a foreign sourceUserId hint before writing authorization or freezing the queue', async () => {
    const action = withHandoff(projectDeleteAction({
      payload: {
        projectId: 'project-quarantine',
        userId: 'owner-b',
        sourceUserId: 'owner-b',
        baseUpdatedAt: null,
      },
    }), 'complete');
    await installLoadedQueue(action);

    const result = await service.moveToDeadLetterDurablyForOwner(OWNER, action, 'foreign quarantine');

    expect(result).toBe('missing');
    expect(persistedQueue()).toEqual([action]);
    expect(persistedQueue()![0].localHandoff?.removalAuthorization).toBeUndefined();
    expect(persistedDeadLetters()).toBeNull();
    expect(service.queueFrozen()).toBe(false);
  });

  it('rejects a foreign localHandoff owner hint without mutating the payload', async () => {
    const action = withHandoff(projectDeleteAction(), 'complete', 'owner-b');
    await installLoadedQueue(action);

    const result = await service.moveToDeadLetterDurablyForOwner(OWNER, action, 'foreign handoff');

    expect(result).toBe('missing');
    expect(persistedQueue()).toEqual([action]);
    expect(persistedQueue()![0].payload).toEqual(action.payload);
    expect(persistedDeadLetters()).toBeNull();
    expect(service.queueFrozen()).toBe(false);
  });

  it('quarantines missing source metadata without inventing owner metadata', async () => {
    const action = projectDeleteAction({
      payload: { projectId: 'project-quarantine', userId: OWNER, baseUpdatedAt: null },
    });
    await installLoadedQueue(action);

    await expect(service.moveToDeadLetterDurablyForOwner(OWNER, action, 'missing metadata'))
      .resolves.toBe('dead-letter');

    const recovery = persistedDeadLetters();
    expect(recovery).toHaveLength(1);
    expect(recovery![0].action.payload).toEqual(action.payload);
    expect(Object.prototype.hasOwnProperty.call(recovery![0].action.payload, 'sourceUserId')).toBe(false);
    expect(persistedQueue()).toEqual([]);
  });

  it.each(['required', 'effects-applied'] as const)(
    'keeps a protected %s handoff pending without moving it',
    async state => {
      const action = withHandoff(projectDeleteAction(), state);
      await installLoadedQueue(action);

      const result = await service.moveToDeadLetterDurablyForOwner(OWNER, action, 'protected quarantine');

      expect(result).toBe('persistence-failed');
      expect(persistedQueue()).toEqual([action]);
      expect(persistedDeadLetters()).toBeNull();
    },
  );

  it('does not remove a changed action identity from the persisted queue', async () => {
    const action = projectDeleteAction();
    await installLoadedQueue(action);
    const changed = projectDeleteAction({
      payload: {
        projectId: 'project-quarantine',
        userId: OWNER,
        sourceUserId: OWNER,
        baseUpdatedAt: '2026-12-06T00:00:00.000Z',
      },
    });

    const result = await service.moveToDeadLetterDurablyForOwner(OWNER, changed, 'drifted quarantine');

    expect(result).toBe('persistence-failed');
    expect(persistedQueue()).toEqual([action]);
    expect(persistedDeadLetters()).toBeNull();
  });

  it('returns a safe status for unknown owner storage instead of reporting success', async () => {
    const action = projectDeleteAction();

    await expect(service.moveToDeadLetterDurablyForOwner(OWNER, action, 'unknown quarantine'))
      .resolves.toBe('missing');
    expect(persistedQueue()).toBeNull();
    expect(persistedDeadLetters()).toBeNull();
  });

  it('does not report success when the owner changes during the durable append', async () => {
    const action = projectDeleteAction();
    await installLoadedQueue(action);
    const append = mockQueueBackupService.appendDeadLettersStrictly.getMockImplementation()!;
    mockQueueBackupService.appendDeadLettersStrictly.mockImplementationOnce(async (...args) => {
      currentUserId.set('owner-b');
      return append(...args);
    });

    const result = await service.moveToDeadLetterDurablyForOwner(OWNER, action, 'owner race');

    expect(result).toBe('missing');
    expect(await mockQueueBackupService.restoreQueue(OWNER)).toEqual([action]);
    expect(await mockQueueBackupService.restoreQueue('owner-b')).toBeNull();
    expect(persistedQueue('owner-b')).toBeNull();
    expect(persistedDeadLetters('owner-b')).toBeNull();
    expect(persistedDeadLetters(OWNER)).toHaveLength(1);
    expect(service.queueFrozen()).toBe(false);
  });

  it('does not report success when the queue-view generation changes during the durable append', async () => {
    const action = projectDeleteAction();
    await installLoadedQueue(action);
    const append = mockQueueBackupService.appendDeadLettersStrictly.getMockImplementation()!;
    mockQueueBackupService.appendDeadLettersStrictly.mockImplementationOnce(async (...args) => {
      const view = (service as unknown as { queueViewState: ActionQueueViewStateService }).queueViewState;
      view.invalidateQueueView('test-new-session', 'discard', OWNER);
      return append(...args);
    });

    const result = await service.moveToDeadLetterDurablyForOwner(OWNER, action, 'generation race');

    expect(result).toBe('missing');
    expect(await mockQueueBackupService.restoreQueue(OWNER)).toEqual([action]);
    expect(persistedDeadLetters(OWNER)).toHaveLength(1);
    expect(service.queueFrozen()).toBe(false);
  });

  it('does not report success when the durable append throws', async () => {
    const action = projectDeleteAction();
    await installLoadedQueue(action);
    mockQueueBackupService.appendDeadLettersStrictly.mockRejectedValueOnce(new Error('idb unavailable'));

    const result = await service.moveToDeadLetterDurablyForOwner(OWNER, action, 'append failure');

    expect(result).toBe('persistence-failed');
    expect(await mockQueueBackupService.restoreQueue(OWNER)).toEqual([action]);
    expect(persistedDeadLetters()).toBeNull();
  });

  it('reports missing rather than success when the exact action is absent', async () => {
    await mockQueueBackupService.backupQueue([], OWNER);
    localStorage.setItem(queueKey(), '[]');
    markActionQueueCurrentOwnerStorageLoadedForTests(service);

    await expect(service.moveToDeadLetterDurablyForOwner(OWNER, projectDeleteAction(), 'absent'))
      .resolves.toBe('missing');
    expect(persistedQueue()).toEqual([]);
    expect(persistedDeadLetters()).toBeNull();
  });
});