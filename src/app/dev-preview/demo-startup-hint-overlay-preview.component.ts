import {
  ChangeDetectionStrategy,
  Component,
  Input,
  OnChanges,
  SimpleChanges,
  signal,
} from '@angular/core';

import { WorkspaceStartupHintOverlaysComponent } from '../core/shell/workspace-startup-hint-overlays.component';
import type { WorkspaceShellTemplateSurface } from '../core/shell/workspace-shell-template-surface.factory';

type StartupHintPreviewState =
  | 'widget-callback-pending'
  | 'widget-callback-navigation-result'
  | 'widget-callback-dismissed';

/**
 * 真实启动提示覆盖层的隔离预览。
 *
 * 只提供模板实际读取的信号和回调；按钮点击只更新本页结果，不执行真实外部协议跳转。
 */
@Component({
  selector: 'app-demo-startup-hint-overlay-preview',
  standalone: true,
  imports: [WorkspaceStartupHintOverlaysComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section data-testid="startup-hint-preview" class="preview-shell">
      <p class="preview-note">虚拟数据 · 打开链接不会执行真实回跳</p>
      @if (result()) {
        <p data-testid="startup-hint-preview-result" role="status" class="preview-result">{{ result() }}</p>
      }
    </section>
    <app-workspace-startup-hint-overlays [template]="surface" />
  `,
  styles: [`
    .preview-shell {
      position: fixed; top: 8px; left: 50%; z-index: 90;
      display: grid; gap: 8px; width: min(92vw, 520px);
      transform: translateX(-50%); pointer-events: none;
    }
    .preview-note, .preview-result { margin: 0; padding: 8px 12px; border-radius: 10px; font-size: 12px; line-height: 1.5; }
    .preview-note { color: #57534e; background: #f5f5f4; }
    .preview-result { color: #166534; background: #dcfce7; }
  `],
})
export class DemoStartupHintOverlayPreviewComponent implements OnChanges {
  @Input() state: StartupHintPreviewState | string = 'widget-callback-pending';

  readonly pending = signal(false);
  readonly result = signal('');
  readonly callbackCalls = signal(0);
  private readonly blockingStartupHintOverlayVisible = signal(false);
  private readonly compactStartupHintBannerVisible = signal(false);

  readonly surface = {
    state: {
      floatingNoticeChrome: {
        blockingStartupHintOverlayVisible: this.blockingStartupHintOverlayVisible,
        compactStartupHintBannerVisible: this.compactStartupHintBannerVisible,
        compactStartupHintBannerTop: signal('12px'),
      },
    },
    startup: {
      pendingAndroidWidgetManualCallback: this.pending,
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

  private reset(): void {
    this.pending.set(
      this.state === 'widget-callback-pending' || this.state === 'widget-callback-navigation-result',
    );
    this.result.set(this.initialResult());
    this.callbackCalls.set(0);
  }

  private initialResult(): string {
    if (this.state === 'widget-callback-navigation-result') {
      return '已触发返回小组件。若系统未离开，可继续重试或使用兼容模式回跳；预览不会执行跳转。';
    }
    if (this.state === 'widget-callback-dismissed') {
      return '已暂时留在当前页面。';
    }
    return '';
  }

  private finish(action: 'primary' | 'fallback' | 'dismiss'): void {
    this.callbackCalls.update(value => value + 1);
    if (action === 'dismiss') {
      this.pending.set(false);
      this.result.set('已暂时留在当前页面。');
      return;
    }

    // 真实页面在外部协议被静默拦截时会保留待确认卡片，预览也保留以便继续重试。
    this.pending.set(true);
    this.result.set(
      action === 'primary'
        ? '已触发返回小组件。若系统未离开，可继续重试或使用兼容模式回跳；预览不会执行跳转。'
        : '已触发兼容模式回跳。若系统未离开，可重试返回小组件；预览不会执行真实导航。',
    );
  }
}
