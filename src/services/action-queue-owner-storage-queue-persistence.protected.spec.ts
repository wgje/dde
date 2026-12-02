import { signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import {
  saveQueueSnapshotForOwner,
  type ActionQueueOwnerQueuePersistenceDeps,
} from './action-queue-owner-storage-queue-persistence';
import type { ActionQueueOwnerStorageRuntime } from './action-queue-owner-storage.types';
import type { QueuedAction } from './action-queue.types';

const owner = 'protected-rebase-owner';

function action(id: string): QueuedAction {
  return {
    id,
    operationId: `operation-${id}`,
    entityId: id,
    entityType: 'task',
    type: 'update',
    payload: { projectId: 'project-protected-rebase', task: { id, title: id, content: '' } as never },
    timestamp: 100,
    localCommittedAt: 100,
    retryCount: 0,
    syncState: 'pending_sync',
    priority: 'normal',
  };
}

function runtime(initial: QueuedAction[]): ActionQueueOwnerStorageRuntime {
  const pending = signal(initial);
  return {
    pendingActions: () => pending(),
    setPendingActions: queue => pending.set(queue),
    setQueueSize: vi.fn(),
    deadLetterQueue: () => [],
    setDeadLetterQueue: vi.fn(),
    setDeadLetterSize: vi.fn(),
    syncSentryContext: vi.fn(),
    freezeQueueWrites: vi.fn(),
    clearQueueFreeze: vi.fn(),
    triggerStorageFailureEscapeMode: vi.fn(),
    saveQueueToStorage: vi.fn(),
    requestQueueProcessing: vi.fn(),
  };
}

describe('protected queue snapshot rebase', () => {
  it('reports a protected restore transition instead of downgrading it to stale', async () => {
    const baseline = action('baseline');
    const concurrent = action('concurrent');
    const candidate = action('candidate');
    const durable = [baseline, concurrent];
    const queueBackup = {
      backupQueue: vi.fn(),
      backupQueueSnapshotIfCurrent: vi.fn().mockResolvedValue({ status: 'stale', queue: durable }),
      restoreQueueSnapshot: vi.fn().mockResolvedValue({
        recordFound: true,
        actions: durable,
        savedAt: '2026-12-02T00:00:00.000Z',
      }),
      updateQueueStrictly: vi.fn().mockResolvedValue({ status: 'protected-restore' }),
    } as unknown as ActionQueueOwnerQueuePersistenceDeps['queueBackup'];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as ActionQueueOwnerQueuePersistenceDeps['logger'];
    const deps: ActionQueueOwnerQueuePersistenceDeps = {
      queueBackup,
      logger,
      getScopedStorageKey: (key, scopedOwner) => `${key}.${scopedOwner}`,
      invalidateLocalQueueSnapshot: vi.fn(),
    };
    const runtimeState = runtime([]);

    const result = await saveQueueSnapshotForOwner(
      owner,
      [baseline, candidate],
      runtimeState,
      deps,
      { originBaseline: { recordFound: true, actions: [baseline] } },
    );

    expect(queueBackup.backupQueueSnapshotIfCurrent).toHaveBeenCalledOnce();
    expect(queueBackup.updateQueueStrictly).toHaveBeenCalledOnce();
    expect(result).toEqual({
      status: 'protected',
      queue: durable,
      protection: { type: 'restore-transition' },
    });
    expect(runtimeState.freezeQueueWrites).not.toHaveBeenCalledWith('storage_failure');
    expect(runtimeState.triggerStorageFailureEscapeMode).not.toHaveBeenCalled();
  });
});