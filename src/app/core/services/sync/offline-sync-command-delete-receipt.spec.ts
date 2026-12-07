import { describe, expect, it, vi } from 'vitest';
import { createOfflineSyncCommand, type OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import { createOfflineSyncCommandEnvelopeDispatcher, createOfflineSyncCommandRpcDispatchers } from './offline-sync-command-replay-adapter';
import type { SyncRpcResult } from '../../../../services/sync-rpc-client.service';

function deletion(kind: 'task.delete' | 'task.permanently_delete' = 'task.delete') {
  return createOfflineSyncCommand({ ownerUserId: 'owner', installationId: 'installation', deviceId: 'device',
    entityType: 'task', entityId: 'task', projectId: 'project', command: kind,
    operationId: crypto.randomUUID(), baseUpdatedAt: '2026-12-06T00:00:00Z',
    intent: {}, normalizedResultPatch: { id: 'task' }, nowMs: 1000 });
}

function boundReceipt(command: OfflineSyncCommandEnvelope, result: unknown): SyncRpcResult {
  return { status: 'applied', appliedToDomainTables: true, domainApplyStatus: 'applied',
    domainApplyResult: result, raw: {
      operationId: command.operationId,
      commandDigest: 'c9a6ea7db738d8cb5fc354f55fd74805f0b1308183ce1b7cdaffb05d5502c619',
      commandIdentity: {
        identityVersion: 1, schemaVersion: command.schemaVersion, operationId: command.operationId,
        ownerUserId: command.ownerUserId, installationId: command.installationId, deviceId: command.deviceId,
        logicalClock: command.logicalClock, entityType: command.entityType, entityId: command.entityId,
        projectId: command.projectId ?? null, command: command.command, intent: command.intent,
        baseVersion: command.baseVersion ?? null, baseUpdatedAt: command.baseUpdatedAt ?? null,
        normalizedResultPatch: command.normalizedResultPatch, dependencyOperationIds: command.dependencyOperationIds,
        fieldVersions: {},
      },
    } };
}

function envelope(result: unknown, immediate = false) {
  return async (command: OfflineSyncCommandEnvelope) => {
    const receipt = boundReceipt(command, result);
    return createOfflineSyncCommandEnvelopeDispatcher({
      applyOfflineCommand: vi.fn(async (): Promise<SyncRpcResult> => immediate
        ? receipt : { status: 'accepted-shadow', raw: {} }),
      getOfflineCommandStatus: vi.fn(async (): Promise<SyncRpcResult> => receipt),
    })(command);
  };
}

function directClient(deleteTasks: () => Promise<SyncRpcResult>) {
  const unused = vi.fn(async (): Promise<SyncRpcResult> => ({ status: 'rejected', raw: {} }));
  return { deleteTasks, upsertUserPreferences: unused, upsertFocusSession: unused,
    upsertRoutineTask: unused, incrementRoutineCompletion: unused };
}

describe('offline task delete acknowledgements', () => {
  it.each(['task.delete', 'task.permanently_delete'] as const)('does not acknowledge skipped %s behind an applied outer status', async kind => {
    const result = await envelope({ status: 'applied', deleted_count: 0, skipped_ids: ['task'] })(deletion(kind));
    expect(result).toMatchObject({ success: false });
  });
  it('does not acknowledge missing domain deletion evidence', async () => {
    expect(await envelope(undefined)(deletion())).toMatchObject({ success: false });
  });
  it('does not acknowledge malformed nested skipped ids', async () => {
    expect(await envelope({ status: 'applied', deleted_count: 1, skipped_ids: 'task' })(deletion()))
      .toMatchObject({ success: false });
  });
  it('accepts an explicit applied deletion receipt and preserves evidence', async () => {
    expect(await envelope({ status: 'applied', deleted_count: 1, skipped_ids: [] })(deletion()))
      .toMatchObject({ success: true });
  });
  it('accepts an already-absent task only with an explicit empty skipped list', async () => {
    expect(await envelope({ status: 'applied', deleted_count: 0, skipped_ids: [] })(deletion()))
      .toMatchObject({ success: true });
  });
  it.each([
    { status: 'remote-newer', deleted_count: 1, skipped_ids: [] },
    { status: 'applied', deleted_count: -1, skipped_ids: [] },
    { status: 'applied', deleted_count: 1.5, skipped_ids: [] },
    { status: 'applied', deleted_count: 2, skipped_ids: [] },
    { status: 'applied', skipped_ids: [] },
    { status: 'applied', deleted_count: '1', skipped_ids: [] },
    { status: 'applied', deleted_count: 1 },
  ])('refuses inconsistent nested deletion evidence: %j', async receipt => {
    expect(await envelope(receipt)(deletion())).toMatchObject({ success: false });
  });
  it('does not bypass deletion evidence when ingest returns an immediate applied status', async () => {
    expect(await envelope({ status: 'applied', deleted_count: 0, skipped_ids: ['task'] }, true)(deletion()))
      .toMatchObject({ success: false, decision: 'task-delete-skipped' });
  });
  it('accepts an immediate applied deletion only with its bound readback receipt', async () => {
    expect(await envelope({ status: 'applied', deleted_count: 1, skipped_ids: [] }, true)(deletion()))
      .toMatchObject({ success: true });
  });
  it('does not acknowledge an immediate applied ingest without readback capability', async () => {
    const command = deletion();
    const dispatch = createOfflineSyncCommandEnvelopeDispatcher({
      applyOfflineCommand: vi.fn(async () => boundReceipt(command,
        { status: 'applied', deleted_count: 1, skipped_ids: [] })),
    });
    expect(await dispatch(command)).toMatchObject({ success: false, decision: 'domain-apply-status-unavailable' });
  });
  it.each(['ownerUserId', 'operationId', 'normalizedResultPatch'] as const)(
    'refuses successful deletion evidence bound to another %s', async field => {
      const command = deletion();
      const receipt = boundReceipt(command, { status: 'applied', deleted_count: 1, skipped_ids: [] });
      const raw = receipt.raw as { commandIdentity: Record<string, unknown> };
      raw.commandIdentity[field] = field === 'normalizedResultPatch' ? { id: 'other-task' } : 'other';
      const dispatch = createOfflineSyncCommandEnvelopeDispatcher({
        applyOfflineCommand: vi.fn(async (): Promise<SyncRpcResult> => ({ status: 'accepted-shadow', raw: {} })),
        getOfflineCommandStatus: vi.fn(async () => receipt),
      });
      expect(await dispatch(command)).toMatchObject({ success: false, decision: 'command-receipt-identity-mismatch' });
    },
  );
  it.each(['task.delete', 'task.permanently_delete'] as const)('passes the entity baseline map to direct %s RPC', async kind => {
    const deleteTasks = vi.fn(async (): Promise<SyncRpcResult> => ({ status: 'applied', affectedCount: 1, skippedIds: [], raw: {} }));
    const command = deletion(kind);
    await createOfflineSyncCommandRpcDispatchers(directClient(deleteTasks))['task.delete']!(command);
    expect(deleteTasks).toHaveBeenCalledWith(expect.objectContaining({ baseUpdatedAtMap: { task: command.baseUpdatedAt },
      deleteMode: kind === 'task.permanently_delete' ? 'purge' : 'soft' }));
  });
  it.each([
    { status: 'applied', affectedCount: 1, raw: {} },
    { status: 'applied', affectedCount: 1, skippedIds: 'task', raw: {} },
    { status: 'applied', affectedCount: -1, skippedIds: [], raw: {} },
    { status: 'applied', affectedCount: 1.5, skippedIds: [], raw: {} },
    { status: 'applied', affectedCount: 2, skippedIds: [], raw: {} },
    { status: 'applied', skippedIds: [], raw: {} },
  ])('refuses incomplete direct deletion evidence: %j', async receipt => {
    const deleteTasks = vi.fn(async () => receipt as SyncRpcResult);
    expect(await createOfflineSyncCommandRpcDispatchers(directClient(deleteTasks))['task.delete']!(deletion()))
      .toMatchObject({ success: false, decision: 'task-delete-result-unverified' });
  });
  it('does not acknowledge a direct delete RPC that skipped the task', async () => {
    const deleteTasks = vi.fn(async (): Promise<SyncRpcResult> => ({ status: 'applied', affectedCount: 0, skippedIds: ['task'], raw: {} }));
    expect(await createOfflineSyncCommandRpcDispatchers(directClient(deleteTasks))['task.delete']!(deletion()))
      .toMatchObject({ success: false });
  });
});
