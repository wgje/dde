import { ChangeDetectionStrategy, Component, inject, Input } from '@angular/core';
import { WorkspaceSidebarPanelComponent } from '../core/shell/workspace-sidebar-panel.component';
import { LoginModalComponent } from '../shared/modals/login-modal.component';
import { DEMO_FEEDBACK_PROVIDERS, DemoFeedbackMemory } from './demo-feedback-preview.component';
import { DemoSidebarPreviewMemory } from './demo-sidebar-preview.providers';
import { AndroidBrowserFullscreenService } from '../core/shell/android-browser-fullscreen.service';

/** A contained real sidebar. All callbacks are local to this fixture instance. */
@Component({
  selector: 'app-demo-sidebar-preview', standalone: true,
  imports: [WorkspaceSidebarPanelComponent, LoginModalComponent],
  providers: [DemoSidebarPreviewMemory, ...DEMO_FEEDBACK_PROVIDERS,
    { provide: AndroidBrowserFullscreenService, useFactory: () => inject(DemoSidebarPreviewMemory).browserFullscreen },
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="sidebar-preview" [class.mobile-preview]="memory.isMobile()" [class.dark]="state.endsWith('-dark')" [attr.data-color-mode]="state.endsWith('-dark') ? 'dark' : null"
      [class.tablet-preview]="state === 'tablet'" data-testid="demo-sidebar-preview" aria-label="项目导航预览">
      <app-workspace-sidebar-panel [template]="memory.surface" />
      @if (memory.loginModalOpen()) {
        <app-login-modal
          (close)="memory.closeLoginModal()"
          (login)="memory.notePreviewOnlyAuth()"
          (signup)="memory.notePreviewOnlyAuth()"
          (resetPassword)="memory.notePreviewOnlyAuth()"
          (localMode)="memory.notePreviewOnlyAuth()" />
      }
      <div class="preview-content">
        @if (!memory.isSidebarOpen()) {
          <button type="button" (click)="memory.isSidebarOpen.set(true)">打开项目导航</button>
        }
      </div>
    </section>
    <p class="preview-note">只使用本页虚拟数据；不请求麦克风，也不提交认证。</p>
    <p role="status" data-testid="sidebar-preview-result">{{ memory.result() }}</p>
  `,
  styles: [`
    :host{display:block;min-width:0}
    .sidebar-preview{position:relative;display:flex;width:640px;max-width:100%;height:700px;overflow:hidden;transform:translateZ(0);contain:layout paint;background:var(--theme-bg,#f9f8f6);border:1px solid var(--theme-border,#e7e5e4)}
    .sidebar-preview[data-color-mode="dark"]{--theme-bg:#1c1c1e;--theme-sidebar-bg:#202020;--theme-card-bg:#292524;--theme-text:#d6d3d1;--theme-text-dark:#fafaf9;--theme-border:#44403c;--theme-primary:#a5b4fc;--theme-accent:#5eead4}
    .tablet-preview{width:820px}.mobile-preview{width:390px;height:min(100dvh,800px)}
    .preview-content{flex:1;min-width:0;padding:16px}
    .preview-content button{font-size:12px;border:1px solid var(--theme-border,#d6d3d1);padding:6px 10px;border-radius:6px}
    .preview-note,p[role=status]{font-size:12px;line-height:1.5;margin:12px 0;color:var(--theme-text,#57534e)}
  `],
})
export class DemoSidebarPreviewComponent {
  readonly memory = inject(DemoSidebarPreviewMemory);
  readonly feedback = inject(DemoFeedbackMemory);
  state = 'default';
  @Input({ alias: 'state' }) set stateInput(value: string) {
    this.state = value;
    this.memory.reset(value);
    this.feedback.reset(value.startsWith('mobile-session-')
      ? (this.memory.sessionExpired() ? 'sync-expired' : 'sync-restored')
      : 'mobile-sync-review');
  }
  constructor() { this.memory.reset('default'); }
}
