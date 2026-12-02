import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import type { ActionQueueOwnerStorageRuntime } from './action-queue-owner-storage.types';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import type { QueuedAction } from './action-queue.types';
import { LoggerService } from './logger.service';
import { QueueBackupService } from './queue-backup.service';
import { ToastService } from './toast.service';

const owner = 'owner-concurrency';
const mirrorKey = `${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`;

function deleteDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('nanoflow-queue-backup');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('queue test database deletion blocked'));
  });
}

function action(id: string): QueuedAction {
  return {
    id, operationId: crypto.randomUUID(), entityId: id, entityType: 'task', type: 'update',
    payload: { projectId: 'project-concurrency', task: { id, title: id, content: '' } as never },
    timestamp: 100, localCommittedAt: 100, retryCount: 0, syncState: 'pending_sync', priority: 'normal',
  };
}

function runtime(initial: QueuedAction[]): ActionQueueOwnerStorageRuntime {
  const pending = signal(initial);
  return {
    pendingActions: () => pending(), setPendingActions: queue => pending.set(queue),
    setQueueSize: vi.fn(), deadLetterQueue: () => [], setDeadLetterQueue: vi.fn(),
    setDeadLetterSize: vi.fn(), syncSentryContext: vi.fn(), freezeQueueWrites: vi.fn(),
    clearQueueFreeze: vi.fn(), triggerStorageFailureEscapeMode: vi.fn(),
    saveQueueToStorage: vi.fn(), requestQueueProcessing: vi.fn(),
  };
}

describe('owner queue snapshot concurrency with real IndexedDB', () => {
  let service: ActionQueueOwnerStorageService;
  let backup: QueueBackupService;
  let injector: Injector;

  beforeEach(async () => {
    await deleteDatabase();
    localStorage.clear();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    injector = Injector.create({ providers: [
      ActionQueueOwnerStorageService, QueueBackupService,
      { provide: AuthService, useValue: { currentUserId: () => owner } },
      { provide: LoggerService, useValue: { category: () => logger } },
      { provide: ToastService, useValue: { warning: vi.fn(), info: vi.fn() } },
    ] });
    service = runInInjectionContext(injector, () => injector.get(ActionQueueOwnerStorageService));
    backup = injector.get(QueueBackupService);
  });

  afterEach(async () => {
    localStorage.clear();
    await deleteDatabase();
  });

  it('does not erase another writer through a newer mirror or its removal journal', async () => {
    const a = action('origin-a');
    const b = action('concurrent-b');
    await backup.backupQueue([a], owner);
    const staleRuntime = runtime([]);
    await service.loadCurrentQueueFromStorage(1, owner, () => 1, staleRuntime);
    expect(staleRuntime.pendingActions().map(item => item.id)).toEqual([a.id]);

    await backup.updateQueueStrictly(owner, queue => [...queue, b]);
    localStorage.setItem(mirrorKey, JSON.stringify([a, b]));
    await service.saveCurrentQueueToStorage(staleRuntime);
    await service.saveCurrentQueueToStorage(staleRuntime);

    expect(staleRuntime.pendingActions().map(item => item.id)).toEqual([a.id, b.id]);
    expect(JSON.parse(localStorage.getItem(mirrorKey) ?? '[]').map((item: QueuedAction) => item.id)).toEqual([a.id, b.id]);
    expect(staleRuntime.freezeQueueWrites).not.toHaveBeenCalledWith('storage_failure');
    expect(staleRuntime.triggerStorageFailureEscapeMode).not.toHaveBeenCalled();
    expect((await backup.restoreQueue(owner))?.map(item => item.id)).toEqual([a.id, b.id]);
    const recovered = runtime([]);
    await service.loadCurrentQueueFromStorage(2, owner, () => 2, recovered);
    expect(recovered.pendingActions().map(item => item.id)).toEqual([a.id, b.id]);
  });

  it('keeps a protected handoff snapshot refusal out of storage_failure escape mode', async () => {
    const base = action('protected-handoff-snapshot');
    const protectedAction = {
      ...base,
      entityType: 'project' as const,
      entityId: 'project-protected',
      syncState: 'held' as const,
      localHandoff: {
        kind: 'resolved-project-conflict' as const,
        state: 'required' as const,
        ownerUserId: owner,
        projectId: 'project-protected',
        actionId: base.id,
        operationId: base.operationId,
        payloadDigest: 'payload-digest',
        conflictFingerprint: 'conflict-fingerprint',
      },
    } as QueuedAction;
    await backup.backupQueue([protectedAction], owner);
    const current = runtime([]);
    await service.loadCurrentQueueFromStorage(1, owner, () => 1, current);
    expect(current.pendingActions().map(item => item.id)).toEqual([protectedAction.id]);

    current.setPendingActions([]);
    await service.saveCurrentQueueToStorage(current);

    expect((await backup.restoreQueue(owner))?.map(item => item.id)).toEqual([protectedAction.id]);
    expect(current.pendingActions().map(item => item.id)).toEqual([protectedAction.id]);
    expect(current.freezeQueueWrites).not.toHaveBeenCalledWith('storage_failure');
    expect(current.triggerStorageFailureEscapeMode).not.toHaveBeenCalled();
  });

  it('preserves a concurrent IndexedDB queue when the localStorage global getter is denied', async () => {
    const base = action('local-storage-denied-base');
    const concurrent = action('local-storage-denied-concurrent');
    const local = action('local-storage-denied-local');
    await backup.backupQueue([base], owner);
    const current = runtime([]);
    await service.loadCurrentQueueFromStorage(1, owner, () => 1, current);
    await backup.updateQueueStrictly(owner, () => [base, concurrent]);
    current.setPendingActions([base, local]);

    const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => { throw new DOMException('storage access denied', 'SecurityError'); },
    });
    try {
      await service.saveCurrentQueueToStorage(current);
    } finally {
      if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }

    expect((await backup.restoreQueue(owner))?.map(item => item.id)).toEqual([base.id, concurrent.id, local.id]);
    expect(current.freezeQueueWrites).not.toHaveBeenCalledWith('storage_failure');
    expect(current.triggerStorageFailureEscapeMode).not.toHaveBeenCalled();
  });
  it('does not replace an existing durable queue with an explicit snapshot of unknown origin', async () => {
    const a = action('explicit-a');
    const b = action('explicit-b');
    await backup.backupQueue([a, b], owner);
    localStorage.setItem(mirrorKey, JSON.stringify([a, b]));

    await expect(service.persistQueueSnapshotForOwner(owner, [a], runtime([a]))).resolves.toBe(false);
    expect((await backup.restoreQueue(owner))?.map(item => item.id)).toEqual([a.id, b.id]);
  });

  it('does not overwrite newer content for the same operation identity', async () => {
    const previous = action('same-identity');
    const newer = structuredClone(previous);
    (newer.payload as { task: { title: string } }).task.title = 'newer content';
    await backup.backupQueue([previous], owner);
    const staleRuntime = runtime([]);
    await service.loadCurrentQueueFromStorage(1, owner, () => 1, staleRuntime);
    await backup.updateQueueStrictly(owner, () => [newer]);
    localStorage.setItem(mirrorKey, JSON.stringify([newer]));

    await service.saveCurrentQueueToStorage(staleRuntime);

    expect((await backup.restoreQueue(owner))?.[0].payload).toEqual(newer.payload);
  });

  it('does not borrow a newer origin from another runtime of the same owner', async () => {
    const a = action('runtime-origin-a');
    const b = action('runtime-concurrent-b');
    await backup.backupQueue([a], owner);
    const staleRuntime = runtime([]);
    await service.loadCurrentQueueFromStorage(1, owner, () => 1, staleRuntime);
    await backup.updateQueueStrictly(owner, queue => [...queue, b]);
    localStorage.setItem(mirrorKey, JSON.stringify([a, b]));
    const newerRuntime = runtime([]);
    await service.loadCurrentQueueFromStorage(2, owner, () => 2, newerRuntime);
    expect(newerRuntime.pendingActions().map(item => item.id)).toEqual([a.id, b.id]);

    await service.saveCurrentQueueToStorage(staleRuntime);

    expect((await backup.restoreQueue(owner))?.map(item => item.id)).toEqual([a.id, b.id]);
  });

  it('does not overwrite another writer taking an action into syncing', async () => {
    const pending = action('state-transition');
    await backup.backupQueue([pending], owner);
    const staleRuntime = runtime([]);
    await service.loadCurrentQueueFromStorage(1, owner, () => 1, staleRuntime);
    await backup.updateQueueStrictly(owner, queue => queue.map(item => ({ ...item, syncState: 'syncing' })));

    await service.saveCurrentQueueToStorage(staleRuntime);

    expect((await backup.restoreQueue(owner))?.[0].syncState).toBe('syncing');
  });

  it('commits an intentional removal without unioning the deleted action back', async () => {
    const removed = action('intentional-removal');
    await backup.backupQueue([removed], owner);
    const current = runtime([]);
    await service.loadCurrentQueueFromStorage(1, owner, () => 1, current);
    current.setPendingActions([]);

    await service.saveCurrentQueueToStorage(current);

    expect((await backup.restoreQueue(owner))).toEqual([]);
    const recovered = runtime([]);
    await service.loadCurrentQueueFromStorage(2, owner, () => 2, recovered);
    expect(recovered.pendingActions()).toEqual([]);
  });

  it('can durably seed a first queue without any existing owner record', async () => {
    const first = action('fresh-first');
    const pending = runtime([first]);
    await service.saveCurrentQueueToStorage(pending);
    expect((await backup.restoreQueue(owner))?.map(item => item.id)).toEqual([first.id]);
    expect(pending.clearQueueFreeze).toHaveBeenCalled();
  });
});
