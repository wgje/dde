import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createBlackBoxEntry } from './retry-queue-test-data.spec-helpers';
import type { LegacyRetryReviewItem, RetryQueueItem } from './retry-queue.types';

const reviewKey = (owner = 'test-user') => 'nanoflow.retry-queue.legacy-review.' + owner;

describe('legacy BlackBox review recovery', () => {
  let h: RetryQueueServiceSpecHarness;

  beforeEach(() => {
    h = createRetryQueueServiceSpecHarness();
    vi.spyOn(h.service, 'persistNow').mockResolvedValue(true);
  });

  afterEach(async () => {
    await h.teardown();
  });

  const item = (overrides: Partial<RetryQueueItem> = {}): RetryQueueItem => ({
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type: 'blackbox',
    operation: 'upsert',
    data: createBlackBoxEntry(crypto.randomUUID(), {
      updatedAt: '2020-01-01T00:00:00.000Z',
      content: '本地保留的完整速记内容',
    }),
    sourceUserId: 'test-user',
    retryCount: 3,
    createdAt: 1,
    lastFailure: { errorType: 'remote-newer', message: '冲突', recordedAt: 1 },
    ...overrides,
  });

  const storedRecords = (): LegacyRetryReviewItem[] =>
    JSON.parse(localStorage.getItem(reviewKey()) ?? '[]') as LegacyRetryReviewItem[];

  const prepare = async (candidate = item()) => {
    const quarantine = h.service as unknown as {
      quarantineLegacyRetryItem(item: RetryQueueItem, reason: string): boolean;
    };
    expect(quarantine.quarantineLegacyRetryItem(candidate, 'remote-newer')).toBe(true);
    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();
    const token = await h.service.markLegacyReviewExported({
      snapshot: snapshot!,
      packageJson: JSON.stringify({ version: 3, localState: { legacyRetryReview: storedRecords() } }),
    });
    expect(token).not.toBeNull();
    const [entry] = await h.service.getLegacyReviewEntries();
    return { candidate, entry };
  };

  function setRemoteMissing(receiptConsumed = false): void {
    h.handler.reconcileLegacyBlackBoxReview = vi.fn(async () => ({
      status: 'missing', receiptConsumed,
    } as const));
  }

  function setRemoteDivergent(receiptConsumed = false): void {
    h.handler.reconcileLegacyBlackBoxReview = vi.fn(async () => ({
      status: 'divergent', receiptConsumed, reason: 'remote-version-divergent',
    } as const));
  }

  it('restores a missing remote row as one new durable operation and keeps the source evidence byte-for-byte', async () => {
    const { candidate, entry } = await prepare();
    const before = localStorage.getItem(reviewKey());
    setRemoteMissing(true);

    const result = await h.service.restoreLegacyBlackBoxReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result).toMatchObject({ status: 'restore-queued', queued: true, reviewMarked: true });
    const [queued] = h.service.getItems();
    expect(queued).toMatchObject({
      type: 'blackbox', operation: 'upsert', sourceUserId: 'test-user',
      operationId: result.newOperationId,
      data: {
        id: (candidate.data as { id: string }).id,
        userId: 'test-user', content: '本地保留的完整速记内容',
        clientOperationId: result.newOperationId, syncStatus: 'pending',
      },
    });
    expect(queued!.id).not.toBe(candidate.id);
    expect(queued!.operationId).not.toBe(candidate.operationId);
    expect((queued!.data as { updatedAt: string }).updatedAt).not.toBe('2020-01-01T00:00:00.000Z');
    expect(localStorage.getItem(reviewKey())).toBe(before);
    expect(h.service.getLegacyReviewArchive()).toEqual([
      expect.objectContaining({ operationId: candidate.operationId, replacementOperationId: result.newOperationId }),
    ]);
  });

  it.each([false, true])(
    'reports remote divergence as actionable and restores a new operation only on explicit request (receiptConsumed=%s)',
    async (receiptConsumed) => {
      const { candidate, entry } = await prepare();
      const before = localStorage.getItem(reviewKey());
      setRemoteDivergent(receiptConsumed);

      const checked = await h.service.recoverLegacyBlackBoxReview({
        operationId: entry.item.operationId,
        evidenceDigest: entry.evidenceDigest,
      });

      expect(checked).toMatchObject({
        status: 'remote-divergent',
        receiptConsumed,
        reason: 'remote-version-divergent',
      });
      expect(h.service.getItems()).toEqual([]);
      expect(localStorage.getItem(reviewKey())).toBe(before);

      const restored = await h.service.restoreLegacyBlackBoxReview({
        operationId: entry.item.operationId,
        evidenceDigest: entry.evidenceDigest,
      });

      expect(restored).toMatchObject({
        status: 'restore-queued', queued: true, reviewMarked: true,
      });
      expect(h.service.getItems()).toHaveLength(1);
      expect(h.service.getItems()[0]).toMatchObject({
        type: 'blackbox', operation: 'upsert', sourceUserId: 'test-user',
        operationId: restored.newOperationId,
        data: {
          id: (candidate.data as { id: string }).id,
          userId: 'test-user', content: '本地保留的完整速记内容',
          clientOperationId: restored.newOperationId, syncStatus: 'pending',
        },
      });
      expect(localStorage.getItem(reviewKey())).toBe(before);
      expect(h.service.getLegacyReviewArchive()).toEqual([
        expect.objectContaining({
          operationId: candidate.operationId,
          replacementOperationId: restored.newOperationId,
          reason: 'restored-as-new',
        }),
      ]);
    },
  );

  it('does not restore or queue when the remote state is still unknown', async () => {
    const { entry } = await prepare();
    h.handler.reconcileLegacyBlackBoxReview = vi.fn(async () => ({
      status: 'unknown', reason: 'remote-row-read-failed',
    } as const));

    const result = await h.service.restoreLegacyBlackBoxReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result.status).toBe('unknown');
    expect(result.queued).not.toBe(true);
    expect(h.service.getItems()).toEqual([]);
    expect(h.service.getLegacyReviewArchive()).toEqual([]);
  });

  it('does not leave an unpersisted in-memory restore or archive source evidence when persistence returns false', async () => {
    const { entry } = await prepare();
    const before = localStorage.getItem(reviewKey());
    setRemoteMissing();
    vi.spyOn(h.service, 'persistNow').mockResolvedValue(false);

    const result = await h.service.restoreLegacyBlackBoxReview({
      operationId: entry.item.operationId, evidenceDigest: entry.evidenceDigest,
    });

    expect(result.status).toBe('persistence-failed');
    expect(result.queued).not.toBe(true);
    expect(h.service.getItems()).toEqual([]);
    expect(h.service.getLegacyReviewArchive()).toEqual([]);
    expect(localStorage.getItem(reviewKey())).toBe(before);
  });

  it('reports unknown durability and rolls back the in-memory queue when persistence throws', async () => {
    const { entry } = await prepare();
    const before = localStorage.getItem(reviewKey());
    setRemoteMissing();
    vi.spyOn(h.service, 'persistNow').mockRejectedValue(new Error('storage transaction interrupted'));

    const result = await h.service.restoreLegacyBlackBoxReview({
      operationId: entry.item.operationId, evidenceDigest: entry.evidenceDigest,
    });

    expect(result.status).toBe('persistence-unknown');
    expect(result.queued).not.toBe(true);
    expect(h.service.getItems()).toEqual([]);
    expect(h.service.getLegacyReviewArchive()).toEqual([]);
    expect(localStorage.getItem(reviewKey())).toBe(before);
  });
});
