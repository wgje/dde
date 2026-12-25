import { describe, expect, it } from 'vitest';

import {
  extractBackupActionQueueActions,
  extractBackupActionQueueActionsForRestore,
  mergeLoadedQueuedActionsWithBackup,
  mergeRestoredQueuedActions,
} from './action-queue-restore.helpers';
import type { PreferencePayload, QueuedAction } from './action-queue.types';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { buildActionQueueEscapeExportJson } from './action-queue-escape-export.helpers';
import { getSyncReplayReconciliationRetryDelay } from '../utils/sync-replay-reconciliation-error';

describe('action-queue-restore.helpers', () => {
  it('accepts actual escape JSON pendingActions without changing operation/payload/retry metadata', () => {
    const action = Object.assign(createQueuedPreferenceAction({
      id: '77777777-7777-4777-8777-777777777777', syncState: 'retry_scheduled', errorType: 'deferred',
    }), { syncReplayReconciliationRetry: { version: 1, ownerUserId: 'user-1',
      operationId: '33333333-3333-4333-8333-333333333333', nextAutomaticAttemptAt: 450_000,
      transientProofRetryCount: 2 } });
    const exported = JSON.parse(buildActionQueueEscapeExportJson({ pendingActions: [action], deadLetterQueue: [],
      ownerUserId: 'user-1', frozenState: true, freezeReason: 'quota', exportedAt: '2026-12-01T00:00:00Z' }));
    expect(extractBackupActionQueueActionsForRestore(exported)).toEqual([action]);
    expect(extractBackupActionQueueActions(exported)).toEqual([action]);
  });

  it.each([mergeRestoredQueuedActions, mergeLoadedQueuedActionsWithBackup])(
    'keeps the exact secondary deadline when the current same-owner same-command action wins', merge => {
      const current = createQueuedPreferenceAction({ retryCount: 8, errorType: 'deferred',
        syncState: 'retry_scheduled', timestamp: 200, localCommittedAt: 200 });
      const restored = Object.assign(createQueuedPreferenceAction({ retryCount: 1, errorType: 'deferred',
        syncState: 'retry_scheduled', timestamp: 100, localCommittedAt: 100 }), {
        syncReplayReconciliationRetry: { version: 1, ownerUserId: 'user-1', operationId: current.operationId,
          nextAutomaticAttemptAt: 450_000, rpcReason: 'remote_outcome_unknown',
          diagnostics: { version: 1, phase: 'remote-row', reason: 'remote-row-incomplete', receipt: 'missing' },
          transientProofRetryCount: 3 },
      });
      const before = structuredClone([current, restored]);
      const result = merge([current], [restored]);
      expect(result.queue[0]).toMatchObject({ id: current.id, operationId: current.operationId,
        retryCount: 8, timestamp: 200, localCommittedAt: 200,
        syncReplayReconciliationRetry: restored.syncReplayReconciliationRetry });
      expect(getSyncReplayReconciliationRetryDelay(result.queue[0], 'user-1', 100_000)).toBe(350_000);
      expect([current, restored]).toEqual(before);
    },
  );

  it.each([mergeRestoredQueuedActions, mergeLoadedQueuedActionsWithBackup])(
    'does not materialize omitted optional failure fields while merging identical actions', merge => {
      const action = createQueuedPreferenceAction();
      const before = structuredClone(action);
      const result = merge([action], [structuredClone(action)]);
      expect(result.queue).toHaveLength(1);
      expect(result.queue[0]).not.toHaveProperty('lastError');
      expect(result.queue[0]).not.toHaveProperty('errorType');
      expect(canonicalizePersistedValue(result.queue[0]))
        .toBe(canonicalizePersistedValue(action));
      expect(action).toEqual(before);
    },
  );

  it('combines the latest valid same-operation deadline across duplicate backup rows', () => {
    const action = createQueuedPreferenceAction({ errorType: 'deferred', syncState: 'retry_scheduled' });
    const timer = (deadline: number) => ({ version: 1, ownerUserId: 'user-1', operationId: action.operationId,
      nextAutomaticAttemptAt: deadline });
    const earlier = Object.assign({ ...action, timestamp: 300 }, { syncReplayReconciliationRetry: timer(250_000) });
    const later = Object.assign({ ...action, timestamp: 100 }, { syncReplayReconciliationRetry: timer(450_000) });
    const result = mergeLoadedQueuedActionsWithBackup([], [earlier, later]);
    expect(result.queue).toHaveLength(1);
    expect(getSyncReplayReconciliationRetryDelay(result.queue[0], 'user-1', 100_000)).toBe(350_000);
  });

  it('does not let an invalid far-future deadline suppress a valid current wait', () => {
    const now = Date.now();
    const current = Object.assign(createQueuedPreferenceAction({ errorType: 'deferred' }), {
      syncReplayReconciliationRetry: { version: 1, ownerUserId: 'user-1',
        operationId: '33333333-3333-4333-8333-333333333333', nextAutomaticAttemptAt: now + 100_000 },
    });
    const imported = Object.assign(createQueuedPreferenceAction({ errorType: 'deferred' }), {
      syncReplayReconciliationRetry: { ...current.syncReplayReconciliationRetry, nextAutomaticAttemptAt: now + 100_000_000 },
    });
    const result = mergeRestoredQueuedActions([current], [imported]);
    expect(getSyncReplayReconciliationRetryDelay(result.queue[0], 'user-1', now)).toBe(100_000);
  });

  it('does not let foreign-owner duplicate evidence replace or delay the current owner action', () => {
    const current = createQueuedPreferenceAction({ retryCount: 2 });
    const foreign = Object.assign(createQueuedPreferenceAction({ retryCount: 30, errorType: 'deferred',
      syncState: 'retry_scheduled', payload: { preferences: { theme: 'forest' }, userId: 'user-2', sourceUserId: 'user-2' } }), {
      syncReplayReconciliationRetry: { version: 1, ownerUserId: 'user-2', operationId: current.operationId,
        nextAutomaticAttemptAt: 450_000 },
    });
    const result = mergeRestoredQueuedActions([current], [foreign]);
    expect(result.queue).toEqual([current]);
    expect(getSyncReplayReconciliationRetryDelay(result.queue[0], 'user-1', 100_000)).toBe(0);
  });

  it("does not attach another business payload's deadline merely because its operation ID was reused", () => {
    const current = createQueuedPreferenceAction({ retryCount: 9, errorType: 'deferred' });
    const restored = Object.assign(createQueuedPreferenceAction({ errorType: 'deferred',
      payload: createPreferencePayload('forest') }), { syncReplayReconciliationRetry: { version: 1,
      ownerUserId: 'user-1', operationId: current.operationId, nextAutomaticAttemptAt: 450_000 } });
    const result = mergeRestoredQueuedActions([current], [restored]);
    expect(result.queue[0].payload).toEqual(current.payload);
    expect(getSyncReplayReconciliationRetryDelay(result.queue[0], 'user-1', 100_000)).toBe(0);
  });

  it.each([
    { ownerUserId: 'user-2', operationId: '33333333-3333-4333-8333-333333333333', nextAutomaticAttemptAt: 450_000 },
    { ownerUserId: 'user-1', operationId: '99999999-9999-4999-8999-999999999999', nextAutomaticAttemptAt: 450_000 },
  ])('does not import a deadline bound to another owner/operation: %j', state => {
    const current = createQueuedPreferenceAction({ retryCount: 9, errorType: 'deferred' });
    const restored = Object.assign(createQueuedPreferenceAction({ errorType: 'deferred' }), {
      syncReplayReconciliationRetry: { version: 1, ...state },
    });
    const result = mergeRestoredQueuedActions([current], [restored]);
    expect(getSyncReplayReconciliationRetryDelay(result.queue[0], 'user-1', 100_000)).toBe(0);
    expect(result.queue[0]).not.toHaveProperty('syncReplayReconciliationRetry');
  });

  it('does not revive dead_letter actions from backup actionQueue as pending_sync', () => {
    const deadLetterAction = createQueuedPreferenceAction({
      id: 'dead-letter-action',
      operationId: '44444444-4444-4444-8444-444444444444',
      syncState: 'dead_letter',
      retryCount: 5,
      lastError: 'business failure',
      errorType: 'business',
    });

    expect(extractBackupActionQueueActions([deadLetterAction])).toEqual([]);
    expect(extractBackupActionQueueActions({ actions: [deadLetterAction] })).toEqual([]);
    expect(extractBackupActionQueueActions({ queue: [deadLetterAction] })).toEqual([]);
  });

  it('preserves UUID action and operation identities and rejects identities it would remap', () => {
    const action = createQueuedPreferenceAction({
      id: '77777777-7777-4777-8777-777777777777',
      operationId: '88888888-8888-4888-8888-888888888888',
    });

    expect(extractBackupActionQueueActionsForRestore({ actions: [action] })).toEqual([
      expect.objectContaining({ id: action.id, operationId: action.operationId }),
    ]);
    expect(() => extractBackupActionQueueActionsForRestore([{
      ...action,
      operationId: undefined,
    }])).toThrow(/operationId/i);
    expect(() => extractBackupActionQueueActionsForRestore([{
      ...action,
      operationId: 'legacy-operation-id',
    }])).toThrow(/operationId/i);
    expect(() => extractBackupActionQueueActionsForRestore([{
      ...action,
      id: undefined,
    }])).toThrow(/action id/i);
  });

  it('preserves local retry metadata when backup recency ties the loaded action', () => {
    const operationId = '11111111-1111-4111-8111-111111111111';
    const loadedAction = createQueuedPreferenceAction({
      id: 'loaded-action',
      operationId,
      payload: createPreferencePayload('ocean'),
      retryCount: 3,
      syncState: 'retry_scheduled',
      lastError: 'network unavailable',
      errorType: 'network',
      timestamp: 100,
      localCommittedAt: 100,
    });
    const staleBackupAction = createQueuedPreferenceAction({
      id: 'backup-action',
      operationId,
      payload: createPreferencePayload('forest'),
      retryCount: 0,
      syncState: 'pending_sync',
      timestamp: 100,
      localCommittedAt: 100,
    });

    const { queue, restoredCount } = mergeLoadedQueuedActionsWithBackup(
      [loadedAction],
      [staleBackupAction],
    );

    expect(restoredCount).toBe(0);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toEqual(expect.objectContaining({
      id: 'loaded-action',
      operationId,
      retryCount: 3,
      syncState: 'retry_scheduled',
      lastError: 'network unavailable',
      errorType: 'network',
      payload: createPreferencePayload('ocean'),
    }));
  });

  it('merges preserved duplicate conflict evidence instead of silently skipping it', () => {
    const operationId = '22222222-2222-4222-8222-222222222222';
    const currentAction = createQueuedPreferenceAction({
      id: 'current-action',
      operationId,
      payload: createPreferencePayload('sunset'),
      retryCount: 0,
      syncState: 'pending_sync',
      timestamp: 200,
      localCommittedAt: 200,
    });
    const restoredConflict = createQueuedPreferenceAction({
      id: 'restored-conflict',
      operationId,
      payload: createPreferencePayload('lavender'),
      retryCount: 2,
      syncState: 'conflict_saved',
      lastError: 'remote conflict saved',
      errorType: 'business',
      timestamp: 200,
      localCommittedAt: 200,
    });

    const { queue, restoredCount } = mergeRestoredQueuedActions(
      [currentAction],
      [restoredConflict],
    );

    expect(restoredCount).toBe(0);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toEqual(expect.objectContaining({
      id: 'restored-conflict',
      operationId,
      retryCount: 2,
      syncState: 'conflict_saved',
      lastError: 'remote conflict saved',
      errorType: 'business',
      payload: createPreferencePayload('lavender'),
    }));
  });

  it('does not merge dead_letter backup actions into the pending queue', () => {
    const deadLetterBackupAction = createQueuedPreferenceAction({
      id: 'dead-letter-backup-action',
      operationId: '55555555-5555-4555-8555-555555555555',
      syncState: 'dead_letter',
      retryCount: 5,
      lastError: 'business failure',
      errorType: 'business',
      timestamp: 300,
      localCommittedAt: 300,
    });

    const { queue, restoredCount } = mergeLoadedQueuedActionsWithBackup([], [deadLetterBackupAction]);

    expect(restoredCount).toBe(0);
    expect(queue).toEqual([]);
  });

  it('restores held actions without downgrading their handoff evidence to pending', () => {
    const localHandoff = {
      kind: 'resolved-project-conflict',
      state: 'reserved',
      ownerUserId: 'user-1',
      projectId: 'project-1',
      actionId: 'held-action',
      operationId: '66666666-6666-4666-8666-666666666666',
      payloadDigest: 'payload-digest',
      conflictFingerprint: 'conflict-fingerprint',
      reservationId: 'reservation-1',
    };
    const heldAction = {
      ...createQueuedPreferenceAction({
        id: localHandoff.actionId,
        operationId: localHandoff.operationId,
      }),
      syncState: 'held',
      localHandoff,
    } as unknown as QueuedAction;

    const restored = extractBackupActionQueueActions([heldAction]);

    expect(restored).toHaveLength(1);
    expect(restored[0].syncState).toBe('held');
    expect((restored[0] as typeof heldAction).localHandoff).toEqual(localHandoff);
  });
});

function createPreferencePayload(theme: NonNullable<PreferencePayload['preferences']['theme']>): PreferencePayload {
  return {
    preferences: { theme },
    userId: 'user-1',
    sourceUserId: 'user-1',
  };
}

function createQueuedPreferenceAction(
  overrides: Partial<QueuedAction<PreferencePayload>> = {},
): QueuedAction<PreferencePayload> {
  return {
    id: 'action-id',
    operationId: '33333333-3333-4333-8333-333333333333',
    type: 'update',
    entityType: 'preference',
    entityId: 'preferences',
    payload: createPreferencePayload('default'),
    timestamp: 1,
    localCommittedAt: 1,
    syncState: 'pending_sync',
    retryCount: 0,
    priority: 'normal',
    ...overrides,
  };
}
