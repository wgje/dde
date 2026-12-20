import { ChangeDetectionStrategy, Component, effect, inject, Input, signal, untracked, ViewChild } from '@angular/core';
import type { ColorMode, ThemeType } from '../../models';
import { DockEngineService } from '../../services/dock-engine.service';
import { FocusDockLeaderService } from '../../services/focus-dock-leader.service';
import { PerformanceTierService } from '../../services/performance-tier.service';
import { GateService } from '../../services/gate.service';
import { ProjectStateService } from '../../services/project-state.service';
import { TaskOperationAdapterService } from '../../services/task-operation-adapter.service';
import { ToastService } from '../../services/toast.service';
import { SettingsModalAppearanceComponent } from '../shared/modals/settings-modal-appearance.component';
import { TrashModalComponent } from '../shared/modals/trash-modal.component';
import { GateCardComponent } from '../features/focus/components/gate/gate-card.component';
import { BlackBoxEntryComponent } from '../features/focus/components/black-box/black-box-entry.component';
import { DockStatusMachineComponent } from '../features/parking/components/dock-status-machine.component';
import { DockDailySlotComponent } from '../features/parking/components/dock-daily-slot.component';
import { DockFocusSceneComponent } from '../features/parking/components/dock-focus-scene.component';
import { SettingsModalFocusComponent } from '../shared/modals/settings-modal-focus.component';
import { SettingsModalRoutinesComponent } from '../shared/modals/settings-modal-routines.component';
import { SettingsModalTransferComponent, SettingsTransferAction } from '../shared/modals/settings-modal-transfer.component';
import { SettingsModalBackupComponent, SettingsBackupAction } from '../shared/modals/settings-modal-backup.component';
import { SettingsModalSiyuanComponent, SettingsSiyuanAction } from '../shared/modals/settings-modal-siyuan.component';
import type { LocalBackupRestorePreview, RetryQueueHoldSavedListState } from '../shared/modals/settings-modal/local-backup-ui.service';
import type { RetryQueueDualSourceHoldSummary } from '../../services/retry-queue-dual-source-hold-bundle';
import { DEFAULT_FOCUS_PREFERENCES, FocusPreferences } from '../../models/focus';
import { isDevelopmentDemoWorkspace } from '../../utils/demo-workspace-origin';
import { DemoPreviewMemoryService } from './demo-preview-memory.service';

function emptyRetryHoldSavedState(): RetryQueueHoldSavedListState {
  return { open: false, items: [], nextCursor: null, loading: false, exportingContentDigest: null, error: '', notice: '' };
}

@Component({
  selector: 'app-demo-preview-surfaces',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SettingsModalTransferComponent, SettingsModalBackupComponent, SettingsModalSiyuanComponent, SettingsModalFocusComponent, SettingsModalRoutinesComponent, DockDailySlotComponent, DockFocusSceneComponent, SettingsModalAppearanceComponent, TrashModalComponent, GateCardComponent, BlackBoxEntryComponent, DockStatusMachineComponent],
  providers: [
    DemoPreviewMemoryService,
    { provide: DockEngineService, useExisting: DemoPreviewMemoryService },
    { provide: FocusDockLeaderService, useExisting: DemoPreviewMemoryService },
    { provide: PerformanceTierService, useExisting: DemoPreviewMemoryService },
    { provide: GateService, useExisting: DemoPreviewMemoryService },
    { provide: ProjectStateService, useExisting: DemoPreviewMemoryService },
    { provide: TaskOperationAdapterService, useExisting: DemoPreviewMemoryService },
    { provide: ToastService, useExisting: DemoPreviewMemoryService },
  ],
  template: `
    <section class="preview-surface" [class.settings-layout]="widget() === 'settings'" [class.settings-layout-mobile]="state() === 'layout-mobile'" [attr.data-color-mode]="colorMode()" [attr.data-preview-widget]="widget()" [attr.data-preview-state]="state()">
      @if (widget() === 'settings') {
        <header class="settings-modal-preview-header border-b border-slate-200/60 bg-white dark:border-stone-700 dark:bg-stone-800" data-testid="settings-modal-preview-header">
          <h2 class="text-base font-bold text-slate-800 dark:text-stone-200">系统设置</h2>
          <span class="settings-modal-preview-close text-slate-400 dark:text-stone-500" aria-hidden="true">
            <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </span>
        </header>
      }
      @switch (widget()) {
        @case ('settings') {
          <div class="settings-modal-preview-body" data-testid="settings-modal-preview-body" role="region" aria-label="设置内容预览">
            <section class="settings-preview-account border-b border-slate-200/70 dark:border-stone-700" data-testid="settings-preview-account">
              <span class="settings-preview-account-avatar text-slate-400 dark:text-stone-500" aria-hidden="true">
                <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                </svg>
              </span>
              <span class="settings-preview-account-copy">
                <span class="settings-preview-account-title text-slate-700 dark:text-stone-200">预览模式</span>
                <span class="settings-preview-account-detail text-slate-500 dark:text-stone-400">更改只保存在当前演示页</span>
              </span>
            </section>
            <div class="settings-preview-dashboard rounded-lg border border-slate-200/70 bg-slate-100/70 dark:border-stone-700 dark:bg-stone-800/70" data-testid="settings-preview-dashboard">
              <span class="settings-preview-dashboard-icon rounded-lg bg-slate-700 dark:bg-stone-600 text-white" aria-hidden="true">
                <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                </svg>
              </span>
               <span class="settings-preview-dashboard-copy text-slate-800 dark:text-stone-200">
                 <span class="settings-preview-dashboard-title text-slate-800 dark:text-stone-200">系统仪表盘</span>
               </span>
              <svg class="settings-preview-dashboard-arrow text-slate-400 dark:text-stone-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </div>
          @if (state() !== 'focus' && state() !== 'focus-off' && state() !== 'routines' && state() !== 'routines-completed') {
            <app-settings-modal-appearance [theme]="theme()" [colorMode]="colorMode()" (themeChange)="theme.set($event)" (colorModeChange)="colorMode.set($event)" />
          }
          @if (state().startsWith('data') || state().startsWith('safety') || state().startsWith('attachment') || state().startsWith('retry-hold') || state() === 'all' || state() === 'layout' || state() === 'layout-mobile') {
            <app-settings-modal-transfer [autoResolve]="autoResolve()" [attachmentStatus]="transferMessage()" [restoreStep]="restoreStep()" [restorePreview]="virtualPreview" [restoreResult]="restoreResult()"
              [retryHoldExporting]="retryHoldExporting()" [retryHoldBusy]="retryHoldBusy()" [retryHoldStep]="retryHoldStep()" [retryHoldPreview]="retryHoldPreview()"
              [retryHoldResult]="retryHoldResult()" [retryHoldError]="retryHoldError()" [retryHoldNotice]="retryHoldNotice()"
              [retryHoldSaved]="retryHoldSaved()" (retryHoldSavedExport)="retryHoldSavedExport($event)" (action)="transferAction($event)" />
          }
          @if (state().startsWith('siyuan') || state() === 'all' || state() === 'layout' || state() === 'layout-mobile') {
            <app-settings-modal-siyuan [runtimeMode]="siyuanMode()" [baseUrl]="siyuanUrl()" [tokenMask]="siyuanToken()" [tokenLabel]="'虚拟令牌（不保存授权）'" [extensionSupported]="true" [extensionStatusMessage]="'演示扩展状态：可用'" [connectionStatus]="siyuanMessage()" (runtimeModeChange)="siyuanMode.set(eventValue($event))" (baseUrlChange)="siyuanUrl.set(eventValue($event))" (tokenChange)="siyuanToken.set(eventValue($event))" (submit)="$event.preventDefault()" (action)="siyuanAction($event)" />
          }
          @if (state() === 'focus' || state() === 'focus-off' || state() === 'all' || state() === 'layout' || state() === 'layout-mobile') {
            <app-settings-modal-focus [preferences]="focusPreferences()"
              (gateToggle)="toggleFocus('gateEnabled')" (blackBoxToggle)="toggleFocus('blackBoxEnabled')"
              (strataToggle)="toggleFocus('strataEnabled')" (highReminderChange)="reminderChange('restReminderHighLoadMinutes', $event)"
              (lowReminderChange)="reminderChange('restReminderLowLoadMinutes', $event)" />
          }
          @if (state() === 'routines' || state() === 'routines-completed' || state() === 'all' || state() === 'layout' || state() === 'layout-mobile') {
            <app-settings-modal-routines [slots]="memory.availableDailySlots()" [resetHour]="focusPreferences().routineResetHourLocal"
              [newRoutineTitle]="routineTitle()" [newRoutineMaxCount]="routineMax()"
              (titleChange)="routineTitle.set($event)" (maxCountChange)="routineMax.set($event)" (add)="addRoutine()"
              (resetHourChange)="reminderChange('routineResetHourLocal', $event)" (complete)="memory.dailySlotService.completeDailySlot($event)"
              (toggle)="toggleRoutine($event.id, $event.enabled)" (remove)="memory.dailySlotService.removeDailySlot($event)" />
          }
          @if (state().startsWith('backup') || state() === 'all' || state() === 'layout' || state() === 'layout-mobile') {
            <app-settings-modal-backup [available]="true" [authorized]="backupAuthorized()" [hasHandle]="backupHasHandle()" [directoryName]="'虚拟演示目录'" [needsResume]="backupNeedsResume()" [autoEnabled]="backupAuto()" [intervalLabel]="'5 分钟'" [lastBackupTime]="backupLast()" [restoreStep]="restoreStep()" [files]="virtualFiles" [selectedIndex]="selectedBackup()" [preview]="virtualPreview" [result]="restoreResult()" (action)="backupAction($event)" (selectFile)="selectedBackup.set($event)" />
          }
          @if (state().startsWith('data') || state().startsWith('backup') || state().startsWith('safety') || state().startsWith('attachment') || state().startsWith('siyuan')) {
            <p role="note">这些是真实设置组件。这里只改变虚拟显示数据，不访问文件、目录、扩展或网络。</p>
          }
          @if (state() !== 'layout' && state() !== 'layout-mobile') {
            <p role="status">当前选择：{{ theme() }} · {{ colorMode() }}</p>
          }
          </div>
        } @case ('focus') {
          @if (state() === 'daily' || state() === 'daily-add' || state() === 'daily-completed' || state() === 'fragment') {
            <app-dock-daily-slot />
          } @else {
            <app-dock-status-machine [forcedMode]="state() === 'minimal' ? 'minimal' : 'full'" />
          }
          @if (state() === 'gate') { <app-gate-card /> }
          @if (state() === 'scene' || state() === 'leader-collapse-before' || state() === 'leader-collapse-result' || state() === 'follower-recovery' || state() === 'follower-exported' || state() === 'fragment' || state() === 'zen' || state() === 'burnout') {
            <div class="contained-scene">
              @if (state() === 'follower-recovery' || state() === 'follower-exported') {
                <button type="button" data-testid="follower-recovery-export" (click)="followerRecoveryExported.set(true)">导出安全包</button>
                @if (followerRecoveryExported() || state() === 'follower-exported') { <output data-testid="follower-recovery-result">已保留待核对记录</output> }
              }
              <app-dock-focus-scene [active]="true" [scrimOn]="sceneScrimOn()" [backdropInteractive]="state() !== 'follower-recovery' && state() !== 'follower-exported'" [sceneMode]="sceneMode()" [reducedMotion]="true" [quietPresentation]="true" [keepStageWithScrimOff]="true" />
            </div>
          }
        }
        @case ('daily') { <app-dock-daily-slot /> }
        @case ('gate') { <app-gate-card /> }
        @case ('status') { <app-dock-status-machine [forcedMode]="state() === 'minimal' ? 'minimal' : 'full'" /> }
        @case ('recovery') {
          <div class="contained-overlay">
            <app-trash-modal [show]="true" [projectOwner]="memory.owner" [canPublishUi]="memory.canPublishUi" />
            @if (memory.recoveryPending()) {
              <button type="button" data-testid="recovery-release" (click)="releaseRecovery()">完成恢复</button>
            }
          </div>
          <p role="status">{{ memory.toastMessage() }}</p>
        }
        @case ('black-box') {
          @for (entry of memory.blackBoxEntries(); track entry.id) {
            <app-black-box-entry [entry]="entry" (markRead)="memory.markBlackBoxRead($event)" (markCompleted)="memory.markBlackBoxCompleted($event)" (delete)="memory.deleteBlackBox($event)" />
          }
        }
        @default { <p role="status">此预览没有对应的小部件。</p> }
      }
      @if (widget() === 'settings') {
        <footer class="settings-modal-preview-footer border-t border-slate-200/60 bg-slate-50 dark:border-stone-700 dark:bg-stone-900" data-testid="settings-modal-preview-footer">
          <span class="settings-modal-preview-note text-slate-500 dark:text-stone-400">仅用于查看布局，不会保存设置</span>
          <span class="settings-modal-preview-done rounded-lg bg-slate-800 text-white dark:bg-stone-200 dark:text-stone-900" aria-hidden="true">完成</span>
        </footer>
      }
    </section>
  `,
  styles: [`
    :host { display:block; min-width:0; }
    .preview-surface { position:relative; transform:translateZ(0); padding:16px; color:var(--theme-text,#292524); background:var(--theme-bg,#fafaf9); border-radius:16px; }
    .settings-layout {
      display:flex;
      flex-direction:column;
      width:min(420px,100%);
      max-height:min(85vh,680px);
      min-height:0;
      margin:0 auto;
      padding:0;
      overflow:hidden;
      border:1px solid rgba(148,163,184,.28);
      border-radius:16px;
      background:var(--theme-bg,#f8fafc);
      box-shadow:0 18px 40px rgba(15,23,42,.12);
      color:var(--theme-text,#292524);
    }
    .settings-layout-mobile { width:min(390px,100%); }
    .settings-modal-preview-header, .settings-modal-preview-footer {
      display:flex;
      flex:none;
      align-items:center;
      gap:12px;
    }
    .settings-modal-preview-header { justify-content:space-between; padding:12px 16px; }
    .settings-modal-preview-header h2 { margin:0; font-size:16px; font-weight:700; line-height:24px; }
    .settings-modal-preview-close { display:grid; width:30px; height:30px; place-items:center; border-radius:999px; }
    .settings-modal-preview-body {
      display:grid;
      flex:1 1 auto;
      align-content:start;
      gap:0;
      min-height:0;
      padding:12px;
      overflow-y:auto;
      overscroll-behavior:contain;
    }
    .settings-modal-preview-body > app-settings-modal-focus,
    .settings-modal-preview-body > app-settings-modal-routines,
    .settings-modal-preview-body > app-settings-modal-appearance,
    .settings-modal-preview-body > app-settings-modal-transfer,
    .settings-modal-preview-body > app-settings-modal-backup,
    .settings-modal-preview-body > app-settings-modal-siyuan { display:block; min-width:0; }
    .settings-preview-account { display:flex; align-items:center; gap:12px; padding:12px 4px; }
    .settings-preview-account-avatar { display:grid; flex:none; width:32px; height:32px; place-items:center; border-radius:50%; }
    .settings-preview-account-copy, .settings-preview-dashboard-copy { display:grid; min-width:0; gap:2px; }
    .settings-preview-account-title { font-size:12px; font-weight:700; line-height:16px; }
     .settings-preview-account-detail { font-size:10px; line-height:16px; }
    .settings-preview-dashboard { display:flex; align-items:center; gap:10px; padding:10px; }
    .settings-preview-dashboard-icon { display:grid; flex:none; width:28px; height:28px; place-items:center; }
    .settings-preview-dashboard-title { font-size:12px; font-weight:700; line-height:16px; }
     .settings-preview-dashboard-detail { font-size:10px; line-height:16px; }
    .settings-preview-dashboard-arrow { flex:none; width:13px; height:13px; margin-left:auto; }
    .settings-modal-preview-footer { justify-content:space-between; padding:12px; }
    .settings-modal-preview-note { font-size:11px; line-height:16px; }
    .settings-modal-preview-done { padding:6px 16px; font-size:12px; font-weight:700; line-height:16px; }
    @media (max-width:480px) {
      .preview-surface.settings-layout-mobile {
        width:calc(100vw - 16px);
        margin-inline:calc(50% - 50vw + 8px);
        padding:0;
      }
    }
    .contained-scene { position:relative; transform:translateZ(0); height:240px; overflow:hidden; margin-top:16px; }
    .contained-overlay { position:relative; min-height:480px; transform:translateZ(0); overflow:auto; border-radius:16px; }
    p { margin-top:12px; font-size:12px; }
  `],
})
export class DemoPreviewSurfacesComponent {
  readonly widget = signal('settings');
  readonly state = signal('default');
  readonly followerRecoveryExported = signal(false);
  readonly persistentKey = signal('');
  @Input({ alias: 'persistentKey' }) set persistentKeyInput(value: string) { this.persistentKey.set(value ?? ''); }
  private readonly persistentReady = signal(false);
  @Input({ alias: 'widget' }) set widgetInput(value: string) { this.widget.set(value); }
  @Input({ alias: 'state' }) set stateInput(value: string) { this.state.set(value); }
  private dailySlotComponent: DockDailySlotComponent | undefined;
  private previousPreviewState: string | null = null;
  @ViewChild(DockDailySlotComponent)
  private set dailySlot(component: DockDailySlotComponent | undefined) {
    this.dailySlotComponent = component;
    this.syncDailyAddState(this.state(), true);
  }
  private recoveryRelease: (() => void) | null = null;
  releaseRecovery(): void { this.memory.setRecoveryPendingWait(null); this.recoveryRelease?.(); this.recoveryRelease = null; this.memory.releaseRecovery(); }
  private syncDailyAddState(state = this.state(), force = false): void {
    const daily = this.dailySlotComponent;
    if (!daily || (!force && this.previousPreviewState === state)) return;
    this.previousPreviewState = state;
    daily.showAddForm.set(state === 'daily-add');
  }
  readonly memory = inject(DemoPreviewMemoryService);
  readonly theme = signal<ThemeType>('default');
  readonly colorMode = signal<ColorMode>('light');

  readonly focusPreferences = signal<FocusPreferences>({ ...DEFAULT_FOCUS_PREFERENCES });
  readonly routineTitle = signal('');
  readonly routineMax = signal(1);
  toggleFocus(key: 'gateEnabled' | 'blackBoxEnabled' | 'strataEnabled'): void { this.focusPreferences.update(prefs => ({ ...prefs, [key]: !prefs[key] })); }
  reminderChange(key: 'restReminderHighLoadMinutes' | 'restReminderLowLoadMinutes' | 'routineResetHourLocal', event: Event): void {
    const value = Number((event.target as HTMLSelectElement).value);
    if (Number.isFinite(value)) this.focusPreferences.update(prefs => ({ ...prefs, [key]: value }));
  }
  async addRoutine(): Promise<void> {
    if (!this.routineTitle().trim()) return;
    await this.memory.dailySlotService.addDailySlot(this.routineTitle().trim(), Math.min(24, Math.max(1, this.routineMax())));
    this.routineTitle.set(''); this.routineMax.set(1);
  }
  toggleRoutine(id: string, enabled: boolean): void { this.memory.availableDailySlots.update(slots => slots.map(slot => slot.id === id ? { ...slot, isEnabled: enabled } : slot)); }
  readonly autoResolve = signal(true);
  readonly transferMessage = signal('虚拟附件：2 个文件');
  readonly restoreStep = signal<'idle' | 'list' | 'preview' | 'done'>('idle');
  readonly restoreResult = signal('虚拟恢复完成（没有修改真实数据）');
  readonly backupAuthorized = signal(false);
  readonly backupHasHandle = signal(false);
  readonly backupNeedsResume = signal(false);
  readonly backupAuto = signal(false);
  readonly backupLast = signal('');
  readonly selectedBackup = signal(-1);
  readonly virtualFiles = [{ name: 'demo-backup.json', timestamp: Date.UTC(2026, 0, 1, 12), size: 2048 }];
  readonly virtualPreview: LocalBackupRestorePreview = { projects: 1, tasks: 3, connections: 2, attachmentUploads: 1, actionQueue: 1, retryQueue: 0, deadLetters: 0, conflicts: 0, projectCursors: 1, lastSyncTime: 1, replayLog: 1, lastWriteExplain: 1, taskTombstones: 1, connectionTombstones: 0 };
  readonly retryHoldStep = signal<'idle' | 'loading' | 'preview' | 'restoring' | 'done' | 'error'>('idle');
  readonly retryHoldPreview = signal<RetryQueueDualSourceHoldSummary | null>(null);
  readonly retryHoldResult = signal('');
  readonly retryHoldError = signal('');
  readonly retryHoldNotice = signal('');
  readonly retryHoldBusy = signal(false);
  readonly retryHoldExporting = signal(false);
  readonly retryHoldSaved = signal<RetryQueueHoldSavedListState>(emptyRetryHoldSavedState());
  readonly virtualRetryHoldDigests = [
    `sha256:${'1'.repeat(64)}`,
    `sha256:${'2'.repeat(64)}`,
    `sha256:${'3'.repeat(64)}`,
    `sha256:${'4'.repeat(64)}`,
  ];
  readonly virtualRetryHoldPreview: RetryQueueDualSourceHoldSummary = {
    ownerUserId: 'demo-owner',
    contentDigest: 'sha256:' + 'b'.repeat(64),
    bundleDigest: 'sha256:' + 'a'.repeat(64),
    restorableTo: 'hold-only',
    state: 'held',
    complete: true,
    bothSourcesCaptured: true,
    indexedDbItemCount: 2,
    localStorageItemCount: 1,
    sharedQueueIdCount: 1,
    sharedSameOperationIdCount: 1,
    sharedDifferentOperationIdCount: 0,
    sharedChangedTopLevelKeys: ['actionQueueSupersessions'],
    indexedDbOnlyQueueIdCount: 1,
    localStorageOnlyQueueIdCount: 0,
    quarantinedForeignItemCount: 0,
    quarantinedUnknownOwnerItemCount: 0,
  };
  readonly siyuanMode = signal('extension-relay');
  readonly siyuanUrl = signal('http://127.0.0.1:6806');
  readonly siyuanToken = signal('');
  readonly siyuanMessage = signal('虚拟连接尚未测试');
  eventValue(event: Event): string { return (event.target as HTMLInputElement).value; }
  transferAction(action: SettingsTransferAction): void {
    if (action === 'auto-resolve') this.autoResolve.update(value => !value);
    else if (action === 'retry-hold-export') this.retryHoldNotice.set('证据包已导出（虚拟）。');
    else if (action === 'retry-hold-import') {
      this.retryHoldStep.set('preview');
      this.retryHoldPreview.set(this.virtualRetryHoldPreview);
      this.retryHoldResult.set(''); this.retryHoldError.set(''); this.retryHoldNotice.set('');
    }
    else if (action === 'retry-hold-confirm') {
      this.retryHoldStep.set('done');
      this.retryHoldResult.set('虚拟结果：已保留到隔离待核对区，未写回待同步队列。');
    }
    else if (action === 'retry-hold-cancel') {
      this.retryHoldStep.set('idle'); this.retryHoldPreview.set(null);
      this.retryHoldResult.set(''); this.retryHoldError.set(''); this.retryHoldNotice.set('');
    }
    else if (action === 'retry-hold-reexport') {
      this.retryHoldResult.set('原件已重新导出（虚拟），未访问真实文件。');
    }
    else if (action === 'retry-hold-saved-toggle') {
      const saved = this.retryHoldSaved();
      this.retryHoldSaved.set(saved.open
        ? emptyRetryHoldSavedState()
        : {
            open: true,
            items: this.virtualRetryHoldDigests.slice(0, 2),
            nextCursor: this.virtualRetryHoldDigests[1],
            loading: false,
            exportingContentDigest: null,
            error: '',
            notice: '',
          });
    }
    else if (action === 'retry-hold-saved-load-more') {
      const saved = this.retryHoldSaved();
      if (!saved.open || !saved.nextCursor) return;
      this.retryHoldSaved.set({
        ...saved,
        items: [...this.virtualRetryHoldDigests],
        nextCursor: null,
        loading: false,
        error: '',
        notice: '',
      });
    }
    else if (action === 'retry-hold-saved-close') {
      this.retryHoldSaved.set(emptyRetryHoldSavedState());
    }
    else if (action === 'safety-restore' || action === 'import') this.restoreStep.set('preview');
    else if (action === 'confirm-restore') this.restoreStep.set('done');
    else if (action === 'cancel-restore') this.restoreStep.set('idle');
    else this.transferMessage.set(action.includes('import') ? '虚拟附件已导入：2 个文件' : '虚拟导出完成（没有下载文件）');
  }
  retryHoldSavedExport(contentDigest: string): void {
    const saved = this.retryHoldSaved();
    if (!saved.items.includes(contentDigest)) return;
    this.retryHoldSaved.set({
      ...saved,
      exportingContentDigest: null,
      error: '',
      notice: '已核对并导出原包（虚拟），未写回待同步队列。',
    });
  }

  backupAction(action: SettingsBackupAction): void {
    switch (action) {
      case 'setup': case 'resume': this.backupAuthorized.set(true); this.backupHasHandle.set(true); this.backupNeedsResume.set(false); break;
      case 'revoke': this.backupAuthorized.set(false); this.backupHasHandle.set(false); break;
      case 'toggle': this.backupAuto.update(value => !value); break;
      case 'backup': this.backupLast.set('刚刚（虚拟备份）'); break;
      case 'restore': case 'back': this.restoreStep.set('list'); break;
      case 'preview': this.restoreStep.set('preview'); break;
      case 'confirm': this.restoreStep.set('done'); break;
      case 'cancel': this.restoreStep.set('idle'); break;
    }
  }
  siyuanAction(action: SettingsSiyuanAction): void {
    this.siyuanMessage.set({ save: '虚拟保存完成（没有写入扩展）', test: '虚拟连接测试通过（没有网络请求）', clear: '虚拟缓存已清除', forget: '虚拟授权已移除' }[action]);
  }
  private resetTransferState(state: string): void {
    const retryHoldPreview = state === 'retry-hold-preview';
    const retryHoldDone = state === 'retry-hold-done';
    this.retryHoldStep.set(retryHoldPreview ? 'preview' : retryHoldDone ? 'done' : 'idle');
    this.retryHoldPreview.set(retryHoldPreview || retryHoldDone ? this.virtualRetryHoldPreview : null);
    this.retryHoldResult.set(retryHoldDone ? '虚拟结果：已保留到隔离待核对区，未写回待同步队列。' : '');
    this.retryHoldError.set(''); this.retryHoldNotice.set('');
    this.retryHoldBusy.set(false); this.retryHoldExporting.set(false);
    this.retryHoldSaved.set(state === 'retry-hold-saved-result'
      ? {
          open: true,
          items: this.virtualRetryHoldDigests.slice(0, 2),
          nextCursor: this.virtualRetryHoldDigests[1],
          loading: false,
          exportingContentDigest: null,
          error: '',
          notice: '',
        }
      : emptyRetryHoldSavedState());
    this.restoreStep.set(retryHoldPreview || retryHoldDone ? 'idle' : state.endsWith('-preview') ? 'preview' : state.endsWith('-done') ? 'done' : state === 'backup-list' ? 'list' : 'idle');
    this.backupHasHandle.set(state.startsWith('backup') && state !== 'backup-setup');
    this.backupAuthorized.set(state.startsWith('backup') && state !== 'backup-setup' && state !== 'backup-resume');
    this.backupNeedsResume.set(state === 'backup-resume');
    this.backupAuto.set(state === 'backup-enabled');
    this.backupLast.set(state === 'backup-done' ? '刚刚（虚拟备份）' : '');
    this.siyuanMode.set(state === 'siyuan-direct' ? 'direct' : state === 'siyuan-cache' ? 'cache-only' : 'extension-relay');
    this.transferMessage.set(state === 'attachment-done' ? '虚拟附件已导入：2 个文件' : '虚拟附件：2 个文件');
  }
  sceneScrimOn(): boolean { return this.state() !== 'leader-collapse-result'; }

  sceneMode(): 'steady' | 'fragment' | 'zen' | 'burnout' {
    const state = this.state();
    return state === 'fragment' || state === 'zen' || state === 'burnout' ? state : 'steady';
  }

  constructor() {
    effect(() => {
      const state = this.state();
      const key = this.persistentKey();
      if (this.widget() === 'settings') this.colorMode.set(state === 'dark' ? 'dark' : state === 'system' ? 'system' : 'light');
      const widget = this.widget();
      untracked(() => {
        if (widget === 'settings') {
          this.resetTransferState(state);
          this.focusPreferences.set({ ...DEFAULT_FOCUS_PREFERENCES, ...(state === 'focus-off' ? { gateEnabled: false, strataEnabled: false, blackBoxEnabled: false } : {}) });
          this.memory.resetDailyState(state === 'routines-completed' ? 'daily-completed' : state);
        }
        if (widget === 'recovery') { this.memory.resetRecoveryState(state); if (state === 'pending') this.memory.setRecoveryPendingWait(new Promise(resolve => queueMicrotask(() => this.recoveryRelease = resolve))); }
        if (widget === 'black-box') this.memory.resetBlackBoxState(state);
        if (widget === 'focus' || widget === 'daily') {
          this.memory.resetDailyState(state);
          this.syncDailyAddState(state);
        }
        if (widget === 'focus' || widget === 'status') this.memory.resetStatusState(state);
        this.restorePersistent(key);
        this.persistentReady.set(true);
      });
    });
    effect(() => {
      if (!this.persistentReady()) return;
      const key = this.persistentKey();
      const snapshot = { version: 1, theme: this.theme(), colorMode: this.colorMode(), focusPreferences: this.focusPreferences(), routineTitle: this.routineTitle(), routineMax: this.routineMax(), memory: this.memory.snapshot(), transfer: this.transferSnapshot() };
      if (!this.canPersist(key)) return;
      try { localStorage.setItem(`nanoflow.demo-preview.${key}`, JSON.stringify(snapshot)); } catch { /* the interactive preview remains usable */ }
    });
  }
  private canPersist(key: string): boolean { return /^[a-z][a-z0-9-]{0,40}$/.test(key) && isDevelopmentDemoWorkspace(); }
  private restorePersistent(key: string): void {
    if (!this.canPersist(key)) return;
    try {
      const raw = localStorage.getItem(`nanoflow.demo-preview.${key}`);
      if (!raw) return;
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== 'object') return;
      const data = value as Record<string, unknown>;
      if (data.version !== 1) return;
      this.restoreBasicPreferences(data);
      this.restoreFocusPreferences(data.focusPreferences);
      this.memory.restoreSnapshot(data.memory);
      this.restoreTransferSnapshot(data.transfer);
    } catch { /* preserve malformed bytes and use the in-memory baseline */ }
  }
  private restoreBasicPreferences(data: Record<string, unknown>): void {
      if (data.theme === 'default' || data.theme === 'ocean' || data.theme === 'forest' || data.theme === 'sunset' || data.theme === 'lavender') this.theme.set(data.theme);
      if (data.colorMode === 'light' || data.colorMode === 'dark' || data.colorMode === 'system') this.colorMode.set(data.colorMode);
      if (typeof data.routineTitle === 'string') this.routineTitle.set(data.routineTitle);
      if (typeof data.routineMax === 'number' && data.routineMax >= 1 && data.routineMax <= 24) this.routineMax.set(data.routineMax);
  }
  private restoreFocusPreferences(value: unknown): void {
      if (value && typeof value === 'object') {
        const prefs = value as Record<string, unknown>;
        const defaults = DEFAULT_FOCUS_PREFERENCES;
        const restored = { ...defaults };
        for (const property of ['gateEnabled', 'blackBoxEnabled', 'strataEnabled'] as const) if (typeof prefs[property] === 'boolean') restored[property] = prefs[property];
        for (const property of ['restReminderHighLoadMinutes', 'restReminderLowLoadMinutes', 'routineResetHourLocal'] as const) if (typeof prefs[property] === 'number' && Number.isFinite(prefs[property])) restored[property] = prefs[property];
        this.focusPreferences.set(restored);
      }
  }
  private transferSnapshot() {
    return { autoResolve: this.autoResolve(), transferMessage: this.transferMessage(), restoreStep: this.restoreStep(), backupAuthorized: this.backupAuthorized(), backupHasHandle: this.backupHasHandle(), backupNeedsResume: this.backupNeedsResume(), backupAuto: this.backupAuto(), backupLast: this.backupLast(), selectedBackup: this.selectedBackup(), siyuanMode: this.siyuanMode(), siyuanMessage: this.siyuanMessage() };
  }
  private restoreTransferSnapshot(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    const data = value as Record<string, unknown>;
    const booleans = { autoResolve: this.autoResolve, backupAuthorized: this.backupAuthorized, backupHasHandle: this.backupHasHandle, backupNeedsResume: this.backupNeedsResume, backupAuto: this.backupAuto };
    for (const key of Object.keys(booleans) as (keyof typeof booleans)[]) if (typeof data[key] === 'boolean') booleans[key].set(data[key]);
    const texts = { transferMessage: this.transferMessage, backupLast: this.backupLast, siyuanMessage: this.siyuanMessage };
    for (const key of Object.keys(texts) as (keyof typeof texts)[]) if (typeof data[key] === 'string') texts[key].set(data[key]);
    if (data.restoreStep === 'idle' || data.restoreStep === 'list' || data.restoreStep === 'preview' || data.restoreStep === 'done') this.restoreStep.set(data.restoreStep);
    if (data.siyuanMode === 'extension-relay' || data.siyuanMode === 'direct' || data.siyuanMode === 'cache-only') this.siyuanMode.set(data.siyuanMode);
    if (typeof data.selectedBackup === 'number' && data.selectedBackup >= -1 && data.selectedBackup < this.virtualFiles.length) this.selectedBackup.set(data.selectedBackup);
  }}
