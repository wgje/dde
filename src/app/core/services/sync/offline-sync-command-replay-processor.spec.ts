import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createOfflineSyncCommand, type OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import { IndexedDbOfflineCommandStore } from '../../../../services/sync/offline-command-store';
import { OfflineSyncCommandCoordinator } from '../../../../services/sync/offline-sync-command-coordinator';
import { createOfflineSyncCommandRpcDispatchers, createOfflineSyncCommandEnvelopeDispatchers, reconcileOfflineSyncCommandReceipt, type OfflineSyncCommandRpcReplayClient } from './offline-sync-command-replay-adapter';
import { OfflineSyncCommandReplayProcessor } from './offline-sync-command-replay-processor';
import type { RetryOperationHandler } from './retry-queue.types';

function handler(): RetryOperationHandler {
  return {
    pushTask: vi.fn().mockResolvedValue(true), deleteTask: vi.fn().mockResolvedValue(true),
    pushProject: vi.fn().mockResolvedValue(true), pushConnection: vi.fn().mockResolvedValue(true),
    isSessionExpired: () => false, isOnline: () => true, onProcessingStateChange: () => undefined,
  };
}

function command(operationId: string, kind: 'task.update' | 'preference.delete'): OfflineSyncCommandEnvelope {
  return createOfflineSyncCommand({
    ownerUserId: 'owner-replay', installationId: 'installation-1', deviceId: 'device-1',
    entityType: kind.startsWith('task') ? 'task' : 'preference', entityId: `entity-${operationId}`,
    command: kind, intent: {}, normalizedResultPatch: { id: `entity-${operationId}`, content: 'offline' },
    operationId, nowMs: operationId === 'op-task' ? 1_000 : 2_000,
  });
}

describe('offline-sync-command-replay-processor', () => {
  it('quarantines remotely accepted commands whose domain apply did not succeed', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-processor-domain-reject-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = command('op-domain-error', 'task.update');
    await coordinator.commitEnvelope(candidate, { id: 'entity-op-domain-error', content: 'offline' });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: 'owner-replay',
      handler: handler(),
      replayOptions: { commands: { 'task.update': vi.fn().mockResolvedValue({
        success: false,
        decision: 'domain-apply-error',
        rawResponse: { domainApplyStatus: 'domain-apply-error', appliedToDomainTables: false },
      }) } },
    });

    await expect(processor.drain()).resolves.toMatchObject({ rejected: 1, acked: 0 });
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-replay');
    expect(exported.commands[0]).toMatchObject({ status: 'rejected' });
    expect(exported.audits[0]).toMatchObject({
      remoteDecision: 'domain-apply-error',
      remoteResponse: { domainApplyStatus: 'domain-apply-error', appliedToDomainTables: false },
    });
    expect(exported.quarantine).toContainEqual(expect.objectContaining({
      reason: 'remote-replay-not-applied:domain-apply-error',
      raw: expect.objectContaining({ command: candidate }),
    }));
  });

  it.each(['pending', 'unknown'] as const)('exports and restores a %s stale no-op without acknowledging or changing command identity', async status => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: `stale-domain-${status}` });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = createOfflineSyncCommand({
      ownerUserId: 'owner-replay', installationId: 'installation-1', deviceId: 'device-1',
      entityType: 'black_box_entry', entityId: 'blackbox-1', command: 'black_box_entry.update',
      intent: { content: 'offline-update' }, normalizedResultPatch: { id: 'blackbox-1', content: 'kept-local' },
      baseUpdatedAt: '2026-11-14T00:00:00Z', operationId: `op-stale-${status}`, status, nowMs: 1_000,
    });
    const domainApplyResult = { status: 'applied', stale_payload: true, updated_at: '2026-11-14T00:01:00Z' };
    const confirmation = {
      status: 'applied' as const, domainApplyStatus: 'applied', appliedToDomainTables: true,
      domainApplyResult, serverUpdatedAt: '2026-11-14T00:01:00Z',
      raw: {
        operationId: candidate.operationId,
        commandDigest: 'c9a6ea7db738d8cb5fc354f55fd74805f0b1308183ce1b7cdaffb05d5502c619',
        commandIdentity: {
          identityVersion: 1, schemaVersion: candidate.schemaVersion, operationId: candidate.operationId,
          ownerUserId: candidate.ownerUserId, installationId: candidate.installationId, deviceId: candidate.deviceId,
          logicalClock: candidate.logicalClock, entityType: candidate.entityType, entityId: candidate.entityId,
          projectId: candidate.projectId ?? null, command: candidate.command, intent: candidate.intent,
          baseVersion: candidate.baseVersion ?? null, baseUpdatedAt: candidate.baseUpdatedAt ?? null,
          normalizedResultPatch: candidate.normalizedResultPatch, dependencyOperationIds: candidate.dependencyOperationIds,
          fieldVersions: {},
        },
        domainApplyResult,
      },
    };
    const ingest = { status: 'idempotent-replay' as const, raw: { receipt: 'original-ingest' } };
    const applyOfflineCommand = vi.fn().mockResolvedValue(ingest);
    const dispatchers = createOfflineSyncCommandEnvelopeDispatchers({
      applyOfflineCommand, getOfflineCommandStatus: vi.fn().mockResolvedValue(confirmation),
    });
    await coordinator.commitEnvelope(candidate, { id: 'blackbox-1', content: 'kept-local' });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: candidate.ownerUserId, handler: handler(),
      replayOptions: {
        commands: dispatchers,
        reconcileUnknownOutcome: async envelope => reconcileOfflineSyncCommandReceipt(envelope, confirmation),
      },
    });

    await expect(processor.drain()).resolves.toMatchObject({ rejected: 1, acked: 0 });
    expect(applyOfflineCommand).toHaveBeenCalledWith({ operationId: candidate.operationId, command: candidate });
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(candidate.ownerUserId);
    expect(exported.commands[0]).toMatchObject({ status: 'rejected', operationId: candidate.operationId });
    expect(exported.commands[0].command).toMatchObject({
      ...candidate, status: 'rejected', decision: 'stale-payload',
    });
    expect(exported.audits[0]).toMatchObject({
      queueResult: 'rejected', remoteDecision: 'stale-payload',
      remoteResponse: { ingest: ingest.raw, confirmation: confirmation.raw },
    });
    expect(exported.audits[0].serverUpdatedAt).toBeUndefined();
    expect(exported.quarantine).toContainEqual(expect.objectContaining({
      reason: 'remote-replay-not-applied:stale-payload',
      raw: expect.objectContaining({ command: candidate }),
    }));
    const restored = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: `restored-stale-domain-${status}` });
    await restored.restoreOwner(exported);
    expect(await restored.exportOwner(candidate.ownerUserId)).toEqual(exported);
  });

  it('exports and restores skipped offline task-delete intent instead of acknowledging it', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'task-delete-skip-replay-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = createOfflineSyncCommand({
      ownerUserId: 'owner-replay', installationId: 'installation-1', deviceId: 'device-1',
      entityType: 'task', entityId: 'task-skipped', projectId: 'project-1', command: 'task.delete',
      intent: { delete: true }, normalizedResultPatch: { id: 'task-skipped', projectId: 'project-1' },
      baseUpdatedAt: null, operationId: 'op-task-delete-skipped', nowMs: 1_000,
    });
    const serverResponse = {
      status: 'applied', operation_id: candidate.operationId, project_id: 'project-1',
      deleted_count: 0, attachment_paths: [], skipped_ids: ['task-skipped'],
    };
    const deleteTasks = vi.fn().mockResolvedValue({
      status: 'applied', affectedCount: 0, attachmentPaths: [], skippedIds: ['task-skipped'], raw: serverResponse,
    });
    await coordinator.commitEnvelope(candidate, { id: 'task-skipped', projectId: 'project-1' });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: candidate.ownerUserId, handler: handler(),
      replayOptions: {
        commands: createOfflineSyncCommandRpcDispatchers({ deleteTasks } as unknown as OfflineSyncCommandRpcReplayClient),
      },
    });

    await expect(processor.drain()).resolves.toMatchObject({ rejected: 1, acked: 0 });
    expect(deleteTasks).toHaveBeenCalledWith(expect.objectContaining({
      operationId: candidate.operationId, projectId: 'project-1', taskIds: ['task-skipped'],
      baseUpdatedAt: null, deleteMode: 'soft',
    }));
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(candidate.ownerUserId);
    expect(exported.commands[0]).toMatchObject({ status: 'rejected', operationId: candidate.operationId });
    expect(exported.commands[0].command).toMatchObject({
      ...candidate, status: 'rejected', decision: 'task-delete-skipped',
    });
    expect(exported.audits[0]).toMatchObject({
      queueResult: 'rejected', remoteDecision: 'task-delete-skipped',
      remoteResponse: { response: serverResponse, skippedIds: ['task-skipped'] },
    });
    expect(exported.quarantine).toContainEqual(expect.objectContaining({
      reason: 'remote-replay-not-applied:task-delete-skipped',
      raw: expect.objectContaining({ command: candidate }),
    }));

    const restored = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'restored-task-delete-skip-replay-test' });
    await restored.restoreOwner(exported);
    expect(await restored.exportOwner(candidate.ownerUserId)).toEqual(exported);
  });

  it('settles supported and unsupported commands into the durable command/audit/quarantine chain', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-processor-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(command('op-task', 'task.update'), { id: 'entity-op-task', content: 'offline' });
    await coordinator.commitEnvelope(command('op-pref', 'preference.delete'), { id: 'entity-op-pref' });
    const upsertTask = vi.fn().mockResolvedValue({ status: 'applied', decision: 'accepted', raw: { status: 'applied' }, serverUpdatedAt: '2026-11-14T00:00:01.000Z' });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-replay', handler: handler(),
      replayOptions: { commands: createOfflineSyncCommandRpcDispatchers({ upsertTask } as unknown as OfflineSyncCommandRpcReplayClient) },
      now: () => '2026-11-14T00:00:02.000Z',
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 2, acked: 1, rejected: 0, unknown: 0, unsupported: 1 });
    expect(upsertTask).toHaveBeenCalledOnce();
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-replay');
    expect(exported.commands.find(item => item.operationId === 'op-task')).toMatchObject({ status: 'acked' });
    expect(exported.audits.find(item => item.operationId === 'op-task')).toMatchObject({
      queueResult: 'acked', remoteDecision: 'accepted', serverUpdatedAt: '2026-11-14T00:00:01.000Z',
      remoteResponse: { status: 'applied' },
    });
    expect(exported.commands.find(item => item.operationId === 'op-pref')).toMatchObject({ status: 'rejected' });
    expect(exported.quarantine.some(item => item.reason === 'intentionally-quarantined-command')).toBe(true);
  });
});
