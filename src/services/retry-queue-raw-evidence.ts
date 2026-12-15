import {
  pendingUnknownOutcomeFenceKey,
  readRetryQueuePendingUnknownOutcomeFences,
  type RetryQueueLastFailure,
  type RetryQueuePendingUnknownOutcomeFence,
} from '../utils/retry-queue-pending-unknown-outcome-fence';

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

export type RetryQueueRawInspectReason =
  | 'retry-queue-export-divergence'
  | 'retry-queue-fence-unresolved'
  | 'retry-queue-fence-unreadable'
  | 'retry-queue-item-invalid'
  | 'retry-queue-row-fatal';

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
  | typeof RETRY_QUEUE_ROW_FATAL_CODE;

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
};

const RAW_INSPECT_REASONS: Record<RetryQueueRawInspectErrorCode, RetryQueueRawInspectReason> = {
  [RETRY_QUEUE_EXPORT_DIVERGENCE_CODE]: 'retry-queue-export-divergence',
  [RETRY_QUEUE_FENCE_UNRESOLVED_CODE]: 'retry-queue-fence-unresolved',
  [RETRY_QUEUE_FENCE_UNREADABLE_CODE]: 'retry-queue-fence-unreadable',
  [RETRY_QUEUE_ITEM_INVALID_CODE]: 'retry-queue-item-invalid',
  [RETRY_QUEUE_ROW_FATAL_CODE]: 'retry-queue-row-fatal',
};

/** Stable classification for the raw inspect entry; messages never carry source payloads. */
export function createRetryQueueRawInspectError(
  code: typeof RETRY_QUEUE_FENCE_UNRESOLVED_CODE
    | typeof RETRY_QUEUE_FENCE_UNREADABLE_CODE
    | typeof RETRY_QUEUE_ITEM_INVALID_CODE,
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
    || code === RETRY_QUEUE_ROW_FATAL_CODE;
}

export function retryQueueRawInspectReasonOf(value: unknown): RetryQueueRawInspectReason | null {
  if (!isRetryQueueRawInspectError(value)) return null;
  const explicit = (value as { reason?: unknown }).reason;
  if (explicit === 'retry-queue-export-divergence'
    || explicit === 'retry-queue-fence-unresolved'
    || explicit === 'retry-queue-fence-unreadable'
    || explicit === 'retry-queue-item-invalid'
    || explicit === 'retry-queue-row-fatal') {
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
  rawTextIncluded: false;
  /** Owner-scoped shape diagnostic for unsupported rows; never contains values or identities. */
  unsupportedShape?: RetryQueueRawUnsupportedShape;
  /** Paths where the normal queue contract stores optional own `undefined` fields. */
  normalizedOptionalUndefinedPaths?: string[];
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
  };
  /** Omitted only by legacy v1 packages. */
  fences?: RetryQueueRawFenceSection;
  coverage: {
    ownerScoped: boolean;
    bothSourcesRead: boolean;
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
  const queueSourcesIncomplete = !evidence.coverage.ownerScoped
    || !evidence.coverage.bothSourcesRead
    || Object.values(evidence.sources).some(source =>
      source.readStatus !== 'parsed' || source.ownerStatus !== 'owner-proven');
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
export async function readRetryQueueRawEvidence(options: {
  ownerUserId: string;
  exportedAt?: string;
  reason?: RetryQueueRawInspectReason;
}): Promise<RetryQueueRawEvidencePackage> {
  const ownerUserId = options.ownerUserId.trim();
  if (!ownerUserId) {
    throw new Error('RetryQueue raw evidence requires an owner');
  }

  const [indexedDB, localStorageEvidence] = await Promise.all([
    readIndexedDbSource(ownerUserId),
    readLocalStorageSource(ownerUserId),
  ]);
  return {
    schemaVersion: 2,
    exportKind: 'retry-queue-raw-evidence',
    restorable: false,
    selection: 'none',
    ownerUserId,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    reason: options.reason ?? 'retry-queue-export-divergence',
    sources: { indexedDB, localStorage: localStorageEvidence },
    fences: readFenceEvidence(ownerUserId, indexedDB, localStorageEvidence),
    coverage: {
      ownerScoped: isOwnerScoped(indexedDB) && isOwnerScoped(localStorageEvidence),
      bothSourcesRead: indexedDB.readStatus === 'parsed' && localStorageEvidence.readStatus === 'parsed',
    },
  };
}

async function readIndexedDbSource(ownerUserId: string): Promise<RetryQueueRawSourceEvidence> {
  const opened = await openRetryQueueDatabase();
  if (opened.state === 'missing') return emptySource('indexedDB', 'missing');
  if (opened.state === 'error') return emptySource('indexedDB', 'read-error');

  const db = opened.db;
  try {
    if (!db.objectStoreNames.contains(RETRY_QUEUE_STORE_NAME)) {
      return emptySource('indexedDB', 'store-missing');
    }
    const rows = await readAllFromStore(db);
    return classifySource('indexedDB', rows, ownerUserId);
  } catch {
    return emptySource('indexedDB', 'read-error');
  } finally {
    db.close();
  }
}

async function readLocalStorageSource(ownerUserId: string): Promise<RetryQueueRawSourceEvidence> {
  if (typeof localStorage === 'undefined') return emptySource('localStorage', 'read-error');

  let rawText: string | null;
  try {
    rawText = localStorage.getItem(RETRY_QUEUE_STORAGE_KEY);
  } catch {
    return emptySource('localStorage', 'read-error');
  }
  if (rawText === null) return emptySource('localStorage', 'missing');

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return emptySource('localStorage', 'malformed');
  }

  const items = readQueueItems(parsed);
  if (!items) return emptySource('localStorage', 'malformed');
  return classifySource('localStorage', items, ownerUserId);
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

export type RetryQueueRowOwnerKind = 'owner' | 'foreign' | 'unknown';

/**
 * Shared owner tri-state for raw evidence and the complete reader.
 * Trim only detects an empty owner; the owner value itself is never rewritten.
 */
export function resolveRetryQueueRowOwner(value: unknown, ownerUserId: string): RetryQueueRowOwnerKind {
  if (typeof value !== 'string') return 'unknown';
  if (value.trim().length === 0) return 'unknown';
  return value === ownerUserId ? 'owner' : 'foreign';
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
  const shapeAccumulator = createUnsupportedShapeAccumulator();
  const normalizedOptionalUndefinedPaths = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) {
      unknownOwnerItemCount += 1;
      continue;
    }
    const ownerKind = resolveRetryQueueRowOwner(row['sourceUserId'], ownerUserId);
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

function isOwnerScoped(source: RetryQueueRawSourceEvidence): boolean {
  return source.readStatus === 'missing' || source.ownerStatus === 'owner-proven';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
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
