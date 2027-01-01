import { AfterViewInit, ChangeDetectionStrategy, ChangeDetectorRef, Component, DestroyRef, ElementRef, EventEmitter, Injectable, Input, OnChanges, ViewChild, computed, inject, signal } from '@angular/core';
import { TextViewTaskOpsService } from '../features/text/services/text-view-task-ops.service';
import { TextViewDragDropService } from '../features/text/services/text-view-drag-drop.service';
import { TextViewHeaderComponent } from '../features/text/components/text-view-header.component';
import { TextUnfinishedComponent } from '../features/text/components/text-unfinished.component';
import { TextUnassignedComponent } from '../features/text/components/text-unassigned.component';
import { TextStagesComponent } from '../features/text/components/text-stages.component';
import { TextDeleteDialogComponent } from '../features/text/components/text-delete-dialog.component';
import { DEMO_TASK_PREVIEW_PROVIDERS, DemoTaskPreviewMemory, createDemoTask } from './demo-task-preview.providers';
import { ProjectStateService } from '../../services/project-state.service';
import { TaskOperationAdapterService } from '../../services/task-operation-adapter.service';
import { UiStateService } from '../../services/ui-state.service';
import { ParkingService } from '../../services/parking.service';
import { SimpleReminderService } from '../../services/simple-reminder.service';
import { UserSessionService } from '../../services/user-session.service';
import { SyncCoordinatorService } from '../../services/sync-coordinator.service';
import type { Task, TaskAttentionDraftItem } from '../../models';
import type { StageData } from '../features/text/components/text-view.types';

const LONG_TASK_TITLE = '梳理发布前的中英文检查清单';
const LONG_TASK_CONTENT = [
  '先确认最重要的目标，再把接下来的发布步骤逐项写清楚。',
  '',
  '## Pre-release checklist',
  '- [ ] 确认桌面端标题与正文共享同一块连续书写区域',
  '- [ ] 检查 Windows / macOS 上的中英文混排与 IME composition',
  '- [ ] 验证 Enter、Shift+Enter 和粘贴 Markdown 后的自然换行',
  '- [ ] 对比阅读模式与编辑模式的字重、行高和留白是否一致',
  '',
  '## 信息层级',
  '1. Keep the task title clear and scannable before the first paragraph.',
  '2. 说明当前目标、上下文和预期结果，避免把重要信息藏在末尾。',
  '3. 把需要单独确认的动作写成 todo，让进度可以快速浏览。',
  '4. 为风险、依赖和待确认事项保留简短记录。',
  '',
  '## 跨设备体验',
  '- [ ] 桌面端保持舒适的阅读宽度，同时允许正文自然增高。',
  '- [ ] 手机端减少装饰性边框，把注意力留给正在输入的文字。',
  '- [ ] Tablet 上检查触控目标间距和长按选择文本的行为。',
  '- [ ] 验证窗口缩放时工具栏不会遮挡最后一行。',
  '',
  '## 发布前复核',
  '- [ ] 新建任务、修改正文和再次打开后都能看到一致的内容。',
  '- [ ] 断网时继续编辑，联网后再完成同步。',
  '- [ ] 检查深色主题下的对比度和焦点提示。',
  '- [ ] 确认空内容、超长标题以及连续空格不会破坏布局。',
  '',
  '## Notes',
  '这是一段用于验证自动增高和滚动边界的示例内容。',
  'The editor should feel like one continuous writing surface: the caret stays visible, the text wraps naturally, and secondary task options remain out of the way until needed.',
  '完成后退出编辑模式，再检查阅读视图是否保持同样的节奏和清晰度。',
].join('\n');

@Injectable()
class TextLayoutPreviewMemory {
  readonly source = inject(DemoTaskPreviewMemory);
  readonly stageFilter = signal<'all' | number>('all');
  readonly rootFilter = signal('all');
  readonly scopeFilter = signal('all');
  readonly unassignedOpen = signal(true);
  readonly unfinishedOpen = signal(true);
  readonly allTasks = computed(() => [this.source.task(), ...this.source.additionalTasks()]);
  readonly roots = computed(() => this.allTasks().filter(task => task.stage === 1));
  readonly stages = computed<StageData[]>(() => {
    const root = this.roots().find(task => task.id === this.scopeFilter());
    const tasks = this.allTasks().filter(task => !root || task.id === root.id || task.displayId.startsWith(`${root.displayId},`));
    return [1, 2, 3, 4].map(stageNumber => ({ stageNumber, tasks: tasks.filter(task => task.stage === stageNumber) }));
  });
  readonly unfinished = computed(() => this.allTasks().flatMap(task => task.content.split('\n').flatMap((text, index) =>
    text.startsWith('- [ ] ') ? [{ taskId: task.id, taskDisplayId: task.displayId, todoIndex: index, text: text.slice(6) }] : [])));

  constructor() {
    const titles = ['整理本周的工作重点', '确认参与人员与时间', '梳理页面内容和层级', '统一按钮与操作反馈', '检查手机上的编辑体验', '核对平板横竖屏布局', '完成最后一轮走查', '整理上线前的检查清单'];
    const descriptions = ['先明确最重要的目标，让后面的安排更轻松。\n\n- [ ] 确认本周优先级\n- [ ] 补充需要协作的事项', '把需要沟通的事情记在这里。', '先把信息分组，再决定它们的位置。', '让相同的操作始终出现在熟悉的位置。', '窄屏下也能顺畅阅读和输入。', '让内容随可用空间自然重排。', '从实际使用出发，检查容易忽略的细节。', '记录结论，下一次不必重新寻找。'];
    const tasks = titles.map((title, index) => ({ ...createDemoTask('active'), title, content: descriptions[index],
      stage: Math.floor(index / 2) + 1, displayId: index < 2 ? String(index + 1) : `${index % 2 + 1},${['a', 'b', 'c'][Math.floor(index / 2) - 1]}`,
      order: index + 1, rank: index + 1, expected_minutes: null, wait_minutes: null, cognitive_load: null }));
    const pending = { ...createDemoTask('active'), title: '收集下次讨论的想法', content: '先记下来，稍后再安排到合适的阶段。', stage: null, displayId: '?', order: 9, rank: 9 };
    this.source.task.set(tasks[0]);
    this.source.additionalTasks.set([...tasks.slice(1), pending]);
  }

  completeTodo(id: string, index: number): void {
    const task = this.source.getTask(id);
    if (!task) return;
    const lines = task.content.split('\n');
    lines[index] = lines[index].replace('- [ ]', '- [x]');
    void this.source.patch(id, { content: lines.join('\n') });
  }
}

@Component({
  selector: 'app-demo-text-layout-preview', standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TextViewHeaderComponent, TextUnfinishedComponent, TextUnassignedComponent, TextStagesComponent, TextDeleteDialogComponent],
  providers: [
    ...DEMO_TASK_PREVIEW_PROVIDERS, TextLayoutPreviewMemory, TextViewTaskOpsService,
    { provide: TextViewDragDropService, useValue: {} },
    { provide: UiStateService, useFactory: () => {
      const memory = inject(TextLayoutPreviewMemory);
      return { markEditing: () => {}, isTextSidebarVisible: () => true,
        hasTextUnassignedOpenPreference: () => true, hasTextUnfinishedOpenPreference: () => true,
        isTextUnassignedOpen: memory.unassignedOpen, isTextUnfinishedOpen: memory.unfinishedOpen,
        toggleTextUnassignedOpen: () => memory.unassignedOpen.update(value => !value),
        toggleTextUnfinishedOpen: () => memory.unfinishedOpen.update(value => !value),
        stageFilter: memory.stageFilter, stageViewRootFilter: memory.rootFilter,
        setStageFilter: (value: 'all' | number) => memory.stageFilter.set(value) };
    } },
    { provide: ProjectStateService, useFactory: () => {
      const memory = inject(TextLayoutPreviewMemory);
      return { activeProjectId: () => memory.source.projectId, captureActiveProjectOwner: () => ({ projectId: memory.source.projectId, generation: 1 }),
        isActiveProjectOwnerCurrent: () => true, registerBeforeActiveProjectChange: () => () => {},
        stages: memory.stages, allStage1Tasks: memory.roots, rootTasks: memory.roots,
        unassignedTasks: computed(() => memory.allTasks().filter(task => task.stage === null)),
        unfinishedItems: memory.unfinished, getTask: (id: string) => memory.source.getTask(id),
        getTaskConnections: () => ({ incoming: [], outgoing: [] }), compressDisplayId: (id: string) => id };
    } },
    { provide: TaskOperationAdapterService, useFactory: () => {
      const memory = inject(TextLayoutPreviewMemory); const source = memory.source;
      return {
        addTaskForUiOwner: async () => {
          const order = source.additionalTasks().length + 2;
          const task = { ...createDemoTask('active'), title: '新任务', content: '', stage: null, displayId: '?', order, rank: order };
          source.additionalTasks.update(tasks => [...tasks, task]);
          return { ok: true, value: task.id };
        },
        updateTaskStatus: (id: string, status: Task['status']) => source.setStatus(id, status),
        updateTaskTitle: (id: string, title: string) => source.patch(id, { title }),
        updateTaskContent: (id: string, content: string) => source.patch(id, { content }),
        updateTaskDraft: (id: string, fields: Partial<Task>) => source.patch(id, fields),
        updateTaskExpectedMinutes: (id: string, expected_minutes: number | null) => source.patch(id, { expected_minutes }),
        updateTaskWaitMinutes: (id: string, wait_minutes: number | null) => source.patch(id, { wait_minutes }),
        updateTaskCognitiveLoad: (id: string, cognitive_load: 'high' | 'low' | null) => source.patch(id, { cognitive_load }),
        updateTaskAttentionItems: (id: string, rows: TaskAttentionDraftItem[]) => source.patch(id, { attentionMeta: { items: rows.map(row => ({ id: row.id ?? crypto.randomUUID(), text: row.text, level: row.level ?? 'info', done: row.done ?? false, createdAt: row.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString() })) } }),
        addTodoItem: (id: string, text: string) => source.patch(id, { content: `${source.getTask(id)?.content ?? ''}\n- [ ] ${text}` }),
        deleteTask: async (id: string) => { source.remove(id); return true; },
        moveTaskToStage: (id: string, stage: number | null) => source.patch(id, { stage }),
        core: { completeUnfinishedItem: (id: string, index: number) => memory.completeTodo(id, index) } };
    } },
    { provide: ParkingService, useFactory: () => { const source = inject(DemoTaskPreviewMemory); return { parkTask: async (id: string) => { source.park(id); return true; } }; } },
    { provide: SimpleReminderService, useValue: { setReminder: async () => true, cancelReminder: async () => true } },
    { provide: UserSessionService, useValue: { isHintOnlyStartupPlaceholderVisible: () => false } },
    { provide: SyncCoordinatorService, useValue: { isLoadingRemote: () => false } },
  ],
  template: `
    <section class="text-layout-preview" [class.is-mobile]="isMobile" [class.is-tablet]="state === 'tablet'"
      [class.dark]="isDark" [attr.data-color-mode]="isDark ? 'dark' : null" aria-label="完整文本区域预览">
      <app-text-view-header [isMobile]="isMobile" [roots]="memory.roots()" [isOpen]="scopeOpen()"
        [selected]="memory.scopeFilter()" [label]="scopeLabel()" (openChange)="scopeOpen.set($event)" (scopeChange)="memory.scopeFilter.set($event)" />
      <div class="text-layout-content" (click)="onBlankClick($event)">
        <app-text-unfinished [isMobile]="isMobile" (jumpToTask)="selectedTaskId.set($event)" />
        <app-text-unassigned [isMobile]="isMobile" (createUnassigned)="ops.onCreateUnassigned()" (taskClick)="memory.source.message.set('已选择待分配任务：' + $event.title)" />
        <app-text-stages [isMobile]="isMobile" [userId]="memory.source.userId" [projectId]="memory.source.projectId"
          [selectedTaskId]="selectedTaskId()" (taskSelect)="selectTask($event)"
          (addSibling)="memory.source.addRelative($event, false)" (addChild)="memory.source.addRelative($event, true)"
          (parkTask)="memory.source.park($event.id)" (deleteTask)="pendingDelete.set($event)"
          (addNewStage)="memory.source.message.set('示例展示四个阶段；实际工作区支持继续新增。')" />
      </div>
      @if (memory.source.message()) { <p class="preview-status" role="status">{{ memory.source.message() }}</p> }
      @if (pendingDelete(); as task) { <app-text-delete-dialog [task]="task" [hasChildren]="true" [keepChildren]="true" [pending]="deletePending()" (cancel)="pendingDelete.set(null)" (confirm)="removeTask(task.id)" /> }
    </section>
  `,
  styles: [`
    :host { display: block; min-width: 0; }
    .text-layout-preview { container: text-pane / inline-size; --text-pane-gutter: 16px; display: flex; flex-direction: column; width: min(100%, 1000px); height: 900px; min-height: 640px; margin-inline: auto; background: var(--theme-bg, #f9f8f6); border: 1px solid var(--theme-border, #e7e5e4); border-radius: 12px; overflow: hidden; color: var(--theme-text, #57534e); }
    .text-layout-preview.is-mobile { width: min(100%, 390px); height: 844px; }
    .text-layout-preview.is-tablet { width: min(100%, 820px); height: 1024px; }
    .text-layout-content { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow-y: auto; overflow-x: hidden; }
    .preview-status { padding: 8px 16px; font-size: 12px; }
    @container text-pane (min-width: 600px) { .text-layout-content, app-text-view-header { --text-pane-gutter: 24px; } }
  `],
})
export class DemoTextLayoutPreviewComponent implements OnChanges, AfterViewInit {
  @Input() state = 'default';
  @ViewChild(TextStagesComponent) private stages?: TextStagesComponent;
  @ViewChild(TextUnassignedComponent) private unassigned?: TextUnassignedComponent;
  readonly ops = inject(TextViewTaskOpsService);
  private readonly destroyRef = inject(DestroyRef);
  readonly memory = inject(TextLayoutPreviewMemory);
  readonly selectedTaskId = signal<string | null>(null);
  readonly pendingDelete = signal<Task | null>(null);
  readonly deletePending = signal(false);
  readonly scopeOpen = signal(false);
  readonly scopeLabel = computed(() => this.memory.roots().find(task => task.id === this.memory.scopeFilter())?.title ?? '全部任务');
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly changeDetector = inject(ChangeDetectorRef);
  get isDark(): boolean { return this.state.endsWith('-dark'); }
  get isMobile(): boolean { return this.state.startsWith('mobile') || this.state === 'more-open'; }
  get stageExample(): boolean { return this.state.startsWith('mobile-task-') || this.state.startsWith('desktop-task-'); }
  get editing(): boolean {
    return ['editing', 'mobile-editing', 'mobile-editing-dark', 'more-open', 'long-editing'].includes(this.state)
      || (this.stageExample && !this.state.includes('-list') && !this.state.includes('-reading'));
  }
  ngOnChanges(): void {
    const showLists = !this.stageExample && !['mobile-collapsed', 'mobile-stage-open'].includes(this.state);
    this.memory.unassignedOpen.set(showLists);
    this.memory.unfinishedOpen.set(showLists);
    if (this.stageExample) {
      const first = this.memory.source.task();
      const completed = this.state.includes('-completed');
      this.memory.source.task.set({
        ...first, title: '阶段 1: 环境搭建',
        content: '初始化项目环境。\n- [ ] 初始化 git 仓库\n- [ ] 安装 Node.js 依赖',
        status: completed ? 'completed' : 'active',
        completedAt: completed ? first.createdDate : null,
        ...(this.state.includes('-options') || this.state.includes('-planned') ? { expected_minutes: 25, wait_minutes: 10, cognitive_load: 'low' as const } : {}),
      });
      if (this.state.includes('-reference')) {
        this.memory.source.links.set([{
          id: crypto.randomUUID(), taskId: first.id, sourceType: 'siyuan-block', targetId: '20261127080000-demo001',
          uri: 'siyuan://blocks/20261127080000-demo001', label: '环境搭建笔记', hpath: '/演示笔记/环境搭建笔记',
          role: 'reference', sortOrder: 0, createdAt: first.createdDate, updatedAt: first.createdDate,
        }]);
      }
      this.memory.source.additionalTasks.update(tasks => tasks.map((task, index) => index === 0
        ? { ...task, title: '配置开发工具', content: '检查本地构建与测试命令。' }
        : task));
    }
    this.memory.stageFilter.set(this.state === 'filter-selected' ? 2 : 'all');
    if (this.state === 'long-editing') {
      const task = this.memory.source.task();
      void this.memory.source.patch(task.id, { title: LONG_TASK_TITLE, content: LONG_TASK_CONTENT });
    }
    this.selectedTaskId.set(this.editing || this.state.includes('reading') ? this.memory.source.task().id : null);
    this.pendingDelete.set(this.state === 'delete-pending' ? this.memory.source.task() : null);
    this.deletePending.set(this.state === 'delete-pending');
  }
  ngAfterViewInit(): void {
    this.ops.init({
      selectedTaskId: this.selectedTaskId,
      deleteConfirmTask: this.pendingDelete,
      deleteKeepChildren: signal(false),
      focusFlowNode: new EventEmitter<string>(),
      isMobile: signal(this.isMobile),
      getStagesRef: () => this.stages,
      getUnassignedRef: () => this.unassigned,
    });
    this.destroyRef.onDestroy(() => this.ops.destroy());
    queueMicrotask(() => {
      if (this.state === 'mobile-unassigned-ready') {
        const draft = this.memory.allTasks().find(task => task.stage === null);
        if (draft) void this.unassigned?.setEditingTask(draft.id, true);
      }
      this.stages?.collapsedStages.set(new Set(this.state === 'mobile-collapsed' ? [1, 2, 3, 4] : this.state === 'mobile-stage-open' ? [2, 3, 4] : []));
      this.changeDetector.detectChanges();
      if (!this.editing) return;
      // Only prepares presentation state; no task or persistence action is invoked.
      this.element.nativeElement.querySelector<HTMLButtonElement>('[data-testid="task-title-preview"]')?.click();
      this.changeDetector.detectChanges();
      if (this.state.includes('-link-input')) {
        this.element.nativeElement.querySelector<HTMLButtonElement>('[data-testid="task-link-add"]')?.click();
        this.changeDetector.detectChanges();
      }
      if (this.state === 'more-open') {
        this.element.nativeElement.querySelector<HTMLButtonElement>('[data-testid="task-more-actions-trigger"]')?.click();
        this.changeDetector.detectChanges();
      }
    });
  }
  onBlankClick(event: MouseEvent): void {
    if (!(event.target instanceof Element) ||
        event.target.closest('[data-task-id], [data-unassigned-task], button, input, textarea, a, select, summary, [role="button"]')) return;
    if (this.element.nativeElement.querySelector('[data-task-editing]') || !window.getSelection()?.isCollapsed) return;
    this.selectedTaskId.set(null);
  }

  selectTask(task: Task): void { if (!task?.id) return; this.selectedTaskId.set(this.selectedTaskId() === task.id ? null : task.id); }
  removeTask(id: string): void {
    if (id === this.memory.source.task().id) {
      const [replacement, ...remaining] = this.memory.source.additionalTasks();
      if (replacement) { this.memory.source.task.set(replacement); this.memory.source.additionalTasks.set(remaining); }
    } else this.memory.source.remove(id);
    this.pendingDelete.set(null);
    this.deletePending.set(false);
    this.selectedTaskId.set(null);
  }
}
