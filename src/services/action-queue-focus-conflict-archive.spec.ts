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
import { normalizeDockSnapshotEntry } from './dock-snapshot-entry-normalization.helpers';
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
  it('removes every archived source representation from memory and mirror while retaining unmatched evidence', async () => {
    const raw = focusConflictItem('user-1', 'duplicate-variants');
    raw.action.id = crypto.randomUUID(); raw.action.operationId = crypto.randomUUID();
    const payload = raw.action.payload as FocusSessionPayload;
    const firstEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-1', title: 'First' }, muteWaitTone: false });
    const secondEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-2', title: 'Second' }, muteWaitTone: false });
    if (!firstEntry || !secondEntry) throw new Error('expected test dock entries');
    payload.record.snapshot.entries = [firstEntry, secondEntry];
    const entries = payload.record.snapshot.entries as unknown as Array<Record<string, unknown>>;
    entries[0]!.manualOrder = undefined;
    entries[0]!.inlineArchiveStatus = undefined;
    entries[1]!.manualOrder = undefined;
    const omitted = JSON.parse(JSON.stringify(raw)) as typeof raw;
    const unmatched = focusConflictItem('user-1', 'unmatched');
    service.deadLetterQueue.set([structuredClone(raw), structuredClone(omitted), structuredClone(unmatched)]);
    service.deadLetterSize.set(3);
    const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`;
    localStorage.setItem(mirrorKey, JSON.stringify([raw, omitted, unmatched]));
    await backup.backupDeadLetters([raw, omitted, unmatched], 'user-1');

    const result = await service.archiveRemoteFocusConflict(raw.action.id, focusRemoteEvidence(omitted), {
      observed: raw,
    });

    expect(result.status).toBe('archived');
    expect(service.deadLetterQueue()).toEqual([unmatched]);
    expect(service.deadLetterSize()).toBe(1);
    expect(JSON.parse(localStorage.getItem(mirrorKey) ?? 'null')).toEqual([unmatched]);
    expect(await backup.restoreDeadLetters('user-1')).toEqual([unmatched]);
  });

  it('keeps one visible copy of wire-equivalent survivors of the same Focus session', async () => {
    const selected = await seed();
    const survivor = focusConflictItem('user-1', 'same-session-survivor');
    survivor.action.entityId = selected.action.entityId;
    const record = (survivor.action.payload as FocusSessionPayload).record;
    record.id = selected.action.entityId;
    record.snapshot.session.focusSessionBaseUpdatedAt = undefined;
    const wire = JSON.parse(JSON.stringify(survivor)) as typeof survivor;
    const alternate = { ...wire, failedAt: '2026-01-01T00:01:01.000Z' };
    const mirrorKey = LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY + '.user-1';
    service.deadLetterQueue.set([selected, survivor, wire, alternate]);
    localStorage.setItem(mirrorKey, JSON.stringify([selected, wire, alternate]));
    await backup.backupDeadLetters([selected, survivor, wire, alternate], 'user-1');
    const result = await service.archiveRemoteFocusConflict(selected.action.id, focusRemoteEvidence(selected));
    expect(result.status).toBe('archived');
    expect(service.deadLetterQueue()).toEqual([survivor, alternate]);
    expect(service.deadLetterSize()).toBe(2);
    expect(JSON.parse(localStorage.getItem(mirrorKey) ?? 'null')).toEqual([wire, alternate]);
    expect(await backup.restoreFocusConflictArchives('user-1')).toHaveLength(1);
  });

  it('does not re-add a second JSON representation of another unarchived Focus conflict', async () => {
    const target = focusConflictItem('user-1', 'archive-target');
    target.action.id = crypto.randomUUID(); target.action.operationId = crypto.randomUUID();
    const remaining = focusConflictItem('user-1', 'remaining-duplicate');
    remaining.action.id = crypto.randomUUID(); remaining.action.operationId = crypto.randomUUID();
    (remaining.action as QueuedAction & { retryQueueSupersessions?: unknown }).retryQueueSupersessions = undefined;
    const omitted = JSON.parse(JSON.stringify(remaining)) as typeof remaining;
    const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`;

    service.deadLetterQueue.set([structuredClone(target), structuredClone(omitted)]);
    service.deadLetterSize.set(2);
    localStorage.setItem(mirrorKey, JSON.stringify([target, omitted]));
    await backup.backupDeadLetters([target, remaining, omitted], 'user-1');

    const result = await service.archiveRemoteFocusConflict(
      target.action.id, focusRemoteEvidence(target), { observed: target },
    );

    expect(result.status).toBe('archived');
    expect(service.deadLetterQueue()).toHaveLength(1);
    expect(service.deadLetterQueue()[0]?.action.operationId).toBe(remaining.action.operationId);
    expect(service.deadLetterSize()).toBe(1);
    expect(JSON.parse(localStorage.getItem(mirrorKey) ?? 'null')).toHaveLength(1);
    expect(await backup.restoreDeadLetters('user-1')).toHaveLength(2);
  });
  it('does not revive a survivor archived by another tab during readback', async () => {
    const first = await seed();
    const second = focusConflictItem('user-1', 'concurrent-archive');
    await backup.backupDeadLetters([first, second], 'user-1');
    service.deadLetterQueue.set([first, second]);
    const archive = backup.archiveFocusConflict.bind(backup);
    vi.spyOn(backup, 'archiveFocusConflict').mockImplementationOnce(async (...args) => {
      const result = await archive(...args);
      const other = await archive('user-1', second, focusRemoteEvidence(second));
      expect(other.status).toBe('archived');
      return result;
    });

    expect((await service.archiveRemoteFocusConflict(first.action.id, focusRemoteEvidence(first))).status)
      .toBe('archived');
    expect(service.deadLetterQueue()).toEqual([]);
    expect(service.deadLetterSize()).toBe(0);
    expect(await backup.restoreFocusConflictArchives('user-1')).toHaveLength(2);
    const mirrorKey = LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY + '.user-1';
    expect(JSON.parse(localStorage.getItem(mirrorKey) ?? 'null')).toEqual([]);
  });

  it('retains concurrent same-identity unknown evidence when archive projection cannot prove it', async () => {
    const item = await seed();
    const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`;
    const changed = structuredClone(item);
    (changed.action.payload as FocusSessionPayload).record.snapshot.isDockExpanded = false;
    const archive = backup.archiveFocusConflict.bind(backup);
    vi.spyOn(backup, 'archiveFocusConflict').mockImplementationOnce(async (...args) => {
      const result = await archive(...args);
      if (result.status === 'archived' || result.status === 'already-archived') {
        service.deadLetterQueue.set([structuredClone(item), structuredClone(changed)]);
        service.deadLetterSize.set(2);
        localStorage.setItem(mirrorKey, JSON.stringify([item, changed]));
      }
      return result;
    });

    const result = await service.archiveRemoteFocusConflict(
      item.action.id, focusRemoteEvidence(item), { observed: item },
    );

    expect(result.status).toBe('storage-failed');
    expect(await backup.restoreFocusConflictArchives('user-1')).toHaveLength(1);
    expect(service.deadLetterQueue()).toEqual([item, changed]);
    expect(service.deadLetterSize()).toBe(2);
    expect(JSON.parse(localStorage.getItem(mirrorKey) ?? 'null')).toEqual([item, changed]);
  });

  it('keeps concurrent local-only unmatched evidence instead of overwriting the projection with durable survivors', async () => {
    const item = await seed();
    const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.user-1`;
    const localOnly = focusConflictItem('user-1', 'local-only-unmatched');
    const archive = backup.archiveFocusConflict.bind(backup);
    vi.spyOn(backup, 'archiveFocusConflict').mockImplementationOnce(async (...args) => {
      const result = await archive(...args);
      if (result.status === 'archived' || result.status === 'already-archived') {
        service.deadLetterQueue.set([structuredClone(item), structuredClone(localOnly)]);
        service.deadLetterSize.set(2);
        localStorage.setItem(mirrorKey, JSON.stringify([item, localOnly]));
      }
      return result;
    });

    const result = await service.archiveRemoteFocusConflict(
      item.action.id, focusRemoteEvidence(item), { observed: item },
    );

    expect(result.status).toBe('archived');
    expect(await backup.restoreDeadLetters('user-1')).toEqual([]);
    expect(service.deadLetterQueue()).toEqual([localOnly]);
    expect(service.deadLetterSize()).toBe(1);
    expect(JSON.parse(localStorage.getItem(mirrorKey) ?? 'null')).toEqual([localOnly]);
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
