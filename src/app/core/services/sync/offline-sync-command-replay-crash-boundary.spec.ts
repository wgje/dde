import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbOfflineCommandStore } from '../../../../services/sync/offline-command-store';
import { OfflineSyncCommandCoordinator } from '../../../../services/sync/offline-sync-command-coordinator';
import { createOfflineSyncCommand } from '../../../../services/sync/offline-sync-command-envelope';
import { OfflineSyncCommandReplayProcessor } from './offline-sync-command-replay-processor';
import type { RetryOperationHandler } from './retry-queue.types';

function handler(): RetryOperationHandler {
  return {
    pushTask: vi.fn(),
    deleteTask: vi.fn(),
    pushProject: vi.fn(),
    pushConnection: vi.fn(),
    isOnline: () => true,
    isSessionExpired: () => false,
    onProcessingStateChange: () => undefined,
  };
}

describe('offline sync command replay crash boundaries', () => {
  it('reopens after remote apply and failed local ACK without dispatching before receipt reconciliation', async () => {
    const indexedDb = new IDBFactory();
    const options = { indexedDb, dbName: 'repo-replay-crash-boundary' };
    const store = new IndexedDbOfflineCommandStore(options);
    const ownerUserId = 'crash-owner';
    const candidate = createOfflineSyncCommand({
      ownerUserId,
      installationId: 'install',
      deviceId: 'device',
      operationId: 'original-operation',
      entityType: 'task',
      entityId: 'original-task',
      command: 'task.update',
      intent: {},
      normalizedResultPatch: { id: 'original-task', content: 'preserve' },
      nowMs: 1000,
    });
    await new OfflineSyncCommandCoordinator({ store }).commitEnvelope(
      candidate,
      candidate.normalizedResultPatch,
    );
    const update = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async request => {
      if (request.status === 'acked') throw new Error('crash before ACK commit');
      return update(request);
    });
    const firstDispatch = vi.fn(async () => ({ success: true }));
    await new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId,
      handler: handler(),
      replayOptions: { commands: { 'task.update': firstDispatch } },
    }).drain();

    const reopened = new IndexedDbOfflineCommandStore(options);
    const events: string[] = [];
    await new OfflineSyncCommandReplayProcessor({
      store: reopened,
      ownerUserId,
      handler: handler(),
      replayOptions: {
        commands: {
          'task.update': async () => {
            events.push('dispatch');
            return { success: true };
          },
        },
        reconcileUnknownOutcome: async () => {
          events.push('reconcile');
          return 'settled';
        },
      },
    }).drain();

    expect(firstDispatch).toHaveBeenCalledOnce();
    expect(events).toEqual(['reconcile']);
    expect((await reopened.listCommands(ownerUserId))[0]).toMatchObject({
      operationId: candidate.operationId,
      status: 'acked',
    });
  });

  it('performs zero cloud dispatch when the durable sent claim rejects', async () => {
    const store = new IndexedDbOfflineCommandStore({
      indexedDb: new IDBFactory(),
      dbName: 'repo-replay-claim-failure',
    });
    const ownerUserId = 'claim-failure-owner';
    const candidate = createOfflineSyncCommand({
      ownerUserId,
      installationId: 'install',
      deviceId: 'device',
      operationId: 'claim-failure-operation',
      entityType: 'task',
      entityId: 'claim-failure-task',
      command: 'task.update',
      intent: {},
      normalizedResultPatch: { id: 'claim-failure-task', content: 'preserve' },
      nowMs: 1000,
    });
    await new OfflineSyncCommandCoordinator({ store }).commitEnvelope(
      candidate,
      candidate.normalizedResultPatch,
    );
    const update = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async request => {
      if (request.status === 'sent') throw new Error('claim storage rejected');
      return update(request);
    });
    const dispatch = vi.fn(async () => ({ success: true }));

    await expect(new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId,
      handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch } },
    }).drain()).resolves.toEqual({
      attempted: 1,
      acked: 0,
      rejected: 0,
      unknown: 0,
      unsupported: 0,
    });

    expect(dispatch).not.toHaveBeenCalled();
    const exported = await store.exportOwner(ownerUserId);
    expect(exported.commands[0]).toMatchObject({
      operationId: candidate.operationId,
      status: 'pending',
      command: candidate,
    });
  });
});
