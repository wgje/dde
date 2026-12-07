import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoTextLayoutPreviewComponent } from './demo-text-layout-preview.component';
import { TextViewHeaderComponent } from '../features/text/components/text-view-header.component';
import { TextStagesComponent } from '../features/text/components/text-stages.component';
import { TextStageCardComponent } from '../features/text/components/text-stage-card.component';
import { TextTaskCardComponent } from '../features/text/components/text-task-card.component';
import { TextTaskEditorComponent } from '../features/text/components/text-task-editor.component';
import { TextUnassignedComponent } from '../features/text/components/text-unassigned.component';
import { TextUnfinishedComponent } from '../features/text/components/text-unfinished.component';
import { KnowledgeAnchorComponent } from '../shared/components/knowledge-anchor/knowledge-anchor.component';

async function render(state: string) {
  const bindings: Array<[unknown, string[], string[]]> = [
    [TextViewHeaderComponent, ['isMobile', 'isOpen', 'roots', 'selected', 'label'], ['menuToggle', 'columnCollapse', 'openChange', 'scopeChange']],
    [TextStageCardComponent, ['stage', 'isMobile', 'isExpanded', 'selectedTaskId', 'draggingTaskId', 'isDragOver', 'dropTargetInfo', 'userId', 'projectId'], ['toggleExpand', 'taskSelect', 'addSibling', 'addChild', 'deleteTask', 'parkTask', 'attachmentError', 'openLinkedTask', 'taskDragStart', 'taskDragEnd', 'taskDragOver', 'taskTouchStart', 'taskTouchMove', 'taskTouchEnd', 'taskTouchCancel', 'stageDragOver', 'stageDragLeave', 'stageDrop']],
    [TextTaskCardComponent, ['task', 'displayTask', 'isSelected', 'isMobile', 'isDragging', 'userId', 'projectId', 'connections', 'stageNumber'], ['select', 'addSibling', 'addChild', 'deleteTask', 'parkTask', 'attachmentError', 'openLinkedTask', 'dragStart', 'dragEnd', 'dragOver', 'touchStart', 'touchMove', 'touchEnd', 'touchCancel']],
    [TextTaskEditorComponent, ['task', 'isMobile', 'userId', 'projectId', 'connections', 'initialPreview'], ['addSibling', 'addChild', 'deleteTask', 'parkTask', 'attachmentError', 'openLinkedTask', 'previewModeChange']],
    [TextUnassignedComponent, ['isMobile', 'draggingTaskId'], ['taskClick', 'createUnassigned', 'dragStart', 'dragEnd', 'touchStart', 'touchMove', 'touchEnd', 'touchCancel', 'openLinkedTask']],
    [TextUnfinishedComponent, ['isMobile'], ['jumpToTask']],
    [KnowledgeAnchorComponent, ['taskId', 'isMobile', 'editable', 'manageable', 'compact', 'previewMode'], []],
  ];
  for (const [type, inputs, outputs] of bindings) {
    const definition = (type as { ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> } }).ɵcmp;
    definition.inputs = { ...definition.inputs };
    definition.outputs = { ...definition.outputs };
    for (const name of inputs) definition.inputs[name] = [name, 1, null];
    for (const name of outputs) definition.outputs[name] = name;
  }
  await TestBed.configureTestingModule({ imports: [DemoTextLayoutPreviewComponent] }).compileComponents();
  const view = TestBed.createComponent(DemoTextLayoutPreviewComponent);
  view.componentRef.setInput('state', state);
  view.detectChanges();
  await view.whenStable();
  view.detectChanges();
  return view;
}

afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); });

describe('real responsive text-area preview', () => {
  it('preserves open stage and canonical editor bindings when task data changes', async () => {
    const view = await render('default');
    try {
      const stages = view.debugElement.query(By.directive(TextStagesComponent)).componentInstance as TextStagesComponent;
      stages.collapsedStages.set(new Set());
      const task = view.componentInstance.memory.source.task();
      view.componentInstance.memory.source.patch(task.id, { title: 'Updated while open' });
      view.detectChanges(); await view.whenStable(); view.detectChanges();
      expect(stages.isStageExpanded(1)).toBe(true);
      const card = view.debugElement.queryAll(By.directive(TextTaskCardComponent)).find(node => node.componentInstance.task().id === task.id);
      expect(card?.componentInstance.task()).toBe(view.componentInstance.memory.source.getTask(task.id));
    } finally { view.destroy(); }
  });
  it('mounts the stage-open result without performing a task action', async () => {
    const view = await render('mobile-stage-open');
    try {
      const buttons = Array.from((view.nativeElement as HTMLElement).querySelectorAll('.stage-disclosure'));
      expect(buttons.map(button => button.getAttribute('aria-expanded'))).toEqual(['true', 'false', 'false', 'false']);
      expect(view.componentInstance.memory.allTasks()).toHaveLength(9);
    } finally { view.destroy(); }
  });
  it('mounts matching collapsed headers and leaves the first stage ready to open', async () => {
    const view = await render('mobile-collapsed');
    try {
      const host = view.nativeElement as HTMLElement;
      const headers = Array.from(host.querySelectorAll('.text-list-heading'));
      expect(headers).toHaveLength(2);
      for (const header of headers) expect(header.getAttribute('aria-expanded')).toBe('false');
      expect(host.querySelector('app-text-stage-card .stage-disclosure')?.getAttribute('aria-expanded')).toBe('false');
    } finally { view.destroy(); }
  });

  it.each(['default', 'mobile', 'mobile-collapsed', 'mobile-stage-open', 'tablet', 'editing', 'mobile-editing', 'more-open', 'filter-selected'])('initially mounts real text components for %s', async state => {
    const view = await render(state);
    try {
      for (const component of [TextViewHeaderComponent, TextUnfinishedComponent, TextUnassignedComponent, TextStagesComponent]) {
        expect(view.debugElement.query(By.directive(component))).not.toBeNull();
      }
      const expectedStages = state === 'filter-selected' ? 1 : 4;
      expect(view.debugElement.queryAll(By.directive(TextStageCardComponent))).toHaveLength(expectedStages);
      if (['editing', 'mobile-editing', 'more-open'].includes(state)) {
        expect(view.nativeElement.querySelector('[data-testid="task-content-editor"]')).not.toBeNull();
      }
    } finally { view.destroy(); }
  });

  it('opens the compact mobile editor without invoking a business action or durable write', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = await render('mobile-editing');
    try {
      const header = view.debugElement.query(By.directive(TextViewHeaderComponent)).componentInstance as TextViewHeaderComponent;
      const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
      expect(view.componentInstance.isMobile).toBe(true);
      expect(header.isMobile()).toBe(true);
      expect(editor.isMobile()).toBe(true);
      expect(view.nativeElement.querySelector('[data-testid="task-content-editor"]')).not.toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="task-more-actions-trigger"]').getAttribute('aria-expanded')).toBe('false');
      expect(view.nativeElement.querySelector('[data-testid="park-task-btn"]')).not.toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="delete-task-btn"]')).not.toBeNull();
      expect(view.componentInstance.memory.allTasks()).toHaveLength(9);
      expect(view.componentInstance.memory.source.dockedTaskIds().size).toBe(0);
      expect(view.componentInstance.pendingDelete()).toBeNull();
      expect(write).not.toHaveBeenCalled();
    } finally { view.destroy(); }
  });

  it('loads mobile More expanded without a business action or durable write', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = await render('more-open');
    try {
      expect(view.componentInstance.isMobile).toBe(true);
      const button = view.nativeElement.querySelector('[data-testid="task-more-actions-trigger"]') as HTMLButtonElement;
      expect(button.getAttribute('aria-expanded')).toBe('true');
      expect(button.classList.contains('py-0.5')).toBe(true);
      expect(view.nativeElement.querySelector('[data-testid="task-secondary-actions"]').classList.contains('is-open')).toBe(true);
      expect(view.componentInstance.memory.allTasks()).toHaveLength(9);
      expect(view.componentInstance.memory.source.dockedTaskIds().size).toBe(0);
      expect(view.componentInstance.pendingDelete()).toBeNull();
      expect(write).not.toHaveBeenCalled();
    } finally { view.destroy(); }
  });

  it('initializes delete-pending without dispatching a delete or durable write', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = await render('delete-pending');
    try {
      const confirm = view.nativeElement.querySelector('[data-testid="confirm-delete-btn"]') as HTMLButtonElement;
      const cancel = view.nativeElement.querySelector('[data-testid="cancel-delete-btn"]') as HTMLButtonElement;
      expect(view.componentInstance.pendingDelete()).not.toBeNull();
      expect(view.componentInstance.deletePending()).toBe(true);
      expect(confirm.disabled).toBe(true);
      expect(cancel.disabled).toBe(true);
      expect(confirm.textContent).toContain('删除中');
      expect(view.componentInstance.memory.allTasks()).toHaveLength(9);
      expect(write).not.toHaveBeenCalled();
    } finally { view.destroy(); }
  });
  it('filters real stages without changing the full in-memory task set', async () => {
    const view = await render('default');
    try {
      const stages = view.debugElement.query(By.directive(TextStagesComponent)).componentInstance as TextStagesComponent;
      stages.setStageFilter(2);
      view.detectChanges();
      expect(view.debugElement.queryAll(By.directive(TextStageCardComponent))).toHaveLength(1);
      expect(view.componentInstance.memory.allTasks()).toHaveLength(9);
      stages.setStageFilter('all');
      view.detectChanges();
      expect(view.debugElement.queryAll(By.directive(TextStageCardComponent))).toHaveLength(4);
    } finally { view.destroy(); }
  });

  it.each(['editing', 'mobile-editing'])('lets the real editor add a same-stage task locally and resets on a fresh visit: %s', async state => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const first = await render(state);
    const originalId = first.componentInstance.memory.source.task().id;
    try {
      const editor = first.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
      editor.addSibling.emit();
      first.detectChanges();
      expect(first.componentInstance.memory.allTasks()).toHaveLength(10);
      expect(first.nativeElement.textContent).toContain('新建的同级任务');
      expect(write).not.toHaveBeenCalled();
    } finally { first.destroy(); TestBed.resetTestingModule(); }
    const second = await render(state);
    try {
      expect(second.componentInstance.memory.allTasks()).toHaveLength(9);
      expect(second.componentInstance.memory.source.task().id).not.toBe(originalId);
      expect(second.nativeElement.textContent).not.toContain('新建的同级任务');
    } finally { second.destroy(); }
  });
  it('keeps the newest stage choice after a root-filter change in the real preview', async () => {
    const view=await render('default');
    try {
      const component=view.debugElement.query(By.directive(TextStagesComponent)).componentInstance as TextStagesComponent;
      const memory=view.componentInstance.memory;
      const root=memory.source.task();
      const child=memory.allTasks().find(task=>task.stage===2)!;
      memory.source.additionalTasks.update(tasks=>tasks.map(task=>task.id===child.id?{...task,parentId:root.id}:task));
      view.detectChanges();
      const before=memory.allTasks().map(task=>({...task}));
      component.setStageFilter(3);component.setRootFilter(root.id);component.setStageFilter(2);
      await view.whenStable();view.detectChanges();
      expect(memory.stageFilter()).toBe(2);
      const rendered=view.debugElement.queryAll(By.directive(TextStageCardComponent));
      expect(rendered).toHaveLength(1);
      expect((rendered[0].componentInstance as TextStageCardComponent).stage().stageNumber).toBe(2);
      expect(memory.allTasks()).toEqual(before);
    } finally {view.destroy();}
  });

});
