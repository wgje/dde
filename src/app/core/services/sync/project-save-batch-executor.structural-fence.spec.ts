import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';

import type { Connection, Project, Task } from '../../../../models';
import type { ProjectSaveWritePlan } from '../../../../services/action-queue.types';
import { CircuitBreakerService } from '../../../../services/circuit-breaker.service';
import { ConflictStorageService } from '../../../../services/conflict-storage.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import type { BatchSyncCallbacks, ProjectSaveBatchContext, ProjectSaveState } from './batch-sync.types';
import { ProjectSaveBatchExecutorService } from './project-save-batch-executor.service';
import { ProjectSaveConnectionBatchService } from './project-save-connection-batch.service';
import { ProjectSaveEntityStateService } from './project-save-entity-state.service';
import { ProjectSaveTaskBatchService } from './project-save-task-batch.service';
import { buildProjectSavePreparation } from './project-save-plan';
import type { StructuralFenceFootprint } from '../../../../services/project-save-structural-fence';
import { RetryQueueService } from './retry-queue.service';
import { SyncStateService } from './sync-state.service';
import { PermanentFailureError } from '../../../../utils/permanent-failure-error';

const PROJECT_ID = 'project-1';
const ROOT_TASK = '11111111-1111-4111-8111-111111111111';
const CHILD_TASK = '22222222-2222-4222-8222-222222222222';
const UNRELATED_TASK = '33333333-3333-4333-8333-333333333333';
const MANIFEST_CONNECTION = '44444444-4444-4444-8444-444444444444';
const UNRELATED_CONNECTION = '55555555-5555-4555-8555-555555555555';

function createTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    content: '',
    stage: 1,
    parentId: null,
    order: 0,
    rank: 500,
    status: 'active',
    x: 0,
    y: 0,
    createdDate: '2026-12-12T00:00:00.000Z',
    displayId: '1',
    ...overrides,
  } as Task;
}

function createConnection(id: string, overrides: Partial<Connection> = {}): Connection {
  return {
    id,
    source: ROOT_TASK,
    target: CHILD_TASK,
    projectId: PROJECT_ID,
    createdDate: '2026-12-12T00:00:00.000Z',
    ...overrides,
  } as Connection;
}

function createState(): ProjectSaveState {
  return {
    failedTaskIds: [],
    failedConnectionIds: [],
    retryEnqueued: [],
    projectPushed: false,
    taskPurgeSucceeded: true,
  };
}

const fence: StructuralFenceFootprint = {
  taskIds: new Set([ROOT_TASK, CHILD_TASK]),
  connectionIds: new Set([MANIFEST_CONNECTION]),
};

function createEmptyFence(): StructuralFenceFootprint {
  return { taskIds: new Set(), connectionIds: new Set() };
}

describe('project save batch executor structural fence', () => {
  const project: Project = {
    id: PROJECT_ID,
    name: 'Project 1',
    description: '',
    createdDate: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    version: 1,
    tasks: [
      createTask(ROOT_TASK),
      createTask(CHILD_TASK, { parentId: ROOT_TASK }),
      createTask(UNRELATED_TASK),
    ],
    connections: [
      createConnection(MANIFEST_CONNECTION, { deletedAt: '2026-12-12T00:01:00.000Z' }),
      createConnection(UNRELATED_CONNECTION, { deletedAt: '2026-12-12T00:01:00.000Z' }),
    ],
  };
  const writePlan: ProjectSaveWritePlan = {
    taskUpsertIds: [ROOT_TASK, CHILD_TASK, UNRELATED_TASK],
    taskDeleteIds: [ROOT_TASK],
    connectionUpsertIds: [MANIFEST_CONNECTION],
    connectionDeleteIds: [MANIFEST_CONNECTION],
    taskWriteIntents: {
      [ROOT_TASK]: 'task_full_upsert',
      [CHILD_TASK]: 'task_full_upsert',
      [UNRELATED_TASK]: 'task_full_upsert',
    },
  };

  function createInjector(): {
    injector: Injector;
    syncState: {
      setSyncing: ReturnType<typeof vi.fn>;
      setSyncError: ReturnType<typeof vi.fn>;
      clearPendingRecoverableSyncError: ReturnType<typeof vi.fn>;
      clearBackgroundSyncNotice: ReturnType<typeof vi.fn>;
      advanceLastSyncTimeIfIdle: ReturnType<typeof vi.fn>;
      setBackgroundSyncNotice: ReturnType<typeof vi.fn>;
    };
    entityState: {
      getBatchChangeRevision: ReturnType<typeof vi.fn>;
      reconcileSuppressedTasks: ReturnType<typeof vi.fn>;
      reconcileSuppressedConnections: ReturnType<typeof vi.fn>;
      isTaskSuppressedUntilFreshEdit: ReturnType<typeof vi.fn>;
      isConnectionSuppressedUntilFreshEdit: ReturnType<typeof vi.fn>;
      clearTaskChangeAfterSuccessfulPush: ReturnType<typeof vi.fn>;
      clearConnectionChangeAfterSuccessfulPush: ReturnType<typeof vi.fn>;
      getTerminalTaskIds: ReturnType<typeof vi.fn>;
      getTerminalConnectionIds: ReturnType<typeof vi.fn>;
    };
    taskBatch: { pushProjectTasks: ReturnType<typeof vi.fn> };
    connectionBatch: {
      pushDeletedConnections: ReturnType<typeof vi.fn>;
      pushActiveConnections: ReturnType<typeof vi.fn>;
    };
  } {
    const syncState = {
      setSyncing: vi.fn(),
      setSyncError: vi.fn(),
      clearPendingRecoverableSyncError: vi.fn(),
      clearBackgroundSyncNotice: vi.fn(),
      advanceLastSyncTimeIfIdle: vi.fn(),
      setBackgroundSyncNotice: vi.fn(),
    };
    const entityState = {
      getBatchChangeRevision: vi.fn(() => 1),
      reconcileSuppressedTasks: vi.fn(() => []),
      reconcileSuppressedConnections: vi.fn(() => []),
      isTaskSuppressedUntilFreshEdit: vi.fn(() => false),
      isConnectionSuppressedUntilFreshEdit: vi.fn(() => false),
      clearTaskChangeAfterSuccessfulPush: vi.fn(),
      clearConnectionChangeAfterSuccessfulPush: vi.fn(),
      getTerminalTaskIds: vi.fn(() => new Set<string>()),
      getTerminalConnectionIds: vi.fn(() => new Set<string>()),
    };
    const taskBatch = { pushProjectTasks: vi.fn(async () => new Set<string>()) };
    const connectionBatch = {
      pushDeletedConnections: vi.fn(async () => undefined),
      pushActiveConnections: vi.fn(async () => undefined),
    };
    const injector = Injector.create({
      providers: [
        { provide: ProjectSaveBatchExecutorService, useClass: ProjectSaveBatchExecutorService },
        {
          provide: LoggerService,
          useValue: { category: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
        },
        { provide: SentryLazyLoaderService, useValue: { captureException: vi.fn() } },
        { provide: CircuitBreakerService, useValue: { updateLastKnownTaskCount: vi.fn() } },
        { provide: RetryQueueService, useValue: { removeByEntityForOwner: vi.fn() } },
        { provide: SyncStateService, useValue: syncState },
        { provide: ProjectSaveEntityStateService, useValue: entityState },
        { provide: ProjectSaveTaskBatchService, useValue: taskBatch },
        { provide: ProjectSaveConnectionBatchService, useValue: connectionBatch },
      ],
    });
    return { injector, syncState, entityState, taskBatch, connectionBatch };
  }

  function createContext(
    injector: Injector,
    state: ProjectSaveState,
    structuralFence: StructuralFenceFootprint = fence,
  ): {
    context: ProjectSaveBatchContext;
    callbacks: BatchSyncCallbacks;
  } {
    const changes = {
      tasksToCreate: [],
      tasksToUpdate: [ROOT_TASK, CHILD_TASK, UNRELATED_TASK].map(id => ({ id })),
      taskIdsToDelete: [ROOT_TASK],
      taskDeleteBaseUpdatedAtMap: {},
      connectionsToCreate: [],
      connectionsToUpdate: [],
      connectionsToDelete: [],
      taskUpdateFieldsById: {},
    };
    const preparation = buildProjectSavePreparation({
      project,
      changes,
      pendingTaskIdsToDelete: [ROOT_TASK, UNRELATED_TASK],
      writePlan,
      structuralFence,
    });
    const callbacks = {
      pushProject: vi.fn(async () => ({ success: true })),
      pushTask: vi.fn(async () => ({ success: true })),
      pushTaskPosition: vi.fn(async () => true),
      pushConnection: vi.fn(async () => ({ success: true })),
      getTombstoneIds: vi.fn(async () => new Set<string>()),
      getConnectionTombstoneIds: vi.fn(async () => new Set<string>()),
      purgeTasksFromCloud: vi.fn(async () => ({ success: true, deletedTaskIds: [] })),
      topologicalSortTasks: vi.fn((tasks: Task[]) => tasks),
      addToRetryQueue: vi.fn(async () => true),
      addToRetryQueueDurably: vi.fn(async () => true),
      confirmRetryQueuePersistence: vi.fn(async () => true),
    } as unknown as BatchSyncCallbacks;
    const context = {
      callbacks,
      client: {} as ProjectSaveBatchContext['client'],
      project,
      userId: 'user-1',
      operationId: '00000000-0000-4000-8000-0000000000a1',
      writePlan,
      changes,
      pendingTaskIdsToDelete: [ROOT_TASK, UNRELATED_TASK],
      structuralFence: {
        taskIds: new Set(structuralFence.taskIds),
        connectionIds: new Set(structuralFence.connectionIds),
      },
      state,
      retryTracker: {
        recordRetryMarker: vi.fn(),
        recordDurableRetryMarker: vi.fn(),
        enqueueProjectRetry: vi.fn(async () => false),
        confirmAccumulatedRetryMarkers: vi.fn(async () => undefined),
      },
      isSessionCurrent: () => true,
      batchChangeRevision: 1,
      preparation,
      projectSnapshot: preparation.snapshot,
    } as unknown as ProjectSaveBatchContext;
    return { context, callbacks };
  }

  it('scopes the metadata conflict error to the current project before conflict publication', async () => {
    const { injector, syncState } = createInjector();
    const executor = runInInjectionContext(injector, () => injector.get(ProjectSaveBatchExecutorService));
    const { context, callbacks } = createContext(injector, createState());
    callbacks.pushProject = vi.fn(async () => ({
      success: false,
      conflict: true,
      remoteData: { ...project, version: 2 },
    }));

    const result = await executor.runProjectSaveBatch(context);

    expect(result.conflict).toBe(true);
    expect(syncState.setSyncError).toHaveBeenCalledWith(
      '检测到版本冲突',
      { conflictProjectId: PROJECT_ID },
    );
  });

  it('scopes a fully resolved terminal-conflict error to the current project', async () => {
    const { injector, syncState, entityState } = createInjector();
    const executor = runInInjectionContext(injector, () => injector.get(ProjectSaveBatchExecutorService));
    const state = createState();
    state.failedTaskIds.push(UNRELATED_TASK);
    entityState.getTerminalTaskIds.mockReturnValue(new Set([UNRELATED_TASK]));
    const { context } = createContext(injector, state, createEmptyFence());

    const result = await executor.runProjectSaveBatch(context);

    expect(result.hasTerminalConflicts).toBe(true);
    expect(syncState.setSyncError).toHaveBeenCalledWith(
      '检测到版本冲突，请刷新后重试',
      { conflictProjectId: PROJECT_ID },
    );
  });

  it('scopes a partial terminal-conflict error to the current project', async () => {
    const { injector, syncState, entityState } = createInjector();
    const executor = runInInjectionContext(injector, () => injector.get(ProjectSaveBatchExecutorService));
    const state = createState();
    state.failedTaskIds.push(UNRELATED_TASK);
    entityState.getTerminalTaskIds.mockReturnValue(new Set([UNRELATED_TASK]));
    const { context } = createContext(injector, state);

    const result = await executor.runProjectSaveBatch(context);

    expect(result.hasTerminalConflicts).toBe(true);
    expect(syncState.setSyncError).toHaveBeenCalledWith(
      '部分同步失败，且存在版本冲突，请刷新后重试',
      { conflictProjectId: PROJECT_ID },
    );
  });

  it('never hands fenced member tasks or manifest connections to the mirror RPCs and reports a partial handoff', async () => {
    const { injector, taskBatch } = createInjector();
    const executor = runInInjectionContext(injector, () => injector.get(ProjectSaveBatchExecutorService));
    const { context, callbacks } = createContext(injector, createState());

    const result = await executor.runProjectSaveBatch(context);

    expect(callbacks.pushProject).toHaveBeenCalledTimes(1);
    expect(vi.mocked(callbacks.pushProject).mock.calls[0][3]).toEqual([UNRELATED_TASK]);
    expect(taskBatch.pushProjectTasks).toHaveBeenCalledTimes(1);
    expect(vi.mocked(taskBatch.pushProjectTasks).mock.calls[0][1].map((task: Task) => task.id)).toEqual([UNRELATED_TASK]);
    expect(callbacks.purgeTasksFromCloud).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.partialRetryHandoff).toBe(true);
    expect(result.failureReason).toBe('blocked by pending structural operation');
    expect(result.failedTaskIds?.sort()).toEqual([ROOT_TASK, CHILD_TASK].sort());
    expect(result.failedConnectionIds).toEqual([MANIFEST_CONNECTION]);
    expect(result.projectPushed).toBe(true);
  });

  it('processes unrelated tasks when a structural plan is captured after the project write', async () => {
    const { injector, taskBatch } = createInjector();
    const executor = runInInjectionContext(injector, () => injector.get(ProjectSaveBatchExecutorService));
    const { context, callbacks } = createContext(injector, createState());
    const resolveStructuralFence = vi.fn()
      .mockReturnValueOnce({ taskIds: new Set<string>(), connectionIds: new Set<string>() })
      .mockReturnValue({ taskIds: new Set([ROOT_TASK]), connectionIds: new Set<string>() });
    context.resolveStructuralFence = resolveStructuralFence;

    const result = await executor.runProjectSaveBatch(context);

    expect(callbacks.pushProject).toHaveBeenCalledTimes(1);
    expect(taskBatch.pushProjectTasks).toHaveBeenCalledTimes(1);
    expect(vi.mocked(taskBatch.pushProjectTasks).mock.calls[0][1].map((task: Task) => task.id)).toEqual([UNRELATED_TASK]);
    expect(result.success).toBe(false);
    expect(result.partialRetryHandoff).toBe(true);
    expect(result.failureReason).toBe('blocked by pending structural operation');
  });

  it('pushes unrelated entities so the fence never blocks the whole project save', async () => {
    const { injector, taskBatch, connectionBatch } = createInjector();
    const executor = runInInjectionContext(injector, () => injector.get(ProjectSaveBatchExecutorService));
    const { context } = createContext(injector, createState());

    await executor.runProjectSaveBatch(context);

    expect(taskBatch.pushProjectTasks).toHaveBeenCalledTimes(1);
    expect(connectionBatch.pushActiveConnections).toHaveBeenCalledTimes(1);
  });

  it('filters newly fenced writes with the production resolver attached instead of stopping the batch', async () => {
    const { injector, taskBatch, connectionBatch } = createInjector();
    const executor = runInInjectionContext(injector, () => injector.get(ProjectSaveBatchExecutorService));
    const { context, callbacks } = createContext(injector, createState(), createEmptyFence());
    // 生产接线：batch-sync.service 在 runtimeContext 上挂 resolveStructuralFence。
    context.resolveStructuralFence = () => fence;

    const result = await executor.runProjectSaveBatch(context);

    expect(callbacks.pushProject).toHaveBeenCalledTimes(1);
    expect(vi.mocked(callbacks.pushProject).mock.calls[0][3]).toEqual([UNRELATED_TASK]);
    expect(callbacks.purgeTasksFromCloud).not.toHaveBeenCalled();
    expect(taskBatch.pushProjectTasks).toHaveBeenCalledTimes(1);
    expect(vi.mocked(taskBatch.pushProjectTasks).mock.calls[0][1].map((task: Task) => task.id)).toEqual([UNRELATED_TASK]);
    expect(connectionBatch.pushActiveConnections).toHaveBeenCalledTimes(1);
    expect([...vi.mocked(connectionBatch.pushActiveConnections).mock.calls[0][1].connectionUpsertIds]).toEqual([]);
    expect(result.projectPushed).toBe(true);
    expect(result.success).toBe(false);
    expect(result.partialRetryHandoff).toBe(true);
    expect(result.failureReason).toBe('blocked by pending structural operation');
    expect(result.failedTaskIds?.sort()).toEqual([ROOT_TASK, CHILD_TASK].sort());
    expect(result.failedConnectionIds).toEqual([MANIFEST_CONNECTION]);
  });
});

describe('deleted connection mirror fence', () => {
  it('skips manifest connections of a pending structural plan when pushing deletedAt connections', async () => {
    const pushConnection = vi.fn(async (_connection: Connection) => ({ success: true }));
    const injector = Injector.create({
      providers: [
        { provide: ProjectSaveConnectionBatchService, useClass: ProjectSaveConnectionBatchService },
        {
          provide: LoggerService,
          useValue: { category: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
        },
        { provide: RetryQueueService, useValue: { removeByEntityForOwner: vi.fn() } },
        { provide: ConflictStorageService, useValue: { saveConflict: vi.fn() } },
        {
          provide: ProjectSaveEntityStateService,
          useValue: {
            isConnectionSuppressedUntilFreshEdit: vi.fn(() => false),
            clearConnectionChangeAfterSuccessfulPush: vi.fn(),
          },
        },
      ],
    });
    const connectionBatch = runInInjectionContext(injector, () => injector.get(ProjectSaveConnectionBatchService));
    const projectSnapshot: Project = {
      id: PROJECT_ID,
      name: 'Project 1',
      description: '',
      createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
      version: 1,
      tasks: [],
      connections: [
        createConnection(MANIFEST_CONNECTION, { deletedAt: '2026-12-12T00:01:00.000Z' }),
        createConnection(UNRELATED_CONNECTION, { deletedAt: '2026-12-12T00:01:00.000Z' }),
      ],
    };
    const state = createState();
    const context = {
      callbacks: {
        pushConnection,
      } as unknown as BatchSyncCallbacks,
      client: {} as ProjectSaveBatchContext['client'],
      project: projectSnapshot,
      userId: 'user-1',
      changes: {
        tasksToCreate: [], tasksToUpdate: [], taskIdsToDelete: [], taskDeleteBaseUpdatedAtMap: {},
        connectionsToCreate: [], connectionsToUpdate: [], connectionsToDelete: [], taskUpdateFieldsById: {},
      },
      pendingTaskIdsToDelete: [],
      structuralFence: fence,
      state,
      retryTracker: {
        recordRetryMarker: vi.fn(),
        recordDurableRetryMarker: vi.fn(),
        enqueueProjectRetry: vi.fn(async () => false),
        confirmAccumulatedRetryMarkers: vi.fn(async () => undefined),
      },
      isSessionCurrent: () => true,
      batchChangeRevision: 1,
      preparation: {
        snapshot: projectSnapshot,
        savePlan: {
          taskUpsertIds: [], taskDeleteIds: [], connectionUpsertIds: [], connectionDeleteIds: [MANIFEST_CONNECTION, UNRELATED_CONNECTION],
        },
        changedTaskIds: new Set<string>(),
        changedConnectionIds: new Set<string>(),
        taskSnapshotById: new Map(),
        connectionSnapshotById: new Map(),
        blockedTaskIds: [],
        blockedConnectionIds: [MANIFEST_CONNECTION],
      },
      projectSnapshot,
    } as unknown as ProjectSaveBatchContext;

    await connectionBatch.pushDeletedConnections(context, new Set<string>());

    expect(pushConnection).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pushConnection).mock.calls[0][0]).toMatchObject({ id: UNRELATED_CONNECTION });
    expect(state.failedConnectionIds).toEqual([]);
  });
});

describe('ProjectSaveConnectionBatchService terminal conflict intent', () => {
  it('persists the batch full pending-delete intent with permanent connection conflict evidence', async () => {
    const saveConflict = vi.fn(async () => true);
    const injector = Injector.create({
      providers: [
        { provide: ProjectSaveConnectionBatchService, useClass: ProjectSaveConnectionBatchService },
        {
          provide: LoggerService,
          useValue: { category: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
        },
        { provide: RetryQueueService, useValue: { removeByEntityForOwner: vi.fn() } },
        { provide: ProjectSaveEntityStateService, useValue: {
          isConnectionSuppressedUntilFreshEdit: vi.fn(() => false),
          clearConnectionChangeAfterSuccessfulPush: vi.fn(),
          shouldClearDirtyMarkerAfterPermanentFailure: vi.fn(() => false),
        } },
        { provide: ConflictStorageService, useValue: { saveConflict } },
      ],
    });
    const connectionBatch = runInInjectionContext(injector, () => injector.get(ProjectSaveConnectionBatchService)) as unknown as {
      persistConnectionTerminalConflict(
        context: ProjectSaveBatchContext,
        connection: Connection,
        error: unknown,
      ): Promise<boolean | undefined>;
    };
    const connection = createConnection(MANIFEST_CONNECTION);
    const remoteError = Object.assign(new Error('remote newer'), {
      code: 'CONNECTION_REMOTE_NEWER',
      details: { remoteConnection: connection, remoteUpdatedAt: '2026-12-12T00:05:00.000Z' },
    });
    const context = {
      projectSnapshot: {
        id: PROJECT_ID, name: 'Project 1', description: '', createdDate: '2026-12-12T00:00:00.000Z',
        version: 4, tasks: [], connections: [connection],
      },
      userId: 'user-1',
      pendingTaskIdsToDelete: ['pending-delete-task'],
      taskDeleteBaseUpdatedAtMap: { 'pending-delete-task': '2026-12-12T00:00:00.000Z' },
    } as unknown as ProjectSaveBatchContext;

    await expect(connectionBatch.persistConnectionTerminalConflict(
      context,
      connection,
      new PermanentFailureError('Version conflict', remoteError),
    )).resolves.toBe(true);

    expect(saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      pendingTaskDeleteIds: ['pending-delete-task'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'pending-delete-task': '2026-12-12T00:00:00.000Z' },
      operationConflicts: [expect.objectContaining({ code: 'CONNECTION_REMOTE_NEWER' })],
    }));
  });
});
