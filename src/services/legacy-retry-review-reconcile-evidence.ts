import type { BlackBoxEntry } from '../models/focus';
import { normalizeEntryForEquivalence } from './black-box-entry-equivalence';
import { sha256HexSync } from '../utils/sha256-sync';

export const LEGACY_RETRY_REVIEW_RECONCILE_EVIDENCE_STORAGE_KEY_PREFIX =
  'nanoflow.retry-queue.legacy-review-reconcile-evidence.';

export interface LegacyBlackBoxReconcileEvidenceV1 {
  schemaVersion: 1;
  id: string;
  ownerUserId: string;
  evidenceDigest: string;
  queueItemId: string;
  operationId: string;
  entityType: 'blackbox';
  entityId: string;
  projectId?: string | null;
  observedAt: string;
  decision: 'settled' | 'replay' | 'remote-missing' | 'remote-divergent' | 'receipt-consumed' | 'unknown';
  remote: { state: 'present'; digest: string; entry: BlackBoxEntry } | { state: 'absent' } | { state: 'unreadable'; reason: string };
  receipt: { state: 'present'; operationId: string; userId: string; entityType: 'blackbox'; entityId: string; status: string }
    | { state: 'absent' }
    | { state: 'unqueryable'; reason: 'invalid-legacy-operation-id' }
    | { state: 'unreadable'; reason: string };
  localEntry: BlackBoxEntry;
  reason?: string;
}

export interface LegacyRetryReviewReconcileEvidenceEnvelopeV1 {
  schemaVersion: 1;
  ownerUserId: string;
  records: LegacyBlackBoxReconcileEvidenceV1[];
}

export function blackBoxEvidenceDigest(entry: BlackBoxEntry): string {
  const normalized = normalizeEntryForEquivalence(entry);
  const business = {
    id: normalized.id,
    projectId: normalized.projectId ?? null,
    userId: normalized.userId,
    content: normalized.content,
    date: normalized.date,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt,
    completedAt: normalized.completedAt ?? null,
    isRead: normalized.isRead,
    isCompleted: normalized.isCompleted,
    isArchived: normalized.isArchived,
    snoozeUntil: normalized.snoozeUntil ?? null,
    snoozeCount: normalized.snoozeCount ?? 0,
    deletedAt: normalized.deletedAt ?? null,
    focusMeta: normalized.focusMeta ?? null,
  };
  return sha256HexSync(stableStringify(business));
}

export function legacyBlackBoxReconcileEvidenceId(
  evidence: Omit<LegacyBlackBoxReconcileEvidenceV1, 'id'>,
): string {
  return sha256HexSync(stableStringify(evidence));
}

export function legacyRetryReviewReconcileEvidenceStorageKey(ownerUserId: string): string {
  return LEGACY_RETRY_REVIEW_RECONCILE_EVIDENCE_STORAGE_KEY_PREFIX + encodeURIComponent(ownerUserId);
}

export function readLegacyRetryReviewReconcileEvidence(ownerUserId: string): LegacyBlackBoxReconcileEvidenceV1[] {
  if (!ownerUserId || typeof localStorage === 'undefined') return [];
  const raw = localStorage.getItem(legacyRetryReviewReconcileEvidenceStorageKey(ownerUserId));
  if (!raw) return [];
  return parseLegacyRetryReviewReconcileEvidence(JSON.parse(raw), ownerUserId);
}

export function parseLegacyRetryReviewReconcileEvidence(value: unknown, ownerUserId: string): LegacyBlackBoxReconcileEvidenceV1[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('legacy reconcile evidence must be an object');
  const envelope = value as Partial<LegacyRetryReviewReconcileEvidenceEnvelopeV1>;
  if (envelope.schemaVersion !== 1 || envelope.ownerUserId !== ownerUserId || !Array.isArray(envelope.records)) {
    throw new Error('legacy reconcile evidence owner/schema mismatch');
  }
  if (envelope.records.length > 256) throw new Error('legacy reconcile evidence capacity exceeded');
  for (const candidate of envelope.records) {
    const evidence = candidate as LegacyBlackBoxReconcileEvidenceV1;
    const { id, ...body } = evidence ?? {} as LegacyBlackBoxReconcileEvidenceV1;
    if (!evidence || evidence.schemaVersion !== 1 || evidence.ownerUserId !== ownerUserId
      || evidence.entityType !== 'blackbox' || !evidence.id || !evidence.evidenceDigest
      || !evidence.operationId || !evidence.queueItemId || evidence.entityId !== evidence.localEntry?.id
      || id !== legacyBlackBoxReconcileEvidenceId(body)
      || evidence.localEntry.userId !== ownerUserId || evidence.remote?.state === 'present'
        && (evidence.remote.entry.id !== evidence.entityId || evidence.remote.entry.userId !== ownerUserId
          || blackBoxEvidenceDigest(evidence.remote.entry) !== evidence.remote.digest)) {
      throw new Error('legacy reconcile evidence identity is invalid');
    }
  }
  return envelope.records;
}

export function appendLegacyRetryReviewReconcileEvidence(
  ownerUserId: string,
  evidence: LegacyBlackBoxReconcileEvidenceV1,
): void {
  if (!ownerUserId || typeof localStorage === 'undefined') throw new Error('reconcile evidence storage unavailable');
  if (evidence.ownerUserId !== ownerUserId || evidence.entityType !== 'blackbox') throw new Error('reconcile evidence owner mismatch');
  const records = readLegacyRetryReviewReconcileEvidence(ownerUserId);
  const existing = records.find(record => record.id === evidence.id);
  if (existing && JSON.stringify(existing) !== JSON.stringify(evidence)) throw new Error('reconcile evidence identity conflict');
  if (!existing && records.length >= 256) throw new Error('reconcile evidence capacity exceeded; export evidence before retrying');
  if (!existing) records.push(evidence);
  localStorage.setItem(legacyRetryReviewReconcileEvidenceStorageKey(ownerUserId), JSON.stringify({
    schemaVersion: 1,
    ownerUserId,
    records,
  } satisfies LegacyRetryReviewReconcileEvidenceEnvelopeV1));
  const readBack = readLegacyRetryReviewReconcileEvidence(ownerUserId);
  if (!readBack.some(record => record.id === evidence.id && JSON.stringify(record) === JSON.stringify(evidence))) {
    throw new Error('reconcile evidence persistence read-back mismatch');
  }
}

export function mergeLegacyRetryReviewReconcileEvidence(
  ownerUserId: string,
  current: unknown,
  incoming: unknown,
): LegacyRetryReviewReconcileEvidenceEnvelopeV1 {
  const currentRecords = current === null || current === undefined
    ? [] : parseLegacyRetryReviewReconcileEvidence(JSON.parse(String(current)), ownerUserId);
  const incomingRecords = parseLegacyRetryReviewReconcileEvidence(incoming, ownerUserId);
  const merged = [...currentRecords];
  for (const candidate of incomingRecords) {
    const existing = merged.find(record => record.id === candidate.id);
    if (existing && stableStringify(existing) !== stableStringify(candidate)) {
      throw new Error('legacy reconcile evidence identity conflict');
    }
    if (!existing) merged.push(candidate);
  }
  if (merged.length > 256) throw new Error('legacy reconcile evidence capacity exceeded');
  return { schemaVersion: 1, ownerUserId, records: merged };
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + stableStringify(record[key])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'undefined';
}
