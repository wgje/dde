import { afterNextRender, effect, inject, Injectable, type Injector, signal } from '@angular/core';
import { ProjectStateService } from '../../../../services/project-state.service';
import { ChangeTrackerService } from '../../../../services/change-tracker.service';
import { LoggerService } from '../../../../services/logger.service';
import { UndoService, type UndoAppliedReplay } from '../../../../services/undo.service';
import { Task } from '../../../../models';
import { clearActiveTextSelection, hasActiveTextSelection, isInteractiveSelectionTarget } from '../../../../utils/text-selection';

/**
 * 任务详情面板：Split-Brain 表单状态管理服务
 * 
 * 职责：
 * - 本地编辑缓冲（localTitle / localContent）
 * - 聚焦锁定，防止远程覆盖正在编辑的字段
 * - 编辑/预览模式切换（含节流保护）
 * - 任务切换时的保护机制，防止 ngModelChange 误发射
 * 
 * 使用方式：在组件 providers 中提供，组件注入后调用 init() 传入 task signal
 */
@Injectable()
export class FlowTaskDetailFormService {
  private readonly projectState = inject(ProjectStateService);
  private readonly changeTracker = inject(ChangeTrackerService);
  private readonly loggerService = inject(LoggerService);
  private readonly undoService = inject(UndoService);
  private readonly logger = this.loggerService.category('FlowTaskDetailForm');

  // ========== Split-Brain 本地状态 ==========
  /** 本地标题（与 Store 解耦，仅在非聚焦时同步） */
  readonly localTitle = signal('');
  /** 本地内容（与 Store 解耦，仅在非聚焦时同步） */
  readonly localContent = signal('');
  /** 编辑模式状态（默认为预览模式） */
  readonly isEditMode = signal(false);
  /** 防止快速点击的节流标记 */
  readonly isTogglingMode = signal(false);

  /** 标题输入框是否聚焦 */
  isTitleFocused = false;
  /** 内容输入框是否聚焦 */
  isContentFocused = false;
  /** 标记是否正在进行文本选择 */
  isSelecting = false;

  /** 解锁延迟定时器 */
  private unlockTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private readonly focusedFieldTaskIds = new Map<'title' | 'content', string>();
  /** 跟踪当前任务 ID，用于检测任务切换 */
  private currentTaskId: string | null = null;
  /**
   * 任务切换保护标志
   * 在任务切换期间阻止 ngModelChange 事件发射，防止旧任务的值被错误地发射到新任务
   */
  private isTaskSwitching = false;
  private lastConsumedReplay: UndoAppliedReplay | null = this.undoService.appliedReplay();
  private readonly pendingSubmittedDrafts = new Map<'title' | 'content', { taskId: string; value: string }>();

  /**
   * 初始化 Split-Brain 同步 effect
   * 必须在组件 constructor 中、injection context 下调用
   */
  initSyncEffect(taskSignal: () => Task | null): void {
    effect(() => {
      const task = taskSignal();
      if (task) {
        const taskChanged = this.currentTaskId !== task.id;
        if (taskChanged) {
          this.handleTaskSwitch(task);
        } else {
          // 同一任务：仅当输入框未聚焦时才同步
          if (!this.isTitleFocused) {
            const title = task.title || '';
            if (!this.shouldKeepPendingSubmittedDraft('title', task.id, title)) {
              this.localTitle.set(title);
            }
          }
          if (!this.isContentFocused) {
            const content = task.content || '';
            if (!this.shouldKeepPendingSubmittedDraft('content', task.id, content)) {
              this.localContent.set(content);
            }
          }
          this.clearSettledPendingDrafts(task);
        }
      } else {
        this.handleTaskClear();
      }
    });

    effect(() => {
      const replay = this.undoService.appliedReplay();
      if (!replay || replay === this.lastConsumedReplay) {
        return;
      }

      this.lastConsumedReplay = replay;

      const task = taskSignal();
      if (!task) {
        return;
      }

      const changedFields = replay.taskFieldChanges[task.id];
      if (!changedFields) {
        return;
      }

      if (changedFields.includes('title')) {
        this.localTitle.set(task.title || '');
        this.pendingSubmittedDrafts.delete('title');
      }
      if (changedFields.includes('content')) {
        this.localContent.set(task.content || '');
        this.pendingSubmittedDrafts.delete('content');
      }
    });
  }

  /** 锁定任务字段（防止远程覆盖本地编辑） */
  lockTaskFields(taskId: string, fields: string[]): void {
    const projectId = this.projectState.activeProjectId();
    if (!projectId) return;

    for (const field of fields) {
      this.changeTracker.lockTaskField(taskId, projectId, field, ChangeTrackerService.TEXT_INPUT_LOCK_TIMEOUT_MS);
    }
  }

  /** 解锁任务字段 */
  unlockTaskFields(taskId: string, fields: string[]): void {
    const projectId = this.projectState.activeProjectId();
    if (!projectId) return;

    for (const field of fields) {
      this.changeTracker.unlockTaskField(taskId, projectId, field);
    }
  }

  /** 输入框聚焦处理 */
  onInputFocus(field: 'title' | 'content', task: Task | null): void {
    if (!task) return;

    if (field === 'title') {
      this.isTitleFocused = true;
      this.focusedFieldTaskIds.set('title', task.id);
      const existingTimer = this.unlockTimers.get('title');
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.unlockTimers.delete('title');
      }
      this.lockTaskFields(task.id, ['title']);
    } else if (field === 'content') {
      this.isContentFocused = true;
      this.focusedFieldTaskIds.set('content', task.id);
      const existingTimer = this.unlockTimers.get('content');
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.unlockTimers.delete('content');
      }
      this.lockTaskFields(task.id, ['content']);
    }
  }

  /**
   * 输入框失焦处理
   * @returns 需要发射的事件数据（由组件负责 emit）
   */
  onInputBlur(field: 'title' | 'content', task: Task | null): { field: string; taskId: string; value: string } | null {
    if (!task) return null;

    if (field === 'title') {
      const value = this.localTitle();
      this.protectSubmittedDraft('title', task.id, value);
      const timer = setTimeout(() => {
        this.isTitleFocused = false;
        this.focusedFieldTaskIds.delete('title');
        this.unlockTaskFields(task.id, ['title']);
        this.unlockTimers.delete('title');
      }, 10000);
      this.unlockTimers.set('title', timer);
      return { field: 'title', taskId: task.id, value };
    } else if (field === 'content') {
      const value = this.localContent();
      this.protectSubmittedDraft('content', task.id, value);
      const timer = setTimeout(() => {
        this.isContentFocused = false;
        this.focusedFieldTaskIds.delete('content');
        this.unlockTaskFields(task.id, ['content']);
        this.unlockTimers.delete('content');
      }, 10000);
      this.unlockTimers.set('content', timer);
      return { field: 'content', taskId: task.id, value };
    }
    return null;
  }

  /**
   * 本地标题变更
   * @returns 需要发射的事件数据，任务切换期间返回 null
   */
  onLocalTitleChange(value: string, task: Task | null): { taskId: string; title: string } | null {
    if (this.isTaskSwitching) {
      this.logger.debug('任务切换中，跳过 titleChange 发射');
      return null;
    }

    this.localTitle.set(value);
    this.pendingSubmittedDrafts.delete('title');
    if (task) {
      return { taskId: task.id, title: value };
    }
    return null;
  }

  /**
   * 本地内容变更
   * @returns 需要发射的事件数据，任务切换期间返回 null
   */
  onLocalContentChange(value: string, task: Task | null): { taskId: string; content: string } | null {
    if (this.isTaskSwitching) {
      this.logger.debug('任务切换中，跳过 contentChange 发射');
      return null;
    }

    this.localContent.set(value);
    this.pendingSubmittedDrafts.delete('content');
    if (task) {
      return { taskId: task.id, content: value };
    }
    return null;
  }

  focusWritingField(host: HTMLElement, injector: Injector, currentId: () => string | undefined,
      taskId: string, field: 'title' | 'content'): void {
    afterNextRender(() => {
      if (!this.isEditMode() || currentId() !== taskId || !host.isConnected) return;
      const active = document.activeElement;
      if (active && active !== document.body && !active.matches('[data-flow-mode]')) return;
      const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        field === 'title' ? '.flow-detail-title-field input' : '.flow-detail-content-field textarea',
      );
      if (!input) return;
      input.focus();
      queueMicrotask(() => {
        if (document.activeElement !== input || currentId() !== taskId) return;
        if (field === 'title') input.select();
        else input.setSelectionRange(input.value.length, input.value.length);
      });
    }, { injector });
  }

  onWritingEscape(event: KeyboardEvent, host: HTMLElement, injector: Injector): void {
    if (event.defaultPrevented || !this.isEditMode()) return;
    if (event.isComposing || event.keyCode === 229 || event.repeat) {
      event.stopPropagation();
      return;
    }
    const field = event.target;
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
    event.stopPropagation();
    event.preventDefault();
    if (field.selectionStart !== field.selectionEnd) {
      field.setSelectionRange(field.selectionEnd, field.selectionEnd);
      return;
    }
    if (field.closest('.flow-detail-quick-todo-field') && field.value.trim()) {
      field.blur();
      return;
    }
    field.blur();
    this.isEditMode.set(false);
    this.isTogglingMode.set(false);
    const trigger = host.querySelector<HTMLButtonElement>('[data-flow-mode]');
    const previousId = this.currentTaskId;
    afterNextRender(() => {
      if (!trigger?.isConnected || this.isEditMode() || this.currentTaskId !== previousId) return;
      if (document.activeElement === document.body || !document.activeElement) trigger.focus({ preventScroll: true });
    }, { injector });
  }

  /** 切换编辑模式（带节流保护，防止 Rage Click） */
  toggleEditMode(): void {
    if (this.isTogglingMode()) {
      this.logger.debug('toggleEditMode: 节流中，忽略点击');
      return;
    }

    this.isTogglingMode.set(true);
    const newMode = !this.isEditMode();
    this.logger.debug(`toggleEditMode: 当前模式 = ${this.isEditMode()} → 新模式 = ${newMode}`);
    this.isEditMode.update(v => !v);

    setTimeout(() => {
      this.isTogglingMode.set(false);
    }, 300);
  }

  /**
   * 判断点击/触摸事件是否应导致退出编辑模式
   * @returns true 表示应切换到预览模式
   */
  shouldExitEditMode(target: HTMLElement, containerElement: HTMLElement): boolean {
    if (!this.isEditMode()) return false;
    if (this.isSelecting) return false;

    const clickedInsideContainer = containerElement.contains(target);
    const isInteractiveTarget = isInteractiveSelectionTarget(target)
      || (target instanceof Element && !!target.closest('label.nf-outlined-field, [tabindex="0"], [role="dialog"]'));
    const isInteractiveElement = clickedInsideContainer && isInteractiveTarget;
    const selection = window.getSelection();
    const activeElement = this.getScopedActiveElement(containerElement);

    if (this.hasScopedTextSelection(containerElement, selection, activeElement)) {
      if (isInteractiveElement) {
        return false;
      }

      clearActiveTextSelection(selection, activeElement);
      if (!isInteractiveTarget) {
        return false;
      }
    }

    if (isInteractiveElement) {
      this.logger.debug('点击可交互元素，保持编辑模式');
      return false;
    }

    // 无论点击面板内外的非交互区域，都退出编辑模式
    return true;
  }

  /** 清理定时器和状态 */
  cleanup(): void {
    for (const timer of this.unlockTimers.values()) {
      clearTimeout(timer);
    }
    this.unlockTimers.clear();

    for (const [field, taskId] of this.focusedFieldTaskIds) {
      this.unlockTaskFields(taskId, [field]);
    }
    this.focusedFieldTaskIds.clear();
    this.isTitleFocused = false;
    this.isContentFocused = false;
  }

  // ========== 私有方法 ==========

  /** 处理任务切换 */
  private handleTaskSwitch(task: Task): void {
    this.isTaskSwitching = true;

    // 解锁旧任务的字段
    if (this.currentTaskId) {
      const projectId = this.projectState.activeProjectId();
      if (projectId) {
        this.unlockTaskFields(this.currentTaskId, ['title', 'content']);
      }
    }

    this.currentTaskId = task.id;
    this.localTitle.set(task.title || '');
    this.localContent.set(task.content || '');
    this.pendingSubmittedDrafts.clear();
    this.isTitleFocused = false;
    this.isContentFocused = false;
    this.focusedFieldTaskIds.clear();
    this.unlockTimers.forEach(timer => clearTimeout(timer));
    this.unlockTimers.clear();

    // queueMicrotask: 延迟重置 isTaskSwitching，确保同步变更检测周期内
    // 不会误触发 debounced save（task switch 的信号写入需在当前微任务后才生效）
    queueMicrotask(() => {
      this.isTaskSwitching = false;
    });
  }

  /** 处理任务清空 */
  private handleTaskClear(): void {
    this.isTaskSwitching = true;

    if (this.currentTaskId) {
      const projectId = this.projectState.activeProjectId();
      if (projectId) {
        this.unlockTaskFields(this.currentTaskId, ['title', 'content']);
      }
    }

    this.currentTaskId = null;
    this.localTitle.set('');
    this.localContent.set('');
    this.pendingSubmittedDrafts.clear();
    this.isTitleFocused = false;
    this.isContentFocused = false;
    this.focusedFieldTaskIds.clear();
    this.unlockTimers.forEach(timer => clearTimeout(timer));
    this.unlockTimers.clear();

    // queueMicrotask: 同上 handleTaskSwitch 注释 — 延迟到当前微任务之后重置标志
    queueMicrotask(() => {
      this.isTaskSwitching = false;
    });
  }

  private hasScopedTextSelection(
    containerElement: HTMLElement,
    selection: Selection | null,
    activeElement: Element | null,
  ): boolean {
    if (activeElement && hasActiveTextSelection(selection, activeElement)) {
      return true;
    }

    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return false;
    }

    const anchorNode = selection.anchorNode;
    const focusNode = selection.focusNode;
    if (!anchorNode && !focusNode) {
      return selection.toString().length > 0;
    }

    return [anchorNode, focusNode].some((node) => {
      if (!(node instanceof Node)) {
        return false;
      }

      return containerElement.contains(node.nodeType === Node.TEXT_NODE ? node.parentNode : node);
    });
  }

  private getScopedActiveElement(containerElement: HTMLElement): Element | null {
    const activeElement = document.activeElement;
    if (!(activeElement instanceof Element)) {
      return null;
    }

    return containerElement.contains(activeElement) ? activeElement : null;
  }

  private protectSubmittedDraft(field: 'title' | 'content', taskId: string, value: string): void {
    this.pendingSubmittedDrafts.set(field, { taskId, value });
  }

  private shouldKeepPendingSubmittedDraft(field: 'title' | 'content', taskId: string, incomingValue: string): boolean {
    const pendingDraft = this.pendingSubmittedDrafts.get(field);
    return !!pendingDraft
      && pendingDraft.taskId === taskId
      && pendingDraft.value !== incomingValue;
  }

  private clearSettledPendingDrafts(task: Task): void {
    this.clearSettledPendingDraft('title', task.id, task.title || '');
    this.clearSettledPendingDraft('content', task.id, task.content || '');
  }

  private clearSettledPendingDraft(field: 'title' | 'content', taskId: string, value: string): void {
    const pendingDraft = this.pendingSubmittedDrafts.get(field);
    if (!pendingDraft) return;
    if (pendingDraft.taskId !== taskId || pendingDraft.value === value) {
      this.pendingSubmittedDrafts.delete(field);
    }
  }
}
