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
      canLogin: ['canLogin', 1, null],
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
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
    expect(fixture.componentInstance.result()).toBe('');
  });

  it.each([
    ['outcome-unknown', '绑定结果待确认'],
    ['ticket-invalid', '绑定请求已失效'],
  ])('首次渲染 %s 时显示状态且不触发绑定', async (state, message) => {
    const fixture = await create(state);
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('[data-testid="widget-bootstrap-status"][role="alert"]')?.textContent)
      .toContain(message);
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).toBeNull();
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
  });

  it('首次显示真实登录按钮，点击只更新预览状态', async () => {
    const fixture = await create('signed-out');
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('[data-testid="widget-bootstrap-login"]')).not.toBeNull();
    button(fixture, '前往登录').click();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="widget-bootstrap-login"]')).toBeNull();
    expect(fixture.componentInstance.result()).toBe('已打开登录入口（预览）');
  });

  it('直接打开登录交接结果时不显示登录按钮', async () => {
    const fixture = await create('login-requested');
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('[data-testid="widget-bootstrap-login"]')).toBeNull();
    expect(fixture.componentInstance.result()).toBe('已打开登录入口（预览）');
  });

  it('首次渲染即挂载真实回跳卡片，且不自动执行跳转', async () => {
    const fixture = await create('callback-pending');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('app-workspace-startup-hint-overlays')).not.toBeNull();
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')?.textContent)
      .toContain('确认绑定账号');
    expect(host.querySelector('[data-testid="widget-bootstrap-status"]')?.hasAttribute('hidden')).toBe(true);
    expect(fixture.componentInstance.pending()).toBe(true);
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
  });

  it('从账号确认推进到注册回跳，并在最终确认后收起卡片', async () => {
    const fixture = await create('callback-pending');
    const host = fixture.nativeElement as HTMLElement;
    button(fixture, '返回小组件').click();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')?.textContent)
      .toContain('完成小组件绑定');
    button(fixture, '返回小组件').click();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).toBeNull();
    expect(fixture.componentInstance.callbackCalls()).toBe(2);
  });

  it.each([
    ['callback-register', '完成小组件绑定'],
    ['callback-finished', '已完成最终回跳'],
  ] as const)('直接打开 %s 时不执行回跳', async (state, label) => {
    const fixture = await create(state);
    expect(fixture.nativeElement.textContent).toContain(label);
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
