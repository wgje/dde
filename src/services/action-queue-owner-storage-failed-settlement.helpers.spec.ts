import { describe, expect, it } from 'vitest';

import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import { buildAuthPendingRetryError } from './action-queue-retry-errors';
import { TASK_CONFLICT_EVIDENCE_MARKER } from './action-queue-task-conflict-evidence.helpers';
import { mergeRestoredQueuedActions } from './action-queue-restore.helpers';
import type { QueuedAction } from './action-queue.types';
import {
  buildFailedActionRetryQueue,
  createFailedActionSettlement,
  shouldKeepAfterProjectDeleteSettlement,
} from './action-queue-owner-storage-failed-settlement.helpers';

function createAction(overrides: Partial<QueuedAction> = {}): QueuedAction {
  return {
    id: 'action-1',
    operationId: 'operation-1',
    type: 'update',
    entityType: 'task',
    entityId: 'task-1',
    payload: {
      task: { id: 'task-1', title: 'Task' },
      projectId: 'project-1',
    } as never,
    timestamp: 1,
    retryCount: 1,
    syncState: 'syncing',
    ...overrides,
  };
}

function transientTaskAuthPendingError(action: QueuedAction, details: Record<string, unknown> = {}) {
  const taskId = action.entityId;
  return {
    code: 'SYNC_AUTH_PENDING',
    message: '认证状态尚未就绪，请稍后重试',
    details: {
      reason: 'auth-pending',
      actionType: `task:${action.type}`,
      entityId: taskId,
      taskId,
      deferred: true,
      retryable: true,
      resumeDelayMs: LOCAL_QUEUE_CONFIG.RETRY_BASE_DELAY,
      ...details,
    },
  };
}

describe('action-queue-owner-storage-failed-settlement.helpers', () => {
  it('schedules retryable owner actions and increments retry count', () => {
    const action = createAction();
    const settlement = createFailedActionSettlement(action, 'Network timeout');

    const [updated] = buildFailedActionRetryQueue([action], action.id, settlement);

    expect(settlement.shouldDeadLetter).toBe(false);
    expect(updated).toEqual(expect.objectContaining({
      retryCount: 2,
      lastError: 'Network timeout',
      errorType: 'network',
      syncState: 'retry_scheduled',
    }));
  });

  it('keeps auth-pending owner actions blocked without consuming retry budget', () => {
    const action = createAction({
      retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES,
    });
    const settlement = createFailedActionSettlement(
      action,
      'SYNC_AUTH_EXPIRED | 登录已过期，请重新登录 | [AuthError:42501]',
    );

    const [updated] = buildFailedActionRetryQueue([action], action.id, settlement);

    expect(settlement.shouldDeadLetter).toBe(false);
    expect(updated.retryCount).toBe(LOCAL_QUEUE_CONFIG.MAX_RETRIES);
    expect(updated.syncState).toBe('blocked_by_auth');
    expect(updated.errorType).toBe('deferred');
  });

  it.each(['create', 'update'] as const)(
    'keeps exact transient task:%s SYNC_AUTH_PENDING retryable without consuming retry budget',
    type => {
      const action = createAction({
        type,
        retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES,
      });
      const settlement = createFailedActionSettlement(
        action,
        transientTaskAuthPendingError(action),
      );

      const [updated] = buildFailedActionRetryQueue([action], action.id, settlement);

      expect(settlement).toMatchObject({
        errorType: 'deferred',
        shouldDeadLetter: false,
        syncState: 'retry_scheduled',
      });
      expect(updated).toMatchObject({
        id: action.id,
        operationId: action.operationId,
        payload: action.payload,
        retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES,
        errorType: 'deferred',
        syncState: 'retry_scheduled',
      });
    },
  );

  it('accepts the raw task auth-pending producer without requiring transport markers', () => {
    const action = createAction({ type: 'create', retryCount: 2 });
    const error = buildAuthPendingRetryError('task:create', action.entityId);

    const settlement = createFailedActionSettlement(action, error);

    expect(settlement).toMatchObject({
      errorType: 'deferred',
      shouldDeadLetter: false,
      syncState: 'retry_scheduled',
    });
  });

  it.each([
    ['expired auth', (action: QueuedAction) => ({
      ...transientTaskAuthPendingError(action),
      code: 'SYNC_AUTH_EXPIRED',
    })],
    ['generic auth pending', () => ({
      code: 'SYNC_AUTH_PENDING',
      message: '认证状态尚未就绪，请稍后重试',
      details: { reason: 'auth-pending' },
    })],
    ['wrong action type', (action: QueuedAction) => transientTaskAuthPendingError(action, {
      actionType: 'task:delete',
    })],
    ['mismatched task id', (action: QueuedAction) => transientTaskAuthPendingError(action, {
      taskId: 'other-task',
    })],
    ['mismatched entity id', (action: QueuedAction) => transientTaskAuthPendingError(action, {
      entityId: 'other-task',
    })],
    ['explicitly non-retryable', (action: QueuedAction) => transientTaskAuthPendingError(action, {
      retryable: false,
    })],
    ['not deferred', (action: QueuedAction) => transientTaskAuthPendingError(action, {
      deferred: false,
    })],
  ])('keeps %s auth-pending errors blocked', (_label, createError) => {
    const action = createAction({ retryCount: 2 });
    const settlement = createFailedActionSettlement(action, createError(action) as never);

    expect(settlement).toMatchObject({
      errorType: 'deferred',
      shouldDeadLetter: false,
      syncState: 'blocked_by_auth',
    });
  });

  it('keeps an action whose task payload identity does not match entity identity blocked', () => {
    const action = createAction({
      type: 'update',
      entityId: 'different-entity',
      retryCount: 2,
    });
    const settlement = createFailedActionSettlement(
      action,
      transientTaskAuthPendingError(createAction({ type: 'update' })),
    );

    expect(settlement.syncState).toBe('blocked_by_auth');
  });

  it('defers database transaction conflicts at the retry limit without changing operation identity', () => {
    const action = createAction({ retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES });
    const settlement = createFailedActionSettlement(action, {
      code: '40001',
      message: 'task_structure_project_lock_busy',
    });

    const [updated] = buildFailedActionRetryQueue([action], action.id, settlement);

    expect(settlement.shouldDeadLetter).toBe(false);
    expect(updated).toEqual(expect.objectContaining({
      id: action.id,
      operationId: action.operationId,
      retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES,
      errorType: 'deferred',
      syncState: 'retry_scheduled',
    }));
  });

  it('marks retry-budget failures for dead-letter settlement', () => {
    const action = createAction({
      retryCount: LOCAL_QUEUE_CONFIG.MAX_RETRIES,
    });

    const settlement = createFailedActionSettlement(action, 'Network timeout');

    expect(settlement).toEqual(expect.objectContaining({
      errorMessage: 'Network timeout',
      errorType: 'network',
      shouldDeadLetter: true,
      syncState: 'retry_scheduled',
    }));
  });

  it('preserves malformed raw pending-conflict bytes across auth and owner retry settlement', () => {
    const rawMarkerSuffix = `${TASK_CONFLICT_EVIDENCE_MARKER}not-json%ZZ\nlegacy-label | raw`;
    const action = createAction({
      lastError: `SYNC_TASK_CONFLICT_EVIDENCE_PENDING | pending conflict ${rawMarkerSuffix}`,
    });

    const settlement = createFailedActionSettlement(action, transientTaskAuthPendingError(action));
    const [updated] = buildFailedActionRetryQueue([action], action.id, settlement);

    expect(settlement.errorMessage).toContain('SYNC_AUTH_PENDING');
    expect(settlement.errorMessage.endsWith(rawMarkerSuffix)).toBe(true);
    expect(updated.lastError).toBe(settlement.errorMessage);
    expect(updated.lastError?.endsWith(rawMarkerSuffix)).toBe(true);
  });

  it('retains a delayed pending-conflict marker when restoring duplicate queue actions', () => {
    const markerSuffix = `${TASK_CONFLICT_EVIDENCE_MARKER}${encodeURIComponent('{"version":1}')}\nlegacy-label`;
    const preferred = createAction({
      id: 'duplicate-action',
      operationId: 'duplicate-operation',
      syncState: 'held',
    });
    const delayed = {
      ...preferred,
      syncState: 'retry_scheduled' as const,
      lastError: `SYNC_TASK_CONFLICT_EVIDENCE_PENDING | pending ${markerSuffix}`,
    };

    const { queue } = mergeRestoredQueuedActions([preferred], [delayed]);

    expect(queue).toHaveLength(1);
    expect(queue[0].syncState).toBe('held');
    expect(queue[0].lastError).toBe(markerSuffix);
  });

  it('does not duplicate a marker already carried by the new error', () => {
    const markerSuffix = `${TASK_CONFLICT_EVIDENCE_MARKER}new-payload`;
    const action = createAction({ lastError: `${TASK_CONFLICT_EVIDENCE_MARKER}old-payload` });
    const settlement = createFailedActionSettlement(action, `SYNC_TASK_CONFLICT_EVIDENCE_PENDING | updated ${markerSuffix}`);

    expect(settlement.errorMessage.match(new RegExp(TASK_CONFLICT_EVIDENCE_MARKER, 'g'))).toHaveLength(1);
    expect(settlement.errorMessage.endsWith(markerSuffix)).toBe(true);
  });

  it('removes project, task, and connection actions for a deleted project', () => {
    const projectAction = createAction({
      id: 'project-delete-action',
      entityType: 'project',
      entityId: 'project-delete',
      payload: { projectId: 'project-delete' } as never,
    });
    const taskAction = createAction({
      id: 'task-delete-action',
      entityType: 'task',
      payload: {
        task: { id: 'task-delete', title: 'Task' },
        projectId: 'project-delete',
      } as never,
    });
    const connectionAction = createAction({
      id: 'connection-delete-action',
      entityType: 'connection',
      payload: {
        connection: { id: 'connection-delete', source: 'a', target: 'b' },
        projectId: 'project-delete',
      } as never,
    });

    expect(shouldKeepAfterProjectDeleteSettlement(projectAction, 'project-delete')).toBe(false);
    expect(shouldKeepAfterProjectDeleteSettlement(taskAction, 'project-delete')).toBe(false);
    expect(shouldKeepAfterProjectDeleteSettlement(connectionAction, 'project-delete')).toBe(false);
  });

  it('keeps unrelated owner actions unless the action id was explicitly settled', () => {
    const action = createAction({
      id: 'unrelated-action',
      entityType: 'task',
      payload: {
        task: { id: 'task-keep', title: 'Task' },
        projectId: 'project-keep',
      } as never,
    });

    expect(shouldKeepAfterProjectDeleteSettlement(action, 'project-delete')).toBe(true);
    expect(shouldKeepAfterProjectDeleteSettlement(action, 'project-delete', 'unrelated-action')).toBe(false);
  });
});
