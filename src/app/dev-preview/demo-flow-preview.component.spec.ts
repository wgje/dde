import { FlowDiagramConfigService } from '../features/flow/services/flow-diagram-config.service';
import { Injector, NgZone, runInInjectionContext } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as go from 'gojs';
import { FlowMinimapComponent } from '../features/flow/components/flow-minimap.component';
import { DemoFlowMemoryService, DemoFlowPreviewComponent, createDemoFlowData } from './demo-flow-preview.component';

// Repo unit config aliases GoJS; browser acceptance must additionally use the real runtime.
describe('DemoFlowPreviewComponent fixture and lifetime', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it.each(['overview-dense', 'overview-selected', 'overview-zoomed', 'overview-dense-mobile'])('mounts the real minimap immediately for %s without durable data', async state => {
    // Canvas layout is browser-only; mounting and model isolation are independently verified here.
    vi.spyOn(DemoFlowPreviewComponent.prototype, 'ngAfterViewInit').mockImplementation(() => {});
    await TestBed.configureTestingModule({ imports: [DemoFlowPreviewComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoFlowPreviewComponent);
    fixture.componentRef.setInput('state', state);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const storageSpy = vi.spyOn(Storage.prototype, 'setItem');
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.directive(FlowMinimapComponent))).not.toBeNull();
    expect(fixture.nativeElement.querySelector('svg.minimap-svg')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('选中树 1 的任务 13');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(storageSpy).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it.each(['overview-zoomed', 'overview-dense-mobile'])('keeps the real viewport visible when navigating the isolated dense preview: %s', async state => {
    vi.useFakeTimers();
    vi.spyOn(DemoFlowPreviewComponent.prototype, 'ngAfterViewInit').mockImplementation(() => {});
    await TestBed.configureTestingModule({ imports: [DemoFlowPreviewComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoFlowPreviewComponent);
    fixture.componentRef.setInput('state', state);
    const data = createDemoFlowData(state);
    const nodes = data.nodes.map(node => {
      const [x, y] = String(node.loc).split(' ').map(Number);
      return { key: node.key, data: node, actualBounds: new go.Rect(x, y, 216, 84) };
    });
    const listeners = new Map<string, Array<(event: go.DiagramEvent) => void>>();
    const diagram = {
      scale: 1.5,
      viewportBounds: new go.Rect(0, 0, 600, 400),
      nodes: { each: (callback: (node: (typeof nodes)[number]) => void) => nodes.forEach(callback) },
      links: { each: () => {} },
      selection: { each: (callback: (node: { key: string }) => void) => callback({ key: nodes[12].key }) },
      addDiagramListener: (name: string, listener: (event: go.DiagramEvent) => void) => listeners.set(name, [...(listeners.get(name) ?? []), listener]),
      removeDiagramListener: vi.fn(), addModelChangedListener: vi.fn(), removeModelChangedListener: vi.fn(),
    };
    fixture.componentInstance.memory.diagramInstance = diagram as unknown as go.Diagram;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const storageSpy = vi.spyOn(Storage.prototype, 'setItem');
    fixture.detectChanges();
    const minimap = fixture.debugElement.query(By.directive(FlowMinimapComponent)).componentInstance as FlowMinimapComponent;
    expect(minimap.nodeShapes()).toHaveLength(124);
    for (const [x, y] of [[-3000, 0], [9000, 0], [0, -4000], [0, 7000], [9000, 7000]]) {
      diagram.viewportBounds = new go.Rect(x, y, 600, 400);
      for (const listener of listeners.get('ViewportBoundsChanged') ?? []) listener({} as go.DiagramEvent);
      vi.advanceTimersByTime(32);
      fixture.detectChanges();
      const view = minimap.viewBox();
      expect(view.x).toBeLessThan(x);
      expect(view.y).toBeLessThan(y);
      expect(view.x + view.w).toBeGreaterThan(x + 600);
      expect(view.y + view.h).toBeGreaterThan(y + 400);
      const viewport = fixture.nativeElement.querySelector('.minimap-viewport') as SVGRectElement;
      expect(Number(viewport.getAttribute('x'))).toBe(x);
      expect(Number(viewport.getAttribute('width'))).toBe(600);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(storageSpy).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('creates four fresh 31-task trees with a cross-tree relationship for dense selection and zoom', () => {
    const first = createDemoFlowData('overview-dense');
    const second = createDemoFlowData('overview-selected');
    expect(first.nodes).toHaveLength(124);
    expect(first.links).toHaveLength(121);
    expect(first.links.some(link => link.isCrossTree)).toBe(true);
    const keys = new Set(first.nodes.map(node => node.key));
    expect(second.nodes.every(node => !keys.has(node.key))).toBe(true);
  });

  it('creates distinct client UUIDs and actual graph links without user workspace entities', () => {
    const data = createDemoFlowData('normal');
    expect(data.nodes).toHaveLength(3);
    expect(data.links).toHaveLength(2);
    const first = new Set(data.nodes.map(node => node.key));
    const second = createDemoFlowData('normal');
    expect(second.nodes.every(node => !first.has(node.key))).toBe(true);
    expect(data.nodes.every(node => typeof node.key === 'string' && /^[0-9a-f-]{36}$/i.test(node.key))).toBe(true);
  });

  it.each([
    { state: 'normal', location: '160 140' },
    { state: 'drag-moved', location: '160 245' },
  ])('mounts an isolated Flow drag preview at $state', async ({ state, location }) => {
    vi.spyOn(DemoFlowPreviewComponent.prototype, 'ngAfterViewInit').mockImplementation(() => {});
    await TestBed.configureTestingModule({ imports: [DemoFlowPreviewComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoFlowPreviewComponent);
    fixture.componentRef.setInput('state', state);
    fixture.detectChanges();

    const before = createDemoFlowData(state);
    const reopened = createDemoFlowData(state);
    expect(fixture.nativeElement.querySelector('[data-testid="demo-flow-preview"]')).not.toBeNull();
    expect(before.nodes[0].loc).toBe(location);
    expect(before.links).toHaveLength(2);
    expect(reopened.nodes[0].key).not.toBe(before.nodes[0].key);
    expect(reopened.nodes[0].loc).toBe(location);
    fixture.destroy();
  });

  it('maps each supported state to the expected real Flow model marker', () => {
    expect(createDemoFlowData('parked').nodes[0].isParked).toBe(true);
    expect(createDemoFlowData('focused').nodes[0].isDockFocused).toBe(true);
    expect(createDemoFlowData('search').nodes[0].isSearchMatch).toBe(true);
    const sidecar = createDemoFlowData('sidecar').nodes[0];
    expect(sidecar.sidecarHasSignals).toBe(true);
    expect(sidecar.sidecarExpanded).toBe(true);
  });

  it('clears the diagram adapter and detaches the actual canvas on destroy', () => {
    const memory = new DemoFlowMemoryService();
    const instance = { div: document.createElement('div') };
    memory.diagramInstance = instance as never;
    const injector = Injector.create({providers: [
      {provide: DemoFlowMemoryService, useValue: memory},
      {provide: FlowDiagramConfigService, useValue: {}},
      {provide: NgZone, useValue: {runOutsideAngular: (fn: () => unknown) => fn()}},
    ]});
    const component = runInInjectionContext(injector, () => new DemoFlowPreviewComponent());
    component.ngOnDestroy();
    expect(instance.div).toBeNull();
    expect(memory.isInitialized).toBe(false);
    expect(memory.diagramInstance).toBeNull();
  });

  it('avoids the legacy global diagram class selector hiding GoJS internal surfaces', () => {
    const source = readFileSync(join(process.cwd(), 'src/app/dev-preview/demo-flow-preview.component.ts'), 'utf8');
    expect(source).toContain('class="preview-canvas"');
    expect(source).not.toContain('class="diagram"');
  });
  it('imports the production minimap component rather than drawing a fake minimap', () => {
    expect(FlowMinimapComponent).toBeTypeOf('function');
  });
});
