/** Payload-free operational telemetry for explicit local recovery exports. */
const STAGES = new Set(['projects', 'build-blob', 'create-url', 'dispatch', 'raw-evidence']);
const CATEGORIES = new Set(['project-state', 'backup', 'auth-fence', 'url', 'download', 'availability', 'owner', 'read']);
const REASONS = new Set([
  'retry-queue-export-divergence', 'retry-queue-fence-unresolved', 'retry-queue-fence-unreadable',
  'retry-queue-item-invalid', 'retry-queue-row-fatal', 'retry-queue-disk-read-unavailable',
  'retry-queue-memory-evidence-unavailable', 'retry-queue-memory-evidence-unproven',
  'retry-queue-memory-provider-not-instantiated', 'retry-queue-memory-provider-scope-mismatch',
  'retry-queue-memory-provider-ambiguous', 'retry-queue-memory-provider-destroyed',
  'retry-queue-owner-coverage-incomplete', 'retry-queue-removal-fence-unverified',
  'preference-evidence-incomplete',
]);
export function buildRecoveryExportFailureTelemetry(input: Record<string, unknown>) {
  const tags = { eventType: 'recovery_export_failure', mode: input.mode === 'raw' ? 'raw' : 'full',
    stage: typeof input.stage === 'string' && STAGES.has(input.stage) ? input.stage : 'unknown',
    errorCategory: typeof input.errorCategory === 'string' && CATEGORIES.has(input.errorCategory) ? input.errorCategory : 'unknown',
    reason: typeof input.reason === 'string' && REASONS.has(input.reason) ? input.reason : 'export-failed' };
  return { message: 'Local recovery export failed', options: { level: 'warning' as const, tags,
    fingerprint: ['recovery_export_failure', tags.mode, tags.stage, tags.errorCategory, tags.reason] } };
}
interface Reporter { captureMessage(message: string, options: ReturnType<typeof buildRecoveryExportFailureTelemetry>['options']): unknown }
const reports = new WeakMap<Reporter, Map<string, number>>();
/** One example per category per ten minutes, plus the shared Sentry event/log budgets. */
export function captureRecoveryExportFailure(reporter: Reporter | null, input: Record<string, unknown>): void {
  try {
    if (!reporter) return;
    const telemetry = buildRecoveryExportFailureTelemetry(input);
    let seen = reports.get(reporter);
    if (!seen) { seen = new Map(); reports.set(reporter, seen); }
    const key = telemetry.options.fingerprint.join('|');
    const now = Date.now(); const previous = seen.get(key);
    if (previous !== undefined && now >= previous && now - previous < 600_000) return;
    if (seen.size >= 64 && !seen.has(key)) seen.delete(seen.keys().next().value!);
    seen.set(key, now);
    reporter.captureMessage(telemetry.message, telemetry.options);
  } catch { /* Reporting must not change recovery availability or rejection. */ }
}
