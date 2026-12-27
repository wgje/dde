/**
 * 备份系统共享模块
 * 包含备份数据结构、摘要校验与健康检查公共功能
 * 
 * 位置: supabase/functions/_shared/backup-utils.ts
 */

// ===========================================
// 类型定义
// ===========================================

/** 备份类型 */
export type BackupType = 'full' | 'incremental';

/** 备份数据结构 */
export interface BackupData {
  version: string;
  payloadVersion: string;
  type: BackupType;
  createdAt: string;
  checksum?: string;
  tableCounts: BackupTableCounts;
  coverage: BackupCoverage;
  projects: BackupProject[];
  tasks: BackupTask[];
  connections: BackupConnection[];
  attachments?: BackupAttachmentMeta[];
  /** 用户偏好设置（v1.1.0+） */
  userPreferences: BackupUserPreferences[];
  /** 黑匣子条目 - 专注模式数据（v1.1.0+） */
  blackBoxEntries: BackupBlackBoxEntry[];
  focusSessions: BackupFocusSession[];
  transcriptionUsage: BackupTranscriptionUsage[];
  routineTasks: BackupRoutineTask[];
  routineCompletions: BackupRoutineCompletion[];
  localState?: BackupLocalState;
}

export interface BackupTableCounts {
  projects: number;
  tasks: number;
  connections: number;
  userPreferences: number;
  blackBoxEntries: number;
  focusSessions: number;
  transcriptionUsage: number;
  routineTasks: number;
  routineCompletions: number;
}

export type BackupPreferenceEvidenceField =
  | 'theme'
  | 'colorMode'
  | 'autoResolveConflicts'
  | 'focusPreferences';

export type BackupPreferenceEvidenceReadStatus = 'present' | 'missing' | 'invalid' | 'unreadable';

export interface BackupPreferenceEvidenceCoverage {
  status: 'complete' | 'partial';
  local: Record<BackupPreferenceEvidenceField, BackupPreferenceEvidenceReadStatus>;
  remoteFallbackFields: BackupPreferenceEvidenceField[];
  invalidFields: BackupPreferenceEvidenceField[];
  unreadableFields: BackupPreferenceEvidenceField[];
}

export interface BackupCoverage {
  includesProjectData: boolean;
  includesCloudUserState: boolean;
  includesLocalState: boolean;
  /** Evidence status for the user-preferences row; partial never claims confirmed local values. */
  userPreferences?: BackupPreferenceEvidenceCoverage;
}

export interface BackupProject {
  id: string;
  userId: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  /** 数据版本号（乐观锁） */
  version?: number;
}

export interface BackupExternalSourceLink {
  id: string;
  sourceType: 'siyuan-block';
  targetId: string;
  uri: string;
  label?: string;
  hpath?: string;
  role?: 'context' | 'spec' | 'reference' | 'evidence' | 'next-action';
  sortOrder: number;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Structural recovery receipt carried by a trashed task. Declared locally so the
 * Edge/shared layer never imports application code (src/models).
 */
export interface BackupTaskStructureRecoveryReceipt {
  version: 1;
  operationId: string;
  kind: 'keep-children-recovery';
  ownerUserId: string;
  projectId: string;
  projectGeneration: number;
  deletedTaskId: string;
  createdAt: string;
  tasks: Array<{
    taskId: string;
    fields: Record<string, { before: unknown; after: unknown }>;
  }>;
  /** App Connection shape: no projectId (mirrors src/models TaskStructureRecoveryReceipt). */
  connections: BackupRecoveryConnection[];
  witness: {
    auditUpdatedAt: Record<string, string | null>;
    postStructureTokens?: Record<string, string>;
    structuralRevision?: string | null;
    taskIds: string[];
  };
}

/** Projection of the app Connection model without the backup-only projectId. */
export interface BackupRecoveryConnection {
  id: string;
  source: string;
  target: string;
  title?: string;
  description?: string;
  deletedAt?: string | null;
  updatedAt?: string;
  identityVersion?: 1 | 2;
}

/** Parking metadata stored on a trashed task, round-tripped verbatim. */
export interface BackupParkingMeta {
  state: 'focused' | 'parked';
  parkedAt?: string | null;
  lastVisitedAt?: string | null;
  contextSnapshot?: unknown;
  reminder?: unknown;
  pinned?: boolean;
}

/** Client-only restore metadata for a trashed task, round-tripped verbatim. */
export interface BackupTaskDeletedMeta {
  parentId: string | null;
  stage: number | null;
  order: number;
  rank: number;
  x: number;
  y: number;
  parkingMeta?: BackupParkingMeta | null;
  structureRecovery?: BackupTaskStructureRecoveryReceipt | null;
}

export interface BackupTask {
  id: string;
  projectId: string;
  title: string;
  content?: string;
  parentId?: string | null;
  stage?: number | null;
  order?: number;
  rank?: number;
  status?: string;
  x?: number;
  y?: number;
  displayId?: string;
  shortId?: string;
  attachments?: unknown[];
  /** 标签列表 */
  tags?: string[];
  /** 优先级 */
  priority?: string;
  /** 截止日期 */
  dueDate?: string | null;
  expected_minutes?: number | null;
  cognitive_load?: 'high' | 'low' | null;
  wait_minutes?: number | null;
  parkingMeta?: unknown | null;
  attentionMeta?: unknown | null;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
  deletedAt?: string | null;
  deletedMeta?: BackupTaskDeletedMeta;
  deletedConnections?: BackupRecoveryConnection[];
  /** Local structural identity; never a remote revision. */
  structureToken?: string;
  externalSourceLinks?: BackupExternalSourceLink[];
}

export interface BackupConnection {
  id: string;
  projectId: string;
  source: string;
  target: string;
  title?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  deletedAt?: string | null;
  relationKind?: 'dependency' | 'reference';
  identityVersion?: 1 | 2;
}

export interface BackupAttachmentMeta {
  id: string;
  taskId: string;
  name: string;
  type: string;
  size: number;
  storagePath: string;
}

/** 用户偏好设置备份 */
export interface BackupUserPreferences {
  id: string;
  userId: string;
  theme?: string;
  layoutDirection?: string;
  floatingWindowPref?: string;
  colorMode?: string;
  autoResolveConflicts?: boolean;
  localBackupEnabled?: boolean;
  localBackupIntervalMs?: number;
  focusPreferences?: unknown;
  createdAt?: string;
  updatedAt?: string;
}

/** 黑匣子条目备份（专注模式） */
export interface BackupBlackBoxEntry {
  id: string;
  projectId?: string | null;
  userId?: string | null;
  content: string;
  date?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string | null;
  isRead?: boolean;
  isCompleted?: boolean;
  isArchived?: boolean;
  snoozeUntil?: string | null;
  snoozeCount?: number;
  deletedAt?: string | null;
  focusMeta?: unknown;
}

export interface BackupFocusSession {
  id: string;
  userId: string;
  startedAt: string;
  endedAt?: string | null;
  sessionState: unknown;
  updatedAt?: string;
}

export interface BackupTranscriptionUsage {
  id: string;
  userId: string;
  date: string;
  audioSeconds: number;
  createdAt?: string;
}

export interface BackupRoutineTask {
  id: string;
  userId: string;
  title: string;
  maxTimesPerDay: number;
  isEnabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface BackupRoutineCompletion {
  id: string;
  routineId: string;
  userId: string;
  dateKey: string;
  count: number;
  updatedAt?: string;
}

/** Raw inspect-only snapshot candidates. Import must never implicitly publish or cloud-replay these. */
export interface BackupPendingOfflineSnapshotWrite {
  id: string;
  ownerUserId: string;
  savedAt: string;
  payload: string;
  state: 'pending' | 'writing' | 'failed' | 'superseded';
  reason: 'write-failed' | 'writer-paused' | 'superseded' | null;
}

export type BackupBlackBoxCheckpointRecord =
  | { key: string; exportState: 'captured'; recordJson: string }
  | { key: string; exportState: 'requires-device-inspection' };

export interface BackupBlackBoxCheckpointEvidence {
  schemaVersion: 1;
  ownerUserId: string;
  active: BackupBlackBoxCheckpointRecord | null;
  quarantine: BackupBlackBoxCheckpointRecord[];
}

export interface BackupLocalState {
  /** Owner-scoped inspect evidence only. Never installed as an active sync checkpoint by restore. */
  blackBoxCheckpointEvidence?: BackupBlackBoxCheckpointEvidence;
  offlineSnapshot?: {
    localStorage?: string | null;
    indexedDb?: string | null;
    pendingWrites?: BackupPendingOfflineSnapshotWrite[];
  };
  dockSnapshot?: {
    localStorage?: string | null;
    indexedDb?: unknown | null;
  };
  launchSnapshot?: {
    v1?: string | null;
    v2?: string | null;
  };
  parkedTaskCache?: {
    entries: unknown[];
    syncMetadata: Record<string, unknown>;
  };
  /** Owner-scoped RetryQueue items carry pending unknown-outcome state in lastFailure. */
  retryQueue?: unknown[];
  /**
   * Non-restorable RetryQueue memory evidence sidecar. Kept structural at the Edge
   * boundary; restore paths must continue to read only `retryQueue` and never merge
   * these raw memory rows into executable queue state.
   */
  retryQueueMemoryEvidence?: unknown;
  /** Explicit coverage for disk RetryQueue reads and the independent memory sidecar. */
  retryQueueCoverage?: unknown;
  /**
   * Owner-proven per-key removal fence journal bytes kept as inspect evidence.
   * Restore must preserve/append these fences and never merge them into `retryQueue`.
   */
  retryQueueRemovalFenceJournal?: unknown;
  /** Owner-scoped RetryQueue items quarantined for manual review, never replay. */
  legacyRetryReview?: unknown[];
  /** Owner-scoped non-destructive archive marks for legacy review evidence (digest overlay). */
  legacyRetryReviewArchive?: unknown[];
  /** Owner-scoped BlackBox reconciliation observations; inspect-only evidence. */
  legacyRetryReviewReconcileEvidence?: unknown[];
  /** Device-only inspect-only unknown-owner RetryQueue bytes; never owner-assigned or replayed. */
  legacyRetryReviewDevice?: unknown;
  /** Raw-bytes/key/owner receipt for legacy ActionQueue review evidence; inspect-only. */
  legacyActionReview?: unknown;
  actionQueue?: unknown;
  deadLetters?: unknown[];
  /** Owner-scoped inspect-only Focus conflict archive, kept independent of replayable queues. */
  focusConflictArchives?: BackupFocusConflictArchiveRecord | null;
  conflicts?: unknown[];
  taskTombstones?: unknown;
  connectionTombstones?: unknown;
  /**
   * 思源知识锚点尚未推送到 Supabase 的本机 pending 项。
   * 备份时一并打包，跨设备恢复后可继续 flushPendingLinks 完成同步。
   */
  externalSourcePendingLinks?: unknown[];
  /**
   * 尚未上传到 Supabase Storage 的附件二进制 outbox。
   * Blob 必须编码成 JSON 可序列化数据，避免备份文件只保留附件元数据而丢失本体。
   */
  attachmentUploadOutbox?: BackupPendingAttachmentUpload[];
  /** Owner-scoped cleanup intents and unverified legacy evidence; inspect-only, never replay-deleted on restore. */
  attachmentCleanupOutbox?: BackupAttachmentCleanupEntry[];
  /** Explicit cleanup-outbox read metadata; survives zero records and nextSequence-only evidence. */
  attachmentCleanupMetadata?: BackupAttachmentCleanupMetadata;
  /**
   * Owner-scoped attachment restore hold registry evidence.
   *
   * Self-describing snapshot (`schemaVersion` + `format`) produced by
   * `AttachmentRestoreHoldRegistryService.exportSnapshot`. Kept as `unknown`
   * because this shared file must stay dependency-free for Edge Functions;
   * consumers validate it before adopting anything. Inspect-only on import.
   */
  attachmentRestoreHoldRegistry?: unknown;
  /**
   * Owner-scoped raw local-mutation journal and snapshot-authority evidence.
   * Inspect-only on restore; client restore paths validate binding and owner
   * through the local-mutation bridge before admitting it.
   */
  localMutationRecovery?: unknown;
  /**
   * Personal data safety protocol snapshot.
   *
   * This is intentionally structural and dependency-free because this file is
   * shared with Supabase Edge Function code. The richer client-side helpers live
   * in `src/services/data-safety-*`.
   */
  dataSafety?: BackupDataSafetySnapshot;
}

export interface BackupFocusConflictArchiveRecord {
  id: string;
  kind: 'focus-conflict-archive';
  schemaVersion: 1;
  ownerUserId: string;
  archives: unknown[];
}

export interface BackupPendingAttachmentUpload {
  /** Required for replay; absent legacy rows are quarantined during restore. */
  ownerUserId?: string;
  /** Identifies the exact queued upload generation for conditional cleanup. */
  operationId?: string;
  attachmentId: string;
  blobKey: string;
  fileName: string;
  mimeType: string;
  size: number;
  createdAt: string;
  encoding: 'base64';
  blobBase64: string;
  /** Exact replay envelope, kept structural at the Edge boundary. */
  recovery?: { operationId: string; payload: unknown };
}

export interface BackupAttachmentCleanupRecord {
  source: 'cleanup-outbox';
  ownerUserId: string;
  path: string;
  operationId: string;
  createdAt: string;
  updatedAt: string;
  sequence?: number;
  attemptCount: number;
  lastError?: string;
  bucketName?: string;
}

/** Raw legacy evidence. The querying owner is not proof of the entry owner. */
export interface BackupAttachmentCleanupLegacyEvidence {
  source: 'unverified-legacy';
  queryOwnerUserId: string;
  ownerUserId: null;
  storageKey: unknown;
  raw: unknown;
}

export type BackupAttachmentCleanupEntry =
  | BackupAttachmentCleanupRecord
  | BackupAttachmentCleanupLegacyEvidence;

export interface BackupAttachmentCleanupMetadata {
  schemaVersion: 1;
  ownerUserId: string;
  nextSequence: number | null;
  recordCount: number;
  legacyEvidenceCount: number;
  readWindow: { startedAt: string; finishedAt: string };
}
export interface BackupDataSafetySnapshot {
  schemaVersion: '1.0.0';
  exportedAt: string;
  ownerUserId: string;
  syncSnapshot: {
    syncState: Record<string, unknown> & {
      lastSyncTime: string | null;
      pendingCount: number;
    };
    projectCursors: unknown[];
    queueCounts: {
      retryQueue: number;
      actionQueue: number;
      deadLetters: number;
    };
  };
  replayLog: BackupDataSafetyReplayEntry[];
  replayPlan: BackupDataSafetyReplayPlan;
  lastWriteExplain: BackupDataSafetyLastWriteExplain | null;
  /** Owner-scoped OfflineCommandStore export; kept structural for shared edge-function types. */
  offlineCommandStore?: unknown;
}

export interface BackupDataSafetyReplayPlan {
  idempotencyKey: string;
  ownerUserId: string;
  exportedAt: string;
  steps: BackupDataSafetyReplayPlanStep[];
  summary: {
    replayable: number;
    inspectOnly: number;
    retryQueue: number;
    actionQueue: number;
    auditLog: number;
  };
}

export interface BackupDataSafetyReplayPlanStep {
  source: 'retryQueue' | 'actionQueue' | 'auditLog';
  operationId: string;
  entityType: string;
  entityId: string;
  operation: string;
  replayable: boolean;
  reason: string;
  localTimestamp: number;
  updatedAtBaseline?: string | null;
  retryCount: number;
  queue: {
    enteredRetryQueue: boolean;
    retryCount: number;
    deadLettered?: boolean;
  };
  rpc: Record<string, unknown> & {
    status: string;
  };
  lww: {
    decision: string;
    reason: string;
  };
  lastSyncTime: {
    before: string | null;
    after: string | null;
    advanced: boolean;
  };
}

export interface BackupDataSafetyReplayEntry {
  operationId: string;
  entityType: string;
  entityId: string;
  operation: string;
  sourceUserId?: string;
  localCommittedAt: number;
  baseUpdatedAt?: string | null;
  queue: {
    enteredRetryQueue: boolean;
    retryCount: number;
    deadLettered?: boolean;
  };
  rpc: Record<string, unknown> & {
    status: string;
  };
  lww: {
    decision: string;
    reason: string;
  };
  lastSyncTime: {
    before: string | null;
    after: string | null;
    advanced: boolean;
  };
}

export interface BackupDataSafetyLastWriteExplain {
  operationId: string;
  actor: {
    sourceUserId?: string;
  };
  entity: {
    type: string;
    id: string;
  };
  operation: string;
  localTimestamp: number;
  updatedAtBaseline?: string | null;
  beforeVersion?: string | null;
  afterVersion?: string | null;
  queueResult: {
    enteredRetryQueue: boolean;
    retryCount: number;
    deadLettered?: boolean;
  };
  rpcResult: Record<string, unknown> & {
    status: string;
  };
  lwwDecision: {
    decision: string;
    reason: string;
  };
  lastSyncTime: {
    before: string | null;
    after: string | null;
    advanced: boolean;
  };
}

/** 健康校验结果 */
export interface BackupValidation {
  isJsonValid: boolean;
  hasRequiredTables: boolean;
  projectCount: number;
  taskCount: number;
  connectionCount: number;
  taskCountInRange: boolean;
  orphanedTasks: number;
  brokenConnections: number;
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export function buildTableCounts(data: BackupData): BackupTableCounts {
  return {
    projects: data.projects?.length ?? 0,
    tasks: data.tasks?.length ?? 0,
    connections: data.connections?.length ?? 0,
    userPreferences: data.userPreferences?.length ?? 0,
    blackBoxEntries: data.blackBoxEntries?.length ?? 0,
    focusSessions: data.focusSessions?.length ?? 0,
    transcriptionUsage: data.transcriptionUsage?.length ?? 0,
    routineTasks: data.routineTasks?.length ?? 0,
    routineCompletions: data.routineCompletions?.length ?? 0,
  };
}

// ===========================================
// 配置常量
// ===========================================

export const BACKUP_CONFIG = {
  /** 备份版本 */
  VERSION: '2.0.0',
  
  /** 健康校验配置 */
  VALIDATION: {
    /** 任务数变化阈值 - 分级告警 */
    TASK_COUNT_CHANGE: {
      WARNING_RATIO: 0.1,    // 10% → 警告
      BLOCK_RATIO: 0.3,      // 30% → 阻止备份
      ABSOLUTE_THRESHOLD: 20, // 变化超过 20 个任务 → 至少触发警告
      MIN_TASK_COUNT_FOR_RATIO: 50, // 小于 50 个任务时使用绝对值
    },
    /** 是否允许空备份 */
    ALLOW_EMPTY_BACKUP: false,
    /** 最小项目数（低于则告警） */
    MIN_PROJECT_COUNT: 1,
    /** 孤儿任务阈值（超过则告警） */
    MAX_ORPHANED_TASKS: 10,
    /** 断开连接阈值 */
    MAX_BROKEN_CONNECTIONS: 20,
  },
} as const;

// ===========================================
// 完整性校验工具
// ===========================================

/**
 * 计算数据的 SHA-256 校验和
 * @param data 要计算的数据
 * @returns 十六进制编码的校验和
 */
export async function calculateChecksum(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' 
    ? new TextEncoder().encode(data) 
    : data;
  
  // 使用 ArrayBuffer 确保类型兼容
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = new Uint8Array(hashBuffer);
  
  return Array.from(hashArray)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// ===========================================
// 健康校验
// ===========================================

/**
 * 执行备份健康校验
 */
function attachmentCleanupValidationError(cleanup: BackupAttachmentCleanupEntry): string | null {
  if (!isRecord(cleanup)) return 'attachment cleanup outbox entry is not an object';
  if (cleanup.source === 'unverified-legacy') {
    if (typeof cleanup.queryOwnerUserId !== 'string' || cleanup.queryOwnerUserId.length === 0) {
      return 'attachment cleanup legacy evidence has no queryOwnerUserId';
    }
    if (cleanup.ownerUserId !== null) return 'attachment cleanup legacy evidence must not claim an owner';
    if (!Object.prototype.hasOwnProperty.call(cleanup, 'storageKey')) return 'attachment cleanup legacy evidence has no storageKey';
    if (!Object.prototype.hasOwnProperty.call(cleanup, 'raw')) return 'attachment cleanup legacy evidence has no raw value';
    return null;
  }
  if (cleanup.source !== 'cleanup-outbox') return 'attachment cleanup outbox entry has no source';
  if (typeof cleanup.ownerUserId !== 'string' || cleanup.ownerUserId.length === 0) return 'attachment cleanup outbox entry has no ownerUserId';
  if (typeof cleanup.path !== 'string' || cleanup.path.split('/', 1)[0] !== cleanup.ownerUserId) return 'attachment cleanup outbox entry has an invalid owner path';
  if (typeof cleanup.operationId !== 'string' || cleanup.operationId.length === 0) return 'attachment cleanup outbox entry has no operationId';
  if (typeof cleanup.createdAt !== 'string' || typeof cleanup.updatedAt !== 'string') return 'attachment cleanup outbox entry has invalid timestamps';
  if (typeof cleanup.attemptCount !== 'number' || !Number.isInteger(cleanup.attemptCount) || cleanup.attemptCount < 0) return 'attachment cleanup outbox entry has an invalid attemptCount';
  if (cleanup.sequence !== undefined && (!Number.isSafeInteger(cleanup.sequence) || cleanup.sequence <= 0)) return 'attachment cleanup outbox entry has an invalid sequence';
  if (cleanup.lastError !== undefined && typeof cleanup.lastError !== 'string') return 'attachment cleanup outbox entry has an invalid lastError';
  if (cleanup.bucketName !== undefined && (typeof cleanup.bucketName !== 'string' || cleanup.bucketName.length === 0)) return 'attachment cleanup outbox entry has an invalid bucketName';
  return null;
}
function attachmentCleanupMetadataValidationError(
  metadata: BackupAttachmentCleanupMetadata | undefined,
  entries: BackupAttachmentCleanupEntry[] | undefined,
): string | null {
  if (metadata === undefined) return null;
  if (!isRecord(metadata)) return 'attachment cleanup metadata is not an object';
  if (metadata.schemaVersion !== 1) return 'attachment cleanup metadata has an unsupported schemaVersion';
  if (typeof metadata.ownerUserId !== 'string' || metadata.ownerUserId.length === 0) {
    return 'attachment cleanup metadata has no ownerUserId';
  }
  if (metadata.nextSequence !== null
    && (!Number.isSafeInteger(metadata.nextSequence) || metadata.nextSequence < 0)) {
    return 'attachment cleanup metadata has an invalid nextSequence';
  }
  if (!Number.isSafeInteger(metadata.recordCount) || metadata.recordCount < 0) {
    return 'attachment cleanup metadata has an invalid recordCount';
  }
  if (!Number.isSafeInteger(metadata.legacyEvidenceCount) || metadata.legacyEvidenceCount < 0) {
    return 'attachment cleanup metadata has an invalid legacyEvidenceCount';
  }
  if (!isRecord(metadata.readWindow)
    || typeof metadata.readWindow['startedAt'] !== 'string'
    || typeof metadata.readWindow['finishedAt'] !== 'string') {
    return 'attachment cleanup metadata has an invalid readWindow';
  }
  const records = (entries ?? []).filter(entry => entry.source === 'cleanup-outbox').length;
  const legacy = (entries ?? []).filter(entry => entry.source === 'unverified-legacy').length;
  if (records !== metadata.recordCount || legacy !== metadata.legacyEvidenceCount) {
    return 'attachment cleanup metadata counts do not match exported entries';
  }
  return null;
}

function connectionIdentityVersionError(connection: BackupConnection): string | null {
  const identityVersion = (connection as { identityVersion?: unknown }).identityVersion;
  return identityVersion === undefined || identityVersion === 1 || identityVersion === 2
    ? null
    : 'connection ' + connection.id + ' has invalid identityVersion ' + JSON.stringify(identityVersion);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function deletedMetaValidationError(taskId: string, value: unknown): string | null {
  if (!isRecord(value)) return 'task ' + taskId + ' has invalid deletedMeta (not an object)';
  const parentId = value['parentId'];
  if (parentId !== null && typeof parentId !== 'string') {
    return 'task ' + taskId + ' has invalid deletedMeta.parentId';
  }
  const stage = value['stage'];
  if (stage !== null && !(typeof stage === 'number' && Number.isInteger(stage))) {
    return 'task ' + taskId + ' has invalid deletedMeta.stage';
  }
  for (const field of ['order', 'rank', 'x', 'y']) {
    if (!isFiniteNumber(value[field])) return 'task ' + taskId + ' has invalid deletedMeta.' + field;
  }
  const receipt = value['structureRecovery'];
  if (receipt !== undefined && receipt !== null) {
    if (!isRecord(receipt)) return 'task ' + taskId + ' has invalid deletedMeta.structureRecovery';
    if (receipt['version'] !== 1 || receipt['kind'] !== 'keep-children-recovery') {
      return 'task ' + taskId + ' has unsupported deletedMeta.structureRecovery';
    }
  }
  return null;
}

function deletedConnectionsValidationError(taskId: string, value: unknown): string | null {
  if (!Array.isArray(value)) return 'task ' + taskId + ' has invalid deletedConnections (not an array)';
  for (const connection of value) {
    if (!isRecord(connection) || typeof connection['id'] !== 'string' || connection['id'].length === 0) {
      return 'task ' + taskId + ' has deletedConnections entry without a valid id';
    }
    if (typeof connection['source'] !== 'string' || typeof connection['target'] !== 'string') {
      return 'task ' + taskId + ' has deletedConnections entry without source/target';
    }
    const identityError = connectionIdentityVersionError(connection as unknown as BackupConnection);
    if (identityError) return identityError;
  }
  return null;
}

function taskRecoveryValidationErrors(task: BackupTask): string[] {
  const errors: string[] = [];
  if (task.deletedMeta !== undefined) {
    const error = deletedMetaValidationError(task.id, task.deletedMeta);
    if (error) errors.push(error);
  }
  if (task.deletedConnections !== undefined) {
    const error = deletedConnectionsValidationError(task.id, task.deletedConnections);
    if (error) errors.push(error);
  }
  if (task.structureToken !== undefined && typeof task.structureToken !== 'string') {
    errors.push('task ' + task.id + ' has invalid structureToken');
  }
  return errors;
}

export function validateBackup(
  data: BackupData,
  previousMeta?: { taskCount: number; tableCounts?: Partial<BackupTableCounts> } | null
): BackupValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  
  // 1. 基础结构校验
  const hasRequiredTables = 
    Array.isArray(data.projects) &&
    Array.isArray(data.tasks) &&
    Array.isArray(data.connections) &&
    Array.isArray(data.userPreferences) &&
    Array.isArray(data.blackBoxEntries) &&
    Array.isArray(data.focusSessions) &&
    Array.isArray(data.transcriptionUsage) &&
    Array.isArray(data.routineTasks) &&
    Array.isArray(data.routineCompletions);
  
  if (!hasRequiredTables) {
    errors.push('缺少必需的数据表 (projects, tasks, connections)');
  }
  
  const projectCount = data.projects?.length ?? 0;
  const taskCount = data.tasks?.length ?? 0;
  const connectionCount = data.connections?.length ?? 0;

  for (const cleanup of data.localState?.attachmentCleanupOutbox ?? []) {
    const cleanupError = attachmentCleanupValidationError(cleanup);
    if (cleanupError) errors.push(cleanupError);
  }
  const cleanupMetadataError = attachmentCleanupMetadataValidationError(
    data.localState?.attachmentCleanupMetadata,
    data.localState?.attachmentCleanupOutbox,
  );
  if (cleanupMetadataError) errors.push(cleanupMetadataError);
  if ((data.localState?.attachmentCleanupOutbox ?? []).length > 0
    || data.localState?.attachmentCleanupMetadata !== undefined) {
    warnings.push('attachment cleanup outbox is inspect-only; restored only as isolated quarantine');
  }
  for (const connection of data.connections ?? []) {
    const identityError = connectionIdentityVersionError(connection);
    if (identityError) errors.push(identityError);
  }

  // Recovery evidence is only usable verbatim. Reject a malformed payload before
  // any restore writes instead of silently dropping it downstream.
  for (const task of data.tasks ?? []) {
    errors.push(...taskRecoveryValidationErrors(task));
  }
  
  // 2. 空备份检查
  if (!BACKUP_CONFIG.VALIDATION.ALLOW_EMPTY_BACKUP && taskCount === 0) {
    errors.push('备份数据为空 (任务数=0)');
  }
  
  // 3. 最小项目数检查
  if (projectCount < BACKUP_CONFIG.VALIDATION.MIN_PROJECT_COUNT) {
    warnings.push(`项目数 (${projectCount}) 低于最小值 (${BACKUP_CONFIG.VALIDATION.MIN_PROJECT_COUNT})`);
  }
  
  const countThresholds = {
    tasks: BACKUP_CONFIG.VALIDATION.TASK_COUNT_CHANGE,
    default: {
      WARNING_RATIO: 0.1,
      BLOCK_RATIO: 0.3,
      ABSOLUTE_THRESHOLD: 1,
      MIN_TASK_COUNT_FOR_RATIO: 1,
    },
  } as const;

  const validateCountDrift = (
    label: string,
    previousCount: number,
    currentCount: number,
    thresholds: {
      WARNING_RATIO: number;
      BLOCK_RATIO: number;
      ABSOLUTE_THRESHOLD: number;
      MIN_TASK_COUNT_FOR_RATIO: number;
    },
  ): { inRange: boolean } => {
    if (previousCount <= 0) {
      return { inRange: true };
    }

    const change = Math.abs(currentCount - previousCount);
    const ratio = change / previousCount;
    const useAbsolute = previousCount < thresholds.MIN_TASK_COUNT_FOR_RATIO;

    if (useAbsolute) {
      if (change > thresholds.ABSOLUTE_THRESHOLD) {
        if (ratio > thresholds.BLOCK_RATIO) {
          errors.push(`${label} count changed beyond threshold: ${previousCount} → ${currentCount}`);
          return { inRange: false };
        }
        warnings.push(`${label} count changed unexpectedly: ${previousCount} → ${currentCount} (${change})`);
      }
      return { inRange: true };
    }

    if (ratio > thresholds.BLOCK_RATIO && change >= thresholds.ABSOLUTE_THRESHOLD) {
      errors.push(`${label} count changed beyond threshold: ${previousCount} → ${currentCount} (${(ratio * 100).toFixed(1)}%)`);
      return { inRange: false };
    }
    if ((ratio > thresholds.WARNING_RATIO || change >= thresholds.ABSOLUTE_THRESHOLD) && change > 0) {
      warnings.push(`${label} count changed unexpectedly: ${previousCount} → ${currentCount} (${(ratio * 100).toFixed(1)}%)`);
    }
    return { inRange: true };
  };

  // 4. 表级数量变化检查
  let taskCountInRange = true;
  if (previousMeta && previousMeta.taskCount > 0) {
    taskCountInRange = validateCountDrift(
      'tasks',
      previousMeta.taskCount,
      taskCount,
      countThresholds.tasks,
    ).inRange;
  }

  const previousTableCounts = previousMeta?.tableCounts ?? {};
  for (const [label, currentCount] of Object.entries(buildTableCounts(data))) {
    if (label === 'tasks') continue;
    const previousCount = previousTableCounts[label as keyof BackupTableCounts];
    if (typeof previousCount === 'number' && previousCount > 0) {
      validateCountDrift(label, previousCount, currentCount, countThresholds.default);
    }
  }
  
  // 5. 孤儿任务检测
  const projectIds = new Set(data.projects?.map(p => p.id) ?? []);
  const orphanedTasks = data.tasks?.filter(t => t.projectId && !projectIds.has(t.projectId)) ?? [];
  if (orphanedTasks.length > BACKUP_CONFIG.VALIDATION.MAX_ORPHANED_TASKS) {
    warnings.push(`发现 ${orphanedTasks.length} 个孤儿任务（无对应项目）`);
  }
  
  // 6. 断开连接检测
  const taskIds = new Set(data.tasks?.map(t => t.id) ?? []);
  const brokenConnections = data.connections?.filter(
    c => !taskIds.has(c.source) || !taskIds.has(c.target)
  ) ?? [];
  if (brokenConnections.length > BACKUP_CONFIG.VALIDATION.MAX_BROKEN_CONNECTIONS) {
    warnings.push(`发现 ${brokenConnections.length} 个断开的连接（端点任务不存在）`);
  }
  
  return {
    isJsonValid: true, // JSON 解析成功才能到这里
    hasRequiredTables,
    projectCount,
    taskCount,
    connectionCount,
    taskCountInRange,
    orphanedTasks: orphanedTasks.length,
    brokenConnections: brokenConnections.length,
    ok: errors.length === 0,
    errors,
    warnings,
  };
}
