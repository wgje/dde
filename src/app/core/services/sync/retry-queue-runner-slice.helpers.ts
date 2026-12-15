import {
  getRemainingBrowserNetworkResumeDelayMs,
  isBrowserNetworkSuspendedWindow,
} from '../../../../utils/browser-network-suspension';
import type { RetryQueueProcessDecision } from './retry-queue-processing';
import type {
  RetryQueueBlockedSummary,
  RetryQueueEarlyReturnReason,
  RetryQueueItem,
  RetryQueueSliceResult,
  RetryQueueSliceRuntime,
} from './retry-queue.types';

export interface RetryQueueSliceResultParams {
  startedAt: number;
  completed: boolean;
  processed?: number;
  remaining: number;
  now?: number;
  earlyReturnReason?: RetryQueueEarlyReturnReason;
  blocked?: RetryQueueBlockedSummary;
}

export function createRetryQueueSliceResult({
  startedAt,
  completed,
  processed = 0,
  remaining,
  now = Date.now(),
  earlyReturnReason,
  blocked,
}: RetryQueueSliceResultParams): RetryQueueSliceResult {
  const result: RetryQueueSliceResult = {
    processed,
    remaining,
    durationMs: now - startedAt,
    completed,
  };
  if (earlyReturnReason) result.earlyReturnReason = earlyReturnReason;
  if (blocked) result.blocked = blocked;
  return result;
}

export function shouldStopRetryQueueSliceForBudget(
  runtime: Pick<RetryQueueSliceRuntime, 'processedCount' | 'maxItems' | 'startedAt' | 'maxDurationMs'>,
  now = Date.now(),
): boolean {
  return runtime.processedCount >= runtime.maxItems ||
    (now - runtime.startedAt >= runtime.maxDurationMs && runtime.processedCount > 0);
}

export function createBlockedRetryQueueSliceResult(input: {
  startedAt: number;
  completed: boolean;
  reason: RetryQueueEarlyReturnReason;
  queue: readonly RetryQueueItem[];
  now?: number;
}): RetryQueueSliceResult {
  const blocked: RetryQueueBlockedSummary | undefined = input.queue.length === 0
    ? undefined
    : {
        total: input.queue.length,
        byReason: { [input.reason]: input.queue.length },
        items: input.queue.map(item => ({
          itemId: item.id,
          reason: input.reason,
          entityType: item.type,
          operation: item.operation,
          retryCount: item.retryCount,
          ...(item.lastFailure?.remoteOutcome
            ? { remoteOutcome: item.lastFailure.remoteOutcome }
            : {}),
        })),
      };
  return createRetryQueueSliceResult({
    startedAt: input.startedAt,
    completed: input.completed,
    remaining: input.queue.length,
    now: input.now,
    earlyReturnReason: input.reason,
    blocked,
  });
}

export interface RetryQueueEarlyGateInput {
  startedAt: number;
  queue: readonly RetryQueueItem[];
  writeBlocked: boolean;
  unknownOutcomeStorageUncertain: boolean;
  processDecision: RetryQueueProcessDecision;
  suspendedWindowResult: RetryQueueSliceResult | null;
  releaseStaleLock: () => void;
  recoverStaleLock: () => Promise<RetryQueueSliceResult | null>;
}

export async function resolveRetryQueueEarlyGate(
  input: RetryQueueEarlyGateInput,
): Promise<RetryQueueSliceResult | null> {
  if (input.writeBlocked) {
    return createBlockedRetryQueueSliceResult({ ...input, completed: true, reason: 'write-guard-blocked' });
  }
  if (input.unknownOutcomeStorageUncertain) {
    return createBlockedRetryQueueSliceResult({ ...input, completed: false, reason: 'reconciliation-pending' });
  }
  if (!input.processDecision.allowed && input.processDecision.reason === 'offline-or-circuit-open') {
    input.releaseStaleLock();
    return createBlockedRetryQueueSliceResult({
      ...input,
      completed: true,
      reason: input.processDecision.reason,
    });
  }
  if (input.suspendedWindowResult) return input.suspendedWindowResult;
  if (!input.processDecision.allowed) {
    const staleLockRecovery = await input.recoverStaleLock();
    if (staleLockRecovery) return staleLockRecovery;
    if (input.processDecision.reason === 'empty') {
      return createRetryQueueSliceResult({
        startedAt: input.startedAt,
        completed: true,
        remaining: input.queue.length,
      });
    }
    return createBlockedRetryQueueSliceResult({
      ...input,
      completed: input.processDecision.reason !== 'already-processing',
      reason: input.processDecision.reason,
    });
  }
  return null;
}

export interface RetryQueueSliceCompletionLogEntry {
  processedCount: number;
  successCount: number;
  expiredCount: number;
  remainingCount: number;
  maxItems: number | null;
  maxDurationMs: number | null;
  durationMs: number;
  stoppedByBudget: boolean;
}

export interface RetryQueueSliceCompletionSummary {
  result: RetryQueueSliceResult;
  logEntry: RetryQueueSliceCompletionLogEntry | null;
}

type RetryQueueSliceCompletionRuntime = Pick<
  RetryQueueSliceRuntime,
  | 'startedAt'
  | 'processedCount'
  | 'successfulReplayCount'
  | 'expiredIds'
  | 'maxItems'
  | 'maxDurationMs'
  | 'stoppedByBudget'
>;

export function createRetryQueueSliceCompletionSummary(
  runtime: RetryQueueSliceCompletionRuntime,
  remaining: number,
  now = Date.now(),
): RetryQueueSliceCompletionSummary {
  const durationMs = now - runtime.startedAt;

  return {
    result: {
      processed: runtime.processedCount,
      remaining,
      durationMs,
      completed: !runtime.stoppedByBudget,
    },
    logEntry: runtime.processedCount > 0
      ? {
          processedCount: runtime.processedCount,
          successCount: runtime.successfulReplayCount,
          expiredCount: runtime.expiredIds.size,
          remainingCount: remaining,
          maxItems: Number.isFinite(runtime.maxItems) ? runtime.maxItems : null,
          maxDurationMs: Number.isFinite(runtime.maxDurationMs) ? runtime.maxDurationMs : null,
          durationMs,
          stoppedByBudget: runtime.stoppedByBudget,
        }
      : null,
  };
}

export interface RetryQueueManualResumeWaitOptions {
  isManualTrigger: boolean;
  isLifecycleClosed: () => boolean;
  isSuspendedWindow?: () => boolean;
  getRemainingDelayMs?: () => number;
  wait?: (delayMs: number) => Promise<void>;
}

export type RetryQueueManualResumeWaitResult = 'continue' | 'closed';

function waitForDelay(delayMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, delayMs));
}

export async function waitForManualRetryQueueResumeWindow({
  isManualTrigger,
  isLifecycleClosed,
  isSuspendedWindow = isBrowserNetworkSuspendedWindow,
  getRemainingDelayMs = getRemainingBrowserNetworkResumeDelayMs,
  wait = waitForDelay,
}: RetryQueueManualResumeWaitOptions): Promise<RetryQueueManualResumeWaitResult> {
  if (!isManualTrigger) {
    return 'continue';
  }

  while (isSuspendedWindow()) {
    const delayMs = Math.max(0, getRemainingDelayMs());
    if (delayMs <= 0) {
      break;
    }
    await wait(delayMs);
    if (isLifecycleClosed()) {
      return 'closed';
    }
  }

  return 'continue';
}

