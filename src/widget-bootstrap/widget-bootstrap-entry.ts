import {
  ComponentRef,
  WritableSignal,
  createComponent,
  effect,
  runInInjectionContext,
  signal,
} from '@angular/core';
import { WorkspaceStartupHintOverlaysComponent } from '../app/core/shell/workspace-startup-hint-overlays.component';
import type { WorkspaceShellTemplateSurface } from '../app/core/shell/workspace-shell-template-surface.factory';
import {
  hasAndroidWidgetBootstrapFlag,
  resolveAndroidWidgetBootstrapRequest,
} from '../utils/startup-entry-intent';
import { requestWorkspaceLoginHandoff } from '../utils/widget-bootstrap-entry-location';
import {
  createWidgetBootstrapRuntime,
  type WidgetBootstrapRuntime,
  type WidgetBootstrapRuntimeOptions,
} from './widget-bootstrap-runtime';
import {
  WidgetBootstrapStatusComponent,
  type WidgetBootstrapStatusRole,
} from './widget-bootstrap-status.component';

export interface WidgetBootstrapEntryOptions extends WidgetBootstrapRuntimeOptions {}

export interface WidgetBootstrapEntryHandle {
  readonly root: HTMLElement;
  readonly runtime: WidgetBootstrapRuntime | null;
  readonly overlay: ComponentRef<WorkspaceStartupHintOverlaysComponent> | null;
  destroy(): void;
}

/**
 * Boots the minimal Android widget bootstrap island. It does not import or
 * construct AppComponent, Router, AuthService, AppCore/sync stores, or Guard.
 */
export async function startWidgetBootstrapEntry(
  options: WidgetBootstrapEntryOptions = {},
): Promise<WidgetBootstrapEntryHandle> {
  const windowRef = options.windowRef ?? window;
  const documentRef = options.documentRef ?? document;
  const initialHref = windowRef.location.href;
  const hasBootstrapFlag = hasAndroidWidgetBootstrapFlag(initialHref);
  const initialRequest = resolveAndroidWidgetBootstrapRequest(initialHref);

  if (hasBootstrapFlag && !initialRequest) {
    const invalid = renderStatusOnly(
      documentRef,
      '小组件初始化参数无效或不受信任；待同步操作未执行。',
      'widget-bootstrap-invalid',
    );
    dismissInitialLoader(documentRef);
    return {
      ...invalid,
      runtime: null,
      overlay: null,
    };
  }

  let runtime: WidgetBootstrapRuntime;
  try {
    runtime = await createWidgetBootstrapRuntime(options);
  } catch {
    const failed = renderStatusOnly(
      documentRef,
      '小组件初始化启动失败；待同步操作未执行，请稍后重试。',
      'widget-bootstrap-startup-failed',
    );
    dismissInitialLoader(documentRef);
    return {
      ...failed,
      runtime: null,
      overlay: null,
    };
  }

  const root = createEntryRoot(documentRef);
  const statusHost = documentRef.createElement('div');
  root.appendChild(statusHost);
  const status = createComponent(WidgetBootstrapStatusComponent, {
    environmentInjector: runtime.appRef.injector,
    hostElement: statusHost,
  });
  status.setInput('visible', false);
  runtime.appRef.attachView(status.hostView);
  status.changeDetectorRef.detectChanges();
  status.setInput('actionHandler', () => {
    try {
      requestWorkspaceLoginHandoff(windowRef.sessionStorage);
    } catch {
      // Navigation still reaches the normal workspace login surfaces when storage is blocked.
    }
    try {
      openNanoFlowLogin(windowRef);
    } catch {
      runtime.warningMessage.set('无法打开 NanoFlow 登录，请稍后重试。');
    }
  });

  const overlayHost = documentRef.createElement('div');
  root.appendChild(overlayHost);
  const overlay = createComponent(WorkspaceStartupHintOverlaysComponent, {
    environmentInjector: runtime.appRef.injector,
    hostElement: overlayHost,
  });
  const surface = createOverlaySurface(runtime.pendingCallback, runtime.controller);
  overlay.setInput('template', surface as unknown as WorkspaceShellTemplateSurface);
  runtime.appRef.attachView(overlay.hostView);
  overlay.changeDetectorRef.detectChanges();

  let destroyed = false;
  const render = (): void => {
    if (destroyed) return;
    const nextStatus = resolveStatus(runtime);
    status.setInput('message', nextStatus.message);
    status.setInput('role', nextStatus.role);
    status.setInput('visible', nextStatus.message.length > 0);
    status.setInput('actionLabel', nextStatus.actionLabel);
    status.changeDetectorRef.detectChanges();
    overlay.changeDetectorRef.detectChanges();
  };
  const effectRef = runInInjectionContext(runtime.appRef.injector, () => effect(() => {
    runtime.session.sessionInitialized();
    runtime.session.currentUserId();
    runtime.session.sessionUnavailable();
    runtime.pendingBootstrap();
    runtime.pendingCallback();
    runtime.warningMessage();
    render();
  }));

  runtime.restorePending();
  if (initialRequest) {
    runtime.captureRoute(initialHref);
  }
  void runtime.startSession().catch(() => undefined);
  dismissInitialLoader(documentRef);
  render();

  return {
    root,
    runtime,
    overlay,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      try {
        effectRef.destroy();
      } catch {
        // Best effort cleanup.
      }
      try {
        status.destroy();
      } catch {
        // Best effort cleanup.
      }
      try {
        overlay.destroy();
      } catch {
        // Best effort cleanup.
      }
      runtime.dispose();
      root.remove();
    },
  };
}

function createOverlaySurface(
  pendingCallback: WritableSignal<unknown>,
  controller: WidgetBootstrapRuntime['controller'],
): WorkspaceShellTemplateSurface {
  return {
    state: {
      floatingNoticeChrome: {
        blockingStartupHintOverlayVisible: signal(false),
        compactStartupHintBannerVisible: signal(false),
        compactStartupHintBannerTop: signal('12px'),
      },
    },
    startup: {
      pendingAndroidWidgetManualCallback: pendingCallback,
      androidWidgetLazyLoad: {
        continueManualCallback: () => controller.continueManualCallback(),
        useIntentFallback: () => controller.useIntentFallback(),
        dismissManualCallback: () => controller.dismissManualCallback(),
      },
    },
  } as unknown as WorkspaceShellTemplateSurface;
}

const LOGIN_ACTION_LABEL = '打开 NanoFlow 登录';

interface ResolvedWidgetBootstrapStatus {
  readonly message: string;
  readonly role: WidgetBootstrapStatusRole;
  readonly actionLabel: string;
}

function resolveStatus(runtime: WidgetBootstrapRuntime): ResolvedWidgetBootstrapStatus {
  if (runtime.pendingCallback()) return { message: '', role: 'status', actionLabel: '' };
  if (runtime.warningMessage()) {
    return { message: runtime.warningMessage() ?? '', role: 'alert', actionLabel: '' };
  }
  if (runtime.session.sessionUnavailable()) {
    return {
      message: '当前登录会话暂不可用；待同步操作未执行，请稍后重试。',
      role: 'alert',
      actionLabel: LOGIN_ACTION_LABEL,
    };
  }
  if (!runtime.session.sessionInitialized()) {
    return { message: '正在确认登录会话…', role: 'status', actionLabel: '' };
  }
  if (!runtime.session.currentUserId()) {
    return {
      message: '当前没有已登录的 NanoFlow 会话，请先在 NanoFlow 登录后再从小组件重试。',
      role: 'alert',
      actionLabel: LOGIN_ACTION_LABEL,
    };
  }
  if (runtime.pendingBootstrap()) {
    return { message: '正在完成小组件初始化…', role: 'status', actionLabel: '' };
  }
  return { message: '没有待完成的组件初始化请求。', role: 'status', actionLabel: '' };
}

function openNanoFlowLogin(windowRef: Window): void {
  const target = new URL('/', windowRef.location.href);
  target.search = '';
  target.hash = '';
  windowRef.location.replace(target.href);
}

function createEntryRoot(documentRef: Document): HTMLElement {
  const root = documentRef.createElement('div');
  root.id = 'widget-bootstrap-root';
  root.dataset['testid'] = 'widget-bootstrap-entry';
  root.style.cssText = [
    'position:relative',
    'min-height:100dvh',
    'box-sizing:border-box',
    'background:var(--theme-bg,#f9f8f6)',
    'color:var(--theme-text,#292524)',
  ].join(';');
  const host = documentRef.querySelector('app-root') ?? documentRef.body ?? documentRef.documentElement;
  host?.appendChild(root);
  return root;
}

function renderStatusOnly(
  documentRef: Document,
  message: string,
  testId: string,
): Pick<WidgetBootstrapEntryHandle, 'root' | 'destroy'> {
  const root = createEntryRoot(documentRef);
  root.dataset['testid'] = testId;
  const status = documentRef.createElement('div');
  status.dataset['testid'] = 'widget-bootstrap-status';
  status.setAttribute('role', 'alert');
  status.style.cssText = 'max-width:32rem;margin:0 auto;padding:24px 16px;font:inherit;line-height:1.6;text-align:center;color:var(--theme-text,#57534e);';
  status.textContent = message;
  root.appendChild(status);
  return {
    root,
    destroy: () => root.remove(),
  };
}

function dismissInitialLoader(documentRef: Document): void {
  const loader = documentRef.getElementById('initial-loader');
  loader?.remove();
  try {
    const windowRef = documentRef.defaultView;
    if (windowRef) {
      (windowRef as Window & { __NANOFLOW_BOOT_STAGE__?: string }).__NANOFLOW_BOOT_STAGE__ = 'ready';
      windowRef.dispatchEvent(new CustomEvent('nanoflow:boot-stage', { detail: { stage: 'ready' } }));
    }
  } catch {
    // Loader dismissal is best effort; the minimal status view remains visible.
  }
}