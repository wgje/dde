import { describe, expect, it, vi } from 'vitest';
import type { DockSnapshot } from '../models/parking-dock';
import { AUTH_CONFIG } from '../config/auth.config';
import type { CloudSyncEngineCallbacks, DockCloudSyncService } from './dock-cloud-sync.service';

type EnqueueDurablyForOwnerMock = (...args: unknown[]) => unknown;

interface DockCloudSyncEnqueueSpecContext {
  getService: () => DockCloudSyncService;
  makeCallbacks: () => CloudSyncEngineCallbacks;
  makeSnapshot: (overrides?: Partial<DockSnapshot>) => DockSnapshot;
  mockActionQueue: {
    enqueueDurablyForOwner: EnqueueDurablyForOwnerMock;
  };
}

export function registerDockCloudSyncEnqueueSpecs(context: DockCloudSyncEnqueueSpecContext): void {
  describe('enqueueFocusSessionSync', () => {
    it('should enqueue a focus-session action', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const base = context.makeSnapshot();
      const revision = '2026-12-25T11:21:41.136409+00:00';
      const snapshot = {
        ...base,
        session: { ...base.session, focusSessionId: 'hydrated-session', focusSessionBaseUpdatedAt: revision },
      };
      await service.enqueueFocusSessionSync('user-1', snapshot);

      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          type: 'update',
          entityType: 'focus-session',
          payload: expect.objectContaining({
            sourceUserId: 'user-1',
            record: expect.objectContaining({
              userId: 'user-1', id: 'hydrated-session', baseUpdatedAt: revision, snapshot,
            }),
          }),
          priority: 'critical',
        }),
      );
    });

    it('相同快照仅在同一 owner 下去重，不应跨 owner 共享指纹', () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const snapshot = context.makeSnapshot();

      service.enqueueFocusSessionSync('user-1', snapshot);
      service.enqueueFocusSessionSync('user-1', snapshot);
      service.enqueueFocusSessionSync('user-2', snapshot);

      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenNthCalledWith(
        1,
        'user-1',
        expect.objectContaining({ entityType: 'focus-session' }),
      );
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenNthCalledWith(
        2,
        'user-2',
        expect.objectContaining({ entityType: 'focus-session' }),
      );
    });

    it('re-enqueues when a persisted focus snapshot field changes', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const snapshot = context.makeSnapshot();

      await service.enqueueFocusSessionSync('user-1', snapshot);
      await service.enqueueFocusSessionSync('user-1', {
        ...snapshot,
        muteWaitTone: !snapshot.muteWaitTone,
      });

      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });

    it('does not report success before a concurrent durable enqueue resolves', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const snapshot = context.makeSnapshot();
      let resolveDurable!: (value: string) => void;
      const durableCommit = new Promise<string>(resolve => {
        resolveDurable = resolve;
      });
      (context.mockActionQueue.enqueueDurablyForOwner as unknown as {
        mockReturnValueOnce: (value: Promise<string>) => unknown;
      }).mockReturnValueOnce(durableCommit);

      const first = service.enqueueFocusSessionSync('user-1', snapshot);
      const second = service.enqueueFocusSessionSync('user-1', snapshot);
      let secondSettled = false;
      void second.then(() => { secondSettled = true; });
      await Promise.resolve();

      expect(secondSettled).toBe(false);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);

      resolveDurable('durable-action-id');
      await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    });

    it('retains the operation identity and payload while retrying a failed based enqueue', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const base = context.makeSnapshot();
      const snapshot = { ...base, session: { ...base.session, focusSessionId: 'session-1', focusSessionBaseUpdatedAt: null } };
      const enqueue = vi.mocked(context.mockActionQueue.enqueueDurablyForOwner);
      (enqueue as unknown as { mockResolvedValueOnce: (value: string) => unknown }).mockResolvedValueOnce('');
      await expect(service.enqueueFocusSessionSync('user-1', snapshot)).resolves.toBe(false);
      await expect(service.enqueueFocusSessionSync('user-1', snapshot)).resolves.toBe(true);

      const calls = (enqueue as unknown as { mock: { calls: unknown[][] } }).mock.calls;
      expect(calls[0][1]).toMatchObject({ operationId: expect.any(String) });
      expect(calls[1][1]).toEqual(calls[0][1]);
    });

    it('refuses to attach a terminal journal to a different in-flight operation', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      let resolveWrite!: (value: string) => void;
      const write = new Promise<string>(resolve => { resolveWrite = resolve; });
      vi.mocked(context.mockActionQueue.enqueueDurablyForOwner).mockReturnValueOnce(write);
      const base = context.makeSnapshot();
      const endedAt = Date.now();
      const snapshot = {
        ...base,
        focusMode: false,
        session: {
          ...base.session,
          focusSessionId: 'session-identity-mismatch',
          focusSessionStartedAt: endedAt - 60_000,
          focusSessionEndedAt: endedAt,
          focusSessionBaseUpdatedAt: null,
        },
      };
      const first = service.enqueueFocusSessionSync('user-1', snapshot);
      await vi.waitFor(() => expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1));
      const journal = {
        ownerUserId: 'user-1',
        sessionId: 'session-identity-mismatch',
        operationId: crypto.randomUUID(),
        record: {
          id: 'session-identity-mismatch',
          userId: 'user-1',
          startedAt: new Date(endedAt - 60_000).toISOString(),
          endedAt: new Date(endedAt).toISOString(),
          snapshot,
          updatedAt: snapshot.savedAt,
          baseUpdatedAt: null,
        },
      };

      await expect(service.enqueuePersistedFocusClose('user-1', snapshot, journal)).resolves.toBe(false);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);

      resolveWrite('durable-first-operation');
      await expect(first).resolves.toBe(true);
    });

    it('durable 入队失败后应允许相同 focus 快照再次入队', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const snapshot = context.makeSnapshot();

      (context.mockActionQueue.enqueueDurablyForOwner as unknown as {
        mockResolvedValueOnce: (value: string) => unknown;
      }).mockResolvedValueOnce('');
      await expect(service.enqueueFocusSessionSync('user-1', snapshot)).resolves.toBe(false);
      await service.enqueueFocusSessionSync('user-1', snapshot);

      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });
  });

  describe('focus snapshot durable deduplication', () => {
    const changes: Array<[string, (snapshot: DockSnapshot) => void]> = [
      ['entry detail', snapshot => { snapshot.entries[0].detail = 'Changed detail'; }],
      ['entry title', snapshot => { snapshot.entries[0].title = 'Changed title'; }],
      ['entry load', snapshot => { snapshot.entries[0].load = 'high'; }],
      ['entry expected minutes', snapshot => { snapshot.entries[0].expectedMinutes = 35; }],
      ['entry wait minutes', snapshot => { snapshot.entries[0].waitMinutes = 10; }],
      ['entry wait start', snapshot => { snapshot.entries[0].waitStartedAt = '2026-11-28T04:05:00.000Z'; }],
      ['focus scrim', snapshot => { snapshot.session.focusScrimOn = true; }],
      ['focus blur', snapshot => { snapshot.session.focusBlurOn = true; }],
      ['mute tone', snapshot => { snapshot.muteWaitTone = true; }],
      ['dock expanded', snapshot => { snapshot.isDockExpanded = true; }],
      ['pending decision', snapshot => { snapshot.pendingDecision = {
        rootTaskId: 'task-1', rootRemainingMinutes: 15, candidateGroups: [],
        reason: 'waiting', createdAt: '2026-11-28T04:00:00.000Z',
      }; }],
      ['suspended chain', snapshot => { snapshot.suspendChainRootTaskId = 'task-1'; }],
      ['recommendation lock', snapshot => { snapshot.suspendRecommendationLocked = true; }],
      ['daily reset', snapshot => { snapshot.dailyResetDate = '2026-11-29'; }],
      ['daily slot count', snapshot => { snapshot.dailySlots[0].todayCompletedCount = 2; }],
      ['focus overlay', snapshot => { snapshot.focusSessionState!.isFocusOverlayOn = true; }],
      ['high load counter', snapshot => { snapshot.focusSessionState!.highLoadCounter.count = 2; }],
      ['high load window', snapshot => { snapshot.focusSessionState!.highLoadCounter.windowStartAt = 1795838400001; }],
      ['burnout time', snapshot => { snapshot.focusSessionState!.burnoutTriggeredAt = 1795838400000; }],
      ['session started time', snapshot => { snapshot.focusSessionState!.sessionStartedAt += 1; }],
    ];

    function makeDetailedSnapshot(): DockSnapshot {
      return context.makeSnapshot({
        entries: [{
          taskId: 'task-1', title: 'Task', sourceProjectId: 'project-1', status: 'pending_start',
          load: 'low', expectedMinutes: 20, waitMinutes: 5, waitStartedAt: null,
          lane: 'combo-select', zoneSource: 'auto', isMain: false, dockedOrder: 1,
          detail: 'Detail', sourceKind: 'project-task', systemSelected: false, recommendedScore: null,
        }],
        dailySlots: [{
          id: 'routine-1', title: 'Routine', maxDailyCount: 3, todayCompletedCount: 1,
          isEnabled: true, createdAt: '2026-11-28T04:00:00.000Z',
        }],
        focusSessionState: {
          schemaVersion: 2, sessionId: 'session-1', sessionStartedAt: 1795838400000,
          isActive: false, isFocusOverlayOn: false, commandCenterOrderIds: [],
          commandCenterTasks: [], comboSelectTasks: [], backupTasks: [],
          hasFirstBatchSelected: false, routineSlotsShownToday: [],
          highLoadCounter: { count: 0, windowStartAt: 1795838400000 }, burnoutTriggeredAt: null,
        },
      });
    }

    function deferredActionId() {
      let resolve!: (value: string) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }

    it.each(changes)('should persist changes to %s', async (_name, change) => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const original = makeDetailedSnapshot();
      await expect(service.enqueueFocusSessionSync('user-1', original)).resolves.toBe(true);
      const changed = structuredClone(original);
      change(changed);
      await expect(service.enqueueFocusSessionSync('user-1', changed)).resolves.toBe(true);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenLastCalledWith(
        'user-1', expect.objectContaining({ payload: expect.objectContaining({
          record: expect.objectContaining({ snapshot: changed }),
        }) }),
      );
    });

    it('deduplicates a savedAt-only change after confirmed durability', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const original = makeDetailedSnapshot();
      await service.enqueueFocusSessionSync('user-1', original);
      await service.enqueueFocusSessionSync('user-1', { ...original, savedAt: '2026-11-28T05:00:00.000Z' });
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it('deduplicates equivalent objects despite key insertion order', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const original = makeDetailedSnapshot();
      await service.enqueueFocusSessionSync('user-1', original);
      const reordered = {
        ...original,
        session: Object.fromEntries(Object.entries(original.session).reverse()) as DockSnapshot['session'],
      };
      await service.enqueueFocusSessionSync('user-1', reordered);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it.each(['empty action id', 'rejected storage write'])('shares the pending durability result for %s', async mode => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const write = deferredActionId();
      vi.mocked(context.mockActionQueue.enqueueDurablyForOwner).mockReturnValueOnce(write.promise);
      const snapshot = makeDetailedSnapshot();
      const first = service.enqueueFocusSessionSync('user-1', snapshot);
      const second = service.enqueueFocusSessionSync('user-1', snapshot);
      const secondResolved = vi.fn();
      void second.then(secondResolved);
      await Promise.resolve();
      expect(secondResolved).not.toHaveBeenCalled();
      expect(second).toBe(first);
      if (mode === 'empty action id') write.resolve('');
      else write.reject(new Error('storage unavailable'));
      await expect(first).resolves.toBe(false);
      await expect(second).resolves.toBe(false);
      await expect(service.enqueueFocusSessionSync('user-1', snapshot)).resolves.toBe(true);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });

    it('does not replace the latest committed fingerprint when an older write finishes later', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const olderWrite = deferredActionId();
      const newerWrite = deferredActionId();
      vi.mocked(context.mockActionQueue.enqueueDurablyForOwner)
        .mockReturnValueOnce(olderWrite.promise).mockReturnValueOnce(newerWrite.promise);
      const original = makeDetailedSnapshot();
      const newer = { ...original, focusMode: true };
      const olderResult = service.enqueueFocusSessionSync('user-1', original);
      const newerResult = service.enqueueFocusSessionSync('user-1', newer);
      newerWrite.resolve('newer-action');
      await expect(newerResult).resolves.toBe(true);
      olderWrite.resolve('older-action');
      await expect(olderResult).resolves.toBe(true);
      await expect(service.enqueueFocusSessionSync('user-1', newer)).resolves.toBe(true);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });

    it('enqueues a reversion after a different snapshot even while the original is pending', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const originalWrite = deferredActionId();
      vi.mocked(context.mockActionQueue.enqueueDurablyForOwner).mockReturnValueOnce(originalWrite.promise);
      const original = makeDetailedSnapshot();
      const first = service.enqueueFocusSessionSync('user-1', original);
      const changed = service.enqueueFocusSessionSync('user-1', { ...original, focusMode: true });
      const reverted = service.enqueueFocusSessionSync('user-1', original);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(3);
      expect(reverted).not.toBe(first);
      originalWrite.resolve('original-action');
      await expect(Promise.all([first, changed, reverted])).resolves.toEqual([true, true, true]);
    });

    it('allows retry when a later request fails before an older request succeeds', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const olderWrite = deferredActionId();
      const newerWrite = deferredActionId();
      vi.mocked(context.mockActionQueue.enqueueDurablyForOwner)
        .mockReturnValueOnce(olderWrite.promise).mockReturnValueOnce(newerWrite.promise);
      const original = makeDetailedSnapshot();
      const older = service.enqueueFocusSessionSync('user-1', original);
      const newer = service.enqueueFocusSessionSync('user-1', { ...original, focusMode: true });
      newerWrite.resolve('');
      await expect(newer).resolves.toBe(false);
      olderWrite.resolve('older-action');
      await expect(older).resolves.toBe(true);
      await expect(service.enqueueFocusSessionSync('user-1', original)).resolves.toBe(true);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(3);
    });

    it('does not rearm enqueue state after destruction while a durable write finishes', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const write = deferredActionId();
      vi.mocked(context.mockActionQueue.enqueueDurablyForOwner).mockReturnValueOnce(write.promise);
      const snapshot = makeDetailedSnapshot();
      const pending = service.enqueueFocusSessionSync('user-1', snapshot);
      service.ngOnDestroy();
      write.resolve('durable-action');
      await expect(pending).resolves.toBe(true);
      await expect(service.enqueueFocusSessionSync('user-1', snapshot)).resolves.toBe(false);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it('keeps pending writes separate for different owners', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const ownerOneWrite = deferredActionId();
      vi.mocked(context.mockActionQueue.enqueueDurablyForOwner).mockReturnValueOnce(ownerOneWrite.promise);
      const snapshot = makeDetailedSnapshot();
      const ownerOne = service.enqueueFocusSessionSync('user-1', snapshot);
      const ownerTwo = service.enqueueFocusSessionSync('user-2', snapshot);
      await expect(ownerTwo).resolves.toBe(true);
      ownerOneWrite.resolve('');
      await expect(ownerOne).resolves.toBe(false);
      await expect(service.enqueueFocusSessionSync('user-2', snapshot)).resolves.toBe(true);
      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });
  });

  describe('enqueueRoutineTaskSync', () => {
    it('should skip routine-task enqueue for local-user', () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const routineTask = {
        routineId: 'r-local',
        title: 'Local only',
        triggerCondition: 'any-blank-period' as const,
        maxTimesPerDay: 1,
        isEnabled: true,
      };

      service.enqueueRoutineTaskSync(AUTH_CONFIG.LOCAL_MODE_USER_ID, routineTask);

      expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    });

    it('should enqueue a routine-task action', () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const routineTask = {
        routineId: 'r-1',
        title: 'Stretch',
        triggerCondition: 'any-blank-period' as const,
        maxTimesPerDay: 3,
        isEnabled: true,
      };
      service.enqueueRoutineTaskSync('user-1', routineTask);

      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          type: 'update',
          entityType: 'routine-task',
          entityId: 'r-1',
          payload: expect.objectContaining({
            userId: 'user-1',
            sourceUserId: 'user-1',
          }),
          priority: 'normal',
        }),
      );
    });
  });

  describe('enqueueRoutineCompletionSync', () => {
    it('should skip routine-completion enqueue for local-user', () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const completion = {
        completionId: 'c-local',
        userId: AUTH_CONFIG.LOCAL_MODE_USER_ID,
        routineId: 'r-1',
        dateKey: '2025-01-01',
      };

      service.enqueueRoutineCompletionSync(completion);

      expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    });

    it('should enqueue a routine-completion action', () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      const completion = {
        completionId: 'c-1',
        userId: 'user-1',
        routineId: 'r-1',
        dateKey: '2025-01-01',
      };
      service.enqueueRoutineCompletionSync(completion);

      expect(context.mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          type: 'create',
          entityType: 'routine-completion',
          entityId: 'c-1',
          payload: expect.objectContaining({
            completion: expect.objectContaining({ userId: 'user-1' }),
            sourceUserId: 'user-1',
          }),
          priority: 'normal',
        }),
      );
    });
  });

  describe('error paths', () => {
    it('should not throw when cancelTimers is called before any push/pull', () => {
      expect(() => context.getService().cancelTimers()).not.toThrow();
    });

    it('should not throw when scheduleCloudPush receives null snapshot', () => {
      expect(() => context.getService().scheduleCloudPush('user-1', null)).not.toThrow();
    });
  });
}
