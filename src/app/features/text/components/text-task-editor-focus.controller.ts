import { afterNextRender, signal, type WritableSignal, type ElementRef, type Injector } from '@angular/core';
import { clearActiveTextSelection, hasActiveTextSelection, isInteractiveSelectionTarget } from '../../../../utils/text-selection';

import {
  isEventInsideElement,
  isEventInsideTaskCard,
  resolveTextTaskEditorFieldElement,
} from './text-task-editor.helpers';

export interface TextTaskEditorFocusControllerOptions {
  elementRef: ElementRef<HTMLElement>;
  taskId: () => string;
  returnToReading: (restoreFocus?: boolean) => void;
}

export class TextTaskEditorFocusController {
  readonly pullOffset = signal(0);
  readonly pullReady = signal(false);
  private pull: { id: number; x: number; y: number; moved: boolean; cancelled: boolean } | null = null;
  private ignoreGripClick = false;
  private outsideStartedWithSelection = false;
  private selecting = false;
  private focusRequestTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressNextDocumentClick = false;
  private clearDocumentClickGuardTimer: ReturnType<typeof setTimeout> | null = null;
  private skipNextEditorAutoSelect = false;

  constructor(private readonly options: TextTaskEditorFocusControllerOptions) {}

  /** Remember native selections before the browser blurs the input. */
  rememberSelection(event: PointerEvent, reading: boolean): void {
    if (!event.isPrimary) {
      this.cancelPreviewPull();
      return;
    }
    const outside = !this.isEventInsideEditor(event);
    const active = document.activeElement;
    this.outsideStartedWithSelection = !reading && outside && active instanceof HTMLElement &&
      this.options.elementRef.nativeElement.contains(active) && hasActiveTextSelection();
    this.selecting = event.target instanceof Element && !outside && event.target.matches('input, textarea');
  }

  endSelection(): void { this.selecting = false; }

  shouldReturnOnClick(event: MouseEvent, composing: boolean): boolean {
    const selectedBeforeBlur = this.outsideStartedWithSelection && event.detail > 0;
    this.outsideStartedWithSelection = false;
    if (this.consumeSuppressedDocumentClick() || this.selecting || composing ||
        this.isEventInsideEditor(event) || this.isEventInsideCurrentTaskCard(event)) return false;
    if (selectedBeforeBlur || hasActiveTextSelection()) {
      clearActiveTextSelection();
      if (!isInteractiveSelectionTarget(event.target)) return false;
    }
    return true;
  }

  onSurfaceClick(event: MouseEvent): void {
    event.stopPropagation();
    if (event.target instanceof HTMLElement && event.target.matches(
      '.text-task-editor-layout, .text-task-editor-main, .text-task-writing-surface, .text-task-editor-actions',
    ) && !this.selecting && !hasActiveTextSelection()) this.options.returnToReading();
  }

  keepReadingSelection(event: Event): boolean {
    const selection = window.getSelection();
    if (!selection?.anchorNode || selection.isCollapsed ||
        !this.options.elementRef.nativeElement.contains(selection.anchorNode)) return false;
    event.stopPropagation();
    return true;
  }

  prepareReadingTodos(): void {
    const checks = this.options.elementRef.nativeElement.querySelectorAll<HTMLElement>(
      '[data-testid="task-content"] [data-todo-index][role="checkbox"]',
    );
    for (const check of checks) {
      check.tabIndex = 0;
      check.setAttribute('aria-label', check.nextElementSibling?.textContent?.trim() || '待办');
    }
  }

  onReadingKey(event: KeyboardEvent): void {
    const check = event.target;
    if (!(check instanceof HTMLElement) || !check.matches('[data-todo-index][role="checkbox"]') ||
        ![' ', 'Enter'].includes(event.key) || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) check.click();
  }

  async activateReadingItem(event: MouseEvent, activate: () => Promise<void>, injector: Injector): Promise<void> {
    if (event.detail !== 0 && this.keepReadingSelection(event)) return;
    const check = event.target;
    const index = check instanceof HTMLElement && check === document.activeElement && event.detail === 0
      ? check.dataset['todoIndex'] : undefined;
    if (index == null || !(check instanceof HTMLElement)) return activate();
    const taskId = this.options.taskId();
    await activate();
    if (!this.options.elementRef.nativeElement.isConnected) return;
    // Re-rendering Markdown replaces the checkbox node. Respect any subsequent focus change.
    const restore = () => {
      if (this.options.taskId() !== taskId || check.isConnected || document.activeElement !== document.body) return;
      const checks = this.options.elementRef.nativeElement.querySelectorAll<HTMLElement>('[data-testid="task-content"] [data-todo-index]');
      Array.from(checks).find(el => el.dataset['todoIndex'] === index)?.focus({ preventScroll: true });
    };
    if (check.isConnected) afterNextRender(restore, { injector });
    else restore();
  }

  onHeaderClick(event: MouseEvent): void {
    if (!isInteractiveSelectionTarget(event.target)) this.options.returnToReading();
  }

  focusAfterRender(injector: Injector, selector: string): void {
    const id = this.options.taskId();
    afterNextRender(() => {
      const host = this.options.elementRef.nativeElement;
      if (!host.isConnected || id !== this.options.taskId() || !this.canRestoreFocus()) return;
      host.querySelector<HTMLElement>(selector)?.focus();
    }, { injector });
  }

  toggleLinkInput(injector: Injector, open: WritableSignal<boolean>): void {
    this.clearFocusRequestTimer();
    open.update(value => !value);
    this.focusAfterRender(injector, open() ? '[data-testid="knowledge-anchor-input"]' : '[data-testid="task-link-add"]');
  }

  dismissLinkInput(event: KeyboardEvent): boolean {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest('app-knowledge-anchor form, [data-testid="task-link-add"]')) return false;
    if (target.closest('form')?.querySelector('button[type="button"]')) return false;
    if (hasActiveTextSelection()) {
      this.dismissSelectionFirst(event);
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  acceptsEscape(event: KeyboardEvent): boolean {
    return !(event.target instanceof Element && event.target.closest('app-knowledge-anchor, select, [role="dialog"]'));
  }

  dismissSelectionFirst(event: KeyboardEvent): boolean {
    event.preventDefault();
    event.stopPropagation();
    if (!hasActiveTextSelection()) return true;
    clearActiveTextSelection();
    return false;
  }

  blurActiveField(): void {
    const active = document.activeElement;
    if (active instanceof HTMLElement && this.options.elementRef.nativeElement.contains(active)) active.blur();
  }

  canRestoreFocus(): boolean {
    const active = document.activeElement;
    return !active || active === document.body || active === document.documentElement ||
      this.options.elementRef.nativeElement.contains(active);
  }

  restoreTitleFocus(injector: Injector, canFocus: () => boolean): void {
    afterNextRender(() => {
      if (canFocus() && this.canRestoreFocus()) this.options.elementRef.nativeElement.querySelector<HTMLButtonElement>('[data-title-preview-trigger]')?.focus({ preventScroll: true });
    }, { injector });
  }

  startPreviewPull(event: PointerEvent): void {
    if (!event.isPrimary || event.button !== 0 || this.pull) {
      this.cancelPreviewPull();
      return;
    }
    this.ignoreGripClick = false;
    this.pull = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, cancelled: false };
    const target = event.currentTarget;
    if (target instanceof HTMLElement && target.hasPointerCapture?.(event.pointerId) === false) {
      try { target.setPointerCapture(event.pointerId); } catch { this.cancelPreviewPull(); }
    }
  }

  movePreviewPull(event: PointerEvent): void {
    const pull = this.pull;
    if (!pull || event.pointerId !== pull.id || pull.cancelled) return;
    const dy = event.clientY - pull.y;
    const dx = Math.abs(event.clientX - pull.x);
    if (Math.hypot(dx, dy) > 8) pull.moved = true;
    if (dy < -8 || (dx > 10 && dx >= dy)) pull.cancelled = true;
    this.pullReady.set(!pull.cancelled && dy >= 32 && dy >= dx * 1.5);
    this.pullOffset.set(pull.cancelled ? 0 : Math.min(8, Math.max(0, dy) / 4));
  }

  endPreviewPull(event: PointerEvent): void {
    if (!this.pull || this.pull.id !== event.pointerId) return;
    this.movePreviewPull(event);
    const release = this.pullReady();
    const suppress = this.pull.moved || this.pull.cancelled;
    this.cancelPreviewPull();
    this.ignoreGripClick = suppress;
    if (release) {
      event.preventDefault();
      this.options.returnToReading();
    }
  }

  cancelPreviewPull(): void {
    if (!this.pull) return;
    this.pull = null;
    this.ignoreGripClick = true;
    this.pullOffset.set(0);
    this.pullReady.set(false);
  }

  onPreviewGripClick(event: MouseEvent): void {
    event.stopPropagation();
    if (event.detail === 0 || !this.ignoreGripClick) this.options.returnToReading(event.detail === 0);
  }

  consumeSuppressedDocumentClick(): boolean {
    if (!this.suppressNextDocumentClick) {
      return false;
    }

    this.skipNextEditorAutoSelect = true;
    setTimeout(() => {
      this.skipNextEditorAutoSelect = false;
    }, 0);
    this.clearDocumentClickGuard();
    return true;
  }

  focusEditorField(field: 'title' | 'content'): void {
    this.clearFocusRequestTimer();
    this.focusRequestTimer = setTimeout(() => {
      const input = this.resolveEditorFieldElement(field);

      input?.focus();
      if (this.skipNextEditorAutoSelect) {
        this.skipNextEditorAutoSelect = false;
      } else if (field === 'title') {
        input?.select?.();
      } else if (input) {
        // Avoid replacing a whole Markdown document on the first keystroke.
        input.setSelectionRange(input.value.length, input.value.length);
      }
      this.focusRequestTimer = null;
    }, 0);
  }

  armOutsideClickGuard(triggerEvent?: Event): void {
    if (!triggerEvent) {
      return;
    }

    this.suppressNextDocumentClick = true;
    if (this.clearDocumentClickGuardTimer) {
      clearTimeout(this.clearDocumentClickGuardTimer);
    }

    this.clearDocumentClickGuardTimer = setTimeout(() => {
      this.clearDocumentClickGuard();
    }, 0);
  }

  isEventInsideEditor(event: Event): boolean {
    return isEventInsideElement(event, this.options.elementRef.nativeElement);
  }

  isEventInsideCurrentTaskCard(event: Event): boolean {
    return isEventInsideTaskCard(event, this.options.taskId());
  }

  clearDocumentClickGuard(): void {
    this.suppressNextDocumentClick = false;
    if (!this.clearDocumentClickGuardTimer) {
      return;
    }

    clearTimeout(this.clearDocumentClickGuardTimer);
    this.clearDocumentClickGuardTimer = null;
  }

  clearFocusRequestTimer(): void {
    if (!this.focusRequestTimer) {
      return;
    }

    clearTimeout(this.focusRequestTimer);
    this.focusRequestTimer = null;
  }

  resolveEditorFieldElement(field: 'title' | 'content'): HTMLInputElement | HTMLTextAreaElement | null {
    return resolveTextTaskEditorFieldElement(this.options.elementRef.nativeElement, field);
  }
}
