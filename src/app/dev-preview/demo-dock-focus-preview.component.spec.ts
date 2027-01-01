import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it } from 'vitest';
import { KnowledgeAnchorComponent } from '../shared/components/knowledge-anchor/knowledge-anchor.component';
import { DockConsoleStackComponent } from '../features/parking/components/dock-console-stack.component';
import { DockMobileDrawerComponent } from '../features/parking/components/dock-mobile-drawer.component';
import { DemoDockFocusPreviewComponent } from './demo-dock-focus-preview.component';

describe('mobile Focus real component preview', () => {
  afterEach(() => TestBed.resetTestingModule());

  const registerInputs = () => {
    const anchor = (KnowledgeAnchorComponent as unknown as { ɵcmp: { inputs: Record<string, unknown> } }).ɵcmp;
    anchor.inputs = { ...anchor.inputs };
    for (const name of ['taskId', 'isMobile', 'editable', 'compact', 'manageable', 'previewMode']) anchor.inputs[name] = [name, 1, null];
    const drawer = (DockMobileDrawerComponent as unknown as { ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> } }).ɵcmp;
    drawer.inputs = { ...drawer.inputs }; drawer.outputs = { ...drawer.outputs };
    for (const name of ['entries', 'projects', 'showTrigger', 'activeView', 'focusActive', 'interactive', 'readOnly', 'allowReadOnlyFocusRequest']) drawer.inputs[name] = [name, 1, null];
    for (const name of ['taskConfirmed', 'focusRequested', 'createRequested', 'dismissed']) drawer.outputs[name] = name;
  };

  const render = async (state = 'mobile-focus') => {
    registerInputs();
    await TestBed.configureTestingModule({ imports: [DemoDockFocusPreviewComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoDockFocusPreviewComponent);
    fixture.componentRef.setInput('state', state);
    fixture.detectChanges(); TestBed.flushEffects(); fixture.detectChanges();
    await fixture.whenStable(); fixture.detectChanges();
    return fixture;
  };

  it('opens retained Focus failures directly from the active task surface', async () => {
    const fixture = await render('mobile-focus-sync');
    const entry: HTMLButtonElement = fixture.nativeElement.querySelector('[data-testid="focus-sync-recovery"]');
    expect(entry).not.toBeNull();
    expect(entry.textContent?.trim()).toBe('待核对');
    expect(entry.getAttribute('aria-label')).toContain('专注同步待核对');
    expect(fixture.nativeElement.querySelector('[data-testid="focus-conflict-recovery"]')).toBeNull();
    entry.click(); fixture.detectChanges();
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="focus-conflict-recovery"]')).not.toBeNull();
    fixture.destroy();
  });

  it('starts the result preview in the existing queue and resets a fresh entry preview', async () => {
    const result = await render('mobile-focus-sync-result');
    expect(result.nativeElement.querySelector('[data-testid="focus-conflict-recovery"]')).not.toBeNull();
    result.destroy();
    TestBed.resetTestingModule();
    const fresh = await render('mobile-focus-sync');
    expect(fresh.nativeElement.querySelector('[data-testid="focus-conflict-recovery"]')).toBeNull();
    fresh.destroy();
    TestBed.resetTestingModule();
    const healthy = await render('mobile-focus');
    expect(healthy.nativeElement.querySelector('[data-testid="focus-sync-recovery"]')).toBeNull();
    healthy.destroy();
  });

  it('offers explicit control from the inactive read-only drawer', async () => {
    const fixture = await render('mobile-focus-entry-follower');
    const entry: HTMLButtonElement = fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-focus-entry"]');
    expect(entry.disabled).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid="toast-stack"]')).toBeNull();
    entry.click(); fixture.detectChanges();
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="toast-stack"]').textContent).toContain('申请接管');
    fixture.destroy();
    TestBed.resetTestingModule();
    const result = await render('mobile-focus-entry-follower-result');
    expect(result.nativeElement.querySelector('[data-testid="toast-stack"]').textContent).toContain('申请接管');
    result.destroy();
  });

  it('renders the real main card and real drawer on first mount', async () => {
    const fixture = await render('mobile-focus');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent;
    expect(fixture.debugElement.query(By.directive(DockConsoleStackComponent))).not.toBeNull();
    expect(fixture.debugElement.query(By.directive(DockMobileDrawerComponent))).not.toBeNull();
    expect(drawer.opened()).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-drawer-trigger"]')).not.toBeNull();
  });

  it('opens the real drawer over the main task without replacing it', async () => {
    const fixture = await render('mobile-focus-open');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent;
    expect(drawer.opened()).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-task-drawer"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.focus-main').hasAttribute('inert')).toBe(true);
  });

  it('starts directly in the candidate preview state and returns to the main task on dismiss', async () => {
    const fixture = await render('mobile-focus-preview');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent;
    expect(drawer.opened()).toBe(true);
    expect(drawer.previewTaskId()).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.sheet.focus-preview')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-task-preview"]')?.textContent).toContain('预览不会切换当前任务');
    expect(fixture.nativeElement.querySelector('.focus-main').hidden).toBe(true);
    fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-drawer-close"]').click();
    fixture.detectChanges();
    expect(drawer.opened()).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 260));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.focus-main').hidden).toBe(false);
  });

  it('resets a fresh main-task preview to the collapsed state', async () => {
    const fixture = await render('mobile-focus');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent;
    expect(drawer.opened()).toBe(false);
    expect(drawer.previewTaskId()).toBeNull();
  });

  it('lets an unfinished wait start early and closes the sheet over the accepted task', async () => {
    const fixture = await render('mobile-focus-open');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent;
    const waiting = fixture.componentInstance.memory.entries().find(entry => entry.status === 'suspended_waiting')!;
    const row = fixture.nativeElement.querySelector(`[data-task-id="${waiting.taskId}"]`) as HTMLButtonElement;
    row.click(); fixture.detectChanges();
    const action = fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-preview-promote"]') as HTMLButtonElement;
    expect(action.textContent).toContain('提前开始');
    action.click(); fixture.detectChanges();
    await Promise.resolve(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.focusingEntry()?.taskId).toBe(waiting.taskId);
    expect(drawer.previewTaskId()).toBeNull();
    expect(drawer.closing()).toBe(true);
    expect(fixture.nativeElement.querySelector('.focus-main').hidden).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-undo-wait"]')).not.toBeNull();
    await new Promise(resolve => setTimeout(resolve, 260)); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="dock-v3-mobile-task-drawer"]')).toBeNull();
    fixture.destroy();
  });

  it('keeps the preview open when the accepted task is not taken by the parent', async () => {
    const fixture = await render('mobile-focus-preview');
    const drawer = fixture.debugElement.query(By.directive(DockMobileDrawerComponent)).componentInstance as DockMobileDrawerComponent;
    const selected = drawer.previewTaskId()!;
    drawer.confirmingTaskId.set(selected);
    drawer.confirmationFailed.set(false);
    fixture.detectChanges();
    expect(drawer.opened()).toBe(true);
    expect(drawer.previewTaskId()).toBe(selected);
    fixture.destroy();
  });
});
