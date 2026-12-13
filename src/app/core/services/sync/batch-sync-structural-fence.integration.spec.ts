import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockDestroyRef } from '../../../../test-setup.mocks';
import type { Project, Task } from '../../../../models';
import type { ProjectSaveWritePlan, QueuedAction } from '../../../../services/action-queue.types';
import { ActionQueueService } from '../../../../services/action-queue.service';
import {
  createActionQueueServiceTestInjector,
  markActionQueueCurrentOwnerStorageLoadedForTests,
  mockQueueBackupState,
  resetActionQueueServiceMocks,
} from '../../../../services/action-queue-service-test-harness.spec-helpers';
import { ChangeTrackerService } from '../../../../services/change-tracker.service';
import { LoggerService } from '../../../../services/logger.service';
import { SessionRuntimeResetRegistry } from '../../../../services/session-runtime-reset.service';
import type { BatchSyncCallbacks } from './batch-sync.types';
import { BatchSyncService } from './batch-sync.service';
import { ProjectSaveBatchExecutorService } from './project-save-batch-executor.service';
import { ProjectSaveEntityStateService } from './project-save-entity-state.service';
import { ProjectSaveRuntimeService } from './project-save-runtime.service';

const PROJECT_ID = 'project-1';
const OWNER = 'test-user';
const OPERATION_ID = '00000000-0000-4000-8000-0000000000a1';
const ROOT_TASK = '11111111-1111-4111-8111-111111111111';
const CHILD_TASK = '22222222-2222-4222-8222-222222222222';
const UNRELATED_TASK = '33333333-3333-4333-8333-333333333333';
const MANIFEST_CONNECTION = '44444444-4444-4444-8444-444444444444';

const planValues = {
  parentId: null,
  stage: 1,
  order: 0,
  rank: 500,
  x: 0,
  y: 0,
  shortId: null,
  deletedAt: null,
  parkingMeta: null,
};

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

function createProject(): Project {
  return {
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
    connections: [],
  };
}

function createFrozenWritePlan(): ProjectSaveWritePlan {
  return {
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
}

function createKeepChildrenDeleteAction(): QueuedAction {
  return {
    id: 'action-keep-children',
    operationId: 'operation-keep-children',
    type: 'delete',
    entityType: 'task',
    entityId: ROOT_TASK,
    payload: {
      taskId: ROOT_TASK,
      projectId: PROJECT_ID,
      sourceUserId: OWNER,
      structureKeepChildren: {
        version: 1,
        kind: 'keep-children',
        projectId: PROJECT_ID,
        deletedTaskId: ROOT_TASK,
        members: [
          { taskId: ROOT_TASK, pre: planValues, post: { ...planValues, deletedAt: '2026-12-12T00:00:00.000Z' } },
          { taskId: CHILD_TASK, pre: { ...planValues, parentId: ROOT_TASK }, post: planValues },
        ],
        connectionIds: [MANIFEST_CONNECTION],
      },
    },
    timestamp: Date.now(),
    retryCount: 0,
    syncState: 'pending_sync',
  } as QueuedAction;
}

describe('BatchSyncService structural fence (real action queue)', () => {
  let queue: ActionQueueService;
  let destroyQueue: () => void;
  let runProjectSaveBatch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    resetActionQueueServiceMocks();
    const { destroyRef, destroy } = createMockDestroyRef();
    destroyQueue = destroy;
    const queueInjector = createActionQueueServiceTestInjector(signal(OWNER), destroyRef);
    runInInjectionContext(queueInjector, () => {
      queue = queueInjector.get(ActionQueueService);
    });
    runProjectSaveBatch = vi.fn(async () => ({ success: true, projectPushed: true }));
  });

  afterEach(() => {
    queue.reset();
    destroyQueue();
    localStorage.clear();
  });

  function createService(changeOverrides: Record<string, unknown> = {}): BatchSyncService {
    const changes = {
      tasksToCreate: [],
      tasksToUpdate: [ROOT_TASK, CHILD_TASK, UNRELATED_TASK].map(id => ({ id })),
      taskIdsToDelete: [ROOT_TASK],
      taskDeleteBaseUpdatedAtMap: {},
      connectionsToCreate: [],
      connectionsToUpdate: [],
      connectionsToDelete: [],
      taskUpdateFieldsById: {},
      ...changeOverrides,
    };
    const injector = Injector.create({
      providers: [
        { provide: BatchSyncService, useClass: BatchSyncService },
        { provide: ActionQueueService, useValue: queue },
        {
          provide: LoggerService,
          useValue: { category: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
        },
        {
          provide: ChangeTrackerService,
          useValue: { getProjectChanges: vi.fn(() => changes) },
        },
        {
          provide: ProjectSaveEntityStateService,
          useValue: { getBatchChangeRevision: vi.fn(() => 1) },
        },
        {
          provide: ProjectSaveRuntimeService,
          useValue: { runProjectSavePreflight: vi.fn(async () => ({ client: {} })) },
        },
        { provide: ProjectSaveBatchExecutorService, useValue: { runProjectSaveBatch } },
        { provide: SessionRuntimeResetRegistry, useValue: { register: vi.fn(() => vi.fn()) } },
      ],
    });
    const service = runInInjectionContext(injector, () => injector.get(BatchSyncService));
    service.setCallbacks({} as unknown as BatchSyncCallbacks);
    return service;
  }

  async function loadQueueWith(actions: QueuedAction[]): Promise<void> {
    mockQueueBackupState.persistedQueue = actions;
    mockQueueBackupState.recordFound = true;
    await queue.reloadFromStorageForCurrentOwner();
    markActionQueueCurrentOwnerStorageLoadedForTests(queue);
  }

  it('defers with zero writes when the fence intersects the mirror write set', async () => {
    await loadQueueWith([createKeepChildrenDeleteAction()]);
    const service = createService();

    const result = await service.saveProjectToCloud(
      createProject(), OWNER, [ROOT_TASK, UNRELATED_TASK], undefined, OPERATION_ID, createFrozenWritePlan(),
    );

    // operation_id 一旦被部分消费，迟发 delete 会撞上 operation_id_payload_mismatch 或去重结果。
    expect(runProjectSaveBatch).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.partialRetryHandoff).toBe(true);
    expect(result.failureReason).toBe('blocked by pending structural operation');
    expect(result.failedTaskIds?.sort()).toEqual([ROOT_TASK, CHILD_TASK].sort());
    expect(result.failedConnectionIds).toEqual([MANIFEST_CONNECTION]);
  });

  it('still syncs unrelated entities while a structural plan covers other tasks', async () => {
    await loadQueueWith([createKeepChildrenDeleteAction()]);
    const service = createService({
      tasksToUpdate: [{ id: UNRELATED_TASK }],
      taskIdsToDelete: [],
    });
    const unrelatedOnlyPlan = createFrozenWritePlan();
    unrelatedOnlyPlan.taskUpsertIds = [UNRELATED_TASK];
    unrelatedOnlyPlan.taskDeleteIds = [];
    unrelatedOnlyPlan.connectionUpsertIds = [];
    unrelatedOnlyPlan.connectionDeleteIds = [];
    unrelatedOnlyPlan.taskWriteIntents = { [UNRELATED_TASK]: 'task_full_upsert' };

    await service.saveProjectToCloud(
      createProject(), OWNER, [UNRELATED_TASK], undefined, OPERATION_ID, unrelatedOnlyPlan,
    );

    expect(runProjectSaveBatch).toHaveBeenCalledTimes(1);
    const context = runProjectSaveBatch.mock.calls[0][0];
    expect(context.preparation.savePlan.taskUpsertIds).toEqual([UNRELATED_TASK]);
    expect(context.preparation.blockedTaskIds).toEqual([]);
    expect(typeof context.resolveStructuralFence).toBe('function');
  });

  it('re-reads the fence after preflight so a plan captured during the read blocks the write', async () => {
    await loadQueueWith([]);
    const service = createService();
    const preflight = (service as unknown as {
      runtime: { runProjectSavePreflight: (context: unknown) => Promise<{ client?: unknown }> };
    }).runtime;
    preflight.runProjectSavePreflight = vi.fn(async () => {
      queue.pendingActions.set([createKeepChildrenDeleteAction()]);
      return { client: {} };
    });

    const result = await service.saveProjectToCloud(
      createProject(), OWNER, [ROOT_TASK], undefined, OPERATION_ID, createFrozenWritePlan(),
    );

    expect(runProjectSaveBatch).not.toHaveBeenCalled();
    expect(result.partialRetryHandoff).toBe(true);
    expect(result.failureReason).toBe('blocked by pending structural operation');
  });

  it('leaves the mirror plan untouched when no structural operation is pending', async () => {
    await loadQueueWith([]);
    const service = createService();
    const writePlan = createFrozenWritePlan();

    await service.saveProjectToCloud(createProject(), OWNER, undefined, undefined, OPERATION_ID, writePlan);

    const context = runProjectSaveBatch.mock.calls[0][0];
    expect(context.pendingTaskIdsToDelete).toEqual([ROOT_TASK]);
    expect(context.preparation.savePlan.taskUpsertIds).toEqual([ROOT_TASK, CHILD_TASK, UNRELATED_TASK]);
    expect(context.preparation.savePlan.taskDeleteIds).toEqual([ROOT_TASK]);
    expect(context.preparation.blockedTaskIds).toEqual([]);
  });

  it('defers without running the batch when the queue owner state is unknown', async () => {
    const service = createService();

    const result = await service.saveProjectToCloud(
      createProject(), OWNER, [ROOT_TASK], undefined, OPERATION_ID, createFrozenWritePlan(),
    );

    expect(runProjectSaveBatch).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.partialRetryHandoff).toBe(true);
    expect(result.failureReason).toContain('structural fence state unknown');
  });
});