import { HashLocationStrategy, LocationStrategy } from '@angular/common';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  provideRouter,
  Route,
  Router,
  RouterOutlet,
  Routes,
  UrlSegment,
  withHashLocation,
  withRouterConfig,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  requireAuthGuardMock,
  projectExistsGuardMock,
  canDeactivateMock,
} = vi.hoisted(() => ({
  requireAuthGuardMock: vi.fn(),
  projectExistsGuardMock: vi.fn(),
  canDeactivateMock: vi.fn(),
}));

vi.mock('./services/guards/auth.guard', () => ({
  requireAuthGuard: requireAuthGuardMock,
}));

vi.mock('./services/guards/project.guard', () => ({
  projectExistsGuard: projectExistsGuardMock,
}));

import {
  routes,
  developmentPreviewRoutes,
  requireAuthGuardLazy,
  requireAuthThenRestoreFenceGuardLazy,
  projectExistsGuardLazy,
  projectExistsGuardWhenPresentLazy,
  unsavedChangesGuardLazy,
} from './app.routes';
import { ProjectShellComponent } from './app/core/shell/project-shell.component';
import { WorkspaceShellComponent } from './workspace-shell.component';
import { AuthService } from './services/auth.service';
import { LocalBackupUiRestorePreActionQueueFenceService } from './services/local-backup-ui-restore-pre-actionqueue-fence.service';
import { UnsavedChangesGuard } from './services/guards/unsaved-changes.guard';

let workspaceShellInstances: WorkspaceShellStubComponent[] = [];
let projectShellInstances: ProjectShellStubComponent[] = [];

@Component({
  selector: 'app-workspace-shell-stub',
  standalone: true,
  imports: [RouterOutlet],
  template: '<div data-testid="workspace-shell-stub"><router-outlet /></div>',
})
class WorkspaceShellStubComponent {
  constructor() {
    workspaceShellInstances.push(this);
  }
}

@Component({
  selector: 'app-project-shell-stub',
  standalone: true,
  template: '<div data-testid="project-shell-stub"></div>',
})
class ProjectShellStubComponent {
  constructor() {
    projectShellInstances.push(this);
  }
}

function stubShellComponents(routeList: Routes): Routes {
  return routeList.map(route => {
    const cloned: Route = { ...route };
    if (route.component === WorkspaceShellComponent) {
      cloned.component = WorkspaceShellStubComponent;
    } else if (route.component === ProjectShellComponent) {
      cloned.component = ProjectShellStubComponent;
    }
    if (route.children) {
      cloned.children = stubShellComponents(route.children);
    }
    return cloned;
  });
}

describe('app.routes lazy guard wrappers', () => {
  it('registers isolated development previews only outside production', () => {
    expect(developmentPreviewRoutes(true)).toEqual([]);
    const preview = developmentPreviewRoutes(false)[0];
    expect(preview.path).toBe('dev-preview/:widget/:state');
    expect(preview.canActivate).toBeUndefined();
    expect(preview.loadComponent).toBeTypeOf('function');
  });
  let currentUserId: string | null;
  let authFence: string;
  const restoreFenceRun = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    currentUserId = 'owner-a';
    authFence = 'auth-generation-a';
    restoreFenceRun.mockResolvedValue({
      status: 'CLEAR', ownerUserId: currentUserId,
      recovered: false, terminalResultDigest: null,
    });
    TestBed.configureTestingModule({
      providers: [
        {
          provide: UnsavedChangesGuard,
          useValue: { canDeactivate: canDeactivateMock },
        },
        {
          provide: AuthService,
          useValue: {
            currentUserId: () => currentUserId,
            captureAuthIdentityFence: () => authFence,
          },
        },
        {
          provide: LocalBackupUiRestorePreActionQueueFenceService,
          useValue: { run: restoreFenceRun },
        },
      ],
    });
  });

  it('首页与 /projects 共用静态工作区和文本项目壳路由', () => {
    const workspaceRoute = routes.find((route) => route.matcher);
    const rootMatch = workspaceRoute?.matcher?.([], {} as never, {} as never);
    const projectsMatch = workspaceRoute?.matcher?.([new UrlSegment('projects', {})], {} as never, {} as never);
    const otherPathMatch = workspaceRoute?.matcher?.([new UrlSegment('settings', {})], {} as never, {} as never);

    expect(workspaceRoute?.component).toBe(WorkspaceShellComponent);
    expect(workspaceRoute?.canActivate).toBeUndefined();
    expect(rootMatch?.consumed).toEqual([]);
    expect(projectsMatch?.consumed.map(segment => segment.path)).toEqual(['projects']);
    expect(otherPathMatch).toBeNull();

    const projectShellRoute = workspaceRoute?.children?.[0];
    expect(workspaceRoute?.children).toHaveLength(1);
    expect(projectShellRoute?.component).toBe(ProjectShellComponent);
    expect(projectShellRoute?.matcher).toBeTypeOf('function');
    expect(projectShellRoute?.loadComponent).toBeUndefined();
    expect(projectShellRoute?.canActivate).toEqual([projectExistsGuardWhenPresentLazy]);
    expect(projectShellRoute?.canDeactivate).toEqual([unsavedChangesGuardLazy]);
    expect(projectShellRoute?.children?.map(route => route.path)).toEqual([
      '',
      'text',
      'flow',
      'task/:taskId',
    ]);

    const rootProjectMatch = projectShellRoute?.matcher?.([], {} as never, {} as never);
    const projectMatch = projectShellRoute?.matcher?.([new UrlSegment('p', {})], {} as never, {} as never);
    const projectTextMatch = projectShellRoute?.matcher?.([
      new UrlSegment('p', {}),
      new UrlSegment('text', {}),
    ], {} as never, {} as never);
    expect(rootProjectMatch?.consumed).toEqual([]);
    expect(rootProjectMatch?.posParams).toBeUndefined();
    expect(projectMatch?.consumed.map(segment => segment.path)).toEqual(['p']);
    expect(projectMatch?.posParams?.projectId?.path).toBe('p');
    expect(projectTextMatch?.consumed.map(segment => segment.path)).toEqual(['p']);
    expect(projectTextMatch?.posParams?.projectId?.path).toBe('p');
  });

  it('projectExistsGuardWhenPresentLazy 仅在有 projectId 时运行项目守卫', async () => {
    const withoutProject = TestBed.runInInjectionContext(() =>
      projectExistsGuardWhenPresentLazy({ params: {} } as never, {} as never)
    );
    expect(withoutProject).toBe(true);
    expect(projectExistsGuardMock).not.toHaveBeenCalled();
    expect(restoreFenceRun).not.toHaveBeenCalled();

    projectExistsGuardMock.mockResolvedValueOnce(true);
    await expect(TestBed.runInInjectionContext(() =>
      projectExistsGuardWhenPresentLazy({ params: { projectId: 'p' } } as never, {} as never)
    )).resolves.toBe(true);
    expect(projectExistsGuardMock).toHaveBeenCalledTimes(1);
    expect(restoreFenceRun).toHaveBeenCalledTimes(1);
  });

  it('registers an unguarded isolated auth callback route before the wildcard', () => {
    const callbackIndex = routes.findIndex((route) => route.path === 'auth/callback');
    const wildcardIndex = routes.findIndex((route) => route.path === '**');
    const callbackRoute = routes[callbackIndex];

    expect(callbackIndex).toBeGreaterThan(-1);
    expect(callbackIndex).toBeLessThan(wildcardIndex);
    expect(callbackRoute?.canActivate).toBeUndefined();
    expect(callbackRoute?.loadComponent).toBeTypeOf('function');
  });

  it('requireAuthGuardLazy 应转调 requireAuthGuard 并返回结果', async () => {
    requireAuthGuardMock.mockResolvedValueOnce(true);

    const result = await TestBed.runInInjectionContext(() =>
      requireAuthGuardLazy({} as never, {} as never)
    );

    expect(result).toBe(true);
    expect(requireAuthGuardMock).toHaveBeenCalledTimes(1);
  });

  it('runs auth and restore fence sequentially before allowing the workspace shell', async () => {
    let releaseAuth!: () => void;
    requireAuthGuardMock.mockReturnValueOnce(new Promise<boolean>(resolve => {
      releaseAuth = () => resolve(true);
    }));

    const guarded = TestBed.runInInjectionContext(() =>
      requireAuthThenRestoreFenceGuardLazy({} as never, { url: '/projects' } as never)
    );
    await vi.waitFor(() => expect(requireAuthGuardMock).toHaveBeenCalledOnce());
    expect(restoreFenceRun).not.toHaveBeenCalled();
    releaseAuth();

    await expect(guarded).resolves.toBe(true);
    expect(restoreFenceRun).toHaveBeenCalledOnce();
    const input = restoreFenceRun.mock.calls[0][0];
    expect(input.ownerUserId).toBe('owner-a');
    expect(input.isCurrent()).toBe(true);
    authFence = 'auth-generation-b';
    expect(input.isCurrent()).toBe(false);
  });

  it('allows offline shell rendering when the early fence returns HOLD', async () => {
    requireAuthGuardMock.mockResolvedValueOnce(true);
    restoreFenceRun.mockResolvedValueOnce({
      status: 'HOLD', ownerUserId: 'owner-a', reason: 'RECOVERY_BLOCKED',
    });

    await expect(TestBed.runInInjectionContext(() =>
      requireAuthThenRestoreFenceGuardLazy({} as never, { url: '/projects' } as never)
    )).resolves.toBe(true);
  });

  it('projectExistsGuardLazy 应转调 projectExistsGuard 并返回结果', async () => {
    projectExistsGuardMock.mockResolvedValueOnce(true);

    const result = await TestBed.runInInjectionContext(() =>
      projectExistsGuardLazy({} as never, {} as never)
    );

    expect(result).toBe(true);
    expect(projectExistsGuardMock).toHaveBeenCalledTimes(1);
  });

  it('blocks project hydration while startup recovery holds the restore fence', async () => {
    projectExistsGuardMock.mockResolvedValueOnce(true);
    restoreFenceRun.mockResolvedValueOnce({
      status: 'HOLD', ownerUserId: 'owner-a', reason: 'RECOVERY_BLOCKED',
    });

    const result = await TestBed.runInInjectionContext(() =>
      projectExistsGuardLazy({} as never, { url: '/projects/project-1' } as never)
    );

    expect(result).toBe(false);
    expect(projectExistsGuardMock).not.toHaveBeenCalled();
  });

  it('unsavedChangesGuardLazy 应通过 inject 调用类守卫并返回结果', async () => {
    canDeactivateMock.mockResolvedValueOnce(true);

    const result = await TestBed.runInInjectionContext(() =>
      unsavedChangesGuardLazy({} as never, {} as never, {} as never, {} as never)
    );

    expect(result).toBe(true);
    expect(canDeactivateMock).toHaveBeenCalledTimes(1);
  });

  it('unsavedChangesGuardLazy 应保留取消导航结果', async () => {
    canDeactivateMock.mockResolvedValueOnce(false);
    const result = await TestBed.runInInjectionContext(() =>
      unsavedChangesGuardLazy({} as never, {} as never, {} as never, {} as never)
    );
    expect(result).toBe(false);
  });
});

describe('production workspace routes with RouterTestingHarness', () => {
  let router: Router;

  beforeEach(() => {
    workspaceShellInstances = [];
    projectShellInstances = [];
    requireAuthGuardMock.mockReset();
    projectExistsGuardMock.mockReset();
    projectExistsGuardMock.mockResolvedValue(true);
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          stubShellComponents(routes),
          withHashLocation(),
          withRouterConfig({
            canceledNavigationResolution: 'computed',
            paramsInheritanceStrategy: 'always',
          }),
        ),
        {
          provide: AuthService,
          useValue: {
            currentUserId: () => null,
            captureAuthIdentityFence: () => 'anonymous-fence',
          },
        },
        {
          provide: LocalBackupUiRestorePreActionQueueFenceService,
          useValue: {
            run: vi.fn(async (input: { ownerUserId: string }) => ({
              status: 'CLEAR' as const,
              ownerUserId: input.ownerUserId,
              recovered: false,
              terminalResultDigest: null,
            })),
          },
        },
        {
          provide: UnsavedChangesGuard,
          useValue: { canDeactivate: vi.fn().mockResolvedValue(true) },
        },
      ],
    });
    router = TestBed.inject(Router);
  });

  it('cold-starts at / without auth or snapshot and keeps ProjectShell alive through /projects', async () => {
    const harness = await RouterTestingHarness.create('/');

    expect(router.url).toBe('/');
    expect(TestBed.inject(LocationStrategy)).toBeInstanceOf(HashLocationStrategy);
    expect(workspaceShellInstances).toHaveLength(1);
    expect(projectShellInstances).toHaveLength(1);
    expect(projectExistsGuardMock).not.toHaveBeenCalled();
    expect(requireAuthGuardMock).not.toHaveBeenCalled();
    const workspaceShell = workspaceShellInstances[0];
    const projectShell = projectShellInstances[0];

    await harness.navigateByUrl('/projects');

    expect(router.url).toBe('/projects');
    expect(workspaceShellInstances).toEqual([workspaceShell]);
    expect(projectShellInstances).toEqual([projectShell]);
    expect(projectExistsGuardMock).not.toHaveBeenCalled();
    expect(requireAuthGuardMock).not.toHaveBeenCalled();
  });

  it('keeps the root ProjectShell instance alive and preserves /projects/:id params', async () => {
    const harness = await RouterTestingHarness.create('/');
    const workspaceShell = workspaceShellInstances[0];
    const projectShell = projectShellInstances[0];

    await harness.navigateByUrl('/projects/project-1/text');

    expect(router.url).toBe('/projects/project-1/text');
    expect(workspaceShellInstances).toEqual([workspaceShell]);
    expect(projectShellInstances).toEqual([projectShell]);
    expect(projectExistsGuardMock).toHaveBeenCalledTimes(1);
    const [routeSnapshot, stateSnapshot] = projectExistsGuardMock.mock.calls[0] as [
      { params: { projectId?: string } },
      { url: string },
    ];
    expect(routeSnapshot.params.projectId).toBe('project-1');
    expect(stateSnapshot.url).toBe('/projects/project-1/text');
  });

  it('cold-starts directly on /projects/:id/text without auth', async () => {
    const harness = await RouterTestingHarness.create('/projects/project-1/text');

    expect(router.url).toBe('/projects/project-1/text');
    expect(workspaceShellInstances).toHaveLength(1);
    expect(projectShellInstances).toHaveLength(1);
    expect(projectExistsGuardMock).toHaveBeenCalledTimes(1);
    expect(requireAuthGuardMock).not.toHaveBeenCalled();
  });
});
