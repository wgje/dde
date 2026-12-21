import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureSyncReconciliationPending, buildSyncReconciliationTelemetry } from './sync-reconciliation-telemetry';

describe('reconciliation telemetry budget and privacy', () => {
  afterEach(() => vi.restoreAllMocks());
  it('reports one example per diagnostic per ten minutes rather than one per queued operation', () => {
    const reporter = { captureMessage: vi.fn() };
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const diagnostic = { version: 1 as const, phase: 'remote-row' as const, reason: 'remote-row-incomplete' as const };
    for (let i = 0; i < 100; i++) captureSyncReconciliationPending(reporter, diagnostic);
    expect(reporter.captureMessage).toHaveBeenCalledTimes(1);
    now.mockReturnValue(601000);
    captureSyncReconciliationPending(reporter, diagnostic);
    expect(reporter.captureMessage).toHaveBeenCalledTimes(2);
    now.mockReturnValue(0);
    captureSyncReconciliationPending(reporter, diagnostic);
    expect(reporter.captureMessage).toHaveBeenCalledTimes(3);
  });
  it('keeps expected owner/lease changes and offline reads local', () => {
    const reporter = { captureMessage: vi.fn() };
    captureSyncReconciliationPending(reporter, { version: 1, phase: 'session', reason: 'session-changed' });
    captureSyncReconciliationPending(reporter, { version: 1, phase: 'input', reason: 'lease-stale' });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    captureSyncReconciliationPending(reporter, { version: 1, phase: 'remote-row', reason: 'proof-read-failed' });
    expect(reporter.captureMessage).not.toHaveBeenCalled();
  });
  it('never exports customer data, identity, raw error text, or imported fingerprint values', () => {
    const result = buildSyncReconciliationTelemetry({ version: 1, phase: 'remote-row', reason: 'remote-row-incomplete',
      content: 'private-body', taskId: 'private-id', message: 'private-error' });
    expect(JSON.stringify(result)).not.toContain('private-');
    expect(result.options.tags).toMatchObject({ reason: 'remote-row-incomplete' });
    expect(JSON.stringify(buildSyncReconciliationTelemetry({ phase: 'private-body' }))).not.toContain('private-');
    expect(() => captureSyncReconciliationPending({ captureMessage: () => { throw Error('transport'); } },
      { version: 1, phase: 'receipt', reason: 'receipt-invalid' })).not.toThrow();
  });
});
