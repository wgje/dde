import type {
  RetryQueueItem,
  RetryQueueItemProcessResult,
  RetryQueueSliceRuntime,
} from './retry-queue.types';

export interface PersistTerminalRetryQueueRemovalOptions {
  runtime: RetryQueueSliceRuntime;
  item: RetryQueueItem;
  reason: string;
  warn: (message: string, data?: unknown) => void;
  persistTerminalRetryEvidence: (
    item: RetryQueueItem,
    reason: string,
  ) => Promise<boolean>;
  failureMessage: string;
  failureDetails: Record<string, unknown>;
  incrementExceededCount?: boolean;
}

export async function persistTerminalRetryQueueRemoval(
  options: PersistTerminalRetryQueueRemovalOptions,
): Promise<RetryQueueItemProcessResult> {
  const {
    runtime,
    item,
    reason,
    warn,
    persistTerminalRetryEvidence,
    failureMessage,
    failureDetails,
    incrementExceededCount = false,
  } = options;

  if (!await persistTerminalRetryEvidence(item, reason)) {
    warn(failureMessage, failureDetails);
    runtime.stoppedByBudget = true;
    return 'break';
  }

  runtime.processedIds.add(item.id);
  if (incrementExceededCount) {
    runtime.exceededCount++;
  }
  runtime.hadTerminalRemoval = true;
  return 'continue';
}

/** Owner identity floor moved to 2: keep the item paused without spending retry budget. */
export function isUpgradePausedRetryQueueItem(item: {
  lastFailure?: { errorType?: string; message?: string } | null;
}): boolean {
  const failure = item.lastFailure;
  if (!failure) return false;
  return failure.errorType === 'UpgradeRequiredError'
    || (typeof failure.message === 'string' && failure.message.trim().toUpperCase() === 'UPGRADE_REQUIRED');
}
/**
 * A recoverable pause keeps the item intact and stops the current slice without
 * spending retry budget. UpgradeRequired is a server rollout boundary; browser
 * suspension and server pressure are infrastructure boundaries.
 */
export function settleRecoverableRetryQueuePause(
  runtime: RetryQueueSliceRuntime,
  item: RetryQueueItem,
  success: boolean,
  retryAttempt: { kind: string },
): RetryQueueItemProcessResult | null {
  if (!success && isUpgradePausedRetryQueueItem(item)) {
    runtime.stoppedByBudget = true;
    return 'break';
  }
  if (
    retryAttempt.kind === 'deferred-browser-suspension'
    || retryAttempt.kind === 'deferred-server-pressure'
  ) {
    runtime.stoppedByBudget = true;
    return 'break';
  }
  return null;
}