import { beforeEach, describe, expect, it } from 'vitest';

import { setupActionQueueProcessorsHarness } from './action-queue-processors.spec-helpers';

import type { QueueProcessorContext } from './action-queue-processing.types';
import {
  getProcessor,
  mockActionQueueService,
  mockAuthService,
  mockSyncService,
  mockToastService,
  type QueuedAction,
} from './action-queue-processors.spec-helpers';

type DurableOutcome = 'retry' | 'dead-letter' | 'missing' | 'persistence-failed';

function liveContext(): QueueProcessorContext {
  return { leaseSignal: new AbortController().signal, isCurrent: () => true };
}

function connectionAction(overrides: Partial<QueuedAction> = {}): QueuedAction {
  const connection = { id: 'connection-legacy-quarantine', source: 'task-a', target: 'task-b' };
  return {
    id: 'action-legacy-connection',
    operationId: 'op-legacy-connection',
    type: 'update',
    entityType: 'connection',
    entityId: connection.id,
    payload: { connection, projectId: 'project-1', sourceUserId: 'legacy-user' },
    timestamp: 1,
    retryCount: 0,
    ...overrides,
  } as QueuedAction;
}

function taskAction(overrides: Partial<QueuedAction> = {}): QueuedAction {
  const task = { id: 'task-legacy-quarantine', title: 'Legacy task', content: 'Keep original content' };
  return {
    id: 'action-legacy-task',
    operationId: 'op-legacy-task',
    type: 'create',
    entityType: 'task',
    entityId: task.id,
    payload: { task, projectId: 'project-1', sourceUserId: 'legacy-user' },
    timestamp: 1,
    retryCount: 0,
    ...overrides,
  } as QueuedAction;
}

function focusAction(): QueuedAction {
  const record = {
    id: 'focus-legacy',
    userId: 'legacy-user',
    startedAt: '2026-12-01T00:00:00.000Z',
    endedAt: null,
    updatedAt: '2026-12-01T00:00:01.000Z',
  };
  return {
    id: 'action-legacy-focus',
    operationId: 'op-legacy-focus',
    type: 'update',
    entityType: 'focus-session',
    entityId: record.id,
    payload: { record, sourceUserId: 'legacy-user' },
    timestamp: 1,
    retryCount: 0,
  } as QueuedAction;
}

describe('entity processors durable quarantine', () => {
  beforeEach(() => {
    setupActionQueueProcessorsHarness();
  });

  it.each([
    ['connection', 'connection:delete', () => connectionAction({ type: 'delete' })],
    ['task', 'task:delete', () => taskAction({
      type: 'delete',
      payload: { taskId: 'task-legacy-quarantine', projectId: 'project-1', sourceUserId: 'legacy-user' },
    })],
    ['focus-session', 'focus-session:update', () => focusAction()],
  ])('%s legacy owner mismatch awaits durable ACK and acknowledges only on dead-letter', async (_label, processorKey, createAction) => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    const action = createAction();
    mockActionQueueService.moveToDeadLetterDurably.mockResolvedValue('dead-letter');

    const result = await getProcessor(processorKey)(action, liveContext());

    expect(result).toBe(true);
    expect(mockActionQueueService.moveToDeadLetterDurably).toHaveBeenCalledTimes(1);
    expect(mockActionQueueService.moveToDeadLetterDurably).toHaveBeenCalledWith(
      action, expect.any(String), expect.any(Function),
    );
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
    expect(mockToastService.warning).toHaveBeenCalled();
  });

  it.each<[string, DurableOutcome]>([
    ['retry', 'retry'],
    ['persistence-failed', 'persistence-failed'],
    ['missing', 'missing'],
  ])('connection legacy quarantine with %s ACK keeps the action queued without toast', async (_label, outcome) => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    mockActionQueueService.moveToDeadLetterDurably.mockResolvedValue(outcome);

    const result = await getProcessor('connection:create')(connectionAction({ type: 'create' }), liveContext());

    expect(result).toBe(false);
    expect(mockActionQueueService.moveToDeadLetterDurably).toHaveBeenCalledTimes(1);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
    expect(mockToastService.warning).not.toHaveBeenCalled();
  });

  it('connection legacy quarantine propagates a durable store throw instead of dequeuing', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    mockActionQueueService.moveToDeadLetterDurably.mockRejectedValue(new Error('durable store unavailable'));

    await expect(getProcessor('connection:update')(connectionAction(), liveContext()))
      .rejects.toThrow('durable store unavailable');

    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
    expect(mockToastService.warning).not.toHaveBeenCalled();
  });

  it('connection quarantine aborts acknowledgement when the owner changes during the durable ACK', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    mockActionQueueService.moveToDeadLetterDurably.mockImplementationOnce(async () => {
      mockAuthService.currentUserId.mockReturnValue('switched-user');
      return 'dead-letter';
    });

    const result = await getProcessor('connection:update')(connectionAction(), liveContext());

    expect(result).toBe(false);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
    expect(mockToastService.warning).not.toHaveBeenCalled();
    expect(mockSyncService.pushConnectionFromActionQueue).not.toHaveBeenCalled();
  });

  it.each([
    ['connection', 'connection:update', () => connectionAction()],
    ['task', 'task:update', () => taskAction({
      type: 'update',
      payload: {
        task: { id: 'task-legacy-quarantine', title: 'Legacy task', content: 'Keep original content' },
        projectId: 'project-1',
        sourceUserId: 'legacy-user',
        writeIntent: 'full-upsert' as const,
      },
    })],
  ])('%s quarantine treats a stale lease after dead-letter ACK as pending, not success', async (_label, processorKey, createAction) => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    let current = true;
    mockActionQueueService.moveToDeadLetterDurably.mockImplementationOnce(async () => {
      current = false;
      return 'dead-letter';
    });

    const result = await getProcessor(processorKey)(createAction(), {
      leaseSignal: new AbortController().signal,
      isCurrent: () => current,
    });

    expect(result).toBe(false);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
    expect(mockToastService.warning).not.toHaveBeenCalled();
    expect(mockSyncService.pushTask).not.toHaveBeenCalled();
    expect(mockSyncService.pushConnectionFromActionQueue).not.toHaveBeenCalled();
  });

  it('connection quarantine keeps the original payload and never rebinds a foreign owner', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    const payload = {
      connection: { id: 'connection-foreign-owner', source: 'task-a', target: 'task-b' },
      projectId: 'project-1',
      sourceUserId: 'legacy-user',
    };
    mockActionQueueService.moveToDeadLetterDurably.mockResolvedValue('dead-letter');

    const result = await getProcessor('connection:update')(
      connectionAction({ type: 'update', payload }), liveContext(),
    );

    expect(result).toBe(true);
    const [queued, reason, fence] = mockActionQueueService.moveToDeadLetterDurably.mock.calls[0] as [
      QueuedAction, string, () => boolean,
    ];
    expect(queued.payload).toEqual(payload);
    expect(reason).toContain('legacy-user');
    expect(fence()).toBe(true);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
  });

  it('connection quarantine without source metadata awaits durable ACK without rebinding the owner', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    const payload = {
      connection: { id: 'connection-missing-owner', source: 'task-a', target: 'task-b' },
      projectId: 'project-1',
    };
    mockActionQueueService.moveToDeadLetterDurably.mockResolvedValue('dead-letter');

    const result = await getProcessor('connection:create')(
      connectionAction({ type: 'create', payload }), liveContext(),
    );

    expect(result).toBe(true);
    const [queued, , fence] = mockActionQueueService.moveToDeadLetterDurably.mock.calls[0] as [QueuedAction, string, () => boolean];
    expect(queued.payload).toEqual(payload);
    expect(fence()).toBe(true);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
  });

  it('task quarantine with retry ACK stays pending instead of claiming success', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    mockActionQueueService.moveToDeadLetterDurably.mockResolvedValue('retry');

    const result = await getProcessor('task:create')(taskAction(), liveContext());

    expect(result).toBe(false);
    expect(mockActionQueueService.moveToDeadLetterDurably).toHaveBeenCalledTimes(1);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
  });

  it('task quarantine with persistence-failed ACK defers instead of claiming success', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    mockActionQueueService.moveToDeadLetterDurably.mockResolvedValue('persistence-failed');

    const result = await getProcessor('task:create')(taskAction(), liveContext());

    expect(result).toBe(false);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
  });

  it('task quarantine without metadata propagates a durable throw instead of dequeuing', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    mockActionQueueService.moveToDeadLetterDurably.mockRejectedValue(new Error('persist failed'));

    await expect(getProcessor('task:create')(
      taskAction({ payload: { task: { id: 'task-no-owner', title: 'No owner', content: 'keep' }, projectId: 'project-1' } }),
      liveContext(),
    )).rejects.toThrow('persist failed');

    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
    expect(mockSyncService.pushTask).not.toHaveBeenCalled();
  });

  it('task quarantine keeps the original payload after owner changes mid-ACK', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    const payload = {
      task: { id: 'task-legacy-quarantine', title: 'Legacy task', content: 'Keep original content' },
      projectId: 'project-1',
      sourceUserId: 'legacy-user',
      writeIntent: 'full-upsert' as const,
    };
    mockActionQueueService.moveToDeadLetterDurably.mockImplementationOnce(async (queued: QueuedAction) => {
      expect(queued.payload).toEqual(payload);
      mockAuthService.currentUserId.mockReturnValue('switched-user');
      return 'dead-letter';
    });

    const result = await getProcessor('task:update')(
      taskAction({ type: 'update', payload }), liveContext(),
    );

    expect(result).toBe(false);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
    expect(mockToastService.warning).not.toHaveBeenCalled();
  });

  it('focus-session quarantine with missing ACK does not report success', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    mockActionQueueService.moveToDeadLetterDurably.mockResolvedValue('missing');

    const result = await getProcessor('focus-session:update')(focusAction(), liveContext());

    expect(result).toBe(false);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
  });

  it('preference legacy owner mismatch awaits durable ACK before acknowledging', async () => {
    mockAuthService.currentUserId.mockReturnValue('current-user');
    mockActionQueueService.moveToDeadLetterDurably.mockResolvedValue('dead-letter');
    const action = {
      id: 'action-legacy-preference',
      operationId: 'op-legacy-preference',
      type: 'update',
      entityType: 'preference',
      entityId: 'preference-1',
      payload: { preferences: { theme: 'dark' }, userId: 'legacy-user', sourceUserId: 'legacy-user' },
      timestamp: 1,
      retryCount: 0,
    } as QueuedAction;

    const result = await getProcessor('preference:update')(action, liveContext());

    expect(result).toBe(true);
    expect(mockActionQueueService.moveToDeadLetterDurably).toHaveBeenCalledTimes(1);
    expect(mockActionQueueService.moveToDeadLetter).not.toHaveBeenCalled();
  });
});
