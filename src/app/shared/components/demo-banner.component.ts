import { DEMO_BANNER_STORAGE } from './demo-banner-storage.token';
import { Component, inject, ChangeDetectionStrategy, computed, signal, DestroyRef } from '@angular/core';
import { AuthService } from '../../../services/auth.service';
import { isLocalModeEnabled, LOCAL_MODE_CHANGED_EVENT } from '../../../services/guards/auth.guard';
import { AUTH_CONFIG, FEATURE_FLAGS } from '../../../config';
import { DemoWorkspaceService } from '../../../services/demo-workspace.service';
import { WorkspaceModalCoordinatorService } from '../../../services/workspace-modal-coordinator.service';
import { DemoPreviewPanelComponent } from '../../dev-preview/demo-preview-panel.component';
import {
  DEMO_BANNER_DISMISS_STORAGE_KEY,
  readDemoBannerDismissed,
  resolveDemoBannerVisible,
} from './demo-banner.helpers';

/**
 * Demo 模式横幅组件
 * 
 * 功能：
 * - 当用户处于本地模式（Demo 模式）时，显示提示横幅
 * - 提供快速入口引导用户部署私有实例或登录
 * 
 * 显示时机：
 * - 用户使用本地模式（未登录云端账号）
 * - 或环境变量中启用了 DEMO_MODE
 */
@Component({
  selector: 'app-demo-banner',
  standalone: true,
  imports: [DemoPreviewPanelComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (showBanner()) {
      <div class="demo-banner-shell">
        <div class="demo-banner">
          <div class="banner-content">
            <span class="banner-icon">🎮</span>
            <span class="banner-text">
              @if (demoWorkspace.mode === 'real') {
                <strong>真实工作区</strong><span class="banner-description">：与开发演示的数据分开保存</span>
              } @else if (demoWorkspace.isEnabled()) {
                <strong>开发演示</strong><span class="banner-description">：示例改动仅保存在此演示工作区</span>
              } @else {
                <strong>Demo 模式</strong><span class="banner-description">：数据仅保存在当前浏览器，清除缓存会丢失数据</span>
              }
            </span>
            <div class="banner-actions">
              @if (!demoWorkspace.isDevelopmentPreviewAvailable()) {
                <a
                  href="https://github.com/dydyde/dde#一键部署私有实例"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="banner-btn primary">
                  一键部署私有实例
                </a>
                <button type="button" class="banner-btn secondary" (click)="onLoginClick()">
                  登录 / 注册
                </button>
              }
              @if (demoWorkspace.isDevelopmentPreviewAvailable()) {
                <app-demo-preview-panel />
              }
              @if (demoWorkspace.isEnabled()) {
                <details #demoActions class="demo-quick-actions">
                  <summary class="banner-btn secondary">更多操作</summary>
                  <div class="demo-quick-actions-menu">
                    <button type="button" (click)="demoActions.open = false; demoWorkspace.openRealWorkspace()">打开真实工作区</button>
                    <button type="button" (click)="demoActions.open = false; demoWorkspace.reset()">重置演示数据</button>
                    <button type="button" (click)="demoActions.open = false; modalCoordinator.openSettings()">设置示例</button>
                    <button type="button" (click)="demoActions.open = false; modalCoordinator.openDashboard({ initialTab: 'status' })">状态示例</button>
                    <button type="button" (click)="demoActions.open = false; demoWorkspace.openFocusExample()">Focus 示例</button>
                    <button type="button" (click)="demoActions.open = false; modalCoordinator.openTrashModal()">恢复示例</button>
                  </div>
                </details>
                <button type="button" class="banner-btn secondary" (click)="demoWorkspace.reset()">重置演示</button>
              } @else if (demoWorkspace.isDevelopmentPreviewAvailable()) {
                <button type="button" class="banner-btn secondary" (click)="demoWorkspace.openDemoWorkspace()">打开演示</button>
              }
              <button 
                type="button"
                class="banner-close"
                (click)="dismissBanner()"
                aria-label="关闭提示"
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      </div>
    }
  `,
  styles: [`
    .demo-banner-shell {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      z-index: 40;
      pointer-events: none;
      padding-top: env(safe-area-inset-top, 0px);
    }

    .demo-banner {
      background: linear-gradient(
        135deg,
        color-mix(in srgb, var(--theme-primary) 78%, white 22%) 0%,
        color-mix(in srgb, var(--theme-accent) 82%, #1f2937 18%) 100%
      );
      color: var(--theme-primary-contrast, white);
      padding: 0.625rem 1rem;
      pointer-events: auto;
      font-size: 0.875rem;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
    }

    .banner-content {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      flex-wrap: nowrap;
      max-width: 1200px;
      margin: 0 auto;
    }

    .banner-icon {
      font-size: 1.25rem;
    }

    .banner-text {
      flex: 1 1 0;
      text-align: left;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .banner-text strong {
      font-weight: 600;
    }

    .banner-actions {
      display: flex;
      align-items: center;
      gap: 0.375rem;
      flex-shrink: 0;
      min-width: 0;
    }

    .demo-quick-actions { position: relative; }
    .demo-quick-actions summary { list-style: none; }
    .demo-quick-actions summary::-webkit-details-marker { display: none; }
    .demo-quick-actions-menu {
      position: absolute;
      top: calc(100% + 0.45rem);
      right: 0;
      z-index: 2;
      display: grid;
      gap: 4px;
      min-width: 180px;
      padding: 6px;
      border: 1px solid var(--theme-border, #d6d3d1);
      border-radius: 10px;
      background: var(--theme-bg, #fff);
      color: var(--theme-text, #292524);
      box-shadow: 0 12px 30px rgb(0 0 0 / 18%);
    }
    .demo-quick-actions-menu button {
      padding: 8px 10px;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: inherit;
      text-align: left;
      font: inherit;
      font-size: 0.8125rem;
      cursor: pointer;
    }
    .demo-quick-actions-menu button:hover { background: color-mix(in srgb, currentColor 8%, transparent); }

    .banner-btn {
      padding: 0.375rem 0.875rem;
      border-radius: 0.375rem;
      font-size: 0.8125rem;
      font-weight: 500;
      text-decoration: none;
      cursor: pointer;
      transition: all 0.2s ease;
      white-space: nowrap;
    }

    .banner-btn.primary {
      background: var(--theme-surface-base, white);
      color: var(--theme-primary-text, #667eea);
      border: none;
    }

    .banner-btn.primary:hover {
      background: var(--theme-surface-hover, rgba(255, 255, 255, 0.9));
      transform: translateY(-1px);
    }

    .banner-btn.secondary {
      background: color-mix(in srgb, var(--theme-surface-base) 16%, transparent);
      color: var(--theme-primary-contrast, white);
      border: 1px solid color-mix(in srgb, var(--theme-surface-base) 28%, transparent);
    }

    .banner-btn.secondary:hover {
      background: color-mix(in srgb, var(--theme-surface-base) 24%, transparent);
    }

    .banner-close {
      background: transparent;
      border: none;
      color: color-mix(in srgb, var(--theme-primary-contrast, white) 72%, transparent);
      cursor: pointer;
      padding: 0.25rem 0.5rem;
      font-size: 1rem;
      line-height: 1;
      transition: color 0.2s ease;
    }

    .banner-close:hover {
      color: var(--theme-primary-contrast, white);
    }

    /* Keep the development notice to one compact row so it never covers the work surface. */
    @media (max-width: 800px) {
      .demo-banner {
        padding: 0.4rem 0.625rem;
      }

      .banner-content {
        gap: 0.375rem;
      }

      .banner-icon {
        display: none;
      }

      .banner-text {
        font-size: 0.8rem;
      }

      .banner-actions {
        gap: 0.25rem;
      }

      .banner-btn {
        padding: 0.3rem 0.5rem;
        font-size: 0.75rem;
      }
    }

    @media (max-width: 520px) {
      .demo-banner { padding: 0.3rem 0.45rem; }
      .banner-text { flex: 0 1 auto; font-size: 0.75rem; }
      .banner-description { display: none; }
      .banner-actions { gap: 0.2rem; }
      .banner-btn { padding: 0.28rem 0.38rem; font-size: 0.68rem; }
    }

    /* 深色模式适配 - 使用项目的 data-color-mode 属性 */
    :host-context([data-color-mode="dark"]) .demo-banner {
      background: linear-gradient(
        135deg,
        color-mix(in srgb, var(--theme-primary) 74%, black 26%) 0%,
        color-mix(in srgb, var(--theme-accent) 78%, black 22%) 100%
      );
    }
  `]
})
export class DemoBannerComponent {
  private readonly auth = inject(AuthService);
  private readonly bannerStorage = inject(DEMO_BANNER_STORAGE);
  private readonly demoWorkspace = inject(DemoWorkspaceService);
  private readonly modalCoordinator = inject(WorkspaceModalCoordinatorService);
  private readonly destroyRef = inject(DestroyRef);
  /** 触发本地模式相关计算刷新 */
  private readonly localModeRevision = signal(0);
  private readonly onLocalModeChanged = () => {
    this.localModeRevision.update(value => value + 1);
  };
  
  /** 是否已被用户手动关闭（从 localStorage 恢复） */
  private readonly dismissed = signal(this.loadDismissedState());

  constructor() {
    if (typeof window === 'undefined') {
      return;
    }

    window.addEventListener('storage', this.onStorageChanged);
    window.addEventListener(LOCAL_MODE_CHANGED_EVENT, this.onLocalModeChanged);

    this.destroyRef.onDestroy(() => {
      window.removeEventListener('storage', this.onStorageChanged);
      window.removeEventListener(LOCAL_MODE_CHANGED_EVENT, this.onLocalModeChanged);
    });
  }

  private readonly onStorageChanged = (event: StorageEvent): void => {
    if (event.key === AUTH_CONFIG.LOCAL_MODE_CACHE_KEY || event.key === DEMO_BANNER_DISMISS_STORAGE_KEY) {
      this.onLocalModeChanged();
    }
  };
  
  /** 从 localStorage 读取关闭状态 */
  private loadDismissedState(): boolean {
    return readDemoBannerDismissed(this.bannerStorage);
  }
  
  /** 是否显示 Banner */
  showBanner = computed(() => {
    this.localModeRevision();

    return resolveDemoBannerVisible({
      dismissed: this.dismissed(),
      currentUserId: this.auth.currentUserId(),
      localModeEnabled: this.demoWorkspace.isDevelopmentPreviewAvailable() ? false : isLocalModeEnabled(),
      demoModeEnabled: (FEATURE_FLAGS.DEMO_MODE_ENABLED ?? false)
        || this.demoWorkspace.isDevelopmentPreviewAvailable(),
    });
  });
  
  /**
   * 点击登录按钮
   * 触发登录模态框
   */
  onLoginClick(): void {
    // 清除本地模式标记，让用户可以正常登录
    try {
      this.bannerStorage?.removeItem(AUTH_CONFIG.LOCAL_MODE_CACHE_KEY);
    } catch {
      // 忽略存储错误
    }
    
    // 刷新页面以重新进入登录流程
    window.location.reload();
  }
  
  /**
   * 关闭横幅
   * 持久化到 localStorage，7 天内不再显示
   */
  dismissBanner(): void {
    this.dismissed.set(true);
    try {
      this.bannerStorage?.setItem(
        DEMO_BANNER_DISMISS_STORAGE_KEY,
        JSON.stringify({ timestamp: Date.now() })
      );
    } catch {
      // 忽略存储错误
    }
  }
}
