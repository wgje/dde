/**
 * DockCloudSyncService
 * Cloud push/pull synchronization, focus session record management,
 * routine task & completion sync enqueuing.
 * Extracted from DockEngineService to decouple network/cloud operations
 * from business state logic.
 */
import { Injectable, OnDestroy, inject } from '@angular/core';
import { PARKING_CONFIG } from '../config/parking.config';
import { SYNC_CONFIG } from '../config/sync.config';
import { TIMEOUT_CONFIG } from '../config/timeout.config';
import {
  DailySlotEntry,
  DockSnapshot,
  FocusSessionRecord,
  RoutineCompletionMutation,
  RoutineTask,
} from '../models/parking-dock';
import { FocusConsoleSyncService } from '../core-bridge';
import { ActionQueueService } from './action-queue.service';
import type { FocusSessionPayload, QueuedAction } from './action-queue.types';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { isTerminalDockSnapshot, samePersistedFocusValue, type FocusCloseSettlement } from './dock-focus-close-journal.helpers';
import { decodeFocusConflictSourceObservation } from './focus-conflict-source-observation.helpers';
import { FocusDockLeaderService } from './focus-dock-leader.service';
import { QueueBackupService } from './queue-backup.service';
import { classifyFocusCloseRemoval } from './queue-backup-deadletter-write.helpers';
import {
  DockSnapshotPersistenceService,
  type DockFocusCloseJournalEntry,
  type SnapshotNormalizeContext,
} from './dock-snapshot-persistence.service';
import { LoggerService } from './logger.service';
import { SupabaseClientService } from './supabase-client.service';
import { withTimeout } from '../utils/timeout';
import { TimerHandle } from '../utils/timer-handle';
import { compareLwwTimestamp } from '../utils/timestamp-order';
import { supabaseErrorToError } from '../utils/supabase-error';
import { AUTH_CONFIG } from '../config/auth.config';
import {
  getRemainingBrowserNetworkResumeDelayMs,
  isBrowserNetworkSuspendedError,
  isBrowserNetworkSuspendedWindow,
} from '../utils/browser-network-suspension';
import { beginLocalBackupUiRestoreWriter } from './local-backup-ui-restore-writer-quiescence-tracker';
import { DockCloudPushSchedulerController } from './dock-cloud-push-scheduler.controller';
import { DockDirectWidgetNotifyController } from './dock-direct-widget-notify.controller';
import { DockDirectWidgetNotifyOutboxService } from './dock-direct-widget-notify-outbox.service';

const CLOUD_PUSH_DEBOUNCE_MS = SYNC_CONFIG.DEBOUNCE_DELAY;
const CLOUD_PULL_DEBOUNCE_MS = PARKING_CONFIG.CLOUD_PULL_DEBOUNCE_MS;
const CLOUD_PULL_MIN_INTERVAL_MS = PARKING_CONFIG.CLOUD_PULL_MIN_INTERVAL_MS;
const LOAD_FOCUS_SESSION_TIMEOUT_MESSAGE = 'loadFocusSession 超时';
const FOCUS_CLOSE_RECOVERY_DELAY_MS = 1_000;
const FOCUS_CLOSE_RECOVERY_MAX_DELAY_MS = 30_000;
type LoadFocusSessionResult = Awaited<ReturnType<FocusConsoleSyncService['loadFocusSession']>>;
type RoutineTaskListResult = Awaited<ReturnType<FocusConsoleSyncService['listRoutineTasks']>>;

/**
 * Callbacks provided by DockEngineService for engine state mutations
 * that must happen during cloud sync operations.
 */
export interface CloudSyncEngineCallbacks {
  exportSnapshot: () => DockSnapshot;
  restoreSnapshot: (snapshot: DockSnapshot) => void;
  scheduleLocalPersist: (snapshot: DockSnapshot, userId: string) => void;
  persistLocalSnapshotImmediately: (snapshot: DockSnapshot, userId: string) => Promise<boolean>;
  updateDailySlots: (updater: (prev: DailySlotEntry[]) => DailySlotEntry[]) => void;
  getNonCriticalHoldDelay: () => number;
  getFocusSessionContext: () => { id: string; startedAt: number } | null;
  getPanelExpansion?: () => boolean;
  setFocusSessionContext: (ctx: { id: string; startedAt: number }) => void;
  buildNormalizeContext: () => SnapshotNormalizeContext;
  /** H-3: 获取当前快照用户 ID，用于异步操作后的过期检查 */
  getCurrentSnapshotUserId: () => string | null;
}

interface PendingFocusEnqueue {
  fingerprint: string;
  operationId: string;
  submit: () => Promise<boolean>;
  result: Promise<boolean> | null;
  focusCloseJournal?: DockFocusCloseJournalEntry;
  submittedCloseJournal?: DockFocusCloseJournalEntry;
  snapshot: DockSnapshot;
}

@Injectable({
  providedIn: 'root',
})
export class DockCloudSyncService implements OnDestroy {
  private readonly focusConsoleSync = inject(FocusConsoleSyncService);
  private readonly actionQueue = inject(ActionQueueService);
  private readonly focusLeader = inject(FocusDockLeaderService);
  private readonly queueBackup = inject(QueueBackupService);
  private readonly snapshotPersistence = inject(DockSnapshotPersistenceService);
  private readonly supabase = inject(SupabaseClientService);
  private readonly logger = inject(LoggerService).category('DockCloudSync');
  private readonly directWidgetNotifyOutbox = inject(DockDirectWidgetNotifyOutboxService);
  private readonly directWidgetNotify = new DockDirectWidgetNotifyController({
    isDestroyed: () => this.isDestroyed,
    logger: this.logger,
    outbox: this.directWidgetNotifyOutbox,
    supabase: this.supabase,
  });
  private readonly cloudPushScheduler = new DockCloudPushSchedulerController({
    isDestroyed: () => this.isDestroyed,
    isCurrentUser: userId => this.isCurrentUser(userId),
    enqueueFocusSessionSync: (userId, snapshot) => this.enqueueFocusSessionSync(userId, snapshot),
    logger: this.logger,
  });

  private readonly cloudPullTimer = new TimerHandle();
  private readonly focusCloseRecoveryTimer = new TimerHandle();
  private readonly foregroundFocusPullTimer = new TimerHandle();
  private foregroundFocusPull: { userId: string; sessionId: string } | null = null;
  private cloudPullEpoch = 0;
  private cloudPullRetryCount = 0;
  private lastCloudPullAt = 0;
  /** 断路器：连续不可恢复错误（如 401/403）时停止重试 */
  private circuitBreakerOpen = false;
  private circuitBreakerResetTimer = new TimerHandle();
  /** Only a durably enqueued snapshot may be used as an owner's deduplication baseline. */
  private readonly lastEnqueuedSnapshotFingerprints = new Map<string, string>();
  private readonly lastEnqueuedFocusOperationIds = new Map<string, string>();
  private readonly terminalFocusBaselines = new Map<string, DockSnapshot>();
  private readonly pendingSnapshotEnqueues = new Map<string, PendingFocusEnqueue>();
  private readonly pendingFocusCloseJournals = new Map<string, DockFocusCloseJournalEntry[]>();
  private focusCloseRecoveryAttempts = 0;
  private unsubscribeFocusStorageLoad?: () => void;

  private readonly basedFocusEnqueues = new Map<string, {
    tail: Promise<boolean>;
    committed?: { sessionId: string; base: string | null; operationId: string; savedAt: number };
  }>();

  private callbacks: CloudSyncEngineCallbacks | null = null;
  private isDestroyed = false;

  private isBrowserSuspendedResult(error: { details?: Record<string, unknown> } | null | undefined): boolean {
    return error?.details?.['reason'] === 'browser-network-suspended';
  }

  /**
   * 由 DockEngineService 在其构造函数中调用，注入引擎回调。
   * 此服务使用手动上下文注入而非 Angular DI，因为所需回调引用的是 DockEngineService 的私有成员
   * （如 exportSnapshot、restoreSnapshot 等），无法通过常规注入获取。
   *
   * 注意：与 DockCompletionFlowService 等服务不同，本服务对未初始化状态采用「静默跳过」策略
   * （而非 throw），因为云同步调用可能在 init 前就被触发（如快照恢复期间的防抖定时器）。
   */
  init(callbacks: CloudSyncEngineCallbacks): void {
    if (this.callbacks) {
      this.logger.warn('init() called again — overwriting previous callbacks');
    }
    this.callbacks = callbacks;
    this.unsubscribeFocusStorageLoad ??= this.actionQueue.subscribeToOwnerStorageLoadStateChanges?.(() => {
      const owner = this.callbacks?.getCurrentSnapshotUserId();
      if (owner && this.actionQueue.getCurrentOwnerStorageLoadState() === 'loaded') {
        this.scheduleFocusCloseRecovery(owner);
      }
    });
  }

  seedFocusModeBaseline(userId: string | null, snapshot: DockSnapshot | null): void {
    if (!userId || userId === AUTH_CONFIG.LOCAL_MODE_USER_ID || !snapshot) {
      return;
    }

    this.cloudPushScheduler.seedFocusModeBaseline(userId, snapshot);
    const operationId = this.snapshotPersistence.getRestoredQueueOperation(userId, snapshot);
    this.setTerminalFocusBaseline(userId, operationId ? snapshot : undefined);
    const sessionId = snapshot.session.focusSessionId;
    const base = snapshot.session.focusSessionBaseUpdatedAt;
    if (operationId && sessionId && base !== undefined) {
      this.basedFocusEnqueues.set(userId, {
        tail: Promise.resolve(true),
        committed: { sessionId, base, operationId, savedAt: Date.parse(snapshot.savedAt) },
      });
      this.lastEnqueuedSnapshotFingerprints.set(userId, this.computeSnapshotFingerprint(snapshot));
      this.lastEnqueuedFocusOperationIds.set(userId, operationId);
    }
    const restoredCloseJournals = typeof this.snapshotPersistence.getFocusCloseJournals === 'function'
      ? this.snapshotPersistence.getFocusCloseJournals(userId)
      : [];
    for (const entry of restoredCloseJournals) this.rememberFocusCloseJournal(userId, entry);
    if ((this.pendingFocusCloseJournals.get(userId)?.length ?? 0) > 0) {
      this.scheduleFocusCloseRecovery(userId, 0);
    }
    this.updateForegroundFocusPull(userId, snapshot);
  }

  /** H-3: 异步操作后检查用户是否仍为当前用户，防止跨用户数据污染 */
  private isCurrentUser(userId: string): boolean {
    return this.callbacks?.getCurrentSnapshotUserId() === userId;
  }

  // ─── Cloud Push ───────────────────────────────

  scheduleCloudPush(userId: string, snapshot: DockSnapshot | null): void {
    if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return;
    }

    if (this.isDestroyed) {
      this.logger.debug('scheduleCloudPush called after destroy — skipping', { userId });
      return;
    }

    const cb = this.callbacks;
    if (!cb) {
      // H-4 fix: 未初始化时记录警告而非静默吞掉，防止 init 顺序变更后
      // 云同步静默失效而无任何可观测信号。
      this.logger.warn('scheduleCloudPush called before init() — skipping', { userId });
      return;
    }
    const frozenSnapshot = snapshot ?? cb.exportSnapshot();
    this.updateForegroundFocusPull(userId, frozenSnapshot);
    if ((this.pendingFocusCloseJournals.get(userId)?.length ?? 0) > 0) {
      this.scheduleFocusCloseRecovery(userId, 0);
    }

    const {
      nextFocusMode,
      shouldFastTrackWidgetSync,
    } = this.cloudPushScheduler.scheduleCloudPush(
      userId,
      frozenSnapshot,
      cb,
      CLOUD_PUSH_DEBOUNCE_MS,
    );

    // 2026-04-22 颠覆性压缩 (plan D)：focusMode 翻转瞬间并行直调 widget-notify 绕过
    // 「ActionQueue → DB upsert → pg_net 轮询 → widget-notify」的 3-8s 链路。
    // 直调路径用用户 JWT 认证，edge function 在同一张 widget_notify_events 表上做幂等，
    // 若 pg_net 后续仍送达则会被去重 kind='duplicate' 静默丢弃，不会导致双推。
    if (shouldFastTrackWidgetSync && !this.isDestroyed) {
      void this.directWidgetNotify.notifyFocusChange(
        userId,
        frozenSnapshot,
        nextFocusMode,
      );
    }
  }

  // ─── Cloud Pull ───────────────────────────────

  private updateForegroundFocusPull(userId: string, snapshot: DockSnapshot): void {
    if (this.isDestroyed || typeof document === 'undefined' || !this.isCurrentUser(userId)) return;
    const sessionId = snapshot.focusMode ? snapshot.session.focusSessionId : undefined;
    const current = this.foregroundFocusPull;
    if (current?.userId === userId && current.sessionId === sessionId) return;
    this.foregroundFocusPullTimer.cancel();
    this.foregroundFocusPull = sessionId ? { userId, sessionId } : null;
    if (this.foregroundFocusPull) this.scheduleForegroundFocusPull(this.foregroundFocusPull);
  }

  private scheduleForegroundFocusPull(focus: { userId: string; sessionId: string }): void {
    this.foregroundFocusPullTimer.schedule(() => {
      void this.runForegroundFocusPull(focus).finally(() => {
        if (this.foregroundFocusPull === focus && this.isCurrentUser(focus.userId)) {
          this.scheduleForegroundFocusPull(focus);
        }
      });
    }, PARKING_CONFIG.FOCUS_FOREGROUND_PULL_INTERVAL_MS);
  }

  private async runForegroundFocusPull(focus: { userId: string; sessionId: string }): Promise<void> {
    const cb = this.callbacks;
    try {
      if (!cb || !this.canRefreshForegroundFocus(focus)) return;
      const baseline = cb.exportSnapshot();
      if (!baseline.focusMode || baseline.session.focusSessionId !== focus.sessionId) return;
      const baselineFingerprint = this.computeSnapshotFingerprint(baseline);
      const base = baseline.session.focusSessionBaseUpdatedAt;
      const revision = typeof base === 'string' && Number.isFinite(Date.parse(base)) ? base : undefined;
      this.lastCloudPullAt = Date.now();
      const result = await this.loadFocusSessionForPull(focus.userId, baseline, revision, focus.sessionId);
      if (!result.ok || cb !== this.callbacks || !this.canRefreshForegroundFocus(focus)) return;
      if (!result.value) {
        await this.adoptArchivedRemoteFocus(focus, cb, baseline, baselineFingerprint);
        return;
      }
      const remote = this.snapshotPersistence.normalizeSnapshot(result.value, cb.buildNormalizeContext());
      if (!remote || remote.session.focusSessionId !== focus.sessionId || !await this.hasClearDurableFocusQueue(
        focus.userId, focus.sessionId, remote.session.focusSessionId,
      )) return;
      if (cb !== this.callbacks || !this.canRefreshForegroundFocus(focus)) return;
      this.restoreCloudSnapshotIfUnchanged(focus.userId, cb, remote, baselineFingerprint);
      // Applying a pull retires its enqueue baseline. If it did not advance, an
      // explicit keep-remote decision may still cover an older business clock.
      if (this.basedFocusEnqueues.get(focus.userId)?.committed && this.canRefreshForegroundFocus(focus)) {
        await this.adoptArchivedRemoteFocus(focus, cb, baseline, baselineFingerprint);
      }
    } catch (error) {
      if (this.foregroundFocusPull === focus) this.logCloudPullError(error);
    }
  }

  /** Archive durability does not prove that the live editor has changed. */
  async reconcileKeptRemoteFocus(
    userId: string, sessionId: string, operationId: string, isCurrent: () => boolean,
  ): Promise<'remote-applied' | 'remote-deferred'> {
    const cb = this.callbacks;
    const latest = this.basedFocusEnqueues.get(userId)?.committed;
    if (!cb || !isCurrent() || !this.isCurrentUser(userId) || !operationId
      || latest?.operationId !== operationId || latest.sessionId !== sessionId) return 'remote-deferred';
    const baseline = cb.exportSnapshot();
    if (baseline.session.focusSessionId !== sessionId) return 'remote-deferred';
    const focus = this.foregroundFocusPull ?? { userId, sessionId };
    if (focus.userId !== userId || focus.sessionId !== sessionId) return 'remote-deferred';
    return this.adoptArchivedRemoteFocus(focus, cb, baseline, this.computeSnapshotFingerprint(baseline), isCurrent);
  }

  private async adoptArchivedRemoteFocus(
    focus: { userId: string; sessionId: string }, cb: CloudSyncEngineCallbacks,
    baseline: DockSnapshot, baselineFingerprint: string, isCurrent: () => boolean = () => true,
  ): Promise<'remote-applied' | 'remote-deferred'> {
    const { userId, sessionId } = focus;
    const latest = this.basedFocusEnqueues.get(userId)?.committed;
    const epoch = this.cloudPullEpoch;
    const canAdopt = () => isCurrent() && epoch === this.cloudPullEpoch && cb === this.callbacks
      && this.basedFocusEnqueues.get(userId)?.committed === latest
      && (baseline.focusMode ? this.canRefreshForegroundFocus(focus)
        : isTerminalDockSnapshot(baseline) && !this.foregroundFocusPull && this.canRefreshFocus(focus));
    if (latest?.sessionId !== sessionId || latest.savedAt !== Date.parse(baseline.savedAt)
      || !canAdopt()) return 'remote-deferred';
    const normalization = cb.buildNormalizeContext();
    const source = await this.readKeptFocusSource(focus, latest.operationId, baseline, baselineFingerprint, normalization);
    if (!source || !canAdopt()) return 'remote-deferred';
    const remote = await this.readKeptFocusRow(focus, source.revision, normalization);
    if (!remote || !canAdopt() || !await this.hasClearDurableFocusQueue(userId, sessionId, sessionId)) return 'remote-deferred';
    const unchanged = () => {
      if (!canAdopt()) return false;
      const current = cb.exportSnapshot();
      return current.savedAt === baseline.savedAt && this.computeSnapshotFingerprint(current) === baselineFingerprint;
    };
    if (!unchanged()) return 'remote-deferred';
    const chosen = { ...remote, isDockExpanded: baseline.isDockExpanded };
    const persisted = await this.snapshotPersistence.persistKeptRemoteFocus(
      userId, latest.operationId, source.snapshot, chosen, unchanged,
    );
    if (!persisted || !unchanged()) return 'remote-deferred';
    this.applyPulledSnapshot(userId, cb, chosen, true);
    const applied = cb.exportSnapshot();
    return isCurrent() && this.isCurrentUser(userId) && applied.session.focusSessionId === sessionId
      && applied.savedAt === chosen.savedAt && applied.focusMode === chosen.focusMode
      && compareLwwTimestamp(applied.session.focusSessionBaseUpdatedAt, chosen.session.focusSessionBaseUpdatedAt) === 0
      ? 'remote-applied' : 'remote-deferred';
  }

  private async readKeptFocusSource(
    focus: { userId: string; sessionId: string }, operationId: string,
    baseline: DockSnapshot, baselineFingerprint: string, normalization: SnapshotNormalizeContext,
  ): Promise<{ snapshot: DockSnapshot; revision: string } | null> {
    const { userId, sessionId } = focus;
    const archive = await this.queueBackup.readFocusConflictArchiveRecordForOwner(userId);
    const matches = archive?.archives.filter(entry => entry.ownerUserId === userId
      && entry.decision === 'keep-remote-preserve-local'
      && entry.item.action.entityType === 'focus-session'
      && entry.item.action.entityId === sessionId && entry.item.action.operationId === operationId);
    if (archive?.ownerUserId !== userId || matches?.length !== 1) return null;
    const decision = matches[0]!;
    const payload = decision.item.action.payload as FocusSessionPayload;
    const archived = payload.record;
    const observedRemote = decision.remoteEvidence.record;
    if (payload.sourceUserId !== userId || archived.userId !== userId || archived.id !== sessionId
      || archived.snapshot.savedAt !== baseline.savedAt || observedRemote.userId !== userId
      || observedRemote.id !== sessionId) return null;
    const source = this.snapshotPersistence.normalizeSnapshot(archived.snapshot, normalization);
    // Visibility can change after enqueue. Compare every business field and keep exact
    // operation/receipt identity; never mutate the archived or queued payload.
    const enqueued = this.lastEnqueuedSnapshotFingerprints.get(userId);
    if (!source || this.computeSnapshotFingerprint({ ...source, isDockExpanded: baseline.isDockExpanded }) !== baselineFingerprint
      || (enqueued !== baselineFingerprint && enqueued !== this.computeSnapshotFingerprint(source))) return null;
    return { snapshot: archived.snapshot, revision: observedRemote.updatedAt };
  }

  private async readKeptFocusRow(
    focus: { userId: string; sessionId: string }, revision: string, normalization: SnapshotNormalizeContext,
  ): Promise<DockSnapshot | null> {
    const { userId, sessionId } = focus;
    const result = await withTimeout(this.focusConsoleSync.readFocusSessionById(userId, sessionId), {
      timeout: TIMEOUT_CONFIG.STANDARD, timeoutMessage: LOAD_FOCUS_SESSION_TIMEOUT_MESSAGE,
    });
    const row = result.ok ? result.value : null;
    if (!row || row.userId !== userId || row.id !== sessionId
      || !Number.isFinite(Date.parse(row.updatedAt)) || !Number.isFinite(Date.parse(revision))
      || compareLwwTimestamp(row.updatedAt, revision) < 0) return null;
    const remote = this.snapshotPersistence.normalizeSnapshot(row.snapshot, normalization);
    return remote && remote.session.focusSessionId === sessionId
      && compareLwwTimestamp(remote.session.focusSessionBaseUpdatedAt, row.updatedAt) === 0 ? remote : null;
  }

  private canRefreshForegroundFocus(focus: { userId: string; sessionId: string }): boolean {
    return this.foregroundFocusPull === focus && this.canRefreshFocus(focus);
  }

  private canRefreshFocus(focus: { userId: string; sessionId: string }): boolean {
    return !this.isDestroyed && this.isCurrentUser(focus.userId)
      && this.focusLeader.isLeader()
      && document.visibilityState === 'visible' && navigator.onLine
      && !this.circuitBreakerOpen && !isBrowserNetworkSuspendedWindow()
      && !this.hasUncommittedFocusWrite(focus.userId)
      && this.actionQueue.getCurrentOwnerStorageLoadState() === 'loaded'
      && this.actionQueue.getActionsForEntity('focus-session', focus.sessionId).length === 0
      && !this.actionQueue.deadLetterQueue().some(item =>
        item.action.entityType === 'focus-session' && item.action.entityId === focus.sessionId);
  }

  private hasUncommittedFocusWrite(userId: string): boolean {
    return this.cloudPushScheduler.hasUncommittedPush
      || this.pendingSnapshotEnqueues.has(userId)
      || (this.pendingFocusCloseJournals.get(userId)?.length ?? 0) > 0;
  }

  private async hasClearDurableFocusQueue(
    userId: string, localSessionId: string | undefined, remoteSessionId: string | undefined,
  ): Promise<boolean> {
    const witness = await this.queueBackup.readReloadWitness(userId);
    if (witness.status !== 'verified') return false;
    const isAffectedFocusWrite = (action: { entityType: string; entityId: string }) =>
      action.entityType === 'focus-session'
      && ((localSessionId !== undefined && action.entityId === localSessionId)
        || (remoteSessionId !== undefined && action.entityId === remoteSessionId));
    return !(witness.actionQueue.status === 'verified-present'
        && witness.actionQueue.items.some(isAffectedFocusWrite))
      && !(witness.deadLetters.status === 'verified-present'
        && witness.deadLetters.items.some(item => isAffectedFocusWrite(item.action)));
  }

  async adoptWidgetFocusSession(
    userId: string,
    sessionId: string,
    isRequested: () => boolean,
    isSnapshotRestored: () => boolean = () => true,
  ): Promise<boolean> {
    const cb = this.callbacks;
    if (!cb || userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) return false;
    const isActiveRequest = () => isRequested() && !this.isDestroyed && this.callbacks === cb;
    const isReady = () => isSnapshotRestored() && this.isCurrentUser(userId)
      && this.actionQueue.getCurrentOwnerStorageLoadState() === 'loaded';
    // A fresh widget launch can briefly follow the previous document's lease.
    // Take the baseline only after restoration and normal lease acquisition.
    const startedAt = Date.now();
    const readinessDeadline = startedAt + TIMEOUT_CONFIG.QUICK;
    const leadershipDeadline = readinessDeadline + PARKING_CONFIG.FOCUS_CONSOLE_LEASE_MS
      + PARKING_CONFIG.FOCUS_CONSOLE_HEARTBEAT_MS;
    while (isActiveRequest()) {
      if (!isReady() && Date.now() >= readinessDeadline) return false;
      if (isReady() && this.focusLeader.isLeader()) break;
      if (Date.now() >= leadershipDeadline) return false;
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
    if (!isActiveRequest()) return false;

    const pullEpoch = this.cloudPullEpoch;
    const baseline = cb.exportSnapshot();
    const localId = baseline.session.focusSessionId;
    const stillSafe = () => isActiveRequest() && isReady() && this.cloudPullEpoch === pullEpoch
      && this.focusLeader.isLeader() && document.visibilityState === 'visible' && navigator.onLine
      && !isBrowserNetworkSuspendedWindow() && !this.circuitBreakerOpen && !this.hasUncommittedFocusWrite(userId)
      && this.widgetFocusQueueClear(localId, sessionId);
    if (!stillSafe()) return false;
    const baselineFingerprint = this.computeSnapshotFingerprint(baseline);
    try {
      if (!await this.hasClearDurableFocusQueue(userId, localId, sessionId) || !stillSafe()) return false;
      // Confirm an outgoing Focus snapshot before replacing the owner's one local snapshot slot.
      if (localId && localId !== sessionId) {
        const local = await this.readWidgetFocusSnapshot(userId, localId, cb);
        if (!local || !this.isCommittedWidgetOutgoing(baseline, local) || !stillSafe()) return false;
      } else if (!localId && (baseline.focusMode || baseline.entries.length > 0 || baseline.pendingDecision)) {
        return false;
      }
      const remote = await this.readWidgetFocusSnapshot(userId, sessionId, cb);
      if (!remote || !await this.hasClearDurableFocusQueue(userId, localId, sessionId) || !stillSafe()) return false;
      const writer = beginLocalBackupUiRestoreWriter(userId, 'dock-snapshot', { heartbeat: false });
      try {
        const current = cb.exportSnapshot();
        if (!stillSafe() || current.savedAt !== baseline.savedAt
          || this.computeSnapshotFingerprint(current) !== baselineFingerprint) return false;
        if (sessionId === localId) this.restoreCloudSnapshotIfUnchanged(userId, cb, remote, baselineFingerprint);
        else this.applyPulledSnapshot(userId, cb, remote);
        return true;
      } finally {
        writer.release();
      }
    } catch {
      return false;
    }
  }

  private isCommittedWidgetOutgoing(baseline: DockSnapshot, remote: DockSnapshot): boolean {
    const localRevision = baseline.session.focusSessionBaseUpdatedAt;
    const remoteRevision = remote.session.focusSessionBaseUpdatedAt;
    if (typeof localRevision !== 'string' || !Number.isFinite(Date.parse(localRevision))
      || typeof remoteRevision !== 'string' || compareLwwTimestamp(remoteRevision, localRevision) < 0) return false;
    // Acknowledgement can advance the exact database revision without changing the snapshot.
    const acknowledged = { ...baseline, session: { ...baseline.session, focusSessionBaseUpdatedAt: remoteRevision } };
    return this.widgetOutgoingFingerprint(acknowledged) === this.widgetOutgoingFingerprint(remote);
  }

  private widgetOutgoingFingerprint(snapshot: DockSnapshot): string {
    const { session, focusSessionState } = snapshot;
    const normalizeAdmissionTime = (slots: NonNullable<DockSnapshot['focusSessionState']>['commandCenterTasks']) =>
      slots.map(slot => ({ ...slot, draggedInAt: focusSessionState?.sessionStartedAt ?? 0 }));
    // The editor rebuilds legacy slot admission times from the session start.
    // The canonical first-selection flag is already part of the comparison.
    return this.computeSnapshotFingerprint({
      ...snapshot,
      session: { ...session, hasFirstBatchSelected: session.hasFirstBatchSelected ?? session.firstDragIntervened },
      focusSessionState: focusSessionState && {
        ...focusSessionState,
        commandCenterTasks: normalizeAdmissionTime(focusSessionState.commandCenterTasks),
        comboSelectTasks: normalizeAdmissionTime(focusSessionState.comboSelectTasks),
        backupTasks: normalizeAdmissionTime(focusSessionState.backupTasks),
      },
    });
  }

  private widgetFocusQueueClear(localId: string | undefined, targetId: string): boolean {
    const sessions = new Set(localId ? [localId, targetId] : [targetId]);
    return [...sessions].every(id => this.actionQueue.getActionsForEntity('focus-session', id).length === 0)
      && !this.actionQueue.deadLetterQueue().some(item =>
        item.action.entityType === 'focus-session' && sessions.has(item.action.entityId));
  }

  private async readWidgetFocusSnapshot(
    userId: string, sessionId: string, cb: CloudSyncEngineCallbacks,
  ): Promise<DockSnapshot | null> {
    const result = await this.focusConsoleSync.readFocusSessionById(userId, sessionId);
    const row = result.ok ? result.value : null;
    if (!row || row.id !== sessionId || row.userId !== userId || row.endedAt !== null
      || !Number.isFinite(Date.parse(row.updatedAt))) return null;
    const snapshot = this.snapshotPersistence.normalizeSnapshot(row.snapshot, cb.buildNormalizeContext());
    return snapshot?.focusMode && snapshot.session.focusSessionId === sessionId
      && compareLwwTimestamp(snapshot.session.focusSessionBaseUpdatedAt, row.updatedAt) === 0 ? snapshot : null;
  }

  scheduleCloudPull(userId: string, force: boolean): void {
    if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return;
    }

    if (this.isDestroyed) {
      this.logger.debug('scheduleCloudPull called after destroy — skipping', { userId, force });
      return;
    }

    if (!force && Date.now() - this.lastCloudPullAt < CLOUD_PULL_MIN_INTERVAL_MS) return;
    // H-4 fix: 强制拉取时重置重试计数（用户切换场景）
    if (force) this.cloudPullRetryCount = 0;
    this.cloudPullTimer.schedule(() => {
      if (this.isDestroyed) {
        return;
      }
      void this.pullCloudSnapshot(userId);
    }, CLOUD_PULL_DEBOUNCE_MS);
  }

  private deferCloudPullForBrowserResume(userId: string, reason: 'preflight' | 'error'): void {
    if (this.isDestroyed) {
      return;
    }

    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      this.logger.debug('pullCloudSnapshot: 页面不可见，跳过当前云拉取', { userId, reason });
      return;
    }

    const delayMs = Math.max(getRemainingBrowserNetworkResumeDelayMs(), CLOUD_PULL_DEBOUNCE_MS);
    this.logger.debug('pullCloudSnapshot: 浏览器网络挂起窗口内延后云拉取', {
      userId,
      reason,
      delayMs,
    });
    this.cloudPullTimer.schedule(() => {
      if (this.isDestroyed) {
        return;
      }
      this.lastCloudPullAt = 0;
      void this.pullCloudSnapshot(userId);
    }, delayMs);
  }

  private async pullCloudSnapshot(userId: string): Promise<void> {
    if (this.isDestroyed) return;

    const cb = this.prepareCloudPull(userId);
    if (!cb) return;

    this.lastCloudPullAt = Date.now();
    const epoch = this.cloudPullEpoch;
    const isCurrentPull = () => epoch === this.cloudPullEpoch && cb === this.callbacks
      && !this.isDestroyed && this.isCurrentUser(userId);
    try {
      const baseline = cb.exportSnapshot();
      const baselineFingerprint = this.computeSnapshotFingerprint(baseline);
      // Ended sessions have no foreground poll. Re-check a retained decision on resume
      // before the normal timestamp filter can discard an older chosen cloud version.
      const latest = this.basedFocusEnqueues.get(userId)?.committed;
      if (latest && isTerminalDockSnapshot(baseline) && latest.sessionId === baseline.session.focusSessionId) {
        const projection = await this.adoptArchivedRemoteFocus(
          { userId, sessionId: latest.sessionId }, cb, baseline, baselineFingerprint, isCurrentPull,
        );
        if (projection === 'remote-applied' || !isCurrentPull()) return;
      }
      const remote = await this.loadRemoteSnapshot(userId, cb, baseline, isCurrentPull);
      if (!remote || !isCurrentPull()) return;

      if (!this.hasUncommittedFocusWrite(userId)) {
        const localSessionId = baseline.session.focusSessionId;
        const remoteSessionId = remote.session.focusSessionId;
        const clear = (!localSessionId && !remoteSessionId)
          || await this.hasClearDurableFocusQueue(userId, localSessionId, remoteSessionId);
        if (!isCurrentPull()) return;
        if (clear) this.restoreCloudSnapshotIfUnchanged(userId, cb, remote, baselineFingerprint);
      }
      await this.hydrateRoutineSlots(userId);
    } catch (rawError) {
      if (isCurrentPull()) this.handleCloudPullError(userId, rawError);
    }
  }

  private restoreCloudSnapshotIfUnchanged(
    userId: string, cb: CloudSyncEngineCallbacks, remote: DockSnapshot, baselineFingerprint: string,
  ): void {
    if (this.hasUncommittedFocusWrite(userId)) return;
    const current = cb.exportSnapshot();
    // Edits can share the same savedAt or arrive before the persistence timer.
    if (this.computeSnapshotFingerprint(current) !== baselineFingerprint) return;
    if (this.snapshotPersistence.isSnapshotNewer(remote, current)) {
      this.applyPulledSnapshot(userId, cb, remote);
      return;
    }
    this.refreshMatchingFocusRevision(userId, cb, current, remote);
  }

  private refreshMatchingFocusRevision(
    userId: string, cb: CloudSyncEngineCallbacks, current: DockSnapshot, remote: DockSnapshot,
  ): void {
    const { focusSessionId, focusSessionBaseUpdatedAt: localRevision } = current.session;
    const remoteRevision = remote.session.focusSessionBaseUpdatedAt;
    if (!focusSessionId || focusSessionId !== remote.session.focusSessionId
      || current.savedAt !== remote.savedAt || typeof remoteRevision !== 'string'
      || !Number.isFinite(Date.parse(remoteRevision))
      || compareLwwTimestamp(remoteRevision, localRevision) <= 0) return;

    // A successful write can advance updated_at without changing the saved business snapshot.
    const refreshed = { ...current, session: { ...current.session, focusSessionBaseUpdatedAt: remoteRevision } };
    if (this.computeSnapshotFingerprint(refreshed) === this.computeSnapshotFingerprint(remote)) {
      this.applyPulledSnapshot(userId, cb, refreshed);
    }
  }

  private prepareCloudPull(userId: string): CloudSyncEngineCallbacks | null {
    if (this.isDestroyed) {
      return null;
    }

    const cb = this.callbacks;
    if (!cb) {
      this.logger.warn('pullCloudSnapshot called before init() — skipping', { userId });
      return null;
    }

    if (this.circuitBreakerOpen) {
      this.logger.warn('pullCloudSnapshot: circuit breaker open — skipping');
      return null;
    }

    if (!this.isCurrentUser(userId)) {
      this.logger.debug('pullCloudSnapshot: stale owner — skipping', {
        userId,
        currentUserId: cb.getCurrentSnapshotUserId(),
      });
      return null;
    }

    if (isBrowserNetworkSuspendedWindow()) {
      this.deferCloudPullForBrowserResume(userId, 'preflight');
      return null;
    }

    return cb;
  }

  private async loadRemoteSnapshot(
    userId: string,
    cb: CloudSyncEngineCallbacks,
    baseline: DockSnapshot,
    isCurrentPull: () => boolean,
  ): Promise<DockSnapshot | null> {
    const sessionId = baseline.focusMode ? baseline.session.focusSessionId : undefined;
    const loadResult = await this.loadFocusSessionForPull(userId, baseline, undefined, sessionId);
    if (!isCurrentPull()) return null;

    const remoteRaw = await this.resolveFocusSessionLoadResult(userId, loadResult);
    if (!remoteRaw || !isCurrentPull()) return null;

    const remote = this.snapshotPersistence.normalizeSnapshot(remoteRaw, cb.buildNormalizeContext());
    if (!remote) {
      await this.hydrateRoutineSlots(userId);
      return null;
    }

    return sessionId === undefined || remote.session.focusSessionId === sessionId ? remote : null;
  }

  private async loadFocusSessionForPull(
    userId: string,
    local: DockSnapshot,
    revision?: string,
    sessionId?: string,
  ): Promise<LoadFocusSessionResult> {
    const localSavedAt = typeof local.savedAt === 'string' && local.savedAt
      ? local.savedAt
      : undefined;

    return withTimeout(
      sessionId !== undefined
        ? this.focusConsoleSync.loadFocusSession(userId, localSavedAt, revision, sessionId)
        : this.focusConsoleSync.loadFocusSession(userId, localSavedAt),
      { timeout: TIMEOUT_CONFIG.STANDARD, timeoutMessage: LOAD_FOCUS_SESSION_TIMEOUT_MESSAGE },
    );
  }

  private async resolveFocusSessionLoadResult(
    userId: string,
    loadResult: LoadFocusSessionResult
  ): Promise<unknown | null> {
    if (!loadResult.ok) {
      if (this.isBrowserSuspendedResult(loadResult.error)) {
        this.deferCloudPullForBrowserResume(userId, 'error');
        return null;
      }

      this.logger.warn('loadFocusSession returned error, skipping legacy fallback', loadResult.error);
      await this.hydrateRoutineSlots(userId);
      return null;
    }

    if (!loadResult.value) {
      await this.hydrateRoutineSlots(userId);
      return null;
    }

    return loadResult.value;
  }

  private applyPulledSnapshot(
    userId: string,
    cb: CloudSyncEngineCallbacks,
    remote: DockSnapshot,
    alreadyPersisted = false,
  ): void {
    if (this.isDestroyed) {
      return;
    }

    this.basedFocusEnqueues.delete(userId);
    this.lastEnqueuedSnapshotFingerprints.delete(userId);
    this.lastEnqueuedFocusOperationIds.delete(userId);
    this.pendingSnapshotEnqueues.delete(userId);
    this.setTerminalFocusBaseline(userId, remote);
    this.snapshotPersistence.rememberConfirmedTerminalSnapshot(userId, remote);
    cb.restoreSnapshot(remote);
    this.updateForegroundFocusPull(userId, remote);
    // C-4 fix: 恢复远端快照后取消待执行的云推送，防止旧数据覆盖刚拉取的新快照
    this.cloudPushScheduler.cancelPendingPush();
    if (!alreadyPersisted) cb.scheduleLocalPersist(remote, userId);
    this.cloudPullRetryCount = 0;
    this.resetCircuitBreaker();
  }

  private handleCloudPullError(userId: string, rawError: unknown): void {
    if (this.isDestroyed) {
      return;
    }

    if (!this.isCurrentUser(userId)) {
      this.logger.debug('pullCloudSnapshot: stale owner error — skipping retry side effects', {
        userId,
        currentUserId: this.callbacks?.getCurrentSnapshotUserId(),
      });
      return;
    }

    if (isBrowserNetworkSuspendedError(rawError)) {
      this.deferCloudPullForBrowserResume(userId, 'error');
      return;
    }

    this.logCloudPullError(rawError);

    const statusCode = (rawError as { status?: number })?.status;
    if (statusCode === 401 || statusCode === 403) {
      this.openCircuitBreaker();
      return;
    }

    this.cloudPullRetryCount += 1;
    if (this.cloudPullRetryCount > PARKING_CONFIG.CLOUD_PULL_MAX_RETRIES) {
      this.logger.warn(`pullCloudSnapshot: max retries (${PARKING_CONFIG.CLOUD_PULL_MAX_RETRIES}) reached, giving up`);
      this.cloudPullRetryCount = 0;
      return;
    }

    this.scheduleCloudPullRetry(userId);
  }

  private logCloudPullError(rawError: unknown): void {
    const error = supabaseErrorToError(rawError);
    if (this.isLoadFocusSessionTimeout(rawError)) {
      this.logger.debug('pullCloudSnapshot: loadFocusSession timed out, keeping local focus snapshot', error);
      return;
    }

    this.logger.warn('Failed to pull focus session from cloud', error);
  }

  private scheduleCloudPullRetry(userId: string): void {
    if (this.isDestroyed) {
      return;
    }

    const baseMs = SYNC_CONFIG.DEBOUNCE_DELAY * 2 * Math.pow(2, this.cloudPullRetryCount - 1);
    const jitterMs = Math.floor(Math.random() * SYNC_CONFIG.DEBOUNCE_DELAY);
    const backoffMs = baseMs + jitterMs;
    this.cloudPullTimer.schedule(() => {
      if (this.isDestroyed) {
        return;
      }
      if (!this.isCurrentUser(userId)) {
        this.logger.debug('pullCloudSnapshot: stale owner retry — skipping', {
          userId,
          currentUserId: this.callbacks?.getCurrentSnapshotUserId(),
        });
        return;
      }
      this.lastCloudPullAt = 0;
      this.scheduleCloudPull(userId, false);
    }, backoffMs);
  }

  private isLoadFocusSessionTimeout(error: unknown): boolean {
    const message = String((error as { message?: string })?.message ?? error ?? '');
    return message.includes(LOAD_FOCUS_SESSION_TIMEOUT_MESSAGE);
  }

  // ─── Routine Slot Hydration ───────────────────

  private async hydrateRoutineSlots(userId: string): Promise<void> {
    if (this.isDestroyed) return;

    const cb = this.callbacks;
    if (!cb) return;

    try {
      const routineTasks = await this.loadRoutineTasksForHydration(userId);
      if (this.isDestroyed || !this.isCurrentUser(userId)) return;
      if (routineTasks.length === 0) return;
      cb.updateDailySlots(prev => this.mergeRoutineTasksIntoSlots(prev, routineTasks));
    } catch (rawError) {
      if (isBrowserNetworkSuspendedError(rawError)) {
        this.logger.debug('hydrateRoutineSlots: 浏览器网络挂起窗口内跳过远端读取', { userId });
        return;
      }

      const error = supabaseErrorToError(rawError);
      this.logger.warn('hydrateRoutineSlots failed', error);
    }
  }

  private async loadRoutineTasksForHydration(userId: string): Promise<RoutineTask[]> {
    if (this.isDestroyed) return [];

    const listResult = await withTimeout(
      this.focusConsoleSync.listRoutineTasks(userId),
      { timeout: TIMEOUT_CONFIG.QUICK, timeoutMessage: 'listRoutineTasks 超时' },
    );
    // DATA-C5 fix: async 边界后检查用户是否仍为当前用户，防止跨用户数据污染
    if (this.isDestroyed || !this.isCurrentUser(userId)) return [];

    return this.resolveRoutineTaskListResult(userId, listResult);
  }

  private resolveRoutineTaskListResult(
    userId: string,
    listResult: RoutineTaskListResult
  ): RoutineTask[] {
    if (!listResult.ok) {
      if (this.isBrowserSuspendedResult(listResult.error)) {
        this.deferCloudPullForBrowserResume(userId, 'error');
        return [];
      }

      this.logger.warn('hydrateRoutineSlots: listRoutineTasks returned error', listResult.error);
      return [];
    }

    return listResult.value;
  }

  private mergeRoutineTasksIntoSlots(
    prev: DailySlotEntry[],
    routineTasks: RoutineTask[]
  ): DailySlotEntry[] {
    const byId = new Map(prev.map(slot => [slot.id, slot]));
    const next = [...prev];
    for (const routine of routineTasks) {
      const existing = byId.get(routine.routineId);
      if (existing) {
        this.replaceRoutineSlot(next, existing, routine);
        continue;
      }
      next.push(this.createRoutineSlotEntry(routine));
    }
    return next;
  }

  private replaceRoutineSlot(
    slots: DailySlotEntry[],
    existing: DailySlotEntry,
    routine: RoutineTask
  ): void {
    const idx = slots.findIndex(slot => slot.id === existing.id);
    if (idx < 0) return;

    slots[idx] = {
      ...existing,
      title: routine.title,
      maxDailyCount: routine.maxTimesPerDay,
      isEnabled: routine.isEnabled,
    };
  }

  private createRoutineSlotEntry(routine: RoutineTask): DailySlotEntry {
    return {
      id: routine.routineId,
      title: routine.title,
      maxDailyCount: routine.maxTimesPerDay,
      todayCompletedCount: 0,
      isEnabled: routine.isEnabled,
      createdAt: new Date().toISOString(),
    };
  }

  // ─── Focus Session Records ────────────────────

  buildFocusSessionRecord(
    userId: string,
    snapshot: DockSnapshot,
  ): FocusSessionRecord {
    const cb = this.callbacks;
    if (!cb) {
      this.logger.error('buildFocusSessionRecord called before init() — returning fallback record');
      const now = new Date().toISOString();
      return {
        id: crypto.randomUUID(),
        userId,
        startedAt: now,
        endedAt: null,
        snapshot,
        updatedAt: now,
      };
    }

    const currentContext = cb.getFocusSessionContext();
    const resolvedSessionId =
      snapshot.session.focusSessionId ??
      snapshot.focusSessionState?.sessionId ??
      currentContext?.id ??
      crypto.randomUUID();
    const resolvedSessionStartedAt =
      snapshot.session.focusSessionStartedAt ??
      snapshot.focusSessionState?.sessionStartedAt ??
      currentContext?.startedAt ??
      Date.now();

    if (!currentContext && !snapshot.session.focusSessionId && !snapshot.focusSessionState?.sessionId) {
      cb.setFocusSessionContext({ id: resolvedSessionId, startedAt: resolvedSessionStartedAt });
    }

    const updatedAt = snapshot.savedAt || new Date().toISOString();
    const endedAt = snapshot.session.focusSessionEndedAt;
    const baseUpdatedAt = snapshot.session.focusSessionId === resolvedSessionId
      ? snapshot.session.focusSessionBaseUpdatedAt : undefined;
    return {
      id: resolvedSessionId,
      userId,
      startedAt: new Date(resolvedSessionStartedAt).toISOString(),
      endedAt: snapshot.focusMode ? null : endedAt === undefined ? updatedAt : new Date(endedAt).toISOString(),
      snapshot,
      updatedAt,
      ...(baseUpdatedAt === undefined ? {} : { baseUpdatedAt }),
    };
  }

  // ─── Action Queue Enqueue Helpers ─────────────

  private async enqueueDurableSyncAction(
    ownerUserId: string,
    action: Parameters<ActionQueueService['enqueueDurablyForOwner']>[1],
    context: {
      entityType: string;
      entityId: string;
      onFailure?: () => void;
    },
  ): Promise<boolean> {
    try {
      const actionId = await this.actionQueue.enqueueDurablyForOwner(ownerUserId, action);
      if (actionId) {
        return true;
      }

      context.onFailure?.();
      this.logger.warn('离线同步操作未能完成 durable 入队', {
        ownerUserId,
        entityType: context.entityType,
        entityId: context.entityId,
      });
      return false;
    } catch (error: unknown) {
      context.onFailure?.();
      this.logger.error('离线同步操作 durable 入队异常', {
        ownerUserId,
        entityType: context.entityType,
        entityId: context.entityId,
        error,
      });
      return false;
    }
  }

  preparePersistedFocusClose(
    userId: string,
    snapshot: DockSnapshot,
  ): DockFocusCloseJournalEntry | null {
    if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID || !this.isCurrentUser(userId)
      || !this.isTerminalFocusSnapshot(snapshot)) return null;
    const existing = this.findPendingFocusCloseJournal(userId, snapshot);
    if (existing) return existing;
    const record = this.buildFocusSessionRecord(userId, snapshot);
    if (record.userId !== userId || record.id !== snapshot.session.focusSessionId
      || record.endedAt === null) return null;
    const entry: DockFocusCloseJournalEntry = {
      ownerUserId: userId,
      sessionId: record.id,
      operationId: crypto.randomUUID(),
      record,
    };
    return entry;
  }

  async enqueuePersistedFocusClose(
    userId: string,
    snapshot: DockSnapshot,
    focusCloseJournal?: DockFocusCloseJournalEntry,
  ): Promise<boolean> {
    if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID || !this.isCurrentUser(userId)
      || !this.isTerminalFocusSnapshot(snapshot)) return false;
    const journal = focusCloseJournal ?? this.findPendingFocusCloseJournal(userId, snapshot)
      ?? this.preparePersistedFocusClose(userId, snapshot);
    if (!journal || journal.ownerUserId !== userId || journal.sessionId !== snapshot.session.focusSessionId) {
      return false;
    }
    this.rememberFocusCloseJournal(userId, journal);
    const queued = await this.enqueueFocusSessionSync(userId, snapshot, journal);
    if (queued || !this.isCurrentUser(userId)) return queued;
    const retried = await this.enqueueFocusSessionSync(userId, snapshot, journal);
    if (retried) return true;
    if (this.isCurrentUser(userId)) this.scheduleFocusCloseRecovery(userId, FOCUS_CLOSE_RECOVERY_DELAY_MS);
    return false;
  }

  enqueueFocusSessionSync(
    userId: string,
    snapshot: DockSnapshot,
    focusCloseJournal?: DockFocusCloseJournalEntry,
  ): Promise<boolean> {
    if (this.isDestroyed) return Promise.resolve(false);
    try {
      const fingerprint = this.computeSnapshotFingerprint(snapshot);
      const journal = focusCloseJournal ?? this.findPendingFocusCloseJournal(userId, snapshot);
      if (journal && !focusCloseJournal) {
        this.scheduleFocusCloseRecovery(userId, this.focusCloseRecoveryDelay());
        return Promise.resolve(false);
      }
      const pending = this.pendingSnapshotEnqueues.get(userId);
      if (pending?.fingerprint === fingerprint) {
        if (journal && pending.operationId !== journal.operationId) {
          this.logger.warn('Focus close enqueue refused mismatched pending operation', {
            userId,
            operationId: journal.operationId,
            pendingOperationId: pending.operationId,
          });
          return Promise.resolve(false);
        }
        if (journal) pending.focusCloseJournal ??= journal;
        return this.submitFocusSnapshot(userId, pending);
      }
      if (!journal && isTerminalDockSnapshot(snapshot) && this.isCurrentUser(userId)) {
        if (this.pendingFocusCloseJournals.get(userId)?.some(entry => entry.sessionId === snapshot.session.focusSessionId)) {
          return Promise.resolve(false);
        }
        return this.enqueueJournaledTerminalSnapshot(userId, snapshot, pending ? undefined : this.terminalFocusBaselines.get(userId));
      }

      if (!pending && journal?.terminalEditPhase === undefined
        && fingerprint === this.lastEnqueuedSnapshotFingerprints.get(userId)) {
        if (!journal) return Promise.resolve(true);
        if (this.lastEnqueuedFocusOperationIds.get(userId) === journal.operationId) {
          return this.completeFocusCloseJournal(userId, journal, 'queued').then(cleared => {
            if (!cleared) this.scheduleFocusCloseRecovery(userId, this.focusCloseRecoveryDelay());
            return true;
          });
        }
        this.logger.warn('Focus close enqueue refused mismatched durable operation', {
          userId,
          operationId: journal.operationId,
          durableOperationId: this.lastEnqueuedFocusOperationIds.get(userId),
        });
        return Promise.resolve(false);
      }

      const operationId = journal?.operationId ?? crypto.randomUUID();
      const record = journal?.record ?? this.buildFocusSessionRecord(userId, snapshot);
      const attempt: PendingFocusEnqueue = {
        fingerprint,
        operationId,
        focusCloseJournal: journal,
        snapshot,
        submit: this.prepareFocusRecordEnqueue(userId, record, operationId, journal, submitted => {
          attempt.submittedCloseJournal = submitted;
        }),
        result: null,
      };
      this.lastEnqueuedSnapshotFingerprints.delete(userId);
      this.lastEnqueuedFocusOperationIds.delete(userId);
      this.pendingSnapshotEnqueues.set(userId, attempt);
      return this.submitFocusSnapshot(userId, attempt);
    } catch (error) {
      this.logger.error('focus session sync setup failed', { userId, error });
      return Promise.resolve(false);
    }
  }

  private async enqueueJournaledTerminalSnapshot(
    userId: string, snapshot: DockSnapshot, confirmedBaseline?: DockSnapshot,
  ): Promise<boolean> {
    if (await this.snapshotPersistence.settleCoveredTerminalPush(userId, snapshot, confirmedBaseline)) {
      return this.isCurrentUser(userId) && !this.isDestroyed;
    }
    if (!this.isCurrentUser(userId) || this.isDestroyed) return false;
    const candidate = this.preparePersistedFocusClose(userId, snapshot);
    if (!candidate) return false;
    const journal = await this.snapshotPersistence.reserveTerminalPushJournal(
      userId, { ...candidate, terminalEditPhase: 'reserved' }, confirmedBaseline,
    );
    if (!journal || !this.isCurrentUser(userId) || this.isDestroyed) return false;
    this.rememberFocusCloseJournal(userId, journal);
    if (journal.operationId !== candidate.operationId) {
      this.scheduleFocusCloseRecovery(userId, this.focusCloseRecoveryDelay());
      return false;
    }
    const queued = await this.enqueueFocusSessionSync(userId, journal.record.snapshot, journal);
    if (!queued) this.scheduleFocusCloseRecovery(userId, this.focusCloseRecoveryDelay());
    return queued;
  }

  private submitFocusSnapshot(userId: string, attempt: PendingFocusEnqueue): Promise<boolean> {
    if (attempt.result) return attempt.result;
    attempt.result = attempt.submit().catch(error => {
      this.logger.error('focus session enqueue attempt failed', { userId, error });
      return false;
    }).then(async durable => {
      if (durable && attempt.focusCloseJournal) {
        const expected = attempt.submittedCloseJournal ?? attempt.focusCloseJournal;
        if (!await this.completeFocusCloseJournal(userId, expected, 'queued')) {
          this.scheduleFocusCloseRecovery(userId, this.focusCloseRecoveryDelay());
        }
      }
      if (this.pendingSnapshotEnqueues.get(userId) === attempt) {
        if (durable) {
          this.pendingSnapshotEnqueues.delete(userId);
          if (!this.isDestroyed) {
            this.lastEnqueuedSnapshotFingerprints.set(userId, attempt.fingerprint);
            this.lastEnqueuedFocusOperationIds.set(userId, attempt.operationId);
            this.setTerminalFocusBaseline(userId, attempt.snapshot);
          }
        } else {
          attempt.result = null;
        }
      }
      return durable;
    });
    return attempt.result;
  }

  private prepareFocusRecordEnqueue(
    userId: string,
    record: FocusSessionRecord,
    operationId: string,
    focusCloseJournal?: DockFocusCloseJournalEntry,
    onPreparedClose?: (entry: DockFocusCloseJournalEntry) => void,
  ): () => Promise<boolean> {
    const base = record.baseUpdatedAt === undefined
      ? record.snapshot.session.focusSessionBaseUpdatedAt : record.baseUpdatedAt;
    if (base === undefined || record.baseOperationId !== undefined || focusCloseJournal?.terminalEditPhase === 'prepared') {
      return async () => {
        if (focusCloseJournal) {
          const stored = focusCloseJournal.record.baseOperationId === undefined
            ? this.readStoredFocusCloseJournal(userId, focusCloseJournal) : undefined;
          const captured = stored ?? focusCloseJournal;
          const frozen = captured.terminalEditPhase === 'reserved'
            ? { ...captured, terminalEditPhase: 'prepared' as const } : captured;
          const verified = captured.record.baseOperationId !== undefined || captured.terminalEditPhase === 'prepared'
            ? await this.snapshotPersistence.compareAndSwapFocusCloseJournal(userId, captured, captured)
            : await this.ensurePreparedFocusCloseJournal(userId, captured, frozen);
          if (!this.isUsableFocusCloseJournal(frozen, userId) || !verified) {
            return false;
          }
          this.rememberFocusCloseJournal(userId, frozen);
          onPreparedClose?.(frozen);
          const state = this.basedFocusEnqueues.get(userId) ?? { tail: Promise.resolve(true) };
          const durable = state.tail.then(async () => {
            const enqueued = await this.enqueueFocusWrite(userId, frozen.record, operationId);
            const previous = state.committed;
            if (enqueued) await this.snapshotPersistence.recordQueuedSnapshot(userId, frozen.record.snapshot, operationId);
            if (enqueued && this.basedFocusEnqueues.get(userId) === state && base !== undefined
              && (!previous || previous.sessionId !== record.id || previous.operationId === frozen.record.baseOperationId
                || (frozen.terminalEditPhase === 'prepared' && previous.base !== base))) {
              state.committed = { sessionId: record.id, base, operationId, savedAt: Date.parse(record.updatedAt) };
            }
            return enqueued;
          });
          state.tail = durable;
          this.basedFocusEnqueues.set(userId, state);
          return durable;
        }
        const enqueued = await this.enqueueFocusWrite(userId, record, operationId);
        if (enqueued && isTerminalDockSnapshot(record.snapshot)) {
          await this.snapshotPersistence.recordQueuedSnapshot(userId, record.snapshot, operationId);
        }
        return enqueued;
      };
    }

    const savedAt = Date.parse(record.updatedAt);
    let prepared: FocusSessionRecord | undefined;
    return () => {
      const state = this.basedFocusEnqueues.get(userId) ?? { tail: Promise.resolve(true) };
      const durable = state.tail.then(async () => {
        const previous = state.committed;
        const followsPrevious = this.basedFocusEnqueues.get(userId) === state
          && previous?.sessionId === record.id && previous.base === base && savedAt >= previous.savedAt;
        // An ambiguous enqueue retry must keep the exact revision or predecessor of its first attempt.
        const stored = focusCloseJournal
          ? this.readStoredFocusCloseJournal(userId, focusCloseJournal)
          : undefined;
        // A changed predecessor hint alone does not freeze the operation payload.
        const storedWasPrepared = Boolean(stored && (stored.terminalEditPhase === 'prepared'
          || !samePersistedFocusValue(stored.record, focusCloseJournal?.record)));
        let submitted: DockFocusCloseJournalEntry | undefined;
        if (storedWasPrepared) {
          if (!this.isUsableFocusCloseJournal(stored!, userId)
            || (prepared && !samePersistedFocusValue(prepared, stored!.record))) return false;
          if (!await this.ensurePreparedFocusCloseJournal(userId, stored!, stored!)) return false;
          prepared = stored!.record;
          submitted = stored;
        } else {
          const close = stored ?? focusCloseJournal;
          const predecessor = followsPrevious ? previous.operationId : close?.predecessorOperationId;
          prepared ??= predecessor
            ? { ...record, baseUpdatedAt: undefined, baseOperationId: predecessor }
            : record;
          if (close) {
            submitted = { ...close, record: prepared,
              ...(close.terminalEditPhase === 'reserved' ? { terminalEditPhase: 'prepared' as const } : {}) };
            if (!await this.ensurePreparedFocusCloseJournal(userId, close, submitted)) return false;
          }
        }
        if (submitted) this.rememberFocusCloseJournal(userId, submitted);
        if (submitted) onPreparedClose?.(submitted);
        const enqueued = await this.enqueueFocusWrite(userId, prepared, operationId);
        if (enqueued && this.basedFocusEnqueues.get(userId) === state
          && (!previous || previous.sessionId !== record.id || previous.base !== base
            || prepared.baseOperationId === previous.operationId)) {
          state.committed = { sessionId: record.id, base, operationId, savedAt };
          await this.snapshotPersistence.recordQueuedSnapshot(userId, record.snapshot, operationId);
        }
        return enqueued;
      });
      state.tail = durable;
      this.basedFocusEnqueues.set(userId, state);
      return durable;
    };
  }

  private enqueueFocusWrite(userId: string, record: FocusSessionRecord, operationId?: string): Promise<boolean> {
    return this.enqueueDurableSyncAction(userId, {
      type: 'update',
      entityType: 'focus-session',
      entityId: record.id,
      payload: { record, sourceUserId: userId },
      priority: 'critical',
      ...(operationId === undefined ? {} : { operationId }),
    }, { entityType: 'focus-session', entityId: record.id });
  }

  private isTerminalFocusSnapshot(snapshot: DockSnapshot): boolean {
    return isTerminalDockSnapshot(snapshot);
  }

  private findPendingFocusCloseJournal(
    userId: string,
    snapshot: DockSnapshot,
  ): DockFocusCloseJournalEntry | undefined {
    const fingerprint = this.computeSnapshotFingerprint(snapshot);
    return this.pendingFocusCloseJournals.get(userId)?.find(entry =>
      entry.ownerUserId === userId
      && entry.sessionId === snapshot.session.focusSessionId
      && this.computeSnapshotFingerprint(entry.record.snapshot) === fingerprint);
  }

  private rememberFocusCloseJournal(userId: string, entry: DockFocusCloseJournalEntry): void {
    if (entry.ownerUserId !== userId || entry.record.userId !== userId
      || entry.record.id !== entry.sessionId
      || entry.record.snapshot.session.focusSessionId !== entry.sessionId
      || !this.isTerminalFocusSnapshot(entry.record.snapshot)) return;
    const current = this.pendingFocusCloseJournals.get(userId) ?? [];
    const index = current.findIndex(existing =>
      existing.operationId === entry.operationId
      || (existing.sessionId === entry.sessionId
        && existing.record.snapshot.session.focusSessionEndedAt
          === entry.record.snapshot.session.focusSessionEndedAt));
    if (index >= 0 && current[index]?.operationId !== entry.operationId) return;
    if (index >= 0) current[index] = entry;
    else current.push(entry);
    this.pendingFocusCloseJournals.set(userId, current);
  }

  private async ensurePreparedFocusCloseJournal(
    userId: string,
    expected: DockFocusCloseJournalEntry,
    prepared: DockFocusCloseJournalEntry,
  ): Promise<boolean> {
    if (!this.isUsableFocusCloseJournal(expected, userId)
      || !this.isUsableFocusCloseJournal(prepared, userId)
      || expected.sessionId !== prepared.sessionId
      || expected.operationId !== prepared.operationId) return false;
    const expectedEncoding = canonicalizePersistedValue(expected);
    const preparedEncoding = canonicalizePersistedValue(prepared);
    const readStored = (): DockFocusCloseJournalEntry | undefined =>
      this.readStoredFocusCloseJournal(userId, expected);
    try {
      const stored = readStored();
      if (stored) {
        const storedEncoding = canonicalizePersistedValue(stored);
        if (storedEncoding !== expectedEncoding && storedEncoding !== preparedEncoding) return false;
        if (typeof this.snapshotPersistence.compareAndSwapFocusCloseJournal !== 'function') return false;
        return await this.snapshotPersistence.compareAndSwapFocusCloseJournal(
          userId,
          expected,
          prepared,
        );
      }
      if (typeof this.snapshotPersistence.recordFocusCloseJournal !== 'function') return false;
      const persisted = await this.snapshotPersistence.recordFocusCloseJournal(userId, expected);
      if (persisted === false) {
        const raced = readStored();
        return Boolean(raced
          && canonicalizePersistedValue(raced) === preparedEncoding);
      }
      if (expectedEncoding === preparedEncoding) return true;
      if (typeof this.snapshotPersistence.compareAndSwapFocusCloseJournal !== 'function') return false;
      return await this.snapshotPersistence.compareAndSwapFocusCloseJournal(
        userId,
        expected,
        prepared,
      );
    } catch (error) {
      this.logger.warn('Focus close journal preparation failed', {
        userId,
        sessionId: expected.sessionId,
        operationId: expected.operationId,
        error,
      });
      return false;
    }
  }

  private readStoredFocusCloseJournal(
    userId: string,
    expected: Pick<DockFocusCloseJournalEntry, 'operationId' | 'sessionId'>,
  ): DockFocusCloseJournalEntry | undefined {
    if (typeof this.snapshotPersistence.getFocusCloseJournals !== 'function') return undefined;
    const entry = this.snapshotPersistence.getFocusCloseJournals(userId)
      .find(candidate => candidate.operationId === expected.operationId);
    return entry && this.isUsableFocusCloseJournal(entry, userId)
      && entry.sessionId === expected.sessionId ? entry : undefined;
  }

  private isUsableFocusCloseJournal(
    entry: DockFocusCloseJournalEntry,
    userId: string,
  ): boolean {
    return entry.ownerUserId === userId
      && entry.record.userId === userId
      && entry.record.id === entry.sessionId
      && entry.record.snapshot.focusMode === false
      && entry.record.snapshot.session.focusSessionId === entry.sessionId
      && entry.record.snapshot.session.focusSessionEndedAt !== undefined;
  }

  private async completeFocusCloseJournal(
    userId: string,
    entry: DockFocusCloseJournalEntry,
    disposition: FocusCloseSettlement,
  ): Promise<boolean> {
    if (entry.ownerUserId !== userId || !this.isCurrentUser(userId)) return false;
    let cleared = true;
    if (typeof this.snapshotPersistence.clearFocusCloseJournal === 'function') {
      try {
        cleared = await this.snapshotPersistence.clearFocusCloseJournal(userId, entry.operationId, entry, disposition);
      } catch (error) {
        this.logger.warn('Focus close journal retirement failed', {
          userId,
          sessionId: entry.sessionId,
          operationId: entry.operationId,
          error,
        });
        cleared = false;
      }
    }
    if (cleared === false) return false;
    this.forgetFocusCloseJournal(userId, entry);
    return true;
  }

  private forgetFocusCloseJournal(userId: string, { operationId, sessionId }: DockFocusCloseJournalEntry): void {
    const attempt = this.pendingSnapshotEnqueues.get(userId);
    if (attempt?.operationId === operationId && !attempt.result) this.pendingSnapshotEnqueues.delete(userId);
    const remaining = (this.pendingFocusCloseJournals.get(userId) ?? [])
      .filter(candidate => candidate.operationId !== operationId);
    if (remaining.length > 0) this.pendingFocusCloseJournals.set(userId, remaining);
    else this.pendingFocusCloseJournals.delete(userId);
    if (!remaining.some(candidate => candidate.sessionId === sessionId)) {
      this.cloudPushScheduler.resumeAfterJournalSettlement(userId, sessionId);
    }
  }

  private scheduleFocusCloseRecovery(userId: string, delayMs = 0): void {
    if (this.isDestroyed || userId === AUTH_CONFIG.LOCAL_MODE_USER_ID
      || !this.isCurrentUser(userId)
      || (this.pendingFocusCloseJournals.get(userId)?.length ?? 0) === 0) return;
    if (delayMs <= 0) this.focusCloseRecoveryAttempts = 0;
    this.focusCloseRecoveryAttempts = Math.min(this.focusCloseRecoveryAttempts + 1, 6);
    this.focusCloseRecoveryTimer.schedule(() => {
      void this.recoverFocusCloseJournals(userId);
    }, delayMs);
  }

  private async recoverFocusCloseJournals(userId: string): Promise<void> {
    if (this.isDestroyed || !this.isCurrentUser(userId)) return;
    const epoch = this.cloudPullEpoch;
    const isCurrent = () => !this.isDestroyed && this.isCurrentUser(userId) && epoch === this.cloudPullEpoch;
    const entries = [...(this.pendingFocusCloseJournals.get(userId) ?? [])];
    if (entries.length === 0) return;
    const loadState = typeof this.actionQueue.getCurrentOwnerStorageLoadState === 'function'
      ? this.actionQueue.getCurrentOwnerStorageLoadState()
      : 'loaded';
    if (loadState !== 'loaded') {
      this.scheduleFocusCloseRecovery(userId, this.focusCloseRecoveryDelay());
      return;
    }

    let retryNeeded = false;
    for (const captured of entries) {
      if (!isCurrent()) return;
      const entry = await this.snapshotPersistence.readFocusCloseJournal(userId, captured.operationId);
      if (!isCurrent()) return;
      if (entry === null) {
        const settled = await this.snapshotPersistence.readFocusCloseSettlement(userId, captured.operationId).catch(() => undefined);
        if (!isCurrent()) return;
        if (settled?.sessionId === captured.sessionId && this.sameFocusCloseIntent(captured.record, settled.record)) {
          this.setTerminalFocusBaseline(userId, settled.record.snapshot);
          this.forgetFocusCloseJournal(userId, captured);
        } else {
          retryNeeded = true;
        }
        continue;
      }
      if (entry === undefined) {
        retryNeeded = true;
        continue;
      }
      if (entry.sessionId !== captured.sessionId || !this.sameFocusCloseIntent(captured.record, entry.record)) continue;
      const attempt = this.pendingSnapshotEnqueues.get(userId);
      if (attempt?.operationId === entry.operationId && attempt.result) {
        retryNeeded = true;
        continue;
      }
      if (!samePersistedFocusValue(captured, entry)) {
        if (attempt?.operationId === entry.operationId) {
          this.pendingSnapshotEnqueues.delete(userId);
        }
        this.rememberFocusCloseJournal(userId, entry);
      }
      const status = await this.inspectDurableFocusClose(userId, entry);
      if (!isCurrent()) return;
      if (status === 'queued' || status === 'resolved') {
        this.setTerminalFocusBaseline(userId, entry.record.snapshot);
        if (!await this.completeFocusCloseJournal(userId, entry, status)) retryNeeded = true;
        continue;
      }
      if (status === 'blocked' || status === 'awaiting-resolution') {
        if (status === 'awaiting-resolution') retryNeeded = true;
        if (this.focusCloseRecoveryAttempts > 1) continue;
        this.logger.warn('Focus close recovery retained behind dead-letter evidence', {
          userId,
          sessionId: entry.sessionId,
          operationId: entry.operationId,
        });
        continue;
      }
      if (status === 'unknown') {
        retryNeeded = true;
        continue;
      }
      const queued = await this.enqueueFocusSessionSync(userId, entry.record.snapshot, entry);
      if (!queued) retryNeeded = true;
    }
    if (!retryNeeded || !isCurrent()
      || (this.pendingFocusCloseJournals.get(userId)?.length ?? 0) === 0) return;
    this.scheduleFocusCloseRecovery(userId, this.focusCloseRecoveryDelay());
  }

  private focusCloseRecoveryDelay(): number {
    return Math.min(FOCUS_CLOSE_RECOVERY_MAX_DELAY_MS,
      FOCUS_CLOSE_RECOVERY_DELAY_MS * (2 ** Math.max(0, this.focusCloseRecoveryAttempts - 1)));
  }

  private sameFocusCloseIntent(original: FocusSessionRecord, current: FocusSessionRecord): boolean {
    if (samePersistedFocusValue(original, current)) return true;
    if (original.baseOperationId !== undefined || original.baseUpdatedAt === undefined
      || current.baseUpdatedAt !== undefined || !current.baseOperationId) return false;
    return samePersistedFocusValue(
      { ...original, baseUpdatedAt: undefined, baseOperationId: current.baseOperationId }, current,
    );
  }

  private async inspectDurableFocusClose(
    userId: string,
    entry: DockFocusCloseJournalEntry,
  ): Promise<'queued' | 'resolved' | 'blocked' | 'awaiting-resolution' | 'clear' | 'unknown'> {
    const witness = await this.queueBackup.readReloadWitness(userId, true);
    if (witness.status !== 'verified' || witness.focusConflictArchive === undefined) return 'unknown';
    const archive = witness.focusConflictArchive;
    const sameClose = (action: QueuedAction) => {
      const payload = action.payload as Partial<FocusSessionPayload> | undefined;
      return action.type === 'update'
        && payload?.sourceUserId === userId && this.isSameTerminalFocusAction(action, entry)
        && samePersistedFocusValue(payload.record, entry.record);
    };
    const exactAction = (action: QueuedAction) => action.operationId === entry.operationId && sameClose(action);
    const resolutions = [...(archive?.archives ?? []), ...(archive?.supersededAttempts ?? [])];
    if (resolutions.some(item => exactAction(item.item.action) || item.sourceObservations?.some(observation => {
        const source = decodeFocusConflictSourceObservation(observation);
        return source !== null && exactAction(source.action);
      }))) return 'resolved';
    const hasCloseEvidence = (action: QueuedAction) => action.operationId === entry.operationId
      || this.isSameTerminalFocusAction(action, entry);
    if (resolutions.some(item => hasCloseEvidence(item.item.action))) return 'blocked';
    const deadLetters = witness.deadLetters.status === 'verified-present' ? witness.deadLetters.items : [];
    if (deadLetters.some(item => hasCloseEvidence(item.action))) {
      return 'awaiting-resolution';
    }
    const durable = witness.actionQueue.status === 'verified-present' ? witness.actionQueue.items : [];
    const removal = classifyFocusCloseRemoval(witness.deadLetterRemovalEvidence ?? [], userId, entry.sessionId,
      entry.operationId, entry.record.snapshot.session.focusSessionEndedAt, entry.record);
    if (!durable.some(hasCloseEvidence)) {
      if (removal === 'exact') return 'resolved';
      if (removal === 'ambiguous') return 'blocked';
    }
    const actions = [...durable, ...this.actionQueue.getActionsForEntity('focus-session', entry.sessionId)];
    const matchingActions = actions.filter(action =>
      this.isSameTerminalFocusAction(action, entry));
    const aliases = actions.filter(action => action.operationId === entry.operationId);
    if (matchingActions.length > 0 && matchingActions.every(sameClose)
      && aliases.every(exactAction) && durable.some(sameClose)) return 'queued';
    if (aliases.length > 0) {
      const exact = aliases.every(exactAction) && matchingActions.length === aliases.length;
      if (!exact) return 'blocked';
      return durable.some(hasCloseEvidence) ? 'queued' : 'unknown';
    }
    if (matchingActions.length > 0) return 'blocked';
    if (this.actionQueue.deadLetterQueue().some(item => hasCloseEvidence(item.action))) return 'awaiting-resolution';
    return 'clear';
  }

  private isSameTerminalFocusAction(
    action: { entityType: string; entityId: string; payload?: unknown },
    entry: DockFocusCloseJournalEntry,
  ): boolean {
    if (action.entityType !== 'focus-session' || action.entityId !== entry.sessionId) return false;
    const payload = action.payload as Partial<FocusSessionPayload> | undefined;
    const record = payload?.record;
    return record?.userId === entry.ownerUserId
      && record.id === entry.sessionId
      && record.snapshot?.focusMode === false
      && record.snapshot.session?.focusSessionId === entry.sessionId
      && record.snapshot.session.focusSessionEndedAt
        === entry.record.snapshot.session.focusSessionEndedAt
      && record.snapshot.savedAt === entry.record.snapshot.savedAt;
  }

  private setTerminalFocusBaseline(userId: string, snapshot: DockSnapshot | undefined): void {
    if (snapshot && isTerminalDockSnapshot(snapshot)) this.terminalFocusBaselines.set(userId, snapshot);
    else this.terminalFocusBaselines.delete(userId);
  }

  /** Fingerprint all persisted snapshot state except root savedAt, with stable object-key ordering. */
  private computeSnapshotFingerprint(snapshot: DockSnapshot): string {
    return JSON.stringify({ ...snapshot, savedAt: undefined }, (_key: string, value: unknown) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
    });
  }

  enqueueRoutineTaskSync(userId: string, routineTask: RoutineTask): Promise<boolean> {
    if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return Promise.resolve(true);
    }

    return this.enqueueDurableSyncAction(userId, {
      type: 'update',
      entityType: 'routine-task',
      entityId: routineTask.routineId,
      payload: { userId, routineTask, sourceUserId: userId },
      priority: 'normal',
    }, {
      entityType: 'routine-task',
      entityId: routineTask.routineId,
    });
  }

  enqueueRoutineCompletionSync(completion: RoutineCompletionMutation): Promise<boolean> {
    if (completion.userId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      return Promise.resolve(true);
    }

    return this.enqueueDurableSyncAction(completion.userId, {
      type: 'create',
      entityType: 'routine-completion',
      entityId: completion.completionId,
      payload: { completion, sourceUserId: completion.userId },
      priority: 'normal',
    }, {
      entityType: 'routine-completion',
      entityId: completion.completionId,
    });
  }

  // ─── Cleanup ──────────────────────────────────

  ngOnDestroy(): void {
    if (this.isDestroyed) {
      return;
    }
    this.isDestroyed = true;
    this.unsubscribeFocusStorageLoad?.();
    this.pendingSnapshotEnqueues.clear();
    this.lastEnqueuedSnapshotFingerprints.clear();
    this.lastEnqueuedFocusOperationIds.clear();
    this.pendingFocusCloseJournals.clear();
    this.cancelTimers();
  }

  cancelTimers(): void {
    this.cloudPullEpoch += 1;
    this.foregroundFocusPull = null;
    this.foregroundFocusPullTimer.cancel();
    this.focusCloseRecoveryTimer.cancel();
    this.focusCloseRecoveryAttempts = 0;
    this.terminalFocusBaselines.clear();
    this.pendingFocusCloseJournals.clear();
    this.basedFocusEnqueues.clear();
    this.cloudPushScheduler.cancel();
    this.directWidgetNotify.dispose();
    this.cloudPullTimer.cancel();
    this.circuitBreakerResetTimer.cancel();
    this.circuitBreakerOpen = false;
    this.cloudPullRetryCount = 0;
    this.lastCloudPullAt = 0;
  }

  /** 断路器：不可恢复错误时停止重试，30 秒后自动半开 */
  private openCircuitBreaker(): void {
    this.circuitBreakerOpen = true;
    this.cloudPullRetryCount = 0;
    this.logger.warn('Circuit breaker opened — halting cloud pull retries for 30s');
    this.circuitBreakerResetTimer.schedule(() => {
      if (this.isDestroyed) {
        return;
      }
      this.circuitBreakerOpen = false;
      this.logger.info('Circuit breaker half-open — next pull attempt allowed');
    }, PARKING_CONFIG.CLOUD_CIRCUIT_BREAKER_RESET_MS);
  }

  private resetCircuitBreaker(): void {
    if (this.circuitBreakerOpen) {
      this.circuitBreakerOpen = false;
      this.circuitBreakerResetTimer.cancel();
    }
  }
}
