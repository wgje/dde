import {
  pendingUnknownOutcomeFenceKey,
  readRetryQueuePendingUnknownOutcomeFences,
  type RetryQueueLastFailure,
  type RetryQueuePendingUnknownOutcomeFence,
} from '../utils/retry-queue-pending-unknown-outcome-fence';
import {
  resolveRetryQueueRowOwner,
  type RetryQueueRowOwnerKind,
} from './retry-queue-row-owner.helper';
import {
  decodeRetryQueueStructuredRawRows,
  digestRetryQueueStructuredRawRows,
  encodeRetryQueueStructuredRawRows,
} from './retry-queue-dual-source-hold-bundle';
import {
  getRetryQueueRemovalFenceStorageKeyPrefix,
  parseRetryQueueRemovalFenceStorageEntry,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX,
  type RetryQueuePersistedRemovalFenceRecord,
} from '../utils/retry-queue-removal-fence';

export { resolveRetryQueueRowOwner, type RetryQueueRowOwnerKind };

const RETRY_QUEUE_DB_NAME = 'nanoflow-retry-queue';
const RETRY_QUEUE_STORE_NAME = 'offline_mutation_queue';
const RETRY_QUEUE_STORAGE_KEY = 'nanoflow.retry-queue';

export const RETRY_QUEUE_EXPORT_DIVERGENCE_CODE = 'RETRY_QUEUE_EXPORT_DIVERGENCE' as const;

export type RetryQueueExportDivergenceError = Error & {
  readonly code: typeof RETRY_QUEUE_EXPORT_DIVERGENCE_CODE;
};

export function isRetryQueueExportDivergenceError(
  value: unknown,
): value is RetryQueueExportDivergenceError {
  return value instanceof Error
    && (value as { code?: unknown }).code === RETRY_QUEUE_EXPORT_DIVERGENCE_CODE;
}

export const RETRY_QUEUE_FENCE_UNRESOLVED_CODE = 'RETRY_QUEUE_FENCE_UNRESOLVED' as const;
export const RETRY_QUEUE_FENCE_UNREADABLE_CODE = 'RETRY_QUEUE_FENCE_UNREADABLE' as const;
export const RETRY_QUEUE_ITEM_INVALID_CODE = 'RETRY_QUEUE_ITEM_INVALID' as const;
export const RETRY_QUEUE_ROW_FATAL_CODE = 'RETRY_QUEUE_ROW_FATAL' as const;
export const RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE = 'RETRY_QUEUE_DISK_READ_UNAVAILABLE' as const;
export const RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE = 'RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE' as const;
export const RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE = 'RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN' as const;
export const RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED_CODE = 'RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED' as const;
export const RETRY_QUEUE_MEMORY_PROVIDER_SCOPE_MISMATCH_CODE = 'RETRY_QUEUE_MEMORY_PROVIDER_SCOPE_MISMATCH' as const;
export const RETRY_QUEUE_MEMORY_PROVIDER_AMBIGUOUS_CODE = 'RETRY_QUEUE_MEMORY_PROVIDER_AMBIGUOUS' as const;
export const RETRY_QUEUE_MEMORY_PROVIDER_DESTROYED_CODE = 'RETRY_QUEUE_MEMORY_PROVIDER_DESTROYED' as const;
export const RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE = 'RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE' as const;
export const RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE = 'RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED' as const;

export type RetryQueueRawInspectReason =
  | 'retry-queue-export-divergence'
  | 'retry-queue-fence-unresolved'
  | 'retry-queue-fence-unreadable'
  | 'retry-queue-item-invalid'
  | 'retry-queue-row-fatal'
  | 'retry-queue-disk-read-unavailable'
  | 'retry-queue-memory-evidence-unavailable'
  | 'retry-queue-memory-evidence-unproven'
  | 'retry-queue-memory-provider-not-instantiated'
  | 'retry-queue-memory-provider-scope-mismatch'
  | 'retry-queue-memory-provider-ambiguous'
  | 'retry-queue-memory-provider-destroyed'
  | 'retry-queue-owner-coverage-incomplete'
  | 'retry-queue-removal-fence-unverified';

/** Field name only; the invalid value itself is never attached or logged. */
export type RetryQueueRawInspectField =
  | 'id'
  | 'operationId'
  | 'sourceUserId'
  | 'type'
  | 'operation'
  | 'data'
  | 'retryCount'
  | 'createdAt'
  | 'item';

/** Fatal scan verdicts; any presence fails the row closed. Paths and values are never attached. */
export type RetryQueueRowFatalReason =
  Exclude<RetryQueueRawUnsupportedValueType, 'date' | 'shared-reference'>;

export type RetryQueueRawInspectErrorCode =
  | typeof RETRY_QUEUE_EXPORT_DIVERGENCE_CODE
  | typeof RETRY_QUEUE_FENCE_UNRESOLVED_CODE
  | typeof RETRY_QUEUE_FENCE_UNREADABLE_CODE
  | typeof RETRY_QUEUE_ITEM_INVALID_CODE
  | typeof RETRY_QUEUE_ROW_FATAL_CODE
  | typeof RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE
  | typeof RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE
  | typeof RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE
  | typeof RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED_CODE
  | typeof RETRY_QUEUE_MEMORY_PROVIDER_SCOPE_MISMATCH_CODE
  | typeof RETRY_QUEUE_MEMORY_PROVIDER_AMBIGUOUS_CODE
  | typeof RETRY_QUEUE_MEMORY_PROVIDER_DESTROYED_CODE
  | typeof RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE
  | typeof RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE;

export interface RetryQueueRawInspectError extends Error {
  readonly code: RetryQueueRawInspectErrorCode;
  readonly reason: RetryQueueRawInspectReason;
  readonly field?: RetryQueueRawInspectField;
  readonly fatal?: RetryQueueRowFatalReason;
}

const RAW_INSPECT_ERROR_MESSAGES: Record<RetryQueueRawInspectErrorCode, string> = {
  [RETRY_QUEUE_EXPORT_DIVERGENCE_CODE]: 'RetryQueue export divergence between persisted sources',
  [RETRY_QUEUE_FENCE_UNRESOLVED_CODE]: 'RetryQueue pending unknown-outcome fence has no matching owner-scoped backup item',
  [RETRY_QUEUE_FENCE_UNREADABLE_CODE]: 'RetryQueue pending unknown-outcome fence evidence is unreadable',
  [RETRY_QUEUE_ITEM_INVALID_CODE]: 'RetryQueue item is not restorable',
  [RETRY_QUEUE_ROW_FATAL_CODE]: 'RetryQueue row is not safely scannable',
  [RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE]: 'RetryQueue persisted storage could not be read',
  [RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE]: 'RetryQueue memory evidence is unavailable',
  [RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE]: 'RetryQueue memory evidence cannot be proven restorable',
  [RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED_CODE]: 'RetryQueue memory provider was not instantiated',
  [RETRY_QUEUE_MEMORY_PROVIDER_SCOPE_MISMATCH_CODE]: 'RetryQueue memory provider exists only in another injector scope',
  [RETRY_QUEUE_MEMORY_PROVIDER_AMBIGUOUS_CODE]: 'RetryQueue memory provider scope is ambiguous',
  [RETRY_QUEUE_MEMORY_PROVIDER_DESTROYED_CODE]: 'RetryQueue memory provider was destroyed before export',
  [RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE]: 'RetryQueue owner projection is incomplete',
  [RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE]: 'RetryQueue removal fence journal could not be verified completely',
};

const RAW_INSPECT_REASONS: Record<RetryQueueRawInspectErrorCode, RetryQueueRawInspectReason> = {
  [RETRY_QUEUE_EXPORT_DIVERGENCE_CODE]: 'retry-queue-export-divergence',
  [RETRY_QUEUE_FENCE_UNRESOLVED_CODE]: 'retry-queue-fence-unresolved',
  [RETRY_QUEUE_FENCE_UNREADABLE_CODE]: 'retry-queue-fence-unreadable',
  [RETRY_QUEUE_ITEM_INVALID_CODE]: 'retry-queue-item-invalid',
  [RETRY_QUEUE_ROW_FATAL_CODE]: 'retry-queue-row-fatal',
  [RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE]: 'retry-queue-disk-read-unavailable',
  [RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE]: 'retry-queue-memory-evidence-unavailable',
  [RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE]: 'retry-queue-memory-evidence-unproven',
  [RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED_CODE]: 'retry-queue-memory-provider-not-instantiated',
  [RETRY_QUEUE_MEMORY_PROVIDER_SCOPE_MISMATCH_CODE]: 'retry-queue-memory-provider-scope-mismatch',
  [RETRY_QUEUE_MEMORY_PROVIDER_AMBIGUOUS_CODE]: 'retry-queue-memory-provider-ambiguous',
  [RETRY_QUEUE_MEMORY_PROVIDER_DESTROYED_CODE]: 'retry-queue-memory-provider-destroyed',
  [RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE]: 'retry-queue-owner-coverage-incomplete',
  [RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE]: 'retry-queue-removal-fence-unverified',
};

/** Stable classification for the raw inspect entry; messages never carry source payloads. */
export function createRetryQueueRawInspectError(
  code: typeof RETRY_QUEUE_FENCE_UNRESOLVED_CODE
    | typeof RETRY_QUEUE_FENCE_UNREADABLE_CODE
    | typeof RETRY_QUEUE_ITEM_INVALID_CODE
    | typeof RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE
    | typeof RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE
    | typeof RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE
    | typeof RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED_CODE
    | typeof RETRY_QUEUE_MEMORY_PROVIDER_SCOPE_MISMATCH_CODE
    | typeof RETRY_QUEUE_MEMORY_PROVIDER_AMBIGUOUS_CODE
    | typeof RETRY_QUEUE_MEMORY_PROVIDER_DESTROYED_CODE
    | typeof RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE
    | typeof RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE,
  field?: RetryQueueRawInspectField,
): RetryQueueRawInspectError {
  const message = field === undefined
    ? RAW_INSPECT_ERROR_MESSAGES[code]
    : `${RAW_INSPECT_ERROR_MESSAGES[code]}: ${field}`;
  const error = new Error(message) as Error & {
    code: RetryQueueRawInspectErrorCode;
    reason: RetryQueueRawInspectReason;
    field?: RetryQueueRawInspectField;
  };
  error.name = 'RetryQueueRawInspectError';
  error.code = code;
  error.reason = RAW_INSPECT_REASONS[code];
  if (field !== undefined) error.field = field;
  return error;
}

/** Typed fail-closed verdict for a row the bounded scanner cannot classify safely. */
export function createRetryQueueRowFatalError(
  fatal: RetryQueueRowFatalReason,
): RetryQueueRawInspectError {
  const error = new Error(`${RAW_INSPECT_ERROR_MESSAGES[RETRY_QUEUE_ROW_FATAL_CODE]}: ${fatal}`) as Error & {
    code: RetryQueueRawInspectErrorCode;
    reason: RetryQueueRawInspectReason;
    fatal?: RetryQueueRowFatalReason;
  };
  error.name = 'RetryQueueRawInspectError';
  error.code = RETRY_QUEUE_ROW_FATAL_CODE;
  error.reason = RAW_INSPECT_REASONS[RETRY_QUEUE_ROW_FATAL_CODE];
  error.fatal = fatal;
  return error;
}

export function isRetryQueueRawInspectError(value: unknown): value is RetryQueueRawInspectError {
  if (!(value instanceof Error)) return false;
  const code = (value as { code?: unknown }).code;
  return code === RETRY_QUEUE_EXPORT_DIVERGENCE_CODE
    || code === RETRY_QUEUE_FENCE_UNRESOLVED_CODE
    || code === RETRY_QUEUE_FENCE_UNREADABLE_CODE
    || code === RETRY_QUEUE_ITEM_INVALID_CODE
    || code === RETRY_QUEUE_ROW_FATAL_CODE
    || code === RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE
    || code === RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE
    || code === RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE
    || code === RETRY_QUEUE_MEMORY_PROVIDER_NOT_INSTANTIATED_CODE
    || code === RETRY_QUEUE_MEMORY_PROVIDER_SCOPE_MISMATCH_CODE
    || code === RETRY_QUEUE_MEMORY_PROVIDER_AMBIGUOUS_CODE
    || code === RETRY_QUEUE_MEMORY_PROVIDER_DESTROYED_CODE
    || code === RETRY_QUEUE_MEMORY_OWNER_COVERAGE_INCOMPLETE_CODE
    || code === RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE;
}

export function retryQueueRawInspectReasonOf(value: unknown): RetryQueueRawInspectReason | null {
  if (!isRetryQueueRawInspectError(value)) return null;
  const explicit = (value as { reason?: unknown }).reason;
  if (explicit === 'retry-queue-export-divergence'
    || explicit === 'retry-queue-fence-unresolved'
    || explicit === 'retry-queue-fence-unreadable'
    || explicit === 'retry-queue-item-invalid'
    || explicit === 'retry-queue-row-fatal'
    || explicit === 'retry-queue-disk-read-unavailable'
    || explicit === 'retry-queue-memory-evidence-unavailable'
    || explicit === 'retry-queue-memory-evidence-unproven'
    || explicit === 'retry-queue-memory-provider-not-instantiated'
    || explicit === 'retry-queue-memory-provider-scope-mismatch'
    || explicit === 'retry-queue-memory-provider-ambiguous'
    || explicit === 'retry-queue-memory-provider-destroyed'
    || explicit === 'retry-queue-owner-coverage-incomplete'
    || explicit === 'retry-queue-removal-fence-unverified') {
    return explicit;
  }
  return RAW_INSPECT_REASONS[value.code];
}

type RawRetryQueueOpenResult =
  | { state: 'opened'; db: IDBDatabase }
  | { state: 'missing' }
  | { state: 'error' };

export type RetryQueueRawUnsupportedValueType =
  | 'undefined'
  | 'date'
  | 'map'
  | 'set'
  | 'arraybuffer'
  | 'typedarray'
  | 'blob'
  | 'file'
  | 'nan'
  | 'infinity'
  | 'bigint'
  | 'symbol'
  | 'function'
  | 'class-instance'
  | 'cycle'
  | 'shared-reference'
  | 'depth-limit'
  | 'nodes-limit'
  | 'path-length';

export interface RetryQueueRawUnsupportedReason {
  path: string;
  type: RetryQueueRawUnsupportedValueType;
  count: number;
}

export interface RetryQueueRawUnsupportedShape {
  reasons: RetryQueueRawUnsupportedReason[];
  truncated: boolean;
  truncatedBy: 'paths' | 'nodes' | 'depth' | 'path-length' | null;
}

export interface RetryQueueRawSourceEvidence {
  source: 'indexedDB' | 'localStorage';
  readStatus: 'parsed' | 'partial' | 'missing' | 'malformed' | 'read-error' | 'store-missing';
  ownerStatus: 'owner-proven' | 'mixed' | 'unverified';
  items: Record<string, unknown>[];
  itemCount: number;
  ownerItemCount: number;
  foreignItemCount: number;
  unknownOwnerItemCount: number;
  unsupportedItemCount: number;
  /** Current-owner rows are fully enumerated and safe; proven-foreign rows do not invalidate this. */
  ownerComplete?: boolean;
  rawTextIncluded: false;
  /** Owner-scoped shape diagnostic for unsupported rows; never contains values or identities. */
  unsupportedShape?: RetryQueueRawUnsupportedShape;
  /** Paths where the normal queue contract stores optional own `undefined` fields. */
  normalizedOptionalUndefinedPaths?: string[];
}

export type RetryQueueMemoryReadStatus =
  | 'parsed'
  | 'partial'
  | 'unavailable'
  | 'unknown'
  | 'read-error';

export type RetryQueueMemoryPreservationFailure =
  | 'unsupported-source-value'
  | 'budget-exceeded'
  | 'digest-unavailable'
  | 'codec-error';

export type RetryQueueMemorySnapshot =
  | { status: 'ready'; items: unknown[] }
  | {
      status: 'partial';
      items: unknown[];
      foreignItemCount: number;
      unknownOwnerItemCount: number;
    }
  | {
      status: 'unknown';
      items?: unknown[];
      foreignItemCount?: number;
      unknownOwnerItemCount?: number;
    }
  | { status: 'unavailable' | 'read-error' };

export type RetryQueueMemoryProviderStatus =
  | 'active'
  | 'not-instantiated'
  | 'destroyed'
  | 'scope-mismatch'
  | 'ambiguous';

export interface RetryQueueMemoryProviderEvidence {
  schemaVersion: 1;
  status: RetryQueueMemoryProviderStatus;
  scopeId: string;
  scopeKind: 'environment' | 'injector';
  scopeGeneration: number;
  registrationEpoch: number | null;
  registrationCount: number;
  activeProviderCount: number;
  requestedScopeProviderCount: number;
}

export interface RetryQueueMemoryProviderObservation {
  readonly provider: RetryQueueMemoryProviderEvidence;
  isCurrent(): boolean;
  currentProvider(): RetryQueueMemoryProviderEvidence;
  cancel(): void;
}

export interface RetryQueueMemorySnapshotReadResult {
  provider: RetryQueueMemoryProviderEvidence;
  snapshot: RetryQueueMemorySnapshot;
  /** Internal, non-serialized observer used to re-check scope/generation/epoch after async work. */
  observation?: RetryQueueMemoryProviderObservation;
}

export interface RetryQueueRawMemorySourceEvidence {
  schemaVersion: 1;
  source: 'memory';
  readStatus: RetryQueueMemoryReadStatus;
  ownerStatus: 'owner-proven' | 'mixed' | 'unverified';
  ownerUserId: string;
  /** Current-owner rows are fully enumerated and safe; proven-foreign rows do not invalidate this. */
  ownerComplete?: boolean;
  provider?: RetryQueueMemoryProviderEvidence;
  restorable: false;
  selection: 'none';
  independentSource: true;
  encoding: 'lossless-tagged-json-v1';
  itemCount: number | null;
  ownerItemCount: number | null;
  foreignItemCount: number | null;
  unknownOwnerItemCount: number | null;
  unsupportedItemCount?: number | null;
  byteLength: number | null;
  rawTextIncluded: false;
  rawJson: string | null;
  rawDigest: string | null;
  preservationFailure: RetryQueueMemoryPreservationFailure | null;
}

export interface RetryQueueRawMemoryCoverage {
  source: 'memory';
  status: RetryQueueMemoryReadStatus;
  ownerScoped: boolean;
  complete: boolean;
  /** Current-owner projection completeness, independent from source purity. */
  ownerComplete?: boolean;
  provider?: RetryQueueMemoryProviderEvidence;
  restorable: false;
  mergedIntoRestorableQueue: false;
  itemCount: number | null;
  ownerItemCount: number | null;
  foreignItemCount?: number | null;
  unknownOwnerItemCount?: number | null;
  unsupportedItemCount?: number | null;
  memoryOnlyItemCount: number | null;
  conflictCount: number | null;
  unprovableItemCount: number | null;
  fullRecoveryEligible: boolean;
  preservationFailure: RetryQueueMemoryPreservationFailure | null;
}

export interface RetryQueueForeignEvidenceCoverage {
  status: 'none' | 'present' | 'unverified';
  memoryItemCount: number | null;
  indexedDBItemCount: number | null;
  localStorageItemCount: number | null;
  consistent: boolean | null;
  excludedFromOwnerProjection: true;
  payloadIncluded: false;
}

export type RetryQueueIndexedDbReadStatus =
  | 'parsed'
  | 'missing'
  | 'store-missing'
  | 'blocked'
  | 'read-error';

export interface RetryQueueDiskCoverage {
  indexedDB: RetryQueueIndexedDbReadStatus;
  localStorage: 'parsed' | 'missing';
}

export interface RetryQueueRemovalFenceRawEntry {
  source: 'per-key';
  storageKey: string;
  raw: string;
  record: RetryQueuePersistedRemovalFenceRecord;
}

export interface RetryQueueRemovalFenceJournalCoverage {
  source: 'localStorage';
  storageKeyPrefix: string;
  scanStatus: 'parsed' | 'missing' | 'unstable' | 'read-error' | 'unavailable';
  ownerScoped: boolean;
  complete: boolean;
  stable: boolean;
  scannedKeyCount: number;
  ownerEntryCount: number;
  pendingOwnerEntryCount: number;
  settledOwnerEntryCount: number;
  foreignEntryCount: number;
  malformedEntryCount: number;
  readErrorCount: number;
  legacyGlobalPresent: boolean;
}

/** Per-key removal fence journal bytes; inspect evidence only, never merged into the queue. */
export interface RetryQueueRemovalFenceJournalEvidence {
  schemaVersion: 1;
  source: 'localStorage';
  storageKeyPrefix: string;
  ownerUserId: string;
  capturedAt: string;
  entries: RetryQueueRemovalFenceRawEntry[];
  coverage: RetryQueueRemovalFenceJournalCoverage;
}

export interface RetryQueueExportCoverage {
  schemaVersion: 2;
  ownerUserId: string | null;
  retryQueueContainsMemoryRows: false;
  /** All queue sources were fully enumerated/validated for the current owner. */
  ownerComplete?: boolean;
  disk?: RetryQueueDiskCoverage;
  memory: RetryQueueRawMemoryCoverage;
  foreign?: RetryQueueForeignEvidenceCoverage;
  removalFences?: RetryQueueRemovalFenceJournalCoverage;
}

export type RetryQueueRawFenceReadStatus = 'parsed' | 'missing' | 'malformed' | 'read-error';

export interface RetryQueueRawFenceProjection {
  queueItemId: string;
  entityType: string;
  operation: string;
  entityId: string;
  sourceUserId: string | null;
  operationId: string;
  lastFailure: RetryQueueLastFailure;
  createdAt: number;
}

export interface RetryQueueRawFenceEvidence {
  source: 'localStorage' | 'sessionStorage';
  readStatus: RetryQueueRawFenceReadStatus;
  ownerStatus: 'owner-proven' | 'unverified';
  fence: RetryQueueRawFenceProjection | null;
  rawTextIncluded: false;
}

export interface RetryQueueRawFenceDivergence {
  state: 'none' | 'identity' | 'recordedAt' | 'lastFailure';
  localRecordedAt: number | null;
  sessionRecordedAt: number | null;
}

export interface RetryQueueRawFenceCoverage {
  bothStoragesRead: boolean;
  ownerScoped: boolean;
  present: boolean;
  orphanStatus: 'matched' | 'orphan' | 'unverified';
  divergence: RetryQueueRawFenceDivergence;
  state: 'clear' | 'present' | 'divergent' | 'orphan' | 'unreadable';
  foreignFenceCount: number;
}

export interface RetryQueueRawFenceSection {
  localStorage: RetryQueueRawFenceEvidence;
  sessionStorage: RetryQueueRawFenceEvidence;
  coverage: RetryQueueRawFenceCoverage;
}

export interface RetryQueueRawEvidencePackage {
  /** v2 adds owner-scoped unknown-outcome fence evidence; v1 remains readable. */
  schemaVersion: 1 | 2;
  exportKind: 'retry-queue-raw-evidence';
  restorable: false;
  selection: 'none';
  ownerUserId: string;
  exportedAt: string;
  reason: RetryQueueRawInspectReason;
  sources: {
    indexedDB: RetryQueueRawSourceEvidence;
    localStorage: RetryQueueRawSourceEvidence;
    /** Optional for legacy v2 packages; new exports always include it. */
    memory?: RetryQueueRawMemorySourceEvidence;
  };
  /** Omitted only by legacy v1 packages. */
  fences?: RetryQueueRawFenceSection;
  /** Optional per-key removal fence journal bytes; inspect-only, never queued. */
  removalFenceJournal?: RetryQueueRemovalFenceJournalEvidence;
  coverage: {
    ownerScoped: boolean;
    bothSourcesRead: boolean;
    /** All queue sources were fully enumerated/validated for the current owner. */
    ownerComplete?: boolean;
    /** Optional for legacy v2 packages; new exports always include it. */
    memory?: RetryQueueRawMemoryCoverage;
    /** Independent foreign-row counts; payload bytes are never included. */
    foreign?: RetryQueueForeignEvidenceCoverage;
    /** Optional for legacy v2 packages; new exports always include it. */
    removalFences?: RetryQueueRemovalFenceJournalCoverage;
  };
}

/**
 * Shared completeness predicate for the raw inspect entry and the full-recovery caller.
 * v2 requires fence evidence to be readable and owner-scoped; divergent/orphan fences are
 * known states, not incompleteness. v1 keeps the legacy queue-source-only semantics.
 */
export function isRetryQueueRawEvidenceIncomplete(
  evidence: RetryQueueRawEvidencePackage,
): boolean {
  const memoryIncomplete = evidence.coverage.memory !== undefined
    && (!evidence.coverage.memory.complete
      || evidence.coverage.memory.status !== 'parsed'
      || !evidence.coverage.memory.ownerScoped);
  const removalFencesIncomplete = evidence.coverage.removalFences !== undefined
    && (!evidence.coverage.removalFences.complete
      || !evidence.coverage.removalFences.ownerScoped);
  const queueSourcesIncomplete = !evidence.coverage.ownerScoped
    || !evidence.coverage.bothSourcesRead
    || Object.values(evidence.sources).some(source =>
      source.readStatus !== 'parsed' || source.ownerStatus !== 'owner-proven')
    || memoryIncomplete
    || removalFencesIncomplete;
  if (evidence.schemaVersion < 2) return queueSourcesIncomplete;
  if (!evidence.fences) return true;
  const fenceCoverage = evidence.fences.coverage;
  return queueSourcesIncomplete
    || fenceCoverage.state === 'unreadable'
    || !fenceCoverage.bothStoragesRead
    || !fenceCoverage.ownerScoped;
}

/**
 * Reads both RetryQueue persistence surfaces without merging, repairing, or writing.
 * Items are owner-scoped projections, not a claim that the whole raw envelope is owned.
 */
interface RetryQueueRemovalFenceJournalPass {
  scanStatus: RetryQueueRemovalFenceJournalCoverage['scanStatus'];
  entries: RetryQueueRemovalFenceRawEntry[];
  rawPairs: Array<readonly [string, string | null]>;
  scannedKeyCount: number;
  pendingOwnerEntryCount: number;
  settledOwnerEntryCount: number;
  foreignEntryCount: number;
  malformedEntryCount: number;
  readErrorCount: number;
  legacyGlobalPresent: boolean;
}

function emptyRemovalFenceJournalPass(
  scanStatus: RetryQueueRemovalFenceJournalCoverage['scanStatus'],
): RetryQueueRemovalFenceJournalPass {
  return {
    scanStatus,
    entries: [],
    rawPairs: [],
    scannedKeyCount: 0,
    pendingOwnerEntryCount: 0,
    settledOwnerEntryCount: 0,
    foreignEntryCount: 0,
    malformedEntryCount: 0,
    readErrorCount: scanStatus === 'read-error' ? 1 : 0,
    legacyGlobalPresent: false,
  };
}

function readRemovalFenceJournalPass(ownerUserId: string): RetryQueueRemovalFenceJournalPass {
  if (typeof localStorage === 'undefined') {
    return emptyRemovalFenceJournalPass('unavailable');
  }
  const prefixes = [
    getRetryQueueRemovalFenceStorageKeyPrefix('pending'),
    getRetryQueueRemovalFenceStorageKeyPrefix('settled'),
  ];
  const keySet = new Set<string>();
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (typeof key === 'string' && prefixes.some(prefix => key.startsWith(prefix))) {
        keySet.add(key);
      }
    }
  } catch {
    return emptyRemovalFenceJournalPass('read-error');
  }
  const keys = [...keySet].sort();
  const entries: RetryQueueRemovalFenceRawEntry[] = [];
  const rawPairs: Array<readonly [string, string | null]> = [];
  let pendingOwnerEntryCount = 0;
  let settledOwnerEntryCount = 0;
  let foreignEntryCount = 0;
  let malformedEntryCount = 0;
  let readErrorCount = 0;
  for (const key of keys) {
    let raw: string | null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      readErrorCount += 1;
      rawPairs.push([key, null]);
      continue;
    }
    rawPairs.push([key, raw]);
    if (raw === null) {
      readErrorCount += 1;
      continue;
    }
    const parsed = parseRetryQueueRemovalFenceStorageEntry(key, raw);
    if (parsed.status === 'missing') {
      readErrorCount += 1;
      continue;
    }
    if (parsed.status !== 'parsed') {
      malformedEntryCount += 1;
      continue;
    }
    if (parsed.record.ownerUserId !== ownerUserId) {
      foreignEntryCount += 1;
      continue;
    }
    entries.push({
      source: 'per-key',
      storageKey: key,
      raw: parsed.raw,
      record: parsed.record,
    });
    if (parsed.record.state === 'pending') pendingOwnerEntryCount += 1;
    else settledOwnerEntryCount += 1;
  }

  let legacyGlobalPresent = false;
  try {
    legacyGlobalPresent = localStorage.getItem(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY) !== null;
  } catch {
    readErrorCount += 1;
  }

  const scanStatus: RetryQueueRemovalFenceJournalCoverage['scanStatus'] = readErrorCount > 0
    ? 'read-error'
    : keys.length === 0 && !legacyGlobalPresent
      ? 'missing'
      : 'parsed';
  return {
    scanStatus,
    entries,
    rawPairs,
    scannedKeyCount: keys.length,
    pendingOwnerEntryCount,
    settledOwnerEntryCount,
    foreignEntryCount,
    malformedEntryCount,
    readErrorCount,
    legacyGlobalPresent,
  };
}

function sameRemovalFenceJournalPass(
  left: RetryQueueRemovalFenceJournalPass,
  right: RetryQueueRemovalFenceJournalPass,
): boolean {
  if (left.rawPairs.length !== right.rawPairs.length) return false;
  for (let index = 0; index < left.rawPairs.length; index += 1) {
    const leftPair = left.rawPairs[index];
    const rightPair = right.rawPairs[index];
    if (!leftPair || !rightPair || leftPair[0] !== rightPair[0] || leftPair[1] !== rightPair[1]) {
      return false;
    }
  }
  return left.readErrorCount === right.readErrorCount
    && left.malformedEntryCount === right.malformedEntryCount
    && left.legacyGlobalPresent === right.legacyGlobalPresent;
}

function buildRemovalFenceJournalEvidence(
  ownerUserId: string,
  pass: RetryQueueRemovalFenceJournalPass,
  stable: boolean,
): RetryQueueRemovalFenceJournalEvidence {
  const scanFailed = pass.scanStatus === 'read-error' || pass.scanStatus === 'unavailable';
  const ownerScoped = stable && !scanFailed
    && pass.readErrorCount === 0
    && pass.malformedEntryCount === 0;
  const complete = ownerScoped && !pass.legacyGlobalPresent;
  const scanStatus = !stable && !scanFailed ? 'unstable' : pass.scanStatus;
  const entries = [...pass.entries].sort((left, right) => left.storageKey.localeCompare(right.storageKey));
  const coverage: RetryQueueRemovalFenceJournalCoverage = {
    source: 'localStorage',
    storageKeyPrefix: RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX,
    scanStatus,
    ownerScoped,
    complete,
    stable,
    scannedKeyCount: pass.scannedKeyCount,
    ownerEntryCount: entries.length,
    pendingOwnerEntryCount: pass.pendingOwnerEntryCount,
    settledOwnerEntryCount: pass.settledOwnerEntryCount,
    foreignEntryCount: pass.foreignEntryCount,
    malformedEntryCount: pass.malformedEntryCount,
    readErrorCount: pass.readErrorCount,
    legacyGlobalPresent: pass.legacyGlobalPresent,
  };
  return {
    schemaVersion: 1,
    source: 'localStorage',
    storageKeyPrefix: RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX,
    ownerUserId,
    capturedAt: new Date().toISOString(),
    entries,
    coverage,
  };
}

/** Explicit owner-scoped scan of immutable per-key removal fences; never mutates storage or queue. */
export function readRetryQueueRemovalFenceJournal(
  ownerUserId: string,
): RetryQueueRemovalFenceJournalEvidence {
  const normalizedOwner = ownerUserId.trim();
  if (!normalizedOwner) {
    throw new Error('RetryQueue removal fence journal requires an owner');
  }
  let previous = readRemovalFenceJournalPass(normalizedOwner);
  if (previous.scanStatus === 'unavailable') {
    return buildRemovalFenceJournalEvidence(normalizedOwner, previous, false);
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const next = readRemovalFenceJournalPass(normalizedOwner);
    if (sameRemovalFenceJournalPass(previous, next)) {
      return buildRemovalFenceJournalEvidence(normalizedOwner, next, true);
    }
    previous = next;
  }
  return buildRemovalFenceJournalEvidence(normalizedOwner, previous, false);
}

/**
 * Validates an imported removal fence journal without writing storage or queue state.
 * Returns null only when a legacy backup did not carry the journal field at all.
 */
export function decodeRetryQueueRemovalFenceJournalForRestore(
  value: unknown,
  expectedOwnerUserId: string,
): RetryQueueRemovalFenceRawEntry[] | null {
  if (!expectedOwnerUserId) {
    throw new Error('RetryQueue removal fence restore requires an owner');
  }
  if (value === undefined) return null;
  if (!isRecord(value)
    || value['schemaVersion'] !== 1
    || value['source'] !== 'localStorage'
    || value['storageKeyPrefix'] !== RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX
    || value['ownerUserId'] !== expectedOwnerUserId) {
    throw new Error('RetryQueue removal fence journal evidence is invalid');
  }
  const coverage = value['coverage'];
  if (!isRecord(coverage)
    || coverage['source'] !== 'localStorage'
    || coverage['storageKeyPrefix'] !== RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX
    || coverage['ownerScoped'] !== true
    || coverage['complete'] !== true
    || coverage['stable'] !== true
    || coverage['legacyGlobalPresent'] !== false
    || coverage['malformedEntryCount'] !== 0
    || coverage['readErrorCount'] !== 0
    || (coverage['scanStatus'] !== 'parsed' && coverage['scanStatus'] !== 'missing')
    || typeof coverage['ownerEntryCount'] !== 'number'
    || typeof coverage['pendingOwnerEntryCount'] !== 'number'
    || typeof coverage['settledOwnerEntryCount'] !== 'number') {
    throw new Error('RetryQueue removal fence journal coverage is incomplete');
  }
  const rawEntries = value['entries'];
  if (!Array.isArray(rawEntries)) {
    throw new Error('RetryQueue removal fence journal entries are invalid');
  }
  const seenStorageKeys = new Set<string>();
  const entries: RetryQueueRemovalFenceRawEntry[] = [];
  let pendingCount = 0;
  let settledCount = 0;
  for (const rawEntry of rawEntries) {
    if (!isRecord(rawEntry)
      || rawEntry['source'] !== 'per-key'
      || typeof rawEntry['storageKey'] !== 'string'
      || typeof rawEntry['raw'] !== 'string'
      || !isRecord(rawEntry['record'])) {
      throw new Error('RetryQueue removal fence journal entry is invalid');
    }
    const storageKey = rawEntry['storageKey'];
    const raw = rawEntry['raw'];
    if (seenStorageKeys.has(storageKey)) {
      throw new Error('RetryQueue removal fence journal contains a duplicate key');
    }
    seenStorageKeys.add(storageKey);
    const parsed = parseRetryQueueRemovalFenceStorageEntry(storageKey, raw);
    if (parsed.status !== 'parsed' || parsed.record.ownerUserId !== expectedOwnerUserId) {
      throw new Error('RetryQueue removal fence journal entry is not owner-proven');
    }
    const supplied = rawEntry['record'];
    if (supplied['schemaVersion'] !== parsed.record.schemaVersion
      || supplied['ownerUserId'] !== parsed.record.ownerUserId
      || supplied['queueId'] !== parsed.record.queueId
      || supplied['digest'] !== parsed.record.digest
      || supplied['generation'] !== parsed.record.generation
      || supplied['state'] !== parsed.record.state
      || supplied['recordedAt'] !== parsed.record.recordedAt) {
      throw new Error('RetryQueue removal fence journal record does not match raw bytes');
    }
    if (parsed.record.state === 'pending') pendingCount += 1;
    else settledCount += 1;
    entries.push({
      source: 'per-key',
      storageKey,
      raw,
      record: parsed.record,
    });
  }
  if (coverage['ownerEntryCount'] !== entries.length
    || coverage['pendingOwnerEntryCount'] !== pendingCount
    || coverage['settledOwnerEntryCount'] !== settledCount) {
    throw new Error('RetryQueue removal fence journal counts do not match entries');
  }
  return entries;
}

export async function readRetryQueueRawEvidence(options: {
  ownerUserId: string;
  exportedAt?: string;
  reason?: RetryQueueRawInspectReason;
  readMemorySnapshot?: () => RetryQueueMemorySnapshot | RetryQueueMemorySnapshotReadResult
    | Promise<RetryQueueMemorySnapshot | RetryQueueMemorySnapshotReadResult>;
}): Promise<RetryQueueRawEvidencePackage> {
  const ownerUserId = options.ownerUserId.trim();
  if (!ownerUserId) {
    throw new Error('RetryQueue raw evidence requires an owner');
  }

  const [{ evidence: indexedDB, ownerQueueIds: indexedDbOwnerIds }, {
    evidence: localStorageEvidence,
    ownerQueueIds: localStorageOwnerIds,
  }] = await Promise.all([
    readIndexedDbSource(ownerUserId),
    readLocalStorageSource(ownerUserId),
  ]);
  const memoryRead = await resolveRetryQueueMemorySnapshot(options.readMemorySnapshot);
  const diskOwnerQueueIds = indexedDbOwnerIds !== null && localStorageOwnerIds !== null
    ? new Set([...indexedDbOwnerIds, ...localStorageOwnerIds])
    : null;
  let memory = await buildRetryQueueMemoryEvidence({
    ownerUserId,
    snapshot: memoryRead.snapshot,
    ...(memoryRead.provider ? { provider: memoryRead.provider } : {}),
    diskOwnerQueueIds,
  });
  const memoryObservation = memoryRead.observation;
  if (memoryObservation) {
    const observationCurrent = memoryObservation.isCurrent();
    const currentProvider = observationCurrent
      ? memoryRead.provider
      : memoryObservation.currentProvider();
    memoryObservation.cancel();
    if (!observationCurrent) {
      memory = await buildRetryQueueMemoryEvidence({
        ownerUserId,
        snapshot: { status: 'unknown' },
        ...(currentProvider ? { provider: currentProvider } : {}),
        diskOwnerQueueIds,
      });
    }
  }
  const removalFenceJournal = readRetryQueueRemovalFenceJournal(ownerUserId);
  const memoryProvider = memory.source.provider;
  const memoryExpected = memoryProvider?.status !== 'not-instantiated';
  return {
    schemaVersion: 2,
    exportKind: 'retry-queue-raw-evidence',
    restorable: false,
    selection: 'none',
    ownerUserId,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    reason: options.reason ?? 'retry-queue-export-divergence',
    sources: { indexedDB, localStorage: localStorageEvidence, memory: memory.source },
    fences: readFenceEvidence(ownerUserId, indexedDB, localStorageEvidence),
    removalFenceJournal,
    coverage: {
      ownerScoped: isOwnerScoped(indexedDB) && isOwnerScoped(localStorageEvidence),
      bothSourcesRead: indexedDB.readStatus === 'parsed' && localStorageEvidence.readStatus === 'parsed',
      ownerComplete: indexedDB.ownerComplete === true
        && localStorageEvidence.ownerComplete === true
        && memory.coverage.ownerComplete === true
        && removalFenceJournal.coverage.complete,
      memory: memory.coverage,
      foreign: buildRetryQueueForeignEvidenceCoverage({
        memoryItemCount: memory.source.foreignItemCount,
        indexedDBItemCount: indexedDB.foreignItemCount,
        localStorageItemCount: localStorageEvidence.foreignItemCount,
        memoryExpected,
        memoryKnown: memory.source.ownerComplete === true,
        indexedDBKnown: indexedDB.ownerComplete === true,
        localStorageKnown: localStorageEvidence.ownerComplete === true,
      }),
      removalFences: removalFenceJournal.coverage,
    },
  };
}

interface RetryQueueRawSourceReadResult {
  evidence: RetryQueueRawSourceEvidence;
  ownerQueueIds: string[] | null;
}

async function readIndexedDbSource(ownerUserId: string): Promise<RetryQueueRawSourceReadResult> {
  const opened = await openRetryQueueDatabase();
  if (opened.state === 'missing') {
    return { evidence: emptySource('indexedDB', 'missing'), ownerQueueIds: [] };
  }
  if (opened.state === 'error') {
    return { evidence: emptySource('indexedDB', 'read-error'), ownerQueueIds: null };
  }

  const db = opened.db;
  try {
    if (!db.objectStoreNames.contains(RETRY_QUEUE_STORE_NAME)) {
      return { evidence: emptySource('indexedDB', 'store-missing'), ownerQueueIds: null };
    }
    const rows = await readAllFromStore(db);
    return {
      evidence: classifySource('indexedDB', rows, ownerUserId),
      ownerQueueIds: collectOwnerQueueIds(rows, ownerUserId),
    };
  } catch {
    return { evidence: emptySource('indexedDB', 'read-error'), ownerQueueIds: null };
  } finally {
    db.close();
  }
}

async function readLocalStorageSource(ownerUserId: string): Promise<RetryQueueRawSourceReadResult> {
  if (typeof localStorage === 'undefined') {
    return { evidence: emptySource('localStorage', 'read-error'), ownerQueueIds: null };
  }

  let rawText: string | null;
  try {
    rawText = localStorage.getItem(RETRY_QUEUE_STORAGE_KEY);
  } catch {
    return { evidence: emptySource('localStorage', 'read-error'), ownerQueueIds: null };
  }
  if (rawText === null) {
    return { evidence: emptySource('localStorage', 'missing'), ownerQueueIds: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { evidence: emptySource('localStorage', 'malformed'), ownerQueueIds: null };
  }

  const items = readQueueItems(parsed);
  if (!items) {
    return { evidence: emptySource('localStorage', 'malformed'), ownerQueueIds: null };
  }
  return {
    evidence: classifySource('localStorage', items, ownerUserId),
    ownerQueueIds: collectOwnerQueueIds(items, ownerUserId),
  };
}

export interface RetryQueueMemoryEvidenceBuildOptions {
  ownerUserId: string;
  snapshot: RetryQueueMemorySnapshot | undefined;
  provider?: RetryQueueMemoryProviderEvidence;
  diskOwnerQueueIds?: ReadonlySet<string> | null;
}

export interface RetryQueueMemoryEvidenceBuildResult {
  source: RetryQueueRawMemorySourceEvidence;
  coverage: RetryQueueRawMemoryCoverage;
  ownerRows: Record<string, unknown>[];
}

export async function buildRetryQueueMemoryEvidence(
  options: RetryQueueMemoryEvidenceBuildOptions,
): Promise<RetryQueueMemoryEvidenceBuildResult> {
  const ownerUserId = options.ownerUserId.trim();
  if (!ownerUserId) {
    throw new Error('RetryQueue memory evidence requires an owner');
  }
  const snapshot = normalizeRetryQueueMemorySnapshot(options.snapshot);
  if (!snapshot || snapshot.status === 'unavailable' || snapshot.status === 'read-error') {
    return unavailableMemoryEvidence(
      ownerUserId,
      snapshot?.status ?? 'unavailable',
      options.provider,
    );
  }
  const snapshotUnknown = snapshot.status === 'unknown';
  const snapshotPartial = snapshot.status === 'partial';
  const snapshotItems = 'items' in snapshot ? snapshot.items : undefined;
  const diskOwnerQueueIds = options.diskOwnerQueueIds === undefined
    || options.diskOwnerQueueIds === null
    ? null
    : new Set(options.diskOwnerQueueIds);
  const snapshotForeignItemCount = readSnapshotExcludedCount(snapshot, 'foreignItemCount');
  const snapshotUnknownOwnerItemCount = readSnapshotExcludedCount(snapshot, 'unknownOwnerItemCount');
  if (snapshotUnknown && !Array.isArray(snapshotItems)) {
    const itemCount = snapshotForeignItemCount + snapshotUnknownOwnerItemCount;
    if (itemCount > 0) {
      return {
        source: {
          schemaVersion: 1,
          source: 'memory',
          readStatus: 'unknown',
          ownerStatus: 'mixed',
          ownerUserId,
          ownerComplete: false,
          ...(options.provider ? { provider: options.provider } : {}),
          restorable: false,
          selection: 'none',
          independentSource: true,
          encoding: 'lossless-tagged-json-v1',
          itemCount,
          ownerItemCount: 0,
          foreignItemCount: snapshotForeignItemCount,
          unknownOwnerItemCount: snapshotUnknownOwnerItemCount,
          byteLength: null,
          rawTextIncluded: false,
          rawJson: null,
          rawDigest: null,
          preservationFailure: null,
        },
        coverage: {
          source: 'memory',
          status: 'unknown',
          ownerScoped: false,
          complete: false,
          ownerComplete: false,
          ...(options.provider ? { provider: options.provider } : {}),
          restorable: false,
          mergedIntoRestorableQueue: false,
          itemCount,
          ownerItemCount: 0,
          memoryOnlyItemCount: diskOwnerQueueIds === null ? null : 0,
          conflictCount: null,
          unprovableItemCount: null,
          fullRecoveryEligible: false,
          preservationFailure: null,
        },
        ownerRows: [],
      };
    }
    return unavailableMemoryEvidence(ownerUserId, 'unknown', options.provider);
  }

  const rows = Array.isArray(snapshotItems) ? snapshotItems : [];
  if (snapshotUnknown
    && rows.length === 0
    && snapshotForeignItemCount === 0
    && snapshotUnknownOwnerItemCount === 0) {
    return unavailableMemoryEvidence(ownerUserId, 'unknown', options.provider);
  }
  const ownerRows: Record<string, unknown>[] = [];
  let foreignItemCount = snapshotForeignItemCount;
  let unknownOwnerItemCount = snapshotUnknownOwnerItemCount;
  let itemsContainNonOwnerRow = false;
  for (const row of rows) {
    if (!isRecord(row)) {
      itemsContainNonOwnerRow = true;
      unknownOwnerItemCount += 1;
      continue;
    }
    const ownerRead = readOwnEnumerableDataProperty(row, 'sourceUserId');
    if (!ownerRead.accessible || !ownerRead.present) {
      itemsContainNonOwnerRow = true;
      unknownOwnerItemCount += 1;
      continue;
    }
    const ownerKind: RetryQueueRowOwnerKind = resolveRetryQueueRowOwner(ownerRead.value, ownerUserId);
    if (ownerKind === 'owner') ownerRows.push(row);
    else {
      itemsContainNonOwnerRow = true;
      if (ownerKind === 'foreign') foreignItemCount += 1;
      else unknownOwnerItemCount += 1;
    }
  }
  if ((snapshot.status === 'ready' || snapshot.status === 'partial') && itemsContainNonOwnerRow) {
    return unavailableMemoryEvidence(ownerUserId, 'unknown', options.provider);
  }

  const totalInputItemCount = rows.length + snapshotForeignItemCount + snapshotUnknownOwnerItemCount;
  const ownerStatus: RetryQueueRawMemorySourceEvidence['ownerStatus'] = totalInputItemCount === 0
    ? 'owner-proven'
    : foreignItemCount > 0 || unknownOwnerItemCount > 0
      ? 'mixed'
      : ownerRows.length > 0
        ? 'owner-proven'
        : 'mixed';
  let readStatus: RetryQueueMemoryReadStatus = snapshotUnknown
    ? 'unknown'
    : snapshotPartial || ownerStatus !== 'owner-proven'
      ? 'partial'
      : 'parsed';
  let rawJson: string | null = null;
  let rawDigest: string | null = null;
  let byteLength: number | null = null;
  let preservationFailure: RetryQueueMemoryPreservationFailure | null = null;
  let capturedOwnerRows: Record<string, unknown>[] = [];
  try {
    const encoded = encodeRetryQueueStructuredRawRows(ownerRows);
    // Compare/evaluate only the immutable snapshot represented by the actual sidecar
    // bytes. Decoding the tagged payload preserves Map/Set and rejects accessors without
    // ever observing later in-memory mutation during the async digest await.
    const decoded = decodeRetryQueueStructuredRawRows(encoded.rawJson);
    if (!Array.isArray(decoded) || decoded.some(row => !isRecord(row))) {
      throw new Error('RetryQueue memory evidence decode shape mismatch');
    }
    capturedOwnerRows = decoded as Record<string, unknown>[];
    const digest = await digestRetryQueueStructuredRawRows(encoded.rawJson);
    rawJson = encoded.rawJson;
    rawDigest = digest;
    byteLength = encoded.byteLength;
  } catch (error) {
    readStatus = 'read-error';
    rawJson = null;
    rawDigest = null;
    byteLength = null;
    capturedOwnerRows = [];
    const code = (error as { code?: unknown } | null)?.code;
    preservationFailure = code === 'unsupported-source-value'
      ? 'unsupported-source-value'
      : code === 'source-too-large' || code === 'decode-budget-exceeded'
        ? 'budget-exceeded'
        : code === 'digest-unavailable'
          ? 'digest-unavailable'
          : 'codec-error';
  }

  const memoryOnlyItemCount = diskOwnerQueueIds === null
    ? null
    : capturedOwnerRows.length === 0 && ownerRows.length > 0
      ? null
      : capturedOwnerRows.reduce((count, row) => {
        const idRead = readOwnEnumerableDataProperty(row, 'id');
        const id = idRead.accessible && idRead.present ? idRead.value : null;
        return count + (typeof id === 'string' && id.length > 0
          && diskOwnerQueueIds.has(id) ? 0 : 1);
      }, 0);
  const ownerRowsStructurallyValid = ownerRows.every(row => hasSafeOwnerRowIdentity(row));
  const partialHasVerifiedExclusion = !snapshotPartial
    || foreignItemCount > 0
    || unknownOwnerItemCount > 0;
  const partialItemsContainOnlyOwnerRows = !snapshotPartial || ownerRows.length === rows.length;
  const ownerComplete = (!options.provider || options.provider.status === 'active')
    && !snapshotUnknown
    && unknownOwnerItemCount === 0
    && readStatus !== 'read-error'
    && ownerRowsStructurallyValid
    && partialHasVerifiedExclusion
    && partialItemsContainOnlyOwnerRows;
  const ownerScoped = !snapshotUnknown
    && !snapshotPartial
    && readStatus === 'parsed'
    && ownerStatus === 'owner-proven';
  const source: RetryQueueRawMemorySourceEvidence = {
    schemaVersion: 1,
    source: 'memory',
    readStatus,
    ownerStatus,
    ownerUserId,
    ownerComplete,
    ...(options.provider ? { provider: options.provider } : {}),
    restorable: false,
    selection: 'none',
    independentSource: true,
    encoding: 'lossless-tagged-json-v1',
    itemCount: totalInputItemCount,
    ownerItemCount: ownerRows.length,
    foreignItemCount,
    unknownOwnerItemCount,
    unsupportedItemCount: readStatus === 'read-error' ? null : 0,
    byteLength,
    rawTextIncluded: false,
    rawJson,
    rawDigest,
    preservationFailure,
  };
  return {
    source,
    coverage: {
      source: 'memory',
      status: readStatus,
      ownerScoped,
      complete: ownerScoped,
      ownerComplete,
      ...(options.provider ? { provider: options.provider } : {}),
      restorable: false,
      mergedIntoRestorableQueue: false,
      itemCount: source.itemCount,
      ownerItemCount: source.ownerItemCount,
      foreignItemCount,
      unknownOwnerItemCount,
      unsupportedItemCount: source.unsupportedItemCount ?? null,
      memoryOnlyItemCount,
      conflictCount: null,
      unprovableItemCount: null,
      fullRecoveryEligible: false,
      preservationFailure,
    },
    ownerRows: capturedOwnerRows,
  };
}

function unavailableMemoryEvidence(
  ownerUserId: string,
  status: Exclude<RetryQueueMemoryReadStatus, 'parsed' | 'partial'>,
  provider?: RetryQueueMemoryProviderEvidence,
): RetryQueueMemoryEvidenceBuildResult {
  const source: RetryQueueRawMemorySourceEvidence = {
    schemaVersion: 1,
    source: 'memory',
    readStatus: status,
    ownerStatus: 'unverified',
    ownerUserId,
    ownerComplete: false,
    ...(provider ? { provider } : {}),
    restorable: false,
    selection: 'none',
    independentSource: true,
    encoding: 'lossless-tagged-json-v1',
    itemCount: null,
    ownerItemCount: null,
    foreignItemCount: null,
    unknownOwnerItemCount: null,
    unsupportedItemCount: null,
    byteLength: null,
    rawTextIncluded: false,
    rawJson: null,
    rawDigest: null,
    preservationFailure: null,
  };
  return {
    source,
    coverage: {
      source: 'memory',
      status,
      ownerScoped: false,
      complete: false,
      ownerComplete: false,
      ...(provider ? { provider } : {}),
      restorable: false,
      mergedIntoRestorableQueue: false,
      itemCount: null,
      ownerItemCount: null,
      foreignItemCount: null,
      unknownOwnerItemCount: null,
      unsupportedItemCount: null,
      memoryOnlyItemCount: null,
      conflictCount: null,
      unprovableItemCount: null,
      fullRecoveryEligible: false,
      preservationFailure: null,
    },
    ownerRows: [],
  };
}

async function resolveRetryQueueMemorySnapshot(
  reader: (() => RetryQueueMemorySnapshot | RetryQueueMemorySnapshotReadResult
    | Promise<RetryQueueMemorySnapshot | RetryQueueMemorySnapshotReadResult>) | undefined,
): Promise<{
  snapshot: RetryQueueMemorySnapshot;
  provider?: RetryQueueMemoryProviderEvidence;
  observation?: RetryQueueMemoryProviderObservation;
}> {
  if (!reader) return { snapshot: { status: 'unavailable' } };
  try {
    const value: unknown = await reader();
    if (isRecord(value)) {
      const providerRead = readOwnEnumerableDataProperty(value, 'provider');
      const snapshotRead = readOwnEnumerableDataProperty(value, 'snapshot');
      if (providerRead.present || snapshotRead.present) {
        const provider = providerRead.present
          ? normalizeRetryQueueMemoryProviderEvidence(providerRead.value)
          : null;
        const snapshot = snapshotRead.present
          ? normalizeRetryQueueMemorySnapshot(snapshotRead.value)
          : { status: 'unknown' as const };
        if (!provider) return { snapshot: { status: 'unknown' } };
        const observationRead = readOwnEnumerableDataProperty(value, 'observation');
        if (observationRead.present) {
          const observation = normalizeRetryQueueMemoryProviderObservation(observationRead.value, provider);
          if (!observation) return { snapshot: { status: 'unknown' }, provider };
          return { snapshot, provider, observation };
        }
        return { snapshot, provider };
      }
    }
    return { snapshot: normalizeRetryQueueMemorySnapshot(value) };
  } catch {
    return { snapshot: { status: 'read-error' } };
  }
}

export function normalizeRetryQueueMemoryProviderEvidence(
  value: unknown,
): RetryQueueMemoryProviderEvidence | null {
  if (!isRecord(value)) return null;
  const read = (key: string) => readOwnEnumerableDataProperty(value, key);
  const schemaVersion = read('schemaVersion');
  const status = read('status');
  const scopeId = read('scopeId');
  const scopeKind = read('scopeKind');
  const scopeGeneration = read('scopeGeneration');
  const registrationEpoch = read('registrationEpoch');
  const registrationCount = read('registrationCount');
  const activeProviderCount = read('activeProviderCount');
  const requestedScopeProviderCount = read('requestedScopeProviderCount');
  if (!schemaVersion.present || schemaVersion.value !== 1
    || !status.present || typeof status.value !== 'string'
    || !['active', 'not-instantiated', 'destroyed', 'scope-mismatch', 'ambiguous'].includes(status.value)
    || !scopeId.present || typeof scopeId.value !== 'string' || scopeId.value.trim().length === 0
    || !scopeKind.present || (scopeKind.value !== 'environment' && scopeKind.value !== 'injector')
    || !scopeGeneration.present || !isNonNegativeSafeInteger(scopeGeneration.value)
    || !registrationEpoch.present
    || !(registrationEpoch.value === null
      || (isNonNegativeSafeInteger(registrationEpoch.value) && registrationEpoch.value >= 1))
    || !registrationCount.present || !isNonNegativeSafeInteger(registrationCount.value)
    || !activeProviderCount.present || !isNonNegativeSafeInteger(activeProviderCount.value)
    || !requestedScopeProviderCount.present
    || !isNonNegativeSafeInteger(requestedScopeProviderCount.value)) return null;
  if (activeProviderCount.value > registrationCount.value
    || requestedScopeProviderCount.value > activeProviderCount.value) return null;
  const isActive = status.value === 'active';
  if (isActive && (scopeGeneration.value < 1
    || registrationEpoch.value === null
    || registrationCount.value < registrationEpoch.value
    || registrationCount.value < 1
    || activeProviderCount.value < 1
    || requestedScopeProviderCount.value !== 1)) return null;
  if (!isActive && registrationEpoch.value !== null) return null;
  if (status.value === 'not-instantiated'
    && (activeProviderCount.value !== 0 || requestedScopeProviderCount.value !== 0)) return null;
  if (status.value === 'destroyed'
    && (scopeGeneration.value < 1
      || registrationCount.value < 1
      || requestedScopeProviderCount.value !== 0)) return null;
  if (status.value === 'scope-mismatch'
    && (activeProviderCount.value < 1 || requestedScopeProviderCount.value !== 0)) return null;
  if (status.value === 'ambiguous'
    && (scopeGeneration.value < 1
      || registrationCount.value < 1
      || requestedScopeProviderCount.value < 1
      || activeProviderCount.value < requestedScopeProviderCount.value)) return null;
  return {
    schemaVersion: 1,
    status: status.value as RetryQueueMemoryProviderStatus,
    scopeId: scopeId.value,
    scopeKind: scopeKind.value,
    scopeGeneration: scopeGeneration.value,
    registrationEpoch: registrationEpoch.value as number | null,
    registrationCount: registrationCount.value,
    activeProviderCount: activeProviderCount.value,
    requestedScopeProviderCount: requestedScopeProviderCount.value,
  };
}

export function sameRetryQueueMemoryProviderIdentity(
  left: RetryQueueMemoryProviderEvidence,
  right: RetryQueueMemoryProviderEvidence,
): boolean {
  return left.scopeId === right.scopeId
    && left.scopeKind === right.scopeKind
    && left.scopeGeneration === right.scopeGeneration
    && left.registrationEpoch === right.registrationEpoch;
}

export function normalizeRetryQueueMemoryProviderObservation(
  value: unknown,
  expectedProvider?: RetryQueueMemoryProviderEvidence,
): RetryQueueMemoryProviderObservation | null {
  if (!isRecord(value)) return null;
  const providerRead = readOwnEnumerableDataProperty(value, 'provider');
  const provider = providerRead.present
    ? normalizeRetryQueueMemoryProviderEvidence(providerRead.value)
    : null;
  if (!provider || (expectedProvider && !sameRetryQueueMemoryProviderIdentity(provider, expectedProvider))) {
    return null;
  }
  const isCurrentRead = readOwnEnumerableDataProperty(value, 'isCurrent');
  const currentProviderRead = readOwnEnumerableDataProperty(value, 'currentProvider');
  const cancelRead = readOwnEnumerableDataProperty(value, 'cancel');
  if (!isCurrentRead.present || typeof isCurrentRead.value !== 'function'
    || !currentProviderRead.present || typeof currentProviderRead.value !== 'function'
    || !cancelRead.present || typeof cancelRead.value !== 'function') return null;
  const isCurrent = isCurrentRead.value as () => unknown;
  const currentProvider = currentProviderRead.value as () => unknown;
  const cancel = cancelRead.value as () => unknown;
  let canceled = false;
  return {
    provider,
    isCurrent: () => {
      if (canceled) return false;
      try {
        return isCurrent.call(value) === true;
      } catch {
        return false;
      }
    },
    currentProvider: () => {
      try {
        return normalizeRetryQueueMemoryProviderEvidence(currentProvider.call(value)) ?? provider;
      } catch {
        return provider;
      }
    },
    cancel: () => {
      if (canceled) return;
      canceled = true;
      try {
        cancel.call(value);
      } catch {
        // Cancellation is a boundary signal; a throwing observer still stays canceled.
      }
    },
  };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Runtime boundary for memory snapshots: malformed shapes fail closed as unknown. */
export function normalizeRetryQueueMemorySnapshot(value: unknown): RetryQueueMemorySnapshot {
  if (!isRecord(value)) return { status: 'unknown' };
  const statusRead = readOwnEnumerableDataProperty(value, 'status');
  if (!statusRead.accessible || !statusRead.present || typeof statusRead.value !== 'string') {
    return { status: 'unknown' };
  }
  if (statusRead.value === 'unavailable' || statusRead.value === 'read-error') {
    return { status: statusRead.value };
  }
  switch (statusRead.value) {
    case 'ready':
      return normalizeReadyMemorySnapshot(value);
    case 'partial':
      return normalizePartialMemorySnapshot(value);
    case 'unknown':
      return normalizeUnknownMemorySnapshot(value);
    default:
      return { status: 'unknown' };
  }
}

function normalizeReadyMemorySnapshot(
  snapshot: Record<string, unknown>,
): RetryQueueMemorySnapshot {
  const items = readOptionalSnapshotItems(snapshot);
  return items.valid && items.present
    ? { status: 'ready', items: items.value }
    : { status: 'unknown' };
}

function normalizePartialMemorySnapshot(
  snapshot: Record<string, unknown>,
): RetryQueueMemorySnapshot {
  const items = readOptionalSnapshotItems(snapshot);
  const foreignItemCount = readOptionalSnapshotCount(snapshot, 'foreignItemCount');
  const unknownOwnerItemCount = readOptionalSnapshotCount(snapshot, 'unknownOwnerItemCount');
  if (!items.valid || !items.present
    || !foreignItemCount.valid || !foreignItemCount.present
    || !unknownOwnerItemCount.valid || !unknownOwnerItemCount.present) {
    return { status: 'unknown' };
  }
  return {
    status: 'partial',
    items: items.value,
    foreignItemCount: foreignItemCount.value,
    unknownOwnerItemCount: unknownOwnerItemCount.value,
  };
}

function normalizeUnknownMemorySnapshot(
  snapshot: Record<string, unknown>,
): RetryQueueMemorySnapshot {
  const items = readOptionalSnapshotItems(snapshot);
  const foreignItemCount = readOptionalSnapshotCount(snapshot, 'foreignItemCount');
  const unknownOwnerItemCount = readOptionalSnapshotCount(snapshot, 'unknownOwnerItemCount');
  if (!items.valid || !foreignItemCount.valid || !unknownOwnerItemCount.valid) {
    return { status: 'unknown' };
  }
  const result: Extract<RetryQueueMemorySnapshot, { status: 'unknown' }> = { status: 'unknown' };
  if (items.present) result.items = items.value;
  if (foreignItemCount.present) result.foreignItemCount = foreignItemCount.value;
  if (unknownOwnerItemCount.present) result.unknownOwnerItemCount = unknownOwnerItemCount.value;
  return result;
}

function readOptionalSnapshotItems(
  snapshot: Record<string, unknown>,
): { valid: boolean; present: boolean; value: unknown[] } {
  const read = readOwnEnumerableDataProperty(snapshot, 'items');
  if (!read.accessible) return { valid: false, present: true, value: [] };
  if (!read.present) return { valid: true, present: false, value: [] };
  if (!Array.isArray(read.value)) return { valid: false, present: true, value: [] };
  return { valid: true, present: true, value: read.value };
}

function readOptionalSnapshotCount(
  snapshot: Record<string, unknown>,
  key: 'foreignItemCount' | 'unknownOwnerItemCount',
): { valid: boolean; present: boolean; value: number } {
  const read = readOwnEnumerableDataProperty(snapshot, key);
  if (!read.accessible) return { valid: false, present: true, value: 0 };
  if (!read.present) return { valid: true, present: false, value: 0 };
  if (typeof read.value !== 'number' || !Number.isSafeInteger(read.value) || read.value < 0) {
    return { valid: false, present: true, value: 0 };
  }
  return { valid: true, present: true, value: read.value };
}

function readSnapshotExcludedCount(
  snapshot: RetryQueueMemorySnapshot,
  key: 'foreignItemCount' | 'unknownOwnerItemCount',
): number {
  const value = (snapshot as { foreignItemCount?: unknown; unknownOwnerItemCount?: unknown })[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function collectOwnerQueueIds(rows: unknown[], ownerUserId: string): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const ownerRead = readOwnEnumerableDataProperty(row, 'sourceUserId');
    if (!ownerRead.accessible || !ownerRead.present
      || resolveRetryQueueRowOwner(ownerRead.value, ownerUserId) !== 'owner') {
      continue;
    }
    const idRead = readOwnEnumerableDataProperty(row, 'id');
    const id = idRead.accessible && idRead.present ? idRead.value : null;
    if (typeof id === 'string' && id.length > 0) ids.add(id);
  }
  return [...ids].sort();
}

function readFenceEvidence(
  ownerUserId: string,
  indexedDB: RetryQueueRawSourceEvidence,
  localStorageEvidence: RetryQueueRawSourceEvidence,
): RetryQueueRawFenceSection {
  const snapshot = readRetryQueuePendingUnknownOutcomeFences();
  const ownerKey = pendingUnknownOutcomeFenceKey(ownerUserId);
  const localRecord = snapshot.records.find(record =>
    record.storageKind === 'local' && record.fence.ownerUserId === ownerUserId) ?? null;
  const sessionRecord = snapshot.records.find(record =>
    record.storageKind === 'session' && record.fence.ownerUserId === ownerUserId) ?? null;
  const localUnreadable = !isFenceStorageAvailable('local') || snapshot.malformedKeys.includes('local:*');
  const sessionUnreadable = !isFenceStorageAvailable('session') || snapshot.malformedKeys.includes('session:*');
  const localMalformed = snapshot.malformedKeys.includes(`local:${ownerKey}`);
  const sessionMalformed = snapshot.malformedKeys.includes(`session:${ownerKey}`);
  const localEvidence = fenceEvidence('localStorage', localRecord?.fence ?? null, localUnreadable, localMalformed);
  const sessionEvidence = fenceEvidence('sessionStorage', sessionRecord?.fence ?? null, sessionUnreadable, sessionMalformed);
  const foreignFenceCount = snapshot.records.filter(record => record.fence.ownerUserId !== ownerUserId).length;
  const foreignMalformed = snapshot.malformedKeys.some(key =>
    !key.endsWith(`:${ownerKey}`) && !key.endsWith(':*'));
  const divergence = resolveFenceDivergence(localEvidence.fence, sessionEvidence.fence);
  const present = localEvidence.fence !== null || sessionEvidence.fence !== null;
  const queueViewComplete = [indexedDB, localStorageEvidence].every(source =>
    (source.readStatus === 'parsed' || source.readStatus === 'missing') && isOwnerScoped(source));
  const orphanStatus = !present
    ? 'unverified'
    : !queueViewComplete
      ? 'unverified'
      : everyFenceHasQueueItem(localEvidence.fence, sessionEvidence.fence, indexedDB, localStorageEvidence)
        ? 'matched'
        : 'orphan';
  const unreadable = localEvidence.readStatus === 'read-error'
    || sessionEvidence.readStatus === 'read-error'
    || localEvidence.readStatus === 'malformed'
    || sessionEvidence.readStatus === 'malformed';
  return {
    localStorage: localEvidence,
    sessionStorage: sessionEvidence,
    coverage: {
      bothStoragesRead: localEvidence.readStatus !== 'read-error' && sessionEvidence.readStatus !== 'read-error',
      ownerScoped: foreignFenceCount === 0 && !foreignMalformed
        && localEvidence.readStatus !== 'read-error' && localEvidence.readStatus !== 'malformed'
        && sessionEvidence.readStatus !== 'read-error' && sessionEvidence.readStatus !== 'malformed',
      present,
      orphanStatus,
      divergence,
      state: unreadable
        ? 'unreadable'
        : orphanStatus === 'orphan'
          ? 'orphan'
          : divergence.state !== 'none'
            ? 'divergent'
            : present
              ? 'present'
              : 'clear',
      foreignFenceCount,
    },
  };
}

function fenceEvidence(
  source: 'localStorage' | 'sessionStorage',
  fence: RetryQueuePendingUnknownOutcomeFence | null,
  unreadable: boolean,
  malformed: boolean,
): RetryQueueRawFenceEvidence {
  if (unreadable) {
    return { source, readStatus: 'read-error', ownerStatus: 'unverified', fence: null, rawTextIncluded: false };
  }
  if (malformed) {
    return { source, readStatus: 'malformed', ownerStatus: 'unverified', fence: null, rawTextIncluded: false };
  }
  if (!fence) {
    return { source, readStatus: 'missing', ownerStatus: 'unverified', fence: null, rawTextIncluded: false };
  }
  return {
    source,
    readStatus: 'parsed',
    ownerStatus: 'owner-proven',
    fence: projectFence(fence),
    rawTextIncluded: false,
  };
}

function projectFence(fence: RetryQueuePendingUnknownOutcomeFence): RetryQueueRawFenceProjection {
  return {
    queueItemId: fence.queueItemId,
    entityType: fence.entityType,
    operation: fence.operation,
    entityId: fence.entityId,
    sourceUserId: fence.sourceUserId,
    operationId: fence.operationId,
    lastFailure: { ...fence.lastFailure },
    createdAt: fence.createdAt,
  };
}

function resolveFenceDivergence(
  local: RetryQueueRawFenceProjection | null,
  session: RetryQueueRawFenceProjection | null,
): RetryQueueRawFenceDivergence {
  const localRecordedAt = local?.lastFailure.recordedAt ?? null;
  const sessionRecordedAt = session?.lastFailure.recordedAt ?? null;
  if (!local || !session) return { state: 'none', localRecordedAt, sessionRecordedAt };
  if (local.queueItemId !== session.queueItemId || local.operationId !== session.operationId) {
    return { state: 'identity', localRecordedAt, sessionRecordedAt };
  }
  if (localRecordedAt !== sessionRecordedAt) {
    return { state: 'recordedAt', localRecordedAt, sessionRecordedAt };
  }
  if (local.lastFailure.errorType !== session.lastFailure.errorType
    || local.lastFailure.message !== session.lastFailure.message
    || local.lastFailure.remoteOutcome !== session.lastFailure.remoteOutcome) {
    return { state: 'lastFailure', localRecordedAt, sessionRecordedAt };
  }
  return { state: 'none', localRecordedAt, sessionRecordedAt };
}

function everyFenceHasQueueItem(
  localFence: RetryQueueRawFenceProjection | null,
  sessionFence: RetryQueueRawFenceProjection | null,
  indexedDB: RetryQueueRawSourceEvidence,
  localStorageEvidence: RetryQueueRawSourceEvidence,
): boolean {
  const fences = [localFence, sessionFence].filter(
    (fence): fence is RetryQueueRawFenceProjection => fence !== null,
  );
  if (fences.length === 0) return false;
  const queueItems = [...indexedDB.items, ...localStorageEvidence.items];
  return fences.every(fence => queueItems.some(item => fenceMatchesQueueItem(fence, item)));
}

function fenceMatchesQueueItem(
  fence: RetryQueueRawFenceProjection,
  item: Record<string, unknown>,
): boolean {
  const data = item['data'];
  return item['id'] === fence.queueItemId
    && item['type'] === fence.entityType
    && item['operation'] === fence.operation
    && isRecord(data)
    && data['id'] === fence.entityId
    && (item['sourceUserId'] ?? null) === fence.sourceUserId
    && item['operationId'] === fence.operationId;
}

function isFenceStorageAvailable(kind: 'local' | 'session'): boolean {
  try {
    return kind === 'local' ? !!globalThis.localStorage : !!globalThis.sessionStorage;
  } catch {
    return false;
  }
}

function readQueueItems(value: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(value)) {
    return value.every(isRecord) ? value as Record<string, unknown>[] : null;
  }
  if (!isRecord(value) || !Array.isArray(value['items'])) return null;
  return value['items'].every(isRecord) ? value['items'] as Record<string, unknown>[] : null;
}

/**
 * Every reason that JSON cannot represent losslessly is fatal. Date keeps its agreed ISO/null
 * contract and shared references keep duplicate JSON semantics, so only those two are exempt.
 */
function isFatalRowScanReason(type: RetryQueueRawUnsupportedValueType): type is RetryQueueRowFatalReason {
  return type !== 'date' && type !== 'shared-reference';
}

/** Shared row budget for the scanner and the iterative export canonical. */
export const RETRY_QUEUE_ROW_BUDGET = Object.freeze({
  maxNodes: 5_000,
  maxDepth: 100,
  maxPathLength: 1_024,
} as const);

const MAX_UNSUPPORTED_REASONS = 50;
const MAX_UNSUPPORTED_NODES = RETRY_QUEUE_ROW_BUDGET.maxNodes;
const MAX_UNSUPPORTED_DEPTH = RETRY_QUEUE_ROW_BUDGET.maxDepth;
const MAX_UNSUPPORTED_PATH_LENGTH = RETRY_QUEUE_ROW_BUDGET.maxPathLength;

interface UnsupportedScanResult {
  safe: boolean;
  fatal: RetryQueueRowFatalReason | null;
  shape: RetryQueueRawUnsupportedShape;
  normalizedOptionalUndefinedPaths: string[];
}

interface UnsupportedShapeAccumulator {
  reasons: Map<string, RetryQueueRawUnsupportedReason>;
  truncatedBy: RetryQueueRawUnsupportedShape['truncatedBy'];
}

function emptyUnsupportedShape(): RetryQueueRawUnsupportedShape {
  return { reasons: [], truncated: false, truncatedBy: null };
}

function createUnsupportedShapeAccumulator(): UnsupportedShapeAccumulator {
  return { reasons: new Map(), truncatedBy: null };
}

function addUnsupportedShape(
  accumulator: UnsupportedShapeAccumulator,
  shape: RetryQueueRawUnsupportedShape,
): void {
  if (shape.truncatedBy && accumulator.truncatedBy === null) accumulator.truncatedBy = shape.truncatedBy;
  for (const reason of shape.reasons) {
    const key = `${reason.path}\u0000${reason.type}`;
    const existing = accumulator.reasons.get(key);
    if (existing) {
      existing.count += reason.count;
      continue;
    }
    if (accumulator.reasons.size >= MAX_UNSUPPORTED_REASONS) {
      accumulator.truncatedBy ??= 'paths';
      continue;
    }
    accumulator.reasons.set(key, { ...reason });
  }
}

function finishUnsupportedShape(
  accumulator: UnsupportedShapeAccumulator,
): RetryQueueRawUnsupportedShape {
  return {
    reasons: Array.from(accumulator.reasons.values()).sort((left, right) =>
      left.path.localeCompare(right.path) || left.type.localeCompare(right.type)),
    truncated: accumulator.truncatedBy !== null,
    truncatedBy: accumulator.truncatedBy,
  };
}

/**
 * One owner-scoped, bounded pass. Cursor/generator frames keep the pending stack
 * bounded by depth instead of pushing every wide-array element or object key.
 */
function scanOwnerRow(row: Record<string, unknown>): UnsupportedScanResult {
  const reasons = new Map<string, RetryQueueRawUnsupportedReason>();
  let truncatedBy: RetryQueueRawUnsupportedShape['truncatedBy'] = null;
  let safe = true;
  let fatal: RetryQueueRowFatalReason | null = null;
  const normalizedOptionalUndefinedPaths = new Set<string>();
  const rowType = typeof row['type'] === 'string' ? row['type'] : null;
  let nodes = 1;
  const active = new WeakSet<object>();
  const visited = new WeakSet<object>();
  const stack: Array<{
    value: Record<string, unknown> | unknown[];
    path: string;
    depth: number;
    kind: QueueScanFrameKind;
    iterator: Generator<[string, unknown]>;
  }> = [];

  const record = (path: string, type: RetryQueueRawUnsupportedValueType): void => {
    // Fatal verdict is accumulated before the capped diagnostics list; a 51st fatal still counts.
    if (fatal === null && isFatalRowScanReason(type)) fatal = type;
    safe = false;
    const budgetType = type === 'nodes-limit' || type === 'path-length' || type === 'depth-limit';
    const safePath = path.length > MAX_UNSUPPORTED_PATH_LENGTH
      ? path.slice(0, MAX_UNSUPPORTED_PATH_LENGTH)
      : path;
    const key = `${safePath}\u0000${type}`;
    const existing = reasons.get(key);
    if (existing) {
      existing.count += 1;
      return;
    }
    if (reasons.size >= MAX_UNSUPPORTED_REASONS) {
      if (!budgetType) {
        truncatedBy ??= 'paths';
        return;
      }
      // Keep the hard reason cap: budget markers replace the oldest ordinary reason.
      const oldestKey = reasons.keys().next().value;
      if (oldestKey !== undefined) reasons.delete(oldestKey);
      truncatedBy ??= 'paths';
    }
    reasons.set(key, { path: safePath, type, count: 1 });
    if (type === 'nodes-limit') truncatedBy = 'nodes';
    else if (type === 'path-length') truncatedBy = 'path-length';
    else if (type === 'depth-limit') truncatedBy = 'depth';
  };

  active.add(row);
  visited.add(row);
  stack.push({ value: row, path: '$', depth: 0, kind: 'row', iterator: childEntries(row) });

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const next = frame.iterator.next();
    if (next.done) {
      active.delete(frame.value);
      stack.pop();
      continue;
    }
    const [key, child] = next.value;
    const childPath = Array.isArray(frame.value) ? `${frame.path}[${key}]` : `${frame.path}.${key}`;
    if (nodes >= MAX_UNSUPPORTED_NODES) {
      record(frame.path, 'nodes-limit');
      truncatedBy ??= 'nodes';
      break;
    }
    nodes += 1;
    if (frame.depth + 1 > MAX_UNSUPPORTED_DEPTH) {
      record(childPath, 'depth-limit');
      truncatedBy ??= 'depth';
      continue;
    }
    if (childPath.length > MAX_UNSUPPORTED_PATH_LENGTH) {
      record(childPath, 'path-length');
      truncatedBy ??= 'path-length';
      continue;
    }
    if (child === undefined && isWhitelistedOptionalUndefined(frame, key, rowType)) {
      normalizedOptionalUndefinedPaths.add(childPath);
      continue;
    }
    const unsupportedType = classifyUnsupportedValue(child);
    if (unsupportedType) {
      record(childPath, unsupportedType);
      continue;
    }
    if (child === null || typeof child !== 'object') continue;
    const childObject = child as Record<string, unknown> | unknown[];
    if (active.has(childObject)) {
      record(childPath, 'cycle');
      continue;
    }
    if (visited.has(childObject)) {
      record(childPath, 'shared-reference');
      continue;
    }
    active.add(childObject);
    visited.add(childObject);
    const childKind: QueueScanFrameKind =
      frame.kind === 'row' && key === 'data' && !Array.isArray(childObject)
        ? 'data'
        : frame.kind === 'data' && key === 'tasks' && Array.isArray(childObject)
          ? 'tasks'
          : frame.kind === 'tasks' && !Array.isArray(childObject)
            ? 'tasksItem'
            : 'other';
    stack.push({
      value: childObject,
      path: childPath,
      depth: frame.depth + 1,
      kind: childKind,
      iterator: childEntries(childObject),
    });
  }

  return {
    safe,
    fatal,
    shape: {
      reasons: Array.from(reasons.values()).sort((left, right) =>
        left.path.localeCompare(right.path) || left.type.localeCompare(right.type)),
      truncated: truncatedBy !== null,
      truncatedBy,
    },
    normalizedOptionalUndefinedPaths: Array.from(normalizedOptionalUndefinedPaths).sort(),
  };
}

function* childEntries(
  value: Record<string, unknown> | unknown[],
): Generator<[string, unknown]> {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      yield [String(index), value[index]];
    }
    return;
  }
  for (const key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      yield [key, value[key]];
    }
  }
}

type QueueScanFrameKind = 'row' | 'data' | 'tasks' | 'tasksItem' | 'other';

const TOP_LEVEL_OPTIONAL_QUEUE_FIELDS = new Set([
  'projectId',
  'taskIdsToDelete',
  'taskDeleteBaseUpdatedAtMap',
  'writeIntent',
  'lastFailure',
  'actionQueueSupersessions',
]);

/** Project task rows and task rows share these four optional payload fields. */
const TASK_PAYLOAD_OPTIONAL_FIELDS = new Set([
  'deletedAt',
  'dueDate',
  'parkingMeta',
  'priority',
]);

/**
 * Structural whitelist for an own property whose value is undefined.
 * Matching uses the frame kind and the own key, never a parsed path string, so a forged key such as
 * "data.tasks[0].priority" cannot impersonate the nested position. Arrays never qualify: an
 * undefined array element serializes to null, which is not the same as dropping an object key.
 */
function isWhitelistedOptionalUndefined(
  frame: { kind: QueueScanFrameKind; value: Record<string, unknown> | unknown[] },
  key: string,
  rowType: string | null,
): boolean {
  if (frame.kind === 'row') return TOP_LEVEL_OPTIONAL_QUEUE_FIELDS.has(key);
  if (Array.isArray(frame.value)) return false;
  if (rowType === 'task' && frame.kind === 'data') return TASK_PAYLOAD_OPTIONAL_FIELDS.has(key);
  if (rowType !== 'project') return false;
  if (frame.kind === 'data') return key === 'deletedAt';
  return frame.kind === 'tasksItem' && TASK_PAYLOAD_OPTIONAL_FIELDS.has(key);
}

function classifyUnsupportedValue(value: unknown): RetryQueueRawUnsupportedValueType | null {
  if (value === undefined) return 'undefined';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan';
    return Number.isFinite(value) ? null : 'infinity';
  }
  if (typeof value === 'bigint') return 'bigint';
  if (typeof value === 'symbol') return 'symbol';
  if (typeof value === 'function') return 'function';
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null;
  if (value instanceof Date) return 'date';
  if (value instanceof Map) return 'map';
  if (value instanceof Set) return 'set';
  if (value instanceof ArrayBuffer) return 'arraybuffer';
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) return 'arraybuffer';
  if (ArrayBuffer.isView(value)) return 'typedarray';
  if (typeof File !== 'undefined' && value instanceof File) return 'file';
  if (typeof Blob !== 'undefined' && value instanceof Blob) return 'blob';
  if (Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? null : 'class-instance';
}

function classifySource(
  source: 'indexedDB' | 'localStorage',
  rows: unknown[],
  ownerUserId: string,
): RetryQueueRawSourceEvidence {
  const ownerItems: Record<string, unknown>[] = [];
  let foreignItemCount = 0;
  let unknownOwnerItemCount = 0;
  let unsupportedItemCount = 0;
  let ownerRowsStructurallyValid = true;
  const shapeAccumulator = createUnsupportedShapeAccumulator();
  const normalizedOptionalUndefinedPaths = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) {
      unknownOwnerItemCount += 1;
      continue;
    }
    const ownerRead = readOwnEnumerableDataProperty(row, 'sourceUserId');
    if (!ownerRead.accessible || !ownerRead.present) {
      unknownOwnerItemCount += 1;
      continue;
    }
    const ownerKind = resolveRetryQueueRowOwner(ownerRead.value, ownerUserId);
    if (ownerKind === 'owner') {
      const scan = scanOwnerRow(row);
      for (const path of scan.normalizedOptionalUndefinedPaths) {
        normalizedOptionalUndefinedPaths.add(path);
      }
      if (!scan.safe) {
        unsupportedItemCount += 1;
        addUnsupportedShape(shapeAccumulator, scan.shape);
        continue;
      }
      if (!hasSafeOwnerRowIdentity(row)) ownerRowsStructurallyValid = false;
      ownerItems.push(structuredClone(row));
      continue;
    }
    if (ownerKind === 'foreign') {
      foreignItemCount += 1;
    } else {
      unknownOwnerItemCount += 1;
    }
  }

  const ownerStatus = ownerItems.length === 0
    ? (foreignItemCount > 0 || unknownOwnerItemCount > 0 ? 'mixed' : 'unverified')
    : (foreignItemCount > 0 || unknownOwnerItemCount > 0 ? 'mixed' : 'owner-proven');
  return {
    source,
    readStatus: ownerStatus === 'mixed' || unsupportedItemCount > 0 ? 'partial' : 'parsed',
    ownerStatus,
    ownerComplete: unknownOwnerItemCount === 0
      && unsupportedItemCount === 0
      && ownerRowsStructurallyValid,
    items: ownerItems,
    itemCount: rows.length,
    ownerItemCount: ownerItems.length,
    foreignItemCount,
    unknownOwnerItemCount,
    unsupportedItemCount,
    rawTextIncluded: false,
    unsupportedShape: finishUnsupportedShape(shapeAccumulator),
    normalizedOptionalUndefinedPaths: Array.from(normalizedOptionalUndefinedPaths).sort(),
  };
}

function emptySource(
  source: 'indexedDB' | 'localStorage',
  readStatus: RetryQueueRawSourceEvidence['readStatus'],
): RetryQueueRawSourceEvidence {
  return {
    source,
    readStatus,
    ownerStatus: 'unverified',
    ownerComplete: readStatus === 'missing' || readStatus === 'parsed',
    items: [],
    itemCount: 0,
    ownerItemCount: 0,
    foreignItemCount: 0,
    unknownOwnerItemCount: 0,
    unsupportedItemCount: 0,
    rawTextIncluded: false,
    unsupportedShape: emptyUnsupportedShape(),
    normalizedOptionalUndefinedPaths: [],
  };
}

function hasSafeOwnerRowIdentity(row: Record<string, unknown>): boolean {
  const ownValue = (key: string): { present: boolean; value: unknown } => {
    const read = readOwnEnumerableDataProperty(row, key);
    return { present: read.accessible && read.present, value: read.accessible && read.present ? read.value : undefined };
  };
  for (const key of ['id', 'operationId', 'sourceUserId', 'type', 'operation']) {
    const field = ownValue(key);
    if (!field.present || typeof field.value !== 'string' || field.value.length === 0) return false;
  }
  const data = ownValue('data');
  if (!data.present || !isRecord(data.value)) return false;
  const dataId = readOwnEnumerableDataProperty(data.value, 'id');
  if (!dataId.accessible || !dataId.present || typeof dataId.value !== 'string' || dataId.value.length === 0) {
    return false;
  }
  const retryCount = ownValue('retryCount');
  if (!retryCount.present || !Number.isInteger(retryCount.value) || (retryCount.value as number) < 0) return false;
  const createdAt = ownValue('createdAt');
  return createdAt.present && typeof createdAt.value === 'number' && Number.isFinite(createdAt.value);
}

export function countRetryQueueForeignRows(rows: unknown[], ownerUserId: string): number {
  let foreignItemCount = 0;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const ownerRead = readOwnEnumerableDataProperty(row, 'sourceUserId');
    if (!ownerRead.accessible || !ownerRead.present) continue;
    if (resolveRetryQueueRowOwner(ownerRead.value, ownerUserId) === 'foreign') foreignItemCount += 1;
  }
  return foreignItemCount;
}

export function buildRetryQueueForeignEvidenceCoverage(input: {
  memoryItemCount?: number | null;
  indexedDBItemCount?: number | null;
  localStorageItemCount?: number | null;
  memoryExpected?: boolean;
  memoryKnown?: boolean;
  indexedDBKnown?: boolean;
  localStorageKnown?: boolean;
}): RetryQueueForeignEvidenceCoverage {
  const memoryItemCount = input.memoryItemCount ?? null;
  const indexedDBItemCount = input.indexedDBItemCount ?? null;
  const localStorageItemCount = input.localStorageItemCount ?? null;
  const memoryExpected = input.memoryExpected !== false;
  const memoryKnown = input.memoryKnown !== false;
  const indexedDBKnown = input.indexedDBKnown !== false;
  const localStorageKnown = input.localStorageKnown !== false;
  const relevant = [
    { count: indexedDBItemCount, known: indexedDBKnown },
    { count: localStorageItemCount, known: localStorageKnown },
    ...(memoryExpected ? [{ count: memoryItemCount, known: memoryKnown }] : []),
  ];
  const allKnown = relevant.every(({ count, known }) => known && count !== null);
  const consistent = allKnown && relevant.length > 0
    ? new Set(relevant.map(({ count }) => count)).size === 1
    : null;
  const anyKnownForeign = relevant.some(({ count, known }) => known && count !== null && count > 0);
  return {
    status: anyKnownForeign ? 'present' : (allKnown ? 'none' : 'unverified'),
    memoryItemCount,
    indexedDBItemCount,
    localStorageItemCount,
    consistent,
    excludedFromOwnerProjection: true,
    payloadIncluded: false,
  };
}

function isOwnerScoped(source: RetryQueueRawSourceEvidence): boolean {
  return source.readStatus === 'missing' || source.ownerStatus === 'owner-proven';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

type OwnEnumerableDataRead =
  | { accessible: true; present: true; value: unknown }
  | { accessible: true; present: false; value: undefined }
  | { accessible: false; present: boolean; value: undefined };

/** Read only an own enumerable data property; never invoke an accessor or proxy trap value. */
function readOwnEnumerableDataProperty(
  record: Record<string, unknown>,
  key: string,
): OwnEnumerableDataRead {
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

const EVIDENCE_IO_TIMEOUT_MS = 10_000;

async function openRetryQueueDatabase(): Promise<RawRetryQueueOpenResult> {
  if (typeof indexedDB === 'undefined') return { state: 'error' };
  const databases = (indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }).databases;
  if (typeof databases !== 'function') return { state: 'error' };
  const names = await withTimeout(databases.call(indexedDB), EVIDENCE_IO_TIMEOUT_MS);
  if (names === null) return { state: 'error' };
  if (!names.some(database => database.name === RETRY_QUEUE_DB_NAME)) return { state: 'missing' };

  return new Promise(resolve => {
    let settled = false;
    let request: IDBOpenDBRequest;
    const settle = (result: RawRetryQueueOpenResult): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      resolve(result);
    };
    const timeout = setTimeout(() => settle({ state: 'error' }), EVIDENCE_IO_TIMEOUT_MS);
    try {
      request = indexedDB.open(RETRY_QUEUE_DB_NAME);
    } catch {
      settle({ state: 'error' });
      return;
    }
    request.onupgradeneeded = () => {
      try { request.transaction?.abort(); } catch { /* no write is allowed */ }
    };
    request.onsuccess = () => {
      if (settled) {
        request.result.close();
        return;
      }
      settle({ state: 'opened', db: request.result });
    };
    request.onerror = () => settle({ state: 'error' });
    request.onblocked = () => settle({ state: 'error' });
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: T | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    promise.then(value => finish(value), () => finish(null));
  });
}

function readAllFromStore(db: IDBDatabase): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(RETRY_QUEUE_STORE_NAME, 'readonly');
    } catch (error) {
      reject(error);
      return;
    }
    let rows: unknown[] = [];
    let settled = false;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(rows);
    };
    const timeout = setTimeout(() => finish(new Error('RetryQueue readonly transaction timed out')), 10_000);
    transaction.oncomplete = () => finish();
    transaction.onabort = () => finish(transaction.error ?? new Error('RetryQueue readonly transaction aborted'));
    transaction.onerror = () => finish(transaction.error ?? new Error('RetryQueue readonly transaction failed'));
    const request = transaction.objectStore(RETRY_QUEUE_STORE_NAME).getAll();
    request.onsuccess = () => { rows = Array.isArray(request.result) ? request.result : []; };
    request.onerror = () => finish(request.error);
  });
}

/** Fatal-scan reuse entry for the complete reader: one bounded pass, typed fail-closed. */
export function assertRetryQueueRowFatalSafe(row: Record<string, unknown>): void {
  const verdict = scanOwnerRow(row);
  if (verdict.fatal !== null) throw createRetryQueueRowFatalError(verdict.fatal);
}
