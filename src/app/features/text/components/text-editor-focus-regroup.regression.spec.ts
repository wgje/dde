/**
 * Read-only regression probes for Text editor continuity across archive regroup.
 *
 * These tests exercise the REAL preview harness (DemoTextViewPreviewComponent mounts the production
 * TextView/TextStages/TextStageCard/TextTaskCard/TextTaskEditor chain over memory-only providers).
 * They assert observable user-facing behaviour only: selection, focus ownership, draft retention and
 * absence of premature RPC writes. No private token/interface is asserted.
 */
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoTextViewPreviewComponent } from '../../../dev-preview/demo-text-view-preview.component';
import { DemoTextViewMemory } from '../../../dev-preview/demo-text-view-memory.providers';
import { DemoTaskPreviewMemory } from '../../../dev-preview/demo-task-preview.providers';
import { TextStageCardComponent } from './text-stage-card.component';
import { TextTaskCardComponent } from './text-task-card.component';
import { TextTaskEditorComponent } from './text-task-editor.component';
import { TextUnfinishedComponent } from './text-unfinished.component';
import { TextUnassignedComponent } from './text-unassigned.component';
import { KnowledgeAnchorComponent } from '../../../shared/components/knowledge-anchor/knowledge-anchor.component';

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

/** JIT lane does not compile signal-input metadata; patch the same ɵcmp tables the preview spec uses. */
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

async function mountPreview(): Promise<{
  fixture: Awaited<ReturnType<typeof createFixture>>;
  memory: DemoTextViewMemory;
  source: DemoTaskPreviewMemory;
  childId: string;
}> {
  await TestBed.configureTestingModule({ imports: [DemoTextViewPreviewComponent] }).compileComponents();
  const fixture = await createFixture();
  const memory = fixture.debugElement.injector.get(DemoTextViewMemory);
  const source = fixture.debugElement.injector.get(DemoTaskPreviewMemory);
  return { fixture, memory, source, childId: fixture.componentInstance.childId() };
}

async function createFixture() {
  const fixture = TestBed.createComponent(DemoTextViewPreviewComponent);
  fixture.componentRef.setInput('state', 'archive-before');
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture;
}

function childEditor(fixture: Awaited<ReturnType<typeof createFixture>>, childId: string): HTMLTextAreaElement | null {
  return fixture.nativeElement.querySelector(
    `[data-task-id="${childId}"] [data-testid="task-content-editor"]`,
  ) as HTMLTextAreaElement | null;
}

/** Enter real content edit mode through the production click path. */
/** Select the child through the production selection path, then open content editing by click. */
async function enterContentEdit(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  childId: string,
): Promise<HTMLTextAreaElement> {
  fixture.componentInstance.selectChild();
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const preview = fixture.nativeElement.querySelector(
    `[data-task-id="${childId}"] [data-testid="task-content"]`,
  ) as HTMLElement | null;
  expect(preview, 'selected child content preview must be rendered').not.toBeNull();
  preview!.click();
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const editor = childEditor(fixture, childId);
  expect(editor, 'content editor must render after clicking the preview').not.toBeNull();
  return editor!;
}

describe('text editor continuity across archive regroup (read-only probes)', () => {
  beforeEach(() => {
    vi.stubGlobal('MutationObserver', RecordingMutationObserver);
    patchSignalInputs();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    TestBed.resetTestingModule();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    document.body.innerHTML = '';
  });

  it('P1 keeps same task/field focus, caret range and draft across passive archive regroup', async () => {
    const { fixture, source, childId } = await mountPreview();
    try {
      const editor = await enterContentEdit(fixture, childId);
      editor.focus();
      expect(document.activeElement).toBe(editor);
      editor.value = `${editor.value}\n补充草稿`;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.setSelectionRange(2, 5);
      fixture.detectChanges();
      const expectedValue = editor.value;
      const expectedStart = editor.selectionStart;
      const expectedEnd = editor.selectionEnd;

      // Passive archive: no user pointer on the archive control, no focus change request.
      fixture.componentInstance.setParentArchived(true);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const focused = document.activeElement as HTMLElement | null;
      const next = childEditor(fixture, childId);
      const card = fixture.debugElement.query(By.directive(TextTaskCardComponent))?.componentInstance as
        { editorPreview?: () => boolean } | undefined;
      const draftScope = { userId: source.userId, projectId: source.projectId, taskId: childId };
      expect({
        editingIntentKept: card?.editorPreview?.() === false,
        sameTaskFocus: focused?.closest(`[data-task-id="${childId}"]`) !== null,
        fieldPresent: next !== null,
        draftKept: next?.value === expectedValue,
        storedDraftKept: source.drafts.get(JSON.stringify(draftScope))?.content === expectedValue,
        selectionKept: next?.selectionStart === expectedStart && next?.selectionEnd === expectedEnd,
        focusedTag: focused?.tagName ?? null,
      }).toEqual({
        editingIntentKept: true, sameTaskFocus: true, fieldPresent: true, draftKept: true,
        storedDraftKept: true, selectionKept: true, focusedTag: 'TEXTAREA',
      });
    } finally { fixture.destroy(); }
  });

  it('P2 does not reclaim focus when the user actively clicks the archive control', async () => {
    const { fixture, childId } = await mountPreview();
    try {
      const editor = await enterContentEdit(fixture, childId);
      editor.focus();
      const archiveButton = fixture.nativeElement.querySelector(
        '[data-testid="preview-archive-parent"]',
      ) as HTMLButtonElement;
      archiveButton.click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const focused = document.activeElement as HTMLElement | null;
      expect(
        focused?.closest(`[data-task-id="${childId}"]`) ?? null,
        'an explicit user gesture must not be overwritten by automatic refocus',
      ).toBeNull();
    } finally { fixture.destroy(); }
  });

  it('P3 keeps identity isolation across A-B-A remount without auto-focusing another owner/project', async () => {
    const first = await mountPreview();
    let destroyedFirst = false;
    try {
      await enterContentEdit(first.fixture, first.childId);
      first.fixture.destroy();
      destroyedFirst = true;

      // New component-scoped providers => new owner/project identity (A -> B).
      TestBed.resetTestingModule();
      patchSignalInputs();
      const second = await mountPreview();
      try {
        expect(second.source.userId, 'second mount must be a distinct owner').not.toBe(first.source.userId);
        expect(second.source.projectId, 'second mount must be a distinct project').not.toBe(first.source.projectId);
        const focused = document.activeElement as HTMLElement | null;
        expect(focused?.closest('app-text-task-editor') ?? null,
          'a new identity must not inherit focus from a destroyed session').toBeNull();
      } finally { second.fixture.destroy(); }
    } finally { if (!destroyedFirst) first.fixture.destroy(); }
  });

  it('P4 retains uncommitted composition text without an early content RPC on regroup', async () => {
    const { fixture, memory, source, childId } = await mountPreview();
    try {
      const editor = await enterContentEdit(fixture, childId);
      const patchSpy = vi.spyOn(source, 'patch');
      const composed = `${editor.value}正在拼音`;
      editor.value = composed;
      editor.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      fixture.detectChanges();

      fixture.componentInstance.setParentArchived(true);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const contentWrites = patchSpy.mock.calls.filter(([taskId, fields]) =>
        taskId === childId && typeof fields === 'object' && fields !== null && 'content' in fields,
      );
      const draftScope = { userId: source.userId, projectId: source.projectId, taskId: childId };
      const draft = source.drafts.get(JSON.stringify(draftScope));
      const committedContents = contentWrites.map(([, fields]) => (fields as { content?: string }).content);
      expect({
        committedUnfinishedComposition: committedContents.includes(composed),
        storedContentIsComposition: source.getTask(childId)?.content === composed,
        draftRetained: draft?.content === composed,
      }).toEqual({ committedUnfinishedComposition: false, storedContentIsComposition: false, draftRetained: true });
    } finally { fixture.destroy(); }
  });

  it('P5 does not steal focus back when the user selects another task', async () => {
    const { fixture, memory, childId } = await mountPreview();
    try {
      const editor = await enterContentEdit(fixture, childId);
      editor.focus();
      const parentCard = fixture.nativeElement.querySelector(
        `[data-task-id="${memory.source.task().id}"]`,
      ) as HTMLElement | null;
      expect(parentCard, 'parent task card must be present').not.toBeNull();
      parentCard!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const focused = document.activeElement as HTMLElement | null;
      expect(focused?.closest(`[data-task-id="${childId}"]`) ?? null,
        'user selecting another task must own the focus decision').toBeNull();
    } finally { fixture.destroy(); }
  });
});