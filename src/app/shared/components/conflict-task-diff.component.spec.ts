import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { ConflictTaskDiffComponent, getSelectableConflictTaskIds } from './conflict-task-diff.component';
import type { Task } from '../../../models';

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
    createdDate: overrides.createdDate ?? '2026-03-30T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-03-30T00:00:00.000Z',
    displayId: overrides.displayId ?? 'A',
    hasIncompleteTask: overrides.hasIncompleteTask ?? false,
    ...overrides,
  };
}

describe('ConflictTaskDiffComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('应把布局和停泊差异标记为 modified，避免系统建议与列表显示脱节', async () => {
    await TestBed.configureTestingModule({ imports: [ConflictTaskDiffComponent] }).compileComponents();
    const fixture = TestBed.createComponent(ConflictTaskDiffComponent);
    const component = fixture.componentInstance;
    const localTask = createTask({
      id: 'task-1',
      x: 10,
      y: 20,
      stage: 1,
      order: 1,
      parentId: 'parent-local',
      rank: 1000,
      wait_minutes: 5,
      attachments: [{ id: 'att-local', name: 'local.txt' }] as Task['attachments'],
      parkingMeta: { state: 'parked', pinned: false, parkedAt: null, lastVisitedAt: null, contextSnapshot: null, reminder: null },
    });
    const remoteTask = createTask({
      id: 'task-1',
      x: 40,
      y: 80,
      stage: 2,
      order: 5,
      parentId: 'parent-remote',
      rank: 2000,
      wait_minutes: 15,
      attachments: [{ id: 'att-remote', name: 'remote.txt' }] as Task['attachments'],
      parkingMeta: { state: 'parked', pinned: true, parkedAt: null, lastVisitedAt: null, contextSnapshot: null, reminder: null },
    });

    Object.assign(component, {
      localTasks: () => [localTask],
      remoteTasks: () => [remoteTask],
      selectable: () => false,
      recommendations: () => [],
    });

    const diff = component.allDiffs()[0];
    expect(diff.status).toBe('modified');
    expect(diff.fieldDiffs.map(item => item.field)).toEqual(
      expect.arrayContaining(['x', 'y', 'stage', 'order', 'parentId', 'rank', 'wait_minutes', 'attachments', 'parkingMeta'])
    );
  });


  it('默认不替用户选择版本，必须完成全部任务选择后才能应用', async () => {
    await TestBed.configureTestingModule({ imports: [ConflictTaskDiffComponent] }).compileComponents();
    const fixture = TestBed.createComponent(ConflictTaskDiffComponent);
    const component = fixture.componentInstance;
    Object.assign(component, {
      localTasks: () => [
        createTask({ id: 'task-choice-a', title: '任务 A', content: 'A 本地' }),
        createTask({ id: 'task-choice-b', title: '任务 B', content: 'B 本地' }),
      ],
      remoteTasks: () => [
        createTask({ id: 'task-choice-a', title: '任务 A', content: 'A 云端' }),
        createTask({ id: 'task-choice-b', title: '任务 B', content: 'B 云端' }),
      ],
      selectable: () => true,
      applyEnabled: () => true,
      pendingSelectionCount: () => 0,
      recommendations: () => [],
    });
    fixture.detectChanges();
    const selections: Array<Map<string, 'local' | 'remote'>> = [];
    const applySpy = vi.fn();
    component.selectionChange.subscribe(value => selections.push(value));
    component.applySelection.subscribe(applySpy);

    const summary = fixture.nativeElement.querySelector('[data-testid="conflict-selection-summary"]') as HTMLElement;
    const firstButton = fixture.nativeElement.querySelector('[data-testid="conflict-task-resolution-task-choice-a-local"]') as HTMLButtonElement;
    const secondButton = fixture.nativeElement.querySelector('[data-testid="conflict-task-resolution-task-choice-b-local"]') as HTMLButtonElement;
    const applyButton = fixture.nativeElement.querySelector('[data-testid="conflict-apply-selective"]') as HTMLButtonElement;
    expect(summary.textContent).toContain('已选择 0 / 2 项');
    expect((Array.from(fixture.nativeElement.querySelectorAll('button')) as HTMLButtonElement[]).some(button => button.textContent?.includes('仅本地 0'))).toBe(false);
    expect(firstButton.getAttribute('aria-pressed')).toBe('false');
    expect(secondButton.getAttribute('aria-pressed')).toBe('false');
    expect(applyButton.disabled).toBe(true);

    firstButton.click();
    fixture.detectChanges();
    expect(selections.at(-1)?.get('task-choice-a')).toBe('local');
    expect(summary.textContent).toContain('已选择 1 / 2 项');
    expect(firstButton.getAttribute('aria-pressed')).toBe('true');
    expect(applyButton.disabled).toBe(true);

    secondButton.click();
    fixture.detectChanges();
    expect(selections.at(-1)?.get('task-choice-b')).toBe('local');
    expect(summary.textContent).toContain('已选择 2 / 2 项');
    expect(applyButton.disabled).toBe(false);

    applyButton.click();
    expect(applySpy).toHaveBeenCalledOnce();
  });

  it('导出的待选任务 ID 与界面差异算法一致', () => {
    const sameLocal = createTask({ id: 'same', content: '一致' });
    const sameRemote = createTask({ id: 'same', content: '一致' });
    const changedLocal = createTask({ id: 'changed', content: '本地', x: 1 });
    const changedRemote = createTask({ id: 'changed', content: '本地', x: 2 });
    const localOnly = createTask({ id: 'local-only', content: '仅本地' });

    expect(getSelectableConflictTaskIds(
      [sameLocal, changedLocal, localOnly],
      [sameRemote, changedRemote],
    )).toEqual(['changed', 'local-only']);
  });

  it('冲突身份变化后清空旧选择并重新要求确认', async () => {
    await TestBed.configureTestingModule({ imports: [ConflictTaskDiffComponent] }).compileComponents();
    const fixture = TestBed.createComponent(ConflictTaskDiffComponent);
    const component = fixture.componentInstance;
    const conflictKey = signal('identity-v1');
    Object.assign(component, {
      localTasks: () => [createTask({ id: 'task-a', content: 'A 本地' }), createTask({ id: 'task-b', content: 'B 本地' })],
      remoteTasks: () => [createTask({ id: 'task-a', content: 'A 云端' }), createTask({ id: 'task-b', content: 'B 云端' })],
      selectable: () => true,
      applyEnabled: () => true,
      pendingSelectionCount: () => 0,
      recommendations: () => [],
      conflictKey,
    });
    fixture.detectChanges();
    TestBed.flushEffects();

    fixture.nativeElement.querySelectorAll('button').forEach((button: HTMLButtonElement) => {
      if (button.textContent?.includes('全部保留本地')) button.click();
    });
    fixture.detectChanges();
    expect(component.resolvedCount()).toBe(2);

    conflictKey.set('identity-v2');
    TestBed.flushEffects();
    fixture.detectChanges();

    expect(component.resolvedCount()).toBe(0);
    expect((fixture.nativeElement.querySelector('[data-testid="conflict-apply-selective"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('counts parent-owned connection choices with task choices in the footer', async () => {
    await TestBed.configureTestingModule({ imports: [ConflictTaskDiffComponent] }).compileComponents();
    const fixture = TestBed.createComponent(ConflictTaskDiffComponent);
    const component = fixture.componentInstance;
    Object.assign(component, {
      localTasks: () => [createTask({ id: 'task-count', content: 'local' })],
      remoteTasks: () => [createTask({ id: 'task-count', content: 'remote' })],
      selectable: () => true,
      applyEnabled: () => false,
      pendingSelectionCount: () => 1,
      additionalChoiceCount: () => 1,
      additionalSelectedCount: () => 0,
    });
    fixture.detectChanges();
    expect(component.totalChoiceCount()).toBe(2);
    expect(component.totalSelectedCount()).toBe(0);
    expect(fixture.nativeElement.querySelector('[data-testid=conflict-selection-summary]').textContent).toContain('0');
    expect(fixture.nativeElement.querySelector('[data-testid=conflict-selection-summary]').textContent).toContain('2');
  });

  it('matches the phone task cards and exposes filter/footer visibility inputs', async () => {
    await TestBed.configureTestingModule({ imports: [ConflictTaskDiffComponent] }).compileComponents();
    const fixture = TestBed.createComponent(ConflictTaskDiffComponent);
    Object.assign(fixture.componentInstance, {
      localTasks: () => [createTask({ id: 'task-size', title: '阶段 1：环境搭建', content: '本地' })],
      remoteTasks: () => [createTask({ id: 'task-size', title: '阶段 1：环境搭建', content: '云端' })],
      selectable: () => true,
      applyEnabled: () => true,
      pendingSelectionCount: () => 0,
      recommendations: () => [],
      showFilters: () => true,
      showFooter: () => true,
    });
    fixture.detectChanges();

    const section = fixture.nativeElement.querySelector('section') as HTMLElement;
    const card = fixture.nativeElement.querySelector('.task-card') as HTMLElement;
    const choice = fixture.nativeElement.querySelector('.choice-button') as HTMLButtonElement;
    const apply = fixture.nativeElement.querySelector('.apply-button') as HTMLButtonElement;
    expect(section.classList.contains('conflict-task-first')).toBe(true);
    expect(section.querySelector('.task-scroll')).not.toBeNull();
    expect(card).not.toBeNull();
    expect(choice).not.toBeNull();
    expect(apply).not.toBeNull();
    expect((fixture.nativeElement.querySelector('.task-title') as HTMLElement).textContent).toContain('阶段 1：环境搭建');
    expect(fixture.nativeElement.querySelector('.filter-rail')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-selection-summary"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.sticky')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('批量选择');

    const css = Array.from(document.querySelectorAll('style')).map(style => style.textContent || '').join('\n');
    expect(css).toContain('--accent: var(--theme-primary');
    expect(css).toContain('font-family: inherit');
    expect(css).toContain('border-radius: 12px');
    expect(css).toContain('min-height: 46px');
    expect(css).toContain('min-height: 48px');
    expect(css).toContain('border-radius: 8px');

    expect(fixture.componentInstance.showFilters()).toBe(true);
    expect(fixture.componentInstance.showFooter()).toBe(true);
  });

  it('结构相同的 parkingMeta 不应被误判为差异', async () => {
    await TestBed.configureTestingModule({ imports: [ConflictTaskDiffComponent] }).compileComponents();
    const fixture = TestBed.createComponent(ConflictTaskDiffComponent);
    const component = fixture.componentInstance;
    const localTask = createTask({
      id: 'task-1',
      parkingMeta: { state: 'parked', pinned: true, parkedAt: null, lastVisitedAt: null, contextSnapshot: null, reminder: { reminderAt: '2026-04-04T12:00:00.000Z', snoozeCount: 0, maxSnoozeCount: 5 } },
    });
    const remoteTask = createTask({
      id: 'task-1',
      parkingMeta: { state: 'parked', pinned: true, parkedAt: null, lastVisitedAt: null, contextSnapshot: null, reminder: { reminderAt: '2026-04-04T12:00:00.000Z', snoozeCount: 0, maxSnoozeCount: 5 } },
    });

    Object.assign(component, {
      localTasks: () => [localTask],
      remoteTasks: () => [remoteTask],
      selectable: () => false,
      recommendations: () => [],
    });

    const diff = component.allDiffs()[0];
    expect(diff.status).toBe('same');
    expect(diff.fieldDiffs).toHaveLength(0);
  });
});