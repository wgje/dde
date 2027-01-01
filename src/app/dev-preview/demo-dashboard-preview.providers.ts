import { computed, Injectable, signal, type Provider } from '@angular/core';
import { ActionQueueService } from '../../services/action-queue.service';
import { getPendingActionsForProject as filterPendingActionsForProject } from '../../services/action-queue-query.helpers';
import { SyncStateService } from '../core/services/sync/sync-state.service';
import { RetryQueueService } from '../core/services/sync/retry-queue.service';
import { SyncQueueStatusProjectionService } from '../shared/components/sync-queue-status-projection.service';
import { AuthService } from '../../services/auth.service';
import { ConflictStorageService, type ConflictRecord } from '../../services/conflict-storage.service';
import { ProjectOperationService } from '../../services/project-operation.service';
import { SyncCoordinatorService } from '../../services/sync-coordinator.service';
import { ConflictAutoResolverService, type AutoResolutionReport } from '../../services/conflict-auto-resolver.service';
import { ToastService } from '../../services/toast.service';
import { ProjectStore } from '../core/state/stores';
import { ProjectStateService } from '../../services/project-state.service';
import { DisasterBackupService } from '../../services/disaster-backup.service';
import type {
  RetryQueueRawEvidencePackage,
  RetryQueueRawInspectReason,
} from '../../services/retry-queue-raw-evidence';
import { UserSessionService } from '../../services/user-session.service';
import { FocusConflictRecoveryService, type FocusConflictComparison } from '../../services/focus-conflict-recovery.service';
import { HistoricalTaskPositionRecoveryService } from '../../services/historical-task-position-recovery.service';
import type { HistoricalPositionRecoveryChoice } from '../../services/local-mutation-startup-recovery.service';
import { TaskReplayIdentityConflictRecoveryService } from '../../services/task-replay-identity-conflict-recovery.service';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from '../../services/action-queue.types';
import type { Connection, Project, Task } from '../../models';
import type { BlackBoxEntry } from '../../models/focus';
import type { LegacyRetryReviewDeviceState } from '../../services/legacy-retry-review-backup.helpers';
import { hasProjectRetryForOwner as hasProjectRetryForOwnerInQueue } from '../core/services/sync/retry-queue-item-selectors.helpers';
import type {
  LegacyRetryReviewArchiveRecord,
  LegacyRetryReviewEntry,
  LegacyRetryReviewExportSnapshot,
  LegacyRetryReviewExportToken,
  LegacyReviewArchiveResult,
  LegacyBlackBoxReviewRecoveryInput,
  LegacyBlackBoxReviewRecoveryResult,
  LegacyTaskUpsertReviewRecoveryInput,
  LegacyTaskUpsertReviewRecoveryResult,
  RetryQueueItem,
} from '../core/services/sync/retry-queue.types';
import {
  DEMO_EXPORT_FENCE, DEMO_EXPORT_OWNER, demoMemoryRecoveryBlob, demoRawEvidenceRead, demoRawExportMode,
  demoRawExportResultMessage, demoRetryQueueRawEvidence, demoStrictExportFailure, isDemoRawExportResultState,
  type DemoRawExportMode,
} from './demo-raw-evidence.fixture';

/** Every Dashboard dependency is local to one preview; no root service is instantiated. */
@Injectable()
export class DemoDashboardMemoryService {
  private positionChoice: HistoricalPositionRecoveryChoice | null = null;
  readonly storage = { beginRecoveryProcessingBarrier: () => () => undefined };
  readonly queueSize = signal(0);
  readonly deadLetterSize = signal(0);
  readonly deadLetterQueue = signal<DeadLetterItem[]>([]);
  private rejectDismiss = false;
  private queueBlocked = false;
  private resyncPending = false;
  readonly isProcessing = signal(false);
  readonly actionQueueOwnerStorageState = signal<'loading' | 'loaded' | 'unknown'>('loaded');
  private readonly actionQueueOwnerStorageListeners = new Set<() => void>();
  readonly queueFrozen = signal(false);
  readonly queueFreezeReason = signal<string | null>(null);
  private storageRecheckFails = false;
  readonly currentUserId = signal<string | null>(null);
  private exportMode: DemoRawExportMode = 'safe';
  readonly conflictCount = signal(0);
  readonly hasUnresolvedConflicts = computed(() => this.conflictCount() > 0);
  readonly message = signal('');
  private conflict: ConflictRecord | null = null;
  private strictFailure: ReturnType<typeof createStrictV1MergeFailure> | null = null;
  private conflictReadUnavailable = false;
  private conflictReadError = false;
  readonly syncState = signal({ isOnline: true, isSyncing: false, syncError: null, backgroundSyncNotice: null, cloudSyncPausedReason: null, offlineMode: false, pendingCount: 0 });
  readonly pendingActions = signal<QueuedAction[]>([]);
  private readonly retryItems = signal<RetryQueueItem[]>([]);
  private readonly retryQueueProjectionStatus = signal<'ready' | 'unknown'>('ready');
  private readonly pendingWriteStateListeners = new Set<() => void>();
  private readonly reviewEntries = signal<LegacyRetryReviewEntry[]>([]);
  private readonly reviewArchive = signal<LegacyRetryReviewArchiveRecord[]>([]);
  private readonly deviceReview = signal<LegacyRetryReviewDeviceState | null>(null);
  private reviewExport: LegacyRetryReviewExportToken | null = null;
  private legacyRecoveryMode: 'unknown' | 'settled' | 'replay-queued' = 'unknown';
  private legacyBlackBoxRecoveryMode: 'remote-divergent' | null = null;
  private legacyRecoveryMarkFails = false;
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

  private seedQueueDiagnostics(state: string): void {
    const reviewRecoveryState = state.startsWith('review-recover');
    const reviewSyncBefore = state === 'review-sync-before';
    const blackBoxReviewState = state.startsWith('review-recover-blackbox');
    const reviewState = state === 'review' || state === 'review-archived' || reviewRecoveryState || reviewSyncBefore;
    const queueState = state === 'queue' || state === 'queue-retrying' || state.startsWith('queue-storage');
    this.queueSize.set(queueState || reviewState ? 2 : 0);
    this.pendingActions.set(queueState || reviewState ? createActionQueueFixture() : []);
    this.retryItems.set(queueState || reviewState ? createRetryQueueFixture() : []);
    this.notifyPendingWriteStateListeners();
    const reviewFixture = blackBoxReviewState
      ? [createLegacyBlackBoxReviewFixture()]
      : createLegacyReviewFixture();
    this.reviewEntries.set(state === 'review' || reviewRecoveryState || reviewSyncBefore ? reviewFixture : []);
    this.reviewArchive.set(state === 'review-archived' || state === 'review-sync-result' ? createLegacyReviewArchiveFixture() : []);
    this.deviceReview.set(state.startsWith('legacy-device-') ? {
      present: true,
      recordCount: 1,
      archivedEvidenceCount: 0,
      exportable: true,
      coverage: 'complete',
      damaged: false,
    } : null);
    this.reviewExport = reviewSyncBefore || state === 'review-recover-blackbox-divergent-result' ? {
      token: 'preview-exported-evidence', ownerUserId: DEMO_EXPORT_OWNER,
      exportedAt: '2026-12-22T00:00:00.000Z', itemCount: 1,
      digests: [reviewFixture[0].evidenceDigest],
    } : null;
    this.legacyRecoveryMode = state === 'review-recover-settled' || reviewSyncBefore
      ? 'settled'
      : state === 'review-recover-replay' || state === 'review-recover-mark-failed'
        ? 'replay-queued'
        : 'unknown';
    this.legacyBlackBoxRecoveryMode = blackBoxReviewState ? 'remote-divergent' : null;
    this.legacyRecoveryMarkFails = state === 'review-recover-mark-failed';
    this.syncState.update(value => ({ ...value, pendingCount: reviewState || state === 'queue-retrying' ? 1 : 0 }));
  }

  private deferFocusRefresh = false;
  reset(state: string): void {
    this.deferFocusRefresh = state === 'failures-focus-deferred';
    this.positionChoice = state === 'queue-position-recovery'
      ? { intentIdentity: crypto.randomUUID(), projectName: '移动端验收', taskTitle: '检查流程图' }
      : null;
    this.actionQueueOwnerStorageState.set('loaded');
    this.retryQueueProjectionStatus.set('ready');
    this.seedQueueDiagnostics(state);
    this.queueFrozen.set(state === 'queue-storage' || state === 'queue-storage-failed');
    this.queueFreezeReason.set(this.queueFrozen() ? 'backup_failed' : null);
    this.storageRecheckFails = state === 'queue-storage-failed';
    this.queueBlocked = state === 'queue-blocked' || state === 'queue-blocked-result';
    this.resyncPending = state === 'resync-timeout-before';
    if (state.startsWith('queue-blocked')) {
      this.pendingActions.set(createActionQueueFixture());
      this.queueSize.set(2);
      this.retryItems.set(createRetryQueueFixture());
      this.notifyPendingWriteStateListeners();
      this.syncState.update(value => ({ ...value, pendingCount: 1 }));
    }
    this.message.set('');
    if (state === 'legacy-device-result') this.message.set('已导出');
    this.rejectDismiss = state === 'dismiss-failed';
    this.conflictReadUnavailable = state === 'conflicts-unavailable';
    this.conflictReadError = state === 'conflicts-read-error';
    const strictBlocked = state === 'conflicts-strict-v1-blocked';
    const metadataOnlyState = state.startsWith('conflicts-metadata-only');
    const connectionOnlyState = state.startsWith('conflicts-connection-only');
    const queueBlockedAlignmentState = state.startsWith('conflicts-queue-blocked');
    const queueUnknownAlignmentState = state === 'conflicts-queue-unknown' || state === 'conflicts-queue-unknown-result';
    const resyncPreviewState = state === 'resync-timeout-before' || state === 'resync-timeout-result';
    this.conflict = strictBlocked || state.startsWith('conflicts-aligned')
      || metadataOnlyState || connectionOnlyState || queueBlockedAlignmentState || queueUnknownAlignmentState
      || resyncPreviewState || ['decision-pending', 'decision-ready', 'conflicts', 'conflicts-design', 'conflicts-design-result', 'conflicts-preview-unconfirmed', 'conflicts-unavailable', 'conflicts-stale-snapshot', 'resolution', 'resolution-stale'].includes(state)
      ? (strictBlocked ? createStrictV1ConflictFixture() : createConflictFixture())
      : state === 'conflicts-tombstone' ? createRemoteTombstoneConflictFixture() : null;
    if (state.startsWith('conflicts-design') && this.conflict) this.conflict = createDesignConflictFixture(this.conflict);
    if ((state.startsWith('conflicts-aligned') || queueBlockedAlignmentState || queueUnknownAlignmentState) && this.conflict) {
      this.conflict = createAlignedConflictFixture(this.conflict);
      // Mirror the real legacy-empty versus server-normalized empty collections.
      this.conflict.localProject.tasks = this.conflict.localProject.tasks.map(task => ({ ...task, tags: undefined, attachments: undefined }));
      if (this.conflict.remoteProject) {
        this.conflict.remoteProject.tasks = this.conflict.remoteProject.tasks.map(task => ({ ...task, tags: [], attachments: [] }));
      }
    }
    if (state === 'conflicts-queue-unknown') {
      this.actionQueueOwnerStorageState.set('unknown');
      this.retryQueueProjectionStatus.set('unknown');
    }
    if (metadataOnlyState && this.conflict) this.conflict = createProjectMetadataConflictFixture(this.conflict);
    if (connectionOnlyState && this.conflict) this.conflict = createConnectionOnlyConflictFixture(this.conflict);
    if (queueBlockedAlignmentState && !state.endsWith('-result') && this.conflict) {
      const ownerUserId = this.conflict.ownerUserId ?? DEMO_EXPORT_OWNER;
      this.pendingActions.set(createProjectActionQueueFixture(this.conflict.projectId));
      this.retryItems.set(createProjectRetryQueueFixture(this.conflict.localProject, ownerUserId));
      this.notifyPendingWriteStateListeners();
      this.queueSize.set(1);
      this.syncState.update(value => ({ ...value, pendingCount: 2 }));
    }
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
    if (state === 'failures-task-write-result') {
    const retried = createTaskWritePendingDeleteAction();
    this.pendingActions.set([retried]);
    this.queueSize.set(1);
    this.retryItems.set([]);
    this.notifyPendingWriteStateListeners();
    this.syncState.update(value => ({ ...value, pendingCount: 0 }));
  }
    if (state === 'failures-focus-queued-result') this.queueFocusPreview(createFocusConflictFixture());
  const failures = createFailureFixtures(state, this.rejectDismiss);
    this.deadLetterQueue.set(failures);
    this.deadLetterSize.set(failures.length);
    this.conflictCount.set(this.conflict ? 1 : 0);
    this.currentUserId.set(this.conflict?.ownerUserId ?? (state.startsWith('queue') || state.startsWith('review') || state.startsWith('failures') || state === 'dismissed' || state === 'dismiss-failed' ? DEMO_EXPORT_OWNER : null));
    this.exportMode = demoRawExportMode(state);
    this.seedSafetyExport(state);
    this.notifyActionQueueOwnerStorageListeners();
    this.notifyPendingWriteStateListeners();
  }

  private seedSafetyExport(state: string): void {
    if (!state.startsWith('safety-export')) return;
    const focusConflict = createFocusConflictFixture();
    this.deadLetterQueue.set([focusConflict]);
    this.deadLetterSize.set(1);
    this.currentUserId.set(DEMO_EXPORT_OWNER);
    const seeded = demoRawExportResultMessage(state);
    if (seeded && isDemoRawExportResultState(state)) this.message.set(seeded);
  }
  get resolutionData() {
    const record = this.conflict;
    return record?.remoteProject ? { ...record, remoteProject: record.remoteProject } : null;
  }
  private queueFocusPreview(source: DeadLetterItem) {
    const replacement = { ...source.action, id: crypto.randomUUID(), operationId: crypto.randomUUID(),
      syncState: 'pending_sync' as const, retryCount: 0, lastError: undefined };
    this.pendingActions.set([replacement]);
    this.queueSize.set(1);
    return { actionId: replacement.id, operationId: replacement.operationId };
  }
  inspectRemoteFocusConflict(item: DeadLetterItem): FocusConflictComparison {
    const record = (item.action.payload as FocusSessionPayload).record;
    return { status: 'ready', item, ownerUserId: this.currentUserId() ?? '', authFence: this.captureAuthIdentityFence(),
      remote: { ...record, snapshot: { ...record.snapshot, savedAt: '2027-01-01T04:32:12Z', focusMode: false, entries: [] } } };
  }
  async recoverRemoteFocusConflict(
    itemId: string,
    observed: DeadLetterItem | undefined,
    decision: 'keep-remote' | 'apply-local' = 'keep-remote',
  ) {
    if (!observed || !this.deadLetterQueue().includes(observed) || itemId !== observed.action.id) {
      return { status: 'source-missing' as const };
    }
    const replacement = decision === 'apply-local' ? this.queueFocusPreview(observed) : null;
    const projection = replacement ? 'local-queued' : this.deferFocusRefresh ? 'remote-deferred' : 'remote-applied';
    const deadLetters = this.removeDeadLetter(itemId);
    return {
      status: 'resolved' as const,
      decision: decision === 'apply-local' ? 'apply-local-as-new-operation' as const : 'keep-remote-preserve-local' as const,
      archive: { archiveId: crypto.randomUUID() },
      deadLetters,
      projection,
      ...(replacement ? { replacement } : {}),
    };
  }

  async inspectTaskReplayIdentityConflict(itemId: string, observed?: DeadLetterItem) {
    const item = observed ?? this.deadLetterQueue().find(candidate => candidate.action.id === itemId);
    if (!item) return { status: 'source-missing' as const };
    const payload = item.action.payload as { task?: Task; projectId?: string };
    const projectId = payload.projectId ?? crypto.randomUUID();
    const task = payload.task ?? demoTask(item.action.entityId, '重试候选任务', '候选正文', demoTimestamp());
    return {
      status: 'ready' as const,
      item,
      retryCandidates: [{
        id: crypto.randomUUID(), type: 'task' as const, operation: 'upsert' as const,
        data: { ...task, id: item.action.entityId, title: '重试候选任务', content: '候选正文' },
        projectId, retryCount: 1, createdAt: Date.now(),
        sourceUserId: DEMO_EXPORT_OWNER, operationId: crypto.randomUUID(),
      }],
      remoteEvidence: {
        ownerUserId: DEMO_EXPORT_OWNER, projectId, taskId: item.action.entityId,
        readAt: new Date().toISOString(),
        row: { id: item.action.entityId, title: '云端任务', content: '云端正文' },
      },
    };
  }

  async recoverTaskReplayIdentityConflict(
    itemId: string,
    _observed: DeadLetterItem | undefined,
    decision: 'keep-retry-candidate-preserve-action' | 'use-action-payload-preserve-conflict',
  ) {
    const deadLetters = this.removeDeadLetter(itemId);
    return {
      status: 'resolved' as const,
      decision,
      archive: { archiveId: crypto.randomUUID() },
      deadLetters,
      requeued: decision === 'use-action-payload-preserve-conflict',
      keptRetryCandidate: decision === 'keep-retry-candidate-preserve-action',
    };
  }

  private removeDeadLetter(itemId: string): DeadLetterItem[] {
    const deadLetters = this.deadLetterQueue().filter(item => item.action.id !== itemId);
    this.deadLetterQueue.set(deadLetters);
    this.deadLetterSize.set(deadLetters.length);
    return deadLetters;
  }
  async retryFrozenStorage(): Promise<boolean> {
    if (this.storageRecheckFails) return false;
    this.queueFrozen.set(false);
    this.queueFreezeReason.set(null);
    return true;
  }
  async processQueue() {
    if (this.queueBlocked) return { processed: 0, failed: 0, movedToDeadLetter: 0, earlyReturnReason: 'lease-retry-later' as const };
    const processed = this.queueSize() + this.retryItems().length;
    this.queueSize.set(0);
    this.pendingActions.set([]);
    this.retryItems.set([]);
    this.notifyPendingWriteStateListeners();
    this.syncState.update(value => ({ ...value, pendingCount: 0 }));
    return { processed, failed: 0, movedToDeadLetter: 0, remoteSuccessCount: processed, settledRemoteSuccessCount: processed };
  }
  getCurrentOwnerStorageLoadState(): 'loading' | 'loaded' | 'unknown' {
    return this.actionQueueOwnerStorageState();
  }
  async list(owner: string): Promise<HistoricalPositionRecoveryChoice[]> {
    return owner === this.currentUserId() && this.positionChoice ? [this.positionChoice] : [];
  }
  async recover(owner: string, identity: string, isCurrent: () => boolean) {
    if (!isCurrent() || owner !== this.currentUserId() || identity !== this.positionChoice?.intentIdentity) {
      return { status: 'held' as const, reason: 'preview-choice-missing' };
    }
    this.positionChoice = null;
    return { status: 'committed' as const, queueReady: true };
  }
  notifyCommittedLocalMutation(): void {}
  subscribeToOwnerStorageLoadStateChanges(listener: () => void): () => void {
    this.actionQueueOwnerStorageListeners.add(listener);
    return () => { this.actionQueueOwnerStorageListeners.delete(listener); };
  }
  setActionQueueOwnerStorageState(state: 'loading' | 'loaded' | 'unknown'): void {
    this.actionQueueOwnerStorageState.set(state);
    this.notifyActionQueueOwnerStorageListeners();
  }
  private notifyActionQueueOwnerStorageListeners(): void {
    for (const listener of [...this.actionQueueOwnerStorageListeners]) {
      try { listener(); } catch { /* Preview listeners stay isolated from fixture state. */ }
    }
  }
  getItems(): RetryQueueItem[] { return structuredClone(this.retryItems()); }
  getOwnerItemsSnapshot(ownerUserId: string): { status: 'ready'; items: RetryQueueItem[] } | { status: 'unknown' } {
    if (this.retryQueueProjectionStatus() !== 'ready' || ownerUserId !== this.currentUserId()) {
      return { status: 'unknown' };
    }
    return { status: 'ready', items: structuredClone(this.retryItems()) };
  }
  setRetryQueueProjection(status: 'ready' | 'unknown'): void {
    this.retryQueueProjectionStatus.set(status);
    this.notifyPendingWriteStateListeners();
  }
  async reloadFromStorageForCurrentOwner(): Promise<void> {
    this.actionQueueOwnerStorageState.set('loaded');
    this.retryQueueProjectionStatus.set('ready');
    this.notifyActionQueueOwnerStorageListeners();
    this.notifyPendingWriteStateListeners();
  }
  subscribeToPendingWriteStateChanges(listener: () => void): () => void {
    this.pendingWriteStateListeners.add(listener);
    return () => { this.pendingWriteStateListeners.delete(listener); };
  }
  private notifyPendingWriteStateListeners(): void {
    for (const listener of [...this.pendingWriteStateListeners]) {
      try {
        listener();
      } catch {
        // Preview listeners stay isolated and must not interrupt fixture mutation.
      }
    }
  }
  getPendingActionsForProject(projectId: string): QueuedAction[] {
    return filterPendingActionsForProject(this.pendingActions(), projectId);
  }
  hasProjectRetryForOwner(projectId: string, ownerUserId?: string): boolean {
    return hasProjectRetryForOwnerInQueue(this.retryItems(), projectId, ownerUserId);
  }
  getLegacyDeviceReviewState(): LegacyRetryReviewDeviceState | null {
    const state = this.deviceReview();
    return state ? structuredClone(state) : null;
  }
  exportLegacyDeviceReviewEvidence(): string | null {
    const state = this.deviceReview();
    if (!state?.present || !state.exportable) return null;
    const rawValue = JSON.stringify([{
      item: {
        id: 'preview-legacy-device',
        operationId: 'preview-legacy-device-operation',
        sourceUserId: 'local-user',
        type: 'task',
        operation: 'upsert',
        data: { id: 'preview-task', content: 'legacy-device-preview-sentinel' },
        retryCount: 1,
        createdAt: 1781539200000,
      },
      reason: 'legacy owner unknown',
      quarantinedAt: '2026-06-16T00:00:00.000Z',
      ownerUserId: '__legacy_unknown__',
    }]);
    return JSON.stringify({
      schemaVersion: 1,
      scope: 'inspect-only-device',
      capturedAt: new Date().toISOString(),
      coverage: state.coverage,
      verifiedAbsent: false,
      foreignEvidenceCount: 0,
      snapshots: [{
        storageKey: 'nanoflow.retry-queue.legacy-review.__legacy_unknown__',
        ownerUserId: '__legacy_unknown__',
        kind: 'review',
        rawValue,
        state: 'parsed',
      }],
    }, null, 2);
  }
  async getLegacyReviewEntries(): Promise<LegacyRetryReviewEntry[]> {
    return structuredClone(this.reviewEntries());
  }
  getLegacyReviewExportState(): LegacyRetryReviewExportToken | null {
    return this.reviewExport ? structuredClone(this.reviewExport) : null;
  }
  captureLegacyReviewExportSnapshot(): LegacyRetryReviewExportSnapshot | null {
    if (!this.reviewEntries().length) return null;
    return { ownerUserId: DEMO_EXPORT_OWNER, capturedAt: new Date().toISOString(),
      records: this.reviewEntries().map(({ evidenceDigest: _evidenceDigest, ...record }) => structuredClone(record)) };
  }
  async markLegacyReviewExported(input: {
    snapshot: LegacyRetryReviewExportSnapshot;
    packageJson: string | Record<string, unknown>;
  }): Promise<LegacyRetryReviewExportToken | null> {
    if (!input?.snapshot || input.snapshot.ownerUserId !== DEMO_EXPORT_OWNER) return null;
    const packageText = typeof input.packageJson === 'string'
      ? input.packageJson : JSON.stringify(input.packageJson);
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(packageText);
    } catch {
      // fail-closed：预览包不是 JSON 时不登记导出许可，与生产契约一致。
      // eslint-disable-next-line no-restricted-syntax
      return null;
    }
    const packageRecords = (parsed as { localState?: { legacyRetryReview?: unknown } })?.localState?.legacyRetryReview;
    const operationIds = new Set<string>(
      Array.isArray(packageRecords)
        ? packageRecords.map(record => (record as { item?: { operationId?: unknown } })?.item?.operationId)
          .filter((value): value is string => typeof value === 'string')
        : [],
    );
    const present = this.reviewEntries().filter(entry => operationIds.has(entry.item.operationId));
    if (present.length === 0) return null;
    this.reviewExport = {
      token: crypto.randomUUID(),
      ownerUserId: DEMO_EXPORT_OWNER,
      exportedAt: new Date().toISOString(),
      itemCount: present.length,
      digests: present.map(entry => entry.evidenceDigest),
    };
    return structuredClone(this.reviewExport);
  }
  async archiveLegacyReviewItem(operationId: string, evidenceDigest: string): Promise<LegacyReviewArchiveResult> {
    const entry = this.reviewEntries().find(item => item.item.operationId === operationId);
    if (!entry) return { archived: false, reason: 'not-found', operationId };
    if (!this.reviewExport?.digests.includes(evidenceDigest)) {
      return { archived: false, reason: 'not-exported', operationId };
    }
    const archivedAt = new Date().toISOString();
    this.reviewEntries.update(list => list.filter(item => item !== entry));
    this.reviewArchive.update(list => [...list, {
      archivedAt,
      exportToken: this.reviewExport!.token,
      exportedAt: this.reviewExport!.exportedAt,
      evidenceDigest,
      operationId: entry.item.operationId,
      id: entry.item.id,
      reason: entry.reason,
      quarantinedAt: entry.quarantinedAt,
      record: structuredClone(entry),
    }]);
    return { archived: true, reason: 'archived', operationId, archivedAt };
  }
  async recoverLegacyTaskUpsertReview(
    input: LegacyTaskUpsertReviewRecoveryInput,
  ): Promise<LegacyTaskUpsertReviewRecoveryResult> {
    const entry = this.reviewEntries().find(item => item.item.operationId === input.operationId);
    const failure = (
      status: LegacyTaskUpsertReviewRecoveryResult['status'],
    ): LegacyTaskUpsertReviewRecoveryResult => ({
      status,
      operationId: input.operationId,
      evidenceDigest: input.evidenceDigest,
    });
    if (!entry) return failure('not-found');
    if (!this.reviewExport?.digests.includes(input.evidenceDigest)) return failure('not-exported');
    if (entry.item.type !== 'task' || entry.item.operation !== 'upsert'
      || entry.ownerUserId !== DEMO_EXPORT_OWNER || entry.item.sourceUserId !== DEMO_EXPORT_OWNER) {
      return failure('unsupported');
    }
    if (this.legacyRecoveryMode === 'unknown') return failure('unknown');
    if (this.legacyRecoveryMode === 'settled') {
      if (this.legacyRecoveryMarkFails) {
        return {
          ...failure('settled'),
          ownerUserId: DEMO_EXPORT_OWNER,
          taskId: entry.item.data.id,
          reviewMarked: false,
        };
      }
      this.reviewEntries.update(list => list.filter(item => item !== entry));
      this.reviewArchive.update(list => [...list, this.toRecoveryArchiveRecord(entry, 'reconciled-settled')]);
      return {
        ...failure('settled'),
        ownerUserId: DEMO_EXPORT_OWNER,
        taskId: entry.item.data.id,
        reviewMarked: true,
      };
    }
    if (!this.retryItems().some(item => item.operationId === entry.item.operationId)) {
      this.retryItems.update(list => [...list, structuredClone(entry.item)]);
      this.notifyPendingWriteStateListeners();
    }
    if (this.legacyRecoveryMarkFails) {
      return {
        ...failure('replay-queued'),
        ownerUserId: DEMO_EXPORT_OWNER,
        taskId: entry.item.data.id,
        queued: true,
        reviewMarked: false,
      };
    }
    this.reviewEntries.update(list => list.filter(item => item !== entry));
    this.reviewArchive.update(list => [...list, this.toRecoveryArchiveRecord(entry, 'replay-queued')]);
    return {
      ...failure('replay-queued'),
      ownerUserId: DEMO_EXPORT_OWNER,
      taskId: entry.item.data.id,
      queued: true,
      reviewMarked: true,
    };
  }

  async recoverLegacyBlackBoxReview(
    input: LegacyBlackBoxReviewRecoveryInput,
  ): Promise<LegacyBlackBoxReviewRecoveryResult> {
    const entry = this.reviewEntries().find(item => item.item.operationId === input.operationId);
    const failure = (
      status: LegacyBlackBoxReviewRecoveryResult['status'],
    ): LegacyBlackBoxReviewRecoveryResult => ({
      status,
      operationId: input.operationId,
      evidenceDigest: input.evidenceDigest,
    });
    if (!entry) return failure('not-found');
    if (!this.reviewExport?.digests.includes(input.evidenceDigest)) return failure('not-exported');
    const blackBox = entry.item.type === 'blackbox' ? entry.item.data as BlackBoxEntry : null;
    if (!blackBox || entry.item.operation !== 'upsert'
      || entry.ownerUserId !== DEMO_EXPORT_OWNER || entry.item.sourceUserId !== DEMO_EXPORT_OWNER) {
      return failure('unsupported');
    }
    if (this.legacyBlackBoxRecoveryMode !== 'remote-divergent') return failure('unknown');
    return {
      ...failure('remote-divergent'),
      reason: 'remote-version-divergent',
      receiptConsumed: false,
      entryId: blackBox.id,
    };
  }

  async restoreLegacyBlackBoxReview(
    input: LegacyBlackBoxReviewRecoveryInput,
  ): Promise<LegacyBlackBoxReviewRecoveryResult> {
    const entry = this.reviewEntries().find(item => item.item.operationId === input.operationId);
    const failure = (
      status: LegacyBlackBoxReviewRecoveryResult['status'],
    ): LegacyBlackBoxReviewRecoveryResult => ({
      status,
      operationId: input.operationId,
      evidenceDigest: input.evidenceDigest,
    });
    if (!entry) return failure('not-found');
    if (!this.reviewExport?.digests.includes(input.evidenceDigest)) return failure('not-exported');
    const blackBox = entry.item.type === 'blackbox' ? entry.item.data as BlackBoxEntry : null;
    if (!blackBox || entry.item.operation !== 'upsert'
      || entry.ownerUserId !== DEMO_EXPORT_OWNER || entry.item.sourceUserId !== DEMO_EXPORT_OWNER) {
      return failure('unsupported');
    }
    if (this.legacyBlackBoxRecoveryMode !== 'remote-divergent') return failure('unknown');
    const newOperationId = crypto.randomUUID();
    const newItem: RetryQueueItem = {
      ...entry.item,
      id: crypto.randomUUID(),
      operationId: newOperationId,
      data: {
        ...blackBox,
        updatedAt: new Date().toISOString(),
        syncStatus: 'pending',
        clientOperationId: newOperationId,
      },
      sourceUserId: DEMO_EXPORT_OWNER,
      retryCount: 0,
      createdAt: Date.now(),
    };
    this.retryItems.update(list => [...list, structuredClone(newItem)]);
    this.reviewEntries.update(list => list.filter(item => item !== entry));
    this.reviewArchive.update(list => [
      ...list,
      this.toRecoveryArchiveRecord(entry, 'restored-as-new', newOperationId),
    ]);
    this.notifyPendingWriteStateListeners();
    return {
      ...failure('restore-queued'),
      queued: true,
      reviewMarked: true,
      newOperationId,
      entryId: blackBox.id,
    };
  }

  legacyReviewOperationId(): string | null {
    return this.reviewEntries()[0]?.item.operationId ?? null;
  }

  private toRecoveryArchiveRecord(
    entry: LegacyRetryReviewEntry,
    reason: 'reconciled-settled' | 'replay-queued' | 'restored-as-new',
    replacementOperationId?: string,
  ): LegacyRetryReviewArchiveRecord {
    const now = new Date().toISOString();
    return {
      archivedAt: now,
      exportToken: this.reviewExport!.token,
      exportedAt: this.reviewExport!.exportedAt,
      evidenceDigest: entry.evidenceDigest,
      operationId: entry.item.operationId,
      ...(replacementOperationId ? { replacementOperationId } : {}),
      id: entry.item.id,
      reason,
      quarantinedAt: entry.quarantinedAt,
      record: structuredClone(entry),
    };
  }

  getLegacyReviewArchive(): LegacyRetryReviewArchiveRecord[] {
    return structuredClone(this.reviewArchive());
  }
  restoreConflictReadAccess(): void { this.conflictReadUnavailable = false; }
  async getAllConflicts(): Promise<ConflictRecord[]> {
    if (this.conflictReadError) throw new Error('preview conflict read failed');
    return !this.conflictReadUnavailable && this.conflict ? [structuredClone(this.conflict)] : [];
  }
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
  async confirmAlignedConflict(_projectId: string): Promise<boolean> {
    // Parity confirmation is also memory-only and never claims remote settlement.
    return false;
  }
  async resolveRemoteTombstoneConflict(_input: { projectId: string; taskIds: readonly string[] }): Promise<boolean> {
    // Narrow capability exists, but the preview has no authoritative settlement.
    return false;
  }
  async resumeConflictResolution(_projectId: string): Promise<boolean> {
    return false;
  }
  async resolveConflictWithPlan(_projectId: string): Promise<boolean> { return false; }
  async refreshConflictSnapshot(projectId: string): Promise<{ success: boolean; conflictDetected: boolean; message: string }> {
    if (this.conflict?.projectId !== projectId) throw new Error('Unexpected preview conflict');
    return this.resyncActiveProject();
  }
  async resyncActiveProject(): Promise<{ success: boolean; conflictDetected: boolean; message: string }> {
    if (this.resyncPending) return new Promise(() => undefined);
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
  getProjectWithCurrentData(projectId: string) {
    return this.conflict?.projectId === projectId ? this.conflict.localProject : undefined;
  }
  async buildLocalBlob(): Promise<{ blob: Blob; deferredCloudUserState: boolean }> {
    const failure = demoStrictExportFailure(this.exportMode);
    if (failure) throw failure;
    this.message.set('此演示只生成内存恢复包，不写入真实数据。');
    const base = demoMemoryRecoveryBlob();
    if (this.reviewEntries().length === 0) return base;
    const legacyRetryReview = this.reviewEntries().map(({ evidenceDigest: _evidenceDigest, ...record }) => record);
    const packageJson = JSON.stringify({
      preview: true,
      note: 'development preview memory fixture; no user data',
      localState: { legacyRetryReview },
    });
    return { blob: new Blob([packageJson], { type: 'application/json' }), deferredCloudUserState: base.deferredCloudUserState };
  }
  async readRawExportEvidence(_projects: () => unknown, context: { ownerUserId: string; authFence: string | null }) {
    if (this.exportMode === 'evidence-failure') throw new Error('演示：原始证据读取失败');
    return demoRawEvidenceRead(context.ownerUserId);
  }
  async readRetryQueueRawEvidenceForFailure(
    expected: { ownerUserId: string; authFence: string | null },
    reason: RetryQueueRawInspectReason,
  ): Promise<RetryQueueRawEvidencePackage> {
    if (this.currentUserId() !== expected.ownerUserId
      || this.captureAuthIdentityFence() !== expected.authFence) {
      throw new Error('演示：RetryQueue 证据导出身份已变化');
    }
    return demoRetryQueueRawEvidence(expected.ownerUserId, reason);
  }
  captureAuthIdentityFence(): string { return DEMO_EXPORT_FENCE; }
  getCurrentSessionGeneration(): number { return 1; }
  isSessionContextCurrent(): boolean { return true; }
  success(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  error(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  warning(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
  info(title: string, body = ''): void { this.message.set(`${title} ${body}`.trim()); }
}

function createFailureFixtures(state: string, rejectDismiss: boolean): DeadLetterItem[] {
  if (state === 'failures-task-write') return [createTaskWriteFailureFixture()];
  if (rejectDismiss || state === 'failures') return [createGenericFailureFixture()];
  if (['failures-focus', 'failures-focus-deferred', 'failures-focus-compare'].includes(state)) return [createFocusConflictFixture()];
  if (state === 'failures-focus-identity') {
    const item = createFocusConflictFixture();
    const reason = 'operation_id_payload_mismatch';
    return [{ ...item, reason, action: { ...item.action, lastError: reason } }];
  }
  if (state === 'failures-task-replay') return [createTaskReplayConflictFixture()];
  return [];
}

function createGenericFailureFixture(): DeadLetterItem {
  const taskId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  return {
    action: { id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityId: taskId,
      entityType: 'task', type: 'update', payload: { task: { id: taskId, title: '保留的任务', content: '', stage: null, parentId: null,
        order: 0, rank: 0, status: 'active', x: 0, y: 0, displayId: '1', createdDate: new Date().toISOString() },
        projectId }, timestamp: Date.now(), retryCount: 0, syncState: 'dead_letter' },
    failedAt: new Date().toISOString(), reason: '演示保存失败',
  };
}

function createTaskWritePendingDeleteAction(): QueuedAction {
  const failed = createTaskWriteFailureFixture();
  return {
    ...failed.action,
    retryCount: 0,
    lastError: undefined,
    errorType: undefined,
    syncState: 'pending_sync',
  };
}

function createTaskWriteFailureFixture(): DeadLetterItem {
  const actionId = crypto.randomUUID();
  const operationId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const failedAt = new Date().toISOString();
  const lastError = 'SYNC_TASK_WRITE_FAILED | task:delete 未完成，且未发现 RetryQueue 接管项';
  return {
    action: {
      id: actionId,
      operationId,
      type: 'delete',
      entityType: 'task',
      entityId: taskId,
      payload: { taskId, projectId, sourceUserId: DEMO_EXPORT_OWNER } as unknown as QueuedAction['payload'],
      timestamp: Date.now(),
      retryCount: 5,
      lastError,
      syncState: 'dead_letter',
      errorType: 'unknown',
    },
    failedAt,
    reason: `超过最大重试次数 (5): ${lastError} | project:${projectId} | task:${taskId} | operation:${operationId}`,
  };
}

function createTaskReplayConflictFixture(): DeadLetterItem {
  const taskId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const now = new Date().toISOString();
  return {
    action: {
      id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update',
      entityType: 'task', entityId: taskId,
      payload: { task: demoTask(taskId, '离线保存的任务', '本地正文仍保留', now), projectId, sourceUserId: DEMO_EXPORT_OWNER } as QueuedAction['payload'],
      timestamp: Date.now(), retryCount: 1, syncState: 'dead_letter',
      lastError: 'SYNC_TASK_REPLAY_IDENTITY_CONFLICT | 任务回放身份冲突，已保留原操作并隔离',
    },
    failedAt: now, reason: 'operation_id_payload_mismatch',
  };
}
function createFocusConflictFixture(): DeadLetterItem {
  const entityId = crypto.randomUUID();
  const retained = '远端专注会话已更新，本地变更已保留等待处理';
  return {
    action: {
      id: crypto.randomUUID(), operationId: crypto.randomUUID(), entityId,
      entityType: 'focus-session', type: 'update',
      payload: { sourceUserId: DEMO_EXPORT_OWNER, record: { id: entityId, userId: DEMO_EXPORT_OWNER, snapshot: {
        savedAt: '2027-01-01T04:29:48Z', focusMode: true, session: { focusSessionId: entityId },
        entries: [{ taskId: crypto.randomUUID(), isMain: true, title: '整理会议记录' }],
      } } } as unknown as DeadLetterItem['action']['payload'],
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

function createRemoteTombstoneConflictFixture(): ConflictRecord {
  const projectId = crypto.randomUUID();
  const ownerUserId = crypto.randomUUID();
  const now = new Date().toISOString();
  const localTime = new Date(Date.now() - 120_000).toISOString();
  const localTask: Task = {
    id: crypto.randomUUID(), title: '待保留的本地任务', content: '云端已删除，本地副本仍需可导出。',
    stage: 0, parentId: null, order: 0, rank: 0, status: 'active', x: 0, y: 0,
    displayId: '7', createdDate: localTime, updatedAt: localTime,
  };
  const tombstone: Task = {
    ...localTask, title: '', content: '', deletedAt: now, updatedAt: now,
  };
  return {
    projectId,
    ownerUserId,
    localProject: {
      id: projectId, name: '云端删除冲突', description: '', createdDate: localTime,
      updatedAt: localTime, version: 41, tasks: [localTask], connections: [],
    },
    remoteSnapshotFresh: false,
    conflictedAt: now,
    localVersion: 41,
    reason: 'version_mismatch',
    acknowledged: false,
    operationConflicts: [{
      actionType: 'task:update', entityType: 'task', entityId: localTask.id, projectId,
      operationId: crypto.randomUUID(), localEntity: localTask, remoteEntity: tombstone,
      code: 'TASK_REMOTE_TOMBSTONE_NEWER',
      message: 'task_tombstones 已永久删除该任务，原 ID 不能复活',
      details: {
        remoteTombstone: { task_id: localTask.id, project_id: projectId, deleted_at: now, deleted_by: ownerUserId },
        localUpdatedAt: localTime, remoteUpdatedAt: now, evidenceKind: 'remote-tombstone',
      },
      conflictedAt: now, reason: 'remote-tombstone',
    }],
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

function createAlignedConflictFixture(record: ConflictRecord): ConflictRecord {
  const now = new Date().toISOString();
  const local: Task = {
    ...record.localProject.tasks[0], title: '真实账号同步验收 1217', content: '本地与云端内容已经一致',
  };
  const remote: Task = { ...local, updatedAt: now, structureRevision: '7' };
  const attemptedLocal: Task = { ...local, title: '更早的失败写入任务', content: '更早的失败写入内容' };
  const localProject = { ...record.localProject, name: '同步对账示例', description: '', tasks: [local], connections: [] };
  const nextVersion = (localProject.version ?? 0) + 3;
  return {
    ...record, localProject,
    remoteProject: { ...record.remoteProject!, name: localProject.name, description: '', version: nextVersion, updatedAt: now, tasks: [remote], connections: [] },
    remoteSnapshotFresh: true, conflictedAt: now, localVersion: localProject.version ?? 0, remoteVersion: nextVersion,
    operationConflicts: [{ actionId: 'preview-aligned-action', actionType: 'task:update', entityType: 'task', entityId: local.id,
      projectId: record.projectId, operationId: 'preview-aligned-operation', localEntity: attemptedLocal, remoteEntity: remote,
      code: 'TASK_REMOTE_NEWER', message: '远端任务更新较新；双方内容现已一致', conflictedAt: now, reason: 'remote-newer',
      details: { currentStoreNewer: true, localSnapshotSource: 'current-store', currentLocalEntity: local } }],
    fieldConflicts: [], conflictedFields: [],
  };
}

function createProjectMetadataConflictFixture(record: ConflictRecord): ConflictRecord {
  const now = new Date().toISOString();
  const localTime = new Date(Date.now() - 120_000).toISOString();
  const baseTask = record.localProject.tasks[0];
  const localTask: Task = {
    ...baseTask,
    title: '同一任务',
    content: '任务内容保持一致',
    updatedAt: localTime,
    displayId: '1',
  };
  const remoteTask: Task = { ...localTask, updatedAt: now, structureRevision: '7' };
  const nextVersion = (record.localProject.version ?? 0) + 1;
  const localProject = {
    ...record.localProject,
    name: '项目元数据差异',
    description: '项目说明保持一致',
    updatedAt: localTime,
    tasks: [localTask],
    connections: [],
  };
  const remoteProject = {
    ...record.remoteProject!,
    name: '项目元数据差异（云端）',
    description: '项目说明保持一致',
    updatedAt: now,
    version: nextVersion,
    tasks: [remoteTask],
    connections: [],
  };
  return {
    ...record,
    localProject,
    remoteProject,
    remoteSnapshotFresh: true,
    conflictedAt: now,
    localVersion: localProject.version ?? 0,
    remoteVersion: nextVersion,
    fieldConflicts: [{
      entityType: 'project',
      entityId: localProject.id,
      field: 'name',
      localValue: JSON.stringify(localProject.name),
      remoteValue: JSON.stringify(remoteProject.name),
      localUpdatedAt: localTime,
      remoteUpdatedAt: now,
      baseUpdatedAt: null,
      baseEvidence: 'unavailable',
      valueTruncated: false,
      source: 'project-sync',
    }],
    operationConflicts: [],
  };
}

function createConnectionOnlyConflictFixture(record: ConflictRecord): ConflictRecord {
  const now = new Date().toISOString();
  const localTime = new Date(Date.now() - 120_000).toISOString();
  const baseTask = record.localProject.tasks[0];
  const localTaskA: Task = {
    ...baseTask,
    title: '任务 A',
    content: '任务内容保持一致',
    updatedAt: localTime,
    displayId: '1',
  };
  const localTaskB: Task = {
    ...localTaskA,
    id: crypto.randomUUID(),
    title: '任务 B',
    order: 1,
    displayId: '2',
  };
  const remoteTaskA: Task = { ...localTaskA, updatedAt: now, structureRevision: '7' };
  const remoteTaskB: Task = { ...localTaskB, updatedAt: now, structureRevision: '7' };
  const connectionId = crypto.randomUUID();
  const localConnection: Connection = {
    id: connectionId,
    source: localTaskA.id,
    target: localTaskB.id,
    title: '本地关系标题',
    description: '同一关系说明',
    updatedAt: localTime,
    identityVersion: 2,
    relationKind: 'dependency',
  };
  const remoteConnection: Connection = {
    ...localConnection,
    title: '云端关系标题',
    updatedAt: now,
  };
  const nextVersion = (record.localProject.version ?? 0) + 1;
  const localProject = {
    ...record.localProject,
    name: '连接差异示例',
    description: '项目信息保持一致',
    updatedAt: localTime,
    tasks: [localTaskA, localTaskB],
    connections: [localConnection],
  };
  const remoteProject = {
    ...record.remoteProject!,
    name: '连接差异示例',
    description: '项目信息保持一致',
    updatedAt: now,
    version: nextVersion,
    tasks: [remoteTaskA, remoteTaskB],
    connections: [remoteConnection],
  };
  return {
    ...record,
    localProject,
    remoteProject,
    remoteSnapshotFresh: true,
    conflictedAt: now,
    localVersion: localProject.version ?? 0,
    remoteVersion: nextVersion,
    fieldConflicts: [{
      entityType: 'connection',
      entityId: connectionId,
      field: 'title',
      localValue: JSON.stringify(localConnection.title),
      remoteValue: JSON.stringify(remoteConnection.title),
      localUpdatedAt: localTime,
      remoteUpdatedAt: now,
      baseUpdatedAt: null,
      baseEvidence: 'unavailable',
      valueTruncated: false,
      source: 'project-sync',
    }],
    operationConflicts: [],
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
function demoTask(id: string, title: string, content: string, now: string): Task {
  return { id, title, content, stage: null, parentId: null, order: 0, rank: 0,
    status: 'active', x: 0, y: 0, displayId: '1', createdDate: now, updatedAt: now };
}

function demoTimestamp(): string { return new Date().toISOString(); }

function demoDigest(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `sha256:${[...bytes].map(value => value.toString(16).padStart(2, '0')).join('')}`;
}

function createActionQueueFixture(): QueuedAction[] {
  const projectId = crypto.randomUUID();
  const now = demoTimestamp();
  return [
    { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task',
      entityId: crypto.randomUUID(), payload: { task: demoTask(crypto.randomUUID(), '保留的本地任务 A', '本地内容 A', now),
        projectId, timestamp: Date.now(), retryCount: 0, syncState: 'pending_sync' } as QueuedAction['payload'],
      timestamp: Date.now(), retryCount: 2, syncState: 'retry_scheduled', lastError: '网络请求超时，远端结果未知', errorType: 'timeout' },
    { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task',
      entityId: crypto.randomUUID(), payload: { task: demoTask(crypto.randomUUID(), '保留的本地任务 B', '本地内容 B', now),
        projectId, timestamp: Date.now(), retryCount: 0, syncState: 'pending_sync' } as QueuedAction['payload'],
      timestamp: Date.now(), retryCount: 0, syncState: 'pending_sync' },
  ];
}

function createProjectActionQueueFixture(projectId: string): QueuedAction[] {
  const timestamp = Date.now();
  return [{
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    type: 'update',
    entityType: 'project',
    entityId: projectId,
    payload: {
      projectId,
      timestamp,
      retryCount: 0,
      syncState: 'pending_sync',
    } as unknown as QueuedAction['payload'],
    timestamp,
    retryCount: 1,
    syncState: 'pending_sync',
    lastError: '项目快照等待同步确认',
    errorType: 'timeout',
  }];
}

function createProjectRetryQueueFixture(project: Project, ownerUserId: string): RetryQueueItem[] {
  return [{
    id: crypto.randomUUID(),
    type: 'project',
    operation: 'upsert',
    data: structuredClone(project),
    projectId: project.id,
    retryCount: 2,
    createdAt: Date.now(),
    sourceUserId: ownerUserId,
    operationId: crypto.randomUUID(),
    lastFailure: {
      errorType: 'unknown',
      message: '项目写入结果未知，等待对账',
      recordedAt: Date.now(),
      remoteOutcome: 'unknown',
    },
  }];
}

function createRetryQueueFixture(): RetryQueueItem[] {
  const now = demoTimestamp();
  return [{ id: crypto.randomUUID(), type: 'task', operation: 'upsert',
    data: demoTask(crypto.randomUUID(), '重试队列中的任务', '重试队列中的本地内容', now),
    projectId: crypto.randomUUID(), retryCount: 1, createdAt: Date.now(),
    sourceUserId: DEMO_EXPORT_OWNER, operationId: crypto.randomUUID(),
    lastFailure: { errorType: 'unknown', message: '远端结果未知，等待对账', recordedAt: Date.now(), remoteOutcome: 'unknown' } }];
}

function createLegacyReviewFixture(): LegacyRetryReviewEntry[] {
  const projectId = crypto.randomUUID();
  const now = demoTimestamp();
  const make = (reason: string, title: string): LegacyRetryReviewEntry => ({
    ownerUserId: DEMO_EXPORT_OWNER,
    reason,
    quarantinedAt: now,
    item: {
      id: crypto.randomUUID(), type: 'task', operation: 'upsert',
      data: demoTask(crypto.randomUUID(), title, `${title}的本地内容`, now),
      projectId, retryCount: 3, createdAt: Date.now(), sourceUserId: DEMO_EXPORT_OWNER,
      operationId: crypto.randomUUID(),
      lastFailure: { errorType: 'unknown', message: '旧版队列项未自动重放', recordedAt: Date.now(), remoteOutcome: 'unknown' },
    },
    evidenceDigest: demoDigest(),
  });
  const crossOwner = make('legacy-owner-unknown', '保留的本地任务 B');
  crossOwner.ownerUserId = 'other-owner';
  crossOwner.item = { ...crossOwner.item, sourceUserId: 'other-owner' };
  return [make('expired-on-load', '保留的本地任务 A'), crossOwner];
}

function createLegacyBlackBoxReviewFixture(): LegacyRetryReviewEntry {
  const now = demoTimestamp();
  const entryId = crypto.randomUUID();
  return {
    ownerUserId: DEMO_EXPORT_OWNER,
    reason: 'expired-on-load',
    quarantinedAt: now,
    item: {
      id: crypto.randomUUID(), type: 'blackbox', operation: 'upsert',
      data: {
        id: entryId,
        projectId: null,
        userId: DEMO_EXPORT_OWNER,
        content: '保留的本地速记',
        date: now.slice(0, 10),
        createdAt: now,
        updatedAt: now,
        isRead: false,
        isCompleted: false,
        isArchived: false,
        deletedAt: null,
      } satisfies BlackBoxEntry,
      retryCount: 3,
      createdAt: Date.now(),
      sourceUserId: DEMO_EXPORT_OWNER,
      operationId: crypto.randomUUID(),
      lastFailure: {
        errorType: 'unknown',
        message: '旧版队列项未自动重放',
        recordedAt: Date.now(),
        remoteOutcome: 'unknown',
      },
    },
    evidenceDigest: demoDigest(),
  };
}

function createLegacyReviewArchiveFixture(): LegacyRetryReviewArchiveRecord[] {
  const [entry] = createLegacyReviewFixture();
  const now = demoTimestamp();
  return [{
    archivedAt: now,
    exportToken: crypto.randomUUID(),
    exportedAt: now,
    evidenceDigest: entry.evidenceDigest,
    operationId: entry.item.operationId,
    id: entry.item.id,
    reason: entry.reason,
    quarantinedAt: entry.quarantinedAt,
    record: entry,
  }];
}

export const DEMO_DASHBOARD_PROVIDERS: Provider[] = [
  DemoDashboardMemoryService,
  SyncQueueStatusProjectionService,
  ...[ActionQueueService, SyncStateService, RetryQueueService, AuthService,
    ConflictStorageService, ProjectOperationService, SyncCoordinatorService,
    ConflictAutoResolverService, ToastService, ProjectStore, ProjectStateService, DisasterBackupService, UserSessionService,
    FocusConflictRecoveryService, TaskReplayIdentityConflictRecoveryService, HistoricalTaskPositionRecoveryService]
    .map(provide => ({ provide, useExisting: DemoDashboardMemoryService })),
];
