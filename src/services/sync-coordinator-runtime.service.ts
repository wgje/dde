import { Injectable, inject } from '@angular/core';
import {
  ProjectDataService,
} from '../core-bridge';
import { SYNC_CONFIG } from '../config/sync.config';
import { STARTUP_PERF_CONFIG } from '../config/startup-performance.config';
import { FEATURE_FLAGS } from '../config/feature-flags.config';
import { Project } from '../models';
import { ActionQueueService } from './action-queue.service';
import { ChangeTrackerService } from './change-tracker.service';
import { LoggerService } from './logger.service';
import { PersistSchedulerService } from './persist-scheduler.service';
import { ProjectStateService } from './project-state.service';
import { ProjectSyncOperationsService } from './project-sync-operations.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { TabSyncService } from './tab-sync.service';
import { AuthService } from './auth.service';
import { getRemainingBrowserNetworkResumeDelayMs, isBrowserNetworkSuspendedWindow } from '../utils/browser-network-suspension';
import { pushStartupTrace } from '../utils/startup-trace';

const TASK_TAB_REFRESH_RETRY_DELAYS_MS = [1_000, 3_000] as const;

interface TaskTabRefreshIntent {
  readonly projectId: string;
  readonly ownerUserId: string;
  readonly authFence: string;
  readonly readFailures: number;
}

interface TaskTabRefreshCallbacks {
  refreshActiveProject: () => Promise<{ skippedReason?: string }>;
  subscribeToPendingWrites: (listener: () => void) => () => void;
}

@Injectable({ providedIn: 'root' })
export class SyncCoordinatorRuntimeService {
  private readonly logger = inject(LoggerService).category('SyncCoordinator');
  private readonly actionQueue = inject(ActionQueueService);
  private readonly authService = inject(AuthService);
  private readonly changeTracker = inject(ChangeTrackerService);
  private readonly persistScheduler = inject(PersistSchedulerService);
  private readonly projectData = inject(ProjectDataService);
  private readonly projectState = inject(ProjectStateService);
  private readonly projectSyncOps = inject(ProjectSyncOperationsService);
  private readonly sentryLazyLoader = inject(SentryLazyLoaderService);
  private readonly tabSync = inject(TabSyncService);

  private lastSnapshotHash = '';
  private readonly tabSyncLocalRefreshAt = new Map<string, number>();
  private tabSyncLocalRefreshCount = 0;
  private taskTabRefreshIntent: TaskTabRefreshIntent | null = null;
  private taskTabRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private taskTabRefreshRunning = false;
  private taskTabQueueReconciliation: TaskTabRefreshIntent | null = null;
  private scheduleTaskTabRefresh: (() => void) | null = null;
  private teardownTaskTabRefresh: (() => void) | null = null;

  startLocalAutosave(): void {
    this.persistScheduler.setCallbacks({
      saveSnapshot: async () => {
        const projects = this.projectState.getProjectsWithCurrentData();
        if (projects.length === 0) return;

        const userId = this.authService.currentUserId();
        if (!userId) return;

        const hash = `${userId}|${JSON.stringify(projects)}`;
        if (hash === this.lastSnapshotHash) return;

        await this.projectData.saveOfflineSnapshotAndWait(projects, userId);
        this.lastSnapshotHash = hash;
      },
      doPersist: async () => {
        // 持久化交由 saveSnapshot 逻辑统一处理。
      },
    });
    this.persistScheduler.startLocalAutosave();

    this.logger.info('本地自动保存已启动（委托 PersistSchedulerService）', {
      interval: `${SYNC_CONFIG.LOCAL_AUTOSAVE_INTERVAL}ms`,
      dirtyCheck: true,
    });
  }

  validateRequiredProcessors(): void {
    const requiredProcessors = [
      'project:create',
      'project:update',
      'project:delete',
      'task:create',
      'task:update',
      'task:delete',
      'attachment:create',
      'preference:update',
    ];

    const missing = this.actionQueue.validateProcessors(requiredProcessors);
    if (missing.length > 0 && typeof ngDevMode !== 'undefined' && ngDevMode) {
      this.logger.error('缺少必需的 ActionQueue 处理器', {
        missing: missing.join(', '),
        registered: this.actionQueue.getRegisteredProcessorTypes(),
      });
    }
  }

  setupTabSyncLocalRefresh(
    hasPendingChangesForProject: (projectId: string) => boolean,
    taskRefresh: TaskTabRefreshCallbacks,
  ): void {
    if (!FEATURE_FLAGS.TAB_SYNC_LOCAL_REFRESH_V1 || this.teardownTaskTabRefresh) {
      return;
    }

    this.tabSync.setOnDataSyncedCallback((projectId, updatedAt) => {
      this.handleTabSyncLocalRefresh(projectId, updatedAt, hasPendingChangesForProject);
    });

    const schedule = () => this.queueTaskTabRefresh(hasPendingChangesForProject, taskRefresh.refreshActiveProject);
    this.scheduleTaskTabRefresh = schedule;
    this.tabSync.setOnTaskDataSyncedCallback((projectId, ownerUserId) => {
      const intent = { projectId, ownerUserId, authFence: this.authService.captureAuthIdentityFence(), readFailures: 0 };
      const current = this.isTaskTabRefreshCurrent(intent);
      pushStartupTrace('tab_sync.task_hint_received', { current });
      if (!current) return;
      this.taskTabRefreshIntent = intent;
      schedule();
    });
    const unsubscribeQueue = this.actionQueue.subscribeToQueueSettled(summary => {
      const settled = summary.settledTaskProjects;
      if (!settled) return;
      pushStartupTrace('tab_sync.task_projects_settled', { count: settled.projectIds.length });
      for (const projectId of settled.projectIds) {
        this.tabSync.notifyTaskDataSynced(projectId, settled.ownerUserId);
      }
    });
    const unsubscribePending = taskRefresh.subscribeToPendingWrites(schedule);
    const page = typeof window !== 'undefined' ? window : null;
    const view = typeof document !== 'undefined' ? document : null;
    page?.addEventListener('online', schedule);
    page?.addEventListener('focus', schedule);
    view?.addEventListener('visibilitychange', schedule);
    this.teardownTaskTabRefresh = () => {
      unsubscribeQueue();
      unsubscribePending();
      page?.removeEventListener('online', schedule);
      page?.removeEventListener('focus', schedule);
      view?.removeEventListener('visibilitychange', schedule);
    };
  }

  teardownTabSyncLocalRefresh(): void {
    this.tabSyncLocalRefreshAt.clear();
    this.teardownTaskTabRefresh?.();
    this.teardownTaskTabRefresh = null;
    this.scheduleTaskTabRefresh = null;
    this.taskTabRefreshIntent = null;
    this.taskTabQueueReconciliation = null;
    if (this.taskTabRefreshTimer !== null) clearTimeout(this.taskTabRefreshTimer);
    this.taskTabRefreshTimer = null;
    if (FEATURE_FLAGS.TAB_SYNC_LOCAL_REFRESH_V1) {
      this.tabSync.setOnDataSyncedCallback(() => {});
      this.tabSync.setOnTaskDataSyncedCallback(null);
    }
  }

  private isTaskTabRefreshCurrent(intent: TaskTabRefreshIntent): boolean {
    return this.authService.currentUserId() === intent.ownerUserId
      && this.authService.captureAuthIdentityFence() === intent.authFence
      && this.projectState.activeProjectId() === intent.projectId;
  }

  private readyTaskTabRefresh(hasPending: (projectId: string) => boolean): TaskTabRefreshIntent | null {
    const intent = this.taskTabRefreshIntent;
    if (!intent) return null;
    if (!this.isTaskTabRefreshCurrent(intent)) {
      this.taskTabRefreshIntent = null;
      return null;
    }
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      pushStartupTrace('tab_sync.task_refresh_deferred', { reason: 'hidden' });
      return null;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      pushStartupTrace('tab_sync.task_refresh_deferred', { reason: 'offline' });
      return null;
    }
    const pending = hasPending(intent.projectId);
    if (pending || this.changeTracker.hasProjectChanges(intent.projectId)) {
      pushStartupTrace('tab_sync.task_refresh_deferred', { reason: 'pending-local-writes' });
      if (pending) this.reconcileTaskTabQueue(intent);
      return null;
    }
    return intent;
  }

  private reconcileTaskTabQueue(intent: TaskTabRefreshIntent): void {
    if (this.taskTabQueueReconciliation === intent) return;
    this.taskTabQueueReconciliation = intent;
    void this.actionQueue.reconcilePeerTaskQueueView(
      intent.projectId, intent.ownerUserId,
      () => this.taskTabRefreshIntent === intent && this.isTaskTabRefreshCurrent(intent),
    ).then(reconciled => {
      if (reconciled) this.scheduleTaskTabRefresh?.();
    }).catch(error => this.logger.warn('其他标签页任务结算后的队列核对失败', { error }))
      .finally(() => {
        if (this.taskTabQueueReconciliation === intent) this.taskTabQueueReconciliation = null;
      });
  }

  private queueTaskTabRefresh(
    hasPending: (projectId: string) => boolean, refresh: TaskTabRefreshCallbacks['refreshActiveProject'],
  ): void {
    if (this.taskTabRefreshRunning || this.taskTabRefreshTimer !== null) return;
    const intent = this.readyTaskTabRefresh(hasPending);
    if (!intent) return;
    const retryDelayMs = TASK_TAB_REFRESH_RETRY_DELAYS_MS[intent.readFailures - 1] ?? 150;
    this.taskTabRefreshTimer = setTimeout(() => {
      this.taskTabRefreshTimer = null;
      void this.runTaskTabRefresh(hasPending, refresh);
    }, Math.max(retryDelayMs, getRemainingBrowserNetworkResumeDelayMs() + 50));
  }

  private async runTaskTabRefresh(
    hasPending: (projectId: string) => boolean, refresh: TaskTabRefreshCallbacks['refreshActiveProject'],
  ): Promise<void> {
    const intent = this.readyTaskTabRefresh(hasPending);
    const schedule = this.scheduleTaskTabRefresh;
    if (!intent || !schedule) return;
    if (isBrowserNetworkSuspendedWindow()) {
      schedule();
      return;
    }

    this.taskTabRefreshIntent = null;
    this.taskTabRefreshRunning = true;
    let waitForPendingWrites = false;
    let retryRead = false;
    pushStartupTrace('tab_sync.task_refresh_started');
    try {
      const result = await refresh();
      waitForPendingWrites = result.skippedReason === 'pending-local-writes';
      retryRead = result.skippedReason === 'remote-project-missing'
        || result.skippedReason === 'tombstone-query-incomplete'
        || result.skippedReason === 'local-project-changed-during-refresh';
    } catch (error) {
      retryRead = true;
      this.logger.warn('其他标签页任务同步后的项目刷新失败', { error });
    } finally {
      this.taskTabRefreshRunning = false;
      const canRetry = retryRead && intent.readFailures < TASK_TAB_REFRESH_RETRY_DELAYS_MS.length;
      if ((waitForPendingWrites || canRetry) && this.scheduleTaskTabRefresh === schedule
        && !this.taskTabRefreshIntent && this.isTaskTabRefreshCurrent(intent)) {
        this.taskTabRefreshIntent = waitForPendingWrites ? intent : { ...intent, readFailures: intent.readFailures + 1 };
      }
      pushStartupTrace('tab_sync.task_refresh_finished', { waitForPendingWrites, retryRead, canRetry });
      if (!waitForPendingWrites || this.taskTabRefreshIntent !== intent) {
        this.scheduleTaskTabRefresh?.();
      }
    }
  }

  private handleTabSyncLocalRefresh(
    projectId: string,
    updatedAt: string,
    hasPendingChangesForProject: (projectId: string) => boolean,
  ): void {
    const now = Date.now();
    const lastRefreshAt = this.tabSyncLocalRefreshAt.get(projectId) ?? 0;
    if (now - lastRefreshAt < STARTUP_PERF_CONFIG.TAB_SYNC_LOCAL_REFRESH_COOLDOWN_MS) {
      return;
    }
    this.tabSyncLocalRefreshAt.set(projectId, now);

    if (hasPendingChangesForProject(projectId) || this.changeTracker.hasProjectChanges(projectId)) {
      return;
    }

    const snapshotProject = this.findSnapshotProject(projectId);
    if (!snapshotProject || !this.projectState.projects().some(project => project.id === projectId)) {
      return;
    }

    this.projectState.updateProjects(projects => projects.map(project => {
      if (project.id !== projectId) {
        return project;
      }

      return this.projectSyncOps.validateAndRebalance({
        ...snapshotProject,
        pendingSync: false,
        syncSource: 'synced',
      });
    }));

    this.recordTabSyncLocalRefresh(projectId, updatedAt);
  }

  private findSnapshotProject(projectId: string): Project | null {
    const snapshot = this.projectData.loadOfflineSnapshot();
    if (!snapshot || snapshot.length === 0) {
      return null;
    }
    return snapshot.find(project => project.id === projectId) ?? null;
  }

  private recordTabSyncLocalRefresh(projectId: string, updatedAt: string): void {
    this.tabSyncLocalRefreshCount += 1;
    this.sentryLazyLoader.addBreadcrumb({
      category: 'tabsync',
      message: 'tabsync.local_refresh.count',
      level: 'info',
      data: {
        projectId,
        updatedAt,
        count: this.tabSyncLocalRefreshCount,
      },
    });
  }
}
