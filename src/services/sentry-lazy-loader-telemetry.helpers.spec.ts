import { describe, expect, it, vi } from 'vitest';
import { sanitizeBeforeSendEvent, sanitizeBeforeSendLog } from './sentry-lazy-loader-telemetry.helpers';

describe('Sentry actionable failure filtering', () => {
  it('allows recovery export failures in issues and logs while stripping inherited payloads', () => {
    const tags = { eventType: 'recovery_export_failure', mode: 'full', stage: 'build-blob',
      errorCategory: 'backup', reason: 'retry-queue-memory-evidence-unproven', owner: 'private-owner' };
    const event = sanitizeBeforeSendEvent({ message: 'private-body', tags,
      request: { url: 'https://example.test/private-body' }, exception: { values: [{ value: 'private-body' }] },
      contexts: { payload: 'private-body' }, extra: { body: 'private-body' }, breadcrumbs: [{ message: 'private-body' }] });
    const log = sanitizeBeforeSendLog({ message: 'private-body', attributes: { ...tags, 'sentry.release': 'test-release' } });
    expect(event?.tags).toMatchObject({ reason: 'retry-queue-memory-evidence-unproven' });
    expect(log?.attributes).toMatchObject({ reason: 'retry-queue-memory-evidence-unproven', 'sentry.release': 'test-release' });
    expect(JSON.stringify({ event, log })).not.toContain('private-');
  });
  it('allows bounded reconciliation evidence in issues and logs without inherited business context', () => {
    const tags = { eventType: 'sync_reconciliation_pending', phase: 'receipt', reason: 'receipt-invalid',
      receipt: 'invalid', taskId: 'private-id' };
    const event = sanitizeBeforeSendEvent({ message: 'private-body', tags,
      contexts: { payload: 'private-body' }, extra: { body: 'private-body' }, breadcrumbs: [{ message: 'private-body' }] });
    const log = sanitizeBeforeSendLog({ message: 'private-body', attributes: tags });
    expect(event?.tags).toMatchObject({ reason: 'receipt-invalid' });
    expect(log?.attributes).toMatchObject({ reason: 'receipt-invalid' });
    expect(JSON.stringify({ event, log })).not.toContain('private-');
  });
  it('does not drop a storage failure because ancillary context mentions network suspension', () => {
    const event = {
      message: 'Local durable mutation failed',
      tags: { eventType: 'local_persistence_failure', reason: 'quota-exceeded' },
      extra: { previousNetworkError: 'BrowserNetworkSuspendedError: Browser network IO suspended' },
    };
    expect(sanitizeBeforeSendEvent(event)).not.toBeNull();
  });

  it('keeps unrelated real exceptions when diagnostics mention a known recovery noise', () => {
    expect(sanitizeBeforeSendEvent({
      exception: { values: [{ type: 'TypeError', value: 'Task projection is undefined' }] },
      extra: { previousError: 'BrowserNetworkSuspendedError', note: 'Loading chunk failed' },
    })).not.toBeNull();
  });

  it('keeps a terminal chunk recovery report rather than filtering the failure it explains', () => {
    expect(sanitizeBeforeSendEvent({
      message: 'Persistent chunk recovery failed',
      tags: { eventType: 'chunk_load_recovery_failed' },
      extra: { originalError: 'Loading chunk failed' },
    })).not.toBeNull();
    expect(sanitizeBeforeSendEvent({
      exception: { values: [{ type: 'Error', value: 'Loading chunk failed' }] },
      extra: { component: 'GlobalErrorHandler', isFatal: true },
    })).not.toBeNull();
  });

  it('reports terminal boot module failures while filtering the same error outside terminal startup', () => {
    const failure = { exception: { values: [{
      type: 'TypeError',
      value: 'Failed to fetch dynamically imported module: https://nanoflow.pages.dev/chunk-ABC.js',
    }] } };
    const context = { component: 'main', mechanism: 'startup-module-fetch-failed' };

    expect(sanitizeBeforeSendEvent({ ...failure, extra: { ...context, isFatal: true } })).not.toBeNull();
    expect(sanitizeBeforeSendEvent({ ...failure, extra: { ...context, isFatal: false } })).toBeNull();
    expect(sanitizeBeforeSendEvent({ ...failure, extra: { component: 'main', isFatal: true } })).toBeNull();
  });

  it('removes inherited business context from a local persistence issue at serialization', () => {
    const event = sanitizeBeforeSendEvent({
      message: 'Local durable mutation failed',
      tags: { eventType: 'local_persistence_failure', stage: 'before-reserve', reason: 'queue-frozen', operation: 'task-record.durable-commit', entityType: 'task', projectId: 'private-id' },
      extra: { payload: 'private-body' },
      contexts: { sync_delta: { project_id: 'private-id' } },
      breadcrumbs: [{ message: 'private-body' }],
    });
    expect(JSON.stringify(event)).not.toContain('private-id');
    expect(JSON.stringify(event)).not.toContain('private-body');
    expect(event?.tags).toMatchObject({ reason: 'queue-frozen' });
  });

  it('filters deliberate cancellation but not an IndexedDB transaction failure with abort diagnostics', () => {
    expect(sanitizeBeforeSendEvent({ exception: { values: [{ type: 'AbortError', value: 'The user aborted a request.' }] } })).toBeNull();
    expect(sanitizeBeforeSendEvent({ exception: { values: [{ type: 'SnapshotAuthorityError', value: 'Storage transaction failed' }] }, extra: { cause: 'AbortError' } })).not.toBeNull();
    expect(sanitizeBeforeSendEvent({ exception: { values: [{ type: 'AbortError', value: 'IndexedDB transaction aborted unexpectedly' }] } })).not.toBeNull();
  });

  it('does not suppress real online failures or unexpected uniqueness failures', () => {
    expect(sanitizeBeforeSendEvent({ exception: { values: [{ type: 'TypeError', value: 'Failed to fetch' }] } })).not.toBeNull();
    expect(sanitizeBeforeSendEvent({ exception: { values: [{ type: 'Error', value: 'duplicate key value violates unique constraint tasks_pkey' }] } })).not.toBeNull();
  });

  it('filters an offline fetch failure without hiding a storage or lifecycle failure offline', () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      expect(sanitizeBeforeSendEvent({ exception: { values: [{ type: 'TypeError', value: 'Failed to fetch' }] } })).toBeNull();
      expect(sanitizeBeforeSendEvent({ exception: { values: [{ type: 'Error', value: 'Lifecycle resume timeout after 10000ms' }] } })).not.toBeNull();
      expect(sanitizeBeforeSendEvent({ exception: { values: [{ type: 'Error', value: 'Storage transaction failed' }] } })).not.toBeNull();
      online.mockReturnValue(true);
      expect(sanitizeBeforeSendEvent({ exception: { values: [{ type: 'TypeError', value: 'Failed to fetch' }] } })).not.toBeNull();
    } finally { online.mockRestore(); }
  });

  it('scrubs entity identity and business payload from unrelated error context too', () => {
    const safe = sanitizeBeforeSendEvent({
      message: 'Lifecycle resume timeout',
      extra: { taskId: 'private-task', payload: { title: 'private-title' } },
      contexts: { sync_delta: { project_id: 'private-project', cursor_candidate: { id: 'private-entity' }, cursor_lag_ms: 120 } },
      breadcrumbs: [{ data: { taskId: 'private-task', payload: 'private-body' } }],
    });
    expect(JSON.stringify(safe)).not.toContain('private-');
    expect(safe?.contexts?.sync_delta).toMatchObject({ cursor_lag_ms: 120 });
  });
});
