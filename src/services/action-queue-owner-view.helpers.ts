import type { EnqueueMutationResult } from './action-queue-enqueue-mutation.service';
import type { DurableEnqueueMutationOutcome } from './action-queue-state.helpers';
import type { EnqueueParams, QueuedAction } from './action-queue.types';
import {
  durableLocalWriteReasonFromError,
  type DurableLocalWriteBoundaryFailureReporter,
  type DurableLocalWriteOwnerFence,
  type DurableLocalWriteReason,
} from './durable-local-write-failure-telemetry';
import type { SyncWriterLeaseCapability } from './sync-writer-lease.service';

type PersistQueueMutationForOwner = (
  ownerUserId: string,
  mutateQueue: (queue: QueuedAction[]) => QueuedAction[],
) => Promise<QueuedAction[] | null>;

export type PersistQueueMutationWithRetrySupersession = (
  ownerUserId: string,
  mutateQueue: (queue: QueuedAction[]) => QueuedAction[],
  getCandidateActionIds: () => string[],
  persistWithoutSupersession: () => Promise<QueuedAction[] | null>,
  writerLeaseCapability?: SyncWriterLeaseCapability,
  onPersistenceFailure?: (reason: DurableLocalWriteReason) => void,
) => Promise<QueuedAction[] | null>;

export interface PersistActionQueueCurrentOwnerEnqueueMutationParams {
  ownerUserId: string;
  action: EnqueueParams;
  queuedAction: QueuedAction;
  persistQueueMutationForOwner: PersistQueueMutationForOwner;
  persistQueueMutationWithRetrySupersession?: PersistQueueMutationWithRetrySupersession;
  writerLeaseCapability?: SyncWriterLeaseCapability;
  onPersistenceFailure?: (reason: DurableLocalWriteReason) => void;
  buildCurrentOwnerEnqueueMutation: (
    queue: QueuedAction[],
    action: EnqueueParams,
    queuedAction: QueuedAction,
  ) => EnqueueMutationResult;
}

export async function persistActionQueueCurrentOwnerEnqueueMutation({
  ownerUserId,
  action,
  queuedAction,
  persistQueueMutationForOwner,
  persistQueueMutationWithRetrySupersession,
  writerLeaseCapability,
  onPersistenceFailure,
  buildCurrentOwnerEnqueueMutation,
}: PersistActionQueueCurrentOwnerEnqueueMutationParams): Promise<DurableEnqueueMutationOutcome> {
  const mutationState: { value: EnqueueMutationResult | null } = { value: null };
  const mutateQueue = (queue: QueuedAction[]) => {
    const nextMutation = buildCurrentOwnerEnqueueMutation(queue, action, queuedAction);
    mutationState.value = nextMutation;
    return nextMutation.nextQueue;
  };
  const getCandidateActionIds = () => {
    const mutation = mutationState.value;
    return mutation?.wasEnqueued && !mutation.wasMergeShrunk && mutation.resolvedActionId
      ? [mutation.resolvedActionId]
      : [];
  };
  const persistWithoutSupersession = () => persistQueueMutationForOwner(ownerUserId, mutateQueue);
  const persistedQueue = persistQueueMutationWithRetrySupersession
    ? onPersistenceFailure
      ? await persistQueueMutationWithRetrySupersession(
        ownerUserId, mutateQueue, getCandidateActionIds, persistWithoutSupersession,
        writerLeaseCapability, onPersistenceFailure,
      )
      : writerLeaseCapability
      ? await persistQueueMutationWithRetrySupersession(
        ownerUserId,
        mutateQueue,
        getCandidateActionIds,
        persistWithoutSupersession,
        writerLeaseCapability,
      )
      : await persistQueueMutationWithRetrySupersession(
        ownerUserId,
        mutateQueue,
        getCandidateActionIds,
        persistWithoutSupersession,
      )
    : await persistWithoutSupersession();

  return { persistedQueue, mutation: mutationState.value };
}

export interface EnqueueActionQueueForForeignOwnerParams {
  ownerUserId: string;
  action: EnqueueParams;
  createQueuedAction: (action: EnqueueParams) => QueuedAction;
  persistQueueMutationForOwner: PersistQueueMutationForOwner;
  buildForeignOwnerEnqueueMutation: (
    queue: QueuedAction[],
    action: EnqueueParams,
    queuedAction: QueuedAction,
    ownerUserId: string,
  ) => EnqueueMutationResult;
  logInfo: (message: string, context: Record<string, unknown>) => void;
  onPersistedAction?: (action: QueuedAction) => void;
  captureDurableEnqueueOwnerFence?: (ownerUserId: string) => DurableLocalWriteOwnerFence;
  reportDurableEnqueueFailure?: DurableLocalWriteBoundaryFailureReporter;
}

export async function enqueueActionQueueForForeignOwner({
  ownerUserId,
  action,
  createQueuedAction,
  persistQueueMutationForOwner,
  buildForeignOwnerEnqueueMutation,
  logInfo,
  onPersistedAction,
  captureDurableEnqueueOwnerFence,
  reportDurableEnqueueFailure,
}: EnqueueActionQueueForForeignOwnerParams): Promise<string> {
  const queuedAction = createQueuedAction(action);
  const ownerFence = captureDurableEnqueueOwnerFence?.(ownerUserId)
    ?? (() => true);
  const report = (
    status: 'blocked' | 'failed',
    reason: DurableLocalWriteReason,
  ): void => {
    try {
      reportDurableEnqueueFailure?.({
        ownerUserId,
        stage: 'queue-enqueue',
        reason,
        entityType: action.entityType,
        status,
      }, ownerFence);
    } catch {
      // Telemetry must not change the persisted or returned queue outcome.
    }
  };
  const mutationState: { value: EnqueueMutationResult | null } = { value: null };
  let persistedQueue: QueuedAction[] | null;
  try {
    persistedQueue = await persistQueueMutationForOwner(ownerUserId, queue => {
      const nextMutation = buildForeignOwnerEnqueueMutation(queue, action, queuedAction, ownerUserId);
      mutationState.value = nextMutation;
      return nextMutation.nextQueue;
    });
  } catch (error) {
    let current = false;
    try { current = ownerFence(); } catch { current = false; }
    report('failed', current ? durableLocalWriteReasonFromError(error) : 'owner-stale');
    throw error;
  }
  const mutation = mutationState.value;
  if (!mutation?.resolvedActionId || !persistedQueue) {
    let current = false;
    try { current = ownerFence(); } catch { current = false; }
    report('blocked', !current ? 'owner-stale' : !persistedQueue ? 'storage-failed' : 'invalid-state');
    return '';
  }

  const persistedAction = persistedQueue.find(item => item.id === mutation.resolvedActionId);
  if (persistedAction) onPersistedAction?.(persistedAction);

  logInfo('已将离线操作 durably 写入指定 owner 队列', {
    ownerUserId,
    actionId: mutation.resolvedActionId,
    type: queuedAction.type,
    entityType: queuedAction.entityType,
    entityId: queuedAction.entityId,
  });

  return mutation.resolvedActionId;
}
