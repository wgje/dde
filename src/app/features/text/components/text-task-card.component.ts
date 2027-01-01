import { Component, inject, ChangeDetectionStrategy, ElementRef, input, output, signal, viewChild, effect, computed, OnDestroy, OnInit } from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import { DockEngineService } from '../../../../services/dock-engine.service';
import { ProjectStateService, TaskConnectionInfo } from '../../../../services/project-state.service';
import { LoggerService } from '../../../../services/logger.service';
import { ToastService } from '../../../../services/toast.service';
import { Task } from '../../../../models';
import { SafeMarkdownPipe } from '../../../shared/pipes/safe-markdown.pipe';
import { TextTaskEditorComponent } from './text-task-editor.component';
import { TextViewTaskOpsService } from '../services/text-view-task-ops.service';
import { handleMarkdownLinkAction } from '../../../../utils/markdown';
import { clearActiveTextSelection, hasActiveTextSelection, isInteractiveSelectionTarget } from '../../../../utils/text-selection';
import { buildTaskSidecarSummary } from '../../../../utils/task-sidecar';
import type { TaskTouchStartPayload } from './text-view.types';
import { KnowledgeAnchorComponent } from '../../../shared/components/knowledge-anchor/knowledge-anchor.component';
import { peekTextTaskEditorContinuity } from './text-task-editor-continuity';

const SIDECAR_PREVIEW_WIDTH_PX = 256;
const SIDECAR_PREVIEW_MARGIN_PX = 8;
const SIDECAR_PREVIEW_GAP_PX = 8;

@Component({
  selector: 'app-text-task-card',
  standalone: true,
  imports: [CommonModule, DatePipe, TextTaskEditorComponent, SafeMarkdownPipe, KnowledgeAnchorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      data-testid="task-card"
      data-stable-press
      [attr.data-task-id]="task().id"
      [attr.data-indent-level]="(displayTask() ?? task()).parentId ? '1' : '0'"
      (pointerdown)="onCardPointerDown($event)"
      (click)="onCardClick($event)"
      [attr.draggable]="!isSelected()"
      (dragstart)="onDragStart($event)"
      (dragend)="onDragEnd()"
      (dragover)="onDragOver($event)"
      (touchstart.passive)="onTouchStart($event)"
      class="text-task-card relative min-w-0 group"
      [class.cursor-pointer]="!isSelected()"
      [class.text-task-card--mobile]="isMobile()"
      [class.overflow-visible]="sidecarSummary().hasSignals"
      [class.overflow-hidden]="!sidecarSummary().hasSignals"
      [class.text-task-card--contains-paint]="!sidecarSummary().hasSignals"
      [class.text-task-card--parked]="task().parkingMeta?.state === 'parked'"
      [ngClass]="cardClasses">

      <ng-template #meta>
        <div class="text-task-card-meta">
          <span class="task-number">{{ projectState.compressDisplayId((displayTask() ?? task()).displayId) }}</span>
          @if (!isSelected() || editorPreview() || task().status === 'archived') {
            <span data-testid="text-task-status-badge" class="task-status" [attr.data-state]="task().status">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
                <circle cx="8" cy="8" r="6.2" />
                @if (task().status === 'completed') {
                  <path d="m5 8 2 2 4-4" />
                } @else if (task().status === 'archived') {
                  <path d="M5 8h6" />
                } @else {
                  <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
                }
              </svg>{{ statusLabel() }}
            </span>
          }
          @if (task().parkingMeta?.state === 'parked') {
            <span
              data-testid="text-task-parked-badge"
              class="text-task-badge bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 font-medium"
              title="已停泊">
              已停泊
            </span>
          } @else if (isDockFocused()) {
            <span
              data-testid="text-task-dock-focused-badge"
              class="text-task-badge bg-indigo-100 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 font-medium"
              title="专注中">
              专注中
            </span>
          } @else if (isDocked()) {
            <span
              data-testid="text-task-docked-badge"
              class="text-task-badge bg-sky-100 dark:bg-sky-900/30 text-sky-700 dark:text-sky-300 font-medium"
              title="已入坞">
              已入坞
            </span>
          }
          @if (!isSelected() || editorPreview()) {
            <time class="text-task-created-date" [attr.datetime]="task().createdDate"
              [title]="(task().createdDate | date:'yyyy/MM/dd HH:mm') || ''">
              {{ task().createdDate | date:'MM/dd HH:mm' }}
            </time>
          }
        </div>
      </ng-template>
      <ng-template #grip>
        @if (showMobileDragHandle()) {
          <button
            type="button"
            data-testid="task-drag-handle"
            data-drag-handle
            class="text-task-drag-handle"
            aria-label="拖动任务"
            title="拖动任务"
            (click)="onDragHandleClick($event)"
            (touchstart)="onDragHandleTouchStart($event)">
            <svg viewBox="0 0 16 16" class="h-4 w-4" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="3.5" r="1"></circle>
              <circle cx="11" cy="3.5" r="1"></circle>
              <circle cx="5" cy="8" r="1"></circle>
              <circle cx="11" cy="8" r="1"></circle>
              <circle cx="5" cy="12.5" r="1"></circle>
              <circle cx="11" cy="12.5" r="1"></circle>
            </svg>
          </button>
        }
      </ng-template>

      @if (!isSelected()) {
        <div class="task-overview">
          <ng-container [ngTemplateOutlet]="meta" />
          <ng-container [ngTemplateOutlet]="grip" />
        </div>
        <button type="button" data-testid="task-title-label" data-stable-press
          class="text-task-card-title cursor-pointer"
          (click)="onCardClick($event, true)">
          {{ task().title || '未命名任务' }}
        </button>
        @if (task().content) {
          <div class="text-task-card-excerpt markdown-preview-compact cursor-pointer"
               (click)="onContentPreviewClick($event)"
               [innerHTML]="task().content | safeMarkdown">
          </div>
        }
        @if (sidecarSummary().hasSignals) {
          <div
            class="text-task-sidecar-trigger relative mt-1 inline-flex"
            data-testid="text-task-sidecar"
            (mouseenter)="showSidecarPreview($event)"
            (mouseleave)="hideSidecarPreview()"
            (focusin)="showSidecarPreview($event)"
            (focusout)="hideSidecarPreview()">
            <button
              type="button"
              data-testid="text-task-sidecar-trigger"
              class="inline-flex items-center gap-1 rounded-full border border-stone-200/70 bg-stone-50/70 px-1.5 py-0.5 text-[8px] font-medium text-stone-500 transition-colors hover:border-amber-300/80 hover:bg-amber-50/70 hover:text-amber-700 focus:outline-none focus:ring-1 focus:ring-amber-300/80 dark:border-stone-700/70 dark:bg-stone-800/70 dark:text-stone-400 dark:hover:border-amber-700/70 dark:hover:bg-amber-900/20 dark:hover:text-amber-300"
              aria-label="任务僚机摘要"
              [attr.aria-describedby]="sidecarPreviewDescriptionId()"
              (pointerdown)="$event.stopPropagation()"
              (click)="onSidecarTriggerClick($event)"
              (touchstart)="$event.stopPropagation()">
              <span class="h-1.5 w-1.5 rounded-full bg-amber-400/80 dark:bg-amber-500/80" aria-hidden="true"></span>
              <span>僚机</span>
              <span class="font-semibold text-stone-600 dark:text-stone-300">{{ sidecarSummary().badges.length }}</span>
            </button>
            <span
              class="sr-only"
              role="tooltip"
              [id]="sidecarPreviewDescriptionId()">
              {{ sidecarPreviewDescriptionText() }}
            </span>
          </div>
        }
        <app-knowledge-anchor
          class="block"
          [taskId]="task().id"
          [isMobile]="isMobile()"
          [editable]="false"
          [compact]="true">
        </app-knowledge-anchor>
      } @else {
        <app-text-task-editor
          #taskEditor
          [task]="task()"
          [isMobile]="isMobile()"
          [userId]="userId()"
          [projectId]="projectId()"
          [connections]="connections()"
          [initialPreview]="editorPreview()"
          (addSibling)="addSibling.emit()"
          (addChild)="addChild.emit()"
          (deleteTask)="deleteTask.emit()"
          (parkTask)="parkTask.emit()"
          (attachmentError)="attachmentError.emit($event)"
          (openLinkedTask)="openLinkedTask.emit($event)"
          (previewModeChange)="onEditorPreviewChange($event)">
          <ng-container ngProjectAs="[taskMeta]" [ngTemplateOutlet]="meta" />
          <ng-container ngProjectAs="[taskGrip]" [ngTemplateOutlet]="grip" />
        </app-text-task-editor>
      }
    </div>
  `,
  styles: [`
    :host { display: block; min-width: 0; }

    .text-task-card {
      --card-ink: #312e29;
      --card-muted: #706b61;
      --card-paper: #fffefa;
      --card-accent: #306e68;
      --card-done: #377448;
      --card-line: color-mix(in srgb, var(--card-ink) 13%, transparent);
      --card-hit: 32px;
      --card-gutter: 14px;
      --card-marker: transparent;
      --task-selection: color-mix(in srgb, var(--card-accent) 19%, var(--card-paper));
      padding: 5px var(--card-gutter) 10px;
      border: 1px solid var(--card-line);
      border-radius: 10px;
      background: color-mix(in srgb, var(--card-paper) 74%, transparent);
      color: var(--card-ink);
      box-shadow: inset 3px 0 var(--card-marker);
      touch-action: pan-y pinch-zoom;
      contain: layout;
      transition: border-color 140ms, background-color 140ms;
    }
    :host-context([data-color-mode="dark"]) .text-task-card {
      --card-ink: #f2eee8;
      --card-muted: #b5afa6;
      --card-paper: #302d2a;
      --card-accent: #8acfc3;
      --card-done: #9fd2a0;
      --task-selection: color-mix(in srgb, var(--card-accent) 22%, var(--card-paper));
    }
    :host ::ng-deep .text-task-card ::selection {
      color: var(--card-ink);
      background-color: var(--task-selection);
      text-shadow: none;
    }
    .virtual-list-item:active:not(:has(.text-task-drag-handle:active, .text-task-sidecar-trigger:active, a:active)) {
      background: color-mix(in srgb, var(--card-accent) 8%, var(--card-paper));
      border-color: color-mix(in srgb, var(--card-accent) 42%, transparent);
    }
    .text-task-card .text-task-drag-handle:active { transform: none; background: var(--card-line); }
    .text-task-card--editing .text-task-card-meta { flex: 0 1 auto; min-width: 1ch; }
    .text-task-card--editing .task-number { max-width: 4rem; }
    .text-task-card--editing .text-task-badge { flex: none; }
    @container (max-width: 18.75rem) {
      .text-task-card--editing .text-task-card-meta:has(.text-task-badge) .task-number { display: none; }
      .text-task-card--editing .text-task-card-meta:has(.text-task-badge) { min-width: max-content; }
    }
    .text-task-card--mobile { --card-hit: 44px; --card-gutter: 12px; padding-block-start: 0; }
    .text-task-card--contains-paint { contain: layout paint; }
    .text-task-card.virtual-list-item { contain-intrinsic-size: auto 98px; }
    .task-overview, .text-task-card-meta, .task-status, .text-task-drag-handle {
      display: flex;
      align-items: center;
    }
    .text-task-card-meta {
      min-width: 0;
      flex: 1;
      gap: 7px;
      min-height: var(--card-hit);
      line-height: 1.35;
      font-size: 12px;
      color: var(--card-muted);
      font-variant-numeric: tabular-nums;
    }
    .task-number, .text-task-created-date, .text-task-badge {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .task-number { flex: 0 1 auto; max-width: 42%; font: 500 11px/1.4 ui-monospace, monospace; }
    .task-status { flex: none; gap: 4px; color: var(--card-accent); font-weight: 500; }
    .task-status svg { width: 13px; height: 13px; }
    .task-status[data-state="completed"] { color: var(--card-done); }
    .task-status[data-state="archived"] { color: var(--card-muted); }
    .text-task-badge { padding: 1px 5px; border-radius: 4px; font-size: 11px; }
    .text-task-created-date { margin-inline-start: auto; font-size: 11px; }
    .text-task-drag-handle {
      justify-content: center;
      flex: 0 0 44px;
      height: 44px;
      margin-inline-end: -8px;
      border-radius: 7px;
      color: var(--card-muted);
      touch-action: none;
      cursor: grab;
    }
    .text-task-drag-handle:active { color: var(--card-accent); cursor: grabbing; }
    .text-task-card-title, .text-task-card-excerpt {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      overflow: hidden;
      overflow-wrap: anywhere;
      text-align: start;
    }
    .text-task-card-title {
      width: 100%;
      -webkit-line-clamp: 2;
      line-height: 1.45;
      font-size: 15px;
      font-weight: 600;
      color: var(--card-ink);
    }
    .text-task-card-excerpt {
      margin-top: 3px;
      -webkit-line-clamp: 1;
      font-size: 13px;
      line-height: 1.55;
      color: var(--card-muted);
    }
    /* Rendered Markdown comes from innerHTML and has no Angular scope attribute. */
    :host ::ng-deep .text-task-card-excerpt :is(p, li, span:not([data-todo-index])) {
      color: inherit;
      margin-block: 0;
    }
    .text-task-card--writing {
      background: var(--card-paper);
      border-color: color-mix(in srgb, var(--card-accent) 48%, transparent);
      --card-marker: var(--card-accent);
    }
    .text-task-card--editing { border-color: var(--card-accent); padding-block-start: 6px; }
    .text-task-card--parked { --card-marker: #d49a49; }
    .text-task-card--dock-focused { border-color: #818cf8; --card-marker: #818cf8; }
    .text-task-card--dragging { border: 1px dashed var(--card-accent); opacity: .45; }
    .text-task-card .text-task-sidecar-trigger button { font-size: 11px; }
    .text-task-card button:focus-visible { outline: 2px solid var(--card-accent); outline-offset: -2px; }
    @media (hover: hover) and (pointer: fine) {
      .virtual-list-item:hover { background: var(--card-paper); border-color: var(--card-accent); }
      .text-task-drag-handle:hover { background: var(--card-line); }
    }
    @media (prefers-reduced-motion: reduce) { .text-task-card { transition: none; } }
  `],
})
export class TextTaskCardComponent implements OnDestroy, OnInit {
  readonly dockEngine = inject(DockEngineService);
  readonly projectState = inject(ProjectStateService);
  private readonly toast = inject(ToastService);
  private readonly logger = inject(LoggerService);
  private readonly textViewOps = inject(TextViewTaskOpsService, { optional: true });

  taskEditor = viewChild<TextTaskEditorComponent>('taskEditor');
  taskEditorElement = viewChild('taskEditor', { read: ElementRef });

  /** 编辑器是否处于预览模式（选中态子状态） */
  editorPreview = signal(true);

  private lastClickTime = 0;
  private lastClickWasNonEdit = false;
  private readonly DOUBLE_CLICK_DELAY = 300;

  task = input.required<Task>();
  /** Presentation only; mutation callbacks always keep the canonical task. */
  readonly displayTask = input<Task | null>(null);
  readonly statusLabel = computed(() => this.task().status === 'completed' ? '已完成' : this.task().status === 'archived' ? '已归档' : '进行中');
  isMobile = input(false);
  isSelected = input(false);
  isDragging = input(false);
  userId = input<string | null>(null);
  projectId = input<string | null>(null);
  connections = input<TaskConnectionInfo | null>(null);
  stageNumber = input(0);

  readonly sidecarSummary = computed(() => buildTaskSidecarSummary(this.task()));
  readonly sidecarPreviewLines = computed(() => this.sidecarSummary().tooltipLines);
  readonly sidecarPreviewDescriptionId = computed(() =>
    `text-task-sidecar-description-${this.toDomId(this.task().id)}`
  );
  readonly sidecarPreviewDescriptionText = computed(() => {
    const lines = this.sidecarPreviewLines();
    return lines.length > 0 ? `任务僚机摘要：${lines.join('；')}` : '任务僚机摘要';
  });
  private sidecarPreviewElement: HTMLElement | null = null;

  select = output<Task>();
  addSibling = output<void>();
  addChild = output<void>();
  deleteTask = output<void>();
  parkTask = output<void>();
  attachmentError = output<string>();
  openLinkedTask = output<{ taskId: string; event: Event }>();

  dragStart = output<{ event: DragEvent; task: Task }>();
  dragEnd = output<void>();
  dragOver = output<{ event: DragEvent; task: Task; stageNumber: number }>();
  touchStart = output<TaskTouchStartPayload>();
  touchMove = output<TouchEvent>();
  touchEnd = output<TouchEvent>();
  touchCancel = output<TouchEvent>();

  constructor() {
    try {
      let prevTask: Task | undefined;
      effect(() => {
        let curr: Task | undefined;
        try {
          curr = this.task();
        } catch {
          return;
        }
        if (prevTask?.displayId && prevTask.displayId !== '?' && curr?.displayId === '?') {
          this.logger.warn('TextTaskCard', 'displayId changed from valid to "?"', {
            taskId: curr?.id?.slice(-4) ?? 'unknown',
            prevDisplayId: prevTask.displayId,
            currDisplayId: curr.displayId,
            title: curr?.title || 'untitled',
            stage: curr?.stage,
            parentId: curr?.parentId?.slice(-4) ?? null,
          });
        }
        prevTask = curr;
      });
      effect(() => {
        this.syncSidecarPreviewWithSummary();
      });
    } catch {
      // SW chunk mismatch can lose injection context in rare cases.
    }
  }

  get cardClasses() {
    const selected = this.isSelected();
    // 拖动中的选中卡片保留虚线拖动态，不被选中纸面样式盖住。
    const writing = selected && !this.isDockFocused() && !this.isDragging();
    return {
      'virtual-list-item': !selected,
      'text-task-card--writing': writing,
      'text-task-card--editing': writing && !this.editorPreview(),
      'text-task-card--dock-focused ring-2 ring-indigo-400/70 shadow-[0_0_0_1px_rgba(99,102,241,0.18),0_0_20px_rgba(99,102,241,0.16)]': this.isDockFocused(),
      'text-task-card--dragging': this.isDragging(),
      'opacity-40 scale-98 border-2 border-retro-teal border-dashed bg-retro-teal/5': this.isDragging(),
    };
  }

  onEditorPreviewChange(isPreview: boolean) {
    this.editorPreview.set(isPreview);
  }

  showMobileDragHandle(): boolean {
    return this.isMobile();
  }

  isDocked(): boolean {
    return this.dockEngine.dockedTaskIds().has(this.task().id);
  }

  isDockFocused(): boolean {
    return this.dockEngine.focusingEntry()?.taskId === this.task().id;
  }

  ngOnInit(): void {
    const owner = this.projectState.captureActiveProjectOwner();
    const continuation = peekTextTaskEditorContinuity({
      userId: this.userId(),
      projectId: owner.projectId,
      ownerGeneration: owner.generation,
      taskId: this.task().id,
    });
    if (continuation) this.editorPreview.set(false);
  }

  ngOnDestroy(): void {
    this.hideSidecarPreview();
  }

  showSidecarPreview(event: Event): void {
    if (this.sidecarPreviewLines().length === 0) return;
    const trigger = event.currentTarget instanceof HTMLElement
      ? event.currentTarget
      : event.target instanceof HTMLElement
        ? event.target
        : null;
    if (!trigger) return;

    const preview = this.getOrCreateSidecarPreviewElement();
    this.renderSidecarPreview(preview);
    preview.style.visibility = 'hidden';
    preview.style.opacity = '0';
    preview.style.left = '0px';
    preview.style.top = '0px';

    const rect = trigger.getBoundingClientRect();
    const previewRect = preview.getBoundingClientRect();
    const previewWidth = previewRect.width || SIDECAR_PREVIEW_WIDTH_PX;
    const previewHeight = Math.min(previewRect.height || SIDECAR_PREVIEW_MARGIN_PX, window.innerHeight - SIDECAR_PREVIEW_MARGIN_PX * 2);
    let left = rect.right + SIDECAR_PREVIEW_GAP_PX;
    if (left + previewWidth > window.innerWidth - SIDECAR_PREVIEW_MARGIN_PX) {
      left = Math.max(SIDECAR_PREVIEW_MARGIN_PX, rect.left - SIDECAR_PREVIEW_GAP_PX - previewWidth);
    }

    const unclampedTop = rect.top + rect.height / 2 - previewHeight / 2;
    const top = Math.min(
      window.innerHeight - previewHeight - SIDECAR_PREVIEW_MARGIN_PX,
      Math.max(SIDECAR_PREVIEW_MARGIN_PX, unclampedTop),
    );

    preview.style.left = `${left}px`;
    preview.style.top = `${top}px`;
    preview.style.visibility = 'visible';
    preview.style.opacity = '1';
  }

  hideSidecarPreview(): void {
    this.sidecarPreviewElement?.remove();
    this.sidecarPreviewElement = null;
  }

  onSidecarTriggerClick(event: Event): void {
    if (event.cancelable) {
      event.preventDefault();
    }
    event.stopPropagation();

    if (this.sidecarPreviewElement?.dataset['pinned'] === 'true') {
      this.hideSidecarPreview();
      return;
    }

    this.showSidecarPreview(event);
    if (this.sidecarPreviewElement) {
      this.sidecarPreviewElement.dataset['pinned'] = 'true';
    }
  }

  private syncSidecarPreviewWithSummary(): void {
    let hasSignals = false;
    let hasPreviewLines = false;
    try {
      const summary = this.sidecarSummary();
      hasSignals = summary.hasSignals;
      hasPreviewLines = this.sidecarPreviewLines().length > 0;
    } catch {
      return;
    }

    if (!hasSignals || !hasPreviewLines) {
      this.hideSidecarPreview();
      return;
    }

    if (this.sidecarPreviewElement) {
      this.renderSidecarPreview(this.sidecarPreviewElement);
    }
  }

  private getOrCreateSidecarPreviewElement(): HTMLElement {
    if (this.sidecarPreviewElement) return this.sidecarPreviewElement;

    const element = document.createElement('div');
    element.dataset['testid'] = 'text-task-sidecar-preview';
    element.setAttribute('role', 'tooltip');
    this.applySidecarPreviewFrameStyle(element);
    document.body.appendChild(element);
    this.sidecarPreviewElement = element;
    return element;
  }

  private renderSidecarPreview(element: HTMLElement): void {
    element.replaceChildren();

    const header = document.createElement('div');
    this.applySidecarPreviewHeaderStyle(header);
    const dot = document.createElement('span');
    this.applySidecarPreviewDotStyle(dot);
    const title = document.createElement('span');
    title.textContent = '任务僚机';
    const count = document.createElement('span');
    count.textContent = `${this.sidecarSummary().badges.length} 条`;
    count.style.color = 'color-mix(in srgb, var(--theme-text, #57534e) 52%, transparent)';
    header.append(dot, title, count);

    const list = document.createElement('div');
    list.style.maxHeight = '16rem';
    list.style.overflowY = 'auto';
    list.style.paddingRight = '0.25rem';
    for (const line of this.sidecarPreviewLines()) {
      const row = document.createElement('div');
      row.textContent = line;
      row.style.overflowWrap = 'anywhere';
      list.appendChild(row);
    }

    element.append(header, list);
  }

  private applySidecarPreviewFrameStyle(element: HTMLElement): void {
    Object.assign(element.style, {
      position: 'fixed',
      zIndex: '70',
      width: `${SIDECAR_PREVIEW_WIDTH_PX}px`,
      maxWidth: 'calc(100vw - 16px)',
      maxHeight: 'calc(100vh - 16px)',
      overflowY: 'auto',
      pointerEvents: 'none',
      borderRadius: '12px',
      border: '1px solid color-mix(in srgb, var(--theme-border, #78716c) 65%, transparent)',
      background: 'color-mix(in srgb, var(--theme-card-bg, #ffffff) 95%, transparent)',
      color: 'var(--theme-text, #57534e)',
      boxShadow: '0 10px 26px rgba(28, 25, 23, 0.16)',
      padding: '8px',
      fontSize: '10px',
      lineHeight: '1.35',
      backdropFilter: 'blur(8px)',
      transition: 'opacity 120ms ease',
    });
  }

  private applySidecarPreviewHeaderStyle(header: HTMLElement): void {
    Object.assign(header.style, {
      display: 'flex',
      alignItems: 'center',
      gap: '4px',
      marginBottom: '2px',
      color: 'var(--theme-muted, #78716c)',
      fontSize: '9px',
      fontWeight: '600',
    });
  }

  private applySidecarPreviewDotStyle(dot: HTMLElement): void {
    Object.assign(dot.style, {
      width: '6px',
      height: '6px',
      borderRadius: '9999px',
      background: '#f59e0b',
      opacity: '0.82',
      flexShrink: '0',
    });
  }

  private toDomId(value: string): string {
    return value.replace(/[^A-Za-z0-9_-]/g, '_');
  }

  private isReadingSelection(target: EventTarget | null): boolean {
    const selection = window.getSelection();
    return target instanceof Element && !!selection?.anchorNode && target.contains(selection.anchorNode);
  }

  onCardClick(event: Event, titleButton = false) {
    const currentTask = this.readTask();
    const targetElement = event.target instanceof Element ? event.target : null;

    if (!titleButton && isInteractiveSelectionTarget(targetElement)) {
      event.stopPropagation();
      this.lastClickWasNonEdit = false;
      return;
    }

    const clickedInEditor = this.isSelected() && this.isClickInsideEditor(event.target);
    if (clickedInEditor) {
      event.stopPropagation();
      this.lastClickWasNonEdit = false;
      return;
    }

    if (hasActiveTextSelection()) {
      // Leave a reading selection intact when a drag ends on the card.
      if (this.isReadingSelection(event.currentTarget)) {
        event.stopPropagation();
        this.lastClickWasNonEdit = false;
        return;
      }
      clearActiveTextSelection();
    }

    // The card padding returns to reading without deselecting the task.
    if (this.isSelected()) {
      this.taskEditor()?.returnToReading();
      event.stopPropagation();
      return;
    }

    // Native keyboard activation opens the title directly. Keep touch double-tap for scrolling.
    if (!this.isMobile() || (titleButton && event instanceof MouseEvent && event.detail === 0)) {
      if (currentTask) {
        this.select.emit(currentTask);
      }
      event.stopPropagation();
      return;
    }

    const currentTime = Date.now();
    const timeSinceLastClick = currentTime - this.lastClickTime;

    if (this.lastClickWasNonEdit && timeSinceLastClick < this.DOUBLE_CLICK_DELAY) {
      if (currentTask) {
        this.select.emit(currentTask);
      }
      this.lastClickWasNonEdit = false;
      this.lastClickTime = 0;
    } else {
      this.lastClickWasNonEdit = true;
      this.lastClickTime = currentTime;
    }

    event.stopPropagation();
  }

  onContentPreviewClick(event: MouseEvent) {
    const linkTarget = handleMarkdownLinkAction(event, this.toast);
    if (!linkTarget) {
      return;
    }

    if (linkTarget.kind === 'task' && linkTarget.taskId) {
      this.openLinkedTask.emit({ taskId: linkTarget.taskId, event });
    }
  }

  onCardPointerDown(event: PointerEvent) {
    const currentTask = this.readTask();
    if (!this.isSelected()) {
      return;
    }

    if (event.button !== 0 || event.isPrimary === false) {
      return;
    }

    if (!currentTask) {
      return;
    }

    this.textViewOps?.armContainerClickGuard(currentTask.id);
  }

  onDragHandleClick(event: Event): void {
    if (event.cancelable) {
      event.preventDefault();
    }
    event.stopPropagation();
  }

  onDragHandleTouchStart(event: TouchEvent): void {
    if (event.cancelable) {
      event.preventDefault();
    }
    event.stopPropagation();
    this.touchStart.emit({ event, task: this.task(), gestureMode: 'handle' });
  }

  private readTask(): Task | null {
    let task: Task | null = null;
    try {
      task = this.task();
    } catch {
      task = null;
    }

    return task;
  }

  private isClickInsideEditor(target: EventTarget | null): boolean {
    if (!target) return false;
    const editorElement = this.taskEditorElement()?.nativeElement;
    if (!editorElement) return false;

    if (target instanceof Node && editorElement.contains(target)) {
      return true;
    }

    if (target instanceof Element) {
      return !!target.closest('app-text-task-editor');
    }

    return false;
  }

  onDragStart(event: DragEvent) {
    if (!this.isSelected()) {
      this.dragStart.emit({ event, task: this.task() });
    } else {
      event.preventDefault();
    }
  }

  onDragEnd() {
    if (!this.isSelected()) {
      this.dragEnd.emit();
    }
  }

  onDragOver(event: DragEvent) {
    this.dragOver.emit({ event, task: this.task(), stageNumber: this.stageNumber() });
  }

  onTouchStart(event: TouchEvent) {
    if (this.isSelected() || this.isMobile()) {
      return;
    }

    this.touchStart.emit({ event, task: this.task() });
  }

  onTouchMove(event: TouchEvent) {
    if (this.isSelected() || this.isMobile()) {
      return;
    }

    this.touchMove.emit(event);
    if (this.isDragging() && event.cancelable) {
      event.preventDefault();
    }
  }

  onTouchEnd(event: TouchEvent) {
    if (this.isSelected() || this.isMobile()) {
      return;
    }

    this.touchEnd.emit(event);
  }

  onTouchCancel(event: TouchEvent) {
    if (this.isSelected() || this.isMobile()) {
      return;
    }

    this.touchCancel.emit(event);
  }
}
