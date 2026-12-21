import {
  buildMutationFingerprint,
  buildStructuredMutationFingerprint,
  createRetryQueueLocalRemovalIdentityDigest,
  inspectRetryQueueValueDescriptors,
  minifyItem,
  type RetryQueueItem,
} from '../core-bridge';
import type { RetryQueueRemovalFenceJournalEvidence } from './retry-queue-raw-evidence';

type RetryQueueOperationIdPresence = 'absent' | 'undefined' | 'null' | 'empty' | 'value' | 'invalid';

interface OwnDataRead {
  readonly accessible: boolean;
  readonly present: boolean;
  readonly value: unknown;
}

const REMOVAL_DIGEST_PATTERN = /^[a-f0-9]{64}$/;

function readOwnData(record: Record<string, unknown>, key: string): OwnDataRead {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { accessible: true, present: false, value: undefined };
    if (!descriptor.enumerable || !('value' in descriptor)) {
      return { accessible: false, present: true, value: undefined };
    }
    return { accessible: true, present: true, value: descriptor.value };
  } catch {
    return { accessible: false, present: true, value: undefined };
  }
}

function observeOperationId(item: unknown): {
  presence: RetryQueueOperationIdPresence;
  value: string | null;
} {
  if (!item || typeof item !== 'object') return { presence: 'absent', value: null };
  const read = readOwnData(item as Record<string, unknown>, 'operationId');
  if (!read.accessible) return { presence: 'invalid', value: null };
  if (!read.present) return { presence: 'absent', value: null };
  if (read.value === undefined) return { presence: 'undefined', value: null };
  if (read.value === null) return { presence: 'null', value: null };
  if (typeof read.value !== 'string') return { presence: 'invalid', value: null };
  return { presence: read.value.length === 0 ? 'empty' : 'value', value: read.value };
}

function buildCandidateDigests(item: Record<string, unknown>, ownerUserId: string, queueId: string): string[] {
  if (!inspectRetryQueueValueDescriptors(item).ok) return [];
  const operation = observeOperationId(item);
  const base = {
    ownerUserId,
    queueId,
    operationIdPresence: operation.presence,
    operationId: operation.value,
  };
  const digests = new Set<string>();
  try {
    const strictProof = buildMutationFingerprint(minifyItem(item as unknown as RetryQueueItem));
    if (strictProof !== null) {
      digests.add(createRetryQueueLocalRemovalIdentityDigest({ ...base, proofKind: 'strict', proof: strictProof }));
    }
  } catch {
    // Unprovable strict identity cannot authorize removal.
  }
  try {
    const structuredProof = buildStructuredMutationFingerprint(item as unknown as RetryQueueItem);
    if (structuredProof !== null) {
      digests.add(createRetryQueueLocalRemovalIdentityDigest({ ...base, proofKind: 'structured', proof: structuredProof }));
    }
  } catch {
    // Unprovable structured identity cannot authorize removal.
  }
  return [...digests];
}

function isUsableSettledJournal(
  journal: RetryQueueRemovalFenceJournalEvidence | undefined,
  ownerUserId: string,
): journal is RetryQueueRemovalFenceJournalEvidence {
  return journal !== undefined
    && journal.schemaVersion === 1
    && journal.source === 'localStorage'
    && journal.ownerUserId === ownerUserId
    && journal.coverage.ownerScoped === true
    && journal.coverage.complete === true
    && journal.coverage.stable === true;
}

/**
 * Projects settled local removals out of the active disk queue without changing
 * raw source rows, journal bytes or queue storage. Matching requires the same
 * owner/queue identity and the runtime removal digest over the exact payload.
 */
export function projectRetryQueueDiskItemsAfterSettledRemovals<T extends Record<string, unknown>>(
  diskItems: readonly T[],
  journal: RetryQueueRemovalFenceJournalEvidence | undefined,
  ownerUserId: string,
): T[] {
  if (!isUsableSettledJournal(journal, ownerUserId)) return [...diskItems];

  const settledIdentities = new Set<string>();
  for (const entry of journal.entries) {
    const record = entry.record;
    if (record.schemaVersion !== 1
      || record.ownerUserId !== ownerUserId
      || typeof record.queueId !== 'string' || record.queueId.length === 0
      || typeof record.digest !== 'string' || !REMOVAL_DIGEST_PATTERN.test(record.digest)
      || !Number.isSafeInteger(record.generation) || record.generation < 0
      || (record.state !== 'pending' && record.state !== 'settled')
      || !Number.isFinite(record.recordedAt)) {
      // The journal claims completeness; an unexpected record shape must not
      // authorize partial or id-only filtering.
      return [...diskItems];
    }
    if (record.state === 'settled') {
      settledIdentities.add([record.ownerUserId, record.queueId, record.digest].join('\u0000'));
    }
  }
  if (settledIdentities.size === 0) return [...diskItems];

  return diskItems.filter(item => {
    const owner = readOwnData(item, 'sourceUserId');
    const id = readOwnData(item, 'id');
    if (!owner.accessible || !owner.present || owner.value !== ownerUserId
      || !id.accessible || !id.present || typeof id.value !== 'string' || id.value.length === 0) {
      return true;
    }
    return !buildCandidateDigests(item, ownerUserId, id.value)
      .some(digest => settledIdentities.has([ownerUserId, id.value, digest].join('\u0000')));
  });
}
