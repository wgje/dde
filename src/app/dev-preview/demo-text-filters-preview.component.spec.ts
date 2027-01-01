import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoTextFiltersPreviewComponent } from './demo-text-filters-preview.component';
import { TextViewHeaderComponent } from '../features/text/components/text-view-header.component';
import { TextStageCardComponent } from '../features/text/components/text-stage-card.component';
import { TextTaskCardComponent } from '../features/text/components/text-task-card.component';
import { TextTaskEditorComponent } from '../features/text/components/text-task-editor.component';
import { KnowledgeAnchorComponent } from '../shared/components/knowledge-anchor/knowledge-anchor.component';
import { TextStagesComponent } from '../features/text/components/text-stages.component';

async function render(state: string) {
  TestBed.resetTestingModule();
  const bindings: Array<[unknown, string[], string[]]> = [
    [TextViewHeaderComponent, ['isMobile', 'isOpen', 'roots', 'selected', 'label'], ['menuToggle', 'columnCollapse', 'openChange', 'scopeChange']],
    [TextStageCardComponent, ['stage', 'isMobile', 'isExpanded', 'selectedTaskId', 'draggingTaskId', 'isDragOver', 'dropTargetInfo', 'userId', 'projectId'], ['toggleExpand', 'taskSelect', 'addSibling', 'addChild', 'deleteTask', 'parkTask', 'attachmentError', 'openLinkedTask', 'taskDragStart', 'taskDragEnd', 'taskDragOver', 'taskTouchStart', 'taskTouchMove', 'taskTouchEnd', 'taskTouchCancel', 'stageDragOver', 'stageDragLeave', 'stageDrop']],
    [TextTaskCardComponent, ['task', 'displayTask', 'isSelected', 'isMobile', 'isDragging', 'userId', 'projectId', 'connections', 'stageNumber'], ['select', 'addSibling', 'addChild', 'deleteTask', 'parkTask', 'attachmentError', 'openLinkedTask', 'dragStart', 'dragEnd', 'dragOver', 'touchStart', 'touchMove', 'touchEnd', 'touchCancel']],
    [TextTaskEditorComponent, ['task', 'isMobile', 'userId', 'projectId', 'connections', 'initialPreview'], ['addSibling', 'addChild', 'deleteTask', 'parkTask', 'attachmentError', 'openLinkedTask', 'previewModeChange']],
    [KnowledgeAnchorComponent, ['taskId', 'isMobile', 'editable', 'manageable', 'compact', 'previewMode'], []],
  ];
  for (const [type, inputs, outputs] of bindings) {
    const def = (type as { ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> } }).ɵcmp;
    def.inputs = { ...def.inputs };
    def.outputs = { ...def.outputs };
    for (const name of inputs) def.inputs[name] = [name, 1, null];
    for (const name of outputs) def.outputs[name] = name;
  }
  await TestBed.configureTestingModule({ imports: [DemoTextFiltersPreviewComponent] }).compileComponents();
  const view = TestBed.createComponent(DemoTextFiltersPreviewComponent);
  view.componentRef.setInput('state', state);
  view.detectChanges();
  await view.whenStable();
  view.detectChanges();
  return view;
}

afterEach(() => TestBed.resetTestingModule());

describe('isolated real text-filter previews', () => {
  it('mounts the real searchable header immediately with many in-memory branches', async () => {
    const view = await render('top');
    const header = view.debugElement.query(By.directive(TextViewHeaderComponent));
    expect(header).not.toBeNull();
    expect(header.componentInstance.roots()).toHaveLength(48);
    expect(view.nativeElement.querySelector('input[role="combobox"]')).not.toBeNull();
    view.destroy();
  });

  it.each(['top-search', 'top-empty', 'top-mobile'])('mounts the ready header state %s', async state => {
    const view = await render(state);
    expect(view.debugElement.query(By.directive(TextViewHeaderComponent))).not.toBeNull();
    if (state === 'top-search') {
      expect(view.nativeElement.querySelector('.scope-results').textContent).toContain('性能优化');
      expect(view.nativeElement.querySelectorAll('.scope-results [role="option"]')).toHaveLength(1);
    }
    if (state === 'top-empty') expect(view.nativeElement.textContent).toContain('没有匹配');
    if (state === 'top-mobile') expect(view.componentInstance.header?.isMobile()).toBe(true);
    view.destroy();
  });

  it('mounts the actual stage control already expanded and applies a user selection', async () => {
    const view = await render('stage');
    const stages = view.debugElement.query(By.directive(TextStagesComponent));
    expect(stages).not.toBeNull();
    const options = view.nativeElement.querySelectorAll('.inline-stage-options button') as NodeListOf<HTMLButtonElement>;
    expect(options).toHaveLength(3);
    options[2].click();
    view.detectChanges();
    expect(view.componentInstance.memory.stageFilter()).toBe(2);
    expect(stages.componentInstance.visibleStages().map((stage: { stageNumber: number }) => stage.stageNumber)).toEqual([2]);
    expect(view.nativeElement.querySelector('.inline-stage-options')).toBeNull();
    view.destroy();
  });

  it('mounts the actual branch control already expanded and keeps its subtree semantics', async () => {
    const view = await render('root');
    expect(view.debugElement.query(By.directive(TextStagesComponent))).not.toBeNull();
    const options = view.nativeElement.querySelectorAll('.inline-root-options button') as NodeListOf<HTMLButtonElement>;
    options[1].click();
    view.detectChanges();
    expect(view.componentInstance.memory.rootFilter()).toBe(view.componentInstance.memory.roots[0].id);
    const tasks = view.componentInstance.stages!.visibleStages().flatMap(stage => stage.tasks);
    expect(tasks.map(task => task.id)).toEqual([view.componentInstance.memory.roots[0].id, view.componentInstance.memory.child.id]);
    view.destroy();
  });

  it.each(['top-selected', 'stage-selected', 'root-selected'])('loads a result URL without invoking an action: %s', async state => {
    const view = await render(state);
    const change = vi.fn();
    view.componentInstance.header!.scopeChange.subscribe(change);
    expect(change).not.toHaveBeenCalled();
    expect(view.componentInstance.open()).toBe(false);
    if (state === 'top-selected') expect(view.componentInstance.selected()).toBe(view.componentInstance.memory.roots[28].id);
    if (state === 'stage-selected') expect(view.componentInstance.memory.stageFilter()).toBe(2);
    if (state === 'root-selected') expect(view.componentInstance.memory.rootFilter()).toBe(view.componentInstance.memory.roots[0].id);
    view.destroy();
  });

  it('restores a fresh fixture on a new direct-link visit', async () => {
    const first = await render('top');
    const firstId = first.componentInstance.memory.roots[0].id;
    first.componentInstance.selected.set(firstId);
    first.destroy();
    const fresh = await render('top');
    expect(fresh.componentInstance.selected()).toBe('all');
    expect(fresh.componentInstance.memory.roots[0].id).not.toBe(firstId);
    expect(fresh.componentInstance.header?.query()).toBe('');
    fresh.destroy();
  });

  it.each(['mobile', 'mobile-scope', 'mobile-selected', 'mobile-stage', 'mobile-stage-selected', 'mobile-root', 'mobile-root-selected'])(
    'mounts both real mobile controls in the ready phone state %s', async state => {
      const view = await render(state);
      expect(view.debugElement.query(By.directive(TextViewHeaderComponent))).not.toBeNull();
      expect(view.debugElement.query(By.directive(TextStagesComponent))).not.toBeNull();
      expect(view.componentInstance.header?.isMobile()).toBe(true);
      expect(view.componentInstance.stages?.isMobile).toBe(true);
      expect(view.nativeElement.querySelector('app-text-stages').classList.contains('text-stages-mobile')).toBe(true);
      expect(view.componentInstance.open()).toBe(state === 'mobile-scope');
      expect(view.componentInstance.stages?.isStageFilterOpen()).toBe(state === 'mobile-stage');
      expect(view.componentInstance.stages?.isRootFilterOpen()).toBe(state === 'mobile-root');
      if (state === 'mobile-stage-selected') expect(view.componentInstance.memory.stageFilter()).toBe(2);
      if (state === 'mobile-root-selected') expect(view.componentInstance.memory.rootFilter()).toBe(view.componentInstance.memory.roots[0].id);
      view.destroy();
    },
  );

  it('uses mobile scope search to change the visible branch, then returns to all tasks', async () => {
    const view = await render('mobile-scope');
    const input = view.nativeElement.querySelector('input[role="combobox"]') as HTMLInputElement;
    input.value = '29';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    view.detectChanges();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    view.detectChanges();
    const selectedRoot = view.componentInstance.memory.roots[28];
    expect(view.componentInstance.selected()).toBe(selectedRoot.id);
    expect(view.componentInstance.stages!.visibleStages().flatMap(stage => stage.tasks).map(task => task.id)).toEqual([selectedRoot.id]);
    (view.nativeElement.querySelector('.scope-trigger') as HTMLButtonElement).click();
    view.detectChanges();
    (view.nativeElement.querySelector('.all-tasks') as HTMLButtonElement).click();
    view.detectChanges();
    expect(view.componentInstance.selected()).toBe('all');
    expect(view.componentInstance.stages!.visibleStages().flatMap(stage => stage.tasks)).toHaveLength(3);
    view.destroy();
  });

  it.each(['stage', 'mobile-scope'])('mounts filled filter icons in %s and keeps selection operational', async state => {
    const view = await render(state);
    try {
      const trigger = view.nativeElement.querySelector('button[aria-label="阶段筛选"]') as HTMLButtonElement;
      expect(trigger.querySelector('svg')?.getAttribute('fill')).toBe('currentColor');
      if(trigger.getAttribute('aria-expanded') !== 'true') trigger.click(); view.detectChanges();
      expect(view.nativeElement.querySelector('.inline-stage-options')).not.toBeNull();
    } finally { view.destroy(); }
  });

  it('mounts flat stage sections without replacing their disclosure events', async () => {
    const view = await render('mobile-scope');
    try {
      expect(view.nativeElement.querySelector('.text-stage-card.text-pane-flat')).not.toBeNull();
      expect(view.nativeElement.querySelector('button[aria-label="阶段筛选"]')).not.toBeNull();
    } finally { view.destroy(); }
  });

  it('keeps search open while composing or holding the confirmation key', async () => {
    const view = await render('top-search');
    try {
      const search = view.nativeElement.querySelector('input[role="combobox"]') as HTMLInputElement;
      expect(search.classList.contains('nf-search-field')).toBe(true);
      for (const init of [{ key: 'Escape', isComposing: true }, { key: 'Enter', repeat: true }, { key: 'Escape', keyCode: 229 }]) {
        const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        search.dispatchEvent(event);
        view.detectChanges();
        expect(view.nativeElement.querySelector('input[role="combobox"]') === search).toBe(true);
      }
    } finally { view.destroy(); }
  });

  it('returns focus to the real range trigger after closing the search panel', async () => {
    const view = await render('top');
    try {
      const input = view.nativeElement.querySelector('input[role="combobox"]') as HTMLInputElement;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      view.detectChanges(); await Promise.resolve(); await view.whenStable(); view.detectChanges();
      expect(view.nativeElement.querySelector('.scope-panel')).toBeNull();
      expect(document.activeElement).toBe(view.nativeElement.querySelector('.scope-trigger'));
    } finally { view.destroy(); }
  });

});
