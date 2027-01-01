import { Component, Injector, afterNextRender, afterRenderEffect, inject, input, output, signal, computed, ChangeDetectionStrategy, ChangeDetectorRef, ElementRef, HostListener, effect, OnDestroy, viewChild, viewChildren } from '@angular/core';
import { CommonModule } from '@angular/common';
import { TaskOperationAdapterService } from '../../../../services/task-operation-adapter.service';
import { ChangeTrackerService } from '../../../../services/change-tracker.service';
import { UiStateService } from '../../../../services/ui-state.service';
import { ProjectStateService, TaskConnectionInfo } from '../../../../services/project-state.service';
import { UndoService, type UndoAppliedReplay } from '../../../../services/undo.service';
import { AttachmentService } from '../../../../services/attachment.service';
import { ToastService } from '../../../../services/toast.service';
import { Task, Attachment, type TaskAttentionDraftItem } from '../../../../models';
import { SafeMarkdownPipe } from '../../../shared/pipes/safe-markdown.pipe';
import { TextTaskConnectionsComponent } from './text-task-connections.component';
import { KnowledgeAnchorComponent } from '../../../shared/components/knowledge-anchor/knowledge-anchor.component';
import { parseOptionalMinutes } from '../../parking/utils/dock-format';
import {
  formatAttachmentFileSize,
  getAttachmentFileExtension,
} from './text-task-editor.helpers';
import { TextTaskEditorAttachmentController } from './text-task-editor-attachment.controller';
import {
  TextTaskEditorDraftPersistenceController,
  type TextTaskEditorDraftOwner,
} from './text-task-editor-draft-persistence.controller';
import { TextTaskEditorFocusController } from './text-task-editor-focus.controller';
import { TextTaskEditorPreviewController } from './text-task-editor-preview.controller';
import {
  captureTextTaskEditorContinuity,
  clearTextTaskEditorContinuity,
  consumeTextTaskEditorContinuity,
  peekTextTaskEditorContinuity,
  type TextTaskEditorContinuityField,
} from './text-task-editor-continuity';
import { TEXT_TASK_EDITOR_DRAFT_STORAGE } from './text-task-editor-draft-storage.token';
import { TextTaskEditorSidecarDraftController } from './text-task-editor-sidecar-draft.controller';
import { buildTaskSidecarSummary } from '../../../../utils/task-sidecar';

/**
 * 任务编辑器组件（展开态）
 * 显示任务的完整编辑界面，包括标题、内容、待办、附件和操作按钮
 *
 * 预览模式逻辑：
 * - 默认进入编辑状态时为预览模式
 * - 点击预览区域进入编辑模式
 * - 点击空白区域（组件外部）自动切换回预览模式
 * - 预览模式下隐藏底部操作按钮（添加同级、添加下级、删除）
 */
@Component({
  selector: 'app-text-task-editor',
  standalone: true,
  imports: [CommonModule, SafeMarkdownPipe, TextTaskConnectionsComponent, KnowledgeAnchorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './text-task-editor.component.html',
  styleUrl: './text-task-editor.component.css',
})
export class TextTaskEditorComponent implements OnDestroy {
  private readonly injector = inject(Injector);
  private readonly changeTracker = inject(ChangeTrackerService);
  private readonly uiState = inject(UiStateService);
  private readonly projectState = inject(ProjectStateService);
  private readonly undoService = inject(UndoService);
  private readonly elementRef = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly attachmentService = inject(AttachmentService);
  private readonly toast = inject(ToastService);
  private readonly cdr = inject(ChangeDetectorRef);

  private get taskOpsAdapter(): TaskOperationAdapterService {
    return this.injector.get(TaskOperationAdapterService);
  }

  readonly task = input.required<Task>();
  readonly isMobile = input(false);
  readonly userId = input<string | null>(null);
  readonly projectId = input<string | null>(null);
  readonly connections = input<TaskConnectionInfo | null>(null);
  readonly initialPreview = input(true);
  readonly sidecarSummary = computed(() => buildTaskSidecarSummary(this.task()));

  readonly addSibling = output<void>();
  readonly addChild = output<void>();
  readonly deleteTask = output<void>();
  readonly parkTask = output<void>();
  readonly attachmentError = output<string>();
  readonly openLinkedTask = output<{ taskId: string; event: Event }>();
  readonly previewModeChange = output<boolean>();
  private readonly attachmentController = new TextTaskEditorAttachmentController({
    task: () => this.task(),
    userId: () => this.userId(),
    projectId: () => this.projectId(),
    setUploading: uploading => this.isUploading.set(uploading),
    uploadFile: (userId, projectId, taskId, file) =>
      this.attachmentService.uploadFile(userId, projectId, taskId, file),
    markAsDeleted: attachment => this.attachmentService.markAsDeleted(attachment),
    updateTaskAttachments: (taskId, attachments) =>
      this.taskOpsAdapter.updateTaskAttachments(taskId, attachments),
    emitAttachmentError: message => this.attachmentError.emit(message),
    toast: this.toast,
    openUrl: (url, target) => window.open(url, target),
  });

  readonly isPreview = signal(true);
  readonly showAttachmentList = signal(false);
  readonly isUploading = signal(false);
  private readonly previewController = new TextTaskEditorPreviewController({
    getLocalContent: () => this.localContent(),
    getTask: () => this.task(),
    submitTaskContent: (taskId, value) => this.submitTaskContent(taskId, value),
    setLocalContent: value => this.localContent.set(value),
    enterEditMode: (_field, event) => this.enterEditMode('content', event),
    emitOpenLinkedTask: (taskId, event) => this.openLinkedTask.emit({ taskId, event }),
    markForCheck: () => this.cdr.markForCheck(),
    toast: this.toast,
  });

  // ========== DOM 引用 ==========
  /** 标题输入框引用 */
  private readonly titleInputRef = viewChild<ElementRef<HTMLInputElement>>('titleInput');
  /** 内容输入框引用 */
  private readonly contentInputRef = viewChild<ElementRef<HTMLTextAreaElement>>('contentInput');
  private readonly attentionInputRefs = viewChildren<ElementRef<HTMLInputElement>>('attentionInput');
  readonly isMoreActionsOpen = signal(false);
  protected readonly linkInputOpen = signal(false);
  protected readonly taskStates = [
    { value: 'active', label: '进行中' },
    { value: 'completed', label: '已完成' },
  ] as const;
  protected readonly statusPending = signal(false);
  protected readonly statusFailed = signal(false);
  protected readonly confirmUnpark = signal(false);
  private moreActionsTaskId: string | null = null;

  // ========== Split-Brain 本地状态==========
  /** 本地标题（与 Store 解耦，仅在非聚焦时同步）*/
  protected readonly localTitle = signal('');
  /** 本地内容（与 Store 解耦，仅在非聚焦时同步）*/
  protected readonly localContent = signal('');
  protected readonly previewTitle = computed(() => this.localTitle().trim() || '未命名任务');
  protected readonly hasPreviewContent = computed(() => this.localContent().trim().length > 0);
  protected readonly quickTodoSavePending = signal(false);
  protected readonly quickTodoDraft = signal('');
  private composingAuxiliary = false;
  private readonly sidecarDraft = new TextTaskEditorSidecarDraftController();
  private readonly draftPersistence = new TextTaskEditorDraftPersistenceController({
    storage: inject(TEXT_TASK_EDITOR_DRAFT_STORAGE),
    getTask: () => this.task(),
    getUserId: () => this.userId(),
    captureOwner: taskId => this.captureTextOwner(taskId),
    isOwnerCurrent: owner => this.isTextOwnerCurrent(owner),
    retireSidecarSaveState: () => {
      this.sidecarDraft.plannerSaveState.set('idle');
      this.sidecarDraft.attentionSaveState.set('idle');
    },
    startPlannerSave: () => this.sidecarDraft.startPlannerSave(),
    finishPlannerSave: saved => this.sidecarDraft.finishPlannerSave(saved),
    startAttentionSave: () => this.sidecarDraft.startAttentionSave(),
    finishAttentionSave: (sequence, saved) => this.sidecarDraft.finishAttentionSave(sequence, saved),
    areAttentionRowsEqual: (left, right) => this.sidecarDraft.areAttentionRowsEqual(left, right),
    markForCheck: () => this.cdr.markForCheck(),
  });
  protected readonly textSaveState = this.draftPersistence.textSaveState;
  protected readonly localExpectedMinutes = this.sidecarDraft.localExpectedMinutes;
  protected readonly localWaitMinutes = this.sidecarDraft.localWaitMinutes;
  protected readonly localCognitiveLoad = this.sidecarDraft.localCognitiveLoad;
  protected readonly plannerSaveState = this.sidecarDraft.plannerSaveState;
  protected readonly localAttentionDraft = this.sidecarDraft.localAttentionDraft;
  protected readonly attentionDraftRows = this.sidecarDraft.attentionDraftRows;
  protected readonly attentionSaveState = this.sidecarDraft.attentionSaveState;
  protected readonly isAttentionRowsExpanded = this.sidecarDraft.isAttentionRowsExpanded;
  protected readonly visibleAttentionDraftRows = this.sidecarDraft.visibleAttentionDraftRows;
  protected readonly hiddenAttentionRowCount = this.sidecarDraft.hiddenAttentionRowCount;
  protected readonly getFileExtension = getAttachmentFileExtension;
  protected readonly formatFileSize = formatAttachmentFileSize;
  /** 标题输入框是否聚焦 */
  private isTitleFocused = false;
  /** 内容输入框是否聚焦 */
  private isContentFocused = false;
  private isComponentLive = false;
  private lastFocusedField: TextTaskEditorContinuityField | null = null;
  private textOwner: TextTaskEditorDraftOwner | null = null;
  private isRetiringTextOwner = false;
  private unregisterProjectRetirement = () => {};
  protected readonly focusController = new TextTaskEditorFocusController({
    returnToReading: focus => this.returnToReading(focus),
    elementRef: this.elementRef,
    taskId: () => this.task().id,
  });
  /** IME 输入状态追踪 */
  private readonly composingState: Record<'title' | 'content', boolean> = {
    title: false,
    content: false,
  };
  /** 解锁延迟定时器*/
  private unlockTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private lastConsumedReplay: UndoAppliedReplay | null = this.undoService.appliedReplay();

  constructor() {
    // Split-Brain 核心逻辑：仅在输入框非聚焦时从 Store 同步到本地
    // 这样可避免用户输入时被远程更新覆盖
    try {
      afterRenderEffect({ write: () => {
        if (this.isPreview() && this.localContent()) this.focusController.prepareReadingTodos();
      } });
      effect(() => {
        this.draftPersistence.observeUserId(this.userId());
        const task = this.task();
        if (task) {
          if (this.moreActionsTaskId !== task.id) {
            this.moreActionsTaskId = task.id;
            this.isMoreActionsOpen.set(false);
            this.linkInputOpen.set(false);
            this.quickTodoDraft.set('');
            this.focusController.cancelPreviewPull();
          }
          this.refreshTextOwner(task.id);
          this.syncLocalDraftFromTask(
            task,
            !this.isTitleFocused,
            !this.isContentFocused,
            this.sidecarDraft.shouldSyncAttentionFromTask(task.id),
          );
        }
      });

      effect(() => {
        const replay = this.undoService.appliedReplay();
        if (!replay || replay === this.lastConsumedReplay) {
          return;
        }

        this.lastConsumedReplay = replay;

        const task = this.task();
        if (!task) {
          return;
        }

        const changedFields = replay.taskFieldChanges[task.id];
        if (!changedFields) {
          return;
        }

        if (changedFields.includes('title')) {
          this.localTitle.set(task.title || '');
        }
        if (changedFields.includes('content')) {
          this.localContent.set(task.content || '');
        }
      });
    } catch {
      // 【防御】SW chunk 不一致可能导致 DestroyRef/injection context 丢失
      // 回退：等待 ngOnInit/effect 在可用的输入上下文中完成初始化。
    }
  }

  ngOnDestroy(): void {
    this.captureEditorContinuity();
    this.isComponentLive = false;
    this.persistCurrentEdits();
    this.textOwner = null;
    this.draftPersistence.retireCurrentOwner();
    this.unregisterProjectRetirement();
    this.focusController.clearFocusRequestTimer();
    this.focusController.clearDocumentClickGuard();

    // 清理所有未完成的解锁定时器
    for (const timer of this.unlockTimers.values()) {
      clearTimeout(timer);
    }
    this.unlockTimers.clear();
  }

  /**
   * 从 DOM 同步最新值并持久化
   * 确保 IME 输入和快速关闭场景下数据不丢失
   */
  private persistCurrentEdits(): void {
    const task = this.task?.();
    if (!task) return;

    // 从 DOM 直接读取最新值（绕过 Angular 数据绑定的延迟）
    const titleEl = this.elementRef.nativeElement.querySelector(
      '[data-testid="task-title-input"]',
    ) as HTMLInputElement | null;
    const contentEl = this.contentInputRef()?.nativeElement;

    const currentTitle = titleEl?.value ?? this.localTitle();
    const currentContent = contentEl?.value ?? this.localContent();

    // 与当前 Store 中的任务比较，只有真正有变化才保存
    if (currentTitle !== task.title) {
      if (this.composingState.title) this.draftPersistence.retainTextDraft('title', task.id, currentTitle);
      else void this.submitTaskTitle(task.id, currentTitle);
    }
    if (currentContent !== task.content) {
      if (this.composingState.content) this.draftPersistence.retainTextDraft('content', task.id, currentContent);
      else void this.submitTaskContent(task.id, currentContent);
    }
    this.persistVisibleAttentionInputs();
  }

  private submitTaskTitle(taskId: string, value: string): Promise<boolean> {
    return this.draftPersistence.submitText('title', taskId, value, () =>
      this.taskOpsAdapter.updateTaskTitle(taskId, value),
    );
  }

  private submitTaskContent(taskId: string, value: string): Promise<boolean> {
    return this.draftPersistence.submitText('content', taskId, value, () =>
      this.taskOpsAdapter.updateTaskContent(taskId, value),
    );
  }

  private persistVisibleAttentionInputs(): void {
    const attentionInputs = this.attentionInputRefs();
    const inputElements = attentionInputs.length > 0
      ? attentionInputs.map(inputRef => inputRef.nativeElement)
      : Array.from(this.elementRef.nativeElement.querySelectorAll('[data-testid="task-attention-input"]')) as HTMLInputElement[];
    if (inputElements.length === 0) return;

    const visibleRows = this.visibleAttentionDraftRows();
    const rows = [...this.attentionDraftRows()];
    let hasChanged = false;

    inputElements.forEach((inputEl, visibleIndex) => {
      const rowIndex = visibleRows[visibleIndex]?.index;
      if (rowIndex === undefined) return;

      const currentText = inputEl.value;
      const currentRow = rows[rowIndex] ?? { text: '', level: 'info', done: false };
      if (currentText !== currentRow.text) {
        rows[rowIndex] = { ...currentRow, text: currentText };
        hasChanged = true;
      }
    });

    if (hasChanged) {
      this.setAttentionDraftRows(rows);
    }
  }

  // ========== Split-Brain 锁定辅助方法 ==========

  /** 锁定任务字段（防止远程更新覆盖本地编辑） */
  private lockTaskFields(taskId: string, fields: string[]): void {
    const projectId = this.resolveProjectId();
    if (!projectId) return;
    for (const field of fields) {
      this.changeTracker.lockTaskField(taskId, projectId, field, ChangeTrackerService.TEXT_INPUT_LOCK_TIMEOUT_MS);
    }
  }

  /** 解锁任务字段 */
  private unlockTaskFields(taskId: string, fields: string[], projectId = this.resolveProjectId()): void {
    if (!projectId) return;
    for (const field of fields) {
      this.changeTracker.unlockTaskField(taskId, projectId, field);
    }
  }

  private resolveProjectId(): string | null {
    return this.projectId() || this.projectState.activeProjectId();
  }

  private refreshTextOwner(taskId: string): void {
    const owner = this.projectState.captureActiveProjectOwner();
    const current = this.textOwner;
    if (owner.projectId !== this.resolveProjectId()) {
      this.resetStatusControls();
      this.textOwner = null;
    } else if (!current || current.projectId !== owner.projectId
      || current.generation !== owner.generation || current.taskId !== taskId) {
      this.resetStatusControls();
      this.quickTodoDraft.set('');
      this.textOwner = { ...owner, taskId };
    }
  }

  private captureTextOwner(taskId = this.task().id): TextTaskEditorDraftOwner | null {
    const owner = this.textOwner;
    if (!owner || owner.taskId !== taskId || this.resolveProjectId() !== owner.projectId) return null;
    const projectCurrent = this.isRetiringTextOwner
      ? this.projectState.activeProjectId() === owner.projectId
      : this.projectState.isActiveProjectOwnerCurrent(owner);
    return projectCurrent ? owner : null;
  }

  private isTextOwnerCurrent(owner: TextTaskEditorDraftOwner): boolean {
    return this.captureTextOwner(owner.taskId) === owner;
  }

  private scheduleUnlock(field: string, unlock: () => void): void {
    // 显式 undefined 判断：timer handle 为 0 时也要清理，否则 stale 解锁回调会在
    // 用户聚焦编辑期间提前解锁字段，让远程同步覆盖正在输入的内容
    const existingTimer = this.unlockTimers.get(field);
    if (existingTimer !== undefined) clearTimeout(existingTimer);
    this.unlockTimers.set(field, setTimeout(() => {
      unlock(); this.unlockTimers.delete(field);
    }, 10000));
  }

  @HostListener('document:pointerdown', ['$event'])
  rememberSelection(event: PointerEvent): void {
    this.focusController.rememberSelection(event, this.isPreview());
  }

  @HostListener('document:pointerup')
  @HostListener('document:pointercancel')
  endSelection(): void { this.focusController.endSelection(); }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (this.focusController.shouldReturnOnClick(event, this.isComposing())) this.returnToReading();
  }

  @HostListener('compositionstart')
  onEditorCompositionStart(): void { this.composingAuxiliary = true; }

  @HostListener('compositionend')
  onEditorCompositionEnd(): void { this.composingAuxiliary = false; }

  private isComposing(): boolean {
    return this.composingAuxiliary || this.composingState.title || this.composingState.content;
  }

  onEditorEscape(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || this.isComposing()) return;
    if (this.linkInputOpen() && this.focusController.dismissLinkInput(event)) this.toggleLinkInput();
    else if (this.focusController.acceptsEscape(event)) {
      if (this.confirmUnpark() || this.isMoreActionsOpen()) this.closeMoreActions(event);
      else if (!this.isPreview() && this.focusController.dismissSelectionFirst(event)) this.returnToReading(true);
    }
  }

  returnToReading(restoreFocus = false): void {
    if (this.isPreview() || this.isComposing()) return;
    this.focusController.blurActiveField();
    this.setPreviewMode();
    if (restoreFocus) this.focusController.restoreTitleFocus(this.injector, () => this.isComponentLive && this.isPreview());
  }

  ngOnInit() {
    this.isComponentLive = true;
    this.draftPersistence.observeUserId(this.userId());
    this.refreshTextOwner(this.task().id);
    this.unregisterProjectRetirement = this.projectState.registerBeforeActiveProjectChange(previousProjectId => {
      if (!this.textOwner || this.textOwner.projectId !== previousProjectId) return;
      this.isRetiringTextOwner = true;
      try { this.persistCurrentEdits(); }
      finally {
        this.isRetiringTextOwner = false;
        this.textOwner = null;
        this.draftPersistence.retireCurrentOwner();
      }
    });
    this.isPreview.set(this.initialPreview());
    this.syncLocalDraftFromTask(this.task(), true, true, true);
    this.scheduleContinuityRestore();
  }

  private resetStatusControls(): void {
    this.composingAuxiliary = false;
    this.confirmUnpark.set(false);
    this.statusPending.set(false);
    this.statusFailed.set(false);
  }

  private currentStatusTask(task: Task): Task | null {
    const current = this.projectState.getTask(task.id);
    if (!current || current.id !== task.id || current.deletedAt || current.status !== task.status) return null;
    return current.status === 'active' || current.status === 'completed' ? current : null;
  }

  async chooseStatus(next: 'active' | 'completed', confirmed = false): Promise<void> {
    if (this.isPreview() || this.statusPending() || this.isComposing()) return;
    const task = this.task();
    const owner = this.captureTextOwner(task.id);
    const current = this.currentStatusTask(task);
    if (!owner || !current) {
      this.confirmUnpark.set(false);
      this.statusFailed.set(true);
      return;
    }
    if (next === current.status) {
      this.confirmUnpark.set(false);
      return;
    }
    if (confirmed && !this.confirmUnpark()) return;
    if (next === 'completed' && current.parkingMeta?.state === 'parked' && !confirmed) {
      this.confirmUnpark.set(true);
      this.statusFailed.set(false);
      return;
    }

    this.confirmUnpark.set(false);
    this.statusFailed.set(false);
    this.statusPending.set(true);
    let saved = false;
    try {
      saved = await this.taskOpsAdapter.updateTaskStatus(task.id, next, owner.projectId);
    } catch {
      // The pressed state always follows the authoritative task, including after a failed save.
    } finally {
      if (this.isComponentLive && this.isTextOwnerCurrent(owner)) {
        this.statusPending.set(false);
        this.statusFailed.set(!saved);
      }
    }
  }

  editPlan(field: 'expected' | 'wait' | 'load', event: MouseEvent): void {
    if (!this.isPreview() || this.isComposing() || this.focusController.keepReadingSelection(event)) return;
    this.isPreview.set(false);
    this.previewModeChange.emit(false);
    this.focusController.focusAfterRender(this.injector, '[data-plan-field="' + field + '"]');
  }

  toggleLinkInput(): void {
    if (this.isComposing()) return;
    this.focusController.toggleLinkInput(this.injector, this.linkInputOpen);
  }

  toggleMoreActions(event: Event): void {
    event.stopPropagation();
    this.isMoreActionsOpen.update(open => !open);
  }

  closeMoreActions(event?: Event): void {
    if (this.confirmUnpark()) {
      this.confirmUnpark.set(false);
      event?.stopPropagation();
      event?.preventDefault();
      this.elementRef.nativeElement.querySelector<HTMLButtonElement>('[data-task-state="completed"]')?.focus();
      return;
    }
    if (!this.isMoreActionsOpen()) return;
    event?.stopPropagation();
    event?.preventDefault();
    this.isMoreActionsOpen.set(false);
    this.elementRef.nativeElement.querySelector<HTMLButtonElement>('[data-testid="task-more-actions-trigger"]')?.focus();
  }

  onSecondaryAction(action: 'park' | 'delete', event: Event): void {
    event.stopPropagation();
    clearTextTaskEditorContinuity();
    this.lastFocusedField = null;
    this.isMoreActionsOpen.set(false);
    if (action === 'park') {
      this.parkTask.emit();
    } else {
      this.deleteTask.emit();
    }
  }

  togglePreview(): void {
    if (this.isPreview()) this.enterEditMode('content');
    else this.setPreviewMode();
  }

  enterEditMode(field: 'title' | 'content', triggerEvent?: Event) {
    if (field === 'title' && triggerEvent instanceof MouseEvent && triggerEvent.detail > 0 &&
        this.focusController.keepReadingSelection(triggerEvent)) return;
    if (this.isPreview()) {
      this.focusController.armOutsideClickGuard(triggerEvent);
      this.confirmUnpark.set(false);
      this.isPreview.set(false);
      this.previewModeChange.emit(false);
    }

    this.focusController.focusEditorField(field);
  }

  /**
   * 外部调用：强制切换到预览模式
   */
  setPreviewMode() {
    if (!this.isPreview()) {
      this.focusController.cancelPreviewPull();
      this.linkInputOpen.set(false);
      this.confirmUnpark.set(false);
      this.isMoreActionsOpen.set(false);
      clearTextTaskEditorContinuity();
      this.lastFocusedField = null;
      this.isPreview.set(true);
      this.previewModeChange.emit(true);
      this.focusController.clearFocusRequestTimer();
    }
  }

  /**
   * 输入框聚焦处理（Split-Brain 模式核心）   * 1. 标记全局编辑状态   * 2. 锁定对应字段，防止远程更新覆盖
   * 3. 标记本地聚焦状态，阻止 Store->Local 同步
   */
  onInputFocus(field: 'title' | 'content' | 'todo') {
    this.uiState.markEditing();
    if (field === 'todo') return;
    this.lastFocusedField = field;
    this.captureEditorContinuity();
    if (field === 'title') this.isTitleFocused = true;
    else this.isContentFocused = true;
    const timer = this.unlockTimers.get(field);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.unlockTimers.delete(field);
    }
    this.lockTaskFields(this.task().id, [field]);
  }

  /**
   * 输入框失焦处理（Split-Brain 模式核心）
   * 1. 从 DOM 读取最新值（确保 IME 输入的最终值）
   * 2. 提交本地内容到 Store
   * 3. 延迟后解锁字段（等待同步完成，防止回声覆盖）
   */
  onInputBlur(field: 'title' | 'content' | 'todo') {
    this.focusController.endSelection();
    if (field !== 'todo' && this.focusController.resolveEditorFieldElement(field)?.isConnected) {
      // 用户主动移开焦点时失效；节点被卸载时保留编辑意图供被动重挂载恢复。
      this.lastFocusedField = null;
      clearTextTaskEditorContinuity();
    }

    if (field === 'title') {
      const currentTask = this.task();
      const unlockProjectId = this.resolveProjectId();
      // 从 DOM 读取最新值（确保 IME 输入完成后的最终值）
      const titleEl = this.titleInputRef()?.nativeElement;
      const currentTitle = titleEl?.value ?? this.localTitle();
      this.localTitle.set(currentTitle);

      // 未完成的 IME composition 不提交，仅保留可恢复草稿
      if (this.composingState.title) this.draftPersistence.retainTextDraft('title', currentTask.id, currentTitle);
      else void this.submitTaskTitle(currentTask.id, currentTitle);

      this.scheduleUnlock('title', () => {
        this.isTitleFocused = false;
        this.unlockTaskFields(currentTask.id, ['title'], unlockProjectId);
      });
    } else if (field === 'content') {
      const currentTask = this.task();
      const unlockProjectId = this.resolveProjectId();
      // 从 DOM 读取最新值
      const contentEl = this.contentInputRef()?.nativeElement;
      const currentContent = contentEl?.value ?? this.localContent();
      this.localContent.set(currentContent);

      // 未完成的 IME composition 不提交，仅保留可恢复草稿
      if (this.composingState.content) this.draftPersistence.retainTextDraft('content', currentTask.id, currentContent);
      else void this.submitTaskContent(currentTask.id, currentContent);

      this.scheduleUnlock('content', () => {
        this.isContentFocused = false;
        this.unlockTaskFields(currentTask.id, ['content'], unlockProjectId);
      });
    }
  }

  /**
   * 标题输入处理
   * 即时更新本地草稿，输入法组字期间暂缓提交
   */
  onTitleInput(value: string) {
    this.localTitle.set(value);
    this.captureEditorContinuity();
    if (this.composingState.title) this.draftPersistence.retainTextDraft('title', this.task().id, value);
    else void this.submitTaskTitle(this.task().id, value);
  }

  /**
   * 内容输入处理
   * 即时更新本地草稿，输入法组字期间暂缓提交
   */
  onContentInput(value: string) {
    this.localContent.set(value);
    this.captureEditorContinuity();
    if (this.composingState.content) this.draftPersistence.retainTextDraft('content', this.task().id, value);
    else void this.submitTaskContent(this.task().id, value);
  }

  // ========== IME Composition 处理 ==========

  /**
   * IME 输入开始（如中文拼音输入）
   * 标记正在进行 composition，避免中间态被提交
   */
  onCompositionStart(field: 'title' | 'content'): void {
    this.composingState[field] = true;
    this.captureEditorContinuity();
  }

  /**
   * IME 输入完成
   * 立即同步最终值到本地状态并提交到 Store
   */
  onCompositionEnd(field: 'title' | 'content', value: string): void {
    this.composingState[field] = false;
    this.captureEditorContinuity();
    if (field === 'title') {
      this.localTitle.set(value);
      void this.submitTaskTitle(this.task().id, value);
    } else if (field === 'content') {
      this.localContent.set(value);
      void this.submitTaskContent(this.task().id, value);
    }
  }


  async onExpectedMinutesChange(value: string): Promise<boolean> {
    const taskId = this.task().id;
    const draftValue = this.sidecarDraft.setExpectedMinutes(value);
    return this.draftPersistence.submitPlanner('expectedMinutes', taskId, draftValue,
      () => this.taskOpsAdapter.updateTaskExpectedMinutes(taskId, parseOptionalMinutes(value)),
    );
  }

  async onWaitMinutesChange(value: string): Promise<boolean> {
    const taskId = this.task().id;
    const draftValue = this.sidecarDraft.setWaitMinutes(value);
    return this.draftPersistence.submitPlanner('waitMinutes', taskId, draftValue,
      () => this.taskOpsAdapter.updateTaskWaitMinutes(taskId, parseOptionalMinutes(value)),
    );
  }

  async onCognitiveLoadChange(value: string): Promise<boolean> {
    const taskId = this.task().id;
    const { draftValue, persistedValue } = this.sidecarDraft.setCognitiveLoad(value);
    return this.draftPersistence.submitPlanner('cognitiveLoad', taskId, draftValue,
      () => this.taskOpsAdapter.updateTaskCognitiveLoad(taskId, persistedValue),
    );
  }

  onAttentionInput(value: string): void {
    this.setAttentionDraftRows(this.sidecarDraft.setAttentionRowsFromText(value, this.task().attentionMeta));
  }

  onAttentionRowInput(index: number, value: string): void {
    this.setAttentionDraftRows(this.sidecarDraft.setAttentionRowText(index, value));
  }

  addAttentionRow(): void {
    this.sidecarDraft.addAttentionRowLocal();
    this.focusController.focusAfterRender(this.injector, '.text-task-attention-row:last-child input');
  }

  toggleAttentionRowsExpanded(): void {
    this.sidecarDraft.toggleAttentionRowsExpanded();
  }

  removeAttentionRow(index: number): void {
    this.setAttentionDraftRows(this.sidecarDraft.removeAttentionRow(index));
  }

  private setAttentionDraftRows(rows: TaskAttentionDraftItem[]): void {
    this.sidecarDraft.setAttentionRows(rows);
    void this.persistAttentionDraftRows(rows);
  }

  private syncLocalDraftFromTask(task: Task, syncTitle: boolean, syncContent: boolean, syncAttention: boolean): void {
    const persistedDraft = this.draftPersistence.readDraft(task.id);
    if (syncTitle) {
      const title = persistedDraft?.title ?? task.title ?? '';
      this.draftPersistence.syncTextField('title', task.id, title, next => this.localTitle.set(next));
    }
    if (syncContent) {
      const content = persistedDraft?.content ?? task.content ?? '';
      this.draftPersistence.syncTextField('content', task.id, content, next => this.localContent.set(next));
    }
    this.draftPersistence.settleTextFailures(task);
    if (!this.draftPersistence.shouldKeepSidecarDraft(task.id)) {
      this.sidecarDraft.syncFromTask({ task, persistedDraft, syncAttention });
    }
  }

  private persistAttentionDraftRows(rows: TaskAttentionDraftItem[]): Promise<boolean> {
    const currentTask = this.task();
    this.sidecarDraft.markAttentionCommitted(currentTask.id);
    return this.draftPersistence.submitAttention(
      currentTask.id, rows,
      () => this.taskOpsAdapter.updateTaskAttentionItems(currentTask.id, rows),
    );
  }

  onAttentionFocus(): void {
    this.sidecarDraft.markAttentionFocused();
    this.uiState.markEditing();
    const existingTimer = this.unlockTimers.get('attentionMeta');
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.unlockTimers.delete('attentionMeta');
    }
    this.lockTaskFields(this.task().id, ['attentionMeta']);
  }

  onAttentionBlur(): void {
    const currentTask = this.task();
    this.sidecarDraft.markAttentionBlurred(currentTask.id);
    const unlockProjectId = this.resolveProjectId();
    this.persistVisibleAttentionInputs();
    this.trimEmptyAttentionDraftRowsLocal();
    this.scheduleUnlock('attentionMeta', () => {
      this.unlockTaskFields(currentTask.id, ['attentionMeta'], unlockProjectId);
    });
  }

  private trimEmptyAttentionDraftRowsLocal(): void {
    const trimmedRows = this.sidecarDraft.trimEmptyAttentionRows();
    if (trimmedRows) {
      void this.persistAttentionDraftRows(trimmedRows);
    }
  }

  /**
   * Markdown 预览区域点击处理
   * 点击待办 checkbox 时切换完成状态；点击其他区域进入编辑模式
   */
  async onPreviewClick(event: MouseEvent): Promise<void> {
    await this.focusController.activateReadingItem(event, () => this.previewController.onPreviewClick(event), this.injector);
  }

  /**
   * 待办追加前让正文先落盘：等待进行中的正文保存，再保存正文框里仍未落盘的可见编辑。
   * 没有待保存正文时同步返回 true；任何一步失败或正在输入法组字时返回 false（fail-closed）。
   */
  private settleContentBeforeAppend(taskId: string): true | Promise<boolean> {
    const visible = () => this.contentInputRef()?.nativeElement.value ?? this.localContent();
    const stored = () => this.projectState.getTask(taskId)?.content ?? this.task().content ?? '';
    if (!this.draftPersistence.hasPendingTextSubmission('content') && visible() === stored()) return true;
    return (async () => {
      if (!(await this.draftPersistence.awaitLatestTextSubmission('content'))) return false;
      if (!this.isComponentLive || this.task().id !== taskId) return false;
      const current = visible();
      if (current === stored()) return true;
      if (this.composingState.content) return false;
      this.localContent.set(current);
      return this.submitTaskContent(taskId, current);
    })();
  }

  onQuickTodoEnter(event: KeyboardEvent, input: HTMLInputElement): void {
    if (this.isComposing() || event.isComposing || event.keyCode === 229 || event.repeat) return;
    event.preventDefault();
    void this.addQuickTodo(input);
  }

  async addQuickTodo(inputElement: HTMLInputElement): Promise<boolean> {
    if (this.quickTodoSavePending() || this.composingAuxiliary) return false;

    const submittedValue = inputElement.value;
    const text = submittedValue.trim();
    if (!text) return false;

    const taskId = this.task().id;
    this.quickTodoSavePending.set(true);
    try {
      // 待办追加在 Store 正文末尾：先把正文框里可见但尚未落盘的编辑存下来，
      // 否则追加会基于旧正文，随后的正文保存又会把新待办覆盖掉。
      const settled = this.settleContentBeforeAppend(taskId);
      if (settled !== true && !(await settled)) return false;

      const saved = await this.taskOpsAdapter.addTodoItem(taskId, text);
      if (!saved) return false;

      if (this.isComponentLive && this.task().id === taskId) {
        // 正文框失焦后仍锁定 10s，Store→本地同步被跳过；这里直接把追加后的正文回填，
        // 让 markdown 待办立即出现在正文里，后续正文编辑也基于包含待办的版本。
        const storedContent = this.projectState.getTask(taskId)?.content ?? this.task().content ?? '';
        this.draftPersistence.syncTextField('content', taskId, storedContent, next => this.localContent.set(next));
        this.cdr.markForCheck();
        if (inputElement.value === submittedValue) {
          inputElement.value = '';
          if (this.quickTodoDraft() === submittedValue) this.quickTodoDraft.set('');
          // A disconnected control cannot take focus or steal it from the reading view.
          inputElement.focus();
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      this.quickTodoSavePending.set(false);
    }
  }

  async onAttachmentsChange(attachments: Attachment[]): Promise<void> {
    const persisted = await this.taskOpsAdapter.updateTaskAttachments(this.task().id, attachments);
    if (!persisted) {
      this.attachmentError.emit('附件本地保存失败，请释放浏览器存储空间后重试');
    }
  }

  // ========== 移动端附件管理方法 ==========

  toggleAttachmentList() {
    this.showAttachmentList.update(v => !v);
  }

  async onMobileFileSelect(event: Event) {
    const input = event.target as HTMLInputElement;
    await this.attachmentController.onMobileFileSelect(input);
  }

  async deleteAttachment(attachment: Attachment, event: Event) {
    await this.attachmentController.deleteAttachment(attachment, event);
  }

  onAddSiblingAction(event: Event): void {
    event.stopPropagation();
    clearTextTaskEditorContinuity();
    this.lastFocusedField = null;
    this.addSibling.emit();
  }

  onAddChildAction(event: Event): void {
    event.stopPropagation();
    clearTextTaskEditorContinuity();
    this.lastFocusedField = null;
    this.addChild.emit();
  }

  private scheduleContinuityRestore(): void {
    afterNextRender({
      write: () => {
        if (!this.isComponentLive || this.isPreview()) return;
        const identity = this.continuityIdentity();
        const session = peekTextTaskEditorContinuity(identity);
        if (!session) return;

        if (!this.focusController.canRestoreFocus()) {
          clearTextTaskEditorContinuity();
          return;
        }

        const input = this.focusController.resolveEditorFieldElement(session.field);
        if (!input) {
          clearTextTaskEditorContinuity();
          return;
        }
        input.focus({ preventScroll: true });
        const max = input.value.length;
        input.setSelectionRange(
          Math.min(session.selectionStart, max),
          Math.min(session.selectionEnd, max),
          session.selectionDirection,
        );
        consumeTextTaskEditorContinuity(identity, session);
        this.cdr.markForCheck();
      },
    }, { injector: this.injector });
  }

  private captureEditorContinuity(): void {
    if (this.isPreview()) return;
    const active = document.activeElement as HTMLElement | null;
    const titleEl = this.focusController.resolveEditorFieldElement('title');
    const contentEl = this.focusController.resolveEditorFieldElement('content');
    const field: TextTaskEditorContinuityField | null = active === titleEl
      ? 'title'
      : active === contentEl
        ? 'content'
        : this.lastFocusedField;
    if (!field) return;
    const input = field === 'title' ? titleEl : contentEl;
    if (!input) return;
    captureTextTaskEditorContinuity({
      ...this.continuityIdentity(),
      field,
      selectionStart: input.selectionStart ?? 0,
      selectionEnd: input.selectionEnd ?? 0,
      selectionDirection: input.selectionDirection ?? 'none',
      composing: this.composingState[field],
    });
  }

  private continuityIdentity() {
    const owner = this.projectState.captureActiveProjectOwner();
    return {
      userId: this.userId(),
      projectId: owner.projectId,
      ownerGeneration: owner.generation,
      taskId: this.task().id,
    };
  }

  previewImage(attachment: Attachment) {
    this.attachmentController.previewImage(attachment);
  }

}
