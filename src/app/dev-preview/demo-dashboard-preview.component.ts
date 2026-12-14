import { ConflictModalComponent } from '../shared/modals/conflict-modal.component';
import { AfterViewInit, ChangeDetectionStrategy, Component, inject, Input, signal, ViewChild } from '@angular/core';
import { DashboardModalComponent } from '../shared/modals/dashboard-modal.component';
import { DEMO_DASHBOARD_PROVIDERS, DemoDashboardMemoryService } from './demo-dashboard-preview.providers';

@Component({
  selector: 'app-demo-dashboard-preview',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [DashboardModalComponent, ConflictModalComponent],
  providers: DEMO_DASHBOARD_PROVIDERS,
  template: `
    <section class="dashboard-preview" data-testid="demo-dashboard-preview" [attr.data-preview-state]="state()" [class.design-parity]="state() === 'conflicts-design'">
      @if (state() === 'resolution' || state() === 'resolution-stale') {
        <app-conflict-modal [conflictData]="memory.resolutionData"
          (resolveLocal)="resolveFixture()" (resolveRemote)="resolveFixture()"
          (resolveMerge)="resolveFixture()" (applyPlan)="resolveFixture()"
          (cancel)="memory.info('Preview remains open')" />
      } @else {
      <app-dashboard-modal (close)="memory.info('演示面板保持打开，可继续试用。')" />
      }
    </section>
    <p role="status">{{ memory.message() }}</p>
  `,
  styles: [`
    :host { display:block; min-width:0; }
    .dashboard-preview { position:relative; transform:translateZ(0); height:calc(100dvh - 215px); min-height:420px; max-height:720px; overflow:hidden; border-radius:16px; }
    .dashboard-preview ::ng-deep app-dashboard-modal > .fixed { position:absolute; inset:0; height:100%; padding:0; }
    .dashboard-preview ::ng-deep app-dashboard-modal > .fixed > div { width:100%; height:100%; max-height:100%; border-radius:16px; box-shadow:none; }
    .dashboard-preview.design-parity { height:760px; min-height:760px; max-height:none; max-width:420px; border-radius:24px; margin-inline:auto; }
    .design-parity ::ng-deep app-dashboard-modal > .fixed > div { border-radius:24px; }
    @media(max-width:639px) { .dashboard-preview.design-parity { height:720px; min-height:720px; border-radius:0; width:calc(100% + 32px); max-width:none; margin-left:-16px; margin-right:-16px; } .design-parity ::ng-deep app-dashboard-modal > .fixed > div { border-radius:0; } }
    p { margin-top:8px; font-size:12px; color:var(--theme-text,#292524); }
  `],
})
export class DemoDashboardPreviewComponent implements AfterViewInit {
  readonly state = signal('status');
  readonly memory = inject(DemoDashboardMemoryService);
  @ViewChild(DashboardModalComponent) private dashboard?: DashboardModalComponent;
  @Input({ alias: 'state' }) set stateInput(value: string) {
    this.state.set(value);
    this.memory.reset(value);
    this.applyFixtureTab();
  }
  async resolveFixture(): Promise<void> {
    const data = this.memory.resolutionData;
    if (!data || !(await this.memory.resolveConflict(data.projectId))) {
      this.memory.message.set('预览未执行云端同步；冲突记录仍保留。');
      return;
    }
    this.state.set('resolved');
  }
  ngAfterViewInit(): void {
    queueMicrotask(() => this.applyFixtureTab());
  }
  private applyFixtureTab(): void {
    const value = this.state();
    const tab = value.startsWith('safety-export') || value === 'queue' || value.startsWith('failures') || value === 'dismissed' || value === 'dismiss-failed'
      ? 'queue'
      : ['decision-pending', 'decision-ready', 'conflicts', 'conflicts-design', 'conflicts-preview-unconfirmed', 'conflicts-unavailable', 'conflicts-stale-snapshot', 'conflicts-strict-v1-blocked', 'resolved'].includes(value) ? 'conflicts' : 'status';
    if (!this.dashboard) return;
    this.dashboard.setActiveTab(tab);
    if (tab === 'queue' && value !== 'queue') this.dashboard.showDeadLetters.set(true);
  }
}
