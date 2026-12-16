import {
  ChangeDetectionStrategy,
  Component,
  Injectable,
  Input,
  OnChanges,
  SimpleChanges,
  inject,
  signal,
} from '@angular/core';

import { WorkspaceStartupHintOverlaysComponent } from '../core/shell/workspace-startup-hint-overlays.component';
import type { WorkspaceShellTemplateSurface } from '../core/shell/workspace-shell-template-surface.factory';
import { GateOverlayComponent } from '../features/focus/components/gate/gate-overlay.component';
import { GateService } from '../../services/gate.service';
import { StrataService } from '../../services/strata.service';
import { SpeechToTextService } from '../../services/speech-to-text.service';
import { BlackBoxService } from '../../services/black-box.service';
import { ToastService, type ToastMessage } from '../../services/toast.service';

import { ToastContainerComponent } from '../shared/components/toast-container.component';
import { AuthService } from '../../services/auth.service';
import { ModalService } from '../../services/modal.service';
import { DynamicModalService } from '../../services/dynamic-modal.service';
import { LoggerService } from '../../services/logger.service';
import { FullRecoveryDownloadService } from '../../services/full-recovery-download.service';

type StartupHintPreviewState =
  | 'widget-callback-pending'
  | 'widget-callback-navigation-result'
  | 'widget-callback-dismissed'
  | 'gate-callback-layer-before'
  | 'gate-callback-layer-result'
  | 'gate-toast-update-before'
  | 'gate-toast-update-result';

@Injectable()
class StartupHintGateMemory {
  readonly active = signal(true);
  readonly completed = signal(false);
  readonly message = signal('');
  readonly progress = signal({ current: 1, total: 3 });
  readonly cardAnimation = signal('idle');
  readonly impactTick = signal(0);
  readonly currentEntry = signal({
    id: 'gate-callback-layer-fixture',
    content: '把昨天留下的想法整理成今天的一步。',
    createdAt: '2026-11-27T08:00:00.000Z',
  });
  readonly isActive = this.active;
  readonly showCompletionMessage = this.completed;
  markAsRead = () => this.message.set('虚拟想法已标记已读');
  markAsCompleted = () => {
    this.active.set(false);
    this.completed.set(true);
    this.message.set('虚拟想法已完成');
  };
  notifyAnimationStarted = () => {};
  onEnteringComplete = () => {};
  onHeaveReadComplete = () => {};
  onHeavyDropComplete = () => {};
  onSettlingComplete = () => {};
}

@Injectable()
class StartupHintRecoveryExportStub {
  readonly exporting = signal(false);
  readonly rawEvidenceAvailable = signal(false);
  async exportRawEvidence(): Promise<void> {
    await Promise.resolve();
  }
  async export(): Promise<void> {
    this.exporting.set(true);
    await Promise.resolve();
    this.exporting.set(false);
  }
}

@Injectable()
class StartupHintToastMemory {
  private readonly messageList = signal<ToastMessage[]>([]);
  readonly messages = this.messageList.asReadonly();
  readonly hasMessages = (): boolean => this.messageList().length > 0;
  /** Keep the fixture card mounted after the action so the result state stays inspectable. */
  readonly dismiss = (): void => {};
  readonly success = (): void => {};
  readonly error = (): void => {};
  readonly warning = (): void => {};
  readonly info = (): void => {};

  reset(onAction: (() => void) | null): void {
    if (!onAction) {
      this.messageList.set([]);
      return;
    }
    this.messageList.set([{
      id: 'gate-toast-update-fixture',
      type: 'info',
      title: '发现新版本',
      message: '软件有更新可用，点击刷新获取最新功能',
      duration: 0,
      createdAt: Date.now(),
      action: { label: '立即刷新', pendingLabel: '正在刷新…', onClick: onAction },
    }]);
  }
}

@Injectable()
class StartupHintAuthMemory {
  readonly isPreviewAuthStub = true;
  readonly sessionExpired = signal(false);
  /** Legacy callback/toast fixtures are authenticated; only auth-specific previews use a missing owner. */
  readonly currentUserId = signal<string | null>('preview-owner');
}

@Injectable()
class StartupHintModalMemory {
  readonly isPreviewModalStub = true;
  shows = 0;
  show = (): void => { this.shows += 1; };
  stackDepth = (): number => 0;
}

@Injectable()
class StartupHintDynamicModalMemory {
  readonly isPreviewDynamicStub = true;
  stackDepth = (): number => 0;
}

/**
 * 真实启动提示覆盖层的隔离预览。
 *
 * 只提供模板实际读取的信号和回调；按钮点击只更新本页结果，不执行真实外部协议跳转。
 */
@Component({
  selector: 'app-demo-startup-hint-overlay-preview',
  standalone: true,
  imports: [WorkspaceStartupHintOverlaysComponent, GateOverlayComponent, ToastContainerComponent],
  providers: [
    StartupHintGateMemory,
    StartupHintRecoveryExportStub,
    StartupHintToastMemory,
    StartupHintAuthMemory,
    StartupHintModalMemory,
    StartupHintDynamicModalMemory,
    { provide: GateService, useExisting: StartupHintGateMemory },
    { provide: FullRecoveryDownloadService, useExisting: StartupHintRecoveryExportStub },
    { provide: StrataService, useValue: { layers: () => [{ date: '2026-11-26' }, { date: '2026-11-25' }] } },
    {
      provide: SpeechToTextService,
      useFactory: () => ({
        isRecording: signal(false),
        isTranscribing: signal(false),
        isSupported: () => false,
        cancelRecording: () => {},
      }),
    },
    { provide: BlackBoxService, useValue: { createDurably: async () => ({ ok: true }) } },
    { provide: ToastService, useExisting: StartupHintToastMemory },
    { provide: AuthService, useExisting: StartupHintAuthMemory },
    { provide: ModalService, useExisting: StartupHintModalMemory },
    { provide: DynamicModalService, useExisting: StartupHintDynamicModalMemory },

    { provide: LoggerService, useValue: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } },
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section data-testid="startup-hint-preview" class="preview-shell">
      <p class="preview-note">虚拟数据 · 打开链接不会执行真实回跳</p>
      @if (result()) {
        <p data-testid="startup-hint-preview-result" role="status" class="preview-result">{{ result() }}</p>
      }
    </section>
    <app-toast-container />
    @if (showGate()) {
      <app-gate-overlay [lockBodyScroll]="false" />
    }
    <app-workspace-startup-hint-overlays [template]="surface" />
  `,
  styles: [`
    .preview-shell {
      position: fixed; top: 8px; left: 50%; z-index: 10020;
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

  private readonly toastMemory = inject(StartupHintToastMemory);

  readonly pending = signal(false);
  readonly result = signal('');
  readonly callbackCalls = signal(0);
  readonly showGate = signal(false);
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
    const gateLayerState = this.isGateLayerState();
    const toastUpdateState = this.isToastUpdateState();
    this.showGate.set(gateLayerState);
    this.pending.set(
      !toastUpdateState &&
      (gateLayerState ||
        this.state === 'widget-callback-pending' ||
        this.state === 'widget-callback-navigation-result'),
    );
    this.toastMemory.reset(
      toastUpdateState
        ? () => this.result.set('已点击立即刷新（预览不刷新页面）。Gate 与更新提示仍保留。')
        : null,
    );
    this.result.set(this.initialResult());
    this.callbackCalls.set(0);
  }

  private isGateLayerState(): boolean {
    return this.state === 'gate-callback-layer-before'
      || this.state === 'gate-callback-layer-result'
      || this.isToastUpdateState();
  }

  private isToastUpdateState(): boolean {
    return this.state === 'gate-toast-update-before' || this.state === 'gate-toast-update-result';
  }

  private initialResult(): string {
    if (this.state === 'gate-toast-update-result') {
      return '已点击立即刷新（预览不刷新页面）。Gate 与更新提示仍保留。';
    }
    if (this.state === 'widget-callback-navigation-result' || this.state === 'gate-callback-layer-result') {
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