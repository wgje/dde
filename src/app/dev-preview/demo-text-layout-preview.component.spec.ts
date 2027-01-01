import { readFileSync } from 'node:fs';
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
  it('focuses the new title on the first tap and isolates the direct editor preview', async () => {
    const view = await render('mobile-collapsed');
    const count = view.componentInstance.memory.allTasks().length;
    const scroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      view.nativeElement.querySelector('[data-testid="add-task-btn"]').click();
      await view.whenStable();
      view.detectChanges();
      await vi.waitFor(() => expect(document.activeElement?.getAttribute('data-testid')).toBe('task-title-input'));
      expect(view.componentInstance.memory.allTasks()).toHaveLength(count + 1);
    } finally {
      view.destroy();
      HTMLElement.prototype.scrollIntoView = scroll;
    }
    TestBed.resetTestingModule();
    const result = await render('mobile-unassigned-ready');
    expect(result.nativeElement.querySelector('[data-testid="task-title-input"]')).toBeTruthy();
    expect(result.componentInstance.memory.allTasks()).toHaveLength(count);
    result.destroy();
  });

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

  it.each(['default', 'mobile', 'mobile-collapsed', 'mobile-stage-open', 'mobile-reading', 'tablet', 'reading', 'editing', 'mobile-editing', 'more-open', 'long-editing', 'filter-selected'])('initially mounts real text components for %s', async state => {
    const view = await render(state);
    try {
      for (const component of [TextViewHeaderComponent, TextUnfinishedComponent, TextUnassignedComponent, TextStagesComponent]) {
        expect(view.debugElement.query(By.directive(component))).not.toBeNull();
      }
      const expectedStages = state === 'filter-selected' ? 1 : 4;
      expect(view.debugElement.queryAll(By.directive(TextStageCardComponent))).toHaveLength(expectedStages);
      if (['editing', 'mobile-editing', 'more-open', 'long-editing'].includes(state)) {
        expect(view.nativeElement.querySelector('[data-testid="task-content-editor"]')).not.toBeNull();
      } else if (['reading', 'mobile-reading'].includes(state)) {
        expect(view.nativeElement.querySelector('[data-testid="task-title-preview"]')).not.toBeNull();
        expect(view.nativeElement.querySelector('[data-testid="task-content-editor"]')).toBeNull();
      }
    } finally { view.destroy(); }
  });

  it.each(['mobile-task-list-dark', 'mobile-task-reading-dark', 'mobile-task-editing-dark',
    'mobile-task-completed-dark', 'mobile-task-options-dark', 'mobile-task-editing',
    'mobile-task-planned-reading-dark', 'mobile-task-link-input-dark', 'mobile-task-reference-reading-dark',
    'desktop-task-options', 'desktop-task-planned-reading', 'desktop-task-list', 'desktop-task-reading', 'desktop-task-editing'])('mounts task workflow %s without a durable action', async state => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = await render(state);
    try {
      const host = view.nativeElement as HTMLElement;
      const card = host.querySelector('[data-testid="task-card"]')!;
      const editing = !state.includes('-list') && !state.includes('-reading');
      expect(card.querySelector('.text-task-card-meta')).not.toBeNull();
      expect(!!card.querySelector('[data-drag-handle]')).toBe(state.startsWith('mobile'));
      expect(!!card.querySelector('app-text-task-editor')).toBe(!state.includes('-list'));
      expect(!!card.querySelector('[data-testid="task-content-editor"]')).toBe(editing);
      expect(view.componentInstance.memory.source.task().title).toBe('阶段 1: 环境搭建');
      if (editing) {
        const bar = card.querySelector('.text-task-writing-header')!;
        expect(bar.querySelector('[aria-pressed="true"]')?.textContent?.trim()).toBe(state.includes('-completed') ? '已完成' : '进行中');
        expect(bar.querySelector('.text-task-mode-toggle')).toBeNull();
        expect(bar.querySelector('[data-testid="task-preview-grip"]')).not.toBeNull();
        expect(card.querySelector('details')).toBeNull();
        expect(card.querySelectorAll('[data-plan-field]')).toHaveLength(3);
        expect(card.querySelector<HTMLInputElement>('[data-plan-field="expected"]')?.value).toBe(state.includes('-options') ? '25' : '');
        expect(!!card.querySelector('[data-testid="knowledge-anchor-input"]')).toBe(state.includes('-link-input'));
      } else if (state.includes('-reading')) {
        expect(card.querySelectorAll('[data-plan-edit]')).toHaveLength(state.includes('-planned') ? 3 : 0);
        expect(!!card.querySelector('[data-testid="knowledge-anchor-chip"]')).toBe(state.includes('-reference'));
        expect(card.querySelector('[data-testid="knowledge-anchor-input"], details')).toBeNull();
      }
      expect(write).not.toHaveBeenCalled();
    } finally { view.destroy(); }
  });

  it('opens the linked task panel and returns to the same reading card without applying any action', async () => {
    const view = await render('mobile-task-reference-reading-dark');
    try {
      const root = view.nativeElement as HTMLElement;
      const memory = view.componentInstance.memory.source;
      const original = memory.links();
      const chip = root.querySelector<HTMLButtonElement>('app-text-task-editor .knowledge-anchor-chip')!;
      expect(chip.getAttribute('aria-haspopup')).toBe('dialog');
      chip.click();
      view.detectChanges();
      await view.whenStable();
      view.detectChanges();
      const modal = root.querySelector<HTMLDialogElement>('dialog[open]')!;
      expect(modal.querySelector('.anchor-excerpt')?.textContent).toContain('虚拟思源块正文');
      expect(modal.querySelectorAll('.sheet-action')).toHaveLength(4);
      modal.querySelector<HTMLButtonElement>('.anchor-close')!.click();
      view.detectChanges();
      expect(document.activeElement).toBe(chip);
      expect(root.querySelector('[data-testid="task-title-preview"]')).toBeTruthy();
      expect(memory.links()).toBe(original);
    } finally { view.destroy(); }
  });

  it('keeps the inline fields independent of links, parking and the task body', async () => {
    const view = await render('mobile-task-reading-dark');
    try {
      const root = view.nativeElement as HTMLElement;
      const memory = view.componentInstance.memory.source;
      const original = memory.task();
      // Field blur deliberately holds a 10s editing lock. Only wait for the memory update and ngModel.
      const renderChanges = async () => {
        view.detectChanges();
        await Promise.resolve();
        await Promise.resolve();
        view.detectChanges();
      };
      root.querySelector<HTMLButtonElement>('[aria-label="编辑任务"]')!.click();
      await renderChanges();
      const expected = root.querySelector<HTMLInputElement>('[data-plan-field="expected"]')!;
      expected.value = '35';
      expected.dispatchEvent(new Event('input'));
      await renderChanges();
      expect(memory.task()).toMatchObject({ id: original.id, content: original.content, expected_minutes: 35 });
      expect(memory.task().parkingMeta).toEqual(original.parkingMeta);
      root.querySelector<HTMLButtonElement>('[data-testid="task-link-add"]')!.click();
      await renderChanges();
      const link = root.querySelector<HTMLInputElement>('[data-testid="knowledge-anchor-input"]')!;
      expect(link).toBeTruthy();
      link.value = '待关联的链接';
      link.dispatchEvent(new Event('input', { bubbles: true }));
      link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      view.detectChanges();
      expect(root.querySelector('[data-testid="knowledge-anchor-input"]')).toBeNull();
      expect(root.querySelector('[data-plan-field="expected"]')).toBe(expected);
      root.querySelector<HTMLButtonElement>('[data-testid="task-preview-grip"]')!.click();
      view.detectChanges();
      expect(root.querySelectorAll('[data-plan-edit]')).toHaveLength(1);
      expect(root.querySelector('[data-plan-edit="expected"]')?.textContent).toContain('35');
      root.querySelector<HTMLButtonElement>('[data-plan-edit="expected"]')!.click();
      view.detectChanges();
      root.querySelector<HTMLButtonElement>('[data-testid="task-link-add"]')!.click();
      await renderChanges();
      expect(root.querySelector<HTMLInputElement>('[data-testid="knowledge-anchor-input"]')?.value).toBe('待关联的链接');
      expect(memory.links()).toHaveLength(0);
    } finally { view.destroy(); }
  });

  it('keeps returning to reading separate from task completion and resets on a fresh visit', async () => {
    const view = await render('mobile-task-editing-dark');
    const root = view.nativeElement as HTMLElement;
    const previous = view.componentInstance.memory.source.task();
    try {
      root.querySelector<HTMLButtonElement>('[data-task-state="completed"]')!.click();
      await view.whenStable(); view.detectChanges();
      expect(view.componentInstance.memory.source.task()).toMatchObject({ id: previous.id, content: previous.content, status: 'completed' });
      expect(root.querySelector('[data-task-state="completed"]')?.getAttribute('aria-pressed')).toBe('true');
      root.querySelector<HTMLButtonElement>('[data-task-state="active"]')!.click();
      await view.whenStable(); view.detectChanges();
      root.querySelector<HTMLButtonElement>('[data-testid="task-preview-grip"]')!.click();
      view.detectChanges();
      expect(root.querySelector('[data-testid="task-title-preview"]')).not.toBeNull();
      expect(view.componentInstance.memory.source.task().status).toBe('active');
    } finally { view.destroy(); TestBed.resetTestingModule(); }
    const fresh = await render('mobile-task-editing-dark');
    try {
      expect(fresh.componentInstance.memory.source.task().id).not.toBe(previous.id);
      expect(fresh.componentInstance.memory.source.task().status).toBe('active');
    } finally { fresh.destroy(); }
  });

  it('mounts the outlined task labels in the isolated dark mobile editor', async () => {
    const view = await render('mobile-editing-dark');
    try {
      const host = view.nativeElement as HTMLElement;
      const scene = host.querySelector('.text-layout-preview.is-mobile.dark[data-color-mode="dark"]');
      const editor = scene?.querySelector('app-text-task-editor');
      const labels = editor?.querySelectorAll('.text-task-outlined-field > .nf-outlined-field-label');
      expect(Array.from(labels ?? [], label => label.textContent?.trim())).toEqual(['任务名称', '任务内容']);
      expect(editor?.querySelector('[data-testid="task-content-editor"]')).not.toBeNull();
    } finally { view.destroy(); }
  });

  it.each(['reading', 'mobile-reading'])('mounts selected reading state through the real editor without entering edit mode: %s', async state => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = await render(state);
    try {
      const task = view.componentInstance.memory.source.task();
      const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
      expect(view.componentInstance.selectedTaskId()).toBe(task.id);
      expect(view.componentInstance.isMobile).toBe(state === 'mobile-reading');
      expect(editor.isPreview()).toBe(true);
      const card = view.nativeElement.querySelector('app-text-task-editor')?.closest('[data-testid="task-card"]') as HTMLElement | null;
      expect(card?.classList.contains('text-task-card--writing')).toBe(true);
      expect(card?.classList.contains('text-task-card--editing')).toBe(false);
      expect(view.nativeElement.querySelector('[data-testid="task-title-preview"]')).not.toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="task-title-input"]')).toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="task-content-editor"]')).toBeNull();
      expect(view.nativeElement.querySelector('.nf-outlined-field')).toBeNull();
      expect(view.nativeElement.querySelector('.text-task-mode-toggle')?.textContent?.trim()).toBe('编辑');
      expect(write).not.toHaveBeenCalled();
    } finally { view.destroy(); }
  });

  it('preserves title selection when entering editing and updates memory only', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const first = await render('reading');
    const originalTitle = first.componentInstance.memory.source.task().title;
    const originalContent = first.componentInstance.memory.source.task().content;
    try {
      (first.nativeElement.querySelector('[data-testid="task-title-preview"]') as HTMLButtonElement).click();
      first.detectChanges();
      await new Promise(resolve => setTimeout(resolve, 0));
      first.detectChanges();

      const titleInput = first.nativeElement.querySelector('[data-testid="task-title-input"]') as HTMLInputElement;
      const contentEditor = first.nativeElement.querySelector('[data-testid="task-content-editor"]') as HTMLTextAreaElement;
      const editor = first.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
      expect(editor.isPreview()).toBe(false);
      expect(document.activeElement).toBe(titleInput);
      expect(titleInput.selectionStart).toBe(0);
      expect(titleInput.selectionEnd).toBe(titleInput.value.length);
      expect(contentEditor.value).toContain('确认本周优先级');

      const updated = contentEditor.value + '\n- [ ] 验证同一书写区域内的输入';
      contentEditor.value = updated;
      contentEditor.dispatchEvent(new Event('input', { bubbles: true }));
      await first.whenStable();
      first.detectChanges();
      expect(first.componentInstance.memory.source.task().content).toBe(updated);
      expect(write).not.toHaveBeenCalled();
    } finally { first.destroy(); TestBed.resetTestingModule(); }

    const second = await render('reading');
    try {
      expect(second.componentInstance.memory.source.task().title).toBe(originalTitle);
      expect(second.componentInstance.memory.source.task().content).toBe(originalContent);
      expect(write).not.toHaveBeenCalled();
    } finally { second.destroy(); }
  });

  it.each(['editing', 'mobile-editing', 'long-editing'])('uses separate rounded outlined title and body fields with a gesture to return to reading: %s', async state => {
    const view = await render(state);
    try {
      const editorHost = view.nativeElement.querySelector('app-text-task-editor') as HTMLElement;
      const writingSurface = editorHost.querySelector('section.text-task-writing-surface') as HTMLElement | null;
      const titleInput = editorHost.querySelector('[data-testid="task-title-input"]') as HTMLInputElement | null;
      const contentEditor = editorHost.querySelector('[data-testid="task-content-editor"]') as HTMLTextAreaElement | null;
      const titleField = titleInput?.closest('label.nf-outlined-field') as HTMLElement | null;
      const contentField = contentEditor?.closest('label.nf-outlined-field') as HTMLElement | null;
      const modeToggle = editorHost.querySelector('.text-task-mode-toggle') as HTMLButtonElement | null;
      const card = editorHost.closest('[data-testid="task-card"]') as HTMLElement | null;

      expect(card?.classList.contains('text-task-card--writing')).toBe(true);
      expect(card?.classList.contains('text-task-card--editing')).toBe(true);
      expect(writingSurface).not.toBeNull();
      expect(titleField).not.toBeNull();
      expect(contentField).not.toBeNull();
      expect(titleField).not.toBe(contentField);
      expect(titleField?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('任务名称');
      expect(contentField?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('任务内容');
      expect(titleInput?.classList.contains('nf-outlined-field-control')).toBe(true);
      expect(contentEditor?.classList.contains('nf-outlined-field-control')).toBe(true);
      expect(modeToggle).toBeNull();
      expect(editorHost.querySelector('[aria-label="完成任务编辑"]')).toBeNull();
      expect(editorHost.querySelector('[data-testid="task-preview-grip"]')?.getAttribute('aria-keyshortcuts')).toBe('Escape');
      expect(writingSurface?.querySelector('.text-task-preview-toggle, .text-task-writing-title, .text-task-writing-mark')).toBeNull();
      expect(editorHost.querySelector('app-text-task-connections')).toBeNull();
    } finally { view.destroy(); }
  });
  it('loads long-editing with independent inline time fields, quick todo and attention', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = await render('long-editing');
    try {
      const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
      const contentEditor = view.nativeElement.querySelector('[data-testid="task-content-editor"]') as HTMLTextAreaElement;
      const host = view.nativeElement as HTMLElement;
      expect(editor.isPreview()).toBe(false);
      expect(contentEditor.value).toContain('## Pre-release checklist');
      expect(contentEditor.value).toContain('The editor should feel like one continuous writing surface');
      expect(contentEditor.value.split('\n').length).toBeGreaterThan(22);
      expect(host.querySelector('details')).toBeNull();
      expect(host.querySelector('[data-testid="task-link-add"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="knowledge-anchor-input"]')).toBeNull();
      const quickTodoInput = view.nativeElement.querySelector('input[placeholder^="输入待办内容"]') as HTMLInputElement | null;
      expect(quickTodoInput).not.toBeNull();
      expect(quickTodoInput?.closest('details')).toBeNull();
      expect(view.nativeElement.querySelector('[data-testid="task-attention-editor"]')).not.toBeNull();
      const planner = host.querySelector('[data-testid="task-parking-planner"]') as HTMLElement | null;
      const attentionInput = view.nativeElement.querySelector('[data-testid="task-attention-input"]') as HTMLInputElement | null;
      expect(quickTodoInput?.closest('.text-task-quick-todo-row')).not.toBeNull();
      expect(quickTodoInput?.closest('label.nf-outlined-field')).not.toBeNull();
      expect(planner?.querySelector('.text-task-planning-grid')).not.toBeNull();
      expect(planner?.querySelectorAll('label.nf-outlined-field')).toHaveLength(3);
      if (attentionInput) {
        expect(attentionInput.classList.contains('nf-outlined-input')).toBe(true);
        expect(attentionInput.closest('.text-task-attention-row')).not.toBeNull();
      }
      expect(view.componentInstance.memory.allTasks()).toHaveLength(9);
      expect(write).not.toHaveBeenCalled();
    } finally { view.destroy(); }
  });

  it('uses rounded field tokens, scene focus colors, and narrow planner reflow in text editing styles', () => {
    const css = readFileSync('src/app/features/text/components/text-task-editor.component.css', 'utf8');
    expect(css).not.toContain('#0b57d0');
    expect(css).not.toContain('#0842a0');
    expect(css).toContain('border-radius: var(--nf-field-radius, 8px)');
    expect(css).not.toContain('#5265d9');
    expect(css).toContain('--nf-field-focus: #9d633e');
    expect(css).toContain('--nf-field-focus: #c7ab8b');
    expect(css).toContain('var(--nf-field-focus, #9d633e)');
    expect(css).toContain('row-gap: 1.125rem');
    expect(css).toContain('@container (max-width: 24rem)');
    expect(css).toContain('--nf-field-control-height: 2.5rem');
    expect(css).toContain('--nf-field-control-height: 5rem');
    expect(css).toContain('--nf-field-control-height: 2.125rem');
    expect(css).toContain('--nf-field-control-height: 2.625rem');
    expect(css).toContain('--nf-field-control-height: 2.75rem');
    expect(css).toContain('field-sizing: content');
    expect(css).not.toContain('min-height: 9rem');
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
