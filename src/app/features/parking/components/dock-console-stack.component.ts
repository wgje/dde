import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  Input,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { NgStyle } from '@angular/common';
import { PARKING_CONFIG } from '../../../../config/parking.config';
import { WAIT_PRESETS, type DockEntry } from '../../../../models/parking-dock';
import { DockEngineService } from '../../../../services/dock-engine.service';
import {
  buildCompleteConsoleMotionBatch,
  buildRadarConsoleMotionBatch,
  buildSuspendConsoleMotionBatch,
  buildSwitchConsoleMotionBatch,
  createConsoleMotionMap,
  createStableConsoleRenderCards,
  resolveConsoleCardStablePoseKey,
  toConsoleCardFilter,
  toConsoleCardOpacity,
  toConsoleCardTransform,
  toConsoleCardZIndex,
  type ConsoleCardMotionBatch,
  type ConsoleCardMotionState,
  type ConsoleCardPoseKey,
  type ConsoleRenderCard,
} from '../utils/dock-console-motion';
import { formatDockMinutes } from '../utils/dock-format';
import { KnowledgeAnchorComponent } from '../../../shared/components/knowledge-anchor/knowledge-anchor.component';

const consoleMotion = PARKING_CONFIG.MOTION.console;

/**
 * 主控台卡片堆叠 — 停泊坞专注模式的绝对 C 位区域。
 *
 * 物理逻辑统一为「姿态表 + 批处理运动」：
 * - 稳态只认 4 个静止姿态：focus / depth-1 / depth-2 / depth-3
 * - 过渡只认 4 个离场/入场姿态：offstage-top / offstage-bottom / offstage-back / radar-entry
 * - 每次操作生成一整个 batch，所有受影响卡片一起结算，避免局部跳相位
 */
@Component({
  selector: 'app-dock-console-stack',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgStyle, KnowledgeAnchorComponent],
  styleUrls: ['./dock-desktop-layout.scss'],
  host: {
    '[class.spacious-mobile]': 'spaciousMobile',
    '[class.quiet-presentation]': 'quietPresentation',
  },
  styles: [`
    :host {
      display: block;
      position: relative;
    }

    .stack-perspective {
      position: relative;
      perspective: 1000px;
      perspective-origin: center 60%;
    }

    .console-card {
      position: absolute;
      inset: 0;
      display: flex;
      min-width: 0;
      flex-direction: column;
      overflow: hidden;
      border-radius: 18px;
      transition:
        transform var(--console-stack-settle-ms) var(--console-motion-default-ease),
        opacity var(--console-stack-settle-ms) var(--console-motion-default-ease),
        filter var(--console-stack-settle-ms) var(--console-motion-default-ease),
        box-shadow var(--console-stack-settle-ms) ease;
      transform-style: preserve-3d;
      backface-visibility: hidden;
      contain: layout paint style;
    }

    .console-card.is-animating {
      will-change: transform, opacity, filter;
      animation:
        consoleCardMotion var(--console-motion-duration) var(--console-motion-ease) both;
      pointer-events: none;
      transition: none;
    }

    @keyframes consoleCardMotion {
      from {
        transform: var(--console-motion-from-transform);
        opacity: var(--console-motion-from-opacity);
        filter: var(--console-motion-from-filter);
      }
      to {
        transform: var(--console-motion-to-transform);
        opacity: var(--console-motion-to-opacity);
        filter: var(--console-motion-to-filter);
      }
    }

    .console-card.is-focus {
      border: 1px solid #354238;
      background: #1b2620;
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.2);
    }

    .console-card.is-focus.has-open-wait-menu {
      overflow: visible;
      contain: layout style;
    }

    .console-card.is-depth {
      border: 1px solid #354238;
      background: #202e26;
      box-shadow: none;
      cursor: pointer;
      pointer-events: auto;
      transform-origin: top right;
    }

    :host(.pointer-events-none) .console-card,
    :host(.pointer-events-none) .console-card.is-depth,
    :host(.pointer-events-none) .console-card * {
      pointer-events: none;
    }

    .console-card.is-depth:hover,
    .console-card.is-depth:focus-visible {
      box-shadow:
        0 12px 26px rgba(0, 0, 0, 0.16),
        0 0 0 1px rgba(88, 105, 91, 0.32);
    }

    .console-card.is-depth:focus-visible {
      outline: 2px solid rgba(195, 212, 178, 0.72);
      outline-offset: 3px;
    }

    .focus-rule {
      position: absolute;
      top: 0;
      left: 22px;
      height: 2px;
      width: 46px;
      border-radius: 0 0 2px 2px;
      background: #c3d4b2;
      opacity: 0.82;
    }

    .task-heading {
      display: grid;
      gap: 9px;
      user-select: none;
      -webkit-user-select: none;
    }

    .task-heading.is-focus {
      gap: 12px;
    }

    .task-eyebrow,
    .task-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      color: #a8b5a9;
      font-size: 12px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
    }

    .current-task-label {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    .current-task-label::before {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #c3d4b2;
      content: '';
    }

    .task-title {
      max-height: 4lh;
      overflow: auto;
      margin: 0;
      color: #eef2e9;
      font-size: clamp(25px, 3.3vw, 34px);
      font-weight: 650;
      line-height: 1.24;
      letter-spacing: -0.025em;
      overflow-wrap: anywhere;
      scrollbar-width: none;
    }

    .task-title.is-depth {
      max-height: 2lh;
      color: #c7d0c5;
      font-size: 16px;
      line-height: 1.35;
      letter-spacing: -0.01em;
    }

    .task-detail {
      min-height: 0;
      display: flex;
      flex: 1;
      flex-direction: column;
      gap: 14px;
      margin-top: 18px;
    }

    .load-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .load-label {
      color: #a8b5a9;
      font-size: 12px;
      font-weight: 500;
    }

    .load-switch {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px;
      border: 1px solid #354238;
      border-radius: 10px;
      background: #17231c;
    }

    .load-choice {
      min-width: 72px;
      min-height: 44px;
      padding: 0 12px;
      border: 1px solid transparent;
      border-radius: 7px;
      color: #a8b5a9;
      background: transparent;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
    }

    .load-choice.is-active {
      border-color: #58695b;
      color: #eef2e9;
      background: #293a2f;
    }

    .task-copy {
      min-height: 0;
      flex: 1;
      margin: 0;
      overflow: auto;
      color: #c7d0c5;
      font-size: 14px;
      line-height: 1.8;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      scrollbar-width: none;
    }

    .task-copy.is-empty {
      color: #a8b5a9;
    }

    .task-knowledge {
      display: block;
    }

    .task-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      padding-top: 14px;
      border-top: 1px solid #354238;
    }

    .task-complete,
    .task-wait {
      min-height: 44px;
      border-radius: 8px;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: transform 140ms ease, background-color 140ms ease, border-color 140ms ease;
    }

    .task-complete {
      flex: 1;
      border: 1px solid transparent;
      color: #1c281e;
      background: #c3d4b2;
    }

    .task-complete:hover { background: #d2dfc3; }
    .task-complete:active { transform: translateY(1px); }

    .task-wait {
      min-width: 46px;
      padding: 0 14px;
      border: 1px solid #58695b;
      color: #c7d0c5;
      background: transparent;
    }

    .task-wait:hover { background: #293a2f; color: #eef2e9; }

    .wait-controls {
      position: relative;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    @keyframes detailFadeIn {
      from {
        opacity: 0;
        transform: translateY(12px);
      }
      to {
        opacity: 1;
        transform: translateY(0);
      }
    }

    .detail-fade {
      animation: detailFadeIn 220ms ease-out both;
    }

    .wait-menu {
      position: absolute;
      right: 0;
      bottom: calc(100% + 8px);
      display: flex;
      flex-direction: column;
      gap: 2px;
      opacity: 0;
      pointer-events: none;
      transform: translateY(4px) scale(.985);
      transform-origin: bottom right;
      transition:
        opacity 140ms var(--pk-ease-enter, ease),
        transform 140ms var(--pk-ease-enter, ease),
        visibility 0s linear 140ms;
      visibility: hidden;
      min-width: 180px;
      padding: 8px;
      border: 1px solid #354238;
      border-radius: 12px;
      background: #1b2620;
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.22);
    }

    .wait-menu.visible {
      opacity: 1;
      pointer-events: auto;
      transform: translateY(0) scale(1);
      transition-delay: 0s;
      visibility: visible;
    }

    .wait-menu-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 0 4px 4px;
    }

    .wait-menu-title {
      color: #eef2e9;
      font-size: 11px;
      font-weight: 600;
    }

    .wait-menu-close {
      min-width: 44px;
      min-height: 44px;
      border: 0;
      border-radius: 8px;
      color: #a8b5a9;
      background: transparent;
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }

    .wait-menu-close:hover { background: #293a2f; color: #eef2e9; }

    .wait-preset {
      width: 100%;
      min-height: 44px;
      padding: 0 10px;
      border: 0;
      border-radius: 8px;
      color: #c7d0c5;
      background: transparent;
      font: inherit;
      font-size: 12px;
      text-align: left;
      white-space: nowrap;
      cursor: pointer;
    }

    .wait-preset:hover { background: #293a2f; color: #eef2e9; }

    .depth-body {
      display: grid;
      gap: 4px;
      margin-top: 8px;
    }

    .depth-meta {
      color: #a8b5a9;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
    }

    .empty-state {
      position: absolute;
      inset: 0;
      display: grid;
      place-content: center;
      justify-items: center;
      gap: 12px;
      color: #a8b5a9;
      font-size: 13px;
    }

    .empty-state svg { width: 32px; height: 32px; opacity: 0.35; }
    .switch-error { position: absolute; top: -38px; left: 50%; translate: -50% 0; color: #d0ae76; font-size: 12px; white-space: nowrap; }

    :host([hidden]) { display: none; }
    :host(.quiet-presentation) .console-card { border-radius: 18px; }
    :host(.quiet-presentation) .console-card.is-depth:not(.is-animating) { visibility: hidden; }
    :host(.quiet-presentation) .task-detail { gap: 14px; }
    :host(.quiet-presentation) .wait-menu { max-height: min(56dvh, 392px); overflow-y: auto; }
    @media (min-width: 980px) {
      :host(.quiet-presentation) .console-card.is-depth:not(.is-animating) {
        visibility: visible;
        opacity: .94 !important;
        filter: none !important;
        cursor: pointer;
      }
      :host(.quiet-presentation) .console-card.is-depth:not(.is-animating)[data-pose="depth-1"] { translate: 0 -31px; }
      :host(.quiet-presentation) .console-card.is-depth:not(.is-animating)[data-pose="depth-2"] { translate: 0 -63px; }
      :host(.quiet-presentation) .console-card.is-depth:not(.is-animating)[data-pose="depth-3"] { translate: 0 -95px; }
      :host(.quiet-presentation) .console-card.is-depth .task-title {
        max-height: 18px;
        overflow: hidden;
        color: #d9e2d7;
        font-size: 14px;
        line-height: 18px;
        white-space: nowrap;
        text-overflow: ellipsis;
      }
      :host(.quiet-presentation) .console-card.is-depth .task-meta { display: none; }
      :host(.quiet-presentation) .stack-perspective {
        width: var(--dock-desktop-main-width) !important;
        height: var(--dock-desktop-main-height) !important;
      }
      :host(.quiet-presentation) .console-card.is-focus {
        padding: 28px 32px 24px !important;
        border-radius: 12px;
        box-shadow: 0 12px 36px rgb(0 0 0 / .12);
      }
      :host(.quiet-presentation) .focus-rule { display: none; }
      :host(.quiet-presentation) .task-heading.is-focus { gap: 18px; }
      :host(.quiet-presentation) .task-title { font-size: 32px; max-height: 2lh; }
      :host(.quiet-presentation) .task-detail { margin-top: 14px; gap: 10px; }
      :host(.quiet-presentation) .task-copy { order: 0; }
      :host(.quiet-presentation) .task-knowledge { order: 1; }
      :host(.quiet-presentation) .load-row { order: 2; justify-content: flex-end; gap: 8px; }
      :host(.quiet-presentation) .load-label { display: none; }
      :host(.quiet-presentation) .load-switch { padding: 0; border: 0; background: transparent; gap: 2px; }
      :host(.quiet-presentation) .load-choice { min-width: 64px; padding-inline: 9px; font-size: 12px; }
      :host(.quiet-presentation) .load-choice.is-active { background: #26372c; border-color: #354238; }
      :host(.quiet-presentation) .task-actions { order: 3; }
    }
    :host(.spacious-mobile) .stack-perspective {
      width: var(--dock-focus-mobile-width, calc(100vw - 24px)) !important;
      height: var(--dock-focus-mobile-height, max(212px, calc(100dvh - 136px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)))) !important;
    }
    :host(.spacious-mobile) { transform: translateY(calc((env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)) / 2)); }
    :host(.spacious-mobile.quiet-presentation) .console-card.is-depth:not(.is-animating) {
      visibility: visible;
      opacity: .94 !important;
      filter: none !important;
      cursor: pointer;
    }
    :host(.spacious-mobile.quiet-presentation) .console-card.is-depth:not(.is-animating)[data-pose="depth-1"] { translate: 0 -33px; }
    :host(.spacious-mobile.quiet-presentation) .console-card.is-depth:not(.is-animating)[data-pose="depth-2"] { translate: 0 -67px; }
    :host(.spacious-mobile.quiet-presentation) .console-card.is-depth:not(.is-animating)[data-pose="depth-3"] { translate: 0 -101px; }
    :host(.spacious-mobile.quiet-presentation) .console-card.is-depth .task-title {
      max-height: 18px; overflow: hidden; color: #d9e2d7; font-size: 14px; line-height: 18px;
      white-space: nowrap; text-overflow: ellipsis;
    }
    :host(.spacious-mobile.quiet-presentation) .console-card.is-depth .task-meta { display: none; }
    @media (min-width: 980px) and (max-height: 700px) {
      :host(.quiet-presentation) { translate: 0 18px; }
    }
    :host(.spacious-mobile) .console-card.is-focus { padding: 18px 16px 14px !important; }
    :host(.spacious-mobile) .task-heading .task-title { font-size: clamp(23px, 7.4vw, 31px); max-height: 4lh; overflow-y: auto; scrollbar-width: none; }
    :host(.spacious-mobile) .task-detail { margin-bottom: 0; }
    @media (max-height: 410px) {
      :host(.spacious-mobile) .task-detail { padding-top: 6px; gap: 4px; }
      :host(.spacious-mobile) .task-heading .task-title { max-height: 2lh; }
    }

    @media (prefers-reduced-motion: reduce) {
      .console-card,
      .console-card.is-animating,
      .detail-fade,
      .wait-menu {
        animation: none;
        transition: none;
      }
    }
  `],
  template: `
    <div
      class="stack-perspective"
      [style.width.px]="cardSize().width"
      [style.height.px]="cardSize().height"
      [ngStyle]="motionStyle">

      @for (card of renderCards(); track card.renderId) {
        @let motion = motionState(card.renderId);
        @let isAnimating = motion !== null;
        @let showFocusChrome = isFocusChrome(card, motion);
        @let showFocusDetail = isFocusDetailVisible(card, motion);
        @let waitMenuOpen = showFocusDetail && isWaitPresetVisible(card.taskId);
        <div
          class="console-card"
          [class.is-animating]="isAnimating"
          [class.is-focus]="showFocusChrome"
          [class.has-open-wait-menu]="waitMenuOpen"
          [class.is-depth]="card.interactionEnabled && !showFocusChrome"
          [attr.data-pose]="!showFocusChrome ? card.poseKey : null"
          [style.z-index]="getRenderCardZIndex(card, motion)"
          [style.opacity]="getRenderCardOpacity(card, motion)"
          [style.transform]="getRenderCardTransform(card, motion)"
          [style.filter]="getRenderCardFilter(card, motion)"
          [style.padding]="showFocusChrome ? '24px' : '18px 20px'"
          [style.--console-motion-duration]="motion ? motion.durationMs + 'ms' : null"
          [style.--console-motion-ease]="motion ? motion.easing : null"
          [style.--console-motion-from-transform]="motion ? poseTransform(motion.fromPoseKey) : null"
          [style.--console-motion-to-transform]="motion ? poseTransform(motion.toPoseKey) : null"
          [style.--console-motion-from-opacity]="motion ? poseOpacity(motion.fromPoseKey) : null"
          [style.--console-motion-to-opacity]="motion ? poseOpacity(motion.toPoseKey) : null"
          [style.--console-motion-from-filter]="motion ? poseFilter(motion.fromPoseKey) : null"
          [style.--console-motion-to-filter]="motion ? poseFilter(motion.toPoseKey) : null"
          (click)="card.interactionEnabled && canMutate ? onCardClick(card.entry) : null"
          (keydown.enter)="card.interactionEnabled && canMutate ? onCardClick(card.entry) : null"
          (keydown.space)="card.interactionEnabled && canMutate && !isAnimating ? onBackgroundCardSpace($event, card.entry) : null"
          [attr.role]="card.interactionEnabled && canMutate && !isAnimating ? 'button' : null"
          [attr.tabindex]="card.interactionEnabled && canMutate && !isAnimating ? 0 : null"
          [attr.aria-label]="card.interactionEnabled && canMutate ? ('切换到任务：' + card.entry.title) : null"
          data-testid="dock-v3-console-card">

          @if (showFocusChrome) {
            <span class="focus-rule" aria-hidden="true"></span>
          }

          <div class="task-heading" [class.is-focus]="showFocusChrome">
            @if (showFocusChrome && quietPresentation) {
              <div class="task-eyebrow">
                <span class="current-task-label">当前任务</span>
                @if (card.entry.expectedMinutes) { <span>{{ formatTime(card.entry.expectedMinutes) }}</span> }
              </div>
            }
            <h2
              class="task-title"
              [class.is-depth]="!showFocusChrome">
              {{ card.entry.title }}
            </h2>
            @if (!showFocusChrome || !quietPresentation) {
            <div class="task-meta">
              <span>{{ card.entry.expectedMinutes ? formatTime(card.entry.expectedMinutes) : '未设置时间' }}</span>
              @if (card.entry.waitMinutes && !showFocusChrome) {
                <span>等待 {{ formatTime(card.entry.waitMinutes) }}</span>
              }
            </div>
            }
          </div>

          @if (showFocusDetail) {
            <div class="task-detail detail-fade">
              <div class="load-row" data-testid="dock-v3-load-control">
                <span class="load-label">认知负荷</span>
                <div class="load-switch" role="group" aria-label="设置认知负荷">
                  <button
                    type="button"
                    (click)="setLoad(card.taskId, 'low')"
                    [attr.aria-pressed]="card.entry.load === 'low'"
                    [disabled]="!canMutate || interactionLocked()"
                    class="load-choice"
                    [class.is-active]="card.entry.load === 'low'"
                    data-testid="dock-v3-load-low">
                    低负荷
                  </button>
                  <button
                    type="button"
                    (click)="setLoad(card.taskId, 'high')"
                    [attr.aria-pressed]="card.entry.load === 'high'"
                    [disabled]="!canMutate || interactionLocked()"
                    class="load-choice"
                    [class.is-active]="card.entry.load === 'high'"
                    data-testid="dock-v3-load-high">
                    高负荷
                  </button>
                </div>
              </div>

              <div class="task-copy" [class.is-empty]="!card.entry.detail">
                @if (card.entry.detail) {
                  {{ card.entry.detail }}
                } @else {
                  把任务写成能马上开始的下一步动作。
                }
              </div>

              <app-knowledge-anchor
                class="task-knowledge"
                [taskId]="card.taskId"
                [isMobile]="viewportSize().width <= 640"
                [editable]="false"
                [compact]="true"
                previewMode="deep-link-only">
              </app-knowledge-anchor>

              <div class="task-actions">
                <button
                  type="button"
                  (click)="onComplete(card.taskId)"
                  [disabled]="!canMutate || interactionLocked()"
                  class="task-complete"
                  data-testid="dock-v3-complete-btn">
                  完成任务
                </button>

                <div class="wait-controls">
                  <button
                    type="button"
                    (click)="toggleWaitPresets(card.taskId)"
                    [disabled]="!canMutate || interactionLocked()"
                    class="task-wait"
                    [attr.aria-expanded]="waitMenuOpen"
                    data-testid="dock-v3-wait-trigger">
                    等待
                  </button>

                  <div
                    class="wait-menu"
                    [class.visible]="waitMenuOpen"
                    data-testid="dock-v3-wait-menu">
                    <div class="wait-menu-head">
                      <span class="wait-menu-title">先挂起多久？</span>
                      <button
                        type="button"
                        class="wait-menu-close"
                        (click)="closeWaitPresets()"
                        data-testid="dock-v3-wait-close">
                        关闭
                      </button>
                    </div>
                    @for (preset of waitPresets; track preset.minutes) {
                      <button
                        type="button"
                        (click)="onWait(card.taskId, preset.minutes)"
                        [disabled]="!canMutate || interactionLocked()"
                        class="wait-preset"
                        data-testid="dock-v3-wait-preset">
                        {{ preset.label }}
                      </button>
                    }
                  </div>
                </div>
              </div>

            </div>
          }
        </div>
      }

      @if (renderCards().length === 0) {
        <div class="empty-state">
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"
              d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
          </svg>
          将任务拖入停泊坞开始专注
        </div>
      }
      @if (switchError()) { <div class="switch-error" role="status">切换未完成，请重试</div> }
    </div>
  `,
})
export class DockConsoleStackComponent implements OnDestroy {
  @Input() spaciousMobile = false;
  private readonly quietState = signal(false);
  @Input() set quietPresentation(value: boolean) { this.quietState.set(value); }
  get quietPresentation(): boolean { return this.quietState(); }
  readonly engine = inject(DockEngineService);
  readonly motionStyle: Record<string, string> = {
    '--console-stack-settle-ms': `${Math.max(
      consoleMotion.durationMs.completeShift,
      consoleMotion.durationMs.suspendReturn,
      consoleMotion.durationMs.switch,
      consoleMotion.durationMs.radar,
    )}ms`,
    '--console-motion-default-ease': PARKING_CONFIG.MOTION.easing.enter,
  };
  private readonly viewportSize = signal(this.readViewportSize());
  readonly cardSize = computed(() => {
    const viewport = this.viewportSize();
    const compact = viewport.width <= 640;
    const width = compact
      ? Math.min(PARKING_CONFIG.CONSOLE_CARD_WIDTH, Math.max(280, viewport.width - 40))
      : this.quietState() && viewport.width >= 1150 ? 420 : PARKING_CONFIG.CONSOLE_CARD_WIDTH;
    const height = compact
      ? Math.min(PARKING_CONFIG.CONSOLE_CARD_HEIGHT, Math.max(336, viewport.height - 440))
      : PARKING_CONFIG.CONSOLE_CARD_HEIGHT;
    return { width, height };
  });

  readonly waitPresets = WAIT_PRESETS.filter(preset => preset.minutes !== null && preset.minutes > 0);
  readonly waitPresetTaskId = signal<string | null>(null);
  readonly interactionLocked = signal(false);
  readonly switchError = signal(false);
  readonly renderCards = signal<ConsoleRenderCard[]>([]);
  readonly motionStateMap = signal<Record<string, ConsoleCardMotionState>>({});
  private readonly overrideEntriesState = signal<DockEntry[] | null>(null);

  @Input({ alias: 'overrideEntries' })
  set overrideEntries(value: DockEntry[] | null) {
    this.overrideEntriesState.set(value ? value.map((entry) => ({ ...entry })) : null);
  }

  @Input({ alias: 'canMutate' })
  canMutate = true;

  private interactionLockTimer: ReturnType<typeof setTimeout> | null = null;
  private motionTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Monotonically increasing counter used both as a cancellation token
   * (applyMotionBatch) and for unique key generation (nextBatchKey).
   *
   * NOTE: Both applyMotionBatch (++counter) and nextBatchKey (counter += 1)
   * increment this value, so it may advance by 2 within a single tick if
   * both paths run. This is intentional — nextBatchKey only needs a unique
   * key, and applyMotionBatch only needs its token to match at settle time.
   */
  private motionBatchCounter = 0;
  private switchRequestCounter = 0;
  private switchErrorTimer: ReturnType<typeof setTimeout> | null = null;
  private lastHandledRadarInsertId: string | null = null;

  @HostListener('window:resize')
  onViewportResize(): void {
    this.viewportSize.set(this.readViewportSize());
  }

  @HostListener('window:dock-close-transient-surfaces')
  onCloseTransientSurfaces(): void {
    this.closeWaitPresets();
  }

  @HostListener('document:pointerdown', ['$event'])
  onWaitOutside(event: PointerEvent): void {
    if (this.waitPresetTaskId() && event.target instanceof Element && !event.target.closest('.wait-controls')) {
      this.closeWaitPresets();
    }
  }

  readonly stackEntries = computed(() => this.overrideEntriesState() ?? this.engine.consoleVisibleEntries());
  readonly visibleStackEntries = this.stackEntries;

  private readonly stableRenderSyncEffect = effect(() => {
    const entries = this.stackEntries();
    if (this.overrideEntriesState()) {
      untracked(() => this.renderCards.set(createStableConsoleRenderCards(entries)));
      return;
    }
    const currentRadarInsertId = this.engine.lastRadarInsertedTaskId();
    const hasActiveMotion = Object.keys(this.motionStateMap()).length > 0;
    if (hasActiveMotion) return;
    if (currentRadarInsertId && currentRadarInsertId !== this.lastHandledRadarInsertId) return;
    untracked(() => {
      this.renderCards.set(createStableConsoleRenderCards(entries));
    });
  });

  private readonly radarInsertEffect = effect(() => {
    if (this.overrideEntriesState()) return;
    const insertedId = this.engine.lastRadarInsertedTaskId();
    const postEntries = this.stackEntries();
    if (!insertedId || insertedId === this.lastHandledRadarInsertId) return;

    untracked(() => {
      // H-7 fix: 提前设置标记，防止动画中断后重复触发
      this.lastHandledRadarInsertId = insertedId;
      const pendingEviction = this.engine.pendingRadarEviction();
      const batch = buildRadarConsoleMotionBatch(
        this.snapshotStableEntries(),
        postEntries,
        insertedId,
        this.nextBatchKey('radar'),
      );
      this.applyMotionBatch(batch, () => {
        // H-7 fix: afterSettle 仅负责 eviction，标记已提前设置
        if (pendingEviction) {
          this.engine.flushRadarEviction(pendingEviction);
        }
      });
    });
  });

  ngOnDestroy(): void {
    this.clearMotionTimer();
    // 显式 null 判断：timer handle 为 0 时也要清理，避免销毁后残留解锁回调
    if (this.interactionLockTimer !== null) {
      clearTimeout(this.interactionLockTimer);
      this.interactionLockTimer = null;
    }
    if (this.switchErrorTimer !== null) {
      clearTimeout(this.switchErrorTimer);
      this.switchErrorTimer = null;
    }
  }

  motionState(renderId: string): ConsoleCardMotionState | null {
    return this.motionStateMap()[renderId] ?? null;
  }

  isFocusChrome(card: ConsoleRenderCard, motion: ConsoleCardMotionState | null): boolean {
    if (card.entry.status === 'focusing' && card.transient === 'stable') {
      return true;
    }
    return card.transient === 'exit-clone' && motion?.fromPoseKey === 'focus';
  }

  isFocusDetailVisible(card: ConsoleRenderCard, motion: ConsoleCardMotionState | null): boolean {
    return card.transient === 'stable' && card.entry.status === 'focusing' && motion === null;
  }

  getRenderCardTransform(
    card: ConsoleRenderCard,
    motion: ConsoleCardMotionState | null,
  ): string {
    return toConsoleCardTransform(motion?.toPoseKey ?? card.poseKey);
  }

  getRenderCardOpacity(
    card: ConsoleRenderCard,
    motion: ConsoleCardMotionState | null,
  ): number {
    return toConsoleCardOpacity(motion?.toPoseKey ?? card.poseKey);
  }

  getRenderCardFilter(
    card: ConsoleRenderCard,
    motion: ConsoleCardMotionState | null,
  ): string {
    return toConsoleCardFilter(motion?.toPoseKey ?? card.poseKey);
  }

  getRenderCardZIndex(
    card: ConsoleRenderCard,
    motion: ConsoleCardMotionState | null,
  ): number {
    return toConsoleCardZIndex(motion?.toPoseKey ?? card.poseKey);
  }

  poseTransform(poseKey: ConsoleCardPoseKey): string {
    return toConsoleCardTransform(poseKey);
  }

  poseOpacity(poseKey: ConsoleCardPoseKey): string {
    return toConsoleCardOpacity(poseKey).toString();
  }

  poseFilter(poseKey: ConsoleCardPoseKey): string {
    return toConsoleCardFilter(poseKey);
  }

  getCardTransform(entry: DockEntry, index: number): string {
    return toConsoleCardTransform(resolveConsoleCardStablePoseKey(entry, index));
  }

  getCardOpacity(entry: DockEntry, index: number): number {
    return toConsoleCardOpacity(resolveConsoleCardStablePoseKey(entry, index));
  }

  getCardFilter(entry: DockEntry, index: number): string {
    return toConsoleCardFilter(resolveConsoleCardStablePoseKey(entry, index));
  }

  getCardZIndex(entry: DockEntry, index: number): number {
    return toConsoleCardZIndex(resolveConsoleCardStablePoseKey(entry, index));
  }

  onComplete(taskId: string): void {
    if (!this.canMutate || this.interactionLocked()) return;
    this.closeWaitPresets();
    const preEntries = this.snapshotStableEntries();
    this.engine.completeTask(taskId);
    const batch = buildCompleteConsoleMotionBatch(
      preEntries,
      this.stackEntries(),
      taskId,
      this.nextBatchKey('complete'),
    );
    this.applyMotionBatch(batch);
  }

  onWait(taskId: string, minutes: number): void {
    if (!this.canMutate || this.interactionLocked()) return;
    this.closeWaitPresets();
    const preEntries = this.snapshotStableEntries();
    this.engine.suspendTask(taskId, minutes);
    const batch = buildSuspendConsoleMotionBatch(
      preEntries,
      this.stackEntries(),
      taskId,
      this.nextBatchKey('suspend'),
    );
    this.applyMotionBatch(batch);
  }

  onCardClick(entry: DockEntry): void {
    if (!this.canMutate) return;
    const current = this.stackEntries().find(item => item.status === 'focusing');
    if (current?.taskId === entry.taskId) return;
    const preEntries = this.stackEntries();
    const requestToken = ++this.switchRequestCounter;
    this.switchError.set(false);
    if (this.switchErrorTimer !== null) {
      clearTimeout(this.switchErrorTimer);
      this.switchErrorTimer = null;
    }
    const pending = this.engine.switchToTask(entry.taskId) as Promise<boolean> | undefined;
    if (!this.stackEntries().some(item => item.taskId === entry.taskId && item.status === 'focusing')) return;
    const batch = buildSwitchConsoleMotionBatch(preEntries, this.stackEntries(), entry.taskId);
    this.applyMotionBatch(batch);
    if (pending && typeof pending.then === 'function') {
      void pending.then(accepted => {
        if (requestToken !== this.switchRequestCounter) return;
        if (accepted) return;
        this.showSwitchFailure();
      }).catch(() => {
        if (requestToken !== this.switchRequestCounter) return;
        this.showSwitchFailure();
      });
    }
  }

  private showSwitchFailure(): void {
    this.clearMotionTimer();
    this.motionStateMap.set({});
    this.renderCards.set(createStableConsoleRenderCards(this.stackEntries()));
    this.switchError.set(true);
    if (this.switchErrorTimer !== null) clearTimeout(this.switchErrorTimer);
    this.switchErrorTimer = setTimeout(() => {
      this.switchErrorTimer = null;
      this.switchError.set(false);
    }, 3200);
  }

  onBackgroundCardSpace(event: KeyboardEvent, entry: DockEntry): void {
    event.preventDefault();
    this.onCardClick(entry);
  }

  setLoad(taskId: string, nextLoad: DockEntry['load']): void {
    if (!this.canMutate || this.interactionLocked()) return;
    const entry = this.stackEntries().find(item => item.taskId === taskId) ?? null;
    if (!entry || entry.load === nextLoad) return;
    this.engine.toggleLoad(taskId, nextLoad === 'high' ? 'up' : 'down');
  }

  toggleWaitPresets(taskId: string): void {
    if (!this.canMutate || this.interactionLocked()) return;
    this.waitPresetTaskId.update(current => (current === taskId ? null : taskId));
  }

  closeWaitPresets(): void {
    this.waitPresetTaskId.set(null);
  }

  isWaitPresetVisible(taskId: string): boolean {
    return this.waitPresetTaskId() === taskId;
  }

  /** ARCH-H1 fix: 委托给共享工具函数，保持全局显示一致 */
  formatTime(minutes: number): string {
    return formatDockMinutes(minutes);
  }

  private snapshotStableEntries(): DockEntry[] {
    return this.renderCards()
      .filter(card => card.transient === 'stable')
      .map(card => card.entry);
  }

  private applyMotionBatch(
    batch: ConsoleCardMotionBatch,
    afterSettle?: () => void,
  ): void {
    const skipMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (batch.motions.length === 0 || skipMotion) {
      if (skipMotion) this.clearMotionTimer();
      this.renderCards.set(skipMotion ? createStableConsoleRenderCards(this.stackEntries()) : batch.renderCards);
      this.motionStateMap.set({});
      afterSettle?.();
      return;
    }

    this.renderCards.set(batch.renderCards);
    this.motionStateMap.set(createConsoleMotionMap(batch.motions));
    this.lockInteractions(batch.durationMs);
    const batchToken = ++this.motionBatchCounter;

    this.clearMotionTimer();
    this.motionTimer = setTimeout(() => {
      if (batchToken !== this.motionBatchCounter) return;
      this.motionStateMap.set({});
      this.renderCards.set(createStableConsoleRenderCards(this.stackEntries()));
      afterSettle?.();
      this.motionTimer = null;
    }, batch.durationMs);
  }

  private nextBatchKey(kind: string): string {
    this.motionBatchCounter += 1;
    return `${kind}-${this.motionBatchCounter}`;
  }

  private clearMotionTimer(): void {
    if (!this.motionTimer) return;
    clearTimeout(this.motionTimer);
    this.motionTimer = null;
  }

  private readViewportSize(): { width: number; height: number } {
    if (typeof window === 'undefined') {
      return {
        width: PARKING_CONFIG.CONSOLE_CARD_WIDTH + 64,
        height: PARKING_CONFIG.CONSOLE_CARD_HEIGHT + 360,
      };
    }

    return {
      width: window.innerWidth,
      height: window.innerHeight,
    };
  }

  private lockInteractions(durationMs: number): void {
    this.interactionLocked.set(true);
    // 显式 null 判断：上一批动画的 lock timer handle 为 0 时若漏清理，
    // 它会在新一批动画进行中提前解锁交互，放行 settle 期间的重复点击
    if (this.interactionLockTimer !== null) {
      clearTimeout(this.interactionLockTimer);
    }
    this.interactionLockTimer = setTimeout(() => {
      this.interactionLocked.set(false);
      this.interactionLockTimer = null;
    }, durationMs + 40);
  }
}
