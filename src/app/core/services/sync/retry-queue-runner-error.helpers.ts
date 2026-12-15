import { isBrowserNetworkSuspendedError, isBrowserNetworkSuspendedWindow } from '../../../../utils/browser-network-suspension';
import { isPermanentFailureError } from '../../../../utils/permanent-failure-error';
import { isRetryDeferredError } from '../../../../utils/retry-deferred-error';
import { classifyRetryQueueAuthBoundaryError, isRetryQueueServerPressureError } from './retry-queue-processing';
import type { RetryQueueItem, RetryQueueItemProcessResult, RetryQueueSliceRuntime } from './retry-queue.types';

export type RetryQueueItemErrorResult =
  | RetryQueueItemProcessResult
  | 'deferred-browser-suspension'
  | 'deferred-server-pressure'
  | 'retry-failed';

export interface RetryQueueItemErrorHandlingDeps {
  handlePermanent(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
    error: unknown,
  ): Promise<RetryQueueItemProcessResult>;
  isSettlementCurrent(runtime: RetryQueueSliceRuntime): boolean;
  deferServerPressure(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
    error: unknown,
  ): Promise<'break' | 'deferred-server-pressure'>;
  classifyErrorType(error: Error): string;
  recordCircuitFailure(errorType: string): void;
  logInfo(message: string, data: unknown): void;
  logError(message: string, error: unknown): void;
  checkCircuitBreaker(): boolean;
  warn(message: string, data?: unknown): void;
}

/** Classifies a replay error into a slice outcome; every branch is explicit. */
export async function handleRetryQueueItemErrorWithDeps(
  deps: RetryQueueItemErrorHandlingDeps,
  runtime: RetryQueueSliceRuntime,
  item: RetryQueueItem,
  error: unknown,
): Promise<RetryQueueItemErrorResult> {
  if (isPermanentFailureError(error)) {
    return await deps.handlePermanent(runtime, item, error);
  }
  if (isRetryDeferredError(error)) {
    deps.logInfo('重试项受控延后，保留等待后续合并或恢复', { type: item.type, id: item.data.id });
    return 'deferred-browser-suspension';
  }
  if (isBrowserNetworkSuspendedError(error) || isBrowserNetworkSuspendedWindow()) {
    deps.logInfo('浏览器网络挂起，保留当前重试项等待恢复', { type: item.type, id: item.data.id });
    return 'deferred-browser-suspension';
  }
  const authBoundary = classifyRetryQueueAuthBoundaryError(error);
  if (authBoundary.kind === 'pause') {
    deps.logInfo('鉴权边界错误，停止本轮重试切片并保留队列项等待会话恢复', {
      type: item.type,
      id: item.data.id,
      reason: authBoundary.reason,
    });
    runtime.stoppedByBudget = true;
    return 'break';
  }
  if (isRetryQueueServerPressureError(error)) {
    if (!deps.isSettlementCurrent(runtime)) {
      deps.warn('owner/session 已切换，忽略旧 RetryQueue 切片的晚到未知结果并保留原 owner 条目', {
        queueItemId: item.id,
        type: item.type,
        dataId: item.data.id,
        sourceUserId: item.sourceUserId,
      });
      return 'break';
    }
    return await deps.deferServerPressure(runtime, item, error);
  }
  const errorType = (error as { errorType?: string })?.errorType || deps.classifyErrorType(error as Error);
  deps.recordCircuitFailure(errorType);
  deps.logError('重试失败', error);
  if (!deps.checkCircuitBreaker()) {
    deps.warn('熔断器触发，停止本轮队列处理');
    return 'break';
  }
  return 'retry-failed';
}