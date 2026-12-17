import { registerFocusArchiveRestoreBoundarySpecs } from './focus-archive-restore-boundary.spec-helpers';
import { interleaveArchiveCommitDuringCapture } from './focus-archive-snapshot-interleaving.spec-helpers';
import { restoreLocalStateSnapshot } from './data-safety-indexeddb-local-state';
import { openDatabase } from './data-safety-indexeddb-adapter.spec-helpers';
import { exportDataSafetyPackageFromIndexedDb, restoreDataSafetyPackageToIndexedDb } from './data-safety-indexeddb-adapter';
import { validateDataSafetyExportPackage, type DataSafetyExportPackage } from './data-safety-package';
import { decodeFocusConflictArchiveRecord, type FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import type { FocusSessionPayload } from './action-queue.types';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';
import { archiveStageContext, archiveStageOperations, captureArchiveStageMarker, createArchiveRoundtripHarness, exportArchiveDisasterJson } from './focus-archive-backup-roundtrip.spec-helpers';
import { Injector } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { QueueBackupService, QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_STORE_NAME } from './queue-backup.service';
import { LoggerService } from './logger.service';
import { DisasterBackupLocalStateReader } from './disaster-backup-local-state.reader';
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';
import { readLocalStateRestoreSnapshot } from './data-safety-indexeddb-local-state';
import { focusConflictItem, focusRemoteEvidence } from './queue-backup-focus-conflict-archive.spec-helpers';
import { applyFocusConflictArchiveBackup } from './focus-conflict-archive-backup.helpers';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';

const owner = 'user-1';
async function rawPut(value: Record<string, unknown> & { id: string }): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(QUEUE_BACKUP_STORE_NAME)) {
        request.result.createObjectStore(QUEUE_BACKUP_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
      tx.objectStore(QUEUE_BACKUP_STORE_NAME).put(value);
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
async function rawRecord(id: string): Promise<unknown> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, 1);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const request = tx.objectStore(QUEUE_BACKUP_STORE_NAME).get(id);
      tx.oncomplete = () => resolve(request.result ?? null);
      tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
function reader() {
  return new DisasterBackupLocalStateReader({
    conflictStorage: { readAllConflictEvidenceForExport: vi.fn().mockResolvedValue({ status: 'captured', entries: [] }) },
    captureAuthIdentityFence: vi.fn(() => 'test-auth-fence'),
    externalSourceCache: { loadPendingLinks: vi.fn().mockResolvedValue([]) },
    attachmentUploadOutbox: {
      snapshotPendingUploadsForExport: async () => ({
        records: [],
        legacyEvidence: [],
        readWindow: {
          startedAt: '1970-01-01T00:00:00.000Z',
          finishedAt: '1970-01-01T00:00:00.000Z',
        },
      }),
    },
    dataSafetyAuditPersistence: new DataSafetyAuditPersistence(),
  });
}

describe('Focus archive disaster backup roundtrip', () => {
  let service: QueueBackupService;
  const harnesses: ReturnType<typeof createArchiveRoundtripHarness>[] = [];
  const usedConnections = new Set<IDBDatabase>();
  const pendingBackups = new Set<Promise<boolean>>();
  async function drainNormalSaves() {
    while (pendingBackups.size > 0) await Promise.allSettled([...pendingBackups]);
  }
  function harness() { const result = createArchiveRoundtripHarness(); harnesses.push(result); return result; }
  beforeEach(() => {
    const backupDeadLetters = QueueBackupService.prototype.backupDeadLetters;
    vi.spyOn(QueueBackupService.prototype, 'backupDeadLetters').mockImplementation(function(this: QueueBackupService, ...args: Parameters<QueueBackupService['backupDeadLetters']>) {
      const write = backupDeadLetters.apply(this, args); pendingBackups.add(write);
      void write.then(() => pendingBackups.delete(write), () => pendingBackups.delete(write));
      return write;
    });
    const transaction = IDBDatabase.prototype.transaction;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      usedConnections.add(this);
      return transaction.apply(this, args);
    });
    vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
    const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    service = Injector.create({ providers: [QueueBackupService,
      { provide: LoggerService, useValue: { category: () => logger } },
    ] }).get(QueueBackupService);
  });
  afterEach(async () => {
    await drainNormalSaves();
    harnesses.splice(0).forEach(item => item.storage.reset());
    // idb-keyval caches an open connection across files when Vitest isolate=false.
    // Release those test-only cached handles after all tracked writes settle.
    usedConnections.forEach(db => { db.close(); db.onclose?.call(db, new Event('close')); });
    usedConnections.clear();
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  });

  async function seed() {
    const item = focusConflictItem(owner);
    await service.backupDeadLetters([item], owner);
    const result = await service.archiveFocusConflict(owner, item, focusRemoteEvidence(item));
    expect(result.status).toBe('archived');
    return { item, archive: await rawRecord(service.getFocusConflictArchiveRecordId(owner)) };
  }

  it('exports the complete archive envelope independently of replayable dead letters', async () => {
    const { archive } = await seed();
    const localState = await reader().readLocalState(owner, new Set());
    expect((localState as { focusConflictArchives?: unknown }).focusConflictArchives).toEqual(archive);
    expect(localState.deadLetters).toEqual([]);
    expect(localState.dataSafety?.replayPlan.steps).toEqual([]);
    const foreignState = await reader().readLocalState('user-2', new Set());
    expect((foreignState as { focusConflictArchives?: unknown }).focusConflictArchives).toBeNull();
  });

  it.each(['incoming', 'localStorage', 'indexedDb'] as const)(
    'rejects another owner payload in %s without adopting or rewriting it into the current owner',
    async source => {
      const { archive } = await seed();
      const foreign = focusConflictItem('user-2', source);
      const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`;
      if (source === 'localStorage') localStorage.setItem(mirrorKey, JSON.stringify([foreign]));
      if (source === 'indexedDb') await rawPut({ id: service.getDeadLetterBackupRecordId(owner),
        ownerUserId: owner, deadLetters: [foreign], savedAt: '2026-01-01T00:00:00.000Z' });
      const beforeRecord = await rawRecord(service.getDeadLetterBackupRecordId(owner));
      const beforeMirror = localStorage.getItem(mirrorKey);

      await expect(applyFocusConflictArchiveBackup(
        owner, archive, source === 'incoming' ? [foreign] : [], async () => undefined,
      )).rejects.toThrow(/owner/i);

      expect(await rawRecord(service.getDeadLetterBackupRecordId(owner))).toEqual(beforeRecord);
      expect(localStorage.getItem(mirrorKey)).toBe(beforeMirror);
      expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
      expect(await rawRecord(service.getDeadLetterBackupRecordId('user-2'))).toBeNull();
    },
  );

  it('keeps exact archived owner material inspect-only when the package also contains its old dead letter', async () => {
    const { item, archive } = await seed();
    const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`;
    localStorage.setItem(mirrorKey, JSON.stringify([item]));

    await applyFocusConflictArchiveBackup(owner, archive, [item], async () => undefined);

    const restored = await rawRecord(service.getDeadLetterBackupRecordId(owner));
    expect(restored).toMatchObject({ ownerUserId: owner, deadLetters: [] });
    expect(JSON.parse(localStorage.getItem(mirrorKey) ?? 'null')).toEqual([]);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
  });


  it('roundtrips the complete disaster JSON through fresh IndexedDB and the real restore stage without stale runtime rewrites', async () => {
    const { item, archive } = await seed();
    const pending = focusConflictItem(owner, 'still-pending');
    pending.action.id = crypto.randomUUID(); pending.action.operationId = crypto.randomUUID();
    await service.backupDeadLetters([pending], owner);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`, JSON.stringify([pending]));
    const json = await exportArchiveDisasterJson(owner);
    const exported = JSON.parse(json) as BackupData;
    expect(exported.localState?.focusConflictArchives).toEqual(archive);
    expect(exported.checksum).toMatch(/^sha256:[a-f0-9]{64}$/);
    vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
    const runtime = harness();
    const marker = await captureArchiveStageMarker();
    // Simulate an old in-memory copy that must never overwrite restored durable state.
    runtime.storage.deadLetterQueue.set([item]); runtime.storage.deadLetterSize.set(1);
    const operations = archiveStageOperations(runtime, exported, marker);
    const context = archiveStageContext(marker);
    await operations.apply('dead-letters', context);
    await operations.verifyApplied('dead-letters', context);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
    const durable = await rawRecord(service.getDeadLetterBackupRecordId(owner)) as { deadLetters: unknown[] };
    expect(durable.deadLetters).toHaveLength(1);
    expect(durable.deadLetters[0]).toMatchObject({ action: { id: pending.action.id,
      operationId: pending.action.operationId, payload: pending.action.payload } });
    expect(runtime.storage.deadLetterQueue()).toEqual(durable.deadLetters);
    expect(runtime.storage.deadLetterSize()).toBe(1);
    expect(runtime.context.pendingActions()).toEqual([]);
    expect(runtime.context.processQueue).not.toHaveBeenCalled();
    expect(runtime.storage.saveDeadLetterToStorage()).toBe(true);
    await drainNormalSaves();
    expect(JSON.parse(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`) ?? 'null')).toEqual(durable.deadLetters);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
  });

  it('rolls a captured-null archive back to absence and restores runtime before another normal save', async () => {
    const { archive } = await seed();
    const exported = JSON.parse(await exportArchiveDisasterJson(owner)) as BackupData;
    vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
    const runtime = harness();
    const marker = await captureArchiveStageMarker();
    expect(marker.preImage.deadLetters).toMatchObject({ focusConflictArchives: null });
    const context = archiveStageContext(marker);
    const operations = archiveStageOperations(runtime, exported, marker);
    await operations.apply('dead-letters', context);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
    await operations.rollback('dead-letters', context);
    await operations.verifyRolledBack('dead-letters', context);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toBeNull();
    expect(await rawRecord(service.getDeadLetterBackupRecordId(owner))).toBeNull();
    expect(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`)).toBeNull();
    expect(runtime.storage.deadLetterQueue()).toEqual([]);
    expect(runtime.storage.deadLetterSize()).toBe(0);
    expect(runtime.storage.saveDeadLetterToStorage()).toBe(true);
    await drainNormalSaves();
    expect(JSON.parse(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`) ?? 'null')).toEqual([]);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toBeNull();
  });

  it('preserves archives outside a legacy marker rollback footprint', async () => {
    const { archive } = await seed();
    const runtime = harness(); const marker = await captureArchiveStageMarker();
    const deadLetters = marker.preImage.deadLetters as Record<string, unknown>;
    delete deadLetters['focusConflictArchives'];
    const context = archiveStageContext(marker);
    const operations = archiveStageOperations(runtime, {} as BackupData, marker);
    await operations.rollback('dead-letters', context);
    await operations.verifyRolledBack('dead-letters', context);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
  });

  it.each(['record-id', 'owner', 'entry-owner', 'archive-id', 'identity', 'digest', 'payload', 'remote-owner'] as const)(
    'rejects %s tampering before durable writes, retaining original archive and mirror', async change => {
      const { archive } = await seed();
      const incoming = structuredClone(archive) as FocusConflictArchiveRecord;
      const entry = incoming.archives[0];
      switch (change) {
        case 'record-id': incoming.id = 'focus-conflict-archive:foreign'; break;
        case 'owner': incoming.ownerUserId = 'user-2'; break;
        case 'entry-owner': entry.ownerUserId = 'user-2'; break;
        case 'archive-id': entry.archiveId = 'invalid'; break;
        case 'identity': entry.identityKey = 'forged-identity'; break;
        case 'digest': entry.itemDigest = `sha256:${'0'.repeat(64)}`; break;
        case 'payload': (entry.item.action.payload as FocusSessionPayload).record.snapshot.focusMode = false; break;
        case 'remote-owner': entry.remoteEvidence.record.userId = 'user-2'; break;
      }
      const mirror = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
      const beforeDeadLetters = await rawRecord(service.getDeadLetterBackupRecordId(owner));
      const runtime = harness(); const marker = await captureArchiveStageMarker();
      const operations = archiveStageOperations(runtime, { localState: { focusConflictArchives: incoming } } as BackupData, marker);
      const context = archiveStageContext(marker);
      await expect(operations.apply('dead-letters', context)).rejects.toThrow(/archive/i);
      expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
      expect(await rawRecord(service.getDeadLetterBackupRecordId(owner))).toEqual(beforeDeadLetters);
      expect(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`)).toBe(mirror);
      await operations.rollback('dead-letters', context);
      await operations.verifyRolledBack('dead-letters', context);
    },
  );

  it.each(['transaction', 'readback', 'mirror-write'] as const)(
    'restores the exact preimage after a %s failure without reviving archived operations', async failure => {
      await seed();
      const exported = JSON.parse(await exportArchiveDisasterJson(owner)) as BackupData;
      vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
      const runtime = harness(); const original = focusConflictItem(owner, 'original');
      original.action.id = crypto.randomUUID(); original.action.operationId = crypto.randomUUID();
      original.action.localCommittedAt = original.action.timestamp;
      await runtime.backup.backupDeadLetters([original], owner);
      localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`, JSON.stringify([original]));
      runtime.storage.deadLetterQueue.set([original]); runtime.storage.deadLetterSize.set(1);
      const marker = await captureArchiveStageMarker();
      const before = await readLocalStateRestoreSnapshot(owner);
      const operations = archiveStageOperations(runtime, exported, marker);
      const context = archiveStageContext(marker);
      const put = IDBObjectStore.prototype.put; const originalStorage = localStorage;
      let injected = false;
      const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, value, ...args) {
        const record = value as { id?: string; savedAt?: string };
        if (!injected && failure === 'transaction' && record.id?.startsWith('focus-conflict-archive:')) {
          injected = true; throw new Error('injected transaction failure');
        }
        if (!injected && failure === 'readback' && record.id === `dead-letter-backup:${owner}`) {
          injected = true;
          return put.apply(this, [{ ...record, savedAt: '2000-01-01T00:00:00.000Z' }, ...args]);
        }
        return put.apply(this, [value, ...args]);
      });
      if (failure === 'mirror-write') vi.stubGlobal('localStorage', {
        getItem: (key: string) => originalStorage.getItem(key),
        removeItem: (key: string) => originalStorage.removeItem(key),
        setItem: (key: string, value: string) => {
          if (!injected && key === `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`) {
            injected = true; throw new Error('injected mirror failure');
          }
          originalStorage.setItem(key, value);
        },
      });
      await expect(operations.apply('dead-letters', context)).rejects.toThrow(/failure|mismatch/i);
      expect(injected).toBe(true); putSpy.mockRestore();
      await operations.rollback('dead-letters', context);
      await operations.verifyRolledBack('dead-letters', context);
      const after = await readLocalStateRestoreSnapshot(owner);
      expect(after.focusConflictArchiveRecord).toEqual(before.focusConflictArchiveRecord);
      expect(after.deadLetterBackupRecord).toEqual(before.deadLetterBackupRecord);
      expect(after.deadLetterLocalStorageValue).toBe(before.deadLetterLocalStorageValue);
      expect(runtime.storage.deadLetterQueue()).toEqual(before.deadLetterBackupRecord?.deadLetters);
      expect(runtime.storage.deadLetterSize()).toBe(1);
      expect(runtime.storage.saveDeadLetterToStorage()).toBe(true);
      await drainNormalSaves();
      expect(JSON.parse(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`) ?? 'null'))
        .toEqual(runtime.storage.deadLetterQueue());
    },
  );

  it.each([false, true])('blocks stale restore publication across owner changes (returnToA=%s)', async returnToA => {
    await seed();
    const exported = JSON.parse(await exportArchiveDisasterJson(owner)) as BackupData;
    vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
    const runtime = harness(); const marker = await captureArchiveStageMarker();
    const operations = archiveStageOperations(runtime, exported, marker);
    const context = archiveStageContext(marker);
    const currentOwner = returnToA ? owner : 'user-2';
    const sentinel = focusConflictItem(currentOwner, 'new-session');
    const put = IDBObjectStore.prototype.put; let switched = false;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, value, ...args) {
      const result = put.apply(this, [value, ...args]);
      if (!switched && (value as { id?: string }).id === `dead-letter-backup:${owner}`) {
        switched = true; runtime.switchOwner('user-2');
        if (returnToA) runtime.switchOwner(owner);
        runtime.storage.deadLetterQueue.set([sentinel]); runtime.storage.deadLetterSize.set(1);
      }
      return result;
    });
    await expect(operations.apply('dead-letters', context)).rejects.toThrow(/owner|session/i);
    expect(switched).toBe(true);
    expect(runtime.storage.deadLetterQueue()).toEqual([sentinel]);
    expect(runtime.storage.deadLetterSize()).toBe(1);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId('user-2'))).toBeNull();
    expect(await rawRecord(service.getDeadLetterBackupRecordId('user-2'))).toBeNull();
    expect(runtime.storage.saveDeadLetterToStorage()).toBe(true);
    await drainNormalSaves();
    const mirror = JSON.parse(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${currentOwner}`) ?? 'null') as { action: { id: string } }[];
    expect(mirror.map(item => item.action.id)).toEqual([sentinel.action.id]);
  });

  it('preserves the archive in DataSafety JSON export and restores every original field without creating replay work', async () => {
    const { archive } = await seed();
    const db = await openDatabase('focus-archive-data-safety-source');
    let json: string;
    try {
      const exported = await exportDataSafetyPackageFromIndexedDb(db, {
        ownerUserId: owner, exportedAt: new Date().toISOString(),
        app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
      });
      expect((exported.localState as { focusConflictArchives?: unknown }).focusConflictArchives).toEqual(archive);
      expect(exported.replayPlan.steps).toEqual([]);
      json = JSON.stringify(exported);
    } finally { db.close(); }
    vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
    const target = await openDatabase('focus-archive-data-safety-target');
    try {
      const imported = JSON.parse(json) as DataSafetyExportPackage;
      expect(validateDataSafetyExportPackage(imported).valid).toBe(true);
      const result = await restoreDataSafetyPackageToIndexedDb(target, imported);
      expect(result.success, result.errors.join('; ')).toBe(true);
      expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
      expect(await rawRecord(service.getDeadLetterBackupRecordId(owner))).toMatchObject({ deadLetters: [] });
    } finally { target.close(); }
  });

  it('exports archives as inspect-only in the real escape export while keeping replayable work separate', async () => {
    const { item, archive } = await seed(); const runtime = harness();
    runtime.storage.deadLetterQueue.set([item]); runtime.storage.deadLetterSize.set(1);
    const exported = JSON.parse(await runtime.storage.exportPendingActionsWithArchivesAsJson());
    expect(exported.focusConflictArchives).toEqual(archive);
    expect(exported.focusConflictArchiveStatus).toBe('captured');
    expect(exported.ownerUserId).toBe(owner);
    expect(exported.pendingActions).toEqual([]);
    expect(exported.deadLetterQueue).toEqual([]);
  });

  it('keeps a pending-data escape export available when archive storage cannot be read', async () => {
    const runtime = harness(); const pending = focusConflictItem(owner, 'escape');
    runtime.context.pendingActions.set([pending.action]);
    vi.stubGlobal('indexedDB', undefined);
    const exported = JSON.parse(await runtime.storage.exportPendingActionsWithArchivesAsJson());
    expect(exported.pendingActions).toEqual([pending.action]);
    expect(exported.focusConflictArchiveStatus).toBe('unavailable');
    expect(exported).not.toHaveProperty('focusConflictArchives');
  });

  it('includes IDB-only dead letters in the disaster JSON without requiring a surviving localStorage mirror', async () => {
    await seed(); const pending = focusConflictItem(owner, 'idb-only');
    await service.backupDeadLetters([pending], owner);
    localStorage.removeItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
    const backup = JSON.parse(await exportArchiveDisasterJson(owner)) as BackupData;
    expect(backup.localState?.deadLetters).toEqual([pending]);
  });

  it.each([false, true])('does not return a completed escape export from a stale owner session (returnToA=%s)', async returnToA => {
    await seed(); const runtime = harness();
    const get = IDBObjectStore.prototype.get; let switched = false;
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function(this: IDBObjectStore, key) {
      const request = get.call(this, key);
      if (!switched && key === service.getFocusConflictArchiveRecordId(owner)) {
        switched = true; runtime.switchOwner('user-2');
        if (returnToA) runtime.switchOwner(owner);
      }
      return request;
    });
    await expect(runtime.storage.exportPendingActionsWithArchivesAsJson()).rejects.toThrow(/owner|session/i);
    expect(switched).toBe(true);
  });

  it('keeps archived operations inspect-only when retry metadata changes during ordinary filtering and backup', async () => {
    const { item } = await seed();
    const retried = structuredClone(item);
    retried.action.retryCount += 1;
    retried.action.syncState = 'dead_letter';

    await expect(service.filterArchivedFocusConflictDeadLetters(owner, [retried])).resolves.toEqual([]);
    await expect(service.backupDeadLetters([retried], owner)).resolves.toBe(true);
    await expect(service.restoreDeadLetters(owner)).resolves.toEqual([]);
  });

  it('reads pre-evidence-digest schema-1 archives as legacy records', async () => {
    const { archive } = await seed();
    const legacy = structuredClone(archive) as FocusConflictArchiveRecord;
    delete (legacy.archives[0] as { remoteEvidenceDigest?: string }).remoteEvidenceDigest;

    await expect(decodeFocusConflictArchiveRecord(legacy, owner)).resolves.toEqual(legacy);
  });

  it.each(['readAt', 'nested-entry'] as const)(
    'rejects tampered remote evidence before restore (%s)',
    async tamper => {
      const { archive } = await seed();
      const changed = structuredClone(archive) as FocusConflictArchiveRecord;
      const remote = changed.archives[0].remoteEvidence;
      if (tamper === 'readAt') remote.readAt = '2026-01-02T00:00:00.000Z';
      else remote.record.snapshot.entries = [{ malformed: true } as never];
      await expect(decodeFocusConflictArchiveRecord(changed, owner)).rejects.toThrow(/digest|archive/i);
    },
  );

  it('rejects a restore that would silently discard dead letters above capacity', async () => {
    const { archive } = await seed();
    const existing = await rawRecord(service.getDeadLetterBackupRecordId(owner));
    const imported = Array.from({ length: LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE + 1 }, (_, index) => {
      const item = focusConflictItem(owner, `overflow-${index}`);
      item.action.id = crypto.randomUUID(); item.action.operationId = crypto.randomUUID();
      return item;
    });
    await expect(applyFocusConflictArchiveBackup(owner, archive, imported, async () => undefined))
      .rejects.toThrow(/capacity|discard/i);
    expect(await rawRecord(service.getDeadLetterBackupRecordId(owner))).toEqual(existing);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
  });

  it('rejects two different payloads sharing a dead-letter identity instead of losing one during restore', async () => {
    const { archive } = await seed();
    const first = focusConflictItem(owner, 'collision');
    first.action.id = crypto.randomUUID(); first.action.operationId = crypto.randomUUID();
    const second = structuredClone(first);
    (second.action.payload as FocusSessionPayload).record.snapshot.focusMode = false;
    const existing = await rawRecord(service.getDeadLetterBackupRecordId(owner));
    await expect(applyFocusConflictArchiveBackup(owner, archive, [first, second], async () => undefined))
      .rejects.toThrow(/identity|conflict/i);
    expect(await rawRecord(service.getDeadLetterBackupRecordId(owner))).toEqual(existing);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(archive);
  });

  it('restores an existing archive envelope exactly when rolling back a merged import', async () => {
    await seed(); const exported = JSON.parse(await exportArchiveDisasterJson(owner)) as BackupData;
    vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
    const runtime = harness(); const source = focusConflictItem(owner, 'preexisting-archive');
    await runtime.backup.backupDeadLetters([source], owner);
    expect((await runtime.backup.archiveFocusConflict(owner, source, focusRemoteEvidence(source))).status).toBe('archived');
    const originalArchive = await rawRecord(service.getFocusConflictArchiveRecordId(owner));
    const marker = await captureArchiveStageMarker(); const context = archiveStageContext(marker);
    const operations = archiveStageOperations(runtime, exported, marker);
    await operations.apply('dead-letters', context);
    expect((await rawRecord(service.getFocusConflictArchiveRecordId(owner)) as FocusConflictArchiveRecord).archives).toHaveLength(2);
    await operations.rollback('dead-letters', context);
    await operations.verifyRolledBack('dead-letters', context);
    expect(await rawRecord(service.getFocusConflictArchiveRecordId(owner))).toEqual(originalArchive);
    expect(runtime.storage.deadLetterQueue()).toEqual([]);
  });

  it('captures a coherent queue/dead-letter/archive rollback preimage across a concurrent archive commit', async () => {
    const { item, archive } = await seed();
    vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
    await service.backupDeadLetters([item], owner);
    await service.backupQueue([item.action], owner);
    const interleaving = interleaveArchiveCommitDuringCapture(owner, archive as FocusConflictArchiveRecord);
    const snapshot = await readLocalStateRestoreSnapshot(owner);
    await interleaving.committed; interleaving.stop();
    expect(snapshot.focusConflictArchiveRecord !== null || snapshot.deadLetterBackupRecord?.deadLetters.some(value => value.action.id === item.action.id)).toBe(true);
    expect(snapshot.focusConflictArchiveRecord === null ? snapshot.actionQueueBackupRecord?.actions : [])
      .toEqual(snapshot.focusConflictArchiveRecord === null ? [item.action] : []);
    await restoreLocalStateSnapshot(owner, snapshot);
    const restored = await readLocalStateRestoreSnapshot(owner);
    expect(restored.focusConflictArchiveRecord !== null || restored.deadLetterBackupRecord?.deadLetters.some(value => value.action.id === item.action.id)).toBe(true);
  });

  registerFocusArchiveRestoreBoundarySpecs({ owner, getBackup: () => service, harness, seed, rawRecord });

  it('captures the archive record as an independent nullable rollback preimage', async () => {
    const { archive } = await seed();
    const snapshot = await readLocalStateRestoreSnapshot(owner);
    expect((snapshot as { focusConflictArchiveRecord?: unknown }).focusConflictArchiveRecord).toEqual(archive);
  });
});
