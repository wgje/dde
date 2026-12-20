import { Injector, runInInjectionContext, signal } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RetryQueueService, TaskSyncOperationsService } from '../core-bridge';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { QueueBackupService } from './queue-backup.service';
import { TaskReplayIdentityConflictRecoveryService } from './task-replay-identity-conflict-recovery.service';
import { buildTaskReplayIdentityConflictError } from './action-queue-task-conflict-evidence.helpers';
import { formatRetryError } from './action-queue-retry-serialization';
import {
  createTaskReplayIdentityConflictArchive,
  type TaskReplayIdentityConflictArchive,
} from './queue-conflict-recovery.helpers';
import type { DeadLetterItem, TaskPayload } from './action-queue.types';
import type { RetryQueueItem } from '../app/core/services/sync/retry-queue.types';

const ownerUserId = 'user-1';
const projectId = 'project-1';
const taskId = 'task-1';

function taskPayload(title = 'failed action payload'): TaskPayload {
  return {
    projectId,
    sourceUserId: ownerUserId,
    writeIntent: 'task_full_upsert',
    task: {
      id: taskId,
      displayId: 'T-1',
      title,
      content: `${title} body`,
      stage: 0,
      parentId: null,
      order: 0,
      rank: 10000,
      status: 'active',
      x: 0,
      y: 0,
      createdDate: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:01:00.000Z',
      deletedAt: null,
    },
  };
}

function retryCandidate(id = 'retry-candidate-1', title = 'retry payload'): RetryQueueItem {
  const payload = taskPayload(title);
  return {
    id,
    type: 'task',
    operation: 'upsert',
    data: payload.task,
    projectId,
    retryCount: 2,
    createdAt: 1765843200000,
    sourceUserId: ownerUserId,
    operationId: '00000000-0000-4000-8000-000000000701',
    writeIntent: payload.writeIntent,
  };
}

function conflictItem(candidates: RetryQueueItem[]): DeadLetterItem {
  const payload = taskPayload();
  const error = buildTaskReplayIdentityConflictError({
    actionId: 'action-task-conflict',
    operationId: '00000000-0000-4000-8000-000000000702',
    taskId,
    projectId,
    sourceUserId: ownerUserId,
    actionType: 'task:update',
    conflictKind: 'retry-identity-mismatch',
    retryCandidates: candidates,
    capturedAt: '2026-12-16T00:02:00.000Z',
  });
  return {
    action: {
      id: 'action-task-conflict',
      operationId: '00000000-0000-4000-8000-000000000702',
      type: 'update',
      entityType: 'task',
      entityId: taskId,
      payload,
      timestamp: 1765843200000,
      localCommittedAt: 1765843200000,
      retryCount: 1,
      syncState: 'dead_letter',
      lastError: formatRetryError(error),
      errorType: 'business',
    },
    failedAt: '2026-12-16T00:03:00.000Z',
    reason: 'business',
  };
}

describe('TaskReplayIdentityConflictRecoveryService', () => {
  const owner = signal<string | null>(ownerUserId);
  const deadLetters = signal<DeadLetterItem[]>([]);
  let authFence = 'authority-1';
  let item: DeadLetterItem;
  let candidate: RetryQueueItem;
  let service: TaskReplayIdentityConflictRecoveryService;
  const remoteEvidence = {
    ownerUserId,
    projectId,
    taskId,
    readAt: '2026-12-16T00:04:00.000Z',
    row: {
      id: taskId,
      project_id: projectId,
      title: 'remote task',
      content: 'remote body',
      updated_at: '2026-12-16T00:03:30.000Z',
    },
  };
  const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const mockInspectRetry = vi.fn();
  const mockReserve = vi.fn();
  const mockRetryProcess = vi.fn();
  const mockReadRemote = vi.fn();
  const mockRestoreArchives = vi.fn();
  const mockArchive = vi.fn();
  const mockRetryWithSupersessions = vi.fn();
  const mockRetryArchived = vi.fn();

  beforeEach(() => {
    owner.set(ownerUserId);
    authFence = 'authority-1';
    candidate = retryCandidate();
    item = conflictItem([candidate]);
    deadLetters.set([item]);
    mockInspectRetry.mockReset().mockResolvedValue({ status: 'ready', candidates: [candidate] });
    mockReserve.mockReset().mockResolvedValue(true);
    mockRetryProcess.mockReset().mockResolvedValue({});
    mockReadRemote.mockReset().mockResolvedValue({ status: 'ready', evidence: remoteEvidence });
    mockRestoreArchives.mockReset().mockResolvedValue([]);
    mockArchive.mockReset().mockImplementation(async (
      _itemId: string,
      source: DeadLetterItem,
      input: Parameters<typeof createTaskReplayIdentityConflictArchive>[0] extends infer T
        ? Omit<Extract<T, object>, 'ownerUserId' | 'item'>
        : never,
      removeSource: boolean,
    ) => {
      const created = await createTaskReplayIdentityConflictArchive({
        ...(input as Omit<Parameters<typeof createTaskReplayIdentityConflictArchive>[0], 'ownerUserId' | 'item'>),
        ownerUserId,
        item: source,
      });
      if (created.status !== 'ready') return created;
      if (removeSource) deadLetters.set([]);
      return {
        status: 'archived' as const,
        archive: created.archive,
        deadLetters: removeSource ? [] : deadLetters(),
        sourceRemoved: removeSource,
      };
    });
    mockRetryWithSupersessions.mockReset().mockResolvedValue(true);
    mockRetryArchived.mockReset().mockResolvedValue(true);
    mockRetryProcess.mockImplementation(async () => {
      deadLetters.set([]);
      return {};
    });

    const actionQueue = {
      deadLetterQueue: deadLetters,
      pendingActions: signal([]),
      storage: {
        archiveTaskReplayIdentityConflict: mockArchive,
        retryDeadLetterWithSupersessions: mockRetryWithSupersessions,
        retryArchivedTaskReplayConflict: mockRetryArchived,
        readDeadLetterForRecovery: async (itemId: string, observed?: DeadLetterItem) => {
          const match = deadLetters().find(candidate => candidate.action.id === itemId
            && (!observed || JSON.stringify(candidate) === JSON.stringify(observed)));
          return match ? { status: 'ready' as const, item: structuredClone(match) }
            : { status: 'source-missing' as const };
        },
      },
    };
    const injector = Injector.create({ providers: [
      TaskReplayIdentityConflictRecoveryService,
      { provide: ActionQueueService, useValue: actionQueue },
      { provide: RetryQueueService, useValue: {
        inspectTaskReplayIdentityConflictCandidates: mockInspectRetry,
        reserveActionQueueSupersession: mockReserve,
        processQueue: mockRetryProcess,
      } },
      { provide: TaskSyncOperationsService, useValue: {
        readTaskReplayRemoteEvidence: mockReadRemote,
      } },
      { provide: QueueBackupService, useValue: {
        restoreTaskReplayIdentityConflictArchives: mockRestoreArchives,
      } },
      { provide: AuthService, useValue: {
        currentUserId: () => owner(),
        captureAuthIdentityFence: () => authFence,
      } },
      { provide: LoggerService, useValue: { category: vi.fn(() => mockLogger) } },
    ] });
    service = runInInjectionContext(injector, () => injector.get(TaskReplayIdentityConflictRecoveryService));
  });

  it('inspects the original action, captured candidates, live candidates, and remote task row', async () => {
    const result = await service.inspectTaskReplayIdentityConflict(item.action.id, item);

    expect(result).toMatchObject({
      status: 'ready',
      item,
      failureEvidence: {
        version: 1,
        actionId: item.action.id,
        retryCandidates: [expect.objectContaining({ id: candidate.id })],
      },
      retryCandidates: [candidate],
      remoteEvidence,
    });
    expect(mockInspectRetry).toHaveBeenCalledWith({
      ownerUserId, taskId, projectId,
    });
    expect(mockReadRemote).toHaveBeenCalledWith(
      (item.action.payload as TaskPayload).task, projectId, ownerUserId,
    );
  });

  it('keeps the live retry candidate and archives the failed action with both payloads and remote evidence', async () => {
    const result = await service.recoverTaskReplayIdentityConflict(
      item.action.id, item, 'keep-retry-candidate-preserve-action',
    );

    expect(result).toMatchObject({
      status: 'resolved',
      decision: 'keep-retry-candidate-preserve-action',
      requeued: false,
      keptRetryCandidate: true,
      archive: {
        decision: 'keep-retry-candidate-preserve-action',
        item,
        retryCandidates: [candidate],
        remoteEvidence,
      },
    });
    expect(mockArchive).toHaveBeenCalledWith(
      item.action.id,
      item,
      expect.objectContaining({
        decision: 'keep-retry-candidate-preserve-action',
        retryCandidates: [candidate],
        remoteEvidence,
      }),
      true,
    );
    expect(mockRetryProcess).toHaveBeenCalledWith(undefined, true);
    expect(mockRetryWithSupersessions).not.toHaveBeenCalled();
    expect(deadLetters()).toEqual([]);
  });

  it('requeues the original action/operation after reserving exact supersession of archived retry candidates', async () => {
    const snapshot = structuredClone(item);
    const result = await service.recoverTaskReplayIdentityConflict(
      item.action.id, item, 'use-action-payload-preserve-conflict',
    );

    expect(result).toMatchObject({
      status: 'resolved',
      decision: 'use-action-payload-preserve-conflict',
      requeued: true,
      keptRetryCandidate: false,
    });
    if (result.status !== 'resolved') return;
    expect(result.archive.retryCandidates).toEqual([candidate]);
    expect(result.archive.supersessionToken).toEqual(expect.any(String));
    expect(mockReserve).toHaveBeenCalledWith(
      {
        token: result.archive.supersessionToken,
        ownerUserId,
        entityType: 'task',
        entityId: taskId,
        actionId: item.action.id,
        actionOperationId: item.action.operationId,
        retryItems: [{ id: candidate.id, operationId: candidate.operationId }],
      },
      expect.any(AbortSignal),
      [candidate],
    );
    expect(mockRetryWithSupersessions).toHaveBeenCalledWith(
      item.action.id,
      item,
      [expect.objectContaining({
        token: result.archive.supersessionToken,
        actionId: item.action.id,
        actionOperationId: item.action.operationId,
      })],
    );
    expect(mockRetryArchived).not.toHaveBeenCalled();
    expect(item).toEqual(snapshot);
    expect(item.action.operationId).toBe(snapshot.action.operationId);
    expect(item.action.payload).toEqual(snapshot.action.payload);
  });

  it('requeues the original action after failure-time evidence is archived when the live candidate already disappeared', async () => {
    mockInspectRetry.mockResolvedValueOnce({ status: 'ready', candidates: [] });
    mockRetryArchived.mockImplementationOnce(async () => {
      deadLetters.set([]);
      return true;
    });

    const result = await service.recoverTaskReplayIdentityConflict(
      item.action.id, item, 'use-action-payload-preserve-conflict',
    );

    expect(result).toMatchObject({ status: 'resolved', requeued: true });
    if (result.status !== 'resolved') return;
    expect(result.archive.retryCandidates).toEqual([]);
    expect(result.archive.failureEvidence?.retryCandidates).toEqual([candidate]);
    expect(mockReserve).not.toHaveBeenCalled();
    expect(mockRetryArchived).toHaveBeenCalledWith(item.action.id, item);
    expect(item.action.operationId).toBe('00000000-0000-4000-8000-000000000702');
  });

  it('refuses keep-retry when live candidates are ambiguous or missing', async () => {
    mockInspectRetry.mockResolvedValueOnce({
      status: 'ready',
      candidates: [candidate, retryCandidate('retry-candidate-2')],
    });
    await expect(service.recoverTaskReplayIdentityConflict(
      item.action.id, item, 'keep-retry-candidate-preserve-action',
    )).resolves.toEqual({ status: 'ambiguous-retry-candidates' });
    expect(mockArchive).not.toHaveBeenCalled();

    mockInspectRetry.mockResolvedValueOnce({ status: 'ready', candidates: [] });
    await expect(service.recoverTaskReplayIdentityConflict(
      item.action.id, item, 'keep-retry-candidate-preserve-action',
    )).resolves.toEqual({ status: 'retry-candidate-missing' });
    expect(mockArchive).not.toHaveBeenCalled();
  });

  it('does not reserve or requeue after owner change during remote evidence read', async () => {
    mockReadRemote.mockImplementationOnce(async () => {
      owner.set('user-2');
      authFence = 'authority-2';
      return { status: 'ready', evidence: remoteEvidence };
    });

    await expect(service.recoverTaskReplayIdentityConflict(
      item.action.id, item, 'use-action-payload-preserve-conflict',
    )).resolves.toEqual({ status: 'owner-stale' });
    expect(mockArchive).not.toHaveBeenCalled();
    expect(mockReserve).not.toHaveBeenCalled();
    expect(mockRetryWithSupersessions).not.toHaveBeenCalled();
    expect(deadLetters()).toEqual([item]);
  });

  it('keeps both sources when remote task evidence cannot be read', async () => {
    mockReadRemote.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'read-failed',
    });

    await expect(service.recoverTaskReplayIdentityConflict(
      item.action.id, item, 'keep-retry-candidate-preserve-action',
    )).resolves.toEqual({ status: 'remote-unavailable', reason: 'read-failed' });
    expect(mockArchive).not.toHaveBeenCalled();
    expect(mockInspectRetry).toHaveBeenCalledOnce();
    expect(deadLetters()).toEqual([item]);
  });
});
