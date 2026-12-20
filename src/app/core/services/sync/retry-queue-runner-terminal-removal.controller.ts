import type { RetryQueueItem, RetryQueueItemProcessResult, RetryQueueSliceRuntime } from './retry-queue.types';
import { persistTerminalRetryQueueRemoval } from './retry-queue-runner-apply-result.helpers';

export interface RetryQueueRunnerTerminalRemovalOptions {
  warn(message: string, data?: unknown): void;
  persistTerminalRetryEvidence(item: RetryQueueItem, reason: string): Promise<boolean>;
}

/**
 * Terminal-failure settlement for a replay slice. Evidence is persisted first; only a
 * confirmed write marks the item processed and records the terminal removal.
 */
export class RetryQueueRunnerTerminalRemovalController {
  constructor(private readonly options: RetryQueueRunnerTerminalRemovalOptions) {}

  persistPermanentFailure(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
  ): Promise<RetryQueueItemProcessResult> {
    return this.persistTerminalRemoval(
      runtime,
      item,
      'permanent-failure',
      'RetryQueue 终态证据持久化失败，保留队列项等待后续恢复',
      {
        queueItemId: item.id,
        type: item.type,
        dataId: item.data.id,
        reason: 'permanent-failure',
      },
    );
  }

  persistPermanentErrorFailure(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
    errorMessage: string,
  ): Promise<RetryQueueItemProcessResult> {
    return this.persistTerminalRemoval(
      runtime,
      item,
      'permanent-failure',
      'RetryQueue 永久失败终态证据持久化失败，保留队列项等待后续恢复',
      {
        queueItemId: item.id,
        type: item.type,
        dataId: item.data.id,
        error: errorMessage,
      },
    );
  }

  persistMaxRetries(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
  ): Promise<RetryQueueItemProcessResult> {
    return this.persistTerminalRemoval(
      runtime,
      item,
      'max-retries',
      'RetryQueue 最大重试终态证据持久化失败，保留队列项等待后续恢复',
      {
        queueItemId: item.id,
        type: item.type,
        dataId: item.data.id,
        retryCount: item.retryCount,
      },
      true,
    );
  }

  private persistTerminalRemoval(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
    reason: string,
    failureMessage: string,
    failureDetails: Record<string, unknown>,
    incrementExceededCount = false,
  ): Promise<RetryQueueItemProcessResult> {
    return persistTerminalRetryQueueRemoval({
      runtime,
      item,
      reason,
      failureMessage,
      failureDetails,
      incrementExceededCount,
      warn: (message, data) => this.options.warn(message, data),
      persistTerminalRetryEvidence: (queueItem, terminalReason) =>
        this.options.persistTerminalRetryEvidence(queueItem, terminalReason),
    });
  }
}