import { ChangeDetectionStrategy, Component, inject, Input } from '@angular/core';
import { WorkspaceSidebarPanelComponent } from '../core/shell/workspace-sidebar-panel.component';
import { LoginModalComponent } from '../shared/modals/login-modal.component';
import { DemoSidebarPreviewMemory } from './demo-sidebar-preview.providers';

/** A contained real sidebar. All callbacks are local to this fixture instance. */
@Component({
  selector: 'app-demo-sidebar-preview', standalone: true,
  imports: [WorkspaceSidebarPanelComponent, LoginModalComponent], providers: [DemoSidebarPreviewMemory],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="sidebar-preview" [class.mobile-preview]="state === 'mobile' || state === 'mobile-exception-stack'"
      [class.tablet-preview]="state === 'tablet'" data-testid="demo-sidebar-preview" aria-label="项目导航预览">
      <app-workspace-sidebar-panel [template]="memory.surface" />
      <div class="preview-content">
        @if (!memory.isSidebarOpen()) {
          <button type="button" (click)="memory.isSidebarOpen.set(true)">打开项目导航</button>
        }
      </div>
      @if (memory.loginModalOpen()) {
        <app-login-modal
          [initialEmail]="memory.previewLoginEmail()"
          (close)="memory.closePreviewLogin()"
          (login)="memory.submitPreviewLogin()"
          (signup)="memory.submitPreviewSignup()"
          (resetPassword)="memory.submitPreviewReset()"
          (localMode)="memory.submitPreviewLocalMode()" />
      }
    </section>
    <p class="preview-note">同步区展示真实的延迟加载占位；登录窗口只使用虚拟邮箱，不请求认证或写入数据。</p>
    <p role="status" data-testid="sidebar-preview-result">{{ memory.result() }}</p>
  `,
  styles: [`
    :host{display:block;min-width:0}
    .sidebar-preview{position:relative;display:flex;width:640px;max-width:100%;height:700px;overflow:hidden;transform:translateZ(0);contain:layout paint;background:var(--theme-bg,#f9f8f6);border:1px solid var(--theme-border,#e7e5e4)}
    .tablet-preview{width:820px}.mobile-preview{width:390px;height:min(100dvh,800px)}
    .preview-content{flex:1;min-width:0;padding:16px}
    .preview-content button{font-size:12px;border:1px solid var(--theme-border,#d6d3d1);padding:6px 10px;border-radius:6px}
    .preview-note,p[role=status]{font-size:12px;line-height:1.5;margin:12px 0;color:var(--theme-text,#57534e)}
  `],
})
export class DemoSidebarPreviewComponent {
  readonly memory = inject(DemoSidebarPreviewMemory);
  state = 'default';
  @Input({ alias: 'state' }) set stateInput(value: string) {
    this.state = value;
    this.memory.reset(value);
  }
  constructor() { this.memory.reset('default'); }
}