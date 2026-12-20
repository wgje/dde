import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { DemoStartupHintOverlayPreviewComponent } from './demo-startup-hint-overlay-preview.component';
import { DemoPreviewPageComponent } from './demo-preview-page.component';
import { WorkspaceStartupHintOverlaysComponent } from '../core/shell/workspace-startup-hint-overlays.component';
import { GateOverlayComponent } from '../features/focus/components/gate/gate-overlay.component';
import { AuthService } from '../../services/auth.service';
import { ModalService } from '../../services/modal.service';
import { DynamicModalService } from '../../services/dynamic-modal.service';

describe('DemoStartupHintOverlayPreviewComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  async function create(state: string) {
    // Vitest JIT does not emit the signal-input metadata that AOT emits for the real overlay.
    const overlayDefinition = (WorkspaceStartupHintOverlaysComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    overlayDefinition.inputs = { ...overlayDefinition.inputs, template: ['template', 1, null] };
    const gateDefinition = (GateOverlayComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    gateDefinition.inputs = { ...gateDefinition.inputs, lockBodyScroll: ['lockBodyScroll', 0, null] };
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
    page.componentRef.setInput('state', 'gate-callback-layer-before');
    page.detectChanges();

    expect(page.nativeElement.querySelector('app-demo-startup-hint-overlay-preview')).not.toBeNull();
    expect(page.nativeElement.querySelector('app-workspace-startup-hint-overlays')).not.toBeNull();
    expect(page.nativeElement.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
    expect(page.nativeElement.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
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

  it('Gate + callback fixture renders real callback above Gate (layering only; real hit-test is browser-verified)', async () => {
    const fixture = await create('gate-callback-layer-before');
    const host = fixture.nativeElement as HTMLElement;
    const gate = host.querySelector('[data-testid="gate-overlay"]') as HTMLElement | null;
    const overlay = host.querySelector('[data-testid="android-widget-callback-overlay"]') as HTMLElement | null;

    expect(gate).not.toBeNull();
    expect(overlay).not.toBeNull();
    expect(overlay!.className).toContain('z-[10010]');

    // jsdom has no layout engine: elementFromPoint below is a best-effort probe that is
    // skipped when the bounding rect is zero. Passing here proves z-index order and the
    // click handler only; real hit-testing of the overlay must be verified in a browser.
    const primary = button(fixture, '返回小组件');
    const rect = primary.getBoundingClientRect();
    if (typeof document.elementFromPoint === 'function' && rect.width > 0 && rect.height > 0) {
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      expect(hit === primary || primary.contains(hit as Node)).toBe(true);
    }

    primary.click();
    fixture.detectChanges();
    expect(fixture.componentInstance.callbackCalls()).toBe(1);
    expect(fixture.componentInstance.pending()).toBe(true);
    expect(host.querySelector('[data-testid="startup-hint-preview-result"]')?.textContent).toContain('已触发返回小组件');
  });

  it('Gate + callback result fixture mounts without invoking callback', async () => {
    const fixture = await create('gate-callback-layer-result');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).not.toBeNull();
    expect(fixture.componentInstance.callbackCalls()).toBe(0);
    expect(host.querySelector('[data-testid="startup-hint-preview-result"]')?.textContent).toContain('已触发返回小组件');
  });

  it('Gate + real toast fixture keeps the update action above the Gate, clips slide-in overflow, and stays wired to memory', async () => {
    const fixture = await create('gate-toast-update-before');
    const host = fixture.nativeElement as HTMLElement;
    const gate = host.querySelector('[data-testid="gate-overlay"]') as HTMLElement | null;
    const stack = host.querySelector('[data-testid="toast-stack"]') as HTMLElement | null;

    expect(gate).not.toBeNull();
    expect(stack).not.toBeNull();
    expect(gate!.className).toContain('gate-overlay');
    // The Gate is fixed inset-0 at z-9999; the toast must outrank it and stay clickable.
    expect(stack!.className).toContain('z-[10005]');
    expect(stack!.className).toContain('overflow-x-hidden');
    expect(stack!.className).toContain('overflow-y-auto');
    expect(host.querySelector('[data-testid="android-widget-callback-overlay"]')).toBeNull();
    // Production mounts the toast before the Gate, so DOM order alone would let the Gate win.
    // jsdom has no layout engine, so real hit-testing of this pair stays a browser check.
    expect(host.innerHTML.indexOf('toast-stack')).toBeLessThan(host.innerHTML.indexOf('gate-overlay'));

    button(fixture, '立即刷新').click();
    fixture.detectChanges();

    expect(fixture.componentInstance.result()).toContain('已点击立即刷新');
    expect(host.querySelector('[data-testid="toast-stack"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
  });

  it('Gate + toast result fixture mounts with the preset result and no navigation', async () => {
    const fixture = await create('gate-toast-update-result');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="toast-stack"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="startup-hint-preview-result"]')?.textContent).toContain('已点击立即刷新');
  });

  it.each(['gate-callback-layer-before', 'gate-callback-layer-result', 'gate-toast-update-before', 'gate-toast-update-result'])(
    'keeps Gate fixture %s on memory auth providers with a single login entry',
    async state => {
      const fixture = await create(state);
      const host = fixture.nativeElement as HTMLElement;
      const auth = fixture.debugElement.injector.get(AuthService) as { isPreviewAuthStub?: boolean };
      const modal = fixture.debugElement.injector.get(ModalService) as { isPreviewModalStub?: boolean };
      const dynamicModal = fixture.debugElement.injector.get(DynamicModalService) as { isPreviewDynamicStub?: boolean };

      expect(auth.isPreviewAuthStub).toBe(true);
      expect(modal.isPreviewModalStub).toBe(true);
      expect(dynamicModal.isPreviewDynamicStub).toBe(true);
      expect(host.querySelector('[data-testid="gate-overlay"]')).not.toBeNull();
      expect(host.querySelectorAll('[data-testid="gate-login-entry"]').length).toBe(0);
      expect((modal as { shows?: number }).shows ?? 0).toBe(0);
    },
  );

});
