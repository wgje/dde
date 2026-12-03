import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deleteDataSafetyRestoreMarkerJournalDatabaseForTests } from './data-safety-restore-marker-journal';
import {
  createLocalBackupUiRestoreJournal,
} from './local-backup-ui-restore-journal';
import {
  LocalBackupUiRestoreWriterPausedError,
  LocalBackupUiRestoreWriterQuiescenceService,
  getLocalBackupUiRestoreQuiescenceSentinelStorageKey,
} from './local-backup-ui-restore-writer-quiescence.service';
import { beginLocalBackupUiRestoreWriter, readActiveLocalBackupUiRestoreWriters } from './local-backup-ui-restore-writer-quiescence-tracker';
import {
  LOCAL_BACKUP_UI_RESTORE_MARKER_SCHEMA_VERSION,
  type LocalBackupUiRestoreMarker,
} from './local-backup-ui-restore-types';
import { createQueueBackupPersonalRestoreIdentity } from './queue-backup-personal-restore-transition.helpers';

const OWNER_USER_ID = 'restore-owner';

describe('LocalBackupUiRestoreWriterQuiescenceService', () => {
  beforeEach(async () => {
    localStorage.clear();
    await deleteDataSafetyRestoreMarkerJournalDatabaseForTests();
  });

  afterEach(async () => {
    // 每个用例都必须交回真实时钟：该文件大量使用 fake timers，
    // 共享 worker 下残留会冻结其它文件的 setTimeout/waitFor。
    vi.clearAllTimers();
    vi.useRealTimers();
    localStorage.clear();
    await deleteDataSafetyRestoreMarkerJournalDatabaseForTests();
  });

  it('releases an exact owned writer after a transient heartbeat failure without retaining a phantom in-memory writer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const writer = beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'action-queue', { leaseMs: 3000 });
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('synthetic transient quota failure', 'QuotaExceededError');
    });
    vi.advanceTimersByTime(1001);
    setItem.mockRestore();
    expect(() => writer.release()).toThrow('writer ownership lost');
    vi.advanceTimersByTime(4000);
    expect(readActiveLocalBackupUiRestoreWriters(OWNER_USER_ID)).toEqual([]);
  });

  it('reclaims only expired owner writer metadata before one quota retry, retaining business data', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const previous = beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'action-queue', { heartbeat: false, leaseMs: 3000 });
    const lease = previous.identity();
    const key = `nanoflow.local-backup-ui-writer-active.${encodeURIComponent(OWNER_USER_ID)}.${lease.runId}`;
    previous.release();
    localStorage.setItem(key, JSON.stringify(lease));
    localStorage.setItem('nanoflow.synthetic-business-evidence', 'retain-original');
    vi.advanceTimersByTime(4000);
    const originalSet = localStorage.setItem.bind(localStorage);
    const write = vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
      if (localStorage.getItem(key) !== null) throw new DOMException('synthetic quota full', 'QuotaExceededError');
      originalSet(name, value);
    });
    let current: ReturnType<typeof beginLocalBackupUiRestoreWriter> | undefined;
    try {
      expect(() => { current = beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'action-queue', { heartbeat: false }); }).not.toThrow();
      expect(localStorage.getItem(key)).toBeNull();
      expect(localStorage.getItem('nanoflow.synthetic-business-evidence')).toBe('retain-original');
    } finally {
      write.mockRestore();
      current?.release();
    }
  });

  describe('quota recovery boundaries', () => {
    const targetKey = (owner: string, runId: string): string =>
      `nanoflow.local-backup-ui-writer-active.${encodeURIComponent(owner)}.${runId}`;

    function seedExpiredWriterRecord(options: {
      owner?: string;
      runId?: string;
      leaseExpiresAt?: string;
    } = {}): { key: string; raw: string } {
      const owner = options.owner ?? OWNER_USER_ID;
      const runId = options.runId ?? 'stale-run';
      const key = targetKey(owner, runId);
      const raw = JSON.stringify({
        schemaVersion: 1,
        ownerUserId: owner,
        runId,
        source: 'action-queue',
        startedAt: '2026-12-02T23:00:00.000Z',
        leaseExpiresAt: options.leaseExpiresAt ?? '2026-12-02T23:00:15.000Z',
      });
      localStorage.setItem(key, raw);
      return { key, raw };
    }

    function failClaimWhileKeyPresent(key: string): void {
      const originalSet = localStorage.setItem.bind(localStorage);
      vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
        if (localStorage.getItem(key) !== null) {
          throw new DOMException('synthetic quota full', 'QuotaExceededError');
        }
        originalSet(name, value);
      });
    }

    const sentinelKey = getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID);
    const sentinelRaw = JSON.stringify({
      schemaVersion: 1,
      ownerUserId: OWNER_USER_ID,
      runId: 'live-restore-run',
      state: 'quiesced',
      storage: 'indexeddb-journal',
      leaseExpiresAt: '2026-12-03T00:00:10.000Z',
    });

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-03T00:00:00.000Z'));
      localStorage.setItem(sentinelKey, sentinelRaw);
    });

    it.each([
      ['an unexpired same-owner lease', () => seedExpiredWriterRecord({ leaseExpiresAt: '2026-12-03T00:05:00.000Z' })],
      ['a malformed record under the owner prefix', () => {
        const key = targetKey(OWNER_USER_ID, 'malformed-run');
        const raw = '{"schemaVersion":1,';
        localStorage.setItem(key, raw);
        return { key, raw };
      }],
      ['a schema-drifted record with an extra key', () => {
        const key = targetKey(OWNER_USER_ID, 'drifted-run');
        const raw = JSON.stringify({
          schemaVersion: 1, ownerUserId: OWNER_USER_ID, runId: 'drifted-run', source: 'action-queue',
          startedAt: '2026-12-02T23:00:00.000Z', leaseExpiresAt: '2026-12-02T23:00:15.000Z', extra: true,
        });
        localStorage.setItem(key, raw);
        return { key, raw };
      }],
      ['a record whose key runId disagrees with its payload', () => {
        const key = targetKey(OWNER_USER_ID, 'key-run');
        const raw = JSON.stringify({
          schemaVersion: 1, ownerUserId: OWNER_USER_ID, runId: 'payload-run', source: 'action-queue',
          startedAt: '2026-12-02T23:00:00.000Z', leaseExpiresAt: '2026-12-02T23:00:15.000Z',
        });
        localStorage.setItem(key, raw);
        return { key, raw };
      }],
      ['another owner expired lease', () => seedExpiredWriterRecord({ owner: 'other-owner' })],
    ])('retains %s and still fails the quota claim', (_label, seed) => {
      const { key, raw } = seed();
      failClaimWhileKeyPresent(key);

      expect(() => beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'action-queue', { heartbeat: false }))
        .toThrow(/quota/i);
      expect(localStorage.getItem(key)).toBe(raw);
      expect(localStorage.getItem(sentinelKey)).toBe(sentinelRaw);
    });

    it('fails closed on a pending restore sentinel and never reclaims or deletes it', () => {
      const { key, raw } = seedExpiredWriterRecord();

      expect(() => beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'action-queue', { heartbeat: false }))
        .toThrow(LocalBackupUiRestoreWriterPausedError);
      // The expired lease is untouched because the writer never reached its quota retry.
      expect(localStorage.getItem(key)).toBe(raw);
      expect(localStorage.getItem(sentinelKey)).toBe(sentinelRaw);
    });

    it('treats a legacy WebKit quota code 22 error as quota and reclaims once', () => {
      localStorage.removeItem(sentinelKey);
      const { key } = seedExpiredWriterRecord();
      localStorage.setItem('nanoflow.synthetic-business-evidence', 'retain-original');
      const originalSet = localStorage.setItem.bind(localStorage);
      let attempts = 0;
      vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
        if (localStorage.getItem(key) !== null) {
          attempts += 1;
          throw { name: 'QUOTA_EXCEEDED_ERR', code: 22 };
        }
        originalSet(name, value);
      });

      const writer = beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'action-queue', { heartbeat: false });
      try {
        expect(localStorage.getItem(key)).toBeNull();
        expect(attempts).toBe(1);
        expect(localStorage.getItem('nanoflow.synthetic-business-evidence')).toBe('retain-original');
      } finally {
        writer.release();
      }
    });

    it('retries the claim exactly once', () => {
      localStorage.removeItem(sentinelKey);
      const { key } = seedExpiredWriterRecord();
      const originalSet = localStorage.setItem.bind(localStorage);
      const setCalls: string[] = [];
      vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
        setCalls.push(name);
        if (localStorage.getItem(key) !== null) {
          throw new DOMException('synthetic quota full', 'QuotaExceededError');
        }
        originalSet(name, value);
      });

      const writer = beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'action-queue', { heartbeat: false });
      try {
        expect(setCalls.filter(name => name.startsWith('nanoflow.local-backup-ui-writer-active.')))
          .toHaveLength(2);
        expect(setCalls.filter(name => name.startsWith('nanoflow.local-backup-ui-restore-quiescence.')))
          .toHaveLength(0);
        expect(writer.identity().ownerUserId).toBe(OWNER_USER_ID);
      } finally {
        writer.release();
      }
    });

    it('does not delete a writer lease that another tab renewed between read and delete', () => {
      const { key } = seedExpiredWriterRecord();
      const renewedRaw = JSON.stringify({
        schemaVersion: 1, ownerUserId: OWNER_USER_ID, runId: 'stale-run', source: 'action-queue',
        startedAt: '2026-12-02T23:00:00.000Z', leaseExpiresAt: '2026-12-03T00:10:00.000Z',
      });
      const originalGet = localStorage.getItem.bind(localStorage);
      let reads = 0;
      vi.spyOn(localStorage, 'getItem').mockImplementation((name) => {
        if (name === key) {
          reads += 1;
          if (reads >= 2) return renewedRaw;
        }
        return originalGet(name);
      });
      failClaimWhileKeyPresent(key);

      expect(() => beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'action-queue', { heartbeat: false }))
        .toThrow(/quota/i);
      expect(localStorage.getItem(key)).toBe(renewedRaw);
      expect(localStorage.getItem(sentinelKey)).toBe(sentinelRaw);
    });

    it('keeps heartbeat failures fail-closed: no reclaim and no lease resurrection', () => {
      localStorage.removeItem(sentinelKey);
      const { key, raw } = seedExpiredWriterRecord();
      const writer = beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'retry-queue', { leaseMs: 3000 });
      const originalSet = localStorage.setItem.bind(localStorage);
      vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
        if (name.startsWith('nanoflow.local-backup-ui-writer-active.')) {
          throw new DOMException('synthetic heartbeat quota failure', 'QuotaExceededError');
        }
        originalSet(name, value);
      });
      vi.advanceTimersByTime(1001);
      expect(() => writer.renew()).toThrow(/ownership lost/i);
      expect(localStorage.getItem(key)).toBe(raw);
      expect(() => writer.release()).toThrow(/ownership lost/i);
      vi.advanceTimersByTime(60_000);
      expect(localStorage.getItem(key)).toBe(raw);
    });
  });

  it('registers before recheck and waits for an in-flight writer before becoming quiesced', async () => {
    const writerTab = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const restoreTab = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    let releaseWriter!: () => void;
    const writer = writerTab.runAsync(OWNER_USER_ID, 'action-queue', async () => {
      await new Promise<void>(resolve => {
        releaseWriter = resolve;
      });
      return 'written';
    });
    await vi.waitFor(() => expect(releaseWriter).toBeTypeOf('function'));

    let prepared = false;
    const preparing = restoreTab.prepare(OWNER_USER_ID).then(handle => {
      prepared = true;
      return handle;
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(prepared).toBe(false);

    releaseWriter();
    await expect(writer).resolves.toBe('written');
    const handle = await preparing;
    expect(handle.marker().state).toBe('quiesced');
    await expect(handle.verifyOwnership()).resolves.toBe(true);
    await handle.abortBeforeMutation();
  });

  it('allows an active ordinary writer continuation when no restore sentinel exists', async () => {
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const result = await service.runAsync(OWNER_USER_ID, 'project-state', async continuation => (
      service.runContinuationSync(OWNER_USER_ID, 'project-state', continuation, () => 'written')
    ));
    expect(result).toBe('written');
  });
  it('blocks new sync and async writers without running their callbacks', async () => {
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const handle = await service.prepare(OWNER_USER_ID);
    const syncWrite = vi.fn(() => 'written');
    const asyncWrite = vi.fn(async () => 'written');

    expect(() => service.runSync(OWNER_USER_ID, 'retry-queue', syncWrite))
      .toThrow(LocalBackupUiRestoreWriterPausedError);
    await expect(service.runAsync(OWNER_USER_ID, 'external-source', asyncWrite))
      .rejects.toBeInstanceOf(LocalBackupUiRestoreWriterPausedError);
    expect(syncWrite).not.toHaveBeenCalled();
    expect(asyncWrite).not.toHaveBeenCalled();
    await handle.abortBeforeMutation();
  });

  it('allows only the owned prepared handle to run and drain a stage writer', async () => {
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const handle = await service.prepare(OWNER_USER_ID);
    const write = vi.fn(async () => 'restored');

    await expect(handle.runMutation('retry-queue', write)).resolves.toBe('restored');
    await expect(handle.drainWriters()).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledOnce();
    await expect(service.runAsync(OWNER_USER_ID, 'retry-queue', async () => 'foreign'))
      .rejects.toBeInstanceOf(LocalBackupUiRestoreWriterPausedError);
    await handle.abortBeforeMutation();
  });

  it('keeps writers frozen until finalization evidence and journal cleanup are complete', async () => {
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const handle = await service.prepare(OWNER_USER_ID);

    await handle.prepareFinalization('completed');

    expect(handle.marker().state).toBe('finalizing-completed');
    expect(() => service.runSync(OWNER_USER_ID, 'action-queue', () => undefined))
      .toThrow(LocalBackupUiRestoreWriterPausedError);
    await handle.releaseFinalized();
    expect(() => service.runSync(OWNER_USER_ID, 'action-queue', () => undefined)).not.toThrow();
  });

  it.each(['abortBeforeMutation', 'releaseFinalized'] as const)(
    'fails closed when %s loses the exact sentinel after durable marker deletion',
    async method => {
      const service = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
      const handle = await service.prepare(OWNER_USER_ID);
      if (method === 'releaseFinalized') await handle.prepareFinalization('completed');
      const sentinelKey = getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID);
      const replacement = JSON.stringify({
        ...JSON.parse(localStorage.getItem(sentinelKey)!),
        createdAt: '2025-12-31T23:59:59.000Z',
      });
      const originalDelete = IDBObjectStore.prototype.delete;
      const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
        this: IDBObjectStore, key: IDBValidKey | IDBKeyRange,
      ) {
        if (key === `local-backup-ui-restore-quiescence:${OWNER_USER_ID}`) {
          localStorage.setItem(sentinelKey, replacement);
        }
        return originalDelete.call(this, key);
      });

      await expect(handle[method]()).rejects.toThrow(/clear failed/);
      expect(localStorage.getItem(sentinelKey)).toBe(replacement);
      expect(() => service.runSync(OWNER_USER_ID, 'action-queue', () => undefined))
        .toThrow(LocalBackupUiRestoreWriterPausedError);
      deleteSpy.mockRestore();
    },
  );

  it('waits for a detached durable writer and rejects new detached writers after freeze', async () => {
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const writer = beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'retry-queue', { leaseMs: 100 });
    let prepared = false;
    const preparing = service.prepare(OWNER_USER_ID).then(handle => {
      prepared = true;
      return handle;
    });

    await new Promise(resolve => setTimeout(resolve, 5));
    expect(prepared).toBe(false);
    writer.release();

    const handle = await preparing;
    expect(() => beginLocalBackupUiRestoreWriter(OWNER_USER_ID, 'action-queue'))
      .toThrow(LocalBackupUiRestoreWriterPausedError);
    await handle.abortBeforeMutation();
  });

  it.each([
    'dock-snapshot',
    'launch-snapshot',
    'parked-task-cache',
    'black-box',
  ])('waits for a detached %s writer and rejects new writes for that source after freeze', async (
    source,
  ) => {
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const writer = beginLocalBackupUiRestoreWriter(
      OWNER_USER_ID,
      source as Parameters<typeof beginLocalBackupUiRestoreWriter>[1],
      { leaseMs: 100 },
    );
    let prepared = false;
    const preparing = service.prepare(OWNER_USER_ID).then(handle => {
      prepared = true;
      return handle;
    });

    await new Promise(resolve => setTimeout(resolve, 5));
    expect(prepared).toBe(false);
    writer.release();

    const handle = await preparing;
    expect(() => beginLocalBackupUiRestoreWriter(
      OWNER_USER_ID,
      source as Parameters<typeof beginLocalBackupUiRestoreWriter>[1],
    )).toThrow(LocalBackupUiRestoreWriterPausedError);
    await handle.abortBeforeMutation();
  });

  it('writes only owner/run/lease metadata to the localStorage sentinel', async () => {
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const handle = await service.prepare(OWNER_USER_ID);
    const raw = localStorage.getItem(
      getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID),
    );
    const sentinel = JSON.parse(raw ?? 'null') as Record<string, unknown>;

    expect(Object.keys(sentinel).sort()).toEqual([
      'createdAt',
      'leaseExpiresAt',
      'markerKind',
      'ownerUserId',
      'runId',
      'schemaVersion',
      'state',
      'storage',
    ]);
    expect(JSON.stringify(sentinel)).not.toContain('preImage');
    expect(JSON.stringify(sentinel)).not.toContain('project');
    await handle.abortBeforeMutation();
  });

  it('fails closed on malformed pause state and clears only the owned identity', async () => {
    localStorage.setItem(
      getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID),
      '{malformed',
    );
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ pollIntervalMs: 1 });
    const write = vi.fn();

    expect(() => service.runSync(OWNER_USER_ID, 'action-queue', write))
      .toThrow(LocalBackupUiRestoreWriterPausedError);
    expect(write).not.toHaveBeenCalled();
    await expect(service.prepare(OWNER_USER_ID)).rejects.toThrow(/sentinel/i);
  });

  it('clears matching expired quiesced evidence during pre-marker startup recovery', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const service = new LocalBackupUiRestoreWriterQuiescenceService({
        leaseMs: 1_000,
        pollIntervalMs: 1,
      });
      const handle = await service.prepare(OWNER_USER_ID);
      const marker = handle.marker();
      vi.clearAllTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:02.000Z'));

      await expect(service.readStartupRecoveryEvidence(OWNER_USER_ID)).resolves.toEqual(marker);
      await expect(service.recoverExpiredPreMarkerQuiescence(OWNER_USER_ID)).resolves.toEqual({ status: 'recovered' });

      expect(localStorage.getItem(
        getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID),
      )).toBeNull();
      expect(() => service.runSync(OWNER_USER_ID, 'action-queue', () => undefined)).not.toThrow();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('retains expired quiescence while an exact owner writer is active', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ leaseMs: 1_000 });
    const prepared = await service.prepare(OWNER_USER_ID);
    const marker = prepared.marker();
    const sentinelKey = getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID);
    const sentinel = localStorage.getItem(sentinelKey);
    localStorage.removeItem(sentinelKey);
    const writer = beginLocalBackupUiRestoreWriter(
      OWNER_USER_ID, 'retry-queue', { leaseMs: 10_000, heartbeat: false },
    );
    localStorage.setItem(sentinelKey, sentinel!);
    vi.clearAllTimers();
    vi.setSystemTime(new Date(Date.parse(marker.leaseExpiresAt) + 1));

    await expect(service.recoverExpiredPreMarkerQuiescence(OWNER_USER_ID)).resolves.toEqual({ status: 'blocked', reason: 'active-or-mutated' });
    await expect(service.readStartupRecoveryEvidence(OWNER_USER_ID)).resolves.toEqual(marker);
    expect(localStorage.getItem(sentinelKey)).toBe(sentinel);
    writer.release();
  });

  it('retains a same-run sentinel replacement instead of clearing by run identity', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ leaseMs: 1_000 });
    const prepared = await service.prepare(OWNER_USER_ID);
    const marker = prepared.marker();
    const sentinelKey = getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID);
    const replacement = JSON.stringify({
      ...JSON.parse(localStorage.getItem(sentinelKey)!),
      createdAt: '2025-12-31T23:59:59.000Z',
    });
    localStorage.setItem(sentinelKey, replacement);
    vi.clearAllTimers();
    vi.setSystemTime(new Date(Date.parse(marker.leaseExpiresAt) + 1));

    await expect(service.recoverExpiredPreMarkerQuiescence(OWNER_USER_ID)).resolves.toEqual({ status: 'blocked', reason: 'invalid-evidence' });
    expect(localStorage.getItem(sentinelKey)).toBe(replacement);
  });

  it('retains quiescence when a main marker appears at the transactional recheck', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ leaseMs: 1_000 });
    const prepared = await service.prepare(OWNER_USER_ID);
    const marker = prepared.marker();
    const sentinelKey = getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID);
    const sentinel = localStorage.getItem(sentinelKey);
    vi.clearAllTimers();
    vi.setSystemTime(new Date(Date.parse(marker.leaseExpiresAt) + 1));
    const originalGet = IDBObjectStore.prototype.get;
    let mainReads = 0;
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete');
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, key: IDBValidKey | IDBKeyRange,
    ) {
      if (key === `local-backup-ui-restore:${OWNER_USER_ID}` && ++mainReads === 2) {
        this.put({ key, markerKind: 'local-backup-ui-restore', ownerUserId: OWNER_USER_ID });
      }
      return originalGet.call(this, key);
    });

    await expect(service.recoverExpiredPreMarkerQuiescence(OWNER_USER_ID)).resolves.toEqual({ status: 'blocked', reason: 'active-or-mutated' });
    expect(deleteSpy).not.toHaveBeenCalled();
    deleteSpy.mockRestore();
    spy.mockRestore();
    await expect(service.readStartupRecoveryEvidence(OWNER_USER_ID)).resolves.toEqual(marker);
    expect(localStorage.getItem(sentinelKey)).toBe(sentinel);
  });

  it.each([
    { ownerUserId: 'foreign-owner' },
    { markerKind: 'foreign-kind' },
  ])('retains a replaced full IDB envelope: $ownerUserId$markerKind', async patch => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const service = new LocalBackupUiRestoreWriterQuiescenceService({ leaseMs: 1_000 });
    const prepared = await service.prepare(OWNER_USER_ID);
    const marker = prepared.marker();
    const sentinelKey = getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID);
    const sentinel = localStorage.getItem(sentinelKey);
    vi.clearAllTimers();
    vi.setSystemTime(new Date(Date.parse(marker.leaseExpiresAt) + 1));
    const originalGet = IDBObjectStore.prototype.get;
    const quiescenceKey = `local-backup-ui-restore-quiescence:${OWNER_USER_ID}`;
    let quiescenceReads = 0;
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete');
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore, key: IDBValidKey | IDBKeyRange,
    ) {
      if (key === quiescenceKey && ++quiescenceReads === 2) this.put({
        key, markerKind: 'local-backup-ui-restore-quiescence', ownerUserId: OWNER_USER_ID,
        marker, ...patch,
      });
      return originalGet.call(this, key);
    });

    await expect(service.recoverExpiredPreMarkerQuiescence(OWNER_USER_ID)).resolves.toEqual({ status: 'blocked', reason: 'active-or-mutated' });
    expect(deleteSpy).not.toHaveBeenCalled();
    deleteSpy.mockRestore();
    spy.mockRestore();
    await expect(service.readStartupRecoveryEvidence(OWNER_USER_ID)).rejects.toThrow();
    expect(localStorage.getItem(sentinelKey)).toBe(sentinel);
  });

  it('adopts expired quiesced evidence to the claimed restore identity for startup takeover', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const service = new LocalBackupUiRestoreWriterQuiescenceService({
        leaseMs: 1_000,
        pollIntervalMs: 1,
      });
      const prepared = await service.prepare(OWNER_USER_ID);
      const original = prepared.marker();
      vi.clearAllTimers();
      const journal = createLocalBackupUiRestoreJournal(OWNER_USER_ID);
      const sourceDigest = `sha256:${'a'.repeat(64)}`;
      const restoreRunId = `${original.runId}:restore`;
      const marker: LocalBackupUiRestoreMarker = {
        schemaVersion: LOCAL_BACKUP_UI_RESTORE_MARKER_SCHEMA_VERSION,
        ownerUserId: OWNER_USER_ID,
        runId: original.runId,
        restoreRunId,
        actionQueueRestoreIdentity: await createQueueBackupPersonalRestoreIdentity({
          ownerUserId: OWNER_USER_ID,
          restoreRunId,
          participant: 'action-queue',
          sourceDigest,
          token: `${original.runId}:action-queue`,
        }),
        createdAt: original.createdAt,
        leaseExpiresAt: original.leaseExpiresAt,
        state: 'restoring',
        phase: 'projects',
        completedStages: [],
        rollbackCompletedStages: [],
        source: { kind: 'local-file', reference: 'backup.json', checksum: sourceDigest },
        touchedProjectIds: ['project-1'],
        preImage: {
          projectState: [],
          blackBox: [],
          attachmentOutbox: [],
          actionQueue: [],
          retryQueue: [],
          deadLetters: [],
          conflicts: [],
          metadata: null,
        },
        rollbackErrors: [],
      };
      await journal.create(marker);
      vi.setSystemTime(new Date('2026-01-01T00:00:02.000Z'));
      const claimed = await journal.claimExpired(marker);

      const adopted = await service.takeoverExpired(original, claimed!);

      expect(adopted.marker()).toEqual(expect.objectContaining({
        ownerUserId: OWNER_USER_ID,
        runId: claimed?.runId,
        createdAt: claimed?.createdAt,
        leaseExpiresAt: claimed?.leaseExpiresAt,
        state: 'quiesced',
      }));
      await expect(adopted.verifyOwnership()).resolves.toBe(true);
      await adopted.abortBeforeMutation();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('reclaims expired finalizing evidence so startup cleanup can release it', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const service = new LocalBackupUiRestoreWriterQuiescenceService({
        leaseMs: 1_000,
        pollIntervalMs: 1,
      });
      const prepared = await service.prepare(OWNER_USER_ID);
      await prepared.prepareFinalization('completed');
      const original = prepared.marker();
      vi.clearAllTimers();
      vi.setSystemTime(new Date(Date.parse(original.leaseExpiresAt) + 1));

      const reclaimed = await service.takeoverExpiredFinalization(original);

      expect(reclaimed.marker()).toEqual(expect.objectContaining({
        ownerUserId: OWNER_USER_ID,
        runId: original.runId,
        createdAt: original.createdAt,
        state: 'finalizing-completed',
      }));
      expect(Date.parse(reclaimed.marker().leaseExpiresAt))
        .toBeGreaterThan(Date.parse(original.leaseExpiresAt));
      await expect(reclaimed.verifyOwnership()).resolves.toBe(true);
      await reclaimed.releaseFinalized();
      expect(localStorage.getItem(
        getLocalBackupUiRestoreQuiescenceSentinelStorageKey(OWNER_USER_ID),
      )).toBeNull();
      expect(() => service.runSync(OWNER_USER_ID, 'action-queue', () => undefined)).not.toThrow();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
