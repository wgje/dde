import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, Project, Task } from '../models';
import { TaskSyncOperationsService, TombstoneService } from '../core-bridge';
import { ProjectOfflineSnapshotService } from '../app/core/services/sync/project-offline-snapshot.service';
import {
  getProcessor,
  mockActionQueueService as processorActionQueue,
  mockAuthService as processorAuthService,
  mockProjectStateService as processorProjectState,
  mockSyncService as processorSync,
  setupActionQueueProcessorsHarness,
  type QueuedAction,
} from './action-queue-processors.spec-helpers';
import type { EnqueueParams } from './action-queue.types';
import { AuthService } from './auth.service';
import { LayoutService } from './layout.service';
import { LoggerService } from './logger.service';
import { ParkingService } from './parking.service';
import { ProjectStateService } from './project-state.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { TaskRecordTrackingService } from './task-record-tracking.service';
import {
  createTaskRecordTrackingSpecHarness,
  type TaskRecordTrackingSpecHarness,
} from './task-record-tracking.service.spec-helpers';
import { TaskStructureManifestRecoveryService } from './task-structure-manifest-recovery.service';
import { TaskTrashService } from './task-trash.service';
import { createProject, createTask } from './task-trash.service.spec-helpers';

const deletedAt = '2026-12-07T10:00:00.000Z';
const manifestDigest = 'c'.repeat(64);
const requestDigest = 'b'.repeat(64);

interface FreshDeviceFixture {
  project: Project;
  anchorId: string;
  parentId: string;
  childId: string;
  connectionId: string;
  operationId: string;
  relation: Connection;
  manifest: Record<string, unknown>;
  restoreReceipt: Record<string, unknown>;
  trashService?: TaskTrashService;
}

function createFreshDeviceFixture(): FreshDeviceFixture {
  const projectId = crypto.randomUUID();
  const anchorId = crypto.randomUUID();
  const parentId = crypto.randomUUID();
  const childId = crypto.randomUUID();
  const connectionId = crypto.randomUUID();
  const operationId = crypto.randomUUID();
  const restoreOperationId = crypto.randomUUID();
  const anchor: Task = createTask({
    id: anchorId, parentId: null, stage: 1, title: 'anchor', structureRevision: '1',
  });
  const parent: Task = createTask({
    id: parentId, parentId: anchorId, stage: null, order: 1, rank: 10000,
    x: 10, y: 20, shortId: 'P', displayId: 'P', title: 'parent', content: 'parent body',
    deletedAt, structureRevision: '8',
    deletedMeta: {
      parentId: anchorId, stage: 2, order: 1, rank: 10000, x: 10, y: 20, parkingMeta: null,
    },
  });
  const child: Task = createTask({
    id: childId, parentId: anchorId, stage: 2, order: 2, rank: 20000,
    x: 30, y: 40, shortId: 'C', displayId: 'C', title: 'child', content: 'child body',
    structureRevision: '5',
  });
  const relation: Connection = {
    id: connectionId, source: parentId, target: childId,
    title: 'keep relation', description: 'keep description',
    deletedAt, updatedAt: deletedAt, identityVersion: 1,
  };
  const project = createProject([anchor, parent, child]);
  project.id = projectId;
  project.syncSource = 'synced';
  project.connections = [relation];

  const manifest = {
    status: 'ok',
    manifest_status: 'applied',
    operation_id: operationId,
    deleted_task_id: parentId,
    project_id: projectId,
    member_count: 2,
    connection_count: 1,
    connection_manifest: [{
      connection_id: connectionId,
      pre_project_id: projectId, pre_source_id: parentId, pre_target_id: childId,
      pre_title: 'keep relation', pre_description: 'keep description',
      pre_updated_at: '2026-12-07T09:00:00.000Z', pre_deleted_at: null, pre_identity_version: 1,
      post_project_id: projectId, post_source_id: parentId, post_target_id: childId,
      post_title: 'keep relation', post_description: 'keep description',
      post_updated_at: deletedAt, post_deleted_at: deletedAt, post_identity_version: 1,
    }],
    request_digest: requestDigest,
    manifest_digest: manifestDigest,
    restore_operation_id: null,
    members: [
      {
        task_id: parentId,
        pre_revision: '7', post_revision: '8',
        pre_parent_id: anchorId, pre_stage: 2, pre_order: 1, pre_rank: 10000,
        pre_x: 10, pre_y: 20, pre_short_id: 'P', pre_deleted_at: null, pre_parking_meta: null,
        post_parent_id: anchorId, post_stage: null, post_order: 1, post_rank: 10000,
        post_x: 10, post_y: 20, post_short_id: 'P', post_deleted_at: deletedAt,
        post_parking_meta: null,
      },
      {
        task_id: childId,
        pre_revision: '4', post_revision: '5',
        pre_parent_id: parentId, pre_stage: 3, pre_order: 2, pre_rank: 20000,
        pre_x: 30, pre_y: 40, pre_short_id: 'C', pre_deleted_at: null, pre_parking_meta: null,
        post_parent_id: anchorId, post_stage: 2, post_order: 2, post_rank: 20000,
        post_x: 30, post_y: 40, post_short_id: 'C', post_deleted_at: null,
        post_parking_meta: null,
      },
    ],
  };

  const restoreReceipt = {
    status: 'applied',
    operation_id: operationId,
    restore_operation_id: restoreOperationId,
    project_id: projectId,
    manifest_digest: manifestDigest,
    restored_count: 2,
    connection_count: 1,
    restored_connection_count: 1,
    connection_ids: [connectionId],
    members: [
      { task_id: parentId, restored_revision: '9' },
      { task_id: childId, restored_revision: '6' },
    ],
  };

  return {
    project, anchorId, parentId, childId, connectionId, operationId, relation,
    manifest, restoreReceipt,
  };
}

describe('fresh-device trash -> manifest -> durable outbox -> processor', () => {
  let harness: TaskRecordTrackingSpecHarness;
  let snapshotService: ProjectOfflineSnapshotService;
  let fixture: FreshDeviceFixture;
  let owner: string;
  let project: Project;
  let manifestLookup: ReturnType<typeof vi.fn>;
  let clearTombstones: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    fixture = createFreshDeviceFixture();
    project = fixture.project;
    owner = crypto.randomUUID();
    harness = createTaskRecordTrackingSpecHarness();

    harness.mockAuthService.currentUserId.mockReturnValue(owner);
    harness.mockAuthService.peekPersistedOwnerHint.mockReturnValue(owner);
    harness.mockAuthService.captureAuthIdentityFence.mockReturnValue('auth:' + owner + ':1');
    harness.mockProjectState.activeProject.mockImplementation(() => project);
    harness.mockProjectState.getProjectsWithCurrentData.mockImplementation(() => [project]);
    harness.mockProjectState.getProjectWithCurrentData.mockImplementation((id: string) => project.id === id ? project : undefined);
    harness.mockProjectState.getTask.mockImplementation((id: string) => project.tasks.find(task => task.id === id) ?? null);
    harness.mockProjectState.captureActiveProjectOwner.mockImplementation(() => ({ projectId: project.id, generation: 1 }));
    harness.mockProjectState.isActiveProjectOwnerCurrent.mockImplementation(() => true);
    harness.mockProjectState.updateProjects.mockImplementation((fn: (projects: Project[]) => Project[]) => {
      const next = fn([project]);
      project = next[0];
      return next;
    });

    const snapshotInjector = Injector.create({ providers: [
      ProjectOfflineSnapshotService,
      { provide: AuthService, useValue: harness.mockAuthService },
      { provide: LoggerService, useValue: { category: () => harness.mockLoggerCategory } },
      { provide: SentryLazyLoaderService, useValue: { captureMessage: vi.fn(), captureException: vi.fn() } },
    ] });
    snapshotService = runInInjectionContext(snapshotInjector, () => snapshotInjector.get(ProjectOfflineSnapshotService));
    harness.mockSyncCoordinator.saveOfflineSnapshotAndWait.mockImplementation(
      (projects: Project[], userId: string) => snapshotService.saveOfflineSnapshotAndWait(projects, userId),
    );

    manifestLookup = vi.fn().mockResolvedValue({ status: 'ok', raw: fixture.manifest });
    clearTombstones = vi.fn();
    const trashInjector = Injector.create({ providers: [
      TaskTrashService,
      TaskStructureManifestRecoveryService,
      { provide: TaskSyncOperationsService, useValue: { getTaskStructureOperationForTask: manifestLookup } },
      { provide: LoggerService, useValue: { category: () => harness.mockLoggerCategory } },
      { provide: LayoutService, useValue: { rebalance: (value: Project) => value } },
      { provide: ProjectStateService, useValue: harness.mockProjectState },
      { provide: TaskRecordTrackingService, useValue: harness.service },
      { provide: AuthService, useValue: harness.mockAuthService },
      { provide: ParkingService, useValue: { handleTaskSoftDelete: vi.fn() } },
      { provide: TombstoneService, useValue: { clearLocalTombstones: clearTombstones } },
    ] });
    fixture.trashService = runInInjectionContext(trashInjector, () => trashInjector.get(TaskTrashService));
  });

  afterEach(() => {
    harness.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('recovers a generic deletedMeta snapshot, enqueues the exact plan, and settles the real processor', async () => {
    const trashService = fixture.trashService;
    if (!trashService) throw new Error('missing trash service');
    const result = await trashService.restoreTaskDurably(fixture.parentId);

    expect(manifestLookup).toHaveBeenCalledWith(project.id, fixture.parentId, undefined);
    expect(result.saved).toBe(true);
    expect(result.restoredTaskIds).toEqual(new Set([fixture.parentId, fixture.childId]));
    expect(result.restoredConnectionIds).toEqual([fixture.connectionId]);
    expect(project.tasks.find(task => task.id === fixture.parentId)).toMatchObject({
      parentId: fixture.anchorId, stage: 2, deletedAt: null, content: 'parent body',
    });
    expect(project.tasks.find(task => task.id === fixture.childId)).toMatchObject({
      parentId: fixture.parentId, stage: 3, content: 'child body',
    });
    expect(project.connections.find(connection => connection.id === fixture.connectionId)).toMatchObject({
      source: fixture.parentId, target: fixture.childId, title: 'keep relation',
      description: 'keep description', deletedAt: null,
    });

    const persisted = snapshotService.loadOfflineSnapshot({ ownerUserId: owner, allowOwnerHint: true });
    expect(persisted?.[0].tasks.find(task => task.id === fixture.childId)).toMatchObject({
      parentId: fixture.parentId,
    });
    expect(harness.mockActionQueue.enqueueDurably).toHaveBeenCalledOnce();
    const enqueue = harness.mockActionQueue.enqueueDurably.mock.calls[0]?.[0] as EnqueueParams;
    expect(enqueue).toMatchObject({
      type: 'update', entityType: 'task', entityId: fixture.parentId,
      payload: {
        projectId: project.id,
        sourceUserId: owner,
        writeIntent: 'task_structure_update',
        structureRestore: {
          operationId: fixture.operationId,
          deletedTaskId: fixture.parentId,
          connectionIds: [fixture.connectionId],
          localStructureRevisions: {
            [fixture.parentId]: '8',
            [fixture.childId]: '5',
          },
        },
      },
    });

    const restoreOperationId = (fixture.restoreReceipt as { restore_operation_id: string }).restore_operation_id;
    const queuedAction: QueuedAction = {
      ...enqueue,
      id: 'fresh-device-restore-action',
      operationId: restoreOperationId,
      timestamp: Date.now(),
      retryCount: 0,
    };
    setupActionQueueProcessorsHarness();
    processorAuthService.currentUserId.mockReturnValue(owner);
    processorProjectState.getProject.mockReturnValue({ id: project.id, syncSource: 'synced' });
    processorSync.getTaskStructureOperation.mockResolvedValueOnce({ status: 'ok', raw: fixture.manifest });
    processorSync.restoreTaskStructureOperation.mockResolvedValueOnce({
      status: 'applied', raw: fixture.restoreReceipt,
    });

    const processorResult = await getProcessor('task:update')(queuedAction, {
      leaseSignal: new AbortController().signal,
      isCurrent: () => true,
    });

    expect(processorResult).toBe(true);
    expect(processorSync.restoreTaskStructureOperation).toHaveBeenCalledWith({
      operation_id: fixture.operationId,
      restore_operation_id: restoreOperationId,
      manifest_digest: manifestDigest,
    }, expect.any(AbortSignal));
    expect(processorSync.pushTask).not.toHaveBeenCalled();
    expect(processorActionQueue.markActionSyncedRemotely).toHaveBeenCalledWith(queuedAction.id);
  }, 20000);
});
