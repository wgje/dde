import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FEATURE_FLAGS } from '../config/feature-flags.config';
import { ProjectSyncCursorService, ProjectDataService, RetryQueueService, TombstoneService } from '../core-bridge';
import { DeltaSyncCoordinatorService } from './delta-sync-coordinator.service';
import { ConflictDetectionService } from './conflict-detection.service';
import { ProjectStateService } from './project-state.service';
import { ChangeTrackerService } from './change-tracker.service';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { SessionRuntimeResetRegistry } from './session-runtime-reset.service';
import type { Project, Task } from '../models';

function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const destroy: Array<() => void> = [];
const flags = FEATURE_FLAGS as unknown as { INCREMENTAL_SYNC_ENABLED: boolean };
const originalIncremental = flags.INCREMENTAL_SYNC_ENABLED;
beforeEach(() => { flags.INCREMENTAL_SYNC_ENABLED = true; });
afterEach(() => { for (const release of destroy.splice(0)) release(); flags.INCREMENTAL_SYNC_ENABLED = originalIncremental; });
function fixture() {
  let owner = 'owner-a'; let authGeneration = 0;
  const task: Task = { id: crypto.randomUUID(), title: 'local', content: 'original local bytes', stage: null,
    parentId: null, order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: '2026-12-06T00:00:00Z' };
  const project: Project = { id: crypto.randomUUID(), name: 'Local project', description: '', tasks: [task], connections: [],
    createdDate: '2026-12-06T00:00:00Z' };
  const remote = { ...task, title: 'remote', content: 'remote owner-a bytes', updatedAt: '2026-12-06T00:02:00Z' };
  const drift = { tasks: [remote], connections: [], nextCursor: { updatedAt: remote.updatedAt, entityType: 'task' as const, id: remote.id } };
  let projects = [project];
  const state = {
    getProjectWithCurrentData: vi.fn(() => projects[0]),
    getProjectsWithCurrentData: vi.fn(() => projects),
    updateProjects: vi.fn((update: (current: Project[]) => Project[]) => { projects = update(projects); }),
  };
  const sync = { checkForDrift: vi.fn(async () => drift), commitProjectSyncCursor: vi.fn(async (): Promise<void> => undefined) };
  const data = { saveOfflineSnapshotAndWait: vi.fn(async (): Promise<void> => undefined) };
  const sentry = { captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({ providers: [DeltaSyncCoordinatorService, SessionRuntimeResetRegistry,
    { provide: ProjectSyncCursorService, useValue: sync }, { provide: ProjectDataService, useValue: data },
    { provide: ProjectStateService, useValue: state }, { provide: ConflictDetectionService, useValue: { mergeConnections: (_local: unknown, remoteRows: unknown) => remoteRows } },
    { provide: ChangeTrackerService, useValue: { getPendingChange: () => undefined, getLockedFields: () => [] } },
    { provide: ActionQueueService, useValue: { getProjectPendingWriteState: () => 'clear', getPendingActionsForProject: () => [], hasDurablePendingTaskMutation: () => false } },
    { provide: RetryQueueService, useValue: { getOwnerItemsSnapshot: () => ({ status: 'ready', items: [] }) } },
    { provide: TombstoneService, useValue: { getLocalTombstones: () => new Set(), shouldRejectTaskUpsert: () => false } },
    { provide: AuthService, useValue: { currentUserId: () => owner, captureAuthIdentityFence: () => `${authGeneration}:${owner}` } },
    { provide: SentryLazyLoaderService, useValue: sentry }, { provide: LoggerService, useValue: { category: () => logger } },
  ] });
  destroy.push(() => { if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy(); });
  return { service: runInInjectionContext(injector, () => injector.get(DeltaSyncCoordinatorService)),
    reset: injector.get(SessionRuntimeResetRegistry), project, drift, state, sync, data, sentry, logger,
    switchOwner(next: string) { owner = next; authGeneration++; },
  };
}

describe('delta coordinator session-bound completion', () => {
  it('the current session reaches durable snapshot and cursor completion', async () => {
    const ctx = fixture();
    const result = await ctx.service.performDeltaSync(ctx.project.id);
    expect(result).toEqual({ taskChanges: 1, connectionChanges: 0 });
    expect(ctx.logger.error).not.toHaveBeenCalled();
    expect(ctx.sync.commitProjectSyncCursor).toHaveBeenCalledWith(ctx.project.id, ctx.drift.nextCursor);
    expect(ctx.data.saveOfflineSnapshotAndWait).toHaveBeenCalledOnce();
  });

  it('does not apply delayed owner-a rows to owner-b even when queue readiness remains ready', async () => {
    const ctx = fixture(); const pending = deferred<typeof ctx.drift>();
    ctx.sync.checkForDrift.mockImplementationOnce(() => pending.promise);
    const result = ctx.service.performDeltaSync(ctx.project.id);
    ctx.switchOwner('owner-b'); pending.resolve(ctx.drift);
    await expect(result).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.state.updateProjects).not.toHaveBeenCalled();
    expect(ctx.data.saveOfflineSnapshotAndWait).not.toHaveBeenCalled();
    expect(ctx.sync.commitProjectSyncCursor).not.toHaveBeenCalled();
  });

  it.each(['owner-change', 'clear-local-data'] as const)('does not commit a cursor after %s during snapshot persistence', async reason => {
    const ctx = fixture(); const pending = deferred<void>();
    ctx.data.saveOfflineSnapshotAndWait.mockImplementationOnce(() => pending.promise);
    const result = ctx.service.performDeltaSync(ctx.project.id);
    await vi.waitFor(() => expect(ctx.data.saveOfflineSnapshotAndWait).toHaveBeenCalledOnce());
    ctx.reset.resetAll(reason); pending.resolve(undefined);
    await expect(result).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.sync.commitProjectSyncCursor).not.toHaveBeenCalled();
  });

  it('does not commit an owner-a cursor after owner-b took over during snapshot persistence', async () => {
    const ctx = fixture(); const pending = deferred<void>();
    ctx.data.saveOfflineSnapshotAndWait.mockImplementationOnce(() => pending.promise);
    const result = ctx.service.performDeltaSync(ctx.project.id);
    await vi.waitFor(() => expect(ctx.data.saveOfflineSnapshotAndWait).toHaveBeenCalledOnce());
    ctx.switchOwner('owner-b'); pending.resolve(undefined);
    await expect(result).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.sync.commitProjectSyncCursor).not.toHaveBeenCalled();
  });

  it('does not publish delayed success after an A-to-B-to-A auth generation change', async () => {
    const ctx = fixture(); const pending = deferred<typeof ctx.drift>();
    ctx.sync.checkForDrift.mockImplementationOnce(() => pending.promise);
    const result = ctx.service.performDeltaSync(ctx.project.id);
    ctx.switchOwner('owner-b'); ctx.switchOwner('owner-a'); pending.resolve(ctx.drift);
    await expect(result).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.state.updateProjects).not.toHaveBeenCalled();
  });

  it('suppresses a retired-session snapshot error but reports the current-session error', async () => {
    const ctx = fixture(); const pending = deferred<void>();
    ctx.data.saveOfflineSnapshotAndWait.mockImplementationOnce(() => pending.promise);
    const result = ctx.service.performDeltaSync(ctx.project.id);
    await vi.waitFor(() => expect(ctx.data.saveOfflineSnapshotAndWait).toHaveBeenCalledOnce());
    ctx.switchOwner('owner-b'); pending.reject(new Error('old snapshot IO failed'));
    await expect(result).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.sentry.captureException).not.toHaveBeenCalled();
    ctx.data.saveOfflineSnapshotAndWait.mockRejectedValueOnce(new Error('current snapshot IO failed'));
    await expect(ctx.service.performDeltaSync(ctx.project.id)).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.sentry.captureException).toHaveBeenCalledOnce();
    expect(ctx.logger.error).toHaveBeenCalledWith('Delta Sync 失败', expect.objectContaining({ error: expect.objectContaining({ message: 'current snapshot IO failed' }) }));
    expect(ctx.sync.commitProjectSyncCursor).not.toHaveBeenCalled();
  });
  it('does not report completion when the session changes while the cursor commit is pending', async () => {
    const ctx = fixture(); const pending = deferred<void>();
    ctx.sync.commitProjectSyncCursor.mockImplementationOnce(() => pending.promise);
    const result = ctx.service.performDeltaSync(ctx.project.id);
    await vi.waitFor(() => expect(ctx.sync.commitProjectSyncCursor).toHaveBeenCalledOnce());
    ctx.switchOwner('owner-b'); pending.resolve(undefined);
    await expect(result).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.logger.info).not.toHaveBeenCalled();
  });

  it('same-owner credential replacement retires a snapshot continuation without a runtime reset', async () => {
    const ctx = fixture(); const pending = deferred<void>();
    ctx.data.saveOfflineSnapshotAndWait.mockImplementationOnce(() => pending.promise);
    const result = ctx.service.performDeltaSync(ctx.project.id);
    await vi.waitFor(() => expect(ctx.data.saveOfflineSnapshotAndWait).toHaveBeenCalledOnce());
    ctx.switchOwner('owner-a'); pending.resolve(undefined);
    await expect(result).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.sync.commitProjectSyncCursor).not.toHaveBeenCalled();
  });

  it('a same-owner clear-local-data reset prevents delayed delta application', async () => {
    const ctx = fixture(); const pending = deferred<typeof ctx.drift>();
    ctx.sync.checkForDrift.mockImplementationOnce(() => pending.promise);
    const result = ctx.service.performDeltaSync(ctx.project.id);
    ctx.reset.resetAll('clear-local-data'); pending.resolve(ctx.drift);
    await expect(result).resolves.toEqual({ taskChanges: 0, connectionChanges: 0 });
    expect(ctx.state.updateProjects).not.toHaveBeenCalled();
    expect(ctx.data.saveOfflineSnapshotAndWait).not.toHaveBeenCalled();
  });

});
