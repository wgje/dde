/**
 * RetryQueue supersession continuation.
 *
 * Global gate failures (bridge / lease / owner snapshot / reservation evidence)
 * keep the existing whole-slice stop. Positive structural fences only park the
 * affected entity or project so unrelated entities keep draining. Retry budget
 * (retryCount) and queue metadata are never touched here.
 */
import { SYNC_CONFIG } from '../../../../config/sync.config';
import type { LeaseHandle } from '../../../../services/sync-writer-lease.service';
import type { RetryQueueSupersessionReplayDecision } from './retry-queue-action-queue-supersession.controller';
import type { RetryQueueItem, RetryQueueSliceRuntime } from './retry-queue.types';

export type RetryQueueSupersessionContinuationOutcome =
  | 'proceed'
  | 'break'
  | 'defer-entity'
  | 'defer-project';

export interface RetryQueueSupersessionContinuationResult {
  outcome: RetryQueueSupersessionContinuationOutcome;
  item: RetryQueueItem;
}

export interface RetryQueueSupersessionContinuationOptions {
  decide: (
    item: RetryQueueItem,
    lease: LeaseHandle | null,
  ) => Promise<RetryQueueSupersessionReplayDecision>;
  findPersistedItem: (queueItemId: string) => RetryQueueItem | undefined;
  getQueueViewGeneration: () => number;
}

export class RetryQueueSupersessionContinuationController {
  constructor(private readonly options: RetryQueueSupersessionContinuationOptions) {}

  async beforeReplay(
    item: RetryQueueItem,
    runtime: RetryQueueSliceRuntime,
  ): Promise<RetryQueueSupersessionContinuationResult> {
    return this.map(await this.options.decide(item, runtime.leaseHandle), item, runtime);
  }

  /** Only an awaited unknown-outcome reconciliation can expose a new fence window. */
  async afterReconcile(
    item: RetryQueueItem,
    pendingUnknownOutcome: boolean,
    runtime: RetryQueueSliceRuntime,
  ): Promise<RetryQueueSupersessionContinuationResult> {
    const decision = pendingUnknownOutcome ? await this.options.decide(item, runtime.leaseHandle) : 'proceed';
    const continuation = this.map(decision, item, runtime);
    return continuation.outcome === 'proceed'
      ? this.continueUnlessExpired(continuation.item, runtime)
      : continuation;
  }

  private map(
    decision: RetryQueueSupersessionReplayDecision,
    item: RetryQueueItem,
    runtime: RetryQueueSliceRuntime,
  ): RetryQueueSupersessionContinuationResult {
    if (decision === 'proceed') return { outcome: 'proceed', item };
    if (decision === 'proceed-after-clear') {
      runtime.generation = this.options.getQueueViewGeneration();
      return this.continueUnlessExpired(this.options.findPersistedItem(item.id) ?? item, runtime);
    }
    if (decision === 'defer') {
      runtime.stoppedByBudget = true;
      return { outcome: 'break', item };
    }
    // Positive structural fence: keep the slice incomplete so continuation retries,
    // but let the caller keep draining unrelated entities.
    runtime.stoppedByBudget = true;
    return { outcome: decision, item };
  }

  private continueUnlessExpired(
    item: RetryQueueItem,
    runtime: RetryQueueSliceRuntime,
  ): RetryQueueSupersessionContinuationResult {
    if (item.actionQueueSupersessions?.length || Date.now() - item.createdAt <= SYNC_CONFIG.MAX_RETRY_ITEM_AGE) {
      return { outcome: 'proceed', item };
    }
    // Archive from the next slice's durable preimage before any new dispatch.
    runtime.stoppedByBudget = true;
    return { outcome: 'break', item };
  }
}
