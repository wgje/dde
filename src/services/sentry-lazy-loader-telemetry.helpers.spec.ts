import { describe, expect, it, vi } from 'vitest';
import {
  ensureStableSentryFingerprint,
  normalizeSentrySpanName,
  sanitizeBeforeSendEvent,
  sanitizeBeforeSendLog,
  sanitizeStreamedSpan,
  sanitizeTelemetryString,
} from './sentry-lazy-loader-telemetry.helpers';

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

  it('filters explicit offline and localized cancellation states, but not storage failures', () => {
    expect(sanitizeBeforeSendEvent({
      exception: { values: [{ type: 'NetworkError', value: 'NetworkError: Device is offline' }] },
    })).toBeNull();
    expect(sanitizeBeforeSendEvent({
      exception: { values: [{ type: 'Error', value: '请求被取消' }] },
    })).toBeNull();
    expect(sanitizeBeforeSendEvent({
      exception: { values: [{ type: 'AbortError', value: 'IndexedDB transaction aborted unexpectedly' }] },
    })).not.toBeNull();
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
  it('builds stable fingerprints from surface, operation, exception class, error code, and release family', () => {
    const event: {
      tags: Record<string, string>;
      exception: { values: Array<{ type: string; value: string }> };
      release?: string;
      fingerprint?: string[];
    } = {
      release: `nanoflow@${'a'.repeat(40)}`,
      tags: {
        surface: 'project-load',
        operation: 'loadFullProject',
        errorCode: 'PGRST000',
        taskId: 'private-task',
      },
      exception: { values: [{ type: 'SupabaseError', value: 'Failed request' }] },
    };
    ensureStableSentryFingerprint(event);
    expect(event.fingerprint).toEqual([
      'nanoflow',
      'project-load',
      'loadfullproject',
      'supabaseerror:pgrst000',
      `nanoflow-${'a'.repeat(40)}`,
    ]);
    expect(JSON.stringify(sanitizeBeforeSendEvent(event))).not.toContain('private-task');

    const nextReleaseEvent = { ...event, fingerprint: undefined, release: `nanoflow@${'b'.repeat(40)}` };
    ensureStableSentryFingerprint(nextReleaseEvent);
    expect(nextReleaseEvent.fingerprint).not.toEqual(event.fingerprint);
  });

  it('normalizes Web Vitals warnings to fixed logs and drops unsafe dimensions', () => {
    expect(sanitizeBeforeSendLog({
      message: '性能告警: LCP 超出阈值',
      attributes: {
        eventType: 'performance_warning',
        'web-vital': 'LCP',
        rating: 'poor',
        'network-quality': 'fast',
        taskId: 'private-task',
      },
    })).toEqual({
      message: 'Performance warning: LCP exceeded threshold',
      attributes: {
        eventType: 'performance_warning',
        'web-vital': 'LCP',
        rating: 'poor',
        'network-quality': 'fast',
      },
    });
    expect(sanitizeBeforeSendLog({
      message: '性能告警',
      attributes: {
        eventType: 'performance_warning',
        'web-vital': 'private-task',
        rating: 'poor',
        'network-quality': 'fast',
      },
    })).toBeNull();
  });

  it('normalizes expected-state logs to fixed messages and rejects unknown statuses', () => {
    expect(sanitizeBeforeSendLog({
      message: 'raw dynamic message',
      attributes: { eventType: 'expected_state', operation: 'pushTask', status: 'conflict', taskId: 'private-task' },
    })).toEqual({
      message: 'Expected state: conflict',
      attributes: { eventType: 'expected_state', operation: 'pushTask', status: 'conflict' },
    });
    expect(sanitizeBeforeSendLog({
      message: 'raw',
      attributes: { eventType: 'expected_state', operation: 'pushTask', status: 'private-status' },
    })).toBeNull();
  });

  it('normalizes Supabase span names and removes private path, query, and body data', () => {
    expect(normalizeSentrySpanName(
      'GET https://project.supabase.co/rest/v1/tasks/123e4567-e89b-12d3-a456-426614174000?project_id=private&token=secret',
    )).toBe('GET https://project.supabase.co/rest/v1/tasks/:record');
    expect(normalizeSentrySpanName('/projects/123e4567-e89b-12d3-a456-426614174000/tasks/project123abc45'))
      .toBe('/projects/:id/tasks/:id');
    expect(normalizeSentrySpanName('GET https://release-abc.nanoflow.pages.dev/rest/v1/tasks'))
      .toBe('GET https://nanoflow.pages.dev/rest/v1/tasks');
    const span = sanitizeStreamedSpan({
      name: 'POST https://project.supabase.co/functions/v1/backup-restore?token=secret',
      attributes: {
        'sentry.op': 'http.client',
        'http.url': 'https://project.supabase.co/functions/v1/backup-restore?token=secret',
        payload: 'private-body',
      },
    });
    expect(span.name).toBe('POST https://project.supabase.co/functions/v1/backup-restore');
    expect(span.attributes).toMatchObject({
      'http.route': 'https://project.supabase.co/functions/v1/backup-restore',
    });
    expect(JSON.stringify(span)).not.toContain('secret');
    expect(JSON.stringify(span)).not.toContain('private-body');
  });

  it('never forwards the literal object-coercion message', () => {
    expect(sanitizeTelemetryString('Error: [object Object]')).toBe('Error: [unserializable-object]');
  });

});
