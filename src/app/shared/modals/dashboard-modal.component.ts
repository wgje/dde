import { Component, inject, Output, EventEmitter, computed, signal, OnInit, ChangeDetectionStrategy, input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActionQueueService } from '../../../services/action-queue.service';
import type { DeadLetterItem } from '../../../services/action-queue.types';
import { SyncStateService } from '../../core/services/sync/sync-state.service';
import { RetryQueueService } from '../../core/services/sync/retry-queue.service';
import type {
  LegacyRetryReviewItem,
  LegacyReviewRecoveryBlocker,
  LegacyReviewRecoveryPlan,
} from '../../core/services/sync/retry-queue.types';
import { AuthService } from '../../../services/auth.service';
import { adaptDataSafetyExport } from '../../../services/data-safety-export-evidence';
import { serializeRawEvidence } from '../../../services/data-safety-evidence-json';
import { isPreservedRemoteFocusConflict } from '../../../services/focus-conflict-archive.helpers';
import { ConflictStorageService, ConflictRecord } from '../../../services/conflict-storage.service';
import { ProjectOperationService } from '../../../services/project-operation.service';
import type { ConflictResolutionFailureView } from '../../../services/project-operation-conflict.types';
import { UserSessionService } from '../../../services/user-session.service';
import {
  buildConflictEvidenceExport,
  sha256Hex,
  toConflictEvidenceSources,
} from '../../../services/conflict-evidence-export';
import { ToastService } from '../../../services/toast.service';
import { SyncCoordinatorService } from '../../../services/sync-coordinator.service';
import { ConflictAutoResolverService, AutoResolutionReport } from '../../../services/conflict-auto-resolver.service';
import { type ConnectionResolutionChoice, type ConflictFieldEvidence, type ConflictResolutionPlan, type TaskResolutionChoice } from '../../../services/conflict-resolution.types';
import {
  captureConflictFingerprint,
  doesStoredConflictMatchFingerprint,
  type ConflictFingerprint,
} from '../../../services/project-operation-conflict-fingerprint';
import type { Connection, Project, Task } from '../../../models';
import { ConflictTaskDiffComponent, getSelectableConflictTaskIds, TaskResolutionMap } from '../components/conflict-task-diff.component';
import { ProjectStore } from '../../core/state/stores';
import { ProjectStateService } from '../../../services/project-state.service';
import { LoggerService } from '../../../services/logger.service';
import { DisasterBackupService } from '../../../services/disaster-backup.service';

type TabKey = 'status' | 'conflicts' | 'queue';
type ConflictAction = 'local' | 'remote' | 'merge' | 'plan' | 'resume';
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
  hasLatestRemoteSnapshot: boolean;
  message: string;
  operationId?: string;
  conflictedAt: string;
  snapshotNote: string;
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
  /** 当前 UI 条目对应的持久化冲突指纹，防止旧建议应用到新冲突 */
  sourceFingerprint?: ConflictFingerprint;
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
  readonly isExportingSafetyPackage = signal(false);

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

  taskChoiceCount(conflict: ConflictItem): number {
    return getSelectableConflictTaskIds(conflict.localTasks, conflict.remoteTasks).length;
  }

  selectedTaskCount(conflict: ConflictItem): number {
    return getSelectableConflictTaskIds(conflict.localTasks, conflict.remoteTasks)
      .filter(id => conflict.taskResolutions?.has(id)).length;
  }

  conflictChoiceCount(conflict: ConflictItem): number {
    return this.taskChoiceCount(conflict) + (conflict.connectionConflictGroups?.length ?? 0);
  }

  selectedConflictChoiceCount(conflict: ConflictItem): number {
    const selectedConnections = (conflict.connectionConflictGroups?.length ?? 0)
      - this.getPendingConnectionSelections(conflict);
    return this.selectedTaskCount(conflict) + Math.max(0, selectedConnections);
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
  readonly pendingCount = this.actionQueue.queueSize;
  readonly deadLetterCount = this.actionQueue.deadLetterSize;
  readonly deadLetters = this.actionQueue.deadLetterQueue;
  readonly preservedRemoteFocusConflictCount = computed(() =>
    this.deadLetters().filter(item => this.isPreservedRemoteFocusConflict(item)).length
  );
  /**
   * 死信视图统一计数投影：保留证据不冒充可操作失败，但列表与清理守卫仍使用 total。
   */
  readonly actionQueueDeadLetterCounts = computed(() => {
    const total = Math.max(this.deadLetterCount(), this.deadLetters().length);
    const preserved = Math.min(
      this.preservedRemoteFocusConflictCount(),
      this.deadLetters().length,
      total,
    );
    return {
      total,
      preserved,
      actionable: Math.max(0, total - preserved),
    };
  });
  readonly totalDeadLetterCount = computed(() => this.actionQueueDeadLetterCounts().total);
  readonly actionableDeadLetterCount = computed(() => this.actionQueueDeadLetterCounts().actionable);
  readonly hasPreservedRemoteFocusConflict = computed(() =>
    this.preservedRemoteFocusConflictCount() > 0
  );
  /** 旧版离线队列不会自动重放；必须让用户看到它，而不是把“立即同步”当成能清空一切。 */
  readonly legacyReviewCount = computed(() => {
    const value = this.retryQueue.legacyReviewCount;
    return typeof value === 'function' ? value.call(this.retryQueue) : 0;
  });
  readonly unknownOwnerLegacyReview = signal(false);
  /** Actionable, owner-scoped legacy review rows. Never claim unknown-owner material. */
  readonly legacyReviewEntries = signal<Array<{ review: LegacyRetryReviewItem; plan: LegacyReviewRecoveryPlan | null }>>([]);
  readonly legacyReviewBusyId = signal<string | null>(null);
  readonly legacyReviewError = signal<string | null>(null);
  readonly legacyLocalWinsConfirmed = signal<ReadonlySet<string>>(new Set());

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
    this.totalDeadLetterCount() > 0
    || this.pendingCount() > 0
    || this.legacyReviewCount() > 0
    || this.unknownOwnerLegacyReview()
    || !!this.syncError()
    || this.isCloudSyncPaused()
    || this.offlineMode()
    || this.conflictCount() > 0
  );

  readonly detailedStatus = computed(() => {
    if (this.isSyncing()) return '正在同步数据...';
    if (this.actionableDeadLetterCount() > 0) return `${this.actionableDeadLetterCount()} 个操作失败`;
    if (this.pendingCount() > 0) return `${this.pendingCount()} 个操作待同步`;
    if (!this.isOnline()) return '离线模式 - 数据保存在本地';
    if (this.isCloudSyncPaused()) {
      return this.cloudSyncPausedReason() === 'refresh-failed'
        ? '本地数据可用 - 重新登录后继续云同步'
        : '本地数据可用 - 登录后继续云同步';
    }
    if (this.offlineMode()) return '连接中断 - 恢复后自动同步';
    if (this.syncError()) return '同步错误';
    if (this.preservedRemoteFocusConflictCount() > 0) return '保留证据待核对';
    if (!this.isLoggedIn()) return '数据保存在本地 - 登录后可同步到云端';
    return '数据已保存到云端';
  });

  async retryAll(): Promise<void> {
    if (this.isRetrying() || this.isProcessing()) return;
    this.isRetrying.set(true);
    try {
      if (!await this.confirmCloudReachabilityForManualRetry()) {
        this.toastService.warning('网络尚未恢复', '原操作和冲突证据仍保留，连接恢复后可再次同步。');
        return;
      }
      await this.retryQueue.processQueue(undefined, true);
      await this.actionQueue.processQueue();
      await this.loadConflicts();
      this.refreshLegacyReviewState();
      const reviewCount = this.legacyReviewCount();
      const unknownReview = this.unknownOwnerLegacyReview();
      const pending = this.pendingCount() + (this.syncService.syncState().pendingCount ?? 0);
      const { actionable, preserved } = this.actionQueueDeadLetterCounts();
      const retainedSummary = [
        actionable > 0 ? `${actionable} 个失败操作` : '',
        preserved > 0 ? `${preserved} 个待核对专注快照` : '',
        reviewCount > 0 ? `${reviewCount} 个待核对记录` : '',
      ].filter(Boolean).join('，');
      if (actionable > 0 || preserved > 0 || reviewCount > 0 || unknownReview || pending > 0 || this.hasIssues()) {
        this.toastService.warning('同步仍需核对', `本地数据仍保留：${retainedSummary || '当前队列材料'}${unknownReview ? '；另有未归属材料（未自动认领）' : ''}。请先导出完整队列备份；本次不确认全部同步成功。`);
      } else {
        this.toastService.warning('同步检查已结束', '当前未显示待处理操作；这不确认历史写入全部成功，请核对关键数据。');
      }
    } catch {
      this.toastService.error('同步失败', '部分操作同步失败，请稍后重试');
    } finally {
      this.isRetrying.set(false);
    }
  }

  private async confirmCloudReachabilityForManualRetry(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    return await this.syncCoordinator.probeCloudReachability?.() ?? true;
  }

  /** 与侧栏保留快照判定一致；这里也守卫方法，不能只依赖 disabled 按钮。 */
  isPreservedRemoteFocusConflict(item: DeadLetterItem): boolean {
    return isPreservedRemoteFocusConflict(item);
  }

  async retryDeadLetter(itemId: string, observed?: DeadLetterItem): Promise<void> {
    const item = this.deadLetters().find(candidate => candidate.action.id === itemId);
    if (!item || this.isPreservedRemoteFocusConflict(item)) return;
    try {
      if (!await this.actionQueue.retryDeadLetter(itemId, observed ?? item)) {
        this.toastService.warning('未能重试', '失败记录已保留');
      }
    } catch {
      this.toastService.warning('未能重试', '失败记录已保留');
    }
  }

  dismissDeadLetter(itemId: string, observed?: DeadLetterItem): void {
    const item = this.deadLetters().find(candidate => candidate.action.id === itemId);
    if (!item || this.isPreservedRemoteFocusConflict(item)) return;
    this.actionQueue.dismissDeadLetter(itemId, observed ?? item);
  }

  async exportSafetyPackage(): Promise<void> {
    if (this.isExportingSafetyPackage()) return;
    this.isExportingSafetyPackage.set(true);
    try {
      const projects = this.projectState.getProjectsWithCurrentData();
      const result = await adaptDataSafetyExport({
        strict: () => this.disasterBackup.buildLocalBlob(projects, {
          autoBackupEnabled: false,
          autoBackupIntervalMs: 0,
        }).then(value => ({ value, deferredCloudUserState: value.deferredCloudUserState })),
        readEvidence: (_error, context) => this.disasterBackup.readRawExportEvidence(() => this.projectState.getProjectsWithCurrentData(), context),
        ownerUserId: () => this.authService.currentUserId(),
        authFence: () => this.authService.captureAuthIdentityFence(),
      });

      if (result.kind === 'raw-evidence') {
        this.downloadBlob(
          new Blob([serializeRawEvidence(result.evidence).text], { type: 'application/json' }),
          `nanoflow-export-evidence-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`,
        );
        this.toastService.warning('原始证据已导出；不可直接恢复', '连接 identityVersion 无法校验，已保留原始项目、任务、连接与本地队列证据。');
        return;
      }

      this.downloadBlob(
        result.value.blob,
        `nanoflow-full-recovery-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`,
      );
      if (result.deferredCloudUserState) {
        this.toastService.warning('完整恢复包已导出', '云端用户状态本次未完整读取，包内 coverage 会标明该限制。');
      } else {
        this.toastService.success('完整恢复包已导出', '待核对记录、冲突证据与本地恢复材料已包含。');
      }
    } catch (error) {
      this.logger.warn('导出完整恢复包失败', String(error));
      this.toastService.error('完整恢复包导出失败', '本地队列与核对记录仍保留，请重试并检查浏览器存储。');
    } finally {
      this.isExportingSafetyPackage.set(false);
    }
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
    if (this.hasPreservedRemoteFocusConflict()) return;
    this.actionQueue.clearDeadLetterQueue();
    // Durable removal is asynchronous; the queue view confirms its result.
  }

  async resyncProject(): Promise<void> {
    if (this.isResyncing()) return;
    if (!this.isOnline()) {
      this.toastService.warning('当前离线', '本地更改已保存；联网后会自动同步。');
      return;
    }
    this.isResyncing.set(true);
    try {
      const result = await this.syncCoordinator.resyncActiveProject();
      await this.loadConflicts();
      this.refreshLegacyReviewState();
      if (!result.success) {
        this.toastService.error('同步失败', result.message);
        return;
      }

      const { actionable, preserved } = this.actionQueueDeadLetterCounts();
      const pending = this.pendingCount() + actionable;
      if (result.conflictDetected || this.conflictItems().length > 0 || this.conflictCount() > 0) {
        this.toastService.warning('云端状态已刷新', result.message, { duration: 5000 });
        return;
      }
      if (pending > 0 || preserved > 0 || this.legacyReviewCount() > 0 || this.unknownOwnerLegacyReview()) {
        const retained = [
          pending > 0 ? `${pending} 个本地操作待同步` : '',
          preserved > 0 ? `${preserved} 个待核对专注快照` : '',
          this.legacyReviewCount() > 0 ? `${this.legacyReviewCount()} 个旧版记录待核对` : '',
        ].filter(Boolean).join('，');
        this.toastService.warning(
          '云端状态已刷新，本地仍有保留项',
          `${retained}。请先导出恢复包再核对。`,
          { duration: 6000 },
        );
        return;
      }

      this.toastService.success('同步完成', result.message);
    } catch {
      this.toastService.error('同步错误', '重新同步时发生意外错误');
    } finally {
      this.isResyncing.set(false);
    }
  }

  getActionLabel(action: { type: string; entityType: string; entityId: string }): string {
    const typeLabels: Record<string, string> = { create: '创建', update: '更新', delete: '删除' };
    const entityLabels: Record<string, string> = { project: '项目', task: '任务', preference: '设置' };
    return `${typeLabels[action.type] || action.type} ${entityLabels[action.entityType] || action.entityType}`;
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

  private refreshLegacyReviewState(): void {
    this.unknownOwnerLegacyReview.set(this.retryQueue.hasUnknownOwnerLegacyReview?.() ?? false);
    const reviews = this.retryQueue.getLegacyReviewItems?.() ?? [];
    this.legacyReviewEntries.set(reviews.map(review => ({
      review,
      plan: this.retryQueue.getLegacyReviewRecoveryPlan?.(review.item.id) ?? null,
    })));
  }

  legacyReviewEntityLabel(entry: { review: LegacyRetryReviewItem }): string {
    const item = entry.review.item;
    const entityId = typeof item.data?.id === 'string' ? item.data.id : '';
    const actionLabel = this.getActionLabel({ type: item.operation, entityType: item.type, entityId });
    const data = item.data as unknown as Record<string, unknown>;
    const identity = typeof data['title'] === 'string' && data['title'].trim()
      ? data['title']
      : typeof data['name'] === 'string' && data['name'].trim()
        ? data['name']
        : null;
    return identity ? `${actionLabel} · ${identity}` : actionLabel;
  }

  legacyReviewBlockerLabel(blocker: LegacyReviewRecoveryBlocker): string {
    const labels: Record<LegacyReviewRecoveryBlocker, string> = {
      'already-resolved': '已经处理',
      'unknown-owner': '账号归属无法确认',
      'owner-mismatch': '账号归属不一致',
      'invalid-payload': '原载荷不完整或无效',
      'missing-project': '缺少项目上下文',
      'missing-write-intent-confirmation': '缺少写入方式确认',
      'missing-base-updated-at': '缺少删除前基线',
      'unsupported-delete-baseline': '旧版删除缺少安全基线',
      'unknown-remote-outcome': '远端结果尚未对账，不能直接重放',
      'unsupported-operation': '该操作类型不支持自动重放',
    };
    return labels[blocker];
  }

  isLegacyReviewConfirmed(reviewItemId: string): boolean {
    return this.legacyLocalWinsConfirmed().has(reviewItemId);
  }

  setLegacyReviewConfirmed(reviewItemId: string, checked: boolean): void {
    this.legacyLocalWinsConfirmed.update(current => {
      const next = new Set(current);
      if (checked) next.add(reviewItemId); else next.delete(reviewItemId);
      return next;
    });
  }

  private canRecoverLegacyReview(entry: { review: LegacyRetryReviewItem; plan: LegacyReviewRecoveryPlan | null }): boolean {
    if (this.legacyReviewBusyId() !== null || !entry.plan?.canReplay) return false;
    return !entry.plan.requiresLocalWinsConfirmation || this.isLegacyReviewConfirmed(entry.review.item.id);
  }

  async recoverLegacyReviewItem(
    entry: { review: LegacyRetryReviewItem; plan: LegacyReviewRecoveryPlan | null },
    choice: 'replay-local' | 'archive',
  ): Promise<void> {
    const id = entry.review.item.id;
    if (this.legacyReviewBusyId() !== null) return;
    if (choice === 'replay-local' && !this.canRecoverLegacyReview(entry)) {
      this.legacyReviewError.set(entry.plan?.blockers?.length
        ? `无法恢复：${entry.plan.blockers.map(blocker => this.legacyReviewBlockerLabel(blocker)).join('、')}`
        : '无法恢复：请先完成安全确认');
      return;
    }
    this.legacyReviewError.set(null);
    this.legacyReviewBusyId.set(id);
    try {
      const result = await this.retryQueue.recoverLegacyReviewItem(id, choice);
      if (!result.ok) {
        this.legacyReviewError.set(`${result.message}${result.blockers?.length ? `（${result.blockers.map(blocker => this.legacyReviewBlockerLabel(blocker)).join('、')}）` : ''}`);
        this.refreshLegacyReviewState();
        return;
      }
      this.setLegacyReviewConfirmed(id, false);
      if (result.kind === 'requeued') {
        this.toastService.info('已重新入队', '原记录作为证据保留；本次使用新的操作身份提交。这还不代表云端已确认。');
        await this.retryQueue.processQueue(undefined, true);
        await this.actionQueue.processQueue();
        if (!result.reviewResolved) {
          this.legacyReviewError.set('操作已重新入队，但核对状态未保存；原证据仍保留，请勿重复提交。');
        } else if (this.pendingCount() > 0 || this.totalDeadLetterCount() > 0
          || this.legacyReviewCount() > 0 || this.unknownOwnerLegacyReview()) {
          this.legacyReviewError.set('已重新入队，但队列仍有待处理或失败项；未确认云端全部成功。');
        }
      } else {
        this.toastService.success('已归档核对记录', '原始载荷仍保留在本地核对证据中。');
      }
      await this.loadConflicts();
      this.refreshLegacyReviewState();
    } catch (error) {
      this.legacyReviewError.set('处理待核对记录失败；原始证据仍保留，请重试或导出完整恢复包。');
      this.logger.warn('处理旧版待核对记录失败', String(error));
    } finally {
      this.legacyReviewBusyId.set(null);
    }
  }

  ngOnInit(): void {
    // 2026-05-15 新增：尊重父组件通过 initialTab 指定的 Tab。
    const requested = this.initialTab();
    if (requested) {
      this.activeTab.set(requested);
    }
    this.refreshLegacyReviewState();
    this.loadConflicts();
  }

  /**
   * 2026-05-15 新增：供 WorkspaceModalCoordinatorService 在仪表盘已打开时
   * 命令式切换 Tab（例如从仪表盘内部"去解决冲突"按钮）。
   */
  setActiveTab(tab: TabKey): void {
    this.activeTab.set(tab);
    if (tab === 'queue') this.refreshLegacyReviewState();
    if (tab === 'conflicts') {
      void this.loadConflicts();
    }
  }

  private readonly activeResolutions = new Map<string, ConflictAction>();
  private readonly exportingEvidence = new Set<string>();
  private conflictLoadGeneration = 0;

  async loadConflicts(): Promise<void> {
    const generation = ++this.conflictLoadGeneration;
    const owner = this.authService.currentUserId();
    const conflicts = await this.conflictStorage.getAllConflicts();
    if (generation !== this.conflictLoadGeneration || owner !== this.authService.currentUserId()) return;
    this.refreshLegacyReviewState();
    const previous = new Map(this.conflictItems().map(item => [item.projectId, item]));
    const items: ConflictItem[] = conflicts.map(record => {
      const item = this.mapConflictToItem(record);
      const prior = previous.get(record.projectId);
      item.mergeFailure = this.resolveMergeFailure(record);
      if (!item.hasStoredDecision && prior?.sourceFingerprint
        && doesStoredConflictMatchFingerprint(record, prior.sourceFingerprint)) {
        item.taskResolutions = prior.taskResolutions;
        item.connectionResolutions = prior.connectionResolutions;
        item.selectiveMode = prior.selectiveMode;
      }
      return item;
    });
    this.conflictItems.set(items);

    // 有冲突时自动跳转到冲突 tab（仅在未由 initialTab 显式指定时）
    if (items.length > 0 && !this.initialTab()) {
      this.activeTab.set('conflicts');
    }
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
    const connectionConflictGroups = remoteSnapshotFresh
      ? buildConnectionConflictGroups(
        projectConnections(record.localProject),
        projectConnections(record.remoteProject),
      )
      : [];

    // Historical operation evidence is auditable context, not a current remote baseline.
    const autoReport = remoteSnapshotFresh
      ? this.autoResolver.analyze(record.projectId, localTasks, remoteTasks)
      : undefined;

    // 判断是否为"孤立"冲突：项目本地已被删除/未同步过来
    const localProject = this.projectStore.getProject(record.projectId);
    const isOrphan = !localProject;

    return {
      projectId: record.projectId,
      projectName: record.localProject?.name || record.remoteProject?.name || '未知项目',
      conflictKey: `${record.projectId}:${record.conflictedAt}:${remoteSnapshotFresh ? 'fresh' : 'stale'}`,
      reason: record.reason,
      reasonLabel: record.operationConflicts?.length ? '操作写入冲突' : this.getReasonLabel(record.reason),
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
      fieldConflicts: Array.isArray(record.fieldConflicts) ? record.fieldConflicts : [],
      connectionConflictGroups,
      connectionResolutions: new Map(),
      isResolving: this.activeResolutions.has(record.projectId),
      activeResolution: this.activeResolutions.get(record.projectId) ?? null,
      hasStoredDecision: !!record.localHandoff,
      autoReport,
      remoteSnapshotFresh,
      sourceFingerprint: captureConflictFingerprint(record, null, this.authService.currentUserId()),
      selectiveMode: true,
      isOrphan,
    };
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
        ? conflict.localEntity as Task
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
      const historicalRemoteSummary = conflict.remoteEntity
        ? this.summarizeOperationConflictEntity(conflict.remoteEntity, conflict.entityType)
        : undefined;
      return {
        id: conflict.operationId || conflict.actionId || `${conflict.entityType}:${conflict.entityId}:${index}`,
        actionLabel: this.getOperationConflictActionLabel(conflict.actionType),
        reasonLabel: this.getOperationConflictReasonLabel(conflict.reason),
        localSummary: this.summarizeOperationConflictEntity(conflict.localEntity, conflict.entityType),
        remoteSummary: this.summarizeOperationConflictEntity(remoteEntity, conflict.entityType),
        historicalRemoteSummary,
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
      const stored = await this.conflictStorage.getConflict(projectId);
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
    return labels[reason] || reason;
  }

  async resolveUseLocal(projectId: string): Promise<void> { await this.resolveConflictWithStrategy(projectId, 'local'); }
  async resolveUseRemote(projectId: string): Promise<void> { await this.resolveConflictWithStrategy(projectId, 'remote'); }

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
      const resolved = await this.projectOps.resolveConflictWithPlan(conflict.projectId, plan, { backgroundPersist: false });
      await this.loadConflicts();

      if (this.showStructuredFailureIfAny(conflict.projectId)) return;
      if (!resolved || this.conflictItems().some(item => item.projectId === conflict.projectId)) {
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

  private async ensureAutoResolutionConflictIsCurrent(conflict: ConflictItem): Promise<boolean> {
    if (!conflict.sourceFingerprint) {
      return true;
    }

    const latestConflict = await this.conflictStorage.getConflict(conflict.projectId);
    if (
      !latestConflict
      || latestConflict.remoteSnapshotFresh !== true
      || !doesStoredConflictMatchFingerprint(latestConflict, conflict.sourceFingerprint)
    ) {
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
    return this.runConflictAction(projectId, 'merge');
  }

  async resumeConflictResolution(projectId: string): Promise<void> {
    return this.runConflictAction(projectId, 'resume');
  }

  private async resolveConflictWithStrategy(projectId: string, strategy: 'local' | 'remote'): Promise<void> {
    return this.runConflictAction(projectId, strategy);
  }

  private async runConflictAction(projectId: string, action: Exclude<ConflictAction, 'plan'>): Promise<void> {
    if (this.activeResolutions.has(projectId)) return;
    this.setResolving(projectId, true, action);
    try {
      const conflict = await this.conflictStorage.getConflict(projectId);
      if (!conflict) { await this.loadConflicts(); this.toastService.warning('冲突已变化', '请核对刷新后的状态'); return; }
      if (conflict.localHandoff) { await this.continueStoredDecision(projectId); return; }
      if (action === 'resume') { await this.loadConflicts(); return; }
      const resolved = await this.projectOps.resolveConflict(projectId, action, { backgroundPersist: false });
      await this.loadConflicts();
      if (this.showStructuredFailureIfAny(projectId)) return;
      if (!resolved || this.conflictItems().some(item => item.projectId === projectId)) {
        this.toastService.warning('冲突仍待处理', '尚未完成；原选择和操作证据已保留。');
        return;
      }
      this.toastService.success('冲突已处理', '结果已确认并归档');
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
    if (completed && !this.conflictItems().some(item => item.projectId === projectId)) {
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
      const sources = toConflictEvidenceSources(firstRead);
      const failure = this.conflictItems().find(item => item.projectId === projectId)?.mergeFailure ?? null;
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
      if (secondSources.indexedDb?.fullFingerprint !== sources.indexedDb?.fullFingerprint
        || secondSources.fallback?.fullFingerprint !== sources.fallback?.fullFingerprint) {
        this.toastService.error('未导出', '导出期间冲突原件发生变化；冲突仍保留。');
        return;
      }

      this.downloadJson(exportPackage, `nanoflow-conflict-evidence-${projectId}.json`);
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
        return '正在使用云端结果覆盖本地…';
      case 'merge':
        return '正在合并两边修改…';
      case 'plan':
        return '正在按系统建议逐任务处理…';
      default:
        return '正在处理冲突…';
    }
  }

  canApplySuggestedResolution(conflict: ConflictItem): boolean {
    if (conflict.hasStoredDecision || !conflict.remoteSnapshotFresh) {
      return false;
    }

    const hasTaskChoices = (!!conflict.autoReport && conflict.autoReport.recommendations.length > 0)
      || (conflict.taskResolutions?.size ?? 0) > 0;
    const hasConnectionChoices = (conflict.connectionConflictGroups?.length ?? 0) > 0;
    return (hasTaskChoices || hasConnectionChoices)
      && this.getPendingManualSelections(conflict) === 0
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
    const connectionPending = this.getPendingConnectionSelections(conflict);
    const userSelectionCount = (conflict.taskResolutions?.size ?? 0)
      + (conflict.connectionResolutions?.size ?? 0);
    if (manualPending > 0 || connectionPending > 0) {
      return `仍有 ${manualPending + connectionPending} 项高风险冲突需要您确认。`;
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

  private getPendingConnectionSelections(conflict: ConflictItem): number {
    return pendingConnectionGroups(
      conflict.connectionConflictGroups ?? [],
      conflict.connectionResolutions,
    );
  }

  getPendingConflictSelections(conflict: ConflictItem): number {
    const choices = conflict.taskResolutions ?? new Map<string, 'local' | 'remote'>();
    const pendingTasks = getSelectableConflictTaskIds(conflict.localTasks, conflict.remoteTasks)
      .filter(id => !choices.has(id)).length;
    return pendingTasks + this.getPendingConnectionSelections(conflict);
  }

  getSelectiveSelectionSummary(conflict: ConflictItem): string {
    const selected = (conflict.taskResolutions?.size ?? 0) + (conflict.connectionResolutions?.size ?? 0);
    const pending = this.getPendingConflictSelections(conflict);
    return selected > 0 ? `已选 ${selected} 项${pending > 0 ? ` · 待确认 ${pending} 项` : ''}` : '尚未选择';
  }

  canApplySelectiveResolution(conflict: ConflictItem): boolean {
    return !!conflict.selectiveMode
      && !conflict.hasStoredDecision
      && !conflict.isResolving
      && conflict.remoteSnapshotFresh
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
