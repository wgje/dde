import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoTextViewPreviewComponent } from './demo-text-view-preview.component';
import { TextViewComponent } from '../features/text/components/text-view.component';
import { TextStagesComponent } from '../features/text/components/text-stages.component';
import { TextTaskEditorComponent } from '../features/text/components/text-task-editor.component';
import { TextStageCardComponent } from '../features/text/components/text-stage-card.component';
import { TextUnfinishedComponent } from '../features/text/components/text-unfinished.component';
import { TextUnassignedComponent } from '../features/text/components/text-unassigned.component';
import { TextTaskCardComponent } from '../features/text/components/text-task-card.component';
import { KnowledgeAnchorComponent } from '../shared/components/knowledge-anchor/knowledge-anchor.component';
import { DemoTextViewMemory } from './demo-text-view-memory.providers';
import { DemoTaskPreviewMemory } from './demo-task-preview.providers';
import { writeTaskDragPayload } from '../../utils/task-drag-payload';

function dragTransfer(taskId: string, projectId: string): DataTransfer {
  const store = new Map<string, string>();
  const transfer = {
    types: [] as string[],
    setData(mime: string, value: string) { store.set(mime, value); if (!transfer.types.includes(mime)) transfer.types.push(mime); },
    getData(mime: string) { return store.get(mime) ?? ''; },
    clearData() { store.clear(); transfer.types.length = 0; },
    setDragImage() {}, effectAllowed: 'move', dropEffect: 'move',
  };
  writeTaskDragPayload(transfer as unknown as DataTransfer, { v: 1, type: 'task', taskId, projectId, source: 'text' });
  return transfer as unknown as DataTransfer;
}

function dropEvent(taskId: string, projectId: string): DragEvent {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dragTransfer(taskId, projectId) });
  return event as unknown as DragEvent;
}

class RecordingMutationObserver {
  static readonly instances: RecordingMutationObserver[] = [];
  readonly observed: { target: Node; options?: MutationObserverInit }[] = [];
  disconnected = false;
  constructor(private readonly callback: MutationCallback) { RecordingMutationObserver.instances.push(this); }
  observe(target: Node, options?: MutationObserverInit): void { this.observed.push({ target, options }); }
  disconnect(): void { this.disconnected = true; }
  takeRecords(): MutationRecord[] { return []; }
  trigger(): void { this.callback([], this as unknown as MutationObserver); }
}

describe('real TextViewComponent development preview', () => {
  /**
   * Signal-input metadata is not compiled for these components in the JIT test lane (the existing
   * task-tree fixture patches the same ɵcmp tables); without it Angular treats the real
   * TextStageCardComponent inputs as unknown and never binds `stage`.
   */
  function patchSignalInputs(): void {
    const bindings: Array<[unknown, string[], string[]]> = [
      [TextStageCardComponent, ['stage', 'isMobile', 'isExpanded', 'selectedTaskId', 'draggingTaskId', 'isDragOver',
        'dropTargetInfo', 'userId', 'projectId'], ['toggleExpand', 'taskSelect', 'addSibling', 'addChild', 'deleteTask',
        'parkTask', 'attachmentError', 'openLinkedTask', 'taskDragStart', 'taskDragEnd', 'taskDragOver', 'taskTouchStart',
        'taskTouchMove', 'taskTouchEnd', 'taskTouchCancel', 'stageDragOver', 'stageDragLeave', 'stageDrop']],
      [TextTaskCardComponent, ['task', 'displayTask', 'isSelected', 'isMobile', 'isDragging', 'userId', 'projectId',
        'connections', 'stageNumber'], ['select', 'addSibling', 'addChild', 'deleteTask', 'parkTask', 'attachmentError',
        'openLinkedTask', 'dragStart', 'dragEnd', 'dragOver', 'touchStart', 'touchMove', 'touchEnd', 'touchCancel']],
      [TextUnfinishedComponent, ['isMobile'], ['jumpToTask']],
      [TextUnassignedComponent, ['isMobile', 'draggingTaskId'], ['taskClick', 'openLinkedTask', 'createUnassigned', 'dragStart', 'dragEnd', 'touchStart', 'touchMove', 'touchEnd', 'touchCancel']],
      [TextTaskEditorComponent, ['task', 'isMobile', 'userId', 'projectId', 'connections', 'initialPreview'],
        ['addSibling', 'addChild', 'deleteTask', 'parkTask', 'attachmentError', 'openLinkedTask', 'previewModeChange']],
      [KnowledgeAnchorComponent, ['taskId', 'isMobile', 'editable', 'manageable', 'compact', 'previewMode'], []],
    ];
    for (const [type, inputs, outputs] of bindings) {
      const def = (type as { ɵcmp: { inputs: Record<string, unknown>; outputs: Record<string, string> } }).ɵcmp;
      def.inputs = { ...def.inputs };
      def.outputs = { ...def.outputs };
      for (const name of inputs) def.inputs[name] = [name, 1, null];
      for (const name of outputs) def.outputs[name] = name;
    }
  }

  beforeEach(() => {
    // happy-dom ships a MutationObserver without observe() in this lane; the container only needs
    // "attach/disconnect" semantics for the nested-scroll handoff.
    vi.stubGlobal('MutationObserver', RecordingMutationObserver);
    patchSignalInputs();
  });
  afterEach(() => { vi.unstubAllGlobals(); TestBed.resetTestingModule(); });

  async function mount(state = 'archive-before') {
    await TestBed.configureTestingModule({ imports: [DemoTextViewPreviewComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoTextViewPreviewComponent);
    fixture.componentRef.setInput('state', state);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }

  it('mounts task-drag-mobile with distinct drag and reading gestures and no initial mutation', async () => {
    const fixture = await mount('task-drag-mobile');
    try {
      const host = fixture.nativeElement as HTMLElement;
      const preview = fixture.componentInstance;
      expect(host.querySelectorAll('[data-drag-handle]')).toHaveLength(2);
      expect(host.querySelector('app-text-task-editor')).toBeNull();
      expect(preview.memory.calls).toHaveLength(0);
      preview.selectChild();
      fixture.detectChanges();
      host.querySelector<HTMLButtonElement>('[aria-label="编辑任务"]')!.click();
      fixture.detectChanges();
      const editor = host.querySelector<HTMLElement>('[data-task-editing]')!;
      const handle = editor.querySelector<HTMLButtonElement>('[data-drag-handle]')!;
      const grip = editor.querySelector<HTMLButtonElement>('[data-testid="task-preview-grip"]')!;
      expect(handle).toBeTruthy();
      expect(grip).toBeTruthy();
      handle.click();
      fixture.detectChanges();
      expect(editor.hasAttribute('data-task-editing')).toBe(true);
      grip.click();
      fixture.detectChanges();
      expect(host.querySelector('[data-testid="task-title-preview"]')).not.toBeNull();
      expect(preview.memory.calls.filter(call => call.op === 'moveTaskToStage')).toHaveLength(0);
    } finally { fixture.destroy(); }
  });

  it('uses the first blank click to return to reading and the second to collapse the real card', async () => {
    const fixture = await mount();
    try {
      const preview = fixture.componentInstance;
      preview.selectChild();
      fixture.detectChanges();
      const editor = fixture.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
      editor.isPreview.set(false);
      fixture.detectChanges();
      const blank = fixture.nativeElement.querySelector('.text-view-scroll-container') as HTMLElement;
      blank.click();
      fixture.detectChanges();
      expect(editor.isPreview()).toBe(true);
      expect(preview.view()?.selectedTaskId()).toBe(preview.childId());
      blank.click();
      fixture.detectChanges();
      expect(preview.view()?.selectedTaskId()).toBeNull();
    } finally { fixture.destroy(); }
  });

  it('mounts the real TextViewComponent with real stages and canonical (unprojected) tasks', async () => {
    const fixture = await mount('archive-before');
    try {
      expect(fixture.debugElement.query(By.directive(TextViewComponent))).not.toBeNull();
      expect(fixture.debugElement.query(By.directive(TextStagesComponent))).not.toBeNull();
      const memory = fixture.debugElement.injector.get(DemoTextViewMemory);
      const source = fixture.debugElement.injector.get(DemoTaskPreviewMemory);
      expect(memory.stages().map(stage => stage.stageNumber)).toEqual([1, 2]);
      expect(source.getTask(fixture.componentInstance.childId())).toMatchObject({ stage: 2, parentId: fixture.componentInstance.parentId() });
      expect(memory.stages()[0].tasks.map(task => task.displayId)).toEqual(['1']);
      expect(memory.stages()[1].tasks.map(task => task.displayId)).toEqual(['1,a']);
      const realView=fixture.debugElement.query(By.directive(TextViewComponent)).componentInstance as TextViewComponent;
      expect(realView.stagesRef?.isStageExpanded(1)).toBe(true);
      expect(realView.stagesRef?.isStageExpanded(2)).toBe(true);
    } finally { fixture.destroy(); }
  });

  it('archive-after promotes the child to display stage 1 while canonical stage/parent stay put', async () => {
    const fixture = await mount('archive-after');
    try {
      const memory = fixture.debugElement.injector.get(DemoTextViewMemory);
      const source = fixture.debugElement.injector.get(DemoTaskPreviewMemory);
      const stages = memory.stages();
      expect(stages.map(stage => stage.stageNumber)).toEqual([1]);
      expect(stages[0].tasks.map(task => task.id)).toEqual([fixture.componentInstance.childId()]);
      expect(stages[0].tasks[0]).toMatchObject({ stage: 1, parentId: null, displayId: '1' });
      expect(source.getTask(fixture.componentInstance.childId())).toMatchObject({ stage: 2, parentId: fixture.componentInstance.parentId() });
      expect(source.getTask(fixture.componentInstance.parentId())?.status).toBe('archived');
    } finally { fixture.destroy(); }
  });

  it('routes a real mouse stage drop through ops.resolveCanonicalStageDrop into the canonical stage/parent', async () => {
    const fixture = await mount('archive-after');
    try {
      const memory = fixture.debugElement.injector.get(DemoTextViewMemory);
      const source = fixture.debugElement.injector.get(DemoTaskPreviewMemory);
      const view = fixture.debugElement.query(By.directive(TextViewComponent)).componentInstance as TextViewComponent;
      // Drag the (visible) child onto its own display stage 1 group: canonical resolution must
      // keep stage 2 under the archived parent instead of persisting display stage 1 as canonical.
      const resolved = view.ops.resolveCanonicalStageDrop(1, null, fixture.componentInstance.childId());
      expect(resolved).toMatchObject({ stage: 2, parentId: fixture.componentInstance.parentId() });

      const stageCard = fixture.nativeElement.querySelector('[data-stage-number="1"]') as HTMLElement;
      stageCard.dispatchEvent(dropEvent(fixture.componentInstance.childId(), source.projectId));
      await fixture.whenStable();
      fixture.detectChanges();

      const moves = memory.takeCalls('moveTaskToStage');
      expect(moves.length).toBeGreaterThan(0);
      const [taskId, stage, , parentId] = moves.at(-1)! as [string, number, string | null, string | null];
      expect(taskId).toBe(fixture.componentInstance.childId());
      expect(stage).toBe(2);
      expect(parentId).toBe(fixture.componentInstance.parentId());
      expect(source.getTask(fixture.componentInstance.childId())).toMatchObject({ stage: 2, parentId: fixture.componentInstance.parentId() });
    } finally { fixture.destroy(); }
  });

  it('keeps an edited child draft when its parent gets archived underneath it', async () => {
    const fixture = await mount('archive-before');
    try {
      const memory = fixture.debugElement.injector.get(DemoTextViewMemory);
      const source = fixture.debugElement.injector.get(DemoTaskPreviewMemory);
      const preview = fixture.componentInstance;
      preview.selectChild();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const editors = fixture.debugElement.queryAll(By.directive(TextTaskEditorComponent));
      expect(editors.length).toBeGreaterThan(0);
      editors[0].componentInstance.isPreview.set(false);
      fixture.detectChanges();
      const input = fixture.nativeElement.querySelector('input[data-title-input]') as HTMLInputElement;
      expect(input).not.toBeNull();

      // Hold field writes so the editor keeps a persisted (uncommitted) draft, like an async save.
      memory.holdFieldWrites = true;
      input.value = '子任务草稿标题';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      await Promise.resolve();

      // Parent archives while the child editor is live: stage groups regroup 2 -> 1 and the stage
      // component subtree is re-created.
      preview.setParentArchived(true);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(source.getTask(fixture.componentInstance.parentId())?.status).toBe('archived');
      expect(memory.stages().map(stage => stage.stageNumber)).toEqual([1]);

      const draftScope = { userId: source.userId, projectId: source.projectId, taskId: fixture.componentInstance.childId() };
      const stored = source.drafts.get(JSON.stringify(draftScope));
      expect(stored?.title).toBe('子任务草稿标题');

      // Restoring the parent must bring the canonical subtree back without losing the draft.
      preview.setParentArchived(false);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(memory.stages().map(stage => stage.stageNumber)).toEqual([1, 2]);
      expect(source.getTask(fixture.componentInstance.childId())).toMatchObject({ stage: 2, parentId: fixture.componentInstance.parentId() });
      expect(source.drafts.get(JSON.stringify(draftScope))?.title).toBe('子任务草稿标题');
      const restoredEditor=fixture.debugElement.query(By.directive(TextTaskEditorComponent)).componentInstance as TextTaskEditorComponent;
      expect((restoredEditor as unknown as {localTitle:()=>string}).localTitle()).toBe('子任务草稿标题');
    } finally { fixture.destroy(); }
  });
});
