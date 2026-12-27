import {
  collectNovelOperationEvidence, getLatestDeferredConflictSnapshot, getOperationConflictStorageKey,
  hasDeferredConflictEvidence, mergeDeferredConflictSnapshots, mergeDeferredOperationConflicts,
  stableStringify, toDeferredConflictSnapshot,
} from './conflict-storage-evidence.helpers';
export { getLatestDeferredConflictSnapshot, hasDeferredConflictEvidence } from './conflict-storage-evidence.helpers';
import { projectArchiveJsonValue } from './project-conflict-archive-json.helpers';
import type { Connection, Project, Task } from '../models';
import type {
  ProjectConflictLocalHandoff,
  TaskDeleteBaseUpdatedAtMap,
} from './action-queue.types';
import type { ConflictFieldEvidence } from './conflict-resolution.types';
import {
  compactLegacyConflictDigest,
  isCompactConflictDigest,
  isLegacyRawConflictDigest,
  type LegacyConflictDigestEvidence,
} from './conflict-legacy-digest-archive.helpers';
import { sha256DigestUtf8 } from '../utils/sha256';

export type OperationConflictEntityType = 'task' | 'connection';

export type OperationConflictActionType =
  | 'task:create'
  | 'task:update'
  | 'task:delete'
  | 'connection:create'
  | 'connection:update'
  | 'connection:delete';

export interface OperationConflictRecord {
  actionId?: string;
  actionType: OperationConflictActionType;
  entityType: OperationConflictEntityType;
  entityId: string;
  projectId: string;
  operationId?: string;
  localEntity: Task | Connection;
  remoteEntity?: Task | Connection;
  code?: string;
  message: string;
  details?: unknown;
  conflictedAt: string;
  reason: 'remote-newer' | 'remote-tombstone' | 'identity-conflict' | 'version_mismatch';
}

export interface DeferredConflictSnapshot {
  pendingTaskDeleteIds?: string[];
  pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
  conflictedFields?: string[];
  fieldConflicts?: ConflictFieldEvidence[];
  conflictedAt: string;
  localProject: Project;
  remoteProject?: Project;
  remoteSnapshotFresh?: boolean;
  localVersion: number;
  remoteVersion?: number;
}

export interface ConflictRecord {
  /** 项目 ID */
  projectId: string;
  /** 冲突所属用户，用于跨账号隔离 */
  ownerUserId?: string;
  /** 完整的本地项目数据（用户心血所在） */
  localProject: Project;
  /** 完整的远程项目数据（用于对比和解决） */
  remoteProject?: Project;
  /** 远端快照是否为本轮冲突新鲜获取，false 表示仅作参考不可直接用于 remote/merge */
  remoteSnapshotFresh?: boolean;
  /** 冲突发生时间 */
  conflictedAt: string;
  /** 本地版本号 */
  localVersion: number;
  /** 远程版本号（如果已知） */
  remoteVersion?: number;
  /** 冲突原因 */
  reason: 'version_mismatch' | 'concurrent_edit' | 'network_recovery' | 'status_conflict' | 'field_conflict';
  /** 冲突的字段列表（用于展示差异） */
  conflictedFields?: string[];
  /** Bounded field-level evidence captured from the exact local/remote pair. */
  fieldConflicts?: ConflictFieldEvidence[];
  /** 冲突前已确认的待删除任务，解决冲突后仍需继续回放 */
  pendingTaskDeleteIds?: string[];
  /** pendingTaskDeleteIds 对应的 task.updatedAt CAS 基线 */
  pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
  /** 细粒度本地操作冲突证据，用于 task / connection 级别不可自动合并的写入 */
  operationConflicts?: OperationConflictRecord[];
  /**
   * handoff 存续期间新到达的冲突证据：不参与冲突指纹，只保留证据。
   */
  deferredOperationConflicts?: OperationConflictRecord[];
  /** handoff 存续期间新到达的完整冲突快照（本地/远端实体），只作证据。 */
  deferredConflictSnapshots?: DeferredConflictSnapshot[];
  /** Resolved/older evidence remains exportable without creating another pending conflict. */
  historicalConflictSnapshots?: DeferredConflictSnapshot[];
  historicalOperationConflicts?: OperationConflictRecord[];
  /** Exact retirement receipts fence crash recovery from a replacement conflict. */
  retiredLocalHandoffs?: Array<ProjectConflictLocalHandoffIdentity & { reservationId: string }>;
  /** 已解决项目重放前必须完成的本地交接证据。 */
  localHandoff?: ProjectConflictLocalHandoff;
  /** Export/restore envelope for legacy raw digests moved out of the bounded record. */
  legacyDigestEvidence?: LegacyConflictDigestEvidence[];
  /** Forces a new decision identity after a remote-baseline rejection. */
  decisionGeneration?: string;
  /** 是否已读/已处理 */
  acknowledged?: boolean;
}

export type ConflictPendingTaskDeleteIntent = 'replace' | 'preserve';

export interface MergeConflictRecordsOptions {
  /** Operation-level evidence patches preserve unmentioned project delete intent; full captures replace it. */
  pendingTaskDeleteIntent?: ConflictPendingTaskDeleteIntent;
}

export interface ProjectConflictLocalHandoffIdentity {
  ownerUserId: string;
  projectId: string;
  actionId: string;
  operationId: string;
  payloadDigest: string;
  conflictFingerprint: string;
}

export interface ReserveProjectConflictLocalHandoffInput
  extends ProjectConflictLocalHandoffIdentity {
  reservationId: string;
  reservedAt: string;
}

export interface PersistProjectConflictLocalHandoffRequirementInput
  extends ProjectConflictLocalHandoffIdentity {
  conflictRecord: ConflictRecord;
}

export interface VerifyProjectConflictLocalHandoffInput
  extends ProjectConflictLocalHandoffIdentity {
  reservationId: string;
  /** Remote local-only decisions also bind the current conflict record at the mutation boundary. */
  expectedStoredConflictFingerprint?: string;
}

export interface AdvanceProjectConflictLocalHandoffInput
  extends VerifyProjectConflictLocalHandoffInput {
  expectedState: 'reserved' | 'effects-applied';
  nextState: 'effects-applied' | 'complete';
  transitionedAt: string;
}

/** Terminal remote-baseline rejection: keep the old decision as evidence and allow a new one. */
export interface SupersedeStaleProjectConflictLocalHandoffInput
  extends VerifyProjectConflictLocalHandoffInput {
  decisionGeneration: string;
  supersededAt: string;
  reason: string;
}

export type ProjectConflictLocalHandoffReservationResult =
  | { status: 'committed'; reservationId: string }
  | { status: 'missing' | 'identity-mismatch' | 'contended' | 'storage-failed' };

export type ProjectConflictLocalHandoffMutationResult =
  | { status: 'committed' }
  | { status: 'missing' | 'identity-mismatch' | 'state-mismatch' | 'contended' | 'storage-failed' };

export interface StoredConflictRecord extends ConflictRecord {
  scopedId: string;
}

export const LEGACY_UNKNOWN_OWNER_USER_ID = '__legacy_unknown__';
export const CONFLICT_FALLBACK_KEY_PREFIX = 'nanoflow.conflict.';

export function resolveConflictOwnerUserId(
  record: ConflictRecord,
  defaultOwnerUserId = LEGACY_UNKNOWN_OWNER_USER_ID,
): string {
  return record.ownerUserId || defaultOwnerUserId;
}

export function getScopedConflictId(projectId: string, ownerUserId: string): string {
  return `${ownerUserId}::${projectId}`;
}

export function toStoredConflictRecord(
  record: ConflictRecord,
  defaultOwnerUserId = LEGACY_UNKNOWN_OWNER_USER_ID,
): StoredConflictRecord {
  const normalizedRecord = normalizeConflictRecordState(record);
  const ownerUserId = resolveConflictOwnerUserId(record, defaultOwnerUserId);
  return {
    ...normalizedRecord,
    ownerUserId,
    scopedId: getScopedConflictId(record.projectId, ownerUserId),
  };
}

function normalizeConflictRecordState(record: ConflictRecord): ConflictRecord {
  if (record.localHandoff
    && record.localHandoff.state !== 'complete'
    && record.acknowledged !== false) {
    return { ...record, acknowledged: false };
  }
  return record;
}

export function mergeConflictRecords(
  existingRecord: ConflictRecord | null | undefined,
  incomingRecord: ConflictRecord,
  options: MergeConflictRecordsOptions = {},
): ConflictRecord {
  const normalizedExisting = existingRecord
    ? normalizeConflictRecordState(existingRecord)
    : null;
  const normalizedIncoming = normalizeConflictRecordState(incomingRecord);
  if (!normalizedExisting) {
    return normalizedIncoming;
  }

  if (isRetiredHandoffSave(normalizedIncoming, normalizedExisting)) {
    return mergeRetiredHandoffSave(normalizedIncoming, normalizedExisting);
  }
  if (isRetiredHandoffSave(normalizedExisting, normalizedIncoming)) {
    return mergeRetiredHandoffSave(normalizedExisting, normalizedIncoming);
  }
  if (isRetiredPreimageSave(normalizedExisting, normalizedIncoming)) {
    return mergeRetiredPreimageSave(normalizedExisting, normalizedIncoming);
  }
  if (isRetiredPreimageSave(normalizedIncoming, normalizedExisting)) {
    return mergeRetiredPreimageSave(normalizedIncoming, normalizedExisting);
  }

  const localHandoff = selectConflictLocalHandoff(
    normalizedExisting.localHandoff,
    normalizedIncoming.localHandoff,
  );
  if (normalizedExisting.localHandoff) {
    return mergePendingHandoffSave(normalizedExisting, normalizedIncoming, localHandoff);
  }
  return mergeUnboundConflictSave(
    normalizedExisting,
    normalizedIncoming,
    localHandoff,
    options.pendingTaskDeleteIntent ?? 'replace',
  );
}

/**
 * A stale tab must not put an acknowledged decision back into required.
 * Keep its payload exportable, but never replace the current working conflict.
 */
function isRetiredHandoffSave(existingRecord: ConflictRecord, incomingRecord: ConflictRecord): boolean {
  const incomingHandoff = incomingRecord.localHandoff;
  return !!incomingHandoff
    && existingRecord.retiredLocalHandoffs?.some(receipt =>
      isSameLocalHandoffIdentity(receipt, incomingHandoff)) === true;
}

function mergeRetiredHandoffSave(
  existingRecord: ConflictRecord,
  incomingRecord: ConflictRecord,
): ConflictRecord {
  return {
    ...existingRecord,
    historicalConflictSnapshots: mergeDeferredConflictSnapshots(
      existingRecord.historicalConflictSnapshots, incomingRecord.historicalConflictSnapshots,
      toDeferredConflictSnapshot(existingRecord, incomingRecord),
      incomingRecord.deferredConflictSnapshots,
    ),
    historicalOperationConflicts: mergeDeferredOperationConflicts(
      existingRecord.historicalOperationConflicts, incomingRecord.operationConflicts,
      incomingRecord.deferredOperationConflicts,
    ),
  };
}

/**
 * A pre-handoff localStorage mirror has no handoff receipt, so it cannot win
 * over an acknowledged durable record for the exact same conflict basis. A
 * genuinely newer conflict has a different fingerprint and still reopens.
 */
function isRetiredPreimageSave(
  durableRecord: ConflictRecord,
  candidate: ConflictRecord,
): boolean {
  if (candidate.localHandoff) return false;
  const candidateFingerprint = createProjectConflictRecordFingerprint(candidate);
  if (durableRecord.retiredLocalHandoffs?.some(receipt =>
    areProjectConflictDigestsEquivalent(receipt.conflictFingerprint, candidateFingerprint))) return true;
  return durableRecord.acknowledged === true
    && createProjectConflictRecordFingerprint(durableRecord) === candidateFingerprint;
}

function mergeRetiredPreimageSave(
  retiredRecord: ConflictRecord,
  stalePreimage: ConflictRecord,
): ConflictRecord {
  const staleSnapshot = toDeferredConflictSnapshot(retiredRecord, stalePreimage);
  return {
    ...retiredRecord,
    historicalConflictSnapshots: mergeDeferredConflictSnapshots(
      retiredRecord.historicalConflictSnapshots,
      stalePreimage.historicalConflictSnapshots,
      staleSnapshot,
      stalePreimage.deferredConflictSnapshots,
    ),
    historicalOperationConflicts: mergeDeferredOperationConflicts(
      retiredRecord.historicalOperationConflicts,
      stalePreimage.historicalOperationConflicts,
      stalePreimage.operationConflicts,
      stalePreimage.deferredOperationConflicts,
    ),
  };
}

/**
 * handoff 已绑定一次决策的身份：晚到的快照/证据不得改写指纹字段，
 * 否则 restore 会永久停在 identity-mismatch。新证据转入 deferred 保留。
 */
function mergePendingHandoffSave(
  existingRecord: ConflictRecord,
  incomingRecord: ConflictRecord,
  localHandoff: ProjectConflictLocalHandoff | undefined,
): ConflictRecord {
  return {
    ...existingRecord,
    ...incomingRecord,
    acknowledged: false,
    ownerUserId: existingRecord.ownerUserId,
    retiredLocalHandoffs: existingRecord.retiredLocalHandoffs ?? incomingRecord.retiredLocalHandoffs,
    localProject: existingRecord.localProject,
    localVersion: existingRecord.localVersion,
    remoteProject: existingRecord.remoteProject,
    remoteSnapshotFresh: existingRecord.remoteSnapshotFresh,
    conflictedAt: existingRecord.conflictedAt,
    remoteVersion: existingRecord.remoteVersion,
    reason: existingRecord.reason,
    conflictedFields: existingRecord.conflictedFields,
    fieldConflicts: existingRecord.fieldConflicts ?? incomingRecord.fieldConflicts,
    pendingTaskDeleteIds: existingRecord.pendingTaskDeleteIds,
    pendingTaskDeleteBaseUpdatedAtMap: existingRecord.pendingTaskDeleteBaseUpdatedAtMap,
    operationConflicts: existingRecord.operationConflicts,
    deferredOperationConflicts: mergeDeferredOperationConflicts(
      existingRecord.deferredOperationConflicts,
      incomingRecord.deferredOperationConflicts,
      collectNovelOperationEvidence(existingRecord.operationConflicts, incomingRecord.operationConflicts),
    ),
    deferredConflictSnapshots: mergeDeferredConflictSnapshots(
      existingRecord.deferredConflictSnapshots,
      incomingRecord.deferredConflictSnapshots,
      toDeferredConflictSnapshot(existingRecord, incomingRecord),
    ),
    localHandoff,
  };
}

function mergeUnboundConflictSave(
  existingRecord: ConflictRecord,
  incomingRecord: ConflictRecord,
  localHandoff: ProjectConflictLocalHandoff | undefined,
  pendingTaskDeleteIntent: ConflictPendingTaskDeleteIntent,
): ConflictRecord {
  const operationConflicts = mergeOperationConflicts(
    existingRecord.operationConflicts,
    incomingRecord.operationConflicts,
  );
  const merged = mergeRemoteSnapshotForUnboundSave(existingRecord, incomingRecord);
  const pendingTaskDeleteState = mergePendingTaskDeleteIntent(
    existingRecord,
    incomingRecord,
    pendingTaskDeleteIntent,
  );

  return {
    ...existingRecord,
    ...incomingRecord,
    acknowledged: localHandoff ? false : (incomingRecord.acknowledged ?? false),
    retiredLocalHandoffs: existingRecord.retiredLocalHandoffs ?? incomingRecord.retiredLocalHandoffs,
    historicalConflictSnapshots: mergeDeferredConflictSnapshots(
      existingRecord.historicalConflictSnapshots, incomingRecord.historicalConflictSnapshots,
    ),
    historicalOperationConflicts: mergeDeferredOperationConflicts(
      existingRecord.historicalOperationConflicts, incomingRecord.historicalOperationConflicts,
    ),
    ...merged,
    conflictedFields: incomingRecord.conflictedFields?.length
      ? incomingRecord.conflictedFields
      : existingRecord.conflictedFields,
    fieldConflicts: incomingRecord.fieldConflicts ?? existingRecord.fieldConflicts,
    ...pendingTaskDeleteState,
    operationConflicts: operationConflicts.length > 0 ? operationConflicts : undefined,
    deferredOperationConflicts: mergeDeferredOperationConflicts(
      existingRecord.deferredOperationConflicts,
      incomingRecord.deferredOperationConflicts,
    ),
    deferredConflictSnapshots: mergeDeferredConflictSnapshots(
      existingRecord.deferredConflictSnapshots,
      incomingRecord.deferredConflictSnapshots,
    ),
    localHandoff,
  };
}

function mergePendingTaskDeleteIntent(
  existingRecord: ConflictRecord,
  incomingRecord: ConflictRecord,
  intent: ConflictPendingTaskDeleteIntent,
): Pick<ConflictRecord, 'pendingTaskDeleteIds' | 'pendingTaskDeleteBaseUpdatedAtMap'> {
  const pendingTaskDeleteIds = intent === 'preserve'
    ? incomingRecord.pendingTaskDeleteIds ?? existingRecord.pendingTaskDeleteIds
    : incomingRecord.pendingTaskDeleteIds;
  if (!pendingTaskDeleteIds?.length) {
    return { pendingTaskDeleteIds, pendingTaskDeleteBaseUpdatedAtMap: undefined };
  }
  if (incomingRecord.pendingTaskDeleteBaseUpdatedAtMap !== undefined) {
    return {
      pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap: incomingRecord.pendingTaskDeleteBaseUpdatedAtMap,
    };
  }
  if (existingRecord.pendingTaskDeleteBaseUpdatedAtMap === undefined) {
    return { pendingTaskDeleteIds, pendingTaskDeleteBaseUpdatedAtMap: undefined };
  }
  const retainedIds = new Set(pendingTaskDeleteIds);
  const retainedBaselines = Object.fromEntries(
    Object.entries(existingRecord.pendingTaskDeleteBaseUpdatedAtMap)
      .filter(([taskId]) => retainedIds.has(taskId)),
  );
  return {
    pendingTaskDeleteIds,
    pendingTaskDeleteBaseUpdatedAtMap: Object.keys(retainedBaselines).length > 0
      ? retainedBaselines
      : undefined,
  };
}

function mergeRemoteSnapshotForUnboundSave(
  existingRecord: ConflictRecord,
  incomingRecord: ConflictRecord,
): Pick<ConflictRecord, 'remoteProject' | 'remoteSnapshotFresh' | 'remoteVersion'> {
  const hasIncomingRemoteSnapshot = !!incomingRecord.remoteProject;
  const shouldKeepExistingFreshRemoteSnapshot = !hasIncomingRemoteSnapshot
    && existingRecord.remoteSnapshotFresh === true
    && !!existingRecord.remoteProject
    && (incomingRecord.operationConflicts?.length ?? 0) > 0
    && incomingRecord.localVersion === existingRecord.localVersion
    && (incomingRecord.remoteVersion ?? existingRecord.remoteVersion) === existingRecord.remoteVersion;
  const carriesIncomingFreshRemoteSnapshot =
    incomingRecord.remoteSnapshotFresh === true && hasIncomingRemoteSnapshot;
  const keep = shouldKeepExistingFreshRemoteSnapshot;

  return {
    remoteProject: hasIncomingRemoteSnapshot
      ? incomingRecord.remoteProject
      : keep ? existingRecord.remoteProject : undefined,
    remoteSnapshotFresh: carriesIncomingFreshRemoteSnapshot || keep,
    remoteVersion: hasIncomingRemoteSnapshot
      ? incomingRecord.remoteVersion
      : keep ? existingRecord.remoteVersion : undefined,
  };
}

export function mergeConflictOperationEvidence(
  baseRecord: ConflictRecord,
  ...sources: Array<ConflictRecord | null | undefined>
): ConflictRecord {
  const extraEvidence = [
    ...sources.flatMap(source => source?.operationConflicts ?? []),
    ...(baseRecord.localHandoff ? [] : (baseRecord.operationConflicts ?? [])),
  ];
  if (extraEvidence.length === 0) return baseRecord;

  const conflicts = extraEvidence.reduce((result, conflict) => {
    // actionId + 实体身份是稳定的“同一条待同步操作”身份：重试可能换 operationId，
    // 但不应把同一未解决冲突在每次重试时追加成新行。
    result.set(getOperationConflictStorageKey(conflict), conflict);
    return result;
  }, new Map<string, OperationConflictRecord>());
  const operationConflicts = Array.from(conflicts.values()).sort((left, right) => {
    const timeOrder = left.conflictedAt.localeCompare(right.conflictedAt);
    return timeOrder || getOperationConflictStorageKey(left).localeCompare(getOperationConflictStorageKey(right));
  });
  if (baseRecord.localHandoff) {
    return {
      ...baseRecord,
      deferredOperationConflicts: mergeDeferredOperationConflicts(
        baseRecord.deferredOperationConflicts,
        collectNovelOperationEvidence(baseRecord.operationConflicts, operationConflicts),
      ),
    };
  }
  return { ...baseRecord, operationConflicts };
}

function selectConflictLocalHandoff(
  existing: ProjectConflictLocalHandoff | undefined,
  incoming: ProjectConflictLocalHandoff | undefined,
): ProjectConflictLocalHandoff | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (!isSameLocalHandoffIdentity(existing, incoming)) {
    return existing.state === 'complete' ? incoming : existing;
  }

  const stateRank: Record<ProjectConflictLocalHandoff['state'], number> = {
    required: 0,
    reserved: 1,
    'effects-applied': 2,
    complete: 3,
  };
  return stateRank[incoming.state] > stateRank[existing.state] ? incoming : existing;
}

function createLegacyProjectConflictRecordFingerprint(record: ConflictRecord): string {
  return stableStringify({
    projectId: record.projectId,
    ownerUserId: record.ownerUserId ?? null,
    localProject: record.localProject,
    remoteProject: record.remoteProject ?? null,
    remoteSnapshotFresh: record.remoteSnapshotFresh === true,
    conflictedAt: record.conflictedAt,
    localVersion: record.localVersion,
    remoteVersion: record.remoteVersion ?? null,
    reason: record.reason,
    decisionGeneration: record.decisionGeneration ?? null,
    conflictedFields: [...(record.conflictedFields ?? [])].sort(),
    pendingTaskDeleteIds: [...(record.pendingTaskDeleteIds ?? [])].sort(),
    pendingTaskDeleteBaseUpdatedAtMap: Object.fromEntries(
      Object.entries(record.pendingTaskDeleteBaseUpdatedAtMap ?? {})
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([taskId, value]) => [taskId, value ?? null]),
    ),
    operationConflicts: [...(record.operationConflicts ?? [])]
      .sort((left, right) => getOperationConflictStorageKey(left)
        .localeCompare(getOperationConflictStorageKey(right))),
  });
}

export function createProjectConflictRecordFingerprint(record: ConflictRecord): string {
  return sha256DigestUtf8(createLegacyProjectConflictRecordFingerprint(record));
}

export function matchesProjectConflictRecordFingerprint(value: string, record: ConflictRecord): boolean {
  return isCompactConflictDigest(value)
    ? value === createProjectConflictRecordFingerprint(record)
    : value === createLegacyProjectConflictRecordFingerprint(record);
}

export function normalizeProjectConflictDigestForIdentity(value: string): string {
  return isLegacyRawConflictDigest(value) ? compactLegacyConflictDigest(value) : value;
}

export function areProjectConflictDigestsEquivalent(left: string, right: string): boolean {
  return normalizeProjectConflictDigestForIdentity(left) === normalizeProjectConflictDigestForIdentity(right);
}

export interface LegacyConflictDigestCompactionPlan {
  record: ConflictRecord;
  archiveEntries: LegacyConflictDigestEvidence[];
  invalidEntries: string[];
}

function isLegacyConflictDigestEvidence(value: unknown): value is LegacyConflictDigestEvidence {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<LegacyConflictDigestEvidence>;
  return isCompactConflictDigest(entry.digest)
    && (entry.kind === 'payloadDigest' || entry.kind === 'conflictFingerprint')
    && typeof entry.raw === 'string'
    && typeof entry.ownerUserId === 'string' && entry.ownerUserId.length > 0
    && typeof entry.projectId === 'string' && entry.projectId.length > 0
    && typeof entry.archivedAt === 'string' && entry.archivedAt.length > 0;
}

/**
 * Legacy builds stored full canonical JSON in payloadDigest/conflictFingerprint.
 * Plan an idempotent archive-first compaction without rewriting active handoff
 * identities, whose reservation IDs were derived from the original values.
 */
export function planLegacyConflictDigestCompaction(
  record: ConflictRecord,
  defaultOwnerUserId: string,
  archivedAt: string,
): LegacyConflictDigestCompactionPlan {
  const archiveEntries = new Map<string, LegacyConflictDigestEvidence>();
  const invalidEntries: string[] = [];
  const legacyEvidence = (record as ConflictRecord & { legacyDigestEvidence?: unknown }).legacyDigestEvidence;
  if (legacyEvidence !== undefined) {
    if (!Array.isArray(legacyEvidence)) {
      invalidEntries.push('legacyDigestEvidence:not-array');
    } else {
      for (const candidate of legacyEvidence) {
        if (!isLegacyConflictDigestEvidence(candidate)) {
          invalidEntries.push('legacyDigestEvidence:invalid');
          continue;
        }
        if (candidate.digest !== compactLegacyConflictDigest(candidate.raw)) {
          invalidEntries.push(`legacyDigestEvidence:digest-mismatch:${candidate.kind}`);
          continue;
        }
        archiveEntries.set(`${candidate.kind}:${candidate.digest}`, candidate);
      }
    }
  }

  let changed = legacyEvidence !== undefined;
  const retired = record.retiredLocalHandoffs?.map(receipt => {
    let next = receipt;
    for (const kind of ['payloadDigest', 'conflictFingerprint'] as const) {
      const raw = receipt[kind];
      if (!isLegacyRawConflictDigest(raw)) continue;
      const digest = compactLegacyConflictDigest(raw);
      const key = `${kind}:${digest}`;
      if (!archiveEntries.has(key)) {
        archiveEntries.set(key, {
          digest,
          kind,
          raw,
          ownerUserId: receipt.ownerUserId || defaultOwnerUserId,
          projectId: receipt.projectId || record.projectId,
          archivedAt,
        });
      }
      if (next === receipt) next = { ...receipt };
      next[kind] = digest;
      changed = true;
    }
    return next;
  });

  const { legacyDigestEvidence: _legacyEvidence, ...rest } = record;
  return {
    record: changed
      ? { ...rest, ...(retired ? { retiredLocalHandoffs: retired } : {}) }
      : record,
    archiveEntries: Array.from(archiveEntries.values()),
    invalidEntries,
  };
}

export function compactLegacyConflictDigestEvidence(
  record: ConflictRecord,
  knownArchiveKeys: ReadonlySet<string>,
  archivedAt: string,
): { record: ConflictRecord; missingKeys: string[] } {
  const plan = planLegacyConflictDigestCompaction(
    record,
    record.ownerUserId ?? LEGACY_UNKNOWN_OWNER_USER_ID,
    archivedAt,
  );
  const missingKeys = [...plan.invalidEntries];
  for (const entry of plan.archiveEntries) {
    const key = `${entry.kind}:${entry.digest}`;
    if (!knownArchiveKeys.has(key)) missingKeys.push(key);
  }
  return missingKeys.length > 0
    ? { record, missingKeys }
    : { record: plan.record, missingKeys: [] };
}

export function persistStoredConflictLocalHandoffRequirement(
  db: IDBDatabase,
  storeName: string,
  input: PersistProjectConflictLocalHandoffRequirementInput,
): Promise<ProjectConflictLocalHandoffMutationResult> {
  return mutateStoredConflictLocalHandoff<ProjectConflictLocalHandoffMutationResult>(
    db, storeName, input,
    storedRecord => attachOrRecoverHandoffRequirement(storedRecord, input),
    { status: 'storage-failed' },
  );
}

function attachOrRecoverHandoffRequirement(
  storedRecord: StoredConflictRecord | undefined,
  input: PersistProjectConflictLocalHandoffRequirementInput,
): StoredConflictMutation<ProjectConflictLocalHandoffMutationResult> {
  const current = storedRecord ?? toStoredConflictRecord({
    ...input.conflictRecord,
    ownerUserId: input.ownerUserId,
  }, input.ownerUserId);
  if (!matchesProjectConflictRecordFingerprint(input.conflictFingerprint, current)) {
    return recoverDriftedHandoffRequirement(storedRecord, current, input);
  }
  if (current.localHandoff) {
    const matches = isSameLocalHandoffIdentity(current.localHandoff, input);
    return {
      record: !storedRecord && matches ? current : undefined,
      result: matches ? { status: 'committed' } : { status: 'contended' },
    };
  }
  return {
    record: { ...current, acknowledged: false, localHandoff: requiredHandoff(input) },
    result: { status: 'committed' },
  };
}

/**
 * Older builds could mutate the record after attaching a durable handoff.
 * Restore only from an exact owner/project/payload/fingerprint-bound queue
 * preimage, retaining the drifted record as late evidence in this transaction.
 */
function recoverDriftedHandoffRequirement(
  storedRecord: StoredConflictRecord | undefined,
  current: StoredConflictRecord,
  input: PersistProjectConflictLocalHandoffRequirementInput,
): StoredConflictMutation<ProjectConflictLocalHandoffMutationResult> {
  if (!current.localHandoff || !isSameLocalHandoffIdentity(current.localHandoff, input)
    || input.conflictRecord.ownerUserId !== input.ownerUserId
    || input.conflictRecord.projectId !== input.projectId
    || !matchesProjectConflictRecordFingerprint(input.conflictFingerprint, input.conflictRecord)) {
    return { result: { status: 'identity-mismatch' } };
  }
  const frozen = toStoredConflictRecord({
    ...input.conflictRecord, acknowledged: false, localHandoff: current.localHandoff,
    retiredLocalHandoffs: current.retiredLocalHandoffs,
  }, input.ownerUserId);
  return {
    record: toStoredConflictRecord(mergeConflictRecords(frozen, storedRecord ?? current), input.ownerUserId),
    result: { status: 'committed' },
  };
}

function requiredHandoff(input: PersistProjectConflictLocalHandoffRequirementInput): ProjectConflictLocalHandoff {
  return {
    kind: 'resolved-project-conflict',
    state: 'required',
    ownerUserId: input.ownerUserId,
    projectId: input.projectId,
    actionId: input.actionId,
    operationId: input.operationId,
    payloadDigest: input.payloadDigest,
    conflictFingerprint: input.conflictFingerprint,
  };
}

export function isSameLocalHandoffIdentity(
  handoff: ProjectConflictLocalHandoffIdentity,
  identity: ProjectConflictLocalHandoffIdentity,
): boolean {
  return handoff.ownerUserId === identity.ownerUserId
    && handoff.projectId === identity.projectId
    && handoff.actionId === identity.actionId
    && handoff.operationId === identity.operationId
    && areProjectConflictDigestsEquivalent(handoff.payloadDigest, identity.payloadDigest)
    && areProjectConflictDigestsEquivalent(handoff.conflictFingerprint, identity.conflictFingerprint);
}

export function reserveStoredConflictLocalHandoff(
  db: IDBDatabase,
  storeName: string,
  input: ReserveProjectConflictLocalHandoffInput,
): Promise<ProjectConflictLocalHandoffReservationResult> {
  return mutateStoredConflictLocalHandoff<ProjectConflictLocalHandoffReservationResult>(
    db, storeName, input, record => {
    if (!record) return { result: { status: 'missing' } };
    if (record.retiredLocalHandoffs?.some(receipt => isSameLocalHandoffIdentity(receipt, input)
      && receipt.reservationId === input.reservationId)) return { result: { status: 'missing' } };
    const handoff = record.localHandoff;
    if (!handoff) return { result: { status: 'identity-mismatch' } };
    if (!isSameLocalHandoffIdentity(handoff, input)) return { result: { status: 'contended' } };
    if (handoff.state !== 'required') {
      return {
        result: handoff.reservationId
          ? { status: 'committed', reservationId: handoff.reservationId }
          : { status: 'identity-mismatch' },
      };
    }
    return {
      record: {
        ...record,
        localHandoff: {
          ...handoff,
          state: 'reserved',
          reservationId: input.reservationId,
          reservedAt: input.reservedAt,
        },
      },
      result: { status: 'committed', reservationId: input.reservationId },
    };
    }, { status: 'storage-failed' },
  );
}

export function verifyStoredConflictLocalHandoffReservation(
  db: IDBDatabase,
  storeName: string,
  input: VerifyProjectConflictLocalHandoffInput,
): Promise<ProjectConflictLocalHandoffMutationResult> {
  return mutateStoredConflictLocalHandoff<ProjectConflictLocalHandoffMutationResult>(
    db, storeName, input, record => {
    if (!record) return { result: { status: 'missing' } };
    const handoff = record.localHandoff;
    if (!handoff || !isSameLocalHandoffIdentity(handoff, input)) {
      return { result: { status: 'identity-mismatch' } };
    }
    if (handoff.reservationId !== input.reservationId) {
      return { result: { status: 'contended' } };
    }
    if (input.expectedStoredConflictFingerprint !== undefined
      && !matchesProjectConflictRecordFingerprint(input.expectedStoredConflictFingerprint, projectArchiveJsonValue(record))) {
      return { result: { status: 'identity-mismatch' } };
    }
    return {
      result: handoff.state === 'reserved' || handoff.state === 'effects-applied'
        ? { status: 'committed' }
        : { status: 'state-mismatch' },
    };
    }, { status: 'storage-failed' },
  );
}

export function advanceStoredConflictLocalHandoff(
  db: IDBDatabase,
  storeName: string,
  input: AdvanceProjectConflictLocalHandoffInput,
): Promise<ProjectConflictLocalHandoffMutationResult> {
  return mutateStoredConflictLocalHandoff<ProjectConflictLocalHandoffMutationResult>(
    db, storeName, input, record => {
    if (!record) return { result: { status: 'missing' } };
    const handoff = record.localHandoff;
    if (!handoff || !isSameLocalHandoffIdentity(handoff, input)) {
      return { result: { status: 'identity-mismatch' } };
    }
    if (handoff.reservationId !== input.reservationId) {
      return { result: { status: 'contended' } };
    }
    if (input.expectedStoredConflictFingerprint !== undefined
      && !matchesProjectConflictRecordFingerprint(input.expectedStoredConflictFingerprint, projectArchiveJsonValue(record))) {
      return { result: { status: 'identity-mismatch' } };
    }
    const stateRank: Record<ProjectConflictLocalHandoff['state'], number> = {
      required: 0, reserved: 1, 'effects-applied': 2, complete: 3,
    };
    if (stateRank[handoff.state] >= stateRank[input.nextState]) {
      return { result: { status: 'committed' } };
    }
    if (handoff.state !== input.expectedState) {
      return { result: { status: 'state-mismatch' } };
    }
    const transitionTimestamp = input.nextState === 'effects-applied'
      ? { effectsAppliedAt: input.transitionedAt }
      : { completedAt: input.transitionedAt };
    return {
      record: {
        ...record,
        localHandoff: { ...handoff, ...transitionTimestamp, state: input.nextState },
      },
      result: { status: 'committed' },
    };
    }, { status: 'storage-failed' },
  );
}

/**
 * A stale remote acknowledgement is terminal for this decision identity, not a
 * successful resolution. Retain the old action receipt and conflict evidence,
 * release the handoff, and advance the decision generation so the next explicit
 * user choice creates a new operation id against the freshly loaded remote.
 */
export function supersedeStaleStoredConflictLocalHandoff(
  db: IDBDatabase,
  storeName: string,
  input: SupersedeStaleProjectConflictLocalHandoffInput,
): Promise<ProjectConflictLocalHandoffMutationResult> {
  return mutateStoredConflictLocalHandoff<ProjectConflictLocalHandoffMutationResult>(
    db, storeName, input,
    record => releaseStaleHandoff(record, input),
    { status: 'storage-failed' },
  );
}

function releaseStaleHandoff(
  record: StoredConflictRecord | undefined,
  input: SupersedeStaleProjectConflictLocalHandoffInput,
): StoredConflictMutation<ProjectConflictLocalHandoffMutationResult> {
  if (!record) return { result: { status: 'missing' } };
  if (!input.decisionGeneration || !input.reason) {
    return { result: { status: 'identity-mismatch' } };
  }
  const handoff = record.localHandoff;
  if (!handoff) {
    const retired = record.retiredLocalHandoffs?.some(receipt =>
      isSameLocalHandoffIdentity(receipt, input) && receipt.reservationId === input.reservationId);
    return { result: { status: retired ? 'committed' : 'identity-mismatch' } };
  }
  if (!isSameLocalHandoffIdentity(handoff, input)) return { result: { status: 'identity-mismatch' } };
  if (handoff.state !== 'required' && handoff.reservationId !== input.reservationId) {
    return { result: { status: 'contended' } };
  }
  if (input.expectedStoredConflictFingerprint !== undefined
    && !matchesProjectConflictRecordFingerprint(input.expectedStoredConflictFingerprint, projectArchiveJsonValue(record))) {
    return { result: { status: 'identity-mismatch' } };
  }
  if (handoff.state === 'complete') return { result: { status: 'state-mismatch' } };
  const { localHandoff: _released, ...released } = record;
  return {
    record: {
      ...released,
      acknowledged: false,
      remoteSnapshotFresh: false,
      decisionGeneration: input.decisionGeneration,
      retiredLocalHandoffs: [
        ...(record.retiredLocalHandoffs ?? []).filter(receipt => !(
          isSameLocalHandoffIdentity(receipt, input) && receipt.reservationId === input.reservationId
        )),
        {
          ownerUserId: input.ownerUserId, projectId: input.projectId,
          actionId: input.actionId, operationId: input.operationId,
          payloadDigest: input.payloadDigest, conflictFingerprint: input.conflictFingerprint,
          reservationId: input.reservationId,
        },
      ],
    },
    result: { status: 'committed' },
  };
}
export function deleteCompletedStoredConflictLocalHandoff(
  db: IDBDatabase,
  storeName: string,
  input: VerifyProjectConflictLocalHandoffInput,
): Promise<ProjectConflictLocalHandoffMutationResult> {
  return mutateStoredConflictLocalHandoff<ProjectConflictLocalHandoffMutationResult>(
    db, storeName, input,
    record => releaseCompletedHandoff(record, input),
    { status: 'storage-failed' },
  );
}

function releaseCompletedHandoff(
  record: StoredConflictRecord | undefined,
  input: VerifyProjectConflictLocalHandoffInput,
): StoredConflictMutation<ProjectConflictLocalHandoffMutationResult> {
  if (!record) return { result: { status: 'missing' } };
  const handoff = record.localHandoff;
  if (!handoff) {
    const retired = record.retiredLocalHandoffs?.some(receipt =>
      isSameLocalHandoffIdentity(receipt, input) && receipt.reservationId === input.reservationId);
    return { result: { status: retired ? 'committed' : 'identity-mismatch' } };
  }
  if (!isSameLocalHandoffIdentity(handoff, input)) return { result: { status: 'identity-mismatch' } };
  if (handoff.reservationId !== input.reservationId) return { result: { status: 'contended' } };
  if (input.expectedStoredConflictFingerprint !== undefined
    && !matchesProjectConflictRecordFingerprint(input.expectedStoredConflictFingerprint, projectArchiveJsonValue(record))) {
    return { result: { status: 'identity-mismatch' } };
  }
  if (handoff.state !== 'complete') return { result: { status: 'state-mismatch' } };
  if (!hasDeferredConflictEvidence(record)) {
    // 普通清理不能杀死碑文：否则旧标签页/fallback 里的同一 handoff 会被
    // 重新提升为未解决冲突。因此保留已确认的完成凭据及完整原始证据，供导出和恢复。
    return { record: retiredReceiptRecord(record, input), result: { status: 'committed' } };
  }
  return { record: releasedRecordWithLateEvidence(record, input), result: { status: 'committed' } };
}

function retiredReceiptRecord(
  record: StoredConflictRecord,
  input: VerifyProjectConflictLocalHandoffInput,
): StoredConflictRecord {
  const { localHandoff: _released, ...released } = record;
  return {
    ...released,
    acknowledged: true,
    operationConflicts: undefined,
    historicalOperationConflicts: mergeDeferredOperationConflicts(
      record.historicalOperationConflicts, record.operationConflicts,
    ),
    historicalConflictSnapshots: mergeDeferredConflictSnapshots(
      record.historicalConflictSnapshots, record.deferredConflictSnapshots,
    ),
    deferredOperationConflicts: undefined,
    deferredConflictSnapshots: undefined,
    retiredLocalHandoffs: [
      ...(record.retiredLocalHandoffs ?? []).filter(receipt => !(
        isSameLocalHandoffIdentity(receipt, input) && receipt.reservationId === input.reservationId
      )),
      {
        ownerUserId: input.ownerUserId, projectId: input.projectId,
        actionId: input.actionId, operationId: input.operationId,
        payloadDigest: input.payloadDigest, conflictFingerprint: input.conflictFingerprint,
        reservationId: input.reservationId,
      },
    ],
  };
}

/**
 * 决策完成后仍有晚到证据：保留记录并释放 handoff，让它作为新冲突重新可见，
 * 不能随整条记录删除而静默丢失证据。已退役的 handoff 保留为碑文，
 * 阻止陈旧标签页把已确认决策重新变成 required。
 */
function releasedRecordWithLateEvidence(
  record: StoredConflictRecord,
  input: VerifyProjectConflictLocalHandoffInput,
): StoredConflictRecord {
  const latest = getLatestDeferredConflictSnapshot(record);
  const { localHandoff: _released, ...released } = record;
  return {
    ...released,
    ...(latest ?? {}),
    acknowledged: false,
    retiredLocalHandoffs: [
      ...(record.retiredLocalHandoffs ?? []).filter(receipt => !(
        isSameLocalHandoffIdentity(receipt, input) && receipt.reservationId === input.reservationId
      )),
      {
        ownerUserId: input.ownerUserId, projectId: input.projectId,
        actionId: input.actionId, operationId: input.operationId,
        payloadDigest: input.payloadDigest, conflictFingerprint: input.conflictFingerprint,
        reservationId: input.reservationId,
      },
    ],
    operationConflicts: record.deferredOperationConflicts,
    historicalOperationConflicts: mergeDeferredOperationConflicts(
      record.historicalOperationConflicts, record.operationConflicts,
    ),
    historicalConflictSnapshots: mergeDeferredConflictSnapshots(
      record.historicalConflictSnapshots, record.deferredConflictSnapshots,
    ),
    deferredOperationConflicts: undefined,
    deferredConflictSnapshots: undefined,
  };
}

type StoredConflictMutation<T> = {
  delete?: boolean;
  record?: StoredConflictRecord;
  result: T;
};

function mutateStoredConflictLocalHandoff<T>(
  db: IDBDatabase,
  storeName: string,
  identity: Pick<ProjectConflictLocalHandoffIdentity, 'ownerUserId' | 'projectId'>,
  mutate: (record: StoredConflictRecord | undefined) => StoredConflictMutation<T>,
  storageFailure: T,
): Promise<T> {
  return new Promise(resolve => {
    let outcome: T | undefined;
    let settled = false;
    const finish = (result: T): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      const transaction = db.transaction([storeName], 'readwrite');
      const store = transaction.objectStore(storeName);
      const getRequest = store.get(getScopedConflictId(identity.projectId, identity.ownerUserId));

      getRequest.onsuccess = () => {
        const record = getRequest.result as StoredConflictRecord | undefined;
        const mutation = mutate(record);
        outcome = mutation.result;
        if (mutation.delete) {
          const deleteRequest = store.delete(getScopedConflictId(identity.projectId, identity.ownerUserId));
          deleteRequest.onerror = () => finish(storageFailure);
          return;
        }
        if (!mutation.record) return;
        const putRequest = store.put(mutation.record);
        putRequest.onerror = () => finish(storageFailure);
      };
      getRequest.onerror = () => finish(storageFailure);
      transaction.oncomplete = () => finish(outcome ?? storageFailure);
      transaction.onerror = () => finish(storageFailure);
      transaction.onabort = () => finish(storageFailure);
    } catch {
      finish(storageFailure);
    }
  });
}

function mergeOperationConflicts(
  existingConflicts: OperationConflictRecord[] | undefined,
  incomingConflicts: OperationConflictRecord[] | undefined,
): OperationConflictRecord[] {
  const merged: OperationConflictRecord[] = [];
  const conflictIndexes = new Map<string, number>();

  for (const conflict of [...(existingConflicts ?? []), ...(incomingConflicts ?? [])]) {
    const key = getOperationConflictStorageKey(conflict);
    const existingIndex = conflictIndexes.get(key);
    if (existingIndex === undefined) {
      conflictIndexes.set(key, merged.length);
      merged.push(conflict);
      continue;
    }

    merged[existingIndex] = {
      ...merged[existingIndex],
      ...conflict,
      remoteEntity: conflict.remoteEntity ?? merged[existingIndex].remoteEntity,
      details: conflict.details ?? merged[existingIndex].details,
    };
  }

  return merged;
}

export function isConflictRecordVisible(
  record: ConflictRecord | null | undefined,
  currentOwnerUserId: string,
): record is ConflictRecord {
  if (!record) return false;

  return typeof record.ownerUserId === 'string'
    && record.ownerUserId.length > 0
    && record.ownerUserId === currentOwnerUserId;
}

export function getConflictFallbackKey(
  projectId: string,
  ownerUserId: string,
  keyPrefix = CONFLICT_FALLBACK_KEY_PREFIX,
): string {
  if (ownerUserId === LEGACY_UNKNOWN_OWNER_USER_ID) {
    return `${keyPrefix}${projectId}`;
  }

  return `${keyPrefix}${ownerUserId}.${projectId}`;
}

export function selectPreferredConflictRecord(
  indexedRecord: ConflictRecord | null,
  fallbackRecord: ConflictRecord | null,
): ConflictRecord | null {
  if (!fallbackRecord) {
    return indexedRecord ? normalizeConflictRecordState(indexedRecord) : null;
  }

  if (!indexedRecord) {
    return normalizeConflictRecordState(fallbackRecord);
  }

  const indexedProtected = indexedRecord.localHandoff
    && indexedRecord.localHandoff.state !== 'complete';
  const fallbackProtected = fallbackRecord.localHandoff
    && fallbackRecord.localHandoff.state !== 'complete';
  if (indexedProtected !== fallbackProtected) {
    return indexedProtected ? indexedRecord : fallbackRecord;
  }

  return shouldPreferFallbackRecord(fallbackRecord, indexedRecord)
    ? fallbackRecord
    : indexedRecord;
}

function shouldPreferFallbackRecord(fallbackRecord: ConflictRecord, indexedRecord: ConflictRecord): boolean {
  if (fallbackRecord.conflictedAt !== indexedRecord.conflictedAt) {
    return fallbackRecord.conflictedAt > indexedRecord.conflictedAt;
  }

  return fallbackRecord.localVersion >= indexedRecord.localVersion;
}
