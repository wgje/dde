import {
  ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION,
  type AttachmentRestoreHoldRegistryPhase,
  type AttachmentRestoreHoldRegistryRearmInput,
  type AttachmentRestoreHoldRegistryRecord,
  type AttachmentRestoreHoldRegistryReleaseInput,
  type AttachmentRestoreHoldRegistryReleaseReceipt,
  type AttachmentRestoreHoldRegistryReleaseResult,
  type AttachmentRestoreHoldRegistryServerReleaseInput,
} from './attachment-restore-hold-registry.types';
import {
  hasUncertainReleaseIntent, isCount, isDigest, isIsoTimestamp,
} from './attachment-restore-hold-registry.validation';

export type AttachmentRestoreHoldReleasedResult = Extract<
  AttachmentRestoreHoldRegistryReleaseResult,
  { kind: 'released' | 'already-released' }
>;

export function isServerReleaseInputValid(input: AttachmentRestoreHoldRegistryServerReleaseInput): boolean {
  const { mode, result } = input;
  return isDigest(input.expectedDigest) && isCount(input.expectedRevision)
    && result.runId === input.runId && result.mode === mode
    && result.payloadDigest.toLowerCase() === input.expectedDigest
    && isIsoTimestamp(result.releasedAt) && isCount(result.objectCount);
}

export function isRearmInputValid(input: AttachmentRestoreHoldRegistryRearmInput): boolean {
  const observed = input.observed;
  return input.mode === 'abandoned' && isDigest(input.expectedDigest) && isCount(input.expectedRevision)
    && observed.state === 'holding' && observed.runId === input.runId
    && observed.payloadDigest === input.expectedDigest && isCount(observed.objectCount);
}

export function matchesRearmableHolding(
  current: AttachmentRestoreHoldRegistryRecord,
  input: AttachmentRestoreHoldRegistryRearmInput,
): boolean {
  return hasUncertainReleaseIntent(current, 'abandoned') && current.serverState === 'holding'
    && current.expectedDigest === input.expectedDigest && current.objectCount === input.observed.objectCount
    && current.history.some(entry => entry.code === 'release-requested-abandoned');
}

export function matchesTerminalRelease(
  current: AttachmentRestoreHoldRegistryRecord,
  mode: AttachmentRestoreHoldRegistryReleaseInput['mode'],
  result: AttachmentRestoreHoldReleasedResult,
): boolean {
  const phase = terminalPhaseForReleaseMode(mode);
  return current.phase === phase && current.release?.mode === mode
    && result.payloadDigest.toLowerCase() === current.expectedDigest
    && result.objectCount === current.objectCount
    && result.releasedAt === current.release.releasedAt;
}

export function terminalPhaseForReleaseMode(
  mode: AttachmentRestoreHoldRegistryReleaseInput['mode'],
): AttachmentRestoreHoldRegistryPhase {
  return mode === 'abandoned' ? 'abandoned' : mode === 'settled' ? 'settled' : 'released';
}

export function releasedReceiptPatch(
  current: AttachmentRestoreHoldRegistryRecord,
  mode: AttachmentRestoreHoldRegistryReleaseInput['mode'],
  result: AttachmentRestoreHoldReleasedResult,
  observedAt: string,
  requestedAt: string,
): Partial<AttachmentRestoreHoldRegistryRecord> {
  return {
    observedDigest: result.payloadDigest.toLowerCase(), objectCount: result.objectCount, lastObservedAt: observedAt,
    serverState: 'released', release: {
      mode, requestedAt, result: result.kind, releasedAt: result.releasedAt, objectCount: result.objectCount,
      evidenceKind: mode === 'abandoned' ? current.abandonEvidence ?? undefined
        : mode === 'settled' ? 'deleted-target' : undefined,
    }, lastError: null,
  };
}

export function releaseReceipt(
  mode: AttachmentRestoreHoldRegistryReleaseInput['mode'],
  result: Exclude<AttachmentRestoreHoldRegistryReleaseResult, { kind: 'released' | 'already-released' }>,
  requestedAt: string,
): AttachmentRestoreHoldRegistryReleaseReceipt {
  return {
    mode, requestedAt, result: result.kind, releasedAt: null, objectCount: null,
    reason: 'reason' in result ? result.reason : undefined,
    activeCount: result.kind === 'not-ready' ? result.activeCount : undefined,
    deletedCount: result.kind === 'not-ready' ? result.deletedCount : undefined,
    unreferencedCount: result.kind === 'not-ready' ? result.unreferencedCount : undefined,
  };
}

export function buildLegacyUnconfirmedRecord(
  ownerUserId: string,
  key: string,
  source: { runId: string; reason: string; recordedAt: string },
  at: string,
): AttachmentRestoreHoldRegistryRecord {
  return {
    schemaVersion: ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION, key,
    ownerUserId, runId: source.runId, actionQueueRestoreRunId: null, sourceKind: 'local-file', sourceChecksum: null,
    phase: 'unconfirmed', origin: 'live', expectedDigest: null, observedDigest: null, objectCount: null,
    missingCount: null, completedBatches: null, totalBatches: null, failedBatchIndex: null,
    createdAt: source.recordedAt, updatedAt: at, lastObservedAt: null,
    lastError: { code: 'legacy-unconfirmed', message: source.reason, at }, release: null, abandonEvidence: null,
    serverState: 'unknown', conflict: null, conflicts: [],
    history: [{ at, phase: 'unconfirmed', code: 'legacy-migrated' }], revision: 0,
  };
}
