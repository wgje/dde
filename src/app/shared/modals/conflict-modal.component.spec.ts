import { Component, EventEmitter, Input, Output, ViewChild } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import type { Connection, Project, Task } from '../../../models';
import {
  ConflictAutoResolverService,
  type AutoResolutionReport,
} from '../../../services/conflict-auto-resolver.service';
import { ConflictTaskDiffComponent } from '../components/conflict-task-diff.component';
import { ConflictModalComponent } from './conflict-modal.component';
import { type ConflictResolutionPlan } from '../../../services/conflict-resolution.types';
import type { OperationConflictRecord } from '../../../services/conflict-storage.helpers';

type ConflictModalTestData = {
  localProject: Project;
  remoteProject: Project;
  projectId: string;
  remoteSnapshotFresh?: boolean;
  operationConflicts?: OperationConflictRecord[];
};

@Component({
  selector: 'app-conflict-task-diff',
  standalone: true,
  template: '<div data-testid="conflict-task-diff-stub" [attr.data-selectable]="selectable" [attr.data-additional-choices]="additionalChoiceCount" [attr.data-additional-selected]="additionalSelectedCount"></div>',
})
class ConflictTaskDiffStubComponent {
  @Input() localTasks: Task[] = [];
  @Input() remoteTasks: Task[] = [];
  @Input() selectable = false;
  @Input() recommendations = [];
  @Input() conflictKey = '';
  @Input() applyEnabled = false;
  @Input() pendingSelectionCount = 0;
  @Input() showFilters = true;
  @Input() showFooter = true;
  @Input() additionalChoiceCount = 0;
  @Input() additionalSelectedCount = 0;
  @Output() selectionChange = new EventEmitter<Map<string, 'local' | 'remote'>>();
  @Output() applySelection = new EventEmitter<void>();
}

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    title: overrides.title ?? 'Task',
    content: overrides.content ?? '',
    stage: overrides.stage ?? 1,
    parentId: overrides.parentId ?? null,
    order: overrides.order ?? 1,
    rank: overrides.rank ?? 1000,
    status: overrides.status ?? 'active',
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    createdDate: overrides.createdDate ?? '2026-05-13T10:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-05-13T10:00:00.000Z',
    displayId: overrides.displayId ?? 'A',
    hasIncompleteTask: overrides.hasIncompleteTask ?? false,
    ...overrides,
  };
}

function createProject(
  id: string,
  name: string,
  updatedAt: string,
  tasks: Task[],
  connections: Connection[] = [],
): Project {
  return {
    id,
    name,
    description: '',
    createdDate: '2026-05-13T09:00:00.000Z',
    tasks,
    connections,
    updatedAt,
    version: 1,
  };
}

function createAutoReport(): AutoResolutionReport {
  return {
    projectId: 'project-1',
    recommendations: [
      {
        taskId: 'task-1',
        title: '新任务',
        recommendation: 'local',
        confidence: 'auto',
        reason: '本地版本更新较新',
        reasoning: ['本地 updatedAt 晚于云端'],
        localTime: '2026-05-13T10:22:00.000Z',
        remoteTime: '2026-05-12T20:20:00.000Z',
        conflictedFields: ['content'],
      },
    ],
    autoCount: 1,
    suggestCount: 0,
    manualCount: 0,
    generatedAt: '2026-05-13T10:23:00.000Z',
    overallSuggestion: '建议保留本地版本',
  };
}

function getByTestId<T extends HTMLElement>(fixture: ComponentFixture<unknown>, testId: string): T {
  const element = fixture.nativeElement.querySelector(`[data-testid="${testId}"]`) as T | null;
  expect(element).not.toBeNull();
  return element as T;
}

describe('ConflictModalComponent', () => {
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;
  const mockAutoResolver = {
    analyze: vi.fn(() => createAutoReport()),
  };

  beforeEach(async () => {
    mockAutoResolver.analyze.mockReturnValue(createAutoReport());

    TestBed.overrideComponent(ConflictModalComponent, {
      remove: { imports: [ConflictTaskDiffComponent] },
      add: { imports: [ConflictTaskDiffStubComponent] },
    });

    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [
        { provide: ConflictAutoResolverService, useValue: mockAutoResolver },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;

    const localTask = createTask({
      id: 'task-1',
      title: '新任务',
      content: '本地内容',
      updatedAt: '2026-05-13T10:22:00.000Z',
    });
    const remoteTask = createTask({
      id: 'task-1',
      title: '新任务',
      content: '云端内容',
      updatedAt: '2026-05-12T20:20:00.000Z',
    });

    host.conflictData = {
      projectId: 'project-1',
      localProject: createProject('project-1', '蚯蚓养殖', '2026-05-13T10:22:00.000Z', [localTask]),
      remoteProject: createProject('project-1', '蚯蚓养殖', '2026-05-12T20:20:00.000Z', [remoteTask]),
      remoteSnapshotFresh: true,
    };
    fixture.detectChanges();
  });

  it('keeps the choices and overwrite warnings without repeated instructional labels', () => {
    const text = fixture.nativeElement.textContent as string;
    expect(text).not.toContain('无需逐项查看也能处理');
    expect(text).not.toContain('适合你确认');
    expect(text).not.toContain('操作说明');
    expect(text).toContain('保留本地修改');
    expect(text).toContain('采用云端版本');
    expect(getByTestId<HTMLElement>(fixture, 'conflict-resolve-local').textContent).toContain('覆盖云端');
    expect(getByTestId<HTMLElement>(fixture, 'conflict-resolve-remote').textContent).toContain('放弃本地');
    expect(fixture.nativeElement.querySelector('[aria-describedby="conflict-modal-description"]')).not.toBeNull();
  });

  it('uses actual conflict fields for its identity and resets choices when the snapshot identity changes', () => {
    const firstIdentity = host.modal.conflictModalIdentity();
    expect(firstIdentity).toContain('project-1:');
    expect(firstIdentity).not.toContain('undefined');

    const remoteTask = host.conflictData!.remoteProject.tasks[0];
    host.conflictData = {
      ...host.conflictData!,
      remoteProject: {
        ...host.conflictData!.remoteProject,
        updatedAt: '2026-05-13T10:30:00.000Z',
        tasks: [{ ...remoteTask, updatedAt: '2026-05-13T10:30:00.000Z' }],
      },
    };
    fixture.detectChanges();

    expect(host.modal.conflictModalIdentity()).not.toBe(firstIdentity);
    expect(host.modal.taskResolutions().size).toBe(0);
    expect(host.modal.selectiveMode()).toBe(true);
  });

  it('starts with task selection and keeps project-level actions secondary', () => {
    const resolveLocalSpy = vi.fn();
    const resolveRemoteSpy = vi.fn();
    const resolveMergeSpy = vi.fn();
    const cancelSpy = vi.fn();

    host.resolveLocal.subscribe(resolveLocalSpy);
    host.resolveRemote.subscribe(resolveRemoteSpy);
    host.resolveMerge.subscribe(resolveMergeSpy);
    host.cancel.subscribe(cancelSpy);

    expect(host.modal.selectiveMode()).toBe(true);
    expect(getByTestId<HTMLElement>(fixture, 'conflict-task-diff-stub').dataset.selectable).toBe('true');
    const toggle = getByTestId<HTMLButtonElement>(fixture, 'conflict-selective-toggle');
    expect(toggle.textContent).toContain('改为整项目处理');

    toggle.click();
    fixture.detectChanges();
    expect(host.modal.selectiveMode()).toBe(false);
    expect(toggle.textContent).toContain('改为逐项选择');
    toggle.click();
    fixture.detectChanges();
    expect(host.modal.selectiveMode()).toBe(true);

    getByTestId<HTMLButtonElement>(fixture, 'conflict-resolve-local').click();
    getByTestId<HTMLButtonElement>(fixture, 'conflict-resolve-remote').click();
    getByTestId<HTMLButtonElement>(fixture, 'conflict-merge').click();
    getByTestId<HTMLButtonElement>(fixture, 'conflict-cancel').click();

    expect(resolveLocalSpy).toHaveBeenCalledOnce();
    expect(resolveRemoteSpy).toHaveBeenCalledOnce();
    expect(resolveMergeSpy).toHaveBeenCalledOnce();
    expect(cancelSpy).toHaveBeenCalledOnce();
  });

  it('requires an explicit task choice before applying a system recommendation', () => {
    const applyPlanSpy = vi.fn();
    host.applyPlan.subscribe(applyPlanSpy);

    expect(fixture.nativeElement.querySelector('[data-testid="conflict-apply-suggested"]')).toBeNull();
    host.modal.onSelectionChange(new Map([['task-1', 'local']]));
    fixture.detectChanges();
    getByTestId<HTMLButtonElement>(fixture, 'conflict-apply-suggested').click();

    expect(applyPlanSpy).toHaveBeenCalledWith({
      taskChoices: { 'task-1': 'local' },
      connectionChoices: {},
      appliedBy: 'mixed',
    });
  });

  it('keeps apply disabled while any selectable task is undecided', () => {
    const extraLocal = createTask({ id: 'task-2', title: '第二个任务', content: '本地二' });
    const extraRemote = createTask({ id: 'task-2', title: '第二个任务', content: '云端二' });
    host.conflictData = {
      ...host.conflictData!,
      localProject: {
        ...host.conflictData!.localProject,
        tasks: [...host.conflictData!.localProject.tasks, extraLocal],
      },
      remoteProject: {
        ...host.conflictData!.remoteProject,
        tasks: [...host.conflictData!.remoteProject.tasks, extraRemote],
      },
    };
    fixture.detectChanges();
    host.modal.onSelectionChange(new Map([['task-1', 'local']]));
    fixture.detectChanges();

    expect(host.modal.canApplySuggestedResolution()).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-apply-suggested"]')).toBeNull();

    host.modal.onSelectionChange(new Map([['task-1', 'local'], ['task-2', 'remote']]));
    fixture.detectChanges();
    expect(host.modal.canApplySuggestedResolution()).toBe(true);
  });

  it('should show connection identity evidence and emit explicit local/remote choices', () => {
    const localConnection: Connection = {
      id: 'conn-local', source: 'task-a', target: 'task-b', title: '本地连接', identityVersion: 1,
    };
    const remoteConnection: Connection = {
      id: 'conn-remote', source: 'task-a', target: 'task-b', title: '云端连接', identityVersion: 1,
    };
    host.conflictData = {
      projectId: 'project-1',
      localProject: createProject('project-1', 'Local', '2026-05-13T10:22:00.000Z', [], [localConnection]),
      remoteProject: createProject('project-1', 'Remote', '2026-05-13T10:23:00.000Z', [], [remoteConnection]),
      remoteSnapshotFresh: true,
    };
    const applyPlanSpy = vi.fn();
    host.applyPlan.subscribe(applyPlanSpy);
    fixture.detectChanges();
    const choices = getByTestId<HTMLElement>(fixture, 'conflict-connection-choices');
    expect(choices.textContent).toContain('#conn-local · 端点唯一 · v1');
    expect(choices.textContent).toContain('#conn-remote · 端点唯一 · v1');
    expect(getByTestId<HTMLButtonElement>(fixture, 'conflict-merge').disabled).toBe(true);

    const localButton = Array.from(choices.querySelectorAll('button'))
      .find(button => button.textContent?.includes('保留本地') && button.textContent.includes('conn-local'));
    expect(localButton).toBeDefined();
    localButton!.click();
    fixture.detectChanges();

    host.modal.onSelectionChange(new Map([['task-1', 'local']]));
    fixture.detectChanges();
    getByTestId<HTMLButtonElement>(fixture, 'conflict-apply-suggested').click();
    expect(applyPlanSpy).toHaveBeenCalledWith({
      taskChoices: { 'task-1': 'local' },
      connectionChoices: { 'conn-local': 'local' },
      appliedBy: 'mixed',
    });
  });

  it('should show a busy hint and disable actions while resolving', () => {
    host.isResolving = true;
    host.activeResolution = 'local';
    fixture.detectChanges();

    expect(getByTestId<HTMLButtonElement>(fixture, 'conflict-resolve-local').disabled).toBe(true);
    expect(getByTestId<HTMLButtonElement>(fixture, 'conflict-resolve-remote').disabled).toBe(true);
    expect(getByTestId<HTMLButtonElement>(fixture, 'conflict-cancel').disabled).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('正在保留本地修改并覆盖云端');
  });

  it('should render operation-level conflict evidence when provided', () => {
    const currentRemoteConnection = {
      id: 'conn-1',
      projectId: 'project-1',
      source: 'task-a',
      target: 'task-d',
      title: '当前云端关联',
    };
    host.conflictData = {
      ...host.conflictData!,
      remoteProject: {
        ...host.conflictData!.remoteProject,
        connections: [currentRemoteConnection],
      },
      operationConflicts: [
        {
          actionType: 'connection:update' as const,
          entityType: 'connection' as const,
          entityId: 'conn-1',
          projectId: 'project-1',
          operationId: 'op-conn-1',
          localEntity: {
            id: 'conn-1',
            source: 'task-a',
            target: 'task-b',
            title: '本地关联',
          },
          remoteEntity: {
            id: 'conn-1',
            source: 'task-a',
            target: 'task-c',
            title: '云端关联',
          },
          message: '云端关联更新较新',
          conflictedAt: '2026-05-13T10:24:00.000Z',
          reason: 'remote-newer' as const,
        },
      ],
    } as unknown as HostComponent['conflictData'];
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('查看处理依据 · 1 项');
    expect(fixture.nativeElement.textContent).toContain('更新关联');
    expect(fixture.nativeElement.textContent).toContain('#conn-1 · 端点唯一 · v1 · task-a -> task-b · 本地关联');
    expect(fixture.nativeElement.textContent).toContain('当前云端：#conn-1 · 端点唯一 · v1 · task-a -> task-d · 当前云端关联');
    expect(fixture.nativeElement.textContent).toContain('历史操作时记录：#conn-1 · 端点唯一 · v1 · task-a -> task-c · 云端关联');
    expect(fixture.nativeElement.textContent).toContain('云端关联更新较新');
  });


  it('does not use 9–11px text or undersized primary controls', () => {
    const elements = Array.from(fixture.nativeElement.querySelectorAll('*')) as HTMLElement[];
    expect(elements.some(element => /(?:text-\[(?:9|10|11)px\]|text-xs)/.test(element.className))).toBe(false);
    const actionIds = ['conflict-cancel', 'conflict-selective-toggle', 'conflict-resolve-local', 'conflict-resolve-remote', 'conflict-merge'];
    for (const actionId of actionIds) {
      expect(getByTestId<HTMLButtonElement>(fixture, actionId).className).toMatch(/min-h-(?:11|12|14)/);
    }
  });

  it('should use only the current fresh remote snapshot for diff and auto resolution', () => {
    const localTask = createTask({
      id: 'task-operation',
      title: '本地任务证据',
      updatedAt: '2026-05-13T10:24:00.000Z',
    });
    const historicalRemoteTask = createTask({
      id: 'task-operation',
      title: '历史操作时记录的旧云端任务',
      updatedAt: '2026-05-13T10:25:00.000Z',
    });
    const currentRemoteTask = createTask({
      id: 'task-operation',
      title: '当前新鲜云端任务',
      content: '当前云端内容',
      updatedAt: '2026-05-13T10:26:00.000Z',
    });
    host.conflictData = {
      projectId: 'project-1',
      localProject: createProject('project-1', 'Local', '2026-05-13T10:24:00.000Z', [localTask]),
      remoteProject: createProject('project-1', 'Remote', '2026-05-13T10:26:00.000Z', [currentRemoteTask]),
      remoteSnapshotFresh: true,
      operationConflicts: [
        {
          actionType: 'task:update' as const,
          entityType: 'task' as const,
          entityId: 'task-operation',
          projectId: 'project-1',
          operationId: 'op-task-operation',
          localEntity: localTask,
          remoteEntity: historicalRemoteTask,
          message: '云端任务更新较新',
          conflictedAt: '2026-05-13T10:26:00.000Z',
          reason: 'remote-newer' as const,
        } satisfies OperationConflictRecord,
      ],
    };
    fixture.detectChanges();

    expect(host.modal.localTasks()).toEqual([localTask]);
    expect(host.modal.remoteTasks()).toEqual([currentRemoteTask]);
    expect(mockAutoResolver.analyze).toHaveBeenCalledWith(
      'project-1',
      [localTask],
      [currentRemoteTask],
    );
  });

  it.each([
    ['missing', undefined],
    ['false', false],
  ] as const)('should fail closed when remote snapshot freshness is %s', (_label, remoteSnapshotFresh) => {
    const historicalRemoteTask = createTask({
      id: 'task-1',
      title: '历史远端旧值',
      content: '旧云端内容',
      updatedAt: '2026-05-12T20:20:00.000Z',
    });
    host.conflictData = {
      projectId: 'project-1',
      localProject: createProject('project-1', '本地项目', '2026-05-13T10:22:00.000Z', [
        createTask({ id: 'task-1', title: '当前本地任务', content: '本地内容' }),
      ]),
      remoteProject: createProject('project-1', '云端项目', '2026-05-13T10:27:00.000Z', [
        createTask({ id: 'task-1', title: '当前云端任务', content: '当前云端内容' }),
      ]),
      remoteSnapshotFresh,
      operationConflicts: [{
        actionType: 'task:update' as const,
        entityType: 'task' as const,
        entityId: 'task-1',
        projectId: 'project-1',
        operationId: 'op-stale',
        localEntity: createTask({ id: 'task-1', title: '历史本地任务' }),
        remoteEntity: historicalRemoteTask,
        message: '历史远端证据',
        conflictedAt: '2026-05-13T10:26:00.000Z',
        reason: 'remote-newer' as const,
      }],
    };
    const applyPlanSpy = vi.fn();
    host.applyPlan.subscribe(applyPlanSpy);
    mockAutoResolver.analyze.mockClear();
    fixture.detectChanges();

    expect(host.modal.localTasks().map(task => task.title)).toEqual(['当前本地任务']);
    expect(host.modal.remoteTasks()).toEqual([]);
    expect(host.modal.autoReport()).toBeNull();
    expect(host.modal.recommendations()).toEqual([]);
    expect(host.modal.canApplySuggestedResolution()).toBe(false);
    expect(mockAutoResolver.analyze).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-apply-suggested"]')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('本轮云端快照尚未确认');
    expect(fixture.nativeElement.textContent).not.toContain('当前云端：');

    host.modal.applySuggestedResolution();
    expect(applyPlanSpy).not.toHaveBeenCalled();
  });

  it('should emit cancel when Escape is pressed (when not resolving)', () => {
    const cancelSpy = vi.fn();
    host.cancel.subscribe(cancelSpy);

    const target = getByTestId<HTMLButtonElement>(fixture, 'conflict-resolve-local');
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(cancelSpy).toHaveBeenCalledOnce();
  });

  it('should ignore Escape while resolving', () => {
    const cancelSpy = vi.fn();
    host.cancel.subscribe(cancelSpy);

    host.isResolving = true;
    fixture.detectChanges();

    const target = getByTestId<HTMLButtonElement>(fixture, 'conflict-resolve-local');
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(cancelSpy).not.toHaveBeenCalled();
  });
});

@Component({
  standalone: true,
  imports: [ConflictModalComponent],
  template: `
    <app-conflict-modal
      [conflictData]="conflictData"
      [isResolving]="isResolving"
      [activeResolution]="activeResolution"
      (resolveLocal)="resolveLocal.emit()"
      (resolveRemote)="resolveRemote.emit()"
      (resolveMerge)="resolveMerge.emit()"
      (applyPlan)="applyPlan.emit($event)"
      (cancel)="cancel.emit()" />`,
})
class HostComponent {
  conflictData: ConflictModalTestData | null = null;
  isResolving = false;
  activeResolution: 'local' | 'remote' | 'merge' | 'plan' | null = null;

  @Output() resolveLocal = new EventEmitter<void>();
  @Output() resolveRemote = new EventEmitter<void>();
  @Output() resolveMerge = new EventEmitter<void>();
  @Output() applyPlan = new EventEmitter<ConflictResolutionPlan>();
  @Output() cancel = new EventEmitter<void>();

  @ViewChild(ConflictModalComponent) modal!: ConflictModalComponent;
}
