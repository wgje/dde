import { TestBed } from '@angular/core/testing';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ActivatedRouteSnapshot, RouterStateSnapshot } from '@angular/router';
import { Router } from '@angular/router';
import { projectExistsGuard } from './project.guard';
import { ProjectStateService } from '../project-state.service';
import { SyncCoordinatorService } from '../sync-coordinator.service';
import { UserSessionService } from '../user-session.service';
import { ToastService } from '../toast.service';
import { SentryLazyLoaderService } from '../sentry-lazy-loader.service';

describe('projectExistsGuard', () => {
  let projectStateMock: {
    projects: ReturnType<typeof vi.fn>;
    getProject: ReturnType<typeof vi.fn>;
  };
  let syncCoordinatorMock: {
    isLoadingRemote: ReturnType<typeof vi.fn>;
  };
  let userSessionMock: {
    prehydrateFromSnapshot: ReturnType<typeof vi.fn>;
    loadProjects: ReturnType<typeof vi.fn>;
    refreshCatalogForUnresolvedProjectRoute: ReturnType<typeof vi.fn>;
    verifyProjectRouteAccess: ReturnType<typeof vi.fn>;
    canAuthoritativelyRejectProjectRoute: ReturnType<typeof vi.fn>;
    isProjectAuthoritativelyAccessible: ReturnType<typeof vi.fn>;
    startupProjectCatalogStage: ReturnType<typeof vi.fn>;
    currentUserId: ReturnType<typeof vi.fn>;
    getCurrentSessionGeneration: ReturnType<typeof vi.fn>;
    isSessionContextCurrent: ReturnType<typeof vi.fn>;
  };
  let routerMock: {
    getCurrentNavigation: ReturnType<typeof vi.fn>;
    navigate: ReturnType<typeof vi.fn>;
  };
  let toastMock: {
    error: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
  };
  let currentUserId: string | null;
  let sessionGeneration: number;
  let captureMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    currentUserId = 'owner-a';
    sessionGeneration = 1;
    captureMessage = vi.fn();
    projectStateMock = {
      projects: vi.fn().mockReturnValue([]),
      getProject: vi.fn().mockReturnValue(null),
    };

    syncCoordinatorMock = {
      isLoadingRemote: vi.fn().mockReturnValue(false),
    };

    userSessionMock = {
      prehydrateFromSnapshot: vi.fn().mockReturnValue(false),
      loadProjects: vi.fn().mockResolvedValue(undefined),
      refreshCatalogForUnresolvedProjectRoute: vi.fn(),
      verifyProjectRouteAccess: vi.fn().mockResolvedValue('missing'),
      canAuthoritativelyRejectProjectRoute: vi.fn().mockReturnValue(true),
      isProjectAuthoritativelyAccessible: vi.fn().mockReturnValue(true),
      startupProjectCatalogStage: vi.fn().mockReturnValue('resolved'),
      currentUserId: vi.fn(() => currentUserId),
      getCurrentSessionGeneration: vi.fn(() => sessionGeneration),
      isSessionContextCurrent: vi.fn((generation: number, userId: string | null) => (
        generation === sessionGeneration && userId === currentUserId
      )),
    };

    routerMock = {
      getCurrentNavigation: vi.fn().mockReturnValue({ id: 1 }),
      navigate: vi.fn().mockResolvedValue(true),
    };

    toastMock = {
      error: vi.fn(),
      info: vi.fn(),
    };

    TestBed.configureTestingModule({
      providers: [
        { provide: ProjectStateService, useValue: projectStateMock },
        { provide: SyncCoordinatorService, useValue: syncCoordinatorMock },
        { provide: UserSessionService, useValue: userSessionMock },
        { provide: Router, useValue: routerMock },
        { provide: ToastService, useValue: toastMock },
        { provide: SentryLazyLoaderService, useValue: { captureMessage } },
      ],
    });
  });

  afterEach(() => vi.useRealTimers());

  it('应先用启动快照预填充项目，避免文本深链被远端加载阻塞', async () => {
    let projects: Array<{ id: string }> = [];
    projectStateMock.projects.mockImplementation(() => projects);
    projectStateMock.getProject.mockImplementation((projectId: string) =>
      projects.find((project) => project.id === projectId) ?? null,
    );
    userSessionMock.prehydrateFromSnapshot.mockImplementation(() => {
      projects = [{ id: 'project-9' }];
      return true;
    });

    const route = {
      params: { projectId: 'project-9' },
    } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-9/text' } as RouterStateSnapshot;

    const result = await TestBed.runInInjectionContext(() => projectExistsGuard(route, state));

    expect(result).toBe(true);
    expect(userSessionMock.prehydrateFromSnapshot).toHaveBeenCalledTimes(1);
    expect(userSessionMock.loadProjects).not.toHaveBeenCalled();
    expect(routerMock.navigate).not.toHaveBeenCalled();
  });

  it('allows a cold deep link when snapshot prehydration confirms its initial owner', async () => {
    currentUserId = null;
    sessionGeneration = 0;
    projectStateMock.projects.mockReturnValue([{ id: 'project-a' }]);
    projectStateMock.getProject.mockReturnValue({ id: 'project-a' });
    userSessionMock.prehydrateFromSnapshot.mockImplementation(() => {
      currentUserId = 'owner-a';
      return true;
    });
    const route = { params: { projectId: 'project-a' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-a/text' } as RouterStateSnapshot;

    await expect(TestBed.runInInjectionContext(() => projectExistsGuard(route, state))).resolves.toBe(true);
    expect(userSessionMock.prehydrateFromSnapshot).toHaveBeenCalledTimes(1);
    expect(userSessionMock.loadProjects).not.toHaveBeenCalled();
    expect(routerMock.navigate).not.toHaveBeenCalled();
  });

  it.each(['owner-change', 'generation-change'] as const)(
    'rejects a real %s during synchronous snapshot prehydration', async change => {
      userSessionMock.prehydrateFromSnapshot.mockImplementation(() => {
        if (change === 'owner-change') currentUserId = 'owner-b';
        else sessionGeneration += 1;
        return true;
      });
      const route = { params: { projectId: 'project-a' } } as unknown as ActivatedRouteSnapshot;
      const state = { url: '/projects/project-a/text' } as RouterStateSnapshot;

      await expect(TestBed.runInInjectionContext(() => projectExistsGuard(route, state))).resolves.toBe(false);
      expect(projectStateMock.getProject).not.toHaveBeenCalled();
      expect(userSessionMock.loadProjects).not.toHaveBeenCalled();
      expect(routerMock.navigate).not.toHaveBeenCalled();
      expect(toastMock.error).not.toHaveBeenCalled();
    },
  );

  it('partial 启动目录下不应提前把合法 deep-link 重定向到 /projects', async () => {
    projectStateMock.projects.mockReturnValue([{ id: 'project-1' }]);
    projectStateMock.getProject.mockReturnValue(null);
    userSessionMock.canAuthoritativelyRejectProjectRoute.mockReturnValue(false);
    userSessionMock.startupProjectCatalogStage.mockReturnValue('partial');
    syncCoordinatorMock.isLoadingRemote.mockReturnValue(false);

    const route = {
      params: { projectId: 'project-9' },
    } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-9' } as RouterStateSnapshot;

    const result = await TestBed.runInInjectionContext(() => projectExistsGuard(route, state));

    expect(result).toBe(true);
    expect(userSessionMock.refreshCatalogForUnresolvedProjectRoute).toHaveBeenCalledWith('project-9');
    expect(routerMock.navigate).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('目录确认可访问时，本地项目投影暂缺仍保留目标路由', async () => {
    projectStateMock.projects.mockReturnValue([{ id: 'project-1' }]);
    projectStateMock.getProject.mockReturnValue(null);

    const route = { params: { projectId: 'project-9' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-9/flow' } as RouterStateSnapshot;

    await expect(TestBed.runInInjectionContext(() => projectExistsGuard(route, state))).resolves.toBe(true);
    expect(routerMock.navigate).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('resolved 目录下目标项目缺失时应回退到 /projects', async () => {
    projectStateMock.projects.mockReturnValue([{ id: 'project-1' }]);
    projectStateMock.getProject.mockReturnValue(null);
    userSessionMock.canAuthoritativelyRejectProjectRoute.mockReturnValue(true);
    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);
    userSessionMock.startupProjectCatalogStage.mockReturnValue('resolved');
    syncCoordinatorMock.isLoadingRemote.mockReturnValue(false);

    const route = {
      params: { projectId: 'project-9' },
    } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-9' } as RouterStateSnapshot;

    const result = await TestBed.runInInjectionContext(() => projectExistsGuard(route, state));

    expect(result).toBe(false);
    expect(toastMock.error).toHaveBeenCalledWith(
      '项目不存在',
      '请求的项目可能已被删除或您没有访问权限',
    );
    expect(routerMock.navigate).toHaveBeenCalledWith(['/projects']);
  });

  it('同一轮多个实际拒绝只上报一次项目路由错误，且事件不含路由或实体数据', async () => {
    projectStateMock.projects.mockReturnValue([{ id: 'project-1' }]);
    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);
    const route = { params: { projectId: 'private-project' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/private-project/flow' } as RouterStateSnapshot;

    for (let i = 0; i < 2; i++) {
      await expect(TestBed.runInInjectionContext(() => projectExistsGuard(route, state))).resolves.toBe(false);
    }
    expect(captureMessage.mock.calls).toEqual([[
      '项目不存在',
      { level: 'warning', tags: { operation: 'project-route', reason: 'access-denied' } },
    ]]);
  });

  it('本地仍保留项目壳但 authoritative 目录已判定不可访问时，应拒绝 deep-link', async () => {
    projectStateMock.projects.mockReturnValue([{ id: 'project-9' }]);
    projectStateMock.getProject.mockReturnValue({ id: 'project-9' });
    userSessionMock.canAuthoritativelyRejectProjectRoute.mockReturnValue(true);
    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);

    const route = {
      params: { projectId: 'project-9' },
    } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-9' } as RouterStateSnapshot;

    const result = await TestBed.runInInjectionContext(() => projectExistsGuard(route, state));

    expect(result).toBe(false);
    expect(routerMock.navigate).toHaveBeenCalledWith(['/projects']);
    expect(toastMock.error).toHaveBeenCalledWith(
      '项目不存在',
      '请求的项目可能已被删除或您没有访问权限',
    );
  });

  it('远端加载后的二次检查若 authoritative 判定不可访问，仍应拒绝 deep-link', async () => {
    vi.useFakeTimers();
    projectStateMock.projects.mockReturnValue([{ id: 'project-1' }]);
    projectStateMock.getProject
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({ id: 'project-9' });
    syncCoordinatorMock.isLoadingRemote.mockReturnValue(true);
    userSessionMock.canAuthoritativelyRejectProjectRoute.mockReturnValue(true);
    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);

    const route = {
      params: { projectId: 'project-9' },
    } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-9' } as RouterStateSnapshot;

    const result = TestBed.runInInjectionContext(() => projectExistsGuard(route, state));
    await vi.advanceTimersByTimeAsync(250);
    expect(toastMock.error).not.toHaveBeenCalled();

    syncCoordinatorMock.isLoadingRemote.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(250);

    await expect(result).resolves.toBe(false);
    expect(routerMock.navigate).toHaveBeenCalledWith(['/projects']);
    expect(toastMock.error).toHaveBeenCalledWith(
      '项目不存在',
      '请求的项目可能已被删除或您没有访问权限',
    );
  });

  it.each(['accessible', 'unconfirmed'] as const)(
    'rechecks a catalog miss before navigating (%s)', async (decision) => {
      projectStateMock.projects.mockReturnValue([{ id: 'newly-synced' }]);
      projectStateMock.getProject.mockReturnValue({ id: 'newly-synced' });
      userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);
      userSessionMock.verifyProjectRouteAccess.mockResolvedValue(decision);
      const route = { params: { projectId: 'newly-synced' } } as unknown as ActivatedRouteSnapshot;
      const state = { url: '/projects/newly-synced/flow' } as RouterStateSnapshot;

      await expect(TestBed.runInInjectionContext(() => projectExistsGuard(route, state)))
        .resolves.toBe(decision === 'accessible');
      expect(userSessionMock.verifyProjectRouteAccess).toHaveBeenCalledExactlyOnceWith('newly-synced');
      expect(routerMock.navigate).not.toHaveBeenCalled();
      expect(toastMock.error).not.toHaveBeenCalled();
      expect(captureMessage).not.toHaveBeenCalled();
    },
  );

  it('ignores a late denial after another navigation starts', async () => {
    projectStateMock.projects.mockReturnValue([{ id: 'other-project' }]);
    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);
    let resolveProof!: (result: 'missing') => void;
    userSessionMock.verifyProjectRouteAccess.mockImplementation(() => new Promise(resolve => { resolveProof = resolve; }));
    const route = { params: { projectId: 'old-link' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/old-link/flow' } as RouterStateSnapshot;
    const checking = TestBed.runInInjectionContext(() => projectExistsGuard(route, state));
    await vi.waitFor(() => expect(userSessionMock.verifyProjectRouteAccess).toHaveBeenCalledOnce());

    routerMock.getCurrentNavigation.mockReturnValue({ id: 2 });
    resolveProof('missing');
    await expect(checking).resolves.toBe(false);
    expect(routerMock.navigate).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('waits for the target catalog entry even when another project is already loaded', async () => {
    vi.useFakeTimers();
    projectStateMock.projects.mockReturnValue([{ id: 'other-project' }]);
    syncCoordinatorMock.isLoadingRemote.mockReturnValue(true);
    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);
    const route = { params: { projectId: 'target-project' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/target-project/flow' } as RouterStateSnapshot;

    const result = TestBed.runInInjectionContext(() => projectExistsGuard(route, state));
    await vi.advanceTimersByTimeAsync(250);
    expect(toastMock.error).not.toHaveBeenCalled();

    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(true);
    syncCoordinatorMock.isLoadingRemote.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(250);

    await expect(result).resolves.toBe(true);
    expect(routerMock.navigate).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('cancels an unconfirmed navigation without reporting an absent project on refresh timeout', async () => {
    vi.useFakeTimers();
    projectStateMock.projects.mockReturnValue([{ id: 'other-project' }]);
    syncCoordinatorMock.isLoadingRemote.mockReturnValue(true);
    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);
    const route = { params: { projectId: 'target-project' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/target-project/flow' } as RouterStateSnapshot;

    const result = TestBed.runInInjectionContext(() => projectExistsGuard(route, state));
    await vi.runAllTimersAsync();

    await expect(result).resolves.toBe(false);
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(routerMock.navigate).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('冷启动目录为空时由壳层加载数据，守卫不能启动新会话使自己失效', async () => {
    vi.useFakeTimers();
    userSessionMock.canAuthoritativelyRejectProjectRoute.mockReturnValue(false);
    userSessionMock.loadProjects.mockImplementation(async () => { sessionGeneration += 1; });
    const route = { params: { projectId: 'local-project' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/local-project/text' } as RouterStateSnapshot;
    const result = TestBed.runInInjectionContext(() => projectExistsGuard(route, state));
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe(true);
    expect(userSessionMock.loadProjects).not.toHaveBeenCalled();
    expect(sessionGeneration).toBe(1);
    expect(routerMock.navigate).not.toHaveBeenCalled();
  });

  it('首次加载无项目时静默返回项目列表，不显示删除或权限错误', async () => {
    vi.useFakeTimers();
    projectStateMock.projects.mockReturnValue([]);
    userSessionMock.prehydrateFromSnapshot.mockReturnValue(false);
    userSessionMock.loadProjects.mockResolvedValue(undefined);
    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);
    syncCoordinatorMock.isLoadingRemote.mockReturnValue(false);

    const route = { params: { projectId: 'project-9' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-9' } as RouterStateSnapshot;
    const guardResult = TestBed.runInInjectionContext(() => projectExistsGuard(route, state));
    await vi.runAllTimersAsync();

    await expect(guardResult).resolves.toBe(false);
    expect(routerMock.navigate).toHaveBeenCalledWith(['/projects']);
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('初始数据等待期间 A 切到 B 后旧 guard 不读取 B 项目或产生路由副作用', async () => {
    vi.useFakeTimers();
    projectStateMock.projects.mockImplementation(() => (
      currentUserId === 'owner-a' ? [] : [{ id: 'project-b' }]
    ));
    projectStateMock.getProject.mockImplementation((projectId: string) => (
      currentUserId === 'owner-b' && projectId === 'project-b' ? { id: projectId } : null
    ));
    const route = { params: { projectId: 'project-b' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-b' } as RouterStateSnapshot;

    const guardResult = TestBed.runInInjectionContext(() => projectExistsGuard(route, state));
    currentUserId = 'owner-b';
    sessionGeneration = 2;
    await vi.advanceTimersByTimeAsync(50);

    await expect(guardResult).resolves.toBe(false);
    expect(projectStateMock.getProject).not.toHaveBeenCalled();
    expect(routerMock.navigate).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('远端等待期间 A-B-A 后旧 generation 不得按新 A 状态放行', async () => {
    vi.useFakeTimers();
    projectStateMock.projects
      .mockReturnValueOnce([{ id: 'other-project' }])
      .mockReturnValueOnce([])
      .mockReturnValue([{ id: 'project-a' }]);
    userSessionMock.isProjectAuthoritativelyAccessible.mockReturnValue(false);
    syncCoordinatorMock.isLoadingRemote.mockReturnValue(true);
    const route = { params: { projectId: 'project-a' } } as unknown as ActivatedRouteSnapshot;
    const state = { url: '/projects/project-a' } as RouterStateSnapshot;

    const guardResult = TestBed.runInInjectionContext(() => projectExistsGuard(route, state));
    await Promise.resolve();
    expect(userSessionMock.isProjectAuthoritativelyAccessible).toHaveBeenCalledTimes(1);
    currentUserId = 'owner-b';
    sessionGeneration = 2;
    currentUserId = 'owner-a';
    sessionGeneration = 3;
    await vi.advanceTimersByTimeAsync(1000);

    await expect(guardResult).resolves.toBe(false);
    expect(userSessionMock.isProjectAuthoritativelyAccessible).toHaveBeenCalledTimes(1);
    expect(routerMock.navigate).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
  });
});
