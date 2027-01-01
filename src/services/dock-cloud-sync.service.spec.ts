import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DockCloudSyncService } from './dock-cloud-sync.service';
import { registerDockCloudSyncEnqueueSpecs } from './dock-cloud-sync-enqueue.spec-helpers';
import { registerDockCloudSyncLifecycleSpecs } from './dock-cloud-sync-lifecycle.spec-helpers';
import { AUTH_CONFIG } from '../config/auth.config';
import type { DockSnapshot, FocusSessionRecord } from '../models/parking-dock';
import type { DockFocusCloseJournalEntry } from './dock-snapshot-persistence.service';
import type { QueuedAction } from './action-queue.types';
import { getDeadLetterRecoveryDigest } from './queue-backup-deadletter-write.helpers';
import type { FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { TIMEOUT_CONFIG } from '../config/timeout.config';
import { SYNC_CONFIG } from '../config/sync.config';
import {
  makeCallbacks,
  makeSnapshot,
  mockActionQueue,
  mockFunctionsInvoke,
  mockLoggerCategory,
  mockQueueBackup,
  mockSnapshotPersistence,
  mockSupabaseClient,
  mockSyncService,
  setVisibilityState,
  setupDockCloudSyncTestBed,
  teardownDockCloudSyncTestBed,
} from './dock-cloud-sync.service.spec-helpers';

describe('DockCloudSyncService', () => {
  let service: DockCloudSyncService;

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  beforeEach(() => {
    service = setupDockCloudSyncTestBed();
  });

  afterEach(() => {
    teardownDockCloudSyncTestBed(service);
  });

  describe('init', () => {
    it('should store callbacks so subsequent operations work', async () => {
      const callbacks = makeCallbacks();
      service.init(callbacks);

      // Verify callbacks are stored by triggering an operation that uses them.
      // scheduleCloudPush returns early when callbacks are null.
      const snapshot = makeSnapshot();
      service.scheduleCloudPush('user-1', snapshot);

      // Advance past debounce (CLOUD_PUSH_DEBOUNCE_MS = SYNC_CONFIG.DEBOUNCE_DELAY = 3000)
      await vi.advanceTimersByTimeAsync(3000);

      // If callbacks were stored, owner-scoped enqueue would have been called
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalled();
    });

    it('should not trigger cloud push when init was never called', () => {
      // Do NOT call init — callbacks remain null
      const snapshot = makeSnapshot();
      service.scheduleCloudPush('user-1', snapshot);

      vi.advanceTimersByTime(5000);

      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    });
  });

  describe('buildFocusSessionRecord', () => {
    it('ends the preserved Focus session ID when the live context is already clear', () => {
      const base = makeSnapshot();
      const snapshot = makeSnapshot({
        focusMode: false,
        session: {
          ...base.session,
          focusSessionId: 'focus-session-exit',
          focusSessionStartedAt: 1700000000000,
        },
      });
      service.init(makeCallbacks({ getFocusSessionContext: vi.fn(() => null) }));

      const record = service.buildFocusSessionRecord('user-1', snapshot);

      expect(record.id).toBe('focus-session-exit');
      expect(record.startedAt).toBe(new Date(1700000000000).toISOString());
      expect(record.endedAt).toBe(snapshot.savedAt);
      expect(record.snapshot.focusMode).toBe(false);
    });
  });

  registerDockCloudSyncLifecycleSpecs({
    getService: () => service,
    makeCallbacks,
    makeSnapshot,
    mockActionQueue,
    mockSyncService,
  });

  describe('scheduleCloudPush', () => {
    it('should skip cloud push scheduling for local-user', () => {
      const callbacks = makeCallbacks();
      service.init(callbacks);

      service.scheduleCloudPush(AUTH_CONFIG.LOCAL_MODE_USER_ID, makeSnapshot());
      vi.advanceTimersByTime(5000);

      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    });

    it('should debounce: calling twice quickly triggers enqueue only once', async () => {
      const callbacks = makeCallbacks();
      service.init(callbacks);

      service.scheduleCloudPush('user-1', makeSnapshot());
      await vi.advanceTimersByTimeAsync(1000); // partial advance, timer not yet fired
      service.scheduleCloudPush('user-1', makeSnapshot());

      // Now advance past the full debounce from the second call
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it('should fire after debounce delay elapses', async () => {
      service.init(makeCallbacks());
      service.scheduleCloudPush('user-1', makeSnapshot());

      // Not yet
      await vi.advanceTimersByTimeAsync(2999);
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();

      // Now
      await vi.advanceTimersByTimeAsync(1);
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it('should enqueue focus snapshot only after local snapshot persistence is confirmed', async () => {
      const localPersist = deferred<boolean>();
      const callbacks = makeCallbacks();
      callbacks.persistLocalSnapshotImmediately = vi.fn(() => localPersist.promise);
      service.init(callbacks);

      service.scheduleCloudPush('user-1', makeSnapshot());
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();

      localPersist.resolve(true);
      await vi.waitFor(() => {
        expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
      });
    });

    it('should not enqueue focus snapshot when local snapshot persistence fails', async () => {
      const callbacks = makeCallbacks();
      callbacks.persistLocalSnapshotImmediately = vi.fn(() => Promise.resolve(false));
      service.init(callbacks);

      service.scheduleCloudPush('user-1', makeSnapshot());
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.resolve();

      expect(callbacks.persistLocalSnapshotImmediately).toHaveBeenCalledTimes(1);
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    });

    it('should defer when getNonCriticalHoldDelay returns positive value', async () => {
      let holdDelay = 500;
      const callbacks = makeCallbacks({
        getNonCriticalHoldDelay: vi.fn(() => {
          const d = holdDelay;
          holdDelay = 0; // next call returns 0 so push proceeds
          return d;
        }),
      });
      service.init(callbacks);
      service.scheduleCloudPush('user-1', makeSnapshot());

      // Advance past initial debounce
      await vi.advanceTimersByTimeAsync(3000);
      // holdDelay was 500, so enqueue should not fire yet
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();

      // Advance past the hold delay
      await vi.advanceTimersByTimeAsync(500);
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it('should use exportSnapshot when snapshot argument is null', async () => {
      const exportedSnapshot = makeSnapshot({ focusMode: true });
      const callbacks = makeCallbacks({
        exportSnapshot: vi.fn(() => exportedSnapshot),
      });
      service.init(callbacks);

      service.scheduleCloudPush('user-1', null);
      await vi.advanceTimersByTimeAsync(3000);

      expect(callbacks.exportSnapshot).toHaveBeenCalled();
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it('首次观测到专注已开启时不应绕过防抖或直推 widget', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());

      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          focusSessionId: 'focus-session-1',
          focusSessionStartedAt: Date.now(),
          mainTaskId: 'task-main',
        },
      }));

      await Promise.resolve();
      await Promise.resolve();

      expect(mockFunctionsInvoke).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2999);

      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it('已知专注态从 false 翻到 true 时应立即写云并直推 widget', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());

      service.scheduleCloudPush('user-1', makeSnapshot({ focusMode: false }));
      await vi.advanceTimersByTimeAsync(3000);

      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          focusSessionId: 'focus-session-1',
          focusSessionStartedAt: Date.now(),
          mainTaskId: 'task-main',
        },
      }));

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockFunctionsInvoke).toHaveBeenCalledWith(
        'widget-notify',
        expect.objectContaining({
          body: expect.objectContaining({
            directNotify: true,
            focusActive: true,
            focusSessionId: 'focus-session-1',
          }),
        }),
      );

      await vi.advanceTimersByTimeAsync(0);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });

    it('后台或恢复保护窗口内专注翻转不应直推 widget', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());

      service.scheduleCloudPush('user-1', makeSnapshot({ focusMode: false }));
      await vi.advanceTimersByTimeAsync(3000);
      mockSupabaseClient.clientAsync.mockClear();
      mockFunctionsInvoke.mockClear();

      setVisibilityState('hidden');
      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          focusSessionId: 'focus-session-hidden',
          focusSessionStartedAt: Date.now(),
          mainTaskId: 'task-main',
        },
      }));

      await Promise.resolve();
      await Promise.resolve();

      expect(mockSupabaseClient.clientAsync).not.toHaveBeenCalled();
      expect(mockFunctionsInvoke).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(0);
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });

    it('online 刚恢复的保护窗口内专注翻转不应直推 widget', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());

      service.scheduleCloudPush('user-1', makeSnapshot({ focusMode: false }));
      await vi.advanceTimersByTimeAsync(3000);
      mockSupabaseClient.clientAsync.mockClear();
      mockFunctionsInvoke.mockClear();

      window.dispatchEvent(new Event('online'));
      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          focusSessionId: 'focus-session-online',
          focusSessionStartedAt: Date.now(),
          mainTaskId: 'task-main',
        },
      }));

      await Promise.resolve();
      await Promise.resolve();

      expect(mockSupabaseClient.clientAsync).not.toHaveBeenCalled();
      expect(mockFunctionsInvoke).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(0);
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });

    it('缺少真实 focusSessionId 时不应生成临时 id 直推 widget', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());

      service.scheduleCloudPush('user-1', makeSnapshot({ focusMode: false }));
      await vi.advanceTimersByTimeAsync(3000);
      mockSupabaseClient.clientAsync.mockClear();
      mockFunctionsInvoke.mockClear();

      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          mainTaskId: 'task-main',
        },
      }));

      await Promise.resolve();
      await Promise.resolve();

      expect(mockSupabaseClient.clientAsync).not.toHaveBeenCalled();
      expect(mockFunctionsInvoke).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(0);
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });

    it('无有效会话时专注翻转不应直推 widget', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());

      service.scheduleCloudPush('user-1', makeSnapshot({ focusMode: false }));
      await vi.advanceTimersByTimeAsync(3000);
      mockSupabaseClient.clientAsync.mockClear();
      mockSupabaseClient.getSession.mockClear();
      mockFunctionsInvoke.mockClear();
      mockSupabaseClient.getSession.mockResolvedValue({ data: { session: null }, error: null });

      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          focusSessionId: 'focus-session-no-session',
          focusSessionStartedAt: Date.now(),
          mainTaskId: 'task-main',
        },
      }));

      await Promise.resolve();
      await Promise.resolve();

      expect(mockSupabaseClient.getSession).toHaveBeenCalledTimes(1);
      expect(mockSupabaseClient.clientAsync).not.toHaveBeenCalled();
      expect(mockFunctionsInvoke).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(0);
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });

    it('过期但可刷新的会话不应阻断专注直推 widget', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());

      service.scheduleCloudPush('user-1', makeSnapshot({ focusMode: false }));
      await vi.advanceTimersByTimeAsync(3000);
      mockSupabaseClient.clientAsync.mockClear();
      mockSupabaseClient.getSession.mockClear();
      mockFunctionsInvoke.mockClear();
      mockSupabaseClient.getSession.mockResolvedValue({
        data: {
          session: {
            access_token: 'expired-token',
            expires_at: Math.floor(Date.now() / 1000) - 60,
          },
        },
        error: null,
      });

      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          focusSessionId: 'focus-session-expired-ok',
          focusSessionStartedAt: Date.now(),
          mainTaskId: 'task-main',
        },
      }));

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockFunctionsInvoke).toHaveBeenCalledWith(
        'widget-notify',
        expect.objectContaining({
          body: expect.objectContaining({
            directNotify: true,
            focusActive: true,
            focusSessionId: 'focus-session-expired-ok',
          }),
        }),
      );
    });

    it('读取会话失败时专注翻转应静默跳过直推 widget', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());

      service.scheduleCloudPush('user-1', makeSnapshot({ focusMode: false }));
      await vi.advanceTimersByTimeAsync(3000);
      mockSupabaseClient.clientAsync.mockClear();
      mockSupabaseClient.getSession.mockClear();
      mockFunctionsInvoke.mockClear();
      mockSupabaseClient.getSession.mockRejectedValue(new Error('session probe failed'));

      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          focusSessionId: 'focus-session-getsession-error',
          focusSessionStartedAt: Date.now(),
          mainTaskId: 'task-main',
        },
      }));

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockSupabaseClient.clientAsync).not.toHaveBeenCalled();
      expect(mockFunctionsInvoke).not.toHaveBeenCalled();
    });

    it('恢复出已开启专注态后，首次关闭专注也应立即写云并直推 widget', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());
      service.seedFocusModeBaseline('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          focusSessionId: 'focus-session-restored',
          focusSessionStartedAt: Date.now(),
          mainTaskId: 'task-main',
        },
      }));

      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: false,
        session: {
          ...baseSession,
          focusSessionId: 'focus-session-restored',
          focusSessionStartedAt: Date.now(),
          mainTaskId: null,
        },
      }));

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockFunctionsInvoke).toHaveBeenCalledWith(
        'widget-notify',
        expect.objectContaining({
          body: expect.objectContaining({
            directNotify: true,
            focusActive: false,
            focusSessionId: 'focus-session-restored',
          }),
        }),
      );

      await vi.advanceTimersByTimeAsync(0);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it('should freeze snapshot at schedule time instead of reading the latest snapshot on timer fire', async () => {
      const baseSession = makeSnapshot().session;
      const snapshotA = makeSnapshot({
        focusMode: false,
        session: { ...baseSession, mainTaskId: 'task-a' },
      });
      const snapshotB = makeSnapshot({
        focusMode: true,
        session: { ...baseSession, mainTaskId: 'task-b' },
      });
      let currentSnapshot = snapshotA;
      const callbacks = makeCallbacks({
        exportSnapshot: vi.fn(() => currentSnapshot),
        getCurrentSnapshotUserId: vi.fn(() => 'user-a'),
      });
      service.init(callbacks);

      service.scheduleCloudPush('user-a', null);
      currentSnapshot = snapshotB;
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledWith(
        'user-a',
        expect.objectContaining({
          payload: expect.objectContaining({
            record: expect.objectContaining({
              snapshot: expect.objectContaining({
                focusMode: false,
                session: expect.objectContaining({ mainTaskId: 'task-a' }),
              }),
            }),
          }),
        }),
      );
    });

    it('should enqueue again when C-slot order changes without count changes', async () => {
      const baseSession = makeSnapshot().session;
      service.init(makeCallbacks());

      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          mainTaskId: 'A',
          comboSelectIds: ['B', 'C', 'D'],
          backupIds: [],
        },
      }));
      await vi.advanceTimersByTimeAsync(3000);

      service.scheduleCloudPush('user-1', makeSnapshot({
        focusMode: true,
        session: {
          ...baseSession,
          mainTaskId: 'A',
          comboSelectIds: ['D', 'B', 'C'],
          backupIds: [],
        },
      }));
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(2);
    });

    it('should contain enqueue setup failures and allow retrying the same snapshot', async () => {
      const snapshot = makeSnapshot();
      const getFocusSessionContext = vi.fn()
        .mockImplementationOnce(() => {
          throw new Error('session context unavailable');
        })
        .mockReturnValue({ id: 'session-1', startedAt: Date.now() });
      const callbacks = makeCallbacks({ getFocusSessionContext });
      service.init(callbacks);

      service.scheduleCloudPush('user-1', snapshot);
      await vi.advanceTimersByTimeAsync(3000);
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      expect(callbacks.persistLocalSnapshotImmediately).toHaveBeenCalledTimes(1);

      service.scheduleCloudPush('user-1', snapshot);
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
      expect(callbacks.persistLocalSnapshotImmediately).toHaveBeenCalledTimes(2);
    });
  });

  describe('scheduleCloudPull', () => {
    it('keeps a retry-pending snapshot even when the pull started with the same local fingerprint', async () => {
      const local = makeSnapshot({ focusMode: true, savedAt: '2026-12-25T11:21:00Z' });
      const remote = makeSnapshot({ savedAt: '2026-12-25T11:21:41Z' });
      const pending = deferred<{ ok: true; value: typeof remote }>();
      const callbacks = makeCallbacks({ exportSnapshot: () => local });
      service.init(callbacks);
      mockSyncService.loadFocusSession.mockReturnValueOnce(pending.promise);
      mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
      mockSnapshotPersistence.isSnapshotNewer.mockReturnValueOnce(true);

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);
      expect(mockSyncService.loadFocusSession).toHaveBeenCalledOnce();
      service.scheduleCloudPush('user-1', local);
      pending.resolve({ ok: true, value: remote });
      await vi.advanceTimersByTimeAsync(0);

      expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
      service.cancelTimers();
    });

    it('keeps an ordinary pull from replacing a Focus session with a durable pending action', async () => {
      const baseline = makeSnapshot({ savedAt: '2026-12-25T11:21:00Z' });
      const local = { ...baseline, session: { ...baseline.session, focusSessionId: 'local-focus' } };
      const remote = { ...local, savedAt: '2026-12-25T11:21:41Z',
        session: { ...local.session, focusSessionId: 'remote-focus' } };
      const callbacks = makeCallbacks({ exportSnapshot: () => local });
      service.init(callbacks);
      mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: remote });
      mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
      mockSnapshotPersistence.isSnapshotNewer.mockReturnValueOnce(true);
      mockQueueBackup.readReloadWitness.mockResolvedValueOnce({
        status: 'verified',
        actionQueue: { status: 'verified-present', items: [
          { entityType: 'focus-session', entityId: 'local-focus' } as QueuedAction,
        ] },
        deadLetters: { status: 'verified-absent' },
      });

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);

      expect(mockQueueBackup.readReloadWitness).toHaveBeenCalledExactlyOnceWith('user-1');
      expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
    });

    it('preserves a newer local Focus edit made during the pull', async () => {
      let local = makeSnapshot({ savedAt: '2026-12-25T11:21:00Z' });
      const remote = makeSnapshot({ savedAt: '2026-12-25T11:21:41Z' });
      const pending = deferred<{ ok: true; value: typeof remote }>();
      const callbacks = makeCallbacks({ exportSnapshot: () => local });
      service.init(callbacks);
      mockSyncService.loadFocusSession.mockReturnValueOnce(pending.promise);
      mockSnapshotPersistence.normalizeSnapshot.mockReturnValueOnce(remote);
      mockSnapshotPersistence.isSnapshotNewer.mockImplementationOnce(
        (incoming, current) => Date.parse(incoming.savedAt) > Date.parse(current.savedAt),
      );

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);
      expect(mockSyncService.loadFocusSession).toHaveBeenCalledWith('user-1', local.savedAt);
      local = { ...local, savedAt: '2026-12-25T11:23:04Z', focusMode: true };
      pending.resolve({ ok: true, value: remote });
      await vi.advanceTimersByTimeAsync(0);

      expect(callbacks.restoreSnapshot).not.toHaveBeenCalled();
      expect(callbacks.scheduleLocalPersist).not.toHaveBeenCalled();
    });

    it('should skip cloud pull scheduling for local-user', () => {
      service.init(makeCallbacks());

      service.scheduleCloudPull(AUTH_CONFIG.LOCAL_MODE_USER_ID, true);
      vi.advanceTimersByTime(5000);

      expect(mockSyncService.loadFocusSession).not.toHaveBeenCalled();
    });

    it('should respect minimum interval between pulls', () => {
      service.init(makeCallbacks());

      // First pull — should schedule
      service.scheduleCloudPull('user-1', false);
      vi.advanceTimersByTime(250); // CLOUD_PULL_DEBOUNCE_MS
      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);

      // Second pull immediately — should be throttled (within 5s min interval)
      service.scheduleCloudPull('user-1', false);
      vi.advanceTimersByTime(250);
      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);
    });

    it('should allow forced pull regardless of interval', () => {
      service.init(makeCallbacks());

      // First pull
      service.scheduleCloudPull('user-1', false);
      vi.advanceTimersByTime(250);
      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);

      // Force pull immediately — should go through
      service.scheduleCloudPull('user-1', true);
      vi.advanceTimersByTime(250);
      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(2);
    });

    it('should debounce rapid pull requests', () => {
      service.init(makeCallbacks());

      service.scheduleCloudPull('user-1', true);
      service.scheduleCloudPull('user-1', true);
      service.scheduleCloudPull('user-1', true);

      vi.advanceTimersByTime(250);

      // Only the last scheduled timer fires
      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);
    });

    it('should not fallback to legacy dock snapshot import when no remote focus session exists', async () => {
      service.init(makeCallbacks());
      mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: null });
      mockSyncService.listRoutineTasks.mockResolvedValueOnce({ ok: true, value: [] });

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);

      expect(mockSyncService.importLegacyDockSnapshot).not.toHaveBeenCalled();
    });

    it('should defer cloud pull until browser resume grace window ends', async () => {
      service.init(makeCallbacks());
      mockSyncService.loadFocusSession.mockResolvedValueOnce({ ok: true, value: null });
      mockSyncService.listRoutineTasks.mockResolvedValueOnce({ ok: true, value: [] });

      setVisibilityState('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      setVisibilityState('visible');
      document.dispatchEvent(new Event('visibilitychange'));

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);

      expect(mockSyncService.loadFocusSession).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1500);

      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);
    });

    it('should reschedule pull when focus sync returns a browser-suspended Result', async () => {
      service.init(makeCallbacks());
      mockSyncService.loadFocusSession
        .mockResolvedValueOnce({
          ok: false,
          error: {
            code: 'SYNC_OFFLINE',
            message: '浏览器恢复连接中，请稍后重试',
            details: { reason: 'browser-network-suspended', retryable: true },
          },
        })
        .mockResolvedValueOnce({ ok: true, value: null });
      mockSyncService.listRoutineTasks.mockResolvedValueOnce({ ok: true, value: [] });

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);

      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(250);

      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(2);
    });

    it('should not schedule browser resume pull for a stale focus sync Result', async () => {
      let currentUserId = 'user-1';
      const callbacks = makeCallbacks({
        getCurrentSnapshotUserId: vi.fn(() => currentUserId),
      });
      service.init(callbacks);
      const loadFocusSession = deferred<{
        ok: false;
        error: {
          code: string;
          message: string;
          details: { reason: string; retryable: boolean };
        };
      }>();
      mockSyncService.loadFocusSession.mockReturnValueOnce(loadFocusSession.promise);

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);

      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);

      currentUserId = 'user-2';
      loadFocusSession.resolve({
        ok: false,
        error: {
          code: 'SYNC_OFFLINE',
          message: '浏览器恢复连接中，请稍后重试',
          details: { reason: 'browser-network-suspended', retryable: true },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(250);

      expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);
    });

    it('should discard a retry backoff when the owner changes before it fires', async () => {
      let currentUserId = 'user-1';
      const callbacks = makeCallbacks({
        getCurrentSnapshotUserId: vi.fn(() => currentUserId),
      });
      service.init(callbacks);
      mockSyncService.loadFocusSession.mockImplementationOnce(() => {
        throw { message: 'temporary outage' };
      });
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);

      try {
        service.scheduleCloudPull('user-1', true);
        await vi.advanceTimersByTimeAsync(250);

        expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);

        currentUserId = 'user-2';
        await vi.advanceTimersByTimeAsync(6000);

        expect(vi.getTimerCount()).toBe(0);

        await vi.advanceTimersByTimeAsync(250);

        expect(mockSyncService.loadFocusSession).toHaveBeenCalledTimes(1);
      } finally {
        randomSpy.mockRestore();
      }
    });

    it('should keep local snapshot and avoid warning noise when focus session pull times out', async () => {
      service.init(makeCallbacks());
      mockSyncService.loadFocusSession.mockReturnValueOnce(new Promise(() => undefined));

      service.scheduleCloudPull('user-1', true);
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(TIMEOUT_CONFIG.STANDARD);

      expect(mockLoggerCategory.warn).not.toHaveBeenCalledWith(
        'Failed to pull focus session from cloud',
        expect.anything(),
      );
      expect(mockLoggerCategory.debug).toHaveBeenCalledWith(
        'pullCloudSnapshot: loadFocusSession timed out, keeping local focus snapshot',
        expect.anything(),
      );
    });
  });

  describe('durable Focus predecessor binding', () => {
    const sessionId = 'focus-session-restart';
    const ownerUserId = 'user-1';
    const baseRevision = '2026-12-25T11:21:41.136409+00:00';
    const differentRevision = '2026-12-25T11:22:41.136409+00:00';
    const sessionStartedAt = 1_795_838_400_000;
    const firstOperationId = '20000000-0000-4000-8000-000000000301';
    const secondOperationId = '20000000-0000-4000-8000-000000000302';

    function focusSnapshot(
      savedAt: string,
      options: { focusMode?: boolean; sessionId?: string; baseUpdatedAt?: string | null } = {},
    ): DockSnapshot {
      const focusMode = options.focusMode ?? false;
      const snapshot = makeSnapshot({ savedAt, focusMode });
      return {
        ...snapshot,
        session: {
          ...snapshot.session,
          focusSessionId: options.sessionId ?? sessionId,
          focusSessionStartedAt: sessionStartedAt,
          ...(focusMode ? {} : { focusSessionEndedAt: sessionStartedAt + 60_000 }),
          focusSessionBaseUpdatedAt: options.baseUpdatedAt === undefined
            ? baseRevision : options.baseUpdatedAt,
        },
      };
    }

    function persistedFocusAction(options: {
      actionId: string;
      operationId: string;
      snapshot: DockSnapshot;
      baseUpdatedAt?: string | null;
      baseOperationId?: string;
      ownerUserId?: string;
      sessionId?: string;
    }): QueuedAction {
      const owner = options.ownerUserId ?? ownerUserId;
      const recordSessionId = options.sessionId ?? sessionId;
      const record: FocusSessionRecord = {
        id: recordSessionId,
        userId: owner,
        startedAt: new Date(sessionStartedAt).toISOString(),
        endedAt: options.snapshot.focusMode ? null : options.snapshot.savedAt,
        snapshot: options.snapshot,
        updatedAt: options.snapshot.savedAt,
      };
      if (Object.hasOwn(options, 'baseUpdatedAt')) record.baseUpdatedAt = options.baseUpdatedAt;
      if (options.baseOperationId !== undefined) record.baseOperationId = options.baseOperationId;
      return {
        id: options.actionId,
        operationId: options.operationId,
        type: 'update',
        entityType: 'focus-session',
        entityId: recordSessionId,
        payload: { record, sourceUserId: owner },
        timestamp: 1,
        localCommittedAt: 1,
        syncState: 'pending_sync',
        retryCount: 0,
        priority: 'critical',
      };
    }

    function installPendingFocusQueue(
      pending: () => QueuedAction[],
      loadState: 'loading' | 'loaded' | 'unknown' = 'loaded',
    ): () => void {
      const queue = mockActionQueue as unknown as {
        pendingActions?: () => QueuedAction[];
        getCurrentOwnerStorageLoadState?: () => 'loading' | 'loaded' | 'unknown';
      };
      const priorPending = queue.pendingActions;
      const priorLoadState = queue.getCurrentOwnerStorageLoadState;
      const hadPending = Object.hasOwn(queue, 'pendingActions');
      const hadLoadState = Object.hasOwn(queue, 'getCurrentOwnerStorageLoadState');
      queue.pendingActions = vi.fn(pending);
      queue.getCurrentOwnerStorageLoadState = vi.fn(() => loadState);
      return () => {
        if (hadPending) queue.pendingActions = priorPending;
        else delete queue.pendingActions;
        if (hadLoadState) queue.getCurrentOwnerStorageLoadState = priorLoadState;
        else delete queue.getCurrentOwnerStorageLoadState;
      };
    }

    function queuedFocusWrite(): { operationId?: string; payload: { record: FocusSessionRecord } } {
      const mock = mockActionQueue.enqueueDurablyForOwner as unknown as {
        mock: { calls: Array<[string, { operationId?: string; payload: { record: FocusSessionRecord } }]> };
      };
      return mock.mock.calls[0]?.[1];
    }

    function readPendingFocusQueue(): QueuedAction[] {
      return (mockActionQueue as unknown as { pendingActions: () => QueuedAction[] }).pendingActions();
    }

    function journalEntry(
      snapshot: DockSnapshot,
      operationId: string,
      recordOverrides: Partial<FocusSessionRecord> = {},
    ): DockFocusCloseJournalEntry {
      return {
        ownerUserId,
        sessionId: sessionId,
        operationId,
        record: {
          id: sessionId,
          userId: ownerUserId,
          startedAt: new Date(sessionStartedAt).toISOString(),
          endedAt: new Date(snapshot.session.focusSessionEndedAt!).toISOString(),
          snapshot,
          updatedAt: snapshot.savedAt,
          baseUpdatedAt: baseRevision,
          ...recordOverrides,
        },
      };
    }

    it('ignores a savedAt-only repeat after restart but links the next real active edit to the receipt', async () => {
      const original = focusSnapshot('2026-12-25T11:21:42.000Z', { focusMode: true });
      const repeated = { ...original, savedAt: '2026-12-25T11:21:45.000Z' };
      service.init(makeCallbacks());
      mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(firstOperationId);
      service.seedFocusModeBaseline(ownerUserId, original);

      await expect(service.enqueueFocusSessionSync(ownerUserId, repeated)).resolves.toBe(true);
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();

      const edit = { ...repeated, muteWaitTone: !repeated.muteWaitTone };
      await expect(service.enqueueFocusSessionSync(ownerUserId, edit)).resolves.toBe(true);
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledOnce();
      const successor = queuedFocusWrite();
      expect(successor.operationId).not.toBe(firstOperationId);
      expect(successor.payload.record.baseOperationId).toBe(firstOperationId);
      expect(successor.payload.record.snapshot).toEqual(edit);
    });

    it('binds a post-restart successor to the receipt on the restored Focus snapshot', async () => {
      const predecessorSnapshot = focusSnapshot('2026-12-25T11:21:42.000Z', { focusMode: true });
      const predecessor = persistedFocusAction({
        actionId: 'capture-mirror-id-must-not-be-used',
        operationId: firstOperationId,
        snapshot: predecessorSnapshot,
        baseUpdatedAt: baseRevision,
      });
      const restoreQueue = installPendingFocusQueue(() => []);
      try {
        service.init(makeCallbacks());
        mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(predecessor.operationId);
        service.seedFocusModeBaseline(ownerUserId, predecessorSnapshot);
        const successorSnapshot = focusSnapshot('2026-12-25T11:21:43.000Z');

        await expect(service.enqueueFocusSessionSync(ownerUserId, successorSnapshot)).resolves.toBe(true);

        const successor = queuedFocusWrite();
        expect(successor.operationId).toBeTypeOf('string');
        expect(successor.operationId).not.toBe(firstOperationId);
        expect(successor.payload.record.baseUpdatedAt).toBeUndefined();
        expect(successor.payload.record.baseOperationId).toBe(firstOperationId);
        expect(successor.payload.record.baseOperationId).not.toBe(predecessor.id);
        expect(successor.payload.record.snapshot).toBe(successorSnapshot);
        expect(predecessor.operationId).toBe(firstOperationId);
        expect(readPendingFocusQueue()).toEqual([]);
      } finally {
        restoreQueue();
      }
    });

    it('extends the restored snapshot operation instead of a different pending operation', async () => {
      const rootSnapshot = focusSnapshot('2026-12-25T11:21:42.000Z', { focusMode: true });
      const tailSnapshot = focusSnapshot('2026-12-25T11:21:43.000Z', { focusMode: true });
      const root = persistedFocusAction({
        actionId: 'capture-mirror-root',
        operationId: firstOperationId,
        snapshot: rootSnapshot,
        baseUpdatedAt: baseRevision,
      });
      const tail = persistedFocusAction({
        actionId: 'capture-mirror-tail',
        operationId: secondOperationId,
        snapshot: tailSnapshot,
        baseOperationId: firstOperationId,
      });
      const restoreQueue = installPendingFocusQueue(() => [root, tail]);
      try {
        service.init(makeCallbacks());
        mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(tail.operationId);
        service.seedFocusModeBaseline(ownerUserId, tailSnapshot);
        const successorSnapshot = focusSnapshot('2026-12-25T11:21:44.000Z');

        await expect(service.enqueueFocusSessionSync(ownerUserId, successorSnapshot)).resolves.toBe(true);

        const successor = queuedFocusWrite();
        expect(successor.payload.record.baseUpdatedAt).toBeUndefined();
        expect(successor.payload.record.baseOperationId).toBe(secondOperationId);
        expect(successor.payload.record.baseOperationId).not.toBe(root.operationId);
        expect(successor.payload.record.baseOperationId).not.toBe(tail.id);
        expect(readPendingFocusQueue()).toEqual([root, tail]);
      } finally {
        restoreQueue();
      }
    });

    it.each([
      'same-session queue exists without a restored receipt',
      'owner storage is not loaded',
      'predecessor is absent after restart',
      'pending owner differs',
      'pending session differs',
      'pending observation baseline differs',
      'pending savedAt is later than the successor',
    ] as const)('fails closed without binding when %s', async variant => {
      const successorSnapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      let pending: QueuedAction[] = [persistedFocusAction({
        actionId: 'capture-mirror-safe',
        operationId: firstOperationId,
        snapshot: focusSnapshot('2026-12-25T11:21:42.000Z', { focusMode: true }),
        baseUpdatedAt: baseRevision,
      })];
      let loadState: 'loading' | 'loaded' | 'unknown' = 'loaded';
      if (variant === 'owner storage is not loaded') loadState = 'loading';
      if (variant === 'predecessor is absent after restart') pending = [];
      if (variant === 'pending owner differs') {
        pending = [persistedFocusAction({
          actionId: 'capture-mirror-other-owner',
          operationId: firstOperationId,
          snapshot: focusSnapshot('2026-12-25T11:21:42.000Z', { focusMode: true }),
          baseUpdatedAt: baseRevision,
          ownerUserId: 'user-2',
        })];
      }
      if (variant === 'pending session differs') {
        pending = [persistedFocusAction({
          actionId: 'capture-mirror-other-session',
          operationId: firstOperationId,
          snapshot: focusSnapshot('2026-12-25T11:21:42.000Z', {
            focusMode: true,
            sessionId: 'focus-session-other',
          }),
          baseUpdatedAt: baseRevision,
          sessionId: 'focus-session-other',
        })];
      }
      if (variant === 'pending observation baseline differs') {
        pending = [persistedFocusAction({
          actionId: 'capture-mirror-other-base',
          operationId: firstOperationId,
          snapshot: focusSnapshot('2026-12-25T11:21:42.000Z', {
            focusMode: true,
            baseUpdatedAt: differentRevision,
          }),
          baseUpdatedAt: differentRevision,
        })];
      }
      if (variant === 'pending savedAt is later than the successor') {
        pending = [persistedFocusAction({
          actionId: 'capture-mirror-future',
          operationId: firstOperationId,
          snapshot: focusSnapshot('2026-12-25T11:21:44.000Z', { focusMode: true }),
          baseUpdatedAt: baseRevision,
        })];
      }
      const restoreQueue = installPendingFocusQueue(() => pending, loadState);
      try {
        service.init(makeCallbacks());

        await expect(service.enqueueFocusSessionSync(ownerUserId, successorSnapshot)).resolves.toBe(true);

        const successor = queuedFocusWrite();
        expect(successor.payload.record.baseUpdatedAt).toBe(baseRevision);
        expect(successor.payload.record.baseOperationId).toBeUndefined();
      } finally {
        restoreQueue();
      }
    });

    it('freezes the prepared predecessor binding in the journal before sending', async () => {
      const predecessorSnapshot = focusSnapshot('2026-12-25T11:21:42.000Z', { focusMode: true });
      const predecessor = persistedFocusAction({
        actionId: 'capture-mirror-predecessor',
        operationId: firstOperationId,
        snapshot: predecessorSnapshot,
        baseUpdatedAt: baseRevision,
      });
      const restoreQueue = installPendingFocusQueue(() => [predecessor]);
      try {
        service.init(makeCallbacks());
        mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(firstOperationId);
        service.seedFocusModeBaseline(ownerUserId, predecessorSnapshot);
        const closeSnapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
        const closeOperationId = '20000000-0000-4000-8000-000000000303';
        const expected = journalEntry(closeSnapshot, closeOperationId);
        mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([expected]);

        await expect(service.enqueuePersistedFocusClose(ownerUserId, closeSnapshot, expected)).resolves.toBe(true);

        expect(mockSnapshotPersistence.compareAndSwapFocusCloseJournal).toHaveBeenCalledWith(
          ownerUserId,
          expected,
          expect.objectContaining({
            operationId: closeOperationId,
            record: expect.objectContaining({
              baseUpdatedAt: undefined,
              baseOperationId: firstOperationId,
            }),
          }),
        );
        const queued = queuedFocusWrite();
        expect(queued.operationId).toBe(closeOperationId);
        expect(queued.payload.record.baseUpdatedAt).toBeUndefined();
        expect(queued.payload.record.baseOperationId).toBe(firstOperationId);
        expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
      } finally {
        restoreQueue();
      }
    });

    it('does not send when freezing the prepared journal record fails', async () => {
      const predecessorSnapshot = focusSnapshot('2026-12-25T11:21:42.000Z', { focusMode: true });
      const predecessor = persistedFocusAction({
        actionId: 'capture-mirror-predecessor-gate',
        operationId: firstOperationId,
        snapshot: predecessorSnapshot,
        baseUpdatedAt: baseRevision,
      });
      const restoreQueue = installPendingFocusQueue(() => [predecessor]);
      try {
        service.init(makeCallbacks());
        mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(firstOperationId);
        service.seedFocusModeBaseline(ownerUserId, predecessorSnapshot);
        const closeSnapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
        const expected = journalEntry(closeSnapshot, secondOperationId);
        mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([expected]);
        mockSnapshotPersistence.compareAndSwapFocusCloseJournal.mockResolvedValue(false);

        await expect(service.enqueuePersistedFocusClose(ownerUserId, closeSnapshot, expected)).resolves.toBe(false);

        expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      } finally {
        restoreQueue();
      }
    });

    it('recovers a journaled terminal close after restart with the exact prepared record', async () => {
      const closeSnapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const closeOperationId = '20000000-0000-4000-8000-000000000304';
      const prepared = journalEntry(closeSnapshot, closeOperationId, {
        baseUpdatedAt: undefined,
        baseOperationId: firstOperationId,
      });
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([prepared]);
      service.init(makeCallbacks());

      service.seedFocusModeBaseline(ownerUserId, closeSnapshot);
      await vi.advanceTimersByTimeAsync(0);

      await vi.waitFor(() => expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1));
      const queued = queuedFocusWrite();
      expect(queued.operationId).toBe(closeOperationId);
      expect(queued.payload.record).toEqual(prepared.record);
      const edited = { ...closeSnapshot, muteWaitTone: !closeSnapshot.muteWaitTone,
        savedAt: '2026-12-25T11:21:44.000Z' };
      await expect(service.enqueueFocusSessionSync(ownerUserId, edited)).resolves.toBe(true);
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenLastCalledWith(ownerUserId, expect.objectContaining({
        payload: expect.objectContaining({ record: expect.objectContaining({ baseOperationId: closeOperationId, snapshot: edited }) }),
      }));
      expect(mockSnapshotPersistence.clearFocusCloseJournal)
        .toHaveBeenCalledWith(ownerUserId, closeOperationId, prepared, 'queued');
    });

    it('recovers a frozen close after a prolonged queue storage outage without another edit', async () => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = journalEntry(snapshot, secondOperationId, {
        baseUpdatedAt: undefined,
        baseOperationId: firstOperationId,
      });
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockQueueBackup.readReloadWitness.mockResolvedValue({ status: 'error', reason: 'read-error' });
      service.init(makeCallbacks());
      service.seedFocusModeBaseline(ownerUserId, snapshot);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified',
        actionQueue: { status: 'verified-absent' },
        deadLetters: { status: 'verified-absent' },
        focusConflictArchive: null,
      });
      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
      expect(queuedFocusWrite()).toMatchObject({ operationId: journal.operationId, payload: { record: journal.record } });
      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenCalledWith(ownerUserId, journal.operationId, journal, 'queued');
    });

    it('uses the persisted predecessor binding when another tab updates the journal', async () => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const captured = journalEntry(snapshot, secondOperationId);
      const prepared = journalEntry(snapshot, secondOperationId, {
        baseUpdatedAt: undefined, baseOperationId: firstOperationId,
      });
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([captured]);
      mockSnapshotPersistence.readFocusCloseJournal.mockResolvedValue(prepared);
      service.init(makeCallbacks());
      service.seedFocusModeBaseline(ownerUserId, snapshot);
      await vi.advanceTimersByTimeAsync(0);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
      expect(queuedFocusWrite()).toMatchObject({ operationId: prepared.operationId, payload: { record: prepared.record } });
      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenCalledWith(ownerUserId, prepared.operationId, prepared, 'queued');
    });

    it.each([false, true])('retries journal retirement after verified conflict resolution (superseded: %s)', async superseded => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = journalEntry(snapshot, secondOperationId);
      const action = persistedFocusAction({
        actionId: 'focus-close-dead-letter', operationId: journal.operationId, snapshot, baseUpdatedAt: baseRevision,
      });
      action.payload = { record: journal.record, sourceUserId: ownerUserId };
      const item = { action, failedAt: snapshot.savedAt, reason: 'remote-newer' };
      const archive: FocusConflictArchiveRecord = {
        id: 'focus-conflict-archive:' + ownerUserId, kind: 'focus-conflict-archive', schemaVersion: 1, ownerUserId,
        archives: [{
          archiveId: 'verified-archive', ownerUserId, decision: 'keep-remote-preserve-local',
          identityKey: 'identity', actionDigest: 'action-digest', itemDigest: 'item-digest',
          archivedAt: snapshot.savedAt, item,
          remoteEvidence: { record: journal.record, readAt: snapshot.savedAt },
        }],
      };
      if (superseded) {
        archive.archives[0].item = { ...item, action: { ...action, operationId: firstOperationId } };
        archive.supersededAttempts = [{
          sourceActionId: action.id, sourceOperationId: journal.operationId,
          preservedAt: snapshot.savedAt, item, itemDigest: 'verified-superseded-digest',
        }];
      }
      const actionQueue = { status: 'verified-absent' } as const;
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified', actionQueue, deadLetters: { status: 'verified-present', items: [item] },
        focusConflictArchive: null,
      });
      service.init(makeCallbacks());
      service.seedFocusModeBaseline(ownerUserId, snapshot);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSnapshotPersistence.clearFocusCloseJournal).not.toHaveBeenCalled();

      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified', actionQueue, deadLetters: { status: 'verified-absent' }, focusConflictArchive: archive,
      });
      mockSnapshotPersistence.clearFocusCloseJournal.mockResolvedValueOnce(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenCalledTimes(2);
      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenLastCalledWith(ownerUserId, journal.operationId, journal, 'resolved');
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    });

    it.each(['exact', 'stale-pending', 'other-operation', 'other-payload'])('reconciles a dismissed close after restart (%s)', async match => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = journalEntry(snapshot, secondOperationId);
      const action = persistedFocusAction({
        actionId: 'dismissed-focus-close',
        operationId: match === 'other-operation' ? firstOperationId : journal.operationId,
        snapshot,
      });
      action.payload = { record: match === 'other-payload'
        ? { ...journal.record, updatedAt: '2026-12-25T11:21:44.000Z' } : journal.record, sourceUserId: ownerUserId };
      const item = { action, failedAt: snapshot.savedAt, reason: 'retry-limit' };
      const digest = getDeadLetterRecoveryDigest(ownerUserId, item);
      mockActionQueue.deadLetterQueue.mockReturnValue([item]);
      if (match === 'stale-pending') mockActionQueue.getActionsForEntity.mockReturnValue([action]);
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified', actionQueue: { status: 'verified-absent' }, deadLetters: { status: 'verified-absent' },
        focusConflictArchive: null, deadLetterRemovalEvidence: [digest],
      });
      service.init(makeCallbacks());
      service.seedFocusModeBaseline(ownerUserId, snapshot);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      if (match === 'exact' || match === 'stale-pending') {
        expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenCalledExactlyOnceWith(ownerUserId, journal.operationId, journal, 'resolved');
      } else {
        expect(mockSnapshotPersistence.clearFocusCloseJournal).not.toHaveBeenCalled();
      }
    });

    it.each([false, true])('retires an equivalent durable close despite a stale in-memory failed row (alternate operation: %s)', async alternate => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = journalEntry(snapshot, secondOperationId);
      const durable = persistedFocusAction({
        actionId: 'durable-terminal-action', operationId: alternate ? firstOperationId : journal.operationId, snapshot,
      });
      durable.payload = { record: journal.record, sourceUserId: ownerUserId };
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockActionQueue.deadLetterQueue.mockReturnValue([{ action: durable }]);
      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified', actionQueue: { status: 'verified-present', items: [durable] },
        deadLetters: { status: 'verified-absent' }, focusConflictArchive: null,
      });
      service.init(makeCallbacks());
      service.seedFocusModeBaseline(ownerUserId, snapshot);
      await vi.advanceTimersByTimeAsync(0);

      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenCalledExactlyOnceWith(ownerUserId, journal.operationId, journal, 'queued');
    });

    it.each(['queued', 'dead-letter'])('leaves a restored terminal operation to journal recovery (%s)', async disposition => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = { ...journalEntry(snapshot, secondOperationId), terminalEditPhase: 'prepared' as const };
      const action = persistedFocusAction({ actionId: 'prior-terminal-action', operationId: journal.operationId, snapshot });
      action.payload = { record: journal.record, sourceUserId: ownerUserId };
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified', focusConflictArchive: null,
        actionQueue: disposition === 'queued' ? { status: 'verified-present', items: [action] } : { status: 'verified-absent' },
        deadLetters: disposition === 'dead-letter'
          ? { status: 'verified-present', items: [{ action, failedAt: snapshot.savedAt, reason: 'remote-newer' }] }
          : { status: 'verified-absent' },
      });
      service.init(makeCallbacks());
      service.seedFocusModeBaseline(ownerUserId, snapshot);
      service.scheduleCloudPush(ownerUserId, snapshot);
      await vi.advanceTimersByTimeAsync(SYNC_CONFIG.DEBOUNCE_DELAY + 2_000);
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenCalledTimes(disposition === 'queued' ? 1 : 0);
    });

    it.each(['settled', 'unverified'])('does not regenerate a journal retired in another tab (%s)', async outcome => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = journalEntry(snapshot, secondOperationId);
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockSnapshotPersistence.readFocusCloseJournal.mockResolvedValue(null);
      if (outcome === 'settled') mockSnapshotPersistence.readFocusCloseSettlement.mockResolvedValue(journal);
      service.init(makeCallbacks());
      service.seedFocusModeBaseline(ownerUserId, snapshot);
      service.scheduleCloudPush(ownerUserId, snapshot);
      await vi.advanceTimersByTimeAsync(180_000);

      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      expect(mockSnapshotPersistence.settleCoveredTerminalPush).toHaveBeenCalledTimes(outcome === 'settled' ? 1 : 0);
    });

    it.each(['same-owner', 'owner-changed'])('resumes the latest terminal edit after a delayed dismissal (%s)', async mode => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = journalEntry(snapshot, secondOperationId);
      const action = persistedFocusAction({ actionId: 'old-close', operationId: journal.operationId, snapshot });
      action.payload = { record: journal.record, sourceUserId: ownerUserId };
      const item = { action, failedAt: snapshot.savedAt, reason: 'retry-limit' };
      const actionQueue = { status: 'verified-absent' } as const;
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified', actionQueue, focusConflictArchive: null,
        deadLetters: { status: 'verified-present', items: [item] },
      });
      let owner = ownerUserId;
      service.init(makeCallbacks({ getCurrentSnapshotUserId: () => owner }));
      service.seedFocusModeBaseline(ownerUserId, snapshot);
      service.scheduleCloudPush(ownerUserId, { ...snapshot, muteWaitTone: true });
      await vi.advanceTimersByTimeAsync(SYNC_CONFIG.DEBOUNCE_DELAY + 10_000);
      const latest = { ...snapshot, muteWaitTone: true, isDockExpanded: !snapshot.isDockExpanded,
        savedAt: '2026-12-25T11:22:05.000Z' };
      service.scheduleCloudPush(ownerUserId, latest);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      expect(mockSnapshotPersistence.clearFocusCloseJournal).not.toHaveBeenCalled();

      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified', actionQueue, focusConflictArchive: null,
        deadLetters: { status: 'verified-absent' }, deadLetterRemovalEvidence: [getDeadLetterRecoveryDigest(ownerUserId, item)],
      });
      if (mode === 'owner-changed') {
        mockSnapshotPersistence.clearFocusCloseJournal.mockImplementationOnce(async () => {
          owner = 'user-2';
          service.cancelTimers();
          return true;
        });
      }
      await vi.advanceTimersByTimeAsync(180_000);
      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenCalledWith(ownerUserId, journal.operationId, journal, 'resolved');
      if (mode === 'owner-changed') {
        expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      } else {
        expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
        expect(queuedFocusWrite().payload.record.snapshot).toEqual(latest);
      }
    });

    it('uses the saved predecessor after restart before the first close enqueue', async () => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = { ...journalEntry(snapshot, secondOperationId), predecessorOperationId: firstOperationId };
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      service.init(makeCallbacks());

      service.seedFocusModeBaseline(ownerUserId, snapshot);
      await vi.advanceTimersByTimeAsync(0);

      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
      expect(queuedFocusWrite().payload.record.baseOperationId).toBe(firstOperationId);
      expect(queuedFocusWrite().payload.record.baseUpdatedAt).toBeUndefined();
    });

    it('prefers a newer committed queue tail and retries journal cleanup without resending', async () => {
      const previous = focusSnapshot('2026-12-25T11:21:42.000Z', { focusMode: true });
      const newerOperationId = '20000000-0000-4000-8000-000000000309';
      service.init(makeCallbacks());
      mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(newerOperationId);
      service.seedFocusModeBaseline(ownerUserId, previous);
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const original = journalEntry(snapshot, secondOperationId);
      const stored = { ...original, predecessorOperationId: firstOperationId };
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([stored]);
      mockSnapshotPersistence.compareAndSwapFocusCloseJournal.mockImplementationOnce(
        async (_owner, _expected, prepared) => {
          mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([prepared]);
          return true;
        },
      );
      mockSnapshotPersistence.clearFocusCloseJournal.mockResolvedValue(false);

      await expect(service.enqueuePersistedFocusClose(ownerUserId, snapshot, original)).resolves.toBe(true);
      const queued = queuedFocusWrite();
      expect(queued.payload.record.baseOperationId).toBe(newerOperationId);
      const durable = persistedFocusAction({
        actionId: 'pending-close-cleanup', operationId: secondOperationId, snapshot, baseOperationId: newerOperationId,
      });
      durable.payload = { ...queued.payload, sourceUserId: ownerUserId };
      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified',
        actionQueue: { status: 'verified-present', items: [durable] },
        deadLetters: { status: 'verified-absent' },
        focusConflictArchive: null,
      });
      const initialClearAttempts = mockSnapshotPersistence.clearFocusCloseJournal.mock.calls.length;
      mockSnapshotPersistence.clearFocusCloseJournal.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenCalledTimes(initialClearAttempts + 1);
      expect(mockSnapshotPersistence.clearFocusCloseJournal).toHaveBeenLastCalledWith(
        ownerUserId, secondOperationId, { ...stored, record: queued.payload.record }, 'queued',
      );
      expect(mockActionQueue.enqueueDurablyForOwner).toHaveBeenCalledTimes(1);
    });

    it('does not synthesize a new close operation from an unjournaled terminal snapshot', async () => {
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([]);
      service.init(makeCallbacks());

      service.seedFocusModeBaseline(ownerUserId, focusSnapshot('2026-12-25T11:21:43.000Z'));
      await vi.advanceTimersByTimeAsync(1_000);

      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
    });

    it('replays a prepared terminal edit against its frozen base after restart', async () => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const prepared = { ...journalEntry(snapshot, secondOperationId), terminalEditPhase: 'prepared' as const };
      mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(firstOperationId);
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([prepared]);
      service.init(makeCallbacks());
      service.seedFocusModeBaseline(ownerUserId, { ...snapshot, focusMode: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(queuedFocusWrite()).toMatchObject({ operationId: secondOperationId, payload: { record: prepared.record } });
    });

    it('deduplicates restored terminal snapshots across timestamp and base changes while keeping Dock edits', async () => {
      const restored = focusSnapshot('2026-12-25T11:21:43.000Z');
      service.init(makeCallbacks());
      mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(firstOperationId);
      service.seedFocusModeBaseline(ownerUserId, restored);
      const refreshed = { ...restored, savedAt: '2026-12-25T11:21:44.000Z',
        session: { ...restored.session, focusSessionBaseUpdatedAt: null } };
      service.scheduleCloudPush(ownerUserId, refreshed);
      await vi.advanceTimersByTimeAsync(SYNC_CONFIG.DEBOUNCE_DELAY);
      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      const edited = { ...refreshed, muteWaitTone: !refreshed.muteWaitTone };
      service.scheduleCloudPush(ownerUserId, edited);
      await vi.advanceTimersByTimeAsync(SYNC_CONFIG.DEBOUNCE_DELAY);
      expect(queuedFocusWrite().payload.record.snapshot).toEqual(edited);
    });

    it('checks the shared settlement before honoring an older tab baseline', async () => {
      const old = focusSnapshot('2026-12-25T11:21:43.000Z');
      const editB = { ...old, savedAt: '2026-12-25T11:21:44.000Z', muteWaitTone: !old.muteWaitTone };
      const revert = { ...old, savedAt: '2026-12-25T11:21:45.000Z' };
      service.init(makeCallbacks());
      mockSnapshotPersistence.getRestoredQueueOperation.mockReturnValueOnce(firstOperationId);
      service.seedFocusModeBaseline(ownerUserId, old);
      mockSnapshotPersistence.settleCoveredTerminalPush.mockImplementation(async (_owner, snapshot, fallback) => {
        expect(fallback).toEqual(old);
        return snapshot.muteWaitTone === editB.muteWaitTone;
      });

      service.scheduleCloudPush(ownerUserId, revert);
      await vi.advanceTimersByTimeAsync(SYNC_CONFIG.DEBOUNCE_DELAY);

      expect(mockSnapshotPersistence.settleCoveredTerminalPush).toHaveBeenCalled();
      expect(queuedFocusWrite().payload.record.snapshot).toEqual(revert);
    });

    it('keeps restored Dock changes eligible for sync when only the local snapshot was committed', async () => {
      const restored = { ...focusSnapshot('2026-12-25T11:21:43.000Z'), muteWaitTone: true };
      service.init(makeCallbacks());
      service.seedFocusModeBaseline(ownerUserId, restored);
      service.scheduleCloudPush(ownerUserId, { ...restored, savedAt: '2026-12-25T11:21:44.000Z' });
      await vi.advanceTimersByTimeAsync(SYNC_CONFIG.DEBOUNCE_DELAY);
      expect(queuedFocusWrite().payload.record.snapshot.muteWaitTone).toBe(true);
    });

    it('does not send a frozen close if another tab has changed its journal since startup', async () => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = journalEntry(snapshot, secondOperationId, {
        baseUpdatedAt: undefined,
        baseOperationId: firstOperationId,
      });
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockSnapshotPersistence.compareAndSwapFocusCloseJournal.mockResolvedValue(false);
      service.init(makeCallbacks());

      service.seedFocusModeBaseline(ownerUserId, snapshot);
      await vi.advanceTimersByTimeAsync(0);

      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      expect(mockSnapshotPersistence.clearFocusCloseJournal).not.toHaveBeenCalled();
    });

    it('does not retire a journal when the queued operation ID is bound to a different close payload', async () => {
      const snapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = journalEntry(snapshot, secondOperationId, { baseUpdatedAt: baseRevision });
      const divergent = persistedFocusAction({
        actionId: 'divergent-close',
        operationId: secondOperationId,
        snapshot,
        baseUpdatedAt: differentRevision,
      });
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockActionQueue.getActionsForEntity.mockReturnValue([divergent]);
      service.init(makeCallbacks());

      service.seedFocusModeBaseline(ownerUserId, snapshot);
      await vi.advanceTimersByTimeAsync(0);

      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      expect(mockSnapshotPersistence.clearFocusCloseJournal).not.toHaveBeenCalled();
    });

    it('does not replay when a durable action already carries the same terminal state under another operation', async () => {
      const closeSnapshot = focusSnapshot('2026-12-25T11:21:43.000Z');
      const journal = journalEntry(
        closeSnapshot,
        '20000000-0000-4000-8000-000000000305',
        { baseUpdatedAt: undefined, baseOperationId: firstOperationId },
      );
      const durable = persistedFocusAction({
        actionId: 'capture-mirror-different-terminal-operation',
        operationId: secondOperationId,
        snapshot: closeSnapshot,
        baseUpdatedAt: undefined,
        baseOperationId: firstOperationId,
      });
      mockSnapshotPersistence.getFocusCloseJournals.mockReturnValue([journal]);
      mockQueueBackup.readReloadWitness.mockResolvedValue({
        status: 'verified',
        actionQueue: { status: 'verified-present', items: [durable] },
        deadLetters: { status: 'verified-absent' },
        focusConflictArchive: null,
      });
      service.init(makeCallbacks());

      service.seedFocusModeBaseline(ownerUserId, closeSnapshot);
      await vi.advanceTimersByTimeAsync(0);

      expect(mockActionQueue.enqueueDurablyForOwner).not.toHaveBeenCalled();
      expect(mockSnapshotPersistence.clearFocusCloseJournal).not.toHaveBeenCalled();
    });
  });

  registerDockCloudSyncEnqueueSpecs({
    getService: () => service,
    makeCallbacks,
    makeSnapshot,
    mockActionQueue,
  });
});
