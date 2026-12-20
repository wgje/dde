import { exportDataSafetyPackageFromIndexedDb, recoverInterruptedDataSafetyRestoreFromIndexedDb } from './data-safety-indexeddb-adapter';
import { readLocalStateRestoreSnapshot, restoreLocalStateSnapshot, writeDataSafetyRestoreMarker } from './data-safety-indexeddb-local-state';
import { Injector } from '@angular/core';
import { LocalBackupUIService } from '../app/shared/modals/settings-modal/local-backup-ui.service';
import { LocalBackupService } from './local-backup.service';
import { ImportService } from './import.service';
import { LoggerService } from './logger.service';
import { AuthService } from './auth.service';
import { ActionQueueService } from './action-queue.service';
import { BackupDataSafetyMetadataRestoreService } from './backup-data-safety-metadata-restore.service';
import { DisasterBackupService } from './disaster-backup.service';
import { AttachmentRestoreHoldService } from './attachment-restore-hold.service';
import { AttachmentRestoreHoldRegistryService } from './attachment-restore-hold-registry.service';
import { LocalBackupUiRestoreTransactionService } from './local-backup-ui-restore-transaction.service';
import { LocalBackupUiRestoreStageService } from './local-backup-ui-restore-stage.service';
import { convertBackupDataToExportData } from './import-backup-conversion.helpers';
import { getQueuedActionOperationIdentity } from './action-queue-outbox-normalization.helpers';
import { expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';
import type { FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import type { DeadLetterItem, FocusSessionPayload, QueuedAction } from './action-queue.types';
import { QueueBackupService } from './queue-backup.service';
import { createQueueBackupPersonalRestoreIdentity } from './queue-backup-personal-restore-transition.helpers';
import { buildDataSafetyExportPackage, type DataSafetyExportPackage, type DataSafetyLocalStateSnapshot } from './data-safety-package';
import { restoreDataSafetyPackageToIndexedDb } from './data-safety-indexeddb-adapter';
import { openDatabase } from './data-safety-indexeddb-adapter.spec-helpers';
import { prepareLocalBackupUiRestoreTransaction, type LocalBackupUiRestoreTransactionDependencies } from './local-backup-ui-restore-transaction.service';
import { LocalBackupUiRestoreWriterQuiescenceService } from './local-backup-ui-restore-writer-quiescence.service';
import { createLocalBackupUiRestoreJournal, startLocalBackupUiRestoreMarkerHeartbeat } from './local-backup-ui-restore-journal';
import { archiveStageContext, archiveStageOperations, captureArchiveStageMarker, type createArchiveRoundtripHarness, exportArchiveDisasterJson } from './focus-archive-backup-roundtrip.spec-helpers';
import { extractBackupActionQueueActionsForRestore } from './action-queue-restore.helpers';
import { parseActionQueueEscapeExportJson, restoreActionQueueEscapeExportJson } from './action-queue-escape-export.helpers';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import { interleaveArchiveCommitDuringCapture } from './focus-archive-snapshot-interleaving.spec-helpers';

type Runtime = ReturnType<typeof createArchiveRoundtripHarness>;
interface BoundaryContext {
  owner: string;
  getBackup(): QueueBackupService;
  harness(): Runtime;
  seed(): Promise<{ item: DeadLetterItem; archive: unknown }>;
  rawRecord(id: string): Promise<unknown>;
}

function packageWithArchives(ownerUserId: string, archive: unknown, actions: QueuedAction[]): DataSafetyExportPackage {
  return buildDataSafetyExportPackage({ ownerUserId, exportedAt: new Date().toISOString(),
    app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
    localData: { projects: [], tasks: [], connections: [], syncCursors: [] },
    localState: { retryQueue: [], actionQueue: actions as unknown as DataSafetyLocalStateSnapshot['actionQueue'],
      deadLetters: [], conflicts: [], taskTombstones: {}, connectionTombstones: [],
      focusConflictArchives: archive as FocusConflictArchiveRecord | null },
    syncSnapshot: { syncState: { lastSyncTime: null, pendingCount: actions.length },
      projectCursors: [], queueCounts: { retryQueue: 0, actionQueue: actions.length, deadLetters: 0 } },
    replayLog: [], lastWriteExplain: null,
  });
}

function writers() {
  const transaction = IDBDatabase.prototype.transaction;
  const tx = vi.isMockFunction(transaction) ? transaction.getMockImplementation()! : transaction;
  const writes: string[] = [];
  const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
    if (args[1] === 'readwrite') writes.push(this.name);
    return tx.apply(this, args);
  });
  const storage = localStorage;
  vi.stubGlobal('localStorage', {
    get length() { return storage.length; }, key: (index: number) => storage.key(index),
    getItem: (key: string) => storage.getItem(key),
    setItem: (key: string, value: string) => { writes.push(`localStorage:${key}`); storage.setItem(key, value); },
    removeItem: (key: string) => { writes.push(`localStorage:${key}`); storage.removeItem(key); },
    clear: () => { writes.push('localStorage:clear'); storage.clear(); },
  });
  return { writes, stop: () => { spy.mockRestore(); vi.stubGlobal('localStorage', storage); } };
}

export function archiveTransactionDependencies(owner: string, backup: QueueBackupService) {
  const quiescence = new LocalBackupUiRestoreWriterQuiescenceService({ leaseMs: 30_000, pollIntervalMs: 1 });
  const dependencies: LocalBackupUiRestoreTransactionDependencies = {
    prepareQuiescence: vi.fn(user => quiescence.prepare(user)),
    capturePreImage: vi.fn(async () => (await captureArchiveStageMarker(owner)).preImage),
    prepareBlackBox: vi.fn(async (input: Parameters<LocalBackupUiRestoreTransactionDependencies['prepareBlackBox']>[0]) => ({ schemaVersion: 1 as const, ownerUserId: owner,
      sourceDigest: input.sourceDigest, before: [], target: [] })),
    createJournal: createLocalBackupUiRestoreJournal,
    startMarkerHeartbeat: startLocalBackupUiRestoreMarkerHeartbeat,
    createRestoreRunId: () => crypto.randomUUID(), createRestoreToken: () => crypto.randomUUID(),
    createQueueBackupIdentity: createQueueBackupPersonalRestoreIdentity,
    queueBackup: backup,
  };
  return dependencies;
}

export function registerFocusArchiveRestoreBoundarySpecs(context: BoundaryContext) {
  const { owner } = context;
  function pending(item: DeadLetterItem, different = false): QueuedAction {
    const action = structuredClone(item.action); action.syncState = 'pending_sync'; action.retryCount = 0;
    action.operationId = getQueuedActionOperationIdentity(action.operationId)!;
    if (different) (action.payload as FocusSessionPayload).record.snapshot.focusMode = false;
    return action;
  }

  it.each([false, true])('filters archived pending operations at the real DataSafety restore entry (incomingArchive=%s)', async incoming => {
    const { item, archive } = await context.seed();
    const live = pending(item); live.id = crypto.randomUUID(); live.operationId = crypto.randomUUID();
    live.entityId = 'focus-live'; (live.payload as FocusSessionPayload).record.id = live.entityId;
    const pkg = packageWithArchives(owner, incoming ? archive : undefined, [pending(item), live]);
    if (incoming) { vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear(); }
    const db = await openDatabase('focus-archive-boundary-data-safety');
    try {
      const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);
      expect(result.success, result.errors.join(';')).toBe(true);
      const record = await context.rawRecord(`queue-backup:${owner}`) as { actions: QueuedAction[] };
      expect(record.actions).toEqual([live]);
      expect(await context.rawRecord(`focus-conflict-archive:${owner}`)).toEqual(archive);
    } finally { db.close(); }
  });

  it.each([false, true])('rejects archived identity payload substitution with all DataSafety writers zero (tamperDigest=%s)', async tamperDigest => {
    const { item, archive } = await context.seed();
    const imported = structuredClone(archive) as FocusConflictArchiveRecord;
    if (tamperDigest) imported.archives[0].itemDigest = `sha256:${'0'.repeat(64)}`;
    const pkg = packageWithArchives(owner, imported, [pending(item, !tamperDigest)]);
    const db = await openDatabase('focus-archive-boundary-no-writes');
    const guard = writers();
    try {
      const result = await restoreDataSafetyPackageToIndexedDb(db, pkg);
      expect(result.success).toBe(false);
      expect(guard.writes).toEqual([]);
      expect(await context.rawRecord(`focus-conflict-archive:${owner}`)).toEqual(archive);
    } finally { guard.stop(); db.close(); }
  });

  it.each([false, true])('checks archive digests before UI transaction preparation writes (tamperDigest=%s)', async tamperDigest => {
    const { item, archive } = await context.seed();
    const incoming = structuredClone(archive) as FocusConflictArchiveRecord;
    if (tamperDigest) incoming.archives[0].actionDigest = `sha256:${'0'.repeat(64)}`;
    const backup = { localState: { focusConflictArchives: incoming, actionQueue: [pending(item, !tamperDigest)] } } as unknown as BackupData;
    const dependencies = archiveTransactionDependencies(owner, context.getBackup());
    const guard = writers();
    let prepared: Awaited<ReturnType<typeof prepareLocalBackupUiRestoreTransaction>> | undefined;
    let failure: unknown;
    try {
      prepared = await prepareLocalBackupUiRestoreTransaction({ ownerUserId: owner,
        source: { kind: 'local-file', reference: 'focus.json', checksum: `sha256:${'a'.repeat(64)}` },
        touchedProjectIds: [], retryQueueRestoreItems: [],
        restoredActionQueueItems: extractBackupActionQueueActionsForRestore(backup.localState?.actionQueue), blackBoxBackup: backup,
      }, dependencies).catch(error => { failure = error; return undefined; });
      expect(failure).toBeInstanceOf(Error);
      expect(guard.writes).toEqual([]);
      expect(dependencies.prepareQuiescence).not.toHaveBeenCalled();
    } finally { guard.stop(); await prepared?.abortBeforeMutation(); }
  });

  it('keeps matching normalized pending actions out of UI queue preparation while preserving original archive IDs', async () => {
    const { item, archive } = await context.seed();
    const backup = { localState: { focusConflictArchives: archive, actionQueue: [pending(item)] } } as unknown as BackupData;
    const prepared = await prepareLocalBackupUiRestoreTransaction({ ownerUserId: owner,
      source: { kind: 'local-file', reference: 'focus.json', checksum: `sha256:${'a'.repeat(64)}` },
      touchedProjectIds: [], retryQueueRestoreItems: [],
      restoredActionQueueItems: extractBackupActionQueueActionsForRestore(backup.localState?.actionQueue), blackBoxBackup: backup,
    }, archiveTransactionDependencies(owner, context.getBackup()));
    try {
      expect((await context.rawRecord(`queue-backup:${owner}`) as { actions: unknown[] }).actions).toEqual([]);
      expect(await context.rawRecord(`focus-conflict-archive:${owner}`)).toEqual(archive);
    } finally { await prepared.abortBeforeMutation(); }
  });

  it.each([false, true])('protects direct V2 queue preparation from archived source replay (differentPayload=%s)', async different => {
    const { item, archive } = await context.seed();
    const identity = await createQueueBackupPersonalRestoreIdentity({ ownerUserId: owner,
      restoreRunId: crypto.randomUUID(), token: crypto.randomUUID(), participant: 'action-queue', sourceDigest: `sha256:${'a'.repeat(64)}` });
    const result = await context.getBackup().applyPersonalBackupRestoreTransitionV2({
      kind: 'prepare', identity, expectedActions: [], restoredActions: [pending(item, different)],
    }, owner);
    if (different) expect(result.status).not.toBe('prepared');
    else {
      expect(result.status).toBe('prepared');
      expect((await context.rawRecord(`queue-backup:${owner}`) as { actions: unknown[] }).actions).toEqual([]);
    }
    expect(await context.rawRecord(`focus-conflict-archive:${owner}`)).toEqual(archive);
  });

  it.each(['escape', 'disaster'] as const)('omits archived normalized pending sources from the real %s export', async entry => {
    const { item } = await context.seed(); const action = pending(item);
    const runtime = context.harness(); runtime.context.pendingActions.set([action]);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`, JSON.stringify([action]));
    await context.getBackup().backupQueue([action], owner);
    if (entry === 'escape') {
      const value = JSON.parse(await runtime.storage.exportPendingActionsWithArchivesAsJson());
      expect(value.pendingActions).toEqual([]);
    } else {
      const value = JSON.parse(await exportArchiveDisasterJson(owner)) as BackupData;
      expect(value.localState?.actionQueue).toEqual([]);
      expect(value.localState?.dataSafety?.replayPlan.steps).toEqual([]);
    }
  });

  it.each(['indexedDb', 'localStorage'] as const)('rejects different archived payloads already present in %s before DataSafety writers start', async source => {
    const { item, archive } = await context.seed(); const action = pending(item, true);
    if (source === 'indexedDb') await context.getBackup().backupQueue([action], owner);
    else localStorage.setItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`, JSON.stringify([action]));
    const before = source === 'indexedDb' ? await context.rawRecord(`queue-backup:${owner}`)
      : localStorage.getItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`);
    const db = await openDatabase('focus-archive-existing-divergence'); const guard = writers();
    try {
      const result = await restoreDataSafetyPackageToIndexedDb(db, packageWithArchives(owner, archive, []));
      expect(result.success).toBe(false); expect(guard.writes).toEqual([]);
      expect(source === 'indexedDb' ? await context.rawRecord(`queue-backup:${owner}`)
        : localStorage.getItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`)).toEqual(before);
    } finally { guard.stop(); db.close(); }
  });

  it.each(['escape', 'disaster'] as const)('retains different archived payload evidence across the real %s export boundary', async entry => {
    const { item, archive } = await context.seed(); const action = pending(item, true);
    const runtime = context.harness(); runtime.context.pendingActions.set([action]);
    const key = `${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`;
    const originalBytes = JSON.stringify([action]); localStorage.setItem(key, originalBytes);
    const originalDeadLetters = structuredClone(runtime.storage.deadLetterQueue());
    const originalDeadLetterMirror = localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`);
    const originalQueueRecord = await context.rawRecord(`queue-backup:${owner}`);
    const originalDeadLetterRecord = await context.rawRecord(`dead-letter-backup:${owner}`);
    if (entry === 'escape') {
      const json = await runtime.storage.exportPendingActionsWithArchivesAsJson(), exported = JSON.parse(json);
      expect(exported.pendingActions).toEqual(JSON.parse(originalBytes));
      expect(exported.deadLetterQueue).toEqual(originalDeadLetters);
      expect(exported.focusConflictArchives).toEqual(archive);
      expect(exported.focusConflictArchives.archives[0].item).toEqual(item);
      expect(exported.metadata).toMatchObject({ source: 'action-queue-escape', version: 1, restorePolicy: 'inspect-only' });
      expect(exported.archiveIdentityConflict).toMatchObject({ reason: 'archive-identity-conflict',
        pendingActionIds: [action.id], deadLetterActionIds: originalDeadLetters.map(value => value.action.id) });
      expect(exported.archiveIdentityConflict.message).toMatch(/identity|payload/i);
      expect(() => parseActionQueueEscapeExportJson(json, owner)).toThrow(/inspect-only/i);
      const write = vi.spyOn(runtime.backup, 'updateQueueStrictly');
      await expect(restoreActionQueueEscapeExportJson(json, owner, runtime.backup)).rejects.toThrow(/inspect-only/i);
      expect(write).not.toHaveBeenCalled();
    } else {
      await expect(exportArchiveDisasterJson(owner)).rejects.toThrow(/identity|payload/i);
    }
    expect(runtime.context.pendingActions()).toEqual([action]);
    expect(runtime.storage.deadLetterQueue()).toEqual(originalDeadLetters);
    expect(localStorage.getItem(key)).toBe(originalBytes);
    expect(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`)).toBe(originalDeadLetterMirror);
    expect(await context.rawRecord(`queue-backup:${owner}`)).toEqual(originalQueueRecord);
    expect(await context.rawRecord(`dead-letter-backup:${owner}`)).toEqual(originalDeadLetterRecord);
    expect(await context.rawRecord(`focus-conflict-archive:${owner}`)).toEqual(archive);
  });

  it('keeps an unrelated existing pending operation while direct V2 preparation filters an archived one', async () => {
    const { item, archive } = await context.seed(); const archivedAction = pending(item);
    const live = pending(item); live.id = crypto.randomUUID(); live.operationId = crypto.randomUUID();
    live.entityId = 'focus-existing-live'; (live.payload as FocusSessionPayload).record.id = live.entityId;
    await context.getBackup().backupQueue([archivedAction, live], owner);
    const identity = await createQueueBackupPersonalRestoreIdentity({ ownerUserId: owner,
      restoreRunId: crypto.randomUUID(), token: crypto.randomUUID(), participant: 'action-queue', sourceDigest: `sha256:${'a'.repeat(64)}` });
    const result = await context.getBackup().applyPersonalBackupRestoreTransitionV2({
      kind: 'prepare', identity, expectedActions: [archivedAction, live], restoredActions: [archivedAction],
    }, owner);
    expect(result.status).toBe('prepared');
    expect((await context.rawRecord(`queue-backup:${owner}`) as { actions: unknown[] }).actions).toEqual([live]);
    expect(await context.rawRecord(`focus-conflict-archive:${owner}`)).toEqual(archive);
  });

  it('invalidates V2 queue preparation if an archive commits between its read and compare-and-write transaction', async () => {
    const { item, archive } = await context.seed();
    vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
    await context.getBackup().backupDeadLetters([item], owner);
    const identity = await createQueueBackupPersonalRestoreIdentity({ ownerUserId: owner,
      restoreRunId: crypto.randomUUID(), token: crypto.randomUUID(), participant: 'action-queue', sourceDigest: `sha256:${'a'.repeat(64)}` });
    const current = IDBDatabase.prototype.transaction;
    const transaction = vi.isMockFunction(current) ? current.getMockImplementation()! : current;
    let inserted = false;
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>) {
      if (!inserted && this.name === 'nanoflow-queue-backup' && args[1] === 'readwrite') {
        inserted = true;
        const competing = transaction.call(this, 'queue-backup', 'readwrite');
        competing.objectStore('queue-backup').put(archive);
      }
      return transaction.apply(this, args);
    });
    try {
      const result = await context.getBackup().applyPersonalBackupRestoreTransitionV2({
        kind: 'prepare', identity, expectedActions: [], restoredActions: [pending(item)],
      }, owner);
      expect(inserted).toBe(true); expect(result.status).toBe('rejected');
      expect(await context.rawRecord(`queue-backup:${owner}`)).toBeNull();
      expect(await context.rawRecord(`focus-conflict-archive:${owner}`)).toEqual(archive);
    } finally { spy.mockRestore(); }
  });

  it('rejects tampered archive through actual UI file preview and confirm with every business writer at zero', async () => {
    await context.seed();
    const fileBackup = JSON.parse(await exportArchiveDisasterJson(owner)) as BackupData;
    const fileArchives = fileBackup.localState!.focusConflictArchives as FocusConflictArchiveRecord;
    fileArchives.archives[0].itemDigest = `sha256:${'0'.repeat(64)}`;
    const runtime = context.harness(); const dependencies = archiveTransactionDependencies(owner, context.getBackup());
    const stageCreate = vi.spyOn(runtime.stages, 'createOperations');
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const attachmentHoldAcquire = vi.fn(async () => ({ kind: 'not-required' as const }));
    const attachmentHoldRegistry = {
      importEvidence: vi.fn(async () => ({ imported: 0, rejected: 0, conflicts: 0 })),
      begin: vi.fn(async () => ({})), recordAcquire: vi.fn(async () => ({})),
      markRestoreRunning: vi.fn(async () => ({})), recordRestoreOutcome: vi.fn(async () => ({})),
    };
    const ui = Injector.create({ providers: [LocalBackupUIService,
      { provide: LocalBackupService, useValue: {} },
      { provide: ImportService, useValue: {
        validateFile: async () => ({ valid: true, data: convertBackupDataToExportData(fileBackup) }),
        generatePreview: async () => ({ projects: [], tasks: 0, connections: 0 }),
      } },
      { provide: LoggerService, useValue: logger },
      { provide: AuthService, useValue: { currentUserId: () => owner, captureAuthIdentityFence: () => 'stable-owner-session' } },
      { provide: ActionQueueService, useValue: {} },
      { provide: QueueBackupService, useValue: context.getBackup() },
      { provide: BackupDataSafetyMetadataRestoreService, useValue: { preview: async () => ({ counts: {
        projectCursors: 0, lastSyncTime: 0, replayLog: 0, lastWriteExplain: 0, taskTombstones: 0, connectionTombstones: 0,
      } }) } },
      { provide: DisasterBackupService, useValue: {} },
      { provide: LocalBackupUiRestoreTransactionService, useValue: {
        prepare: (input: Parameters<typeof prepareLocalBackupUiRestoreTransaction>[0]) => prepareLocalBackupUiRestoreTransaction(input, dependencies),
      } },
      { provide: LocalBackupUiRestoreStageService, useValue: runtime.stages },
      { provide: AttachmentRestoreHoldService, useValue: { acquireBatchedRun: attachmentHoldAcquire } },
      { provide: AttachmentRestoreHoldRegistryService, useValue: attachmentHoldRegistry },
    ] }).get(LocalBackupUIService);
    await ui.loadRestorePreviewFromFile(new File([JSON.stringify(fileBackup)], 'tampered-focus.json', { type: 'application/json' }), []);
    expect(ui.restoreStep(), `${ui.restoreError()} ${JSON.stringify(logger.error.mock.calls)}`).toBe('preview');
    const guard = writers();
    try {
      await ui.confirmRestore([]);
      expect(ui.restoreStep()).toBe('error'); expect(guard.writes).toEqual([]);
      expect(dependencies.prepareQuiescence).not.toHaveBeenCalled(); expect(stageCreate).not.toHaveBeenCalled();
      expect(attachmentHoldAcquire).not.toHaveBeenCalled();
    } finally { guard.stop(); }
  });

  it('refuses an action-ID collision with a new operation ID even when its business payload is identical', async () => {
    const { item, archive } = await context.seed(); const action = pending(item); action.operationId = crypto.randomUUID();
    const db = await openDatabase('focus-archive-operation-id-collision'); const guard = writers();
    try {
      const result = await restoreDataSafetyPackageToIndexedDb(db, packageWithArchives(owner, archive, [action]));
      expect(result.success).toBe(false); expect(guard.writes).toEqual([]);
      expect(await context.rawRecord(`focus-conflict-archive:${owner}`)).toEqual(archive);
    } finally { guard.stop(); db.close(); }
  });

  it('does not mark an archived pending operation replayable in the actual DataSafety export', async () => {
    const { item, archive } = await context.seed();
    const db = await openDatabase('focus-archive-data-safety-export-entry');
    try {
      const exported = await exportDataSafetyPackageFromIndexedDb(db, { ownerUserId: owner,
        exportedAt: new Date().toISOString(), app: { appVersion: 'test', syncProtocolVersion: 1, deploymentEpoch: 1 },
        actionQueue: [pending(item)] as unknown as DataSafetyLocalStateSnapshot['actionQueue'],
      });
      expect(exported.localState.actionQueue).toEqual([]);
      expect(exported.replayPlan.steps).toEqual([]);
      expect(exported.localState.focusConflictArchives).toEqual(archive);
    } finally { db.close(); }
  });

  it('checks archive preimage digests before every direct local-state rollback writer', async () => {
    await context.seed(); const snapshot = await readLocalStateRestoreSnapshot(owner);
    snapshot.focusConflictArchiveRecord!.archives[0].itemDigest = `sha256:${'0'.repeat(64)}`;
    const guard = writers();
    try {
      await expect(restoreLocalStateSnapshot(owner, snapshot)).rejects.toThrow(/archive|digest/i);
      expect(guard.writes).toEqual([]);
    } finally { guard.stop(); }
  });

  it('checks rollback archive digests before the independent DataSafety recovery marker claim', async () => {
    await context.seed(); const snapshot = await readLocalStateRestoreSnapshot(owner);
    snapshot.focusConflictArchiveRecord!.archives[0].actionDigest = `sha256:${'0'.repeat(64)}`;
    const db = await openDatabase('focus-archive-data-safety-recovery-entry');
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2020-01-01T00:00:00.000Z'));
    await writeDataSafetyRestoreMarker(owner, { projects: [], tasks: [], connections: [], syncCursors: [], meta: null }, snapshot);
    vi.useRealTimers(); const guard = writers();
    try {
      const recovered = await recoverInterruptedDataSafetyRestoreFromIndexedDb(db, owner);
      expect(recovered.recovered).toBe(false); expect(recovered.errors.join(';')).toMatch(/archive|digest/i);
      expect(guard.writes).toEqual([]);
    } finally { guard.stop(); db.close(); vi.useRealTimers(); }
  });

  it('verifies the complete archive before any direct UI stage effect, including projects', async () => {
    const { archive } = await context.seed(); const runtime = context.harness();
    const incoming = structuredClone(archive) as FocusConflictArchiveRecord;
    incoming.archives[0].itemDigest = `sha256:${'0'.repeat(64)}`;
    const marker = await captureArchiveStageMarker();
    const operations = archiveStageOperations(runtime, { localState: { focusConflictArchives: incoming } } as BackupData, marker);
    const stageContext = archiveStageContext(marker); const guard = writers();
    try {
      await expect(operations.apply('projects', stageContext)).rejects.toThrow(/archive|digest/i);
      expect(stageContext.runWriterMutation).not.toHaveBeenCalled();
      expect(guard.writes).toEqual([]);
    } finally { guard.stop(); }
  });

  it('preserves a coherent preimage at the independent DataSafety adapter when archive commits during capture', async () => {
    const { item, archive } = await context.seed();
    vi.stubGlobal('indexedDB', new IDBFactory()); localStorage.clear();
    const backup = context.getBackup(); await backup.backupDeadLetters([item], owner); await backup.backupQueue([item.action], owner);
    const db = await openDatabase('focus-archive-coherent-data-safety');
    const interleaving = interleaveArchiveCommitDuringCapture(owner, archive as FocusConflictArchiveRecord, 2);
    const put = IDBObjectStore.prototype.put; let injected = false;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, value, ...args) {
      if (!injected && this.transaction.db.name === db.name) { injected = true; throw new Error('injected project write failure'); }
      return put.apply(this, [value, ...args]);
    });
    const pkg = packageWithArchives(owner, undefined, []);
    pkg.localData.projects = [{ id: 'force-a-project-write', name: 'synthetic' }];
    // Rebuild the deterministic package checksum after adding the triggering project.
    const valid = buildDataSafetyExportPackage({ ...pkg, replayLog: pkg.replayLog });
    try {
      const result = await restoreDataSafetyPackageToIndexedDb(db, valid);
      await interleaving.committed; interleaving.stop();
      expect(result.success).toBe(false); expect(injected).toBe(true);
      const retainedArchive = await context.rawRecord(`focus-conflict-archive:${owner}`);
      const retainedDead = await context.rawRecord(`dead-letter-backup:${owner}`) as { deadLetters: DeadLetterItem[] } | null;
      expect(retainedArchive !== null || retainedDead?.deadLetters.some(value => value.action.id === item.action.id)).toBe(true);
    } finally { interleaving.stop(); db.close(); }
  });
}
