import { afterEach, describe, expect, it } from 'vitest';
import type { BlackBoxEntry } from '../models/focus';
import {
  appendLegacyRetryReviewReconcileEvidence,
  blackBoxEvidenceDigest,
  legacyBlackBoxReconcileEvidenceId,
  legacyRetryReviewReconcileEvidenceStorageKey,
  parseLegacyRetryReviewReconcileEvidence,
  readLegacyRetryReviewReconcileEvidence,
  type LegacyBlackBoxReconcileEvidenceV1,
} from './legacy-retry-review-reconcile-evidence';

const OWNER = 'owner-evidence-test';
const entry = (overrides: Partial<BlackBoxEntry> = {}): BlackBoxEntry => ({
  id: 'entry-1', projectId: null, userId: OWNER, content: '保留完整正文', date: '2026-12-22',
  createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:01:00.000Z',
  isRead: false, isCompleted: false, isArchived: false, deletedAt: null, syncStatus: 'pending',
  ...overrides,
});

function evidence(localEntry: BlackBoxEntry, remoteEntry: BlackBoxEntry): LegacyBlackBoxReconcileEvidenceV1 {
  const body = {
    schemaVersion: 1 as const, ownerUserId: OWNER,
    evidenceDigest: blackBoxEvidenceDigest(localEntry), queueItemId: 'queue-1', operationId: 'operation-1',
    entityType: 'blackbox', entityId: localEntry.id, projectId: localEntry.projectId,
    observedAt: '2026-12-22T00:02:00.000Z', decision: 'remote-divergent',
    remote: { state: 'present', digest: blackBoxEvidenceDigest(remoteEntry), entry: remoteEntry },
    receipt: { state: 'absent' }, localEntry, reason: 'remote-version-divergent',
  } satisfies Omit<LegacyBlackBoxReconcileEvidenceV1, 'id'>;
  return { ...body, id: legacyBlackBoxReconcileEvidenceId(body) };
}

describe('legacy retry review reconcile evidence', () => {
  afterEach(() => localStorage.removeItem(legacyRetryReviewReconcileEvidenceStorageKey(OWNER)));

  it('persists the full local/remote BlackBox preimages and receipt as owner-scoped evidence', () => {
    const local = entry();
    const remote = entry({ content: '远端正文', updatedAt: '2026-12-22T00:03:00.000Z' });
    const observation = evidence(local, remote);

    appendLegacyRetryReviewReconcileEvidence(OWNER, observation);

    expect(readLegacyRetryReviewReconcileEvidence(OWNER)).toEqual([observation]);
    expect(JSON.parse(localStorage.getItem(legacyRetryReviewReconcileEvidenceStorageKey(OWNER)) ?? 'null'))
      .toMatchObject({ schemaVersion: 1, ownerUserId: OWNER, records: [{ remote: { entry: { content: '远端正文' } }, localEntry: { content: '保留完整正文' } }] });
  });

  it('does not let sync metadata alter the business preimage digest', () => {
    expect(blackBoxEvidenceDigest(entry({ syncStatus: 'pending', clientOperationId: 'old-operation' })))
      .toBe(blackBoxEvidenceDigest(entry({ syncStatus: 'synced', clientOperationId: 'new-operation' })));
  });

  it('fails closed on foreign owner and mismatched remote digest', () => {
    const observation = evidence(entry(), entry({ content: 'remote' }));
    expect(() => parseLegacyRetryReviewReconcileEvidence({
      schemaVersion: 1, ownerUserId: OWNER, records: [{ ...observation, ownerUserId: 'foreign-owner' }],
    }, OWNER)).toThrow();
    expect(() => parseLegacyRetryReviewReconcileEvidence({
      schemaVersion: 1, ownerUserId: OWNER, records: [{ ...observation, remote: { ...observation.remote, digest: 'wrong' } }],
    }, OWNER)).toThrow();
  });
});
