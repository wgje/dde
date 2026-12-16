import { Component, computed, effect, HostBinding, input, output, signal, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Task } from '../../../models';
import type { TaskResolutionRecommendation } from '../../../services/conflict-auto-resolver.service';

/** 单个字段的差异描述 */
export interface FieldDiff {
  field: string;
  label: string;
  localValue: string;
  remoteValue: string;
}

/** 增强的任务差异条目，包含字段级差异和系统推荐 */
export interface TaskDiffItem {
  id: string;
  title: string;
  inLocal: boolean;
  inRemote: boolean;
  status: 'same' | 'modified' | 'local-only' | 'remote-only';
  fieldDiffs: FieldDiff[];
  /** 用户为此任务选择的保留策略（仅 selectable 模式） */
  resolution: 'local' | 'remote' | 'auto';
  /** 系统自动解决推荐（来自 ConflictAutoResolverService） */
  recommendation?: TaskResolutionRecommendation;
}

/** 用户对每个任务的保留选择映射 */
export type TaskResolutionMap = Map<string, 'local' | 'remote'>;

type FilterType = 'all' | 'modified' | 'local-only' | 'remote-only';

type ConflictTaskField = {
  key: keyof Task;
  label: string;
  format?: (value: unknown) => string;
};

function truncateConflictText(text: string, maxLen: number): string {
  return text.length > maxLen ? text.slice(0, maxLen) + '…' : text;
}

function formatConflictStatus(status: string): string {
  const map: Record<string, string> = { open: '待办', in_progress: '进行中', done: '已完成', closed: '关闭' };
  return map[status] || status;
}

function formatConflictPriority(priority: string): string {
  const map: Record<string, string> = { low: '低', medium: '中', high: '高', urgent: '紧急' };
  return map[priority] || priority;
}

function formatConflictJson(value: unknown): string {
  if (value == null) return '';
  try {
    return truncateConflictText(JSON.stringify(value), 120);
  } catch {
    return String(value);
  }
}

function formatConflictAttachments(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return '';
  return value
    .map(item => {
      if (typeof item !== 'object' || item === null) return String(item);
      const attachment = item as { name?: string; id?: string; url?: string };
      return attachment.name || attachment.id || attachment.url || '附件';
    })
    .join(', ');
}

const CONFLICT_TASK_FIELDS: ConflictTaskField[] = [
  { key: 'title', label: '标题' },
  { key: 'content', label: '内容', format: v => truncateConflictText(String(v || ''), 120) },
  { key: 'status', label: '状态', format: v => formatConflictStatus(String(v || '')) },
  { key: 'priority', label: '优先级', format: v => formatConflictPriority(String(v || '')) },
  { key: 'dueDate', label: '截止日期' },
  { key: 'tags', label: '标签', format: v => (v as string[] || []).join(', ') },
  { key: 'expected_minutes', label: '预估耗时', format: v => v ? `${v} 分钟` : '' },
  { key: 'cognitive_load', label: '认知负荷', format: v => v === 'high' ? '高' : v === 'low' ? '低' : '' },
  { key: 'wait_minutes', label: '等待时间', format: v => v ? `${v} 分钟` : '' },
  { key: 'attachments', label: '附件', format: v => formatConflictAttachments(v) },
  { key: 'parkingMeta', label: '停泊状态', format: v => formatConflictJson(v) },
  { key: 'attentionMeta', label: '任务僚机', format: v => formatConflictJson(v) },
  { key: 'stage', label: '阶段', format: v => String(v ?? '') },
  { key: 'order', label: '排序', format: v => String(v ?? '') },
  { key: 'parentId', label: '父任务', format: v => String(v ?? '') },
  { key: 'rank', label: '层级排序', format: v => String(v ?? '') },
  { key: 'x', label: 'X坐标', format: v => String(v ?? '') },
  { key: 'y', label: 'Y坐标', format: v => String(v ?? '') },
];

function conflictFieldEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (Array.isArray(a) && Array.isArray(b)) return JSON.stringify(a) === JSON.stringify(b);
  if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

function compareConflictTaskFields(local: Task, remote: Task): FieldDiff[] {
  const diffs: FieldDiff[] = [];
  for (const field of CONFLICT_TASK_FIELDS) {
    const localValue = local[field.key];
    const remoteValue = remote[field.key];
    if (conflictFieldEqual(localValue, remoteValue)) continue;
    const format = field.format ?? (value => String(value ?? ''));
    diffs.push({
      field: field.key,
      label: field.label,
      localValue: format(localValue),
      remoteValue: format(remoteValue),
    });
  }
  return diffs;
}

/**
 * 选择模式下必须由用户明确裁决的任务 ID。只有一侧存在的任务同样需要选择。
 * 该函数与组件差异列表复用同一字段比较，供上层校验是否存在未选择项。
 */
export function getSelectableConflictTaskIds(localTasks: Task[], remoteTasks: Task[]): string[] {
  const localById = new Map(localTasks.map(task => [task.id, task]));
  const remoteById = new Map(remoteTasks.map(task => [task.id, task]));
  const ids = new Set<string>([...localById.keys(), ...remoteById.keys()]);
  return [...ids].filter(id => {
    const local = localById.get(id);
    const remote = remoteById.get(id);
    if (!local || !remote) return true;
    return compareConflictTaskFields(local, remote).length > 0;
  });
}

/**
 * 冲突任务差异对比组件
 * 展示字段级差异、支持逐任务展开详情和选择性保留
 */
@Component({
  selector: 'app-conflict-task-diff',
  standalone: true,
  imports: [CommonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host {
      --paper: var(--theme-bg, #F9F8F6);
      --surface: var(--theme-card-bg, #FFFFFF);
      --surface-2: color-mix(in srgb, var(--theme-bg, #F9F8F6) 70%, var(--theme-card-bg, #FFFFFF));
      --ink: var(--theme-text-dark, #292524);
      --muted: var(--theme-text, #57534e);
      --line: var(--theme-border, #e7e5e4);
      --line-strong: color-mix(in srgb, var(--theme-border, #e7e5e4) 72%, var(--theme-text, #57534e));
      --local: var(--theme-primary, #4f46e5);
      --local-soft: var(--theme-primary-light, #eef2ff);
      --remote: var(--theme-accent, #0d9488);
      --remote-soft: color-mix(in srgb, var(--theme-accent, #0d9488) 12%, var(--theme-card-bg, #FFFFFF));
      --accent: var(--theme-primary, #4f46e5);
      --focus: var(--theme-primary, #4f46e5);
      --control-h: 36px;
      display: block;
      min-height: 0;
      flex: none;
      color: var(--ink);
      font-family: inherit;
      line-height: 1.45;
    }
    *, *::before, *::after { box-sizing: border-box; }
    button, summary { font: inherit; }
    button { min-height: var(--control-h); cursor: pointer; }
    button:focus-visible, summary:focus-visible {
      outline: 2px solid color-mix(in srgb, var(--focus) 44%, transparent);
      outline-offset: 2px;
    }
    .conflict-task-first { display: block; width: 100%; }
    .filter-rail { display: flex; flex-wrap: wrap; gap: 6px; padding-bottom: 2px; }
    .filter-button {
      flex: none;
      min-height: var(--control-h);
      padding: 0 12px;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: transparent;
      color: var(--muted);
      font-size: 13px;
      font-weight: 400;
    }
    .filter-button.is-active {
      border-color: color-mix(in srgb, var(--accent) 44%, var(--line));
      background: color-mix(in srgb, var(--accent) 7%, var(--surface));
      color: var(--ink);
      font-weight: 500;
    }
    .bulk-panel { border-block: 1px solid var(--line); background: transparent; }
    .bulk-summary {
      display: flex;
      min-height: 38px;
      cursor: pointer;
      align-items: center;
      justify-content: space-between;
      padding: 0;
      color: var(--muted);
      font-size: 13px;
      font-weight: 400;
      list-style: none;
    }
    .bulk-summary::-webkit-details-marker { display: none; }
    .bulk-summary::after { content: '＋'; color: var(--muted); font-size: 16px; line-height: 1; }
    .bulk-panel[open] > .bulk-summary::after { content: '−'; }
    .bulk-content {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      padding: 0 0 10px;
    }
    .bulk-action {
      min-height: var(--control-h);
      padding: 5px 10px;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: var(--surface);
      color: var(--ink);
      font-size: 13px;
      font-weight: 500;
    }
    .bulk-action:hover { background: var(--surface-2); }
    .tasks-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin: 8px 0 2px;
    }
    .tasks-head h3 { margin: 0; font-size: 14px; font-weight: 500; line-height: 1.35; }
    .tasks-head span { color: var(--muted); font-size: 12px; }
    .task-scroll { overflow: visible; }
    .task-list { display: block; }
    .task-card {
      border: 0;
      border-top: 1px solid var(--line);
      border-radius: 0;
      background: transparent;
      overflow: visible;
    }
    .task-head {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 10px 0 6px;
    }
    .task-copy { min-width: 0; flex: 1; }
    .task-title {
      margin: 0;
      color: var(--ink);
      font-size: 14px;
      font-weight: 500;
      line-height: 1.45;
      overflow-wrap: anywhere;
    }
    .task-state { margin: 2px 0 0; color: var(--muted); font-size: 12px; line-height: 1.4; }
    .expand-button {
      flex: none;
      display: grid;
      place-items: center;
      width: 36px;
      min-width: 36px;
      height: 36px;
      padding: 0;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--muted);
    }
    .expand-button:hover { background: var(--surface-2); color: var(--ink); }
    .expand-icon { width: 16px; height: 16px; transition: transform .15s ease; }
    .expand-icon.is-expanded { transform: rotate(180deg); }
    .choice-row { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 0 0 10px; }
    .choice-button {
      min-height: var(--control-h);
      padding: 5px 10px;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: transparent;
      color: var(--ink);
      font-size: 13px;
      font-weight: 500;
      transition: background .15s ease, border-color .15s ease;
    }
    .choice-button:hover:not(:disabled) { background: var(--surface-2); }
    .local-choice.is-selected {
      border-color: color-mix(in srgb, var(--local) 62%, var(--line));
      background: var(--local-soft);
      color: var(--theme-text-dark, var(--ink));
    }
    .remote-choice.is-selected {
      border-color: color-mix(in srgb, var(--remote) 62%, var(--line));
      background: var(--remote-soft);
      color: var(--theme-text-dark, var(--ink));
    }
    .choice-button:disabled { cursor: not-allowed; opacity: .55; }
    .task-details {
      display: grid;
      gap: 10px;
      border-top: 1px solid var(--line);
      background: transparent;
      padding: 9px 0 12px;
    }
    .recommendation-line { margin: 0; color: var(--muted); font-size: 13px; }
    .reasoning { background: transparent; }
    .reasoning summary {
      display: flex;
      min-height: 36px;
      cursor: pointer;
      align-items: center;
      justify-content: space-between;
      padding: 0;
      color: var(--muted);
      font-size: 13px;
      font-weight: 400;
      list-style: none;
    }
    .reasoning summary::-webkit-details-marker { display: none; }
    .reasoning summary::after { content: '＋'; color: var(--muted); font-size: 16px; line-height: 1; }
    .reasoning[open] > summary::after { content: '−'; }
    .reasoning ol { margin: 0; padding: 0 0 8px 20px; color: var(--muted); font-size: 13px; line-height: 1.5; }
    .field-diffs { display: grid; gap: 10px; }
    .field-diff { display: grid; gap: 3px; }
    .field-name { color: var(--muted); font-size: 13px; }
    .value-pair { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .value {
      min-width: 0;
      border-left: 2px solid var(--local);
      padding: 2px 8px;
      color: var(--ink);
      font-size: 13px;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    .value.remote { border-left-color: var(--remote); }
    .value small { display: block; margin-bottom: 2px; color: var(--muted); font-size: 12px; font-weight: 500; }
    .empty-state { padding: 24px 0; color: var(--muted); text-align: center; font-size: 13px; }
    .conflict-footer {
      border-top: 1px solid var(--line);
      background: transparent;
      padding: 10px 0 2px;
    }
    .selection-summary {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 6px;
      color: var(--muted);
      font-size: 13px;
    }
    .selection-summary strong { color: var(--ink); font-weight: 500; }
    .apply-button {
      width: 100%;
      min-height: 40px;
      padding: 7px 12px;
      border: 0;
      border-radius: 8px;
      background: color-mix(in srgb, var(--accent) 55%, #000);
      color: #fff;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
    }
    .apply-button:disabled {
      cursor: not-allowed;
      background: color-mix(in srgb, var(--muted) 28%, var(--surface));
      color: var(--muted);
    }
    @media (max-width: 360px) {
      .value-pair { grid-template-columns: 1fr; }
    }
  `],  template: `
    <section class="conflict-task-first" aria-label="冲突任务">
      @if (showFilters()) {
        <div class="filter-rail" role="group" aria-label="筛选任务">
          @for (f of filters; track f.type) {
            @if (f.type === 'all' || countByStatus(f.type) > 0) {
              <button
                type="button"
                class="filter-button"
                [class.is-active]="activeFilter() === f.type"
                [attr.aria-pressed]="activeFilter() === f.type"
                (click)="activeFilter.set(f.type)">
                {{ f.label }} {{ f.type === 'all' ? allDiffs().length : countByStatus(f.type) }}
              </button>
            }
          }
        </div>
      }

      @if (showFilters() && selectable() && selectableDiffCount() > 1) {
        <details class="bulk-panel">
          <summary class="bulk-summary">批量选择</summary>
          <div class="bulk-content">
            <button type="button" class="bulk-action" (click)="setAllResolutions('local')">全部保留本地</button>
            <button type="button" class="bulk-action" (click)="setAllResolutions('remote')">全部保留云端</button>
          </div>
        </details>
      }

      @if (showFilters() && filteredDiffs().length > 0) {
        <div class="tasks-head">
          <h3>选择保留的版本</h3>
          <span>{{ filteredDiffs().length }} 个任务</span>
        </div>
      }

      <div class="task-scroll">
        <div class="task-list">
          @for (diff of filteredDiffs(); track diff.id) {
            <article class="task-card">
              <div class="task-head">
                <div class="task-copy">
                  <h4 class="task-title">{{ diff.title }}</h4>
                  <p class="task-state">{{ getStatusLabel(diff.status) }}</p>
                </div>
                <button
                  type="button"
                  class="expand-button"
                  [attr.data-testid]="'conflict-task-expand-' + diff.id"
                  [attr.aria-expanded]="isExpanded(diff.id)"
                  [attr.aria-label]="(isExpanded(diff.id) ? '收起 ' : '展开 ') + diff.title + ' 的字段差异'"
                  (click)="toggleExpand(diff.id)">
                  <svg class="expand-icon" [class.is-expanded]="isExpanded(diff.id)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M6 9l6 6 6-6"/></svg>
                </button>
              </div>

              @if (selectable() && diff.status !== 'same') {
                <div class="choice-row" role="group" [attr.aria-label]="diff.title + ' 保留哪个版本'">
                  <button
                    type="button"
                    class="choice-button local-choice"
                    [class.is-selected]="getResolution(diff.id) === 'local'"
                    [attr.data-testid]="'conflict-task-resolution-' + diff.id + '-local'"
                    [attr.aria-pressed]="getResolution(diff.id) === 'local'"
                    (click)="setResolution(diff.id, 'local')">
                    保留本地
                  </button>
                  <button
                    type="button"
                    class="choice-button remote-choice"
                    [class.is-selected]="getResolution(diff.id) === 'remote'"
                    [attr.data-testid]="'conflict-task-resolution-' + diff.id + '-remote'"
                    [attr.aria-pressed]="getResolution(diff.id) === 'remote'"
                    (click)="setResolution(diff.id, 'remote')">
                    保留云端
                  </button>
                </div>
              }

              @if (isExpanded(diff.id)) {
                <div class="task-details">
                  @if (diff.recommendation && diff.status !== 'same') {
                    <p class="recommendation-line">系统倾向：保留{{ diff.recommendation.recommendation === 'local' ? '本地' : '云端' }} · {{ diff.recommendation.reason }}</p>
                    @if (diff.recommendation.reasoning.length > 0) {
                      <details class="reasoning">
                        <summary>判断依据</summary>
                        <ol>
                          @for (step of diff.recommendation.reasoning; track $index) {
                            <li>{{ step }}</li>
                          }
                        </ol>
                      </details>
                    }
                  }

                  @if (diff.status === 'modified') {
                    <div class="field-diffs">
                      @for (fd of diff.fieldDiffs; track fd.field) {
                        <div class="field-diff">
                          <div class="field-name">{{ fd.label }}</div>
                          <div class="value-pair">
                            <div class="value"><small>本地</small>{{ fd.localValue || '(空)' }}</div>
                            <div class="value remote"><small>云端</small>{{ fd.remoteValue || '(空)' }}</div>
                          </div>
                        </div>
                      }
                    </div>
                  }

                  @if (diff.status === 'local-only' || diff.status === 'remote-only') {
                    <div class="field-diffs">
                      @for (fd of diff.fieldDiffs; track fd.field) {
                        <div class="field-diff">
                          <div class="field-name">{{ fd.label }}</div>
                          <div class="value" [class.remote]="diff.status === 'remote-only'">
                            <small>{{ diff.status === 'local-only' ? '本地' : '云端' }}</small>
                            {{ (diff.status === 'local-only' ? fd.localValue : fd.remoteValue) || '(空)' }}
                          </div>
                        </div>
                      }
                    </div>
                  }
                </div>
              }
            </article>
          }

          @if (filteredDiffs().length === 0) {
            <div class="empty-state">{{ activeFilter() === 'all' ? '没有差异数据' : '没有匹配的任务' }}</div>
          }
        </div>
      </div>

      @if (showFooter() && selectable() && (selectableDiffCount() > 0 || pendingSelectionCount() > 0 || applyEnabled())) {
        <footer class="conflict-footer">
          <div class="selection-summary" data-testid="conflict-selection-summary" aria-live="polite">
            @if (totalChoiceCount() > 0) {
              <span>已选择 <strong>{{ totalSelectedCount() }}</strong> / {{ totalChoiceCount() }} 项</span>
            } @else {
              <span>无需选择</span>
            }
            @if (pendingSelectionCount() > 0) {
              <span class="sr-only">还有 {{ pendingSelectionCount() }} 项待选择</span>
            }
          </div>
          <button
            type="button"
            class="apply-button"
            data-testid="conflict-apply-selective"
            (click)="requestApply()"
            [disabled]="!canApply()"
            [title]="canApply() ? '应用逐项选择' : '请先完成所有选择'">
            应用选择
          </button>
        </footer>
      }
    </section>
  `
})
export class ConflictTaskDiffComponent {
  /** 本地任务列表 */
  localTasks = input<Task[]>([]);
  /** 云端任务列表 */
  remoteTasks = input<Task[]>([]);
  /** 是否允许用户逐任务选择保留策略 */
  selectable = input(false);
  /** 系统自动解决推荐列表 */
  recommendations = input<TaskResolutionRecommendation[]>([]);
  /** 冲突身份；变化时清空旧选择，避免把上一次选择应用到新证据。 */
  conflictKey = input('');
  /** 是否已满足应用逐项选择的条件。 */
  applyEnabled = input(false);
  /** Dashboard phone layout can hide the filter rail when the task list is the primary action. */
  showFilters = input(true);
  /** Dashboard renders its own footer outside the scroll region. */
  showFooter = input(true);
  /** 仍需用户确认的高风险项数量。 */
  pendingSelectionCount = input(0);
  /** Additional explicit conflict groups owned by the parent modal, such as connections. */
  additionalChoiceCount = input(0);
  additionalSelectedCount = input(0);

  /** 当用户更改任务保留选择时触发 */
  selectionChange = output<TaskResolutionMap>();
  /** 用户请求应用当前逐项选择。 */
  applySelection = output<void>();

  readonly activeFilter = signal<FilterType>('all');
  /** 存储展开状态的任务 ID */
  private readonly expandedIds = signal<Set<string>>(new Set());
  /** 存储用户逐任务选择的保留策略 */
  private readonly resolutions = signal<Map<string, 'local' | 'remote'>>(new Map());
  /** 存储展开推荐理由的任务 ID */
  private readonly expandedReasoningIds = signal<Set<string>>(new Set());
  private lastConflictKey: string | null = null;

  @HostBinding('class.footer-hidden')
  get footerHidden(): boolean {
    return !this.showFooter();
  }

  constructor() {
    effect(() => {
      const key = this.conflictKey();
      if (this.lastConflictKey === null) {
        this.lastConflictKey = key;
        return;
      }
      if (key === this.lastConflictKey) return;
      this.lastConflictKey = key;
      this.resolutions.set(new Map());
      this.expandedIds.set(new Set());
      this.expandedReasoningIds.set(new Set());
    });
  }

  readonly canApply = computed(() => this.applyEnabled() && (
    this.selectableDiffCount() > 0
      ? this.resolvedCount() === this.selectableDiffCount()
      : this.pendingSelectionCount() === 0
  ));

  /** 推荐映射（快速查找） */
  private readonly recommendationMap = computed(() => {
    const map = new Map<string, TaskResolutionRecommendation>();
    for (const rec of this.recommendations()) {
      map.set(rec.taskId, rec);
    }
    return map;
  });

  readonly filters: { type: FilterType; label: string }[] = [
    { type: 'all', label: '全部' },
    { type: 'modified', label: '有修改' },
    { type: 'local-only', label: '仅本地' },
    { type: 'remote-only', label: '仅云端' },
  ];

  /** 计算所有任务的字段级差异 */
  readonly allDiffs = computed<TaskDiffItem[]>(() => {
    const local = this.localTasks();
    const remote = this.remoteTasks();
    const recMap = this.recommendationMap();

    const localMap = new Map<string, Task>(local.map(t => [t.id, t]));
    const remoteMap = new Map<string, Task>(remote.map(t => [t.id, t]));
    const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()]);

    const diffs: TaskDiffItem[] = [];

    allIds.forEach(id => {
      const lt = localMap.get(id);
      const rt = remoteMap.get(id);
      const rec = recMap.get(id);
      diffs.push(this.buildTaskDiffItem(id, lt, rt, rec));
    });

    // 排序：modified > local-only > remote-only > same
    const order: Record<string, number> = { 'modified': 0, 'local-only': 1, 'remote-only': 2, 'same': 3 };
    return diffs.sort((a, b) => order[a.status] - order[b.status]);
  });

  private buildTaskDiffItem(
    id: string,
    localTask: Task | undefined,
    remoteTask: Task | undefined,
    recommendation?: TaskResolutionRecommendation,
  ): TaskDiffItem {
    if (localTask && remoteTask) {
      const fieldDiffs = this.compareFields(localTask, remoteTask);
      return {
        id,
        title: localTask.title || remoteTask.title || '未命名',
        inLocal: true,
        inRemote: true,
        status: fieldDiffs.length === 0 ? 'same' : 'modified',
        fieldDiffs,
        resolution: 'auto',
        recommendation,
      };
    }

    const existingTask = localTask ?? remoteTask;
    const side = localTask ? 'local' : 'remote';

    return {
      id,
      title: existingTask?.title || '未命名',
      inLocal: !!localTask,
      inRemote: !!remoteTask,
      status: localTask ? 'local-only' : 'remote-only',
      fieldDiffs: existingTask ? this.describeTask(existingTask, side) : [],
      resolution: side,
      recommendation,
    };
  }

  /** 按当前过滤条件筛选 */
  readonly filteredDiffs = computed(() => {
    const filter = this.activeFilter();
    if (filter === 'all') return this.allDiffs();
    return this.allDiffs().filter(d => d.status === filter);
  });

  readonly modifiedCount = computed(() => this.allDiffs().filter(d => d.status === 'modified').length);
  readonly selectableDiffCount = computed(() => this.allDiffs().filter(d => d.status !== 'same').length);
  readonly resolvedCount = computed(() => this.resolutions().size);
  readonly totalChoiceCount = computed(() => this.selectableDiffCount() + this.additionalChoiceCount());
  readonly totalSelectedCount = computed(() => this.resolvedCount() + this.additionalSelectedCount());

  countByStatus(status: FilterType): number {
    return this.allDiffs().filter(d => d.status === status).length;
  }

  toggleExpand(id: string): void {
    this.expandedIds.update(set => {
      const next = new Set(set);
      if (next.has(id)) { next.delete(id); } else { next.add(id); }
      return next;
    });
  }

  isExpanded(id: string): boolean {
    return this.expandedIds().has(id);
  }

  toggleReasoningExpand(id: string): void {
    this.expandedReasoningIds.update(set => {
      const next = new Set(set);
      if (next.has(id)) { next.delete(id); } else { next.add(id); }
      return next;
    });
  }

  isReasoningExpanded(id: string): boolean {
    return this.expandedReasoningIds().has(id);
  }

  getConfidenceLabel(confidence: 'auto' | 'suggest' | 'manual'): string {
    const labels: Record<string, string> = {
      auto: '自动',
      suggest: '建议',
      manual: '需确认',
    };
    return labels[confidence] || confidence;
  }

  setResolution(taskId: string, resolution: 'local' | 'remote'): void {
    this.resolutions.update(map => {
      const next = new Map(map);
      next.set(taskId, resolution);
      return next;
    });
    this.selectionChange.emit(this.resolutions());
  }

  getResolution(taskId: string): 'local' | 'remote' | undefined {
    return this.resolutions().get(taskId);
  }

  setAllResolutions(resolution: 'local' | 'remote'): void {
    const diffIds = this.allDiffs().filter(d => d.status !== 'same').map(d => d.id);
    this.resolutions.update(() => {
      const next = new Map<string, 'local' | 'remote'>();
      diffIds.forEach(id => next.set(id, resolution));
      return next;
    });
    this.selectionChange.emit(this.resolutions());
  }

  requestApply(): void {
    if (!this.canApply()) return;
    this.applySelection.emit();
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      'same': '一致',
      'modified': '有修改',
      'local-only': '仅本地',
      'remote-only': '仅云端',
    };
    return labels[status] || status;
  }

  /** 比较两个任务的具体字段差异 */
  private compareFields(local: Task, remote: Task): FieldDiff[] {
    return compareConflictTaskFields(local, remote);
  }

  /** 描述仅存在于一侧的任务主要字段 */
  private describeTask(task: Task, _side: 'local' | 'remote'): FieldDiff[] {
    const result: FieldDiff[] = [];
    if (task.title) {
      result.push({ field: 'title', label: '标题', localValue: task.title, remoteValue: task.title });
    }
    if (task.content) {
      result.push({ field: 'content', label: '内容', localValue: truncateConflictText(task.content, 120), remoteValue: truncateConflictText(task.content, 120) });
    }
    if (task.status) {
      result.push({ field: 'status', label: '状态', localValue: formatConflictStatus(task.status), remoteValue: formatConflictStatus(task.status) });
    }
    if (task.priority) {
      result.push({ field: 'priority', label: '优先级', localValue: formatConflictPriority(task.priority), remoteValue: formatConflictPriority(task.priority) });
    }
    return result;
  }

}
