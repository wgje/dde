import { Component, inject, Injector, Output, EventEmitter, computed, signal, OnInit, ChangeDetectionStrategy, input, DestroyRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { buildSyncFailureUserFeedback, buildPendingActionUserFeedback, buildRetryQueueUserFeedback } from '../../../utils/sync-user-feedback';
import { ActionQueueService } from '../../../services/action-queue.service';
import { FocusConflictRecoveryService, type FocusConflictComparison } from '../../../services/focus-conflict-recovery.service';
import { HistoricalTaskPositionRecoveryService } from '../../../services/historical-task-position-recovery.service';
import type { HistoricalPositionRecoveryChoice } from '../../../services/local-mutation-startup-recovery.service';
import { TaskReplayIdentityConflictRecoveryService, type TaskReplayIdentityConflictInspection } from '../../../services/task-replay-identity-conflict-recovery.service';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction, TaskPayload } from '../../../services/action-queue.types';
import {
  isPreservedRemoteFocusConflict as isPreservedRemoteFocusConflictPure,
  isSupersededFocusRecoveryAttempt,
  projectActionQueueDeadLetterCounts,
} from '../../../services/action-queue-dead-letter-counts.helpers';
import {
  isTaskReplayIdentityConflictDeadLetter,
  isFocusReplayIdentityConflictDeadLetter,
  requiresExplicitConflictRecovery as requiresConflictRecovery,
} from '../../../services/queue-conflict-recovery.helpers';
import { SyncStateService } from '../../core/services/sync/sync-state.service';
import { RetryQueueService } from '../../core/services/sync/retry-queue.service';
import { AuthService } from '../../../services/auth.service';
import { isBackupPreferenceEvidenceIncompleteError } from '../../../services/disaster-backup-preference-evidence';
import { adaptDataSafetyExport } from '../../../services/data-safety-export-evidence';
import { serializeRawEvidence } from '../../../services/data-safety-evidence-json';
import {
  isRetryQueueRawEvidenceIncomplete,
  isRetryQueueRawInspectError,
  retryQueueRawInspectReasonOf,
} from '../../../services/retry-queue-raw-evidence';
import { ConflictStorageService, ConflictRecord, createProjectConflictRecordFingerprint } from '../../../services/conflict-storage.service';
import { ProjectOperationService } from '../../../services/project-operation.service';
import type { ConflictResolutionFailureView } from '../../../services/project-operation-conflict.types';
import { UserSessionService } from '../../../services/user-session.service';
import {
  buildConflictEvidenceExport,
  sha256Hex,
  toConflictEvidenceSources,
} from '../../../services/conflict-evidence-export';
import { captureRemoteTombstonePreimage, type RemoteTombstonePreimage } from '../../../services/remote-tombstone-preimage.helpers';
import { ToastService } from '../../../services/toast.service';
import { SentryLazyLoaderService } from '../../../services/sentry-lazy-loader.service';
import { captureRecoveryExportFailure } from '../../../services/recovery-export-failure-telemetry';
import { SyncCoordinatorService } from '../../../services/sync-coordinator.service';
import { ConflictAutoResolverService, AutoResolutionReport } from '../../../services/conflict-auto-resolver.service';
import { type ConnectionResolutionChoice, type ConflictFieldEvidence, type ConflictResolutionPlan, type TaskResolutionChoice } from '../../../services/conflict-resolution.types';
import {
  captureConflictFingerprint,
  captureConflictResolutionFingerprint,
  doesStoredConflictMatchFingerprint,
  doesStoredConflictMatchResolutionFingerprint,
  type ConflictFingerprint,
  type ConflictResolutionFingerprint,
} from '../../../services/project-operation-conflict-fingerprint';
import type { Connection, Project, Task } from '../../../models';
import {
  analyzeConflictContent,
  type ConflictContentAnalysis,
} from '../../../services/conflict-content-diff.helpers';
import type {
  LegacyRetryReviewArchiveRecord,
  LegacyRetryReviewEntry,
  LegacyRetryReviewExportSnapshot,
  LegacyRetryReviewExportToken,
  LegacyReviewArchiveResult,
  LegacyBlackBoxReviewRecoveryResult,
  LegacyTaskUpsertReviewRecoveryResult,
  RetryQueueItem,
} from '../../core/services/sync/retry-queue.types';
import { ConflictTaskDiffComponent, getSelectableConflictTaskIds, TaskResolutionMap } from '../components/conflict-task-diff.component';
import { ProjectStore } from '../../core/state/stores';
import { ProjectStateService } from '../../../services/project-state.service';
import { LoggerService } from '../../../services/logger.service';
import { DisasterBackupService } from '../../../services/disaster-backup.service';
import type { LegacyRetryReviewDeviceState } from '../../../services/legacy-retry-review-backup.helpers';
import type { LegacyRetryReviewProjection } from '../../core/services/sync/retry-queue-legacy-review-projection';
import { countTaskHandoffOverlap, SyncQueueStatusProjectionService } from '../components/sync-queue-status-projection.service';
import { TIMEOUT_CONFIG } from '../../../config/timeout.config';

export const RESYNC_UI_TIMEOUT_MS = TIMEOUT_CONFIG.HEAVY + TIMEOUT_CONFIG.QUICK;

class ResyncUiTimeoutError extends Error {
  constructor() {
    super('resync-ui-timeout');
    this.name = 'ResyncUiTimeoutError';
  }
}

interface ManualSyncResult {
  title: string;
  message: string;
  requiresConflictReview?: boolean;
  reviewTab?: TabKey;
  completedSync?: { ownerUserId: string | null; explanations: readonly string[] };
}

type TabKey = 'status' | 'conflicts' | 'queue';
type ConflictAction = 'local' | 'remote' | 'merge' | 'plan' | 'resume' | 'aligned';
type LegacyReviewUiResultKind = 'archived' | 'blocked' | 'error' | 'recovered' | 'queued' | 'review' | 'unknown';
interface LegacyReviewUiResult {
  kind: LegacyReviewUiResultKind;
  message: string;
  operationId?: string;
}
type OperationConflict = NonNullable<ConflictRecord['operationConflicts']>[number];

interface OperationConflictSummary {
  id: string;
  actionLabel: string;
  reasonLabel: string;
  localSummary: string;
  /** Latest remote snapshot for this entity when the conflict record has one. */
  remoteSummary: string;
  /** Remote entity stored by this specific failed operation attempt. */
  historicalRemoteSummary?: string;
  /** Exact local payload queued by the failed attempt when current Store differs. */
  attemptedLocalSummary?: string;
  hasLatestRemoteSnapshot: boolean;
  message: string;
  operationId?: string;
  conflictedAt: string;
  snapshotNote: string;
}

interface TombstoneExportReceipt {
  sourceKey: string;
  taskIds: readonly string[];
  preimageDigest: string;
  indexedDbFingerprint: string | null;
  fallbackFingerprint: string | null;
}

function stableEvidenceJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => stableEvidenceJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key =>
      `${JSON.stringify(key)}:${stableEvidenceJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

interface ConnectionConflictCandidate {
  side: 'local' | 'remote';
  id: string;
  source: string;
  target: string;
  relationKind: string;
  identityVersion: string;
}

interface ConnectionConflictGroup {
  key: string;
  label: string;
  reason: string;
  candidates: ConnectionConflictCandidate[];
}

interface ConflictBlockerItem {
  id: string;
  label: string;
  detail: string;
}

function connectionIdentityVersion(connection: Connection): 1 | 2 | 'unknown' {
  if (connection.identityVersion === 1 || connection.identityVersion === 2) return connection.identityVersion;
  if (connection.identityVersion === undefined || connection.identityVersion === null) return 1;
  return 'unknown';
}

function connectionRelationKind(connection: Connection): string {
  const version = connectionIdentityVersion(connection);
  return version === 2 ? '独立关系' : version === 1 ? '端点唯一' : '未知关系';
}

function connectionEvidenceLabel(connection: Connection): string {
  const endpoints = `${connection.source || '?'} -> ${connection.target || '?'}`;
  const version = connectionIdentityVersion(connection);
  return `#${connection.id} · ${connectionRelationKind(connection)} · v${version} · ${endpoints}`
    + (connection.title ? ` · ${connection.title}` : '');
}

function projectConnections(project: Project | undefined): Project['connections'] {
  return Array.isArray(project?.connections) ? project.connections : [];
}

function connectionCandidate(connection: Connection, side: 'local' | 'remote'): ConnectionConflictCandidate {
  return {
    side,
    id: connection.id,
    source: connection.source,
    target: connection.target,
    relationKind: connectionRelationKind(connection),
    identityVersion: String(connectionIdentityVersion(connection)),
  };
}

function addConnectionConflictGroup(
  groups: Map<string, ConnectionConflictGroup>,
  group: ConnectionConflictGroup,
): void {
  const existing = groups.get(group.key);
  if (!existing) {
    groups.set(group.key, group);
    return;
  }
  const seen = new Set(existing.candidates.map(candidate => `${candidate.side}:${candidate.id}:${candidate.source}:${candidate.target}`));
  for (const candidate of group.candidates) {
    const key = `${candidate.side}:${candidate.id}:${candidate.source}:${candidate.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    existing.candidates.push(candidate);
  }
}

function collectIdConflictGroups(
  local: Project['connections'],
  remote: Project['connections'],
): Map<string, ConnectionConflictGroup> {
  const groups = new Map<string, ConnectionConflictGroup>();
  const localById = new Map<string, Connection[]>();
  const remoteById = new Map<string, Connection[]>();
  for (const connection of local) localById.set(connection.id, [...(localById.get(connection.id) ?? []), connection]);
  for (const connection of remote) remoteById.set(connection.id, [...(remoteById.get(connection.id) ?? []), connection]);

  for (const [id, localCopies] of localById) {
    const remoteCopies = remoteById.get(id);
    if (!remoteCopies) continue;
    for (const localCopy of localCopies) {
      for (const remoteCopy of remoteCopies) {
        const payloadDiffers = localCopy.source !== remoteCopy.source || localCopy.target !== remoteCopy.target;
        const versionDiffers = connectionIdentityVersion(localCopy) !== connectionIdentityVersion(remoteCopy);
        if (!payloadDiffers && !versionDiffers) continue;
        // Tombstone wins over active identity edits; do not offer a side that would resurrect it.
        if (localCopy.deletedAt || remoteCopy.deletedAt) continue;
        addConnectionConflictGroup(groups, {
          key: `id:${id}`,
          label: `关系 ID ${id}`,
          reason: payloadDiffers ? '端点不同' : '身份版本不同',
          candidates: [connectionCandidate(localCopy, 'local'), connectionCandidate(remoteCopy, 'remote')],
        });
      }
    }
  }
  return groups;
}

function collectEndpointConflictGroups(
  local: Project['connections'],
  remote: Project['connections'],
): Map<string, ConnectionConflictGroup> {
  const groups = new Map<string, ConnectionConflictGroup>();
  const buckets = new Map<string, { source: string; target: string; candidates: ConnectionConflictCandidate[] }>();
  for (const [side, connections] of [['local', local], ['remote', remote]] as const) {
    for (const connection of connections) {
      if (connection.deletedAt || connectionIdentityVersion(connection) !== 1) continue;
      const key = JSON.stringify([connection.source, connection.target]);
      const bucket = buckets.get(key) ?? { source: connection.source, target: connection.target, candidates: [] };
      bucket.candidates.push(connectionCandidate(connection, side));
      buckets.set(key, bucket);
    }
  }
  for (const [key, bucket] of buckets) {
    if (new Set(bucket.candidates.map(candidate => candidate.id)).size < 2) continue;
    addConnectionConflictGroup(groups, {
      key: `endpoint:${key}`,
      label: `${bucket.source} → ${bucket.target}`,
      reason: '旧版端点身份冲突',
      candidates: bucket.candidates,
    });
  }
  return groups;
}

function buildConnectionConflictGroups(
  local: Project['connections'],
  remote: Project['connections'],
): ConnectionConflictGroup[] {
  const groups = new Map<string, ConnectionConflictGroup>();
  for (const group of [
    ...collectIdConflictGroups(local, remote).values(),
    ...collectEndpointConflictGroups(local, remote).values(),
  ]) addConnectionConflictGroup(groups, group);
  return [...groups.values()].sort((left, right) => left.label.localeCompare(right.label));
}

function buildConnectionChoices(
  groups: readonly ConnectionConflictGroup[],
  selections: ReadonlyMap<string, ConnectionResolutionChoice> | undefined,
): Record<string, ConnectionResolutionChoice> {
  const choices: Record<string, ConnectionResolutionChoice> = {};
  for (const group of groups) {
    const side = selections?.get(group.key);
    if (!side) continue;
    const candidates = group.candidates.filter(candidate => candidate.side === side);
    if (candidates.length !== 1) continue;
    choices[candidates[0].id] = side;
  }
  return choices;
}

function pendingConnectionGroups(
  groups: readonly ConnectionConflictGroup[],
  selections: ReadonlyMap<string, ConnectionResolutionChoice> | undefined,
): number {
  return groups.filter(group => {
    const side = selections?.get(group.key);
    return !side || group.candidates.filter(candidate => candidate.side === side).length !== 1;
  }).length;
}

interface ConflictItem {
  projectId: string; projectName: string; reason: string; reasonLabel: string;
  /** 稳定冲突身份；用于清空子组件的旧逐项选择。 */
  conflictKey: string;
  conflictedAt: string; localTaskCount: number; remoteTaskCount: number;
  /** 本地任务原始数组（供 ConflictTaskDiff 组件使用） */
  localTasks: Task[];
  /** 云端任务原始数组 */
  remoteTasks: Task[];
  /** 操作级冲突证据摘要，用于展示 task/connection 级不可自动合并的写入 */
  operationConflictSummaries: OperationConflictSummary[];
  operationConflictEntityCount: number;
  /** 云端 tombstone 已明确拒绝这些任务 ID；本地副本只能导出，不能按原 ID 覆盖。 */
  remoteTombstoneTaskIds: string[];
  remoteTombstoneTaskTitles: string[];
  /** 持久化的字段级 local/remote 证据；旧记录没有时为空。 */
  fieldConflicts: ConflictFieldEvidence[];
  /** 连接身份冲突及可显式选择的本地/云端候选。 */
  connectionConflictGroups?: ConnectionConflictGroup[];
  /** 用户按连接冲突组选择保留侧。 */
  connectionResolutions?: Map<string, ConnectionResolutionChoice>;
  isResolving: boolean;
  hasStoredDecision?: boolean;
  /** 自动解决报告 */
  autoReport?: AutoResolutionReport;
  /** 当前云端快照是否为本轮冲突中新鲜抓取的版本 */
  remoteSnapshotFresh: boolean;
  /** 当前快照的统一内容差异投影；云端快照不新鲜时不生成。 */
  contentAnalysis?: ConflictContentAnalysis;
  /** 双方项目信息、任务与连接是否仅在同步元数据上不同。 */
  alignedProjectContent: boolean;
  /** 冲突仍携带未完成的待删除任务意图，不能按“内容一致”归档。 */
  hasPendingTaskDeletes: boolean;
  /** 当前 UI 条目对应的持久化冲突指纹，防止旧建议应用到新冲突 */
  sourceFingerprint?: ConflictFingerprint;
  refreshFingerprint?: string;
  /** 仅用于计划选择与刷新连续性的决策依据指纹；durable CAS 仍使用 sourceFingerprint。 */
  resolutionFingerprint?: ConflictResolutionFingerprint;
  /** 用户逐任务选择结果 */
  taskResolutions?: TaskResolutionMap;
  /** 是否启用了逐任务选择模式 */
  selectiveMode?: boolean;
  /** 当前正在执行的冲突处理动作 */
  activeResolution?: ConflictAction | null;
  /** 严格连接合并被阻止时的结构化失败；volatile，绝不来自持久化记录 */
  mergeFailure?: ConflictResolutionFailureView | null;
  /**
   * 2026-05-15 新增：本地已不再持有的项目（被删除/未同步过来）。
   * 用于显示"项目已删除"标签和"丢弃此冲突记录"按钮，避免状态机永久卡住。
   */
  isOrphan?: boolean;
}

/** 仪表盘模态框 - 展示数据冲突、同步状态，支持内联冲突解决 */
@Component({
  selector: 'app-dashboard-modal',
  standalone: true,
  imports: [CommonModule, ConflictTaskDiffComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './dashboard-modal.component.html',
  styleUrl: './dashboard-modal.component.css',
})
export class DashboardModalComponent implements OnInit {
  private actionQueue = inject(ActionQueueService);
  private syncService = inject(SyncStateService);
  private retryQueue = inject(RetryQueueService);
  private readonly queueStatusProjection = inject(SyncQueueStatusProjectionService);
  private authService = inject(AuthService);
  private conflictStorage = inject(ConflictStorageService);
  private projectOps = inject(ProjectOperationService);
  private syncCoordinator = inject(SyncCoordinatorService);
  private autoResolver = inject(ConflictAutoResolverService);
  private toastService = inject(ToastService);
  private projectStore = inject(ProjectStore);
  private readonly projectState = inject(ProjectStateService);
  private readonly disasterBackup = inject(DisasterBackupService);
  private readonly logger = inject(LoggerService).category('DashboardModal');
  private readonly userSession = inject(UserSessionService);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef, { optional: true });
  private readonly actionQueueOwnerStorageRevision = signal(0);
  private readonly historicalPositionRead = signal<{ owner: string; fence: string; choices: HistoricalPositionRecoveryChoice[] } | null>(null);
  private historicalPositionReadGeneration = 0;
  private viewDestroyed = false;
  readonly historicalPositionChoices = computed(() => {
    const read = this.historicalPositionRead();
    return read && read.owner === this.authService.currentUserId()
      && read.fence === this.authService.captureAuthIdentityFence() ? read.choices : [];
  });
  readonly isRecoveringHistoricalPosition = signal(false);
  readonly isExportingSafetyPackage = signal(false);

  constructor() {
    this.destroyRef?.onDestroy(() => { this.viewDestroyed = true; });
    const source = this.actionQueue as unknown as {
      subscribeToOwnerStorageLoadStateChanges?: (listener: () => void) => (() => void) | void;
    };
    const subscribe = source.subscribeToOwnerStorageLoadStateChanges;
    if (typeof subscribe !== 'function') return;
    try {
      const unsubscribe = subscribe.call(this.actionQueue, () => {
        this.actionQueueOwnerStorageRevision.update(revision => revision + 1);
      });
      if (typeof unsubscribe === 'function') this.destroyRef?.onDestroy(unsubscribe);
    } catch {
      // Legacy fixtures without owner-storage events keep their existing fallback behavior.
    }
  }

  @Output() close = new EventEmitter<void>();
  @Output() openConflictCenter = new EventEmitter<void>();

  /**
   * 2026-05-15 新增：父组件可通过此输入决定模态打开时落在哪个 Tab，
   * 用于侧边栏冲突计数入口直达 conflicts Tab。
   */
  readonly initialTab = input<TabKey | undefined>(undefined);
  readonly selectableTaskCount = computed(() => this.conflictItems().reduce(
    (total, item) => total + this.taskChoiceCount(item), 0,
  ));
  readonly conflictTaskDifferenceCount = computed(() => this.conflictItems().reduce(
    (total, item) => total + this.taskDifferenceCount(item), 0,
  ));
  readonly conflictContentAligned = computed(() => {
    const items = this.conflictItems();
    return items.length > 0 && items.every(item => item.remoteSnapshotFresh
      && item.alignedProjectContent
      && item.contentAnalysis?.aligned === true);
  });
  readonly conflictHeaderEvidenceUnconfirmed = computed(() =>
    !this.conflictsReadReady()
    || this.conflictReadError() !== null
    || !this.queueStorageReady()
    || this.legacyReviewLoading()
    || this.legacyReviewReadError() !== null
  );
  readonly conflictHeaderHasOutstandingReview = computed(() =>
    this.totalPendingCount() > 0
    || this.deadLetterCount() > 0
    || this.legacyReviewCount() > 0
    || this.conflictItems().some(item =>
      this.pendingProjectActionCount(item) > 0 || this.hasPendingProjectRetry(item)
    )
  );
  readonly conflictHeaderState = computed<
    'unconfirmed' | 'pending-review' | 'waiting-remote' | 'aligned' | 'connection-diff' | 'task-diff'
  >(() => {
    if (this.conflictHeaderEvidenceUnconfirmed()) return 'unconfirmed';
    const items = this.conflictItems();
    if (items.some(item => item.remoteTombstoneTaskIds.length > 0 && this.taskDifferenceCount(item) > 0)) {
      return 'task-diff';
    }
    if (items.some(item => !item.remoteSnapshotFresh)) return 'waiting-remote';
    if (this.conflictContentAligned()) {
      return this.conflictHeaderHasOutstandingReview() ? 'pending-review' : 'aligned';
    }
    if (items.some(item => this.taskDifferenceCount(item) > 0)) return 'task-diff';
    if (items.some(item => (item.contentAnalysis?.connectionDiffs.length ?? 0) > 0)) {
      return 'connection-diff';
    }
    return 'task-diff';
  });

  taskDifferenceCount(conflict: ConflictItem): number {
    return this.taskChoiceCount(conflict) + conflict.remoteTombstoneTaskIds.length;
  }

  taskChoiceCount(conflict: ConflictItem): number {
    return this.getSelectableTaskIds(conflict).length;
  }

  conflictTaskSectionTitle(conflict: ConflictItem): string {
    if (!conflict.remoteSnapshotFresh && conflict.remoteTombstoneTaskIds.length === 0) return '等待云端核对';
    if (this.canShowAlignedPendingSyncFooter(conflict)) return '等待同步';
    if (conflict.alignedProjectContent && conflict.contentAnalysis?.aligned === true) return '内容一致';
    return '选择保留的版本';
  }

  selectedTaskCount(conflict: ConflictItem): number {
    return this.getSelectableTaskIds(conflict)
      .filter(id => conflict.taskResolutions?.has(id)).length;
  }

  private getSelectableTaskIds(conflict: ConflictItem): string[] {
    const tombstoneIds = new Set(conflict.remoteTombstoneTaskIds);
    return getSelectableConflictTaskIds(conflict.localTasks, conflict.remoteTasks)
      .filter(id => !tombstoneIds.has(id));
  }

  conflictChoiceCount(conflict: ConflictItem): number {
    return this.taskChoiceCount(conflict) + (conflict.connectionConflictGroups?.length ?? 0);
  }

  selectedConflictChoiceCount(conflict: ConflictItem): number {
    const selectedConnections = (conflict.connectionConflictGroups?.length ?? 0)
      - this.getPendingConnectionSelections(conflict);
    return this.selectedTaskCount(conflict) + Math.max(0, selectedConnections);
  }

  private getPendingProjectActionRecords(conflict: ConflictItem): QueuedAction[] {
    const reader = (this.actionQueue as {
      getPendingActionsForProject?: (projectId: string) => unknown[];
    }).getPendingActionsForProject;
    if (typeof reader !== 'function') return [];
    try {
      const actions = reader.call(this.actionQueue, conflict.projectId);
      return Array.isArray(actions) ? actions as QueuedAction[] : [];
    } catch {
      return [];
    }
  }

  pendingProjectActionCount(conflict: ConflictItem): number {
    return this.getPendingProjectActionRecords(conflict).length;
  }

  pendingProjectActionItems(conflict: ConflictItem): ConflictBlockerItem[] {
    return this.getPendingProjectActionRecords(conflict).map((action, index) => {
      const record = action as Partial<QueuedAction>;
      const entityId = record.entityId || record.id || `action-${index + 1}`;
      const id = record.id || `${record.entityType || 'action'}:${entityId}:${index}`;
      return {
        id,
        ...buildPendingActionUserFeedback(record),
      };
    });
  }

  private getProjectRetryRecords(conflict: ConflictItem): RetryQueueItem[] {
    const ownerUserId = this.authService.currentUserId();
    if (!ownerUserId) return [];
    return this.retryQueueItems().filter(item => {
      const dataId = item.data && typeof item.data === 'object'
        ? (item.data as { id?: unknown }).id
        : undefined;
      return item.type === 'project'
        && dataId === conflict.projectId
        && item.sourceUserId === ownerUserId;
    });
  }

  private hasPendingProjectRetryReader(conflict: ConflictItem): boolean {
    const ownerUserId = this.authService.currentUserId();
    const reader = (this.retryQueue as {
      hasProjectRetryForOwner?: (projectId: string, ownerUserId: string) => boolean;
    }).hasProjectRetryForOwner;
    if (!ownerUserId || typeof reader !== 'function') return false;
    try {
      return reader.call(this.retryQueue, conflict.projectId, ownerUserId) === true;
    } catch {
      return false;
    }
  }

  hasPendingProjectRetry(conflict: ConflictItem): boolean {
    return this.getProjectRetryRecords(conflict).length > 0
      || this.hasPendingProjectRetryReader(conflict);
  }

  pendingProjectRetryItems(conflict: ConflictItem): ConflictBlockerItem[] {
    const sourceRecords = this.getProjectRetryRecords(conflict);
    if (sourceRecords.length === 0) {
      return this.hasPendingProjectRetryReader(conflict) ? [{
        id: `retry:${conflict.projectId}`,
        label: '项目更改',
        detail: '等待重试',
      }] : [];
    }
    return sourceRecords.map((item, index) => {
      const dataId = item.data && typeof item.data === 'object'
        ? (item.data as { id?: unknown }).id
        : undefined;
      const entityId = String(dataId ?? item.projectId ?? item.id);
      return {
        id: item.id || `retry:${entityId}:${index}`,
        ...buildRetryQueueUserFeedback(item),
      };
    });
  }


  readonly isLoggedIn = computed(() => !!this.authService.currentUserId());

  /** 当前活跃的 Tab */
  activeTab = signal<TabKey>('status');
  showDeadLetters = signal(false);
  isRetrying = signal(false);
  isResyncing = signal(false);

  conflictItems = signal<ConflictItem[]>([]);
  /** Expanded historical operation evidence; keyed by summary id. */
  expandedOperationEvidence = signal<ReadonlySet<string>>(new Set());
  /** Tombstone 删除会移除本地副本；仅在导出与确认时都匹配同一原始证据才有效。 */
  readonly exportedTombstoneConflicts = signal<ReadonlyMap<string, TombstoneExportReceipt>>(new Map());
  readonly pendingCount = this.actionQueue.queueSize;
  readonly deadLetters = this.actionQueue.deadLetterQueue;
  readonly deadLetterCounts = computed(() => projectActionQueueDeadLetterCounts(this.deadLetters()));
  readonly deadLetterCount = computed(() => this.deadLetterCounts().total);
  readonly actionableDeadLetterFailureCount = computed(
    () => this.deadLetterCounts().actionableFailures,
  );
  /** ActionQueue 待处理动作：只读展示，用于解释“待同步”数字的来源。 */
  readonly pendingActions = this.actionQueue.pendingActions;
  readonly queueFrozen = computed(() => this.actionQueue.queueFrozen?.() === true);
  readonly queueFreezeReason = computed(() => this.actionQueue.queueFreezeReason?.() ?? null);
  readonly checkingLocalStorage = signal(false);
  readonly localStorageCheckMessage = signal<string | null>(null);
  readonly isQueueRechecking = signal(false);
  readonly queueFreezeSummary = computed(() => {
    switch (this.queueFreezeReason()) {
      case 'quota_exceeded': return '本机空间不足，队列暂缓写入。';
      case 'corrupt_local_queue_snapshot': return '本地队列原件需要核对。';
      case 'backup_failed': return '本地备份写入未获确认。';
      default: return '本地队列保存未获确认。';
    }
  });
  /** Owner-scoped RetryQueue 投影；hydration 未确认前不诊断与 SyncState 的差异。 */
  readonly retryQueueItems = computed(() => this.queueStatusProjection.projection().items);
  readonly retryQueueProjectionReady = computed(() => this.queueStatusProjection.projection().ready);
  /** ActionQueue owner storage load readiness; legacy fixture doubles without the API stay ready. */
  readonly actionQueueStorageReady = computed(() => {
    this.actionQueueOwnerStorageRevision();
    this.authService.currentUserId();
    const reader = (this.actionQueue as unknown as {
      getCurrentOwnerStorageLoadState?: () => 'loading' | 'loaded' | 'unknown';
    }).getCurrentOwnerStorageLoadState;
    if (typeof reader !== 'function') return true;
    try {
      return reader.call(this.actionQueue) === 'loaded';
    } catch {
      return false;
    }
  });
  readonly queueStorageReady = computed(() => this.actionQueueStorageReady() && this.retryQueueProjectionReady());
  readonly totalPendingCount = computed(() => {
    const projection = this.queueStatusProjection.projection();
    const overlap = projection.ownerScoped && projection.ready && projection.items.length
      ? countTaskHandoffOverlap(this.authService.currentUserId(), this.pendingActions(), projection.items) : 0;
    return this.pendingCount() + projection.items.length - overlap;
  });
  /** SyncState 记录的待同步数，与两个队列实际长度分开显示。 */
  readonly syncStatePendingCount = computed(() => this.syncService.syncState().pendingCount ?? 0);
  readonly queueCountMismatch = computed(() =>
    this.queueStorageReady()
      && this.syncStatePendingCount() !== this.retryQueueItems().length,
  );
  /** 旧版/跨账号隔离证据：只核对与归档，不自动重放，也不代表云端同步成功。 */
  readonly legacyReviewEntries = signal<LegacyRetryReviewEntry[]>([]);
  readonly legacyReviewArchive = signal<LegacyRetryReviewArchiveRecord[]>([]);
  readonly legacyReviewExportState = signal<LegacyRetryReviewExportToken | null>(null);
  readonly legacyReviewLoading = signal(false);
  readonly legacyReviewReadError = signal<string | null>(null);
  readonly legacyReviewBusyOperationId = signal<string | null>(null);
  readonly legacyReviewResult = signal<LegacyReviewUiResult | null>(null);
  readonly legacyReviewRestorableOperationId = signal<string | null>(null);
  readonly legacyReviewRestorableOperationIds = signal<ReadonlySet<string>>(new Set());
  readonly showLegacyReviewArchive = signal(false);
  readonly legacyReviewCount = computed(() => {
    const projection = this.readLegacyReviewProjection();
    return projection?.count ?? this.legacyReviewEntries().length;
  });
  readonly reviewCount = computed(() => this.legacyReviewCount() + this.deadLetterCount() - this.actionableDeadLetterFailureCount());
  /** Unknown-owner evidence stays device-local: existence plus inspect-only export, never owner review. */
  readonly legacyDeviceReview = signal<LegacyRetryReviewDeviceState | null>(null);
  readonly legacyDeviceReviewVisible = computed(() => this.legacyDeviceReview()?.present === true);
  readonly isExportingLegacyDeviceReview = signal(false);
  readonly queueBadgeCount = computed(() =>
    this.retryQueueProjectionReady() ? this.totalPendingCount() : this.pendingCount());
  readonly queueBadgeLabel = computed(() => {
    const count = this.queueBadgeCount();
    if (!this.queueStorageReady()) return count > 0 ? count + '+' : '待确认';
    return count > 0 ? String(count) : '';
  });
  private readonly legacyReviewExportedDigests = signal<ReadonlySet<string>>(new Set());
  private legacyReviewLoadGeneration = 0;
  readonly hasPreservedRemoteFocusConflict = computed(
    () => this.deadLetterCounts().preservedRemoteFocusConflicts > 0,
  );
  readonly hasExplicitConflictRecovery = computed(() =>
    this.deadLetters().some(item => requiresConflictRecovery(item))
  );
  readonly conflictRecoveryBusyId = signal<string | null>(null);
  readonly busyFocusChoice = signal<{ item: DeadLetterItem; decision: 'keep-remote' | 'apply-local' | 'inspect' } | null>(null);
  readonly focusComparison = signal<{ selected: DeadLetterItem; evidence: FocusConflictComparison } | null>(null);
  readonly conflictRecoveryMessage = signal<{ kind: 'success' | 'warning' | 'error'; text: string } | null>(null);
  readonly taskConflictInspection = signal<TaskReplayIdentityConflictInspection | null>(null);

  private readLegacyReviewProjection(): LegacyRetryReviewProjection | null {
    const reader = (this.retryQueue as {
      legacyReviewProjection?: () => LegacyRetryReviewProjection;
    }).legacyReviewProjection;
    return typeof reader === 'function' ? reader.call(this.retryQueue) : null;
  }

  /**
   * 队列是否正在处理（原型方法）
   *
   * 【Bug Fix】从 class field 改为原型方法，与 gate-actions.component.ts 保持一致。
   * 原因：SW 缓存导致 chunk 不一致时，class field 可能未初始化，
   * 模板调用 isProcessing() 报 "n.isProcessing is not a function"。
   */
  isProcessing(): boolean {
    try {
      return this.actionQueue?.isProcessing?.() ?? false;
    } catch {
      return false;
    }
  }

  readonly conflictCount = this.conflictStorage.conflictCount;
  readonly hasUnresolvedConflicts = this.conflictStorage.hasUnresolvedConflicts;
  readonly isOnline = computed(() => this.syncService.syncState().isOnline);
  readonly isSyncing = computed(() => this.syncService.syncState().isSyncing);
  readonly syncError = computed(() => this.syncService.syncState().syncError);
  readonly backgroundSyncNotice = computed(() => this.syncService.syncState().backgroundSyncNotice);
  readonly cloudSyncPausedReason = computed(() => this.syncService.syncState().cloudSyncPausedReason);
  readonly isCloudSyncPaused = computed(() => this.cloudSyncPausedReason() !== null);
  readonly offlineMode = computed(() => this.syncService.syncState().offlineMode);
  readonly hasIssues = computed(() =>
    this.queueFrozen() || this.deadLetterCount() > 0 || this.totalPendingCount() > 0
      || this.legacyReviewCount() > 0 || !!this.legacyReviewReadError()
      || !this.queueStorageReady()
      || !!this.syncError() || this.isCloudSyncPaused() || this.offlineMode() || this.conflictCount() > 0
  );

  readonly detailedStatus = computed(() => {
    if (this.queueFrozen()) return '本地队列暂缓写入';
    if (this.actionableDeadLetterFailureCount() > 0) {
      return `${this.actionableDeadLetterFailureCount()} 个操作失败`;
    }
    if (this.reviewCount() > 0) return `${this.reviewCount()} 项待核对`;
    if (this.legacyReviewLoading() || this.legacyReviewReadError()) return '本地队列待确认';
    if (this.isSyncing()) return '正在同步数据...';
    if (this.totalPendingCount() > 0) return `${this.totalPendingCount()} 个操作待同步`;
    if (!this.isOnline()) return '离线模式 - 数据保存在本地';
    if (this.isCloudSyncPaused()) {
      return this.cloudSyncPausedReason() === 'refresh-failed'
        ? '本地数据可用 - 重新登录后继续云同步'
        : '本地数据可用 - 登录后继续云同步';
    }
    if (this.offlineMode()) return '连接中断 - 恢复后自动同步';
    if (this.syncError()) return '同步错误';
    if (!this.isLoggedIn()) return '数据保存在本地 - 登录后可同步到云端';
    if (!this.queueStorageReady()) return '本地队列待确认';
    if (this.conflictCount() > 0) return `${this.conflictCount()} 个冲突待处理`;
    return '数据已保存到云端';
  });

  readonly manualSyncResult = signal<ManualSyncResult | null>(null);
  /** Keep the completed pass receipt, but never freeze its current backlog/review claims. */
  readonly manualSyncPresentation = computed<ManualSyncResult | null>(() => {
    const result = this.manualSyncResult();
    if (!result?.completedSync) return result;
    if (result.completedSync.ownerUserId !== this.authService.currentUserId()) return null;
    const remaining = this.totalPendingCount();
    const queueReady = this.queueStorageReady();
    const conflicts = this.conflictItems().length;
    const reviewReady = queueReady && this.conflictsReadReady() && this.conflictCount() === conflicts
      && typeof this.retryQueue.getLegacyReviewEntries === 'function'
      && !this.legacyReviewLoading() && !this.legacyReviewReadError();
    const reviewSummary = [
      conflicts > 0 ? `${conflicts} 项活动冲突` : '',
      this.actionableDeadLetterFailureCount() > 0 ? `${this.actionableDeadLetterFailureCount()} 项失败操作` : '',
      this.deadLetterCount() > this.actionableDeadLetterFailureCount()
        ? `${this.deadLetterCount() - this.actionableDeadLetterFailureCount()} 项保留证据` : '',
      this.legacyReviewCount() > 0 ? `${this.legacyReviewCount()} 项历史证据` : '',
    ].filter(Boolean).join('、');
    return {
      ...result,
      message: [
        !queueReady ? '本地队列待确认。' : remaining > 0 ? `仍有 ${remaining} 项待同步。` : '当前待同步队列为空。',
        queueReady && remaining > 0 && result.completedSync.explanations.length
          ? result.completedSync.explanations.join('；') + '。' : '',
        !reviewReady ? '活动冲突与历史记录待确认。'
          : reviewSummary ? `另有 ${reviewSummary}待核对。` : '',
      ].filter(Boolean).join(''),
      requiresConflictReview: reviewReady && reviewSummary.length > 0,
      reviewTab: reviewReady && reviewSummary.length > 0 ? (conflicts > 0 ? 'conflicts' : 'queue') : undefined,
    };
  });
  readonly manualSyncStage = signal<string | null>(null);

  async recheckLocalStorage(): Promise<void> {
    if (this.checkingLocalStorage() || this.isRetrying() || this.isProcessing()) return;
    const owner = this.authService.currentUserId();
    const fence = this.authService.captureAuthIdentityFence();
    const isCurrent = () => owner === this.authService.currentUserId()
      && fence === this.authService.captureAuthIdentityFence();
    if (!owner) return;
    this.checkingLocalStorage.set(true);
    this.localStorageCheckMessage.set(null);
    try {
      const recovered = await this.actionQueue.retryFrozenStorage();
      if (!isCurrent()) return;
      this.localStorageCheckMessage.set(recovered && !this.queueFrozen()
        ? '本地队列已确认可写；云端同步仍需另行确认。'
        : '保存仍未确认，原始操作已保留。');
    } catch {
      if (isCurrent()) this.localStorageCheckMessage.set('保存仍未确认，原始操作已保留。');
    } finally {
      this.checkingLocalStorage.set(false);
    }
  }

  exportQueueEvidence(): void {
    this.actionQueue.downloadEscapeExport();
  }

  private isRetryQueueProcessing(): boolean {
    const reader = (this.retryQueue as unknown as { isProcessing?: () => boolean }).isProcessing;
    if (typeof reader !== 'function') return false;
    try {
      return reader.call(this.retryQueue) === true;
    } catch {
      return false;
    }
  }

  private isQueueProcessorBusy(): boolean {
    return this.isRetrying()
      || this.isRecoveringHistoricalPosition()
      || this.isProcessing()
      || this.isRetryQueueProcessing()
      || this.isSyncing()
      || this.checkingLocalStorage();
  }

  private setQueueRecheckPaused(
    title = '本地队列暂不重新读取',
    message = '当前同步仍在处理；请等待同步结束后再次核对队列状态。',
  ): void {
    this.manualSyncResult.set({ title, message });
  }

  private hasLiveRetryViewForReload(ownerUserId: string): boolean {
    const source = this.retryQueue as unknown as {
      getOwnerRawEvidenceSnapshot?: (owner: string) => {
        status?: string;
        items?: readonly unknown[];
        foreignItemCount?: number;
        unknownOwnerItemCount?: number;
      };
      getItems?: () => readonly unknown[];
    };
    try {
      if (typeof source.getOwnerRawEvidenceSnapshot === 'function') {
        const snapshot = source.getOwnerRawEvidenceSnapshot(ownerUserId);
        if (!snapshot) return true;
        if (snapshot.status === 'ready') return false;
        return (snapshot.items?.length ?? 0) > 0
          || (snapshot.unknownOwnerItemCount ?? 0) > 0;
      }
      if (typeof source.getItems === 'function') {
        const items = source.getItems();
        return !Array.isArray(items) || items.length > 0;
      }
    } catch {
      return true;
    }
    return true;
  }

  async recheckQueueReadiness(): Promise<void> {
    if (this.isQueueRechecking()) return;
    const owner = this.authService.currentUserId();
    if (!owner) {
      this.setQueueRecheckPaused(
        '需要登录后读取本地队列',
        '无法确认当前账号与队列归属；请重新登录后按原账号核对。',
      );
      return;
    }
    const authFence = this.authService.captureAuthIdentityFence();
    const isCurrent = (): boolean => owner === this.authService.currentUserId()
      && authFence === this.authService.captureAuthIdentityFence();
    if (!isCurrent()) return;
    if (this.isQueueProcessorBusy()) {
      this.setQueueRecheckPaused();
      return;
    }

    const actionQueueSource = this.actionQueue as unknown as {
      reloadFromStorageForCurrentOwner?: () => Promise<void>;
    };
    const retryQueueSource = this.retryQueue as unknown as {
      reloadFromStorageForCurrentOwner?: (options: { recoverPendingRemovals: boolean }) => Promise<void>;
    };
    const needsActionReload = !this.actionQueueStorageReady();
    const needsRetryReload = !this.retryQueueProjectionReady();
    if ((needsActionReload && typeof actionQueueSource.reloadFromStorageForCurrentOwner !== 'function')
      || (needsRetryReload && typeof retryQueueSource.reloadFromStorageForCurrentOwner !== 'function')) {
      this.setQueueRecheckPaused(
        '本地队列暂无法重新读取',
        '当前运行环境没有提供安全的重读入口；请稍后重试。',
      );
      return;
    }
    if (needsRetryReload && this.hasLiveRetryViewForReload(owner)) {
      this.setQueueRecheckPaused(
        '本地队列暂不重新读取',
        '检测到当前内存中仍有待结算的队列记录；未清除这些记录，请等待保存或同步结束后重试。',
      );
      return;
    }

    this.isQueueRechecking.set(true);
    this.manualSyncStage.set('正在重新读取本地队列…');
    this.manualSyncResult.set(null);
    try {
      if (needsRetryReload && !this.retryQueueProjectionReady()) {
        await retryQueueSource.reloadFromStorageForCurrentOwner!.call(this.retryQueue, { recoverPendingRemovals: true });
        if (!isCurrent()) return;
        if (this.isQueueProcessorBusy()) {
          this.setQueueRecheckPaused();
          return;
        }
      }
      if (needsActionReload && !this.actionQueueStorageReady()) {
        await actionQueueSource.reloadFromStorageForCurrentOwner!.call(this.actionQueue);
        if (!isCurrent()) return;
      }
      this.actionQueueOwnerStorageRevision.update(revision => revision + 1);
      if (!isCurrent()) return;
      if (this.queueStorageReady()) {
        const remaining = this.totalPendingCount();
        this.manualSyncResult.set({
          title: '本地队列已确认',
          message: remaining > 0
            ? '仍有 ' + remaining + ' 项待同步；队列已重新读取，后台仍会按原同步策略处理。'
            : '本地队列读取完成，当前队列为空；后台仍会按原同步策略处理。',
        });
      } else {
        this.setQueueRecheckPaused(
          '本地队列仍未确认',
          '本地队列读取尚未完成；请保留站点数据，并在保存或同步结束后再次核对。',
        );
      }
    } catch {
      if (isCurrent()) {
        this.setQueueRecheckPaused(
          '本地队列仍未确认',
          '重新读取未完成；请保留站点数据，稍后再次核对。',
        );
      }
    } finally {
      this.manualSyncStage.set(null);
      this.isQueueRechecking.set(false);
    }
  }

  async retryAll(): Promise<void> {
    if (this.conflictRecoveryBusyId() !== null || this.isRetrying() || this.isProcessing() || this.checkingLocalStorage() || this.legacyReviewBusyOperationId()) return;
    if (!this.queueStorageReady()) {
      this.manualSyncResult.set({
        title: '本地队列待确认',
        message: '请先重新读取本地队列；现有记录仍保留，本次未执行队列处理或同步。',
      });
      return;
    }
    const owner = this.authService.currentUserId();
    const authFence = this.authService.captureAuthIdentityFence();
    const isCurrent = (): boolean => owner === this.authService.currentUserId()
      && authFence === this.authService.captureAuthIdentityFence();
    this.isRetrying.set(true);
    this.manualSyncResult.set(null);
    try {
      if (!this.isOnline()) {
        this.manualSyncResult.set({ title: '当前离线', message: '可继续编辑，联网后会自动重试。' });
        return;
      }
      if (!owner || this.isCloudSyncPaused()) {
        this.manualSyncResult.set({ title: '云同步已暂停', message: '重新登录后继续同步，本地操作仍保留。' });
        return;
      }
      if (!await this.confirmCloudReachabilityForManualRetry()) {
        this.manualSyncResult.set({ title: '网络尚未恢复', message: '原操作和冲突证据仍保留，连接恢复后可再次同步。' });
        return;
      }
      // Retry the exact durable snapshot first; never thaw by clearing the queue.
      if (this.actionQueue.queueFrozen?.()) {
        this.manualSyncStage.set('正在恢复本地队列…');
        const recovered = await this.actionQueue.retryFrozenStorage();
        if (!isCurrent()) return;
        if (!recovered) {
          this.manualSyncResult.set({ title: '本地队列暂时无法保存', message: '请检查设备可用空间后重试；现有操作仍保留。' });
          return;
        }
      }
      // Held project decisions need their recovery controller, not a regular flush.
      if (typeof this.actionQueue.requestProjectConflictHandoffRecoveryAndWait === 'function') {
        this.manualSyncStage.set('正在恢复冲突处理…');
        await this.actionQueue.requestProjectConflictHandoffRecoveryAndWait();
        if (!isCurrent()) return;
      }
      // Quarantined records sit outside both ordinary queues. Reconcile exported
      // records first so manual sync cannot finish while actionable evidence is idle.
      this.manualSyncStage.set('正在核对历史记录…');
      await this.loadQueueDiagnostics();
      if (!isCurrent()) return;
      const legacyReviewResult = await this.reconcileExportedLegacyReviewEvidence(isCurrent);
      if (!isCurrent()) return;
      this.manualSyncStage.set('正在重试未确认更改…');
      const retryResult = await this.retryQueue.processQueue(undefined, true);
      if (!isCurrent()) return;
      if (!this.queueStorageReady()) {
        this.manualSyncResult.set({
          title: '本地队列待确认',
          message: '本轮未对队列作结论；请重新读取本地队列并保留站点数据。',
        });
        return;
      }
      this.manualSyncStage.set('正在提交本地更改…');
      const actionResult = await this.actionQueue.processQueue({ trigger: 'manual' });
      if (!isCurrent()) return;
      this.manualSyncStage.set('正在核对同步结果…');
      await this.loadQueueDiagnostics({ preserveExportedDigests: true });
      if (!isCurrent()) return;
      if (!this.queueStorageReady()) {
        this.manualSyncResult.set({
          title: '本地队列待确认',
          message: '本轮未对队列作结论；请重新读取本地队列并保留站点数据。',
        });
        return;
      }
      const observedRemaining = this.pendingCount() + this.retryQueueItems().length;
      const remaining = Math.max(
        observedRemaining,
        retryResult?.remaining ?? 0,
        actionResult?.remaining ?? 0,
      );
      // ActionQueue exposes remote successes whose local settlement was not left
      // blocked. Never infer this from processed: processed can represent a
      // local no-op, and settle-failed may belong to a no-write action.
      const actionConfirmed = actionResult?.settledRemoteSuccessCount ?? 0;
      // RetryQueue.processed counts attempted items; only remoteSuccessCount
      // represents remote writes whose durable local removal was confirmed.
      const confirmed = actionConfirmed + (retryResult?.remoteSuccessCount ?? 0);
      const reasons = new Set<string>();
      if (actionResult?.earlyReturnReason) reasons.add(actionResult.earlyReturnReason);
      for (const reason of Object.keys(actionResult?.blocked?.byReason ?? {})) reasons.add(reason);
      if (retryResult?.earlyReturnReason) reasons.add(retryResult.earlyReturnReason);
      for (const reason of Object.keys(retryResult?.blocked?.byReason ?? {})) reasons.add(reason);
      const labels: Record<string, string> = {
        'already-processing': '另一轮同步正在处理', offline: '网络已断开',
        'queue-frozen': '本地队列保存失败', 'write-guard-blocked': '写入保护尚未解除',
        'defer-queue-processing': '正在恢复本地队列', 'recovery-barrier': '正在完成冲突恢复',
        'lease-retry-later': '另一窗口正在同步，请稍后重试',
        'lease-unavailable': '同步暂不可用，请稍后重试', held: '请先处理待核对的冲突',
        paused: '仍有更改等待同步', backoff: '正在等待重试',
        'missing-processor': '同步模块尚未就绪', 'processor-unavailable': '同步模块尚未就绪',
        'missing-handler': '同步模块尚未就绪', 'persistence-failed': '本地保存未确认',
        missing: '操作记录需要核对', stale: '账号或队列已切换',
        'lease-lost': '另一窗口正在同步',
        'local-handoff-waiting': '请先处理待核对的冲突', 'transition-failed': '本地状态保存未确认',
        'settle-failed': '同步结果尚未保存，请稍后重试', 'dependent-create': '仍有更改等待同步',
        'no-user': '请重新登录', 'no-processor': '同步模块尚未就绪',
        'reconciliation-pending': '正在核对上次请求结果', 'blocked-by-auth': '请重新登录',
        'blocked-by-protocol': '请更新应用后重试',
        'offline-or-circuit-open': '网络不可用或同步保护中',
        'session-expired': '登录状态已过期', empty: '当前没有待同步操作',
        'lifecycle-closed': '同步服务正在关闭', 'manual-window-closed': '同步未启动',
        'suspended-window': '浏览器正在恢复网络连接', 'processing-error': '同步处理发生异常',
        'pass-budget': '本轮已分批处理，剩余操作在后台继续',
      };
      const explanations = [...new Set([...reasons].map(reason => labels[reason] ?? '仍有操作等待核对'))];
      const unresolved = this.conflictCount() + this.deadLetterCount() + this.legacyReviewCount();
      const legacyReviewMessage = legacyReviewResult.checked > 0
        ? `历史记录已核对 ${legacyReviewResult.checked} 条：云端匹配 ${legacyReviewResult.settled} 条，待同步 ${legacyReviewResult.queued} 条，仍需核对 ${legacyReviewResult.unresolved} 条。`
        : legacyReviewResult.skipped > 0
          ? `${legacyReviewResult.skipped} 条历史记录暂不能自动核对，原始证据仍保留。`
          : '';
      this.manualSyncResult.set({
        title: confirmed > 0 ? `本次已同步 ${confirmed} 项` : remaining > 0 ? '同步暂未推进' : '本轮处理结束',
        message: [remaining > 0 ? `仍有 ${remaining} 项待同步。` : '当前待同步队列为空。',
          explanations.length ? `${explanations.join('；')}。` : remaining > 0 ? '请展开队列明细查看最近状态。' : '',
          legacyReviewMessage,
          unresolved > 0 ? `另有 ${unresolved} 项冲突、失败或历史记录待核对。` : '',
        ].filter(Boolean).join(''),
        requiresConflictReview: this.conflictCount() > 0,
        completedSync: { ownerUserId: this.authService.currentUserId(), explanations },
      });
    } catch {
      if (isCurrent()) this.manualSyncResult.set({ title: '本次同步未完成', message: '操作仍保留，请查看队列明细后重试。' });
    } finally {
      this.manualSyncStage.set(null);
      this.isRetrying.set(false);
    }
  }

  private async reconcileExportedLegacyReviewEvidence(isCurrent: () => boolean): Promise<{
    checked: number;
    settled: number;
    queued: number;
    unresolved: number;
    skipped: number;
  }> {
    const summary = { checked: 0, settled: 0, queued: 0, unresolved: 0, skipped: 0 };
    for (const entry of [...this.legacyReviewEntries()]) {
      if (!isCurrent()) break;
      const task = this.canRecoverLegacyEntry(entry);
      const blackbox = this.canRecoverLegacyBlackBoxEntry(entry);
      if (!task && !blackbox) {
        summary.skipped += 1;
        continue;
      }

      const operationId = entry.item.operationId;
      this.legacyReviewBusyOperationId.set(operationId);
      summary.checked += 1;
      try {
        const result = task
          ? await this.retryQueue.recoverLegacyTaskUpsertReview!({ operationId, evidenceDigest: entry.evidenceDigest })
          : await this.retryQueue.recoverLegacyBlackBoxReview!({ operationId, evidenceDigest: entry.evidenceDigest });
        if (!isCurrent()) {
          summary.unresolved += 1;
          break;
        }
        if ((result.status === 'cloud-missing' || result.status === 'remote-divergent') && blackbox) {
          // The automatic check already established the observed remote state.
          // Surface the explicit new-operation choice immediately instead of
          // forcing a second manual re-check for the same operation.
          this.legacyReviewRestorableOperationId.set(operationId);
          this.legacyReviewRestorableOperationIds.update(current => new Set([...current, operationId]));
          summary.unresolved += 1;
        } else if (result.status === 'settled' && result.reviewMarked) {
          summary.settled += 1;
        } else if ((result.status === 'replay-queued' || result.status === 'restore-queued' || result.status === 'already-queued')
          && result.queued) {
          summary.queued += 1;
        } else {
          summary.unresolved += 1;
        }
      } catch (error) {
        this.logger.warn('手动同步中的历史记录核对失败；原始证据保留', error);
        summary.unresolved += 1;
      } finally {
        this.legacyReviewBusyOperationId.set(null);
      }
    }
    return summary;
  }

  private async confirmCloudReachabilityForManualRetry(): Promise<boolean> {
    return await this.syncCoordinator.probeCloudReachability?.() ?? true;
  }

  /** 与侧栏保留快照判定一致；这里也守卫方法，不能只依赖 disabled 按钮。 */
  isPreservedRemoteFocusConflict(item: DeadLetterItem): boolean {
    return isPreservedRemoteFocusConflictPure(item);
  }

  isFocusReplayIdentityConflict(item: DeadLetterItem): boolean {
    return isFocusReplayIdentityConflictDeadLetter(item);
  }

  isSupersededFocusAttempt(item: DeadLetterItem): boolean {
    return isSupersededFocusRecoveryAttempt(item);
  }

  isTaskReplayIdentityConflict(item: DeadLetterItem): boolean {
    return isTaskReplayIdentityConflictDeadLetter(item);
  }

  requiresExplicitConflictRecovery(item: DeadLetterItem): boolean {
    return requiresConflictRecovery(item);
  }

  private retryableItem(itemId: string, observed?: DeadLetterItem): DeadLetterItem | undefined {
    const matches = this.deadLetters().filter(item => item.action.id === itemId && (!observed || item === observed));
    if (matches.length !== 1 || requiresConflictRecovery(matches[0]!)) return undefined;
    return matches[0];
  }

  async retryDeadLetter(itemId: string, observed?: DeadLetterItem): Promise<void> {
    const item = this.retryableItem(itemId, observed);
    if (!item) return;
    try {
      if (!await this.actionQueue.retryDeadLetter(itemId, observed ?? item)) {
        this.toastService.warning('未能重试', '失败记录已保留');
      }
    } catch {
      this.toastService.warning('未能重试', '失败记录已保留');
    }
  }

  dismissDeadLetter(itemId: string, observed?: DeadLetterItem): void {
    const item = this.retryableItem(itemId, observed);
    if (!item) return;
    this.actionQueue.dismissDeadLetter(itemId, observed ?? item);
  }

  private recoveryFence(): () => boolean {
    const owner = this.authService.currentUserId();
    const fence = this.authService.captureAuthIdentityFence();
    return () => !this.viewDestroyed && this.authService.currentUserId() === owner
      && this.authService.captureAuthIdentityFence() === fence;
  }

  focusComparisonFor(item: DeadLetterItem): FocusConflictComparison | null {
    const read = this.focusComparison();
    if (read?.selected !== item || !this.deadLetters().includes(item)
      || read.evidence.ownerUserId !== this.authService.currentUserId()
      || read.evidence.authFence !== this.authService.captureAuthIdentityFence()) return null;
    return read.evidence;
  }

  focusSummary(item: DeadLetterItem, remote?: FocusConflictComparison): string {
    const record = remote ? remote.remote : (item.action.payload as FocusSessionPayload | undefined)?.record;
    const snapshot = record?.snapshot;
    if (!snapshot || !Array.isArray(snapshot.entries) || typeof snapshot.focusMode !== 'boolean') return '快照待确认';
    const time = Date.parse(snapshot.savedAt);
    const label = Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }) : '时间未知';
    const main = snapshot.entries.find(entry => entry?.taskId === snapshot.session?.mainTaskId || entry?.isMain);
    const title = typeof main?.title === 'string' ? main.title.trim().slice(0, 60) : '';
    return [label, snapshot.focusMode ? '专注中' : '已结束', snapshot.entries.length + ' 个任务', title].filter(Boolean).join(' · ');
  }

  async inspectFocusConflict(item: DeadLetterItem): Promise<void> {
    if (this.conflictRecoveryBusyId() !== null || this.isRetrying() || !this.deadLetters().includes(item)) return;
    const isCurrent = this.recoveryFence();
    this.conflictRecoveryBusyId.set(item.action.id);
    this.busyFocusChoice.set({ item, decision: 'inspect' });
    this.focusComparison.set(null);
    this.conflictRecoveryMessage.set(null);
    this.manualSyncResult.set(null);
    try {
      const result = await this.injector.get(FocusConflictRecoveryService).inspectRemoteFocusConflict(item);
      if (!isCurrent() || !this.deadLetters().includes(item)) return;
      if (result.status === 'ready') this.focusComparison.set({ selected: item, evidence: result });
      else this.conflictRecoveryMessage.set({ kind: 'error', text: this.describeConflictRecoveryFailure(result.status) });
    } catch {
      if (isCurrent()) this.conflictRecoveryMessage.set({ kind: 'error', text: '暂时无法核对，请稍后重试。' });
    } finally {
      this.busyFocusChoice.set(null);
      this.conflictRecoveryBusyId.set(null);
    }
  }

  async resolveFocusConflict(
    item: DeadLetterItem,
    decision: 'keep-remote' | 'apply-local',
  ): Promise<void> {
    if (this.conflictRecoveryBusyId() !== null || this.isRetrying()) return;
    const comparison = this.focusComparisonFor(item);
    if (!comparison) return this.inspectFocusConflict(item);
    const isCurrent = this.recoveryFence();
    this.conflictRecoveryBusyId.set(item.action.id);
    this.busyFocusChoice.set({ item, decision });
    this.conflictRecoveryMessage.set(null);
    this.manualSyncResult.set(null);
    try {
      const recovery = this.injector.get(FocusConflictRecoveryService);
      const result = await recovery.recoverRemoteFocusConflict(item.action.id, item, decision, comparison);
      this.focusComparison.set(null);
      if (!isCurrent()) return;
      if (result.status !== 'resolved') {
        this.conflictRecoveryMessage.set({ kind: 'error', text: this.describeConflictRecoveryFailure(result.status) });
        return;
      }
      if (result.projection === 'local-queued') {
        this.conflictRecoveryMessage.set({ kind: 'success', text: '本地专注更改已排队等待同步。' });
      } else if (result.projection === 'remote-applied') {
        this.conflictRecoveryMessage.set({ kind: 'success', text: '已采用云端专注版本，本地副本已保留。' });
      } else {
        this.conflictRecoveryMessage.set({ kind: 'warning', text: '已保留云端版本，本机尚未刷新。' });
      }
      this.taskConflictInspection.set(null);
      // Diagnostics are not part of the write receipt. Never turn a committed decision
      // into an apparent failure or keep the next row disabled while reloading history.
      void this.loadQueueDiagnostics({ preserveExportedDigests: true }).catch(() =>
        this.logger.warn('Focus 决定已保存，队列状态暂未刷新'));
    } catch (error) {
      this.logger.warn('Focus 冲突恢复失败', String(error));
      if (isCurrent()) this.conflictRecoveryMessage.set({ kind: 'error', text: '暂时无法核对，请稍后重试。' });
    } finally {
      this.busyFocusChoice.set(null);
      this.conflictRecoveryBusyId.set(null);
    }
  }

  async inspectTaskReplayConflict(item: DeadLetterItem): Promise<void> {
    if (this.conflictRecoveryBusyId() !== null || this.isRetrying()) return;
    const isCurrent = this.recoveryFence();
    this.conflictRecoveryBusyId.set(item.action.id);
    this.conflictRecoveryMessage.set(null);
    try {
      const recovery = this.injector.get(TaskReplayIdentityConflictRecoveryService);
      const result = await recovery.inspectTaskReplayIdentityConflict(item.action.id, item);
      if (!isCurrent()) return;
      if (result.status === 'ready') {
        this.taskConflictInspection.set(result);
        this.conflictRecoveryMessage.set({
          kind: 'warning',
          text: '已读取原操作、候选载荷和云端任务；确认后再选择保留哪一侧。',
        });
      } else {
        this.taskConflictInspection.set(null);
        this.conflictRecoveryMessage.set({
          kind: 'error',
          text: this.describeConflictRecoveryFailure(result.status),
        });
      }
    } catch (error) {
      this.logger.warn('Task 回放身份冲突核对失败', String(error));
      if (!isCurrent()) return;
      this.taskConflictInspection.set(null);
      this.conflictRecoveryMessage.set({ kind: 'error', text: '核对未完成，原始操作与候选证据仍保留。' });
    } finally {
      this.conflictRecoveryBusyId.set(null);
    }
  }

  async resolveTaskReplayConflict(
    item: DeadLetterItem,
    decision: 'keep-retry-candidate-preserve-action' | 'use-action-payload-preserve-conflict',
  ): Promise<void> {
    if (this.conflictRecoveryBusyId() !== null || this.isRetrying()) return;
    const isCurrent = this.recoveryFence();
    if (!this.taskInspectionFor(item)) {
      await this.inspectTaskReplayConflict(item);
      return;
    }
    this.conflictRecoveryBusyId.set(item.action.id);
    this.conflictRecoveryMessage.set(null);
    try {
      const recovery = this.injector.get(TaskReplayIdentityConflictRecoveryService);
      const result = await recovery.recoverTaskReplayIdentityConflict(item.action.id, item, decision);
      if (!isCurrent()) return;
      if (result.status === 'resolved') {
        this.conflictRecoveryMessage.set({
          kind: 'success',
          text: result.keptRetryCandidate
            ? '已保留待重试的更改，双方原始记录仍可导出。'
            : result.requeued
              ? '原操作已重新排队，等待同步。其他版本已留存。'
              : '冲突证据已留存，恢复状态已更新。',
        });
        this.taskConflictInspection.set(null);
        await this.loadQueueDiagnostics({ preserveExportedDigests: true });
      } else {
        this.conflictRecoveryMessage.set({
          kind: 'error',
          text: this.describeConflictRecoveryFailure(result.status),
        });
      }
    } catch (error) {
      this.logger.warn('Task 回放身份冲突恢复失败', String(error));
      if (!isCurrent()) return;
      this.conflictRecoveryMessage.set({ kind: 'error', text: '恢复未完成，原始操作和候选证据仍保留。' });
    } finally {
      this.conflictRecoveryBusyId.set(null);
    }
  }

  taskInspectionFor(item: DeadLetterItem): TaskReplayIdentityConflictInspection | null {
    const inspection = this.taskConflictInspection();
    return inspection?.status === 'ready' && inspection.item.action.id === item.action.id
      && inspection.item.action.operationId === item.action.operationId && inspection.item.failedAt === item.failedAt
      && inspection.item.action.entityId === item.action.entityId
      ? inspection
      : null;
  }

  taskActionTitle(item: DeadLetterItem): string {
    return this.taskPayloadFor(item)?.task.title ?? '任务操作';
  }

  taskActionContentPreview(item: DeadLetterItem): string {
    const content = this.taskPayloadFor(item)?.task.content ?? '';
    return content.length > 120 ? `${content.slice(0, 120)}…` : content;
  }

  taskCandidatePreview(inspection: TaskReplayIdentityConflictInspection): string {
    if (inspection.status !== 'ready') return '';
    return inspection.retryCandidates.map(candidate => {
      const data = candidate.data as { title?: unknown; content?: unknown };
      const title = typeof data.title === 'string' ? data.title : candidate.id;
      const content = typeof data.content === 'string' ? data.content : '';
      const preview = content.length > 48 ? `${content.slice(0, 48)}…` : content;
      return `${title}${preview ? `：${preview}` : ''}`;
    }).join('；');
  }

  taskRemotePreview(inspection: TaskReplayIdentityConflictInspection): string {
    if (inspection.status !== 'ready') return '';
    const row = inspection.remoteEvidence.row;
    if (!row) return '云端当前没有该任务行';
    const title = typeof row['title'] === 'string' ? row['title'] : '无标题';
    const content = typeof row['content'] === 'string' ? row['content'] : '';
    const preview = content.length > 60 ? `${content.slice(0, 60)}…` : content;
    return `${title}${preview ? `：${preview}` : ''}`;
  }

  private taskPayloadFor(item: DeadLetterItem): TaskPayload | null {
    if (item.action.entityType !== 'task') return null;
    const payload = item.action.payload as Partial<TaskPayload>;
    return payload?.task ? payload as TaskPayload : null;
  }

  private describeConflictRecoveryFailure(status: string): string {
    const labels: Record<string, string> = {
      'comparison-stale': '版本已变化，请重新对比后再选择。',
      'owner-stale': '账号或队列已切换，恢复未应用，原证据仍保留。',
      'source-missing': '原失败操作已变化或不在当前队列中，未修改任何记录。',
      'ambiguous': '同一操作身份存在多个不同副本，已停止自动处理。',
      'storage-unavailable': '本地队列存储暂不可读，原证据仍保留。',
      'remote-unavailable': '无法读取同账号云端证据，未修改本地操作。',
      'remote-missing': '云端未找到对应记录，未自动采用本地或删除原操作。',
      'pending-operation-exists': '请先同步同一条记录的其他更改，再核对版本。',
      'queued-action-unverified': '新更改尚未确认保存，原冲突仍保留。',
      'queue-storage-failed': '新更改未能保存，原冲突仍保留。',
      'retry-queue-unavailable': '待重试的更改暂时无法读取，原记录仍保留。',
      'ambiguous-retry-candidates': '现有重试候选不止一个，需先逐项核对，未自动覆盖。',
      'retry-candidate-missing': '待重试的更改已变化，请重新核对。原记录仍保留。',
      'supersession-unsupported': '当前更改无法安全替换，请重新核对。原记录仍保留。',
      'retry-queue-reservation-failed': '待重试的更改已变化或正在处理，请稍后重新核对。',
      'dead-letter-requeue-failed': '原操作未能重新排队，失败记录仍保留。请稍后重试。',
      'invalid-evidence': '证据结构或时间关系无法通过校验，未修改任何记录。',
      'identity-conflict': '同一操作已有不同恢复决定，未覆盖已有记录。',
      'replacement-missing': '新更改尚未确认保存，原冲突仍保留。',
      'storage-failed': '本地归档写入未确认，原操作与双方证据仍保留。',
    };
    return labels[status] ?? '恢复未完成，原始操作与双方证据仍保留。';
  }

  async exportSafetyPackage(): Promise<void> {
    if (this.isExportingSafetyPackage()) return;
    this.isExportingSafetyPackage.set(true);
    let ownerUserId: string | null = null;
    let authFence: string | null = null;
    try {
      const projects = this.projectState.getProjectsWithCurrentData();
      const legacyExportSnapshot = this.captureLegacyExportSnapshot();
      ownerUserId = this.authService.currentUserId();
      authFence = this.authService.captureAuthIdentityFence();
      const result = await adaptDataSafetyExport({
        strict: () => this.disasterBackup.buildLocalBlob(projects, {
          autoBackupEnabled: false,
          autoBackupIntervalMs: 0,
          requireRestorableMemoryCoverage: true,
        }).then(value => ({ value, deferredCloudUserState: value.deferredCloudUserState })),
        readEvidence: (_error, context) => this.disasterBackup.readRawExportEvidence(() => this.projectState.getProjectsWithCurrentData(), context),
        ownerUserId: () => this.authService.currentUserId(),
        authFence: () => this.authService.captureAuthIdentityFence(),
        initialOwnerUserId: ownerUserId,
        initialAuthFence: authFence,
        isRawEvidenceError: isBackupPreferenceEvidenceIncompleteError,
      });

      if (result.kind === 'raw-evidence') {
        this.downloadBlob(
          new Blob([serializeRawEvidence(result.evidence).text], { type: 'application/json' }),
          `nanoflow-export-evidence-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`,
        );
        this.toastService.warning('原始证据已导出；不可直接恢复', '仅供检查，不能直接恢复。');
        return;
      }

      // 先序列化实际写出的包，再交给浏览器下载；导出许可只登记包内真实包含的证据。
      const packageJson = await this.readBlobText(result.value.blob);
      this.downloadBlob(
        result.value.blob,
        `nanoflow-full-recovery-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`,
      );
      await this.registerLegacyReviewExport(legacyExportSnapshot, packageJson);
      if (result.deferredCloudUserState) {
        this.toastService.warning('完整恢复包已导出', '云端用户状态本次未完整读取，包内 coverage 会标明该限制。');
      } else {
        this.toastService.success('完整恢复包已导出', '待核对记录、冲突证据与本地恢复材料已包含。');
      }
    } catch (error) {
      const reason = isRetryQueueRawInspectError(error) ? retryQueueRawInspectReasonOf(error) : null;
      if (ownerUserId && reason) {
        this.reportRecoveryExportFallback(ownerUserId, authFence, reason);
        try {
          const evidence = await this.disasterBackup.readRetryQueueRawEvidenceForFailure(
            { ownerUserId, authFence },
            reason,
          );
          this.downloadBlob(
            new Blob([JSON.stringify(evidence, null, 2)], { type: 'application/json' }),
            `nanoflow-retry-queue-raw-evidence-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`,
          );
          const incomplete = isRetryQueueRawEvidenceIncomplete(evidence);
          this.toastService.warning(
            incomplete ? '原始证据已导出（读取不完整）' : '原始证据已导出',
            '仅供检查，不能直接恢复。',
          );
          return;
        } catch {
          // Fall through to the original export failure; never claim success after a failed read.
        }
      }
      this.logger.warn('导出完整恢复包失败', String(error));
      this.toastService.error('完整恢复包导出失败', '本地队列与核对记录仍保留，请重试并检查浏览器存储。');
    } finally {
      this.isExportingSafetyPackage.set(false);
    }
  }

  private reportRecoveryExportFallback(
    ownerUserId: string,
    authFence: string | null,
    reason: NonNullable<ReturnType<typeof retryQueueRawInspectReasonOf>>,
  ): void {
    try {
      if (authFence === null || this.authService.currentUserId() !== ownerUserId
        || this.authService.captureAuthIdentityFence() !== authFence) return;
      captureRecoveryExportFailure(this.injector.get(SentryLazyLoaderService, null), {
        mode: 'full',
        stage: 'build-blob',
        errorCategory: 'backup',
        reason,
      });
    } catch {
      // Reporting cannot prevent the fallback download.
    }
  }

  async exportLegacyDeviceReviewEvidence(): Promise<void> {
    if (this.isExportingLegacyDeviceReview()) return;
    const reviewState = this.readLegacyDeviceReviewState();
    this.legacyDeviceReview.set(reviewState?.present ? reviewState : null);
    if (!reviewState?.present) return;
    if (!reviewState.exportable) {
      this.toastService.error('导出失败', '本机旧记录仍保留。');
      return;
    }
    if (typeof this.retryQueue.exportLegacyDeviceReviewEvidence !== 'function') {
      this.toastService.error('导出失败', '本机旧记录仍保留。');
      return;
    }

    this.isExportingLegacyDeviceReview.set(true);
    try {
      const evidenceJson = await this.retryQueue.exportLegacyDeviceReviewEvidence();
      if (typeof evidenceJson !== 'string' || evidenceJson.trim().length === 0) {
        this.toastService.error('导出失败', '本机旧记录仍保留。');
        return;
      }
      const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
      this.downloadBlob(
        new Blob([evidenceJson], { type: 'application/json' }),
        `nanoflow-legacy-device-evidence-${stamp}.json`,
      );
      this.toastService.success('已导出');
    } catch (error) {
      this.logger.warn('导出本机旧记录失败', error);
      this.toastService.error('导出失败', '本机旧记录仍保留。');
    } finally {
      this.isExportingLegacyDeviceReview.set(false);
    }
  }

  private async readBlobText(blob: Blob): Promise<string> {
    if (typeof blob.text === 'function') return blob.text();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
  }

  private downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  clearAllDeadLetters(): void {
    if (this.hasExplicitConflictRecovery()) return;
    this.actionQueue.clearDeadLetterQueue();
    // Durable removal is asynchronous; the queue view confirms its result.
  }

  async resyncProject(conflict?: ConflictItem): Promise<void> {
    if (this.isResyncing()) return;
    if (!this.isOnline()) {
      this.toastService.warning('当前离线', '本地更改已保存；联网后会自动同步。');
      return;
    }
    this.isResyncing.set(true);
    this.manualSyncResult.set(null);
    const controller = new AbortController();
    const owner = this.authService.currentUserId();
    const fence = this.authService.captureAuthIdentityFence();
    const isCurrent = () => owner === this.authService.currentUserId() && fence === this.authService.captureAuthIdentityFence();
    try {
      const result = await this.awaitBoundedResync(
        conflict
          ? this.syncCoordinator.refreshConflictSnapshot(conflict.projectId, conflict.refreshFingerprint ?? '', controller.signal)
          : this.syncCoordinator.resyncActiveProject({ signal: controller.signal }),
        controller,
      );
      if (!isCurrent()) return;
      if (!result) {
        const message = '云端状态未能确认，本地数据未改动；请稍后重试';
        this.manualSyncResult.set({ title: '同步未完成', message });
        this.toastService.error('同步未完成', message);
        return;
      }
      await this.loadConflicts();
      if (!isCurrent()) return;
      if (result.queued) {
        this.manualSyncResult.set({ title: '本地更改已排队', message: result.message });
        this.toastService.warning('本地更改已排队', result.message);
        return;
      }
      if (!result.success) {
        this.manualSyncResult.set({ title: '同步失败', message: result.message });
        this.toastService.error('同步失败', result.message);
        return;
      }

      const pending = this.totalPendingCount() + this.deadLetterCount() + this.legacyReviewCount();
      if (!this.conflictReadVerified || result.conflictDetected || this.conflictItems().length > 0 || this.conflictCount() > 0) {
        this.manualSyncResult.set({ title: '云端状态已刷新', message: result.message });
        this.toastService.warning('云端状态已刷新', result.message, { duration: 5000 });
        return;
      }
      if (pending > 0 || this.queueFrozen() || !this.queueStorageReady() || this.legacyReviewReadError() || this.legacyReviewLoading()) {
        const message = pending > 0 ? `${pending} 项更改仍待同步或核对，请查看队列。` : '本地队列仍待确认。';
        this.manualSyncResult.set({ title: '云端状态已刷新，本地仍有待处理操作', message });
        this.toastService.warning(
          '云端状态已刷新，本地仍有待处理操作',
          message,
          { duration: 6000 },
        );
        return;
      }

      this.manualSyncResult.set({ title: '同步完成', message: result.message });
      this.toastService.success('同步完成', result.message);
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof ResyncUiTimeoutError) {
        const message = '云端结果尚未确认，本地数据已保留；请稍后重新同步核对';
        this.manualSyncResult.set({ title: '同步暂时未完成', message });
        this.toastService.error('同步暂时未完成', message);
      } else {
        const message = '重新同步时发生意外错误，本地数据未改动';
        this.manualSyncResult.set({ title: '同步错误', message });
        this.toastService.error('同步错误', message);
      }
    } finally {
      this.isResyncing.set(false);
    }
  }

  private async awaitBoundedResync<T>(
    operation: Promise<T>,
    controller: AbortController,
  ): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            controller.abort();
            reject(new ResyncUiTimeoutError());
          }, RESYNC_UI_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  legacyReviewActionLabel(entry: Pick<LegacyRetryReviewEntry, 'item'>): string {
    if (entry.item.type === 'blackbox') return '速记 · 更新';
    return buildRetryQueueUserFeedback(entry.item).label;
  }

  pendingActionUserFeedback(item: QueuedAction) {
    return buildPendingActionUserFeedback(item);
  }

  retryQueueUserFeedback(item: RetryQueueItem) {
    return buildRetryQueueUserFeedback(item);
  }

  syncErrorUserFeedback(): string {
    return buildSyncFailureUserFeedback({ reason: this.syncError() }).summary;
  }

  getActionLabel(action: { type: string; entityType: string; entityId: string }): string {
    const typeLabels: Record<string, string> = { create: '创建', update: '更新', delete: '删除' };
    const entityLabels: Record<string, string> = { project: '项目', task: '任务', connection: '连接',
      preference: '设置', 'focus-session': '专注会话', 'routine-task': '日常任务', 'routine-completion': '日常完成记录' };
    return `${typeLabels[action.type] || '处理'} ${entityLabels[action.entityType] || '本地更改'}`;
  }

  deadLetterSummary(item: DeadLetterItem): string {
    if (this.isSupersededFocusAttempt(item)) return '旧恢复尝试已保留，请继续处理原冲突。';
    if (this.isFocusReplayIdentityConflict(item)) return '先前操作与当前内容不同，请选择保留版本。';
    if (this.isPreservedRemoteFocusConflict(item)) return '云端已有更新，请选择保留版本。';
    if (this.isTaskReplayIdentityConflict(item)) return '操作记录需要核对，原始内容已保留。';
    return buildSyncFailureUserFeedback({ action: item.action, reason: item.reason,
      lastError: item.action.lastError, retryCount: item.action.retryCount }).summary;
  }

  formatDate(isoString: string): string {
    const timestamp = typeof isoString === 'string' && isoString.trim() ? Date.parse(isoString) : Number.NaN;
    if (!Number.isFinite(timestamp)) return '时间未知';
    const diffMs = Date.now() - timestamp;
    const diffMins = Math.floor(diffMs / 60000);
    if (diffMins < 1) return '刚刚';
    if (diffMins < 60) return `${diffMins} 分钟前`;
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours} 小时前`;
    return `${Math.floor(diffHours / 24)} 天前`;
  }

  formatRelativeTime(isoString: string): string { return this.formatDate(isoString); }

  ngOnInit(): void {
    // 2026-05-15 新增：尊重父组件通过 initialTab 指定的 Tab。
    const requested = this.initialTab();
    if (requested) {
      this.activeTab.set(requested);
    }
    this.loadConflicts();
    void this.loadQueueDiagnostics();
  }


  /**
   * 2026-05-15 新增：供 WorkspaceModalCoordinatorService 在仪表盘已打开时
   * 命令式切换 Tab（例如从仪表盘内部"去解决冲突"按钮）。
   */
  setActiveTab(tab: TabKey): void {
    this.activeTab.set(tab);
    if (tab === 'conflicts') {
      void this.loadConflicts();
    }
    if (tab === 'queue') {
      void this.loadQueueDiagnostics({ preserveExportedDigests: this.legacyReviewExportState() !== null });
    }
  }

  private async loadHistoricalPositionChoices(): Promise<void> {
    const owner = this.authService.currentUserId();
    if (!owner || this.activeTab() !== 'queue' || this.isRecoveringHistoricalPosition()) return;
    const generation = ++this.historicalPositionReadGeneration;
    this.historicalPositionRead.set(null);
    try {
      const fence = this.authService.captureAuthIdentityFence();
      const choices = await this.injector.get(HistoricalTaskPositionRecoveryService).list(owner);
      if (generation === this.historicalPositionReadGeneration
        && !this.viewDestroyed && this.activeTab() === 'queue' && owner === this.authService.currentUserId()
        && fence === this.authService.captureAuthIdentityFence()) this.historicalPositionRead.set({ owner, fence, choices });
    } catch (error) {
      this.logger.warn('Historical position recovery choices could not be read', error);
    }
  }

  async recoverHistoricalPosition(intentIdentity: string): Promise<void> {
    const owner = this.authService.currentUserId();
    if (!owner || this.isQueueRechecking() || this.isQueueProcessorBusy()
      || !this.historicalPositionChoices().some(choice => choice.intentIdentity === intentIdentity)) return;
    const fence = this.authService.captureAuthIdentityFence();
    const isCurrent = () => !this.viewDestroyed && this.authService.currentUserId() === owner
      && this.authService.captureAuthIdentityFence() === fence;
    const release = this.actionQueue.storage.beginRecoveryProcessingBarrier(owner);
    if (!release) return;
    this.historicalPositionReadGeneration++;
    this.isRecoveringHistoricalPosition.set(true);
    this.manualSyncResult.set(null);
    let startSync = false;
    try {
      const result = await this.injector.get(HistoricalTaskPositionRecoveryService).recover(owner, intentIdentity, isCurrent);
      if (!isCurrent()) return;
      if (result.status !== 'committed') {
        this.manualSyncResult.set({ title: '位置仍待核对', message: '本地记录仍保留，请重新读取队列后再试。' });
        return;
      }
      this.historicalPositionRead.update(read => read && ({
        ...read, choices: read.choices.filter(choice => choice.intentIdentity !== intentIdentity),
      }));
      this.manualSyncResult.set({ title: '位置已保存', message: '重新打开流程图可查看。联网后会继续同步。' });
      if (result.queueReady) {
        await this.actionQueue.reloadFromStorageForCurrentOwner();
        startSync = isCurrent() && this.actionQueue.getCurrentOwnerStorageLoadState() === 'loaded';
      }
    } catch (error) {
      this.logger.warn('Historical position recovery did not complete', error);
      if (isCurrent() && !this.manualSyncResult()) {
        this.manualSyncResult.set({ title: '位置仍待核对', message: '本地记录仍保留，请重新读取队列后再试。' });
      }
    } finally {
      this.isRecoveringHistoricalPosition.set(false);
      release();
      if (startSync && isCurrent()) this.actionQueue.notifyCommittedLocalMutation();
    }
  }

  /**
   * 队列诊断：两个队列分别显示实际条目，旧版隔离证据单独列出。
   * 归档只是“证据已核对并留存”，绝不在 UI 上表述为云端同步成功。
   */
  async loadQueueDiagnostics(options: { preserveExportedDigests?: boolean } = {}): Promise<void> {
    void this.loadHistoricalPositionChoices();
    const generation = ++this.legacyReviewLoadGeneration;
    const owner = this.authService.currentUserId();
    const legacyDeviceReview = this.readLegacyDeviceReviewState();
    this.legacyDeviceReview.set(legacyDeviceReview?.present ? legacyDeviceReview : null);
    this.legacyReviewLoading.set(true);
    this.legacyReviewReadError.set(null);
    try {
      if (typeof this.retryQueue.getLegacyReviewEntries !== 'function') {
        this.legacyReviewEntries.set([]);
        this.legacyReviewExportState.set(null);
        this.legacyReviewArchive.set([]);
        this.legacyReviewExportedDigests.set(new Set());
        return;
      }
      const entries = await this.retryQueue.getLegacyReviewEntries();
      if (generation !== this.legacyReviewLoadGeneration || owner !== this.authService.currentUserId()) return;
      const list = Array.isArray(entries) ? entries : [];
      this.legacyReviewEntries.set(list);
      const restorableOperationId = this.legacyReviewRestorableOperationId();
      if (restorableOperationId && !list.some(entry => entry.item.operationId === restorableOperationId)) {
        this.legacyReviewRestorableOperationId.set(null);
      }
      const liveOperationIds = new Set(list.map(entry => entry.item.operationId));
      this.legacyReviewRestorableOperationIds.update(current =>
        new Set([...current].filter(operationId => liveOperationIds.has(operationId))),
      );
      const projection = this.readLegacyReviewProjection();
      if (projection && projection.errors.length > 0) {
        this.legacyReviewReadError.set('待核对证据读取失败；记录仍保存在本地，没有被清除。');
      }
      const exported = typeof this.retryQueue.getLegacyReviewExportState === 'function'
        ? this.retryQueue.getLegacyReviewExportState()
        : null;
      this.legacyReviewExportState.set(exported);
      this.legacyReviewArchive.set(this.readLegacyReviewArchive());
      if (options.preserveExportedDigests) {
        const current = this.legacyReviewExportedDigests();
        this.legacyReviewExportedDigests.set(new Set(
          [...current].filter(digest => !!exported?.digests.includes(digest)
            && list.some(entry => entry.evidenceDigest === digest)),
        ));
      } else {
        this.legacyReviewExportedDigests.set(new Set(
          list.map(entry => entry.evidenceDigest)
            .filter((digest): digest is string => !!digest && !!exported?.digests.includes(digest)),
        ));
      }
    } catch (error) {
      if (generation !== this.legacyReviewLoadGeneration) return;
      this.logger.warn('待核对证据读取失败', error);
      this.legacyReviewReadError.set('待核对证据读取失败；记录仍保存在本地，没有被清除。');
    } finally {
      if (generation === this.legacyReviewLoadGeneration) this.legacyReviewLoading.set(false);
    }
  }

  private readLegacyDeviceReviewState(): LegacyRetryReviewDeviceState | null {
    if (typeof this.retryQueue.getLegacyDeviceReviewState !== 'function') return null;
    let reviewState: LegacyRetryReviewDeviceState | null = null;
    try {
      reviewState = this.retryQueue.getLegacyDeviceReviewState();
    } catch (error) {
      this.logger.warn('读取本机旧记录状态失败', error);
    }
    return reviewState;
  }

  private readLegacyReviewArchive(): LegacyRetryReviewArchiveRecord[] {
    try {
      return typeof this.retryQueue.getLegacyReviewArchive === 'function'
        ? this.retryQueue.getLegacyReviewArchive()
        : [];
    } catch {
      return [];
    }
  }

  canArchiveLegacyEntry(entry: LegacyRetryReviewEntry): boolean {
    return !!entry.evidenceDigest && this.legacyReviewExportedDigests().has(entry.evidenceDigest);
  }

  isRecoverableLegacyTaskUpsert(entry: LegacyRetryReviewEntry): boolean {
    const ownerUserId = this.authService.currentUserId();
    return entry.item.type === 'task'
      && entry.item.operation === 'upsert'
      && !!entry.item.projectId
      && !!ownerUserId
      && entry.ownerUserId === ownerUserId
      && entry.item.sourceUserId === ownerUserId
      && typeof this.retryQueue.recoverLegacyTaskUpsertReview === 'function';
  }

  canRecoverLegacyEntry(entry: LegacyRetryReviewEntry): boolean {
    return this.isRecoverableLegacyTaskUpsert(entry) && this.canArchiveLegacyEntry(entry);
  }

  isRecoverableLegacyBlackBoxUpsert(entry: LegacyRetryReviewEntry): boolean {
    const ownerUserId = this.authService.currentUserId();
    return entry.item.type === 'blackbox'
      && entry.item.operation === 'upsert'
      && !!ownerUserId
      && entry.ownerUserId === ownerUserId
      && entry.item.sourceUserId === ownerUserId
      && typeof this.retryQueue.recoverLegacyBlackBoxReview === 'function';
  }

  canRecoverLegacyBlackBoxEntry(entry: LegacyRetryReviewEntry): boolean {
    return this.isRecoverableLegacyBlackBoxUpsert(entry) && this.canArchiveLegacyEntry(entry);
  }

  async recoverLegacyBlackBoxReviewEntry(entry: LegacyRetryReviewEntry): Promise<void> {
    if (!this.isRecoverableLegacyBlackBoxUpsert(entry) || !this.canArchiveLegacyEntry(entry)) {
      this.legacyReviewResult.set({
        kind: 'blocked',
        message: '重新核对前必须先导出完整恢复包，且导出后证据未变化。',
        operationId: entry.item.operationId,
      });
      return;
    }
    if (this.legacyReviewBusyOperationId()) return;

    const operationId = entry.item.operationId;
    this.legacyReviewBusyOperationId.set(operationId);
    this.legacyReviewResult.set(null);
    this.legacyReviewRestorableOperationId.set(null);
    try {
      const result = await this.retryQueue.recoverLegacyBlackBoxReview!({
        operationId,
        evidenceDigest: entry.evidenceDigest,
      });
      this.legacyReviewResult.set(this.describeLegacyBlackBoxRecoveryResult(result));
      this.legacyReviewRestorableOperationId.set(result.status === 'cloud-missing' || result.status === 'remote-divergent' ? operationId : null);
      if (result.status === 'replay-queued' && result.reviewMarked) {
        await this.retryQueue.processQueue(undefined, true);
      }
      await this.loadQueueDiagnostics({ preserveExportedDigests: true });
    } catch (error) {
      this.logger.warn('重新核对待同步速记失败', error);
      this.legacyReviewResult.set({
        kind: 'error',
        message: '重新核对未完成；原始隔离记录仍保留，请稍后重试。',
        operationId,
      });
    } finally {
      this.legacyReviewBusyOperationId.set(null);
    }
  }

  async restoreLegacyBlackBoxReviewEntry(entry: LegacyRetryReviewEntry): Promise<void> {
    const operationId = entry.item.operationId;
    if (!this.isRecoverableLegacyBlackBoxUpsert(entry) || !this.canArchiveLegacyEntry(entry)
      || this.legacyReviewRestorableOperationId() !== operationId) {
      this.legacyReviewResult.set({
        kind: 'blocked',
        message: '请先导出恢复包并重新核对这条记录。',
        operationId,
      });
      return;
    }
    if (this.legacyReviewBusyOperationId()) return;

    this.legacyReviewBusyOperationId.set(operationId);
    this.legacyReviewResult.set(null);
    try {
      const result = await this.retryQueue.restoreLegacyBlackBoxReview({
        operationId,
        evidenceDigest: entry.evidenceDigest,
      });
      this.legacyReviewResult.set(this.describeLegacyBlackBoxRecoveryResult(result));
      this.legacyReviewRestorableOperationId.set(null);
      if ((result.status === 'restore-queued' || result.status === 'already-queued') && result.queued) {
        try {
          await this.retryQueue.processQueue(undefined, true);
        } catch (error) {
          this.logger.warn('本地版本已入队；首次同步处理暂未完成', error);
          this.legacyReviewResult.set({
            kind: 'queued',
            operationId,
            message: '恢复操作已安全保存，稍后会继续同步；旧记录证据仍保留。',
          });
        }
      }
      try {
        await this.loadQueueDiagnostics({ preserveExportedDigests: true });
      } catch (error) {
        this.logger.warn('恢复后刷新队列状态暂未完成', error);
      }
    } catch (error) {
      this.logger.warn('恢复本地速记到云端失败', error);
      this.legacyReviewRestorableOperationId.set(null);
      this.legacyReviewResult.set({
        kind: 'error',
        message: '恢复没有完成，原始记录仍保留。请重新核对后再试。',
        operationId,
      });
    } finally {
      this.legacyReviewBusyOperationId.set(null);
    }
  }

  private describeLegacyBlackBoxRecoveryResult(
    result: LegacyBlackBoxReviewRecoveryResult,
  ): LegacyReviewUiResult {
    const operationId = result.operationId;
    if (result.status === 'settled') {
      return result.reviewMarked
        ? { kind: 'recovered', operationId, message: '已核对为云端已存在；原始隔离证据仍保留。' }
        : { kind: 'blocked', operationId, message: '云端内容已匹配，但本地核对记录写入未确认；原始证据仍保留。' };
    }
    if (result.status === 'replay-queued') {
      return result.reviewMarked
        ? { kind: 'queued', operationId, message: '已重新入队并开始同步；最终结果仍需云端确认。' }
        : { kind: 'blocked', operationId, message: '已重新入队，但核对标记未确认；原始证据仍保留，请勿重复操作。' };
    }
    if (result.status === 'restore-queued') {
      return result.reviewMarked
        ? { kind: 'queued', operationId, message: '已创建新的云端恢复操作，正在等待确认。旧记录证据已保留。' }
        : { kind: 'blocked', operationId, message: '恢复操作已安全入队，但旧证据归档未确认；不要重复操作，原记录仍保留。' };
    }
    if (result.status === 'already-queued') {
      return { kind: 'queued', operationId, message: '已有恢复操作等待同步；本次没有重复创建。' };
    }
    if (result.status === 'cloud-missing') {
      return {
        kind: 'review', operationId,
        message: result.receiptConsumed
          ? '云端当前没有这条记录，但原操作留有处理记录。以本地新建操作会保留旧证据。'
          : '云端没有这条记录。可恢复本地版本；旧操作证据会保留。',
      };
    }
    if (result.status === 'remote-divergent') {
      return {
        kind: 'review', operationId,
        message: '云端已有不同版本，原记录仍保留。可保留云端并归档，或以本地新建操作。',
      };
    }
    if (result.status === 'persistence-unknown') {
      return {
        kind: 'unknown', operationId,
        message: '恢复保存结果尚未确认。请刷新后检查队列；原证据仍保留，暂不要重复恢复。',
      };
    }
    if (result.status === 'lease-unavailable' && result.queued) {
      return {
        kind: 'queued', operationId,
        message: '恢复操作已保存，但同步锁已变化；稍后会继续，旧证据仍保留。',
      };
    }
    if (result.status === 'unknown' || result.status === 'reconcile-failed') {
      return { kind: 'unknown', operationId, message: '云端结果尚未确认，原始记录仍保留；请稍后重试。' };
    }
    if (result.status === 'not-exported') {
      return { kind: 'blocked', operationId, message: '请先导出完整恢复包，再重新核对。' };
    }
    if (result.status === 'owner-changed' || result.status === 'owner-mismatch') {
      return { kind: 'blocked', operationId, message: '账号或记录归属已变化；原始记录仍保留。' };
    }
    return { kind: 'blocked', operationId, message: '本次未完成核对；原始记录仍保留，请导出恢复包并稍后重试。' };
  }

  async recoverLegacyReviewEntry(entry: LegacyRetryReviewEntry): Promise<void> {
    if (!this.isRecoverableLegacyTaskUpsert(entry)) {
      this.legacyReviewResult.set({
        kind: 'blocked',
        message: '当前记录不能自动恢复，请先导出恢复包。',
        operationId: entry.item.operationId,
      });
      return;
    }
    if (!this.canRecoverLegacyEntry(entry)) {
      this.legacyReviewResult.set({
        kind: 'blocked',
        message: '重新核对前必须先导出完整恢复包，且导出后证据未变化。',
        operationId: entry.item.operationId,
      });
      return;
    }
    if (this.legacyReviewBusyOperationId()) return;

    const operationId = entry.item.operationId;
    this.legacyReviewBusyOperationId.set(operationId);
    this.legacyReviewResult.set(null);
    try {
      const result = await this.retryQueue.recoverLegacyTaskUpsertReview!({
        operationId,
        evidenceDigest: entry.evidenceDigest,
      });
      this.legacyReviewResult.set(this.describeLegacyRecoveryResult(result));
      await this.loadQueueDiagnostics({ preserveExportedDigests: true });
    } catch (error) {
      this.logger.warn('重新核对待核对任务失败', error);
      this.legacyReviewResult.set({
        kind: 'error',
        message: '重新核对未完成；原始隔离记录仍保留，请稍后重试。',
        operationId,
      });
    } finally {
      this.legacyReviewBusyOperationId.set(null);
    }
  }

  private describeLegacyRecoveryResult(
    result: LegacyTaskUpsertReviewRecoveryResult,
  ): LegacyReviewUiResult {
    const operationId = result.operationId;
    switch (result.status) {
      case 'settled':
        if (!result.reviewMarked) {
          return { kind: 'blocked', operationId,
            message: '远端已匹配，但核对证据标记写入未确认；原始隔离记录仍保留，未宣称已核对完成。' };
        }
        return { kind: 'recovered', operationId,
          message: '已核对为云端已存在；原始隔离证据仍保留。' };
      case 'replay-queued':
        return { kind: 'queued', operationId,
          message: result.reviewMarked
            ? '已安全入队等待重试；这不代表同步成功。'
            : '已入队等待重试，但核对证据标记写入未确认；原始隔离记录仍保留。' };
      case 'unknown':
        return { kind: 'unknown', operationId,
          message: '本次核对尚无结果，原记录仍保留。请稍后重试。' };
      case 'already-queued':
        return { kind: 'queued', operationId,
          message: '已有同身份待重试项；本次未重复入队。' };
      default:
        return { kind: 'blocked', operationId,
          message: this.describeLegacyRecoveryFailure(result) };
    }
  }

  private describeLegacyRecoveryFailure(result: LegacyTaskUpsertReviewRecoveryResult): string {
    switch (result.status) {
      case 'not-exported': return '尚未完成有效导出，记录未重新核对。';
      case 'evidence-changed': return '证据在导出后发生变化，请重新导出后再核对。';
      case 'owner-changed':
      case 'owner-mismatch': return '账号或记录归属已变化，记录未重新核对。';
      case 'lease-unavailable': return '同步暂不可用，请稍后重试，记录仍保留。';
      case 'persistence-failed': return '更改尚未确认保存，原记录仍保留。请稍后重试。';
      case 'identity-conflict': return '同任务已有不同操作身份，未覆盖；记录仍保留。';
      case 'storage-unavailable': return '本地存储不可用，记录未重新核对。';
      case 'handler-unavailable': return '暂时无法核对任务，请更新应用后重试。原记录仍保留。';
      case 'reconcile-failed': return '云端核对未完成，原记录仍保留。请稍后重试。';
      case 'unsupported': return '当前记录不能自动恢复，请先导出恢复包。';
      case 'not-found': return '记录已不存在或已被其他标签页处理；请刷新核对。';
      default: return '重新核对未完成，记录仍保留。';
    }
  }

  async archiveLegacyReviewEntry(entry: LegacyRetryReviewEntry): Promise<void> {
    if (!this.canArchiveLegacyEntry(entry) || this.legacyReviewBusyOperationId()) {
      this.legacyReviewResult.set({
        kind: 'blocked',
        message: '归档前必须先导出完整恢复包，且导出后证据未变化。本次没有移除任何记录。',
        operationId: entry.item.operationId,
      });
      return;
    }
    const operationId = entry.item.operationId;
    this.legacyReviewBusyOperationId.set(operationId);
    this.legacyReviewResult.set(null);
    try {
      const result = await this.retryQueue.archiveLegacyReviewItem(operationId, entry.evidenceDigest);
      if (result.archived) {
        this.legacyReviewResult.set({
          kind: 'archived',
          message: '已归档为核对证据；这不代表该操作已同步到云端。',
          operationId,
        });
        this.legacyReviewEntries.update(list =>
          list.filter(item => item.item.operationId !== operationId));
        this.legacyReviewArchive.set(this.readLegacyReviewArchive());
        this.legacyReviewExportedDigests.update(current => {
          const next = new Set(current);
          next.delete(entry.evidenceDigest);
          return next;
        });
        const exported = this.legacyReviewExportState();
        if (exported) this.legacyReviewExportState.set({ ...exported });
      } else {
        this.legacyReviewResult.set({
          kind: 'blocked',
          message: this.describeArchiveFailure(result.reason),
          operationId,
        });
        await this.loadQueueDiagnostics({ preserveExportedDigests: true });
      }
    } catch (error) {
      this.logger.warn('归档待核对证据失败', error);
      this.legacyReviewResult.set({
        kind: 'error',
        message: '归档未完成；原始证据仍保留，请重试或先导出。',
        operationId,
      });
    } finally {
      this.legacyReviewBusyOperationId.set(null);
    }
  }

  private describeArchiveFailure(reason: LegacyReviewArchiveResult['reason']): string {
    switch (reason) {
      case 'not-exported': return '尚未完成有效导出，记录未归档。';
      case 'evidence-changed': return '证据在导出后发生变化，请重新导出后再归档。';
      case 'owner-changed': return '账号已切换，记录未归档。';
      case 'owner-mismatch': return '记录归属与当前账号不一致，未归档。';
      case 'storage-unavailable': return '本地存储不可用，记录未归档。';
      case 'archive-corrupt': return '归档日志不可读，未覆盖也未删除记录。';
      case 'archive-capacity': return '归档空间不足，记录仍保留。';
      case 'archive-write-failed': return '归档写入未确认，记录仍保留。';
      case 'review-write-failed': return '移除记录未确认，原始证据仍保留。';
      case 'not-found': return '记录已不存在或已被其他标签页处理；请刷新核对。';
      default: return '归档未完成，记录仍保留。';
    }
  }

  shortDigest(digest: string): string {
    if (!digest) return '无指纹';
    const value = digest.startsWith('sha256:') ? digest.slice(7) : digest;
    return `${value.slice(0, 8)}…${value.slice(-4)}`;
  }

  describeLegacyPayload(entry: LegacyRetryReviewEntry): string {
    try {
      const payload = {
        item: entry.item.data,
        lastFailure: entry.item.lastFailure,
        writeIntent: entry.item.writeIntent,
        taskIdsToDelete: entry.item.taskIdsToDelete,
        retainedVersions: entry.retainedVersions?.map(version => ({
          reason: version.reason,
          quarantinedAt: version.quarantinedAt,
          item: version.item.data,
        })),
      };
      const text = JSON.stringify(payload, null, 2);
      return text.length > 4000 ? `${text.slice(0, 4000)}\n…（已截断）` : text;
    } catch {
      return '无法序列化原始内容';
    }
  }

  /** 必须在构建恢复包 blob 之前捕获；返回 null 时本次导出不登记归档许可。 */
  private captureLegacyExportSnapshot(): LegacyRetryReviewExportSnapshot | null {
    try {
      return typeof this.retryQueue.captureLegacyReviewExportSnapshot === 'function'
        ? this.retryQueue.captureLegacyReviewExportSnapshot()
        : null;
    } catch {
      // fail-closed：无法捕获导出快照时，本次导出不登记归档许可，记录保持不可归档。
      // eslint-disable-next-line no-restricted-syntax
      return null;
    }
  }

  private async registerLegacyReviewExport(
    snapshot: LegacyRetryReviewExportSnapshot | null,
    packageJson: string,
  ): Promise<void> {
    if (!snapshot || snapshot.records.length === 0) {
      this.legacyReviewExportState.set(
        typeof this.retryQueue.getLegacyReviewExportState === 'function'
          ? this.retryQueue.getLegacyReviewExportState()
          : null,
      );
      return;
    }
    if (typeof this.retryQueue.markLegacyReviewExported !== 'function') return;
    const token = await this.retryQueue.markLegacyReviewExported({ snapshot, packageJson });
    this.legacyReviewExportState.set(token);
    if (!token) {
      this.legacyReviewExportedDigests.set(new Set());
      this.toastService.warning('导出许可未登记', '恢复包未包含全部待核对证据；记录仍保留，请重新导出。');
      return;
    }
    // 许可中的 digest 来自实际包内容；只允许它们对应的当前条目归档。
    this.legacyReviewExportedDigests.set(new Set(
      this.legacyReviewEntries()
        .map(entry => entry.evidenceDigest)
        .filter((digest): digest is string => !!digest && token.digests.includes(digest)),
    ));
    if (token.itemCount < snapshot.records.length) {
      this.toastService.warning('导出期间证据发生变化', '新增或变化的记录仍需重新导出后才能归档。');
    }
  }

  private readonly activeResolutions = new Map<string, ConflictAction>();
  private readonly exportingEvidence = new Set<string>();
  private conflictLoadGeneration = 0;
  private conflictReadVerified = false;
  private hasLoadedConflicts = false;
  readonly conflictsReadReady = signal(false);
  readonly conflictReadError = signal<string | null>(null);

  async loadConflicts(): Promise<void> {
    const generation = ++this.conflictLoadGeneration;
    const owner = this.authService.currentUserId();
    this.conflictReadVerified = false;
    this.conflictsReadReady.set(false);
    this.conflictReadError.set(null);
    let conflicts: ConflictRecord[];
    try {
      conflicts = await this.conflictStorage.getAllConflicts({ requireCompleteRead: true });
    } catch (error) {
      this.logger.warn('冲突读取失败，保留当前界面与决策', error);
      this.conflictReadError.set('冲突详情读取失败；本地记录仍保留，请重新读取。');
      this.toastService.warning('暂时无法核实冲突状态', '本地记录仍保留，请稍后重试。');
      return;
    }
    if (generation !== this.conflictLoadGeneration || owner !== this.authService.currentUserId()) return;
    this.conflictReadVerified = true;
    const previous = new Map(this.conflictItems().map(item => [item.projectId, item]));
    const items: ConflictItem[] = conflicts.map(record => {
      const item = this.mapConflictToItem(record);
      const prior = previous.get(record.projectId);
      item.mergeFailure = this.resolveMergeFailure(record);
      if (item.mergeFailure?.failureKind === 'remote-tombstone-blocked'
        && item.remoteTombstoneTaskIds.length === 0 && item.mergeFailure.taskIds?.length) {
        item.remoteTombstoneTaskIds = [...item.mergeFailure.taskIds];
        item.remoteTombstoneTaskTitles = item.remoteTombstoneTaskIds.map(taskId =>
          item.localTasks.find(task => task.id === taskId)?.title
          || item.localTasks.find(task => task.id === taskId)?.displayId
          || taskId);
        item.reasonLabel = '云端已删除';
      }
      if (!item.hasStoredDecision && prior
        && this.storedConflictMatchesItemDecision(record, prior)) {
        item.taskResolutions = prior.taskResolutions;
        item.connectionResolutions = prior.connectionResolutions;
        item.selectiveMode = prior.selectiveMode;
      } else if (!item.hasStoredDecision && prior && !prior.hasStoredDecision && prior.remoteSnapshotFresh && item.remoteSnapshotFresh
        && !!prior.resolutionFingerprint?.ownerUserId
        && prior.resolutionFingerprint.ownerUserId === item.resolutionFingerprint?.ownerUserId) {
        // A new baseline invalidates only choices whose exact task pair changed.
        // Applying still uses the freshly captured whole-conflict fingerprint.
        const selectableIds = new Set(this.getSelectableTaskIds(item));
        const retained = new Map([...(prior.taskResolutions ?? [])].filter(([id]) =>
          selectableIds.has(id) && this.sameTaskChoiceBasis(prior, item, id)));
        if (retained.size > 0) item.taskResolutions = retained;
      }
      return item;
    });
    this.conflictItems.set(items);
    this.conflictsReadReady.set(true);
    const currentPermits = new Map(items.flatMap(item => {
      const permit = this.tombstoneExportPermitKey(item);
      return permit ? [[item.conflictKey, permit] as const] : [];
    }));
    this.exportedTombstoneConflicts.update(current =>
      new Map([...current].filter(([conflictKey, receipt]) => currentPermits.get(conflictKey) === receipt.sourceKey
        && items.some(item => item.conflictKey === conflictKey
          && this.sameTaskIds(item.remoteTombstoneTaskIds, receipt.taskIds)))));

    // 有冲突时自动跳转到冲突 tab（仅在未由 initialTab 显式指定时）
    if (!this.hasLoadedConflicts && items.length > 0 && !this.initialTab()) {
      this.activeTab.set('conflicts');
    }
    this.hasLoadedConflicts = true;
  }

  private sameTaskChoiceBasis(previous: ConflictItem, current: ConflictItem, taskId: string): boolean {
    const pair = (item: ConflictItem) => [item.localTasks, item.remoteTasks].map(tasks =>
      tasks.filter(task => task.id === taskId));
    const before = pair(previous);
    const after = pair(current);
    return before.every(tasks => tasks.length <= 1) && after.every(tasks => tasks.length <= 1)
      && stableEvidenceJson(before) === stableEvidenceJson(after)
      && previous.remoteTombstoneTaskIds.includes(taskId) === current.remoteTombstoneTaskIds.includes(taskId)
      && previous.sourceFingerprint?.pendingTaskDeleteIds?.includes(taskId)
        === current.sourceFingerprint?.pendingTaskDeleteIds?.includes(taskId)
      && stableEvidenceJson(previous.sourceFingerprint?.pendingTaskDeleteBaseUpdatedAtMap?.[taskId])
        === stableEvidenceJson(current.sourceFingerprint?.pendingTaskDeleteBaseUpdatedAtMap?.[taskId]);
  }

  /**
   * 读取结构化失败并绑定到 exact stored conflict：owner/fence/session/全量指纹
   * 任一漂移都不会显示到当前条目上。
   */
  private resolveMergeFailure(record: ConflictRecord): ConflictResolutionFailureView | null {
    const failure = this.projectOps.readConflictResolutionFailure(record.projectId);
    if (!failure) return null;
    return this.projectOps.doesConflictFailureMatchStoredConflict(failure, record) ? failure : null;
  }

  private mapConflictToItem(record: ConflictRecord): ConflictItem {
    const localTasks = this.mergeTaskOperationConflictEvidence(
      Array.isArray(record.localProject?.tasks) ? record.localProject.tasks : [],
      record.operationConflicts,
      'local',
    );
    const remoteTombstoneTaskIds = this.getRemoteTombstoneTaskIds(record.operationConflicts);
    const remoteTombstoneIdSet = new Set(remoteTombstoneTaskIds);
    const resolutionLocalTasks = localTasks.filter(task => !remoteTombstoneIdSet.has(task.id));
    const remoteSnapshot = Array.isArray(record.remoteProject?.tasks) ? record.remoteProject.tasks : [];
    const activeConflict = this.syncCoordinator.conflictData();
    const activeConflictMatchesRecord = !!activeConflict
      && activeConflict.projectId === record.projectId
      && activeConflict.conflictedAt === record.conflictedAt;
    // Restored active conflicts explicitly demote the captured remote snapshot to stale.
    // The persisted record may still carry the capture-time fresh flag, so the active
    // conflict is authoritative only when it is the exact same conflict round.
    // Active conflict state may only demote a persisted fresh snapshot; it must
    // never promote a superseded persisted `false` back to fresh.
    const remoteSnapshotFresh = record.remoteSnapshotFresh === true
      && (!activeConflictMatchesRecord || activeConflict.remoteSnapshotFresh === true)
      && !!record.remoteProject;
    const remoteTasks = remoteSnapshotFresh ? remoteSnapshot : [];
    const resolutionRemoteTasks = remoteTasks.filter(task => !remoteTombstoneIdSet.has(task.id));
    const connectionConflictGroups = remoteSnapshotFresh
      ? buildConnectionConflictGroups(
        projectConnections(record.localProject),
        projectConnections(record.remoteProject),
      )
      : [];
    const hasPendingTaskDeletes = (record.pendingTaskDeleteIds?.length ?? 0) > 0;
    const contentAnalysis = remoteSnapshotFresh && record.remoteProject
      ? analyzeConflictContent(
        { ...record.localProject, tasks: localTasks },
        { ...record.remoteProject, tasks: remoteTasks },
      )
      : undefined;
    const alignedProjectContent = remoteSnapshotFresh
      && !!contentAnalysis?.aligned
      && !hasPendingTaskDeletes;

    // Historical operation evidence is auditable context, not a current remote baseline.
    const autoReport = remoteSnapshotFresh && (resolutionLocalTasks.length > 0 || resolutionRemoteTasks.length > 0)
      ? this.autoResolver.analyze(record.projectId, resolutionLocalTasks, resolutionRemoteTasks)
      : undefined;

    // 判断是否为"孤立"冲突：项目本地已被删除/未同步过来
    const localProject = this.projectStore.getProject(record.projectId);
    const isOrphan = !localProject;
    const resolutionFingerprint = captureConflictResolutionFingerprint(
      record, this.authService.currentUserId(),
    );

    return {
      projectId: record.projectId,
      projectName: record.localProject?.name || record.remoteProject?.name || '未知项目',
      conflictKey: `${record.projectId}:${resolutionFingerprint.decisionBasis}:${remoteSnapshotFresh ? 'fresh' : 'stale'}`,
      reason: record.reason,
      reasonLabel: remoteTombstoneTaskIds.length > 0
        ? '云端已删除'
        : record.operationConflicts?.length ? '操作写入冲突' : this.getReasonLabel(record.reason),
      conflictedAt: record.conflictedAt,
      localTaskCount: localTasks.length,
      remoteTaskCount: remoteTasks.length,
      localTasks,
      remoteTasks,
      operationConflictSummaries: this.mapOperationConflictSummaries(
        remoteSnapshotFresh === (record.remoteSnapshotFresh === true)
          ? record
          : { ...record, remoteSnapshotFresh },
      ),
      operationConflictEntityCount: new Set((record.operationConflicts ?? [])
        .map(conflict => `${conflict.entityType}:${conflict.entityId}`)).size,
      remoteTombstoneTaskIds,
      remoteTombstoneTaskTitles: remoteTombstoneTaskIds.map(id =>
        localTasks.find(task => task.id === id)?.title || localTasks.find(task => task.id === id)?.displayId || id),
      fieldConflicts: Array.isArray(record.fieldConflicts) ? record.fieldConflicts : [],
      connectionConflictGroups,
      connectionResolutions: new Map(),
      isResolving: this.activeResolutions.has(record.projectId),
      activeResolution: this.activeResolutions.get(record.projectId) ?? null,
      hasStoredDecision: !!record.localHandoff,
      autoReport,
      remoteSnapshotFresh,
      contentAnalysis,
      alignedProjectContent,
      hasPendingTaskDeletes,
      sourceFingerprint: captureConflictFingerprint(record, null, this.authService.currentUserId()),
      refreshFingerprint: createProjectConflictRecordFingerprint(record),
      resolutionFingerprint,
      selectiveMode: true,
      isOrphan,
    };
  }

  private getRemoteTombstoneTaskIds(operationConflicts: ConflictRecord['operationConflicts']): string[] {
    const ids = new Set<string>();
    for (const conflict of operationConflicts ?? []) {
      if (conflict.entityType !== 'task') continue;
      const remoteTask = conflict.remoteEntity as Task | undefined;
      if (conflict.reason === 'remote-tombstone'
        || conflict.code === 'TASK_REMOTE_TOMBSTONE_NEWER'
        || !!remoteTask?.deletedAt) {
        ids.add(conflict.entityId);
      }
    }
    return [...ids];
  }

  private mergeTaskOperationConflictEvidence(
    snapshotTasks: Task[],
    operationConflicts: ConflictRecord['operationConflicts'],
    side: 'local' | 'remote',
  ): Task[] {
    if (!operationConflicts?.length) {
      return snapshotTasks;
    }

    const merged = [...snapshotTasks];
    const taskIndexes = new Map(merged.map((task, index) => [task.id, index]));

    for (const conflict of operationConflicts) {
      if (conflict.entityType !== 'task') {
        continue;
      }

      const task = side === 'local'
        ? this.currentLocalTaskEvidence(conflict) ?? conflict.localEntity as Task
        : conflict.remoteEntity as Task | undefined;

      if (!task?.id) {
        continue;
      }

      const existingIndex = taskIndexes.get(task.id);
      if (existingIndex === undefined) {
        taskIndexes.set(task.id, merged.length);
        merged.push(task);
      } else {
        merged[existingIndex] = task;
      }
    }

    return merged;
  }

  /** Only trust the newer Store version when the evidence envelope is internally consistent. */
  private currentLocalTaskEvidence(conflict: OperationConflict): Task | undefined {
    const details = conflict.details;
    if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
    const record = details as Record<string, unknown>;
    if (record['currentStoreNewer'] !== true || record['localSnapshotSource'] !== 'current-store') return undefined;
    const candidate = record['currentLocalEntity'];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
    const task = candidate as Task;
    return task.id === conflict.entityId ? task : undefined;
  }

  toggleOperationEvidence(summaryId: string): void {
    this.expandedOperationEvidence.update(current => {
      const next = new Set(current);
      if (next.has(summaryId)) next.delete(summaryId); else next.add(summaryId);
      return next;
    });
  }

  private mapOperationConflictSummaries(record: ConflictRecord): OperationConflictSummary[] {
    return (record.operationConflicts ?? []).map((conflict, index) => {
      const currentRemote = record.remoteSnapshotFresh === true
        ? (conflict.entityType === 'task' ? record.remoteProject?.tasks : record.remoteProject?.connections)
          ?.find(entity => entity.id === conflict.entityId)
        : undefined;
      const remoteEntity = currentRemote ?? conflict.remoteEntity;
      const currentLocal = this.currentLocalTaskEvidence(conflict);
      const localSummary = this.summarizeOperationConflictEntity(
        currentLocal ?? conflict.localEntity, conflict.entityType,
      );
      const attemptedLocalSummary = currentLocal
        ? this.summarizeOperationConflictEntity(conflict.localEntity, conflict.entityType)
        : undefined;
      const historicalRemoteSummary = conflict.remoteEntity
        ? this.summarizeOperationConflictEntity(conflict.remoteEntity, conflict.entityType)
        : undefined;
      return {
        id: conflict.operationId || conflict.actionId || `${conflict.entityType}:${conflict.entityId}:${index}`,
        actionLabel: this.getOperationConflictActionLabel(conflict.actionType),
        reasonLabel: this.getOperationConflictReasonLabel(conflict.reason),
        localSummary,
        remoteSummary: this.summarizeOperationConflictEntity(remoteEntity, conflict.entityType),
        historicalRemoteSummary,
        attemptedLocalSummary: attemptedLocalSummary && attemptedLocalSummary !== localSummary
          ? attemptedLocalSummary : undefined,
        hasLatestRemoteSnapshot: !!currentRemote,
        message: conflict.message,
        operationId: conflict.operationId,
        conflictedAt: conflict.conflictedAt,
        snapshotNote: currentRemote
          ? historicalRemoteSummary
            ? '默认显示本轮最新云端快照；展开“历史操作证据”可查看该次失败写入时的原始远端记录'
            : '默认显示本轮最新云端快照；该次操作未保存原始远端记录'
          : historicalRemoteSummary
            ? '没有可用的本轮最新云端快照；当前仅显示该次失败写入时保存的历史证据'
            : '该次操作没有保存云端快照；处理时会重新读取云端',
      };
    });
  }

  private getOperationConflictActionLabel(actionType: OperationConflict['actionType']): string {
    const labels: Record<OperationConflict['actionType'], string> = {
      'task:create': '创建任务',
      'task:update': '更新任务',
      'task:delete': '删除任务',
      'connection:create': '创建关联',
      'connection:update': '更新关联',
      'connection:delete': '删除关联',
    };

    return labels[actionType];
  }

  private getOperationConflictReasonLabel(reason: OperationConflict['reason']): string {
    const labels: Record<OperationConflict['reason'], string> = {
      'remote-newer': '云端版本较新',
      'remote-tombstone': '云端已删除',
      version_mismatch: '版本不匹配',
      'identity-conflict': '关系身份冲突',
    };

    return labels[reason];
  }

  private summarizeOperationConflictEntity(
    entity: OperationConflict['localEntity'] | OperationConflict['remoteEntity'],
    entityType: OperationConflict['entityType'],
  ): string {
    if (!entity) {
      return '无可用快照';
    }

    if (entityType === 'connection') {
      return connectionEvidenceLabel(entity as Connection);
    }

    const task = entity as Task;
    return task.title || task.displayId || task.id;
  }

  /**
   * 2026-05-15 新增：丢弃孤立冲突记录（项目已删除）。
   * 此操作只清理本地 IndexedDB 中的冲突记录，是状态机卡死的兜底出路。
   */
  async discardOrphanConflict(projectId: string): Promise<void> {
    if (this.activeResolutions.has(projectId)) return;
    try {
      const stored = await this.conflictStorage.getConflict(projectId, { requireCompleteRead: true });
      if (stored?.localHandoff) { await this.loadConflicts(); return; }
      const ok = await this.conflictStorage.deleteConflict(projectId);
      if (ok) {
        await this.conflictStorage.refreshConflictCount();
        await this.loadConflicts();
        this.toastService.success('已丢弃', '该冲突记录已从本地清除');
      } else {
        this.toastService.error('丢弃失败', '请稍后重试');
      }
    } catch {
      this.toastService.error('丢弃失败', '请稍后重试');
    }
  }

  private getReasonLabel(reason: string): string {
    const labels: Record<string, string> = {
      version_mismatch: '版本不匹配', concurrent_edit: '并发编辑',
      network_recovery: '网络恢复', status_conflict: '状态冲突', field_conflict: '字段冲突',
    };
    return labels[reason] || '需要核对';
  }

  async resolveUseLocal(projectId: string): Promise<void> { await this.resolveConflictWithStrategy(projectId, 'local'); }
  async resolveUseRemote(projectId: string): Promise<void> { await this.resolveConflictWithStrategy(projectId, 'remote'); }

  tombstoneExportPermitKey(conflict: ConflictItem): string | null {
    return conflict.sourceFingerprint ? stableEvidenceJson(conflict.sourceFingerprint) : null;
  }

  hasCurrentTombstoneExport(conflict: ConflictItem): boolean {
    const permit = this.tombstoneExportPermitKey(conflict);
    const receipt = this.exportedTombstoneConflicts().get(conflict.conflictKey);
    const currentPreimage = this.currentTombstonePreimage(conflict);
    return !!permit && !!currentPreimage && receipt?.sourceKey === permit
      && receipt.preimageDigest === currentPreimage.digest
      && this.sameTaskIds(receipt.taskIds, currentPreimage.taskIds);
  }

  private currentTombstonePreimage(conflict: ConflictItem): RemoteTombstonePreimage | null {
    if (conflict.remoteTombstoneTaskIds.length === 0) return null;
    const project = this.projectState.getProjectWithCurrentData(conflict.projectId);
    if (!project) return null;
    try {
      return captureRemoteTombstonePreimage(project, conflict.remoteTombstoneTaskIds);
    } catch {
      // eslint-disable-next-line no-restricted-syntax -- invalid local preimage must fail closed without blocking the conflict UI
      return null;
    }
  }

  private sameTaskIds(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) return false;
    const rightIds = new Set(right);
    return left.every(taskId => rightIds.has(taskId));
  }

  async verifyTombstoneExportReceipt(conflict: ConflictItem): Promise<boolean> {
    const receipt = this.exportedTombstoneConflicts().get(conflict.conflictKey);
    const permit = this.tombstoneExportPermitKey(conflict);
    const preimageBefore = this.currentTombstonePreimage(conflict);
    if (!receipt || !permit || !preimageBefore || receipt.sourceKey !== permit
      || receipt.preimageDigest !== preimageBefore.digest) return false;
    const ownerUserId = this.authService.currentUserId();
    if (!ownerUserId) return false;
    let authFence: string;
    try {
      authFence = this.authService.captureAuthIdentityFence();
    } catch {
      return false;
    }
    const read = await this.conflictStorage.readConflictEvidenceForExport(conflict.projectId, {
      ownerUserId, authFence,
    });
    let fenceStillCurrent = false;
    try {
      fenceStillCurrent = this.authService.currentUserId() === ownerUserId
        && this.authService.captureAuthIdentityFence() === authFence;
    } catch {
      fenceStillCurrent = false;
    }
    if (!fenceStillCurrent || read.status !== 'captured') return false;
    const preimageAfter = this.currentTombstonePreimage(conflict);
    if (!preimageAfter || preimageAfter.digest !== preimageBefore.digest) return false;
    const sources = toConflictEvidenceSources(read);
    const matchesTaskIds = (record: ConflictRecord | null) => record === null
      || this.sameTaskIds(this.getRemoteTombstoneTaskIds(record.operationConflicts), receipt.taskIds);
    return matchesTaskIds(sources.indexedDb?.record ?? null)
      && matchesTaskIds(sources.fallback?.record ?? null)
      && (sources.indexedDb?.fullFingerprint ?? null) === receipt.indexedDbFingerprint
      && (sources.fallback?.fullFingerprint ?? null) === receipt.fallbackFingerprint;
  }

  canAcceptRemoteTombstone(conflict: ConflictItem): boolean {
    return conflict.remoteTombstoneTaskIds.length > 0
      && !!conflict.sourceFingerprint
      && !conflict.isResolving
      && this.isOnline()
      && this.hasCurrentTombstoneExport(conflict);
  }

  remoteTombstoneActionHint(conflict: ConflictItem): string {
    if (!this.hasCurrentTombstoneExport(conflict)) return '请先导出当前冲突原件';
    if (!conflict.sourceFingerprint) return '缺少可核对的冲突指纹';
    if (!this.isOnline()) return '联网后才能确认云端删除';
    return '仅移除云端已删除的任务；其他本地修改保持不变';
  }

  /**
   * 云端 tombstone 不允许原 ID 复活，也不能用整项目 remote 覆盖冒充解决。
   * 只调用精确任务 ID + 冲突指纹的窄契约；能力缺失时 fail-closed。
   */
  async acceptRemoteTombstone(conflict: ConflictItem): Promise<void> {
    if (!conflict.remoteTombstoneTaskIds.length) return;
    if (!this.hasCurrentTombstoneExport(conflict)) {
      this.toastService.warning('请先导出当前原件', '冲突证据已变化，需重新导出后才能确认云端删除。');
      return;
    }
    if (!(await this.verifyTombstoneExportReceipt(conflict))) {
      this.exportedTombstoneConflicts.update(current => {
        const next = new Map(current);
        next.delete(conflict.conflictKey);
        return next;
      });
      await this.loadConflicts();
      this.toastService.warning('导出许可已失效', '原始冲突证据已变化；请重新导出后再确认云端删除。');
      return;
    }
    if (!conflict.sourceFingerprint) {
      this.toastService.warning('无法确认冲突版本', '冲突与本地数据保持原样。');
      return;
    }
    if (!this.isOnline()) {
      this.toastService.warning('当前离线', '联网后才能确认云端删除；本地证据仍保留。');
      return;
    }
    if (this.activeResolutions.has(conflict.projectId)) return;
    const receipt = this.exportedTombstoneConflicts().get(conflict.conflictKey);
    if (!receipt) {
      this.toastService.warning('导出许可已失效', '请重新导出当前冲突原件。');
      return;
    }
    this.setResolving(conflict.projectId, true, 'remote');
    try {
      const resolved = await this.projectOps.resolveRemoteTombstoneConflict({
        projectId: conflict.projectId,
        taskIds: [...conflict.remoteTombstoneTaskIds],
        ownerUserId: this.authService.currentUserId() ?? undefined,
        conflictFingerprint: conflict.sourceFingerprint,
        targetPreimageDigest: receipt.preimageDigest,
      });
      await this.loadConflicts();
      if (this.showStructuredFailureIfAny(conflict.projectId)) return;
      if (!resolved || !this.conflictReadVerified || this.conflictItems().some(item => item.projectId === conflict.projectId)) {
        this.toastService.warning('云端删除尚未确认', '本地副本与操作证据仍保留。');
        return;
      }
      this.toastService.success('云端删除已确认', '仅移除了云端已删除的任务；其他本地修改保持不变。');
    } catch {
      this.toastService.error('未确认云端删除', '冲突与本地数据仍保留。');
    } finally {
      this.setResolving(conflict.projectId, false);
    }
  }

  /** 切换逐任务选择模式 */
  toggleSelectiveMode(projectId: string): void {
    this.conflictItems.update(items =>
      items.map(item => item.projectId === projectId && !item.hasStoredDecision && !item.isResolving
        ? { ...item, selectiveMode: !item.selectiveMode }
        : item
      )
    );
  }

  /** 接收逐任务选择变更 */
  onTaskSelectionChange(projectId: string, selections: TaskResolutionMap): void {
    this.conflictItems.update(items =>
      items.map(item => item.projectId === projectId && !item.hasStoredDecision && !item.isResolving
        ? { ...item, taskResolutions: selections }
        : item
      )
    );
  }

  /** 切换某个连接冲突组的保留侧。 */
  selectConnectionCandidate(projectId: string, groupKey: string, side: ConnectionResolutionChoice): void {
    this.conflictItems.update(items =>
      items.map(item => {
        if (item.projectId !== projectId || item.hasStoredDecision || item.isResolving) return item;
        const next = new Map(item.connectionResolutions ?? []);
        if (next.get(groupKey) === side) next.delete(groupKey);
        else next.set(groupKey, side);
        return { ...item, connectionResolutions: next };
      })
    );
  }

  connectionSelection(conflict: ConflictItem, groupKey: string): ConnectionResolutionChoice | undefined {
    return conflict.connectionResolutions?.get(groupKey);
  }

  /**
   * 应用系统自动解决建议
   * 将 auto/suggest 的推荐直接应用，manual 的保留用户已有选择
   */
  async applySelectiveResolution(conflict: ConflictItem): Promise<void> {
    if (!conflict.selectiveMode || conflict.hasStoredDecision || conflict.isResolving) return;
    if (!conflict.remoteSnapshotFresh) {
      this.toastService.warning('无法应用逐项选择', '当前云端快照不是本轮最新结果，请先重新同步。');
      return;
    }
    if (this.getPendingConflictSelections(conflict) > 0) {
      this.toastService.warning('还有未确认的冲突', `请先确认剩余 ${this.getPendingConflictSelections(conflict)} 项。`);
      return;
    }
    if ((conflict.taskResolutions?.size ?? 0) + (conflict.connectionResolutions?.size ?? 0) === 0) {
      this.toastService.warning('尚未选择', '请先为差异任务选择保留本地或云端。');
      return;
    }
    await this.applyConflictPlan(conflict, 'selective');
  }

  private async applyAutoResolutionPlan(conflict: ConflictItem): Promise<void> {
    await this.applyConflictPlan(conflict, 'auto');
  }

  private async applyConflictPlan(conflict: ConflictItem, mode: 'auto' | 'selective'): Promise<void> {
    if (this.activeResolutions.has(conflict.projectId)) return;
    if (!this.queueStorageReady()) {
      this.toastService.warning('本地队列待确认', '请先重新读取本地队列；现有记录与冲突证据仍保留。');
      return;
    }
    if ((conflict.contentAnalysis?.blockingIssues.length ?? 0) > 0) {
      this.toastService.warning(
        '无法应用冲突方案',
        '冲突实体 ID 无效或重复；请保留本地或云端版本，或重新同步后核对。',
      );
      return;
    }
    const hasTaskSelections = (conflict.taskResolutions?.size ?? 0) > 0;
    if (!conflict.autoReport && !(conflict.connectionConflictGroups?.length) && !(mode === 'selective' && hasTaskSelections)) return;
    if (conflict.hasStoredDecision || !conflict.remoteSnapshotFresh) {
      this.toastService.warning('建议暂不可直接应用', '当前云端快照不是本轮最新结果，请先重新同步或逐项确认后再处理');
      return;
    }
    this.setResolving(conflict.projectId, true, 'plan');
    try {
      if (!(await this.ensureAutoResolutionConflictIsCurrent(conflict))) return;
      const stored = await this.conflictStorage.getConflict(conflict.projectId);
      if (stored?.localHandoff) { await this.continueStoredDecision(conflict.projectId); return; }
      const plan = this.buildResolutionPlan(conflict);
      const resolved = await this.projectOps.resolveConflictWithPlan(
        conflict.projectId,
        plan,
        {
          backgroundPersist: false,
          expectedResolutionFingerprint: conflict.resolutionFingerprint,
        },
      );
      await this.loadConflicts();

      if (this.showStructuredFailureIfAny(conflict.projectId)) return;
      if (!resolved || !this.conflictReadVerified || this.conflictItems().some(item => item.projectId === conflict.projectId)) {
        this.toastService.warning('冲突仍待处理', '云端尚未确认解决结果；本地冲突和操作证据已保留。');
        return;
      }

      this.toastService.success('冲突已处理', mode === 'selective' ? '逐项选择已确认并归档' : '结果已确认并归档');
    } catch {
      this.toastService.error('错误', '应用逐项选择时发生意外错误');
    } finally {
      this.setResolving(conflict.projectId, false);
    }
  }

  async applyAutoResolution(conflict: ConflictItem): Promise<void> {
    await this.applyAutoResolutionPlan(conflict);
  }

  /** Settle an exact zero-difference conflict by re-reading cloud parity and retaining its evidence. */
  async confirmAlignedResolution(conflict: ConflictItem): Promise<void> {
    if (!this.canConfirmAlignedResolution(conflict) || this.activeResolutions.has(conflict.projectId)) return;
    this.setResolving(conflict.projectId, true, 'aligned');
    try {
      const resolved = await this.projectOps.confirmAlignedConflict(conflict.projectId, {
        expectedResolutionFingerprint: conflict.resolutionFingerprint,
      });
      await this.loadConflicts();
      if (!resolved || !this.conflictReadVerified
        || this.conflictItems().some(item => item.projectId === conflict.projectId)) {
        this.toastService.warning(
          '尚不能确认一致',
          '最新云端或本地内容已变化；原冲突、操作记录与双方快照均已保留，请重新核对。',
        );
        return;
      }
      this.toastService.success('已确认一致并归档', '原冲突与操作证据仍可导出。');
    } catch {
      this.toastService.error('确认一致失败', '原冲突与操作证据已保留，请稍后重试。');
    } finally {
      this.setResolving(conflict.projectId, false);
    }
  }

  private storedConflictMatchesItemDecision(
    record: ConflictRecord | null,
    item: ConflictItem,
  ): boolean {
    if (item.resolutionFingerprint) {
      return doesStoredConflictMatchResolutionFingerprint(record, item.resolutionFingerprint);
    }
    return !!item.sourceFingerprint
      && doesStoredConflictMatchFingerprint(record, item.sourceFingerprint);
  }

  private async ensureAutoResolutionConflictIsCurrent(conflict: ConflictItem): Promise<boolean> {
    if (!conflict.sourceFingerprint && !conflict.resolutionFingerprint) {
      return true;
    }

    const latestConflict = await this.conflictStorage.getConflict(conflict.projectId);
    const sameDecisionBasis = this.storedConflictMatchesItemDecision(latestConflict, conflict);
    if (!latestConflict || latestConflict.remoteSnapshotFresh !== true || !sameDecisionBasis) {
      await this.loadConflicts();
      this.toastService.warning(
        '冲突已更新',
        '冲突数据已变化，已刷新列表，请基于最新状态重新应用系统建议',
      );
      return false;
    }

    return true;
  }

  async resolveKeepBoth(projectId: string): Promise<void> {
    if (!this.queueStorageReady()) {
      this.toastService.warning('本地队列待确认', '请先重新读取本地队列；现有记录与冲突证据仍保留。');
      return;
    }
    const conflict = this.conflictItems().find(item => item.projectId === projectId);
    if ((conflict?.contentAnalysis?.blockingIssues.length ?? 0) > 0) {
      this.toastService.warning(
        '无法安全合并',
        '冲突实体 ID 无效或重复；请保留本地或云端版本，或重新同步后核对。',
      );
      return;
    }
    return this.runConflictAction(projectId, 'merge');
  }

  async resumeConflictResolution(projectId: string): Promise<void> {
    return this.runConflictAction(projectId, 'resume');
  }

  private async resolveConflictWithStrategy(projectId: string, strategy: 'local' | 'remote'): Promise<void> {
    return this.runConflictAction(projectId, strategy);
  }

  private async runConflictAction(projectId: string, action: Exclude<ConflictAction, 'plan' | 'aligned'>): Promise<void> {
    if (this.activeResolutions.has(projectId)) return;
    if (!this.queueStorageReady()) {
      this.toastService.warning('本地队列待确认', '请先重新读取本地队列；现有记录与冲突证据仍保留。');
      return;
    }
    this.setResolving(projectId, true, action);
    try {
      const conflict = await this.conflictStorage.getConflict(projectId);
      if (!conflict) { await this.loadConflicts(); this.toastService.warning('冲突已变化', '请核对刷新后的状态'); return; }
      if (conflict.localHandoff) { await this.continueStoredDecision(projectId); return; }
      if (action === 'resume') { await this.loadConflicts(); return; }
      const acceptsRemoteTombstone = action === 'remote'
        && this.getRemoteTombstoneTaskIds(conflict.operationConflicts).length > 0;
      const resolved = await this.projectOps.resolveConflict(projectId, action, { backgroundPersist: false });
      await this.loadConflicts();
      if (this.showStructuredFailureIfAny(projectId)) return;
      if (!resolved || !this.conflictReadVerified || this.conflictItems().some(item => item.projectId === projectId)) {
        this.toastService.warning('冲突仍待处理', '尚未完成；原选择和操作证据已保留。');
        return;
      }
      this.toastService.success(
        acceptsRemoteTombstone ? '云端删除已确认' : '冲突已处理',
        acceptsRemoteTombstone ? '本地对应项已按云端删除处理。' : '结果已确认并归档',
      );
    } catch {
      this.toastService.error('错误', '解决冲突时发生意外错误');
    } finally {
      this.setResolving(projectId, false);
    }
  }

  private async continueStoredDecision(projectId: string): Promise<void> {
    this.setResolving(projectId, true, 'resume');
    const completed = await this.projectOps.resumeConflictResolution(projectId);
    await this.loadConflicts();
    if (completed && this.conflictReadVerified && !this.conflictItems().some(item => item.projectId === projectId)) {
      this.toastService.success('原决策已完成', '结果已确认并归档');
    } else {
      this.toastService.warning('原决策尚未完成', '已保留原选择；本次未提交新选择。');
    }
  }

  /** 有结构化失败时展示对应状态块并返回 true，避免落入通用 catch 文案。 */
  private showStructuredFailureIfAny(projectId: string): boolean {
    return this.conflictItems().some(item =>
      item.projectId === projectId && !!item.mergeFailure);
  }

  getMergeFailureCandidates(failure: ConflictResolutionFailureView): Array<{ endpoint: string; ids: string[] }> {
    const groups = new Map<string, string[]>();
    for (const issue of failure.issues) {
      if (issue['code'] !== 'connection-endpoint-identity-conflict') continue;
      const endpoint = `${String(issue['source'])} → ${String(issue['target'])}`;
      const ids = Array.isArray(issue['candidateIds']) ? issue['candidateIds'].map(String) : [];
      groups.set(endpoint, ids);
    }
    return [...groups].map(([endpoint, ids]) => ({ endpoint, ids }));
  }

  /**
   * 只读导出冲突原件：先绑定 owner/fence/session 与全量指纹，导出后再核对同一 token；
   * 任一步漂移即放弃下载，冲突始终保留。
   */
  async exportConflictEvidence(projectId: string): Promise<void> {
    if (this.activeResolutions.has(projectId) || this.exportingEvidence.has(projectId)) return;
    this.exportingEvidence.add(projectId);
    try {
      const ownerUserId = this.authService.currentUserId();
      if (!ownerUserId) {
        this.toastService.error('未导出', '当前没有可绑定的账号；冲突仍保留。');
        return;
      }
      let authFence: string;
      try {
        authFence = this.authService.captureAuthIdentityFence();
      } catch {
        this.toastService.error('未导出', '账号身份无法确认；冲突仍保留。');
        return;
      }
      const sessionGeneration = this.userSession.getCurrentSessionGeneration();
      const isCurrent = (): boolean => this.authService.currentUserId() === ownerUserId
        && this.authService.captureAuthIdentityFence() === authFence
        && this.userSession.getCurrentSessionGeneration() === sessionGeneration;

      if (!isCurrent()) {
        this.toastService.error('未导出', '冲突已变化；冲突仍保留。');
        return;
      }

      const exportConflict = this.conflictItems().find(item => item.projectId === projectId);
      const preimageBefore = exportConflict ? this.currentTombstonePreimage(exportConflict) : null;
      if (exportConflict?.remoteTombstoneTaskIds.length && !preimageBefore) {
        this.toastService.error('未导出', '当前本地删除前映像无法读取；冲突仍保留。');
        return;
      }
      const firstRead = await this.conflictStorage.readConflictEvidenceForExport(projectId, {
        ownerUserId, authFence,
      });
      if (firstRead.status === 'fallback-ambiguous') {
        this.toastService.error('未导出', '存在多份同账号冲突原件，无法完整导出；原件未改动，冲突仍保留。');
        return;
      }
      if (firstRead.status !== 'captured') {
        this.toastService.error('未导出', '无法读取冲突原件；冲突仍保留。');
        return;
      }
      const preimageAfterRead = exportConflict ? this.currentTombstonePreimage(exportConflict) : null;
      if ((preimageBefore?.digest ?? null) !== (preimageAfterRead?.digest ?? null)) {
        this.toastService.error('未导出', '导出期间本地删除前映像已变化；冲突仍保留。');
        return;
      }
      const sources = toConflictEvidenceSources(firstRead);
      const failure = exportConflict?.mergeFailure ?? null;
      const exportPackage = await buildConflictEvidenceExport({
        projectId,
        ownerUserId,
        authFenceDigest: await sha256Hex(authFence),
        sessionGeneration,
        exportedAt: new Date().toISOString(),
        sources,
        mergeFailure: failure,
      });

      const secondRead = await this.conflictStorage.readConflictEvidenceForExport(projectId, {
        ownerUserId, authFence,
      });
      if (secondRead.status === 'fallback-ambiguous') {
        this.toastService.error('未导出', '存在多份同账号冲突原件，无法完整导出；原件未改动，冲突仍保留。');
        return;
      }
      if (secondRead.status !== 'captured' || !isCurrent()) {
        this.toastService.error('未导出', '导出期间冲突或账号发生变化；冲突仍保留。');
        return;
      }
      const secondSources = toConflictEvidenceSources(secondRead);
      const preimageAfterSecondRead = exportConflict ? this.currentTombstonePreimage(exportConflict) : null;
      if (secondSources.indexedDb?.fullFingerprint !== sources.indexedDb?.fullFingerprint
        || secondSources.fallback?.fullFingerprint !== sources.fallback?.fullFingerprint
        || (preimageBefore?.digest ?? null) !== (preimageAfterSecondRead?.digest ?? null)) {
        this.toastService.error('未导出', '导出期间冲突原件或本地删除前映像发生变化；冲突仍保留。');
        return;
      }

      const downloadable = preimageBefore
        ? { ...exportPackage, currentLocalTombstonePreimage: preimageBefore }
        : exportPackage;
      this.downloadJson(downloadable, `nanoflow-conflict-evidence-${projectId}.json`);
      const exportedConflict = this.conflictItems().find(item => item.projectId === projectId);
      const exportedPermit = exportedConflict ? this.tombstoneExportPermitKey(exportedConflict) : null;
      if (exportedConflict && exportedPermit && preimageBefore) {
        this.exportedTombstoneConflicts.update(current => new Map(current).set(exportedConflict.conflictKey, {
          sourceKey: exportedPermit,
          taskIds: [...exportedConflict.remoteTombstoneTaskIds].sort(),
          preimageDigest: preimageBefore!.digest,
          indexedDbFingerprint: sources.indexedDb?.fullFingerprint ?? null,
          fallbackFingerprint: sources.fallback?.fullFingerprint ?? null,
        }));
      }
      this.toastService.success('冲突原件已导出', '导出不可直接恢复；冲突仍保留。');
    } catch {
      this.toastService.error('未导出', '导出失败；冲突仍保留。');
    } finally {
      this.exportingEvidence.delete(projectId);
    }
  }

  private downloadJson(value: unknown, filename: string): void {
    const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private setResolving(projectId: string, isResolving: boolean, activeResolution: ConflictAction | null = null): void {
    if (isResolving && activeResolution) this.activeResolutions.set(projectId, activeResolution);
    else this.activeResolutions.delete(projectId);
    this.conflictItems.update(items =>
      items.map(item => item.projectId === projectId ? { ...item, isResolving, activeResolution } : item)
    );
  }

  getActiveResolutionLabel(conflict: ConflictItem): string {
    switch (conflict.activeResolution) {
      case 'resume': return '正在继续原选择';
      case 'local':
        return '正在使用本地结果覆盖云端…';
      case 'remote':
        return conflict.remoteTombstoneTaskIds.length > 0
          ? '正在确认云端删除…'
          : '正在使用云端结果覆盖本地…';
      case 'merge':
        return '正在合并两边修改…';
      case 'plan':
        return '正在按系统建议逐任务处理…';
      case 'aligned':
        return '正在复核云端一致性并归档…';
      default:
        return '正在处理冲突…';
    }
  }

  canApplySuggestedResolution(conflict: ConflictItem): boolean {
    if (!this.queueStorageReady() || conflict.hasStoredDecision || !conflict.remoteSnapshotFresh
      || (conflict.contentAnalysis?.blockingIssues.length ?? 0) > 0) {
      return false;
    }

    const hasTaskChoices = (!!conflict.autoReport && conflict.autoReport.recommendations.length > 0)
      || (conflict.taskResolutions?.size ?? 0) > 0;
    const hasConnectionChoices = (conflict.connectionConflictGroups?.length ?? 0) > 0;
    return (hasTaskChoices || hasConnectionChoices)
      && this.getPendingManualSelections(conflict) === 0
      && this.getPendingUncoveredTaskIds(conflict).length === 0
      && this.getPendingConnectionSelections(conflict) === 0;
  }

  getSuggestedResolutionLabel(conflict: ConflictItem): string {
    const userSelectionCount = (conflict.taskResolutions?.size ?? 0)
      + (conflict.connectionResolutions?.size ?? 0);
    return userSelectionCount > 0 ? `应用系统建议与 ${userSelectionCount} 项选择` : '应用系统建议';
  }

  getSuggestedResolutionSummary(conflict: ConflictItem): string {
    if (conflict.hasStoredDecision || !conflict.remoteSnapshotFresh) {
      return '当前展示的云端快照不是本轮冲突中的最新结果，系统建议仅供参考；请先重新同步或逐项确认。';
    }

    const manualPending = this.getPendingManualSelections(conflict);
    const uncoveredPending = this.getPendingUncoveredTaskIds(conflict).length;
    const connectionPending = this.getPendingConnectionSelections(conflict);
    const userSelectionCount = (conflict.taskResolutions?.size ?? 0)
      + (conflict.connectionResolutions?.size ?? 0);
    if (manualPending > 0 || uncoveredPending > 0 || connectionPending > 0) {
      return `仍有 ${manualPending + uncoveredPending + connectionPending} 项冲突需要您确认。`;
    }

    if (userSelectionCount > 0) {
      return `将优先采用您的 ${userSelectionCount} 项明确选择，其余项目按现有方案处理。`;
    }

    return conflict.autoReport?.recommendations.length
      ? '系统已完成逐任务判断，应用后会按任务分别保留本地或云端版本。'
      : '连接冲突需要明确选择本地或云端后应用。';
  }

  private getPendingManualSelections(conflict: ConflictItem): number {
    const report = conflict.autoReport;
    if (!report) {
      return 0;
    }

    const selections = conflict.taskResolutions ?? new Map<string, 'local' | 'remote'>();
    return report.recommendations.filter(rec => rec.confidence === 'manual' && !selections.has(rec.taskId)).length;
  }

  private getPendingUncoveredTaskIds(conflict: ConflictItem): string[] {
    const tombstoneIds = new Set(conflict.remoteTombstoneTaskIds);
    const recommendedIds = new Set(
      (conflict.autoReport?.recommendations ?? []).map(recommendation => recommendation.taskId),
    );
    const selections = conflict.taskResolutions ?? new Map<string, 'local' | 'remote'>();
    return getSelectableConflictTaskIds(conflict.localTasks, conflict.remoteTasks)
      .filter(id => !tombstoneIds.has(id) && !recommendedIds.has(id) && !selections.has(id));
  }

  private getPendingConnectionSelections(conflict: ConflictItem): number {
    return pendingConnectionGroups(
      conflict.connectionConflictGroups ?? [],
      conflict.connectionResolutions,
    );
  }

  getPendingConflictSelections(conflict: ConflictItem): number {
    const choices = conflict.taskResolutions ?? new Map<string, 'local' | 'remote'>();
    const tombstoneIds = new Set(conflict.remoteTombstoneTaskIds);
    const pendingTasks = getSelectableConflictTaskIds(conflict.localTasks, conflict.remoteTasks)
      .filter(id => !tombstoneIds.has(id) && !choices.has(id)).length;
    return pendingTasks + this.getPendingConnectionSelections(conflict);
  }

  getSelectiveSelectionSummary(conflict: ConflictItem): string {
    const selected = (conflict.taskResolutions?.size ?? 0) + (conflict.connectionResolutions?.size ?? 0);
    const pending = this.getPendingConflictSelections(conflict);
    return selected > 0 ? `已选 ${selected} 项${pending > 0 ? ` · 待确认 ${pending} 项` : ''}` : '尚未选择';
  }

  alignmentBlockers(conflict: ConflictItem): string[] {
    const blockers: string[] = [];
    if (!this.actionQueueStorageReady()) {
      blockers.push('本地操作队列尚未确认');
    }
    if (!this.retryQueueProjectionReady()) {
      blockers.push('本地重试队列尚未确认');
    }
    if (!conflict.remoteSnapshotFresh) {
      blockers.push('云端快照已过期，需重新读取云端');
    }
    if (conflict.hasPendingTaskDeletes) {
      blockers.push('仍有待删除任务意图，不能按一致归档');
    }
    const pendingActions = this.pendingProjectActionItems(conflict);
    if (pendingActions.length > 0) {
      blockers.push(`还有 ${pendingActions.length} 项本地更改等待同步`);
    }
    const pendingRetries = this.pendingProjectRetryItems(conflict);
    if (pendingRetries.length > 0) {
      blockers.push(`还有 ${pendingRetries.length} 项更改等待重试`);
    }
    const analysis = conflict.contentAnalysis;
    if (analysis) {
      if (analysis.blockingIssues.length > 0) blockers.push('任务或关联信息需要核对，请保留恢复包后处理');
      if (analysis.projectDiffs.length > 0) {
        blockers.push(`项目信息仍有 ${analysis.projectDiffs.length} 项差异`);
      }
      if (analysis.taskDiffs.length > 0) {
        blockers.push(`任务内容仍有 ${analysis.taskDiffs.length} 项差异`);
      }
      if (analysis.connectionDiffs.length > 0) {
        blockers.push(`连接内容仍有 ${analysis.connectionDiffs.length} 项差异`);
      }
    }
    if (conflict.remoteTombstoneTaskIds.length > 0) {
      blockers.push('云端已删除的任务尚待确认');
    }
    return blockers;
  }

  private canConfirmAlignedResolutionWithBlockers(
    conflict: ConflictItem,
    blockers: readonly string[],
  ): boolean {
    return conflict.alignedProjectContent
      && conflict.remoteSnapshotFresh
      && !conflict.hasPendingTaskDeletes
      && !conflict.hasStoredDecision
      && !conflict.isResolving
      && !conflict.isOrphan
      && !conflict.mergeFailure
      && conflict.remoteTombstoneTaskIds.length === 0
      && this.taskChoiceCount(conflict) === 0
      && (conflict.connectionConflictGroups?.length ?? 0) === 0
      && blockers.length === 0;
  }

  canConfirmAlignedResolution(conflict: ConflictItem): boolean {
    return this.canConfirmAlignedResolutionWithBlockers(conflict, this.alignmentBlockers(conflict));
  }

  canShowSelectiveFooter(conflict: ConflictItem): boolean {
    return this.queueStorageReady()
      && conflict.remoteSnapshotFresh
      && !conflict.hasStoredDecision
      && !conflict.isOrphan
      && !conflict.mergeFailure
      && conflict.remoteTombstoneTaskIds.length === 0
      && (this.taskChoiceCount(conflict) > 0 || (conflict.connectionConflictGroups?.length ?? 0) > 0);
  }

  canShowAlignedPendingSyncFooter(conflict: ConflictItem): boolean {
    return this.queueStorageReady()
      && conflict.alignedProjectContent
      && conflict.remoteSnapshotFresh
      && conflict.contentAnalysis?.aligned === true
      && !conflict.hasStoredDecision
      && !conflict.isOrphan
      && !conflict.mergeFailure
      && conflict.remoteTombstoneTaskIds.length === 0
      && !this.canShowSelectiveFooter(conflict)
      && (this.pendingProjectActionCount(conflict) > 0 || this.hasPendingProjectRetry(conflict));
  }

  canShowWholeProjectFooter(conflict: ConflictItem): boolean {
    const blockers = this.alignmentBlockers(conflict);
    return this.queueStorageReady()
      && !this.canShowAlignedPendingSyncFooter(conflict)
      && conflict.remoteSnapshotFresh
      && !conflict.hasStoredDecision
      && !conflict.isOrphan
      && !conflict.mergeFailure
      && conflict.remoteTombstoneTaskIds.length === 0
      && !this.canShowSelectiveFooter(conflict)
      && !this.canConfirmAlignedResolutionWithBlockers(conflict, blockers)
      && blockers.length > 0;
  }

  canApplySelectiveResolution(conflict: ConflictItem): boolean {
    return this.queueStorageReady()
      && conflict.remoteTombstoneTaskIds.length === 0
      && !!conflict.selectiveMode
      && !conflict.hasStoredDecision
      && !conflict.isResolving
      && conflict.remoteSnapshotFresh
      && (conflict.contentAnalysis?.blockingIssues.length ?? 0) === 0
      && this.getPendingConflictSelections(conflict) === 0
      && ((conflict.taskResolutions?.size ?? 0) + (conflict.connectionResolutions?.size ?? 0) > 0);
  }

  private buildResolutionPlan(conflict: ConflictItem): ConflictResolutionPlan {
    const taskChoices: Record<string, TaskResolutionChoice> = {};
    const selections = conflict.taskResolutions ?? new Map<string, 'local' | 'remote'>();

    for (const recommendation of conflict.autoReport?.recommendations ?? []) {
      const userChoice = selections.get(recommendation.taskId);
      if (userChoice) {
        taskChoices[recommendation.taskId] = userChoice;
        continue;
      }

      taskChoices[recommendation.taskId] = recommendation.recommendation === 'remote' ? 'remote' : 'local';
    }

    // 逐项选择可能包含没有系统推荐的差异任务；不能因为不在 recommendations 里就丢掉用户选择。
    for (const [taskId, choice] of selections) {
      taskChoices[taskId] = choice;
    }

    const connectionChoices = buildConnectionChoices(
      conflict.connectionConflictGroups ?? [],
      conflict.connectionResolutions,
    );
    return {
      taskChoices,
      connectionChoices,
      appliedBy: selections.size === 0 && !(conflict.connectionResolutions?.size) ? 'system' : 'mixed',
    };
  }


}
