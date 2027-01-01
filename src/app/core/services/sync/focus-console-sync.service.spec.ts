import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FocusConsoleSyncService } from './focus-console-sync.service';
import {
  FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER,
  createFocusReplayIdentityConflictEvidence,
  readFocusReplayIdentityConflictEvidence,
} from '../../../../services/focus-replay-identity-conflict.helpers';
import { SupabaseClientService } from '../../../../services/supabase-client.service';
import { AuthService } from '../../../../services/auth.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { SessionManagerService } from './session-manager.service';
import { SyncRpcClientService } from '../../../../services/sync-rpc-client.service';
import { DataSafetyAuditPersistence } from '../../../../services/data-safety-audit-persistence';
import {
  SessionRuntimeResetRegistry,
  type SessionRuntimeResetReason,
} from '../../../../services/session-runtime-reset.service';
import {
  ensureBrowserNetworkSuspensionTracking,
  resetBrowserNetworkSuspensionTrackingForTests,
} from '../../../../utils/browser-network-suspension';
import { registerFocusConsoleRoutineSyncSpecs } from './focus-console-sync.service.spec-helpers';

describe('FocusConsoleSyncService', () => {
  let service: FocusConsoleSyncService;
  let sessionResetCallback: ((reason: SessionRuntimeResetReason) => void) | null;
  const mockClient = {
    from: vi.fn(),
    rpc: vi.fn(),
  };

  const mockSupabaseClientService = {
    isConfigured: true,
    client: vi.fn(() => mockClient),
  };

  const mockAuthService = {
    currentUserId: vi.fn(() => 'user-1'),
    sessionInitialized: vi.fn(() => true),
    authState: vi.fn(() => ({ isCheckingSession: false })),
    runtimeState: vi.fn(() => 'ready'),
    peekPersistedSessionIdentity: vi.fn(() => ({ userId: 'user-1' })),
  };

  const mockSessionManager = {
    isSessionExpiredError: vi.fn(() => false),
    tryRefreshSessionWithSession: vi.fn().mockResolvedValue({ refreshed: false }),
  };

  const mockSyncRpc = {
    checkProtocol: vi.fn().mockResolvedValue(null),
    isFeatureEnabled: vi.fn(() => true),
    isClientRejected: vi.fn(() => false),
    upsertFocusSession: vi.fn().mockResolvedValue({
      status: 'applied',
      raw: {},
    }),
    upsertRoutineTask: vi.fn().mockResolvedValue({
      status: 'applied',
      raw: {},
    }),
    incrementRoutineCompletion: vi.fn().mockResolvedValue({
      status: 'applied',
      raw: {},
    }),
  };

  const mockLoggerCategory = {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  };

  const mockLogger = {
    category: vi.fn(() => mockLoggerCategory),
  };
  const captureExpectedState = vi.fn();

  const mockSessionRuntimeReset = {
    register: vi.fn((_owner: string, reset: (reason: SessionRuntimeResetReason) => void) => {
      sessionResetCallback = reset;
      return vi.fn();
    }),
    resetAll: vi.fn((reason: SessionRuntimeResetReason) => sessionResetCallback?.(reason)),
  };

  const setVisibilityState = (state: DocumentVisibilityState): void => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: state,
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    captureExpectedState.mockReset();
    sessionResetCallback = null;
    mockClient.from.mockReset();
    mockClient.rpc.mockReset();
    mockSupabaseClientService.client.mockClear();
    mockSupabaseClientService.isConfigured = true;
    mockAuthService.currentUserId.mockClear();
    mockAuthService.sessionInitialized.mockClear();
    mockAuthService.authState.mockClear();
    mockAuthService.runtimeState.mockClear();
    mockAuthService.peekPersistedSessionIdentity.mockClear();
    mockAuthService.currentUserId.mockReturnValue('user-1');
    mockAuthService.sessionInitialized.mockReturnValue(true);
    mockAuthService.authState.mockReturnValue({ isCheckingSession: false });
    mockAuthService.runtimeState.mockReturnValue('ready');
    mockAuthService.peekPersistedSessionIdentity.mockReturnValue({ userId: 'user-1' });
    mockSessionManager.isSessionExpiredError.mockClear();
    mockSessionManager.tryRefreshSessionWithSession.mockClear();
    mockSyncRpc.checkProtocol.mockReset();
    mockSyncRpc.checkProtocol.mockResolvedValue(null);
    mockSyncRpc.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpc.isClientRejected.mockReturnValue(false);
    mockSyncRpc.upsertFocusSession.mockResolvedValue({
      status: 'applied',
      raw: {},
    });
    mockSyncRpc.upsertRoutineTask.mockResolvedValue({
      status: 'applied',
      raw: {},
    });
    mockSyncRpc.incrementRoutineCompletion.mockResolvedValue({
      status: 'applied',
      raw: {},
    });
    new DataSafetyAuditPersistence().save('user-1', { replayLog: [], lastWriteExplain: null });
    resetBrowserNetworkSuspensionTrackingForTests();
    ensureBrowserNetworkSuspensionTracking();
    setVisibilityState('visible');

    TestBed.configureTestingModule({
      providers: [
        FocusConsoleSyncService,
        { provide: SupabaseClientService, useValue: mockSupabaseClientService },
        { provide: AuthService, useValue: mockAuthService },
        { provide: SessionManagerService, useValue: mockSessionManager },
        { provide: LoggerService, useValue: mockLogger },
        { provide: SentryLazyLoaderService, useValue: { captureExpectedState } },
        { provide: SyncRpcClientService, useValue: mockSyncRpc },
        { provide: SessionRuntimeResetRegistry, useValue: mockSessionRuntimeReset },
      ],
    });

    service = TestBed.inject(FocusConsoleSyncService);
  });

  afterEach(() => {
    resetBrowserNetworkSuspensionTrackingForTests();
    setVisibilityState('visible');
  });

  it('readFocusSessionById must read the exact owner/session pair for conflict review', async () => {
    const row = {
      id: 'session-review', user_id: 'user-1', started_at: '2026-03-03T00:00:00.000Z',
      ended_at: null, updated_at: '2026-03-03T01:00:00.000Z',
      session_state: { version: 7, savedAt: '2026-03-03T01:00:00.000Z', entries: [], focusMode: true,
        isDockExpanded: true, muteWaitTone: false, session: {}, dailySlots: [], suspendChainRootTaskId: null,
        suspendRecommendationLocked: false, pendingDecision: null, dailyResetDate: '2026-03-03' },
    };
    const maybeSingle = vi.fn().mockResolvedValue({ data: row, error: null });
    const eqSession = vi.fn(() => ({ maybeSingle }));
    const eqOwner = vi.fn(() => ({ eq: eqSession }));
    const select = vi.fn(() => ({ eq: eqOwner }));
    mockClient.from.mockReturnValue({ select });

    const result = await service.readFocusSessionById('user-1', 'session-review');

    expect(mockClient.from).toHaveBeenCalledWith('focus_sessions');
    expect(select).toHaveBeenCalledWith('id,user_id,started_at,ended_at,session_state,updated_at');
    expect(eqOwner).toHaveBeenCalledWith('user_id', 'user-1');
    expect(eqSession).toHaveBeenCalledWith('id', 'session-review');
    expect(result).toMatchObject({ ok: true, value: { id: 'session-review', userId: 'user-1', snapshot: row.session_state } });
  });

  it('readFocusSessionById never queries for a foreign current owner', async () => {
    mockAuthService.currentUserId.mockReturnValue('user-2');
    mockAuthService.peekPersistedSessionIdentity.mockReturnValue({ userId: 'user-2' });

    const result = await service.readFocusSessionById('user-1', 'session-review');

    expect(result).toEqual({ ok: true, value: null });
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('loadFocusSession should use updated_at desc + limit(1) for LWW latest snapshot', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'session-1',
        user_id: 'user-1',
        started_at: '2026-03-03T00:00:00.000Z',
        ended_at: null,
        updated_at: '2026-03-03T01:00:00.000Z',
        session_state: {
          version: 6,
          savedAt: '2026-03-03T01:00:00.000Z',
          entries: [
            {
              taskId: 'dock-created',
              sourceProjectId: null,
            },
          ],
        },
      },
      error: null,
    });
    const limit = vi.fn(() => ({ maybeSingle }));
    const order = vi.fn(() => ({ limit }));
    const eq = vi.fn(() => ({ order }));
    const select = vi.fn(() => ({ eq }));
    mockClient.from.mockReturnValue({ select });

    const result = await service.loadFocusSession('user-1');

    expect(result.ok).toBe(true);
    expect(order).toHaveBeenCalledWith('updated_at', { ascending: false });
    expect(limit).toHaveBeenCalledWith(1);
    if (result.ok) {
      expect((result.value as { entries?: Array<{ sourceProjectId: string | null }> } | null)?.entries?.[0]?.sourceProjectId)
        .toBeNull();
    }
  });

  it('filters by the exact server revision for a foreground incremental read', async () => {
    const revision = '2026-03-03T01:00:00.123456+00:00';
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const limit = vi.fn(() => ({ maybeSingle }));
    const order = vi.fn(() => ({ limit }));
    const gt = vi.fn(() => ({ order }));
    const eq = vi.fn(() => ({ gt, order }));
    const select = vi.fn(() => ({ eq }));
    mockClient.from.mockReturnValue({ select });

    await expect(service.loadFocusSession('user-1', '2026-03-03T01:00:00Z', revision))
      .resolves.toMatchObject({ ok: true, value: null });
    expect(eq).toHaveBeenCalledExactlyOnceWith('user_id', 'user-1');
    expect(gt).toHaveBeenCalledExactlyOnceWith('updated_at', revision);
    expect(limit).toHaveBeenCalledExactlyOnceWith(1);
    expect(maybeSingle).toHaveBeenCalledOnce();
  });

  it('scopes foreground Focus polling to the requested session as well as the owner', async () => {
    const revision = '2026-03-03T01:00:00.123456+00:00';
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const limit = vi.fn(() => ({ maybeSingle }));
    const order = vi.fn(() => ({ limit }));
    const gt = vi.fn(() => ({ order }));
    const eqSession = vi.fn(() => ({ gt }));
    const eqOwner = vi.fn(() => ({ eq: eqSession }));
    mockClient.from.mockReturnValue({ select: vi.fn(() => ({ eq: eqOwner })) });

    await expect(service.loadFocusSession('user-1', undefined, revision, 'selected-session'))
      .resolves.toEqual({ ok: true, value: null });
    expect(eqOwner).toHaveBeenCalledExactlyOnceWith('user_id', 'user-1');
    expect(eqSession).toHaveBeenCalledExactlyOnceWith('id', 'selected-session');
    expect(gt).toHaveBeenCalledExactlyOnceWith('updated_at', revision);
  });

  it('deduplicates only requests for the same owner, session and revision', async () => {
    const revision = '2026-03-03T01:00:00Z';
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const gt = vi.fn(() => ({ order: () => ({ limit: () => ({ maybeSingle }) }) }));
    const eqSession = vi.fn(() => ({ gt }));
    const eqOwner = vi.fn(() => ({ eq: eqSession }));
    mockClient.from.mockReturnValue({ select: () => ({ eq: eqOwner }) });

    await Promise.all([
      service.loadFocusSession('user-1', undefined, revision, 'session-a'),
      service.loadFocusSession('user-1', undefined, revision, 'session-b'),
      service.loadFocusSession('user-1', undefined, revision, 'session-a'),
    ]);

    expect(eqSession.mock.calls).toEqual([['id', 'session-a'], ['id', 'session-b']]);
    expect(maybeSingle).toHaveBeenCalledTimes(2);
  });

  it('loadFocusSession should reuse inflight request even when debug logger fails', async () => {
    let resolveMaybeSingle!: (value: {
      data: null;
      error: null;
    }) => void;
    const maybeSingle = vi.fn(() => new Promise<{ data: null; error: null }>(resolve => {
      resolveMaybeSingle = resolve;
    }));
    const limit = vi.fn(() => ({ maybeSingle }));
    const order = vi.fn(() => ({ limit }));
    const eq = vi.fn(() => ({ order }));
    const select = vi.fn(() => ({ eq }));
    mockClient.from.mockReturnValue({ select });

    const first = service.loadFocusSession('user-1');
    mockLoggerCategory.debug.mockImplementationOnce(() => {
      throw new Error('debug sink failed');
    });
    const second = service.loadFocusSession('user-1');

    resolveMaybeSingle({ data: null, error: null });

    await expect(first).resolves.toEqual({ ok: true, value: null });
    await expect(second).resolves.toEqual({ ok: true, value: null });
    expect(maybeSingle).toHaveBeenCalledTimes(1);
  });

  it('loadFocusSession should not reuse an inflight result across different LWW baselines', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({
      data: {
        id: 'session-lww',
        user_id: 'user-1',
        started_at: '2026-03-03T00:00:00.000Z',
        ended_at: null,
        updated_at: '2026-03-03T10:00:00.000Z',
        session_state: { version: 6, entries: [], savedAt: '2026-03-03T10:00:00.000Z' },
      },
      error: null,
    });
    const limit = vi.fn(() => ({ maybeSingle }));
    const order = vi.fn(() => ({ limit }));
    const eq = vi.fn(() => ({ order }));
    const select = vi.fn(() => ({ eq }));
    mockClient.from.mockReturnValue({ select });

    const [olderBaseline, newerBaseline] = await Promise.all([
      service.loadFocusSession('user-1', '2026-03-03T09:00:00.000Z'),
      service.loadFocusSession('user-1', '2026-03-03T11:00:00.000Z'),
    ]);

    expect(olderBaseline.ok && olderBaseline.value).not.toBeNull();
    expect(newerBaseline).toEqual({ ok: true, value: null });
    expect(maybeSingle).toHaveBeenCalledTimes(2);
  });

  it('loadFocusSession should discard a remote result after the session owner changes', async () => {
    let resolveMaybeSingle!: (value: {
      data: {
        id: string;
        user_id: string;
        started_at: string;
        ended_at: null;
        updated_at: string;
        session_state: { version: number; entries: never[] };
      };
      error: null;
    }) => void;
    const maybeSingle = vi.fn(() => new Promise<{
      data: {
        id: string;
        user_id: string;
        started_at: string;
        ended_at: null;
        updated_at: string;
        session_state: { version: number; entries: never[] };
      };
      error: null;
    }>(resolve => {
      resolveMaybeSingle = resolve;
    }));
    const limit = vi.fn(() => ({ maybeSingle }));
    const order = vi.fn(() => ({ limit }));
    const eq = vi.fn(() => ({ order }));
    const select = vi.fn(() => ({ eq }));
    mockClient.from.mockReturnValue({ select });

    const pending = service.loadFocusSession('user-1');
    mockAuthService.currentUserId.mockReturnValue('user-2');
    resolveMaybeSingle({
      data: {
        id: 'session-old-owner',
        user_id: 'user-1',
        started_at: '2026-03-03T00:00:00.000Z',
        ended_at: null,
        updated_at: '2026-03-03T10:00:00.000Z',
        session_state: { version: 6, entries: [] },
      },
      error: null,
    });

    await expect(pending).resolves.toEqual({ ok: true, value: null });
  });

  it('loadFocusSession should preserve a newer same-user inflight request after session reset', async () => {
    type QueryResult = { data: null; error: null };
    let resolveOld!: (value: QueryResult) => void;
    let resolveNew!: (value: QueryResult) => void;
    const maybeSingle = vi.fn()
      .mockImplementationOnce(() => new Promise<QueryResult>(resolve => {
        resolveOld = resolve;
      }))
      .mockImplementationOnce(() => new Promise<QueryResult>(resolve => {
        resolveNew = resolve;
      }));
    const limit = vi.fn(() => ({ maybeSingle }));
    const order = vi.fn(() => ({ limit }));
    const eq = vi.fn(() => ({ order }));
    const select = vi.fn(() => ({ eq }));
    mockClient.from.mockReturnValue({ select });

    const oldRequest = service.loadFocusSession('user-1');
    mockSessionRuntimeReset.resetAll('owner-change');
    const newRequest = service.loadFocusSession('user-1');
    expect(maybeSingle).toHaveBeenCalledTimes(2);

    resolveOld({ data: null, error: null });
    await expect(oldRequest).resolves.toEqual({ ok: true, value: null });

    const reusedNewRequest = service.loadFocusSession('user-1');
    expect(maybeSingle).toHaveBeenCalledTimes(2);
    resolveNew({ data: null, error: null });

    await expect(newRequest).resolves.toEqual({ ok: true, value: null });
    await expect(reusedNewRequest).resolves.toEqual({ ok: true, value: null });
  });

  it('listRoutineTasks should discard rows after the session owner changes', async () => {
    let resolveLimit!: (value: {
      data: Array<{
        id: string;
        user_id: string;
        title: string;
        max_times_per_day: number;
        is_enabled: boolean;
        updated_at: string;
      }>;
      error: null;
    }) => void;
    const limit = vi.fn(() => new Promise<{
      data: Array<{
        id: string;
        user_id: string;
        title: string;
        max_times_per_day: number;
        is_enabled: boolean;
        updated_at: string;
      }>;
      error: null;
    }>(resolve => {
      resolveLimit = resolve;
    }));
    const query = {
      select: vi.fn(() => query),
      eq: vi.fn(() => query),
      order: vi.fn(() => query),
      limit,
    };
    mockClient.from.mockReturnValue(query);

    const pending = service.listRoutineTasks('user-1');
    mockAuthService.currentUserId.mockReturnValue('user-2');
    resolveLimit({
      data: [{
        id: 'routine-old-owner',
        user_id: 'user-1',
        title: 'Old owner routine',
        max_times_per_day: 1,
        is_enabled: true,
        updated_at: '2026-03-03T10:00:00.000Z',
      }],
      error: null,
    });

    await expect(pending).resolves.toEqual({ ok: true, value: [] });
  });

  it('saveFocusSession should reject missing operationId before legacy REST write', async () => {
    const result = await service.saveFocusSession({
      id: 'session-1',
      userId: 'user-1',
      startedAt: '2026-03-03T00:00:00.000Z',
      endedAt: null,
      updatedAt: '2026-03-03T01:00:00.000Z',
      snapshot: {
        version: 6,
        entries: [],
        focusMode: true,
        isDockExpanded: true,
        muteWaitTone: false,
        session: {
          firstDragIntervened: true,
          focusBlurOn: true,
          focusScrimOn: true,
          mainTaskId: null,
          comboSelectIds: [],
          backupIds: [],
        },
        dailySlots: [],
        suspendChainRootTaskId: null,
        suspendRecommendationLocked: false,
        pendingDecision: null,
        lastRuleDecision: null,
        dailyResetDate: '2026-03-03',
        savedAt: '2026-03-03T01:00:00.000Z',
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('FOCUS_CONSOLE_SAVE_FAILED');
      expect(result.error.details?.['reason']).toBe('missing-operation-id');
    }
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('saveFocusSession should return deferred failure when warning logger fails', async () => {
    mockLoggerCategory.warn.mockImplementationOnce(() => {
      throw new Error('warn sink failed');
    });

    await expect(service.saveFocusSession({
      id: 'session-logger-failure',
      userId: 'user-1',
      startedAt: '2026-03-03T00:00:00.000Z',
      endedAt: null,
      updatedAt: '2026-03-03T01:00:00.000Z',
      snapshot: {
        version: 6,
        entries: [],
        focusMode: true,
        isDockExpanded: true,
        muteWaitTone: false,
        session: {
          firstDragIntervened: true,
          focusBlurOn: true,
          focusScrimOn: true,
          mainTaskId: null,
          comboSelectIds: [],
          backupIds: [],
        },
        dailySlots: [],
        suspendChainRootTaskId: null,
        suspendRecommendationLocked: false,
        pendingDecision: null,
        lastRuleDecision: null,
        dailyResetDate: '2026-03-03',
        savedAt: '2026-03-03T01:00:00.000Z',
      },
    })).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'FOCUS_CONSOLE_SAVE_FAILED',
        details: {
          reason: 'missing-operation-id',
        },
      },
    });
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('saveFocusSession should not run legacy freshness/read path when operationId is missing', async () => {
    const result = await service.saveFocusSession({
      id: 'session-1',
      userId: 'user-1',
      startedAt: '2026-03-03T00:00:00.000Z',
      endedAt: null,
      updatedAt: '2026-03-03T01:00:00.000Z',
      snapshot: {
        version: 7,
        entries: [],
        focusMode: true,
        isDockExpanded: true,
        muteWaitTone: false,
        session: {
          firstDragIntervened: true,
          focusBlurOn: true,
          focusScrimOn: true,
          mainTaskId: 'A',
          comboSelectIds: ['B', 'C', 'D'],
          backupIds: [],
        },
        dailySlots: [],
        suspendChainRootTaskId: null,
        suspendRecommendationLocked: false,
        pendingDecision: null,
        lastRuleDecision: null,
        dailyResetDate: '2026-03-03',
        savedAt: '2026-03-03T01:00:00.000Z',
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('missing-operation-id');
    }
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('primes the protocol before replaying a focus session when the RPC flag starts disabled', async () => {
    mockSyncRpc.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpc.checkProtocol.mockImplementation(async () => {
      mockSyncRpc.isFeatureEnabled.mockReturnValue(true);
      return { minProtocolVersion: 1, deploymentEpoch: 0 };
    });
    const record = { id: 'session-probe', userId: 'user-1', startedAt: '2026-03-03T00:00:00Z',
      endedAt: null, updatedAt: '2026-03-03T01:00:00Z', snapshot: {} };
    const result = await service.saveFocusSession(record as never, 'op-probe');
    expect(result.ok).toBe(true);
    expect(mockSyncRpc.checkProtocol).toHaveBeenCalledOnce();
    expect(mockSyncRpc.upsertFocusSession).toHaveBeenCalledWith({ operationId: 'op-probe', record });
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('does not write a focus session if replay ownership expires during protocol probing', async () => {
    let current = true;
    mockSyncRpc.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpc.checkProtocol.mockImplementation(async () => {
      current = false;
      mockSyncRpc.isFeatureEnabled.mockReturnValue(true);
      return { minProtocolVersion: 1, deploymentEpoch: 0 };
    });
    const controller = new AbortController();
    const result = await service.saveFocusSession({ userId: 'user-1' } as never, 'op-stale',
      { leaseSignal: controller.signal, isCurrent: () => current });
    expect(result.ok).toBe(false);
    expect(mockSyncRpc.checkProtocol).toHaveBeenCalledOnce();
    expect(mockSyncRpc.upsertFocusSession).not.toHaveBeenCalled();
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'rejected', 'owner-change'] as const)(
    'preserves a queued focus save without remote write after a %s protocol probe', async outcome => {
      mockSyncRpc.isFeatureEnabled.mockReturnValue(false);
      mockSyncRpc.checkProtocol.mockImplementation(async () => {
        if (outcome === 'rejected') mockSyncRpc.isClientRejected.mockReturnValue(true);
        if (outcome === 'owner-change') {
          mockAuthService.currentUserId.mockReturnValue('user-2');
          mockSyncRpc.isFeatureEnabled.mockReturnValue(true);
        }
        return null;
      });
      const result = await service.saveFocusSession({ userId: 'user-1' } as never, 'op-blocked');
      expect(result.ok).toBe(false);
      expect(mockSyncRpc.checkProtocol).toHaveBeenCalledOnce();
      expect(mockSyncRpc.upsertFocusSession).not.toHaveBeenCalled();
      expect(mockClient.from).not.toHaveBeenCalled();
    },
  );

  it.each(['routine-task', 'routine-completion'] as const)(
    'primes the accepted protocol before replaying %s without legacy writes', async kind => {
      mockSyncRpc.isFeatureEnabled.mockReturnValue(false);
      mockSyncRpc.checkProtocol.mockImplementation(async () => {
        mockSyncRpc.isFeatureEnabled.mockReturnValue(true);
        return { minProtocolVersion: 1, deploymentEpoch: 0 };
      });
      const result = kind === 'routine-task'
        ? await service.upsertRoutineTask('user-1', { id: 'routine-probe' } as never, 'op-routine')
        : await service.incrementRoutineCompletion({ userId: 'user-1', routineId: 'routine-probe',
          completionId: 'completion-probe', dateKey: '2026-11-27' } as never, 'op-completion');
      expect(result.ok).toBe(true);
      expect(mockSyncRpc.checkProtocol).toHaveBeenCalledOnce();
      expect(kind === 'routine-task' ? mockSyncRpc.upsertRoutineTask : mockSyncRpc.incrementRoutineCompletion)
        .toHaveBeenCalledOnce();
      expect(mockClient.from).not.toHaveBeenCalled();
    },
  );

  it.each(['focus-session', 'routine-task', 'routine-completion'] as const)(
    'defers %s when the browser becomes hidden during protocol probing', async kind => {
      mockSyncRpc.isFeatureEnabled.mockReturnValue(false);
      mockSyncRpc.checkProtocol.mockImplementation(async () => {
        setVisibilityState('hidden');
        mockSyncRpc.isFeatureEnabled.mockReturnValue(true);
        return { minProtocolVersion: 1, deploymentEpoch: 0 };
      });
      const result = kind === 'focus-session'
        ? await service.saveFocusSession({ userId: 'user-1' } as never, 'op-hidden')
        : kind === 'routine-task'
          ? await service.upsertRoutineTask('user-1', { id: 'routine-hidden' } as never, 'op-hidden')
          : await service.incrementRoutineCompletion({ userId: 'user-1', routineId: 'routine-hidden',
            completionId: 'completion-hidden' } as never, 'op-hidden');
      expect(result).toMatchObject({ ok: false, error: { code: 'SYNC_OFFLINE',
        details: { retryable: true, deferred: true, reason: 'browser-network-suspended' } } });
      expect(mockSyncRpc.upsertFocusSession).not.toHaveBeenCalled();
      expect(mockSyncRpc.upsertRoutineTask).not.toHaveBeenCalled();
      expect(mockSyncRpc.incrementRoutineCompletion).not.toHaveBeenCalled();
      expect(mockClient.from).not.toHaveBeenCalled();
    },
  );

  it.each((['focus-session', 'routine-task', 'routine-completion'] as const).flatMap(kind =>
    (['owner-change', 'session-reset', 'lease-abort'] as const).map(transition => [kind, transition] as const)))(
    'blocks enabled %s replay when %s happens at the capability await boundary', async (kind, transition) => {
      const controller = new AbortController();
      mockSyncRpc.isFeatureEnabled.mockImplementationOnce(() => {
        queueMicrotask(() => {
          if (transition === 'owner-change') mockAuthService.currentUserId.mockReturnValue('user-2');
          if (transition === 'session-reset') mockSessionRuntimeReset.resetAll('logout' as never);
          if (transition === 'lease-abort') controller.abort();
        });
        return true;
      });
      const fence = { leaseSignal: controller.signal, isCurrent: () => true };
      const result = kind === 'focus-session'
        ? await service.saveFocusSession({ userId: 'user-1' } as never, 'op-fast-stale', fence)
        : kind === 'routine-task'
          ? await service.upsertRoutineTask('user-1', { id: 'routine-fast-stale' } as never, 'op-fast-stale', fence)
          : await service.incrementRoutineCompletion({ userId: 'user-1' } as never, 'op-fast-stale', fence);
      expect(result.ok).toBe(false);
      expect(mockSyncRpc.checkProtocol).not.toHaveBeenCalled();
      expect(mockSyncRpc.upsertFocusSession).not.toHaveBeenCalled();
      expect(mockSyncRpc.upsertRoutineTask).not.toHaveBeenCalled();
      expect(mockSyncRpc.incrementRoutineCompletion).not.toHaveBeenCalled();
      expect(mockClient.from).not.toHaveBeenCalled();
    },
  );

  it('saveFocusSession should use Sync RPC when operationId is provided', async () => {
    const record = {
      id: 'session-1',
      userId: 'user-1',
      startedAt: '2026-03-03T00:00:00.000Z',
      endedAt: null,
      updatedAt: '2026-03-03T01:00:00.000Z',
      snapshot: {
        version: 6,
        entries: [],
        focusMode: true,
        isDockExpanded: true,
        muteWaitTone: false,
        session: {
          firstDragIntervened: true,
          focusBlurOn: true,
          focusScrimOn: true,
          mainTaskId: null,
          comboSelectIds: [],
          backupIds: [],
        },
        dailySlots: [],
        suspendChainRootTaskId: null,
        suspendRecommendationLocked: false,
        pendingDecision: null,
        lastRuleDecision: null,
        dailyResetDate: '2026-03-03',
        savedAt: '2026-03-03T01:00:00.000Z',
      },
    };

    const result = await service.saveFocusSession(record, 'op-focus-session');

    expect(result.ok).toBe(true);
    expect(mockSyncRpc.upsertFocusSession).toHaveBeenCalledWith({
      operationId: 'op-focus-session',
      record,
    });
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves unknown Focus snapshot for deferred reconciliation (stale=%s)', async stalePayload => {
    mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({
      status: 'reconciliation-pending', reason: 'snapshot-clock-unknown',
      stalePayload, raw: { privatePayload: 'must-not-be-exposed' },
    });
    const record = { id: 'session-unknown', userId: 'user-1',
      startedAt: '2026-03-03T00:00:00.000Z', endedAt: null,
      updatedAt: '2026-03-03T01:00:00.000Z', snapshot: {
        version: 6, savedAt: '2026-03-03T01:00:00.000Z', entries: [],
      } } as never;
    const original = JSON.stringify(record);
    const result = await service.saveFocusSession(record, 'op-focus-unknown');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details).toMatchObject({ retryable: true, deferred: true,
        reason: 'focus-snapshot-reconciliation-pending', operationId: 'op-focus-unknown' });
      expect(JSON.stringify(result.error)).not.toContain('must-not-be-exposed');
    }
    expect(JSON.stringify(record)).toBe(original);
    expect(mockSyncRpc.upsertFocusSession).toHaveBeenCalledOnce();
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('preserves a confirmed base conflict for explicit recovery without resending the snapshot', async () => {
    const serverUpdatedAt = '2026-03-03T02:00:00.123456+00:00';
    mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({
      status: 'reconciliation-pending', reason: 'focus-base-revision-changed', serverUpdatedAt, raw: {},
      operationId: 'op-focus-changed', entityId: 'session-changed',
    });
    const record = {
      id: 'session-changed', userId: 'user-1', startedAt: '2026-03-03T00:00:00Z', endedAt: null,
      updatedAt: '2026-03-03T03:00:00Z', baseUpdatedAt: '2026-03-03T01:00:00Z',
      snapshot: { version: 7, entries: [], savedAt: '2026-03-03T03:00:00Z' },
    } as never;
    const result = await service.saveFocusSession(record, 'op-focus-changed');
    expect(result).toMatchObject({ ok: false, error: { details: {
      retryable: false, reason: 'stale-payload-preserved-remotely',
      rpcReason: 'focus-base-revision-changed', serverUpdatedAt,
    } } });
    expect(mockSyncRpc.upsertFocusSession).toHaveBeenCalledOnce();
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('counts a confirmed Focus revision conflict once per operation without exposing the receipt', async () => {
    const record = { id: 'session-private', userId: 'user-1', startedAt: '2026-03-03T00:00:00Z', endedAt: null,
      baseUpdatedAt: '2026-03-03T01:00:00Z', updatedAt: '2026-03-03T03:00:00Z',
      snapshot: { version: 7, savedAt: '2026-03-03T03:00:00Z', entries: [] } } as never;
    for (const operationId of ['first', 'first', 'second']) {
      mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({ status: 'reconciliation-pending',
        reason: 'focus-base-revision-changed', serverUpdatedAt: '2026-03-03T02:00:00Z',
        entityId: 'session-private', operationId, raw: { body: 'private' } });
      const result = await service.saveFocusSession(record, operationId);
      expect(result).toMatchObject({ ok: false, error: { details: {
        retryable: false, reason: 'stale-payload-preserved-remotely',
      } } });
    }
    expect(captureExpectedState.mock.calls).toEqual([
      ['focus.base_revision', 'conflict'], ['focus.base_revision', 'conflict'],
    ]);
  });

  it.each([
    ['focus-base-revision-changed', false, 'focus-snapshot-reconciliation-pending', true],
    ['focus-base-revision-changed', true, 'focus-base-recovery-required', false],
    ['focus-base-revision-required', true, 'focus-base-recovery-required', false],
    ['focus-base-revision-invalid', true, 'focus-base-recovery-required', false],
    ['focus-base-operation-pending', true, 'focus-base-operation-pending', true],
    ['focus-base-revision-invalid', false, 'focus-snapshot-reconciliation-pending', true],
    ['focus-base-operation-pending', false, 'focus-snapshot-reconciliation-pending', true],
  ])('routes Focus version decision %s using exact receipt identity (%s)', async (
    rpcReason, exactReceipt, reason, retryable,
  ) => {
    const record = {
      id: 'session-recovery', userId: 'user-1', startedAt: '2026-03-03T00:00:00Z', endedAt: null,
      updatedAt: '2026-03-03T03:00:00Z', baseOperationId: 'prior-focus-op',
      snapshot: { version: 7, entries: [], savedAt: '2026-03-03T03:00:00Z' },
    } as never;
    mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({
      status: 'reconciliation-pending', reason: rpcReason, operationId: 'op-focus-recovery',
      entityId: exactReceipt ? 'session-recovery' : 'other-session', raw: {},
    });

    captureExpectedState.mockImplementationOnce(() => { throw new Error('metrics unavailable'); });
    const result = await service.saveFocusSession(record, 'op-focus-recovery');
    expect(captureExpectedState.mock.calls).toEqual(
      exactReceipt && rpcReason === 'focus-base-revision-changed' ? [['focus.base_revision', 'conflict']] : [],
    );

    expect(result).toMatchObject({ ok: false, error: { details: {
      reason, retryable, rpcReason, operationId: 'op-focus-recovery',
    } } });
    if (reason !== 'focus-snapshot-reconciliation-pending' && !result.ok) {
      expect(result.error.details?.['deferred']).not.toBe(true);
    }
    expect(mockSyncRpc.upsertFocusSession).toHaveBeenCalledExactlyOnceWith({
      operationId: 'op-focus-recovery', record,
    });
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('saveFocusSession should fail when Sync RPC keeps remote state for stale payload', async () => {
    mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({
      status: 'applied',
      stalePayload: true,
      reason: 'remote-newer-payload-preserved',
      raw: {},
    });
    const record = {
      id: 'session-stale',
      userId: 'user-1',
      startedAt: '2026-03-03T00:00:00.000Z',
      endedAt: null,
      updatedAt: '2026-03-03T01:00:00.000Z',
      snapshot: {
        version: 6,
        entries: [],
        focusMode: true,
        isDockExpanded: true,
        muteWaitTone: false,
        session: {
          firstDragIntervened: true,
          focusBlurOn: true,
          focusScrimOn: true,
          mainTaskId: null,
          comboSelectIds: [],
          backupIds: [],
        },
        dailySlots: [],
        suspendChainRootTaskId: null,
        suspendRecommendationLocked: false,
        pendingDecision: null,
        lastRuleDecision: null,
        dailyResetDate: '2026-03-03',
        savedAt: '2026-03-03T01:00:00.000Z',
      },
    };

    const result = await service.saveFocusSession(record, 'op-focus-session-stale');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('FOCUS_CONSOLE_SAVE_FAILED');
      expect(result.error.details?.['reason']).toBe('stale-payload-preserved-remotely');
    }
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it.each(['baseUpdatedAt', 'baseOperationId'] as const)(
    'rejects a %s Focus apply when the server omits revision-commit proof',
    async baseKind => {
      mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({
        status: 'applied',
        stalePayload: false,
        serverUpdatedAt: '2026-03-03T02:00:00.123456+00:00',
        raw: { status: 'applied', stale_payload: false },
      });
      const base = baseKind === 'baseUpdatedAt'
        ? { baseUpdatedAt: '2026-03-03T01:00:00.123456+00:00' }
        : { baseOperationId: '00000000-0000-4000-8000-000000000021' };
      const record = {
        id: 'session-unproven-base',
        userId: 'user-1',
        startedAt: '2026-03-03T00:00:00.000Z',
        endedAt: null,
        updatedAt: '2026-03-03T03:00:00.000Z',
        ...base,
        snapshot: { version: 7, entries: [], savedAt: '2026-03-03T03:00:00.000Z' },
      } as never;
      const operationId = `op-focus-unproven-${baseKind}`;

      const result = await service.saveFocusSession(record, operationId);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.details).toMatchObject({
          retryable: false,
          reason: 'focus-base-recovery-required',
          rpcReason: 'focus-revision-commit-unverified',
          rpcStatus: 'applied',
          operationId,
          serverUpdatedAt: '2026-03-03T02:00:00.123456+00:00',
        });
      }
      expect(mockClient.from).not.toHaveBeenCalled();
    },
  );

  it.each(['baseUpdatedAt', 'baseOperationId'] as const)(
    'accepts a %s Focus apply only with revision-commit proof',
    async baseKind => {
      mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({
        status: 'applied',
        stalePayload: false,
        focusRevisionCommitted: true,
        raw: { status: 'applied', stale_payload: false, focus_revision_committed: true },
      });
      const base = baseKind === 'baseUpdatedAt'
        ? { baseUpdatedAt: '2026-03-03T01:00:00.123456+00:00' }
        : { baseOperationId: '00000000-0000-4000-8000-000000000021' };
      const record = {
        id: 'session-proven-base', userId: 'user-1', startedAt: '2026-03-03T00:00:00.000Z', endedAt: null,
        updatedAt: '2026-03-03T03:00:00.000Z', ...base,
        snapshot: { version: 7, entries: [], savedAt: '2026-03-03T03:00:00.000Z' },
      } as never;

      await expect(service.saveFocusSession(record, `op-focus-proven-${baseKind}`))
        .resolves.toEqual({ ok: true, value: undefined });
      expect(mockClient.from).not.toHaveBeenCalled();
    },
  );

  it('saveFocusSession preserves exact operation/payload mismatch evidence for terminal reconciliation', async () => {
    const operationId = '11111111-1111-4111-8111-111111111111';
    const entityId = '22222222-2222-4222-8222-222222222222';
    const payloadDigest = '1111111111111111111111111111111111111111111111111111111111111111';
    const existingPayloadDigest = '2222222222222222222222222222222222222222222222222222222222222222';
    const replayPayloadDigest = 'c'.repeat(64);
    mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({
      status: 'unauthorized',
      reason: 'operation_id_payload_mismatch',
      operationId,
      payloadDigest,
      existingPayloadDigest,
      replayPayloadDigest,
      raw: {
        status: 'unauthorized', reason: 'operation_id_payload_mismatch', operation_id: operationId,
        payload_digest: payloadDigest, existing_payload_digest: existingPayloadDigest,
        privatePayload: 'must-not-be-exposed',
      },
    });
    const record = {
      id: entityId, userId: 'user-1', startedAt: '2026-12-13T12:08:11.282Z',
      endedAt: '2026-02-03T04:05:06.789Z', updatedAt: '2026-02-03T04:05:06.789Z',
      snapshot: { version: 7, savedAt: '2026-02-03T04:05:06.789Z', entries: [] },
    } as never;
    const original = JSON.stringify(record);

    const result = await service.saveFocusSession(record, operationId);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('FOCUS_CONSOLE_SAVE_FAILED');
      expect(result.error.details).toMatchObject({
        reason: 'operation_id_payload_mismatch',
        rpcReason: 'operation_id_payload_mismatch',
        rpcStatus: 'unauthorized',
        retryable: false,
        deferred: false,
        operationId,
        serverOperationId: operationId,
        entityId,
        payloadDigest,
        existingPayloadDigest,
        replayPayloadDigest,
        baseUpdatedAt: '2026-02-03T04:05:06.789Z',
        conflictEvidenceEncoding: 'uri-json-v1',
      });
      const expectedEvidence = createFocusReplayIdentityConflictEvidence({
        operationId, serverOperationId: operationId, entityId, rpcStatus: 'unauthorized',
        rpcReason: 'operation_id_payload_mismatch', payloadDigest, existingPayloadDigest,
        replayPayloadDigest, baseUpdatedAt: '2026-02-03T04:05:06.789Z',
      });
      expect(readFocusReplayIdentityConflictEvidence(result.error.message)).toEqual({
        status: 'valid', evidence: expectedEvidence,
      });
      expect(result.error.message).toContain(FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER);
      expect(JSON.stringify(result.error)).not.toContain('must-not-be-exposed');
    }
    expect(JSON.stringify(record)).toBe(original);
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('saveFocusSession keeps other unauthorized reasons distinct from replay payload mismatch', async () => {
    mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({
      status: 'unauthorized',
      reason: 'operation_id owned by other user',
      raw: {},
    });
    const record = {
      id: 'session-auth', userId: 'user-1', startedAt: '2026-03-03T00:00:00.000Z',
      endedAt: null, updatedAt: '2026-03-03T01:00:00.000Z', snapshot: {},
    } as never;

    const result = await service.saveFocusSession(record, 'op-focus-auth');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details).toBeUndefined();
      expect(result.error.message).not.toContain(FOCUS_REPLAY_IDENTITY_CONFLICT_MARKER);
    }
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('saveFocusSession should persist write explain and replay entry after Sync RPC applies', async () => {
    mockSyncRpc.upsertFocusSession.mockResolvedValueOnce({
      status: 'applied',
      serverUpdatedAt: '2026-06-15T03:00:00.000Z',
      raw: {},
    });
    const record = {
      id: 'session-audit',
      userId: 'user-1',
      startedAt: '2026-03-03T00:00:00.000Z',
      endedAt: null,
      updatedAt: '2026-03-03T01:00:00.000Z',
      snapshot: {
        version: 6,
        entries: [],
        focusMode: true,
        isDockExpanded: true,
        muteWaitTone: false,
        session: {
          firstDragIntervened: true,
          focusBlurOn: true,
          focusScrimOn: true,
          mainTaskId: null,
          comboSelectIds: [],
          backupIds: [],
        },
        dailySlots: [],
        suspendChainRootTaskId: null,
        suspendRecommendationLocked: false,
        pendingDecision: null,
        lastRuleDecision: null,
        dailyResetDate: '2026-03-03',
        savedAt: '2026-03-03T01:00:00.000Z',
      },
    };

    const result = await service.saveFocusSession(record, 'op-focus-session-audit');

    expect(result.ok).toBe(true);
    const audit = new DataSafetyAuditPersistence().load('user-1');
    expect(audit.lastWriteExplain).toMatchObject({
      operationId: 'op-focus-session-audit',
      actor: { sourceUserId: 'user-1' },
      entity: { type: 'focus-session', id: 'session-audit' },
      operation: 'upsert',
      updatedAtBaseline: '2026-03-03T01:00:00.000Z',
      beforeVersion: '2026-03-03T01:00:00.000Z',
      afterVersion: '2026-06-15T03:00:00.000Z',
      queueResult: { enteredRetryQueue: false, retryCount: 0 },
      rpcResult: { status: 'applied', serverUpdatedAt: '2026-06-15T03:00:00.000Z' },
      lwwDecision: { decision: 'local-applied', reason: 'applied' },
      lastSyncTime: { before: null, after: null, advanced: false },
    });
    expect(audit.replayLog[0]).toMatchObject({
      operationId: 'op-focus-session-audit',
      entityType: 'focus-session',
      entityId: 'session-audit',
      operation: 'upsert',
      baseUpdatedAt: '2026-03-03T01:00:00.000Z',
      rpc: { status: 'applied', serverUpdatedAt: '2026-06-15T03:00:00.000Z' },
      lww: { decision: 'local-applied', reason: 'applied' },
    });
  });

  it('saveFocusSession should fail instead of legacy upserting when operationId is missing', async () => {
    const result = await service.saveFocusSession({
      id: 'session-1',
      userId: 'user-1',
      startedAt: '2026-03-03T00:00:00.000Z',
      endedAt: null,
      updatedAt: '2026-03-03T01:00:00.000Z',
      snapshot: {
        version: 6,
        entries: [],
        focusMode: true,
        isDockExpanded: true,
        muteWaitTone: false,
        session: {
          firstDragIntervened: true,
          focusBlurOn: true,
          focusScrimOn: true,
          mainTaskId: null,
          comboSelectIds: [],
          backupIds: [],
        },
        dailySlots: [],
        suspendChainRootTaskId: null,
        suspendRecommendationLocked: false,
        pendingDecision: null,
        lastRuleDecision: null,
        dailyResetDate: '2026-03-03',
        savedAt: '2026-03-03T01:00:00.000Z',
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('FOCUS_CONSOLE_SAVE_FAILED');
      expect(result.error.details?.['reason']).toBe('missing-operation-id');
    }
    expect(mockSyncRpc.upsertFocusSession).not.toHaveBeenCalled();
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('saveFocusSession should defer remote write during browser suspension window', async () => {
    setVisibilityState('hidden');

    const result = await service.saveFocusSession({
      id: 'session-1',
      userId: 'user-1',
      startedAt: '2026-03-03T00:00:00.000Z',
      endedAt: null,
      updatedAt: '2026-03-03T01:00:00.000Z',
      snapshot: {
        version: 6,
        entries: [],
        focusMode: true,
        isDockExpanded: true,
        muteWaitTone: false,
        session: {
          firstDragIntervened: true,
          focusBlurOn: true,
          focusScrimOn: true,
          mainTaskId: null,
          comboSelectIds: [],
          backupIds: [],
        },
        dailySlots: [],
        suspendChainRootTaskId: null,
        suspendRecommendationLocked: false,
        pendingDecision: null,
        lastRuleDecision: null,
        dailyResetDate: '2026-03-03',
        savedAt: '2026-03-03T01:00:00.000Z',
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('SYNC_OFFLINE');
      expect(result.error.details?.['reason']).toBe('browser-network-suspended');
    }
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  it('loadFocusSession should return success(null) when Supabase is not configured (offline fallback)', async () => {
    mockSupabaseClientService.isConfigured = false;

    const result = await service.loadFocusSession('user-1');

    // 离线时返回 success(null)，让调用方使用本地数据
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBeNull();
    }
    expect(mockSupabaseClientService.client).not.toHaveBeenCalled();
    mockSupabaseClientService.isConfigured = true;
  });

  it('loadFocusSession should skip remote read during browser suspension window', async () => {
    setVisibilityState('hidden');

    const result = await service.loadFocusSession('user-1');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('SYNC_OFFLINE');
      expect(result.error.details?.['reason']).toBe('browser-network-suspended');
    }
    expect(mockClient.from).not.toHaveBeenCalled();
  });

  registerFocusConsoleRoutineSyncSpecs({
    service: () => service,
    mockClient,
    mockSyncRpc,
  });
});
