import { describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createOfflineSyncCommand, type OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import { IndexedDbOfflineCommandStore, type OfflineCommandRecord } from '../../../../services/sync/offline-command-store';
import { OfflineSyncCommandCoordinator } from '../../../../services/sync/offline-sync-command-coordinator';
import { applyOfflineSyncProjectionPull } from '../../../../services/sync/offline-sync-projection-pull';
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

function dependencyCommand(
  operationId: string,
  dependencyOperationIds: string[],
  nowMs = 1_000,
  ownerUserId = 'owner-dependency',
): OfflineSyncCommandEnvelope {
  return createOfflineSyncCommand({
    ownerUserId, installationId: 'installation-1', deviceId: 'device-1', entityType: 'task',
    entityId: `entity-${operationId}`, command: 'task.update', intent: {},
    normalizedResultPatch: { id: `entity-${operationId}`, content: operationId },
    operationId, dependencyOperationIds, nowMs,
  });
}
describe('offline-sync-command-replay-processor', () => {
  it('holds a buffered edit after a late delete changes its lifecycle eligibility before send', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-late-delete' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const edit = command('late-edit', 'task.update');
    const capture = (operationId: string, kind: 'task.create' | 'task.delete' | 'task.update' | 'task.restore', clock: number) =>
      coordinator.commitEnvelope(createOfflineSyncCommand({
        ...edit, operationId, command: kind, nowMs: clock, logicalClock: { physicalMs: clock, logical: 0 },
        normalizedResultPatch: kind === 'task.create' ? { content: 'before' }
          : kind === 'task.update' ? { content: 'offline' } : {},
      }));
    await capture('initial', 'task.create', 100);
    await store.updateReplayResult({ ownerUserId: edit.ownerUserId, operationId: 'initial', status: 'acked' });
    await capture(edit.operationId, 'task.update', 250);
    await capture('restore', 'task.restore', 300);
    await store.updateReplayResult({ ownerUserId: edit.ownerUserId, operationId: 'restore', status: 'acked' });
    const update = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async request => {
      if (request.operationId === edit.operationId && request.status === 'sent') await capture('delete', 'task.delete', 200);
      return await update(request);
    });
    const send = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: edit.ownerUserId, handler: handler(), replayOptions: { commands: { 'task.update': send } },
    });

    await processor.drain();
    expect(send).not.toHaveBeenCalled();
    expect(await store.getCommand(edit.ownerUserId, edit.operationId)).toMatchObject({ status: 'pending' });
    expect(await store.listConflictEvidence(edit.ownerUserId)).toContainEqual(expect.objectContaining({
      losingOperationId: edit.operationId, winningOperationId: 'delete',
    }));

    const unrelated = command('independent-after-hold', 'task.update');
    await coordinator.commitEnvelope(unrelated);
    await applyOfflineSyncProjectionPull({
      ownerUserId: edit.ownerUserId, store,
      rows: [{ ownerUserId: edit.ownerUserId, entityType: 'task', entityId: edit.entityId,
        fields: { title: 'remotely edited' },
        fieldVersions: { title: { physicalMs: 400, logical: 0, deviceId: 'device-remote', operationId: 'remote-title' } },
        updatedAt: '2026-12-29T00:00:00.000Z' }],
    });
    await processor.drain();
    expect(send.mock.calls.map(([envelope]) => envelope.operationId)).toEqual([unrelated.operationId]);
    expect(await store.getCommand(edit.ownerUserId, edit.operationId)).toMatchObject({ status: 'pending' });
  });

  it('quarantines remotely accepted commands whose domain apply did not succeed', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-processor-domain-reject-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = command('op-domain-error', 'task.update');
    await coordinator.commitEnvelope(candidate, { id: 'entity-op-domain-error', content: 'offline' });
    const updateReplayResult = vi.spyOn(store, 'updateReplayResult');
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
    expect(updateReplayResult).toHaveBeenCalledWith(expect.objectContaining({
      status: 'rejected',
      expectedStatus: 'sent',
      quarantineEvidence: expect.objectContaining({
        reason: 'remote-replay-not-applied:domain-apply-error',
        key: 'owner-replay:quarantine:replay:op-domain-error',
      }),
    }));
  });

  it('keeps a remotely rejected command sent when its quarantine evidence cannot be committed', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-processor-atomic-reject-failure' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = command('op-domain-error-atomic', 'task.update');
    await coordinator.commitEnvelope(candidate, { id: 'entity-op-domain-error-atomic', content: 'offline' });
    const updateReplayResult = store.updateReplayResult.bind(store);
    const dispatch = vi.fn().mockResolvedValue({
      success: false,
      decision: 'domain-rejected',
      rawResponse: { applied: false },
    });
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async update => {
      if (update.quarantineEvidence) throw new Error('quarantine write failed');
      return updateReplayResult(update);
    });
    const separateQuarantine = vi.spyOn(store, 'quarantine');
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: 'owner-replay',
      handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch).toHaveBeenCalledOnce();
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-replay');
    expect(exported.commands[0]).toMatchObject({ status: 'sent' });
    expect(exported.quarantine).toEqual([]);
    expect(separateQuarantine).not.toHaveBeenCalled();
  });

  it('performs zero dispatch when the durable sent claim cannot be stored', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-processor-claim-failure' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = command('op-claim-failure', 'task.update');
    await coordinator.commitEnvelope(candidate, { id: candidate.entityId, content: 'offline' });
    const updateReplayResult = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async update => {
      if (update.status === 'sent') throw new Error('claim storage unavailable');
      return updateReplayResult(update);
    });
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: candidate.ownerUserId,
      handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(candidate.ownerUserId);
    expect(exported.commands[0]).toMatchObject({ status: 'pending', operationId: candidate.operationId });
    expect(exported.commands[0].command).toEqual(candidate);
  });

  it('stops before dispatch when the claimed command identity no longer matches the candidate', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-processor-claim-identity-mismatch' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
    const updateReplayResult = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async update => {
      const updated = await updateReplayResult<OfflineSyncCommandEnvelope>(update);
      if (!updated || update.status !== 'sent') return updated;
      return {
        ...updated,
        command: { ...updated.command, idempotencyKey: 'replacement-idempotency-key' },
      };
    });
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: 'owner-dependency',
      handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(Object.fromEntries((await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency'))
      .map(item => [item.operationId, item.status]))).toEqual({ parent: 'sent', child: 'pending' });
  });

  it('keeps an unsupported command pending and does not write quarantine separately when atomic persistence fails', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-processor-atomic-unsupported-failure' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = command('op-pref-atomic', 'preference.delete');
    await coordinator.commitEnvelope(candidate, { id: 'entity-op-pref-atomic' });
    const updateReplayResult = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async update => {
      if (update.quarantineEvidence) throw new Error('quarantine write failed');
      return updateReplayResult(update);
    });
    const separateQuarantine = vi.spyOn(store, 'quarantine');
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: 'owner-replay',
      handler: handler(),
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(separateQuarantine).not.toHaveBeenCalled();
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-replay');
    expect(exported.commands[0]).toMatchObject({ status: 'pending' });
    expect(exported.quarantine).toEqual([]);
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

  it('persists a sent claim before dispatch and aborts its chain when ACK storage fails', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-store-failure-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    for (const [operationId, dependencies] of [['parent', []], ['child', ['parent']], ['grandchild', ['child']]] as const) {
      await coordinator.commitEnvelope(
        dependencyCommand(operationId, [...dependencies]),
        { id: `entity-${operationId}`, content: operationId },
      );
    }
    const dispatched: string[] = [];
    const updateReplayResult = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async update => {
      if (update.operationId === 'parent' && update.status !== 'sent') {
        throw new Error('receipt storage unavailable');
      }
      return updateReplayResult(update);
    });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(),
      replayOptions: { commands: { 'task.update': vi.fn(async (envelope: OfflineSyncCommandEnvelope) => {
        dispatched.push(envelope.operationId);
        return { success: true };
      }) } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatched).toEqual(['parent']);
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
    expect(Object.fromEntries(exported.commands.map(item => [item.operationId, item.status]))).toEqual({
      parent: 'sent', child: 'pending', grandchild: 'pending',
    });
  });

  it('keeps a child fenced when its parent is rejected in the same drain', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-parent-reject-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
    const dispatch = vi.fn(async (envelope: OfflineSyncCommandEnvelope) => ({
      success: envelope.operationId === 'parent' ? false : true,
      decision: envelope.operationId === 'parent' ? 'domain-rejected' : 'accepted',
    }));
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 1, unknown: 0, unsupported: 0 });
    expect(dispatch).toHaveBeenCalledOnce();
    expect((await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency', 'pending')).map(item => item.operationId))
      .toEqual(['child']);
  });

  it('releases a child only after an unknown parent reconciles to a durably stored ACK', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-unknown-success-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
    await store.updateReplayResult({
      ownerUserId: 'owner-dependency',
      operationId: 'parent',
      status: 'unknown',
      decision: 'receipt-pending',
      rawResponse: { row: { operation_id: 'parent', domain: 'uncertain' } },
      updatedAt: '2026-12-06T00:00:01Z',
    });
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const reconcileUnknownOutcome = vi.fn().mockResolvedValue('settled');
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch }, reconcileUnknownOutcome },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 2, acked: 2, rejected: 0, unknown: 0, unsupported: 0 });
    expect(reconcileUnknownOutcome).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls.map(call => (call as unknown as [OfflineSyncCommandEnvelope])[0].operationId))
      .toEqual(['child']);
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
    expect(exported.commands.find(item => item.operationId === 'parent')).toMatchObject({
      status: 'acked',
      command: {
        status: 'acked',
        decision: 'receipt-pending',
        rawResponse: { row: { operation_id: 'parent', domain: 'uncertain' } },
      },
    });
    expect(exported.audits.find(item => item.operationId === 'parent')).toMatchObject({
      queueResult: 'acked',
      remoteDecision: 'receipt-pending',
      remoteResponse: { row: { operation_id: 'parent', domain: 'uncertain' } },
    });
  });

  it('keeps a claimed parent sent and its child pending when transport failure cannot be durably recorded', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-transport-abort-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
    const updateReplayResult = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async update => {
      if (update.operationId === 'parent' && update.status !== 'sent') {
        throw new Error('receipt write failed');
      }
      return updateReplayResult(update);
    });
    const dispatch = vi.fn().mockRejectedValue(new Error('transport down'));
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(Object.fromEntries((await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency')).map(item => [item.operationId, item.status])))
      .toEqual({ parent: 'sent', child: 'pending' });
  });

  it('never treats an inconsistent terminal envelope as an eligible ACK', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-skipped-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
    const rows = await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency');
    const parent = rows.find(item => item.operationId === 'parent') as OfflineCommandRecord<OfflineSyncCommandEnvelope>;
    parent.status = 'sent';
    parent.command = { ...parent.command, status: 'acked' };
    const exportPayload = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
    exportPayload.commands = exportPayload.commands.map(item => item.operationId === 'parent' ? parent : item);
    await store.restoreOwner(exportPayload);
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(), replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 0, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(Object.fromEntries((await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency')).map(item => [item.operationId, item.status])))
      .toEqual({ parent: 'sent', child: 'pending' });
  });
  it('keeps an unknown parent and its child pending and exportable when reconciliation fails', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-unknown-failure-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
    const priorEvidence = {
      decision: 'receipt-unavailable',
      rawResponse: { row: { operation_id: 'parent', readable: false } },
    };
    await store.updateReplayResult({
      ownerUserId: 'owner-dependency',
      operationId: 'parent',
      status: 'unknown',
      ...priorEvidence,
      updatedAt: '2026-12-06T00:00:01Z',
    });
    const before = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch }, reconcileUnknownOutcome: vi.fn().mockResolvedValue('unknown') },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 1, unsupported: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    const after = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
    expect(Object.fromEntries(after.commands.map(item => [item.operationId, item.status]))).toEqual({
      parent: 'unknown', child: 'pending',
    });
    expect(after.commands).toHaveLength(before.commands.length);
    expect(after.commands.find(item => item.operationId === 'parent')?.command).toMatchObject({
      status: 'unknown',
      ...priorEvidence,
    });
    expect(after.audits.find(item => item.operationId === 'parent')).toMatchObject({
      queueResult: 'unknown',
      remoteDecision: priorEvidence.decision,
      remoteResponse: priorEvidence.rawResponse,
    });
  });

  it.each(['unknown', 'sent'] as const)(
    'preserves prior evidence and leaves a %s parent untouched when reconciliation rejects before dispatch',
    async (status) => {
      const store = new IndexedDbOfflineCommandStore({
        indexedDb: new IDBFactory(),
        dbName: `replay-reconcile-reject-${status}`,
      });
      const coordinator = new OfflineSyncCommandCoordinator({ store });
      await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
      await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
      const priorEvidence = {
        decision: 'receipt-unavailable',
        rawResponse: { row: { operation_id: 'parent', remoteOutcome: 'uncertain' } },
      };
      await store.updateReplayResult({
        ownerUserId: 'owner-dependency',
        operationId: 'parent',
        status,
        expectedStatus: 'pending',
        ...priorEvidence,
        updatedAt: '2026-12-06T00:00:01Z',
      });
      const dispatch = vi.fn().mockResolvedValue({ success: true });
      const processor = new OfflineSyncCommandReplayProcessor({
        store,
        ownerUserId: 'owner-dependency',
        handler: handler(),
        replayOptions: {
          commands: { 'task.update': dispatch },
          reconcileUnknownOutcome: vi.fn().mockRejectedValue(new Error('receipt read failed')),
        },
      });

      await expect(processor.drain()).resolves.toEqual({
        attempted: 1,
        acked: 0,
        rejected: 0,
        unknown: 0,
        unsupported: 0,
      });
      expect(dispatch).not.toHaveBeenCalled();
      const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
      expect(exported.commands.find(item => item.operationId === 'parent')).toMatchObject({
        status,
        command: { status, ...priorEvidence },
      });
      expect(exported.audits.find(item => item.operationId === 'parent')).toMatchObject({
        queueResult: status,
        remoteDecision: priorEvidence.decision,
        remoteResponse: priorEvidence.rawResponse,
      });
      expect(exported.commands.find(item => item.operationId === 'child')?.status).toBe('pending');
    },
  );

  it('does not let a same-drain ACK release a foreign or malformed envelope', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-foreign-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', [], 1_000, 'owner-dependency'), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('foreign-child', ['parent'], 2_000, 'other-owner'), { id: 'entity-foreign-child', content: 'foreign' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 3_000), { id: 'entity-child', content: 'child' });
    const foreign = (await store.listCommands<OfflineSyncCommandEnvelope>('other-owner', 'pending'))[0];
    foreign.command = { ...foreign.command, ownerUserId: 'other-owner' };
    await store.commitLocalChange({
      ownerUserId: 'owner-dependency', projection: { ownerUserId: 'owner-dependency', entityType: 'task', entityId: 'entity-malformed', value: {}, version: 1, updatedAt: foreign.createdAt },
      command: { ownerUserId: 'owner-dependency', operationId: 'malformed', entityType: 'task', entityId: 'entity-malformed', command: { ...foreign.command, ownerUserId: 'owner-dependency', operationId: 'malformed', entityId: 'entity-malformed', schemaVersion: 2 }, status: 'pending', createdAt: foreign.createdAt, updatedAt: foreign.createdAt },
      audit: { ownerUserId: 'owner-dependency', operationId: 'malformed', entityType: 'task', entityId: 'entity-malformed', operation: 'task.update', localTimestamp: foreign.createdAt },
    });
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(), replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 2, acked: 2, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch.mock.calls.map(call => (call as unknown as [OfflineSyncCommandEnvelope])[0].operationId)).toEqual(['parent', 'child']);
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
    expect(exported.quarantine).toContainEqual(expect.objectContaining({
      reason: 'invalid-command-envelope',
      raw: expect.objectContaining({ operationId: 'malformed' }),
    }));
  });

  it('retains the first malformed evidence when the same quarantine identity is seen again', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-invalid-evidence-history' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    const malformed = (await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency'))
      .find(item => item.operationId === 'parent')!;
    malformed.command = { ...malformed.command, dependencyOperationIds: [''] };
    const records = await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency');
    vi.spyOn(store, 'listCommands').mockResolvedValue([malformed]);
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: 'owner-dependency',
      handler: handler(),
    });
    await processor.drain();
    await processor.drain();
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
    expect(exported.quarantine.filter(item => item.reason === 'invalid-command-envelope')).toHaveLength(1);
  });

  it('continues independent eligible branches when one branch is blocked by a missing dependency', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-independent-branch-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('blocked-child', ['missing'], 1_000), { id: 'entity-blocked-child', content: 'blocked' });
    await coordinator.commitEnvelope(dependencyCommand('independent-parent', [], 2_000), { id: 'entity-independent-parent', content: 'independent-parent' });
    await coordinator.commitEnvelope(dependencyCommand('independent-child', ['independent-parent'], 100), { id: 'entity-independent-child', content: 'independent-child' });
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(), replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 2, acked: 2, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch.mock.calls.map(call => (call as unknown as [OfflineSyncCommandEnvelope])[0].operationId))
      .toEqual(['independent-parent', 'independent-child']);
    expect((await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency', 'pending')).map(item => item.operationId))
      .toEqual(['blocked-child']);
  });

  it('does not release a dependent when the persisted ACK no longer matches the loaded operation identity', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-stale-ack-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
    const updateReplayResult = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async update => {
      if (update.operationId !== 'parent' || update.status === 'sent') return updateReplayResult(update);
      await updateReplayResult(update);
      const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
      const original = exported.commands.find(item => item.operationId === 'parent') as OfflineCommandRecord<OfflineSyncCommandEnvelope>;
      original.command = { ...original.command, idempotencyKey: 'replacement-idempotency-key' };
      await store.restoreOwner(exported);
      return original;
    });
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(), replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch.mock.calls.map(call => (call as unknown as [OfflineSyncCommandEnvelope])[0].operationId)).toEqual(['parent']);
    expect((await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency', 'pending')).map(item => item.operationId))
      .toEqual(['child']);
  });
  it('settles a recovered sent command without resending and preserves prior receipt evidence', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-sent-reconcile-settled-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = command('op-sent-settled', 'task.update');
    await coordinator.commitEnvelope(candidate, { id: candidate.entityId, content: 'offline' });
    await store.updateReplayResult({
      ownerUserId: candidate.ownerUserId,
      operationId: candidate.operationId,
      status: 'sent',
      expectedStatus: 'pending',
      decision: 'receipt-unknown',
      rawResponse: { row: { operation_id: candidate.operationId, applied: true } },
      updatedAt: '2026-12-06T00:00:01Z',
    });
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const reconcileUnknownOutcome = vi.fn().mockResolvedValue('settled');
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: candidate.ownerUserId,
      handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch }, reconcileUnknownOutcome },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 1, rejected: 0, unknown: 0, unsupported: 0 });
    expect(reconcileUnknownOutcome).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(candidate.ownerUserId);
    expect(exported.commands[0]).toMatchObject({
      status: 'acked',
      command: {
        status: 'acked',
        decision: 'receipt-unknown',
        rawResponse: { row: { operation_id: candidate.operationId, applied: true } },
      },
    });
    expect(exported.audits[0]).toMatchObject({
      queueResult: 'acked',
      remoteDecision: 'receipt-unknown',
      remoteResponse: { row: { operation_id: candidate.operationId, applied: true } },
    });
  });
  it('keeps a recovered sent command sent without resend when receipt reconciliation is unknown', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-sent-reconcile-unknown-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = command('op-sent-unknown', 'task.update');
    await coordinator.commitEnvelope(candidate, { id: candidate.entityId, content: 'offline' });
    await store.updateReplayResult({
      ownerUserId: candidate.ownerUserId,
      operationId: candidate.operationId,
      status: 'sent',
      expectedStatus: 'pending',
      decision: 'receipt-unknown',
      rawResponse: { row: { operation_id: candidate.operationId, readable: false } },
      updatedAt: '2026-12-06T00:00:01Z',
    });
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: candidate.ownerUserId,
      handler: handler(),
      replayOptions: {
        commands: { 'task.update': dispatch },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue('unknown'),
      },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 1, unsupported: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    const exported = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>(candidate.ownerUserId);
    expect(exported.commands[0]).toMatchObject({ status: 'sent' });
    expect(exported.audits[0]).toMatchObject({
      remoteDecision: 'receipt-unknown',
      remoteResponse: { row: { operation_id: candidate.operationId, readable: false } },
    });
  });
  it('resubmits a recovered sent command under the same identity only after reconciliation proves absence', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-sent-reconcile-absent-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    const candidate = command('op-sent-absent', 'task.update');
    await coordinator.commitEnvelope(candidate, { id: candidate.entityId, content: 'offline' });
    await store.updateReplayResult({
      ownerUserId: candidate.ownerUserId,
      operationId: candidate.operationId,
      status: 'sent',
      expectedStatus: 'pending',
      updatedAt: '2026-12-06T00:00:01Z',
    });
    const updateReplayResult = store.updateReplayResult.bind(store);
    const updateSpy = vi.spyOn(store, 'updateReplayResult').mockImplementation(update => updateReplayResult(update));
    const dispatch = vi.fn().mockResolvedValue({ success: true, decision: 'idempotent-replay' });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: candidate.ownerUserId,
      handler: handler(),
      replayOptions: {
        commands: { 'task.update': dispatch },
        reconcileUnknownOutcome: vi.fn().mockResolvedValue('replay'),
      },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 1, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      operationId: candidate.operationId,
      idempotencyKey: candidate.idempotencyKey,
      createdAtIso: candidate.createdAtIso,
    }));
    expect(updateSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({
      operationId: candidate.operationId,
      status: 'sent',
      expectedStatus: 'sent',
    }));
    expect(updateSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({
      operationId: candidate.operationId,
      status: 'acked',
      expectedStatus: 'sent',
    }));
    expect((await store.listCommands<OfflineSyncCommandEnvelope>(candidate.ownerUserId))).toHaveLength(1);
    expect((await store.listCommands<OfflineSyncCommandEnvelope>(candidate.ownerUserId))[0]).toMatchObject({
      operationId: candidate.operationId,
      status: 'acked',
    });
  });
  it('stops before dispatch when runtime ownership turns invalid after the sent claim', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-owner-fence-before-dispatch-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
    let current = true;
    const updateReplayResult = store.updateReplayResult.bind(store);
    vi.spyOn(store, 'updateReplayResult').mockImplementation(async update => {
      const updated = await updateReplayResult(update);
      if (update.status === 'sent') current = false;
      return updated;
    });
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: 'owner-dependency',
      handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch } },
      isCurrent: () => current,
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(Object.fromEntries((await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency'))
      .map(item => [item.operationId, item.status]))).toEqual({ parent: 'sent', child: 'pending' });
  });
  it('stops settlement and the next eligible command when runtime ownership changes after dispatch', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-owner-fence-after-dispatch-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('parent', []), { id: 'entity-parent', content: 'parent' });
    await coordinator.commitEnvelope(dependencyCommand('child', ['parent'], 2_000), { id: 'entity-child', content: 'child' });
    let current = true;
    const dispatch = vi.fn(async () => {
      current = false;
      return { success: true };
    });
    const processor = new OfflineSyncCommandReplayProcessor({
      store,
      ownerUserId: 'owner-dependency',
      handler: handler(),
      replayOptions: { commands: { 'task.update': dispatch } },
      isCurrent: () => current,
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 1, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(Object.fromEntries((await store.listCommands<OfflineSyncCommandEnvelope>('owner-dependency'))
      .map(item => [item.operationId, item.status]))).toEqual({ parent: 'sent', child: 'pending' });
  });
  it('retains cycle members pending and exportable', async () => {
    const store = new IndexedDbOfflineCommandStore({ indexedDb: new IDBFactory(), dbName: 'replay-dependency-cycle-test' });
    const coordinator = new OfflineSyncCommandCoordinator({ store });
    await coordinator.commitEnvelope(dependencyCommand('a', ['b'], 1_000), { id: 'entity-a', content: 'a' });
    await coordinator.commitEnvelope(dependencyCommand('b', ['a'], 2_000), { id: 'entity-b', content: 'b' });
    const before = await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency');
    const dispatch = vi.fn().mockResolvedValue({ success: true });
    const processor = new OfflineSyncCommandReplayProcessor({
      store, ownerUserId: 'owner-dependency', handler: handler(), replayOptions: { commands: { 'task.update': dispatch } },
    });

    await expect(processor.drain()).resolves.toEqual({ attempted: 0, acked: 0, rejected: 0, unknown: 0, unsupported: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect((await store.exportOwner<OfflineSyncCommandEnvelope, unknown>('owner-dependency')).commands).toEqual(before.commands);
  });
});
