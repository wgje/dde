import { describe, expect, it, vi } from 'vitest';

import * as actionQueueQueries from './action-queue-query.helpers';
import type {
  ConnectionPayload,
  QueuedAction,
  TaskPayload,
} from './action-queue.types';

function createAction(
  overrides: Partial<QueuedAction> = {},
): QueuedAction {
  return {
    id: 'action-1',
    operationId: 'operation-1',
    type: 'update',
    entityType: 'task',
    entityId: 'task-1',
    payload: {
      task: { id: 'task-1' },
      projectId: 'project-1',
    } as TaskPayload,
    timestamp: 1,
    retryCount: 0,
    ...overrides,
  };
}

function createStructuralAction(overrides: {
  envelopeProjectId?: unknown;
  planProjectId?: unknown;
} = {}): QueuedAction {
  return createAction({
    type: 'delete',
    payload: {
      taskId: 'task-1',
      projectId: overrides.envelopeProjectId,
      sourceUserId: 'owner-a',
      structureKeepChildren: {
        version: 1,
        kind: 'keep-children',
        projectId: overrides.planProjectId,
        deletedTaskId: 'task-1',
        members: [],
        connectionIds: [],
      },
    } as unknown as TaskPayload,
  });
}

describe('action queue query helpers', () => {
  describe('getPendingActionsForProject', () => {
    it('covers both observed scopes when the envelope and plan project disagree', () => {
      const action = createStructuralAction({ envelopeProjectId: 'project-1', planProjectId: 'project-2' });

      expect(actionQueueQueries.getPendingActionsForProject([action], 'project-1')).toEqual([action]);
      expect(actionQueueQueries.getPendingActionsForProject([action], 'project-2')).toEqual([action]);
      expect(actionQueueQueries.getPendingActionsForProject([action], 'project-3')).toEqual([]);
    });

    it('uses the plan scope when the envelope project identity is unusable', () => {
      for (const envelopeProjectId of [undefined, null, '', '   ', 42]) {
        const action = createStructuralAction({ envelopeProjectId, planProjectId: 'project-2' });

        expect(actionQueueQueries.getPendingActionsForProject([action], 'project-2')).toEqual([action]);
        expect(actionQueueQueries.getPendingActionsForProject([action], 'project-1')).toEqual([]);
      }
    });

    it('keeps non-structural task filtering on the envelope project', () => {
      const action = createAction();

      expect(actionQueueQueries.getPendingActionsForProject([action], 'project-1')).toEqual([action]);
      expect(actionQueueQueries.getPendingActionsForProject([action], 'project-2')).toEqual([]);
    });
  });

  describe('hasUnscopedPendingProjectWrite', () => {
    const hasUnscopedPendingProjectWrite = (
      actionQueueQueries as unknown as {
        hasUnscopedPendingProjectWrite?: (queue: readonly QueuedAction[]) => boolean;
      }
    ).hasUnscopedPendingProjectWrite;

    it('flags pending task or connection writes whose project ownership cannot be proven', () => {
      const taskWithoutProjectId = createAction({
        payload: { task: { id: 'task-1' } } as TaskPayload,
      });
      const connectionWithoutProjectId = createAction({
        entityType: 'connection',
        entityId: 'connection-1',
        payload: { connection: { id: 'connection-1' } } as ConnectionPayload,
      });
      const validTask = createAction();

      expect(hasUnscopedPendingProjectWrite?.([taskWithoutProjectId])).toBe(true);
      expect(hasUnscopedPendingProjectWrite?.([connectionWithoutProjectId])).toBe(true);
      expect(hasUnscopedPendingProjectWrite?.([validTask])).toBe(false);
    });

    it('treats structural actions as scoped when either envelope or plan project is valid', () => {
      expect(hasUnscopedPendingProjectWrite?.([
        createStructuralAction({ envelopeProjectId: undefined, planProjectId: 'project-1' }),
      ])).toBe(false);
      expect(hasUnscopedPendingProjectWrite?.([
        createStructuralAction({ envelopeProjectId: 'project-1', planProjectId: 'project-2' }),
      ])).toBe(false);
    });

    it('flags structural actions with no valid project identity as unscoped', () => {
      for (const projectId of [undefined, null, '', '   ', 42]) {
        expect(hasUnscopedPendingProjectWrite?.([
          createStructuralAction({ envelopeProjectId: projectId, planProjectId: projectId }),
        ])).toBe(true);
      }
    });
  });

  describe('hasDurablePendingTaskMutation', () => {
    const hasDurablePendingTaskMutation = (
      actionQueueQueries as unknown as {
        hasDurablePendingTaskMutation: (
          queue: readonly QueuedAction[],
          projectId: string,
          taskId: string,
          hasRetryEntity: (entityType: 'project' | 'task', entityId: string) => boolean,
        ) => boolean;
      }
    ).hasDurablePendingTaskMutation;

    it('recognizes matching project or task ActionQueue mutations but ignores unrelated actions', () => {
      const projectAction = createAction({ entityType: 'project', entityId: 'project-1' });
      const taskAction = createAction({ entityType: 'task', entityId: 'task-1' });
      const unrelatedTask = createAction({
        entityType: 'task',
        entityId: 'task-2',
        payload: { task: { id: 'task-2' }, projectId: 'project-2' } as TaskPayload,
      });
      const noRetry = vi.fn(() => false);

      expect(hasDurablePendingTaskMutation([projectAction], 'project-1', 'task-1', noRetry)).toBe(true);
      expect(hasDurablePendingTaskMutation([taskAction], 'project-1', 'task-1', noRetry)).toBe(true);
      expect(hasDurablePendingTaskMutation([unrelatedTask], 'project-1', 'task-1', noRetry)).toBe(false);
    });

    it('recognizes RetryQueue project/task handoff for the same entity only', () => {
      const hasRetryEntity = vi.fn((entityType: 'project' | 'task', entityId: string) => (
        entityType === 'task' && entityId === 'task-1'
      ));

      expect(hasDurablePendingTaskMutation([], 'project-1', 'task-1', hasRetryEntity)).toBe(true);
      expect(hasDurablePendingTaskMutation([], 'project-2', 'task-2', hasRetryEntity)).toBe(false);
    });
  });

  describe('shouldDiscardAfterProjectDeleteSuccess', () => {
    it('keeps the successful project delete action and discards dependent project records', () => {
      const successfulDelete = createAction({
        id: 'delete-project-action',
        type: 'delete',
        entityType: 'project',
        entityId: 'project-1',
      });
      const queuedProjectUpdate = createAction({
        id: 'project-update-action',
        entityType: 'project',
        entityId: 'project-1',
      });
      const queuedTaskUpdate = createAction({
        id: 'task-update-action',
        entityType: 'task',
        entityId: 'task-1',
        payload: {
          task: { id: 'task-1' },
          projectId: 'project-1',
        } as TaskPayload,
      });
      const queuedConnectionUpdate = createAction({
        id: 'connection-update-action',
        entityType: 'connection',
        entityId: 'connection-1',
        payload: {
          connection: { id: 'connection-1' },
          projectId: 'project-1',
        } as ConnectionPayload,
      });
      const otherProjectTask = createAction({
        id: 'other-task-update-action',
        entityType: 'task',
        entityId: 'task-2',
        payload: {
          task: { id: 'task-2' },
          projectId: 'project-2',
        } as TaskPayload,
      });

      expect(
        actionQueueQueries.shouldDiscardAfterProjectDeleteSuccess(
          successfulDelete,
          'project-1',
          'delete-project-action',
        ),
      ).toBe(false);
      expect(
        actionQueueQueries.shouldDiscardAfterProjectDeleteSuccess(
          queuedProjectUpdate,
          'project-1',
          'delete-project-action',
        ),
      ).toBe(true);
      expect(
        actionQueueQueries.shouldDiscardAfterProjectDeleteSuccess(
          queuedTaskUpdate,
          'project-1',
          'delete-project-action',
        ),
      ).toBe(true);
      expect(
        actionQueueQueries.shouldDiscardAfterProjectDeleteSuccess(
          queuedConnectionUpdate,
          'project-1',
          'delete-project-action',
        ),
      ).toBe(true);
      expect(
        actionQueueQueries.shouldDiscardAfterProjectDeleteSuccess(
          otherProjectTask,
          'project-1',
          'delete-project-action',
        ),
      ).toBe(false);
    });
  });
});
