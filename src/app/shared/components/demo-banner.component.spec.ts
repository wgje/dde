import { ComponentFixture, TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { signal } from '@angular/core';
import { DemoBannerComponent } from './demo-banner.component';
import { AuthService } from '../../../services/auth.service';
import { AUTH_CONFIG } from '../../../config';
import { DemoWorkspaceService } from '../../../services/demo-workspace.service';
import { WorkspaceModalCoordinatorService } from '../../../services/workspace-modal-coordinator.service';
import { LOCAL_MODE_CHANGED_EVENT } from '../../../services/guards/auth.guard';

describe('DemoBannerComponent', () => {
  let fixture: ComponentFixture<DemoBannerComponent>;
  let component: DemoBannerComponent;

  beforeEach(() => {
    localStorage.clear();

    TestBed.configureTestingModule({
      imports: [DemoBannerComponent],
      providers: [
        { provide: DemoWorkspaceService, useValue: { mode: 'disabled', isEnabled: () => false, isDevelopmentPreviewAvailable: () => false } },
        { provide: WorkspaceModalCoordinatorService, useValue: {} },
        {
          provide: AuthService,
          useValue: {
            currentUserId: signal<string | null>(null),
          },
        },
      ],
    });

    fixture = TestBed.createComponent(DemoBannerComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('收到本地模式变更事件后应实时刷新显示状态', () => {
    expect(component.showBanner()).toBe(false);

    localStorage.setItem(AUTH_CONFIG.LOCAL_MODE_CACHE_KEY, 'true');
    window.dispatchEvent(new Event(LOCAL_MODE_CHANGED_EVENT));
    fixture.detectChanges();

    expect(component.showBanner()).toBe(true);
  });

  it('暗色样式应只依赖 data-color-mode，不再回退到 .dark 类', () => {
    const styles = ((DemoBannerComponent as unknown as { ɵcmp?: { styles?: string[] } }).ɵcmp?.styles ?? []).join(' ');

    expect(styles).toContain('[data-color-mode="dark"]');
    expect(styles).not.toContain('.dark .demo-banner');
  });

  it('开发演示只显示紧凑目录入口，示例列表不占用工作区', () => {
    TestBed.resetTestingModule();
    localStorage.clear();
    TestBed.configureTestingModule({
      imports: [DemoBannerComponent],
      providers: [
        { provide: DemoWorkspaceService, useValue: { mode: 'demo', isEnabled: () => true, isDevelopmentPreviewAvailable: () => true, openRealWorkspace: () => {}, reset: async () => {}, openFocusExample: () => {} } },
        { provide: WorkspaceModalCoordinatorService, useValue: { openSettings: () => {}, openDashboard: () => {}, openTrashModal: () => {} } },
        { provide: AuthService, useValue: { currentUserId: signal<string | null>(null) } },
      ],
    });
    const compactFixture = TestBed.createComponent(DemoBannerComponent);
    compactFixture.detectChanges();
    expect(compactFixture.nativeElement.querySelector('app-demo-preview-panel')).not.toBeNull();
    expect(compactFixture.nativeElement.querySelector('[data-testid="demo-preview-launcher"]')).not.toBeNull();
    expect(compactFixture.nativeElement.querySelector('[role="dialog"]')).toBeNull();
    expect(compactFixture.nativeElement.querySelector('.examples')).toBeNull();
  });
});
