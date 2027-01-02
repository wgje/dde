import { readFileSync } from 'node:fs';
import { DeferBlockBehavior, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RECOVERABLE_SYNC_ERROR_MESSAGES } from '../../config/sync.config';
import { SyncStatusComponent } from '../shared/components/sync-status.component';
import { WorkspaceSidebarPanelComponent } from '../core/shell/workspace-sidebar-panel.component';
import { AndroidBrowserFullscreenService } from '../core/shell/android-browser-fullscreen.service';
import { DemoSidebarPreviewComponent } from './demo-sidebar-preview.component';

async function render(state: string) {
  const definition = (WorkspaceSidebarPanelComponent as unknown as {
    ɵcmp: { inputs: Record<string, unknown> };
  }).ɵcmp;
  definition.inputs = { ...definition.inputs, template: ['template', 1, null] };
  await TestBed.configureTestingModule({ imports: [DemoSidebarPreviewComponent], deferBlockBehavior: DeferBlockBehavior.Playthrough }).compileComponents();
  const syncDefinition = (SyncStatusComponent as unknown as { ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> } }).ɵcmp;
  syncDefinition.inputs = { ...syncDefinition.inputs, embedded: ['embedded', 1, null], sidebarSummary: ['sidebarSummary', 1, null] };
  syncDefinition.outputs = { ...syncDefinition.outputs, openQueueCenter: 'openQueueCenterEvent', openConflictCenter: 'openConflictCenterEvent' };
  const view = TestBed.createComponent(DemoSidebarPreviewComponent);
  view.componentRef.setInput('state', state);
  view.detectChanges();
  await view.whenStable();
  view.detectChanges();
  return view;
}

afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); });

describe('real sidebar preview', () => {
  it('Android 浏览器侧栏可切换全屏，预览不调用真实浏览器也不持久化', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const network = vi.spyOn(globalThis, 'fetch');
    const view = await render('browser-mobile');
    const button = () => view.nativeElement.querySelector('[data-testid="browser-fullscreen"]') as HTMLButtonElement;
    expect(view.debugElement.query(By.directive(WorkspaceSidebarPanelComponent))).toBeTruthy();
    expect(button()?.getAttribute('aria-label')).toBe('进入全屏');
    const initial = document.fullscreenElement;
    button().click();
    view.detectChanges();
    expect(button().getAttribute('aria-label')).toBe('退出全屏');
    expect(document.fullscreenElement).toBe(initial);
    button().click();
    view.detectChanges();
    expect(button().getAttribute('aria-label')).toBe('进入全屏');
    expect(storage).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    view.destroy();
  });

  it('全屏结果链接直接就绪，切换到普通手机样例后没有浏览器全屏按钮', async () => {
    const realToggle = vi.spyOn(AndroidBrowserFullscreenService.prototype, 'toggle');
    const view = await render('fullscreen-mobile');
    expect(view.nativeElement.querySelector('[aria-label="退出全屏"]')).toBeTruthy();
    expect(realToggle).not.toHaveBeenCalled();
    expect(view.componentInstance.memory.browserFullscreen.mode()).toBe('fullscreen');
    view.componentRef.setInput('state', 'mobile');
    view.detectChanges();
    expect(view.nativeElement.querySelector('[data-testid="browser-fullscreen"]')).toBeNull();
    view.destroy();
  });

  it.each(['rename', 'rename-mobile', 'description-edit', 'description-edit-mobile'])('shows the actual outlined editor immediately for %s', async state => {
    const view = await render(state);
    try {
      const selector = state.startsWith('rename') ? '[data-testid="project-rename-input"]' : '[data-testid="project-description-input"]';
      const input = view.nativeElement.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
      expect(input).not.toBeNull();
      expect(input.className).toContain('nf-outlined-');
      expect(view.componentInstance.memory.isMobile()).toBe(state.endsWith('-mobile'));
      input.value = '本页虚拟编辑';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      view.detectChanges();
      if (state.startsWith('rename')) {
        expect(input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))).toBe(true);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true }));
        view.detectChanges();
        expect(view.nativeElement.querySelector(selector)).toBe(input);
      }
      expect(view.componentInstance.memory.projects()[0].name).toBe('Alpha Protocol');
    } finally { view.destroy(); }
  });
  it.each(['default', 'tablet', 'mobile', 'expired', 'mobile-exception-stack', 'long-name'])('mounts the actual ready sidebar for %s', async state => {
    const view = await render(state);
    try {
      expect(view.debugElement.query(By.directive(WorkspaceSidebarPanelComponent))).not.toBeNull();
      const nav = view.nativeElement.querySelector('[aria-label="项目导航"]') as HTMLElement;
      expect(nav).not.toBeNull();
      expect(nav.style.width).toBe(state === 'mobile' || state === 'mobile-exception-stack' ? '240px' : '280px');
      expect(view.nativeElement.querySelectorAll('[data-testid="project-item"]')).toHaveLength(3);
      expect(view.nativeElement.querySelector('[data-testid="focus-tool-fallback"]')).not.toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="recorder-tool-fallback"]')).not.toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="login-btn"]') !== null).toBe(
        state !== 'expired' && state !== 'mobile-exception-stack',
      );
      const expired = state === 'expired' || state === 'mobile-exception-stack';
      expect(view.nativeElement.textContent).toContain(expired ? '登录已过期' : state === 'mobile' ? '同步状态' : '检查状态');
      expect(view.componentInstance.memory.sessionExpired()).toBe(state === 'expired' || state === 'mobile-exception-stack');
      expect(view.componentInstance.memory.isMobile()).toBe(state === 'mobile' || state === 'mobile-exception-stack');
      expect(view.nativeElement.querySelector('[data-testid="project-selector-backdrop"]') !== null).toBe(state === 'mobile' || state === 'mobile-exception-stack');
      if (state === 'expired' || state === 'mobile-exception-stack') expect(view.nativeElement.textContent).toContain('登录已过期');
      if (state === 'mobile-exception-stack') {
        expect(view.componentInstance.memory.currentUserId()).toBe('preview-expired-user');
        expect(view.componentInstance.memory.offlineMode()).toBe(true);
        expect(view.nativeElement.textContent).toContain('配置帮助');
      }
      if (state === 'long-name') expect(view.nativeElement.textContent).toContain('移动端与桌面端界面一致性优化及验收');
    } finally { view.destroy(); }
  });

  it('keeps the real follower sidebar visible and pointer-enabled', async () => {
    const view = await render('follower-recovery');
    try {
      const memory = view.componentInstance.memory;
      const nav = view.nativeElement.querySelector('[aria-label="项目导航"]') as HTMLElement;
      expect(memory.sharedFocusPhase()).toBe('focused');
      expect(memory.isReadOnlyFollower()).toBe(true);
      expect(nav.style.pointerEvents).toBe('auto');
      expect(nav.style.opacity).toBe('1');
      expect(memory.focusChrome.focusWorkspaceTakeoverActive()).toBe(false);
    } finally { view.destroy(); }
  });
  it('filters and selects only the virtual projects', async () => {
    const view = await render('default');
    try {
      const memory = view.componentInstance.memory;
      const secondId = memory.projects()[1].id;
      const rows = view.nativeElement.querySelectorAll('[data-testid="project-item"]');
      (rows[1] as HTMLElement).click();
      view.detectChanges();
      expect(memory.activeProjectId()).toBe(secondId);
      const input = view.nativeElement.querySelector('[aria-label="搜索项目或任务"]') as HTMLInputElement;
      input.value = '日常';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      view.detectChanges();
      expect(view.nativeElement.querySelectorAll('[data-testid="project-item"]')).toHaveLength(1);
      expect(view.nativeElement.querySelector('[data-testid="project-item"]').textContent).toContain('日常安排');
      (view.nativeElement.querySelector('[aria-label="清除搜索"]') as HTMLButtonElement).click();
      view.detectChanges();
      expect(memory.unifiedSearchQuery()).toBe('');
      expect(view.nativeElement.querySelectorAll('[data-testid="project-item"]')).toHaveLength(3);
    } finally { view.destroy(); }
  });

  it('keeps the mobile close and reopen actions contained to the fixture', async () => {
    const view = await render('mobile');
    try {
      (view.nativeElement.querySelector('[aria-label="关闭侧边栏"]') as HTMLButtonElement).click();
      view.detectChanges();
      expect(view.componentInstance.memory.isSidebarOpen()).toBe(false);
      expect(view.nativeElement.querySelector('[data-testid="project-selector-backdrop"]')).toBeNull();
      (view.nativeElement.querySelector('.preview-content button') as HTMLButtonElement).click();
      view.detectChanges();
      expect(view.componentInstance.memory.isSidebarOpen()).toBe(true);
      (view.nativeElement.querySelector('[data-testid="project-selector-backdrop"]') as HTMLElement).click();
      view.detectChanges();
      expect(view.componentInstance.memory.isSidebarOpen()).toBe(false);
    } finally { view.destroy(); }
  });

  it('opens the in-page login entry from the expired re-login action', async () => {
    const view = await render('expired');
    try {
      expect(view.nativeElement.querySelector('[data-testid="login-btn"]')).toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="user-menu"]')).not.toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="login-modal"]')).toBeNull();
      const relogin = view.nativeElement.querySelector('[data-testid="session-expired-relogin-button"]') as HTMLButtonElement;
      expect(relogin).not.toBeNull();
      relogin.click(); view.detectChanges();
      expect(view.componentInstance.memory.reloginRequested()).toBe(true);
      expect(view.componentInstance.memory.loginModalOpen()).toBe(true);
      expect(view.nativeElement.querySelector('[data-testid="login-modal"]')).not.toBeNull();
      expect(view.componentInstance.memory.result()).toContain('没有请求认证');
    } finally { view.destroy(); }
  });

  it('shows one compact recovery action in the dark mobile sidebar and restores the real sync summary', async () => {
    const view = await render('mobile-session-expired-dark');
    const host = view.nativeElement as HTMLElement;
    const relogin = () => host.querySelector<HTMLButtonElement>('[data-testid="session-expired-relogin-button"]');
    const summary = () => host.querySelector('[data-testid="sync-status-sidebar-summary"]');
    try {
      expect(view.debugElement.query(By.directive(WorkspaceSidebarPanelComponent))).not.toBeNull();
      expect(host.textContent?.match(/登录已过期/g)).toHaveLength(1);
      expect(summary()).toBeNull();
      expect(relogin()?.classList.contains('h-11')).toBe(true);
      relogin()?.click();
      view.detectChanges();
      expect(host.querySelector('[data-testid="login-modal"]')).not.toBeNull();

      view.componentRef.setInput('state', 'mobile-session-restored-dark');
      view.detectChanges();
      await view.whenStable();
      view.detectChanges();
      expect(relogin()).toBeNull();
      expect(host.textContent).not.toContain('登录已过期');
      expect(summary()?.textContent).toContain('已保存到云端');
      expect(host.querySelector('[data-testid="login-modal"]')).toBeNull();
    } finally { view.destroy(); }
  });

  it('renders the re-login result state without authenticating', async () => {
    const fetchSpy = typeof fetch === 'function' ? vi.spyOn(globalThis, 'fetch') : null;
    const view = await render('relogin-result');
    try {
      const memory = view.componentInstance.memory;
      expect(memory.sessionExpired()).toBe(true);
      expect(memory.loginModalOpen()).toBe(true);
      expect(view.nativeElement.querySelector('[data-testid="login-modal"]')).not.toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="session-expired-relogin-button"]')).not.toBeNull();
      expect(memory.result()).toBe('');
      expect(fetchSpy?.mock.calls.length ?? 0).toBe(0);
    } finally { view.destroy(); }
  });

  it('wires the real login modal to memory only', () => {
    const preview = readFileSync('src/app/dev-preview/demo-sidebar-preview.component.ts', 'utf8');
    const modal = readFileSync('src/app/shared/modals/login-modal.component.ts', 'utf8');
    expect(preview).toContain('LoginModalComponent');
    for (const forbidden of ['AuthService', 'AppAuthCoordinator', 'SupabaseClient', 'HttpClient']) {
      expect(preview).not.toContain(forbidden);
    }
    expect(modal.match(/inject[<(]/g)).toHaveLength(2);
    expect(modal).toContain('inject<ElementRef<HTMLElement>>(ElementRef)');
    expect(modal).toContain('inject(Injector)');
  });

  it('keeps the mobile exception stack scroll-bounded and primary actions outside it', async () => {
    const view = await render('mobile-exception-stack');
    try {
      const support = view.nativeElement.querySelector('[data-testid="sidebar-support-stack"]') as HTMLElement;
      const projects = view.nativeElement.querySelector('.flex-1.overflow-y-auto') as HTMLElement;
      const settings = view.nativeElement.querySelector('[data-testid="workspace-settings-button"]') as HTMLElement;
      const trash = view.nativeElement.querySelector('[aria-label="打开回收站"]') as HTMLElement;
      expect(support).not.toBeNull();
      expect(support.style.maxHeight).toContain('34dvh');
      expect(support.classList.contains('overflow-y-auto')).toBe(true);
      expect(projects).not.toBeNull();
      expect(settings.closest('[data-testid="sidebar-support-stack"]')).toBeNull();
      expect(trash.closest('[data-testid="sidebar-support-stack"]')).toBeNull();
      const relogin = view.nativeElement.querySelector('[data-testid="session-expired-relogin-button"]') as HTMLButtonElement;
      expect(relogin).not.toBeNull();
      expect(relogin.closest('[data-testid="sidebar-support-stack"]')).toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="login-btn"]')).toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="focus-tool-fallback"]')?.textContent).toContain('专注模式');
      expect(view.nativeElement.querySelector('[data-testid="recorder-tool-fallback"]')?.textContent).toContain('录音速记');
    } finally { view.destroy(); }
  });

  it('renders the deferred mobile sync placeholder as a flat toolbar row', async () => {
    const view = await render('mobile');
    try {
      const placeholder = view.nativeElement.querySelector('[data-testid="sidebar-sync-summary-placeholder"]') as HTMLElement;
      expect(placeholder).not.toBeNull();
      expect(placeholder.textContent).toContain('同步状态');
      expect(placeholder.closest('[data-testid="sidebar-sync-summary"]')).not.toBeNull();
      const style = getComputedStyle(placeholder);
      expect(parseFloat(style.height)).toBeCloseTo(44, 0);
      expect(style.borderTopWidth).toBe('0px');
      expect(['transparent', 'rgba(0, 0, 0, 0)']).toContain(style.backgroundColor);
    } finally { view.destroy(); }
  });
  it.each(['mobile-sync-review', 'mobile-sync-review-dark'])('mounts real compact sync inside the sidebar for %s', async state => {
    const view = await render(state);
    try {
      const sync = view.nativeElement.querySelector('[data-testid="sync-status-sidebar-summary"]') as HTMLButtonElement;
      expect(sync).not.toBeNull();
      const style = getComputedStyle(sync);
      expect(parseFloat(style.height)).toBeCloseTo(44, 0);
      expect(style.borderTopWidth).toBe('0px');
      expect(['transparent', 'rgba(0, 0, 0, 0)']).toContain(style.backgroundColor);
      expect(sync.textContent).toContain('4 项待核对');
      expect(sync.closest('[data-testid="sidebar-sync-summary"]')).not.toBeNull();
      expect(sync.closest('[data-testid="sidebar-support-stack"]')).toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="workspace-settings-button"]')).not.toBeNull();
      expect(view.nativeElement.querySelector('[aria-label="打开回收站"]')).not.toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="sidebar-desktop-sync"]')).toBeNull();
      sync.click(); view.detectChanges();
      expect(view.componentInstance.memory.result()).toContain('待核对队列入口');
      expect(view.componentInstance.feedback.legacyReviewCount()).toBe(3);
    } finally { view.destroy(); }
  });
  it('shows pending RetryQueue work in the real mobile sidebar when the cached counter is stale', async () => {
    const view = await render('mobile-sync-review');
    try {
      const feedback = view.componentInstance.feedback;
      feedback.legacyReviewCount.set(0);
      feedback.deadLetterQueue.set([]);
      feedback.accountId.set('preview-user');
      feedback.syncState.update(value => ({ ...value, pendingCount: 0 }));
      feedback.setRetryQueueProjection('ready', 2);
      view.detectChanges();
      const sync = view.debugElement.query(By.directive(SyncStatusComponent)).componentInstance as SyncStatusComponent;
      const summary = view.nativeElement.querySelector('[data-testid="sync-status-sidebar-summary"]') as HTMLButtonElement;
      expect(feedback.getOwnerItemsSnapshot('preview-user').status).toBe('ready');
      expect(sync.pendingCount()).toBe(0);
      expect(sync.retryQueuePendingCount()).toBe(2);
      expect(sync.sidebarSummaryText()).toBe('2 项待同步');
      expect(summary.textContent).toContain('2 项待同步');
      expect(summary.getAttribute('aria-label')).toContain('2 项待同步');
      expect(summary.querySelector('.sidebar-summary-dot')?.classList.contains('bg-stone-400')).toBe(true);
      expect(view.nativeElement.querySelector('[data-testid="sync-status-embedded-panel"]')).toBeNull();
    } finally { view.destroy(); }
  });

  it('keeps a stale background notice truthful and quiet in the real mobile sidebar', async () => {
    const view = await render('mobile-sync-review');
    try {
      const feedback = view.componentInstance.feedback;
      feedback.legacyReviewCount.set(0);
      feedback.deadLetterQueue.set([]);
      feedback.accountId.set('preview-user');
      feedback.syncState.update(value => ({
        ...value,
        pendingCount: 0,
        isSyncing: false,
        backgroundSyncNotice: RECOVERABLE_SYNC_ERROR_MESSAGES.PARTIAL_RETRY_HANDOFF,
      }));
      view.detectChanges();
      const sync = view.debugElement.query(By.directive(SyncStatusComponent)).componentInstance as SyncStatusComponent;
      const summary = view.nativeElement.querySelector('[data-testid="sync-status-sidebar-summary"]') as HTMLButtonElement;
      expect(sync.isBackgroundRetrying()).toBe(false);
      expect(sync.sidebarSummaryText()).toBe('后台同步待确认');
      expect(summary.textContent).toContain('后台同步待确认');
      expect(summary.textContent).not.toContain('后台同步中');
      expect(summary.textContent).not.toContain('已保存到云端');
      expect(summary.querySelector('.sidebar-summary-dot')?.classList.contains('bg-stone-400')).toBe(true);

      feedback.isProcessing.set(true);
      view.detectChanges();
      expect(sync.isBackgroundRetrying()).toBe(true);
      expect(sync.sidebarSummaryText()).toBe('后台同步中');
      expect(summary.textContent).toContain('后台同步中');
    } finally { view.destroy(); }
  });
  it.each(['desktop-sync-review', 'desktop-sync-review-dark'])(`keeps the desktop sidebar to one compact sync entry in %s`, async state => {
    const view = await render(state);
    try {
      const element = view.nativeElement as HTMLElement;
      const container = element.querySelector('[data-testid="sidebar-desktop-sync"]') as HTMLElement;
      const summary = container.querySelector('[data-testid="sync-status-sidebar-summary"]') as HTMLButtonElement;
      expect(element.querySelector('.sidebar-preview')?.getAttribute('data-color-mode')).toBe(state.endsWith('-dark') ? 'dark' : null);
      expect(container).not.toBeNull();
      expect(container.classList.contains('overflow-y-auto')).toBe(false);
      expect(summary).not.toBeNull();
      expect(summary.classList.contains('sidebar-summary')).toBe(true);
      expect(parseFloat(getComputedStyle(summary).height)).toBeCloseTo(44, 0);
      expect(summary.textContent).toContain('4 项待核对');
      expect(container.querySelector('[data-testid="sync-status-embedded-panel"]')).toBeNull();
      expect(container.querySelector('[data-testid="sync-status-export-safety-package-legacy-review"]')).toBeNull();
      expect(container.querySelector('[data-testid="sync-status-export-focus-conflict"]')).toBeNull();
      expect(container.querySelector('[data-testid="sync-status-archive-focus-conflict"]')).toBeNull();
      summary.click(); view.detectChanges();
      expect(view.componentInstance.memory.result()).toContain('待核对队列入口');
    } finally {
      view.destroy();
    }
  });
  it('describes mobile tool fallbacks as load actions and preserves click-to-load behavior', async () => {
    const view = await render('mobile-exception-stack');
    try {
      const focus = view.nativeElement.querySelector('[data-testid="focus-tool-fallback"]') as HTMLButtonElement;
      const recorder = view.nativeElement.querySelector('[data-testid="recorder-tool-fallback"]') as HTMLButtonElement;
      const label = (button: HTMLButtonElement) => button.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      expect(label(focus)).toContain('专注模式');
      expect(label(focus)).toContain('加载');
      expect(label(focus)).not.toContain('启用');
      expect(label(recorder)).toContain('录音速记');
      expect(label(recorder)).toContain('加载');
      expect(label(recorder)).not.toContain('启用');

      focus.click();
      await view.whenStable();
      view.detectChanges();
      expect(label(focus)).toContain('重试');
      expect(view.componentInstance.memory.result()).toContain('专注模式');
    } finally { view.destroy(); }
  });

  it('resets a changed state and gives a new fixture fresh virtual IDs', async () => {
    const first = await render('default');
    const originalIds = first.componentInstance.memory.projects().map(project => project.id);
    first.componentInstance.memory.unifiedSearchQuery.set('日常');
    first.componentRef.setInput('state', 'tablet');
    first.detectChanges();
    expect(first.componentInstance.memory.unifiedSearchQuery()).toBe('');
    expect(first.componentInstance.memory.projects().map(project => project.id)).not.toEqual(originalIds);
    first.destroy();
    TestBed.resetTestingModule();
    const second = await render('default');
    try {
      expect(second.componentInstance.memory.projects().map(project => project.id)).not.toEqual(originalIds);
      expect(second.componentInstance.memory.projects()[0].name).toBe('Alpha Protocol');
    } finally { second.destroy(); }
  });
});
