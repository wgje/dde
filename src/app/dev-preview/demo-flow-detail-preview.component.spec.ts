import { ApplicationRef } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoFlowDetailPreviewComponent } from './demo-flow-detail-preview.component';
import { DockPlannerQuickEditPanelComponent } from '../features/parking/components/dock-planner-quick-edit-panel.component';
import { TextTaskEditorComponent } from '../features/text/components/text-task-editor.component';
import { FlowToolbarComponent } from '../features/flow/components/flow-toolbar.component';
import { FlowDeleteConfirmComponent } from '../features/flow/components/flow-delete-confirm.component';
import { FlowTaskDetailComponent } from '../features/flow/components/flow-task-detail.component';
import { FlowTaskOperationsService } from '../features/flow/services/flow-task-operations.service';
import { TaskOperationAdapterService } from '../../services/task-operation-adapter.service';
import { KnowledgeAnchorComponent } from '../shared/components/knowledge-anchor/knowledge-anchor.component';

async function render(state = 'detail') {
  // Match AOT signal metadata while keeping the actual host/template bindings.
  const bindings: Array<[unknown, string[], string[]]> = [
    [DockPlannerQuickEditPanelComponent, [], ['closeRequested']],
    [TextTaskEditorComponent, ['task','isMobile','userId','projectId','connections','initialPreview'],
      ['addSibling','addChild','deleteTask','parkTask','attachmentError','openLinkedTask','previewModeChange']],
    [FlowTaskDetailComponent, ['task','position','drawerHeight','autoHeightEnabled','layoutTick','mobileNavigation'],
      ['positionChange','drawerHeightChange','isResizingChange','titleChange','contentChange','attentionChange','addSibling','addChild','toggleStatus','archiveTask','deleteTask','parkTask','openLinkedTask','quickTodoAdd','attachmentAdd','attachmentRemove','attachmentsChange','attachmentError']],
    [FlowToolbarComponent, [], ['toggleSidebar','goBackToText']],
    [FlowDeleteConfirmComponent, ['task','keepChildren','hasChildren','isMobile','pending'], ['cancel','confirm','keepChildrenChange']],
    [KnowledgeAnchorComponent, ['taskId','isMobile','editable','manageable','compact','previewMode'], []],
  ];
  for (const [type, inputs, outputs] of bindings) {
    const def = (type as { ɵcmp: {inputs:Record<string,unknown>;outputs:Record<string,string>} }).ɵcmp;
    def.inputs = {...def.inputs}; def.outputs = {...def.outputs};
    for (const name of inputs) def.inputs[name] = [name, 1, null];
    for (const name of outputs) def.outputs[name] = name;
  }
  await TestBed.configureTestingModule({imports:[DemoFlowDetailPreviewComponent]}).compileComponents();
  const fixture = TestBed.createComponent(DemoFlowDetailPreviewComponent);
  fixture.componentRef.setInput('state',state);
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  return fixture;
}

describe('real Flow detail memory preview', () => {
  let fixture: ComponentFixture<DemoFlowDetailPreviewComponent> | undefined;
  afterEach(() => {fixture?.destroy(); fixture=undefined; vi.restoreAllMocks(); TestBed.resetTestingModule();});
  it.each(['detail-linked-text', 'detail-linked-flow', 'detail-linked-dock'])('mounts %s with one task and no initial write', async state => {
    const network = vi.spyOn(globalThis, 'fetch');
    const stored = vi.spyOn(Storage.prototype, 'setItem');
    fixture = await render(state);
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[data-editor-view][aria-pressed=true]')?.getAttribute('data-editor-view')).toBe(state.split('-')[2]);
    expect(!!root.querySelector('app-text-task-editor')).toBe(state.endsWith('text'));
    expect(!!root.querySelector('app-flow-task-detail')).toBe(state.endsWith('flow'));
    expect(root.textContent).toContain('发布前检查');
    expect(!!root.querySelector('app-dock-planner-quick-edit-panel')).toBe(state.endsWith('dock'));
    expect(!!root.querySelector('.knowledge-anchor-chip')).toBe(!state.endsWith('dock'));
    expect(fixture.componentInstance.memory.task().expected_minutes).toBe(25);
    expect(stored).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });

  it('reads back Text → Flow → Text on the same task, with planning and knowledge intact', async () => {
    fixture = await render('detail-linked-text');
    const view = fixture;
    const memory = view.componentInstance.memory;
    const original = memory.task();
    const root = view.nativeElement as HTMLElement;
    const cycle = async () => { view.detectChanges(); await Promise.resolve(); await Promise.resolve(); view.detectChanges(); };
    const press = async (selector: string) => { root.querySelector<HTMLButtonElement>(selector)!.click(); await cycle(); };
    const change = async (selector: string, value: string) => {
      const field = root.querySelector<HTMLInputElement>(selector)!;
      field.focus();
      // Moving focus off the title emits its blur update before the next input event.
      await cycle();
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.blur();
      await cycle();
    };
    await press('[data-testid=task-title-preview]');
    await change('[data-testid=task-title-input]', '跨视图检查');
    await change('[data-plan-field=expected]', '42');
    await press('[data-editor-view=flow]');
    await cycle();
    expect(root.querySelector('[data-testid=flow-task-title]')?.textContent).toContain('跨视图检查');
    expect(memory.task().expected_minutes).toBe(42);
    await press('[data-testid=flow-edit-toggle-btn]');
    await cycle();
    await change('.flow-detail-content-field textarea', '已核对手机布局');
    expect(memory.task().content).toBe('已核对手机布局');
    await change('.flow-detail-planner input[aria-label*="预计"]', '55');
    expect(memory.task().expected_minutes).toBe(55);
    await press('[data-editor-view=text]');
    await cycle();
    expect(root.querySelector('[data-testid=task-content]')?.textContent).toContain('已核对手机布局');
    expect(root.querySelector('[data-plan-edit=expected]')?.textContent).toContain('55');
    expect(memory.task()).toMatchObject({id: original.id, title: '跨视图检查', wait_minutes: 10, cognitive_load: 'low'});
    expect(memory.links()[0].taskId).toBe(original.id);
    expect(memory.additionalTasks()).toHaveLength(0);
    await press('[data-editor-view=dock]');
    const dock = view.debugElement.query(By.directive(DockPlannerQuickEditPanelComponent)).componentInstance as DockPlannerQuickEditPanelComponent;
    expect(dock.planner.activeEntry()).toMatchObject({ taskId: original.id, title: '跨视图检查', expectedMinutes: 55 });
    await press('[data-testid=dock-v3-planner-expected]');
    await press('[data-testid=dock-v3-planner-load-high]');
    await press('[data-testid=dock-v3-planner-wait]:last-child');
    expect(memory.task()).toMatchObject({ id: original.id, content: '已核对手机布局', expected_minutes: 60, wait_minutes: 60, cognitive_load: 'high' });
    await press('[data-testid=dock-v3-planner-wait-none]');
    expect(root.querySelector('[data-testid=dock-v3-planner-wait-none]')?.getAttribute('aria-pressed')).toBe('true');
    await press('[data-testid=dock-v3-planner-close]');
    expect(root.querySelector('[data-plan-edit=expected]')?.textContent).toContain('60');
    expect(root.querySelector('[data-plan-edit=load]')?.textContent).toContain('高负荷');
    await press('[data-editor-view=flow]');
    expect(root.querySelector('.flow-detail-planner')?.textContent).toContain('高负荷');
    expect(memory.task().wait_minutes).toBeNull();
    expect(memory.links()[0].taskId).toBe(original.id);
  });

  it('keeps the draft during a scroll or IME, collapses a selection first and restores the mode trigger', async () => {
    fixture = await render('detail-edit-mobile');
    const host = fixture.nativeElement as HTMLElement;
    const input = host.querySelector<HTMLTextAreaElement>('.flow-detail-content-field textarea')!;
    const gap = host.querySelector<HTMLElement>('.flow-detail-writing-fields')!;
    const key = (init: KeyboardEventInit = {}) =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init }));
    const touch = (type: string, y?: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const point = { identifier: 1, target: gap, clientX: 60, clientY: y ?? 110, pageX: 60, pageY: y ?? 110 };
      Object.defineProperties(event, {
        touches: { value: y === undefined ? [] : [point] },
        targetTouches: { value: y === undefined ? [] : [point] },
        changedTouches: { value: [point] },
      });
      gap.dispatchEvent(event);
    };
    touch('touchstart', 170);
    touch('touchmove', 110);
    touch('touchend');
    fixture.detectChanges();
    expect(input.isConnected).toBe(true);
    input.focus();
    input.setSelectionRange(0, 2);
    key({ isComposing: true });
    key({ repeat: true });
    fixture.detectChanges();
    expect(input.selectionEnd - input.selectionStart).toBe(2);
    key();
    fixture.detectChanges();
    expect(input.selectionStart).toBe(input.selectionEnd);
    expect(input.isConnected).toBe(true);
    key();
    fixture.detectChanges();
    TestBed.inject(ApplicationRef).tick();
    expect(host.querySelector('.flow-reading')).toBeTruthy();
    expect(document.activeElement === host.querySelector('[data-flow-mode]')).toBe(true);
    expect(fixture.componentInstance.memory.task().status).toBe('active');
  });

  it('returns focus when Escape follows the edit click before its cooldown ends', async () => {
    fixture = await render('detail-linked-flow');
    const root = fixture.nativeElement as HTMLElement;
    const trigger = root.querySelector<HTMLButtonElement>('[data-flow-mode]')!;
    trigger.click();
    fixture.detectChanges();
    const input = root.querySelector<HTMLInputElement>('.flow-detail-title-field input')!;
    input.focus();
    input.setSelectionRange(1, 1);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    fixture.detectChanges();
    TestBed.inject(ApplicationRef).tick();
    expect(document.activeElement === trigger).toBe(true);
    expect(trigger.disabled).toBe(false);
    expect(trigger.getAttribute('aria-pressed')).toBe('false');
    expect(root.querySelector('.flow-reading')).toBeTruthy();
  });

  it('ignores IME confirmation and repeated Enter in the mobile quick todo field', async () => {
    fixture = await render('detail-edit-mobile');
    const root = fixture.nativeElement as HTMLElement;
    const todo = root.querySelector<HTMLInputElement>('.flow-detail-quick-todo-field input')!;
    const ops = fixture.debugElement.injector.get(FlowTaskOperationsService);
    const add = vi.spyOn(ops, 'addQuickTodo');
    todo.value = '最后一项中文';
    const hit = (init: KeyboardEventInit) => todo.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }),
    );
    expect(hit({ isComposing: true })).toBe(true);
    hit({ repeat: true });
    expect(add).not.toHaveBeenCalled();
    hit({});
    await fixture.whenStable();
    expect(add).toHaveBeenCalledExactlyOnceWith(fixture.componentInstance.memory.task().id, '最后一项中文');
    expect(fixture.componentInstance.memory.task().content).toContain('- [ ] 最后一项中文');
  });

  it('does not submit the same quick todo twice or erase the next sentence when the first save resolves', async () => {
    fixture = await render('detail-edit-mobile');
    const root = fixture.nativeElement as HTMLElement;
    const todo = root.querySelector<HTMLInputElement>('.flow-detail-quick-todo-field input')!;
    const body = root.querySelector<HTMLTextAreaElement>('.flow-detail-content-field textarea')!;
    const ops = fixture.debugElement.injector.get(FlowTaskOperationsService);
    let resolve!: (saved: boolean) => void;
    const add = vi.spyOn(ops, 'addQuickTodo').mockReturnValueOnce(new Promise<boolean>(done => { resolve = done; }));
    const detail = fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const taskId = fixture.componentInstance.memory.task().id;
    todo.value = '第一条';
    const initial = detail.addQuickTodo(taskId, todo);
    await expect(detail.addQuickTodo(taskId, todo)).resolves.toBe(false);
    todo.value = '接着写第二条';
    body.focus();
    resolve(true);
    await expect(initial).resolves.toBe(true);
    expect(add).toHaveBeenCalledTimes(1);
    expect(todo.value).toBe('接着写第二条');
    expect(document.activeElement === body).toBe(true);
    await expect(detail.addQuickTodo(taskId, todo)).resolves.toBe(true);
    expect(todo.value).toBe('');
  });

  it('rejects stale planning gestures after switching to a new scoped fixture', async () => {
    fixture = await render('detail-linked-dock');
    const memory = fixture.componentInstance.memory;
    const previous = memory.task().id;
    const panel = fixture.debugElement.query(By.directive(DockPlannerQuickEditPanelComponent)).componentInstance as DockPlannerQuickEditPanelComponent;
    fixture.componentRef.setInput('state', 'detail-linked-text');
    fixture.detectChanges();
    const next = memory.task();
    expect(next.id).not.toBe(previous);
    panel.planner.setPlannerQuickEditWait(previous, 60);
    panel.planner.setPlannerQuickEditExpected(previous, 120);
    panel.planner.setPlannerQuickEditLoad(previous, 'high');
    expect(memory.task()).toBe(next);
    expect(memory.links()[0].taskId).toBe(next.id);
  });

  it.each(['detail-drag-mobile','detail-drag-released-mobile'])('mounts the real handle ready at %s without starting a gesture', async state => {
    const write=vi.spyOn(Storage.prototype,'setItem');const network=vi.spyOn(globalThis,'fetch');
    fixture=await render(state);
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    expect(fixture.nativeElement.querySelector('[data-testid="flow-task-detail-resize-handle"]')).not.toBeNull();
    expect(detail.mobileResizeActive()).toBe(false);expect(detail.mobileResizeHeight()).toBeNull();
    expect(fixture.componentInstance.autoHeightEnabled()).toBe(state==='detail-drag-mobile');
    expect(write).not.toHaveBeenCalled();expect(network).not.toHaveBeenCalled();
  });
  it('tracks the latest drag sample without a height transition and rebounds after overpull', async () => {
    fixture = await render('detail-actions-mobile');
    const host = fixture.nativeElement as HTMLElement;
    const detail = fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const drawer = host.querySelector('[data-testid="flow-mobile-detail-drawer"]') as HTMLElement;
    const handle = drawer.querySelector('.touch-none') as HTMLElement;
    expect(handle, 'real bottom resize handle').not.toBeNull();
    const viewport = vi.spyOn(detail as unknown as {getViewportHeight(): number}, 'getViewportHeight').mockReturnValue(1000);
    const containingBlock = document.createElement('div');
    Object.defineProperty(containingBlock, 'clientHeight', {value: 1000});
    Object.defineProperty(drawer, 'offsetParent', {configurable: true, value: containingBlock});
    vi.spyOn(drawer, 'getBoundingClientRect').mockReturnValue({height: 240} as DOMRect);
    const contentBody = drawer.querySelector('.mobile-drawer-content')!.firstElementChild as HTMLElement;
    vi.spyOn(contentBody, 'getBoundingClientRect').mockReturnValue({top: 0, bottom: 236, height: 236} as DOMRect);
    let id = 0; const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {frames.set(++id, callback); return id;});
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(value => {frames.delete(value);});
    const tick = (time: number) => {const pending = [...frames.values()];frames.clear();for(const callback of pending) callback(time);};
    const network = vi.spyOn(globalThis, 'fetch');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    handle.dispatchEvent(new MouseEvent('mousedown', {clientY: 240, bubbles: true, cancelable: true}));
    fixture.detectChanges();
    expect(drawer.style.transition).toContain('none');
    window.dispatchEvent(new MouseEvent('mousemove', {buttons: 1, clientY: 210, cancelable: true}));
    window.dispatchEvent(new MouseEvent('mousemove', {buttons: 1, clientY: 180, cancelable: true}));
    tick(0); fixture.detectChanges();
    expect(parseFloat(drawer.style.height)).toBeCloseTo(180, 0);
    window.dispatchEvent(new MouseEvent('mousemove', {buttons: 1, clientY: 800, cancelable: true}));
    tick(16); fixture.detectChanges();
    const overpull = parseFloat(drawer.style.height);
    expect(overpull).toBeGreaterThan(240);expect(overpull).toBeLessThan(300);
    window.dispatchEvent(new MouseEvent('mouseup'));
    for(let time=32;time<=900;time+=16){tick(time);fixture.detectChanges();}
    expect(drawer.style.height).toBe('auto');
    expect(frames.size).toBe(0);
    expect(network).not.toHaveBeenCalled();expect(writes).not.toHaveBeenCalled();
    viewport.mockRestore();
  });
  it('cancels an active handle gesture on task replacement and removes its listeners', async () => {
    fixture = await render('detail-actions-mobile');
    const host = fixture.nativeElement as HTMLElement;
    const detail = fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const handle = host.querySelector('[data-testid="flow-task-detail-resize-handle"]') as HTMLElement;
    const emit = vi.spyOn(detail.drawerHeightChange, 'emit');
    handle.dispatchEvent(new MouseEvent('mousedown', {clientY: 240, bubbles: true, cancelable: true}));
    fixture.detectChanges();expect(detail.mobileResizeActive()).toBe(true);
    fixture.componentInstance.memory.task.update(task=>({...task,id:crypto.randomUUID()}));
    fixture.detectChanges();await fixture.whenStable();fixture.detectChanges();
    expect(detail.mobileResizeActive()).toBe(false);expect(detail.mobileResizeHeight()).toBeNull();
    emit.mockClear();window.dispatchEvent(new MouseEvent('mousemove', {buttons: 1, clientY: 300}));
    expect(emit).not.toHaveBeenCalled();
  });
  it('uses the actual containing block for long-content limits rather than the zero-height component host', async () => {
    fixture=await render('detail-content-long-mobile');
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const drawer=fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]') as HTMLElement;
    const block=document.createElement('div');Object.defineProperty(block,'clientHeight',{value:400});
    Object.defineProperty(drawer,'offsetParent',{configurable:true,value:block});
    vi.spyOn(drawer,'getBoundingClientRect').mockReturnValue({height:200} as DOMRect);
    vi.spyOn(detail as unknown as {getViewportHeight():number},'getViewportHeight').mockReturnValue(1000);
    const body=drawer.querySelector('.mobile-drawer-content')!.firstElementChild as HTMLElement;
    vi.spyOn(body,'getBoundingClientRect').mockReturnValue({height:900} as DOMRect);
    const bounds=(detail as unknown as {measureDrawerResizeBounds(y:number):{maxHeight:number;overscrollPx:number}}).measureDrawerResizeBounds(200);
    expect(bounds.maxHeight).toBeLessThanOrEqual(320);
    expect(bounds.maxHeight+bounds.overscrollPx).toBeLessThanOrEqual(344);
  });
  it.each(['touchcancel','blur','resize'])('retires active motion on %s without persisting anything', async eventType => {
    fixture=await render('detail-drag-mobile');
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const handle=fixture.nativeElement.querySelector('[data-testid="flow-task-detail-resize-handle"]') as HTMLElement;
    handle.dispatchEvent(new MouseEvent('mousedown',{clientY:240,bubbles:true,cancelable:true}));fixture.detectChanges();
    expect(detail.mobileResizeActive()).toBe(true);
    window.dispatchEvent(new Event(eventType));fixture.detectChanges();
    expect(detail.mobileResizeActive()).toBe(false);expect(detail.mobileResizeHeight()).toBeNull();
  });
  it('cancels a mouse drag when the pointer returns without a held button after losing mouseup', async () => {
    fixture=await render('detail-drag-mobile');
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const handle=fixture.nativeElement.querySelector('[data-testid="flow-task-detail-resize-handle"]') as HTMLElement;
    handle.dispatchEvent(new MouseEvent('mousedown',{clientY:240,bubbles:true,cancelable:true}));fixture.detectChanges();
    window.dispatchEvent(new MouseEvent('mousemove',{clientY:300,buttons:0}));fixture.detectChanges();
    expect(detail.mobileResizeActive()).toBe(false);expect(detail.mobileResizeHeight()).toBeNull();
  });
  it.each(['resize','visibilitychange'])('keeps lifecycle cancellation active during rebound for %s', async eventType => {
    fixture=await render('detail-drag-mobile');
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const drawer=fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]') as HTMLElement;
    const handle=fixture.nativeElement.querySelector('[data-testid="flow-task-detail-resize-handle"]') as HTMLElement;
    vi.spyOn(drawer,'getBoundingClientRect').mockReturnValue({height:240} as DOMRect);
    vi.spyOn(detail as unknown as {getViewportHeight():number},'getViewportHeight').mockReturnValue(1000);
    vi.spyOn(window,'matchMedia').mockReturnValue({matches:false} as MediaQueryList);
    const frames=new Map<number,FrameRequestCallback>();let id=0;
    vi.spyOn(globalThis,'requestAnimationFrame').mockImplementation(callback=>{frames.set(++id,callback);return id;});
    vi.spyOn(globalThis,'cancelAnimationFrame').mockImplementation(key=>{frames.delete(key);});
    handle.dispatchEvent(new MouseEvent('mousedown',{clientY:240,bubbles:true,cancelable:true}));fixture.detectChanges();
    window.dispatchEvent(new MouseEvent('mousemove',{clientY:800,buttons:1}));
    window.dispatchEvent(new MouseEvent('mouseup'));fixture.detectChanges();
    expect(detail.mobileResizeActive()).toBe(true);expect(frames.size).toBeGreaterThan(0);
    if(eventType==='visibilitychange') {vi.spyOn(document,'hidden','get').mockReturnValue(true);document.dispatchEvent(new Event(eventType));}
    else window.dispatchEvent(new Event(eventType));
    fixture.detectChanges();expect(detail.mobileResizeActive()).toBe(false);expect(detail.mobileResizeHeight()).toBeNull();expect(frames.size).toBe(0);
  });
  it('mounts the reference action row and expands the planner and colored actions on demand', async () => {
    fixture = await render('detail-actions-mobile');
    const host = fixture.nativeElement as HTMLElement;
    const actions = host.querySelector('[data-mobile-action-section]')!;
    const buttons = Array.from(actions.querySelectorAll('button'));
    expect(buttons.map(button => button.textContent?.trim())).toEqual(['完成', '下级', '更多']);
    expect(host.querySelector('[data-testid="demo-flow-detail"]')?.hasAttribute('data-color-mode')).toBe(false);
    expect(buttons.map(button => button.getAttribute('data-tone'))).toEqual(['complete', 'child', 'neutral']);
    expect(buttons[0].querySelector('path')?.getAttribute('d')).toBe('m4 12 5 5L20 6');
    expect(buttons[1].querySelector('path')?.getAttribute('d')).toBe('M12 5v14M5 12h14');
    expect(buttons[2].querySelectorAll('circle')).toHaveLength(3);
    expect(buttons[0].parentElement?.classList.contains('mobile-action-row')).toBe(true);
    expect(host.querySelector('[data-testid="flow-task-parking-planner-mobile"]')).toBeNull();
    expect(host.querySelector('[data-mobile-delete-button]')).toBeNull();
    expect(buttons[2].getAttribute('aria-expanded')).toBe('false');
    buttons[2].click(); fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    expect(buttons[2].getAttribute('aria-expanded')).toBe('true');
    const panel = host.querySelector('[data-testid="flow-mobile-more-actions"]')!;
    expect(panel.id).toBe(buttons[2].getAttribute('aria-controls'));
    expect(panel.textContent).toContain('停泊');
    expect(panel.textContent).toContain('提醒');
    expect(panel.textContent).toContain('同级');
    expect(panel.textContent).toContain('归档');
    expect(panel.querySelector('[data-mobile-delete-button]')).not.toBeNull();
    const planner = panel.querySelector('[data-testid="flow-task-parking-planner-mobile"]')!;
    expect(planner.querySelector('h4')?.textContent?.trim()).toBe('停泊规划');
    expect(planner.getAttribute('aria-labelledby')).toBe(planner.querySelector('h4')?.id);
    expect(planner.querySelector('.mobile-planner-heading .mobile-planner-load')?.textContent?.trim()).toBe('低负荷');
    const expandedButtons = Array.from(panel.querySelectorAll('button'));
    expect(expandedButtons.map(button => button.getAttribute('data-tone'))).toEqual(['park', 'reminder', 'sibling', 'archive', 'delete']);
    for (const button of [...buttons, ...expandedButtons]) {
      expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    }
    buttons[2].click(); fixture.detectChanges();
    expect(host.querySelector('[data-testid="flow-mobile-more-actions"]')).toBeNull();
  });
  it('fits More on click after a manual resize, then restores the previous cap on close', async () => {
    fixture = await render('detail-drag-released-mobile');
    const host = fixture.nativeElement as HTMLElement;
    const detail = fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const more = host.querySelector<HTMLButtonElement>('[aria-label="更多任务操作"]')!;
    const manualCap = detail.mobileDrawerMaxHeight();
    expect(manualCap).toContain('16vh');

    more.click();
    fixture.detectChanges();
    expect(detail.mobileDrawerMaxHeight()).toBe('min(70dvh, calc(100% - 3.5rem - env(safe-area-inset-bottom, 0px)))');
    expect(host.querySelector('[data-mobile-delete-button]')).not.toBeNull();

    more.click();
    fixture.detectChanges();
    expect(detail.mobileDrawerMaxHeight()).toBe(manualCap);
    expect(host.querySelector('[data-mobile-delete-button]')).toBeNull();
  });
  it('mounts the expanded More preview without performing a business action', async () => {
    fixture = await render('detail-actions-more-mobile');
    expect(fixture.nativeElement.querySelector('[data-testid="flow-mobile-more-actions"]')).not.toBeNull();
    expect(fixture.componentInstance.memory.task().deletedAt).toBeFalsy();
    expect(fixture.componentInstance.memory.task().parkingMeta).toBeUndefined();
  });
  it('Escape closes More and returns keyboard focus to the trigger', async () => {
    fixture = await render('detail-actions-mobile');
    const trigger = fixture.nativeElement.querySelector('[aria-label="更多任务操作"]') as HTMLButtonElement;
    trigger.click(); fixture.detectChanges();
    const remove = fixture.nativeElement.querySelector('[data-mobile-delete-button]') as HTMLButtonElement;
    remove.focus(); remove.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true})); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-mobile-delete-button]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
  it('resets More on task switch and close/reopen without changing any task', async () => {
    fixture = await render('detail-actions-mobile');
    const trigger = () => fixture!.nativeElement.querySelector('[aria-label="更多任务操作"]') as HTMLButtonElement;
    trigger().click(); fixture.detectChanges();
    const memory = fixture.componentInstance.memory; const before = memory.task();
    memory.task.set({...before, id:crypto.randomUUID()}); fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    trigger().click(); fixture.detectChanges();
    const detail = fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    detail.uiState.isFlowDetailOpen.set(false); fixture.detectChanges();
    detail.uiState.isFlowDetailOpen.set(true); fixture.detectChanges();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(memory.task().content).toBe(before.content);
    expect(memory.task().deletedAt).toBeFalsy();
  });
  it('keeps secondary actions wired to the selected task and does not delete before confirmation', async () => {
    fixture = await render('detail-actions-more-mobile');
    expect(fixture.nativeElement.querySelector('.mobile-planner-heading .mobile-planner-load')?.textContent?.trim()).toBe('低负荷');
    const detail = fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const task = fixture.componentInstance.memory.task();
    const sibling = vi.spyOn(detail.addSibling, 'emit');
    const archive = vi.spyOn(detail.archiveTask, 'emit');
    const park = vi.spyOn(detail.parkTask, 'emit');
    vi.spyOn(fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).injector.get(FlowTaskOperationsService), 'parkTask').mockResolvedValue(true);
    const panel = fixture.nativeElement.querySelector('[data-testid="flow-mobile-more-actions"]') as HTMLElement;
    const buttons = Array.from(panel.querySelectorAll('button'));
    buttons.find(button => button.textContent?.trim() === '停泊')!.click();
    await fixture.whenStable();
    buttons.find(button => button.textContent?.trim() === '同级')!.click();
    buttons.find(button => button.textContent?.trim() === '归档')!.click();
    expect(sibling).toHaveBeenCalledExactlyOnceWith(task);
    expect(archive).toHaveBeenCalledExactlyOnceWith(task);
    expect(park).toHaveBeenCalledExactlyOnceWith(task);
    expect(fixture.componentInstance.memory.task().deletedAt).toBeFalsy();
    expect(detail.showMobileMoreActions()).toBe(true);
  });
  it('reopening More clears a nested reminder popup without changing its saved reminder', async () => {
    fixture = await render('detail-parked-mobile');
    const detail = fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const before = fixture.componentInstance.memory.task().parkingMeta;
    const trigger = fixture.nativeElement.querySelector('[data-testid="flow-task-reminder-trigger"]') as HTMLButtonElement;
    trigger.click(); fixture.detectChanges();
    expect(detail.showReminderMenu()).toBe(true);
    const more = fixture.nativeElement.querySelector('[aria-label="更多任务操作"]') as HTMLButtonElement;
    more.click(); fixture.detectChanges(); more.click(); fixture.detectChanges();
    expect(detail.showReminderMenu()).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid="flow-task-reminder-menu"]')).toBeNull();
    expect(fixture.componentInstance.memory.task().parkingMeta).toEqual(before);
  });
  it.each(['detail-archive-before','detail-archive-after'])('mounts canonical child and shared label initially for %s', async state => {
    fixture=await render(state);
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    expect(detail.displayId()).toBe(state.endsWith('after')?'1':'1,a');
    const labels=[...fixture.nativeElement.querySelectorAll('app-flow-task-detail span.font-bold')].map(node=>(node as HTMLElement).textContent?.trim());
    expect(labels).toContain(detail.displayId());
    if(state.endsWith('after'))expect(labels).not.toContain('1,a');
    expect(detail.task()?.stage).toBe(2);
    expect(detail.task()?.parentId).toBe(fixture.componentInstance.memory.additionalTasks()[0].id);
  });
  it('shows the shared archive display label while editing the canonical child', async () => {
    fixture = await render('detail');
    const memory=fixture.componentInstance.memory;
    const child=memory.task();
    const parent={...child,id:crypto.randomUUID(),parentId:null,stage:1,displayId:'1',status:'archived' as const};
    memory.task.set({...child,parentId:parent.id,stage:2,displayId:'1,a'});
    memory.additionalTasks.set([parent]);
    fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    expect((detail as unknown as {displayId:()=>string}).displayId?.()).toBe('1');
    expect(detail.task()).toBe(memory.task());
    expect(memory.task().parentId).toBe(parent.id);
  });
  it('mobile delete opens the real confirmation and cancellation keeps the task', async () => {
    fixture = await render('detail-delete-mobile');
    const memory = fixture.componentInstance.memory;
    const id = memory.task().id;
    (fixture.nativeElement.querySelector('[data-mobile-delete-button]') as HTMLButtonElement).click();
    fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    const confirmation = fixture.debugElement.query(By.directive(FlowDeleteConfirmComponent));
    expect(confirmation, 'delete must reach a real confirmation, not silently patch a tombstone').not.toBeNull();
    expect(memory.task().deletedAt).toBeFalsy();
    const cancel = Array.from(fixture.nativeElement.querySelectorAll('app-flow-delete-confirm button'))
      .find(node => (node as HTMLElement).textContent?.trim() === '取消') as HTMLButtonElement;
    cancel.click(); fixture.detectChanges();
    expect((confirmation.componentInstance as FlowDeleteConfirmComponent).task()).toBeNull();
    expect(memory.task().id).toBe(id);
    expect(memory.task().deletedAt).toBeFalsy();
    expect(fixture.nativeElement.querySelector('[data-mobile-delete-button]')).not.toBeNull();
  });
  it('confirmation result removes the selected detail without changing task identity', async () => {
    fixture = await render('detail-delete-confirm-mobile');
    const memory = fixture.componentInstance.memory;
    const id = memory.task().id;
    const confirmation = fixture.debugElement.query(By.directive(FlowDeleteConfirmComponent));
    expect(confirmation).not.toBeNull();
    expect((confirmation.componentInstance as FlowDeleteConfirmComponent).task()?.id).toBe(id);
    const remove = Array.from(fixture.nativeElement.querySelectorAll('app-flow-delete-confirm button'))
      .find(node => (node as HTMLElement).textContent?.trim() === '删除') as HTMLButtonElement;
    expect(remove).toBeTruthy();
    remove.click(); fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    expect(memory.task().deletedAt).toBeTruthy();
    expect(memory.task().id).toBe(id);
    expect(fixture.nativeElement.querySelector('[data-mobile-delete-button]')).toBeNull();
    expect((confirmation.componentInstance as FlowDeleteConfirmComponent).task()).toBeNull();
  });
  it('deleted result initializes without an action and a new instance restores the fixture', async () => {
    fixture = await render('detail-deleted-mobile');
    expect(fixture.componentInstance.memory.task().deletedAt).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-mobile-delete-button]')).toBeNull();
    fixture.destroy(); fixture = undefined; TestBed.resetTestingModule();
    fixture = await render('detail-delete-mobile');
    expect(fixture.componentInstance.memory.task().deletedAt).toBeFalsy();
    expect(fixture.nativeElement.querySelector('[data-mobile-delete-button]')).not.toBeNull();
  });
  afterEach(() => {fixture?.destroy(); fixture=undefined; vi.restoreAllMocks(); TestBed.resetTestingModule();});
  it('anchors mobile navigation outside the real drawer content and preserves its actions', async () => {
    fixture = await render('detail-parked-mobile');
    const drawer = fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]') as HTMLElement;
    const navigation = fixture.nativeElement.querySelector('[data-testid="flow-mobile-navigation"]') as HTMLElement;
    expect(drawer, 'real mobile drawer is initially mounted').not.toBeNull();
    expect(navigation).not.toBeNull();
    expect(navigation.parentElement?.parentElement).toBe(drawer);
    expect(navigation.closest('.mobile-drawer-content')).toBeNull();
    expect(navigation.parentElement?.classList.contains('top-full')).toBe(true);
    fixture.componentInstance.autoHeightEnabled.set(false);
    for (const height of [8, 25, 70]) {
      fixture.componentInstance.drawerHeight.set(height); fixture.detectChanges();
      expect(drawer.style.height).toBe('auto');
      expect(drawer.style.maxHeight).toContain(`${height}vh`);
      expect(fixture.nativeElement.querySelectorAll('[data-testid="flow-mobile-navigation"]').length).toBe(1);
    }
    (navigation.querySelector('[title="打开项目列表"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fixture.componentInstance.memory.message()).toBe('打开项目列表');
    (navigation.querySelector('[title="返回文本视图"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fixture.componentInstance.memory.message()).toBe('返回文本视图');
    const close = drawer.querySelector('[aria-label="收起任务详情"]') as HTMLButtonElement;
    close.click(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('[data-testid="flow-mobile-navigation"]').length).toBe(1);
  });
  it('uses intrinsic height even if a previous task left a large drawer height', async () => {
    fixture = await render('detail-navigation-mobile');
    fixture.componentInstance.drawerHeight.set(70); fixture.detectChanges();
    const drawer = fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]') as HTMLElement;
    expect(drawer.style.height).toBe('auto');
    expect(drawer.style.maxHeight).toContain('70dvh');
    fixture.componentInstance.autoHeightEnabled.set(false); fixture.detectChanges();
    expect(drawer.style.height).toBe('auto');
    expect(drawer.style.maxHeight).toContain('70vh');
    fixture.componentInstance.drawerHeight.set(20); fixture.detectChanges();
    expect(drawer.style.maxHeight).toContain('20vh');
  });
  it.each(['detail-content-short-mobile','detail-content-long-mobile'])('mounts ready content-sized drawer for %s without writes', async state => {
    const network = vi.spyOn(globalThis, 'fetch');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    fixture = await render(state);
    const drawer = fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]') as HTMLElement;
    expect(drawer).not.toBeNull();
    expect(drawer.style.height).toBe('auto');
    expect(fixture.componentInstance.memory.task().content.split('\n').length).toBe(state.includes('long') ? 30 : 1);
    expect(drawer.querySelector('.markdown-preview')?.classList.contains('max-h-28')).toBe(false);
    expect(fixture.componentInstance.memory.message()).toBe('');
    expect(network).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
  });
  it('changes long content to short in the same real drawer without a saved-height floor', async () => {
    fixture = await render('detail-content-long-mobile');
    const drawer = fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]');
    const id = fixture.componentInstance.memory.task().id;
    (fixture.nativeElement.querySelector('[data-testid="preview-short-content"]') as HTMLButtonElement).click();
    fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.task().id).toBe(id);
    expect(fixture.componentInstance.memory.task().content).toBe('初始化项目环境。');
    expect(fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]')).toBe(drawer);
    expect(drawer.style.height).toBe('auto');
  });
  it('opens the collapsed navigation result without executing collapse or navigation', async () => {
    fixture = await render('detail-navigation-collapsed-mobile');
    expect(fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]')).toBeNull();
    const navigation = fixture.nativeElement.querySelector('[data-testid="flow-mobile-navigation"]');
    expect(navigation).not.toBeNull();
    expect(navigation.parentElement.classList.contains('top-2')).toBe(true);
    const message = fixture.componentInstance.memory.message();
    fixture.destroy(); TestBed.resetTestingModule();
    fixture = await render('detail-navigation-mobile');
    expect(fixture.nativeElement.querySelector('[data-testid="flow-mobile-detail-drawer"]')).not.toBeNull();
    expect(fixture.componentInstance.memory.message()).toBe(message);
  });
  it('renders the actual task via real signal input bindings', async () => {
    fixture = await render();
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    expect(detail.task()).toBe(fixture.componentInstance.memory.task());
    expect(fixture.nativeElement.textContent).toContain('准备一次清楚的演示');
    expect(fixture.nativeElement.textContent).toContain('任务详情');
    expect(await detail.onExpectedMinutesChange(fixture.componentInstance.memory.task().id, '45')).toBe(true);
    expect(fixture.componentInstance.memory.task().expected_minutes).toBe(45);
  });
  it('real completion button matches the completed-result fixture without network/storage', async () => {
    fixture = await render();
    const write=vi.spyOn(Storage.prototype,'setItem'); const network=vi.spyOn(globalThis,'fetch');
    const button=Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b=>b.textContent?.trim()==='完成');
    expect(button).toBeTruthy(); button!.click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.task().status).toBe('completed');
    expect(write).not.toHaveBeenCalled(); expect(network).not.toHaveBeenCalled();
  });
  it('starts the completed result without executing completion', async () => {
    fixture = await render('detail-completed');
    expect(fixture.componentInstance.memory.task().status).toBe('completed');
    expect(fixture.nativeElement.textContent).toContain('撤销');
  });
  it('real attention output persists edited notes in the isolated task', async () => {
    fixture = await render();
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    detail.attentionChange.emit({taskId: fixture.componentInstance.memory.task().id,items:[{text:'已修改的注意事项',level:'warning'}]});
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.task().attentionMeta?.items[0].text).toBe('已修改的注意事项');
  });

  it.each(['detail-edit', 'detail-edit-mobile'])('mounts separated real groups on first render for %s', async state => {
    fixture = await render(state);
    const suffix = state.endsWith('mobile') ? '-mobile' : '';
    const host = fixture.nativeElement as HTMLElement;
    const planning = host.querySelector(`[data-testid="flow-task-parking-planner${suffix}"]`)!;
    const attention = host.querySelector(`[data-testid="flow-task-attention-editor${suffix}"]`)!;
    expect(planning).not.toBeNull(); expect(attention).not.toBeNull();
    expect(attention.querySelector('input[type="number"]')).toBeNull();
    expect(planning.contains(attention)).toBe(false);
    expect(planning.querySelector('input[type="number"]')).not.toBeNull();
    const before = structuredClone(fixture.componentInstance.memory.task());
    const write = vi.spyOn(Storage.prototype, 'setItem'); const network = vi.spyOn(globalThis, 'fetch');
    (planning.querySelector('button') as HTMLButtonElement).click();
    await fixture.whenStable(); fixture.detectChanges();
    const after = fixture.componentInstance.memory.task();
    expect(after.parkingMeta?.state).toBe('parked');
    const detail = fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    await detail.onExpectedMinutesChange(after.id, '42'); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.task().attentionMeta).toEqual(before.attentionMeta);
    expect(fixture.componentInstance.memory.task().parkingMeta).toEqual(after.parkingMeta);
    await fixture.componentInstance.saveAttention(after.id, [{...after.attentionMeta!.items[0], text: 'Attention changed independently'}]);
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.componentInstance.memory.task().expected_minutes).toBe(42);
    expect(fixture.componentInstance.memory.task().parkingMeta).toEqual(after.parkingMeta);
    expect(fixture.componentInstance.memory.task().attentionMeta?.items[0].id).toBe(before.attentionMeta?.items[0].id);
    expect(after.attentionMeta).toEqual(before.attentionMeta); expect(after.id).toBe(before.id);
    expect(after.expected_minutes).toBe(before.expected_minutes);
    expect(planning.textContent).toContain('已停泊');
    expect(write).not.toHaveBeenCalled(); expect(network).not.toHaveBeenCalled();
  });
  it.each(['detail-parked', 'detail-parked-mobile'])('opens %s as parking-only without a sidecar or replaying the action', async state => {
    fixture = await render(state);
    const suffix = state.endsWith('mobile') ? '-mobile' : '';
    expect(fixture.componentInstance.memory.task().parkingMeta?.state).toBe('parked');
    expect(fixture.componentInstance.memory.task().attentionMeta).toBeUndefined();
    expect(fixture.nativeElement.querySelector(`[data-testid="flow-task-parking-planner${suffix}"]`).textContent).toContain('已停泊');
    expect(fixture.nativeElement.querySelector(`[data-testid="flow-task-sidecar-summary${suffix}"]`)).toBeNull();
  });

  it('keeps a failed planner field visible across successful independent updates', async () => {
    fixture = await render('detail-edit');
    const detail = fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const adapter = fixture.debugElement.injector.get(TaskOperationAdapterService);
    vi.spyOn(adapter,'updateTaskExpectedMinutes').mockResolvedValueOnce(false);
    const id = fixture.componentInstance.memory.task().id;
    await detail.onExpectedMinutesChange(id, '42'); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="flow-task-planner-save-error"]')).not.toBeNull();
    await detail.onWaitMinutesChange(id, '12'); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="flow-task-planner-save-error"]')).not.toBeNull();
    await detail.onExpectedMinutesChange(id, '42'); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="flow-task-planner-save-error"]')).toBeNull();
    expect(fixture.componentInstance.memory.task().expected_minutes).toBe(42);
  });

  it('opens the planner result ready without performing the save action', async () => {
    fixture = await render('detail-save-result');
    const adapter = fixture.debugElement.injector.get(TaskOperationAdapterService);
    const save = vi.spyOn(adapter,'updateTaskExpectedMinutes');
    expect(fixture.componentInstance.memory.task().expected_minutes).toBe(42);
    expect(fixture.componentInstance.memory.task().wait_minutes).toBe(12);
    expect(fixture.nativeElement.querySelector('[data-testid="flow-task-parking-planner"] input').value).toBe('42');
    await fixture.whenStable(); fixture.detectChanges(); expect(save).not.toHaveBeenCalled();
  });

  it('retains a new attention row ID in rapid output events before acknowledgement',async()=>{
    fixture=await render('detail-edit');
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    const adapter=fixture.debugElement.injector.get(TaskOperationAdapterService);
    const pending:Array<(saved:boolean)=>void>=[];
    const save=vi.spyOn(adapter,'updateTaskAttentionItems').mockImplementation(()=>new Promise(resolve=>pending.push(resolve)));
    detail.addAttentionDraftRow();detail.onAttentionDraftRowChange(1,'first');detail.onAttentionDraftRowChange(1,'second');
    const firstRows=save.mock.calls[0][1],secondRows=save.mock.calls[1][1];
    expect(firstRows[1].id).toMatch(/^[a-f0-9-]{36}$/i);expect(secondRows[1].id).toBe(firstRows[1].id);
    expect(firstRows[1].text).toBe('first');expect(secondRows[1].text).toBe('second');
    pending.forEach(resolve=>resolve(true));await fixture.whenStable();fixture.detectChanges();
  });

  it('direct attention result mounts real rows without performing an attention write',async()=>{
    fixture=await render('detail-attention-result');
    const detail=fixture.debugElement.query(By.directive(FlowTaskDetailComponent)).componentInstance as FlowTaskDetailComponent;
    expect(detail.isEditMode()).toBe(true);
    expect(fixture.nativeElement.querySelectorAll('[data-testid="flow-task-attention-editor"] input')).toHaveLength(2);
    expect(fixture.componentInstance.memory.task().attentionMeta?.items[1].id).toMatch(/^[a-f0-9-]{36}$/i);
    const adapter=fixture.debugElement.injector.get(TaskOperationAdapterService);const save=vi.spyOn(adapter,'updateTaskAttentionItems');
    await fixture.whenStable();fixture.detectChanges();expect(save).not.toHaveBeenCalled();
  });
  it.each(['detail-edit', 'detail-edit-mobile'])('uses outlined editing surfaces for %s while keeping reading mode clean', async state => {
    fixture = await render(state);
    const host = fixture.nativeElement as HTMLElement;
    const suffix = state.endsWith('mobile') ? '-mobile' : '';
    const detail = host.querySelector('app-flow-task-detail') as HTMLElement;
    const title = detail.querySelector('label.nf-outlined-field:not(.nf-outlined-field--compact):not(.nf-outlined-field--multiline) > input.nf-outlined-field-control') as HTMLInputElement;
    const body = detail.querySelector('label.nf-outlined-field--multiline > textarea.nf-outlined-field-control') as HTMLTextAreaElement;
    expect(title.closest('label.nf-outlined-field')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('标题');
    expect(title.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(title.classList.contains('focus:ring-1')).toBe(false);
    expect(title.closest('.flow-detail-writing-fields')).not.toBeNull();
    expect(title.closest('label.nf-outlined-field')?.classList.contains('flow-detail-title-field')).toBe(true);
    expect(body.closest('label.nf-outlined-field--multiline')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('正文');
    expect(body.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(body.classList.contains('font-mono')).toBe(false);
    expect(body.getAttribute('rows')).toBe('2');
    expect(body.closest('label.nf-outlined-field')?.classList.contains('flow-detail-content-field')).toBe(true);
    expect(body.closest('.flow-detail-writing-fields')).not.toBeNull();

    const attention = host.querySelector(`[data-testid="flow-task-attention-editor${suffix}"]`) as HTMLElement;
    expect(attention.classList.contains('flow-detail-attention-editor')).toBe(true);
    const attentionInputs = Array.from(attention.querySelectorAll('input.nf-outlined-input'));
    expect(attentionInputs.length).toBeGreaterThan(0);
    expect(attentionInputs.every(input => input.getAttribute('aria-label') === '注意事项')).toBe(true);
    expect(attention.querySelector('.flow-detail-attention-list')).not.toBeNull();

    const planning = host.querySelector(`[data-testid="flow-task-parking-planner${suffix}"]`) as HTMLElement;
    expect(planning.classList.contains('flow-detail-planner')).toBe(true);
    const plannerGrid = planning.querySelector('.flow-detail-planner-grid');
    expect(plannerGrid).not.toBeNull();
    const plannerLabels = Array.from(planning.querySelectorAll('.nf-outlined-field-label')).map(label => label.textContent?.trim());
    expect(plannerLabels).toEqual(['预计', '负荷', '等待']);
    const plannerFields = Array.from(planning.querySelectorAll('.nf-outlined-field'));
    expect(plannerFields.every(field => field.classList.contains('flow-detail-planner-field'))).toBe(true);
    expect(planning.querySelectorAll('.nf-outlined-field-control')).toHaveLength(3);
    expect(planning.querySelector('select.nf-outlined-field-control')).not.toBeNull();

    const quickTodo = host.querySelector('input[placeholder="回车添加..."]');
    if (state.endsWith('mobile')) {
      expect(quickTodo?.closest('label.nf-outlined-field--compact')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('添加待办');
      expect(quickTodo?.closest('.flow-detail-writing-fields')).not.toBeNull();
      expect(detail.querySelector('.flow-detail-mobile-edit-stack')).not.toBeNull();
    } else {
      expect(quickTodo).toBeNull();
    }
    fixture.destroy(); fixture = undefined; TestBed.resetTestingModule();

    fixture = await render('detail');
    expect(fixture.nativeElement.querySelectorAll('.nf-outlined-field')).toHaveLength(0);
  });

});