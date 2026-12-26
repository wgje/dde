import { Injector, inject } from '@angular/core';
import { CanActivateFn, Router, ActivatedRouteSnapshot } from '@angular/router';
import { ProjectStateService } from '../project-state.service';
import { SyncCoordinatorService } from '../sync-coordinator.service';
import { UserSessionService } from '../user-session.service';
import { ToastService } from '../toast.service';
import { SentryLazyLoaderService } from '../sentry-lazy-loader.service';
import { GUARD_CONFIG } from '../../config';

/** 等待种子数据稳定（毫秒）- 让 loadProjects 内部初始化完成 */
const SEED_DATA_STABILIZE_MS = 100;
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

/**
 * 【重构】本地优先的数据初始化检查
 * 
 * 新策略（来自高级顾问建议）：
 * - Guard 的职责仅是"检查是否有足够数据来绘制 UI"
 * - 不再等待云端同步完成
 * - 如果有本地缓存，立即放行
 * - 如果是首次安装（无缓存），也放行但标记 isFirstLoad
 * - 后台同步由组件 ngOnInit 触发，不阻塞 UI
 * 
 * @returns { loaded: true } 总是返回 true（不再阻塞）
 *          { isFirstLoad: boolean } 是否首次加载（无本地缓存）
 */
async function ensureDataAvailable(
  projectState: ProjectStateService,
  syncCoordinator: SyncCoordinatorService,
  userSession: UserSessionService,
  _toast: ToastService,
  isSessionCurrent: () => boolean,
  _maxWaitMs: number = GUARD_CONFIG.DATA_INIT_TIMEOUT
): Promise<{ loaded: boolean; isFirstLoad: boolean }> {
  const startTime = Date.now();
  const checkInterval = 50; // 快速检查间隔
  const maxQuickWait = 200; // 最多等待 200ms 让本地数据加载完成

  if (!isSessionCurrent()) return { loaded: false, isFirstLoad: false };
  
  // 1. 快速检查：Store 中是否已有数据
  if (projectState.projects().length > 0) {
    return { loaded: true, isFirstLoad: false };
  }
  
  // 2. 如果 Store 为空，等待本地缓存加载（最多 200ms）
  // 这是为了等待 loadOfflineSnapshot() 完成
  while (Date.now() - startTime < maxQuickWait) {
    if (projectState.projects().length > 0) {
      return { loaded: true, isFirstLoad: false };
    }
    await new Promise(resolve => setTimeout(resolve, checkInterval));
    if (!isSessionCurrent()) return { loaded: false, isFirstLoad: false };
  }
  
  // 3. 如果仍无数据，触发 loadProjects（会创建种子项目）
  // 但不等待云端同步完成
  if (projectState.projects().length === 0) {
    const isLoadingRemote = syncCoordinator.isLoadingRemote();
    
    // 如果没有在加载，触发加载
    if (!isLoadingRemote) {
      if (!isSessionCurrent()) return { loaded: false, isFirstLoad: false };
      // 不阻塞等待 - loadProjects 内部会先加载本地缓存/种子数据
      userSession.loadProjects().catch(() => {
        // 静默处理，loadProjects 内部已有兜底
      });
      
      // 再等待一小段时间让种子数据生成
        await new Promise(resolve => setTimeout(resolve, SEED_DATA_STABILIZE_MS));
        if (!isSessionCurrent()) return { loaded: false, isFirstLoad: false };
    }
    
    // 如果还是没有数据，说明是首次加载或加载失败
    // 但仍然放行，让用户看到 UI（可能是骨架屏或空状态）
    if (projectState.projects().length === 0) {
      return { loaded: true, isFirstLoad: true };
    }
  }
  
  return { loaded: true, isFirstLoad: false };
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
  const dataResult = await ensureDataAvailable(
    dependencies.projectState,
    dependencies.syncCoordinator,
    dependencies.userSession,
    dependencies.toast,
    isSessionCurrent,
  );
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
  if (dataResult.isFirstLoad) {
    void dependencies.router.navigate(['/projects']);
    return false;
  }
  return rejectProjectRoute(context);
};

// projectAccessGuard 别名已移除
// 单用户场景下统一使用 projectExistsGuard
