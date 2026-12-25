/** Bounded, payload-free evidence. Local queue identity stays in its existing owner envelope. */
export const SYNC_RECONCILIATION_PHASES = [
  'input', 'client', 'session', 'tombstone', 'remote-row', 'comparison', 'receipt', 'protocol',
] as const;
export const SYNC_RECONCILIATION_REASONS = [
  'invalid-input', 'lease-stale', 'client-unavailable', 'session-mismatch', 'session-changed',
  'proof-read-failed', 'remote-identity-mismatch', 'expected-row-invalid', 'remote-row-incomplete',
  'timestamp-unproven', 'receipt-invalid', 'protocol-unavailable', 'protocol-probe-deferred', 'unsupported-fields',
  'remote-absent', 'proof-inconclusive',
] as const;
export interface SyncReconciliationDiagnostics {
  version: 1;
  phase: typeof SYNC_RECONCILIATION_PHASES[number];
  reason: typeof SYNC_RECONCILIATION_REASONS[number];
  receipt?: 'exact' | 'missing' | 'invalid';
}

/** Imports and remote responses cannot inject arbitrary customer text into telemetry. */
export function normalizeSyncReconciliationDiagnostics(value: unknown): SyncReconciliationDiagnostics | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record['version'] !== 1
    || !SYNC_RECONCILIATION_PHASES.includes(record['phase'] as SyncReconciliationDiagnostics['phase'])
    || !SYNC_RECONCILIATION_REASONS.includes(record['reason'] as SyncReconciliationDiagnostics['reason'])) return undefined;
  const receipt = record['receipt'];
  return { version: 1, phase: record['phase'] as SyncReconciliationDiagnostics['phase'],
    reason: record['reason'] as SyncReconciliationDiagnostics['reason'],
    ...(receipt === 'exact' || receipt === 'missing' || receipt === 'invalid' ? { receipt } : {}) };
}
