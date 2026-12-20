/**
 * RetryQueue removal-fence 的纯函数与持久化读取原语。
 *
 * 从 app/core/services/sync/retry-queue-fingerprint 下切到 utils：
 * 供 services/ 直接复用，避免通过 core-bridge 拉入业务服务形成循环依赖。
 */
import { sha256HexSync } from './sha256-sync';

export const RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY = 'nanoflow.retry-queue.removal-fences.v1';
export const RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX = `${RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY}.`;
export const RETRY_QUEUE_REMOVAL_FENCE_LEDGER_VERSION = 1 as const;
export const RETRY_QUEUE_REMOVAL_FENCE_OBSERVATION_THRESHOLD = 2048;

export type RetryQueueRemovalFenceState = 'pending' | 'settled';

export interface RetryQueuePersistedRemovalFenceRecord {
  readonly schemaVersion: 1;
  readonly ownerUserId: string;
  readonly queueId: string;
  readonly digest: string;
  readonly generation: number;
  readonly state: RetryQueueRemovalFenceState;
  readonly recordedAt: number;
}

export interface RetryQueueRemovalFenceLedger {
  readonly version: typeof RETRY_QUEUE_REMOVAL_FENCE_LEDGER_VERSION;
  readonly records: RetryQueuePersistedRemovalFenceRecord[];
}

export type RetryQueueRemovalFenceLedgerReadResult =
  | { readonly status: 'missing'; readonly records: [] }
  | { readonly status: 'parsed'; readonly records: RetryQueuePersistedRemovalFenceRecord[] }
  | { readonly status: 'malformed'; readonly records: [] };

export type RetryQueueLocalRemovalProofKind = 'strict' | 'structured';

export interface RetryQueueLocalRemovalDigestIdentity {
  readonly ownerUserId: string;
  readonly queueId: string;
  readonly operationIdPresence: string;
  readonly operationId: string | null;
  readonly proofKind: RetryQueueLocalRemovalProofKind;
  readonly proof: string;
}

export class RetryQueueLocalRemovalDigestError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'RetryQueueLocalRemovalDigestError';
  }
}

const REMOVAL_FENCE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const REMOVAL_FENCE_RECORD_KEY_SEPARATOR = '\u0000';

export function createRetryQueueLocalRemovalIdentityDigest(
  identity: RetryQueueLocalRemovalDigestIdentity,
): string {
  if (!identity.ownerUserId || !identity.queueId || !identity.proof) {
    throw new RetryQueueLocalRemovalDigestError('Removal fence identity is incomplete');
  }
  const canonical = JSON.stringify([
    'retry-queue.local-removal-fence.v1',
    identity.ownerUserId,
    identity.queueId,
    identity.operationIdPresence,
    identity.operationId,
    identity.proofKind,
    identity.proof,
  ]);
  let digest: string;
  try {
    digest = sha256HexSync(canonical);
  } catch (error) {
    throw new RetryQueueLocalRemovalDigestError('Removal fence SHA-256 failed', error);
  }
  if (!REMOVAL_FENCE_DIGEST_PATTERN.test(digest)) {
    throw new RetryQueueLocalRemovalDigestError('Removal fence SHA-256 returned an invalid digest');
  }
  return digest;
}

export function buildRetryQueueRemovalFenceRecordKey(
  ownerUserId: string,
  queueId: string,
  digest: string,
): string {
  return [ownerUserId, queueId, digest].join(REMOVAL_FENCE_RECORD_KEY_SEPARATOR);
}

export function getRetryQueueRemovalFenceStorageKeyPrefix(
  state: RetryQueueRemovalFenceState,
): string {
  return `${RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX}${state}.`;
}

/**
 * Settled keys bind only the exact removal identity and are stable across writers.
 * Pending keys additionally bind one generation and observation timestamp so a
 * later writer can retain its own evidence without rewriting an earlier fence.
 */
export function buildRetryQueueRemovalFenceStorageKey(
  record: Pick<
    RetryQueuePersistedRemovalFenceRecord,
    'ownerUserId' | 'queueId' | 'digest' | 'state' | 'generation' | 'recordedAt'
  >,
): string {
  let keyDigest: string;
  try {
    const identityParts = [
      'retry-queue.removal-fence.storage-key.v1',
      record.ownerUserId,
      record.queueId,
      record.digest,
      record.state,
    ];
    if (record.state === 'pending') {
      identityParts.push(String(record.generation), String(record.recordedAt));
    }
    keyDigest = sha256HexSync(JSON.stringify(identityParts));
  } catch (error) {
    throw new RetryQueueLocalRemovalDigestError('Removal fence storage key hash failed', error);
  }
  return `${getRetryQueueRemovalFenceStorageKeyPrefix(record.state)}${keyDigest}`;
}

export type RetryQueueRemovalFenceStorageEntryReadResult =
  | { readonly status: 'missing'; readonly key: string; readonly record: null; readonly raw: null }
  | { readonly status: 'parsed'; readonly key: string; readonly record: RetryQueuePersistedRemovalFenceRecord; readonly raw: string }
  | { readonly status: 'malformed'; readonly key: string; readonly record: null; readonly raw: string | null };

export function parseRetryQueueRemovalFenceStorageEntry(
  key: string,
  raw: string | null,
): RetryQueueRemovalFenceStorageEntryReadResult {
  const parsed = parseRetryQueueRemovalFenceRecord(raw);
  if (parsed.status === 'missing') return { status: 'missing', key, record: null, raw: null };
  if (parsed.status === 'malformed') return { status: 'malformed', key, record: null, raw };
  let expectedKey: string;
  try {
    expectedKey = buildRetryQueueRemovalFenceStorageKey(parsed.record);
  } catch {
    return { status: 'malformed', key, record: null, raw };
  }
  if (expectedKey !== key) return { status: 'malformed', key, record: null, raw };
  return { status: 'parsed', key, record: parsed.record, raw: raw as string };
}
export function parseRetryQueueRemovalFenceRecord(
  raw: string | null,
):
  | { readonly status: 'missing'; readonly record: null }
  | { readonly status: 'parsed'; readonly record: RetryQueuePersistedRemovalFenceRecord }
  | { readonly status: 'malformed'; readonly record: null } {
  if (raw === null) return { status: 'missing', record: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'malformed', record: null };
  }
  return isPersistedRemovalFenceRecord(parsed)
    ? { status: 'parsed', record: parsed }
    : { status: 'malformed', record: null };
}

export function reduceRetryQueueRemovalFenceRecords(
  records: readonly RetryQueuePersistedRemovalFenceRecord[],
): RetryQueuePersistedRemovalFenceRecord[] {
  const byIdentity = new Map<string, RetryQueuePersistedRemovalFenceRecord>();
  for (const record of records) {
    if (!isPersistedRemovalFenceRecord(record)) {
      throw new RetryQueueLocalRemovalDigestError('Removal fence record is invalid');
    }
    const key = buildRetryQueueRemovalFenceRecordKey(
      record.ownerUserId,
      record.queueId,
      record.digest,
    );
    const existing = byIdentity.get(key);
    if (!existing || shouldPreferRemovalFenceRecord(record, existing)) {
      byIdentity.set(key, record);
    }
  }
  return sortRemovalFenceRecords([...byIdentity.values()]);
}

function shouldPreferRemovalFenceRecord(
  candidate: RetryQueuePersistedRemovalFenceRecord,
  existing: RetryQueuePersistedRemovalFenceRecord,
): boolean {
  if (candidate.state !== existing.state) return candidate.state === 'settled';
  return candidate.generation > existing.generation
    || (candidate.generation === existing.generation && candidate.recordedAt > existing.recordedAt);
}

export function parseRetryQueueRemovalFenceLedger(
  raw: string | null,
): RetryQueueRemovalFenceLedgerReadResult {
  if (raw === null) return { status: 'missing', records: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'malformed', records: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'malformed', records: [] };
  }
  const ledger = parsed as { version?: unknown; records?: unknown };
  if (ledger.version !== RETRY_QUEUE_REMOVAL_FENCE_LEDGER_VERSION || !Array.isArray(ledger.records)) {
    return { status: 'malformed', records: [] };
  }
  const byKey = new Map<string, RetryQueuePersistedRemovalFenceRecord>();
  for (const candidate of ledger.records) {
    if (!isPersistedRemovalFenceRecord(candidate, true)) return { status: 'malformed', records: [] };
    const normalized: RetryQueuePersistedRemovalFenceRecord = {
      schemaVersion: 1,
      ownerUserId: candidate.ownerUserId,
      queueId: candidate.queueId,
      digest: candidate.digest,
      generation: candidate.generation,
      state: candidate.state,
      recordedAt: candidate.recordedAt,
    };
    const key = buildRetryQueueRemovalFenceRecordKey(
      normalized.ownerUserId,
      normalized.queueId,
      normalized.digest,
    );
    const existing = byKey.get(key);
    if (!existing || shouldPreferRemovalFenceRecord(normalized, existing)) {
      byKey.set(key, normalized);
    }
  }
  return { status: 'parsed', records: sortRemovalFenceRecords([...byKey.values()]) };
}

export function serializeRetryQueueRemovalFenceLedger(
  records: readonly RetryQueuePersistedRemovalFenceRecord[],
): string {
  const byKey = new Map<string, RetryQueuePersistedRemovalFenceRecord>();
  for (const record of records) {
    if (!isPersistedRemovalFenceRecord(record)) {
      throw new RetryQueueLocalRemovalDigestError('Removal fence ledger record is invalid');
    }
    const key = buildRetryQueueRemovalFenceRecordKey(
      record.ownerUserId,
      record.queueId,
      record.digest,
    );
    const existing = byKey.get(key);
    if (!existing
      || record.generation > existing.generation
      || (record.generation === existing.generation
        && record.state === 'pending'
        && existing.state !== 'pending')) {
      byKey.set(key, record);
    }
  }
  const ledger: RetryQueueRemovalFenceLedger = {
    version: RETRY_QUEUE_REMOVAL_FENCE_LEDGER_VERSION,
    records: sortRemovalFenceRecords([...byKey.values()]),
  };
  return JSON.stringify(ledger);
}

function isPersistedRemovalFenceRecord(
  value: unknown,
  allowLegacyMissingSchemaVersion = false,
): value is RetryQueuePersistedRemovalFenceRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (record['schemaVersion'] === 1
    || (allowLegacyMissingSchemaVersion && record['schemaVersion'] === undefined))
    && typeof record['ownerUserId'] === 'string'
    && record['ownerUserId'].length > 0
    && typeof record['queueId'] === 'string'
    && record['queueId'].length > 0
    && typeof record['digest'] === 'string'
    && REMOVAL_FENCE_DIGEST_PATTERN.test(record['digest'])
    && typeof record['generation'] === 'number'
    && Number.isSafeInteger(record['generation'])
    && record['generation'] > 0
    && (record['state'] === 'pending' || record['state'] === 'settled')
    && typeof record['recordedAt'] === 'number'
    && Number.isFinite(record['recordedAt']);
}

function sortRemovalFenceRecords(
  records: RetryQueuePersistedRemovalFenceRecord[],
): RetryQueuePersistedRemovalFenceRecord[] {
  return records.sort((left, right) => {
    const leftKey = buildRetryQueueRemovalFenceRecordKey(left.ownerUserId, left.queueId, left.digest);
    const rightKey = buildRetryQueueRemovalFenceRecordKey(right.ownerUserId, right.queueId, right.digest);
    return leftKey.localeCompare(rightKey);
  });
}
