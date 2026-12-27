import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ActionQueueEnqueueMutationService } from './action-queue-enqueue-mutation.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { TASK_CONFLICT_EVIDENCE_MARKER } from './action-queue-task-conflict-evidence.helpers';
import type {
  EnqueueParams,
  QueuedAction,
  RetryQueueSupersessionReservation,
} from './action-queue.types';

const mockLoggerCategory = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

const mockLoggerService = {
  category: vi.fn(() => mockLoggerCategory),
};

const mockToastService = {
  warning: vi.fn(),
};

function createPreferenceAction(): Extract<EnqueueParams, { entityType: 'preference' }> {
  return {
    type: 'update',
    entityType: 'preference',
    entityId: 'preferences:user-1',
    payload: {
      userId: 'user-1',
      preferences: {
        autoResolveConflicts: false,
      },
    },
  };
}

function createPreferenceQueuedAction(
  overrides: Partial<QueuedAction> = {},
): QueuedAction {
  return {
    id: 'queued-action',
    operationId: 'operation-next',
    type: 'update',
    entityType: 'preference',
    entityId: 'preferences:user-1',
    payload: {
      userId: 'user-1',
      sourceUserId: 'source-user-1',
      preferences: {
        autoResolveConflicts: false,
      },
    },
    timestamp: 2_000,
    localCommittedAt: 2_000,
    syncState: 'pending_sync',
    retryCount: 0,
    priority: 'low',
    ...overrides,
  };
}

describe('ActionQueueEnqueueMutationService', () => {
  let service: ActionQueueEnqueueMutationService;

  beforeEach(() => {
    vi.clearAllMocks();
    TestBed.configureTestingModule({
      providers: [
        ActionQueueEnqueueMutationService,
        { provide: LoggerService, useValue: mockLoggerService },
        { provide: ToastService, useValue: mockToastService },
      ],
    });
    service = TestBed.inject(ActionQueueEnqueueMutationService);
  });

  it.each([false, true])('preserves both operation identities for based Focus writes (foreign=%s)', foreign => {
    const id = 'fixture-focus';
    const original: Extract<EnqueueParams, { entityType: 'focus-session' }> = {
      type: 'update', entityType: 'focus-session', entityId: id,
      operationId: '00000000-0000-4000-8000-000000000021',
      payload: { sourceUserId: 'owner-1', record: {
        id, userId: 'owner-1', baseUpdatedAt: null, snapshot: { version: 7 },
      } as never },
    };
    const predecessor = service.createQueuedAction(original);
    const later: typeof original = {
      ...original,
      operationId: '00000000-0000-4000-8000-000000000022',
      payload: { ...original.payload, record: {
        ...original.payload.record, baseUpdatedAt: undefined, baseOperationId: predecessor.operationId,
      } },
    };
    const successor = service.createQueuedAction(later);
    const mutation = foreign
      ? service.buildForeignOwnerEnqueueMutation([predecessor], later, successor, 'owner-1')
      : service.buildCurrentOwnerEnqueueMutation([predecessor], later, successor);
    expect(mutation.resolvedActionId).toBe(successor.id);
    expect(mutation.nextQueue).toEqual([predecessor, successor]);
    expect(mutation.nextQueue[0].payload).toEqual(original.payload);
  });

  it('keeps the existing operation id when merging an unattempted pending action', () => {
    const existing = createPreferenceQueuedAction({
      id: 'existing-action',
      operationId: 'operation-existing',
      payload: {
        userId: 'user-1',
        sourceUserId: 'source-user-1',
        baseUpdatedAt: '2026-07-14T01:00:00.000Z',
        preferences: {
          theme: 'default',
        },
      },
      timestamp: 1_000,
      localCommittedAt: 1_000,
    });
    const queuedAction = createPreferenceQueuedAction({
      id: 'queued-action',
      operationId: 'operation-next',
    });

    const mutation = service.buildCurrentOwnerEnqueueMutation(
      [existing],
      createPreferenceAction(),
      queuedAction,
    );

    expect(mutation.resolvedActionId).toBe('existing-action');
    expect(mutation.wasEnqueued).toBe(true);
    expect(mutation.nextQueue).toHaveLength(1);
    expect(mutation.nextQueue[0].id).toBe('existing-action');
    expect(mutation.nextQueue[0].operationId).toBe('operation-existing');
    expect(mutation.nextQueue[0].timestamp).toBe(1_000);
    expect(mutation.nextQueue[0].localCommittedAt).toBe(1_000);
    expect(mutation.nextQueue[0].payload).toMatchObject({
      baseUpdatedAt: '2026-07-14T01:00:00.000Z',
      preferences: {
        theme: 'default',
        autoResolveConflicts: false,
      },
    });
  });

  it('rotates the operation id when merging into a pending action that already recorded a failed attempt', () => {
    const existing = createPreferenceQueuedAction({
      id: 'existing-action',
      operationId: 'operation-attempted',
      payload: {
        userId: 'user-1',
        sourceUserId: 'source-user-1',
        baseUpdatedAt: '2026-07-14T01:00:00.000Z',
        preferences: {
          theme: 'default',
        },
      },
      timestamp: 1_000,
      localCommittedAt: 1_000,
      retryCount: 0,
      syncState: 'pending_sync',
      lastError: 'previous network failure',
      errorType: 'network',
    });
    const queuedAction = createPreferenceQueuedAction({
      id: 'queued-action',
      operationId: 'operation-next',
      payload: {
        userId: 'user-1',
        sourceUserId: 'source-user-1',
        baseUpdatedAt: '2026-07-14T02:00:00.000Z',
        preferences: {
          autoResolveConflicts: false,
        },
      },
    });

    const mutation = service.buildCurrentOwnerEnqueueMutation(
      [existing],
      createPreferenceAction(),
      queuedAction,
    );

    expect(mutation.resolvedActionId).toBe('existing-action');
    expect(mutation.wasEnqueued).toBe(true);
    expect(mutation.nextQueue).toHaveLength(1);
    expect(mutation.nextQueue[0].id).toBe('existing-action');
    expect(mutation.nextQueue[0].operationId).toBe('operation-next');
    expect(mutation.nextQueue[0].timestamp).toBe(1_000);
    expect(mutation.nextQueue[0].localCommittedAt).toBe(1_000);
    expect(mutation.nextQueue[0].payload).toMatchObject({
      baseUpdatedAt: '2026-07-14T02:00:00.000Z',
      preferences: {
        theme: 'default',
        autoResolveConflicts: false,
      },
    });
  });

  it('does not use a held action as a same-entity merge target', () => {
    const held = createPreferenceQueuedAction({
      id: 'held-action',
      operationId: 'operation-held',
      syncState: 'held' as never,
    });
    const pending = createPreferenceQueuedAction({
      id: 'pending-action',
      operationId: 'operation-pending',
    });

    const mutation = service.buildCurrentOwnerEnqueueMutation(
      [held],
      createPreferenceAction(),
      pending,
    );

    expect(mutation.nextQueue).toEqual([held, pending]);
    expect(mutation.resolvedActionId).toBe('pending-action');
  });

  it('does not merge a new edit into an action holding pending conflict evidence', () => {
    const marked = createPreferenceQueuedAction({
      id: 'conflict-action',
      operationId: 'operation-conflict',
      lastError: `SYNC_TASK_CONFLICT_EVIDENCE_PENDING | pending ${TASK_CONFLICT_EVIDENCE_MARKER}raw-evidence`,
      syncState: 'retry_scheduled',
    });
    const incoming = createPreferenceQueuedAction({
      id: 'new-action',
      operationId: 'operation-new',
    });

    const mutation = service.buildCurrentOwnerEnqueueMutation(
      [marked],
      createPreferenceAction(),
      incoming,
    );

    expect(mutation.nextQueue).toEqual([marked, incoming]);
    expect(mutation.resolvedActionId).toBe('new-action');
  });

  it('does not merge a newly held action into an existing same-entity action', () => {
    const existing = createPreferenceQueuedAction({
      id: 'existing-action',
      operationId: 'operation-existing',
    });
    const held = createPreferenceQueuedAction({
      id: 'held-action',
      operationId: 'operation-held',
      syncState: 'held' as never,
    });

    const mutation = service.buildCurrentOwnerEnqueueMutation(
      [existing],
      createPreferenceAction(),
      held,
    );

    expect(mutation.nextQueue).toEqual([existing, held]);
    expect(mutation.resolvedActionId).toBe('held-action');
  });

  it('preserves unresolved RetryQueue reservations across an action merge', () => {
    const existingReservation = createSupersessionReservation('reservation-existing');
    const incomingReservation = createSupersessionReservation('reservation-incoming');
    const existing = createPreferenceQueuedAction({
      id: 'existing-action',
      operationId: 'operation-existing',
      retryQueueSupersessions: [existingReservation],
    });
    const incoming = createPreferenceQueuedAction({
      retryQueueSupersessions: [incomingReservation],
    });

    const mutation = service.buildCurrentOwnerEnqueueMutation(
      [existing],
      createPreferenceAction(),
      incoming,
    );

    expect(mutation.nextQueue[0].retryQueueSupersessions).toEqual([
      existingReservation,
      incomingReservation,
    ]);
  });

  it('does not move unresolved reservations onto a new operation after an attempt', () => {
    const retryQueueSupersessions = [createSupersessionReservation('reservation-attempted')];
    const existing = createPreferenceQueuedAction({
      id: 'existing-action',
      operationId: 'operation-existing',
      lastError: 'previous network failure',
      retryQueueSupersessions,
    });
    const incoming = createPreferenceQueuedAction({
      id: 'incoming-action',
      operationId: 'operation-incoming',
    });

    const mutation = service.buildCurrentOwnerEnqueueMutation(
      [existing],
      createPreferenceAction(),
      incoming,
    );

    expect(mutation.nextQueue).toEqual([existing, incoming]);
    expect(mutation.resolvedActionId).toBe('incoming-action');
  });

  it('does not shrink a reserved create/delete pair before supersession settlement', () => {
    const retryQueueSupersessions = [createSupersessionReservation('reservation-create')];
    const existing = createPreferenceQueuedAction({
      id: 'existing-create',
      operationId: 'operation-create',
      type: 'create',
      retryQueueSupersessions,
    });
    const deleteAction: EnqueueParams = {
      ...createPreferenceAction(),
      type: 'delete',
    };
    const queuedDelete = createPreferenceQueuedAction({
      id: 'queued-delete',
      operationId: 'operation-delete',
      type: 'delete',
    });

    const mutation = service.buildCurrentOwnerEnqueueMutation(
      [existing],
      deleteAction,
      queuedDelete,
    );

    expect(mutation.wasMergeShrunk).toBe(false);
    expect(mutation.nextQueue).toEqual([
      expect.objectContaining({
        id: 'existing-create',
        type: 'delete',
        retryQueueSupersessions,
      }),
    ]);
  });
  it.each([false, true])('keeps distinct project operations when the incoming update has a write plan=%s', incomingHasPlan => {
    const projectPayload = { project: { id: 'project-1', name: 'P1' }, writePlan: { taskUpsertIds: ['task-1'], taskDeleteIds: [], connectionUpsertIds: [], connectionDeleteIds: [], taskWriteIntents: { 'task-1': 'task_text_update' as const } } };
    const existing = createPreferenceQueuedAction({ id: 'project-existing', operationId: 'project-op-a', entityType: 'project', entityId: 'project-1', payload: projectPayload as never });
    const nextPayload = incomingHasPlan ? projectPayload : { project: { ...projectPayload.project, name: 'New name' } };
    const incoming = { ...existing, id: 'project-next', operationId: 'project-op-b', payload: nextPayload as never };
    const mutation = service.buildCurrentOwnerEnqueueMutation([existing], { type: 'update', entityType: 'project', entityId: 'project-1', payload: incoming.payload }, incoming);
    expect(mutation.resolvedActionId).toBe('project-next');
    expect(mutation.nextQueue).toEqual([existing, incoming]);
  });



  it('preserves a structural restore after a structural delete instead of dropping it', () => {
    const existing: QueuedAction = {
      id: 'structure-delete',
      operationId: 'operation-delete',
      type: 'delete',
      entityType: 'task',
      entityId: 'task-structure',
      payload: { taskId: 'task-structure', projectId: 'project-structure', structureKeepChildren: {} } as never,
      timestamp: 1_000,
      localCommittedAt: 1_000,
      syncState: 'pending_sync',
      retryCount: 0,
    };
    const restoreAction: EnqueueParams = {
      type: 'update', entityType: 'task', entityId: 'task-structure',
      payload: {
        task: { id: 'task-structure' } as never,
        projectId: 'project-structure',
        writeIntent: 'task_structure_update',
        structureRestore: {} as never,
      },
    };
    const restoreQueued: QueuedAction = {
      ...existing,
      id: 'structure-restore',
      operationId: 'operation-restore',
      type: 'update',
      payload: restoreAction.payload as never,
      timestamp: 2_000,
      localCommittedAt: 2_000,
    };
    const mutation = service.buildCurrentOwnerEnqueueMutation([existing], restoreAction, restoreQueued);
    expect(mutation.wasEnqueued).toBe(true);
    expect(mutation.nextQueue.map(action => action.id)).toEqual(['structure-delete', 'structure-restore']);
  });

  it('preserves a root-only task recovery after a structural delete', () => {
    const existing: QueuedAction = {
      id: 'structure-delete', operationId: 'operation-delete', type: 'delete', entityType: 'task',
      entityId: 'task-structure',
      payload: { taskId: 'task-structure', projectId: 'project-structure', structureKeepChildren: {} } as never,
      timestamp: 1_000, localCommittedAt: 1_000, syncState: 'pending_sync', retryCount: 0,
    };
    const action: EnqueueParams = {
      type: 'update', entityType: 'task', entityId: 'task-structure',
      payload: {
        task: { id: 'task-structure' } as never,
        projectId: 'project-structure',
        writeIntent: 'task_soft_delete',
        structureTaskOnlyRestore: {
          operationId: 'operation-delete', deletedTaskId: 'task-structure',
          expectedDeletedAt: '2026-12-07T12:00:00.000Z',
        },
      },
    };
    const queued: QueuedAction = {
      ...existing, id: 'task-only-restore', operationId: 'operation-restore', type: 'update',
      payload: action.payload as never, timestamp: 2_000, localCommittedAt: 2_000,
    };
    const mutation = service.buildCurrentOwnerEnqueueMutation([existing], action, queued);
    expect(mutation.wasEnqueued).toBe(true);
    expect(mutation.nextQueue.map(value => value.id)).toEqual(['structure-delete', 'task-only-restore']);
  });
});

function createSupersessionReservation(token: string): RetryQueueSupersessionReservation {
  return {
    token,
    ownerUserId: 'user-1',
    entityType: 'task',
    entityId: 'task-1',
    actionId: 'existing-action',
    actionOperationId: 'operation-existing',
    retryItems: [{ id: 'retry-1', operationId: 'retry-operation-1' }],
  };
}
