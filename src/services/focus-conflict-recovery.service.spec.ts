import { Injector, runInInjectionContext, signal } from '@angular/core';
import { DockCloudSyncService } from './dock-cloud-sync.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FocusConsoleSyncService } from '../core-bridge';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { ClockSyncService } from './clock-sync.service';
import { FocusConflictRecoveryService } from './focus-conflict-recovery.service';
import { LoggerService } from './logger.service';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from './action-queue.types';
import { focusConflictItem, focusRemoteEvidence } from './queue-backup-focus-conflict-archive.spec-helpers';
import { payloadBoundFocusConflictReplacementOperationId } from './focus-conflict-archive.helpers';
import { normalizeDockSnapshotEntry } from './dock-snapshot-entry-normalization.helpers';
import { buildFocusReplayIdentityConflictErrorMessage, createFocusReplayIdentityConflictEvidence } from './focus-replay-identity-conflict.helpers';

describe('FocusConflictRecoveryService', () => {
  const owner = signal<string | null>('user-1');
  const deadLetters = signal<DeadLetterItem[]>([]);
  const pending = signal<QueuedAction[]>([]);
  const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const mockFocusSync = { readFocusSessionById: vi.fn() };
  const mockArchive = vi.fn();
  const reconcileKeptRemoteFocus = vi.fn();
  const mockRequestProcessing = vi.fn();
  const mockEnqueue = vi.fn();
  const mockMoveToDeadLetterDurably = vi.fn();
  let recoveryEvents: string[] = [];
  let recoveryBarrierActive = false;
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
    reconcileKeptRemoteFocus.mockReset();
    recoveryEvents = [];
    recoveryBarrierActive = false;
    mockRequestProcessing.mockReset();
    mockRequestProcessing.mockImplementation(() => { recoveryEvents.push('processing-requested'); });
    mockMoveToDeadLetterDurably.mockReset();
    mockMoveToDeadLetterDurably.mockImplementation(async (action: QueuedAction, reason: string) => {
      const moved: DeadLetterItem = {
        action: { ...structuredClone(action), syncState: 'dead_letter' },
        failedAt: '2026-01-01T00:01:01.000Z',
        reason,
      };
      deadLetters.update(items => [...items, moved]);
      pending.update(items => items.filter(candidate => candidate.id !== action.id));
      return 'dead-letter';
    });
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
      moveToDeadLetterDurably: mockMoveToDeadLetterDurably,
      runWithRecoveryWriterLease: async <T>(_owner: string, operation: (scope: { isCurrent(): boolean }) => Promise<T>) => {
        const fence = authFence;
        const value = await operation({ isCurrent: () => _owner === owner() && authFence === fence });
        return { status: 'completed' as const, value };
      },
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
        beginRecoveryProcessingBarrier: (barrierOwner: string) => {
          if (barrierOwner !== owner()) return null;
          let released = false;
          recoveryBarrierActive = true;
          recoveryEvents.push('barrier-acquired');
          return () => {
            if (released) return;
            released = true;
            recoveryBarrierActive = false;
            recoveryEvents.push('barrier-released');
          };
        },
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
      { provide: DockCloudSyncService, useValue: { reconcileKeptRemoteFocus } },
      { provide: ClockSyncService, useValue: {
        getEstimatedServerTime: () => new Date('2026-01-01T00:00:04.000Z'),
      } },
      { provide: AuthService, useValue: auth },
      { provide: LoggerService, useValue: { category: vi.fn(() => mockLogger) } },
    ] });
    service = runInInjectionContext(injector, () => injector.get(FocusConflictRecoveryService));
  });

  function setIdentityConflict(overrides: Record<string, unknown> = {}) {
    const evidence = createFocusReplayIdentityConflictEvidence({
      operationId: item.action.operationId, entityId: item.action.entityId,
      rpcStatus: 'unauthorized', rpcReason: 'operation_id_payload_mismatch',
      payloadDigest: 'a'.repeat(64), existingPayloadDigest: 'b'.repeat(64),
    });
    item.reason = buildFocusReplayIdentityConflictErrorMessage({ ...evidence, ...overrides });
    item.action.lastError = item.reason;
    deadLetters.set([item]);
  }

  it('recovers a typed identity conflict only through a fresh explicit operation', async () => {
    setIdentityConflict();
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: focusRemoteEvidence(item).record });
    mockArchive.mockResolvedValue({ status: 'archived', archive: { item }, deadLetters: [] });
    expect(await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local')).toMatchObject({ status: 'resolved' });
    expect(pending()[0].operationId).not.toBe(item.action.operationId);
    expect(pending()[0].payload).not.toEqual(item.action.payload);
    expect(mockArchive.mock.calls[0][2].observed).toEqual(item);
  });

  it.each([
    { operationId: 'other-operation' }, { entityId: 'other-entity' },
    { rpcStatus: 'applied' }, { existingPayloadDigest: 'a'.repeat(64) },
    { payloadDigest: 'malformed' }, { serverOperationId: 'other-operation' },
  ])('retains unbound identity evidence without enqueue or archive: %j', async override => {
    setIdentityConflict(override);
    expect(await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local')).toEqual({ status: 'invalid-evidence' });
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockArchive).not.toHaveBeenCalled();
    expect(deadLetters()).toEqual([item]);
  });

  it.each(['cloud-clock', 'cloud-content', 'local-content', 'changed-login'] as const)(
    'never commits against a version other than the one inspected (%s)', async scenario => {
      const remote = focusRemoteEvidence(item).record;
      mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote });
      const inspection = await service.inspectRemoteFocusConflict(item);
      expect(inspection.status).toBe('ready');
      if (inspection.status !== 'ready') throw new Error('expected comparison');
      expect(mockArchive).not.toHaveBeenCalled();
      expect(mockEnqueue).not.toHaveBeenCalled();
      if (scenario === 'cloud-clock') remote.updatedAt = '2026-01-01T00:02:00.000001Z';
      if (scenario === 'cloud-content') remote.snapshot.muteWaitTone = !remote.snapshot.muteWaitTone;
      if (scenario === 'local-content') (item.action.payload as FocusSessionPayload).record.snapshot.muteWaitTone = true;
      if (scenario === 'changed-login') authFence = 'authority-2';
      const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local', inspection);
      expect(result.status).toBe(scenario === 'changed-login' ? 'owner-stale' : 'comparison-stale');
      expect(mockArchive).not.toHaveBeenCalled();
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockRequestProcessing).not.toHaveBeenCalled();
      expect(deadLetters()).toEqual([item]);
    },
  );

  it('allows a decision only after matching both inspected records and re-reading the selected session', async () => {
    const remote = focusRemoteEvidence(item);
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    const inspection = await service.inspectRemoteFocusConflict(item);
    if (inspection.status !== 'ready') throw new Error('expected comparison');
    mockArchive.mockResolvedValue({ status: 'archived', archive: {
      ownerUserId: owner(), item, decision: 'keep-remote-preserve-local', remoteEvidence: remote,
    }, deadLetters: [] });
    const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'keep-remote', inspection);
    expect(result).toMatchObject({ status: 'resolved', projection: 'remote-deferred' });
    expect(mockFocusSync.readFocusSessionById).toHaveBeenCalledTimes(2);
    expect(mockArchive).toHaveBeenCalledOnce();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('accepts a retained conflict when only the server revision advanced without a stored base', async () => {
    const remote = focusRemoteEvidence(item).record;
    remote.updatedAt = '2026-01-01T00:00:03.000001Z';
    remote.snapshot.savedAt = '2026-01-01T00:00:02.999Z';
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote });

    await expect(service.inspectRemoteFocusConflict(item)).resolves.toMatchObject({ status: 'ready' });
  });

  it('rejects an older remote snapshot when the server revision did not advance', async () => {
    const remote = focusRemoteEvidence(item).record;
    remote.updatedAt = '2026-01-01T00:00:03.000Z';
    remote.snapshot.savedAt = '2026-01-01T00:00:02.999Z';
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote });

    await expect(service.inspectRemoteFocusConflict(item)).resolves.toEqual({ status: 'invalid-evidence' });
    await expect(service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local'))
      .resolves.toEqual({ status: 'invalid-evidence' });
  });

  it.each(['account', 'session'])('refuses a foreign remote %s before constructing a replacement', async field => {
    const remote = focusRemoteEvidence(item).record;
    if (field === 'account') remote.userId = 'another-owner';
    else remote.snapshot.session.focusSessionId = 'unrelated-session';
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote });
    expect((await service.inspectRemoteFocusConflict(item)).status).toBe('invalid-evidence');
    expect((await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local')).status).toBe('invalid-evidence');
    expect(mockArchive).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('archives the exact local operation and remote snapshot when the user keeps remote state', async () => {
    const remote = focusRemoteEvidence(item);
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    const archive = {
      archiveId: '00000000-0000-4000-8000-000000000301',
      ownerUserId: owner(),
      decision: 'keep-remote-preserve-local',
      item,
      remoteEvidence: remote,
    };
    mockArchive.mockResolvedValue({ status: 'archived', archive, deadLetters: [] });

    reconcileKeptRemoteFocus.mockResolvedValueOnce('remote-applied');
    const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'keep-remote');
    expect(reconcileKeptRemoteFocus).toHaveBeenCalledExactlyOnceWith(
      owner(), item.action.entityId, item.action.operationId, expect.any(Function),
    );

    expect(result).toMatchObject({
      status: 'resolved',
      decision: 'keep-remote-preserve-local',
      projection: 'remote-applied',
      archive: expect.objectContaining({ decision: 'keep-remote-preserve-local' }),
    });
    expect(mockFocusSync.readFocusSessionById).toHaveBeenCalledWith('user-1', item.action.entityId);
    expect(mockArchive).toHaveBeenCalledWith(
      item.action.id,
      expect.objectContaining({ record: remote.record, readAt: expect.any(String) }),
      expect.objectContaining({ observed: item, isCurrent: expect.any(Function) }),
    );
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it.each(['deferred', 'exception', 'switched'])('separates archive commit from live application (%s)', async scenario => {
    const remote = focusRemoteEvidence(item);
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    mockArchive.mockResolvedValue({ status: 'archived', archive: {
      ownerUserId: owner(), decision: 'keep-remote-preserve-local', item, remoteEvidence: remote,
    }, deadLetters: [] });
    reconcileKeptRemoteFocus.mockImplementationOnce(async (_owner, _session, _operation, isCurrent) => {
      if (scenario === 'exception') throw new Error('read unavailable');
      if (scenario === 'switched') authFence = 'authority-2';
      expect(isCurrent()).toBe(scenario !== 'switched');
      return 'remote-deferred';
    });
    const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'keep-remote');
    expect(result).toMatchObject(scenario === 'switched' ? { status: 'owner-stale' }
      : { status: 'resolved', projection: 'remote-deferred' });
    expect(mockArchive).toHaveBeenCalledTimes(1);
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockRequestProcessing).not.toHaveBeenCalled();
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
      projection: 'local-queued',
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

  it('holds the ActionQueue processing barrier and defers enqueue processing until the archive seals', async () => {
    const remote = focusRemoteEvidence(item);
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    mockEnqueue.mockImplementation(async (_owner: string, params: {
      operationId?: string; payload: FocusSessionPayload;
    }, options?: { deferProcessing?: boolean }) => {
      recoveryEvents.push('enqueue-called');
      const action: QueuedAction = {
        ...params,
        id: 'action-focus-race-safe',
        operationId: params.operationId ?? 'missing-operation',
        type: 'update', entityType: 'focus-session', entityId: item.action.entityId,
        timestamp: 1767225600000, localCommittedAt: 1767225600000,
        syncState: 'pending_sync', retryCount: 0, priority: 'critical',
      };
      pending.set([action]);
      if (!options?.deferProcessing && !recoveryBarrierActive) {
        // Reproduces the production worker race: enqueue auto-scheduling consumes
        // the new action before the caller can read it back and archive the source.
        pending.set([]);
        recoveryEvents.push('worker-consumed-before-readback');
      }
      return action.id;
    });
    mockArchive.mockImplementation(async () => {
      recoveryEvents.push('archive-committed');
      return {
        status: 'archived',
        archive: {
          archiveId: '00000000-0000-4000-8000-000000000303',
          decision: 'apply-local-as-new-operation', item: structuredClone(item), remoteEvidence: remote,
        },
        deadLetters: [],
      };
    });

    const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local');

    expect(result).toMatchObject({ status: 'resolved', decision: 'apply-local-as-new-operation' });
    expect(mockEnqueue).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ entityType: 'focus-session', operationId: expect.any(String) }),
      { deferProcessing: true },
    );
    expect(recoveryEvents).toEqual([
      'barrier-acquired',
      'enqueue-called',
      'archive-committed',
      'barrier-released',
      'processing-requested',
    ]);
  });

  it('normalizes optional undefined source and replacement fields before binding and enqueueing a new operation', async () => {
    const payload = item.action.payload as FocusSessionPayload;
    const firstEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-1', title: 'First' }, muteWaitTone: false });
    const secondEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-2', title: 'Second' }, muteWaitTone: false });
    if (!firstEntry || !secondEntry) throw new Error('expected test dock entries');
    payload.record.snapshot.entries = [firstEntry, secondEntry];
    const entries = payload.record.snapshot.entries as unknown as Array<Record<string, unknown>>;
    entries[0]!.manualOrder = undefined;
    entries[0]!.inlineArchiveStatus = undefined;
    entries[1]!.manualOrder = undefined;
    (item.action as QueuedAction & { retryQueueSupersessions?: unknown }).retryQueueSupersessions = undefined;
    deadLetters.set([item]);
    const remote = focusRemoteEvidence(item);
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    mockArchive.mockResolvedValue({
      status: 'archived',
      archive: { archiveId: '00000000-0000-4000-8000-000000000306',
        decision: 'apply-local-as-new-operation', item: structuredClone(item), remoteEvidence: remote },
      deadLetters: [],
    });

    const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local');

    expect(result).toMatchObject({ status: 'resolved', decision: 'apply-local-as-new-operation' });
    const [, params] = mockEnqueue.mock.calls[0] as [string, {
      operationId: string; payload: FocusSessionPayload;
    }];
    const persistedPayload = params.payload as unknown as {
      retryQueueSupersessions?: unknown;
      record: { snapshot: { entries: Array<Record<string, unknown>> } };
    };
    expect(Object.hasOwn(persistedPayload, 'retryQueueSupersessions')).toBe(false);
    expect(Object.hasOwn(persistedPayload.record.snapshot.entries[0]!, 'manualOrder')).toBe(false);
    expect(Object.hasOwn(persistedPayload.record.snapshot.entries[0]!, 'inlineArchiveStatus')).toBe(false);
    expect(Object.hasOwn(persistedPayload.record.snapshot.entries[1]!, 'manualOrder')).toBe(false);
    const persistedSource = JSON.parse(JSON.stringify(item)) as DeadLetterItem;
    expect(params.operationId).toBe(
      payloadBoundFocusConflictReplacementOperationId(persistedSource, params.payload),
    );
    expect(Object.hasOwn(entries[0]!, 'manualOrder')).toBe(true);
    expect(Object.hasOwn(entries[0]!, 'inlineArchiveStatus')).toBe(true);
    expect(Object.hasOwn(entries[1]!, 'manualOrder')).toBe(true);
    expect(Object.hasOwn(item.action as object, 'retryQueueSupersessions')).toBe(true);
  });

  it('preserves a representation-drifted legacy pending attempt before creating the normalized replacement', async () => {
    const payload = item.action.payload as FocusSessionPayload;
    const firstEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-1', title: 'First' }, muteWaitTone: false });
    const secondEntry = normalizeDockSnapshotEntry({ raw: { taskId: 'task-2', title: 'Second' }, muteWaitTone: false });
    if (!firstEntry || !secondEntry) throw new Error('expected test dock entries');
    payload.record.snapshot.entries = [firstEntry, secondEntry];
    const entries = payload.record.snapshot.entries as unknown as Array<Record<string, unknown>>;
    entries[0]!.manualOrder = undefined;
    entries[0]!.inlineArchiveStatus = undefined;
    entries[1]!.manualOrder = undefined;
    const remote = focusRemoteEvidence(item);
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    const rawReplacement = structuredClone(payload);
    rawReplacement.record.updatedAt = '2026-01-01T00:01:00.000Z';
    rawReplacement.record.snapshot.savedAt = rawReplacement.record.updatedAt;
    rawReplacement.record.endedAt = null;
    const historicalOperationId = payloadBoundFocusConflictReplacementOperationId(item, rawReplacement);
    const persistedReplacement = JSON.parse(JSON.stringify(rawReplacement)) as FocusSessionPayload;
    pending.set([{
      id: crypto.randomUUID(), operationId: historicalOperationId,
      type: 'update', entityType: 'focus-session', entityId: item.action.entityId,
      payload: persistedReplacement, timestamp: 1767225600000, localCommittedAt: 1767225600000,
      syncState: 'pending_sync', retryCount: 0, priority: 'critical',
    }]);
    mockMoveToDeadLetterDurably.mockImplementation(async (action: QueuedAction, reason: string) => {
      const moved: DeadLetterItem = {
        action: { ...structuredClone(action), payload: structuredClone(rawReplacement), syncState: 'dead_letter' },
        failedAt: '2026-01-01T00:01:01.000Z',
        reason,
      };
      deadLetters.update(items => [...items, moved]);
      pending.update(items => items.filter(candidate => candidate.id !== action.id));
      return 'dead-letter';
    });
    mockArchive.mockResolvedValue({
      status: 'archived',
      archive: { archiveId: '00000000-0000-4000-8000-000000000307',
        decision: 'apply-local-as-new-operation', item: structuredClone(item), remoteEvidence: remote },
      deadLetters: [],
    });

    const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local');

    expect(result).toMatchObject({ status: 'resolved', decision: 'apply-local-as-new-operation' });
    expect(mockMoveToDeadLetterDurably).toHaveBeenCalledOnce();
    if (result.status !== 'resolved') throw new Error('recovery did not resolve');
    expect(result.supersededAttempts).toHaveLength(1);
    expect(result.supersededAttempts?.[0]?.action.payload).toEqual(rawReplacement);
    expect(mockEnqueue).toHaveBeenCalledOnce();
    const [, params] = mockEnqueue.mock.calls[0] as [string, { payload: FocusSessionPayload }];
    const nextEntries = params.payload.record.snapshot.entries as unknown as Array<Record<string, unknown>>;
    expect(Object.hasOwn(nextEntries[0]!, 'manualOrder')).toBe(false);
    expect(Object.hasOwn(nextEntries[0]!, 'inlineArchiveStatus')).toBe(false);
    expect(Object.hasOwn(nextEntries[1]!, 'manualOrder')).toBe(false);
  });

  it('bars processing while resuming the exact payload-bound replacement', async () => {
    const remote = focusRemoteEvidence(item);
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    const originalPayload = item.action.payload as FocusSessionPayload;
    const record = structuredClone(originalPayload.record);
    record.updatedAt = '2026-01-01T00:02:00.001Z';
    record.snapshot.savedAt = record.updatedAt;
    record.endedAt = null;
    const payload = { ...structuredClone(originalPayload), record };
    const operationId = payloadBoundFocusConflictReplacementOperationId(item, payload);
    pending.set([{
      id: 'action-focus-pending', operationId,
      type: 'update', entityType: 'focus-session', entityId: item.action.entityId,
      payload,
      timestamp: 1767225600000, localCommittedAt: 1767225600000,
      syncState: 'pending_sync', retryCount: 0,
    } as QueuedAction]);
    mockArchive.mockImplementation(async () => {
      recoveryEvents.push('archive-committed');
      return {
        status: 'archived',
        archive: { archiveId: '00000000-0000-4000-8000-000000000305',
          decision: 'apply-local-as-new-operation', item: structuredClone(item), remoteEvidence: remote },
        deadLetters: [],
      };
    });

    const result = await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local');

    expect(result).toMatchObject({
      status: 'resolved', replacement: { actionId: 'action-focus-pending', operationId },
    });
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(recoveryEvents).toEqual([
      'barrier-acquired', 'archive-committed', 'barrier-released', 'processing-requested',
    ]);
  });

  it('raises both LWW timestamps strictly above a microsecond-precision remote baseline', async () => {
    const remote = focusRemoteEvidence(item);
    remote.record.updatedAt = '2026-01-01T00:02:00.123456+00:00';
    remote.record.snapshot.savedAt = '2026-01-01T00:02:00.123456+00:00';
    mockFocusSync.readFocusSessionById.mockResolvedValue({ ok: true, value: remote.record });
    mockArchive.mockResolvedValue({
      status: 'archived',
      archive: { archiveId: '00000000-0000-4000-8000-000000000304', decision: 'apply-local-as-new-operation' },
      deadLetters: [],
    });

    await service.recoverRemoteFocusConflict(item.action.id, item, 'apply-local');

    const [, params] = mockEnqueue.mock.calls[0] as [string, { payload: FocusSessionPayload }];
    const nextUpdatedAt = Date.parse(params.payload.record.updatedAt);
    const nextSavedAt = Date.parse(params.payload.record.snapshot.savedAt);
    const remoteBaseline = Math.max(
      Date.parse(remote.record.updatedAt), Date.parse(remote.record.snapshot.savedAt),
    );
    expect(params.payload.record.baseUpdatedAt).toBe('2026-01-01T00:02:00.123456+00:00');
    expect(nextUpdatedAt).toBeGreaterThan(remoteBaseline);
    expect(nextSavedAt).toBe(nextUpdatedAt);
    expect(params.payload.record.updatedAt).not.toBe((item.action.payload as FocusSessionPayload).record.updatedAt);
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
