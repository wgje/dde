import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { TestBed } from '@angular/core/testing';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';

import { SYNC_CONFIG } from '../config';
import { ProjectDataService, RetryQueueService } from '../core-bridge';
import { ExternalSourceCacheService } from '../app/core/external-sources/external-source-cache.service';
import { ImportService } from './import.service';
import { ProjectStateService } from './project-state.service';
import { AttachmentUploadOutboxService } from './attachment-upload-outbox.service';
import { QueueBackupService } from './queue-backup.service';
import type { QueuedAction } from './action-queue.types';
import { ActionQueueStorageService } from './action-queue-storage.service';
import { ConflictStorageService, type ConflictRecord } from './conflict-storage.service';
import { BackupDataSafetyMetadataRestoreService } from './backup-data-safety-metadata-restore.service';
import { IndexedDBService } from '../app/core/state/persistence';
import { SyncStateService } from '../app/core/services/sync/sync-state.service';
import { TombstoneService } from '../app/core/services/sync/tombstone.service';
import { createOfflineCommandStore } from './sync/offline-command-store';
import {
  quarantineAttachmentCleanupEvidence,
  readAttachmentCleanupQuarantineEnvelope,
} from './attachment-cleanup-quarantine.helpers';
import { captureLocalBackupUiRestorePreImage } from './local-backup-ui-restore-pre-image.service';
import { readLocalStateRestoreSnapshot } from './data-safety-indexeddb-local-state';
import type { OfflineCommandStoreExport } from './sync/offline-command-store';
import { LocalBackupUiBlackBoxRestoreService } from './local-backup-ui-black-box-restore.service';
import type { LocalBackupUiBlackBoxRestoreSnapshot } from './local-backup-ui-black-box-restore.types';
import { convertBackupDataToExportData } from './import-backup-conversion.helpers';
import { buildRetryQueueRemovalFenceStorageKey } from '../app/core/services/sync/retry-queue-fingerprint';
import {
  LOCAL_BACKUP_UI_RESTORE_STAGES,
  type LocalBackupUiRestoreAuthorityWitness,
  type LocalBackupUiRestoreMarker,
  type LocalBackupUiRestoreStage,
} from './local-backup-ui-restore-types';
import type { LocalBackupUiRestoreStageOperationContext } from './local-backup-ui-restore-stage-protocol';
import type {
  LocalBackupUiRestoreActionQueuePreImage,
  LocalBackupUiRestoreRetryQueuePreImage,
  LocalBackupUiRestoreStageSnapshots,
} from './local-backup-ui-restore-stage-snapshots';
import {
  captureLocalMutationRecoveryStoreSnapshot,
  exportLocalMutationRecoveryEvidence,
} from './local-mutation-data-safety-bridge';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import {
  deleteQueueBackupOwnerRecord,
  readQueueBackupRows,
  seedPreparedLocalMutationJournal,
  writeQueueBackupRows,
} from './local-mutation-recovery-full-backup.spec-helpers';
import {
  ownerScopedLegacyRetryReviewArchiveStorageKey,
  serializeLegacyRetryReviewArchiveMarks,
  type LegacyRetryReviewArchiveMark,
} from './legacy-retry-review-backup.helpers';
import {
  LocalBackupUiRestoreStageService,
  createLocalBackupUiRestoreStageOperations,
  type LocalBackupUiRestoreStageEffect,
} from './local-backup-ui-restore-stage.service';
import {
  registerLocalBackupUiRestoreProjectLocalStateSpecs,
} from './local-backup-ui-restore-project-local-state.spec-helpers';

const OWNER_USER_ID = 'restore-owner';
const RESTORE_RUN_ID = '11111111-1111-4111-8111-111111111111';
const SOURCE_DIGEST = `sha256:${'a'.repeat(64)}`;
const ACTION_QUEUE_RESTORE_IDENTITY = {
  ownerUserId: OWNER_USER_ID,
  restoreRunId: RESTORE_RUN_ID,
  participant: 'action-queue' as const,
  sourceDigest: SOURCE_DIGEST,
  token: '22222222-2222-4222-8222-222222222222',
  recordId: `queue-backup:${OWNER_USER_ID}`,
  identityDigest: `sha256:${'b'.repeat(64)}`,
  receiptId: `queue-backup-personal-restore-receipt:v2:${'b'.repeat(64)}`,
};

describe('createLocalBackupUiRestoreStageOperations', () => {
  beforeEach(() => {
    // The shared-worker lane reuses fake-indexeddb/auto across files; each marker starts from its own durable image.
    vi.stubGlobal('indexedDB', new IDBFactory());
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  it('accepts cleanup evidence as inspect-only metadata for the strict restore stage', () => {
    const service = makeStageService();
    const backup = makeConflictBackup();
    backup.localState = {
      ...backup.localState,
      attachmentCleanupOutbox: [{
        source: 'cleanup-outbox',
        ownerUserId: OWNER_USER_ID,
        path: OWNER_USER_ID + '/project-1/task-1/file.png',
        operationId: 'cleanup-operation-1',
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:01:00.000Z',
        sequence: 6,
        attemptCount: 2,
        bucketName: 'evidence-bucket',
      }],
    };

    expect(() => service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    })).not.toThrow();
  });

  it('rejects malformed local mutation recovery evidence before project restore writes', async () => {
    const prepareLocalBackupRestorePlan = vi.fn(async () => ({
      projects: [],
      externalSourceLinks: [],
      importedCount: 0,
    }));
    const projectState = {
      getProjectsWithCurrentData: vi.fn(() => []),
      updateProjects: vi.fn(),
    };
    const service = makeStageService(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      projectState,
      { prepareLocalBackupRestorePlan },
    );
    const backup = makeConflictBackup();
    backup.localState = {
      ...backup.localState,
      localMutationRecovery: {
        schemaVersion: 1,
        ownerUserId: OWNER_USER_ID,
        evidence: [{ binding: 'sha256:tampered' }],
      },
    };
    const marker = makeStageMarker();
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);

    await expect(operations.apply('projects', makeContext(marker)))
      .rejects.toThrow(/local mutation recovery/i);
    expect(prepareLocalBackupRestorePlan).not.toHaveBeenCalled();
    expect(projectState.updateProjects).not.toHaveBeenCalled();
  });

  it('restores local mutation recovery evidence inspect-only and rolls the store back with CAS', async () => {
    const seeded = await seedPreparedLocalMutationJournal(OWNER_USER_ID, { withUndefined: true });
    const recovery = await exportLocalMutationRecoveryEvidence(OWNER_USER_ID);
    expect(recovery).toBeDefined();
    const authority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory });
    let committedCurrent: { candidateId: string; ordinal: number } | null;
    try {
      await authority.commit({ ownerUserId: OWNER_USER_ID, candidateId: seeded.candidateId });
      committedCurrent = await authority.readCommittedCurrent(OWNER_USER_ID);
    } finally {
      authority.close();
    }
    expect(committedCurrent).toMatchObject({ candidateId: seeded.candidateId });

    await deleteQueueBackupOwnerRecord(OWNER_USER_ID);
    const prefix = `__local-mutation-inspect:${encodeURIComponent(OWNER_USER_ID)}:`;
    const originalRow = {
      id: `${prefix}original`,
      kind: 'local-mutation-inspect',
      schemaVersion: 1,
      ownerUserId: OWNER_USER_ID,
      marker: 'original-before-restore',
    };
    await writeQueueBackupRows([originalRow]);
    const originalQueueRowIds = (await readQueueBackupRows())
      .map(row => (row as { id?: unknown }).id)
      .filter((id): id is string => typeof id === 'string')
      .sort();
    const recoverySnapshot = await captureLocalMutationRecoveryStoreSnapshot(
      OWNER_USER_ID,
      recovery,
    );
    expect(recoverySnapshot.rows).toEqual([originalRow]);
    expect(recoverySnapshot.expectedWrites).toHaveLength(1);

    const marker = makeStageMarker();
    const actionQueuePreImage = marker.preImage.actionQueue as unknown as LocalBackupUiRestoreActionQueuePreImage;
    actionQueuePreImage.localMutationRecoveryStoreSnapshot = recoverySnapshot;
    const backup = makeConflictBackup();
    backup.localState = {
      ...backup.localState,
      localMutationRecovery: recovery,
    };
    const participant = makeActionQueueRestore();
    const operations = makeStageService().createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup,
      existingProjects: [],
      actionQueueRestore: participant,
    });
    operations.decodePreImage(marker);
    const context = makeContext(marker);

    await operations.apply('action-queue', context);
    await operations.verifyApplied('action-queue', context);
    const importedId = recoverySnapshot.expectedWrites?.[0];
    const afterApply = await readQueueBackupRows();
    expect(afterApply).toEqual(expect.arrayContaining([originalRow, importedId]));
    expect(afterApply.some(row => (row as { id?: unknown }).id === `queue-backup:${OWNER_USER_ID}`)).toBe(false);
    expect(participant.confirmPrepared).toHaveBeenCalledOnce();

    const concurrentRow = {
      id: `${prefix}concurrent`,
      kind: 'local-mutation-inspect',
      schemaVersion: 1,
      ownerUserId: OWNER_USER_ID,
      marker: 'written-during-restore',
    };
    await writeQueueBackupRows([concurrentRow]);
    await operations.rollback('action-queue', context);

    const afterRollback = await readQueueBackupRows();
    expect(afterRollback.map(row => (row as { id?: unknown }).id).sort())
      .toEqual([...originalQueueRowIds, concurrentRow.id].sort());
    expect(afterRollback).not.toEqual(expect.arrayContaining([importedId]));
    expect(participant.rollback).toHaveBeenCalledOnce();

    const verifyAuthority = new SnapshotDurableAuthority({ indexedDB: indexedDB as IDBFactory });
    try {
      expect(await verifyAuthority.readCommittedCurrent(OWNER_USER_ID))
        .toMatchObject({ candidateId: seeded.candidateId, ordinal: committedCurrent?.ordinal });
    } finally {
      verifyAuthority.close();
    }
  });

  it('rejects new-format incomplete RetryQueue coverage before creating stage operations', () => {
    const service = makeStageService();
    const backup = makeConflictBackup();
    backup.localState = {
      ...backup.localState,
      retryQueue: [],
      retryQueueCoverage: {
        schemaVersion: 1,
        ownerUserId: OWNER_USER_ID,
        retryQueueContainsMemoryRows: false,
        ownerComplete: false,
        disk: { indexedDB: 'parsed', localStorage: 'parsed' },
        memory: {
          source: 'memory',
          status: 'partial',
          ownerScoped: false,
          complete: false,
          ownerComplete: false,
          provider: {
            schemaVersion: 1,
            status: 'active',
            scopeId: 'memory-scope-1',
            scopeKind: 'environment',
            scopeGeneration: 1,
            registrationEpoch: 1,
            registrationCount: 1,
            activeProviderCount: 1,
            requestedScopeProviderCount: 1,
          },
          restorable: false,
          mergedIntoRestorableQueue: false,
          itemCount: 1,
          ownerItemCount: 0,
          foreignItemCount: 1,
          unknownOwnerItemCount: 0,
          unsupportedItemCount: 0,
          memoryOnlyItemCount: 0,
          conflictCount: 0,
          unprovableItemCount: 0,
          fullRecoveryEligible: false,
          preservationFailure: null,
        },
        foreign: {
          status: 'present',
          memoryItemCount: 1,
          indexedDBItemCount: 1,
          localStorageItemCount: 1,
          consistent: true,
          excludedFromOwnerProjection: true,
          payloadIncluded: false,
        },
        removalFences: {
          source: 'localStorage',
          storageKeyPrefix: 'nanoflow.retry-queue.removal-fence.',
          scanStatus: 'missing',
          ownerScoped: true,
          complete: true,
          stable: true,
          scannedKeyCount: 0,
          ownerEntryCount: 0,
          pendingOwnerEntryCount: 0,
          settledOwnerEntryCount: 0,
          foreignEntryCount: 0,
          malformedEntryCount: 0,
          readErrorCount: 0,
          legacyGlobalPresent: false,
        },
      },
    };

    expect(() => service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    })).toThrow(/RetryQueue/i);
  });

  it('binds all seven stages to durable read-back and their exact rollback slots', async () => {
    const snapshots = makeSnapshots();
    const calls: string[] = [];
    const durable = new Map<LocalBackupUiRestoreStage, unknown>();
    const effects = Object.fromEntries(LOCAL_BACKUP_UI_RESTORE_STAGES.map(stage => [
      stage,
      makeEffect(stage, calls, durable),
    ])) as Record<LocalBackupUiRestoreStage, LocalBackupUiRestoreStageEffect>;
    const operations = createLocalBackupUiRestoreStageOperations({} as never, {
      decodePreImage: vi.fn(() => snapshots),
      effects,
    });
    const context = makeContext();

    operations.decodePreImage({} as LocalBackupUiRestoreMarker);
    for (const stage of LOCAL_BACKUP_UI_RESTORE_STAGES) {
      await operations.apply(stage, context);
      await operations.verifyApplied(stage, context);
    }
    for (const stage of [...LOCAL_BACKUP_UI_RESTORE_STAGES].reverse()) {
      await operations.rollback(stage, context);
      await operations.verifyRolledBack(stage, context);
    }

    expect(calls).toEqual(LOCAL_BACKUP_UI_RESTORE_STAGES.flatMap(stage => [
      `apply:${stage}`,
      `read:${stage}`,
      `read:${stage}`,
    ]).concat([...LOCAL_BACKUP_UI_RESTORE_STAGES].reverse().flatMap(stage => [
      `restore:${stage}:${String(snapshotForStage(snapshots, stage))}`,
      `read:${stage}`,
    ])));
  });

  it('prepares project restore against authoritative Store entities instead of settings shells', async () => {
    const authoritativeProject = {
      id: 'project-1',
      name: 'Project 1',
      description: '',
      createdDate: '2026-07-27T00:00:00.000Z',
      updatedAt: '2026-07-27T00:00:00.000Z',
      version: 1,
      tasks: [{ id: 'task-1', content: 'authoritative task content' }],
      connections: [{ id: 'connection-1' }],
    };
    const shellProject = { ...authoritativeProject, tasks: [], connections: [] };
    const data = {} as never;
    const prepareLocalBackupRestorePlan = vi.fn(async () => ({
      projects: [],
      externalSourceLinks: [],
      importedCount: 0,
    }));
    const projectState = {
      getProjectsWithCurrentData: vi.fn(() => [authoritativeProject]),
      updateProjects: vi.fn(() => {
        throw new Error('stop after project plan capture');
      }),
    } as unknown as Pick<ProjectStateService, 'getProjectsWithCurrentData' | 'updateProjects'>;
    const service = makeStageService(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      projectState,
      { prepareLocalBackupRestorePlan },
    );
    const marker = makeStageMarker();
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data,
      backup: makeConflictBackup(),
      existingProjects: [shellProject as never],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);

    await expect(operations.apply('projects', makeContext(marker)))
      .rejects.toThrow('stop after project plan capture');

    expect(prepareLocalBackupRestorePlan).toHaveBeenCalledWith(
      data,
      [authoritativeProject],
      expect.any(Function),
    );
  });

  it('rejects foreign pending snapshot inspection evidence before project restore side effects', async () => {
    const prepareLocalBackupRestorePlan = vi.fn(async () => ({ projects: [], externalSourceLinks: [], importedCount: 0 }));
    const projectState = { getProjectsWithCurrentData: vi.fn(() => []), updateProjects: vi.fn() };
    const service = makeStageService(undefined, undefined, undefined, undefined, undefined, projectState, { prepareLocalBackupRestorePlan });
    const backup = makeConflictBackup();
    backup.localState!.offlineSnapshot = { pendingWrites: [{
      id: '12345678-1234-4234-8234-123456789abc', ownerUserId: 'different-owner', savedAt: '2026-12-06T00:00:00Z',
      payload: JSON.stringify({ ownerUserId: 'different-owner', savedAt: '2026-12-06T00:00:00Z', projects: [] }), state: 'failed', reason: 'write-failed',
    }] };
    const marker = makeStageMarker();
    const operations = service.createOperations({ ownerUserId: OWNER_USER_ID, data: {} as never, backup,
      existingProjects: [], actionQueueRestore: makeActionQueueRestore() });
    operations.decodePreImage(marker);
    await expect(operations.apply('projects', makeContext(marker))).rejects.toThrow('owner mismatch');
    expect(prepareLocalBackupRestorePlan).not.toHaveBeenCalled(); expect(projectState.updateProjects).not.toHaveBeenCalled();
  });

  it('fails closed on read-back drift and when apply is attempted before decoding', async () => {
    const snapshots = makeSnapshots();
    const durable = new Map<LocalBackupUiRestoreStage, unknown>();
    const effects = Object.fromEntries(LOCAL_BACKUP_UI_RESTORE_STAGES.map(stage => [
      stage,
      makeEffect(stage, [], durable),
    ])) as Record<LocalBackupUiRestoreStage, LocalBackupUiRestoreStageEffect>;
    const operations = createLocalBackupUiRestoreStageOperations({} as never, {
      decodePreImage: () => snapshots,
      effects,
    });
    const context = makeContext();

    await expect(operations.apply('projects', context)).rejects.toThrow(/pre-image/i);
    operations.decodePreImage({} as LocalBackupUiRestoreMarker);
    await operations.apply('projects', context);
    durable.set('projects', { drifted: true });
    await expect(operations.verifyApplied('projects', context)).rejects.toThrow(/read-back/i);
  });

  it('delegates the action-queue stage to the prepared QueueBackup participant only', async () => {
    const legacyQueueBackup = {
      updateQueue: vi.fn(async (
        _ownerUserId: string,
        updater: (queue: QueuedAction[], context: { recordFound: boolean }) => QueuedAction[],
      ) => updater([], { recordFound: false })),
    };
    const participant = {
      confirmPrepared: vi.fn(async () => 1),
      rollback: vi.fn(async () => undefined),
    };
    const marker = makeStageMarker();
    const service = makeStageService(undefined, undefined, legacyQueueBackup);
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: { localState: { actionQueue: [makeQueuedAction()] } } as never,
      existingProjects: [],
      actionQueueRestore: participant,
    } as never);
    operations.decodePreImage(marker);

    await operations.apply('action-queue', makeContext(marker));
    await operations.rollback('action-queue', makeContext(marker));

    expect(participant.confirmPrepared).toHaveBeenCalledTimes(1);
    expect(participant.rollback).toHaveBeenCalledTimes(1);
    expect(legacyQueueBackup.updateQueue).not.toHaveBeenCalled();
  });

  it('binds the durable Black Box snapshot while decoding recovery operations', () => {
    const marker = makeStageMarker();
    const snapshot = marker.preImage.blackBox as unknown as LocalBackupUiBlackBoxRestoreSnapshot;
    const blackBoxRestore = {
      decode: vi.fn(() => snapshot),
      apply: vi.fn(),
      read: vi.fn(),
      rollback: vi.fn(),
    };
    const service = makeStageService(undefined, undefined, undefined, blackBoxRestore);
    const operations = service.createRecoveryOperations(OWNER_USER_ID, {
      confirmPrepared: vi.fn(),
      rollback: vi.fn(),
    });

    operations.decodePreImage(marker);

    expect(blackBoxRestore.decode).toHaveBeenCalledOnce();
    expect(blackBoxRestore.decode).toHaveBeenCalledWith(
      snapshot,
      OWNER_USER_ID,
      marker.source.checksum,
    );
  });

  it('retains offline command-store pre-image through staged metadata rollback', async () => {
    const commandStoreExport: OfflineCommandStoreExport = {
      schemaVersion: 1, ownerUserId: OWNER_USER_ID,
      projections: [], commands: [], audits: [], quarantine: [], conflictEvidence: [],
    };
    const restoredCommandStoreExport: OfflineCommandStoreExport = {
      ...commandStoreExport,
      commands: [{
        key: `${OWNER_USER_ID}:command:restored`, ownerUserId: OWNER_USER_ID,
        operationId: 'restored', entityType: 'task', entityId: 'task-1', command: {},
        status: 'pending', createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z', schemaVersion: 1,
      }],
    };
    const currentMetadata = { ...makeSnapshots().metadata, offlineCommandStoreExport: restoredCommandStoreExport };
    const readCurrent = vi.fn(async () => currentMetadata);
    const replaceAtomically = vi.fn(async () => undefined);
    const metadataRestore = { readCurrent, replaceAtomically } as unknown as Pick<
      BackupDataSafetyMetadataRestoreService, 'readCurrent' | 'replaceAtomically'
    >;
    const service = makeStageService(undefined, undefined, undefined, undefined, undefined, undefined, undefined, metadataRestore);
    const marker = makeStageMarker();
    marker.preImage.metadata = { ...(marker.preImage.metadata as Record<string, unknown>), offlineCommandStoreExport: commandStoreExport } as never;
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: { localState: { dataSafety: { offlineCommandStore: restoredCommandStoreExport } } } as never,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);

    await operations.rollback('metadata', makeContext(marker));

    expect(readCurrent).toHaveBeenCalledWith(OWNER_USER_ID, new Set(), expect.any(Function), { captureOfflineCommandStore: true });
    expect(replaceAtomically).toHaveBeenCalledWith(
      OWNER_USER_ID,
      expect.objectContaining({ offlineCommandStoreExport: commandStoreExport }),
      expect.objectContaining({ offlineCommandStoreExport: restoredCommandStoreExport }),
      expect.any(Function),
    );
  });

  it('rolls retryQueue back from the marker footprint instead of runtime BackupData', async () => {
    const markerItem = makeRetryQueueItem(
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    );
    const runtimeBackupItem = makeRetryQueueItem(
      '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666',
    );
    const marker = makeStageMarker(markerItem);
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
      version: 1,
      items: [markerItem, runtimeBackupItem],
    }));
    const service = makeStageService();
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: { localState: { retryQueue: [runtimeBackupItem] } } as never,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);

    try {
      await operations.rollback('retry-queue', makeContext(marker));

      expect(readRetryQueueLocalStorageItems()).toEqual([runtimeBackupItem]);
    } finally {
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('verifies retryQueue rollback against durable items instead of the savedAt timestamp', async () => {
    const markerItem = makeRetryQueueItem(
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    );
    const runtimeBackupItem = makeRetryQueueItem(
      '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666',
    );
    const marker = makeStageMarker(markerItem);
    const retryQueuePreImage = marker.preImage.retryQueue as Record<string, unknown>;
    marker.preImage.retryQueue = {
      ...retryQueuePreImage,
      indexedDb: [],
      localStorage: JSON.stringify({
        version: 1,
        items: [runtimeBackupItem],
        savedAt: '2026-07-27T00:00:00.000Z',
      }),
    };
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
      version: 1,
      items: [markerItem, runtimeBackupItem],
      savedAt: '2026-07-27T00:05:00.000Z',
    }));
    const service = makeStageService();
    const operations = service.createRecoveryOperations(OWNER_USER_ID, makeActionQueueRestore());
    operations.decodePreImage(marker);

    try {
      await operations.rollback('retry-queue', makeContext(marker));
      await operations.verifyRolledBack('retry-queue', makeContext(marker));

      expect(readRetryQueueLocalStorageItems()).toEqual([runtimeBackupItem]);
    } finally {
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('applies retryQueue from the marker footprint instead of runtime BackupData', async () => {
    const markerItems = [
      makeRetryQueueItem(
        '33333333-3333-4333-8333-333333333333',
        '44444444-4444-4444-8444-444444444444',
      ),
      makeRetryQueueItem(
        '55555555-5555-4555-8555-555555555555',
        '66666666-6666-4666-8666-666666666666',
      ),
    ];
    const runtimeBackupItem = makeRetryQueueItem(
      '77777777-7777-4777-8777-777777777777',
      '88888888-8888-4888-8888-888888888888',
    );
    const marker = makeStageMarker(...markerItems);
    marker.state = 'restoring';
    const validationNow = markerItems[0]!.createdAt + 1;
    const retryQueue = {
      MAX_RETRIES: Number.MAX_SAFE_INTEGER,
      restoreFromBackupItems: vi.fn(async () => markerItems.length),
    };
    const service = makeStageService(retryQueue);
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: { localState: { retryQueue: [runtimeBackupItem] } } as never,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(validationNow);

    try {
      await operations.apply('retry-queue', makeContext(marker));

      expect(retryQueue.restoreFromBackupItems).toHaveBeenCalledWith(
        markerItems,
        OWNER_USER_ID,
        { validationNow, terminalEvidence: 'forbid' },
      );
      expect(retryQueue.restoreFromBackupItems).not.toHaveBeenCalledWith(
        [runtimeBackupItem],
        OWNER_USER_ID,
      );
    } finally {
      nowSpy.mockRestore();
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('preserves a backup removal fence journal and blocks queue restore instead of bypassing fences', async () => {
    const item = makeRetryQueueItem(
      '99999999-9999-4999-8999-999999999999',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    const record = {
      schemaVersion: 1 as const,
      ownerUserId: OWNER_USER_ID,
      queueId: 'queue-restore-fence',
      digest: '2'.repeat(64),
      generation: 1,
      state: 'settled' as const,
      recordedAt: 88,
    };
    const storageKey = buildRetryQueueRemovalFenceStorageKey(record);
    const raw = JSON.stringify(record, null, 2);
    const journal = {
      schemaVersion: 1 as const,
      source: 'localStorage' as const,
      storageKeyPrefix: 'nanoflow.retry-queue.removal-fences.v1.',
      ownerUserId: OWNER_USER_ID,
      capturedAt: '2026-12-16T00:00:00.000Z',
      entries: [{ source: 'per-key' as const, storageKey, raw, record }],
      coverage: {
        source: 'localStorage' as const,
        storageKeyPrefix: 'nanoflow.retry-queue.removal-fences.v1.',
        scanStatus: 'parsed' as const,
        ownerScoped: true,
        complete: true,
        stable: true,
        scannedKeyCount: 1,
        ownerEntryCount: 1,
        pendingOwnerEntryCount: 0,
        settledOwnerEntryCount: 1,
        foreignEntryCount: 0,
        malformedEntryCount: 0,
        readErrorCount: 0,
        legacyGlobalPresent: false,
      },
    };
    const restoreJournal = vi.fn(() => ({ restored: 1, alreadyPresent: 0 }));
    const restoreFromBackupItems = vi.fn(async () => 1);
    const retryQueue = {
      MAX_RETRIES: Number.MAX_SAFE_INTEGER,
      restoreFromBackupItems,
      restorePersistedRetryQueueRemovalFenceJournal: restoreJournal,
      classifyRetryQueueRestoreCandidate: vi.fn(() => 'matched' as const),
      getOwnerRetryQueueRemovalFenceSnapshot: () => ({
        records: [{ storageKey, raw, record }],
        capacity: { malformedEntries: 0 },
      }),
    };
    const service = makeStageService(retryQueue);
    const marker = makeStageMarker(item);
    marker.state = 'restoring';
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: {
        localState: {
          retryQueue: [item],
          retryQueueRemovalFenceJournal: journal,
        },
      } as never,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(item.createdAt + 1);
    try {
      await expect(operations.apply('retry-queue', makeContext(marker))).rejects.toThrow(/移除围栏/);

      expect(restoreJournal).toHaveBeenCalledWith([{ storageKey, raw }], OWNER_USER_ID);
      expect(restoreFromBackupItems).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('allows an unmatched new retry item despite unrelated lifetime settled removal history', async () => {
    const item = makeRetryQueueItem(
      '91919191-9191-4919-8919-919191919191',
      '92929292-9292-4929-8929-929292929292',
    );
    const historicalFence = {
      storageKey: 'nanoflow.retry-queue.removal-fences.v1.settled.historical',
      raw: '{"schemaVersion":1,"ownerUserId":"restore-owner","queueId":"old-queue","digest":"3'.concat('3'.repeat(63), '","generation":1,"state":"settled","recordedAt":1}'),
      record: {
        schemaVersion: 1 as const,
        ownerUserId: OWNER_USER_ID,
        queueId: 'old-queue',
        digest: '3'.repeat(64),
        generation: 1,
        state: 'settled' as const,
        recordedAt: 1,
      },
    };
    const classifyRetryQueueRestoreCandidate = vi.fn(() => 'unmatched' as const);
    const restoreFromBackupItems = vi.fn(async () => 1);
    const retryQueue = {
      MAX_RETRIES: Number.MAX_SAFE_INTEGER,
      restoreFromBackupItems,
      classifyRetryQueueRestoreCandidate,
      getOwnerRetryQueueRemovalFenceSnapshot: () => ({
        records: [historicalFence],
        capacity: { malformedEntries: 0 },
      }),
    };
    const service = makeStageService(retryQueue);
    const marker = makeStageMarker(item);
    marker.state = 'restoring';
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: { localState: { retryQueue: [item] } } as never,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(item.createdAt + 1);
    try {
      await expect(operations.apply('retry-queue', makeContext(marker))).resolves.toBe(1);
      expect(classifyRetryQueueRestoreCandidate).toHaveBeenCalledWith(item, OWNER_USER_ID);
      expect(restoreFromBackupItems).toHaveBeenCalledWith(
        [item],
        OWNER_USER_ID,
        expect.objectContaining({ validationNow: item.createdAt + 1, terminalEvidence: 'forbid' }),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('restores review-only items into the owner bucket and includes them in durable read-back', async () => {
    const ownerReview = makeLegacyReviewItem('retry-review-current', 'operation-review-current');
    const backupReview = makeLegacyReviewItem('retry-review-backup', 'operation-review-backup');
    const foreignReview = makeLegacyReviewItem(
      'retry-review-foreign',
      'operation-review-foreign',
      'other-owner',
    );
    const ownerKey = `nanoflow.retry-queue.legacy-review.${OWNER_USER_ID}`;
    const foreignKey = 'nanoflow.retry-queue.legacy-review.other-owner';
    localStorage.setItem(ownerKey, JSON.stringify([ownerReview]));
    localStorage.setItem(foreignKey, JSON.stringify([foreignReview]));

    const restoreFromBackupItems = vi.fn(async () => 0);
    const service = makeStageService({
      MAX_RETRIES: Number.MAX_SAFE_INTEGER,
      restoreFromBackupItems,
    });
    const marker = makeStageMarker();
    marker.state = 'restoring';
    marker.phase = 'retry-queue';
    marker.preImage.retryQueue = {
      schemaVersion: 3,
      indexedDb: null,
      localStorage: null,
      legacyReviewLocalStorageValue: JSON.stringify([ownerReview]),
      restoredItems: [],
    };
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: { localState: { retryQueue: [], legacyRetryReview: [backupReview] } } as never,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);

    try {
      await operations.apply('retry-queue', makeContext(marker));
      await operations.verifyApplied('retry-queue', makeContext(marker));

      expect(restoreFromBackupItems).toHaveBeenCalledWith([], OWNER_USER_ID, expect.any(Object));
      expect(JSON.parse(localStorage.getItem(ownerKey) ?? '[]'))
        .toEqual([ownerReview, backupReview]);
      expect(localStorage.getItem(foreignKey)).toBe(JSON.stringify([foreignReview]));
      expect(localStorage.getItem('nanoflow.retry-queue')).toBeNull();
    } finally {
      localStorage.removeItem(ownerKey);
      localStorage.removeItem(foreignKey);
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('fails closed on review owner mismatch and restores the marker review bytes during compensation', async () => {
    const review = makeLegacyReviewItem('retry-review-owner', 'operation-review-owner');
    const incoming = makeLegacyReviewItem('retry-review-incoming', 'operation-review-incoming');
    const foreign = makeLegacyReviewItem(
      'retry-review-foreign',
      'operation-review-foreign',
      'other-owner',
    );
    const ownerKey = `nanoflow.retry-queue.legacy-review.${OWNER_USER_ID}`;
    const foreignKey = 'nanoflow.retry-queue.legacy-review.other-owner';
    localStorage.setItem(ownerKey, JSON.stringify([review]));
    localStorage.setItem(foreignKey, JSON.stringify([foreign]));
    const setItem = vi.spyOn(localStorage, 'setItem');
    const service = makeStageService();

    expect(() => service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: { localState: { retryQueue: [], legacyRetryReview: [foreign] } } as never,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    })).toThrow(/ownerUserId/);
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();

    const marker = makeStageMarker();
    marker.state = 'restoring';
    marker.phase = 'retry-queue';
    marker.preImage.retryQueue = {
      schemaVersion: 3,
      indexedDb: null,
      localStorage: null,
      legacyReviewLocalStorageValue: JSON.stringify([review]),
      restoredItems: [],
    };
    localStorage.setItem(ownerKey, JSON.stringify([review, incoming]));
    const recovery = service.createRecoveryOperations(OWNER_USER_ID, makeActionQueueRestore());
    recovery.decodePreImage(marker);

    try {
      await recovery.rollback('retry-queue', makeContext(marker));

      expect(JSON.parse(localStorage.getItem(ownerKey) ?? '[]')).toEqual([review]);
      expect(localStorage.getItem(foreignKey)).toBe(JSON.stringify([foreign]));
    } finally {
      localStorage.removeItem(ownerKey);
      localStorage.removeItem(foreignKey);
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('detects v4 legacy archive-only drift in applied and rollback durable read-back', async () => {
    const originalMark = makeLegacyReviewArchiveMark('a');
    const currentMark = makeLegacyReviewArchiveMark('b');
    const incomingMark = makeLegacyReviewArchiveMark('c');
    const originalArchive = serializeLegacyRetryReviewArchiveMarks([originalMark]);
    const currentArchive = serializeLegacyRetryReviewArchiveMarks([currentMark]);
    const appliedArchive = serializeLegacyRetryReviewArchiveMarks([currentMark, incomingMark]);
    const archiveKey = ownerScopedLegacyRetryReviewArchiveStorageKey(OWNER_USER_ID);
    localStorage.setItem(archiveKey, currentArchive);
    const service = makeStageService();
    const marker = makeStageMarker();
    marker.state = 'restoring';
    marker.phase = 'retry-queue';
    marker.preImage.retryQueue = {
      schemaVersion: 4,
      indexedDb: [],
      localStorage: null,
      legacyReviewLocalStorageValue: null,
      legacyReviewArchiveLocalStorageValue: originalArchive,
      legacyReviewDeviceArchiveLocalStorageValue: null,
      restoredItems: [],
    };
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: {
        localState: {
          retryQueue: [],
          legacyRetryReviewArchive: [incomingMark],
        },
      } as never,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);
    const context = makeContext(marker);

    try {
      await operations.apply('retry-queue', context);
      expect(localStorage.getItem(archiveKey)).toBe(appliedArchive);
      await operations.verifyApplied('retry-queue', context);

      const appliedBytesDrift = JSON.stringify(JSON.parse(appliedArchive) as unknown, null, 2);
      localStorage.setItem(archiveKey, appliedBytesDrift);
      await expect(operations.verifyApplied('retry-queue', context))
        .rejects.toThrow(/durable read-back verification failed/);

      localStorage.setItem(archiveKey, appliedArchive);
      await operations.verifyApplied('retry-queue', context);
      await operations.rollback('retry-queue', context);
      expect(localStorage.getItem(archiveKey)).toBe(originalArchive);
      await operations.verifyRolledBack('retry-queue', context);

      const rolledBackBytesDrift = JSON.stringify(JSON.parse(originalArchive) as unknown, null, 2);
      localStorage.setItem(archiveKey, rolledBackBytesDrift);
      await expect(operations.verifyRolledBack('retry-queue', context))
        .rejects.toThrow(/rollback read-back verification failed/);
    } finally {
      localStorage.removeItem(archiveKey);
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('rechecks retryQueue age at apply before terminal evidence can escape the transaction', async () => {
    const item = makeRetryQueueItem(
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    );
    const marker = makeStageMarker(item);
    marker.state = 'restoring';
    const terminalEvidenceKey = 'nanoflow.retry-queue.phase2c2b1-terminal-evidence-test';
    const retryQueue = {
      MAX_RETRIES: Number.MAX_SAFE_INTEGER,
      restoreFromBackupItems: vi.fn(async () => {
        localStorage.setItem(terminalEvidenceKey, item.operationId);
        return 0;
      }),
    };
    const service = makeStageService(retryQueue);
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: { localState: { retryQueue: [item] } } as never,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);
    const storageBefore = snapshotLocalStorage();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(
      item.createdAt + SYNC_CONFIG.MAX_RETRY_ITEM_AGE,
    );

    const outcome = await operations.apply('retry-queue', makeContext(marker)).then(
      value => ({ value }),
      error => ({ error }),
    );
    const storageAfter = snapshotLocalStorage();
    nowSpy.mockRestore();

    try {
      expect.soft(retryQueue.restoreFromBackupItems).not.toHaveBeenCalled();
      expect.soft(storageAfter).toEqual(storageBefore);
      expect(outcome).toHaveProperty('error');
      expect(String('error' in outcome ? outcome.error : '')).toMatch(/retryQueue/i);
    } finally {
      localStorage.removeItem(terminalEvidenceKey);
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('derives retryQueue restoredItems read-back from the durable persisted subset', async () => {
    const persistedItem = makeRetryQueueItem(
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    );
    const missingItem = makeRetryQueueItem(
      '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666',
    );
    const marker = makeStageMarker(persistedItem, missingItem);
    marker.state = 'restoring';
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
      version: 1,
      items: [persistedItem],
    }));
    const service = makeStageService();
    const retryQueueReader = service as unknown as {
      readRetryQueue(
        ownerUserId: string,
        snapshot: LocalBackupUiRestoreRetryQueuePreImage,
        context: LocalBackupUiRestoreStageOperationContext,
      ): Promise<LocalBackupUiRestoreRetryQueuePreImage>;
    };

    try {
      const readBack = await retryQueueReader.readRetryQueue(
        OWNER_USER_ID,
        marker.preImage.retryQueue as unknown as LocalBackupUiRestoreRetryQueuePreImage,
        makeContext(marker),
      );

      expect(readBack.restoredItems).toEqual([persistedItem]);
    } finally {
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('creates startup recovery operations that roll back from marker pre-image without runtime backup input', async () => {
    const markerItem = makeRetryQueueItem(
      '99999999-9999-4999-8999-999999999999',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    const marker = makeStageMarker(markerItem);
    const retryQueuePreImage = marker.preImage.retryQueue as Record<string, unknown>;
    marker.preImage.retryQueue = {
      ...retryQueuePreImage,
      indexedDb: [],
    };
    localStorage.setItem('nanoflow.retry-queue', JSON.stringify({
      version: 1,
      items: [markerItem],
    }));
    const service = makeStageService();
    const operations = service.createRecoveryOperations(OWNER_USER_ID, makeActionQueueRestore());
    operations.decodePreImage(marker);

    try {
      await operations.rollback('retry-queue', makeContext(marker));
      await operations.verifyRolledBack('retry-queue', makeContext(marker));

      expect(readRetryQueueLocalStorageItems()).toEqual([]);
    } finally {
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('rejects post-preview attachment outbox tampering before creating stage operations', () => {
    const backup = {
      localState: {
        dataSafety: { ownerUserId: OWNER_USER_ID },
        attachmentUploadOutbox: [{
          ownerUserId: OWNER_USER_ID,
          operationId: 'attachment:create:attachment-1',
          attachmentId: 'attachment-1',
          blobKey: 'attachment-1',
          fileName: 'offline.txt',
          mimeType: 'text/plain',
          size: 2,
          createdAt: '2026-07-28T00:00:00.000Z',
          encoding: 'base64',
          blobBase64: 'TkY=',
        }],
      },
    } as BackupData;
    const service = makeStageService();
    const input = {
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    };

    expect(() => service.createOperations(input)).not.toThrow();
    backup.localState!.dataSafety!.ownerUserId = 'other-owner';
    backup.localState!.attachmentUploadOutbox![0]!.ownerUserId = 'other-owner';

    expect(() => service.createOperations(input)).toThrow(/attachment upload outbox/i);
  });

  it('rejects post-preview conflict owner tampering before creating stage operations', () => {
    const backup = makeConflictBackup();
    const service = makeStageService();
    const input = {
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    };

    expect(() => service.createOperations(input)).not.toThrow();
    (backup.localState!.conflicts![0] as ConflictRecord).ownerUserId = 'other-owner';

    expect(() => service.createOperations(input)).toThrow(/conflict/i);
  });

  it('surfaces false conflict persistence so the stage protocol can roll back', async () => {
    const saveConflict = vi.fn(async () => false);
    const service = makeStageService(undefined, { saveConflict });
    const marker = makeStageMarker();
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: makeConflictBackup(),
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);
    const context = makeContext(marker);

    await expect(operations.apply('conflicts', context)).rejects.toThrow(/conflict/i);
    expect(saveConflict).toHaveBeenCalledTimes(1);
    expect(saveConflict).toHaveBeenCalledWith(expect.any(Object), {
      restoreWriterContinuation: true,
    });
    expect(context.runWriterMutation).toHaveBeenCalledWith('conflicts', expect.any(Function));
  });

  it('routes attachment outbox restore writes through the attachment writer fence', async () => {
    const savePendingUpload = vi.fn(async () => undefined);
    const attachmentOutbox = {
      listPendingUploads: vi.fn(async () => []),
      savePendingUpload,
      removePendingUpload: vi.fn(async () => undefined),
    };
    const service = makeStageService(undefined, undefined, undefined, undefined, attachmentOutbox);
    const marker = makeStageMarker();
    const backup = makeConflictBackup();
    backup.localState!.attachmentUploadOutbox = [{
      ownerUserId: OWNER_USER_ID,
      operationId: 'attachment-operation-1',
      attachmentId: 'attachment-1',
      blobKey: 'attachment-1',
      fileName: 'note.txt',
      mimeType: 'text/plain',
      size: 0,
      createdAt: '2026-07-28T00:00:00.000Z',
      encoding: 'base64',
      blobBase64: '',
    }];
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);
    const context = makeContext(marker);

    await operations.apply('attachment-outbox', context);

    expect(savePendingUpload).toHaveBeenCalledWith(expect.objectContaining({
      ownerUserId: OWNER_USER_ID,
      operationId: 'attachment-operation-1',
    }), { restoreWriterContinuation: true });
    expect(context.runWriterMutation).toHaveBeenCalledWith('attachment-outbox', expect.any(Function));
  });

  it('reads attachment outbox pre-images without cleanup writes', async () => {
    const listPendingUploads = vi.fn(async () => []);
    const attachmentOutbox = {
      listPendingUploads,
      savePendingUpload: vi.fn(async () => undefined),
      removePendingUpload: vi.fn(async () => undefined),
    };
    const service = makeStageService(undefined, undefined, undefined, undefined, attachmentOutbox);
    const marker = makeStageMarker();
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup: makeConflictBackup(),
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);
    const context = makeContext(marker);

    await operations.verifyRolledBack('attachment-outbox', context);

    expect(listPendingUploads).toHaveBeenCalledWith(OWNER_USER_ID, { restoreSnapshot: true });
    expect(context.runWriterMutation).not.toHaveBeenCalled();
  });

  it('rejects incomplete project ownership and mismatched conflict evidence before side effects', () => {
    for (const backup of makeInvalidConflictBackups()) {
      const saveConflict = vi.fn(async () => true);
      const service = makeStageService(undefined, { saveConflict });

      expect.soft(convertBackupDataToExportData(backup)).toBeNull();
      expect.soft(() => service.createOperations({
        ownerUserId: OWNER_USER_ID,
        data: {} as never,
        backup,
        existingProjects: [],
        actionQueueRestore: makeActionQueueRestore(),
      })).toThrow(/conflict/i);
      expect.soft(saveConflict).not.toHaveBeenCalled();
    }
  });

  it('restores the exact owner ActionQueue review pre-image and preserves concurrent newer raw as archive evidence', async () => {
    const service = makeStageService();
    const ownerKey = 'nanoflow.action-queue.legacy-review.' + OWNER_USER_ID;
    const archiveKey = 'nanoflow.action-queue.legacy-review-archive.' + OWNER_USER_ID;
    const originalRaw = JSON.stringify([{
      action: { id: 'review-original', operationId: 'review-original-op', type: 'update', entityType: 'task', entityId: 'task-original', payload: { task: { id: 'task-original', content: 'original' } }, timestamp: 1, retryCount: 0 },
      source: 'legacy-global-queue', capturedAt: '2026-12-07T00:00:00.000Z', ownerUserId: OWNER_USER_ID,
    }]);
    const concurrentRaw = JSON.stringify([{
      action: { id: 'review-concurrent', operationId: 'review-concurrent-op', type: 'update', entityType: 'task', entityId: 'task-concurrent', payload: { task: { id: 'task-concurrent', content: 'concurrent' } }, timestamp: 1, retryCount: 0 },
      source: 'legacy-global-queue', capturedAt: '2026-12-07T00:00:01.000Z', ownerUserId: OWNER_USER_ID,
    }]);
    const preImage = {
      schemaVersion: 1 as const,
      scope: 'owner' as const,
      ownerUserId: OWNER_USER_ID,
      capturedAt: '2026-12-07T00:00:00.000Z',
      coverage: 'complete' as const,
      verifiedAbsent: false,
      unknownEvidenceCount: 0,
      foreignEvidenceCount: 0,
      snapshots: [{
        storageKey: ownerKey,
        ownerUserId: OWNER_USER_ID,
        kind: 'review' as const,
        rawValue: originalRaw,
        state: 'parsed' as const,
      }],
    };
    localStorage.setItem(ownerKey, concurrentRaw);
    const marker = makeStageMarker();
    marker.state = 'restoring';
    marker.phase = 'retry-queue';
    marker.preImage.retryQueue = {
      schemaVersion: 3,
      indexedDb: null,
      localStorage: null,
      legacyReviewLocalStorageValue: null,
      legacyActionReview: preImage,
      restoredItems: [],
    };
    const recovery = service.createRecoveryOperations(OWNER_USER_ID, makeActionQueueRestore());
    recovery.decodePreImage(marker);

    try {
      await recovery.rollback('retry-queue', makeContext(marker));
      expect(localStorage.getItem(ownerKey)).toBe(originalRaw);
      const archive = JSON.parse(localStorage.getItem(archiveKey) ?? '[]') as Array<{ rawValue?: unknown }>;
      expect(archive).toContainEqual(expect.objectContaining({
        storageKey: ownerKey, rawValue: concurrentRaw, reason: 'conflict',
      }));
    } finally {
      localStorage.removeItem(ownerKey);
      localStorage.removeItem(archiveKey);
      localStorage.removeItem('nanoflow.retry-queue');
    }
  });

  it('restores the cleanup-only quarantine pre-image after a real metadata-stage failure', async () => {
    const ownerB = 'restore-owner-b';
    const markerKey = `nanoflow.backup-metadata-restore-marker.${OWNER_USER_ID}`;
    const db = await openNanoflowCacheDatabase();
    TestBed.configureTestingModule({
      providers: [
        BackupDataSafetyMetadataRestoreService,
        { provide: IndexedDBService, useValue: { initDatabase: async () => db } },
        {
          provide: SyncStateService,
          useValue: { syncState: () => ({ lastSyncTime: null }), setLastSyncTime: vi.fn() },
        },
        { provide: TombstoneService, useValue: { reloadLocalTombstonesFromStorage: vi.fn() } },
      ],
    });
    const realMetadata = TestBed.inject(BackupDataSafetyMetadataRestoreService);
    const ownerStore = createOfflineCommandStore();
    await quarantineAttachmentCleanupEvidence({
      ownerUserId: ownerB,
      sourceChecksum: 'sha256:' + 'd'.repeat(64),
      entries: [],
    }, ownerStore);
    const ownerBPreImage = (await ownerStore.exportOwner(ownerB)).quarantine;

    const preImage = await captureLocalBackupUiRestorePreImage({
      ownerUserId: OWNER_USER_ID,
      touchedProjectIds: [],
      retryQueueRestoreItems: [],
      captureOfflineCommandStore: true,
    }, {
      readCurrentProjects: () => [],
      readLocalStateSnapshot: owner => readLocalStateRestoreSnapshot(owner),
      readMetadata: (owner, projectIds, checkpoint, options) => (
        realMetadata.readCurrent(owner, projectIds, checkpoint, options)
      ),
      readExternalLinks: async () => [],
      readExternalPendingLinks: async () => [],
      readAttachmentUploads: async () => [],
      encodeBlob: () => Promise.resolve(''),
    }, {
      now: Date.now(),
      maxItemAgeMs: SYNC_CONFIG.MAX_RETRY_ITEM_AGE,
      maxRetries: Number.MAX_SAFE_INTEGER,
    });

    const cleanupEvidence = {
      ownerUserId: OWNER_USER_ID,
      metadata: {
        schemaVersion: 1 as const,
        ownerUserId: OWNER_USER_ID,
        nextSequence: 6,
        recordCount: 1,
        legacyEvidenceCount: 0,
        readWindow: {
          startedAt: '2026-12-08T00:00:00.000Z',
          finishedAt: '2026-12-08T00:01:00.000Z',
        },
      },
      entries: [{
        source: 'cleanup-outbox' as const,
        ownerUserId: OWNER_USER_ID,
        path: `${OWNER_USER_ID}/project-1/task-1/file.png`,
        operationId: 'cleanup-operation-1',
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:01:00.000Z',
        sequence: 1,
        attemptCount: 0,
        bucketName: 'attachments',
      }, {
        source: 'unverified-legacy' as const,
        queryOwnerUserId: OWNER_USER_ID,
        ownerUserId: null,
        storageKey: 'legacy-cleanup-evidence',
        raw: { path: 'unknown-original-owner/project-1/task-1/object.png' },
      }],
    };
    const metadataRestore = {
      readCurrent: realMetadata.readCurrent.bind(realMetadata),
      replaceAtomically: realMetadata.replaceAtomically.bind(realMetadata),
    } as Pick<BackupDataSafetyMetadataRestoreService, 'readCurrent' | 'replaceAtomically'>;
    const service = makeStageService(undefined, undefined, undefined, undefined, undefined, undefined, undefined, metadataRestore);
    const backup = makeConflictBackup();
    backup.localState = {
      dataSafety: {
        schemaVersion: '1.0.0',
        exportedAt: '2026-12-08T00:01:00.000Z',
        ownerUserId: OWNER_USER_ID,
        syncSnapshot: {
          syncState: { lastSyncTime: null, pendingCount: 0 },
          projectCursors: [],
          queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
        },
        replayLog: [],
        replayPlan: {
          idempotencyKey: 'cleanup-only-preimage',
          ownerUserId: OWNER_USER_ID,
          exportedAt: '2026-12-08T00:01:00.000Z',
          steps: [],
          summary: { replayable: 0, inspectOnly: 0, retryQueue: 0, actionQueue: 0, auditLog: 0 },
        },
        lastWriteExplain: null,
      },
      conflicts: backup.localState?.conflicts,
      attachmentCleanupMetadata: cleanupEvidence.metadata,
      attachmentCleanupOutbox: cleanupEvidence.entries,
    };
    const marker = makeStageMarker();
    marker.preImage.metadata = preImage.metadata;
    const operations = service.createOperations({
      ownerUserId: OWNER_USER_ID,
      data: {} as never,
      backup,
      existingProjects: [],
      actionQueueRestore: makeActionQueueRestore(),
    });
    operations.decodePreImage(marker);

    let faultInjected = false;
    const baseContext = makeContext(marker);
    const context = {
      ...baseContext,
      checkpoint: async () => {
        await baseContext.checkpoint();
        if (!faultInjected && (await ownerStore.exportOwner(OWNER_USER_ID)).quarantine.length > 0) {
          faultInjected = true;
          throw new Error('fault after quarantine write');
        }
      },
    };

    await expect(operations.apply('metadata', context)).rejects.toThrow('fault after quarantine write');
    const quarantined = (await ownerStore.exportOwner(OWNER_USER_ID)).quarantine;
    expect(quarantined).toHaveLength(1);
    const envelope = readAttachmentCleanupQuarantineEnvelope(quarantined[0], OWNER_USER_ID);
    expect(envelope?.entries).toEqual([expect.objectContaining({ source: 'cleanup-outbox' })]);
    expect(JSON.stringify(envelope)).not.toContain('unknown-original-owner');
    expect(localStorage.getItem(markerKey)).toBeNull();

    await operations.rollback('metadata', context);

    const ownerAfter = await ownerStore.exportOwner(OWNER_USER_ID);
    const ownerBAfter = await ownerStore.exportOwner(ownerB);
    expect(ownerAfter.quarantine).toEqual([]);
    expect(ownerBAfter.quarantine).toEqual(ownerBPreImage);
    expect(localStorage.getItem(markerKey)).toBeNull();
    db.close();
  });
  registerLocalBackupUiRestoreProjectLocalStateSpecs({ makeContext });
});

async function openNanoflowCacheDatabase(): Promise<IDBDatabase> {
  return await new Promise((resolve, reject) => {
    const request = indexedDB.open('nanoflow-store-cache', 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('sync_cursors')) {
        request.result.createObjectStore('sync_cursors', { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function makeEffect(
  stage: LocalBackupUiRestoreStage,
  calls: string[],
  durable: Map<LocalBackupUiRestoreStage, unknown>,
): LocalBackupUiRestoreStageEffect {
  return {
    apply: vi.fn(async () => {
      calls.push(`apply:${stage}`);
      durable.set(stage, { stage, state: 'applied' });
      return stage;
    }),
    read: vi.fn(async () => {
      calls.push(`read:${stage}`);
      return durable.get(stage);
    }),
    restore: vi.fn(async snapshot => {
      calls.push(`restore:${stage}:${String(snapshot)}`);
      durable.set(stage, snapshot);
    }),
  };
}

function makeContext(
  marker: LocalBackupUiRestoreMarker = {} as LocalBackupUiRestoreMarker,
): LocalBackupUiRestoreStageOperationContext {
  return {
    marker: () => marker,
    checkpoint: vi.fn(async () => undefined),
    runWriterMutation: vi.fn(async (_source, write) => await write()),
    // The stage writes its planned-forward witness into the live marker BEFORE the commit.
    persistAuthorityWitness: vi.fn(async (witness: LocalBackupUiRestoreAuthorityWitness) => {
      marker.authorityWitness = witness;
    }),
  };
}

function makeActionQueueRestore() {
  return {
    confirmPrepared: vi.fn(async () => 0),
    rollback: vi.fn(async () => undefined),
  };
}

function makeSnapshots(): LocalBackupUiRestoreStageSnapshots {
  return {
    projects: {
      schemaVersion: 1,
      projects: [],
      externalSourceLinks: [],
      externalSourcePendingLinks: [],
      offlineSnapshot: { scopedLocalStorageValue: null, scopedIndexedDbRecord: null },
      dockSnapshot: { present: false, localStorage: null, indexedDb: null },
      launchSnapshot: { present: false, v1: null, v2: null },
      parkedTaskCache: { present: false, entries: [], syncMetadata: {} },
    },
    attachmentOutbox: [],
    actionQueue: { indexedDb: null, localStorage: null },
    retryQueue: { schemaVersion: 2, indexedDb: null, localStorage: null, restoredItems: [] },
    deadLetters: { indexedDb: null, localStorage: null },
    conflicts: { indexedDbRecords: null, fallbackLocalStorageEntries: {} },
    metadata: {
      projectCursors: [],
      lastSyncTime: null,
      replayLog: [],
      lastWriteExplain: null,
      taskTombstones: {},
      connectionTombstones: [],
    },
  };
}

function makeStageService(
  retryQueue: {
    readonly MAX_RETRIES: number;
    restoreFromBackupItems(
      items: unknown[],
      ownerUserId: string,
      policy?: { validationNow: number; terminalEvidence: 'forbid' },
    ): Promise<number>;
    classifyRetryQueueRestoreCandidate?: (
      item: unknown,
      ownerUserId: string,
    ) => 'matched' | 'unmatched' | 'unknown' | Promise<'matched' | 'unmatched' | 'unknown'>;
    restorePersistedRetryQueueRemovalFenceJournal?: (
      entries: readonly { storageKey: string; raw: string }[],
      expectedOwnerUserId: string,
    ) => { restored: number; alreadyPresent: number };
    getOwnerRetryQueueRemovalFenceSnapshot?: (ownerUserId: string) => {
      records: readonly unknown[];
      capacity: { malformedEntries: number };
    };
  } = {
    MAX_RETRIES: Number.MAX_SAFE_INTEGER,
    restoreFromBackupItems: vi.fn(async () => 0),
  },
  conflictStorage: Pick<ConflictStorageService, 'saveConflict'> = {
    saveConflict: vi.fn(async () => true),
  },
  queueBackup: Pick<QueueBackupService, 'updateQueue'> = {} as never,
  blackBoxRestore: Pick<LocalBackupUiBlackBoxRestoreService, 'decode' | 'apply' | 'read' | 'rollback'> = {
    decode: vi.fn(value => value as never),
    apply: vi.fn(async () => 0),
    read: vi.fn(async () => []),
    rollback: vi.fn(async () => undefined),
  },
  attachmentOutbox: Pick<
    AttachmentUploadOutboxService,
    'listPendingUploads' | 'savePendingUpload' | 'removePendingUpload'
  > = {
    listPendingUploads: vi.fn(async () => []),
    savePendingUpload: vi.fn(async () => undefined),
    removePendingUpload: vi.fn(async () => undefined),
  },
  projectState: Pick<ProjectStateService, 'getProjectsWithCurrentData' | 'updateProjects'> = {} as never,
  importService: Pick<ImportService, 'prepareLocalBackupRestorePlan'> = {} as never,
  metadataRestore: Pick<BackupDataSafetyMetadataRestoreService, 'readCurrent' | 'replaceAtomically'> = {
    readCurrent: vi.fn(async () => makeSnapshots().metadata),
    replaceAtomically: vi.fn(async () => undefined),
  },
): LocalBackupUiRestoreStageService {
  const retryQueueWithDefaults = {
    getOwnerRetryQueueRemovalFenceSnapshot: vi.fn(() => ({
      records: [],
      capacity: { malformedEntries: 0 },
    })),
    classifyRetryQueueRestoreCandidate: vi.fn(() => 'unmatched' as const),
    ...retryQueue,
  };
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      LocalBackupUiRestoreStageService,
      { provide: ImportService, useValue: importService },
      { provide: ProjectStateService, useValue: projectState },
      { provide: ProjectDataService, useValue: {} },
      { provide: ExternalSourceCacheService, useValue: {} },
      { provide: AttachmentUploadOutboxService, useValue: attachmentOutbox },
      { provide: QueueBackupService, useValue: queueBackup },
      { provide: RetryQueueService, useValue: retryQueueWithDefaults },
      { provide: ActionQueueStorageService, useValue: {} },
      { provide: ConflictStorageService, useValue: conflictStorage },
      { provide: BackupDataSafetyMetadataRestoreService, useValue: metadataRestore },
      { provide: LocalBackupUiBlackBoxRestoreService, useValue: blackBoxRestore },
    ],
  });
  return TestBed.inject(LocalBackupUiRestoreStageService);
}

function makeQueuedAction() {
  return {
    id: '77777777-7777-4777-8777-777777777777',
    operationId: '88888888-8888-4888-8888-888888888888',
    type: 'upsert-task',
    entityType: 'task',
    entityId: 'task-1',
    payload: { id: 'task-1' },
    timestamp: 1,
    retryCount: 0,
  };
}

function makeConflictBackup(): BackupData {
  return {
    payloadVersion: '2.0.0',
    projects: [{ id: 'project-1', userId: OWNER_USER_ID, name: 'Project 1' }],
    tasks: [],
    connections: [],
    localState: {
      dataSafety: { ownerUserId: OWNER_USER_ID },
      conflicts: [{
        projectId: 'project-1',
        ownerUserId: OWNER_USER_ID,
        localProject: {
          id: 'project-1',
          name: 'Local conflict',
          description: '',
          createdDate: '2026-07-28T00:00:00.000Z',
          updatedAt: '2026-07-28T00:00:00.000Z',
          version: 1,
          tasks: [],
          connections: [],
        },
        conflictedAt: '2026-07-28T00:00:00.000Z',
        localVersion: 1,
        reason: 'version_mismatch',
      }],
    },
  } as unknown as BackupData;
}

function makeInvalidConflictBackups(): BackupData[] {
  const zeroProjectOwner = makeConflictBackup();
  zeroProjectOwner.projects = [];
  const mixedProjectOwners = makeConflictBackup();
  mixedProjectOwners.projects.push({ id: 'project-2', userId: 'other-owner', name: 'Project 2' });
  const localProjectMismatch = makeConflictBackup();
  (localProjectMismatch.localState!.conflicts![0] as ConflictRecord).localProject.id = 'other-project';
  const operationProjectMismatch = makeConflictBackup();
  (operationProjectMismatch.localState!.conflicts![0] as ConflictRecord).operationConflicts = [{
    actionType: 'task:update',
    entityType: 'task',
    entityId: 'task-1',
    projectId: 'other-project',
    localEntity: { content: 'local' } as never,
    message: 'Operation belongs to another project',
    conflictedAt: '2026-07-28T00:00:00.000Z',
    reason: 'remote-newer',
  }];
  return [zeroProjectOwner, mixedProjectOwners, localProjectMismatch, operationProjectMismatch];
}

function snapshotLocalStorage(): Record<string, string | null> {
  return Object.fromEntries(
    Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      .filter((key): key is string => key !== null)
      .sort()
      .map(key => [key, localStorage.getItem(key)]),
  );
}

function makeStageMarker(
  ...restoredItems: ReturnType<typeof makeRetryQueueItem>[]
): LocalBackupUiRestoreMarker {
  return {
    schemaVersion: 2,
    ownerUserId: OWNER_USER_ID,
    runId: '11111111-1111-4111-8111-111111111111',
    restoreRunId: RESTORE_RUN_ID,
    actionQueueRestoreIdentity: ACTION_QUEUE_RESTORE_IDENTITY,
    createdAt: '2026-07-27T00:00:00.000Z',
    leaseExpiresAt: '2099-07-27T00:00:00.000Z',
    state: 'rolling-back',
    phase: 'retry-queue',
    completedStages: ['retry-queue'],
    rollbackCompletedStages: [],
    source: { kind: 'local-file', reference: 'backup.json', checksum: SOURCE_DIGEST },
    touchedProjectIds: [],
    preImage: {
      projectState: {
        schemaVersion: 1,
        projects: [],
        externalSourceLinks: [],
        externalSourcePendingLinks: [],
        offlineSnapshot: { scopedLocalStorageValue: null, scopedIndexedDbRecord: null },
        dockSnapshot: { present: false, localStorage: null, indexedDb: null },
        launchSnapshot: { present: false, v1: null, v2: null },
        parkedTaskCache: { present: false, entries: [], syncMetadata: {} },
      },
      blackBox: {
        schemaVersion: 1,
        ownerUserId: OWNER_USER_ID,
        sourceDigest: `sha256:${'a'.repeat(64)}`,
        before: [],
        target: [],
      },
      attachmentOutbox: [],
      actionQueue: { indexedDb: null, localStorage: null },
      retryQueue: {
        schemaVersion: 2,
        indexedDb: null,
        localStorage: null,
        restoredItems,
      },
      deadLetters: { indexedDb: null, localStorage: null },
      conflicts: { indexedDbRecords: null, fallbackLocalStorageEntries: {} },
      metadata: {
        projectCursors: [],
        lastSyncTime: null,
        replayLog: [],
        lastWriteExplain: null,
        taskTombstones: {},
        connectionTombstones: [],
      },
    },
    rollbackErrors: [],
  };
}

function makeRetryQueueItem(id: string, operationId: string) {
  return {
    id,
    operationId,
    type: 'task',
    operation: 'upsert',
    data: { id },
    retryCount: 0,
    createdAt: Date.parse('2026-07-27T00:00:00.000Z'),
    sourceUserId: OWNER_USER_ID,
  };
}

function makeLegacyReviewItem(id: string, operationId: string, ownerUserId = OWNER_USER_ID) {
  return {
    item: {
      id,
      operationId,
      sourceUserId: ownerUserId,
      type: 'task',
      operation: 'upsert',
      data: { id: `task-${id}`, content: 'manual review' },
      retryCount: 3,
      createdAt: Date.parse('2026-06-16T00:00:00.000Z'),
    },
    reason: 'terminal outcome requires review',
    quarantinedAt: '2026-06-16T00:00:00.000Z',
    ownerUserId,
  };
}

function makeLegacyReviewArchiveMark(char: string): LegacyRetryReviewArchiveMark {
  return {
    evidenceDigest: `sha256:${char.repeat(64)}`,
    operationId: `operation-review-${char}`,
    id: `retry-review-${char}`,
    reason: 'terminal outcome requires review',
    quarantinedAt: '2026-06-16T00:00:00.000Z',
    archivedAt: '2026-06-17T00:00:00.000Z',
    exportToken: `export-token-${char}`,
    exportedAt: '2026-06-17T00:00:00.000Z',
  };
}

function readRetryQueueLocalStorageItems(): unknown[] {
  const raw = localStorage.getItem('nanoflow.retry-queue');
  if (!raw) return [];
  return (JSON.parse(raw) as { items: unknown[] }).items;
}

function snapshotForStage(
  snapshots: LocalBackupUiRestoreStageSnapshots,
  stage: LocalBackupUiRestoreStage,
): unknown {
  switch (stage) {
    case 'projects': return snapshots.projects;
    case 'attachment-outbox': return snapshots.attachmentOutbox;
    case 'action-queue': return snapshots.actionQueue;
    case 'retry-queue': return snapshots.retryQueue;
    case 'dead-letters': return snapshots.deadLetters;
    case 'conflicts': return snapshots.conflicts;
    case 'metadata': return snapshots.metadata;
  }
}
