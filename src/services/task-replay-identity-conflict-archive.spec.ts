import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ActionQueueStorageService, LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { QueueBackupService } from './queue-backup.service';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { NetworkAwarenessService } from './network-awareness.service';
import { mockSentryLazyLoaderService } from '../test-setup.mocks';
import { createMockContext, mockLoggerService, mockNetworkAwarenessService, mockToastService } from './action-queue-storage.spec-helpers';
import { buildTaskReplayIdentityConflictError } from './action-queue-task-conflict-evidence.helpers';
import { formatRetryError } from './action-queue-retry-serialization';
import { createSyncOperationId } from '../utils/sync-operation-id';
import {
  buildTaskReplaySupersessionReservation,
  type TaskReplayRemoteEvidence,
} from './queue-conflict-recovery.helpers';
import type { DeadLetterItem, TaskPayload } from './action-queue.types';
import type { RetryQueueItem } from '../app/core/services/sync/retry-queue.types';

const ownerId = 'user-1';
const projectId = 'project-1';
const taskId = 'task-1';

function payload(title: string): TaskPayload {
  return {
    projectId,
    sourceUserId: ownerId,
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

function candidate(): RetryQueueItem {
  const data = payload('retry candidate');
  return {
    id: 'retry-candidate-1',
    type: 'task',
    operation: 'upsert',
    data: data.task,
    projectId,
    retryCount: 2,
    createdAt: 1765843200000,
    sourceUserId: ownerId,
    operationId: '00000000-0000-4000-8000-000000000811',
    writeIntent: data.writeIntent,
  };
}

function conflictItem(
  retryCandidates: RetryQueueItem[],
  actionId = 'action-task-conflict',
  operationId = '00000000-0000-4000-8000-000000000812',
): DeadLetterItem {
  const data = payload('failed action');
  const error = buildTaskReplayIdentityConflictError({
    actionId,
    operationId,
    taskId,
    projectId,
    sourceUserId: ownerId,
    actionType: 'task:update',
    conflictKind: 'retry-identity-mismatch',
    retryCandidates,
    capturedAt: '2026-12-16T00:02:00.000Z',
  });
  return {
    action: {
      id: actionId,
      operationId,
      type: 'update',
      entityType: 'task',
      entityId: taskId,
      payload: data,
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

describe('Task replay identity conflict durable archive', () => {
  let service: ActionQueueStorageService;
  let backup: QueueBackupService;
  let context = createMockContext();
  const owner = signal<string | null>(ownerId);
  const remoteEvidence: TaskReplayRemoteEvidence = {
    ownerUserId: ownerId,
    projectId,
    taskId,
    readAt: '2026-12-16T00:04:00.000Z',
    row: { id: taskId, project_id: projectId, title: 'remote', content: 'remote body' },
  };

  beforeEach(() => {
    localStorage.clear();
    owner.set(ownerId);
    vi.stubGlobal('indexedDB', new IDBFactory());
    const injector = Injector.create({ providers: [ActionQueueStorageService,
      ActionQueueOwnerStorageService, ActionQueueSchedulerService, QueueBackupService,
      { provide: LoggerService, useValue: mockLoggerService },
      { provide: ToastService, useValue: mockToastService },
      { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoaderService },
      { provide: NetworkAwarenessService, useValue: mockNetworkAwarenessService },
      { provide: AuthService, useValue: { currentUserId: owner } },
    ] });
    service = runInInjectionContext(injector, () => injector.get(ActionQueueStorageService));
    backup = injector.get(QueueBackupService);
    context = createMockContext();
    service.init(context);
  });

  afterEach(() => { service.reset(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  async function seed(retryCandidates = [candidate()]) {
    const item = conflictItem(retryCandidates);
    service.deadLetterQueue.set([item]);
    service.deadLetterSize.set(1);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerId}`, JSON.stringify([item]));
    await backup.backupDeadLetters([item], ownerId);
    return item;
  }

  it('stages the original action, live candidate, failure snapshot and remote row without hiding the source', async () => {
    const item = await seed();
    const token = createSyncOperationId();
    const result = await service.archiveTaskReplayIdentityConflict(item.action.id, item, {
      decision: 'use-action-payload-preserve-conflict',
      retryCandidates: [candidate()],
      remoteEvidence,
      supersessionToken: token,
    }, false);

    expect(result).toMatchObject({
      status: 'archived',
      sourceRemoved: false,
      archive: {
        decision: 'use-action-payload-preserve-conflict',
        item,
        retryCandidates: [candidate()],
        remoteEvidence,
        failureEvidence: {
          actionId: item.action.id,
          retryCandidates: [candidate()],
        },
        supersessionToken: token,
      },
    });
    expect(service.deadLetterQueue()).toEqual([item]);
    expect(await backup.restoreDeadLetters(ownerId)).toEqual([item]);
    const archives = await backup.restoreTaskReplayIdentityConflictArchives(ownerId);
    expect(archives).toHaveLength(1);
    expect(archives?.[0].item.action.operationId).toBe(item.action.operationId);
    expect(archives?.[0].item.action.payload).toEqual(item.action.payload);
  });

  it('requeues the exact original operation with its fenced supersession only after an archive seal exists', async () => {
    const item = await seed();
    const token = createSyncOperationId();
    await service.archiveTaskReplayIdentityConflict(item.action.id, item, {
      decision: 'use-action-payload-preserve-conflict',
      retryCandidates: [candidate()],
      remoteEvidence,
      supersessionToken: token,
    }, false);
    const archives = await backup.restoreTaskReplayIdentityConflictArchives(ownerId);
    const reservation = buildTaskReplaySupersessionReservation(archives![0])!;
    expect(await service.retryDeadLetterWithSupersessions(
      item.action.id,
      item,
      [{ ...reservation, token: createSyncOperationId() }],
    )).toBe(false);
    expect(service.deadLetterQueue()).toEqual([item]);

    expect(await service.retryDeadLetterWithSupersessions(
      item.action.id, item, [reservation],
    )).toBe(true);
    expect(context.pendingActions()).toEqual([expect.objectContaining({
      id: item.action.id,
      operationId: item.action.operationId,
      payload: item.action.payload,
      syncState: 'pending_sync',
      retryQueueSupersessions: [reservation],
    })]);
    expect(service.deadLetterQueue()).toEqual([]);
    await vi.waitFor(() =>
      expect(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerId}`)).toBe('[]'));
  });

  it('archives and removes the failed action when the live retry candidate is kept', async () => {
    const item = await seed();
    const result = await service.archiveTaskReplayIdentityConflict(item.action.id, item, {
      decision: 'keep-retry-candidate-preserve-action',
      retryCandidates: [candidate()],
      remoteEvidence,
    }, true);

    expect(result).toMatchObject({
      status: 'archived',
      sourceRemoved: true,
      archive: { decision: 'keep-retry-candidate-preserve-action' },
    });
    expect(service.deadLetterQueue()).toEqual([]);
    expect(await backup.restoreDeadLetters(ownerId)).toEqual([]);
    expect(await backup.restoreTaskReplayIdentityConflictArchives(ownerId)).toHaveLength(1);
  });

  it('rejects an archive when the candidate evidence differs from the durable live snapshot', async () => {
    const item = await seed();
    const changed = candidate();
    changed.operationId = '';
    const result = await service.archiveTaskReplayIdentityConflict(item.action.id, item, {
      decision: 'keep-retry-candidate-preserve-action',
      retryCandidates: [changed],
      remoteEvidence,
    }, true);

    expect(result).toMatchObject({ status: 'rejected', reason: 'invalid-evidence' });
    expect(service.deadLetterQueue()).toEqual([item]);
    expect(await backup.restoreTaskReplayIdentityConflictArchives(ownerId)).toEqual([]);
  });

  it('does not put another tab’s archived task replay source back into the conflict projection', async () => {
    const item = await seed();
    const peer = conflictItem([candidate()], 'peer-archived-task', '00000000-0000-4000-8000-000000000855');
    const decision = 'keep-retry-candidate-preserve-action';
    const evidence = { decision, retryCandidates: [candidate()], remoteEvidence } as const;
    await backup.backupDeadLetters([item, peer], ownerId);
    service.deadLetterQueue.set([item, peer]);
    expect(await backup.archiveTaskReplayIdentityConflict(ownerId, peer, evidence, true, () => true))
      .toMatchObject({ status: 'archived', sourceRemoved: true });

    expect(await service.archiveTaskReplayIdentityConflict(item.action.id, item, evidence, true))
      .toMatchObject({ status: 'archived', sourceRemoved: true });
    expect(service.deadLetterQueue()).toEqual([]);
    const key = LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY + '.' + ownerId;
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([]);
    expect(await backup.restoreTaskReplayIdentityConflictArchives(ownerId)).toHaveLength(2);
  });

  it('recovers a durable source that is missing from the in-memory list instead of requiring list membership', async () => {
    const item = await seed();
    service.deadLetterQueue.set([]);
    service.deadLetterSize.set(0);

    const result = await service.archiveTaskReplayIdentityConflict(item.action.id, item, {
      decision: 'keep-retry-candidate-preserve-action',
      retryCandidates: [candidate()],
      remoteEvidence,
    }, true);

    expect(result.status).toBe('archived');
    expect(service.deadLetterQueue()).toEqual([]);
    expect(await backup.restoreDeadLetters(ownerId)).toEqual([]);
    expect(await backup.restoreTaskReplayIdentityConflictArchives(ownerId)).toHaveLength(1);
  });

  it('resolves the exact source by identity even when it is not the first listed dead letter', async () => {
    const other = conflictItem([candidate()]);
    other.action.id = 'other-conflict';
    other.action.operationId = '00000000-0000-4000-8000-000000000899';
    const item = conflictItem([candidate()]);
    service.deadLetterQueue.set([other, item]);
    service.deadLetterSize.set(2);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerId}`, JSON.stringify([other, item]));
    await backup.backupDeadLetters([other, item], ownerId);

    const result = await service.archiveTaskReplayIdentityConflict(item.action.id, item, {
      decision: 'keep-retry-candidate-preserve-action',
      retryCandidates: [candidate()],
      remoteEvidence,
    }, true);

    expect(result.status).toBe('archived');
    expect(service.deadLetterQueue()).toEqual([other]);
    expect(await backup.restoreDeadLetters(ownerId)).toEqual([other]);
  });

  it('coalesces exact duplicate failed copies before archiving without inflating the remaining queue', async () => {
    const other = conflictItem([candidate()]);
    other.action.id = 'other-conflict';
    other.action.operationId = '00000000-0000-4000-8000-000000000899';
    const item = conflictItem([candidate()]);
    const raw = [item, structuredClone(item), structuredClone(item), other, structuredClone(other)];
    const idbOther = structuredClone(other);
    (idbOther.action.payload as TaskPayload).task.parkingMeta = undefined;
    service.deadLetterQueue.set(structuredClone(raw));
    service.deadLetterSize.set(raw.length);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerId}`, JSON.stringify(raw));
    await backup.backupDeadLetters([...raw, idbOther], ownerId);

    const result = await service.archiveTaskReplayIdentityConflict(item.action.id, item, {
      decision: 'keep-retry-candidate-preserve-action',
      retryCandidates: [candidate()],
      remoteEvidence,
    }, true);

    expect(result.status).toBe('archived');
    expect(service.deadLetterQueue()).toEqual([other]);
    expect(service.deadLetterSize()).toBe(1);
    expect(await backup.restoreDeadLetters(ownerId)).toEqual([other, idbOther]);
    expect(JSON.parse(localStorage.getItem(
      `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerId}`,
    )!)).toEqual([other]);
  });

  it('matches an IndexedDB undefined field with the JSON-omitted observed source during archive', async () => {
    const observed = conflictItem([candidate()]);
    const stored = structuredClone(observed);
    (stored.action.payload as TaskPayload).task.parkingMeta = undefined;
    service.deadLetterQueue.set([structuredClone(observed)]);
    service.deadLetterSize.set(1);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerId}`, JSON.stringify([observed]));
    await backup.backupDeadLetters([observed, stored], ownerId);

    const result = await service.archiveTaskReplayIdentityConflict(observed.action.id, observed, {
      decision: 'keep-retry-candidate-preserve-action',
      retryCandidates: [candidate()],
      remoteEvidence,
    }, true);

    expect(result.status).toBe('archived');
    expect(service.deadLetterQueue()).toEqual([]);
    expect(service.deadLetterSize()).toBe(0);
    expect(await backup.restoreDeadLetters(ownerId)).toEqual([]);
    expect(JSON.parse(localStorage.getItem(
      `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerId}`,
    )!)).toEqual([]);
  });

  it('rejects a distinct same-identity IndexedDB representation instead of coalescing it', async () => {
    const observed = conflictItem([candidate()]);
    const stored = structuredClone(observed);
    stored.reason = 'second failure evidence';
    service.deadLetterQueue.set([structuredClone(observed)]);
    service.deadLetterSize.set(1);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerId}`, JSON.stringify([observed]));
    await backup.backupDeadLetters([observed, stored], ownerId);

    const result = await service.archiveTaskReplayIdentityConflict(observed.action.id, observed, {
      decision: 'keep-retry-candidate-preserve-action',
      retryCandidates: [candidate()],
      remoteEvidence,
    }, true);

    expect(result).toMatchObject({ status: 'rejected', reason: 'identity-conflict' });
    expect(service.deadLetterQueue()).toEqual([observed]);
    expect(await backup.restoreDeadLetters(ownerId)).toEqual([observed, stored]);
  });
});
