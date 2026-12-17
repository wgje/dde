import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';

import type { Task } from '../../../../models';
import { ConflictStorageService } from '../../../../services/conflict-storage.service';
import { LoggerService } from '../../../../services/logger.service';
import type { BatchSyncCallbacks, ProjectSaveBatchContext, ProjectSaveState } from './batch-sync.types';
import { ProjectSaveEntityStateService } from './project-save-entity-state.service';
import { ProjectSaveTaskBatchService } from './project-save-task-batch.service';
import { RetryQueueService } from './retry-queue.service';
import { PermanentFailureError } from '../../../../utils/permanent-failure-error';
import type { StructuralFenceFootprint } from '../../../../services/project-save-structural-fence';

const PROJECT_ID = 'project-1';
const TASK_A = '11111111-1111-4111-8111-111111111111';
const TASK_B = '22222222-2222-4222-8222-222222222222';

function createTask(id: string): Task {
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
  } as Task;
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

describe('ProjectSaveTaskBatchService structural fence', () => {
  it('re-reads the fence per entity so a plan inserted during an RPC cannot admit the next stale task', async () => {
    const pushTask = vi.fn(async (_task: Task) => ({ success: true }));
    const injector = Injector.create({
      providers: [
        { provide: ProjectSaveTaskBatchService, useClass: ProjectSaveTaskBatchService },
        {
          provide: LoggerService,
          useValue: { category: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
        },
        { provide: RetryQueueService, useValue: { removeByEntityForOwner: vi.fn() } },
        {
          provide: ProjectSaveEntityStateService,
          useValue: { clearTaskChangeAfterSuccessfulPush: vi.fn() },
        },
        { provide: ConflictStorageService, useValue: { saveConflict: vi.fn() } },
      ],
    });
    const taskBatch = runInInjectionContext(injector, () => injector.get(ProjectSaveTaskBatchService));
    const fence: StructuralFenceFootprint = { taskIds: new Set([TASK_B]), connectionIds: new Set() };
    const resolveStructuralFence = vi.fn()
      .mockReturnValueOnce({ taskIds: new Set<string>(), connectionIds: new Set<string>() })
      .mockReturnValue(fence);
    const callbacks = {
      topologicalSortTasks: vi.fn((tasks: Task[]) => tasks),
      pushTask,
      pushTaskPosition: vi.fn(async () => true),
      addToRetryQueue: vi.fn(async () => true),
    } as unknown as BatchSyncCallbacks;
    const state = createState();
    const context = {
      callbacks,
      client: {},
      project: { id: PROJECT_ID, tasks: [createTask(TASK_A), createTask(TASK_B)], connections: [] },
      projectSnapshot: { id: PROJECT_ID, tasks: [createTask(TASK_A), createTask(TASK_B)], connections: [] },
      userId: 'user-1',
      operationId: undefined,
      writePlan: {
        taskUpsertIds: [TASK_A, TASK_B],
        taskDeleteIds: [],
        connectionUpsertIds: [],
        connectionDeleteIds: [],
        taskWriteIntents: { [TASK_A]: 'task_full_upsert', [TASK_B]: 'task_full_upsert' },
      },
      changes: {
        tasksToCreate: [], tasksToUpdate: [], taskIdsToDelete: [], taskDeleteBaseUpdatedAtMap: {},
        connectionsToCreate: [], connectionsToUpdate: [], connectionsToDelete: [], taskUpdateFieldsById: {},
      },
      pendingTaskIdsToDelete: [],
      state,
      retryTracker: {},
      isSessionCurrent: () => true,
      batchChangeRevision: 1,
      preparation: {
        snapshot: { id: PROJECT_ID, tasks: [], connections: [] },
        savePlan: { taskUpsertIds: [TASK_A, TASK_B], taskDeleteIds: [], connectionUpsertIds: [], connectionDeleteIds: [] },
        changedTaskIds: new Set<string>(),
        changedConnectionIds: new Set<string>(),
        taskSnapshotById: new Map(),
        connectionSnapshotById: new Map(),
        blockedTaskIds: [],
        blockedConnectionIds: [],
      },
      resolveStructuralFence,
    } as unknown as ProjectSaveBatchContext;

    const successful = await taskBatch.pushProjectTasks(context, [createTask(TASK_A), createTask(TASK_B)]);

    expect(pushTask).toHaveBeenCalledTimes(1);
    expect(pushTask.mock.calls[0][0]).toMatchObject({ id: TASK_A });
    expect(successful).toEqual(new Set([TASK_A]));
    expect(state.failedTaskIds).toEqual([TASK_B]);
    expect(state.structuralFenceBlocked).toBe(true);
    expect(resolveStructuralFence).toHaveBeenCalledTimes(2);
  });

  it('persists the batch full pending-delete intent with permanent task conflict evidence', async () => {
    const saveConflict = vi.fn(async () => true);
    const injector = Injector.create({
      providers: [
        { provide: ProjectSaveTaskBatchService, useClass: ProjectSaveTaskBatchService },
        {
          provide: LoggerService,
          useValue: { category: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
        },
        { provide: RetryQueueService, useValue: { removeByEntityForOwner: vi.fn() } },
        { provide: ProjectSaveEntityStateService, useValue: {
          clearTaskChangeAfterSuccessfulPush: vi.fn(),
          suppressTaskUntilFingerprintChanges: vi.fn(),
          shouldClearDirtyMarkerAfterPermanentFailure: vi.fn(() => false),
        } },
        { provide: ConflictStorageService, useValue: { saveConflict } },
      ],
    });
    const taskBatch = runInInjectionContext(injector, () => injector.get(ProjectSaveTaskBatchService)) as unknown as {
      persistTaskTerminalConflict(context: ProjectSaveBatchContext, task: Task, error: unknown): Promise<boolean | undefined>;
    };
    const remoteTask = createTask(TASK_A);
    const remoteError = Object.assign(new Error('remote newer'), {
      name: 'VersionConflictError',
      code: 'TASK_REMOTE_NEWER',
      details: { remoteTask, remoteUpdatedAt: remoteTask.updatedAt },
    });
    const context = {
      projectSnapshot: {
        id: PROJECT_ID, name: 'Project 1', description: '', createdDate: '2026-12-12T00:00:00.000Z',
        version: 4, tasks: [createTask(TASK_A)], connections: [],
      },
      userId: 'user-1',
      pendingTaskIdsToDelete: ['pending-delete-task'],
      taskDeleteBaseUpdatedAtMap: { 'pending-delete-task': '2026-12-12T00:00:00.000Z' },
      project: { id: PROJECT_ID, tasks: [], connections: [] },
    } as unknown as ProjectSaveBatchContext;

    await expect(taskBatch.persistTaskTerminalConflict(
      context,
      createTask(TASK_A),
      new PermanentFailureError('Version conflict', remoteError),
    )).resolves.toBe(true);

    expect(saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      pendingTaskDeleteIds: ['pending-delete-task'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'pending-delete-task': '2026-12-12T00:00:00.000Z' },
      operationConflicts: [expect.objectContaining({ code: 'TASK_REMOTE_NEWER' })],
    }));
  });
});
