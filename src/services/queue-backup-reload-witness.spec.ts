import { Injector, runInInjectionContext } from '@angular/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionQueueService } from './action-queue.service';
import { AppLifecycleReloadCoordinator } from './app-lifecycle-reload.coordinator';
import { AuthService } from './auth.service';
import { BeforeUnloadManagerService } from './before-unload-manager.service';
import { ChangeTrackerService } from './change-tracker.service';
import { LoggerService } from './logger.service';
import { actionFingerprints, deadLetterFingerprints, verifyReloadCheckpoint } from './local-reload-checkpoint.helpers';
import { QueueBackupService } from './queue-backup.service';
import { makeSnapshot } from './dock-cloud-sync.service.spec-helpers';
import { classifyFocusCloseRemoval, getDeadLetterRecoveryDigest } from './queue-backup-deadletter-write.helpers';
import { SentryAlertService } from './sentry-alert.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { SessionRuntimeResetRegistry } from './session-runtime-reset.service';
import { SyncCoordinatorConflictService } from './sync-coordinator-conflicts.service';
import { SyncCoordinatorService } from './sync-coordinator.service';
import { SyncCoordinatorPersistService } from './sync-coordinator-persist.service';
import { TabSyncService } from './tab-sync.service';
import { ToastService } from './toast.service';
import { DisasterBackupService } from './disaster-backup.service';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import { ProjectStateService } from './project-state.service';
import { ProjectDataService } from '../app/core/services/sync/project-data.service';
import { ProjectSaveFlightCoordinatorService } from '../app/core/services/sync/project-save-flight-coordinator.service';
import { ProjectSyncCursorService } from '../app/core/services/sync/project-sync-cursor.service';
import { RetryQueueService } from '../app/core/services/sync/retry-queue.service';
import { SyncStateService } from '../app/core/services/sync/sync-state.service';

const OWNER = 'user-1';
const OTHER_OWNER = 'user-2';
const LEGACY_RECORD_ID = 'nanoflow-queue-backup-v1';
const DB_NAME = 'nanoflow-queue-backup';
const STORE_NAME = 'queue-backup';

function createQueueBackupService(): QueueBackupService {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const injector = Injector.create({
    providers: [
      { provide: QueueBackupService, useClass: QueueBackupService },
      { provide: LoggerService, useValue: { category: () => logger } },
    ],
  });
  return injector.get(QueueBackupService);
}

async function putQueueBackupRecord(record: unknown): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function createPersistHarness() {
  let currentOwner = OWNER;
  let currentFence = `1:${OWNER}:`;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const queueBackup = createQueueBackupService();
  const injector = Injector.create({
    providers: [
      { provide: QueueBackupService, useValue: queueBackup },
      { provide: SyncCoordinatorPersistService, useClass: SyncCoordinatorPersistService },
      { provide: LoggerService, useValue: { category: () => logger } },
      { provide: ActionQueueService, useValue: { pendingActions: () => [], deadLetterQueue: () => [] } },
      { provide: AuthService, useValue: {
        currentUserId: () => currentOwner,
        captureAuthIdentityFence: () => currentFence,
      } },
      { provide: ChangeTrackerService, useValue: {} },
      { provide: ProjectStateService, useValue: {} },
      { provide: ToastService, useValue: {} },
      { provide: SentryAlertService, useValue: {} },
      { provide: ProjectDataService, useValue: {} },
      { provide: ProjectSaveFlightCoordinatorService, useValue: {} },
      { provide: ProjectSyncCursorService, useValue: {} },
      { provide: RetryQueueService, useValue: {} },
      { provide: SyncStateService, useValue: {} },
      { provide: TabSyncService, useValue: {} },
      { provide: SyncCoordinatorConflictService, useValue: {} },
      { provide: SessionRuntimeResetRegistry, useValue: { register: vi.fn() } },
    ],
  });
  const persist = injector.get(SyncCoordinatorPersistService);
  Object.assign(persist, {
    activeReloadCheckpointBarrier: {
      ownerUserId: OWNER,
      ownerFence: `1:${OWNER}:`,
      prepared: {},
    },
  });
  return {
    persist,
    queueBackup,
    changeOwner(owner = OTHER_OWNER, fence = `2:${owner}:`) {
      currentOwner = owner;
      currentFence = fence;
    },
  };
}

describe('QueueBackup strict reload witness', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('proves an empty owner store as verified-absent instead of treating null as empty', async () => {
    const service = createQueueBackupService();

    await expect(service.readReloadWitness(OWNER)).resolves.toEqual({
      status: 'verified',
      actionQueue: { status: 'verified-absent' },
      deadLetters: { status: 'verified-absent' },
    });
  });

  it('distinguishes verified absence of a Focus archive from an unreadable archive', async () => {
    const service = createQueueBackupService();
    await expect(service.readReloadWitness(OWNER, true)).resolves.toMatchObject({
      status: 'verified', focusConflictArchive: null,
    });
    await putQueueBackupRecord({ id: service.getFocusConflictArchiveRecordId(OWNER), schemaVersion: 999 });
    await expect(service.readReloadWitness(OWNER, true)).resolves.toMatchObject({ status: 'error' });
    await expect(service.readReloadWitness(OWNER)).resolves.toMatchObject({ status: 'verified' });
  });

  it('reads retained exact dismissal evidence after the failed row is removed', async () => {
    const service = createQueueBackupService();
    const expired = '2026-12-18T00:00:00.000Z';
    const record = {
      id: 'focus-session', userId: OWNER,
      startedAt: expired, endedAt: expired, updatedAt: expired,
      snapshot: makeSnapshot({ session: { ...makeSnapshot().session, focusSessionEndedAt: 42 } }),
      note: 'includes ",{}[] and \\ as literal text',
    };
    const action: QueuedAction = {
      id: 'close-action', operationId: 'close-operation', type: 'update', entityType: 'focus-session',
      entityId: record.id, payload: { record, sourceUserId: OWNER }, timestamp: 1, retryCount: 1,
    };
    const item: DeadLetterItem = { action, failedAt: expired, reason: 'retry-limit' };
    await putQueueBackupRecord({
      id: service.getDeadLetterBackupRecordId(OWNER), ownerUserId: OWNER, deadLetters: [item], savedAt: expired,
    });
    expect(await service.removeDeadLettersExactly([item], OWNER)).toEqual([]);
    const witness = await createQueueBackupService().readReloadWitness(OWNER, true);
    expect(witness).toMatchObject({
      status: 'verified', deadLetters: { status: 'verified-present', items: [] },
      deadLetterRemovalEvidence: [getDeadLetterRecoveryDigest(OWNER, item)],
    });
    if (witness.status !== 'verified') throw new Error('Missing removal witness');
    expect(classifyFocusCloseRemoval(witness.deadLetterRemovalEvidence ?? [], OWNER, record.id,
      'close-operation', 42, record)).toBe('exact');
    expect(classifyFocusCloseRemoval(witness.deadLetterRemovalEvidence ?? [], OTHER_OWNER, record.id,
      'close-operation', 42, record)).toBe('none');
  });

  it('keeps verified present records distinct from verified absence', async () => {
    const service = createQueueBackupService();
    await putQueueBackupRecord({
      id: service.getQueueBackupRecordId(OWNER),
      ownerUserId: OWNER,
      actions: [],
      savedAt: '2026-12-18T00:00:00.000Z',
    });

    await expect(service.readReloadWitness(OWNER)).resolves.toEqual({
      status: 'verified',
      actionQueue: { status: 'verified-present', items: [] },
      deadLetters: { status: 'verified-absent' },
    });
  });

  it('projects durable removals over stale display rows while preserving different failure evidence', async () => {
    const service = createQueueBackupService();
    const removed: DeadLetterItem = {
      action: {
        id: 'failed-operation', operationId: '00000000-0000-4000-8000-000000000019',
        type: 'delete', entityType: 'task', entityId: 'task-1',
        payload: { projectId: 'project-1', taskId: 'task-1', sourceUserId: OWNER },
        timestamp: 1, retryCount: 0, syncState: 'dead_letter',
      },
      failedAt: '2026-12-18T00:00:00.000Z', reason: 'first failure',
    };
    const newer = { ...removed, reason: 'newer failure evidence' };
    await putQueueBackupRecord({
      id: service.getDeadLetterBackupRecordId(OWNER), ownerUserId: OWNER,
      deadLetters: [removed, newer], savedAt: removed.failedAt,
    });
    await expect(service.removeDeadLettersExactly([removed], OWNER)).resolves.toEqual([newer]);

    await expect(service.filterArchivedFocusConflictDeadLetters(OWNER, [removed, newer])).resolves.toEqual([newer]);
  });

  it('classifies corrupt owner records as error instead of verified absence', async () => {
    const service = createQueueBackupService();
    await putQueueBackupRecord({
      id: service.getQueueBackupRecordId(OWNER),
      ownerUserId: OWNER,
      actions: 'not-an-array',
      savedAt: '2026-12-18T00:00:00.000Z',
    });

    await expect(service.readReloadWitness(OWNER)).resolves.toEqual({
      status: 'error',
      reason: 'corrupt-record',
    });
  });

  it('classifies an owner-scoped record carrying another owner as foreign-owner', async () => {
    const service = createQueueBackupService();
    await putQueueBackupRecord({
      id: service.getQueueBackupRecordId(OWNER),
      ownerUserId: OTHER_OWNER,
      actions: [],
      savedAt: '2026-12-18T00:00:00.000Z',
    });

    await expect(service.readReloadWitness(OWNER)).resolves.toEqual({
      status: 'foreign-owner',
    });
  });

  it('classifies corrupt dead-letter records as error instead of verified absence', async () => {
    const service = createQueueBackupService();
    await putQueueBackupRecord({
      id: service.getDeadLetterBackupRecordId(OWNER),
      ownerUserId: OWNER,
      deadLetters: 'not-an-array',
      savedAt: '2026-12-18T00:00:00.000Z',
    });

    await expect(service.readReloadWitness(OWNER)).resolves.toEqual({
      status: 'error',
      reason: 'corrupt-record',
    });
  });

  it('classifies a dead-letter record carrying another owner as foreign-owner', async () => {
    const service = createQueueBackupService();
    await putQueueBackupRecord({
      id: service.getDeadLetterBackupRecordId(OWNER),
      ownerUserId: OTHER_OWNER,
      deadLetters: [],
      savedAt: '2026-12-18T00:00:00.000Z',
    });

    await expect(service.readReloadWitness(OWNER)).resolves.toEqual({
      status: 'foreign-owner',
    });
  });

  it('classifies a present legacy record as legacy-ambiguous even when its array is empty', async () => {
    const service = createQueueBackupService();
    await putQueueBackupRecord({
      id: LEGACY_RECORD_ID,
      ownerUserId: OWNER,
      actions: [],
      savedAt: '2026-12-18T00:00:00.000Z',
    });

    await expect(service.readReloadWitness(OWNER)).resolves.toEqual({
      status: 'legacy-ambiguous',
    });
  });

  it('classifies IndexedDB read failures as error without claiming verified absence', async () => {
    const service = createQueueBackupService();
    vi.spyOn(IDBFactory.prototype, 'open').mockImplementationOnce(() => {
      throw new Error('IndexedDB denied');
    });

    await expect(service.readReloadWitness(OWNER)).resolves.toEqual({
      status: 'error',
      reason: 'read-error',
    });
  });
});

describe('SyncCoordinatorPersistService strict reload witness', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('maps verified absence from a real empty database to empty fingerprints', async () => {
    const { persist } = createPersistHarness();

    await expect(persist.readDurableQueueWitness(OWNER)).resolves.toEqual({
      actionQueue: [],
      deadLetters: [],
    });
  });

  it('maps verified present empty records to empty fingerprints without treating them as absent', async () => {
    const { persist, queueBackup } = createPersistHarness();
    await putQueueBackupRecord({
      id: queueBackup.getQueueBackupRecordId(OWNER),
      ownerUserId: OWNER,
      actions: [],
      savedAt: '2026-12-18T00:00:00.000Z',
    });
    await putQueueBackupRecord({
      id: queueBackup.getDeadLetterBackupRecordId(OWNER),
      ownerUserId: OWNER,
      deadLetters: [],
      savedAt: '2026-12-18T00:00:00.000Z',
    });

    await expect(persist.readDurableQueueWitness(OWNER)).resolves.toEqual({
      actionQueue: [],
      deadLetters: [],
    });
  });

  it('turns non-empty verified queue and dead-letter records into matching reload fingerprints', async () => {
    const { persist, queueBackup } = createPersistHarness();
    const queuedAction: QueuedAction = {
      id: '11111111-1111-4111-8111-111111111111',
      operationId: '22222222-2222-4222-8222-222222222222',
      type: 'update',
      entityType: 'task',
      entityId: '33333333-3333-4333-8333-333333333333',
      payload: {
        projectId: '44444444-4444-4444-8444-444444444444',
        task: {
          id: '33333333-3333-4333-8333-333333333333',
          title: 'Reload witness fixture',
          content: '',
          stage: 1,
          parentId: null,
          order: 0,
          rank: 0,
          status: 'active',
          x: 0,
          y: 0,
          displayId: '1',
          createdDate: '2026-12-18T00:00:00.000Z',
        },
      },
      timestamp: 1_700_000_000_000,
      retryCount: 0,
      syncState: 'pending_sync',
    };
    const deadLetter: DeadLetterItem = {
      action: queuedAction,
      failedAt: '2026-12-18T00:00:00.000Z',
      reason: 'restore-fixture',
    };
    await putQueueBackupRecord({
      id: queueBackup.getQueueBackupRecordId(OWNER),
      ownerUserId: OWNER,
      actions: [queuedAction],
      savedAt: '2026-12-18T00:00:00.000Z',
    });
    await putQueueBackupRecord({
      id: queueBackup.getDeadLetterBackupRecordId(OWNER),
      ownerUserId: OWNER,
      deadLetters: [deadLetter],
      savedAt: '2026-12-18T00:00:00.000Z',
    });

    const durable = await persist.readDurableQueueWitness(OWNER);
    expect(durable).toEqual({
      actionQueue: actionFingerprints([queuedAction]),
      deadLetters: deadLetterFingerprints([deadLetter]),
    });
    const proof = verifyReloadCheckpoint({
      ownerUserId: OWNER,
      ownerFence: `1:${OWNER}:`,
      localChangeVersion: 1,
      inputEpoch: 0,
      projects: '[]',
      actionQueue: durable.actionQueue!,
      retryQueue: [],
      deadLetters: durable.deadLetters!,
      cursors: {},
    }, {
      projects: '[]',
      actionQueue: durable.actionQueue,
      retryQueue: [],
      deadLetters: durable.deadLetters,
      cursors: {},
      metadata: true,
    });
    expect(proof).toMatchObject({ ok: true, actionQueueCount: 1, deadLetterCount: 1 });
  });

  it('reloads successfully when real empty-database evidence passes the reload checkpoint proof', async () => {
    const { persist } = createPersistHarness();
    const capturedWitness = {
      ownerUserId: OWNER,
      ownerFence: `1:${OWNER}:`,
      localChangeVersion: 1,
      inputEpoch: 0,
      projects: '[]',
      actionQueue: [],
      retryQueue: [],
      deadLetters: [],
      cursors: {},
    };
    const localCheckpoint = {
      projects: '[]',
      retryQueue: [],
      cursors: {},
      metadata: true,
    };
    const release = vi.fn(async () => undefined);
    const reload = vi.fn();
    const resetVersionPrompt = vi.fn();
    const warning = vi.fn();
    const suppressNextConfirmation = vi.fn();
    const captureMessage = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let durableReadCalls = 0;
    const syncCoordinator = {
      beginReloadCheckpointBarrier: vi.fn(async () => ({
        ownerUserId: OWNER,
        ownerFence: `1:${OWNER}:`,
        release,
      })),
      hasPendingLocalChanges: vi.fn(() => false),
      captureReloadWitness: vi.fn(async () => capturedWitness),
      persistRetryQueueForReload: vi.fn(async () => undefined),
      persistLocalSnapshotForReload: vi.fn(async () => undefined),
      readDurableQueueWitness: vi.fn(async () => {
        durableReadCalls += 1;
        return persist.readDurableQueueWitness(OWNER);
      }),
      isReloadWitnessStillCurrent: vi.fn(() => true),
      isReloadWitnessStillCurrentAfterBarrierRelease: vi.fn(() => true),
      flushPendingPersistToCloud: vi.fn(async () => true),
    };
    const coordinatorInjector = Injector.create({
      providers: [
        { provide: AppLifecycleReloadCoordinator, useClass: AppLifecycleReloadCoordinator },
        { provide: SyncCoordinatorService, useValue: syncCoordinator },
        { provide: LoggerService, useValue: { category: () => logger } },
        { provide: SentryLazyLoaderService, useValue: { captureMessage } },
        { provide: ToastService, useValue: { warning } },
        { provide: BeforeUnloadManagerService, useValue: {
          suppressNextConfirmation,
          clearSuppressedConfirmation: vi.fn(),
        } },
        { provide: ProjectStateService, useValue: { getProjectsWithCurrentData: () => [] } },
        { provide: DisasterBackupService, useValue: {
          buildLocalReloadCheckpoint: vi.fn(async () => localCheckpoint),
        } },
      ],
    });
    const coordinator = runInInjectionContext(
      coordinatorInjector,
      () => new AppLifecycleReloadCoordinator(),
    );
    Object.assign(coordinator, { reloadVersionPage: reload });

    await coordinator.triggerVersionReload(vi.fn(), resetVersionPrompt);

    expect(durableReadCalls).toBe(1);
    expect(reload).toHaveBeenCalledOnce();
    expect(resetVersionPrompt).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect(suppressNextConfirmation).toHaveBeenCalledOnce();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('fails closed when the strict read reports an unavailable or ambiguous state', async () => {
    const { persist, queueBackup } = createPersistHarness();
    vi.spyOn(queueBackup, 'readReloadWitness').mockResolvedValueOnce({ status: 'legacy-ambiguous' });

    await expect(persist.readDurableQueueWitness(OWNER)).resolves.toEqual({
      actionQueue: null,
      deadLetters: null,
    });
  });

  it('fails closed when the owner changes while the strict queue read is in flight', async () => {
    const { persist, queueBackup, changeOwner } = createPersistHarness();
    const originalRead = queueBackup.readReloadWitness.bind(queueBackup);
    vi.spyOn(queueBackup, 'readReloadWitness').mockImplementationOnce(async owner => {
      const evidence = await originalRead(owner);
      changeOwner();
      return evidence;
    });

    await expect(persist.readDurableQueueWitness(OWNER)).rejects.toThrow(/owner changed/i);
  });

  it('fails closed when the same owner enters a new auth fence during the read', async () => {
    const { persist, queueBackup, changeOwner } = createPersistHarness();
    const originalRead = queueBackup.readReloadWitness.bind(queueBackup);
    vi.spyOn(queueBackup, 'readReloadWitness').mockImplementationOnce(async owner => {
      const evidence = await originalRead(owner);
      changeOwner(OWNER, `2:${OWNER}:`);
      return evidence;
    });

    await expect(persist.readDurableQueueWitness(OWNER)).rejects.toThrow(/owner changed/i);
  });
});
