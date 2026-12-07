import { describe, expect, it, vi } from 'vitest';
import { ActionQueueRetrySupersessionController, type ActionQueueRetrySupersessionControllerOptions } from './action-queue-retry-supersession.controller';
import type { QueuedAction } from './action-queue.types';
import type { QueueBackupStrictUpdateResult } from './queue-backup.service';
import type { ActionQueueRetrySupersessionSelection } from './action-queue-retry-supersession.controller';
function fixture() {
  let auth = 'auth-a';
  const queue: QueuedAction[] = [{ id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task', entityId: crypto.randomUUID(),
    payload: { task: { id: 'task' }, projectId: 'project' } as QueuedAction['payload'], timestamp: 1, retryCount: 0 }];
  const options: ActionQueueRetrySupersessionControllerOptions = {
    getCurrentOwnerUserId: () => 'owner', getQueueGeneration: () => 1, getSessionGeneration: () => 1,
    captureAuthFence: () => auth, isQueueContextCurrent: () => true, isSessionContextCurrent: () => true, isOwnerStorageLoaded: () => true,
    acquireWriterLease: vi.fn(async () => { throw new Error('network writer is busy'); }),
    restoreQueueSnapshot: vi.fn(async () => ({ recordFound: true, actions: [], savedAt: 'saved' })),
    persistQueueMutationStrictlyForOwner: vi.fn(async (): Promise<QueueBackupStrictUpdateResult> => ({ status: 'storage-failed' })),
    inspectRetryTargets: vi.fn(async (): Promise<ActionQueueRetrySupersessionSelection> => ({ status: 'ready', retryItems: [{ id: crypto.randomUUID(), operationId: crypto.randomUUID() }] })),
    reserveRetrySupersession: vi.fn(async () => true), settleRetrySupersessions: vi.fn(async () => true), applyPersistedCurrentOwnerQueue: vi.fn(), warn: vi.fn(),
  };
  const controller = new ActionQueueRetrySupersessionController(options);
  return { controller, options, queue, retire: () => { auth = 'auth-retired'; } };
}

describe('local mutation retry reservations without cloud-writer blocking', () => {
  it('reserves exact prior RetryQueue identities before snapshot hashing and never writes runnable actions', async () => {
    const f = fixture();
    const result = await f.controller.runLocalMutationWithReservations('owner', f.queue, () => true, async (actions, current) => {
      expect(current()).toBe(true); expect(f.options.reserveRetrySupersession).toHaveBeenCalledOnce();
      expect(actions[0].id).toBe(f.queue[0].id); expect(actions[0].operationId).toBe(f.queue[0].operationId);
      expect(actions[0].retryQueueSupersessions).toEqual([expect.objectContaining({ actionId: f.queue[0].id, actionOperationId: f.queue[0].operationId, ownerUserId: 'owner' })]);
      return 'snapshot-journal-sealed';
    });
    expect(result).toBe('snapshot-journal-sealed'); expect(f.options.acquireWriterLease).not.toHaveBeenCalled();
    expect(f.options.persistQueueMutationStrictlyForOwner).not.toHaveBeenCalled(); expect(f.options.settleRetrySupersessions).not.toHaveBeenCalled();
    expect(f.queue[0].retryQueueSupersessions).toBeUndefined();
  });
  it('unknown retry inspection blocks before reserve/commit rather than deleting old retry sources', async () => {
    const f = fixture(); f.options.inspectRetryTargets = vi.fn(async (): Promise<ActionQueueRetrySupersessionSelection> => ({ status: 'unknown' }));
    const commit = vi.fn(); await expect(f.controller.runLocalMutationWithReservations('owner', f.queue, () => true, commit)).resolves.toBeNull();
    expect(commit).not.toHaveBeenCalled(); expect(f.options.reserveRetrySupersession).not.toHaveBeenCalled(); expect(f.options.settleRetrySupersessions).not.toHaveBeenCalled();
  });
  it('failed exact-ID reservation never releases old retry identities or starts the snapshot saga', async () => {
    const f = fixture(); f.options.reserveRetrySupersession = vi.fn(async () => false); const commit = vi.fn();
    await expect(f.controller.runLocalMutationWithReservations('owner', f.queue, () => true, commit)).resolves.toBeNull();
    expect(commit).not.toHaveBeenCalled(); expect(f.options.settleRetrySupersessions).not.toHaveBeenCalled();
  });
  it('an Auth incarnation change during inspection cannot authorize a later local commit', async () => {
    const f = fixture(); f.options.inspectRetryTargets = vi.fn(async (): Promise<ActionQueueRetrySupersessionSelection> => { f.retire(); return { status: 'ready', retryItems: [] }; });
    const commit = vi.fn(); await expect(f.controller.runLocalMutationWithReservations('owner', f.queue, () => true, commit)).resolves.toBeNull(); expect(commit).not.toHaveBeenCalled();
  });
  it('a thrown saga does not settle or remove the retry reservation source', async () => {
    const f = fixture();
    await expect(f.controller.runLocalMutationWithReservations('owner', f.queue, () => true, async () => { throw new Error('snapshot aborted'); })).resolves.toBeNull();
    expect(f.options.reserveRetrySupersession).toHaveBeenCalledOnce(); expect(f.options.settleRetrySupersessions).not.toHaveBeenCalled();
  });
});
