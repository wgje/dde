import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { getProcessor, mockActionQueueService, mockSyncService, setupActionQueueProcessorsHarness } from './action-queue-processors.spec-helpers';
import type { TaskPurgeResult } from '../app/core/services/sync/task-sync-operations.types';

const action = {
  id: 'delete-conflict', operationId: 'op-delete-conflict', type: 'delete' as const,
  entityType: 'task' as const, entityId: 't-1',
  payload: { taskId: 't-1', projectId: 'p-1', sourceUserId: 'test-user', baseUpdatedAt: '2026-12-20T00:00:00Z' },
};
const detailed = vi.fn<(...args: unknown[]) => Promise<TaskPurgeResult>>();
const taskSync = mockSyncService as typeof mockSyncService & { deleteTaskForReplay?: typeof detailed };
const rejected: TaskPurgeResult = {
  success: false, deletedTaskIds: [], skippedTaskIds: ['t-1'], retriedTaskIds: [],
};

describe('task delete replay handoff', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    setupActionQueueProcessorsHarness();
    detailed.mockReset();
    taskSync.deleteTaskForReplay = detailed;
  });
  afterEach(() => { delete taskSync.deleteTaskForReplay; vi.unstubAllGlobals(); });

  it('settles only locally after durable conflict capture, never as remote success', async () => {
    detailed.mockResolvedValue({ ...rejected, conflictTaskIds: ['t-1'], conflictPersisted: true });
    expect(await getProcessor('task:delete')(action)).toBe(true);
    expect(detailed).toHaveBeenCalledWith('t-1', 'p-1', 'test-user', action.payload.baseUpdatedAt, action.operationId);
    expect(mockActionQueueService.markActionResolvedWithoutRemote).toHaveBeenCalledWith(action.id);
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
    expect(mockActionQueueService.failRetry).not.toHaveBeenCalled();
    expect(mockSyncService.deleteTask).not.toHaveBeenCalled();
  });

  it.each([
    { ...rejected, conflictTaskIds: ['t-1'], conflictPersisted: false },
    { ...rejected, conflictTaskIds: ['other-task'], conflictPersisted: true },
    rejected,
  ])('keeps unproven conflict outcomes retryable: %j', async result => {
    detailed.mockResolvedValue(result);
    expect(await getProcessor('task:delete')(action)).toEqual(expect.objectContaining({ outcome: 'failed' }));
    expect(mockActionQueueService.markActionResolvedWithoutRemote).not.toHaveBeenCalled();
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
  });

  it('retains the legacy boolean adapter when the detailed API is absent', async () => {
    delete taskSync.deleteTaskForReplay;
    expect(await getProcessor('task:delete')(action)).toBe(true);
    expect(mockSyncService.deleteTask).toHaveBeenCalledWith('t-1', 'p-1', 'test-user', false, action.payload.baseUpdatedAt, action.operationId);
    expect(mockActionQueueService.markActionSyncedRemotely).toHaveBeenCalledWith(action.id);
  });

  it('does not settle after a writer lease becomes stale while capturing evidence', async () => {
    let current = true;
    detailed.mockImplementation(async () => {
      current = false;
      return { ...rejected, conflictTaskIds: ['t-1'], conflictPersisted: true };
    });
    const result = await getProcessor('task:delete')(action, {
      leaseSignal: new AbortController().signal, isCurrent: () => current,
    });
    expect(result).toEqual(expect.objectContaining({ outcome: 'defer-retry' }));
    expect(mockActionQueueService.markActionResolvedWithoutRemote).not.toHaveBeenCalled();
    expect(mockActionQueueService.markActionSyncedRemotely).not.toHaveBeenCalled();
  });
});
