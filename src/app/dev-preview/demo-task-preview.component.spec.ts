import { By } from '@angular/platform-browser';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoTaskPreviewComponent } from './demo-task-preview.component';
import { TextTaskEditorComponent } from '../features/text/components/text-task-editor.component';
import { KnowledgeAnchorComponent } from '../shared/components/knowledge-anchor/knowledge-anchor.component';
import { TextTaskCardComponent } from '../features/text/components/text-task-card.component';
import { DemoTaskPreviewMemory } from './demo-task-preview.providers';
import { TaskOperationAdapterService } from '../../services/task-operation-adapter.service';
import { TEXT_TASK_EDITOR_DRAFT_STORAGE } from '../features/text/components/text-task-editor-draft-storage.token';

describe('DemoTaskPreviewComponent isolated real task cards', () => {
  let fixture: ComponentFixture<DemoTaskPreviewComponent> | undefined;
  afterEach(() => { fixture?.destroy(); fixture = undefined; vi.restoreAllMocks(); TestBed.resetTestingModule(); });
  async function render(state = 'active') {
    // The Vitest JIT transform doesn't extract input()/output() metadata.
    // Register signal bindings here; application AOT extracts the same metadata.
    const bindings: Array<[unknown, string[], string[]]> = [
      [DemoTaskPreviewComponent, ['state'], []],
      [TextTaskCardComponent, ['task', 'displayTask', 'isSelected', 'isMobile', 'isDragging', 'userId', 'projectId', 'connections', 'stageNumber'], ['select','addSibling','addChild','deleteTask','parkTask','attachmentError','openLinkedTask','dragStart','dragEnd','dragOver','touchStart','touchMove','touchEnd','touchCancel']],
      [TextTaskEditorComponent, ['task','isMobile','userId','projectId','connections','initialPreview'], ['addSibling','addChild','deleteTask','parkTask','attachmentError','openLinkedTask','previewModeChange']],
      [KnowledgeAnchorComponent, ['taskId','isMobile','editable','manageable','compact','previewMode'], []],
    ];
    for (const [type, inputs, outputs] of bindings) {
      const def = (type as { ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string,string> } }).ɵcmp;
      def.inputs = { ...def.inputs }; def.outputs = { ...def.outputs };
      for (const name of inputs) def.inputs[name] = [name, 1, null];
      for (const name of outputs) def.outputs[name] = name;
    }
    await TestBed.configureTestingModule({ imports: [DemoTaskPreviewComponent] }).compileComponents();
    fixture = TestBed.createComponent(DemoTaskPreviewComponent);
    fixture.componentRef.setInput('state', state);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }
  it.each(['active', 'completed', 'archived', 'sidecar'])('renders a real task card for %s with client generated IDs', async state => {
    const view = await render(state);
    expect(view.nativeElement.querySelector('app-text-task-card')).not.toBeNull();
    expect(view.componentInstance.memory.task().id).toMatch(/^[a-f0-9-]{36}$/i);
    expect(view.componentInstance.memory.task().status).toBe(state === 'completed' || state === 'archived' ? state : 'active');
    if (state === 'sidecar') expect(view.nativeElement.querySelector('app-text-task-editor')).not.toBeNull();
  });
  it('preserves the card press boundary from the collapsed view to the editor', async () => {
    const view = await render('active');
    const card = view.nativeElement.querySelector('[data-testid="task-card"]') as HTMLElement;
    const title = card.querySelector<HTMLElement>('[data-testid="task-title-label"]')!;
    expect(card.hasAttribute('data-stable-press')).toBe(true);
    expect(card.classList.contains('cursor-pointer')).toBe(true);
    expect(title.classList.contains('cursor-pointer')).toBe(true);

    title.click();
    view.detectChanges();
    expect(card.querySelector('[data-testid="task-title-preview"]')?.hasAttribute('data-stable-press')).toBe(true);
    expect(card.classList.contains('cursor-pointer')).toBe(false);

    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    editor.enterEditMode('content', new MouseEvent('click'));
    view.detectChanges();

    expect(card.hasAttribute('data-stable-press')).toBe(true);
    expect(card.querySelector('[data-testid="task-content-editor"]')).not.toBeNull();
    expect(card.querySelector('button[aria-label="完成任务编辑"]')).toBeNull();
    expect(card.querySelector('[data-testid="task-preview-grip"]')?.hasAttribute('data-stable-press')).toBe(true);
  });
  it('frames the selected real card for reading and adds the editing frame only while editing', async () => {
    const view = await render('active');
    const card = view.nativeElement.querySelector('[data-testid="task-card"]') as HTMLElement;
    expect(card.classList.contains('virtual-list-item')).toBe(true);
    expect(card.classList.contains('text-task-card--writing')).toBe(false);

    card.querySelector<HTMLElement>('[data-testid="task-title-label"]')!.click();
    view.detectChanges();
    expect(card.classList.contains('virtual-list-item')).toBe(false);
    expect(card.classList.contains('text-task-card--writing')).toBe(true);
    expect(card.classList.contains('text-task-card--editing')).toBe(false);

    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    editor.enterEditMode('content', new MouseEvent('click'));
    view.detectChanges();
    expect(card.classList.contains('text-task-card--writing')).toBe(true);
    expect(card.classList.contains('text-task-card--editing')).toBe(true);

    editor.setPreviewMode();
    view.detectChanges();
    expect(card.classList.contains('text-task-card--writing')).toBe(true);
    expect(card.classList.contains('text-task-card--editing')).toBe(false);
  });
  it.each(['sidecar-expanded', 'attention-expanded', 'attention-mobile-preview', 'parking-attention', 'parking-planning'])('mounts the task editor without a combined disclosure in %s', async state => {
    const view = await render(state);
    const host = view.nativeElement as HTMLElement;
    expect(host.querySelector('details[data-testid="task-options"]')).toBeNull();
    expect(host.querySelectorAll('[data-plan-field]')).toHaveLength(state.endsWith('preview') ? 0 : 3);
    expect(host.querySelectorAll('[data-testid="park-task-btn"]')).toHaveLength(1);
  });
  it('keeps title, planner and todo changes only in the component-scoped memory', async () => {
    const read = vi.spyOn(Storage.prototype, 'getItem');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    const view = await render('sidecar');
    const card = view.debugElement.children[0].children.find(child => child.componentInstance instanceof TextTaskCardComponent);
    expect(card).toBeDefined();
    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    expect(editor).toBeDefined();
    editor.onTitleInput('只在预览里修改');
    await view.whenStable();
    view.detectChanges();
    expect(view.componentInstance.memory.task().title).toBe('只在预览里修改');
    await editor.onExpectedMinutesChange('42');
    expect(view.componentInstance.memory.task().expected_minutes).toBe(42);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
  it('has no shared task or draft state across preview instances', async () => {
    const first = await render('active');
    const initialId = first.componentInstance.memory.task().id;
    const memory = first.componentInstance.memory;
    await memory.patch(initialId, { title: '不能串到另一个预览' });
    const second = TestBed.createComponent(DemoTaskPreviewComponent);
    second.detectChanges(); await second.whenStable(); second.detectChanges();
    try {
      expect(second.componentInstance.memory).not.toBe(memory);
      expect(second.componentInstance.memory.task().id).not.toBe(initialId);
      expect(second.componentInstance.memory.task().title).toBe('准备一次清楚的演示');
      const scoped = second.debugElement.injector.get(DemoTaskPreviewMemory);
      const adapter = second.debugElement.injector.get(TaskOperationAdapterService);
      await adapter.updateTaskTitle(scoped.task().id, '第二个预览');
      expect(first.componentInstance.memory.task().title).toBe('不能串到另一个预览');
      const drafts = second.debugElement.injector.get(TEXT_TASK_EDITOR_DRAFT_STORAGE);
      drafts.write({ userId:scoped.userId, projectId:scoped.projectId, taskId:scoped.task().id }, 'title', '草稿');
      expect(memory.drafts.size).toBe(0);
    } finally { second.destroy(); }
  });
  it('completion changes the rendered badge without a root writer', async () => {
    const view = await render();
    view.componentInstance.toggleCompleted(); view.detectChanges();
    expect(view.nativeElement.querySelector('[data-testid="text-task-status-badge"]').textContent).toContain('已完成');
  });
  it('renders the archived badge instead of active', async () => {
    const view = await render('archived');
    expect(view.nativeElement.querySelector('[data-testid="text-task-status-badge"]').textContent).toContain('已归档');
  });
  it('add sibling and child events create visible real task cards with correct relationships', async () => {
    const view = await render('sidecar');
    const card = view.debugElement.query(By.directive(TextTaskCardComponent)).componentInstance as TextTaskCardComponent;
    card.addSibling.emit(); card.addChild.emit(); view.detectChanges();
    const tasks = view.componentInstance.memory.additionalTasks();
    expect(tasks).toHaveLength(2);
    expect(tasks[0].parentId).toBeNull();
    expect(tasks[1].parentId).toBe(view.componentInstance.memory.task().id);
    expect(tasks[1].stage).toBe(2);
    expect(view.nativeElement.querySelectorAll('app-text-task-card')).toHaveLength(3);
    expect(view.nativeElement.textContent).toContain('新建的子任务');
  });
  it('park event writes only the parked projection without entering the Dock', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = await render('sidecar');
    const card = view.debugElement.query(By.directive(TextTaskCardComponent)).componentInstance as TextTaskCardComponent;
    card.parkTask.emit(); view.detectChanges();
    expect(view.componentInstance.memory.task().parkingMeta?.state).toBe('parked');
    expect(view.componentInstance.memory.dockedTaskIds().has(view.componentInstance.memory.task().id)).toBe(false);
    expect(view.nativeElement.querySelector('[data-testid="text-task-parked-badge"]')?.textContent?.trim()).toBe('已停泊');
    expect(view.nativeElement.querySelector('[data-testid="text-task-docked-badge"]')).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });
  it('editing separates attention from parking and keeps 僚机 reserved for the preview summary', async () => {
    const view = await render('parking-attention');
    const host = view.nativeElement as HTMLElement;
    const attention = host.querySelector('[data-testid="task-attention-editor"]') as HTMLElement;
    const planning = host.querySelector('[data-testid="task-parking-planner"]') as HTMLElement;
    expect(attention.textContent).toContain('注意事项');
    expect(attention.textContent).not.toContain('僚机');
    expect((attention.querySelector('[data-testid="task-attention-input"]') as HTMLInputElement).placeholder).toBe('注意事项');
    expect((attention.querySelector('[data-testid="task-attention-remove"]') as HTMLButtonElement).title).toBe('删除注意事项');
    expect(planning.textContent).toContain('停泊规划');
    expect(planning.contains(attention)).toBe(false);

    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    editor.setPreviewMode();
    view.detectChanges();
    const summary = host.querySelector('[data-testid="task-sidecar-summary"]') as HTMLElement | null;
    expect(summary?.textContent).toContain('僚机');
    expect(planning.contains(summary)).toBe(false);
  });
  it('expanded sidecar opens the actual editor directly in edit mode', async () => {
    const view = await render('sidecar-expanded');
    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    expect(editor.isPreview()).toBe(false);
    expect(view.nativeElement.querySelector('[data-testid="task-title-input"]')).not.toBeNull();
    expect(view.nativeElement.querySelector('[data-testid="task-attention-editor"]')?.textContent).toContain('注意事项');
  });
  it('keeps More actions inside the real expanded editor and resets their state for a fresh preview', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = await render('sidecar-expanded');
    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    const trigger = view.nativeElement.querySelector('[data-testid="task-more-actions-trigger"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(view.nativeElement.querySelector('[data-testid="add-child-task-btn"]')).not.toBeNull();
    trigger.click();
    view.detectChanges();
    expect(editor.isMoreActionsOpen()).toBe(true);
    expect(view.nativeElement.querySelector('[data-testid="task-secondary-actions"]').classList.contains('is-open')).toBe(true);
    expect(view.nativeElement.querySelector('[data-testid="task-title-input"]')).not.toBeNull();
    expect(write).not.toHaveBeenCalled();

    const fresh = TestBed.createComponent(DemoTaskPreviewComponent);
    fresh.componentRef.setInput('state', 'sidecar-expanded');
    fresh.detectChanges(); await fresh.whenStable(); fresh.detectChanges();
    try {
      const freshEditor = fresh.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
      expect(freshEditor.isMoreActionsOpen()).toBe(false);
      expect(editor.isMoreActionsOpen()).toBe(true);
    } finally { fresh.destroy(); }
  });

  it('sidecar summary starts with the real collapsed card badge', async () => {
    const view = await render('sidecar-summary');
    expect(view.nativeElement.querySelector('[data-testid="text-task-sidecar-trigger"]')).not.toBeNull();
    expect(view.nativeElement.querySelector('app-text-task-editor')).toBeNull();
  });
  it('keeps the independent sidecar visible when the expanded editor returns to preview', async () => {
    const view = await render('attention-expanded');
    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    const before = structuredClone(view.componentInstance.memory.task());
    editor.setPreviewMode(); view.detectChanges();
    const summary = view.nativeElement.querySelector('[data-testid="task-sidecar-summary"]') as HTMLElement | null;
    const planning = view.nativeElement.querySelector('[data-testid="task-parking-planner"]') as HTMLElement;
    expect(summary).not.toBeNull();
    expect(summary?.textContent).toContain(before.attentionMeta!.items[0].text);
    expect(planning).toBeNull();
    expect(summary?.textContent).not.toMatch(/预计|等待|负荷|停泊/);
    expect(view.componentInstance.memory.task()).toEqual(before);
  });
  it.each(['attention-preview', 'attention-mobile-preview'])('mounts %s with attention and no empty planning row on first render', async state => {
    const view = await render(state);
    expect(view.nativeElement.querySelector('[data-testid="task-sidecar-summary"]')).not.toBeNull();
    expect(view.nativeElement.querySelector('[data-testid="task-parking-planner"]')).toBeNull();
    expect(view.nativeElement.querySelector('[data-testid="park-task-btn"]')).not.toBeNull();
    expect(view.nativeElement.querySelector('[data-testid="task-attention-input"]')).toBeNull();
  });
  it('parking-only does not mount a sidecar and attention-only does not seed planning', async () => {
    const view = await render('parking-only');
    const memory = view.componentInstance.memory;
    expect(memory.task().parkingMeta?.state).toBe('parked');
    expect(view.nativeElement.querySelector('[data-testid="text-task-sidecar-trigger"]')).toBeNull();
    view.componentRef.setInput('state', 'sidecar-summary');
    view.detectChanges(); await view.whenStable(); view.detectChanges();
    expect(memory.task().parkingMeta).toBeUndefined();
    expect(memory.task().expected_minutes).toBeUndefined();
    expect(view.nativeElement.querySelector('[data-testid="text-task-sidecar-trigger"]')).not.toBeNull();
  });
  it.each(['parking-attention', 'parking-attention-mobile'])('separates parking controls from attention and preserves attention when parked in %s', async state => {
    const view = await render(state);
    const host = view.nativeElement as HTMLElement;
    const planning = host.querySelector('[data-testid="task-parking-planner"]')!;
    const attention = host.querySelector('[data-testid="task-attention-editor"]')!;
    expect(planning).not.toBeNull(); expect(attention).not.toBeNull();
    expect(planning.contains(attention)).toBe(false);
    expect(attention.querySelector('input[type="number"]')).toBeNull();
    expect(planning.querySelector('[data-testid="task-attention-input"]')).toBeNull();
    const before = structuredClone(view.componentInstance.memory.task());
    const network = vi.spyOn(globalThis, 'fetch'); const write = vi.spyOn(Storage.prototype, 'setItem');
    host.querySelector<HTMLButtonElement>('[data-testid="task-more-actions-trigger"]')!.click();
    view.detectChanges();
    expect(host.querySelectorAll('[data-testid="park-task-btn"]')).toHaveLength(1);
    host.querySelector<HTMLButtonElement>('[data-testid="park-task-btn"]')!.click();
    await view.whenStable(); view.detectChanges();
    const after = view.componentInstance.memory.task();
    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    await editor.onExpectedMinutesChange('42'); await view.whenStable(); view.detectChanges();
    expect(view.componentInstance.memory.task().attentionMeta).toEqual(before.attentionMeta);
    expect(view.componentInstance.memory.task().parkingMeta).toEqual(after.parkingMeta);
    editor.onAttentionRowInput(0, 'Attention changed independently');
    await view.whenStable(); view.detectChanges();
    expect(view.componentInstance.memory.task().expected_minutes).toBe(42);
    expect(view.componentInstance.memory.task().parkingMeta).toEqual(after.parkingMeta);
    expect(view.componentInstance.memory.task().attentionMeta?.items[0].id).toBe(before.attentionMeta?.items[0].id);
    expect(after.id).toBe(before.id); expect(after.attentionMeta).toEqual(before.attentionMeta);
    expect(after.expected_minutes).toBe(before.expected_minutes);
    expect(after.parkingMeta?.state).toBe('parked');
    expect(host.querySelector('[data-testid="park-task-btn"]')?.textContent).toContain('已停泊');
    expect(network).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
  });
  it.each(['parking-planning', 'parking-parked', 'parking-mobile-parked'])('mounts %s directly and keeps result visits side-effect free', async state => {
    const view = await render(state);
    expect(view.nativeElement.querySelector('app-text-task-editor')).not.toBeNull();
    expect(view.nativeElement.querySelector('[data-testid="task-parking-planner"]')).not.toBeNull();
    expect(view.componentInstance.memory.task().parkingMeta?.state).toBe(state.endsWith('parked') ? 'parked' : undefined);
  });

  it('keeps a failed planner field visible when an independent field updates the real task', async () => {
    const view = await render('parking-planning');
    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    const adapter = view.debugElement.injector.get(TaskOperationAdapterService);
    vi.spyOn(adapter, 'updateTaskExpectedMinutes').mockResolvedValueOnce(false);
    await editor.onExpectedMinutesChange('42'); view.detectChanges();
    expect(view.nativeElement.querySelector('[data-testid="task-planner-save-error"]')).not.toBeNull();
    await editor.onWaitMinutesChange('12'); await view.whenStable(); view.detectChanges();
    expect(view.nativeElement.querySelector('[data-testid="task-planner-save-error"]')).not.toBeNull();
    const storage = view.debugElement.injector.get(TEXT_TASK_EDITOR_DRAFT_STORAGE);
    const memory = view.componentInstance.memory;
    const scope = {userId:memory.userId, projectId:memory.projectId, taskId:memory.task().id};
    expect(storage.read(scope)?.expectedMinutes).toBe('42');
    expect(memory.task().expected_minutes).toBe(25); expect(memory.task().wait_minutes).toBe(12);
    await editor.onExpectedMinutesChange('42'); await view.whenStable(); view.detectChanges();
    expect(view.nativeElement.querySelector('[data-testid="task-planner-save-error"]')).toBeNull();
    expect(memory.task().expected_minutes).toBe(42); expect(storage.read(scope)?.expectedMinutes).toBeUndefined();
  });

  it('requires explicit confirmation before completing a parked task, preserving the contents', async () => {
    const view = await render('parking-mobile-parked');
    const host = view.nativeElement as HTMLElement;
    const original = view.componentInstance.memory.task();
    const adapter = view.debugElement.injector.get(TaskOperationAdapterService);
    const save = vi.spyOn(adapter, 'updateTaskStatus');
    const mark = host.querySelector<HTMLButtonElement>('[data-task-state="completed"]')!;
    mark.click(); view.detectChanges();
    expect(host.querySelector('.task-unpark')?.textContent).toContain('解除停泊');
    expect(save).not.toHaveBeenCalled();
    host.querySelector<HTMLButtonElement>('.task-unpark button')!.click(); view.detectChanges();
    expect(view.componentInstance.memory.task()).toEqual(original);
    mark.click(); view.detectChanges();
    host.querySelector<HTMLButtonElement>('.task-unpark button:last-child')!.click();
    await view.whenStable(); view.detectChanges();
    expect(save).toHaveBeenCalledOnce();
    expect(view.componentInstance.memory.task().parkingMeta).toBeUndefined();
    expect(view.componentInstance.memory.task()).toMatchObject({ id: original.id, content: original.content, status: 'completed' });
  });

  it('shows saved values once and switches to directly editable controls', async () => {
    const view = await render('parking-planning-result');
    const editor = view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    const host = view.nativeElement as HTMLElement;
    editor.setPreviewMode(); view.detectChanges();
    const values = [...host.querySelectorAll('[data-plan-edit]')].map(button => button.textContent?.trim());
    expect(values).toEqual(['预计 42 分', '等待 12 分', '高负荷']);
    host.querySelector<HTMLButtonElement>('[data-plan-edit="wait"]')!.click(); view.detectChanges();
    expect(host.querySelectorAll('[data-plan-edit]')).toHaveLength(0);
    expect(host.querySelector<HTMLInputElement>('[data-plan-field="wait"]')?.value).toBe('12');
  });

  it('opens the planner result without calling the save adapter', async () => {
    const view = await render('parking-planning-result');
    const adapter = view.debugElement.injector.get(TaskOperationAdapterService);
    const save = vi.spyOn(adapter,'updateTaskExpectedMinutes');
    const wait = vi.spyOn(adapter,'updateTaskWaitMinutes');
    expect(view.componentInstance.memory.task().expected_minutes).toBe(42);
    expect(view.componentInstance.memory.task().wait_minutes).toBe(12);
    expect(view.nativeElement.querySelector('[data-testid="task-parking-planner"]')).not.toBeNull();
    await view.whenStable(); view.detectChanges(); expect(save).not.toHaveBeenCalled(); expect(wait).not.toHaveBeenCalled();
  });

  it('keeps a newly added attention row ID stable across rapid input before acknowledgement',async()=>{
    const view=await render('attention-expanded');
    const editor=view.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
    const adapter=view.debugElement.injector.get(TaskOperationAdapterService);
    const pending:Array<(saved:boolean)=>void>=[];
    const save=vi.spyOn(adapter,'updateTaskAttentionItems').mockImplementation(()=>new Promise(resolve=>pending.push(resolve)));
    editor.addAttentionRow();editor.onAttentionRowInput(1,'first');editor.onAttentionRowInput(1,'second');
    const firstRows=save.mock.calls[0][1], secondRows=save.mock.calls[1][1];
    expect(firstRows[1].id).toMatch(/^[a-f0-9-]{36}$/i);expect(secondRows[1].id).toBe(firstRows[1].id);
    expect(firstRows[1].text).toBe('first');expect(secondRows[1].text).toBe('second');
    pending.forEach(resolve=>resolve(true));await view.whenStable();view.detectChanges();
  });

  it('direct attention result is fresh on every visit and does not perform the action',async()=>{
    const view=await render('attention-result');
    const task=view.componentInstance.memory.task();
    expect(view.nativeElement.querySelectorAll('[data-testid="task-attention-input"]')).toHaveLength(2);
    expect(task.attentionMeta?.items[1].id).toMatch(/^[a-f0-9-]{36}$/i);
    expect(task.parkingMeta).toBeUndefined();expect(task.expected_minutes).toBeUndefined();
    const adapter=view.debugElement.injector.get(TaskOperationAdapterService);
    const save=vi.spyOn(adapter,'updateTaskAttentionItems');
    await view.whenStable();view.detectChanges();expect(save).not.toHaveBeenCalled();
    view.componentRef.setInput('state','attention-expanded');view.detectChanges();await view.whenStable();
    view.componentRef.setInput('state','attention-result');view.detectChanges();await view.whenStable();view.detectChanges();
    expect(view.componentInstance.memory.task().id).not.toBe(task.id);
    expect(view.componentInstance.memory.task().attentionMeta?.items[1].id).not.toBe(task.attentionMeta?.items[1].id);
  });
});
