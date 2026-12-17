import type { BackupData } from '../../supabase/functions/_shared/backup-utils';
import {
  normalizeRetryQueueMemoryProviderEvidence,
  type RetryQueueForeignEvidenceCoverage,
} from './retry-queue-raw-evidence';

export const RETRY_QUEUE_RESTORE_COVERAGE_REJECTED_CODE =
  'RETRY_QUEUE_RESTORE_COVERAGE_REJECTED' as const;

export type RetryQueueRestoreCoverageRejectionReason =
  | 'coverage-invalid'
  | 'coverage-unsupported'
  | 'owner-mismatch'
  | 'owner-coverage-incomplete'
  | 'disk-coverage-incomplete'
  | 'removal-fence-incomplete'
  | 'memory-coverage-incomplete'
  | 'provider-invalid'
  | 'foreign-coverage-invalid'
  | 'retry-queue-invalid';

export interface VerifiedRetryQueueRestoreCoverage {
  mode: 'verified-owner-complete';
  coverageSchemaVersion: 1 | 2;
  ownerUserId: string;
  ownerComplete: true;
  foreign: RetryQueueForeignEvidenceCoverage;
}

export interface LegacyRetryQueueRestoreCoverage {
  /** No coverage field existed: retain the historical restore path without new evidence. */
  mode: 'legacy-no-coverage';
}

export interface LegacyRetryQueueRestoreCoverageWithoutOwnerCompleteness {
  /** Historical schema1 coverage without the new ownerComplete capability marker. */
  mode: 'legacy-no-owner-completeness';
  coverageSchemaVersion: 1;
}

export type RetryQueueRestoreCoverageDecision =
  | VerifiedRetryQueueRestoreCoverage
  | LegacyRetryQueueRestoreCoverage
  | LegacyRetryQueueRestoreCoverageWithoutOwnerCompleteness;

export class RetryQueueRestoreCoverageRejectedError extends Error {
  readonly code = RETRY_QUEUE_RESTORE_COVERAGE_REJECTED_CODE;
  readonly reason: RetryQueueRestoreCoverageRejectionReason;

  constructor(reason: RetryQueueRestoreCoverageRejectionReason) {
    super(`RetryQueue restore coverage rejected: ${reason}`);
    this.name = 'RetryQueueRestoreCoverageRejectedError';
    this.reason = reason;
  }
}

type UnknownRecord = Record<string, unknown>;
type OwnField =
  | { kind: 'absent' }
  | { kind: 'unsupported'; reason: 'accessor' | 'non-enumerable' }
  | { kind: 'value'; value: unknown };

/**
 * Public package-validation boundary for RetryQueue restore.
 *
 * - Absent coverage keeps the legacy-no-coverage path.
 * - Legacy schema1 coverage without ownerComplete keeps historical behavior but is never
 *   upgraded to new proof.
 * - Explicit ownerComplete false or malformed metadata rejects the whole restore.
 * - Schema2 (and schema1 carrying the explicit ownerComplete capability) requires the complete
 *   owner/memory/provider/foreign proof and preserves foreign counts without treating them as
 *   owner rows.
 */
export function validateRetryQueueRestoreCoverage(
  backup: BackupData,
  expectedOwnerUserId?: string | null,
): RetryQueueRestoreCoverageDecision {
  const backupRecord = asRecord(backup);
  if (!backupRecord) return { mode: 'legacy-no-coverage' };
  const localStateField = readField(backupRecord, 'localState');
  if (localStateField.kind === 'unsupported') reject('coverage-invalid');
  if (localStateField.kind === 'absent' || !isRecord(localStateField.value)) {
    return { mode: 'legacy-no-coverage' };
  }
  const localState = localStateField.value;
  const coverageField = readField(localState, 'retryQueueCoverage');
  if (coverageField.kind === 'absent') return { mode: 'legacy-no-coverage' };
  if (coverageField.kind === 'unsupported'
    || coverageField.value === undefined
    || !isRecord(coverageField.value)) {
    reject('coverage-invalid');
  }
  const coverage = coverageField.value;
  const schemaVersion = requireField(coverage, 'schemaVersion', 'coverage-invalid');
  if (schemaVersion !== 1 && schemaVersion !== 2) reject('coverage-unsupported');

  const rawOwner = requireField(coverage, 'ownerUserId', 'owner-mismatch');
  const ownerUserId = validateOwner(backup, localState, rawOwner, expectedOwnerUserId);
  const ownerCompleteField = readField(coverage, 'ownerComplete');

  if (schemaVersion === 1 && ownerCompleteField.kind === 'absent') {
    validateLegacySchema1Coverage(coverage);
    return { mode: 'legacy-no-owner-completeness', coverageSchemaVersion: 1 };
  }
  if (ownerCompleteField.kind !== 'value' || ownerCompleteField.value !== true) {
    reject('owner-coverage-incomplete');
  }

  const retryQueueContainsMemoryRows = requireField(
    coverage, 'retryQueueContainsMemoryRows', 'coverage-unsupported',
  );
  if (retryQueueContainsMemoryRows !== false) reject('coverage-unsupported');
  validateDiskCoverage(requireField(coverage, 'disk', 'disk-coverage-incomplete'));
  validateRemovalFenceCoverage(requireField(
    coverage, 'removalFences', 'removal-fence-incomplete',
  ));
  const memory = requireRecordField(coverage, 'memory', 'memory-coverage-incomplete');
  validateMemoryCoverage(memory);
  validateProvider(readField(memory, 'provider'));
  const foreign = validateForeignCoverage(
    requireField(coverage, 'foreign', 'foreign-coverage-invalid'),
    memory,
  );
  validateRetryQueueItems(localState, ownerUserId);

  return {
    mode: 'verified-owner-complete',
    coverageSchemaVersion: schemaVersion,
    ownerUserId,
    ownerComplete: true,
    foreign,
  };
}

function validateLegacySchema1Coverage(coverage: UnknownRecord): void {
  if (requireField(coverage, 'retryQueueContainsMemoryRows', 'coverage-unsupported') !== false) {
    reject('coverage-unsupported');
  }
  if (readField(coverage, 'foreign').kind !== 'absent') reject('coverage-unsupported');
  const memory = requireRecordField(coverage, 'memory', 'memory-coverage-incomplete');
  for (const key of [
    'ownerComplete', 'provider', 'foreignItemCount',
    'unknownOwnerItemCount', 'unsupportedItemCount',
  ]) {
    if (readField(memory, key).kind !== 'absent') reject('coverage-unsupported');
  }
  validateLegacyMemoryCoverage(memory);
}

function validateLegacyMemoryCoverage(memory: UnknownRecord): void {
  const source = requireField(memory, 'source', 'coverage-unsupported');
  const status = requireField(memory, 'status', 'coverage-unsupported');
  const ownerScoped = requireField(memory, 'ownerScoped', 'coverage-unsupported');
  const complete = requireField(memory, 'complete', 'coverage-unsupported');
  const restorable = requireField(memory, 'restorable', 'coverage-unsupported');
  const merged = requireField(memory, 'mergedIntoRestorableQueue', 'coverage-unsupported');
  const itemCount = requireField(memory, 'itemCount', 'coverage-unsupported');
  const ownerItemCount = requireField(memory, 'ownerItemCount', 'coverage-unsupported');
  const memoryOnlyItemCount = requireField(memory, 'memoryOnlyItemCount', 'coverage-unsupported');
  const conflictCount = requireField(memory, 'conflictCount', 'coverage-unsupported');
  const unprovableItemCount = requireField(memory, 'unprovableItemCount', 'coverage-unsupported');
  const fullRecoveryEligible = requireField(memory, 'fullRecoveryEligible', 'coverage-unsupported');
  const preservationFailure = requireField(memory, 'preservationFailure', 'coverage-unsupported');
  if (source !== 'memory'
    || typeof status !== 'string'
    || !LEGACY_MEMORY_READ_STATUSES.has(status)
    || typeof ownerScoped !== 'boolean'
    || typeof complete !== 'boolean'
    || restorable !== false
    || merged !== false
    || !isNullableNonNegativeSafeInteger(itemCount)
    || !isNullableNonNegativeSafeInteger(ownerItemCount)
    || !isNullableNonNegativeSafeInteger(memoryOnlyItemCount)
    || !isNullableNonNegativeSafeInteger(conflictCount)
    || !isNullableNonNegativeSafeInteger(unprovableItemCount)
    || typeof fullRecoveryEligible !== 'boolean'
    || !isLegacyPreservationFailure(preservationFailure)) {
    reject('coverage-unsupported');
  }
}

const LEGACY_MEMORY_READ_STATUSES = new Set([
  'parsed', 'partial', 'unavailable', 'unknown', 'read-error',
]);
const LEGACY_PRESERVATION_FAILURES = new Set([
  'unsupported-source-value', 'budget-exceeded', 'digest-unavailable', 'codec-error',
]);

function isNullableNonNegativeSafeInteger(value: unknown): boolean {
  return value === null || isNonNegativeSafeInteger(value);
}

function isLegacyPreservationFailure(value: unknown): boolean {
  return value === null || (typeof value === 'string' && LEGACY_PRESERVATION_FAILURES.has(value));
}

function validateOwner(
  backup: BackupData,
  localState: UnknownRecord,
  rawOwner: unknown,
  expectedOwnerUserId?: string | null,
): string {
  if (!isNonEmptyString(rawOwner)) reject('owner-mismatch');
  const ownerUserId = rawOwner;
  if (expectedOwnerUserId !== undefined
    && (!isNonEmptyString(expectedOwnerUserId) || expectedOwnerUserId !== ownerUserId)) {
    reject('owner-mismatch');
  }

  const dataSafetyField = readField(localState, 'dataSafety');
  if (dataSafetyField.kind === 'unsupported') reject('coverage-invalid');
  if (dataSafetyField.kind === 'value' && isRecord(dataSafetyField.value)) {
    const ownerField = readField(dataSafetyField.value, 'ownerUserId');
    if (ownerField.kind === 'unsupported') reject('coverage-invalid');
    if (ownerField.kind === 'value'
      && (!isNonEmptyString(ownerField.value) || ownerField.value !== ownerUserId)) {
      reject('owner-mismatch');
    }
  }

  const backupRecord = asRecord(backup);
  const projectsField = backupRecord
    ? readField(backupRecord, 'projects')
    : { kind: 'absent' } as const;
  if (projectsField.kind === 'unsupported') reject('coverage-invalid');
  if (projectsField.kind === 'value') {
    const projects = readArrayValues(projectsField.value);
    if (projects === null) reject('coverage-invalid');
    for (const project of projects) {
      if (!isRecord(project)) reject('coverage-invalid');
      const ownerField = readField(project, 'userId');
      if (ownerField.kind === 'unsupported') reject('coverage-invalid');
      if (ownerField.kind === 'value'
        && (!isNonEmptyString(ownerField.value) || ownerField.value !== ownerUserId)) {
        reject('owner-mismatch');
      }
    }
  }
  return ownerUserId;
}

function validateDiskCoverage(value: unknown): void {
  if (!isRecord(value)) reject('disk-coverage-incomplete');
  const indexedDb = readField(value, 'indexedDB');
  const localStorageValue = readField(value, 'localStorage');
  if (indexedDb.kind !== 'value' || localStorageValue.kind !== 'value'
    || (indexedDb.value !== 'parsed' && indexedDb.value !== 'missing')
    || (localStorageValue.value !== 'parsed' && localStorageValue.value !== 'missing')) {
    reject('disk-coverage-incomplete');
  }
}

function validateRemovalFenceCoverage(value: unknown): void {
  if (!isRecord(value)) reject('removal-fence-incomplete');
  const fields = {
    source: requireField(value, 'source', 'removal-fence-incomplete'),
    scanStatus: requireField(value, 'scanStatus', 'removal-fence-incomplete'),
    ownerScoped: requireField(value, 'ownerScoped', 'removal-fence-incomplete'),
    complete: requireField(value, 'complete', 'removal-fence-incomplete'),
    stable: requireField(value, 'stable', 'removal-fence-incomplete'),
    legacyGlobalPresent: requireField(value, 'legacyGlobalPresent', 'removal-fence-incomplete'),
    malformedEntryCount: requireField(value, 'malformedEntryCount', 'removal-fence-incomplete'),
    readErrorCount: requireField(value, 'readErrorCount', 'removal-fence-incomplete'),
    ownerEntryCount: requireField(value, 'ownerEntryCount', 'removal-fence-incomplete'),
    pendingOwnerEntryCount: requireField(
      value, 'pendingOwnerEntryCount', 'removal-fence-incomplete',
    ),
    settledOwnerEntryCount: requireField(
      value, 'settledOwnerEntryCount', 'removal-fence-incomplete',
    ),
    scannedKeyCount: requireField(value, 'scannedKeyCount', 'removal-fence-incomplete'),
    foreignEntryCount: requireField(value, 'foreignEntryCount', 'removal-fence-incomplete'),
  };
  if (fields.source !== 'localStorage'
    || (fields.scanStatus !== 'parsed' && fields.scanStatus !== 'missing')
    || fields.ownerScoped !== true
    || fields.complete !== true
    || fields.stable !== true
    || fields.legacyGlobalPresent !== false
    || fields.malformedEntryCount !== 0
    || fields.readErrorCount !== 0
    || !isNonNegativeSafeInteger(fields.ownerEntryCount)
    || !isNonNegativeSafeInteger(fields.pendingOwnerEntryCount)
    || !isNonNegativeSafeInteger(fields.settledOwnerEntryCount)
    || !isNonNegativeSafeInteger(fields.scannedKeyCount)
    || !isNonNegativeSafeInteger(fields.foreignEntryCount)
    || fields.pendingOwnerEntryCount + fields.settledOwnerEntryCount
      !== fields.ownerEntryCount) {
    reject('removal-fence-incomplete');
  }
}

function validateMemoryCoverage(memory: UnknownRecord): void {
  const fields = {
    source: requireField(memory, 'source', 'memory-coverage-incomplete'),
    status: requireField(memory, 'status', 'memory-coverage-incomplete'),
    ownerScoped: requireField(memory, 'ownerScoped', 'memory-coverage-incomplete'),
    complete: requireField(memory, 'complete', 'memory-coverage-incomplete'),
    ownerComplete: requireField(memory, 'ownerComplete', 'memory-coverage-incomplete'),
    restorable: requireField(memory, 'restorable', 'memory-coverage-incomplete'),
    merged: requireField(memory, 'mergedIntoRestorableQueue', 'memory-coverage-incomplete'),
    itemCount: requireField(memory, 'itemCount', 'memory-coverage-incomplete'),
    ownerItemCount: requireField(memory, 'ownerItemCount', 'memory-coverage-incomplete'),
    foreignItemCount: requireField(memory, 'foreignItemCount', 'memory-coverage-incomplete'),
    unknownOwnerItemCount: requireField(
      memory, 'unknownOwnerItemCount', 'memory-coverage-incomplete',
    ),
    unsupportedItemCount: requireField(
      memory, 'unsupportedItemCount', 'memory-coverage-incomplete',
    ),
    memoryOnlyItemCount: requireField(memory, 'memoryOnlyItemCount', 'memory-coverage-incomplete'),
    conflictCount: requireField(memory, 'conflictCount', 'memory-coverage-incomplete'),
    unprovableItemCount: requireField(memory, 'unprovableItemCount', 'memory-coverage-incomplete'),
    fullRecoveryEligible: requireField(
      memory, 'fullRecoveryEligible', 'memory-coverage-incomplete',
    ),
    preservationFailure: requireField(
      memory, 'preservationFailure', 'memory-coverage-incomplete',
    ),
  };
  if (fields.source !== 'memory'
    || (fields.status !== 'parsed' && fields.status !== 'partial')
    || typeof fields.ownerScoped !== 'boolean'
    || typeof fields.complete !== 'boolean'
    || fields.ownerComplete !== true
    || fields.fullRecoveryEligible !== true
    || fields.restorable !== false
    || fields.merged !== false
    || fields.preservationFailure !== null
    || !isNonNegativeSafeInteger(fields.itemCount)
    || !isNonNegativeSafeInteger(fields.ownerItemCount)
    || !isNonNegativeSafeInteger(fields.foreignItemCount)
    || !isNonNegativeSafeInteger(fields.unknownOwnerItemCount)
    || !isNonNegativeSafeInteger(fields.unsupportedItemCount)
    || !isNonNegativeSafeInteger(fields.memoryOnlyItemCount)
    || !isNonNegativeSafeInteger(fields.conflictCount)
    || !isNonNegativeSafeInteger(fields.unprovableItemCount)
    || fields.unknownOwnerItemCount !== 0
    || fields.unsupportedItemCount !== 0
    || fields.memoryOnlyItemCount !== 0
    || fields.conflictCount !== 0
    || fields.unprovableItemCount !== 0
    || fields.ownerItemCount + fields.foreignItemCount
      + fields.unknownOwnerItemCount !== fields.itemCount) {
    reject('memory-coverage-incomplete');
  }
}

function validateProvider(field: OwnField): void {
  if (field.kind !== 'value') reject('provider-invalid');
  const provider = normalizeRetryQueueMemoryProviderEvidence(field.value);
  if (!provider || provider.status !== 'active') reject('provider-invalid');
  if (provider.scopeGeneration < 1
    || provider.registrationEpoch === null
    || provider.registrationEpoch < 1
    || provider.registrationEpoch > provider.registrationCount
    || provider.registrationCount < 1
    || provider.requestedScopeProviderCount !== 1
    || provider.activeProviderCount < provider.requestedScopeProviderCount) {
    reject('provider-invalid');
  }
}

function validateForeignCoverage(
  value: unknown,
  memory: UnknownRecord,
): RetryQueueForeignEvidenceCoverage {
  if (!isRecord(value)) reject('foreign-coverage-invalid');
  const fields = {
    status: requireField(value, 'status', 'foreign-coverage-invalid'),
    memoryItemCount: requireField(value, 'memoryItemCount', 'foreign-coverage-invalid'),
    indexedDBItemCount: requireField(value, 'indexedDBItemCount', 'foreign-coverage-invalid'),
    localStorageItemCount: requireField(value, 'localStorageItemCount', 'foreign-coverage-invalid'),
    consistent: requireField(value, 'consistent', 'foreign-coverage-invalid'),
    excluded: requireField(value, 'excludedFromOwnerProjection', 'foreign-coverage-invalid'),
    payloadIncluded: requireField(value, 'payloadIncluded', 'foreign-coverage-invalid'),
  };
  const memoryForeignItemCount = requireField(
    memory, 'foreignItemCount', 'foreign-coverage-invalid',
  );
  if (fields.excluded !== true
    || fields.payloadIncluded !== false
    || !isNonNegativeSafeInteger(fields.memoryItemCount)
    || !isNonNegativeSafeInteger(fields.indexedDBItemCount)
    || !isNonNegativeSafeInteger(fields.localStorageItemCount)
    || typeof fields.consistent !== 'boolean'
    || memoryForeignItemCount !== fields.memoryItemCount) {
    reject('foreign-coverage-invalid');
  }
  const counts = [
    fields.memoryItemCount,
    fields.indexedDBItemCount,
    fields.localStorageItemCount,
  ] as const;
  const expectedStatus = counts.some(count => count > 0) ? 'present' : 'none';
  const consistent = new Set(counts).size === 1;
  if (fields.status !== expectedStatus || fields.consistent !== consistent) {
    reject('foreign-coverage-invalid');
  }
  return {
    status: expectedStatus,
    memoryItemCount: counts[0],
    indexedDBItemCount: counts[1],
    localStorageItemCount: counts[2],
    consistent,
    excludedFromOwnerProjection: true,
    payloadIncluded: false,
  };
}

function validateRetryQueueItems(localState: UnknownRecord, ownerUserId: string): void {
  const queueField = readField(localState, 'retryQueue');
  if (queueField.kind === 'unsupported') reject('retry-queue-invalid');
  if (queueField.kind !== 'value') reject('retry-queue-invalid');
  const items = readArrayValues(queueField.value);
  if (items === null) reject('retry-queue-invalid');
  for (const item of items) {
    if (!isRecord(item)) reject('retry-queue-invalid');
    const ownerField = readField(item, 'sourceUserId');
    if (ownerField.kind !== 'value'
      || !isNonEmptyString(ownerField.value)
      || ownerField.value !== ownerUserId) {
      reject('retry-queue-invalid');
    }
  }
}

function readField(record: UnknownRecord, key: string): OwnField {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor) return { kind: 'absent' };
  if (!descriptor.enumerable || !('value' in descriptor)) {
    return { kind: 'unsupported', reason: 'accessor' in descriptor ? 'accessor' : 'non-enumerable' };
  }
  return { kind: 'value', value: descriptor.value };
}

function requireField(
  record: UnknownRecord,
  key: string,
  reason: RetryQueueRestoreCoverageRejectionReason,
): unknown {
  const field = readField(record, key);
  if (field.kind !== 'value') reject(reason);
  return field.value;
}

function requireRecordField(
  record: UnknownRecord,
  key: string,
  reason: RetryQueueRestoreCoverageRejectionReason,
): UnknownRecord {
  const value = requireField(record, key, reason);
  if (!isRecord(value)) reject(reason);
  return value;
}

function readArrayValues(value: unknown): unknown[] | null {
  if (!Array.isArray(value)) return null;
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null;
    items.push(descriptor.value);
  }
  return items;
}

function reject(reason: RetryQueueRestoreCoverageRejectionReason): never {
  throw new RetryQueueRestoreCoverageRejectedError(reason);
}

function asRecord(value: unknown): UnknownRecord | null {
  return isRecord(value) ? value : null;
}

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
