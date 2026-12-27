/**
 * Conflict original-evidence export: full-record fingerprint, canonical digest
 * and export package construction.
 *
 * Pure functions: no Angular, no storage access. Export is read-only: it must
 * never call the promoting `getConflict()`, and must never normalize two
 * distinct sources into one asserted "exact" record.
 */
import type { ConflictRecord } from './conflict-storage.helpers';
import type { ConflictResolutionFailureView } from './project-operation-conflict.types';
import { serializeRawValue, type RawEvidenceAnomaly } from './data-safety-evidence-json';

export const CONFLICT_EVIDENCE_EXPORT_SCHEMA_VERSION = '1.0.0' as const;
/**
 * v1 sorted keys with a host-locale-dependent `String#localeCompare`, so the same
 * record could digest differently per device locale (e.g. da/no treat `aa` as `å`).
 * It is kept only to verify already-exported v1 artifacts; never emit it for new
 * exports and never treat a v1 digest as UTF-16.
 */
export const CONFLICT_EVIDENCE_CANONICALIZATION_V1 = 'json-stable-key-sort-v1' as const;
/** Current algorithm: key order is UTF-16 code-unit order, identical on every host. */
export const CONFLICT_EVIDENCE_CANONICALIZATION = 'json-stable-key-sort-v1-utf16' as const;
export const CONFLICT_EVIDENCE_ENCODING_VERSION = '1.0.0' as const;
/** Depth cap requested for conflict evidence; does not change the global default. */
export const CONFLICT_EVIDENCE_MAX_DEPTH = 100;

const RAW_NOTE = 'Raw evidence keeps JSON values unchanged. Non-JSON primitives and special '
  + 'objects are recorded in anomalies by path/type/value; null or ISO placeholders remain in raw. '
  + 'Strict restore is not supported.';

export type ConflictEvidenceSourceName = 'indexedDB' | 'fallback';
export type ConflictEvidenceAnomaly = RawEvidenceAnomaly;

export interface ConflictEvidenceSource {
  source: ConflictEvidenceSourceName;
  /** Source snapshot; `buildConflictEvidenceExport` re-encodes it before export. */
  record: ConflictRecord;
  /** Covers every enumerable field (localHandoff / deferred / acknowledged / ...). */
  fullFingerprint: string;
  /** Anomalies found while capturing this record; paths are record-relative. */
  anomalies: ConflictEvidenceAnomaly[];
}

export interface ConflictEvidenceSources {
  indexedDb: ConflictEvidenceSource | null;
  fallback: ConflictEvidenceSource | null;
}

export interface ConflictEvidenceRawEncoding {
  encodingVersion: typeof CONFLICT_EVIDENCE_ENCODING_VERSION;
  encoding: 'raw-evidence-json';
  anomalyCount: number;
  anomalies: ConflictEvidenceAnomaly[];
  note: string;
}

export interface ConflictEvidenceIntegrity {
  canonicalization: typeof CONFLICT_EVIDENCE_CANONICALIZATION;
  canonicalSha256: string;
  canonicalByteLength: number;
  rawEncoding: ConflictEvidenceRawEncoding;
  rawEncodingSha256: string;
}

/** Merge-failure fields allowed in a downloadable artifact. */
export type ExportableMergeFailure = Omit<ConflictResolutionFailureView, 'authFence' | 'sessionGeneration'>;

/** Everything a verifier signs: the package minus `integrity`. */
export interface ConflictEvidenceExportBody {
  schemaVersion: typeof CONFLICT_EVIDENCE_EXPORT_SCHEMA_VERSION;
  exportKind: 'conflict-original-evidence';
  restorable: false;
  exportedAt: string;
  owner: { ownerUserId: string; authFenceDigest: string; sessionGeneration: number };
  conflict: {
    projectId: string;
    source: ConflictEvidenceSourceName | 'both';
    storageAmbiguous: boolean;
    remoteSnapshotFresh: boolean;
    reason: string;
    conflictedAt: string;
    localVersion: number;
    remoteVersion: number | null;
    acknowledged: boolean;
    hasLocalHandoff: boolean;
    remoteAbsence: 'stored-absent' | 'present';
  };
  /** Both source originals; kept separate whenever both exist, never merged. */
  sources: { indexedDb: ConflictEvidenceSource | null; fallback: ConflictEvidenceSource | null };
  originals: {
    localProject: ConflictRecord['localProject'];
    remoteProject: ConflictRecord['remoteProject'] | null;
  };
  evidence: {
    conflictedFields: string[];
    fieldConflicts: unknown[];
    pendingTaskDeleteIds: string[];
    pendingTaskDeleteBaseUpdatedAtMap: Record<string, string | null>;
    operationConflicts: unknown[];
    deferredOperationConflicts: unknown[];
    deferredConflictSnapshots: unknown[];
    historicalConflictSnapshots: unknown[];
    historicalOperationConflicts: unknown[];
    retiredLocalHandoffs: unknown[];
    legacyDigestEvidence: unknown[];
    localHandoff: unknown;
    acknowledged: boolean;
    timestamps: { conflictedAt: string; localUpdatedAt: unknown; remoteUpdatedAt: unknown };
    versions: { localVersion: number; remoteVersion: number | null };
  };
  mergeFailure: ExportableMergeFailure | null;
  semantics: {
    relationTypeInferred: false;
    identityVersionUpgraded: false;
    originalDeleted: false;
    conflictRetired: false;
    conflictAdvanced: false;
    cloudWriteAttempted: false;
  };
  rawEncoding: ConflictEvidenceRawEncoding;
}

export type ConflictEvidenceExportV1 = ConflictEvidenceExportBody & {
  integrity: ConflictEvidenceIntegrity;
};

export interface BuildConflictEvidenceExportInput {
  projectId: string;
  ownerUserId: string;
  authFenceDigest: string;
  sessionGeneration: number;
  exportedAt: string;
  sources: ConflictEvidenceSources;
  mergeFailure: ConflictResolutionFailureView | null;
}

const SEMANTICS = {
  relationTypeInferred: false,
  identityVersionUpgraded: false,
  originalDeleted: false,
  conflictRetired: false,
  conflictAdvanced: false,
  cloudWriteAttempted: false,
} as const;

/**
 * One sanitizing pass. Reuses the shared iterative raw encoder (same anomaly
 * rules and same rejections as `serializeRawEvidence`); only the per-call depth
 * cap differs. Returns the JSON-safe mirror plus anomaly metadata so callers can
 * digest exactly the bytes they emit.
 */
export function sanitizeConflictEvidence(value: unknown): {
  value: unknown;
  encoding: ConflictEvidenceRawEncoding;
} {
  const { value: encoded, encoding } = serializeRawValue(value, {
    maxDepth: CONFLICT_EVIDENCE_MAX_DEPTH,
  });
  return {
    value: encoded,
    encoding: {
      encodingVersion: CONFLICT_EVIDENCE_ENCODING_VERSION,
      encoding: 'raw-evidence-json',
      anomalyCount: encoding.anomalyCount,
      anomalies: encoding.anomalies,
      note: RAW_NOTE,
    },
  };
}

/**
 * Explicit export allowlist for a merge failure. `authFence` is memory-only
 * (see project-operation-conflict.types.ts) and volatile session material never
 * belongs in an artifact, so both are deliberately omitted here.
 */
export function toExportableMergeFailure(
  failure: ConflictResolutionFailureView | null,
): ExportableMergeFailure | null {
  if (!failure) return null;
  return {
    schemaVersion: 1,
    code: failure.code,
    failureKind: failure.failureKind,
    projectId: failure.projectId,
    action: failure.action,
    ownerUserId: failure.ownerUserId,
    conflictFullFingerprint: failure.conflictFullFingerprint,
    createdAt: failure.createdAt,
    message: failure.message,
    issues: failure.issues.map(issue => ({ ...issue })),
    originalEvidenceRetained: true,
    actions: [...failure.actions],
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}

/**
 * Canonical text: object keys sorted, array order kept, every enumerable field
 * covered. Input must already be JSON-safe (see `sanitizeConflictEvidence`).
 */
function utf16Compare(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function canonicalizeJson(value: unknown): string {
  return canonicalizeJsonWithUtf16Keys(value);
}

/** Canonical text with UTF-16 code-unit key order (locale independent). */
export function canonicalizeJsonWithUtf16Keys(value: unknown): string {
  return canonicalizeWith(value, utf16Compare);
}

/**
 * Historical v1 canonical text: key order came from the host's default locale.
 * Provided for verification only; its result depends on the device that produced
 * the original export and must not be re-used for new digests.
 */
export function canonicalizeJsonWithLegacyLocaleKeys(value: unknown): string {
  return canonicalizeWith(value, (left, right) => left.localeCompare(right));
}

/** Recurses with the caller's comparator, so legacy locale order applies at every depth. */
function canonicalizeWith(value: unknown, compare: (left: string, right: string) => number): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalizeWith(item, compare)).join(',')}]`;
  if (value === null || value === undefined) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value as number)) throw new Error('Canonicalization requires finite numbers');
    return JSON.stringify(value);
  }
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type !== 'object') throw new Error(`Canonicalization does not support ${type}`);
  return canonicalizeObjectWith(value, compare);
}

function canonicalizeObjectWith(
  value: object,
  compare: (left: string, right: string) => number,
): string {
  const object = asRecord(value);
  const keys = Object.keys(object).sort(compare);
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalizeWith(object[key], compare)}`).join(',')}}`;
}

/** Fingerprint over the whole record, derived from its sanitized capture. */
export function createConflictRecordFullFingerprint(record: ConflictRecord): string {
  return canonicalizeJson(sanitizeConflictEvidence(record).value);
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

async function defaultDigest(bytes: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto SHA-256 is unavailable');
  return new Uint8Array(await subtle.digest('SHA-256', bytes));
}

export async function sha256Hex(
  text: string,
  digestBytes: (bytes: Uint8Array) => Promise<Uint8Array> = defaultDigest,
): Promise<string> {
  const digest = await digestBytes(new TextEncoder().encode(text));
  return `sha256:${Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Convert a read-only source read into export sources. Each source keeps its raw
 * record so the builder can re-encode it; the fingerprint comes from a sanitized
 * capture.
 */
export function toConflictEvidenceSources(input: {
  indexedDb: ConflictRecord | null;
  fallback: ConflictRecord | null;
}): ConflictEvidenceSources {
  // Keep the raw record: the builder re-encodes it, so the artifact and its
  // anomaly list are derived from one pass and never trusted from the caller.
  const capture = (source: ConflictEvidenceSourceName, record: ConflictRecord | null): ConflictEvidenceSource | null => {
    if (!record) return null;
    const sanitized = sanitizeConflictEvidence(record);
    return {
      source,
      record,
      fullFingerprint: canonicalizeJson(sanitized.value),
      anomalies: sanitized.encoding.anomalies,
    };
  };
  return {
    indexedDb: capture('indexedDB', input.indexedDb),
    fallback: capture('fallback', input.fallback),
  };
}

function buildConflictSummary(
  sources: ConflictEvidenceSources,
  record: ConflictRecord,
): ConflictEvidenceExportBody['conflict'] {
  const hasBoth = !!sources.indexedDb && !!sources.fallback;
  return {
    projectId: record.projectId,
    source: hasBoth ? 'both' : sources.indexedDb ? 'indexedDB' : 'fallback',
    storageAmbiguous: hasBoth && sources.indexedDb!.fullFingerprint !== sources.fallback!.fullFingerprint,
    remoteSnapshotFresh: record.remoteSnapshotFresh === true,
    reason: record.reason,
    conflictedAt: record.conflictedAt,
    localVersion: record.localVersion,
    remoteVersion: record.remoteVersion ?? null,
    acknowledged: record.acknowledged === true,
    hasLocalHandoff: !!record.localHandoff,
    remoteAbsence: record.remoteProject ? 'present' : 'stored-absent',
  };
}

function buildEvidenceBody(record: ConflictRecord): ConflictEvidenceExportBody['evidence'] {
  const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? [...value] : []);
  return {
    conflictedFields: asArray(record.conflictedFields).map(String),
    fieldConflicts: asArray(record.fieldConflicts),
    pendingTaskDeleteIds: asArray(record.pendingTaskDeleteIds).map(String),
    pendingTaskDeleteBaseUpdatedAtMap: Object.fromEntries(
      Object.entries(record.pendingTaskDeleteBaseUpdatedAtMap ?? {})
        .map(([taskId, value]) => [taskId, value ?? null]),
    ),
    operationConflicts: asArray(record.operationConflicts),
    deferredOperationConflicts: asArray(record.deferredOperationConflicts),
    deferredConflictSnapshots: asArray(record.deferredConflictSnapshots),
    historicalConflictSnapshots: asArray(record.historicalConflictSnapshots),
    historicalOperationConflicts: asArray(record.historicalOperationConflicts),
    retiredLocalHandoffs: asArray(record.retiredLocalHandoffs),
    legacyDigestEvidence: asArray(record.legacyDigestEvidence),
    localHandoff: record.localHandoff ?? null,
    acknowledged: record.acknowledged === true,
    timestamps: {
      conflictedAt: record.conflictedAt,
      localUpdatedAt: record.localProject?.updatedAt ?? null,
      remoteUpdatedAt: record.remoteProject?.updatedAt ?? null,
    },
    versions: { localVersion: record.localVersion, remoteVersion: record.remoteVersion ?? null },
  };
}

/**
 * Build the export package. Sources that both exist are kept side by side and
 * flagged `storageAmbiguous` when they differ; they are never merged.
 *
 * The signed body is the emitted package minus `integrity`, and every value in
 * it comes from one independent sanitized capture, so the digest and the
 * downloaded JSON describe the same bytes even while the digest is pending.
 */
export async function buildConflictEvidenceExport(
  input: BuildConflictEvidenceExportInput,
  options: { digestBytes?: (bytes: Uint8Array) => Promise<Uint8Array> } = {},
): Promise<ConflictEvidenceExportV1> {
  const primary = input.sources.indexedDb ?? input.sources.fallback;
  if (!primary) throw new Error('Conflict evidence export requires at least one source record');

  // A second (idempotent) pass over already JSON-safe captures gives this call
  // its own deep copy, so later caller mutation cannot desync digest and bytes.
  const copied = sanitizeConflictEvidence({
    sources: { indexedDb: input.sources.indexedDb, fallback: input.sources.fallback },
  });
  const capturedSources = asRecord(copied.value)['sources'] as ConflictEvidenceSources;
  const record = capturedSources.indexedDb?.record ?? capturedSources.fallback?.record;
  if (!record) throw new Error('Conflict evidence capture produced no source record');

  // Derived from the actual encoding pass above, never from a caller-supplied
  // list: a placeholder in the artifact always has a matching anomaly here.
  const derivedAnomalies: ConflictEvidenceAnomaly[] = copied.encoding.anomalies.map(a => ({
    ...a, path: [...a.path],
  }));
  // `path` mirrors the emitted object keys (indexedDb/fallback), not the
  // `source` label (indexedDB/fallback), so filter on the key.
  const anomaliesForSource = (key: 'indexedDb' | 'fallback'): ConflictEvidenceAnomaly[] =>
    derivedAnomalies
      .filter(a => a.path[0] === 'sources' && a.path[1] === key && a.path[2] === 'record')
      .map(a => ({ ...a, path: a.path.slice(3) as Array<string | number> }));
  const withDerivedAnomalies = (
    source: ConflictEvidenceSource | null,
    key: 'indexedDb' | 'fallback',
  ): ConflictEvidenceSource | null => source
    ? { ...source, anomalies: anomaliesForSource(key) }
    : null;
  capturedSources.indexedDb = withDerivedAnomalies(capturedSources.indexedDb, 'indexedDb');
  capturedSources.fallback = withDerivedAnomalies(capturedSources.fallback, 'fallback');

  const rawEncoding: ConflictEvidenceRawEncoding = {
    ...copied.encoding,
    anomalyCount: derivedAnomalies.length,
    anomalies: derivedAnomalies,
  };
  const exportableMergeFailure = toExportableMergeFailure(input.mergeFailure);

  // The signed body IS the emitted package minus `integrity`: a verifier can
  // rebuild the digest from the downloaded JSON alone.
  const body: ConflictEvidenceExportBody = {
    schemaVersion: CONFLICT_EVIDENCE_EXPORT_SCHEMA_VERSION,
    exportKind: 'conflict-original-evidence',
    restorable: false,
    exportedAt: input.exportedAt,
    owner: {
      ownerUserId: input.ownerUserId,
      authFenceDigest: input.authFenceDigest,
      sessionGeneration: input.sessionGeneration,
    },
    conflict: buildConflictSummary(capturedSources, record),
    sources: capturedSources,
    originals: { localProject: record.localProject, remoteProject: record.remoteProject ?? null },
    evidence: buildEvidenceBody(record),
    mergeFailure: exportableMergeFailure,
    semantics: SEMANTICS,
    // Anomaly metadata is part of the digest: same placeholders, different
    // anomalies must still change the hash.
    rawEncoding,
  };

  const canonicalText = canonicalizeJson(body);
  const integrity: ConflictEvidenceIntegrity = {
    canonicalization: CONFLICT_EVIDENCE_CANONICALIZATION,
    canonicalSha256: await sha256Hex(canonicalText, options.digestBytes),
    canonicalByteLength: utf8ByteLength(canonicalText),
    rawEncoding,
    rawEncodingSha256: await sha256Hex(canonicalizeJson(rawEncoding), options.digestBytes),
  };
  return { ...body, integrity };
}

/**
 * A legacy v1 artifact can never be "verified" here: its key order depended on the
 * producing device locale. `matchedUnderCurrentLocale` only means this host happens
 * to sort like the origin; a mismatch is equally inconclusive.
 */
export interface LegacyConflictEvidenceVerification {
  status: 'UNVERIFIED_ORIGIN_LOCALE';
  matchedUnderCurrentLocale: boolean;
}

/**
 * Verify an artifact that declares the legacy v1 algorithm.
 *
 * v1 key order came from the producing device's default locale, so a digest match
 * proves only that this host's locale sorts like the origin. A mismatch proves
 * nothing (the origin may have used another locale), so the result is always
 * `UNVERIFIED_ORIGIN_LOCALE` - never a pass. Call it on the body with `integrity`
 * removed.
 */
export async function verifyLegacyConflictEvidenceBodyDigest(
  body: ConflictEvidenceExportBody,
  expected: { canonicalSha256: string; canonicalByteLength: number },
  digestBytes?: (bytes: Uint8Array) => Promise<Uint8Array>,
): Promise<LegacyConflictEvidenceVerification> {
  const legacyText = canonicalizeJsonWithLegacyLocaleKeys(body);
  const matchedUnderCurrentLocale = await sha256Hex(legacyText, digestBytes) === expected.canonicalSha256
    && utf8ByteLength(legacyText) === expected.canonicalByteLength;
  return { status: 'UNVERIFIED_ORIGIN_LOCALE', matchedUnderCurrentLocale };
}

/**
 * Recompute the canonical digest of an export body. Call it on the downloaded
 * JSON with `integrity` removed; the result must equal `integrity.canonicalSha256`.
 * Uses the current locale-independent UTF-16 key order.
 */
export async function computeConflictEvidenceBodyDigest(
  body: ConflictEvidenceExportBody,
  digestBytes?: (bytes: Uint8Array) => Promise<Uint8Array>,
): Promise<{ canonicalSha256: string; canonicalByteLength: number }> {
  const canonicalText = canonicalizeJson(body);
  return {
    canonicalSha256: await sha256Hex(canonicalText, digestBytes),
    canonicalByteLength: utf8ByteLength(canonicalText),
  };
}
