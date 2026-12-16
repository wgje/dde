import { readFocusArchiveDeadLetterExportSnapshot } from './focus-conflict-archive-backup.helpers';
import { FOCUS_CONFIG } from '../config/focus.config';
import { offlineSnapshotWriteOrder } from './offline-snapshot-write-order.controller';
import { PARKING_CONFIG } from '../config/parking.config';
import { isProjectSyncCursor } from '../app/core/state/persistence';
import type {
  BackupLocalState,
  BackupPendingAttachmentUpload,
} from '../../supabase/functions/_shared/backup-utils';
import {
  AttachmentUploadOutboxSnapshotError,
  type AttachmentUploadOutboxService,
  type PendingAttachmentUploadExportSnapshot,
  type PendingAttachmentUploadLegacyEvidence,
} from './attachment-upload-outbox.service';
import type { AttachmentCleanupOutboxService } from './attachment-cleanup-outbox.service';
import { blobToBase64 } from './disaster-backup-blob.helpers';
import {
  getAllFromStore,
  getByKey,
  openExistingDb,
  openExistingDbWithStatus,
  safeGetLocalStorage,
  safeParseJson,
} from './disaster-backup-browser-storage.helpers';
import { buildDisasterBackupDataSafetySnapshot } from './disaster-backup-data-safety.helpers';
import {
  captureLegacyRetryReviewDeviceRecovery,
  parseLegacyRetryReviewArchiveStorageValue,
  parseLegacyRetryReviewStorageValue,
  ownerScopedLegacyRetryReviewArchiveStorageKey,
  ownerScopedLegacyRetryReviewStorageKey,
  type LegacyRetryReviewArchiveMark,
} from './legacy-retry-review-backup.helpers';
import { captureLegacyActionReviewForOwner } from './legacy-action-review-backup.helpers';
import {
  filterConnectionTombstonesByVisibleProjects,
  filterTaskTombstonesByVisibleProjects,
  isLaunchSnapshotOwnedByCurrentUser,
  pickNewerDockSnapshot,
  toDockSnapshotCandidate,
} from './disaster-backup-local-state.helpers';
import type { DataSafetyAuditPersistence } from './data-safety-audit-persistence';
import { createOfflineCommandStore, type OfflineCommandStoreExport } from './sync/offline-command-store';
import type { AttachmentRestoreHoldRegistryService } from './attachment-restore-hold-registry.service';
import type { AttachmentRestoreHoldRegistrySnapshot } from './attachment-restore-hold-registry.types';
import type { OfflineSyncCommandEnvelope } from './sync/offline-sync-command-envelope';
import { mergeConflictStorageSources } from './conflict-storage-source-merge.helpers';
import type { ConflictEvidenceSourceEntry, ConflictRecord, ConflictStorageService } from './conflict-storage.service';
import type { ExternalSourceCacheService } from '../app/core/external-sources/external-source-cache.service';
import {
  buildRetryQueueMemoryEvidence,
  RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE,
  RETRY_QUEUE_EXPORT_DIVERGENCE_CODE,
  RETRY_QUEUE_FENCE_UNREADABLE_CODE,
  RETRY_QUEUE_FENCE_UNRESOLVED_CODE,
  RETRY_QUEUE_ITEM_INVALID_CODE,
  RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
  RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE,
  RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE,
  assertRetryQueueRowFatalSafe,
  readRetryQueueRemovalFenceJournal,
  RETRY_QUEUE_ROW_BUDGET,
  createRetryQueueRawInspectError,
  createRetryQueueRowFatalError,
  normalizeRetryQueueMemorySnapshot,
  resolveRetryQueueRowOwner,
  type RetryQueueExportCoverage,
  type RetryQueueDiskCoverage,
  type RetryQueueIndexedDbReadStatus,
  type RetryQueueMemorySnapshot,
  type RetryQueueRawMemoryCoverage,
  type RetryQueueRawMemorySourceEvidence,
  type RetryQueueRawInspectField,
  type RetryQueueRemovalFenceJournalEvidence,
} from './retry-queue-raw-evidence';

const DOCK_SNAPSHOT_IDB_DB_NAME = 'keyval-store';
const DOCK_SNAPSHOT_IDB_STORE_NAME = 'keyval';
const DOCK_SNAPSHOT_IDB_KEY_PREFIX = 'nanoflow.focus-session.v5';
const OFFLINE_SNAPSHOT_STORAGE_KEY = 'nanoflow.offline-cache-v2';
const OFFLINE_SNAPSHOT_RECORD_PREFIX = 'offline-snapshot:';
const LAUNCH_SNAPSHOT_STORAGE_KEY_V1 = 'nanoflow.launch-snapshot.v1';
const LAUNCH_SNAPSHOT_STORAGE_KEY_V2 = 'nanoflow.launch-snapshot.v2';
const RETRY_QUEUE_DB_NAME = 'nanoflow-retry-queue';
const RETRY_QUEUE_STORE_NAME = 'offline_mutation_queue';
const RETRY_QUEUE_STORAGE_KEY = 'nanoflow.retry-queue';
const RETRY_QUEUE_STORAGE_VERSION = 1;
const RETRY_QUEUE_UNKNOWN_OUTCOME_FENCE_PREFIX = 'nanoflow.retry-queue.pending-unknown-outcome.';

type UnknownRecord = Record<string, unknown>;
type RetryQueueExportSource = 'IndexedDB' | 'localStorage';

interface RetryQueueExportEntry {
  item: UnknownRecord;
  source: RetryQueueExportSource;
  identity: RetryQueueExportIdentity;
}

interface RetryQueueExportIdentity {
  id: string;
  operationId: string;
  ownerUserId: string;
  entityKey: string;
}

interface RetryQueueUnknownOutcomeBackupFence {
  schemaVersion: 1;
  ownerUserId: string;
  queueItemId: string;
  entityType: 'task' | 'project' | 'connection' | 'blackbox';
  operation: 'upsert' | 'delete';
  entityId: string;
  sourceUserId: string | null;
  operationId: string;
  lastFailure: {
    errorType: string;
    message: string;
    remoteOutcome: 'unknown';
    recordedAt: number;
  };
  createdAt: number;
}

export type BackupConflictStorageEvidenceEntry = ConflictEvidenceSourceEntry;

export interface DisasterBackupLocalStateReaderDeps {
  conflictStorage: Pick<ConflictStorageService, 'readAllConflictEvidenceForExport'>;
  captureAuthIdentityFence: () => string;
  externalSourceCache: Pick<ExternalSourceCacheService, 'loadPendingLinks'>;
  attachmentUploadOutbox: {
    snapshotPendingUploadsForExport?: (ownerUserId: string) => Promise<PendingAttachmentUploadExportSnapshot>;
    listPendingUploads?: AttachmentUploadOutboxService['listPendingUploads'];
  } | null;
  attachmentCleanupOutbox?: Pick<AttachmentCleanupOutboxService, 'snapshotPendingCleanups'> | null;
  attachmentRestoreHoldRegistry?: Pick<AttachmentRestoreHoldRegistryService, 'exportSnapshot'> | null;
  dataSafetyAuditPersistence: DataSafetyAuditPersistence;
  readSyncState?: () => {
    lastSyncTime: string | null;
    pendingCount: number;
  };
  /** Direct RetryQueueService snapshot; unavailable when no service instance exists. */
  retryQueueMemorySnapshot?: (
    ownerUserId: string,
  ) => RetryQueueMemorySnapshot | Promise<RetryQueueMemorySnapshot>;
}

export type DisasterBackupLocalState = BackupLocalState & {
  attachmentUploadLegacyEvidence?: PendingAttachmentUploadLegacyEvidence[];
  conflictStorageEvidence?: BackupConflictStorageEvidenceEntry[];
};

interface DisasterBackupLocalStateParts {
  indexedSnapshot: string | null;
  dockSnapshot: BackupLocalState['dockSnapshot'];
  launchSnapshot: BackupLocalState['launchSnapshot'];
  parkedTaskCache: BackupLocalState['parkedTaskCache'];
  retryQueue: unknown[];
  retryQueueMemoryEvidence?: RetryQueueRawMemorySourceEvidence;
  retryQueueRemovalFenceJournal?: RetryQueueRemovalFenceJournalEvidence;
  retryQueueCoverage: RetryQueueExportCoverage;
  legacyRetryReview: unknown[];
  legacyRetryReviewArchive: LegacyRetryReviewArchiveMark[];
  legacyRetryReviewDevice: BackupLocalState['legacyRetryReviewDevice'];
  legacyActionReview: BackupLocalState['legacyActionReview'];
  actionQueue: unknown;
  deadLetters: unknown[];
  focusConflictArchives: BackupLocalState['focusConflictArchives'];
  conflicts: BackupLocalState['conflicts'];
  conflictStorageEvidence?: BackupConflictStorageEvidenceEntry[];
  externalSourcePendingLinks: BackupLocalState['externalSourcePendingLinks'];
  attachmentUploadOutbox: {
    records: BackupPendingAttachmentUpload[];
    legacyEvidence: PendingAttachmentUploadLegacyEvidence[];
  };
  attachmentCleanupOutbox: {
    snapshot: boolean;
    entries: NonNullable<BackupLocalState['attachmentCleanupOutbox']>;
    metadata?: NonNullable<BackupLocalState['attachmentCleanupMetadata']>;
  };
  projectCursorRead: DisasterBackupProjectCursorReadReceipt | null;
  offlineCommandStoreExport?: OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown>;
  attachmentRestoreHoldRegistry?: AttachmentRestoreHoldRegistrySnapshot;
}

interface RetryQueueReadResult {
  items: unknown[];
  memoryEvidence?: RetryQueueRawMemorySourceEvidence;
  removalFenceJournal?: RetryQueueRemovalFenceJournalEvidence;
  coverage: RetryQueueExportCoverage;
}

export interface DisasterBackupProjectCursorReadReceipt {
  ownerUserId: string;
  projectIds: string[];
  rows: unknown[];
  missingProjectIds: string[];
}

export class DisasterBackupLocalStateReader {
  constructor(private readonly deps: DisasterBackupLocalStateReaderDeps) {}

  async readLocalState(
    ownerUserId: string | null,
    visibleProjectIds: Set<string>,
    snapshotOwnerUserId: string | null = ownerUserId,
    options: { requireRestorableMemoryCoverage?: boolean } = {},
  ): Promise<DisasterBackupLocalState> {
    const parts = await this.readLocalStateParts(
      ownerUserId,
      visibleProjectIds,
      snapshotOwnerUserId,
      true,
      true,
      options.requireRestorableMemoryCoverage === true,
    );
    return this.buildLocalState(
      ownerUserId,
      visibleProjectIds,
      parts,
      snapshotOwnerUserId,
    );
  }

  async readReloadCheckpointState(
    ownerUserId: string,
    visibleProjectIds: Set<string>,
  ): Promise<{
    localState: DisasterBackupLocalState;
    projectCursorRead: DisasterBackupProjectCursorReadReceipt | null;
  }> {
    const parts = await this.readLocalStateParts(ownerUserId, visibleProjectIds, ownerUserId);
    return {
      localState: this.buildLocalState(ownerUserId, visibleProjectIds, parts, ownerUserId),
      projectCursorRead: parts.projectCursorRead,
    };
  }

  private async readLocalStateParts(
    ownerUserId: string | null,
    visibleProjectIds: Set<string>,
    snapshotOwnerUserId: string | null,
    includeAttachmentRestoreHoldRegistry = false,
    strictAttachmentExport = false,
    requireRestorableMemoryCoverage = false,
  ): Promise<DisasterBackupLocalStateParts> {
    const [
      indexedSnapshot,
      dockSnapshot,
      launchSnapshot,
      parkedTaskCache,
      retryQueueRead,
      legacyRetryReview,
      legacyRetryReviewArchive,
      legacyRetryReviewDevice,
      legacyActionReview,
      deadLetterState,
      conflictRead,
      externalSourcePendingLinks,
      attachmentUploadOutbox,
      attachmentCleanupOutbox,
      projectCursorRead,
      offlineCommandStoreExport,
      attachmentRestoreHoldRegistry,
    ] = await Promise.all([
      this.readSnapshotFromIndexedDb(snapshotOwnerUserId),
      this.readDockSnapshot(snapshotOwnerUserId),
      this.readLaunchSnapshot(snapshotOwnerUserId),
      this.readParkedTaskCache(ownerUserId, visibleProjectIds),
      this.readRetryQueue(ownerUserId, requireRestorableMemoryCoverage),
      this.readLegacyRetryReview(ownerUserId),
      this.readLegacyRetryReviewArchive(ownerUserId),
      Promise.resolve(this.readLegacyRetryReviewDevice()),
      this.readLegacyActionReview(ownerUserId),
      ownerUserId ? readFocusArchiveDeadLetterExportSnapshot(ownerUserId)
        : Promise.resolve({ deadLetters: [], focusConflictArchives: null, actionQueue: null }),
      this.readConflictStorageEvidence(ownerUserId),
      this.deps.externalSourceCache.loadPendingLinks(),
      this.readAttachmentUploadOutbox(ownerUserId, strictAttachmentExport),
      this.readAttachmentCleanupOutbox(ownerUserId),
      this.readProjectCursors(ownerUserId, visibleProjectIds),
      ownerUserId
        ? createOfflineCommandStore().exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerUserId)
        : Promise.resolve<OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown> | undefined>(undefined),
      includeAttachmentRestoreHoldRegistry
        ? this.readAttachmentRestoreHoldRegistry(ownerUserId)
        : Promise.resolve<AttachmentRestoreHoldRegistrySnapshot | undefined>(undefined),
    ]);

    const { deadLetters, focusConflictArchives, actionQueue } = deadLetterState;
    return {
      indexedSnapshot,
      dockSnapshot,
      launchSnapshot,
      parkedTaskCache,
      retryQueue: retryQueueRead.items,
      retryQueueMemoryEvidence: retryQueueRead.memoryEvidence,
      ...(retryQueueRead.removalFenceJournal
        ? { retryQueueRemovalFenceJournal: retryQueueRead.removalFenceJournal }
        : {}),
      retryQueueCoverage: retryQueueRead.coverage,
      legacyRetryReview,
      legacyRetryReviewArchive,
      legacyRetryReviewDevice,
      legacyActionReview,
      actionQueue,
      deadLetters,
      focusConflictArchives,
      conflicts: conflictRead.conflicts,
      ...(conflictRead.evidence.length > 0
        ? { conflictStorageEvidence: conflictRead.evidence }
        : {}),
      externalSourcePendingLinks,
      attachmentUploadOutbox,
      attachmentCleanupOutbox,
      projectCursorRead,
      offlineCommandStoreExport,
      attachmentRestoreHoldRegistry,
    };
  }

  private async readConflictStorageEvidence(
    ownerUserId: string | null,
  ): Promise<{ conflicts: ConflictRecord[]; evidence: BackupConflictStorageEvidenceEntry[] }> {
    if (!ownerUserId) return { conflicts: [], evidence: [] };
    const authFence = this.deps.captureAuthIdentityFence();
    if (typeof authFence !== 'string' || authFence.length === 0) {
      throw new Error('Conflict backup requires an explicit auth fence');
    }
    if (typeof this.deps.conflictStorage.readAllConflictEvidenceForExport !== 'function') {
      throw new Error('Conflict readonly evidence reader is unavailable');
    }

    const result = await this.deps.conflictStorage.readAllConflictEvidenceForExport({
      ownerUserId,
      authFence,
    });
    if (result.status !== 'captured') {
      throw new Error(`Conflict evidence read failed: ${result.status}`);
    }
    const conflicts = result.entries.flatMap(entry => {
      const merged = mergeConflictStorageSources(entry.indexedDb, entry.fallback);
      return merged ? [merged] : [];
    });
    if (this.deps.captureAuthIdentityFence() !== authFence) {
      throw new Error('Conflict evidence auth fence changed during backup read');
    }
    return { conflicts, evidence: result.entries };
  }

  private buildLocalState(
    ownerUserId: string | null,
    visibleProjectIds: Set<string>,
    parts: DisasterBackupLocalStateParts,
    snapshotOwnerUserId: string | null,
  ): DisasterBackupLocalState {
    const pendingWrites = snapshotOwnerUserId ? offlineSnapshotWriteOrder.exportOwner(snapshotOwnerUserId) : [];
    return {
      offlineSnapshot: {
        localStorage: this.readOfflineSnapshotFromLocalStorage(snapshotOwnerUserId),
        indexedDb: parts.indexedSnapshot,
        ...(pendingWrites.length ? { pendingWrites } : {}),
      },
      dockSnapshot: parts.dockSnapshot,
      launchSnapshot: parts.launchSnapshot,
      parkedTaskCache: parts.parkedTaskCache,
      retryQueue: parts.retryQueue,
      ...(parts.retryQueueMemoryEvidence
        ? { retryQueueMemoryEvidence: parts.retryQueueMemoryEvidence }
        : {}),
      ...(parts.retryQueueRemovalFenceJournal
        ? { retryQueueRemovalFenceJournal: parts.retryQueueRemovalFenceJournal }
        : {}),
      retryQueueCoverage: parts.retryQueueCoverage,
      legacyRetryReview: parts.legacyRetryReview,
      legacyRetryReviewArchive: parts.legacyRetryReviewArchive,
      ...(parts.legacyRetryReviewDevice === undefined
        ? {}
        : { legacyRetryReviewDevice: parts.legacyRetryReviewDevice }),
      legacyActionReview: parts.legacyActionReview,
      actionQueue: parts.actionQueue,
      deadLetters: parts.deadLetters,
      focusConflictArchives: parts.focusConflictArchives,
      conflicts: parts.conflicts,
      ...(parts.conflictStorageEvidence
        ? { conflictStorageEvidence: parts.conflictStorageEvidence }
        : {}),
      taskTombstones: this.readTaskTombstones(visibleProjectIds),
      connectionTombstones: this.readConnectionTombstones(visibleProjectIds),
      externalSourcePendingLinks: parts.externalSourcePendingLinks,
      attachmentUploadOutbox: parts.attachmentUploadOutbox.records,
      ...(parts.attachmentUploadOutbox.legacyEvidence.length > 0
        ? { attachmentUploadLegacyEvidence: parts.attachmentUploadOutbox.legacyEvidence }
        : {}),
      ...(parts.attachmentCleanupOutbox.snapshot
        ? {
            attachmentCleanupOutbox: parts.attachmentCleanupOutbox.entries,
            attachmentCleanupMetadata: parts.attachmentCleanupOutbox.metadata,
          }
        : {}),
      ...(parts.attachmentRestoreHoldRegistry
        ? { attachmentRestoreHoldRegistry: parts.attachmentRestoreHoldRegistry }
        : {}),
      dataSafety: buildDisasterBackupDataSafetySnapshot({
        ownerUserId,
        retryQueue: parts.retryQueue,
        actionQueue: parts.actionQueue,
        deadLetters: parts.deadLetters,
        syncState: this.deps.readSyncState?.() ?? null,
        projectCursors: parts.projectCursorRead?.rows ?? [],
        dataSafetyAuditPersistence: this.deps.dataSafetyAuditPersistence,
        offlineCommandStoreExport: parts.offlineCommandStoreExport,
      }),
    };
  }

  /**
   * Export-only read. The reload checkpoint path must not open the registry DB so
   * startup stays independent of attachment restore hold evidence.
   */
  private async readAttachmentRestoreHoldRegistry(
    ownerUserId: string | null,
  ): Promise<AttachmentRestoreHoldRegistrySnapshot | undefined> {
    if (!this.deps.attachmentRestoreHoldRegistry || !ownerUserId) return undefined;
    try {
      return await this.deps.attachmentRestoreHoldRegistry.exportSnapshot(ownerUserId);
    } catch (error) {
      throw new Error('attachment restore hold registry export failed', { cause: error });
    }
  }

  private async readProjectCursors(
    ownerUserId: string | null,
    visibleProjectIds: Set<string>,
  ): Promise<DisasterBackupProjectCursorReadReceipt | null> {
    if (!ownerUserId) return null;
    const projectIds = [...visibleProjectIds].sort();
    if (projectIds.length === 0) {
      return { ownerUserId, projectIds, rows: [], missingProjectIds: [] };
    }

    let db: IDBDatabase | null | undefined;
    try {
      db = await openExistingDb('nanoflow-store-cache');
      if (!db || !db.objectStoreNames.contains('sync_cursors')) return null;

      const rows: unknown[] = [];
      const missingProjectIds: string[] = [];
      for (const projectId of projectIds) {
        const key = `project:${ownerUserId}:${projectId}`;
        const row = await getByKey<unknown>(db, 'sync_cursors', key);
        if (row === null || row === undefined) {
          missingProjectIds.push(projectId);
          continue;
        }
        if (!isCanonicalProjectCursorRecord(row, key, ownerUserId, projectId)) {
          throw new Error(`sync cursor record ${key} is invalid`);
        }
        rows.push({ projectId, userId: ownerUserId, cursor: row['cursor'] });
      }
      return { ownerUserId, projectIds, rows, missingProjectIds };
    } finally {
      db?.close();
    }
  }

  private async readAttachmentUploadOutbox(
    ownerUserId: string | null,
    strictAttachmentExport: boolean,
  ): Promise<{
    records: BackupPendingAttachmentUpload[];
    legacyEvidence: PendingAttachmentUploadLegacyEvidence[];
  }> {
    if (!strictAttachmentExport) {
      if (!ownerUserId || !this.deps.attachmentUploadOutbox?.listPendingUploads) {
        return { records: [], legacyEvidence: [] };
      }
      const pendingUploads = await this.deps.attachmentUploadOutbox.listPendingUploads(ownerUserId);
      return { records: await this.toBackupAttachmentUploads(pendingUploads), legacyEvidence: [] };
    }

    if (!ownerUserId) {
      throw new AttachmentUploadOutboxSnapshotError('owner-required');
    }
    const outbox = this.deps.attachmentUploadOutbox;
    if (!outbox?.snapshotPendingUploadsForExport) {
      throw new AttachmentUploadOutboxSnapshotError('strict-read-unavailable');
    }

    const snapshot = await outbox.snapshotPendingUploadsForExport(ownerUserId);
    return {
      records: await this.toBackupAttachmentUploads(snapshot.records),
      legacyEvidence: snapshot.legacyEvidence,
    };
  }

  private async toBackupAttachmentUploads(
    pendingUploads: Awaited<ReturnType<AttachmentUploadOutboxService['listPendingUploads']>>,
  ): Promise<BackupPendingAttachmentUpload[]> {
    return Promise.all(pendingUploads.map(async (upload) => ({
      ownerUserId: upload.ownerUserId,
      operationId: upload.operationId,
      attachmentId: upload.attachmentId,
      blobKey: upload.blobKey,
      fileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      createdAt: upload.createdAt,
      ...(upload.recovery ? { recovery: upload.recovery } : {}),
      encoding: 'base64' as const,
      blobBase64: await blobToBase64(upload.blob),
    })));
  }

  private async readAttachmentCleanupOutbox(
    ownerUserId: string | null,
  ): Promise<{
    snapshot: boolean;
    entries: NonNullable<BackupLocalState['attachmentCleanupOutbox']>;
    metadata?: NonNullable<BackupLocalState['attachmentCleanupMetadata']>;
  }> {
    if (!this.deps.attachmentCleanupOutbox || !ownerUserId) {
      return { snapshot: false, entries: [] };
    }
    const snapshot = await this.deps.attachmentCleanupOutbox.snapshotPendingCleanups(ownerUserId);
    const records = snapshot.records.map(record => ({
      ...record,
      source: 'cleanup-outbox' as const,
    }));
    // Owner restores carry only owner-proven records. Unverified legacy bytes stay
    // on the device and in the separate device-original export; only their count
    // remains here as evidence, so a restore cannot adopt foreign bytes.
    return {
      snapshot: true,
      entries: records,
      metadata: {
        schemaVersion: snapshot.schemaVersion,
        ownerUserId: snapshot.ownerUserId,
        nextSequence: snapshot.nextSequence,
        recordCount: snapshot.records.length,
        legacyEvidenceCount: snapshot.legacyRecords.length,
        readWindow: snapshot.readWindow,
      },
    };
  }

  private readTaskTombstones(visibleProjectIds: Set<string>): Record<string, unknown> {
    const parsed = readTombstoneLocalStorage('nanoflow.local-tombstones', {});
    return filterTaskTombstonesByVisibleProjects(parsed, visibleProjectIds);
  }

  private readConnectionTombstones(visibleProjectIds: Set<string>): unknown[] {
    const parsed = readTombstoneLocalStorage('nanoflow.local-connection-tombstones', []);
    return filterConnectionTombstonesByVisibleProjects(parsed, visibleProjectIds);
  }

  private async readSnapshotFromIndexedDb(ownerUserId: string | null): Promise<string | null> {
    if (!ownerUserId) {
      return null;
    }

    const db = await openExistingDb('nanoflow-offline-snapshots');
    if (!db) return null;

    try {
      const row = await getByKey<{ data?: string }>(
        db,
        'snapshots',
        `${OFFLINE_SNAPSHOT_RECORD_PREFIX}${ownerUserId}`,
      );
      return typeof row?.data === 'string' ? row.data : null;
    } finally {
      db.close();
    }
  }

  private readOfflineSnapshotFromLocalStorage(ownerUserId: string | null): string | null {
    if (!ownerUserId) {
      return null;
    }

    return safeGetLocalStorage(`${OFFLINE_SNAPSHOT_STORAGE_KEY}.${ownerUserId}`);
  }

  private async readDockSnapshot(
    ownerUserId: string | null,
  ): Promise<{ localStorage: string | null; indexedDb: unknown | null } | undefined> {
    const db = await openExistingDb(DOCK_SNAPSHOT_IDB_DB_NAME);
    const scope = ownerUserId ?? 'anonymous';
    const currentIdbKey = `${DOCK_SNAPSHOT_IDB_KEY_PREFIX}.${scope}`;
    const currentLegacyKey = `${PARKING_CONFIG.DOCK_SNAPSHOT_STORAGE_KEY}.${scope}`;

    const currentIdbSnapshot = db
      ? await getByKey<unknown>(db, DOCK_SNAPSHOT_IDB_STORE_NAME, currentIdbKey)
      : null;

    if (db) {
      db.close();
    }

    const newestIndexedDb = pickNewerDockSnapshot(
      toDockSnapshotCandidate('idb-current', currentIdbSnapshot),
      null,
    );
    const newestLegacy = pickNewerDockSnapshot(
      toDockSnapshotCandidate('legacy-current', safeGetLocalStorage(currentLegacyKey)),
      null,
    );

    if (!newestIndexedDb && !newestLegacy) {
      return undefined;
    }

    return {
      localStorage: newestLegacy?.localStorageValue ?? null,
      indexedDb: newestIndexedDb?.snapshot ?? null,
    };
  }

  private async readLaunchSnapshot(
    ownerUserId: string | null,
  ): Promise<{ v1: string | null; v2: string | null } | undefined> {
    const v1 = this.readOwnerScopedLaunchSnapshot(LAUNCH_SNAPSHOT_STORAGE_KEY_V1, ownerUserId);
    const v2 = this.readOwnerScopedLaunchSnapshot(LAUNCH_SNAPSHOT_STORAGE_KEY_V2, ownerUserId);

    if (!v1 && !v2) {
      return undefined;
    }

    return { v1, v2 };
  }

  private readOwnerScopedLaunchSnapshot(storageKey: string, ownerUserId: string | null): string | null {
    const raw = safeGetLocalStorage(storageKey);
    if (!raw) {
      return null;
    }

    const parsed = safeParseJson(raw);
    if (!isLaunchSnapshotOwnedByCurrentUser(parsed, ownerUserId)) {
      return null;
    }

    return raw;
  }

  private async readParkedTaskCache(
    ownerUserId: string | null,
    visibleProjectIds: Set<string>,
  ): Promise<{ entries: unknown[]; syncMetadata: Record<string, unknown> }> {
    if (!ownerUserId) {
      return { entries: [], syncMetadata: {} };
    }

    const db = await openExistingDb(FOCUS_CONFIG.SYNC.IDB_NAME);
    if (!db) {
      return { entries: [], syncMetadata: {} };
    }

    try {
      const [entries, metadataRows] = await Promise.all([
        getAllFromStore(db, FOCUS_CONFIG.IDB_STORES.PARKED_TASKS),
        getAllFromStore<{ key: string; value: unknown }>(db, FOCUS_CONFIG.IDB_STORES.SYNC_METADATA),
      ]);

      const ownerCursorKey = `parking_last_sync_time:${encodeURIComponent(ownerUserId)}`;
      const syncMetadata = Object.fromEntries(
        metadataRows
          .filter((row): row is { key: string; value: unknown } =>
            !!row && row.key === ownerCursorKey)
          .map((row) => [row.key, row.value]),
      );

      const filteredEntries = entries.flatMap((entry) => {
        if (!isUnknownRecord(entry)) throw new Error('parked task cache contains an invalid owner');
        const entryOwnerUserId = nonEmptyString(entry['ownerUserId']);
        if (!entryOwnerUserId) throw new Error('parked task cache contains an invalid owner');
        if (entryOwnerUserId !== ownerUserId) return [];

        const projectId = nonEmptyString(entry['projectId']);
        if (!projectId) throw new Error('parked task cache contains an invalid project');
        if (!visibleProjectIds.has(projectId)) return [];

        const task = isUnknownRecord(entry['task']) ? entry['task'] : null;
        const taskId = nonEmptyString(entry['taskId']);
        const taskEntityId = task ? nonEmptyString(task['id']) : null;
        const updatedAt = nonEmptyString(entry['updatedAt']);
        if (!task || !taskEntityId || typeof task['content'] !== 'string'
          || taskId !== `${encodeURIComponent(ownerUserId)}:${taskEntityId}`
          || !updatedAt || !Number.isFinite(Date.parse(updatedAt))) {
          throw new Error('parked task cache contains an invalid visible entry');
        }
        return [entry];
      });

      return {
        entries: filteredEntries,
        syncMetadata: filteredEntries.length > 0 ? syncMetadata : {},
      };
    } finally {
      db.close();
    }
  }

  private async readRetryQueue(
    ownerUserId: string | null,
    requireRestorableMemoryCoverage: boolean,
  ): Promise<RetryQueueReadResult> {
    if (!ownerUserId) {
      return {
        items: [],
        coverage: unavailableRetryQueueCoverage(null),
      };
    }

    let fallbackRaw: string | null;
    try {
      fallbackRaw = readRetryQueueLocalStorageValue();
    } catch (error) {
      if (requireRestorableMemoryCoverage) {
        throw createRetryQueueRawInspectError(RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE);
      }
      throw error;
    }
    const fallbackItems = parseRetryQueueLocalStorageItems(fallbackRaw);
    const indexedDbRead = await readRetryQueueIndexedDbItems();
    const diskCoverage: RetryQueueDiskCoverage = {
      indexedDB: indexedDbRead.status,
      localStorage: fallbackRaw === null ? 'missing' : 'parsed',
    };
    if (requireRestorableMemoryCoverage && !isRestorableRetryQueueDiskCoverage(diskCoverage)) {
      throw createRetryQueueRawInspectError(RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE);
    }
    const removalFenceJournal = readRetryQueueRemovalFenceJournal(ownerUserId);
    if (requireRestorableMemoryCoverage && !removalFenceJournal.coverage.complete) {
      throw createRetryQueueRawInspectError(RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE);
    }

    const items = mergeRetryQueueExportItems(indexedDbRead.items, fallbackItems, ownerUserId);
    const retryQueue = applyRetryQueueUnknownOutcomeFences(items, ownerUserId);
    const memorySnapshot = await this.readRetryQueueMemorySnapshot(ownerUserId);
    const diskOwnerQueueIds = new Set(
      retryQueue
        .map(item => nonEmptyString(item['id']))
        .filter((id): id is string => id !== null),
    );
    const memory = await buildRetryQueueMemoryEvidence({
      ownerUserId,
      snapshot: memorySnapshot,
      diskOwnerQueueIds,
    });
    let memoryCoverage = evaluateRetryQueueMemoryAgainstDisk(retryQueue, memory);
    if (!isRestorableRetryQueueDiskCoverage(diskCoverage)) {
      memoryCoverage = { ...memoryCoverage, fullRecoveryEligible: false };
    }
    if (requireRestorableMemoryCoverage) {
      if (memoryCoverage.status !== 'parsed'
        || !memoryCoverage.ownerScoped
        || !memoryCoverage.complete) {
        throw createRetryQueueRawInspectError(
          RETRY_QUEUE_MEMORY_EVIDENCE_UNAVAILABLE_CODE,
        );
      }
      if (!memoryCoverage.fullRecoveryEligible) {
        throw createRetryQueueRawInspectError(
          RETRY_QUEUE_MEMORY_EVIDENCE_UNPROVEN_CODE,
          'item',
        );
      }
    }
    return {
      items: retryQueue,
      memoryEvidence: memory.source,
      removalFenceJournal,
      coverage: {
        schemaVersion: 1,
        ownerUserId,
        retryQueueContainsMemoryRows: false,
        disk: diskCoverage,
        memory: memoryCoverage,
        removalFences: removalFenceJournal.coverage,
      },
    };
  }

  private async readRetryQueueMemorySnapshot(
    ownerUserId: string,
  ): Promise<RetryQueueMemorySnapshot> {
    const provider = this.deps.retryQueueMemorySnapshot;
    if (!provider) return { status: 'unavailable' };
    try {
      return normalizeRetryQueueMemorySnapshot(await provider(ownerUserId));
    } catch {
      return { status: 'read-error' };
    }
  }

  private readLegacyRetryReviewArchive(ownerUserId: string | null): LegacyRetryReviewArchiveMark[] {
    if (!ownerUserId || typeof localStorage === 'undefined') {
      return [];
    }

    const key = ownerScopedLegacyRetryReviewArchiveStorageKey(ownerUserId);
    let raw: string | null;
    try {
      raw = localStorage.getItem(key);
    } catch (error) {
      throw new Error(`Legacy Retry Review archive read failed for ${key}: ${formatError(error)}`);
    }
    return parseLegacyRetryReviewArchiveStorageValue(raw, ownerUserId);
  }
  private readLegacyActionReview(ownerUserId: string | null): unknown {
    if (!ownerUserId || typeof localStorage === 'undefined') return undefined;
    return captureLegacyActionReviewForOwner(ownerUserId);
  }

  /** Device evidence is independent of the signed-in owner and only exported when bytes exist. */
  private readLegacyRetryReviewDevice(): BackupLocalState['legacyRetryReviewDevice'] {
    if (typeof localStorage === 'undefined') return undefined;
    const envelope = captureLegacyRetryReviewDeviceRecovery();
    return envelope.snapshots.length > 0 ? envelope : undefined;
  }

  private readLegacyRetryReview(ownerUserId: string | null): unknown[] {
    if (!ownerUserId || typeof localStorage === 'undefined') {
      return [];
    }

    const key = ownerScopedLegacyRetryReviewStorageKey(ownerUserId);
    let raw: string | null;
    try {
      raw = localStorage.getItem(key);
    } catch (error) {
      throw new Error(`Legacy Retry Review read failed for ${key}: ${formatError(error)}`);
    }
    return parseLegacyRetryReviewStorageValue(raw, ownerUserId);
  }



}

function evaluateRetryQueueMemoryAgainstDisk(
  diskItems: UnknownRecord[],
  memory: Awaited<ReturnType<typeof buildRetryQueueMemoryEvidence>>,
): RetryQueueRawMemoryCoverage {
  if (memory.source.itemCount === null) return memory.coverage;
  const diskById = new Map<string, UnknownRecord>();
  for (const disk of diskItems) {
    const id = nonEmptyString(disk['id']);
    if (id && !diskById.has(id)) diskById.set(id, disk);
  }

  const seenMemoryIds = new Set<string>();
  let conflictCount = 0;
  let unprovableItemCount = 0;
  for (const row of memory.ownerRows) {
    const id = nonEmptyString(row['id']);
    if (!id || seenMemoryIds.has(id)) {
      unprovableItemCount += 1;
      continue;
    }
    seenMemoryIds.add(id);
    try {
      assertRetryQueueRowFatalSafe(row);
    } catch {
      unprovableItemCount += 1;
      continue;
    }
    const disk = diskById.get(id);
    if (!disk) continue;
    try {
      if (canonicalRetryQueueExportItem(row) !== canonicalRetryQueueExportItem(disk)) {
        conflictCount += 1;
      }
    } catch {
      unprovableItemCount += 1;
    }
  }
  for (const diskId of diskById.keys()) {
    if (!seenMemoryIds.has(diskId)) conflictCount += 1;
  }

  const memoryOnlyItemCount = memory.coverage.memoryOnlyItemCount;
  return {
    ...memory.coverage,
    memoryOnlyItemCount,
    conflictCount,
    unprovableItemCount,
    fullRecoveryEligible: memory.coverage.complete
      && memoryOnlyItemCount === 0
      && conflictCount === 0
      && unprovableItemCount === 0,
  };
}

function unavailableRetryQueueCoverage(ownerUserId: string | null): RetryQueueExportCoverage {
  return {
    schemaVersion: 1,
    ownerUserId,
    retryQueueContainsMemoryRows: false,
    memory: {
      source: 'memory',
      status: 'unavailable',
      ownerScoped: false,
      complete: false,
      restorable: false,
      mergedIntoRestorableQueue: false,
      itemCount: null,
      ownerItemCount: null,
      memoryOnlyItemCount: null,
      conflictCount: null,
      unprovableItemCount: null,
      fullRecoveryEligible: false,
      preservationFailure: null,
    },
  };
}

async function readRetryQueueIndexedDbItems(): Promise<{
  status: RetryQueueIndexedDbReadStatus;
  items: unknown[];
}> {
  const opened = await openExistingDbWithStatus(RETRY_QUEUE_DB_NAME);
  if (opened.status === 'missing') return { status: 'missing', items: [] };
  if (opened.status !== 'opened') return { status: opened.status, items: [] };

  try {
    if (!opened.db.objectStoreNames.contains(RETRY_QUEUE_STORE_NAME)) {
      return { status: 'store-missing', items: [] };
    }
    return {
      status: 'parsed',
      items: await getAllFromStore(opened.db, RETRY_QUEUE_STORE_NAME),
    };
  } catch {
    return { status: 'read-error', items: [] };
  } finally {
    opened.db.close();
  }
}

function isRestorableRetryQueueDiskCoverage(disk: RetryQueueDiskCoverage): boolean {
  return (disk.indexedDB === 'parsed' || disk.indexedDB === 'missing')
    && (disk.localStorage === 'parsed' || disk.localStorage === 'missing');
}

function readRetryQueueLocalStorageValue(): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(RETRY_QUEUE_STORAGE_KEY);
  } catch (error) {
    throw new Error(`RetryQueue localStorage read failed: ${formatError(error)}`);
  }
}

function readTombstoneLocalStorage(key: string, absentValue: unknown): unknown {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch (error) {
    throw new Error(`Tombstone localStorage read failed for ${key}: ${formatError(error)}`);
  }
  if (raw === null) return absentValue;

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Tombstone localStorage contains invalid JSON for ${key}: ${formatError(error)}`);
  }
}

function parseRetryQueueLocalStorageItems(raw: string | null): UnknownRecord[] {
  if (raw === null) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`RetryQueue localStorage is invalid JSON: ${formatError(error)}`);
  }

  let items: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (isUnknownRecord(parsed) && Array.isArray(parsed['items'])) {
    if (parsed['version'] !== RETRY_QUEUE_STORAGE_VERSION) {
      throw new Error(`RetryQueue localStorage has unsupported version: ${String(parsed['version'])}`);
    }
    items = parsed['items'];
  }
  if (!items) {
    throw new Error('RetryQueue localStorage has invalid shape');
  }
  if (items.some(item => !isUnknownRecord(item))) {
    throw createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'item');
  }
  return items as UnknownRecord[];
}

function applyRetryQueueUnknownOutcomeFences(
  queueItems: UnknownRecord[],
  ownerUserId: string,
): UnknownRecord[] {
  const fences = readRetryQueueUnknownOutcomeBackupFences(ownerUserId);
  if (fences.length === 0) return queueItems;

  const exportItems = queueItems.map(item => ({ ...item }));
  for (const fence of fences) {
    const item = exportItems.find(candidate => matchesRetryQueueUnknownOutcomeBackupFence(candidate, fence));
    if (!item) {
      throw createRetryQueueRawInspectError(RETRY_QUEUE_FENCE_UNRESOLVED_CODE);
    }
    item['lastFailure'] = { ...fence.lastFailure };
  }
  return exportItems;
}

function readRetryQueueUnknownOutcomeBackupFences(
  ownerUserId: string,
): RetryQueueUnknownOutcomeBackupFence[] {
  const key = `${RETRY_QUEUE_UNKNOWN_OUTCOME_FENCE_PREFIX}${encodeURIComponent(ownerUserId)}`;
  const latestByIdentity = new Map<string, RetryQueueUnknownOutcomeBackupFence>();

  for (const storageKind of ['local', 'session'] as const) {
    let storage: Storage | undefined;
    try {
      storage = storageKind === 'local'
        ? globalThis.localStorage
        : globalThis.sessionStorage;
    } catch {
      throw createRetryQueueRawInspectError(RETRY_QUEUE_FENCE_UNREADABLE_CODE);
    }
    if (typeof storage === 'undefined') continue;

    let raw: string | null;
    try {
      raw = storage.getItem(key);
    } catch {
      throw createRetryQueueRawInspectError(RETRY_QUEUE_FENCE_UNREADABLE_CODE);
    }
    if (raw === null) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw createRetryQueueRawInspectError(RETRY_QUEUE_FENCE_UNREADABLE_CODE);
    }
    if (!isRetryQueueUnknownOutcomeBackupFence(parsed)
      || parsed.ownerUserId !== ownerUserId) {
      throw createRetryQueueRawInspectError(RETRY_QUEUE_FENCE_UNREADABLE_CODE);
    }

    const identity = JSON.stringify([parsed.queueItemId, parsed.operationId]);
    const existing = latestByIdentity.get(identity);
    if (!existing || parsed.lastFailure.recordedAt > existing.lastFailure.recordedAt) {
      latestByIdentity.set(identity, parsed);
    }
  }

  return Array.from(latestByIdentity.values());
}

function isRetryQueueUnknownOutcomeBackupFence(
  value: unknown,
): value is RetryQueueUnknownOutcomeBackupFence {
  if (!isUnknownRecord(value) || !isUnknownRecord(value['lastFailure'])) return false;
  const lastFailure = value['lastFailure'];
  return value['schemaVersion'] === 1
    && typeof value['ownerUserId'] === 'string' && value['ownerUserId'].length > 0
    && typeof value['queueItemId'] === 'string' && value['queueItemId'].length > 0
    && (value['entityType'] === 'task'
      || value['entityType'] === 'project'
      || value['entityType'] === 'connection'
      || value['entityType'] === 'blackbox')
    && (value['operation'] === 'upsert' || value['operation'] === 'delete')
    && typeof value['entityId'] === 'string' && value['entityId'].length > 0
    && (value['sourceUserId'] === null
      || (typeof value['sourceUserId'] === 'string' && value['sourceUserId'].length > 0))
    && typeof value['operationId'] === 'string' && value['operationId'].length > 0
    && Number.isFinite(value['createdAt'])
    && typeof lastFailure['errorType'] === 'string'
    && typeof lastFailure['message'] === 'string'
    && lastFailure['remoteOutcome'] === 'unknown'
    && Number.isFinite(lastFailure['recordedAt']);
}

function matchesRetryQueueUnknownOutcomeBackupFence(
  item: UnknownRecord,
  fence: RetryQueueUnknownOutcomeBackupFence,
): boolean {
  const data = item['data'];
  return item['id'] === fence.queueItemId
    && item['type'] === fence.entityType
    && item['operation'] === fence.operation
    && isUnknownRecord(data)
    && data['id'] === fence.entityId
    && (item['sourceUserId'] ?? null) === fence.sourceUserId
    && item['operationId'] === fence.operationId;
}

function mergeRetryQueueExportItems(
  indexedDbItems: unknown[],
  fallbackItems: UnknownRecord[],
  ownerUserId: string,
): UnknownRecord[] {
  const merged: RetryQueueExportEntry[] = [];
  const byId = new Map<string, RetryQueueExportEntry>();
  const byOperationId = new Map<string, RetryQueueExportEntry>();
  const byEntity = new Map<string, RetryQueueExportEntry>();

  appendRetryQueueExportItems(
    merged,
    byId,
    byOperationId,
    byEntity,
    indexedDbItems,
    'IndexedDB',
    ownerUserId,
  );
  appendRetryQueueExportItems(
    merged,
    byId,
    byOperationId,
    byEntity,
    fallbackItems,
    'localStorage',
    ownerUserId,
  );

  return merged
    .filter(entry => entry.identity.ownerUserId === ownerUserId)
    .map(entry => entry.item)
    .sort(compareRetryQueueItems);
}

function appendRetryQueueExportItems(
  merged: RetryQueueExportEntry[],
  byId: Map<string, RetryQueueExportEntry>,
  byOperationId: Map<string, RetryQueueExportEntry>,
  byEntity: Map<string, RetryQueueExportEntry>,
  items: unknown[],
  source: RetryQueueExportSource,
  ownerUserId: string,
): void {
  for (const item of items) {
    if (!isUnknownRecord(item)) {
      throw createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'item');
    }
    const ownerKind = resolveRetryQueueRowOwner(item['sourceUserId'], ownerUserId);
    if (ownerKind === 'unknown') {
      throw createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'sourceUserId');
    }
    // Owner-first: a foreign row is skipped before any payload scan; never rewrite the owner.
    if (ownerKind === 'foreign') continue;
    assertRetryQueueRowFatalSafe(item);
    // A single-source row never reaches winner comparison, so apply the canonical budget here too.
    canonicalRetryQueueExportItem(item);
    const identity = readRetryQueueExportIdentity(item, source);
    const idMatch = byId.get(identity.id);
    const operationIdMatch = byOperationId.get(identity.operationId);
    const entityMatch = byEntity.get(identity.entityKey);
    const existing = idMatch ?? operationIdMatch ?? entityMatch;
    if (existing) {
      if ((idMatch && idMatch !== existing)
        || (operationIdMatch && operationIdMatch !== existing)
        || (entityMatch && entityMatch !== existing)
        || !sameRetryQueueExportIdentity(existing.identity, identity)) {
        throwRetryQueueExportDivergence(item, existing, source);
      }

      const winner = selectRetryQueueExportWinner(existing.item, item);
      if (!winner) throwRetryQueueExportDivergence(item, existing, source);
      if (winner === item) {
        existing.item = item;
        existing.source = source;
      }
      continue;
    }

    const entry = { item, source, identity };
    merged.push(entry);
    byId.set(identity.id, entry);
    byOperationId.set(identity.operationId, entry);
    byEntity.set(identity.entityKey, entry);
  }
}

/**
 * Malformed legacy rows are classified with a typed code and field name only.
 * The invalid value itself never enters the message, so a complete-package
 * failure can reach the raw-inspect exit without logging queue payloads.
 */
function readRetryQueueExportIdentity(
  item: UnknownRecord,
  _source: RetryQueueExportSource,
): RetryQueueExportIdentity {
  const id = requireRetryQueueString(item, 'id');
  const operationId = requireRetryQueueString(item, 'operationId');
  const ownerUserId = requireRetryQueueString(item, 'sourceUserId');
  const type = requireRetryQueueString(item, 'type');
  requireRetryQueueString(item, 'operation');
  const data = item['data'];
  if (!isUnknownRecord(data)) {
    throw createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'data');
  }
  const entityId = nonEmptyString(data['id']);
  if (!entityId) {
    throw createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'data');
  }
  if (!Number.isInteger(item['retryCount']) || (item['retryCount'] as number) < 0) {
    throw createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'retryCount');
  }
  if (typeof item['createdAt'] !== 'number' || !Number.isFinite(item['createdAt'])) {
    throw createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'createdAt');
  }
  return {
    id,
    operationId,
    ownerUserId,
    entityKey: `${ownerUserId}\u0000${type}\u0000${entityId}`,
  };
}

function requireRetryQueueString(
  item: UnknownRecord,
  field: Extract<RetryQueueRawInspectField, 'id' | 'operationId' | 'sourceUserId' | 'type' | 'operation'>,
): string {
  const value = nonEmptyString(item[field]);
  if (!value) {
    throw createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, field);
  }
  return value;
}

function sameRetryQueueExportIdentity(
  left: RetryQueueExportIdentity,
  right: RetryQueueExportIdentity,
): boolean {
  return left.id === right.id
    && left.operationId === right.operationId
    && left.ownerUserId === right.ownerUserId
    && left.entityKey === right.entityKey;
}

function selectRetryQueueExportWinner(
  existing: UnknownRecord,
  incoming: UnknownRecord,
): UnknownRecord | null {
  if (canonicalRetryQueueExportItem(existing) === canonicalRetryQueueExportItem(incoming)) {
    return existing;
  }
  if (canonicalRetryQueueExportItem(existing, true) !== canonicalRetryQueueExportItem(incoming, true)) {
    return null;
  }

  const existingRetryCount = existing['retryCount'] as number;
  const incomingRetryCount = incoming['retryCount'] as number;
  if (existingRetryCount !== incomingRetryCount) {
    return incomingRetryCount > existingRetryCount ? incoming : existing;
  }
  const existingFailureAt = retryQueueFailureRecordedAt(existing);
  const incomingFailureAt = retryQueueFailureRecordedAt(incoming);
  if (existingFailureAt !== incomingFailureAt) {
    return incomingFailureAt > existingFailureAt ? incoming : existing;
  }
  return null;
}

function retryQueueFailureRecordedAt(item: UnknownRecord): number {
  const failure = item['lastFailure'];
  return isUnknownRecord(failure)
    && typeof failure['recordedAt'] === 'number'
    && Number.isFinite(failure['recordedAt'])
    ? failure['recordedAt']
    : -1;
}

function isCanonicalProjectCursorRecord(
  value: unknown,
  expectedKey: string,
  ownerUserId: string,
  projectId: string,
): value is UnknownRecord {
  if (!isUnknownRecord(value)) return false;
  const committedAt = value['committedAt'];
  const cursor = value['cursor'];
  return value['key'] === expectedKey
    && value['scope'] === 'project'
    && value['userId'] === ownerUserId
    && value['projectId'] === projectId
    && typeof committedAt === 'string'
    && Number.isFinite(Date.parse(committedAt))
    && isProjectSyncCursor(cursor)
    && Number.isFinite(Date.parse(cursor.updatedAt));
}

function canonicalRetryQueueExportItem(item: UnknownRecord, omitRetryState = false): string {
  const comparable: UnknownRecord = { ...item };
  if (omitRetryState) {
    delete comparable['retryCount'];
    delete comparable['lastFailure'];
  }
  if (item['type'] === 'task' && isUnknownRecord(item['data'])) {
    const data = { ...item['data'] };
    delete data['displayId'];
    comparable['data'] = data;
  }
  return stableStringify(comparable);
}

function throwRetryQueueExportDivergence(
  _item: UnknownRecord,
  _existing: RetryQueueExportEntry,
  _source: RetryQueueExportSource,
): never {
  const error = new Error('RetryQueue export divergence between persisted sources') as Error & {
    code: typeof RETRY_QUEUE_EXPORT_DIVERGENCE_CODE;
  };
  error.code = RETRY_QUEUE_EXPORT_DIVERGENCE_CODE;
  throw error;
}

function compareRetryQueueItems(left: UnknownRecord, right: UnknownRecord): number {
  const createdAtComparison = numericSortValue(left['createdAt']) - numericSortValue(right['createdAt']);
  if (createdAtComparison !== 0) return createdAtComparison;

  const idComparison = compareStrings(nonEmptyString(left['id']) ?? '', nonEmptyString(right['id']) ?? '');
  if (idComparison !== 0) return idComparison;
  const operationIdComparison = compareStrings(
    nonEmptyString(left['operationId']) ?? '',
    nonEmptyString(right['operationId']) ?? '',
  );
  return operationIdComparison !== 0
    ? operationIdComparison
    : compareStrings(canonicalRetryQueueExportItem(left), canonicalRetryQueueExportItem(right));
}

function numericSortValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : Number.MAX_SAFE_INTEGER;
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isUnknownRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Iterative canonical JSON for export winner selection.
 *
 * Output keeps the previous recursive contract (sorted object keys, undefined object keys dropped,
 * array holes rendered as empty slots, JSON.stringify primitives) and adds:
 * - Date uses Date.prototype.getTime/toISOString via .call (valid -> ISO string, invalid -> null);
 *   own toJSON/toISOString overrides are never invoked.
 * - Every emitted node, including repeated shared references, counts against the row scan budget.
 *   Overrun throws the existing typed fatal verdict instead of expanding without bound.
 */
export function stableStringify(value: unknown): string {
  type ValueFrame = { kind: 'value'; value: unknown; depth: number; pathLength: number };
  type ArrayFrame = {
    kind: 'array'; value: unknown[]; depth: number; pathLength: number; index: number; parts: string[];
  };
  type ObjectFrame = {
    kind: 'object'; value: Record<string, unknown>; depth: number; pathLength: number; index: number;
    keys: string[]; parts: string[]; pendingKey: string | null;
  };
  const stack: Array<ValueFrame | ArrayFrame | ObjectFrame> = [];
  let nodes = 0;
  let output = '';

  const deliver = (text: string): void => {
    const parent = stack[stack.length - 1];
    if (!parent) {
      output = text;
      return;
    }
    if (parent.kind === 'array') {
      parent.parts.push(text);
      return;
    }
    if (parent.kind !== 'object') return;
    const key = parent.pendingKey ?? '';
    parent.pendingKey = null;
    parent.parts.push(`${JSON.stringify(key)}:${text}`);
  };

  const enter = (frame: ValueFrame): void => {
    nodes += 1;
    if (nodes > RETRY_QUEUE_ROW_BUDGET.maxNodes) throw createRetryQueueRowFatalError('nodes-limit');
    if (frame.depth > RETRY_QUEUE_ROW_BUDGET.maxDepth) throw createRetryQueueRowFatalError('depth-limit');
    if (frame.pathLength > RETRY_QUEUE_ROW_BUDGET.maxPathLength) throw createRetryQueueRowFatalError('path-length');
    const current = frame.value;
    if (current instanceof Date) {
      // Native prototype calls only: an own toJSON/toISOString override is never invoked.
      const time = Date.prototype.getTime.call(current);
      deliver(Number.isFinite(time) ? JSON.stringify(Date.prototype.toISOString.call(current)) : 'null');
      return;
    }
    if (current === null || typeof current !== 'object') {
      deliver(JSON.stringify(current) ?? 'undefined');
      return;
    }
    if (Array.isArray(current)) {
      if (current.length === 0) {
        deliver('[]');
        return;
      }
      stack.push({
        kind: 'array', value: current, depth: frame.depth, pathLength: frame.pathLength, index: 0, parts: [],
      });
      return;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
    if (keys.length === 0) {
      deliver('{}');
      return;
    }
    stack.push({
      kind: 'object', value: record, depth: frame.depth, pathLength: frame.pathLength, index: 0, keys, parts: [], pendingKey: null,
    });
  };

  stack.push({ kind: 'value', value, depth: 0, pathLength: 1 });
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.kind === 'value') {
      stack.pop();
      enter(frame);
      continue;
    }
    if (frame.kind === 'array') {
      if (frame.index < frame.value.length) {
        const index = frame.index;
        frame.index += 1;
        // JSON turns holes and explicit undefined elements into null; routing through a value
        // frame keeps node/depth/path budget checks in one place.
        const element = frame.value[index];
        stack.push({
          kind: 'value',
          value: element === undefined ? null : element,
          depth: frame.depth + 1,
          pathLength: frame.pathLength + 2 + String(index).length,
        });
        continue;
      }
      stack.pop();
      deliver(`[${frame.parts.join(',')}]`);
      continue;
    }
    if (frame.index < frame.keys.length) {
      const key = frame.keys[frame.index];
      frame.index += 1;
      frame.pendingKey = key;
      stack.push({
        kind: 'value', value: frame.value[key], depth: frame.depth + 1, pathLength: frame.pathLength + 1 + key.length,
      });
      continue;
    }
    stack.pop();
    deliver(`{${frame.parts.join(',')}}`);
  }
  return output;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
