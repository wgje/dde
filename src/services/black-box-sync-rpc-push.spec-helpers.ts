import { TestBed } from '@angular/core/testing';
import { expect, it, vi } from 'vitest';

import { blackBoxEntriesMap, setBlackBoxEntries } from '../state/focus-stores';
import { BlackBoxSyncService } from './black-box-sync.service';
import { createEntry, createPreflightQuery } from './black-box-sync.spec-helpers';
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';
import { SupabaseClientService } from './supabase-client.service';

type MockSentry = {
  addBreadcrumb: ReturnType<typeof vi.fn>;
  captureMessage: ReturnType<typeof vi.fn>;
  captureExpectedState: ReturnType<typeof vi.fn>;
};

type MockSyncRpcClient = {
  isFeatureEnabled: ReturnType<typeof vi.fn>;
  isClientRejected: ReturnType<typeof vi.fn>;
  upsertBlackboxEntry: ReturnType<typeof vi.fn>;
};

interface BlackBoxSyncRpcPushSpecContext {
  getService: () => BlackBoxSyncService;
  getMockSentry: () => MockSentry;
  getMockSyncRpcClient: () => MockSyncRpcClient;
}

export function registerBlackBoxSyncRpcPushSpecs(context: BlackBoxSyncRpcPushSpecContext): void {
  let service: BlackBoxSyncService;
  let mockSentry: MockSentry;
  let mockSyncRpcClient: MockSyncRpcClient;

  beforeEach(() => {
    service = context.getService();
    mockSentry = context.getMockSentry();
    mockSyncRpcClient = context.getMockSyncRpcClient();
    new DataSafetyAuditPersistence().save('user-1', { replayLog: [], lastWriteExplain: null });
  });

  it('should use sync RPC for black box pushes when the feature flag is enabled', async () => {
    const operationId = 'op-blackbox-rpc-push';
    const entry = createEntry({
      id: crypto.randomUUID(),
      updatedAt: '2026-03-04T00:00:00.000Z',
      syncStatus: 'pending',
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertBlackboxEntry.mockResolvedValueOnce({
      status: 'applied',
      serverUpdatedAt: '2026-03-04T00:00:01.000Z',
      raw: {},
    });
    const maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const preflightQuery = createPreflightQuery(maybeSingle);
    const upsert = vi.fn();
    const from = vi.fn(() => ({
      select: vi.fn(() => preflightQuery),
      upsert,
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const saveToLocalSpy = vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);
    setBlackBoxEntries([entry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(entry, 'user-1', operationId)).resolves.toBe(true);

    expect(preflightQuery.eq).toHaveBeenCalledWith('user_id', 'user-1');
    expect(preflightQuery.eq).toHaveBeenCalledWith('id', entry.id);
    expect(mockSyncRpcClient.upsertBlackboxEntry).toHaveBeenCalledWith(expect.objectContaining({
      operationId,
      entry,
      baseUpdatedAt: null,
    }));
    expect(upsert).not.toHaveBeenCalled();
    expect(saveToLocalSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: entry.id,
      updatedAt: '2026-03-04T00:00:01.000Z',
      syncStatus: 'synced',
    }));
  });

  it.each(['preflight-owner', 'authoritative-id'] as const)(
    'preserves the pending entry when %s returns the wrong row',
    async (stage) => {
      const entry = createEntry({
        id: crypto.randomUUID(),
        updatedAt: '2026-03-04T00:00:01.000Z',
        syncStatus: 'pending',
      });
      const remoteRow = {
        id: stage === 'authoritative-id' ? crypto.randomUUID() : entry.id,
        user_id: stage === 'preflight-owner' ? 'user-2' : 'user-1',
        content: 'unrelated row',
        updated_at: stage === 'preflight-owner' ? '2026-03-04T00:00:00.000Z' : '2026-03-04T00:00:05.000Z',
        is_completed: true,
      };
      const maybeSingle = vi.fn().mockResolvedValue({ data: remoteRow, error: null });
      if (stage === 'authoritative-id') {
        maybeSingle.mockResolvedValueOnce({ data: null, error: null });
      }
      const query = createPreflightQuery(maybeSingle);
      const from = vi.fn(() => ({ select: vi.fn(() => query) }));
      const supabase = TestBed.inject(SupabaseClientService) as unknown as { clientAsync: ReturnType<typeof vi.fn> };
      supabase.clientAsync.mockResolvedValue({ from });
      mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
      mockSyncRpcClient.upsertBlackboxEntry.mockResolvedValue({
        status: 'remote-newer', remoteUpdatedAt: '2026-03-04T00:00:05.000Z', raw: {},
      });
      const save = vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);
      setBlackBoxEntries([entry]);

      await expect(service.pushToServer(entry, 'user-1', 'op-wrong-readback')).resolves.toBe(false);

      expect(mockSyncRpcClient.upsertBlackboxEntry).toHaveBeenCalledTimes(stage === 'preflight-owner' ? 0 : 1);
      expect(save).not.toHaveBeenCalled();
      expect([...blackBoxEntriesMap().values()]).toEqual([entry]);
    },
  );

  it.each(['wrong-id', 'missing-timestamp'] as const)(
    'keeps the direct-write entry pending on a %s acknowledgement',
    async (fault) => {
      const entry = createEntry({ id: crypto.randomUUID(), syncStatus: 'pending' });
      const query = createPreflightQuery(vi.fn().mockResolvedValue({ data: null, error: null }));
      const single = vi.fn().mockResolvedValue({
        data: {
          id: fault === 'wrong-id' ? crypto.randomUUID() : entry.id,
          updated_at: fault === 'missing-timestamp' ? null : '2026-03-04T00:00:05.000Z',
        },
        error: null,
      });
      const insert = vi.fn(() => ({ select: vi.fn(() => ({ single })) }));
      const supabase = TestBed.inject(SupabaseClientService) as unknown as { clientAsync: ReturnType<typeof vi.fn> };
      supabase.clientAsync.mockResolvedValue({ from: vi.fn(() => ({ select: vi.fn(() => query), insert })) });
      mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
      const save = vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);
      setBlackBoxEntries([entry]);

      await expect(service.pushToServer(entry, 'user-1')).resolves.toBe(false);

      expect(insert).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(blackBoxEntriesMap().get(entry.id)).toEqual(entry);
    },
  );

  it('should reject sync RPC black box pushes without a stable operationId', async () => {
    const entry = createEntry({
      id: crypto.randomUUID(),
      updatedAt: '2026-03-04T00:00:00.000Z',
      syncStatus: 'pending',
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const preflightQuery = createPreflightQuery(maybeSingle);
    const upsert = vi.fn();
    const from = vi.fn(() => ({
      select: vi.fn(() => preflightQuery),
      upsert,
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    setBlackBoxEntries([entry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(entry, 'user-1')).resolves.toBe(false);

    expect(mockSyncRpcClient.upsertBlackboxEntry).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('should keep operationId black box pushes pending when sync RPC is unavailable', async () => {
    const operationId = 'op-blackbox-rpc-unavailable';
    const entry = createEntry({
      id: crypto.randomUUID(),
      updatedAt: '2026-03-04T00:00:00.000Z',
      syncStatus: 'pending',
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(false);
    const maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const preflightQuery = createPreflightQuery(maybeSingle);
    const insert = vi.fn(() => ({
      select: vi.fn(() => ({
        single: vi.fn(async () => ({
          data: { id: entry.id, updated_at: '2026-03-04T00:00:01.000Z' },
          error: null,
        })),
      })),
    }));
    const update = vi.fn();
    const from = vi.fn(() => ({
      select: vi.fn(() => preflightQuery),
      insert,
      update,
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    setBlackBoxEntries([entry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(entry, 'user-1', operationId)).resolves.toBe(false);

    expect(mockSyncRpcClient.upsertBlackboxEntry).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(blackBoxEntriesMap().get(entry.id)).toEqual(expect.objectContaining({
      id: entry.id,
      syncStatus: 'pending',
    }));
  });

  it('should persist last write explain and replay entry after sync RPC applies a black box push', async () => {
    const operationId = 'op-blackbox-rpc-audit';
    const entry = createEntry({
      id: crypto.randomUUID(),
      updatedAt: '2026-03-04T00:00:00.000Z',
      syncStatus: 'pending',
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertBlackboxEntry.mockResolvedValueOnce({
      status: 'applied',
      serverUpdatedAt: '2026-03-04T00:00:01.000Z',
      raw: {},
    });
    const maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const preflightQuery = createPreflightQuery(maybeSingle);
    const upsert = vi.fn();
    const from = vi.fn(() => ({
      select: vi.fn(() => preflightQuery),
      upsert,
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);
    setBlackBoxEntries([entry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(entry, 'user-1', operationId)).resolves.toBe(true);

    const audit = new DataSafetyAuditPersistence().load('user-1');
    expect(audit.lastWriteExplain).toMatchObject({
      operationId,
      actor: { sourceUserId: 'user-1' },
      entity: { type: 'blackbox', id: entry.id },
      operation: 'upsert',
      updatedAtBaseline: null,
      beforeVersion: entry.updatedAt,
      afterVersion: '2026-03-04T00:00:01.000Z',
      queueResult: { enteredRetryQueue: false, retryCount: 0 },
      rpcResult: { status: 'applied', serverUpdatedAt: '2026-03-04T00:00:01.000Z' },
      lwwDecision: { decision: 'local-applied', reason: 'applied' },
      lastSyncTime: { before: null, after: null, advanced: false },
    });
    expect(audit.replayLog[0]).toMatchObject({
      operationId,
      entityType: 'blackbox',
      entityId: entry.id,
      operation: 'upsert',
      baseUpdatedAt: null,
      queue: { enteredRetryQueue: false, retryCount: 0 },
      rpc: { status: 'applied', serverUpdatedAt: '2026-03-04T00:00:01.000Z' },
      lww: { decision: 'local-applied', reason: 'applied' },
      lastSyncTime: { before: null, after: null, advanced: false },
    });
  });

  it('should hydrate a blank retry payload from the latest local black box content before RPC push', async () => {
    const operationId = 'op-blackbox-rpc-hydrate';
    const entryId = crypto.randomUUID();
    const queuedEntry = createEntry({
      id: entryId,
      content: '',
      updatedAt: '2026-03-04T00:00:00.000Z',
      syncStatus: 'pending',
    });
    const latestLocalEntry = createEntry({
      id: entryId,
      content: 'local full content',
      updatedAt: queuedEntry.updatedAt,
      syncStatus: 'pending',
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertBlackboxEntry.mockResolvedValueOnce({
      status: 'applied',
      serverUpdatedAt: '2026-03-04T00:00:01.000Z',
      raw: {},
    });
    const maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const preflightQuery = createPreflightQuery(maybeSingle);
    const upsert = vi.fn();
    const from = vi.fn(() => ({
      select: vi.fn(() => preflightQuery),
      upsert,
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const saveToLocalSpy = vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);
    setBlackBoxEntries([latestLocalEntry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(queuedEntry, 'user-1', operationId)).resolves.toBe(true);

    expect(mockSyncRpcClient.upsertBlackboxEntry).toHaveBeenCalledWith(expect.objectContaining({
      operationId,
      entry: expect.objectContaining({
        id: entryId,
        content: 'local full content',
      }),
    }));
    expect(upsert).not.toHaveBeenCalled();
    expect(saveToLocalSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: entryId,
      content: 'local full content',
      syncStatus: 'synced',
    }));
  });

  it('should preserve existing server black box content when a blank retry payload is replayed', async () => {
    const operationId = 'op-blackbox-rpc-preserve-server-content';
    const entryId = crypto.randomUUID();
    const queuedEntry = createEntry({
      id: entryId,
      content: '',
      updatedAt: '2026-03-04T00:00:05.000Z',
      isCompleted: true,
      syncStatus: 'pending',
    });
    const serverRow = {
      id: entryId,
      project_id: null,
      user_id: 'user-1',
      content: 'server full content',
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-03-04T00:00:00.000Z',
      updated_at: '2026-03-04T00:00:00.000Z',
      is_read: false,
      is_completed: false,
      is_archived: false,
      snooze_until: null,
      snooze_count: 0,
      deleted_at: null,
    };
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertBlackboxEntry.mockResolvedValueOnce({
      status: 'applied',
      serverUpdatedAt: '2026-03-04T00:00:06.000Z',
      raw: {},
    });
    const maybeSingle = vi.fn(async () => ({ data: serverRow, error: null }));
    const preflightQuery = createPreflightQuery(maybeSingle);
    const upsert = vi.fn();
    const from = vi.fn(() => ({
      select: vi.fn(() => preflightQuery),
      upsert,
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const saveToLocalSpy = vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);
    setBlackBoxEntries([queuedEntry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(queuedEntry, 'user-1', operationId)).resolves.toBe(true);

    expect(mockSyncRpcClient.upsertBlackboxEntry).toHaveBeenCalledWith(expect.objectContaining({
      operationId,
      entry: expect.objectContaining({
        id: entryId,
        content: 'server full content',
        isCompleted: true,
      }),
      baseUpdatedAt: serverRow.updated_at,
    }));
    expect(upsert).not.toHaveBeenCalled();
    expect(saveToLocalSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: entryId,
      content: 'server full content',
      syncStatus: 'synced',
    }));
  });

  it('should reconcile local pending state when sync RPC reports remote-newer', async () => {
    const operationId = 'op-blackbox-rpc-remote-newer';
    const entry = createEntry({
      id: crypto.randomUUID(),
      updatedAt: '2026-03-04T00:00:00.000Z',
      syncStatus: 'pending',
    });
    const remoteRow = {
      id: entry.id,
      project_id: null,
      user_id: 'user-1',
      content: 'entry',
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-03-04T00:00:00.000Z',
      updated_at: '2026-03-04T00:00:05.000Z',
      is_read: false,
      is_completed: true,
      is_archived: false,
      snooze_until: null,
      snooze_count: 0,
      deleted_at: null,
    };
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertBlackboxEntry.mockResolvedValueOnce({
      status: 'remote-newer',
      remoteUpdatedAt: '2026-03-04T00:00:05.000Z',
      raw: {},
    });
    const maybeSingle = vi.fn()
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: remoteRow, error: null });
    const preflightQuery = createPreflightQuery(maybeSingle);
    const upsert = vi.fn();
    const from = vi.fn(() => ({
      select: vi.fn(() => preflightQuery),
      upsert,
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const saveToLocalSpy = vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);
    setBlackBoxEntries([entry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(entry, 'user-1', operationId)).resolves.toBe(true);

    expect(upsert).not.toHaveBeenCalled();
    expect(saveToLocalSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: entry.id,
      isCompleted: true,
      syncStatus: 'synced',
    }), expect.objectContaining({ isCurrent: expect.any(Function) }));
    expect(blackBoxEntriesMap().get(entry.id)).toEqual(expect.objectContaining({
      isCompleted: true,
      syncStatus: 'synced',
    }));
    expect(mockSentry.captureExpectedState).toHaveBeenCalledWith(
      'pushBlackBoxEntry',
      'conflict',
      expect.objectContaining({
        entityType: 'blackbox',
        entryId: entry.id,
        resultStatus: 'remote-newer',
      }),
    );
    expect(mockSentry.captureMessage).not.toHaveBeenCalled();

    const audit = new DataSafetyAuditPersistence().load('user-1');
    expect(audit.lastWriteExplain).toMatchObject({
      operationId,
      actor: { sourceUserId: 'user-1' },
      entity: { type: 'blackbox', id: entry.id },
      operation: 'upsert',
      updatedAtBaseline: null,
      beforeVersion: entry.updatedAt,
      afterVersion: '2026-03-04T00:00:05.000Z',
      queueResult: { enteredRetryQueue: false, retryCount: 0 },
      rpcResult: { status: 'remote-newer', remoteUpdatedAt: '2026-03-04T00:00:05.000Z' },
      lwwDecision: { decision: 'remote-kept', reason: 'remote-newer' },
      lastSyncTime: { before: null, after: null, advanced: false },
    });
    expect(audit.replayLog[0]).toMatchObject({
      operationId,
      entityType: 'blackbox',
      entityId: entry.id,
      operation: 'upsert',
      baseUpdatedAt: null,
      queue: { enteredRetryQueue: false, retryCount: 0 },
      rpc: { status: 'remote-newer', remoteUpdatedAt: '2026-03-04T00:00:05.000Z' },
      lww: { decision: 'remote-kept', reason: 'remote-newer' },
    });
  });

  it('should reconcile server authority instead of marking stale RPC payload as synced', async () => {
    const operationId = 'op-blackbox-rpc-stale-payload';
    const entry = createEntry({
      id: crypto.randomUUID(),
      updatedAt: '2026-03-04T00:00:00.000Z',
      isCompleted: false,
      syncStatus: 'pending',
    });
    const remoteRow = {
      id: entry.id,
      project_id: null,
      user_id: 'user-1',
      content: 'entry',
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-03-04T00:00:00.000Z',
      updated_at: '2026-03-04T00:00:08.000Z',
      is_read: false,
      is_completed: true,
      is_archived: false,
      snooze_until: null,
      snooze_count: 0,
      deleted_at: null,
    };
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    mockSyncRpcClient.upsertBlackboxEntry.mockResolvedValueOnce({
      status: 'applied',
      serverUpdatedAt: '2026-03-04T00:00:08.000Z',
      stalePayload: true,
      raw: { stale_payload: true },
    });
    const maybeSingle = vi.fn()
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: remoteRow, error: null });
    const preflightQuery = createPreflightQuery(maybeSingle);
    const upsert = vi.fn();
    const from = vi.fn(() => ({
      select: vi.fn(() => preflightQuery),
      upsert,
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const saveToLocalSpy = vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);
    setBlackBoxEntries([entry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(entry, 'user-1', operationId)).resolves.toBe(true);

    expect(upsert).not.toHaveBeenCalled();
    expect(saveToLocalSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: entry.id,
      isCompleted: true,
      syncStatus: 'synced',
    }), expect.objectContaining({ isCurrent: expect.any(Function) }));
    expect(saveToLocalSpy.mock.calls.map(([saved]) => saved)).not.toContainEqual(expect.objectContaining({
      id: entry.id,
      isCompleted: false,
      syncStatus: 'synced',
    }));
  });

  it('should defer push when preflight cannot be scoped by user id', async () => {
    const entry = createEntry({
      id: crypto.randomUUID(),
      updatedAt: '2026-03-04T00:00:00.000Z',
      syncStatus: 'pending',
    });
    mockSyncRpcClient.isFeatureEnabled.mockReturnValue(true);
    const select = vi.fn(() => ({
      maybeSingle: vi.fn(async () => ({ data: null, error: null })),
    }));
    const upsert = vi.fn();
    const from = vi.fn(() => ({ select, upsert }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    setBlackBoxEntries([entry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(entry)).resolves.toBe(false);

    expect(mockSyncRpcClient.upsertBlackboxEntry).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(blackBoxEntriesMap().get(entry.id)).toEqual(expect.objectContaining({
      id: entry.id,
      syncStatus: 'pending',
    }));
  });

  it('should not overwrite a newer local snapshot that arrives while an older push is in flight', async () => {
    const entryId = crypto.randomUUID();
    const olderEntry = createEntry({
      id: entryId,
      updatedAt: '2026-03-04T00:00:00.000Z',
      isCompleted: false,
    });
    const newerEntry = createEntry({
      id: entryId,
      updatedAt: '2026-03-04T00:00:05.000Z',
      isCompleted: true,
    });
    const preflightQuery = createPreflightQuery(vi.fn(async () => ({ data: null, error: null })));
    const from = vi.fn(() => ({
      select: vi.fn(() => preflightQuery),
      insert: vi.fn(() => ({
        select: vi.fn(() => ({
          single: vi.fn(async () => {
            setBlackBoxEntries([newerEntry]);
            return {
              data: { id: olderEntry.id, updated_at: olderEntry.updatedAt },
              error: null,
            };
          }),
        })),
      })),
      update: vi.fn(),
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const saveToLocalSpy = vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);

    setBlackBoxEntries([olderEntry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(olderEntry)).resolves.toBe(true);
    // 【2026-05-18 根因修复·阶段 2】更晚的内存快照必须被持久化到 IDB，否则新会话冷启动
    // 时仍会看到旧的 olderEntry 并继续把"待同步"标签挂在 UI 上。
    // 但绝对不能用 olderEntry 覆盖 IDB——那才是这个测试要守住的本质不变量。
    expect(saveToLocalSpy).not.toHaveBeenCalledWith(expect.objectContaining({
      updatedAt: olderEntry.updatedAt,
    }));
    expect(blackBoxEntriesMap().get(entryId)).toEqual(expect.objectContaining({
      updatedAt: newerEntry.updatedAt,
      isCompleted: true,
    }));
  });

  it('should not overwrite a newer local pending snapshot when preflight sees a newer server row', async () => {
    const entryId = crypto.randomUUID();
    const olderEntry = createEntry({
      id: entryId,
      updatedAt: '2026-03-04T00:00:00.000Z',
      isCompleted: false,
    });
    const newerLocalEntry = createEntry({
      id: entryId,
      updatedAt: '2026-03-04T00:00:05.000Z',
      isCompleted: true,
      syncStatus: 'pending',
    });
    const serverRow = {
      id: entryId,
      project_id: null,
      user_id: 'user-1',
      content: 'entry',
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-03-04T00:00:00.000Z',
      updated_at: '2026-03-04T00:00:03.000Z',
      is_read: false,
      is_completed: false,
      is_archived: false,
      snooze_until: null,
      snooze_count: 0,
      deleted_at: null,
    };
    const maybeSingle = vi.fn(async () => {
      setBlackBoxEntries([newerLocalEntry]);
      return { data: serverRow, error: null };
    });
    const preflightQuery = createPreflightQuery(maybeSingle);
    const select = vi.fn(() => preflightQuery);
    const upsert = vi.fn();
    const from = vi.fn(() => ({ select, upsert }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const saveToLocalSpy = vi.spyOn(service, 'saveToLocal').mockResolvedValue(undefined);

    setBlackBoxEntries([olderEntry]);
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.pushToServer(olderEntry)).resolves.toBe(true);

    expect(upsert).not.toHaveBeenCalled();
    expect(saveToLocalSpy).not.toHaveBeenCalledWith(expect.objectContaining({
      updatedAt: serverRow.updated_at,
    }));
    expect(blackBoxEntriesMap().get(entryId)).toEqual(expect.objectContaining({
      updatedAt: newerLocalEntry.updatedAt,
      isCompleted: true,
      syncStatus: 'pending',
    }));
  });

  it('should settle a legacy review when the owner-scoped remote row is equivalent', async () => {
    const entry = createEntry({ id: crypto.randomUUID(), syncStatus: 'pending' });
    const remoteRow = {
      id: entry.id, project_id: null, user_id: 'user-1', content: entry.content,
      focus_meta: null, date: entry.date, created_at: entry.createdAt,
      updated_at: '2026-03-04T00:00:03.000Z', is_read: entry.isRead,
      is_completed: entry.isCompleted, is_archived: entry.isArchived,
      snooze_until: null, snooze_count: 0, deleted_at: null,
    };
    const receiptQuery = createPreflightQuery(vi.fn(async () => ({ data: null, error: null })));
    const remoteQuery = createPreflightQuery(vi.fn(async () => ({ data: remoteRow, error: null })));
    const from = vi.fn((table: string) => ({
      select: vi.fn(() => table === 'sync_operation_log' ? receiptQuery : remoteQuery),
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    supabase.clientAsync.mockResolvedValue({ from });

    const operationId = crypto.randomUUID();
    await expect(service.reconcileLegacyReviewEntry(entry, 'user-1', operationId)).resolves.toMatchObject({
      status: 'settled', evidence: { localEntry: { id: entry.id }, remote: { state: 'present', entry: { id: entry.id } }, receipt: { state: 'absent' } },
    });
    expect(receiptQuery.eq).toHaveBeenCalledWith('user_id', 'user-1');
    expect(receiptQuery.eq).toHaveBeenCalledWith('operation_id', operationId);
    expect(remoteQuery.eq).toHaveBeenCalledWith('user_id', 'user-1');
    expect(remoteQuery.eq).toHaveBeenCalledWith('id', entry.id);
  });

  it('keeps legacy review unknown when the owner-scoped remote read fails', async () => {
    const entry = createEntry({ id: crypto.randomUUID(), syncStatus: 'pending' });
    const receiptQuery = createPreflightQuery(vi.fn(async () => ({ data: null, error: null })));
    const remoteQuery = createPreflightQuery(vi.fn(async () => ({ data: null, error: new Error('timeout') })));
    const from = vi.fn((table: string) => ({
      select: vi.fn(() => table === 'sync_operation_log' ? receiptQuery : remoteQuery),
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.reconcileLegacyReviewEntry(entry, 'user-1', crypto.randomUUID())).resolves.toMatchObject({
      status: 'unknown', evidence: { remote: { state: 'unreadable' }, receipt: { state: 'absent' } },
    });
  });

  it('reports remote-missing only when both the receipt and remote entity are absent', async () => {
    const entry = createEntry({ id: crypto.randomUUID(), syncStatus: 'pending' });
    const receiptQuery = createPreflightQuery(vi.fn(async () => ({ data: null, error: null })));
    const remoteQuery = createPreflightQuery(vi.fn(async () => ({ data: null, error: null })));
    const from = vi.fn((table: string) => ({
      select: vi.fn(() => table === 'sync_operation_log' ? receiptQuery : remoteQuery),
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.reconcileLegacyReviewEntry(entry, 'user-1', crypto.randomUUID())).resolves.toEqual({
      status: 'missing', receiptConsumed: false, reason: 'remote-row-absent',
      evidence: expect.objectContaining({ localEntry: expect.objectContaining({ id: entry.id }), remote: { state: 'absent' } }),
    });
  });

  it('allows an explicit new operation when a consumed receipt exists but its current remote row is absent', async () => {
    const entry = createEntry({ id: crypto.randomUUID(), syncStatus: 'pending' });
    const operationId = crypto.randomUUID();
    const receiptQuery = createPreflightQuery(vi.fn(async () => ({
      data: { operation_id: operationId, user_id: 'user-1', entity_type: 'blackbox', entity_id: entry.id, status: 'applied' },
      error: null,
    })));
    const remoteQuery = createPreflightQuery(vi.fn(async () => ({ data: null, error: null })));
    const from = vi.fn((table: string) => ({
      select: vi.fn(() => table === 'sync_operation_log' ? receiptQuery : remoteQuery),
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.reconcileLegacyReviewEntry(entry, 'user-1', operationId)).resolves.toEqual({
      status: 'missing', receiptConsumed: true, reason: 'applied',
      evidence: expect.objectContaining({ receipt: { state: 'present', operationId, userId: 'user-1', entityType: 'blackbox', entityId: entry.id, status: 'applied' } }),
    });
    expect(from.mock.calls.map(([table]) => table)).toEqual(['sync_operation_log', 'black_box_entries']);
  });

  it('replays only an unconsumed UUID operation when its remote baseline is strictly older', async () => {
    const entry = createEntry({
      id: crypto.randomUUID(), syncStatus: 'pending', updatedAt: '2026-03-04T00:00:04.000Z',
    });
    const remoteRow = {
      id: entry.id, project_id: null, user_id: 'user-1', content: entry.content + ' remote',
      focus_meta: null, date: entry.date, created_at: entry.createdAt,
      updated_at: '2026-03-04T00:00:03.000Z', is_read: entry.isRead,
      is_completed: entry.isCompleted, is_archived: entry.isArchived,
      snooze_until: null, snooze_count: 0, deleted_at: null,
    };
    const receiptQuery = createPreflightQuery(vi.fn(async () => ({ data: null, error: null })));
    const remoteQuery = createPreflightQuery(vi.fn(async () => ({ data: remoteRow, error: null })));
    const from = vi.fn((table: string) => ({
      select: vi.fn(() => table === 'sync_operation_log' ? receiptQuery : remoteQuery),
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.reconcileLegacyReviewEntry(entry, 'user-1', crypto.randomUUID())).resolves.toMatchObject({
      status: 'replay', evidence: { localEntry: { id: entry.id }, remote: { state: 'present', entry: { content: entry.content + ' remote' } }, receipt: { state: 'absent' } },
    });
    expect(from.mock.calls.map(([table]) => table)).toEqual(['sync_operation_log', 'black_box_entries']);
  });

  it('reports a readable divergent remote row as an explicit conflict without replay', async () => {
    const entry = createEntry({
      id: crypto.randomUUID(), syncStatus: 'pending', updatedAt: '2026-03-04T00:00:01.000Z',
    });
    const remoteRow = {
      id: entry.id, project_id: null, user_id: 'user-1', content: entry.content + ' remote',
      focus_meta: null, date: entry.date, created_at: entry.createdAt,
      updated_at: '2026-03-04T00:00:03.000Z', is_read: entry.isRead,
      is_completed: entry.isCompleted, is_archived: entry.isArchived,
      snooze_until: null, snooze_count: 0, deleted_at: null,
    };
    const receiptQuery = createPreflightQuery(vi.fn(async () => ({ data: null, error: null })));
    const remoteQuery = createPreflightQuery(vi.fn(async () => ({ data: remoteRow, error: null })));
    const from = vi.fn((table: string) => ({
      select: vi.fn(() => table === 'sync_operation_log' ? receiptQuery : remoteQuery),
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.reconcileLegacyReviewEntry(entry, 'user-1', crypto.randomUUID())).resolves.toMatchObject({
      status: 'divergent', receiptConsumed: false, reason: 'remote-version-divergent',
      evidence: {
        decision: 'remote-divergent',
        remote: { state: 'present', entry: { content: entry.content + ' remote' } },
        receipt: { state: 'absent' },
      },
    });
  });

  it('does not query the UUID receipt table for a legacy non-UUID operationId and never replays it', async () => {
    const entry = createEntry({
      id: crypto.randomUUID(), syncStatus: 'pending', updatedAt: '2026-03-04T00:00:04.000Z',
    });
    const remoteRow = {
      id: entry.id, project_id: null, user_id: 'user-1', content: entry.content + ' remote',
      focus_meta: null, date: entry.date, created_at: entry.createdAt,
      updated_at: '2026-03-04T00:00:03.000Z', is_read: entry.isRead,
      is_completed: entry.isCompleted, is_archived: entry.isArchived,
      snooze_until: null, snooze_count: 0, deleted_at: null,
    };
    const remoteQuery = createPreflightQuery(vi.fn(async () => ({ data: remoteRow, error: null })));
    const from = vi.fn(() => ({ select: vi.fn(() => remoteQuery) }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.reconcileLegacyReviewEntry(entry, 'user-1', 'legacy-operation-id'))
      .resolves.toMatchObject({
        status: 'divergent', receiptConsumed: false, reason: 'remote-version-divergent',
        evidence: { receipt: { state: 'unqueryable', reason: 'invalid-legacy-operation-id' } },
      });
    expect(from).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledWith('black_box_entries');
  });

  it('does not replay a blackbox operation whose server receipt already consumed the operationId', async () => {
    const entry = createEntry({
      id: crypto.randomUUID(), syncStatus: 'pending', updatedAt: '2026-03-04T00:00:04.000Z',
    });
    const operationId = crypto.randomUUID();
    const receipt = {
      operation_id: operationId, user_id: 'user-1', entity_type: 'blackbox',
      entity_id: entry.id, status: 'applied',
    };
    const remoteRow = {
      id: entry.id, project_id: null, user_id: 'user-1', content: `${entry.content} remote`,
      focus_meta: null, date: entry.date, created_at: entry.createdAt,
      updated_at: '2026-03-04T00:00:03.000Z', is_read: entry.isRead,
      is_completed: entry.isCompleted, is_archived: entry.isArchived,
      snooze_until: null, snooze_count: 0, deleted_at: null,
    };
    const receiptQuery = createPreflightQuery(vi.fn(async () => ({ data: receipt, error: null })));
    const remoteQuery = createPreflightQuery(vi.fn(async () => ({ data: remoteRow, error: null })));
    const from = vi.fn((table: string) => ({
      select: vi.fn(() => table === 'sync_operation_log' ? receiptQuery : remoteQuery),
    }));
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    supabase.clientAsync.mockResolvedValue({ from });

    await expect(service.reconcileLegacyReviewEntry(entry, 'user-1', operationId)).resolves.toMatchObject({
      status: 'divergent', receiptConsumed: true, reason: 'applied',
      evidence: { decision: 'receipt-consumed', receipt: { state: 'present', operationId, status: 'applied' } },
    });
  });
}
