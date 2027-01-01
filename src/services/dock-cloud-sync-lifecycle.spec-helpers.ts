import { describe, expect, it, vi } from 'vitest';
import type { DockSnapshot, FocusTaskSlot } from '../models/parking-dock';
import type { CloudSyncEngineCallbacks, DockCloudSyncService } from './dock-cloud-sync.service';
import { PARKING_CONFIG } from '../config/parking.config';
import type { QueuedAction } from './action-queue.types';
import type { QueueBackupReloadWitnessRead } from './queue-backup.service';
import {
  mockActionQueue as queueState,
  mockFocusLeader,
  mockQueueBackup,
  mockSyncService,
  mockSnapshotPersistence,
  setVisibilityState,
} from './dock-cloud-sync.service.spec-helpers';

type MockFunction = ((...args: unknown[]) => unknown) & {
  mockReturnValueOnce: (value: unknown) => unknown;
  mockRejectedValueOnce: (value: unknown) => unknown;
  mockResolvedValueOnce: (value: unknown) => unknown;
};

type EnqueueDurablyForOwnerMock = {
  mockReturnValueOnce: (value: Promise<string>) => unknown;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface DockCloudSyncLifecycleSpecContext {
  getService: () => DockCloudSyncService;
  makeCallbacks: (overrides?: Partial<CloudSyncEngineCallbacks>) => CloudSyncEngineCallbacks;
  makeSnapshot: (overrides?: Partial<DockSnapshot>) => DockSnapshot;
  mockActionQueue: {
    enqueueDurablyForOwner: EnqueueDurablyForOwnerMock;
  };
  mockSyncService: {
    loadFocusSession: MockFunction;
    listRoutineTasks: MockFunction;
  };
}

export function registerDockCloudSyncLifecycleSpecs(context: DockCloudSyncLifecycleSpecContext): void {
  describe('Focus selection from an Android widget', () => {
    const oldId = '10000000-0000-4000-8000-000000000000';
    const targetId = '20000000-0000-4000-8000-000000000000';
    const updatedAt = '2026-12-25T14:13:08.420965+00:00';
    const userId = 'user-1';

    it.each(['restore', 'queue', 'superseded', 'leadership'])(
      'waits for the Focus owner state before taking the outgoing snapshot (%s)', async scenario => {
        const service = context.getService();
        const initial = context.makeSnapshot({ focusMode: true });
        const local = { ...initial, session: { ...initial.session, focusSessionId: oldId, focusSessionBaseUpdatedAt: updatedAt } };
        const target = { ...local, session: { ...local.session, focusSessionId: targetId } };
        const exportSnapshot = vi.fn(() => local);
        const callbacks = context.makeCallbacks({ exportSnapshot });
        service.init(callbacks);
        let restored = scenario === 'queue' || scenario === 'leadership';
        let current = true;
        if (scenario === 'leadership') mockFocusLeader.isLeader.mockReturnValue(false);
        if (scenario === 'queue') queueState.getCurrentOwnerStorageLoadState.mockReturnValue('loading');
        mockSnapshotPersistence.normalizeSnapshot.mockImplementation(snapshot => snapshot);
        for (const [id, snapshot] of [[oldId, local], [targetId, target]] as const) {
          mockSyncService.readFocusSessionById.mockResolvedValueOnce({ ok: true, value: {
            id, userId, updatedAt, endedAt: null, snapshot,
          } });
        }
        const adoption = service.adoptWidgetFocusSession(userId, targetId, () => current, () => restored);
        await vi.advanceTimersByTimeAsync(0);
        expect(exportSnapshot).not.toHaveBeenCalled();
        expect(mockSyncService.readFocusSessionById).not.toHaveBeenCalled();
        if (scenario === 'superseded') current = false;
        restored = true;
        queueState.getCurrentOwnerStorageLoadState.mockReturnValue('loaded');
        if (scenario === 'leadership') {
          await vi.advanceTimersByTimeAsync(PARKING_CONFIG.FOCUS_CONSOLE_LEASE_MS);
          expect(exportSnapshot).not.toHaveBeenCalled();
          mockFocusLeader.isLeader.mockReturnValue(true);
        }
        await vi.advanceTimersByTimeAsync(250);
        expect(await adoption).toBe(scenario !== 'superseded');
        expect(callbacks.restoreSnapshot).toHaveBeenCalledTimes(scenario === 'superseded' ? 0 : 1);
        expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
        mockSnapshotPersistence.normalizeSnapshot.mockReset();
        service.cancelTimers();
      },
    );

    it.each(['derived-slots', 'changed-order', 'advanced-revision', 'older-revision'])(
      'checks the same outgoing state the editor actually restores (%s)', async scenario => {
        const service = context.getService();
        const startedAt = Date.parse(updatedAt);
        const slot: FocusTaskSlot = {
          slotId: oldId, taskId: oldId, estimatedMinutes: 10, waitMinutes: null,
          cognitiveLoad: 'low', focusStatus: 'focusing', zone: 'command', zoneIndex: 0,
          isMaster: true, waitStartedAt: null, waitEndAt: null, sourceProjectId: null,
          sourceBlockType: null, draggedInAt: startedAt, isFirstBatch: true,
          inlineTitle: 'Focus task', inlineDetail: null,
        };
        const initial = context.makeSnapshot({ focusMode: true });
        const local: DockSnapshot = {
          ...initial,
          session: { ...initial.session, focusSessionId: oldId, focusSessionBaseUpdatedAt: updatedAt, hasFirstBatchSelected: false },
          focusSessionState: {
            schemaVersion: 2, sessionId: oldId, sessionStartedAt: startedAt, isActive: true,
            isFocusOverlayOn: false, commandCenterOrderIds: [oldId, targetId], commandCenterTasks: [slot],
            comboSelectTasks: [], backupTasks: [], hasFirstBatchSelected: false, routineSlotsShownToday: [],
            highLoadCounter: { count: 0, windowStartAt: 0 }, burnoutTriggeredAt: null,
          },
        };
        const { hasFirstBatchSelected: _alias, ...olderSession } = local.session;
        const remoteRevision = scenario === 'advanced-revision' ? '2026-12-25T14:13:08.420966+00:00'
          : scenario === 'older-revision' ? '2026-12-25T14:13:08.420964+00:00' : updatedAt;
        const remote = {
          ...local, session: { ...olderSession, focusSessionBaseUpdatedAt: remoteRevision },
          focusSessionState: {
            ...local.focusSessionState!,
            commandCenterOrderIds: scenario === 'changed-order' ? [targetId, oldId] : [oldId, targetId],
            commandCenterTasks: [{ ...slot, draggedInAt: startedAt + 1 }],
          },
        };
        const target = { ...initial, session: { ...initial.session, focusSessionId: targetId, focusSessionBaseUpdatedAt: updatedAt } };
        const callbacks = context.makeCallbacks({ exportSnapshot: () => local });
        service.init(callbacks);
        mockSnapshotPersistence.normalizeSnapshot.mockImplementation(snapshot => snapshot);
        for (const [id, snapshot] of [[oldId, remote], [targetId, target]] as const) {
          mockSyncService.readFocusSessionById.mockResolvedValueOnce({ ok: true, value: {
            id, userId, updatedAt: id === oldId ? remoteRevision : updatedAt, endedAt: null, snapshot,
          } });
        }
        const adopted = await service.adoptWidgetFocusSession(userId, targetId, () => true);
        const allowed = scenario === 'derived-slots' || scenario === 'advanced-revision';
        expect(adopted).toBe(allowed);
        expect(callbacks.restoreSnapshot).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
        mockSnapshotPersistence.normalizeSnapshot.mockReset();
      },
    );

    it.each(['clean', 'outgoing-draft', 'new-edit', 'new-intent', 'pending-target', 'ended-target'])(
      'keeps the current snapshot when the handoff cannot commit (%s)', async scenario => {
        const service = context.getService();
        const initial = context.makeSnapshot({ focusMode: true, savedAt: '2026-12-25T14:13:07.000Z' });
        const local = { ...initial, session: { ...initial.session, focusSessionId: oldId, focusSessionBaseUpdatedAt: updatedAt } };
        const target = { ...local, savedAt: '2026-12-25T12:00:00.000Z', session: { ...local.session, focusSessionId: targetId } };
        const callbacks = context.makeCallbacks({ exportSnapshot: () => local });
        service.init(callbacks);
        let currentIntent = true;
        mockSnapshotPersistence.normalizeSnapshot.mockImplementation(snapshot => snapshot);
        const savedLocal = scenario === 'outgoing-draft' ? { ...local, entries: [...local.entries], muteWaitTone: true } : local;
        mockSyncService.readFocusSessionById.mockResolvedValueOnce({ ok: true, value: {
          id: oldId, userId, updatedAt, endedAt: null, snapshot: savedLocal,
        } });
        if (scenario === 'pending-target') {
          mockQueueBackup.readReloadWitness.mockResolvedValueOnce({
            status: 'verified', actionQueue: { status: 'verified-absent' }, deadLetters: { status: 'verified-absent' },
          }).mockResolvedValueOnce({
            status: 'verified', actionQueue: { status: 'verified-absent' },
            deadLetters: { status: 'verified-present', items: [{ action: { entityType: 'focus-session', entityId: targetId } } as import('./action-queue.types').DeadLetterItem] },
          });
        }
        mockSyncService.readFocusSessionById.mockImplementationOnce(async () => {
          if (scenario === 'new-edit') local.session.mainTaskId = 'unsaved';
          if (scenario === 'new-intent') currentIntent = false;
          return { ok: true, value: { id: targetId, userId, updatedAt, endedAt: scenario === 'ended-target' ? updatedAt : null, snapshot: target } };
        });
        const adoption = await service.adoptWidgetFocusSession(userId, targetId, () => currentIntent);
        expect(adoption).toBe(scenario === 'clean');
        if (scenario === 'clean') {
          expect(mockSyncService.readFocusSessionById).toHaveBeenNthCalledWith(1, userId, oldId);
          expect(mockSyncService.readFocusSessionById).toHaveBeenNthCalledWith(2, userId, targetId);
          expect(callbacks.restoreSnapshot).toHaveBeenCalledExactlyOnceWith(target);
          expect(callbacks.scheduleLocalPersist).toHaveBeenCalledExactlyOnceWith(target, userId);
        } else {
          expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
          expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
        }
        expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
        mockSnapshotPersistence.normalizeSnapshot.mockReset();
        service.cancelTimers();
      },
    );
  });

  describe('foreground Focus refresh', () => {
    const sessionId = 'focus-session-widget';
    const revision = '2026-12-25T14:13:08.420965+00:00';
    const pollDelay = PARKING_CONFIG.FOCUS_FOREGROUND_PULL_INTERVAL_MS;

    function start() {
      const service = context.getService();
      const snapshot = context.makeSnapshot({ focusMode: true, savedAt: '2026-12-25T14:13:07Z' });
      const local = { ...snapshot, session: {
        ...snapshot.session, focusSessionId: sessionId, focusSessionBaseUpdatedAt: revision,
      } };
      const callbacks = context.makeCallbacks({ exportSnapshot: () => local });
      service.init(callbacks);
      service.seedFocusModeBaseline('user-1', local);
      return { service, callbacks, local };
    }

    it.each(['archived', 'non-newer-row', 'immediate', 'immediate-wrong-id', 'immediate-stale-owner', 'immediate-view-only', 'immediate-edit', 'immediate-ended', 'immediate-noop', 'immediate-persist-failed', 'immediate-during-save', 'still-pending', 'local-edit', 'different-operation'])(
      'only adopts the verified cloud snapshot after resolving the exact local operation (%s)', async scenario => {
        const op = crypto.randomUUID();
        mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(op);
        let live: DockSnapshot | undefined;
        const { service, callbacks, local } = start();
        if (scenario === 'immediate-ended') {
          local.focusMode = false;
          local.session.focusSessionEndedAt = Date.parse(local.savedAt);
          mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(op);
          service.seedFocusModeBaseline('user-1', local);
        }
        callbacks.exportSnapshot = () => live ?? local;
        if (scenario !== 'immediate-noop') vi.mocked(callbacks.restoreSnapshot).mockImplementation(next => { live = next; });
        const remoteRevision = '2026-12-25T14:13:09.000001+00:00';
        const remote = { ...local, savedAt: '2026-12-25T14:13:06Z', session: {
          ...local.session, focusSessionBaseUpdatedAt: remoteRevision, mainTaskId: 'widget-wait-successor',
        } };
        const payload = { sourceUserId: 'user-1', record: { id: sessionId, userId: 'user-1', snapshot: structuredClone(local) } };
        let ownsSession = true;
        if (scenario === 'immediate-view-only') local.isDockExpanded = !local.isDockExpanded;
        if (scenario !== 'immediate-wrong-id') mockQueueBackup.readFocusConflictArchiveRecordForOwner.mockResolvedValueOnce({ ownerUserId: 'user-1', archives: [{
          ownerUserId: 'user-1', decision: 'keep-remote-preserve-local',
          item: { action: { entityType: 'focus-session', entityId: sessionId, operationId: scenario === 'different-operation' ? crypto.randomUUID() : op, payload } },
          remoteEvidence: { record: { id: sessionId, userId: 'user-1', updatedAt: remoteRevision } },
        }] });
        if (!scenario.startsWith('immediate')) context.mockSyncService.loadFocusSession.mockResolvedValueOnce({
          ok: true, value: scenario === 'non-newer-row' ? remote : null,
        });
        if (scenario !== 'immediate-wrong-id') mockSyncService.readFocusSessionById.mockImplementationOnce(async () => {
          if (scenario === 'immediate-stale-owner') ownsSession = false;
          if (scenario === 'immediate-edit') local.muteWaitTone = !local.muteWaitTone;
          if (scenario === 'local-edit') local.session.mainTaskId = 'newer-local-edit';
          return { ok: true, value: { id: sessionId, userId: 'user-1', updatedAt: remoteRevision, snapshot: remote } };
        });
        mockSnapshotPersistence.normalizeSnapshot.mockImplementation(snapshot => snapshot);
        if (scenario === 'immediate-persist-failed') mockSnapshotPersistence.persistKeptRemoteFocus.mockResolvedValueOnce(false);
        if (scenario === 'immediate-during-save') mockSnapshotPersistence.persistKeptRemoteFocus.mockImplementationOnce(async () => {
          local.muteWaitTone = !local.muteWaitTone;
          return true;
        });
        if (scenario === 'still-pending') mockQueueBackup.readReloadWitness.mockResolvedValueOnce({
          status: 'verified', actionQueue: { status: 'verified-absent' }, deadLetters: { status: 'verified-present', items: [{ action: { entityType: 'focus-session', entityId: sessionId } } as import('./action-queue.types').DeadLetterItem] },
        });
        if (scenario.startsWith('immediate')) {
          const outcome = await service.reconcileKeptRemoteFocus('user-1', sessionId,
            scenario === 'immediate-wrong-id' ? crypto.randomUUID() : op, () => ownsSession);
          expect(outcome).toBe(['immediate', 'immediate-view-only', 'immediate-ended'].includes(scenario) ? 'remote-applied' : 'remote-deferred');
        } else {
          await vi.advanceTimersByTimeAsync(pollDelay);
        }
        if (['archived', 'non-newer-row', 'immediate', 'immediate-view-only', 'immediate-ended', 'immediate-noop'].includes(scenario)) {
          expect(mockSyncService.readFocusSessionById).toHaveBeenCalledExactlyOnceWith('user-1', sessionId);
          const applied = { ...remote, isDockExpanded: local.isDockExpanded };
          expect(callbacks.restoreSnapshot).toHaveBeenCalledExactlyOnceWith(applied);
          expect(mockSnapshotPersistence.persistKeptRemoteFocus).toHaveBeenCalledOnce();
          expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
        } else {
          expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
          expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
        }
        expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
        mockSnapshotPersistence.normalizeSnapshot.mockReset();
        service.cancelTimers();
      },
    );

    it('pulls a newer widget revision without a visibility event or routine lookup', async () => {
      const { service, callbacks, local } = start();
      const remote = { ...local, savedAt: '2026-12-25T14:13:10Z', session: {
        ...local.session, mainTaskId: 'widget-successor',
      } };
      const pending = deferred<{ ok: true; value: DockSnapshot }>();
      context.mockSyncService.loadFocusSession.mockReturnValueOnce(pending.promise);
      mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
      mockSnapshotPersistence.isSnapshotNewer.mockReturnValueOnce(true);
      await vi.advanceTimersByTimeAsync(pollDelay);
      expect(context.mockSyncService.loadFocusSession).toHaveBeenCalledExactlyOnceWith('user-1', local.savedAt, revision, sessionId);
      pending.resolve({ ok: true, value: remote });
      await vi.advanceTimersByTimeAsync(0);
      expect(callbacks.restoreSnapshot).toHaveBeenCalledExactlyOnceWith(remote);
      expect(callbacks.scheduleLocalPersist).toHaveBeenCalledExactlyOnceWith(remote, 'user-1');
      expect(mockQueueBackup.readReloadWitness).toHaveBeenCalledExactlyOnceWith('user-1');
      expect(context.mockSyncService.listRoutineTasks).not.toHaveBeenCalled();
      service.cancelTimers();
    });

    it.each(['committed', 'older', 'different-content'])(
      'only updates the revision for the same business snapshot (%s)', async scenario => {
        const { service, callbacks, local } = start();
        const remote = { ...local, session: {
          ...local.session,
          focusSessionBaseUpdatedAt: scenario === 'older'
            ? '2026-12-25T14:13:08.420964+00:00' : '2026-12-25T14:13:08.420966+00:00',
          ...(scenario === 'different-content' ? { mainTaskId: 'different-main' } : {}),
        } };
        context.mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: remote });
        mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
        mockSnapshotPersistence.isSnapshotNewer.mockReturnValueOnce(false);
        await vi.advanceTimersByTimeAsync(pollDelay);
        if (scenario === 'committed') {
          expect(callbacks.restoreSnapshot).toHaveBeenCalledExactlyOnceWith(remote);
          expect(callbacks.scheduleLocalPersist).toHaveBeenCalledExactlyOnceWith(remote, 'user-1');
        } else {
          expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
          expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
        }
        expect(mockQueueBackup.readReloadWitness).toHaveBeenCalledExactlyOnceWith('user-1');
        expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
        service.cancelTimers();
      },
    );

    it('does not restore a newer snapshot belonging to a different Focus session', async () => {
      const { service, callbacks, local } = start();
      const remote = { ...local, savedAt: '2026-12-25T14:13:10Z', session: {
        ...local.session, focusSessionId: 'another-focus-session',
      } };
      context.mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: remote });
      mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
      await vi.advanceTimersByTimeAsync(pollDelay);
      expect(mockQueueBackup.readReloadWitness).not.toHaveBeenCalled();
      expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
      service.cancelTimers();
    });

    it('uses the elected tab and protects a Focus write visible only in durable storage', async () => {
      const { service, callbacks, local } = start();
      mockFocusLeader.isLeader.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(pollDelay);
      expect(context.mockSyncService.loadFocusSession).not.toHaveBeenCalled();

      mockFocusLeader.isLeader.mockReturnValue(true);
      const remote = { ...local, savedAt: '2026-12-25T14:13:10Z' };
      context.mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: remote });
      mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
      mockSnapshotPersistence.isSnapshotNewer.mockReturnValueOnce(true);
      mockQueueBackup.readReloadWitness.mockResolvedValueOnce({
        status: 'verified',
        actionQueue: { status: 'verified-present', items: [
          { entityType: 'focus-session', entityId: sessionId } as QueuedAction,
        ] },
        deadLetters: { status: 'verified-absent' },
      });
      await vi.advanceTimersByTimeAsync(pollDelay);
      expect(mockQueueBackup.readReloadWitness).toHaveBeenCalledExactlyOnceWith('user-1');
      expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
      service.cancelTimers();
    });

    it.each(['lost leadership', 'unverified storage'])('holds the local snapshot with %s', async scenario => {
      const { service, callbacks, local } = start();
      const remote = { ...local, savedAt: '2026-12-25T14:13:10Z' };
      const witness = deferred<QueueBackupReloadWitnessRead>();
      context.mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: remote });
      mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
      mockSnapshotPersistence.isSnapshotNewer.mockReturnValueOnce(true);
      mockQueueBackup.readReloadWitness.mockReturnValueOnce(witness.promise);
      await vi.advanceTimersByTimeAsync(pollDelay);
      expect(mockQueueBackup.readReloadWitness).toHaveBeenCalledOnce();
      if (scenario === 'lost leadership') {
        mockFocusLeader.isLeader.mockReturnValue(false);
        witness.resolve({ status: 'verified', actionQueue: { status: 'verified-absent' },
          deadLetters: { status: 'verified-absent' } });
      } else {
        witness.resolve({ status: 'error', reason: 'read-error' });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
      service.cancelTimers();
    });

    it('skips hidden, offline and unresolved local writes and discards an in-flight result after cancellation', async () => {
      const { service, callbacks, local } = start();
      setVisibilityState('hidden');
      await vi.advanceTimersByTimeAsync(pollDelay);
      setVisibilityState('visible');
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        await vi.advanceTimersByTimeAsync(pollDelay);
        online.mockReturnValue(true);
        queueState.getCurrentOwnerStorageLoadState.mockReturnValueOnce('loading');
        await vi.advanceTimersByTimeAsync(pollDelay);
        queueState.getActionsForEntity.mockReturnValueOnce([{ entityId: sessionId }]);
        await vi.advanceTimersByTimeAsync(pollDelay);
        queueState.deadLetterQueue.mockReturnValueOnce([{ action: { entityType: 'focus-session', entityId: sessionId } }]);
        await vi.advanceTimersByTimeAsync(pollDelay);
        expect(context.mockSyncService.loadFocusSession).not.toHaveBeenCalled();

        const pending = deferred<{ ok: true; value: DockSnapshot }>();
        context.mockSyncService.loadFocusSession.mockReturnValueOnce(pending.promise);
        await vi.advanceTimersByTimeAsync(pollDelay);
        expect(context.mockSyncService.loadFocusSession).toHaveBeenCalledOnce();
        service.cancelTimers();
        pending.resolve({ ok: true, value: local });
        await vi.advanceTimersByTimeAsync(pollDelay);
        expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
        expect(context.mockSyncService.loadFocusSession).toHaveBeenCalledOnce();
      } finally {
        online.mockRestore();
      }
    });

    it('keeps a newly queued local write even when the Focus read was already in flight', async () => {
      const { service, callbacks, local } = start();
      const pending = deferred<{ ok: true; value: DockSnapshot }>();
      const remote = { ...local, savedAt: '2026-12-25T14:13:10Z' };
      context.mockSyncService.loadFocusSession.mockReturnValueOnce(pending.promise);
      await vi.advanceTimersByTimeAsync(pollDelay);
      expect(context.mockSyncService.loadFocusSession).toHaveBeenCalledOnce();

      queueState.getActionsForEntity.mockReturnValueOnce([{ entityId: sessionId }]);
      pending.resolve({ ok: true, value: remote });
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSnapshotPersistence.normalizeSnapshot).not.toHaveBeenCalled();
      expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
      service.cancelTimers();
    });
  });

  describe('cancelTimers', () => {
    it('should clear pending cloud push timer', () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      service.scheduleCloudPush('user-1', context.makeSnapshot());

      // Timer is pending but not yet fired
      service.cancelTimers();
      vi.advanceTimersByTime(5000);

      expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    });

    it('should clear pending cloud pull timer', () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      service.scheduleCloudPull('user-1', true);

      service.cancelTimers();
      vi.advanceTimersByTime(5000);

      expect(context.mockSyncService.loadFocusSession).not.toHaveBeenCalled();
    });

    it('should be safe to call when no timers are pending', () => {
      expect(() => context.getService().cancelTimers()).not.toThrow();
    });

    it('should dispose direct widget notify timers and dedupe state', () => {
      const service = context.getService();
      const directWidgetNotify = (
        service as unknown as {
          directWidgetNotify: { dispose: ReturnType<typeof vi.fn> };
        }
      ).directWidgetNotify;
      directWidgetNotify.dispose = vi.fn();

      service.cancelTimers();

      expect(directWidgetNotify.dispose).toHaveBeenCalledTimes(1);
    });

    it('should reset cloud pull circuit breaker so owner switch can force a new pull', async () => {
      const service = context.getService();
      service.init(context.makeCallbacks());
      context.mockSyncService.loadFocusSession.mockRejectedValueOnce({
        status: 401,
        message: 'unauthorized',
      });

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);
      expect(context.mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);

      service.cancelTimers();

      context.mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: null });
      context.mockSyncService.listRoutineTasks.mockResolvedValueOnce({ ok: true, value: [] });

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);

      expect(context.mockSyncService.loadFocusSession).toHaveBeenCalledTimes(2);
    });
  });

  describe('ngOnDestroy lifecycle', () => {
    it('should ignore cloud push and pull entries after destroy', async () => {
      const service = context.getService();
      const callbacks = context.makeCallbacks();
      service.init(callbacks);

      service.ngOnDestroy();

      service.scheduleCloudPush('user-1', context.makeSnapshot());
      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(5000);

      expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      expect(context.mockSyncService.loadFocusSession).not.toHaveBeenCalled();
      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
    });

    it('should ignore a completed durable enqueue after destroy', async () => {
      const service = context.getService();
      const callbacks = context.makeCallbacks();
      const enqueue = deferred<string>();
      context.mockActionQueue.enqueueDurablyForOwner.mockReturnValueOnce(enqueue.promise);
      service.init(callbacks);

      service.scheduleCloudPush('user-1', context.makeSnapshot());
      await vi.advanceTimersByTimeAsync(3000);

      service.ngOnDestroy();
      enqueue.resolve('queued-after-destroy');
      await Promise.resolve();

      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
    });
  });

  describe('scheduleCloudPull owner lifecycle', () => {
    it('keeps an active Focus session scoped when the workspace forces a cloud refresh', async () => {
      const service = context.getService();
      const local = context.makeSnapshot({ focusMode: true, savedAt: '2026-12-25T14:13:00Z' });
      local.session = { ...local.session, focusSessionId: 'active-session' };
      const remote = { ...local, session: { ...local.session, focusSessionId: 'another-session' } };
      const callbacks = context.makeCallbacks({ exportSnapshot: () => local });
      service.init(callbacks);
      context.mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: remote });
      mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
      mockSnapshotPersistence.isSnapshotNewer.mockReturnValueOnce(true);

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);

      expect(context.mockSyncService.loadFocusSession)
        .toHaveBeenCalledExactlyOnceWith('user-1', local.savedAt, undefined, 'active-session');
      expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
    });

    it.each(['unchanged', 'same-clock edit', 'cancelled'])(
      'restores a newer remote snapshot only if the pull context is still current (%s)',
      async scenario => {
        const service = context.getService();
        let local = context.makeSnapshot({ savedAt: '2026-12-25T14:13:00Z' });
        const remote = context.makeSnapshot({ savedAt: '2026-12-25T14:13:08Z' });
        const pending = deferred<{ ok: true; value: DockSnapshot }>();
        const callbacks = context.makeCallbacks({ exportSnapshot: () => local });
        service.init(callbacks);
        context.mockSyncService.loadFocusSession.mockReturnValueOnce(pending.promise);
        mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
        mockSnapshotPersistence.isSnapshotNewer.mockImplementationOnce(
          (incoming, current) => Date.parse(incoming.savedAt) > Date.parse(current.savedAt),
        );

        service.scheduleCloudPull('user-1', true);
        await vi.advanceTimersByTimeAsync(250);
        expect(context.mockSyncService.loadFocusSession).toHaveBeenCalledOnce();
        if (scenario === 'same-clock edit') {
          local = { ...local, session: { ...local.session, mainTaskId: 'new-local-main' } };
        } else if (scenario === 'cancelled') {
          service.cancelTimers();
        }
        pending.resolve({ ok: true, value: remote });
        await vi.advanceTimersByTimeAsync(0);

        if (scenario === 'unchanged') {
          expect(callbacks.restoreSnapshot).toHaveBeenCalledExactlyOnceWith(remote);
          expect(callbacks.scheduleLocalPersist).toHaveBeenCalledExactlyOnceWith(remote, 'user-1');
        } else {
          expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
          expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
        }
      },
    );

    it('should skip a pending cloud push after the current snapshot owner changes', () => {
      const service = context.getService();
      let currentSnapshotUserId: string | null = 'user-1';
      const callbacks = context.makeCallbacks({
        getCurrentSnapshotUserId: vi.fn(() => currentSnapshotUserId),
      });
      service.init(callbacks);

      service.scheduleCloudPush('user-1', context.makeSnapshot());
      currentSnapshotUserId = 'user-2';
      vi.advanceTimersByTime(3000);

      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
      expect(context.mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    });

    it('should skip a pending cloud pull after the current snapshot owner changes', async () => {
      const service = context.getService();
      let currentSnapshotUserId: string | null = 'user-1';
      service.init(context.makeCallbacks({
        getCurrentSnapshotUserId: vi.fn(() => currentSnapshotUserId),
      }));

      service.scheduleCloudPull('user-1', true);
      currentSnapshotUserId = 'user-2';
      await vi.advanceTimersByTimeAsync(250);

      expect(context.mockSyncService.loadFocusSession).not.toHaveBeenCalled();
    });

    it('should not let a stale owner pull error open the circuit breaker for the current owner', async () => {
      const service = context.getService();
      let currentSnapshotUserId: string | null = 'user-1';
      const stalePull = deferred<never>();
      service.init(context.makeCallbacks({
        getCurrentSnapshotUserId: vi.fn(() => currentSnapshotUserId),
      }));
      context.mockSyncService.loadFocusSession.mockReturnValueOnce(stalePull.promise);
      context.mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: null });
      context.mockSyncService.listRoutineTasks.mockResolvedValueOnce({ ok: true, value: [] });

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);
      currentSnapshotUserId = 'user-2';
      stalePull.reject({ status: 401, message: 'stale owner unauthorized' });
      await Promise.resolve();
      await Promise.resolve();

      service.scheduleCloudPull('user-2', true);
      await vi.advanceTimersByTimeAsync(250);

      expect(context.mockSyncService.loadFocusSession).toHaveBeenCalledTimes(2);
    });
  });
}
