import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoFlowDetailPreviewComponent } from './demo-flow-detail-preview.component';
import { FlowToolbarComponent } from '../features/flow/components/flow-toolbar.component';
import { FlowDeleteConfirmComponent } from '../features/flow/components/flow-delete-confirm.component';
import { FlowTaskDetailComponent } from '../features/flow/components/flow-task-detail.component';
import { TaskOperationAdapterService } from '../../services/task-operation-adapter.service';
import { KnowledgeAnchorComponent } from '../shared/components/knowledge-anchor/knowledge-anchor.component';

async function render(state = 'detail') {
  // Match AOT signal metadata while keeping the actual host/template bindings.
  const bindings: Array<[unknown, string[], string[]]> = [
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
});