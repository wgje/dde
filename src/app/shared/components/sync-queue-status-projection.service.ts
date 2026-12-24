import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { AuthService } from '../../../services/auth.service';
import { RetryQueueService } from '../../core/services/sync/retry-queue.service';
import type { RetryQueueItem } from '../../core/services/sync/retry-queue.types';
import { isStructuralTaskPayload, type QueuedAction, type TaskPayload } from '../../../services/action-queue.types';
import { buildActionQueuePayloadSignature } from '../../../services/action-queue-identity.helpers';
import type { Task } from '../../../models';

/** The handoff can put one operation in both queues until its source settles. */
export function countTaskHandoffOverlap(
  ownerUserId: string | null,
  actions: readonly QueuedAction[],
  retries: readonly RetryQueueItem[],
): number {
  if (!ownerUserId) return 0;
  const taskActions = actions.filter(action => action.entityType === 'task'
    && (action.type === 'create' || action.type === 'update'));
  const sources = new Map(taskActions.map(action => [action.operationId, action]));
  const sourcesById = new Map(taskActions.map(action => [action.id, action]));
  let overlap = 0;
  for (const retry of retries) {
    if (retry.type !== 'task' || retry.operation !== 'upsert' || retry.sourceUserId !== ownerUserId
      || !retry.operationId || !retry.projectId) continue;
    if (hasConfirmedTaskSuccessor(retry, sourcesById, ownerUserId)) {
      overlap++;
      continue;
    }
    const source = sources.get(retry.operationId);
    if (!source || source.entityId !== retry.data?.id || !isMatchingTaskHandoff(source, retry, ownerUserId)) continue;
    sources.delete(retry.operationId);
    overlap++;
  }
  return overlap;
}

function hasConfirmedTaskSuccessor(
  retry: RetryQueueItem, sources: ReadonlyMap<string, QueuedAction>, ownerUserId: string,
): boolean {
  return retry.actionQueueSupersessions?.some(reservation => {
    const source = sources.get(reservation.actionId);
    const payload = source?.payload as TaskPayload | undefined;
    if (reservation.ownerUserId !== ownerUserId || reservation.entityType !== 'task'
      || reservation.entityId !== retry.data?.id || source?.entityId !== reservation.entityId
      || source.operationId !== reservation.actionOperationId || payload?.sourceUserId !== ownerUserId
      || payload.projectId !== retry.projectId || payload.task?.id !== reservation.entityId
      || !reservation.retryItems.some(item => item.id === retry.id && item.operationId === retry.operationId)) return false;
    try {
      const signature = buildActionQueuePayloadSignature(reservation);
      return source.retryQueueSupersessions?.some(confirmed =>
        buildActionQueuePayloadSignature(confirmed) === signature) === true;
    } catch {
      return false;
    }
  }) === true;
}

function isMatchingTaskHandoff(source: QueuedAction, retry: RetryQueueItem, ownerUserId: string): boolean {
  const payload = source.payload as TaskPayload | null;
  if (payload?.sourceUserId !== ownerUserId || payload.projectId !== retry.projectId
    || payload.task?.id !== source.entityId || payload.writeIntent !== retry.writeIntent
    || isStructuralTaskPayload(payload)) return false;
  try {
    const { displayId: _sourceDisplayId, ...sourceTask } = payload.task;
    const { displayId: _retryDisplayId, ...retryTask } = retry.data as Task;
    return buildActionQueuePayloadSignature(sourceTask) === buildActionQueuePayloadSignature(retryTask);
  } catch {
    return false;
  }
}

interface RetryQueueOwnerSnapshot {
  readonly status: 'ready' | 'unknown';
  readonly items?: readonly RetryQueueItem[];
}

interface RetryQueueProjectionSource {
  getOwnerItemsSnapshot?: (ownerUserId: string) => RetryQueueOwnerSnapshot;
  getItems?: () => RetryQueueItem[];
  subscribeToPendingWriteStateChanges?: (listener: () => void) => (() => void) | void;
}

export interface SyncQueueStatusProjectionState {
  readonly ownerScoped: boolean;
  readonly ready: boolean;
  readonly items: readonly RetryQueueItem[];
}

/**
 * Owner-scoped read model for sidebar/dashboard queue status.
 *
 * Retry execution remains authoritative in RetryQueueService. This projection only
 * reads its owner snapshot and lets UI surfaces distinguish "confirmed empty" from
 * "owner storage has not hydrated yet" instead of treating both as zero.
 */
@Injectable({ providedIn: 'root' })
export class SyncQueueStatusProjectionService {
  private readonly authService = inject(AuthService);
  private readonly retryQueue = inject(RetryQueueService);
  private readonly destroyRef = inject(DestroyRef, { optional: true });
  private readonly stateRevision = signal(0);

  readonly projection = computed<SyncQueueStatusProjectionState>(() => {
    this.stateRevision();
    const ownerUserId = this.authService.currentUserId();
    const source = this.retryQueue as unknown as RetryQueueProjectionSource;
    if (typeof source.getOwnerItemsSnapshot === 'function') {
      if (!ownerUserId) {
        return { ownerScoped: true, ready: false, items: [] };
      }
      try {
        const snapshot = source.getOwnerItemsSnapshot(ownerUserId);
        if (snapshot?.status === 'ready' && Array.isArray(snapshot.items)) {
          return { ownerScoped: true, ready: true, items: snapshot.items };
        }
      } catch {
        // Unknown owner storage stays fail-closed until a later notification re-evaluates it.
      }
      return { ownerScoped: true, ready: false, items: [] };
    }

    // Compatibility for older providers and preview/test doubles that only expose getItems().
    try {
      const items = typeof source.getItems === 'function' ? source.getItems() : null;
      return {
        ownerScoped: false,
        ready: Array.isArray(items),
        items: Array.isArray(items) ? items : [],
      };
    } catch {
      return { ownerScoped: false, ready: false, items: [] };
    }
  });

  constructor() {
    const source = this.retryQueue as unknown as RetryQueueProjectionSource;
    const subscribe = source.subscribeToPendingWriteStateChanges;
    if (typeof subscribe !== 'function') return;
    try {
      const unsubscribe = subscribe.call(this.retryQueue, () => {
        this.stateRevision.update(revision => revision + 1);
      });
      if (typeof unsubscribe === 'function') {
        this.destroyRef?.onDestroy(unsubscribe);
      }
    } catch {
      // A missing/unsupported subscription must not break status rendering.
    }
  }
}
