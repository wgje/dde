import { beforeEach, describe, expect, FEATURE_FLAGS, it } from './sync-coordinator.service.spec-context';
import type { SyncCoordinatorService } from './sync-coordinator.service.spec-context';
import type { SyncCoordinatorOfflineMergeSpecContext } from './sync-coordinator-offline-merge.spec-helpers';

export function registerSyncCoordinatorBlackBoxWatermarkSpecs(
  context: SyncCoordinatorOfflineMergeSpecContext,
): void {
  let service: SyncCoordinatorService;
  let mockSyncService: any;
  let mockAuthService: any;
  let mockBlackBoxSyncService: any;

  beforeEach(() => {
    service = context.service();
    mockSyncService = context.mockSyncService();
    mockAuthService = context.mockAuthService();
    mockBlackBoxSyncService = context.mockBlackBoxSyncService();
    mockBlackBoxSyncService.hasDurableCompletedPullThrough.mockResolvedValue(false);
  });

  describe('black-box manifest watermark refresh', () => {
    it('revalidates an old manifest marker without a completed pull', async () => {
      (FEATURE_FLAGS as unknown as Record<string, boolean>).BLACKBOX_WATERMARK_PROBE_V1 = true;
      const watermark = '2026-02-16T10:00:00.000Z';
      mockAuthService.currentUserId.mockReturnValue('user-123');
      localStorage.setItem('nanoflow.blackbox-manifest-watermark.user-123', watermark);
      mockSyncService.getBlackBoxSyncWatermark.mockResolvedValueOnce(watermark);

      const result = await service.refreshBlackBoxWatermarkIfNeeded('resume:test');

      expect(result.skipped).toBe(false);
      expect(mockBlackBoxSyncService.pullChanges).toHaveBeenCalledOnce();
    });

    it('skips details only when the sync service verifies the same owner and watermark', async () => {
      (FEATURE_FLAGS as unknown as Record<string, boolean>).BLACKBOX_WATERMARK_PROBE_V1 = true;
      const watermark = '2026-02-16T10:00:00.000Z';
      mockAuthService.currentUserId.mockReturnValue('user-123');
      mockSyncService.getBlackBoxSyncWatermark.mockResolvedValueOnce(watermark);
      mockBlackBoxSyncService.hasDurableCompletedPullThrough.mockResolvedValueOnce(true);

      expect(await service.refreshBlackBoxWatermarkIfNeeded('resume:test')).toEqual({ skipped: true, watermark });
      expect(mockBlackBoxSyncService.hasDurableCompletedPullThrough).toHaveBeenCalledWith('user-123', watermark);
      expect(mockBlackBoxSyncService.pullChanges).not.toHaveBeenCalled();
    });

    it('passes the observed watermark into the pull and retries if coverage is unconfirmed', async () => {
      (FEATURE_FLAGS as unknown as Record<string, boolean>).BLACKBOX_WATERMARK_PROBE_V1 = true;
      const watermark = '2026-02-16T10:05:00.000Z';
      mockAuthService.currentUserId.mockReturnValue('user-123');
      mockSyncService.getBlackBoxSyncWatermark.mockResolvedValueOnce(watermark).mockResolvedValueOnce(watermark);

      expect(await service.refreshBlackBoxWatermarkIfNeeded('resume:test')).toEqual({ skipped: false, watermark });
      expect(await service.refreshBlackBoxWatermarkIfNeeded('resume:retry')).toEqual({ skipped: false, watermark });
      expect(mockBlackBoxSyncService.pullChanges.mock.calls).toEqual([
        [{ reason: 'resume', expectedUserId: 'user-123', prefetchedRemoteWatermark: watermark }],
        [{ reason: 'resume', expectedUserId: 'user-123', prefetchedRemoteWatermark: watermark }],
      ]);
      expect(localStorage.getItem('nanoflow.blackbox-manifest-watermark.user-123')).toBeNull();
    });

    it('uses the prefetched watermark for the detail request without rereading the RPC', async () => {
      (FEATURE_FLAGS as unknown as Record<string, boolean>).BLACKBOX_WATERMARK_PROBE_V1 = true;
      const watermark = '2026-02-16T10:00:00.000Z';
      mockAuthService.currentUserId.mockReturnValue('user-123');

      expect(await service.refreshBlackBoxWatermarkIfNeeded('resume:test', { prefetchedRemoteWatermark: watermark }))
        .toEqual({ skipped: false, watermark });
      expect(mockSyncService.getBlackBoxSyncWatermark).not.toHaveBeenCalled();
      expect(mockBlackBoxSyncService.pullChanges).toHaveBeenCalledWith({
        reason: 'resume', expectedUserId: 'user-123', prefetchedRemoteWatermark: watermark,
      });
    });

    it('passes an explicit empty prefetched watermark through without a redundant probe', async () => {
      (FEATURE_FLAGS as unknown as Record<string, boolean>).BLACKBOX_WATERMARK_PROBE_V1 = true;
      mockAuthService.currentUserId.mockReturnValue('user-123');

      expect(await service.refreshBlackBoxWatermarkIfNeeded('resume:test', { prefetchedRemoteWatermark: null }))
        .toEqual({ skipped: false });
      expect(mockSyncService.getBlackBoxSyncWatermark).not.toHaveBeenCalled();
      expect(mockBlackBoxSyncService.pullChanges).toHaveBeenCalledWith({
        reason: 'resume', expectedUserId: 'user-123', prefetchedRemoteWatermark: null,
      });
    });

    it('refreshBlackBoxWatermarkIfNeeded 远端水位返回前 owner 变化时不应拉取或写入旧结果', async () => {
      (FEATURE_FLAGS as unknown as Record<string, boolean>).BLACKBOX_WATERMARK_PROBE_V1 = true;
      localStorage.setItem('nanoflow.blackbox-manifest-watermark.user-123', '2026-02-16T10:00:00.000Z');
      localStorage.setItem('nanoflow.blackbox-manifest-watermark.user-456', '2026-02-16T09:00:00.000Z');
      let resolveRemoteWatermark!: (watermark: string) => void;
      mockAuthService.currentUserId.mockReturnValue('user-123');
      mockSyncService.getBlackBoxSyncWatermark.mockReturnValueOnce(new Promise<string>(resolve => {
        resolveRemoteWatermark = resolve;
      }));

      const refreshing = service.refreshBlackBoxWatermarkIfNeeded('resume:stale-owner');
      await Promise.resolve();

      mockAuthService.currentUserId.mockReturnValue('user-456');
      resolveRemoteWatermark('2026-02-16T10:05:00.000Z');

      const result = await refreshing;

      expect(result).toEqual({
        skipped: true,
        watermark: '2026-02-16T10:05:00.000Z',
      });
      expect(mockBlackBoxSyncService.pullChanges).not.toHaveBeenCalled();
      expect(localStorage.getItem('nanoflow.blackbox-manifest-watermark.user-123')).toBe('2026-02-16T10:00:00.000Z');
      expect(localStorage.getItem('nanoflow.blackbox-manifest-watermark.user-456')).toBe('2026-02-16T09:00:00.000Z');
    });

    it('overlapping refreshes cannot rewrite the legacy marker', async () => {
      (FEATURE_FLAGS as unknown as Record<string, boolean>).BLACKBOX_WATERMARK_PROBE_V1 = true;
      mockAuthService.currentUserId.mockReturnValue('user-123');
      localStorage.setItem('nanoflow.blackbox-manifest-watermark.user-123', '2026-02-16T10:00:00.000Z');
      let resolveFirstPull!: () => void;
      mockSyncService.getBlackBoxSyncWatermark.mockReset();
      mockBlackBoxSyncService.pullChanges.mockReset();
      mockSyncService.getBlackBoxSyncWatermark
        .mockResolvedValueOnce('2026-02-16T10:05:00.000Z')
        .mockResolvedValueOnce('2026-02-16T10:10:00.000Z');
      mockBlackBoxSyncService.pullChanges
        .mockReturnValueOnce(new Promise<void>(resolve => {
          resolveFirstPull = resolve;
        }))
        .mockResolvedValueOnce(undefined);

      const first = service.refreshBlackBoxWatermarkIfNeeded('resume:race:first');
      await Promise.resolve();
      const second = service.refreshBlackBoxWatermarkIfNeeded('resume:race:second');

      await second;
      resolveFirstPull();
      await first;

      expect(localStorage.getItem('nanoflow.blackbox-manifest-watermark.user-123')).toBe('2026-02-16T10:00:00.000Z');
    });
  });
}
