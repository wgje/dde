import { Injectable, Injector, inject } from '@angular/core';
import type { Project, Task, Connection } from '../models';
import { LoggerService } from './logger.service';
import { AuthService } from './auth.service';
import { UiStateService } from './ui-state.service';
import { BlackBoxService } from './black-box.service';
import { ConflictStorageService } from './conflict-storage.service';
import { SupabaseClientService } from './supabase-client.service';
import { AUTH_CONFIG } from '../config/auth.config';
import {
  calculateChecksum,
  type BackupData,
  type BackupPreferenceEvidenceCoverage,
  type BackupBlackBoxEntry,
  type BackupConnection,
  type BackupFocusSession,
  type BackupProject,
  type BackupRoutineCompletion,
  type BackupRoutineTask,
  type BackupTask,
  type BackupTranscriptionUsage,
  type BackupUserPreferences,
  type BackupCoverage,
  type BackupExternalSourceLink,
} from '../../supabase/functions/_shared/backup-utils';
import {
  createLocalDisasterBackupPayload,
  type BackupPayloadBase,
} from './disaster-backup-payload.helpers';
import { ExternalSourceLinkService } from '../app/core/external-sources/external-source-link.service';
import { ExternalSourceCacheService } from '../app/core/external-sources/external-source-cache.service';
import type { ExternalSourceLink } from '../app/core/external-sources/external-source.model';
import { isConnectionIdentityVersion } from '../utils/connection-identity-version';
import { supabaseErrorToError } from '../utils/supabase-error';
import {
  isBrowserNetworkSuspendedError,
  isBrowserNetworkSuspendedWindow,
} from '../utils/browser-network-suspension';
import {
  fetchAllSupabaseKeysetPagesByCursor,
  type SupabaseLimitQuery,
} from '../utils/supabase-pagination';
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';
import { AttachmentUploadOutboxService } from './attachment-upload-outbox.service';
import { AttachmentCleanupOutboxService } from './attachment-cleanup-outbox.service';
import { AttachmentRestoreHoldRegistryService } from './attachment-restore-hold-registry.service';
import { DisasterBackupLocalStateReader } from './disaster-backup-local-state.reader';
import { RetryQueueMemorySnapshotRegistry } from './retry-queue-memory-snapshot-provider';
import {
  readRetryQueueRawEvidence,
  type RetryQueueRawEvidencePackage,
  type RetryQueueRawInspectReason,
} from './retry-queue-raw-evidence';
import {
  createBackupPreferenceEvidenceIncompleteError,
  readDisasterBackupLocalPreferenceEvidence,
  readDisasterBackupPreferenceRawEvidence,
  resolveDisasterBackupPreferenceEvidence,
} from './disaster-backup-preference-evidence';
import { LocalStorageOfflineCommandStore } from './sync/offline-command-store';
import { canonicalDurableSnapshotProjects, canonicalize, durableSnapshotCursorFingerprints, retryFingerprints, type DurableBackupWitness } from './local-reload-checkpoint.helpers';
import { SyncStateService, type RetryQueueItem } from '../core-bridge';
import { FOCUS_CONFIG } from '../config/focus.config';
import { isValidBlackBoxId, isValidBlackBoxProjectId } from './black-box-sync-push-uuid-guard';
import { offlineSnapshotWriteOrder } from './offline-snapshot-write-order.controller';
import {
  EvidenceDbBlockedError,
  EvidenceDbOpenError,
  EvidenceOwnerMismatchError,
  EvidenceReadAbortError,
  buildPartialRawEvidenceLocalState,
  buildRawEvidenceRead,
  buildRawLocalStorageOriginalEvidence,
  readStrictOwnerEvidence,
  type RawEvidenceCleanupEntry,
  type RawEvidenceCleanupMetadata,
  type RawEvidenceRead,
  type RawEvidenceLocalState,
} from './data-safety-export-evidence';
import {
  assessPrimaryRawEvidenceForStrictExport,
  PrimaryRawEvidenceRequiredError,
  readPrimaryRawEvidence,
} from './primary-raw-evidence';
import {
  applyProjectionCoverageToAssessment,
  assessPrimaryRawProjectionCoverage,
} from './primary-raw-projection-coverage.helpers';

/**
 * 允许被动态查询的备份表白名单
 *
 * 【2026-04-16 T0-3】任何动态表名必须先经过此白名单；
 * 禁止直接把用户输入或未审核的字符串传入 `supabase.from()`。
 */
const BACKUP_TABLES = [
  'user_preferences',
  'focus_sessions',
  'transcription_usage',
  'routine_tasks',
  'routine_completions',
] as const;
type BackupTable = (typeof BACKUP_TABLES)[number];

interface BackupTableKeysetQuery extends SupabaseLimitQuery {
  eq(col: string, val: string): BackupTableKeysetQuery;
  gt(col: string, val: string): BackupTableKeysetQuery;
  order(col: string, options?: { ascending?: boolean }): BackupTableKeysetQuery;
}

export interface LocalDisasterBackupOptions {
  autoBackupEnabled: boolean;
  autoBackupIntervalMs: number;
  requireRestorableMemoryCoverage?: boolean;
}

interface SupabaseUserPreferenceRow {
  id: string;
  theme?: unknown;
  color_mode?: unknown;
  auto_resolve_conflicts?: unknown;
  focus_preferences?: unknown;
  created_at?: string;
  updated_at?: string;
}

interface SupabaseFocusSessionRow {
  id: string;
  user_id: string;
  started_at: string;
  ended_at?: string | null;
  session_state: unknown;
  updated_at?: string;
}

interface SupabaseTranscriptionUsageRow {
  id: string;
  user_id: string;
  date: string;
  audio_seconds: number;
  created_at?: string;
}

interface SupabaseRoutineTaskRow {
  id: string;
  user_id: string;
  title: string;
  max_times_per_day: number;
  is_enabled: boolean;
  created_at?: string;
  updated_at?: string;
}

interface SupabaseRoutineCompletionRow {
  id: string;
  routine_id: string;
  user_id: string;
  date_key: string;
  count: number;
  updated_at?: string;
}

interface BackupRemoteUserState {
  focusSessions: BackupFocusSession[];
  transcriptionUsage: BackupTranscriptionUsage[];
  routineTasks: BackupRoutineTask[];
  routineCompletions: BackupRoutineCompletion[];
}

export class ExportConnectionIdentityVersionError extends Error {
  readonly name = 'ExportConnectionIdentityVersionError';

  constructor(
    readonly projectId: string,
    readonly connectionId: string,
    readonly invalidValue: unknown,
  ) {
    super(`Connection ${connectionId} in project ${projectId} has invalid identityVersion: ${String(invalidValue)}`);
  }
}

interface RemoteBackupReadState {
  deferred: boolean;
}

const REMOTE_BACKUP_READ_FAIL_CLOSED_TYPES = new Set([
  'AuthError',
  'PermissionError',
  'UpgradeRequiredError',
  'ValidationError',
  'BusinessRuleError',
  'ForeignKeyError',
]);

function isSafeRemoteBackupReadDefer(error: { errorType?: string; isRetryable?: boolean }): boolean {
  return error.isRetryable === true && !REMOTE_BACKUP_READ_FAIL_CLOSED_TYPES.has(error.errorType ?? '');
}
@Injectable({
  providedIn: 'root',
})
export class DisasterBackupService {
  private readonly logger = inject(LoggerService).category('DisasterBackup');
  private readonly auth = inject(AuthService);
  private readonly uiState = inject(UiStateService);
  private readonly injector = inject(Injector);
  private readonly memorySnapshotRegistry = inject(RetryQueueMemorySnapshotRegistry, { optional: true });
  private readonly blackBoxService = inject(BlackBoxService);
  private readonly conflictStorage = inject(ConflictStorageService);
  private readonly supabase = inject(SupabaseClientService);
  private readonly externalSourceLinks = inject(ExternalSourceLinkService);
  private readonly externalSourceCache = inject(ExternalSourceCacheService);
  private readonly attachmentUploadOutbox = inject(AttachmentUploadOutboxService, { optional: true });
  private readonly attachmentCleanupOutbox = inject(AttachmentCleanupOutboxService, { optional: true });
  private readonly attachmentRestoreHoldRegistry = inject(AttachmentRestoreHoldRegistryService, { optional: true });
  private readonly syncStateService = inject(SyncStateService, { optional: true });
  private readonly dataSafetyAuditPersistence = new DataSafetyAuditPersistence();
  private readonly localStateReader = new DisasterBackupLocalStateReader({
    conflictStorage: this.conflictStorage,
    captureAuthIdentityFence: () => this.auth.captureAuthIdentityFence(),
    externalSourceCache: this.externalSourceCache,
    attachmentUploadOutbox: this.attachmentUploadOutbox,
    attachmentCleanupOutbox: this.attachmentCleanupOutbox,
    attachmentRestoreHoldRegistry: this.attachmentRestoreHoldRegistry,
    dataSafetyAuditPersistence: this.dataSafetyAuditPersistence,
    readSyncState: this.syncStateService
      ? () => {
          const state = this.syncStateService!.syncState();
          return {
            lastSyncTime: state.lastSyncTime,
            pendingCount: state.pendingCount,
          };
        }
      : undefined,
    retryQueueMemorySnapshot: ownerUserId => {
      const readMemorySnapshot = this.memorySnapshotRegistry?.peek(this.injector);
      return readMemorySnapshot ? readMemorySnapshot(ownerUserId) : { status: 'unavailable' };
    },
  });

  async buildLocalPayload(
    projects: Project[],
    options: LocalDisasterBackupOptions,
  ): Promise<BackupData> {
    const userId = this.resolveEffectiveUserId();
    const backupOwnerUserId = userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    // Freeze one input snapshot before the first await. The payload, local-state scope, and
    // physical projection gate must all inspect the same authoritative caller snapshot.
    const capturedProjects = structuredClone(projects);
    const visibleProjectIds = new Set(capturedProjects.map((project) => project.id));
    const remoteReadState: RemoteBackupReadState = { deferred: false };

    await this.externalSourceLinks.ensureLoaded();
    if (this.resolveEffectiveUserId() !== userId) {
      throw new Error('Backup owner changed while external source links were loading');
    }
    const payloadBase = this.buildProjectPayload(capturedProjects, userId);
    const preferenceEvidence = await this.collectUserPreferences(
      userId,
      options,
      remoteReadState,
    );
    if (options.requireRestorableMemoryCoverage === true
      && preferenceEvidence.coverage.status !== 'complete') {
      throw createBackupPreferenceEvidenceIncompleteError();
    }
    const userPreferences = preferenceEvidence.userPreferences;
    const blackBoxEntries = await this.collectBlackBoxEntries(backupOwnerUserId);
    const remoteState = await this.collectRemoteUserState(userId, remoteReadState);
    const primaryStoreEvidence = await readPrimaryRawEvidence();
    if (this.resolveEffectiveUserId() !== userId) {
      throw new Error('Backup owner changed while primary store evidence was loading');
    }
    const primaryAssessment = assessPrimaryRawEvidenceForStrictExport(
      primaryStoreEvidence,
      backupOwnerUserId,
    );
    if (primaryAssessment.requiresRawEvidence) {
      throw new PrimaryRawEvidenceRequiredError(primaryAssessment);
    }
    const projectionCoverage = assessPrimaryRawProjectionCoverage(
      primaryStoreEvidence,
      capturedProjects,
    );
    if (projectionCoverage.requiresRawEvidence) {
      throw new PrimaryRawEvidenceRequiredError(
        applyProjectionCoverageToAssessment(primaryAssessment, projectionCoverage),
      );
    }
    const localState = await this.localStateReader.readLocalState(
      backupOwnerUserId,
      visibleProjectIds,
      userId,
      { requireRestorableMemoryCoverage: options.requireRestorableMemoryCoverage === true },
    );

    const coverage: BackupCoverage = {
      includesProjectData: true,
      includesCloudUserState: !!userId && this.supabase.isConfigured && !remoteReadState.deferred,
      includesLocalState: true,
      userPreferences: preferenceEvidence.coverage,
    };

    return createLocalDisasterBackupPayload({
      payloadBase,
      userPreferences,
      blackBoxEntries,
      remoteState,
      localState,
      coverage,
      calculateChecksum: json => calculateChecksum(json),
    });
  }

  /**
   * Explicit device-local original export for a corrupt/future offline-command-store envelope.
   * Known key only; never scans, falls back automatically, restores, or attributes an owner.
   * Returns null when the key is absent or already a valid strict envelope.
   */
  async buildDeviceLocalOriginalBlob(expected: {
    authFence: string | null;
  }): Promise<{ blob: Blob; filename: string } | null> {
    this.assertDeviceLocalOriginalFence(expected.authFence);
    const inspection = new LocalStorageOfflineCommandStore({
      storage: typeof localStorage === 'undefined' ? undefined : localStorage,
    }).inspectLocalStorageEnvelope();
    if (!inspection.present || inspection.state === 'valid') {
      this.assertDeviceLocalOriginalFence(expected.authFence);
      return null;
    }
    if (inspection.raw === null) {
      this.assertDeviceLocalOriginalFence(expected.authFence);
      return null;
    }
    if (inspection.state === 'absent') {
      this.assertDeviceLocalOriginalFence(expected.authFence);
      return null;
    }
    const evidence = await buildRawLocalStorageOriginalEvidence({
      storageKey: inspection.storageKey,
      raw: inspection.raw,
      valueType: inspection.state,
    });
    this.assertDeviceLocalOriginalFence(expected.authFence);
    return {
      blob: new Blob([JSON.stringify(evidence, null, 2)], { type: 'application/json' }),
      filename: `nanoflow-device-local-original-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`,
    };
  }

  private assertDeviceLocalOriginalFence(expectedAuthFence: string | null): void {
    const fence = this.auth.captureAuthIdentityFence?.() ?? null;
    if (fence !== expectedAuthFence) {
      throw new Error('Export auth fence changed during device-local original read');
    }
  }

  /**
   * Raw-evidence fallback: exact local bytes for owner-scoped manual export.
   * Only called after a typed connection identityVersion export failure; never restorable.
   */
  async readRawExportEvidence(
    projects: () => Project[],
    expected: { ownerUserId: string; authFence: string | null },
  ): Promise<RawEvidenceRead> {
    this.assertRawExportOwner(expected);
    const currentProjects = structuredClone(projects());
    this.assertRawExportOwner(expected);
    const projectIds = currentProjects.map(project => project.id);
    const pendingWrites = offlineSnapshotWriteOrder.exportOwner(expected.ownerUserId);
    const cleanupSnapshot = this.attachmentCleanupOutbox
      ? await this.attachmentCleanupOutbox.snapshotPendingCleanups(expected.ownerUserId)
      : null;
    this.assertRawExportOwner(expected);
    const cleanupEntries: RawEvidenceCleanupEntry[] = cleanupSnapshot
      ? [
          ...cleanupSnapshot.records.map(record => ({
            ...record,
            source: 'cleanup-outbox' as const,
          })),
          ...cleanupSnapshot.legacyRecords.map(entry => ({
            ...(entry as { storageKey?: unknown; raw?: unknown }),
            source: 'unverified-legacy' as const,
            queryOwnerUserId: expected.ownerUserId,
            ownerUserId: null,
            storageKey: (entry as { storageKey?: unknown }).storageKey,
            raw: (entry as { raw?: unknown }).raw,
          })),
        ]
      : [];
    const cleanupMetadata: RawEvidenceCleanupMetadata | undefined = cleanupSnapshot
      ? {
          schemaVersion: cleanupSnapshot.schemaVersion,
          ownerUserId: cleanupSnapshot.ownerUserId,
          nextSequence: cleanupSnapshot.nextSequence,
          recordCount: cleanupSnapshot.records.length,
          legacyEvidenceCount: cleanupSnapshot.legacyRecords.length,
          readWindow: cleanupSnapshot.readWindow,
        }
      : undefined;
    const primaryStoreEvidence = await readPrimaryRawEvidence();
    this.assertRawExportOwner(expected);
    let localState: RawEvidenceLocalState;
    try {
      localState = await readStrictOwnerEvidence({
        ownerUserId: expected.ownerUserId,
        projectIds,
        pendingWrites,
        cleanupEntries,
        cleanupMetadata,
      });
      localState = { ...localState, primaryStoreEvidence };
    } catch (error) {
      localState = buildPartialRawEvidenceLocalState({
        ownerUserId: expected.ownerUserId,
        capturedAt: new Date().toISOString(),
        expectedProjectIds: projectIds,
        pendingWrites,
        cleanupEntries,
        cleanupMetadata,
        primaryStoreEvidence,
        reasonCodes: ['owner-scoped-evidence-unverified', rawCompanionFailureCode(error)],
      });
    }
    this.assertRawExportOwner(expected);
    const userPreferences = readDisasterBackupPreferenceRawEvidence(expected.ownerUserId);
    this.assertRawExportOwner(expected);
    return buildRawEvidenceRead(currentProjects, expected.ownerUserId, {
      ...localState,
      userPreferences,
    });
  }

  /** Owner-fenced, inspect-only RetryQueue raw evidence shared by every full-recovery entry. */
  async readRetryQueueRawEvidenceForFailure(
    expected: { ownerUserId: string; authFence: string | null },
    reason: RetryQueueRawInspectReason,
  ): Promise<RetryQueueRawEvidencePackage> {
    this.assertRawExportOwner(expected);
    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: expected.ownerUserId,
      reason,
      readMemorySnapshot: () => {
        const readMemorySnapshot = this.memorySnapshotRegistry?.peek(this.injector);
        return readMemorySnapshot
          ? readMemorySnapshot(expected.ownerUserId)
          : { status: 'unavailable' };
      },
    });
    this.assertRawExportOwner(expected);
    return evidence;
  }

  private assertRawExportOwner(expected: { ownerUserId: string; authFence: string | null }): void {
    if (this.resolveEffectiveUserId() !== expected.ownerUserId) {
      throw new Error('Export owner changed during raw evidence read');
    }
    const fence = this.auth.captureAuthIdentityFence?.() ?? null;
    if (fence !== expected.authFence) {
      throw new Error('Export auth fence changed during raw evidence read');
    }
  }

  /**
   * Reads durable local evidence only (no cloud reads or writes): exact snapshot payload,
   * durable RetryQueue items and sync cursor metadata for the reload gate.
   */
  async buildLocalReloadCheckpoint(
    projects: Project[],
    ownerUserId: string,
  ): Promise<DurableBackupWitness> {
    try {
      const projectIds = new Set(projects.map(project => project.id));
      const checkpoint = await this.localStateReader.readReloadCheckpointState(ownerUserId, projectIds);
      const localState = checkpoint.localState;
      const cursorRead = checkpoint.projectCursorRead;
      const durableProjects = canonicalDurableSnapshotProjects(
        localState.offlineSnapshot?.indexedDb ?? localState.offlineSnapshot?.localStorage ?? null,
        ownerUserId,
      );
      const cursorRows = durableSnapshotCursorFingerprints(cursorRead?.rows);
      const cursorOwnerBound = cursorRead !== null
        && cursorRead.ownerUserId === ownerUserId
        && sameStringSet(cursorRead.projectIds, [...projectIds].sort())
        && cursorRows !== null
        && cursorRead.missingProjectIds.every(projectId => projectIds.has(projectId)
          && !Object.prototype.hasOwnProperty.call(cursorRows, projectId))
        && new Set([...Object.keys(cursorRows), ...cursorRead.missingProjectIds]).size === projectIds.size;
      const durableCursors = cursorOwnerBound ? cursorRows : null;
      if (durableCursors !== null && cursorRead !== null) {
        for (const projectId of cursorRead.missingProjectIds) durableCursors[projectId] = canonicalize(null);
      }
      return {
        projects: durableProjects,
        retryQueue: Array.isArray(localState.retryQueue)
          ? retryFingerprints(localState.retryQueue as RetryQueueItem[])
          : null,
        cursors: durableCursors,
        metadata: durableProjects !== null && cursorOwnerBound,
      };
    } catch {
      return { projects: null, retryQueue: null, cursors: null, metadata: false };
    }
  }
  async buildLocalBlob(
    projects: Project[],
    options: LocalDisasterBackupOptions,
  ): Promise<{ payload: BackupData; blob: Blob; deferredCloudUserState: boolean }> {
    const payload = await this.buildLocalPayload(projects, options);
    const content = JSON.stringify(payload, null, 2);
    return {
      payload,
      blob: new Blob([content], { type: 'application/json' }),
      deferredCloudUserState: this.shouldDeferLocalBackupWrite(payload),
    };
  }

  private shouldDeferLocalBackupWrite(payload: BackupData): boolean {
    return !!this.resolveEffectiveUserId()
      && this.supabase.isConfigured
      && !payload.coverage.includesCloudUserState;
  }

  private buildProjectPayload(
    projects: Project[],
    userId: string | null,
  ): BackupPayloadBase {
    const backupProjects: BackupProject[] = [];
    const backupTasks: BackupTask[] = [];
    const backupConnections: BackupConnection[] = [];

    for (const project of projects) {
      backupProjects.push({
        id: project.id,
        userId: userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
        name: project.name,
        description: project.description,
        createdAt: project.createdDate,
        updatedAt: project.updatedAt,
        version: project.version,
      });

      for (const task of project.tasks ?? []) {
        backupTasks.push(this.mapTask(project.id, task));
      }

      for (const connection of project.connections ?? []) {
        backupConnections.push(this.mapConnection(project.id, connection));
      }
    }

    return {
      projects: backupProjects,
      tasks: backupTasks,
      connections: backupConnections,
    };
  }

  private mapTask(projectId: string, task: Task): BackupTask {
    return {
      id: task.id,
      projectId,
      title: task.title,
      content: task.content,
      parentId: task.parentId,
      stage: task.stage,
      order: task.order,
      rank: task.rank,
      status: task.status,
      x: task.x,
      y: task.y,
      displayId: task.displayId,
      shortId: task.shortId,
      attachments: task.attachments ?? [],
      tags: task.tags,
      priority: task.priority,
      dueDate: task.dueDate,
      expected_minutes: task.expected_minutes ?? null,
      cognitive_load: task.cognitive_load ?? null,
      wait_minutes: task.wait_minutes ?? null,
      parkingMeta: task.parkingMeta ?? null,
      attentionMeta: task.attentionMeta ?? null,
      createdAt: task.createdDate,
      updatedAt: task.updatedAt,
      completedAt: task.completedAt ?? null,
      deletedAt: task.deletedAt,
      // Client-only restore evidence: deep-clone verbatim, never coerce or drop.
      ...(task.deletedMeta !== undefined ? { deletedMeta: structuredClone(task.deletedMeta) } : {}),
      ...(task.deletedConnections !== undefined
        ? { deletedConnections: structuredClone(task.deletedConnections) }
        : {}),
      ...(task.structureToken !== undefined ? { structureToken: task.structureToken } : {}),
      externalSourceLinks: this.mapExternalSourceLinks(task.id),
    };
  }

  private mapExternalSourceLinks(taskId: string): BackupExternalSourceLink[] | undefined {
    const links = this.externalSourceLinks.activeLinksForTask(taskId);
    if (links.length === 0) return undefined;
    return links.map(link => this.mapExternalSourceLink(link));
  }

  private mapExternalSourceLink(link: ExternalSourceLink): BackupExternalSourceLink {
    return {
      id: link.id,
      sourceType: link.sourceType,
      targetId: link.targetId,
      uri: link.uri,
      label: link.label,
      hpath: link.hpath,
      role: link.role,
      sortOrder: link.sortOrder,
      deletedAt: link.deletedAt,
      createdAt: link.createdAt,
      updatedAt: link.updatedAt,
    };
  }

  private mapConnection(projectId: string, connection: Connection): BackupConnection {
    const identityVersion = (connection as { identityVersion?: unknown }).identityVersion;
    if (identityVersion !== undefined && !isConnectionIdentityVersion(identityVersion)) {
      throw new ExportConnectionIdentityVersionError(projectId, connection.id, identityVersion);
    }

    return {
      id: connection.id,
      projectId,
      source: connection.source,
      target: connection.target,
      title: connection.title,
      description: connection.description,
      createdAt: undefined,
      updatedAt: connection.updatedAt,
      deletedAt: connection.deletedAt,
      ...(identityVersion === undefined ? {} : { identityVersion }),
      ...(connection.relationKind === undefined ? {} : { relationKind: connection.relationKind }),
    };
  }

  private async collectUserPreferences(
    userId: string | null,
    options: LocalDisasterBackupOptions,
    remoteReadState: RemoteBackupReadState,
  ): Promise<{
    userPreferences: BackupUserPreferences[];
    coverage: BackupPreferenceEvidenceCoverage;
  }> {
    const localEvidence = readDisasterBackupLocalPreferenceEvidence(userId);
    const readPreferences = (remote: SupabaseUserPreferenceRow | null): {
      preferences: BackupUserPreferences;
      coverage: BackupPreferenceEvidenceCoverage;
    } => {
      const resolved = resolveDisasterBackupPreferenceEvidence(
        localEvidence,
        remote
          ? {
              theme: remote.theme,
              colorMode: remote.color_mode,
              autoResolveConflicts: remote.auto_resolve_conflicts,
              focusPreferences: remote.focus_preferences,
            }
          : {},
      );
      return {
        preferences: {
          id: remote?.id ?? (userId ? `local-pref-${userId}` : 'local-pref-anonymous'),
          userId: userId ?? AUTH_CONFIG.LOCAL_MODE_USER_ID,
          theme: resolved.values.theme,
          layoutDirection: this.readValue<'ltr' | 'rtl'>(this.uiState.layoutDirection) ?? 'ltr',
          floatingWindowPref: this.readValue<'auto' | 'fixed'>(this.uiState.floatingWindowPref) ?? 'auto',
          colorMode: resolved.values.colorMode,
          autoResolveConflicts: resolved.values.autoResolveConflicts,
          localBackupEnabled: options.autoBackupEnabled,
          localBackupIntervalMs: options.autoBackupIntervalMs,
          focusPreferences: resolved.values.focusPreferences,
        },
        coverage: resolved.coverage,
      };
    };
    const base = readPreferences(null);

    const rows = await this.fetchUserScopedRows<SupabaseUserPreferenceRow>(
      'user_preferences',
      userId,
      remoteReadState,
    );
    if (rows.length === 0) {
      return { userPreferences: [base.preferences], coverage: base.coverage };
    }

    const resolvedRows = rows.map(row => ({ row, ...readPreferences(row) }));
    const remoteFallbackFields = new Set([
      ...base.coverage.remoteFallbackFields,
      ...resolvedRows.flatMap(entry => entry.coverage.remoteFallbackFields),
    ]);
    return {
      userPreferences: resolvedRows.map(({ row, preferences }) => ({
        ...preferences,
        id: row.id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      coverage: {
        ...base.coverage,
        remoteFallbackFields: [...remoteFallbackFields],
      },
    };
  }

  private async collectBlackBoxEntries(ownerUserId: string): Promise<BackupBlackBoxEntry[]> {
    const durable = projectBlackBoxRows(await readDurableBlackBoxRows(), ownerUserId);
    const memorySource = this.readValue<unknown>(this.blackBoxService.entriesMap);
    if (!(memorySource instanceof Map)) throw new Error('Black Box export memory evidence is invalid');
    const memory = projectBlackBoxRows([...memorySource.entries()].map(([key, value]) => ({ key, value })), ownerUserId, true);
    if (memory.length > 0 && !sameValue(memory, durable)) {
      throw new Error('Black Box export durable and memory evidence diverged');
    }
    return durable;
  }

  private async collectRemoteUserState(
    userId: string | null,
    remoteReadState: RemoteBackupReadState,
  ): Promise<BackupRemoteUserState> {
    const [focusSessions, transcriptionUsage, routineTasks, routineCompletions] = await Promise.all([
      this.fetchUserScopedRows<SupabaseFocusSessionRow>('focus_sessions', userId, remoteReadState),
      this.fetchUserScopedRows<SupabaseTranscriptionUsageRow>(
        'transcription_usage',
        userId,
        remoteReadState,
      ),
      this.fetchUserScopedRows<SupabaseRoutineTaskRow>('routine_tasks', userId, remoteReadState),
      this.fetchUserScopedRows<SupabaseRoutineCompletionRow>(
        'routine_completions',
        userId,
        remoteReadState,
      ),
    ]);

    return this.mapRemoteUserState(
      focusSessions,
      transcriptionUsage,
      routineTasks,
      routineCompletions,
    );
  }

  private mapRemoteUserState(
    focusSessions: SupabaseFocusSessionRow[],
    transcriptionUsage: SupabaseTranscriptionUsageRow[],
    routineTasks: SupabaseRoutineTaskRow[],
    routineCompletions: SupabaseRoutineCompletionRow[],
  ): BackupRemoteUserState {
    return {
      focusSessions: focusSessions.map((row) => ({
        id: row.id,
        userId: row.user_id,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        sessionState: row.session_state,
        updatedAt: row.updated_at,
      })),
      transcriptionUsage: transcriptionUsage.map((row) => ({
        id: row.id,
        userId: row.user_id,
        date: row.date,
        audioSeconds: row.audio_seconds,
        createdAt: row.created_at,
      })),
      routineTasks: routineTasks.map((row) => ({
        id: row.id,
        userId: row.user_id,
        title: row.title,
        maxTimesPerDay: row.max_times_per_day,
        isEnabled: row.is_enabled,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      routineCompletions: routineCompletions.map((row) => ({
        id: row.id,
        routineId: row.routine_id,
        userId: row.user_id,
        dateKey: row.date_key,
        count: row.count,
        updatedAt: row.updated_at,
      })),
    };
  }

  // eslint-disable-next-line max-lines-per-function -- remote read classification and local fallback stay ordered around each await
  private async fetchUserScopedRows<T>(
    table: BackupTable,
    userId: string | null,
    remoteReadState: RemoteBackupReadState,
  ): Promise<T[]> {
    // 白名单断言（防御性），阻止未来误传非白名单字符串
    if (!BACKUP_TABLES.includes(table)) {
      throw new Error(`[disaster-backup] Unsupported backup table: ${String(table)}`);
    }

    if (!userId || !this.supabase.isConfigured) {
      return [];
    }

    if (remoteReadState.deferred) {
      return [];
    }

    if (isBrowserNetworkSuspendedWindow()) {
      this.markRemoteBackupReadDeferred(remoteReadState, table, 'browser-window');
      return [];
    }

    try {
      const client = this.supabase.client();
      const result = await fetchAllSupabaseKeysetPagesByCursor<T, string>(cursor =>
        this.buildBackupTableKeysetQuery(client, table, userId, cursor), {
        readCursor: row => this.readBackupRowId(row),
        cursorKey: (cursor) => cursor,
        isCursorAfter: (previous, next) => next > previous,
      });

      if (result.error) {
        const enhanced = supabaseErrorToError(result.error);
        if (isBrowserNetworkSuspendedError(enhanced)) {
          this.markRemoteBackupReadDeferred(remoteReadState, table, enhanced.errorType);
          return [];
        }
        if (isSafeRemoteBackupReadDefer(enhanced)) {
          this.markRemoteBackupReadDeferred(remoteReadState, table, enhanced.errorType);
          this.logger.warn('Failed to fetch backup table; exporting local evidence with cloud coverage deferred', {
            table,
            errorType: enhanced.errorType,
          });
          return [];
        }

        this.logger.error('Failed to fetch backup table', { table, error: result.error });
        throw new Error(`Backup table ${table} query failed: ${enhanced.message}`);
      }

      return Array.isArray(result.data)
        ? this.sortBackupRows(table, result.data as T[])
        : [];
    } catch (error) {
      const enhanced = supabaseErrorToError(error);
      if (isBrowserNetworkSuspendedError(enhanced)) {
        this.markRemoteBackupReadDeferred(remoteReadState, table, enhanced.errorType);
        return [];
      }
      if (isSafeRemoteBackupReadDefer(enhanced)) {
        this.markRemoteBackupReadDeferred(remoteReadState, table, enhanced.errorType);
        this.logger.warn('Backup table read threw; exporting local evidence with cloud coverage deferred', {
          table,
          errorType: enhanced.errorType,
        });
        return [];
      }

      throw error;
    }
  }

  private buildBackupTableKeysetQuery(
    client: unknown,
    table: BackupTable,
    userId: string,
    cursor: string | null,
  ): BackupTableKeysetQuery {
    const typedClient = client as {
      from(table: BackupTable): {
        select(columns: string): {
          eq(column: string, value: string): BackupTableKeysetQuery;
        };
      };
    };
    let query = typedClient.from(table).select('*').eq('user_id', userId);
    if (cursor) query = query.gt('id', cursor);
    return query.order('id', { ascending: true });
  }

  private resolveBackupTableOrderColumn(table: BackupTable): string {
    if (table === 'transcription_usage') {
      return 'date';
    }
    if (table === 'focus_sessions') {
      return 'updated_at';
    }
    return 'updated_at';
  }

  private readBackupRowId(row: unknown): string | null {
    if (!row || typeof row !== 'object' || !('id' in row)) return null;
    const id = row.id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  }

  private sortBackupRows<T>(table: BackupTable, rows: T[]): T[] {
    const orderColumn = this.resolveBackupTableOrderColumn(table);
    return [...rows].sort((left, right) => {
      const order = this.compareBackupRowValues(
        this.readBackupRowValue(left, orderColumn),
        this.readBackupRowValue(right, orderColumn),
      );
      if (order !== 0) return order;
      return this.compareBackupRowValues(
        this.readBackupRowValue(left, 'id'),
        this.readBackupRowValue(right, 'id'),
      );
    });
  }

  private readBackupRowValue(row: unknown, column: string): string | null {
    if (!row || typeof row !== 'object' || !(column in row)) return null;
    const value = row[column as keyof typeof row];
    return typeof value === 'string' ? value : null;
  }

  private compareBackupRowValues(left: string | null, right: string | null): number {
    if (left === right) return 0;
    if (left === null) return 1;
    if (right === null) return -1;
    return left.localeCompare(right);
  }

  private markRemoteBackupReadDeferred(
    remoteReadState: RemoteBackupReadState,
    table: BackupTable,
    reason: string,
  ): void {
    remoteReadState.deferred = true;
    this.logger.debug('备份远端用户状态读取已延后，继续生成本地备份', { table, reason });
  }

  private resolveEffectiveUserId(): string | null {
    const currentUserId = this.auth.currentUserId?.();
    if (currentUserId) {
      return currentUserId;
    }

    if (typeof localStorage !== 'undefined' && localStorage.getItem(AUTH_CONFIG.LOCAL_MODE_CACHE_KEY) === 'true') {
      return AUTH_CONFIG.LOCAL_MODE_USER_ID;
    }

    return null;
  }

  private readValue<T>(source: unknown): T | undefined {
    if (typeof source === 'function') {
      return source() as T;
    }
    return source as T | undefined;
  }
}

type UnknownRecord = Record<string, unknown>;

async function readDurableBlackBoxRows(): Promise<unknown[]> {
  const db = await openExistingBlackBoxDb();
  if (!db) return [];
  try {
    const storeName = FOCUS_CONFIG.IDB_STORES.BLACK_BOX_ENTRIES;
    if (!db.objectStoreNames.contains(storeName)) return [];
    return await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const request = tx.objectStore(storeName).getAll();
      let rows: unknown[] | null = null;
      request.onsuccess = () => { rows = request.result ?? []; };
      tx.oncomplete = () => rows === null
        ? reject(new Error('Black Box export read completed without rows'))
        : resolve(rows);
      tx.onerror = () => reject(tx.error ?? request.error ?? new Error('Black Box export transaction failed'));
      tx.onabort = () => reject(tx.error ?? request.error ?? new Error('Black Box export transaction aborted'));
    });
  } catch (error) {
    throw new Error(`Black Box export durable read failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    db.close();
  }
}

function openExistingBlackBoxDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let absent = false;
    const request = indexedDB.open(FOCUS_CONFIG.SYNC.IDB_NAME);
    request.onupgradeneeded = () => { absent = true; request.transaction?.abort(); };
    request.onsuccess = () => { absent ? (request.result.close(), resolve(null)) : resolve(request.result); };
    request.onerror = () => absent ? resolve(null) : reject(request.error ?? new Error('Black Box export open failed'));
    request.onblocked = () => reject(new Error('Black Box export open blocked'));
  });
}

function projectBlackBoxRows(rows: unknown[], ownerUserId: string, keyed = false): BackupBlackBoxEntry[] {
  const projected: BackupBlackBoxEntry[] = [];
  for (const candidate of rows) {
    const wrapper = keyed && isRecord(candidate) ? candidate : null;
    const row = wrapper ? wrapper['value'] : candidate;
    if (!isRecord(row) || !nonEmpty(row['userId'])) throw new Error('Black Box export row has an invalid owner');
    if (row['userId'] !== ownerUserId) continue;
    const entry = projectBlackBoxRow(row);
    if (wrapper && wrapper['key'] !== entry.id) throw new Error('Black Box export memory key is invalid');
    projected.push(entry);
  }
  return projected.sort((left, right) => left.id.localeCompare(right.id));
}

function projectBlackBoxRow(row: UnknownRecord): BackupBlackBoxEntry {
  const id = row['id'];
  const projectId = row['projectId'];
  const userId = row['userId'];
  const content = row['content'];
  const date = row['date'];
  const createdAt = row['createdAt'];
  const updatedAt = row['updatedAt'];
  const completedAt = row['completedAt'];
  const isRead = row['isRead'];
  const isCompleted = row['isCompleted'];
  const isArchived = row['isArchived'];
  const snoozeUntil = row['snoozeUntil'];
  const snoozeCount = row['snoozeCount'];
  const deletedAt = row['deletedAt'];
  const focusMeta = row['focusMeta'];
  const valid = typeof id === 'string' && isValidBlackBoxId(id)
    && isValidBlackBoxProjectId(projectId as string | null | undefined)
    && typeof userId === 'string' && userId.length > 0
    && typeof content === 'string' && validDate(date as string)
    && validTimestamp(createdAt as string) && validTimestamp(updatedAt as string)
    && optionalTimestamp(completedAt as string | null | undefined) && typeof isRead === 'boolean'
    && typeof isCompleted === 'boolean' && typeof isArchived === 'boolean'
    && optionalDate(snoozeUntil as string | null | undefined) && optionalCount(snoozeCount as number | undefined)
    && (deletedAt === null || validTimestamp(deletedAt as string))
    && (focusMeta === undefined || isJsonValue(focusMeta));
  if (!valid) throw new Error('Black Box export contains a malformed current-owner row');
  return {
    id, projectId: projectId as string | null, userId,
    content, date: date as string, createdAt: createdAt as string,
    updatedAt: updatedAt as string, completedAt: completedAt as string | null | undefined,
    isRead, isCompleted, isArchived,
    snoozeUntil: snoozeUntil as string | null | undefined, snoozeCount: snoozeCount as number | undefined,
    deletedAt: deletedAt as string | null, focusMeta,
  };
}

function sameStringSet(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isRecord(value: unknown): value is UnknownRecord { return !!value && typeof value === 'object' && !Array.isArray(value); }
function nonEmpty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function validTimestamp(value: unknown): value is string { return nonEmpty(value) && Number.isFinite(Date.parse(value)); }
function validDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(`${value}T00:00:00.000Z`).toISOString().startsWith(value);
}
function optionalTimestamp(value: unknown): boolean { return value === undefined || value === null || validTimestamp(value); }
function optionalDate(value: unknown): boolean { return value === undefined || value === null || validDate(value); }
function optionalCount(value: unknown): boolean { return value === undefined || Number.isInteger(value) && (value as number) >= 0; }
function isJsonValue(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'boolean'
    || typeof value === 'number' && Number.isFinite(value)
    || Array.isArray(value) && value.every(isJsonValue)
    || isRecord(value) && Object.values(value).every(isJsonValue);
}
function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((item, i) => sameValue(item, right[i]));
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left); return keys.length === Object.keys(right).length && keys.every(key => key in right && sameValue(left[key], right[key]));
}

function rawCompanionFailureCode(error: unknown): string {
  if (error instanceof EvidenceDbBlockedError) return 'companion-database-blocked';
  if (error instanceof EvidenceDbOpenError) return 'companion-database-open-failed';
  if (error instanceof EvidenceReadAbortError) return 'companion-read-aborted';
  if (error instanceof EvidenceOwnerMismatchError) return 'companion-owner-mismatch';
  return 'companion-read-failed';
}
