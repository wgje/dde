import { ChangeDetectionStrategy, Component, Injectable, Input, OnChanges, ViewChild, inject, signal } from '@angular/core';
import { ActionQueueService } from '../../services/action-queue.service';
import { WorkspaceModalCoordinatorService } from '../../services/workspace-modal-coordinator.service';
import { DockFocusSyncRecoveryComponent } from '../features/parking/components/dock-focus-sync-recovery.component';
import { DemoFeedbackPreviewComponent } from './demo-feedback-preview.component';
import { DemoDashboardPreviewComponent } from './demo-dashboard-preview.component';
import { DockConsoleStackComponent } from '../features/parking/components/dock-console-stack.component';
import { DockMobileDrawerComponent } from '../features/parking/components/dock-mobile-drawer.component';
import { DEMO_DESKTOP_DOCK_PROVIDERS, DemoDesktopDockMemory } from './demo-desktop-dock-preview.providers';

@Injectable()
class DemoFocusSyncMemory {
  readonly sessionId = crypto.randomUUID();
  readonly queueOpen = signal(false);
  readonly deadLetterQueue = () => [{ reason: 'remote-newer', action: {
    entityType: 'focus-session', entityId: this.sessionId, type: 'update',
  } }];
  openDashboard(): void { this.queueOpen.set(true); }
}

@Component({
  selector: 'app-demo-dock-focus-preview',
  standalone: true,
  imports: [DockConsoleStackComponent, DockMobileDrawerComponent, DockFocusSyncRecoveryComponent, DemoDashboardPreviewComponent, DemoFeedbackPreviewComponent],
  providers: [
    ...DEMO_DESKTOP_DOCK_PROVIDERS,
    DemoFocusSyncMemory,
    { provide: ActionQueueService, useExisting: DemoFocusSyncMemory },
    { provide: WorkspaceModalCoordinatorService, useExisting: DemoFocusSyncMemory },
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="focus-preview" aria-label="手机 Focus 停泊坞演示">
      @if (state.startsWith('mobile-focus-sync')) {
        <header class="focus-sync-header">
          <strong>Focus</strong>
          <app-dock-focus-sync-recovery [sessionId]="syncMemory.sessionId" />
        </header>
        @if (state === 'mobile-focus-sync-result' || syncMemory.queueOpen()) {
          <div class="focus-sync-queue"><app-demo-dashboard-preview state="failures-focus-dark" /></div>
        }
      }
      <div class="focus-main" [hidden]="entryFollower || (state === 'mobile-focus-preview' && !returnedToMain)" [attr.inert]="state === 'mobile-focus-open' ? '' : null">
        <app-dock-console-stack [overrideEntries]="memory.consoleEntries()" [canMutate]="true" [spaciousMobile]="true" [quietPresentation]="true" />
      </div>
      <app-dock-mobile-drawer
        [entries]="memory.orderedDockEntries()"
        [projects]="[]"
        [focusActive]="!entryFollower"
        [interactive]="true"
        [readOnly]="entryFollower"
        [allowReadOnlyFocusRequest]="entryFollower"
        (focusRequested)="controlPrompt.set(true)"
        [activeView]="'text'"
        (taskConfirmed)="memory.switchToTask($event)"
        (dismissed)="closeDrawer()" />
      @if (entryFollower && controlPrompt()) {
        <app-demo-feedback-preview state="focus-control-request" />
      }
    </section>
  `,
  styles: [`
    :host { display: block; }
    .focus-preview {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100dvh;
      margin: 0;
      overflow: hidden;
      container-type: size;
      transform: translateZ(0);
      border: 0;
      border-radius: 0;
      background: radial-gradient(ellipse at 50% 42%, #202e26 0%, #111814 68%);
      color: #eef2e9;
      --dock-focus-mobile-width: calc(100cqw - 24px);
      --dock-focus-mobile-height: calc(100cqh - 136px);
    }
    .focus-main {
      position: absolute;
      inset: 52px 12px 52px;
      display: grid;
      place-items: center;
    }
    .focus-main[hidden] { display: none; }
    .focus-sync-header { position: relative; z-index: 1; display: flex; justify-content: space-between; align-items: center; padding: 0 12px; min-height: 52px; }
    .focus-sync-queue { position: absolute; z-index: 2; inset: 52px 8px auto; }
  `],
})
export class DemoDockFocusPreviewComponent implements OnChanges {
  @Input() state = 'mobile-focus';
  @ViewChild(DockMobileDrawerComponent) private drawer?: DockMobileDrawerComponent;
  readonly memory = inject(DemoDesktopDockMemory);
  readonly syncMemory = inject(DemoFocusSyncMemory);
  returnedToMain = false;
  readonly controlPrompt = signal(false);
  get entryFollower(): boolean { return this.state.startsWith('mobile-focus-entry-follower'); }

  constructor() { this.memory.reset('mobile-focus'); }

  ngOnChanges(): void {
    this.returnedToMain = false;
    this.controlPrompt.set(this.state === 'mobile-focus-entry-follower-result');
    this.syncMemory.queueOpen.set(false);
    this.memory.reset('mobile-focus');
    queueMicrotask(() => this.applyState());
  }

  ngAfterViewInit(): void { queueMicrotask(() => this.applyState()); }

  closeDrawer(): void { this.returnedToMain = true; }

  private applyState(): void {
    if (!this.drawer) return;
    const opened = this.state === 'mobile-focus-open' || this.state === 'mobile-focus-preview';
    const candidate = this.memory.comboSelectEntries()[0]?.taskId ?? null;
    this.drawer.opened.set(opened);
    this.drawer.sheetExpanded.set(false);
    this.drawer.previewTaskId.set(this.state === 'mobile-focus-preview' ? candidate : null);
  }
}
