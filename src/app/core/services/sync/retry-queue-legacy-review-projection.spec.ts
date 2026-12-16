import { describe, expect, it } from 'vitest';
import type { LegacyRetryReviewItem } from './retry-queue.types';
import { projectLegacyRetryReview } from './retry-queue-legacy-review-projection';

const OWNER = 'owner-1';

function reviewRecord(id: string, owner = OWNER): LegacyRetryReviewItem {
  return {
    ownerUserId: owner,
    reason: 'legacy retry needs review',
    quarantinedAt: '2026-12-15T00:00:00.000Z',
    item: {
      id: `queue-${id}`,
      operationId: `operation-${id}`,
      type: 'task',
      operation: 'upsert',
      data: { id: `task-${id}` } as never,
      sourceUserId: owner,
      retryCount: 0,
      createdAt: 1,
    },
  };
}

describe('legacy retry review projection', () => {
  const digest = (record: LegacyRetryReviewItem) => `sha256:${record.item.id}`;

  it('uses one projection for both active count and list', () => {
    const first = reviewRecord('active');
    const archived = reviewRecord('archived');
    const result = projectLegacyRetryReview({
      ownerUserId: OWNER,
      recordsRead: { ok: true, raw: JSON.stringify([first, archived]) },
      archiveRead: { ok: true, digests: new Set(['sha256:queue-archived']) },
      computeEvidenceDigest: digest,
    });

    expect(result).toMatchObject({ status: 'ready', count: 1, recordCount: 2, errors: [] });
    expect(result.entries).toHaveLength(result.count!);
    expect(result.entries[0]).toMatchObject({
      item: { id: 'queue-active' },
      evidenceDigest: 'sha256:queue-active',
    });
  });

  it('fails closed on any malformed record instead of silently reporting zero or partial counts', () => {
    const malformed = { ownerUserId: OWNER, reason: 'broken', quarantinedAt: '2026-12-15T00:00:00.000Z' };
    const result = projectLegacyRetryReview({
      ownerUserId: OWNER,
      recordsRead: { ok: true, raw: JSON.stringify([reviewRecord('valid'), malformed]) },
      archiveRead: { ok: true, digests: new Set() },
      computeEvidenceDigest: digest,
    });

    expect(result.status).toBe('malformed');
    expect(result.count).toBeNull();
    expect(result.recordCount).toBe(2);
    expect(result.entries).toEqual([]);
    expect(result.errors.join(' ')).toContain('legacyRetryReview[1].item is required');
  });

  it('reports unreadable storage as unavailable rather than an empty ready state', () => {
    const result = projectLegacyRetryReview({
      ownerUserId: OWNER,
      recordsRead: { ok: false, error: 'localStorage read denied' },
      archiveRead: { ok: true, digests: new Set() },
      computeEvidenceDigest: digest,
    });

    expect(result).toEqual({
      status: 'unavailable',
      entries: [],
      count: null,
      recordCount: null,
      errors: ['localStorage read denied'],
    });
  });

  it('keeps every valid record active and records the error when only archive reads fail', () => {
    const result = projectLegacyRetryReview({
      ownerUserId: OWNER,
      recordsRead: { ok: true, raw: JSON.stringify([reviewRecord('a'), reviewRecord('b')]) },
      archiveRead: { ok: false, error: 'legacy retry review archive is corrupt' },
      computeEvidenceDigest: digest,
    });

    expect(result).toMatchObject({
      status: 'degraded',
      count: 2,
      recordCount: 2,
      errors: ['legacy retry review archive is corrupt'],
    });
    expect(result.entries).toHaveLength(result.count!);
  });
});
