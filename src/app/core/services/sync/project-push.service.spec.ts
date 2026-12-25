import { Injector, runInInjectionContext } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { Project } from '../../../../models';
import { PermanentFailureError } from '../../../../utils/permanent-failure-error';
import { ClockSyncService } from '../../../../services/clock-sync.service';
import { LoggerService } from '../../../../services/logger.service';
import { RequestThrottleService } from '../../../../services/request-throttle.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { SyncRpcClientService } from '../../../../services/sync-rpc-client.service';
import { ToastService } from '../../../../services/toast.service';
import { ProjectDataService } from './project-data.service';
import { ProjectPushRpcResultHandlerService } from './project-push-rpc-result-handler.service';
import { ProjectPushService } from './project-push.service';
import type { DurableRetryHandler } from './project-push.types';
import { SessionManagerService } from './session-manager.service';
import { SyncStateService } from './sync-state.service';

function createProject(id = 'project-client-rejected'): Project {
  return {
    id,
    name: `Project ${id}`,
    description: '',
    tasks: [],
    connections: [],
    createdDate: '2026-06-27T00:00:00.000Z',
    updatedAt: '2026-06-27T00:00:00.000Z',
  };
}

function createSupabaseClient(userId: string): SupabaseClient {
  return {
    auth: {
      getSession: vi.fn(async () => ({
        data: {
          session: {
            user: { id: userId },
          },
        },
        error: null,
      })),
    },
  } as unknown as SupabaseClient;
}

describe('ProjectPushService', () => {
  function createRefreshRetryHarness(options: {
    isSessionExpiredError: ReturnType<typeof vi.fn>;
    handleAuthErrorWithRefresh: ReturnType<typeof vi.fn>;
    handleSessionExpired: ReturnType<typeof vi.fn>;
    upsertProject: ReturnType<typeof vi.fn>;
  }) {
    const service = Object.create(ProjectPushService.prototype) as {
      pushProjectWithResult: ProjectPushService["pushProjectWithResult"];
      logger: { warn: ReturnType<typeof vi.fn> };
      syncStateService: { syncState: () => { sessionExpired: boolean; lastSyncTime: string } };
      sessionManager: typeof options;
      throttle: { execute: ReturnType<typeof vi.fn> };
      clockSync: { recordServerTimestamp: ReturnType<typeof vi.fn> };
      sentryLazyLoader: { captureMessage: ReturnType<typeof vi.fn> };
      projectDataService: { loadFullProjectOptimized: ReturnType<typeof vi.fn> };
      syncRpcClient: {
        isFeatureEnabled: ReturnType<typeof vi.fn>;
        isClientRejected: ReturnType<typeof vi.fn>;
        checkProtocol: ReturnType<typeof vi.fn>;
        upsertProject: ReturnType<typeof vi.fn>;
      };
      rpcResultHandler: { handle: ReturnType<typeof vi.fn> };
      getSupabaseClientHandler: () => Promise<SupabaseClient | null>;
      durableRetryHandler: DurableRetryHandler;
    };
    Object.assign(service, {
      logger: { warn: vi.fn() },
      syncStateService: {
        syncState: vi.fn(() => ({
          sessionExpired: false,
          lastSyncTime: '2026-12-07T00:00:00.000Z',
        })),
      },
      sessionManager: {
        tryRefreshSession: vi.fn(async () => false),
        isSessionExpiredError: options.isSessionExpiredError,
        handleAuthErrorWithRefresh: options.handleAuthErrorWithRefresh,
        handleSessionExpired: options.handleSessionExpired,
        isRlsPolicyViolation: vi.fn(() => false),
      },
      throttle: {
        execute: vi.fn(async (_key: string, executor: () => Promise<boolean>) => executor()),
      },
      clockSync: { recordServerTimestamp: vi.fn() },
      sentryLazyLoader: { captureMessage: vi.fn(), captureExpectedState: vi.fn() },
      projectDataService: { loadFullProjectOptimized: vi.fn(async () => null) },
      syncRpcClient: {
        isFeatureEnabled: vi.fn(() => true),
        isClientRejected: vi.fn(() => false),
        checkProtocol: vi.fn(),
        upsertProject: options.upsertProject,
      },
      rpcResultHandler: { handle: vi.fn(async () => true) },
      getSupabaseClientHandler: vi.fn(async () => createSupabaseClient('user-refresh-retry')),
      durableRetryHandler: vi.fn<DurableRetryHandler>().mockResolvedValue(true),
    });
    return service;
  }

  it('does not submit project metadata after cancellation during session resolution', async () => {
    const controller = new AbortController();
    const upsertProject = vi.fn().mockResolvedValue({ status: 'applied', raw: null });
    const harness = createRefreshRetryHarness({
      isSessionExpiredError: vi.fn(() => false),
      handleAuthErrorWithRefresh: vi.fn(), handleSessionExpired: vi.fn(), upsertProject,
    });
    const client = createSupabaseClient('user-refresh-retry');
    const getSession = createSupabaseClient('user-refresh-retry').auth.getSession;
    vi.spyOn(client.auth, 'getSession').mockImplementation(async () => {
      const session = await getSession();
      controller.abort();
      return session;
    });
    harness.getSupabaseClientHandler = async () => client;
    harness.throttle.execute.mockImplementation((_key: string, executor: (signal: AbortSignal) => Promise<boolean>) =>
      executor(controller.signal));

    await harness.pushProjectWithResult(createProject(), true, 'user-refresh-retry').catch(() => null);

    expect(controller.signal.aborted).toBe(true);
    expect(upsertProject).not.toHaveBeenCalled();
    expect(harness.rpcResultHandler.handle).not.toHaveBeenCalled();
  });

  it('passes the cancellation signal into the RPC and ignores its response after cancellation', async () => {
    const controller = new AbortController();
    const upsertProject = vi.fn(async () => {
      controller.abort();
      return { status: 'applied', serverUpdatedAt: '2026-12-07T00:00:01.000Z', raw: null };
    });
    const harness = createRefreshRetryHarness({
      isSessionExpiredError: vi.fn(() => false),
      handleAuthErrorWithRefresh: vi.fn(), handleSessionExpired: vi.fn(), upsertProject,
    });
    harness.throttle.execute.mockImplementation((_key: string, executor: (signal: AbortSignal) => Promise<boolean>) =>
      executor(controller.signal));

    const result = await harness.pushProjectWithResult(createProject(), true, 'user-refresh-retry').catch(() => null);

    expect(upsertProject).toHaveBeenCalledOnce();
    expect(upsertProject).toHaveBeenCalledWith(expect.objectContaining({ abortSignal: controller.signal }));
    expect(result?.success).not.toBe(true);
    expect(harness.rpcResultHandler.handle).not.toHaveBeenCalled();
  });

  it('pushProjectWithResult 在 401 刷新成功后应通过同一 RPC executor 重试一次', async () => {
    const authError = { code: '401', message: 'JWT expired' };
    const upsertProject = vi.fn()
      .mockRejectedValueOnce(authError)
      .mockResolvedValueOnce({
        status: 'applied',
        serverUpdatedAt: '2026-12-07T00:00:01.000Z',
        raw: { status: 'applied' },
      });
    const service = createRefreshRetryHarness({
      isSessionExpiredError: vi.fn(() => true),
      handleAuthErrorWithRefresh: vi.fn(async () => true),
      handleSessionExpired: vi.fn(),
      upsertProject,
    });
    const project = createProject('project-refresh-retry-success');

    const result = await service.pushProjectWithResult(
      project,
      false,
      'user-refresh-retry',
      undefined,
      undefined,
      'op-refresh-retry-success',
    );

    expect(result).toEqual({ success: true, retryEnqueued: false });
    expect(service.syncRpcClient.upsertProject).toHaveBeenCalledTimes(2);
    expect(service.syncRpcClient.upsertProject.mock.calls[0]?.[0]).toEqual(
      service.syncRpcClient.upsertProject.mock.calls[1]?.[0],
    );
    expect(service.sessionManager.handleAuthErrorWithRefresh).toHaveBeenCalledOnce();
    expect(service.sessionManager.handleAuthErrorWithRefresh).toHaveBeenCalledWith('pushProject', {
      projectId: project.id,
      errorCode: '401',
    });
    expect(service.sessionManager.handleSessionExpired).not.toHaveBeenCalled();
    expect(service.durableRetryHandler).not.toHaveBeenCalled();
    expect(service.rpcResultHandler.handle).toHaveBeenCalledOnce();
  });

  it('pushProjectWithResult 在 401 刷新失败时应只入一次 durable fallback', async () => {
    const upsertProject = vi.fn().mockRejectedValueOnce({ code: '401', message: 'JWT expired' });
    const service = createRefreshRetryHarness({
      isSessionExpiredError: vi.fn(() => true),
      handleAuthErrorWithRefresh: vi.fn(async () => false),
      handleSessionExpired: vi.fn(() => {
        throw new PermanentFailureError('Session expired', undefined, { context: 'pushProject' });
      }),
      upsertProject,
    });
    const project = createProject('project-refresh-retry-failure');

    const result = await service.pushProjectWithResult(
      project,
      false,
      'user-refresh-retry',
      undefined,
      undefined,
      'op-refresh-retry-failure',
    );

    expect(result).toMatchObject({
      success: false,
      retryEnqueued: false,
      failureReason: 'Session expired',
      terminal: true,
    });
    expect(service.syncRpcClient.upsertProject).toHaveBeenCalledOnce();
    expect(service.sessionManager.handleAuthErrorWithRefresh).toHaveBeenCalledOnce();
    expect(service.durableRetryHandler).toHaveBeenCalledOnce();
    expect(service.sessionManager.handleSessionExpired).toHaveBeenCalledOnce();
    expect(service.rpcResultHandler.handle).not.toHaveBeenCalled();
  });

  it('pushProjectWithResult 刷新成功后再次 401 时应只重试一次并保留 durable fallback', async () => {
    const authError = { code: '401', message: 'JWT expired' };
    const upsertProject = vi.fn()
      .mockRejectedValueOnce(authError)
      .mockRejectedValueOnce(authError);
    const service = createRefreshRetryHarness({
      isSessionExpiredError: vi.fn(() => true),
      handleAuthErrorWithRefresh: vi.fn(async () => true),
      handleSessionExpired: vi.fn(() => {
        throw new PermanentFailureError('Session expired', undefined, { context: 'pushProject.retryAfterRefresh' });
      }),
      upsertProject,
    });
    const project = createProject('project-refresh-retry-twice');

    const result = await service.pushProjectWithResult(
      project,
      false,
      'user-refresh-retry',
      undefined,
      undefined,
      'op-refresh-retry-twice',
    );

    expect(result).toMatchObject({
      success: false,
      retryEnqueued: false,
      failureReason: 'Session expired',
      terminal: true,
    });
    expect(service.syncRpcClient.upsertProject).toHaveBeenCalledTimes(2);
    expect(service.sessionManager.handleAuthErrorWithRefresh).toHaveBeenCalledOnce();
    expect(service.durableRetryHandler).toHaveBeenCalledOnce();
    expect(service.sessionManager.handleSessionExpired).toHaveBeenCalledOnce();
    expect(service.rpcResultHandler.handle).not.toHaveBeenCalled();
  });

  it('retains the direct project version conflict without a low-level toast', async () => {
    const warning = vi.fn();
    const conflict = Object.assign(new Error('remote project changed'), { name: 'VersionConflictError', errorType: 'VersionConflictError', code: 'PROJECT_REMOTE_NEWER', isRetryable: false });
    const loggerCategory = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const durableRetryHandler = vi.fn<DurableRetryHandler>().mockResolvedValue(true);
    const rpcResultHandler = { handle: vi.fn() };
    const syncState = {
      sessionExpired: false,
      lastSyncTime: '2026-06-29T00:00:00.000Z',
    };
    const injector = Injector.create({
      providers: [
        { provide: ProjectPushService, useClass: ProjectPushService },
        {
          provide: LoggerService,
          useValue: {
            category: vi.fn(() => loggerCategory),
          },
        },
        {
          provide: SyncStateService,
          useValue: {
            syncState: vi.fn(() => syncState),
            setSyncError: vi.fn(),
          },
        },
        {
          provide: SessionManagerService,
          useValue: {
            tryRefreshSession: vi.fn(async () => false),
            isSessionExpiredError: vi.fn(() => false),
            handleAuthErrorWithRefresh: vi.fn(async () => false),
            handleSessionExpired: vi.fn(),
            isRlsPolicyViolation: vi.fn(() => false),
          },
        },
        {
          provide: RequestThrottleService,
          useValue: {
            execute: vi.fn().mockRejectedValue(conflict),
          },
        },
        {
          provide: ToastService,
          useValue: {
            warning,
          },
        },
        {
          provide: ClockSyncService,
          useValue: {
            recordServerTimestamp: vi.fn(),
          },
        },
        {
          provide: SentryLazyLoaderService,
          useValue: {
            captureMessage: vi.fn(),
            captureExpectedState: vi.fn(),
          },
        },
        {
          provide: ProjectDataService,
          useValue: {
            loadFullProjectOptimized: vi.fn(async () => null),
          },
        },
        {
          provide: SyncRpcClientService,
          useValue: {
            isFeatureEnabled: vi.fn(() => false),
            isClientRejected: vi.fn(() => false),
            checkProtocol: vi.fn(),
          },
        },
        {
          provide: ProjectPushRpcResultHandlerService,
          useValue: rpcResultHandler,
        },
      ],
    });
    const service = runInInjectionContext(injector, () => injector.get(ProjectPushService));
    service.getSupabaseClientHandler = vi.fn(async () => createSupabaseClient('user-missing-operation'));
    service.durableRetryHandler = durableRetryHandler;
    const project = createProject('project-missing-operation-id');

    await expect(service.pushProject(project, false, 'user-missing-operation', undefined, undefined, 'op-direct-project-conflict'))
      .rejects.toMatchObject({ isPermanentFailure: true, originalError: conflict, context: { projectId: project.id } });
    expect(warning).not.toHaveBeenCalled();
    expect(durableRetryHandler).not.toHaveBeenCalled();
  });

  it('pushProjectWithResult 缺少 operationId 时应先 durable retry 且不调用 RPC', async () => {
    const loggerCategory = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const durableRetryHandler = vi.fn<DurableRetryHandler>().mockResolvedValue(true);
    const rpcResultHandler = { handle: vi.fn() };
    const syncState = {
      sessionExpired: false,
      lastSyncTime: '2026-06-29T00:00:00.000Z',
    };
    const injector = Injector.create({
      providers: [
        { provide: ProjectPushService, useClass: ProjectPushService },
        {
          provide: LoggerService,
          useValue: {
            category: vi.fn(() => loggerCategory),
          },
        },
        {
          provide: SyncStateService,
          useValue: {
            syncState: vi.fn(() => syncState),
            setSyncError: vi.fn(),
          },
        },
        {
          provide: SessionManagerService,
          useValue: {
            tryRefreshSession: vi.fn(async () => false),
            isSessionExpiredError: vi.fn(() => false),
            handleAuthErrorWithRefresh: vi.fn(async () => false),
            handleSessionExpired: vi.fn(),
            isRlsPolicyViolation: vi.fn(() => false),
          },
        },
        {
          provide: RequestThrottleService,
          useValue: {
            execute: vi.fn(async (_key: string, executor: () => Promise<boolean>) => executor()),
          },
        },
        {
          provide: ToastService,
          useValue: {
            warning: vi.fn(),
          },
        },
        {
          provide: ClockSyncService,
          useValue: {
            recordServerTimestamp: vi.fn(),
          },
        },
        {
          provide: SentryLazyLoaderService,
          useValue: {
            captureMessage: vi.fn(),
            captureExpectedState: vi.fn(),
          },
        },
        {
          provide: ProjectDataService,
          useValue: {
            loadFullProjectOptimized: vi.fn(async () => null),
          },
        },
        {
          provide: SyncRpcClientService,
          useValue: {
            isFeatureEnabled: vi.fn(() => false),
            isClientRejected: vi.fn(() => false),
            checkProtocol: vi.fn(),
          },
        },
        {
          provide: ProjectPushRpcResultHandlerService,
          useValue: rpcResultHandler,
        },
      ],
    });
    const service = runInInjectionContext(injector, () => injector.get(ProjectPushService));
    service.getSupabaseClientHandler = vi.fn(async () => createSupabaseClient('user-missing-operation'));
    service.durableRetryHandler = durableRetryHandler;
    const project = createProject('project-missing-operation-id');

    const result = await service.pushProjectWithResult(project, false, 'user-missing-operation');

    expect(result).toEqual({
      success: false,
      retryEnqueued: true,
      failureReason: 'project sync queued for retry',
    });
    expect(rpcResultHandler.handle).not.toHaveBeenCalled();
    expect(durableRetryHandler).toHaveBeenCalledWith(
      'project',
      'upsert',
      project,
      undefined,
      'user-missing-operation',
      undefined,
      undefined,
      undefined,
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
    );
  });

  it('pushProjectWithResult 遇到已拒绝的 sync RPC client 且已有 operationId 时应入 durable retry', async () => {
    const loggerCategory = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    const durableRetryHandler = vi.fn<DurableRetryHandler>().mockResolvedValue(true);
    const syncState = {
      sessionExpired: false,
      lastSyncTime: '2026-06-27T00:00:00.000Z',
    };
    const injector = Injector.create({
      providers: [
        { provide: ProjectPushService, useClass: ProjectPushService },
        {
          provide: LoggerService,
          useValue: {
            category: vi.fn(() => loggerCategory),
          },
        },
        {
          provide: SyncStateService,
          useValue: {
            syncState: vi.fn(() => syncState),
            setSyncError: vi.fn(),
          },
        },
        {
          provide: SessionManagerService,
          useValue: {
            tryRefreshSession: vi.fn(async () => false),
            isSessionExpiredError: vi.fn(() => false),
            handleAuthErrorWithRefresh: vi.fn(async () => false),
            handleSessionExpired: vi.fn(),
            isRlsPolicyViolation: vi.fn(() => false),
          },
        },
        {
          provide: RequestThrottleService,
          useValue: {
            execute: vi.fn(async (_key: string, executor: () => Promise<boolean>) => executor()),
          },
        },
        {
          provide: ToastService,
          useValue: {
            warning: vi.fn(),
          },
        },
        {
          provide: ClockSyncService,
          useValue: {
            recordServerTimestamp: vi.fn(),
          },
        },
        {
          provide: SentryLazyLoaderService,
          useValue: {
            captureMessage: vi.fn(),
            captureExpectedState: vi.fn(),
          },
        },
        {
          provide: ProjectDataService,
          useValue: {
            loadFullProjectOptimized: vi.fn(async () => null),
          },
        },
        {
          provide: SyncRpcClientService,
          useValue: {
            isFeatureEnabled: vi.fn(() => true),
            isClientRejected: vi.fn(() => true),
            checkProtocol: vi.fn(),
          },
        },
        {
          provide: ProjectPushRpcResultHandlerService,
          useValue: {
            handle: vi.fn(),
          },
        },
      ],
    });
    const service = runInInjectionContext(injector, () => injector.get(ProjectPushService));
    service.getSupabaseClientHandler = vi.fn(async () => createSupabaseClient('user-client-rejected'));
    service.durableRetryHandler = durableRetryHandler;
    const project = createProject();

    const result = await service.pushProjectWithResult(
      project,
      false,
      'user-client-rejected',
      undefined,
      undefined,
      'op-project-client-rejected',
    );

    expect(result).toEqual({
      success: false,
      retryEnqueued: true,
      failureReason: 'project sync queued for retry',
    });
    expect(durableRetryHandler).toHaveBeenCalledWith(
      'project',
      'upsert',
      project,
      undefined,
      'user-client-rejected',
      undefined,
      undefined,
      undefined,
      'op-project-client-rejected',
      {
        errorType: 'ClientVersionRejectedError',
        message: '当前客户端同步协议已过期，请刷新后重试',
        remoteOutcome: 'unknown',
        recordedAt: expect.any(Number),
      },
    );
  });
});
