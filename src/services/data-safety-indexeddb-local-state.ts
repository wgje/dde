import {
  captureLocalMutationRecoveryStoreSnapshot,
  isLocalMutationRecoveryStoreSnapshotForOwner,
  restoreLocalMutationRecoveryEvidence,
  restoreLocalMutationRecoveryStoreSnapshot,
  type DataSafetyLocalMutationRecovery,
  type LocalMutationRecoveryStoreSnapshot,
} from './local-mutation-data-safety-bridge';
import { filterArchivedFocusActions } from './focus-conflict-archive-queue.helpers';
/**
 * data-safety local-state 恢复内部实现（从 data-safety-indexeddb-adapter 下切）
 *
 * 职责：RetryQueue / ActionQueue / DeadLetter / 审计 localStorage 的快照读取、
 * 恢复、回滚，以及跨中断恢复所用的 restore marker 读写与归一化。
 * adapter 只保留导出/恢复编排；本模块拥有 local-state 细节与共享的
 * IndexedDB/记录归一化基础工具。
 */
import {
  type DataSafetyCurrentLocalData,
  type DataSafetyEntityRecord,
  type DataSafetyExportPackage,
  type DataSafetySyncCursorRecord,
} from './data-safety-package';
import { assertFocusConflictArchiveRecordShape, decodeFocusConflictArchiveRecord, type FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { applyFocusConflictArchiveBackup, preflightFocusArchiveActionQueue, readFocusArchiveQueueRestoreSnapshot, restoreFocusArchiveDeadLetterSnapshot } from './focus-conflict-archive-backup.helpers';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import {
  createOfflineCommandStore,
  OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
  type OfflineCommandStoreExport,
} from './sync/offline-command-store';
import type { OfflineSyncCommandEnvelope } from './sync/offline-sync-command-envelope';
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';
import {
  type DeadLetterBackupRecord,
  type QueueBackupRecord,
} from './queue-backup.service';
import {
  normalizeDeadLetterBackupRecord,
  normalizeQueueBackupRecord,
  restoreActionQueue,
  restoreDeadLetters,
  restoreQueueBackupRecord,
} from './data-safety-indexeddb-action-queue-local-state';
import {
  normalizeMarkerTombstoneRestoreSnapshot,
  readTombstoneLocalStateSnapshot,
  restoreTombstoneLocalStateSnapshot,
  restoreTombstones,
} from './data-safety-indexeddb-tombstone-local-state';
import {
  normalizeConflictRestoreSnapshot,
  readConflictRestoreSnapshot,
  restoreConflictRestoreSnapshot,
  restoreConflicts,
  type DataSafetyConflictRestoreSnapshot,
} from './data-safety-conflict-restore.helpers';
import {
  normalizeOfflineSnapshotRestoreSnapshot,
  readOfflineSnapshotRestoreSnapshot,
  type RestoreAuthorityWitness,
  restoreOfflineSnapshot,
  restoreOfflineSnapshotRestoreSnapshot,
  type DataSafetyOfflineSnapshotRestoreSnapshot,
} from './data-safety-offline-snapshot-restore.helpers';
import {
  createDataSafetyRestoreMarkerLease,
  getDataSafetyRestoreMarkerStorageKey,
  hasSameDataSafetyRestoreMarkerIdentity,
  isDataSafetyRestoreMarkerActive,
} from './data-safety-indexeddb-restore-marker-lease';
import {
  createDataSafetyRestoreMarkerJournal,
  type DataSafetyRestoreMarkerJournal,
} from './data-safety-restore-marker-journal';
import {
  prepareRetryQueueRestoreItems,
  readRetryQueueIndexedDbItems,
  restoreRetryQueue,
  rollbackRetryQueueIndexedDb,
  rollbackRetryQueueLocalStorage,
} from './data-safety-indexeddb-retry-queue-local-state';
import {
  normalizeProjectLocalStateMarkerSnapshot,
  readProjectLocalStateRestoreSnapshot,
  restoreDockSnapshotRestoreSnapshot,
  restoreLaunchSnapshotRestoreSnapshot,
  restoreParkedTaskCacheRestoreSnapshot,
  type ProjectLocalStateRestoreSnapshot,
} from './data-safety-indexeddb-local-state-snapshot.helpers';
import {
  isLegacyRetryReviewArchiveMark,
  LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY,
  mergeLegacyRetryReviewArchiveMarks,
  mergeLegacyRetryReviewItems,
  ownerScopedLegacyRetryReviewArchiveStorageKey,
  ownerScopedLegacyRetryReviewStorageKey,
  parseLegacyRetryReviewArchiveStorageValue,
  parseLegacyRetryReviewStorageValue,
  readOwnerScopedLegacyRetryReviewStorageValue,
  parseLegacyRetryReviewDeviceArchiveStorageValue,
  restoreLegacyRetryReviewDeviceArchiveStorageValue,
  restoreLegacyRetryReviewDeviceEvidence,
  restoreOwnerScopedLegacyRetryReviewArchiveStorageValue,
  restoreOwnerScopedLegacyRetryReviewStorageValue,
  serializeLegacyRetryReviewArchiveMarks,
  writeOwnerScopedLegacyRetryReviewItems,
} from './legacy-retry-review-backup.helpers';
import {
  applyLegacyActionReviewForOwner,
  assertLegacyActionReviewOwnerEnvelope,
  captureLegacyActionReviewForOwner,
  mergeLegacyActionReviewForOwner,
  restoreExactLegacyActionReviewForOwner,
  type LegacyActionReviewOwnerEnvelope,
} from './legacy-action-review-backup.helpers';

export type UnknownRecord = Record<string, unknown>;

export { collectTombstoneRestoreValidationErrors } from './data-safety-indexeddb-tombstone-local-state';
export {
  buildProjectLocalStateRestoreSnapshot,
  normalizeDockSnapshotRestoreSnapshot,
  normalizeLaunchSnapshotRestoreSnapshot,
  normalizeParkedTaskCacheRestoreSnapshot,
  restoreDockSnapshotRestoreSnapshot,
  restoreLaunchSnapshotRestoreSnapshot,
  restoreParkedTaskCacheRestoreSnapshot,
} from './data-safety-indexeddb-local-state-snapshot.helpers';
export type {
  DockSnapshotRestoreSnapshot,
  LaunchSnapshotRestoreSnapshot,
  ParkedTaskCacheRestoreSnapshot,
} from './data-safety-indexeddb-local-state-snapshot.helpers';

const RETRY_QUEUE_LOCAL_STORAGE_KEY = 'nanoflow.retry-queue';
const DATA_SAFETY_AUDIT_STORAGE_KEY_PREFIX = 'nanoflow.data-safety-audit';
const DATA_SAFETY_RESTORE_MARKER_SCHEMA_VERSION = 1;
const NOOP_RESTORE_CHECKPOINT = async (): Promise<void> => undefined;

export interface RestorableIndexedDbLocalData extends DataSafetyCurrentLocalData {
  meta: UnknownRecord | null;
}

export interface LocalStateRestoreSnapshotOptions {
  captureOfflineCommandStore?: boolean;
  localMutationRecovery?: DataSafetyLocalMutationRecovery;
}

export interface LocalStateRestoreSnapshot extends ProjectLocalStateRestoreSnapshot {
  retryQueueIndexedDbItems: UnknownRecord[] | null;
  retryQueueLocalStorageValue: string | null;
  retryQueueRestoreItems?: UnknownRecord[];
  legacyRetryReviewLocalStorageValue?: string | null;
  legacyRetryReviewArchiveLocalStorageValue?: string | null;
  legacyRetryReviewDeviceArchiveLocalStorageValue?: string | null;
  legacyActionReviewLocalStorageValue?: LegacyActionReviewOwnerEnvelope;
  actionQueueBackupRecord: QueueBackupRecord | null;
  actionQueueLocalStorageValue: string | null;
  deadLetterBackupRecord: DeadLetterBackupRecord | null;
  deadLetterLocalStorageValue: string | null;
  focusConflictArchiveRecord?: FocusConflictArchiveRecord | null;
  auditLocalStorageValue: string | null;
  taskTombstonesLocalStorageValue?: string | null;
  connectionTombstonesLocalStorageValue?: string | null;
  conflictRestoreSnapshot?: DataSafetyConflictRestoreSnapshot;
  offlineSnapshotRestoreSnapshot?: DataSafetyOfflineSnapshotRestoreSnapshot;
  offlineCommandStoreExport?: OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown>;
  localMutationRecoveryStoreSnapshot?: LocalMutationRecoveryStoreSnapshot;
}

export interface DataSafetyRestoreMarker {
  schemaVersion: typeof DATA_SAFETY_RESTORE_MARKER_SCHEMA_VERSION;
  ownerUserId: string;
  runId: string | null;
  createdAt: string;
  leaseExpiresAt: string | null;
  primaryStoreSnapshot: RestorableIndexedDbLocalData;
  localStateSnapshot: LocalStateRestoreSnapshot;
}

export { isDataSafetyRestoreMarkerActive } from './data-safety-indexeddb-restore-marker-lease';

// ==================== local-state 恢复 ====================

export async function restoreLocalState(
  pkg: DataSafetyExportPackage,
  retryQueueRestoreItems = prepareRetryQueueRestoreItems(pkg.ownerUserId, pkg.localState.retryQueue),
  canContinue: () => boolean = () => true,
): Promise<void> {
  const archive = await preflightFocusArchiveActionQueue(pkg.ownerUserId,
    pkg.localState.focusConflictArchives, pkg.localState.actionQueue);
  const actions = filterArchivedFocusActions(pkg.localState.actionQueue, archive);
  assertLocalStateRestoreContinuation([], canContinue);
  await restoreLocalMutationRecoveryEvidence(pkg.ownerUserId, pkg.localState.localMutationRecovery);
  assertLocalStateRestoreContinuation([], canContinue);
  await restoreRetryQueue(pkg.ownerUserId, retryQueueRestoreItems);
  assertLocalStateRestoreContinuation([], canContinue);
  if (pkg.localState.legacyActionReview !== undefined) {
    const current = captureLegacyActionReviewForOwner(pkg.ownerUserId);
    const merged = mergeLegacyActionReviewForOwner(current, pkg.localState.legacyActionReview, pkg.ownerUserId);
    applyLegacyActionReviewForOwner(merged, pkg.ownerUserId);
  }
  assertLocalStateRestoreContinuation([], canContinue);
  const legacyReviewItems = pkg.localState.legacyRetryReview;
  if (legacyReviewItems !== undefined) {
    const currentItems = parseLegacyRetryReviewStorageValue(
      readOwnerScopedLegacyRetryReviewStorageValue(pkg.ownerUserId),
      pkg.ownerUserId,
    );
    const mergedItems = mergeLegacyRetryReviewItems(
      currentItems,
      legacyReviewItems,
      pkg.ownerUserId,
    );
    writeOwnerScopedLegacyRetryReviewItems(pkg.ownerUserId, mergedItems);
    const actual = parseLegacyRetryReviewStorageValue(
      readOwnerScopedLegacyRetryReviewStorageValue(pkg.ownerUserId),
      pkg.ownerUserId,
    );
    if (JSON.stringify(actual) !== JSON.stringify(mergedItems)) {
      throw new Error('legacy retry review restore read-back failed');
    }
  }
  assertLocalStateRestoreContinuation([], canContinue);
  if (pkg.localState.legacyRetryReviewArchive !== undefined) {
    const incomingMarks = pkg.localState.legacyRetryReviewArchive;
    if (!incomingMarks.every(isLegacyRetryReviewArchiveMark)) {
      throw new Error('legacy retry review archive restore payload is invalid');
    }
    const archiveKey = ownerScopedLegacyRetryReviewArchiveStorageKey(pkg.ownerUserId);
    const currentMarks = parseLegacyRetryReviewArchiveStorageValue(
      readLocalStorageValue(archiveKey),
      pkg.ownerUserId,
    );
    const mergedMarks = mergeLegacyRetryReviewArchiveMarks(currentMarks, incomingMarks);
    if (mergedMarks.overflow) {
      throw new Error('legacy retry review archive restore exceeds capacity');
    }
    localStorage.setItem(archiveKey, serializeLegacyRetryReviewArchiveMarks(mergedMarks.marks));
    const archivedActual = parseLegacyRetryReviewArchiveStorageValue(
      readLocalStorageValue(archiveKey),
      pkg.ownerUserId,
    );
    if (JSON.stringify(archivedActual) !== JSON.stringify(mergedMarks.marks)) {
      throw new Error('legacy retry review archive restore read-back failed');
    }
  }
  assertLocalStateRestoreContinuation([], canContinue);
  if (pkg.localState.legacyRetryReviewDevice !== undefined) {
    restoreLegacyRetryReviewDeviceEvidence(pkg.localState.legacyRetryReviewDevice);
  }
  assertLocalStateRestoreContinuation([], canContinue);
  await restoreActionQueue(pkg.ownerUserId, actions);
  assertLocalStateRestoreContinuation([], canContinue);
  if (pkg.localState.focusConflictArchives !== undefined || archive !== null) {
    await applyFocusConflictArchiveBackup(pkg.ownerUserId, pkg.localState.focusConflictArchives,
      pkg.localState.deadLetters, NOOP_RESTORE_CHECKPOINT);
  } else {
    await restoreDeadLetters(pkg.ownerUserId, pkg.localState.deadLetters);
  }
  assertLocalStateRestoreContinuation([], canContinue);
  restoreTombstones(pkg);
  assertLocalStateRestoreContinuation([], canContinue);
  await restoreConflicts(pkg);
  assertLocalStateRestoreContinuation([], canContinue);
  await restoreOfflineSnapshot(pkg);
  assertLocalStateRestoreContinuation([], canContinue);
  const auditSaved = new DataSafetyAuditPersistence().save(pkg.ownerUserId, {
    replayLog: pkg.replayLog,
    lastWriteExplain: pkg.lastWriteExplain,
  });
  if (!auditSaved) {
    throw new Error('data-safety audit persistence failed');
  }
  assertLocalStateRestoreContinuation([], canContinue);
}

export async function readLocalStateRestoreSnapshot(
  ownerUserId: string,
  retryQueueItems: DataSafetyExportPackage['localState']['retryQueue'] = [],
  options: LocalStateRestoreSnapshotOptions = {},
): Promise<LocalStateRestoreSnapshot> {
  const retryQueueRestoreItems = prepareRetryQueueRestoreItems(ownerUserId, retryQueueItems);
  const [
    retryQueueIndexedDbItems, queueSnapshot, conflictRestoreSnapshot,
    offlineSnapshotRestoreSnapshot, projectLocalStateRestoreSnapshot,
    localMutationRecoveryStoreSnapshot,
  ] = await Promise.all([
    readRetryQueueIndexedDbItems(), readFocusArchiveQueueRestoreSnapshot(ownerUserId),
    readConflictRestoreSnapshot(ownerUserId), readOfflineSnapshotRestoreSnapshot(ownerUserId),
    readProjectLocalStateRestoreSnapshot(ownerUserId), captureLocalMutationRecoveryStoreSnapshot(ownerUserId, options.localMutationRecovery),
  ]);
  const { actionQueueBackupRecord, deadLetterBackupRecord, focusConflictArchiveRecord } = queueSnapshot;
  const offlineCommandStoreExport = options.captureOfflineCommandStore
    ? await createOfflineCommandStore().exportOwner<OfflineSyncCommandEnvelope, unknown>(ownerUserId)
    : undefined;

  const legacyReviewStorageKey = ownerScopedLegacyRetryReviewStorageKey(ownerUserId);
  const legacyActionReviewLocalStorageValue = captureLegacyActionReviewForOwner(ownerUserId);
  const legacyRetryReviewLocalStorageValue = readLocalStorageValue(legacyReviewStorageKey);
  parseLegacyRetryReviewStorageValue(legacyRetryReviewLocalStorageValue, ownerUserId);
  const legacyRetryReviewArchiveLocalStorageValue = readLocalStorageValue(
    ownerScopedLegacyRetryReviewArchiveStorageKey(ownerUserId),
  );
  parseLegacyRetryReviewArchiveStorageValue(legacyRetryReviewArchiveLocalStorageValue, ownerUserId);
  const legacyRetryReviewDeviceArchiveLocalStorageValue = readLocalStorageValue(
    LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY,
  );
  parseLegacyRetryReviewDeviceArchiveStorageValue(legacyRetryReviewDeviceArchiveLocalStorageValue);

  return {
    retryQueueIndexedDbItems,
    retryQueueLocalStorageValue: readLocalStorageValue(RETRY_QUEUE_LOCAL_STORAGE_KEY),
    retryQueueRestoreItems,
    legacyRetryReviewLocalStorageValue,
    legacyRetryReviewArchiveLocalStorageValue,
    legacyRetryReviewDeviceArchiveLocalStorageValue,
    legacyActionReviewLocalStorageValue,
    actionQueueBackupRecord,
    actionQueueLocalStorageValue: readLocalStorageValue(`${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${ownerUserId}`),
    deadLetterBackupRecord,
    focusConflictArchiveRecord,
    deadLetterLocalStorageValue: readLocalStorageValue(`${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerUserId}`),
    auditLocalStorageValue: readLocalStorageValue(`${DATA_SAFETY_AUDIT_STORAGE_KEY_PREFIX}.${ownerUserId}`),
    ...readTombstoneLocalStateSnapshot(),
    conflictRestoreSnapshot,
    offlineSnapshotRestoreSnapshot,
    ...(offlineCommandStoreExport ? { offlineCommandStoreExport } : {}),
    localMutationRecoveryStoreSnapshot,
    ...projectLocalStateRestoreSnapshot,
  };
}

export async function restoreLocalStateSnapshot(
  ownerUserId: string,
  snapshot: LocalStateRestoreSnapshot,
  canContinue: () => boolean = () => true,
): Promise<void> {
  snapshot = structuredClone(snapshot);
  await decodeFocusConflictArchiveRecord(snapshot.focusConflictArchiveRecord, ownerUserId);
  const errors: string[] = [];
  await restoreLocalMutationRecoveryStoreSnapshotForRollback(ownerUserId, snapshot.localMutationRecoveryStoreSnapshot, canContinue, errors);
  await restoreRetryQueueLocalStateSnapshot(ownerUserId, snapshot, canContinue, errors);
  await attemptLocalStateRollback(errors, 'legacyActionReview localStorage', () => {
    if (snapshot.legacyActionReviewLocalStorageValue) {
      restoreExactLegacyActionReviewForOwner(snapshot.legacyActionReviewLocalStorageValue, ownerUserId);
    }
  });
  assertLocalStateRestoreContinuation(errors, canContinue);
  await attemptLocalStateRollback(errors, 'legacyRetryReview localStorage', () => {
    restoreOwnerScopedLegacyRetryReviewStorageValue(
      ownerUserId,
      snapshot.legacyRetryReviewLocalStorageValue,
    );
  });
  await attemptLocalStateRollback(errors, 'legacyRetryReviewArchive localStorage', () => {
    restoreOwnerScopedLegacyRetryReviewArchiveStorageValue(
      ownerUserId,
      snapshot.legacyRetryReviewArchiveLocalStorageValue,
    );
  });
  await attemptLocalStateRollback(errors, 'legacyRetryReviewDevice archive localStorage', () => {
    restoreLegacyRetryReviewDeviceArchiveStorageValue(
      snapshot.legacyRetryReviewDeviceArchiveLocalStorageValue,
    );
  });
  assertLocalStateRestoreContinuation(errors, canContinue);
  await restoreQueueBacklogLocalStateSnapshot(ownerUserId, snapshot, canContinue, errors);
  await restoreTombstoneLocalStateSnapshot(snapshot, errors);
  assertLocalStateRestoreContinuation(errors, canContinue);
  await restoreExtendedLocalStateSnapshot(ownerUserId, snapshot, errors);
  assertLocalStateRestoreContinuation(errors, canContinue);
  await attemptLocalStateRollback(errors, 'dataSafetyAudit localStorage', () => {
    restoreLocalStorageValue(
      `${DATA_SAFETY_AUDIT_STORAGE_KEY_PREFIX}.${ownerUserId}`,
      snapshot.auditLocalStorageValue,
    );
  });
  assertLocalStateRestoreContinuation(errors, canContinue);
  if (snapshot.offlineCommandStoreExport) {
    await attemptLocalStateRollback(errors, 'offline command store', async () => {
      if (!canContinue()) throw new Error('restore ownership lost before offline command store rollback');
      await createOfflineCommandStore().restoreOwner(snapshot.offlineCommandStoreExport!, ownerUserId);
      if (!canContinue()) throw new Error('restore ownership lost after offline command store rollback');
    });
  }

  if (errors.length > 0) throw new Error(errors.join('; '));
}

export async function restoreRetryQueueRestoreSnapshot(
  ownerUserId: string,
  snapshot: Pick<
    LocalStateRestoreSnapshot,
    'retryQueueIndexedDbItems' | 'retryQueueLocalStorageValue'
  >,
  restoredItems: UnknownRecord[] = [],
  canContinue: () => boolean = () => true,
  checkpoint: () => Promise<void> = NOOP_RESTORE_CHECKPOINT,
): Promise<void> {
  const errors: string[] = [];
  await restoreRetryQueueLocalStateSnapshot(ownerUserId, {
    ...snapshot,
    retryQueueRestoreItems: restoredItems,
  } as LocalStateRestoreSnapshot, canContinue, errors, checkpoint);
  if (errors.length > 0) throw new Error(errors.join('; '));
}

export async function restoreActionQueueRestoreSnapshot(
  ownerUserId: string,
  snapshot: Pick<
    LocalStateRestoreSnapshot,
    'actionQueueBackupRecord' | 'actionQueueLocalStorageValue'
  >,
  canContinue: () => boolean = () => true,
  checkpoint: () => Promise<void> = NOOP_RESTORE_CHECKPOINT,
): Promise<void> {
  const errors: string[] = [];
  await restoreActionQueueLocalStateSnapshot(ownerUserId, snapshot, canContinue, errors, checkpoint);
  if (errors.length > 0) throw new Error(errors.join('; '));
}

export async function restoreDeadLetterRestoreSnapshot(
  ownerUserId: string,
  snapshot: Pick<
    LocalStateRestoreSnapshot,
    'deadLetterBackupRecord' | 'deadLetterLocalStorageValue' | 'focusConflictArchiveRecord'
  >,
  canContinue: () => boolean = () => true,
  checkpoint: () => Promise<void> = NOOP_RESTORE_CHECKPOINT,
): Promise<void> {
  const errors: string[] = [];
  await restoreDeadLetterLocalStateSnapshot(ownerUserId, snapshot, canContinue, errors, checkpoint);
  if (errors.length > 0) throw new Error(errors.join('; '));
}

export async function restoreConflictRestoreStateSnapshot(
  ownerUserId: string,
  snapshot: DataSafetyConflictRestoreSnapshot,
  checkpoint: () => Promise<void> = NOOP_RESTORE_CHECKPOINT,
): Promise<void> {
  await checkpoint();
  await restoreConflictRestoreSnapshot(ownerUserId, snapshot);
  await checkpoint();
}

export async function restoreOfflineProjectRestoreSnapshot(
  ownerUserId: string,
  snapshot: DataSafetyOfflineSnapshotRestoreSnapshot,
  checkpoint: () => Promise<void> = NOOP_RESTORE_CHECKPOINT,
  witness?: RestoreAuthorityWitness,
): Promise<void> {
  await checkpoint();
  await restoreOfflineSnapshotRestoreSnapshot(ownerUserId, snapshot, witness);
  await checkpoint();
}

async function restoreLocalMutationRecoveryStoreSnapshotForRollback(
  ownerUserId: string,
  snapshot: LocalMutationRecoveryStoreSnapshot | undefined,
  canContinue: () => boolean,
  errors: string[],
): Promise<void> {
  if (!snapshot) return;
  await attemptLocalStateRollback(errors, 'local mutation recovery evidence', async () => {
    if (!canContinue()) throw new Error('restore ownership lost before local mutation recovery rollback');
    await restoreLocalMutationRecoveryStoreSnapshot(ownerUserId, snapshot);
    if (!canContinue()) throw new Error('restore ownership lost after local mutation recovery rollback');
  });
  assertLocalStateRestoreContinuation(errors, canContinue);
}

async function restoreRetryQueueLocalStateSnapshot(
  ownerUserId: string,
  snapshot: LocalStateRestoreSnapshot,
  canContinue: () => boolean,
  errors: string[],
  checkpoint: () => Promise<void> = NOOP_RESTORE_CHECKPOINT,
): Promise<void> {
  await checkpoint();
  await attemptLocalStateRollback(errors, 'retryQueue IndexedDB', async () => {
    if (snapshot.retryQueueIndexedDbItems !== null) {
      await rollbackRetryQueueIndexedDb(
        ownerUserId,
        snapshot.retryQueueIndexedDbItems,
        snapshot.retryQueueRestoreItems,
        canContinue,
      );
    }
  });
  await checkpoint();
  assertLocalStateRestoreContinuation(errors, canContinue);
  await attemptLocalStateRollback(errors, 'retryQueue localStorage', () => {
    rollbackRetryQueueLocalStorage(
      ownerUserId,
      snapshot.retryQueueLocalStorageValue,
      snapshot.retryQueueRestoreItems,
      canContinue,
    );
  });
  await checkpoint();
  assertLocalStateRestoreContinuation(errors, canContinue);
}

async function restoreQueueBacklogLocalStateSnapshot(
  ownerUserId: string,
  snapshot: LocalStateRestoreSnapshot,
  canContinue: () => boolean,
  errors: string[],
): Promise<void> {
  await restoreActionQueueLocalStateSnapshot(ownerUserId, snapshot, canContinue, errors);
  await restoreDeadLetterLocalStateSnapshot(ownerUserId, snapshot, canContinue, errors);
}

async function restoreActionQueueLocalStateSnapshot(
  ownerUserId: string,
  snapshot: Pick<
    LocalStateRestoreSnapshot,
    'actionQueueBackupRecord' | 'actionQueueLocalStorageValue'
  >,
  canContinue: () => boolean,
  errors: string[],
  checkpoint: () => Promise<void> = NOOP_RESTORE_CHECKPOINT,
): Promise<void> {
  await checkpoint();
  await attemptLocalStateRollback(errors, 'actionQueue QueueBackup', async () => {
    await restoreQueueBackupRecord(`queue-backup:${ownerUserId}`, snapshot.actionQueueBackupRecord);
  });
  await checkpoint();
  assertLocalStateRestoreContinuation(errors, canContinue);
  await attemptLocalStateRollback(errors, 'actionQueue localStorage', () => {
    restoreLocalStorageValue(
      `${LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY}.${ownerUserId}`,
      snapshot.actionQueueLocalStorageValue,
    );
  });
  await checkpoint();
  assertLocalStateRestoreContinuation(errors, canContinue);
}

async function restoreDeadLetterLocalStateSnapshot(
  ownerUserId: string,
  snapshot: Pick<
    LocalStateRestoreSnapshot,
    'deadLetterBackupRecord' | 'deadLetterLocalStorageValue' | 'focusConflictArchiveRecord'
  >,
  canContinue: () => boolean,
  errors: string[],
  checkpoint: () => Promise<void> = NOOP_RESTORE_CHECKPOINT,
): Promise<void> {
  if (snapshot.focusConflictArchiveRecord !== undefined) {
    await attemptLocalStateRollback(errors, 'Focus archive and deadLetters QueueBackup', () => restoreFocusArchiveDeadLetterSnapshot(
      ownerUserId,
      { indexedDb: snapshot.deadLetterBackupRecord, localStorage: snapshot.deadLetterLocalStorageValue,
        focusConflictArchives: snapshot.focusConflictArchiveRecord },
      async () => { await checkpoint(); assertLocalStateRestoreContinuation(errors, canContinue); },
    ));
    assertLocalStateRestoreContinuation(errors, canContinue);
    return;
  }
  await checkpoint();
  await attemptLocalStateRollback(errors, 'deadLetters QueueBackup', async () => {
    await restoreQueueBackupRecord(`dead-letter-backup:${ownerUserId}`, snapshot.deadLetterBackupRecord);
  });
  await checkpoint();
  assertLocalStateRestoreContinuation(errors, canContinue);
  await attemptLocalStateRollback(errors, 'deadLetters localStorage', () => {
    restoreLocalStorageValue(
      `${LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY}.${ownerUserId}`,
      snapshot.deadLetterLocalStorageValue,
    );
  });
  await checkpoint();
  assertLocalStateRestoreContinuation(errors, canContinue);
}

async function restoreExtendedLocalStateSnapshot(
  ownerUserId: string,
  snapshot: LocalStateRestoreSnapshot,
  errors: string[],
): Promise<void> {
  if (snapshot.conflictRestoreSnapshot !== undefined) {
    await attemptLocalStateRollback(errors, 'conflicts', () => (
      restoreConflictRestoreSnapshot(ownerUserId, snapshot.conflictRestoreSnapshot!)
    ));
  }
  if (snapshot.offlineSnapshotRestoreSnapshot !== undefined) {
    await attemptLocalStateRollback(errors, 'offline snapshot', () => (
      restoreOfflineSnapshotRestoreSnapshot(ownerUserId, snapshot.offlineSnapshotRestoreSnapshot!)
    ));
  }
  if (snapshot.dockSnapshotRestoreSnapshot !== undefined) {
    await attemptLocalStateRollback(errors, 'dock snapshot', () => (
      restoreDockSnapshotRestoreSnapshot(ownerUserId, snapshot.dockSnapshotRestoreSnapshot!)
    ));
  }
  if (snapshot.launchSnapshotRestoreSnapshot !== undefined) {
    await attemptLocalStateRollback(errors, 'launch snapshot', () => (
      restoreLaunchSnapshotRestoreSnapshot(ownerUserId, snapshot.launchSnapshotRestoreSnapshot!)
    ));
  }
  if (snapshot.parkedTaskCacheRestoreSnapshot !== undefined) {
    await attemptLocalStateRollback(errors, 'parked task cache', () => (
      restoreParkedTaskCacheRestoreSnapshot(ownerUserId, snapshot.parkedTaskCacheRestoreSnapshot!)
    ));
  }
}

// ==================== restore marker ====================

type RestoreMarkerAcquisitionStage = 'create' | 'verify';

function describeRestoreMarkerAcquisitionReason(
  error: unknown,
  stage: RestoreMarkerAcquisitionStage,
): string {
  if (stage === 'verify') return 'ownership verification failed';
  if (error instanceof Error) {
    switch (error.message) {
      case 'data-safety restore marker already exists for this owner':
        return 'another run already owns the marker';
      case 'restore marker sentinel write failed and the committed marker could not be removed':
        return 'marker sentinel write and removal failed';
      case 'restore marker journal open timeout':
        return 'marker journal open timed out';
      case 'restore marker journal read failed':
        return 'marker journal read failed';
      case 'restore marker journal write failed':
        return 'marker journal write failed';
      case 'restore marker compatibility sentinel conflicts with the durable marker':
        return 'marker compatibility check failed';
      default:
        break;
    }
  }
  return 'marker storage operation failed';
}

async function classifyRemainingRestoreMarker(
  journal: DataSafetyRestoreMarkerJournal<DataSafetyRestoreMarker>,
  marker: DataSafetyRestoreMarker,
): Promise<'current-run' | 'another-run' | 'absent' | 'unknown'> {
  try {
    const currentMarker = await journal.read();
    if (!currentMarker) return 'absent';
    // The owner scope is shared by concurrent runs; only the unique marker
    // identity may classify the remaining record as belonging to this run.
    return hasSameDataSafetyRestoreMarkerIdentity(currentMarker, marker)
      ? 'current-run'
      : 'another-run';
  } catch {
    return 'unknown';
  }
}

async function throwRestoreMarkerAcquisitionFailure(
  journal: DataSafetyRestoreMarkerJournal<DataSafetyRestoreMarker>,
  marker: DataSafetyRestoreMarker,
  error: unknown,
  stage: RestoreMarkerAcquisitionStage,
): Promise<never> {
  const acquisitionReason = describeRestoreMarkerAcquisitionReason(error, stage);
  let cleanupFailed = false;
  let cleared = false;
  try {
    cleared = await journal.clear(marker);
  } catch {
    cleanupFailed = true;
  }
  if (cleared) {
    throw new Error(
      `restore marker acquisition failed (${acquisitionReason}); this run marker was cleared`,
    );
  }
  const remaining = await classifyRemainingRestoreMarker(journal, marker);
  const cleanupReason = cleanupFailed ? '; cleanup failed' : '';
  const outcome = remaining === 'current-run'
    ? 'current run marker retained for recovery'
    : remaining === 'another-run'
      ? 'another run marker preserved unchanged'
      : remaining === 'unknown'
        ? 'marker state UNKNOWN (state read-back failed)'
        : 'no restore marker was found';
  throw new Error(
    `restore marker acquisition failed (${acquisitionReason}${cleanupReason}); ${outcome}`,
  );
}

export async function writeDataSafetyRestoreMarker(
  ownerUserId: string,
  primaryStoreSnapshot: RestorableIndexedDbLocalData,
  localStateSnapshot: LocalStateRestoreSnapshot,
): Promise<DataSafetyRestoreMarker> {
  const journal = getFullRestoreMarkerJournal(ownerUserId);
  const existingMarker = await journal.read();
  if (existingMarker) {
    throw new Error(isDataSafetyRestoreMarkerActive(existingMarker)
      ? 'data-safety restore already in progress for this owner'
      : 'interrupted data-safety restore marker requires recovery');
  }

  const marker: DataSafetyRestoreMarker = {
    schemaVersion: DATA_SAFETY_RESTORE_MARKER_SCHEMA_VERSION,
    ...createDataSafetyRestoreMarkerLease(ownerUserId),
    primaryStoreSnapshot,
    localStateSnapshot,
  };
  let acquisitionStage: RestoreMarkerAcquisitionStage = 'create';
  try {
    await journal.create(marker);
    acquisitionStage = 'verify';
    if (!await journal.owns(marker)) {
      throw new Error('data-safety restore marker ownership lost during acquisition');
    }
    return marker;
  } catch (error) {
    // Creation can commit before a later ownership read fails. No entities have
    // changed yet; remove only this run's marker, never another run's evidence.
    return throwRestoreMarkerAcquisitionFailure(journal, marker, error, acquisitionStage);
  }
}

export async function readDataSafetyRestoreMarker(
  ownerUserId: string,
): Promise<DataSafetyRestoreMarker | null> {
  return await getFullRestoreMarkerJournal(ownerUserId).read();
}

export async function ownsDataSafetyRestoreMarker(marker: DataSafetyRestoreMarker): Promise<boolean> {
  return await getFullRestoreMarkerJournal(marker.ownerUserId).owns(marker);
}

export function hasDataSafetyRestoreMarkerSentinelOwnership(
  marker: DataSafetyRestoreMarker,
): boolean {
  return getFullRestoreMarkerJournal(marker.ownerUserId).hasSentinelOwnership(marker);
}

export async function claimExpiredDataSafetyRestoreMarker(
  marker: DataSafetyRestoreMarker,
): Promise<DataSafetyRestoreMarker | null> {
  return await getFullRestoreMarkerJournal(marker.ownerUserId).claimExpired(marker);
}

export async function renewDataSafetyRestoreMarkerLease(
  marker: DataSafetyRestoreMarker,
): Promise<boolean> {
  return (await getFullRestoreMarkerJournal(marker.ownerUserId).renew(marker)) !== null;
}

export async function clearDataSafetyRestoreMarker(marker: DataSafetyRestoreMarker): Promise<boolean> {
  return await getFullRestoreMarkerJournal(marker.ownerUserId).clear(marker);
}

function getFullRestoreMarkerJournal(
  ownerUserId: string,
): DataSafetyRestoreMarkerJournal<DataSafetyRestoreMarker> {
  return createDataSafetyRestoreMarkerJournal({
    markerKind: 'full-restore',
    ownerUserId,
    legacyStorageKey: getDataSafetyRestoreMarkerStorageKey(ownerUserId),
    normalize: value => normalizeDataSafetyRestoreMarker(value, ownerUserId),
  });
}

function normalizeDataSafetyRestoreMarker(
  value: unknown,
  ownerUserId: string,
): DataSafetyRestoreMarker | null {
  if (!isUnknownRecord(value)
    || value['schemaVersion'] !== DATA_SAFETY_RESTORE_MARKER_SCHEMA_VERSION
    || value['ownerUserId'] !== ownerUserId
    || typeof value['createdAt'] !== 'string'
  ) {
    return null;
  }
  const runId = value['runId'];
  const leaseExpiresAt = value['leaseExpiresAt'];
  const hasLegacyIdentity = (runId === undefined || runId === null)
    && (leaseExpiresAt === undefined || leaseExpiresAt === null);
  if (!hasLegacyIdentity && (
    typeof runId !== 'string'
    || runId.length === 0
    || typeof leaseExpiresAt !== 'string'
    || !Number.isFinite(Date.parse(leaseExpiresAt))
  )) {
    return null;
  }
  const primaryStoreSnapshot = normalizePrimaryStoreSnapshot(value['primaryStoreSnapshot']);
  const localStateSnapshot = normalizeLocalStateRestoreSnapshot(
    value['localStateSnapshot'],
    ownerUserId,
  );
  if (!primaryStoreSnapshot || !localStateSnapshot) {
    return null;
  }

  return {
    schemaVersion: DATA_SAFETY_RESTORE_MARKER_SCHEMA_VERSION,
    ownerUserId,
    runId: hasLegacyIdentity ? null : runId as string,
    createdAt: value['createdAt'],
    leaseExpiresAt: hasLegacyIdentity ? null : leaseExpiresAt as string,
    primaryStoreSnapshot,
    localStateSnapshot,
  };
}

function isOfflineCommandStoreExportForOwner(value: unknown, ownerUserId: string): boolean {
  if (!isUnknownRecord(value)
    || value['schemaVersion'] !== OFFLINE_COMMAND_STORE_SCHEMA_VERSION
    || value['ownerUserId'] !== ownerUserId
    || !Array.isArray(value['projections'])
    || !Array.isArray(value['commands'])
    || !Array.isArray(value['audits'])
    || !Array.isArray(value['quarantine'])
    || (value['conflictEvidence'] !== undefined && !Array.isArray(value['conflictEvidence']))) return false;
  const businessRecords = [
    ...value['projections'], ...value['commands'], ...value['audits'],
    ...(Array.isArray(value['conflictEvidence']) ? value['conflictEvidence'] : []),
  ];
  const businessRecordsValid = businessRecords.every(record => isUnknownRecord(record) && record['ownerUserId'] === ownerUserId);
  const quarantineRecords = value['quarantine'];
  const quarantineRecordsValid = quarantineRecords.every(record => isUnknownRecord(record)
    && (record['ownerUserId'] === null || record['ownerUserId'] === ownerUserId));
  return businessRecordsValid && quarantineRecordsValid;
}

function normalizePrimaryStoreSnapshot(value: unknown): RestorableIndexedDbLocalData | null {
  if (!isUnknownRecord(value)
    || !isEntityRecordArray(value['projects'])
    || !isEntityRecordArray(value['tasks'])
    || !isEntityRecordArray(value['connections'])
    || !isSyncCursorRecordArray(value['syncCursors'])
    || (value['meta'] !== null && !isUnknownRecord(value['meta']))
  ) {
    return null;
  }

  return {
    projects: [...value['projects']],
    tasks: [...value['tasks']],
    connections: [...value['connections']],
    syncCursors: [...value['syncCursors']],
    meta: value['meta'],
  };
}

function normalizeLocalStateRestoreSnapshot(
  value: unknown,
  ownerUserId: string,
): LocalStateRestoreSnapshot | null {
  if (!isUnknownRecord(value)) return null;
  const queueSnapshot = normalizeMarkerQueueRestoreSnapshot(value, ownerUserId);
  const tombstoneSnapshot = normalizeMarkerTombstoneRestoreSnapshot(value);
  const extendedSnapshot = normalizeMarkerExtendedRestoreSnapshot(value, ownerUserId);
  const offlineCommandStoreExport = value['offlineCommandStoreExport'];
  const localMutationRecoveryStoreSnapshot = value['localMutationRecoveryStoreSnapshot'];
  if (!queueSnapshot || !tombstoneSnapshot || !extendedSnapshot) return null;
  if (offlineCommandStoreExport !== undefined
    && !isOfflineCommandStoreExportForOwner(offlineCommandStoreExport, ownerUserId)) return null;
  if (localMutationRecoveryStoreSnapshot !== undefined
    && !isLocalMutationRecoveryStoreSnapshotForOwner(localMutationRecoveryStoreSnapshot, ownerUserId)) return null;

  return {
    ...queueSnapshot,
    ...tombstoneSnapshot,
    ...extendedSnapshot,
    ...(offlineCommandStoreExport === undefined ? {} : {
      offlineCommandStoreExport: offlineCommandStoreExport as OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown>,
    }),
    ...(localMutationRecoveryStoreSnapshot === undefined ? {} : {
      localMutationRecoveryStoreSnapshot: {
        schemaVersion: 1,
        ownerUserId,
        rows: [...localMutationRecoveryStoreSnapshot.rows],
        ...(localMutationRecoveryStoreSnapshot.expectedWrites === undefined ? {} : {
          expectedWrites: [...localMutationRecoveryStoreSnapshot.expectedWrites],
        }),
      },
    }),
  };
}

function normalizeMarkerQueueRestoreSnapshot(
  value: UnknownRecord,
  ownerUserId: string,
): Pick<LocalStateRestoreSnapshot,
  | 'retryQueueIndexedDbItems'
  | 'retryQueueLocalStorageValue'
  | 'retryQueueRestoreItems'
  | 'legacyRetryReviewLocalStorageValue'
  | 'legacyRetryReviewArchiveLocalStorageValue'
  | 'legacyRetryReviewDeviceArchiveLocalStorageValue'
  | 'legacyActionReviewLocalStorageValue'
  | 'actionQueueBackupRecord'
  | 'actionQueueLocalStorageValue'
  | 'deadLetterBackupRecord'
  | 'deadLetterLocalStorageValue'
  | 'focusConflictArchiveRecord'
  | 'auditLocalStorageValue'> | null {
  const retryQueueIndexedDbItems = value['retryQueueIndexedDbItems'];
  const retryQueueRestoreItems = value['retryQueueRestoreItems'];
  const legacyActionReviewLocalStorageValue = value['legacyActionReviewLocalStorageValue'];
  const legacyRetryReviewLocalStorageValue = value['legacyRetryReviewLocalStorageValue'];
  const legacyRetryReviewArchiveLocalStorageValue = value['legacyRetryReviewArchiveLocalStorageValue'];
  const legacyRetryReviewDeviceArchiveLocalStorageValue = value['legacyRetryReviewDeviceArchiveLocalStorageValue'];
  const actionQueueBackupRecord = normalizeMarkerQueueBackupRecord(
    value['actionQueueBackupRecord'],
    ownerUserId,
  );
  const deadLetterBackupRecord = normalizeMarkerDeadLetterBackupRecord(
    value['deadLetterBackupRecord'],
    ownerUserId,
  );
  const focusConflictArchiveRecord = value['focusConflictArchiveRecord'];
  if (focusConflictArchiveRecord !== undefined && focusConflictArchiveRecord !== null) {
    try { assertFocusConflictArchiveRecordShape(focusConflictArchiveRecord, ownerUserId); }
    catch { return null; } // eslint-disable-line no-restricted-syntax -- malformed marker must fail closed
  }

  if ((retryQueueIndexedDbItems !== null && !isUnknownRecordArray(retryQueueIndexedDbItems))
    || (retryQueueRestoreItems !== undefined && !isUnknownRecordArray(retryQueueRestoreItems))
    || !isNullableString(value['retryQueueLocalStorageValue'])
    || (legacyActionReviewLocalStorageValue !== undefined
      && !isLegacyActionReviewOwnerEnvelope(legacyActionReviewLocalStorageValue, ownerUserId))
    || (legacyRetryReviewLocalStorageValue !== undefined
      && !isNullableString(legacyRetryReviewLocalStorageValue))
    || (legacyRetryReviewArchiveLocalStorageValue !== undefined
      && !isNullableString(legacyRetryReviewArchiveLocalStorageValue))
    || (legacyRetryReviewDeviceArchiveLocalStorageValue !== undefined
      && !isNullableString(legacyRetryReviewDeviceArchiveLocalStorageValue))
    || (value['actionQueueBackupRecord'] !== null && !actionQueueBackupRecord)
    || !isNullableString(value['actionQueueLocalStorageValue'])
    || (value['deadLetterBackupRecord'] !== null && !deadLetterBackupRecord)
    || !isNullableString(value['deadLetterLocalStorageValue'])
    || !isNullableString(value['auditLocalStorageValue'])) {
    return null;
  }
  let legacyRetryReviewStorageValid = true;
  if (legacyRetryReviewLocalStorageValue !== undefined) {
    try {
      parseLegacyRetryReviewStorageValue(legacyRetryReviewLocalStorageValue, ownerUserId);
    } catch {
      legacyRetryReviewStorageValid = false;
    }
  }
  if (!legacyRetryReviewStorageValid) return null;
  let legacyRetryReviewArchiveStorageValid = true;
  if (legacyRetryReviewArchiveLocalStorageValue !== undefined) {
    try {
      parseLegacyRetryReviewArchiveStorageValue(legacyRetryReviewArchiveLocalStorageValue, ownerUserId);
    } catch {
      legacyRetryReviewArchiveStorageValid = false;
    }
  }
  if (!legacyRetryReviewArchiveStorageValid) return null;
  let legacyRetryReviewDeviceArchiveStorageValid = true;
  if (legacyRetryReviewDeviceArchiveLocalStorageValue !== undefined) {
    try {
      parseLegacyRetryReviewDeviceArchiveStorageValue(legacyRetryReviewDeviceArchiveLocalStorageValue);
    } catch {
      legacyRetryReviewDeviceArchiveStorageValid = false;
    }
  }
  if (!legacyRetryReviewDeviceArchiveStorageValid) return null;
  return {
    retryQueueIndexedDbItems: retryQueueIndexedDbItems === null
      ? null
      : [...retryQueueIndexedDbItems],
    retryQueueLocalStorageValue: value['retryQueueLocalStorageValue'],
    ...(retryQueueRestoreItems === undefined
      ? {}
      : { retryQueueRestoreItems: [...retryQueueRestoreItems] }),
    ...(legacyRetryReviewLocalStorageValue === undefined
      ? {}
      : { legacyRetryReviewLocalStorageValue }),
    ...(legacyRetryReviewArchiveLocalStorageValue === undefined
      ? {}
      : { legacyRetryReviewArchiveLocalStorageValue }),
    ...(legacyRetryReviewDeviceArchiveLocalStorageValue === undefined
      ? {}
      : { legacyRetryReviewDeviceArchiveLocalStorageValue }),
    ...(legacyActionReviewLocalStorageValue === undefined
      ? {}
      : { legacyActionReviewLocalStorageValue }),
    actionQueueBackupRecord,
    actionQueueLocalStorageValue: value['actionQueueLocalStorageValue'],
    deadLetterBackupRecord,
    ...(focusConflictArchiveRecord === undefined ? {} : { focusConflictArchiveRecord }),
    deadLetterLocalStorageValue: value['deadLetterLocalStorageValue'],
    auditLocalStorageValue: value['auditLocalStorageValue'],
  };
}

function normalizeMarkerExtendedRestoreSnapshot(
  value: UnknownRecord,
  ownerUserId: string,
): Pick<LocalStateRestoreSnapshot,
  | 'conflictRestoreSnapshot'
  | 'offlineSnapshotRestoreSnapshot'
  | 'dockSnapshotRestoreSnapshot'
  | 'launchSnapshotRestoreSnapshot'
  | 'parkedTaskCacheRestoreSnapshot'> | null {
  const conflictRestoreSnapshot = value['conflictRestoreSnapshot'] === undefined
    ? undefined
    : normalizeConflictRestoreSnapshot(value['conflictRestoreSnapshot']);
  const offlineSnapshotRestoreSnapshot = value['offlineSnapshotRestoreSnapshot'] === undefined
    ? undefined
    : normalizeOfflineSnapshotRestoreSnapshot(value['offlineSnapshotRestoreSnapshot']);
  const projectLocalStateSnapshot = normalizeProjectLocalStateMarkerSnapshot(value, ownerUserId);
  if ((value['conflictRestoreSnapshot'] !== undefined && !conflictRestoreSnapshot)
    || (value['offlineSnapshotRestoreSnapshot'] !== undefined && !offlineSnapshotRestoreSnapshot)
    || !projectLocalStateSnapshot) {
    return null;
  }
  return {
    ...(conflictRestoreSnapshot ? { conflictRestoreSnapshot } : {}),
    ...(offlineSnapshotRestoreSnapshot ? { offlineSnapshotRestoreSnapshot } : {}),
    ...projectLocalStateSnapshot,
  };
}

function normalizeMarkerQueueBackupRecord(
  value: unknown,
  ownerUserId: string,
): QueueBackupRecord | null {
  if (value === null) return null;
  const normalized = normalizeQueueBackupRecord(value);
  if (!normalized
    || !isUnknownRecord(value)
    || value['id'] !== `queue-backup:${ownerUserId}`
    || value['ownerUserId'] !== ownerUserId
    || typeof value['savedAt'] !== 'string'
    || !Array.isArray(value['actions'])
    || normalized.actions.length !== value['actions'].length
  ) {
    return null;
  }
  return value as unknown as QueueBackupRecord;
}

function normalizeMarkerDeadLetterBackupRecord(
  value: unknown,
  ownerUserId: string,
): DeadLetterBackupRecord | null {
  if (value === null) return null;
  const normalized = normalizeDeadLetterBackupRecord(value);
  if (!normalized
    || !isUnknownRecord(value)
    || value['id'] !== `dead-letter-backup:${ownerUserId}`
    || value['ownerUserId'] !== ownerUserId
    || typeof value['savedAt'] !== 'string'
    || !Array.isArray(value['deadLetters'])
    || normalized.deadLetters.length !== value['deadLetters'].length
  ) {
    return null;
  }
  return value as unknown as DeadLetterBackupRecord;
}

function isEntityRecordArray(value: unknown): value is DataSafetyEntityRecord[] {
  return Array.isArray(value) && value.every(isEntityRecord);
}

function isSyncCursorRecordArray(value: unknown): value is DataSafetySyncCursorRecord[] {
  return Array.isArray(value) && value.every(isSyncCursorRecord);
}

function isUnknownRecordArray(value: unknown): value is UnknownRecord[] {
  return Array.isArray(value) && value.every(isUnknownRecord);
}

function isLegacyActionReviewOwnerEnvelope(value: unknown, ownerUserId: string): value is LegacyActionReviewOwnerEnvelope {
  try {
    assertLegacyActionReviewOwnerEnvelope(value, ownerUserId);
    return true;
  } catch {
    return false;
  }
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

async function attemptLocalStateRollback(
  errors: string[],
  label: string,
  action: () => void | Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    errors.push(`${label}: ${formatRestoreError(error)}`);
  }
}

function assertLocalStateRestoreContinuation(
  errors: string[],
  canContinue: () => boolean,
): void {
  if (canContinue()) return;
  errors.push('data-safety restore marker ownership lost during local-state rollback');
  throw new Error(errors.join('; '));
}

// ==================== 共享基础工具（adapter 与 local-state 共用） ====================

export function getAllFromStore<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const request = tx.objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result ?? []);
    request.onerror = () => reject(request.error);
  });
}

export function getFromStore<T>(db: IDBDatabase, storeName: string, key: IDBValidKey): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const request = tx.objectStore(storeName).get(key);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
}

function readLocalStorageValue(key: string): string | null {
  if (typeof localStorage === 'undefined') {
    return null;
  }
  return localStorage.getItem(key);
}

function restoreLocalStorageValue(key: string, value: string | null): void {
  if (typeof localStorage === 'undefined') {
    return;
  }
  if (value === null) {
    localStorage.removeItem(key);
    return;
  }
  localStorage.setItem(key, value);
}

export function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function formatRestoreError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}

export function isEntityRecord(value: UnknownRecord): value is DataSafetyEntityRecord {
  return typeof value['id'] === 'string' && value['id'].length > 0;
}

export function isSyncCursorRecord(value: UnknownRecord): value is DataSafetySyncCursorRecord {
  return typeof value['key'] === 'string' && value['key'].length > 0;
}

export function isUnknownRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
