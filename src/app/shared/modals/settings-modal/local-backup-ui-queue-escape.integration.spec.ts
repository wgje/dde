import { Injector, runInInjectionContext, signal } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as evidenceStore from './local-backup-queue-escape-evidence';
import { getSyncReplayReconciliationRetryDelay } from '../../../../utils/sync-replay-reconciliation-error';
import { createMockDestroyRef } from '../../../../test-setup.mocks';
import { LocalBackupUIService } from './local-backup-ui.service';
import { LocalBackupService } from '../../../../services/local-backup.service';
import { ImportService } from '../../../../services/import.service';
import { LoggerService } from '../../../../services/logger.service';
import { AuthService } from '../../../../services/auth.service';
import { UserSessionService } from '../../../../services/user-session.service';
import { QueueBackupService } from '../../../../services/queue-backup.service';
import { ActionQueueService } from '../../../../services/action-queue.service';
import { ActionQueueEnqueueMutationService } from '../../../../services/action-queue-enqueue-mutation.service';
import { ActionQueueSyncWriterLeaseService } from '../../../../services/action-queue-sync-writer-lease.service';
import { ActionQueueViewStateService } from '../../../../services/action-queue-view-state.service';
import { ActionQueueStorageService } from '../../../../services/action-queue-storage.service';
import { ActionQueueOwnerStorageService } from '../../../../services/action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from '../../../../services/action-queue-scheduler.service';
import { BackupDataSafetyMetadataRestoreService } from '../../../../services/backup-data-safety-metadata-restore.service';
import { DisasterBackupService } from '../../../../services/disaster-backup.service';
import { AttachmentRestoreHoldService } from '../../../../services/attachment-restore-hold.service';
import { AttachmentRestoreHoldRegistryService } from '../../../../services/attachment-restore-hold-registry.service';
import { LocalBackupUiRestoreTransactionService } from '../../../../services/local-backup-ui-restore-transaction.service';
import { LocalBackupUiRestoreStageService } from '../../../../services/local-backup-ui-restore-stage.service';
import { createActionQueueServiceTestInjector, resetActionQueueServiceMocks } from '../../../../services/action-queue-service-test-harness.spec-helpers';
import { buildActionQueueEscapeExportJson } from '../../../../services/action-queue-escape-export.helpers';
import type { PreferencePayload, QueuedAction } from '../../../../services/action-queue.types';
import { localBackupUiRestoreWriterQuiescence, type PreparedLocalBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';

describe('existing local file entry restores a queue escape envelope', () => {
  const leases: PreparedLocalBackupUiRestoreWriterQuiescence[] = [];
  const prepare = localBackupUiRestoreWriterQuiescence.prepare.bind(localBackupUiRestoreWriterQuiescence);
  const owner = signal<string | null>('90c00300-0000-4000-8000-000000000001');
  const queues: Array<{ queue: ActionQueueService; destroy: () => void }> = [];
  const importService = { validateFile: vi.fn(async () => ({ valid: false, error: 'project backup required' })),
    generatePreview: vi.fn(), executeImport: vi.fn() };
  function action(id = crypto.randomUUID()): QueuedAction {
    return { id, operationId: crypto.randomUUID(), type: 'update', entityType: 'preference', entityId: owner()!,
      payload: { userId: owner()!, sourceUserId: owner()!, preferences: { theme: 'default' }, baseUpdatedAt: null },
      timestamp: Date.now(), localCommittedAt: Date.now(), syncState: 'retry_scheduled', retryCount: 7, errorType: 'deferred' };
  }
  function source(pending: QueuedAction[], frozenState = true) {
    return buildActionQueueEscapeExportJson({ ownerUserId: owner()!, pendingActions: pending,
      deadLetterQueue: [{ action: { ...action(), syncState: 'dead_letter' }, failedAt: new Date().toISOString(), reason: 'retain exact evidence' }],
      frozenState, freezeReason: frozenState ? 'storage_failure' : null, focusConflictArchiveStatus: 'unavailable' });
  }
  function file(json: string): File {
    const value = new File([json], 'nanoflow-pending-sync-synthetic.json', { type: 'application/json' });
    Object.defineProperty(value, 'arrayBuffer', { value: async () => new TextEncoder().encode(json).buffer });
    return value;
  }
  function harness() {
    const destroy = createMockDestroyRef();
    const parent = createActionQueueServiceTestInjector(owner, destroy.destroyRef);
    const injector = Injector.create({ parent, providers: [LocalBackupUIService, ActionQueueService,
      ActionQueueEnqueueMutationService, ActionQueueSyncWriterLeaseService, ActionQueueViewStateService,
      ActionQueueStorageService, ActionQueueOwnerStorageService, ActionQueueSchedulerService, QueueBackupService,
      { provide: AuthService, useValue: { currentUserId: owner, captureAuthIdentityFence: () => 'fence:' + owner() } },
      { provide: UserSessionService, useValue: { getCurrentSessionGeneration: () => 1,
        isSessionContextCurrent: (_generation: number, userId: string) => userId === owner() } },
      { provide: LoggerService, useValue: { error: vi.fn(), info: vi.fn(), debug: vi.fn(),
        category: () => ({ error: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn() }) } },
      { provide: LocalBackupService, useValue: {} }, { provide: ImportService, useValue: importService },
      { provide: BackupDataSafetyMetadataRestoreService, useValue: { preview: vi.fn(), restore: vi.fn() } },
      { provide: DisasterBackupService, useValue: { buildLocalBlob: vi.fn() } },
      { provide: AttachmentRestoreHoldService, useValue: { acquireBatchedRun: vi.fn(async () => ({ kind: 'not-required' as const })) } },
      { provide: AttachmentRestoreHoldRegistryService, useValue: { begin: vi.fn(), recordAcquire: vi.fn(),
        markRestoreRunning: vi.fn(), recordRestoreOutcome: vi.fn() } },
      { provide: LocalBackupUiRestoreTransactionService, useValue: { prepare: vi.fn() } },
      { provide: LocalBackupUiRestoreStageService, useValue: { createOperations: vi.fn() } },
    ] });
    const queue = runInInjectionContext(injector, () => injector.get(ActionQueueService));
    queues.push({ queue, destroy: destroy.destroy });
    return { ui: injector.get(LocalBackupUIService), queue, backup: injector.get(QueueBackupService) };
  }
  beforeEach(() => {
    localStorage.clear(); vi.stubGlobal('indexedDB', new IDBFactory()); resetActionQueueServiceMocks();
    owner.set('90c00300-0000-4000-8000-000000000001'); vi.clearAllMocks();
    vi.spyOn(localBackupUiRestoreWriterQuiescence, 'prepare').mockImplementation(async id => { const lease = await prepare(id); leases.push(lease); return lease; });
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });
  afterEach(async () => {
    for (const lease of leases.splice(0)) await lease.abortBeforeMutation().catch(() => undefined);
    for (const entry of queues.splice(0)) { entry.queue.reset(); entry.destroy(); }
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  it('reaches preview and confirmed durable/runtime readback without project import or processor execution', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const existing = action(); await h.backup.backupQueue([existing], owner()!);
    await h.queue.reloadFromStorageForCurrentOwner();
    h.queue.storage.isOnline = true;
    h.queue.storage.queueFrozen.set(true); h.queue.storage.queueFreezeReason.set('storage_failure');
    const requests = vi.spyOn(h.queue.storage, 'requestQueueProcessing');
    const stopAutomaticCallbacks = vi.spyOn(h.queue.storage, 'removeNetworkListeners');
    const incoming = action(); const json = source([incoming]); const process = vi.fn(async () => true);
    h.queue.registerProcessor('preference:update', process);
    await h.ui.loadRestorePreviewFromFile(file(json), []);
    expect(h.ui.restoreStep()).toBe('preview');
    expect(importService.validateFile).not.toHaveBeenCalled();
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep(), h.ui.restoreError()).toBe('done');
    const durable = await h.backup.restoreQueue(owner()!);
    expect(durable).toEqual([existing, { ...incoming, syncState: 'held' }]);
    expect(h.queue.pendingActions()).toEqual(durable);
    expect(process).not.toHaveBeenCalled();
    expect(requests).not.toHaveBeenCalled();
    expect(stopAutomaticCallbacks).toHaveBeenCalled();
    expect(h.queue.getCurrentOwnerStorageLoadState()).toBe('loaded');
    expect(h.queue.storage.queueFrozen()).toBe(true);
    expect(h.ui.queueEscapeEvidence()?.sourceJson).toBe(json);
    expect((await evidenceStore.readLatestQueueEscapeEvidence(owner()!))?.sourceJson).toBe(json);
    expect(importService.executeImport).not.toHaveBeenCalled();
  });
  it('keeps later bound metadata, rejects a same-operation payload collision, and never remaps IDs', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const current = action(); await h.backup.backupQueue([current], owner()!);
    const waiting = Object.assign(structuredClone(current), { syncReplayReconciliationRetry: {
      version: 1, ownerUserId: owner(), operationId: current.operationId, nextAutomaticAttemptAt: Date.now() + 450_000,
    } });
    await h.ui.loadRestorePreviewFromFile(file(source([waiting])), []); await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep(), h.ui.restoreError()).toBe('done');
    const saved = (await h.backup.restoreQueue(owner()!))![0];
    expect(saved.id).toBe(current.id); expect(saved.operationId).toBe(current.operationId);
    expect(getSyncReplayReconciliationRetryDelay(saved, owner()!)).toBeGreaterThan(400_000);
    const before = structuredClone(await h.backup.restoreQueue(owner()!));
    const collision: QueuedAction = { ...waiting, payload: { ...(waiting.payload as PreferencePayload), baseUpdatedAt: '2026-12-01T00:01:00Z' } };
    const collisionJson = source([collision]);
    await h.ui.loadRestorePreviewFromFile(file(collisionJson), []); await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error');
    expect(await h.backup.restoreQueue(owner()!)).toEqual(before);
    expect(h.ui.queueEscapeEvidence()?.sourceJson).toBe(collisionJson);
  });
  it('does not borrow a foreign-operation timer when importing a different operation', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const incoming = Object.assign(action(), { syncReplayReconciliationRetry: {
      version: 1, ownerUserId: owner(), operationId: crypto.randomUUID(), nextAutomaticAttemptAt: Date.now() + 450_000,
    } });
    await h.ui.loadRestorePreviewFromFile(file(source([incoming])), []); await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep(), h.ui.restoreError()).toBe('done');
    expect(h.queue.pendingActions()[0]).toEqual({ ...incoming, syncState: 'held' });
    expect(getSyncReplayReconciliationRetryDelay(h.queue.pendingActions()[0], owner()!)).toBe(0);
  });
  it('stops an owner switch between preview and confirmation before any pending write', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    await h.ui.loadRestorePreviewFromFile(file(source([action()])), []);
    const update = vi.spyOn(h.backup, 'updateQueueStrictly');
    owner.set('90c00300-0000-4000-8000-000000000009');
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error'); expect(update).not.toHaveBeenCalled();
    expect(h.ui.queueEscapeEvidence()).toBeNull();
    expect(await h.backup.restoreQueue(owner()!)).toBeNull();
  });
  it('rejects foreign-owner evidence at the actual file entry before preview or writes', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const original = source([action()]); owner.set('90c00300-0000-4000-8000-000000000009');
    const update = vi.spyOn(h.backup, 'updateQueueStrictly');
    await h.ui.loadRestorePreviewFromFile(file(original), []);
    expect(h.ui.restoreStep()).toBe('error'); expect(update).not.toHaveBeenCalled();
    expect(h.ui.queueEscapePreview()).toBeNull();
  });
  it('retains original JSON in memory when evidence persistence fails before the pending transaction', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const json = source([action()]); await h.ui.loadRestorePreviewFromFile(file(json), []);
    vi.spyOn(evidenceStore, 'saveQueueEscapeEvidence').mockRejectedValueOnce(new Error('synthetic evidence quota failure'));
    const update = vi.spyOn(h.backup, 'updateQueueStrictly');
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error'); expect(update).not.toHaveBeenCalled();
    expect(h.ui.queueEscapeEvidence()?.sourceJson).toBe(json);
    expect(await h.backup.restoreQueue(owner()!)).toBeNull();
  });
  it('keeps the old queue and durable raw dead-letter evidence after an aborted transaction', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const original = action(); await h.backup.backupQueue([original], owner()!);
    const json = source([action()]); await h.ui.loadRestorePreviewFromFile(file(json), []);
    vi.spyOn(h.backup, 'updateQueueStrictly').mockResolvedValueOnce({ status: 'storage-failed' });
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error'); expect(await h.backup.restoreQueue(owner()!)).toEqual([original]);
    const evidence = await evidenceStore.readLatestQueueEscapeEvidence(owner()!);
    expect(evidence?.sourceJson).toBe(json); expect(evidence?.outcome).toBe('not-committed');
    expect(JSON.parse(evidence!.sourceJson).deadLetterQueue).toEqual(JSON.parse(json).deadLetterQueue);
  });
  it('holds an ambiguous committed readback without success, publication or cloud activation', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const before = structuredClone(h.queue.pendingActions()); const incoming = action(); const json = source([incoming]);
    await h.ui.loadRestorePreviewFromFile(file(json), []);
    const process = vi.fn(async () => true); h.queue.registerProcessor('preference:update', process);
    const readback = vi.spyOn(h.backup, 'restoreQueueSnapshot').mockResolvedValueOnce(null);
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error'); expect(h.queue.pendingActions()).toEqual(before);
    expect(process).not.toHaveBeenCalled(); readback.mockRestore();
    expect(await h.backup.restoreQueue(owner()!)).toEqual([{ ...incoming, syncState: 'held' }]);
    const evidence = await evidenceStore.readLatestQueueEscapeEvidence(owner()!);
    expect(evidence?.outcome).toBe('uncertain'); expect(evidence?.sourceJson).toBe(json);
  });

  it('does not publish an old-owner import after the owner changes during committed readback', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const oldOwner = owner()!; const incoming = action(); const json = source([incoming]);
    await h.ui.loadRestorePreviewFromFile(file(json), []);
    const actual = h.backup.restoreQueueSnapshot.bind(h.backup);
    vi.spyOn(h.backup, 'restoreQueueSnapshot').mockImplementationOnce(async id => {
      const result = await actual(id); owner.set('90c00300-0000-4000-8000-000000000009'); return result;
    });
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error'); expect(h.ui.queueEscapePreview()).toBeNull();
    expect(h.ui.queueEscapeEvidence()).toBeNull(); expect(h.queue.pendingActions()).toEqual([]);
    expect(await h.backup.restoreQueue(owner()!)).toBeNull();
    expect((await evidenceStore.readLatestQueueEscapeEvidence(oldOwner))?.sourceJson).toBe(json);
  });
  it('does not claim success when the runtime reload cannot verify the imported IDs', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const incoming = action(); const json = source([incoming]);
    await h.ui.loadRestorePreviewFromFile(file(json), []);
    vi.spyOn(h.queue, 'reloadFromStorageForCurrentOwner').mockResolvedValueOnce();
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error'); expect(h.ui.restoreError()).toContain('读回');
    expect(h.queue.pendingActions()).toEqual([]);
    expect(await h.backup.restoreQueue(owner()!)).toEqual([{ ...incoming, syncState: 'held' }]);
    expect((await evidenceStore.readLatestQueueEscapeEvidence(owner()!))?.outcome).toBe('uncertain');
  });

  it('a failed runtime readback cannot thaw a concurrent freeze', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    await h.ui.loadRestorePreviewFromFile(file(source([action()])), []);
    const controller = (h.queue as unknown as { ownerReload: { reloadForRestoreReadback(): Promise<boolean> } }).ownerReload;
    vi.spyOn(controller, 'reloadForRestoreReadback').mockImplementationOnce(async () => {
      h.queue.storage.queueFrozen.set(true); h.queue.storage.queueFreezeReason.set('storage_failure');
      return false;
    });
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error');
    expect(h.queue.storage.queueFrozen()).toBe(true);
    expect(h.queue.storage.queueFreezeReason()).toBe('storage_failure');
  });

  it('successful readback preserves a concurrent freeze raised during staging', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    await h.ui.loadRestorePreviewFromFile(file(source([action()])), []);
    const stage = h.queue.storage.stageCurrentOwnerStorage.bind(h.queue.storage);
    vi.spyOn(h.queue.storage, 'stageCurrentOwnerStorage').mockImplementationOnce(async (...args) => {
      const staged = await stage(...args);
      h.queue.storage.queueFrozen.set(true); h.queue.storage.queueFreezeReason.set('storage_failure');
      return staged;
    });
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep(), h.ui.restoreError()).toBe('done');
    expect(h.queue.storage.queueFrozen()).toBe(true);
    expect(h.queue.storage.queueFreezeReason()).toBe('storage_failure');
  });

  it('a frozen export restored to a clean queue remains durably held with original IDs/payload and re-exportable evidence', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    expect(h.queue.storage.queueFrozen()).toBe(false);
    const incoming = action(); const raw = JSON.parse(source([incoming]));
    raw.focusConflictArchives = { syntheticEvidence: ['retained', 'verbatim'] };
    const json = JSON.stringify(raw, null, 2);
    await h.ui.loadRestorePreviewFromFile(file(json), []); await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep(), h.ui.restoreError()).toBe('done');
    expect(h.ui.restoreResultMsg()).toContain('HOLD');
    expect(h.queue.storage.queueFrozen()).toBe(true);
    expect(h.queue.storage.queueFreezeReason()).toBe('queue_escape_review_required');
    const restored = (await h.backup.restoreQueue(owner()!))![0];
    expect(restored).toEqual({ ...incoming, syncState: 'held' });
    h.ui.cancelRestore(); expect(h.ui.restoreStep()).toBe('idle');
    expect(h.ui.queueEscapeEvidence()?.sourceJson).toBe(json);
    const reopened = harness();
    await reopened.queue.reloadFromStorageForCurrentOwner();
    expect(reopened.queue.pendingActions()[0]).toEqual(restored);
    const retained = await evidenceStore.readLatestQueueEscapeEvidence(owner()!);
    expect(retained?.sourceJson).toBe(json);
    expect(JSON.parse(retained!.sourceJson).deadLetterQueue).toEqual(JSON.parse(json).deadLetterQueue);
    expect(reopened.ui.queueEscapeEvidence()?.sourceJson).toBe(json);
    const download = vi.spyOn(reopened.ui as unknown as { downloadDataSafetyBlob(blob: Blob, filename: string): void },
      'downloadDataSafetyBlob').mockImplementation(() => undefined);
    const NativeBlob = Blob;
    let sourceParts: BlobPart[] | undefined;
    vi.stubGlobal('Blob', class extends NativeBlob {
      constructor(parts: BlobPart[], options?: BlobPropertyBag) { super(parts, options); sourceParts = parts; }
    });
    reopened.ui.downloadQueueEscapeEvidence();
    expect(download).toHaveBeenCalledOnce();
    expect(sourceParts).toEqual([json]);
    expect(download.mock.calls[0][1]).toBe('nanoflow-pending-sync-synthetic.json');
    expect(JSON.parse(String(sourceParts![0])).focusConflictArchives).toEqual(raw.focusConflictArchives);
  });

  it('does not dispatch a clean nonfrozen envelope while preserving its original pending metadata', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const incoming = action(); h.queue.storage.isOnline = true;
    const process = vi.fn(async () => true); h.queue.registerProcessor('preference:update', process);
    const requests = vi.spyOn(h.queue.storage, 'requestQueueProcessing');
    await h.ui.loadRestorePreviewFromFile(file(source([incoming], false)), []); await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep(), h.ui.restoreError()).toBe('done');
    expect(h.queue.pendingActions()).toEqual([incoming]);
    expect(h.queue.storage.queueFrozen()).toBe(false);
    expect(h.queue.getCurrentOwnerStorageLoadState()).toBe('loaded');
    expect(process).not.toHaveBeenCalled(); expect(requests).not.toHaveBeenCalled();
  });


  function goOnline(): void {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
  }

  it('resumes future online processing after verified restore without dispatching on barrier exit', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const incoming = { ...action(), retryCount: 0, errorType: undefined };
    const process = vi.fn(async (_action: QueuedAction) => true); h.queue.registerProcessor('preference:update', process);
    const listeners = vi.spyOn(h.queue.storage, 'setupNetworkListeners');
    await h.ui.loadRestorePreviewFromFile(file(source([incoming], false)), []); await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep(), h.ui.restoreError()).toBe('done');
    expect(process).not.toHaveBeenCalled(); expect(listeners).toHaveBeenCalledOnce();
    expect(h.queue.pendingActions()).toEqual([incoming]);
    goOnline();
    expect(h.queue.storage.isOnline).toBe(true);
    await vi.waitFor(() => expect(process).toHaveBeenCalledOnce());
    expect(process.mock.calls[0][0]).toMatchObject({ id: incoming.id, operationId: incoming.operationId, payload: incoming.payload });
  });

  it('resumes the existing queue after a definitely uncommitted restore safely exits', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const original = { ...action(), retryCount: 0, errorType: undefined };
    await h.backup.backupQueue([original], owner()!); await h.queue.reloadFromStorageForCurrentOwner();
    const process = vi.fn(async (_action: QueuedAction) => true); h.queue.registerProcessor('preference:update', process);
    const incoming = action(); await h.ui.loadRestorePreviewFromFile(file(source([incoming], false)), []);
    vi.spyOn(h.backup, 'updateQueueStrictly').mockResolvedValueOnce({ status: 'storage-failed' });
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error'); expect(process).not.toHaveBeenCalled();
    expect(await h.backup.restoreQueue(owner()!)).toEqual([original]);
    goOnline(); expect(h.queue.storage.isOnline).toBe(true);
    await vi.waitFor(() => expect(process).toHaveBeenCalledOnce());
    expect(process.mock.calls[0][0]).toMatchObject({ id: original.id, operationId: original.operationId, payload: original.payload });
  });

  it('leaves existing listeners working when quiescence preparation fails before mutation', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const original = { ...action(), retryCount: 0, errorType: undefined };
    await h.backup.backupQueue([original], owner()!); await h.queue.reloadFromStorageForCurrentOwner();
    const process = vi.fn(async (_action: QueuedAction) => true); h.queue.registerProcessor('preference:update', process);
    await h.ui.loadRestorePreviewFromFile(file(source([action()], false)), []);
    vi.mocked(localBackupUiRestoreWriterQuiescence.prepare).mockRejectedValueOnce(new Error('synthetic prepare failure'));
    await h.ui.confirmRestore([]); expect(h.ui.restoreStep()).toBe('error');
    expect(process).not.toHaveBeenCalled(); goOnline(); expect(h.queue.storage.isOnline).toBe(true);
    await vi.waitFor(() => expect(process).toHaveBeenCalledOnce());
    expect(process.mock.calls[0][0]).toMatchObject({ id: original.id, operationId: original.operationId, payload: original.payload });
  });

  it('keeps an uncertain committed restore paused when a later online event arrives', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const incoming = { ...action(), retryCount: 0, errorType: undefined };
    const process = vi.fn(async (_action: QueuedAction) => true); h.queue.registerProcessor('preference:update', process);
    const listeners = vi.spyOn(h.queue.storage, 'setupNetworkListeners');
    await h.ui.loadRestorePreviewFromFile(file(source([incoming], false)), []);
    vi.spyOn(h.backup, 'restoreQueueSnapshot').mockResolvedValueOnce(null);
    await h.ui.confirmRestore([]); expect(h.ui.restoreStep()).toBe('error');
    goOnline(); await Promise.resolve();
    expect(h.queue.storage.isOnline).toBe(false); expect(process).not.toHaveBeenCalled();
    expect(listeners).not.toHaveBeenCalled();
    expect((await evidenceStore.readLatestQueueEscapeEvidence(owner()!))?.outcome).toBe('uncertain');
  });

  it.each(['existing-frozen', 'source-frozen'] as const)('keeps %s paused across future online events', async mode => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    if (mode === 'existing-frozen') {
      h.queue.storage.queueFrozen.set(true); h.queue.storage.queueFreezeReason.set('existing-review');
    }
    const incoming = { ...action(), retryCount: 0, errorType: undefined };
    const process = vi.fn(async (_action: QueuedAction) => true); h.queue.registerProcessor('preference:update', process);
    const listeners = vi.spyOn(h.queue.storage, 'setupNetworkListeners');
    await h.ui.loadRestorePreviewFromFile(file(source([incoming], mode === 'source-frozen')), []);
    await h.ui.confirmRestore([]); expect(h.ui.restoreStep(), h.ui.restoreError()).toBe('done');
    goOnline(); await Promise.resolve();
    expect(h.queue.storage.queueFrozen()).toBe(true); expect(process).not.toHaveBeenCalled();
    expect(listeners).not.toHaveBeenCalled();
    expect(h.queue.pendingActions()[0]).toEqual(mode === 'source-frozen' ? { ...incoming, syncState: 'held' } : incoming);
  });

  it('refreshes connectivity without executing a held action from a nonfrozen source', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    const incoming = { ...action(), syncState: 'held' as const, retryCount: 0, errorType: undefined };
    const process = vi.fn(async (_action: QueuedAction) => true); h.queue.registerProcessor('preference:update', process);
    await h.ui.loadRestorePreviewFromFile(file(source([incoming], false)), []); await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep(), h.ui.restoreError()).toBe('done'); expect(process).not.toHaveBeenCalled();
    goOnline(); expect(h.queue.storage.isOnline).toBe(true);
    await h.queue.processQueue();
    await vi.waitFor(() => expect(h.queue.isProcessing()).toBe(false));
    expect(process).not.toHaveBeenCalled(); expect(h.queue.pendingActions()).toEqual([incoming]);
  });

  it('does not remove replacement-owner listeners after ownership changes while preparing', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    await h.ui.loadRestorePreviewFromFile(file(source([action()], false)), []);
    const removed = vi.spyOn(h.queue.storage, 'removeNetworkListeners');
    vi.mocked(localBackupUiRestoreWriterQuiescence.prepare).mockImplementationOnce(async id => {
      const lease = await prepare(id); leases.push(lease);
      owner.set('90c00300-0000-4000-8000-000000000009'); return lease;
    });
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).toBe('error'); expect(removed).not.toHaveBeenCalled();
    expect(h.ui.queueEscapeEvidence()).toBeNull();
  });

  it('does not reattach stale-owner listeners if the owner changes during finalization', async () => {
    const h = harness(); await h.queue.reloadFromStorageForCurrentOwner();
    await h.ui.loadRestorePreviewFromFile(file(source([action()], false)), []);
    const listeners = vi.spyOn(h.queue.storage, 'setupNetworkListeners');
    vi.mocked(localBackupUiRestoreWriterQuiescence.prepare).mockImplementationOnce(async id => {
      const lease = await prepare(id); leases.push(lease);
      return { ...lease, releaseFinalized: async () => {
        await lease.releaseFinalized(); owner.set('90c00300-0000-4000-8000-000000000009');
      } };
    });
    await h.ui.confirmRestore([]);
    expect(h.ui.restoreStep()).not.toBe('done'); expect(listeners).not.toHaveBeenCalled();
    expect(h.ui.queueEscapeEvidence()).toBeNull();
  });

});
