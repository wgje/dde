import { decodeFocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import { applyFocusConflictArchiveBackup, preflightFocusArchiveActionQueue } from './focus-conflict-archive-backup.helpers';
import { Injectable, inject } from '@angular/core';

import { SYNC_CONFIG } from '../config';
import { SnapshotDurableAuthority } from './offline-snapshot-durable-authority';
import type { Project } from '../models';
import type { BackupData } from '../../supabase/functions/_shared/backup-utils';
import type { ExportData } from './export.service';
import { ProjectStateService } from './project-state.service';
import { ProjectDataService, RetryQueueService } from '../core-bridge';
import {
  ExternalSourceCacheService,
} from '../app/core/external-sources/external-source-cache.service';
import { AttachmentUploadOutboxService } from './attachment-upload-outbox.service';
import { ActionQueueStorageService } from './action-queue-storage.service';
import { ConflictStorageService } from './conflict-storage.service';
import { blobToBase64 } from './disaster-backup-blob.helpers';
import {
  assertRetryQueueRestoreRemovalSafe,
  restoreAttachmentUploadOutboxFromBackup,
  restoreAttachmentUploadOutboxItems,
  preflightAttachmentUploadOutboxFromBackup,
  decodeConflictsFromBackup,
  restoreConflictsFromBackup,
  restoreDeadLettersFromBackup,
} from './import-backup-conversion.helpers';
import { ImportService } from './import.service';
import { decodePendingOfflineSnapshotWrites, restorePendingOfflineSnapshotWrites } from './offline-snapshot-pending-restore.helpers';
import {
  buildProjectLocalStateRestoreSnapshot,
  readLocalStateRestoreSnapshot,
  restoreConflictRestoreStateSnapshot,
  restoreDeadLetterRestoreSnapshot,
  restoreDockSnapshotRestoreSnapshot,
  restoreLaunchSnapshotRestoreSnapshot,
  restoreOfflineProjectRestoreSnapshot,
  restoreParkedTaskCacheRestoreSnapshot,
  restoreRetryQueueRestoreSnapshot,
} from './data-safety-indexeddb-local-state';
import { readConflictRestoreSnapshot } from './data-safety-conflict-restore.helpers';
import { BackupDataSafetyMetadataRestoreService } from './backup-data-safety-metadata-restore.service';
import { buildDataSafetyMetadataRestorePlan } from './import-backup-data-safety-metadata.helpers';
import { decodeRetryQueueRemovalFenceJournalForRestore } from './retry-queue-raw-evidence';
import { validateRetryQueueRestoreCoverage } from './retry-queue-restore-coverage.helpers';
import type {
  LocalBackupUiRestoreFinalOutcome,
  LocalBackupUiRestoreStageOperationContext,
  LocalBackupUiRestoreStageOperations,
} from './local-backup-ui-restore-stage-protocol';
import {
  LOCAL_BACKUP_UI_RESTORE_STAGES,
  type LocalBackupUiRestoreAuthorityWitness,
  type LocalBackupUiRestoreMarker,
  type LocalBackupUiRestoreStage,
} from './local-backup-ui-restore-types';
import { LocalBackupUiBlackBoxRestoreService } from './local-backup-ui-black-box-restore.service';
import { createLocalBackupUiRestoreJournal } from './local-backup-ui-restore-journal';
import {
  collectLegacyRetryReviewQueueIdentityOverlapErrors,
  isLegacyRetryReviewArchiveMark,
  mergeLegacyRetryReviewArchiveMarks,
  mergeLegacyRetryReviewItems,
  ownerScopedLegacyRetryReviewArchiveStorageKey,
  parseLegacyRetryReviewArchiveStorageValue,
  parseLegacyRetryReviewItems,
  restoreLegacyRetryReviewDeviceArchiveStorageValue,
  restoreLegacyRetryReviewDeviceEvidence,
  restoreOwnerScopedLegacyRetryReviewArchiveStorageValue,
  restoreOwnerScopedLegacyRetryReviewStorageValue,
  serializeLegacyRetryReviewArchiveMarks,
  writeOwnerScopedLegacyRetryReviewItems,
} from './legacy-retry-review-backup.helpers';
import { restoreExactLegacyActionReviewForOwner } from './legacy-action-review-backup.helpers';
import { legacyRetryReviewReconcileEvidenceStorageKey, mergeLegacyRetryReviewReconcileEvidence, parseLegacyRetryReviewReconcileEvidence } from './legacy-retry-review-reconcile-evidence';
import {
  findAttachmentCleanupQuarantineTimestamp,
  hasAttachmentCleanupEvidence,
  quarantineAttachmentCleanupEvidence,
  stripUnverifiedLegacyCleanupEntries,
} from './attachment-cleanup-quarantine.helpers';
import type {
  LocalBackupUiBlackBoxPersistedEntry,
  LocalBackupUiBlackBoxRestoreSnapshot,
} from './local-backup-ui-black-box-restore.types';
import {
  restoreLocalMutationRecoveryEvidence,
  restoreLocalMutationRecoveryStoreSnapshot,
} from './local-mutation-data-safety-bridge';
import { validateLocalMutationRecoveryForFullBackupRestore } from './local-mutation-recovery-full-backup.helpers';
import {
  decodeLocalBackupUiRestoreStageSnapshots,
  deriveLocalBackupUiRestoreRetryQueueRestoredItems,
  mergeExternalSourceLinks,
  mergePendingLinks,
  normalizeLocalBackupUiRestoreRetryQueueFootprint,
  restoreTouchedProjects,
  serializeLocalBackupUiRestoreStageSnapshot,
  snapshotForLocalBackupUiRestoreStage,
  sortLocalBackupUiRestoreAttachmentUploads,
  sortLocalBackupUiRestoreExternalLinks,
  sortLocalBackupUiRestorePendingLinks,
  upsertLocalBackupUiRestoreProjects,
  type LocalBackupUiRestoreActionQueuePreImage,
  type LocalBackupUiRestoreDeadLetterPreImage,
  type LocalBackupUiRestoreProjectPreImage,
  type LocalBackupUiRestoreRetryQueuePreImage,
  type LocalBackupUiRestoreStageSnapshots,
} from './local-backup-ui-restore-stage-snapshots';

export interface LocalBackupUiRestoreStageInput {
  ownerUserId: string;
  data: ExportData;
  backup: BackupData;
  existingProjects: Project[];
  actionQueueRestore: LocalBackupUiRestoreActionQueueParticipant;
  verifyRunContext?: () => void;
  verifyFinalReadBack?: (
    outcome: LocalBackupUiRestoreFinalOutcome,
    context: LocalBackupUiRestoreStageOperationContext,
  ) => Promise<void>;
}

/**
 * Legacy marker without a witness: still readable, but under a LIVE durable authority it must fail
 * closed rather than raw-promote bytes we cannot bind to a captured lineage.
 */
async function guardLegacyMarkerWithoutWitness(
  ownerUserId: string,
  marker: LocalBackupUiRestoreMarker,
): Promise<void> {
  if (marker.authorityWitness !== undefined || typeof indexedDB === 'undefined') return;
  const authority = new SnapshotDurableAuthority({ indexedDB });
  try {
    const live = await authority.readCommittedCurrent(ownerUserId).catch(() => 'unreadable' as const);
    if (live === 'unreadable' || live !== null) {
      throw new Error(
        'local backup UI restore refused: legacy marker has no authority witness for a live lineage',
      );
    }
  } finally {
    authority.close();
  }
}

function requirePlannedForwardCandidate(
  witness: LocalBackupUiRestoreAuthorityWitness | undefined,
): string | undefined {
  return witness?.plannedForwardCandidateId;
}

/**
 * Durable CAS for contexts without the witness hook: persists through the same ownership-gated
 * journal replace the runtime uses. Failure means ownership was lost; callers must not commit.
 */
async function persistWitnessThroughJournalCas(
  expected: LocalBackupUiRestoreMarker,
  witness: LocalBackupUiRestoreAuthorityWitness,
): Promise<void> {
  const persisted = await createLocalBackupUiRestoreJournal(expected.ownerUserId)
    .replace(expected, { ...expected, authorityWitness: witness });
  if (!persisted
    || persisted.authorityWitness?.rollbackCandidateId !== witness.rollbackCandidateId
    || persisted.authorityWitness?.plannedForwardCandidateId !== witness.plannedForwardCandidateId) {
    throw new Error('local backup UI restore lost ownership persisting the planned witness');
  }
}

function toRestoreAuthorityWitness(
  witness: LocalBackupUiRestoreAuthorityWitness | undefined,
) {
  if (witness === undefined) return undefined;
  return {
    restoreCandidateId: witness.rollbackCandidateId,
    ...(witness.plannedForwardCandidateId === undefined
      ? {}
      : { plannedForwardCandidateId: witness.plannedForwardCandidateId }),
    beforeCurrent: witness.beforeCurrent,
  };
}

export interface LocalBackupUiRestoreActionQueueParticipant {
  confirmPrepared(): Promise<number>;
  rollback(): Promise<void>;
}

export interface LocalBackupUiRestoreStageEffect {
  apply(
    context: LocalBackupUiRestoreStageOperationContext,
    snapshots: LocalBackupUiRestoreStageSnapshots,
  ): Promise<unknown>;
  read(
    context: LocalBackupUiRestoreStageOperationContext,
    snapshots: LocalBackupUiRestoreStageSnapshots,
  ): Promise<unknown>;
  restore(
    snapshot: unknown,
    context: LocalBackupUiRestoreStageOperationContext,
    snapshots: LocalBackupUiRestoreStageSnapshots,
  ): Promise<void>;
}

export interface LocalBackupUiRestoreStageOperationDependencies {
  decodePreImage(marker: LocalBackupUiRestoreMarker): LocalBackupUiRestoreStageSnapshots;
  effects: Record<LocalBackupUiRestoreStage, LocalBackupUiRestoreStageEffect>;
}

type ProjectPreImageWithBlackBox = LocalBackupUiRestoreProjectPreImage & {
  blackBox: LocalBackupUiBlackBoxPersistedEntry[];
};

@Injectable({ providedIn: 'root' })
export class LocalBackupUiRestoreStageService {
  private readonly importService = inject(ImportService);
  private readonly projectState = inject(ProjectStateService);
  private readonly projectData = inject(ProjectDataService);
  private readonly externalSourceCache = inject(ExternalSourceCacheService);
  private readonly attachmentOutbox = inject(AttachmentUploadOutboxService);
  private readonly retryQueue = inject(RetryQueueService);
  private readonly actionQueueStorage = inject(ActionQueueStorageService);
  private readonly conflictStorage = inject(ConflictStorageService);
  private readonly metadataRestore = inject(BackupDataSafetyMetadataRestoreService);
  private readonly blackBoxRestore = inject(LocalBackupUiBlackBoxRestoreService);
  /** Exact witness this instance persisted for an owner, so a captured-marker context still binds it. */
  private readonly plannedWitnesses = new Map<string, LocalBackupUiRestoreAuthorityWitness>();

  createOperations(input: LocalBackupUiRestoreStageInput): LocalBackupUiRestoreStageOperations {
    validateRetryQueueRestoreCoverage(input.backup, input.ownerUserId);
    input = { ...input, backup: structuredClone(input.backup) };
    preflightAttachmentUploadOutboxFromBackup(input.backup, input.ownerUserId);
    preflightLegacyRetryReviewFromBackup(input.backup, input.ownerUserId);
    decodeRetryQueueRemovalFenceJournalForRestore(
      input.backup.localState?.retryQueueRemovalFenceJournal,
      input.ownerUserId,
    );
    decodeConflictsFromBackup(input.backup, input.ownerUserId);
    return createLocalBackupUiRestoreStageOperations(input, {
      decodePreImage: marker => this.decodeStageSnapshots(marker),
      effects: this.createEffects(input),
    });
  }

  createRecoveryOperations(
    ownerUserId: string,
    actionQueueRestore: LocalBackupUiRestoreActionQueueParticipant,
  ): LocalBackupUiRestoreStageOperations {
    return createLocalBackupUiRestoreStageOperations({
      ownerUserId,
      data: {} as ExportData,
      backup: {} as BackupData,
      existingProjects: [],
      actionQueueRestore,
    }, {
      decodePreImage: marker => this.decodeStageSnapshots(marker),
      effects: this.createRecoveryEffects(ownerUserId, actionQueueRestore),
    });
  }

  /**
   * Persist the planned authority witness (planned forward + own rollback UUID + pre-image current)
   * BEFORE the projects stage can commit a forward snapshot, so a crash cut leaves a recoverable,
   * exactly-bound lineage instead of one inferred from post-commit state.
   */
  private async persistPlannedWitness(
    ownerUserId: string,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    const existing = context.marker().authorityWitness;
    if (existing !== undefined) return;
    const beforeCurrent = await this.readPreImageCurrent(ownerUserId);
    if (beforeCurrent === null && context.persistAuthorityWitness === undefined) {
      // No durable authority to bind: legacy-compatible path (nothing can be wrongly promoted).
      return;
    }
    const witness: LocalBackupUiRestoreAuthorityWitness = {
      plannedForwardCandidateId: crypto.randomUUID(),
      rollbackCandidateId: crypto.randomUUID(),
      beforeCurrent,
    };
    if (context.persistAuthorityWitness) {
      await context.persistAuthorityWitness(witness);
    } else {
      // Contexts that predate the hook (legacy harnesses) still get a durable CAS; a lost CAS
      // means ownership is gone, so the forward commit below must not run.
      await persistWitnessThroughJournalCas(context.marker(), witness);
    }
    this.plannedWitnesses.set(ownerUserId, witness);
  }

  private async readPreImageCurrent(
    ownerUserId: string,
  ): Promise<LocalBackupUiRestoreAuthorityWitness['beforeCurrent']> {
    if (typeof indexedDB === 'undefined') return null;
    const authority = new SnapshotDurableAuthority({ indexedDB });
    try {
      const current = await authority.readCommittedCurrent(ownerUserId);
      return current ? { candidateId: current.candidateId, ordinal: current.ordinal } : null;
    } finally {
      authority.close();
    }
  }

  private decodeStageSnapshots(marker: LocalBackupUiRestoreMarker): LocalBackupUiRestoreStageSnapshots {
    const snapshots = decodeLocalBackupUiRestoreStageSnapshots(marker);
    const blackBox = this.blackBoxRestore.decode(marker.preImage.blackBox, marker.ownerUserId, marker.source.checksum);
    return Object.assign(snapshots, {
      projects: { ...snapshots.projects, blackBox: blackBox.before },
      blackBoxRestore: blackBox,
    });
  }

  private createEffects(
    input: LocalBackupUiRestoreStageInput,
  ): Record<LocalBackupUiRestoreStage, LocalBackupUiRestoreStageEffect> {
    return {
      projects: createStageEffect<LocalBackupUiRestoreProjectPreImage>(
        (context, snapshots) => this.applyProjects(input, snapshots.projects, blackBoxFor(snapshots), context),
        context => this.readProjects(input.ownerUserId, context),
        (snapshot, context, snapshots) => this.restoreProjects(input.ownerUserId, snapshot, blackBoxFor(snapshots), context),
      ),
      'attachment-outbox': createStageEffect<LocalBackupUiRestoreStageSnapshots['attachmentOutbox']>(
        context => this.applyAttachmentOutbox(input.backup, context),
        context => this.readAttachmentOutbox(input.ownerUserId, context),
        (snapshot, context) => this.restoreAttachmentOutbox(input.ownerUserId, snapshot, context),
      ),
      'action-queue': createStageEffect<LocalBackupUiRestoreActionQueuePreImage>(
        context => this.applyActionQueue(input, context),
        (context, snapshots) => this.readActionQueue(
          input.ownerUserId,
          snapshots.actionQueue,
          context,
        ),
        (snapshot, context) => this.restoreActionQueue(
          input.ownerUserId,
          input.actionQueueRestore,
          snapshot,
          context,
        ),
      ),
      'retry-queue': createStageEffect<LocalBackupUiRestoreRetryQueuePreImage>(
        (context, snapshots) => this.applyRetryQueue(
          input,
          input.ownerUserId,
          snapshots.retryQueue,
          context,
        ),
        (context, snapshots) => this.readRetryQueue(
          input.ownerUserId,
          snapshots.retryQueue,
          context,
        ),
        (snapshot, context) => this.restoreRetryQueue(input.ownerUserId, snapshot, context),
      ),
      'dead-letters': createStageEffect<LocalBackupUiRestoreDeadLetterPreImage>(
        (context, snapshots) => this.applyDeadLetters(input, context, snapshots.deadLetters),
        (context, snapshots) => this.readDeadLetters(input.ownerUserId, context, snapshots.deadLetters.focusConflictArchives !== undefined),
        (snapshot, context) => this.restoreDeadLetters(input.ownerUserId, snapshot, context),
      ),
      conflicts: createStageEffect<LocalBackupUiRestoreStageSnapshots['conflicts']>(
        context => this.applyConflicts(input, context),
        context => this.readConflicts(input.ownerUserId, context),
        (snapshot, context) => this.restoreConflicts(input.ownerUserId, snapshot, context),
      ),
      metadata: createStageEffect<LocalBackupUiRestoreStageSnapshots['metadata']>(
        (context, snapshots) => this.applyMetadata(input, snapshots.metadata, context),
        context => this.readMetadata(
          input.ownerUserId,
          context,
          input.backup.localState?.dataSafety?.offlineCommandStore !== undefined
            || hasAttachmentCleanupEvidence({
              metadata: input.backup.localState?.attachmentCleanupMetadata,
              entries: input.backup.localState?.attachmentCleanupOutbox,
            }),
        ),
        (snapshot, context) => this.restoreMetadata(input.ownerUserId, snapshot, context),
      ),
    };
  }

  private createRecoveryEffects(
    ownerUserId: string,
    actionQueueRestore: LocalBackupUiRestoreActionQueueParticipant,
  ): Record<LocalBackupUiRestoreStage, LocalBackupUiRestoreStageEffect> {
    return disableForwardStageApplies(this.createEffects({
      ownerUserId,
      data: {} as ExportData,
      backup: {} as BackupData,
      existingProjects: [],
      actionQueueRestore,
    }));
  }

  private async applyProjects(
    input: LocalBackupUiRestoreStageInput,
    preImage: LocalBackupUiRestoreProjectPreImage,
    blackBox: LocalBackupUiBlackBoxRestoreSnapshot,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<number> {
    if (context.marker().authorityWitness === undefined) {
      await this.persistPlannedWitness(input.ownerUserId, context);
    }
    const plannedCandidateId = requirePlannedForwardCandidate(
      context.marker().authorityWitness ?? this.plannedWitnesses.get(input.ownerUserId),
    );
    decodePendingOfflineSnapshotWrites(input.backup, input.ownerUserId);
    const plan = await this.importService.prepareLocalBackupRestorePlan(
      input.data,
      this.projectState.getProjectsWithCurrentData(),
      context.checkpoint,
    );
    await context.checkpoint();
    const nextProjects = upsertLocalBackupUiRestoreProjects(
      this.projectState.getProjectsWithCurrentData(),
      plan.projects,
    );
    const nextLinks = mergeExternalSourceLinks(preImage.externalSourceLinks, plan.externalSourceLinks);
    const nextPendingLinks = mergePendingLinks(preImage.externalSourcePendingLinks, plan.externalSourceLinks);
    await context.runWriterMutation('project-state', async () => {
      await context.checkpoint();
      this.projectState.updateProjects(() => nextProjects, input.ownerUserId);
      await context.checkpoint();
    });
    await context.runWriterMutation('offline-snapshot', async () => {
      await context.checkpoint();
      await this.projectData.saveOfflineSnapshotAndWait(nextProjects, input.ownerUserId, {
        restoreWriterContinuation: true,
        plannedCandidateId,
      });
      await context.checkpoint();
    });
    const importedCount = await context.runWriterMutation('external-source', async () => {
      await context.checkpoint();
      await this.externalSourceCache.saveLinks(nextLinks, input.ownerUserId);
      await context.checkpoint();
      await this.externalSourceCache.replacePendingLinksForOwner(nextPendingLinks, input.ownerUserId);
      await context.checkpoint();
      return plan.importedCount;
    });
    await this.applyProjectLocalState(input, context);
    await context.runWriterMutation('black-box', () => this.blackBoxRestore.apply(blackBox, context.checkpoint));
    await context.checkpoint();
    restorePendingOfflineSnapshotWrites(input.backup, input.ownerUserId);
    return importedCount;
  }

  private async applyProjectLocalState(
    input: LocalBackupUiRestoreStageInput,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    const nextLocalState = buildProjectLocalStateRestoreSnapshot(
      input.ownerUserId,
      input.backup.localState,
    );
    await context.runWriterMutation('dock-snapshot', async () => {
      await restoreDockSnapshotRestoreSnapshot(
        input.ownerUserId,
        nextLocalState.dockSnapshotRestoreSnapshot,
        context.checkpoint,
      );
    });
    await context.runWriterMutation('launch-snapshot', async () => {
      await restoreLaunchSnapshotRestoreSnapshot(
        input.ownerUserId,
        nextLocalState.launchSnapshotRestoreSnapshot,
        context.checkpoint,
      );
    });
    await context.runWriterMutation('parked-task-cache', async () => {
      await restoreParkedTaskCacheRestoreSnapshot(
        input.ownerUserId,
        nextLocalState.parkedTaskCacheRestoreSnapshot,
        context.checkpoint,
      );
    });
  }

  private async readProjects(
    ownerUserId: string,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<ProjectPreImageWithBlackBox> {
    const marker = context.marker();
    const currentProjects = new Map(
      this.projectState.getProjectsWithCurrentData().map(project => [project.id, project]),
    );
    const externalSourceLinks = await this.externalSourceCache.loadLinks(ownerUserId);
    await context.checkpoint();
    const externalSourcePendingLinks = await this.externalSourceCache.loadPendingLinks(ownerUserId);
    await context.checkpoint();
    const localState = await readLocalStateRestoreSnapshot(ownerUserId);
    await context.checkpoint();
    const blackBox = await this.blackBoxRestore.read(ownerUserId);
    await context.checkpoint();
    if (!localState.offlineSnapshotRestoreSnapshot) {
      throw new Error('local backup UI restore project snapshot read-back is incomplete');
    }
    return {
      schemaVersion: 1,
      projects: marker.touchedProjectIds.map(projectId => ({
        projectId,
        existed: currentProjects.has(projectId),
        project: currentProjects.get(projectId) ?? null,
      })),
      externalSourceLinks: sortLocalBackupUiRestoreExternalLinks(externalSourceLinks),
      externalSourcePendingLinks: sortLocalBackupUiRestorePendingLinks(externalSourcePendingLinks),
      offlineSnapshot: localState.offlineSnapshotRestoreSnapshot,
      dockSnapshot: localState.dockSnapshotRestoreSnapshot ?? {
        present: false,
        localStorage: null,
        indexedDb: null,
      },
      launchSnapshot: localState.launchSnapshotRestoreSnapshot ?? {
        present: false,
        v1: null,
        v2: null,
      },
      parkedTaskCache: localState.parkedTaskCacheRestoreSnapshot ?? {
        present: false,
        entries: [],
        syncMetadata: {},
      },
      blackBox,
    };
  }

  private async restoreProjects(
    ownerUserId: string,
    snapshot: LocalBackupUiRestoreProjectPreImage,
    blackBox: LocalBackupUiBlackBoxRestoreSnapshot,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    await guardLegacyMarkerWithoutWitness(ownerUserId, context.marker());
    // Protective CAS FIRST: the authority rollback rejects an unrelated/newer lineage BEFORE any
    // project-state, black-box, or downstream mutation, so a stale rollback can never overwrite
    // another owner's/instance's newer commit with this run's before image.
    const witness = context.marker().authorityWitness;
    await context.runWriterMutation('external-source', async () => {
      await context.checkpoint();
      await restoreOfflineProjectRestoreSnapshot(
        ownerUserId,
        snapshot.offlineSnapshot,
        context.checkpoint,
        toRestoreAuthorityWitness(witness),
      );
      await context.checkpoint();
    });
    await context.runWriterMutation('black-box', () => this.blackBoxRestore.rollback(blackBox, context.checkpoint));
    const restoredProjects = restoreTouchedProjects(
      this.projectState.getProjectsWithCurrentData(),
      snapshot,
    );
    await context.runWriterMutation('project-state', async () => {
      await context.checkpoint();
      this.projectState.updateProjects(() => restoredProjects, ownerUserId);
      await context.checkpoint();
    });
    await context.runWriterMutation('external-source', async () => {
      await context.checkpoint();
      await this.externalSourceCache.saveLinks(snapshot.externalSourceLinks, ownerUserId);
      await context.checkpoint();
      await this.externalSourceCache.replacePendingLinksForOwner(
        snapshot.externalSourcePendingLinks,
        ownerUserId,
      );
      await context.checkpoint();
    });
    await context.runWriterMutation('dock-snapshot', async () => {
      await restoreDockSnapshotRestoreSnapshot(ownerUserId, snapshot.dockSnapshot, context.checkpoint);
    });
    await context.runWriterMutation('launch-snapshot', async () => {
      await restoreLaunchSnapshotRestoreSnapshot(ownerUserId, snapshot.launchSnapshot, context.checkpoint);
    });
    await context.runWriterMutation('parked-task-cache', async () => {
      await restoreParkedTaskCacheRestoreSnapshot(
        ownerUserId,
        snapshot.parkedTaskCache,
        context.checkpoint,
      );
    });
  }

  private async applyAttachmentOutbox(
    backup: BackupData,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<number> {
    return restoreAttachmentUploadOutboxFromBackup(backup, this.attachmentOutbox, {
      checkpoint: context.checkpoint,
      runWrite: write => context.runWriterMutation('attachment-outbox', write),
    });
  }

  private async readAttachmentOutbox(
    ownerUserId: string,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<LocalBackupUiRestoreStageSnapshots['attachmentOutbox']> {
    const uploads = await this.attachmentOutbox.listPendingUploads(ownerUserId, {
      restoreSnapshot: true,
    });
    await context.checkpoint();
    const encoded: LocalBackupUiRestoreStageSnapshots['attachmentOutbox'] = [];
    for (const upload of uploads) {
      const blobBase64 = await blobToBase64(upload.blob);
      await context.checkpoint();
      encoded.push({
        ownerUserId: upload.ownerUserId,
        operationId: upload.operationId,
        attachmentId: upload.attachmentId,
        blobKey: upload.blobKey,
        fileName: upload.fileName,
        mimeType: upload.mimeType,
        size: upload.size,
        createdAt: upload.createdAt,
        encoding: 'base64',
        blobBase64,
      });
    }
    return encoded.sort(sortLocalBackupUiRestoreAttachmentUploads);
  }

  private async restoreAttachmentOutbox(
    ownerUserId: string,
    snapshot: LocalBackupUiRestoreStageSnapshots['attachmentOutbox'],
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    const current = await this.attachmentOutbox.listPendingUploads(ownerUserId, {
      restoreSnapshot: true,
    });
    await context.checkpoint();
    for (const upload of current) {
      await context.runWriterMutation('attachment-outbox', () => (
        this.attachmentOutbox.removePendingUpload(upload, { restoreWriterContinuation: true })
      ));
      await context.checkpoint();
    }
    await restoreAttachmentUploadOutboxItems(snapshot, this.attachmentOutbox, {
      checkpoint: context.checkpoint,
      runWrite: write => context.runWriterMutation('attachment-outbox', write),
    });
  }

  private applyActionQueue(
    input: LocalBackupUiRestoreStageInput,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<number> {
    return context.runWriterMutation('action-queue', async () => {
      await context.checkpoint();
      await restoreLocalMutationRecoveryEvidence(
        input.ownerUserId,
        input.backup.localState?.localMutationRecovery,
      );
      await context.checkpoint();
      const restoredCount = await input.actionQueueRestore.confirmPrepared();
      await context.checkpoint();
      return restoredCount;
    });
  }

  private async readActionQueue(
    ownerUserId: string,
    preImage: LocalBackupUiRestoreActionQueuePreImage,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<LocalBackupUiRestoreActionQueuePreImage> {
    const snapshot = await readLocalStateRestoreSnapshot(ownerUserId);
    await context.checkpoint();
    if (preImage.localMutationRecoveryStoreSnapshot !== undefined
      && snapshot.localMutationRecoveryStoreSnapshot === undefined) {
      throw new Error('local backup UI restore local mutation recovery snapshot is unavailable');
    }
    return {
      indexedDb: snapshot.actionQueueBackupRecord,
      localStorage: snapshot.actionQueueLocalStorageValue,
      ...(preImage.localMutationRecoveryStoreSnapshot === undefined
        ? {}
        : { localMutationRecoveryStoreSnapshot: snapshot.localMutationRecoveryStoreSnapshot }),
    };
  }

  private restoreActionQueue(
    ownerUserId: string,
    participant: LocalBackupUiRestoreActionQueueParticipant,
    snapshot: LocalBackupUiRestoreActionQueuePreImage,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    return context.runWriterMutation('action-queue', async () => {
      await context.checkpoint();
      const errors: string[] = [];
      if (snapshot.localMutationRecoveryStoreSnapshot !== undefined) {
        try {
          await restoreLocalMutationRecoveryStoreSnapshot(
            ownerUserId,
            snapshot.localMutationRecoveryStoreSnapshot,
          );
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
      try {
        await participant.rollback();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
      await context.checkpoint();
      if (errors.length > 0) throw new Error(errors.join('; '));
    });
  }

  private applyRetryQueue(
    input: LocalBackupUiRestoreStageInput,
    ownerUserId: string,
    preImage: LocalBackupUiRestoreRetryQueuePreImage,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<number> {
    return context.runWriterMutation('retry-queue', async () => {
      const validationNow = Date.now();
      const currentlyRestorableItems = normalizeLocalBackupUiRestoreRetryQueueFootprint(
        preImage.restoredItems,
        ownerUserId,
        {
          now: validationNow,
          maxItemAgeMs: SYNC_CONFIG.MAX_RETRY_ITEM_AGE,
          maxRetries: this.retryQueue.MAX_RETRIES,
        },
      );
      const removalFenceJournal = decodeRetryQueueRemovalFenceJournalForRestore(
        input.backup.localState?.retryQueueRemovalFenceJournal,
        ownerUserId,
      );
      if (removalFenceJournal !== null) {
        const restoreJournal = this.retryQueue.restorePersistedRetryQueueRemovalFenceJournal;
        if (typeof restoreJournal !== 'function') {
          throw new Error('检测到移除围栏，当前恢复入口无法保留围栏，已停止恢复待重试队列。');
        }
        await context.checkpoint();
        const restoredJournal = restoreJournal.call(
          this.retryQueue,
          removalFenceJournal.map(entry => ({ storageKey: entry.storageKey, raw: entry.raw })),
          ownerUserId,
        );
        if (restoredJournal.restored + restoredJournal.alreadyPresent !== removalFenceJournal.length) {
          throw new Error('移除围栏证据未能完整保留，已停止恢复待重试队列。');
        }
        await context.checkpoint();
      }
      await assertRetryQueueRestoreRemovalSafe(
        currentlyRestorableItems,
        ownerUserId,
        this.retryQueue,
      );
      const restoredCount = await this.retryQueue.restoreFromBackupItems(currentlyRestorableItems, ownerUserId, {
        validationNow,
        terminalEvidence: 'forbid',
      });
      const previousLegacyReviewItems = preImage.legacyReviewLocalStorageValue === undefined
        || preImage.legacyReviewLocalStorageValue === null
        ? []
        : parseLegacyRetryReviewItems(
          JSON.parse(preImage.legacyReviewLocalStorageValue) as unknown,
          ownerUserId,
          'marker legacyRetryReview',
        );
      const incomingLegacyReviewItems = input.backup.localState?.legacyRetryReview;
      if (incomingLegacyReviewItems !== undefined) {
        const targetLegacyReviewItems = mergeLegacyRetryReviewItems(
          previousLegacyReviewItems,
          incomingLegacyReviewItems,
          ownerUserId,
        );
        await context.checkpoint();
        writeOwnerScopedLegacyRetryReviewItems(ownerUserId, targetLegacyReviewItems);
        await context.checkpoint();
      }
      await this.mergeLegacyReviewArchiveFromBackup(
        input.backup.localState?.legacyRetryReviewArchive,
        ownerUserId,
        context,
      );
      await this.mergeLegacyReviewReconcileEvidenceFromBackup(input.backup.localState?.legacyRetryReviewReconcileEvidence, ownerUserId, context);
      await context.checkpoint();
      restoreLegacyRetryReviewDeviceEvidence(input.backup.localState?.legacyRetryReviewDevice);
      await context.checkpoint();
      return restoredCount;
    });
  }

  private async mergeLegacyReviewReconcileEvidenceFromBackup(
    incoming: unknown,
    ownerUserId: string,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    if (incoming === undefined) return;
    const key = legacyRetryReviewReconcileEvidenceStorageKey(ownerUserId);
    const merged = mergeLegacyRetryReviewReconcileEvidence(ownerUserId, readRawLocalStorageValue(key), {
      schemaVersion: 1, ownerUserId, records: incoming,
    });
    localStorage.setItem(key, JSON.stringify(merged));
    await context.checkpoint();
    const actual = parseLegacyRetryReviewReconcileEvidence(JSON.parse(readRawLocalStorageValue(key) ?? 'null'), ownerUserId);
    if (JSON.stringify(actual) !== JSON.stringify(merged.records)) throw new Error('backup legacy retry review reconcile evidence restore read-back failed');
    await context.checkpoint();
  }

  private async mergeLegacyReviewArchiveFromBackup(
    incomingArchiveMarks: unknown,
    ownerUserId: string,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    if (incomingArchiveMarks === undefined) return;
    if (!Array.isArray(incomingArchiveMarks) || !incomingArchiveMarks.every(isLegacyRetryReviewArchiveMark)) {
      throw new Error('Invalid backup legacy review archive marks');
    }
    const archiveKey = ownerScopedLegacyRetryReviewArchiveStorageKey(ownerUserId);
    const currentMarks = parseLegacyRetryReviewArchiveStorageValue(
      readRawLocalStorageValue(archiveKey),
      ownerUserId,
    );
    const mergedMarks = mergeLegacyRetryReviewArchiveMarks(currentMarks, incomingArchiveMarks);
    if (mergedMarks.overflow) throw new Error('Backup legacy review archive exceeds capacity');
    localStorage.setItem(archiveKey, serializeLegacyRetryReviewArchiveMarks(mergedMarks.marks));
    await context.checkpoint();
    const archivedActual = parseLegacyRetryReviewArchiveStorageValue(
      readRawLocalStorageValue(archiveKey),
      ownerUserId,
    );
    if (JSON.stringify(archivedActual) !== JSON.stringify(mergedMarks.marks)) {
      throw new Error('backup legacy retry review archive restore read-back failed');
    }
    await context.checkpoint();
  }
  private async readRetryQueue(
    ownerUserId: string,
    preImage: LocalBackupUiRestoreRetryQueuePreImage,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<LocalBackupUiRestoreRetryQueuePreImage> {
    const snapshot = await readLocalStateRestoreSnapshot(ownerUserId);
    await context.checkpoint();
    const restoredItems = context.marker().state === 'restoring'
      ? deriveLocalBackupUiRestoreRetryQueueRestoredItems(preImage, {
        indexedDb: snapshot.retryQueueIndexedDbItems,
        localStorage: snapshot.retryQueueLocalStorageValue,
      }, ownerUserId)
      : preImage.restoredItems;
    return {
      schemaVersion: preImage.schemaVersion,
      indexedDb: snapshot.retryQueueIndexedDbItems,
      localStorage: snapshot.retryQueueLocalStorageValue,
      ...(preImage.legacyReviewLocalStorageValue === undefined
        ? {}
        : { legacyReviewLocalStorageValue: snapshot.legacyRetryReviewLocalStorageValue ?? null }),
      ...(preImage.legacyReviewArchiveLocalStorageValue === undefined
        ? {}
        : { legacyReviewArchiveLocalStorageValue: snapshot.legacyRetryReviewArchiveLocalStorageValue ?? null }),
      ...(preImage.legacyReviewReconcileEvidenceLocalStorageValue === undefined
        ? {}
        : { legacyReviewReconcileEvidenceLocalStorageValue: snapshot.legacyRetryReviewReconcileEvidenceLocalStorageValue ?? null }),
      ...(preImage.legacyReviewDeviceArchiveLocalStorageValue === undefined
        ? {}
        : { legacyReviewDeviceArchiveLocalStorageValue: snapshot.legacyRetryReviewDeviceArchiveLocalStorageValue ?? null }),
      ...(preImage.legacyActionReview === undefined
        ? {}
        : { legacyActionReview: snapshot.legacyActionReviewLocalStorageValue }),
      restoredItems,
    };
  }

  private restoreRetryQueue(
    ownerUserId: string,
    snapshot: LocalBackupUiRestoreRetryQueuePreImage,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    return context.runWriterMutation('retry-queue', async () => {
      await restoreRetryQueueRestoreSnapshot(
        ownerUserId,
        {
          retryQueueIndexedDbItems: snapshot.indexedDb,
          retryQueueLocalStorageValue: snapshot.localStorage,
        },
        snapshot.restoredItems,
        () => true,
        context.checkpoint,
      );
      if (snapshot.legacyReviewLocalStorageValue !== undefined) {
        await context.checkpoint();
        restoreOwnerScopedLegacyRetryReviewStorageValue(
          ownerUserId,
          snapshot.legacyReviewLocalStorageValue,
        );
        await context.checkpoint();
      }
      if (snapshot.legacyReviewArchiveLocalStorageValue !== undefined) {
        await context.checkpoint();
        restoreOwnerScopedLegacyRetryReviewArchiveStorageValue(
          ownerUserId,
          snapshot.legacyReviewArchiveLocalStorageValue,
        );
        await context.checkpoint();
      }
      if (snapshot.legacyReviewReconcileEvidenceLocalStorageValue !== undefined) {
        const key = legacyRetryReviewReconcileEvidenceStorageKey(ownerUserId);
        if (snapshot.legacyReviewReconcileEvidenceLocalStorageValue === null) localStorage.removeItem(key);
        else localStorage.setItem(key, snapshot.legacyReviewReconcileEvidenceLocalStorageValue);
      }
      if (snapshot.legacyReviewDeviceArchiveLocalStorageValue !== undefined) {
        await context.checkpoint();
        restoreLegacyRetryReviewDeviceArchiveStorageValue(
          snapshot.legacyReviewDeviceArchiveLocalStorageValue,
        );
        await context.checkpoint();
      }
      if (snapshot.legacyActionReview !== undefined) {
        await context.checkpoint();
        restoreExactLegacyActionReviewForOwner(snapshot.legacyActionReview, ownerUserId);
        await context.checkpoint();
      }
    });
  }

  private async applyDeadLetters(
    input: LocalBackupUiRestoreStageInput,
    context: LocalBackupUiRestoreStageOperationContext,
    preImage: LocalBackupUiRestoreDeadLetterPreImage,
  ): Promise<number> {
    return context.runWriterMutation('action-queue', async () => {
      await context.checkpoint();
      if (preImage.focusConflictArchives !== undefined) {
        const deadLetters = input.backup.localState?.deadLetters;
        if (deadLetters !== undefined && !Array.isArray(deadLetters)) throw new Error('Invalid backup dead letters');
        return await this.actionQueueStorage.runDeadLetterRestoreForOwner(input.ownerUserId,
          checkpoint => applyFocusConflictArchiveBackup(input.ownerUserId, input.backup.localState?.focusConflictArchives,
            deadLetters ?? [], checkpoint), context.checkpoint);
      }
      if (input.backup.localState?.focusConflictArchives != null) {
        throw new Error('Focus archive restore requires a captured archive preimage');
      }
      const count = restoreDeadLettersFromBackup(
        input.backup,
        input.ownerUserId,
        this.actionQueueStorage,
      );
      await context.checkpoint();
      return count;
    });
  }

  private async readDeadLetters(
    ownerUserId: string,
    context: LocalBackupUiRestoreStageOperationContext,
    includeArchives = false,
  ): Promise<LocalBackupUiRestoreDeadLetterPreImage> {
    const snapshot = await readLocalStateRestoreSnapshot(ownerUserId);
    await context.checkpoint();
    return {
      indexedDb: snapshot.deadLetterBackupRecord,
      localStorage: snapshot.deadLetterLocalStorageValue,
      ...(includeArchives ? { focusConflictArchives: snapshot.focusConflictArchiveRecord ?? null } : {}),
    };
  }

  private restoreDeadLetters(
    ownerUserId: string,
    snapshot: LocalBackupUiRestoreDeadLetterPreImage,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    return context.runWriterMutation('action-queue', async () => {
      const restore = (checkpoint: () => Promise<void>) => restoreDeadLetterRestoreSnapshot(
        ownerUserId,
        {
          deadLetterBackupRecord: snapshot.indexedDb,
          deadLetterLocalStorageValue: snapshot.localStorage,
          ...(snapshot.focusConflictArchives === undefined ? {} : { focusConflictArchiveRecord: snapshot.focusConflictArchives }),
        },
        () => true,
        checkpoint,
      );
      if (snapshot.focusConflictArchives !== undefined) {
        await this.actionQueueStorage.runDeadLetterRestoreForOwner(ownerUserId, restore, context.checkpoint);
      } else {
        await restore(context.checkpoint);
      }
    });
  }

  private applyConflicts(
    input: LocalBackupUiRestoreStageInput,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<number> {
    return restoreConflictsFromBackup(
      input.backup,
      input.ownerUserId,
      this.conflictStorage,
      {
        checkpoint: context.checkpoint,
        runWrite: write => context.runWriterMutation('conflicts', write),
      },
    );
  }

  private async readConflicts(
    ownerUserId: string,
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<LocalBackupUiRestoreStageSnapshots['conflicts']> {
    const snapshot = await readConflictRestoreSnapshot(ownerUserId);
    await context.checkpoint();
    return snapshot;
  }

  private restoreConflicts(
    ownerUserId: string,
    snapshot: LocalBackupUiRestoreStageSnapshots['conflicts'],
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    return context.runWriterMutation('conflicts', () => (
      restoreConflictRestoreStateSnapshot(ownerUserId, snapshot, context.checkpoint)
    ));
  }

  private async applyMetadata(
    input: LocalBackupUiRestoreStageInput,
    preImage: LocalBackupUiRestoreStageSnapshots['metadata'],
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<unknown> {
    const plan = buildDataSafetyMetadataRestorePlan(input.backup, input.ownerUserId, preImage);
    await this.metadataRestore.replaceAtomically(
      input.ownerUserId,
      plan.target,
      preImage,
      context.checkpoint,
    );
    await context.checkpoint();
    if (hasAttachmentCleanupEvidence({
      metadata: input.backup.localState?.attachmentCleanupMetadata,
      entries: input.backup.localState?.attachmentCleanupOutbox,
    })) {
      await quarantineAttachmentCleanupEvidence({
        sourceChecksum: context.marker().source.checksum,
        ownerUserId: input.ownerUserId,
        quarantinedAt: findAttachmentCleanupQuarantineTimestamp(
          (preImage as { offlineCommandStoreExport?: { quarantine?: Parameters<typeof findAttachmentCleanupQuarantineTimestamp>[0] } })
            .offlineCommandStoreExport?.quarantine ?? [],
          input.ownerUserId,
          context.marker().source.checksum,
        ),
        metadata: input.backup.localState?.attachmentCleanupMetadata,
        entries: stripUnverifiedLegacyCleanupEntries(
          input.backup.localState?.attachmentCleanupOutbox,
        ),
      });
    }
    await context.checkpoint();
    return plan.counts;
  }

  private async readMetadata(
    ownerUserId: string,
    context: LocalBackupUiRestoreStageOperationContext,
    captureOfflineCommandStore = false,
  ): Promise<LocalBackupUiRestoreStageSnapshots['metadata']> {
    const result = await this.metadataRestore.readCurrent(
      ownerUserId,
      new Set(context.marker().touchedProjectIds),
      context.checkpoint,
      { captureOfflineCommandStore },
    );
    await context.checkpoint();
    return result;
  }

  private async restoreMetadata(
    ownerUserId: string,
    snapshot: LocalBackupUiRestoreStageSnapshots['metadata'],
    context: LocalBackupUiRestoreStageOperationContext,
  ): Promise<void> {
    const current = await this.readMetadata(
      ownerUserId,
      context,
      snapshot.offlineCommandStoreExport !== undefined,
    );
    await this.metadataRestore.replaceAtomically(
      ownerUserId,
      snapshot,
      current,
      context.checkpoint,
    );
    await context.checkpoint();
  }
}

function createStageEffect<TSnapshot>(
  apply: LocalBackupUiRestoreStageEffect['apply'],
  read: LocalBackupUiRestoreStageEffect['read'],
  restore: (
    snapshot: TSnapshot,
    context: LocalBackupUiRestoreStageOperationContext,
    snapshots: LocalBackupUiRestoreStageSnapshots,
  ) => Promise<void>,
): LocalBackupUiRestoreStageEffect {
  return {
    apply,
    read,
    restore: (snapshot, context, snapshots) => (
      restore(snapshot as TSnapshot, context, snapshots)
    ),
  };
}

export function createLocalBackupUiRestoreStageOperations(
  input: LocalBackupUiRestoreStageInput,
  dependencies: LocalBackupUiRestoreStageOperationDependencies,
): LocalBackupUiRestoreStageOperations {
  let snapshots: LocalBackupUiRestoreStageSnapshots | null = null;
  const appliedReadBack = new Map<LocalBackupUiRestoreStage, string>();
  let archivePreflight: Promise<void> | undefined;
  const validateBeforeWrite = (): Promise<void> => archivePreflight ??= (async () => {
    if (!input.ownerUserId) return;
    await validateLocalMutationRecoveryForFullBackupRestore(
      input.backup?.localState,
      input.ownerUserId,
    );
    await preflightFocusArchiveActionQueue(input.ownerUserId,
      input.backup?.localState?.focusConflictArchives, input.backup?.localState?.actionQueue);
    await decodeFocusConflictArchiveRecord(snapshots?.deadLetters?.focusConflictArchives, input.ownerUserId);
  })();
  const requireSnapshots = (): LocalBackupUiRestoreStageSnapshots => {
    if (!snapshots) throw new Error('local backup UI restore pre-image was not decoded');
    return snapshots;
  };
  return {
    decodePreImage: marker => {
      if (input.ownerUserId && marker.ownerUserId !== input.ownerUserId) throw new Error('local backup UI restore stage owner mismatch');
      snapshots = dependencies.decodePreImage(marker);
    },
    apply: async (stage, context) => {
      await validateBeforeWrite();
      return applyLocalBackupUiRestoreStage(input, dependencies, requireSnapshots, appliedReadBack, stage, context);
    },
    verifyApplied: (stage, context) => verifyAppliedLocalBackupUiRestoreStage(
      input, dependencies, requireSnapshots, appliedReadBack, stage, context,
    ),
    rollback: async (stage, context) => {
      if (input.ownerUserId) await decodeFocusConflictArchiveRecord(requireSnapshots().deadLetters?.focusConflictArchives, input.ownerUserId);
      return rollbackLocalBackupUiRestoreStage(input, dependencies, requireSnapshots, stage, context);
    },
    verifyRolledBack: (stage, context) => verifyRolledBackLocalBackupUiRestoreStage(
      input, dependencies, requireSnapshots, stage, context,
    ),
    ...(input.verifyFinalReadBack
      ? {
        verifyFinalReadBack: (outcome: LocalBackupUiRestoreFinalOutcome,
          context: LocalBackupUiRestoreStageOperationContext) => (
          input.verifyFinalReadBack!(outcome, guardOperationContext(input, context))
        ),
      }
      : {}),
  };
}

async function applyLocalBackupUiRestoreStage(
  input: LocalBackupUiRestoreStageInput,
  dependencies: LocalBackupUiRestoreStageOperationDependencies,
  requireSnapshots: () => LocalBackupUiRestoreStageSnapshots,
  appliedReadBack: Map<LocalBackupUiRestoreStage, string>,
  stage: LocalBackupUiRestoreStage,
  context: LocalBackupUiRestoreStageOperationContext,
): Promise<unknown> {
  const decoded = requireSnapshots();
  const guarded = guardOperationContext(input, context);
  const result = await dependencies.effects[stage].apply(guarded, decoded);
  appliedReadBack.set(stage, serializeLocalBackupUiRestoreStageSnapshot(
    stage,
    await dependencies.effects[stage].read(guarded, decoded),
  ));
  return result;
}

async function verifyAppliedLocalBackupUiRestoreStage(
  input: LocalBackupUiRestoreStageInput,
  dependencies: LocalBackupUiRestoreStageOperationDependencies,
  requireSnapshots: () => LocalBackupUiRestoreStageSnapshots,
  appliedReadBack: ReadonlyMap<LocalBackupUiRestoreStage, string>,
  stage: LocalBackupUiRestoreStage,
  context: LocalBackupUiRestoreStageOperationContext,
): Promise<void> {
  const decoded = requireSnapshots();
  const guarded = guardOperationContext(input, context);
  const expected = appliedReadBack.get(stage);
  const actual = serializeLocalBackupUiRestoreStageSnapshot(
    stage,
    await dependencies.effects[stage].read(guarded, decoded),
  );
  if (expected === undefined || actual !== expected) {
    throw new Error(`local backup UI restore ${stage} durable read-back verification failed`);
  }
}

async function rollbackLocalBackupUiRestoreStage(
  input: LocalBackupUiRestoreStageInput,
  dependencies: LocalBackupUiRestoreStageOperationDependencies,
  requireSnapshots: () => LocalBackupUiRestoreStageSnapshots,
  stage: LocalBackupUiRestoreStage,
  context: LocalBackupUiRestoreStageOperationContext,
): Promise<void> {
  const decoded = requireSnapshots();
  await dependencies.effects[stage].restore(
    snapshotForLocalBackupUiRestoreStage(decoded, stage),
    guardOperationContext(input, context),
    decoded,
  );
}

async function verifyRolledBackLocalBackupUiRestoreStage(
  input: LocalBackupUiRestoreStageInput,
  dependencies: LocalBackupUiRestoreStageOperationDependencies,
  requireSnapshots: () => LocalBackupUiRestoreStageSnapshots,
  stage: LocalBackupUiRestoreStage,
  context: LocalBackupUiRestoreStageOperationContext,
): Promise<void> {
  const decoded = requireSnapshots();
  const actual = await dependencies.effects[stage].read(
    guardOperationContext(input, context),
    decoded,
  );
  const expected = snapshotForLocalBackupUiRestoreStage(decoded, stage);
  if (serializeLocalBackupUiRestoreStageSnapshot(stage, actual)
    !== serializeLocalBackupUiRestoreStageSnapshot(stage, expected)) {
    throw new Error(`local backup UI restore ${stage} rollback read-back verification failed`);
  }
}

function guardOperationContext(
  input: LocalBackupUiRestoreStageInput,
  context: LocalBackupUiRestoreStageOperationContext,
): LocalBackupUiRestoreStageOperationContext {
  const checkpoint = async (): Promise<void> => {
    input.verifyRunContext?.();
    await context.checkpoint();
    input.verifyRunContext?.();
  };
  return {
    marker: context.marker,
    checkpoint,
    runWriterMutation: (source, write) => context.runWriterMutation(source, async () => {
      await checkpoint();
      return await write();
    }),
    ...(context.persistAuthorityWitness === undefined
      ? {}
      : {
        persistAuthorityWitness: async (witness: LocalBackupUiRestoreAuthorityWitness) => {
          input.verifyRunContext?.();
          await context.persistAuthorityWitness!(witness);
          input.verifyRunContext?.();
        },
      }),
  };
}

function forbidStartupRecoveryForwardApply(stage: LocalBackupUiRestoreStage): never {
  throw new Error(`local backup UI startup recovery must not resume forward ${stage}`);
}

function preflightLegacyRetryReviewFromBackup(backup: BackupData, ownerUserId: string): void {
  const items = backup.localState?.legacyRetryReview;
  if (items === undefined) return;
  parseLegacyRetryReviewItems(items, ownerUserId, 'backup.localState.legacyRetryReview');
  const overlapErrors = collectLegacyRetryReviewQueueIdentityOverlapErrors(
    backup.localState?.retryQueue,
    items,
    'backup.localState.legacyRetryReview',
  );
  if (overlapErrors.length > 0) {
    throw new Error(`backup local state has conflicting RetryQueue review identity: ${overlapErrors.join('; ')}`);
  }
}

function blackBoxFor(snapshots: LocalBackupUiRestoreStageSnapshots): LocalBackupUiBlackBoxRestoreSnapshot {
  const value = (snapshots as LocalBackupUiRestoreStageSnapshots & {
    blackBoxRestore?: LocalBackupUiBlackBoxRestoreSnapshot;
  }).blackBoxRestore;
  if (!value) throw new Error('local backup UI Black Box pre-image was not decoded');
  return value;
}

function disableForwardStageApplies(
  effects: Record<LocalBackupUiRestoreStage, LocalBackupUiRestoreStageEffect>,
): Record<LocalBackupUiRestoreStage, LocalBackupUiRestoreStageEffect> {
  return Object.fromEntries(LOCAL_BACKUP_UI_RESTORE_STAGES.map(stage => [stage, {
    ...effects[stage],
    apply: () => forbidStartupRecoveryForwardApply(stage),
  }])) as unknown as Record<LocalBackupUiRestoreStage, LocalBackupUiRestoreStageEffect>;
}
function readRawLocalStorageValue(key: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  return localStorage.getItem(key);
}
