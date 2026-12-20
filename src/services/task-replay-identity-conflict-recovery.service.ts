import { Injectable, inject } from '@angular/core';
import {
  RetryQueueService,
  TaskSyncOperationsService,
  type RetryQueueItem,
} from '../core-bridge';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { QueueBackupService } from './queue-backup.service';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import {
  readTaskReplayIdentityConflictEvidence,
  type TaskReplayIdentityConflictAttemptEvidence,
} from './action-queue-task-conflict-evidence.helpers';
import {
  buildTaskReplaySupersessionReservation,
  isTaskReplayIdentityConflictDeadLetter,
  taskReplayActionPayload,
  type TaskReplayIdentityConflictArchive,
  type TaskReplayIdentityConflictDecision,
  type TaskReplayRemoteEvidence,
} from './queue-conflict-recovery.helpers';
import { createSyncOperationId } from '../utils/sync-operation-id';
import type { DeadLetterItem } from './action-queue.types';

export type TaskReplayIdentityConflictInspection =
  | {
    status: 'ready';
    item: DeadLetterItem;
    failureEvidence?: TaskReplayIdentityConflictAttemptEvidence;
    retryCandidates: RetryQueueItem[];
    remoteEvidence: TaskReplayRemoteEvidence;
  }
  | {
    status:
      | 'owner-stale'
      | 'source-missing'
      | 'ambiguous'
      | 'storage-unavailable'
      | 'invalid-attempt-evidence'
      | 'retry-queue-unavailable'
      | 'remote-unavailable';
    reason?: string;
  };

export type TaskReplayIdentityConflictRecoveryResult =
  | {
    status: 'resolved';
    decision: TaskReplayIdentityConflictDecision;
    archive: TaskReplayIdentityConflictArchive;
    deadLetters: DeadLetterItem[];
    requeued: boolean;
    keptRetryCandidate: boolean;
  }
  | {
    status:
      | 'owner-stale'
      | 'source-missing'
      | 'ambiguous'
      | 'storage-unavailable'
      | 'invalid-attempt-evidence'
      | 'retry-queue-unavailable'
      | 'remote-unavailable'
      | 'ambiguous-retry-candidates'
      | 'retry-candidate-missing'
      | 'supersession-unsupported'
      | 'retry-queue-reservation-failed'
      | 'dead-letter-requeue-failed'
      | 'invalid-source'
      | 'invalid-evidence'
      | 'identity-conflict'
      | 'missing-conflict-evidence'
      | 'invalid-supersession-token'
      | 'storage-failed';
    reason?: string;
  };

@Injectable({ providedIn: 'root' })
export class TaskReplayIdentityConflictRecoveryService {
  private readonly actionQueue = inject(ActionQueueService);
  private readonly retryQueue = inject(RetryQueueService);
  private readonly taskSyncOps = inject(TaskSyncOperationsService);
  private readonly queueBackup = inject(QueueBackupService);
  private readonly authService = inject(AuthService);
  private readonly logger = inject(LoggerService).category('TaskReplayConflictRecovery');

  /** Read-only comparison evidence for the failed action, live retry candidates, and remote task row. */
  async inspectTaskReplayIdentityConflict(
    itemId: string,
    observed?: DeadLetterItem,
  ): Promise<TaskReplayIdentityConflictInspection> {
    const ownerUserId = this.authService.currentUserId();
    const ownerFence = this.authService.captureAuthIdentityFence();
    const isOwnerCurrent = (): boolean => !!ownerUserId
      && ownerUserId === this.authService.currentUserId()
      && ownerFence === this.authService.captureAuthIdentityFence();
    const item = await this.observedItem(itemId, observed);
    if (item.status !== 'ready') return item;
    const evidence = await this.loadEvidence(item.value, ownerUserId ?? '', isOwnerCurrent);
    if (evidence.status !== 'ready') return evidence;
    return {
      status: 'ready',
      item: item.value,
      ...(evidence.failureEvidence ? { failureEvidence: evidence.failureEvidence } : {}),
      retryCandidates: evidence.retryCandidates,
      remoteEvidence: evidence.remoteEvidence,
    };
  }

  /**
   * Explicitly settle the identity conflict while retaining both the failed operation and candidate
   * payloads. No original operation/payload is rewritten.
   */
  async recoverTaskReplayIdentityConflict(
    itemId: string,
    observed: DeadLetterItem | undefined,
    decision: TaskReplayIdentityConflictDecision,
  ): Promise<TaskReplayIdentityConflictRecoveryResult> {
    const ownerUserId = this.authService.currentUserId();
    const ownerFence = this.authService.captureAuthIdentityFence();
    const isOwnerCurrent = (): boolean => !!ownerUserId
      && ownerUserId === this.authService.currentUserId()
      && ownerFence === this.authService.captureAuthIdentityFence();
    const resolved = await this.observedItem(itemId, observed);
    if (resolved.status !== 'ready') return resolved;
    const item = resolved.value;
    const evidence = await this.loadEvidence(item, ownerUserId ?? '', isOwnerCurrent);
    if (evidence.status !== 'ready') return evidence;
    if (decision === 'keep-retry-candidate-preserve-action'
      && evidence.retryCandidates.length !== 1) {
      return {
        status: evidence.retryCandidates.length === 0
          ? 'retry-candidate-missing'
          : 'ambiguous-retry-candidates',
      };
    }
    if (decision === 'use-action-payload-preserve-conflict'
      && evidence.retryCandidates.some(candidate =>
        candidate.operationId === item.action.operationId)) {
      return { status: 'supersession-unsupported' };
    }

    let supersessionToken: string | undefined;
    if (decision === 'use-action-payload-preserve-conflict'
      && evidence.retryCandidates.length > 0) {
      const archives = await this.queueBackup.restoreTaskReplayIdentityConflictArchives(ownerUserId ?? '');
      if (archives === null) return { status: 'storage-failed' };
      const prior = archives.find(entry =>
        entry.decision === decision
        && canonicalizePersistedValue(entry.item) === canonicalizePersistedValue(item));
      supersessionToken = prior?.supersessionToken ?? createSyncOperationId();
    }

    const removeSource = decision === 'keep-retry-candidate-preserve-action';
    const archiveResult = await this.actionQueue.storage.archiveTaskReplayIdentityConflict(
      item.action.id,
      item,
      {
        decision,
        retryCandidates: evidence.retryCandidates,
        remoteEvidence: evidence.remoteEvidence,
        ...(supersessionToken ? { supersessionToken } : {}),
      },
      removeSource,
    );
    if (!isOwnerCurrent()) return { status: 'owner-stale' };
    if (archiveResult.status !== 'archived' && archiveResult.status !== 'already-archived') {
      return archiveResult.status === 'rejected'
        ? { status: archiveResult.reason }
        : { status: archiveResult.status };
    }

    if (decision === 'keep-retry-candidate-preserve-action') {
      void this.retryQueue.processQueue(undefined, true).catch(error => {
        this.logger.warn('Retained retry candidate processing trigger failed', {
          actionId: item.action.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return {
        status: 'resolved',
        decision,
        archive: archiveResult.archive,
        deadLetters: archiveResult.deadLetters,
        requeued: false,
        keptRetryCandidate: true,
      };
    }

    const reservation = buildTaskReplaySupersessionReservation(archiveResult.archive);
    if (reservation) {
      const reserved = await this.retryQueue.reserveActionQueueSupersession(
        reservation,
        new AbortController().signal,
        evidence.retryCandidates,
      );
      if (!reserved) return { status: 'retry-queue-reservation-failed' };
      if (!isOwnerCurrent()) return { status: 'owner-stale' };
      const requeued = await this.actionQueue.storage.retryDeadLetterWithSupersessions(
        item.action.id,
        item,
        [reservation],
      );
      if (!requeued) return { status: 'dead-letter-requeue-failed' };
    } else {
      const requeued = await this.actionQueue.storage.retryArchivedTaskReplayConflict(
        item.action.id,
        item,
      );
      if (!requeued) return { status: 'dead-letter-requeue-failed' };
    }
    if (!isOwnerCurrent()) return { status: 'owner-stale' };
    return {
      status: 'resolved',
      decision,
      archive: archiveResult.archive,
      deadLetters: this.actionQueue.deadLetterQueue(),
      requeued: true,
      keptRetryCandidate: false,
    };
  }

  private async observedItem(
    itemId: string,
    observed: DeadLetterItem | undefined,
  ): Promise<
    | { status: 'ready'; value: DeadLetterItem }
    | { status: 'source-missing' | 'ambiguous' | 'storage-unavailable' }
  > {
    const result = await this.actionQueue.storage.readDeadLetterForRecovery(itemId, observed);
    if (result.status !== 'ready') return result;
    if (!isTaskReplayIdentityConflictDeadLetter(result.item)) {
      return { status: 'source-missing' };
    }
    return { status: 'ready', value: structuredClone(result.item) };
  }

  private async loadEvidence(
    item: DeadLetterItem,
    ownerUserId: string,
    isOwnerCurrent: () => boolean,
  ): Promise<
    | {
      status: 'ready';
      failureEvidence?: TaskReplayIdentityConflictAttemptEvidence;
      retryCandidates: RetryQueueItem[];
      remoteEvidence: TaskReplayRemoteEvidence;
    }
    | {
      status:
        | 'owner-stale'
        | 'invalid-attempt-evidence'
        | 'retry-queue-unavailable'
        | 'remote-unavailable';
      reason?: string;
    }
  > {
    const payload = taskReplayActionPayload(item);
    if (!payload || !ownerUserId || payload.sourceUserId !== ownerUserId) {
      return { status: 'invalid-attempt-evidence', reason: 'invalid-source-owner' };
    }
    const attempt = readTaskReplayIdentityConflictEvidence({
      action: item.action,
      expectedOwnerUserId: ownerUserId,
      actionType: `task:${item.action.type}` as 'task:create' | 'task:update',
    });
    if (attempt.status === 'invalid') {
      return { status: 'invalid-attempt-evidence', reason: attempt.reason };
    }
    const candidates = await this.retryQueue.inspectTaskReplayIdentityConflictCandidates({
      ownerUserId,
      taskId: payload.task.id,
      projectId: payload.projectId,
    });
    if (!isOwnerCurrent()) return { status: 'owner-stale' };
    if (candidates.status !== 'ready') return { status: 'retry-queue-unavailable' };
    const remote = await this.taskSyncOps.readTaskReplayRemoteEvidence(
      payload.task,
      payload.projectId,
      ownerUserId,
    );
    if (!isOwnerCurrent()) return { status: 'owner-stale' };
    if (remote.status !== 'ready') {
      return { status: 'remote-unavailable', reason: remote.reason };
    }
    return {
      status: 'ready',
      ...(attempt.status === 'valid' ? { failureEvidence: attempt.evidence } : {}),
      retryCandidates: candidates.candidates,
      remoteEvidence: remote.evidence,
    };
  }
}
