import { Injector, signal } from '@angular/core';
import { vi } from 'vitest';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';
import { ProjectDataService, RetryQueueService } from '../core-bridge';
import { ExternalSourceCacheService } from '../app/core/external-sources/external-source-cache.service';
import { ActionQueueStorageService } from './action-queue-storage.service';
import { ActionQueueOwnerStorageService } from './action-queue-owner-storage.service';
import { ActionQueueSchedulerService } from './action-queue-scheduler.service';
import { QueueBackupService } from './queue-backup.service';
import { RetryQueueMemorySnapshotRegistry } from './retry-queue-memory-snapshot-provider';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { NetworkAwarenessService } from './network-awareness.service';
import { AuthService } from './auth.service';
import { ImportService } from './import.service';
import { ProjectStateService } from './project-state.service';
import { AttachmentUploadOutboxService } from './attachment-upload-outbox.service';
import { ConflictStorageService } from './conflict-storage.service';
import { BackupDataSafetyMetadataRestoreService } from './backup-data-safety-metadata-restore.service';
import { LocalBackupUiBlackBoxRestoreService } from './local-backup-ui-black-box-restore.service';
import { LocalBackupUiRestoreStageService } from './local-backup-ui-restore-stage.service';
import { captureLocalBackupUiRestorePreImage } from './local-backup-ui-restore-pre-image.service';
import { readLocalStateRestoreSnapshot } from './data-safety-indexeddb-local-state';
import type { LocalBackupUiRestoreMarker } from './local-backup-ui-restore-types';
import type { LocalBackupUiRestoreStageOperationContext } from './local-backup-ui-restore-stage-protocol';
import { createMockContext, mockLoggerService, mockToastService, mockNetworkAwarenessService } from './action-queue-storage.spec-helpers';
import { mockSentryLazyLoaderService } from '../test-setup.mocks';
import { createLocalDisasterBackupPayload } from './disaster-backup-payload.helpers';
import { DisasterBackupLocalStateReader } from './disaster-backup-local-state.reader';
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';

export function createArchiveRoundtripHarness(initialOwner = 'user-1') {
  const owner = signal<string | null>(initialOwner);
  let generation = 0;
  const injector = Injector.create({ providers: [
    ActionQueueStorageService, ActionQueueOwnerStorageService, ActionQueueSchedulerService,
    QueueBackupService, LocalBackupUiRestoreStageService,
    { provide: LoggerService, useValue: mockLoggerService },
    { provide: ToastService, useValue: mockToastService },
    { provide: NetworkAwarenessService, useValue: mockNetworkAwarenessService },
    { provide: SentryLazyLoaderService, useValue: mockSentryLazyLoaderService },
    { provide: AuthService, useValue: { currentUserId: owner } },
    ...[ImportService, ProjectStateService, ProjectDataService, ExternalSourceCacheService,
      AttachmentUploadOutboxService, RetryQueueService, ConflictStorageService,
      BackupDataSafetyMetadataRestoreService].map(provide => ({ provide, useValue: {} })),
    { provide: LocalBackupUiBlackBoxRestoreService, useValue: {
      decode: () => ({ before: [], target: [] }),
    } },
  ] });
  const storage = injector.get(ActionQueueStorageService);
  const context = createMockContext({
    captureCurrentOwnerStorageFence: () => {
      const capturedOwner = owner(); const capturedGeneration = generation;
      return () => owner() === capturedOwner && generation === capturedGeneration;
    },
  });
  storage.init(context);
  return {
    storage, context,
    backup: injector.get(QueueBackupService),
    stages: injector.get(LocalBackupUiRestoreStageService),
    switchOwner(nextOwner: string) { generation += 1; storage.reset(); owner.set(nextOwner); },
  };
}

export async function captureArchiveStageMarker(ownerUserId = 'user-1'): Promise<LocalBackupUiRestoreMarker> {
  const preImage = await captureLocalBackupUiRestorePreImage({
    ownerUserId, touchedProjectIds: [], retryQueueRestoreItems: [],
  }, {
    readCurrentProjects: () => [],
    readLocalStateSnapshot: readLocalStateRestoreSnapshot,
    readMetadata: async () => ({ projectCursors: [], lastSyncTime: null,
      replayLog: [], lastWriteExplain: null, taskTombstones: {}, connectionTombstones: [] }),
    readExternalLinks: async () => [], readExternalPendingLinks: async () => [],
    readAttachmentUploads: async () => [], encodeBlob: async () => '',
  }, { now: Date.now(), maxItemAgeMs: Number.MAX_SAFE_INTEGER, maxRetries: Number.MAX_SAFE_INTEGER });
  return {
    schemaVersion: 2, ownerUserId,
    runId: '11111111-1111-4111-8111-111111111111',
    restoreRunId: '22222222-2222-4222-8222-222222222222',
    actionQueueRestoreIdentity: { ownerUserId, restoreRunId: '22222222-2222-4222-8222-222222222222',
      participant: 'action-queue', sourceDigest: `sha256:${'a'.repeat(64)}`,
      token: '33333333-3333-4333-8333-333333333333', recordId: `queue-backup:${ownerUserId}`,
      identityDigest: `sha256:${'b'.repeat(64)}`, receiptId: `queue-backup-personal-restore-receipt:v2:${'b'.repeat(64)}` },
    createdAt: new Date().toISOString(), leaseExpiresAt: '2099-01-01T00:00:00.000Z',
    state: 'restoring', phase: 'dead-letters', completedStages: [], rollbackCompletedStages: [],
    source: { kind: 'local-file', reference: 'focus-archive.json', checksum: `sha256:${'a'.repeat(64)}` },
    touchedProjectIds: [], preImage, rollbackErrors: [],
  };
}

export function archiveStageContext(marker: LocalBackupUiRestoreMarker): LocalBackupUiRestoreStageOperationContext {
  return { marker: () => marker, checkpoint: vi.fn(async () => undefined),
    runWriterMutation: vi.fn(async (_source, write) => await write()) };
}

export function archiveStageOperations(
  harness: ReturnType<typeof createArchiveRoundtripHarness>,
  backup: BackupData,
  marker: LocalBackupUiRestoreMarker,
) {
  const operations = harness.stages.createOperations({
    ownerUserId: marker.ownerUserId, backup, data: {} as never, existingProjects: [],
    actionQueueRestore: { confirmPrepared: async () => 0, rollback: async () => undefined },
  });
  operations.decodePreImage(marker);
  return operations;
}

export async function exportArchiveDisasterJson(ownerUserId = 'user-1') {
  const memoryScope = Injector.create({ providers: [] });
  const memoryRegistry = new RetryQueueMemorySnapshotRegistry();
  const unregisterMemoryProvider = memoryRegistry.register(
    memoryScope,
    { id: 'archive-roundtrip-ready' },
    () => ({ status: 'ready', items: [] }),
  );
  try {
    const reader = new DisasterBackupLocalStateReader({
      conflictStorage: { getAllConflicts: async () => [] },
      externalSourceCache: { loadPendingLinks: async () => [] },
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
      retryQueueMemorySnapshot: owner => memoryRegistry.readForOwner(memoryScope, owner),
    });
    const payload = await createLocalDisasterBackupPayload({
      payloadBase: { projects: [], tasks: [], connections: [] }, userPreferences: [], blackBoxEntries: [],
      remoteState: { focusSessions: [], transcriptionUsage: [], routineTasks: [], routineCompletions: [] },
      localState: await reader.readLocalState(ownerUserId, new Set()),
      coverage: { includesProjectData: true, includesCloudUserState: false, includesLocalState: true },
      calculateChecksum: async json => {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
        return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
      },
    });
    return JSON.stringify(payload);
  } finally {
    unregisterMemoryProvider();
  }
}

