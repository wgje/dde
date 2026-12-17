/**
 * SyncStateService 单元测试（Injector 隔离模式）
 *
 * 覆盖重点：
 * - Signal 状态转换
 * - pendingCount 下界（不能为负）
 * - 冲突生命周期（set/clear）
 * - idleChecker 门禁：advance/markRecovered 仅在空闲时推进 lastSyncTime
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { Injector, runInInjectionContext } from '@angular/core';
import { SyncStateService, type ConflictData } from './sync-state.service';
import type { Project } from '../../../../models';
import { RECOVERABLE_SYNC_ERROR_MESSAGES } from '../../../../config/sync.config';

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'P',
    description: '',
    createdDate: '2026-01-01T00:00:00Z',
    tasks: [],
    connections: [],
    ...overrides,
  };
}

describe('SyncStateService', () => {
  let service: SyncStateService;
  let injector: Injector;

  beforeEach(() => {
    injector = Injector.create({ providers: [] });
    service = runInInjectionContext(injector, () => new SyncStateService());
  });

  describe('初始状态', () => {
    it('isSyncing / hasConflict / sessionExpired 为 false', () => {
      expect(service.isSyncing()).toBe(false);
      expect(service.hasConflict()).toBe(false);
      expect(service.sessionExpired()).toBe(false);
      expect(service.pendingCount()).toBe(0);
      expect(service.syncState().syncError).toBeNull();
      expect(service.syncState().lastSyncTime).toBeNull();
    });

    it('isLoadingRemote signal 默认 false', () => {
      expect(service.isLoadingRemote()).toBe(false);
    });

    it('state 是 syncState 的别名', () => {
      expect(service.state).toBe(service.syncState);
    });
  });

  describe('基础 setter', () => {
    it('setSyncing 更新 isSyncing', () => {
      service.setSyncing(true);
      expect(service.isSyncing()).toBe(true);
    });

    it('setOnline 更新 isOnline', () => {
      service.setOnline(false);
      expect(service.syncState().isOnline).toBe(false);
    });

    it('setOfflineMode 更新 offlineMode', () => {
      service.setOfflineMode(true);
      expect(service.syncState().offlineMode).toBe(true);
    });

    it('setSessionExpired / resetSessionExpired', () => {
      service.setSessionExpired(true);
      expect(service.isSessionExpired()).toBe(true);
      service.resetSessionExpired();
      expect(service.isSessionExpired()).toBe(false);
    });

    it('setSyncError 支持字符串和 null', () => {
      service.setSyncError('boom');
      expect(service.syncState().syncError).toBe('boom');
      service.setSyncError(null);
      expect(service.syncState().syncError).toBeNull();
    });

    it('setSyncError 应隔离外部 listener 异常并保留状态写入', () => {
      const listener = vi.fn(() => {
        throw new Error('listener failed');
      });
      service.registerSyncErrorListener(listener);

      expect(() => service.setSyncError('boom')).not.toThrow();

      expect(service.syncState().syncError).toBe('boom');
      expect(listener).toHaveBeenCalledWith('boom');
    });

    it('scheduleRecoverableSyncError 应立即写入 backgroundSyncNotice 通道（非 syncError）', () => {
      service.scheduleRecoverableSyncError(RECOVERABLE_SYNC_ERROR_MESSAGES.PARTIAL_RETRY_HANDOFF, 3000);
      // 中文注释：新通道立即可见；不再走 syncError 红错路径。
      expect(service.syncState().syncError).toBeNull();
      expect(service.syncState().backgroundSyncNotice).toBe(RECOVERABLE_SYNC_ERROR_MESSAGES.PARTIAL_RETRY_HANDOFF);
      expect(service.backgroundSyncNotice()).toBe(RECOVERABLE_SYNC_ERROR_MESSAGES.PARTIAL_RETRY_HANDOFF);
    });

    it('clearPendingRecoverableSyncError 应清理浏览器 timer handle 为 0 的遗留定时器', () => {
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => undefined);
      const internals = service as unknown as {
        recoverableSyncErrorTimer: ReturnType<typeof setTimeout> | null;
        pendingRecoverableSyncError: string | null;
      };
      internals.recoverableSyncErrorTimer = 0 as unknown as ReturnType<typeof setTimeout>;
      internals.pendingRecoverableSyncError = 'pending';

      service.clearPendingRecoverableSyncError();

      expect(clearTimeoutSpy).toHaveBeenCalledWith(0);
      expect(internals.recoverableSyncErrorTimer).toBeNull();
      expect(internals.pendingRecoverableSyncError).toBeNull();
    });

    it('markSyncRecoveredIfIdle 应同时清空 backgroundSyncNotice', () => {
      service.scheduleRecoverableSyncError(RECOVERABLE_SYNC_ERROR_MESSAGES.PARTIAL_RETRY_HANDOFF, 3000);
      expect(service.backgroundSyncNotice()).not.toBeNull();
      expect(service.markSyncRecoveredIfIdle('2026-05-16T00:00:00Z')).toBe(true);
      expect(service.syncState().syncError).toBeNull();
      expect(service.syncState().backgroundSyncNotice).toBeNull();
    });

    it('setBackgroundSyncNotice / clearBackgroundSyncNotice 与 syncError 互不影响', () => {
      service.setSyncError('真错误');
      service.setBackgroundSyncNotice('后台自愈中');
      // 中文注释：两个通道独立；既能并存也能各自清理。
      expect(service.syncState().syncError).toBe('真错误');
      expect(service.syncState().backgroundSyncNotice).toBe('后台自愈中');

      service.clearBackgroundSyncNotice();
      expect(service.syncState().backgroundSyncNotice).toBeNull();
      expect(service.syncState().syncError).toBe('真错误');

      service.setSyncError(null);
      expect(service.syncState().syncError).toBeNull();
    });

    it('setBackgroundSyncNotice(null) 等价于 clearBackgroundSyncNotice', () => {
      service.setBackgroundSyncNotice('foo');
      service.setBackgroundSyncNotice(null);
      expect(service.syncState().backgroundSyncNotice).toBeNull();
    });

    it('cloudSyncPausedReason 应默认为空，并支持 no-session / refresh-failed 显式标记', () => {
      expect(service.syncState().cloudSyncPausedReason).toBeNull();
      expect(service.cloudSyncPausedReason()).toBeNull();

      service.setCloudSyncPausedReason('no-session');
      expect(service.syncState().cloudSyncPausedReason).toBe('no-session');
      expect(service.cloudSyncPausedReason()).toBe('no-session');

      service.setCloudSyncPausedReason('refresh-failed');
      expect(service.syncState().cloudSyncPausedReason).toBe('refresh-failed');

      service.clearCloudSyncPausedReason();
      expect(service.syncState().cloudSyncPausedReason).toBeNull();
    });

    it('markSyncRecoveredIfIdle 空闲成功收口时应清空 cloudSyncPausedReason', () => {
      service.setCloudSyncPausedReason('no-session');

      expect(service.markSyncRecoveredIfIdle('2026-05-16T00:00:00Z')).toBe(true);

      expect(service.syncState().cloudSyncPausedReason).toBeNull();
    });

    it('setLoadingRemote 更新独立 signal', () => {
      service.setLoadingRemote(true);
      expect(service.isLoadingRemote()).toBe(true);
    });
  });

  describe('pendingCount', () => {
    it('setPendingCount 设置任意值', () => {
      service.setPendingCount(5);
      expect(service.pendingCount()).toBe(5);
    });

    it('incrementPendingCount 递增', () => {
      service.setPendingCount(2);
      service.incrementPendingCount();
      expect(service.pendingCount()).toBe(3);
    });

    it('decrementPendingCount 递减但不低于 0', () => {
      service.setPendingCount(1);
      service.decrementPendingCount();
      expect(service.pendingCount()).toBe(0);
      // 继续减少不应变负
      service.decrementPendingCount();
      expect(service.pendingCount()).toBe(0);
    });
  });

  describe('冲突生命周期', () => {
    const conflict: ConflictData = {
      local: makeProject({ id: 'p1', name: 'local' }),
      remote: makeProject({ id: 'p1', name: 'remote' }),
      projectId: 'p1',
    };

    it('setConflict 写入并标记 hasConflict', () => {
      service.setConflict(conflict);
      expect(service.hasConflict()).toBe(true);
      expect(service.syncState().conflictData).toBe(conflict);
    });

    it('clearConflict 清空', () => {
      service.setConflict(conflict);
      service.clearConflict();
      expect(service.hasConflict()).toBe(false);
      expect(service.syncState().conflictData).toBeNull();
    });

    it('ConflictData 可携带 pendingTaskDeleteIds', () => {
      const c: ConflictData = { ...conflict, pendingTaskDeleteIds: ['a', 'b'] };
      service.setConflict(c);
      expect(service.syncState().conflictData?.pendingTaskDeleteIds).toEqual(['a', 'b']);
    });

    it('clears only the exact captured conflict sync error without touching sync cursors or notices', () => {
      const captured: ConflictData = {
        ...conflict,
        conflictedAt: '2026-12-17T01:00:00.000Z',
      };
      service.setConflict(captured);
      service.setBackgroundSyncNotice('后台同步中');
      service.setCloudSyncPausedReason('refresh-failed');
      service.setSyncError('检测到版本冲突');
      const listener = vi.fn();
      service.registerSyncErrorListener(listener);
      service.clearConflict();

      expect(service.clearCapturedConflictSyncError({
        projectId: captured.projectId,
        conflictedAt: captured.conflictedAt,
      })).toBe(true);

      expect(service.syncState().syncError).toBeNull();
      expect(service.syncState().lastSyncTime).toBeNull();
      expect(service.syncState().backgroundSyncNotice).toBe('后台同步中');
      expect(service.syncState().cloudSyncPausedReason).toBe('refresh-failed');
      expect(listener).toHaveBeenCalledExactlyOnceWith(null);
    });

    it('does not clear unrelated network or authentication errors for the active conflict', () => {
      const captured: ConflictData = { ...conflict, conflictedAt: '2026-12-17T01:00:00.000Z' };
      service.setConflict(captured);
      service.setSyncError('登录已过期，请重新登录');

      expect(service.clearCapturedConflictSyncError({
        projectId: captured.projectId,
        conflictedAt: captured.conflictedAt,
      })).toBe(false);
      expect(service.syncState().syncError).toBe('登录已过期，请重新登录');
    });

    it('does not clear a captured conflict error for a different conflict round', () => {
      const captured: ConflictData = { ...conflict, conflictedAt: '2026-12-17T01:00:00.000Z' };
      service.setConflict(captured);
      service.setSyncError('检测到版本冲突，请刷新后重试');

      expect(service.clearCapturedConflictSyncError({
        projectId: captured.projectId,
        conflictedAt: '2026-12-17T02:00:00.000Z',
      })).toBe(false);
      expect(service.syncState().syncError).toBe('检测到版本冲突，请刷新后重试');
    });

    it('does not retain a conflict error binding after a later network error replaces it', () => {
      const captured: ConflictData = { ...conflict, conflictedAt: '2026-12-17T01:00:00.000Z' };
      service.setConflict(captured);
      service.setSyncError('检测到版本冲突');
      service.setSyncError('Failed to fetch');

      expect(service.clearCapturedConflictSyncError({
        projectId: captured.projectId,
        conflictedAt: captured.conflictedAt,
      })).toBe(false);
      expect(service.syncState().syncError).toBe('Failed to fetch');
    });

    it('does not clear a captured conflict error while durable queues are not idle', () => {
      const captured: ConflictData = { ...conflict, conflictedAt: '2026-12-17T01:00:00.000Z' };
      service.registerIdleChecker(() => false);
      service.setConflict(captured);
      service.setSyncError('检测到版本冲突');
      service.clearConflict();

      expect(service.clearCapturedConflictSyncError({
        projectId: captured.projectId,
        conflictedAt: captured.conflictedAt,
      })).toBe(false);
      expect(service.syncState().syncError).toBe('检测到版本冲突');
      expect(service.syncState().lastSyncTime).toBeNull();
    });

    it('does not clear an error-first pending binding before its matching conflict is published', () => {
      service.setSyncError('检测到版本冲突', { conflictProjectId: conflict.projectId });

      expect(service.clearCapturedConflictSyncError({ projectId: conflict.projectId })).toBe(false);
      expect(service.syncState().syncError).toBe('检测到版本冲突');
    });

    it('binds an error-first explicit project scope when the matching conflict becomes active', () => {
      const captured: ConflictData = { ...conflict, conflictedAt: '2026-12-17T03:00:00.000Z' };
      service.setSyncError('检测到版本冲突', { conflictProjectId: captured.projectId });

      expect(service.syncState().hasConflict).toBe(false);
      expect(service.syncState().syncError).toBe('检测到版本冲突');

      service.setConflict(captured);
      service.clearConflict();

      expect(service.clearCapturedConflictSyncError({
        projectId: captured.projectId,
        conflictedAt: captured.conflictedAt,
      })).toBe(true);
      expect(service.syncState().syncError).toBeNull();
    });

    it('does not bind an error-first project scope to a different published conflict', () => {
      const first: ConflictData = { ...conflict, projectId: 'p1', conflictedAt: '2026-12-17T03:00:00.000Z' };
      const second: ConflictData = { ...conflict, projectId: 'p2', conflictedAt: '2026-12-17T04:00:00.000Z' };
      service.setSyncError('检测到版本冲突', { conflictProjectId: first.projectId });
      service.setConflict(second);
      service.clearConflict();

      expect(service.clearCapturedConflictSyncError({
        projectId: first.projectId,
        conflictedAt: first.conflictedAt,
      })).toBe(false);
      expect(service.clearCapturedConflictSyncError({
        projectId: second.projectId,
        conflictedAt: second.conflictedAt,
      })).toBe(false);
      expect(service.syncState().syncError).toBe('检测到版本冲突');
    });

    it('does not bind project A error scope while a different active conflict is open', () => {
      const active: ConflictData = { ...conflict, projectId: 'p1', conflictedAt: '2026-12-17T03:00:00.000Z' };
      const replacement: ConflictData = { ...conflict, projectId: 'p2', conflictedAt: '2026-12-17T04:00:00.000Z' };
      service.setConflict(active);
      service.setSyncError('检测到版本冲突', { conflictProjectId: replacement.projectId });
      service.setConflict(replacement);
      service.clearConflict();

      expect(service.clearCapturedConflictSyncError({
        projectId: replacement.projectId,
        conflictedAt: replacement.conflictedAt,
      })).toBe(false);
      expect(service.syncState().syncError).toBe('检测到版本冲突');
    });

    it('drops an old active-conflict error binding when a replacement conflict is published', () => {
      const active: ConflictData = { ...conflict, projectId: 'p1', conflictedAt: '2026-12-17T03:00:00.000Z' };
      const replacement: ConflictData = { ...conflict, projectId: 'p2', conflictedAt: '2026-12-17T04:00:00.000Z' };
      service.setConflict(active);
      service.setSyncError('检测到版本冲突');
      service.setConflict(replacement);
      service.clearConflict();

      expect(service.clearCapturedConflictSyncError({
        projectId: active.projectId,
        conflictedAt: active.conflictedAt,
      })).toBe(false);
      expect(service.clearCapturedConflictSyncError({
        projectId: replacement.projectId,
        conflictedAt: replacement.conflictedAt,
      })).toBe(false);
      expect(service.syncState().syncError).toBe('检测到版本冲突');
    });

    it('does not guess a conflict project when an error-first call has no explicit scope', () => {
      const captured: ConflictData = { ...conflict, conflictedAt: '2026-12-17T03:00:00.000Z' };
      service.setSyncError('检测到版本冲突');
      service.setConflict(captured);
      service.clearConflict();

      expect(service.clearCapturedConflictSyncError({
        projectId: captured.projectId,
        conflictedAt: captured.conflictedAt,
      })).toBe(false);
      expect(service.syncState().syncError).toBe('检测到版本冲突');
    });

    it('drops an error-first pending binding when a later network error replaces it', () => {
      const captured: ConflictData = { ...conflict, conflictedAt: '2026-12-17T03:00:00.000Z' };
      service.setSyncError('检测到版本冲突', { conflictProjectId: captured.projectId });
      service.setSyncError('Failed to fetch');
      service.setConflict(captured);
      service.clearConflict();

      expect(service.clearCapturedConflictSyncError({
        projectId: captured.projectId,
        conflictedAt: captured.conflictedAt,
      })).toBe(false);
      expect(service.syncState().syncError).toBe('Failed to fetch');
    });
  });

  describe('idleChecker 门禁（修复移动端"最后同步 刚刚 + N 待同步"矛盾）', () => {
    it('未注册 checker 时 advance/mark 总是通过', () => {
      expect(service.advanceLastSyncTimeIfIdle('2026-04-22T00:00:00Z')).toBe(true);
      expect(service.syncState().lastSyncTime).toBe('2026-04-22T00:00:00Z');

      service.setSyncError('stale');
      expect(service.markSyncRecoveredIfIdle('2026-04-22T00:01:00Z')).toBe(true);
      expect(service.syncState().syncError).toBeNull();
    });

    it('checker 返回 false 时 advance 被拦截', () => {
      service.registerIdleChecker(() => false);
      const wrote = service.advanceLastSyncTimeIfIdle('2026-04-22T00:00:00Z');
      expect(wrote).toBe(false);
      expect(service.syncState().lastSyncTime).toBeNull();
    });

    it('checker 返回 false 时 markSyncRecovered 被拦截且不清空 syncError', () => {
      service.setSyncError('lingering');
      service.registerIdleChecker(() => false);
      const wrote = service.markSyncRecoveredIfIdle('2026-04-22T00:00:00Z');
      expect(wrote).toBe(false);
      expect(service.syncState().syncError).toBe('lingering');
    });

    it('checker 返回 true 时 advance 通过', () => {
      service.registerIdleChecker(() => true);
      expect(service.advanceLastSyncTimeIfIdle('2026-04-22T00:00:00Z')).toBe(true);
    });

    it('markSyncRecoveredIfIdle 空闲时同时清空 syncError', () => {
      service.setSyncError('old');
      service.registerIdleChecker(() => true);
      const wrote = service.markSyncRecoveredIfIdle('2026-04-22T00:00:00Z');
      expect(wrote).toBe(true);
      expect(service.syncState().lastSyncTime).toBe('2026-04-22T00:00:00Z');
      expect(service.syncState().syncError).toBeNull();
    });

    it('重复注册 checker 会覆盖旧的（切账号场景）', () => {
      let activeCheckerReturns = false;
      service.registerIdleChecker(() => activeCheckerReturns);
      expect(service.advanceLastSyncTimeIfIdle('t1')).toBe(false);

      // 覆盖
      service.registerIdleChecker(() => true);
      expect(service.advanceLastSyncTimeIfIdle('t2')).toBe(true);
      expect(service.syncState().lastSyncTime).toBe('t2');
      // 避免 ESLint unused-var
      activeCheckerReturns = true;
    });
  });
});
