import {
  ChangeDetectionStrategy,
  Component,
  Input,
  OnChanges,
  SimpleChanges,
  computed,
  signal,
} from '@angular/core';

import { WorkspaceStartupHintOverlaysComponent } from '../core/shell/workspace-startup-hint-overlays.component';
import type { WorkspaceShellTemplateSurface } from '../core/shell/workspace-shell-template-surface.factory';
import { WidgetBootstrapStatusComponent } from '../../widget-bootstrap/widget-bootstrap-status.component';

export type WidgetBootstrapPreviewState =
  | 'session-pending'
  | 'session-unavailable'
  | 'callback-pending'
  | 'callback-register'
  | 'callback-finished'
  | 'callback-dismissed';

/**
 * Memory-only preview of the minimal Android widget bootstrap entry.
 * It mounts the real status component and real startup-hint overlay; every
 * callback only updates local signals and never navigates, writes, or reads
 * production storage/auth.
 */
@Component({
  selector: 'app-demo-widget-bootstrap-preview',
  standalone: true,
  imports: [WidgetBootstrapStatusComponent, WorkspaceStartupHintOverlaysComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section data-testid="widget-bootstrap-preview" class="preview-shell">
      <p class="preview-note">虚拟状态 · 不读取会话、不写存储、不执行真实回跳</p>
      @if (result()) {
        <p data-testid="widget-bootstrap-preview-result" role="status" class="preview-result">{{ result() }}</p>
      }
    </section>
    <main class="bootstrap-stage">
      <app-widget-bootstrap-status
        [message]="statusMessage()"
        [role]="statusRole()"
        [visible]="statusVisible()" />
      <app-workspace-startup-hint-overlays [template]="surface" />
    </main>
  `,
  styles: [`
    :host { display: block; min-height: 240px; }
    .preview-shell {
      position: fixed; top: 8px; left: 50%; z-index: 10020;
      display: grid; gap: 8px; width: min(92vw, 520px);
      transform: translateX(-50%); pointer-events: none;
    }
    .preview-note, .preview-result { margin: 0; padding: 8px 12px; border-radius: 10px; font-size: 12px; line-height: 1.5; }
    .preview-note { color: var(--theme-text, #57534e); background: var(--theme-bg, #f5f5f4); }
    .preview-result { color: #166534; background: #dcfce7; }
    .bootstrap-stage { min-height: 240px; padding: 24px 0; background: var(--theme-bg, #f9f8f6); color: var(--theme-text, #292524); }
  `],
})
export class DemoWidgetBootstrapPreviewComponent implements OnChanges {
  @Input() state: WidgetBootstrapPreviewState | string = 'session-pending';

  readonly pendingCallback = signal<{ bootstrapPhase: 'owner-context' | 'register' } | null>(null);
  readonly pending = computed(() => this.pendingCallback() !== null);
  readonly statusVisible = signal(true);
  readonly result = signal('');
  readonly callbackCalls = signal(0);

  readonly surface = {
    state: {
      floatingNoticeChrome: {
        blockingStartupHintOverlayVisible: signal(false),
        compactStartupHintBannerVisible: signal(false),
        compactStartupHintBannerTop: signal('12px'),
      },
    },
    startup: {
      pendingAndroidWidgetManualCallback: this.pendingCallback,
      androidWidgetLazyLoad: {
        continueManualCallback: () => this.finish('primary'),
        useIntentFallback: () => this.finish('fallback'),
        dismissManualCallback: () => this.finish('dismiss'),
      },
    },
  } as unknown as WorkspaceShellTemplateSurface;

  constructor() {
    this.reset();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['state']) this.reset();
  }

  statusMessage(): string {
    if (this.state === 'session-unavailable') {
      return '当前登录会话暂不可用；待同步操作未执行，请稍后重试。';
    }
    if (!this.statusVisible()) return '';
    return '正在确认登录会话…';
  }

  statusRole(): 'status' | 'alert' {
    return this.state === 'session-unavailable' ? 'alert' : 'status';
  }

  private reset(): void {
    this.pendingCallback.set(this.state === 'callback-pending' ? { bootstrapPhase: 'owner-context' }
      : this.state === 'callback-register' ? { bootstrapPhase: 'register' } : null);
    this.statusVisible.set(this.state === 'session-pending' || this.state === 'session-unavailable');
    this.result.set(
      this.state === 'callback-dismissed'
        ? '已暂时留在当前页面（预览不执行真实清理）。'
        : this.state === 'callback-finished' ? '已完成最终回跳（预览不执行真实回跳）。' : '',
    );
    this.callbackCalls.set(0);
  }

  private finish(action: 'primary' | 'fallback' | 'dismiss'): void {
    this.callbackCalls.update(value => value + 1);
    if (action === 'dismiss') {
      this.pendingCallback.set(null);
      this.result.set('已暂时留在当前页面（预览不执行真实清理）。');
      return;
    }
    if (this.pendingCallback()?.bootstrapPhase === 'register') {
      this.pendingCallback.set(null);
      this.result.set('已完成最终回跳（预览不执行真实回跳）。');
      return;
    }
    this.pendingCallback.set({ bootstrapPhase: 'register' });
    this.result.set(
      action === 'primary'
        ? '已触发返回小组件（预览不执行真实回跳）。'
        : '已触发兼容模式回跳（预览不执行真实回跳）。',
    );
  }
}
