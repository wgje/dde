import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRecoveryExportFailureTelemetry, captureRecoveryExportFailure } from './recovery-export-failure-telemetry';

describe('recovery export operational telemetry', () => {
  afterEach(() => vi.restoreAllMocks());
  it('normalizes arbitrary input to bounded categories without customer material', () => {
    const telemetry = buildRecoveryExportFailureTelemetry({ mode: 'private-mode', stage: 'private-stage',
      errorCategory: 'private-category', reason: 'private-reason', payload: 'private-body' });
    expect(telemetry.options.tags).toEqual({ eventType: 'recovery_export_failure', mode: 'full',
      stage: 'unknown', errorCategory: 'unknown', reason: 'export-failed' });
    expect(JSON.stringify(telemetry)).not.toContain('private-');
  });
  it('deduplicates per category for ten minutes without blocking a distinct failure', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const reporter = { captureMessage: vi.fn() };
    const input = { mode: 'full', stage: 'build-blob', errorCategory: 'backup', reason: 'retry-queue-memory-evidence-unproven' };
    captureRecoveryExportFailure(reporter, input);
    captureRecoveryExportFailure(reporter, input);
    captureRecoveryExportFailure(reporter, { ...input, reason: 'retry-queue-item-invalid' });
    expect(reporter.captureMessage).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(601_000);
    captureRecoveryExportFailure(reporter, input);
    expect(reporter.captureMessage).toHaveBeenCalledTimes(3);
  });
  it('never propagates a failed reporter', () => {
    expect(() => captureRecoveryExportFailure({ captureMessage: () => { throw new Error('transport'); } }, {})).not.toThrow();
    expect(() => captureRecoveryExportFailure(null, {})).not.toThrow();
  });
});
