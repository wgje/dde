import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createBlackBoxEntry, createTask } from './retry-queue-test-data.spec-helpers';
import type { RetryQueueItem, LegacyRetryReviewItem } from './retry-queue.types';
import { mergeLegacyRetryReviewItems, parseLegacyRetryReviewItems } from '../../../../services/legacy-retry-review-backup.helpers';

describe('legacy review evidence preservation', () => {
  let h: RetryQueueServiceSpecHarness;
  beforeEach(() => { h = createRetryQueueServiceSpecHarness(); });
  afterEach(async () => { await h.teardown(); });
  const access = () => h.service as unknown as {
    quarantineLegacyRetryItem(item: RetryQueueItem, reason: string): boolean;
    persistTerminalRetryEvidence(item: RetryQueueItem, reason: string): Promise<boolean>;
    extractLoadableLocalStorageItems(items: RetryQueueItem[]): RetryQueueItem[];
    hasUnknownOwnerLegacyReview(): boolean;
    getLegacyReviewItems(): Array<LegacyRetryReviewItem & { retainedVersions?: LegacyRetryReviewItem[] }>;
  };
  const item = (id: string): RetryQueueItem => ({ id, operationId: crypto.randomUUID(), type: 'task', operation: 'upsert', data: createTask(id), sourceUserId: 'test-user', projectId: crypto.randomUUID(), retryCount: 0, createdAt: 1 });

  it('different items are preserved once, identical retries do not replace evidence or log another isolation', () => {
    const a = item('a'); const b = item('b');
    expect(access().quarantineLegacyRetryItem(a, 'missing write intent')).toBe(true);
    expect(access().quarantineLegacyRetryItem(b, 'missing write intent')).toBe(true);
    const first = JSON.stringify(access().getLegacyReviewItems());
    expect(access().quarantineLegacyRetryItem(a, 'missing write intent')).toBe(true);
    expect(JSON.stringify(access().getLegacyReviewItems())).toBe(first);
    expect(h.loggerCategory.warn.mock.calls.filter(c => c[0] === '检测到需人工确认的 legacy retry 项，已隔离保留')).toHaveLength(2);
  });

  it('same queue id with another operation or payload preserves original IDs and every inspectable/exportable version', () => {
    const a = item('same-id'); access().quarantineLegacyRetryItem(a, 'legacy');
    const b = { ...a, operationId: crypto.randomUUID(), data: { ...a.data, content: 'new content' } } as RetryQueueItem;
    access().quarantineLegacyRetryItem(b, 'legacy');
    const c = { ...b, data: { ...b.data, content: 'another content' } } as RetryQueueItem;
    access().quarantineLegacyRetryItem(c, 'legacy');
    access().quarantineLegacyRetryItem(b, 'legacy');
    const records = access().getLegacyReviewItems();
    expect(records).toHaveLength(1);
    expect(records[0].item).toEqual(a);
    expect(records[0].retainedVersions?.map(v => v.item)).toEqual([b, c]);
    expect(parseLegacyRetryReviewItems(records, 'test-user')[0]['retainedVersions']).toEqual(records[0].retainedVersions);
  });

  it('round-trips later evidence with another entity and project without authorizing active replay', () => {
    const original = item('historical-container');
    const later = { ...original, operationId: crypto.randomUUID(), projectId: 'another-project',
      data: { ...original.data, id: 'another-task', content: 'later evidence' } } as RetryQueueItem;
    expect(access().quarantineLegacyRetryItem(original, 'legacy')).toBe(true);
    expect(access().quarantineLegacyRetryItem(later, 'legacy')).toBe(true);
    const records = access().getLegacyReviewItems();
    const bytes = JSON.stringify(records);
    const parsed = parseLegacyRetryReviewItems(JSON.parse(bytes), 'test-user');
    const restored = mergeLegacyRetryReviewItems([], parsed, 'test-user');
    expect(restored[0].item).toEqual(original);
    expect(restored[0]['retainedVersions']).toEqual(records[0].retainedVersions);
    expect(mergeLegacyRetryReviewItems(restored, parsed, 'test-user')).toEqual(restored);
    expect(JSON.stringify(access().getLegacyReviewItems())).toBe(bytes);
    expect(h.service.length).toBe(0);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
  });

  it('isolation storage failure retains pre-existing evidence and does not report successful quarantine', () => {
    const a = item('storage-held'); access().quarantineLegacyRetryItem(a, 'legacy');
    const key = 'nanoflow.retry-queue.legacy-review.test-user';
    const before = localStorage.getItem(key);
    const original = localStorage.setItem.bind(localStorage);
    localStorage.setItem = () => { throw new Error('quota'); };
    try {
      expect(access().quarantineLegacyRetryItem({ ...a, operationId: crypto.randomUUID() }, 'legacy')).toBe(false);
      expect(localStorage.getItem(key)).toBe(before);
    } finally { localStorage.setItem = original; }
  });

  it('refuses a digest for evidence a JSON mirror would silently rewrite', () => {
    const accessDigest = () => h.service as unknown as {
      computeLegacyReviewDigest(record: LegacyRetryReviewItem): string;
    };
    const record = (data: unknown): LegacyRetryReviewItem => ({
      item: {
        id: 'evidence-map',
        operationId: crypto.randomUUID(),
        type: 'task',
        operation: 'upsert',
        data: data as RetryQueueItem['data'],
        sourceUserId: 'test-user',
        projectId: 'project-a',
        retryCount: 0,
        createdAt: 1,
      },
      reason: 'legacy',
      quarantinedAt: '2026-12-15T00:00:00.000Z',
      ownerUserId: 'test-user',
    });

    expect(accessDigest().computeLegacyReviewDigest(record({ id: 't1', title: 'plain' }))).toMatch(/^sha256:/);
    // Map/Set/Date payloads collapse to "{}" in JSON: no digest may authorize archive.
    expect(accessDigest().computeLegacyReviewDigest(record({ id: 't1', meta: new Map([['a', 1]]) }))).toBe('');
    expect(accessDigest().computeLegacyReviewDigest(record({ id: 't1', meta: new Set(['a']) }))).toBe('');
    expect(accessDigest().computeLegacyReviewDigest(record({ id: 't1', createdAt: new Date(0) }))).toBe('');
  });

  it('silent storage loss after the write is not reported as a successful quarantine', () => {
    const a = item('silent-loss');
    const key = 'nanoflow.retry-queue.legacy-review.test-user';
    const originalSet = localStorage.setItem.bind(localStorage);
    // The write is accepted by the API but never lands: quota eviction or a storage
    // shim that drops the value must not authorize dropping the active queue row.
    localStorage.setItem = () => undefined;
    try {
      expect(access().quarantineLegacyRetryItem(a, 'legacy')).toBe(false);
      expect(localStorage.getItem(key)).toBeNull();
    } finally {
      localStorage.setItem = originalSet;
    }
    expect(h.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledOnce();
    expect(h.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        tags: expect.objectContaining({
          operation: 'retry-queue.persist',
          stage: 'terminal-evidence',
          reason: 'readback-mismatch',
          entityType: 'task',
        }),
      }),
    );
  });

  it('captures a terminal-evidence quota failure once without changing the retained queue result', async () => {
    const a = item('terminal-quota');
    const originalSet = localStorage.setItem.bind(localStorage);
    const quotaError = Object.assign(new Error('quota exhausted'), { name: 'QuotaExceededError' });
    h.sentryLazyLoaderMock.captureMessage.mockImplementationOnce(() => {
      throw new Error('telemetry unavailable');
    });
    localStorage.setItem = (() => { throw quotaError; }) as typeof localStorage.setItem;
    try {
      await expect(access().persistTerminalRetryEvidence(a, 'permanent-failure')).resolves.toBe(false);
    } finally {
      localStorage.setItem = originalSet;
    }
    expect(h.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledOnce();
    expect(h.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        tags: expect.objectContaining({
          operation: 'retry-queue.persist',
          stage: 'terminal-evidence',
          reason: 'quota-exceeded',
          entityType: 'task',
        }),
      }),
    );
  });

  it('captures a current-owner Black Box terminal-evidence persistence failure', async () => {
    const a = item('terminal-blackbox-failure');
    a.type = 'blackbox';
    a.data = createBlackBoxEntry('terminal-blackbox-failure', { syncStatus: 'pending' }) as unknown as RetryQueueItem['data'];
    h.blackBoxSyncMock.markEntrySyncConflict.mockRejectedValueOnce(new Error('local conflict write failed'));

    await expect(access().persistTerminalRetryEvidence(a, 'permanent-failure')).resolves.toBe(false);

    expect(h.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledOnce();
    expect(h.sentryLazyLoaderMock.captureMessage).toHaveBeenCalledWith(
      'Local durable mutation failed',
      expect.objectContaining({
        tags: expect.objectContaining({
          operation: 'retry-queue.persist',
          stage: 'terminal-evidence',
          reason: 'storage-failed',
          entityType: 'blackbox',
        }),
      }),
    );
  });

  it('keeps a stale-owner Black Box terminal-evidence failure local-only', async () => {
    const a = item('terminal-blackbox-stale');
    a.type = 'blackbox';
    a.data = createBlackBoxEntry('terminal-blackbox-stale', { syncStatus: 'pending' }) as unknown as RetryQueueItem['data'];
    let rejectWrite!: (reason?: unknown) => void;
    h.blackBoxSyncMock.markEntrySyncConflict.mockReturnValueOnce(new Promise<void>((_resolve, reject) => {
      rejectWrite = reject;
    }));

    const pending = access().persistTerminalRetryEvidence(a, 'permanent-failure');
    await vi.waitFor(() => expect(h.blackBoxSyncMock.markEntrySyncConflict).toHaveBeenCalledOnce());
    h.authServiceMock.currentUserId.mockReturnValue('replacement-owner');
    rejectWrite(new Error('late local conflict write failed'));

    await expect(pending).resolves.toBe(false);
    expect(h.sentryLazyLoaderMock.captureMessage).not.toHaveBeenCalled();
    expect(h.loggerCategory.warn).toHaveBeenCalledWith(
      '黑匣子终止态重试项本地 conflict 修复失败',
      expect.objectContaining({ reason: 'permanent-failure' }),
    );
  });

  it('a readback that cannot see the written evidence keeps the quarantine unconfirmed', () => {
    const a = item('overwritten');
    const originalGet = localStorage.getItem.bind(localStorage);
    const originalSet = localStorage.setItem.bind(localStorage);
    let overwritten = false;
    localStorage.setItem = (key: string, value: string) => {
      originalSet(key, value);
      overwritten = true;
    };
    localStorage.getItem = (key: string) => (overwritten ? JSON.stringify([]) : originalGet(key));
    try {
      expect(access().quarantineLegacyRetryItem(a, 'legacy')).toBe(false);
    } finally {
      localStorage.setItem = originalSet;
      localStorage.getItem = originalGet;
    }
  });

  it('identical evidence retries Black Box local conflict repair after the first repair failed', async () => {
    const a = item('blackbox-repair');
    a.type = 'blackbox';
    a.data = { ...a.data, userId: 'test-user' } as typeof a.data;
    h.blackBoxSyncMock.markEntrySyncConflict.mockRejectedValueOnce(new Error('local failure')).mockResolvedValue(undefined);
    access().quarantineLegacyRetryItem(a, 'legacy');
    await Promise.resolve();
    access().quarantineLegacyRetryItem(a, 'legacy');
    expect(h.blackBoxSyncMock.markEntrySyncConflict).toHaveBeenCalledTimes(2);
    expect(access().getLegacyReviewItems()).toHaveLength(1);
  });

  it('same payload with another reason retains both explanations', () => {
    const a = item('changed-reason');
    access().quarantineLegacyRetryItem(a, 'owner unknown');
    access().quarantineLegacyRetryItem(a, 'write intent unknown');
    expect(access().getLegacyReviewItems()[0].reason).toBe('owner unknown');
    expect(access().getLegacyReviewItems()[0].retainedVersions?.[0].reason).toBe('write intent unknown');
  });

  it('runner quarantines separate legacy items once and does not replay or re-isolate them on the second drain', async () => {
    h.setOnline(true);
    h.service.add('task', 'upsert', createTask('runner-a'), 'project-a', 'test-user');
    h.service.add('task', 'upsert', createTask('runner-b'), 'project-a', 'test-user');
    await h.service.processQueue(undefined, true);
    expect(h.service.length).toBe(0);
    expect(access().getLegacyReviewItems()).toHaveLength(2);
    const first = JSON.stringify(access().getLegacyReviewItems());
    await h.service.processQueue(undefined, true);
    expect(JSON.stringify(access().getLegacyReviewItems())).toBe(first);
    expect(h.handler.pushTask).not.toHaveBeenCalled();
    expect(h.loggerCategory.warn.mock.calls.filter(c => c[0] === '检测到需人工确认的 legacy retry 项，已隔离保留')).toHaveLength(2);
  });

  it('surfaces expired mirror entries through persistent review without a startup notification', () => {
    const expired = { ...item('expired-mirror'), writeIntent: 'task_full_upsert' as const };
    expect(access().extractLoadableLocalStorageItems([expired])).toEqual([]);
    expect(h.service.legacyReviewCount()).toBe(1);
    const evidence = access().getLegacyReviewItems();
    expect(evidence).toEqual([expect.objectContaining({ item: expired, reason: 'expired-on-load' })]);

    expect(access().extractLoadableLocalStorageItems([expired])).toEqual([]);
    expect(access().getLegacyReviewItems()).toEqual(evidence);
    expect(h.toastMock.warning).not.toHaveBeenCalled();
    expect(h.handler.pushTask).not.toHaveBeenCalled();
  });

  it('keeps expired and exhausted background retries available for review without interrupting the user', async () => {
    for (const reason of ['expired', 'max-retries']) {
      const terminal = item(reason);
      expect(await access().persistTerminalRetryEvidence(terminal, reason)).toBe(true);
      expect(access().getLegacyReviewItems()).toContainEqual(expect.objectContaining({ item: terminal, reason }));
    }
    expect(h.service.legacyReviewCount()).toBe(2);
    expect(h.toastMock.warning).not.toHaveBeenCalled();
  });

  it('settles an exhausted retry to review once without a misleading network error', async () => {
    const { service, handler, toastMock } = h;
    const task = createTask('exhausted-background-retry');
    service.add('task', 'upsert', task, 'project-a', 'test-user', undefined, 'task_full_upsert');
    const [queued] = service.getItems();
    const { MAX_RETRIES } = service as unknown as { MAX_RETRIES: number };
    queued.retryCount = MAX_RETRIES - 1;
    vi.mocked(handler.pushTask).mockResolvedValueOnce(false);
    h.setOnline(true);

    await service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
    expect(service.getItems()).toEqual([]);
    expect(service.legacyReviewCount()).toBe(1);
    const evidence = access().getLegacyReviewItems();
    expect(evidence).toEqual([expect.objectContaining({
      item: expect.objectContaining({ operationId: queued.operationId, data: task }),
      reason: 'max-retries',
    })]);

    await service.processQueueSlice({ maxItems: 1, maxDurationMs: 1000 });
    expect(access().getLegacyReviewItems()).toEqual(evidence);
    expect(handler.pushTask).toHaveBeenCalledTimes(1);
    expect(toastMock.warning).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('unknown-owner evidence exposes only existence, never joins current owner contents', () => {
    const a = item('unknown'); delete a.sourceUserId;
    access().quarantineLegacyRetryItem(a, 'no owner');
    expect(access().hasUnknownOwnerLegacyReview()).toBe(true);
    expect(access().getLegacyReviewItems()).toEqual([]);
    expect(h.service.legacyReviewCount()).toBe(0);
  });
});