import { TestBed } from '@angular/core/testing';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectDataService, RetryQueueService } from '../core-bridge';
import { ExternalSourceCacheService } from '../app/core/external-sources/external-source-cache.service';
import { ActionQueueStorageService } from './action-queue-storage.service';
import { AttachmentUploadOutboxService } from './attachment-upload-outbox.service';
import { BackupDataSafetyMetadataRestoreService } from './backup-data-safety-metadata-restore.service';
import { ConflictStorageService } from './conflict-storage.service';
import { exportDataSafetyPackageFromIndexedDb } from './data-safety-indexeddb-adapter';
import {
  cleanupDataSafetyAdapterStorage,
  resetDataSafetyAdapterStorage,
} from './data-safety-indexeddb-adapter.spec-helpers';
import { readLocalStateRestoreSnapshot } from './data-safety-indexeddb-local-state';
import { restoreRetryQueue } from './data-safety-indexeddb-retry-queue-local-state';
import {
  buildDataSafetyExportPackage,
  validateDataSafetyExportPackage,
} from './data-safety-package';
import { ImportService } from './import.service';
import {
  captureLegacyActionReviewDeviceRecovery,
  captureLegacyActionReviewForOwner,
  type LegacyActionReviewOwnerEnvelope,
} from './legacy-action-review-backup.helpers';
import { captureLocalBackupUiRestorePreImage } from './local-backup-ui-restore-pre-image.service';
import { decodeLocalBackupUiRestoreStageSnapshots } from './local-backup-ui-restore-stage-snapshots';
import { LocalBackupUiRestoreStageService } from './local-backup-ui-restore-stage.service';
import type { LocalBackupUiRestoreMarker } from './local-backup-ui-restore-types';
import type { LocalBackupUiRestoreStageOperationContext } from './local-backup-ui-restore-stage-protocol';
import type { LocalBackupUiRestoreWriterSource } from './local-backup-ui-restore-writer-quiescence.service';
import { LocalBackupUiBlackBoxRestoreService } from './local-backup-ui-black-box-restore.service';
import { ProjectStateService } from './project-state.service';

const OWNER = 'boundary-owner';
const FOREIGN = 'boundary-foreign';
const UNKNOWN = '__legacy_unknown__';
const GLOBAL_QUEUE_KEY = 'nanoflow.action-queue';
const reviewKey = (owner: string) => `nanoflow.action-queue.legacy-review.${owner}`;
const archiveKey = (owner: string) => `nanoflow.action-queue.legacy-review-archive.${owner}`;

const EMPTY_APP = { appVersion: '1.0.0', syncProtocolVersion: 1, deploymentEpoch: 0 } as const;
const EMPTY_LOCAL_DATA = {
  projects: [],
  tasks: [],
  connections: [],
  syncCursors: [],
  meta: null,
};
const EMPTY_SYNC_SNAPSHOT = {
  syncState: { lastSyncTime: null, pendingCount: 0 },
  projectCursors: [],
  queueCounts: { retryQueue: 0, actionQueue: 0, deadLetters: 0 },
};

function queuedAction(id: string, content: string) {
  return {
    id,
    operationId: `op-${id}`,
    type: 'update',
    entityType: 'task',
    entityId: 'task-boundary',
    payload: { task: { id: 'task-boundary', content } },
    timestamp: 1,
    retryCount: 0,
  };
}

function reviewRaw(id: string, content: string, ownerUserId = OWNER): string {
  return JSON.stringify([{
    action: queuedAction(id, content),
    source: 'legacy-global-queue',
    capturedAt: '2026-12-07T00:00:00.000Z',
    ownerUserId,
  }]);
}

const retryItem = {
  id: '11111111-1111-4111-8111-111111111111',
  operationId: '22222222-2222-4222-8222-222222222222',
  type: 'task',
  operation: 'upsert',
  data: { id: '33333333-3333-4333-8333-333333333333' },
  retryCount: 0,
  createdAt: Date.parse('2026-12-07T00:00:00.000Z'),
  sourceUserId: OWNER,
};

function captureReaders() {
  return {
    readCurrentProjects: () => [],
    readLocalStateSnapshot: readLocalStateRestoreSnapshot,
    readMetadata: async () => ({
      projectCursors: [],
      lastSyncTime: null,
      replayLog: [],
      lastWriteExplain: null,
      taskTombstones: {},
      connectionTombstones: [],
    }),
    readExternalLinks: async () => [],
    readExternalPendingLinks: async () => [],
    readAttachmentUploads: async () => [],
    encodeBlob: async () => '',
  };
}

function capturePreImage() {
  return captureLocalBackupUiRestorePreImage({
    ownerUserId: OWNER,
    touchedProjectIds: [],
    retryQueueRestoreItems: [],
  }, captureReaders(), {
    now: Date.now(),
    maxItemAgeMs: Number.MAX_SAFE_INTEGER,
    maxRetries: Number.MAX_SAFE_INTEGER,
  });
}

function makeStageService(): LocalBackupUiRestoreStageService {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      LocalBackupUiRestoreStageService,
      { provide: ImportService, useValue: {} },
      {
        provide: ProjectStateService,
        useValue: { getProjectsWithCurrentData: () => [], updateProjects: () => undefined },
      },
      { provide: ProjectDataService, useValue: {} },
      { provide: ExternalSourceCacheService, useValue: {} },
      {
        provide: AttachmentUploadOutboxService,
        useValue: { listPendingUploads: async () => [] },
      },
      {
        provide: RetryQueueService,
        useValue: {
          MAX_RETRIES: Number.MAX_SAFE_INTEGER,
          restoreFromBackupItems: async () => 0,
        },
      },
      { provide: ActionQueueStorageService, useValue: {} },
      { provide: ConflictStorageService, useValue: { saveConflict: async () => true } },
      { provide: BackupDataSafetyMetadataRestoreService, useValue: {} },
      {
        provide: LocalBackupUiBlackBoxRestoreService,
        useValue: { decode: (value: unknown) => value ?? { before: [], target: [] } },
      },
    ],
  });
  return TestBed.inject(LocalBackupUiRestoreStageService);
}

function makeMarker(preImage: LocalBackupUiRestoreMarker['preImage']): LocalBackupUiRestoreMarker {
  return {
    schemaVersion: 2,
    ownerUserId: OWNER,
    runId: '44444444-4444-4444-8444-444444444444',
    restoreRunId: '55555555-5555-4555-8555-555555555555',
    actionQueueRestoreIdentity: {
      ownerUserId: OWNER,
      restoreRunId: '55555555-5555-4555-8555-555555555555',
      participant: 'action-queue',
      sourceDigest: `sha256:${'a'.repeat(64)}`,
      token: '66666666-6666-4666-8666-666666666666',
      recordId: `queue-backup:${OWNER}`,
      identityDigest: `sha256:${'b'.repeat(64)}`,
      receiptId: `queue-backup-personal-restore-receipt:v2:${'b'.repeat(64)}`,
    },
    createdAt: '2026-12-07T00:00:00.000Z',
    leaseExpiresAt: '2099-01-01T00:00:00.000Z',
    state: 'rolling-back',
    phase: 'retry-queue',
    completedStages: ['retry-queue'],
    rollbackCompletedStages: [],
    source: { kind: 'local-file', reference: 'boundary.json', checksum: `sha256:${'a'.repeat(64)}` },
    touchedProjectIds: [],
    preImage,
    rollbackErrors: [],
  };
}

function makeContext(
  marker: LocalBackupUiRestoreMarker,
): LocalBackupUiRestoreStageOperationContext {
  return {
    marker: () => marker,
    checkpoint: vi.fn(async () => undefined),
    runWriterMutation: async <T>(
      _source: LocalBackupUiRestoreWriterSource,
      write: () => Promise<T>,
    ): Promise<T> => await write(),
    persistAuthorityWitness: vi.fn(async () => undefined),
  };
}

function makeRecovery(marker: LocalBackupUiRestoreMarker) {
  const recovery = makeStageService().createRecoveryOperations(OWNER, {
    confirmPrepared: async () => 0,
    rollback: async () => undefined,
  });
  recovery.decodePreImage(marker);
  return recovery;
}

function readPreservedArchive(owner: string): Array<Record<string, unknown>> {
  return JSON.parse(
    localStorage.getItem(archiveKey(owner)) ?? '[]',
  ) as Array<Record<string, unknown>>;
}

function buildOwnerPackage(legacyActionReview: unknown) {
  return buildDataSafetyExportPackage({
    exportedAt: '2026-12-07T00:00:00.000Z',
    ownerUserId: OWNER,
    app: EMPTY_APP,
    localData: EMPTY_LOCAL_DATA,
    localState: {
      retryQueue: [],
      actionQueue: [],
      deadLetters: [],
      conflicts: [],
      taskTombstones: {},
      connectionTombstones: [],
      legacyActionReview: legacyActionReview as never,
    },
    syncSnapshot: EMPTY_SYNC_SNAPSHOT,
  });
}

describe('legacy review roundtrip boundary', () => {
  let db: IDBDatabase | null = null;

  beforeEach(async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    db = await resetDataSafetyAdapterStorage();
    localStorage.clear();
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    if (db) await cleanupDataSafetyAdapterStorage(db, null, null);
    db = null;
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('keeps exact owner review and archive bytes through the real IndexedDB export and validation', async () => {
    const ownerReview = reviewRaw('owner-review', 'owner content');
    const ownerArchive = JSON.stringify([{ archive: 'owner archive bytes' }]);
    localStorage.setItem(reviewKey(OWNER), ownerReview);
    localStorage.setItem(archiveKey(OWNER), ownerArchive);

    const pkg = await exportDataSafetyPackageFromIndexedDb(db!, {
      exportedAt: '2026-12-07T00:00:00.000Z',
      ownerUserId: OWNER,
      app: EMPTY_APP,
      retryQueue: [],
      actionQueue: [],
      deadLetters: [],
      conflicts: [],
    });

    const exported = pkg.localState.legacyActionReview;
    expect(exported?.snapshots.map(snapshot => snapshot.storageKey)).toEqual([
      reviewKey(OWNER),
      archiveKey(OWNER),
    ]);
    expect(exported?.snapshots.find(snapshot => snapshot.storageKey === reviewKey(OWNER))?.rawValue)
      .toBe(ownerReview);
    expect(exported?.snapshots.find(snapshot => snapshot.storageKey === archiveKey(OWNER))?.rawValue)
      .toBe(ownerArchive);
    expect(validateDataSafetyExportPackage(pkg).valid).toBe(true);
  });

  it('keeps foreign known-owner raw out of the owner envelope while device recovery retains unknown raw', () => {
    const ownerReview = reviewRaw('owner-review', 'owner content');
    const foreignReview = reviewRaw('foreign-review', 'foreign content', FOREIGN);
    const unknownReview = reviewRaw('unknown-review', 'unknown content', UNKNOWN);
    const globalQueue = JSON.stringify([queuedAction('global', 'global content')]);
    localStorage.setItem(reviewKey(OWNER), ownerReview);
    localStorage.setItem(reviewKey(FOREIGN), foreignReview);
    localStorage.setItem(reviewKey(UNKNOWN), unknownReview);
    localStorage.setItem(GLOBAL_QUEUE_KEY, globalQueue);

    const owner = captureLegacyActionReviewForOwner(OWNER);
    expect(owner).toMatchObject({
      coverage: 'blocked',
      foreignEvidenceCount: 1,
      unknownEvidenceCount: 2,
    });
    const ownerJson = JSON.stringify(owner);
    expect(ownerJson).not.toContain(foreignReview);
    expect(ownerJson).not.toContain(unknownReview);
    expect(ownerJson).not.toContain(FOREIGN);

    const device = captureLegacyActionReviewDeviceRecovery();
    expect(device).toMatchObject({
      scope: 'inspect-only-device',
      foreignEvidenceCount: 2,
    });
    const deviceByKey = new Map(device.snapshots.map(snapshot => [snapshot.storageKey, snapshot]));
    expect([...deviceByKey.keys()].sort()).toEqual([GLOBAL_QUEUE_KEY, reviewKey(UNKNOWN)].sort());
    expect(deviceByKey.get(reviewKey(UNKNOWN))?.rawValue).toBe(unknownReview);
    expect(deviceByKey.get(GLOBAL_QUEUE_KEY)?.rawValue).toBe(globalQueue);
    expect(JSON.stringify(device)).not.toContain(ownerReview);
    expect(JSON.stringify(device)).not.toContain(foreignReview);

    const pkg = buildOwnerPackage(owner);
    expect(validateDataSafetyExportPackage(pkg).valid).toBe(true);
    expect(JSON.stringify(pkg)).not.toContain(foreignReview);
  });

  it('restores the exact owner review pre-image and archives concurrent replacement as conflict evidence', async () => {
    const ownerReview = reviewRaw('owner-review', 'owner content');
    const concurrentReview = reviewRaw('concurrent-review', 'concurrent content');
    localStorage.setItem(reviewKey(OWNER), ownerReview);

    const preImage = await capturePreImage();
    const captured = (preImage.retryQueue as {
      legacyActionReview?: LegacyActionReviewOwnerEnvelope;
    }).legacyActionReview;
    expect(captured?.snapshots).toEqual([expect.objectContaining({
      storageKey: reviewKey(OWNER),
      rawValue: ownerReview,
    })]);

    localStorage.setItem(reviewKey(OWNER), concurrentReview);
    const marker = makeMarker(preImage);
    const recovery = makeRecovery(marker);
    await recovery.rollback('retry-queue', makeContext(marker));

    expect(localStorage.getItem(reviewKey(OWNER))).toBe(ownerReview);
    expect(readPreservedArchive(OWNER)).toContainEqual(expect.objectContaining({
      storageKey: reviewKey(OWNER),
      rawValue: concurrentReview,
      reason: 'conflict',
    }));
  });

  it('retains the original owner archive bytes as recoverable evidence when rollback preserves a concurrent archive', async () => {
    const ownerReview = reviewRaw('owner-review', 'owner content');
    const ownerArchive = JSON.stringify([{ archive: 'owner archive bytes' }]);
    const concurrentReview = reviewRaw('concurrent-review', 'concurrent content');
    const concurrentArchive = JSON.stringify([{
      storageKey: reviewKey(OWNER),
      rawValue: 'prior conflict evidence',
      reason: 'conflict',
    }]);
    localStorage.setItem(reviewKey(OWNER), ownerReview);
    localStorage.setItem(archiveKey(OWNER), ownerArchive);

    const preImage = await capturePreImage();
    localStorage.setItem(reviewKey(OWNER), concurrentReview);
    localStorage.setItem(archiveKey(OWNER), concurrentArchive);
    const marker = makeMarker(preImage);
    const recovery = makeRecovery(marker);

    await recovery.rollback('retry-queue', makeContext(marker));

    expect(localStorage.getItem(reviewKey(OWNER))).toBe(ownerReview);
    const archived = readPreservedArchive(OWNER);
    expect(archived).toContainEqual(expect.objectContaining({ rawValue: ownerArchive }));
    expect(archived).toContainEqual(expect.objectContaining({
      rawValue: 'prior conflict evidence',
      reason: 'conflict',
    }));
  });

  it('replays the same marker rollback deterministically without duplicating evidence or pending retry items', async () => {
    const ownerReview = reviewRaw('owner-review', 'owner content');
    const concurrentReview = reviewRaw('concurrent-review', 'concurrent content');
    localStorage.setItem(reviewKey(OWNER), ownerReview);

    const preImage = await capturePreImage();
    localStorage.removeItem(archiveKey(OWNER));
    localStorage.setItem(reviewKey(OWNER), concurrentReview);
    const marker = makeMarker(preImage);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const recovery = makeRecovery(marker);
      await recovery.rollback('retry-queue', makeContext(marker));
      expect(localStorage.getItem(reviewKey(OWNER))).toBe(ownerReview);
    }

    expect(readPreservedArchive(OWNER).filter(item => item['rawValue'] === concurrentReview))
      .toHaveLength(1);

    await restoreRetryQueue(OWNER, [retryItem]);
    await restoreRetryQueue(OWNER, [retryItem]);
    const localStorageQueue = JSON.parse(
      localStorage.getItem('nanoflow.retry-queue') ?? '{"items":[]}',
    ) as { items: Array<Record<string, unknown>> };
    expect(localStorageQueue.items.filter(item => item['id'] === retryItem.id)).toHaveLength(1);
  });

  it('rejects an owner/scope mismatch before any retry-queue write', async () => {
    const ownerReview = reviewRaw('owner-review', 'owner content');
    localStorage.setItem(reviewKey(OWNER), ownerReview);
    const preImage = await capturePreImage();
    const marker = makeMarker(preImage);
    const retryQueueSlot = structuredClone(marker.preImage.retryQueue) as {
      legacyActionReview?: LegacyActionReviewOwnerEnvelope;
    };
    expect(retryQueueSlot.legacyActionReview).toBeDefined();
    retryQueueSlot.legacyActionReview!.ownerUserId = FOREIGN;
    marker.preImage.retryQueue = retryQueueSlot as never;
    const setItem = vi.spyOn(localStorage, 'setItem');

    expect(() => decodeLocalBackupUiRestoreStageSnapshots(marker)).toThrow(/retryQueue/);
    expect(setItem).not.toHaveBeenCalled();
    expect(validateDataSafetyExportPackage(
      buildOwnerPackage(retryQueueSlot.legacyActionReview),
    ).valid).toBe(false);
    expect(localStorage.getItem(reviewKey(OWNER))).toBe(ownerReview);
  });
});
