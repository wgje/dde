import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextTaskEditorComponent } from './text-task-editor.component';
import { TaskOperationAdapterService } from '../../../../services/task-operation-adapter.service';
import { ChangeTrackerService } from '../../../../services/change-tracker.service';
import { UiStateService } from '../../../../services/ui-state.service';
import { ProjectStateService, TaskConnectionInfo } from '../../../../services/project-state.service';
import { UndoService } from '../../../../services/undo.service';
import type { UndoAppliedReplay } from '../../../../services/undo.service';
import { AttachmentService } from '../../../../services/attachment.service';
import { ToastService } from '../../../../services/toast.service';
import type { Task } from '../../../../models';
import { KnowledgeAnchorComponent } from '../../../shared/components/knowledge-anchor/knowledge-anchor.component';
import { KnowledgeAnchorStubComponent } from '../../../../tests/stubs/knowledge-anchor.stub';
import { createClickEvent, createPathClickEvent, createTask } from './text-task-editor.test-harness';
import { registerTextTaskEditorAttentionSpecs } from './text-task-editor-attention.spec-helpers';
import { registerTextTaskEditorMarkdownLinkSpecs } from './text-task-editor-markdown-link.spec-helpers';
import { registerTextTaskEditorPlannerSpecs } from './text-task-editor-planner.spec-helpers';
import { registerTextTaskEditorPreviewStateSpecs } from './text-task-editor-preview-state.spec-helpers';
import { createTextTaskEditorProjectStateHarness, registerTextTaskEditorProjectOwnershipSpecs } from './text-task-editor-project-ownership.spec-helpers';
import { registerTextTaskEditorSelectionSpecs } from './text-task-editor-selection.spec-helpers';
import { localBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';
import { captureLocalEditorInputEpoch, resetLocalEditorInputEpochForTests } from '../../../../services/local-editor-input-epoch';
import { readTextTaskEditorDraft } from './text-task-editor-draft-storage';

describe('TextTaskEditorComponent', () => {
  let fixture: ComponentFixture<TextTaskEditorComponent>;

  const mockTaskAdapter = {
    updateTaskStatus: vi.fn(),
    updateTaskTitle: vi.fn(),
    updateTaskContent: vi.fn(),
    addTodoItem: vi.fn(),
    updateTaskExpectedMinutes: vi.fn(),
    updateTaskWaitMinutes: vi.fn(),
    updateTaskCognitiveLoad: vi.fn(),
    updateTaskAttentionItems: vi.fn(),
    updateTaskAttachments: vi.fn(),
  };

  const mockChangeTracker = {
    lockTaskField: vi.fn(),
    unlockTaskField: vi.fn(),
  };

  const mockUiState = {
    markEditing: vi.fn(),
  };

  const projectOwnership = createTextTaskEditorProjectStateHarness();
  const mockProjectState = projectOwnership.service;
  const mockAttachmentService = {
    uploadFile: vi.fn(),
    markAsDeleted: vi.fn(),
  };

  const mockUndoService = {
    appliedReplay: signal<UndoAppliedReplay | null>(null),
  };

  const mockToast = {
    info: vi.fn(),
    warning: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
  };

  const render = (
    taskOverrides: Partial<Task> = {},
    inputOverrides: { userId?: string | null; projectId?: string | null } = {},
  ) => {
    if (inputOverrides.projectId) projectOwnership.setCurrentProject(inputOverrides.projectId);
    fixture = TestBed.createComponent(TextTaskEditorComponent);
    const currentTask = signal(createTask(taskOverrides));
    const currentUserId = signal(inputOverrides.userId === undefined ? 'user-1' : inputOverrides.userId);
    const currentProjectId = signal(inputOverrides.projectId ?? null);
    const component = fixture.componentInstance as unknown as {
      task: () => Task;
      connections: () => TaskConnectionInfo | null;
      isMobile: () => boolean;
      userId: () => string | null;
      projectId: () => string | null;
      initialPreview: () => boolean;
    };

    component.task = currentTask;
    component.connections = () => null;
    component.isMobile = () => false;
    component.userId = currentUserId;
    component.projectId = currentProjectId;
    component.initialPreview = () => true;
    fixture.detectChanges();

    return {
      setTask: (nextTask: Task) => currentTask.set(nextTask),
      setUserId: (nextUserId: string | null) => currentUserId.set(nextUserId),
      setProjectId: (nextProjectId: string | null) => currentProjectId.set(nextProjectId),
    };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    resetLocalEditorInputEpochForTests();
    projectOwnership.reset();
    mockProjectState.getTask.mockReturnValue(null);
    mockUndoService.appliedReplay.set(null);
    mockTaskAdapter.updateTaskTitle.mockResolvedValue(true);
    mockTaskAdapter.updateTaskStatus.mockResolvedValue(true);
    mockTaskAdapter.updateTaskContent.mockResolvedValue(true);
    mockTaskAdapter.addTodoItem.mockResolvedValue(true);
    mockTaskAdapter.updateTaskExpectedMinutes.mockResolvedValue(true);
    mockTaskAdapter.updateTaskWaitMinutes.mockResolvedValue(true);
    mockTaskAdapter.updateTaskCognitiveLoad.mockResolvedValue(true);
    mockTaskAdapter.updateTaskAttentionItems.mockResolvedValue(true);
    mockTaskAdapter.updateTaskAttachments.mockResolvedValue(true);

    await TestBed.configureTestingModule({
      imports: [TextTaskEditorComponent],
      providers: [
        { provide: TaskOperationAdapterService, useValue: mockTaskAdapter },
        { provide: ChangeTrackerService, useValue: mockChangeTracker },
        { provide: UiStateService, useValue: mockUiState },
        { provide: ProjectStateService, useValue: mockProjectState },
        { provide: UndoService, useValue: mockUndoService },
        { provide: AttachmentService, useValue: mockAttachmentService },
        { provide: ToastService, useValue: mockToast },
      ],
    })
      .overrideComponent(TextTaskEditorComponent, {
        remove: { imports: [KnowledgeAnchorComponent] },
        add: { imports: [KnowledgeAnchorStubComponent] },
      })
      .compileComponents();
  });

  registerTextTaskEditorProjectOwnershipSpecs({ getFixture: () => fixture, render,
    switchProject: projectOwnership.switchProject, currentProjectId: projectOwnership.currentProjectId,
    updateTaskTitle: mockTaskAdapter.updateTaskTitle, updateTaskContent: mockTaskAdapter.updateTaskContent,
    updateTaskExpectedMinutes: mockTaskAdapter.updateTaskExpectedMinutes,
    updateTaskAttentionItems: mockTaskAdapter.updateTaskAttentionItems,
  });

  it('returns to reading only on a tap or an intentional downward pull, never on a rejected gesture', () => {
    render({ content: '同一段正文' });
    const editor = fixture.componentInstance;
    editor.isPreview.set(false);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const grip = host.querySelector<HTMLButtonElement>('[data-testid="task-preview-grip"]')!;
    Object.defineProperty(grip, 'hasPointerCapture', { value: () => true });
    const pointer = (type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });
      Object.defineProperties(event, { pointerId: { value: 7 }, isPrimary: { value: true } });
      grip.dispatchEvent(event);
    };
    for (const [x, y] of [[0, 16], [31, 35], [1, -40], [60, 1]]) {
      pointer('pointerdown', 0, 0);
      pointer('pointermove', x, y);
      pointer('pointerup', x, y);
      grip.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(editor.isPreview()).toBe(false);
    }
    pointer('pointerdown', 0, 0);
    pointer('pointermove', 0, 45);
    pointer('pointercancel', 0, 45);
    pointer('pointerup', 0, 45);
    grip.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(editor.isPreview()).toBe(false);
    pointer('pointerdown', 0, 0);
    pointer('pointerup', 2, 36);
    fixture.detectChanges();
    expect(editor.isPreview()).toBe(true);
    expect(host.querySelector('[data-testid="task-content"]')?.textContent).toContain('同一段正文');
    expect(mockTaskAdapter.updateTaskStatus).not.toHaveBeenCalled();
  });

  it('respects composition, selection and Escape priority and keeps the quick todo draft on preview', () => {
    render({ content: '正文' });
    const editor = fixture.componentInstance;
    editor.isPreview.set(false);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const input = host.querySelector<HTMLInputElement>('[aria-label="快速待办"]')!;
    input.focus();
    input.value = '尚未添加';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const key = (key: string) => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    key('Enter'); key('Escape');
    expect(mockTaskAdapter.addTodoItem).not.toHaveBeenCalled();
    expect(editor.isPreview()).toBe(false);
    input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    input.setSelectionRange(0, 2);
    key('Escape');
    expect(editor.isPreview()).toBe(false);
    expect(input.selectionStart).toBe(input.selectionEnd);
    key('Escape');
    fixture.detectChanges();
    expect(editor.isPreview()).toBe(true);
    editor.isPreview.set(false);
    fixture.detectChanges();
    expect(host.querySelector<HTMLInputElement>('[aria-label="快速待办"]')?.value).toBe('尚未添加');
    expect(mockTaskAdapter.addTodoItem).not.toHaveBeenCalled();
  });

  it('returns to reading from an editor gap while leaving controls and selected text alone', () => {
    render({ content: '保留正文' });
    const editor = fixture.componentInstance;
    editor.isPreview.set(false);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const text = host.querySelector<HTMLTextAreaElement>('[data-testid="task-content-editor"]')!;
    const gap = host.querySelector<HTMLElement>('.text-task-editor-main')!;
    text.focus();
    text.click();
    expect(editor.isPreview()).toBe(false);
    text.setSelectionRange(0, 2);
    gap.click();
    expect(editor.isPreview()).toBe(false);
    text.setSelectionRange(2, 2);
    gap.click();
    fixture.detectChanges();
    expect(editor.isPreview()).toBe(true);
    expect(host.querySelector('[data-testid="task-content"]')?.textContent).toContain('保留正文');
    expect(mockTaskAdapter.updateTaskStatus).not.toHaveBeenCalled();
  });

  it('leaves no empty planning disclosure in reading and routes each saved value to its own field', async () => {
    const { setTask } = render();
    const editor = fixture.componentInstance;
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('details, [data-testid="task-parking-planner"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="park-task-btn"]')).toHaveLength(1);
    setTask(createTask({ expected_minutes: 45, wait_minutes: 15, cognitive_load: 'low' }));
    fixture.detectChanges();
    for (const field of ['expected', 'wait', 'load']) {
      const button = host.querySelector<HTMLButtonElement>('[data-plan-edit="' + field + '"]')!;
      button.click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(editor.isPreview()).toBe(false);
      expect(host.querySelectorAll('[data-plan-field]')).toHaveLength(3);
      expect(host.querySelector('[data-plan-edit]')).toBeNull();
      expect(host.querySelectorAll('[data-testid="park-task-btn"]')).toHaveLength(1);
      editor.returnToReading();
      fixture.detectChanges();
    }
    expect(mockTaskAdapter.updateTaskExpectedMinutes).not.toHaveBeenCalled();
    expect(mockTaskAdapter.updateTaskStatus).not.toHaveBeenCalled();
  });

  it('keeps a dragged title selection and still allows a keyboard edit', () => {
    render({ title: '选择名称' });
    const title = fixture.nativeElement.querySelector('[data-testid="task-title-preview"]') as HTMLButtonElement;
    const selection = vi.spyOn(window, 'getSelection').mockReturnValue({
      anchorNode: title.firstChild, rangeCount: 1, isCollapsed: false, toString: () => '名称',
    } as unknown as Selection);
    try {
      title.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(fixture.componentInstance.isPreview()).toBe(true);
      title.click();
      expect(fixture.componentInstance.isPreview()).toBe(false);
    } finally { selection.mockRestore(); }
  });

  it('makes reading checkboxes named and keyboard accessible without repeating a held key', async () => {
    render({ content: '- [ ] 联系供应商' });
    const host = fixture.nativeElement as HTMLElement;
    const check = host.querySelector<HTMLElement>('[data-todo-index]')!;
    expect(check.tabIndex).toBe(0);
    expect(check.getAttribute('aria-label')).toBe('联系供应商');
    check.focus();
    const key = (key: string, repeat = false) => check.dispatchEvent(new KeyboardEvent('keydown', {
      key, repeat, bubbles: true, cancelable: true,
    }));
    key(' ', true);
    key('Tab');
    expect(mockTaskAdapter.updateTaskContent).not.toHaveBeenCalled();
    expect(key(' ')).toBe(false);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(mockTaskAdapter.updateTaskContent).toHaveBeenCalledWith('task-1', '- [x] 联系供应商');
    expect(fixture.componentInstance.isPreview()).toBe(true);
    const updated = host.querySelector<HTMLElement>('[data-todo-index]')!;
    expect(updated.getAttribute('aria-checked')).toBe('true');
    expect(updated.getAttribute('aria-label')).toBe('联系供应商');
    expect(updated.tabIndex).toBe(0);
  });

  it('leaves a dragged Markdown selection in reading mode', () => {
    render({ content: '选择正文而不编辑' });
    const body = fixture.nativeElement.querySelector('[data-testid="task-content"]') as HTMLElement;
    const selection = vi.spyOn(window, 'getSelection').mockReturnValue({
      anchorNode: body, rangeCount: 1, isCollapsed: false, toString: () => '正文',
    } as unknown as Selection);
    try {
      body.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      fixture.detectChanges();
      expect(fixture.componentInstance.isPreview()).toBe(true);
      expect(mockTaskAdapter.updateTaskContent).not.toHaveBeenCalled();
    } finally { selection.mockRestore(); }
  });

  it('keeps status changes explicit and uses the canonical task once while saving', async () => {
    render();
    const editor = fixture.componentInstance;
    mockProjectState.getTask.mockReturnValue(createTask());
    await editor.chooseStatus('completed');
    editor.isPreview.set(false);
    await editor.chooseStatus('active');
    expect(mockTaskAdapter.updateTaskStatus).not.toHaveBeenCalled();
    let finish!: (result: boolean) => void;
    mockTaskAdapter.updateTaskStatus.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    const request = editor.chooseStatus('completed');
    await editor.chooseStatus('completed');
    fixture.detectChanges();
    expect(mockTaskAdapter.updateTaskStatus).toHaveBeenCalledTimes(1);
    expect(mockTaskAdapter.updateTaskStatus).toHaveBeenCalledWith('task-1', 'completed', 'project-a');
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector<HTMLButtonElement>('[data-task-state="completed"]')?.disabled).toBe(true);
    expect(host.querySelector('[data-task-state="active"]')?.getAttribute('aria-pressed')).toBe('true');
    finish(false);
    await request;
    fixture.detectChanges();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('任务状态未保存');
    expect(host.querySelector('[data-task-state="active"]')?.getAttribute('aria-pressed')).toBe('true');
    await editor.chooseStatus('completed');
    fixture.detectChanges();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(mockTaskAdapter.updateTaskStatus).toHaveBeenCalledTimes(2);
  });

  it('never applies a late failure to another task or writes a stale or archived task', async () => {
    const { setTask } = render();
    const editor = fixture.componentInstance;
    editor.isPreview.set(false);
    mockProjectState.getTask.mockReturnValue(createTask());
    mockTaskAdapter.updateTaskStatus.mockRejectedValueOnce(new Error('unavailable'));
    const result = editor.chooseStatus('completed');
    setTask(createTask({ id: 'other', status: 'archived' }));
    fixture.detectChanges();
    await result;
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[data-task-state]')).toBeNull();
    await editor.chooseStatus('active');
    setTask(createTask({ id: 'other' }));
    fixture.detectChanges();
    await editor.chooseStatus('completed');
    expect(mockTaskAdapter.updateTaskStatus).toHaveBeenCalledTimes(1);
  });

  it('toggles secondary actions in place without changing the current draft or emitting an action', () => {
    render({ title: '编辑中的任务', content: '保留正文' });
    const component = fixture.componentInstance;
    component.isPreview.set(false);
    const park = vi.fn();
    const remove = vi.fn();
    component.parkTask.subscribe(park);
    component.deleteTask.subscribe(remove);
    fixture.detectChanges();

    const toggle = fixture.nativeElement.querySelector('[data-testid="task-more-actions-trigger"]') as HTMLButtonElement;
    const actions = fixture.nativeElement.querySelector('[data-testid="task-secondary-actions"]') as HTMLElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe(actions.id);
    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(actions.classList.contains('is-open')).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="task-title-input"]').value).toBe('编辑中的任务');
    expect(component.isPreview()).toBe(false);
    expect(mockTaskAdapter.updateTaskTitle).not.toHaveBeenCalled();
    expect(mockTaskAdapter.updateTaskContent).not.toHaveBeenCalled();
    expect(park).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    actions.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle);
    expect(component.isPreview()).toBe(false);
  });

  it('keeps mobile More and secondary actions at the original compact button size', () => {
    render({ title: '手机任务', content: '原位编辑内容' });
    const component = fixture.componentInstance;
    (component as unknown as { isMobile: () => boolean }).isMobile = () => true;
    component.isPreview.set(false);
    const park = vi.fn();
    component.parkTask.subscribe(park);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.text-task-editor-layout--mobile')).not.toBeNull();
    const moreButton = host.querySelector('[data-testid="task-more-actions-trigger"]') as HTMLButtonElement;
    expect(moreButton).not.toBeNull();
    expect(moreButton.getAttribute('aria-expanded')).toBe('false');
    expect(moreButton.classList.contains('py-0.5')).toBe(true);
    expect(moreButton.classList.contains('text-[10px]')).toBe(true);
    moreButton.click();
    fixture.detectChanges();
    expect(moreButton.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-testid="task-secondary-actions"]')?.classList.contains('is-open')).toBe(true);
    const parkButton = host.querySelector('[data-testid="park-task-btn"]') as HTMLButtonElement;
    const deleteButton = host.querySelector('[data-testid="delete-task-btn"]') as HTMLButtonElement;
    expect(parkButton.classList.contains('py-0.5')).toBe(true);
    expect(deleteButton.classList.contains('text-[10px]')).toBe(true);
    expect(host.querySelector('[data-testid="add-child-task-btn"]')).not.toBeNull();
    parkButton.click();
    expect(park).toHaveBeenCalledOnce();
    expect(mockTaskAdapter.updateTaskTitle).not.toHaveBeenCalled();
    expect(mockTaskAdapter.updateTaskContent).not.toHaveBeenCalled();
  });

  it.each(['park', 'delete'] as const)('closes More and emits the existing %s action once', action => {
    render();
    const component = fixture.componentInstance;
    component.isPreview.set(false);
    component.isMoreActionsOpen.set(true);
    const emitted = vi.fn();
    const other = vi.fn();
    (action === 'park' ? component.parkTask : component.deleteTask).subscribe(emitted);
    (action === 'park' ? component.deleteTask : component.parkTask).subscribe(other);
    fixture.detectChanges();

    (fixture.nativeElement.querySelector(`[data-testid="${action === 'park' ? 'park-task-btn' : 'delete-task-btn'}"]`) as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(component.isMoreActionsOpen()).toBe(false);
    expect(emitted).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelectorAll('[data-testid="delete-task-btn"]')).toHaveLength(1);
  });

  it('resets the secondary disclosure on a different task without replacing the editor instance', () => {
    const { setTask } = render();
    const component = fixture.componentInstance;
    component.isMoreActionsOpen.set(true);
    setTask(createTask({ id: 'task-next', title: '下一条任务' }));
    fixture.detectChanges();
    expect(fixture.componentInstance).toBe(component);
    expect(component.isMoreActionsOpen()).toBe(false);
  });

  it('restores same-owner title, content, and attention drafts after recreation', async () => {
    mockTaskAdapter.updateTaskTitle.mockResolvedValue(false);
    mockTaskAdapter.updateTaskContent.mockResolvedValue(false);
    mockTaskAdapter.updateTaskAttentionItems.mockResolvedValue(false);
    const task = createTask({
      id: 'draft-recovery', title: '旧标题', content: '旧内容',
      attentionMeta: { items: [], updatedAt: '2026-06-05T00:00:00.000Z' },
    });
    render(task, { userId: 'user-1', projectId: 'project-a' });
    let component = fixture.componentInstance as unknown as {
      onTitleInput(value: string): void;
      onContentInput(value: string): void;
      onAttentionInput(value: string): void;
    };
    component.onTitleInput('恢复标题');
    component.onContentInput('恢复正文');
    component.onAttentionInput('恢复注意');
    await Promise.resolve();
    fixture.destroy();

    render(task, { userId: 'user-1', projectId: 'project-a' });
    component = fixture.componentInstance as typeof component;
    const restored = component as unknown as {
      localTitle(): string;
      localContent(): string;
      localAttentionDraft(): string;
    };
    expect([restored.localTitle(), restored.localContent(), restored.localAttentionDraft()])
      .toEqual(['恢复标题', '恢复正文', '恢复注意']);
  });

  it('keeps an editor draft recoverable when the writer barrier rejects the content mutation', async () => {
    let barrier: Awaited<ReturnType<typeof localBackupUiRestoreWriterQuiescence.prepare>> | null =
      await localBackupUiRestoreWriterQuiescence.prepare('user-1');
    const task = createTask({ id: 'barrier-draft', title: '旧标题', content: '旧内容' });
    try {
      mockTaskAdapter.updateTaskContent.mockImplementationOnce(() =>
        localBackupUiRestoreWriterQuiescence.runAsync('user-1', 'project-state', async () => true));
      render(task, { userId: 'user-1', projectId: 'project-a' });
      const component = fixture.componentInstance as unknown as {
        onContentInput(value: string): void;
        localContent(): string;
      };

      component.onContentInput('屏障期间输入');
      await Promise.resolve();

      expect(component.localContent()).toBe('屏障期间输入');
      expect(captureLocalEditorInputEpoch('user-1')).toBeGreaterThan(0);
      expect(mockTaskAdapter.updateTaskContent).toHaveBeenCalledWith('barrier-draft', '屏障期间输入');
      expect(readTextTaskEditorDraft({
        userId: 'user-1', projectId: 'project-a', taskId: 'barrier-draft',
      })?.content).toBe('屏障期间输入');

      fixture.destroy();
      await barrier.abortBeforeMutation();
      barrier = null;
      render(task, { userId: 'user-1', projectId: 'project-a' });
      const restored = fixture.componentInstance as unknown as { localContent(): string };
      expect(restored.localContent()).toBe('屏障期间输入');
    } finally {
      if (barrier) await barrier.abortBeforeMutation();
    }
  });
  registerTextTaskEditorMarkdownLinkSpecs({
    getFixture: () => fixture,
    render,
  });

  it('should keep the preview compact when the task has no description', () => {
    render({ content: '' });

    const titlePreview = fixture.nativeElement.querySelector('[data-testid="task-title-preview"]') as HTMLButtonElement | null;
    const emptyPreview = fixture.nativeElement.querySelector('[data-testid="task-content-empty"]') as HTMLButtonElement | null;

    expect(titlePreview?.textContent).toContain('购置零件');
    expect(fixture.nativeElement.querySelector('[data-testid="task-title-input"]')).toBeNull();
    expect(emptyPreview).not.toBeNull();
    expect(emptyPreview?.textContent).toContain('点击输入内容');
    expect(emptyPreview?.className).not.toContain('min-h-24');
    expect(emptyPreview?.className).not.toContain('min-h-28');
  });

  it('should use an adaptive preview container for short descriptions instead of a fixed minimum height', () => {
    render({ content: '联系供应商确认规格。' });

    const preview = fixture.nativeElement.querySelector('[data-testid="task-content"]') as HTMLElement | null;

    expect(preview).not.toBeNull();
    expect(preview?.className).toContain('markdown-preview-adaptive');
    expect(preview?.className).toContain('text-task-content-surface');
    expect(preview?.className).toContain('overflow-hidden');
    expect(preview?.className).not.toContain('min-h-24');
    expect(preview?.className).not.toContain('min-h-28');
  });

  it('should focus the title input when switching from compact preview into edit mode by clicking the preview title', () => {
    vi.useFakeTimers();
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus');
    const selectSpy = vi.spyOn(HTMLInputElement.prototype, 'select');
    try {
      render({ content: '联系供应商确认规格。' });

      const titlePreview = fixture.nativeElement.querySelector('[data-testid="task-title-preview"]') as HTMLButtonElement | null;
      titlePreview?.click();
      fixture.detectChanges();
      vi.runAllTimers();
      fixture.detectChanges();

      const titleInput = fixture.nativeElement.querySelector('[data-testid="task-title-input"]') as HTMLInputElement | null;

      expect(fixture.nativeElement.querySelector('[data-testid="task-title-preview"]')).toBeNull();
      expect(titleInput).not.toBeNull();
      expect(fixture.nativeElement.querySelector('[data-testid="task-content-editor"]')).not.toBeNull();
      expect(focusSpy).toHaveBeenCalled();
      expect(selectSpy).toHaveBeenCalled();
    } finally {
      focusSpy.mockRestore();
      selectSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('should use the long text-input field lock while editing the title', () => {
    render();
    mockProjectState.activeProjectId.mockReturnValue('project-1');
    const component = fixture.componentInstance as unknown as {
      onInputFocus: (field: 'title' | 'content' | 'todo') => void;
    };

    component.onInputFocus('title');

    expect(mockChangeTracker.lockTaskField).toHaveBeenCalledWith(
      'task-1',
      'project-1',
      'title',
      ChangeTrackerService.TEXT_INPUT_LOCK_TIMEOUT_MS,
    );
  });
  it('should replace stale title unlock timers when blur fires repeatedly', () => {
    vi.useFakeTimers();
    try {
      render();
      mockProjectState.activeProjectId.mockReturnValue('project-1');
      const component = fixture.componentInstance as unknown as { onInputBlur: (field: 'title' | 'content' | 'todo') => void };
      component.onInputBlur('title'); component.onInputBlur('title');
      vi.advanceTimersByTime(10_000);
      expect(mockChangeTracker.unlockTaskField).toHaveBeenCalledTimes(1);
      expect(mockChangeTracker.unlockTaskField).toHaveBeenCalledWith('task-1', 'project-1', 'title');
    } finally {
      vi.runOnlyPendingTimers(); vi.useRealTimers();
    }
  });

  it('blur 产生的解锁定时器 handle 为 0 时，重新聚焦也必须取消它（防止聚焦中被远程覆盖）', () => {
    render();
    mockProjectState.activeProjectId.mockReturnValue('project-1');
    const component = fixture.componentInstance as unknown as {
      onInputFocus: (field: 'title' | 'content' | 'todo') => void;
      onInputBlur: (field: 'title' | 'content' | 'todo') => void;
      unlockTimers: Map<string, ReturnType<typeof setTimeout>>;
    };
    const zeroTimer = 0 as unknown as ReturnType<typeof setTimeout>;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => zeroTimer);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => undefined);

    try {
      component.onInputBlur('title');
      expect(component.unlockTimers.get('title')).toBe(zeroTimer);

      component.onInputFocus('title');

      // handle 为 0 的解锁定时器若漏清理，会在字段聚焦且锁定期间触发解锁，
      // 让 store->local 同步恢复并覆盖正在输入的内容
      expect(clearTimeoutSpy).toHaveBeenCalledWith(zeroTimer);
      expect(component.unlockTimers.has('title')).toBe(false);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('should not dispatch duplicate content updates when input is followed by blur with the same value', () => {
    render({ content: '旧内容' });
    const component = fixture.componentInstance as unknown as {
      isPreview: { set(value: boolean): void };
      onContentInput: (value: string) => void;
      onInputBlur: (field: 'title' | 'content' | 'todo') => void;
    };
    component.isPreview.set(false);
    fixture.detectChanges();
    const contentInput = fixture.nativeElement.querySelector('[data-testid="task-content-editor"]') as HTMLTextAreaElement | null;
    expect(contentInput).not.toBeNull();

    component.onContentInput('新内容');
    contentInput!.value = '新内容';
    component.onInputBlur('content');

    expect(mockTaskAdapter.updateTaskContent).toHaveBeenCalledTimes(1);
    expect(mockTaskAdapter.updateTaskContent).toHaveBeenCalledWith('task-1', '新内容');
  });

  it('should not dispatch duplicate title updates when input is followed by blur with the same value', () => {
    render({ title: '旧标题' });
    const component = fixture.componentInstance as unknown as {
      isPreview: { set(value: boolean): void };
      onTitleInput: (value: string) => void;
      onInputBlur: (field: 'title' | 'content' | 'todo') => void;
    };
    component.isPreview.set(false);
    fixture.detectChanges();
    const titleInput = fixture.nativeElement.querySelector('[data-testid="task-title-input"]') as HTMLInputElement | null;
    expect(titleInput).not.toBeNull();

    component.onTitleInput('新标题');
    titleInput!.value = '新标题';
    component.onInputBlur('title');

    expect(mockTaskAdapter.updateTaskTitle).toHaveBeenCalledTimes(1);
    expect(mockTaskAdapter.updateTaskTitle).toHaveBeenCalledWith('task-1', '新标题');
  });

  it('should keep failed title draft when a stale task input arrives after blur unlock', async () => {
    vi.useFakeTimers();
    try {
      const { setTask } = render({ title: '旧标题' });
      mockTaskAdapter.updateTaskTitle.mockResolvedValue(false);
      const component = fixture.componentInstance as unknown as {
        isPreview: { set(value: boolean): void };
        onInputFocus: (field: 'title' | 'content' | 'todo') => void;
        onInputBlur: (field: 'title' | 'content' | 'todo') => void;
        onTitleInput: (value: string) => void;
        localTitle: () => string;
        textSaveState: () => 'idle' | 'saving' | 'failed';
      };
      component.isPreview.set(false);
      fixture.detectChanges();
      const titleInput = fixture.nativeElement.querySelector('[data-testid="task-title-input"]') as HTMLInputElement | null;
      expect(titleInput).not.toBeNull();

      component.onInputFocus('title');
      component.onTitleInput('离线失败标题');
      titleInput!.value = '离线失败标题';
      await Promise.resolve();
      await Promise.resolve();
      component.onInputBlur('title');
      vi.advanceTimersByTime(10_000);
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }

      setTask(createTask({
        title: '旧标题',
        updatedAt: '2026-04-04T08:01:00.000Z',
      }));
      fixture.detectChanges();

      expect(mockTaskAdapter.updateTaskTitle).toHaveBeenCalledWith('task-1', '离线失败标题');
      expect(component.localTitle()).toBe('离线失败标题');
      expect(component.textSaveState()).toBe('failed');
      expect(fixture.nativeElement.textContent).toContain('任务文本本地保存失败');
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it('should settle a rejected title save as failed and allow the same draft to retry', async () => {
    const submitError = new Error('title save rejected');
    mockTaskAdapter.updateTaskTitle
      .mockRejectedValueOnce(submitError)
      .mockResolvedValueOnce(true);
    render({ title: '旧标题' });
    const component = fixture.componentInstance as unknown as {
      onTitleInput(value: string): void;
      textSaveState(): 'idle' | 'saving' | 'failed';
    };

    component.onTitleInput('可重试标题');
    await vi.waitFor(() => {
      expect(component.textSaveState()).toBe('failed');
    });

    component.onTitleInput('可重试标题');
    await vi.waitFor(() => {
      expect(mockTaskAdapter.updateTaskTitle).toHaveBeenCalledTimes(2);
      expect(component.textSaveState()).toBe('idle');
    });
  });

  it('should keep a same-value retry pending until an in-flight rejected title save settles', async () => {
    const submitError = new Error('title save rejected');
    let rejectFirst!: (error: Error) => void;
    mockTaskAdapter.updateTaskTitle
      .mockImplementationOnce(() => new Promise<boolean>((_, reject) => {
        rejectFirst = reject;
      }))
      .mockResolvedValueOnce(true);
    render({ title: '旧标题' });
    const component = fixture.componentInstance as unknown as {
      onTitleInput(value: string): void;
      textSaveState(): 'idle' | 'saving' | 'failed';
    };

    component.onTitleInput('可重试标题');
    component.onTitleInput('可重试标题');
    await Promise.resolve();
    await Promise.resolve();

    expect(mockTaskAdapter.updateTaskTitle).toHaveBeenCalledTimes(1);
    expect(component.textSaveState()).toBe('saving');

    rejectFirst(submitError);

    await vi.waitFor(() => {
      expect(mockTaskAdapter.updateTaskTitle).toHaveBeenCalledTimes(2);
      expect(component.textSaveState()).toBe('idle');
    });
  });

  it('should unlock the blurred content field for the original task and project after selection changes', () => {
    vi.useFakeTimers();
    try {
      const { setTask } = render({ id: 'task-1', content: '旧内容' });
      mockProjectState.activeProjectId.mockReturnValue('project-1');
      const component = fixture.componentInstance as unknown as {
        onInputBlur: (field: 'title' | 'content' | 'todo') => void;
      };

      component.onInputBlur('content');
      setTask(createTask({ id: 'task-2', content: '另一个任务' }));
      mockProjectState.activeProjectId.mockReturnValue('project-2');
      vi.advanceTimersByTime(10_000);

      expect(mockChangeTracker.unlockTaskField).toHaveBeenCalledTimes(1);
      expect(mockChangeTracker.unlockTaskField).toHaveBeenCalledWith('task-1', 'project-1', 'content');
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it('should lock attentionMeta while editing attention rows', () => {
    vi.useFakeTimers();
    try {
      render();
      mockProjectState.activeProjectId.mockReturnValue('project-1');
      const component = fixture.componentInstance as unknown as {
        onAttentionFocus: () => void;
        onAttentionBlur: () => void;
      };

      component.onAttentionFocus();

      expect(mockChangeTracker.lockTaskField).toHaveBeenCalledWith(
        'task-1',
        'project-1',
        'attentionMeta',
        ChangeTrackerService.TEXT_INPUT_LOCK_TIMEOUT_MS,
      );

      component.onAttentionBlur();
      expect(mockChangeTracker.unlockTaskField).not.toHaveBeenCalledWith('task-1', 'project-1', 'attentionMeta');

      vi.advanceTimersByTime(10_000);

      expect(mockChangeTracker.unlockTaskField).toHaveBeenCalledWith('task-1', 'project-1', 'attentionMeta');
    } finally {
      vi.useRealTimers();
    }
  });

  it('should ignore the same document click that opened title editing from preview', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-05T00:00:00.000Z'));
    try {
      render({ content: '联系供应商确认规格。' });

      const component = fixture.componentInstance as unknown as {
        onDocumentClick: (event: MouseEvent) => void;
        isPreview: () => boolean;
      };
      const titlePreview = fixture.nativeElement.querySelector('[data-testid="task-title-preview"]') as HTMLButtonElement | null;
      const editorRoot = fixture.nativeElement.querySelector('.animate-collapse-open') as HTMLElement | null;

      titlePreview?.click();
      fixture.detectChanges();

      component.onDocumentClick(createPathClickEvent(titlePreview!, [titlePreview!, editorRoot!, document.body, document, window]));
      fixture.detectChanges();

      expect(component.isPreview()).toBe(false);

      vi.advanceTimersByTime(250);
      component.onDocumentClick(createClickEvent(Date.now(), document.body));
      fixture.detectChanges();

      expect(component.isPreview()).toBe(true);
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it('should clear preview text selection when clicking outside while already in preview mode', () => {
    render({ content: '联系供应商确认规格。' });

    const component = fixture.componentInstance as unknown as {
      onDocumentClick: (event: MouseEvent) => void;
      isPreview: () => boolean;
    };
    const removeAllRanges = vi.fn();
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => '供应商',
      rangeCount: 1,
      isCollapsed: false,
      removeAllRanges,
    } as unknown as Selection);

    try {
      component.onDocumentClick(createClickEvent(Date.now(), document.body));

      expect(removeAllRanges).toHaveBeenCalledTimes(1);
      expect(component.isPreview()).toBe(true);
    } finally {
      getSelectionSpy.mockRestore();
    }
  });

  it('should emit attachment error when desktop attachment changes fail local durable persistence', async () => {
    render();
    mockTaskAdapter.updateTaskAttachments.mockResolvedValueOnce(false);
    const emitSpy = vi.spyOn(fixture.componentInstance.attachmentError, 'emit');
    const attachments = [{
      id: 'attachment-failed',
      type: 'file',
      name: 'failed.txt',
      url: 'nanoflow-local-attachment://attachment-failed',
      createdAt: '2026-06-01T00:00:00.000Z',
    }] as const;
    const component = fixture.componentInstance as unknown as {
      onAttachmentsChange: (nextAttachments: typeof attachments) => Promise<void>;
    };

    await component.onAttachmentsChange(attachments);

    expect(mockTaskAdapter.updateTaskAttachments).toHaveBeenCalledWith('task-1', attachments);
    expect(emitSpy).toHaveBeenCalledWith('附件本地保存失败，请释放浏览器存储空间后重试');
  });

  it('should keep quick todo input when local durable add fails', async () => {
    render();
    mockTaskAdapter.addTodoItem.mockResolvedValueOnce(false);
    const input = document.createElement('input');
    input.value = '  本地队列验收  ';
    const focusSpy = vi.spyOn(input, 'focus');
    const component = fixture.componentInstance as unknown as {
      addQuickTodo(inputElement: HTMLInputElement): Promise<boolean>;
    };

    const saved = await component.addQuickTodo(input);

    expect(saved).toBe(false);
    expect(mockTaskAdapter.addTodoItem).toHaveBeenCalledWith('task-1', '本地队列验收');
    expect(input.value).toBe('  本地队列验收  ');
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it('should serialize quick todo triggers while a durable add is pending', async () => {
    let resolveFirstAdd!: (saved: boolean) => void;
    mockTaskAdapter.addTodoItem
      .mockImplementationOnce(() => new Promise<boolean>(resolve => {
        resolveFirstAdd = resolve;
      }))
      .mockResolvedValueOnce(true);
    render();

    const titlePreview = fixture.nativeElement.querySelector('[data-testid="task-title-preview"]') as HTMLButtonElement;
    titlePreview.click();
    fixture.detectChanges();

    const input = fixture.nativeElement.querySelector('input[placeholder^="输入待办内容"]') as HTMLInputElement;
    const addButton = fixture.nativeElement.querySelector('button[title="添加待办"]') as HTMLButtonElement;
    const focusSpy = vi.spyOn(input, 'focus');
    input.value = '  待确认条目  ';

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    fixture.detectChanges();
    addButton.click();

    expect(mockTaskAdapter.addTodoItem).toHaveBeenCalledTimes(1);
    expect(mockTaskAdapter.addTodoItem).toHaveBeenCalledWith('task-1', '待确认条目');
    expect(input.value).toBe('  待确认条目  ');
    expect(addButton.disabled).toBe(true);
    expect(addButton.getAttribute('aria-busy')).toBe('true');

    resolveFirstAdd(false);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(addButton.disabled).toBe(false);
      expect(addButton.getAttribute('aria-busy')).toBe('false');
    });

    expect(input.value).toBe('  待确认条目  ');
    expect(focusSpy).not.toHaveBeenCalled();

    addButton.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(mockTaskAdapter.addTodoItem).toHaveBeenCalledTimes(2);
      expect(input.value).toBe('');
      expect(focusSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('should preserve a newer quick todo input value when an older add succeeds', async () => {
    let resolveAdd!: (saved: boolean) => void;
    mockTaskAdapter.addTodoItem.mockImplementationOnce(() => new Promise<boolean>(resolve => {
      resolveAdd = resolve;
    }));
    render();
    const input = document.createElement('input');
    input.value = '  原待办  ';
    const focusSpy = vi.spyOn(input, 'focus');
    const component = fixture.componentInstance as unknown as {
      addQuickTodo(inputElement: HTMLInputElement): Promise<boolean>;
    };
    const addPromise = component.addQuickTodo(input);
    input.value = '新待办草稿';
    resolveAdd(true);
    await expect(addPromise).resolves.toBe(true);
    expect(mockTaskAdapter.addTodoItem).toHaveBeenCalledWith('task-1', '原待办');
    expect(input.value).toBe('新待办草稿');
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it('should not clear or focus a stale quick todo input after the task changes', async () => {
    let resolveAdd!: (saved: boolean) => void;
    mockTaskAdapter.addTodoItem.mockImplementationOnce(() => new Promise<boolean>(resolve => {
      resolveAdd = resolve;
    }));
    const { setTask } = render();
    const input = document.createElement('input');
    input.value = '旧任务待办';
    const focusSpy = vi.spyOn(input, 'focus');
    const component = fixture.componentInstance as unknown as {
      addQuickTodo(inputElement: HTMLInputElement): Promise<boolean>;
    };
    const addPromise = component.addQuickTodo(input);
    setTask(createTask({ id: 'task-2' }));
    fixture.detectChanges();
    resolveAdd(true);
    await expect(addPromise).resolves.toBe(true);
    expect(mockTaskAdapter.addTodoItem).toHaveBeenCalledWith('task-1', '旧任务待办');
    expect(input.value).toBe('旧任务待办');
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it('should not clear or focus quick todo input after the component is destroyed', async () => {
    let resolveAdd!: (saved: boolean) => void;
    mockTaskAdapter.addTodoItem.mockImplementationOnce(() => new Promise<boolean>(resolve => {
      resolveAdd = resolve;
    }));
    render();
    const input = document.createElement('input');
    input.value = '销毁前待办';
    const focusSpy = vi.spyOn(input, 'focus');
    const component = fixture.componentInstance as unknown as {
      addQuickTodo(inputElement: HTMLInputElement): Promise<boolean>;
    };
    const addPromise = component.addQuickTodo(input);
    fixture.destroy();
    resolveAdd(true);
    await expect(addPromise).resolves.toBe(true);
    expect(input.value).toBe('销毁前待办');
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('quick todo rejected'))],
    ['throws', () => { throw new Error('quick todo threw'); }],
  ] as const)('should fail closed and allow retry when durable add %s', async (_failureMode, failAdd) => {
    mockTaskAdapter.addTodoItem.mockReset();
    mockTaskAdapter.addTodoItem
      .mockImplementationOnce(failAdd)
      .mockResolvedValueOnce(true);
    render();
    const input = document.createElement('input');
    input.value = '  可重试待办  ';
    const focusSpy = vi.spyOn(input, 'focus');
    const component = fixture.componentInstance as unknown as {
      addQuickTodo(inputElement: HTMLInputElement): Promise<boolean>;
    };
    await expect(component.addQuickTodo(input)).resolves.toBe(false);
    expect(input.value).toBe('  可重试待办  ');
    expect(focusSpy).not.toHaveBeenCalled();
    await expect(component.addQuickTodo(input)).resolves.toBe(true);
    expect(mockTaskAdapter.addTodoItem).toHaveBeenCalledTimes(2);
    expect(input.value).toBe('');
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });

  describe('quick todo while the body field is still latched after blur', () => {
    type QuickTodoEditor = {
      isPreview: { set(value: boolean): void };
      onInputFocus(field: 'title' | 'content' | 'todo'): void;
      onInputBlur(field: 'title' | 'content' | 'todo'): void;
      onContentInput(value: string): void;
      togglePreview(): void;
      addQuickTodo(inputElement: HTMLInputElement): Promise<boolean>;
      localContent(): string;
    };

    const openEditor = (content: string) => {
      const view = render({ content });
      const component = fixture.componentInstance as unknown as QuickTodoEditor;
      component.isPreview.set(false);
      fixture.detectChanges();
      const contentInput = fixture.nativeElement.querySelector('[data-testid="task-content-editor"]') as HTMLTextAreaElement;
      const quickTodoInput = fixture.nativeElement.querySelector('input[aria-label="快速待办"]') as HTMLInputElement;
      expect(contentInput).not.toBeNull();
      expect(quickTodoInput).not.toBeNull();
      return { ...view, component, contentInput, quickTodoInput };
    };

    /** 存储层提交后 Store 已是新正文，父组件随后把新 task 传回编辑器。 */
    const commitStoredContent = (setTask: (task: Task) => void, content: string, updatedAt: string) => {
      const next = createTask({ content, updatedAt });
      (mockProjectState.getTask as unknown as { mockReturnValue(task: Task | null): void }).mockReturnValue(next);
      setTask(next);
    };

    const appendOnStore = (setTask: (task: Task) => void, content: string) => {
      mockTaskAdapter.addTodoItem.mockImplementationOnce(async () => {
        commitStoredContent(setTask, content, '2026-04-04T08:05:00.000Z');
        return true;
      });
    };

    it('shows the appended todo in the open body field right after the body was edited', async () => {
      const { setTask, component, contentInput, quickTodoInput } = openEditor('采购清单');
      component.onInputFocus('content');
      component.onInputBlur('content');
      appendOnStore(setTask, '采购清单\n- [ ] 联系供应商');
      quickTodoInput.value = '联系供应商';

      await expect(component.addQuickTodo(quickTodoInput)).resolves.toBe(true);
      fixture.detectChanges();

      expect(mockTaskAdapter.addTodoItem).toHaveBeenCalledWith('task-1', '联系供应商');
      expect(component.localContent()).toBe('采购清单\n- [ ] 联系供应商');
      expect(contentInput.value).toBe('采购清单\n- [ ] 联系供应商');
      expect(quickTodoInput.value).toBe('');
    });

    it('keeps the appended todo when the body is edited again afterwards', async () => {
      const { setTask, component, contentInput, quickTodoInput } = openEditor('采购清单');
      component.onInputFocus('content');
      component.onInputBlur('content');
      appendOnStore(setTask, '采购清单\n- [ ] 联系供应商');
      quickTodoInput.value = '联系供应商';
      await component.addQuickTodo(quickTodoInput);
      fixture.detectChanges();

      component.onInputFocus('content');
      component.onContentInput(`${contentInput.value}，周五前`);

      expect(mockTaskAdapter.updateTaskContent).toHaveBeenLastCalledWith('task-1', '采购清单\n- [ ] 联系供应商，周五前');
    });

    it('renders the appended todo as a checklist item once editing is finished', async () => {
      const { setTask, component, quickTodoInput } = openEditor('采购清单');
      component.onInputFocus('content');
      component.onInputBlur('content');
      appendOnStore(setTask, '采购清单\n- [ ] 联系供应商');
      quickTodoInput.value = '联系供应商';
      await component.addQuickTodo(quickTodoInput);

      component.togglePreview();
      fixture.detectChanges();

      const preview = fixture.nativeElement.querySelector('[data-testid="task-content"]') as HTMLElement;
      expect(preview.querySelector('[role="checkbox"][data-todo-index="0"]')?.getAttribute('aria-checked')).toBe('false');
      expect(preview.textContent).toContain('联系供应商');
    });

    it('appends the todo only after the visible body edit is stored', async () => {
      let resolveBody!: (saved: boolean) => void;
      mockTaskAdapter.updateTaskContent.mockImplementationOnce(() => new Promise<boolean>(resolve => {
        resolveBody = resolve;
      }));
      const { setTask, component, contentInput, quickTodoInput } = openEditor('采购清单');
      component.onInputFocus('content');
      contentInput.value = '采购清单（第二版）';
      component.onContentInput('采购清单（第二版）');
      component.onInputBlur('content');
      appendOnStore(setTask, '采购清单（第二版）\n- [ ] 联系供应商');
      quickTodoInput.value = '联系供应商';

      const adding = component.addQuickTodo(quickTodoInput);
      await Promise.resolve();
      await Promise.resolve();
      expect(mockTaskAdapter.addTodoItem).not.toHaveBeenCalled();

      commitStoredContent(setTask, '采购清单（第二版）', '2026-04-04T08:04:00.000Z');
      resolveBody(true);

      await expect(adding).resolves.toBe(true);
      expect(mockTaskAdapter.updateTaskContent).toHaveBeenCalledWith('task-1', '采购清单（第二版）');
      expect(mockTaskAdapter.addTodoItem).toHaveBeenCalledWith('task-1', '联系供应商');
      expect(mockTaskAdapter.updateTaskContent.mock.invocationCallOrder[0])
        .toBeLessThan(mockTaskAdapter.addTodoItem.mock.invocationCallOrder[0]);
      fixture.detectChanges();
      expect(contentInput.value).toBe('采购清单（第二版）\n- [ ] 联系供应商');
    });

    it('does not append the todo onto an older body when the visible body cannot be stored', async () => {
      mockTaskAdapter.updateTaskContent.mockResolvedValue(false);
      const { component, contentInput, quickTodoInput } = openEditor('采购清单');
      component.onInputFocus('content');
      contentInput.value = '离线改过的清单';
      component.onContentInput('离线改过的清单');
      component.onInputBlur('content');
      quickTodoInput.value = '联系供应商';

      await expect(component.addQuickTodo(quickTodoInput)).resolves.toBe(false);

      expect(mockTaskAdapter.addTodoItem).not.toHaveBeenCalled();
      expect(quickTodoInput.value).toBe('联系供应商');
      expect(component.localContent()).toBe('离线改过的清单');
    });
  });

  it('should keep local todo checkbox preview unchanged when durable content update fails', async () => {
    render({ content: '- [ ] 本地优先' });
    mockTaskAdapter.updateTaskContent.mockResolvedValueOnce(false);
    const component = fixture.componentInstance as unknown as {
      onPreviewClick(event: MouseEvent): Promise<void>;
      localContent: () => string;
    };
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.setAttribute('data-todo-index', '0');
    const stopPropagation = vi.fn();

    await component.onPreviewClick({ target: checkbox, stopPropagation } as unknown as MouseEvent);

    expect(mockTaskAdapter.updateTaskContent).toHaveBeenCalledWith('task-1', '- [x] 本地优先');
    expect(component.localContent()).toBe('- [ ] 本地优先');
  });

  registerTextTaskEditorSelectionSpecs({
    getFixture: () => fixture,
    render,
  });

  registerTextTaskEditorAttentionSpecs({
    getFixture: () => fixture,
    render,
    updateTaskAttentionItems: mockTaskAdapter.updateTaskAttentionItems,
  });

  registerTextTaskEditorPlannerSpecs({
    getFixture: () => fixture,
    render,
    updateTaskExpectedMinutes: mockTaskAdapter.updateTaskExpectedMinutes,
    updateTaskWaitMinutes: mockTaskAdapter.updateTaskWaitMinutes,
    updateTaskCognitiveLoad: mockTaskAdapter.updateTaskCognitiveLoad,
  });

  registerTextTaskEditorPreviewStateSpecs({
    getFixture: () => fixture,
    render,
    setUndoReplay: (replay) => mockUndoService.appliedReplay.set(replay),
  });
});
