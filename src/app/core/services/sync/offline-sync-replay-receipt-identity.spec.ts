import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbOfflineCommandStore } from '../../../../services/sync/offline-command-store';
import { OfflineSyncCommandCoordinator } from '../../../../services/sync/offline-sync-command-coordinator';
import { createOfflineSyncCommand, type OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import { OfflineSyncCommandReplayProcessor } from './offline-sync-command-replay-processor';
import { OfflineSyncReplayDependencyFrontier } from './offline-sync-replay-dependency-frontier';
import type { RetryOperationHandler } from './retry-queue.types';

it('does not release a dependent from an ACK receipt bound to a different immutable parent command', async () => {
  const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'receipt-command-binding' });
  const coordinator = new OfflineSyncCommandCoordinator({ store });
  for (const [operationId, dependencies, time] of [['parent', [], 100], ['child', ['parent'], 200]] as const) {
    const command = createOfflineSyncCommand({ ownerUserId: 'receipt-owner', installationId: 'install', deviceId: 'device',
      entityType: 'task', entityId: `entity-${operationId}`, command: 'task.update', intent: {},
      normalizedResultPatch: { id: `entity-${operationId}`, content: operationId }, operationId,
      dependencyOperationIds: [...dependencies], nowMs: time });
    await coordinator.commitEnvelope(command, command.normalizedResultPatch);
  }
  const update = store.updateReplayResult.bind(store);
  vi.spyOn(store, 'updateReplayResult').mockImplementation(async request => {
    const receipt = await update<OfflineSyncCommandEnvelope>(request);
    if (request.operationId !== 'parent' || request.status !== 'acked' || !receipt) return receipt;
    return { ...receipt, entityId: 'replacement-parent', command: { ...receipt.command,
      entityId: 'replacement-parent', normalizedResultPatch: { id: 'replacement-parent', content: 'different immutable bytes' } } };
  });
  const dispatch = vi.fn(async () => ({ success: true }));
  const handler: RetryOperationHandler = { pushTask: vi.fn(), deleteTask: vi.fn(), pushProject: vi.fn(), pushConnection: vi.fn(),
    isSessionExpired: () => false, isOnline: () => true, onProcessingStateChange: () => undefined };
  const processor = new OfflineSyncCommandReplayProcessor({ store, ownerUserId: 'receipt-owner', handler,
    replayOptions: { commands: { 'task.update': dispatch } } });
  await processor.drain();
  expect(dispatch.mock.calls.map(call => (call as unknown as [OfflineSyncCommandEnvelope])[0].operationId)).toEqual(['parent']);
  expect((await store.listCommands<OfflineSyncCommandEnvelope>('receipt-owner', 'pending')).map(item => item.operationId))
    .toEqual(['child']);
});

it('does not satisfy children from two conflicting ACK envelopes sharing one operation identity', () => {
  const make = (operationId: string, entityId: string, dependencies: string[], status: 'acked' | 'pending') => {
    const command = createOfflineSyncCommand({ ownerUserId: 'duplicate-owner', installationId: 'install', deviceId: 'device',
      entityType: 'task', entityId, command: 'task.update', intent: {}, normalizedResultPatch: { id: entityId, content: entityId },
      operationId, dependencyOperationIds: dependencies, nowMs: 100, status });
    return { key: `duplicate-owner:command:${operationId}`, ownerUserId: 'duplicate-owner', operationId, entityType: 'task', entityId,
      command, status, createdAt: command.createdAtIso, updatedAt: command.createdAtIso, schemaVersion: 1 as const };
  };
  const frontier = new OfflineSyncReplayDependencyFrontier({ ownerUserId: 'duplicate-owner', records: [
    make('parent', 'original-parent', [], 'acked'), make('parent', 'conflicting-parent', [], 'acked'),
    make('child', 'child', ['parent'], 'pending'),
  ] });
  expect(frontier.takeReady()).toBeNull();
  expect(frontier.invalidRecords).toHaveLength(2);
});
