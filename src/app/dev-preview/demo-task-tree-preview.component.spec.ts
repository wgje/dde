import { FlowDiagramConfigService } from '../features/flow/services/flow-diagram-config.service';
import { DemoFlowPreviewComponent } from './demo-flow-preview.component';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoTaskTreePreviewComponent } from './demo-task-tree-preview.component';
import { TextStageCardComponent } from '../features/text/components/text-stage-card.component';
import { TextTaskCardComponent } from '../features/text/components/text-task-card.component';
import { TextTaskEditorComponent } from '../features/text/components/text-task-editor.component';
import { KnowledgeAnchorComponent } from '../shared/components/knowledge-anchor/knowledge-anchor.component';
import { TextTaskConnectionsComponent } from '../features/text/components/text-task-connections.component';
describe('real task stage and connection previews',()=>{
 afterEach(()=>TestBed.resetTestingModule());
 async function render(state:string){
  const bindings:Array<[unknown,string[],string[]]>=[
   [TextStageCardComponent,['stage','isMobile','isExpanded','selectedTaskId','draggingTaskId','isDragOver','dropTargetInfo','userId','projectId'],['toggleExpand','taskSelect','addSibling','addChild','deleteTask','parkTask','attachmentError','openLinkedTask','taskDragStart','taskDragEnd','taskDragOver','taskTouchStart','taskTouchMove','taskTouchEnd','taskTouchCancel','stageDragOver','stageDragLeave','stageDrop']],
   [TextTaskCardComponent,['task','displayTask','isSelected','isMobile','isDragging','userId','projectId','connections','stageNumber'],['select','addSibling','addChild','deleteTask','parkTask','attachmentError','openLinkedTask','dragStart','dragEnd','dragOver','touchStart','touchMove','touchEnd','touchCancel']],
   [TextTaskEditorComponent,['task','isMobile','userId','projectId','connections','initialPreview'],['addSibling','addChild','deleteTask','parkTask','attachmentError','openLinkedTask','previewModeChange']],
   [KnowledgeAnchorComponent,['taskId','isMobile','editable','manageable','compact','previewMode'],[]],
  ];
  for(const[type,inputs,outputs]of bindings){const def=(type as {ɵcmp:{inputs:Record<string,unknown>;outputs:Record<string,string>}}).ɵcmp;def.inputs={...def.inputs};def.outputs={...def.outputs};for(const name of inputs)def.inputs[name]=[name,1,null];for(const name of outputs)def.outputs[name]=name;}
  await TestBed.configureTestingModule({imports:[DemoTaskTreePreviewComponent]}).compileComponents();const view=TestBed.createComponent(DemoTaskTreePreviewComponent);view.componentRef.setInput('state',state);view.detectChanges();await view.whenStable();view.detectChanges();return view;
 }
 it.each(['archive-before','archive-after'])('mounts shared text/Flow archive hierarchy in %s without replay',async state=>{
  vi.spyOn(DemoFlowPreviewComponent.prototype,'ngAfterViewInit').mockImplementation(()=>{});
  const view=await render(state);
  try {
   const raw=view.componentInstance.canonicalTasks();
   expect(raw).toHaveLength(2);
   expect(raw[1].parentId).toBe(raw[0].id);
   const cards=view.debugElement.queryAll(By.directive(TextTaskCardComponent));
   expect(cards.length).toBe(state==='archive-after'?1:2);
   const child=cards.find(card=>card.componentInstance.task().id===raw[1].id)!.componentInstance as TextTaskCardComponent;
   expect(child.task()).toBe(raw[1]);
   expect(child.displayTask()?.parentId).toBe(state==='archive-after'?null:raw[0].id);
   const flow = view.debugElement.query(By.directive(DemoFlowPreviewComponent));
   expect(flow).not.toBeNull();
   const config = flow.injector.get(FlowDiagramConfigService);
   expect(typeof config.buildDiagramData).toBe('function');
   const graph = config.buildDiagramData(raw, { id: view.componentInstance.memory.projectId, name: 'Preview', description: '', tasks: raw, connections: [], createdDate: '2026-12-06' }, '', new Map(), { dockedTaskIds: new Set(), focusedTaskId: null });
   expect(graph.nodeDataArray).toHaveLength(state === 'archive-after' ? 1 : 2);
   expect(graph.linkDataArray).toHaveLength(state === 'archive-after' ? 0 : 1);
   view.componentInstance.selectTask(raw[1]);
   view.componentInstance.selectTask(new Event('select') as unknown as typeof raw[1]);
   expect(view.componentInstance.selectedId()).toBe(raw[1].id);
   const originalParent=raw[1].parentId;
   (view.nativeElement.querySelector('[data-testid="preview-archive-parent"]') as HTMLButtonElement).click();
   view.detectChanges();
   expect(view.componentInstance.hierarchyStages()[0].tasks[0].parentId).toBeNull();
   expect(view.componentInstance.canonicalTasks()[1].parentId).toBe(originalParent);
   (view.nativeElement.querySelector('[data-testid="preview-restore-parent"]') as HTMLButtonElement).click();
   view.detectChanges();expect(view.componentInstance.hierarchyStages()).toHaveLength(2);
  } finally {view.destroy();vi.restoreAllMocks();}
 });
 it.each(['expanded','collapsed','mobile'])('renders actual stage component in %s state',async state=>{const view=await render(state);try{expect(view.debugElement.query(By.directive(TextStageCardComponent))).not.toBeNull();expect(view.nativeElement.querySelector('header button').getAttribute('aria-expanded')).toBe(state==='collapsed'?'false':'true');}finally{view.destroy();}});
 it('mounts the mobile stage with an accessible title and a separate drag target',async()=>{
   const view=await render('mobile');
   try {
     const root=view.nativeElement as HTMLElement;
     const stack=root.querySelector('[data-stage-task-list]')!;
     expect(stack.querySelector('button[data-testid="task-title-label"]')).not.toBeNull();
     expect(stack.querySelector('.task-overview [data-drag-handle]')).not.toBeNull();
     expect(stack.classList.contains('custom-scrollbar')).toBe(false);
   } finally {view.destroy();}
 });
 it('real stage expand button changes local expansion',async()=>{const view=await render('collapsed');try{view.nativeElement.querySelector('header button').click();view.detectChanges();expect(view.componentInstance.expanded()).toBe(true);}finally{view.destroy();}});
 it('real connection selection shows the selected local task',async()=>{const view=await render('connections');try{const connection=view.debugElement.query(By.directive(TextTaskConnectionsComponent)).componentInstance as TextTaskConnectionsComponent;connection.onOpenTask(view.componentInstance.memory.additionalTasks()[0],new Event('click'));view.detectChanges();expect(view.nativeElement.textContent).toContain('已定位：新建的子任务');}finally{view.destroy();}});
 it('mounts both independent associations with the same target and opens the target from either', async () => {
   const view = await render('connections');
   try {
     const root = view.nativeElement as HTMLElement;
     const cards = Array.from(root.querySelectorAll<HTMLButtonElement>('.text-task-connection-card'));
     expect(cards).toHaveLength(2);
     expect(cards[0].textContent).toContain('接下来要做的任务');
     expect(cards[1].textContent).toContain('验收时一并核对');
     for (const card of cards) {
       view.componentInstance.selectedTitle.set('');
       card.click();
       view.detectChanges();
       expect(root.querySelector('[role="status"]')?.textContent).toContain('已定位：新建的子任务');
     }
   } finally {
     view.destroy();
   }
 });
 it.each([
   ['connections-located', '已定位：新建的子任务'],
   ['connections', '点击关联可定位虚拟任务'],
 ])('mounts %s directly with the matching local result', async (state, status) => {
   const view = await render(state);
   try {
     expect(view.nativeElement.querySelector('[role="status"]').textContent).toContain(status);
   } finally {
     view.destroy();
   }
 });
 it.each(['connections-incoming','connections-both','connections-collapsed'])('renders actual connection branch %s',async state=>{const view=await render(state);try{const panel=view.debugElement.query(By.directive(TextTaskConnectionsComponent)).componentInstance as TextTaskConnectionsComponent;expect(panel.connections?.incoming.length).toBe(state==='connections-collapsed'?0:1);if(state==='connections-collapsed')expect(panel.isCollapsed()).toBe(true);}finally{view.destroy();}});
 it.each(['expanded','collapsed','mobile'])('mounts a unified count and solid disclosure in %s',async state=>{const view=await render(state);try{expect(view.nativeElement.querySelector('.stage-task-count')).not.toBeNull();expect(view.nativeElement.querySelector('.text-pane-disclosure svg')?.getAttribute('fill')).toBe('currentColor');}finally{view.destroy();}});

});
