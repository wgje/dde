import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import type { DeadLetterItem } from './action-queue.types';
import {
  LEGACY_UNKNOWN_OWNER_USER_ID,
  type LegacyActionReviewEvidence,
  type LegacyActionReviewItem,
  type LegacyQueueSource,
} from './action-queue-storage.helpers';

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLegacyQueueSource(value: unknown): value is LegacyQueueSource {
  return value === 'legacy-global-queue' || value === 'legacy-idb-backup';
}

function isLegacyActionReviewEvidence(value: unknown): value is LegacyActionReviewEvidence {
  if (!isRecord(value) || !isRecord(value['action'])) {
    return false;
  }

  return typeof value['action']['id'] === 'string'
    && isLegacyQueueSource(value['source'])
    && typeof value['capturedAt'] === 'string'
    && value['ownerUserId'] === LEGACY_UNKNOWN_OWNER_USER_ID;
}

function isLegacyActionReviewItem(value: unknown): value is LegacyActionReviewItem {
  if (!isLegacyActionReviewEvidence(value)) {
    return false;
  }

  const retainedVersions = (value as unknown as UnknownRecord)['retainedVersions'];
  if (retainedVersions === undefined) {
    return true;
  }
  return Array.isArray(retainedVersions)
    && retainedVersions.every(version =>
      isLegacyActionReviewEvidence(version)
      && version.action.id === value.action.id
      && version.ownerUserId === value.ownerUserId
      && !Object.prototype.hasOwnProperty.call(version, 'retainedVersions'));
}

function isDeadLetterItem(value: unknown): value is DeadLetterItem {
  return isRecord(value)
    && isRecord(value['action'])
    && typeof value['action']['id'] === 'string'
    && typeof value['failedAt'] === 'string'
    && typeof value['reason'] === 'string';
}

function cloneJsonCompatible<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Signature must describe the value that can be persisted, not a transient
 * in-memory representation. This keeps a restart idempotent for -0, dropped
 * undefined properties and Date instances, while all retained evidence remains
 * the JSON snapshot. Values that cannot complete a JSON round trip are rejected
 * by the caller instead of being silently rewritten.
 */
function persistedEvidenceSnapshot<T>(value: T): T {
  // Reject unprovable live types before JSON.stringify can erase them (Map -> {}).
  // Otherwise two different evidences could share a signature after the round trip.
  canonicalizePersistedValue(value);
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error('legacy evidence cannot be represented as persisted JSON');
  }
  return JSON.parse(serialized) as T;
}

function cloneReviewEvidence(evidence: LegacyActionReviewEvidence): LegacyActionReviewEvidence {
  return cloneJsonCompatible(evidence);
}

function cloneDeadLetter(item: DeadLetterItem): DeadLetterItem {
  return cloneJsonCompatible(item);
}

export function legacyActionReviewEvidenceSignature(evidence: LegacyActionReviewEvidence): string {
  return canonicalizePersistedValue(persistedEvidenceSnapshot({
    action: evidence.action,
    source: evidence.source,
    ownerUserId: evidence.ownerUserId,
  }));
}

function deadLetterEvidenceSignature(item: DeadLetterItem): string {
  return canonicalizePersistedValue(persistedEvidenceSnapshot({
    action: item.action,
    reason: item.reason,
  }));
}

function normalizeLegacyActionReviewItems(existingItems: unknown): LegacyActionReviewItem[] {
  const sourceItems = existingItems === null || existingItems === undefined ? [] : existingItems;
  if (!Array.isArray(sourceItems)) {
    throw new Error('legacy action review storage is not an array');
  }
  if (!sourceItems.every(isLegacyActionReviewItem)) {
    throw new Error('legacy action review storage contains malformed evidence');
  }

  return sourceItems.map(candidate => {
    const item = candidate as LegacyActionReviewItem;
    const record: LegacyActionReviewItem = cloneReviewEvidence(item);
    if (item.retainedVersions !== undefined) {
      record.retainedVersions = item.retainedVersions.map(cloneReviewEvidence);
    }
    return record;
  });
}

function indexLegacyActionReviewEvidence(records: LegacyActionReviewItem[]): {
  envelopeByActionId: Map<string, LegacyActionReviewItem>;
  signatures: Set<string>;
} {
  const envelopeByActionId = new Map<string, LegacyActionReviewItem>();
  const signatures = new Set<string>();
  for (const record of records) {
    if (!envelopeByActionId.has(record.action.id)) {
      envelopeByActionId.set(record.action.id, record);
    }
    signatures.add(legacyActionReviewEvidenceSignature(record));
    for (const version of record.retainedVersions ?? []) {
      signatures.add(legacyActionReviewEvidenceSignature(version));
    }
  }
  return { envelopeByActionId, signatures };
}

export interface LegacyActionReviewMergeResult {
  records: LegacyActionReviewItem[];
  changed: boolean;
}

/**
 * Merge legacy ActionQueue review evidence without discarding same-ID versions.
 * The first version stays in the envelope; later distinct versions are retained
 * flat in `retainedVersions`. Captured timestamps are evidence and are never
 * rewritten by an exact duplicate.
 */
export function mergeLegacyActionReviewEvidence(
  existingItems: unknown,
  incomingEvidence: readonly LegacyActionReviewEvidence[],
): LegacyActionReviewMergeResult {
  const records = normalizeLegacyActionReviewItems(existingItems);
  if (!incomingEvidence.every(isLegacyActionReviewEvidence)) {
    throw new Error('incoming legacy action review evidence is malformed');
  }

  const { envelopeByActionId, signatures } = indexLegacyActionReviewEvidence(records);
  let changed = false;
  for (const evidence of incomingEvidence) {
    const signature = legacyActionReviewEvidenceSignature(evidence);
    if (signatures.has(signature)) {
      continue;
    }

    const persistedIncoming = cloneReviewEvidence(evidence);
    const envelope = envelopeByActionId.get(evidence.action.id);
    if (envelope) {
      const versions = envelope.retainedVersions ?? (envelope.retainedVersions = []);
      versions.push(persistedIncoming);
    } else {
      const record = persistedIncoming;
      records.push(record);
      envelopeByActionId.set(record.action.id, record);
    }
    signatures.add(signature);
    changed = true;
  }

  return { records, changed };
}

export interface LegacyDeadLetterMergeResult {
  queue: DeadLetterItem[];
  changed: boolean;
  overflow: boolean;
}

/**
 * Merge dead-letter evidence by exact action+reason identity. Same queue/action
 * IDs with a different payload or reason remain separate evidence. The caller
 * must fail closed instead of slicing when the bounded array would overflow.
 */
export function mergeLegacyDeadLetterEvidence(
  existingItems: unknown,
  incomingItems: readonly DeadLetterItem[],
  maxSize: number,
): LegacyDeadLetterMergeResult {
  const sourceItems = existingItems === null || existingItems === undefined ? [] : existingItems;
  if (!Array.isArray(sourceItems) || !sourceItems.every(isDeadLetterItem)) {
    throw new Error('legacy dead-letter storage contains malformed evidence');
  }
  if (!incomingItems.every(isDeadLetterItem)) {
    throw new Error('incoming legacy dead-letter evidence is malformed');
  }

  const queue = sourceItems.map(cloneDeadLetter);
  const signatures = new Set(queue.map(deadLetterEvidenceSignature));
  let changed = false;

  for (const item of incomingItems) {
    const signature = deadLetterEvidenceSignature(item);
    if (signatures.has(signature)) {
      continue;
    }
    queue.push(cloneDeadLetter(item));
    signatures.add(signature);
    changed = true;
  }

  return {
    queue,
    changed,
    overflow: queue.length > maxSize,
  };
}
