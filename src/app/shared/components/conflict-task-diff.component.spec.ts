import { signal } from '@angular/core';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

type Rgb = readonly [number, number, number];
type ThemeName = 'default' | 'ocean' | 'forest' | 'sunset' | 'lavender';
type ThemeMode = 'light' | 'dark';

const CONTRAST_MIN = 4.5;
const THEME_NAMES: readonly ThemeName[] = ['default', 'ocean', 'forest', 'sunset', 'lavender'];
const readRepoFile = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');
const escapeSelector = (selector: string): string => selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function ruleDeclarations(source: string, selector: string): string {
  const pattern = new RegExp(`(?:^|\\n)\\s*${escapeSelector(selector)}\\s*\\{([^{}]*)\\}`, 'gu');
  const matches = [...source.matchAll(pattern)];
  if (matches.length === 0) throw new Error(`Missing CSS rule: ${selector}`);
  return matches.map(match => match[1]).join('\n');
}

function ruleVariables(source: string, selector: string): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const match of ruleDeclarations(source, selector).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)) {
    variables[match[1]] = match[2].trim();
  }
  return variables;
}

function themeVariables(styles: string, mode: ThemeMode, theme: ThemeName): Record<string, string> {
  const baseSelector = mode === 'dark' ? '[data-color-mode="dark"]' : ':root';
  const themeSelector = theme === 'default'
    ? baseSelector
    : mode === 'dark'
      ? `[data-color-mode="dark"][data-theme="${theme}"]`
      : `[data-theme="${theme}"]`;
  return {
    ...ruleVariables(styles, baseSelector),
    ...ruleVariables(styles, themeSelector),
  };
}

function parseHexColor(value: string): Rgb {
  const hex = value.trim().replace(/^#/u, '');
  const expanded = hex.length === 3 ? [...hex].map(char => char + char).join('') : hex;
  if (!/^[0-9a-f]{6}$/iu.test(expanded)) throw new Error(`Expected a hex color, received: ${value}`);
  return [
    Number.parseInt(expanded.slice(0, 2), 16),
    Number.parseInt(expanded.slice(2, 4), 16),
    Number.parseInt(expanded.slice(4, 6), 16),
  ];
}

function mixColor(first: Rgb, second: Rgb, firstWeight: number): Rgb {
  return [
    Math.round(first[0] * firstWeight + second[0] * (1 - firstWeight)),
    Math.round(first[1] * firstWeight + second[1] * (1 - firstWeight)),
    Math.round(first[2] * firstWeight + second[2] * (1 - firstWeight)),
  ];
}

function relativeLuminance(color: Rgb): number {
  const channels = color.map(channel => {
    const normalized = channel / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(first: Rgb, second: Rgb): number {
  const lighter = Math.max(relativeLuminance(first), relativeLuminance(second));
  const darker = Math.min(relativeLuminance(first), relativeLuminance(second));
  return (lighter + 0.05) / (darker + 0.05);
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

  it('refresh uses only parent-validated choices and keeps the task DOM mounted', async () => {
    await TestBed.configureTestingModule({ imports: [ConflictTaskDiffComponent] }).compileComponents();
    const fixture = TestBed.createComponent(ConflictTaskDiffComponent);
    const key = signal('round-1');
    const choices = signal<Map<string, 'local' | 'remote'> | undefined>(undefined);
    Object.assign(fixture.componentInstance, {
      localTasks: () => [createTask({ id: 'task-a', content: 'local' })],
      remoteTasks: () => [createTask({ id: 'task-a', content: 'remote' })],
      selectable: () => true, conflictKey: key, selectedResolutions: choices,
    });
    fixture.detectChanges();
    TestBed.flushEffects();
    fixture.componentInstance.setResolution('task-a', 'local');
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('[data-testid="conflict-task-resolution-task-a-local"]');
    expect(row).toBeTruthy();
    key.set('round-2');
    choices.set(new Map([['task-a', 'local']]));
    TestBed.flushEffects();
    fixture.detectChanges();
    expect(fixture.componentInstance.getResolution('task-a')).toBe('local');
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-task-resolution-task-a-local"]')).toBe(row);
    key.set('round-3');
    choices.set(undefined);
    TestBed.flushEffects();
    fixture.detectChanges();
    expect(fixture.componentInstance.getResolution('task-a')).toBeUndefined();
    fixture.destroy();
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

  it('uses compact flat task rows and exposes filter/footer visibility inputs', async () => {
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
    expect(fixture.nativeElement.querySelector('.expand-button .expand-icon')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.filter-rail')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="conflict-selection-summary"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.sticky')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('批量选择');

    const css = Array.from(document.querySelectorAll('style')).map(style => style.textContent || '').join('\n');
    expect(css).toContain('--accent: var(--theme-primary');
    expect(css).toContain('font-family: inherit');
    expect(css).toContain('--control-h: 36px');
    expect(css).toContain('overflow: visible');
    expect(css).toContain('border-radius: 0');
    expect(css).toContain('min-height: var(--control-h)');
    expect(css).toContain('min-height: 40px');
    expect(css).not.toContain('min-height: 46px');
    expect(css).not.toContain('min-height: 48px');

    expect(fixture.componentInstance.showFilters()).toBe(true);
    expect(fixture.componentInstance.showFooter()).toBe(true);
  });

  it('keeps the conflict surface flat, low-chroma and single-scroll at phone width', () => {
    const dashboardStyles = readRepoFile('src/app/shared/modals/dashboard-modal.component.css');
    const dashboardTemplate = readRepoFile('src/app/shared/modals/dashboard-modal.component.html');
    const taskStyles = readRepoFile('src/app/shared/components/conflict-task-diff.component.ts');
    const conflictStart = dashboardTemplate.indexOf('<!-- ========== Tab: 冲突解决 ========== -->');
    const queueStart = dashboardTemplate.indexOf('<!-- ========== Tab: 操作队列 ========== -->');
    expect(conflictStart).toBeGreaterThanOrEqual(0);
    expect(queueStart).toBeGreaterThan(conflictStart);
    const conflictTemplate = dashboardTemplate.slice(conflictStart, queueStart);
    expect(conflictTemplate).not.toMatch(/\b(?:bg|border|text)-(?:amber|red|teal|indigo)-/u);
    expect(conflictTemplate).toContain('conflict-action-grid--four');
    expect(conflictTemplate).toContain('class="conflict-notice conflict-notice--warning"');
    expect(dashboardStyles).toContain('--control-h:36px');
    expect(dashboardStyles).toContain('max-width:420px');
    expect(dashboardStyles).toContain('@media (max-width:420px)');
    expect(dashboardStyles).toContain('border-left-color:var(--warning-text)');
    expect(dashboardStyles).not.toMatch(/\.conflict-design[^{]*\{[^}]*background:(?:amber|red|orange)/iu);
    expect(taskStyles).toContain('--control-h: 36px');
    expect(taskStyles).toContain('.task-scroll { overflow: visible; }');
    expect(taskStyles).not.toContain('overflow-y: auto');
    expect(taskStyles).not.toContain('overflow-x: auto');
    expect(taskStyles).toContain('border-radius: 0;');
    expect(taskStyles).toContain('font-weight: 500;');
  });
  it('keeps themed action and selected labels readable across five themes in both color modes', () => {
    const globalStyles = readRepoFile('src/styles.css');
    const taskStyles = readRepoFile('src/app/shared/components/conflict-task-diff.component.ts');
    const modalStyles = readRepoFile('src/app/shared/modals/conflict-modal.component.ts');
    const dashboardStyles = readRepoFile('src/app/shared/modals/dashboard-modal.component.css');
    const actionRules = [
      ruleDeclarations(taskStyles, '.apply-button'),
      ruleDeclarations(modalStyles, '.conflict-modal-accent'),
      ruleDeclarations(dashboardStyles, '.conflict-apply'),
    ];
    const actionMixWeights = actionRules.map(rule => {
      const match = /color-mix\(in srgb,\s*var\(--accent\)\s+(\d+)%,\s*#000\)/u.exec(rule);
      expect(match, `Missing action color-mix declaration in: ${rule}`).not.toBeNull();
      return Number(match![1]) / 100;
    });
    expect(actionMixWeights).toEqual([0.55, 0.55, 0.55]);
    for (const rule of actionRules) expect(rule).toMatch(/color:\s*#fff/iu);

    const hostVariables = ruleVariables(taskStyles, ':host');
    expect(hostVariables['--local-soft']).toContain('var(--theme-primary-light');
    expect(hostVariables['--remote-soft']).toContain('var(--theme-accent');
    expect(hostVariables['--remote-soft']).toContain('var(--theme-card-bg');
    const remoteMixWeight = Number(/(\d+)%/u.exec(hostVariables['--remote-soft'] ?? '')?.[1]) / 100;
    expect(remoteMixWeight).toBe(0.12);
    for (const selector of ['.local-choice.is-selected', '.remote-choice.is-selected']) {
      expect(ruleDeclarations(taskStyles, selector)).toMatch(/color:\s*var\(--theme-text-dark,\s*var\(--ink\)\)/u);
    }

    const dangerRule = ruleDeclarations(
      dashboardStyles,
      '.conflict-utility [data-testid="conflict-project-local"], .conflict-utility [data-testid="conflict-project-remote"]',
    );
    expect(dangerRule).toMatch(/color:\s*var\(--danger-text/iu);
    const lightDanger = ruleVariables(dashboardStyles, '.dashboard-panel')['--danger-text'];
    const darkDanger = ruleVariables(
      dashboardStyles,
      ':host-context([data-color-mode="dark"]) .dashboard-panel',
    )['--danger-text'];
    expect(lightDanger).toBeTruthy();
    expect(darkDanger).toBeTruthy();

    const failures: Array<Record<string, string | number>> = [];
    for (const mode of ['light', 'dark'] as const) {
      for (const theme of THEME_NAMES) {
        const variables = themeVariables(globalStyles, mode, theme);
        const primary = variables['--theme-primary'];
        const primaryLight = variables['--theme-primary-light'];
        const accent = variables['--theme-accent'];
        const card = variables['--theme-card-bg'];
        const textDark = variables['--theme-text-dark'];
        expect(primary && primaryLight && accent && card && textDark, `${mode}/${theme} theme tokens`).toBeTruthy();

        const actionBackground = mixColor(parseHexColor(primary), parseHexColor('#000'), actionMixWeights[0]);
        const remoteBackground = mixColor(parseHexColor(accent), parseHexColor(card), remoteMixWeight);
        const dangerText = parseHexColor(mode === 'dark' ? darkDanger : lightDanger);
        const measurements = {
          action: contrastRatio(actionBackground, parseHexColor('#fff')),
          localSelected: contrastRatio(parseHexColor(textDark), parseHexColor(primaryLight)),
          remoteSelected: contrastRatio(parseHexColor(textDark), remoteBackground),
          dangerText: contrastRatio(dangerText, parseHexColor(card)),
        };
        for (const [surface, ratio] of Object.entries(measurements)) {
          if (ratio < CONTRAST_MIN) failures.push({ mode, theme, surface, ratio: Number(ratio.toFixed(2)) });
        }
      }
    }
    expect(failures).toEqual([]);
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

  it('创建、完成、删除与恢复元数据差异会显示为可裁决字段，不再误报一致', async () => {
    await TestBed.configureTestingModule({ imports: [ConflictTaskDiffComponent] }).compileComponents();
    const fixture = TestBed.createComponent(ConflictTaskDiffComponent);
    const component = fixture.componentInstance;
    const localTask = createTask({
      id: 'task-hidden',
      title: '同一任务',
      createdDate: '2026-03-30T00:00:00.000Z',
    });
    const remoteTask = createTask({
      id: 'task-hidden',
      title: '同一任务',
      createdDate: '2026-03-30T00:00:04.000Z',
      completedAt: '2026-03-30T00:05:00.000Z',
      deletedAt: '2026-03-30T00:06:00.000Z',
      deletedMeta: { parentId: null, stage: 1, order: 2, rank: 3000, x: 3, y: 4 },
      deletedConnections: [{
        id: 'conn-hidden', source: 'task-hidden', target: 'task-peer', title: '删除连接',
        description: '', updatedAt: '2026-03-30T00:06:00.000Z',
      }],
    });

    Object.assign(component, {
      localTasks: () => [localTask],
      remoteTasks: () => [remoteTask],
      selectable: () => true,
      applyEnabled: () => true,
      pendingSelectionCount: () => 0,
      recommendations: () => [],
    });
    fixture.detectChanges();

    const diff = component.allDiffs()[0];
    expect(diff.status).toBe('modified');
    expect(diff.fieldDiffs.map(item => item.field)).toEqual(expect.arrayContaining([
      'createdDate', 'completedAt', 'deletedAt', 'deletedMeta', 'deletedConnections',
    ]));
    expect(diff.fieldDiffs.find(item => item.field === 'createdDate')?.label).toBe('创建时间');
    expect(diff.fieldDiffs.find(item => item.field === 'deletedMeta')?.label).toBe('删除恢复位置');
    expect(diff.fieldDiffs.find(item => item.field === 'deletedConnections')?.label).toBe('删除连接记录');
    expect(getSelectableConflictTaskIds([localTask], [remoteTask])).toEqual(['task-hidden']);
    expect(component.selectableDiffCount()).toBe(1);
  });

  it('仅同步和派生元数据不同时保持“一致”，不制造假差异', () => {
    const localTask = createTask({
      id: 'task-sync-meta',
      updatedAt: '2026-03-30T00:00:00.000Z',
      displayId: 'A',
      hasIncompleteTask: false,
    });
    const remoteTask = createTask({
      id: 'task-sync-meta',
      updatedAt: '2026-03-30T00:10:00.000Z',
      displayId: 'B',
      hasIncompleteTask: true,
      structureRevision: '7',
      shortId: 'NF-XYZ',
    });

    expect(getSelectableConflictTaskIds([localTask], [remoteTask])).toEqual([]);
  });
});