import { ConflictHandoffContendedError } from './action-queue-held-action.controller';
import { Injector, runInInjectionContext } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectDataService,
  ProjectDeleteCoordinatorService,
  ProjectSaveFlightCoordinatorService,
  RetryQueueService,
  TaskSyncOperationsService,
} from '../core-bridge';
import type { Connection, Project, Task } from '../models';
import {
  createProjectConnectionUpsertOperationId,
  createProjectTaskDeleteBatchOperationId,
  createProjectTaskUpsertOperationId,
} from './project-operation-child-operation-id';
import { createProjectConflictHandoffReservationId, isCanonicalProjectConflictHandoffAction } from './project-operation-conflict-retry-settlement.controller';
import { ProjectConflictDirectSyncService } from './project-conflict-direct-sync.service';
import { ActionQueueProjectProcessorsService } from './action-queue-project-processors.service';
import { ActionQueueService } from './action-queue.service';
import type { LocalHandoffIdentity } from './action-queue-held-action.controller';
import { ActionQueueSyncWriterLeaseService } from './action-queue-sync-writer-lease.service';
import type { ProjectPayload, QueuedAction } from './action-queue.types';
import { AuthService } from './auth.service';
import {
  ConflictStorageService,
  createProjectConflictRecordFingerprint,
  type ConflictRecord,
} from './conflict-storage.service';
import { SyncRpcClientService, type SyncRpcResult } from './sync-rpc-client.service';
import { SyncWriterLeaseService, type LeaseHandle } from './sync-writer-lease.service';
import { UserSessionService } from './user-session.service';
import { LoggerService } from './logger.service';
import { ProjectStateService } from './project-state.service';
import { ToastService } from './toast.service';
import { SyncStateService } from '../app/core/services/sync/sync-state.service';

describe('ProjectConflictDirectSyncService', () => {
  const calls: string[] = [];
  const rpc = {
    matchesProjectWriteState: vi.fn(() => false),
    upsertProject: vi.fn(async () => applied()),
    upsertTask: vi.fn(async ({ task }: { task: Task }) => {
      calls.push(`task:${task.id}`);
      return applied();
    }),
    deleteTasks: vi.fn(async () => applied()),
    upsertConnection: vi.fn(async ({ connection }: { connection: Connection }) => {
      calls.push(`connection:${connection.id}`);
      return applied();
    }),
  };
  let service: ProjectConflictDirectSyncService;

  function clearActionQueue() {
    return {
      getProjectPendingWriteState: vi.fn(() => 'clear' as const),
      getPendingActionsForProject: vi.fn(() => [] as QueuedAction[]),
    };
  }

  function structuralKeepChildrenAction(taskId = 'task-a', connectionId = 'connection-a'): QueuedAction {
    return {
      id: 'structural-action', operationId: 'structural-operation',
      type: 'delete', entityType: 'task', entityId: taskId,
      payload: {
        taskId, projectId: 'project-a', sourceUserId: 'owner-a',
        structureKeepChildren: {
          version: 1, kind: 'keep-children', projectId: 'project-a', deletedTaskId: taskId,
          members: [{ taskId, pre: {}, post: {} }],
          connectionIds: [connectionId],
        },
      },
    } as unknown as QueuedAction;
  }

  function createServiceWithQueue(queue: unknown): ProjectConflictDirectSyncService {
    const injector = Injector.create({ providers: [
      ProjectConflictDirectSyncService,
      { provide: SyncRpcClientService, useValue: rpc },
      { provide: ActionQueueService, useValue: queue },
      { provide: ConflictStorageService, useValue: {} },
      { provide: AuthService, useValue: {
        currentUserId: () => 'owner-a',
        captureAuthIdentityFence: () => 'fence-a',
      } },
      { provide: UserSessionService, useValue: { isSessionContextCurrent: () => true } },
      { provide: SyncWriterLeaseService, useValue: {} },
    ] });
    return runInInjectionContext(injector, () => injector.get(ProjectConflictDirectSyncService));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    rpc.upsertProject.mockImplementation(async () => {
      calls.push('project');
      return applied();
    });
    rpc.upsertTask.mockImplementation(async ({ task }) => {
      calls.push(`task:${task.id}`);
      return applied();
    });
    rpc.deleteTasks.mockImplementation(async () => {
      calls.push('delete');
      return applied();
    });
    rpc.upsertConnection.mockImplementation(async ({ connection }) => {
      calls.push(`connection:${connection.id}`);
      return applied();
    });
    const injector = Injector.create({
      providers: [
        ProjectConflictDirectSyncService,
        { provide: SyncRpcClientService, useValue: rpc },
        { provide: ActionQueueService, useValue: clearActionQueue() },
        { provide: ConflictStorageService, useValue: {} },
        { provide: AuthService, useValue: {
          currentUserId: () => 'owner-a',
          captureAuthIdentityFence: () => 'fence-a',
        } },
        { provide: UserSessionService, useValue: {
          isSessionContextCurrent: (generation: number, userId: string) =>
            generation === 4 && userId === 'owner-a',
        } },
        { provide: SyncWriterLeaseService, useValue: {} },
      ],
    });
    service = runInInjectionContext(injector, () => injector.get(ProjectConflictDirectSyncService));
  });

  it('uses deterministic A child IDs and dependency-safe route order', async () => {
    const abortController = new AbortController();
    const input = request(abortController.signal);

    const result = await service.execute(input);

    expect(result.status).toBe('applied');
    expect(calls).toEqual(['project', 'task:task-a', 'task:task-b', 'delete', 'connection:connection-a']);
    expect(rpc.upsertProject).toHaveBeenCalledWith(expect.objectContaining({
      operationId: input.operationId,
      abortSignal: abortController.signal,
    }));
    expect(rpc.upsertTask).toHaveBeenNthCalledWith(1, expect.objectContaining({
      operationId: createProjectTaskUpsertOperationId(input.operationId, input.resolvedProject.id, input.resolvedProject.tasks[0]),
      abortSignal: abortController.signal,
    }));
    expect(rpc.deleteTasks).toHaveBeenCalledWith(expect.objectContaining({
      operationId: createProjectTaskDeleteBatchOperationId(
        input.operationId, input.resolvedProject.id, input.taskIdsToDelete,
        input.taskDeleteBaseUpdatedAtMap,
      ),
      abortSignal: abortController.signal,
    }));
    expect(rpc.upsertConnection).toHaveBeenCalledWith(expect.objectContaining({
      operationId: createProjectConnectionUpsertOperationId(
        input.operationId, input.resolvedProject.id, input.resolvedProject.connections[0],
      ),
      abortSignal: abortController.signal,
    }));
  });

  it('confirms an already converged durable decision from a fresh owner-scoped read after stale rejection', async () => {
    const input = request(new AbortController().signal);
    const confirmedProject = structuredClone(input.resolvedProject);
    confirmedProject.updatedAt = '2026-12-04T01:40:49.781Z';
    confirmedProject.tasks[0].updatedAt = confirmedProject.updatedAt;
    rpc.upsertTask.mockResolvedValueOnce({ status: 'remote-newer', reason: 'stale_task_payload', remoteUpdatedAt: '2026-07-29T00:01:00.000Z', raw: {} });
    const loader = { loadFullProjectOptimized: vi.fn(async () => confirmedProject) };
    const matches = vi.fn(() => true);
    const injector = Injector.create({ providers: [ProjectConflictDirectSyncService,
      { provide: SyncRpcClientService, useValue: { ...rpc, matchesProjectWriteState: matches } },
      { provide: ProjectDataService, useValue: loader },
      { provide: ActionQueueService, useValue: clearActionQueue() }, { provide: ConflictStorageService, useValue: {} },
      { provide: AuthService, useValue: { currentUserId: () => 'owner-a', captureAuthIdentityFence: () => 'fence-a' } },
      { provide: UserSessionService, useValue: { isSessionContextCurrent: () => true } },
      { provide: SyncWriterLeaseService, useValue: {} },
    ] });
    const subject = injector.get(ProjectConflictDirectSyncService);
    await expect(subject.execute(input)).resolves.toEqual({ status: 'applied', confirmedProject });
    expect(loader.loadFullProjectOptimized).toHaveBeenCalledWith('project-a', 'owner-a');
    expect(matches).toHaveBeenCalledWith(input.resolvedProject, confirmedProject, 'owner-a', input.taskIdsToDelete);
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });

  it.each(['different', 'unavailable', 'owner-changed', 'aborted', 'unauthorized', 'stale-read', 'missing-clock'])(
    'retains the durable decision if fresh confirmation is %s', async scenario => {
      const abort = new AbortController(); const input = request(abort.signal);
      let owner = 'owner-a';
      const rejection: SyncRpcResult = scenario === 'unauthorized'
        ? { status: 'unauthorized', reason: 'operation_id_payload_mismatch', raw: {} }
        : { status: 'remote-newer', reason: 'stale_task_payload', remoteUpdatedAt: '2026-07-29T00:01:00.000Z', raw: {} };
      if (scenario === 'stale-read') rejection.remoteUpdatedAt = '2026-12-04T01:40:49.781Z';
      if (scenario === 'missing-clock') delete rejection.remoteUpdatedAt;
      rpc.upsertTask.mockResolvedValueOnce(rejection);
      const loader = { loadFullProjectOptimized: vi.fn(async () => {
        if (scenario === 'owner-changed') owner = 'owner-b';
        if (scenario === 'aborted') abort.abort();
        return scenario === 'unavailable' ? null : input.resolvedProject;
      }) };
      const matches = vi.fn(() => scenario !== 'different');
      const injector = Injector.create({ providers: [ProjectConflictDirectSyncService,
        { provide: SyncRpcClientService, useValue: { ...rpc, matchesProjectWriteState: matches } },
        { provide: ProjectDataService, useValue: loader },
        { provide: ActionQueueService, useValue: clearActionQueue() }, { provide: ConflictStorageService, useValue: {} },
        { provide: AuthService, useValue: { currentUserId: () => owner, captureAuthIdentityFence: () => 'fence-a' } },
        { provide: UserSessionService, useValue: { isSessionContextCurrent: () => true } },
        { provide: SyncWriterLeaseService, useValue: {} },
      ] });
      const result = await injector.get(ProjectConflictDirectSyncService).execute(input);
      expect(result.status).toBe(['owner-changed', 'aborted'].includes(scenario) ? 'aborted' : 'conflict');
      if (scenario === 'unauthorized') expect(loader.loadFullProjectOptimized).not.toHaveBeenCalled();
      expect(rpc.deleteTasks).not.toHaveBeenCalled();
      expect(rpc.upsertConnection).not.toHaveBeenCalled();
    });

  it('stops the graph with a conflict when the task RPC reports a remote tombstone', async () => {
    rpc.upsertTask.mockResolvedValueOnce({
      status: 'remote-newer', reason: 'remote-tombstone',
      remoteUpdatedAt: '2026-12-14T00:01:00.000Z', raw: {},
    });

    const result = await service.execute(request(new AbortController().signal));

    expect(result).toEqual({
      status: 'conflict',
      result: expect.objectContaining({ status: 'remote-newer', reason: 'remote-tombstone' }),
    });
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });

  it('does not treat an applied stale no-op as a completed conflict decision', async () => {
    rpc.upsertProject.mockResolvedValueOnce({
      status: 'applied',
      stalePayload: true,
      serverUpdatedAt: '2026-12-14T00:01:00.000Z',
      raw: { status: 'applied', stale_payload: true },
    });

    const result = await service.execute(request(new AbortController().signal));

    expect(result.status).toBe('conflict');
    expect(rpc.upsertTask).not.toHaveBeenCalled();
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });
  it('stops later child routes after a stale task no-op', async () => {
    rpc.upsertTask.mockResolvedValueOnce({
      status: 'applied',
      stalePayload: true,
      serverUpdatedAt: '2026-12-14T00:01:00.000Z',
      raw: { status: 'applied', stale_payload: true },
    });

    const result = await service.execute(request(new AbortController().signal));

    expect(result.status).toBe('conflict');
    expect(rpc.upsertTask).toHaveBeenCalledOnce();
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });
  it('accepts a stale acknowledgement only after the selected graph is proven in a fresh read', async () => {
    const input = request(new AbortController().signal);
    const confirmedProject = structuredClone(input.resolvedProject);
    confirmedProject.updatedAt = '2026-12-14T00:01:00.000Z';
    for (const task of confirmedProject.tasks) task.updatedAt = confirmedProject.updatedAt;
    for (const connection of confirmedProject.connections) connection.updatedAt = confirmedProject.updatedAt;
    rpc.upsertProject.mockResolvedValueOnce({
      status: 'applied',
      stalePayload: true,
      serverUpdatedAt: confirmedProject.updatedAt,
      raw: { status: 'applied', stale_payload: true },
    });
    const loader = { loadFullProjectOptimized: vi.fn(async () => confirmedProject) };
    const matches = vi.fn(() => true);
    const injector = Injector.create({ providers: [ProjectConflictDirectSyncService,
      { provide: SyncRpcClientService, useValue: { ...rpc, matchesProjectWriteState: matches } },
      { provide: ProjectDataService, useValue: loader },
      { provide: ActionQueueService, useValue: {
        getProjectPendingWriteState: () => 'clear', getPendingActionsForProject: () => [],
      } }, { provide: ConflictStorageService, useValue: {} },
      { provide: AuthService, useValue: { currentUserId: () => 'owner-a', captureAuthIdentityFence: () => 'fence-a' } },
      { provide: UserSessionService, useValue: { isSessionContextCurrent: () => true } },
      { provide: SyncWriterLeaseService, useValue: {} },
    ] });
    const subject = injector.get(ProjectConflictDirectSyncService);

    await expect(subject.execute(input)).resolves.toEqual({ status: 'applied', confirmedProject });

    expect(loader.loadFullProjectOptimized).toHaveBeenCalledWith('project-a', 'owner-a');
    expect(matches).toHaveBeenCalledWith(input.resolvedProject, confirmedProject, 'owner-a', input.taskIdsToDelete);
    expect(rpc.upsertTask).not.toHaveBeenCalled();
  });
  it('stops all child routes after project conflict', async () => {
    rpc.upsertProject.mockResolvedValueOnce(conflict());

    const result = await service.execute(request(new AbortController().signal));

    expect(result.status).toBe('conflict');
    expect(rpc.upsertTask).not.toHaveBeenCalled();
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });

  it('stops deletes and connections after task conflict', async () => {
    rpc.upsertTask.mockResolvedValueOnce(conflict());

    const result = await service.execute(request(new AbortController().signal));

    expect(result.status).toBe('conflict');
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });

  it('treats skipped task deletion as partial and suppresses connections', async () => {
    rpc.deleteTasks.mockResolvedValueOnce({ ...applied(), skippedIds: ['task-delete'] });

    const result = await service.execute(request(new AbortController().signal));

    expect(result).toEqual(expect.objectContaining({ status: 'partial', skippedIds: ['task-delete'] }));
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });

  it('fails closed before the first route when the lease signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await service.execute(request(controller.signal));

    expect(result.status).toBe('aborted');
    expect(rpc.upsertProject).not.toHaveBeenCalled();
  });

  it('replays canonical activated A with its exact operation identity and granted signal', async () => {
    const controller = new AbortController();
    const input = activatedReplayRequest(controller.signal);

    await expect(service.executeActivatedHandoff(input)).resolves.toEqual({ status: 'applied' });

    expect(rpc.upsertProject).toHaveBeenCalledWith(expect.objectContaining({
      operationId: input.action.operationId,
      project: input.action.payload.project,
      abortSignal: controller.signal,
    }));
  });

  it('returns review-required for an activated handoff rejected by a remote tombstone', async () => {
    const input = activatedReplayRequest(new AbortController().signal);
    rpc.upsertTask.mockResolvedValueOnce({
      status: 'remote-newer', reason: 'remote-tombstone',
      remoteUpdatedAt: '2026-12-14T00:01:00.000Z', raw: {},
    });

    await expect(service.executeActivatedHandoff(input))
      .resolves.toEqual({ status: 'review-required', reason: 'remote-tombstone' });

    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });

  it('snapshots canonical activated payload and CAS inputs before the first awaited route', async () => {
    const projectGate = deferred<SyncRpcResult>();
    rpc.upsertProject.mockReturnValueOnce(projectGate.promise);
    const input = activatedReplayRequest(new AbortController().signal);
    const canonicalProject = structuredClone(input.action.payload.project);
    const canonicalDeleteMap = structuredClone(input.action.payload.taskDeleteBaseUpdatedAtMap!);
    const canonicalRemote = structuredClone(
      input.action.payload.conflictHandoff!.conflictRecord.remoteProject!,
    );
    const processing = service.executeActivatedHandoff(input);
    await vi.waitFor(() => expect(rpc.upsertProject).toHaveBeenCalledOnce());

    input.action.payload.project.tasks[0].title = 'drifted-task';
    input.action.payload.project.tasks.push(task('task-drift'));
    input.action.payload.taskIdsToDelete!.push('task-drift');
    input.action.payload.taskDeleteBaseUpdatedAtMap!['task-delete'] = 'drifted-cas';
    input.action.payload.conflictHandoff!.conflictRecord.remoteProject!.tasks[0].updatedAt = 'drifted-base';
    projectGate.resolve(applied());
    await expect(processing).resolves.toEqual({ status: 'applied' });

    expect(rpc.upsertTask).toHaveBeenCalledTimes(canonicalProject.tasks.length);
    expect(rpc.upsertTask).toHaveBeenNthCalledWith(1, expect.objectContaining({
      task: canonicalProject.tasks[0],
      baseUpdatedAt: canonicalRemote.tasks[0].updatedAt,
      operationId: createProjectTaskUpsertOperationId(
        input.action.operationId, canonicalProject.id, canonicalProject.tasks[0],
      ),
    }));
    expect(rpc.deleteTasks).toHaveBeenCalledWith(expect.objectContaining({
      taskIds: ['task-delete'], baseUpdatedAtMap: canonicalDeleteMap,
    }));
  });

  it('rejects malformed activated handoff evidence before any raw RPC', async () => {
    const input = activatedReplayRequest(new AbortController().signal);
    input.action.payload = { project: input.action.payload.project, sourceUserId: 'owner-a' };

    await expect(service.executeActivatedHandoff(input)).resolves.toEqual({ status: 'aborted' });

    expect(rpc.upsertProject).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['mismatched', 'reservation-from-another-operation'],
  ])('rejects an %s activated reservation before any raw RPC', async (_label, reservationId) => {
    const input = activatedReplayRequest(new AbortController().signal);
    input.action.localHandoff = {
      ...input.action.localHandoff!,
      reservationId,
    };

    await expect(service.executeActivatedHandoff(input)).resolves.toEqual({ status: 'aborted' });

    expect(rpc.upsertProject).not.toHaveBeenCalled();
  });

  it('rejects a separately persisted remote baseline from another project before any raw RPC', async () => {
    const input = activatedReplayRequest(new AbortController().signal);
    input.action.payload.conflictHandoff!.remoteProject = project({ id: 'another-project' });
    const handoff = input.action.localHandoff!;
    handoff.payloadDigest = stableStringify(input.action.payload);
    handoff.reservationId = createProjectConflictHandoffReservationId(
      input.action.operationId, handoff.payloadDigest, handoff.conflictFingerprint,
    );
    await expect(service.executeActivatedHandoff(input)).resolves.toEqual({ status: 'aborted' });
    expect(rpc.upsertProject).not.toHaveBeenCalled();
    expect(rpc.upsertTask).not.toHaveBeenCalled();
  });
  it('rejects an activated handoff missing its canonical reservation before any raw RPC', async () => {
    const input = activatedReplayRequest(new AbortController().signal);
    delete input.action.localHandoff!.reservationId;

    await expect(service.executeActivatedHandoff(input)).resolves.toEqual({ status: 'aborted' });

    expect(rpc.upsertProject).not.toHaveBeenCalled();
  });

  it('registered project:update reaches the real direct preflight for missing reservation evidence', async () => {
    const leaseController = new AbortController();
    const input = activatedReplayRequest(leaseController.signal);
    delete input.action.localHandoff!.reservationId;
    const registerProcessor = vi.fn();
    const publicSave = vi.fn();
    const taskDelete = vi.fn();
    const reserve = vi.fn();
    const snapshot = vi.fn();
    const publish = vi.fn();
    const clearConflict = vi.fn();
    const remove = vi.fn();
    const queue = {
      registerProcessor,
      setProjectConflictHandoffRecoveryRequester: vi.fn(),
      subscribeToOwnerStorageLoadStateChanges: vi.fn(() => vi.fn()),
      getCurrentOwnerStorageLoadState: vi.fn(() => 'loading'),
      pendingActions: vi.fn(() => []),
      getCurrentQueueViewGeneration: vi.fn(() => 1),
      getProjectMutationViewGeneration: vi.fn(() => 0),
      isQueueViewCurrent: vi.fn(() => true),
      getPendingActionsForProject: vi.fn(() => []),
      deferRetry: vi.fn(error => ({ outcome: 'defer-retry' as const, error })),
      failRetry: vi.fn(error => ({ outcome: 'defer-retry' as const, error })),
      removeCompletedLocalHandoffStrictlyForOwner: remove,
    };
    const injector = Injector.create({ providers: [
      ActionQueueProjectProcessorsService,
      { provide: ActionQueueService, useValue: queue },
      { provide: ActionQueueSyncWriterLeaseService, useValue: { acquire: vi.fn() } },
      { provide: LoggerService, useValue: { category: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }) } },
      { provide: TaskSyncOperationsService, useValue: { deleteTask: taskDelete } },
      { provide: ProjectSaveFlightCoordinatorService, useValue: { save: publicSave } },
      { provide: ProjectDeleteCoordinatorService, useValue: {} },
      { provide: ProjectDataService, useValue: { saveOfflineSnapshotAndWait: snapshot } },
      { provide: RetryQueueService, useValue: {} },
      { provide: ProjectStateService, useValue: { getProject: vi.fn(() => undefined), getProjectsWithCurrentData: () => [], updateProjects: publish } },
      { provide: AuthService, useValue: { currentUserId: () => 'owner-a', captureAuthIdentityFence: () => 'fence-a' } },
      { provide: UserSessionService, useValue: { getCurrentSessionGeneration: () => 4, isSessionContextCurrent: () => true } },
      { provide: ConflictStorageService, useValue: { reserveProjectConflictLocalHandoff: reserve, deleteCompletedProjectConflictLocalHandoff: clearConflict } },
      { provide: ToastService, useValue: {} },
      { provide: ProjectConflictDirectSyncService, useValue: service },
    ] });
    const processors = runInInjectionContext(injector, () => injector.get(ActionQueueProjectProcessorsService));
    processors.setupProcessors();
    const processor = registerProcessor.mock.calls.find(call => call[0] === 'project:update')?.[1];
    if (!processor) throw new Error('Missing registered project:update processor');

    const result = await processor(input.action, { leaseSignal: leaseController.signal });

    expect(result).toEqual(expect.objectContaining({ outcome: 'defer-retry' }));
    for (const effect of [rpc.upsertProject, rpc.upsertTask, rpc.deleteTasks, rpc.upsertConnection,
      publicSave, taskDelete, reserve, snapshot, publish, clearConflict, remove]) expect(effect).not.toHaveBeenCalled();
  });
  it('defers the whole direct graph before any write when a structural fence is pending', async () => {
    const pendingActions: QueuedAction[] = [structuralKeepChildrenAction('task-b')];
    const subject = createServiceWithQueue({
      getProjectPendingWriteState: () => 'pending',
      getPendingActionsForProject: () => pendingActions,
    });

    const result = await subject.execute(request(new AbortController().signal));

    expect(result).toEqual({ status: 'fence-pending' });
    expect(rpc.upsertProject).not.toHaveBeenCalled();
    expect(rpc.upsertTask).not.toHaveBeenCalled();
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });

  it('defers on unknown queue state instead of assuming the fence is clear', async () => {
    const subject = createServiceWithQueue({});

    const result = await subject.execute(request(new AbortController().signal));

    expect(result).toEqual({ status: 'fence-pending' });
    expect(rpc.upsertProject).not.toHaveBeenCalled();
  });

  it('re-reads the fence after the project write and stops before task routes', async () => {
    const pendingActions: QueuedAction[] = [];
    let pendingState: 'pending' | 'clear' = 'clear';
    const subject = createServiceWithQueue({
      getProjectPendingWriteState: () => pendingState,
      getPendingActionsForProject: () => pendingActions,
    });
    rpc.upsertProject.mockImplementationOnce(async () => {
      pendingActions.push(structuralKeepChildrenAction('task-a'));
      pendingState = 'pending';
      return applied();
    });

    const result = await subject.execute(request(new AbortController().signal));

    expect(result).toEqual({ status: 'fence-pending' });
    expect(rpc.upsertProject).toHaveBeenCalledOnce();
    expect(rpc.upsertTask).not.toHaveBeenCalled();
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });

  it('re-reads the fence between task writes and stops the remaining graph', async () => {
    const pendingActions: QueuedAction[] = [];
    let pendingState: 'pending' | 'clear' = 'clear';
    const subject = createServiceWithQueue({
      getProjectPendingWriteState: () => pendingState,
      getPendingActionsForProject: () => pendingActions,
    });
    rpc.upsertTask.mockImplementationOnce(async ({ task }) => {
      calls.push(`task:${task.id}`);
      pendingActions.push(structuralKeepChildrenAction('task-b'));
      pendingState = 'pending';
      return applied();
    });

    const result = await subject.execute(request(new AbortController().signal));

    expect(result).toEqual({ status: 'fence-pending' });
    expect(rpc.upsertTask).toHaveBeenCalledOnce();
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
  });
});

describe('ProjectConflictDirectSyncService durable handoff', () => {
  const owner = { userId: 'owner-a', generation: 4, authFence: 'fence-a' };
  const rpc = {
    matchesProjectWriteState: vi.fn(() => false),
    upsertProject: vi.fn(async () => applied()),
    upsertTask: vi.fn(async () => applied()),
    deleteTasks: vi.fn(async () => applied()),
    upsertConnection: vi.fn(async () => applied()),
  };
  const actionQueue = {
    enqueueHeldDurablyForOwner: vi.fn(),
    transitionLocalHandoffStrictlyForOwner: vi.fn(),
    activateLocalHandoffStrictlyForOwner: vi.fn(),
    moveToDeadLetterDurablyForOwner: vi.fn(),
    processQueue: vi.fn(),
    getProjectPendingWriteState: vi.fn(() => 'clear' as const),
    getPendingActionsForProject: vi.fn(() => [] as QueuedAction[]),
  };
  const conflictStorage = {
    persistProjectConflictLocalHandoffRequirement: vi.fn(),
    reserveProjectConflictLocalHandoff: vi.fn(),
    getConflict: vi.fn(),
    saveConflict: vi.fn(),
    supersedeStaleProjectConflictLocalHandoff: vi.fn(),
  };
  const projectData = { loadFullProjectOptimized: vi.fn() };
  const syncState = { setConflict: vi.fn() };
  const auth = {
    currentUserId: vi.fn((): string | null => owner.userId),
    captureAuthIdentityFence: vi.fn(() => owner.authFence),
  };
  const session = {
    currentUserId: vi.fn((): string => owner.userId),
    getCurrentSessionGeneration: vi.fn(() => owner.generation),
    isSessionContextCurrent: vi.fn((generation: number, userId: string) =>
      generation === owner.generation && userId === owner.userId),
  };
  const writerLease = { requestLease: vi.fn() };
  const settlement = vi.fn();
  let service: ProjectConflictDirectSyncService;
  let durableAction: QueuedAction | null = null;

  function clearActionQueue() {
    return {
      getProjectPendingWriteState: vi.fn(() => 'clear' as const),
      getPendingActionsForProject: vi.fn(() => [] as QueuedAction[]),
    };
  }

  function structuralKeepChildrenAction(taskId = 'task-a', connectionId = 'connection-a'): QueuedAction {
    return {
      id: 'structural-action', operationId: 'structural-operation',
      type: 'delete', entityType: 'task', entityId: taskId,
      payload: {
        taskId, projectId: 'project-a', sourceUserId: 'owner-a',
        structureKeepChildren: {
          version: 1, kind: 'keep-children', projectId: 'project-a', deletedTaskId: taskId,
          members: [{ taskId, pre: {}, post: {} }],
          connectionIds: [connectionId],
        },
      },
    } as unknown as QueuedAction;
  }

  function createServiceWithQueue(queue: unknown): ProjectConflictDirectSyncService {
    const injector = Injector.create({ providers: [
      ProjectConflictDirectSyncService,
      { provide: SyncRpcClientService, useValue: rpc },
      { provide: ActionQueueService, useValue: queue },
      { provide: ConflictStorageService, useValue: {} },
      { provide: AuthService, useValue: {
        currentUserId: () => 'owner-a',
        captureAuthIdentityFence: () => 'fence-a',
      } },
      { provide: UserSessionService, useValue: { isSessionContextCurrent: () => true } },
      { provide: SyncWriterLeaseService, useValue: {} },
    ] });
    return runInInjectionContext(injector, () => injector.get(ProjectConflictDirectSyncService));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    owner.userId = 'owner-a';
    owner.generation = 4;
    owner.authFence = 'fence-a';
    durableAction = null;
    actionQueue.enqueueHeldDurablyForOwner.mockImplementation(async (_ownerUserId, action, seed) => {
      const operationId = action.operationId ?? '11111111-1111-4111-8111-111111111111';
      durableAction = {
        ...action, id: 'action-a', operationId, timestamp: 1, retryCount: 0, syncState: 'held',
        localHandoff: seed ? {
          kind: 'resolved-project-conflict', state: 'required', ownerUserId: 'owner-a',
          projectId: seed.projectId, actionId: 'action-a', operationId,
          payloadDigest: seed.payloadDigest, conflictFingerprint: seed.conflictFingerprint,
        } : undefined,
      } as QueuedAction;
      return { actionId: 'action-a', operationId };
    });
    actionQueue.activateLocalHandoffStrictlyForOwner.mockImplementation(async input => ({
      status: 'committed' as const, action: handoffMutationAction(input, 'reserved', 'pending_sync'),
    }));
    actionQueue.transitionLocalHandoffStrictlyForOwner.mockImplementation(async input => ({
      status: 'committed' as const, action: handoffMutationAction(input, input.nextState, 'held'),
    }));
    actionQueue.processQueue.mockResolvedValue(undefined);
    actionQueue.getPendingActionsForProject.mockImplementation(() => durableAction ? [durableAction] : []);
    actionQueue.moveToDeadLetterDurablyForOwner.mockResolvedValue('dead-letter');
    conflictStorage.getConflict.mockResolvedValue(null);
    conflictStorage.saveConflict.mockResolvedValue(true);
    conflictStorage.supersedeStaleProjectConflictLocalHandoff.mockResolvedValue({ status: 'committed' });
    conflictStorage.persistProjectConflictLocalHandoffRequirement.mockResolvedValue({ status: 'committed' });
    conflictStorage.reserveProjectConflictLocalHandoff.mockImplementation(async input => ({
      status: 'committed' as const, reservationId: input.reservationId,
    }));
    writerLease.requestLease.mockResolvedValue(lease());
    settlement.mockResolvedValue('complete');
    const injector = Injector.create({ providers: [
      ProjectConflictDirectSyncService,
      { provide: SyncRpcClientService, useValue: rpc },
      { provide: ActionQueueService, useValue: actionQueue },
      { provide: ConflictStorageService, useValue: conflictStorage },
      { provide: ProjectDataService, useValue: projectData },
      { provide: SyncStateService, useValue: syncState },
      { provide: AuthService, useValue: auth },
      { provide: UserSessionService, useValue: session },
      { provide: SyncWriterLeaseService, useValue: writerLease },
    ] });
    service = runInInjectionContext(injector, () => injector.get(ProjectConflictDirectSyncService));
  });

  it('reports a competing durable handoff separately from storage failure without RPC or settlement', async () => {
    actionQueue.enqueueHeldDurablyForOwner.mockRejectedValueOnce(new ConflictHandoffContendedError());
    await expect(service.executeDurably(durableRequest(), settlement)).resolves.toEqual({ status: 'contended' });
    expect(rpc.upsertProject).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
  });

  it('uses the canonical held receipt through lease, RPC and strict settlement', async () => {
    const result = await service.executeDurably(durableRequest(), settlement);

    expect(result).toEqual({ status: 'complete' });
    expect(actionQueue.enqueueHeldDurablyForOwner).toHaveBeenCalledWith(
      'owner-a', expect.objectContaining({ type: 'update', entityId: 'project-a' }), expect.any(Object),
    );
    expect(actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1]?.operationId)
      .toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(writerLease.requestLease).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'owner-a', projectId: 'project-a',
    }));
    const operationId = actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1]?.operationId;
    expect(rpc.upsertProject).toHaveBeenCalledWith(expect.objectContaining({
      operationId,
    }));
    expect(settlement).toHaveBeenCalledWith(expect.objectContaining({
      actionId: 'action-a', operationId,
      ownerUserId: 'owner-a', sessionGeneration: 4, authFence: 'fence-a',
    }), expect.any(Function));
  });

  it('does not settle a durable decision when the project RPC reports a stale no-op', async () => {
    rpc.upsertProject.mockResolvedValueOnce({
      status: 'applied', stalePayload: true,
      serverUpdatedAt: '2026-12-14T00:01:00.000Z',
      raw: { status: 'applied', stale_payload: true },
    });

    await expect(service.executeDurably(durableRequest(), settlement))
      .resolves.toEqual({ status: 'deferred' });

    expect(settlement).not.toHaveBeenCalled();
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
    expect(actionQueue.moveToDeadLetterDurablyForOwner).not.toHaveBeenCalled();
  });
  it('does not activate or settle a remote-tombstone durable handoff', async () => {
    rpc.upsertTask.mockResolvedValueOnce({
      status: 'remote-newer', reason: 'remote-tombstone',
      remoteUpdatedAt: '2026-12-14T00:01:00.000Z', raw: {},
    });

    await expect(service.executeDurably(durableRequestWithRoutes(), settlement))
      .resolves.toEqual({ status: 'review-required', reason: 'remote-tombstone' });

    expect(settlement).not.toHaveBeenCalled();
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
    expect(actionQueue.moveToDeadLetterDurablyForOwner).not.toHaveBeenCalled();
  });

  it('does not supersede a durable handoff for a non-stale RPC conflict', async () => {
    rpc.upsertProject.mockResolvedValueOnce({
      status: 'unauthorized',
      raw: {},
    });

    await expect(service.executeDurably(durableRequest(), settlement))
      .resolves.toEqual({ status: 'deferred' });

    expect(settlement).not.toHaveBeenCalled();
    expect(conflictStorage.supersedeStaleProjectConflictLocalHandoff).not.toHaveBeenCalled();
    expect(actionQueue.moveToDeadLetterDurablyForOwner).not.toHaveBeenCalled();
  });
  it('refreshes both conflict sides after stale rejection and stops replaying the old durable decision', async () => {
    const input = durableRequest();
    const freshRemoteProject = project({
      name: 'Fresh remote version', version: 8, updatedAt: '2026-12-14T00:02:00.000Z', tasks: [], connections: [],
    });
    projectData.loadFullProjectOptimized.mockResolvedValue(freshRemoteProject);
    conflictStorage.getConflict.mockImplementation(async () => durableAction?.localHandoff ? {
      ...input.conflictRecord,
      ownerUserId: 'owner-a',
      localHandoff: durableAction.localHandoff,
    } : null);
    rpc.upsertProject.mockResolvedValueOnce({
      status: 'remote-newer', reason: 'stale_project_payload',
      remoteUpdatedAt: '2026-12-14T00:01:00.000Z', raw: {},
    });

    const result = await service.executeDurably(input, settlement);
    expect(projectData.loadFullProjectOptimized).toHaveBeenCalledWith('project-a', 'owner-a');
    expect(conflictStorage.supersedeStaleProjectConflictLocalHandoff).toHaveBeenCalled();
    expect(result).toEqual({ status: 'review-required', reason: 'stale-decision' });

    expect(settlement).not.toHaveBeenCalled();
    expect(projectData.loadFullProjectOptimized).toHaveBeenCalledWith('project-a', 'owner-a');
    expect(conflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-a', ownerUserId: 'owner-a', remoteProject: freshRemoteProject,
      localProject: input.resolvedProject, remoteSnapshotFresh: true, acknowledged: false,
      historicalConflictSnapshots: [expect.objectContaining({
        localProject: input.conflictRecord.localProject,
        remoteProject: input.conflictRecord.remoteProject,
      })],
    }));
    expect(syncState.setConflict).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-a', local: input.resolvedProject, remote: freshRemoteProject, remoteSnapshotFresh: true,
    }));
    expect(conflictStorage.supersedeStaleProjectConflictLocalHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerUserId: 'owner-a',
        projectId: 'project-a',
        operationId: expect.any(String),
        reason: 'stale_project_payload',
        decisionGeneration: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        ),
      }),
    );
    expect(actionQueue.transitionLocalHandoffStrictlyForOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedState: 'required',
        nextState: 'complete',
        staleRejectionReason: 'stale_project_payload',
      }),
    );
    expect(actionQueue.moveToDeadLetterDurablyForOwner).toHaveBeenCalledWith(
      'owner-a', expect.objectContaining({ localHandoff: expect.objectContaining({ state: 'complete' }) }),
      expect.stringContaining('远端基线更新被替换'), expect.any(Function),
    );
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
  });

  it('fails closed when the retired payload cannot be durably archived', async () => {
    const input = durableRequest();
    const freshRemoteProject = project({
      name: 'Fresh remote version', version: 8, updatedAt: '2026-12-14T00:02:00.000Z', tasks: [], connections: [],
    });
    projectData.loadFullProjectOptimized.mockResolvedValue(freshRemoteProject);
    conflictStorage.getConflict.mockImplementation(async () => durableAction?.localHandoff ? {
      ...input.conflictRecord, ownerUserId: 'owner-a', localHandoff: durableAction.localHandoff,
    } : null);
    actionQueue.moveToDeadLetterDurablyForOwner.mockResolvedValueOnce('persistence-failed');
    rpc.upsertProject.mockResolvedValueOnce({
      status: 'remote-newer', reason: 'stale_project_payload',
      remoteUpdatedAt: '2026-12-14T00:01:00.000Z', raw: {},
    });

    await expect(service.executeDurably(input, settlement)).resolves.toEqual({ status: 'deferred' });

    expect(actionQueue.transitionLocalHandoffStrictlyForOwner).toHaveBeenCalledWith(expect.objectContaining({
      nextState: 'complete', staleRejectionReason: 'stale_project_payload',
    }));
    expect(actionQueue.moveToDeadLetterDurablyForOwner).toHaveBeenCalledOnce();
    expect(conflictStorage.saveConflict).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
    expect(actionQueue.getPendingActionsForProject).toHaveReturnedWith([expect.objectContaining({
      id: 'action-a', operationId: expect.any(String),
    })]);
  });

  it('does not replay a retired operation while archive recovery is pending', async () => {
    const requestInput = activatedReplayRequest(new AbortController().signal);
    const action = requestInput.action;
    const handoff = action.localHandoff!;
    conflictStorage.getConflict.mockResolvedValue({
      ...action.payload.conflictHandoff!.conflictRecord,
      retiredLocalHandoffs: [{
        ownerUserId: 'owner-a', projectId: action.entityId, actionId: action.id,
        operationId: action.operationId, payloadDigest: handoff.payloadDigest,
        conflictFingerprint: handoff.conflictFingerprint, reservationId: handoff.reservationId!,
      }],
    });
    actionQueue.getPendingActionsForProject.mockReturnValue([action]);
    actionQueue.moveToDeadLetterDurablyForOwner.mockResolvedValueOnce('persistence-failed');

    await expect(service.executeActivatedHandoff(requestInput)).resolves.toEqual({
      status: 'review-required', reason: 'archive-pending',
    });

    expect(rpc.upsertProject).not.toHaveBeenCalled();
    expect(rpc.upsertTask).not.toHaveBeenCalled();
    expect(actionQueue.moveToDeadLetterDurablyForOwner).toHaveBeenCalledOnce();
  });
  it('settles confirmed cloud timestamps without mutating the canonical persisted operation payload', async () => {
    const input = durableRequestWithRoutes();
    const confirmedProject = structuredClone(input.resolvedProject);
    confirmedProject.updatedAt = '2026-12-04T01:40:49.781Z';
    vi.spyOn(service, 'execute').mockResolvedValueOnce({ status: 'applied', confirmedProject });
    await expect(service.executeDurably(input, settlement)).resolves.toEqual({ status: 'complete' });
    expect(settlement).toHaveBeenCalledWith(expect.objectContaining({ resolvedProject: confirmedProject }), expect.any(Function));
    const persisted = actionQueue.enqueueHeldDurablyForOwner.mock.calls[0][1];
    expect(persisted.payload.project).toEqual(input.resolvedProject);
    expect(persisted.payload.project.updatedAt).not.toBe(confirmedProject.updatedAt);
  });

  it('rejects a memory-only lease and activates durable A without cloud effects', async () => {
    writerLease.requestLease.mockResolvedValueOnce(lease('memory-only'));

    await expect(service.executeDurably(durableRequest(), settlement))
      .resolves.toEqual({ status: 'deferred' });

    expect(rpc.upsertProject).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
    expect(conflictStorage.reserveProjectConflictLocalHandoff).toHaveBeenCalledOnce();
    expect(actionQueue.transitionLocalHandoffStrictlyForOwner).toHaveBeenCalledWith(
      expect.objectContaining({ expectedState: 'required', nextState: 'reserved' }),
    );
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).toHaveBeenCalledOnce();
    expect(conflictStorage.reserveProjectConflictLocalHandoff.mock.invocationCallOrder[0])
      .toBeLessThan(actionQueue.transitionLocalHandoffStrictlyForOwner.mock.invocationCallOrder[0]);
    expect(actionQueue.transitionLocalHandoffStrictlyForOwner.mock.invocationCallOrder[0])
      .toBeLessThan(actionQueue.activateLocalHandoffStrictlyForOwner.mock.invocationCallOrder[0]);
    expect(actionQueue.processQueue).toHaveBeenCalledOnce();
  });

  it.each([
    ['missing', 'memory-only'], ['missing', 'network'],
    ['stale', 'memory-only'], ['stale', 'network'],
  ] as const)('replays the newly fetched remote baseline after %s evidence and %s fallback', async (storedSnapshot, fallback) => {
    const original = durableRequestWithRoutes();
    const freshRemoteProject = project({
      updatedAt: '2026-12-01T10:00:00.123456Z',
      tasks: original.remoteProject.tasks.map(item => ({
        ...item, updatedAt: `2026-12-01T10:00:0${item.id === 'task-a' ? 1 : 2}.123456Z`,
      })),
      connections: original.remoteProject.connections.map(item => ({
        ...item, updatedAt: '2026-12-01T10:00:03.123456Z',
      })),
    });
    const conflictRecord: ConflictRecord = {
      ...original.conflictRecord,
      remoteProject: storedSnapshot === 'stale' ? original.remoteProject : undefined,
      remoteSnapshotFresh: storedSnapshot === 'stale',
    };
    if (storedSnapshot === 'missing') delete conflictRecord.remoteProject;
    const input = { ...original, remoteProject: freshRemoteProject, conflictRecord };
    if (fallback === 'memory-only') writerLease.requestLease.mockResolvedValueOnce(lease('memory-only'));
    else rpc.upsertProject.mockRejectedValueOnce(new Error('temporary network failure'));

    await expect(service.executeDurably(input, settlement)).resolves.toEqual({ status: 'deferred' });

    const persisted = actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1];
    const activated = await actionQueue.activateLocalHandoffStrictlyForOwner.mock.results[0]?.value;
    const reloadedAction: QueuedAction<ProjectPayload> = JSON.parse(JSON.stringify({
      ...activated.action, ...persisted, timestamp: 1, retryCount: 0,
    }));
    expect(isCanonicalProjectConflictHandoffAction(reloadedAction, 'owner-a')).toBe(true);
    expect(reloadedAction.payload.conflictHandoff?.conflictRecord).toEqual(conflictRecord);
    expect(reloadedAction.localHandoff?.conflictFingerprint)
      .toBe(createProjectConflictRecordFingerprint(conflictRecord));
    rpc.upsertProject.mockClear();
    rpc.upsertTask.mockClear();
    rpc.upsertConnection.mockClear();

    await expect(service.executeActivatedHandoff({
      action: reloadedAction, ownerUserId: 'owner-a', sessionGeneration: 4,
      authFence: 'fence-a', abortSignal: new AbortController().signal,
    })).resolves.toEqual({ status: 'applied' });

    expect(rpc.upsertProject).toHaveBeenCalledWith(expect.objectContaining({
      baseUpdatedAt: freshRemoteProject.updatedAt,
    }));
    for (const remoteTask of freshRemoteProject.tasks) {
      expect(rpc.upsertTask).toHaveBeenCalledWith(expect.objectContaining({
        task: expect.objectContaining({ id: remoteTask.id }), baseUpdatedAt: remoteTask.updatedAt,
      }));
    }
    expect(rpc.upsertConnection).toHaveBeenCalledWith(expect.objectContaining({
      baseUpdatedAt: freshRemoteProject.connections[0].updatedAt,
    }));
  });

  it('uses the same held operation identity when the same conflict handoff is retried', async () => {
    const request = durableRequest();
    await service.executeDurably(request, settlement);
    await service.executeDurably(request, settlement);

    const firstAction = actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1];
    const secondAction = actionQueue.enqueueHeldDurablyForOwner.mock.calls[1]?.[1];
    expect(firstAction?.operationId).toBeDefined();
    expect(secondAction?.operationId).toBe(firstAction?.operationId);
  });
  it('derives a new operation identity when a superseded decision generation is changed', async () => {
    const first = durableRequest();
    const second = {
      ...first,
      conflictRecord: { ...first.conflictRecord, decisionGeneration: 'decision-generation-2' },
    };

    await expect(service.executeDurably(first, settlement)).resolves.toEqual({ status: 'complete' });
    await expect(service.executeDurably(second, settlement)).resolves.toEqual({ status: 'complete' });

    const firstOperationId = actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1]?.operationId;
    const secondOperationId = actionQueue.enqueueHeldDurablyForOwner.mock.calls[1]?.[1]?.operationId;
    expect(firstOperationId).toBeDefined();
    expect(secondOperationId).toBeDefined();
    expect(secondOperationId).not.toBe(firstOperationId);
  });
  it('keeps an explicitly absent resolution baseline absent instead of reviving stored evidence', async () => {
    const original = durableRequestWithRoutes();
    writerLease.requestLease.mockResolvedValueOnce(lease('memory-only'));
    await service.executeDurably({ ...original, remoteProject: undefined }, settlement);
    const persisted = actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1];
    const activated = await actionQueue.activateLocalHandoffStrictlyForOwner.mock.results[0]?.value;
    const reloadedAction: QueuedAction<ProjectPayload> = JSON.parse(JSON.stringify({
      ...activated.action, ...persisted, timestamp: 1, retryCount: 0,
    }));
    expect(reloadedAction.payload.conflictHandoff?.remoteProject).toBeNull();
    await expect(service.executeActivatedHandoff({
      action: reloadedAction, ownerUserId: 'owner-a', sessionGeneration: 4,
      authFence: 'fence-a', abortSignal: new AbortController().signal,
    })).resolves.toEqual({ status: 'applied' });
    expect(rpc.upsertProject).toHaveBeenCalledWith(expect.objectContaining({ baseUpdatedAt: null }));
    expect(rpc.upsertTask).toHaveBeenCalledWith(expect.objectContaining({ baseUpdatedAt: null }));
    expect(rpc.upsertConnection).toHaveBeenCalledWith(expect.objectContaining({ baseUpdatedAt: null }));
  });
  it('A to B after held persistence leaves A held with zero later effects', async () => {
    const held = deferred<{ actionId: string; operationId: string } | null>();
    actionQueue.enqueueHeldDurablyForOwner.mockReturnValueOnce(held.promise);

    const resultPromise = service.executeDurably(durableRequest(), settlement);
    owner.userId = 'owner-b';
    owner.generation = 5;
    owner.authFence = 'fence-b';
    held.resolve({ actionId: 'action-a', operationId: '11111111-1111-4111-8111-111111111111' });

    await expect(resultPromise).resolves.toEqual({ status: 'stale' });
    expect(conflictStorage.persistProjectConflictLocalHandoffRequirement).not.toHaveBeenCalled();
    expect(writerLease.requestLease).not.toHaveBeenCalled();
    expect(rpc.upsertProject).not.toHaveBeenCalled();
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
  });

  it.each([
    ['A to B to A', () => {
      owner.userId = 'owner-b'; owner.generation = 5; owner.authFence = 'fence-b';
      owner.userId = 'owner-a';
    }],
    ['same-owner relogin', () => {
      owner.generation = 5; owner.authFence = 'fence-relogin';
    }],
  ])('%s after held persistence leaves A held with zero later effects', async (_label, changeIdentity) => {
    const held = deferred<{ actionId: string; operationId: string } | null>();
    actionQueue.enqueueHeldDurablyForOwner.mockReturnValueOnce(held.promise);

    const resultPromise = service.executeDurably(durableRequest(), settlement);
    changeIdentity();
    held.resolve({ actionId: 'action-a', operationId: '11111111-1111-4111-8111-111111111111' });

    await expect(resultPromise).resolves.toEqual({ status: 'stale' });
    expect(conflictStorage.persistProjectConflictLocalHandoffRequirement).not.toHaveBeenCalled();
    expect(writerLease.requestLease).not.toHaveBeenCalled();
    expect(rpc.upsertProject).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
  });

  it.each([
    ['owner', () => { owner.userId = 'owner-b'; }],
    ['session generation', () => { owner.generation = 5; }],
    ['opaque Auth fence', () => { owner.authFence = 'fence-relogin'; }],
  ])('%s drift after project await suppresses all child routes', async (_label, drift) => {
    const projectResult = deferred<SyncRpcResult>();
    const input = durableRequestWithRoutes();
    rpc.upsertProject.mockReturnValueOnce(projectResult.promise);

    const resultPromise = service.executeDurably(input, settlement);
    await vi.waitFor(() => expect(rpc.upsertProject).toHaveBeenCalledOnce());
    drift();
    projectResult.resolve(applied());

    await expect(resultPromise).resolves.toEqual({ status: 'stale' });
    const operationId = actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1]?.operationId;
    expect(rpc.upsertProject).toHaveBeenCalledWith(expect.objectContaining({
      operationId,
    }));
    expect(rpc.upsertTask).not.toHaveBeenCalled();
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
    expect(actionQueue.processQueue).not.toHaveBeenCalled();
  });

  it('opaque Auth drift after task await suppresses later tasks, deletes and connections', async () => {
    const taskResult = deferred<SyncRpcResult>();
    const input = durableRequestWithRoutes();
    rpc.upsertTask.mockReturnValueOnce(taskResult.promise);

    const resultPromise = service.executeDurably(input, settlement);
    await vi.waitFor(() => expect(rpc.upsertTask).toHaveBeenCalledOnce());
    owner.authFence = 'fence-relogin';
    taskResult.resolve(applied());

    await expect(resultPromise).resolves.toEqual({ status: 'stale' });
    expect(rpc.upsertTask).toHaveBeenCalledWith(expect.objectContaining({
      operationId: createProjectTaskUpsertOperationId(
        actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1]?.operationId ?? '',
        input.resolvedProject.id,
        input.resolvedProject.tasks[0],
      ),
    }));
    expect(rpc.upsertTask).toHaveBeenCalledOnce();
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
    expect(actionQueue.processQueue).not.toHaveBeenCalled();
  });

  it('session drift after delete await suppresses connection routes', async () => {
    const deleteResult = deferred<SyncRpcResult>();
    const input = durableRequestWithRoutes();
    rpc.deleteTasks.mockReturnValueOnce(deleteResult.promise);

    const resultPromise = service.executeDurably(input, settlement);
    await vi.waitFor(() => expect(rpc.deleteTasks).toHaveBeenCalledOnce());
    owner.generation = 5;
    deleteResult.resolve(applied());

    await expect(resultPromise).resolves.toEqual({ status: 'stale' });
    expect(rpc.deleteTasks).toHaveBeenCalledWith(expect.objectContaining({
      operationId: createProjectTaskDeleteBatchOperationId(
        actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1]?.operationId ?? '',
        input.resolvedProject.id,
        input.taskIdsToDelete,
        input.taskDeleteBaseUpdatedAtMap,
      ),
    }));
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
    expect(actionQueue.processQueue).not.toHaveBeenCalled();
  });

  it('background mode returns queued after handoff evidence and before remote completion', async () => {
    const remote = deferred<SyncRpcResult>();
    rpc.upsertProject.mockReturnValueOnce(remote.promise);

    await expect(service.executeDurably({ ...durableRequest(), background: true }, settlement))
      .resolves.toEqual({ status: 'queued' });

    expect(conflictStorage.persistProjectConflictLocalHandoffRequirement).toHaveBeenCalledOnce();
    expect(rpc.upsertProject).toHaveBeenCalledOnce();
    expect(settlement).not.toHaveBeenCalled();
    remote.resolve(applied());
    await vi.waitFor(() => expect(settlement).toHaveBeenCalledOnce());
  });

  it('lease loss during RPC suppresses settlement and local publication', async () => {
    const controller = new AbortController();
    const remote = deferred<SyncRpcResult>();
    writerLease.requestLease.mockResolvedValueOnce(lease('idb-lease', controller));
    rpc.upsertProject.mockReturnValueOnce(remote.promise);

    const resultPromise = service.executeDurably(durableRequestWithRoutes(), settlement);
    await vi.waitFor(() => expect(rpc.upsertProject).toHaveBeenCalledOnce());
    controller.abort();
    remote.resolve(applied());

    await expect(resultPromise).resolves.toEqual({ status: 'stale' });
    expect(rpc.upsertTask).not.toHaveBeenCalled();
    expect(rpc.deleteTasks).not.toHaveBeenCalled();
    expect(rpc.upsertConnection).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
  });

  it('activates exact A and schedules normal replay once when settlement requests retry', async () => {
    settlement.mockResolvedValueOnce('retry');

    await expect(service.executeDurably(durableRequest(), settlement))
      .resolves.toEqual({ status: 'deferred' });

    const operationId = actionQueue.enqueueHeldDurablyForOwner.mock.calls[0]?.[1]?.operationId;
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerUserId: 'owner-a', projectId: 'project-a', actionId: 'action-a',
        operationId,
      }),
    );
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).toHaveBeenCalledOnce();
    expect(actionQueue.processQueue).toHaveBeenCalledOnce();
  });
  it('retains A when settlement retry cannot restore conflict reservation', async () => {
    settlement.mockResolvedValueOnce('retry');
    conflictStorage.reserveProjectConflictLocalHandoff.mockResolvedValueOnce({ status: 'missing' });
    await expect(service.executeDurably(durableRequest(), settlement)).resolves.toEqual({ status: 'deferred' });
    expect(actionQueue.transitionLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
    expect(actionQueue.processQueue).not.toHaveBeenCalled();
  });

  it('leaves A held when settlement retry becomes stale', async () => {
    settlement.mockImplementationOnce(async () => {
      owner.authFence = 'fence-relogin';
      return 'retry';
    });

    await expect(service.executeDurably(durableRequest(), settlement))
      .resolves.toEqual({ status: 'stale' });

    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
    expect(actionQueue.processQueue).not.toHaveBeenCalled();
  });

  it.each(['storage-failed', 'identity-mismatch'] as const)(
    'leaves A held when settlement retry activation returns %s',
    async status => {
      settlement.mockResolvedValueOnce('retry');
      actionQueue.activateLocalHandoffStrictlyForOwner.mockResolvedValueOnce({ status });

      await expect(service.executeDurably(durableRequest(), settlement))
        .resolves.toEqual({ status: 'deferred' });

      expect(actionQueue.activateLocalHandoffStrictlyForOwner).toHaveBeenCalledOnce();
      expect(actionQueue.processQueue).not.toHaveBeenCalled();
    },
  );

  it('leaves A held when settlement retry activation rejects', async () => {
    settlement.mockResolvedValueOnce('retry');
    actionQueue.activateLocalHandoffStrictlyForOwner.mockRejectedValueOnce(
      new Error('activation unavailable'),
    );

    await expect(service.executeDurably(durableRequest(), settlement))
      .resolves.toEqual({ status: 'deferred' });

    expect(actionQueue.activateLocalHandoffStrictlyForOwner).toHaveBeenCalledOnce();
    expect(actionQueue.processQueue).not.toHaveBeenCalled();
  });

  it('lease loss inside settlement invalidates its nested fence and returns stale', async () => {
    const controller = new AbortController();
    writerLease.requestLease.mockResolvedValueOnce(lease('idb-lease', controller));
    settlement.mockImplementationOnce(async (_input, isCurrent: () => boolean) => {
      expect(isCurrent()).toBe(true);
      controller.abort();
      expect(isCurrent()).toBe(false);
      return 'stale';
    });

    await expect(service.executeDurably(durableRequest(), settlement))
      .resolves.toEqual({ status: 'stale' });

    expect(settlement).toHaveBeenCalledOnce();
    expect(actionQueue.activateLocalHandoffStrictlyForOwner).not.toHaveBeenCalled();
  });
});

function durableRequest() {
  const resolvedProject = project({ id: 'project-a', tasks: [], connections: [] });
  const remoteProject = project({ id: 'project-a', tasks: [], connections: [], version: 3 });
  const conflictRecord: ConflictRecord = {
    projectId: 'project-a', ownerUserId: 'owner-a', localProject: resolvedProject,
    remoteProject, remoteSnapshotFresh: true, conflictedAt: '2026-07-29T00:00:00.000Z',
    localVersion: 4, remoteVersion: 3, reason: 'version_mismatch', acknowledged: false,
  };
  return {
    resolvedProject, remoteProject, ownerUserId: 'owner-a', sessionGeneration: 4,
    authFence: 'fence-a', conflictRecord, taskIdsToDelete: [], taskDeleteBaseUpdatedAtMap: {},
    background: false,
  };
}

function durableRequestWithRoutes() {
  const resolvedProject = project();
  const remoteProject = project({
    tasks: resolvedProject.tasks.map(item => ({ ...item, updatedAt: `base-${item.id}` })),
    connections: resolvedProject.connections.map(item => ({ ...item, updatedAt: `base-${item.id}` })),
    version: 3,
  });
  const input = durableRequest();
  return {
    ...input,
    resolvedProject,
    remoteProject,
    conflictRecord: {
      ...input.conflictRecord,
      localProject: resolvedProject,
      remoteProject,
    },
    taskIdsToDelete: ['task-delete'],
    taskDeleteBaseUpdatedAtMap: { 'task-delete': '2026-07-29T00:00:00.000Z' },
  };
}

function lease(
  mode: LeaseHandle['mode'] = 'idb-lease',
  controller = new AbortController(),
): LeaseHandle {
  return {
    mode, signal: controller.signal, tabId: 'tab-a', lockName: 'lease-a', release: vi.fn(),
  };
}

function handoffMutationAction(
  input: LocalHandoffIdentity,
  state: NonNullable<QueuedAction['localHandoff']>['state'],
  syncState: QueuedAction['syncState'],
): QueuedAction {
  return {
    id: input.actionId, operationId: input.operationId, syncState,
    localHandoff: {
      kind: 'resolved-project-conflict', state,
      ownerUserId: input.ownerUserId, projectId: input.projectId,
      actionId: input.actionId, operationId: input.operationId,
      payloadDigest: input.payloadDigest, conflictFingerprint: input.conflictFingerprint,
      reservationId: input.reservationId,
    },
  } as QueuedAction;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function request(abortSignal: AbortSignal) {
  const resolvedProject = project();
  return {
    resolvedProject,
    remoteProject: project({
      tasks: resolvedProject.tasks.map(task => ({ ...task, updatedAt: `base-${task.id}` })),
      connections: resolvedProject.connections.map(connection => ({ ...connection, updatedAt: `base-${connection.id}` })),
    }),
    ownerUserId: 'owner-a',
    sessionGeneration: 4,
    authFence: 'fence-a',
    operationId: '11111111-1111-4111-8111-111111111111',
    taskIdsToDelete: ['task-delete'],
    taskDeleteBaseUpdatedAtMap: { 'task-delete': '2026-07-29T00:00:00.000Z' },
    abortSignal,
  };
}

function activatedReplayRequest(abortSignal: AbortSignal) {
  const resolvedProject = project();
  const conflictRecord: ConflictRecord = {
    projectId: resolvedProject.id, ownerUserId: 'owner-a', localProject: resolvedProject,
    remoteProject: project({ version: 3 }), remoteSnapshotFresh: true,
    conflictedAt: '2026-07-29T00:00:00.000Z', localVersion: 5, remoteVersion: 3,
    reason: 'version_mismatch', acknowledged: false,
  };
  const payload: ProjectPayload = {
    project: resolvedProject, sourceUserId: 'owner-a', taskIdsToDelete: ['task-delete'],
    taskDeleteBaseUpdatedAtMap: { 'task-delete': '2026-07-29T00:00:00.000Z' },
    conflictHandoff: { conflictRecord },
  };
  const operationId = '11111111-1111-4111-8111-111111111111';
  const payloadDigest = stableStringify(payload);
  const conflictFingerprint = createProjectConflictRecordFingerprint(conflictRecord);
  const action: QueuedAction<ProjectPayload> = {
    id: 'action-a', operationId,
    type: 'update', entityType: 'project', entityId: resolvedProject.id,
    payload, timestamp: 1, syncState: 'syncing', retryCount: 0,
    localHandoff: {
      kind: 'resolved-project-conflict', state: 'reserved', ownerUserId: 'owner-a',
      projectId: resolvedProject.id, actionId: 'action-a',
      operationId, payloadDigest, conflictFingerprint,
      reservationId: createProjectConflictHandoffReservationId(
        operationId, payloadDigest, conflictFingerprint,
      ),
    },
  };
  return {
    action, ownerUserId: 'owner-a', sessionGeneration: 4,
    authFence: 'fence-a', abortSignal,
  };
}

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'project-a', name: 'Resolved', description: '',
    createdDate: '2026-07-29T00:00:00.000Z',
    updatedAt: '2026-07-29T00:01:00.000Z', version: 5,
    tasks: [task('task-a'), task('task-b')],
    connections: [connection('connection-a')],
    ...overrides,
  };
}

function task(id: string): Task {
  return {
    id, title: id, content: '', stage: 1, parentId: null, order: 1, rank: 1000,
    status: 'active', x: 0, y: 0, createdDate: '2026-07-29T00:00:00.000Z',
    updatedAt: '2026-07-29T00:01:00.000Z', displayId: id,
  };
}

function connection(id: string): Connection {
  return {
    id, source: 'task-a', target: 'task-b',
    updatedAt: '2026-07-29T00:01:00.000Z',
  };
}

function applied(): SyncRpcResult {
  return { status: 'applied', raw: {} };
}

function conflict(): SyncRpcResult {
  return { status: 'remote-newer', raw: {} };
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort()
      .map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}
