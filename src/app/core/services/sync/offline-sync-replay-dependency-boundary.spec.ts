import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbOfflineCommandStore } from '../../../../services/sync/offline-command-store';
import { OfflineSyncCommandCoordinator } from '../../../../services/sync/offline-sync-command-coordinator';
import { createOfflineSyncCommand, type OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import { OfflineSyncReplayDependencyFrontier } from './offline-sync-replay-dependency-frontier';
import { OfflineSyncCommandReplayProcessor } from './offline-sync-command-replay-processor';
import type { RetryOperationHandler } from './retry-queue.types';

function setup() {
  const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-boundary' });
  const coordinator = new OfflineSyncCommandCoordinator({ store });
  const dispatch = vi.fn(async () => ({ success: true }));
  const handler: RetryOperationHandler = {
    pushTask: vi.fn().mockResolvedValue(true), deleteTask: vi.fn().mockResolvedValue(true),
    pushProject: vi.fn().mockResolvedValue(true), pushConnection: vi.fn().mockResolvedValue(true),
    isSessionExpired: () => false, isOnline: () => true, onProcessingStateChange: () => undefined,
  };
  const processor = new OfflineSyncCommandReplayProcessor({ store, ownerUserId: 'dependency-owner', handler,
    replayOptions: { commands: { 'task.update': dispatch } } });
  const add = async (operationId: string, dependencyOperationIds: string[], nowMs: number) => {
    const command = createOfflineSyncCommand({ ownerUserId: 'dependency-owner', installationId: 'install', deviceId: 'device',
      entityType: 'task', entityId: `entity-${operationId}`, command: 'task.update', intent: {},
      normalizedResultPatch: { id: `entity-${operationId}`, content: operationId }, operationId, dependencyOperationIds, nowMs });
    await coordinator.commitEnvelope(command, command.normalizedResultPatch);
  };
  return { store, dispatch, processor, add };
}

describe('actual replay processor dependency boundary', () => {
  it('never sends a child whose declared parent is missing; exact pending bytes remain exportable', async () => {
    const { store, dispatch, processor, add } = setup();
    await add('child', ['missing-parent'], 100);
    const before = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('dependency-owner');
    await expect(processor.drain()).resolves.toMatchObject({ attempted: 0, acked: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect((await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('dependency-owner')).commands).toEqual(before.commands);
  });
  it.each(['unknown', 'rejected'] as const)('does not treat a %s dependency as a successful parent', async status => {
    const { store, dispatch, processor, add } = setup();
    await add('parent', [], 100); await add('child', ['parent'], 200);
    await store.updateReplayResult({ ownerUserId: 'dependency-owner', operationId: 'parent', status,
      decision: 'synthetic-unconfirmed', updatedAt: '2026-12-06T00:00:00Z' });
    await processor.drain();
    expect(dispatch).not.toHaveBeenCalled();
    expect((await store.listCommands<OfflineSyncCommandEnvelope>('dependency-owner', 'pending')).map(x => x.operationId)).toContain('child');
  });
  it('retains historical outer rejections as valid evidence without dispatching them or their dependents', async () => {
    const { store, add } = setup();
    await add('parent', [], 100);
    await add('child', ['parent'], 200);
    const records = await store.listCommands<OfflineSyncCommandEnvelope>('dependency-owner');
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: 'dependency-owner',
      records: records.map(record => record.operationId === 'parent' ? { ...record, status: 'rejected' } : record),
    });

    expect(frontier.invalidRecords).toEqual([]);
    expect(frontier.takeReady()).toBeNull();
  });
  it('uses actual parent ACK instead of timestamp order to release a child', async () => {
    const { dispatch, processor, add } = setup();
    await add('child', ['parent'], 100); await add('parent', [], 200);
    await expect(processor.drain()).resolves.toMatchObject({ attempted: 2, acked: 2 });
    expect(dispatch.mock.calls.map(call => (call as unknown as [OfflineSyncCommandEnvelope])[0].operationId)).toEqual(['parent', 'child']);
  });
});
