import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import { DEMO_PREVIEW_SCENARIOS, demoPreviewHref, type DemoPreviewScenario } from './demo-preview-registry';

const WIDGET_LABELS: Record<string, string> = {
  'text-view': '文本归档与拖放', sidebar: '项目导航', 'text-layout': '文本区域', filters: '手机筛选', task: '任务卡片与思源块', 'task-tree': '任务阶段与关联',
  'task-archive': '归档任务', dock: '停泊任务', 'desktop-dock': '桌面停泊坞', flow: '流程图',
  'flow-controls': '流程图操作', 'flow-panels': '流程图侧栏', inbox: '黑匣子', 'black-box': '黑匣子记录',
  focus: '专注模式', 'focus-shell': '专注提醒', 'focus-decision': '专注决策', status: '状态栏',
  settings: '设置', 'settings-queue': '队列恢复', knowledge: '外部知识块', recovery: '恢复操作', dashboard: '状态面板',
  controls: '确认与操作', feedback: '提示与反馈', 'startup-hint': '启动提示', 'widget-bootstrap': '小组件初始化',
};

interface PreviewGroup {
  widget: string;
  label: string;
  examples: readonly DemoPreviewScenario[];
}

@Component({
  selector: 'app-demo-preview-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <button
      class="launcher-button"
      type="button"
      data-testid="demo-preview-launcher"
      aria-haspopup="dialog"
      [attr.aria-expanded]="opened()"
      (click)="opened.set(true)">
      所有界面示例
    </button>

    @if (opened()) {
      <div class="catalog-backdrop" data-testid="demo-preview-catalog-backdrop" (click)="close()" (keydown.escape)="close()">
        <section
          class="catalog-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="demo-preview-title"
          (click)="$event.stopPropagation()">
          <header class="catalog-header">
            <div>
              <h2 id="demo-preview-title">界面示例目录</h2>
              <p>选择示例名，会在新标签打开原组件的独立预览；切回本页即可继续原来的操作。</p>
              <p class="catalog-hint">新增的示例会自动出现在这里。预览使用虚拟数据，不修改本工作区。</p>
            </div>
            <button type="button" class="close-button" aria-label="关闭示例目录" (click)="close()">×</button>
          </header>

          <label class="search-label">
            搜索示例
            <input type="search" autocomplete="off" placeholder="例如：思源、流程图、停泊坞" (input)="setSearch($event)" />
          </label>

          @if (groups().length) {
            <div class="catalog-groups">
              @for (group of groups(); track group.widget) {
                <section class="catalog-group">
                  <h3>{{ group.label }} <span>{{ group.examples.length }}</span></h3>
                  <div class="example-links">
                    @for (example of group.examples; track example.widget + '/' + example.state) {
                      <a [href]="href(example.widget, example.state)" target="_blank" rel="noopener noreferrer">
                        <strong>{{ example.title }}</strong>
                        <span>{{ example.steps }}</span>
                      </a>
                    }
                  </div>
                </section>
              }
            </div>
          } @else {
            <p class="empty-state">没有找到示例，试试别的关键词。</p>
          }
        </section>
      </div>
    }
  `,
  styles: [`
    :host { display: inline-flex; }
    .launcher-button, .close-button { border: 1px solid color-mix(in srgb, currentColor 30%, transparent); border-radius: 8px; cursor: pointer; }
    .launcher-button { padding: 0.375rem 0.75rem; color: inherit; background: color-mix(in srgb, var(--theme-surface-base, white) 16%, transparent); font: inherit; font-size: 0.8125rem; font-weight: 600; white-space: nowrap; }
    .launcher-button:hover { background: color-mix(in srgb, var(--theme-surface-base, white) 25%, transparent); }
    .catalog-backdrop { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; padding: max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom)); background: rgb(15 23 42 / 58%); pointer-events: auto; }
    .catalog-dialog { display: flex; flex-direction: column; gap: 14px; width: min(760px, 100%); max-height: min(82dvh, 820px); overflow: hidden; padding: 18px; border: 1px solid var(--theme-border, #d6d3d1); border-radius: 16px; background: var(--theme-bg, #fff); color: var(--theme-text, #292524); box-shadow: 0 24px 64px rgb(0 0 0 / 30%); }
    .catalog-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
    .catalog-header h2 { margin: 0; font-size: 1.15rem; }
    .catalog-header p { margin: 5px 0 0; font-size: 0.8rem; line-height: 1.45; opacity: 0.82; }
    .catalog-header .catalog-hint { color: var(--theme-accent, #4f46e5); }
    .close-button { flex: none; width: 34px; height: 34px; background: transparent; color: inherit; font-size: 1.25rem; }
    .search-label { display: grid; gap: 5px; font-size: 0.8rem; font-weight: 600; }
    .search-label input { width: 100%; min-height: 38px; padding: 7px 10px; border: 1px solid var(--theme-border, #d6d3d1); border-radius: 8px; background: var(--theme-surface-base, #fff); color: inherit; font: inherit; font-weight: 400; }
    .catalog-groups { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; overflow: auto; overscroll-behavior: contain; padding-right: 3px; }
    .catalog-group { min-width: 0; padding: 10px; border: 1px solid var(--theme-border, #d6d3d1); border-radius: 10px; }
    .catalog-group h3 { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 0 0 8px; font-size: 0.85rem; }
    .catalog-group h3 span { padding: 1px 7px; border-radius: 999px; background: color-mix(in srgb, var(--theme-accent, #4f46e5) 12%, transparent); font-size: 0.7rem; }
    .example-links { display: grid; gap: 6px; }
    .example-links a { display: grid; gap: 3px; padding: 8px; border-radius: 8px; color: inherit; text-decoration: none; background: color-mix(in srgb, currentColor 5%, transparent); }
    .example-links a:hover, .example-links a:focus-visible { outline: 2px solid var(--theme-accent, #4f46e5); outline-offset: 1px; }
    .example-links strong { font-size: 0.8rem; }
    .example-links span { font-size: 0.72rem; line-height: 1.4; opacity: 0.9; }
    .empty-state { padding: 18px; text-align: center; opacity: 0.75; }
    @media (max-width: 600px) {
      .catalog-dialog { padding: 13px; }
      .catalog-groups { grid-template-columns: minmax(0, 1fr); }
    }
  `],
})
export class DemoPreviewPanelComponent {
  readonly opened = signal(false);
  readonly search = signal('');
  readonly href = demoPreviewHref;
  readonly groups = computed(() => {
    const query = this.search().trim().toLocaleLowerCase();
    const grouped = new Map<string, DemoPreviewScenario[]>();
    for (const example of DEMO_PREVIEW_SCENARIOS) {
      const label = WIDGET_LABELS[example.widget] ?? example.widget;
      const searchable = `${example.widget} ${label} ${example.state} ${example.title} ${example.steps}`.toLocaleLowerCase();
      if (query && !searchable.includes(query)) continue;
      const entries = grouped.get(example.widget) ?? [];
      entries.push(example);
      grouped.set(example.widget, entries);
    }
    return [...grouped.entries()].map(([widget, examples]) => ({ widget, label: WIDGET_LABELS[widget] ?? widget, examples } satisfies PreviewGroup));
  });

  setSearch(event: Event): void {
    this.search.set((event.target as HTMLInputElement).value);
  }

  close(): void {
    this.opened.set(false);
    this.search.set('');
  }
}
