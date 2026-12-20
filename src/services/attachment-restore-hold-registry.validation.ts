import {
  ATTACHMENT_RESTORE_HOLD_REGISTRY_FORMAT,
  ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION,
  type AttachmentRestoreHoldRegistryPhase,
  type AttachmentRestoreHoldRegistryRecord,
  type AttachmentRestoreHoldRegistrySnapshot,
} from './attachment-restore-hold-registry.types';

const DIGEST_PATTERN = /^[0-9a-f]{64}$/i;
const TERMINAL_PHASES = new Set<AttachmentRestoreHoldRegistryPhase>(['released', 'abandoned', 'settled']);
export const REVIEW_PHASES = new Set<AttachmentRestoreHoldRegistryPhase>([
  'conflict', 'needs-review', 'stale', 'server-missing',
]);
const PHASES = new Set<AttachmentRestoreHoldRegistryPhase>([
  'acquiring', 'unconfirmed', 'held', 'restore-running', 'restored-local',
  'release-pending', 'abandon-pending', 'released', 'abandoned', 'settled',
  'server-missing', 'stale', 'conflict', 'needs-review', 'imported-unverified',
  'not-required',
]);

export function compareRecords(left: AttachmentRestoreHoldRegistryRecord, right: AttachmentRestoreHoldRegistryRecord): number {
  const a = listCursor(left); const b = listCursor(right);
  return a === b ? 0 : a < b ? -1 : 1;
}
/** Cursor encoding that preserves the exact compareRecords ordering. */
export function listCursor(record: AttachmentRestoreHoldRegistryRecord): string {
  return `${record.createdAt}\u0000${record.key}`;
}
export function isTerminalRecord(record: AttachmentRestoreHoldRegistryRecord): boolean {
  return record.serverState === 'released' || TERMINAL_PHASES.has(record.phase);
}
export function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit)) return 100;
  return Math.min(1000, Math.max(1, Math.floor(limit as number)));
}
export function isNonEmpty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
export function isDigest(value: unknown): value is string { return typeof value === 'string' && DIGEST_PATTERN.test(value); }
export function isCount(value: unknown): value is number { return typeof value === 'number' && Number.isInteger(value) && value >= 0; }
export function isIsoTimestamp(value: unknown): value is string { return typeof value === 'string' && !Number.isNaN(Date.parse(value)); }
export function isPlainRecord(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function isRegistryRecord(value: unknown): value is AttachmentRestoreHoldRegistryRecord {
  return isPlainRecord(value)
    && hasRegistryIdentity(value)
    && hasRegistryPhase(value)
    && hasRegistryCounts(value)
    && hasRegistryState(value)
    && hasRegistryEvidence(value);
}
export function hasRegistryIdentity(value: Record<string, unknown>): boolean {
  return value['schemaVersion'] === ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION
    && isNonEmpty(value['key']) && isNonEmpty(value['ownerUserId']) && isNonEmpty(value['runId'])
    && (value['actionQueueRestoreRunId'] === null || isNonEmpty(value['actionQueueRestoreRunId']))
    && (value['sourceKind'] === 'local-file' || value['sourceKind'] === 'cloud-backup')
    && (value['sourceChecksum'] === null || isNonEmpty(value['sourceChecksum']))
    && value['key'] === `${value['ownerUserId']}:${value['runId']}`
    && (value['origin'] === 'live' || value['origin'] === 'imported');
}
export function hasRegistryPhase(value: Record<string, unknown>): boolean {
  return typeof value['phase'] === 'string' && PHASES.has(value['phase'] as AttachmentRestoreHoldRegistryPhase);
}
export function hasRegistryCounts(value: Record<string, unknown>): boolean {
  return (value['expectedDigest'] === null || isDigest(value['expectedDigest']))
    && (value['observedDigest'] === null || isDigest(value['observedDigest']))
    && (value['objectCount'] === null || isCount(value['objectCount']))
    && (value['missingCount'] === null || isCount(value['missingCount']))
    && (value['completedBatches'] === null || isCount(value['completedBatches']))
    && (value['totalBatches'] === null || isCount(value['totalBatches']))
    && (value['failedBatchIndex'] === null || isCount(value['failedBatchIndex']))
    && isCount(value['revision']);
}
export function hasRegistryState(value: Record<string, unknown>): boolean {
  return isIsoTimestamp(value['createdAt']) && isIsoTimestamp(value['updatedAt'])
    && (value['lastObservedAt'] === null || isIsoTimestamp(value['lastObservedAt']))
    && (value['serverState'] === 'unknown' || value['serverState'] === 'holding'
      || value['serverState'] === 'released' || value['serverState'] === 'missing');
}
export function hasRegistryEvidence(value: Record<string, unknown>): boolean {
  return (value['lastError'] === null || isError(value['lastError']))
    && (value['release'] === null || isReleaseReceipt(value['release']))
    && (value['abandonEvidence'] === null || value['abandonEvidence'] === 'rollback-complete'
      || value['abandonEvidence'] === 'restore-never-started')
    && (value['conflict'] === null || isConflict(value['conflict']))
    && Array.isArray(value['conflicts']) && value['conflicts'].every(isConflict)
    && Array.isArray(value['history']) && value['history'].every(isHistory);
}
export function isError(value: unknown): boolean {
  return isPlainRecord(value) && isNonEmpty(value['code']) && isNonEmpty(value['message']) && isIsoTimestamp(value['at']);
}
export function isConflict(value: unknown): boolean {
  return isPlainRecord(value)
    && (value['reason'] === 'digest-mismatch' || value['reason'] === 'import-conflict'
      || value['reason'] === 'late-outcome')
    && (value['digest'] === null || isDigest(value['digest']))
    && isIsoTimestamp(value['observedAt'])
    && (value['origin'] === 'live' || value['origin'] === 'imported')
    && typeof value['phase'] === 'string'
    && (value['objectCount'] === null || isCount(value['objectCount']));
}
export function isHistory(value: unknown): boolean {
  return isPlainRecord(value) && isIsoTimestamp(value['at']) && typeof value['phase'] === 'string' && isNonEmpty(value['code']);
}
export function isReleaseReceipt(value: unknown): boolean {
  return isPlainRecord(value)
    && (value['mode'] === 'published' || value['mode'] === 'abandoned' || value['mode'] === 'settled')
    && isIsoTimestamp(value['requestedAt'])
    && ['released', 'already-released', 'not-ready', 'stale', 'missing', 'unauthorized', 'unknown'].includes(String(value['result']))
    && (value['releasedAt'] === null || isIsoTimestamp(value['releasedAt']))
    && (value['objectCount'] === null || isCount(value['objectCount']));
}
export function isLegacyEntry(value: unknown): value is { runId: string; reason: string; recordedAt: string } {
  return isPlainRecord(value) && isNonEmpty(value['runId']) && isNonEmpty(value['reason']) && isIsoTimestamp(value['recordedAt']);
}
export function isSnapshot(value: unknown): value is AttachmentRestoreHoldRegistrySnapshot {
  return isPlainRecord(value)
    && value['schemaVersion'] === ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION
    && value['format'] === ATTACHMENT_RESTORE_HOLD_REGISTRY_FORMAT
    && isNonEmpty(value['ownerUserId']) && isIsoTimestamp(value['exportedAt'])
    && Array.isArray(value['records'])
    && Array.isArray(value['malformed'])
    && value['malformed'].every(item => isPlainRecord(item) && isNonEmpty(item['key']) && 'raw' in item);
}

/** A readback can settle only the latest uncertain local release intent. */
export function hasUncertainReleaseIntent(
  record: AttachmentRestoreHoldRegistryRecord,
  mode: NonNullable<AttachmentRestoreHoldRegistryRecord['release']>['mode'],
): boolean {
  return (record.phase === 'needs-review' || record.phase === 'release-pending')
    && record.release?.mode === mode
    && (record.release.result === 'unknown' || record.release.result === 'not-ready');
}
