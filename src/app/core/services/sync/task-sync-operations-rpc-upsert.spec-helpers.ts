import { expect, it, vi, type Mock } from 'vitest';

import type { Task } from '../../../../models';
import type { SyncRpcResult } from '../../../../services/sync-rpc-client.service';
import { isRetryDeferredError } from '../../../../utils/retry-deferred-error';
import { resolveRemoteVersionConflictEvidence } from '../../../../services/action-queue-operation-conflict.helpers';
import { DataSafetyAuditPersistence } from '../../../../services/data-safety-audit-persistence';
import { registerTaskSyncOperationsRpcUpsertCasSpecs } from './task-sync-operations-rpc-upsert-cas.spec-helpers';
import type { TaskSyncOperationsService } from './task-sync-operations.service';

type MockFn = Mock<(...args: any[]) => any>;

export interface TaskSyncOperationsRpcUpsertSpecContext {
  service: TaskSyncOperationsService;
  getUpsertPayload(): Record<string, unknown> | null;
  loadDataSafetyAudit(ownerUserId: string): {
    replayLog: Array<{
      operationId: string;
      entityType: string;
      entityId: string;
      operation: string;
      queue: { enteredRetryQueue: boolean };
      rpc: {
        status: string;
        serverUpdatedAt?: string;
        remoteUpdatedAt?: string;
        reconciliation?: unknown;
      };
      lww: { decision: string; reason: string };
      lastSyncTime: { before: string | null; after: string | null; advanced: boolean };
    }>;
    lastWriteExplain: {
      operationId: string;
      entity: { type: string; id: string };
      operation: string;
      updatedAtBaseline?: string | null;
      beforeVersion?: string | null;
      afterVersion?: string | null;
      queueResult: { enteredRetryQueue: boolean };
      rpcResult: {
        status: string;
        decision?: string;
        reason?: string;
        changedFields?: string[];
        raw?: unknown;
        serverUpdatedAt?: string;
        remoteUpdatedAt?: string;
        reconciliation?: unknown;
      };
      lwwDecision: { decision: string; reason: string };
      lastSyncTime: { before: string | null; after: string | null; advanced: boolean };
    } | null;
  };
  createSyncRpcResult(overrides?: Partial<SyncRpcResult>): SyncRpcResult;
  mockClient: {
    from: MockFn;
    auth: { getSession: MockFn };
  };
  mockSupabaseClient: {
    isConfigured: boolean;
    client: MockFn;
  };
  mockSyncRpcClient: {
    isFeatureEnabled: MockFn;
    isClientRejected: MockFn;
    checkProtocol: MockFn;
    isProtocolProbeTemporarilyUnavailable: MockFn;
    upsertTask: MockFn;
  };
  mockRetryQueue: {
    add: MockFn;
    addDurably: MockFn;
    commitTaskReplay: MockFn;
    recordCircuitSuccess: MockFn;
  };
  mockSyncState: {
    setSyncError: MockFn;
  };
  mockTaskStore: {
    getTask: MockFn;
    setTask: MockFn;
  };
}

function createTask(overrides: Partial<Task>): Task {
  return {
    id: 'task-rpc-upsert',
    title: '任务',
    content: '内容',
    stage: 0,
    parentId: null,
    order: 0,
    rank: 10000,
    status: 'active',
    x: 0,
    y: 0,
    displayId: 'T-RPC',
    createdDate: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deletedAt: null,
    ...overrides,
  };
}

function createRemoteTaskWriteRow(
  task: Task,
  projectId: string,
  updatedAt: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: task.id,
    project_id: projectId,
    title: task.title,
    content: task.content,
    stage: task.stage,
    parent_id: task.parentId,
    order: task.order,
    rank: task.rank,
    status: task.status,
    x: task.x,
    y: task.y,
    short_id: task.shortId ?? null,
    priority: task.priority ?? null,
    due_date: task.dueDate ?? null,
    expected_minutes: task.expected_minutes ?? null,
    cognitive_load: task.cognitive_load ?? null,
    wait_minutes: task.wait_minutes ?? null,
    tags: task.tags ?? [],
    completed_at: task.completedAt ?? null,
    deleted_at: task.deletedAt || null,
    attachments: task.attachments ?? [],
    parking_meta: task.parkingMeta ?? null,
    attention_meta: task.attentionMeta ?? null,
    updated_at: updatedAt,
    ...overrides,
  };
}


export function registerTaskSyncOperationsRpcUpsertSpecs(
  getContext: () => TaskSyncOperationsRpcUpsertSpecContext,
): void {
  it('pushTask 应通过 sync RPC 上行 parking_meta', async () => {
    const { service, createSyncRpcResult, getUpsertPayload, mockSyncRpcClient } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      entityId: 'task-rpc-parking-meta',
    }));
    const parkingMeta: NonNullable<Task['parkingMeta']> = {
      state: 'parked',
      parkedAt: '2026-07-15T00:00:00.000Z',
      lastVisitedAt: '2026-07-15T00:00:00.000Z',
      contextSnapshot: null,
      reminder: null,
      pinned: false,
    };
    const task = createTask({ id: 'task-rpc-parking-meta', parkingMeta });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      'user-1',
      false,
      'task_structure_update',
      '00000000-0000-4000-8000-000000000401',
    );

    expect(result).toBe(true);
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ parkingMeta }),
    }));
    expect(getUpsertPayload()).toBeNull();
  });

  it('pushTask 应通过 sync RPC 上行 attention_meta', async () => {
    const { service, createSyncRpcResult, getUpsertPayload, mockSyncRpcClient } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      entityId: 'task-rpc-attention-meta',
    }));
    const attentionMeta: NonNullable<Task['attentionMeta']> = {
      items: [{
        id: 'attention-rpc-1',
        text: 'Token 过期需刷新',
        level: 'warning',
        done: false,
        createdAt: '2026-07-15T00:00:00.000Z',
        updatedAt: '2026-07-15T00:00:00.000Z',
      }],
      pinned: true,
      updatedAt: '2026-07-15T00:00:00.000Z',
    };
    const task = createTask({ id: 'task-rpc-attention-meta', attentionMeta });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      'user-1',
      false,
      'task_text_update',
      '00000000-0000-4000-8000-000000000402',
    );

    expect(result).toBe(true);
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ attentionMeta }),
    }));
    expect(getUpsertPayload()).toBeNull();
  });

  it('pushTask 在 sync RPC flag 开启时应走 RPC/CAS 而不是直接 table upsert', async () => {
    const { service, getUpsertPayload, mockSyncRpcClient, mockRetryQueue } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const task = createTask({
      id: 'task-rpc',
      displayId: 'T-RPC',
      updatedAt: '2026-04-30T00:00:00.000Z',
    });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      undefined,
      false,
      undefined,
      'queued-op-task-rpc',
    );

    expect(result).toBe(true);
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledWith(expect.objectContaining({
      operationId: 'queued-op-task-rpc',
      task,
      projectId: 'project-1',
      baseUpdatedAt: '2026-04-30T00:00:00.000Z',
    }));
    expect(getUpsertPayload()).toBeNull();
    expect(mockRetryQueue.recordCircuitSuccess).toHaveBeenCalled();
  });

  it('pushTask 走 sync RPC 时应透传任务写入意图', async () => {
    const { service, mockSyncRpcClient } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const task = createTask({
      id: 'task-rpc-attachment-intent',
      displayId: 'T-RPC-A',
      updatedAt: '2026-06-09T00:00:00.000Z',
      attachments: [{ id: 'att-1', name: 'a.txt', type: 'file', url: 'https://example.test/a.txt', createdAt: '2026-06-09T00:00:00.000Z' }],
    });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      'user-1',
      false,
      'task_attachment_update',
      'queued-op-task-rpc-attachment',
    );

    expect(result).toBe(true);
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledWith(expect.objectContaining({
      operationId: 'queued-op-task-rpc-attachment',
      task,
      projectId: 'project-1',
      baseUpdatedAt: '2026-06-09T00:00:00.000Z',
      writeIntent: 'task_attachment_update',
    }));
  });

  it('pushTask 应优先使用调用方传入的 operationId', async () => {
    const { service, mockSyncRpcClient } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const task = createTask({
      id: 'task-rpc-operation-id',
      updatedAt: '2026-06-13T00:00:00.000Z',
    });

    await service.pushTask(task, 'project-1', false, false, 'user-1', false, undefined, 'queued-op-task-1');

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledWith(expect.objectContaining({
      operationId: 'queued-op-task-1',
    }));
  });

  it('pushTask 在 feature 默认关闭但 probe 成功时仍应走 sync_upsert_task', async () => {
    const { service, getUpsertPayload, mockSyncRpcClient } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpcClient.checkProtocol.mockImplementationOnce(async () => {
      mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
      return { minProtocolVersion: 1, deploymentEpoch: 0 };
    });
    const task = createTask({
      id: 'task-rpc-probed',
      displayId: 'T-RPCP',
      updatedAt: '2026-05-14T00:00:00.000Z',
    });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      undefined,
      false,
      undefined,
      'queued-op-task-rpc-probed',
    );

    expect(result).toBe(true);
    expect(mockSyncRpcClient.checkProtocol).toHaveBeenCalledTimes(1);
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledWith(expect.objectContaining({
      operationId: 'queued-op-task-rpc-probed',
      task,
      projectId: 'project-1',
      baseUpdatedAt: '2026-05-14T00:00:00.000Z',
    }));
    expect(getUpsertPayload()).toBeNull();
  });

  it('pushTask 带 operationId 且 sync RPC 不可用时应保留 RetryQueue 并禁止直接 table upsert', async () => {
    const { service, getUpsertPayload, mockSyncRpcClient, mockRetryQueue } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpcClient.checkProtocol.mockResolvedValueOnce({ minProtocolVersion: 1, deploymentEpoch: 0 });
    const task = createTask({
      id: 'task-rpc-operation-fallback',
      displayId: 'T-RPCO',
      updatedAt: '2026-06-26T00:00:00.000Z',
    });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      'user-1',
      false,
      'task_structure_update',
      'queued-op-task-rpc-unavailable',
    );

    expect(result).toBe(false);
    expect(mockSyncRpcClient.checkProtocol).toHaveBeenCalledTimes(1);
    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(getUpsertPayload()).toBeNull();
    expect(mockRetryQueue.addDurably).toHaveBeenCalledWith(
      'task',
      'upsert',
      task,
      'project-1',
      'user-1',
      undefined,
      'task_structure_update',
      undefined,
      'queued-op-task-rpc-unavailable',
    );
  });

  it('pushTask 缺少 operationId 且 sync RPC 不可用时应生成耐久意图并禁止直接 table upsert', async () => {
    const { service, getUpsertPayload, mockRetryQueue, mockSyncRpcClient } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpcClient.checkProtocol.mockResolvedValueOnce(null);
    const task = createTask({
      id: 'task-rpc-unavailable-missing-operation-id',
      updatedAt: '2026-07-15T01:00:00.000Z',
    });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      'user-1',
      false,
      'task_structure_update',
    );

    expect(result).toBe(false);
    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(getUpsertPayload()).toBeNull();
    expect(mockRetryQueue.addDurably).toHaveBeenCalledWith(
      'task',
      'upsert',
      task,
      'project-1',
      'user-1',
      undefined,
      'task_structure_update',
      undefined,
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
    );
  });

  it('RetryQueue 回放 task upsert 遇到 sync RPC 不可用时应受控延后且禁止 REST 写入', async () => {
    const { service, getUpsertPayload, mockRetryQueue, mockSyncRpcClient } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpcClient.checkProtocol.mockResolvedValueOnce(null);
    const task = createTask({
      id: 'task-rpc-unavailable-retry-deferred',
      updatedAt: '2026-07-15T02:00:00.000Z',
    });

    await expect(service.pushTask(
      task,
      'project-1',
      false,
      true,
      'user-1',
      false,
      'task_structure_update',
      '00000000-0000-4000-8000-000000000403',
    )).rejects.toSatisfy(isRetryDeferredError);

    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(getUpsertPayload()).toBeNull();
    expect(mockRetryQueue.add).not.toHaveBeenCalled();
    expect(mockRetryQueue.addDurably).not.toHaveBeenCalled();
  });

  it('RetryQueue 回放 task upsert 遇到 sync RPC client rejected 时应受控延后', async () => {
    const { service, getUpsertPayload, mockRetryQueue, mockSyncRpcClient } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.isClientRejected.mockReturnValue(true);
    const task = createTask({
      id: 'task-rpc-client-rejected-retry-deferred',
      updatedAt: '2026-07-15T02:30:00.000Z',
    });

    await expect(service.pushTask(
      task,
      'project-1',
      false,
      true,
      'user-1',
      false,
      'task_structure_update',
      '00000000-0000-4000-8000-000000000405',
    )).rejects.toSatisfy(isRetryDeferredError);

    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(getUpsertPayload()).toBeNull();
    expect(mockRetryQueue.add).not.toHaveBeenCalled();
    expect(mockRetryQueue.addDurably).not.toHaveBeenCalled();
  });

  it('pushTask 在 probe 判定客户端已过期时应保留本地写入到 RetryQueue 且不回退直接 table upsert', async () => {
    const { service, getUpsertPayload, mockSyncRpcClient, mockRetryQueue, mockSyncState } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpcClient.checkProtocol.mockImplementationOnce(async () => {
      mockSyncRpcClient.isClientRejected.mockReturnValue(true);
      return { minProtocolVersion: 99, deploymentEpoch: 99 };
    });
    const task = createTask({
      id: 'task-rpc-rejected',
      displayId: 'T-RPCR',
      updatedAt: '2026-05-14T00:00:00.000Z',
    });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      'user-1',
      false,
      'task_text_update',
      'queued-op-task-probe-rejected',
    );

    expect(result).toBe(false);
    expect(mockSyncRpcClient.checkProtocol).toHaveBeenCalledTimes(1);
    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(getUpsertPayload()).toBeNull();
    expect(mockSyncState.setSyncError).toHaveBeenCalledWith('当前客户端同步协议已过期，请刷新后重试');
    expect(mockRetryQueue.addDurably).toHaveBeenCalledWith(
      'task',
      'upsert',
      task,
      'project-1',
      'user-1',
      undefined,
      'task_text_update',
      undefined,
      'queued-op-task-probe-rejected',
    );
  });

  it('pushTask sync RPC 成功后应把服务端 canonical updated_at 写回本地任务', async () => {
    const { service, createSyncRpcResult, mockSyncRpcClient } = getContext();
    const serverUpdatedAt = '2026-04-30T08:20:00.000Z';
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const rpcResult = createSyncRpcResult({
      entityId: 'task-rpc-canonical',
      serverUpdatedAt,
    });
    mockSyncRpcClient.upsertTask.mockImplementationOnce(async () => rpcResult);
    const task = createTask({
      id: 'task-rpc-canonical',
      displayId: 'T-RPCC',
      createdDate: '2026-04-30T08:00:00.000Z',
      updatedAt: '2026-04-30T08:00:00.000Z',
    });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      undefined,
      false,
      undefined,
      'queued-op-task-rpc-canonical',
    );

    expect(result).toBe(true);
    expect(task.updatedAt).toBe(serverUpdatedAt);
  });

  it('pushTask 的旧成功响应不应倒退请求期间被再次编辑的本地任务版本', async () => {
    const { service, createSyncRpcResult, mockSyncRpcClient, mockTaskStore } = getContext();
    const requestUpdatedAt = '2026-04-30T08:00:00.000Z';
    const serverUpdatedAt = '2026-04-30T08:15:00.000Z';
    const latestLocalUpdatedAt = '2026-04-30T08:10:00.000Z';
    let resolveRpc!: (result: SyncRpcResult) => void;
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockImplementationOnce(() => new Promise(resolve => {
      resolveRpc = resolve;
    }));
    const task = createTask({
      id: 'task-rpc-late-applied',
      displayId: 'T-RPC-LATE',
      createdDate: requestUpdatedAt,
      updatedAt: requestUpdatedAt,
    });

    const pendingPush = service.pushTask(
      task,
      'project-1',
      false,
      false,
      undefined,
      false,
      undefined,
      'queued-op-task-rpc-late-applied',
    );
    await vi.waitFor(() => expect(mockSyncRpcClient.upsertTask).toHaveBeenCalled());

    task.updatedAt = latestLocalUpdatedAt;
    mockTaskStore.getTask.mockReturnValue({ ...task });
    resolveRpc(createSyncRpcResult({
      entityId: task.id,
      serverUpdatedAt,
    }));

    await expect(pendingPush).resolves.toBe(true);
    expect(task.updatedAt).toBe(latestLocalUpdatedAt);
    expect(mockTaskStore.setTask).not.toHaveBeenCalledWith(
      expect.objectContaining({
        id: task.id,
        updatedAt: serverUpdatedAt,
      }),
      'project-1',
    );
  });

  it('pushTask sync RPC 成功后应持久化最近写入解释和 replay entry', async () => {
    const { service, createSyncRpcResult, loadDataSafetyAudit, mockSyncRpcClient } = getContext();
    const serverUpdatedAt = '2026-06-16T00:00:05.000Z';
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockImplementationOnce(async () => createSyncRpcResult({
      entityId: 'task-rpc-audit',
      serverUpdatedAt,
    }));
    const task = createTask({
      id: 'task-rpc-audit',
      displayId: 'T-RPCA',
      updatedAt: '2026-06-16T00:00:00.000Z',
    });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      'user-1',
      false,
      'task_text_update',
      'audit-op-task-1',
    );

    expect(result).toBe(true);
    const audit = loadDataSafetyAudit('user-1');
    expect(audit.lastWriteExplain).toMatchObject({
      operationId: 'audit-op-task-1',
      entity: { type: 'task', id: 'task-rpc-audit' },
      operation: 'upsert',
      updatedAtBaseline: '2026-06-16T00:00:00.000Z',
      beforeVersion: '2026-06-16T00:00:00.000Z',
      afterVersion: serverUpdatedAt,
      queueResult: { enteredRetryQueue: false },
      rpcResult: { status: 'applied', serverUpdatedAt },
      lwwDecision: { decision: 'local-applied', reason: 'applied' },
      lastSyncTime: {
        before: null,
        after: expect.any(String),
        advanced: true,
      },
    });
    expect(audit.replayLog).toHaveLength(1);
    expect(audit.replayLog[0]).toMatchObject({
      operationId: 'audit-op-task-1',
      entityType: 'task',
      entityId: 'task-rpc-audit',
      operation: 'upsert',
      queue: { enteredRetryQueue: false },
      rpc: { status: 'applied', serverUpdatedAt },
      lww: { decision: 'local-applied', reason: 'applied' },
    });
  });

  it('pushTask 以 owner/project/task 精确 fresh read 对账 stale_task_payload，并保留原拒绝审计', async () => {
    const {
      service,
      createSyncRpcResult,
      loadDataSafetyAudit,
      mockClient,
      mockSyncRpcClient,
      mockTaskStore,
    } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const rowUpdatedAt = '2026-12-17T16:55:07.906512Z';
    const task = createTask({
      id: 'task-stale-noop-exact',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-STALE-NOOP',
      tags: ['sync'],
      attachments: [],
      priority: 'medium',
      dueDate: null,
      expected_minutes: null,
      cognitive_load: null,
      wait_minutes: null,
      parkingMeta: null,
      attentionMeta: null,
      completedAt: null,
      deletedAt: null,
    });
    const operationId = 'op-stale-noop-exact';
    const rpcResult = createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      entityId: task.id,
      operationId,
      raw: { task_id: task.id, project_id: 'project-1' },
    });
    const originalRpcResult = structuredClone(rpcResult);
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(rpcResult);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: createRemoteTaskWriteRow(task, 'project-1', rowUpdatedAt), error: null },
    ]);
    mockTaskStore.getTask.mockReturnValue({ ...task });

    const pushed = await service.pushTask(
      task,
      'project-1',
      true,
      false,
      'user-1',
      false,
      'task_text_update',
      operationId,
    );

    expect(pushed).toBe(true);
    expect(task.updatedAt).toBe(remoteUpdatedAt);
    expect(mockTaskStore.setTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, updatedAt: remoteUpdatedAt }),
      'project-1',
    );
    expect(rpcResult).toEqual(originalRpcResult);

    const audit = loadDataSafetyAudit('user-1').lastWriteExplain;
    expect(audit?.rpcResult).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: { task_id: task.id, project_id: 'project-1' },
      reconciliation: {
        status: 'reconciled',
        ownerUserId: 'user-1',
        taskId: task.id,
        projectId: 'project-1',
        operationId,
        remoteUpdatedAt,
        reason: 'stale_task_payload_remote_row_match',
        authoritativeSource: 'fresh-remote-task-row',
        fieldCoverage: { mode: 'full-write-row', complete: true },
      },
    });
    expect(audit?.lwwDecision).toEqual({ decision: 'remote-kept', reason: 'remote-newer' });

    const exported = new DataSafetyAuditPersistence().loadForExport('user-1');
    expect(exported.replayLog).toHaveLength(1);
    expect(exported.replayLog[0]?.rpc).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      reconciliation: {
        status: 'reconciled',
        ownerUserId: 'user-1',
        taskId: task.id,
        projectId: 'project-1',
        operationId,
        remoteUpdatedAt,
      },
    });
  });

  it.each([
    ['missing changed_fields', { changedFields: undefined }],
    ['non-empty changed_fields', { changedFields: ['content'] }],
    ['wrong decision', { decision: 'applied' }],
  ])('pushTask %s 时 stale_task_payload 仍保持冲突', async (_name, override) => {
    const { service, createSyncRpcResult, mockSyncRpcClient, mockTaskStore } = getContext();
    const task = createTask({ id: `task-stale-invalid-${String(_name).replace(/\W+/g, '-')}` });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt: '2026-12-17T16:55:07.906512+00:00',
      entityId: task.id,
      operationId: 'op-stale-invalid',
      raw: { task_id: task.id, project_id: 'project-1' },
      ...override,
    }));

    await expect(service.pushTask(
      task,
      'project-1',
      true,
      false,
      'user-1',
      false,
      'task_text_update',
      'op-stale-invalid',
    )).rejects.toMatchObject({
      isPermanentFailure: true,
      originalError: expect.objectContaining({ code: 'TASK_REMOTE_NEWER' }),
    });
    expect(mockTaskStore.setTask).not.toHaveBeenCalled();
  });

  it('pushTask fresh read 失败时延期重试且不吸收远端时间戳', async () => {
    const { service, createSyncRpcResult, mockClient, mockSyncRpcClient, mockTaskStore } = getContext();
    const task = createTask({
      id: 'task-stale-read-failure',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-STALE-READ-FAIL',
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt: '2026-12-17T16:55:07.906512+00:00',
      entityId: task.id,
      operationId: 'op-stale-read-failure',
      raw: { task_id: task.id, project_id: 'project-1' },
    }));
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: new Error('fresh read unavailable') },
    ]);

    await expect(service.pushTask(
      task,
      'project-1',
      true,
      false,
      'user-1',
      false,
      'task_text_update',
      'op-stale-read-failure',
    )).rejects.toMatchObject({
      name: 'RetryDeferredError',
      isRetryDeferred: true,
    });
    expect(mockTaskStore.setTask).not.toHaveBeenCalled();
  });

  it.each([
    ['owner switches', (call: number) => ({ userId: call >= 3 ? 'user-2' : 'user-1', token: 'token-a' })],
    ['same owner reauthenticates', (call: number) => ({ userId: 'user-1', token: call >= 3 ? 'token-b' : 'token-a' })],
  ])('pushTask fresh read 期间 %s 时延期重试', async (_name, sessionForCall) => {
    const { service, createSyncRpcResult, mockClient, mockSyncRpcClient, mockTaskStore } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const task = createTask({
      id: `task-stale-session-${String(_name).replace(/\W+/g, '-')}`,
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-STALE-SESSION',
    });
    let sessionCalls = 0;
    mockClient.auth.getSession.mockImplementation(async () => {
      sessionCalls += 1;
      const session = sessionForCall(sessionCalls);
      return {
        data: {
          session: {
            user: { id: session.userId },
            access_token: session.token,
            refresh_token: 'refresh-a',
            expires_at: 1_900_000_000,
          },
        },
      };
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      entityId: task.id,
      operationId: 'op-stale-session',
      raw: { task_id: task.id, project_id: 'project-1' },
    }));
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: createRemoteTaskWriteRow(task, 'project-1', remoteUpdatedAt), error: null },
    ]);

    await expect(service.pushTask(
      task,
      'project-1',
      true,
      false,
      'user-1',
      false,
      'task_text_update',
      'op-stale-session',
    )).rejects.toMatchObject({
      name: 'RetryDeferredError',
      isRetryDeferred: true,
    });
    expect(mockTaskStore.setTask).not.toHaveBeenCalled();
  });

  it('pushTask fresh read 期间的新本地编辑不会被旧 stale no-op 覆盖', async () => {
    const {
      service,
      createSyncRpcResult,
      loadDataSafetyAudit,
      mockClient,
      mockSyncRpcClient,
      mockTaskStore,
    } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const newerUpdatedAt = '2026-12-17T16:56:00.000000+00:00';
    const task = createTask({
      id: 'task-stale-concurrent-edit',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-STALE-CONCURRENT',
      title: 'Request title',
      content: 'Request content',
    });
    let readStarted!: () => void;
    let releaseRead!: () => void;
    const started = new Promise<void>(resolve => { readStarted = resolve; });
    const gate = new Promise<void>(resolve => { releaseRead = resolve; });
    const remoteRow = createRemoteTaskWriteRow(task, 'project-1', remoteUpdatedAt);
    mockClient.from.mockImplementation((table: string) => {
      if (table === 'task_tombstones') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: null, error: null })) })),
          })),
        };
      }
      expect(table).toBe('tasks');
      const query: Record<string, unknown> = {};
      query['select'] = vi.fn(() => query);
      query['eq'] = vi.fn(() => query);
      query['maybeSingle'] = vi.fn(async () => {
        readStarted();
        await gate;
        return {
          data: remoteRow,
          error: null,
        };
      });
      return query;
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      entityId: task.id,
      operationId: 'op-stale-concurrent',
      raw: { task_id: task.id, project_id: 'project-1' },
    }));

    const pushPromise = service.pushTask(
      task,
      'project-1',
      true,
      false,
      'user-1',
      false,
      'task_text_update',
      'op-stale-concurrent',
    );
    await started;
    task.title = 'Newer local title';
    task.content = 'Newer local content';
    task.updatedAt = newerUpdatedAt;
    mockTaskStore.getTask.mockReturnValue({ ...task });
    releaseRead();

    await expect(pushPromise).resolves.toBe(true);
    expect(task.title).toBe('Newer local title');
    expect(task.content).toBe('Newer local content');
    expect(task.updatedAt).toBe(newerUpdatedAt);
    expect(mockTaskStore.setTask).not.toHaveBeenCalled();
    expect(loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      reconciliation: { status: 'reconciled', reason: 'stale_task_payload_remote_row_match' },
    });
  });

  it('pushTask 对真实缺失 receipt 的 stale_task_payload 保留原 rejection 并记录独立 reconciliation', async () => {
    const { service, createSyncRpcResult, loadDataSafetyAudit, mockClient, mockSyncRpcClient, mockTaskStore } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const serverRaw = {
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      remote_updated_at: remoteUpdatedAt,
      changed_fields: [] as string[],
    };
    const task = createTask({
      id: 'task-real-missing-receipt-direct',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-REAL-MISSING-RECEIPT',
      priority: 'medium',
    });
    const operationId = 'operation-real-missing-receipt-direct';
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: serverRaw,
    }));
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: createRemoteTaskWriteRow(task, 'project-1', remoteUpdatedAt), error: null },
    ]);
    mockTaskStore.getTask.mockReturnValue({ ...task });

    await expect(service.pushTask(
      task,
      'project-1',
      true,
      false,
      'user-1',
      false,
      'task_text_update',
      operationId,
    )).resolves.toBe(true);

    const audit = loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult;
    expect(audit).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: serverRaw,
      reconciliation: {
        status: 'reconciled',
        ownerUserId: 'user-1',
        taskId: task.id,
        projectId: 'project-1',
        operationId,
        remoteUpdatedAt,
        originalResponsePresent: true,
        receipt: { present: false },
        proof: {
          ownerMatched: true,
          sessionFenceStable: true,
          leaseCurrent: true,
          tombstoneAbsent: true,
          normalizedRowMatched: true,
          remoteTimestampMatched: true,
        },
      },
    });
    expect(audit).not.toHaveProperty('entityId');
    expect(audit).not.toHaveProperty('operationId');
    expect(JSON.stringify(audit?.raw)).not.toContain('task_id');
    const exported = new DataSafetyAuditPersistence().loadForExport('user-1');
    expect(exported.lastWriteExplain?.rpcResult).toMatchObject({
      status: 'remote-newer',
      reason: 'stale_task_payload',
      raw: serverRaw,
      reconciliation: { status: 'reconciled', receipt: { present: false } },
    });
    expect(exported.replayLog[0]?.rpc).toMatchObject({
      status: 'remote-newer',
      reason: 'stale_task_payload',
      raw: serverRaw,
      reconciliation: { status: 'reconciled', receipt: { present: false } },
    });
  });

  it('queue-only 对真实缺失 receipt 的 stale_task_payload 保留原 rejection 并记录独立 reconciliation', async () => {
    const {
      service,
      createSyncRpcResult,
      loadDataSafetyAudit,
      mockClient,
      mockRetryQueue,
      mockSyncRpcClient,
      mockTaskStore,
    } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const serverRaw = {
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      remote_updated_at: remoteUpdatedAt,
      changed_fields: [] as string[],
    };
    const task = createTask({
      id: 'task-real-missing-receipt-queue',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-REAL-QUEUE-MISSING-RECEIPT',
      priority: 'medium',
    });
    const replayInput = {
      ...createTaskReplayInput(task),
      writeIntent: 'task_text_update' as const,
    };
    mockTaskStore.getTask.mockReturnValue({ ...task });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: serverRaw,
    }));
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      {
        data: { ...createMatchingTaskWriteSnapshot(task), updated_at: remoteUpdatedAt },
        error: null,
      },
    ]);

    await expect(service.pushTaskFromActionQueue(replayInput)).resolves.toEqual({ outcome: 'applied' });
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();

    const audit = loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult;
    expect(audit).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: serverRaw,
      reconciliation: {
        status: 'reconciled',
        ownerUserId: 'user-1',
        taskId: task.id,
        projectId: 'project-1',
        operationId: replayInput.actionOperationId,
        remoteUpdatedAt,
        originalResponsePresent: true,
        receipt: { present: false },
        proof: {
          ownerMatched: true,
          sessionFenceStable: true,
          leaseCurrent: true,
          tombstoneAbsent: true,
          normalizedRowMatched: true,
          remoteTimestampMatched: true,
        },
      },
    });
    expect(audit).not.toHaveProperty('entityId');
    expect(audit).not.toHaveProperty('operationId');
    const exported = new DataSafetyAuditPersistence().loadForExport('user-1');
    expect(exported.replayLog[0]?.rpc).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: serverRaw,
      reconciliation: { status: 'reconciled', receipt: { present: false } },
    });
  });
  it('queue-only missing-receipt stale 在完整远端行不一致时返回冲突并保留两侧原始证据', async () => {
    const {
      service,
      createSyncRpcResult,
      loadDataSafetyAudit,
      mockClient,
      mockRetryQueue,
      mockSyncRpcClient,
      mockTaskStore,
    } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const serverRaw = {
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      remote_updated_at: remoteUpdatedAt,
      changed_fields: [] as string[],
    };
    const task = createTask({
      id: 'task-real-missing-receipt-row-different',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      title: 'Local authoritative candidate',
      content: 'Local content',
      shortId: 'T-REAL-DIFF',
      priority: 'medium',
    });
    const replayInput = {
      ...createTaskReplayInput(task),
      writeIntent: 'task_text_update' as const,
    };
    const remoteRow = {
      ...createMatchingTaskWriteSnapshot(task),
      title: 'Remote authoritative title',
      updated_at: remoteUpdatedAt,
    };
    mockTaskStore.getTask.mockReturnValue({ ...task });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: serverRaw,
    }));
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: remoteRow, error: null },
    ]);

    const result = await service.pushTaskFromActionQueue(replayInput);

    expect(result.outcome).toBe('conflict');
    if (result.outcome !== 'conflict') return;
    const evidence = resolveRemoteVersionConflictEvidence(result.error, ['TASK_REMOTE_NEWER']);
    expect(evidence).toMatchObject({
      code: 'TASK_REMOTE_NEWER',
      reason: 'remote-newer',
      details: expect.objectContaining({
        requestContextOperationId: replayInput.actionOperationId,
        localEntity: expect.objectContaining({ id: task.id, title: 'Local authoritative candidate' }),
        remoteEntity: expect.objectContaining({ id: task.id, title: 'Remote authoritative title' }),
        localSnapshot: expect.objectContaining({ title: 'Local authoritative candidate' }),
        remoteSnapshot: expect.objectContaining({ title: 'Remote authoritative title' }),
        remoteEvidenceKind: 'task-row',
        reconciliation: expect.objectContaining({
          status: 'conflict',
          originalResponsePresent: true,
          receipt: { present: false },
          proof: expect.objectContaining({ normalizedRowMatched: false }),
          comparison: expect.objectContaining({
            differingFields: expect.arrayContaining(['title']),
          }),
        }),
      }),
    });
    expect(evidence?.operationId).toBeUndefined();
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(mockTaskStore.setTask).not.toHaveBeenCalled();

    const audit = loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult;
    expect(audit).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      raw: serverRaw,
      reconciliation: {
        status: 'conflict',
        originalResponsePresent: true,
        receipt: { present: false },
        comparison: {
          localRow: expect.objectContaining({ title: 'Local authoritative candidate' }),
          remoteRow: expect.objectContaining({ title: 'Remote authoritative title' }),
        },
      },
    });
    expect(audit).not.toHaveProperty('entityId');
    expect(audit).not.toHaveProperty('operationId');
    expect(JSON.stringify(audit?.raw)).not.toContain('task_id');
  });

  it('queue-only missing-receipt stale 遇到缺字段远端行时保持 unknown 且不进入 replay fallback', async () => {
    const {
      service,
      createSyncRpcResult,
      loadDataSafetyAudit,
      mockClient,
      mockRetryQueue,
      mockSyncRpcClient,
    } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const serverRaw = {
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      remote_updated_at: remoteUpdatedAt,
      changed_fields: [] as string[],
    };
    const task = createTask({
      id: 'task-real-missing-receipt-partial-row',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-REAL-PARTIAL',
    });
    const replayInput = {
      ...createTaskReplayInput(task),
      writeIntent: 'task_text_update' as const,
    };
    const partialRemoteRow: Record<string, unknown> = {
      ...createMatchingTaskWriteSnapshot(task),
      updated_at: remoteUpdatedAt,
    };
    delete partialRemoteRow['content'];
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: serverRaw,
    }));
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: partialRemoteRow, error: null },
    ]);

    await expect(service.pushTaskFromActionQueue(replayInput)).resolves.toMatchObject({
      outcome: 'deferred',
      reason: 'remote-outcome-unknown',
    });
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    const audit = loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult;
    expect(audit).toMatchObject({
      status: 'remote-newer',
      reason: 'stale_task_payload',
      raw: serverRaw,
    });
    expect(audit).not.toHaveProperty('reconciliation');
  });
  it('queue-only replay 对 exact stale_task_payload 走 fresh read 对账并保留 lease fence', async () => {
    const {
      service,
      createSyncRpcResult,
      loadDataSafetyAudit,
      mockClient,
      mockRetryQueue,
      mockSyncRpcClient,
      mockTaskStore,
    } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const task = createTask({
      id: 'task-replay-stale-noop',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-REPLAY-NOOP',
      priority: 'medium',
    });
    const replayInput = {
      ...createTaskReplayInput(task),
      writeIntent: 'task_text_update' as const,
    };
    mockTaskStore.getTask.mockReturnValue({ ...task });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      entityId: task.id,
      operationId: replayInput.actionOperationId,
      raw: { task_id: task.id, project_id: 'project-1' },
    }));
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      {
        data: { ...createMatchingTaskWriteSnapshot(task), updated_at: remoteUpdatedAt },
        error: null,
      },
    ]);

    await expect(service.pushTaskFromActionQueue(replayInput)).resolves.toEqual({ outcome: 'applied' });
    expect(mockTaskStore.setTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id, updatedAt: remoteUpdatedAt }),
      'project-1',
    );
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      reconciliation: {
        status: 'reconciled',
        ownerUserId: 'user-1',
        taskId: task.id,
        projectId: 'project-1',
        operationId: replayInput.actionOperationId,
        remoteUpdatedAt,
      },
    });
    const exported = new DataSafetyAuditPersistence().loadForExport('user-1');
    expect(exported.replayLog[0]?.rpc).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      reconciliation: { status: 'reconciled' },
    });
  });

  it('queue-only stale_task_payload 在 fresh read 期间 fence 失效时返回 stale', async () => {
    const { service, createSyncRpcResult, mockClient, mockRetryQueue, mockSyncRpcClient, mockTaskStore } = getContext();
    const task = createTask({
      id: 'task-replay-stale-fence-loss',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-REPLAY-FENCE',
    });
    let current = true;
    const input = {
      ...createTaskReplayInput(task),
      writeIntent: 'task_text_update' as const,
      isFenceCurrent: () => current,
    };
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockImplementationOnce(async () => {
      current = false;
      return createSyncRpcResult({
        status: 'remote-newer',
        decision: 'rejected',
        reason: 'stale_task_payload',
        changedFields: [],
        remoteUpdatedAt: '2026-12-17T16:55:07.906512+00:00',
        entityId: task.id,
        operationId: input.actionOperationId,
        raw: { task_id: task.id, project_id: 'project-1' },
      });
    });
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      {
        data: {
          ...createMatchingTaskWriteSnapshot(task),
          updated_at: '2026-12-17T16:55:07.906512+00:00',
        },
        error: null,
      },
    ]);

    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({ outcome: 'stale' });
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(mockTaskStore.setTask).not.toHaveBeenCalled();
  });

  it('queue-only missing-receipt stale proof 失败时不走 post-dispatch fallback 并保留原 rejection audit', async () => {
    const {
      service,
      createSyncRpcResult,
      loadDataSafetyAudit,
      mockClient,
      mockRetryQueue,
      mockSyncRpcClient,
      mockTaskStore,
    } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const serverRaw = {
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      remote_updated_at: remoteUpdatedAt,
      changed_fields: [] as string[],
    };
    const task = createTask({
      id: 'task-real-missing-receipt-session-race',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-REAL-RACE',
    });
    const replayInput = {
      ...createTaskReplayInput(task),
      writeIntent: 'task_text_update' as const,
    };
    let sessionCalls = 0;
    mockClient.auth.getSession.mockImplementation(async () => {
      sessionCalls += 1;
      return { data: { session: { user: { id: sessionCalls >= 5 ? 'user-2' : 'user-1' } } } };
    });
    mockTaskStore.getTask.mockReturnValue({ ...task });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: serverRaw,
    }));
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      {
        data: { ...createMatchingTaskWriteSnapshot(task), updated_at: remoteUpdatedAt },
        error: null,
      },
    ]);

    await expect(service.pushTaskFromActionQueue(replayInput)).resolves.toMatchObject({
      outcome: 'deferred',
      reason: 'remote-outcome-unknown',
    });
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    const audit = loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult;
    expect(audit).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      raw: serverRaw,
    });
    expect(audit).not.toHaveProperty('reconciliation');
  });
  it.each([
    ['metadata mismatch', { priority: 'high' }],
    ['tombstone mismatch', { deleted_at: '2026-12-17T16:55:08.000000+00:00' }],
    ['task identity mismatch', { id: 'task-other' }],
    ['project identity mismatch', { project_id: 'project-other' }],
    ['timestamp mismatch', { updated_at: '2026-12-17T16:55:08.906512Z' }],
  ])('pushTask fresh read 出现 %s 时不凭空 changed_fields 结算', async (_name, rowOverride) => {
    const { service, createSyncRpcResult, mockClient, mockSyncRpcClient, mockTaskStore } = getContext();
    const remoteUpdatedAt = '2026-12-17T16:55:07.906512+00:00';
    const task = createTask({
      id: 'task-stale-row-mismatch',
      updatedAt: '2026-12-17T16:54:55.960000Z',
      shortId: 'T-STALE-MISMATCH',
      priority: 'medium',
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: [],
      remoteUpdatedAt,
      entityId: task.id,
      operationId: 'op-stale-mismatch',
      raw: { task_id: task.id, project_id: 'project-1' },
    }));
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: createRemoteTaskWriteRow(task, 'project-1', remoteUpdatedAt, rowOverride), error: null },
    ]);

    const operationPromise = service.pushTask(
      task,
      'project-1',
      true,
      false,
      'user-1',
      false,
      'task_text_update',
      'op-stale-mismatch',
    );
    if (_name === 'metadata mismatch' || _name === 'tombstone mismatch') {
      await expect(operationPromise).rejects.toMatchObject({
        isPermanentFailure: true,
        originalError: expect.objectContaining({ code: 'TASK_REMOTE_NEWER' }),
      });
    } else {
      await expect(operationPromise).rejects.toMatchObject({
        name: 'RetryDeferredError',
        isRetryDeferred: true,
      });
    }
    expect(mockTaskStore.setTask).not.toHaveBeenCalled();
  });

  it('pushTask sync RPC 拒绝且 RetryQueue 持久化失败时不应把审计标记为已入队', async () => {
    const {
      service,
      createSyncRpcResult,
      loadDataSafetyAudit,
      mockRetryQueue,
      mockSyncRpcClient,
    } = getContext();
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockImplementationOnce(async () => createSyncRpcResult({
      status: 'client-version-rejected',
      minProtocolVersion: 99,
    }));
    mockRetryQueue.addDurably.mockResolvedValueOnce(false);
    const task = createTask({
      id: 'task-rpc-rejected-persist-failed',
      displayId: 'T-RPCPF',
      updatedAt: '2026-06-26T00:00:00.000Z',
    });

    const result = await service.pushTask(
      task,
      'project-1',
      false,
      false,
      'user-1',
      false,
      'task_text_update',
      'audit-op-task-persist-failed',
    );

    expect(result).toBe(false);
    expect(mockRetryQueue.addDurably).toHaveBeenCalledWith(
      'task',
      'upsert',
      task,
      'project-1',
      'user-1',
      undefined,
      'task_text_update',
      undefined,
      'audit-op-task-persist-failed',
    );
    expect(mockRetryQueue.add).not.toHaveBeenCalled();
    const audit = loadDataSafetyAudit('user-1');
    expect(audit.lastWriteExplain).toMatchObject({
      operationId: 'audit-op-task-persist-failed',
      queueResult: { enteredRetryQueue: false },
    });
    expect(audit.replayLog[0]).toMatchObject({
      operationId: 'audit-op-task-persist-failed',
      queue: { enteredRetryQueue: false },
    });
  });

  it('queue-only task replay returns applied without retry/audit/sync publication', async () => {
    const {
      service, createSyncRpcResult, loadDataSafetyAudit, mockRetryQueue,
      mockSyncRpcClient, mockSyncState,
    } = getContext();
    const task = createTask({ id: 'task-replay-applied' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'applied', entityId: task.id, operationId: `operation-${task.id}`,
      raw: { task_id: task.id },
    }));
    const input = createTaskReplayInput(task);

    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({ outcome: 'applied' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledWith(expect.objectContaining({
      operationId: input.actionOperationId,
      abortSignal: input.leaseSignal,
      isCurrent: expect.any(Function),
    }));
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(mockRetryQueue.recordCircuitSuccess).not.toHaveBeenCalled();
    expect(mockSyncState.setSyncError).not.toHaveBeenCalled();
    expect(loadDataSafetyAudit('user-1').replayLog).toEqual([]);
  });

  it('sends a recovered position against its verified predecessor version', async () => {
    const { service, createSyncRpcResult, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'position-recovery', updatedAt: '2026-12-25T18:30:00.000Z' });
    const recoveryBaseUpdatedAt = '2026-12-25T18:29:03.123456+00:00';
    const input = { ...createTaskReplayInput(task), writeIntent: 'task_structure_update' as const, recoveryBaseUpdatedAt };
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'applied', entityId: task.id, operationId: input.actionOperationId, raw: { task_id: task.id },
    }));

    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({ outcome: 'applied' });
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      task: expect.objectContaining({ updatedAt: task.updatedAt }),
      baseUpdatedAt: recoveryBaseUpdatedAt,
      writeIntent: 'task_structure_update',
      operationId: input.actionOperationId,
    }));
  });

  it('retains a recovery operation with an invalid cloud baseline without sending', async () => {
    const { service, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'invalid-position-recovery' });
    const input = { ...createTaskReplayInput(task), writeIntent: 'task_structure_update' as const, recoveryBaseUpdatedAt: 'invalid' };

    await expect(service.pushTaskFromActionQueue(input))
      .resolves.toEqual({ outcome: 'blocked', reason: 'invalid-replay-identity' });
    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
  });

  it('queue-only replay primes sync RPC when feature starts disabled and probe succeeds', async () => {
    const { service, createSyncRpcResult, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-probed' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpcClient.checkProtocol.mockImplementationOnce(async () => {
      mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
      return { minProtocolVersion: 1, deploymentEpoch: 0 };
    });
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'applied',
      entityId: task.id,
      operationId: 'operation-task-replay-probed',
      raw: { task_id: task.id },
    }));
    const input = createTaskReplayInput(task);

    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({ outcome: 'applied' });

    expect(mockSyncRpcClient.checkProtocol).toHaveBeenCalledTimes(1);
    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  it.each([
    [true, 'protocol-probe-deferred'],
    [false, 'protocol-unavailable'],
  ])('preserves the exact task replay when protocol probe temporary failure is %s', async (temporary, reason) => {
    const { service, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-probe-failed' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpcClient.isProtocolProbeTemporarilyUnavailable.mockReturnValue(temporary);
    mockSyncRpcClient.checkProtocol.mockResolvedValueOnce(null);
    const input = createTaskReplayInput(task);

    await expect(service.pushTaskFromActionQueue(input)).resolves.toMatchObject({
      outcome: 'deferred', reason: 'remote-outcome-unknown', diagnostics: { phase: 'protocol', reason },
    });

    expect(mockSyncRpcClient.checkProtocol).toHaveBeenCalledTimes(1);
    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  it('queue-only preflight settles a committed write from the remote snapshot even when capability probe fails', async () => {
    const { service, loadDataSafetyAudit, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-probe-failed-committed' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpcClient.checkProtocol.mockResolvedValueOnce(null);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: createMatchingTaskWriteSnapshot(task), error: null },
    ]);

    await expect(service.pushTaskFromActionQueue(createTaskReplayInput(task)))
      .resolves.toEqual({ outcome: 'applied' });

    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult).toMatchObject({
      status: 'reconciliation-pending',
      reason: 'rpc_response_unavailable',
      raw: null,
      reconciliation: {
        status: 'reconciled',
        originalResponsePresent: false,
        receipt: { present: false },
        reason: 'preflight_remote_row_match',
        proof: {
          ownerMatched: true,
          sessionFenceStable: true,
          leaseCurrent: true,
          tombstoneAbsent: true,
          normalizedRowMatched: true,
        },
      },
    });
  });

  it('queue-only preflight 不把缺字段远端行当作未应用而发包 RPC', async () => {
    const { service, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-preflight-partial-row' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const { content: _omittedContent, ...partialRemoteRow } = createMatchingTaskWriteSnapshot(task);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: partialRemoteRow, error: null },
    ]);

    await expect(service.pushTaskFromActionQueue(createTaskReplayInput(task)))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  it('queue-only preflight session 漂移时保留未提交状态', async () => {
    const { service, loadDataSafetyAudit, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-preflight-session-drift' });
    let sessionCalls = 0;
    mockClient.auth.getSession.mockImplementation(async () => {
      sessionCalls += 1;
      return {
        data: { session: { user: { id: sessionCalls >= 3 ? 'user-2' : 'user-1' } } },
      };
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: createMatchingTaskWriteSnapshot(task), error: null },
    ]);

    await expect(service.pushTaskFromActionQueue(createTaskReplayInput(task)))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(loadDataSafetyAudit('user-1').replayLog).toEqual([]);
  });

  it('queue-only replay reconciles a response-lost commit before any second upsert', async () => {
    const { service, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({
      id: 'task-replay-response-lost',
      updatedAt: '2026-12-15T00:00:00.000Z',
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: null, error: { code: '503', message: 'reconcile unavailable' } },
      { data: createMatchingTaskWriteSnapshot(task), error: null },
    ]);
    mockSyncRpcClient.upsertTask.mockRejectedValueOnce(new Error('socket closed after dispatch'));
    const input = createTaskReplayInput(task);

    await expect(service.pushTaskFromActionQueue(input))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });
    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({ outcome: 'applied' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  it('queue-only replay settles immediately when post-dispatch reconciliation finds the committed write', async () => {
    const { service, loadDataSafetyAudit, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-response-lost-settled' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: createMatchingTaskWriteSnapshot(task), error: null },
    ]);
    mockSyncRpcClient.upsertTask.mockRejectedValueOnce(new Error('response lost after commit'));

    await expect(service.pushTaskFromActionQueue(createTaskReplayInput(task)))
      .resolves.toEqual({ outcome: 'applied' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult).toMatchObject({
      status: 'reconciliation-pending',
      reason: 'rpc_response_unavailable',
      raw: null,
      reconciliation: {
        status: 'reconciled',
        ownerUserId: 'user-1',
        taskId: task.id,
        projectId: 'project-1',
        originalResponsePresent: false,
        receipt: { present: false },
        proof: { tombstoneAbsent: true, normalizedRowMatched: true },
      },
    });
  });

  it('queue-only response-lost unknown keeps ActionQueue when the Supabase client disappears before retry', async () => {
    const {
      service, mockClient, mockRetryQueue, mockSupabaseClient, mockSyncRpcClient,
    } = getContext();
    const task = createTask({ id: 'task-replay-unknown-then-no-client' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: null, error: { code: '503', message: 'reconcile unavailable' } },
    ]);
    mockSyncRpcClient.upsertTask.mockRejectedValueOnce(new Error('response lost after dispatch'));
    const input = createTaskReplayInput(task);

    await expect(service.pushTaskFromActionQueue(input))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });
    mockSupabaseClient.client.mockImplementationOnce(() => {
      throw new Error('Supabase client unavailable');
    });
    await expect(service.pushTaskFromActionQueue(input))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  it('queue-only response-lost unknown keeps ActionQueue when the session owner changes before retry', async () => {
    const { service, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-unknown-then-owner-change' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: null, error: { code: '503', message: 'reconcile unavailable' } },
    ]);
    mockSyncRpcClient.upsertTask.mockRejectedValueOnce(new Error('response lost after dispatch'));
    const input = createTaskReplayInput(task);

    await expect(service.pushTaskFromActionQueue(input))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });
    mockClient.auth.getSession.mockResolvedValueOnce({
      data: { session: { user: { id: 'other-user' } } },
    });
    await expect(service.pushTaskFromActionQueue(input))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  it('queue-only session read failure stays in ActionQueue without blind handoff', async () => {
    const { service, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-session-read-failed' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockClient.auth.getSession.mockRejectedValueOnce(new Error('session unavailable'));

    await expect(service.pushTaskFromActionQueue(createTaskReplayInput(task)))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  it('queue-only reconciliation-pending receipt must reconcile again before handoff', async () => {
    const {
      service, createSyncRpcResult, loadDataSafetyAudit, mockClient, mockRetryQueue, mockSyncRpcClient,
    } = getContext();
    const task = createTask({ id: 'task-replay-reconciliation-pending' });
    const input = createTaskReplayInput(task);
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: null, error: { code: '503', message: 'post-dispatch reconcile unavailable' } },
    ]);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'reconciliation-pending',
      reason: 'operation_in_progress',
      entityId: task.id,
      operationId: input.actionOperationId,
      raw: { task_id: task.id },
    }));

    await expect(service.pushTaskFromActionQueue(input))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult).toMatchObject({
      status: 'reconciliation-pending',
      reason: 'operation_in_progress',
      entityId: task.id,
      operationId: input.actionOperationId,
      raw: { task_id: task.id },
    });
  });

  it('queue-only accepted-shadow receipt settles when post-dispatch reconciliation proves the write', async () => {
    const {
      service, createSyncRpcResult, loadDataSafetyAudit, mockClient, mockRetryQueue, mockSyncRpcClient,
    } = getContext();
    const task = createTask({ id: 'task-replay-accepted-shadow' });
    const input = createTaskReplayInput(task);
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: createMatchingTaskWriteSnapshot(task), error: null },
    ]);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'accepted-shadow',
      entityId: task.id,
      operationId: input.actionOperationId,
      raw: { task_id: task.id },
    }));

    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({ outcome: 'applied' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult).toMatchObject({
      status: 'accepted-shadow',
      entityId: task.id,
      operationId: input.actionOperationId,
      raw: { task_id: task.id },
      reconciliation: {
        status: 'reconciled',
        originalResponsePresent: true,
        receipt: { present: true },
        proof: { tombstoneAbsent: true, normalizedRowMatched: true },
      },
    });
  });

  it('queue-only post-dispatch 缺字段远端行不触发 handoff 或 settlement', async () => {
    const {
      service, createSyncRpcResult, loadDataSafetyAudit, mockClient, mockRetryQueue, mockSyncRpcClient,
    } = getContext();
    const task = createTask({ id: 'task-replay-post-dispatch-partial-row' });
    const input = createTaskReplayInput(task);
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const { content: _omittedContent, ...partialRemoteRow } = createMatchingTaskWriteSnapshot(task);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: partialRemoteRow, error: null },
    ]);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'accepted-shadow',
      entityId: task.id,
      operationId: input.actionOperationId,
      raw: { task_id: task.id },
    }));

    await expect(service.pushTaskFromActionQueue(input))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    const audit = loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult;
    expect(audit).toMatchObject({ status: 'accepted-shadow', raw: { task_id: task.id } });
    expect(audit).not.toHaveProperty('reconciliation');
  });

  it('queue-only post-dispatch session 漂移时不触发 handoff 或 settlement', async () => {
    const {
      service, createSyncRpcResult, loadDataSafetyAudit, mockClient, mockRetryQueue, mockSyncRpcClient,
    } = getContext();
    const task = createTask({ id: 'task-replay-post-dispatch-session-drift' });
    const input = createTaskReplayInput(task);
    let sessionCalls = 0;
    mockClient.auth.getSession.mockImplementation(async () => {
      sessionCalls += 1;
      return {
        data: { session: { user: { id: sessionCalls >= 5 ? 'user-2' : 'user-1' } } },
      };
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      { data: createMatchingTaskWriteSnapshot(task), error: null },
    ]);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'accepted-shadow',
      entityId: task.id,
      operationId: input.actionOperationId,
      raw: { task_id: task.id },
    }));

    await expect(service.pushTaskFromActionQueue(input))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    const audit = loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult;
    expect(audit).toMatchObject({ status: 'accepted-shadow', raw: { task_id: task.id } });
    expect(audit).not.toHaveProperty('reconciliation');
  });
  it('queue-only replay hands off only after authoritative reconciliation authorizes replay with the same operationId', async () => {
    const { service, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-reconcile-replay' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: null },
      {
        data: { ...createMatchingTaskWriteSnapshot(task), title: 'another writer payload' },
        error: null,
      },
    ]);
    mockSyncRpcClient.upsertTask.mockRejectedValueOnce(new Error('socket closed after dispatch'));
    mockRetryQueue.commitTaskReplay.mockResolvedValueOnce({ status: 'committed' });
    const input = createTaskReplayInput(task);

    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({ outcome: 'handoff' });

    expect(mockSyncRpcClient.upsertTask).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.commitTaskReplay).toHaveBeenCalledWith(expect.objectContaining({
      actionId: input.actionId,
      actionOperationId: input.actionOperationId,
      task,
    }));
  });

  it('queue-only replay fails closed when the preflight remote snapshot cannot be read', async () => {
    const { service, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-preflight-unknown' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskActionQueueSnapshotResults(mockClient, [
      { data: null, error: { code: '503', message: 'Service Unavailable' } },
    ]);

    await expect(service.pushTaskFromActionQueue(createTaskReplayInput(task)))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  it.each(
    [
      'connection_id', 'entry_id', 'project_id', 'user_id',
      'focus_session_id', 'routine_task_id', 'routine_completion_id',
    ].flatMap(entityField =>
      (['applied', 'remote-newer'] as const).map(status => [status, entityField] as const)
    )
  )('queue-only %s receipt sourced from non-task field %s cannot settle A', async (status, entityField) => {
    const { service, createSyncRpcResult, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: `task-replay-wrong-${entityField}` });
    const input = createTaskReplayInput(task);
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockRetryQueue.commitTaskReplay.mockResolvedValueOnce({
      status: 'blocked',
      reason: 'retry-identity-mismatch',
    });
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status, entityId: task.id, operationId: input.actionOperationId,
      raw: { [entityField]: task.id },
    }));

    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({
      outcome: 'blocked',
      reason: 'retry-identity-mismatch',
    });
    expect(mockRetryQueue.commitTaskReplay).toHaveBeenCalledOnce();
  });

  it('queue-only remote-newer requires the exact task receipt field', async () => {
    const { service, createSyncRpcResult, loadDataSafetyAudit, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-exact-conflict' });
    const input = createTaskReplayInput(task);
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer', entityId: task.id, operationId: input.actionOperationId,
      raw: { task_id: task.id },
    }));

    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({
      outcome: 'conflict',
      error: expect.objectContaining({ code: 'TASK_REMOTE_NEWER' }),
    });
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(loadDataSafetyAudit('user-1').lastWriteExplain?.rpcResult).toMatchObject({
      status: 'remote-newer',
      entityId: task.id,
      operationId: input.actionOperationId,
      raw: { task_id: task.id },
    });
  });

  it('queue-only RPC operation mismatch retains A without publication', async () => {
    const { service, createSyncRpcResult, mockRetryQueue, mockSyncRpcClient, mockSyncState } = getContext();
    const task = createTask({ id: 'task-replay-operation-mismatch' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'applied', entityId: task.id, operationId: 'different-operation',
      raw: { task_id: task.id },
    }));
    mockRetryQueue.commitTaskReplay.mockResolvedValueOnce({
      status: 'blocked',
      reason: 'retry-identity-mismatch',
    });

    await expect(service.pushTaskFromActionQueue(createTaskReplayInput(task)))
      .resolves.toEqual({ outcome: 'blocked', reason: 'retry-identity-mismatch' });

    expect(mockRetryQueue.commitTaskReplay).toHaveBeenCalledTimes(1);
    expect(mockRetryQueue.recordCircuitSuccess).not.toHaveBeenCalled();
    expect(mockSyncState.setSyncError).not.toHaveBeenCalled();
  });

  it('queue-only remote-newer identity mismatch requires exact durable B', async () => {
    const { service, createSyncRpcResult, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-conflict-mismatch' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'remote-newer', entityId: task.id, operationId: 'different-operation',
      raw: { task_id: task.id },
    }));
    mockRetryQueue.commitTaskReplay.mockResolvedValueOnce({
      status: 'blocked',
      reason: 'retry-identity-mismatch',
    });

    await expect(service.pushTaskFromActionQueue(createTaskReplayInput(task)))
      .resolves.toEqual({ outcome: 'blocked', reason: 'retry-identity-mismatch' });
    expect(mockRetryQueue.commitTaskReplay).toHaveBeenCalledTimes(1);
  });

  it('queue-only identity mismatch acknowledges only an exact durable B handoff', async () => {
    const { service, createSyncRpcResult, mockRetryQueue, mockSyncRpcClient, mockSyncState } = getContext();
    const task = createTask({ id: 'task-replay-mismatch' });
    const input = createTaskReplayInput(task);
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockResolvedValueOnce(createSyncRpcResult({
      status: 'applied', entityId: 'different-task', operationId: input.actionOperationId,
      raw: { task_id: task.id },
    }));
    mockRetryQueue.commitTaskReplay.mockResolvedValueOnce({ status: 'committed' });

    await expect(service.pushTaskFromActionQueue(input)).resolves.toEqual({ outcome: 'handoff' });

    expect(mockRetryQueue.commitTaskReplay).toHaveBeenCalledWith(expect.objectContaining({
      actionId: input.actionId,
      actionOperationId: input.actionOperationId,
      task,
      projectId: input.projectId,
      sourceUserId: input.sourceUserId,
      leaseSignal: input.leaseSignal,
      isFenceCurrent: expect.any(Function),
    }));
    expect(mockSyncState.setSyncError).not.toHaveBeenCalled();
  });

  it('queue-only RPC completion after fence loss is stale and publishes nothing', async () => {
    const { service, createSyncRpcResult, mockRetryQueue, mockSyncRpcClient, mockSyncState } = getContext();
    const task = createTask({ id: 'task-replay-stale' });
    let current = true;
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertTask.mockImplementationOnce(async () => {
      current = false;
      return createSyncRpcResult({ status: 'applied', entityId: task.id });
    });

    await expect(service.pushTaskFromActionQueue({
      ...createTaskReplayInput(task),
      isFenceCurrent: () => current,
    })).resolves.toEqual({ outcome: 'stale' });

    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(mockRetryQueue.recordCircuitSuccess).not.toHaveBeenCalled();
    expect(mockSyncState.setSyncError).not.toHaveBeenCalled();
  });

  it('queue-only remote tombstone becomes a durable task conflict and never upserts', async () => {
    const { service, mockClient, mockRetryQueue, mockSyncRpcClient, mockSyncState } = getContext();
    const task = createTask({
      id: 'task-replay-remote-tombstone',
      content: 'local content must remain inspectable',
      updatedAt: '2026-12-13T10:00:00.000Z',
    });
    const tombstone = {
      task_id: task.id,
      project_id: 'project-1',
      deleted_at: '2026-12-14T02:00:00.123456Z',
      deleted_by: 'user-1',
    };
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskTombstoneReadResult(mockClient, { data: tombstone, error: null });
    const input = createTaskReplayInput(task);

    const result = await service.pushTaskFromActionQueue(input);

    expect(result.outcome).toBe('conflict');
    if (result.outcome !== 'conflict') return;
    const evidence = resolveRemoteVersionConflictEvidence(result.error, ['TASK_REMOTE_TOMBSTONE_NEWER']);
    expect(evidence).toMatchObject({
      code: 'TASK_REMOTE_TOMBSTONE_NEWER',
      reason: 'remote-tombstone',
      operationId: input.actionOperationId,
    });
    expect(evidence?.details).toMatchObject({
      taskId: task.id,
      projectId: 'project-1',
      remoteUpdatedAt: tombstone.deleted_at,
      reason: 'remote-tombstone',
      operationId: input.actionOperationId,
      localUpdatedAt: task.updatedAt,
      localEntity: expect.objectContaining({ id: task.id, content: 'local content must remain inspectable' }),
      remoteEntity: expect.objectContaining({ id: task.id, deletedAt: tombstone.deleted_at }),
      remoteTombstone: tombstone,
    });
    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
    expect(mockSyncState.setSyncError).not.toHaveBeenCalled();
  });

  it('queue-only tombstone read failure fails closed without dispatch or blind handoff', async () => {
    const { service, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-tombstone-read-unknown' });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    setTaskTombstoneReadResult(mockClient, {
      data: null,
      error: { code: '503', message: 'Service Unavailable' },
    });

    await expect(service.pushTaskFromActionQueue(createTaskReplayInput(task)))
      .resolves.toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown' });

    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  it('queue-only tombstone observation after owner fence loss is stale and publishes nothing', async () => {
    const { service, mockClient, mockRetryQueue, mockSyncRpcClient } = getContext();
    const task = createTask({ id: 'task-replay-tombstone-fence-lost' });
    const tombstone = {
      task_id: task.id,
      project_id: 'project-1',
      deleted_at: '2026-12-14T02:00:00.123456Z',
      deleted_by: 'user-1',
    };
    let current = true;
    let resolveRead!: (result: TaskTombstoneReadResult) => void;
    const pendingRead = new Promise<TaskTombstoneReadResult>(resolve => { resolveRead = resolve; });
    mockClient.from.mockImplementationOnce((table: string) => {
      expect(table).toBe('task_tombstones');
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({ maybeSingle: vi.fn(() => pendingRead) })),
        })),
      };
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const pending = service.pushTaskFromActionQueue({
      ...createTaskReplayInput(task),
      isFenceCurrent: () => current,
    });

    current = false;
    resolveRead({ data: tombstone, error: null });

    await expect(pending).resolves.toEqual({ outcome: 'stale' });
    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(mockRetryQueue.commitTaskReplay).not.toHaveBeenCalled();
  });

  describe('task replay remote evidence readback', () => {
    it('reads the exact owner-scoped task row without dispatching a write', async () => {
      const { service, mockClient, mockSyncRpcClient } = getContext();
      const task = createTask({ id: 'task-evidence-read' });
      const row = {
        id: task.id, project_id: 'project-1', title: 'remote title', content: 'remote content',
        updated_at: '2026-12-16T00:03:30.000Z',
      };
      let selectedFields = '';
      mockClient.from.mockImplementationOnce((table: string) => {
        expect(table).toBe('tasks');
        return {
          select: vi.fn((fields: string) => {
            selectedFields = fields;
            return {
              eq: vi.fn(() => ({
                eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: row, error: null })) })),
              })),
            };
          }),
        };
      });

      const result = await service.readTaskReplayRemoteEvidence(task, 'project-1', 'user-1');

      expect(result).toMatchObject({
        status: 'ready',
        evidence: {
          ownerUserId: 'user-1', projectId: 'project-1', taskId: task.id, row,
          readAt: expect.any(String),
        },
      });
      expect(selectedFields).toContain('updated_at');
      expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    });

    it('fails closed when the active session belongs to a different owner', async () => {
      const { service, mockClient } = getContext();
      const task = createTask({ id: 'task-evidence-owner' });
      mockClient.auth.getSession.mockResolvedValueOnce({
        data: { session: { user: { id: 'user-2' } } },
      });

      await expect(service.readTaskReplayRemoteEvidence(task, 'project-1', 'user-1'))
        .resolves.toEqual({ status: 'unavailable', reason: 'owner-mismatch' });
      expect(mockClient.from).not.toHaveBeenCalled();
    });

    it('keeps remote evidence unavailable when the task row read fails', async () => {
      const { service, mockClient } = getContext();
      const task = createTask({ id: 'task-evidence-read-failed' });
      mockClient.from.mockImplementationOnce(() => ({
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({
              data: null, error: { message: 'boom' },
            })) })),
          })),
        })),
      }));

      await expect(service.readTaskReplayRemoteEvidence(task, 'project-1', 'user-1'))
        .resolves.toEqual({ status: 'unavailable', reason: 'read-failed' });
    });
  });

  registerTaskSyncOperationsRpcUpsertCasSpecs(getContext);
}

function createTaskReplayInput(task: Task) {
  return {
    actionId: `action-${task.id}`,
    actionOperationId: `operation-${task.id}`,
    task,
    projectId: 'project-1',
    sourceUserId: 'user-1',
    writeIntent: 'task_full_upsert' as const,
    leaseSignal: new AbortController().signal,
    isFenceCurrent: () => true,
  };
}

type TaskTombstoneReadResult = {
  data: { task_id: string; project_id: string; deleted_at: string; deleted_by: string | null } | null;
  error: unknown;
};

type TaskWriteSnapshotReadResult = {
  data: Record<string, unknown> | null;
  error: unknown;
};

function setTaskActionQueueSnapshotResults(
  mockClient: { from: MockFn },
  results: readonly TaskWriteSnapshotReadResult[],
  tombstoneResult: TaskTombstoneReadResult = { data: null, error: null },
): void {
  let index = 0;
  mockClient.from.mockImplementation((table: string) => {
    if (table === 'task_tombstones') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => tombstoneResult) })),
        })),
      };
    }
    if (table === 'tasks') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => {
                const result = results[Math.min(index, results.length - 1)];
                index++;
                return result ?? { data: null, error: null };
              }),
            })),
          })),
        })),
      };
    }
    throw new Error(`Unexpected table: ${table}`);
  });
}

function createMatchingTaskWriteSnapshot(task: Task): Record<string, unknown> {
  return {
    id: task.id,
    project_id: 'project-1',
    title: task.title,
    content: task.content,
    stage: task.stage,
    parent_id: task.parentId,
    order: task.order,
    rank: task.rank,
    status: task.status,
    x: task.x,
    y: task.y,
    short_id: task.shortId ?? null,
    priority: task.priority ?? null,
    due_date: task.dueDate ?? null,
    expected_minutes: task.expected_minutes ?? null,
    cognitive_load: task.cognitive_load ?? null,
    wait_minutes: task.wait_minutes ?? null,
    tags: task.tags ?? [],
    completed_at: task.completedAt ?? null,
    deleted_at: task.deletedAt || null,
    attachments: task.attachments ?? [],
    parking_meta: task.parkingMeta ?? null,
    attention_meta: task.attentionMeta ?? null,
    updated_at: task.updatedAt,
  };
}

function setTaskTombstoneReadResult(
  mockClient: { from: MockFn },
  result: TaskTombstoneReadResult,
): void {
  mockClient.from.mockImplementationOnce((table: string) => {
    expect(table).toBe('task_tombstones');
    return {
      select: vi.fn(() => ({
        eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => result) })),
      })),
    };
  });
}
