import { describe, expect, it, vi } from 'vitest';
import {
  DURABLE_LOCAL_WRITE_FAILURE_MESSAGE,
  captureDurableLocalWriteFailure,
  buildDurableLocalWriteFailureTelemetry,
  buildLocalMutationCommitFailureInput,
  durableLocalWriteReasonFromError,
  durableLocalWriteReasonFromStorageState,
  shouldCaptureDurableLocalWriteFailure,
} from './durable-local-write-failure-telemetry';

describe('durable local write failure telemetry', () => {
  it('applies the expected-outcome policy at the shared capture boundary for every caller', () => {
    const reporter = { captureMessage: vi.fn() };
    const input = { operation: 'task-record.durable-commit', stage: 'offline-snapshot',
      entityType: 'task', status: 'failed' as const };
    for (const reason of ['aborted', 'offline', 'contention', 'owner-stale', 'owner-incarnation-retired']) {
      captureDurableLocalWriteFailure(reporter, { ...input, reason });
    }
    expect(reporter.captureMessage).not.toHaveBeenCalled();
    captureDurableLocalWriteFailure(reporter, { ...input, reason: 'quota-exceeded' });
    expect(reporter.captureMessage).toHaveBeenCalledOnce();
  });
  it('preserves an exact blocked stage and non-quota reason without payload data', () => {
    const telemetry = buildDurableLocalWriteFailureTelemetry({
      operation: 'task-record.durable-commit',
      stage: 'before-reserve',
      reason: 'queue-frozen',
      entityType: 'task',
      status: 'blocked',
    });

    expect(telemetry).toEqual({
      message: DURABLE_LOCAL_WRITE_FAILURE_MESSAGE,
      options: {
        level: 'error',
        tags: {
          eventType: 'local_persistence_failure',
          stage: 'before-reserve',
          reason: 'queue-frozen',
          entityType: 'task',
          operation: 'task-record.durable-commit',
        },
        fingerprint: [
          DURABLE_LOCAL_WRITE_FAILURE_MESSAGE,
          'local_persistence_failure',
          'task-record.durable-commit',
          'before-reserve',
          'queue-frozen',
          'task',
        ],
      },
    });
    expect(telemetry.options).not.toHaveProperty('extra');
  });

  it('adds only allowlisted retry-queue failure paths to diagnostic fingerprints', () => {
    const common = {
      operation: 'retry-queue.persist', stage: 'storage-readback', reason: 'readback-mismatch',
      entityType: 'unknown', status: 'failed' as const,
    };
    const mirror = buildDurableLocalWriteFailureTelemetry({
      ...common, failurePath: 'retry-queue.mirror-predecessor-diverged',
    });
    expect(mirror.options.tags.failurePath).toBe('retry-queue.mirror-predecessor-diverged');
    expect(mirror.options.fingerprint.at(-1)).toBe('retry-queue.mirror-predecessor-diverged');

    const untrusted = buildDurableLocalWriteFailureTelemetry({
      ...common, failurePath: 'queue-item-id:private-owner-payload',
    });
    expect(untrusted.options.tags).not.toHaveProperty('failurePath');
    expect(JSON.stringify(untrusted)).not.toContain('private-owner-payload');
  });

  it('keeps owner, schema, payload, unsupported, and quota failures distinguishable', () => {
    expect(durableLocalWriteReasonFromError({ name: 'QuotaExceededError' })).toBe('quota-exceeded');
    expect(durableLocalWriteReasonFromError({ name: 'NotSupportedError' })).toBe('unsupported');
    expect(durableLocalWriteReasonFromError({ name: 'SecurityError' })).toBe('security-error');
    expect(durableLocalWriteReasonFromError(new Error('owner changed'))).toBe('generic-error');
    expect(durableLocalWriteReasonFromError({ name: 'SnapshotAuthorityError', code: 'restore-stale' })).toBe('owner-stale');
    expect(durableLocalWriteReasonFromError({ name: 'SnapshotAuthorityError', code: 'foreign-owner' })).toBe('owner-incarnation-retired');
    expect(durableLocalWriteReasonFromError({ name: 'SnapshotAuthorityError', code: 'schema-unavailable' })).toBe('schema-unavailable');
    expect(durableLocalWriteReasonFromError({ name: 'SnapshotAuthorityError', code: 'payload-overflow' })).toBe('payload-overflow');
    expect(durableLocalWriteReasonFromError({ name: 'SnapshotAuthorityError', code: 'invalid-request' })).toBe('invalid-request');
    expect(durableLocalWriteReasonFromError({ name: 'SnapshotAuthorityError', code: 'storage-failure' })).toBe('storage-failed');
    expect(durableLocalWriteReasonFromError({
      name: 'SnapshotAuthorityError',
      code: 'storage-failure',
      cause: { name: 'QuotaExceededError' },
    })).toBe('quota-exceeded');
    expect(durableLocalWriteReasonFromError({ name: 'UnknownError', cause: { name: 'QuotaExceededError' } })).toBe('quota-exceeded');
    expect(durableLocalWriteReasonFromError({ name: 'WrappedError', cause: { name: 'QuotaExceededError' } })).toBe('quota-exceeded');
  });

  it('walks wrapped causes iteratively, safely, and within a fixed bound', () => {
    const cycle: { name: string; cause?: unknown } = { name: 'WrappedError' };
    cycle.cause = cycle;
    expect(durableLocalWriteReasonFromError(cycle)).toBe('unknown');

    const throwingCause = {
      name: 'WrappedError',
      get cause(): unknown { throw new Error('unreadable cause'); },
    };
    expect(durableLocalWriteReasonFromError(throwingCause)).toBe('unknown');

    let deeplyWrapped: unknown = { name: 'QuotaExceededError' };
    for (let depth = 0; depth < 32; depth += 1) {
      deeplyWrapped = { name: 'WrappedError', cause: deeplyWrapped };
    }
    expect(durableLocalWriteReasonFromError(deeplyWrapped)).toBe('unknown');
  });

  it('preserves a failed local mutation stage and classifies its error', () => {
    expect(buildLocalMutationCommitFailureInput({
      status: 'failed',
      stage: 'snapshot-committed',
      error: { name: 'QuotaExceededError' },
    }, 'task')).toEqual({
      operation: 'task-record.durable-commit',
      stage: 'snapshot-committed',
      reason: 'quota-exceeded',
      entityType: 'task',
      status: 'failed',
    });
  });

  it('normalizes unknown values to safe allowlisted tags', () => {
    const telemetry = buildDurableLocalWriteFailureTelemetry({
      operation: 'unexpected-operation',
      stage: 'unexpected-stage',
      reason: 'unexpected-reason',
      entityType: 'unexpected-entity',
      status: 'failed',
    });

    expect(telemetry.options.tags).toEqual({
      eventType: 'local_persistence_failure',
      stage: 'local-mutation-commit',
      reason: 'other',
      entityType: 'other',
      operation: 'task-record.durable-commit',
    });
  });

  it('normalizes queue storage states into actionable allowlisted reasons', () => {
    expect(durableLocalWriteReasonFromStorageState('quota_exceeded')).toBe('quota-exceeded');
    expect(durableLocalWriteReasonFromStorageState('storage_failure')).toBe('storage-failed');
    expect(durableLocalWriteReasonFromStorageState('backup_failed')).toBe('storage-failed');
    expect(durableLocalWriteReasonFromStorageState('unexpected-state')).toBe('other');
  });

  it('classifies queue and retry persistence wrappers without exposing raw errors', () => {
    expect(durableLocalWriteReasonFromError({ name: 'ProtectedQueueMutationError', reason: 'handoff' })).toBe('contention');
    expect(durableLocalWriteReasonFromError({ name: 'RetryQueueStorageIdentityConflictError' })).toBe('contention');
    expect(durableLocalWriteReasonFromError({ name: 'RetryQueueDurablePredecessorMissingError' })).toBe('contention');
    expect(durableLocalWriteReasonFromError({ name: 'RetryQueueUnprovableDescriptorError' })).toBe('serialization-failed');
    expect(durableLocalWriteReasonFromError({ name: 'RetryQueueIdbPersistedRepresentationError' })).toBe('serialization-failed');
    expect(durableLocalWriteReasonFromError({ name: 'RetryQueueRemovalFenceLedgerError', reason: 'read-error' })).toBe('readback-mismatch');
    expect(durableLocalWriteReasonFromError({ name: 'RetryQueueRemovalFenceLedgerError', reason: 'persistence-failed' })).toBe('storage-failed');
    expect(durableLocalWriteReasonFromError({ name: 'BrowserNetworkSuspendedError' })).toBe('offline');
  });

  it('maps raw queue pressure and storage states to stable retry reasons', () => {
    expect(durableLocalWriteReasonFromStorageState('storage_quota_exceeded')).toBe('quota-exceeded');
    expect(durableLocalWriteReasonFromStorageState('storage_size_limit')).toBe('payload-overflow');
    expect(durableLocalWriteReasonFromStorageState('storage_unprovable_payload')).toBe('serialization-failed');
    expect(durableLocalWriteReasonFromStorageState('readback_mismatch')).toBe('readback-mismatch');
    expect(durableLocalWriteReasonFromStorageState('corrupt-metadata')).toBe('corrupt-metadata');
  });

  it('keeps expected stale, contention, abort, and offline causes local-only', () => {
    expect(shouldCaptureDurableLocalWriteFailure('aborted')).toBe(false);
    expect(shouldCaptureDurableLocalWriteFailure('offline')).toBe(false);
    expect(shouldCaptureDurableLocalWriteFailure('contention')).toBe(false);
    expect(shouldCaptureDurableLocalWriteFailure('owner-stale')).toBe(false);
    expect(shouldCaptureDurableLocalWriteFailure('quota-exceeded')).toBe(true);
    expect(shouldCaptureDurableLocalWriteFailure('readback-mismatch')).toBe(true);
  });
});
