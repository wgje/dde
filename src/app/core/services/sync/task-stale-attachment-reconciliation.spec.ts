import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import type { Task } from '../../../../models';
import type { SyncRpcResult, TaskWriteIntent } from '../../../../services/sync-rpc-client.service';
import { isRetryDeferredError } from '../../../../utils/retry-deferred-error';
// Load the facade first so the existing sync-service module cycle initializes its base class safely.
import './task-sync-operations.service';
import { DataSafetyAuditPersistence } from '../../../../services/data-safety-audit-persistence';
import { DataSafetyWriteAuditService } from '../../../../services/data-safety-write-audit.service';
import type {
  TaskRpcReconciliationProofInput,
  TaskRpcReconciliationProofOutcome,
  TaskStaleReconciliationOutcome,
} from './task-sync-operations-base.service';
import type {
  TaskActionQueueReplayInput,
  TaskActionQueueReplayResult,
  TaskPushRequest,
} from './task-sync-operations.types';
import { TaskSyncPushService } from './task-sync-push.service';
import type { SyncResponseVersionSnapshot } from './sync-response-version-guard';

const PROJECT_ID = 'project-1';
const OWNER_USER_ID = 'owner-1';
const BASELINE_UPDATED_AT = '2026-12-17T16:54:55.960000Z';
const REMOTE_UPDATED_AT = '2026-12-17T16:55:07.906512+00:00';
const REMOTE_ROW_UPDATED_AT = '2026-12-17T16:55:07.906512Z';

interface QueryResult {
  data: unknown;
  error: unknown;
}

interface CapturedQuery {
  table: string;
  selectFields: string[];
  filters: Array<[string, unknown]>;
  maybeSingleCalls: number;
}

interface QueryBuilder {
  select(fields: string): QueryBuilder;
  eq(column: string, value: unknown): QueryBuilder;
  maybeSingle(): Promise<QueryResult>;
}

interface TestSupabaseClient {
  client: SupabaseClient;
  queries: CapturedQuery[];
  getSession: ReturnType<typeof vi.fn>;
}

interface ReconcileInput {
  client?: SupabaseClient | null;
  result: SyncRpcResult;
  task: Task;
  requestTaskSnapshot: Task;
  currentTask: Task | null;
  projectId: string;
  requestVersion: SyncResponseVersionSnapshot;
  sourceUserId?: string;
  ownerUserId?: string;
  writeIntent?: TaskWriteIntent;
  operationId?: string;
  auditRequest?: TaskPushRequest;
  isStillCurrent?: () => boolean;
}

interface UpsertTaskInput {
  operationId: string;
  task: Task;
  projectId: string;
  baseUpdatedAt: string | null;
  writeIntent?: TaskWriteIntent;
  abortSignal?: AbortSignal;
  isCurrent?: () => boolean;
}

interface ServiceHarness {
  logger: {
    debug: (...args: unknown[]) => void;
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  };
  clockSync: {
    recordServerTimestamp: (updatedAt: string, taskId: string) => void;
  };
  taskStore?: {
    getTask: (taskId: string) => Task | null;
    setTask: (task: Task, projectId: string) => void;
  };
  getSupabaseClient: () => SupabaseClient | null;
  dataSafetyWriteAudit: DataSafetyWriteAuditService;
  syncStateService: {
    syncState: () => { lastSyncTime: string | null };
  };
  isStaleTaskPayloadResponse(result: SyncRpcResult): boolean;
  isStaleTaskPayloadRejection(result: SyncRpcResult, writeIntent?: TaskWriteIntent): boolean;
  isUnsupportedAttachmentStaleTaskPayload(
    result: SyncRpcResult,
    writeIntent?: TaskWriteIntent,
  ): boolean;
  proveTaskRpcReconciliation(input: TaskRpcReconciliationProofInput): Promise<TaskRpcReconciliationProofOutcome>;
  reconcileStaleTaskPayloadNoop(input: ReconcileInput): Promise<TaskStaleReconciliationOutcome>;
  handleTaskSyncRpcResult(
    result: SyncRpcResult,
    task: Task,
    projectId: string,
    requestVersion: SyncResponseVersionSnapshot,
    fromRetryQueue: boolean,
    sourceUserId: string | undefined,
    writeIntent: TaskWriteIntent | undefined,
    operationId?: string,
    auditRequest?: TaskPushRequest,
    normalizeAppliedTaskUpdatedAt?: boolean,
    requestTaskSnapshot?: Task,
  ): Promise<boolean>;
  pushTask: (...args: unknown[]) => Promise<boolean>;
  pushTaskFromActionQueue(input: TaskActionQueueReplayInput): Promise<TaskActionQueueReplayResult>;
}

interface QueueReplayHarness extends ServiceHarness {
  supabase: {
    isConfigured: boolean;
    client: () => SupabaseClient;
  };
  syncRpcClient: {
    isFeatureEnabled: () => boolean;
    isClientRejected: () => boolean;
    checkProtocol: () => Promise<unknown>;
    upsertTask: (input: UpsertTaskInput) => Promise<SyncRpcResult>;
  };
  retryQueueService: {
    commitTaskReplay: (input: unknown) => Promise<unknown>;
  };
}

interface ProductionPushHarness extends QueueReplayHarness {
  syncStateService: {
    isSessionExpired: () => boolean;
    syncState: () => { lastSyncTime: string | null };
    advanceLastSyncTimeIfIdle: (time: string) => void;
    setSyncError: (message: string) => void;
  };
  retryQueueService: {
    commitTaskReplay: (input: unknown) => Promise<unknown>;
    checkCircuitBreaker: () => boolean;
    recordCircuitSuccess: () => void;
  };
  throttle: {
    execute: (...args: unknown[]) => Promise<unknown>;
  };
  syncOpHelper: {
    retryWithBackoff: (operation: () => Promise<unknown>) => Promise<unknown>;
  };
  safeAddToRetryQueue: (...args: unknown[]) => Promise<boolean>;
}

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-attachment-stale',
    title: 'Stale attachment task',
    content: 'local old body',
    stage: 1,
    parentId: null,
    order: 2,
    rank: 10000,
    status: 'active',
    x: 12,
    y: 34,
    createdDate: '2026-12-17T16:00:00.000000Z',
    updatedAt: BASELINE_UPDATED_AT,
    displayId: 'T-ATTACH',
    shortId: 'T-ATTACH',
    deletedAt: null,
    priority: 'medium',
    dueDate: null,
    expected_minutes: null,
    cognitive_load: null,
    wait_minutes: null,
    tags: ['sync'],
    completedAt: null,
    attachments: [],
    parkingMeta: null,
    attentionMeta: null,
    ...overrides,
  };
}

function createExpectedTaskWriteRow(task: Task, projectId: string): Record<string, unknown> {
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
  };
}

function createRemoteTaskWriteRow(
  task: Task,
  projectId: string,
  updatedAt: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...createExpectedTaskWriteRow(task, projectId),
    updated_at: updatedAt,
    ...overrides,
  };
}

function createSessionPayload(userId = OWNER_USER_ID, accessToken = 'test-session') {
  return {
    data: {
      session: {
        user: { id: userId },
        access_token: accessToken,
      },
    },
  };
}

function createSupabaseClient(options: {
  sessions?: Array<ReturnType<typeof createSessionPayload>>;
  taskResults?: QueryResult[];
  tombstoneResult?: QueryResult;
} = {}): TestSupabaseClient {
  const sessions = options.sessions ?? [createSessionPayload()];
  const taskResults = options.taskResults ?? [{ data: null, error: null }];
  const tombstoneResult = options.tombstoneResult ?? { data: null, error: null };
  const queries: CapturedQuery[] = [];
  let sessionIndex = 0;
  let taskResultIndex = 0;

  const getSession = vi.fn(async () => {
    const payload = sessions[Math.min(sessionIndex, sessions.length - 1)];
    sessionIndex += 1;
    return structuredClone(payload);
  });

  const from = vi.fn((table: string): QueryBuilder => {
    const captured: CapturedQuery = {
      table,
      selectFields: [],
      filters: [],
      maybeSingleCalls: 0,
    };
    queries.push(captured);

    const builder: QueryBuilder = {
      select(fields) {
        captured.selectFields.push(fields);
        return builder;
      },
      eq(column, value) {
        captured.filters.push([column, value]);
        return builder;
      },
      async maybeSingle() {
        captured.maybeSingleCalls += 1;
        if (table === 'task_tombstones') {
          return structuredClone(tombstoneResult);
        }
        const result = taskResults[Math.min(taskResultIndex, taskResults.length - 1)]
          ?? { data: null, error: null };
        taskResultIndex += 1;
        return structuredClone(result);
      },
    };
    return builder;
  });

  return {
    client: {
      auth: { getSession },
      from,
    } as unknown as SupabaseClient,
    queries,
    getSession,
  };
}

function createServiceHarness() {
  const service = Object.create(TaskSyncPushService.prototype) as ServiceHarness;
  const dataSafetyWriteAudit = new DataSafetyWriteAuditService();
  const syncStateService = {
    syncState: vi.fn(() => ({ lastSyncTime: null })),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  const clockSync = {
    recordServerTimestamp: vi.fn(),
  };
  const getTask = vi.fn((): Task | null => null);
  const setTask = vi.fn((_task: Task, _projectId: string) => undefined);
  const getSupabaseClient = vi.fn((): SupabaseClient | null => null);

  service.logger = logger;
  service.clockSync = clockSync;
  service.taskStore = { getTask, setTask };
  service.getSupabaseClient = getSupabaseClient;
  service.dataSafetyWriteAudit = dataSafetyWriteAudit;
  service.syncStateService = syncStateService;

  return {
    service,
    logger,
    clockSync,
    getTask,
    setTask,
    getSupabaseClient,
    dataSafetyWriteAudit,
  };
}

describe('task reconciliation diagnostics at the authoritative proof boundary', () => {
  it('does not turn an exact stale no-op receipt into a conflict when fresh proof is incomplete', async () => {
    const task = createTask(); const operationId = 'exact-unknown-operation';
    const remote = createSupabaseClient({ taskResults: [
      { data: null, error: null },
      { data: { id: task.id, project_id: PROJECT_ID, updated_at: REMOTE_ROW_UPDATED_AT }, error: null },
    ] });
    const harness = configureProductionPushHarness({ client: remote.client,
      rpcResult: createStaleRejection(task, { operationId }), ownerUserId: OWNER_USER_ID, currentTask: task });
    const outcome = await harness.service.pushTaskFromActionQueue({ actionId: 'exact-unknown-action',
      actionOperationId: operationId, task, projectId: PROJECT_ID, sourceUserId: OWNER_USER_ID,
      writeIntent: 'task_attachment_update', leaseSignal: new AbortController().signal, isFenceCurrent: () => true });
    expect(outcome).toMatchObject({ outcome: 'deferred', reason: 'remote-outcome-unknown',
      diagnostics: { reason: 'remote-row-incomplete', receipt: 'exact' } });
    expect(harness.upsertTask).toHaveBeenCalledOnce();
    expect(harness.commitTaskReplay).not.toHaveBeenCalled();
    expect(harness.setTask).not.toHaveBeenCalled();
  });

  function input(client: SupabaseClient): TaskRpcReconciliationProofInput {
    return { client, task: createTask(), projectId: PROJECT_ID, ownerUserId: OWNER_USER_ID,
      operationId: 'diagnostic-operation', originalResponsePresent: false, receiptPresent: false,
      reason: 'preflight_remote_row_match', baselineUpdatedAt: BASELINE_UPDATED_AT };
  }

  it('preserves a session mismatch without reading or writing remote task data', async () => {
    const { service } = createServiceHarness();
    const remote = createSupabaseClient({ sessions: [createSessionPayload('other-owner')] });
    expect(await service.proveTaskRpcReconciliation(input(remote.client))).toMatchObject({
      status: 'unknown', diagnostics: { version: 1, phase: 'session', reason: 'session-mismatch' },
    });
    expect(remote.queries).toEqual([]);
  });

  it.each([
    ['wrong remote identity', { id: 'foreign-task' }, 'remote-identity-mismatch'],
    ['missing remote field', { content: undefined }, 'remote-row-incomplete'],
    ['invalid remote timestamp', { updated_at: 'not-a-timestamp' }, 'timestamp-unproven'],
  ])('retains the exact reason for %s without pretending success', async (_label, patch, reason) => {
    const { service } = createServiceHarness();
    const remote = createSupabaseClient({ taskResults: [{
      data: createRemoteTaskWriteRow(createTask(), PROJECT_ID, REMOTE_ROW_UPDATED_AT, patch), error: null,
    }] });
    expect(await service.proveTaskRpcReconciliation(input(remote.client))).toMatchObject({
      status: 'unknown', diagnostics: { version: 1, reason },
    });
  });

  it('identifies a failed remote read without persisting raw error text or customer data', async () => {
    const { service } = createServiceHarness();
    const remote = createSupabaseClient({ taskResults: [{ data: null, error: { message: 'private-customer-body' } }] });
    const result = await service.proveTaskRpcReconciliation(input(remote.client));
    expect(result).toMatchObject({ status: 'unknown', diagnostics: { phase: 'remote-row', reason: 'proof-read-failed' } });
    expect(JSON.stringify(result)).not.toContain('private-customer-body');
  });
});

function configureProductionPushHarness(options: {
  client: SupabaseClient;
  rpcResult: SyncRpcResult;
  ownerUserId: string;
  currentTask: Task;
}) {
  const base = createServiceHarness();
  const service = base.service as unknown as ProductionPushHarness;
  const upsertTask = vi.fn(async (_input: UpsertTaskInput) => options.rpcResult);
  const safeAddToRetryQueue = vi.fn(async (..._args: unknown[]) => true);
  const commitTaskReplay = vi.fn(async (_input: unknown) => undefined);
  const checkCircuitBreaker = vi.fn(() => true);
  const recordCircuitSuccess = vi.fn();
  const getSession = options.client.auth.getSession;

  service.supabase = {
    isConfigured: true,
    client: vi.fn(() => options.client),
  };
  service.getSupabaseClient = vi.fn(() => options.client);
  service.syncRpcClient = {
    isFeatureEnabled: vi.fn(() => true),
    isClientRejected: vi.fn(() => false),
    checkProtocol: vi.fn(async () => null),
    upsertTask,
  };
  service.syncStateService = {
    isSessionExpired: vi.fn(() => false),
    syncState: vi.fn(() => ({ lastSyncTime: null })),
    advanceLastSyncTimeIfIdle: vi.fn(),
    setSyncError: vi.fn(),
  };
  service.retryQueueService = {
    commitTaskReplay,
    checkCircuitBreaker,
    recordCircuitSuccess,
  };
  service.throttle = {
    execute: vi.fn(async (_key: unknown, operation: unknown) => {
      if (typeof operation !== 'function') {
        throw new Error('Expected throttled operation');
      }
      return await (operation as (signal: AbortSignal) => Promise<unknown>)(
        new AbortController().signal,
      );
    }),
  };
  service.syncOpHelper = {
    retryWithBackoff: vi.fn(async (operation: () => Promise<unknown>) => await operation()),
  };
  service.safeAddToRetryQueue = safeAddToRetryQueue;
  base.getTask.mockReturnValue(options.currentTask);

  return {
    ...base,
    service,
    upsertTask,
    safeAddToRetryQueue,
    commitTaskReplay,
    checkCircuitBreaker,
    recordCircuitSuccess,
    getSession,
  };
}

function installAuditStorageFailure(flag: { fail: boolean }): void {
  const originalSetItem = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
    if (flag.fail && key.startsWith('nanoflow.data-safety-audit.')) {
      throw new DOMException('quota exhausted', 'QuotaExceededError');
    }
    originalSetItem(key, value);
  });
}

function expectFullAttachmentComparison(
  rpc: unknown,
  task: Task,
  remoteRow: Record<string, unknown>,
  options: {
    mode?: 'intent-write-fields' | 'full-write-row';
    ignoredDifferingFields?: string[];
  } = {},
): void {
  expect(rpc).toMatchObject({
    reconciliation: {
      fieldCoverage: {
        mode: options.mode ?? 'intent-write-fields',
        complete: true,
      },
      comparison: {
        localRow: createExpectedTaskWriteRow(task, PROJECT_ID),
        remoteRow,
        differingFields: [],
        ignoredDifferingFields: options.ignoredDifferingFields ?? ['content'],
      },
    },
  });
}

function createStaleRejection(
  task: Task,
  overrides: Partial<SyncRpcResult> = {},
): SyncRpcResult {
  return {
    status: 'remote-newer',
    decision: 'rejected',
    reason: 'stale_task_payload',
    changedFields: ['content'],
    remoteUpdatedAt: REMOTE_UPDATED_AT,
    entityId: task.id,
    operationId: `operation-${task.id}`,
    raw: { task_id: task.id, project_id: PROJECT_ID },
    ...overrides,
  } as SyncRpcResult;
}

function createAuditRequest(
  task: Task,
  result: SyncRpcResult,
  operationId: string,
): TaskPushRequest {
  return {
    task,
    projectId: PROJECT_ID,
    skipTombstoneCheck: true,
    fromRetryQueue: false,
    sourceUserId: OWNER_USER_ID,
    dataSafetyOwnerUserId: OWNER_USER_ID,
    treatTombstoneAsPermanent: false,
    writeIntent: 'task_attachment_update',
    operationId,
    dataSafetyRpcAudit: {
      operationId,
      result: structuredClone(result),
      localTimestamp: Date.parse(task.updatedAt ?? ''),
      updatedAtBaseline: task.updatedAt ?? null,
      beforeVersion: task.updatedAt ?? null,
      enteredRetryQueue: false,
      retryCount: 0,
      lastSyncTimeBefore: null,
    },
  };
}

function createReconcileInput(
  task: Task,
  client: SupabaseClient,
  result: SyncRpcResult,
  overrides: Partial<ReconcileInput> = {},
): ReconcileInput {
  return {
    client,
    result,
    task,
    requestTaskSnapshot: structuredClone(task),
    currentTask: structuredClone(task),
    projectId: PROJECT_ID,
    requestVersion: {
      updatedAt: task.updatedAt ?? null,
      deletedAt: task.deletedAt ?? null,
    },
    sourceUserId: OWNER_USER_ID,
    ownerUserId: OWNER_USER_ID,
    writeIntent: 'task_attachment_update',
    operationId: result.operationId ?? `operation-${task.id}`,
    ...overrides,
  };
}

describe('stale task attachment reconciliation proof', () => {
  it('accepts known non-empty changedFields only for attachment intent and keeps other intents empty-only', () => {
    const { service } = createServiceHarness();
    const task = createTask();

    expect(service.isStaleTaskPayloadRejection(
      createStaleRejection(task, { changedFields: ['content'] }),
      'task_attachment_update',
    )).toBe(true);
    expect(service.isStaleTaskPayloadRejection(
      createStaleRejection(task, { changedFields: ['content', 'title', 'attachments'] }),
      'task_attachment_update',
    )).toBe(true);
    expect(service.isStaleTaskPayloadRejection(
      createStaleRejection(task, { changedFields: [] }),
      'task_text_update',
    )).toBe(true);
    expect(service.isStaleTaskPayloadRejection(
      createStaleRejection(task, { changedFields: ['content'] }),
      'task_text_update',
    )).toBe(false);
    expect(service.isStaleTaskPayloadRejection(
      createStaleRejection(task, { changedFields: ['content'] }),
      'task_full_upsert',
    )).toBe(false);
    const unknownFieldRejection = createStaleRejection(task, {
      changedFields: ['content', 'unknown_column'],
    });
    const missingFieldsRejection = createStaleRejection(task, { changedFields: undefined });
    expect(service.isStaleTaskPayloadRejection(
      unknownFieldRejection,
      'task_attachment_update',
    )).toBe(false);
    expect(service.isStaleTaskPayloadResponse(unknownFieldRejection)).toBe(true);
    expect(service.isUnsupportedAttachmentStaleTaskPayload(
      unknownFieldRejection,
      'task_attachment_update',
    )).toBe(true);
    expect(service.isUnsupportedAttachmentStaleTaskPayload(
      unknownFieldRejection,
      'task_text_update',
    )).toBe(false);
    expect(service.isStaleTaskPayloadRejection(
      missingFieldsRejection,
      'task_attachment_update',
    )).toBe(false);
    expect(service.isStaleTaskPayloadResponse(missingFieldsRejection)).toBe(true);
    expect(service.isUnsupportedAttachmentStaleTaskPayload(
      missingFieldsRejection,
      'task_attachment_update',
    )).toBe(true);
    expect(service.isStaleTaskPayloadRejection(
      createStaleRejection(task, { changedFields: ['content', 42 as unknown as string] }),
      'task_attachment_update',
    )).toBe(false);
    expect(service.isStaleTaskPayloadRejection(
      createStaleRejection(task, { status: 'applied' }),
      'task_attachment_update',
    )).toBe(false);
  });

  it('proves old-body/new-body attachment fulfillment while preserving full-row evidence', async () => {
    const task = createTask({ content: 'local old body' });
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const { client, queries, getSession } = createSupabaseClient({
      taskResults: [{ data: remoteRow, error: null }],
    });
    const { service } = createServiceHarness();

    const proof = await service.proveTaskRpcReconciliation({
      client,
      task,
      projectId: PROJECT_ID,
      ownerUserId: OWNER_USER_ID,
      operationId: 'operation-proof-attachment',
      originalResponsePresent: true,
      receiptPresent: true,
      reason: 'stale_task_payload_remote_row_match',
      responseUpdatedAt: REMOTE_UPDATED_AT,
      baselineUpdatedAt: BASELINE_UPDATED_AT,
      requireStrictlyNewerThanBaseline: true,
      writeIntent: 'task_attachment_update',
    });

    expect(proof.status).toBe('proven');
    if (proof.status !== 'proven') {
      throw new Error('Expected attachment reconciliation proof to succeed');
    }
    const comparison = proof.evidence.comparison;
    expect(comparison).toMatchObject({
      localRow: {
        ...createExpectedTaskWriteRow(task, PROJECT_ID),
        content: 'local old body',
        attachments: [],
      },
      remoteRow: {
        ...remoteRow,
        content: 'remote newer body',
        attachments: [],
      },
      differingFields: [],
      ignoredDifferingFields: ['content'],
    });
    expect(proof.evidence.fieldCoverage).toEqual({
      mode: 'intent-write-fields',
      complete: true,
      fields: ['attachments', 'deleted_at', 'id', 'project_id', 'updated_at'],
    });
    expect(proof.evidence.proof).toMatchObject({
      ownerMatched: true,
      sessionFenceStable: true,
      leaseCurrent: true,
      tombstoneAbsent: true,
      normalizedRowMatched: true,
      remoteTimestampMatched: true,
    });
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(queries.find(query => query.table === 'task_tombstones')?.filters)
      .toEqual([['task_id', task.id]]);
    const taskQuery = queries.find(query => query.table === 'tasks');
    expect(taskQuery?.filters).toEqual([
      ['id', task.id],
      ['project_id', PROJECT_ID],
    ]);
    expect(taskQuery?.selectFields[0]).toContain('content');
  });

  it('reconciles ignored full-row drift without normalizing the stale request timestamp', async () => {
    const task = createTask({ content: 'local old body' });
    const currentTask = structuredClone(task);
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const rpcResult = createStaleRejection(task, {
      changedFields: ['content'],
    });
    const originalRpcResult = structuredClone(rpcResult);
    const operationId = rpcResult.operationId!;
    const auditRequest = createAuditRequest(task, rpcResult, operationId);
    const { client } = createSupabaseClient({
      taskResults: [{ data: remoteRow, error: null }],
    });
    const { service, clockSync, getTask, setTask } = createServiceHarness();
    getTask.mockReturnValue(currentTask);

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      task,
      client,
      rpcResult,
      { currentTask, auditRequest },
    ));

    expect(outcome).toEqual({ status: 'reconciled' });
    expect(clockSync.recordServerTimestamp).toHaveBeenCalledOnce();
    expect(clockSync.recordServerTimestamp).toHaveBeenCalledWith(REMOTE_UPDATED_AT, task.id);
    expect(setTask).not.toHaveBeenCalled();
    expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(currentTask.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(rpcResult).toEqual(originalRpcResult);
    expect(auditRequest.dataSafetyRpcAudit?.result).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: ['content'],
      raw: { task_id: task.id, project_id: PROJECT_ID },
      reconciliation: {
        status: 'reconciled',
        ownerUserId: OWNER_USER_ID,
        taskId: task.id,
        projectId: PROJECT_ID,
        operationId,
        fieldCoverage: {
          mode: 'intent-write-fields',
          complete: true,
        },
        comparison: {
          localRow: { content: 'local old body', attachments: [] },
          remoteRow: { content: 'remote newer body', attachments: [] },
          differingFields: [],
          ignoredDifferingFields: ['content'],
        },
      },
    });
  });

  it('preserves a newer concurrent local body while reconciling the stale request', async () => {
    const attemptedTask = createTask({ content: 'attempted old body' });
    const concurrentTask = createTask({
      content: 'newer local body',
      updatedAt: '2026-12-17T16:56:00.000000Z',
    });
    const remoteRow = createRemoteTaskWriteRow(attemptedTask, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const rpcResult = createStaleRejection(attemptedTask, {
      changedFields: ['content'],
    });
    const auditRequest = createAuditRequest(attemptedTask, rpcResult, rpcResult.operationId!);
    const { client } = createSupabaseClient({
      taskResults: [{ data: remoteRow, error: null }],
    });
    const { service, clockSync, getTask, setTask } = createServiceHarness();
    getTask.mockReturnValue(concurrentTask);

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      attemptedTask,
      client,
      rpcResult,
      {
        task: concurrentTask,
        requestTaskSnapshot: attemptedTask,
        currentTask: concurrentTask,
        requestVersion: {
          updatedAt: BASELINE_UPDATED_AT,
          deletedAt: null,
        },
        auditRequest,
      },
    ));

    expect(outcome).toEqual({ status: 'reconciled' });
    expect(clockSync.recordServerTimestamp).toHaveBeenCalledWith(REMOTE_UPDATED_AT, concurrentTask.id);
    expect(setTask).not.toHaveBeenCalled();
    expect(concurrentTask.content).toBe('newer local body');
    expect(concurrentTask.updatedAt).toBe('2026-12-17T16:56:00.000000Z');
    expect(auditRequest.dataSafetyRpcAudit?.result).toMatchObject({
      reconciliation: {
        comparison: {
          localRow: { content: 'attempted old body' },
          remoteRow: { content: 'remote newer body' },
          ignoredDifferingFields: ['content'],
        },
      },
    });
  });

  it('returns conflict with full fresh evidence when attachments differ', async () => {
    const task = createTask({ content: 'local old body', attachments: [] });
    const remoteAttachment: NonNullable<Task['attachments']>[number] = {
      id: 'attachment-remote-1',
      type: 'file',
      name: 'proof.txt',
      url: 'https://example.test/proof.txt',
      createdAt: '2026-12-17T16:55:00.000000Z',
    };
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
      attachments: [remoteAttachment],
    });
    const rpcResult = createStaleRejection(task, {
      changedFields: ['content'],
    });
    const auditRequest = createAuditRequest(task, rpcResult, rpcResult.operationId!);
    const { client } = createSupabaseClient({
      taskResults: [{ data: remoteRow, error: null }],
    });
    const { service, clockSync, setTask } = createServiceHarness();

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      task,
      client,
      rpcResult,
      { auditRequest },
    ));

    expect(outcome.status).toBe('conflict');
    if (outcome.status !== 'conflict') {
      throw new Error('Expected differing attachments to conflict');
    }
    expect(outcome.evidence.comparison).toMatchObject({
      localRow: {
        ...createExpectedTaskWriteRow(task, PROJECT_ID),
        content: 'local old body',
        attachments: [],
      },
      remoteRow: {
        ...remoteRow,
        content: 'remote newer body',
        attachments: [remoteAttachment],
      },
      differingFields: ['attachments'],
      ignoredDifferingFields: ['content'],
    });
    expect(outcome.evidence.fieldCoverage.mode).toBe('intent-write-fields');
    expect(clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(setTask).not.toHaveBeenCalled();
    expect(auditRequest.dataSafetyRpcAudit?.result).toMatchObject({
      reconciliation: {
        status: 'conflict',
        comparison: {
          differingFields: ['attachments'],
          ignoredDifferingFields: ['content'],
        },
      },
    });
  });

  it('keeps full-row mismatch semantics for non-attachment intents', async () => {
    const task = createTask({ content: 'local old body' });
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const rpcResult = createStaleRejection(task, {
      changedFields: [],
    });
    const { client } = createSupabaseClient({
      taskResults: [{ data: remoteRow, error: null }],
    });
    const { service, clockSync, setTask } = createServiceHarness();

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      task,
      client,
      rpcResult,
      { writeIntent: 'task_text_update' },
    ));

    expect(outcome.status).toBe('conflict');
    if (outcome.status !== 'conflict') {
      throw new Error('Expected non-attachment body drift to conflict');
    }
    expect(outcome.evidence.comparison).toMatchObject({
      localRow: createExpectedTaskWriteRow(task, PROJECT_ID),
      remoteRow,
      differingFields: ['content'],
      ignoredDifferingFields: [],
    });
    expect(outcome.evidence.fieldCoverage.mode).toBe('full-write-row');
    expect(clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(setTask).not.toHaveBeenCalled();
  });
});

describe('queue-only stale attachment replay reconciliation', () => {
  it('reconciles post-dispatch attachment changedFields without fallback dispatch or snapshot timestamp mutation', async () => {
    const ownerUserId = 'owner-queue-attachment';
    const operationId = 'operation-queue-attachment-stale';
    const task = createTask({
      content: 'local old body',
      attachments: [],
    });
    const currentTask = structuredClone(task);
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const rpcResult = createStaleRejection(task, {
      changedFields: ['content'],
      remoteUpdatedAt: REMOTE_UPDATED_AT,
      entityId: task.id,
      operationId,
      raw: { task_id: task.id, project_id: PROJECT_ID },
    });
    const { client } = createSupabaseClient({
      sessions: [createSessionPayload(ownerUserId, 'queue-session')],
      taskResults: [
        { data: remoteRow, error: null },
        { data: remoteRow, error: null },
      ],
    });
    const { service: baseService, clockSync, getTask, setTask } = createServiceHarness();
    const service = baseService as unknown as QueueReplayHarness;
    const upsertTask = vi.fn(async (_input: UpsertTaskInput) => rpcResult);
    const checkProtocol = vi.fn(async () => null);
    const commitTaskReplay = vi.fn(async () => undefined);
    const fallbackPushTask = vi.fn(async (..._args: unknown[]) => true);
    service.supabase = {
      isConfigured: true,
      client: vi.fn(() => client),
    };
    service.syncRpcClient = {
      isFeatureEnabled: vi.fn(() => true),
      isClientRejected: vi.fn(() => false),
      checkProtocol,
      upsertTask,
    };
    service.syncStateService = {
      syncState: vi.fn(() => ({ lastSyncTime: null })),
    };
    service.retryQueueService = { commitTaskReplay };
    service.dataSafetyWriteAudit = new DataSafetyWriteAuditService();
    service.pushTask = fallbackPushTask;
    getTask.mockReturnValue(currentTask);

    const replayInput: TaskActionQueueReplayInput = {
      actionId: 'action-queue-attachment-stale',
      actionOperationId: operationId,
      task,
      projectId: PROJECT_ID,
      sourceUserId: ownerUserId,
      writeIntent: 'task_attachment_update',
      leaseSignal: new AbortController().signal,
      isFenceCurrent: () => true,
    };

    const outcome = await service.pushTaskFromActionQueue(replayInput);

    expect(outcome).toEqual({ outcome: 'applied' });
    expect(upsertTask).toHaveBeenCalledOnce();
    expect(upsertTask).toHaveBeenCalledWith(expect.objectContaining({
      operationId,
      projectId: PROJECT_ID,
      baseUpdatedAt: BASELINE_UPDATED_AT,
      writeIntent: 'task_attachment_update',
      task: expect.objectContaining({
        content: 'local old body',
        attachments: [],
        updatedAt: BASELINE_UPDATED_AT,
      }),
    }));
    expect(checkProtocol).not.toHaveBeenCalled();
    expect(fallbackPushTask).not.toHaveBeenCalled();
    expect(commitTaskReplay).not.toHaveBeenCalled();
    expect(setTask).not.toHaveBeenCalled();
    expect(clockSync.recordServerTimestamp).toHaveBeenCalledOnce();
    expect(clockSync.recordServerTimestamp).toHaveBeenCalledWith(REMOTE_UPDATED_AT, task.id);
    expect(upsertTask.mock.calls[0]?.[0]?.task.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(upsertTask.mock.calls[0]?.[0]?.task.content).toBe('local old body');
    expect(currentTask.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(currentTask.content).toBe('local old body');

    const exported = new DataSafetyAuditPersistence().loadForExport(ownerUserId);
    expect(exported.replayLog).toHaveLength(1);
    expect(exported.lastWriteExplain?.rpcResult).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: ['content'],
      remoteUpdatedAt: REMOTE_UPDATED_AT,
      raw: { task_id: task.id, project_id: PROJECT_ID },
      reconciliation: {
        status: 'reconciled',
        reason: 'stale_task_payload_remote_row_match',
        ownerUserId,
        taskId: task.id,
        projectId: PROJECT_ID,
        operationId,
        remoteUpdatedAt: REMOTE_UPDATED_AT,
        originalResponsePresent: true,
        receipt: { present: true },
        proof: {
          ownerMatched: true,
          sessionFenceStable: true,
          leaseCurrent: true,
          tombstoneAbsent: true,
          normalizedRowMatched: true,
          remoteTimestampMatched: true,
        },
        fieldCoverage: {
          mode: 'intent-write-fields',
          complete: true,
          fields: ['attachments', 'deleted_at', 'id', 'project_id', 'updated_at'],
        },
        comparison: {
          localRow: createExpectedTaskWriteRow(task, PROJECT_ID),
          remoteRow,
          differingFields: [],
          ignoredDifferingFields: ['content'],
        },
      },
    });
    expect(exported.lastWriteExplain?.rpcResult?.reconciliation).toMatchObject({
      comparison: {
        localRow: createExpectedTaskWriteRow(task, PROJECT_ID),
        remoteRow,
      },
    });
    expect(exported.replayLog[0]?.rpc).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: ['content'],
      remoteUpdatedAt: REMOTE_UPDATED_AT,
      raw: { task_id: task.id, project_id: PROJECT_ID },
      reconciliation: {
        status: 'reconciled',
        fieldCoverage: { mode: 'intent-write-fields', complete: true },
        comparison: {
          localRow: createExpectedTaskWriteRow(task, PROJECT_ID),
          remoteRow,
          differingFields: [],
          ignoredDifferingFields: ['content'],
        },
      },
    });
  });

  it('defers ActionQueue reconciliation until its full proof audit is durable and exports both attempts', async () => {
    const ownerUserId = 'owner-queue-audit-durable';
    const operationId = 'operation-queue-audit-durable';
    const task = createTask({
      id: 'task-queue-audit-durable',
      content: 'local old body',
      attachments: [],
    });
    const currentTask = structuredClone(task);
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const rpcResult = createStaleRejection(task, {
      changedFields: ['content'],
      operationId,
      raw: { task_id: task.id, project_id: PROJECT_ID },
    });
    const { client } = createSupabaseClient({
      sessions: [createSessionPayload(ownerUserId, 'durable-queue-session')],
      taskResults: [
        { data: remoteRow, error: null },
        { data: remoteRow, error: null },
      ],
    });
    const harness = configureProductionPushHarness({
      client,
      rpcResult,
      ownerUserId,
      currentTask,
    });
    const fallbackPushTask = vi.fn(async (..._args: unknown[]) => true);
    harness.service.pushTask = fallbackPushTask;
    const failure = { fail: true };
    installAuditStorageFailure(failure);
    const replayInput: TaskActionQueueReplayInput = {
      actionId: 'action-queue-audit-durable',
      actionOperationId: operationId,
      task,
      projectId: PROJECT_ID,
      sourceUserId: ownerUserId,
      writeIntent: 'task_attachment_update',
      leaseSignal: new AbortController().signal,
      isFenceCurrent: () => true,
    };

    await expect(harness.service.pushTaskFromActionQueue(replayInput))
      .rejects.toSatisfy(isRetryDeferredError);
    expect(harness.upsertTask).toHaveBeenCalledOnce();
    expect(fallbackPushTask).not.toHaveBeenCalled();
    expect(harness.commitTaskReplay).not.toHaveBeenCalled();
    expect(harness.setTask).not.toHaveBeenCalled();
    expect(harness.clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(task.content).toBe('local old body');
    expect(currentTask.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(currentTask.content).toBe('local old body');

    const failedExport = new DataSafetyAuditPersistence().loadForExport(ownerUserId);
    expect(failedExport.replayLog).toHaveLength(1);
    expect(failedExport.lastWriteExplain?.rpcResult).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: ['content'],
      remoteUpdatedAt: REMOTE_UPDATED_AT,
      raw: { task_id: task.id, project_id: PROJECT_ID },
      reconciliation: {
        status: 'reconciled',
        originalResponsePresent: true,
        receipt: { present: true },
      },
    });
    expectFullAttachmentComparison(failedExport.lastWriteExplain?.rpcResult, task, remoteRow);

    failure.fail = false;
    await expect(harness.service.pushTaskFromActionQueue(replayInput))
      .resolves.toEqual({ outcome: 'applied' });
    expect(harness.upsertTask).toHaveBeenCalledTimes(2);
    expect(harness.setTask).not.toHaveBeenCalled();
    expect(harness.clockSync.recordServerTimestamp).toHaveBeenCalledOnce();
    expect(harness.clockSync.recordServerTimestamp).toHaveBeenCalledWith(REMOTE_UPDATED_AT, task.id);
    expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(currentTask.content).toBe('local old body');

    const durableExport = new DataSafetyAuditPersistence().loadForExport(ownerUserId);
    expect(durableExport.replayLog).toHaveLength(2);
    expectFullAttachmentComparison(durableExport.replayLog[0]?.rpc, task, remoteRow);
    expectFullAttachmentComparison(durableExport.replayLog[1]?.rpc, task, remoteRow);
    expect(durableExport.lastWriteExplain?.rpcResult).toMatchObject({
      status: 'remote-newer',
      reconciliation: { status: 'reconciled' },
    });
  });

  it('reuses a durable preflight proof without dispatching RPC after an audit storage failure', async () => {
    const ownerUserId = 'owner-preflight-audit-durable';
    const operationId = 'operation-preflight-audit-durable';
    const task = createTask({
      id: 'task-preflight-audit-durable',
      content: 'matching remote body',
      attachments: [],
    });
    const currentTask = structuredClone(task);
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT);
    const rpcResult = createStaleRejection(task, {
      operationId,
      raw: { task_id: task.id, project_id: PROJECT_ID },
    });
    const { client, queries } = createSupabaseClient({
      sessions: [createSessionPayload(ownerUserId, 'durable-preflight-session')],
      taskResults: [
        { data: remoteRow, error: null },
        { data: remoteRow, error: null },
      ],
    });
    const harness = configureProductionPushHarness({
      client,
      rpcResult,
      ownerUserId,
      currentTask,
    });
    const fallbackPushTask = vi.fn(async (..._args: unknown[]) => true);
    harness.service.pushTask = fallbackPushTask;
    const failure = { fail: true };
    installAuditStorageFailure(failure);
    const replayInput: TaskActionQueueReplayInput = {
      actionId: 'action-preflight-audit-durable',
      actionOperationId: operationId,
      task,
      projectId: PROJECT_ID,
      sourceUserId: ownerUserId,
      writeIntent: 'task_attachment_update',
      leaseSignal: new AbortController().signal,
      isFenceCurrent: () => true,
    };

    await expect(harness.service.pushTaskFromActionQueue(replayInput))
      .rejects.toSatisfy(isRetryDeferredError);
    expect(harness.upsertTask).not.toHaveBeenCalled();
    expect(fallbackPushTask).not.toHaveBeenCalled();
    expect(harness.commitTaskReplay).not.toHaveBeenCalled();
    expect(harness.setTask).not.toHaveBeenCalled();
    expect(harness.clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(currentTask.updatedAt).toBe(BASELINE_UPDATED_AT);

    const failedExport = new DataSafetyAuditPersistence().loadForExport(ownerUserId);
    expect(failedExport.replayLog).toHaveLength(1);
    expect(failedExport.lastWriteExplain?.rpcResult).toMatchObject({
      status: 'reconciliation-pending',
      reason: 'rpc_response_unavailable',
      raw: null,
      reconciliation: {
        status: 'reconciled',
        reason: 'preflight_remote_row_match',
        originalResponsePresent: false,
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
    expectFullAttachmentComparison(failedExport.lastWriteExplain?.rpcResult, task, remoteRow, {
      mode: 'full-write-row',
      ignoredDifferingFields: [],
    });

    failure.fail = false;
    await expect(harness.service.pushTaskFromActionQueue(replayInput))
      .resolves.toEqual({ outcome: 'applied' });
    expect(harness.upsertTask).not.toHaveBeenCalled();
    expect(queries.filter(query => query.table === 'tasks')).toHaveLength(2);
    expect(harness.setTask).not.toHaveBeenCalled();
    expect(harness.clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);

    const durableExport = new DataSafetyAuditPersistence().loadForExport(ownerUserId);
    expect(durableExport.replayLog).toHaveLength(2);
    expectFullAttachmentComparison(durableExport.replayLog[0]?.rpc, task, remoteRow, {
      mode: 'full-write-row',
      ignoredDifferingFields: [],
    });
    expectFullAttachmentComparison(durableExport.replayLog[1]?.rpc, task, remoteRow, {
      mode: 'full-write-row',
      ignoredDifferingFields: [],
    });
    expect(durableExport.replayLog[0]?.rpc).toMatchObject({
      status: 'reconciliation-pending',
      reason: 'rpc_response_unavailable',
    });
    expect(durableExport.replayLog[1]?.rpc).toMatchObject({
      status: 'reconciliation-pending',
      reason: 'rpc_response_unavailable',
    });
  });

  it('defers unsupported attachment changedFields in ActionQueue without a post-dispatch fresh read', async () => {
    const ownerUserId = 'owner-queue-unsupported-fields';
    const operationId = 'operation-queue-unsupported-fields';
    const task = createTask({
      id: 'task-queue-unsupported-fields',
      content: 'local old body',
    });
    const currentTask = structuredClone(task);
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const rpcResult = createStaleRejection(task, {
      changedFields: ['content', 'unknown_column'],
      operationId,
      raw: { task_id: task.id, project_id: PROJECT_ID },
    });
    const { client, queries } = createSupabaseClient({
      sessions: [createSessionPayload(ownerUserId, 'unsupported-queue-session')],
      taskResults: [{ data: remoteRow, error: null }],
    });
    const harness = configureProductionPushHarness({
      client,
      rpcResult,
      ownerUserId,
      currentTask,
    });
    const fallbackPushTask = vi.fn(async (..._args: unknown[]) => true);
    harness.service.pushTask = fallbackPushTask;
    const replayInput: TaskActionQueueReplayInput = {
      actionId: 'action-queue-unsupported-fields',
      actionOperationId: operationId,
      task,
      projectId: PROJECT_ID,
      sourceUserId: ownerUserId,
      writeIntent: 'task_attachment_update',
      leaseSignal: new AbortController().signal,
      isFenceCurrent: () => true,
    };

    await expect(harness.service.pushTaskFromActionQueue(replayInput))
      .resolves.toEqual({ outcome: 'deferred', reason: 'remote-outcome-unknown', diagnostics: { version: 1, phase: 'comparison', reason: 'unsupported-fields', receipt: 'exact' } });
    expect(harness.upsertTask).toHaveBeenCalledOnce();
    expect(fallbackPushTask).not.toHaveBeenCalled();
    expect(harness.commitTaskReplay).not.toHaveBeenCalled();
    expect(harness.setTask).not.toHaveBeenCalled();
    expect(harness.clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(queries.filter(query => query.table === 'tasks')).toHaveLength(1);
    expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);

    const exported = new DataSafetyAuditPersistence().loadForExport(ownerUserId);
    expect(exported.replayLog).toHaveLength(1);
    const rpc = exported.lastWriteExplain?.rpcResult;
    expect(rpc).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: ['content', 'unknown_column'],
      raw: { task_id: task.id, project_id: PROJECT_ID },
    });
    expect(rpc).not.toHaveProperty('reconciliation');
  });
});

describe('durable task push reconciliation audit', () => {
  it('defers pushTask until durable audit persistence succeeds and preserves the original rejection for retry', async () => {
    const ownerUserId = 'owner-direct-audit-durable';
    const operationId = 'operation-direct-audit-durable';
    const task = createTask({
      id: 'task-direct-audit-durable',
      content: 'local old body',
      attachments: [],
    });
    const currentTask = structuredClone(task);
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const rpcResult = createStaleRejection(task, {
      changedFields: ['content'],
      operationId,
      raw: { task_id: task.id, project_id: PROJECT_ID },
    });
    const { client } = createSupabaseClient({
      sessions: [createSessionPayload(ownerUserId, 'durable-direct-session')],
      taskResults: [
        { data: remoteRow, error: null },
        { data: remoteRow, error: null },
      ],
    });
    const harness = configureProductionPushHarness({
      client,
      rpcResult,
      ownerUserId,
      currentTask,
    });
    const failure = { fail: true };
    installAuditStorageFailure(failure);

    await expect(harness.service.pushTask(
      task,
      PROJECT_ID,
      true,
      true,
      ownerUserId,
      false,
      'task_attachment_update',
      operationId,
    )).rejects.toSatisfy(isRetryDeferredError);
    expect(harness.upsertTask).toHaveBeenCalledOnce();
    expect(harness.safeAddToRetryQueue).not.toHaveBeenCalled();
    expect(harness.setTask).not.toHaveBeenCalled();
    expect(harness.clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(task.content).toBe('local old body');
    expect(currentTask.updatedAt).toBe(BASELINE_UPDATED_AT);

    const failedExport = new DataSafetyAuditPersistence().loadForExport(ownerUserId);
    expect(failedExport.replayLog).toHaveLength(1);
    expect(failedExport.lastWriteExplain?.rpcResult).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      changedFields: ['content'],
      remoteUpdatedAt: REMOTE_UPDATED_AT,
      raw: { task_id: task.id, project_id: PROJECT_ID },
      reconciliation: {
        status: 'reconciled',
        originalResponsePresent: true,
        receipt: { present: true },
      },
    });
    expectFullAttachmentComparison(failedExport.lastWriteExplain?.rpcResult, task, remoteRow);

    failure.fail = false;
    await expect(harness.service.pushTask(
      task,
      PROJECT_ID,
      true,
      true,
      ownerUserId,
      false,
      'task_attachment_update',
      operationId,
    )).resolves.toBe(true);
    expect(harness.upsertTask).toHaveBeenCalledTimes(2);
    expect(harness.setTask).not.toHaveBeenCalled();
    expect(harness.clockSync.recordServerTimestamp).toHaveBeenCalledOnce();
    expect(harness.clockSync.recordServerTimestamp).toHaveBeenCalledWith(REMOTE_UPDATED_AT, task.id);
    expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);
    expect(currentTask.content).toBe('local old body');

    const durableExport = new DataSafetyAuditPersistence().loadForExport(ownerUserId);
    expect(durableExport.replayLog).toHaveLength(2);
    expectFullAttachmentComparison(durableExport.replayLog[0]?.rpc, task, remoteRow);
    expectFullAttachmentComparison(durableExport.replayLog[1]?.rpc, task, remoteRow);
  });

  it.each([
    ['unknown schema field', ['content', 'unknown_column']],
    ['missing changedFields', undefined],
  ])('defers direct attachment stale rejection with %s without fresh reads', async (
    name,
    changedFields,
  ) => {
    const ownerUserId = `owner-direct-unsupported-${name.replace(/\W+/g, '-')}`;
    const operationId = `operation-direct-unsupported-${name.replace(/\W+/g, '-')}`;
    const task = createTask({
      id: `task-direct-unsupported-${name.replace(/\W+/g, '-')}`,
      content: 'local old body',
    });
    const currentTask = structuredClone(task);
    const rpcResult = createStaleRejection(task, {
      changedFields: changedFields as string[] | undefined,
      operationId,
      raw: { task_id: task.id, project_id: PROJECT_ID },
    });
    const { client, queries, getSession } = createSupabaseClient({
      sessions: [createSessionPayload(ownerUserId, 'unsupported-direct-session')],
    });
    const harness = configureProductionPushHarness({
      client,
      rpcResult,
      ownerUserId,
      currentTask,
    });

    await expect(harness.service.pushTask(
      task,
      PROJECT_ID,
      true,
      true,
      ownerUserId,
      false,
      'task_attachment_update',
      operationId,
    )).rejects.toSatisfy(isRetryDeferredError);
    expect(harness.upsertTask).toHaveBeenCalledOnce();
    expect(harness.safeAddToRetryQueue).not.toHaveBeenCalled();
    expect(harness.setTask).not.toHaveBeenCalled();
    expect(harness.clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(queries).toHaveLength(0);
    expect(getSession).toHaveBeenCalledOnce();
    expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);

    const exported = new DataSafetyAuditPersistence().loadForExport(ownerUserId);
    expect(exported.replayLog).toHaveLength(1);
    const rpc = exported.lastWriteExplain?.rpcResult;
    expect(rpc).toMatchObject({
      status: 'remote-newer',
      decision: 'rejected',
      reason: 'stale_task_payload',
      raw: { task_id: task.id, project_id: PROJECT_ID },
    });
    expect(rpc).not.toHaveProperty('reconciliation');
  });
});

describe('stale task attachment reconciliation fail-closed cases', () => {
  it('retains retry state when changedFields contains an unknown field', async () => {
    const task = createTask();
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const rpcResult = createStaleRejection(task, {
      changedFields: ['content', 'unknown_column'],
    });
    const { client } = createSupabaseClient({
      taskResults: [{ data: remoteRow, error: null }],
    });
    const { service, clockSync, setTask } = createServiceHarness();

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      task,
      client,
      rpcResult,
    ));

    expect(outcome).toEqual({ status: 'unknown', diagnostics: { version: 1, phase: 'input', reason: 'invalid-input' } });
    expect(clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(setTask).not.toHaveBeenCalled();
  });

  it('fails closed when project identity differs in the fresh remote row', async () => {
    const task = createTask();
    const remoteRow = createRemoteTaskWriteRow(task, 'project-other', REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const { client } = createSupabaseClient({
      taskResults: [{ data: remoteRow, error: null }],
    });
    const { service, clockSync, setTask } = createServiceHarness();

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      task,
      client,
      createStaleRejection(task),
    ));

    expect(outcome).toEqual({ status: 'unknown', diagnostics: { version: 1, phase: 'remote-row', reason: 'remote-identity-mismatch', receipt: 'exact' } });
    expect(clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(setTask).not.toHaveBeenCalled();
  });

  it('fails closed when the session fence changes during the fresh read', async () => {
    const task = createTask();
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT, {
      content: 'remote newer body',
    });
    const { client } = createSupabaseClient({
      sessions: [
        createSessionPayload(OWNER_USER_ID, 'session-a'),
        createSessionPayload(OWNER_USER_ID, 'session-b'),
      ],
      taskResults: [{ data: remoteRow, error: null }],
    });
    const { service, clockSync, setTask } = createServiceHarness();

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      task,
      client,
      createStaleRejection(task),
    ));

    expect(outcome).toEqual({ status: 'unknown', diagnostics: { version: 1, phase: 'session', reason: 'session-changed', receipt: 'exact' } });
    expect(clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(setTask).not.toHaveBeenCalled();
  });

  it('fails closed when the lease is no longer current', async () => {
    const task = createTask();
    const { client, queries } = createSupabaseClient({
      taskResults: [{ data: createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT), error: null }],
    });
    const { service, clockSync, setTask } = createServiceHarness();

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      task,
      client,
      createStaleRejection(task),
      { isStillCurrent: () => false },
    ));

    expect(outcome).toEqual({ status: 'unknown', diagnostics: { version: 1, phase: 'input', reason: 'lease-stale' } });
    expect(queries).toHaveLength(0);
    expect(clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(setTask).not.toHaveBeenCalled();
  });

  it('fails closed with the fresh tombstone when a tombstone exists', async () => {
    const task = createTask();
    const tombstone = {
      task_id: task.id,
      project_id: PROJECT_ID,
      deleted_at: REMOTE_ROW_UPDATED_AT,
      deleted_by: OWNER_USER_ID,
    };
    const { client } = createSupabaseClient({
      tombstoneResult: { data: tombstone, error: null },
      taskResults: [{ data: createRemoteTaskWriteRow(task, PROJECT_ID, REMOTE_ROW_UPDATED_AT), error: null }],
    });
    const { service, clockSync, setTask } = createServiceHarness();

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      task,
      client,
      createStaleRejection(task),
    ));

    expect(outcome).toEqual({ status: 'tombstoned', tombstone });
    expect(clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(setTask).not.toHaveBeenCalled();
  });

  it.each([
    [
      'response/read timestamp mismatch',
      REMOTE_UPDATED_AT,
      '2026-12-17T16:55:07.906513+00:00',
    ],
    [
      'remote row not strictly newer than baseline',
      BASELINE_UPDATED_AT,
      REMOTE_UPDATED_AT,
    ],
  ])('fails closed on %s', async (
    _name,
    rowUpdatedAt,
    responseUpdatedAt,
  ) => {
    const task = createTask();
    const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, rowUpdatedAt, {
      content: 'remote newer body',
    });
    const { client } = createSupabaseClient({
      taskResults: [{ data: remoteRow, error: null }],
    });
    const { service, clockSync, setTask } = createServiceHarness();

    const outcome = await service.reconcileStaleTaskPayloadNoop(createReconcileInput(
      task,
      client,
      createStaleRejection(task, { remoteUpdatedAt: responseUpdatedAt }),
    ));

    expect(outcome).toEqual({ status: 'unknown', diagnostics: { version: 1, phase: 'comparison', reason: 'timestamp-unproven', receipt: 'exact' } });
    expect(clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(setTask).not.toHaveBeenCalled();
  });

  it('turns an inconclusive eligible attachment rejection into retry-deferred in the handler', async () => {
    const task = createTask();
    const result = createStaleRejection(task, {
      changedFields: ['content'],
    });
    const requestVersion: SyncResponseVersionSnapshot = {
      updatedAt: task.updatedAt ?? null,
      deletedAt: task.deletedAt ?? null,
    };
    const { service } = createServiceHarness();
    const operationId = result.operationId ?? `operation-${task.id}`;
    const diagnostics = { version: 1 as const, phase: 'remote-row' as const, reason: 'proof-read-failed' as const };
    const reconcile = vi.fn(async () => ({ status: 'unknown' as const, diagnostics }));
    service.reconcileStaleTaskPayloadNoop = reconcile;
    const auditRequest = createAuditRequest(task, result, operationId);

    await expect(service.handleTaskSyncRpcResult(
      result,
      task,
      PROJECT_ID,
      requestVersion,
      false,
      OWNER_USER_ID,
      'task_attachment_update',
      operationId,
      auditRequest,
      false,
      task,
    )).rejects.toMatchObject({ name: 'RetryDeferredError', details: { diagnostics } });
    expect(auditRequest.dataSafetyRpcAudit?.result).toMatchObject({
      raw: result.raw, reason: 'stale_task_payload', reconciliation: { status: 'pending', diagnostics },
    });
    expect(reconcile).toHaveBeenCalledOnce();
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({
      result,
      task,
      requestTaskSnapshot: task,
      projectId: PROJECT_ID,
      writeIntent: 'task_attachment_update',
      operationId,
    }));
  });
});

it('reconciles an already matching structural replay from a fresh full row without claiming a remote write', async () => {
  const ownerUserId = 'owner-older-structure';
  const task = { ...createTask(), x: 120, y: 240 };
  const olderRemoteTime = '2026-12-17T16:54:40.000000Z';
  const remoteRow = createRemoteTaskWriteRow(task, PROJECT_ID, olderRemoteTime);
  const { client } = createSupabaseClient({
    sessions: [createSessionPayload(ownerUserId)],
    taskResults: [{ data: remoteRow, error: null }],
  });
  const harness = configureProductionPushHarness({
    client, rpcResult: createStaleRejection(task), ownerUserId, currentTask: task,
  });
  const actionOperationId = 'operation-older-structure';
  await expect(harness.service.pushTaskFromActionQueue({
    actionId: 'action-older-structure', actionOperationId, task, projectId: PROJECT_ID,
    sourceUserId: ownerUserId, writeIntent: 'task_structure_update',
    leaseSignal: new AbortController().signal, isFenceCurrent: () => true,
  })).resolves.toEqual({ outcome: 'converged' });

  expect(harness.upsertTask).not.toHaveBeenCalled();
  expect(harness.setTask).not.toHaveBeenCalled();
  expect(new DataSafetyAuditPersistence().loadForExport(ownerUserId).lastWriteExplain?.rpcResult)
    .toMatchObject({
      raw: null,
      reconciliation: {
        status: 'reconciled', reason: 'preflight_matching_structural_state',
        operationId: actionOperationId, remoteUpdatedAt: olderRemoteTime,
        receipt: { present: false },
        fieldCoverage: { mode: 'full-write-row', complete: true },
        proof: { normalizedRowMatched: true, remoteVersionCoversBaseline: false },
      },
    });
});

it('keeps a late task RPC receipt inspectable without applying it to the cancelled view', async () => {
  const controller = new AbortController();
  const task = createTask();
  const ownerUserId = 'owner-cancelled-task-push';
  const operationId = 'operation-cancelled-task-push';
  const { client } = createSupabaseClient({ sessions: [createSessionPayload(ownerUserId)] });
  const rpcResult: SyncRpcResult = { status: 'applied', serverUpdatedAt: REMOTE_UPDATED_AT, raw: null };
  const harness = configureProductionPushHarness({ client, rpcResult, ownerUserId, currentTask: task });
  harness.service.throttle.execute = async (_key, run) =>
    (run as (signal: AbortSignal) => Promise<unknown>)(controller.signal);
  harness.upsertTask.mockImplementationOnce(async () => {
    controller.abort();
    return rpcResult;
  });

  const outcome = await harness.service.pushTask(
    task, PROJECT_ID, true, true, ownerUserId, false, 'task_structure_update', operationId,
  ).catch(() => false);

  expect(outcome).toBe(false);
  expect(harness.clockSync.recordServerTimestamp).not.toHaveBeenCalled();
  expect(harness.setTask).not.toHaveBeenCalled();
  expect(task.updatedAt).toBe(BASELINE_UPDATED_AT);
  expect(new DataSafetyAuditPersistence().loadForExport(ownerUserId).lastWriteExplain?.rpcResult)
    .toMatchObject({ status: 'applied', serverUpdatedAt: REMOTE_UPDATED_AT });
});

describe('structural replay after an uncertain dispatch', () => {
  function setup(postDispatchResponse: 'missing' | 'invalid') {
    const ownerUserId = 'owner-older-structure-post-dispatch';
    const actionOperationId = 'operation-older-structure-post-dispatch';
    const task = { ...createTask(), x: 120, y: 240 };
    const olderRemoteTime = '2026-12-17T16:54:40.000000Z';
    const { client } = createSupabaseClient({
      sessions: [createSessionPayload(ownerUserId)],
      taskResults: [
        { data: createRemoteTaskWriteRow(task, PROJECT_ID, olderRemoteTime, { x: 50 }), error: null },
        { data: createRemoteTaskWriteRow(task, PROJECT_ID, olderRemoteTime), error: null },
      ],
    });
    const harness = configureProductionPushHarness({
      client,
      rpcResult: { status: 'applied', operationId: 'unrelated-operation', raw: null },
      ownerUserId,
      currentTask: task,
    });
    if (postDispatchResponse === 'missing') {
      harness.upsertTask.mockRejectedValueOnce(new Error('network timeout'));
    }
    return {
      harness,
      ownerUserId,
      olderRemoteTime,
      replay: () => harness.service.pushTaskFromActionQueue({
        actionId: 'action-older-structure-post-dispatch', actionOperationId,
        task, projectId: PROJECT_ID, sourceUserId: ownerUserId,
        writeIntent: 'task_structure_update',
        leaseSignal: new AbortController().signal, isFenceCurrent: () => true,
      }),
    };
  }

  it('records full state convergence after losing the response without claiming the write', async () => {
    const { harness, ownerUserId, olderRemoteTime, replay } = setup('missing');

    await expect(replay()).resolves.toEqual({ outcome: 'converged' });
    expect(harness.upsertTask).toHaveBeenCalledOnce();
    expect(harness.commitTaskReplay).not.toHaveBeenCalled();
    expect(harness.setTask).not.toHaveBeenCalled();
    expect(harness.clockSync.recordServerTimestamp).not.toHaveBeenCalled();
    expect(new DataSafetyAuditPersistence().loadForExport(ownerUserId).lastWriteExplain?.rpcResult)
      .toMatchObject({
        raw: null,
        reconciliation: {
          status: 'reconciled', reason: 'post_dispatch_matching_structural_state',
          originalResponsePresent: false, remoteUpdatedAt: olderRemoteTime,
          receipt: { present: false },
          fieldCoverage: { mode: 'full-write-row', complete: true },
          proof: { normalizedRowMatched: true, remoteVersionCoversBaseline: false },
        },
      });
  });

  it('preserves an invalid receipt diagnosis and defers if the remote timestamp is older', async () => {
    const { harness, replay } = setup('invalid');

    await expect(replay()).resolves.toMatchObject({
      outcome: 'deferred',
      diagnostics: { version: 1, phase: 'comparison', reason: 'timestamp-unproven', receipt: 'invalid' },
    });
    expect(harness.upsertTask).toHaveBeenCalledOnce();
    expect(harness.commitTaskReplay).not.toHaveBeenCalled();
    expect(harness.setTask).not.toHaveBeenCalled();
  });
});
