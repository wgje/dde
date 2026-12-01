import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, ElementRef, OnDestroy, computed, effect, inject, input, output, signal } from '@angular/core';
import type { Project } from '../../../../models';
import type { DockEntry } from '../../../../models/parking-dock';
import { formatDockMinutes } from '../utils/dock-format';
import { trapDialogFocus } from '../utils/dock-focus-trap';

const SHEET_DRAG_ACTIVATION_THRESHOLD_PX = 6;

/** Mobile presentation only. Task mutations remain owned by ParkingDockComponent. */
@Component({
  selector: 'app-dock-mobile-drawer',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './dock-mobile-drawer.component.html',
  styleUrl: './dock-mobile-drawer.component.scss',
  host: { '[class.focus-active]': 'focusActive()' },
})
export class DockMobileDrawerComponent implements OnDestroy {
  readonly entries = input<readonly DockEntry[]>([]);
  readonly projects = input<readonly Pick<Project, 'id' | 'name'>[]>([]);
  readonly focusActive = input(false);
  readonly showTrigger = input(true);
  readonly interactive = input(true);
  readonly readOnly = input(false);
  readonly activeView = input<'text' | 'flow'>('text');
  readonly taskConfirmed = output<string>();
  readonly focusRequested = output<void>();
  readonly createRequested = output<void>();
  readonly dismissed = output<void>();

  readonly opened = signal(false);
  readonly sheetExpanded = signal(false);
  readonly sheetDragOffset = signal(0);
  readonly handlePressed = signal(false);
  readonly sheetDragging = signal(false);
  readonly previewTaskId = signal<string | null>(null);
  readonly activeEntries = computed(() => this.entries().filter(entry => entry.status !== 'completed'));
  readonly currentEntry = computed(() => this.activeEntries().find(entry => entry.status === 'focusing')
    ?? this.activeEntries().find(entry => entry.isMain) ?? null);
  readonly waitingEntries = computed(() => this.activeEntries().filter(entry =>
    entry.taskId !== this.currentEntry()?.taskId && this.isWaiting(entry)));
  readonly candidates = computed(() => this.activeEntries().filter(entry =>
    entry.taskId !== this.currentEntry()?.taskId && !this.isWaiting(entry)));
  readonly previewEntry = computed(() => this.activeEntries().find(entry => entry.taskId === this.previewTaskId()) ?? null);
  readonly formatTime = formatDockMinutes;

  private readonly document = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private triggerElement: HTMLElement | null = null;
  private previewTrigger: HTMLElement | null = null;
  private destroyed = false;
  private dragPointerId: number | null = null;
  private dragStartY = 0;
  private dragStartExpanded = false;
  private lastPointerY = 0;
  private lastPointerAt = 0;
  private dragVelocity = 0;

  constructor() {
    effect(onCleanup => {
      if (!this.opened()) return;
      const originalOverflow = this.document.body.style.overflow;
      this.document.body.style.overflow = 'hidden';
      onCleanup(() => {
        if (this.document.body.style.overflow === 'hidden') this.document.body.style.overflow = originalOverflow;
      });
    });
    effect(() => {
      const view = this.activeView();
      if (view === 'flow') this.close();
    });
    effect(() => {
      const selected = this.previewTaskId();
      if (selected && !this.previewEntry()) this.closePreview();
    });
  }

  openDrawer(trigger?: EventTarget | null): void {
    if (!this.interactive()) return;
    this.triggerElement = trigger instanceof HTMLElement ? trigger : this.document.activeElement as HTMLElement | null;
    this.previewTaskId.set(null);
    this.resetSheetDrag();
    this.opened.set(true);
    this.focusAfterRender('[data-testid="dock-v3-mobile-drawer-close"]');
  }

  toggle(): void {
    if (this.opened()) this.close(); else this.openDrawer();
  }

  close(): void {
    if (!this.opened()) return;
    this.resetSheetDrag();
    this.sheetExpanded.set(false);
    this.opened.set(false);
    this.previewTaskId.set(null);
    this.dismissed.emit();
    queueMicrotask(() => {
      if (this.destroyed || this.opened()) return;
      const trigger = this.triggerElement?.isConnected ? this.triggerElement
        : this.host.nativeElement.querySelector<HTMLElement>('[data-testid="dock-v3-mobile-drawer-trigger"]');
      trigger?.focus();
    });
  }

  preview(taskId: string, trigger?: EventTarget | null): void {
    if (!this.activeEntries().some(entry => entry.taskId === taskId)) return;
    this.previewTrigger = trigger instanceof HTMLElement ? trigger : null;
    this.previewTaskId.set(taskId);
    this.focusAfterRender('[data-testid="dock-v3-mobile-preview-back"]');
  }

  closePreview(): void {
    this.previewTaskId.set(null);
    queueMicrotask(() => { if (!this.destroyed && this.opened()) this.previewTrigger?.focus(); });
  }

  confirmPreview(): void {
    const entry = this.previewEntry();
    if (!entry || this.readOnly() || !this.interactive()) return;
    if (entry.taskId !== this.currentEntry()?.taskId) this.taskConfirmed.emit(entry.taskId);
    this.close();
  }

  requestFocus(): void {
    if (this.readOnly() || !this.interactive()) return;
    this.close();
    this.focusRequested.emit();
  }

  onHandlePointerDown(event: PointerEvent): void {
    if (!this.opened() || !this.interactive()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    this.dragPointerId = event.pointerId;
    this.dragStartY = event.clientY;
    this.lastPointerY = event.clientY;
    this.lastPointerAt = Date.now();
    this.dragVelocity = 0;
    this.dragStartExpanded = this.sheetExpanded();
    this.handlePressed.set(true);
    this.sheetDragging.set(false);
    this.sheetDragOffset.set(0);
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  onHandlePointerMove(event: PointerEvent): void {
    if (event.pointerId !== this.dragPointerId) return;
    event.preventDefault();
    const now = Date.now();
    const elapsed = Math.max(1, now - this.lastPointerAt);
    const rawDelta = event.clientY - this.dragStartY;
    const frameDelta = event.clientY - this.lastPointerY;
    this.dragVelocity = frameDelta / elapsed;
    this.lastPointerY = event.clientY;
    this.lastPointerAt = now;
    const distance = Math.abs(rawDelta);
    if (!this.sheetDragging() && distance < SHEET_DRAG_ACTIVATION_THRESHOLD_PX) return;
    this.sheetDragging.set(true);
    const resistedDelta = Math.sign(rawDelta) * (distance > 180 ? 180 + (distance - 180) * 0.32 : distance * 0.88);
    this.sheetDragOffset.set(Math.max(-260, Math.min(260, resistedDelta)));
  }

  onHandlePointerUp(event: PointerEvent): void {
    if (event.pointerId !== this.dragPointerId) return;
    event.preventDefault();
    const delta = event.clientY - this.dragStartY;
    const velocity = this.dragVelocity;
    const wasDragging = this.sheetDragging();
    const target = event.currentTarget as HTMLElement;
    target.releasePointerCapture?.(event.pointerId);
    this.dragPointerId = null;
    this.dragVelocity = 0;
    this.handlePressed.set(false);
    this.sheetDragging.set(false);

    if (!wasDragging) {
      this.sheetDragOffset.set(0);
      return;
    }
    if (delta > 120 || velocity > 0.65) {
      this.close();
      return;
    }
    if (delta < -72 || velocity < -0.45) {
      this.sheetExpanded.set(true);
    } else if (this.dragStartExpanded && delta > 56) {
      this.sheetExpanded.set(false);
    }
    this.sheetDragOffset.set(0);
  }

  onHandlePointerCancel(event: PointerEvent): void {
    if (event.pointerId !== this.dragPointerId) return;
    const target = event.currentTarget as HTMLElement;
    target.releasePointerCapture?.(event.pointerId);
    this.resetSheetDrag();
  }

  onHandleKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowUp' || event.key === 'Home') {
      event.preventDefault();
      this.sheetExpanded.set(true);
    } else if (event.key === 'ArrowDown' || event.key === 'End') {
      event.preventDefault();
      if (this.sheetExpanded()) this.sheetExpanded.set(false); else this.close();
    }
  }

  dismissTop(): boolean {
    if (!this.opened()) return false;
    if (this.previewTaskId()) this.closePreview(); else this.close();
    return true;
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.dismissTop();
    } else if (event.key === 'Tab') {
      event.stopPropagation();
      trapDialogFocus(event, '[data-testid="dock-v3-mobile-task-drawer"]');
    }
  }

  projectName(entry: DockEntry): string {
    return entry.sourceProjectId ? this.projects().find(project => project.id === entry.sourceProjectId)?.name ?? '未知项目' : '共享仓';
  }

  statusLabel(entry: DockEntry): string {
    const labels: Record<DockEntry['status'], string> = {
      focusing: '专注中', pending_start: '可行动', suspended_waiting: '等待中',
      wait_finished: '等待结束', stalled: '停滞', completed: '已完成',
    };
    return labels[entry.status];
  }

  ngOnDestroy(): void { this.destroyed = true; }

  private isWaiting(entry: DockEntry): boolean {
    return entry.lane === 'backup' || entry.status === 'suspended_waiting' || entry.status === 'wait_finished';
  }

  readonly isPreviewWaiting = (entry: DockEntry): boolean => this.isWaiting(entry);

  private resetSheetDrag(): void {
    this.dragPointerId = null;
    this.dragVelocity = 0;
    this.handlePressed.set(false);
    this.sheetDragging.set(false);
    this.sheetDragOffset.set(0);
  }

  private focusAfterRender(selector: string): void {
    queueMicrotask(() => {
      if (!this.destroyed && this.opened()) this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus();
    });
  }
}
