import { describe, expect, it, vi } from 'vitest';
import { createOfflineSyncCommand } from '../../../../services/sync/offline-sync-command-envelope';
import { createOfflineSyncCommandEnvelopeDispatcher, createOfflineSyncCommandRpcDispatchers } from './offline-sync-command-replay-adapter';
import type { SyncRpcResult } from '../../../../services/sync-rpc-client.service';

function deletion(kind: 'task.delete' | 'task.permanently_delete' = 'task.delete') {
  return createOfflineSyncCommand({ ownerUserId: 'owner', installationId: 'installation', deviceId: 'device',
    entityType: 'task', entityId: 'task', projectId: 'project', command: kind,
    operationId: crypto.randomUUID(), baseUpdatedAt: '2026-12-06T00:00:00Z',
    intent: {}, normalizedResultPatch: { id: 'task' }, nowMs: 1000 });
}

function envelope(result: unknown) {
  return createOfflineSyncCommandEnvelopeDispatcher({
    applyOfflineCommand: vi.fn(async (): Promise<SyncRpcResult> => ({ status: 'accepted-shadow', raw: {} })),
    getOfflineCommandStatus: vi.fn(async (): Promise<SyncRpcResult> => ({ status: 'applied',
      appliedToDomainTables: true, domainApplyStatus: 'applied', domainApplyResult: result, raw: { result } })),
  });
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
    { status: 'applied', deleted_count: '1', skipped_ids: [] },
    { status: 'applied', deleted_count: 1 },
  ])('refuses inconsistent nested deletion evidence: %j', async receipt => {
    expect(await envelope(receipt)(deletion())).toMatchObject({ success: false });
  });
  it('does not bypass deletion evidence when ingest returns an immediate applied status', async () => {
    const dispatch = createOfflineSyncCommandEnvelopeDispatcher({
      applyOfflineCommand: vi.fn(async (): Promise<SyncRpcResult> => ({
        status: 'applied', raw: { status: 'applied', deleted_count: 0, skipped_ids: ['task'] },
      })),
    });
    expect(await dispatch(deletion())).toMatchObject({ success: false });
  });
  it('accepts an immediate applied deletion only with its complete receipt', async () => {
    const dispatch = createOfflineSyncCommandEnvelopeDispatcher({
      applyOfflineCommand: vi.fn(async (): Promise<SyncRpcResult> => ({
        status: 'applied', raw: { status: 'applied', deleted_count: 1, skipped_ids: [] },
      })),
    });
    expect(await dispatch(deletion())).toMatchObject({ success: true });
  });
  it('passes the entity baseline map to the direct delete RPC', async () => {
    const deleteTasks = vi.fn(async (): Promise<SyncRpcResult> => ({ status: 'applied', affectedCount: 1, skippedIds: [], raw: {} }));
    const command = deletion();
    await createOfflineSyncCommandRpcDispatchers(directClient(deleteTasks))['task.delete']!(command);
    expect(deleteTasks).toHaveBeenCalledWith(expect.objectContaining({ baseUpdatedAtMap: { task: command.baseUpdatedAt } }));
  });
  it('does not acknowledge a direct delete RPC that skipped the task', async () => {
    const deleteTasks = vi.fn(async (): Promise<SyncRpcResult> => ({ status: 'applied', affectedCount: 0, skippedIds: ['task'], raw: {} }));
    expect(await createOfflineSyncCommandRpcDispatchers(directClient(deleteTasks))['task.delete']!(deletion()))
      .toMatchObject({ success: false });
  });
});
