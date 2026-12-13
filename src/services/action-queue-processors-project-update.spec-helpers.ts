import { expect, it } from 'vitest';

import {
  getProcessor,
  mockActionQueueService,
  mockAuthService,
  mockLoggerCategory,
  mockProjectStateService,
  mockRetryQueueService,
  mockSyncService,
  type QueuedAction,
} from './action-queue-processors.spec-helpers';
import { createProjectTaskDeleteHandoffOperationId, createProjectTaskDeleteOperationId } from './project-operation-child-operation-id';

export function registerProjectUpdateRetryHandoffSpecs(): void {
  it('project:update should acknowledge RetryQueue handoff even after queue view becomes stale', async () => {
    const project = { id: 'p-stale-retry-transfer', syncSource: 'synced' };
    mockSyncService.saveProjectSmart.mockResolvedValueOnce({
      success: false,
      projectPushed: false,
      retryEnqueued: ['project:p-stale-retry-transfer'],
      failureReason: 'offline sync deferred',
    });
    mockRetryQueueService.findItemForOwner.mockReturnValueOnce({
      type: 'project',
      data: project,
      sourceUserId: 'test-user',
      taskIdsToDelete: [],
    });
    mockActionQueueService.isQueueViewCurrent.mockReturnValueOnce(false);
    const handler = getProcessor('project:update');

    const result = await handler({
      payload: {
        project,
        sourceUserId: 'test-user',
      },
    } as QueuedAction);

    expect(result).toBe(true);
  });

  it('project:update should quietly discard stale terminal task-conflict results', async () => {
    mockSyncService.saveProjectSmart.mockResolvedValueOnce({
      success: false,
      projectPushed: true,
      failedTaskIds: ['task-stale-a'],
      retryEnqueued: [],
      failureReason: 'project batch sync finished with terminal conflicts',
    });
    mockActionQueueService.getProjectMutationViewGeneration
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(1);
    const handler = getProcessor('project:update');

    const result = await handler({
      id: 'action-stale-terminal',
      payload: {
        project: { id: 'p-stale-terminal', syncSource: 'synced' },
        sourceUserId: 'test-user',
      },
    } as QueuedAction);

    expect(result).toBe(true);
    expect(mockActionQueueService.markActionResolvedWithoutRemote).toHaveBeenCalledWith('action-stale-terminal');
    expect(mockLoggerCategory.error).not.toHaveBeenCalledWith(
      'project:update 异常',
      expect.objectContaining({ projectId: 'p-stale-terminal' }),
    );
  });

  it('project:update should keep stale owner-handoff failures retryable', async () => {
    mockSyncService.saveProjectSmart.mockResolvedValueOnce({
      success: false,
      projectPushed: true,
      failedTaskIds: ['task-owner-handoff'],
      retryEnqueued: [],
      failureReason: 'transient network failure',
    });
    mockActionQueueService.isQueueViewCurrent.mockReturnValueOnce(false);
    const handler = getProcessor('project:update');

    const result = await handler({
      id: 'action-owner-handoff-failure',
      payload: {
        project: { id: 'p-owner-handoff', syncSource: 'synced' },
        sourceUserId: 'test-user',
      },
    } as QueuedAction);

    expect(result).toEqual({
      outcome: 'failed',
      error: expect.objectContaining({
        code: 'SYNC_PROJECT_WRITE_FAILED',
        message: 'transient network failure',
        details: expect.objectContaining({
          actionType: 'project:update',
          projectId: 'p-owner-handoff',
        }),
      }),
    });
    expect(mockActionQueueService.markActionResolvedWithoutRemote)
      .not.toHaveBeenCalledWith('action-owner-handoff-failure');
  });

  it('project:update should acknowledge RetryQueue handoff when the retry item is hidden under the source owner', async () => {
    const project = { id: 'p-hidden-owner-retry-transfer', syncSource: 'synced' };
    mockAuthService.currentUserId.mockReturnValue('old-owner');
    mockSyncService.saveProjectSmart.mockResolvedValueOnce({
      success: false,
      projectPushed: false,
      retryEnqueued: ['project:p-hidden-owner-retry-transfer'],
      failureReason: 'offline sync deferred',
    });
    mockRetryQueueService.findItemForOwner.mockReturnValueOnce({
      type: 'project',
      data: project,
      sourceUserId: 'old-owner',
      taskIdsToDelete: [],
    });
    const handler = getProcessor('project:update');

    const result = await handler({
      payload: {
        project,
        sourceUserId: 'old-owner',
      },
    } as QueuedAction);

    expect(mockRetryQueueService.findItemForOwner).toHaveBeenCalledWith(
      'project',
      'p-hidden-owner-retry-transfer',
      'old-owner',
    );
    expect(result).toBe(true);
  });

  it('project:update should keep failing when persisted project retry payload loses deferred task deletes', async () => {
    mockSyncService.saveProjectSmart.mockResolvedValueOnce({
      success: false,
      projectPushed: false,
      retryEnqueued: ['project:p-mismatched-delete-payload'],
      failureReason: 'offline sync deferred',
    });
    mockRetryQueueService.findItemForOwner.mockReturnValueOnce({
      type: 'project',
      data: { id: 'p-mismatched-delete-payload' },
      sourceUserId: 'test-user',
      taskIdsToDelete: ['task-delete-stale'],
    });
    const handler = getProcessor('project:update');

    const result = await handler({
      payload: {
        project: { id: 'p-mismatched-delete-payload', syncSource: 'synced' },
        sourceUserId: 'test-user',
        taskIdsToDelete: ['task-delete-current'],
      },
    } as QueuedAction);

    expect(result).toEqual({
      outcome: 'failed',
      error: expect.objectContaining({
        code: 'SYNC_PROJECT_WRITE_FAILED',
        message: 'offline sync deferred',
      }),
    });
  });

  it('project:update should keep classified failure when persisted project retry snapshot differs from the action snapshot', async () => {
    mockSyncService.saveProjectSmart.mockResolvedValueOnce({
      success: false,
      projectPushed: false,
      retryEnqueued: ['project:p-mismatched-project-snapshot'],
      failureReason: 'offline sync deferred',
    });
    mockRetryQueueService.findItemForOwner.mockReturnValueOnce({
      type: 'project',
      data: { id: 'p-mismatched-project-snapshot', syncSource: 'synced', name: 'stale-project' },
      sourceUserId: 'test-user',
      taskIdsToDelete: ['task-delete-current'],
    });
    const handler = getProcessor('project:update');

    const result = await handler({
      payload: {
        project: { id: 'p-mismatched-project-snapshot', syncSource: 'synced', name: 'fresh-project' },
        sourceUserId: 'test-user',
        taskIdsToDelete: ['task-delete-current'],
      },
    } as QueuedAction);

    expect(result).toEqual({
      outcome: 'failed',
      error: expect.objectContaining({
        code: 'SYNC_PROJECT_WRITE_FAILED',
        message: 'offline sync deferred',
      }),
    });
  });
  it('project:update should rebuild a frozen mirror from authoritative state after delete, promote and restore', async () => {
    const projectId = 'p-frozen-replay';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const operationId = '00000000-0000-4000-8000-0000000000a1';
    const baseTask = {
      title: 'task', content: '', stage: 1, parentId: null, order: 0, rank: 500,
      status: 'active', x: 0, y: 0, createdDate: '2026-12-12T00:00:00.000Z', displayId: '1',
    };
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [
        { ...baseTask, id: rootId, structureRevision: '5', deletedAt: '2026-12-12T00:05:00.000Z' },
        { ...baseTask, id: childId, content: 'stale body', structureRevision: '4' },
      ],
      connections: [{
        id: connectionId, source: rootId, target: childId, projectId,
        createdDate: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:05:00.000Z',
        deletedAt: '2026-12-12T00:05:00.000Z',
      }],
    };
    const authoritative = {
      ...frozenProject,
      tasks: [
        { ...baseTask, id: rootId, structureRevision: '7', updatedAt: '2026-12-12T00:10:00.000Z' },
        {
          ...baseTask, id: childId, parentId: rootId, structureRevision: '6',
          content: 'edited while the structure was settling', updatedAt: '2026-12-12T00:09:00.000Z',
        },
      ],
      connections: [{
        id: connectionId, source: rootId, target: childId, projectId,
        createdDate: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:09:00.000Z',
      }],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce(authoritative as never);
    const handler = getProcessor('project:update');

    const result = await handler({
      id: 'action-frozen-replay',
      operationId,
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        taskIdsToDelete: [rootId],
        writePlan: {
          taskUpsertIds: [childId],
          taskDeleteIds: [rootId],
          connectionUpsertIds: [],
          connectionDeleteIds: [connectionId],
          taskWriteIntents: { [childId]: 'task_full_upsert' },
        },
      },
    } as QueuedAction);

    expect(result).toBe(true);
    const call = mockSyncService.saveProjectSmart.mock.calls[0];
    const savedProject = call[0] as typeof frozenProject;
    const taskIdsToDelete = call[2] as string[];
    const replayOperationId = call[4] as string;
    const writePlan = call[5] as {
      taskUpsertIds: string[]; taskDeleteIds: string[];
      connectionUpsertIds: string[]; connectionDeleteIds: string[];
    };

    expect(taskIdsToDelete).toEqual([]);
    expect(writePlan.taskDeleteIds).toEqual([]);
    expect(writePlan.taskUpsertIds.sort()).toEqual([rootId, childId].sort());
    expect(writePlan.connectionDeleteIds).toEqual([]);
    expect(writePlan.connectionUpsertIds).toEqual([connectionId]);
    expect((savedProject.tasks.find(task => task.id === rootId) as { deletedAt?: string | null } | undefined)?.deletedAt).toBeFalsy();
    expect(savedProject.tasks.find(task => task.id === childId)?.content)
      .toBe('edited while the structure was settling');
    expect(replayOperationId).not.toBe(operationId);
    expect(replayOperationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });
  it('project:update should defer a whole-graph handoff with a disjoint structural plan', async () => {
    const projectId = 'p-handoff-fence';
    const rootId = '11111111-1111-4111-8111-111111111111';
    mockActionQueueService.getPendingActionsForProject.mockReturnValueOnce([{
      id: 'action-structural',
      operationId: 'operation-structural',
      type: 'delete',
      entityType: 'task',
      entityId: rootId,
      payload: {
        taskId: rootId,
        projectId,
        sourceUserId: 'test-user',
        structureKeepChildren: {
          version: 1,
          kind: 'keep-children',
          projectId,
          deletedTaskId: rootId,
          members: [{ taskId: rootId, pre: {}, post: {} }],
          connectionIds: [],
        },
      },
    }]);
    const handler = getProcessor('project:update');

    const result = await handler({
      id: 'action-handoff',
      operationId: '00000000-0000-4000-8000-0000000000a1',
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      localHandoff: { ownerUserId: 'test-user' },
      payload: {
        project: { id: projectId, syncSource: 'synced' },
        sourceUserId: 'test-user',
        taskIdsToDelete: ['22222222-2222-4222-8222-222222222222'],
      },
    } as QueuedAction);

    expect(result).toEqual({
      outcome: 'defer-retry',
      error: expect.objectContaining({ code: 'SYNC_STRUCTURAL_FENCE_PENDING' }),
    });
    expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
  });
  it('project:update rechecks a deferred delete after the project RPC settles', async () => {
    const projectId = 'p-deferred-delete-fence';
    const taskId = '11111111-1111-4111-8111-111111111111';
    const operationId = '00000000-0000-4000-8000-0000000000a1';
    const structuralAction = {
      id: 'action-new-structural-delete',
      operationId: '00000000-0000-4000-8000-0000000000b2',
      type: 'delete', entityType: 'task', entityId: taskId,
      payload: {
        taskId, projectId, sourceUserId: 'test-user',
        structureKeepChildren: {
          version: 1, kind: 'keep-children', projectId, deletedTaskId: taskId,
          members: [{ taskId, pre: {}, post: {} }], connectionIds: [],
        },
      },
    } as QueuedAction;
    mockSyncService.saveProjectSmart.mockImplementationOnce(async () => {
      mockActionQueueService.getPendingActionsForProject.mockReturnValueOnce([structuralAction]);
      return { success: true };
    });
    const action = {
      id: 'action-deferred-delete', operationId,
      type: 'update', entityType: 'project', entityId: projectId,
      payload: {
        project: { id: projectId, syncSource: 'synced' },
        sourceUserId: 'test-user', taskIdsToDelete: [taskId],
      },
    } as QueuedAction;
    const result = await getProcessor('project:update')(action);

    expect(result).toEqual({
      outcome: 'defer-retry',
      error: expect.objectContaining({ code: 'SYNC_STRUCTURAL_FENCE_PENDING' }),
    });
    expect(mockSyncService.deleteTask).not.toHaveBeenCalled();
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
    expect(action.operationId).toBe(operationId);
    expect(action.payload).toMatchObject({ taskIdsToDelete: [taskId] });
  });
  it('project:update should defer the mirror replay when authoritative hydration is not proven', async () => {
    mockProjectStateService.hasAuthoritativeProjectCatalog.mockReturnValueOnce(false);
    const handler = getProcessor('project:update');

    const result = await handler({
      id: 'action-hydration-pending',
      operationId: '00000000-0000-4000-8000-0000000000a1',
      type: 'update',
      entityType: 'project',
      entityId: 'p-hydration-pending',
      payload: {
        project: { id: 'p-hydration-pending', syncSource: 'synced' },
        sourceUserId: 'test-user',
      },
    } as QueuedAction);

    expect(result).toEqual({
      outcome: 'defer-retry',
      error: expect.objectContaining({ code: 'SYNC_PROJECT_MIRROR_HYDRATION_PENDING' }),
    });
    expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
  });
  it('project:update keeps frozen rows when the project is only a metadata shell', async () => {
    const projectId = 'p-metadata-shell';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const operationId = '00000000-0000-4000-8000-0000000000c1';
    const baseTask = {
      title: 'task', content: '', stage: 1, parentId: null, order: 0, rank: 500,
      status: 'active', x: 0, y: 0, createdDate: '2026-12-12T00:00:00.000Z', displayId: '1',
    };
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [
        { ...baseTask, id: rootId, content: 'frozen root' },
        { ...baseTask, id: childId, content: 'frozen child' },
      ],
      connections: [{
        id: connectionId, source: rootId, target: childId, projectId,
        createdDate: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z',
      }],
    };
    // metadata-only 壳：项目存在，但实体数组为空，不能证明本地已水合。
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce({
      ...frozenProject, tasks: [], connections: [],
    } as never);

    const result = await getProcessor('project:update')({
      id: 'action-metadata-shell',
      operationId,
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [rootId, childId],
          taskDeleteIds: [],
          connectionUpsertIds: [connectionId],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction);

    expect(result).toBe(true);
    const call = mockSyncService.saveProjectSmart.mock.calls[0];
    const savedProject = call[0] as typeof frozenProject;
    const writePlan = call[5] as { taskUpsertIds: string[]; connectionUpsertIds: string[] };
    expect(savedProject.tasks.map(task => task.id).sort()).toEqual([rootId, childId].sort());
    expect(savedProject.tasks.find(task => task.id === rootId)?.content).toBe('frozen root');
    expect(savedProject.tasks.find(task => task.id === childId)?.content).toBe('frozen child');
    expect(savedProject.connections.map(connection => connection.id)).toEqual([connectionId]);
    expect(writePlan.taskUpsertIds.sort()).toEqual([rootId, childId].sort());
    expect(writePlan.connectionUpsertIds).toEqual([connectionId]);
    expect(call[4]).toBe(operationId);
  });

  it('project:update rebases existing rows while preserving missing subset rows', async () => {
    const projectId = 'p-partial-hydration';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const baseTask = {
      title: 'task', content: '', stage: 1, parentId: null, order: 0, rank: 500,
      status: 'active', x: 0, y: 0, createdDate: '2026-12-12T00:00:00.000Z', displayId: '1',
    };
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [
        { ...baseTask, id: rootId, content: 'frozen root', structureRevision: '5' },
        { ...baseTask, id: childId, content: 'frozen child' },
      ],
      connections: [{
        id: connectionId, source: rootId, target: childId, projectId,
        createdDate: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:05:00.000Z',
      }],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce({
      ...frozenProject,
      tasks: [{ ...baseTask, id: rootId, content: 'authoritative root', structureRevision: '7' }],
      connections: [{
        ...frozenProject.connections[0], updatedAt: '2026-12-12T00:09:00.000Z',
      }],
    } as never);

    const result = await getProcessor('project:update')({
      id: 'action-partial-hydration',
      operationId: '00000000-0000-4000-8000-0000000000c2',
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [rootId, childId],
          taskDeleteIds: [],
          connectionUpsertIds: [connectionId],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction);

    expect(result).toBe(true);
    const call = mockSyncService.saveProjectSmart.mock.calls[0];
    const savedProject = call[0] as typeof frozenProject;
    expect(savedProject.tasks.find(task => task.id === rootId)?.content).toBe('authoritative root');
    expect(savedProject.tasks.find(task => task.id === childId)?.content).toBe('frozen child');
    expect(savedProject.connections[0].updatedAt).toBe('2026-12-12T00:09:00.000Z');
    expect(call[4]).not.toBe('00000000-0000-4000-8000-0000000000c2');
  });

  it('project:update prunes an upsert only when the current row carries an explicit tombstone', async () => {
    const projectId = 'p-explicit-tombstone';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const baseTask = {
      title: 'task', content: '', stage: 1, parentId: null, order: 0, rank: 500,
      status: 'active', x: 0, y: 0, createdDate: '2026-12-12T00:00:00.000Z', displayId: '1',
    };
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [{ ...baseTask, id: rootId, content: 'frozen root' }],
      connections: [],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce({
      ...frozenProject,
      tasks: [{ ...baseTask, id: rootId, deletedAt: '2026-12-12T00:05:00.000Z' }],
    } as never);

    const result = await getProcessor('project:update')({
      id: 'action-explicit-tombstone',
      operationId: '00000000-0000-4000-8000-0000000000c3',
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [rootId],
          taskDeleteIds: [],
          connectionUpsertIds: [],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction);

    expect(result).toBe(true);
    const call = mockSyncService.saveProjectSmart.mock.calls[0];
    const savedProject = call[0] as typeof frozenProject;
    const writePlan = call[5] as { taskUpsertIds: string[] };
    expect(savedProject.tasks).toEqual([]);
    expect(writePlan.taskUpsertIds).toEqual([]);
  });

  it('project:update reuses the existing compatibility identity for a frozen sample without operationId', async () => {
    const projectId = 'p-legacy-identity';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const baseTask = {
      title: 'task', content: '', stage: 1, parentId: null, order: 0, rank: 500,
      status: 'active', x: 0, y: 0, createdDate: '2026-12-12T00:00:00.000Z', displayId: '1',
    };
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [{ ...baseTask, id: rootId, content: 'frozen root', structureRevision: '5' }],
      connections: [],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValue({
      ...frozenProject,
      tasks: [{ ...baseTask, id: rootId, content: 'authoritative root', structureRevision: '7' }],
    } as never);
    const action = {
      id: 'legacy-frozen-action',
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [rootId],
          taskDeleteIds: [],
          connectionUpsertIds: [],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction;
    const handler = getProcessor('project:update');

    expect(await handler(action)).toBe(true);
    expect(await handler(action)).toBe(true);
    const replayIds = mockSyncService.saveProjectSmart.mock.calls.map(call => call[4] as string);
    expect(replayIds).toHaveLength(2);
    expect(replayIds[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(replayIds[1]).toBe(replayIds[0]);
  });

  it('project:update defers instead of fabricating identity when the frozen sample has neither operationId nor action id', async () => {
    const projectId = 'p-missing-identity';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const baseTask = {
      title: 'task', content: '', stage: 1, parentId: null, order: 0, rank: 500,
      status: 'active', x: 0, y: 0, createdDate: '2026-12-12T00:00:00.000Z', displayId: '1',
    };
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [{ ...baseTask, id: rootId, content: 'frozen root', structureRevision: '5' }],
      connections: [],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce({
      ...frozenProject,
      tasks: [{ ...baseTask, id: rootId, content: 'authoritative root', structureRevision: '7' }],
    } as never);

    const result = await getProcessor('project:update')({
      id: '',
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [rootId],
          taskDeleteIds: [],
          connectionUpsertIds: [],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction);

    expect(result).toEqual({
      outcome: 'defer-retry',
      error: expect.objectContaining({ code: 'SYNC_PROJECT_MIRROR_IDENTITY_PENDING' }),
    });
    expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
  });

  it('project:update defers when a frozen connection has no timestamp evidence', async () => {
    const projectId = 'p-unproven-connection';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [],
      connections: [{
        id: connectionId, source: rootId, target: rootId, projectId,
        createdDate: '2026-12-12T00:00:00.000Z',
      }],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce({
      ...frozenProject, connections: [],
    } as never);

    const result = await getProcessor('project:update')({
      id: 'action-unproven-connection',
      operationId: '00000000-0000-4000-8000-0000000000c4',
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [],
          taskDeleteIds: [],
          connectionUpsertIds: [connectionId],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction);

    expect(result).toEqual({
      outcome: 'defer-retry',
      error: expect.objectContaining({ code: 'SYNC_PROJECT_MIRROR_CONNECTION_FRESHNESS_PENDING' }),
    });
    expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
  });  it('project:update defers a no-authoritative project with an untimed connection upsert', async () => {
    const projectId = 'p-no-authoritative';
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [],
      connections: [{
        id: connectionId, source: '11111111-1111-4111-8111-111111111111',
        target: '22222222-2222-4222-8222-222222222222', projectId,
        createdDate: '2026-12-12T00:00:00.000Z',
      }],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce(undefined);

    const result = await getProcessor('project:update')({
      id: 'action-no-authoritative',
      operationId: '00000000-0000-4000-8000-0000000000d1',
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [],
          taskDeleteIds: [],
          connectionUpsertIds: [connectionId],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction);

    expect(result).toEqual({
      outcome: 'defer-retry',
      error: expect.objectContaining({ code: 'SYNC_PROJECT_MIRROR_CONNECTION_FRESHNESS_PENDING' }),
    });
    expect((result as { error?: { details?: Record<string, unknown> } }).error?.details
      && Object.keys((result as { error: { details: Record<string, unknown> } }).error.details).sort())
      .toEqual(['connectionIds', 'projectId', 'reason']);
    expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
  });

  it('project:update replays a no-authoritative project when the connection has wire time', async () => {
    const projectId = 'p-no-authoritative-timed';
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [],
      connections: [{
        id: connectionId, source: '11111111-1111-4111-8111-111111111111',
        target: '22222222-2222-4222-8222-222222222222', projectId,
        createdDate: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:01:00.000Z',
      }],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce(undefined);

    const result = await getProcessor('project:update')({
      id: 'action-no-authoritative-timed',
      operationId: '00000000-0000-4000-8000-0000000000d2',
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [],
          taskDeleteIds: [],
          connectionUpsertIds: [connectionId],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction);

    expect(result).toBe(true);
    expect(mockSyncService.saveProjectSmart).toHaveBeenCalledTimes(1);
  });

  it('project:update defers an ambiguous existing connection topology change', async () => {
    const projectId = 'p-ambiguous-connection';
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [],
      connections: [{
        id: connectionId, source: rootId, target: childId, projectId,
        createdDate: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:10:00.000Z',
      }],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce({
      ...frozenProject,
      connections: [{
        ...frozenProject.connections[0], source: childId, target: rootId,
      }],
    } as never);

    const result = await getProcessor('project:update')({
      id: 'action-ambiguous-connection',
      operationId: '00000000-0000-4000-8000-0000000000d3',
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        writePlan: {
          taskUpsertIds: [],
          taskDeleteIds: [],
          connectionUpsertIds: [connectionId],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction);

    expect(result).toEqual({
      outcome: 'defer-retry',
      error: expect.objectContaining({ code: 'SYNC_PROJECT_MIRROR_CONNECTION_FRESHNESS_PENDING' }),
    });
    expect(mockSyncService.saveProjectSmart).not.toHaveBeenCalled();
  });

  it('project:update keeps the original parent id for an unchanged deferred delete after rebase', async () => {
    const projectId = 'p-delete-parent-by-design';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const originalOperationId = '00000000-0000-4000-8000-0000000000d4';
    const baseUpdatedAt = '2026-12-12T00:04:00.000Z';
    const frozenProject = {
      id: projectId, name: 'Frozen', description: '', createdDate: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z', version: 1, syncSource: 'synced',
      tasks: [{
        id: rootId, title: 'root', content: '', stage: 1, parentId: null, order: 0, rank: 500,
        status: 'active', x: 0, y: 0, createdDate: '2026-12-12T00:00:00.000Z', displayId: '1',
        structureRevision: '5', deletedAt: '2026-12-12T00:05:00.000Z',
      }],
      connections: [],
    };
    mockProjectStateService.getProjectWithCurrentData.mockReturnValueOnce({
      ...frozenProject,
      tasks: [{ ...frozenProject.tasks[0], structureRevision: '7' }],
    } as never);

    const result = await getProcessor('project:update')({
      id: 'action-delete-parent-by-design',
      operationId: originalOperationId,
      type: 'update',
      entityType: 'project',
      entityId: projectId,
      payload: {
        project: frozenProject,
        sourceUserId: 'test-user',
        taskIdsToDelete: [rootId],
        taskDeleteBaseUpdatedAtMap: { [rootId]: baseUpdatedAt },
        writePlan: {
          taskUpsertIds: [],
          taskDeleteIds: [rootId],
          connectionUpsertIds: [],
          connectionDeleteIds: [],
          taskWriteIntents: {},
        },
      },
    } as QueuedAction);

    expect(result).toBe(true);
    const call = mockSyncService.saveProjectSmart.mock.calls[0];
    const replayProjectOperationId = call[4] as string;
    expect(replayProjectOperationId).not.toBe(originalOperationId);
    const expectedDeleteOperationId = createProjectTaskDeleteOperationId(
      originalOperationId, projectId, rootId, baseUpdatedAt,
    );
    expect(mockSyncService.deleteTask).toHaveBeenCalledWith(
      rootId, projectId, 'test-user', false, baseUpdatedAt, expectedDeleteOperationId,
    );
  });

  it('binds batched delete handoff ids to the actual subset payload', () => {
    const parentOperationId = '00000000-0000-4000-8000-0000000000d5';
    const projectId = 'p-batch-binding';
    const rootId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const baseMap = { [rootId]: '2026-12-12T00:04:00.000Z', [childId]: '2026-12-12T00:05:00.000Z' };
    const fullBatchId = createProjectTaskDeleteHandoffOperationId(
      parentOperationId, projectId, [rootId, childId], baseMap,
    );
    const subsetBatchId = createProjectTaskDeleteHandoffOperationId(
      parentOperationId, projectId, [rootId], baseMap,
    );

    expect(subsetBatchId).not.toBe(fullBatchId);
    expect(fullBatchId).toBe(createProjectTaskDeleteHandoffOperationId(
      parentOperationId, projectId, [rootId, childId], baseMap,
    ));
  });
}
