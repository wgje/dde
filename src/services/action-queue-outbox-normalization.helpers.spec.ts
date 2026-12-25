import { describe, expect, it } from 'vitest';

import {
  normalizeQueueForOutbox,
} from './action-queue-outbox-normalization.helpers';
import type { PreferencePayload, QueuedAction } from './action-queue.types';
import { createDerivedSyncOperationId } from '../utils/sync-operation-id';

describe('action-queue-outbox-normalization.helpers', () => {
  it('normalizes recovered actions with missing ids to stable action ids', () => {
    const operationId = '11111111-1111-4111-8111-111111111111';
    const [action] = normalizeQueueForOutbox([
      createQueuedPreferenceAction({
        id: '',
        operationId,
      }),
    ]);

    expect(action.id).toBe(createDerivedSyncOperationId(
      operationId,
      'legacy-outbox-missing-action-id',
    ));
    expect(action.operationId).toBe(operationId);
  });

  it('derives stable idempotency keys for legacy actions missing both id fields', () => {
    const legacyAction = createQueuedPreferenceAction({
      id: undefined as unknown as string,
      operationId: undefined as unknown as string,
      timestamp: 1700000000000,
      localCommittedAt: undefined,
    });

    const [first] = normalizeQueueForOutbox([legacyAction]);
    const [second] = normalizeQueueForOutbox([legacyAction]);

    expect(first.operationId).toBe(second.operationId);
    expect(first.id).toBe(second.id);
    expect(first.id).toBe(createDerivedSyncOperationId(
      first.operationId,
      'legacy-outbox-missing-action-id',
    ));
  });

  it('preserves canonical held state and its durable local handoff evidence', () => {
    const localHandoff = {
      kind: 'resolved-project-conflict',
      state: 'required',
      ownerUserId: 'user-1',
      projectId: 'project-1',
      actionId: 'held-action',
      operationId: '11111111-1111-4111-8111-111111111111',
      payloadDigest: 'payload-digest',
      conflictFingerprint: 'conflict-fingerprint',
    };
    const heldAction = {
      ...createQueuedPreferenceAction({
        id: 'held-action',
        operationId: localHandoff.operationId,
      }),
      syncState: 'held',
      localHandoff,
    } as unknown as QueuedAction;

    const [normalized] = normalizeQueueForOutbox([heldAction]);

    expect(normalized.syncState).toBe('held');
    expect((normalized as typeof heldAction).localHandoff).toEqual(localHandoff);
  });

  it('preserves reconciliation evidence and its transient retry count through outbox normalization', () => {
    const action = Object.assign(createQueuedPreferenceAction({
      id: 'retry-action',
      operationId: '44444444-4444-4444-8444-444444444444',
      errorType: 'deferred',
      syncState: 'retry_scheduled',
    }), {
      syncReplayReconciliationRetry: {
        version: 1, ownerUserId: 'user-1', operationId: '44444444-4444-4444-8444-444444444444',
        nextAutomaticAttemptAt: 10_000, transientProofRetryCount: 4,
      },
    });

    const [normalized] = normalizeQueueForOutbox([action]);

    expect(normalized).toMatchObject({
      errorType: 'deferred',
      syncState: 'retry_scheduled',
      syncReplayReconciliationRetry: {
        version: 1, ownerUserId: 'user-1', operationId: action.operationId,
        nextAutomaticAttemptAt: 10_000, transientProofRetryCount: 4,
      },
    });
  });

  it('preserves syncing so a persistence rewrite cannot make an in-flight action mergeable', () => {
    const syncingAction = createQueuedPreferenceAction({
      id: 'syncing-action',
      operationId: '33333333-3333-4333-8333-333333333333',
      syncState: 'syncing',
    });

    const [normalized] = normalizeQueueForOutbox([syncingAction]);

    expect(normalized.syncState).toBe('syncing');
    expect(normalized.operationId).toBe(syncingAction.operationId);
  });
});

function createQueuedPreferenceAction(
  overrides: Partial<QueuedAction<PreferencePayload>> = {},
): QueuedAction<PreferencePayload> {
  return {
    id: 'action-id',
    operationId: '22222222-2222-4222-8222-222222222222',
    type: 'update',
    entityType: 'preference',
    entityId: 'preferences',
    payload: {
      preferences: { theme: 'default' },
      userId: 'user-1',
      sourceUserId: 'user-1',
    },
    timestamp: 1,
    localCommittedAt: 1,
    syncState: 'pending_sync',
    retryCount: 0,
    priority: 'low',
    ...overrides,
  };
}
