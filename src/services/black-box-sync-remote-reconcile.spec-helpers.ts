import { IDBFactory } from 'fake-indexeddb';
import { TestBed } from '@angular/core/testing';
import { expect, it, vi } from 'vitest';

import { blackBoxEntriesMap, setBlackBoxEntries } from '../state/focus-stores';
import { SupabaseClientService } from './supabase-client.service';
import { BlackBoxSyncService } from './black-box-sync.service';
import { blackBoxCursorGenerationKey, type BlackBoxSyncCursor } from './black-box-sync-cursor';
import { blackBoxSyncRemoteReconcileStartupSpecs } from './black-box-sync-remote-reconcile-startup.spec-helpers';
import {
  createEntry,
  createLegacyEntryWithUndefinedDeletedAt,
  createScopedQuery,
} from './black-box-sync.spec-helpers';

export interface BlackBoxSyncRemoteReconcileSpecContext {
  getService: () => BlackBoxSyncService;
  getAuthSignals: () => {
    sessionInitialized: { set(value: boolean): void };
    runtimeState: { set(value: 'idle' | 'pending' | 'ready' | 'failed'): void };
    authState: { update(updater: (state: { userId: string | null; isCheckingSession: boolean }) => { userId: string | null; isCheckingSession: boolean }): void };
    currentUserId: { set(value: string | null): void };
  };
}

export type BlackBoxSyncRemoteReconcileSpecTools = {
  service: () => BlackBoxSyncService;
  authSignals: () => ReturnType<BlackBoxSyncRemoteReconcileSpecContext['getAuthSignals']>;
};

export type BlackBoxSyncRemoteReconcileSpec = readonly [
  name: string,
  run: (tools: BlackBoxSyncRemoteReconcileSpecTools) => Promise<void>,
];

const blackBoxSyncRemoteReconcileSpecs: readonly BlackBoxSyncRemoteReconcileSpec[] = [
  ['should reconcile pending local entries against server rows even when delta pull returns empty', runBlackBoxSyncRemoteReconcileSpec1],
  ['keeps a pending entry when its remote counterpart has no sync timestamp', tools => runBlackBoxSyncRemoteReconcileSpec1(tools, null)],
  ['keeps a pending entry when the remote batch returns that ID for a different owner', tools => runBlackBoxSyncRemoteReconcileSpec1(tools, undefined, 'owner')],
  ['keeps a pending entry when the remote batch returns an unrequested ID', tools => runBlackBoxSyncRemoteReconcileSpec1(tools, undefined, 'id')],
  ['should preserve local black box content when pulling a newer blank remote row', runBlackBoxSyncRemoteReconcileSpec2],
  ['should pull black box deltas with a safety lookback and stable id ordering', runBlackBoxSyncRemoteReconcileSpec3],
  ['should scope delta pull with resolved session user when caller has no expected user', runBlackBoxSyncRemoteReconcileSpec4],
  ['keeps a committed old-owner pull out of the new owner view', tools => verifyScopeChangeDuringDeltaSave(tools, 'owner')],
  ['keeps a committed old-generation pull out of a reopened owner view', tools => verifyScopeChangeDuringDeltaSave(tools, 'generation')],
  ['should not mark pull fresh when delta query cannot be user scoped', runBlackBoxSyncRemoteReconcileSpec5],
  ['should page black box delta pulls to avoid unbounded Supabase reads', runBlackBoxSyncRemoteReconcileSpec6],
  ['resumes a budgeted pull through same-timestamp rows before confirming coverage', tools => runBlackBoxSyncRemoteReconcileSpec6(tools, true)],
  ['resumes a budgeted pull when the remote watermark is unavailable', tools => runBlackBoxSyncRemoteReconcileSpec6(tools, true, false)],
  ['resumes a budgeted lookback before the durable cursor without rewinding it', tools => runBlackBoxSyncRemoteReconcileSpec6(tools, true, true, 'lookback')],
  ['resumes a budgeted lookback from a legacy timestamp-only checkpoint', tools => runBlackBoxSyncRemoteReconcileSpec6(tools, true, true, 'legacy-lookback')],
  ['keeps the cursor before a malformed remote page and retries it after correction', tools => runBlackBoxSyncRemoteReconcileSpec6(tools, false, true, 'malformed')],
  ['keeps the cursor before an unsorted remote page and retries it after correction', tools => runBlackBoxSyncRemoteReconcileSpec6(tools, false, true, 'unsorted')],
  ['rejects a remote page containing a row outside the requested owner', tools => runBlackBoxSyncRemoteReconcileSpec6(tools, false, true, 'foreign-owner')],
  ['rejects a remote page containing a row past the requested watermark', tools => runBlackBoxSyncRemoteReconcileSpec6(tools, false, true, 'beyond-watermark')],
  ['rejects a repeated remote page and retries from the last committed cursor', tools => runBlackBoxSyncRemoteReconcileSpec6(tools, false, true, 'repeated')],
  ['rewinds a future durable cursor and resumes a budgeted recovery', tools => verifyFutureCursorRecovery(tools, false)],
  ['does not rewind a cursor replaced by another tab', tools => verifyFutureCursorRecovery(tools, true)],
  ['does not rewind when another tab changes its generation but retains the cursor', tools => verifyFutureCursorRecovery(tools, true, true)],
  ['rechecks a fresh cursor invalidated by restore in another tab', tools => verifyRestoreInvalidationAcrossConnections(tools, 'manual')],
  ['rechecks a resume cooldown after restore in another tab', tools => verifyRestoreInvalidationAcrossConnections(tools, 'resume')],
  ['revalidates durable pull coverage when another tab changes the generation without changing the cursor', tools => verifyRestoreInvalidationAcrossConnections(tools, 'manual', true)],
  ['should not advance the black box cursor in memory when cursor persistence fails', runBlackBoxSyncRemoteReconcileSpec7],
  ['should clear pending when server already reflects the same newer-local mutation', runBlackBoxSyncRemoteReconcileSpec8],
  ['should reconcile pending entries with equivalent focusMeta even when json key order differs', runBlackBoxSyncRemoteReconcileSpec9],
  ['should clear stale pending when server row only differs by timestamp/null formatting', runBlackBoxSyncRemoteReconcileSpec10],
  ['should reconcile pending deleted tombstones against server tombstones', runBlackBoxSyncRemoteReconcileSpec11],
  ...blackBoxSyncRemoteReconcileStartupSpecs,
];

export function registerBlackBoxSyncRemoteReconcileSpecs(context: BlackBoxSyncRemoteReconcileSpecContext): void {
  const tools: BlackBoxSyncRemoteReconcileSpecTools = {
    service: () => context.getService(),
    authSignals: () => context.getAuthSignals(),
  };

  for (const [name, run] of blackBoxSyncRemoteReconcileSpecs) {
    it(name, () => run(tools));
  }
}

async function runBlackBoxSyncRemoteReconcileSpec1(
  tools: BlackBoxSyncRemoteReconcileSpecTools,
  updatedAt: string | null = '2026-03-04T00:00:00.000Z',
  mismatched?: 'owner' | 'id',
): Promise<void> {
  const { service } = tools;

    const entryId = crypto.randomUUID();
    const pendingEntry = createEntry({
      id: entryId,
      updatedAt: '2026-03-04T00:00:00.000Z',
      isRead: true,
      syncStatus: 'pending',
    });
    const remoteRow = {
      id: mismatched === 'id' ? crypto.randomUUID() : entryId,
      project_id: null,
      user_id: mismatched === 'owner' ? 'user-2' : 'user-1',
      content: 'entry',
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-03-04T00:00:00.000Z',
      updated_at: updatedAt,
      is_read: true,
      is_completed: false,
      is_archived: false,
      snooze_until: null,
      snooze_count: 0,
      deleted_at: null,
    };
    const inQuery = vi.fn().mockResolvedValue({ data: [remoteRow], error: null });
    const orderedResult = {
      data: [],
      error: null,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const scopedQuery = createScopedQuery({
      gt: gtQuery,
      in: inQuery,
    });
    const selectQuery = vi.fn(() => scopedQuery);
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: '2026-03-05T00:00:00.000Z', error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const save = vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    (service() as unknown as { lastSyncTime: string | null }).lastSyncTime = '2026-03-05T00:00:00.000Z';
    supabase.clientAsync.mockResolvedValue({ from, rpc });
    setBlackBoxEntries([pendingEntry]);

    await service().pullChanges({ reason: 'panel-open', force: true });

    expect(scopedQuery.eq).toHaveBeenCalledWith('user_id', 'user-1');
    expect(inQuery).toHaveBeenCalledWith('id', [entryId]);
    if (updatedAt === null || mismatched) {
      expect(save).not.toHaveBeenCalled();
      expect(blackBoxEntriesMap().get(entryId)).toEqual(pendingEntry);
    } else {
      expect(blackBoxEntriesMap().get(entryId)?.syncStatus).toBe('synced');
    }
}

async function runBlackBoxSyncRemoteReconcileSpec2(tools: BlackBoxSyncRemoteReconcileSpecTools): Promise<void> {
  const { service } = tools;

    const entryId = crypto.randomUUID();
    const localEntry = createEntry({
      id: entryId,
      content: 'local full content',
      updatedAt: '2026-03-04T00:00:00.000Z',
      syncStatus: 'synced',
    });
    const remoteRow = {
      id: entryId,
      project_id: null,
      user_id: 'user-1',
      content: '',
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
    const orderedResult = {
      data: [remoteRow],
      error: null,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const selectQuery = vi.fn(() => createScopedQuery({
      gt: gtQuery,
    }));
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const saveToLocalSpy = vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    setBlackBoxEntries([localEntry]);
    supabase.clientAsync.mockResolvedValue({ from, rpc });

    await service().pullChanges({ reason: 'panel-open', force: true });

    expect(saveToLocalSpy).toHaveBeenCalledWith(expect.objectContaining({
      id: entryId,
      content: 'local full content',
      isCompleted: true,
      syncStatus: 'synced',
    }), expect.objectContaining({
      expected: expect.objectContaining({ id: entryId, content: 'local full content' }),
      isCurrent: expect.any(Function),
    }));
    expect(blackBoxEntriesMap().get(entryId)).toEqual(expect.objectContaining({
      content: 'local full content',
      isCompleted: true,
      syncStatus: 'synced',
    }));
}

async function runBlackBoxSyncRemoteReconcileSpec3(tools: BlackBoxSyncRemoteReconcileSpecTools): Promise<void> {
  const { service } = tools;

    const orderedResult = {
      data: [],
      error: null,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const scopedQuery = createScopedQuery({
      gt: gtQuery,
    });
    const selectQuery = vi.fn(() => scopedQuery);
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    (service() as unknown as { currentSyncUserId: string | null }).currentSyncUserId = 'user-1';
    (service() as unknown as { lastSyncTime: string | null }).lastSyncTime = '2026-03-05T00:00:30.000Z';
    supabase.clientAsync.mockResolvedValue({ from, rpc });

    await service().pullChanges({ reason: 'panel-open', force: true });

    expect(scopedQuery.eq).toHaveBeenCalledWith('user_id', 'user-1');
    expect(gtQuery).toHaveBeenCalledWith('updated_at', '2026-03-05T00:00:00.000Z');
    expect(orderedResult.order).toHaveBeenCalledWith('updated_at', { ascending: true });
    expect(orderedResult.order).toHaveBeenCalledWith('id', { ascending: true });
}

async function runBlackBoxSyncRemoteReconcileSpec4(tools: BlackBoxSyncRemoteReconcileSpecTools): Promise<void> {
  const { service } = tools;

    const orderedResult = {
      data: [],
      error: null,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const scopedQuery = createScopedQuery({
      gt: gtQuery,
    });
    const selectQuery = vi.fn(() => scopedQuery);
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    supabase.clientAsync.mockResolvedValue({ from, rpc });

    await (service() as unknown as {
      doPullChanges: (preferRemoteForSyncedLocalDuringPull: boolean, expectedUserId?: string) => Promise<boolean>;
    }).doPullChanges(false, undefined);

    expect(scopedQuery.eq).toHaveBeenCalledWith('user_id', 'user-1');
    expect(gtQuery).toHaveBeenCalledWith('updated_at', '1970-01-01T00:00:00Z');
}

async function runBlackBoxSyncRemoteReconcileSpec5(tools: BlackBoxSyncRemoteReconcileSpecTools): Promise<void> {
  const { service } = tools;

    const gtQuery = vi.fn(() => ({
      data: [],
      error: null,
      order: vi.fn(),
    }));
    const selectQuery = vi.fn(() => ({
      gt: gtQuery,
    }));
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    vi.spyOn(service(), 'loadFromLocal').mockResolvedValue([]);
    supabase.clientAsync.mockResolvedValue({ from, rpc });

    await service().pullChanges({ reason: 'panel-open', force: true });

    expect(gtQuery).not.toHaveBeenCalled();
    expect((service() as unknown as { lastPullTime: number }).lastPullTime).toBe(0);
}

async function runBlackBoxSyncRemoteReconcileSpec6(
  tools: BlackBoxSyncRemoteReconcileSpecTools,
  limitEachPull = false,
  watermarkAvailable = true,
  scenario?: 'malformed' | 'unsorted' | 'foreign-owner' | 'beyond-watermark' | 'repeated' | 'lookback' | 'legacy-lookback',
): Promise<void> {
  const { service } = tools;

    const rows = [0, 1, 2].map(index => ({
      id: `11111111-1111-4111-8111-00000000000${index === 2 ? 0 : index + 1}`,
      project_id: null,
      user_id: 'user-1',
      content: `entry ${index}`,
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-03-04T00:00:00.000Z',
      updated_at: `2026-03-05T00:00:00.00000${index === 2 ? 2 : 1}Z`,
      is_read: false,
      is_completed: false,
      is_archived: false,
      snooze_until: null,
      snooze_count: 0,
      deleted_at: null,
    }));
    let page = 0;
    let firstPage = rows.slice(0, 2);
    const lookback = scenario === 'lookback' || scenario === 'legacy-lookback';
    const pageFailure = lookback ? undefined : scenario;
    if (pageFailure === 'malformed') firstPage[0] = { ...rows[0], id: 'malformed-id' };
    if (pageFailure === 'unsorted') firstPage.reverse();
    if (pageFailure === 'foreign-owner') firstPage[1] = { ...rows[1], user_id: 'user-2' };
    if (pageFailure === 'beyond-watermark') {
      firstPage[1] = { ...rows[1], updated_at: '2026-03-05T00:00:00.000003Z' };
    }
    const limit = vi.fn(() => Promise.resolve({
      data: page++ < (pageFailure === 'repeated' ? 2 : 1) ? firstPage : rows.slice(2),
      error: null,
    }));
    const upperWatermark = rows[2].updated_at;
    const lte = vi.fn(() => orderedResult);
    const orderedResult = {
      lte,
      limit,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const orQuery = vi.fn(() => orderedResult);
    const selectQuery = vi.fn(() => createScopedQuery({
      gt: gtQuery,
      or: orQuery,
    }));
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue(watermarkAvailable
      ? { data: upperWatermark, error: null }
      : { data: null, error: { message: 'watermark temporarily unavailable' } });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const save = vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    if (pageFailure) vi.spyOn(service(), 'loadFromLocal').mockResolvedValue([]);
    (service() as unknown as { currentSyncUserId: string | null }).currentSyncUserId = 'user-1';
    (service() as unknown as { BLACKBOX_PULL_PAGE_SIZE: number }).BLACKBOX_PULL_PAGE_SIZE = 2;
    supabase.clientAsync.mockResolvedValue({ from, rpc });

    const cursorStore = service() as unknown as {
      persistBlackBoxCursorIfNewer(cursor: { updatedAt: string; id: string }): Promise<{ updatedAt: string; id: string }>;
      BLACKBOX_PULL_MAX_PAGES: number;
      lastSyncCursor: BlackBoxSyncCursor | null;
    };
    const persistCursor = vi.spyOn(cursorStore, 'persistBlackBoxCursorIfNewer').mockImplementation(async cursor => cursor);
    if (limitEachPull) cursorStore.BLACKBOX_PULL_MAX_PAGES = 1;
    const initialCursor = lookback ? {
      updatedAt: upperWatermark,
      id: scenario === 'legacy-lookback' ? '' : rows[2].id,
    } : null;
    if (initialCursor) cursorStore.lastSyncCursor = initialCursor;

    if (pageFailure === 'repeated') {
      await service().pullChanges({ reason: 'panel-open', force: true });
      const checkpoint = { updatedAt: rows[1].updated_at, id: rows[1].id };
      expect(limit).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledTimes(2);
      expect(persistCursor).toHaveBeenCalledExactlyOnceWith(checkpoint);
      expect(blackBoxEntriesMap().size).toBe(2);
      expect(service().hasCompletedPullThrough('user-1', upperWatermark)).toBe(false);

      orQuery.mockClear();
      await service().pullChanges({ reason: 'panel-open', force: true });
      expect(orQuery).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`id.gt.${checkpoint.id}`));
      expect(gtQuery).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledTimes(3);
      expect(blackBoxEntriesMap().size).toBe(3);
      expect(service().hasCompletedPullThrough('user-1', upperWatermark)).toBe(true);
      return;
    }

    if (pageFailure) {
      await service().pullChanges({ reason: 'panel-open', force: true });

      expect(limit).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(persistCursor).not.toHaveBeenCalled();
      expect(blackBoxEntriesMap().size).toBe(0);
      expect(service().hasCompletedPullThrough('user-1', upperWatermark)).toBe(false);

      firstPage = rows.slice(0, 2);
      page = 0;
      vi.clearAllMocks();
    }

    await service().pullChanges({ reason: 'panel-open', force: true });

    if (limitEachPull) {
      expect(service().hasCompletedPullThrough('user-1', upperWatermark)).toBe(false);
      if (initialCursor) {
        expect(cursorStore.lastSyncCursor).toBe(initialCursor);
        expect(persistCursor).not.toHaveBeenCalled();
      }
      await service().pullChanges({ reason: 'panel-open', force: true });
      expect(gtQuery).toHaveBeenCalledTimes(1);
      expect(rpc).toHaveBeenCalledTimes(2);
    } else {
      expect(rpc).toHaveBeenCalledExactlyOnceWith('get_black_box_sync_watermark');
    }
    expect(service().hasCompletedPullThrough('user-1', upperWatermark)).toBe(watermarkAvailable);
    expect(service().hasCompletedPullThrough('user-2', upperWatermark)).toBe(false);
    expect(service().hasCompletedPullThrough('user-1', '2026-03-05T00:00:00.000003Z')).toBe(false);
    expect(lte.mock.calls).toEqual(watermarkAvailable
      ? [['updated_at', upperWatermark], ['updated_at', upperWatermark]]
      : []);
    expect(limit).toHaveBeenCalledWith(2);
    expect(limit).toHaveBeenCalledTimes(2);
    expect(gtQuery).toHaveBeenCalledWith('updated_at', initialCursor
      ? '2026-03-04T23:59:30.000Z'
      : '1970-01-01T00:00:00Z');
    expect(orQuery).toHaveBeenCalledWith(expect.stringContaining(`id.gt.${rows[1].id}`));
    expect(blackBoxEntriesMap().size).toBe(3);
}

async function verifyScopeChangeDuringDeltaSave(
  tools: BlackBoxSyncRemoteReconcileSpecTools,
  change: 'owner' | 'generation',
): Promise<void> {
  const sync = tools.service();
  const internals = sync as unknown as {
    realtimeSubscriptionGeneration: number;
    commitBlackBoxCursor(cursor: BlackBoxSyncCursor, owner: string): Promise<void>;
  };
  const commitCursor = vi.spyOn(internals, 'commitBlackBoxCursor');
  const row = {
    id: crypto.randomUUID(), user_id: 'user-1', content: 'old owner entry',
    updated_at: '2026-03-05T00:00:00Z', deleted_at: null,
  };
  const query = { lte: () => query, order: () => query, limit: async () => ({ data: [row], error: null }) };
  const supabase = TestBed.inject(SupabaseClientService) as unknown as { clientAsync: ReturnType<typeof vi.fn> };
  supabase.clientAsync.mockResolvedValue({
    from: () => ({ select: () => createScopedQuery({ gt: () => query }) }),
    rpc: async () => ({ data: row.updated_at, error: null }),
  });
  const save = vi.spyOn(sync, 'saveToLocal').mockImplementation(async () => {
    if (change === 'owner') {
      tools.authSignals().currentUserId.set('user-2');
      tools.authSignals().authState.update(state => ({ ...state, userId: 'user-2' }));
    } else {
      internals.realtimeSubscriptionGeneration += 1;
    }
    setBlackBoxEntries([]);
  });

  await sync.pullChanges({ reason: 'panel-open', force: true });

  expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: row.id, userId: 'user-1' }), {
    expected: null,
    isCurrent: expect.any(Function),
  });
  expect(blackBoxEntriesMap().has(row.id)).toBe(false);
  expect(commitCursor).not.toHaveBeenCalled();
}

async function verifyRestoreInvalidationAcrossConnections(
  tools: BlackBoxSyncRemoteReconcileSpecTools,
  reason: 'manual' | 'resume',
  sameCursor = false,
): Promise<void> {
  const sync = tools.service();
  const state = sync as unknown as {
    db: IDBDatabase | null;
    currentSyncUserId: string;
    SYNC_METADATA_STORE: string;
    getLastSyncTimeKey(owner: string): string;
  };
  const factory = new IDBFactory();
  const open = () => new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open('black-box-restore-cursor', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(state.SYNC_METADATA_STORE, { keyPath: 'key' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const pullDb = await open();
  const restoreDb = await open();
  state.db = pullDb;
  state.currentSyncUserId = 'user-1';
  const row = {
    id: crypto.randomUUID(), user_id: 'user-1', content: 'remote entry',
    updated_at: '2026-03-05T00:00:00.000001Z', deleted_at: null,
  };
  const query = { lte: () => query, order: () => query, limit: async () => ({ data: [row], error: null }) };
  const gt = vi.fn(() => query);
  const from = vi.fn(() => ({ select: () => createScopedQuery({ gt }) }));
  const supabase = TestBed.inject(SupabaseClientService) as unknown as { clientAsync: ReturnType<typeof vi.fn> };
  supabase.clientAsync.mockResolvedValue({ from });
  vi.spyOn(sync, 'saveToLocal').mockResolvedValue(undefined);

  try {
    const pull = (force = false) => sync.pullChanges({ reason, force, prefetchedRemoteWatermark: row.updated_at });
    await pull(true);
    expect(await sync.hasDurableCompletedPullThrough('user-1', row.updated_at)).toBe(true);
    await pull();
    expect(gt).toHaveBeenCalledTimes(1);

    const clear = restoreDb.transaction(state.SYNC_METADATA_STORE, 'readwrite');
    await new Promise<void>((resolve, reject) => {
      clear.oncomplete = () => resolve();
      clear.onabort = () => reject(clear.error);
      const metadata = clear.objectStore(state.SYNC_METADATA_STORE);
      if (sameCursor) {
        metadata.put({ key: blackBoxCursorGenerationKey('user-1'), value: 'rollback:' + crypto.randomUUID() });
      } else {
        metadata.delete(state.getLastSyncTimeKey('user-1'));
      }
    });
    if (sameCursor) {
      expect(await sync.hasDurableCompletedPullThrough('user-1', row.updated_at)).toBe(false);
      await pull();
      expect(gt).toHaveBeenCalledTimes(2);
      return;
    }
    setBlackBoxEntries([]);
    await pull();

    expect(gt).toHaveBeenCalledTimes(2);
    expect(gt).toHaveBeenLastCalledWith('updated_at', '1970-01-01T00:00:00Z');
    expect(blackBoxEntriesMap().get(row.id)?.content).toBe(row.content);
  } finally {
    state.db = null;
    restoreDb.close();
    pullDb.close();
  }
}

async function verifyFutureCursorRecovery(
  tools: BlackBoxSyncRemoteReconcileSpecTools,
  changedInOtherTab: boolean,
  sameCursor = false,
): Promise<void> {
  const sync = tools.service();
  const state = sync as unknown as {
    db: IDBDatabase | null;
    currentSyncUserId: string;
    lastSyncCursor: BlackBoxSyncCursor | null;
    lastSyncTime: string;
    BLACKBOX_PULL_PAGE_SIZE: number;
    BLACKBOX_PULL_MAX_PAGES: number;
    SYNC_METADATA_STORE: string;
    getLastSyncTimeKey(owner: string): string;
  };
  const rows = ['1', '2', '3'].map(tail => ({
    id: `11111111-1111-4111-8111-00000000000${tail}`, user_id: 'user-1', content: tail,
    updated_at: '2026-03-05T00:00:00.000001Z', deleted_at: null,
  }));
  const upper = rows[0].updated_at;
  const future = { updatedAt: '2026-03-05T00:00:00.000002Z', id: rows[0].id };
  const replacement = { updatedAt: upper, id: rows[2].id };
  const open = new IDBFactory().open('black-box-future-cursor', 1);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    open.onupgradeneeded = () => open.result.createObjectStore(state.SYNC_METADATA_STORE, { keyPath: 'key' });
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });

  const key = state.getLastSyncTimeKey('user-1');
  const seed = db.transaction(state.SYNC_METADATA_STORE, 'readwrite');
  await new Promise<void>((resolve, reject) => {
    seed.oncomplete = () => resolve();
    seed.onabort = () => reject(seed.error);
    seed.objectStore(state.SYNC_METADATA_STORE).put({ key, value: future });
  });
  state.db = db;
  state.currentSyncUserId = 'user-1';
  state.lastSyncCursor = future;
  state.lastSyncTime = future.updatedAt;
  state.BLACKBOX_PULL_PAGE_SIZE = 2;
  state.BLACKBOX_PULL_MAX_PAGES = 1;

  let selected = rows.slice(0, 2);
  const query = { lte: () => query, order: () => query, limit: async () => ({ data: selected, error: null }) };
  const gt = vi.fn(() => {
    selected = rows.slice(0, 2);
    return query;
  });
  const or = vi.fn(() => {
    selected = rows.slice(2);
    return query;
  });
  const from = vi.fn(() => ({ select: () => createScopedQuery({ gt, or }) }));
  const rpc = vi.fn(async () => {
    if (changedInOtherTab) {
      const tx = db.transaction(state.SYNC_METADATA_STORE, 'readwrite');
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        const metadata = tx.objectStore(state.SYNC_METADATA_STORE);
        metadata.put({ key, value: sameCursor ? future : replacement });
        metadata.put({ key: blackBoxCursorGenerationKey('user-1'), value: 'rollback:' + crypto.randomUUID() });
      });
    }
    return { data: upper, error: null };
  });
  const supabase = TestBed.inject(SupabaseClientService) as unknown as { clientAsync: ReturnType<typeof vi.fn> };
  supabase.clientAsync.mockResolvedValue({ from, rpc });
  vi.spyOn(sync, 'saveToLocal').mockResolvedValue(undefined);
  const pending = createEntry({
    id: rows[0].id,
    content: 'local offline edit',
    updatedAt: '2026-03-06T00:00:00.000000Z',
    syncStatus: 'pending',
  });
  setBlackBoxEntries([pending]);

  try {
    await sync.pullChanges({ reason: 'panel-open', force: true });
    if (changedInOtherTab) {
      expect(from).not.toHaveBeenCalled();
      expect(state.lastSyncCursor).toEqual(sameCursor ? future : replacement);
    } else {
      expect(state.lastSyncCursor).toEqual({ updatedAt: upper, id: rows[1].id });
      expect(sync.hasCompletedPullThrough('user-1', upper)).toBe(false);
      await sync.pullChanges({ reason: 'panel-open', force: true });
      expect(gt).toHaveBeenCalledTimes(1);
      expect(or).toHaveBeenCalledWith(expect.stringContaining(`id.gt.${rows[1].id}`));
      expect(blackBoxEntriesMap().size).toBe(3);
    }
    const request = db.transaction(state.SYNC_METADATA_STORE).objectStore(state.SYNC_METADATA_STORE).get(key);
    const persisted = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result.value);
      request.onerror = () => reject(request.error);
    });
    expect(persisted).toEqual(sameCursor ? future : replacement);
    expect(blackBoxEntriesMap().get(pending.id)).toEqual(pending);
  } finally {
    db.close();
    state.db = null;
  }
}

async function runBlackBoxSyncRemoteReconcileSpec7(tools: BlackBoxSyncRemoteReconcileSpecTools): Promise<void> {
  const { service } = tools;

    const entryId = crypto.randomUUID();
    const remoteRow = {
      id: entryId,
      project_id: null,
      user_id: 'user-1',
      content: 'entry',
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-03-04T00:00:00.000Z',
      updated_at: '2026-03-05T00:00:30.000Z',
      is_read: false,
      is_completed: false,
      is_archived: false,
      snooze_until: null,
      snooze_count: 0,
      deleted_at: null,
    };
    const orderedResult = {
      data: [remoteRow],
      error: null,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const selectQuery = vi.fn(() => createScopedQuery({
      gt: gtQuery,
    }));
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: remoteRow.updated_at, error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    const tx = {
      objectStore: vi.fn(() => ({
        get: vi.fn(() => {
          const request = {
            result: undefined,
            onsuccess: null as ((ev: Event) => void) | null,
            onerror: null as ((ev: Event) => void) | null,
          };
          queueMicrotask(() => request.onsuccess?.(new Event('success')));
          return request;
        }),
        put: vi.fn(() => queueMicrotask(() => tx.onerror?.(new Event('error')))),
      })),
      oncomplete: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onabort: null as ((ev: Event) => void) | null,
      error: new Error('cursor write failed'),
    };

    vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    (service() as unknown as { currentSyncUserId: string | null }).currentSyncUserId = 'user-1';
    (service() as unknown as { db: unknown }).db = {
      transaction: vi.fn(() => tx),
    };
    supabase.clientAsync.mockResolvedValue({ from, rpc });

    await service().pullChanges({ reason: 'panel-open', force: true });

    expect((service() as unknown as { lastSyncCursor: unknown }).lastSyncCursor).toBeNull();
    expect((service() as unknown as { lastSyncTime: unknown }).lastSyncTime).toBeNull();
    expect(service().hasCompletedPullThrough('user-1', remoteRow.updated_at)).toBe(false);
    expect((service() as unknown as { lastPullTime: number }).lastPullTime).toBe(0);
}

async function runBlackBoxSyncRemoteReconcileSpec8(tools: BlackBoxSyncRemoteReconcileSpecTools): Promise<void> {
  const { service } = tools;

    const entryId = crypto.randomUUID();
    const pendingEntry = createEntry({
      id: entryId,
      updatedAt: '2026-03-05T00:00:00.000Z',
      isRead: true,
      syncStatus: 'pending',
    });
    const remoteRow = {
      id: entryId,
      project_id: null,
      user_id: 'user-1',
      content: 'entry',
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-03-04T00:00:00.000Z',
      updated_at: '2026-03-04T00:00:00.000Z',
      is_read: true,
      is_completed: false,
      is_archived: false,
      snooze_until: null,
      snooze_count: 0,
      deleted_at: null,
    };
    const inQuery = vi.fn().mockResolvedValue({ data: [remoteRow], error: null });
    const orderedResult = {
      data: [],
      error: null,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const selectQuery = vi.fn(() => createScopedQuery({
      gt: gtQuery,
      in: inQuery,
    }));
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: '2026-03-05T00:00:00.000Z', error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    (service() as unknown as { lastSyncTime: string | null }).lastSyncTime = '2026-03-05T00:00:00.000Z';
    supabase.clientAsync.mockResolvedValue({ from, rpc });
    setBlackBoxEntries([pendingEntry]);

    await service().pullChanges({ reason: 'panel-open', force: true });

    expect(inQuery).toHaveBeenCalledWith('id', [entryId]);
    expect(blackBoxEntriesMap().get(entryId)).toEqual(
      expect.objectContaining({
        id: entryId,
        syncStatus: 'synced',
        updatedAt: remoteRow.updated_at,
      })
    );
}

async function runBlackBoxSyncRemoteReconcileSpec9(tools: BlackBoxSyncRemoteReconcileSpecTools): Promise<void> {
  const { service } = tools;

    const entryId = crypto.randomUUID();
    const pendingEntry = createEntry({
      id: entryId,
      updatedAt: '2026-03-05T00:00:00.000Z',
      syncStatus: 'pending',
      focusMeta: {
        source: 'focus-console-inline',
        sessionId: 'session-1',
        title: 'Inline task',
        detail: 'inline detail',
        lane: 'backup',
        expectedMinutes: 20,
        waitMinutes: 10,
        cognitiveLoad: 'low',
        dockEntryId: 'dock-entry-1',
      },
    });
    const remoteRow = {
      id: entryId,
      project_id: null,
      user_id: 'user-1',
      content: 'entry',
      focus_meta: {
        dockEntryId: 'dock-entry-1',
        cognitiveLoad: 'low',
        waitMinutes: 10,
        expectedMinutes: 20,
        lane: 'backup',
        detail: 'inline detail',
        title: 'Inline task',
        sessionId: 'session-1',
        source: 'focus-console-inline',
      },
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
    const inQuery = vi.fn().mockResolvedValue({ data: [remoteRow], error: null });
    const orderedResult = {
      data: [],
      error: null,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const selectQuery = vi.fn(() => createScopedQuery({
      gt: gtQuery,
      in: inQuery,
    }));
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: '2026-03-05T00:00:00.000Z', error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    (service() as unknown as { lastSyncTime: string | null }).lastSyncTime = '2026-03-05T00:00:00.000Z';
    supabase.clientAsync.mockResolvedValue({ from, rpc });
    setBlackBoxEntries([pendingEntry]);

    await service().pullChanges({ reason: 'panel-open', force: true });

    expect(blackBoxEntriesMap().get(entryId)).toEqual(
      expect.objectContaining({
        id: entryId,
        syncStatus: 'synced',
        focusMeta: expect.objectContaining({
          sessionId: 'session-1',
          dockEntryId: 'dock-entry-1',
        }),
      })
    );
}

async function runBlackBoxSyncRemoteReconcileSpec10(tools: BlackBoxSyncRemoteReconcileSpecTools): Promise<void> {
  const { service } = tools;

    const entryId = crypto.randomUUID();
    const pendingEntry = createLegacyEntryWithUndefinedDeletedAt(
      createEntry({
        id: entryId,
        createdAt: '2026-04-23T22:46:00.000Z',
        updatedAt: '2026-04-23T22:46:30.000Z',
        isRead: true,
        syncStatus: 'pending',
      })
    );
    const remoteRow = {
      id: entryId,
      project_id: null,
      user_id: 'user-1',
      content: 'entry',
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-04-23T22:46:00+00:00',
      updated_at: '2026-04-23T22:46:30+00:00',
      is_read: true,
      is_completed: false,
      is_archived: false,
      snooze_until: null,
      snooze_count: null,
      deleted_at: null,
    };
    const inQuery = vi.fn().mockResolvedValue({ data: [remoteRow], error: null });
    const orderedResult = {
      data: [],
      error: null,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const selectQuery = vi.fn(() => createScopedQuery({
      gt: gtQuery,
      in: inQuery,
    }));
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: '2026-04-24T00:00:00.000Z', error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    (service() as unknown as { lastSyncTime: string | null }).lastSyncTime = '2026-04-24T00:00:00.000Z';
    supabase.clientAsync.mockResolvedValue({ from, rpc });
    setBlackBoxEntries([pendingEntry]);

    await service().pullChanges({ reason: 'panel-open', force: true });

    expect(inQuery).toHaveBeenCalledWith('id', [entryId]);
    expect(blackBoxEntriesMap().get(entryId)).toEqual(
      expect.objectContaining({
        id: entryId,
        syncStatus: 'synced',
        createdAt: remoteRow.created_at,
        deletedAt: null,
      })
    );
}

async function runBlackBoxSyncRemoteReconcileSpec11(tools: BlackBoxSyncRemoteReconcileSpecTools): Promise<void> {
  const { service } = tools;

    const entryId = crypto.randomUUID();
    const pendingEntry = createEntry({
      id: entryId,
      updatedAt: '2026-03-05T00:00:00.000Z',
      syncStatus: 'pending',
      deletedAt: '2026-03-05T00:00:00.000Z',
    });
    const remoteRow = {
      id: entryId,
      project_id: null,
      user_id: 'user-1',
      content: 'entry',
      focus_meta: null,
      date: '2026-03-04',
      created_at: '2026-03-04T00:00:00.000Z',
      updated_at: '2026-03-04T00:00:00.000Z',
      is_read: false,
      is_completed: false,
      is_archived: false,
      snooze_until: null,
      snooze_count: 0,
      deleted_at: '2026-03-05T00:00:00.000Z',
    };
    const inQuery = vi.fn().mockResolvedValue({ data: [remoteRow], error: null });
    const orderedResult = {
      data: [],
      error: null,
      order: vi.fn(() => orderedResult),
    };
    const gtQuery = vi.fn(() => orderedResult);
    const selectQuery = vi.fn(() => createScopedQuery({
      gt: gtQuery,
      in: inQuery,
    }));
    const from = vi.fn(() => ({ select: selectQuery }));
    const rpc = vi.fn().mockResolvedValue({ data: '2026-03-05T00:00:00.000Z', error: null });
    const supabase = TestBed.inject(SupabaseClientService) as unknown as {
      clientAsync: ReturnType<typeof vi.fn>;
    };
    vi.spyOn(service(), 'saveToLocal').mockResolvedValue(undefined);
    (service() as unknown as { lastSyncTime: string | null }).lastSyncTime = '2026-03-05T00:00:00.000Z';
    supabase.clientAsync.mockResolvedValue({ from, rpc });
    setBlackBoxEntries([pendingEntry]);

    await service().pullChanges({ reason: 'panel-open', force: true });

    expect(blackBoxEntriesMap().get(entryId)).toEqual(
      expect.objectContaining({
        id: entryId,
        syncStatus: 'synced',
        deletedAt: remoteRow.deleted_at,
      })
    );
}
