import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createTask } from './retry-queue-test-data.spec-helpers';
import { parseLegacyRetryReviewStorageValue } from '../../../../services/legacy-retry-review-backup.helpers';
import type { LegacyRetryReviewExportSnapshot, LegacyRetryReviewItem, RetryQueueItem } from './retry-queue.types';

const reviewKey = (owner: string) => `nanoflow.retry-queue.legacy-review.${owner}`;
const exportKey = (owner: string) => `nanoflow.retry-queue.legacy-review-export.${owner}`;
const archiveKey = (owner: string) => `nanoflow.retry-queue.legacy-review-archive.${owner}`;

describe('legacy review export-guarded non-destructive archive', () => {
  let h: RetryQueueServiceSpecHarness;
  beforeEach(() => { h = createRetryQueueServiceSpecHarness(); });
  afterEach(async () => { await h.teardown(); });

  const access = () => h.service as unknown as {
    quarantineLegacyRetryItem(item: RetryQueueItem, reason: string): boolean;
  };

  const item = (id: string, sourceUserId: string | undefined = 'test-user'): RetryQueueItem => ({
    id,
    operationId: crypto.randomUUID(),
    type: 'task',
    operation: 'upsert',
    data: createTask(id),
    sourceUserId,
    projectId: crypto.randomUUID(),
    retryCount: 0,
    createdAt: 1,
  });

  const storedReviewRecords = (owner = 'test-user'): LegacyRetryReviewItem[] =>
    JSON.parse(localStorage.getItem(reviewKey(owner)) ?? '[]') as LegacyRetryReviewItem[];

  const reviewRaw = (owner = 'test-user'): string => localStorage.getItem(reviewKey(owner)) ?? '';

  const packageJson = (records: unknown[]): string => JSON.stringify({
    version: 3,
    localState: { legacyRetryReview: records },
  });

  const registerFromCurrentBlob = async (
    snapshot: LegacyRetryReviewExportSnapshot,
  ) => h.service.markLegacyReviewExported({
    snapshot,
    packageJson: packageJson(storedReviewRecords(snapshot.ownerUserId)),
  });

  const exportAndArchive = async (operationId: string) => {
    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();
    const token = await registerFromCurrentBlob(snapshot!);
    expect(token).not.toBeNull();
    const [entry] = await h.service.getLegacyReviewEntries();
    expect(entry.item.operationId).toBe(operationId);
    return { token: token!, entry, snapshot: snapshot! };
  };

  it('refuses to archive evidence that was never registered from a verified export', async () => {
    access().quarantineLegacyRetryItem(item('never-exported'), 'legacy');
    const [entry] = await h.service.getLegacyReviewEntries();
    expect(entry.evidenceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);

    const result = await h.service.archiveLegacyReviewItem(entry.item.operationId, entry.evidenceDigest);
    expect(result).toMatchObject({ archived: false, reason: 'not-exported', operationId: entry.item.operationId });
    expect(h.service.getLegacyReviewItems()).toHaveLength(1);
    expect(h.service.legacyReviewCount()).toBe(1);
  });

  it('registers only evidence actually present in the exported blob', async () => {
    const first = item('blob-a');
    const second = item('blob-b');
    access().quarantineLegacyRetryItem(first, 'legacy');
    access().quarantineLegacyRetryItem(second, 'legacy');

    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();
    const blob = packageJson(storedReviewRecords());
    const token = await h.service.markLegacyReviewExported({ snapshot: snapshot!, packageJson: blob });
    expect(token).not.toBeNull();
    expect(token!.itemCount).toBe(2);

    const entries = await h.service.getLegacyReviewEntries();
    expect([...token!.digests].sort()).toEqual(entries.map(entry => entry.evidenceDigest).sort());
  });

  it('matches the digests the real backup reader produces from stored bytes', async () => {
    access().quarantineLegacyRetryItem(item('reader-parsed'), 'legacy');
    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();

    const parsedByReader = parseLegacyRetryReviewStorageValue(reviewRaw(), 'test-user');
    const token = await h.service.markLegacyReviewExported({
      snapshot: snapshot!,
      packageJson: packageJson(parsedByReader),
    });

    expect(token).not.toBeNull();
    expect(token!.itemCount).toBe(1);
    const [entry] = await h.service.getLegacyReviewEntries();
    expect(token!.digests).toEqual([entry.evidenceDigest]);
  });
  it('does not bless records appended after the blob was built', async () => {
    const exported = item('exported-before-append');
    access().quarantineLegacyRetryItem(exported, 'legacy');

    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();
    const blob = packageJson(storedReviewRecords());

    const late = item('appended-after-blob');
    access().quarantineLegacyRetryItem(late, 'legacy');
    expect(storedReviewRecords()).toHaveLength(2);

    const token = await h.service.markLegacyReviewExported({ snapshot: snapshot!, packageJson: blob });
    expect(token).not.toBeNull();
    expect(token!.itemCount).toBe(1);

    const lateResult = await h.service.archiveLegacyReviewItem(late.operationId, await digestOf(late.id));
    expect(lateResult).toMatchObject({ archived: false, reason: 'not-exported' });

    const exportedEntry = (await h.service.getLegacyReviewEntries())
      .find(entry => entry.item.id === exported.id);
    expect(exportedEntry).toBeTruthy();
    expect(await h.service.archiveLegacyReviewItem(exportedEntry!.item.operationId, exportedEntry!.evidenceDigest))
      .toMatchObject({ archived: true });
    expect(h.service.legacyReviewCount()).toBe(1);
  });

  it('refuses registration when the blob is missing the pre-export snapshot evidence', async () => {
    access().quarantineLegacyRetryItem(item('snapshot-only'), 'legacy');
    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();

    const token = await h.service.markLegacyReviewExported({
      snapshot: snapshot!,
      packageJson: packageJson([]),
    });
    expect(token).toBeNull();
    expect(h.service.getLegacyReviewExportState()).toBeNull();
  });

  it('refuses registration when the snapshot belongs to another owner', async () => {
    access().quarantineLegacyRetryItem(item('owner-bound'), 'legacy');
    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();
    const ownerB = { ...snapshot!, ownerUserId: 'other-user' };

    expect(await h.service.markLegacyReviewExported({
      snapshot: ownerB,
      packageJson: packageJson(storedReviewRecords()),
    })).toBeNull();
  });

  it('archives without rewriting the original review bytes and keeps later appends active', async () => {
    const first = item('kept-bytes');
    access().quarantineLegacyRetryItem(first, 'legacy');
    const { entry } = await exportAndArchive(first.operationId);
    expect(entry.item.id).toBe(first.id);

    const rawBefore = reviewRaw();
    const result = await h.service.archiveLegacyReviewItem(entry.item.operationId, entry.evidenceDigest);
    expect(result).toMatchObject({ archived: true, reason: 'archived' });
    expect(reviewRaw()).toBe(rawBefore);
    expect(h.service.getLegacyReviewItems()).toHaveLength(1);
    expect(h.service.legacyReviewCount()).toBe(0);

    const archive = h.service.getLegacyReviewArchive();
    expect(archive).toHaveLength(1);
    expect(archive[0].evidenceDigest).toBe(entry.evidenceDigest);
    expect(archive[0].record.item).toEqual(entry.item);
    expect(JSON.parse(localStorage.getItem(archiveKey('test-user')) ?? '{}')).toMatchObject({ schemaVersion: 1 });
  });

  it('keeps a concurrently appended record active when archiving an earlier envelope', async () => {
    const first = item('concurrent-first');
    access().quarantineLegacyRetryItem(first, 'legacy');
    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();
    const token = await registerFromCurrentBlob(snapshot!);
    expect(token).not.toBeNull();

    // Simulate another tab appending directly to the review key after export.
    const late = item('concurrent-late');
    localStorage.setItem(reviewKey('test-user'), JSON.stringify([
      ...storedReviewRecords(),
      { item: late, reason: 'legacy', quarantinedAt: new Date().toISOString(), ownerUserId: 'test-user' },
    ]));

    const [target] = await h.service.getLegacyReviewEntries();
    expect(target.item.id).toBe(first.id);
    expect(await h.service.archiveLegacyReviewItem(target.item.operationId, target.evidenceDigest))
      .toMatchObject({ archived: true });

    const remaining = await h.service.getLegacyReviewEntries();
    expect(remaining.map(entry => entry.item.id)).toEqual([late.id]);
    expect(h.service.legacyReviewCount()).toBe(1);
    expect(storedReviewRecords()).toHaveLength(2);
  });

  it('refuses to archive when the envelope gained retained evidence after export', async () => {
    const first = item('changed-after-export');
    access().quarantineLegacyRetryItem(first, 'legacy');
    const { entry } = await exportAndArchive(first.operationId);
    // Re-export is irrelevant here: stale digest must not match the changed envelope.

    access().quarantineLegacyRetryItem(
      { ...first, operationId: crypto.randomUUID(), data: { ...first.data, content: 'unexported evidence' } } as RetryQueueItem,
      'legacy',
    );

    const result = await h.service.archiveLegacyReviewItem(entry.item.operationId, entry.evidenceDigest);
    expect(result).toMatchObject({ archived: false, reason: 'evidence-changed' });
    expect(h.service.getLegacyReviewItems()[0].retainedVersions).toHaveLength(1);
    expect(h.service.getLegacyReviewArchive()).toEqual([]);
  });

  it('fingerprints unknown deep record fields, not only retainedVersions', async () => {
    const first = item('deep-fields');
    access().quarantineLegacyRetryItem(first, 'legacy');
    const { entry } = await exportAndArchive(first.operationId);

    const stored = storedReviewRecords() as Array<LegacyRetryReviewItem & Record<string, unknown>>;
    stored[0]['operatorNote'] = 'changed after export';
    localStorage.setItem(reviewKey('test-user'), JSON.stringify(stored));

    const result = await h.service.archiveLegacyReviewItem(entry.item.operationId, entry.evidenceDigest);
    expect(result).toMatchObject({ archived: false, reason: 'evidence-changed' });
    expect(h.service.legacyReviewCount()).toBe(1);
  });

  it('treats retryCount as volatile when matching exported evidence', async () => {
    const first = item('volatile-retry-count');
    access().quarantineLegacyRetryItem(first, 'legacy');
    const { entry } = await exportAndArchive(first.operationId);

    const stored = storedReviewRecords();
    stored[0].item.retryCount = 9;
    localStorage.setItem(reviewKey('test-user'), JSON.stringify(stored));

    expect(await h.service.archiveLegacyReviewItem(entry.item.operationId, entry.evidenceDigest))
      .toMatchObject({ archived: true, reason: 'archived' });
  });

  it('is idempotent and keeps one archive mark', async () => {
    const first = item('idempotent');
    access().quarantineLegacyRetryItem(first, 'legacy');
    const { entry } = await exportAndArchive(first.operationId);

    const firstRun = await h.service.archiveLegacyReviewItem(entry.item.operationId, entry.evidenceDigest);
    const secondRun = await h.service.archiveLegacyReviewItem(entry.item.operationId, entry.evidenceDigest);
    expect(firstRun.archived).toBe(true);
    expect(secondRun).toMatchObject({ archived: true, reason: 'archived' });
    expect(secondRun.archivedAt).toBe(firstRun.archivedAt);
    expect(h.service.getLegacyReviewArchive()).toHaveLength(1);
    expect(h.service.legacyReviewCount()).toBe(0);
  });

  it('keeps owner buckets isolated across export and archive', async () => {
    access().quarantineLegacyRetryItem(item('owner-a'), 'legacy');
    h.authServiceMock.currentUserId.mockReturnValue('other-user');
    access().quarantineLegacyRetryItem(item('owner-b', 'other-user'), 'legacy');

    const snapshotB = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshotB?.ownerUserId).toBe('other-user');
    const tokenB = await h.service.markLegacyReviewExported({
      snapshot: snapshotB!,
      packageJson: packageJson(storedReviewRecords('other-user')),
    });
    expect(tokenB).not.toBeNull();

    const [entryB] = await h.service.getLegacyReviewEntries();
    expect(entryB.item.id).toBe('owner-b');
    expect(await h.service.archiveLegacyReviewItem(entryB.item.operationId, entryB.evidenceDigest))
      .toMatchObject({ archived: true });

    expect(storedReviewRecords('test-user')).toHaveLength(1);
    expect(h.service.legacyReviewCount()).toBe(0);

    h.authServiceMock.currentUserId.mockReturnValue('test-user');
    h.service.refreshLegacyReviewCount();
    expect(h.service.legacyReviewCount()).toBe(1);
    expect(h.service.getLegacyReviewExportState()).toBeNull();
    expect(localStorage.getItem(archiveKey('test-user'))).toBeNull();
  });

  it('never exposes or archives unknown-owner evidence', async () => {
    const record = item('unknown-owner');
    delete record.sourceUserId;
    expect(access().quarantineLegacyRetryItem(record, 'no owner')).toBe(true);
    expect(h.service.hasUnknownOwnerLegacyReview()).toBe(true);
    expect(await h.service.getLegacyReviewEntries()).toEqual([]);

    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot?.records).toEqual([]);
    expect(snapshot && await h.service.markLegacyReviewExported({
      snapshot,
      packageJson: packageJson([]),
    })).toBeNull();

    const result = await h.service.archiveLegacyReviewItem(record.operationId, `sha256:${'0'.repeat(64)}`);
    expect(result).toMatchObject({ archived: false, reason: 'not-found' });
    expect(storedReviewRecords('__legacy_unknown__')).toHaveLength(1);
  });

  it('retains the active record when the archive overlay write fails', async () => {
    const first = item('archive-write-fails');
    access().quarantineLegacyRetryItem(first, 'legacy');
    const { entry } = await exportAndArchive(first.operationId);
    const rawBefore = reviewRaw();

    const original = localStorage.setItem.bind(localStorage);
    localStorage.setItem = (key: string, value: string) => {
      if (key.startsWith('nanoflow.retry-queue.legacy-review-archive.')) throw new Error('quota');
      original(key, value);
    };
    try {
      const result = await h.service.archiveLegacyReviewItem(entry.item.operationId, entry.evidenceDigest);
      expect(result).toMatchObject({ archived: false, reason: 'archive-write-failed' });
    } finally {
      localStorage.setItem = original;
    }

    expect(reviewRaw()).toBe(rawBefore);
    expect(h.service.getLegacyReviewItems()).toHaveLength(1);
    expect(h.service.legacyReviewCount()).toBe(1);
    expect(h.service.getLegacyReviewArchive()).toEqual([]);
  });

  it('fails closed without overwriting an unreadable export registry or archive overlay', async () => {
    const first = item('corrupt-storage');
    access().quarantineLegacyRetryItem(first, 'legacy');
    const snapshot = h.service.captureLegacyReviewExportSnapshot();
    expect(snapshot).not.toBeNull();

    localStorage.setItem(exportKey('test-user'), '{not-json');
    expect(await h.service.markLegacyReviewExported({
      snapshot: snapshot!,
      packageJson: packageJson(storedReviewRecords()),
    })).toBeNull();
    expect(localStorage.getItem(exportKey('test-user'))).toBe('{not-json');

    localStorage.removeItem(exportKey('test-user'));
    const token = await registerFromCurrentBlob(snapshot!);
    expect(token).not.toBeNull();
    localStorage.setItem(archiveKey('test-user'), '{"schemaVersion":1,"marks":[{"broken":true}]}');
    const rawArchive = localStorage.getItem(archiveKey('test-user'));

    const [entry] = await h.service.getLegacyReviewEntries();
    const result = await h.service.archiveLegacyReviewItem(entry.item.operationId, entry.evidenceDigest);
    expect(result).toMatchObject({ archived: false, reason: 'archive-corrupt' });
    expect(localStorage.getItem(archiveKey('test-user'))).toBe(rawArchive);
    expect(h.service.legacyReviewCount()).toBe(1);
    expect(h.service.legacyReviewProjection()).toMatchObject({
      status: 'degraded',
      count: 1,
    });
    expect(h.service.legacyReviewProjection().errors.join(' ')).toContain('archive');
  });

  it('fails closed on malformed live records without zeroing the last confirmed count or altering raw bytes', async () => {
    access().quarantineLegacyRetryItem(item('known-before-corruption'), 'legacy');
    expect(h.service.legacyReviewCount()).toBe(1);
    const malformedRaw = '[{"ownerUserId":"test-user","reason":"broken","quarantinedAt":"2026-12-15T00:00:00.000Z"}]';
    localStorage.setItem(reviewKey('test-user'), malformedRaw);

    h.service.refreshLegacyReviewCount();

    expect(h.service.legacyReviewProjection()).toMatchObject({
      status: 'malformed',
      count: null,
      recordCount: 1,
    });
    expect(h.service.legacyReviewCount()).toBe(1);
    expect(localStorage.getItem(reviewKey('test-user'))).toBe(malformedRaw);
    await expect(h.service.getLegacyReviewEntries()).rejects.toThrow('legacyRetryReview[0].item is required');
  });

  it('records unreadable review storage as unavailable without silently projecting zero', async () => {
    access().quarantineLegacyRetryItem(item('known-before-read-error'), 'legacy');
    expect(h.service.legacyReviewCount()).toBe(1);
    const originalGetItem = localStorage.getItem.bind(localStorage);
    localStorage.getItem = (key: string) => {
      if (key === reviewKey('test-user')) throw new Error('storage access denied');
      return originalGetItem(key);
    };
    try {
      h.service.refreshLegacyReviewCount();

      expect(h.service.legacyReviewProjection()).toMatchObject({
        status: 'unavailable',
        count: null,
        recordCount: null,
      });
      expect(h.service.legacyReviewProjection().errors.join(' ')).toContain('storage access denied');
      expect(h.service.legacyReviewCount()).toBe(1);
      await expect(h.service.getLegacyReviewEntries()).rejects.toThrow('storage access denied');
    } finally {
      localStorage.getItem = originalGetItem;
    }
  });

  async function digestOf(queueItemId: string): Promise<string> {
    const entry = (await h.service.getLegacyReviewEntries())
      .find(candidate => candidate.item.id === queueItemId);
    if (!entry) throw new Error(`missing legacy review entry ${queueItemId}`);
    return entry.evidenceDigest;
  }
});