import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { DockMobileDrawerComponent } from '../features/parking/components/dock-mobile-drawer.component';
import { DemoPreviewPageComponent } from './demo-preview-page.component';
import { DemoDockEntryPreviewComponent } from './demo-dock-entry-preview.component';

const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
const loaderMarkerStart = indexHtml.indexOf('<!-- LAUNCH_SHARED_LOADER_DISMISS_START -->');
const loaderMarkerEnd = indexHtml.indexOf('<!-- LAUNCH_SHARED_LOADER_DISMISS_END -->', loaderMarkerStart);
const loaderScript = indexHtml.slice(loaderMarkerStart, loaderMarkerEnd).match(/<script>([\s\S]*?)<\/script>/)?.[1];
if (!loaderScript) throw new Error('Launch loader script is missing');

function createLaunchLoaderHarness(bootStage: 'handoff' | 'ready' | null, href: string) {
  let now = 1_000;
  class FakeDate extends Date {
    static now(): number { return now; }
  }
  const loader = { innerHTML: '', style: { display: '' } };
  const status = { textContent: '' };
  const listeners = new Map<string, (event: Event) => void>();
  let timer: (() => void) | null = null;
  const location = { href, replace: vi.fn() };
  const windowStub = {
    __NANOFLOW_BOOT_STAGE__: bootStage,
    __NANOFLOW_PUSH_STARTUP_TRACE__: vi.fn(),
    __NANOFLOW_STARTUP_TRACE__: [],
    location,
    addEventListener: vi.fn((type: string, listener: EventListener) => listeners.set(type, listener as (event: Event) => void)),
    removeEventListener: vi.fn((type: string, listener: EventListener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    }),
  };
  const context = vm.createContext({
    URL, Date: FakeDate,
    document: {
      getElementById: (id: string) => id === 'initial-loader' ? loader : id === 'loader-status' ? status : null,
      querySelector: () => null,
    },
    window: windowStub,
    navigator: { onLine: true },
    setTimeout: (callback: () => void) => { timer = () => { now += 25_100; callback(); }; return 1; },
  });
  vm.runInContext(loaderScript!, context);
  if (bootStage) listeners.get('nanoflow:boot-stage')?.({ detail: { stage: bootStage } } as CustomEvent);
  return { loader, location, listeners, runTimer: () => timer?.() };
}
describe('development Dock preview routes', () => {
  afterEach(() => TestBed.resetTestingModule());
  it.each(['mobile-entry', 'mobile-open'] as const)('mounts real drawer: %s', async state => {
    for (const [component, names] of [
      [DemoPreviewPageComponent, ['widget', 'state']],
      [DemoDockEntryPreviewComponent, ['state']],
      [DockMobileDrawerComponent, ['entries', 'projects', 'showTrigger', 'activeView', 'focusActive', 'interactive', 'readOnly']],
    ] as const) {
      const definition = (component as unknown as { ɵcmp: { inputs: Record<string, unknown> } }).ɵcmp;
      definition.inputs = { ...definition.inputs };
      for (const name of names) definition.inputs[name] = [name, 1, null];
    }
    await TestBed.configureTestingModule({ imports: [DemoPreviewPageComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoPreviewPageComponent);
    fixture.componentRef.setInput('widget', 'dock');
    fixture.componentRef.setInput('state', state);
    fixture.detectChanges(); TestBed.flushEffects(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-dock-mobile-drawer')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('虚拟数据');
    expect(!!fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-task-drawer"]')).toBe(state === 'mobile-open');
    fixture.destroy();
  });

  it('marks the boot stage handoff/ready so the shared loader watchdog dismisses instead of navigating', async () => {
    const definition = (DemoPreviewPageComponent as unknown as { ɵcmp: { inputs: Record<string, unknown> } }).ɵcmp;
    definition.inputs = { ...definition.inputs };
    for (const name of ['widget', 'state']) definition.inputs[name] = [name, 1, null];
    await TestBed.configureTestingModule({ imports: [DemoPreviewPageComponent] }).compileComponents();
    const events: string[] = [];
    const onBoot = (event: Event): void => {
      events.push((event as CustomEvent<{ stage?: string }>).detail?.stage ?? '');
    };
    window.addEventListener('nanoflow:boot-stage', onBoot);
    const fixture = TestBed.createComponent(DemoPreviewPageComponent);
    try {
      fixture.componentRef.setInput('widget', 'dock');
      fixture.componentRef.setInput('state', 'mobile-entry');
      fixture.detectChanges(); TestBed.flushEffects(); fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(window.__NANOFLOW_BOOT_STAGE__).toBe('ready');
      expect(events).toContain('handoff');
      expect(events).toContain('ready');

    } finally {
      fixture.destroy();
      window.removeEventListener('nanoflow:boot-stage', onBoot);
      delete (window as unknown as { __NANOFLOW_BOOT_STAGE__?: string }).__NANOFLOW_BOOT_STAGE__;
    }
  });

  it('dismisses the real 25s loader watchdog (no navigation) once the preview page is ready', async () => {
    const definition = (DemoPreviewPageComponent as unknown as { ɵcmp: { inputs: Record<string, unknown> } }).ɵcmp;
    definition.inputs = { ...definition.inputs };
    for (const name of ['widget', 'state']) definition.inputs[name] = [name, 1, null];
    await TestBed.configureTestingModule({ imports: [DemoPreviewPageComponent] }).compileComponents();
    const view = TestBed.createComponent(DemoPreviewPageComponent);
    try {
      view.componentRef.setInput('widget', 'dock');
      view.componentRef.setInput('state', 'mobile-entry');
      view.detectChanges(); TestBed.flushEffects(); view.detectChanges();
      await view.whenStable();

      const pageStage = window.__NANOFLOW_BOOT_STAGE__;
      expect(pageStage).toBe('ready');

      const href = 'http://localhost:4317/?workspace=demo#/dev-preview/dock/mobile-entry';
      const readyHarness = createLaunchLoaderHarness('ready', href);
      readyHarness.runTimer();
      expect(readyHarness.location.replace).not.toHaveBeenCalled();
      expect(readyHarness.loader.style.display).toBe('none');
      expect(readyHarness.listeners.has('error')).toBe(false);

      // Control: the same real script without the ready handoff must still navigate.
      const controlHarness = createLaunchLoaderHarness(null, href);
      expect(controlHarness.listeners.has('error')).toBe(true);
      controlHarness.runTimer();
      expect(controlHarness.listeners.has('error')).toBe(false);
      expect(controlHarness.location.replace).toHaveBeenCalledTimes(1);
      const recovered = new URL(controlHarness.location.replace.mock.calls[0][0] as string);
      expect(recovered.searchParams.get('nanoflow-startup-recovery')).toBe('bypass-worker-v1');
    } finally {
      view.destroy();
      delete (window as unknown as { __NANOFLOW_BOOT_STAGE__?: string }).__NANOFLOW_BOOT_STAGE__;
    }
  });
});
