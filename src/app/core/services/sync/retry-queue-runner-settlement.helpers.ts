import { areStrictRefreshIdentitiesEqual } from './retry-queue-fingerprint';
import type { RetryQueueItem, RetryQueueSliceRuntime } from './retry-queue.types';

export interface RetryQueueSliceSettlementDeps {
  findPersistedItem(queueItemId: string): RetryQueueItem | undefined;
  getQueueViewGeneration(): number;
  warn(message: string, data?: unknown): void;
}

/** A lost sync-writer lease always stops the slice and keeps unsettled rows. */
export function shouldStopRetryQueueSliceForLeaseLoss(
  runtime: RetryQueueSliceRuntime,
  warn: (message: string) => void,
): boolean {
  if (runtime.leaseHandle?.signal?.aborted !== true) {
    return false;
  }
  runtime.stoppedByBudget = true;
  warn('sync writer lease 已丢失，停止 RetryQueue 本轮切片并保留未结算项');
  return true;
}

/**
 * A null strict identity is unprovable and never "current": stop the slice and keep
 * the persisted row instead of settling against a preimage we cannot compare.
 */
export function isRetryQueueSliceSettlementCurrent(
  deps: RetryQueueSliceSettlementDeps,
  runtime: RetryQueueSliceRuntime,
  item?: RetryQueueItem,
): boolean {
  const currentItem = item ? deps.findPersistedItem(item.id) : undefined;
  const itemIsCurrent = !item || (!!currentItem
    && areStrictRefreshIdentitiesEqual(currentItem, item));
  if (runtime.generation === deps.getQueueViewGeneration() && itemIsCurrent) return true;
  runtime.stoppedByBudget = true;
  if (item && !itemIsCurrent) deps.warn('RetryQueue snapshot changed during async processing', {
    queueItemId: item.id,
    operationId: item.operationId,
    currentOperationId: currentItem?.operationId,
  });
  return false;
}
