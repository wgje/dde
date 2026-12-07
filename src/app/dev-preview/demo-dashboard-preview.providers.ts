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
import type { DeadLetterItem } from '../../services/action-queue.types';
import type { Task } from '../../models';

/** Every Dashboard dependency is local to one preview; no root service is instantiated. */
@Injectable()
export class DemoDashboardMemoryService {
  readonly queueSize = signal(0);
  readonly deadLetterSize = signal(0);
  readonly deadLetterQueue = signal<DeadLetterItem[]>([]);
  private rejectDismiss = false;
  readonly isProcessing = signal(false);
  readonly currentUserId = signal<string | null>(null);
  readonly conflictCount = signal(0);
  readonly hasUnresolvedConflicts = computed(() => this.conflictCount() > 0);
  readonly message = signal('');
  private conflict: ConflictRecord | null = null;
  private conflictReadUnavailable = false;
  private decisionCanComplete = false;
  private resolutionWait: Promise<void> | null = null;
  readonly syncState = signal({ isOnline: true, isSyncing: false, syncError: null, backgroundSyncNotice: null, cloudSyncPausedReason: null, offlineMode: false });

  reset(state: string): void {
    this.queueSize.set(state === 'queue' ? 2 : 0);
    this.message.set('');
    this.resolutionWait = null;
    this.rejectDismiss = state === 'dismiss-failed';
    this.conflictReadUnavailable = state === 'conflicts-unavailable';
    this.conflict = ['decision-pending', 'decision-ready', 'conflicts', 'conflicts-unavailable', 'conflicts-stale-snapshot', 'resolution', 'resolution-stale'].includes(state)
      ? createConflictFixture()
      : null;
    if (['conflicts-stale-snapshot', 'resolution-stale'].includes(state) && this.conflict) {
      this.conflict = { ...this.conflict, remoteSnapshotFresh: false };
    }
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
    this.decisionCanComplete = state === 'decision-ready';
    this.conflictCount.set(this.conflict ? 1 : 0);
    this.currentUserId.set(this.conflict?.ownerUserId ?? null);
  }
  get resolutionData() {
    const record = this.conflict;
    return record?.remoteProject ? { ...record, remoteProject: record.remoteProject } : null;
  }
  async processQueue(): Promise<void> { this.queueSize.set(0); }
  restoreConflictReadAccess(): void { this.conflictReadUnavailable = false; }
  async getAllConflicts(): Promise<ConflictRecord[]> { return !this.conflictReadUnavailable && this.conflict ? [structuredClone(this.conflict)] : []; }
  async getConflict(projectId: string): Promise<ConflictRecord | null> {
    return this.conflict?.projectId === projectId ? structuredClone(this.conflict) : null;
  }
  async deleteConflict(projectId: string): Promise<boolean> { return this.resolveConflict(projectId); }
  async refreshConflictCount(): Promise<void> { this.conflictCount.set(this.conflict ? 1 : 0); }
  getProject(projectId: string) { return this.conflict?.projectId === projectId ? this.conflict.localProject : undefined; }
  holdResolutionUntil(wait: Promise<void>): void { this.resolutionWait = wait; }
  async resolveConflict(projectId: string): Promise<boolean> {
    if (this.conflict?.projectId !== projectId) return false;
    if (this.resolutionWait) await this.resolutionWait;
    if (this.conflict?.projectId !== projectId) return false;
    this.conflict = null; this.conflictCount.set(0); return true;
  }
  async resumeConflictResolution(projectId: string): Promise<boolean> {
    if (!this.conflict?.localHandoff || !this.decisionCanComplete) return false;
    return this.resolveConflict(projectId);
  }
  async resolveConflictWithPlan(projectId: string): Promise<boolean> { return this.resolveConflict(projectId); }
  async resyncActiveProject(): Promise<{ success: boolean; conflictDetected: boolean; message: string }> {
    this.queueSize.set(0);
    return { success: true, conflictDetected: false, message: '演示队列已清空，没有发送网络请求。' };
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
    this.message.set('此演示只生成内存恢复包，不写入真实数据。');
    return { blob: new Blob(['{}'], { type: 'application/json' }), deferredCloudUserState: false };
  }
  success(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  error(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  warning(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  info(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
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
    operationConflicts: Array.from({ length: 5 }, () => ({
      entityType: 'task', entityId: local.id, projectId, actionType: 'task:update',
      operationId: crypto.randomUUID(), localEntity: { ...local }, remoteEntity: { ...historicalRemote }, code: 'TASK_REMOTE_NEWER',
      message: '云端任务比本次提交的本地基线更新', conflictedAt: now, reason: 'remote-newer',
    })),
  };
}

export const DEMO_DASHBOARD_PROVIDERS: Provider[] = [
  DemoDashboardMemoryService,
  ...[ActionQueueService, SyncStateService, RetryQueueService, AuthService,
    ConflictStorageService, ProjectOperationService, SyncCoordinatorService,
    ConflictAutoResolverService, ToastService, ProjectStore, ProjectStateService, DisasterBackupService]
    .map(provide => ({ provide, useExisting: DemoDashboardMemoryService })),
];
