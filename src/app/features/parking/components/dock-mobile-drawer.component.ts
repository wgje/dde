import { DOCUMENT } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from "@angular/core";
import type { Project } from "../../../../models";
import type { DockEntry } from "../../../../models/parking-dock";
import { DockEngineService } from "../../../../services/dock-engine.service";
import { formatDockMinutes } from "../utils/dock-format";
import { trapDialogFocus } from "../utils/dock-focus-trap";
import { reconcileConstellationGroups } from "../utils/dock-constellation-groups";

const SHEET_DRAG_ACTIVATION_THRESHOLD_PX = 6;
const SHEET_CLOSE_DURATION_MS = 240;
const MOBILE_GROUP_CAPACITY = 4;

/** Mobile presentation only. Task mutations remain owned by ParkingDockComponent. */
@Component({
  selector: "app-dock-mobile-drawer",
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./dock-mobile-drawer.component.html",
  styleUrl: "./dock-mobile-drawer.component.scss",
  host: { "[class.focus-active]": "focusActive()" },
})
export class DockMobileDrawerComponent implements OnDestroy {
  readonly entries = input<readonly DockEntry[]>([]);
  readonly projects = input<readonly Pick<Project, "id" | "name">[]>([]);
  readonly focusActive = input(false);
  readonly showTrigger = input(true);
  readonly interactive = input(true);
  readonly readOnly = input(false);
  readonly allowReadOnlyFocusRequest = input(false);
  readonly canRequestFocus = computed(() => this.interactive()
    && (!this.readOnly() || (this.allowReadOnlyFocusRequest() && !this.focusActive())));
  readonly activeView = input<"text" | "flow">("text");
  readonly taskConfirmed = output<string>();
  readonly focusRequested = output<void>();
  readonly createRequested = output<void>();
  readonly dismissed = output<void>();

  readonly opened = signal(false);
  readonly present = signal(false);
  readonly closing = signal(false);
  readonly sheetExpanded = signal(false);
  readonly sheetDragOffset = signal(0);
  readonly sheetHeightPx = signal<number | null>(null);
  readonly handlePressed = signal(false);
  readonly sheetDragging = signal(false);
  readonly previewTaskId = signal<string | null>(null);
  readonly confirmingTaskId = signal<string | null>(null);
  readonly confirmationFailed = signal(false);
  readonly undoWait = signal<{
    taskId: string;
    title: string;
    previousFocusId: string | null;
    wait: { waitMinutes: number; waitStartedAt: string; status: "suspended_waiting" | "wait_finished" };
  } | null>(null);
  readonly candidatePageIndex = signal(0);
  readonly waitingPageIndex = signal(0);
  readonly activeEntries = computed(() =>
    this.entries().filter((entry) => entry.status !== "completed"),
  );
  readonly currentEntry = computed(
    () =>
      this.activeEntries().find((entry) => entry.status === "focusing") ??
      this.activeEntries().find((entry) => entry.isMain && !this.isWaiting(entry)) ??
      null,
  );
  private readonly waitingPool = computed(() =>
    this.activeEntries().filter(
      (entry) =>
        entry.taskId !== this.currentEntry()?.taskId && this.isWaiting(entry),
    ),
  );
  private readonly candidatePool = computed(() =>
    this.activeEntries().filter(
      (entry) =>
        entry.taskId !== this.currentEntry()?.taskId && !this.isWaiting(entry),
    ),
  );
  readonly candidatePoolCount = computed(() => this.candidatePool().length);
  readonly waitingPoolCount = computed(() => this.waitingPool().length);
  private previousCandidateGroups: string[][] = [];
  private previousWaitingGroups: string[][] = [];
  readonly candidateGroups = computed(() => this.previousCandidateGroups = reconcileConstellationGroups(
    this.candidatePool(), MOBILE_GROUP_CAPACITY, this.previousCandidateGroups,
  ));
  readonly waitingGroups = computed(() => this.previousWaitingGroups = reconcileConstellationGroups(
    this.waitingPool(), MOBILE_GROUP_CAPACITY, this.previousWaitingGroups,
  ));
  readonly activeCandidatePage = computed(() => Math.min(this.candidatePageIndex(), Math.max(0, this.candidateGroups().length - 1)));
  readonly activeWaitingPage = computed(() => Math.min(this.waitingPageIndex(), Math.max(0, this.waitingGroups().length - 1)));
  readonly candidatePageLabel = computed(() => this.pageLabel(this.activeCandidatePage(), this.candidateGroups().length));
  readonly waitingPageLabel = computed(() => this.pageLabel(this.activeWaitingPage(), this.waitingGroups().length));
  readonly candidates = computed(() => this.entriesForPage(this.candidateGroups()[this.activeCandidatePage()]));
  readonly waitingEntries = computed(() => this.entriesForPage(this.waitingGroups()[this.activeWaitingPage()]));
  readonly previewEntry = computed(
    () =>
      this.activeEntries().find(
        (entry) => entry.taskId === this.previewTaskId(),
      ) ?? null,
  );
  readonly formatTime = formatDockMinutes;

  readonly previewIsWaiting = computed(() => {
    const entry = this.previewEntry();
    return !!entry && this.isUnfinishedWait(entry);
  });

  readonly previewWaitLabel = computed(() => {
    const entry = this.previewEntry();
    if (!entry) return "";
    if (entry.status === "wait_finished") return "等待结束 · 可恢复";
    const remaining = this.waitRemainingMs(entry);
    if (remaining === null) return "等待时间待确认";
    if (remaining === 0) return "等待结束 · 可恢复";
    const seconds = Math.ceil(remaining / 1000);
    const minutes = Math.floor(seconds / 60);
    return `等待中 · 剩余 ${minutes}:${String(seconds % 60).padStart(2, "0")}`;
  });

  private readonly document = inject(DOCUMENT);
  private readonly engine = inject(DockEngineService, { optional: true });
  private readonly waitClock = signal(Date.now());
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private triggerElement: HTMLElement | null = null;
  private previewTrigger: HTMLElement | null = null;
  private destroyed = false;
  private dragPointerId: number | null = null;
  private dragStartY = 0;
  private dragStartHeight = 0;
  private lastPointerY = 0;
  private lastPointerAt = 0;
  private dragVelocity = 0;
  private previewListScrollTop = 0;
  private listTouchStartY: number | null = null;
  private listTouchLastY = 0;
  private listTouchLastAt = 0;
  private listTouchDragging = false;
  private triggerPointerId: number | null = null;
  private triggerStartY = 0;
  private triggerDragged = false;
  private suppressTriggerClickUntil = 0;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private undoWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private switchGhost: HTMLElement | null = null;
  private switchAnimation: Animation | null = null;
  private confirmationToken: symbol | null = null;

  constructor() {
    effect((onCleanup) => {
      if (!this.opened()) return;
      const originalOverflow = this.document.body.style.overflow;
      this.document.body.style.overflow = "hidden";
      onCleanup(() => {
        if (this.document.body.style.overflow === "hidden")
          this.document.body.style.overflow = originalOverflow;
      });
    });
    effect(() => {
      const view = this.activeView();
      if (view === "flow") this.close();
    });
    effect(() => {
      const selected = this.previewTaskId();
      if (selected && !this.previewEntry()) this.closePreview();
    });
    effect(() => {
      if (!this.opened() || this.present()) return;
      this.cancelPendingClose();
      this.closing.set(false);
      this.present.set(true);
    });
    effect((onCleanup) => {
      const entry = this.previewEntry();
      if (entry?.status !== "suspended_waiting") return;
      const timer = setInterval(() => this.waitClock.set(Date.now()), 1000);
      onCleanup(() => clearInterval(timer));
    });
  }

  openDrawer(trigger?: EventTarget | null): void {
    if (!this.interactive()) return;
    this.triggerElement =
      trigger instanceof HTMLElement
        ? trigger
        : (this.document.activeElement as HTMLElement | null);
    this.previewTaskId.set(null);
    this.cancelPendingClose();
    this.closing.set(false);
    this.present.set(true);
    this.sheetHeightPx.set(null);
    this.resetSheetDrag();
    this.opened.set(true);
    this.focusAfterRender('[data-testid="dock-v3-mobile-drawer-close"]');
  }

  toggle(): void {
    if (this.opened()) this.close();
    else this.openDrawer();
  }

  close(): void {
    if (this.closing() || (!this.opened() && !this.present())) return;
    this.cancelConfirmation();
    const closeHeight = this.sheetHeightPx() ?? this.currentSheetHeight();
    this.dragPointerId = null;
    this.dragVelocity = 0;
    this.handlePressed.set(false);
    this.sheetDragging.set(false);
    this.sheetDragOffset.set(0);
    this.sheetExpanded.set(false);
    // Reveal the accepted task beneath the sheet while it leaves the screen.
    this.previewTaskId.set(null);
    this.opened.set(false);
    this.present.set(true);
    this.sheetHeightPx.set(closeHeight);
    this.closing.set(true);
    queueMicrotask(() => {
      if (!this.destroyed && this.closing()) this.sheetHeightPx.set(0);
    });
    this.closeTimer = setTimeout(() => this.finishClose(), SHEET_CLOSE_DURATION_MS);
  }

  preview(taskId: string, trigger?: EventTarget | null): void {
    if (!this.activeEntries().some((entry) => entry.taskId === taskId)) return;
    this.cancelConfirmation();
    this.previewTrigger = trigger instanceof HTMLElement ? trigger : null;
    this.previewListScrollTop = this.sheetBody()?.scrollTop ?? 0;
    this.previewTaskId.set(taskId);
    this.focusAfterRender('[data-testid="dock-v3-mobile-preview-back"]');
  }

  closePreview(): void {
    this.cancelConfirmation();
    this.previewTaskId.set(null);
    queueMicrotask(() => {
      if (this.destroyed || !this.opened()) return;
      const body = this.sheetBody();
      if (body) body.scrollTop = this.previewListScrollTop;
      this.previewTrigger?.focus({ preventScroll: true });
    });
  }

  confirmPreview(): void {
    const entry = this.previewEntry();
    if (!entry || this.readOnly() || !this.interactive()) return;
    if (entry.taskId !== this.currentEntry()?.taskId) {
      if (this.confirmingTaskId() === entry.taskId) return;
      void this.acceptPreviewTask(entry);
      return;
    }
    if (!this.focusActive()) {
      this.requestFocus();
      return;
    }
    this.close();
  }

  previewActionLabel(entry: DockEntry): string {
    if (this.confirmingTaskId() === entry.taskId) return "正在切换…";
    if (entry.taskId === this.currentEntry()?.taskId) return "继续当前任务";
    if (this.isUnfinishedWait(entry)) return "提前开始";
    if (entry.status === "wait_finished") return "恢复处理";
    return "设为当前任务";
  }

  moveCandidatePage(delta: number): void {
    this.candidatePageIndex.set(this.clampPage(this.activeCandidatePage() + delta, this.candidateGroups().length));
  }

  moveWaitingPage(delta: number): void {
    this.waitingPageIndex.set(this.clampPage(this.activeWaitingPage() + delta, this.waitingGroups().length));
  }

  async undoEarlyStart(): Promise<void> {
    const undo = this.undoWait();
    if (!undo || !this.engine) return;
    this.cancelConfirmation();
    this.undoWait.set(null);
    this.cancelUndoWait();
    const restored = await this.engine.restoreRadarWait(undo.taskId, undo.wait, undo.previousFocusId);
    if (!restored) this.confirmationFailed.set(true);
  }

  previewReason(entry: DockEntry): string {
    if (entry.taskId === this.currentEntry()?.taskId)
      return "这就是当前任务，返回后可以继续处理。";
    if (this.isUnfinishedWait(entry))
      return "提前开始会结束剩余等待，并切换到这个任务。";
    return "预览不会切换当前任务。确认后再开始下一步。";
  }

  requestFocus(): void {
    if (!this.canRequestFocus()) return;
    this.close();
    this.focusRequested.emit();
  }

  onHandlePointerDown(event: PointerEvent): void {
    if (this.closing()) {
      this.cancelPendingClose();
      this.closing.set(false);
      this.opened.set(true);
      this.present.set(true);
    }
    if (!this.opened() || !this.interactive()) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    this.dragPointerId = event.pointerId;
    this.dragStartY = event.clientY;
    this.dragStartHeight = this.currentSheetHeight();
    this.lastPointerY = event.clientY;
    this.lastPointerAt = Date.now();
    this.dragVelocity = 0;
    this.handlePressed.set(true);
    this.sheetDragging.set(false);
    this.sheetDragOffset.set(0);
    this.sheetHeightPx.set(this.dragStartHeight);
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  onTriggerClick(event: Event): void {
    if (Date.now() < this.suppressTriggerClickUntil) return;
    this.openDrawer(event.currentTarget);
  }

  onTriggerPointerDown(event: PointerEvent): void {
    if (!this.interactive() || (event.pointerType === "mouse" && event.button !== 0))
      return;
    this.triggerPointerId = event.pointerId;
    this.triggerStartY = event.clientY;
    this.triggerDragged = false;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  onTriggerPointerMove(event: PointerEvent): void {
    if (event.pointerId !== this.triggerPointerId) return;
    if (this.triggerStartY - event.clientY <= SHEET_DRAG_ACTIVATION_THRESHOLD_PX)
      return;
    this.triggerDragged = true;
    event.preventDefault();
  }

  onTriggerPointerUp(event: PointerEvent): void {
    if (event.pointerId !== this.triggerPointerId) return;
    const upwardDistance = this.triggerStartY - event.clientY;
    const shouldOpen = this.triggerDragged && upwardDistance > 20;
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
    this.triggerPointerId = null;
    this.triggerDragged = false;
    if (!shouldOpen) return;
    event.preventDefault();
    this.suppressTriggerClickUntil = Date.now() + 400;
    this.openDrawer(event.currentTarget);
  }

  onTriggerPointerCancel(event: PointerEvent): void {
    if (event.pointerId !== this.triggerPointerId) return;
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
    this.triggerPointerId = null;
    this.triggerDragged = false;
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
    if (!this.sheetDragging() && distance < SHEET_DRAG_ACTIVATION_THRESHOLD_PX)
      return;
    this.sheetDragging.set(true);
    const followedHeight = this.dragStartHeight - rawDelta;
    this.sheetHeightPx.set(
      Math.max(0, Math.min(this.sheetTargetHeight(true), followedHeight)),
    );
    this.sheetDragOffset.set(Math.max(-260, Math.min(260, rawDelta)));
  }

  onHandlePointerUp(event: PointerEvent): void {
    if (event.pointerId !== this.dragPointerId) return;
    event.preventDefault();
    const height = this.sheetHeightPx() ?? this.currentSheetHeight();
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
      this.sheetHeightPx.set(null);
      return;
    }
    this.settleSheetHeight(height, velocity);
    this.sheetDragOffset.set(0);
  }

  onHandlePointerCancel(event: PointerEvent): void {
    if (event.pointerId !== this.dragPointerId) return;
    const target = event.currentTarget as HTMLElement;
    target.releasePointerCapture?.(event.pointerId);
    this.resetSheetDrag();
  }

  /** Pulling down at the top of the list hands the gesture to the sheet. */
  onListTouchStart(event: TouchEvent): void {
    if (
      !this.opened() ||
      !this.interactive() ||
      this.previewTaskId() ||
      event.touches.length !== 1
    )
      return;
    const body = this.sheetBody();
    if (!body || body.scrollTop > 0) return;
    this.listTouchStartY = event.touches[0].clientY;
    this.listTouchLastY = this.listTouchStartY;
    this.listTouchLastAt = Date.now();
    this.listTouchDragging = false;
  }

  onListTouchMove(event: TouchEvent): void {
    if (this.listTouchStartY === null || event.touches.length !== 1) return;
    const y = event.touches[0].clientY;
    const delta = y - this.listTouchStartY;
    if (
      !this.listTouchDragging &&
      (delta <= SHEET_DRAG_ACTIVATION_THRESHOLD_PX ||
        (this.sheetBody()?.scrollTop ?? 0) > 0)
    )
      return;
    if (!this.listTouchDragging) {
      this.listTouchDragging = true;
      this.dragStartHeight = this.currentSheetHeight();
      this.sheetHeightPx.set(this.dragStartHeight);
      this.sheetDragging.set(true);
    }
    event.preventDefault();
    const now = Date.now();
    this.dragVelocity =
      (y - this.listTouchLastY) / Math.max(1, now - this.listTouchLastAt);
    this.listTouchLastY = y;
    this.listTouchLastAt = now;
    this.sheetHeightPx.set(
      Math.max(
        0,
        Math.min(this.sheetTargetHeight(true), this.dragStartHeight - delta),
      ),
    );
    this.sheetDragOffset.set(Math.max(0, Math.min(260, delta)));
  }

  onListTouchEnd(): void {
    if (this.listTouchStartY === null) return;
    const velocity = this.dragVelocity;
    const dragged = this.listTouchDragging;
    this.listTouchStartY = null;
    this.listTouchDragging = false;
    this.sheetDragging.set(false);
    this.dragVelocity = 0;
    if (!dragged) return;
    this.settleSheetHeight(
      this.sheetHeightPx() ?? this.currentSheetHeight(),
      velocity,
    );
    this.sheetDragOffset.set(0);
  }

  onHandleKeydown(event: KeyboardEvent): void {
    if (event.key === "ArrowUp" || event.key === "Home") {
      event.preventDefault();
      this.sheetExpanded.set(true);
    } else if (event.key === "ArrowDown" || event.key === "End") {
      event.preventDefault();
      if (this.sheetExpanded()) this.sheetExpanded.set(false);
      else this.close();
    }
  }

  dismissTop(): boolean {
    if (!this.opened()) return false;
    if (this.previewTaskId()) this.closePreview();
    else this.close();
    return true;
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.dismissTop();
    } else if (event.key === "Tab") {
      event.stopPropagation();
      trapDialogFocus(event, '[data-testid="dock-v3-mobile-task-drawer"]');
    }
  }

  projectName(entry: DockEntry): string {
    return entry.sourceProjectId
      ? (this.projects().find((project) => project.id === entry.sourceProjectId)
          ?.name ?? "未知项目")
      : "共享仓";
  }

  statusLabel(entry: DockEntry): string {
    const labels: Record<DockEntry["status"], string> = {
      focusing: "专注中",
      pending_start: "可行动",
      suspended_waiting: "等待中",
      wait_finished: "等待结束",
      stalled: "停滞",
      completed: "已完成",
    };
    return labels[entry.status];
  }

  ngOnDestroy(): void {
    this.clearSwitchFlight();
    this.destroyed = true;
    this.cancelPendingClose();
    this.cancelConfirmation();
    this.cancelUndoWait();
  }

  private isWaiting(entry: DockEntry): boolean {
    return (
      entry.lane === "backup" ||
      entry.status === "suspended_waiting" ||
      entry.status === "wait_finished"
    );
  }

  private entriesForPage(taskIds: readonly string[] | undefined): DockEntry[] {
    if (!taskIds?.length) return [];
    const byId = new Map(this.activeEntries().map(entry => [entry.taskId, entry]));
    return taskIds.flatMap(taskId => {
      const entry = byId.get(taskId);
      return entry ? [entry] : [];
    });
  }

  private pageLabel(index: number, count: number): string {
    return count > 1 ? `${index + 1} / ${count}` : "";
  }

  private clampPage(index: number, count: number): number {
    return Math.max(0, Math.min(index, Math.max(0, count - 1)));
  }

  private isUnfinishedWait(entry: DockEntry): boolean {
    return entry.status === "suspended_waiting" && this.waitRemainingMs(entry) !== 0;
  }

  private waitRemainingMs(entry: DockEntry): number | null {
    if (entry.status === "wait_finished") return 0;
    if (entry.status !== "suspended_waiting") return null;
    if (!entry.waitStartedAt || !entry.waitMinutes || !Number.isFinite(entry.waitMinutes) || entry.waitMinutes <= 0)
      return null;
    const start = Date.parse(entry.waitStartedAt);
    const deadline = start + entry.waitMinutes * 60_000;
    return Number.isFinite(deadline) ? Math.max(0, deadline - this.waitClock()) : null;
  }

  readonly isPreviewWaiting = (entry: DockEntry): boolean =>
    this.isWaiting(entry);

  private resetSheetDrag(): void {
    this.dragPointerId = null;
    this.dragVelocity = 0;
    this.handlePressed.set(false);
    this.sheetDragging.set(false);
    this.sheetDragOffset.set(0);
    this.sheetHeightPx.set(null);
    this.listTouchStartY = null;
    this.listTouchDragging = false;
  }

  private sheetBody(): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(".sheet-body");
  }

  private sheetElement(): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(".sheet");
  }

  private currentSheetHeight(): number {
    const measured = this.sheetElement()?.getBoundingClientRect().height ?? 0;
    return measured > 0 ? measured : this.sheetTargetHeight(this.sheetExpanded());
  }

  private sheetTargetHeight(expanded: boolean): number {
    const viewport =
      this.host.nativeElement.clientHeight ||
      this.document.defaultView?.innerHeight ||
      844;
    return expanded
      ? viewport * 0.92
      : Math.max(360, Math.min(viewport * 0.58, 540));
  }

  private settleSheetHeight(height: number, velocity: number): void {
    const projected = height - velocity * 140;
    const half = this.sheetTargetHeight(false);
    const full = this.sheetTargetHeight(true);
    if (projected < half * 0.52) {
      this.closeFromHeight(height);
      return;
    }
    this.sheetExpanded.set(
      Math.abs(projected - full) < Math.abs(projected - half),
    );
    this.sheetHeightPx.set(null);
  }

  private closeFromHeight(height: number): void {
    this.sheetHeightPx.set(height);
    this.close();
  }

  private finishClose(): void {
    this.closeTimer = null;
    if (!this.closing()) return;
    this.closing.set(false);
    this.present.set(false);
    this.previewTaskId.set(null);
    this.sheetHeightPx.set(null);
    this.dismissed.emit();
    queueMicrotask(() => {
      if (this.destroyed || this.present()) return;
      const trigger = this.triggerElement?.isConnected
        ? this.triggerElement
        : this.host.nativeElement.querySelector<HTMLElement>(
            '[data-testid="dock-v3-mobile-drawer-trigger"]',
          );
      trigger?.focus();
    });
  }

  private cancelPendingClose(): void {
    if (this.closeTimer === null) return;
    clearTimeout(this.closeTimer);
    this.closeTimer = null;
  }

  private cancelConfirmation(): void {
    this.confirmationToken = null;
    this.confirmingTaskId.set(null);
    this.confirmationFailed.set(false);
  }

  private async acceptPreviewTask(entry: DockEntry): Promise<void> {
    this.cancelUndoWait();this.undoWait.set(null);
    const source=this.host.nativeElement.querySelector<HTMLElement>('[data-testid="dock-v3-mobile-task-preview"] h2')?.getBoundingClientRect();
    const previousFocusId = this.currentEntry()?.taskId ?? null;
    const canUndoWait = !!this.engine && this.isUnfinishedWait(entry) && entry.waitMinutes && entry.waitStartedAt;
    const previousWait = canUndoWait
      ? { waitMinutes: entry.waitMinutes!, waitStartedAt: entry.waitStartedAt!, status: entry.status as "suspended_waiting" }
      : null;
    const token = Symbol("dock-preview-confirmation");
    this.confirmationToken = token;
    this.confirmationFailed.set(false);
    this.confirmingTaskId.set(entry.taskId);
    let accepted = false;
    try {
      if (this.engine) {
        accepted = await this.engine.switchToTask(entry.taskId);
      } else {
        // Standalone presentation fixtures without an engine still exercise the accepted path.
        this.taskConfirmed.emit(entry.taskId);
        accepted = true;
      }
    } catch {
      accepted = false;
    }
    if (this.confirmationToken !== token) return;
    this.cancelConfirmation();
    if (!accepted) {
      this.clearSwitchFlight();
      this.confirmationFailed.set(true);
      return;
    }
    this.startSwitchFlight(entry.title,source);
    if (previousWait) {
      this.undoWait.set({ taskId: entry.taskId, title: entry.title, previousFocusId, wait: previousWait });
      this.cancelUndoWait();
      this.undoWaitTimer = setTimeout(() => {
        this.undoWaitTimer = null;
        this.undoWait.set(null);
      }, 5000);
    }
    this.close();
  }

  private startSwitchFlight(title:string,source:DOMRect|undefined):void {
    this.clearSwitchFlight();
    if(!source || typeof matchMedia==='undefined' || matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    const target=this.document.querySelector<HTMLElement>('.console-card.is-focus .task-title')?.getBoundingClientRect();
    if(!target)return;
    const ghost=this.document.createElement('div');
    if(typeof ghost.animate!=='function')return;
    ghost.className='dock-mobile-task-flight';ghost.inert=true;ghost.setAttribute('aria-hidden','true');ghost.textContent=title;
    Object.assign(ghost.style,{position:'fixed',left:`${source.x}px`,top:`${source.y}px`,width:`${source.width}px`,height:`${source.height}px`,pointerEvents:'none',zIndex:'1000',fontSize:'22px',fontWeight:'600',color:'#dce6d4',overflow:'hidden'});
    this.document.body.appendChild(ghost);this.switchGhost=ghost;
    const animation=ghost.animate([{transform:'translate(0,0)',opacity:.8},{transform:`translate(${target.x-source.x}px,${target.y-source.y}px)`,opacity:0}],{duration:240,easing:'cubic-bezier(.2,.75,.2,1)',fill:'forwards'});
    this.switchAnimation=animation;animation.onfinish=()=>{if(this.switchGhost===ghost)this.clearSwitchFlight();};
  }

  private clearSwitchFlight():void {
    if(this.switchAnimation)this.switchAnimation.onfinish=null;
    this.switchAnimation?.cancel();this.switchAnimation=null;
    this.switchGhost?.remove();this.switchGhost=null;
  }

  private cancelUndoWait(): void {
    if (this.undoWaitTimer === null) return;
    clearTimeout(this.undoWaitTimer);
    this.undoWaitTimer = null;
  }

  private focusAfterRender(selector: string): void {
    queueMicrotask(() => {
      if (!this.destroyed && this.opened())
        this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus();
    });
  }
}
