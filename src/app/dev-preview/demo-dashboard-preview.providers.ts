import { computed, Injectable, signal, type Provider } from '@angular/core';
import { ActionQueueService } from '../../services/action-queue.service';
import { SyncStateService } from '../core/services/sync/sync-state.service';
import { RetryQueueService } from '../core/services/sync/retry-queue.service';
import { AuthService } from '../../services/auth.service';
import { ConflictStorageService, type ConflictRecord } from '../../services/conflict-storage.service';
import { ProjectOperationService } from '../../services/project-operation.service';
import { SyncCoordinatorService } from '../../services/sync-coordinator.service';
import { ConflictAutoResolverService, type AutoResolutionReport } from '../../services/conflict-auto-resolver.service';
import { ToastService } from '../../services/toast.service';
import { ProjectStore } from '../core/state/stores';
import { ProjectStateService } from '../../services/project-state.service';
import { DisasterBackupService } from '../../services/disaster-backup.service';
import { UserSessionService } from '../../services/user-session.service';
import type { DeadLetterItem } from '../../services/action-queue.types';
import type { Connection, Task } from '../../models';
import {
  DEMO_EXPORT_FENCE, DEMO_EXPORT_OWNER, demoMemoryRecoveryBlob, demoRawEvidenceRead, demoRawExportMode,
  demoRawExportResultMessage, demoStrictExportFailure, isDemoRawExportResultState, type DemoRawExportMode,
} from './demo-raw-evidence.fixture';

/** Every Dashboard dependency is local to one preview; no root service is instantiated. */
@Injectable()
export class DemoDashboardMemoryService {
  readonly queueSize = signal(0);
  readonly deadLetterSize = signal(0);
  readonly deadLetterQueue = signal<DeadLetterItem[]>([]);
  private rejectDismiss = false;
  readonly isProcessing = signal(false);
  readonly currentUserId = signal<string | null>(null);
  private exportMode: DemoRawExportMode = 'safe';
  readonly conflictCount = signal(0);
  readonly hasUnresolvedConflicts = computed(() => this.conflictCount() > 0);
  readonly message = signal('');
  private conflict: ConflictRecord | null = null;
  private strictFailure: ReturnType<typeof createStrictV1MergeFailure> | null = null;
  private conflictReadUnavailable = false;
  readonly syncState = signal({ isOnline: true, isSyncing: false, syncError: null, backgroundSyncNotice: null, cloudSyncPausedReason: null, offlineMode: false });
  readonly conflictData = () => {
    const record = this.conflict;
    if (!record?.remoteProject) return null;
    return {
      local: record.localProject,
      remote: record.remoteProject,
      projectId: record.projectId,
      remoteSnapshotFresh: record.remoteSnapshotFresh === true,
      conflictedAt: record.conflictedAt,
      pendingTaskDeleteIds: record.pendingTaskDeleteIds,
      pendingTaskDeleteBaseUpdatedAtMap: record.pendingTaskDeleteBaseUpdatedAtMap,
      operationConflicts: record.operationConflicts,
    };
  };

  reset(state: string): void {
    this.queueSize.set(state === 'queue' ? 2 : 0);
    this.message.set('');
    this.rejectDismiss = state === 'dismiss-failed';
    this.conflictReadUnavailable = state === 'conflicts-unavailable';
    const strictBlocked = state === 'conflicts-strict-v1-blocked';
    this.conflict = strictBlocked || ['decision-pending', 'decision-ready', 'conflicts', 'conflicts-design', 'conflicts-preview-unconfirmed', 'conflicts-unavailable', 'conflicts-stale-snapshot', 'resolution', 'resolution-stale'].includes(state)
      ? (strictBlocked ? createStrictV1ConflictFixture() : createConflictFixture())
      : null;
    if (state === 'conflicts-design' && this.conflict) this.conflict = createDesignConflictFixture(this.conflict);
    if (state === 'conflicts-preview-unconfirmed') {
      this.message.set('预览结果：云端未执行同步，冲突仍保留。');
    }
    if (['conflicts-stale-snapshot', 'resolution-stale'].includes(state) && this.conflict) {
      this.conflict = { ...this.conflict, remoteSnapshotFresh: false };
    }
    this.strictFailure = strictBlocked && this.conflict
      ? createStrictV1MergeFailure(this.conflict) : null;
    if (state.startsWith('decision-') && this.conflict) {
      this.conflict.localHandoff = { kind: 'resolved-project-conflict', state: 'reserved',
        ownerUserId: this.conflict.ownerUserId!, projectId: this.conflict.projectId,
        actionId: crypto.randomUUID(), operationId: crypto.randomUUID(),
        payloadDigest: 'isolated-preview-original-payload', conflictFingerprint: 'isolated-preview-original-conflict' };
    }
    const taskId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const failures: DeadLetterItem[] = state === 'failures' || this.rejectDismiss ? [{
      action: { id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityId: taskId,
        entityType: 'task', type: 'update', payload: { task: { id: taskId, title: '保留的任务', content: '', stage: null, parentId: null,
          order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: new Date().toISOString() },
          projectId }, timestamp: Date.now(), retryCount: 0, syncState: 'dead_letter' },
      failedAt: new Date().toISOString(), reason: '演示保存失败',
    }] : [];
    this.deadLetterQueue.set(failures);
    this.deadLetterSize.set(failures.length);
    this.conflictCount.set(this.conflict ? 1 : 0);
    this.currentUserId.set(this.conflict?.ownerUserId ?? null);
    this.exportMode = demoRawExportMode(state);
    if (state.startsWith('safety-export')) {
      const focusConflict = createFocusConflictFixture();
      this.deadLetterQueue.set([focusConflict]);
      this.deadLetterSize.set(1);
      this.currentUserId.set(DEMO_EXPORT_OWNER);
      const seeded = demoRawExportResultMessage(state);
      if (seeded && isDemoRawExportResultState(state)) this.message.set(seeded);
    }
  }
  get resolutionData() {
    const record = this.conflict;
    return record?.remoteProject ? { ...record, remoteProject: record.remoteProject } : null;
  }
  async processQueue(): Promise<void> { this.queueSize.set(0); }
  restoreConflictReadAccess(): void { this.conflictReadUnavailable = false; }
  async getAllConflicts(): Promise<ConflictRecord[]> { return !this.conflictReadUnavailable && this.conflict ? [structuredClone(this.conflict)] : []; }
/** Strict v1 conflict: two v1 connections share endpoints but not IDs; preview only, no real storage/network. */
  readConflictResolutionFailure(projectId: string) {
    return this.strictFailure?.projectId === projectId ? this.strictFailure : null;
  }
  doesConflictFailureMatchStoredConflict(): boolean { return true; }
  /**
   * Readonly export read: returns the in-memory fixture only. No storage access,
   * no promotion, no write. Mirrors the production readonly contract.
   */
  async readConflictEvidenceForExport(
    projectId: string,
    _expected: { ownerUserId: string; authFence: string },
  ): Promise<{ status: 'captured'; indexedDb: ConflictRecord | null; fallback: ConflictRecord | null } | { status: 'not-found' }> {
    if (!this.conflict || this.conflict.projectId !== projectId) return { status: 'not-found' };
    return { status: 'captured', indexedDb: structuredClone(this.conflict), fallback: null };
  }
  async getConflict(projectId: string): Promise<ConflictRecord | null> {
    return this.conflict?.projectId === projectId ? structuredClone(this.conflict) : null;
  }
  async deleteConflict(projectId: string): Promise<boolean> { return this.resolveConflict(projectId); }
  async refreshConflictCount(): Promise<void> { this.conflictCount.set(this.conflict ? 1 : 0); }
  getProject(projectId: string) { return this.conflict?.projectId === projectId ? this.conflict.localProject : undefined; }
  async resolveConflict(_projectId: string): Promise<boolean> {
    // Preview adapters have no authoritative remote write/readback. Keep the
    // fixture intact so a UI preview can never claim a real conflict was settled.
    return false;
  }
  async resumeConflictResolution(_projectId: string): Promise<boolean> {
    return false;
  }
  async resolveConflictWithPlan(_projectId: string): Promise<boolean> { return false; }
  async resyncActiveProject(): Promise<{ success: boolean; conflictDetected: boolean; message: string }> {
    return {
      success: false,
      conflictDetected: this.conflict !== null,
      message: '演示环境未执行云端同步；本地队列和冲突记录已保留。',
    };
  }
  async captureConflict(): Promise<null> { return null; }
  analyze(projectId: string, local: Task[], remote: Task[]): AutoResolutionReport {
    const recommendations = local.map(task => ({
      taskId: task.id, title: task.title, recommendation: 'remote' as const, confidence: 'auto' as const,
      reason: '演示：云端包含更新内容', reasoning: ['按任务比较，本例保留云端内容'],
      localTime: task.updatedAt, remoteTime: remote.find(item => item.id === task.id)?.updatedAt,
      conflictedFields: ['title'],
    }));
    return { projectId, recommendations, autoCount: recommendations.length, suggestCount: 0,
      manualCount: 0, generatedAt: new Date().toISOString(), overallSuggestion: '1 个任务可以按建议处理，5 条记录保留为历史证据。' };
  }
  async retryDeadLetter(itemId: string): Promise<boolean> {
    const item = this.deadLetterQueue().find(entry => entry.action.id === itemId);
    if (!item) return false;
    this.queueSize.update(size => size + 1);
    this.dismissDeadLetter(itemId);
    return true;
  }
  dismissDeadLetter(itemId: string): void {
    if (this.rejectDismiss) { this.message.set('未能保存，失败记录已保留'); return; }
    this.deadLetterQueue.update(items => items.filter(item => item.action.id !== itemId));
    this.deadLetterSize.set(this.deadLetterQueue().length);
  }
  clearDeadLetterQueue(): void {
    if (this.rejectDismiss) { this.message.set('未能保存，失败记录已保留'); return; }
    this.deadLetterSize.set(0);
    this.deadLetterQueue.set([]);
  }
  downloadEscapeExport(): void { this.message.set('此演示不下载用户数据。'); }
  getProjectsWithCurrentData() { return this.conflict?.localProject ? [this.conflict.localProject] : []; }
  async buildLocalBlob(): Promise<{ blob: Blob; deferredCloudUserState: boolean }> {
    const failure = demoStrictExportFailure(this.exportMode);
    if (failure) throw failure;
    this.message.set('此演示只生成内存恢复包，不写入真实数据。');
    return demoMemoryRecoveryBlob();
  }
  async readRawExportEvidence(_projects: () => unknown, context: { ownerUserId: string; authFence: string | null }) {
    if (this.exportMode === 'evidence-failure') throw new Error('演示：原始证据读取失败');
    return demoRawEvidenceRead(context.ownerUserId);
  }
  captureAuthIdentityFence(): string { return DEMO_EXPORT_FENCE; }
  getCurrentSessionGeneration(): number { return 1; }
  isSessionContextCurrent(): boolean { return true; }
  success(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  error(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  warning(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  info(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
}

function createFocusConflictFixture(): DeadLetterItem {
  const entityId = crypto.randomUUID();
  const retained = '远端专注会话已更新，本地变更已保留等待处理';
  return {
    action: {
      id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityId,
      entityType: 'focus-session', type: 'update',
      payload: { record: { id: entityId } } as unknown as DeadLetterItem['action']['payload'],
      timestamp: Date.now(), retryCount: 1, lastError: retained, syncState: 'dead_letter',
    },
    failedAt: new Date(Date.now() - 60_000).toISOString(), reason: retained,
  };
}

function createConflictFixture(): ConflictRecord {
  const projectId = crypto.randomUUID();
  const ownerUserId = crypto.randomUUID();
  const now = new Date().toISOString();
  const localTime = new Date(Date.now() - 120_000).toISOString();
  const local: Task = { id: crypto.randomUUID(), title: '待确认的本地编辑', content: '本地内容仍然保留',
    stage: 0, parentId: null, order: 0, rank: 0, status: 'active', x: 0, y: 0,
    displayId: '1', createdDate: localTime, updatedAt: localTime };
  const remote: Task = { ...local, title: '云端保存的更新内容', content: '另一端确认的内容', updatedAt: now };
  const historicalRemote: Task = { ...local, title: '历史操作时的云端记录', content: '该次失败写入时保存的远端证据', updatedAt: localTime };
  const localProject = { id: projectId, name: '同步冲突示例', description: '', createdDate: localTime,
    updatedAt: localTime, version: 34, tasks: [local], connections: [] };
  return { projectId, ownerUserId, localProject,
    remoteProject: { ...localProject, tasks: [remote], updatedAt: now }, remoteSnapshotFresh: true,
    conflictedAt: now, localVersion: 34, remoteVersion: 34, reason: 'version_mismatch', acknowledged: false,
    fieldConflicts: [{
      entityType: 'task', entityId: local.id, field: 'title',
      localValue: '"待确认的本地编辑"', remoteValue: '"云端保存的更新内容"',
      localUpdatedAt: localTime, remoteUpdatedAt: now, baseUpdatedAt: null,
      baseEvidence: 'unavailable', valueTruncated: false, source: 'project-sync',
    }, {
      entityType: 'task', entityId: local.id, field: 'content',
      localValue: '"本地内容仍然保留"', remoteValue: '"另一端确认的内容"',
      localUpdatedAt: localTime, remoteUpdatedAt: now, baseUpdatedAt: null,
      baseEvidence: 'unavailable', valueTruncated: false, source: 'project-sync',
    }],
    operationConflicts: Array.from({ length: 5 }, () => ({
      entityType: 'task', entityId: local.id, projectId, actionType: 'task:update',
      operationId: crypto.randomUUID(), localEntity: { ...local }, remoteEntity: { ...historicalRemote }, code: 'TASK_REMOTE_NEWER',
      message: '云端任务比本次提交的本地基线更新', conflictedAt: now, reason: 'remote-newer',
    })),
  };
}

function createDesignConflictFixture(record: ConflictRecord): ConflictRecord {
  const first = { ...record.localProject.tasks[0], title: '阶段 1：环境搭建', content: '安装依赖并配置本地验证环境。' };
  const second: Task = { ...first, id: crypto.randomUUID(), title: '核心逻辑实现', content: '完成离线保存与同步恢复。', order: 1 };
  return {
    ...record,
    localProject: { ...record.localProject, name: 'Alpha Protocol', tasks: [first, second] },
    remoteProject: { ...record.remoteProject!, name: 'Alpha Protocol', tasks: [
      { ...first, title: '阶段 1：环境搭建（云端）', content: '安装依赖，完成环境验证。' },
      { ...second, content: '完成同步恢复并补充回归验证。' },
    ] },
    fieldConflicts: [], operationConflicts: [],
  };
}

/**
 * Strict v1 conflict: two v1 connections share endpoints but not IDs; preview only,
 * no real storage or network access.
 */
function createStrictV1ConflictFixture(): ConflictRecord {
  const projectId = crypto.randomUUID();
  const ownerUserId = crypto.randomUUID();
  const now = new Date().toISOString();
  const localTime = new Date(Date.now() - 180_000).toISOString();
  const remoteTime = new Date(Date.now() - 60_000).toISOString();
  const taskA = crypto.randomUUID();
  const taskB = crypto.randomUUID();
  const local: Task = { id: taskA, title: '本地的 A 任务', content: '本地内容', stage: 0, parentId: null,
    order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: localTime, updatedAt: localTime };
  const remote: Task = { ...local, title: '云端的 A 任务', content: '云端内容', updatedAt: remoteTime };
  const localConnection: Connection = { id: crypto.randomUUID(), source: taskA, target: taskB,
    title: '本地连接', description: '本地保存的关系', identityVersion: 1, updatedAt: localTime };
  const remoteConnection: Connection = { id: crypto.randomUUID(), source: taskA, target: taskB,
    title: '云端连接', description: '另一端保存的关系', identityVersion: 1, updatedAt: remoteTime, deletedAt: null };
  const localProject = { id: projectId, name: '旧版连接冲突示例', description: '', createdDate: localTime,
    updatedAt: localTime, version: 12, tasks: [local], connections: [localConnection] };
  return {
    projectId, ownerUserId, localProject,
    remoteProject: { ...localProject, tasks: [remote], connections: [remoteConnection], updatedAt: remoteTime, version: 13 },
    remoteSnapshotFresh: true, conflictedAt: now, localVersion: 12, remoteVersion: 13,
    reason: 'version_mismatch', acknowledged: false,
  };
}

function createStrictV1MergeFailure(record: ConflictRecord) {
  const localConnection = record.localProject.connections[0];
  const remoteConnection = record.remoteProject?.connections[0];
  return {
    schemaVersion: 1 as const,
    code: 'CONNECTION_MERGE_BLOCKED' as const,
    failureKind: 'strict-connection-merge-blocked' as const,
    projectId: record.projectId,
    action: 'merge' as const,
    ownerUserId: record.ownerUserId ?? '',
    sessionGeneration: 1,
    authFence: DEMO_EXPORT_FENCE,
    conflictFullFingerprint: 'demo-preview-strict-v1',
    createdAt: new Date().toISOString(),
    message: '连接身份无法安全自动合并',
    issues: [{
      code: 'connection-endpoint-identity-conflict',
      source: localConnection?.source ?? '',
      target: localConnection?.target ?? '',
      candidateIds: [localConnection?.id ?? '', remoteConnection?.id ?? ''].filter(Boolean),
      message: '两条旧版连接使用相同端点',
    }],
    originalEvidenceRetained: true as const,
    actions: ['retry-remote', 'use-local', 'use-remote', 'export-conflict-evidence'] as const,
  };
}
export const DEMO_DASHBOARD_PROVIDERS: Provider[] = [
  DemoDashboardMemoryService,
  ...[ActionQueueService, SyncStateService, RetryQueueService, AuthService,
    ConflictStorageService, ProjectOperationService, SyncCoordinatorService,
    ConflictAutoResolverService, ToastService, ProjectStore, ProjectStateService, DisasterBackupService, UserSessionService]
    .map(provide => ({ provide, useExisting: DemoDashboardMemoryService })),
];
