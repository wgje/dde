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
    <section class="dashboard-preview" data-testid="demo-dashboard-preview" [attr.data-preview-state]="state()" [attr.data-color-mode]="previewColorMode()">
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
    /* An explicit light fixture must override an outer dark preview shell. */
    .dashboard-preview[data-color-mode="light"] {
      --theme-bg:#F9F8F6; --theme-sidebar-bg:#F9F8F6; --theme-card-bg:#fff;
      --theme-text:#57534e; --theme-text-dark:#292524; --theme-border:#e7e5e4;
      --theme-primary:#4f46e5; --theme-primary-light:#eef2ff; --theme-accent:#0d9488;
    }
    .dashboard-preview { position:relative; transform:translateZ(0); height:calc(100dvh - 215px); min-height:420px; background:var(--theme-bg); max-height:720px; overflow:hidden; border-radius:16px; }
    .dashboard-preview ::ng-deep app-dashboard-modal > .fixed { position:absolute; inset:0; height:100%; padding:0; }
    .dashboard-preview ::ng-deep app-dashboard-modal > .fixed > div { width:100%; height:100%; max-height:100%; border-radius:16px; box-shadow:none; }
    p { margin-top:8px; font-size:12px; color:var(--theme-text,#292524); }
  `],
})
export class DemoDashboardPreviewComponent implements AfterViewInit {
  readonly state = signal('status');
  readonly previewColorMode = signal<string | null>(null);
  readonly memory = inject(DemoDashboardMemoryService);
  @ViewChild(DashboardModalComponent) private dashboard?: DashboardModalComponent;
  @Input({ alias: 'state' }) set stateInput(value: string) {
    this.state.set(value);
    const explicitLight = value === 'conflicts-design' || value === 'conflicts-design-result'
      || value === 'conflicts-aligned' || value === 'conflicts-aligned-result'
      || value.startsWith('conflicts-metadata-only')
      || value.startsWith('conflicts-connection-only')
      || value.startsWith('conflicts-queue-')
      || value.endsWith('-light');
    this.previewColorMode.set(value.endsWith('-dark') ? 'dark' : explicitLight ? 'light' : null);
    const baseState = value.replace(/-(dark|light)$/, '');
    this.memory.reset(baseState === 'conflicts-empty' ? 'status' : baseState);
    if (baseState === 'queue-completed-before') this.memory.reset('queue');
    if (baseState === 'conflicts-empty') {
      this.memory.currentUserId.set('preview-owner');
      this.memory.queueSize.set(38);
    }
    if (baseState === 'conflicts-design-result') this.memory.message.set('预览结果：云端未执行同步，冲突仍保留。');
    if (baseState === 'conflicts-aligned-result') {
      this.memory.message.set('预览结果：未执行云端同步；原冲突与操作证据仍保留。');
    }
    if (baseState === 'conflicts-metadata-only-result') {
      this.memory.message.set('预览结果：项目信息差异仍待选择；未执行云端写入，冲突仍保留。');
    }
    if (baseState === 'conflicts-connection-only-result') {
      this.memory.message.set('预览结果：连接内容差异仍待选择；未执行云端写入，冲突仍保留。');
    }
    if (baseState === 'conflicts-queue-blocked-result') {
      this.memory.message.set('预览结果：内存队列已清空；未执行云端同步，确认一致仍需另行操作。');
    }
    if (baseState === 'resync-timeout-result') {
      this.memory.message.set('同步暂时未完成 云端结果尚未确认，本地数据已保留；请稍后重新同步核对');
    }
    if (baseState === 'review-sync-result') {
      this.memory.message.set('预览结果：已核对 1 条历史记录，云端已有一致版本；原始证据仍保留。');
    }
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
    const value = this.state().replace(/-(dark|light)$/, '');
    const tab = value.startsWith('safety-export') || value.startsWith('queue') || value.startsWith('legacy-device-') || value === 'review' || value.startsWith('review-recover') || value === 'review-archived' || value.startsWith('failures') || value === 'dismissed' || value === 'dismiss-failed'
      ? 'queue'
      : ['decision-pending', 'decision-ready', 'conflicts', 'conflicts-design', 'conflicts-preview-unconfirmed', 'conflicts-unavailable', 'conflicts-stale-snapshot', 'conflicts-strict-v1-blocked', 'resync-timeout-before', 'resync-timeout-result', 'resolved'].includes(value) || value.startsWith('conflicts-') ? 'conflicts' : 'status';
    if (!this.dashboard) return;
    this.dashboard.setActiveTab(tab);
    if (value === 'failures-focus-compare') {
      const selected = this.memory.deadLetterQueue()[0];
      if (selected) {
        const evidence = this.memory.inspectRemoteFocusConflict(selected);
        this.dashboard.focusComparison.set({ selected, evidence });
      }
    } else this.dashboard.focusComparison.set(null);
    if (value === 'queue-position-recovery-result') {
      this.dashboard.manualSyncResult.set({ title: '位置已保存', message: '重新打开流程图可查看。联网后会继续同步。' });
    }
    if (value === 'failures-focus-result') {
      this.dashboard.conflictRecoveryMessage.set({
        kind: 'success',
        text: '已采用云端专注版本，本地副本已保留。',
      });
    } else if (value === 'failures-focus-deferred-result') {
      this.dashboard.conflictRecoveryMessage.set({ kind: 'warning', text: '已保留云端版本，本机尚未刷新。' });
    } else if (value === 'failures-focus-queued-result') {
      this.dashboard.conflictRecoveryMessage.set({ kind: 'success', text: '本地专注更改已排队等待同步。' });
    } else if (value === 'failures-task-replay-result') {
      this.dashboard.conflictRecoveryMessage.set({
        kind: 'success',
        text: '原操作已重新排队，等待同步。其他版本已留存。',
      });
    } else {
      this.dashboard.conflictRecoveryMessage.set(null);
    }
    if (value === 'failures-task-write-result') {
      this.dashboard.manualSyncResult.set({
        title: '删除操作已重新排队',
        message: '原始任务删除仍待同步；尚未收到云端成功确认。',
      });
    }
    if (value === 'queue-blocked-result') this.dashboard.manualSyncResult.set({ title: '同步暂未推进', message: '仍有 3 项待同步。另一窗口正在同步，请稍后重试。' });
    if (value === 'queue-completed-result' || value === 'queue-completed-before') {
      this.dashboard.manualSyncResult.set({ title: '本次已同步 1 项',
        message: '另有 1 项冲突、失败或历史记录待核对。', requiresConflictReview: true,
        completedSync: { ownerUserId: this.memory.currentUserId(), explanations: [] } });
    }
    if (value === 'conflicts-queue-unknown') this.dashboard.manualSyncResult.set(null);
    if (value === 'conflicts-queue-unknown-result') {
      this.dashboard.manualSyncResult.set({
        title: '本地队列已确认',
        message: '队列已重新读取；后台仍会按原同步策略处理，未自动确认或归档冲突。',
      });
    }
    if (value === 'queue-storage-result') {
      this.dashboard.localStorageCheckMessage.set('本地队列已确认可写；云端同步仍需另行确认。');
    }
    if (value === 'resync-timeout-result') {
      this.dashboard.manualSyncResult.set({
        title: '同步暂时未完成',
        message: '云端结果尚未确认，本地数据已保留；请稍后重新同步核对',
      });
    }
    if (value === 'review-recover-blackbox-divergent-result') {
      const operationId = this.memory.legacyReviewOperationId();
      this.dashboard.legacyReviewResult.set({
        kind: 'review',
        operationId: operationId ?? undefined,
        message: '云端已有不同版本，原记录仍保留。可保留云端并归档，或以本地新建操作。',
      });
      this.dashboard.legacyReviewRestorableOperationId.set(operationId);
    }
    if (value === 'review-recover-unknown-result') {
      this.dashboard.legacyReviewResult.set({
        kind: 'unknown',
        message: '本次核对尚无结果，原记录仍保留。请稍后重试。',
      });
    }
    if (value === 'review-sync-result') {
      this.dashboard.manualSyncResult.set({
        title: '本轮处理结束',
        message: '历史记录已核对 1 条：云端匹配 1 条；原始证据仍保留。',
      });
    }
    if (value === 'queue-retrying') {
      this.dashboard.isRetrying.set(true);
      this.dashboard.manualSyncStage.set('正在重试未确认更改…');
    }
    if (tab === 'queue' && value !== 'queue') this.dashboard.showDeadLetters.set(true);
  }
}
