import { beforeEach, expect, it, vi } from 'vitest';

import type { Connection } from '../../../../models';
import { PermanentFailureError } from '../../../../utils/permanent-failure-error';
import type { ConnectionSyncOperationsService } from './connection-sync-operations.service';
import type {
  ConnectionEndpointTombstoneResult,
  ConnectionTombstoneResult,
  EndpointDedupResponse,
  LegacyConnectionTombstoneResult,
  ProjectConnectionState,
} from './connection-sync-operations.test-harness';

type MockFn = ReturnType<typeof vi.fn>;

export interface ConnectionSyncCanonicalTombstoneSpecContext {
  service: ConnectionSyncOperationsService;
  mockSyncRpcClient: {
    isFeatureEnabled: MockFn;
    upsertConnection: MockFn;
  };
  mockRetryQueue: {
    add: MockFn;
  };
  setEndpointDedupResponses(responses: EndpointDedupResponse[]): void;
  setMockProjects(projects: ProjectConnectionState[]): void;
  getMockProjects(): ProjectConnectionState[];
  setConnectionTombstoneResult(result: ConnectionTombstoneResult): void;
  setConnectionEndpointTombstoneResult(result: ConnectionEndpointTombstoneResult): void;
  setLegacyConnectionTombstoneResult(result: LegacyConnectionTombstoneResult): void;
}

export function registerConnectionSyncCanonicalTombstoneSpecs(
  getContext: () => ConnectionSyncCanonicalTombstoneSpecContext,
): void {
  let service: ConnectionSyncOperationsService;
  let mockSyncRpcClient: ConnectionSyncCanonicalTombstoneSpecContext['mockSyncRpcClient'];
  let mockRetryQueue: ConnectionSyncCanonicalTombstoneSpecContext['mockRetryQueue'];
  let setEndpointDedupResponses: ConnectionSyncCanonicalTombstoneSpecContext['setEndpointDedupResponses'];
  let setMockProjects: ConnectionSyncCanonicalTombstoneSpecContext['setMockProjects'];
  let getMockProjects: ConnectionSyncCanonicalTombstoneSpecContext['getMockProjects'];
  let setConnectionTombstoneResult: ConnectionSyncCanonicalTombstoneSpecContext['setConnectionTombstoneResult'];
  let setConnectionEndpointTombstoneResult: ConnectionSyncCanonicalTombstoneSpecContext['setConnectionEndpointTombstoneResult'];
  let setLegacyConnectionTombstoneResult: ConnectionSyncCanonicalTombstoneSpecContext['setLegacyConnectionTombstoneResult'];

  function loadContext(): void {
    const context = getContext();
    service = context.service;
    mockSyncRpcClient = context.mockSyncRpcClient;
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockRetryQueue = context.mockRetryQueue;
    setEndpointDedupResponses = context.setEndpointDedupResponses;
    setMockProjects = context.setMockProjects;
    getMockProjects = context.getMockProjects;
    setConnectionTombstoneResult = context.setConnectionTombstoneResult;
    setConnectionEndpointTombstoneResult = context.setConnectionEndpointTombstoneResult;
    setLegacyConnectionTombstoneResult = context.setLegacyConnectionTombstoneResult;
  }

  function pushConnectionFromRetryQueue(
    connection: Connection,
    operationId = '00000000-0000-4000-8000-000000000701',
  ): Promise<boolean> {
    return service.pushConnection(connection, 'project-1', false, false, true, 'user-1', operationId);
  }

  function expectRpcConnection(expected: Record<string, unknown>): void {
    expect(mockSyncRpcClient.upsertConnection).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-1',
      connection: expect.objectContaining(expected),
    }));
  }

  beforeEach(loadContext);
    it('远端仅存在软删同端点连接时应保留本地 identity 并 terminal conflict', async () => {
      const connection: Connection = {
        id: 'connection-local-revive',
        source: 'task-a',
        target: 'task-b',
        updatedAt: '2036-04-11T00:00:00.000Z',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-remote-soft-deleted',
          deleted_at: '2026-04-10T00:00:00.000Z',
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [{ ...connection }],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections[0]).toEqual(connection);
    });

    it('本地活跃连接遇到远端 active+deleted 混排时应保留本地 identity 并 terminal conflict', async () => {
      const connection: Connection = {
        id: 'connection-local-active',
        source: 'task-a',
        target: 'task-b',
        updatedAt: '2036-04-11T00:00:00.000Z',
      };
      setEndpointDedupResponses([{
        data: [
          {
            id: 'connection-remote-deleted',
            deleted_at: '2026-04-10T00:00:00.000Z',
            updated_at: '2026-04-10T00:00:00.000Z',
          },
          {
            id: 'connection-remote-active',
            deleted_at: null,
            updated_at: '2026-04-11T00:00:00.000Z',
          },
        ],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [{ ...connection }],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections[0]).toEqual(connection);
    });

    it('本地软删连接遇到远端 active 同端点连接时应 terminal conflict 且不误删远端关系', async () => {
      const connection: Connection = {
        id: 'connection-local-delete',
        source: 'task-a',
        target: 'task-b',
        deletedAt: '2026-04-11T00:02:00.000Z',
        updatedAt: '2036-04-11T00:00:00.000Z',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-remote-active',
          deleted_at: null,
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [{ ...connection }],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections[0]).toEqual(connection);
    });

    it('同 id 时若服务端 deleted 状态更新更晚则不应被本地旧 active 状态覆盖', async () => {
      const connection: Connection = {
        id: 'connection-same-id-stale-active',
        source: 'task-a',
        target: 'task-b',
        title: 'local title',
        description: 'local description',
        updatedAt: '2026-04-11T00:00:00.000Z',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-same-id-stale-active',
          deleted_at: '2026-04-11T00:03:00.000Z',
          updated_at: '2026-04-11T00:03:00.000Z',
          title: 'server title',
          description: 'server description',
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [{ ...connection }],
      }]);

      const result = await pushConnectionFromRetryQueue(connection);

      expect(result).toBe(true);
      expectRpcConnection({
        id: 'connection-same-id-stale-active',
        deletedAt: '2026-04-11T00:03:00.000Z',
        title: 'server title',
        description: 'server description',
      });
      expect(getMockProjects()[0].connections[0]).toEqual(expect.objectContaining({
        id: 'connection-same-id-stale-active',
        deletedAt: '2026-04-11T00:03:00.000Z',
        title: 'server title',
        description: 'server description',
      }));
    });

    it('同 id 时若服务端 active 行更晚且明确清空字段则不应继承本地旧 deletedAt 或 metadata', async () => {
      const connection: Connection = {
        id: 'connection-same-id-stale-deleted',
        source: 'task-a',
        target: 'task-b',
        title: 'old title',
        description: 'old description',
        deletedAt: '2026-04-11T00:00:00.000Z',
        updatedAt: '2026-04-11T00:00:00.000Z',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-same-id-stale-deleted',
          deleted_at: null,
          updated_at: '2026-04-11T00:05:00.000Z',
          title: null,
          description: null,
        }],
        error: null,
      }]);

      const result = await pushConnectionFromRetryQueue(connection);

      expect(result).toBe(true);
      expectRpcConnection({
        id: 'connection-same-id-stale-deleted',
        deletedAt: undefined,
        title: undefined,
        description: undefined,
      });
    });

    it('canonical id 与本地记录冲突时应保留两条关系且不合并 tombstone', async () => {
      const connection: Connection = {
        id: 'connection-local-revived',
        source: 'task-a',
        target: 'task-b',
        updatedAt: '2036-04-11T00:00:00.000Z',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-canonical',
          deleted_at: '2026-04-10T00:00:00.000Z',
          updated_at: '2026-04-10T00:00:00.000Z',
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [
          { ...connection },
          {
            id: 'connection-canonical',
            source: 'task-a',
            target: 'task-b',
            title: 'canonical title',
            description: 'canonical description',
            deletedAt: '2026-04-10T00:00:00.000Z',
            updatedAt: '2026-04-10T00:00:00.000Z',
          },
        ],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections).toHaveLength(2);
      expect(getMockProjects()[0].connections.find(item => item.id === 'connection-local-revived')).toEqual(connection);
      expect(getMockProjects()[0].connections.find(item => item.id === 'connection-canonical')).toEqual(expect.objectContaining({ id: 'connection-canonical', deletedAt: '2026-04-10T00:00:00.000Z', title: 'canonical title', description: 'canonical description' }));
    });

    it('canonical 冲突应保留比 old-id 更晚的本地 canonical 删除状态', async () => {
      const connection: Connection = {
        id: 'connection-old-id-stale-active',
        source: 'task-a',
        target: 'task-b',
        updatedAt: '2026-04-11T00:00:00.000Z',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-canonical-fresher-local-delete',
          deleted_at: '2026-04-12T00:00:00.000Z',
          updated_at: '2026-04-12T00:00:00.000Z',
          title: 'server title',
          description: 'server description',
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [
          { ...connection },
          {
            id: 'connection-canonical-fresher-local-delete',
            source: 'task-a',
            target: 'task-b',
            title: 'local canonical title',
            description: 'local canonical description',
            deletedAt: '2026-04-12T00:00:00.000Z',
            updatedAt: '2026-04-12T00:00:00.000Z',
          },
        ],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections.find(item => item.id === 'connection-old-id-stale-active')).toEqual(connection);
      expect(getMockProjects()[0].connections.find(item => item.id === 'connection-canonical-fresher-local-delete')).toEqual(expect.objectContaining({ deletedAt: '2026-04-12T00:00:00.000Z', title: 'local canonical title', description: 'local canonical description' }));
    });

    it('precheck canonical row 与旧 id 冲突时应保留服务端删除证据且不复活本地旧 active', async () => {
      const connection: Connection = {
        id: 'connection-local-stale-active',
        source: 'task-a',
        target: 'task-b',
        updatedAt: '2026-04-11T00:00:00.000Z',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-canonical-deleted-newer',
          deleted_at: '2026-04-11T00:02:00.000Z',
          updated_at: '2026-04-11T00:02:00.000Z',
          title: 'server title',
          description: 'server description',
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [
          { ...connection },
          {
            id: 'connection-canonical-deleted-newer',
            source: 'task-a',
            target: 'task-b',
            title: 'old local title',
            description: 'old local description',
            updatedAt: '2026-04-11T00:00:00.000Z',
          },
        ],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections.find(item => item.id === 'connection-local-stale-active')).toEqual(connection);
      expect(getMockProjects()[0].connections.find(item => item.id === 'connection-canonical-deleted-newer')).toEqual(expect.objectContaining({ title: 'old local title', description: 'old local description' }));
    });

    it('同 id tombstone 早于本地 active 更新时不应丢弃本地连接', async () => {
      const connection: Connection = {
        id: 'connection-same-id-local-active-newer',
        source: 'task-a',
        target: 'task-b',
        title: 'fresh local title',
        description: 'fresh local description',
        updatedAt: '2026-04-11T00:05:00.000Z',
      };
      setConnectionTombstoneResult({
        data: {
          connection_id: 'connection-same-id-local-active-newer',
          deleted_at: '2026-04-11T00:02:00.000Z',
        },
        error: null,
      });
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [{ ...connection }],
      }]);

      const result = await pushConnectionFromRetryQueue(connection);

      expect(result).toBe(true);
      expectRpcConnection({
        id: 'connection-same-id-local-active-newer',
        title: 'fresh local title',
        description: 'fresh local description',
      });
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections[0]).toEqual(expect.objectContaining({
        id: 'connection-same-id-local-active-newer',
        updatedAt: expect.any(String),
      }));
      expect(getMockProjects()[0].connections[0]).not.toHaveProperty('deletedAt');
    });

    it('stale replay 在旧 id 已不在本地时应 terminal conflict 且不接管 canonical row', async () => {
      const connection: Connection = {
        id: 'connection-stale-replay-old-id',
        source: 'task-a',
        target: 'task-b',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-canonical-only',
          deleted_at: null,
          updated_at: '2026-04-11T00:00:00.000Z',
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [{
          id: 'connection-canonical-only',
          source: 'task-a',
          target: 'task-b',
          title: 'canonical title',
          description: 'canonical description',
          updatedAt: '2026-04-11T00:00:00.000Z',
        }],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections).toEqual([expect.objectContaining({ id: 'connection-canonical-only', title: 'canonical title', description: 'canonical description' })]);
    });

    it('stale replay 在本地 canonical row 缺失时应 terminal conflict 且不覆盖本地更新内容', async () => {
      const connection: Connection = {
        id: 'connection-stale-replay-local-newer-content',
        source: 'task-a',
        target: 'task-b',
        title: 'fresh title',
        description: 'fresh description',
        updatedAt: '2026-04-11T00:03:00.000Z',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-canonical-older-empty',
          deleted_at: null,
          updated_at: '2026-04-11T00:00:00.000Z',
          title: null,
          description: null,
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections).toEqual([]);
    });

    it('stale replay 在旧 id 已不在本地时应 terminal conflict 且不清空 canonical deletedAt', async () => {
      const connection: Connection = {
        id: 'connection-stale-replay-delete-old-id',
        source: 'task-a',
        target: 'task-b',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-canonical-deleted',
          deleted_at: '2026-04-11T00:02:00.000Z',
          updated_at: '2026-04-11T00:02:00.000Z',
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [{
          id: 'connection-canonical-deleted',
          source: 'task-a',
          target: 'task-b',
          deletedAt: '2026-04-11T00:02:00.000Z',
          updatedAt: '2026-04-11T00:02:00.000Z',
        }],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections).toEqual([expect.objectContaining({ id: 'connection-canonical-deleted', deletedAt: '2026-04-11T00:02:00.000Z' })]);
    });

    it('不同 id 的旧连接重放遇到更新的端点 tombstone 时不应复活已删连接', async () => {
      const connection: Connection = {
        id: 'connection-stale-different-id',
        source: 'task-a',
        target: 'task-b',
        updatedAt: '2026-04-11T00:00:00.000Z',
      };
      setConnectionEndpointTombstoneResult({
        data: { deleted_at: '2026-04-11T00:02:00.000Z' },
        error: null,
      });

      await expect(pushConnectionFromRetryQueue(connection))
        .rejects.toBeInstanceOf(PermanentFailureError);

      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
    });

    it('历史 endpoint-less tombstone 更晚时应 fail closed，避免 fresh-id replay 复活旧连接', async () => {
      const connection: Connection = {
        id: 'connection-legacy-tombstone-replay',
        source: 'task-a',
        target: 'task-b',
        updatedAt: '2026-04-11T00:00:00.000Z',
      };
      setLegacyConnectionTombstoneResult({
        data: {
          deleted_at: '2026-04-11T00:04:00.000Z',
        },
        error: null,
      });

      await expect(pushConnectionFromRetryQueue(connection))
        .rejects.toBeInstanceOf(PermanentFailureError);

      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
    });

    it('端点 tombstone 新旧比较应考虑 local deletedAt，避免误丢更晚的删除重放', async () => {
      const connection: Connection = {
        id: 'connection-delete-without-updated-at',
        source: 'task-a',
        target: 'task-b',
        deletedAt: '2026-04-11T00:03:00.000Z',
      };
      setConnectionEndpointTombstoneResult({
        data: { deleted_at: '2026-04-11T00:02:00.000Z' },
        error: null,
      });

      const result = await pushConnectionFromRetryQueue(connection);

      expect(result).toBe(true);
      expectRpcConnection({
        id: 'connection-delete-without-updated-at',
        deletedAt: '2026-04-11T00:03:00.000Z',
      });
    });

    it('local canonical row 缺失时应 terminal conflict 且不接管服务端 canonical metadata', async () => {
      const connection: Connection = {
        id: 'connection-server-only-canonical-old-id',
        source: 'task-a',
        target: 'task-b',
      };
      setEndpointDedupResponses([{
        data: [{
          id: 'connection-server-only-canonical',
          deleted_at: '2026-04-11T00:02:00.000Z',
          updated_at: '2026-04-11T00:02:00.000Z',
          title: 'server title',
          description: 'server description',
        }],
        error: null,
      }]);
      setMockProjects([{
        id: 'project-1',
        tasks: [],
        connections: [],
      }]);
      const failure = await pushConnectionFromRetryQueue(connection).catch(error => error as Error);
      expect(failure).toBeInstanceOf(PermanentFailureError);
      expect((failure as PermanentFailureError).originalError).toMatchObject({
        code: 'CONNECTION_ENDPOINT_IDENTITY_CONFLICT',
        isRetryable: false,
      });
      expect(mockSyncRpcClient.upsertConnection).not.toHaveBeenCalled();
      expect(mockRetryQueue.add).not.toHaveBeenCalled();
      expect(getMockProjects()[0].connections).toEqual([]);
    });

    }
