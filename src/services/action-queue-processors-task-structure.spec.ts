import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueProcessorContext } from './action-queue-processing.types';
import {
  buildFailedActionRetryQueue,
  createFailedActionSettlement,
} from './action-queue-owner-storage-failed-settlement.helpers';
import { classifyQueueRetryError, type QueueRetryError } from './action-queue-storage.helpers';
import type { QueuedAction as PersistedQueuedAction } from './action-queue.types';
import {
  getProcessor,
  mockActionQueueService,
  mockAuthService,
  mockSyncService,
  setupActionQueueProcessorsHarness,
  type QueuedAction,
} from './action-queue-processors.spec-helpers';

const projectId = '20000000-0000-4000-8000-000000000001';
const parentId = '00000000-0000-4000-8000-000000000001';
const rootId = '00000000-0000-4000-8000-000000000003';
const connectionId = '00000000-0000-4000-8000-000000000002';
const forwardOperationId = '10000000-0000-4000-8000-000000000001';
const restoreOperationId = '10000000-0000-4000-8000-000000000003';
const requestDigest = 'b'.repeat(64);
const manifestDigest = 'c'.repeat(64);
const deletedAt = '2026-12-07T00:00:00.000Z';
const postgresDeletedAt = '2026-12-07T00:00:00.000000+00:00';

const active = {
  parentId: rootId, stage: 2, order: 1, rank: 10000, x: 0, y: 0,
  shortId: 'P', deletedAt: null, parkingMeta: null,
};
const deletedPost = { ...active, stage: null, deletedAt, parkingMeta: null };

const forwardPlan = {
  version: 1 as const, kind: 'keep-children' as const, projectId, deletedTaskId: parentId,
  members: [{ taskId: parentId, pre: active, post: deletedPost }],
  connectionIds: [connectionId],
};

const manifestMember = (preRevision: string, postRevision: string) => ({
  task_id: parentId,
  pre_revision: preRevision,
  post_revision: postRevision,
  pre_parent_id: active.parentId, pre_stage: active.stage, pre_order: active.order,
  pre_rank: active.rank, pre_x: active.x, pre_y: active.y, pre_short_id: active.shortId,
  pre_deleted_at: active.deletedAt, pre_parking_meta: active.parkingMeta,
  post_parent_id: deletedPost.parentId, post_stage: deletedPost.stage, post_order: deletedPost.order,
  post_rank: deletedPost.rank, post_x: deletedPost.x, post_y: deletedPost.y,
  post_short_id: deletedPost.shortId, post_deleted_at: deletedPost.deletedAt,
  post_parking_meta: deletedPost.parkingMeta,
});

const forwardReceiptRaw = {
  status: 'applied', operation_id: forwardOperationId, project_id: projectId,
  member_count: 1, connection_count: 1,
  connection_manifest: [{ connection_id: connectionId }],
  request_digest: requestDigest, manifest_digest: manifestDigest,
  members: [manifestMember('0', '1')],
};

const appliedManifestRaw = {
  ...forwardReceiptRaw,
  status: 'ok',
  manifest_status: 'applied',
  restore_operation_id: null,
};

function context(isCurrent: () => boolean = () => true): QueueProcessorContext {
  return { leaseSignal: new AbortController().signal, isCurrent };
}

function forwardAction() {
  return {
    id: 'forward-action', operationId: forwardOperationId,
    type: 'delete', entityType: 'task', entityId: parentId,
    payload: { taskId: parentId, projectId, sourceUserId: 'test-user', structureKeepChildren: forwardPlan },
  } as QueuedAction;
}

const restorePlan = {
  version: 1 as const, kind: 'keep-children-restore' as const, projectId, deletedTaskId: parentId,
  operationId: forwardOperationId,
  members: [{ taskId: parentId, pre: deletedPost, post: active }],
  connectionIds: [connectionId],
};

const restoreManifestRaw = {
  ...forwardReceiptRaw,
  status: 'ok',
  manifest_status: 'applied',
  restore_operation_id: null,
};

const taskOnlyReceiptRaw = {
  status: 'applied', operation_id: forwardOperationId, restore_operation_id: restoreOperationId,
  project_id: projectId, deleted_task_id: parentId, expected_deleted_at: postgresDeletedAt,
  manifest_digest: manifestDigest, restored_revision: '2', restored_count: 1,
  connection_count: 0, restored_connection_count: 0,
};
const restoreReceiptRaw = {
  status: 'applied', operation_id: forwardOperationId, restore_operation_id: restoreOperationId,
  project_id: projectId, manifest_digest: manifestDigest,
  restored_count: 1, connection_count: 1, restored_connection_count: 1, connection_ids: [connectionId],
  members: [{ task_id: parentId, restored_revision: '2' }],
};

function reconciliationBlocker(entityType: 'task' | 'connection', entityId: string, reason: string) {
  return {
    required: true, cleared: false, reason, entity_type: entityType, entity_id: entityId,
    source_operation_id: forwardOperationId, restore_operation_id: restoreOperationId,
    manifest_digest: manifestDigest, must_not_escape: 'server-discard-this-field',
  };
}

function reconciliationPendingRaw(includeConnection = true) {
  return {
    status: 'reconciliation-pending', reason: 'dedicated_projection_reconciliation_pending',
    operation_id: forwardOperationId, restore_operation_id: restoreOperationId, project_id: projectId,
    reconciliation: {
      tasks: [
        reconciliationBlocker('task', parentId, 'projection_tombstone_operation_mismatch'),
        reconciliationBlocker('task', rootId, 'projection_lifecycle_clock_invalid'),
        reconciliationBlocker('task', '00000000-0000-4000-8000-000000000004', 'projection_lifecycle_clock_exhausted'),
      ],
      connections: includeConnection
        ? [reconciliationBlocker('connection', connectionId, 'projection_tombstone_missing')]
        : [],
    },
  };
}

function deferredError(result: unknown): QueueRetryError {
  if (!result || typeof result !== 'object' || (result as { outcome?: unknown }).outcome !== 'defer-retry') {
    throw new Error('expected deferred queue result');
  }
  return (result as { error: QueueRetryError }).error;
}

const invalidReconciliationCases: Array<[
  string,
  (raw: ReturnType<typeof reconciliationPendingRaw>) => void,
  RegExp,
]> = [
  ['non-blocker evidence', raw => { raw.reconciliation.tasks[0].required = false; }, /contains a non-blocker/],
  ['empty blocker evidence', raw => {
    raw.reconciliation.tasks = [];
    raw.reconciliation.connections = [];
  }, /evidence has no blocker/],
  ['unbound blocker source', raw => {
    raw.reconciliation.tasks[0].source_operation_id = rootId;
  }, /blocker source operation mismatch/],
];

function taskOnlyAction() {
  return {
    id: 'task-only-action', operationId: restoreOperationId,
    entityType: 'task', entityId: parentId,
    payload: {
      task: { id: parentId, deletedAt: null },
      projectId,
      sourceUserId: 'test-user',
      writeIntent: 'task_soft_delete',
      structureTaskOnlyRestore: {
        operationId: forwardOperationId,
        deletedTaskId: parentId,
        expectedDeletedAt: deletedAt,
      },
    },
  } as QueuedAction;
}
function restoreAction() {
  return {
    id: 'restore-action', operationId: restoreOperationId,
    entityType: 'task', entityId: parentId,
    payload: {
      task: { id: parentId }, projectId, sourceUserId: 'test-user',
      writeIntent: 'task_structure_update', structureRestore: restorePlan,
    },
  } as QueuedAction;
}

describe('task structural queue processors', () => {
  beforeEach(() => {
    setupActionQueueProcessorsHarness();
    mockActionQueueService.markActionSyncedRemotely.mockClear();
  });

  it('task:delete with structureKeepChildren uses the authoritative manifest RPC and skips legacy delete', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'rejected', reason: 'manifest_not_found' });
    mockSyncService.readTaskStructureMembers.mockResolvedValueOnce({
      status: 'ok', raw: { status: 'ok', project_id: projectId, members: [{
        task_id: parentId, structure_revision: '0', parent_id: rootId, stage: 2,
        order: 1, rank: 10000, x: 0, y: 0, short_id: 'P', deleted_at: null, parking_meta: null,
      }] },
    });
    mockSyncService.applyTaskStructureKeepChildren.mockResolvedValueOnce({
      status: 'applied', raw: forwardReceiptRaw,
    });
    const result = await getProcessor('task:delete')(forwardAction(), context());
    expect(result).toBe(true);
    expect(mockSyncService.readTaskStructureMembers).toHaveBeenCalledWith(
      projectId, [parentId], forwardOperationId, expect.any(AbortSignal),
    );
    expect(mockSyncService.applyTaskStructureKeepChildren).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_id: forwardOperationId, project_id: projectId, deleted_task_id: parentId,
        connections: [{ connection_id: connectionId }],
        members: [expect.objectContaining({ task_id: parentId, expected_pre_revision: '0' })],
      }), expect.any(AbortSignal),
    );
    expect(mockSyncService.deleteTask).not.toHaveBeenCalled();
  });

  it('ACK-loss replay reads the exact manifest and never rebuilds a different revision payload', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({
      status: 'ok', raw: appliedManifestRaw,
    });
    const result = await getProcessor('task:delete')(forwardAction(), context());
    expect(result).toBe(true);
    expect(mockSyncService.readTaskStructureMembers).not.toHaveBeenCalled();
    expect(mockSyncService.applyTaskStructureKeepChildren).not.toHaveBeenCalled();
    expect(mockActionQueueService.markActionSyncedRemotely).toHaveBeenCalledWith(expect.anything());
  });

  it('refuses to ACK a reapplied manifest whose member identity drifted from the original plan', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({
      status: 'ok', raw: {
        ...appliedManifestRaw,
        members: [{ ...manifestMember('0', '1'), task_id: rootId }],
      },
    });
    const result = await getProcessor('task:delete')(forwardAction(), context());
    expect(result).toMatchObject({
      outcome: 'failed',
      error: { message: 'structure manifest member identity mismatch' },
    });
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
  });

  it('re-reads and binds a restored manifest after an operation_already_restored rejection', async () => {
    mockSyncService.getTaskStructureOperation
      .mockResolvedValueOnce({ status: 'rejected', reason: 'manifest_not_found' })
      .mockResolvedValueOnce({
        status: 'ok',
        raw: { ...appliedManifestRaw, manifest_status: 'restored', restore_operation_id: restoreOperationId },
      });
    mockSyncService.readTaskStructureMembers.mockResolvedValueOnce({
      status: 'ok', raw: { status: 'ok', project_id: projectId, members: [{
        task_id: parentId, structure_revision: '0', parent_id: rootId, stage: 2,
        order: 1, rank: 10000, x: 0, y: 0, short_id: 'P', deleted_at: null, parking_meta: null,
      }] },
    });
    mockSyncService.applyTaskStructureKeepChildren.mockResolvedValueOnce({
      status: 'rejected', reason: 'operation_already_restored',
    });
    const result = await getProcessor('task:delete')(forwardAction(), context());
    expect(result).toBe(true);
    expect(mockSyncService.getTaskStructureOperation).toHaveBeenCalledTimes(2);
  });

  it('refuses an operation_already_restored rejection whose manifest is still applied', async () => {
    mockSyncService.getTaskStructureOperation
      .mockResolvedValueOnce({ status: 'rejected', reason: 'manifest_not_found' })
      .mockResolvedValueOnce({ status: 'ok', raw: appliedManifestRaw });
    mockSyncService.readTaskStructureMembers.mockResolvedValueOnce({
      status: 'ok', raw: { status: 'ok', project_id: projectId, members: [{
        task_id: parentId, structure_revision: '0', parent_id: rootId, stage: 2,
        order: 1, rank: 10000, x: 0, y: 0, short_id: 'P', deleted_at: null, parking_meta: null,
      }] },
    });
    mockSyncService.applyTaskStructureKeepChildren.mockResolvedValueOnce({
      status: 'rejected', reason: 'operation_already_restored',
    });
    const result = await getProcessor('task:delete')(forwardAction(), context());
    expect(result).toMatchObject({
      outcome: 'failed',
      error: { message: 'operation_already_restored did not resolve to restored manifest' },
    });
  });

  it.each([
    ['auth incarnation', (action: QueuedAction) => {
      void action;
      mockAuthService.captureAuthIdentityFence
        .mockReturnValueOnce('fence-old')
        .mockReturnValueOnce('fence-old')
        .mockReturnValue('fence-new');
      mockActionQueueService.moveToDeadLetterDurably.mockResolvedValueOnce('dead-letter');
    }],
    ['payload mutation', (action: QueuedAction) => {
      mockActionQueueService.moveToDeadLetterDurably.mockImplementationOnce(async () => {
        action.payload = {
          ...(action.payload as Record<string, unknown>),
          baseUpdatedAt: 'mutated-during-preflight',
        };
        return 'dead-letter';
      });
    }],
    ['queue replacement', (action: QueuedAction) => {
      void action;
      mockActionQueueService.isQueueViewCurrent
        .mockReturnValueOnce(true)
        .mockReturnValue(false);
      mockActionQueueService.moveToDeadLetterDurably.mockResolvedValueOnce('dead-letter');
    }],
  ])('defers when %s changes inside the shouldStop preflight await', async (_label, arrange) => {
    const action = forwardAction();
    action.payload = { ...(action.payload as Record<string, unknown>), sourceUserId: 'legacy-user' };
    arrange(action);

    const result = await getProcessor('task:delete')(action, context());

    expect(result).toMatchObject({ outcome: 'defer-retry' });
    expect(mockActionQueueService.moveToDeadLetterDurably).toHaveBeenCalledOnce();
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
    expect(mockSyncService.deleteTask).not.toHaveBeenCalled();
    expect(mockSyncService.getTaskStructureOperation).not.toHaveBeenCalled();
    expect(mockSyncService.applyTaskStructureKeepChildren).not.toHaveBeenCalled();
  });

  it('does not ACK a structure delete when the full replay fence changes across the manifest await', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'ok', raw: appliedManifestRaw });
    const fence = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const result = await getProcessor('task:delete')(forwardAction(), context(fence));
    expect(result).toMatchObject({ outcome: 'defer-retry' });
    expect(mockSyncService.readTaskStructureMembers).not.toHaveBeenCalled();
    expect(mockSyncService.applyTaskStructureKeepChildren).not.toHaveBeenCalled();
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
  });

  it('does not ACK when the owner/payload fence is stale after an await', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'rejected', reason: 'manifest_not_found' });
    const result = await getProcessor('task:delete')(forwardAction(), context(() => false));
    expect(result).toMatchObject({ outcome: 'defer-retry' });
    expect(mockSyncService.readTaskStructureMembers).not.toHaveBeenCalled();
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
  });

  it('defers a full structure restore until reconciliation proof and keeps the same operation retryable', async () => {
    const action = restoreAction();
    mockSyncService.getTaskStructureOperation.mockResolvedValue({ status: 'ok', raw: restoreManifestRaw });
    mockSyncService.restoreTaskStructureOperation
      .mockResolvedValueOnce({
        status: 'reconciliation-pending', reason: 'dedicated_projection_reconciliation_pending',
        raw: reconciliationPendingRaw(),
      })
      .mockResolvedValueOnce({ status: 'applied', raw: restoreReceiptRaw });

    const first = await getProcessor('task:update')(action, context());
    const error = deferredError(first);
    expect(classifyQueueRetryError(error)).toBe('deferred');
    expect(error).toMatchObject({
      code: 'SYNC_TASK_STRUCTURE_RECONCILIATION_PENDING',
      details: {
        reason: 'sync-replay-reconciliation-pending',
        deferred: true,
        retryable: true,
        operationId: restoreOperationId,
        sourceOperationId: forwardOperationId,
        restoreOperationId,
        rpcReason: 'dedicated_projection_reconciliation_pending',
        structureReconciliationReason: 'dedicated_projection_reconciliation_pending',
      },
    });
    expect(error.details?.['reconciliationSummary']).toContain('4 blocker(s)');
    expect(error.message).toContain('projection_tombstone_operation_mismatch');
    expect(error.message).toContain('projection_lifecycle_clock_exhausted');
    expect(error.message).not.toContain(connectionId);
    expect(error.message).not.toContain('server-discard-this-field');
    const exhaustedBudget = {
      ...action, id: 'restore-action', operationId: restoreOperationId, retryCount: 999,
    } as unknown as PersistedQueuedAction;
    const settlement = createFailedActionSettlement(exhaustedBudget, error);
    expect(settlement).toMatchObject({ errorType: 'deferred', shouldDeadLetter: false });
    const [retried] = buildFailedActionRetryQueue([exhaustedBudget], exhaustedBudget.id, settlement);
    expect(retried).toMatchObject({
      id: exhaustedBudget.id,
      operationId: exhaustedBudget.operationId,
      retryCount: 999,
      errorType: 'deferred',
      lastError: expect.stringContaining('4 blocker(s)'),
    });
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
    expect(mockSyncService.pushTask).not.toHaveBeenCalled();

    await expect(getProcessor('task:update')(action, context())).resolves.toBe(true);
    expect(mockSyncService.restoreTaskStructureOperation).toHaveBeenCalledTimes(2);
    expect(mockActionQueueService.markActionSyncedRemotely).toHaveBeenCalledOnce();
    expect(mockSyncService.pushTask).not.toHaveBeenCalled();
  });

  it.each([
    ['project', { project_id: rootId }, /reconciliation project mismatch/],
    ['manifest operation', { operation_id: rootId }, /reconciliation operation mismatch/],
    ['restore operation', { restore_operation_id: forwardOperationId }, /reconciliation restore operation mismatch/],
  ])('rejects a reconciliation-pending response with mismatched %s binding', async (_label, override, message) => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'ok', raw: restoreManifestRaw });
    mockSyncService.restoreTaskStructureOperation.mockResolvedValueOnce({
      status: 'reconciliation-pending', reason: 'dedicated_projection_reconciliation_pending',
      raw: { ...reconciliationPendingRaw(), ...override },
    });
    await expect(getProcessor('task:update')(restoreAction(), context())).rejects.toThrow(message);
    expect(mockActionQueueService.deferRetry).not.toHaveBeenCalled();
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
  });

  it.each(invalidReconciliationCases)('rejects %s instead of deferring a false pending receipt', async (
    _label, mutate, message,
  ) => {
    const raw = reconciliationPendingRaw();
    mutate(raw);
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'ok', raw: restoreManifestRaw });
    mockSyncService.restoreTaskStructureOperation.mockResolvedValueOnce({
      status: 'reconciliation-pending', reason: 'dedicated_projection_reconciliation_pending', raw,
    });
    await expect(getProcessor('task:update')(restoreAction(), context())).rejects.toThrow(message);
    expect(mockActionQueueService.deferRetry).not.toHaveBeenCalled();
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
  });

  it('task:update with structureRestore uses the exact manifest restore RPC', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'ok', raw: restoreManifestRaw });
    mockSyncService.restoreTaskStructureOperation.mockResolvedValueOnce({
      status: 'applied', raw: restoreReceiptRaw,
    });
    const result = await getProcessor('task:update')(restoreAction(), context());
    expect(result).toBe(true);
    expect(mockSyncService.getTaskStructureOperation).toHaveBeenCalledWith(forwardOperationId, expect.any(AbortSignal));
    expect(mockSyncService.restoreTaskStructureOperation).toHaveBeenCalledWith({
      operation_id: forwardOperationId, restore_operation_id: restoreOperationId,
      manifest_digest: manifestDigest,
    }, expect.any(AbortSignal));
    expect(mockSyncService.pushTask).not.toHaveBeenCalled();
  });

  it('defers a task-only restore until reconciliation proof and settles only after same-operation success', async () => {
    const action = taskOnlyAction();
    mockSyncService.getTaskStructureOperation.mockResolvedValue({
      status: 'ok', raw: { ...restoreManifestRaw, deleted_task_id: parentId },
    });
    mockSyncService.restoreTaskOnly
      .mockResolvedValueOnce({
        status: 'reconciliation-pending', reason: 'dedicated_projection_reconciliation_pending',
        raw: reconciliationPendingRaw(false),
      })
      .mockResolvedValueOnce({ status: 'applied', raw: taskOnlyReceiptRaw });

    const first = await getProcessor('task:update')(action, context());
    const error = deferredError(first);
    expect(classifyQueueRetryError(error)).toBe('deferred');
    expect(error).toMatchObject({
      code: 'SYNC_TASK_STRUCTURE_RECONCILIATION_PENDING',
      details: {
        operationId: restoreOperationId,
        sourceOperationId: forwardOperationId,
        restoreOperationId,
        rpcReason: 'dedicated_projection_reconciliation_pending',
      },
    });
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
    expect(mockSyncService.pushTask).not.toHaveBeenCalled();

    await expect(getProcessor('task:update')(action, context())).resolves.toBe(true);
    expect(mockSyncService.restoreTaskOnly).toHaveBeenCalledTimes(2);
    expect(mockActionQueueService.markActionSyncedRemotely).toHaveBeenCalledOnce();
    expect(mockSyncService.pushTask).not.toHaveBeenCalled();
  });

  it('task:update with structureTaskOnlyRestore uses the root-only RPC without moving children', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'ok', raw: { ...restoreManifestRaw, deleted_task_id: parentId } });
    mockSyncService.restoreTaskOnly.mockResolvedValueOnce({ status: 'applied', raw: taskOnlyReceiptRaw });
    const result = await getProcessor('task:update')(taskOnlyAction(), context());
    expect(result).toBe(true);
    expect(mockSyncService.getTaskStructureOperation).toHaveBeenCalledWith(forwardOperationId, expect.any(AbortSignal));
    expect(mockSyncService.restoreTaskOnly).toHaveBeenCalledWith({
      operation_id: forwardOperationId,
      restore_operation_id: restoreOperationId,
      project_id: projectId,
      deleted_task_id: parentId,
      expected_deleted_at: deletedAt,
      manifest_digest: manifestDigest,
    }, expect.any(AbortSignal));
    expect(mockSyncService.restoreTaskStructureOperation).not.toHaveBeenCalled();
    expect(mockSyncService.pushTask).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...manifestMember('0', '1'), task_id: rootId }],
    [manifestMember('0', '1'), { ...manifestMember('0', '1'), task_id: rootId }],
    [{ ...manifestMember('0', '1'), post_deleted_at: '2026-12-07T00:00:00.000001+00:00' }],
  ].map(members => ({ members })))('does not submit task-only recovery for mismatched root evidence', async ({ members }) => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({
      status: 'ok', raw: { ...restoreManifestRaw, member_count: members.length, members },
    });
    await expect(getProcessor('task:update')(taskOnlyAction(), context()))
      .rejects.toThrow('task-only manifest root identity mismatch');
    expect(mockSyncService.restoreTaskOnly).not.toHaveBeenCalled();
  });

  it('does not ACK an applied task-only receipt for a different manifest digest', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'ok', raw: restoreManifestRaw });
    mockSyncService.restoreTaskOnly.mockResolvedValueOnce({
      status: 'applied', raw: { ...taskOnlyReceiptRaw, manifest_digest: requestDigest },
    });
    await expect(getProcessor('task:update')(taskOnlyAction(), context()))
      .rejects.toThrow('task-only receipt manifest digest mismatch');
  });

  it.each([false, true])('requires bound terminal task-only receipt evidence (complete: %s)', async complete => {
    const reason = 'task_only_already_restored';
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'ok', raw: restoreManifestRaw });
    mockSyncService.restoreTaskOnly.mockResolvedValueOnce({
      status: 'rejected', reason, raw: {
        ...taskOnlyReceiptRaw, status: 'rejected', reason,
        restore_operation_id: '90000000-0000-4000-8000-000000000006',
        manifest_digest: complete ? manifestDigest : undefined,
      },
    });
    const outcome = getProcessor('task:update')(taskOnlyAction(), context());
    if (complete) await expect(outcome).resolves.toBe(true);
    else await expect(outcome).rejects.toThrow(/digest/i);
  });

  it.each([false, true])('rereads the manifest after a concurrent full restore (restored: %s)', async restored => {
    mockSyncService.getTaskStructureOperation
      .mockResolvedValueOnce({ status: 'ok', raw: restoreManifestRaw })
      .mockResolvedValueOnce({
        status: 'ok', raw: restored ? {
          ...restoreManifestRaw, manifest_status: 'restored', restore_operation_id: restoreOperationId,
        } : restoreManifestRaw,
      });
    mockSyncService.restoreTaskOnly.mockResolvedValueOnce({ status: 'rejected', reason: 'operation_already_restored' });
    const outcome = getProcessor('task:update')(taskOnlyAction(), context());
    if (restored) await expect(outcome).resolves.toBe(true);
    else await expect(outcome).rejects.toThrow('task-only operation_already_restored did not resolve to the same restored manifest');
    expect(mockSyncService.getTaskStructureOperation).toHaveBeenCalledTimes(2);
  });

  it('task-only replay ACKs an already restored manifest without a second write', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({
      status: 'ok', raw: { ...restoreManifestRaw, deleted_task_id: parentId, manifest_status: 'restored', restore_operation_id: restoreOperationId },
    });
    const result = await getProcessor('task:update')(taskOnlyAction(), context());
    expect(result).toBe(true);
    expect(mockSyncService.restoreTaskOnly).not.toHaveBeenCalled();
  });
  it('same-operation restored replay requires the full manifest binding, not just the restore id', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({
      status: 'ok', raw: { ...restoreManifestRaw, deleted_task_id: parentId, manifest_status: 'restored', restore_operation_id: restoreOperationId },
    });
    const result = await getProcessor('task:update')(restoreAction(), context());
    expect(result).toBe(true);
    expect(mockSyncService.restoreTaskStructureOperation).not.toHaveBeenCalled();
  });

  it('converges and ACKs when another operation already restored the manifest', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({
      status: 'ok', raw: {
        ...restoreManifestRaw, manifest_status: 'restored',
        restore_operation_id: '10000000-0000-4000-8000-000000000009',
      },
    });
    await expect(getProcessor('task:update')(restoreAction(), context())).resolves.toBe(true);
    expect(mockSyncService.pullTasks).toHaveBeenCalledOnce();
    expect(mockSyncService.pullTasks).toHaveBeenCalledWith(projectId);
    expect(mockActionQueueService.markActionSyncedRemotely).toHaveBeenCalledOnce();
  });

  it('does not ACK another operation restore when the convergence pull fails', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({
      status: 'ok', raw: {
        ...restoreManifestRaw, manifest_status: 'restored',
        restore_operation_id: '10000000-0000-4000-8000-000000000009',
      },
    });
    mockSyncService.pullTasks.mockRejectedValueOnce(new Error('pull failed'));
    await expect(getProcessor('task:update')(restoreAction(), context())).rejects.toThrow('pull failed');
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
  });

  it('does not ACK a restore when the fence changed while the RPC was in flight', async () => {
    mockSyncService.getTaskStructureOperation.mockResolvedValueOnce({ status: 'ok', raw: restoreManifestRaw });
    mockSyncService.restoreTaskStructureOperation.mockResolvedValueOnce({
      status: 'applied', raw: restoreReceiptRaw,
    });
    const fence = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const result = await getProcessor('task:update')(restoreAction(), context(fence));
    expect(result).toMatchObject({ outcome: 'defer-retry' });
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
  });
});
