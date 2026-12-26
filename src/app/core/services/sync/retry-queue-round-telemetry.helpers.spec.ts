import { describe, expect, it, vi } from 'vitest';
import { runObservedRetryQueueRound } from './retry-queue-round-telemetry.helpers';

function createReporter() {
  return {
    traceOperation: vi.fn((_options, callback) => callback()),
    recordMetricDistribution: vi.fn(),
    recordMetricCount: vi.fn(),
  };
}

describe('runObservedRetryQueueRound', () => {
  it('wraps automatic and manual rounds in a root-capable span and records bounded metrics', async () => {
    const reporter = createReporter();
    const result = await runObservedRetryQueueRound(reporter, true, async () => ({
      processed: 1,
      remaining: 1,
      durationMs: 12,
      completed: false,
    }));

    expect(result.remaining).toBe(1);
    expect(reporter.traceOperation).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'sync.retry_queue', op: 'sync.round', forceTransaction: true, parentSpan: null }),
      expect.any(Function),
    );
    expect(reporter.recordMetricDistribution).toHaveBeenCalledWith(
      'sync.round_duration_ms',
      expect.any(Number),
      { trigger: 'manual', result: 'partial' },
    );
    expect(reporter.recordMetricCount).toHaveBeenCalledWith(
      'sync.round_total',
      1,
      { trigger: 'manual', result: 'partial' },
    );
  });

  it('records failed rounds without replacing the original exception', async () => {
    const reporter = createReporter();
    const failure = new Error('round failed');
    await expect(runObservedRetryQueueRound(reporter, false, async () => { throw failure; }))
      .rejects.toBe(failure);
    expect(reporter.recordMetricDistribution).toHaveBeenCalledWith(
      'sync.round_duration_ms',
      expect.any(Number),
      { trigger: 'auto', result: 'failed' },
    );
    expect(reporter.recordMetricCount).toHaveBeenCalledWith(
      'sync.round_total',
      1,
      { trigger: 'auto', result: 'failed' },
    );
  });
});
