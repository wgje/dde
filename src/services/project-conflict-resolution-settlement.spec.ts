import { Injector, runInInjectionContext, signal } from '@angular/core';
import { ActionQueueStorageService, LOCAL_QUEUE_CONFIG } from './action-queue-storage.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { QueueBackupService } from './queue-backup.service';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { NetworkAwarenessService } from './network-awareness.service';
import { mockSentryLazyLoaderService } from '../test-setup.mocks';
import { createMockContext, mockLoggerService, mockNetworkAwarenessService, mockToastService } from './action-queue-storage.spec-helpers';
import { applyFocusConflictArchiveBackup, readFocusArchiveDeadLetterExportSnapshot, readFocusConflictArchiveBackupRecord } from './focus-conflict-archive-backup.helpers';
import { ProjectOperationConflictRetrySettlementController } from './project-operation-conflict-retry-settlement.controller';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeFocusConflictArchiveRecord } from './focus-conflict-archive.helpers';

import type { Project } from '../models';
import type { DeadLetterItem } from './action-queue.types';
import { archiveFocusConflictInDatabase, archiveResolvedProjectConflictsInDatabase, type FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { filterArchivedFocusActions, filterArchivedFocusDeadLetters } from './focus-conflict-archive-queue.helpers';
import { createProjectConflictRecordFingerprint } from './conflict-storage.helpers';
import { focusConflictItem, focusRemoteEvidence } from './queue-backup-focus-conflict-archive.spec-helpers';
import {
  createProjectConflictResolutionArchive, isResolvedProjectConflictSource,
  mergeProjectConflictResolutionArchives, projectConflictResolutionEvidence,
  type ProjectConflictResolutionSettlementInput,
} from './project-conflict-resolution-settlement.helpers';

const owner = 'owner-a';
const options = { storeName: 'queue-backup', ownerUserId: owner,
  deadLetterId: `dead-letter-backup:${owner}`, archiveRecordId: `focus-conflict-archive:${owner}` };
const initial: Project = { id: 'project-a', name: 'Before conflict', description: '',
  createdDate: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T09:01:00Z', tasks: [], connections: [] };
function input(): ProjectConflictResolutionSettlementInput {
  const conflictRecord = { projectId: initial.id, ownerUserId: owner, localProject: structuredClone(initial),
    localVersion: 1, reason: 'version_mismatch' as const, conflictedAt: '2026-12-01T10:10:00Z' };
  return { ownerUserId: owner, projectId: initial.id, actionId: 'resolution-a',
    operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', payloadDigest: 'durable-resolution-payload',
    conflictFingerprint: createProjectConflictRecordFingerprint(conflictRecord), conflictRecord };
}
function source(): DeadLetterItem {
  return { action: { id: 'failed-a', operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    type: 'update', entityType: 'project', entityId: initial.id,
    payload: { project: structuredClone(initial), sourceUserId: owner },
    timestamp: Date.parse('2026-12-01T10:00:00Z'), retryCount: 5, syncState: 'dead_letter',
    lastError: 'SYNC_PROJECT_WRITE_FAILED' }, failedAt: '2026-12-01T10:05:00Z', reason: 'max retries' };
}
async function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(`project-resolution-${crypto.randomUUID()}`, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(options.storeName, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
}
async function put(db: IDBDatabase, value: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(options.storeName, 'readwrite'); tx.objectStore(options.storeName).put(value);
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
  });
}
async function get<T>(db: IDBDatabase, id: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(options.storeName, 'readonly'); const request = tx.objectStore(options.storeName).get(id);
    tx.oncomplete = () => resolve(request.result as T | undefined); tx.onerror = () => reject(tx.error);
  });
}
async function seed(db: IDBDatabase, deadLetters: DeadLetterItem[]): Promise<void> {
  await put(db, { id: options.deadLetterId, ownerUserId: owner, deadLetters, savedAt: '2026-12-01T10:06:00Z' });
}

async function resetQueueBackupDatabase(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase('nanoflow-queue-backup');
    request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('queue backup fixture did not close'));
  });
}
beforeEach(async () => { localStorage.clear(); await resetQueueBackupDatabase(); });

describe('historical project dead-letter settlement', () => {
  it('atomically archives exactly the superseded intent and retains its original failure evidence', async () => {
    const db = await openDb();
    try {
      const failed = source(); const unrelated = source();
      unrelated.action.id = 'another-project'; unrelated.action.entityId = 'project-b';
      unrelated.action.operationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      await seed(db, [failed, unrelated]);
      const result = await archiveResolvedProjectConflictsInDatabase(db, options, input(), () => true);
      expect(result.status).toBe('committed');
      if (result.status !== 'committed') throw new Error(result.status);
      expect(result.deadLetters).toEqual([unrelated]);
      expect(result.record?.projectResolutions).toHaveLength(1);
      expect(result.record?.projectResolutions?.[0].item).toEqual(failed);
      expect(result.record?.projectResolutions?.[0].decision).toBe('superseded-by-user-conflict-resolution');
      expect(result.record?.projectResolutions?.[0].item.action.retryCount).toBe(5);
      expect(result.record?.projectResolutions?.[0].item.action.lastError).toBe('SYNC_PROJECT_WRITE_FAILED');
      const record = await get<FocusConflictArchiveRecord>(db, options.archiveRecordId);
      await expect(decodeFocusConflictArchiveRecord(JSON.parse(JSON.stringify(record)), owner)).resolves.toEqual(record);
      expect(filterArchivedFocusDeadLetters([failed], record ?? null)).toEqual([]);
      expect(filterArchivedFocusActions([{ ...failed.action, retryCount: 0, syncState: 'pending_sync' }], record ?? null)).toEqual([]);
      const repeated = await archiveResolvedProjectConflictsInDatabase(db, options, input(), () => true);
      expect(repeated.status === 'committed' && repeated.record?.projectResolutions).toHaveLength(1);
    } finally { db.close(); }
  });

  it.each(['owner', 'newer', 'payload', 'delete-intent', 'write-plan', 'project', 'handoff'])(
    'preserves an unproven %s intent without creating an archive', async reason => {
      const db = await openDb();
      try {
        const failed = source();
        const payload = failed.action.payload as { project: Project; sourceUserId?: string;
          taskIdsToDelete?: string[]; writePlan?: unknown; conflictHandoff?: unknown };
        if (reason === 'owner') payload.sourceUserId = 'owner-b';
        if (reason === 'newer') failed.action.timestamp = Date.parse('2026-12-01T10:20:00Z');
        if (reason === 'payload') payload.project.name = 'Newer local edit';
        if (reason === 'delete-intent') payload.taskIdsToDelete = ['other-task'];
        if (reason === 'write-plan') payload.writePlan = {};
        if (reason === 'project') failed.action.entityId = 'project-b';
        if (reason === 'handoff') payload.conflictHandoff = {};
        await seed(db, [failed]);
        const result = await archiveResolvedProjectConflictsInDatabase(db, options, input(), () => true);
        expect(result.status).toBe('committed');
        if (result.status !== 'committed') throw new Error(result.status);
        expect(result.deadLetters).toEqual([failed]);
        expect(await get(db, options.archiveRecordId)).toBeUndefined();
      } finally { db.close(); }
    },
  );

  it('preserves all sources when the owner fence becomes stale before the write', async () => {
    const db = await openDb();
    try {
      const failed = source(); await seed(db, [failed]); let calls = 0;
      const result = await archiveResolvedProjectConflictsInDatabase(db, options, input(), () => ++calls < 2);
      expect(result.status).toBe('owner-stale');
      expect(await get(db, options.archiveRecordId)).toBeUndefined();
      expect((await get<{ deadLetters: DeadLetterItem[] }>(db, options.deadLetterId))?.deadLetters).toEqual([failed]);
    } finally { db.close(); }
  });

  it('preserves project resolution evidence when a later Focus conflict is archived', async () => {
    const db = await openDb();
    try {
      const failed = source(); const focus = focusConflictItem(owner);
      await seed(db, [failed, focus]);
      expect((await archiveResolvedProjectConflictsInDatabase(db, options, input(), () => true)).status).toBe('committed');
      expect((await archiveFocusConflictInDatabase(db, options, focus, focusRemoteEvidence(focus), () => true)).status).toBe('archived');
      const envelope = await decodeFocusConflictArchiveRecord(await get(db, options.archiveRecordId), owner);
      expect(envelope?.projectResolutions?.[0].item).toEqual(failed);
      expect(envelope?.archives[0].item).toEqual(focus);
    } finally { db.close(); }
  });

  it('keeps a proven source active when archive hashing fails', async () => {
    const db = await openDb();
    try {
      const failed = source(); await seed(db, [failed]);
      const hashing = vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('hash unavailable'));
      const result = await archiveResolvedProjectConflictsInDatabase(db, options, input(), () => true);
      hashing.mockRestore();
      expect(result.status).toBe('storage-failed');
      expect(await get(db, options.archiveRecordId)).toBeUndefined();
      expect((await get<{ deadLetters: DeadLetterItem[] }>(db, options.deadLetterId))?.deadLetters).toEqual([failed]);
    } finally { vi.restoreAllMocks(); db.close(); }
  });

  it('preserves sources when the resolution fingerprint does not identify the original conflict', async () => {
    const db = await openDb();
    try {
      const failed = source(); await seed(db, [failed]);
      const result = await archiveResolvedProjectConflictsInDatabase(db, options,
        { ...input(), conflictFingerprint: 'wrong-conflict' }, () => true);
      expect(result.status).toBe('unproven');
      expect(await get(db, options.archiveRecordId)).toBeUndefined();
    } finally { db.close(); }
  });

  it('roundtrips explicit undefined optional and nested fields while retaining the original conflict fingerprint', async () => {
    const request = input(); const failed = source();
    request.conflictRecord!.remoteProject = undefined;
    request.conflictRecord!.pendingTaskDeleteIds = undefined;
    request.conflictRecord!.pendingTaskDeleteBaseUpdatedAtMap = undefined;
    request.conflictRecord!.localProject.description = undefined as unknown as string;
    (failed.action.payload as { project: Project }).project.description = undefined as unknown as string;
    request.conflictFingerprint = createProjectConflictRecordFingerprint(request.conflictRecord!);
    const proof = projectConflictResolutionEvidence(request)!;
    const archive = await createProjectConflictResolutionArchive(failed, proof);
    const envelope = { id: options.archiveRecordId, ownerUserId: owner, kind: 'focus-conflict-archive',
      schemaVersion: 1, archives: [], projectResolutions: [archive] };
    const roundtripped: unknown = JSON.parse(JSON.stringify(envelope));
    const decoded = await decodeFocusConflictArchiveRecord(roundtripped, owner);
    expect(decoded?.projectResolutions?.[0].resolutionEvidence.conflictFingerprint).toBe(request.conflictFingerprint);
    expect(decoded?.projectResolutions?.[0].item.action.operationId).toBe(failed.action.operationId);
    expect(filterArchivedFocusDeadLetters([failed], decoded)).toEqual([]);
  });

  it('retains every copy when the same original operation has an unproven newer local commit', async () => {
    const db = await openDb();
    try {
      const older = source(); const newer = structuredClone(older);
      newer.action.localCommittedAt = Date.parse('2026-12-01T10:20:00Z');
      await seed(db, [older]);
      const result = await archiveResolvedProjectConflictsInDatabase(db, options, input(), () => true, [newer]);
      expect(result.status).toBe('committed');
      if (result.status !== 'committed') throw new Error(result.status);
      expect(result.record?.projectResolutions ?? []).toEqual([]);
      expect(result.deadLetters).toEqual([older, newer]);
      expect(await get(db, options.archiveRecordId)).toBeUndefined();
    } finally { db.close(); }
  });

  it('archives retry metadata variants as one proven operation while preserving every original failed copy', async () => {
    const db = await openDb();
    try {
      const older = source(); const laterFailure = structuredClone(older);
      older.action.retryCount = 4;
      laterFailure.failedAt = '2026-12-01T10:06:00Z';
      await seed(db, [older]);
      const result = await archiveResolvedProjectConflictsInDatabase(db, options, input(), () => true, [laterFailure]);
      expect(result.status).toBe('committed');
      if (result.status !== 'committed') throw new Error(result.status);
      const envelope = await decodeFocusConflictArchiveRecord(JSON.parse(JSON.stringify(result.record)), owner);
      expect(envelope?.projectResolutions).toHaveLength(1);
      expect(envelope?.projectResolutions?.[0].item).toEqual(laterFailure);
      expect(envelope?.projectResolutions?.[0].sourceCopies).toEqual([older, laterFailure]);
      expect(result.deadLetters).toEqual([]);
    } finally { db.close(); }
  });

  it('retains a newer alias arriving after an archive while filtering only the original replay', async () => {
    const failed = source();
    const archive = await createProjectConflictResolutionArchive(failed, projectConflictResolutionEvidence(input())!);
    const envelope: FocusConflictArchiveRecord = { id: options.archiveRecordId, ownerUserId: owner,
      kind: 'focus-conflict-archive', schemaVersion: 1, archives: [], projectResolutions: [archive] };
    const newer = structuredClone(failed);
    newer.action.localCommittedAt = Date.parse('2026-12-01T10:20:00Z');
    expect(filterArchivedFocusDeadLetters([failed, newer], envelope)).toEqual([newer]);
    expect(filterArchivedFocusActions([failed.action, newer.action], envelope)).toEqual([newer.action]);
  });

  it('does not let one proven copy swallow an identity collision with another operation or payload', async () => {
    const db = await openDb();
    try {
      const failed = source(); const other = structuredClone(failed);
      other.action.operationId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      await seed(db, [failed]);
      const result = await archiveResolvedProjectConflictsInDatabase(db, options, input(), () => true, [other]);
      expect(result.status).toBe('committed');
      if (result.status !== 'committed') throw new Error(result.status);
      expect(result.record?.projectResolutions ?? []).toEqual([]);
      expect(result.deadLetters).toEqual([failed, other]);
    } finally { db.close(); }
  });

  it('verifies the archived payload and resolution evidence digest after export/import', async () => {
    const evidence = projectConflictResolutionEvidence(input())!;
    const archive = await createProjectConflictResolutionArchive(source(), evidence);
    const envelope = { id: options.archiveRecordId, ownerUserId: owner, kind: 'focus-conflict-archive',
      schemaVersion: 1, archives: [], projectResolutions: [archive] };
    const changed = structuredClone(envelope);
    changed.projectResolutions[0].resolutionEvidence.payloadDigest = 'tampered-resolution';
    await expect(decodeFocusConflictArchiveRecord(changed, owner)).rejects.toThrow('project resolution archive digest');
    expect(mergeProjectConflictResolutionArchives([archive], [])).toEqual([archive]);
    expect(mergeProjectConflictResolutionArchives([], [archive])).toEqual([archive]);
    expect(() => mergeProjectConflictResolutionArchives([archive], [{ ...archive, archivedAt: '2026-12-01T11:00:00Z' }]))
      .toThrow('identity conflict');
    const changedIntent = source();
    (changedIntent.action.payload as { project: Project }).project.name = 'Do not silently discard';
    expect(isResolvedProjectConflictSource(changedIntent, evidence)).toBe(false);
    expect(() => filterArchivedFocusActions([changedIntent.action], envelope as FocusConflictArchiveRecord))
      .toThrow('different payload');
  });
});

describe('resolved project conflict archive validation', () => {
  it('rejects malformed project resolution evidence before it can suppress a dead letter', async () => {
    await expect(decodeFocusConflictArchiveRecord({
      id: 'focus-conflict-archive:owner-a', kind: 'focus-conflict-archive', schemaVersion: 1,
      ownerUserId: 'owner-a', archives: [], projectResolutions: [{}],
    }, 'owner-a')).rejects.toThrow('project resolution');
  });
});



describe('project resolution settlement ordering', () => {
  it('retries completed conflict deletion before removing an already completed queue action', async () => {
    const original = input();
    const settlementInput = { ...original, authFence: 'auth-a', sessionGeneration: 1,
      reservationId: 'reservation-a', resolvedProject: structuredClone(initial) };
    const clear = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const remove = vi.fn(async () => ({ status: 'committed' as const }));
    let state: 'effects-applied' | 'complete' = 'effects-applied';
    const controller = new ProjectOperationConflictRetrySettlementController({
      isFenceCurrent: () => true,
      reserveConflictLocalHandoff: async () => ({ status: 'committed', reservationId: 'reservation-a' }),
      transitionActionLocalHandoff: async transition => {
        if (transition.nextState === 'complete') state = 'complete';
        const action = source().action;
        return { status: 'committed', action: { ...action, localHandoff: {
          kind: 'resolved-project-conflict', state, ownerUserId: owner, projectId: initial.id,
          actionId: original.actionId, operationId: original.operationId,
          payloadDigest: original.payloadDigest, conflictFingerprint: original.conflictFingerprint,
        } } };
      },
      verifyConflictReservation: async () => ({ status: 'committed' }),
      advanceConflictLocalHandoff: async () => ({ status: 'committed' }),
      persistOwnerSnapshot: vi.fn(async () => true), publishResolvedProject: vi.fn(),
      clearCompletedConflict: clear, removeCompletedAction: remove,
      now: () => '2026-12-03T06:00:00Z',
    });

    await expect(controller.settle(settlementInput)).resolves.toBe('retry');
    expect(remove).not.toHaveBeenCalled();
    await expect(controller.settle(settlementInput)).resolves.toBe('complete');
    expect(clear).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledOnce();
  });

  it('retains the conflict and completed cloud write until historical archive commit can be retried', async () => {
    const settle = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const remove = vi.fn(async () => ({ status: 'committed' as const }));
    const clear = vi.fn(async () => true);
    const advance = vi.fn(async () => ({ status: 'committed' as const }));
    const persist = vi.fn(async () => true);
    let state: 'effects-applied' | 'complete' = 'effects-applied';
    const original = input();
    const settlementInput = { ...original, authFence: 'auth-a', sessionGeneration: 1,
      reservationId: 'reservation-a', resolvedProject: structuredClone(initial) };
    const controller = new ProjectOperationConflictRetrySettlementController({
      isFenceCurrent: () => true,
      reserveConflictLocalHandoff: async () => ({ status: 'committed', reservationId: 'reservation-a' }),
      transitionActionLocalHandoff: async transition => {
        if (transition.nextState === 'complete') state = 'complete';
        const action = source().action;
        return { status: 'committed', action: { ...action, localHandoff: {
          kind: 'resolved-project-conflict', state, ownerUserId: owner, projectId: initial.id,
          actionId: original.actionId, operationId: original.operationId,
          payloadDigest: original.payloadDigest, conflictFingerprint: original.conflictFingerprint,
        } } };
      },
      verifyConflictReservation: async () => ({ status: 'committed' }),
      advanceConflictLocalHandoff: advance, persistOwnerSnapshot: persist,
      publishResolvedProject: vi.fn(), clearCompletedConflict: clear, removeCompletedAction: remove,
      settleResolvedDeadLetters: settle, now: () => '2026-12-01T11:00:00Z',
    });
    await expect(controller.settle(settlementInput)).resolves.toBe('retry');
    expect(advance).not.toHaveBeenCalled(); expect(clear).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    await expect(controller.settle(settlementInput)).resolves.toBe('complete');
    expect(settle).toHaveBeenCalledTimes(2); expect(clear).toHaveBeenCalledOnce(); expect(remove).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
  });
});


describe('resolved project dead-letter storage boundary', () => {
  it.each(['runtime', 'mirror'] as const)('archives a proven source present only in %s while retaining unrelated durable data', async location => {
    localStorage.clear();
    const currentOwner = signal<string | null>(owner);
    const injector = Injector.create({ providers: [ActionQueueStorageService,
      ActionQueueOwnerStorageService, ActionQueueSchedulerService, QueueBackupService,
      { provide: LoggerService, useValue: mockLoggerService },
      { provide: ToastService, useValue: mockToastService },
      { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoaderService },
      { provide: NetworkAwarenessService, useValue: mockNetworkAwarenessService },
      { provide: AuthService, useValue: { currentUserId: currentOwner } },
    ] });
    const storage = runInInjectionContext(injector, () => injector.get(ActionQueueStorageService));
    const backup = injector.get(QueueBackupService); storage.init(createMockContext());
    try {
      const failed = source(); const unrelated = source();
      unrelated.action.id = 'unrelated-intent'; unrelated.action.entityId = 'other-project';
      unrelated.action.operationId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      await backup.backupDeadLetters([unrelated], owner);
      storage.deadLetterQueue.set(location === 'runtime' ? [failed] : []);
      const key = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`;
      localStorage.setItem(key, JSON.stringify(location === 'mirror' ? [failed] : []));
      await expect(storage.settleResolvedProjectDeadLetters(input(), () => true)).resolves.toBe(true);
      const exported = JSON.parse(await storage.exportPendingActionsWithArchivesAsJson());
      expect(exported.focusConflictArchives?.projectResolutions?.[0].item).toEqual(failed);
      expect(exported.deadLetterQueue).toHaveLength(1);
      expect(exported.deadLetterQueue[0]).toMatchObject(unrelated);
      expect(storage.deadLetterQueue()).toEqual([unrelated]);
      expect(await backup.restoreDeadLetters(owner)).toEqual([unrelated]);
    } finally { storage.reset(); }
  });

  it('holds manual retry while the same owner project resolution archive is being sealed', async () => {
    const currentOwner = signal<string | null>(owner);
    const injector = Injector.create({ providers: [ActionQueueStorageService,
      ActionQueueOwnerStorageService, ActionQueueSchedulerService, QueueBackupService,
      { provide: LoggerService, useValue: mockLoggerService },
      { provide: ToastService, useValue: mockToastService },
      { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoaderService },
      { provide: NetworkAwarenessService, useValue: mockNetworkAwarenessService },
      { provide: AuthService, useValue: { currentUserId: currentOwner } },
    ] });
    const storage = runInInjectionContext(injector, () => injector.get(ActionQueueStorageService));
    const backup = injector.get(QueueBackupService); const context = createMockContext(); storage.init(context);
    const failed = source(); storage.deadLetterQueue.set([failed]); storage.deadLetterSize.set(1);
    await backup.backupDeadLetters([failed], owner);
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const hashingStarted = new Promise<void>(resolve => { entered = resolve; });
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    const hashing = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      entered(); await gate; return originalDigest(...args);
    });
    const settlement = storage.settleResolvedProjectDeadLetters(input(), () => true);
    let retried: boolean | undefined; let settled: boolean | undefined;
    try {
      await hashingStarted;
      retried = await storage.retryDeadLetter(failed.action.id);
    } finally {
      release(); hashing.mockRestore();
      try { settled = await settlement; } finally { storage.reset(); }
    }
    expect(retried).toBe(false);
    expect(context.pendingActions()).toEqual([]);
    expect(settled).toBe(true);
  });

  it('removes only the proven failed source from durable/runtime/mirror state and exports its restorable archive', async () => {
    localStorage.clear();
    const currentOwner = signal<string | null>(owner);
    const injector = Injector.create({ providers: [ActionQueueStorageService,
      ActionQueueOwnerStorageService, ActionQueueSchedulerService, QueueBackupService,
      { provide: LoggerService, useValue: mockLoggerService },
      { provide: ToastService, useValue: mockToastService },
      { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoaderService },
      { provide: NetworkAwarenessService, useValue: mockNetworkAwarenessService },
      { provide: AuthService, useValue: { currentUserId: currentOwner } },
    ] });
    const storage = runInInjectionContext(injector, () => injector.get(ActionQueueStorageService));
    const backup = injector.get(QueueBackupService); storage.init(createMockContext());
    try {
      const failed = source(); const newer = source();
      newer.action.id = 'newer-intent'; newer.action.operationId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      newer.action.timestamp = Date.parse('2026-12-01T10:20:00Z');
      const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`;
      storage.deadLetterQueue.set([failed, newer]); storage.deadLetterSize.set(2);
      localStorage.setItem(mirrorKey, JSON.stringify([failed, newer]));
      expect(await backup.backupDeadLetters([failed, newer], owner)).toBe(true);
      await expect(storage.settleResolvedProjectDeadLetters(input(), () => true)).resolves.toBe(true);
      expect(storage.deadLetterQueue()).toEqual([newer]); expect(storage.deadLetterSize()).toBe(1);
      expect(JSON.parse(localStorage.getItem(mirrorKey)!)).toEqual([newer]);
      const exported = JSON.parse(await storage.exportPendingActionsWithArchivesAsJson());
      const archive = exported.focusConflictArchives as FocusConflictArchiveRecord;
      expect(archive.projectResolutions?.[0].item).toEqual(failed);
      expect(exported.deadLetterQueue).toEqual([newer]);
      // A delayed pre-resolution writer cannot resurrect the archived failed intention.
      expect(await backup.backupDeadLetters([failed, newer], owner)).toBe(true);
      expect(await backup.restoreDeadLetters(owner)).toEqual([newer]);
      const legacyArchive = { id: options.archiveRecordId, kind: 'focus-conflict-archive',
        schemaVersion: 1, ownerUserId: owner, archives: [] };
      await applyFocusConflictArchiveBackup(owner, legacyArchive, [], async () => {});
      expect((await readFocusConflictArchiveBackupRecord(owner))?.projectResolutions).toHaveLength(1);
      // A fresh database restores the inspect-only archive and retains unrelated active failure.
      await resetQueueBackupDatabase(); localStorage.clear();
      await applyFocusConflictArchiveBackup(owner, JSON.parse(JSON.stringify(archive)), [failed, newer], async () => {});
      const restored = await readFocusArchiveDeadLetterExportSnapshot(owner);
      expect(restored.focusConflictArchives?.projectResolutions?.[0].item).toEqual(failed);
      expect(restored.deadLetters).toHaveLength(1);
      expect(restored.deadLetters[0]).toMatchObject(newer);
    } finally { storage.reset(); }
  });
});
