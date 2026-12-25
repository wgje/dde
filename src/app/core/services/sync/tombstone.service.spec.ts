import { DestroyRef, Injector } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoggerService } from '../../../../services/logger.service';
import { RequestThrottleService } from '../../../../services/request-throttle.service';
import { AttachmentCleanupOutboxService } from '../../../../services/attachment-cleanup-outbox.service';
import { SessionRuntimeResetRegistry } from '../../../../services/session-runtime-reset.service';
import { resetBrowserNetworkSuspensionTrackingForTests } from '../../../../utils/browser-network-suspension';
import { TombstoneService } from './tombstone.service';

function createPagedTombstoneQuery(
  rows: Array<{ task_id: string; deleted_at: string | null }>,
  limits: number[],
) {
  let offset = 0;
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    abortSignal: vi.fn(),
    or: vi.fn(),
    order: vi.fn(),
    limit: vi.fn(async (count: number) => {
      limits.push(count);
      const from = offset;
      offset += count;
      return { data: rows.slice(from, from + count), error: null };
    }),
  };

  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.abortSignal.mockReturnValue(query);
  query.or.mockReturnValue(query);
  query.order.mockReturnValue(query);

  return query;
}

describe('TombstoneService', () => {
  beforeEach(() => {
    resetBrowserNetworkSuspensionTrackingForTests();
    localStorage.clear();
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    resetBrowserNetworkSuspensionTrackingForTests();
  });

  describe('batch tombstone request scope', () => {
    const cleanup: Array<() => void> = [];

    function createService() {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      return Injector.create({
        providers: [
          TombstoneService,
          RequestThrottleService,
          SessionRuntimeResetRegistry,
          { provide: DestroyRef, useValue: { onDestroy: (callback: () => void) => cleanup.push(callback) } },
          { provide: LoggerService, useValue: { category: () => logger } },
          { provide: AttachmentCleanupOutboxService, useValue: {} },
        ],
      }).get(TombstoneService);
    }

    afterEach(() => cleanup.splice(0).forEach(dispose => dispose()));

    function batchResponse(projectId: string, taskId: string) {
      return {
        data: {
          task_tombstones: [{ project_id: projectId, task_id: taskId, deleted_at: '2026-12-24T09:00:00Z' }],
          connection_tombstones: [{ project_id: projectId, connection_id: 'removed-' + projectId }],
        },
        error: null,
      };
    }

    it('does not merge requests for different project sets into the same result', async () => {
      const service = createService();
      const rpc = vi.fn(async (_name: string, { p_project_ids: [projectId] }: { p_project_ids: string[] }) =>
        batchResponse(projectId, 'removed-task-' + projectId));
      const client = { rpc } as never;

      await expect(Promise.all([
        service.batchPreloadTombstones(['project-a'], client),
        service.batchPreloadTombstones(['project-b'], client),
      ])).resolves.toEqual([true, true]);

      expect(rpc.mock.calls.map(([, args]) => args.p_project_ids)).toEqual([['project-a'], ['project-b']]);
      expect(service.getCachedTombstoneIds('project-b')).toEqual(new Set(['removed-task-project-b']));
      expect(service.getConnectionTombstoneCache('project-b')).toEqual(new Set(['removed-project-b']));
    });

    it('does not cache an empty project from a partial batch response', async () => {
      const service = createService();
      const rpc = vi.fn().mockResolvedValue({ data: { task_tombstones: [] }, error: null });

      await expect(service.batchPreloadTombstones(['project-a'], { rpc } as never)).resolves.toBe(false);
      expect(service.getCachedTombstoneIds('project-a')).toBeNull();
      expect(service.getConnectionTombstoneCache('project-a')).toBeNull();
    });

    it('does not cache an empty project from another project’s response', async () => {
      const service = createService();
      const rpc = vi.fn().mockResolvedValue(batchResponse('other-project', 'removed-task'));

      await expect(service.batchPreloadTombstones(['project-a'], { rpc } as never)).resolves.toBe(false);
      expect(service.getCachedTombstoneIds('project-a')).toBeNull();
      expect(service.getConnectionTombstoneCache('project-a')).toBeNull();
    });

    it('reads tombstones again when a full-project read requires fresh evidence', async () => {
      const service = createService();
      const deletedAt = '2026-12-24T09:00:00Z';
      const from = vi.fn()
        .mockReturnValueOnce(createPagedTombstoneQuery([], []))
        .mockReturnValueOnce(createPagedTombstoneQuery([{ task_id: 'newly-deleted', deleted_at: deletedAt }], []));
      const client = { from } as never;

      await expect(service.getTombstonesWithCache('project-a', client))
        .resolves.toEqual({ data: [], error: null });
      await expect(service.getTombstonesWithCache('project-a', client, { forceRemote: true }))
        .resolves.toEqual({ data: [{ task_id: 'newly-deleted', deleted_at: deletedAt }], error: null });
      expect(from).toHaveBeenCalledTimes(2);
    });

    it('does not publish or cache a result captured before invalidation', async () => {
      const service = createService();
      let releaseOld!: (result: ReturnType<typeof batchResponse>) => void;
      const firstReply = new Promise<ReturnType<typeof batchResponse>>(resolve => { releaseOld = resolve; });
      const rpc = vi.fn()
        .mockReturnValueOnce(firstReply)
        .mockResolvedValueOnce(batchResponse('project-a', 'newly-deleted'));
      const client = { rpc } as never;

      const oldRead = service.batchPreloadTombstones(['project-a'], client);
      await vi.waitFor(() => expect(rpc).toHaveBeenCalledOnce());
      service.invalidateTombstoneCache('project-a');
      const newRead = service.batchPreloadTombstones(['project-a'], client);
      releaseOld(batchResponse('project-a', 'deleted-before-invalidation'));

      await expect(Promise.all([oldRead, newRead])).resolves.toEqual([false, true]);
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(service.getCachedTombstoneIds('project-a')).toEqual(new Set(['newly-deleted']));
    });
  });

  it('getTombstonesWithCache 应分页加载超过 1000 条 task tombstones', async () => {
    const rows = Array.from({ length: 1001 }, (_, index) => ({
      task_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      deleted_at: new Date(Date.UTC(2026, 5, 9, 0, 0, index)).toISOString(),
    }));
    const limits: number[] = [];
    const query = createPagedTombstoneQuery(rows, limits);
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'task_tombstones') return query;
        throw new Error(`unexpected table ${table}`);
      }),
    };

    const injector = Injector.create({
      providers: [
        { provide: TombstoneService, useClass: TombstoneService },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              info: vi.fn(),
              warn: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
        {
          provide: RequestThrottleService,
          useValue: {
            execute: vi.fn(async (_key: string, operation: () => Promise<unknown>) => operation()),
          },
        },
        {
          provide: AttachmentCleanupOutboxService,
          useValue: {
            enqueuePaths: vi.fn().mockResolvedValue([]),
            removePendingCleanups: vi.fn().mockResolvedValue(undefined),
          },
        },
        SessionRuntimeResetRegistry,
      ],
    });

    const service = injector.get(TombstoneService);
    const controller = new AbortController();
    const result = await service.getTombstonesWithCache(
      'project-1', client as never, { signal: controller.signal },
    );

    expect(result.error).toBeNull();
    expect(result.data).toHaveLength(1001);
    expect(result.data?.[1000]?.task_id).toBe('00000000-0000-4000-8000-000000001000');
    expect(limits).toEqual([1000, 1000]);
    expect(query.order).toHaveBeenCalledWith('deleted_at', { ascending: true });
    expect(query.order).toHaveBeenCalledWith('task_id', { ascending: true });
    expect(query.abortSignal).toHaveBeenCalledWith(controller.signal);
  });

  it('deleteAttachmentFilesFromStorage client 缺失时仍先持久化附件清理 outbox', async () => {
    const enqueuePaths = vi.fn().mockResolvedValue([]);
    const removePendingCleanups = vi.fn().mockResolvedValue(undefined);
    const injector = Injector.create({
      providers: [
        { provide: TombstoneService, useClass: TombstoneService },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              info: vi.fn(),
              warn: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
        {
          provide: RequestThrottleService,
          useValue: {
            execute: vi.fn(async (_key: string, operation: () => Promise<unknown>) => operation()),
          },
        },
        { provide: AttachmentCleanupOutboxService, useValue: { enqueuePaths, removePendingCleanups } },
        SessionRuntimeResetRegistry,
      ],
    });
    const service = injector.get(TombstoneService);

    await service.deleteAttachmentFilesFromStorage(null, [
      'user1/proj1/task1/attachment-a.png',
    ]);

    expect(enqueuePaths).toHaveBeenCalledWith(
      ['user1/proj1/task1/attachment-a.png'],
      { ownerUserId: 'user1' },
    );
    expect(removePendingCleanups).not.toHaveBeenCalled();
  });

  it('deleteAttachmentFilesFromStorage 远端失败时保留 cleanup outbox 待恢复', async () => {
    const enqueuePaths = vi.fn(async (paths: string[], options: { ownerUserId: string }) => paths.map(path => ({ path, ownerUserId: options.ownerUserId, operationId: 'tombstone-cleanup-operation' })));
    const removePendingCleanups = vi.fn().mockResolvedValue(undefined);
    const remove = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'storage timeout' },
    });
    const client = {
      rpc: vi.fn(async (_name: string, args: Record<string, unknown>) => ({ data: {
        status: 'retired', ownerId: args['p_owner_id'], objects: (args['p_objects'] as Array<{ object_path: string; operation_id: string }>).map(row => ({ path: row.object_path, operationId: row.operation_id, status: 'retired' })),
      }, error: null })),
      storage: {
        from: vi.fn(() => ({ remove })),
      },
    };
    const injector = Injector.create({
      providers: [
        { provide: TombstoneService, useClass: TombstoneService },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              info: vi.fn(),
              warn: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
        {
          provide: RequestThrottleService,
          useValue: {
            execute: vi.fn(async (_key: string, operation: () => Promise<unknown>) => operation()),
          },
        },
        { provide: AttachmentCleanupOutboxService, useValue: { enqueuePaths, removePendingCleanups } },
        SessionRuntimeResetRegistry,
      ],
    });
    const service = injector.get(TombstoneService);

    await service.deleteAttachmentFilesFromStorage(client as never, [
      'user1/proj1/task1/attachment-a.png',
    ]);

    expect(enqueuePaths).toHaveBeenCalledWith(
      ['user1/proj1/task1/attachment-a.png'],
      { ownerUserId: 'user1' },
    );
    expect(remove).toHaveBeenCalledWith([
      'user1/proj1/task1/attachment-a.png',
    ]);
    expect(removePendingCleanups).not.toHaveBeenCalled();
  });
});
