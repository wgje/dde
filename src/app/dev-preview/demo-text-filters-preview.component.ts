import {
  AfterViewInit, ChangeDetectionStrategy, Component, Injectable, Input, OnChanges,
  ViewChild, computed, inject, signal,
} from '@angular/core';
import { TextViewHeaderComponent } from '../features/text/components/text-view-header.component';
import { TextStagesComponent } from '../features/text/components/text-stages.component';
import { UiStateService } from '../../services/ui-state.service';
import { ProjectStateService } from '../../services/project-state.service';
import { DEMO_TASK_PREVIEW_PROVIDERS, DemoTaskPreviewMemory, createDemoTask } from './demo-task-preview.providers';
import type { StageData } from '../features/text/components/text-view.types';

@Injectable()
class DemoTextFiltersMemory {
  readonly source = inject(DemoTaskPreviewMemory);
  readonly roots = Array.from({ length: 48 }, (_, index) => ({
    ...createDemoTask('active'),
    title: index === 28 ? '性能优化与界面一致性检查' : `阶段 ${index + 1}：${['环境搭建', '需求梳理', '交互设计', '联调检查', '整理发布资料', '文档完善'][index % 6]}`,
    displayId: String(index + 1), order: index + 1,
  }));
  readonly child = { ...createDemoTask('active'), title: '验证安装与本地启动', stage: 2,
    parentId: this.roots[0].id, displayId: '1,a' };
  readonly stageFilter = signal<'all' | number>('all');
  readonly rootFilter = signal('all');
  readonly scopeFilter = signal('all');
  readonly stages = computed<StageData[]>(() => {
    const scope = this.scopeFilter();
    const roots = scope === 'all' ? this.roots.slice(0, 2) : this.roots.filter(task => task.id === scope);
    const children = scope === 'all' || scope === this.child.parentId ? [this.child] : [];
    return [{ stageNumber: 1, tasks: roots }, { stageNumber: 2, tasks: children }]
      .filter(stage => stage.tasks.length > 0);
  });
  constructor() {
    this.source.task.set(this.roots[0]);
    this.source.additionalTasks.set([...this.roots.slice(1), this.child]);
  }
}

@Component({
  selector: 'app-demo-text-filters-preview', standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TextViewHeaderComponent, TextStagesComponent],
  providers: [
    ...DEMO_TASK_PREVIEW_PROVIDERS, DemoTextFiltersMemory,
    { provide: UiStateService, useFactory: () => {
      const memory = inject(DemoTextFiltersMemory);
      return { markEditing: () => {}, stageFilter: memory.stageFilter,
        stageViewRootFilter: memory.rootFilter,
        setStageFilter: (value: 'all' | number) => memory.stageFilter.set(value) };
    } },
    { provide: ProjectStateService, useFactory: () => {
      const memory = inject(DemoTextFiltersMemory);
      const owner = { projectId: memory.source.projectId, generation: 1 };
      return { activeProjectId: () => memory.source.projectId, captureActiveProjectOwner: () => owner,
        isActiveProjectOwnerCurrent: (candidate: typeof owner) => candidate === owner,
        registerBeforeActiveProjectChange: () => () => {},
        stages: memory.stages,
        allStage1Tasks: () => memory.roots.slice(0, 2),
        getTask: (id: string) => memory.source.getTask(id),
        getTaskConnections: () => ({ incoming: [], outgoing: [] }),
        compressDisplayId: (id: string) => id };
    } },
  ],
  template: `
    <section class="filter-preview" [class.mobile-preview]="isMobile" aria-label="文本筛选预览">
      <app-text-view-header [roots]="memory.roots" [isOpen]="open()" [isMobile]="isMobile"
        [selected]="selected()" [label]="label()" (openChange)="open.set($event)"
        (scopeChange)="selected.set($event)" />
      @if (!isMobile) { <p class="selection-state" role="status">当前任务范围：{{ label() }}</p> }
      @if (!state.startsWith('top') || isMobile) {
        <div class="stage-preview"><app-text-stages [isMobile]="isMobile" [userId]="memory.source.userId" [projectId]="memory.source.projectId" /></div>
      }
    </section>
  `,
  styles: [':host{display:block}.filter-preview{width:min(100%,420px);min-height:410px;background:var(--theme-bg,#f9f8f6);padding:1px 0 16px}.mobile-preview{width:min(100%,390px);display:flex;flex-direction:column;height:844px;min-height:0;overflow:hidden}.mobile-preview .stage-preview{height:auto;flex:1;min-height:0}.selection-state{margin:18px 24px;font-size:12px;color:var(--theme-text,#78716c)}.stage-preview{display:flex;height:410px;min-width:0}'],
})
export class DemoTextFiltersPreviewComponent implements OnChanges, AfterViewInit {
  @Input() state = 'top';
  @ViewChild(TextViewHeaderComponent) header?: TextViewHeaderComponent;
  @ViewChild(TextStagesComponent) stages?: TextStagesComponent;
  readonly memory = inject(DemoTextFiltersMemory);
  readonly open = signal(true);
  readonly selected = this.memory.scopeFilter;
  readonly label = computed(() => this.memory.roots.find(task => task.id === this.selected())?.title ?? '全部任务');

  get isMobile(): boolean { return this.state === 'top-mobile' || this.state.startsWith('mobile'); }

  ngOnChanges(): void {
    this.open.set(['top', 'top-search', 'top-empty', 'top-mobile', 'mobile-scope'].includes(this.state));
    this.selected.set(['top-selected', 'mobile-selected'].includes(this.state) ? this.memory.roots[28].id : 'all');
    this.memory.stageFilter.set(['stage-selected', 'mobile-stage-selected'].includes(this.state) ? 2 : 'all');
    this.memory.rootFilter.set(['root-selected', 'mobile-root-selected'].includes(this.state) ? this.memory.roots[0].id : 'all');
    queueMicrotask(() => this.applyOpenState());
  }

  ngAfterViewInit(): void { queueMicrotask(() => this.applyOpenState()); }

  private applyOpenState(): void {
    this.stages?.isStageFilterOpen.set(['stage', 'mobile-stage'].includes(this.state));
    this.stages?.isRootFilterOpen.set(['root', 'mobile-root'].includes(this.state));
    if (this.state === 'top-search') this.header?.updateQuery('性能 29');
    if (this.state === 'top-empty') this.header?.updateQuery('找不到的分支');
  }
}
