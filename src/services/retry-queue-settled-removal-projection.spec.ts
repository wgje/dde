import { describe, expect, it } from 'vitest';
import type { RetryQueueItem } from '../app/core/services/sync/retry-queue.types';
import {
  buildStructuredMutationFingerprint,
  createRetryQueueLocalRemovalIdentityDigest,
} from '../app/core/services/sync/retry-queue-fingerprint';
import type { RetryQueuePersistedRemovalFenceRecord } from '../utils/retry-queue-removal-fence';
import type { RetryQueueRemovalFenceJournalEvidence } from './retry-queue-raw-evidence';
import { projectRetryQueueDiskItemsAfterSettledRemovals } from './retry-queue-settled-removal-projection';

function createStructuredItem(content: string): Record<string, unknown> & RetryQueueItem {
  return {
    id: 'structured-queue-row',
    operationId: 'structured-operation',
    sourceUserId: 'user-1',
    type: 'task',
    operation: 'upsert',
    data: {
      id: 'structured-task',
      content,
      runtimeOnly: new Set(['tag-a']),
    } as unknown as RetryQueueItem['data'],
    projectId: 'project-1',
    retryCount: 0,
    createdAt: 1,
  } as Record<string, unknown> & RetryQueueItem;
}

function structuredDigest(item: RetryQueueItem): string {
  const proof = buildStructuredMutationFingerprint(item);
  if (!proof) throw new Error('test item must have a structured proof');
  return createRetryQueueLocalRemovalIdentityDigest({
    ownerUserId: item.sourceUserId ?? 'local-user',
    queueId: item.id,
    operationIdPresence: 'value',
    operationId: item.operationId,
    proofKind: 'structured',
    proof,
  });
}

function journalFor(
  record: RetryQueuePersistedRemovalFenceRecord,
  overrides: Partial<RetryQueueRemovalFenceJournalEvidence['coverage']> = {},
): RetryQueueRemovalFenceJournalEvidence {
  return {
    schemaVersion: 1,
    source: 'localStorage',
    storageKeyPrefix: 'nanoflow.retry-queue.removal-fences.v1.',
    ownerUserId: 'user-1',
    capturedAt: '2026-12-21T00:00:00.000Z',
    entries: [{ source: 'per-key', storageKey: 'fence-key', raw: JSON.stringify(record), record }],
    coverage: {
      source: 'localStorage',
      storageKeyPrefix: 'nanoflow.retry-queue.removal-fences.v1.',
      scanStatus: 'parsed',
      ownerScoped: true,
      complete: true,
      stable: true,
      scannedKeyCount: 1,
      ownerEntryCount: record.state === 'settled' ? 1 : 0,
      pendingOwnerEntryCount: record.state === 'pending' ? 1 : 0,
      settledOwnerEntryCount: record.state === 'settled' ? 1 : 0,
      foreignEntryCount: 0,
      malformedEntryCount: 0,
      readErrorCount: 0,
      legacyGlobalPresent: false,
      ...overrides,
    },
  };
}

describe('settled RetryQueue removal projection', () => {
  it('matches the runtime structured digest and rejects a changed payload', () => {
    const item = createStructuredItem('original-owner-body');
    const record: RetryQueuePersistedRemovalFenceRecord = {
      schemaVersion: 1,
      ownerUserId: 'user-1',
      queueId: item.id,
      digest: structuredDigest(item),
      generation: 1,
      state: 'settled',
      recordedAt: 10,
    };
    const journal = journalFor(record);

    expect(projectRetryQueueDiskItemsAfterSettledRemovals([item], journal, 'user-1')).toEqual([]);
    const drifted = createStructuredItem('changed-owner-body');
    expect(projectRetryQueueDiskItemsAfterSettledRemovals([drifted], journal, 'user-1'))
      .toEqual([drifted]);
  });

  it('does not project anything when journal coverage is incomplete or unstable', () => {
    const item = createStructuredItem('original-owner-body');
    const record: RetryQueuePersistedRemovalFenceRecord = {
      schemaVersion: 1,
      ownerUserId: 'user-1',
      queueId: item.id,
      digest: structuredDigest(item),
      generation: 1,
      state: 'settled',
      recordedAt: 10,
    };

    expect(projectRetryQueueDiskItemsAfterSettledRemovals(
      [item], journalFor(record, { complete: false }), 'user-1',
    )).toEqual([item]);
    expect(projectRetryQueueDiskItemsAfterSettledRemovals(
      [item], journalFor(record, { stable: false }), 'user-1',
    )).toEqual([item]);
    expect(projectRetryQueueDiskItemsAfterSettledRemovals([item], undefined, 'user-1'))
      .toEqual([item]);
  });

  it('fails closed on an invalid settled journal record instead of filtering by queue id', () => {
    const item = createStructuredItem('original-owner-body');
    const record: RetryQueuePersistedRemovalFenceRecord = {
      schemaVersion: 1,
      ownerUserId: 'user-1',
      queueId: item.id,
      digest: 'not-a-sha256',
      generation: 1,
      state: 'settled',
      recordedAt: 10,
    };

    expect(projectRetryQueueDiskItemsAfterSettledRemovals(
      [item], journalFor(record), 'user-1',
    )).toEqual([item]);
  });
});
