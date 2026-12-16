import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ActionQueueStorageService, LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { QueueBackupService } from './queue-backup.service';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { NetworkAwarenessService } from './network-awareness.service';
import { mockSentryLazyLoaderService } from '../test-setup.mocks';
import { createMockContext, mockLoggerService, mockNetworkAwarenessService, mockToastService } from './action-queue-storage.spec-helpers';
import { focusConflictItem, focusRemoteEvidence } from './queue-backup-focus-conflict-archive.spec-helpers';
import { createSyncOperationId } from '../utils/sync-operation-id';
import type { FocusSessionPayload, QueuedAction } from './action-queue.types';

describe('Focus archive service boundary', () => {
  let service: ActionQueueStorageService;
  let backup: QueueBackupService;
  const owner = signal<string | null>('user-1');
  let context = createMockContext();
  beforeEach(() => {
    localStorage.clear(); owner.set('user-1'); vi.stubGlobal('indexedDB', new IDBFactory());
    const injector = Injector.create({ providers: [ActionQueueStorageService,
      ActionQueueOwnerStorageService, ActionQueueSchedulerService, QueueBackupService,
      { provide: LoggerService, useValue: mockLoggerService },
      { provide: ToastService, useValue: mockToastService },
      { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoaderService },
      { provide: NetworkAwarenessService, useValue: mockNetworkAwarenessService },
      { provide: AuthService, useValue: { currentUserId: owner } },
    ] });
    service = runInInjectionContext(injector, () => injector.get(ActionQueueStorageService));
    backup = injector.get(QueueBackupService); context = createMockContext(); service.init(context);
  });
  afterEach(() => { service.reset(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  async function seed() {
    const item = focusConflictItem();
    service.deadLetterQueue.set([item]); service.deadLetterSize.set(1);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`, JSON.stringify([item]));
    await backup.backupDeadLetters([item], 'user-1');
    return item;
  }

  it('removes only the verified archived item and does not replay or acknowledge it', async () => {
    const item = await seed();
    const result = await service.archiveRemoteFocusConflict(item.action.id, focusRemoteEvidence(item));
    expect(result.status).toBe('archived');
    expect(service.deadLetterQueue()).toEqual([]); expect(service.deadLetterSize()).toBe(0);
    expect(context.pendingActions()).toEqual([]); expect(context.processQueue).not.toHaveBeenCalled();
    expect(context.dequeue).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`) ?? 'null')).toEqual([]);
    expect(await backup.restoreFocusConflictArchives('user-1')).toHaveLength(1);
  });

  it('retains the complete source in memory and the mirror when archive persistence fails', async () => {
    const item = await seed(); const before = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`);
    vi.spyOn(backup, 'archiveFocusConflict').mockResolvedValueOnce({ status: 'storage-failed' });
    expect((await service.archiveRemoteFocusConflict(item.action.id, focusRemoteEvidence(item))).status).toBe('storage-failed');
    expect(service.deadLetterQueue()).toEqual([item]); expect(service.deadLetterSize()).toBe(1);
    expect(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`)).toBe(before);
  });

  it('never publishes an old owner result into the new owner view', async () => {
    const item = await seed(); const original = backup.archiveFocusConflict.bind(backup);
    vi.spyOn(backup, 'archiveFocusConflict').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      owner.set('user-2'); service.deadLetterQueue.set([]); service.deadLetterSize.set(0);
      return result;
    });
    expect((await service.archiveRemoteFocusConflict(item.action.id, focusRemoteEvidence(item))).status).toBe('owner-stale');
    expect(service.deadLetterQueue()).toEqual([]);
    expect(await backup.restoreFocusConflictArchives('user-1')).toHaveLength(1);
    expect(await backup.restoreFocusConflictArchives('user-2')).toEqual([]);
  });

  it('retains a task replay identity conflict against generic dismiss or retry until explicit recovery', async () => {
    const item = {
      action: {
        id: 'action-task-conflict', operationId: '00000000-0000-4000-8000-000000000011',
        type: 'update', entityType: 'task', entityId: 'task-1',
        payload: {
          task: { id: 'task-1', title: 'conflict', content: 'local body' },
          projectId: 'project-1', sourceUserId: 'user-1',
          writeIntent: 'task_full_upsert',
        },
        timestamp: 1, localCommittedAt: 1, retryCount: 1, syncState: 'dead_letter',
        lastError: 'SYNC_TASK_REPLAY_IDENTITY_CONFLICT | 任务回放身份冲突，已保留原操作并隔离，禁止继续发起远端写入（retry-identity-mismatch）',
        errorType: 'business',
      },
      failedAt: '2026-12-16T00:01:00.000Z',
      reason: 'business',
    } as unknown as import('./action-queue.types').DeadLetterItem;
    service.deadLetterQueue.set([item]); service.deadLetterSize.set(1);
    const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`;
    localStorage.setItem(mirrorKey, JSON.stringify([item]));
    await backup.backupDeadLetters([item], 'user-1');

    service.dismissDeadLetter(item.action.id, item);
    expect(service.deadLetterQueue()).toEqual([item]);
    expect(service.deadLetterSize()).toBe(1);
    await expect(service.retryDeadLetter(item.action.id, item)).resolves.toBe(false);
    expect(service.deadLetterQueue()).toEqual([item]);
    expect(localStorage.getItem(mirrorKey)).toBe(JSON.stringify([item]));
    expect(await backup.restoreDeadLetters('user-1')).toEqual([item]);
  });
  it('persists an explicit new local operation before archiving the original remote-newer conflict', async () => {
    const item = await seed();
    const remote = focusRemoteEvidence(item);
    const originalPayload = item.action.payload as FocusSessionPayload;
    const record = structuredClone(originalPayload.record);
    record.updatedAt = '2026-01-01T00:02:00.001Z';
    record.snapshot.savedAt = record.updatedAt;
    record.endedAt = null;
    const replacement = {
      kind: 'apply-local-as-new-operation' as const,
      operationId: createSyncOperationId(),
      createdAt: '2026-01-01T00:03:00.000Z',
      payload: { ...structuredClone(originalPayload), record },
    };
    const pending: QueuedAction = {
      id: 'action-local-replacement', operationId: replacement.operationId,
      type: 'update', entityType: 'focus-session', entityId: item.action.entityId,
      payload: replacement.payload, timestamp: 1, retryCount: 0, syncState: 'pending_sync',
    };
    context.pendingActions.set([pending]);

    const result = await service.archiveRemoteFocusConflict(item.action.id, remote, {
      observed: item,
      replacement,
    });

    expect(result).toMatchObject({
      status: 'archived',
      archive: {
        decision: 'apply-local-as-new-operation',
        item,
        remoteEvidence: remote,
        replacement,
        replacementDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      },
    });
    expect(service.deadLetterQueue()).toEqual([]);
    expect(await backup.restoreDeadLetters('user-1')).toEqual([]);
    const archives = await backup.restoreFocusConflictArchives('user-1');
    expect(archives?.[0].item.action.operationId).toBe(item.action.operationId);
    expect(archives?.[0].replacement?.operationId).toBe(replacement.operationId);
    expect(context.pendingActions()).toEqual([pending]);
  });

  it('retains the source if the owner mirror cannot be updated after durable archive', async () => {
    const item = await seed();
    const original = localStorage;
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => original.getItem(key),
      removeItem: (key: string) => original.removeItem(key),
      setItem: (key: string, value: string) => {
        if (key === `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`) throw new Error('quota');
        original.setItem(key, value);
      },
    });
    expect((await service.archiveRemoteFocusConflict(item.action.id, focusRemoteEvidence(item))).status).toBe('storage-failed');
    expect(service.deadLetterQueue()).toEqual([item]); expect(service.deadLetterSize()).toBe(1);
    expect(await backup.restoreFocusConflictArchives('user-1')).toHaveLength(1);
  });
});
