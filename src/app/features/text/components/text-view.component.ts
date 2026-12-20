import { Component, Injector, inject, signal, computed, Output, EventEmitter, OnInit, OnDestroy, ElementRef, ViewChild, NgZone, ChangeDetectionStrategy, afterRenderEffect, effect, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { LoggerService } from '../../../../services/logger.service';
import { UiStateService } from '../../../../services/ui-state.service';
import { ProjectStateService } from '../../../../services/project-state.service';
import { UserSessionService } from '../../../../services/user-session.service';
import { TaskOperationAdapterService } from '../../../../services/task-operation-adapter.service';
import { SyncCoordinatorService } from '../../../../services/sync-coordinator.service';
import { HandoffCoordinatorService } from '../../../../services/handoff-coordinator.service';
import { Task } from '../../../../models';
import { getErrorMessage, isFailure } from '../../../../utils/result';
import { readTaskDragPayload, writeTaskDragPayload } from '../../../../utils/task-drag-payload';
import type { TaskTouchStartPayload } from './text-view.types';

// 子组件导入
import { TextViewLoadingComponent } from './text-view-loading.component';
import { TextUnfinishedComponent } from './text-unfinished.component';
import { TextUnassignedComponent } from './text-unassigned.component';
import { TextStagesComponent } from './text-stages.component';
import { TextDeleteDialogComponent } from './text-delete-dialog.component';
import { TextViewDragDropService } from '../services/text-view-drag-drop.service';
import { TextViewTaskOpsService } from '../services/text-view-task-ops.service';

export function registerTextViewProjectRetirement(
  projectState: Pick<ProjectStateService, 'registerBeforeActiveProjectChange'>,
  retire: () => void,
): () => void {
  return projectState.registerBeforeActiveProjectChange(() => retire());
}

/**
 * 文本视图容器组件
 * 作为纯粹的协调组件，管理子组件间的通信和状态
 */
@Component({
  selector: 'app-text-view',
  standalone: true,
  imports: [
    CommonModule,
    TextViewLoadingComponent,
    TextUnfinishedComponent,
    TextUnassignedComponent,
    TextStagesComponent,
    TextDeleteDialogComponent,
  ],
  providers: [TextViewTaskOpsService],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div #scrollContainer class="flex flex-col h-full min-h-0 min-w-0 theme-bg overflow-y-auto overflow-x-hidden text-view-scroll-container"
         (click)="ops.onContainerClick($event)"
         (touchend)="onGlobalTouchEnd($event)"
         (touchcancel)="onGlobalTouchCancel($event)">
      
      <!-- 只在首次加载（无本地数据）时显示骨架屏，增量同步时保留现有内容 -->
      @if (showLoadingSkeleton()) {
        <app-text-view-loading [isMobile]="isMobile()" />
      } @else {
        
        <!-- 待办事项区 -->
        <app-text-unfinished
          [isMobile]="isMobile()"
          (jumpToTask)="ops.onJumpToTask($event)"
        />
        
        <!-- 待分配区 -->
        <app-text-unassigned
          #unassignedRef
          [isMobile]="isMobile()"
          [draggingTaskId]="dragDropService.draggingTaskId()"
          (taskClick)="ops.onUnassignedTaskClick($event)"
          (openLinkedTask)="ops.onOpenLinkedTask($event)"
          (createUnassigned)="ops.onCreateUnassigned()"
          (dragStart)="onDragStart($event)"
          (dragEnd)="onDragEnd()"
          (touchStart)="onTouchStart($event)"
          (touchMove)="onTouchMove($event)"
          (touchEnd)="onTouchEnd($event)"
          (touchCancel)="onTouchCancel($event)"
        />
        
        <!-- 阶段区 -->
        <app-text-stages
          #stagesRef
          [isMobile]="isMobile()"
          [selectedTaskId]="selectedTaskId()"
          [draggingTaskId]="dragDropService.draggingTaskId()"
          [dragOverStage]="dragDropService.dragOverStage()"
          [dropTargetInfo]="dragDropService.dropTargetInfo()"
          [userId]="userSession.currentUserId()"
          [projectId]="projectState.activeProjectId()"
          (addNewStage)="ops.onAddNewStage()"
          (stageDragOver)="onStageDragOver($event)"
          (stageDragLeave)="onStageDragLeave($event)"
          (stageDrop)="onStageDrop($event)"
          (taskSelect)="ops.onTaskSelect($event)"
          (addSibling)="ops.onAddSibling($event)"
          (addChild)="ops.onAddChild($event)"
          (deleteTask)="ops.onDeleteTask($event)"
          (parkTask)="ops.onParkTask($event)"
          (attachmentError)="ops.onAttachmentError($event)"
          (openLinkedTask)="ops.onOpenLinkedTask($event)"
          (taskDragStart)="onDragStart($event)"
          (taskDragEnd)="onDragEnd()"
          (taskDragOver)="onTaskDragOver($event)"
          (taskTouchStart)="onTaskTouchStart($event)"
          (taskTouchMove)="onTouchMove($event)"
          (taskTouchEnd)="onTouchEnd($event)"
          (taskTouchCancel)="onTouchCancel($event)"
        />
        
        <!-- 删除确认弹窗 -->
        @if (deleteConfirmTask()) {
          <app-text-delete-dialog
            [task]="deleteConfirmTask()!"
            [isMobile]="isMobile()"
            [hasChildren]="ops.hasChildren(deleteConfirmTask()!)"
            [keepChildren]="deleteKeepChildren()"
            [pending]="ops.pendingDeleteTaskId() === deleteConfirmTask()!.id"
            (confirm)="ops.onConfirmDelete($event)"
            (cancel)="ops.onCancelDelete()"
            (keepChildrenChange)="deleteKeepChildren.set($event)"
          />
        }
        
      }
    </div>
  `
})
export class TextViewComponent implements OnInit, OnDestroy {
  private readonly injector = inject(Injector);
  readonly uiState = inject(UiStateService);
  readonly projectState = inject(ProjectStateService);
  readonly userSession = inject(UserSessionService);
  private readonly syncCoordinator = inject(SyncCoordinatorService);
  private readonly handoffCoordinator = inject(HandoffCoordinatorService, {
    optional: true,
  });
  readonly dragDropService = inject(TextViewDragDropService);
  readonly ops = inject(TextViewTaskOpsService);
  private readonly ngZone = inject(NgZone);
  private readonly logger = inject(LoggerService).category('TextView');

  private get taskOpsAdapter(): TaskOperationAdapterService {
    return this.injector.get(TaskOperationAdapterService);
  }
  
  /** 全局触摸事件监听器的绑定引用 */
  private boundGlobalTouchMove = this.handleGlobalTouchMove.bind(this);
  private boundGlobalTouchEnd = this.handleGlobalTouchEnd.bind(this);
  private boundGlobalTouchCancel = this.handleGlobalTouchCancel.bind(this);
  /** pointer/click/自定义事件监听器绑定引用（必须复用同一函数引用，否则无法移除监听器） */
  private boundGlobalPointerUp = this.handleGlobalPointerUp.bind(this);
  private boundEmergencyCleanup = this.handleEmergencyCleanup.bind(this);
  private boundTouchDragTimeout = this.handleTouchDragTimeout.bind(this) as EventListener;
  private boundMouseDragLost = this.handleMouseDragLost.bind(this) as EventListener;

  /** 移动端视图切换追踪（用于切换时收起编辑态） */
  private lastMobileActiveView: 'text' | 'flow' | null = null;
  private readonly unregisterProjectRetirement: () => void;
  private isGlobalTouchMoveListening = false;
  
  @ViewChild('scrollContainer', { static: true }) scrollContainerRef!: ElementRef<HTMLElement>;
  @ViewChild('stagesRef') stagesRef!: TextStagesComponent;
  @ViewChild('unassignedRef') unassignedRef!: TextUnassignedComponent;
  
  @Output() focusFlowNode = new EventEmitter<string>();
  
  // UI 状态
  readonly selectedTaskId = signal<string | null>(null);
  readonly deleteConfirmTask = signal<Task | null>(null);
  readonly deleteKeepChildren = signal(false);
  /** stage drop 异步处理在途标记：期间 dragend 的清理让位给 onStageDrop 的 finally */
  private stageDropInProgress = false;
  
  // 计算属性
  readonly isMobile = this.uiState.isMobile;
  
  /**
   * 是否显示加载骨架屏
   * 只在首次加载（无本地数据）时显示，增量同步时保留现有内容
   */
  readonly showLoadingSkeleton = computed(() => {
    const isLoading = this.syncCoordinator.isLoadingRemote();
    const hasLocalData = this.projectState.tasks().length > 0 || this.projectState.stages().length > 0;
    return isLoading && !hasLocalData;
  });
  
  constructor() {
    this.unregisterProjectRetirement = registerTextViewProjectRetirement(
      this.projectState, () => this.resetTextEditingState(),
    );
    // effect() 必须在注入上下文中调用（构造函数），否则抛 NG0203
    this.setupSignalEffects();
    afterRenderEffect(() => {
      const scope = this.handoffCoordinator?.captureStartupContentOwnerScope?.();
      this.handoffCoordinator?.markStartupContentViewPresented(scope);
    });
  }
  
  /**
   * 信号 effect 集中注册（必须在构造函数中调用以确保注入上下文可用）
   */
  private setupSignalEffects(): void {
    // 移动端视图切换：离开文本视图时收起所有展开/编辑态
    effect(() => {
      const isMobile = this.uiState.isMobile();
      const activeView = this.uiState.activeView();

      if (!isMobile) {
        const isInitialView = this.lastMobileActiveView === null;
        this.lastMobileActiveView = activeView;
        if (isInitialView) this.resetTextEditingState();
        return;
      }

      const previousView = this.lastMobileActiveView;
      this.lastMobileActiveView = activeView;

      if (previousView === activeView) return;

      if (activeView !== 'text') {
        this.resetTextEditingState();
        return;
      }

      this.resetTextEditingState();
    });
  }
  
  ngOnInit() {
    // 重置所有编辑状态
    this.selectedTaskId.set(null);
    
    // 初始化任务操作服务
    this.ops.init({
      selectedTaskId: this.selectedTaskId,
      deleteConfirmTask: this.deleteConfirmTask,
      deleteKeepChildren: this.deleteKeepChildren,
      focusFlowNode: this.focusFlowNode,
      isMobile: this.isMobile,
      getStagesRef: () => this.stagesRef,
      getUnassignedRef: () => this.unassignedRef,
    });
    this.ops.attachNestedScrollHandoff(this.scrollContainerRef.nativeElement);
    
    // 在 document 上注册全局触摸事件监听器
    document.addEventListener('touchend', this.boundGlobalTouchEnd, { capture: true, passive: false });
    document.addEventListener('touchcancel', this.boundGlobalTouchCancel, { capture: true, passive: false });
    document.addEventListener('pointerup', this.boundGlobalPointerUp, { capture: true });
    document.addEventListener('pointercancel', this.boundGlobalPointerUp, { capture: true });
    document.addEventListener('click', this.boundEmergencyCleanup, { capture: true });
    document.addEventListener('touchDragTimeout', this.boundTouchDragTimeout);
    document.addEventListener('mouseDragLost', this.boundMouseDragLost);
  }
  
  /** 处理 pointerup 事件 - 作为 touchend 的备用 */
  private handleGlobalPointerUp(event: PointerEvent) {
    if (event.pointerType !== 'touch') return;

    const hasTask = !!this.dragDropService.touchDragTask;
    const isDragging = this.dragDropService.isTouchDragging;
    if (!hasTask && !isDragging) return;
    
    const dragActivationTime = this.dragDropService.getDragActivationTime();
    if (dragActivationTime && Date.now() - dragActivationTime < 500) return;
    
    if (!event.isPrimary) return;
    
    this.ngZone.run(() => {
      this.onTouchEnd(event as unknown as TouchEvent);
    });
  }
  
  /** 处理拖拽超时 - 当 touchend 丢失时自动完成拖拽 */
  private handleTouchDragTimeout(_event: CustomEvent) {
    this.ngZone.run(() => {
      const dragResult = this.cleanupTouchGestureState();
      this.applyTouchDropResult(dragResult, message => {
        this.logger.error('[TouchDragTimeout] Move failed', { error: message });
      });
    });
  }

  /** 处理鼠标拖拽丢失 - 拖拽源节点被移除导致 dragend 不会送达时，走与 dragend 相同的清理路径 */
  private handleMouseDragLost(_event: Event) {
    this.ngZone.run(() => this.onDragEnd());
  }
  
  /** 紧急清理处理器 */
  private handleEmergencyCleanup(_event: MouseEvent) {
    if (this.dragDropService.isTouchDragging) return;
    
    const isDragging = this.dragDropService.draggingTaskId();
    const hasGhost = !!this.dragDropService['touchState']?.dragGhost;
    
    if (isDragging || hasGhost) {
      this.logger.warn('[TextView] Emergency cleanup triggered');
      const touchEndResult = this.dragDropService.endTouchDrag();
      const mouseExpandedStages = this.dragDropService.endDrag();
      this.ops.collapseAutoExpandedStages(touchEndResult.autoExpandedStages, mouseExpandedStages);
      this.ops.restoreAutoCollapsedSourceStage();
    }
  }
  
  ngOnDestroy() {
    this.unregisterProjectRetirement();
    this.resetTextEditingState();
    
    document.removeEventListener('touchend', this.boundGlobalTouchEnd, { capture: true } as EventListenerOptions);
    document.removeEventListener('touchcancel', this.boundGlobalTouchCancel, { capture: true } as EventListenerOptions);
    this.removeGlobalTouchMoveListener();
    document.removeEventListener('pointerup', this.boundGlobalPointerUp, { capture: true } as EventListenerOptions);
    document.removeEventListener('pointercancel', this.boundGlobalPointerUp, { capture: true } as EventListenerOptions);
    document.removeEventListener('click', this.boundEmergencyCleanup, { capture: true } as EventListenerOptions);
    document.removeEventListener('touchDragTimeout', this.boundTouchDragTimeout);
    document.removeEventListener('mouseDragLost', this.boundMouseDragLost);
    
    this.dragDropService.cleanup();
    this.ops.destroy();
  }

  private resetTextEditingState(): void {
    // Child reset methods read edit signals synchronously; keep those reads out of caller effects.
    untracked(() => {
      this.selectedTaskId.set(null);
      this.deleteConfirmTask.set(null);
      this.deleteKeepChildren.set(false);
      this.unassignedRef?.resetEditState();
    });
  }
  
  // ========== 鼠标拖拽处理 ==========

  onDragStart(data: { event: DragEvent; task: Task }) {
    const { event, task } = data;
    const sourceStage = this.ops.displayStageForTask(task.id, task.stage);
    this.dragDropService.startDrag(task, sourceStage);
    if (event.dataTransfer) {
      writeTaskDragPayload(event.dataTransfer, {
        v: 1,
        type: 'task',
        taskId: task.id,
        projectId: this.projectState.activeProjectId(),
        fromProjectId: this.projectState.activeProjectId(),
        source: 'text',
      });
      event.dataTransfer.effectAllowed = 'move';
    }
    
    const container = this.ops.resolveAutoScrollContainer(sourceStage, event.clientY);
    if (container) {
      this.dragDropService.startAutoScroll(container, event.clientY);
    }
  }
  
  onDragEnd() {
    if (this.dragDropService.isTouchDragging) return;
    // drop 处理在途时由 onStageDrop 的 finally 统一收尾：dragend 在 await 期间抢跑
    // 会把刚投放的目标 stage 排进 rAF 收起队列，与 drop 成功后的 expandStage 竞态
    if (this.stageDropInProgress) return;
    const mouseExpandedStages = this.dragDropService.endDrag();
    this.ops.collapseAutoExpandedStages(mouseExpandedStages);
    this.ops.restoreAutoCollapsedSourceStage();
  }
  
  onTaskDragOver(data: { event: DragEvent; task: Task; stageNumber: number }) {
    const { event, task, stageNumber } = data;
    event.preventDefault();
    event.stopPropagation();
    
    const isCollapsed = !this.stagesRef?.isStageExpanded(stageNumber);
    const result = this.dragDropService.handleStageDragOver(stageNumber, isCollapsed);
    
    if (result.collapse !== undefined) this.stagesRef?.collapseStage(result.collapse);
    if (result.expand !== undefined) this.stagesRef?.expandStage(result.expand);

    this.ops.collapseSourceStageIfNeeded(stageNumber);
    
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const isAbove = event.clientY < rect.top + rect.height / 2;
    
    if (isAbove) {
      this.dragDropService.updateDropTarget(stageNumber, task.id);
    } else {
      const stages = this.projectState.stages();
      const stage = stages.find(s => s.stageNumber === stageNumber);
      const idx = stage?.tasks.findIndex(t => t.id === task.id) ?? -1;
      const nextTask = stage?.tasks[idx + 1];
      this.dragDropService.updateDropTarget(stageNumber, nextTask?.id ?? null);
    }

    this.dragDropService.updateAutoScrollContainer(this.ops.resolveAutoScrollContainer(stageNumber, event.clientY), event.clientY);
  }
  
  onStageDragOver(data: { event: DragEvent; stageNumber: number }) {
    const { event, stageNumber } = data;
    event.preventDefault();
    
    const isCollapsed = !this.stagesRef?.isStageExpanded(stageNumber);
    const result = this.dragDropService.handleStageDragOver(stageNumber, isCollapsed);
    
    if (result.collapse !== undefined) this.stagesRef?.collapseStage(result.collapse);
    if (result.expand !== undefined) this.stagesRef?.expandStage(result.expand);

    this.ops.collapseSourceStageIfNeeded(stageNumber);
    this.dragDropService.updateAutoScrollContainer(this.ops.resolveAutoScrollContainer(stageNumber, event.clientY), event.clientY);
  }
  
  onStageDragLeave(data: { event: DragEvent; stageNumber: number }) {
    const { event, stageNumber } = data;
    const relatedTarget = event.relatedTarget as HTMLElement;
    const currentTarget = event.currentTarget as HTMLElement;
    
    if (!relatedTarget || !currentTarget.contains(relatedTarget)) {
      const collapseStage = this.dragDropService.handleStageDragLeave(stageNumber);
      if (collapseStage !== null) this.stagesRef?.collapseStage(collapseStage);
      this.ops.collapseSourceStageIfNeeded(null);
      this.dragDropService.updateAutoScrollContainer(this.ops.resolveAutoScrollContainer(null, event.clientY), event.clientY);
    }
  }
  
  async onStageDrop(data: { event: DragEvent; stageNumber: number }): Promise<void> {
    const { event, stageNumber } = data;
    event.preventDefault();
    
    if (this.dragDropService.isTouchDragging) return;

    this.stageDropInProgress = true;
    let moveSucceeded = false;
    try {
      const dropTask = this.resolveStageDropTask(event);
      if (dropTask.rejectedByProjectBoundary) {
        this.ops.onAttachmentError('任务来自其他项目，无法移动到当前项目的阶段');
        return;
      }

      if (dropTask.task) {
        moveSucceeded = await this.moveStageDropTask(dropTask.task, stageNumber);
        this.ops.collapseSourceStageIfNeeded(stageNumber);
      }
    } finally {
      this.stageDropInProgress = false;
      const mouseExpandedStages = this.dragDropService.endDrag();
      // 投放成功后目标 stage 必须保持展开：把它从拖拽期间自动展开的收起队列中排除，
      // 否则 rAF 收起会与 expandStage 竞态，把刚投放的任务藏进收起的 stage
      this.ops.collapseAutoExpandedStages(
        moveSucceeded
          ? mouseExpandedStages.filter(stage => stage !== stageNumber)
          : mouseExpandedStages,
      );
      this.ops.restoreAutoCollapsedSourceStage();
    }
  }

  /**
   * 解析 stage drop 的拖拽载荷并执行项目边界守卫：
   * getTask 是跨项目的全局查找，多窗口拖拽或拖拽途中项目切换会让任务
   * 在错误项目的 rank/容量上下文中被移动，来源项目不一致时必须拒绝
   */
  private resolveStageDropTask(event: DragEvent): {
    task: Task | null;
    rejectedByProjectBoundary: boolean;
  } {
    const payload = event.dataTransfer ? readTaskDragPayload(event.dataTransfer) : null;
    const jsonData = event.dataTransfer?.getData('application/json');
    let fallbackTask: Task | null = null;
    if (jsonData) {
      try {
        fallbackTask = JSON.parse(jsonData) as Task;
      } catch {
        fallbackTask = null;
      }
    }

    const payloadProjectId = payload?.fromProjectId ?? payload?.projectId ?? null;
    if (payloadProjectId && payloadProjectId !== this.projectState.activeProjectId()) {
      return { task: null, rejectedByProjectBoundary: true };
    }

    const taskId = payload?.taskId ?? fallbackTask?.id ?? null;
    return {
      task: (taskId ? this.projectState.getTask(taskId) : null) ?? null,
      rejectedByProjectBoundary: false,
    };
  }

  private async moveStageDropTask(task: Task, stageNumber: number): Promise<boolean> {
    const dropInfo = this.dragDropService.dropTargetInfo();
    const beforeTaskId = dropInfo?.beforeTaskId ?? null;
    const destination = this.ops.resolveCanonicalStageDrop(stageNumber, beforeTaskId, task.id);
    const result = await this.taskOpsAdapter.moveTaskToStage(task.id, destination.stage, beforeTaskId, destination.parentId);

    if (isFailure(result)) {
      this.ops.onAttachmentError(`无法将任务移动到阶段 ${stageNumber}：${getErrorMessage(result.error)}`);
      return false;
    }

    this.stagesRef?.expandStage(stageNumber);
    return true;
  }
  
  // ========== 触摸拖拽处理 ==========
  
  onTouchStart(data: TaskTouchStartPayload) {
    const { event, task } = data;
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    this.dragDropService.startTouchDrag(task, touch, () => {}, { gestureMode: data.gestureMode, sourceStage: this.ops.displayStageForTask(task.id, task.stage) });
    this.addGlobalTouchMoveListener();
  }
  
  onTaskTouchStart(data: TaskTouchStartPayload) {
    const { event, task } = data;
    if (event.touches.length !== 1) return;
    if (!task || (this.selectedTaskId() === task.id && data.gestureMode !== 'handle')) return;
    const touch = event.touches[0];
    this.dragDropService.startTouchDrag(task, touch, () => {}, { gestureMode: data.gestureMode, sourceStage: this.ops.displayStageForTask(task.id, task.stage) });
    this.addGlobalTouchMoveListener();
  }
  
  onTouchMove(event: TouchEvent) {
    if (event.touches.length !== 1) return;
    
    const touch = event.touches[0];
    const isDragging = this.dragDropService.handleTouchMove(touch);
    const isActiveDragging = isDragging || this.dragDropService.isTouchDragging;
    
    if (!isActiveDragging) {
      if (!this.dragDropService.touchDragTask) {
        this.removeGlobalTouchMoveListener();
      }
      return;
    }
    
    if (event.cancelable) event.preventDefault();
    const draggingTaskId = this.dragDropService.draggingTaskId();
    const currentHoverStage = this.dragDropService.dragOverStage();
    const elements = document.elementsFromPoint(touch.clientX, touch.clientY);
    const activeScrollStage = this.handleTouchMoveTargets(
      elements,
      touch,
      draggingTaskId,
      currentHoverStage,
    );
    const container = this.ops.resolveAutoScrollContainer(activeScrollStage, touch.clientY);
    if (container) {
      this.dragDropService.performTouchAutoScroll(container, touch.clientY);
    }
  }

  private handleTouchMoveTargets(
    elements: Element[],
    touch: Touch,
    draggingTaskId: string | null,
    currentHoverStage: number | null,
  ): number | null {
    const activeScrollStage = this.handleTouchMoveOverStage(
      elements,
      touch,
      draggingTaskId,
      currentHoverStage,
    );

    if (activeScrollStage !== null) {
      return activeScrollStage;
    }

    this.handleTouchMoveOutsideStage(elements, draggingTaskId);
    return null;
  }

  private handleTouchMoveOverStage(
    elements: Element[],
    touch: Touch,
    draggingTaskId: string | null,
    currentHoverStage: number | null,
  ): number | null {
    for (const el of elements) {
      const stageNum = this.getStageNumberFromElement(el);
      if (stageNum === null) continue;

      this.handleTouchStageSwitch(stageNum, currentHoverStage);
      this.ops.collapseSourceStageIfNeeded(stageNum);
      this.updateTouchTaskTarget(stageNum, el, touch, draggingTaskId);
      this.dragDropService.updateGhostVisualFeedback(true);
      this.dragDropService.clearUnassignedTarget();
      return stageNum;
    }

    return null;
  }

  private getStageNumberFromElement(el: Element): number | null {
    const stageEl = el.closest('[data-stage-number]');
    if (!stageEl) return null;

    const stageNum = parseInt(stageEl.getAttribute('data-stage-number') || '0', 10);
    return stageNum > 0 ? stageNum : null;
  }

  private handleTouchStageSwitch(stageNum: number, currentHoverStage: number | null): void {
    if (currentHoverStage === stageNum) return;

    const wasCollapsed = this.stagesRef ? !this.stagesRef.isStageExpanded(stageNum) : false;
    this.dragDropService.beginDOMUpdate();
    const collapseStage = this.dragDropService.switchToStage(stageNum, { autoExpanded: wasCollapsed });

    if (collapseStage !== null) this.stagesRef?.collapseStage(collapseStage);

    if (wasCollapsed) {
      requestAnimationFrame(() => {
        this.stagesRef?.expandStage(stageNum);
        setTimeout(() => this.dragDropService.endDOMUpdate(), 50);
      });
      return;
    }

    this.dragDropService.endDOMUpdate();
  }

  private updateTouchTaskTarget(
    stageNum: number,
    el: Element,
    touch: Touch,
    draggingTaskId: string | null,
  ): void {
    const taskEl = el.closest('[data-task-id]');
    if (!taskEl) {
      this.dragDropService.updateTouchTarget(stageNum, null);
      return;
    }

    const taskId = taskEl.getAttribute('data-task-id');
    if (!taskId) return;

    if (taskId === draggingTaskId) {
      this.dragDropService.updateTouchTarget(stageNum, null);
      return;
    }

    this.updateTouchTargetAroundTask(stageNum, taskEl, touch, taskId);
  }

  private updateTouchTargetAroundTask(
    stageNum: number,
    taskEl: Element,
    touch: Touch,
    taskId: string,
  ): void {
    const rect = taskEl.getBoundingClientRect();
    const isAbove = touch.clientY < rect.top + rect.height / 2;

    if (isAbove) {
      this.dragDropService.updateTouchTarget(stageNum, taskId);
      return;
    }

    this.dragDropService.updateTouchTarget(stageNum, this.findNextTaskId(stageNum, taskId));
  }

  private findNextTaskId(stageNum: number, taskId: string): string | null {
    const stages = this.projectState.stages();
    const stage = stages.find(s => s.stageNumber === stageNum);
    const idx = stage?.tasks.findIndex(t => t.id === taskId) ?? -1;
    return stage?.tasks[idx + 1]?.id ?? null;
  }

  private handleTouchMoveOutsideStage(elements: Element[], draggingTaskId: string | null): void {
    if (this.tryUpdateUnassignedTarget(elements, draggingTaskId)) return;

    this.clearTouchTargetsOutsideStage();
  }

  private tryUpdateUnassignedTarget(elements: Element[], draggingTaskId: string | null): boolean {
    for (const el of elements) {
      const unassignedEl = el.closest('[data-unassigned-task]');
      if (!unassignedEl) continue;

      const targetTaskId = unassignedEl.getAttribute('data-unassigned-task');
      if (targetTaskId && targetTaskId !== draggingTaskId) {
        this.dragDropService.updateUnassignedTarget(targetTaskId);
        this.dragDropService.updateGhostVisualFeedback(true);
        return true;
      }
    }

    return false;
  }

  private clearTouchTargetsOutsideStage(): void {
    this.dragDropService.clearUnassignedTarget();
    this.dragDropService.updateGhostVisualFeedback(false);
    this.dragDropService.beginDOMUpdate();
    const collapseStage = this.dragDropService.updateTouchTarget(null, null);

    if (collapseStage !== null) {
      requestAnimationFrame(() => {
        this.stagesRef?.collapseStage(collapseStage);
        setTimeout(() => this.dragDropService.endDOMUpdate(), 50);
      });
      this.ops.collapseSourceStageIfNeeded(null);
      return;
    }

    this.dragDropService.endDOMUpdate();
    this.ops.collapseSourceStageIfNeeded(null);
  }
  
  private cleanupTouchGestureState() {
    const touchEndResult = this.dragDropService.endTouchDrag();
    const mouseExpandedStages = this.dragDropService.endDrag();
    this.removeGlobalTouchMoveListener();
    const { autoExpandedStages } = touchEndResult;
    this.ops.collapseAutoExpandedStages(autoExpandedStages, mouseExpandedStages);
    this.ops.restoreAutoCollapsedSourceStage();
    return touchEndResult;
  }

  private async applyTouchDropResult(
    dragResult: ReturnType<TextViewDragDropService['endTouchDrag']>,
    onFailure: (message: string) => void,
  ): Promise<void> {
    const { task, targetStage, targetBeforeId, targetUnassignedId, wasDragging } = dragResult;

    if (!task || !wasDragging) {
      return;
    }

    if (targetUnassignedId !== null && targetUnassignedId !== undefined && task.stage === null) {
      const result = await this.taskOpsAdapter.moveTaskToStage(task.id, null, undefined, targetUnassignedId);
      if (isFailure(result)) {
        onFailure(`重新挂载失败：${getErrorMessage(result.error)}`);
      }
      return;
    }

    if (targetStage !== null) {
      const destination = this.ops.resolveCanonicalStageDrop(targetStage, targetBeforeId ?? null, task.id);
      const result = await this.taskOpsAdapter.moveTaskToStage(task.id, destination.stage, targetBeforeId, destination.parentId);
      if (isFailure(result)) {
        onFailure(`无法将任务移动到阶段 ${targetStage}：${getErrorMessage(result.error)}`);
      }
    }
  }

  async onTouchEnd(_event: TouchEvent): Promise<void> {
    const dragResult = this.cleanupTouchGestureState();
    await this.applyTouchDropResult(dragResult, message => this.ops.onAttachmentError(message));
  }

  onTouchCancel(_event: TouchEvent) {
    this.cleanupTouchGestureState();
  }
  
  // ========== 全局触摸处理 ==========
  
  onGlobalTouchMove(event: TouchEvent) {
    if (!this.dragDropService.draggingTaskId() && !this.dragDropService.touchDragTask) return;
    this.onTouchMove(event);
  }
  
  onGlobalTouchEnd(event: TouchEvent) {
    if (!this.dragDropService.draggingTaskId() && !this.dragDropService.touchDragTask) return;
    this.onTouchEnd(event);
  }
  
  onGlobalTouchCancel(event: TouchEvent) {
    if (!this.dragDropService.draggingTaskId() && !this.dragDropService.touchDragTask) return;
    this.onTouchCancel(event);
  }
  
  /** document 级别的全局 touchend 处理器 */
  private handleGlobalTouchEnd(event: TouchEvent) {
    if (!this.dragDropService.touchDragTask) return;
    this.ngZone.run(() => this.onTouchEnd(event));
  }
  
  /** document 级别的全局 touchcancel 处理器 */
  private handleGlobalTouchCancel(event: TouchEvent) {
    if (this.dragDropService.isDOMUpdating) return;
    if (!this.dragDropService.draggingTaskId() && !this.dragDropService.touchDragTask) return;
    this.ngZone.run(() => this.onTouchCancel(event));
  }

  private addGlobalTouchMoveListener(): void {
    if (this.isGlobalTouchMoveListening) return;
    document.addEventListener('touchmove', this.boundGlobalTouchMove, { capture: true, passive: false });
    this.isGlobalTouchMoveListening = true;
  }

  private removeGlobalTouchMoveListener(): void {
    if (!this.isGlobalTouchMoveListening) return;
    document.removeEventListener('touchmove', this.boundGlobalTouchMove, { capture: true } as EventListenerOptions);
    this.isGlobalTouchMoveListening = false;
  }

  /** document 级别 touchmove 只在拖拽准备/拖拽期间存在，普通滚动保持原生被动路径 */
  private handleGlobalTouchMove(event: TouchEvent): void {
    if (!this.dragDropService.draggingTaskId() && !this.dragDropService.touchDragTask) {
      this.removeGlobalTouchMoveListener();
      return;
    }

    this.ngZone.run(() => this.onTouchMove(event));
  }
}
