import { Injector, runInInjectionContext, signal } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../models';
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
import { createMockContext, mockLoggerService, mockNetworkAwarenessService,
  mockToastService } from './action-queue-storage.spec-helpers';
import { localBackupUiRestoreWriterQuiescence as writers } from './local-backup-ui-restore-writer-quiescence.service';
import { createProjectConflictRecordFingerprint } from './conflict-storage.helpers';
import type { DeadLetterItem, EnqueueParams, QueuedAction } from './action-queue.types';
import { ActionQueueEnqueueMutationService } from './action-queue-enqueue-mutation.service';
import { parseActionQueueEscapeExportJson, restoreActionQueueEscapeExportJson } from './action-queue-escape-export.helpers';
import { filterArchivedFocusActions } from './focus-conflict-archive-queue.helpers';
import { createProjectConflictResolutionArchive, type ProjectConflictResolutionEvidence } from './project-conflict-resolution-settlement.helpers';
import type { FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { readFocusConflictArchiveBackupRecord } from './focus-conflict-archive-backup.helpers';


function destroyInjector(injector: Injector): void {
  if ('destroy' in injector && typeof injector.destroy === 'function') injector.destroy();
}

const owner = 'owner-a';
const initial: Project = { id: 'project-a', name: 'Before conflict', description: '',
  createdDate: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T09:01:00Z', tasks: [], connections: [] };
function resolution(): ProjectConflictResolutionEvidence {
  const conflictRecord = { projectId: initial.id, ownerUserId: owner, localProject: structuredClone(initial),
    localVersion: 1, reason: 'version_mismatch' as const, conflictedAt: '2026-12-01T10:10:00Z' };
  return { ownerUserId: owner, projectId: initial.id, actionId: 'resolution-a',
    operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', payloadDigest: 'durable-resolution-payload',
    conflictFingerprint: createProjectConflictRecordFingerprint(conflictRecord), conflictRecord };
}
function failedSource(): DeadLetterItem {
  return { action: { id: 'failed-a', operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    type: 'update', entityType: 'project', entityId: initial.id,
    payload: { project: structuredClone(initial), sourceUserId: owner },
    timestamp: Date.parse('2026-12-01T10:00:00Z'), retryCount: 5, syncState: 'dead_letter',
    lastError: 'SYNC_PROJECT_WRITE_FAILED' }, failedAt: '2026-12-01T10:05:00Z', reason: 'max retries' };
}
function tab() {
  const currentOwner = signal<string | null>(owner);
  const injector = Injector.create({ providers: [ActionQueueStorageService,
    ActionQueueOwnerStorageService, ActionQueueSchedulerService, QueueBackupService,
    { provide: LoggerService, useValue: mockLoggerService }, { provide: ToastService, useValue: mockToastService },
    { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoaderService },
    { provide: NetworkAwarenessService, useValue: mockNetworkAwarenessService },
    { provide: AuthService, useValue: { currentUserId: currentOwner } },
  ] });
  const storage = runInInjectionContext(injector, () => injector.get(ActionQueueStorageService));
  const backup = injector.get(QueueBackupService); const context = createMockContext(); storage.init(context);
  return { storage, backup, context, currentOwner, close: () => { storage.reset(); destroyInjector(injector); } };
}
function realProjectMutation(failed: DeadLetterItem) {
  const previous: QueuedAction = { ...failed.action, retryCount: 0, syncState: 'pending_sync',
    lastError: undefined, errorType: undefined, localCommittedAt: failed.action.timestamp };
  const incoming: EnqueueParams = { type: 'update', entityType: 'project', entityId: initial.id,
    payload: { project: { ...initial, name: 'New actual coalesced intent' }, sourceUserId: owner } };
  const injector = Injector.create({ providers: [ActionQueueEnqueueMutationService,
    { provide: LoggerService, useValue: mockLoggerService }, { provide: ToastService, useValue: mockToastService }] });
  try {
    const enqueue = runInInjectionContext(injector, () => injector.get(ActionQueueEnqueueMutationService));
    const generated = enqueue.createQueuedAction(incoming);
    return { generated, changed: enqueue.buildCurrentOwnerEnqueueMutation([previous], incoming, generated).nextQueue[0] };
  } finally { destroyInjector(injector); }
}

const openedTabs: ReturnType<typeof tab>[] = [];
function openTab() { const value = tab(); openedTabs.push(value); return value; }
async function seed(a: ReturnType<typeof tab>, b: ReturnType<typeof tab>, failed: DeadLetterItem) {
  for (const instance of [a, b]) {
    instance.storage.deadLetterQueue.set([structuredClone(failed)]); instance.storage.deadLetterSize.set(1);
  }
  await a.backup.backupDeadLetters([failed], owner);
  localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`, JSON.stringify([failed]));
}
const run = <T>(operation: () => Promise<T>) => writers.runAsync(owner, 'action-queue', operation);
beforeEach(() => { localStorage.clear(); vi.stubGlobal('indexedDB', new IDBFactory()); });
afterEach(() => { vi.restoreAllMocks(); for (const instance of openedTabs.splice(0)) instance.close(); vi.unstubAllGlobals(); });
async function archiveRecord(failed: DeadLetterItem): Promise<FocusConflictArchiveRecord> {
  return { id: `focus-conflict-archive:${owner}`, ownerUserId: owner, kind: 'focus-conflict-archive',
    schemaVersion: 1, archives: [], projectResolutions: [await createProjectConflictResolutionArchive(failed, resolution())] };
}
function enqueueArchive(db: IDBDatabase, transaction: IDBDatabase['transaction'], record: FocusConflictArchiveRecord): void {
  const tx = transaction.call(db, ['queue-backup'], 'readwrite'), store = tx.objectStore('queue-backup');
  store.put(record);
  store.put({ id: `dead-letter-backup:${owner}`, ownerUserId: owner, deadLetters: [], savedAt: new Date().toISOString() });
}


describe('owner-scoped archived project deadletter retry across instances', () => {
  it('refuses a stale original after another instance archives it and retains exportable evidence', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    expect(await run(() => a.storage.settleResolvedProjectDeadLetters(resolution(), () => true))).toBe(true);
    expect(b.storage.deadLetterQueue()).toHaveLength(1);
    expect(await run(() => b.storage.retryDeadLetter(failed.action.id))).toBe(false);
    expect(b.context.pendingActions()).toEqual([]);
    expect(await b.backup.restoreQueue(owner) ?? []).toEqual([]);
    expect(b.storage.deadLetterQueue()).toEqual([]);
    expect(b.storage.deadLetterSize()).toBe(0);
    const exported = JSON.parse(await b.storage.exportPendingActionsWithArchivesAsJson());
    expect(exported.focusConflictArchives.projectResolutions).toHaveLength(1);
    expect(exported.focusConflictArchives.projectResolutions[0].item.action.id).toBe(failed.action.id);
    expect(exported.focusConflictArchives.projectResolutions[0].item.action.operationId).toBe(failed.action.operationId);
  });

  it('exports owner-safe review separately and leaves unknown/global raw only in device recovery scope', async () => {
    const b = openTab();
    const ownerRaw = JSON.stringify([{
      action: { id: 'review-owner', operationId: 'review-owner-op', type: 'update', entityType: 'task', entityId: 'task-owner', payload: { task: { id: 'task-owner', content: 'owner review' } }, timestamp: 1, retryCount: 0 },
      source: 'legacy-global-queue', capturedAt: '2026-12-07T00:00:00.000Z', ownerUserId: owner,
    }]);
    const foreignRaw = JSON.stringify([{
      action: { id: 'review-foreign', operationId: 'review-foreign-op', type: 'update', entityType: 'task', entityId: 'task-foreign', payload: { task: { id: 'task-foreign', content: 'foreign secret' } }, timestamp: 1, retryCount: 0 },
      source: 'legacy-global-queue', capturedAt: '2026-12-07T00:00:00.000Z', ownerUserId: 'owner-b',
    }]);
    localStorage.setItem('nanoflow.action-queue.legacy-review.' + owner, ownerRaw);
    localStorage.setItem('nanoflow.action-queue.legacy-review.owner-b', foreignRaw);
    localStorage.setItem('nanoflow.action-queue.legacy-review.__legacy_unknown__', '{damaged-unknown');

    const json = await b.storage.exportPendingActionsWithArchivesAsJson();
    const exported = JSON.parse(json);

    expect(exported.legacyActionReview).toMatchObject({ scope: 'owner', ownerUserId: owner, coverage: 'blocked' });
    expect(exported.legacyActionReview.snapshots[0].rawValue).toBe(ownerRaw);
    expect(exported.legacyActionReviewDeviceRecovery).toMatchObject({ scope: 'inspect-only-device' });
    expect(exported.legacyActionReviewDeviceRecovery.snapshots[0].rawValue).toBe('{damaged-unknown');
    expect(exported.legacyActionReviewCoverage).toBe('incomplete');
    expect(json).not.toContain('foreign secret');
    expect(json).not.toContain('owner-b');
    expect(() => parseActionQueueEscapeExportJson(json, owner)).not.toThrow();
    expect(() => parseActionQueueEscapeExportJson(json, 'owner-b')).toThrow(/owner/i);
  });
  it('rechecks an archive committed after preparation before the pending write in the same transaction', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    const record = await archiveRecord(failed), transaction = IDBDatabase.prototype.transaction;
    let injected = false;
    const capture = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase, stores: string | Iterable<string>, mode?: IDBTransactionMode, options?: IDBTransactionOptions,
    ) {
      if (!injected && mode === 'readwrite') { injected = true; enqueueArchive(this, transaction, record); }
      return transaction.call(this, stores, mode, options);
    });
    try {
      expect(await run(() => b.storage.retryDeadLetter(failed.action.id))).toBe(false);
      expect(injected).toBe(true);
      expect(await b.backup.restoreQueue(owner) ?? []).toEqual([]);
      expect(b.context.pendingActions()).toEqual([]);
      expect(b.storage.deadLetterQueue()).toEqual([]);
      expect((await readFocusConflictArchiveBackupRecord(owner))?.projectResolutions).toHaveLength(1);
    } finally { capture.mockRestore(); }
  });

  it('keeps resolution retryable if another instance commits its retry first', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    const transaction = IDBDatabase.prototype.transaction;
    let settlement: Promise<boolean> | undefined;
    const capture = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase, stores: string | Iterable<string>, mode?: IDBTransactionMode, options?: IDBTransactionOptions,
    ) {
      const tx = transaction.call(this, stores, mode, options);
      if (!settlement && mode === 'readwrite') {
        // Begin the real other-instance archive while this retry transaction is queued.
        settlement = run(() => a.storage.settleResolvedProjectDeadLetters(resolution(), () => true));
      }
      return tx;
    });
    try {
      expect(await run(() => b.storage.retryDeadLetter(failed.action.id))).toBe(true);
      expect(await settlement).toBe(false);
      expect((await b.backup.restoreQueue(owner))?.map(action => action.id)).toEqual([failed.action.id]);
      expect(a.storage.deadLetterQueue()[0].action.operationId).toBe(failed.action.operationId);
      expect(await readFocusConflictArchiveBackupRecord(owner)).toBeNull();
    } finally { capture.mockRestore(); await settlement; }
  });

  it('removes only proven stale copies while retaining newer aliases and unrelated pending and failed intent', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    expect(await run(() => a.storage.settleResolvedProjectDeadLetters(resolution(), () => true))).toBe(true);
    const newer = structuredClone(failed); newer.action.localCommittedAt = Date.parse('2026-12-01T11:00:00Z');
    const other = structuredClone(failed); other.action.id = 'unrelated';
    other.action.operationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    b.storage.deadLetterQueue.set([failed, newer, other]); b.storage.deadLetterSize.set(3);
    await b.backup.backupQueue([newer.action, other.action], owner);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`, JSON.stringify([failed, newer, other]));
    expect(await run(() => b.storage.retryDeadLetter(failed.action.id))).toBe(false);
    expect(b.storage.deadLetterQueue()).toEqual([newer, other]);
    expect(b.context.pendingActions()).toEqual([newer.action, other.action]);
    expect(await b.backup.restoreQueue(owner)).toEqual([newer.action, other.action]);
    expect(JSON.parse(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`)!)).toEqual([newer, other]);
  });

  it('retains changed payload aliases rather than treating archive identity as permission to discard intent', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    expect(await run(() => a.storage.settleResolvedProjectDeadLetters(resolution(), () => true))).toBe(true);
    const changed = structuredClone(failed);
    changed.action.payload = { project: { ...initial, name: 'New local intent' }, sourceUserId: owner };
    await b.backup.backupQueue([changed.action], owner);
    b.storage.deadLetterQueue.set([failed, changed]);
    expect(await run(() => b.storage.retryDeadLetter(failed.action.id))).toBe(false);
    expect(await b.backup.restoreQueue(owner)).toEqual([changed.action]);
    expect(b.storage.deadLetterQueue()).toEqual([changed]);
  });

  it('does not replace a newer same-identity pending action when no archive proves the old failure resolved', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    const newer = { ...failed.action, localCommittedAt: Date.parse('2026-12-01T11:00:00Z'), syncState: 'pending_sync' as const };
    await b.backup.backupQueue([newer], owner);
    expect(await run(() => b.storage.retryDeadLetter(failed.action.id))).toBe(false);
    expect(await b.backup.restoreQueue(owner)).toEqual([newer]);
    expect(b.storage.deadLetterQueue()).toEqual([failed]);
  });

  it('keeps original evidence and avoids localStorage fallback when the archive cannot be verified', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    const record = await archiveRecord(failed); record.projectResolutions![0].itemDigest = `sha256:${'0'.repeat(64)}`;
    const open = indexedDB.open('nanoflow-queue-backup');
    await new Promise<void>((resolve, reject) => {
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('queue-backup', 'readwrite'); tx.objectStore('queue-backup').put(record);
        tx.oncomplete = () => { open.result.close(); resolve(); }; tx.onabort = () => reject(tx.error);
      };
    });
    expect(await run(() => b.storage.retryDeadLetter(failed.action.id))).toBe(false);
    expect(b.storage.deadLetterQueue()).toEqual([failed]);
    expect(b.context.pendingActions()).toEqual([]);
    expect(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${owner}`)).toBeNull();
    expect(await b.backup.restoreDeadLetters(owner)).toEqual([failed]);
  });

  it('does not publish an old owner archive refresh after owner changes during digest verification', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    expect(await run(() => a.storage.settleResolvedProjectDeadLetters(resolution(), () => true))).toBe(true);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const hashing = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      entered(); await gate; return digest(...args);
    });
    const retry = run(() => b.storage.retryDeadLetter(failed.action.id));
    try {
      await started; b.currentOwner.set('owner-b');
      const current = structuredClone(failed); current.action.id = 'owner-b-action';
      b.storage.deadLetterQueue.set([current]); b.storage.deadLetterSize.set(1);
      release(); hashing.mockRestore();
      expect(await retry).toBe(false);
      expect(b.storage.deadLetterQueue()).toEqual([current]);
      expect(b.context.pendingActions()).toEqual([]);
      expect(localStorage.getItem(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.owner-b`)).toBeNull();
    } finally { release(); hashing.mockRestore(); await retry; }
  });

  it('exports both intents inspect-only when the real coalescer changes payload while preserving the archived alias', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    const originalPending: QueuedAction = { ...failed.action, retryCount: 0, syncState: 'pending_sync',
      lastError: undefined, errorType: undefined, localCommittedAt: failed.action.timestamp };
    const incoming: EnqueueParams = { type: 'update', entityType: 'project', entityId: initial.id,
      payload: { project: { ...initial, name: 'New actual coalesced intent' }, sourceUserId: owner } };
    const injector = Injector.create({ providers: [ActionQueueEnqueueMutationService,
      { provide: LoggerService, useValue: mockLoggerService }, { provide: ToastService, useValue: mockToastService }] });
    try {
      const enqueue = runInInjectionContext(injector, () => injector.get(ActionQueueEnqueueMutationService));
      const mutation = enqueue.buildCurrentOwnerEnqueueMutation([originalPending], incoming, enqueue.createQueuedAction(incoming));
      const changed = mutation.nextQueue[0];
      expect(changed).toMatchObject({ id: failed.action.id, operationId: failed.action.operationId,
        timestamp: failed.action.timestamp, localCommittedAt: failed.action.timestamp });
      expect(changed.payload).not.toEqual(failed.action.payload);
      expect(await run(() => a.storage.settleResolvedProjectDeadLetters(resolution(), () => true))).toBe(true);
      b.context.pendingActions.set(mutation.nextQueue);
      const json = await b.storage.exportPendingActionsWithArchivesAsJson(), exported = JSON.parse(json);
      expect(exported.pendingActions).toEqual(JSON.parse(JSON.stringify(mutation.nextQueue)));
      expect(exported.focusConflictArchives.projectResolutions[0].item.action).toEqual(failed.action);
      expect(exported.metadata.restorePolicy).toBe('inspect-only');
      expect(exported.archiveIdentityConflict.reason).toBe('archive-identity-conflict');
      expect(() => parseActionQueueEscapeExportJson(json, owner)).toThrow(/inspect-only/i);
      const write = vi.spyOn(b.backup, 'updateQueueStrictly');
      await expect(restoreActionQueueEscapeExportJson(json, owner, b.backup)).rejects.toThrow(/inspect-only/i);
      expect(write).not.toHaveBeenCalled();
      const archive = await readFocusConflictArchiveBackupRecord(owner);
      expect(() => filterArchivedFocusActions([changed], archive)).toThrow(/different payload/);
      expect(b.context.pendingActions()).toEqual(mutation.nextQueue);
    } finally { destroyInjector(injector); }
  });

  it('keeps raw pending evidence if only the deadletter archive filter encounters a changed alias', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    expect(await run(() => a.storage.settleResolvedProjectDeadLetters(resolution(), () => true))).toBe(true);
    const pending: QueuedAction = { ...failed.action, retryCount: 0, syncState: 'pending_sync' };
    const changed = structuredClone(failed);
    changed.action.payload = { project: { ...initial, name: 'Retained changed failed intent' }, sourceUserId: owner };
    b.context.pendingActions.set([pending]); b.storage.deadLetterQueue.set([changed]);
    const exported = JSON.parse(await b.storage.exportPendingActionsWithArchivesAsJson());
    expect(exported.pendingActions).toEqual([pending]);
    expect(exported.deadLetterQueue).toEqual([changed]);
    expect(exported.focusConflictArchives.projectResolutions[0].item).toEqual(failed);
    expect(exported.metadata.restorePolicy).toBe('inspect-only');
    expect(exported.archiveIdentityConflict).toMatchObject({ reason: 'archive-identity-conflict',
      pendingActionIds: [pending.id], deadLetterActionIds: [changed.action.id] });
    expect(b.context.pendingActions()).toEqual([pending]);
    expect(b.storage.deadLetterQueue()).toEqual([changed]);
  });

  it('refuses a real coalesced alias identity conflict without publishing pending or losing inspectable evidence', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    const { changed, generated } = realProjectMutation(failed);
    expect(changed).toMatchObject({ id: failed.action.id, operationId: failed.action.operationId,
      timestamp: failed.action.timestamp, localCommittedAt: failed.action.timestamp });
    expect(changed.payload).not.toEqual(failed.action.payload);
    expect(await run(() => a.storage.settleResolvedProjectDeadLetters(resolution(), () => true))).toBe(true);
    const changedFailure: DeadLetterItem = { ...failed, action: { ...changed, retryCount: 5, syncState: 'dead_letter' } };
    b.storage.deadLetterQueue.set([changedFailure]); b.storage.deadLetterSize.set(1);
    b.context.pendingActions.set([generated]); b.context.queueSize.set(1);
    const mirrorKey = `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`;
    const mirror = JSON.stringify([changedFailure]); localStorage.setItem(mirrorKey, mirror);
    expect(await run(() => b.storage.retryDeadLetter(changedFailure.action.id))).toBe(false);
    expect(await b.backup.restoreQueue(owner) ?? []).toEqual([]);
    expect(b.context.pendingActions()).toEqual([generated]);
    expect(b.storage.deadLetterQueue()).toEqual([changedFailure]);
    expect(localStorage.getItem(mirrorKey)).toBe(mirror);
    const exported = JSON.parse(await b.storage.exportPendingActionsWithArchivesAsJson());
    expect(exported.metadata.restorePolicy).toBe('inspect-only');
    expect(exported.pendingActions).toEqual(JSON.parse(JSON.stringify([generated])));
    expect(exported.deadLetterQueue).toEqual(JSON.parse(JSON.stringify([changedFailure])));
    expect(exported.focusConflictArchives.projectResolutions[0].item).toEqual(failed);
    expect(() => filterArchivedFocusActions([changed], exported.focusConflictArchives)).toThrow(/different payload/);
  });

  it('still retries a real newly generated operation after archiving a different original', async () => {
    const a = openTab(), b = openTab(), failed = failedSource(); await seed(a, b, failed);
    const { generated } = realProjectMutation(failed);
    expect(generated.id).not.toBe(failed.action.id);
    expect(generated.operationId).not.toBe(failed.action.operationId);
    expect(await run(() => a.storage.settleResolvedProjectDeadLetters(resolution(), () => true))).toBe(true);
    const newFailure: DeadLetterItem = { ...failed, action: { ...generated, retryCount: 5, syncState: 'dead_letter' } };
    b.storage.deadLetterQueue.set([newFailure]); b.storage.deadLetterSize.set(1);
    expect(await run(() => b.storage.retryDeadLetter(newFailure.action.id))).toBe(true);
    const pending = await b.backup.restoreQueue(owner) ?? [];
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ id: generated.id, operationId: generated.operationId, payload: generated.payload });
    expect(b.storage.deadLetterQueue()).toEqual([]);
    expect(filterArchivedFocusActions(pending, await readFocusConflictArchiveBackupRecord(owner))).toEqual(pending);
  });

  it('retries one exact duplicate dead letter and coalesces its stored copies', async () => {
    const b = openTab();
    const failed = failedSource();
    const raw = [structuredClone(failed), structuredClone(failed)];
    b.storage.deadLetterQueue.set(structuredClone(raw));
    b.storage.deadLetterSize.set(raw.length);
    localStorage.setItem(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${owner}`, JSON.stringify(raw));
    await b.backup.backupDeadLetters(raw, owner);

    expect(await run(() => b.storage.retryDeadLetter(failed.action.id, failed))).toBe(true);

    const pending = await b.backup.restoreQueue(owner) ?? [];
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: failed.action.id,
      operationId: failed.action.operationId,
      payload: failed.action.payload,
    });
    expect(b.storage.deadLetterQueue()).toEqual([]);
  });

});
