/**
 * TaskSyncOperationsService 单元测试
 */

import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TaskSyncOperationsService } from './task-sync-operations.service';
import { SupabaseClientService } from '../../../../services/supabase-client.service';
import { LoggerService } from '../../../../services/logger.service';
import { ToastService } from '../../../../services/toast.service';
import { RequestThrottleService } from '../../../../services/request-throttle.service';
import { ClockSyncService } from '../../../../services/clock-sync.service';
import { SyncOperationHelperService } from './sync-operation-helper.service';
import { SessionManagerService } from './session-manager.service';
import { TombstoneService } from './tombstone.service';
import { ProjectDataService } from './project-data.service';
import { RetryQueueService } from './retry-queue.service';
import { SyncStateService } from './sync-state.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { SyncRpcClientService, type SyncRpcResult } from '../../../../services/sync-rpc-client.service';
import { DataSafetyAuditPersistence } from '../../../../services/data-safety-audit-persistence';
import { Task } from '../../../../models';
import { createTask as createConflictTask } from './retry-queue-test-data.spec-helpers';
import { TaskStore } from '../../state/stores';
import { TaskDeleteConflictCaptureService } from './task-delete-conflict-capture.service';
import { resetBrowserNetworkSuspensionTrackingForTests } from '../../../../utils/browser-network-suspension';
import {
  registerTaskSyncOperationsBrowserSuspensionSpecs,
  type TaskSyncOperationsBrowserSuspensionSpecContext,
} from './task-sync-operations-browser-suspension.spec-helpers';
import {
  registerTaskSyncOperationsDeleteRpcSpecs,
  type TaskSyncOperationsDeleteRpcSpecContext,
} from './task-sync-operations-delete-rpc.spec-helpers';
import {
  registerTaskSyncOperationsPositionSpecs,
  type TaskSyncOperationsPositionSpecContext,
} from './task-sync-operations-position.spec-helpers';
import {
  registerTaskSyncOperationsRpcUpsertSpecs,
  type TaskSyncOperationsRpcUpsertSpecContext,
} from './task-sync-operations-rpc-upsert.spec-helpers';
import {
  registerTaskSyncOperationsRetryGuardSpecs,
  type TaskSyncOperationsRetryGuardSpecContext,
} from './task-sync-operations-retry-guard.spec-helpers';

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

function createSyncRpcResult(overrides: Partial<SyncRpcResult> = {}): SyncRpcResult {
  return {
    status: 'applied',
    raw: {},
    ...overrides,
  };
}

function taskUuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`;
}

const upsertTaskRpcMock = vi.fn<SyncRpcClientService['upsertTask']>();
const deleteTasksRpcMock = vi.fn<SyncRpcClientService['deleteTasks']>();
const checkProtocolMock = vi.fn<SyncRpcClientService['checkProtocol']>();
const isSyncRpcFeatureEnabledMock = vi.fn(() => false);
const isSyncRpcClientRejectedMock = vi.fn(() => false);

describe('TaskSyncOperationsService', () => {
  let service: TaskSyncOperationsService;
  let upsertPayload: Record<string, unknown> | null;
  let taskFreshnessResult: { data: { id: string; updated_at: string | null; deleted_at: string | null } | null; error: unknown | null };
  let taskInsertResult: { data: { updated_at: string } | null; error: unknown | null };
  let taskUpdateResult: { data: { updated_at: string } | null; error: unknown | null };
  let syncStateSnapshot: { lastSyncTime: string | null; pendingCount: number };
  const mockProjectDataService = {
    rowToTask: vi.fn((row: Task) => row),
  };
  const mockTombstoneService = {
    addLocalTombstones: vi.fn(),
    invalidateCache: vi.fn(),
    deleteAttachmentFilesFromStorage: vi.fn().mockResolvedValue(undefined),
    getTombstonesWithCache: vi.fn().mockResolvedValue({ data: [], error: null }),
    getLocalTombstones: vi.fn(() => new Set<string>()),
    getLocalTombstoneTimestamp: vi.fn((_projectId: string, _taskId: string): number | undefined => undefined),
    clearLocalTombstones: vi.fn(),
    shouldMaterializeTaskDeletion: vi.fn((updatedAt: string | undefined | null, tombstoneTimestamp?: number) => {
      if (tombstoneTimestamp === undefined) {
        return false;
      }
      if (!updatedAt) {
        return true;
      }
      return new Date(updatedAt).getTime() <= tombstoneTimestamp;
    }),
  };
  const mockRetryQueue = {
    checkCircuitBreaker: vi.fn(() => true),
    add: vi.fn(() => true),
    addDurably: vi.fn(async () => true),
    hasEntity: vi.fn((_type: string, _entityId: string) => false),
    length: 0,
    recordCircuitSuccess: vi.fn(),
    recordCircuitFailure: vi.fn(),
    commitTaskReplay: vi.fn(async () => ({ status: 'committed' as const })),
    removeByEntities: vi.fn((_entityType: string, _entityIds: string[]): string[] => []),
    removeConnectionsReferencingTasks: vi.fn((_projectId: string, _taskIds: string[]): string[] => []),
  };
  const mockSyncRpcClient: {
    isFeatureEnabled: typeof isSyncRpcFeatureEnabledMock;
    isClientRejected: typeof isSyncRpcClientRejectedMock;
    checkProtocol: typeof checkProtocolMock;
    isProtocolProbeTemporarilyUnavailable: ReturnType<typeof vi.fn<() => boolean>>;
    upsertTask: typeof upsertTaskRpcMock;
    deleteTasks: typeof deleteTasksRpcMock;
  } = {
    isFeatureEnabled: isSyncRpcFeatureEnabledMock,
    isClientRejected: isSyncRpcClientRejectedMock,
    checkProtocol: checkProtocolMock,
    isProtocolProbeTemporarilyUnavailable: vi.fn<() => boolean>(),
    upsertTask: upsertTaskRpcMock,
    deleteTasks: deleteTasksRpcMock,
  };
  const mockSyncState = {
    isSessionExpired: vi.fn(() => false),
    syncState: vi.fn(() => syncStateSnapshot),
    advanceLastSyncTimeIfIdle: vi.fn((lastSyncTime: string) => {
      syncStateSnapshot = { ...syncStateSnapshot, lastSyncTime };
      return true;
    }),
    setPendingCount: vi.fn(),
    setSyncError: vi.fn(),
    setLastSyncTime: vi.fn((lastSyncTime: string | null) => {
      syncStateSnapshot = { ...syncStateSnapshot, lastSyncTime };
    }),
  };
  const mockTaskStore = {
    getTask: vi.fn(),
    setTask: vi.fn(),
  };
  const mockTaskDeleteConflictCapture = {
    capture: vi.fn(async () => true),
  };
  const mockSessionManager = {
    tryRefreshSession: vi.fn(async () => false),
    handleSessionExpired: vi.fn(() => {
      throw new Error('Session expired');
    }),
    isSessionExpiredError: vi.fn((_error?: any) => false),
    handleAuthErrorWithRefresh: vi.fn(async () => false),
    isRlsPolicyViolation: vi.fn((_error?: any) => false),
  };

  function getRetryGuardSpecContext(): TaskSyncOperationsRetryGuardSpecContext {
    return {
      service,
      getUpsertPayload: () => upsertPayload,
      mockClient,
      mockRetryQueue,
      mockSessionManager,
      mockSyncRpcClient,
      mockSyncState,
      mockTaskStore,
      deleteTasksRpcMock,
    };
  }

  function getBrowserSuspensionSpecContext(): TaskSyncOperationsBrowserSuspensionSpecContext {
    return {
      service,
      setVisibilityState,
      mockClient,
      mockLogger,
      mockRetryQueue,
      mockSessionManager,
      mockTombstoneService,
    };
  }

  function getPositionSpecContext(): TaskSyncOperationsPositionSpecContext {
    return {
      service,
      createSyncRpcResult,
      mockClient,
      mockSyncRpcClient,
      mockTaskStore,
    };
  }

  function getRpcUpsertSpecContext(): TaskSyncOperationsRpcUpsertSpecContext {
    return {
      service,
      getUpsertPayload: () => upsertPayload,
      loadDataSafetyAudit: ownerUserId => new DataSafetyAuditPersistence().load(ownerUserId),
      createSyncRpcResult,
      mockClient,
      mockSupabaseClient,
      mockSyncRpcClient,
      mockRetryQueue,
      mockSyncState,
      mockTaskStore,
    };
  }

  function getDeleteRpcSpecContext(): TaskSyncOperationsDeleteRpcSpecContext {
    return {
      service,
      getUpsertPayload: () => upsertPayload,
      loadDataSafetyAudit: ownerUserId => new DataSafetyAuditPersistence().load(ownerUserId),
      createSyncRpcResult,
      mockClient,
      mockSyncRpcClient,
      mockTaskStore,
      mockRetryQueue,
      mockTombstoneService,
      mockTaskDeleteConflictCapture,
    };
  }

  const mockLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  function defaultMockClientFrom(table: string) {
    if (table === 'task_tombstones') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          })),
        })),
      };
    }

    if (table === 'tasks') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            in: vi.fn(async (_column: string, ids: string[]) => ({
              data: ids.map(id => ({ id })),
              error: null,
            })),
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => taskFreshnessResult),
            })),
          })),
        })),
        update: vi.fn((payload: Record<string, unknown>) => {
          upsertPayload = payload;
          return {
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                eq: vi.fn(() => ({
                  select: vi.fn(() => ({
                    maybeSingle: vi.fn(async () => taskUpdateResult),
                  })),
                })),
              })),
            })),
          } as unknown as Record<string, unknown>;
        }),
        insert: vi.fn((payload: Record<string, unknown>) => {
          upsertPayload = payload;
          return {
            select: vi.fn(() => ({
              maybeSingle: vi.fn(async () => taskInsertResult),
            })),
          };
        }),
      };
    }

    throw new Error(`Unexpected table: ${table}`);
  }

  const mockClient = {
    auth: {
      getSession: vi.fn(async () => ({ data: { session: { user: { id: 'user-1' } } } })),
    },
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'purge_tasks_v3') {
        return {
          data: { purged_count: 1, attachment_paths: [] },
          error: null,
          args,
        };
      }

      if (fn === 'purge_tasks_v2') {
        return { data: 1, error: null, args };
      }

      throw new Error(`Unexpected rpc: ${fn}`);
    }),
    from: vi.fn(defaultMockClientFrom) as any,
  };

  const mockSupabaseClient = {
    isConfigured: true,
    client: vi.fn(() => mockClient as any),
  };

  beforeEach(() => {
    upsertPayload = null;
    syncStateSnapshot = { lastSyncTime: null, pendingCount: 0 };
    vi.clearAllMocks();
    localStorage.clear();
    resetBrowserNetworkSuspensionTrackingForTests();
    setVisibilityState('visible');
    mockClient.from.mockReset();
    mockClient.from.mockImplementation(defaultMockClientFrom);
    mockClient.auth.getSession.mockReset();
    mockClient.auth.getSession.mockImplementation(async () => ({
      data: { session: { user: { id: 'user-1' } } },
    }));
    mockSupabaseClient.isConfigured = true;
    mockSupabaseClient.client.mockReset();
    mockSupabaseClient.client.mockImplementation(() => mockClient as any);
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    mockSyncRpcClient.isClientRejected.mockReturnValue(false);
    mockSyncRpcClient.checkProtocol.mockImplementation(async () => null);
    mockSyncRpcClient.isProtocolProbeTemporarilyUnavailable.mockReturnValue(false);
    taskFreshnessResult = { data: null, error: null };
    taskInsertResult = { data: { updated_at: new Date().toISOString() }, error: null };
    taskUpdateResult = { data: { updated_at: new Date().toISOString() }, error: null };
    const defaultUpsertTaskRpcResult: SyncRpcResult = createSyncRpcResult({ entityId: 'task-1' });
    mockSyncRpcClient.upsertTask.mockReset();
    mockSyncRpcClient.upsertTask.mockImplementation(async () => defaultUpsertTaskRpcResult);
    mockTaskStore.getTask.mockReturnValue(undefined);
    mockTaskStore.setTask.mockReset();
    const defaultDeleteTasksRpcResult: SyncRpcResult = createSyncRpcResult({
      entityId: 'project-1',
      affectedCount: 1,
      attachmentPaths: [] as string[],
    });
    mockSyncRpcClient.deleteTasks.mockImplementation(async () => defaultDeleteTasksRpcResult);
    mockClient.rpc.mockImplementation(async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'purge_tasks_v3') {
        return {
          data: { purged_count: 1, attachment_paths: [] },
          error: null,
          args,
        };
      }

      if (fn === 'purge_tasks_v2') {
        return { data: 1, error: null, args };
      }

      throw new Error(`Unexpected rpc: ${fn}`);
    });

    TestBed.configureTestingModule({
      providers: [
        TaskSyncOperationsService,
        {
          provide: SupabaseClientService,
          useValue: mockSupabaseClient,
        },
        {
          provide: LoggerService,
          useValue: {
            category: vi.fn(() => mockLogger),
          },
        },
        { provide: ToastService, useValue: { warning: vi.fn() } },
        {
          provide: RequestThrottleService,
          useValue: {
            execute: vi.fn(async (_key: string, fn: () => Promise<void>) => await fn()),
          },
        },
        {
          provide: ClockSyncService,
          useValue: {
            isLocalNewer: vi.fn((left: string, right: string) => new Date(left).getTime() > new Date(right).getTime()),
            compareTimestamps: vi.fn((left: string, right: string) => new Date(left).getTime() - new Date(right).getTime()),
            ensureSynced: vi.fn().mockResolvedValue({ reliable: true }),
            recordServerTimestamp: vi.fn(),
          },
        },
        { provide: TaskStore, useValue: mockTaskStore },
        {
          provide: SyncOperationHelperService,
          useValue: {
            retryWithBackoff: vi.fn(async (fn: () => Promise<void>) => await fn()),
          },
        },
        {
          provide: SessionManagerService,
          useValue: mockSessionManager,
        },
        {
          provide: TombstoneService,
          useValue: mockTombstoneService,
        },
        { provide: ProjectDataService, useValue: mockProjectDataService },
        {
          provide: RetryQueueService,
          useValue: mockRetryQueue,
        },
        { provide: SyncRpcClientService, useValue: mockSyncRpcClient },
        { provide: TaskDeleteConflictCaptureService, useValue: mockTaskDeleteConflictCapture },
        {
          provide: SyncStateService,
          useValue: mockSyncState,
        },
        {
          provide: SentryLazyLoaderService,
          useValue: {
            captureException: vi.fn(),
            captureMessage: vi.fn(),
            captureExpectedState: vi.fn(),
          },
        },
      ],
    });

    service = TestBed.inject(TaskSyncOperationsService);
  });

  registerTaskSyncOperationsPositionSpecs(getPositionSpecContext);

  it('returns structured permanent task conflict without publishing a low-level toast', async () => {
    const conflict = Object.assign(new Error('remote version changed'), {
      name: 'VersionConflictError', errorType: 'VersionConflictError', code: 'TASK_REMOTE_NEWER', isRetryable: false,
      details: { operationId: 'op-task-notification', remoteUpdatedAt: '2026-12-01T10:00:00Z' },
    });
    vi.mocked(TestBed.inject(RequestThrottleService).execute).mockRejectedValueOnce(conflict);
    const task = createConflictTask('low-level-toast');
    await expect(service.pushTask(task, 'project-1', false, false, 'user-1', false, 'task_full_upsert', 'op-task-notification'))
      .rejects.toMatchObject({ isPermanentFailure: true, originalError: conflict, context: { taskId: task.id, projectId: 'project-1' } });
    expect(TestBed.inject(ToastService).warning).not.toHaveBeenCalled();
    expect(TestBed.inject(SentryLazyLoaderService).captureExpectedState).toHaveBeenCalledWith(
      'pushTask',
      'conflict',
      expect.objectContaining({ taskId: task.id, projectId: 'project-1' }),
    );
    expect(TestBed.inject(SentryLazyLoaderService).captureMessage).not.toHaveBeenCalled();
    expect(mockRetryQueue.addDurably).not.toHaveBeenCalled();
  });

  it('sourceUserId 与当前会话不匹配时应拒绝写云端并按原 owner 入队', async () => {
    const task: Task = {
      id: 'task-owner-mismatch',
      title: '任务 owner mismatch',
      content: '内容',
      stage: 0,
      parentId: null,
      order: 0,
      rank: 10000,
      status: 'active',
      x: 0,
      y: 0,
      displayId: 'T-2',
      createdDate: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      deletedAt: null,
    };
    mockClient.auth.getSession.mockResolvedValueOnce({
      data: { session: { user: { id: 'user-2' } } },
    });

    const result = await service.pushTask(task, 'project-1', false, false, 'user-1');

    expect(result).toBe(false);
    expect(upsertPayload).toBeNull();
    expect(mockRetryQueue.addDurably).toHaveBeenCalledWith(
      'task',
      'upsert',
      task,
      'project-1',
      'user-1',
      undefined,
      undefined,
      undefined,
      undefined,
    );
  });

  it('pushTask 缺少 operationId 时不应现场生成临时 RPC 写入，应先持久化到 RetryQueue', async () => {
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const task: Task = {
      id: 'task-missing-operation-id',
      title: '缺少 operationId 的任务',
      content: '内容',
      stage: 0,
      parentId: null,
      order: 0,
      rank: 10000,
      status: 'active',
      x: 0,
      y: 0,
      displayId: 'T-MISSING-OP',
      createdDate: new Date().toISOString(),
      deletedAt: null,
      updatedAt: '2026-06-29T00:00:00.000Z',
    };

    const result = await service.pushTask(
      task,
      'project-1',
      true,
      false,
      'user-1',
      false,
      'task_structure_update',
    );

    expect(result).toBe(false);
    expect(mockSyncRpcClient.upsertTask).not.toHaveBeenCalled();
    expect(upsertPayload).toBeNull();
    expect(mockRetryQueue.addDurably).toHaveBeenCalledWith(
      'task',
      'upsert',
      task,
      'project-1',
      'user-1',
      undefined,
      'task_structure_update',
      undefined,
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
    );
  });

  it('pullTasks 不应把 updatedAt 晚于 tombstone deleted_at 的恢复任务重新标记为删除', async () => {
    const restoredTask = {
      id: 'task-restored',
      title: '任务',
      content: '内容',
      stage: 1,
      parentId: null,
      order: 0,
      rank: 10000,
      status: 'active',
      x: 0,
      y: 0,
      updatedAt: '2026-04-23T01:00:00.000Z',
      createdDate: '2026-04-23T00:00:00.000Z',
      deletedAt: null,
      displayId: 'T-RESTORE',
      attachments: [],
      tags: [],
    } satisfies Task;

    mockClient.from.mockImplementationOnce((table: string) => {
      if (table === 'tasks') {
        return {
          select: vi.fn(() => {
            const query = {
              eq: vi.fn(() => query),
              order: vi.fn(() => query),
              range: vi.fn(async () => ({ data: [restoredTask], error: null })),
              limit: vi.fn(async () => ({ data: [restoredTask], error: null })),
            };
            return query;
          }),
        };
      }

      throw new Error(`Unexpected table: ${table}`);
    });
    mockTombstoneService.getTombstonesWithCache.mockResolvedValueOnce({
      data: [{ task_id: 'task-restored', deleted_at: '2026-04-23T00:00:00.000Z' }],
      error: null,
    });

    const result = await service.pullTasks('project-1');

    expect(result).toHaveLength(1);
    expect(result[0]?.deletedAt).toBeNull();
  });

  it('getTombstoneIdsWithStatus 应返回本地与远端 tombstone 的 deleted_at 水位', async () => {
    mockTombstoneService.getLocalTombstones.mockReturnValueOnce(new Set(['task-local']));
    mockTombstoneService.getLocalTombstoneTimestamp.mockReturnValueOnce(
      Date.parse('2026-04-22T00:00:00.000Z'),
    );
    mockTombstoneService.getTombstonesWithCache.mockResolvedValueOnce({
      data: [
        { task_id: 'task-remote', deleted_at: '2026-04-23T00:00:00.000Z' },
        { task_id: 'task-remote-missing-deleted-at', deleted_at: null },
      ],
      error: null,
    });

    const result = await service.getTombstoneIdsWithStatus('project-1');

    expect(result.ids).toEqual(new Set([
      'task-local',
      'task-remote',
      'task-remote-missing-deleted-at',
    ]));
    expect(result.deletedAtByTaskId?.get('task-local')).toBe(Date.parse('2026-04-22T00:00:00.000Z'));
    expect(result.deletedAtByTaskId?.get('task-remote')).toBe(Date.parse('2026-04-23T00:00:00.000Z'));
    expect(result.deletedAtByTaskId?.has('task-remote-missing-deleted-at')).toBe(false);
  });

  it.each([true, false])('pullTasks preserves keyset coverage (bounded by a timestamp: %s)', async bounded => {
    const since = '2026-06-09T00:01:00.000Z';
    const rows = Array.from({ length: 1001 }, (_, index) => ({
      id: taskUuid(index),
      title: `Task ${index}`,
      content: `Content ${index}`,
      stage: 0,
      parentId: null,
      order: index,
      rank: 10000 + index,
      status: 'active',
      x: 0,
      y: 0,
      displayId: `T-${index}`,
      createdDate: '2026-06-09T00:00:00.000Z',
      deletedAt: null,
      updatedAt: since,
      updated_at: !bounded && index >= 999 ? null : since,
    })) as Array<Task & { updated_at: string | null }>;
    const lowerBounds: Array<{ operator: 'gt' | 'gte'; column: string; value: string }> = [];
    const keysetFilters: string[] = [];
    const orders: Array<{ column: string; ascending: boolean }> = [];

    mockClient.from.mockImplementation((table: string) => {
      if (table === 'tasks') {
        return {
          select: vi.fn(() => {
            let lowerBound: 'gt' | 'gte' | null = null;
            let keysetFilter: string | null = null;
            const visibleRows = () => {
              if (keysetFilter) {
                const cursorId = /id\.gt\.([^)]+)/.exec(keysetFilter)?.[1] ?? '';
                return rows.filter(row => row.id > cursorId);
              }
              if (lowerBound === null) return rows;
              return rows.filter(row => row.updated_at !== null
                && (lowerBound === 'gt' ? row.updated_at > since : row.updated_at >= since));
            };
            const query: Record<string, ReturnType<typeof vi.fn>> = {};
            Object.assign(query, {
              eq: vi.fn(() => query),
              gt: vi.fn((column: string, value: string) => {
                lowerBound = 'gt';
                lowerBounds.push({ operator: 'gt', column, value });
                return query;
              }),
              gte: vi.fn((column: string, value: string) => {
                lowerBound = 'gte';
                lowerBounds.push({ operator: 'gte', column, value });
                return query;
              }),
              or: vi.fn((filter: string) => {
                keysetFilter = filter;
                keysetFilters.push(filter);
                return query;
              }),
              order: vi.fn((column: string, options: { ascending: boolean }) => {
                orders.push({ column, ascending: options.ascending });
                return query;
              }),
              range: vi.fn(async (from: number, to: number) => {
                return { data: visibleRows().slice(from, to + 1), error: null };
              }),
              limit: vi.fn(async (count: number) => ({
                data: visibleRows().slice(0, count),
                error: null,
              })),
            });
            return query;
          }),
        };
      }

      throw new Error(`Unexpected table: ${table}`);
    });
    mockTombstoneService.getTombstonesWithCache.mockResolvedValueOnce({ data: [], error: null });

    const result = await service.pullTasks('project-1', bounded ? since : undefined);

    expect(result).toHaveLength(1001);
    expect(result[0]?.id).toBe(taskUuid(0));
    expect(result[1000]?.id).toBe(taskUuid(1000));
    expect(lowerBounds).toEqual(bounded ? [{ operator: 'gte', column: 'updated_at', value: since }] : []);
    expect(keysetFilters).toEqual([
      bounded
        ? `updated_at.gt.${since},and(updated_at.eq.${since},id.gt.${taskUuid(999)})`
        : `and(updated_at.is.null,id.gt.${taskUuid(999)})`,
    ]);
    expect(orders).toEqual([
      { column: 'updated_at', ascending: true },
      { column: 'id', ascending: true },
      { column: 'updated_at', ascending: true },
      { column: 'id', ascending: true },
    ]);
  });

  it('pullTasks 查询失败时必须抛出，不能伪装成远端空结果', async () => {
    const queryError = { message: 'network failed' };
    mockClient.from.mockImplementationOnce((table: string) => {
      if (table !== 'tasks') throw new Error(`Unexpected table: ${table}`);
      return {
        select: vi.fn(() => {
          const query = {
            eq: vi.fn(() => query),
            order: vi.fn(() => query),
            range: vi.fn(async () => ({ data: null, error: queryError })),
            limit: vi.fn(async () => ({ data: null, error: queryError })),
          };
          return query;
        }),
      };
    });
    mockTombstoneService.getTombstonesWithCache.mockResolvedValueOnce({ data: [], error: null });

    await expect(service.pullTasks('project-1')).rejects.toMatchObject({
      message: 'network failed',
    });
  });

  it('pullTasks tombstone 读取失败时必须抛出，不能冒险复活已删除任务', async () => {
    mockClient.from.mockImplementationOnce((table: string) => {
      if (table !== 'tasks') throw new Error(`Unexpected table: ${table}`);
      return {
        select: vi.fn(() => {
          const query = {
            eq: vi.fn(() => query),
            order: vi.fn(() => query),
            range: vi.fn(async () => ({ data: [], error: null })),
            limit: vi.fn(async () => ({ data: [], error: null })),
          };
          return query;
        }),
      };
    });
    mockTombstoneService.getTombstonesWithCache.mockResolvedValueOnce({
      data: null,
      error: new Error('tombstone read failed'),
    });

    await expect(service.pullTasks('project-1')).rejects.toThrow('tombstone read failed');
  });

  it('pullTasks 行映射失败时必须抛出，不能把损坏行解释为空结果', async () => {
    const row = {
      id: taskUuid(1),
      title: 'Malformed task row',
      content: 'content',
      updated_at: '2026-06-09T00:01:00.000Z',
    };
    mockClient.from.mockImplementationOnce((table: string) => {
      if (table !== 'tasks') throw new Error(`Unexpected table: ${table}`);
      return {
        select: vi.fn(() => {
          const query = {
            eq: vi.fn(() => query),
            order: vi.fn(() => query),
            range: vi.fn(async () => ({ data: [row], error: null })),
            limit: vi.fn(async () => ({ data: [row], error: null })),
          };
          return query;
        }),
      };
    });
    mockTombstoneService.getTombstonesWithCache.mockResolvedValueOnce({ data: [], error: null });
    mockProjectDataService.rowToTask.mockImplementationOnce(() => {
      throw new Error('invalid task row');
    });

    await expect(service.pullTasks('project-1')).rejects.toThrow('invalid task row');
  });

  registerTaskSyncOperationsRpcUpsertSpecs(getRpcUpsertSpecContext);
  registerTaskSyncOperationsDeleteRpcSpecs(getDeleteRpcSpecContext);
  registerTaskSyncOperationsBrowserSuspensionSpecs(getBrowserSuspensionSpecContext);
  registerTaskSyncOperationsRetryGuardSpecs(getRetryGuardSpecContext);
});
