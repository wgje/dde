import type {
  ConnectionPayload,
  OutboxSyncState,
  QueuedAction,
  TaskDeletePayload,
  TaskPayload,
} from './action-queue.types';
import {
  classifyQueueRetryError,
  LOCAL_QUEUE_CONFIG,
  type QueueRetryError,
} from './action-queue-storage.helpers';
import {
  formatRetryError as formatRetryErrorPure,
  isAuthPendingRetryError as isAuthPendingRetryErrorPure,
  normalizeRetryError as normalizeRetryErrorPure,
} from './action-queue-retry-serialization';
import { preserveTaskConflictEvidenceErrorMessage } from './action-queue-task-conflict-evidence.helpers';

export type FailedActionSettlement = {
  errorMessage: string;
  errorType: ReturnType<typeof classifyQueueRetryError>;
  shouldDeadLetter: boolean;
  syncState: OutboxSyncState;
};

export function isRecoverableTaskAuthPendingError(
  action: QueuedAction,
  error: QueueRetryError,
): boolean {
  if (action.entityType !== 'task' || (action.type !== 'create' && action.type !== 'update')) {
    return false;
  }

  const payload = action.payload as Partial<TaskPayload> | null | undefined;
  const task = payload && typeof payload === 'object' ? payload.task : undefined;
  const taskId = task && typeof task === 'object' && typeof task.id === 'string'
    ? task.id
    : '';
  if (!taskId || action.entityId !== taskId || error.code !== 'SYNC_AUTH_PENDING') {
    return false;
  }

  const details = error.details;
  if (!details || details['reason'] !== 'auth-pending'
    || details['actionType'] !== `task:${action.type}`
    || details['taskId'] !== taskId
    || details['entityId'] !== taskId) {
    return false;
  }

  return (details['deferred'] === undefined || details['deferred'] === true)
    && (details['retryable'] === undefined || details['retryable'] === true);
}

export function createFailedActionSettlement(
  existingAction: QueuedAction,
  error: string | QueueRetryError,
): FailedActionSettlement {
  const normalizedError = normalizeRetryErrorPure(error);
  const errorMessage = preserveTaskConflictEvidenceErrorMessage(
    existingAction.lastError,
    formatRetryErrorPure(normalizedError),
  );
  const errorType = classifyQueueRetryError(normalizedError);

  return {
    errorMessage,
    errorType,
    shouldDeadLetter:
      errorType === 'business'
      || errorType === 'permission'
      || (errorType !== 'deferred' && existingAction.retryCount >= LOCAL_QUEUE_CONFIG.MAX_RETRIES),
    syncState: errorType === 'deferred'
      && isAuthPendingRetryErrorPure(normalizedError)
      && !isRecoverableTaskAuthPendingError(existingAction, normalizedError)
      ? 'blocked_by_auth'
      : 'retry_scheduled',
  };
}

export function buildFailedActionRetryQueue(
  queue: QueuedAction[],
  actionId: string,
  settlement: FailedActionSettlement,
): QueuedAction[] {
  return queue.map(item => item.id === actionId
    ? {
        ...item,
        retryCount:
          settlement.errorType === 'deferred'
            ? item.retryCount
            : item.retryCount + 1,
        lastError: settlement.errorMessage,
        errorType: settlement.errorType,
        syncState: settlement.syncState,
      }
    : item
  );
}

export function shouldKeepAfterProjectDeleteSettlement(
  action: QueuedAction,
  projectId: string,
  actionId?: string,
): boolean {
  if (actionId && action.id === actionId) {
    return false;
  }

  if (action.entityType === 'project' && action.entityId === projectId) {
    return false;
  }

  if (action.entityType === 'task') {
    const payload = action.payload as TaskPayload | TaskDeletePayload;
    return payload.projectId !== projectId;
  }

  if (action.entityType === 'connection') {
    const payload = action.payload as ConnectionPayload;
    return payload.projectId !== projectId;
  }

  return true;
}
