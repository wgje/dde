import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceStartupHintOverlaysComponent } from '../core/shell/workspace-startup-hint-overlays.component';
import { WidgetBootstrapStatusComponent } from '../../widget-bootstrap/widget-bootstrap-status.component';
import { DemoPreviewPageComponent } from './demo-preview-page.component';
import { DemoWidgetBootstrapPreviewComponent } from './demo-widget-bootstrap-preview.component';

describe('DemoWidgetBootstrapPreviewComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  function patchInputs(): void {
    // Vitest JIT does not emit the signal-input metadata that AOT emits for real components.
    const statusDefinition = (WidgetBootstrapStatusComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    statusDefinition.inputs = {
      ...statusDefinition.inputs,
      message: ['message', 1, null],
      role: ['role', 1, null],
      visible: ['visible', 1, null],
      actionLabel: ['actionLabel', 1, null],
      actionHandler: ['actionHandler', 1, null],
    };
    const overlayDefinition = (WorkspaceStartupHintOverlaysComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    overlayDefinition.inputs = { ...overlayDefinition.inputs, template: ['template', 1, null] };
    const previewDefinition = (DemoWidgetBootstrapPreviewComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    previewDefinition.inputs = { ...previewDefinition.inputs, state: ['state', 0, null] };
  }

  async function create(state: string) {
    patchInputs();
    await TestBed.configureTestingModule({ imports: [DemoWidgetBootstrapPreviewComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoWidgetBootstrapPreviewComponent);
    fixture.componentRef.setInput('state', state);
    fixture.detectChanges();
    return fixture;
  }

  function button(fixture: Awaited<ReturnType<typeof create>>, label: string): HTMLButtonElement {
    const buttons = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button'));
    const target = buttons.find(candidate => candidate.textContent?.includes(label));
    if (!target) throw new Error(`button not found: ${label}`);
    return target;
  }

  it('首次渲染即挂载真实状态组件并显示会话确认状态', async () => {
    const fixture = await create('session-pending');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('app-widget-bootstrap-status')).not.toBeNull();
    expect(host.querySelector('[data-testid="widget-bootstrap-status"]')?.textContent)
      .toContain('正在确认登录会话');
    expect(host.querySelector('[data-testid="widget-bootstrap-status"]')?.getAttribute('role'))
      .toBe('status');
    expect(host.querySelector('app-workspace-startup-hint-overlays')).not.toBeNull();
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).toBeNull();
  });

  it('不显示已登录会话内容且无任何自动动作', async () => {
    const fixture = await create('session-unavailable');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('[data-testid="widget-bootstrap-status"]')?.textContent)
      .toContain('当前登录会话暂不可用');
    expect(host.querySelector('[data-testid="widget-bootstrap-status"]')?.getAttribute('role'))
      .toBe('alert');
    expect(host.querySelector('[data-testid="widget-bootstrap-open-login"]')?.textContent)
      .toContain('打开 NanoFlow 登录');
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
    expect(fixture.componentInstance.loginCalls()).toBe(0);
    expect(fixture.componentInstance.result()).toBe('');
  });

  it('无会话首屏显示打开登录入口且点击只更新内存结果', async () => {
    const fixture = await create('no-session');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('[data-testid="widget-bootstrap-status"]')?.textContent)
      .toContain('当前没有已登录的 NanoFlow 会话');
    expect(host.querySelector('[data-testid="widget-bootstrap-open-login"]')?.textContent)
      .toContain('打开 NanoFlow 登录');
    expect(fixture.componentInstance.loginCalls()).toBe(0);

    button(fixture, '打开 NanoFlow 登录').click();
    fixture.detectChanges();

    expect(fixture.componentInstance.loginCalls()).toBe(1);
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
    expect(host.querySelector('[data-testid="widget-bootstrap-preview-result"]')?.textContent)
      .toContain('已触发打开 NanoFlow 登录');
  });

  it('直接打开登录入口结果态不会自动执行登录或导航', async () => {
    const fixture = await create('login-handoff-result');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('[data-testid="widget-bootstrap-preview-result"]')?.textContent)
      .toContain('已触发打开 NanoFlow 登录');
    expect(host.querySelector('[data-testid="widget-bootstrap-open-login"]')).not.toBeNull();
    expect(fixture.componentInstance.loginCalls()).toBe(0);
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
  });

  it('首次渲染即挂载真实回跳卡片，且不自动执行跳转', async () => {
    const fixture = await create('callback-pending');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('app-workspace-startup-hint-overlays')).not.toBeNull();
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="widget-bootstrap-status"]')?.hasAttribute('hidden')).toBe(true);
    expect(fixture.componentInstance.pending()).toBe(true);
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
  });

  it.each([
    ['返回小组件', '已触发返回小组件', true],
    ['兼容模式回跳', '已触发兼容模式回跳', true],
    ['暂时留在当前页面', '已暂时留在当前页面', false],
  ] as const)('点击“%s”只更新内存结果', async (label, expected, keepsOverlay) => {
    const fixture = await create('callback-pending');
    button(fixture, label).click();
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    expect(fixture.componentInstance.callbackCalls()).toBe(1);
    expect(fixture.componentInstance.pending()).toBe(keepsOverlay);
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]') !== null).toBe(keepsOverlay);
    expect(host.querySelector('[data-testid="widget-bootstrap-preview-result"]')?.textContent).toContain(expected);
  });

  it('直接打开结果态不会执行回跳或清理动作', async () => {
    const fixture = await create('callback-dismissed');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).toBeNull();
    expect(host.querySelector('[data-testid="widget-bootstrap-preview-result"]')?.textContent)
      .toContain('已暂时留在当前页面');
    expect(fixture.componentInstance.pending()).toBe(false);
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
  });

  it('独立预览页把 widget-bootstrap 场景映射到真实 fixture', async () => {
    patchInputs();
    const pageDefinition = (DemoPreviewPageComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    pageDefinition.inputs = {
      ...pageDefinition.inputs,
      widget: ['widget', 1, null],
      state: ['state', 1, null],
    };
    await TestBed.configureTestingModule({ imports: [DemoPreviewPageComponent] }).compileComponents();
    const page = TestBed.createComponent(DemoPreviewPageComponent);
    page.componentRef.setInput('widget', 'widget-bootstrap');
    page.componentRef.setInput('state', 'callback-pending');
    page.detectChanges();

    expect(page.nativeElement.querySelector('app-demo-widget-bootstrap-preview')).not.toBeNull();
    expect(page.nativeElement.querySelector('app-widget-bootstrap-status')).not.toBeNull();
    expect(page.nativeElement.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
  });
});
