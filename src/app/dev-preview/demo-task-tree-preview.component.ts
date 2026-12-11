import { projectVisibleTaskHierarchy } from '../../utils/task-visible-hierarchy';
import { DemoFlowPreviewComponent } from './demo-flow-preview.component';
import type { Task } from '../../models';
import { ChangeDetectionStrategy, Component, Input, OnChanges, AfterViewInit, ViewChild, computed, inject, signal } from '@angular/core';
import { TextStageCardComponent } from '../features/text/components/text-stage-card.component';
import { TextTaskConnectionsComponent } from '../features/text/components/text-task-connections.component';
import { DEMO_TASK_PREVIEW_PROVIDERS, DemoTaskPreviewMemory } from './demo-task-preview.providers';
import type { StageData } from '../features/text/components/text-view.types';
@Component({selector:'app-demo-task-tree-preview',standalone:true,changeDetection:ChangeDetectionStrategy.OnPush,
  imports:[TextStageCardComponent,TextTaskConnectionsComponent,DemoFlowPreviewComponent],providers:DEMO_TASK_PREVIEW_PROVIDERS,
  template:`<section class="tree-preview" aria-label="任务阶段与关联演示">
    @if(state.startsWith('archive-')) {
      <nav class="archive-actions" aria-label="归档预览操作">
        <button type="button" data-testid="preview-archive-parent" (click)="setParentArchived(true)">归档父任务</button>
        <button type="button" data-testid="preview-restore-parent" (click)="setParentArchived(false)">取消归档</button>
      </nav>
      <div class="archive-layout">
        <div class="archive-stages">
          @for (section of hierarchyStages(); track section.stageNumber) {
            <app-text-stage-card [stage]="section" [isExpanded]="true" [isMobile]="true"
              [selectedTaskId]="selectedId()" [userId]="memory.userId" [projectId]="memory.projectId"
              (taskSelect)="selectTask($event)"
              (addSibling)="memory.addRelative($event,false)" (addChild)="memory.addRelative($event,true)"
              (parkTask)="memory.park($event.id)" (deleteTask)="remove($event.id)" />
          }
        </div>
        <app-demo-flow-preview [hierarchyTasks]="canonicalTasks()" state="archive-hierarchy" />
      </div>
    } @else if(state.startsWith('connections')){
      <app-text-task-connections [connections]="connections()" [isMobile]="false" (openTask)="selectLinked($event.taskId)" />
      <p role="status">{{ selectedTitle() }}</p>
    }@else{
      <app-text-stage-card [stage]="stage()" [isExpanded]="expanded()" [isMobile]="state === 'mobile'"
        [selectedTaskId]="selectedId()" [userId]="memory.userId" [projectId]="memory.projectId"
        (toggleExpand)="expanded.set(!expanded())" (taskSelect)="selectTask($event)"
        (addSibling)="memory.addRelative($event,false)" (addChild)="memory.addRelative($event,true)"
        (parkTask)="memory.park($event.id)" (deleteTask)="remove($event.id)" />
    }
  </section>`, styles:[`:host{display:block}.tree-preview{padding:16px;max-width:1100px}.archive-actions{display:flex;gap:12px;margin-bottom:12px}.archive-actions button{min-height:44px;border:1px solid #a8a29e;border-radius:8px;padding:6px 12px}.archive-layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px}.archive-stages{display:flex;flex-direction:column;gap:12px}@media(max-width:600px){.archive-layout{grid-template-columns:1fr}}`],
})
export class DemoTaskTreePreviewComponent implements OnChanges, AfterViewInit{
  @Input() state='expanded';
  @ViewChild(TextTaskConnectionsComponent) private connectionPanel?: TextTaskConnectionsComponent;
  readonly memory=inject(DemoTaskPreviewMemory);
  readonly expanded=signal(true);
  readonly selectedId=signal<string|null>(null);
  readonly removed=signal(false);
  readonly canonicalTasks = computed(() => [this.memory.task(), ...this.memory.additionalTasks()]);
  readonly hierarchyStages = computed<StageData[]>(() => {
    const groups = new Map<number, Task[]>();
    for (const task of projectVisibleTaskHierarchy(this.canonicalTasks())) {
      if (task.stage === null) continue;
      const group = groups.get(task.stage) ?? []; group.push(task); groups.set(task.stage,group);
    }
    return [...groups].sort(([a],[b])=>a-b).map(([stageNumber,tasks])=>({stageNumber,tasks}));
  });
  selectTask(task: Task): void { if (task?.id) this.selectedId.set(task.id); }
  setParentArchived(archived: boolean): void { this.memory.patch(this.memory.task().id,{status:archived?'archived':'active'}); }
  readonly stage=computed<StageData>(()=>({stageNumber:1,tasks:[...(this.removed()?[]:[this.memory.task()]),...this.memory.additionalTasks()]}));
  private readonly firstOutgoingId = crypto.randomUUID();
  private readonly secondOutgoingId = crypto.randomUUID();
  private readonly incomingId = crypto.randomUUID();
  readonly connections = computed(() => {
    const target = this.memory.additionalTasks()[0];
    const source = this.memory.task();
    return {
      outgoing: this.state === 'connections-incoming' || !target ? [] : [
        { connectionId: this.firstOutgoingId, targetId: target.id, targetTask: target, description: '接下来要做的任务' },
        { connectionId: this.secondOutgoingId, targetId: target.id, targetTask: target, description: '验收时一并核对' },
      ],
      incoming: this.state === 'connections-incoming' || this.state === 'connections-both' ? [
        { connectionId: this.incomingId, sourceId: source.id, sourceTask: source, description: '来自上级的关联' },
      ] : [],
    };
  });
  readonly selectedTitle=signal('点击关联可定位虚拟任务');
  constructor(){this.reset();}
  ngAfterViewInit():void { queueMicrotask(() => { if(this.state === 'connections-collapsed') this.connectionPanel?.isCollapsed.set(true); }); }
  ngOnChanges():void{this.reset();}
  private reset():void{
    this.memory.reset('sidecar');
    this.memory.addRelative(this.memory.task(), true);
    const linked = this.memory.additionalTasks()[0];
    this.selectedTitle.set(this.state === 'connections-located' && linked
      ? `已定位：${linked.title}` : '点击关联可定位虚拟任务');
    if (this.state.startsWith('archive-')) {
      this.memory.patch(this.memory.task().id, { x: 120, y: 100 });
      if (linked) this.memory.patch(linked.id, { x: 380, y: 200 });
    }
    if (this.state === 'archive-after') this.setParentArchived(true);
    this.expanded.set(this.state !== 'collapsed');
    this.selectedId.set(null);
    this.removed.set(false);
  }
  selectLinked(id:string):void{const task=this.memory.getTask(id);if(task)this.selectedTitle.set(`已定位：${task.title}`);}
  remove(id:string):void{if(id===this.memory.task().id)this.removed.set(true);this.memory.remove(id);}
}
