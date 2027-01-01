import { inject, Injector, runInInjectionContext } from '@angular/core';
import { CanActivateFn, CanDeactivateFn, Router, Routes, UrlMatcher } from '@angular/router';
import { firstValueFrom, isObservable } from 'rxjs';
import { environment } from './environments/environment';
import { ProjectShellComponent } from './app/core/shell/project-shell.component';
import { WorkspaceShellComponent } from './workspace-shell.component';

import { developmentPreviewRoutes } from './app/dev-preview/demo-preview-routes';
export { developmentPreviewRoutes } from './app/dev-preview/demo-preview-routes';

const readBootFlag = (key: string, fallback: boolean): boolean => {
  if (typeof window === 'undefined') return fallback;
  const flags = (window as Window & { __NANOFLOW_BOOT_FLAGS__?: Record<string, unknown> }).__NANOFLOW_BOOT_FLAGS__;
  const value = flags?.[key];
  return typeof value === 'boolean' ? value : fallback;
};

const ROUTE_GUARD_LAZY_IMPORT_ENABLED = readBootFlag('ROUTE_GUARD_LAZY_IMPORT_V1', true);
let authGuardModulePromise: Promise<typeof import('./services/guards/auth.guard')> | null = null;
let projectGuardModulePromise: Promise<typeof import('./services/guards/project.guard')> | null = null;
let unsavedChangesGuardModulePromise: Promise<typeof import('./services/guards/unsaved-changes.guard')> | null = null;
let restoreFenceModulePromise: Promise<
  typeof import('./services/local-backup-ui-restore-pre-actionqueue-fence.service')
> | null = null;

const loadAuthGuardModule = () =>
  (authGuardModulePromise ??= import('./services/guards/auth.guard'));
const loadProjectGuardModule = () =>
  (projectGuardModulePromise ??= import('./services/guards/project.guard'));
const loadUnsavedChangesGuardModule = () =>
  (unsavedChangesGuardModulePromise ??= import('./services/guards/unsaved-changes.guard'));
const loadRestoreFenceModule = () =>
  (restoreFenceModulePromise ??= import(
    './services/local-backup-ui-restore-pre-actionqueue-fence.service'
  ));

if (!ROUTE_GUARD_LAZY_IMPORT_ENABLED) {
  // 运行时回滚：立即预热守卫模块，逼近旧路径行为（不阻塞构建）。
  void loadAuthGuardModule();
  void loadProjectGuardModule();
  void loadUnsavedChangesGuardModule();
  void loadRestoreFenceModule();
}

/**
 * 路由守卫懒加载包装器
 *
 * 目标：将重型守卫依赖（尤其是同步链路）移出 main 初始静态闭包。
 *
 * 【关键修复】inject() 必须在同步调用栈中执行，await 之后注入上下文丢失。
 * 因此必须在 await 前捕获 Injector，再用 runInInjectionContext 恢复上下文。
 */
export const requireAuthGuardLazy: CanActivateFn = async (route, state) => {
  // 关键：在 await 之前捕获注入上下文，否则 async 恢复后 inject() 会抛 NG0203
  const injector = inject(Injector);
  try {
    const module = await loadAuthGuardModule();
    const result = runInInjectionContext(injector, () => module.requireAuthGuard(route, state));
    if (isObservable(result)) {
      return firstValueFrom(result);
    }
    return result;
  } catch {
    // 守卫懒加载失败（网络异常 / SW 缓存损坏 / 碎片 JS 缺失）时
    // 不能阻断路由，否则 WorkspaceShellComponent 永远不挂载，
    // 启动壳卡死且无安全超时。允许挂载，壳层自行处理登录 UI。
    return true;
  }
};

export const preActionQueueRestoreFenceGuardLazy: CanActivateFn = async () => {
  const injector = inject(Injector);
  try {
    await runRestoreFence(injector);
  } catch {
    // ActionQueue's sole activation path repeats the fail-closed fence before storage load.
  }
  return true;
};

async function runRestoreFence(injector: Injector) {
  const [fenceModule, authModule, authConfigModule] = await Promise.all([
    loadRestoreFenceModule(),
    import('./services/auth.service'),
    import('./config/auth.config'),
  ]);
  const auth = injector.get(authModule.AuthService);
  const ownerUserId = auth.currentUserId() ?? authConfigModule.AUTH_CONFIG.LOCAL_MODE_USER_ID;
  const identityFence = auth.captureAuthIdentityFence();
  return await injector.get(fenceModule.LocalBackupUiRestorePreActionQueueFenceService).run({
    ownerUserId,
    isCurrent: () => (
      (auth.currentUserId() ?? authConfigModule.AUTH_CONFIG.LOCAL_MODE_USER_ID) === ownerUserId
      && auth.captureAuthIdentityFence() === identityFence
    ),
  });
}

export const requireAuthThenRestoreFenceGuardLazy: CanActivateFn = async (route, state) => {
  const injector = inject(Injector);
  const authResultValue = runInInjectionContext(
    injector,
    () => requireAuthGuardLazy(route, state),
  );
  const authResult = isObservable(authResultValue)
    ? await firstValueFrom(authResultValue)
    : await authResultValue;
  if (authResult !== true) return authResult;
  const fenceResult = runInInjectionContext(
    injector,
    () => preActionQueueRestoreFenceGuardLazy(route, state),
  );
  return isObservable(fenceResult)
    ? await firstValueFrom(fenceResult)
    : await fenceResult;
};

export const projectExistsGuardLazy: CanActivateFn = async (route, state) => {
  // 关键：在 await 之前捕获注入上下文，否则 async 恢复后 inject() 会抛 NG0203
  const injector = inject(Injector);
  const router = inject(Router);
  const navigation = router.getCurrentNavigation();
  // Cancelling the first deep link would leave an empty router outlet. Only
  // redirect the original navigation, never a later route or a mounted editor.
  const isInitial = () => navigation && !navigation.previousNavigation
    && router.getCurrentNavigation()?.id === navigation.id;
  const reject = () => isInitial() ? router.parseUrl('/projects') : false;
  let recoveryCleared = false;
  try {
    const restoreFence = await runRestoreFence(injector);
    if (restoreFence.status !== 'CLEAR') {
      if (isInitial()) window.dispatchEvent(new Event('nanoflow:restore-blocked'));
      return false;
    }
    recoveryCleared = true;

    const module = await loadProjectGuardModule();
    const result = runInInjectionContext(injector, () => module.projectExistsGuard(route, state));
    const decision = isObservable(result) ? await firstValueFrom(result) : await result;
    return decision === false ? reject() : decision;
  } catch {
    // Project data must not hydrate until the restore fence can be verified.
    if (recoveryCleared) return reject();
    if (isInitial()) window.dispatchEvent(new Event('nanoflow:restore-blocked'));
    return false;
  }
};
export const projectExistsGuardWhenPresentLazy: CanActivateFn = (route, state) => {
  if (!route.params['projectId']) return true;
  return projectExistsGuardLazy(route, state);
};

export const unsavedChangesGuardLazy: CanDeactivateFn<unknown> = async (
  component,
  currentRoute,
  currentState,
  nextState
) => {
  const injector = inject(Injector);
  try {
    const module = await loadUnsavedChangesGuardModule();
    const guard = injector.get(module.UnsavedChangesGuard);
    return guard.canDeactivate(component, currentRoute, currentState, nextState);
  } catch {
    // 懒加载失败时放行，避免 guard chunk/SW 缓存异常阻断导航。
    return true;
  }
};

/**
 * 应用路由配置
 * 支持项目深度链接和视图状态保持
 * 
 * 路由结构：
 * - /projects - 项目列表（WorkspaceShell + ProjectShell）
 * - /projects/:projectId - 项目视图外壳（ProjectShellComponent）
 *   - /projects/:projectId/text - 文本视图模式（子路由）
 *   - /projects/:projectId/flow - 流程图模式（子路由）
 *   - /projects/:projectId/task/:taskId - 定位到特定任务（子路由）
 * 
 * 【P2-38 修复】使用父子路由结构
 * 原来 4 个兄弟路由各自加载 ProjectShellComponent，
 * 导致在 /text ↔ /flow 之间导航时组件被销毁重建。
 * 现在 :projectId 作为父路由，text/flow/task 作为无组件子路由，
 * ProjectShellComponent 在子路由切换时保持存活。
 * 
 * 路由守卫：
 * - requireAuthGuard: 强制登录验证（数据归属权保障）
 * - projectExistsGuard: 项目存在性检查
 * 
 * 认证策略说明：
 * 采用「强制登录」模式，所有数据操作都需要明确的 user_id：
 * 1. 简化 Supabase RLS 策略 - 所有操作都有明确的数据归属
 * 2. 避免「幽灵数据」问题 - 无需处理匿名数据到正式账户的迁移
 * 3. 保障数据安全 - 防止未授权访问和垃圾数据注入
 */
const matchProjectShellPath: UrlMatcher = (segments) => {
  const projectSegment = segments[0];
  if (!projectSegment) {
    return { consumed: [] };
  }
  return {
    consumed: [projectSegment],
    posParams: { projectId: projectSegment },
  };
};

const workspaceShellChildren: Routes = [
  // 根/列表与项目路径共用同一个 ProjectShell 路由身份；仅项目参数存在时运行项目守卫。
  {
    matcher: matchProjectShellPath,
    canActivate: [projectExistsGuardWhenPresentLazy],
    canDeactivate: [unsavedChangesGuardLazy],
    component: ProjectShellComponent,
    children: [
      // 默认视图（无后缀路径）
      {
        path: '',
        pathMatch: 'full',
        children: [],
      },
      // 文本视图模式
      { path: 'text', children: [] },
      // 流程图模式
      { path: 'flow', children: [] },
      // 定位到特定任务（深度链接）
      { path: 'task/:taskId', children: [] },
    ],
  },
];
const matchWorkspacePath: UrlMatcher = (segments) => {
  if (segments.length === 0) {
    return { consumed: [] };
  }
  if (segments[0]?.path === 'projects') {
    return { consumed: [segments[0]] };
  }
  return null;
};

export const routes: Routes = [
  ...developmentPreviewRoutes(environment.production),
  // 根路径和兼容路径共享同一壳实例，启动时导航不会重建工作区。
  {
    matcher: matchWorkspacePath,
    component: WorkspaceShellComponent,
    children: workspaceShellChildren,
  },
  
  // 密码重置回调页面 - 使用专门的组件处理 token
  // 注意：此路由故意不添加 authGuard，因为：
  // 1. 用户是通过邮箱链接跳转到此页面的，此时尚未登录
  // 2. Supabase 的密码重置 token 会通过 URL fragment 传递
  // 3. 该页面不涉及敏感数据，只用于设置新密码
  { 
    path: 'reset-password', 
    loadComponent: () => import('./app/shared/components/reset-password.component').then(m => m.ResetPasswordComponent)
  },

  {
    path: 'auth/callback',
    loadComponent: () => import('./app/shared/components/auth-callback.component').then(m => m.AuthCallbackComponent)
  },
  
  // 致命错误页面
  { 
    path: 'error', 
    loadComponent: () => import('./app/shared/components/error-page.component').then(m => m.ErrorPageComponent)
  },
  
  // 404 页面
  { 
    path: 'not-found', 
    loadComponent: () => import('./app/shared/components/not-found.component').then(m => m.NotFoundComponent)
  },
  
  // 兜底路由 - 重定向到 404
  { path: '**', redirectTo: '/not-found' }
];
