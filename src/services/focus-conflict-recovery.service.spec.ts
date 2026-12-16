import { Injector, runInInjectionContext, signal } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FocusConsoleSyncService } from '../core-bridge';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { ClockSyncService } from './clock-sync.service';
import { FocusConflictRecoveryService } from './focus-conflict-recovery.service';
import { LoggerService } from './logger.service';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from './action-queue.types';
import { focusConflictItem, focusRemoteEvidence } from './queue-backup-focus-conflict-archive.spec-helpers';

describe('FocusConflictRecoveryService', () => {
  const owner = signal<string | null>('user-1');
  const deadLetters = signal<DeadLetterItem[]>([]);
  const pending = signal<QueuedAction[]>([]);
  const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const mockFocusSync = { readFocusSessionById: vi.fn() };
  const mockArchive = vi.fn();
  const mockRequestProcessing = vi.fn();
  const mockEnqueue = vi.fn();
  let authFence = 'authority-1';
  let service: FocusConflictRecoveryService;
  let item: DeadLetterItem;

  beforeEach(() => {
    owner.set('user-1');
    authFence = 'authority-1';
    item = focusConflictItem();
    deadLetters.set([item]);
    pending.set([]);
    mockFocusSync.readFocusSessionById.mockReset();
    mockArchive.mockReset();
    mockRequestProcessing.mockReset();
    mockEnqueue.mockReset();
    mockEnqueue.mockImplementation(async (_owner: string, params: {
      operationId?: string; payload: FocusSessionPayload;
    }) => {
      const action: QueuedAction = {
        ...params,
        id: 'action-focus-replacement',
        operationId: params.operationId ?? 'missing-operation',
        type: 'update',
        entityType: 'focus-session',
        entityId: item.action.entityId,
        timestamp: 1767225600000,
        localCommittedAt: 1767225600000,
        syncState: 'pending_sync',
        retryCount: 0,
        priority: 'critical',
      };
      pending.set([action]);
      return action.id;
    });
    const actionQueue = {
      deadLetterQueue: deadLetters,
      pendingActions: pending,
      enqueueDurablyForOwner: mockEnqueue,
      storage: {
        archiveRemoteFocusConflict: mockArchive,
        requestQueueProcessing: mockRequestProcessing,
        readDeadLetterForRecovery: async (itemId: string, observed?: DeadLetterItem) => {
          const match = deadLetters().find(candidate => candidate.action.id === itemId
            && (!observed || JSON.stringify(candidate) === JSON.stringify(observed)));
          return match ? { status: 'ready' as const, item: structuredClone(match) }
            : { status: 'source-missing' as const };
        },
        readPendingActionsForRecovery: async () => structuredClone(pending()),
      },
    };
    const auth = {
      currentUserId: () => owner(),
      captureAuthIdentityFence: () => authFence,
    };
    const injector = Injector.create({ providers: [
      FocusConflictRecoveryService,
      { provide: ActionQueueService, useValue: actionQueue },
      { provide: FocusConsoleSyncService, useValue: mockFocusSync },
      { provide: ClockSyncService, useValue: {
        getEstimatedServerTime: () => new Date('2026-01-01T00:00:04.000Z'),
      } },
      { provide: AuthService, useValue: auth },
      { provide: LoggerService, useValue: { category: vi.fn(() => mockLogger) } },
    ] });
    service = runInInjectionContext(injector, () => injector.get(FocusConflictRecoveryService));
  });

  it('archives the exact local operation and remote snapshot when the user keeps remote state', async () => {
    const remote = focusRemoteEvidence(item);
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    const archive = {
      archiveId: '00000000-0000-4000-8000-000000000301',
      decision: 'keep-remote-preserve-local',
      item,
      remoteEvidence: remote,
    };
    mockArchive.mockResolvedValue({ status: 'archived', archive, deadLetters: [] });

    const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'keep-remote');

    expect(result).toMatchObject({
      status: 'resolved',
      decision: 'keep-remote-preserve-local',
      archive: expect.objectContaining({ decision: 'keep-remote-preserve-local' }),
    });
    expect(mockFocusSync.readFocusSessionById).toHaveBeenCalledWith('user-1', item.action.entityId);
    expect(mockArchive).toHaveBeenCalledWith(
      item.action.id,
      expect.objectContaining({ record: remote.record, readAt: expect.any(String) }),
      { observed: item },
    );
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('creates one fresh local operation before archiving and processing when the user applies local state', async () => {
    const remote = focusRemoteEvidence(item);
    const originalPayload = structuredClone(item.action.payload as FocusSessionPayload);
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    let observedPendingAtArchive: QueuedAction[] = [];
    mockArchive.mockImplementation(async (_id, _evidence, options: {
      replacement: { operationId: string; payload: FocusSessionPayload };
    }) => {
      observedPendingAtArchive = pending();
      return {
        status: 'archived',
        archive: {
          archiveId: '00000000-0000-4000-8000-000000000302',
          decision: 'apply-local-as-new-operation',
          item: structuredClone(item),
          remoteEvidence: remote,
          replacement: options.replacement,
        },
        deadLetters: [],
      };
    });

    const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local');

    expect(result).toMatchObject({
      status: 'resolved',
      decision: 'apply-local-as-new-operation',
      replacement: {
        actionId: 'action-focus-replacement',
        operationId: expect.any(String),
      },
    });
    expect(mockEnqueue).toHaveBeenCalledOnce();
    const [, enqueueParams] = mockEnqueue.mock.calls[0] as [string, {
      operationId: string; payload: FocusSessionPayload;
    }];
    expect(enqueueParams.operationId).not.toBe(item.action.operationId);
    expect(enqueueParams.payload.record.updatedAt).toBe('2026-01-01T00:02:00.001Z');
    expect(enqueueParams.payload.record.snapshot.savedAt).toBe('2026-01-01T00:02:00.001Z');
    expect(enqueueParams.payload.record.endedAt).toBeNull();
    expect(enqueueParams.payload.record.snapshot.entries)
      .toEqual(originalPayload.record.snapshot.entries);
    expect(observedPendingAtArchive).toHaveLength(1);
    expect(observedPendingAtArchive[0].operationId).toBe(enqueueParams.operationId);
    expect(mockArchive).toHaveBeenCalledWith(
      item.action.id,
      expect.objectContaining({ record: remote.record }),
      expect.objectContaining({
        observed: item,
        replacement: expect.objectContaining({
          kind: 'apply-local-as-new-operation',
          operationId: enqueueParams.operationId,
          payload: enqueueParams.payload,
        }),
      }),
    );
    expect(mockRequestProcessing).toHaveBeenCalledWith('focus-conflict-local-recovery');
    expect((item.action.payload as FocusSessionPayload)).toEqual(originalPayload);
    expect(deadLetters()).toEqual([item]);
  });

  it('keeps the original failure when remote evidence cannot be read', async () => {
    mockFocusSync.readFocusSessionById.mockResolvedValue({
      ok: false,
      error: { code: 'SYNC_OFFLINE', message: 'offline' },
    });

    await expect(service.recoverRemoteFocusConflict(item.action.id, item, 'keep-remote'))
      .resolves.toEqual({ status: 'remote-unavailable' });
    expect(mockArchive).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(deadLetters()).toEqual([item]);
  });

  it('does not publish an archive or replacement after the owner changes during remote read', async () => {
    mockFocusSync.readFocusSessionById.mockImplementation(async () => {
      owner.set('user-2');
      authFence = 'authority-2';
      return { ok: true, value: focusRemoteEvidence(item).record };
    });

    await expect(service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local'))
      .resolves.toEqual({ status: 'owner-stale' });
    expect(mockArchive).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(deadLetters()).toEqual([item]);
  });

  it('refuses to merge a local recovery with another pending focus operation', async () => {
    pending.set([{
      id: 'other-action', operationId: '00000000-0000-4000-8000-000000000612',
      type: 'update', entityType: 'focus-session', entityId: item.action.entityId,
      payload: item.action.payload, timestamp: 1, retryCount: 0, syncState: 'pending_sync',
    } as QueuedAction]);

    await expect(service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local'))
      .resolves.toEqual({ status: 'pending-operation-exists' });
    expect(mockFocusSync.readFocusSessionById).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });
});
