import type {
  SentryMetricAttributeValue,
  SentryMetricCounterName,
  SentryMetricDistributionName,
} from '../../../../services/sentry-metrics-policy';
import type { RetryQueueSliceResult } from './retry-queue.types';

interface RetryQueueTelemetryReporter {
  traceOperation<T>(
    options: {
      name: string;
      op: string;
      attributes?: Record<string, string | number | boolean>;
      forceTransaction?: boolean;
      parentSpan?: null;
    },
    callback: () => T,
  ): T;
  recordMetricDistribution(
    name: SentryMetricDistributionName,
    value: number,
    attributes?: Readonly<Record<string, SentryMetricAttributeValue>>,
  ): void;
  recordMetricCount(
    name: SentryMetricCounterName,
    value?: number,
    attributes?: Readonly<Record<string, SentryMetricAttributeValue>>,
  ): void;
}

export async function runObservedRetryQueueRound(
  reporter: RetryQueueTelemetryReporter,
  manualTrigger: boolean,
  execute: () => Promise<RetryQueueSliceResult>,
): Promise<RetryQueueSliceResult> {
  const startedAt = Date.now();
  const trigger = manualTrigger ? 'manual' : 'auto';
  try {
    return await reporter.traceOperation(
      {
        name: 'sync.retry_queue',
        op: 'sync.round',
        ...(manualTrigger ? { forceTransaction: true, parentSpan: null } : {}),
        attributes: {
          'nanoflow.sync.trigger': trigger,
          'nanoflow.sync.manual': manualTrigger,
        },
      },
      async () => {
        const result = await execute();
        const outcome = result.earlyReturnReason
          ? 'blocked'
          : result.remaining === 0
            ? 'success'
            : result.processed > 0 ? 'partial' : 'blocked';
        recordRound(reporter, startedAt, { trigger, result: outcome });
        return result;
      },
    );
  } catch (error) {
    recordRound(reporter, startedAt, { trigger, result: 'failed' });
    throw error;
  }
}

function recordRound(
  reporter: RetryQueueTelemetryReporter,
  startedAt: number,
  attributes: { trigger: 'manual' | 'auto'; result: 'success' | 'partial' | 'blocked' | 'failed' },
): void {
  reporter.recordMetricDistribution(
    'sync.round_duration_ms',
    Math.max(0, Date.now() - startedAt),
    attributes,
  );
  reporter.recordMetricCount('sync.round_total', 1, attributes);
}
