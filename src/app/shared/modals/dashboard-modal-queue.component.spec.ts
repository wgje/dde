import { computed, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DashboardModalComponent } from './dashboard-modal.component';
import { ActionQueueService } from '../../../services/action-queue.service';
import { FocusConflictRecoveryService } from '../../../services/focus-conflict-recovery.service';
import type { DeadLetterItem } from '../../../services/action-queue.types';
import { SyncStateService } from '../../core/services/sync/sync-state.service';
import { RetryQueueService } from '../../core/services/sync/retry-queue.service';
import { AuthService } from '../../../services/auth.service';
import { ConflictStorageService } from '../../../services/conflict-storage.service';
import { ProjectOperationService } from '../../../services/project-operation.service';
import { ToastService } from '../../../services/toast.service';
import { SyncCoordinatorService } from '../../../services/sync-coordinator.service';
import { ConflictAutoResolverService } from '../../../services/conflict-auto-resolver.service';
import { ProjectStore } from '../../core/state/stores';
import { ProjectStateService } from '../../../services/project-state.service';
import { DisasterBackupService } from '../../../services/disaster-backup.service';
import { HistoricalTaskPositionRecoveryService } from '../../../services/historical-task-position-recovery.service';
import { UserSessionService } from '../../../services/user-session.service';
import type {
  LegacyRetryReviewArchiveRecord,
  LegacyRetryReviewEntry,
  LegacyRetryReviewExportSnapshot,
  LegacyRetryReviewExportToken,
  RetryQueueItem,
} from '../../core/services/sync/retry-queue.types';

const retainedMessage = '远端专注会话已更新，本地变更已保留等待处理';
function failedItem(id: string, retained = false): DeadLetterItem {
  return {
    action: {
      id, operationId: `operation-${id}`, type: 'update',
      entityType: retained ? 'focus-session' : 'preference', entityId: `entity-${id}`,
      payload: { preferences: {}, userId: 'owner-1' }, timestamp: Date.now(), retryCount: 3,
      lastError: retained ? retainedMessage : '网络错误', syncState: 'dead_letter',
    },
    failedAt: new Date(Date.now() - 120000).toISOString(), reason: retained ? retainedMessage : '失败原因可见',
  };
}

function taskReplayFailedItem(id: string): DeadLetterItem {
  const taskId = `task-${id}`;
  const now = new Date().toISOString();
  return {
    action: {
      id, operationId: `operation-${id}`, type: 'update', entityType: 'task', entityId: taskId,
      payload: {
        task: { id: taskId, title: '回放冲突任务', content: '原正文', stage: null, parentId: null,
          order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: now },
        projectId: 'project-1', sourceUserId: 'owner-1',
      } as unknown as DeadLetterItem['action']['payload'],
      timestamp: Date.now(), retryCount: 1, syncState: 'dead_letter',
      lastError: 'SYNC_TASK_REPLAY_IDENTITY_CONFLICT | 任务回放身份冲突，已保留原操作并隔离',
    },
    failedAt: now, reason: 'operation_id_payload_mismatch',
  };
}

function reviewEntry(operationId: string, title: string): LegacyRetryReviewEntry {
  const now = new Date().toISOString();
  return {
    ownerUserId: 'owner-1',
    reason: '旧版队列项缺少写入意图',
    quarantinedAt: now,
    item: {
      id: `item-${operationId}`,
      type: 'task',
      operation: 'upsert',
      data: { id: `task-${operationId}`, title, content: '本地内容', stage: null, parentId: null,
        order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: now } as never,
      projectId: 'project-1', retryCount: 1, createdAt: Date.now(),
      sourceUserId: 'owner-1', operationId,
    },
    evidenceDigest: `sha256:${operationId.replace(/[^a-f0-9]/gi, '').padEnd(64, '0').slice(0, 64)}`,
  };
}

function retryItem(id: string): RetryQueueItem {
  const now = new Date().toISOString();
  return {
    id, type: 'task', operation: 'upsert',
    data: { id: `task-${id}`, title: '重试任务', content: '本地内容', stage: null, parentId: null,
      order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: now } as never,
    projectId: 'project-1', retryCount: 1, createdAt: Date.now(),
    sourceUserId: 'owner-1', operationId: `operation-${id}`,
    lastFailure: { errorType: 'unknown', message: '远端结果未知', recordedAt: Date.now(), remoteOutcome: 'unknown' },
  };
}

async function settleExport(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

describe('DashboardModalComponent real queue template', () => {
  let fixture: ComponentFixture<DashboardModalComponent>;
  const recoverRemoteFocusConflict = vi.fn();
  const inspectRemoteFocusConflict = vi.fn();
  const currentOwner = signal('owner-1');
  const deadLetters = signal<DeadLetterItem[]>([]);
  let actionQueueOwnerLoadState: 'loading' | 'loaded' | 'unknown' = 'loaded';
  const actionQueueOwnerStorageListeners = new Set<() => void>();
  const notifyActionQueueOwnerStorageListeners = (): void => {
    actionQueueOwnerStorageListeners.forEach(listener => listener());
  };
  const queue = {
    queueSize: signal(0), deadLetterSize: computed(() => deadLetters().length),
    deadLetterQueue: deadLetters, isProcessing: signal(false), pendingActions: signal([]),
    processQueue: vi.fn().mockResolvedValue(undefined), retryDeadLetter: vi.fn(),
    dismissDeadLetter: vi.fn(), clearDeadLetterQueue: vi.fn(), downloadEscapeExport: vi.fn(),
    queueFrozen: signal(false), queueFreezeReason: signal<string | null>(null),
    retryFrozenStorage: vi.fn<() => Promise<boolean>>(),
    getCurrentOwnerStorageLoadState: (): 'loading' | 'loaded' | 'unknown' => actionQueueOwnerLoadState,
    subscribeToOwnerStorageLoadStateChanges: (listener: () => void) => {
      actionQueueOwnerStorageListeners.add(listener);
      return () => { actionQueueOwnerStorageListeners.delete(listener); };
    },
    reloadFromStorageForCurrentOwner: vi.fn(async () => {
      actionQueueOwnerLoadState = 'loaded';
      notifyActionQueueOwnerStorageListeners();
    }),
  };
  const toast = { success: vi.fn(), warning: vi.fn(), error: vi.fn() };
  const projectStateMock = { getProjectsWithCurrentData: vi.fn(() => []) };
  const disasterBackupMock = { buildLocalBlob: vi.fn().mockResolvedValue({ blob: new Blob(['{}']), deferredCloudUserState: false }) };
  let reviewEntries: LegacyRetryReviewEntry[] = [];
  let reviewArchive: LegacyRetryReviewArchiveRecord[] = [];
  let reviewExport: LegacyRetryReviewExportToken | null = null;
  let retryItems: RetryQueueItem[] = [];
  let retryQueueOwnerReady = true;
  let retryQueueProcessing = false;
  const retryQueueOwnerListeners = new Set<() => void>();
  const retry = {
    processQueue: vi.fn().mockResolvedValue(undefined),
    isProcessing: vi.fn(() => retryQueueProcessing),
    getItems: vi.fn(() => structuredClone(retryItems)),
    getOwnerItemsSnapshot: vi.fn(() => retryQueueOwnerReady
      ? { status: 'ready' as const, items: structuredClone(retryItems) }
      : { status: 'unknown' as const }),
    subscribeToPendingWriteStateChanges: (listener: () => void) => {
      retryQueueOwnerListeners.add(listener);
      return () => { retryQueueOwnerListeners.delete(listener); };
    },
    reloadFromStorageForCurrentOwner: vi.fn(async () => {
      retryQueueOwnerReady = true;
      retryQueueOwnerListeners.forEach(listener => listener());
    }),
    getLegacyReviewEntries: vi.fn(async () => structuredClone(reviewEntries)),
    getLegacyReviewExportState: vi.fn(() => reviewExport ? structuredClone(reviewExport) : null),
    captureLegacyReviewExportSnapshot: vi.fn((): LegacyRetryReviewExportSnapshot | null =>
      reviewEntries.length ? { ownerUserId: 'owner-1', capturedAt: new Date().toISOString(),
        records: reviewEntries.map(({ evidenceDigest: _digest, ...record }) => structuredClone(record)) } : null),
    markLegacyReviewExported: vi.fn(async (input: { snapshot: LegacyRetryReviewExportSnapshot; packageJson: string }) => {
      const parsed = JSON.parse(input.packageJson) as { localState?: { legacyRetryReview?: Array<{ item?: { operationId?: string } }> } };
      const ids = new Set((parsed.localState?.legacyRetryReview ?? []).map(record => record.item?.operationId));
      const included = reviewEntries.filter(entry => ids.has(entry.item.operationId));
      if (!included.length) return null;
      reviewExport = { token: 'export-token', ownerUserId: 'owner-1', exportedAt: new Date().toISOString(),
        itemCount: included.length, digests: included.map(entry => entry.evidenceDigest) };
      return structuredClone(reviewExport);
    }),
    archiveLegacyReviewItem: vi.fn(async (operationId: string, evidenceDigest: string) => {
      const entry = reviewEntries.find(item => item.item.operationId === operationId);
      if (!entry || !reviewExport?.digests.includes(evidenceDigest)) {
        return { archived: false, reason: 'not-exported' as const, operationId };
      }
      const archivedAt = new Date().toISOString();
      reviewEntries = reviewEntries.filter(item => item !== entry);
      reviewArchive = [...reviewArchive, { archivedAt, exportToken: reviewExport.token,
        exportedAt: reviewExport.exportedAt, evidenceDigest, operationId: entry.item.operationId,
        id: entry.item.id, reason: entry.reason, quarantinedAt: entry.quarantinedAt, record: entry }];
      return { archived: true as const, reason: 'archived' as const, operationId, archivedAt };
    }),
    getLegacyReviewArchive: vi.fn(() => structuredClone(reviewArchive)),
  };
  const buttons = () => Array.from(fixture.nativeElement.querySelectorAll('button')) as HTMLButtonElement[];
  const button = (text: string) => {
    const result = buttons().find(item => item.textContent?.trim() === text);
    expect(result, `button ${text} exists`).toBeDefined();
    return result!;
  };
  const render = () => {
    fixture = TestBed.createComponent(DashboardModalComponent);

    fixture.detectChanges();
    buttons().find(item => item.textContent?.trim().startsWith('队列'))!.click();
    fixture.detectChanges();
  };

  beforeEach(async () => {
    currentOwner.set('owner-1');
    recoverRemoteFocusConflict.mockReset();
    inspectRemoteFocusConflict.mockReset().mockImplementation(async (item: DeadLetterItem) => ({
      status: 'ready', item, ownerUserId: currentOwner(), authFence: 'test-fence',
      remote: { snapshot: { savedAt: '2026-01-01T00:00:04Z', focusMode: false, entries: [] } },
    }));
    vi.clearAllMocks();
    queue.queueFrozen.set(false);
    queue.queueFreezeReason.set(null);
    queue.retryFrozenStorage.mockReset();
    actionQueueOwnerLoadState = 'loaded';
    actionQueueOwnerStorageListeners.clear();
    queue.isProcessing.set(false);
    deadLetters.set([failedItem('normal-1')]);
    reviewEntries = [];
    reviewArchive = [];
    reviewExport = null;
    retryItems = [];
    retryQueueOwnerReady = true;
    retryQueueProcessing = false;
    retryQueueOwnerListeners.clear();
    await TestBed.configureTestingModule({
      imports: [DashboardModalComponent], providers: [
        { provide: ActionQueueService, useValue: queue },
        { provide: SyncStateService, useValue: { syncState: signal({ isOnline: true, isSyncing: false, syncError: null, backgroundSyncNotice: null, cloudSyncPausedReason: null, offlineMode: false, pendingCount: 0 }) } },
        { provide: RetryQueueService, useValue: retry },
        { provide: FocusConflictRecoveryService, useValue: { inspectRemoteFocusConflict, recoverRemoteFocusConflict } },
        { provide: AuthService, useValue: { currentUserId: currentOwner,
          captureAuthIdentityFence: () => 'test-fence', isSessionContextCurrent: () => true } },
        { provide: ConflictStorageService, useValue: { conflictCount: signal(0), hasUnresolvedConflicts: signal(false), getAllConflicts: vi.fn().mockResolvedValue([]) } },
        { provide: ProjectOperationService, useValue: {} },
        { provide: ToastService, useValue: toast },
        { provide: SyncCoordinatorService, useValue: {} },
        { provide: ConflictAutoResolverService, useValue: {} },
        { provide: ProjectStore, useValue: {} },
        { provide: ProjectStateService, useValue: projectStateMock },
        { provide: DisasterBackupService, useValue: disasterBackupMock },
        { provide: HistoricalTaskPositionRecoveryService, useValue: { list: vi.fn().mockResolvedValue([]) } },
        { provide: UserSessionService, useValue: { getCurrentSessionGeneration: () => 1 } },
      ],
    }).compileComponents();
  });

  it('renders actual failedAt with customer-safe failure copy', () => {
    render();
    expect(fixture.nativeElement.textContent).not.toContain('失败原因可见');
    expect(fixture.nativeElement.textContent).toContain('2 分钟前');
    expect(fixture.nativeElement.textContent).not.toContain('NaN');
  });

  it('does not render raw sync errors or recovery implementation terminology', () => {
    render();
    const component = fixture.componentInstance;
    const state = TestBed.inject(SyncStateService).syncState as unknown as { update(updater: (value: object) => object): void };
    state.update((value: object) => ({ ...value, syncError: 'SYNC_TASK_WRITE_FAILED task:delete operation-secret' }));
    component.activeTab.set('status');
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toMatch(/SYNC_TASK_WRITE_FAILED|operation-secret|task:delete/);
    const recovery = component as unknown as { describeConflictRecoveryFailure(status: string): string };
    for (const status of ['supersession-unsupported', 'retry-queue-unavailable', 'replacement-missing', 'unknown']) {
      expect(recovery.describeConflictRecoveryFailure(status)).not.toMatch(/operationId|RetryQueue|payload|operation|技术详情|诊断详情/);
    }
    expect(deadLetters()[0].reason).toBe('失败原因可见');
  });

  it('normal retry and ignore pass action.id, preserving existing actions', () => {
    render(); button('重试').click(); button('忽略').click();
    expect(queue.retryDeadLetter).toHaveBeenCalledWith('normal-1', deadLetters().find(item => item.action.id === 'normal-1'));
    expect(queue.dismissDeadLetter).toHaveBeenCalledWith('normal-1', deadLetters().find(item => item.action.id === 'normal-1'));
  });

  it('normal failures allow explicit clear-all without claiming unconfirmed durable success', () => {
    render(); button('全部清空').click();
    expect(queue.clearDeadLetterQueue).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('counts all rendered failures and conflicts in a mixed section in the dead-letter heading while retaining conflict evidence', () => {
    const ordinary = Array.from({ length: 7 }, (_, index) => failedItem(`ordinary-${index}`));
    deadLetters.set([failedItem('focus-1', true), taskReplayFailedItem('task-replay-1'), ...ordinary]);
    render();
    const section = fixture.nativeElement.querySelector('[data-testid="dead-letter-section"]') as HTMLElement;
    expect(section.querySelector('h3')?.textContent?.trim()).toBe('待处理操作 (9)');
    expect(deadLetters()).toHaveLength(9);
  });

  it.each(['', 'invalid-date'])('invalid date %j is explicit unknown, never NaN or fabricated now', value => {
    const item = failedItem('invalid-time'); item.failedAt = value; deadLetters.set([item]); render();
    expect(fixture.nativeElement.textContent).toContain('时间未知');
    expect(fixture.nativeElement.textContent).not.toContain('NaN');
  });

  it('links a retained Focus review from status, conflicts and the queue tab without a clean claim', async () => {
    deadLetters.set([failedItem('focus-1', true)]);
    render();
    const component = fixture.componentInstance;
    expect(component.detailedStatus()).toBe('1 项待核对');
    component.setActiveTab('status'); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid=queue-review-badge]')?.textContent.trim()).toBe('1');
    const open = fixture.nativeElement.querySelector('[data-testid=status-open-review]') as HTMLButtonElement;
    open.click(); fixture.detectChanges();
    expect(component.activeTab()).toBe('queue');
    component.setActiveTab('conflicts'); await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toMatch(/当前没有活动冲突|内容一致|已保存到云端/);
    const review = fixture.nativeElement.querySelector('[data-testid=conflict-empty-preserved-link]') as HTMLButtonElement;
    review.click(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid=focus-conflict-recovery]')).toBeTruthy();
    expect(recoverRemoteFocusConflict).not.toHaveBeenCalled();
  });

  it.each(['remote-applied', 'remote-deferred', 'local-queued', 'switched'])('shows only verified recovery effects: %s', async projection => {
    const selected = failedItem('focus-1', true);
    const other = { ...selected, failedAt: '2026-01-01T00:00:01Z' };
    deadLetters.set([selected, other]); render();
    const local = projection === 'local-queued';
    recoverRemoteFocusConflict.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (projection === 'switched') currentOwner.set('owner-2');
      deadLetters.set([other]);
      return { status: 'resolved', decision: local ? 'apply-local-as-new-operation' : 'keep-remote-preserve-local',
        projection: projection === 'switched' ? 'remote-applied' : projection };
    });
    const inspect = fixture.nativeElement.querySelectorAll('[data-testid=focus-inspect]');
    expect(inspect.length).toBe(2);
    expect(fixture.nativeElement.querySelector('[data-testid=focus-apply-local]')).toBeNull();
    inspect[0].click(); await settleExport(); fixture.detectChanges();
    expect(recoverRemoteFocusConflict).not.toHaveBeenCalled();
    const choices = fixture.nativeElement.querySelectorAll(local ? '[data-testid=focus-apply-local]' : '[data-testid=focus-keep-remote]');
    expect(choices.length).toBe(1);
    choices[0].click(); choices[0].click(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('[data-testid=focus-conflict-recovery] [aria-busy=true]')).toHaveLength(1);
    await fixture.whenStable(); await settleExport(); fixture.detectChanges();
    expect(recoverRemoteFocusConflict).toHaveBeenCalledExactlyOnceWith(selected.action.id, selected, local ? 'apply-local' : 'keep-remote', expect.objectContaining({ item: selected }));
    expect(deadLetters()).toEqual([other]);
    const message = fixture.componentInstance.conflictRecoveryMessage();
    if (projection === 'switched') expect(message).toBeNull();
    else if (projection === 'remote-deferred') {
      expect(message?.kind).toBe('warning');
      expect(message?.text).toContain('本机尚未刷新');
      expect(message?.text).not.toMatch(/已采用|同步完成/);
    } else expect(message?.text).toContain(local ? '排队等待同步' : '已采用云端专注版本');
  });

  it('retained Focus exposes explicit recovery choices instead of destructive generic controls', () => {
    deadLetters.set([failedItem('focus-1', true)]); render();
    expect(fixture.nativeElement.textContent).toContain('更新 专注会话');
    expect(fixture.nativeElement.textContent).toContain('对比云端版本');
    expect(fixture.nativeElement.querySelector('[data-testid="dead-letter-diagnostics"]')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain(retainedMessage);
    expect(fixture.nativeElement.querySelector('[data-testid=focus-inspect]')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-testid=focus-apply-local]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="dead-letter-retry"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="dead-letter-dismiss"]')).toBeNull();
    expect(buttons().some(item => item.textContent?.trim() === '全部清空')).toBe(false);
    expect(queue.retryDeadLetter).not.toHaveBeenCalled();
    expect(queue.dismissDeadLetter).not.toHaveBeenCalled();
    expect(queue.clearDeadLetterQueue).not.toHaveBeenCalled();
  });

  it('routes Focus payload mismatch to explicit recovery and hides technical detail by default', () => {
    const item = failedItem('focus-mismatch', true);
    deadLetters.set([{ ...item, reason: 'operation_id_payload_mismatch',
      action: { ...item.action, lastError: 'operation_id_payload_mismatch' } }]);
    render();
    expect(fixture.nativeElement.textContent).toContain('对比云端版本');
    expect(fixture.nativeElement.querySelector('[data-testid="focus-inspect"]')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-testid="dead-letter-dismiss"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="dead-letter-section"] h3')?.textContent).toContain('冲突待核对 (1)');
    expect(buttons().some(item => item.textContent?.trim() === '全部清空')).toBe(false);
  });

  it('keeps the archive-aware queue evidence export reachable when full recovery is blocked', () => {
    deadLetters.set([failedItem('focus-1', true)]);
    queue.queueFrozen.set(true); render();
    const original = deadLetters();
    button('导出队列证据').click();
    expect(queue.downloadEscapeExport).toHaveBeenCalledOnce();
    expect(queue.clearDeadLetterQueue).not.toHaveBeenCalled();
    expect(deadLetters()).toBe(original);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('rechecks frozen storage without sending operations or claiming cloud success', async () => {
    queue.queueFrozen.set(true); queue.queueFreezeReason.set('backup_failed');
    queue.retryFrozenStorage.mockImplementation(async () => { queue.queueFrozen.set(false); return true; });
    render();
    expect(fixture.nativeElement.querySelector('[data-testid="queue-storage-protection"]')?.textContent).toContain('本地备份写入未获确认');
    button('重新检查本地存储').click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(queue.retryFrozenStorage).toHaveBeenCalledOnce();
    expect(queue.processQueue).not.toHaveBeenCalled();
    expect(retry.processQueue).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('[data-testid="queue-storage-result"]')?.textContent).toContain('云端同步仍需另行确认');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each([false, 'throws'])('retains the queue and reports unconfirmed storage on %s', async outcome => {
    queue.queueFrozen.set(true); queue.queueFreezeReason.set('storage_failure');
    queue.retryFrozenStorage.mockImplementation(async () => { if (outcome === 'throws') throw Error('storage blocked'); return false; });
    render(); const original = deadLetters();
    button('重新检查本地存储').click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(queue.queueFrozen()).toBe(true);
    expect(deadLetters()).toBe(original);
    expect(queue.clearDeadLetterQueue).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('[data-testid="queue-storage-result"]')?.textContent).toContain('保存仍未确认，原始操作已保留');
  });

  it('does not publish a storage receipt after the owner changes', async () => {
    queue.queueFrozen.set(true);
    let complete!: (value: boolean) => void;
    queue.retryFrozenStorage.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    render();
    button('重新检查本地存储').click();
    const owner = TestBed.inject(AuthService).currentUserId as ReturnType<typeof signal<string | null>>;
    owner.set('other-owner'); complete(true);
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="queue-storage-result"]')).toBeNull();
  });

  it('method-level guards retain Focus snapshots even without disabled DOM', () => {
    deadLetters.set([failedItem('focus-1', true)]); render();
    fixture.componentInstance.retryDeadLetter('focus-1');
    fixture.componentInstance.dismissDeadLetter('focus-1');
    fixture.componentInstance.clearAllDeadLetters();
    expect(queue.retryDeadLetter).not.toHaveBeenCalled();
    expect(queue.dismissDeadLetter).not.toHaveBeenCalled();
    expect(queue.clearDeadLetterQueue).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('mixed queue protects retained Focus from clear-all but ordinary per-item actions remain usable', () => {
    deadLetters.set([failedItem('focus-1', true), failedItem('normal-1')]); render();
    expect(buttons().some(item => item.textContent?.trim() === '全部清空')).toBe(false);
    expect(fixture.nativeElement.querySelectorAll('[data-testid="focus-inspect"]')).toHaveLength(1);
    expect(fixture.nativeElement.querySelectorAll('[data-testid="dead-letter-retry"]')).toHaveLength(1);
    expect(fixture.nativeElement.querySelectorAll('[data-testid="dead-letter-dismiss"]')).toHaveLength(1);
    button('重试').click(); button('忽略').click();
    expect(queue.retryDeadLetter).toHaveBeenCalledWith('normal-1', deadLetters().find(item => item.action.id === 'normal-1'));
    expect(queue.dismissDeadLetter).toHaveBeenCalledWith('normal-1', deadLetters().find(item => item.action.id === 'normal-1'));
    fixture.componentInstance.clearAllDeadLetters(); expect(queue.clearDeadLetterQueue).not.toHaveBeenCalled();
  });

  it('method guards resolve the current row, so a newly retained snapshot cannot use a stale enabled control', () => {
    render();
    deadLetters.set([failedItem('normal-1', true)]);
    fixture.componentInstance.retryDeadLetter('normal-1');
    fixture.componentInstance.dismissDeadLetter('normal-1');
    fixture.componentInstance.clearAllDeadLetters();
    expect(queue.retryDeadLetter).not.toHaveBeenCalled();
    expect(queue.dismissDeadLetter).not.toHaveBeenCalled();
    expect(queue.clearDeadLetterQueue).not.toHaveBeenCalled();
  });

  it('unknown row IDs cannot dispatch storage mutations', () => {
    render();
    fixture.componentInstance.retryDeadLetter('missing-row');
    fixture.componentInstance.dismissDeadLetter('missing-row');
    expect(queue.retryDeadLetter).not.toHaveBeenCalled();
    expect(queue.dismissDeadLetter).not.toHaveBeenCalled();
  });
  it('full recovery package exports without processing, removing or requeueing retained data', async () => {
    deadLetters.set([failedItem('focus-1', true)]); render();
    button('导出完整恢复包').click();
    await fixture.whenStable();
    expect(disasterBackupMock.buildLocalBlob).toHaveBeenCalledOnce();
    expect(queue.downloadEscapeExport).not.toHaveBeenCalled();
    expect(queue.processQueue).not.toHaveBeenCalled(); expect(retry.processQueue).not.toHaveBeenCalled();
    expect(queue.retryDeadLetter).not.toHaveBeenCalled(); expect(queue.dismissDeadLetter).not.toHaveBeenCalled();
    expect(queue.clearDeadLetterQueue).not.toHaveBeenCalled();
  });

  it('keeps unknown legacy reasons out of customer UI, including archived evidence', async () => {
    const entry = { ...reviewEntry('op-internal', '保留任务'), reason: 'identity-unprovable-on-replay' };
    reviewEntries = [entry];
    reviewArchive = [{ archivedAt: entry.quarantinedAt, exportToken: 'token',
      exportedAt: entry.quarantinedAt, evidenceDigest: entry.evidenceDigest,
      operationId: entry.item.operationId!, id: entry.item.id, reason: entry.reason,
      quarantinedAt: entry.quarantinedAt, record: entry }];
    render();
    await fixture.whenStable(); fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('[data-testid="legacy-review-item"]') as HTMLElement;
    expect(row.querySelector('.conflict-notice-copy')?.textContent).toBe('需要核对写入来源，原操作已保留');
    expect(row.querySelector('details')).toBeNull();
    expect(row.textContent).not.toContain(entry.reason);
    fixture.componentInstance.showLegacyReviewArchive.set(true);
    fixture.detectChanges();
    const archive = fixture.nativeElement.querySelector('div[data-testid="legacy-review-archive"]') as HTMLElement;
    expect(archive.querySelector('details')).toBeNull();
    expect(archive.textContent).not.toContain(entry.reason);
  });

  it('renders legacy review evidence with safe action labels, not raw diagnostics', async () => {
    reviewEntries = [reviewEntry('op-1', '保留任务 A'), reviewEntry('op-2', '保留任务 B')];
    retryItems = [retryItem('retry-1')];
    render();
    await fixture.whenStable(); fixture.detectChanges();
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('待核对证据');
    expect(text).toContain('任务 · 更新');
    expect(text).not.toContain('旧版队列项缺少写入意图');
    expect(text).not.toContain('op-1');
    expect(text).toContain('操作队列');
    expect(text).toContain('重试队列');
    expect(fixture.nativeElement.querySelector('[data-testid=legacy-review-count]')?.textContent).toContain('2');
    expect(button('需先导出恢复包').disabled).toBe(true);
  });

  it('archive acknowledges exported evidence and never claims cloud sync', async () => {
    const createObjectURL = vi.fn(() => 'blob:test');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      reviewEntries = [reviewEntry('op-1', '保留任务 A')];
      const digest = reviewEntries[0].evidenceDigest;
      disasterBackupMock.buildLocalBlob.mockResolvedValueOnce({
        blob: new Blob([JSON.stringify({ localState: { legacyRetryReview: reviewEntries.map(({ evidenceDigest: _digest, ...record }) => record) } })]),
        deferredCloudUserState: false,
      });
      render();
      await fixture.whenStable(); fixture.detectChanges();
      (fixture.nativeElement.querySelector('[data-testid=legacy-review-export]') as HTMLButtonElement).click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      expect(retry.captureLegacyReviewExportSnapshot).toHaveBeenCalledOnce();
      expect(retry.markLegacyReviewExported).toHaveBeenCalledOnce();
      expect(retry.markLegacyReviewExported.mock.calls[0][0].packageJson).toContain('legacyRetryReview');
      expect(retry.markLegacyReviewExported.mock.calls[0][0].packageJson).toContain('op-1');
      const archive = fixture.nativeElement.querySelector('[data-testid=legacy-review-archive]') as HTMLButtonElement;
      expect(archive.disabled).toBe(false);
      archive.click();
      await fixture.whenStable(); fixture.detectChanges();
      expect(retry.archiveLegacyReviewItem).toHaveBeenCalledWith('op-1', digest);
      expect(fixture.nativeElement.textContent).toContain('不代表该操作已同步到云端');
      expect(fixture.nativeElement.querySelectorAll('[data-testid=legacy-review-item]')).toHaveLength(0);
    } finally {
      click.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it('keeps archive disabled when the exported package lacks the evidence', async () => {
    const createObjectURL = vi.fn(() => 'blob:test');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      reviewEntries = [reviewEntry('op-1', '保留任务 A')];
      disasterBackupMock.buildLocalBlob.mockResolvedValueOnce({
        blob: new Blob(['{}']), deferredCloudUserState: false,
      });
      render();
      await fixture.whenStable(); fixture.detectChanges();
      (fixture.nativeElement.querySelector('[data-testid=legacy-review-export]') as HTMLButtonElement).click();
      await fixture.whenStable(); await settleExport(); fixture.detectChanges();
      expect(toast.warning).toHaveBeenCalledWith('导出许可未登记', expect.any(String));
      const archive = fixture.nativeElement.querySelector('[data-testid=legacy-review-archive]') as HTMLButtonElement;
      expect(archive.disabled).toBe(true);
    } finally {
      click.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it('renders the queue action as a compact theme surface instead of the old orange summary card', async () => {
    retryItems = [retryItem('retry-1')];
    render();
    await fixture.whenStable(); fixture.detectChanges();
    const bar = fixture.nativeElement.querySelector('.queue-action-bar') as HTMLElement;
    expect(bar).toBeTruthy();
    expect(bar.classList.contains('bg-amber-50')).toBe(false);
    expect(bar.textContent).toContain('操作 0 · 重试 1');
    const action = fixture.nativeElement.querySelector('.queue-action-button') as HTMLButtonElement;
    expect(action).toBeTruthy();
    expect(parseFloat(getComputedStyle(action).minHeight)).toBeCloseTo(36, 0);
  });

  it('surfaces a retry-queue/sync-state count mismatch instead of treating it as synced', async () => {
    retryItems = [retryItem('retry-1')];
    render();
    await fixture.whenStable(); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid=queue-count-mismatch]')).toBeTruthy();
    expect(fixture.nativeElement.textContent).not.toContain('操作已同步');
  });

  it('waits for owner-scoped RetryQueue hydration before diagnosing a count mismatch', async () => {
    retryItems = [retryItem('retry-hydrating')];
    retryQueueOwnerReady = false;
    render();
    await fixture.whenStable(); fixture.detectChanges();

    expect(fixture.componentInstance.queueCountMismatch()).toBe(false);
    expect(fixture.nativeElement.querySelector('[data-testid=queue-count-mismatch]')).toBeNull();

    retryQueueOwnerReady = true;
    retryQueueOwnerListeners.forEach(listener => listener());
    fixture.detectChanges();

    expect(fixture.componentInstance.retryQueueItems()).toHaveLength(1);
    expect(fixture.componentInstance.queueCountMismatch()).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid=queue-count-mismatch]')).toBeTruthy();
  });

  it('shows one truthful unknown state for an unready ActionQueue and recovers after recheck', async () => {
    deadLetters.set([]);
    actionQueueOwnerLoadState = 'loading';
    render();
    await fixture.whenStable(); fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;

    expect(fixture.componentInstance.queueStorageReady()).toBe(false);
    expect(element.querySelector('[data-testid=queue-readiness-unknown]')).toBeTruthy();
    expect(element.querySelector('[data-testid=queue-badge-unknown]')?.textContent?.trim()).toBe('待确认');
    expect(element.querySelector('[data-testid=queue-empty]')).toBeNull();
    expect(element.querySelector('.queue-action-bar')).toBeNull();
    expect(element.querySelector('[data-testid=queue-count-mismatch]')).toBeNull();
    expect(element.querySelector('[data-testid=action-queue-count]')?.textContent?.trim()).toBe('待确认');
    expect(element.textContent).not.toContain('当前没有待处理操作');

    (element.querySelector('[data-testid=queue-readiness-recheck]') as HTMLButtonElement).click();
    await fixture.whenStable(); fixture.detectChanges();

    expect(queue.reloadFromStorageForCurrentOwner).toHaveBeenCalledOnce();
    expect(retry.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(fixture.componentInstance.queueStorageReady()).toBe(true);
    expect(element.querySelector('[data-testid=queue-readiness-unknown]')).toBeNull();
    expect(element.querySelector('[data-testid=queue-empty]')).toBeTruthy();
    expect(element.querySelector('[data-testid=action-queue-count]')?.textContent?.trim()).toBe('0');
  });

  it('keeps an unknown RetryQueue truthful and only reloads it when rechecking', async () => {
    deadLetters.set([]);
    retryItems = [];
    retryQueueOwnerReady = false;
    retry.reloadFromStorageForCurrentOwner.mockImplementationOnce(async () => {
      retryItems = [retryItem('retry-unknown')];
      retryQueueOwnerReady = true;
      retryQueueOwnerListeners.forEach(listener => listener());
    });
    render();
    await fixture.whenStable(); fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;

    expect(fixture.componentInstance.queueStorageReady()).toBe(false);
    expect(element.querySelector('[data-testid=retry-queue-count]')?.textContent?.trim()).toBe('待确认');
    expect(element.querySelector('[data-testid=queue-readiness-unknown]')).toBeTruthy();
    expect(element.querySelector('[data-testid=queue-empty]')).toBeNull();

    (element.querySelector('[data-testid=queue-readiness-recheck]') as HTMLButtonElement).click();
    await fixture.whenStable(); fixture.detectChanges();

    expect(retry.reloadFromStorageForCurrentOwner).toHaveBeenCalledOnce();
    expect(queue.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(element.querySelector('.queue-action-bar')?.textContent).toContain('操作 0 · 重试 1');
    expect(element.querySelector('[data-testid=queue-readiness-unknown]')).toBeNull();
  });

  it('keeps unready RetryQueue rows and pauses recheck when a live local view could be replaced', async () => {
    deadLetters.set([]);
    retryItems = [retryItem('retry-live-local')];
    retryQueueOwnerReady = false;
    render();
    await fixture.whenStable(); fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;

    (element.querySelector('[data-testid=queue-readiness-recheck]') as HTMLButtonElement).click();
    await fixture.whenStable(); fixture.detectChanges();

    expect(retry.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(queue.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(fixture.componentInstance.manualSyncResult()).toMatchObject({
      title: '本地队列暂不重新读取',
      message: expect.stringContaining('内存中仍有待结算'),
    });
    expect(fixture.componentInstance.queueStorageReady()).toBe(false);
  });

  it('keeps retained failures visible without using them as the pending count', async () => {
    actionQueueOwnerLoadState = 'unknown';
    render();
    await fixture.whenStable(); fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const badge = element.querySelector('[data-testid=queue-badge-unknown]') as HTMLElement | null;
    expect(badge?.textContent?.trim()).toBe('待确认');
    expect(badge?.getAttribute('aria-label')).toBe('本地队列待确认');
    expect(element.textContent).toContain('失败的操作 (1)');
  });

  it('pauses recheck when only the actual RetryQueue worker lock is busy', async () => {
    deadLetters.set([]);
    actionQueueOwnerLoadState = 'unknown';
    retryQueueProcessing = true;
    render();
    await fixture.whenStable(); fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;

    (element.querySelector('[data-testid=queue-readiness-recheck]') as HTMLButtonElement).click();
    await fixture.whenStable(); fixture.detectChanges();

    expect(retry.isProcessing).toHaveBeenCalled();
    expect(retry.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(queue.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(fixture.componentInstance.manualSyncResult()).toMatchObject({
      title: '本地队列暂不重新读取',
      message: expect.stringContaining('等待同步结束'),
    });
  });

  it('pauses recheck without calling reload while a processor is busy', async () => {
    deadLetters.set([]);
    actionQueueOwnerLoadState = 'unknown';
    queue.isProcessing.set(true);
    render();
    await fixture.whenStable(); fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;

    (element.querySelector('[data-testid=queue-readiness-recheck]') as HTMLButtonElement).click();
    await fixture.whenStable(); fixture.detectChanges();

    expect(queue.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(retry.reloadFromStorageForCurrentOwner).not.toHaveBeenCalled();
    expect(fixture.componentInstance.manualSyncResult()).toMatchObject({
      title: '本地队列暂不重新读取',
      message: expect.stringContaining('等待同步结束'),
    });
  });
});
