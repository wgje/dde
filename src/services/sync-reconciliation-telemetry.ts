import { normalizeSyncReconciliationDiagnostics, type SyncReconciliationDiagnostics } from '../utils/sync-reconciliation-diagnostics';

export const SYNC_RECONCILIATION_MESSAGE = 'Sync reconciliation needs evidence';
export function buildSyncReconciliationTelemetry(value: unknown) {
  const diagnostics = normalizeSyncReconciliationDiagnostics(value)
    ?? { version: 1 as const, phase: 'comparison' as const, reason: 'proof-inconclusive' as const };
  const tags = { eventType: 'sync_reconciliation_pending', operation: 'task-replay', entityType: 'task',
    phase: diagnostics.phase, reason: diagnostics.reason, receipt: diagnostics.receipt ?? 'not-evaluated' };
  return { message: SYNC_RECONCILIATION_MESSAGE, options: { level: 'warning' as const, tags,
    fingerprint: [SYNC_RECONCILIATION_MESSAGE, tags.phase, tags.reason, tags.receipt] } };
}

interface Reporter { captureMessage(message: string, options: ReturnType<typeof buildSyncReconciliationTelemetry>['options']): unknown }
const reports = new WeakMap<Reporter, Map<string, number>>();
const EXPECTED_REASONS = new Set(['lease-stale', 'session-mismatch', 'session-changed', 'client-unavailable']);
/** At most one payload-free example per diagnostic per ten minutes; ordinary cancellation stays local. */
export function captureSyncReconciliationPending(reporter: Reporter | undefined, diagnostics: SyncReconciliationDiagnostics): void {
  try {
    if (!reporter || EXPECTED_REASONS.has(diagnostics.reason)
      || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
    const telemetry = buildSyncReconciliationTelemetry(diagnostics);
    const key = telemetry.options.fingerprint.join('|');
    let seen = reports.get(reporter);
    if (!seen) { seen = new Map(); reports.set(reporter, seen); }
    const now = Date.now(); const previous = seen.get(key);
    if (previous !== undefined && now >= previous && now - previous < 600_000) return;
    if (seen.size >= 64 && !seen.has(key)) seen.delete(seen.keys().next().value!);
    seen.set(key, now);
    reporter.captureMessage(telemetry.message, telemetry.options);
  } catch { /* Telemetry cannot alter reconciliation, queue persistence or the local edit. */ }
}
