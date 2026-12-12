import '@angular/compiler';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSaveFlightCoordinatorService, SyncStateService, TaskSyncOperationsService } from '../core-bridge';
import type { Connection, Project, Task } from '../models';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { BlackBoxSyncService } from './black-box-sync.service';
import { ChangeTrackerService } from './change-tracker.service';
import { ClockSyncService } from './clock-sync.service';
import { ConflictDetectionService } from './conflict-detection.service';
import { ConflictResolutionService } from './conflict-resolution.service';
import { ConflictStorageService } from './conflict-storage.service';
import { LayoutService } from './layout.service';
import { validateAndFixTree } from './layout-integrity.helpers';
import { LoggerService } from './logger.service';
import { ProjectConflictDirectSyncService } from './project-conflict-direct-sync.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { SyncRpcClientService, type SyncRpcResult } from './sync-rpc-client.service';
import { SyncWriterLeaseService } from './sync-writer-lease.service';
import { ToastService } from './toast.service';
import { UserSessionService } from './user-session.service';

const OLD = '2026-12-01T09:00:00.000Z';
const REMOTE = '2026-12-01T10:00:00.000Z';
const DECISION = '2026-12-01T10:05:00.000Z';

function task(id: string, updatedAt: string, title = 'local title'): Task {
  return { id, title, content: `${title} content`, stage: 0, parentId: null,
    order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: id,
    createdDate: OLD, updatedAt, deletedAt: null };
}

function project(updatedAt: string, name = 'local project'): Project {
  return { id: 'project-a', name, description: name, createdDate: OLD, updatedAt,
    version: 34, tasks: [task('task-a', updatedAt), task('task-b', updatedAt)],
    connections: [{ id: 'connection-a', source: 'task-a', target: 'task-b',
      title: name, updatedAt }] };
}

function createHarness(remote: Project) {
  // Match the production SQL: payload updatedAt takes priority over base_updated_at.
  const classify = (entity: { updatedAt?: string }, baseline: string | null, existing?: { updatedAt?: string }): SyncRpcResult => {
    const localTime = Date.parse(entity.updatedAt ?? baseline ?? '');
    const remoteTime = Date.parse(existing?.updatedAt ?? '');
    return Number.isFinite(remoteTime) && (!Number.isFinite(localTime) || remoteTime > localTime + 1000)
      ? { status: 'remote-newer', remoteUpdatedAt: existing?.updatedAt, raw: {} }
      : { status: 'applied', raw: {} };
  };
  const rpc = {
    upsertProject: vi.fn(async (input: { project: Project; baseUpdatedAt: string | null }) =>
      classify(input.project, input.baseUpdatedAt, remote)),
    upsertTask: vi.fn(async (input: { task: Task; baseUpdatedAt: string | null }) =>
      classify(input.task, input.baseUpdatedAt, remote.tasks.find(item => item.id === input.task.id))),
    upsertConnection: vi.fn(async (input: { connection: Connection; baseUpdatedAt: string | null }) =>
      classify(input.connection, input.baseUpdatedAt, remote.connections.find(item => item.id === input.connection.id))),
    deleteTasks: vi.fn(async (): Promise<SyncRpcResult> => ({ status: 'applied', raw: {} })),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [
    ConflictResolutionService, ConflictDetectionService, ProjectConflictDirectSyncService,
    { provide: SyncStateService, useValue: { syncState: signal({ hasConflict: true }), update: vi.fn() } },
    { provide: TaskSyncOperationsService, useValue: { getTombstoneIdsWithStatus: vi.fn(async () => ({
      ids: new Set<string>(), fromRemote: true, localCacheOnly: false, timestamp: Date.now(),
    })) } },
    { provide: ProjectSaveFlightCoordinatorService, useValue: {} },
    { provide: LayoutService, useValue: { validateAndFixTree: (value: Project) => validateAndFixTree(value, { stageBase: () => 0, warn: () => undefined }),
      rebalance: (value: Project) => value } },
    { provide: ToastService, useValue: { success: vi.fn(), info: vi.fn(), warning: vi.fn() } },
    { provide: LoggerService, useValue: { category: () => logger } },
    { provide: ChangeTrackerService, useValue: { getLockedFields: () => [] } },
    { provide: SentryLazyLoaderService, useValue: { captureMessage: vi.fn(), captureException: vi.fn() } },
    { provide: BlackBoxSyncService, useValue: {} },
    { provide: ClockSyncService, useValue: { getEstimatedServerTime: () => new Date(DECISION) } },
    { provide: SyncRpcClientService, useValue: rpc },
    {
      provide: ActionQueueService,
      useValue: {
        // Normal baseline writes: explicit owner snapshot, no pending structural plan.
        getProjectPendingWriteState: () => 'clear' as const,
        getPendingActionsForProject: () => [],
      },
    },
    { provide: ConflictStorageService, useValue: {} },
    { provide: AuthService, useValue: { currentUserId: () => 'owner-a', captureAuthIdentityFence: () => 'fence-a' } },
    { provide: UserSessionService, useValue: { isSessionContextCurrent: () => true } },
    { provide: SyncWriterLeaseService, useValue: {} },
  ] });
  return runInInjectionContext(injector, () => ({
    resolution: injector.get(ConflictResolutionService),
    direct: injector.get(ProjectConflictDirectSyncService), rpc,
  }));
}

async function send(harness: ReturnType<typeof createHarness>, resolvedProject: Project, remoteProject: Project) {
  return harness.direct.execute({ resolvedProject, remoteProject,
    ownerUserId: 'owner-a', sessionGeneration: 4, authFence: 'fence-a',
    operationId: 'dbca742e-bca8-4a89-804b-61431b8bd4b8',
    taskIdsToDelete: [], taskDeleteBaseUpdatedAtMap: {}, abortSignal: new AbortController().signal });
}

describe('explicit conflict choices through production-shaped LWW writes', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(DECISION)); });
  afterEach(() => { vi.useRealTimers(); });

  it('turns whole-project local choice into a new project, task and connection write without changing source evidence', async () => {
    const local = project(OLD);
    const remote = project(REMOTE, 'remote project');
    const before = structuredClone({ local, remote });
    const harness = createHarness(remote);
    const result = await harness.resolution.resolveConflict(local.id, 'local', local, remote);
    if (!result.ok) throw new Error(result.error.message);

    expect(await send(harness, result.value, remote)).toEqual({ status: 'applied' });
    expect(result.value.updatedAt).toBe(DECISION);
    expect(result.value.tasks.map(item => item.updatedAt)).toEqual([DECISION, DECISION]);
    expect(result.value.connections[0].updatedAt).toBe(DECISION);
    expect(result.value.tasks.map(item => item.id)).toEqual(local.tasks.map(item => item.id));
    expect(result.value.tasks[0].content).toBe(local.tasks[0].content);
    expect(result.value.connections[0].title).toBe(local.connections[0].title);
    expect({ local, remote }).toEqual(before);
  });

  it('replays the new prepared payload unchanged, even after the clock advances', async () => {
    const local = project(OLD);
    const remote = project(REMOTE, 'remote project');
    const harness = createHarness(remote);
    const result = await harness.resolution.resolveConflict(local.id, 'local', local, remote);
    if (!result.ok) throw new Error(result.error.message);
    const prepared = structuredClone(result.value);
    expect(await send(harness, prepared, remote)).toEqual({ status: 'applied' });
    vi.setSystemTime(new Date('2026-12-02T10:05:00.000Z'));
    expect(await send(harness, prepared, remote)).toEqual({ status: 'applied' });
    const writes = harness.rpc.upsertProject.mock.calls.map(([input]) => ({ project: input.project, baseline: input.baseUpdatedAt }));
    expect(writes[0]).toEqual(writes[1]);
    expect(harness.rpc.upsertProject).toHaveBeenCalledTimes(2);
    expect(prepared).toEqual(result.value);
  });

  it('refreshes an explicitly selected local task but preserves the selected remote task baseline', async () => {
    const local = project(OLD);
    const remote = project(REMOTE, 'remote project');
    remote.tasks[1] = { ...remote.tasks[1], title: 'remote-selected task', content: 'keep remote bytes' };
    const before = structuredClone({ local, remote });
    const harness = createHarness(remote);
    const result = await harness.resolution.resolveConflictWithPlan(local.id, {
      taskChoices: { 'task-a': 'local', 'task-b': 'remote' }, appliedBy: 'user',
    }, local, remote);
    if (!result.ok) throw new Error(result.error.message);

    expect(await send(harness, result.value, remote)).toEqual({ status: 'applied' });
    expect(result.value.tasks.find(item => item.id === 'task-a')).toMatchObject({ title: local.tasks[0].title, updatedAt: DECISION });
    expect(result.value.tasks.find(item => item.id === 'task-b')).toEqual(remote.tasks[1]);
    expect({ local, remote }).toEqual(before);
  });

  it('uses estimated server time for a new local decision when device time is behind', async () => {
    vi.setSystemTime(new Date('2026-12-01T08:00:00.000Z'));
    const local = project(OLD);
    const remote = project(REMOTE, 'remote project');
    const harness = createHarness(remote);
    const result = await harness.resolution.resolveConflict(local.id, 'local', local, remote);
    if (!result.ok) throw new Error(result.error.message);
    expect(await send(harness, result.value, remote)).toEqual({ status: 'applied' });
    expect(result.value.tasks[0].updatedAt).toBe(DECISION);
  });

  it('bases a new decision on the latest observed entity timestamp when it exceeds the estimated clock', async () => {
    const local = project(OLD);
    const remote = project(REMOTE, 'remote project');
    remote.tasks[0].updatedAt = '2026-12-01T10:07:00.000Z';
    remote.connections[0].updatedAt = '2026-12-01T10:08:00.000Z';
    const harness = createHarness(remote);
    const result = await harness.resolution.resolveConflict(local.id, 'local', local, remote);
    if (!result.ok) throw new Error(result.error.message);
    expect(await send(harness, result.value, remote)).toEqual({ status: 'applied' });
    expect(result.value.tasks[0].updatedAt).toBe(remote.tasks[0].updatedAt);
    expect(result.value.connections[0].updatedAt).toBe(remote.connections[0].updatedAt);
  });

  it('does not convert choosing old local content into implicit restoration of a remote tombstone', async () => {
    const local = project(OLD);
    const remote = project(REMOTE, 'remote project');
    remote.tasks[0].deletedAt = REMOTE;
    remote.connections[0].deletedAt = REMOTE;
    const before = structuredClone({ local, remote });
    const harness = createHarness(remote);
    const result = await harness.resolution.resolveConflict(local.id, 'local', local, remote);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.tasks[0].updatedAt).toBe(OLD);
    expect(result.value.connections[0].updatedAt).toBe(OLD);
    expect((await send(harness, result.value, remote)).status).toBe('conflict');
    expect({ local, remote }).toEqual(before);
  });
  it('keeps cloud-selected entities and their timestamps unchanged', async () => {
    const local = project(OLD);
    const remote = project(REMOTE, 'remote project');
    const harness = createHarness(remote);
    const result = await harness.resolution.resolveConflict(local.id, 'remote', local, remote);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value).toEqual(remote);
    expect(await send(harness, result.value, remote)).toEqual({ status: 'applied' });
  });
});
