import { runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';

import { createMockDestroyRef } from '../test-setup.mocks';
import { ActionQueueService } from './action-queue.service';
import { writeOwnerScopedLocalStorageValue } from './action-queue-owner-storage-local-helpers';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import type { QueuedAction, TaskPayload } from './action-queue.types';
import {
  createActionQueueServiceTestInjector,
  createMockTask,
  mockQueueBackupState,
  resetActionQueueServiceMocks,
} from './action-queue-service-test-harness.spec-helpers';

describe('ActionQueueService project pending write state', () => {
  it('reconciles only a verified peer settlement from the in-memory task queue', async () => {
    localStorage.clear();
    resetActionQueueServiceMocks();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const owner = 'test-user';
    const project = 'project-1';
    const taskId = crypto.randomUUID();
    const action = {
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      type: 'update',
      entityType: 'task',
      entityId: taskId,
      payload: { task: createMockTask({ id: taskId }), projectId: project, sourceUserId: owner },
      timestamp: Date.now(),
      retryCount: 0,
      syncState: 'pending_sync',
    } satisfies QueuedAction<TaskPayload>;
    const unrelated = {
      ...action,
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      payload: { ...action.payload, projectId: 'project-2' },
    };
    mockQueueBackupState.persistedQueue = [action, unrelated];
    mockQueueBackupState.recordFound = true;

    const { destroyRef, destroy } = createMockDestroyRef();
    const injector = createActionQueueServiceTestInjector(signal(owner), destroyRef);
    const service = injector.get(ActionQueueService);
    const mirrorKey = LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY;
    const scopedKey = (base: string, scope: string) => base + '.' + scope;
    try {
      await service.reloadFromStorageForCurrentOwner();
      expect(service.getProjectPendingWriteState(project, owner)).toBe('pending');

      mockQueueBackupState.persistedQueue = [unrelated];
      expect(await service.reconcilePeerTaskQueueView(project, owner, () => true)).toBe(false);

      writeOwnerScopedLocalStorageValue(mirrorKey, owner, [action, unrelated], scopedKey);
      writeOwnerScopedLocalStorageValue(mirrorKey, owner, [unrelated], scopedKey);

      const newerWrite = { ...action, id: crypto.randomUUID(), operationId: crypto.randomUUID() };
      mockQueueBackupState.persistedQueue = [newerWrite, unrelated];
      expect(await service.reconcilePeerTaskQueueView(project, owner, () => true)).toBe(false);
      expect(service.getProjectPendingWriteState(project, owner)).toBe('pending');

      mockQueueBackupState.persistedQueue = [unrelated];
      expect(await service.reconcilePeerTaskQueueView(project, owner, () => false)).toBe(false);
      expect(await service.reconcilePeerTaskQueueView(project, owner, () => true)).toBe(true);
      expect(service.getProjectPendingWriteState(project, owner)).toBe('clear');
      expect(service.pendingActions().map(item => item.id)).toEqual([unrelated.id]);
      expect(mockQueueBackupState.persistedQueue).toEqual([unrelated]);
      expect(JSON.parse(localStorage.getItem(scopedKey(mirrorKey, owner)) ?? 'null')).toEqual([unrelated]);
    } finally {
      service.reset();
      destroy();
      online.mockRestore();
      localStorage.clear();
    }
  });

  it('keeps authoritative refresh blocked for a restored task write without project ownership', async () => {
    localStorage.clear();
    resetActionQueueServiceMocks();
    Object.defineProperty(navigator, 'onLine', {
      value: false,
      writable: true,
      configurable: true,
    });

    const taskId = crypto.randomUUID();
    const legacyAction = {
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      type: 'update',
      entityType: 'task',
      entityId: taskId,
      payload: {
        task: createMockTask({ id: taskId }),
        sourceUserId: 'test-user',
      } as unknown as TaskPayload,
      timestamp: Date.now(),
      retryCount: 0,
      syncState: 'pending_sync',
    } satisfies QueuedAction<TaskPayload>;
    mockQueueBackupState.persistedQueue = [legacyAction];
    mockQueueBackupState.recordFound = true;

    const { destroyRef, destroy } = createMockDestroyRef();
    const injector = createActionQueueServiceTestInjector(signal('test-user'), destroyRef);
    let service!: ActionQueueService;
    runInInjectionContext(injector, () => {
      service = injector.get(ActionQueueService);
    });

    try {
      await service.reloadFromStorageForCurrentOwner();
      await vi.waitFor(() => expect(service.pendingActions()).toEqual([
        expect.objectContaining({ id: legacyAction.id, payload: legacyAction.payload }),
      ]));
      expect(service.getProjectPendingWriteState('project-1', 'test-user')).toBe('unknown');
    } finally {
      service.reset();
      destroy();
      localStorage.clear();
    }
  });
});
