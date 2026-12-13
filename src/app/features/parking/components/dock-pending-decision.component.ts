import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { NgClass } from '@angular/common';
import type { DockPendingDecisionEntry } from '../../../../models/parking-dock';
import { DOCK_GROUP_LABELS, DOCK_GROUP_FALLBACK_LABEL } from '../../../../config/dock-i18n.config';
import { formatDockMinutes } from '../utils/dock-format';

/** Actual pending-decision UI; owning host handles durable decisions. */
@Component({ selector: 'app-dock-pending-decision', standalone: true, imports: [NgClass],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<div class="glass-card rounded-2xl px-4 py-3 border shadow-2xl" data-testid="dock-v3-pending-decision">
            <div class="flex items-center gap-2 mb-2.5">
              <div class="decision-signal w-2 h-2 rounded-full animate-pulse"></div>
              <div class="decision-reason text-[10px] font-mono tracking-wide flex-1">
                {{ reason || '候选任务时长匹配异常，请手动决策' }}
              </div>
              <button
                type="button"
                class="decision-dismiss text-[9px] px-2 py-1 rounded border"
                (click)="cancel()"
                [disabled]="blocked"
                aria-label="收起推荐"
                [attr.aria-disabled]="blocked ? 'true' : null"
                data-testid="dock-v3-pending-cancel">
                收起推荐
              </button>
            </div>
            <div class="decision-meta text-[10px] mb-3 font-mono">
              主任务剩余窗口
              <span class="decision-meta-value font-semibold">
                {{ formatTime(remainingMinutes) }}
              </span>
            </div>
            <div class="grid grid-cols-3 gap-2.5">
              @for (entry of entries; track entry.taskId; let i = $index) {
                <button
                  type="button"
                  class="decision-card rounded-xl border px-3.5 py-2.5 text-left transition-colors transition-transform transition-shadow"
                  [ngClass]="i % 3 === 0
                    ? 'decision-tone-wait'
                    : (i % 3 === 1
                      ? 'decision-tone-focus'
                      : 'decision-tone-standby')"
                  (click)="choose(entry.taskId)"
                  [disabled]="blocked"
                  [attr.aria-label]="'选择候选任务：' + entry.title"
                  [attr.aria-disabled]="blocked ? 'true' : null"
                  [attr.data-testid]="'dock-v3-pending-choice-' + i">
                  <div class="decision-group text-[10px] font-mono mb-1.5 font-semibold">
                    {{ groupLabel(entry.group) }}
                  </div>
                  <div class="decision-title text-xs font-medium truncate mb-1.5">{{ entry.title }}</div>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="decision-chip text-[9px] px-1.5 py-0.5 rounded"
                      [ngClass]="entry.lane === 'combo-select' ? 'decision-chip-focus' : 'decision-chip-muted'">
                      {{ entry.lane === 'combo-select' ? '组合选择' : '备选' }}
                    </span>
                    <span class="decision-chip text-[9px] px-1.5 py-0.5 rounded"
                      [ngClass]="entry.load === 'high' ? 'decision-chip-high' : 'decision-chip-low'">
                      {{ entry.load === 'low' ? '低负荷' : '高负荷' }}
                    </span>
                    <span class="decision-meta text-[9px] font-mono">
                      {{ entry.expectedMinutes ? formatTime(entry.expectedMinutes) : '—' }}
                    </span>
                  </div>
                </button>
              }
            </div>
  </div>`,
  styles: [`:host { display:block; }
    .glass-card { background:#1b2620;color:#eef2e9;border-color:#354238;box-shadow:0 18px 42px rgba(0,0,0,.32),inset 0 1px 0 rgba(238,242,233,.04);contain:layout style;transition:border-color var(--pk-overlay-exit) var(--pk-ease-standard),box-shadow var(--pk-overlay-exit) var(--pk-ease-standard); }
    .decision-signal { background:#c3d4b2; }
    .decision-reason { color:#c3d4b2; }
    .decision-dismiss { border-color:#354238;color:#a8b5a9;background:transparent; }
    .decision-dismiss:hover { background:#293a2f;color:#eef2e9; }
    .decision-meta { color:#a8b5a9; }
    .decision-meta-value { color:#c7d0c5; }
    .decision-card { background:#202e26;border-color:#354238;color:#c7d0c5;transition:transform var(--pk-card-reorder) var(--pk-ease-enter),background-color var(--pk-card-reorder) var(--pk-ease-standard),border-color var(--pk-card-reorder) var(--pk-ease-standard); }
    .decision-card:hover { transform:translateY(-2px);background:#293a2f;border-color:#58695b; }
    .decision-card.decision-tone-wait { border-color:color-mix(in srgb,#d0ae76 44%,#354238); }
    .decision-card.decision-tone-focus { border-color:color-mix(in srgb,#c3d4b2 44%,#354238); }
    .decision-card.decision-tone-standby { border-color:color-mix(in srgb,#d18e7d 38%,#354238); }
    .decision-tone-wait .decision-group { color:#d0ae76; }
    .decision-tone-focus .decision-group { color:#c3d4b2; }
    .decision-tone-standby .decision-group { color:#d18e7d; }
    .decision-title { color:#eef2e9; }
    .decision-chip { border:1px solid #354238;background:#1b2620; }
    .decision-chip-focus { color:#c3d4b2;border-color:color-mix(in srgb,#c3d4b2 34%,#354238); }
    .decision-chip-muted { color:#a8b5a9; }
    .decision-chip-high { color:#d18e7d;border-color:color-mix(in srgb,#d18e7d 34%,#354238); }
    .decision-chip-low { color:#c3d4b2;border-color:color-mix(in srgb,#c3d4b2 34%,#354238); }
    @media(prefers-reduced-motion:reduce) { .decision-card {transition:none;} }`],
})
export class DockPendingDecisionComponent {
  @Input() reason = '';
  @Input() remainingMinutes = 0;
  @Input() entries: DockPendingDecisionEntry[] = [];
  @Input() blocked = false;
  @Output() readonly cancelRecommendation = new EventEmitter<void>();
  @Output() readonly chooseCandidate = new EventEmitter<string>();
  readonly formatTime = formatDockMinutes;
  groupLabel(group: DockPendingDecisionEntry['group']): string { return DOCK_GROUP_LABELS[group] ?? DOCK_GROUP_FALLBACK_LABEL; }
  cancel(): void { if (!this.blocked) this.cancelRecommendation.emit(); }
  choose(id: string): void { if (!this.blocked && this.entries.some(entry => entry.taskId === id)) this.chooseCandidate.emit(id); }
}
