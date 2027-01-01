import { Component, OnDestroy } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Route, Router, RouterOutlet, Routes, provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { projectExistsGuardMock } = vi.hoisted(() => ({
  projectExistsGuardMock: vi.fn(),
}));

vi.mock('./services/guards/project.guard', () => ({
  projectExistsGuard: projectExistsGuardMock,
}));

import {
  projectExistsGuardWhenPresentLazy,
  routes,
  unsavedChangesGuardLazy,
} from './app.routes';
import { ProjectShellComponent } from './app/core/shell/project-shell.component';
import { WorkspaceShellComponent } from './workspace-shell.component';
import { AuthService } from './services/auth.service';
import { UnsavedChangesGuard } from './services/guards/unsaved-changes.guard';
import {
  LocalBackupUiRestorePreActionQueueFenceService,
} from './services/local-backup-ui-restore-pre-actionqueue-fence.service';

let workspaceShellInstances: WorkspaceShellStubComponent[] = [];
let projectShellInstances: ProjectShellStubComponent[] = [];
let projectShellDestroyCount = 0;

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
class ProjectShellStubComponent implements OnDestroy {
  constructor() {
    projectShellInstances.push(this);
  }

  ngOnDestroy(): void {
    projectShellDestroyCount += 1;
  }
}

@Component({
  selector: 'app-router-integration-host',
  standalone: true,
  imports: [RouterOutlet],
  template: '<router-outlet />',
})
class RouterIntegrationHostComponent {}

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

function findWorkspaceRoute(routeList: Routes): Route {
  const workspaceRoute = routeList.find(route => typeof route.matcher === 'function');
  if (!workspaceRoute) {
    throw new Error('Production workspace route matcher not found');
  }
  return workspaceRoute;
}

function createTestDoubles() {
  return {
    auth: {
      currentUserId: vi.fn(() => 'owner-1'),
      captureAuthIdentityFence: vi.fn(() => 'auth-fence-1'),
    },
    restoreFence: {
      run: vi.fn(async (input: { ownerUserId: string }) => ({
        status: 'CLEAR' as const,
        ownerUserId: input.ownerUserId,
        recovered: false,
        terminalResultDigest: null,
      })),
    },
    unsavedChanges: {
      canDeactivate: vi.fn().mockResolvedValue(true),
    },
  };
}

let doubles: ReturnType<typeof createTestDoubles>;
let fixture: ComponentFixture<RouterIntegrationHostComponent>;
let router: Router;

async function createRouterFixture(): Promise<void> {
  const productionWorkspaceRoute = findWorkspaceRoute(routes);
  const productionProjectRoute = productionWorkspaceRoute.children?.[0];

  expect(productionWorkspaceRoute.component).toBe(WorkspaceShellComponent);
  expect(productionWorkspaceRoute.canActivate).toBeUndefined();
  expect(productionProjectRoute?.component).toBe(ProjectShellComponent);
  expect(productionProjectRoute?.matcher).toBeTypeOf('function');
  expect(productionProjectRoute?.loadComponent).toBeUndefined();
  expect(productionProjectRoute?.canActivate).toEqual([projectExistsGuardWhenPresentLazy]);
  expect(productionProjectRoute?.canDeactivate).toEqual([unsavedChangesGuardLazy]);

  const testRoutes = stubShellComponents(routes);
  const testWorkspaceRoute = findWorkspaceRoute(testRoutes);
  expect(testWorkspaceRoute.matcher).toBe(productionWorkspaceRoute.matcher);
  expect(testWorkspaceRoute.component).toBe(WorkspaceShellStubComponent);

  TestBed.configureTestingModule({
    imports: [RouterIntegrationHostComponent],
    providers: [
      provideRouter(testRoutes),
      { provide: AuthService, useValue: doubles.auth },
      {
        provide: LocalBackupUiRestorePreActionQueueFenceService,
        useValue: doubles.restoreFence,
      },
      { provide: UnsavedChangesGuard, useValue: doubles.unsavedChanges },
    ],
  });

  router = TestBed.inject(Router);
  fixture = TestBed.createComponent(RouterIntegrationHostComponent);
  await settleUi();
}

async function settleUi(): Promise<void> {
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
}

beforeEach(() => {
  workspaceShellInstances = [];
  projectShellInstances = [];
  projectShellDestroyCount = 0;
  projectExistsGuardMock.mockReset();
  projectExistsGuardMock.mockResolvedValue(true);
  doubles = createTestDoubles();
});

describe('production workspace routes integration', () => {
  it('keeps the project and workspace closed on an unresolved restore and ends the loader', async () => {
    await createRouterFixture();
    const blocked = vi.fn();
    window.addEventListener('nanoflow:restore-blocked', blocked, { once: true });
    doubles.restoreFence.run.mockRejectedValueOnce(new Error('owner unavailable'));
    await expect(router.navigateByUrl('/projects/private/text')).resolves.toBe(false);
    await settleUi();
    expect(blocked).toHaveBeenCalledOnce();
    expect(projectExistsGuardMock).not.toHaveBeenCalled();
    expect(workspaceShellInstances).toHaveLength(0);
    expect(projectShellInstances).toHaveLength(0);
  });

  it.each(['guard', 'module'] as const)('lands in the workspace on a cold %s rejection without opening the denied project', async reason => {
    await createRouterFixture();
    if (reason === 'guard') projectExistsGuardMock.mockResolvedValueOnce(false);
    if (reason === 'module') projectExistsGuardMock.mockRejectedValueOnce(new Error('module unavailable'));

    await expect(router.navigateByUrl('/projects/private/text')).resolves.toBe(true);
    await settleUi();
    expect(router.url).toBe('/projects');
    expect(workspaceShellInstances).toHaveLength(1);
    expect(projectShellInstances).toHaveLength(1);
    expect(doubles.restoreFence.run).toHaveBeenCalledOnce();
    expect(projectExistsGuardMock).toHaveBeenCalledOnce();
  });

  it('does not replace a later navigation when the original cold guard finishes late', async () => {
    await createRouterFixture();
    let rejectFirst!: (value: boolean) => void;
    projectExistsGuardMock.mockReturnValueOnce(new Promise<boolean>(resolve => { rejectFirst = resolve; }));
    const first = router.navigateByUrl('/projects/first/text');
    await vi.waitFor(() => expect(projectExistsGuardMock).toHaveBeenCalledOnce());
    await expect(router.navigateByUrl('/projects/second/text')).resolves.toBe(true);
    rejectFirst(false);
    await expect(first).resolves.toBe(false);
    await settleUi();
    expect(router.url).toBe('/projects/second/text');
  });

  it('activates / and /projects and keeps WorkspaceShell alive when opening a deep link', async () => {
    await createRouterFixture();

    await expect(router.navigateByUrl('/')).resolves.toBe(true);
    await settleUi();
    expect(router.url).toBe('/');
    expect(workspaceShellInstances).toHaveLength(1);
    expect(projectShellInstances).toHaveLength(1);
    const workspaceShell = workspaceShellInstances[0];
    expect(projectExistsGuardMock).not.toHaveBeenCalled();

    await expect(router.navigateByUrl('/projects')).resolves.toBe(true);
    await settleUi();
    expect(router.url).toBe('/projects');
    expect(workspaceShellInstances).toEqual([workspaceShell]);
    expect(projectExistsGuardMock).not.toHaveBeenCalled();

    await expect(router.navigateByUrl('/projects/p/text')).resolves.toBe(true);
    await settleUi();
    expect(router.url).toBe('/projects/p/text');
    expect(workspaceShellInstances).toEqual([workspaceShell]);
    expect(projectExistsGuardMock).toHaveBeenCalledTimes(1);

    const [routeSnapshot, stateSnapshot] = projectExistsGuardMock.mock.calls[0] as [
      { params: { projectId?: string } },
      { url: string },
    ];
    expect(routeSnapshot.params.projectId).toBe('p');
    expect(stateSnapshot.url).toBe('/projects/p/text');
  });

  it('keeps the same ProjectShell instance alive when the root opens a project text route', async () => {
    await createRouterFixture();

    await expect(router.navigateByUrl('/')).resolves.toBe(true);
    await settleUi();
    expect(projectShellInstances).toHaveLength(1);
    const projectShell = projectShellInstances[0];
    expect(projectShellDestroyCount).toBe(0);

    await expect(router.navigateByUrl('/projects/p/text')).resolves.toBe(true);
    await settleUi();

    expect(router.url).toBe('/projects/p/text');
    expect(projectShellInstances).toEqual([projectShell]);
    expect(projectShellDestroyCount).toBe(0);
  });
  it('preserves projectExistsGuardLazy on deep links and blocks missing projects', async () => {
    await createRouterFixture();

    await expect(router.navigateByUrl('/projects')).resolves.toBe(true);
    await settleUi();
    const workspaceShell = workspaceShellInstances[0];

    projectExistsGuardMock.mockResolvedValueOnce(false);
    await expect(router.navigateByUrl('/projects/missing/text')).resolves.toBe(false);
    await settleUi();

    expect(router.url).toBe('/projects');
    expect(workspaceShellInstances).toEqual([workspaceShell]);
    expect(projectExistsGuardMock).toHaveBeenCalledTimes(1);
    const [routeSnapshot] = projectExistsGuardMock.mock.calls[0] as [
      { params: { projectId?: string } },
    ];
    expect(routeSnapshot.params.projectId).toBe('missing');
  });

  it('preserves unsavedChangesGuardLazy when leaving a project deep link', async () => {
    await createRouterFixture();

    await expect(router.navigateByUrl('/projects/p/text')).resolves.toBe(true);
    await settleUi();
    const workspaceShell = workspaceShellInstances[0];
    const projectShell = projectShellInstances[projectShellInstances.length - 1];
    expect(projectShell).toBeInstanceOf(ProjectShellStubComponent);
    expect(doubles.unsavedChanges.canDeactivate).not.toHaveBeenCalled();

    doubles.unsavedChanges.canDeactivate.mockResolvedValueOnce(false);
    await expect(router.navigateByUrl('/projects')).resolves.toBe(false);
    await settleUi();

    expect(router.url).toBe('/projects/p/text');
    expect(workspaceShellInstances).toEqual([workspaceShell]);
    expect(doubles.unsavedChanges.canDeactivate).toHaveBeenCalledTimes(1);
    const [component, currentRoute, currentState, nextState] =
      doubles.unsavedChanges.canDeactivate.mock.calls[0] as [
        unknown,
        { params: { projectId?: string } },
        { url: string },
        { url: string },
      ];
    expect(component).toBe(projectShell);
    expect(currentRoute.params.projectId).toBe('p');
    expect(currentState.url).toBe('/projects/p/text');
    expect(nextState.url).toBe('/projects');

    doubles.unsavedChanges.canDeactivate.mockResolvedValueOnce(true);
    await expect(router.navigateByUrl('/projects')).resolves.toBe(true);
    await settleUi();

    expect(router.url).toBe('/projects');
    expect(workspaceShellInstances).toEqual([workspaceShell]);
  });
});
