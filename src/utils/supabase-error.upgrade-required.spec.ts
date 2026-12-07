import { describe, expect, it } from 'vitest';
import {
  isUpgradeRequiredError,
  supabaseErrorToError,
} from './supabase-error';
import {
  buildFailedActionRetryQueue,
  createFailedActionSettlement,
} from '../services/action-queue-owner-storage-failed-settlement.helpers';
import { describeDeferredRetryReason,
  isUpgradeRequiredRetryError,
  resolveDeferredRetryDelay,
} from '../services/action-queue-retry-serialization';
import { classifyQueueRetryError } from '../services/action-queue-storage.helpers';
import type { QueuedAction } from '../services/action-queue.types';
import { SYNC_CONFIG } from '../config/sync.config';

const exact = { code: 'P0001', message: 'UPGRADE_REQUIRED' };

describe('UPGRADE_REQUIRED recoverable pause', () => {
  it('classifies exact P0001 UPGRADE_REQUIRED as UpgradeRequiredError', () => {
    const enhanced = supabaseErrorToError(exact);
    expect(enhanced.errorType).toBe('UpgradeRequiredError');
    expect(enhanced.isRetryable).toBe(false);
    expect(isUpgradeRequiredError(enhanced)).toBe(true);
  });

  it('keeps ordinary P0001 business errors non-retryable and not upgrade', () => {
    const enhanced = supabaseErrorToError({ code: 'P0001', message: 'invalid stage value' });
    expect(enhanced.errorType).not.toBe('UpgradeRequiredError');
    expect(enhanced.isRetryable).toBe(false);
    expect(isUpgradeRequiredError(enhanced)).toBe(false);
  });

  it('does not misreport another code carrying the same message', () => {
    expect(isUpgradeRequiredError({ code: 'PGRST116', message: 'UPGRADE_REQUIRED' })).toBe(false);
    expect(isUpgradeRequiredError({ code: 'P0001', message: 'UPGRADE_REQUIRED_PLEASE' })).toBe(false);
  });

  it('recognises a wrapped Error carrying code, message and details', () => {
    const wrapped = Object.assign(new Error('UPGRADE_REQUIRED'), {
      code: 'P0001',
      details: 'connection identity floor',
    });
    const enhanced = supabaseErrorToError(wrapped);
    expect(enhanced.errorType).toBe('UpgradeRequiredError');
    expect(enhanced.details).toBe('connection identity floor');
    expect(isUpgradeRequiredError(wrapped)).toBe(true);
  });

  it('maps to the upgrade-required deferred reason with a slow probe interval', () => {
    const retryError = {
      code: 'P0001',
      message: 'UPGRADE_REQUIRED',
      details: { reason: 'upgrade-required', deferred: true, retryable: true },
    };
    expect(isUpgradeRequiredRetryError(retryError)).toBe(true);
    expect(classifyQueueRetryError(retryError)).toBe('deferred');
    expect(describeDeferredRetryReason(retryError)).toBe('upgrade-required');
    expect(resolveDeferredRetryDelay(retryError)).toBe(SYNC_CONFIG.POLLING_ACTIVE_INTERVAL);
    expect(describeDeferredRetryReason({ code: 'X', message: 'timeout' })).not.toBe('upgrade-required');
  });

  it('keeps the original action, owner payload and operation without burning retries', () => {
    const payload = { projectId: 'p-1', task: { id: 't-1' }, ownerUserId: 'owner-a' } as unknown as QueuedAction['payload'];
    const action: QueuedAction = {
      id: 'action-1',
      operationId: 'op-keep-me',
      type: 'update',
      entityType: 'task',
      entityId: 't-1',
      payload,
      timestamp: 1,
      retryCount: 3,
      syncState: 'pending_sync',
    };
    const settlement = createFailedActionSettlement(action, {
      code: 'P0001',
      message: 'UPGRADE_REQUIRED',
      details: { reason: 'upgrade-required', deferred: true, retryable: true },
    });
    const next = buildFailedActionRetryQueue([action], action.id, settlement);
    expect(settlement.errorType).toBe('deferred');
    expect(settlement.shouldDeadLetter).toBe(false);
    expect(next).toHaveLength(1);
    expect(next[0].id).toBe('action-1');
    expect(next[0].operationId).toBe('op-keep-me');
    expect(next[0].retryCount).toBe(3);
    expect(next[0].payload).toBe(payload);
    expect(next[0].errorType).toBe('deferred');
  });

  it('still dead-letters at max retries for a non-upgrade business error', () => {
    const action: QueuedAction = {
      id: 'action-2', operationId: 'op-2', type: 'update', entityType: 'task', entityId: 't-2',
      payload: { projectId: 'p-1' } as unknown as QueuedAction['payload'], timestamp: 1, retryCount: 10, syncState: 'pending_sync',
    };
    const settlement = createFailedActionSettlement(action, {
      code: 'P0001', message: 'invalid stage value',
    });
    expect(settlement.shouldDeadLetter).toBe(true);
  });
});
