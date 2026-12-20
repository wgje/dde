import type { Project } from '../models';
import type { Result, OperationError } from '../utils/result';
import type { TaskDeleteBaseUpdatedAtMap } from './action-queue.types';
import type { ConflictRecord, OperationConflictRecord } from './conflict-storage.helpers';
import type { ConflictResolutionFingerprint } from './project-operation-conflict-fingerprint';

/**
 * 结构化合并失败读模型：仅用于本轮 UI 传输，绝不写入 `ConflictRecord`。
 * owner/fence/session/全量指纹共同绑定，任一项漂移即视为过期。
 */
export interface ConflictResolutionFailureView {
  schemaVersion: 1;
  code: 'CONNECTION_MERGE_BLOCKED' | 'TASK_REMOTE_TOMBSTONE_BLOCKED';
  failureKind: 'strict-connection-merge-blocked' | 'remote-tombstone-blocked' | 'remote-tombstone-verification-failed';
  projectId: string;
  action: 'merge' | 'plan' | 'local' | 'remote';
  ownerUserId: string;
  sessionGeneration: number;
  /** 仅内存保存，用于读取时比对；不随导出或 UI 输出。 */
  authFence?: string;
  /** 覆盖记录全部可枚举字段的指纹，不只是旧 conflict fingerprint。 */
  conflictFullFingerprint: string;
  createdAt: string;
  message: string;
  issues: Array<Record<string, unknown>>;
  taskIds?: string[];
  originalEvidenceRetained: true;
  actions: ReadonlyArray<'retry-remote' | 'use-local' | 'use-remote' | 'export-conflict-evidence'>;
}

export type ProjectSessionContext = {
  ownerUserId: string | null;
  sessionGeneration: number;
  authFence?: string;
};

export type ProjectConflictSnapshot = {
  projectId?: string;
  conflictedAt?: string;
  local?: Project;
  remote?: Project;
  /** 本轮 active 冲突的 remote 是否为当前新鲜获取；缺省视为未确认 */
  remoteSnapshotFresh?: boolean;
  localProject?: Project;
  remoteProject?: Project;
  pendingTaskDeleteIds?: string[];
  pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
  operationConflicts?: OperationConflictRecord[];
} | null;

export type ProjectConflictFingerprint = {
  projectId: string;
  ownerUserId: string | null;
  conflictedAt?: string;
  localVersion?: number;
  remoteVersion?: number;
  pendingTaskDeleteIds?: string[];
  pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
  operationConflictFingerprints?: string[];
};

export type ConflictSaveFlowOutcome = 'continue-cleanup' | 'stop-success' | 'stop-failure';

export interface ResolveConflictInternalOptions {
  projectId: string;
  preservePendingTaskDeletes: boolean;
  requiresRemoteProject: boolean;
  finalizeAsRemote: boolean;
  backgroundPersist: boolean;
  /** Force a new owner-scoped remote read before a conflict decision. */
  forceFreshRemote?: boolean;
  /** Revalidate authoritative local facts after acquiring the local writer. */
  beforePersist?: () => boolean;
  /** Resume an existing durable decision only; never create a new choice. */
  resumeOnly?: boolean;
  /** Exact decision basis observed by the caller before a selective plan is applied. */
  expectedResolutionFingerprint?: ConflictResolutionFingerprint;
  /** Re-read the cloud baseline and settle only when substantive content is identical. */
  requireAlignedProject?: boolean;
  filterPendingTaskDeletes?: (taskIds: string[]) => string[];
  runResolution: (localProject: Project, remoteProject: Project | undefined) => Promise<Result<Project, OperationError>>;
}

export interface ResolvedConflictSaveContext {
  resolutionGuard?: () => boolean;
  projectId: string;
  userId: string;
  resolvedProject: Project;
  remoteProject: Project | undefined;
  pendingTaskDeleteIds: string[];
  pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
  sessionContext: ProjectSessionContext;
  activeConflict: ProjectConflictSnapshot;
  conflictFingerprint?: ProjectConflictFingerprint;
  conflictRecord: ConflictRecord;
}

export interface ConflictResolutionContext {
  projectId: string;
  sessionContext: ProjectSessionContext;
  localProject: Project;
  remoteProject: Project | undefined;
  pendingTaskDeleteIds: string[];
  pendingTaskDeleteBaseUpdatedAtMap?: TaskDeleteBaseUpdatedAtMap;
  activeConflict: ProjectConflictSnapshot;
  conflictFingerprint?: ProjectConflictFingerprint;
  conflictRecord: ConflictRecord;
}
/**
 * Narrow remote-tombstone settlement contract. The service may only remove the
 * named task IDs after verifying the exact conflict fingerprint; it must never
 * substitute a whole-project remote overwrite or remap the task IDs.
 *
 * Resolution returns true only after the exact conflict is durably retired and
 * the local projection is committed. A false/throw path must preserve original
 * evidence; durable handoff/queue retirement may already have occurred before a
 * later remote or preimage validation fails.
 */
export interface RemoteTombstoneResolutionRequest {
  projectId: string;
  taskIds: readonly string[];
  ownerUserId?: string;
  conflictFingerprint: ProjectConflictFingerprint;
  /** Canonical digest of target tasks, incident connections, and direct children. */
  targetPreimageDigest: string;
}
