import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createTask } from './retry-queue-test-data.spec-helpers';
import type { LegacyRetryReviewItem, RetryQueueItem } from './retry-queue.types';

const reviewKey = (owner = 'test-user') => `nanoflow.retry-queue.legacy-review.${owner}`;
const archiveKey = (owner = 'test-user') => `nanoflow.retry-queue.legacy-review-archive.${owner}`;

describe('legacy task upsert recovery', () => {
  let h: RetryQueueServiceSpecHarness;

  beforeEach(() => {
    h = createRetryQueueServiceSpecHarness();
  });

  afterEach(async () => {
    await h.teardown();
  });

  const access = () => h.service as unknown as {
    quarantineLegacyRetryItem(item: RetryQueueItem, reason: string): boolean;
  };

  const item = (overrides: Partial<RetryQueueItem> = {}): RetryQueueItem => ({
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: createTask(crypto.randomUUID()),
    sourceUserId: 'test-user',
    projectId: crypto.randomUUID(),
    retryCount: 0,
    createdAt: 1,
    ...overrides,
  });

  const storedRecords = (): LegacyRetryReviewItem[] =>
    JSON.parse(localStorage.getItem(reviewKey()) ?? '[]') as LegacyRetryReviewItem[];

  const archiveMarks = (): Array<{ evidenceDigest: string; reason: string }> => {
    const raw = localStorage.getItem(archiveKey());
    return raw ? JSON.parse(raw).marks as Array<{ evidenceDigest: string; reason: string }> : [];
  };

  const prepare = async (candidate = item()) => {
    expect(access().quarantineLegacyRetryItem(candidate, 'expired-on-load')).toBe(true);
    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();
    const token = await h.service.markLegacyReviewExported({
      snapshot: snapshot!,
      packageJson: JSON.stringify({
        version: 3,
        localState: { legacyRetryReview: storedRecords() },
      }),
    });
    expect(token).not.toBeNull();
    const [entry] = await h.service.getLegacyReviewEntries();
    return { candidate, entry };
  };

  it('refuses recovery before an export permission exists', async () => {
    const candidate = item();
    expect(access().quarantineLegacyRetryItem(candidate, 'expired-on-load')).toBe(true);
    const [entry] = await h.service.getLegacyReviewEntries();

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result).toMatchObject({
      status: 'not-exported',
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });
    expect(h.service.length).toBe(0);
    expect(h.service.legacyReviewCount()).toBe(1);
  });

  it('requires an explicit task-upsert reconcile capability', async () => {
    const { entry } = await prepare();

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result.status).toBe('handler-unavailable');
    expect(h.service.length).toBe(0);
    expect(h.service.legacyReviewCount()).toBe(1);
  });

  it('keeps unknown reconciliation as unknown and never replays it', async () => {
    const { entry } = await prepare();
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => ({ status: 'unknown', reason: 'server-unavailable' } as const));

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result).toMatchObject({ status: 'unknown', reason: 'server-unavailable' });
    expect(h.service.length).toBe(0);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
    expect(h.service.legacyReviewCount()).toBe(1);
  });

  it('records settled evidence without deleting the original quarantine bytes', async () => {
    const { candidate, entry } = await prepare();
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => ({ status: 'settled', reason: 'remote-payload-match' } as const));

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result).toMatchObject({
      status: 'settled',
      taskId: candidate.data.id,
      reviewMarked: true,
    });
    expect(h.service.length).toBe(0);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
    expect(storedRecords()).toHaveLength(1);
    expect(storedRecords()[0].item.operationId).toBe(candidate.operationId);
    expect(archiveMarks()).toContainEqual(expect.objectContaining({
      evidenceDigest: entry.evidenceDigest,
      reason: 'reconciled-settled',
    }));
    expect(await h.service.getLegacyReviewEntries()).toEqual([]);
  });

  it('durably restores the same queue id, task id and operationId for replay without claiming settled', async () => {
    const { candidate, entry } = await prepare();
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => ({ status: 'replay', reason: 'remote-row-absent' } as const));
    vi.spyOn(h.service, 'persistNow').mockResolvedValue(true);

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result).toMatchObject({
      status: 'replay-queued',
      queued: true,
      reviewMarked: true,
      taskId: candidate.data.id,
    });
    expect(h.service.getItems()).toEqual([
      expect.objectContaining({
        id: candidate.id,
        operationId: candidate.operationId,
        data: expect.objectContaining({ id: candidate.data.id }),
        sourceUserId: 'test-user',
        retryCount: 0,
      }),
    ]);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
    expect(storedRecords()).toHaveLength(1);
    expect(storedRecords()[0].item.id).toBe(candidate.id);
    expect(archiveMarks()).toContainEqual(expect.objectContaining({
      evidenceDigest: entry.evidenceDigest,
      reason: 'replay-queued',
    }));
    expect(await h.service.getLegacyReviewEntries()).toEqual([]);
  });

  it('does not claim replay if durable enqueue cannot be confirmed', async () => {
    const { entry } = await prepare();
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => ({ status: 'replay' } as const));
    vi.spyOn(h.service, 'persistNow').mockResolvedValue(false);

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result).toMatchObject({ status: 'persistence-failed' });
    expect(h.service.length).toBe(0);
    expect(h.service.legacyReviewCount()).toBe(1);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
  });

  it('rejects a same-operationId queue item whose full payload differs', async () => {
    const candidate = item();
    const existing = item({
      id: crypto.randomUUID(),
      operationId: candidate.operationId,
      data: { ...candidate.data, content: 'different payload' },
      projectId: candidate.projectId,
    });
    await h.service.addDurably(
      'task', 'upsert', existing.data, existing.projectId,
      'test-user', undefined, existing.writeIntent, undefined, existing.operationId,
    );
    const { entry } = await prepare(candidate);
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => ({ status: 'replay' } as const));

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result.status).toBe('identity-conflict');
    expect(h.service.getItems()).toHaveLength(1);
    expect(h.service.getItems()[0].data).toMatchObject({ content: 'different payload' });
    expect(storedRecords()).toHaveLength(1);
    expect(h.service.legacyReviewCount()).toBe(1);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
  });

  it('does not write a settlement mark after the original digest changes', async () => {
    const { entry } = await prepare();
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => {
      const records = storedRecords();
      records[0].retainedVersions = [{ ...records[0], reason: 'evidence-appended-during-reconcile' }];
      localStorage.setItem(reviewKey(), JSON.stringify(records));
      return { status: 'settled' } as const;
    });

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result).toMatchObject({ status: 'settled', reviewMarked: false });
    expect(archiveMarks()).toEqual([]);
    expect(h.service.legacyReviewCount()).toBe(1);
    expect(h.service.length).toBe(0);
  });

  it('does not overwrite a newer queue identity for the same task', async () => {
    const candidate = item();
    const existing = item({
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      data: candidate.data,
      projectId: candidate.projectId,
    });
    await h.service.addDurably(
      'task', 'upsert', existing.data, existing.projectId,
      'test-user', undefined, existing.writeIntent, undefined, existing.operationId,
    );
    const { entry } = await prepare(candidate);
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => ({ status: 'replay' } as const));

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result.status).toBe('identity-conflict');
    expect(h.service.getItems()).toHaveLength(1);
    expect(h.service.getItems()[0].operationId).toBe(existing.operationId);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
  });

  it('rejects a changed auth fence during reconciliation even when the owner id is unchanged', async () => {
    const { entry } = await prepare();
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => {
      h.authServiceMock.captureAuthIdentityFence.mockReturnValue('changed-fence');
      return { status: 'replay' } as const;
    });

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result.status).toBe('owner-changed');
    expect(h.service.length).toBe(0);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
  });

  it('fails closed when the writer lease cannot be acquired', async () => {
    const { entry } = await prepare();
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => ({ status: 'replay' } as const));
    h.syncWriterLeaseMock.isFeatureEnabled.mockReturnValue(true);
    h.syncWriterLeaseMock.requestLease.mockResolvedValue({
      tabId: 'tab-memory',
      lockName: 'nanoflow-sync:test:test-user:__global__',
      mode: 'memory-only' as const,
      release: h.releaseLeaseMock,
    });

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result.status).toBe('lease-unavailable');
    expect(h.service.length).toBe(0);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
  });

  it('does not enqueue after the owner fence changes during reconciliation', async () => {
    const { entry } = await prepare();
    h.handler.reconcileLegacyTaskUpsertReview = vi.fn(async () => {
      h.authServiceMock.currentUserId.mockReturnValue('other-user');
      return { status: 'replay' } as const;
    });

    const result = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: entry.evidenceDigest,
    });

    expect(result.status).toBe('owner-changed');
    expect(h.service.length).toBe(0);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
  });

  it('rejects stale digests and non-task-upsert records before invoking the handler', async () => {
    const { entry } = await prepare();
    const capability = vi.fn(async () => ({ status: 'replay' as const }));
    h.handler.reconcileLegacyTaskUpsertReview = capability;

    const stale = await h.service.recoverLegacyTaskUpsertReview({
      operationId: entry.item.operationId,
      evidenceDigest: `sha256:${'0'.repeat(64)}`,
    });
    expect(stale.status).toBe('evidence-changed');
    expect(capability).not.toHaveBeenCalled();

    const deleteItem = item({ operation: 'delete' });
    expect(access().quarantineLegacyRetryItem(deleteItem, 'expired-on-load')).toBe(true);
    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    await h.service.markLegacyReviewExported({
      snapshot: snapshot!,
      packageJson: JSON.stringify({
        version: 3,
        localState: { legacyRetryReview: storedRecords() },
      }),
    });
    const deletedEntry = (await h.service.getLegacyReviewEntries()).find(
      candidate => candidate.item.id === deleteItem.id,
    );
    expect(deletedEntry).toBeTruthy();
    const unsupported = await h.service.recoverLegacyTaskUpsertReview({
      operationId: deletedEntry!.item.operationId,
      evidenceDigest: deletedEntry!.evidenceDigest,
    });
    expect(unsupported.status).toBe('unsupported');
    expect(h.service.length).toBe(0);
    expect(capability).toHaveBeenCalledTimes(0);
  });
});

