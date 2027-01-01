import { ChangeDetectionStrategy, Component, AfterViewInit, inject, Input, signal, ViewChild } from '@angular/core';
import { DEMO_TASK_PREVIEW_PROVIDERS, DemoTaskPreviewMemory } from './demo-task-preview.providers';
import { DockPlannerQuickEditPanelComponent } from '../features/parking/components/dock-planner-quick-edit-panel.component';
import { DockPlannerQuickEditService } from '../features/parking/services/dock-planner-quick-edit.service';
import { DockEngineService } from '../../services/dock-engine.service';
import { sanitizePlannerFields } from '../../utils/planner-fields';
import { TextTaskEditorComponent } from '../features/text/components/text-task-editor.component';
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

type EditorView = 'text' | 'flow' | 'dock';

// Keep this adapter inside the fixture. Every editor reads the same in-memory project task.
function createLinkedDock() {
  const memory = inject(DemoTaskPreviewMemory);
  const current = (id: string) => memory.task().id === id && !memory.task().deletedAt;
  function changeTime(id: string, field: 'expectedMinutes' | 'waitMinutes', value: number | null) {
    if (!current(id)) return Promise.resolve(false);
    const task = memory.task();
    const plan = sanitizePlannerFields({
      expectedMinutes: task.expected_minutes, waitMinutes: task.wait_minutes, [field]: value,
    });
    return memory.patch(id, { expected_minutes: plan.expectedMinutes, wait_minutes: plan.waitMinutes });
  }
  return {
    dockedTaskIds: memory.dockedTaskIds,
    focusingEntry: signal(null),
    orderedDockEntries: () => {
      const task = memory.task();
      return task.deletedAt ? [] : [{
        taskId: task.id, title: task.title, detail: task.content, sourceProjectId: memory.projectId,
        sourceKind: 'project-task', isMain: false, lane: 'backup', load: task.cognitive_load ?? 'low',
        expectedMinutes: task.expected_minutes ?? null, waitMinutes: task.wait_minutes ?? null,
      }];
    },
    toggleLoad: (id: string, direction: 'up' | 'down') => current(id)
      ? memory.patch(id, { cognitive_load: direction === 'up' ? 'high' : 'low' }) : Promise.resolve(false),
    setExpectedTime: (id: string, value: number | null) => changeTime(id, 'expectedMinutes', value),
    setWaitTime: (id: string, value: number | null) => changeTime(id, 'waitMinutes', value),
  };
}

@Component({
  selector: 'app-demo-flow-detail-preview', standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush, imports: [DockPlannerQuickEditPanelComponent, TextTaskEditorComponent, FlowTaskDetailComponent, FlowToolbarComponent, FlowDeleteConfirmComponent],
  providers: [
    ...DEMO_TASK_PREVIEW_PROVIDERS,
    DockPlannerQuickEditService,
    { provide: DockEngineService, useFactory: createLinkedDock },
    { provide: UiStateService, useFactory: () => ({ isMobile: signal(false), isFlowDetailOpen: signal(true), activeView: signal('flow'), markEditing: () => {} }) },
    { provide: ProjectStateService, useFactory: () => {
      const memory = inject(DemoTaskPreviewMemory);
      return { activeProjectId: () => memory.projectId,
        captureActiveProjectOwner: () => ({projectId: memory.projectId, generation: 1}),
        isActiveProjectOwnerCurrent: (owner: {projectId: string; generation: number}) => owner.projectId === memory.projectId && owner.generation === 1,
        registerBeforeActiveProjectChange: () => () => {},
        activeProject: () => ({id:memory.projectId,name:'虚拟流程项目',tasks:[memory.task()],connections:[]}), tasks: () => [memory.task(), ...memory.additionalTasks()],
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
  template: `<section class="detail" [style.max-width.px]="mobile() ? 390 : null" data-testid="demo-flow-detail" [class.linked-example]="linked()">
    @if (linked()) {
      <div class="editor-tabs" role="group" aria-label="查看同一任务">
        @for (item of views; track item.id) {
          <button type="button" [attr.data-editor-view]="item.id" [attr.aria-pressed]="view() === item.id"
            (click)="showView(item.id)">{{ item.label }}</button>
        }
      </div>
    }
    @if (view() === 'dock' && !memory.task().deletedAt) {
      <div class="linked-dock">
        <app-dock-planner-quick-edit-panel (closeRequested)="showView('text')" />
      </div>
    } @else if (view() === 'text' && !memory.task().deletedAt) {
      <div class="linked-text">
        <app-text-task-editor [task]="memory.task()" [projectId]="memory.projectId" [userId]="memory.userId"
          (addChild)="memory.addRelative(memory.task(), true)" (addSibling)="memory.addRelative(memory.task(), false)"
          (parkTask)="memory.park(memory.task().id)" (deleteTask)="requestDelete(memory.task())"/>
      </div>
    } @else {
    <app-flow-toolbar #toolbar (toggleSidebar)="memory.message.set('打开项目列表')" (goBackToText)="memory.message.set('返回文本视图')" />
    <app-flow-task-detail [mobileNavigation]="toolbar.mobileNavigation" [autoHeightEnabled]="autoHeightEnabled()" (isResizingChange)="$event && autoHeightEnabled.set(false)" [drawerHeight]="drawerHeight()" (drawerHeightChange)="drawerHeight.set($event)" [task]="memory.task().deletedAt ? null : memory.task()" [position]="position()"
    (positionChange)="position.set($event)" (titleChange)="memory.patch($event.taskId, { title: $event.title })"
    (contentChange)="memory.patch($event.taskId, { content: $event.content })"
    (attentionChange)="saveAttention($event.taskId, $event.items)" (toggleStatus)="toggleStatus($event)"
    (parkTask)="memory.park($event.id)" (addSibling)="memory.addRelative($event, false)" (addChild)="memory.addRelative($event, true)"
    (archiveTask)="memory.patch($event.id, { status: 'archived' })"
    (deleteTask)="requestDelete($event)" />
    }
    <app-flow-delete-confirm [task]="deleteTask()" [isMobile]="mobile()" [hasChildren]="false" (cancel)="deleteTask.set(null)" (confirm)="confirmDelete()" />
    @if (showContentControls()) {
      <div class="absolute bottom-14 right-2 z-40 flex gap-2" aria-label="预览内容长度">
        <button type="button" data-testid="preview-short-content" (click)="setContentLength(false)">短内容</button>
        <button type="button" data-testid="preview-long-content" (click)="setContentLength(true)">长内容</button>
      </div>
    }
    <p role="status">{{ memory.message() }}</p></section>`,
  styles: [`:host{display:block;min-width:0}.detail{position:relative;transform:translateZ(0);min-height:660px}p{font-size:12px}
    .linked-example { background: #f6f5ef; }
    .linked-dock { position: absolute; top: 62px; left: 4px; width: min(465px, calc(100% - 8px)); }
    .editor-tabs { position: absolute; top: 10px; left: 12px; z-index: 45; display: flex; gap: 3px; padding: 3px; background: #eeeae2; border-radius: 11px; }
    .editor-tabs button { font-size: 14px; min-height: 44px; padding-inline: clamp(10px, 2vw, 16px); border-radius: 8px; color: #57534e; }
    .editor-tabs button[aria-pressed=true] { background: #fffefa; color: #296c67; font-weight: 600; }
    .editor-tabs button:focus-visible { outline: 2px solid #296c67; }
    .linked-text { position: absolute; top: 66px; left: 12px; width: min(420px, calc(100% - 24px)); max-height: 580px;
      overflow: auto; padding: 10px 16px 16px; background: #fffefa; border: 1px solid #d6d3d1; border-radius: 12px; scrollbar-width: thin; }
    .linked-example app-flow-toolbar { display: none; }
  `],
})
export class DemoFlowDetailPreviewComponent implements AfterViewInit {
  readonly memory = inject(DemoTaskPreviewMemory);
  readonly linked = signal(false);
  readonly views = [
    { id: 'text', label: '文本' }, { id: 'flow', label: '流程图' }, { id: 'dock', label: '停泊规划' },
  ] as const;
  readonly view = signal<EditorView>('flow');
  private readonly planner = inject(DockPlannerQuickEditService);

  showView(view: EditorView): void {
    if (!this.linked()) return;
    this.view.set(view);
    this.planner.plannerQuickEditTaskId.set(view === 'dock' ? this.memory.task().id : null);
    this.uiState.activeView.set(view === 'text' ? 'text' : 'flow');
    this.uiState.isFlowDetailOpen.set(true);
  }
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
  private setLinkedView(value: string): void {
    this.linked.set(value.startsWith('detail-linked-'));
    this.view.set('flow');
    this.uiState.activeView.set('flow');
    this.planner.closePlannerQuickEdit();
    this.position.set(this.linked() ? { x: 12, y: 66 } : { x: 16, y: 16 });
    if (this.linked()) {
      this.memory.task.update(task => ({ ...task, title: '发布前检查', content: '核对移动端任务卡。\n- [ ] 检查夜间模式',
        expected_minutes: 25, wait_minutes: 10, cognitive_load: 'low' }));
      this.showView(this.views.find(item => value === 'detail-linked-' + item.id)?.id ?? 'text');
    }
  }
  private initialTask(value: string): string {
    if (value.startsWith('detail-linked-')) return 'siyuan';
    if (value === 'completed' || value === 'detail-completed') return 'completed';
    if (value.startsWith('detail-parked')) return 'parking-parked';
    if (value === 'detail-save-result') return 'parking-planning-result';
    return value === 'detail-attention-result' ? 'attention-result' : 'sidecar';
  }

  @Input() set state(value: string) {
    this.deleteTask.set(null);
    this.moreActionsExpanded.set(['detail-actions-more-mobile', 'detail-delete-mobile', 'detail-edit-mobile', 'detail-parked-mobile'].includes(value));
    this.autoHeightEnabled.set(value !== 'detail-drag-released-mobile');
    this.drawerHeight.set(value === 'detail-drag-released-mobile' ? 16 : 35);
    this.mobile.set(value.endsWith('mobile'));
    this.memory.reset(this.initialTask(value));
    this.setLinkedView(value);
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