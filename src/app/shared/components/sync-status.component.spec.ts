import { ComponentFixture, TestBed } from '@angular/core/testing';
import { computed, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncStatusComponent } from './sync-status.component';
import { ActionQueueService } from '../../../services/action-queue.service';
import { SyncStateService } from '../../core/services/sync/sync-state.service';
import { SyncCoordinatorService } from '../../../services/sync-coordinator.service';
import { ProjectStateService } from '../../../services/project-state.service';
import { AuthService } from '../../../services/auth.service';
import { ConflictStorageService } from '../../../services/conflict-storage.service';
import { RetryQueueService } from '../../core/services/sync/retry-queue.service';
import { ToastService } from '../../../services/toast.service';
import { LoggerService } from '../../../services/logger.service';
import type { QueuedAction, DeadLetterItem } from '../../../services/action-queue.types';
import { RECOVERABLE_SYNC_ERROR_MESSAGES } from '../../../config/sync.config';
import { FocusConsoleSyncService } from '../../core/services/sync/focus-console-sync.service';
import { DisasterBackupService, ExportConnectionIdentityVersionError } from '../../../services/disaster-backup.service';
import { AppLifecycleReloadCoordinator } from '../../../services/app-lifecycle-reload.coordinator';

function createQueuedAction(entityType: QueuedAction['entityType'], suffix = ''): QueuedAction {
  const now = Date.now();

  return {
    id: `${entityType}-action${suffix}`,
    operationId: `${entityType}-operation${suffix}`,
    type: 'update',
    entityType,
    entityId: `${entityType}-1${suffix}`,
    payload: {} as unknown as QueuedAction['payload'],
    timestamp: now,
    retryCount: 0,
    priority: entityType === 'focus-session' ? 'critical' : 'normal',
  };
}

function createDeadLetter(
  entityType: QueuedAction['entityType'],
  lastError: string,
  suffix = '',
): DeadLetterItem {
  return {
    action: { ...createQueuedAction(entityType, suffix), lastError, syncState: 'dead_letter' },
    failedAt: new Date().toISOString(),
    reason: `业务错误: ${lastError}`,
  };
}

type MutableSyncStatusComponent = {
  pendingClearTimer: ReturnType<typeof setTimeout> | null;
  schedulePendingClearTimer: (next: number) => void;
  clearPendingTimers: () => void;
};

describe('SyncStatusComponent', () => {
  let fixture: ComponentFixture<SyncStatusComponent>;
  const pendingActions = signal<QueuedAction[]>([]);
  const deadLetters = signal<DeadLetterItem[]>([]);
  const queueFrozen = signal(false);
  const queueFreezeReason = signal<string | null>(null);
  const syncState = signal({
    isSyncing: false,
    isOnline: true,
    offlineMode: false,
    sessionExpired: false,
    lastSyncTime: null as string | null,
    pendingCount: 0,
    syncError: null as string | null,
    backgroundSyncNotice: null as string | null,
    cloudSyncPausedReason: null as 'no-session' | 'refresh-failed' | 'upgrade-required' | null,
    hasConflict: false,
    conflictData: null,
  });
  const currentUserId = signal<string | null>('user-1');
  const conflictCount = signal(0);
  const hasUnresolvedConflicts = signal(false);
  const isLoadingRemote = signal(false);
  const activeProjectId = signal('project-1');
  const legacyReviewCount = signal(0);
  const ownerStorageLoadState = { value: 'loaded' as 'loading' | 'loaded' | 'unknown' };
  const ownerStorageListeners = new Set<() => void>();

  const archiveRemoteFocusConflict = vi.fn();
  const readFocusSessionById = vi.fn();
  const getProjectsWithCurrentData = vi.fn((): unknown[] => []);
  const triggerVersionReload = vi.fn().mockResolvedValue(undefined);
  const probeCloudReachability = vi.fn().mockResolvedValue(true);
  const buildLocalBlob = vi.fn(async () => ({
    payload: {},
    blob: new Blob(['{}'], { type: 'application/json' }),
    deferredCloudUserState: false,
  }));
  const readRawExportEvidence = vi.fn();
  const projectStateWithCurrentData = {
    activeProjectId,
    getProjectsWithCurrentData,
  };

  const actionQueueMock = {
    retryFrozenStorage: vi.fn(async () => false),
    getCurrentOwnerStorageLoadState: () => ownerStorageLoadState.value,
    subscribeToOwnerStorageLoadStateChanges: (listener: () => void) => {
      ownerStorageListeners.add(listener);
      return () => { ownerStorageListeners.delete(listener); };
    },
    pendingActions,
    queueSize: computed(() => pendingActions().length),
    deadLetterQueue: deadLetters,
    deadLetterSize: computed(() => deadLetters().length),
    queueFrozen,
    queueFreezeReason,
    isProcessing: signal(false),
    processQueue: vi.fn().mockResolvedValue({ processed: 0, failed: 0, movedToDeadLetter: 0 }),
    retryDeadLetter: vi.fn(),
    dismissDeadLetter: vi.fn(),
    archiveRemoteFocusConflict,
    storage: { archiveRemoteFocusConflict },
    clearDeadLetterQueue: vi.fn(),
    downloadEscapeExport: vi.fn(),
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    ownerStorageLoadState.value = 'loaded';
    pendingActions.set([]);
    deadLetters.set([]);
    queueFrozen.set(false);
    queueFreezeReason.set(null);
    syncState.set({
      isSyncing: false,
      isOnline: true,
      offlineMode: false,
      sessionExpired: false,
      lastSyncTime: null,
      pendingCount: 0,
      syncError: null,
      backgroundSyncNotice: null,
      cloudSyncPausedReason: null,
      hasConflict: false,
      conflictData: null,
    });
    currentUserId.set('user-1');
    conflictCount.set(0);
    hasUnresolvedConflicts.set(false);
    isLoadingRemote.set(false);
    activeProjectId.set('project-1');
    legacyReviewCount.set(0);
    archiveRemoteFocusConflict.mockReset();
    archiveRemoteFocusConflict.mockResolvedValue({ status: 'archived' });
    readFocusSessionById.mockReset();
    readFocusSessionById.mockResolvedValue({ ok: true, value: { id: 'focus-session-1', userId: 'user-1', startedAt: '2026-06-18T00:00:00.000Z', endedAt: null, updatedAt: '2026-06-18T00:01:00.000Z', snapshot: { version: 7, entries: [], focusMode: true, isDockExpanded: true, muteWaitTone: false, session: {}, dailySlots: [], suspendChainRootTaskId: null, suspendRecommendationLocked: false, pendingDecision: null, dailyResetDate: '2026-06-18', savedAt: '2026-06-18T00:01:00.000Z' } } });
    getProjectsWithCurrentData.mockReset();
    getProjectsWithCurrentData.mockReturnValue([]);
    triggerVersionReload.mockClear();
    probeCloudReachability.mockReset();
    probeCloudReachability.mockResolvedValue(true);
    buildLocalBlob.mockReset();
    buildLocalBlob.mockResolvedValue({ payload: {}, blob: new Blob(['{}'], { type: 'application/json' }), deferredCloudUserState: false });

    await TestBed.configureTestingModule({
      imports: [SyncStatusComponent],
      providers: [
        { provide: ActionQueueService, useValue: actionQueueMock },
        { provide: SyncStateService, useValue: { syncState } },
        {
          provide: SyncCoordinatorService,
          useValue: {
            isLoadingRemote,
            resyncActiveProject: vi.fn().mockResolvedValue({ success: true, conflictDetected: false, message: 'ok' }),
            probeCloudReachability,
          },
        },
        { provide: ProjectStateService, useValue: projectStateWithCurrentData },
        { provide: AuthService, useValue: { currentUserId, captureAuthIdentityFence: () => 'fence-1' } },
        { provide: FocusConsoleSyncService, useValue: { readFocusSessionById } },
        { provide: DisasterBackupService, useValue: { buildLocalBlob, readRawExportEvidence } },
        { provide: ConflictStorageService, useValue: { conflictCount, hasUnresolvedConflicts } },
        {
          provide: RetryQueueService,
          useValue: {
            processQueue: vi.fn().mockResolvedValue(undefined),
            getCapacityPercent: vi.fn().mockReturnValue(0),
            legacyReviewCount,
          },
        },
        {
          provide: ToastService,
          useValue: {
            success: vi.fn(),
            warning: vi.fn(),
            error: vi.fn(),
          },
        },
        { provide: LoggerService, useValue: { error: vi.fn(), warn: vi.fn() } },
        { provide: AppLifecycleReloadCoordinator, useValue: { triggerVersionReload } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(SyncStatusComponent);
    fixture.detectChanges();
  }, 5000);

  it.each(['loading', 'unknown'] as const)('队列恢复为 %s 时不得把空内存视图当作已保存', state => {
    ownerStorageLoadState.value = state;
    ownerStorageListeners.forEach(listener => listener());
    fixture.detectChanges();
    expect(fixture.componentInstance.statusDotClass()).toBe('bg-stone-400');
    expect(fixture.componentInstance.detailedStatus()).toBe('本地同步队列尚未确认，请保留站点数据');
    expect(fixture.componentInstance.hasIssues()).toBe(true);
    ownerStorageLoadState.value = 'loaded';
    ownerStorageListeners.forEach(listener => listener());
    fixture.detectChanges();
    expect(fixture.componentInstance.statusDotClass()).toBe('bg-green-500');
  });
  it('组件销毁时取消队列恢复监听，避免旧页面持有账号状态回调', () => {
    const count = ownerStorageListeners.size;
    fixture.destroy();
    expect(ownerStorageListeners.size).toBe(count - 1);
  });

  it('不应将后台 focus-session 自动同步显示为用户待同步', () => {
    pendingActions.set([createQueuedAction('focus-session')]);
    fixture.detectChanges();

    expect(fixture.componentInstance.pendingCount()).toBe(0);
    expect(fixture.componentInstance.detailedStatus()).toBe('数据已保存到云端');
  });

  it.each(['preference', 'routine-task', 'routine-completion'] as const)(
    '不应将后台 %s 同步显示为用户待同步（防止用户无法解释的 "1 待同步" 卡死）',
    (entityType) => {
      pendingActions.set([createQueuedAction(entityType)]);
      fixture.detectChanges();

      expect(fixture.componentInstance.pendingCount()).toBe(0);
      expect(fixture.componentInstance.detailedStatus()).toBe('数据已保存到云端');
    },
  );

  it('应继续即时显示用户可感知的待同步操作', () => {
    pendingActions.set([createQueuedAction('project')]);
    fixture.detectChanges();

    expect(fixture.componentInstance.pendingCount()).toBe(1);
    expect(fixture.componentInstance.detailedStatus()).toBe('1 个操作待同步');
  });

  it('syncState 中的 RetryQueue pendingCount 不应显示为用户可见的 "1 待同步"', () => {
    syncState.set({ ...syncState(), pendingCount: 1 });
    fixture.detectChanges();

    expect(fixture.componentInstance.pendingCount()).toBe(0);
    expect(fixture.componentInstance.isBackgroundRetrying()).toBe(true);
    // 弱网长重试期间展示积压数（后台通道），但绝不能进入用户可见的 "N 个操作待同步" 琥珀色通道
    expect(fixture.componentInstance.detailedStatus()).toBe('后台同步中（1 项待重试）...');
  });

  it('可自愈的 retry handoff 应通过 backgroundSyncNotice 通道显示为后台同步态而非红色', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    // sync-status-indicator 仅在 embedded 模式渲染；现有 spec 统一用信号替换方式设置 input()。
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    // 中文注释：partial-handoff 现在走独立的 backgroundSyncNotice 通道（非 syncError 红错路径）。
    syncState.set({
      ...syncState(),
      pendingCount: 1,
      backgroundSyncNotice: RECOVERABLE_SYNC_ERROR_MESSAGES.PARTIAL_RETRY_HANDOFF,
    });
    embeddedFixture.detectChanges();

    const indicator = embeddedFixture.nativeElement.querySelector('[data-testid="sync-status-indicator"]') as HTMLDivElement | null;
    const text = embeddedFixture.nativeElement.textContent as string;

    expect(indicator?.classList.contains('bg-red-500')).toBe(false);
    expect(indicator?.classList.contains('bg-stone-400')).toBe(true);
    expect(text).toContain('后台同步中');
    expect(text).not.toContain('同步错误');
  });

  it('backgroundSyncNotice 非空但 RetryQueue 已空时仍应保持后台同步态（兜底）', () => {
    // 中文注释：覆盖"RetryQueue 排空但 notice 未清"的兜底场景，确保状态点不会错误地变绿。
    syncState.set({
      ...syncState(),
      pendingCount: 0,
      backgroundSyncNotice: RECOVERABLE_SYNC_ERROR_MESSAGES.PARTIAL_RETRY_HANDOFF,
    });
    fixture.detectChanges();

    expect(fixture.componentInstance.isBackgroundRetrying()).toBe(true);
    expect(fixture.componentInstance.detailedStatus()).toBe('后台同步中...');
  });

  it('does not claim cloud success when the session is expired but the account is retained', () => {
    syncState.update(state => ({ ...state, sessionExpired: true }));
    fixture.detectChanges();
    expect(fixture.componentInstance.detailedStatus()).toBe('登录已过期 · 本地数据保留');
    expect(fixture.componentInstance.statusDotClass()).toBe('bg-amber-500');
  });

  it('does not tell a retained account to log in during a recoverable cloud pause', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    syncState.update(state => ({ ...state, cloudSyncPausedReason: 'no-session' }));
    embeddedFixture.detectChanges();
    expect(embeddedFixture.nativeElement.textContent).not.toContain('登录后继续');
    expect(embeddedFixture.componentInstance.detailedStatus()).toBe('云同步暂停 · 本地数据可用');
    expect(embeddedFixture.nativeElement.querySelector('[data-testid=sync-resync-project-btn]')).toBeNull();
    embeddedFixture.destroy();
  });

  it('asks a logged-in user with an old protocol to update instead of showing a generic cloud pause', async () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    syncState.update(state => ({ ...state, cloudSyncPausedReason: 'upgrade-required' }));
    embeddedFixture.detectChanges();

    const text = embeddedFixture.nativeElement.textContent as string;
    expect(text).not.toContain('登录后继续');
    expect(text).not.toContain('云同步暂停');
    expect(text).toContain('需要更新应用');
    expect(embeddedFixture.componentInstance.detailedStatus()).toBe('需要更新应用');
    expect(embeddedFixture.componentInstance.statusDotClass()).toBe('bg-amber-500');

    const cta = embeddedFixture.nativeElement.querySelector('[data-testid=sync-update-required-cta]') as HTMLButtonElement | null;
    expect(cta).not.toBeNull();
    cta!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(triggerVersionReload).toHaveBeenCalledOnce();
    embeddedFixture.destroy();
  });
  it('keeps the login copy for a logged-out user even if an upgrade reason is retained', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    currentUserId.set(null);
    syncState.update(state => ({ ...state, cloudSyncPausedReason: 'upgrade-required' }));
    embeddedFixture.detectChanges();

    const text = embeddedFixture.nativeElement.textContent as string;
    expect(text).toContain('登录后继续');
    expect(text).not.toContain('需要更新应用');
    expect(embeddedFixture.nativeElement.querySelector('[data-testid=sync-update-required-cta]')).toBeNull();
    embeddedFixture.destroy();
  });
  it('网络已恢复但云端会话不可用时应显示本地可用而非连接中断', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    currentUserId.set(null);
    syncState.set({
      ...syncState(),
      isOnline: true,
      offlineMode: true,
      pendingCount: 0,
      cloudSyncPausedReason: 'no-session',
    });
    embeddedFixture.detectChanges();

    const indicator = embeddedFixture.nativeElement.querySelector('[data-testid="sync-status-indicator"]') as HTMLDivElement | null;
    const text = embeddedFixture.nativeElement.textContent as string;

    expect(embeddedFixture.componentInstance.detailedStatus()).toBe('本地数据可用 - 登录后继续云同步');
    expect(indicator?.classList.contains('bg-amber-500')).toBe(true);
    expect(indicator?.classList.contains('bg-red-500')).toBe(false);
    expect(text).toContain('本地数据可用');
    expect(text).not.toContain('连接中断');
  });

  it('在用户可见待同步 0↔1 高频震荡时应在重置阈值后强制收口，避免 "1 待同步" 永不归零', () => {
    vi.useFakeTimers();
    try {
      // 先让 pendingCount 进入 "1" 稳定态。
      pendingActions.set([createQueuedAction('project')]);
      fixture.detectChanges();
      expect(fixture.componentInstance.pendingCount()).toBe(1);

      // 在 1500ms clear 窗口内频繁震荡 0↔1，pendingClearTimer 会被反复重置。
      // 第 1 次下行：1 -> 0，启动 clearTimer，resetCount=0。
      pendingActions.set([]);
      fixture.detectChanges();
      vi.advanceTimersByTime(200);

      // 在 clear 窗口期内来回震荡。每次完整的 0 -> 1 -> 0 周期：
      //   - 1：上行 next>current 分支，不重置 clearTimer（clearTimer 在下行分支才重置）
      //   - 0：下行 next<current，clearResetCount 自增
      // 要触发兜底，需让 clearResetCount 达到 PENDING_CLEAR_MAX_RESETS=3。
      for (let i = 0; i < 3; i++) {
        pendingActions.set([createQueuedAction('project')]);
        fixture.detectChanges();
        vi.advanceTimersByTime(100);
        pendingActions.set([]);
        fixture.detectChanges();
        vi.advanceTimersByTime(100);
      }

      // 第 3 次下行触发兜底：强制把 pendingCount 落到 next（0）。
      expect(fixture.componentInstance.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pending clear timer id 为 0 时应被 clearPendingTimers 清理', () => {
    const component = fixture.componentInstance as unknown as MutableSyncStatusComponent;
    vi.spyOn(globalThis, 'setTimeout')
      .mockImplementation(() => 0 as unknown as ReturnType<typeof setTimeout>);
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
      .mockImplementation(() => undefined);

    component.schedulePendingClearTimer(0);
    expect(component.pendingClearTimer).toBe(0);
    component.clearPendingTimers();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(0);
    expect(component.pendingClearTimer).toBeNull();
  });

  it('legacy review 导出单一完整恢复包，不生成队列专用第二文件', async () => {
    legacyReviewCount.set(2);
    fixture.componentInstance.isExpanded.set(true);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const native = fixture.nativeElement as HTMLElement;
    const safetyExport = native.querySelector(
      '[data-testid="sync-status-export-safety-package-legacy-review"]',
    ) as HTMLButtonElement | null;
    expect(safetyExport).not.toBeNull();
    expect(native.textContent).toContain('导出完整恢复包');
    expect(native.textContent).toContain('旧版离线同步项待核对');

    const project = { id: 'project-1' };
    getProjectsWithCurrentData.mockReturnValueOnce([project]);
    await component.exportSafetyPackage();
    expect(getProjectsWithCurrentData).toHaveBeenCalledOnce();
    expect(buildLocalBlob).toHaveBeenCalledWith([project], expect.objectContaining({
      autoBackupEnabled: false,
    }));
    expect(actionQueueMock.downloadEscapeExport).not.toHaveBeenCalled();
  });

  it('冻结状态不能把队列镜像误报为仅在内存中', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    queueFrozen.set(true);
    queueFreezeReason.set('storage_failure');
    pendingActions.set([createQueuedAction('project')]);
    embeddedFixture.detectChanges();
    const text = embeddedFixture.nativeElement.textContent as string;
    expect(text).toContain('持久化状态尚未确认');
    expect(text).toContain('队列持久化尚未确认');
    expect(text).toContain('这不代表数据已丢失');
    expect(text).not.toContain('storage_failure');
    expect(text).not.toContain('仅在内存中');
  });
  it('embedded sidebar exposes retained review evidence instead of claiming cloud success', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    legacyReviewCount.set(207); embeddedFixture.detectChanges();
    const text = embeddedFixture.nativeElement.textContent as string;
    expect(text).toContain('207 项待核对');
    expect(text).not.toContain('已保存到云端');
    expect(embeddedFixture.nativeElement.querySelector('[data-testid=sync-status-export-safety-package-legacy-review]')).toBeTruthy();
    embeddedFixture.destroy();
  });

  it('应显示待人工确认的 legacy retry 数据', () => {
    legacyReviewCount.set(2);
    fixture.detectChanges();

    expect(fixture.componentInstance.detailedStatus()).toBe('2 个旧版离线同步项待确认');
    expect(fixture.componentInstance.hasIssues()).toBe(true);
  });

  it('比较并归档前精确读取远端 session，归档后从保留死信视图移除', async () => {
    const item = createDeadLetter('focus-session', 'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理');
    deadLetters.set([item]);
    fixture.detectChanges();

    archiveRemoteFocusConflict.mockImplementationOnce(async () => { deadLetters.set([]); return { status: 'archived' }; });
    await fixture.componentInstance.archiveFirstRemoteFocusConflict();

    expect(readFocusSessionById).toHaveBeenCalledWith('user-1', item.action.entityId);
    expect(archiveRemoteFocusConflict).toHaveBeenCalledWith(item.action.id, expect.objectContaining({
      record: expect.objectContaining({ id: item.action.entityId, userId: 'user-1' }),
      readAt: expect.any(String),
    }));
    expect(fixture.componentInstance.preservedRemoteFocusConflictCount()).toBe(0);
  });

  it('远端 session 缺失时不调用归档并保留完整死信', async () => {
    const item = createDeadLetter('focus-session', 'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理');
    deadLetters.set([item]);
    readFocusSessionById.mockResolvedValueOnce({ ok: true, value: null });
    fixture.detectChanges();

    await fixture.componentInstance.archiveFirstRemoteFocusConflict();

    expect(archiveRemoteFocusConflict).not.toHaveBeenCalled();
    expect(deadLetters()).toEqual([item]);
  });

  it('远端较新的 Focus 快照应标记为保留冲突并导出完整队列，而非误报丢数据', async () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    deadLetters.set([createDeadLetter(
      'focus-session',
      'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理',
    )]);
    embeddedFixture.componentInstance.showDeadLetters.set(true);
    embeddedFixture.detectChanges();

    const text = embeddedFixture.nativeElement.textContent as string;
    const exportButton = embeddedFixture.nativeElement.querySelector(
      '[data-testid="sync-status-export-focus-conflict"]',
    ) as HTMLButtonElement | null;

    expect(embeddedFixture.componentInstance.preservedRemoteFocusConflictCount()).toBe(1);
    expect(embeddedFixture.componentInstance.isCriticalState()).toBe(false);
    expect(text).toContain('云端已有较新专注快照');
    expect(text).toContain('本地快照已保留');
    expect(text).not.toContain('数据可能丢失');
    expect(embeddedFixture.nativeElement.querySelector('button[title="重试"]')).toBeNull();
    expect(exportButton).not.toBeNull();

    await embeddedFixture.componentInstance.exportSafetyPackage();
    expect(buildLocalBlob).toHaveBeenCalledOnce();
    expect(actionQueueMock.downloadEscapeExport).not.toHaveBeenCalled();
    expect(deadLetters()[0].action.lastError).toContain('本地变更已保留');
  });

  it('仅保留远端 Focus 证据时不显示失败计数，并优先显示同步错误', () => {
    const retained = createDeadLetter(
      'focus-session',
      'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理',
      '-retained',
    );
    deadLetters.set([retained]);
    fixture.detectChanges();

    expect(fixture.componentInstance.actionQueueDeadLetterCounts()).toEqual({
      total: 1,
      preserved: 1,
      actionable: 0,
    });
    expect(fixture.componentInstance.detailedStatus()).toBe('保留证据待核对');
    expect(fixture.componentInstance.statusDotClass()).toBe('bg-amber-500');
    expect(fixture.componentInstance.hasIssues()).toBe(true);
    expect(fixture.componentInstance.isCriticalState()).toBe(false);

    let text = fixture.nativeElement.textContent as string;
    expect(text).toContain('1 项保留证据');
    expect(text).toContain('云端已有较新专注快照');
    expect(text).toContain('完整恢复包');
    expect(text).not.toContain('0 个失败操作');
    expect(text).not.toContain('1 个失败操作');
    expect(text).not.toContain('1 个操作失败');
    expect(text).not.toContain('立即同步');

    fixture.componentInstance.clearAllDeadLetters();
    expect(actionQueueMock.clearDeadLetterQueue).not.toHaveBeenCalled();

    syncState.set({ ...syncState(), syncError: '同步失败' });
    fixture.detectChanges();
    text = fixture.nativeElement.textContent as string;
    expect(fixture.componentInstance.detailedStatus()).toBe('同步错误');
    expect(fixture.componentInstance.statusDotClass()).toBe('bg-red-500');
    expect(text).toContain('同步失败');
    expect(text).toContain('云端已有较新专注快照');
  });

  it('紧凑模式仅保留 Focus 证据时显示琥珀色证据徽章，而不是红色失败计数', () => {
    (fixture.componentInstance as unknown as { compact: ReturnType<typeof signal<boolean>> }).compact = signal(true);
    deadLetters.set([createDeadLetter(
      'focus-session',
      'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理',
      '-compact',
    )]);
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    const badge = fixture.nativeElement.querySelector('[data-testid="sync-status-issues-badge"]') as HTMLSpanElement | null;
    expect(text).toContain('保留证据待核对');
    expect(text).not.toContain('0 失败');
    expect(text).not.toContain('1 失败');
    expect(badge).not.toBeNull();
    expect(badge!.textContent?.trim()).toBe('1');
    expect(badge!.classList.contains('bg-amber-500')).toBe(true);
    expect(badge!.classList.contains('bg-red-500')).toBe(false);
  });

  it('7 个普通失败加 1 个保留 Focus 时只计 7 个可操作失败，同时列表和清理守卫保留 total 8', async () => {
    const ordinary = Array.from({ length: 7 }, (_, index) => createDeadLetter(
      'project',
      `remote permission denied ${index}`,
      `-${index}`,
    ));
    const retained = createDeadLetter(
      'focus-session',
      'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理',
      '-retained',
    );
    deadLetters.set([...ordinary, retained]);
    fixture.componentInstance.showDeadLetters.set(true);
    fixture.detectChanges();

    expect(fixture.componentInstance.actionQueueDeadLetterCounts()).toEqual({
      total: 8,
      preserved: 1,
      actionable: 7,
    });
    expect(fixture.componentInstance.totalDeadLetterCount()).toBe(8);
    expect(fixture.componentInstance.actionableDeadLetterCount()).toBe(7);
    expect(fixture.componentInstance.detailedStatus()).toBe('7 个操作失败');
    expect(fixture.componentInstance.statusDotClass()).toBe('bg-red-500');

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('7 个失败操作');
    expect(text).toContain('云端已有较新专注快照');
    expect(text).not.toContain('8 个失败操作');
    expect(fixture.nativeElement.querySelectorAll('button[title="重试"]')).toHaveLength(7);
    expect(fixture.nativeElement.querySelectorAll('button[title="云端较新，请先导出核对"]')).toHaveLength(1);

    const clearButton = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find(button => button.textContent?.trim() === '清空全部');
    expect(clearButton).toBeTruthy();
    expect(clearButton!.disabled).toBe(true);
    fixture.componentInstance.clearAllDeadLetters();
    expect(actionQueueMock.clearDeadLetterQueue).not.toHaveBeenCalled();

    await fixture.componentInstance.retryAll();
    expect(TestBed.inject(ToastService).warning).toHaveBeenCalledWith(
      '同步仍需核对',
      expect.stringContaining('7 个失败操作，1 个待核对专注快照'),
    );
    expect(TestBed.inject(ToastService).warning).not.toHaveBeenCalledWith(
      '同步仍需核对',
      expect.stringContaining('0 个失败操作'),
    );
  });

  it.each([false, true])('完整与紧凑展开面板保留冲突解释和单一完整恢复导出 (compact=%s)', async compact => {
    (fixture.componentInstance as unknown as { compact: ReturnType<typeof signal<boolean>> }).compact = signal(compact);
    fixture.componentInstance.isExpanded.set(true);
    fixture.componentInstance.showDeadLetters.set(true);
    deadLetters.set([
      createDeadLetter('focus-session', 'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理'),
      createDeadLetter('project', 'remote permission denied'),
    ]);
    const project = { id: 'project-1' };
    getProjectsWithCurrentData.mockReturnValueOnce([project]);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('云端已有较新专注快照');
    const blocked = fixture.nativeElement.querySelector('button[title="云端较新，请先导出核对"]') as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    expect(fixture.nativeElement.querySelector('button[title="重试"]')).not.toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('仅队列材料');
    const exportButton = fixture.nativeElement.querySelector('[data-testid="sync-status-export-full-panel"]') as HTMLButtonElement;
    await fixture.componentInstance.exportSafetyPackage();
    expect(buildLocalBlob).toHaveBeenCalledOnce();
    expect(buildLocalBlob).toHaveBeenCalledWith([project], expect.objectContaining({ autoBackupEnabled: false }));
    expect(actionQueueMock.downloadEscapeExport).not.toHaveBeenCalled();
    expect(deadLetters()).toHaveLength(2);
  });

  it('普通死信仍保留严重告警、完整恢复包和显式重试入口', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    deadLetters.set([createDeadLetter('project', 'remote permission denied')]);
    embeddedFixture.componentInstance.showDeadLetters.set(true);
    embeddedFixture.detectChanges();

    const text = embeddedFixture.nativeElement.textContent as string;
    expect(embeddedFixture.componentInstance.isCriticalState()).toBe(true);
    expect(text).toContain('1 个操作失败，请先导出完整恢复包核对');
    expect(text).not.toContain('仅队列材料');
    expect(embeddedFixture.nativeElement.querySelector('button[title="重试"]')).not.toBeNull();
    expect(embeddedFixture.nativeElement.querySelector('[data-testid="sync-status-export-pending"]')).not.toBeNull();
  });

  it('队列冻结时应显示具体存储失败原因，避免本地持久化风险被静默隐藏', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    queueFrozen.set(true);
    queueFreezeReason.set('quota exceeded while saving local outbox');
    pendingActions.set([createQueuedAction('project')]);
    embeddedFixture.detectChanges();

    expect(embeddedFixture.componentInstance.queueFreezeStatusText()).toContain('队列持久化状态尚未确认');
    expect(embeddedFixture.nativeElement.textContent).toContain('队列已暂停写入');
    expect(embeddedFixture.nativeElement.textContent).not.toContain('quota exceeded while saving local outbox');
    expect(embeddedFixture.nativeElement.textContent).toContain('完整恢复包');
  });

  it.each([false, true])('retained Focus snapshots cannot be discarded in sidebar embedded=%s', embedded => {
    const view = TestBed.createComponent(SyncStatusComponent);
    (view.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(embedded);
    view.componentInstance.isExpanded.set(true);
    view.componentInstance.showDeadLetters.set(true);
    const retained = createDeadLetter('focus-session', 'FOCUS_CONSOLE_SAVE_FAILED | 远端专注会话已更新，本地变更已保留等待处理');
    const ordinary = createDeadLetter('project', 'network failed');
    deadLetters.set([retained, ordinary]);
    view.detectChanges();
    const dismissButtons = [...view.nativeElement.querySelectorAll('button[title="放弃"],button[title="待核对的本地快照不能放弃"]')] as HTMLButtonElement[];
    expect(dismissButtons).toHaveLength(2);
    expect(dismissButtons[0].disabled).toBe(true);
    expect(dismissButtons[1].disabled).toBe(false);
    view.componentInstance.retryDeadLetter(retained.action.id);
    view.componentInstance.dismissDeadLetter(retained.action.id);
    view.componentInstance.clearAllDeadLetters();
    expect(actionQueueMock.retryDeadLetter).not.toHaveBeenCalled();
    expect(actionQueueMock.dismissDeadLetter).not.toHaveBeenCalled();
    expect(actionQueueMock.clearDeadLetterQueue).not.toHaveBeenCalled();
    view.componentInstance.retryDeadLetter(ordinary.action.id);
    view.componentInstance.dismissDeadLetter(ordinary.action.id);
    expect(actionQueueMock.retryDeadLetter).toHaveBeenCalledWith(ordinary.action.id, ordinary);
    expect(actionQueueMock.dismissDeadLetter).toHaveBeenCalledWith(ordinary.action.id, ordinary);
    view.destroy();
  });

  it('frozen retry first verifies storage and does not start remote replay while still frozen', async () => {
    queueFrozen.set(true);
    await fixture.componentInstance.retryAll();
    expect(actionQueueMock.retryFrozenStorage).toHaveBeenCalledOnce();
    expect(actionQueueMock.processQueue).not.toHaveBeenCalled();
    expect(TestBed.inject(RetryQueueService).processQueue).not.toHaveBeenCalled();
    expect(TestBed.inject(ToastService).warning).toHaveBeenCalledWith('存储待恢复', expect.any(String));
  });

  it('retryAll 应先重放 RetryQueue，再处理 ActionQueue', async () => {
    const retryQueue = TestBed.inject(RetryQueueService) as unknown as {
      processQueue: ReturnType<typeof vi.fn>;
    };

    await fixture.componentInstance.retryAll();

    expect(actionQueueMock.processQueue).toHaveBeenCalledOnce();
    expect(retryQueue.processQueue).toHaveBeenCalledWith(undefined, true);
    expect(retryQueue.processQueue.mock.invocationCallOrder[0]).toBeLessThan(
      actionQueueMock.processQueue.mock.invocationCallOrder[0],
    );
    expect(probeCloudReachability).toHaveBeenCalledOnce();
  });

  it('手动重试先刷新云端可达性；不可达时不消耗任何队列操作', async () => {
    probeCloudReachability.mockResolvedValueOnce(false);

    await fixture.componentInstance.retryAll();

    expect(probeCloudReachability).toHaveBeenCalledOnce();
    expect(actionQueueMock.processQueue).not.toHaveBeenCalled();
    expect(TestBed.inject(RetryQueueService).processQueue).not.toHaveBeenCalled();
    expect(TestBed.inject(ToastService).warning).toHaveBeenCalledWith('网络尚未恢复', expect.any(String));
  });

  it('legacy review opens the queue review center instead of retrying unrelated items', () => {
    legacyReviewCount.set(2);fixture.detectChanges();
    const opened=vi.fn();fixture.componentInstance.openQueueCenterEvent.subscribe(opened);
    const button=fixture.nativeElement.querySelector('[data-testid=sync-status-review-legacy]');
    expect(button).toBeTruthy();button.click();expect(opened).toHaveBeenCalledOnce();
    expect(TestBed.inject(RetryQueueService).processQueue).not.toHaveBeenCalled();
  });

  it('full status panel exposes a working conflict resolution action', () => {
    conflictCount.set(1); fixture.detectChanges();
    const opened=vi.fn();fixture.componentInstance.openConflictCenterEvent.subscribe(opened);
    const button=fixture.nativeElement.querySelector('[data-testid=sync-status-full-conflicts]');
    expect(button).toBeTruthy();button.click();expect(opened).toHaveBeenCalledOnce();
  });

  it('compact conflict controls never nest an interactive button inside the expand button', () => {
    (fixture.componentInstance as unknown as { compact: ReturnType<typeof signal<boolean>> }).compact = signal(true);
    conflictCount.set(1);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('button button')).toBeNull();
    const expand = fixture.nativeElement.querySelector('[data-testid=sync-status-expand]');
    expect(expand).toBeTruthy();
    expand.click(); fixture.detectChanges();
    expect(fixture.componentInstance.isExpanded()).toBe(true);
  });

  it('manual sync keeps unresolved conflicts actionable after both queues finish', async () => {
    conflictCount.set(1);
    await fixture.componentInstance.retryAll();
    expect(TestBed.inject(ToastService).warning).toHaveBeenCalledWith(
      '同步仍需处理', expect.stringContaining('1 个冲突'),
    );
  });

  it('resync reports newly detected conflicts as unresolved rather than completed', async () => {
    vi.mocked(TestBed.inject(SyncCoordinatorService).resyncActiveProject).mockResolvedValue({
      success: true, conflictDetected: true, message: '请确认版本',
    });
    await fixture.componentInstance.resyncProject();
    expect(TestBed.inject(ToastService).warning).toHaveBeenCalledWith(
      '发现待处理冲突', '请确认版本', { duration: 5000 },
    );
    expect(TestBed.inject(ToastService).success).not.toHaveBeenCalled();
  });

  it('embedded mobile actions wrap as whole buttons below the status', () => {
    (fixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    conflictCount.set(1);
    pendingActions.set([createQueuedAction('task')]);
    fixture.detectChanges();
    const actions = fixture.nativeElement.querySelector('[data-testid=sync-status-actions]');
    expect(actions).toBeTruthy();
    expect(actions.classList.contains('flex-wrap')).toBe(true);
    for (const button of actions.querySelectorAll('button')) {
      expect(button.classList.contains('shrink-0')).toBe(true);
      expect(button.classList.contains('whitespace-nowrap')).toBe(true);
    }
  });

  it('embedded conflict status keeps readable text and one primary action', () => {
    (fixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    conflictCount.set(1);
    fixture.detectChanges();

    const native = fixture.nativeElement as HTMLElement;
    const primary = native.querySelectorAll('[data-testid="resolve-conflicts-btn"]');
    const nestedMarker = native.querySelector('span[data-testid="open-conflict-center-btn"]');
    const classNames = Array.from(native.querySelectorAll('*'))
      .map(element => element.getAttribute('class') ?? '')
      .join(' ');

    expect(primary).toHaveLength(1);
    expect(nestedMarker).not.toBeNull();
    expect(native.querySelectorAll('button[data-testid="open-conflict-center-btn"]')).toHaveLength(0);
    expect(classNames).not.toMatch(/text-\[(9|10|11)px\]|text-xs/);
  });
  it('manual sync reports retained failures and unknown-owner existence without deleting records', async () => {
    const review = TestBed.inject(RetryQueueService) as unknown as { hasUnknownOwnerLegacyReview: () => boolean };
    review.hasUnknownOwnerLegacyReview = () => true;
    const toast = TestBed.inject(ToastService);
    await fixture.componentInstance.retryAll();
    expect(toast.warning).toHaveBeenCalledWith('同步仍需核对', expect.stringContaining('未归属材料'));
    expect(actionQueueMock.clearDeadLetterQueue).not.toHaveBeenCalled();
    expect(actionQueueMock.dismissDeadLetter).not.toHaveBeenCalled();
  });

  it('嵌入模式在成功同步时应显示绿色状态点', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    syncState.set({
      ...syncState(),
      lastSyncTime: '2026-05-14T04:01:43.767Z',
    });
    embeddedFixture.detectChanges();

    const indicator = embeddedFixture.nativeElement.querySelector('[data-testid="sync-status-indicator"]') as HTMLDivElement | null;

    expect(indicator).not.toBeNull();
    expect(indicator?.classList.contains('bg-green-500')).toBe(true);
    expect(indicator?.getAttribute('data-testid-success')).toBe('sync-success-indicator');
    expect(embeddedFixture.nativeElement.textContent).toContain('已保存到云端');
  });

  it('嵌入模式在存在同步错误时应显示红色状态点和错误文案', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    syncState.set({
      ...syncState(),
      syncError: '同步失败',
      lastSyncTime: '2026-05-14T04:01:43.767Z',
    });
    embeddedFixture.detectChanges();

    const indicator = embeddedFixture.nativeElement.querySelector('[data-testid="sync-status-indicator"]') as HTMLDivElement | null;

    expect(indicator).not.toBeNull();
    expect(indicator?.classList.contains('bg-red-500')).toBe(true);
    expect(indicator?.classList.contains('bg-green-500')).toBe(false);
    expect(indicator?.getAttribute('data-testid-success')).toBeNull();
    expect(embeddedFixture.nativeElement.textContent).toContain('同步错误');
    expect(embeddedFixture.nativeElement.textContent).not.toContain('已保存到云端');
  });

  it('紧凑模式在存在同步错误时不应继续显示已保存文案', () => {
    const compactFixture = TestBed.createComponent(SyncStatusComponent);
    (compactFixture.componentInstance as unknown as { compact: ReturnType<typeof signal<boolean>> }).compact = signal(true);
    syncState.set({
      ...syncState(),
      syncError: '同步失败',
    });
    compactFixture.detectChanges();

    const text = compactFixture.nativeElement.textContent as string;

    expect(text).toContain('同步错误');
    expect(text).not.toContain('已保存');
  });

  it('紧凑模式在待同步和同步错误并存时应优先显示错误文案', () => {
    const compactFixture = TestBed.createComponent(SyncStatusComponent);
    (compactFixture.componentInstance as unknown as { compact: ReturnType<typeof signal<boolean>> }).compact = signal(true);
    pendingActions.set([createQueuedAction('project')]);
    syncState.set({
      ...syncState(),
      syncError: '同步失败',
    });
    compactFixture.detectChanges();

    const text = compactFixture.nativeElement.textContent as string;

    expect(text).toContain('同步错误');
    expect(text).not.toContain('待同步');
  });

  it('嵌入模式在仅有冲突时应显示红色状态点和冲突文案', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    conflictCount.set(1);
    embeddedFixture.detectChanges();

    const indicator = embeddedFixture.nativeElement.querySelector('[data-testid="sync-status-indicator"]') as HTMLDivElement | null;

    expect(indicator).not.toBeNull();
    expect(indicator?.classList.contains('bg-red-500')).toBe(true);
    expect(indicator?.getAttribute('data-testid-success')).toBeNull();
    expect(embeddedFixture.nativeElement.textContent).toContain('1 个冲突待处理');
    expect(embeddedFixture.nativeElement.textContent).not.toContain('已保存到云端');
  });

  it('嵌入模式点击"X 个冲突待处理"按钮应触发 openConflictCenter 事件', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    conflictCount.set(2);
    const emitSpy = vi.fn();
    embeddedFixture.componentInstance.openConflictCenterEvent.subscribe(emitSpy);
    embeddedFixture.detectChanges();

    const btn = embeddedFixture.nativeElement.querySelector('[data-testid="open-conflict-center-btn"]') as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    btn?.click();

    expect(emitSpy).toHaveBeenCalledTimes(1);
  });

  it('嵌入模式有冲突时应渲染"处理冲突"快捷按钮，并触发 openConflictCenter', () => {
    const embeddedFixture = TestBed.createComponent(SyncStatusComponent);
    (embeddedFixture.componentInstance as unknown as { embedded: ReturnType<typeof signal<boolean>> }).embedded = signal(true);
    conflictCount.set(1);
    const emitSpy = vi.fn();
    embeddedFixture.componentInstance.openConflictCenterEvent.subscribe(emitSpy);
    embeddedFixture.detectChanges();

    const btn = embeddedFixture.nativeElement.querySelector('[data-testid="resolve-conflicts-btn"]') as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    btn?.click();

    expect(emitSpy).toHaveBeenCalledTimes(1);
  });
  it('retains the observed row witness when a retry is refused and never reports success', async () => {
    const item = createDeadLetter('project', 'network failed');
    deadLetters.set([item]);
    actionQueueMock.retryDeadLetter.mockResolvedValueOnce(false);
    await fixture.componentInstance.retryDeadLetter(item.action.id, item);
    expect(actionQueueMock.retryDeadLetter).toHaveBeenCalledWith(item.action.id, item);
    expect(TestBed.inject(ToastService).warning).toHaveBeenCalledWith('未能重试', '失败记录已保留');
    expect(TestBed.inject(ToastService).success).not.toHaveBeenCalled();
    expect(deadLetters()).toEqual([item]);
  });


  describe('raw evidence fallback', () => {
    const rawEvidence = {
      schemaVersion: '1.0.0' as const,
      exportKind: 'raw-evidence' as const,
      restorable: false as const,
      ownerUserId: 'user-1',
      exportedAt: '2026-12-08T00:00:00.000Z',
      reason: 'Connection conn-1 in project project-1 has invalid identityVersion: bad',
      raw: { projects: [], tasks: [], connections: [], syncCursors: [], meta: null },
      localState: {
        offlineSnapshot: { localStorage: null, indexedDb: null, pendingWrites: [] },
        projectCursors: [],
        storeMeta: null,
        coverage: {
          localStorageSnapshot: false,
          indexedDbSnapshot: false,
          cursorStoreRead: false,
          storeMeta: false,
          pendingWrites: true,
          cursors: { expectedProjectIds: [], foundProjectIds: [], missingProjectIds: [] },
        },
      },
    };

    it('downloads non-restorable raw evidence only for the typed identity error', async () => {
      const createObjectURL = vi.fn(() => 'blob:raw');
      vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      const project = { id: 'project-1' };
      getProjectsWithCurrentData.mockReturnValue([project]);
      buildLocalBlob.mockRejectedValueOnce(new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad'));
      readRawExportEvidence.mockResolvedValueOnce(rawEvidence);

      await fixture.componentInstance.exportSafetyPackage();

      expect(readRawExportEvidence).toHaveBeenCalledWith(expect.any(Function), { ownerUserId: 'user-1', authFence: 'fence-1' });
      expect(readRawExportEvidence.mock.calls[0][0]()).toEqual([project]);
      expect(click).toHaveBeenCalledOnce();
      expect(createObjectURL).toHaveBeenCalledOnce();
      click.mockRestore();
      vi.unstubAllGlobals();
    });

    it('does not fall back for non-identity failures', async () => {
      const project = { id: 'project-1' };
      getProjectsWithCurrentData.mockReturnValue([project]);
      buildLocalBlob.mockRejectedValueOnce(new Error('sync cursor record is invalid'));

      await fixture.componentInstance.exportSafetyPackage();

      expect(readRawExportEvidence).not.toHaveBeenCalled();
    });

    it('preserves a BigInt identityVersion as an explicit raw-evidence anomaly', async () => {
      const downloaded: { blob: Blob | null } = { blob: null };
      vi.stubGlobal('URL', {
        createObjectURL: vi.fn((blob: Blob) => { downloaded.blob = blob; return 'blob:raw'; }),
        revokeObjectURL: vi.fn(),
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      getProjectsWithCurrentData.mockReturnValue([{ id: 'project-1' }]);
      buildLocalBlob.mockRejectedValueOnce(new ExportConnectionIdentityVersionError('project-1', 'conn-1', 7n));
      readRawExportEvidence.mockResolvedValueOnce({
        source: {
          projects: [{ id: 'project-1', connections: [{ id: 'conn-1', identityVersion: 7n }] }],
          tasks: [],
          connections: [],
          syncCursors: [],
          meta: null,
        },
        localState: rawEvidence.localState,
      });

      await fixture.componentInstance.exportSafetyPackage();

      expect(click).toHaveBeenCalledOnce();
      expect(downloaded.blob).not.toBeNull();
      const parsed = JSON.parse(await (downloaded.blob as Blob).text());
      expect(parsed.raw.projects[0].connections[0].identityVersion).toBeNull();
      expect(parsed.encoding.anomalies).toContainEqual({
        path: ['raw', 'projects', 0, 'connections', 0, 'identityVersion'],
        type: 'bigint',
        value: '7',
        rawPlaceholder: null,
      });
    });

    it('does not download or claim success when raw evidence reading fails', async () => {
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      const project = { id: 'project-1' };
      getProjectsWithCurrentData.mockReturnValue([project]);
      buildLocalBlob.mockRejectedValueOnce(new ExportConnectionIdentityVersionError('project-1', 'conn-1', 'bad'));
      readRawExportEvidence.mockRejectedValueOnce(new Error('IndexedDB read failed'));

      await fixture.componentInstance.exportSafetyPackage();

      expect(click).not.toHaveBeenCalled();
      click.mockRestore();
    });
  });
});
