import { AfterViewInit, ChangeDetectionStrategy, Component, Input, OnChanges, ViewChild, inject, signal } from '@angular/core';
import { TextViewComponent } from '../features/text/components/text-view.component';
import { TextStagesComponent } from '../features/text/components/text-stages.component';
import { DEMO_TEXT_VIEW_PROVIDERS, DemoTextViewMemory } from './demo-text-view-memory.providers';
import { DemoTaskPreviewMemory } from './demo-task-preview.providers';
import type { Task } from '../../models';

/**
 * Real TextViewComponent fixture.
 *
 * Mounts the production container (real TextStagesComponent/TextStageCardComponent/TextTaskEditor
 * and the component-scoped real TextViewTaskOpsService) over memory-only collaborators, so the
 * canonical drop resolution and the draft/parent-archive regrouping run for real without any
 * store, IndexedDB, Supabase or network write.
 */
@Component({
  selector: 'app-demo-text-view-preview',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TextViewComponent],
  providers: DEMO_TEXT_VIEW_PROVIDERS,
  template: `
    <section class="text-view-preview" [class.is-mobile]="memory.isMobile()" aria-label="真实文本视图预览">
      <nav class="archive-actions" aria-label="归档预览操作">
        <button type="button" data-testid="preview-archive-parent" (click)="setParentArchived(true)">归档父任务</button>
        <button type="button" data-testid="preview-restore-parent" (click)="setParentArchived(false)">取消归档</button>
        <button type="button" data-testid="preview-select-child" (click)="selectChild()">选中子任务</button>
      </nav>
      <div class="text-view-host">
        <app-text-view (focusFlowNode)="memory.source.message.set('定位任务：' + $event)" />
      </div>
    </section>`,
  styles: [`
    :host { display: block; min-width: 0; }
    .text-view-preview { box-sizing: border-box; display: flex; flex-direction: column; gap: 12px; width: min(100%, 900px); height: 820px; padding: 12px; }
    .text-view-preview.is-mobile { width: min(100%, 390px); }
    .archive-actions { display: flex; flex-wrap: wrap; gap: 12px; }
    .archive-actions button { min-height: 44px; border: 1px solid #a8a29e; border-radius: 8px; padding: 6px 12px; }
    .text-view-host { flex: 1; min-height: 0; min-width: 0; display: flex; overflow: hidden; }
    .text-view-host app-text-view { display: block; flex: 1; min-width: 0; min-height: 0; width: 100%; }
  `],
})
export class DemoTextViewPreviewComponent implements OnChanges, AfterViewInit {
  @Input() state = 'archive-before';
  @ViewChild(TextViewComponent) private textView?: TextViewComponent;
  @ViewChild(TextStagesComponent) private stages?: TextStagesComponent;
  readonly memory = inject(DemoTextViewMemory);
  readonly source = inject(DemoTaskPreviewMemory);
  readonly parentId = signal('');
  readonly childId = signal('');
  private initialized = false;

  constructor() { this.reset(); }

  ngOnChanges(): void { this.reset(); }

  ngAfterViewInit(): void {
    queueMicrotask(() => {
      if (!this.initialized) return;
      for (const stage of this.memory.stages()) this.textView?.stagesRef?.expandStage(stage.stageNumber);
      if (this.state.endsWith('editing')) this.selectChild();
    });
  }

  /**
   * Fresh fixture per direct-link visit. Entities use client-generated UUIDs; the child sits at
   * canonical stage 2 under the parent so archiving the parent promotes it to display stage 1
   * without touching its canonical stage/parent.
   */
  private reset(): void {
    this.initialized = false;
    this.source.reset('sidecar');
    const parent: Task = {
      ...this.source.task(), id: crypto.randomUUID(), title: '待归档的父任务',
      stage: 1, parentId: null, displayId: '1', status: 'active', deletedAt: null, order: 1, rank: 1,
    };
    const child: Task = {
      ...this.source.task(), id: crypto.randomUUID(), title: '保留的子任务',
      content: '子任务正文\n\n- [ ] 检查子任务', stage: 2, parentId: parent.id, displayId: '1,a',
      status: 'active', deletedAt: null, order: 2, rank: 2, x: 0, y: 0,
    };
    this.source.task.set(parent);
    this.source.additionalTasks.set([child]);
    this.source.drafts.clear();
    this.parentId.set(parent.id);
    this.childId.set(child.id);
    this.memory.isMobile.set(this.state.endsWith('mobile'));
    this.memory.stageFilter.set('all');
    this.memory.rootFilter.set('all');
    this.memory.unassignedOpen.set(false);
    this.memory.unfinishedOpen.set(false);
    this.memory.holdFieldWrites = false;
    this.memory.clearCalls();
    if (this.state.startsWith('archive-after')) this.setParentArchived(true);
    this.initialized = true;
  }

  setParentArchived(archived: boolean): void {
    this.memory.patch(this.parentId(), { status: archived ? 'archived' : 'active' },
      archived ? 'archiveParent' : 'restoreParent');
  }

  selectChild(): void { const view=this.textView; if(!view)return; view.selectedTaskId.set(this.childId()); view.stagesRef?.expandStage(this.memory.stages().find(stage=>stage.tasks.some(task=>task.id===this.childId()))?.stageNumber ?? 1); }

  childTask(): Task { return this.source.getTask(this.childId()) ?? this.source.task(); }
  parentTask(): Task { return this.source.getTask(this.parentId()) ?? this.source.task(); }
  stagesComponent(): TextStagesComponent | undefined { return this.stages; }
  view(): TextViewComponent | undefined { return this.textView; }
}
