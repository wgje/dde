import { Injector } from '@angular/core';
import { ConflictStorageService } from './conflict-storage.service';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProject, createProjectOperationServiceSpecContext } from './project-operation.test-harness';
import {
  advanceStoredConflictLocalHandoff, deleteCompletedStoredConflictLocalHandoff,
  persistStoredConflictLocalHandoffRequirement, reserveStoredConflictLocalHandoff,
  verifyStoredConflictLocalHandoffReservation, toStoredConflictRecord,
  type ConflictRecord,
} from './conflict-storage.helpers';
import type { Project, Task } from '../models';
import type { RetryQueueItem } from '../core-bridge';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import { archiveResolvedProjectConflictsInDatabase, decodeFocusConflictArchiveRecord, type FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { projectArchiveJsonValue, restoreProjectArchiveUndefined } from './project-conflict-archive-json.helpers';
import {
  projectConflictResolutionEvidence,
  type ProjectConflictResolutionSettlementInput,
} from './project-conflict-resolution-settlement.helpers';
import { createProjectConflictRecordFingerprint } from './conflict-storage.helpers';
import {
  createRemoteProjectSelection,
  readRemoteProjectSelection,
} from './project-operation-conflict-remote-settlement.controller';
import { resumeStoredConflictHandoff } from './project-operation-conflict-handoff-resume.controller';

const owner = 'remote-choice-owner';
const projectId = 'remote-choice-project';
const V1_PREFIX = 'remote-project-selection:v1:';
const V2_PREFIX = 'remote-project-selection:v2:';
const databases: IDBDatabase[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

type HeadRemoteSelection = ProjectConflictResolutionSettlementInput & {
  schemaVersion: number;
  choice: string;
  conflictRecord: ConflictRecord;
  conflictRecordUndefinedPaths?: string[][];
  reservationConflictRecord: ConflictRecord;
  reservationConflictUndefinedPaths?: string[][];
  selectedProject: Project;
  localProjectAtSelection: Project;
};

/** Exact pre-v2 decoder fixture from HEAD; v2 prefixes must not match it. */
function readLegacyV1RemoteProjectSelection(record: ConflictRecord): HeadRemoteSelection | null {
  const handoff = record.localHandoff;
  if (!handoff?.payloadDigest.startsWith(V1_PREFIX)) return null;
  try {
    const selection = JSON.parse(handoff.payloadDigest.slice(V1_PREFIX.length)) as HeadRemoteSelection;
    if (selection.schemaVersion !== 1 || selection.choice !== 'remote-project-selection'
      || selection.ownerUserId !== record.ownerUserId || selection.projectId !== record.projectId
      || selection.ownerUserId !== handoff.ownerUserId || selection.projectId !== handoff.projectId
      || selection.actionId !== handoff.actionId || selection.operationId !== handoff.operationId
      || createProjectConflictRecordFingerprint(restoreProjectArchiveUndefined(selection.reservationConflictRecord,
        selection.reservationConflictUndefinedPaths)) !== handoff.conflictFingerprint
      || selection.selectedProject?.id !== record.projectId || selection.localProjectAtSelection?.id !== record.projectId
      || !Array.isArray(selection.selectedProject.tasks) || !Array.isArray(selection.selectedProject.connections)
      || !projectConflictResolutionEvidence({ ...selection, payloadDigest: handoff.payloadDigest })
      || createProjectConflictRecordFingerprint(projectArchiveJsonValue(record))
        !== createProjectConflictRecordFingerprint(selection.reservationConflictRecord)) return null;
    return { ...selection };
  } catch {
    return null;
  }
}

function createStoredSelectionRecord(
  original: ConflictRecord,
  selection: ReturnType<typeof createRemoteProjectSelection>,
  state: 'required' | 'reserved',
  reservationId = 'reservation-v1',
): ConflictRecord {
  return {
    ...original,
    localHandoff: {
      kind: 'resolved-project-conflict',
      state,
      ownerUserId: owner,
      projectId,
      actionId: selection.actionId,
      operationId: selection.operationId,
      payloadDigest: selection.payloadDigest,
      conflictFingerprint: selection.conflictFingerprint,
      ...(state === 'required' ? {} : { reservationId }),
    },
  };
}

async function harness() {
  const context = createProjectOperationServiceSpecContext();
  const local = createProject({ id: projectId, name: 'Original local', version: 2 });
  const selected = createProject({ id: projectId, name: 'Selected fresh remote', version: 7 });
  const original: ConflictRecord = { projectId, ownerUserId: owner, localProject: local,
    remoteProject: createProject({ id: projectId, name: 'Earlier captured remote', version: 3 }),
    remoteSnapshotFresh: true, localVersion: 2, remoteVersion: 3,
    conflictedAt: '2026-12-01T10:10:00Z', reason: 'version_mismatch' };
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`remote-choice-${crypto.randomUUID()}`, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('conflicts', { keyPath: 'scopedId' });
      request.result.createObjectStore('queue-backup', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  databases.push(db);
  async function write(record: ConflictRecord) {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('conflicts', 'readwrite');
      tx.objectStore('conflicts').put(toStoredConflictRecord(record, owner));
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
    });
  }
  async function read(): Promise<ConflictRecord | null> {
    return new Promise((resolve, reject) => {
      const request = db.transaction('conflicts').objectStore('conflicts').get(`${owner}::${projectId}`);
      request.onsuccess = () => resolve(request.result ?? null); request.onerror = () => reject(request.error);
    });
  }
  await write(original);
  const storage = Object.assign(context.mockConflictStorage, {
    persistProjectConflictLocalHandoffRequirement: vi.fn(input => persistStoredConflictLocalHandoffRequirement(db, 'conflicts', input)),
    reserveProjectConflictLocalHandoff: vi.fn(input => reserveStoredConflictLocalHandoff(db, 'conflicts', input)),
    verifyProjectConflictLocalHandoffReservation: vi.fn(input => verifyStoredConflictLocalHandoffReservation(db, 'conflicts', input)),
    advanceProjectConflictLocalHandoff: vi.fn(input => advanceStoredConflictLocalHandoff(db, 'conflicts', input)),
    deleteCompletedProjectConflictLocalHandoff: vi.fn(input => deleteCompletedStoredConflictLocalHandoff(db, 'conflicts', input)),
  });
  storage.getConflict.mockImplementation(async () => {
    const record = await read();
    return record?.acknowledged ? null : record;
  });
  storage.saveConflict.mockImplementation(async (record: ConflictRecord) => { await write(record); return true; });
  const archiveOptions = { storeName: 'queue-backup', ownerUserId: owner,
    deadLetterId: `dead-letter-backup:${owner}`, archiveRecordId: `focus-conflict-archive:${owner}` };
  async function queueRecord<T>(id: string): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      const request = db.transaction('queue-backup').objectStore('queue-backup').get(id);
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
  }
  async function seedFailures(deadLetters: DeadLetterItem[]) {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('queue-backup', 'readwrite');
      tx.objectStore('queue-backup').put({ id: archiveOptions.deadLetterId, ownerUserId: owner, deadLetters, savedAt: original.conflictedAt });
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
    });
  }
  let projects: Project[] = [local];
  context.mockProjectState.getProjectsWithCurrentData.mockImplementation(() => projects);
  context.mockProjectState.getProjectWithCurrentData.mockImplementation(id => projects.find(p => p.id === id));
  context.mockProjectState.updateProjects.mockImplementation(updater => { projects = updater(projects); });
  context.mockUserSession.currentUserId.mockReturnValue(owner);
  context.mockSyncCoordinator.conflictData.mockReturnValue({ projectId, local, remote: selected,
    conflictedAt: original.conflictedAt });
  context.mockSyncCoordinator.resolveConflict.mockResolvedValue({ ok: true, value: selected });
  const queue = Object.assign(context.mockActionQueue, {
    getPendingActionsForProject: vi.fn(() => []),
    settleResolvedProjectDeadLetters: vi.fn(async (input: ProjectConflictResolutionSettlementInput, isCurrent: () => boolean) =>
      (await archiveResolvedProjectConflictsInDatabase(db, archiveOptions, input, isCurrent)).status === 'committed'),
  });
  return { ...context, storage, queue, read, write, local, selected, original, seedFailures,
    readFailures: async () => (await queueRecord<{ deadLetters: DeadLetterItem[] }>(archiveOptions.deadLetterId))?.deadLetters ?? [],
    readArchive: () => queueRecord<FocusConflictArchiveRecord>(archiveOptions.archiveRecordId), getProjects: () => projects };
}

describe('remote project choice durable local settlement', () => {
  it('round-trips aligned archive provenance and rejects unknown guards without changing explicit choices', () => {
    const local = createProject({ id: projectId, name: 'Original local', version: 2 });
    const selected = createProject({ id: projectId, name: 'Selected fresh remote', version: 7 });
    const original: ConflictRecord = {
      projectId,
      ownerUserId: owner,
      localProject: local,
      remoteProject: createProject({ id: projectId, name: 'Earlier remote', version: 3 }),
      remoteSnapshotFresh: true,
      localVersion: 2,
      remoteVersion: 3,
      conflictedAt: '2026-12-01T10:10:00Z',
      reason: 'version_mismatch',
    };
    const aligned = createRemoteProjectSelection(
      owner, original, selected, local, original, { requiresAlignedArchiveQueueProof: true },
    );
    expect(aligned.payloadDigest.startsWith(V2_PREFIX)).toBe(true);
    expect(aligned.selection.schemaVersion).toBe(2);
    const record: ConflictRecord = {
      ...original,
      localHandoff: {
        kind: 'resolved-project-conflict',
        state: 'required',
        ownerUserId: owner,
        projectId,
        actionId: aligned.actionId,
        operationId: aligned.operationId,
        payloadDigest: aligned.payloadDigest,
        conflictFingerprint: aligned.conflictFingerprint,
      },
    };

    const parsed = readRemoteProjectSelection(record);
    expect(parsed?.requiresAlignedArchiveQueueProof).toBe(true);
    expect(parsed?.selection.archiveGuard).toBe('aligned-confirmation');

    const invalidSelection = JSON.parse(aligned.payloadDigest.slice(V2_PREFIX.length)) as Record<string, unknown>;
    invalidSelection['archiveGuard'] = 'unknown-guard';
    expect(readRemoteProjectSelection({
      ...record,
      localHandoff: {
        ...record.localHandoff!,
        payloadDigest: V2_PREFIX + JSON.stringify(invalidSelection),
      },
    })).toBeNull();

    const explicit = createRemoteProjectSelection(owner, original, selected, local, original);
    const parsedExplicit = readRemoteProjectSelection({
      ...record,
      localHandoff: {
        ...record.localHandoff!,
        actionId: explicit.actionId,
        operationId: explicit.operationId,
        payloadDigest: explicit.payloadDigest,
        conflictFingerprint: explicit.conflictFingerprint,
      },
    });
    expect(explicit.payloadDigest.startsWith(V1_PREFIX)).toBe(true);
    expect(parsedExplicit?.requiresAlignedArchiveQueueProof).toBe(false);
    expect(parsedExplicit?.selection.schemaVersion).toBe(1);
    expect(parsedExplicit?.selection.archiveGuard).toBeUndefined();
  });

  it('keeps v2 aligned selections out of the legacy v1 decoder and retains evidence when generic resume has no action', async () => {
    const local = createProject({ id: projectId, name: 'Original local', version: 2 });
    const selected = createProject({ id: projectId, name: 'Selected fresh remote', version: 7 });
    const original: ConflictRecord = {
      projectId,
      ownerUserId: owner,
      localProject: local,
      remoteProject: createProject({ id: projectId, name: 'Earlier remote', version: 3 }),
      remoteSnapshotFresh: true,
      localVersion: 2,
      remoteVersion: 3,
      conflictedAt: '2026-12-01T10:10:00Z',
      reason: 'version_mismatch',
    };
    const aligned = createRemoteProjectSelection(
      owner, original, selected, local, original, { requiresAlignedArchiveQueueProof: true },
    );
    const record = createStoredSelectionRecord(original, aligned, 'reserved', 'reservation-v2');
    const before = structuredClone(record);

    expect(aligned.payloadDigest.startsWith(V2_PREFIX)).toBe(true);
    expect(readLegacyV1RemoteProjectSelection(record)).toBeNull();

    const explicit = createRemoteProjectSelection(owner, original, selected, local, original);
    const explicitRecord = createStoredSelectionRecord(original, explicit, 'reserved', 'reservation-v1');
    expect(explicitRecord.localHandoff?.payloadDigest.startsWith(V1_PREFIX)).toBe(true);
    expect(readLegacyV1RemoteProjectSelection(explicitRecord)).not.toBeNull();

    const requestRecovery = vi.fn(() => true);
    const clearCompleted = vi.fn(async () => ({ status: 'committed' as const }));
    const outcome = await resumeStoredConflictHandoff(
      {
        projectId,
        storedConflict: record,
        sessionContext: { ownerUserId: owner, sessionGeneration: 1 },
      },
      {
        isSessionCurrent: () => true,
        getRemainingConflict: async () => record,
        getQueueStorageLoadState: () => 'loaded',
        getPendingActionsForProject: () => [],
        requestRecovery,
        clearCompleted,
        getActiveConflict: () => null,
        clearActiveConflict: vi.fn(),
      },
    );

    expect(outcome).toEqual({ status: 'action-missing' });
    expect(requestRecovery).not.toHaveBeenCalled();
    expect(clearCompleted).not.toHaveBeenCalled();
    expect(record).toEqual(before);
  });

  it('settles a stored dashboard conflict with no active popup conflict', async () => {
    const h = await harness();
    h.mockSyncCoordinator.conflictData.mockReturnValue(null);
    h.mockSyncCoordinator.loadSingleProjectFromCloud.mockResolvedValueOnce(h.selected);
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(true);
    expect(h.getProjects()[0].name).toBe(h.selected.name);
    expect(await h.read()).toMatchObject({ acknowledged: true });
    expect(h.mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
  });

  it('supersedes pending project mutations after a durable remote choice is reserved', async () => {
    const h = await harness();
    let pending: QueuedAction[] = [{
      id: 'pending-project-update',
      operationId: crypto.randomUUID(),
      entityType: 'project' as const,
      type: 'update' as const,
      entityId: projectId,
      payload: { sourceUserId: owner, project: h.local },
      timestamp: Date.now(),
      retryCount: 0,
      syncState: 'pending_sync' as const,
    }];
    h.queue.getPendingActionsForProject.mockImplementation(() => pending);
    h.queue.getProjectPendingWriteState.mockImplementation(() => pending.length > 0 ? 'pending' : 'clear');
    h.queue.discardActions.mockImplementation(() => {
      pending = [];
      return 1;
    });

    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(true);
    expect(h.queue.getProjectPendingWriteState).toHaveBeenCalledWith(projectId, owner);
    expect(h.queue.discardActions).toHaveBeenCalledOnce();
    expect(h.getProjects()[0].name).toBe(h.selected.name);
    expect(await h.read()).toMatchObject({ acknowledged: true });
  });


  it('blocks mixed ActionQueue and RetryQueue pending state before removing either queue', async () => {
    const h = await harness();
    let pending: QueuedAction[] = [{
      id: 'mixed-pending-project-action',
      operationId: crypto.randomUUID(),
      entityType: 'project',
      type: 'update',
      entityId: projectId,
      payload: { sourceUserId: owner, project: h.local },
      timestamp: Date.now(),
      retryCount: 0,
      syncState: 'pending_sync',
    }];
    const retryItem: RetryQueueItem = {
      id: 'mixed-pending-project-retry',
      type: 'project',
      operation: 'upsert',
      data: h.local,
      retryCount: 1,
      createdAt: Date.now(),
      operationId: 'operation-mixed-project-retry',
      sourceUserId: owner,
    };
    h.queue.getPendingActionsForProject.mockImplementation(() => pending);
    h.queue.getProjectPendingWriteState.mockImplementation(() => pending.length > 0 ? 'pending' : 'clear');
    h.queue.discardActions.mockImplementation(() => {
      pending = [];
      return 1;
    });
    h.mockRetryQueue.getProjectPendingWriteState.mockReturnValue('pending');
    h.mockRetryQueue.getOwnerItemsSnapshot.mockReturnValue({ status: 'ready', items: [retryItem] });
    h.mockRetryQueue.hasProjectRetryForOwner.mockReturnValue(true);
    h.mockRetryQueue.removeByProjectIdForOwner.mockReturnValue(1);
    const before = await h.read();
    if (!before) throw new Error('original conflict must be stored');

    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect(pending).toHaveLength(1);
    expect(h.queue.discardActions).not.toHaveBeenCalled();
    expect(h.mockRetryQueue.removeByProjectIdForOwner).not.toHaveBeenCalled();
    expect(h.queue.settleResolvedProjectDeadLetters).not.toHaveBeenCalled();
    expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(h.getProjects()[0].name).toBe(h.local.name);
    const stored = await h.read();
    expect(stored).toMatchObject({ acknowledged: false });
    expect(stored?.localProject).toEqual(before.localProject);
    expect(stored?.remoteProject).toEqual(before.remoteProject);
    expect(stored?.localHandoff).toMatchObject({ state: 'reserved', ownerUserId: owner, projectId });
  });

  it('allows known pending retry storage for an explicit remote choice without granting it supersession authority', async () => {
    const h = await harness();
    const retryItem: RetryQueueItem = {
      id: 'pending-project-retry',
      type: 'project',
      operation: 'upsert',
      data: h.local,
      retryCount: 1,
      createdAt: Date.now(),
      operationId: 'operation-pending-project-retry',
      sourceUserId: owner,
    };
    h.mockRetryQueue.getProjectPendingWriteState.mockReturnValue('pending');
    h.mockRetryQueue.getOwnerItemsSnapshot.mockReturnValue({
      status: 'ready',
      items: [retryItem],
    });

    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(true);
    expect(h.mockRetryQueue.getProjectPendingWriteState).toHaveBeenCalledWith(projectId, owner);
    expect(h.queue.discardActions).not.toHaveBeenCalled();
    expect(h.mockRetryQueue.removeByProjectIdForOwner).not.toHaveBeenCalled();
    expect(h.getProjects()[0].name).toBe(h.selected.name);
    expect(await h.read()).toMatchObject({ acknowledged: true });
  });

  it('blocks explicit remote settlement when owner storage load is unknown even if memory reports pending', async () => {
    const h = await harness();
    h.queue.getCurrentOwnerStorageLoadState.mockReturnValue('unknown');
    h.queue.getProjectPendingWriteState.mockReturnValue('pending');
    h.mockRetryQueue.getProjectPendingWriteState.mockReturnValue('clear');
    const before = await h.read();

    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect(h.queue.discardActions).not.toHaveBeenCalled();
    expect(h.queue.settleResolvedProjectDeadLetters).not.toHaveBeenCalled();
    expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(h.getProjects()[0].name).toBe(h.local.name);
    expect(await h.read()).toEqual(before);
  });

  it.each(['local', 'merge'] as const)('keeps the original dashboard evidence and separate fresh baseline for %s', async choice => {
    const h = await harness();
    h.mockSyncCoordinator.conflictData.mockReturnValue(null);
    h.mockSyncCoordinator.loadSingleProjectFromCloud.mockResolvedValueOnce(h.selected);
    h.mockProjectConflictDirectSync.executeDurably.mockResolvedValueOnce({ status: 'deferred' });
    expect(await h.service.resolveConflict(projectId, choice)).toBe(false);
    expect(h.storage.saveConflict).not.toHaveBeenCalled();
    expect(h.mockProjectConflictDirectSync.executeDurably).toHaveBeenCalledWith(expect.objectContaining({
      conflictRecord: expect.objectContaining({ conflictedAt: h.original.conflictedAt,
        localProject: h.original.localProject, remoteProject: h.original.remoteProject }),
      remoteProject: h.selected,
    }), expect.any(Function));
    expect(await h.read()).toMatchObject({ conflictedAt: h.original.conflictedAt });
  });

  it('blocks unknown retry storage on legacy resume and later resumes the same stored dashboard choice', async () => {
    const h = await harness();
    h.mockSyncCoordinator.conflictData.mockReturnValue(null);
    h.mockSyncCoordinator.loadSingleProjectFromCloud.mockResolvedValueOnce(h.selected);
    h.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockRejectedValueOnce(new Error('quota'));
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    const pending = await h.read();
    const handoff = pending?.localHandoff;
    expect(handoff?.state).toBe('reserved');
    expect(handoff?.payloadDigest).not.toContain('aligned-confirmation');

    h.mockRetryQueue.getProjectPendingWriteState.mockReturnValue('unknown');
    expect(await h.service.resumeConflictResolution(projectId)).toBe(false);
    expect(h.mockRetryQueue.getProjectPendingWriteState).toHaveBeenCalledWith(projectId, owner);
    expect(h.queue.settleResolvedProjectDeadLetters).not.toHaveBeenCalled();
    expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(h.getProjects()[0].name).toBe(h.local.name);
    expect(await h.read()).toEqual(pending);

    h.mockRetryQueue.getProjectPendingWriteState.mockReturnValue('clear');
    expect(await h.service.resumeConflictResolution(projectId)).toBe(true);
    expect(h.mockSyncCoordinator.loadSingleProjectFromCloud).toHaveBeenCalledOnce();
    expect(h.queue.settleResolvedProjectDeadLetters).toHaveBeenCalledOnce();
    expect(h.queue.settleResolvedProjectDeadLetters.mock.calls.at(-1)?.[0]).toMatchObject({
      actionId: handoff?.actionId,
      operationId: handoff?.operationId,
      payloadDigest: handoff?.payloadDigest,
      conflictFingerprint: handoff?.conflictFingerprint,
    });
    const completed = await h.read();
    expect(completed).toMatchObject({ acknowledged: true });
    expect(completed?.localHandoff).toBeUndefined();
    expect(completed?.retiredLocalHandoffs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ownerUserId: owner,
        projectId,
        actionId: handoff?.actionId,
        operationId: handoff?.operationId,
        payloadDigest: handoff?.payloadDigest,
        conflictFingerprint: handoff?.conflictFingerprint,
        reservationId: handoff?.reservationId,
      }),
    ]));
  });

  it('does not retire the dashboard choice if a popup conflict arrives during persistence', async () => {
    const h = await harness();
    h.mockSyncCoordinator.conflictData.mockReturnValue(null);
    h.mockSyncCoordinator.loadSingleProjectFromCloud.mockResolvedValueOnce(h.selected);
    h.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockImplementationOnce(async () => {
      h.mockSyncCoordinator.conflictData.mockReturnValue({ projectId, local: h.local,
        remote: createProject({ id: projectId, version: 99 }), conflictedAt: '2026-12-04T06:00:00Z' });
    });
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect((await h.read())?.localHandoff?.state).toBe('reserved');
    expect(h.queue.settleResolvedProjectDeadLetters).not.toHaveBeenCalled();
    expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(h.mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
  });

  it('settles dashboard-only conflict through real storage merge, requirement, archive and retirement', async () => {
    const h = await harness();
    const injector = Injector.create({ providers: [ConflictStorageService,
      { provide: AuthService, useValue: h.mockAuth },
      { provide: LoggerService, useValue: h.mockLoggerService },
    ] });
    const durableStorage = injector.get(ConflictStorageService);
    try {
      const original: ConflictRecord = { ...h.original, remoteSnapshotFresh: false,
        operationConflicts: [{ actionId: 'historical-task-action', operationId: crypto.randomUUID(),
          actionType: 'task:update', entityType: 'task', entityId: crypto.randomUUID(), projectId,
          localEntity: { id: crypto.randomUUID(), title: 'Evidence', content: 'Original local evidence',
            stage: 0, parentId: null, order: 0, rank: 1, x: 0, y: 0, status: 'active',
            createdDate: h.original.conflictedAt, displayId: '1' } satisfies Task, reason: 'remote-newer',
          message: 'stale_task_payload', conflictedAt: h.original.conflictedAt }] };
      expect(await durableStorage.saveConflict(original)).toBe(true);
      h.storage.getConflict.mockImplementation((id, options) => durableStorage.getConflict(id, options));
      h.storage.saveConflict.mockImplementation(record => durableStorage.saveConflict(record));
      h.storage.persistProjectConflictLocalHandoffRequirement.mockImplementation(input => durableStorage.persistProjectConflictLocalHandoffRequirement(input));
      h.storage.reserveProjectConflictLocalHandoff.mockImplementation(input => durableStorage.reserveProjectConflictLocalHandoff(input));
      h.storage.verifyProjectConflictLocalHandoffReservation.mockImplementation(input => durableStorage.verifyProjectConflictLocalHandoffReservation(input));
      h.storage.advanceProjectConflictLocalHandoff.mockImplementation(input => durableStorage.advanceProjectConflictLocalHandoff(input));
      h.storage.deleteCompletedProjectConflictLocalHandoff.mockImplementation(input => durableStorage.deleteCompletedProjectConflictLocalHandoff(input));
      h.mockSyncCoordinator.conflictData.mockReturnValue(null);
      h.mockSyncCoordinator.loadSingleProjectFromCloud.mockResolvedValueOnce(h.selected);
      h.storage.saveConflict.mockClear();
      expect(await h.service.resolveConflict(projectId, 'remote')).toBe(true);
      expect(h.storage.saveConflict).not.toHaveBeenCalled();
      expect(await durableStorage.getConflict(projectId)).toBeNull();
      const retired = await durableStorage.getConflict(projectId, { includeResolved: true });
      expect(retired?.retiredLocalHandoffs).toHaveLength(1);
      expect(h.getProjects()[0].name).toBe(h.selected.name);
      expect(h.queue.settleResolvedProjectDeadLetters).toHaveBeenCalledWith(expect.objectContaining({
        conflictRecord: expect.objectContaining({ operationConflicts: original.operationConflicts }),
      }), expect.any(Function));
      expect(h.mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
      expect(h.queue.discardActions).not.toHaveBeenCalled();
    } finally {
      await durableStorage.closeStorageConnections();
      (injector as Injector & { destroy(): void }).destroy();
    }
  });

  it('retains a durable exportable remote selection and original conflict when the owner snapshot fails', async () => {
    const h = await harness();
    h.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockRejectedValueOnce(new Error('quota'));
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    const stored = await h.read();
    expect(stored?.localProject).toEqual(h.local);
    expect(stored?.localHandoff).toMatchObject({ ownerUserId: owner, projectId, state: 'reserved' });
    expect(JSON.parse(JSON.stringify(stored))?.localHandoff.payloadDigest).toContain('remote-project-selection');
    expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(h.queue.settleResolvedProjectDeadLetters).not.toHaveBeenCalled();
    expect(h.mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
    expect(h.queue.enqueueDurably).not.toHaveBeenCalled();
  });
  it('uses a freshly loaded remote baseline but archives only the exact original failure cutoff in a mixed durable queue', async () => {
    const h = await harness();
    await h.write({ ...h.original, remoteSnapshotFresh: false });
    h.mockSyncCoordinator.conflictData.mockReturnValue({ projectId, local: h.local, remote: undefined });
    h.mockSyncCoordinator.loadSingleProjectFromCloud.mockResolvedValueOnce(h.selected);
    const failed: DeadLetterItem = { action: { id: 'original-failed', operationId: crypto.randomUUID(),
      entityType: 'project', type: 'update', entityId: projectId,
      payload: { sourceUserId: owner, project: h.local, writePlan: { taskUpsertIds: [], taskDeleteIds: [],
        connectionUpsertIds: [], connectionDeleteIds: [], taskWriteIntents: {} } },
      timestamp: Date.parse('2026-12-01T10:00:00Z'), retryCount: 5, syncState: 'dead_letter',
      lastError: 'SYNC_PROJECT_WRITE_FAILED' }, failedAt: '2026-12-01T10:05:00Z', reason: 'max retries' };
    const afterOriginal = structuredClone(failed);
    afterOriginal.action.id = 'later-intent'; afterOriginal.action.operationId = crypto.randomUUID();
    afterOriginal.action.localCommittedAt = Date.parse('2026-12-01T10:11:00Z');
    const otherOwner = structuredClone(failed);
    otherOwner.action.id = 'other-owner'; otherOwner.action.operationId = crypto.randomUUID();
    (otherOwner.action.payload as { sourceUserId: string }).sourceUserId = 'owner-b';
    await h.seedFailures([failed, afterOriginal, otherOwner]);
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(true);
    expect(h.mockSyncCoordinator.loadSingleProjectFromCloud).toHaveBeenCalledOnce();
    expect(h.getProjects()).toEqual([expect.objectContaining({ name: h.selected.name, version: 7, pendingSync: false })]);
    expect((await h.readFailures()).map(item => item.action.id).sort()).toEqual(['later-intent', 'other-owner']);
    const archive = await h.readArchive();
    expect(archive?.projectResolutions).toHaveLength(1);
    expect(archive?.projectResolutions?.[0].item).toEqual(failed);
    expect(archive?.projectResolutions?.[0].resolutionEvidence.conflictFingerprint)
      .toBe(createProjectConflictRecordFingerprint({ ...h.original, remoteSnapshotFresh: false }));
    expect(archive?.projectResolutions?.[0].resolutionEvidence.payloadDigest).toContain('remote-project-selection');
    await expect(decodeFocusConflictArchiveRecord(JSON.parse(JSON.stringify(archive)), owner)).resolves.toEqual(archive);
    expect(await h.read()).toMatchObject({ acknowledged: true });
    expect(h.mockProjectConflictDirectSync.executeDurably).not.toHaveBeenCalled();
    expect(h.queue.enqueueDurably).not.toHaveBeenCalled();
    expect(h.queue.discardActions).not.toHaveBeenCalled();
  });

  it('retries an exported and restored choice using the same decision identity and chosen snapshot without refetching', async () => {
    const h = await harness();
    await h.write({ ...h.original, remoteProject: undefined, pendingTaskDeleteBaseUpdatedAtMap: undefined,
      localProject: { ...h.local, version: undefined } });
    h.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockRejectedValueOnce(new Error('quota'));
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    const persisted = JSON.parse(JSON.stringify(await h.read())) as ConflictRecord;
    await h.write(persisted);
    h.mockSyncCoordinator.conflictData.mockReturnValue({ projectId, local: h.local,
      remote: createProject({ id: projectId, name: 'Later remote baseline', version: 99 }) });
    expect(await h.service.resumeConflictResolution(projectId)).toBe(true);
    expect(h.mockSyncCoordinator.resolveConflict).toHaveBeenCalledOnce();
    expect(h.mockSyncCoordinator.loadSingleProjectFromCloud).not.toHaveBeenCalled();
    expect(h.queue.settleResolvedProjectDeadLetters).toHaveBeenCalledWith(expect.objectContaining({
      actionId: persisted.localHandoff?.actionId, operationId: persisted.localHandoff?.operationId,
      payloadDigest: persisted.localHandoff?.payloadDigest,
    }), expect.any(Function));
    expect(h.getProjects()[0].name).toBe('Selected fresh remote');
    expect(h.mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
    expect(await h.read()).toMatchObject({ acknowledged: true });
  });

  it('does not archive, publish, or clear the original owner conflict if auth changes during snapshot persistence', async () => {
    const h = await harness();
    h.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockImplementationOnce(async () => {
      h.mockAuth.currentUserId.mockReturnValue('owner-b');
    });
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect((await h.read())?.localHandoff?.state).toBe('reserved');
    expect(h.queue.settleResolvedProjectDeadLetters).not.toHaveBeenCalled();
    expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(h.storage.deleteCompletedProjectConflictLocalHandoff).not.toHaveBeenCalled();
  });

  it('retains the original decision for an explicit retry when archive persistence fails', async () => {
    const h = await harness();
    h.queue.settleResolvedProjectDeadLetters.mockResolvedValueOnce(false);
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    const handoff = (await h.read())?.localHandoff;
    expect(handoff?.state).toBe('reserved');
    expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(true);
    expect(h.queue.settleResolvedProjectDeadLetters.mock.calls.at(-1)?.[0]).toMatchObject({
      actionId: handoff?.actionId, operationId: handoff?.operationId, payloadDigest: handoff?.payloadDigest,
    });
    expect(h.mockSyncCoordinator.resolveConflict).toHaveBeenCalledOnce();
  });

  it('retains newer local state and its pending queue intent while a previous choice is retryable', async () => {
    const h = await harness();
    h.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockRejectedValueOnce(new Error('quota'));
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    const saved = await h.read();
    h.mockProjectState.updateProjects(projects => projects.map(project => ({ ...project, description: 'A newer edit' })));
    h.mockProjectState.updateProjects.mockClear();
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect(await h.read()).toEqual(saved);
    expect(h.getProjects()[0].description).toBe('A newer edit');
    expect(h.queue.settleResolvedProjectDeadLetters).not.toHaveBeenCalled();
    expect(h.queue.discardActions).not.toHaveBeenCalled();
  });

  it('re-publishes the committed snapshot after a completed handoff could not be deleted', async () => {
    const h = await harness();
    h.storage.deleteCompletedProjectConflictLocalHandoff.mockResolvedValueOnce({ status: 'storage-failed' });
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect((await h.read())?.localHandoff?.state).toBe('complete');
    h.mockProjectState.updateProjects(() => [h.local]);
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(true);
    expect(h.getProjects()[0].name).toBe(h.selected.name);
    expect(await h.read()).toMatchObject({ acknowledged: true });
  });

  it('does not reuse a local decision for a different stored conflict or owner', async () => {
    const h = await harness();
    h.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockRejectedValueOnce(new Error('quota'));
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    const saved = (await h.read())!;
    await h.write({ ...saved, remoteVersion: 100 });
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect((await h.read())?.localHandoff).toEqual(saved.localHandoff);
    h.mockUserSession.currentUserId.mockReturnValue('owner-b');
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect(h.queue.settleResolvedProjectDeadLetters).not.toHaveBeenCalled();
    expect(h.mockSyncCoordinator.resolveConflict).toHaveBeenCalledOnce();
  });

  it('retains a retryable decision when an unrelated local project changes during snapshot persistence', async () => {
    const h = await harness();
    h.mockSyncCoordinator.core.saveOfflineSnapshotAndWait.mockImplementationOnce(async () => {
      h.mockProjectState.updateProjects(projects => [...projects, createProject({ id: 'unrelated-project', name: 'New unrelated edit' })]);
      h.mockProjectState.updateProjects.mockClear();
    });
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect(h.getProjects().map(project => project.id)).toEqual([projectId, 'unrelated-project']);
    expect(h.getProjects()[0].name).toBe(h.local.name);
    expect(h.queue.settleResolvedProjectDeadLetters).not.toHaveBeenCalled();
    expect(h.mockProjectState.updateProjects).not.toHaveBeenCalled();
    expect((await h.read())?.localHandoff?.state).toBe('reserved');
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(true);
    expect(h.getProjects().map(project => project.id)).toEqual([projectId, 'unrelated-project']);
  });

  it('retains a newer stored conflict arriving while the historical archive is being sealed', async () => {
    const h = await harness();
    h.queue.settleResolvedProjectDeadLetters.mockImplementationOnce(async () => {
      const current = (await h.read())!;
      await h.write({ ...current, remoteVersion: 100, conflictedAt: '2026-12-01T11:11:00Z' });
      return true;
    });
    expect(await h.service.resolveConflict(projectId, 'remote')).toBe(false);
    expect(await h.read()).toMatchObject({ remoteVersion: 100, conflictedAt: '2026-12-01T11:11:00Z' });
    expect(h.mockSyncCoordinator.clearActiveConflict).not.toHaveBeenCalled();
  });

});
