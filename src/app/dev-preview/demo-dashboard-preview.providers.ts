import { computed, Injectable, signal, type Provider } from '@angular/core';
import { ActionQueueService } from '../../services/action-queue.service';
import { SyncStateService } from '../core/services/sync/sync-state.service';
import { RetryQueueService } from '../core/services/sync/retry-queue.service';
import { AuthService } from '../../services/auth.service';
import { ConflictStorageService } from '../../services/conflict-storage.service';
import { ProjectOperationService } from '../../services/project-operation.service';
import { SyncCoordinatorService } from '../../services/sync-coordinator.service';
import { ConflictAutoResolverService } from '../../services/conflict-auto-resolver.service';
import { ToastService } from '../../services/toast.service';
import type { DeadLetterItem } from '../../services/action-queue.types';
import { ProjectStore } from '../core/state/stores';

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
  readonly syncState = signal({ isOnline: true, isSyncing: false, syncError: null, backgroundSyncNotice: null, cloudSyncPausedReason: null, offlineMode: false });

  reset(state: string): void {
    this.queueSize.set(state === 'queue' ? 2 : 0);
    this.message.set('');
    this.rejectDismiss = state === 'dismiss-failed';
    const taskId=crypto.randomUUID(); const projectId=crypto.randomUUID();
    const failures: DeadLetterItem[] = state === 'failures' || this.rejectDismiss ? [{
      action: { id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityId: taskId,
        entityType: 'task', type: 'update', payload: { task: { id: taskId, title: '保留的任务', content: '', stage: null, parentId: null,
          order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: new Date().toISOString() },
          projectId }, timestamp: Date.now(), retryCount: 0, syncState: 'dead_letter' },
      failedAt: new Date().toISOString(), reason: '演示保存失败',
    }] : [];
    this.deadLetterQueue.set(failures); this.deadLetterSize.set(failures.length);
  }
  async processQueue(): Promise<void> { this.queueSize.set(0); }
  async getAllConflicts(): Promise<never[]> { return []; }
  async getConflict(): Promise<null> { return null; }
  async deleteConflict(): Promise<boolean> { return true; }
  async refreshConflictCount(): Promise<void> { this.conflictCount.set(0); }
  getProject(): undefined { return undefined; }
  async resolveConflict(): Promise<boolean> { return false; }
  async resolveConflictWithPlan(): Promise<boolean> { return false; }
  async resyncActiveProject(): Promise<{ success: boolean; conflictDetected: boolean; message: string }> {
    this.queueSize.set(0);
    return { success: true, conflictDetected: false, message: '演示队列已清空，没有发送网络请求。' };
  }
  async captureConflict(): Promise<null> { return null; }
  analyze(): never { throw new Error('Conflict scenarios are not part of the Dashboard normal preview.'); }
  async retryDeadLetter(itemId: string): Promise<boolean> {
    const item = this.deadLetterQueue().find(entry => entry.action.id === itemId);
    if (!item) return false;
    this.queueSize.update(size => size + 1); this.dismissDeadLetter(itemId); return true;
  }
  dismissDeadLetter(itemId: string): void {
    if (this.rejectDismiss) { this.message.set('未能保存，失败记录已保留'); return; }
    this.deadLetterQueue.update(items => items.filter(item => item.action.id !== itemId));
    this.deadLetterSize.set(this.deadLetterQueue().length);
  }
  clearDeadLetterQueue(): void {
    if (this.rejectDismiss) { this.message.set('未能保存，失败记录已保留'); return; }
    this.deadLetterSize.set(0); this.deadLetterQueue.set([]);
  }
  downloadEscapeExport(): void { this.message.set('此演示不下载用户数据。'); }
  success(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  error(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  warning(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  info(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
}

export const DEMO_DASHBOARD_PROVIDERS: Provider[] = [
  DemoDashboardMemoryService,
  ...[ActionQueueService, SyncStateService, RetryQueueService, AuthService,
    ConflictStorageService, ProjectOperationService, SyncCoordinatorService,
    ConflictAutoResolverService, ToastService, ProjectStore]
    .map(provide => ({ provide, useExisting: DemoDashboardMemoryService })),
];