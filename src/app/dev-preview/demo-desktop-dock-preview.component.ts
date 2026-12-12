import { ChangeDetectionStrategy, Component, ElementRef, Input, OnChanges, AfterViewInit, ViewChild, inject, signal } from '@angular/core';
import { DockConsoleStackComponent } from '../features/parking/components/dock-console-stack.component';
import { DockRadarZoneComponent } from '../features/parking/components/dock-radar-zone.component';
import { DockPlannerQuickEditPanelComponent } from '../features/parking/components/dock-planner-quick-edit-panel.component';
import { DockPlannerQuickEditService } from '../features/parking/services/dock-planner-quick-edit.service';
import { DEMO_DESKTOP_DOCK_PROVIDERS, DemoDesktopDockMemory } from './demo-desktop-dock-preview.providers';
import { shouldPassThroughFocusConsole } from '../features/parking/utils/dock-focus-ui';
@Component({selector:'app-demo-desktop-dock-preview',standalone:true,changeDetection:ChangeDetectionStrategy.OnPush,
  imports:[DockConsoleStackComponent,DockRadarZoneComponent,DockPlannerQuickEditPanelComponent],
  providers:[...DEMO_DESKTOP_DOCK_PROVIDERS,DockPlannerQuickEditService],
  template:`<section class="desktop-preview" aria-label="桌面停泊坞演示">
    @if (isFollowerOverlay()) {
      <div class="follower-stage" #followerStage>
        <button type="button" class="probe-target" data-testid="dock-follower-probe-target" (click)="probeClicks.set(probeClicks() + 1)">新建</button>
        <div class="follower-console">
          <app-dock-console-stack
            [canMutate]="false"
            [class.pointer-events-none]="followerPassThrough"
            [class.pointer-events-auto]="!followerPassThrough"
            [attr.inert]="followerPassThrough ? '' : null" />
        </div>
      </div>
      <p class="probe-readout" data-testid="dock-follower-probe-readout">{{ probeHit() }}</p>
      <p class="probe-readout" data-testid="dock-follower-probe-clicks">按钮点击：{{ probeClicks() }}</p>
      <button type="button" class="probe-run" data-testid="dock-follower-probe-run" (click)="runProbe()">重新探测指针命中</button>
    } @else {
      <div class="console"><app-dock-console-stack /></div>
      <div class="radar"><app-dock-radar-zone [isMobile]="false" [canMutate]="true" [interactive]="true" /></div>
      @if ((state === 'planner' || state === 'planner-complete') && planner.activeEntry()) {<div class="planner"><app-dock-planner-quick-edit-panel (closeRequested)="planner.closePlannerQuickEdit()" /></div>}
    }
  </section>`,
  styles:[`:host{display:block}.desktop-preview{position:relative;min-height:1000px;background:#0f172a;border-radius:20px;overflow:hidden;padding:20px;color:#e2e8f0}.console{position:relative;min-height:480px;transform:translateZ(0)}.radar{position:relative;min-height:440px;transform:translateZ(0)}.planner{position:relative;max-width:600px;margin:auto}.follower-stage{position:relative;min-height:520px}.probe-target{position:absolute;left:64px;top:64px;z-index:0;padding:14px 22px;border-radius:12px;border:1px solid #64748b;background:#1e293b;color:#e2e8f0;font-size:15px}.follower-console{position:absolute;left:24px;top:24px;z-index:1;pointer-events:none}.probe-readout{margin:8px 0 0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;color:#a5b4fc}.probe-run{margin-top:8px;padding:8px 14px;border-radius:10px;border:1px solid #4f46e5;background:#312e81;color:#e0e7ff;font-size:13px}`],
})
export class DemoDesktopDockPreviewComponent implements OnChanges, AfterViewInit {
  @Input() state='console';
  @ViewChild(DockConsoleStackComponent) private console?: DockConsoleStackComponent;
  @ViewChild('followerStage') private followerStage?: ElementRef<HTMLElement>;
  readonly probeHit=signal('未探测');
  readonly probeClicks=signal(0);
  @ViewChild(DockRadarZoneComponent) private radar?: DockRadarZoneComponent;
  readonly memory=inject(DemoDesktopDockMemory);
  readonly planner=inject(DockPlannerQuickEditService);
  constructor(){this.memory.reset('console');}
  isFollowerOverlay():boolean {
    return this.state === 'follower-overlay' || this.state === 'follower-overlay-before';
  }

  /** 只读跟随投影：`-before` 复现修复前「卡片仍接收指针」的状态，供对照。 */
  get followerPassThrough():boolean {
    return this.state === 'follower-overlay'
      && shouldPassThroughFocusConsole({ focusSessionInteractive: true, canMutateDock: false });
  }

  runProbe():void {
    const stage = this.followerStage?.nativeElement;
    const target = stage?.querySelector('[data-testid="dock-follower-probe-target"]') as HTMLElement | null;
    if (!target || typeof document.elementFromPoint !== 'function') { this.probeHit.set('unavailable'); return; }
    const rect = target.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) as HTMLElement | null;
    this.probeHit.set(hit ? `${hit.tagName.toLowerCase()}${hit.className ? '.' + String(hit.className).trim().replace(/\s+/g, '.') : ''}` : 'none');
  }

  ngAfterViewInit():void {
    queueMicrotask(() => {
      if (this.isFollowerOverlay()) this.runProbe();
      if (this.state === "wait-presets" && this.console) this.console.toggleWaitPresets(this.memory.entries()[0].taskId);
      if (this.state === "radar-preview" && this.radar) this.radar.openTaskPreview(this.memory.backupEntries()[0].taskId);
      if (this.state === "radar-panorama" && this.radar) this.radar.setViewMode("panorama");
      if (this.state === "radar-overflow" && this.radar) this.radar.showBackupOverflowPanel.set(true);
    });
  }
  ngOnChanges():void {this.probeHit.set('未探测');this.probeClicks.set(0);this.memory.reset(this.state);this.planner.plannerQuickEditTaskId.set((this.state === 'planner' || this.state === 'planner-complete') ? this.memory.entries()[0].taskId:null);}
}
