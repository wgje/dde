import { Component, inject, signal, computed, input, ChangeDetectionStrategy, output, effect, DestroyRef, Injector } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActionQueueService } from '../../../services/action-queue.service';
import { SyncStateService } from '../../core/services/sync/sync-state.service';
import { SyncCoordinatorService } from '../../../services/sync-coordinator.service';
import { AuthService } from '../../../services/auth.service';
import { ConflictStorageService } from '../../../services/conflict-storage.service';
import { RetryQueueService } from '../../core/services/sync/retry-queue.service';
import { FocusConsoleSyncService } from '../../core/services/sync/focus-console-sync.service';
import { ProjectStateService } from '../../../services/project-state.service';
import { DisasterBackupService } from '../../../services/disaster-backup.service';
import { isBackupPreferenceEvidenceIncompleteError } from '../../../services/disaster-backup-preference-evidence';
import { adaptDataSafetyExport } from '../../../services/data-safety-export-evidence';
import { serializeRawEvidence } from '../../../services/data-safety-evidence-json';
import {
  isRetryQueueRawEvidenceIncomplete,
  isRetryQueueRawInspectError,
  retryQueueRawInspectReasonOf,
} from '../../../services/retry-queue-raw-evidence';
import { ToastService } from '../../../services/toast.service';
import { LoggerService } from '../../../services/logger.service';
import { AppLifecycleReloadCoordinator } from '../../../services/app-lifecycle-reload.coordinator';
import { SYNC_CONFIG } from '../../../config/sync.config';
import type { DeadLetterItem, QueuedAction } from '../../../services/action-queue.types';
import {
  isPreservedRemoteFocusConflict as isPreservedRemoteFocusConflictPure,
  projectActionQueueDeadLetterCounts,
} from '../../../services/action-queue-dead-letter-counts.helpers';
import type { LegacyRetryReviewProjection } from '../../core/services/sync/retry-queue-legacy-review-projection';
import { countTaskHandoffOverlap, SyncQueueStatusProjectionService } from './sync-queue-status-projection.service';

/**
 * 同步状态组件
 * 支持紧凑模式和完整模式
 * - 紧凑模式：仅显示小图标和状态文字，适合侧边栏项目列表
 * - 完整模式：显示详细状态，适合弹出面板
 * 
 * 嵌入模式（embedded）：直接显示在侧边栏中而非弹窗
 * 
 * 冲突仓库功能：
 * - 显示冲突红点提示
 * - 用户点击可进入冲突解决中心
 */
@Component({
  selector: 'app-sync-status',
  standalone: true,
  imports: [CommonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './sync-status.component.html',
  styles: [`
    .sync-status-embedded-root {
      min-width: 0;
      border: 0;
      border-radius: 0;
      background: transparent;
    }
    .sync-status-embedded-summary {
      min-height: 2.75rem;
      gap: 0.625rem;
      padding: 0 0.5rem;
    }
    .sidebar-summary {
      display: flex;
      width: 100%;
      height: 2.75rem;
      min-width: 0;
      align-items: center;
      gap: 0.5rem;
      padding: 0 0.5rem;
      border: 0;
      border-radius: 0.375rem;
      background: transparent;
      color: var(--theme-text);
      text-align: left;
      transition: background-color 150ms ease, color 150ms ease;
    }
    .sidebar-summary:hover {
      background: color-mix(in srgb, var(--theme-text) 7%, transparent);
      color: var(--theme-text-dark);
    }
    .sidebar-summary:focus-visible {
      outline: 2px solid color-mix(in srgb, var(--theme-accent) 72%, transparent);
      outline-offset: 1px;
    }
    .sidebar-summary-label {
      min-width: 0;
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.8125rem;
      line-height: 1.125rem;
      font-weight: 500;
    }
    .sidebar-summary-chevron {
      width: 0.875rem;
      height: 0.875rem;
      flex-shrink: 0;
      color: color-mix(in srgb, var(--theme-text) 58%, transparent);
    }
    .sidebar-summary-dot {
      width: 0.625rem;
      height: 0.625rem;
      flex-shrink: 0;
      border-radius: 9999px;
    }
    @media (prefers-reduced-motion: reduce) {
      .sidebar-summary { transition: none; }
    }
  `],
})
export class SyncStatusComponent {
  /**
   * 不计入"X 待同步"用户可见计数的后台实体类型。
   *
   * 这些类型由系统在后台自动同步（无用户显式"保存"动作）：
   * - `focus-session`：专注模式后台快照
   * - `preference`：用户偏好/设置自动持久化
   * - `routine-task` / `routine-completion`：例行任务静默同步
   *
   * 真正应被用户感知的"待同步"只剩 `task / project`（连接 `connection` 走 RetryQueue 路径）。
   *
   * 【2026-05-16 根因修复】之前仅过滤 `focus-session` 导致 preference / routine-* 卡死的同步项
   * 会让侧边栏长期显示 "1 待同步"，用户无法理解来源。
   */
  private static readonly BACKGROUND_PENDING_ENTITY_TYPES = new Set<QueuedAction['entityType']>([
    'focus-session',
    'preference',
    'routine-task',
    'routine-completion',
  ]);

  /**
   * `pendingClearTimer` 在窗口内被频繁重置时的兜底阈值。
   * 1.5s 内反复 0↔1 震荡会让 clear timer 永远不到期，UI 卡在 "1 待同步"。
   * 当窗口内重置次数达到该阈值时，强制按最新值落地以打破死锁。
   */
  private static readonly PENDING_CLEAR_MAX_RESETS = 3;

  private actionQueue = inject(ActionQueueService);
  private syncStateService = inject(SyncStateService);
  private authService = inject(AuthService);
  private conflictStorage = inject(ConflictStorageService);
  private readonly projectState = inject(ProjectStateService);
  private syncCoordinator = inject(SyncCoordinatorService);
  private retryQueue = inject(RetryQueueService);
  private readonly retryQueueProjection = inject(SyncQueueStatusProjectionService);
  private readonly injector = inject(Injector);
  private toastService = inject(ToastService);
  private readonly logger = inject(LoggerService);
  private readonly disasterBackup = inject(DisasterBackupService);
  private readonly reloadCoordinator = inject(AppLifecycleReloadCoordinator);
  private readonly destroyRef = inject(DestroyRef);
  readonly isExportingSafetyPackage = signal(false);
  private readonly PENDING_CLEAR_DELAY_MS = 1500;
  private pendingClearTimer: ReturnType<typeof setTimeout> | null = null;
  /** 当前 pendingClearTimer 已被重置的次数，达到 PENDING_CLEAR_MAX_RESETS 后强制落地 */
  private pendingClearResetCount = 0;
  
  // 输入属性 - 是否使用紧凑模式
  compact = input(false);
  // 输入属性 - 是否使用嵌入模式（直接显示在侧边栏中）
  embedded = input(false);
  /** 手机侧栏只保留一行摘要；详细诊断进入队列中心。 */
  sidebarSummary = input(false);
  
  // 输出事件 - 打开冲突解决中心
  readonly openConflictCenterEvent = output<void>({ alias: 'openConflictCenter' });
  readonly openQueueCenterEvent = output<void>({ alias: 'openQueueCenter' });
  
  /** 用户是否已登录 */
  readonly isLoggedIn = computed(() => !!this.authService.currentUserId());
  
  // 状态
  showDeadLetters = signal(false);
  isExpanded = signal(false);
  /** 本地重试状态（用于禁用按钮防止重复点击） */
  isRetrying = signal(false);
  /** 重新同步状态 */
  isResyncing = signal(false);
  /** PWA 更新动作进行中，避免重复激活或刷新 */
  readonly isApplyingUpdate = signal(false);
  readonly archivingFocusConflict = signal<string | null>(null);
  
  // 从服务获取状态
  /**
   * 用户可感知的待同步数量。
   * `focus-session` 由停泊坞后台自动快照推送周期性产生，不应把状态条抖成“1 待同步”。
   */
  private readonly visiblePendingActions = computed(() =>
    this.actionQueue.pendingActions().filter(action => this.isUserVisiblePendingAction(action))
  );
  readonly actionQueuePendingCount = computed(() => this.visiblePendingActions().length);
  readonly retryQueuePendingCount = computed(() => {
    const projection = this.retryQueueProjection.projection();
    if (projection.ownerScoped) {
      return projection.ready ? projection.items.length : 0;
    }
    return this.syncStateService.syncState().pendingCount;
  });
  readonly hasRetryQueueBacklog = computed(() => this.retryQueuePendingCount() > 0);
  readonly pendingSyncTotal = computed(() => {
    const retryCount = this.retryQueuePendingCount();
    if (retryCount === 0) return this.pendingCount();
    const projection = this.retryQueueProjection.projection();
    const actions = this.visiblePendingActions();
    const overlap = projection.ownerScoped && projection.ready
      ? countTaskHandoffOverlap(this.authService.currentUserId(), actions, projection.items)
      : 0;
    return actions.length + retryCount - overlap;
  });
  /**
   * 后台交接通道而非单纯积压：worker 空闲时仅保留队列项不能伪装成正在同步。
   * partial-handoff notice 仍使用 quiet 背景通道，避免旧终态 notice 被误显示为绿。
   */
  readonly isBackgroundRetrying = computed(() =>
    this.actionQueuePendingCount() === 0 &&
    this.backgroundSyncNotice() !== null &&
    (this.isSyncing() || this.isLoadingRemote() || this.isProcessing()
      || this.isResyncing() || this.isRetrying())
  );
  private readonly isQuietPendingQueueState = computed(() =>
    this.actionQueuePendingCount() === 0 &&
    (this.isBackgroundRetrying() || this.hasRetryQueueBacklog() || this.backgroundSyncNotice() !== null)
  );
  private readonly ownerStorageRevision = signal(0);
  readonly isQueueStorageReady = computed(() => {
    const ownerUserId = this.authService.currentUserId();
    this.ownerStorageRevision();
    if (this.actionQueue.getCurrentOwnerStorageLoadState() !== 'loaded') {
      return false;
    }
    return ownerUserId === null || this.retryQueueProjection.projection().ready;
  });
  readonly queueStorageUnknownText = '本地同步队列尚未确认，请保留站点数据';
  readonly pendingCount = signal(0);
  readonly deadLetters = this.actionQueue.deadLetterQueue;
  readonly deadLetterCounts = computed(() => projectActionQueueDeadLetterCounts(this.deadLetters()));
  readonly deadLetterCount = computed(() => this.deadLetterCounts().total);
  readonly preservedRemoteFocusConflictCount = computed(
    () => this.deadLetterCounts().preservedRemoteFocusConflicts,
  );
  readonly actionableDeadLetterFailureCount = computed(
    () => this.deadLetterCounts().actionableFailures,
  );
  readonly queueFrozen = this.actionQueue.queueFrozen;
  readonly queueFreezeReason = this.actionQueue.queueFreezeReason;
  readonly legacyReviewCount = this.retryQueue.legacyReviewCount;
  readonly legacyReviewProjectionHasError = computed(() => {
    const projection = this.readLegacyReviewProjection();
    return Boolean(projection && projection.errors.length > 0);
  });

  constructor() {
    const unsubscribe = this.actionQueue.subscribeToOwnerStorageLoadStateChanges(() => {
      this.ownerStorageRevision.update(revision => revision + 1);
    });
    this.destroyRef.onDestroy(unsubscribe);
    effect(() => this.reconcilePendingCount());

    this.destroyRef.onDestroy(() => this.clearPendingTimers());
  }

  private readLegacyReviewProjection(): LegacyRetryReviewProjection | null {
    const reader = (this.retryQueue as {
      legacyReviewProjection?: () => LegacyRetryReviewProjection;
    }).legacyReviewProjection;
    return typeof reader === 'function' ? reader.call(this.retryQueue) : null;
  }

  /**
   * 同步 actionQueue / retryQueue 的当前状态到 `pendingCount` 信号。
   *
   * 防抖策略：
   * - 用户本地操作（actionPending > 0）立即反馈，无防抖。
   * - 上行（retryQueue 临时增加）走 1.2s show-timer，过滤短促波动。
   * - 下行（归零）走 1.5s clear-timer；若窗口内被重置 ≥ N 次，强制按当前 next 落地，
   *   打破 0↔1 高频震荡导致的"1 待同步永不归零"死锁。
   */
  private reconcilePendingCount(): void {
    const actionPending = this.actionQueuePendingCount();
    const current = this.pendingCount();
    const next = actionPending;

    if (next === current) {
      return;
    }

    if (actionPending > 0) {
      this.clearPendingTimers();
      this.pendingCount.set(next);
      return;
    }

    this.schedulePendingClearTimer(next);
  }

  private schedulePendingClearTimer(next: number): void {
    // 【2026-05-16 根因修复】防止 0↔1 高频震荡导致 clearTimer 永远被重置：
    // 当窗口内重置次数达到 PENDING_CLEAR_MAX_RESETS 时，立即按当前 next 落地，
    // 由后续 effect 重新驱动状态收敛，确保 UI 不会永久卡在 "1 待同步"。
    if (this.pendingClearTimer !== null) {
      clearTimeout(this.pendingClearTimer);
      this.pendingClearResetCount += 1;
      if (this.pendingClearResetCount >= SyncStatusComponent.PENDING_CLEAR_MAX_RESETS) {
        this.pendingClearTimer = null;
        this.pendingClearResetCount = 0;
        this.pendingCount.set(next);
        return;
      }
    } else {
      this.pendingClearResetCount = 0;
    }
    this.pendingClearTimer = setTimeout(() => {
      this.pendingClearTimer = null;
      this.pendingClearResetCount = 0;
      const latest = this.actionQueuePendingCount();
      if (latest === 0) {
        this.pendingCount.set(0);
      }
    }, this.PENDING_CLEAR_DELAY_MS);
  }

  private clearPendingTimers(): void {
    if (this.pendingClearTimer !== null) {
      clearTimeout(this.pendingClearTimer);
      this.pendingClearTimer = null;
    }
    this.pendingClearResetCount = 0;
  }

  private isUserVisiblePendingAction(action: QueuedAction): boolean {
    return !SyncStatusComponent.BACKGROUND_PENDING_ENTITY_TYPES.has(action.entityType);
  }

  /**
   * 队列是否正在处理（原型方法）
   *
   * 【Bug Fix】从 class field 改为原型方法，与 gate-actions.component.ts 保持一致。
   * 原因：SW 缓存导致 chunk 不一致时，class field 可能未初始化，
   * 模板调用 isProcessing() 报 "n.isProcessing is not a function"。
   */
  isProcessing(): boolean {
    try {
      return this.actionQueue?.isProcessing?.() ?? false;
    } catch {
      return false;
    }
  }
  
  // 冲突仓库状态
  readonly conflictCount = this.conflictStorage.conflictCount;
  readonly hasUnresolvedConflicts = this.conflictStorage.hasUnresolvedConflicts;

  readonly isOnline = computed(() => this.syncStateService.syncState().isOnline);
  readonly isSyncing = computed(() => this.syncStateService.syncState().isSyncing);
  readonly syncError = computed(() => this.syncStateService.syncState().syncError);
  /**
   * 后台同步提示（信息级，非错误）。
   *
   * 【根因修复 2026-05-16】partial-handoff 不再写入 `syncError` 红错通道，
   * 改走 `backgroundSyncNotice`。状态点不再因 partial-handoff 变红，
   * 详细状态显示"后台同步中..."。
   */
  readonly backgroundSyncNotice = computed(() => this.syncStateService.syncState().backgroundSyncNotice);
  /**
   * visibleSyncError 现在直接等于 syncError。
   *
   * 历史背景：原实现做了 partial-handoff 白名单过滤，避免红条立即显示。
   * 现在 partial-handoff 已经分流到 `backgroundSyncNotice`，`syncError`
   * 本身只承载真错误，无需再过滤。保留 visibleSyncError 别名以保持现有模板/computed 兼容。
   */
  readonly visibleSyncError = computed(() => this.syncError());
  readonly sessionExpired = computed(() => this.syncStateService.syncState().sessionExpired);
  readonly cloudSyncPausedReason = computed(() => this.syncStateService.syncState().cloudSyncPausedReason);
  readonly isCloudSyncPaused = computed(() => this.cloudSyncPausedReason() !== null);
  /** 已登录但协议旧于服务端时只能通过安全更新恢复；未登录仍走登录文案。 */
  readonly isUpgradeRequired = computed(() => this.isLoggedIn() && this.cloudSyncPausedReason() === 'upgrade-required');
  readonly cloudSessionStatus = computed(() => {
    if (this.isUpgradeRequired()) return '需要更新应用';
    if (this.sessionExpired()) return '登录已过期 · 本地数据保留';
    if (this.isLoggedIn()) return '云同步暂停 · 本地数据可用';
    return '本地数据可用 - 登录后继续云同步';
  });
  readonly offlineMode = computed(() => this.syncStateService.syncState().offlineMode);

  /** 状态点颜色（互斥优先级：同步中 > 失败 > 警告 > 正常） */
  readonly statusDotClass = computed(() => {
    if (this.isSyncing()) return 'bg-blue-500';
    if (
      this.deadLetterCount() > 0
      || this.queueFrozen()
      || this.legacyReviewCount() > 0
      || this.legacyReviewProjectionHasError()
      || !!this.visibleSyncError()
      || this.conflictCount() > 0
    ) {
      return 'bg-red-500';
    }
    if (!this.isQueueStorageReady() || this.isQuietPendingQueueState()) return 'bg-stone-400';
    if (!this.isOnline() || this.offlineMode() || this.pendingCount() > 0 || !this.isLoggedIn() || this.isCloudSyncPaused() || this.sessionExpired()) return 'bg-amber-500';
    return 'bg-green-500';
  });
  
  /** 【新增】后台正在加载云端数据 */
  readonly isLoadingRemote = this.syncCoordinator.isLoadingRemote;
  
  /** 【新增】综合同步状态：正在推送或正在拉取 */
  readonly isAnySyncing = computed(() => this.isSyncing() || this.isLoadingRemote());
  
  // 计算属性 - 是否有需要关注的问题（包括 offlineMode 连接中断状态和冲突）
  readonly hasIssues = computed(() => 
    !this.isQueueStorageReady() ||
    this.deadLetterCount() > 0 ||
    this.pendingCount() > 0 ||
    this.queueFrozen() ||
    this.legacyReviewCount() > 0 ||
    this.legacyReviewProjectionHasError() ||
    !!this.visibleSyncError() ||
    this.isCloudSyncPaused() || this.sessionExpired() ||
    this.offlineMode() ||
    this.conflictCount() > 0
  );
  
  readonly totalIssues = computed(() => 
    (this.isQueueStorageReady() ? 0 : 1) +
    this.deadLetterCount() +
    (this.pendingCount() > 0 ? 1 : 0) +
    (this.queueFrozen() ? 1 : 0) +
    (this.legacyReviewCount() > 0 ? 1 : 0) +
    (this.legacyReviewProjectionHasError() && this.legacyReviewCount() === 0 ? 1 : 0) +
    (this.visibleSyncError() ? 1 : 0) +
    ((this.isCloudSyncPaused() || this.sessionExpired()) ? 1 : 0) +
    (this.offlineMode() ? 1 : 0) +
    this.conflictCount()
  );
  
  /**
   * 【Senior Consultant "Red Phone"】是否处于危险状态
   * 未解决的死信或大量用户操作待同步时，显示紧急警告；已保留的远端版本冲突单独说明。
   */
  readonly isCriticalState = computed(() => {
    const deadCount = this.actionableDeadLetterFailureCount();
    const pendingCount = this.pendingSyncTotal();
    const criticalThreshold = Math.floor(SYNC_CONFIG.MAX_RETRY_QUEUE_SIZE * 0.8);
    return deadCount > 0 || pendingCount > criticalThreshold;
  });
  
  /**
   * 【增强】最近成功云同步时间（格式化）
   */
  readonly lastSyncTimeText = computed(() => {
    const lastSync = this.syncStateService.syncState().lastSyncTime;
    if (!lastSync) return null;
    return this.formatDate(lastSync);
  });

  /**
   * 冻结时无法从 UI 证明每个运行时操作都没有 durable 副本；只展示队列总量，
   * 不再把 localStorage 已镜像的操作误报为“仅在内存中”。
   */
  readonly frozenQueueActionCount = computed(() => {
    if (!this.queueFrozen()) return 0;
    return this.actionQueue.queueSize();
  });

  readonly queueFreezeStatusText = computed(() => {
    const reason = this.queueFreezeReason();
    if (reason === 'quota_exceeded') {
      return '本机存储空间不足，队列已暂停写入。请先导出完整恢复包并释放空间。';
    }
    if (reason === 'backup_failed') {
      return '本地镜像与 durable 备份都未确认成功，队列已暂停写入。请导出完整恢复包后重试。';
    }
    if (reason === 'corrupt_local_queue_snapshot') {
      return '本地队列快照无法解析，原始数据已保留并暂停写入，需从完整恢复包或 durable 备份核对恢复。';
    }
    if (reason === 'storage_failure') {
      return '队列持久化尚未确认，队列已暂停写入。这不代表数据已丢失；请先导出完整恢复包。';
    }
    return reason
      ? '队列持久化状态尚未确认，队列已暂停写入。请先导出完整恢复包。'
      : '同步队列已冻结，请先导出完整恢复包，再检查存储状态。';
  });

  /**
   * 【增强】重试队列容量使用百分比
   */
  readonly retryQueueUsagePercent = computed(() => {
    return this.retryQueue.getCapacityPercent();
  });

  /** 详细状态文本 */
  readonly detailedStatus = computed(() => {
    if (this.isLoadingRemote()) {
      return '后台同步中...';
    }
    if (this.isSyncing()) {
      return '正在同步数据...';
    }
    if (this.queueFrozen()) {
      return this.queueFreezeStatusText();
    }
    if (this.legacyReviewCount() > 0) {
      return `${this.legacyReviewCount()} 个旧版离线同步项待确认`;
    }
    if (this.legacyReviewProjectionHasError()) {
      return '同步错误';
    }
    if (this.actionableDeadLetterFailureCount() > 0) {
      return `${this.actionableDeadLetterFailureCount()} 个操作失败`;
    }
    if (this.deadLetterCount() > 0 || this.visibleSyncError()) {
      return this.visibleSyncError() ?? '同步错误';
    }
    if (this.isBackgroundRetrying()) {
      // partial-handoff 已交给 RetryQueue；只有在真实处理中才由 isSyncing() 展示“同步中”。
      const backlog = this.retryQueuePendingCount();
      return backlog > 0 ? `后台同步中（${backlog} 项待重试）...` : '后台同步中...';
    }
    if (this.conflictCount() > 0) {
      return `${this.conflictCount()} 个冲突待处理`;
    }
    if (this.hasRetryQueueBacklog()) {
      return `${this.pendingSyncTotal()} 项待同步`;
    }
    if (this.pendingCount() > 0) {
      return `${this.pendingCount()} 个操作待同步`;
    }
    if (!this.isOnline()) {
      return '离线模式 - 数据保存在本地';
    }
    if (this.sessionExpired() || this.isCloudSyncPaused()) return this.cloudSessionStatus();
    if (this.offlineMode()) {
      return '连接中断 - 恢复后自动同步';
    }
    if (!this.isLoggedIn()) {
      return '数据保存在本地 - 登录后可同步到云端';
    }
    if (this.backgroundSyncNotice() !== null) {
      return '后台同步待确认...';
    }
    if (!this.isQueueStorageReady()) return this.queueStorageUnknownText;
    return '数据已保存到云端';
  });
  
  /** 手机侧栏摘要：只显示一个主状态，避免诊断内容挤占项目列表。 */
  readonly sidebarSummaryText = computed(() => {
    if (this.isLoadingRemote()) return '后台同步中';
    if (this.isSyncing()) return '同步中';
    if (this.queueFrozen()) return '队列已暂停';
    if (this.conflictCount() > 0) return `${this.conflictCount()} 个冲突待处理`;
    const deadLettersNeedingReview = this.deadLetterCount() - this.actionableDeadLetterFailureCount();
    const reviewCount = this.legacyReviewCount() + deadLettersNeedingReview;
    if (reviewCount > 0) return `${reviewCount} 项待核对`;
    if (this.legacyReviewProjectionHasError()) return '同步错误';
    if (this.actionableDeadLetterFailureCount() > 0) {
      return `${this.actionableDeadLetterFailureCount()} 项同步失败`;
    }
    if (this.deadLetterCount() > 0) return '同步错误';
    if (this.visibleSyncError()) return '同步错误';
    if (!this.isQueueStorageReady()) return '本地队列待确认';
    if (this.isBackgroundRetrying()) return '后台同步中';
    if (this.pendingSyncTotal() > 0) return `${this.pendingSyncTotal()} 项待同步`;
    if (!this.isOnline()) return '离线，本地可用';
    if (this.isUpgradeRequired()) return '需要更新应用';
    if (this.sessionExpired()) return '登录已过期';
    if (this.isCloudSyncPaused()) return '云同步暂停';
    if (this.offlineMode()) return '连接中断，本地可用';
    if (!this.isLoggedIn()) return '数据保存在本地';
    if (this.backgroundSyncNotice() !== null) return '后台同步待确认';
    return '已保存到云端';
  });

  /**
   * 切换展开状态
   */
  toggleExpand() {
    this.isExpanded.update(v => !v);
  }
  
  /**
   * 立即同步入口只负责开启唯一的同步结果面板。
   *
   * 队列执行、存储恢复、冲突交接和结果解释由 DashboardModal 统一承载：
   * - 避免侧栏与仪表盘各自 processQueue 造成双重调用；
   * - 避免用大块 toast 替代可操作的结果面板；
   * - 现有 openQueueCenter output 已在真实侧栏绑定到 openDashboardAtQueue。
   */
  retryAll(): void {
    this.openQueueCenter();
  }
  /**
   * 重试单个死信
   */
  async retryDeadLetter(itemId: string, observed?: DeadLetterItem): Promise<void> {
    const item = this.deadLetters().find(candidate => candidate.action.id === itemId);
    if (!item || this.isPreservedRemoteFocusConflict(item)) return;
    try {
      if (!await this.actionQueue.retryDeadLetter(itemId, observed ?? item)) {
        this.toastService.warning('未能重试', '失败记录已保留');
      }
    } catch {
      this.toastService.warning('未能重试', '失败记录已保留');
    }
  }
  
  /**
   * 放弃单个死信
   */
  dismissDeadLetter(itemId: string, observed?: DeadLetterItem): void {
    const item = this.deadLetters().find(candidate => candidate.action.id === itemId);
    if (!item || this.isPreservedRemoteFocusConflict(item)) return;
    this.actionQueue.dismissDeadLetter(itemId, observed ?? item);
  }
  
  async archiveFirstRemoteFocusConflict(): Promise<void> {
    const item = this.deadLetters().find(candidate => this.isPreservedRemoteFocusConflict(candidate));
    if (!item || this.archivingFocusConflict() !== null) return;
    const ownerUserId = this.authService.currentUserId();
    const focusConsoleSync = this.injector.get(FocusConsoleSyncService, null);
    if (!ownerUserId || !focusConsoleSync) {
      this.toastService.error('归档不可用', '当前会话尚未准备好，请先保留并下载队列备份。');
      return;
    }
    this.archivingFocusConflict.set(item.action.id);
    try {
      const remote = await focusConsoleSync.readFocusSessionById(ownerUserId, item.action.entityId);
      if (!remote.ok || !remote.value) {
        this.toastService.error('远端快照读取失败', '未能读取同一专注会话；本地快照仍保留。');
        return;
      }
      const result = await this.actionQueue.storage.archiveRemoteFocusConflict(item.action.id, {
        record: remote.value,
        readAt: new Date().toISOString(),
      });
      if (result.status === 'archived' || result.status === 'already-archived') {
        this.toastService.success('已归档本地副本', '云端版本保持不变，本地快照已保存到归档记录。');
      } else if (result.status === 'owner-stale') {
        this.toastService.warning('账号已切换', '归档未应用，原始本地快照仍保留。');
      } else {
        this.toastService.error('归档未完成', '原始本地快照仍保留，请先导出完整恢复包。');
      }
    } catch (error) {
      this.logger.warn('Focus 冲突归档失败', String(error));
      this.toastService.error('归档失败', '原始本地快照仍保留，请先导出完整恢复包。');
    } finally {
      this.archivingFocusConflict.set(null);
    }
  }

  /**
   * 清空所有死信
   */
  clearAllDeadLetters() {
    if (this.preservedRemoteFocusConflictCount() > 0) return;
    this.actionQueue.clearDeadLetterQueue();
    // Keep recovery entries visible when durable removal is not confirmed.
  }
  
  /** 打开队列处理中心。 */
  openQueueCenter(): void {
    this.isExpanded.set(false);
    this.openQueueCenterEvent.emit();
  }

  /**
   * 打开冲突解决中心
   * 发出事件让父组件处理（可能是打开模态框或导航到冲突页面）
   */
  openConflictCenter() {
    this.isExpanded.set(false);
    this.openConflictCenterEvent.emit();
  }

  /** 手机摘要只打开一个真实处理入口：冲突优先，其余进入队列中心。 */
  openSidebarSummaryCenter(): void {
    if (this.conflictCount() > 0) {
      this.openConflictCenter();
      return;
    }
    this.openQueueCenter();
  }
  
  /**
   * 协议升级：只走既有安全刷新协调器；本地改动未落盘时由协调器拒绝激活。
   */
  async applyUpdate(): Promise<void> {
    if (this.isApplyingUpdate()) return;
    this.isApplyingUpdate.set(true);
    try {
      await this.reloadCoordinator.triggerVersionReload(
        (message, _reason, extra) => this.logger.warn('SyncStatus', message, extra),
        () => this.isApplyingUpdate.set(false),
      );
    } finally {
      this.isApplyingUpdate.set(false);
    }
  }
  /**
   * 重新同步当前项目
   * 智能合并而非暴力覆盖
   */
  async resyncProject() {
    if (this.isResyncing()) return;
    
    this.isResyncing.set(true);
    try {
      const result = await this.syncCoordinator.resyncActiveProject();
      
      if (result.queued) {
        this.toastService.warning('本地更改已排队', result.message);
      } else if (result.success) {
        if (result.conflictDetected) {
          this.toastService.warning('发现待处理冲突', result.message, { duration: 5000 });
        } else {
          this.toastService.success('同步完成', result.message);
        }
      } else {
        this.toastService.error('同步失败', result.message);
      }
    } catch (_e) {
      this.toastService.error('同步错误', '重新同步时发生意外错误');
    } finally {
      this.isResyncing.set(false);
    }
  }
  
  /**
   * One portable recovery artifact: project state plus local queue, review and
   * conflict evidence. Queue-only files are not offered from this panel.
   */
  async exportSafetyPackage(): Promise<void> {
    if (this.isExportingSafetyPackage()) return;
    this.isExportingSafetyPackage.set(true);
    let ownerUserId: string | null = null;
    let authFence: string | null = null;
    try {
      const projects = this.projectState.getProjectsWithCurrentData();
      ownerUserId = this.authService.currentUserId();
      authFence = this.authService.captureAuthIdentityFence();
      const result = await adaptDataSafetyExport({
        strict: () => this.disasterBackup.buildLocalBlob(projects, {
          autoBackupEnabled: false,
          autoBackupIntervalMs: 0,
          requireRestorableMemoryCoverage: true,
        }).then(value => ({ value, deferredCloudUserState: value.deferredCloudUserState })),
        readEvidence: (_error, context) => this.disasterBackup.readRawExportEvidence(() => this.projectState.getProjectsWithCurrentData(), context),
        ownerUserId: () => this.authService.currentUserId(),
        authFence: () => this.authService.captureAuthIdentityFence(),
        initialOwnerUserId: ownerUserId,
        initialAuthFence: authFence,
        isRawEvidenceError: isBackupPreferenceEvidenceIncompleteError,
      });

      if (result.kind === 'raw-evidence') {
        this.downloadSafetyBlob(
          new Blob([serializeRawEvidence(result.evidence).text], { type: 'application/json' }),
          `nanoflow-export-evidence-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`,
        );
        this.toastService.warning('原始证据已导出；不可直接恢复', '仅供检查，不能直接恢复。');
        return;
      }

      this.downloadSafetyBlob(
        result.value.blob,
        `nanoflow-full-recovery-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`,
      );
      if (result.deferredCloudUserState) {
        this.toastService.warning('完整恢复包已导出', '云端用户状态本次未完整读取，包内 coverage 会标明该限制。');
      } else {
        this.toastService.success('完整恢复包已导出', '待核对记录、冲突证据与本地恢复材料已包含。');
      }
    } catch (error) {
      const reason = isRetryQueueRawInspectError(error) ? retryQueueRawInspectReasonOf(error) : null;
      if (ownerUserId && reason) {
        try {
          const evidence = await this.disasterBackup.readRetryQueueRawEvidenceForFailure(
            { ownerUserId, authFence },
            reason,
          );
          this.downloadSafetyBlob(
            new Blob([JSON.stringify(evidence, null, 2)], { type: 'application/json' }),
            `nanoflow-retry-queue-raw-evidence-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`,
          );
          const incomplete = isRetryQueueRawEvidenceIncomplete(evidence);
          this.toastService.warning(
            incomplete ? '原始证据已导出（读取不完整）' : '原始证据已导出',
            '仅供检查，不能直接恢复。',
          );
          return;
        } catch {
          // Fall through to the original export failure; never claim success after a failed read.
        }
      }
      this.logger.warn('导出完整恢复包失败', String(error));
      this.toastService.error('完整恢复包导出失败', '本地队列与核对记录仍保留，请重试并检查浏览器存储。');
    } finally {
      this.isExportingSafetyPackage.set(false);
    }
  }

  private downloadSafetyBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  isPreservedRemoteFocusConflict(item: DeadLetterItem): boolean {
    return isPreservedRemoteFocusConflictPure(item);
  }

  /**
   * 获取操作的可读标签
   */
  getActionLabel(action: { type: string; entityType: string; entityId: string }): string {
    const typeLabels: Record<string, string> = {
      'create': '创建',
      'update': '更新',
      'delete': '删除'
    };
    const entityLabels: Record<string, string> = {
      'project': '项目',
      'task': '任务',
      'connection': '连接',
      'preference': '设置'
    };
    
    return `${typeLabels[action.type] || action.type} ${entityLabels[action.entityType] || action.entityType}`;
  }
  
  /**
   * 格式化日期
   */
  formatDate(isoString: string): string {
    const date = new Date(isoString);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    
    if (diffMins < 1) return '刚刚';
    if (diffMins < 60) return `${diffMins} 分钟前`;
    
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours} 小时前`;
    
    const diffDays = Math.floor(diffHours / 24);
    return `${diffDays} 天前`;
  }
  
}
