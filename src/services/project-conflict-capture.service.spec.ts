import { Injector, runInInjectionContext } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectConflictCaptureService } from './project-conflict-capture.service';
import { AuthService } from './auth.service';
import { ConflictStorageService } from './conflict-storage.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { SyncCoordinatorService } from './sync-coordinator.service';
import { UserSessionService } from './user-session.service';
import { createProject } from './project-operation.test-harness';

describe('ProjectConflictCaptureService owner/Auth fence', () => {
  const identity = { ownerUserId: 'owner-a', generation: 4, authFence: 'fence-a' };
  const coordinator = {
    loadSingleProjectFromCloud: vi.fn(), captureConflict: vi.fn(),
    clearActiveConflict: vi.fn(),
  };
  const conflictStorage = { saveConflict: vi.fn(), getConflict: vi.fn() };
  const toast = { warning: vi.fn() };
  const auth = {
    currentUserId: vi.fn((): string | null => identity.ownerUserId),
    captureAuthIdentityFence: vi.fn(() => identity.authFence),
  };
  const session = {
    currentUserId: vi.fn(() => identity.ownerUserId),
    getCurrentSessionGeneration: vi.fn(() => identity.generation),
    isSessionContextCurrent: vi.fn((generation: number, ownerUserId: string) =>
      generation === identity.generation && ownerUserId === identity.ownerUserId),
  };
  let service: ProjectConflictCaptureService;

  beforeEach(() => {
    vi.clearAllMocks();
    identity.ownerUserId = 'owner-a';
    identity.generation = 4;
    identity.authFence = 'fence-a';
    conflictStorage.saveConflict.mockResolvedValue(true);
    conflictStorage.getConflict.mockResolvedValue(null);
    coordinator.captureConflict.mockResolvedValue(true);
    const injector = Injector.create({ providers: [
      ProjectConflictCaptureService,
      { provide: SyncCoordinatorService, useValue: coordinator },
      { provide: ConflictStorageService, useValue: conflictStorage },
      { provide: ToastService, useValue: toast },
      { provide: AuthService, useValue: auth },
      { provide: UserSessionService, useValue: session },
      { provide: LoggerService, useValue: { category: () => ({ debug: vi.fn() }) } },
    ] });
    service = runInInjectionContext(injector, () => injector.get(ProjectConflictCaptureService));
  });

  it('reads a resolution baseline without capturing or announcing another conflict', async () => {
    const remote = createProject({ id: 'resolution-read', version: 8 });
    coordinator.loadSingleProjectFromCloud.mockResolvedValueOnce(remote);
    await expect(service.loadRemoteProjectForResolution(remote.id, {
      ownerUserId: 'owner-a', sessionGeneration: 4, authFence: 'fence-a',
    })).resolves.toEqual(remote);
    expect(conflictStorage.saveConflict).not.toHaveBeenCalled();
    expect(coordinator.captureConflict).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('rejects a same-owner relogin result during a resolution-only baseline read', async () => {
    const remote = deferred<ReturnType<typeof createProject> | null>();
    coordinator.loadSingleProjectFromCloud.mockReturnValueOnce(remote.promise);
    const result = service.loadRemoteProjectForResolution('resolution-read', {
      ownerUserId: 'owner-a', sessionGeneration: 4, authFence: 'fence-a',
    });
    identity.authFence = 'fence-b';
    remote.resolve(createProject({ id: 'resolution-read', version: 8 }));
    await expect(result).resolves.toBeUndefined();
    expect(conflictStorage.saveConflict).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('does not report a captured fallback or clear the active conflict when durable storage rejects it', async () => {
    conflictStorage.saveConflict.mockResolvedValueOnce(false);
    coordinator.loadSingleProjectFromCloud.mockResolvedValueOnce(null);
    expect(await service.captureConflictWithRemoteFallback(createProject())).toBe(false);
    expect(coordinator.clearActiveConflict).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('propagates failed remote publication instead of reporting capture success', async () => {
    coordinator.captureConflict.mockResolvedValueOnce(false);
    const project = createProject();
    expect(await service.captureConflictWithRemoteFallback(project, { ...project, version: 4 })).toBe(false);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('announces one named pending fallback across repeated captures', async () => {
    const project = createProject({ name: 'Recovery draft' });
    coordinator.loadSingleProjectFromCloud.mockResolvedValue(null);
    expect(await service.captureConflictWithRemoteFallback(project)).toBe(true);
    conflictStorage.getConflict.mockResolvedValue({ acknowledged: false });
    expect(await service.captureConflictWithRemoteFallback(project)).toBe(true);
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('检测到数据冲突', expect.stringContaining(project.name));
  });

  it('same-owner relogin during remote load suppresses conflict save', async () => {
    const remote = deferred<ReturnType<typeof createProject> | null>();
    coordinator.loadSingleProjectFromCloud.mockReturnValueOnce(remote.promise);
    const localProject = createProject({ id: 'project-auth-load' });
    const context = { ownerUserId: 'owner-a', sessionGeneration: 4, authFence: 'fence-a' };

    const resultPromise = service.tryLoadRemoteConflictProject(localProject.id, localProject, context);
    identity.authFence = 'fence-b';
    remote.resolve(createProject({ id: localProject.id, version: 8 }));

    await expect(resultPromise).resolves.toBeUndefined();
    expect(conflictStorage.saveConflict).not.toHaveBeenCalled();
  });

  it('same-owner relogin during fallback save suppresses active-conflict clear', async () => {
    const save = deferred<boolean>();
    conflictStorage.saveConflict.mockReturnValueOnce(save.promise);
    coordinator.loadSingleProjectFromCloud.mockResolvedValueOnce(null);
    const localProject = createProject({ id: 'project-auth-fallback' });
    const context = { ownerUserId: 'owner-a', sessionGeneration: 4, authFence: 'fence-a' };

    const resultPromise = service.captureConflictWithRemoteFallback(
      localProject, undefined, undefined, context,
    );
    await vi.waitFor(() => expect(conflictStorage.saveConflict).toHaveBeenCalledOnce());
    identity.authFence = 'fence-b';
    save.resolve(true);

    await expect(resultPromise).resolves.toBe(false);
    expect(coordinator.clearActiveConflict).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}
