import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextStageCardComponent } from './text-stage-card.component';
import { TextStagesComponent } from './text-stages.component';
import { UiStateService } from '../../../../services/ui-state.service';
import { ProjectStateService } from '../../../../services/project-state.service';
import { LoggerService } from '../../../../services/logger.service';
import type { Task } from '../../../../models';
import type { StageData } from './text-view.types';

describe('TextStagesComponent', () => {
  let fixture: ComponentFixture<TextStagesComponent>;

  const stages = signal<StageData[]>([]);
  const stageFilter = signal<'all' | number>('all');
  const rootFilter = signal('all');

  const mockUiState = {
    stageFilter,
    stageViewRootFilter: rootFilter,
    setStageFilter: vi.fn((value: 'all' | number) => stageFilter.set(value)),
  };

  const mockProjectState = {
    stages,
    activeProjectId: signal('project-1'),
    getTask: vi.fn((_id: string): Task | null => null),
    allStage1Tasks: signal([]),
  };

  const mockLogger = {
    warn: vi.fn(),
  };

  const createTask = (overrides: Partial<Task> = {}): Task => ({
    id: overrides.id ?? 'task-1',
    title: overrides.title ?? 'Task',
    content: overrides.content ?? '',
    stage: 'stage' in overrides ? overrides.stage! : 1,
    parentId: overrides.parentId ?? null,
    order: overrides.order ?? 1,
    rank: overrides.rank ?? 1000,
    status: overrides.status ?? 'active',
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    createdDate: overrides.createdDate ?? new Date().toISOString(),
    updatedAt: overrides.updatedAt ?? new Date().toISOString(),
    displayId: overrides.displayId ?? '1',
    deletedAt: overrides.deletedAt ?? null,
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    stageFilter.set('all');
    rootFilter.set('all');
    stages.set([]);

    const def = (TextStageCardComponent as unknown as { ɵcmp: { inputs: Record<string, unknown> } }).ɵcmp;
    def.inputs = { ...def.inputs };
    for (const name of ['stage','isMobile','isExpanded','selectedTaskId','draggingTaskId','isDragOver','dropTargetInfo','userId','projectId']) def.inputs[name] = [name, 1, null];
    await TestBed.configureTestingModule({
      imports: [TextStagesComponent],
      providers: [
        { provide: UiStateService, useValue: mockUiState },
        { provide: ProjectStateService, useValue: mockProjectState },
        { provide: LoggerService, useValue: mockLogger },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(TextStagesComponent);
    fixture.detectChanges();
  });

  it('reveals a promoted selected child instead of hiding it in a previously collapsed destination', () => {
    const component=fixture.componentInstance;
    const child=createTask({id:'promoted-child',stage:2});
    const reconcile=(component as unknown as {reconcileStageExpansion:(project:string,stages:StageData[])=>void}).reconcileStageExpansion.bind(component);
    reconcile('project-1',[{stageNumber:2,tasks:[child]}]);
    component.collapsedStages.set(new Set([1]));
    component.selectedTaskId=child.id;
    stageFilter.set(2);
    reconcile('project-1',[{stageNumber:1,tasks:[{...child,stage:1,parentId:null}]}]);
    expect(component.isStageExpanded(1)).toBe(true);
    expect(stageFilter()).toBe('all');
    component.collapsedStages.set(new Set([2]));
    reconcile('project-1',[{stageNumber:2,tasks:[child]}]);
    expect(component.isStageExpanded(2)).toBe(true);
  });
  it('does not apply a queued collapse snapshot after an A-B-A project retirement', async () => {
    const component=fixture.componentInstance;
    const reconcile=(component as unknown as {reconcileStageExpansion:(project:string,stages:StageData[])=>void}).reconcileStageExpansion.bind(component);
    reconcile('owner-a',[{stageNumber:1,tasks:[]}]);
    reconcile('owner-b',[{stageNumber:2,tasks:[]}]);
    reconcile('owner-a',[{stageNumber:3,tasks:[]}]);
    await Promise.resolve();
    expect([...component.collapsedStages()]).toEqual([3]);
  });
  it('keeps expanded surviving stages open during archive projection changes',async()=>{
    stages.set([{stageNumber:1,tasks:[]}]);fixture.detectChanges();await fixture.whenStable();
    fixture.componentInstance.collapsedStages.set(new Set());
    stages.set([{stageNumber:1,tasks:[]}]);fixture.detectChanges();await fixture.whenStable();
    expect(fixture.componentInstance.isStageExpanded(1)).toBe(true);
  });
  it('uses entity parent IDs instead of colliding display labels for root filters',()=>{
    const root=createTask({id:'root'}), child=createTask({id:'child',parentId:'root',stage:2,displayId:'wrong'}),stranger=createTask({id:'stranger',displayId:'1,a'});
    const lookup=new Map([root,child,stranger].map(task=>[task.id,task]));
    mockProjectState.getTask.mockImplementation((id: string)=>lookup.get(id) as never);
    stages.set([{stageNumber:1,tasks:[root,stranger]},{stageNumber:2,tasks:[child]}]);rootFilter.set(root.id);
    expect(fixture.componentInstance.visibleStages().flatMap(section=>section.tasks).map(task=>task.id)).toEqual([root.id,child.id]);
  });
  it('should keep the host in the flex layout so stage expansion stays inside the text pane', () => {
    const host = fixture.nativeElement as HTMLElement;

    expect(host.classList.contains('flex')).toBe(true);
    expect(host.classList.contains('flex-1')).toBe(true);
    expect(host.classList.contains('min-h-0')).toBe(true);
    expect(host.classList.contains('min-w-0')).toBe(true);

    const section = host.querySelector('section');
    expect(section?.classList.contains('overflow-hidden')).toBe(true);

    const stageList = host.querySelector('[data-stage-scroll-container]');
    expect(stageList).not.toBeNull();
    expect(stageList?.classList.contains('overflow-auto')).toBe(true);
    expect(stageList?.classList.contains('stage-scroll-container')).toBe(true);
  });

  it('阶段和延伸筛选使用统一低对比控件与实心 SVG 箭头', () => {
    const triggers = Array.from(
      fixture.nativeElement.querySelectorAll('.inline-filter-trigger'),
    ) as HTMLButtonElement[];

    expect(triggers).toHaveLength(2);
    for (const trigger of triggers) {
      const icon = trigger.querySelector('svg.inline-filter-chevron') as SVGElement | null;
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(icon?.getAttribute('aria-hidden')).toBe('true');
      expect(icon?.querySelector('path')?.getAttribute('d')).toBe('M6.7 9h10.6a.8.8 0 0 1 .6 1.33l-5.3 5.9a.8.8 0 0 1-1.2 0l-5.3-5.9A.8.8 0 0 1 6.7 9Z');
      expect(trigger.textContent).not.toContain('⌄');
    }
  });

  it('uses a real keyboard-accessible button to add a stage', () => {
    const added = vi.fn();
    fixture.componentInstance.addNewStage.subscribe(added);
    const button = fixture.nativeElement.querySelector('.add-stage-button') as HTMLButtonElement;
    expect(button.tagName).toBe('BUTTON');
    expect(button.type).toBe('button');
    button.click();
    expect(added).toHaveBeenCalledOnce();
  });

  it('keeps stages in one vertical flow instead of applying the settings grid', () => {
    const source = readFileSync(resolve(__dirname, 'text-stages.component.ts'), 'utf8');
    expect(source).toContain('flex-direction: column');
    expect(source).not.toContain('grid-template-columns: repeat(auto-fit');
    expect(source).toContain('@for (stage of visibleStages(); track stage.stageNumber)');
    expect(source).not.toContain('grid-auto-flow: dense');
    expect(source).toContain('overflow-x: hidden');
  });

  it('should declare the forwarded linked-task payload as taskId plus event', () => {
    const source = readFileSync(resolve(__dirname, 'text-stages.component.ts'), 'utf8');

    expect(source).toContain("@Output() openLinkedTask = new EventEmitter<{ taskId: string; event: Event }>();");
  });

  it('should label the add button as stage-one recovery when visible stages start after 1', () => {
    stages.set([
      { stageNumber: 2, tasks: [createTask({ id: 'stage-2-root', stage: 2 })] },
    ]);

    expect(fixture.componentInstance.addStageLabel()).toBe('+ 补回阶段 1');
  });

  it('should keep the normal add label when only archived later stages exist', () => {
    stages.set([
      { stageNumber: 2, tasks: [createTask({ id: 'archived-stage-2', stage: 2, status: 'archived' })] },
    ]);

    expect(fixture.componentInstance.addStageLabel()).toBe('+ 新阶段');
  });
  it('does not let queued root reconciliation erase a newer valid stage choice', async () => {
    const component=fixture.componentInstance;
    const root=createTask({id:crypto.randomUUID(),stage:1});
    const child=createTask({id:crypto.randomUUID(),stage:2,parentId:root.id});
    const other=createTask({id:crypto.randomUUID(),stage:3});
    const lookup=new Map([root,child,other].map(task=>[task.id,task]));
    mockProjectState.getTask.mockImplementation(id=>lookup.get(id) ?? null);
    stages.set([{stageNumber:1,tasks:[root]},{stageNumber:2,tasks:[child]},{stageNumber:3,tasks:[other]}]);
    stageFilter.set(3);component.setRootFilter(root.id);component.setStageFilter(2);
    await Promise.resolve();
    expect(stageFilter()).toBe(2);
  });
  it('ignores a retired project root-filter microtask after an A-B-A transition', async () => {
    const component=fixture.componentInstance;
    const root=createTask({id:crypto.randomUUID(),stage:1});
    const child=createTask({id:crypto.randomUUID(),stage:2,parentId:root.id});
    const lookup=new Map([root,child].map(task=>[task.id,task]));
    mockProjectState.getTask.mockImplementation(id=>lookup.get(id) ?? null);
    const reconcile=(component as unknown as {reconcileStageExpansion:(project:string,stages:StageData[])=>void}).reconcileStageExpansion.bind(component);
    stages.set([{stageNumber:1,tasks:[root]},{stageNumber:2,tasks:[child]}]);
    reconcile('project-1',stages());stageFilter.set(3);component.setRootFilter(root.id);
    reconcile('project-b',stages());reconcile('project-1',stages());
    stageFilter.set(3);
    await Promise.resolve();
    expect(stageFilter()).toBe(3);
  });

  it('still reconciles an invalid root-scoped stage when same-project task data refreshes', async () => {
    const component=fixture.componentInstance;
    const root=createTask({id:crypto.randomUUID(),stage:1});
    const child=createTask({id:crypto.randomUUID(),stage:2,parentId:root.id});
    const other=createTask({id:crypto.randomUUID(),stage:3});
    const lookup=new Map([root,child,other].map(task=>[task.id,task]));
    mockProjectState.getTask.mockImplementation(id=>lookup.get(id) ?? null);
    const data=[{stageNumber:1,tasks:[root]},{stageNumber:2,tasks:[child]},{stageNumber:3,tasks:[other]}];
    const reconcile=(component as unknown as {reconcileStageExpansion:(project:string,stages:StageData[])=>void}).reconcileStageExpansion.bind(component);
    stages.set(data);reconcile('project-1',data);
    stageFilter.set(3);component.setRootFilter(root.id);reconcile('project-1',data);
    await Promise.resolve();
    expect(stageFilter()).toBe('all');
    expect(component.visibleStages().map(stage=>stage.stageNumber)).toEqual([1,2]);
  });
  it('does not mutate shared filter state after its view is destroyed', async () => {
    const component=fixture.componentInstance;
    const root=createTask({id:crypto.randomUUID(),stage:1});
    mockProjectState.getTask.mockImplementation(id=>id===root.id?root:null);
    stages.set([{stageNumber:1,tasks:[root]}]);stageFilter.set(3);component.setRootFilter(root.id);
    fixture.destroy();await Promise.resolve();
    expect(stageFilter()).toBe(3);
  });

});
