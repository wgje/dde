import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '../../../../models';
import { DataSafetyAuditPersistence } from '../../../../services/data-safety-audit-persistence';
import { DataSafetyWriteAuditService } from '../../../../services/data-safety-write-audit.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { ToastService } from '../../../../services/toast.service';
import type { SyncRpcResult } from '../../../../services/sync-rpc-client.service';
import {
  ProjectPushRpcResultHandlerService,
  type ProjectPushRpcResultHandlerInput,
} from './project-push-rpc-result-handler.service';
import { SyncStateService } from './sync-state.service';

function createProject(id = 'project-rpc-result-handler'): Project {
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

function createService(syncState = { lastSyncTime: '2026-06-27T00:01:00.000Z' }, warning = vi.fn()) {
  const loggerCategory = {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  const injector = Injector.create({
    providers: [
      { provide: ProjectPushRpcResultHandlerService, useClass: ProjectPushRpcResultHandlerService },
      {
        provide: LoggerService,
        useValue: {
          category: vi.fn(() => loggerCategory),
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
        provide: SyncStateService,
        useValue: {
          setSyncError: vi.fn(),
          syncState: vi.fn(() => syncState),
        },
      },
      {
        provide: ToastService,
        useValue: {
          warning,
        },
      },
    ],
  });

  return runInInjectionContext(injector, () => injector.get(ProjectPushRpcResultHandlerService));
}

function createInput(
  result: SyncRpcResult,
  overrides: Partial<ProjectPushRpcResultHandlerInput> = {},
): ProjectPushRpcResultHandlerInput {
  return {
    result,
    project: createProject(),
    fromRetryQueue: false,
    enqueueRetry: undefined,
    sourceUserId: 'user-rpc-audit',
    taskIdsToDelete: undefined,
    taskDeleteBaseUpdatedAtMap: undefined,
    operationId: 'op-project-rpc-result',
    localTimestamp: 1_000,
    lastSyncTimeBefore: '2026-06-27T00:00:00.000Z',
    updatedAtBaseline: '2026-06-27T00:00:00.000Z',
    durableRetryHandler: null,
    normalizeLocalProjectUpdatedAt: vi.fn(),
    ...overrides,
  };
}

describe('ProjectPushRpcResultHandlerService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('does not audit a retry queue entry when client unavailable cannot enqueue retry', async () => {
    const recordWrite = vi
      .spyOn(DataSafetyWriteAuditService.prototype, 'recordWrite')
      .mockReturnValue({} as ReturnType<DataSafetyWriteAuditService['recordWrite']>);
    const service = createService();
    const result: SyncRpcResult = {
      status: 'unauthorized',
      reason: 'supabase_client_unavailable',
      raw: null,
    };

    const handled = await service.handle({
      result,
      project: createProject(),
      fromRetryQueue: false,
      enqueueRetry: undefined,
      sourceUserId: 'user-rpc-audit',
      taskIdsToDelete: undefined,
      taskDeleteBaseUpdatedAtMap: undefined,
      operationId: 'op-client-unavailable-no-retry',
      localTimestamp: 1_000,
      lastSyncTimeBefore: '2026-06-27T00:00:00.000Z',
      updatedAtBaseline: '2026-06-27T00:00:00.000Z',
      durableRetryHandler: null,
      normalizeLocalProjectUpdatedAt: vi.fn(),
    });

    expect(handled).toBe(false);
    expect(recordWrite).toHaveBeenCalledWith(expect.objectContaining({
      enteredRetryQueue: false,
      operationId: 'op-client-unavailable-no-retry',
      retryCount: 0,
    }));
  });

  it.each(['applied', 'idempotent-replay'] as const)(
    'keeps a legacy stale %s receipt on the conflict path without acknowledging local changes',
    async status => {
      const recordWrite = vi
        .spyOn(DataSafetyWriteAuditService.prototype, 'recordWrite')
        .mockReturnValue({} as ReturnType<DataSafetyWriteAuditService['recordWrite']>);
      const raw = { status, stale_payload: true, updated_at: '2026-06-27T00:02:00.000Z' };
      const result: SyncRpcResult = {
        status,
        stalePayload: true,
        serverUpdatedAt: raw.updated_at,
        raw,
      };
      const project = createProject();
      const beforeProject = structuredClone(project);
      const enqueueRetry = vi.fn(async () => true);
      const input = createInput(result, { project, enqueueRetry, fromRetryQueue: true });

      await expect(createService().handle(input)).rejects.toMatchObject({
        name: 'PermanentFailureError',
        originalError: { name: 'VersionConflictError', code: 'SYNC_RPC_REMOTE_NEWER' },
        context: {
          status: 'remote-newer',
          reason: 'stale_project_payload',
          remoteUpdatedAt: raw.updated_at,
        },
      });

      expect(input.normalizeLocalProjectUpdatedAt).not.toHaveBeenCalled();
      expect(enqueueRetry).not.toHaveBeenCalled();
      expect(project).toEqual(beforeProject);
      expect(result.status).toBe(status);
      expect(recordWrite).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        ownerUserId: input.sourceUserId,
        operationId: input.operationId,
        updatedAtBaseline: input.updatedAtBaseline,
        enteredRetryQueue: false,
        retryCount: 0,
        lastSyncTimeBefore: input.lastSyncTimeBefore,
        lastSyncTimeAfter: '2026-06-27T00:01:00.000Z',
        rpcResult: expect.objectContaining({
          status: 'remote-newer',
          stalePayload: true,
          reason: 'stale_project_payload',
          remoteUpdatedAt: raw.updated_at,
          raw,
        }),
      }));
      expect(Reflect.get(recordWrite.mock.calls[0][0].rpcResult, 'raw')).toBe(raw);
    },
  );

  it.each(['applied', 'idempotent-replay'] as const)(
    'continues acknowledging a fresh %s receipt',
    async status => {
      const recordWrite = vi
        .spyOn(DataSafetyWriteAuditService.prototype, 'recordWrite')
        .mockReturnValue({} as ReturnType<DataSafetyWriteAuditService['recordWrite']>);
      const result: SyncRpcResult = {
        status,
        stalePayload: false,
        serverUpdatedAt: '2026-06-27T00:02:00.000Z',
        raw: { status, stale_payload: false },
      };
      const input = createInput(result);

      await expect(createService().handle(input)).resolves.toBe(true);

      expect(input.normalizeLocalProjectUpdatedAt).toHaveBeenCalledExactlyOnceWith(
        input.project,
        result.serverUpdatedAt,
      );
      expect(recordWrite).toHaveBeenCalledWith(expect.objectContaining({
        rpcResult: result,
        enteredRetryQueue: false,
      }));
    },
  );

  it('keeps an explicit remote timestamp and server rejection reason for a stale replay', async () => {
    const recordWrite = vi
      .spyOn(DataSafetyWriteAuditService.prototype, 'recordWrite')
      .mockReturnValue({} as ReturnType<DataSafetyWriteAuditService['recordWrite']>);
    const result: SyncRpcResult = {
      status: 'idempotent-replay',
      stalePayload: true,
      remoteUpdatedAt: '2026-06-27T00:01:30.000Z',
      serverUpdatedAt: '2026-06-27T00:02:00.000Z',
      reason: 'legacy_stale_project',
      raw: { status: 'applied', stale_payload: true },
    };
    const input = createInput(result);

    await expect(createService().handle(input)).rejects.toMatchObject({
      context: {
        status: 'remote-newer',
        reason: result.reason,
        remoteUpdatedAt: result.remoteUpdatedAt,
      },
    });

    expect(input.normalizeLocalProjectUpdatedAt).not.toHaveBeenCalled();
    expect(recordWrite.mock.calls[0][0].rpcResult).toMatchObject({
      raw: result.raw,
      remoteUpdatedAt: result.remoteUpdatedAt,
      reason: result.reason,
    });
  });

  it('retains the project RPC conflict receipt without a second low-level toast', async () => {
    const warning = vi.fn();
    const service = createService(undefined, warning);
    const input = createInput({ status: 'remote-newer', remoteUpdatedAt: '2026-12-01T10:00:00Z', raw: { status: 'remote-newer' } });
    await expect(service.handle(input)).rejects.toMatchObject({
      isPermanentFailure: true, originalError: { code: 'SYNC_RPC_REMOTE_NEWER' },
      context: { projectId: input.project.id, remoteUpdatedAt: '2026-12-01T10:00:00Z' },
    });
    expect(warning).not.toHaveBeenCalled();
  });

  it('does not invent a remote timestamp when a stale receipt omits one', async () => {
    vi.spyOn(DataSafetyWriteAuditService.prototype, 'recordWrite')
      .mockReturnValue({} as ReturnType<DataSafetyWriteAuditService['recordWrite']>);
    const result: SyncRpcResult = {
      status: 'applied', stalePayload: true, raw: { status: 'applied', stale_payload: true },
    };
    const input = createInput(result);

    await expect(createService().handle(input)).rejects.toMatchObject({
      context: { status: 'remote-newer', remoteUpdatedAt: undefined },
    });

    expect(input.normalizeLocalProjectUpdatedAt).not.toHaveBeenCalled();
    expect(input.project.updatedAt).toBe(input.updatedAtBaseline);
  });

  it('exports and restores the stale conflict receipt under the original operation identity', async () => {
    const sourceUserId = 'project-stale-result-audit-owner';
    const persistence = new DataSafetyAuditPersistence();
    const raw = {
      operation_id: 'op-project-stale-audit-export',
      status: 'applied',
      stale_payload: true,
      updated_at: '2026-06-27T00:02:00.000Z',
    };
    const input = createInput({
      status: 'applied', stalePayload: true, serverUpdatedAt: raw.updated_at, raw,
    }, { sourceUserId, operationId: raw.operation_id });

    try {
      const service = createService({ lastSyncTime: '2026-06-27T00:00:00.000Z' });
      await expect(service.handle(input)).rejects.toMatchObject({
        originalError: { name: 'VersionConflictError' },
      });

      const exported = persistence.loadForExport(sourceUserId);
      expect(exported.lastWriteExplain).toMatchObject({
        operationId: raw.operation_id,
        actor: { sourceUserId },
        updatedAtBaseline: input.updatedAtBaseline,
        rpcResult: { status: 'remote-newer', stalePayload: true, raw },
        lwwDecision: { decision: 'remote-kept', reason: 'remote-newer' },
        lastSyncTime: { advanced: false },
      });
      expect(exported.replayLog).toHaveLength(1);
      expect(exported.replayLog[0]).toMatchObject({
        operationId: raw.operation_id,
        rpc: { status: 'remote-newer', stalePayload: true, raw },
        lww: { decision: 'remote-kept' },
      });
      localStorage.removeItem(`nanoflow.data-safety-audit.${sourceUserId}`);
      expect(persistence.loadForExport(sourceUserId).replayLog).toEqual([]);
      expect(persistence.save(sourceUserId, exported)).toBe(true);
      expect(persistence.loadForExport(sourceUserId)).toEqual(exported);
    } finally {
      localStorage.removeItem(`nanoflow.data-safety-audit.${sourceUserId}`);
    }
  });
});
