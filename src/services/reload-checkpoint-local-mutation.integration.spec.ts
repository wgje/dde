import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectOfflineSnapshotService } from '../app/core/services/sync/project-offline-snapshot.service';
import { ActionQueueService } from './action-queue.service';
import { AuthService } from './auth.service';
import { ChangeTrackerService } from './change-tracker.service';
import { commitLocalMutation, type LocalMutationCommitRuntime } from './local-mutation-commit';
import { LoggerService } from './logger.service';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import { ProjectDataService } from '../app/core/services/sync/project-data.service';
import { ProjectSaveFlightCoordinatorService } from '../app/core/services/sync/project-save-flight-coordinator.service';
import { ProjectStateService } from './project-state.service';
import { ProjectSyncCursorService } from '../app/core/services/sync/project-sync-cursor.service';
import { QueueBackupService } from './queue-backup.service';
import { RetryQueueService } from '../app/core/services/sync/retry-queue.service';
import { SentryAlertService } from './sentry-alert.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { SessionRuntimeResetRegistry } from './session-runtime-reset.service';
import { StartupPlaceholderStateService } from './startup-placeholder-state.service';
import { SyncCoordinatorConflictService } from './sync-coordinator-conflicts.service';
import { SyncCoordinatorPersistService } from './sync-coordinator-persist.service';
import { SyncStateService } from '../app/core/services/sync/sync-state.service';
import { TabSyncService } from './tab-sync.service';
import { ToastService } from './toast.service';
import {
  getLocalBackupUiRestoreQuiescenceSentinelStorageKey,
  localBackupUiRestoreWriterQuiescence,
  LocalBackupUiRestoreWriterPausedError,
} from './local-backup-ui-restore-writer-quiescence.service';
import { readActiveLocalBackupUiRestoreWriters } from './local-backup-ui-restore-writer-quiescence-tracker';
import { markLocalEditorInputAttempt, resetLocalEditorInputEpochForTests } from './local-editor-input-epoch';
import type { QueueBackupLocalMutationIntentInput } from './queue-backup-local-mutation-journal';
import type { Project } from '../models';
import type { QueuedAction } from './action-queue.types';

let owner: string;
let incarnation: number;
const inspectors: SnapshotDurableAuthority[] = [];

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  owner = crypto.randomUUID();
  incarnation = 1;
  localStorage.clear();
  resetLocalEditorInputEpochForTests();
});

afterEach(() => {
  for (const inspector of inspectors.splice(0)) inspector.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetLocalEditorInputEpochForTests();
});

type ReloadCheckpointFixtureOptions = {
  retryQueuePersistResult?: boolean;
};

function fixture(options: ReloadCheckpointFixtureOptions = {}) {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const project: Project = {
    id: crypto.randomUUID(),
    name: 'reload checkpoint coupling',
    description: '',
    createdDate: '2026-12-07',
    tasks: [],
    connections: [],
  };
  const projects: Project[] = [project];
  let snapshot!: ProjectOfflineSnapshotService;
  const syncState = { isOnline: true };
  const retryQueuePersistNow = vi.fn(() => (
    localBackupUiRestoreWriterQuiescence.runAsync(owner, 'retry-queue', async () => (
      options.retryQueuePersistResult ?? true
    ))
  ));
  const injector = Injector.create({
    providers: [
      SyncCoordinatorPersistService,
      QueueBackupService,
      ProjectOfflineSnapshotService,
      {
        provide: AuthService,
        useValue: {
          currentUserId: () => owner,
          captureAuthIdentityFence: () => `${incarnation}:${owner}:`,
        },
      },
      { provide: LoggerService, useValue: { category: () => log } },
      {
        provide: SentryLazyLoaderService,
        useValue: { captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() },
      },
      { provide: StartupPlaceholderStateService, useValue: { isHintOnlyActive: () => false } },
      {
        provide: ActionQueueService,
        useValue: { pendingActions: () => [], deadLetterQueue: () => [] },
      },
      {
        provide: ProjectStateService,
        useValue: {
          hasAuthoritativeProjectCatalog: () => true,
          getProjectsWithCurrentData: () => projects,
        },
      },
      {
        provide: ProjectDataService,
        useValue: {
          saveOfflineSnapshotAndWait: (
            value: Project[],
            ownerUserId?: string | null,
            options?: { restoreWriterContinuation?: boolean },
          ) => snapshot.saveOfflineSnapshotAndWait(value, ownerUserId, options),
        },
      },
      {
        provide: ProjectSyncCursorService,
        useValue: {
          getProjectSyncCursor: () => null,
          commitProjectSyncCursor: vi.fn(),
        },
      },
      {
        provide: RetryQueueService,
        useValue: {
          getOwnerItemsSnapshot: () => ({ status: 'ready', items: [] }),
          persistNow: retryQueuePersistNow,
        },
      },
      { provide: SyncStateService, useValue: { syncState: () => syncState } },
      { provide: ChangeTrackerService, useValue: {} },
      { provide: ProjectSaveFlightCoordinatorService, useValue: {} },
      { provide: TabSyncService, useValue: {} },
      { provide: SyncCoordinatorConflictService, useValue: {} },
      { provide: ToastService, useValue: { info: vi.fn(), warning: vi.fn() } },
      { provide: SentryAlertService, useValue: {} },
      { provide: SessionRuntimeResetRegistry, useValue: { register: vi.fn() } },
    ],
  });
  const persist = runInInjectionContext(injector, () => injector.get(SyncCoordinatorPersistService));
  const queue = runInInjectionContext(injector, () => injector.get(QueueBackupService));
  snapshot = runInInjectionContext(injector, () => injector.get(ProjectOfflineSnapshotService));
  const runtime: LocalMutationCommitRuntime = {
    reserve: (...args) => snapshot.reserveLocalMutationSnapshot(...args),
    prepare: (...args) => queue.prepareLocalMutationJournal(...args),
    commit: value => snapshot.commitLocalMutationSnapshot(value),
    activate: (scope, identity, proof, guard) => queue.activateLocalMutationJournal(scope, identity, proof.binding, proof.token, guard),
  };
  const action: QueuedAction = {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    entityType: 'project',
    entityId: project.id,
    type: 'update',
    payload: { project, sourceUserId: owner },
    timestamp: 1,
    localCommittedAt: 1,
    retryCount: 0,
    syncState: 'pending_sync',
  };
  const intent: QueueBackupLocalMutationIntentInput = {
    operationIds: [action.operationId],
    ownerUserId: owner,
    projectIds: [project.id],
    actionIds: [action.id],
    actions: [action],
    touchedEntities: [{
      entityType: 'project',
      entityId: project.id,
      before: null,
      after: { name: project.name },
      structuralReceiptBindings: [],
    }],
    structuralReceiptBindings: [],
    baseline: 'reload-checkpoint-baseline',
    timestamp: 1,
    expectedSnapshot: { candidateId: crypto.randomUUID() },
  };
  const capturedOwner = owner;
  const capturedIncarnation = incarnation;
  return {
    persist,
    retryQueuePersistNow,
    queue,
    snapshot,
    projects,
    project,
    runtime,
    intent,
    guard: { isCurrent: () => owner === capturedOwner && incarnation === capturedIncarnation },
  };
}

function inspector() {
  const value = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory });
  inspectors.push(value);
  return value;
}

async function delay(ms = 25): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

describe('reload checkpoint local-mutation coupling', () => {
  it('holds a real prepared journal and refuses the checkpoint snapshot before it can overwrite authority', async () => {
    const f = fixture();
    const originalPrepare = f.runtime.prepare.bind(f.runtime);
    const mutation = await localBackupUiRestoreWriterQuiescence.runAsync(owner, 'action-queue', () => commitLocalMutation({
      projects: [f.project],
      intent: f.intent,
      guard: f.guard,
      runtime: {
        ...f.runtime,
        prepare: async (...args) => {
          await originalPrepare(...args);
          throw new Error('paused after durable prepare');
        },
      },
    }));
    expect(mutation.status).toBe('failed');
    expect(await f.queue.inspectLocalMutationJournalForReload(owner)).toMatchObject({ status: 'pending', reason: 'PREPARED_INTENT_NOT_CURRENT_COMMITTED' });

    const before = await inspector().exportOwner(owner);
    const barrier = await f.persist.beginReloadCheckpointBarrier();
    try {
      await expect(f.persist.captureReloadWitness()).rejects.toThrow(/journal is not settled/i);
      await expect(f.persist.persistLocalSnapshotForReload('pwa-version-reload'))
        .rejects.toThrow(/journal is not settled/i);
      const after = await inspector().exportOwner(owner);
      expect(after.current).toEqual(before.current);
      expect(after.snapshot).toEqual(before.snapshot);
      expect(await f.queue.inspectLocalMutationJournalForReload(owner)).toMatchObject({ status: 'pending', reason: 'PREPARED_INTENT_NOT_CURRENT_COMMITTED' });
    } finally {
      await barrier.release();
    }
  });

  it('invalidates a captured reload witness when an editor input attempt was fenced without publishing', async () => {
    const f = fixture();
    const barrier = await f.persist.beginReloadCheckpointBarrier();
    try {
      const captured = await f.persist.captureReloadWitness();
      markLocalEditorInputAttempt(owner);
      expect(f.persist.isReloadWitnessStillCurrent(captured)).toBe(false);
    } finally {
      await barrier.release();
    }
  });
  it('authorizes the reload snapshot through the active barrier while ordinary writers stay blocked', async () => {
    const f = fixture();
    const barrier = await f.persist.beginReloadCheckpointBarrier();
    try {
      const ordinaryWriter = vi.fn(async () => 'ordinary');
      await expect(localBackupUiRestoreWriterQuiescence.runAsync(
        owner,
        'offline-snapshot',
        ordinaryWriter,
      )).rejects.toBeInstanceOf(LocalBackupUiRestoreWriterPausedError);
      expect(ordinaryWriter).not.toHaveBeenCalled();

      await expect(f.persist.persistLocalSnapshotForReload('pwa-version-reload'))
        .resolves.toBeUndefined();
      expect((await inspector().exportOwner(owner)).current).not.toBeNull();
    } finally {
      await barrier.release();
    }
  });

  it('authorizes retry-queue persistence without leaving a sentinel or active writer', async () => {
    const f = fixture();
    const barrier = await f.persist.beginReloadCheckpointBarrier();
    try {
      const ordinaryWriter = vi.fn(async () => 'ordinary');
      await expect(localBackupUiRestoreWriterQuiescence.runAsync(
        owner,
        'retry-queue',
        ordinaryWriter,
      )).rejects.toBeInstanceOf(LocalBackupUiRestoreWriterPausedError);
      expect(ordinaryWriter).not.toHaveBeenCalled();

      await expect(f.persist.persistRetryQueueForReload()).resolves.toBeUndefined();
      expect(f.retryQueuePersistNow).toHaveBeenCalledOnce();
    } finally {
      await barrier.release();
    }

    expect(readActiveLocalBackupUiRestoreWriters(owner)).toEqual([]);
    expect(localStorage.getItem(getLocalBackupUiRestoreQuiescenceSentinelStorageKey(owner))).toBeNull();
  });

  it('rejects a false retry-queue durability result through the active barrier', async () => {
    const f = fixture({ retryQueuePersistResult: false });
    const barrier = await f.persist.beginReloadCheckpointBarrier();
    try {
      await expect(f.persist.persistRetryQueueForReload())
        .rejects.toThrow('retry queue durability not confirmed');
      expect(f.retryQueuePersistNow).toHaveBeenCalledOnce();
    } finally {
      await barrier.release();
    }

    expect(readActiveLocalBackupUiRestoreWriters(owner)).toEqual([]);
    expect(localStorage.getItem(getLocalBackupUiRestoreQuiescenceSentinelStorageKey(owner))).toBeNull();
  });

  it('rejects retry-queue persistence after the owner changes during the barrier', async () => {
    const f = fixture();
    const barrier = await f.persist.beginReloadCheckpointBarrier();
    const originalOwner = owner;
    owner = crypto.randomUUID();
    try {
      await expect(f.persist.persistRetryQueueForReload())
        .rejects.toThrow('reload checkpoint barrier is required');
      expect(f.retryQueuePersistNow).not.toHaveBeenCalled();
    } finally {
      owner = originalOwner;
      await barrier.release();
    }

    expect(readActiveLocalBackupUiRestoreWriters(owner)).toEqual([]);
    expect(localStorage.getItem(getLocalBackupUiRestoreQuiescenceSentinelStorageKey(owner))).toBeNull();
  });

  it.each(['owner', 'incarnation'] as const)(
    'rejects a live %s change during the pre-write journal await before snapshot save',
    async (change) => {
      const f = fixture();
      const originalOwner = owner;
      const originalIncarnation = incarnation;
      const barrier = await f.persist.beginReloadCheckpointBarrier();
      const clearInspection = {
        status: 'clear',
        reason: 'NO_PREPARED_INTENT',
        entries: [],
      } as const;
      let releaseJournal!: (value: typeof clearInspection) => void;
      const journalGate = new Promise<typeof clearInspection>(resolve => {
        releaseJournal = resolve;
      });
      const inspectSpy = vi.spyOn(f.queue, 'inspectLocalMutationJournalForReload')
        .mockReturnValueOnce(journalGate);
      const saveSpy = vi.spyOn(f.snapshot, 'saveOfflineSnapshotAndWait');
      try {
        const pending = f.persist.persistLocalSnapshotForReload('pwa-version-reload');
        expect(inspectSpy).toHaveBeenCalledOnce();
        if (change === 'owner') owner = crypto.randomUUID();
        else incarnation += 1;
        releaseJournal(clearInspection);
        await expect(pending).rejects.toThrow('reload checkpoint owner or barrier changed');
        expect(saveSpy).not.toHaveBeenCalled();
      } finally {
        owner = originalOwner;
        incarnation = originalIncarnation;
        await barrier.release().catch(() => undefined);
      }
    },
  );

  it('rejects replacing the active reload barrier during the pre-write journal await', async () => {
    const f = fixture();
    const originalBarrier = await f.persist.beginReloadCheckpointBarrier();
    let replacementBarrier: Awaited<ReturnType<typeof f.persist.beginReloadCheckpointBarrier>> | null = null;
    const clearInspection = {
      status: 'clear',
      reason: 'NO_PREPARED_INTENT',
      entries: [],
    } as const;
    let releaseJournal!: (value: typeof clearInspection) => void;
    const journalGate = new Promise<typeof clearInspection>(resolve => {
      releaseJournal = resolve;
    });
    const inspectSpy = vi.spyOn(f.queue, 'inspectLocalMutationJournalForReload')
      .mockReturnValueOnce(journalGate);
    const saveSpy = vi.spyOn(f.snapshot, 'saveOfflineSnapshotAndWait');
    try {
      const pending = f.persist.persistLocalSnapshotForReload('pwa-version-reload');
      expect(inspectSpy).toHaveBeenCalledOnce();
      await originalBarrier.release();
      replacementBarrier = await f.persist.beginReloadCheckpointBarrier();
      releaseJournal(clearInspection);
      await expect(pending).rejects.toThrow('reload checkpoint owner or barrier changed');
      expect(saveSpy).not.toHaveBeenCalled();
    } finally {
      releaseJournal(clearInspection);
      await replacementBarrier?.release().catch(() => undefined);
      await originalBarrier.release().catch(() => undefined);
    }
  });

  it('keeps ordinary offline-snapshot writers blocked while snapshot admission is awaiting', async () => {
    const f = fixture();
    const barrier = await f.persist.beginReloadCheckpointBarrier();
    let releaseAdmission!: () => void;
    let admissionEntered!: () => void;
    const admissionGate = new Promise<void>(resolve => {
      releaseAdmission = resolve;
    });
    const entered = new Promise<void>(resolve => {
      admissionEntered = resolve;
    });
    const originalReserve = SnapshotDurableAuthority.prototype.reserve;
    const reserveSpy = vi.spyOn(SnapshotDurableAuthority.prototype, 'reserve')
      .mockImplementationOnce(async function (this: SnapshotDurableAuthority, candidate) {
        admissionEntered();
        await admissionGate;
        return originalReserve.call(this, candidate);
      });
    const persistPromise = f.persist.persistLocalSnapshotForReload('pwa-version-reload');
    try {
      await vi.waitFor(() => expect(reserveSpy).toHaveBeenCalledOnce());
      await entered;
      const ordinaryWriter = vi.fn(async () => 'ordinary');
      await expect(localBackupUiRestoreWriterQuiescence.runAsync(
        owner,
        'offline-snapshot',
        ordinaryWriter,
      )).rejects.toBeInstanceOf(LocalBackupUiRestoreWriterPausedError);
      expect(ordinaryWriter).not.toHaveBeenCalled();

      releaseAdmission();
      await expect(persistPromise).resolves.toBeUndefined();
      expect((await inspector().exportOwner(owner)).current).not.toBeNull();
    } finally {
      releaseAdmission();
      await persistPromise.catch(() => undefined);
      await barrier.release().catch(() => undefined);
    }
  });

  it('waits for a real committed-unsealed mutation and never advances snapshot authority concurrently', async () => {
    const f = fixture();
    let sealEntered!: () => void;
    let releaseSeal!: () => void;
    const entered = new Promise<void>(resolve => { sealEntered = resolve; });
    const gate = new Promise<void>(resolve => { releaseSeal = resolve; });
    const originalActivate = f.runtime.activate.bind(f.runtime);
    const mutationPromise = localBackupUiRestoreWriterQuiescence.runAsync(owner, 'action-queue', () => commitLocalMutation({
      projects: [f.project],
      intent: f.intent,
      guard: f.guard,
      runtime: {
        ...f.runtime,
        activate: async (...args) => {
          sealEntered();
          await gate;
          return originalActivate(...args);
        },
      },
    }));

    await entered;
    expect(await f.queue.inspectLocalMutationJournalForReload(owner)).toMatchObject({ status: 'pending', reason: 'CURRENT_UNSEALED_INTENT' });
    const before = await inspector().exportOwner(owner);

    let barrierSettled = false;
    const barrierPromise = f.persist.beginReloadCheckpointBarrier().then(barrier => {
      barrierSettled = true;
      return barrier;
    });
    await delay();
    expect(barrierSettled).toBe(false);
    expect((await inspector().exportOwner(owner)).current).toEqual(before.current);

    releaseSeal();
    expect(await mutationPromise).toMatchObject({ status: 'committed' });
    const barrier = await barrierPromise;
    try {
      expect((await inspector().exportOwner(owner)).current).toEqual(before.current);
      expect(await f.queue.inspectLocalMutationJournalForReload(owner)).toMatchObject({ status: 'clear', reason: 'NO_PREPARED_INTENT' });
    } finally {
      await barrier.release();
    }
  });
});
