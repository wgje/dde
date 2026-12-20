export const ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_NAME = 'nanoflow-attachment-restore-hold-registry';
export const ATTACHMENT_RESTORE_HOLD_REGISTRY_STORE_NAME = 'holds';
export const ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION = 1 as const;
export const ATTACHMENT_RESTORE_HOLD_REGISTRY_DB_VERSION = 2;
export const ATTACHMENT_RESTORE_HOLD_REGISTRY_MALFORMED_STORE_NAME = 'malformed';
export const ATTACHMENT_RESTORE_HOLD_REGISTRY_FORMAT = 'ATTACHMENT_RESTORE_HOLD_REGISTRY_V1' as const;

export type AttachmentRestoreHoldRegistryPhase =
  | 'acquiring'
  | 'unconfirmed'
  | 'held'
  | 'restore-running'
  | 'restored-local'
  | 'release-pending'
  | 'abandon-pending'
  | 'released'
  | 'abandoned'
  | 'settled'
  | 'server-missing'
  | 'stale'
  | 'conflict'
  | 'needs-review'
  | 'imported-unverified'
  | 'not-required';

export type AttachmentRestoreHoldRegistryOrigin = 'live' | 'imported';
export type AttachmentRestoreHoldRegistrySourceKind = 'local-file' | 'cloud-backup';
export type AttachmentRestoreHoldRegistryReleaseMode = 'published' | 'abandoned' | 'settled';
export type AttachmentRestoreHoldRegistryAbandonEvidenceKind =
  | 'rollback-complete'
  | 'restore-never-started';

export interface AttachmentRestoreHoldRegistryReleaseReceipt {
  mode: AttachmentRestoreHoldRegistryReleaseMode;
  requestedAt: string;
  result: 'released' | 'already-released' | 'not-ready' | 'stale'
    | 'missing' | 'unauthorized' | 'unknown';
  releasedAt: string | null;
  objectCount: number | null;
  evidenceKind?: AttachmentRestoreHoldRegistryAbandonEvidenceKind | 'deleted-target';
  reason?: string;
  activeCount?: number;
  deletedCount?: number;
  unreferencedCount?: number;
}

export interface AttachmentRestoreHoldRegistryConflict {
  reason: 'digest-mismatch' | 'import-conflict' | 'late-outcome';
  digest: string | null;
  observedAt: string;
  origin: AttachmentRestoreHoldRegistryOrigin;
  phase: AttachmentRestoreHoldRegistryPhase;
  objectCount: number | null;
}

export interface AttachmentRestoreHoldRegistryHistoryEntry {
  at: string;
  phase: AttachmentRestoreHoldRegistryPhase;
  code: string;
}

export interface AttachmentRestoreHoldRegistryRecord {
  schemaVersion: typeof ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION;
  key: string;
  ownerUserId: string;
  runId: string;
  actionQueueRestoreRunId: string | null;
  sourceKind: AttachmentRestoreHoldRegistrySourceKind;
  sourceChecksum: string | null;
  phase: AttachmentRestoreHoldRegistryPhase;
  origin: AttachmentRestoreHoldRegistryOrigin;
  expectedDigest: string | null;
  observedDigest: string | null;
  objectCount: number | null;
  missingCount: number | null;
  completedBatches: number | null;
  totalBatches: number | null;
  failedBatchIndex: number | null;
  createdAt: string;
  updatedAt: string;
  lastObservedAt: string | null;
  lastError: { code: string; message: string; at: string } | null;
  release: AttachmentRestoreHoldRegistryReleaseReceipt | null;
  abandonEvidence: AttachmentRestoreHoldRegistryAbandonEvidenceKind | null;
  serverState: 'unknown' | 'holding' | 'released' | 'missing';
  conflict: AttachmentRestoreHoldRegistryConflict | null;
  conflicts: AttachmentRestoreHoldRegistryConflict[];
  history: AttachmentRestoreHoldRegistryHistoryEntry[];
  revision: number;
}

export interface AttachmentRestoreHoldRegistryAcquireHeld {
  kind: 'held';
  runId: string;
  payloadDigest: string;
  objectCount: number;
  missingCount: number;
  batchCount?: number;
  readPageCount?: number;
}

export interface AttachmentRestoreHoldRegistryAcquireUnknown {
  kind: 'unknown';
  reason: string;
  runId: string;
  completedBatches: number;
  totalBatches: number;
  failedBatchIndex: number | null;
}

export type AttachmentRestoreHoldRegistryAcquireResult =
  | AttachmentRestoreHoldRegistryAcquireHeld
  | { kind: 'not-required' }
  | AttachmentRestoreHoldRegistryAcquireUnknown;

export type AttachmentRestoreHoldRegistryReleaseResult =
  | {
      kind: 'released';
      runId: string;
      payloadDigest: string;
      objectCount: number;
      releasedAt: string;
      mode: AttachmentRestoreHoldRegistryReleaseMode;
    }
  | {
      kind: 'already-released';
      runId: string;
      payloadDigest: string;
      objectCount: number;
      releasedAt: string;
      mode: AttachmentRestoreHoldRegistryReleaseMode;
    }
  | {
      kind: 'not-ready';
      runId: string;
      unreferencedCount?: number;
      samplePaths?: readonly string[];
      reason?: string;
      activeCount?: number;
      deletedCount?: number;
    }
  | {
      kind: 'stale';
      runId: string;
      reason: string;
      payloadDigest: string | null;
      expectedDigest: string;
    }
  | { kind: 'missing'; runId: string }
  | { kind: 'unauthorized'; runId: string; reason: string }
  | { kind: 'unknown'; runId: string; reason: string; mayHaveCommitted: boolean };

export interface AttachmentRestoreHoldRegistryBeginInput {
  ownerUserId: string;
  runId: string;
  actionQueueRestoreRunId: string;
  sourceKind: AttachmentRestoreHoldRegistrySourceKind;
  sourceChecksum: string;
  authFence: string;
}

export interface AttachmentRestoreHoldRegistryAcquireInput {
  ownerUserId: string;
  runId: string;
  authFence: string;
  result: AttachmentRestoreHoldRegistryAcquireResult;
  expectedRevision?: number;
}

export interface AttachmentRestoreHoldRegistryRestoreOutcomeInput {
  ownerUserId: string;
  runId: string;
  authFence: string;
  outcome: 'restored-local' | 'rolled-back' | 'never-started' | 'ownership-lost';
  expectedRevision?: number;
}

export interface AttachmentRestoreHoldRegistryReleaseInput {
  ownerUserId: string;
  runId: string;
  authFence: string;
  mode: AttachmentRestoreHoldRegistryReleaseMode;
  result: AttachmentRestoreHoldRegistryReleaseResult;
  expectedRevision?: number;
}

/**
 * A read-back terminal receipt for a manual review. This is the only path that
 * may settle uncertain review/pending receipts; it never writes the remote hold or adopts a
 * different digest.
 */
export interface AttachmentRestoreHoldRegistryServerReleaseInput {
  ownerUserId: string;
  runId: string;
  authFence: string;
  expectedRevision: number;
  expectedDigest: string;
  mode: AttachmentRestoreHoldRegistryReleaseMode;
  result: Extract<AttachmentRestoreHoldRegistryReleaseResult, { kind: 'released' | 'already-released' }>;
}

/** A fresh authenticated readback can rearm only its original uncertain abandon intent. */
export interface AttachmentRestoreHoldRegistryRearmInput {
  ownerUserId: string;
  runId: string;
  authFence: string;
  expectedRevision: number;
  expectedDigest: string;
  mode: 'abandoned';
  observed: { state: 'holding'; runId: string; payloadDigest: string; objectCount: number };
}

export interface AttachmentRestoreHoldRegistryListOptions {
  phase?: AttachmentRestoreHoldRegistryPhase | readonly AttachmentRestoreHoldRegistryPhase[];
  cursor?: string | null;
  limit?: number;
}

export interface AttachmentRestoreHoldRegistryMalformedEntry {
  key: string;
  raw: unknown;
  /** Present when raw bytes cannot be attributed to this owner and are withheld. */
  reason?: string;
}

export interface AttachmentRestoreHoldRegistryListResult {
  records: AttachmentRestoreHoldRegistryRecord[];
  malformed: AttachmentRestoreHoldRegistryMalformedEntry[];
  nextCursor: string | null;
}

export interface AttachmentRestoreHoldRegistrySnapshot {
  schemaVersion: typeof ATTACHMENT_RESTORE_HOLD_REGISTRY_SCHEMA_VERSION;
  format: typeof ATTACHMENT_RESTORE_HOLD_REGISTRY_FORMAT;
  ownerUserId: string;
  exportedAt: string;
  records: AttachmentRestoreHoldRegistryRecord[];
  malformed: AttachmentRestoreHoldRegistryMalformedEntry[];
}

export interface AttachmentRestoreHoldRegistryImportResult {
  imported: number;
  rejected: number;
  conflicts: number;
}

export interface AttachmentRestoreHoldRegistryReconcileResult {
  active: number;
  restoredLocal: number;
  unconfirmed: number;
  conflicts: number;
  malformed: number;
  /** needs-review, stale and server-missing runs that need a human decision. */
  needsReview: number;
  /** imported-unverified evidence; never release authority. */
  imported: number;
}

export interface AttachmentRestoreHoldRegistryLegacyMigrationResult {
  migrated: number;
  skipped: number;
  rejected: number;
}
