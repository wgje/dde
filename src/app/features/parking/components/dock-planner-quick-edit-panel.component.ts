import { NgClass } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  inject,
  output,
  viewChild,
} from '@angular/core';

import { DockPlannerQuickEditService } from '../services/dock-planner-quick-edit.service';
import { formatDockMinutes } from '../utils/dock-format';

@Component({
  selector: 'app-dock-planner-quick-edit-panel',
  standalone: true,
  imports: [NgClass],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (planner.activeEntry(); as plannerEntry) {
      <div
        #plannerPanel
        class="planner-panel"
        [ngClass]="planner.panelClasses()"
        [attr.data-presentation]="planner.presentation()"
        tabindex="-1"
        [attr.role]="planner.presentation() === 'sheet' ? 'dialog' : 'region'"
        [attr.aria-modal]="planner.presentation() === 'sheet' ? 'true' : null"
        aria-label="补全任务属性"
        data-testid="dock-v3-planner-panel"
        (click)="$event.stopPropagation()"
        (pointerdown)="$event.stopPropagation()">
        <header>
          <div class="min-w-0">
            <div class="planner-status">
              <span>{{ plannerEntry.isMain ? '主任务' : (plannerEntry.lane === 'combo-select' ? '副任务' : '备选任务') }}</span>
              @if (planner.missingFieldCount() > 0) {
                <span class="text-amber-200">{{ planner.missingFieldCount() }} 项待补</span>
              } @else {
                <span class="text-emerald-200">已完整 ✓</span>
              }
            </div>
            <h4 [title]="plannerEntry.title">{{ plannerEntry.title }}</h4>
          </div>
          <button type="button" (click)="closeRequested.emit()" data-testid="dock-v3-planner-close">收起</button>
        </header>
        <section role="group" aria-label="预计投入">
          <h5>预计投入 <output>{{ plannerEntry.expectedMinutes === null ? '未设' : formatTime(plannerEntry.expectedMinutes) }}</output></h5>
          <div class="planner-expected">
            @for (preset of planner.expectedPresets; track preset) {
              <button type="button" data-testid="dock-v3-planner-expected"
                [attr.aria-pressed]="plannerEntry.expectedMinutes === preset"
                (click)="planner.setPlannerQuickEditExpected(plannerEntry.taskId, preset)">
                {{ formatTime(preset) }}
              </button>
            }
          </div>
        </section>
        <div class="planner-optional">
          <section role="group" aria-label="认知负荷">
            <h5>当前负荷</h5>
            <div class="planner-load">
              <button type="button" data-testid="dock-v3-planner-load-low"
                [attr.aria-pressed]="plannerEntry.load === 'low'"
                (click)="planner.setPlannerQuickEditLoad(plannerEntry.taskId, 'low')">低负荷</button>
              <button type="button" data-testid="dock-v3-planner-load-high"
                [attr.aria-pressed]="plannerEntry.load === 'high'"
                (click)="planner.setPlannerQuickEditLoad(plannerEntry.taskId, 'high')">高负荷</button>
            </div>
          </section>
          <section role="group" aria-label="等待窗口">
            <h5>等待窗口 <output>{{ plannerEntry.waitMinutes === null ? '无' : formatTime(plannerEntry.waitMinutes) }}</output></h5>
            <div class="planner-wait">
              <button type="button" data-testid="dock-v3-planner-wait-none"
                [attr.aria-pressed]="plannerEntry.waitMinutes === null"
                (click)="planner.setPlannerQuickEditWait(plannerEntry.taskId, null)">无</button>
              @for (preset of planner.waitPresets; track preset) {
                <button type="button" data-testid="dock-v3-planner-wait"
                  [attr.aria-pressed]="plannerEntry.waitMinutes === preset"
                  (click)="planner.setPlannerQuickEditWait(plannerEntry.taskId, preset)">
                  {{ formatTime(preset) }}
                </button>
              }
            </div>
          </section>
        </div>
      </div>
    }
  `,
  styles: [`
    .planner-panel { container-type: inline-size; color: #e2e8f0; scrollbar-width: thin; background-color: #101827; }
    header, h5, .planner-status { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .planner-status { justify-content: flex-start; font-size: 12px; color: #a8b6cc; }
    h4 { font-weight: 600; font-size: 15px; line-height: 1.5; overflow-wrap: anywhere; }
    section { margin-top: 10px; min-width: 0; }
    h5 { margin-bottom: 6px; color: #b5c3d5; font-size: 13px; }
    output { color: #eef2ff; font-variant-numeric: tabular-nums; }
    button {
      --choice: #b4bfff;
      font-variant-numeric: tabular-nums;
      color: #d3deeb;
      background: #1e293b;
      border: 1px solid #354358;
      min-width: 0;
      min-height: 36px;
      padding: 5px 3px;
      border-radius: 8px;
      font-size: 13px;
      line-height: 1.3;
      touch-action: manipulation;
    }
    header button { flex: none; min-width: 48px; }
    .planner-load button:first-child { --choice: #86e7cd; }
    .planner-wait button { --choice: #f5ca84; }
    button[aria-pressed=true] {
      color: var(--choice);
      background: color-mix(in srgb, var(--choice) 12%, #131c2e);
      border-color: color-mix(in srgb, var(--choice) 55%, #131c2e);
      font-weight: 600;
      box-shadow: inset 0 -2px currentColor;
    }
    button:focus-visible { outline: 2px solid #c7d2fe; outline-offset: 1px; }
    @media (hover:hover) { button:hover { border-color: var(--choice); } }
    button:active { background-color: #384765; }
    .planner-expected, .planner-wait, .planner-load, .planner-optional { display: grid; gap: 6px; }
    .planner-expected, .planner-wait { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .planner-load { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    @container (min-width: 250px) { .planner-wait { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
    @container (min-width: 380px) {
      .planner-expected { grid-template-columns: repeat(6, minmax(0, 1fr)); }
      .planner-optional { gap: 16px; grid-template-columns: 6rem minmax(0,1fr); }
      .planner-load { grid-template-columns: minmax(0,1fr); }
    }
    @media (pointer: coarse), (max-width: 599px) {
      button { min-height: 44px; }
      .planner-panel[data-presentation=popover] { max-height: min(72dvh, 32rem); }
    }
    @media (prefers-reduced-motion: reduce) {
      .planner-panel { animation: none; }
    }
    @media (forced-colors: active) {
      button[aria-pressed=true] { border: 2px solid Highlight; }
    }
  `],
})
export class DockPlannerQuickEditPanelComponent {
  readonly planner = inject(DockPlannerQuickEditService);
  readonly closeRequested = output<void>();
  readonly formatTime = formatDockMinutes;

  private readonly hostElement = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly plannerPanel = viewChild<ElementRef<HTMLElement>>('plannerPanel');
  private cachedPanelRef: ElementRef<HTMLElement> | undefined;

  panelElement(): ElementRef<HTMLElement> | undefined {
    const queriedPanel = this.plannerPanel();
    if (queriedPanel) {
      this.cachedPanelRef = queriedPanel;
      return queriedPanel;
    }

    if (this.cachedPanelRef?.nativeElement.isConnected) {
      return this.cachedPanelRef;
    }

    const panel = this.hostElement.nativeElement.querySelector<HTMLElement>('[data-testid="dock-v3-planner-panel"]');
    this.cachedPanelRef = panel ? new ElementRef(panel) : undefined;
    return this.cachedPanelRef;
  }
}
