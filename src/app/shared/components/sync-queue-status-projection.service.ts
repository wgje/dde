import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { AuthService } from '../../../services/auth.service';
import { RetryQueueService } from '../../core/services/sync/retry-queue.service';
import type { RetryQueueItem } from '../../core/services/sync/retry-queue.types';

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
