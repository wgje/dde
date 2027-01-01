import { Injector, inject } from '@angular/core';
import { CanActivateFn, Router, ActivatedRouteSnapshot } from '@angular/router';
import { ProjectStateService } from '../project-state.service';
import { SyncCoordinatorService } from '../sync-coordinator.service';
import { UserSessionService } from '../user-session.service';
import { ToastService } from '../toast.service';
import { SentryLazyLoaderService } from '../sentry-lazy-loader.service';
import { GUARD_CONFIG } from '../../config';

const PROJECT_ROUTE_CATALOG_WAIT_MS = 5000;
const PROJECT_ROUTE_REPORT_INTERVAL_MS = 10 * 60_000;
const projectRouteLastReportedAt = new WeakMap<SentryLazyLoaderService, number>();

interface ProjectGuardSessionContext {
  sessionGeneration: number;
  userId: string | null;
}

function captureProjectGuardSession(userSession: UserSessionService): ProjectGuardSessionContext {
  return {
    sessionGeneration: userSession.getCurrentSessionGeneration(),
    userId: userSession.currentUserId(),
  };
}

function isProjectGuardSessionCurrent(
  userSession: UserSessionService,
  context: ProjectGuardSessionContext,
): boolean {
  return userSession.isSessionContextCurrent(context.sessionGeneration, context.userId);
}

interface ProjectGuardDependencies {
  injector: Injector;
  projectState: ProjectStateService;
  syncCoordinator: SyncCoordinatorService;
  userSession: UserSessionService;
  router: Router;
  toast: ToastService;
}

interface ProjectRouteEvaluationContext extends ProjectGuardDependencies {
  projectId: string;
  isSessionCurrent: () => boolean;
}

function injectProjectGuardDependencies(): ProjectGuardDependencies {
  return {
    injector: inject(Injector),
    projectState: inject(ProjectStateService),
    syncCoordinator: inject(SyncCoordinatorService),
    userSession: inject(UserSessionService),
    router: inject(Router),
    toast: inject(ToastService),
  };
}

function isProjectRouteRejected(context: ProjectRouteEvaluationContext): boolean {
  // The catalog decides access. The workspace waits for the authorized project's local projection.
  return context.userSession.canAuthoritativelyRejectProjectRoute()
    && !context.userSession.isProjectAuthoritativelyAccessible(context.projectId);
}

async function waitForProjectRouteCatalog(context: ProjectRouteEvaluationContext): Promise<void> {
  const deadline = Date.now() + PROJECT_ROUTE_CATALOG_WAIT_MS;
  while (context.syncCoordinator.isLoadingRemote() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, GUARD_CONFIG.CHECK_INTERVAL));
    if (!context.isSessionCurrent() || !isProjectRouteRejected(context)) return;
  }
}

function reportProjectRouteRejection(injector: Injector): void {
  try {
    const reporter = injector.get(SentryLazyLoaderService);
    const now = Date.now();
    const previous = projectRouteLastReportedAt.get(reporter);
    if (previous !== undefined && now >= previous && now - previous < PROJECT_ROUTE_REPORT_INTERVAL_MS) return;
    reporter.captureMessage('项目不存在', {
      level: 'warning',
      tags: { operation: 'project-route', reason: 'access-denied' },
    });
    projectRouteLastReportedAt.set(reporter, now);
  } catch {
    // Observability cannot change a route decision.
  }
}

function rejectProjectRoute(context: ProjectRouteEvaluationContext): false {
  reportProjectRouteRejection(context.injector);
  context.toast.error('项目不存在', '请求的项目可能已被删除或您没有访问权限');
  void context.router.navigate(['/projects']);
  return false;
}

/**
 * 项目存在性守卫
 * 
 * 【重构】本地优先策略：
 * - 优先使用本地缓存数据放行
 * - 项目不存在时，等待云端同步（给深链接一个机会）
 * - 仅在目录加载结束且能确认当前项目不可访问时拒绝路由
 * 
 * 单用户场景：直接注入子服务获取项目数据
 */
export const projectExistsGuard: CanActivateFn = async (route: ActivatedRouteSnapshot, _state) => {
  const dependencies = injectProjectGuardDependencies();
  const projectId = route.params['projectId'];
  if (!projectId) return true;

  const beforePrehydrate = captureProjectGuardSession(dependencies.userSession);
  dependencies.userSession.prehydrateFromSnapshot();
  const sessionContext = captureProjectGuardSession(dependencies.userSession);
  // A verified startup snapshot can establish the first owner synchronously.
  // Capture the async fence afterwards, but reject actual account/epoch changes.
  if (beforePrehydrate.sessionGeneration !== sessionContext.sessionGeneration
    || (beforePrehydrate.userId !== null && beforePrehydrate.userId !== sessionContext.userId)) {
    return false;
  }
  const navigationId = dependencies.router.getCurrentNavigation()?.id;
  const isSessionCurrent = () => isProjectGuardSessionCurrent(dependencies.userSession, sessionContext)
    && (navigationId === undefined || dependencies.router.getCurrentNavigation()?.id === navigationId);
  const context = { ...dependencies, projectId, isSessionCurrent };
  // The shell owns loadProjects(): starting it here increments the generation
  // captured above and cancels the very navigation needed to mount the shell.
  const isFirstLoad = dependencies.projectState.projects().length === 0;
  // Allow an already queued owner or navigation change to invalidate this decision.
  await Promise.resolve();
  if (!isSessionCurrent()) return false;

  if (!isProjectRouteRejected(context)) {
    dependencies.userSession.refreshCatalogForUnresolvedProjectRoute(projectId);
    return true;
  }
  if (dependencies.syncCoordinator.isLoadingRemote()) {
    await waitForProjectRouteCatalog(context);
    if (!isSessionCurrent()) return false;
    if (!isProjectRouteRejected(context)) return true;
    // An in-flight refresh may still confirm this project. Keep the current route.
    if (dependencies.syncCoordinator.isLoadingRemote()) return false;
  }
  const decision = await dependencies.userSession.verifyProjectRouteAccess(projectId);
  if (!isSessionCurrent() || decision === 'unconfirmed') return false;
  if (decision === 'accessible') return true;
  if (isFirstLoad) {
    void dependencies.router.navigate(['/projects']);
    return false;
  }
  return rejectProjectRoute(context);
};

// projectAccessGuard 别名已移除
// 单用户场景下统一使用 projectExistsGuard
