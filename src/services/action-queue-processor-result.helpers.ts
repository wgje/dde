import { extractErrorMessage } from '../utils/result';
import { isDatabaseTransactionRetrySqlState } from '../utils/supabase-error';
import type { QueueRetryError } from './action-queue-storage.service';

export type DeferredActionQueueRetry = {
  outcome: 'defer-retry';
  error: QueueRetryError;
};

export type FailedActionQueueRetry = {
  outcome: 'failed';
  error: QueueRetryError;
};

export type ActionQueueProcessorResult = boolean | DeferredActionQueueRetry | FailedActionQueueRetry;

export function buildDeferredActionQueueRetry(error: QueueRetryError): DeferredActionQueueRetry {
  return {
    outcome: 'defer-retry',
    error,
  };
}

export function buildFailedActionQueueRetry(error: QueueRetryError): FailedActionQueueRetry {
  return {
    outcome: 'failed',
    error,
  };
}

export function getProcessorRetryError(result: ActionQueueProcessorResult): QueueRetryError | null {
  if (isDeferredProcessorResult(result) || isFailedProcessorResult(result)) {
    return result.error;
  }

  return null;
}

export function toActionQueueRetryError(error: unknown): QueueRetryError {
  if (error && typeof error === 'object') {
    const maybeError = error as { code?: unknown; message?: unknown; details?: unknown; errorType?: unknown; isRetryable?: unknown };
    const code = typeof maybeError.code === 'string' || typeof maybeError.code === 'number'
      ? String(maybeError.code)
      : undefined;
    const errorType = typeof maybeError.errorType === 'string' ? maybeError.errorType : undefined;
    const isRetryable = typeof maybeError.isRetryable === 'boolean' ? maybeError.isRetryable : undefined;
    const details = maybeError.details && typeof maybeError.details === 'object'
      ? maybeError.details as Record<string, unknown>
      : undefined;
    const sqlState = typeof code === 'string' && isDatabaseTransactionRetrySqlState(code)
      ? code.toUpperCase()
      : undefined;
    const hasEvidence = errorType !== undefined || sqlState !== undefined || isRetryable !== undefined;
    const mergedDetails = hasEvidence
      ? { ...(details ?? {}), ...(errorType ? { errorType } : {}), ...(sqlState ? { sqlState } : {}),
        ...(isRetryable !== undefined ? { isRetryable } : {}) }
      : details;
    return {
      code,
      message: extractErrorMessage(error),
      details: mergedDetails,
    };
  }

  return { message: extractErrorMessage(error) };
}

function isDeferredProcessorResult(result: ActionQueueProcessorResult): result is DeferredActionQueueRetry {
  return typeof result === 'object' && result !== null && result.outcome === 'defer-retry';
}

function isFailedProcessorResult(result: ActionQueueProcessorResult): result is FailedActionQueueRetry {
  return typeof result === 'object' && result !== null && result.outcome === 'failed';
}
