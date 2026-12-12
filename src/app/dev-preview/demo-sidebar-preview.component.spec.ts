import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceSidebarPanelComponent } from '../core/shell/workspace-sidebar-panel.component';
import { LoginModalComponent } from '../shared/modals/login-modal.component';
import { DemoSidebarPreviewComponent } from './demo-sidebar-preview.component';

async function render(state: string) {
  const definition = (WorkspaceSidebarPanelComponent as unknown as {
    ɵcmp: { inputs: Record<string, unknown> };
  }).ɵcmp;
  definition.inputs = { ...definition.inputs, template: ['template', 1, null] };
  await TestBed.configureTestingModule({ imports: [DemoSidebarPreviewComponent] }).compileComponents();
  const view = TestBed.createComponent(DemoSidebarPreviewComponent);
  view.componentRef.setInput('state', state);
  view.detectChanges();
  await view.whenStable();
  view.detectChanges();
  return view;
}

afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); });

describe('real sidebar preview', () => {
  it.each(['default', 'tablet', 'mobile', 'expired', 'expired-relogin', 'mobile-exception-stack', 'long-name'])('mounts the actual ready sidebar for %s', async state => {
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
        state !== 'expired' && state !== 'expired-relogin' && state !== 'mobile-exception-stack',
      );
      expect(view.nativeElement.textContent).toContain('检查状态');
      expect(view.componentInstance.memory.sessionExpired()).toBe(
        state === 'expired' || state === 'expired-relogin' || state === 'mobile-exception-stack',
      );
      expect(view.componentInstance.memory.isMobile()).toBe(state === 'mobile' || state === 'mobile-exception-stack');
      expect(view.nativeElement.querySelector('[data-testid="project-selector-backdrop"]') !== null).toBe(state === 'mobile' || state === 'mobile-exception-stack');
      if (state === 'expired' || state === 'expired-relogin' || state === 'mobile-exception-stack') {
        expect(view.nativeElement.textContent).toContain('登录已过期');
      }
      if (state === 'mobile-exception-stack') {
        expect(view.componentInstance.memory.currentUserId()).toBe('preview-expired-user');
        expect(view.componentInstance.memory.offlineMode()).toBe(true);
        expect(view.nativeElement.textContent).toContain('配置帮助');
      }
      if (state === 'long-name') expect(view.nativeElement.textContent).toContain('移动端与桌面端界面一致性优化及验收');
    } finally { view.destroy(); }
  });

  it('opens the real login modal from the expired sidebar button and prefills a demo email', async () => {
    const view = await render('expired');
    try {
      const button = view.nativeElement.querySelector(
        '[data-testid="session-expired-relogin-button"]',
      ) as HTMLButtonElement;
      expect(button).not.toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="login-modal"]')).toBeNull();

      button.click();
      view.detectChanges();
      await view.whenStable();
      view.detectChanges();

      expect(view.nativeElement.querySelector('[data-testid="login-modal"]')).not.toBeNull();
      const modal = view.debugElement.query(By.directive(LoginModalComponent));
      expect(modal).not.toBeNull();
      expect(modal.componentInstance.email()).toBe('preview-user@example.invalid');
      const email = view.nativeElement.querySelector('[data-testid="email-input"]') as HTMLInputElement;
      expect(email.value).toBe('preview-user@example.invalid');
      expect(view.nativeElement.textContent).toContain('已打开登录窗口（演示），没有请求认证');
    } finally { view.destroy(); }
  });

  it('renders the relogin result state without performing a click', async () => {
    const view = await render('expired-relogin');
    try {
      expect(view.nativeElement.querySelector('[data-testid="login-modal"]')).not.toBeNull();
      const modal = view.debugElement.query(By.directive(LoginModalComponent));
      expect(modal).not.toBeNull();
      expect(modal.componentInstance.email()).toBe('preview-user@example.invalid');
      const email = view.nativeElement.querySelector('[data-testid="email-input"]') as HTMLInputElement;
      expect(email.value).toBe('preview-user@example.invalid');
      expect(view.componentInstance.memory.loginModalOpen()).toBe(true);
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

  it('shows exactly one re-login action for an expired identity', async () => {
    const view = await render('expired');
    try {
      expect(view.nativeElement.querySelector('[data-testid="login-btn"]')).toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="user-menu"]')).not.toBeNull();
      const relogin = view.nativeElement.querySelector('[data-testid="session-expired-relogin-button"]') as HTMLButtonElement;
      expect(relogin).not.toBeNull();
      relogin.click(); view.detectChanges();
      expect(view.componentInstance.memory.result()).toContain('没有请求认证');
    } finally { view.destroy(); }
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