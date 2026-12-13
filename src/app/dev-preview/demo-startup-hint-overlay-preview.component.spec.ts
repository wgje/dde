import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { DemoStartupHintOverlayPreviewComponent } from './demo-startup-hint-overlay-preview.component';
import { DemoPreviewPageComponent } from './demo-preview-page.component';
import { WorkspaceStartupHintOverlaysComponent } from '../core/shell/workspace-startup-hint-overlays.component';

describe('DemoStartupHintOverlayPreviewComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  async function create(state: string) {
    // Vitest JIT does not emit the signal-input metadata that AOT emits for the real overlay.
    const overlayDefinition = (WorkspaceStartupHintOverlaysComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    overlayDefinition.inputs = { ...overlayDefinition.inputs, template: ['template', 1, null] };
    const previewDefinition = (DemoStartupHintOverlayPreviewComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    previewDefinition.inputs = { ...previewDefinition.inputs, state: ['state', 0, null] };
    await TestBed.configureTestingModule({ imports: [DemoStartupHintOverlayPreviewComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoStartupHintOverlayPreviewComponent);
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

  it('首次渲染即挂载真实覆盖层并显示待确认卡片', async () => {
    const fixture = await create('widget-callback-pending');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('app-workspace-startup-hint-overlays')).not.toBeNull();
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
    expect(host.textContent).toContain('完成 Android 小组件初始化');
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
  });

  it.each([
    ['返回小组件', '已触发返回小组件', true],
    ['兼容模式回跳', '已触发兼容模式回跳', true],
    ['暂时留在当前页面', '已暂时留在当前页面', false],
  ] as const)('点击“%s”只更新预览结果，不执行真实导航', async (label, expected, keepsOverlay) => {
    const fixture = await create('widget-callback-pending');
    button(fixture, label).click();
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    expect(fixture.componentInstance.callbackCalls()).toBe(1);
    expect(fixture.componentInstance.pending()).toBe(keepsOverlay);
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]') !== null).toBe(keepsOverlay);
    expect(host.querySelector('[data-testid="startup-hint-preview-result"]')?.textContent).toContain(expected);
  });

  it('回跳被静默拦截时保留卡片并允许兼容模式继续重试', async () => {
    const fixture = await create('widget-callback-pending');
    button(fixture, '返回小组件').click();
    fixture.detectChanges();
    expect(fixture.componentInstance.pending()).toBe(true);

    button(fixture, '兼容模式回跳').click();
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    expect(fixture.componentInstance.callbackCalls()).toBe(2);
    expect(fixture.componentInstance.pending()).toBe(true);
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="startup-hint-preview-result"]')?.textContent).toContain('已触发兼容模式回跳');
  });

  it('结果态直接显示结果，不触发任何回调', async () => {
    const fixture = await create('widget-callback-navigation-result');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="startup-hint-preview-result"]')?.textContent).toContain('已触发返回小组件');
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
  });

  it('独立预览页把 startup-hint 场景映射到真实 fixture', async () => {
    const overlayDefinition = (WorkspaceStartupHintOverlaysComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    overlayDefinition.inputs = { ...overlayDefinition.inputs, template: ['template', 1, null] };
    const previewDefinition = (DemoStartupHintOverlayPreviewComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    previewDefinition.inputs = { ...previewDefinition.inputs, state: ['state', 0, null] };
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
    page.componentRef.setInput('widget', 'startup-hint');
    page.componentRef.setInput('state', 'widget-callback-pending');
    page.detectChanges();

    expect(page.nativeElement.querySelector('app-demo-startup-hint-overlay-preview')).not.toBeNull();
    expect(page.nativeElement.querySelector('app-workspace-startup-hint-overlays')).not.toBeNull();
    expect(page.nativeElement.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
  });

  it('切换回待确认状态会重置预览', async () => {
    const fixture = await create('widget-callback-pending');
    button(fixture, '返回小组件').click();
    fixture.detectChanges();
    expect(fixture.componentInstance.pending()).toBe(true);

    fixture.componentRef.setInput('state', 'widget-callback-dismissed');
    fixture.detectChanges();
    fixture.componentRef.setInput('state', 'widget-callback-pending');
    fixture.detectChanges();

    expect(fixture.componentInstance.pending()).toBe(true);
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
  });
});
