import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import type { Project } from '../models';
import { ProjectDataService, SyncStateService } from '../core-bridge';
import { ConflictResolutionService } from './conflict-resolution.service';
import { ConflictStorageService } from './conflict-storage.service';
import { LoggerService } from './logger.service';
import { AuthService } from './auth.service';
import { ToastService } from './toast.service';
import { SyncCoordinatorConflictService, type ConflictEvent } from './sync-coordinator-conflicts.service';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createProject(overrides?: Partial<Project>): Project {
  return {
    id: 'project-1',
    name: 'Project',
    description: '',
    createdDate: '2026-06-09T00:00:00.000Z',
    updatedAt: '2026-06-09T00:00:00.000Z',
    tasks: [],
    connections: [],
    version: 1,
    ...overrides,
  };
}

function createService(options?: {
  saveConflict?: ReturnType<typeof vi.fn>;
  getAllConflicts?: ReturnType<typeof vi.fn>;
  getConflict?: ReturnType<typeof vi.fn>;
}) {
  const syncStateService = {
    syncState: vi.fn<() => Pick<ReturnType<SyncStateService['syncState']>, 'hasConflict' | 'conflictData'>>(() => ({
      hasConflict: false,
      conflictData: null,
    })),
    setConflict: vi.fn(),
    clearConflict: vi.fn(),
    clearCapturedConflictSyncError: vi.fn(() => true),
    markSyncRecoveredIfIdle: vi.fn(() => true),
  };
  const conflictStorage = {
    saveConflict: options?.saveConflict ?? vi.fn().mockResolvedValue(true),
    getAllConflicts: options?.getAllConflicts ?? vi.fn().mockResolvedValue([]),
  };
  const toast = { warning: vi.fn() };
  const auth = { currentUserId: vi.fn(() => 'user-1') };
  if (options?.getConflict) Object.assign(conflictStorage, { getConflict: options.getConflict });
  const injector = Injector.create({
    providers: [
      SyncCoordinatorConflictService,
      { provide: ToastService, useValue: toast },
      { provide: AuthService, useValue: auth },
      { provide: ConflictStorageService, useValue: conflictStorage },
      {
        provide: ConflictResolutionService,
        useValue: {
          resolveConflict: vi.fn(),
          resolveConflictWithPlan: vi.fn(),
          smartMerge: vi.fn(),
        },
      },
      { provide: SyncStateService, useValue: syncStateService },
      { provide: ProjectDataService, useValue: { loadFullProject: vi.fn() } },
      {
        provide: LoggerService,
        useValue: {
          category: vi.fn(() => ({
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
          })),
        },
      },
    ],
  });

  return {
    service: runInInjectionContext(injector, () => injector.get(SyncCoordinatorConflictService)),
    conflictStorage,
    syncStateService, toast, auth,
  };
}

describe('SyncCoordinatorConflictService', () => {
  it('publishes a persisted replacement to both SyncState and open conflict subscribers', () => {
    const h = createService();
    const events: ConflictEvent[] = [];
    const subscription = h.service.onConflict$.subscribe(event => events.push(event));
    const localProject = createProject({ name: 'local replacement' });
    const remoteProject = createProject({ name: 'remote replacement', version: 2 });

    h.service.publishPersistedConflict({
      local: localProject, remote: remoteProject, projectId: localProject.id,
      remoteSnapshotFresh: true, pendingTaskDeleteIds: ['task-delete'],
    });

    expect(h.syncStateService.setConflict).toHaveBeenCalledWith(expect.objectContaining({
      local: localProject, remote: remoteProject, projectId: localProject.id, remoteSnapshotFresh: true,
    }));
    expect(events).toEqual([expect.objectContaining({
      localProject, remoteProject, projectId: localProject.id, remoteSnapshotFresh: true,
      pendingTaskDeleteIds: ['task-delete'],
    })]);
    subscription.unsubscribe();
  });

  it('announces capture once across repeated unresolved batches and re-arms after resolution', async () => {
    const getConflict = vi.fn().mockResolvedValue(null);
    const h = createService({ getConflict });
    const local = createProject({ name: 'Named local draft' });
    await h.service.captureConflict(local, undefined, 'user-1');
    getConflict.mockResolvedValue({ acknowledged: false });
    await h.service.captureConflict(local, undefined, 'user-1');
    expect(h.conflictStorage.saveConflict).toHaveBeenCalledTimes(2);
    expect(h.toast.warning).toHaveBeenCalledExactlyOnceWith('检测到数据冲突', expect.stringContaining(local.name));
    getConflict.mockResolvedValue(null);
    await h.service.captureConflict(local, undefined, 'user-1');
    expect(h.toast.warning).toHaveBeenCalledTimes(2);
  });

  it('announces only confirmed durable captures and preserves the failed save result', async () => {
    const h = createService({ saveConflict: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true) });
    expect(await h.service.captureConflict(createProject(), undefined, 'user-1')).toBe(false);
    expect(h.toast.warning).not.toHaveBeenCalled();
    expect(await h.service.captureConflict(createProject(), undefined, 'user-1')).toBe(true);
    expect(h.toast.warning).toHaveBeenCalledOnce();
  });

  it('suppresses publication and notification when owner changes during durable capture', async () => {
    const pending = createDeferred<boolean>();
    const h = createService({ saveConflict: vi.fn(() => pending.promise) });
    const processing = h.service.publishConflict(createProject(), createProject({ version: 3 }), 'user-1');
    h.auth.currentUserId.mockReturnValue('another-owner');
    pending.resolve(true);
    expect(await processing).toBe(false);
    expect(h.toast.warning).not.toHaveBeenCalled();
    expect(h.syncStateService.setConflict).not.toHaveBeenCalled();
  });

  it('publishConflict 应等待冲突隔离区保存完成后再发布 active conflict', async () => {
    const saveConflict = createDeferred<boolean>();
    const localProject = createProject({ name: 'Local', version: 2 });
    const remoteProject = createProject({ name: 'Remote', version: 3 });
    const { service, conflictStorage, syncStateService } = createService({
      saveConflict: vi.fn(() => saveConflict.promise),
    });
    const events: ConflictEvent[] = [];
    service.onConflict$.subscribe(event => events.push(event));

    const publishResult = service.publishConflict(localProject, remoteProject, 'user-1');

    expect(conflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-1',
      localProject,
      remoteProject,
      ownerUserId: 'user-1',
      acknowledged: false,
    }));
    expect(syncStateService.setConflict).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);

    saveConflict.resolve(true);
    await expect(publishResult).resolves.toBe(true);

    expect(syncStateService.setConflict).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-1',
      local: localProject,
      remote: remoteProject,
      remoteSnapshotFresh: true,
    }));
    expect(events).toEqual([expect.objectContaining({
      projectId: 'project-1',
      localProject,
      remoteProject,
      remoteSnapshotFresh: true,
    })]);
  });

  it('会话切换发生在冲突写入期间时保留捕获 owner 的证据但不发布过期状态', async () => {
    const saveConflict = createDeferred<boolean>();
    const localProject = createProject({ name: 'Local stale', version: 2 });
    const remoteProject = createProject({ name: 'Remote stale', version: 3 });
    const { service, conflictStorage, syncStateService } = createService({
      saveConflict: vi.fn(() => saveConflict.promise),
    });
    const events: ConflictEvent[] = [];
    service.onConflict$.subscribe(event => events.push(event));
    let current = true;

    const publishResult = service.publishConflict(
      localProject,
      remoteProject,
      'user-1',
      undefined,
      undefined,
      () => current,
    );

    expect(conflictStorage.saveConflict).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-1',
      ownerUserId: 'user-1',
      localProject,
      remoteProject,
    }));

    current = false;
    saveConflict.resolve(true);
    await expect(publishResult).resolves.toBe(false);

    expect(syncStateService.setConflict).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it('publishConflict 在冲突隔离区未能持久化时不应发布 active conflict', async () => {
    const localProject = createProject({ name: 'Local Unsafe', version: 2 });
    const remoteProject = createProject({ name: 'Remote Unsafe', version: 3 });
    const { service, syncStateService } = createService({
      saveConflict: vi.fn().mockResolvedValue(false),
    });
    const events: ConflictEvent[] = [];
    service.onConflict$.subscribe(event => events.push(event));

    await expect(service.publishConflict(localProject, remoteProject, 'user-1')).resolves.toBe(false);

    expect(syncStateService.setConflict).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it('returns false when durable capture throws without publishing active conflict', async () => {
    const { service, syncStateService } = createService({
      saveConflict: vi.fn().mockRejectedValue(new Error('conflict persistence unavailable')),
    });
    await expect(service.publishConflict(createProject(), createProject({ version: 2 }), 'user-1'))
      .resolves.toBe(false);
    expect(syncStateService.setConflict).not.toHaveBeenCalled();
  });

  it('restorePersistedConflictState 恢复持久化冲突但不得把历史 remote 标成本轮新鲜', async () => {
    const localProject = createProject({ name: 'Local persisted', version: 2 });
    const remoteProject = createProject({ name: 'Remote persisted', version: 3 });
    const { service, syncStateService } = createService({
      getAllConflicts: vi.fn().mockResolvedValue([{
        projectId: 'project-1',
        localProject,
        remoteProject,
        remoteSnapshotFresh: true,
        conflictedAt: '2026-06-27T00:00:00.000Z',
        pendingTaskDeleteIds: ['task-deleted'],
        pendingTaskDeleteBaseUpdatedAtMap: { 'task-deleted': '2026-06-26T00:00:00.000Z' },
        localVersion: 2,
        remoteVersion: 3,
        reason: 'version_mismatch',
        acknowledged: false,
      }]),
    });
    const events: ConflictEvent[] = [];
    service.onConflict$.subscribe(event => events.push(event));

    await expect(service.restorePersistedConflictState()).resolves.toBe(true);

    expect(syncStateService.setConflict).toHaveBeenCalledWith({
      local: localProject,
      remote: remoteProject,
      projectId: 'project-1',
      remoteSnapshotFresh: false,
      conflictedAt: '2026-06-27T00:00:00.000Z',
      pendingTaskDeleteIds: ['task-deleted'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'task-deleted': '2026-06-26T00:00:00.000Z' },
    });
    expect(events).toEqual([{
      localProject,
      remoteProject,
      projectId: 'project-1',
      remoteSnapshotFresh: false,
      pendingTaskDeleteIds: ['task-deleted'],
      pendingTaskDeleteBaseUpdatedAtMap: { 'task-deleted': '2026-06-26T00:00:00.000Z' },
    }]);
  });

  it('restorePersistedConflictState 不应恢复缺少 fresh remote snapshot 的冲突', async () => {
    const localProject = createProject({ name: 'Local only persisted', version: 2 });
    const { service, syncStateService } = createService({
      getAllConflicts: vi.fn().mockResolvedValue([{
        projectId: 'project-1',
        localProject,
        remoteSnapshotFresh: false,
        conflictedAt: '2026-06-27T00:00:00.000Z',
        localVersion: 2,
        reason: 'version_mismatch',
        acknowledged: false,
      }]),
    });

    await expect(service.restorePersistedConflictState()).resolves.toBe(false);

    expect(syncStateService.setConflict).not.toHaveBeenCalled();
  });

  it('clears an exact captured conflict error only after the persisted conflict is confirmed settled', async () => {
    const local = createProject();
    const remote = createProject({ version: 2 });
    const activeState = {
      hasConflict: true,
      conflictData: { local, remote, projectId: local.id, conflictedAt: '2026-12-17T01:00:00.000Z' },
    };
    const clearedState = { hasConflict: false, conflictData: null };
    const getConflict = vi.fn().mockResolvedValue(null);
    const h = createService({ getConflict });
    h.syncStateService.syncState.mockReturnValue(activeState);
    h.syncStateService.clearConflict.mockImplementation(() => {
      h.syncStateService.syncState.mockReturnValue(clearedState);
    });

    await h.service.clearActiveConflict();

    expect(h.syncStateService.clearConflict).toHaveBeenCalledOnce();
    expect(getConflict).toHaveBeenCalledWith(local.id, { requireCompleteRead: true });
    expect(h.syncStateService.clearCapturedConflictSyncError).toHaveBeenCalledWith({
      projectId: local.id,
      conflictedAt: '2026-12-17T01:00:00.000Z',
    });
    expect(h.syncStateService.markSyncRecoveredIfIdle).not.toHaveBeenCalled();
  });

  it('does not clear the captured conflict error while the persisted conflict is still unresolved', async () => {
    const local = createProject();
    const remote = createProject({ version: 2 });
    const activeState = {
      hasConflict: true,
      conflictData: { local, remote, projectId: local.id, conflictedAt: '2026-12-17T01:00:00.000Z' },
    };
    const getConflict = vi.fn().mockResolvedValue({ projectId: local.id, acknowledged: false });
    const h = createService({ getConflict });
    h.syncStateService.syncState.mockReturnValue(activeState);
    h.syncStateService.clearConflict.mockImplementation(() => {
      h.syncStateService.syncState.mockReturnValue({ hasConflict: false, conflictData: null });
    });

    await h.service.clearActiveConflict();

    expect(h.syncStateService.clearCapturedConflictSyncError).not.toHaveBeenCalled();
    expect(h.syncStateService.markSyncRecoveredIfIdle).not.toHaveBeenCalled();
  });

  it('fails closed when settled conflict readback is unavailable', async () => {
    const local = createProject();
    const remote = createProject({ version: 2 });
    const h = createService({ getConflict: vi.fn().mockRejectedValue(new Error('conflict read failed')) });
    h.syncStateService.syncState.mockReturnValue({
      hasConflict: true,
      conflictData: { local, remote, projectId: local.id, conflictedAt: '2026-12-17T01:00:00.000Z' },
    });
    h.syncStateService.clearConflict.mockImplementation(() => {
      h.syncStateService.syncState.mockReturnValue({ hasConflict: false, conflictData: null });
    });

    await h.service.clearActiveConflict();

    expect(h.syncStateService.clearCapturedConflictSyncError).not.toHaveBeenCalled();
    expect(h.syncStateService.markSyncRecoveredIfIdle).not.toHaveBeenCalled();
  });

  it('does not clear the old conflict error when a replacement conflict appears during settlement readback', async () => {
    const local = createProject();
    const remote = createProject({ version: 2 });
    const replacement = { ...local, name: 'Replacement conflict', version: 3 };
    const readback = createDeferred<unknown>();
    const getConflict = vi.fn(() => readback.promise);
    const h = createService({ getConflict });
    h.syncStateService.syncState.mockReturnValue({
      hasConflict: true,
      conflictData: { local, remote, projectId: local.id, conflictedAt: '2026-12-17T01:00:00.000Z' },
    });
    h.syncStateService.clearConflict.mockImplementation(() => {
      h.syncStateService.syncState.mockReturnValue({
        hasConflict: true,
        conflictData: { local: replacement, remote, projectId: local.id, conflictedAt: '2026-12-17T02:00:00.000Z' },
      });
    });

    const clearing = h.service.clearActiveConflict();
    readback.resolve(null);
    await clearing;

    expect(h.syncStateService.clearCapturedConflictSyncError).not.toHaveBeenCalled();
    expect(h.syncStateService.markSyncRecoveredIfIdle).not.toHaveBeenCalled();
  });
});
