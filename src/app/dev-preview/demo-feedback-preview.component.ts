import type { DeadLetterItem, QueuedAction } from '../../services/action-queue.types';
import { ChangeDetectionStrategy, Component, Injectable, inject, Input, signal, computed, ViewChild, type AfterViewInit } from '@angular/core';
import type { ParkingNotice, Task } from '../../models';

import { SyncStatusComponent } from '../shared/components/sync-status.component';
import { SyncQueueStatusProjectionService } from '../shared/components/sync-queue-status-projection.service';
import { ToastContainerComponent } from '../shared/components/toast-container.component';
import { OfflineBannerComponent } from '../shared/components/offline-banner.component';
import { NetworkAwarenessService } from '../../services/network-awareness.service';
import { PwaInstallPromptBannerComponent } from '../shared/components/pwa-install-prompt-banner.component';
import { ParkingNoticeComponent } from '../features/parking/parking-notice.component';
import { ActionQueueService } from '../../services/action-queue.service';
import { SyncStateService } from '../core/services/sync/sync-state.service';
import { SyncCoordinatorService } from '../../services/sync-coordinator.service';
import { ProjectStateService } from '../../services/project-state.service';
import { AuthService } from '../../services/auth.service';
import { ConflictStorageService } from '../../services/conflict-storage.service';
import { RetryQueueService } from '../core/services/sync/retry-queue.service';
import type { RetryQueueItem } from '../core/services/sync/retry-queue.types';
import { ToastService, type ToastMessage } from '../../services/toast.service';
import { LoggerService } from '../../services/logger.service';
import { UiStateService } from '../../services/ui-state.service';
import { ANDROID_INSTALL_HINT, PwaInstallPromptService } from '../../services/pwa-install-prompt.service';
import { ParkingService } from '../../services/parking.service';
import { SimpleReminderService } from '../../services/simple-reminder.service';
import { DisasterBackupService } from '../../services/disaster-backup.service';
import { GateService } from '../../services/gate.service';
import { AppLifecycleReloadCoordinator } from '../../services/app-lifecycle-reload.coordinator';
import { MODAL_ASSET_RECOVERY_NOTICE } from '../core/services/modal-loader-flow';
import { FULLSCREEN_DENIED_NOTICE } from '../core/shell/android-browser-fullscreen.service';
import type {
  RetryQueueRawEvidencePackage,
  RetryQueueRawInspectReason,
} from '../../services/retry-queue-raw-evidence';
import {
  demoRawExportMode,
  demoRawExportResultMessage,
  demoRetryQueueRawEvidence,
  demoStrictExportFailure,
  type DemoRawExportMode,
} from './demo-raw-evidence.fixture';
@Injectable()
export class DemoFeedbackMemory {
  readonly messages = signal<ToastMessage[]>([]);
  readonly hasMessages = computed(() => this.messages().length > 0);
  readonly isMobile = signal(false);
  readonly isOnline = computed(() => this.syncState().isOnline);
  readonly result = signal('');
  readonly promptVisible = signal(true);
  private readonly androidInstall = signal(false);
  readonly activeNotice = signal<ParkingNotice | null>(null);
  readonly pendingNotices = signal<ParkingNotice[]>([]);
  readonly isActive = signal(false);
  readonly accountId = signal<string | null>(null);
  readonly syncState = signal({
    isOnline: true, isSyncing: false, syncError: null, backgroundSyncNotice: null as string | null,
    cloudSyncPausedReason: null as 'no-session' | 'refresh-failed' | 'upgrade-required' | null,
    sessionExpired: false, offlineMode: false, pendingCount: 0, lastSyncTime: null as string | null,
  });
  readonly pendingActions = signal<QueuedAction[]>([]);
  readonly queueSize = signal(0);
  readonly deadLetterSize = signal(0);
  readonly deadLetterQueue = signal<DeadLetterItem[]>([]);
  readonly queueFrozen = signal(false);
  readonly queueFreezeReason = signal<string | null>(null);
  readonly legacyReviewCount = signal(0);
  readonly retryQueueSnapshot = signal<{ status: 'ready' | 'unknown'; items: RetryQueueItem[] }>({ status: 'ready', items: [] });
  private readonly retryQueueStateListeners = new Set<() => void>();
  readonly conflictCount = signal(0);
  readonly hasUnresolvedConflicts = signal(false);
  readonly isProcessing = signal(false);
  readonly isLoadingRemote = signal(false);
  private exportMode: DemoRawExportMode = 'safe';

  subscribeToOwnerStorageLoadStateChanges(listener: () => void): () => void { void listener; return () => {}; }
  getCurrentOwnerStorageLoadState(): 'loaded' { return 'loaded'; }
  getOwnerItemsSnapshot(ownerUserId: string): { status: 'ready'; items: RetryQueueItem[] } | { status: 'unknown' } {
    const snapshot = this.retryQueueSnapshot();
    if (snapshot.status !== 'ready' || ownerUserId !== this.currentUserId()) return { status: 'unknown' };
    return { status: 'ready', items: structuredClone(snapshot.items) };
  }
  subscribeToPendingWriteStateChanges(listener: () => void): () => void {
    this.retryQueueStateListeners.add(listener);
    return () => { this.retryQueueStateListeners.delete(listener); };
  }
  setRetryQueueProjection(status: 'ready' | 'unknown', count = 0): void {
    const ownerUserId = this.currentUserId() ?? 'preview-owner';
    const items = status === 'ready'
      ? Array.from({ length: count }, (_, index): RetryQueueItem => ({
          id: crypto.randomUUID(), type: 'task', operation: 'upsert',
          data: {
            id: crypto.randomUUID(), title: `预览待同步任务 ${index + 1}`, content: `预览待同步内容 ${index + 1}`,
            stage: null, parentId: null, order: index, rank: index, status: 'active', x: 0, y: 0,
            createdDate: new Date().toISOString(), displayId: `P-${index + 1}`,
          },
          projectId: crypto.randomUUID(), retryCount: 1, createdAt: Date.now(), sourceUserId: ownerUserId,
          operationId: crypto.randomUUID(),
          lastFailure: { errorType: 'unknown', message: '预览：远端结果待确认', recordedAt: Date.now(), remoteOutcome: 'unknown' },
        }))
      : [];
    this.retryQueueSnapshot.set({ status, items });
    this.notifyRetryQueueStateListeners();
  }
  private seedTaskHandoff(): void {
    this.accountId.set('preview-user');
    this.setRetryQueueProjection('ready', 1);
    const [item] = this.retryQueueSnapshot().items;
    const writeIntent = 'task_structure_update';
    this.retryQueueSnapshot.set({ status: 'ready', items: [{ ...item, writeIntent }] });
    this.pendingActions.set([{
      id: crypto.randomUUID(), operationId: item.operationId, entityId: item.data.id, entityType: 'task',
      type: 'update', retryCount: 0, timestamp: item.createdAt, priority: 'normal',
      payload: { task: item.data as Task, projectId: item.projectId!, sourceUserId: item.sourceUserId, writeIntent },
    }]);
  }

  private resetRetryQueueProjection(): void { this.retryQueueSnapshot.set({ status: 'ready', items: [] }); this.notifyRetryQueueStateListeners(); }
  private notifyRetryQueueStateListeners(): void {
    for (const listener of [...this.retryQueueStateListeners]) {
      try { listener(); } catch { /* Preview listeners remain isolated from fixture state. */ }
    }
  }

  reset(state: string): void {
    const offlineStartup = state === 'mobile-offline-startup';
    this.isMobile.set(['mobile-offline-startup', 'pwa-android', 'pwa-fullscreen-denied'].includes(state));
    const isExpired = state === 'sync-expired';
    const isPaused = state === 'sync-paused';
    const isUpgradeRequired = state === 'sync-upgrade-required';
    const isRawInspectState = ['sync-raw-inspect', 'sync-raw-inspect-result'].includes(state);
    this.exportMode = state.startsWith('sync-') ? demoRawExportMode(state) : 'safe';
    this.pendingActions.set([]);
    this.messages.set([]);
    this.activeNotice.set(null);
    this.pendingNotices.set([]);
    this.accountId.set(isExpired || isPaused || isUpgradeRequired || state === 'sync-restored' || isRawInspectState ? 'preview-user' : null);
    this.syncState.set({
      isOnline: !offlineStartup, isSyncing: false, syncError: null, backgroundSyncNotice: null as string | null,
      cloudSyncPausedReason: isUpgradeRequired ? 'upgrade-required' : isPaused ? 'no-session' : null, sessionExpired: isExpired,
      offlineMode: false, pendingCount: 0, lastSyncTime: null,
    });
    this.queueFrozen.set(state === 'sync-frozen');
    this.queueFreezeReason.set(state === 'sync-frozen' ? 'durable-storage-unverified' : null);
    this.queueSize.set(state === 'sync-frozen' ? 2 : 0);
    this.legacyReviewCount.set(['sync-review', 'sync-review-embedded', 'mobile-sync-review', 'sync-exported'].includes(state) ? 3 : 0); this.resetRetryQueueProjection();
    this.result.set(state === 'sync-raw-inspect-result'
      ? (demoRawExportResultMessage(state) ?? '')
      : state === 'sync-exported' ? '完整恢复包已模拟：包含待核对与冲突；未读取真实数据或下载文件' : state === 'sync-panel-result' ? '同步结果面板入口（演示），未执行队列' : '');
    const failures: DeadLetterItem[] = state === 'sync-failures' || isRawInspectState ? [this.deadLetter()] : [];
    if (state === 'mobile-sync-review') failures.push({ ...this.deadLetter(), reason: 'operation_id_payload_mismatch' });
    this.deadLetterQueue.set(failures);
    this.deadLetterSize.set(failures.length);
    if (state === 'sync-compact') this.seedTaskHandoff();
    this.resetNotices(state);
  }

  private resetNotices(state: string): void {
    this.androidInstall.set(state === 'pwa-android');
    this.promptVisible.set(state === 'pwa' || this.androidInstall());
    if (state === 'pwa-fullscreen-denied') this.messages.set([{
      id: crypto.randomUUID(), type: 'warning', ...FULLSCREEN_DENIED_NOTICE, duration: 0, createdAt: Date.now(),
    }]);
    if (state === 'focus-control-request') this.messages.set([{
      id: crypto.randomUUID(), type: 'info', title: '其他标签页正在控制专注', duration: 0,
      createdAt: Date.now(), action: { label: '申请接管', onClick: () => this.result.set('可在此标签页进入 Focus') },
    }]);
    if (state.startsWith('toast')) this.messages.set([{
      id: crypto.randomUUID(), type: state === 'toast-info' ? 'info' : 'success',
      title: '任务已保存', message: '可以继续编辑。', duration: 0,
      createdAt: Date.now(), action: { label: '查看结果', onClick: () => this.result.set('已查看虚拟结果') },
    }]);
    if (state === 'update-ready') this.messages.set([{
      id: crypto.randomUUID(), type: 'info', title: '🚀 发现新版本', message: '软件有更新可用，点击刷新获取最新功能',
      duration: 0, createdAt: Date.now(), action: { label: '立即刷新', pendingLabel: '正在刷新…',
        onClick: async () => { this.setUpdateDeferred(); } },
    }]);
    if (state === 'update-asset-recovery') {
      const { title, message, duration, label, pendingLabel } = MODAL_ASSET_RECOVERY_NOTICE;
      this.messages.set([{
        id: crypto.randomUUID(), type: 'warning', title, message, duration, createdAt: Date.now(),
        action: { label, pendingLabel, onClick: async () => { this.setUpdateDeferred(); } },
      }]);
    }
    if (state === 'update-deferred') this.setUpdateDeferred();
    if (state === 'update-deferred-result') this.result.set('更新已暂缓：本地改动与待同步队列已保留');
    if (state === 'update-applied') this.result.set('新版本已应用');
    if (state === 'parking-reminder') this.activeNotice.set({
      id: crypto.randomUUID(), type: 'reminder', projectId: crypto.randomUUID(), taskId: crypto.randomUUID(),
      taskTitle: '该继续演示任务了', minVisibleMs: 0, fallbackTimeoutMs: 3600000,
      actions: [{ key: 'start-work', label: '切换到此任务' }, { key: 'snooze-5m', label: '5 分钟后' }, { key: 'ignore', label: '忽略' }],
    });
    if (state === 'parking-eviction') this.pendingNotices.set([{
      id: crypto.randomUUID(), type: 'eviction', taskId: crypto.randomUUID(), taskTitle: '虚拟停泊任务',
      evictionTokenId: crypto.randomUUID(), minVisibleMs: 0, fallbackTimeoutMs: 3600000,
      actions: [{ key: 'undo-eviction', label: '撤回' }, { key: 'keep-parked', label: '关闭' }],
    }]);
  }

  showSyncPanelPreview(): void { this.result.set('同步结果面板入口（演示），未执行队列'); }
  showConflictPanelPreview(): void { this.result.set('冲突面板入口（演示），未执行队列'); }
  private setUpdateDeferred(): void {
    this.result.set('更新已暂缓：本地改动与待同步队列已保留');
    this.messages.set([{
      id: crypto.randomUUID(), type: 'warning', title: '更新已暂缓',
      message: '本地改动尚未完成安全验证，请保存后再更新',
      duration: 0, createdAt: Date.now(),
    }]);
  }

  private deadLetter(): DeadLetterItem {
    const taskId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    return {
      action: {
        id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityId: taskId, entityType: 'task', type: 'update',
        payload: { task: { id: taskId, title: '保留的任务', content: '', stage: null, parentId: null,
          order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: new Date().toISOString() }, projectId },
        timestamp: Date.now(), retryCount: 0, syncState: 'dead_letter',
      },
      failedAt: new Date().toISOString(), reason: '演示保存失败',
    };
  }

  getCapacityPercent(): number { return 0; }
  getProjectsWithCurrentData(): never[] { return []; }
  async buildLocalBlob(): Promise<never> {
    const failure = demoStrictExportFailure(this.exportMode);
    if (failure) throw failure;
    this.result.set('完整恢复包已模拟：包含待核对与冲突；未读取真实数据或下载文件');
    throw new Error('development-preview-no-download');
  }
  async readRetryQueueRawEvidenceForFailure(
    expected: { ownerUserId: string; authFence: string | null },
    reason: RetryQueueRawInspectReason,
  ): Promise<RetryQueueRawEvidencePackage> {
    if (this.currentUserId() !== expected.ownerUserId
      || this.captureAuthIdentityFence() !== expected.authFence) {
      throw new Error('演示：RetryQueue 证据导出身份已变化');
    }
    return demoRetryQueueRawEvidence(expected.ownerUserId, reason);
  }
  captureAuthIdentityFence(): string { return 'preview-feedback-fence'; }
  currentUserId(): string | null { return this.accountId(); }
  activeProjectId(): null { return null; }
  category(): DemoFeedbackMemory { return this; }
  error(): void {}
  debug(): void {}
  warn(): void {}
  info(title: string, body = ''): void { this.result.set(`${title} ${body}`); }
  success(title: string, body = ''): void { this.result.set(`${title} ${body}`); }
  warning(title: string, body = ''): void { this.result.set(`${title} ${body}`); }
  dismiss(id: string): void { this.messages.update(messages => messages.filter(message => message.id !== id)); }
  canShowInstallPrompt(): boolean { return this.promptVisible(); }
  canInstall(): boolean { return !this.androidInstall(); }
  installHint(): string { return this.androidInstall() ? ANDROID_INSTALL_HINT : '安装虚拟演示应用（不会请求系统权限）'; }
  initialize(): void {}
  async promptInstall(): Promise<boolean> { this.result.set('已模拟安装，没有请求浏览器安装权限'); this.promptVisible.set(false); return true; }
  dismissPrompt(): void { this.promptVisible.set(false); }
  async retryFrozenStorage(): Promise<boolean> { this.result.set('虚拟存储仍待恢复，未发送同步请求'); return false; }
  async processQueue(): Promise<void> { this.queueSize.set(0); }
  async triggerVersionReload(_breadcrumb: unknown, reset: () => void): Promise<void> { this.result.set('已模拟安全更新入口：未激活新版本，未刷新页面'); reset(); }
  async resyncActiveProject(): Promise<{ success: boolean; message: string }> { return { success: true, message: '虚拟同步完成' }; }
  downloadEscapeExport(): void { this.result.set('不下载真实数据'); }
  async retryDeadLetter(itemId: string): Promise<boolean> { this.clearDeadLetter(itemId); return true; }
  dismissDeadLetter(itemId: string, _item?: DeadLetterItem): void { this.clearDeadLetter(itemId); }
  clearDeadLetter(itemId: string): void {
    this.deadLetterQueue.update(items => items.filter(item => item.action.id !== itemId));
    this.deadLetterSize.set(this.deadLetterQueue().length);
  }
  clearDeadLetterQueue(): void { this.deadLetterQueue.set([]); this.deadLetterSize.set(0); }
  async startWork(): Promise<boolean> { this.result.set('已切换虚拟任务'); return true; }
  async snooze5m(): Promise<boolean> { this.result.set('虚拟提醒已延后'); return true; }
  async snooze30m(): Promise<boolean> { return true; }
  async snooze2h(): Promise<boolean> { return true; }
  async cancelReminder(): Promise<boolean> { this.result.set('虚拟提醒已关闭'); return true; }
  handleNoticeFadeout(): void {}
  clearActiveNotice(): void { this.activeNotice.set(null); }
  consumeNotice(): void { this.pendingNotices.set([]); }
  async undoEviction(): Promise<boolean> { this.result.set('虚拟任务已撤回'); return true; }
  async keepParked(): Promise<boolean> { return true; }
  getEvictionToken(): object { return {}; }
}
export const DEMO_FEEDBACK_PROVIDERS = [DemoFeedbackMemory,SyncQueueStatusProjectionService,...[ActionQueueService,SyncStateService,SyncCoordinatorService,ProjectStateService,AuthService,ConflictStorageService,RetryQueueService,ToastService,LoggerService,UiStateService,PwaInstallPromptService,ParkingService,SimpleReminderService,GateService,DisasterBackupService,AppLifecycleReloadCoordinator].map(provide=>({provide,useExisting:DemoFeedbackMemory}))];

@Component({selector:'app-demo-feedback-preview',standalone:true,changeDetection:ChangeDetectionStrategy.OnPush,
 imports:[SyncStatusComponent,ToastContainerComponent,OfflineBannerComponent,PwaInstallPromptBannerComponent,ParkingNoticeComponent],
 providers:[...DEMO_FEEDBACK_PROVIDERS, { provide: NetworkAwarenessService, useExisting: DemoFeedbackMemory }],
 template:`<section class="feedback" data-testid="demo-feedback-preview">
 @switch(state()){@case('sync'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" />}@case('sync-failures'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" />}@case('sync-cleared'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" />}@case('sync-restored'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" [embedded]="true" />}@case('sync-expired'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" [embedded]="true" />}@case('sync-paused'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" [embedded]="true" />}@case('sync-upgrade-required'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" [embedded]="true" />}@case('sync-frozen'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" [embedded]="true" />}@case('sync-review-embedded'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" [embedded]="true" />}@case('mobile-sync-review'){<div style="width:390px;max-width:100%"><app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" [embedded]="true" [sidebarSummary]="true" /></div>}@case('sync-review'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" />}@case('sync-panel-result'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" [embedded]="true" />}@case('sync-raw-inspect'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" />}@case('sync-raw-inspect-result'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" />}@case('sync-exported'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" />}@case('sync-compact'){<app-sync-status (openQueueCenter)="memory.showSyncPanelPreview()" (openConflictCenter)="memory.showConflictPanelPreview()" [compact]="true" />}
 @case('pwa'){<app-pwa-install-prompt-banner top="24px" />}
 @case('pwa-android'){<app-pwa-install-prompt-banner top="24px" />}
 @case('pwa-fullscreen-denied'){<app-toast-container />}
 @case('parking-reminder'){<app-parking-notice />}@case('parking-eviction'){<app-parking-notice />}
 @case('mobile-offline-startup'){<app-offline-banner /><app-toast-container />}
 @default{<app-toast-container />}}
 </section><p role="status">{{memory.result()}}</p>`,styles:[`:host{display:block;min-width:0}.feedback{position:relative;transform:translateZ(0);min-height:300px;padding:16px;border:1px solid #d6d3d1;border-radius:12px}p{font-size:12px;margin-top:10px}`]})
export class DemoFeedbackPreviewComponent implements AfterViewInit {
 readonly state=signal('sync');readonly memory=inject(DemoFeedbackMemory);
 @ViewChild(SyncStatusComponent) private syncStatus?:SyncStatusComponent;
 @Input({alias:'state'})set stateInput(state:string){this.state.set(state);this.memory.reset(state);}
 ngAfterViewInit():void {queueMicrotask(()=>{if(this.state()==='sync-failures')this.syncStatus?.showDeadLetters.set(true);});}
}
