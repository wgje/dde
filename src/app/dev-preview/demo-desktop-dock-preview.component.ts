import { ChangeDetectionStrategy, Component, ElementRef, HostListener, Input, OnChanges, AfterViewInit, ViewChild, inject, signal } from '@angular/core';
import { shouldPassThroughFocusConsole } from '../features/parking/utils/dock-focus-ui';
import { DockConsoleStackComponent } from '../features/parking/components/dock-console-stack.component';
import { DockRadarZoneComponent } from '../features/parking/components/dock-radar-zone.component';
import { DockFocusSceneComponent } from '../features/parking/components/dock-focus-scene.component';
import { DockPlannerQuickEditPanelComponent } from '../features/parking/components/dock-planner-quick-edit-panel.component';
import { DockPlannerQuickEditService } from '../features/parking/services/dock-planner-quick-edit.service';
import { DEMO_DESKTOP_DOCK_PROVIDERS, DemoDesktopDockMemory } from './demo-desktop-dock-preview.providers';
@Component({selector:'app-demo-desktop-dock-preview',standalone:true,changeDetection:ChangeDetectionStrategy.OnPush,
  imports:[DockConsoleStackComponent,DockRadarZoneComponent,DockFocusSceneComponent,DockPlannerQuickEditPanelComponent],
  providers:[...DEMO_DESKTOP_DOCK_PROVIDERS,DockPlannerQuickEditService],
  template:`<section class="desktop-preview" aria-label="桌面停泊坞演示">
    @if (isFollowerOverlay()) {
      <div class="follower-stage" #followerStage>
        <button type="button" class="probe-target" data-testid="dock-follower-probe-target" (click)="probeClicks.set(probeClicks() + 1)">底层操作按钮</button>
        <div class="follower-console">
          <app-dock-console-stack [canMutate]="false" [class.pointer-events-none]="followerPassThrough" [class.pointer-events-auto]="!followerPassThrough" [attr.inert]="followerPassThrough ? '' : null" />
        </div>
      </div>
      <p data-testid="dock-follower-probe-readout">{{ probeHit() }}</p>
      <p data-testid="dock-follower-probe-clicks">按钮点击：{{ probeClicks() }}</p>
      <button type="button" data-testid="dock-follower-probe-run" (click)="runProbe()">重新探测指针命中</button>
    } @else {
    <app-dock-focus-scene [active]="true" [scrimOn]="true" [quietPresentation]="true" [backdropInteractive]="false">
      <div class="stage" [class.compact-layout]="compactViewport()">
      <div class="console"><app-dock-console-stack [quietPresentation]="true" /></div>
        <div class="radar"><app-dock-radar-zone [isMobile]="compactViewport()" [canMutate]="true" [interactive]="true" /></div>
    </div>
    </app-dock-focus-scene>
    }
    @if ((state === 'planner' || state === 'planner-complete') && planner.activeEntry()) {<div class="planner"><app-dock-planner-quick-edit-panel (closeRequested)="planner.closePlannerQuickEdit()" /></div>}
  </section>`,
  styles:[`
    :host { display:block; width:100%; --dock-canvas:#111814; --dock-ink:#eef2e9; }
    .desktop-preview { position:relative; width:100%; height:100dvh; margin:0; background:var(--dock-canvas); color:var(--dock-ink); }
    .stage { position:relative; width:100%; height:100dvh; min-height:580px; }
    .console { position:absolute; inset:0; z-index:1; display:grid; place-items:center; pointer-events:none; }
    .console app-dock-console-stack { pointer-events:auto; }
    .radar { position:absolute; inset:0; z-index:2; pointer-events:none; }
    .planner { position:absolute; z-index:40; inset:40px 20px auto; max-width:600px; margin:auto; }
    .follower-stage { position:relative; min-height:520px; }
    .probe-target { position:absolute; left:64px; top:64px; z-index:0; min-height:44px; }
    .follower-console { position:absolute; left:24px; top:24px; z-index:1; pointer-events:none; }
    @media(max-width:979px) {
      .stage { min-height:560px; }
      .console { position:relative; inset:auto; height:100%; min-height:560px; }
      .radar { position:absolute; inset:0; height:0; min-height:0; }
      .planner { position:fixed; inset:auto 12px calc(12px + env(safe-area-inset-bottom,0px)); width:auto; max-width:none; }
    }
  `],
})
export class DemoDesktopDockPreviewComponent implements OnChanges, AfterViewInit {
  @Input() state='console';
  @ViewChild(DockConsoleStackComponent) private console?: DockConsoleStackComponent;
  @ViewChild(DockRadarZoneComponent) private radar?: DockRadarZoneComponent;
  @ViewChild('followerStage') private followerStage?: ElementRef<HTMLElement>;
  readonly probeHit=signal('未探测');
  readonly probeClicks=signal(0);
  isFollowerOverlay(): boolean { return this.state === 'follower-overlay' || this.state === 'follower-overlay-before'; }
  get followerPassThrough(): boolean {
    return this.state === 'follower-overlay'
      && shouldPassThroughFocusConsole({ focusSessionInteractive: true, canMutateDock: false });
  }
  runProbe(): void {
    const target=this.followerStage?.nativeElement.querySelector('[data-testid="dock-follower-probe-target"]');
    if (!target || typeof document.elementFromPoint !== 'function') { this.probeHit.set('unavailable'); return; }
    const rect=target.getBoundingClientRect();
    const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
    this.probeHit.set(hit ? hit.tagName.toLowerCase() : 'none');
  }
  readonly memory=inject(DemoDesktopDockMemory);
  readonly planner=inject(DockPlannerQuickEditService);
  readonly compactViewport = signal(typeof window !== 'undefined' && window.innerWidth <= 979);
  constructor(){this.memory.reset('console');}
  @HostListener('window:resize') onViewportResize():void { this.compactViewport.set(window.innerWidth <= 979); }
  ngAfterViewInit():void {
    queueMicrotask(() => {
      if (this.isFollowerOverlay()) this.runProbe();
      if (this.state === "wait-presets" && this.console) this.console.toggleWaitPresets(this.memory.entries()[0].taskId);
      if (this.state === "radar-preview" && this.radar) this.radar.openTaskPreview(this.memory.comboSelectEntries()[0].taskId);
      if (this.state === 'radar-stars-preview' && this.radar) this.radar.openTaskPreview(this.memory.entries().find(entry=>entry.status==='wait_finished')!.taskId);
      if (this.state === "radar-panorama" && this.radar) this.radar.setViewMode("panorama");
      if (this.state === "radar-overflow" && this.radar) this.radar.showBackupOverflowPanel.set(true);
    });
  }
  ngOnChanges():void {this.memory.reset(this.state);this.planner.plannerQuickEditTaskId.set((this.state === 'planner' || this.state === 'planner-complete') ? this.memory.entries()[0].taskId:null);}
}
