import { ChangeDetectionStrategy, Component, AfterViewInit, inject, Input, signal, ViewChild } from '@angular/core';
import { DEMO_TASK_PREVIEW_PROVIDERS, DemoTaskPreviewMemory } from './demo-task-preview.providers';
import { FlowToolbarComponent } from '../features/flow/components/flow-toolbar.component';
import { FlowDeleteConfirmComponent } from '../features/flow/components/flow-delete-confirm.component';
import { FlowTaskDetailComponent } from '../features/flow/components/flow-task-detail.component';
import { UiStateService } from '../../services/ui-state.service';
import { ProjectStateService } from '../../services/project-state.service';
import { UserSessionService } from '../../services/user-session.service';
import { FlowTaskOperationsService } from '../features/flow/services/flow-task-operations.service';
import type { TaskAttentionDraftItem, Task } from '../../models';
import { TaskOperationAdapterService } from '../../services/task-operation-adapter.service';
import { SimpleReminderService } from '../../services/simple-reminder.service';
@Component({
  selector: 'app-demo-flow-detail-preview', standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush, imports: [FlowTaskDetailComponent, FlowToolbarComponent, FlowDeleteConfirmComponent],
  providers: [
    ...DEMO_TASK_PREVIEW_PROVIDERS,
    { provide: UiStateService, useFactory: () => ({ isMobile: signal(false), isFlowDetailOpen: signal(true), activeView: signal('flow'), markEditing: () => {} }) },
    { provide: ProjectStateService, useFactory: () => {
      const memory = inject(DemoTaskPreviewMemory);
      return { activeProjectId: () => memory.projectId, activeProject: () => ({id:memory.projectId,name:'虚拟流程项目',tasks:[memory.task()],connections:[]}), tasks: () => [memory.task(), ...memory.additionalTasks()],
        getTask: (id: string) => memory.getTask(id), compressDisplayId: (id: string) => id,
        getTaskConnections: () => ({ incoming: [], outgoing: [] }) };
    } },
    { provide: UserSessionService, useFactory: () => { const memory = inject(DemoTaskPreviewMemory); return {currentUserId: () => memory.userId}; } },
    { provide: FlowTaskOperationsService, useFactory: () => {
      const memory = inject(DemoTaskPreviewMemory);
      return { parkTask: async (task: { id: string }) => { memory.park(task.id); return true; },
        addQuickTodo: (id: string, text: string) => memory.patch(id, {content: `${memory.task().content}\n- [ ] ${text}`}) };
    } },
    { provide: SimpleReminderService, useValue: { setReminder: async () => true, cancelReminder: async () => true } },
  ],
  template: `<section class="detail" [style.max-width.px]="mobile() ? 390 : null" data-testid="demo-flow-detail"><app-flow-toolbar #toolbar (toggleSidebar)="memory.message.set('打开项目列表')" (goBackToText)="memory.message.set('返回文本视图')" />
    <app-flow-task-detail [mobileNavigation]="toolbar.mobileNavigation" [autoHeightEnabled]="autoHeightEnabled()" (isResizingChange)="$event && autoHeightEnabled.set(false)" [drawerHeight]="drawerHeight()" (drawerHeightChange)="drawerHeight.set($event)" [task]="memory.task().deletedAt ? null : memory.task()" [position]="position()"
    (positionChange)="position.set($event)" (titleChange)="memory.patch($event.taskId, { title: $event.title })"
    (contentChange)="memory.patch($event.taskId, { content: $event.content })"
    (attentionChange)="saveAttention($event.taskId, $event.items)" (toggleStatus)="toggleStatus($event)"
    (parkTask)="memory.park($event.id)" (addSibling)="memory.addRelative($event, false)" (addChild)="memory.addRelative($event, true)"
    (archiveTask)="memory.patch($event.id, { status: 'archived' })"
    (deleteTask)="requestDelete($event)" />
    <app-flow-delete-confirm [task]="deleteTask()" [isMobile]="mobile()" [hasChildren]="false" (cancel)="deleteTask.set(null)" (confirm)="confirmDelete()" />
    @if (showContentControls()) {
      <div class="absolute bottom-14 right-2 z-40 flex gap-2" aria-label="预览内容长度">
        <button type="button" data-testid="preview-short-content" (click)="setContentLength(false)">短内容</button>
        <button type="button" data-testid="preview-long-content" (click)="setContentLength(true)">长内容</button>
      </div>
    }
    <p role="status">{{ memory.message() }}</p></section>`,
  styles: [`:host{display:block;min-width:0}.detail{position:relative;transform:translateZ(0);min-height:660px}p{font-size:12px}`],
})
export class DemoFlowDetailPreviewComponent implements AfterViewInit {
  readonly memory = inject(DemoTaskPreviewMemory);
  readonly showContentControls = signal(false);
  readonly autoHeightEnabled = signal(true);
  readonly drawerHeight = signal(35);
  readonly position = signal({x:16,y:16});
  readonly deletedDate = '2026-12-06T08:00:00.000Z';
  readonly deleteTask = signal<Task | null>(null);
  readonly mobile = signal(false);
  private readonly adapter = inject(TaskOperationAdapterService);
  private readonly uiState = inject(UiStateService);
  @ViewChild(FlowTaskDetailComponent) private detail?: FlowTaskDetailComponent;
  private readonly editMode = signal(false);
  private readonly moreActionsExpanded = signal(false);
  ngAfterViewInit(): void { this.applyPreviewMode(); }
  private applyPreviewMode(): void {
    queueMicrotask(() => {
      this.detail?.isEditMode.set(this.editMode());
      this.detail?.showMobileMoreActions.set(this.moreActionsExpanded());
    });
  }
  @Input() set state(value: string) {
    this.deleteTask.set(null);
    this.moreActionsExpanded.set(['detail-actions-more-mobile', 'detail-delete-mobile', 'detail-edit-mobile', 'detail-parked-mobile'].includes(value));
    this.autoHeightEnabled.set(value !== 'detail-drag-released-mobile');
    this.drawerHeight.set(value === 'detail-drag-released-mobile' ? 16 : 35);
    this.mobile.set(value.endsWith('mobile'));
    this.memory.reset(value === 'completed' || value === 'detail-completed' ? 'completed'
      : value.startsWith('detail-parked') ? 'parking-parked'
      : value === 'detail-save-result' ? 'parking-planning-result'
      : value === 'detail-attention-result' ? 'attention-result' : 'sidecar');
    if (value.startsWith('detail-archive-')) {
      const child = this.memory.task();
      const parent = { ...child, id: crypto.randomUUID(), parentId: null, stage: 1, displayId: '1', status: value.includes('after') ? 'archived' as const : 'active' as const };
      this.memory.task.set({ ...child, parentId: parent.id, stage: 2, displayId: '1,a' });
      this.memory.additionalTasks.set([parent]);
    }
    if (value.includes('content-short') || value.startsWith('detail-actions-')) this.memory.patch(this.memory.task().id, {
      title: '阶段 1：环境搭建', content: '初始化项目环境。', attentionMeta: undefined,
    });
    if (value.includes('content-long')) this.memory.patch(this.memory.task().id, {
      title: '阶段 1：环境搭建', content: Array.from({length: 30}, (_, i) => `- [ ] 实现步骤 ${i + 1}`).join('\n'),
    });
    this.showContentControls.set(value.includes('content-'));
    if (value.includes('content-')) this.memory.message.set('');
    if (value.startsWith('detail-actions-') || value.startsWith('detail-drag-')) this.memory.patch(this.memory.task().id, {
      title: '核心逻辑实现', content: '交付核心业务逻辑。\n- [ ] 编写单元测试', attentionMeta: undefined,
      expected_minutes: undefined, wait_minutes: undefined, cognitive_load: value.startsWith('detail-actions-') ? 'low' : undefined,
    });
    this.uiState.isMobile.set(value.endsWith('mobile'));
    this.uiState.isFlowDetailOpen.set(!value.includes('navigation-collapsed'));
    this.editMode.set(value.startsWith('detail-edit') || value === 'detail-save-result' || value === 'detail-attention-result');
    if (value === 'detail-delete-confirm-mobile') this.deleteTask.set(this.memory.task());
    if (value === 'detail-deleted-mobile') void this.memory.patch(this.memory.task().id, { deletedAt: this.deletedDate });
    this.applyPreviewMode();
  }
  requestDelete(task: Task): void {
    const current = this.memory.getTask(task.id);
    if (current && !current.deletedAt) this.deleteTask.set(current);
  }
  confirmDelete(): void {
    const task = this.deleteTask();
    if (!task) return;
    void this.memory.patch(task.id, { deletedAt: this.deletedDate });
    this.deleteTask.set(null);
  }
  setContentLength(long: boolean): void {
    this.memory.patch(this.memory.task().id, {
      content: long ? Array.from({length:30}, (_,i) => `- [ ] 实现步骤 ${i + 1}`).join('\n') : '初始化项目环境。',
    });
    this.memory.message.set('');
  }
  saveAttention(taskId: string, items: TaskAttentionDraftItem[]): void { void this.adapter.updateTaskAttentionItems(taskId, items); }
  toggleStatus(task: Task): void { void this.memory.patch(task.id, { status: task.status === 'completed' ? 'active' : 'completed' }); }
}