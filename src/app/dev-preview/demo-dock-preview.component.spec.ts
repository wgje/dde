import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { describe, expect, it } from 'vitest';
import { DemoDockPreviewComponent } from './demo-dock-preview.component';
import { DockMobileDrawerComponent } from '../features/parking/components/dock-mobile-drawer.component';

function render(widget: string, state: string) {
  // Vitest JIT does not extract signal-input metadata (the app AOT compiler does).
  const definition = (DemoDockPreviewComponent as unknown as {
    ɵcmp: { inputs: Record<string, unknown> };
  }).ɵcmp;
  definition.inputs = { ...definition.inputs, widget: ['widget', 1, null], state: ['state', 1, null] };
  const drawerDefinition = (DockMobileDrawerComponent as unknown as {
    ɵcmp: { inputs: Record<string, unknown> };
  }).ɵcmp;
  drawerDefinition.inputs = { ...drawerDefinition.inputs };
  for (const name of ['entries', 'projects', 'showTrigger']) drawerDefinition.inputs[name] = [name, 1, null];
  TestBed.configureTestingModule({ imports: [DemoDockPreviewComponent] });
  const fixture = TestBed.createComponent(DemoDockPreviewComponent);
  fixture.componentRef.setInput('widget', widget);
  fixture.componentRef.setInput('state', state);
  fixture.detectChanges();
  TestBed.flushEffects();
  fixture.detectChanges();
  return fixture;
}

describe('DemoDockPreviewComponent ready initial states', () => {
  it('keeps the note above the planning fields and confirms once outside composition', () => {
    const view = render('dock', 'create');
    const form = view.nativeElement.querySelector('.new-task-form') as HTMLElement;
    const title = form.querySelector<HTMLInputElement>('[data-testid=dock-v3-task-title-input]')!;
    expect(form.querySelector('.dock-task-detail-field + .dock-task-parameters')).toBeTruthy();
    expect(form.querySelectorAll('.dock-task-parameters input[inputmode=numeric]')).toHaveLength(2);
    const enter = (opts: KeyboardEventInit) => title.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ...opts }));
    enter({isComposing:true});
    enter({repeat:true});
    expect(view.componentInstance.created()).toBe(false);
    enter({});
    expect(view.componentInstance.created()).toBe(true);
  });

  it('mounts the real task form without requiring a trigger', () => {
    const fixture = render('dock', 'create');
    expect(fixture.nativeElement.querySelector('app-dock-inline-task-form')).not.toBeNull();
    expect(fixture.componentInstance.title()).toBe('检查今天的任务');
    const title = fixture.nativeElement.querySelector('[data-testid="dock-v3-task-title-input"]') as HTMLInputElement;
    const lane = fixture.nativeElement.querySelector('[data-testid="dock-v3-task-lane-select"]') as HTMLSelectElement;
    const load = fixture.nativeElement.querySelector('[data-testid="dock-v3-task-load-select"]') as HTMLSelectElement;
    const expected = fixture.nativeElement.querySelector('[data-testid="dock-v3-expected-input"]') as HTMLInputElement;
    const submit = fixture.nativeElement.querySelector('[data-testid="dock-v3-create-submit"]') as HTMLButtonElement;
    expect(title.closest('label.nf-outlined-field')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('任务名称');
    expect(title.closest('label.nf-outlined-field')?.classList.contains('dock-task-title-field')).toBe(true);
    expect(title.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(lane.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('分区');
    expect(lane.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(load.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('负荷');
    expect(load.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(expected.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('预计');
    expect(expected.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(expected.parentElement?.querySelector('.dock-number-unit')?.textContent?.trim()).toBe('分钟');
    expect(submit.classList.contains('dock-create-button')).toBe(true);
    const styles = Array.from(document.querySelectorAll('style'), style => style.textContent).join('\n');
    expect(styles).toContain('max-width: 40rem');
    expect(styles).toContain('--nf-field-min-height: 2.5rem');
  });

  it('mounts and opens the real result drawer on the first render', () => {
    const fixture = render('dock', 'created');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent));
    expect(drawer).not.toBeNull();
    expect((drawer.componentInstance as DockMobileDrawerComponent).opened()).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="demo-dock-created"]')?.textContent).toContain('检查今天的任务');
  });

  it('mounts the real minimap legend on the first render', () => {
    const fixture = render('flow', 'legend');
    expect(fixture.nativeElement.querySelector('app-flow-minimap-legend')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-dock-mobile-drawer')).toBeNull();
  });

  it('starts the mobile-entry fixture collapsed and opens through the real trigger', () => {
    const fixture = render('dock', 'mobile-entry');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent;
    expect(drawer.opened()).toBe(false);
    const trigger = fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-drawer-trigger"]') as HTMLButtonElement;
    expect(trigger.textContent).toContain('停泊坞');
    expect(trigger.textContent).not.toContain('个可行动');
    expect(fixture.nativeElement.querySelector('.primary.trigger-focus')).toBeNull();
    trigger.click();
    fixture.detectChanges();
    expect(drawer.opened()).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-task-drawer"]')).not.toBeNull();
    fixture.destroy();
    TestBed.resetTestingModule();
    const fresh = render('dock', 'mobile-entry');
    expect((fresh.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent).opened()).toBe(false);
  });

  it('mounts the mobile-open result directly without performing a task action', () => {
    const fixture = render('dock', 'mobile-open');
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-task-drawer"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-drawer-trigger"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[aria-label="当前主任务"]')?.textContent).toContain('检查今天的任务');
  });

  it('mounts the mobile drag result directly as an expanded real drawer', () => {
    const fixture = render('dock', 'mobile-expanded');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent;
    expect(drawer.opened()).toBe(true);
    expect(drawer.sheetExpanded()).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-task-drawer"]')).not.toBeNull();
  });

  it('keeps a tap on the handle from entering drag, then reveals drag feedback after movement', () => {
    const fixture = render('dock', 'mobile-open');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent;
    const handle = fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-drawer-handle"]') as HTMLButtonElement;
    const pointer = (type: string, clientY: number): Event => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerId: { value: 12 },
        pointerType: { value: 'touch' },
        button: { value: 0 },
        clientY: { value: clientY },
      });
      return event;
    };

    handle.dispatchEvent(pointer('pointerdown', 100));
    fixture.detectChanges();
    expect(drawer.sheetDragging()).toBe(false);
    expect(drawer.handlePressed()).toBe(true);
    expect(handle.classList.contains('pressed')).toBe(true);
    expect(handle.classList.contains('dragging')).toBe(false);
    handle.dispatchEvent(pointer('pointerup', 100));
    fixture.detectChanges();
    expect(drawer.opened()).toBe(true);
    expect(drawer.handlePressed()).toBe(false);
    expect(drawer.sheetExpanded()).toBe(false);

    handle.dispatchEvent(pointer('pointerdown', 100));
    handle.dispatchEvent(pointer('pointermove', 105));
    fixture.detectChanges();
    expect(drawer.sheetDragging()).toBe(false);
    expect(drawer.handlePressed()).toBe(true);
    handle.dispatchEvent(pointer('pointermove', 110));
    fixture.detectChanges();
    expect(drawer.sheetDragging()).toBe(true);
    expect(handle.classList.contains('dragging')).toBe(true);
    expect(drawer.sheetDragOffset()).toBeGreaterThan(0);
    handle.dispatchEvent(pointer('pointercancel', 110));
    fixture.detectChanges();
    expect(drawer.handlePressed()).toBe(false);
    expect(drawer.sheetDragging()).toBe(false);
  });
});
