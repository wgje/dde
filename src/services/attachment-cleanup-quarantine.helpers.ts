import {
  createOfflineCommandStore,
  OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
  type OfflineCommandStore,
  type OfflineCommandStoreExport,
  type OfflineQuarantineRecord,
} from './sync/offline-command-store';
import { serializeRawValue } from './data-safety-evidence-json';
import type { OfflineSyncCommandEnvelope } from './sync/offline-sync-command-envelope';
import type {
  DataSafetyAttachmentCleanupEntry,
  DataSafetyAttachmentCleanupMetadata,
} from './data-safety-package';
import type {
  BackupAttachmentCleanupEntry,
  BackupAttachmentCleanupMetadata,
} from '../../supabase/functions/_shared/backup-utils';

export const ATTACHMENT_CLEANUP_QUARANTINE_SCHEMA_VERSION = 1 as const;
export const ATTACHMENT_CLEANUP_QUARANTINE_REASON = 'attachment-cleanup-inspect-only' as const;
export const ATTACHMENT_CLEANUP_QUARANTINE_KEY_PREFIX = 'attachment-cleanup-quarantine:';

export interface AttachmentCleanupQuarantineEnvelope {
  schemaVersion: typeof ATTACHMENT_CLEANUP_QUARANTINE_SCHEMA_VERSION;
  kind: 'attachment-cleanup-inspect-only';
  sourceChecksum: string;
  packageOwnerUserId: string;
  metadata?: DataSafetyAttachmentCleanupMetadata | BackupAttachmentCleanupMetadata;
  entries: Array<DataSafetyAttachmentCleanupEntry | BackupAttachmentCleanupEntry>;
}

export interface AttachmentCleanupSource {
  sourceChecksum: string;
  ownerUserId: string;
  /** Exact timestamp captured from the pre-restore quarantine, when one exists. */
  quarantinedAt?: string;
  metadata?: DataSafetyAttachmentCleanupMetadata | BackupAttachmentCleanupMetadata;
  entries?: Array<DataSafetyAttachmentCleanupEntry | BackupAttachmentCleanupEntry>;
}

export function hasAttachmentCleanupEvidence(source: {
  metadata?: unknown;
  entries?: readonly unknown[];
}): boolean {
  return source.entries !== undefined || source.metadata !== undefined;
}

/**
 * A restore may keep the legacy-evidence count, never unverified bytes: the raw
 * record has no proven owner and must not be adopted under the restoring owner.
 */
export function stripUnverifiedLegacyCleanupEntries<T extends { source?: unknown }>(
  entries: readonly T[] | undefined,
): T[] {
  return (entries ?? []).filter(entry => entry.source !== 'unverified-legacy');
}

const OWNER_KEY_SEPARATOR = ':owner:';

export function buildAttachmentCleanupQuarantineKey(sourceChecksum: string, ownerUserId?: string): string {
  return ATTACHMENT_CLEANUP_QUARANTINE_KEY_PREFIX + encodeURIComponent(sourceChecksum)
    + (ownerUserId ? `${OWNER_KEY_SEPARATOR}${encodeURIComponent(ownerUserId)}` : '');
}

function matchAttachmentCleanupQuarantineKey(
  key: string,
  sourceChecksum: string,
  ownerUserId: string,
): boolean {
  if (key === buildAttachmentCleanupQuarantineKey(sourceChecksum, ownerUserId)) return true;
  // Key-only records written before owner isolation remain readable by their proven owner.
  return key === buildAttachmentCleanupQuarantineKey(sourceChecksum);
}

export function buildAttachmentCleanupQuarantineRecord(
  source: AttachmentCleanupSource,
): OfflineQuarantineRecord {
  if (!source.ownerUserId || !source.sourceChecksum) {
    throw new Error('attachment cleanup quarantine requires owner and source checksum');
  }
  // Both backup restore and data-safety restore reach this boundary. A generic
  // BackupData validator has no authenticated target owner, so do not infer that
  // wrapping foreign evidence in this owner's quarantine proves provenance.
  if (source.metadata !== undefined && source.metadata.ownerUserId !== source.ownerUserId) {
    throw new Error('attachment cleanup metadata owner mismatch');
  }
  for (const entry of source.entries ?? []) {
    if (entry.source === 'unverified-legacy') {
      if (entry.queryOwnerUserId !== source.ownerUserId || entry.ownerUserId !== null) {
        throw new Error('attachment cleanup legacy query owner mismatch');
      }
      // The raw legacy entry still has no proven owner; keep its bytes unchanged.
    } else if (entry.source !== 'cleanup-outbox'
      || entry.ownerUserId !== source.ownerUserId
      || typeof entry.path !== 'string'
      || entry.path.split('/', 1)[0] !== source.ownerUserId) {
      throw new Error('attachment cleanup record owner/path mismatch');
    }
  }
  const envelope: AttachmentCleanupQuarantineEnvelope = {
    schemaVersion: ATTACHMENT_CLEANUP_QUARANTINE_SCHEMA_VERSION,
    kind: 'attachment-cleanup-inspect-only',
    sourceChecksum: source.sourceChecksum,
    packageOwnerUserId: source.ownerUserId,
    ...(source.metadata === undefined ? {} : { metadata: structuredClone(source.metadata) }),
    entries: structuredClone(source.entries ?? []),
  };
  return {
    key: buildAttachmentCleanupQuarantineKey(source.sourceChecksum, source.ownerUserId),
    ownerUserId: source.ownerUserId,
    reason: ATTACHMENT_CLEANUP_QUARANTINE_REASON,
    raw: envelope,
    quarantinedAt: source.quarantinedAt ?? new Date().toISOString(),
    schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
  };
}

export function findAttachmentCleanupQuarantineTimestamp(
  records: readonly OfflineQuarantineRecord[],
  ownerUserId: string,
  sourceChecksum: string,
): string | undefined {
  return records.find(item => (
    item.ownerUserId === ownerUserId
    && readAttachmentCleanupQuarantineEnvelope(item, ownerUserId)?.sourceChecksum === sourceChecksum
  ))?.quarantinedAt;
}

export async function quarantineAttachmentCleanupEvidence(
  source: AttachmentCleanupSource,
  store: OfflineCommandStore = createOfflineCommandStore(),
): Promise<OfflineQuarantineRecord> {
  if (!hasAttachmentCleanupEvidence(source)) {
    throw new Error('attachment cleanup quarantine requires cleanup evidence');
  }
  const record = buildAttachmentCleanupQuarantineRecord(source);
  if (!store.quarantineIfAbsentOrEqual) throw new AttachmentCleanupAtomicityUnavailableError();
  // Lookup, comparison and insertion are one backing-store operation, including
  // duplicates. Do not read or replace unrelated owner commands/projections.
  const result = await store.quarantineIfAbsentOrEqual({
    candidate: record,
    identityKeys: [record.key, buildAttachmentCleanupQuarantineKey(source.sourceChecksum)],
    equivalentEvidence: equivalentCleanupQuarantineEvidence,
  });
  if (result.status === 'conflict') {
    throw new Error('attachment cleanup quarantine evidence identity collision');
  }
  if (!readAttachmentCleanupQuarantineEnvelope(result.record, source.ownerUserId)
    || (result.status === 'inserted' && result.record.quarantinedAt !== record.quarantinedAt)) {
    throw new Error('attachment cleanup quarantine read-back verification failed');
  }
  assertCleanupQuarantineEvidenceUnchanged(result.record, record);
  return result.record;
}

export async function mergeAttachmentCleanupQuarantineIntoExport(
  storeExport: OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown>,
  source: AttachmentCleanupSource,
): Promise<OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown>> {
  if (!hasAttachmentCleanupEvidence(source)) return storeExport;
  const record = buildAttachmentCleanupQuarantineRecord(source);
  return {
    ...storeExport,
    quarantine: mergeAttachmentCleanupQuarantineRecords(storeExport.quarantine, [record]),
  };
}

export function mergeAttachmentCleanupQuarantineRecords(
  existing: readonly OfflineQuarantineRecord[],
  incoming: readonly OfflineQuarantineRecord[],
): OfflineQuarantineRecord[] {
  const merged = new Map<string, OfflineQuarantineRecord>();
  const physical = new Map<string, OfflineQuarantineRecord>();
  const identityKey = (record: OfflineQuarantineRecord): string => {
    const cleanup = readAttachmentCleanupQuarantineEnvelope(record, record.ownerUserId ?? '');
    return JSON.stringify(cleanup
      ? [record.ownerUserId, ATTACHMENT_CLEANUP_QUARANTINE_REASON, cleanup.sourceChecksum]
      : [record.ownerUserId, record.key]);
  };
  for (const record of [...existing, ...incoming]) {
    const key = identityKey(record);
    const physicalKey = JSON.stringify([record.ownerUserId, record.key]);
    const current = physical.get(physicalKey) ?? merged.get(key);
    if (current && (current.reason === ATTACHMENT_CLEANUP_QUARANTINE_REASON
      || record.reason === ATTACHMENT_CLEANUP_QUARANTINE_REASON)) {
      assertCleanupQuarantineEvidenceUnchanged(current, record);
      physical.set(physicalKey, current);
      continue;
    }
    const retained = current ? { ...record, quarantinedAt: current.quarantinedAt } : record;
    merged.set(key, retained);
    physical.set(physicalKey, retained);
  }
  return Array.from(merged.values()).sort((left, right) =>
    left.key.localeCompare(right.key)
    || (left.ownerUserId ?? '').localeCompare(right.ownerUserId ?? ''));
}
export function readAttachmentCleanupQuarantineEnvelope(
  record: OfflineQuarantineRecord,
  ownerUserId: string,
): AttachmentCleanupQuarantineEnvelope | null {
  if (record.ownerUserId !== ownerUserId
    || record.reason !== ATTACHMENT_CLEANUP_QUARANTINE_REASON
    || !record.raw || typeof record.raw !== 'object' || Array.isArray(record.raw)) {
    return null;
  }
  const raw = record.raw as Record<string, unknown>;
  const sourceChecksum = raw['sourceChecksum'];
  if (typeof sourceChecksum !== 'string'
    || !matchAttachmentCleanupQuarantineKey(record.key, sourceChecksum, ownerUserId)
    || raw['schemaVersion'] !== ATTACHMENT_CLEANUP_QUARANTINE_SCHEMA_VERSION
    || raw['kind'] !== 'attachment-cleanup-inspect-only'
    || raw['packageOwnerUserId'] !== ownerUserId
    || !Array.isArray(raw['entries'])) {
    return null;
  }
  return raw as unknown as AttachmentCleanupQuarantineEnvelope;
}

function assertCleanupQuarantineEvidenceUnchanged(
  retained: OfflineQuarantineRecord,
  incoming: OfflineQuarantineRecord,
): void {
  if (!equivalentCleanupQuarantineEvidence(retained, incoming)) {
    throw new Error('attachment cleanup quarantine evidence identity collision');
  }
}

function equivalentCleanupQuarantineEvidence(
  retained: OfflineQuarantineRecord,
  incoming: OfflineQuarantineRecord,
): boolean {
  return retained.ownerUserId === incoming.ownerUserId
    && retained.reason === incoming.reason
    && retained.schemaVersion === incoming.schemaVersion
    && canonicalCleanupEvidence(retained.raw) === canonicalCleanupEvidence(incoming.raw);
}

export class AttachmentCleanupAtomicityUnavailableError extends Error {
  readonly code = 'ATTACHMENT_CLEANUP_ATOMICITY_UNAVAILABLE';
  constructor() {
    super('attachment cleanup atomicity unavailable');
    this.name = 'AttachmentCleanupAtomicityUnavailableError';
  }
}

/** Compare JSON object meaning, not property insertion order, without losing raw anomalies. */
function canonicalCleanupEvidence(raw: unknown): string {
  const encoded = serializeRawValue(raw);
  const anomalies = encoded.encoding.anomalies.map(item => JSON.stringify(item)).sort();
  const holder: { value?: unknown } = {};
  const stack: Array<{ input: unknown; assign: (value: unknown) => void }> = [{
    input: encoded.value, assign: value => { holder.value = value; },
  }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (!frame.input || typeof frame.input !== 'object') {
      frame.assign(frame.input);
      continue;
    }
    const input = frame.input as Record<string, unknown>;
    const output = (Array.isArray(input) ? [] : Object.create(null)) as Record<string, unknown>;
    frame.assign(output);
    for (const key of Object.keys(input).sort().reverse()) {
      stack.push({ input: input[key], assign: value => {
        Object.defineProperty(output, key, { value, enumerable: true, writable: true, configurable: true });
      } });
    }
  }
  return JSON.stringify({ value: holder.value, anomalies });
}
