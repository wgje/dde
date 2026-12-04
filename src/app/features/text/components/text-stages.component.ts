import { Component, inject, Input, Output, EventEmitter, signal, computed, effect, ChangeDetectionStrategy, ElementRef, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { UiStateService } from '../../../../services/ui-state.service';
import { ProjectStateService } from '../../../../services/project-state.service';
import { LoggerService } from '../../../../services/logger.service';
import { Task } from '../../../../models';
import { DropTargetInfo, TaskTouchStartPayload } from './text-view.types';
import { TextStageCardComponent } from './text-stage-card.component';

/**
 * 阶段区容器组件
 * 管理筛选栏和阶段列表的显示
 */
@Component({
  selector: 'app-text-stages',
  standalone: true,
  imports: [CommonModule, TextStageCardComponent],
  host: {
    class: 'flex flex-1 min-h-0 min-w-0',
    '[class.text-stages-mobile]': 'isMobile',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section 
      class="text-stages-section flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col">
      <div 
        class="text-stages-surface w-full flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
        
        <div class="inline-filter-area" (click)="$event.stopPropagation()" (keydown.escape)="closeFilters()">
          <div class="inline-filter-bar">
            <div class="inline-filter-field">
              <span class="inline-filter-label">阶段</span>
              <button type="button" class="inline-filter-trigger" (click)="toggleFilter('stage', $event)"
                [attr.aria-expanded]="isStageFilterOpen()" aria-label="阶段筛选">
                <span>{{ currentStageLabel() }}</span><svg class="inline-filter-chevron" [class.is-open]="isStageFilterOpen()" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M6.7 9h10.6a.8.8 0 0 1 .6 1.33l-5.3 5.9a.8.8 0 0 1-1.2 0l-5.3-5.9A.8.8 0 0 1 6.7 9Z" /></svg>
              </button>
            </div>
            <div class="inline-filter-field">
              <span class="inline-filter-label">延伸</span>
              <button type="button" class="inline-filter-trigger" (click)="toggleFilter('root', $event)"
                [attr.aria-expanded]="isRootFilterOpen()" [title]="currentRootLabel()" aria-label="延伸任务筛选">
                <span class="inline-filter-value">{{ currentRootLabel() }}</span><svg class="inline-filter-chevron" [class.is-open]="isRootFilterOpen()" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M6.7 9h10.6a.8.8 0 0 1 .6 1.33l-5.3 5.9a.8.8 0 0 1-1.2 0l-5.3-5.9A.8.8 0 0 1 6.7 9Z" /></svg>
              </button>
            </div>
          </div>
          @if (isStageFilterOpen()) {
            <div class="inline-filter-options inline-stage-options" role="group" aria-label="阶段筛选选项">
              <button type="button" class="inline-filter-option" [attr.aria-pressed]="uiState.stageFilter() === 'all'" (click)="setStageFilter('all')">
                <span>全部</span>@if (uiState.stageFilter() === 'all') { <span aria-hidden="true">✓</span> }
              </button>
              @for (stage of availableStages(); track stage.stageNumber) {
                <button type="button" class="inline-filter-option" [attr.aria-pressed]="uiState.stageFilter() === stage.stageNumber" (click)="setStageFilter(stage.stageNumber)">
                  <span>阶段 {{ stage.stageNumber }}</span>@if (uiState.stageFilter() === stage.stageNumber) { <span aria-hidden="true">✓</span> }
                </button>
              }
            </div>
          }
          @if (isRootFilterOpen()) {
            <div class="inline-filter-options inline-root-options" role="group" aria-label="延伸任务选项">
              <button type="button" class="inline-filter-option" [attr.aria-pressed]="uiState.stageViewRootFilter() === 'all'" (click)="setRootFilter('all')">
                <span>全部任务</span>@if (uiState.stageViewRootFilter() === 'all') { <span aria-hidden="true">✓</span> }
              </button>
              @for (task of projectState.allStage1Tasks(); track task.id) {
                <button type="button" class="inline-filter-option" [attr.aria-pressed]="uiState.stageViewRootFilter() === task.id" (click)="setRootFilter(task.id)">
                  <span>{{ task.title || task.displayId || '未命名任务' }}</span>@if (uiState.stageViewRootFilter() === task.id) { <span aria-hidden="true">✓</span> }
                </button>
              }
            </div>
          }
        </div>

        <!-- 阶段列表 -->
           <div class="stage-scroll-container custom-scrollbar w-full flex-1 min-h-0 min-w-0 overflow-auto"
             data-stage-scroll-container>
          @for (stage of visibleStages(); track stage.stageNumber) {
            <app-text-stage-card
              class="stage-scroll-item"
              [stage]="stage"
              [isMobile]="isMobile"
              [isExpanded]="isStageExpanded(stage.stageNumber)"
              [selectedTaskId]="selectedTaskId"
              [draggingTaskId]="draggingTaskId"
              [isDragOver]="dragOverStage === stage.stageNumber"
              [dropTargetInfo]="dropTargetInfo"
              [userId]="userId"
              [projectId]="projectId"
              (toggleExpand)="onToggleExpand($event)"
              (stageDragOver)="onStageDragOver($event)"
              (stageDragLeave)="onStageDragLeave($event)"
              (stageDrop)="onStageDrop($event)"
              (taskSelect)="taskSelect.emit($event)"
              (addSibling)="addSibling.emit($event)"
              (addChild)="addChild.emit($event)"
              (deleteTask)="deleteTask.emit($event)"
              (parkTask)="parkTask.emit($event)"
              (attachmentError)="attachmentError.emit($event)"
              (openLinkedTask)="openLinkedTask.emit($event)"
              (taskDragStart)="taskDragStart.emit($event)"
              (taskDragEnd)="taskDragEnd.emit()"
              (taskDragOver)="taskDragOver.emit($event)"
              (taskTouchStart)="taskTouchStart.emit($event)"
              (taskTouchMove)="taskTouchMove.emit($event)"
              (taskTouchEnd)="taskTouchEnd.emit($event)"
              (taskTouchCancel)="taskTouchCancel.emit($event)">
            </app-text-stage-card>
          }
          
          <!-- 添加阶段按钮 -->
          <button type="button" class="add-stage-button" (click)="addNewStage.emit()">
            <span>{{ addStageLabel() }}</span>
          </button>
        </div>
      </div>
    </section>
  `,
  styles: [`
    :host { container: text-stages / inline-size; }
    .text-stages-section { padding: 0 var(--text-pane-gutter, 16px) 24px; }
    .text-stages-surface { border-top: 1px solid var(--theme-border, #e7e5e4); padding-top: 8px; }
    .add-stage-button { grid-column: 1 / -1; display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 48px; padding: 8px 16px; border: 0; border-top: 1px solid var(--theme-border, #d6d3d1); border-radius: 0; background: transparent; color: var(--theme-text, #57534e); font: inherit; font-size: 12px; cursor: pointer; }
    .add-stage-button:hover { background: color-mix(in srgb, var(--theme-text, #57534e) 4%, transparent); border-color: var(--theme-text, #78716c); }
    button:focus-visible { outline: 2px solid var(--theme-text-dark, #292524); outline-offset: 2px; }
    @container text-stages (min-width: 600px) { .text-stages-section { padding-inline: var(--text-pane-gutter, 24px); } }
    .inline-filter-area { flex: 0 0 auto; margin-bottom: 12px; color: var(--theme-text-dark, #44403c); font-size: 12px; }
    .inline-filter-bar { display: flex; align-items: center; justify-content: flex-start; flex-wrap: wrap; gap: 4px 24px; min-width: 0; }
    .inline-filter-field { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .inline-filter-label { color: var(--theme-text, #57534e); font-size: 11px; white-space: nowrap; }
    .inline-filter-trigger { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 72px; min-height: 36px; padding: 6px 8px; border: 0; border-bottom: 1px solid transparent; border-radius: 0; background: transparent; box-shadow: none; color: var(--theme-text-dark, #292524); font: inherit; font-weight: 500; cursor: pointer; }
    .inline-filter-trigger:hover { border-bottom-color: var(--theme-text, #57534e); }
    .inline-filter-trigger[aria-expanded="true"] { color: var(--theme-text-dark, #292524); border-bottom-color: currentColor; background: transparent; }
    .inline-filter-value { max-width: min(180px, 40cqi); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .inline-filter-chevron { flex: 0 0 auto; width: 16px; height: 16px; color: var(--theme-text, #57534e); transition: transform 130ms ease; }
    .inline-filter-chevron.is-open { transform: rotate(180deg); }
    .inline-filter-options { margin: 5px 0 0; max-height: min(220px, 30dvh); overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
    .inline-stage-options { display: flex; flex-wrap: wrap; gap: 4px 9px; }
    .inline-filter-option { min-width: 48px; position: relative; display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 36px; padding: 7px 12px; border: 0; border-radius: 0; background: transparent; text-align: left; cursor: pointer; font: inherit; color: inherit; }
    .inline-filter-option:hover { background: rgb(120 113 108 / 7%); }
    .inline-filter-option[aria-pressed="true"] { color: #626f38; }
    .inline-filter-option[aria-pressed="true"]::before { content: ''; position: absolute; left: 1px; top: 12px; bottom: 12px; width: 2px; background: currentColor; }
    .inline-stage-options .inline-filter-option[aria-pressed="true"]::before { inset: auto 12px 2px; width: auto; height: 2px; }
    .inline-root-options .inline-filter-option { width: 100%; }
    .inline-root-options .inline-filter-option > span:first-child { min-width: 0; overflow-wrap: anywhere; }
    :host(.text-stages-mobile) .inline-filter-trigger, :host(.text-stages-mobile) .inline-filter-option { min-width: 0; min-height: 44px; }
    @media (pointer: coarse) { :host(:not(.text-stages-mobile)) .inline-filter-trigger, :host(:not(.text-stages-mobile)) .inline-filter-option { min-height: 48px; } }
    @media (prefers-reduced-motion: reduce) { .inline-filter-chevron { transition: none; } }

    .animate-dropdown {
      animation: dropdown 0.1s ease-out;
    }
    @keyframes dropdown {
      from { opacity: 0; transform: translateY(-4px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .stage-scroll-container {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
      gap: 16px;
      align-content: start;
      align-items: start;
      overflow-x: hidden;
      overscroll-behavior-y: auto;
      scroll-padding-block: 0.75rem;
      touch-action: pan-y pinch-zoom;
      -webkit-overflow-scrolling: touch;
      scrollbar-gutter: auto;
      overflow-anchor: none;
      /* 将外层阶段列表提升为独立合成层，同时保留原生滚动链路的边界交接 */
      transform: translateZ(0);
    }

    /* Preserve phone geometry; remove the decorative panel surface. */
    :host(.text-stages-mobile) .text-stages-section { padding: 0 8px 16px; }
    :host(.text-stages-mobile) .text-stages-surface { padding: 8px; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
    :host(.text-stages-mobile) .stage-scroll-container { display: flex; flex-direction: column; align-items: stretch; gap: 8px; scrollbar-gutter: stable; }
    :host(.text-stages-mobile) .stage-scroll-item { flex-shrink: 0; }
    :host(.text-stages-mobile) .add-stage-button { min-height: 60px; padding: 16px 0; border-width: 2px; font-size: 18px; font-weight: 300; flex-shrink: 0; }
    .stage-scroll-item {
      min-width: 0;
      scroll-margin-block: 0.75rem;
    }
  `]
})
export class TextStagesComponent {
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly uiState = inject(UiStateService);
  readonly projectState = inject(ProjectStateService);
  private readonly logger = inject(LoggerService);
  
  @Input() isMobile = false;
  @Input() selectedTaskId: string | null = null;
  @Input() draggingTaskId: string | null = null;
  @Input() dragOverStage: number | null = null;
  @Input() dropTargetInfo: DropTargetInfo | null = null;
  @Input() userId: string | null = null;
  @Input() projectId: string | null = null;
  
  // 阶段事件
  @Output() addNewStage = new EventEmitter<void>();
  @Output() stageDragOver = new EventEmitter<{ event: DragEvent; stageNumber: number }>();
  @Output() stageDragLeave = new EventEmitter<{ event: DragEvent; stageNumber: number }>();
  @Output() stageDrop = new EventEmitter<{ event: DragEvent; stageNumber: number }>();
  
  // 任务事件
  @Output() taskSelect = new EventEmitter<Task>();
  @Output() addSibling = new EventEmitter<Task>();
  @Output() addChild = new EventEmitter<Task>();
  @Output() deleteTask = new EventEmitter<Task>();
  @Output() parkTask = new EventEmitter<Task>();
  @Output() attachmentError = new EventEmitter<string>();
  @Output() openLinkedTask = new EventEmitter<{ taskId: string; event: Event }>();
  
  // 拖拽事件
  @Output() taskDragStart = new EventEmitter<{ event: DragEvent; task: Task }>();
  @Output() taskDragEnd = new EventEmitter<void>();
  @Output() taskDragOver = new EventEmitter<{ event: DragEvent; task: Task; stageNumber: number }>();
  @Output() taskTouchStart = new EventEmitter<TaskTouchStartPayload>();
  @Output() taskTouchMove = new EventEmitter<TouchEvent>();
  @Output() taskTouchEnd = new EventEmitter<TouchEvent>();
  @Output() taskTouchCancel = new EventEmitter<TouchEvent>();
  
  // 筛选状态
  readonly isStageFilterOpen = signal(false);
  readonly isRootFilterOpen = signal(false);
  
  // 折叠状态
  readonly collapsedStages = signal<Set<number>>(new Set());
  
  // 计算属性
  readonly currentStageLabel = computed(() => {
    const filter = this.uiState.stageFilter();
    return filter === 'all' ? '全部' : `阶段 ${filter}`;
  });

  readonly currentRootLabel = computed(() => {
    const filter = this.uiState.stageViewRootFilter();
    if (filter === 'all') return '全部任务';
    const task = this.projectState.getTask(filter);
    if (!task) return '全部任务';
    return task.title || task.displayId || '未命名任务';
  });

  /** 可选阶段列表（考虑延伸筛选后的有效阶段） */
  readonly availableStages = computed(() => {
    const rootFilter = this.uiState.stageViewRootFilter();
    let stages = this.projectState.stages();
    
    // 如果有延伸筛选，只保留有该根任务子孙的阶段
    if (rootFilter !== 'all') {
      const root = this.projectState.getTask(rootFilter);
      if (root) {
        stages = stages.filter(stage =>
          stage.tasks.some(task =>
            task.id === root.id || task.displayId.startsWith(root.displayId + ',')
          )
        );
      }
    }
    
    return stages;
  });

  readonly visibleStages = computed(() => {
    const stageFilter = this.uiState.stageFilter();
    const rootFilter = this.uiState.stageViewRootFilter();
    let stages = this.projectState.stages();
    
    // 应用阶段筛选
    if (stageFilter !== 'all') {
      stages = stages.filter(s => s.stageNumber === stageFilter);
    }
    
    // 应用延伸筛选
    if (rootFilter !== 'all') {
      const root = this.projectState.getTask(rootFilter);
      if (root) {
        // DEBUG: 追踪带有 "?" displayId 的任务
        const allStage1Tasks = stages.flatMap(s => s.tasks).filter(t => t.stage === 1 && !t.parentId);
        const tasksWithQuestionMark = allStage1Tasks.filter(t => t.displayId === '?');
        if (tasksWithQuestionMark.length > 0) {
          this.logger.warn('TextStages', 'Stage 1 roots with displayId="?"', 
            tasksWithQuestionMark.map(t => ({ id: t?.id?.slice(-4) ?? 'unknown', title: t?.title || 'untitled' }))
          );
        }
        
        const beforeFilter = stages.flatMap(s => s.tasks);
        stages = stages.map(stage => ({
          ...stage,
          tasks: stage.tasks.filter(task => 
            task.id === root.id || task.displayId.startsWith(root.displayId + ',')
          )
        })).filter(stage => stage.tasks.length > 0);
        const afterFilter = stages.flatMap(s => s.tasks);
        
        // DEBUG: 检查是否有任务因为 displayId 问题被过滤掉
        if (beforeFilter.length !== afterFilter.length) {
          const filteredOut = beforeFilter.filter(bt => !afterFilter.some(at => at.id === bt.id));
          const invalidFiltered = filteredOut.filter(t => t.displayId === '?' || !t.displayId?.startsWith(root.displayId));
          if (invalidFiltered.length > 0) {
            this.logger.warn('TextStages', 'Tasks filtered out due to displayId mismatch', {
              rootDisplayId: root.displayId,
              filteredTasks: invalidFiltered.map(t => ({
                id: t?.id?.slice(-4) ?? 'unknown',
                displayId: t?.displayId ?? 'unknown',
                title: t?.title || 'untitled'
              }))
            });
          }
        }
      }
    }
    
    return stages;
  });

  readonly addStageLabel = computed(() => {
    const stages = this.projectState.stages()
      .filter(stage => stage.tasks.some(task => !task.deletedAt && task.status !== 'archived'));
    return stages.length > 0 && stages.every(stage => stage.stageNumber !== 1)
      ? '+ 补回阶段 1'
      : '+ 新阶段';
  });
  
  constructor() {
    // 初始化时折叠所有阶段
    queueMicrotask(() => {
      const collapsed = new Set(this.projectState.stages().map(s => s.stageNumber));
      this.collapsedStages.set(collapsed);
    });
    
    // 监听项目切换：切换项目时重置阶段折叠状态
    effect(() => {
      const projectId = this.projectState.activeProjectId();
      
      if (projectId) {
        // 项目切换时，折叠所有阶段
        // 确保用户进入新项目时获得一致的初始状态
        queueMicrotask(() => {
          const collapsed = new Set(this.projectState.stages().map(s => s.stageNumber));
          this.collapsedStages.set(collapsed);
        });
      }
    });
  }
  
  isStageExpanded(stageNumber: number): boolean {
    return !this.collapsedStages().has(stageNumber);
  }
  
  closeFilters(): void {
    this.isStageFilterOpen.set(false);
    this.isRootFilterOpen.set(false);
  }

  @HostListener('document:click', ['$event'])
  onFilterOutsideClick(event: Event): void {
    const area = this.element.nativeElement.querySelector('.inline-filter-area');
    if (event.target instanceof Node && !area?.contains(event.target)) this.closeFilters();
  }

  toggleFilter(type: 'stage' | 'root', event: Event) {
    event.stopPropagation();
    if (type === 'stage') {
      this.isStageFilterOpen.update(v => !v);
      this.isRootFilterOpen.set(false);
    } else {
      this.isRootFilterOpen.update(v => !v);
      this.isStageFilterOpen.set(false);
    }
  }
  
  setStageFilter(value: 'all' | number) {
    this.uiState.setStageFilter(value);
    this.isStageFilterOpen.set(false);
  }
  
  setRootFilter(value: string) {
    this.uiState.stageViewRootFilter.set(value);
    this.isRootFilterOpen.set(false);
    
    // 如果当前阶段筛选在新的延伸筛选下不可用，重置为"全部"
    const currentStageFilter = this.uiState.stageFilter();
    if (currentStageFilter !== 'all') {
      // 需要在下一个微任务中检查，因为 availableStages 依赖 stageViewRootFilter
      queueMicrotask(() => {
        const available = this.availableStages();
        const stillValid = available.some(s => s.stageNumber === currentStageFilter);
        if (!stillValid) {
          this.uiState.setStageFilter('all');
        }
      });
    }
  }
  
  onToggleExpand(stageNumber: number) {
    this.collapsedStages.update(set => {
      const newSet = new Set(set);
      newSet.has(stageNumber) ? newSet.delete(stageNumber) : newSet.add(stageNumber);
      return newSet;
    });
  }
  
  /** 展开指定阶段 */
  expandStage(stageNumber: number) {
    this.collapsedStages.update(set => {
      const newSet = new Set(set);
      newSet.delete(stageNumber);
      return newSet;
    });
  }
  
  /** 折叠指定阶段 */
  collapseStage(stageNumber: number) {
    this.collapsedStages.update(set => {
      const newSet = new Set(set);
      newSet.add(stageNumber);
      return newSet;
    });
  }
  
  onStageDragOver(data: { event: DragEvent; stageNumber: number }) {
    this.stageDragOver.emit(data);
  }
  
  onStageDragLeave(data: { event: DragEvent; stageNumber: number }) {
    this.stageDragLeave.emit(data);
  }
  
  onStageDrop(data: { event: DragEvent; stageNumber: number }) {
    this.stageDrop.emit(data);
  }
}
