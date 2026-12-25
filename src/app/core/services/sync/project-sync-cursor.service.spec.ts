import { Injector, runInInjectionContext } from '@angular/core';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { FEATURE_FLAGS } from '../../../../config/feature-flags.config';
import type { Connection, Task } from '../../../../models';
import type { ConnectionRow, TaskRow } from '../../../../models/supabase-types';
import { ClockSyncService } from '../../../../services/clock-sync.service';
import { LoggerService } from '../../../../services/logger.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import {
  SessionRuntimeResetRegistry,
  type SessionRuntimeResetReason,
} from '../../../../services/session-runtime-reset.service';
import { SyncCursorPersistenceService } from '../../state/persistence';
import type { ProjectSyncCursor } from '../../state/persistence';
import { ProjectDataService } from './project-data.service';
import { ProjectSyncCursorService } from './project-sync-cursor.service';
import { SessionManagerService } from './session-manager.service';
import { resetBrowserNetworkSuspensionTrackingForTests } from '../../../../utils/browser-network-suspension';

type MutableFeatureFlags = {
  INCREMENTAL_SYNC_ENABLED: boolean;
};

const featureFlags = FEATURE_FLAGS as unknown as MutableFeatureFlags;
const originalIncrementalSync = featureFlags.INCREMENTAL_SYNC_ENABLED;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ProjectSyncCursorService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetBrowserNetworkSuspensionTrackingForTests();
    featureFlags.INCREMENTAL_SYNC_ENABLED = true;
  });

  afterEach(() => {
    resetBrowserNetworkSuspensionTrackingForTests();
    featureFlags.INCREMENTAL_SYNC_ENABLED = originalIncrementalSync;
  });

  it('loads task and connection deltas across Supabase keyset pages', async () => {
    // 增量拉取必须走 (updated_at, id) keyset 翻页：offset 分页在翻页期间
    // 有并发写入时会因行左移静默跳行，被跳过的行随后被游标封口成永久缺口
    const taskRows = Array.from({ length: 1001 }, (_, index) => taskRow(index));
    const connectionRows = Array.from({ length: 1001 }, (_, index) => connectionRow(index));
    const keysetFilters: Record<string, Array<string | null>> = {
      tasks: [],
      connections: [],
    };
    const client = createKeysetPagedClient({ taskRows, connectionRows, keysetFilters });
    const { service } = createService();
    service.getSupabaseClientHandler = vi.fn(async () => client as never);
    service.setLastSyncTime('project-1', '2026-06-09T00:00:00.000Z');

    const drift = await service.checkForDrift('project-1');

    expect(drift.tasks).toHaveLength(1001);
    expect(drift.connections).toHaveLength(1001);
    expect(drift.tasks[0].id).toBe(entityUuid('a', 0));
    expect(drift.tasks[1000].id).toBe(entityUuid('a', 1000));
    expect(drift.connections[1000].id).toBe(entityUuid('b', 1000));
    // 第一页无 keyset（用 effectiveSince 下界），第二页以第 1000 行为锚点
    expect(keysetFilters.tasks).toEqual([
      null,
      `updated_at.gt.${taskRows[999].updated_at},and(updated_at.eq.${taskRows[999].updated_at},id.gt.${taskRows[999].id})`,
    ]);
    expect(keysetFilters.connections).toEqual([
      null,
      `updated_at.gt.${connectionRows[999].updated_at},and(updated_at.eq.${connectionRows[999].updated_at},id.gt.${connectionRows[999].id})`,
    ]);
  });

  it('commitProjectSyncCursor 不应让持久层返回的旧 cursor 回退内存游标', async () => {
    const staleCursor: ProjectSyncCursor = {
      updatedAt: '2026-06-09T00:00:00.000Z',
      entityType: 'task',
      id: 'task-old',
    };
    const freshCursor: ProjectSyncCursor = {
      updatedAt: '2026-06-09T00:05:00.000Z',
      entityType: 'task',
      id: 'task-new',
    };
    const { service, syncCursorPersistence } = createService();
    syncCursorPersistence.commitProjectCursor.mockResolvedValueOnce(staleCursor);

    await service.commitProjectSyncCursor('project-1', freshCursor);

    expect(service.getLastSyncTime('project-1')).toBe(freshCursor.updatedAt);
    expect(service.getProjectSyncCursor('project-1')).toEqual(freshCursor);
  });

  it('commitProjectSyncCursor 在持久层失败时不应推进内存游标', async () => {
    const cursor: ProjectSyncCursor = {
      updatedAt: '2026-06-09T00:05:00.000Z',
      entityType: 'task',
      id: 'task-new',
    };
    const { service, syncCursorPersistence } = createService();
    syncCursorPersistence.commitProjectCursor.mockRejectedValueOnce(new Error('IndexedDB unavailable'));

    await expect(service.commitProjectSyncCursor('project-1', cursor)).rejects.toThrow('IndexedDB unavailable');

    expect(service.getLastSyncTime('project-1')).toBeNull();
    expect(service.getProjectSyncCursor('project-1')).toBeNull();
  });

  it('commitProjectSyncCursor 不应让晚到旧提交覆盖已推进的内存游标', async () => {
    const staleCursor: ProjectSyncCursor = {
      updatedAt: '2026-06-09T00:00:00.000Z',
      entityType: 'task',
      id: 'task-old',
    };
    const freshCursor: ProjectSyncCursor = {
      updatedAt: '2026-06-09T00:05:00.000Z',
      entityType: 'task',
      id: 'task-new',
    };
    const staleCommit = createDeferred<ProjectSyncCursor>();
    const { service, syncCursorPersistence } = createService();
    syncCursorPersistence.commitProjectCursor.mockImplementation(
      async (_projectId, _userId, cursor: ProjectSyncCursor) =>
        cursor.id === 'task-old' ? staleCommit.promise : cursor,
    );

    const lateStaleCommit = service.commitProjectSyncCursor('project-1', staleCursor);
    await service.commitProjectSyncCursor('project-1', freshCursor);

    expect(service.getProjectSyncCursor('project-1')).toEqual(freshCursor);

    staleCommit.resolve(staleCursor);
    await lateStaleCommit;

    expect(service.getLastSyncTime('project-1')).toBe(freshCursor.updatedAt);
    expect(service.getProjectSyncCursor('project-1')).toEqual(freshCursor);
  });

  it('owner switch should reload the cursor from the new owner persistence scope', async () => {
    const ownerOneCursor: ProjectSyncCursor = {
      updatedAt: '2026-06-09T00:05:00.000Z',
      entityType: 'task',
      id: 'owner-1-task',
    };
    const ownerTwoCursor: ProjectSyncCursor = {
      updatedAt: '2026-06-09T00:01:00.000Z',
      entityType: 'task',
      id: 'owner-2-task',
    };
    const { service, sessionManager, sessionRuntimeReset, syncCursorPersistence } = createService();
    syncCursorPersistence.loadProjectCursor.mockImplementation(
      async (_projectId: string, userId: string | null) =>
        userId === 'user-1' ? ownerOneCursor : ownerTwoCursor,
    );

    await expect(service.ensureProjectSyncCursorLoaded('project-1')).resolves.toEqual(ownerOneCursor);
    sessionManager.getRecentValidationSnapshot.mockReturnValue({ userId: 'user-2' });
    sessionRuntimeReset.resetAll('owner-change');

    await expect(service.ensureProjectSyncCursorLoaded('project-1')).resolves.toEqual(ownerTwoCursor);
    expect(syncCursorPersistence.loadProjectCursor).toHaveBeenNthCalledWith(1, 'project-1', 'user-1');
    expect(syncCursorPersistence.loadProjectCursor).toHaveBeenNthCalledWith(2, 'project-1', 'user-2');
  });

  it('late cursor load from the old owner should not repopulate cache after reset', async () => {
    const oldOwnerLoad = createDeferred<ProjectSyncCursor | null>();
    const ownerOneCursor: ProjectSyncCursor = {
      updatedAt: '2026-06-09T00:05:00.000Z',
      entityType: 'task',
      id: 'owner-1-task',
    };
    const ownerTwoCursor: ProjectSyncCursor = {
      updatedAt: '2026-06-09T00:01:00.000Z',
      entityType: 'task',
      id: 'owner-2-task',
    };
    const { service, sessionManager, sessionRuntimeReset, syncCursorPersistence } = createService();
    syncCursorPersistence.loadProjectCursor
      .mockImplementationOnce(() => oldOwnerLoad.promise)
      .mockResolvedValueOnce(ownerTwoCursor);

    const staleLoad = service.ensureProjectSyncCursorLoaded('project-1');
    sessionManager.getRecentValidationSnapshot.mockReturnValue({ userId: 'user-2' });
    sessionRuntimeReset.resetAll('owner-change');
    await expect(service.ensureProjectSyncCursorLoaded('project-1')).resolves.toEqual(ownerTwoCursor);

    oldOwnerLoad.resolve(ownerOneCursor);
    await expect(staleLoad).resolves.toBeNull();
    expect(service.getProjectSyncCursor('project-1')).toEqual(ownerTwoCursor);
  });
  it('does not start owner B delta queries with an owner A client acquired before the switch', async () => {
    const { service, sessionManager, syncCursorPersistence } = createService();
    const client = createKeysetPagedClient({ taskRows: [taskRow(1)], connectionRows: [], keysetFilters: { tasks: [], connections: [] } });
    const pendingClient = createDeferred<never>();
    service.getSupabaseClientHandler = () => pendingClient.promise;
    syncCursorPersistence.loadProjectCursor.mockResolvedValue({ updatedAt: '2026-06-09T00:00:00.000Z', entityType: 'task', id: entityUuid('a',0) } as never);
    const result = service.checkForDrift('project-1');
    sessionManager.getRecentValidationSnapshot.mockReturnValue({ userId: 'user-2' });
    pendingClient.resolve(client as never);
    await expect(result).resolves.toEqual({ tasks: [], connections: [], nextCursor: null });
    expect(client.from).not.toHaveBeenCalled();
  });

  it('does not publish owner A rows after a reset and A-to-B-to-A session transition', async () => {
    const { service, sessionManager, sessionRuntimeReset } = createService();
    const pendingRows = createDeferred<{ taskRows: TaskRow[]; connectionRows: ConnectionRow[] }>();
    service.getSupabaseClientHandler = async () => ({} as never);
    service.setLastSyncTime('project-1', '2026-06-09T00:00:00.000Z');
    const loadRows = vi.spyOn(service as unknown as { loadDeltaRows(): Promise<{ taskRows: TaskRow[]; connectionRows: ConnectionRow[] }> }, 'loadDeltaRows').mockImplementation(() => pendingRows.promise);
    const result = service.checkForDrift('project-1');
    await vi.waitFor(() => expect(loadRows).toHaveBeenCalledOnce());
    sessionManager.getRecentValidationSnapshot.mockReturnValue({ userId: 'user-2' });
    sessionRuntimeReset.resetAll('owner-change');
    sessionManager.getRecentValidationSnapshot.mockReturnValue({ userId: 'user-1' });
    sessionRuntimeReset.resetAll('owner-change');
    pendingRows.resolve({ taskRows: [taskRow(1)], connectionRows: [] });
    await expect(result).resolves.toEqual({ tasks: [], connections: [], nextCursor: null });
  });

  it('a failed old-owner delta does not become a new-owner sync error', async () => {
    const { service, sessionManager, sessionRuntimeReset } = createService();
    const pendingRows = createDeferred<never>();
    service.getSupabaseClientHandler = async () => ({} as never);
    service.setLastSyncTime('project-1', '2026-06-09T00:00:00.000Z');
    const loadRows = vi.spyOn(service as unknown as { loadDeltaRows(): Promise<never> }, 'loadDeltaRows').mockImplementation(() => pendingRows.promise);
    const result = service.checkForDrift('project-1');
    await vi.waitFor(() => expect(loadRows).toHaveBeenCalledOnce());
    sessionManager.getRecentValidationSnapshot.mockReturnValue({ userId: 'user-2' });
    sessionRuntimeReset.resetAll('owner-change');
    pendingRows.reject(new Error('old owner network failure'));
    await expect(result).resolves.toEqual({ tasks: [], connections: [], nextCursor: null });
  });

  it('a late persisted load cannot regress a newer committed cursor for the same owner', async () => {
    const { service, syncCursorPersistence } = createService();
    const pendingLoad = createDeferred<ProjectSyncCursor | null>();
    const older: ProjectSyncCursor = { updatedAt: '2026-06-09T00:01:00.000Z', entityType: 'task', id: entityUuid('a',1) };
    const newer: ProjectSyncCursor = { updatedAt: '2026-06-09T00:02:00.000Z', entityType: 'task', id: entityUuid('a',2) };
    syncCursorPersistence.loadProjectCursor.mockImplementationOnce(() => pendingLoad.promise);
    const load = service.ensureProjectSyncCursorLoaded('project-1');
    await service.commitProjectSyncCursor('project-1', newer);
    pendingLoad.resolve(older);
    await expect(load).resolves.toEqual(newer);
    expect(service.getProjectSyncCursor('project-1')).toEqual(newer);
  });

  it('does not query an owner A client when cursor loading outlives an owner switch', async () => {
    const { service, sessionManager, syncCursorPersistence } = createService();
    const pendingCursor = createDeferred<ProjectSyncCursor | null>();
    const client = createKeysetPagedClient({ taskRows: [taskRow(1)], connectionRows: [], keysetFilters: { tasks: [], connections: [] } });
    service.getSupabaseClientHandler = async () => client as never;
    syncCursorPersistence.loadProjectCursor.mockImplementationOnce(() => pendingCursor.promise);
    const result = service.checkForDrift('project-1');
    await vi.waitFor(() => expect(syncCursorPersistence.loadProjectCursor).toHaveBeenCalledOnce());
    sessionManager.getRecentValidationSnapshot.mockReturnValue({ userId: 'user-2' });
    service.setLastSyncTime('project-1', '2026-06-09T00:00:00.000Z');
    pendingCursor.resolve(null);
    await expect(result).resolves.toEqual({ tasks: [], connections: [], nextCursor: null });
    expect(client.from).not.toHaveBeenCalled();
  });

  it('an old client-acquisition error is ignored but the current session error remains observable', async () => {
    const { service, sessionManager } = createService();
    const pendingClient = createDeferred<never>();
    service.getSupabaseClientHandler = () => pendingClient.promise;
    const result = service.checkForDrift('project-1');
    sessionManager.getRecentValidationSnapshot.mockReturnValue({ userId: 'user-2' });
    pendingClient.reject(new Error('stale client failure'));
    await expect(result).resolves.toEqual({ tasks: [], connections: [], nextCursor: null });
    service.getSupabaseClientHandler = async () => { throw new Error('current client failure'); };
    await expect(service.checkForDrift('project-1')).rejects.toThrow('current client failure');
  });

  it('defers a current offline client error without throwing or reporting a delta failure', async () => {
    const { service } = createService();
    const lastSyncTime = '2026-06-09T00:00:00.000Z';
    service.setLastSyncTime('project-1', lastSyncTime);
    service.getSupabaseClientHandler = async () => {
      throw Object.assign(new Error('NetworkError: NetworkError: Device is offline'), { name: 'NetworkError' });
    };

    await expect(service.checkForDrift('project-1')).resolves.toEqual({
      tasks: [], connections: [], nextCursor: null,
    });
    expect(service.getLastSyncTime('project-1')).toBe(lastSyncTime);
  });

  it('reports an unclassified network failure without treating it as confirmed offline', async () => {
    const { service } = createService();
    service.getSupabaseClientHandler = async () => {
      throw new Error('NetworkError: Failed to fetch');
    };

    await expect(service.checkForDrift('project-1')).rejects.toThrow('Failed to fetch');
  });

  it('a late null cursor load preserves a newer same-owner committed cursor', async () => {
    const { service, syncCursorPersistence } = createService();
    const pendingLoad = createDeferred<ProjectSyncCursor | null>();
    const newer: ProjectSyncCursor = { updatedAt: '2026-06-09T00:02:00.000Z', entityType: 'task', id: entityUuid('a',2) };
    syncCursorPersistence.loadProjectCursor.mockImplementationOnce(() => pendingLoad.promise);
    const load = service.ensureProjectSyncCursorLoaded('project-1');
    await service.commitProjectSyncCursor('project-1', newer);
    pendingLoad.resolve(null);
    await expect(load).resolves.toEqual(newer);
    expect(service.getProjectSyncCursor('project-1')).toEqual(newer);
  });

  it('late cursor loads preserve the committed id tie-breaker at equal timestamps', async () => {
    const { service, syncCursorPersistence } = createService();
    const pendingLoad = createDeferred<ProjectSyncCursor | null>();
    const older: ProjectSyncCursor = { updatedAt: '2026-06-09T00:02:00.000Z', entityType: 'task', id: entityUuid('a',1) };
    const newer: ProjectSyncCursor = { ...older, id: entityUuid('a',2) };
    expect(older.id).not.toBe(newer.id);
    syncCursorPersistence.loadProjectCursor.mockImplementationOnce(() => pendingLoad.promise);
    const load = service.ensureProjectSyncCursorLoaded('project-1');
    await service.commitProjectSyncCursor('project-1', newer);
    pendingLoad.resolve(older);
    await expect(load).resolves.toEqual(newer);
    expect(service.getProjectSyncCursor('project-1')).toEqual(newer);
  });

  it.each(['tasks', 'connections'] as const)('does not request another %s page after the captured session is retired', async table => {
    const { service, sessionRuntimeReset } = createService();
    const firstPage = createDeferred<void>();
    const pageRequested = createDeferred<void>();
    const keysetFilters: Record<string, Array<string | null>> = { tasks: [], connections: [] };
    const client = createKeysetPagedClient({
      taskRows: table === 'tasks' ? Array.from({ length: 1000 }, (_, index) => taskRow(index)) : [],
      connectionRows: table === 'connections' ? Array.from({ length: 1000 }, (_, index) => connectionRow(index)) : [],
      keysetFilters,
      beforePage: async current => { if (current === table) { pageRequested.resolve(); await firstPage.promise; } },
    });
    service.getSupabaseClientHandler = async () => client as never;
    service.setLastSyncTime('project-1', '2026-06-09T00:00:00.000Z');
    const result = service.checkForDrift('project-1');
    await pageRequested.promise;
    sessionRuntimeReset.resetAll('owner-change');
    firstPage.resolve();
    await expect(result).resolves.toEqual({ tasks: [], connections: [], nextCursor: null });
    expect(keysetFilters[table]).toHaveLength(1);
    expect(client.from.mock.calls.filter(([name]) => name === table)).toHaveLength(1);
  });

});

function createService(): {
  service: ProjectSyncCursorService;
  syncCursorPersistence: {
    loadProjectCursor: ReturnType<typeof vi.fn>;
    commitProjectCursor: ReturnType<typeof vi.fn>;
    clearProjectCursor: ReturnType<typeof vi.fn>;
  };
  sessionManager: {
    getRecentValidationSnapshot: ReturnType<typeof vi.fn>;
  };
  sessionRuntimeReset: {
    resetAll: Mock<(reason: SessionRuntimeResetReason) => void>;
  };
} {
  const logger = {
    category: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
  const syncCursorPersistence = {
    loadProjectCursor: vi.fn(async () => null),
    commitProjectCursor: vi.fn(async (_projectId, _userId, cursor) => cursor),
    clearProjectCursor: vi.fn(async () => undefined),
  };
  const sessionManager = {
    getRecentValidationSnapshot: vi.fn(() => ({ userId: 'user-1' })),
  };
  let sessionResetCallback: ((reason: SessionRuntimeResetReason) => void) | null = null;
  const sessionRuntimeReset = {
    register: vi.fn((_owner: string, reset: (reason: SessionRuntimeResetReason) => void) => {
      sessionResetCallback = reset;
      return vi.fn();
    }),
    resetAll: vi.fn((reason: SessionRuntimeResetReason) => sessionResetCallback?.(reason)),
  };
  const injector = Injector.create({
    providers: [
      ProjectSyncCursorService,
      { provide: LoggerService, useValue: logger },
      { provide: ClockSyncService, useValue: { currentDriftMs: vi.fn(() => 0) } },
      {
        provide: SentryLazyLoaderService,
        useValue: {
          setContext: vi.fn(),
          addBreadcrumb: vi.fn(),
        },
      },
      {
        provide: ProjectDataService,
        useValue: {
          rowToTask: (row: TaskRow): Task => ({
            id: row.id,
            title: row.title ?? '',
            content: row.content ?? '',
            stage: row.stage,
            parentId: row.parent_id,
            order: row.order ?? 0,
            rank: row.rank ?? 0,
            status: row.status ?? 'active',
            x: row.x ?? 0,
            y: row.y ?? 0,
            createdDate: row.created_at ?? '',
            updatedAt: row.updated_at,
            displayId: row.id,
            hasIncompleteTask: false,
            attachments: [],
          }),
          rowToConnection: (row: ConnectionRow): Connection => ({
            id: row.id,
            source: row.source_id,
            target: row.target_id,
            updatedAt: row.updated_at,
          }),
        },
      },
      {
        provide: SessionManagerService,
        useValue: sessionManager,
      },
      { provide: SessionRuntimeResetRegistry, useValue: sessionRuntimeReset },
      {
        provide: SyncCursorPersistenceService,
        useValue: syncCursorPersistence,
      },
    ],
  });

  return {
    service: runInInjectionContext(injector, () => injector.get(ProjectSyncCursorService)),
    syncCursorPersistence,
    sessionManager,
    sessionRuntimeReset,
  };
}

function createKeysetPagedClient(input: {
  taskRows: TaskRow[];
  connectionRows: ConnectionRow[];
  keysetFilters: Record<string, Array<string | null>>;
  beforePage?: (table: 'tasks' | 'connections') => Promise<void>;
}) {
  return {
    from: vi.fn((table: 'tasks' | 'connections') => ({
      select: vi.fn(() => {
        let pendingKeysetFilter: string | null = null;
        const rowsAfterKeyset = (rows: Array<{ id: string; updated_at: string }>, filter: string | null) => {
          if (!filter) return rows;
          const match = /^updated_at\.gt\.(.+?),and\(updated_at\.eq\.\1,id\.gt\.(.+?)\)$/.exec(filter);
          if (!match) return rows;
          const [, updatedAt, id] = match;
          return rows.filter(row =>
            row.updated_at > updatedAt || (row.updated_at === updatedAt && row.id > id));
        };
        const query = {
          eq: vi.fn(() => query),
          gt: vi.fn(() => query),
          or: vi.fn((filter: string) => {
            pendingKeysetFilter = filter;
            return query;
          }),
          order: vi.fn(() => query),
          limit: vi.fn(async (count: number) => {
            await input.beforePage?.(table);
            input.keysetFilters[table].push(pendingKeysetFilter);
            const rows = table === 'tasks' ? input.taskRows : input.connectionRows;
            const filtered = rowsAfterKeyset(
              rows as Array<{ id: string; updated_at: string }>,
              pendingKeysetFilter,
            );
            pendingKeysetFilter = null;
            return { data: filtered.slice(0, count), error: null };
          }),
        };
        return query;
      }),
    })),
  };
}

/** 生成确定性的实体 UUID（keyset 游标要求合法 UUID id，见 §5.1 客户端 UUID 硬规则）。 */
function entityUuid(family: string, index: number): string {
  return `00000000-0000-4000-${family}000-${index.toString().padStart(12, '0')}`;
}

function taskRow(index: number): TaskRow {
  return {
    structure_revision: 0,
    id: entityUuid('a', index),
    project_id: 'project-1',
    title: `Task ${index}`,
    content: `Content ${index}`,
    stage: 1,
    parent_id: null,
    order: index,
    rank: 10000 + index,
    status: 'active',
    x: 0,
    y: 0,
    updated_at: new Date(Date.UTC(2026, 5, 9, 0, 1, index)).toISOString(),
    created_at: '2026-06-09T00:00:00.000Z',
    completed_at: null,
    deleted_at: null,
    short_id: null,
    priority: null,
    due_date: null,
    expected_minutes: null,
    cognitive_load: null,
    wait_minutes: null,
    parking_meta: null,
    attention_meta: null,
    attachments: [],
    tags: [],
  };
}

function connectionRow(index: number): ConnectionRow {
  return {
    id: entityUuid('b', index),
    project_id: 'project-1',
    source_id: entityUuid('a', 0),
    target_id: entityUuid('a', index),
    title: '',
    description: '',
    created_at: '2026-06-09T00:00:00.000Z',
    updated_at: new Date(Date.UTC(2026, 5, 9, 0, 2, index)).toISOString(),
    deleted_at: null,
    identity_version: 1,
    relation_kind: null,
  };
}
