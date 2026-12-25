import { describe, expect, it, vi } from 'vitest';

import type { RecoveryMetricsSnapshot } from './app-lifecycle-orchestrator.types';
import {
  buildRecoveryCompensationReport,
  mergeRecoveryMetrics,
  publishRecoveryMetrics,
} from './app-lifecycle-recovery-metrics.helpers';

describe('app lifecycle recovery metrics helpers', () => {
  it('merges metrics for the same recovery ticket and replaces different tickets', () => {
    const current: RecoveryMetricsSnapshot = {
      ticketId: 'ticket-1',
      reason: 'visibility-threshold',
      interactionReadyMs: 12,
    };

    expect(mergeRecoveryMetrics(current, {
      ticketId: 'ticket-1',
      reason: 'visibility-threshold',
      interactionReadyMs: 12,
      backgroundRefreshMs: 30,
      fastPathHit: false,
    })).toEqual({
      ticketId: 'ticket-1',
      reason: 'visibility-threshold',
      interactionReadyMs: 12,
      backgroundRefreshMs: 30,
      fastPathHit: false,
    });

    expect(mergeRecoveryMetrics(current, {
      ticketId: 'ticket-2',
      reason: 'online',
      interactionReadyMs: 5,
    })).toEqual({
      ticketId: 'ticket-2',
      reason: 'online',
      interactionReadyMs: 5,
    });
  });

  it('builds compensation metrics only for the active recovery ticket', () => {
    const ticket = { id: 'ticket-1', startedAt: 100, mode: 'heavy' as const };

    expect(buildRecoveryCompensationReport({
      currentMetrics: { ticketId: 'ticket-2', reason: 'online', interactionReadyMs: 5 },
      reason: 'visibility-threshold',
      recoveryTicket: ticket,
      interactionReadyMs: 12,
      backgroundRefreshMs: 30,
      fastPathHit: true,
    })).toBeNull();

    expect(buildRecoveryCompensationReport({
      currentMetrics: { ticketId: 'ticket-1', reason: 'visibility-threshold', interactionReadyMs: 12 },
      reason: 'visibility-threshold',
      recoveryTicket: ticket,
      interactionReadyMs: 12,
      backgroundRefreshMs: 30,
      fastPathHit: true,
    })).toEqual({
      ticketId: 'ticket-1',
      reason: 'visibility-threshold',
      interactionReadyMs: 12,
      backgroundRefreshMs: 30,
      fastPathHit: true,
    });
  });

  it('emits each recovery application metric once per ticket while retaining measurements', () => {
    const reporter = {
      setMeasurement: vi.fn(),
      recordMetricDistribution: vi.fn(),
      recordMetricCount: vi.fn(),
    };
    const first = {
      ticketId: 'ticket-metrics-1',
      reason: 'visibility-threshold',
      interactionReadyMs: 12,
      fastPathHit: true,
    } satisfies RecoveryMetricsSnapshot;

    publishRecoveryMetrics(first, reporter);

    expect(reporter.recordMetricDistribution).toHaveBeenCalledTimes(1);
    expect(reporter.recordMetricDistribution).toHaveBeenCalledWith(
      'resume.interaction_ready_ms',
      12,
      { reason: 'visibility-threshold' },
    );
    expect(reporter.recordMetricCount).toHaveBeenCalledWith(
      'resume.fast_path',
      1,
      { reason: 'visibility-threshold', hit: true },
    );

    const backgroundComplete = { ...first, backgroundRefreshMs: 30 };
    publishRecoveryMetrics(backgroundComplete, reporter, first);
    publishRecoveryMetrics({ ...backgroundComplete, backgroundRefreshMs: 40 }, reporter, backgroundComplete);

    expect(reporter.recordMetricDistribution).toHaveBeenCalledTimes(2);
    expect(reporter.recordMetricDistribution).toHaveBeenLastCalledWith(
      'resume.background_refresh_ms',
      30,
      { reason: 'visibility-threshold' },
    );
    expect(reporter.recordMetricCount).toHaveBeenCalledTimes(1);
    expect(reporter.setMeasurement).toHaveBeenCalled();
  });
});
