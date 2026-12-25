import { createQueueBackupLocalMutationSnapshotMarker, type QueueBackupLocalMutationSnapshotMarker } from '../../../../services/queue-backup-local-mutation-journal';
import type { PreparedLocalMutationSnapshot, CommittedLocalMutationSnapshotProof, LocalMutationSnapshotProofRequest } from '../../../../services/local-mutation-snapshot.types';
import {
  SnapshotAuthorityError,
  SnapshotDurableAuthority,
  type SnapshotClearCurrentResult,
  type SnapshotDurableAuthorityOptions,
  type SnapshotRestoreExpectedCurrent,
} from '../../../../services/offline-snapshot-durable-authority';
import { OfflineSnapshotWriteDeferredError } from '../../../../services/offline-snapshot-write-deferred.error';
import { offlineSnapshotWriteOrder } from '../../../../services/offline-snapshot-write-order.controller';
import { Injectable, inject } from '@angular/core';

import { AuthService } from '../../../../services/auth.service';
import { DataSafetyWriteAuditService } from '../../../../services/data-safety-write-audit.service';
import { LoggerService } from '../../../../services/logger.service';
import {
  getLocalBackupUiRestoreQuiescenceSentinelStorageKey,
  LocalBackupUiRestoreWriterPausedError,
} from '../../../../services/local-backup-ui-restore-writer-quiescence-tracker';
import { localBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';
import { SentryLazyLoaderService } from '../../../../services/sentry-lazy-loader.service';
import { StartupPlaceholderStateService } from '../../../../services/startup-placeholder-state.service';
import { AUTH_CONFIG } from '../../../../config/auth.config';
import { CACHE_CONFIG } from '../../../../config/sync.config';
import { Project } from '../../../../models';
import {
  getSnapshotByteSize as getSnapshotByteSizePure,
  normalizeOfflineSnapshotProject as normalizeOfflineSnapshotProjectPure,
} from './project-data-projection';
import { validateOfflineSnapshotProjects } from './project-offline-snapshot-validation';
import { createSyncOperationId } from '../../../../utils/sync-operation-id';

export type StartupOfflineSnapshotSource = 'idb' | 'localStorage' | 'none';

/**
 * What a clear actually achieved. 'deferred' means every byte was kept (authority unavailable or
 * lineage unreadable); 'superseded' means a newer save won and was left untouched.
 */
export type OfflineSnapshotClearOutcome =
  | { status: 'cleared' | 'already-cleared' }
  | { status: 'legacy-cleared' }
  | { status: 'superseded' }
  | { status: 'deferred'; reason: 'authority-unavailable' | 'lineage-unreadable' };

export interface StartupOfflineSnapshotLoadResult {
  source: StartupOfflineSnapshotSource;
  projectCount: number;
  bytes: number;
  migratedLegacy: boolean;
  projects: Project[];
  ownerUserId?: string | null;
}

export interface OfflineSnapshotWriteOptions {
  restoreWriterContinuation?: boolean;
  /**
   * The exact client UUID a restore stage persisted as its planned forward candidate BEFORE this
   * commit. Admission reserves/commits that stable ID (idempotent on retry) instead of minting a new
   * UUID after the marker write, so a crash cut cannot orphan the planned lineage.
   */
  plannedCandidateId?: string;
}

export interface OfflineSnapshotLoadOptions {
  allowOwnerHint?: boolean;
  ownerUserId?: string | null;
}

interface ParsedOfflineSnapshotEnvelope {
  projects: Project[];
  ownerUserId: string | null;
  savedAt: string | null;
}

type StartupSnapshotCandidate = {
  source: 'idb' | 'localStorage';
  raw: string;
  snapshot: ParsedOfflineSnapshotEnvelope;
};

interface PreparedOfflineSnapshotWrite {
  ownerUserId: string;
  payload: string;
  savedAt: string;
  requestId: number;
  /** Fence ordinary checkpoints across deferred writes and account A-B-A. */
  checkpointAuthFence?: string;
  /** Runtime auth incarnation, never a persisted or caller-supplied approval. */
  localMutationAuthFence?: string;
  /** A rebased local mutation may only replace the current it was built from. */
  expectedCurrent?: SnapshotRestoreExpectedCurrent | null;
  localMutationWriterCurrent?: () => boolean;
  /** Durable admission captured BEFORE any quiescence/lease wait; reused verbatim on retry. */
  authorityReservation?: SnapshotAuthorityReservation | null;
}

type AuthorityStartupRead =
  | { status: 'absent' }
  | { status: 'committed'; payload: string }
  | { status: 'corrupt' };

interface SnapshotAuthorityReservation {
  ownerUserId: string;
  candidateId: string;
  /** Durable per-owner admission order; used to decide true supersession. */
  ordinal: number;
}

interface PersistPreparedSnapshotOptions {
  requireIndexedDB: boolean;
  restoreWriterContinuation?: boolean;
  /** undefined => admit lazily; null => admission unavailable; object => pre-admitted for this exact attempt. */
  admission?: SnapshotAuthorityReservation | null;
  /** Exact marker-persisted client UUID to reserve/commit (restore-stage forward attempt only). */
  plannedCandidateId?: string;
}

interface DeferredOfflineSnapshotWrite {
  snapshot: PreparedOfflineSnapshotWrite;
  quiescenceStartedAt: number | null;
  retryDelayMs: number;
}

const OFFLINE_SNAPSHOT_DB_OPEN_TIMEOUT_MS = 5000;
const OFFLINE_SNAPSHOT_RETRY_DELAY_MS = 100;
const OFFLINE_SNAPSHOT_RETRY_MAX_DELAY_MS = 30_000;

@Injectable({ providedIn: 'root' })
export class ProjectOfflineSnapshotService {
  private readonly authService = inject(AuthService, { optional: true });
  private readonly logger = inject(LoggerService).category('ProjectData');
  private readonly sentryLazyLoader = inject(SentryLazyLoaderService);
  private readonly startupPlaceholderState = inject(StartupPlaceholderStateService, { optional: true });
  private readonly dataSafetyWriteAudit = new DataSafetyWriteAuditService();

  private readonly OFFLINE_CACHE_KEY = CACHE_CONFIG.OFFLINE_CACHE_KEY;
  private readonly CACHE_VERSION = CACHE_CONFIG.CACHE_VERSION;
  private readonly LEGACY_OFFLINE_SNAPSHOT_RECORD_ID = 'offline-snapshot';
  private readonly deferredOfflineSnapshotWrites = new Map<string, DeferredOfflineSnapshotWrite>();
  private readonly deferredOfflineSnapshotRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly writeOrder = offlineSnapshotWriteOrder;
  private admissionAuthority: SnapshotDurableAuthority | null = null;
  private admissionAuthorityReady = false;
  private admissionUnavailable = false;
  private readonly localMutationSnapshots = new WeakMap<PreparedLocalMutationSnapshot, PreparedOfflineSnapshotWrite>();

  saveOfflineSnapshot(projects: Project[], ownerUserId?: string | null): void {
    if (this.startupPlaceholderState?.isHintOnlyActive()) {
      this.logger.debug('跳过 hint-only 启动占位快照持久化，等待 owner 确认后再写入真实离线快照');
      return;
    }

    let snapshot: PreparedOfflineSnapshotWrite;
    try {
      snapshot = this.prepareOfflineSnapshot(projects, ownerUserId);
    } catch (error) {
      this.logger.warn('离线快照准备失败', error);
      return;
    }

    void this.persistPreparedOfflineSnapshot(snapshot, { requireIndexedDB: false })
      .catch(error => this.handleFireAndForgetSnapshotFailure(snapshot, error));
  }

  async saveOfflineSnapshotAndWait(
    projects: Project[],
    ownerUserId?: string | null,
    options: OfflineSnapshotWriteOptions = {},
  ): Promise<void> {
    if (this.startupPlaceholderState?.isHintOnlyActive()) {
      this.logger.debug('跳过 hint-only 启动占位快照持久化，等待 owner 确认后再写入真实离线快照');
      throw new OfflineSnapshotWriteDeferredError();
    }

    const snapshot = this.prepareOfflineSnapshot(projects, ownerUserId);
    if (options.plannedCandidateId !== undefined) {
      // A planned candidate is supplied by the restore stage ONLY for the forward attempt that
      // persisted it in the durable marker; any other caller must not reach lastMatchingPlannedCandidateId.
      await this.persistPreparedOfflineSnapshot(snapshot, {
        requireIndexedDB: true,
        restoreWriterContinuation: options.restoreWriterContinuation,
        plannedCandidateId: options.plannedCandidateId,
      });
      return;
    }
    await this.persistPreparedOfflineSnapshot(snapshot, {
      requireIndexedDB: true,
      restoreWriterContinuation: options.restoreWriterContinuation,
    });
  }

  /** Reserve exact bytes first. This never publishes a snapshot or runnable queue action. */
  async reserveLocalMutationSnapshot(
    projects: Project[], ownerUserId: string, marker: QueueBackupLocalMutationSnapshotMarker, candidateId: string,
    expectedCurrent?: SnapshotRestoreExpectedCurrent | null,
  ): Promise<PreparedLocalMutationSnapshot> {
    const fence = this.captureLocalMutationAuthFence(ownerUserId);
    const validation = validateOfflineSnapshotProjects(projects);
    if (!validation.valid) throw new SnapshotAuthorityError('invalid-request', 'Malformed local mutation snapshot source projects');
    if (marker?.schemaVersion !== 1) throw new SnapshotAuthorityError('invalid-request', 'Unsupported local mutation snapshot marker');
    const capturedMarker = createQueueBackupLocalMutationSnapshotMarker(marker?.intentIdentity, marker?.payloadBinding);
    const snapshot = this.prepareOfflineSnapshot(projects, ownerUserId, capturedMarker);
    snapshot.localMutationAuthFence = fence;
    snapshot.expectedCurrent = expectedCurrent == null ? expectedCurrent : {
      candidateId: expectedCurrent.candidateId, ordinal: expectedCurrent.ordinal,
    };
    const authority = this.getAdmissionAuthority();
    if (!authority) throw new OfflineSnapshotWriteDeferredError('no-durable-authority');
    const reserved = await authority.reserve({ id: candidateId, ownerUserId, savedAt: snapshot.savedAt, payload: snapshot.payload });
    snapshot.authorityReservation = { ownerUserId, candidateId: reserved.candidateId, ordinal: reserved.ordinal };
    this.assertLocalMutationAuthFence(snapshot);
    const prepared = Object.freeze({ binding: Object.freeze({ ...snapshot.authorityReservation,
      intentIdentity: capturedMarker.intentIdentity, payloadBinding: capturedMarker.payloadBinding }) });
    this.localMutationSnapshots.set(prepared, snapshot);
    return prepared;
  }

  /** Commit using the existing quiescence/order/mirror boundary, then mint a real lineage proof. */
  async commitLocalMutationSnapshot(
    prepared: PreparedLocalMutationSnapshot, canCommit?: () => boolean,
  ): Promise<CommittedLocalMutationSnapshotProof> {
    const snapshot = this.localMutationSnapshots.get(prepared);
    if (!snapshot?.authorityReservation) throw new SnapshotAuthorityError('invalid-request', 'Unknown local mutation snapshot handle');
    this.assertLocalMutationAuthFence(snapshot);
    await this.persistPreparedOfflineSnapshot(
      { ...snapshot, localMutationWriterCurrent: canCommit },
      { requireIndexedDB: true, admission: snapshot.authorityReservation },
    );
    this.assertLocalMutationAuthFence(snapshot);
    if (canCommit && !canCommit()) throw new SnapshotAuthorityError('restore-stale', 'Local mutation writer was retired');
    const authority = this.getAdmissionAuthority();
    if (!authority) throw new OfflineSnapshotWriteDeferredError('no-durable-authority');
    const token = await authority.issueLocalMutationProof(prepared.binding);
    this.assertLocalMutationAuthFence(snapshot);
    return Object.freeze({ binding: prepared.binding, token });
  }

  /** Restart recovery is read-only and only admits the EXACT live committed candidate/marker. */
  async recoverLocalMutationSnapshotProof(request: LocalMutationSnapshotProofRequest): Promise<CommittedLocalMutationSnapshotProof> {
    const captured = { ...request };
    const fence = this.captureLocalMutationAuthFence(captured.ownerUserId);
    const authority = this.getAdmissionAuthority();
    if (!authority) throw new OfflineSnapshotWriteDeferredError('no-durable-authority');
    const current = await authority.readCommittedCurrent(captured.ownerUserId);
    if (!current || current.candidateId !== captured.candidateId
      || (captured.ordinal !== undefined && current.ordinal !== captured.ordinal)) {
      throw new SnapshotAuthorityError('restore-stale', 'Prepared mutation is not the current committed snapshot');
    }
    const binding = Object.freeze({ ...captured, ordinal: current.ordinal });
    const token = await authority.issueLocalMutationProof(binding);
    if (this.captureLocalMutationAuthFence(captured.ownerUserId) !== fence) {
      throw new SnapshotAuthorityError('restore-stale', 'Owner incarnation changed during mutation proof recovery');
    }
    return Object.freeze({ binding, token });
  }

  private captureLocalMutationAuthFence(ownerUserId: string): string {
    if (this.startupPlaceholderState?.isHintOnlyActive()) throw new OfflineSnapshotWriteDeferredError();
    const actualOwner = this.authService?.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    if (ownerUserId !== actualOwner) throw new SnapshotAuthorityError('foreign-owner', 'Mutation owner is not the active authenticated owner');
    const fence = this.authService?.captureAuthIdentityFence?.();
    if (typeof fence !== 'string' || !fence) throw new SnapshotAuthorityError('schema-unavailable', 'Auth incarnation fence is unavailable');
    return fence;
  }

  private assertLocalMutationAuthFence(snapshot: PreparedOfflineSnapshotWrite): void {
    if (!snapshot.localMutationAuthFence
      || this.captureLocalMutationAuthFence(snapshot.ownerUserId) !== snapshot.localMutationAuthFence) {
      throw new SnapshotAuthorityError('restore-stale', 'Local mutation owner incarnation was retired');
    }
  }

  loadOfflineSnapshot(options?: OfflineSnapshotLoadOptions): Project[] | null {
    return this.loadOfflineSnapshotFromLocalStorage(options);
  }

  async loadOfflineSnapshotAsync(options?: OfflineSnapshotLoadOptions): Promise<Project[] | null> {
    const snapshot = await this.loadStartupOfflineSnapshot(options);
    return snapshot.projectCount > 0 ? snapshot.projects : null;
  }

  async loadStartupOfflineSnapshot(options?: OfflineSnapshotLoadOptions): Promise<StartupOfflineSnapshotLoadResult> {
    const startupOptions: OfflineSnapshotLoadOptions = {
      allowOwnerHint: true,
      ...options,
    };

    const resolvedOwnerUserId = this.resolveSnapshotVisibleOwnerUserId(startupOptions);
    const authority = await this.loadCommittedAuthorityPayload(resolvedOwnerUserId);
    if (authority.status === 'corrupt') {
      // A present-but-corrupt authority lineage must NOT be silently replaced by a legacy savedAt
      // pick (which could be newer wall-clock bytes that bypassed the current receipt). Fail closed:
      // return empty with the owner, leaving raw bytes/evidence intact for export/diagnostics.
      this.logger.warn('离线快照权威断点损坏，启动加载 fail-closed', { ownerUserId: resolvedOwnerUserId });
      return this.buildEmptyStartupSnapshotResult(resolvedOwnerUserId);
    }
    if (authority.status === 'committed') {
      const snapshot = this.parseSnapshotEnvelope(authority.payload);
      if (snapshot) {
        const authoritative = { source: 'idb' as const, raw: authority.payload, snapshot };
        return this.buildSelectedStartupSnapshotResult(authoritative, resolvedOwnerUserId, null);
      }
    }
    const idbPayload = await this.loadSnapshotFromIDB(startupOptions).catch((error) => {
      this.logger.warn('启动快照加载失败（IndexedDB）', error);
      return null;
    });
    const idbSnapshot = idbPayload ? this.parseSnapshotEnvelope(idbPayload) : null;
    const localStoragePayload = this.loadSnapshotFromLocalStorageRaw(startupOptions);
    const localStorageSnapshot = localStoragePayload ? this.parseSnapshotEnvelope(localStoragePayload) : null;

    this.hydrateParsedSnapshotOwner(idbSnapshot, resolvedOwnerUserId);
    this.hydrateParsedSnapshotOwner(localStorageSnapshot, resolvedOwnerUserId);

    const preferredSnapshot = this.pickPreferredStartupSnapshot(
      idbPayload,
      idbSnapshot,
      localStoragePayload,
      localStorageSnapshot,
    );

    const alternateSnapshot = this.pickAlternateStartupSnapshot(
      preferredSnapshot,
      idbPayload,
      idbSnapshot,
      localStoragePayload,
      localStorageSnapshot,
    );

    const selectedSnapshot = this.selectVisibleStartupSnapshot(
      preferredSnapshot,
      alternateSnapshot,
      startupOptions,
    );

    return this.buildSelectedStartupSnapshotResult(
      selectedSnapshot,
      resolvedOwnerUserId,
      localStoragePayload,
    );
  }

  /**
   * Fire-and-forget clear (production callers). The explicit outcome is available through
   * clearOfflineSnapshotAndWait.
   *
   * Semantics: the live generation is read, then ONE authority transaction re-verifies it and
   * commits a bound empty envelope at a fresh ordinal (previous candidate/receipt/journal retained
   * for export), publishing the mirror inside that same transaction. A save that lands in between
   * wins the CAS and its mirror is never touched. A legacy owner with no authority current gets
   * absence-proof + raw deletion in one transaction; an unreadable/unavailable authority keeps
   * every byte and reports deferred instead of pretending success.
   */
  clearOfflineSnapshot(ownerUserId?: string | null): void {
    void this.clearOfflineSnapshotAndWait(ownerUserId).catch((error) => {
      this.logger.warn('清除离线快照失败（IndexedDB）', error);
    });
  }

  /**
   * Explicit clear contract: the returned outcome says exactly what happened. A clear either
   * commits a new empty authority generation (mirror ordered inside the same transaction), proves
   * absence and removes legacy rows atomically, defers when the authority is unavailable, or yields
   * to a newer save. It never reports success it did not achieve.
   */
  async clearOfflineSnapshotAndWait(
    ownerUserId?: string | null,
  ): Promise<OfflineSnapshotClearOutcome> {
    const resolvedOwnerUserId = this.normalizeSnapshotOwnerUserId(
      ownerUserId ?? this.authService?.currentUserId(),
    );
    const outcome = await this.clearSnapshotFromIDB(resolvedOwnerUserId);
    if (outcome.status === 'cleared' || outcome.status === 'already-cleared') {
      this.logger.info('离线快照已清除', { ownerUserId: resolvedOwnerUserId, outcome: outcome.status });
    } else if (outcome.status === 'deferred') {
      this.logger.warn('清除离线快照已推迟（字节保留）', { ownerUserId: resolvedOwnerUserId, reason: outcome.reason });
    } else if (outcome.status === 'superseded') {
      this.logger.info('清除离线快照让位给较新的快照generation', { ownerUserId: resolvedOwnerUserId });
    }
    return outcome;
  }

  private prepareOfflineSnapshot(
    projects: Project[],
    ownerUserId?: string | null,
    localMutationIntent?: QueueBackupLocalMutationSnapshotMarker,
  ): PreparedOfflineSnapshotWrite {
    const checkpointAuthFence = localMutationIntent ? undefined : this.authService?.captureAuthIdentityFence?.();
    const cleanedProjects = projects.map(project => normalizeOfflineSnapshotProjectPure(project));
    const snapshotOwnerUserId = ownerUserId
      ?? this.authService?.currentUserId()
      ?? this.authService?.peekPersistedSessionIdentity?.()?.userId
      ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
    const savedAt = new Date().toISOString();
    const payload = JSON.stringify({
      projects: cleanedProjects,
      version: this.CACHE_VERSION,
      ownerUserId: snapshotOwnerUserId,
      savedAt,
      ...(localMutationIntent ? { localMutationIntent } : {}),
    });

    const sizeKB = Math.round(payload.length / 1024);
    this.logger.debug('离线快照大小', { sizeKB, projectCount: projects.length });

    if (sizeKB > 4096) {
      this.sentryLazyLoader.captureMessage('Offline snapshot exceeds 4MB', {
        level: 'warning',
        tags: { sizeKB: String(sizeKB), projectCount: String(projects.length) },
      });
    }

    return {
      ownerUserId: snapshotOwnerUserId,
      payload,
      savedAt,
      checkpointAuthFence,
      requestId: this.writeOrder.capture(snapshotOwnerUserId, payload, savedAt),
    };
  }

  private async persistPreparedOfflineSnapshot(
    snapshot: PreparedOfflineSnapshotWrite,
    options: PersistPreparedSnapshotOptions,
  ): Promise<void> {
    // A deferred retry reuses its exact pre-wait admission; only a brand-new attempt admits.
    if (options.admission !== undefined) snapshot.authorityReservation = options.admission;
    // Durable admission happens BEFORE any quiescence/lease wait so a retry reuses this exact
    // candidate+ordinal (design rule 2). The restore-stage caller passes restoreWriterContinuation,
    // whose continuation claim tolerates the await; plain fire-and-forget ordering does not wait.
    if (snapshot.authorityReservation === undefined) {
      snapshot.authorityReservation = options.plannedCandidateId === undefined
        ? await this.admitSnapshotAttempt(snapshot)
        : await this.admitPlannedSnapshotAttempt(snapshot, options.plannedCandidateId);
    }
    const admitted = snapshot.authorityReservation;
    const write = async () => {
      // An admitted attempt is ordered by the durable per-owner ordinal inside the IDB commit, so the
      // realm-local writeOrder map must not gate it; only the no-authority fallback serializes locally.
      return admitted !== null
        ? this.persistPreparedOfflineSnapshotUnlocked(
          { ...snapshot, authorityReservation: admitted },
          { requireIndexedDB: options.requireIndexedDB },
        )
        : this.writeOrder.run(snapshot.ownerUserId, snapshot.requestId,
          () => this.persistPreparedOfflineSnapshotUnlocked(
            { ...snapshot, authorityReservation: admitted },
            { requireIndexedDB: options.requireIndexedDB },
          ));
    };
    const persist = options.restoreWriterContinuation
      ? localBackupUiRestoreWriterQuiescence.runContinuationAsync(
        snapshot.ownerUserId,
        'offline-snapshot',
        write,
      )
      : localBackupUiRestoreWriterQuiescence.runAsync(
        snapshot.ownerUserId,
        'offline-snapshot',
        write,
      );
    try { await persist; }
    catch (error) {
      this.writeOrder.markFailure(snapshot.requestId, error instanceof OfflineSnapshotWriteDeferredError && error.reason !== 'owner-retired' ? 'superseded'
        : error instanceof LocalBackupUiRestoreWriterPausedError ? 'writer-paused' : 'write-failed');
      throw error;
    }
  }

  private async admitSnapshotAttempt(
    snapshot: PreparedOfflineSnapshotWrite,
  ): Promise<SnapshotAuthorityReservation | null> {
    const authority = this.getAdmissionAuthority();
    if (!authority) return null;
    try {
      const reservation = await authority.reserve({
        id: crypto.randomUUID(),
        ownerUserId: snapshot.ownerUserId,
        savedAt: snapshot.savedAt,
        payload: snapshot.payload,
      });
      this.admissionUnavailable = false;
      return { ownerUserId: reservation.ownerUserId, candidateId: reservation.candidateId, ordinal: reservation.ordinal };
    } catch (error) {
      // Distinguish a genuinely UNAVAILABLE store (open timeout/blocked/abort) from a business
      // rejection: when unavailable we must not later re-probe exportOwner (same dead DB, another
      // timeout) — there is simply no durable winner to protect.
      this.admissionUnavailable = error instanceof SnapshotAuthorityError
        && (error.code === 'schema-unavailable' || error.code === 'storage-failure');
      this.logger.warn('离线快照持久化准入失败（IndexedDB authority）', error);
      return this.admissionFailure();
    }
  }

  /** Explicit no-durable-authority Result (kept out of the catch body per no-restricted-syntax). */
  private admissionFailure(): null {
    return null;
  }

  private async admitPlannedSnapshotAttempt(
    snapshot: PreparedOfflineSnapshotWrite,
    plannedCandidateId: string,
  ): Promise<SnapshotAuthorityReservation | null> {
    const authority = this.getAdmissionAuthority();
    if (!authority) return null;
    try {
      const reservation = await authority.reserve({
        id: plannedCandidateId,
        ownerUserId: snapshot.ownerUserId,
        savedAt: snapshot.savedAt,
        payload: snapshot.payload,
      });
      this.admissionUnavailable = false;
      return { ownerUserId: reservation.ownerUserId, candidateId: reservation.candidateId, ordinal: reservation.ordinal };
    } catch (error) {
      this.admissionUnavailable = error instanceof SnapshotAuthorityError
        && (error.code === 'schema-unavailable' || error.code === 'storage-failure');
      this.logger.warn('离线快照计划候选准入失败（IndexedDB authority）', error);
      return this.admissionFailure();
    }
  }

  private getAdmissionAuthority(): SnapshotDurableAuthority | null {
    if (!this.admissionAuthorityReady) {
      this.admissionAuthorityReady = true;
      const factory = this.readIndexedDbFactory();
      if (factory) {
        try {
          const authorityOptions: SnapshotDurableAuthorityOptions = { indexedDB: factory };
          this.admissionAuthority = new SnapshotDurableAuthority(authorityOptions);
        } catch (error) {
          this.logger.warn('离线快照持久化 authority 初始化失败', error);
          this.admissionAuthority = null;
        }
      }
    }
    return this.admissionAuthority;
  }

  private readIndexedDbFactory(): IDBFactory | null {
    if (typeof indexedDB === 'undefined' || indexedDB === null) return null;
    return typeof indexedDB.open === 'function' ? (indexedDB as unknown as IDBFactory) : null;
  }

  private async persistPreparedOfflineSnapshotUnlocked(
    rawSnapshot: PreparedOfflineSnapshotWrite,
    options: { requireIndexedDB: boolean },
  ): Promise<void> {
    void options.requireIndexedDB;
    const { ownerUserId, payload, savedAt } = rawSnapshot;
    const checkpointCurrent = () => rawSnapshot.checkpointAuthFence === undefined
      || this.authService?.captureAuthIdentityFence?.() === rawSnapshot.checkpointAuthFence;
    const assertCheckpointCurrent = () => {
      if (!checkpointCurrent()) throw new OfflineSnapshotWriteDeferredError('owner-retired');
    };

    if (rawSnapshot.authorityReservation === undefined) rawSnapshot.authorityReservation = await this.admitSnapshotAttempt(rawSnapshot);
    assertCheckpointCurrent();
    const admission = rawSnapshot.authorityReservation;
    let indexedDbSaved = false;
    let mirrorStatus: 'mirrored' | 'mirror-unavailable' | 'skipped-newer-current' = 'mirror-unavailable';
    let storageError: unknown = null;
    if (admission) {
      try {
        // One readwrite commit (snapshot + receipt + current); a stale attempt never ACKs.
        if (rawSnapshot.localMutationAuthFence) {
          await this.saveSnapshotToIDB(payload, ownerUserId, admission, () => {
            try {
              this.assertLocalMutationAuthFence(rawSnapshot);
              return rawSnapshot.localMutationWriterCurrent?.() ?? true;
            } catch { return false; }
          }, rawSnapshot.expectedCurrent);
        } else if (rawSnapshot.checkpointAuthFence !== undefined) {
          await this.saveSnapshotToIDB(payload, ownerUserId, admission, checkpointCurrent);
        } else {
          await this.saveSnapshotToIDB(payload, ownerUserId, admission);
        }
        indexedDbSaved = true;
        mirrorStatus = await this.mirrorCommittedSnapshot(
          admission, () => checkpointCurrent() && (rawSnapshot.localMutationWriterCurrent?.() ?? true),
        );
      } catch (error) {
        assertCheckpointCurrent();
        // A superseded/older attempt must NEVER touch the localStorage mirror: the newer committed
        // realm owns it, and a late write here would clobber that newer image.
        if (error instanceof OfflineSnapshotWriteDeferredError && error.reason === 'superseded') throw error;
        // Otherwise preserve the raw bytes as an unrecovered LS image below (never a durable ACK).
        storageError = error;
        this.logger.warn('离线快照保存失败（IndexedDB）', error);
      }
    }

    if (indexedDbSaved) {
      assertCheckpointCurrent();
      // The durable receipt/candidate/current lineage verifies; the mirror was published only inside
      // the authoritative CAS transaction. No second, unprotected localStorage write may follow it.
      this.recordOfflineSnapshotWriteAudit(ownerUserId, savedAt, {
        localStorage: mirrorStatus === 'mirrored' ? 'saved' : 'failed',
        indexedDB: 'saved',
      });
      return;
    }

    // Mutation candidates are already durably reserved/exportable. Never overwrite the
    // current mirror with an uncommitted candidate after a failed/retired incarnation.
    if (rawSnapshot.localMutationAuthFence) {
      throw storageError instanceof Error ? storageError : new OfflineSnapshotWriteDeferredError('no-durable-authority');
    }

    // Admission unavailable == durable authority unavailable (single probe already failed). Preserve
    // an exportable/recoverable localStorage image but never report this as a durable ACK.
    if (!this.admissionUnavailable && await this.ownerHasDurableCandidate(ownerUserId, rawSnapshot)) {
      throw new OfflineSnapshotWriteDeferredError('superseded');
    }
    assertCheckpointCurrent();
    const localFallbackSaved = this.saveSnapshotToLocalStorage(payload, ownerUserId);
    if (localFallbackSaved) {
      this.recordOfflineSnapshotWriteAudit(ownerUserId, savedAt, {
        localStorage: 'saved',
        indexedDB: 'failed',
      });
    }
    throw storageError instanceof Error ? storageError : new OfflineSnapshotWriteDeferredError('no-durable-authority');
  }
  private async ownerHasDurableCandidate(
    ownerUserId: string,
    snapshot: PreparedOfflineSnapshotWrite,
  ): Promise<boolean> {
    const authority = this.getAdmissionAuthority();
    if (!authority) return false;
    try {
      const exported = await authority.exportOwner(ownerUserId);
      const current = exported.current;
      const admittedOrdinal = snapshot.authorityReservation?.ordinal;
      if (!current) return false;
      return admittedOrdinal === undefined || current.ordinal > admittedOrdinal;
    } catch {
      return false;
    }
  }
  private async mirrorCommittedSnapshot(
    admission: SnapshotAuthorityReservation,
    canPublish: () => boolean,
  ): Promise<'mirrored' | 'mirror-unavailable' | 'skipped-newer-current'> {
    const authority = this.getAdmissionAuthority();
    if (!authority) return 'mirror-unavailable';
    try {
      const result = await authority.mirrorCurrent(admission, (candidatePayload) =>
        canPublish() && this.saveSnapshotToLocalStorage(candidatePayload, admission.ownerUserId));
      return result.status;
    } catch (error) {
      this.logger.warn('离线快照 localStorage 镜像发布失败', error);
      return 'mirror-unavailable';
    }
  }
  private handleFireAndForgetSnapshotFailure(
    snapshot: PreparedOfflineSnapshotWrite,
    error: unknown,
  ): void {
    if (error instanceof OfflineSnapshotWriteDeferredError) return;
    if (error instanceof LocalBackupUiRestoreWriterPausedError
      || isWriterLeaseStorageFailure(error)
      || this.readQuiescenceSentinel(snapshot.ownerUserId).present) {
      this.deferOfflineSnapshotWrite(snapshot);
      return;
    }
    this.logger.warn('离线快照保存失败', error);
  }

  private deferOfflineSnapshotWrite(snapshot: PreparedOfflineSnapshotWrite): void {
    const ownerUserId = snapshot.ownerUserId;
    const current = this.deferredOfflineSnapshotWrites.get(ownerUserId);
    // A newer attempt that has NOT durably committed must never retire an older recoverable
    // deferred attempt (design rule 3). Keep the existing recoverable attempt; the newer one
    // still has its admitted candidate preserved in the durable authority journal for export.
    if (current && current.snapshot.authorityReservation?.candidateId
      !== snapshot.authorityReservation?.candidateId) {
      return;
    }

    this.deferredOfflineSnapshotWrites.set(ownerUserId, {
      snapshot,
      quiescenceStartedAt: this.readQuiescenceSentinel(ownerUserId).startedAt,
      retryDelayMs: OFFLINE_SNAPSHOT_RETRY_DELAY_MS,
    });
    this.scheduleDeferredOfflineSnapshotRetry(ownerUserId, OFFLINE_SNAPSHOT_RETRY_DELAY_MS);
  }

  private scheduleDeferredOfflineSnapshotRetry(ownerUserId: string, delayMs: number): void {
    if (this.deferredOfflineSnapshotRetryTimers.has(ownerUserId)) return;
    const timer = setTimeout(() => {
      this.deferredOfflineSnapshotRetryTimers.delete(ownerUserId);
      void this.retryDeferredOfflineSnapshot(ownerUserId);
    }, delayMs);
    this.deferredOfflineSnapshotRetryTimers.set(ownerUserId, timer);
  }

  private async retryDeferredOfflineSnapshot(ownerUserId: string): Promise<void> {
    const pending = this.deferredOfflineSnapshotWrites.get(ownerUserId);
    if (!pending) return;

    if (this.readQuiescenceSentinel(ownerUserId).present) {
      this.scheduleDeferredOfflineSnapshotRetry(ownerUserId, pending.retryDelayMs);
      return;
    }

    if (pending.quiescenceStartedAt !== null
      && await this.hasSnapshotPersistedSince(ownerUserId, pending.quiescenceStartedAt)) {
      if (this.deferredOfflineSnapshotWrites.get(ownerUserId) === pending) {
        this.deferredOfflineSnapshotWrites.delete(ownerUserId);
      }
      this.logger.debug('跳过已被恢复事务较新快照覆盖的延迟离线快照');
      return;
    }

    try {
      await this.persistPreparedOfflineSnapshot(pending.snapshot, { requireIndexedDB: false });
      if (this.deferredOfflineSnapshotWrites.get(ownerUserId) === pending) {
        this.deferredOfflineSnapshotWrites.delete(ownerUserId);
      }
    } catch (error) {
      if (error instanceof OfflineSnapshotWriteDeferredError) {
        if (this.deferredOfflineSnapshotWrites.get(ownerUserId) === pending) this.deferredOfflineSnapshotWrites.delete(ownerUserId);
        return;
      }
      if (error instanceof LocalBackupUiRestoreWriterPausedError) {
        const quiescence = this.readQuiescenceSentinel(ownerUserId);
        const retryDelayMs = OFFLINE_SNAPSHOT_RETRY_DELAY_MS;
        this.deferredOfflineSnapshotWrites.set(ownerUserId, {
          ...pending,
          quiescenceStartedAt: quiescence.startedAt ?? pending.quiescenceStartedAt,
          retryDelayMs,
        });
        this.scheduleDeferredOfflineSnapshotRetry(ownerUserId, retryDelayMs);
        return;
      }

      this.logger.warn('延迟离线快照保存失败，将保留请求并稍后重试', error);
      const retryDelayMs = Math.min(
        Math.max(pending.retryDelayMs * 2, OFFLINE_SNAPSHOT_RETRY_DELAY_MS),
        OFFLINE_SNAPSHOT_RETRY_MAX_DELAY_MS,
      );
      this.deferredOfflineSnapshotWrites.set(ownerUserId, { ...pending, retryDelayMs });
      this.scheduleDeferredOfflineSnapshotRetry(ownerUserId, retryDelayMs);
    }
  }

  private readQuiescenceSentinel(ownerUserId: string): { present: boolean; startedAt: number | null } {
    if (typeof localStorage === 'undefined') return { present: true, startedAt: null };
    let raw: string | null;
    try {
      raw = localStorage.getItem(getLocalBackupUiRestoreQuiescenceSentinelStorageKey(ownerUserId));
    } catch {
      return { present: true, startedAt: null };
    }
    if (raw === null) return { present: false, startedAt: null };
    try {
      const value = JSON.parse(raw) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { present: true, startedAt: null };
      }
      const record = value as Record<string, unknown>;
      if (record['ownerUserId'] !== ownerUserId || typeof record['createdAt'] !== 'string') {
        return { present: true, startedAt: null };
      }
      const startedAt = Date.parse(record['createdAt']);
      return { present: true, startedAt: Number.isFinite(startedAt) ? startedAt : null };
    } catch {
      return { present: true, startedAt: null };
    }
  }

  private async hasSnapshotPersistedSince(ownerUserId: string, timestamp: number): Promise<boolean> {
    const options: OfflineSnapshotLoadOptions = { allowOwnerHint: false, ownerUserId };
    const idbPromise = this.loadSnapshotFromIDB(options).catch(() => null);
    const localStoragePayload = this.loadSnapshotFromLocalStorageRaw(options);
    const payloads = await Promise.all([idbPromise, Promise.resolve(localStoragePayload)]);
    return payloads.some(payload => {
      if (payload === null) return false;
      const snapshot = this.parseSnapshotEnvelope(payload);
      if (!snapshot || snapshot.savedAt === null) return false;
      const snapshotOwner = snapshot.ownerUserId ?? (
        ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID ? AUTH_CONFIG.LOCAL_MODE_USER_ID : null
      );
      return snapshotOwner === ownerUserId && Date.parse(snapshot.savedAt) >= timestamp;
    });
  }

  private recordOfflineSnapshotWriteAudit(
    ownerUserId: string,
    savedAt: string,
    settlement: { localStorage: 'saved' | 'failed'; indexedDB: 'saved' | 'failed' },
  ): void {
    const normalizedOwnerUserId = this.normalizeSnapshotOwnerUserId(ownerUserId);
    try {
      this.dataSafetyWriteAudit.recordWrite({
        ownerUserId: normalizedOwnerUserId,
        operationId: createSyncOperationId(),
        sourceUserId: normalizedOwnerUserId,
        entityType: 'offline-snapshot',
        entityId: this.getOfflineSnapshotRecordId(normalizedOwnerUserId),
        operation: 'replace',
        localTimestamp: Date.parse(savedAt),
        updatedAtBaseline: null,
        beforeVersion: null,
        rpcResult: {
          status: 'applied',
          reason: 'offline-snapshot-settled',
          decision: 'local-offline-snapshot-replaced',
          entityId: this.getOfflineSnapshotRecordId(normalizedOwnerUserId),
          raw: { settlement },
        },
        enteredRetryQueue: false,
        retryCount: 0,
        lastSyncTimeBefore: null,
        lastSyncTimeAfter: null,
      });
    } catch (error) {
      this.logger.warn('离线快照 DataSafety 写入审计记录失败', error);
    }
  }

  private normalizeSnapshotOwnerUserId(ownerUserId?: string | null): string {
    return typeof ownerUserId === 'string' && ownerUserId.length > 0
      ? ownerUserId
      : AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  private getOfflineSnapshotStorageKey(ownerUserId: string = AUTH_CONFIG.LOCAL_MODE_USER_ID): string {
    return `${this.OFFLINE_CACHE_KEY}.${ownerUserId}`;
  }

  private getOfflineSnapshotRecordId(ownerUserId: string = AUTH_CONFIG.LOCAL_MODE_USER_ID): string {
    return `${this.LEGACY_OFFLINE_SNAPSHOT_RECORD_ID}:${ownerUserId}`;
  }

  private saveSnapshotToLocalStorage(payload: string, ownerUserId: string): boolean {
    if (typeof localStorage === 'undefined') return false;
    try {
      const normalizedOwnerUserId = this.normalizeSnapshotOwnerUserId(ownerUserId);
      localStorage.setItem(this.getOfflineSnapshotStorageKey(normalizedOwnerUserId), payload);
      if (normalizedOwnerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
        localStorage.removeItem(this.OFFLINE_CACHE_KEY);
      }
      return true;
    } catch (error) {
      this.logger.warn('离线快照保存失败（localStorage）', error);
      return false;
    }
  }

  private async saveSnapshotToIDB(
    payload: string,
    ownerUserId: string,
    admission?: SnapshotAuthorityReservation,
    canCommit?: () => boolean,
    expectedCurrent?: SnapshotRestoreExpectedCurrent | null,
  ): Promise<void> {
    const authority = admission ? this.getAdmissionAuthority() : null;
    if (admission && authority) {
      // One readwrite txn commits snapshot + receipt + current pointer; a stale attempt never ACKs.
      const result = canCommit
        ? await authority.commit(admission, { canCommit, expectedCurrent })
        : await authority.commit(admission);
      if (result.status === 'stale') throw new OfflineSnapshotWriteDeferredError('superseded');
      return;
    }
    const db = await this.openSnapshotDB();
    await this.runSnapshotWriteTransaction(db, store => {
      store.put({
        id: this.getOfflineSnapshotRecordId(this.normalizeSnapshotOwnerUserId(ownerUserId)),
        ownerUserId: this.normalizeSnapshotOwnerUserId(ownerUserId),
        data: payload,
      });
    });
  }

  private runSnapshotWriteTransaction(
    db: IDBDatabase,
    write: (store: IDBObjectStore) => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const close = (): void => {
        try {
          db.close();
        } catch {
          // A close failure must not replace the transaction outcome.
        }
      };
      const resolveOnce = (): void => {
        if (settled) return;
        settled = true;
        close();
        resolve();
      };
      const rejectOnce = (error: unknown): void => {
        if (settled) return;
        settled = true;
        close();
        reject(error);
      };

      let tx: IDBTransaction;
      try {
        tx = db.transaction('snapshots', 'readwrite');
      } catch (error) {
        rejectOnce(error);
        return;
      }

      tx.oncomplete = resolveOnce;
      tx.onerror = () => rejectOnce(
        tx.error ?? new DOMException('Offline snapshot transaction failed', 'UnknownError'),
      );
      tx.onabort = () => rejectOnce(
        tx.error ?? new DOMException('Offline snapshot transaction aborted', 'AbortError'),
      );

      try {
        write(tx.objectStore('snapshots'));
      } catch (error) {
        try {
          tx.abort();
        } catch {
          // The transaction may already be inactive; preserve the original error.
        }
        rejectOnce(error);
      }
    });
  }

  private async loadSnapshotFromIDB(options?: OfflineSnapshotLoadOptions): Promise<string | null> {
    const db = await this.openSnapshotDB();
    const ownerUserId = this.resolveSnapshotVisibleOwnerUserId(options);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('snapshots', 'readonly');
      const store = tx.objectStore('snapshots');
      const scopedReq = store.get(this.getOfflineSnapshotRecordId(ownerUserId));
      scopedReq.onsuccess = () => {
        const scopedPayload = scopedReq.result?.data ?? null;
        if (scopedPayload || ownerUserId !== AUTH_CONFIG.LOCAL_MODE_USER_ID) {
          db.close();
          resolve(scopedPayload);
          return;
        }

        const legacyReq = store.get(this.LEGACY_OFFLINE_SNAPSHOT_RECORD_ID);
        legacyReq.onsuccess = () => {
          db.close();
          resolve(legacyReq.result?.data ?? null);
        };
        legacyReq.onerror = () => {
          db.close();
          reject(legacyReq.error);
        };
      };
      scopedReq.onerror = () => {
        db.close();
        reject(scopedReq.error);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error ?? new DOMException('Offline snapshot read aborted', 'AbortError'));
      };
    });
  }

  private openSnapshotDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('nanoflow-offline-snapshots', 1);
      let settled = false;
      const timeoutId = setTimeout(() => {
        rejectOnce(new DOMException(
          'Offline snapshot IndexedDB open timed out',
          'TimeoutError',
        ));
      }, OFFLINE_SNAPSHOT_DB_OPEN_TIMEOUT_MS);
      const resolveOnce = (db: IDBDatabase): void => {
        if (settled) {
          try {
            db.close();
          } catch {
            // A timed-out or blocked request may still succeed later; close it.
          }
          return;
        }
        settled = true;
        clearTimeout(timeoutId);
        resolve(db);
      };
      const rejectOnce = (error: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        reject(error);
      };
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('snapshots')) {
          db.createObjectStore('snapshots', { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolveOnce(request.result);
      request.onerror = () => rejectOnce(
        request.error ?? new DOMException('Offline snapshot IndexedDB open failed', 'UnknownError'),
      );
      request.onblocked = () => rejectOnce(new DOMException(
        'Offline snapshot IndexedDB open blocked by another connection',
        'InvalidStateError',
      ));
    });
  }

  private async buildSelectedStartupSnapshotResult(
    selectedSnapshot: StartupSnapshotCandidate | null,
    resolvedOwnerUserId: string,
    localStoragePayload: string | null,
  ): Promise<StartupOfflineSnapshotLoadResult> {
    if (selectedSnapshot?.source === 'idb') {
      return this.buildStartupSnapshotResult('idb', selectedSnapshot.raw, selectedSnapshot.snapshot, false);
    }

    if (selectedSnapshot?.source === 'localStorage') {
      const migratedLegacy = await this.migrateLegacySnapshotToIDB(
        selectedSnapshot.raw,
        resolvedOwnerUserId,
      );
      return this.buildStartupSnapshotResult('localStorage', selectedSnapshot.raw, selectedSnapshot.snapshot, migratedLegacy);
    }

    return this.buildEmptyStartupSnapshotResult(localStoragePayload ? null : undefined);
  }

  private buildEmptyStartupSnapshotResult(ownerUserId?: string | null): StartupOfflineSnapshotLoadResult {
    const result: StartupOfflineSnapshotLoadResult = {
      source: 'none',
      projectCount: 0,
      bytes: 0,
      migratedLegacy: false,
      projects: [],
    };

    if (ownerUserId !== undefined) {
      result.ownerUserId = ownerUserId;
    }

    return result;
  }

  private loadSnapshotFromLocalStorageRaw(options?: OfflineSnapshotLoadOptions): string | null {
    if (typeof localStorage === 'undefined') return null;
    try {
      const ownerUserId = this.resolveSnapshotVisibleOwnerUserId(options);
      const scopedPayload = localStorage.getItem(this.getOfflineSnapshotStorageKey(ownerUserId));
      if (scopedPayload !== null) {
        return scopedPayload;
      }

      if (ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
        return localStorage.getItem(this.OFFLINE_CACHE_KEY);
      }

      return null;
    } catch (error) {
      this.logger.warn('离线快照加载失败（localStorage）', error);
      // eslint-disable-next-line no-restricted-syntax -- localStorage 访问异常时返回 null 触发上层降级
      return null;
    }
  }

  private loadOfflineSnapshotFromLocalStorage(options?: OfflineSnapshotLoadOptions): Project[] | null {
    const cached = this.loadSnapshotFromLocalStorageRaw(options);
    if (!cached) {
      return null;
    }

    const snapshot = this.parseSnapshotEnvelope(cached);
    if (!snapshot) {
      return null;
    }

    if (!this.isSnapshotVisibleToCurrentOwner(snapshot.ownerUserId, 'sync-load', options)) {
      return null;
    }

    return snapshot.projects;
  }

  private async loadCommittedAuthorityPayload(ownerUserId: string): Promise<AuthorityStartupRead> {
    const authority = this.getAdmissionAuthority();
    if (!authority) return { status: 'absent' };
    try {
      const committed = await authority.readCommittedCurrent(ownerUserId);
      return committed ? { status: 'committed', payload: committed.payload } : { status: 'absent' };
    } catch (error) {
      // Fail closed ONLY on a genuinely corrupt/mismatched lineage; retain raw rows for export
      // and never promote a legacy/newer-wall-clock mirror that bypassed the current receipt.
      // A merely UNAVAILABLE authority (schema-unavailable/storage-failure/timeout, e.g. IDB
      // disabled offline) is not corruption: keep legacy-only reads available.
      if (error instanceof SnapshotAuthorityError && error.code === 'corrupt-metadata') {
        this.logger.warn('离线快照权威断点损坏，启动加载 fail-closed', error);
        return { status: 'corrupt' };
      }
      this.logger.warn('离线快照权威不可用，回退 legacy 读取', error);
      return { status: 'absent' };
    }
  }

  private resolveSnapshotVisibleOwnerUserId(options?: OfflineSnapshotLoadOptions): string {
    if (typeof options?.ownerUserId === 'string' && options.ownerUserId.length > 0) {
      return options.ownerUserId;
    }

    const currentOwnerUserId = this.authService?.currentUserId();
    if (typeof currentOwnerUserId === 'string' && currentOwnerUserId.length > 0) {
      return currentOwnerUserId;
    }

    const persistedSessionUserId = this.authService?.peekPersistedSessionIdentity?.()?.userId ?? null;
    if (typeof persistedSessionUserId === 'string' && persistedSessionUserId.length > 0) {
      return persistedSessionUserId;
    }

    if (options?.allowOwnerHint) {
      const persistedOwnerHint = typeof this.authService?.peekPersistedOwnerHint === 'function'
        ? this.authService.peekPersistedOwnerHint()
        : null;
      if (typeof persistedOwnerHint === 'string' && persistedOwnerHint.length > 0) {
        return persistedOwnerHint;
      }
    }

    return AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  private isSnapshotVisibleToCurrentOwner(
    ownerUserId: string | null,
    stage: 'sync-load',
    options?: OfflineSnapshotLoadOptions,
  ): boolean {
    const currentOwnerUserId = this.resolveSnapshotVisibleOwnerUserId(options);

    if (!ownerUserId) {
      this.logger.warn('同步快照缺少 owner 元数据，已忽略本次读取', {
        stage,
        currentOwnerUserId,
      });
      return false;
    }

    if (ownerUserId !== currentOwnerUserId) {
      this.logger.warn('同步快照 owner 不匹配，已忽略本次读取', {
        stage,
        snapshotOwnerUserId: ownerUserId,
        currentOwnerUserId,
      });
      return false;
    }

    return true;
  }

  private parseSnapshotEnvelope(raw: string): ParsedOfflineSnapshotEnvelope | null {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.logger.warn('快照数据结构校验失败', { errors: ['snapshot envelope must be an object'] });
        return null;
      }

      const envelope = parsed as Record<string, unknown>;
      const validation = validateOfflineSnapshotProjects(envelope['projects']);
      if (!validation.valid) {
        this.logger.warn('快照数据结构校验失败', { errors: validation.errors });
        return null;
      }

      return {
        projects: validation.projects.map(project => normalizeOfflineSnapshotProjectPure(project)),
        ownerUserId: typeof envelope['ownerUserId'] === 'string' && envelope['ownerUserId'].trim().length > 0
          ? envelope['ownerUserId']
          : null,
        savedAt: typeof envelope['savedAt'] === 'string' && envelope['savedAt'].trim().length > 0
          ? envelope['savedAt']
          : null,
      };
    } catch (error) {
      this.logger.warn('快照数据解析失败', error);
    }
    return null;
  }

  private buildStartupSnapshotResult(
    source: StartupOfflineSnapshotSource,
    raw: string,
    snapshot: ParsedOfflineSnapshotEnvelope,
    migratedLegacy: boolean,
  ): StartupOfflineSnapshotLoadResult {
    return {
      source,
      projectCount: snapshot.projects.length,
      bytes: getSnapshotByteSizePure(raw),
      migratedLegacy,
      projects: snapshot.projects,
      ownerUserId: snapshot.ownerUserId,
    };
  }

  private getSnapshotSavedAtTimestamp(snapshot: ParsedOfflineSnapshotEnvelope | null): number {
    if (!snapshot?.savedAt) {
      return 0;
    }

    const timestamp = new Date(snapshot.savedAt).getTime();
    return Number.isNaN(timestamp) ? 0 : timestamp;
  }

  private hydrateParsedSnapshotOwner(snapshot: ParsedOfflineSnapshotEnvelope | null, resolvedOwnerUserId: string): void {
    if (snapshot && !snapshot.ownerUserId && resolvedOwnerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      snapshot.ownerUserId = resolvedOwnerUserId;
    }
  }

  private pickPreferredStartupSnapshot(
    idbRaw: string | null,
    idbSnapshot: ParsedOfflineSnapshotEnvelope | null,
    localStorageRaw: string | null,
    localStorageSnapshot: ParsedOfflineSnapshotEnvelope | null,
  ): StartupSnapshotCandidate | null {
    if (idbSnapshot && localStorageSnapshot && idbRaw && localStorageRaw) {
      const idbSavedAt = this.getSnapshotSavedAtTimestamp(idbSnapshot);
      const localStorageSavedAt = this.getSnapshotSavedAtTimestamp(localStorageSnapshot);

      if (localStorageSavedAt > idbSavedAt) {
        return {
          source: 'localStorage',
          raw: localStorageRaw,
          snapshot: localStorageSnapshot,
        };
      }

      return {
        source: 'idb',
        raw: idbRaw,
        snapshot: idbSnapshot,
      };
    }

    if (idbSnapshot && idbRaw) {
      return {
        source: 'idb',
        raw: idbRaw,
        snapshot: idbSnapshot,
      };
    }

    if (localStorageSnapshot && localStorageRaw) {
      return {
        source: 'localStorage',
        raw: localStorageRaw,
        snapshot: localStorageSnapshot,
      };
    }

    return null;
  }

  private pickAlternateStartupSnapshot(
    preferredSnapshot: StartupSnapshotCandidate | null,
    idbRaw: string | null,
    idbSnapshot: ParsedOfflineSnapshotEnvelope | null,
    localStorageRaw: string | null,
    localStorageSnapshot: ParsedOfflineSnapshotEnvelope | null,
  ): StartupSnapshotCandidate | null {
    if (!preferredSnapshot) {
      return null;
    }

    if (preferredSnapshot.source === 'idb' && localStorageRaw && localStorageSnapshot) {
      return {
        source: 'localStorage',
        raw: localStorageRaw,
        snapshot: localStorageSnapshot,
      };
    }

    if (preferredSnapshot.source === 'localStorage' && idbRaw && idbSnapshot) {
      return {
        source: 'idb',
        raw: idbRaw,
        snapshot: idbSnapshot,
      };
    }

    return null;
  }

  private selectVisibleStartupSnapshot(
    preferredSnapshot: StartupSnapshotCandidate | null,
    alternateSnapshot: StartupSnapshotCandidate | null,
    options?: OfflineSnapshotLoadOptions,
  ): StartupSnapshotCandidate | null {
    if (
      preferredSnapshot
      && this.isSnapshotVisibleToCurrentOwner(preferredSnapshot.snapshot.ownerUserId, 'sync-load', options)
    ) {
      return preferredSnapshot;
    }

    if (
      alternateSnapshot
      && this.isSnapshotVisibleToCurrentOwner(alternateSnapshot.snapshot.ownerUserId, 'sync-load', options)
    ) {
      return alternateSnapshot;
    }

    return null;
  }

  private async migrateLegacySnapshotToIDB(payload: string, ownerUserId: string): Promise<boolean> {
    // Bind admission to the legacy payload's OWN immutable owner/savedAt. Manufacturing a fresh
    // timestamp would fail payload binding and then silently raw-put past the authority, so a
    // valid legacy mirror would never gain a committed current. If the payload cannot be bound
    // (missing/foreign owner or savedAt), keep an explicit legacy read-only path; never a
    // manufactured binding and never a false authority current.
    const envelope = this.parseSnapshotEnvelope(payload);
    const legacyOwnerUserId = envelope?.ownerUserId
      ?? (ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID ? AUTH_CONFIG.LOCAL_MODE_USER_ID : null);
    if (!envelope || !envelope.savedAt || legacyOwnerUserId !== ownerUserId) {
      // Unversioned legacy payload: migrate the raw bytes for storage compatibility only. This is
      // NOT an authority commit and creates NO current/receipt, so no false authority is implied.
      try {
        await this.saveSnapshotToIDB(payload, ownerUserId);
        this.logger.debug('legacy 离线快照无 owner/savedAt，仅迁移原始字节（不建立 authority）');
        return true;
      } catch (error) {
        this.logger.warn('legacy 离线快照原始字节迁移失败', error);
        return false;
      }
    }
    try {
      const admission = await this.admitSnapshotAttempt({
        ownerUserId, payload, savedAt: envelope.savedAt, requestId: 0,
      });
      if (!admission) return false;
      await this.saveSnapshotToIDB(payload, ownerUserId, admission);
      return true;
    } catch (error) {
      this.logger.warn('legacy 离线快照迁移到 IndexedDB 失败', error);
      return false;
    }
  }

  private async clearSnapshotFromIDB(ownerUserId: string): Promise<OfflineSnapshotClearOutcome> {
    const normalizedOwner = this.normalizeSnapshotOwnerUserId(ownerUserId);
    if (!this.readIndexedDbFactory()) {
      // No IndexedDB at all: no durable authority can exist, so raw deletion is the only store.
      await this.clearLegacySnapshotRecord(normalizedOwner, this.legacyRecordsFor(normalizedOwner));
      return { status: 'legacy-cleared' };
    }
    const authority = this.getAdmissionAuthority();
    if (!authority) {
      // Authority is configured but unavailable: absence is NOT proven, so keep every byte.
      return { status: 'deferred', reason: 'authority-unavailable' };
    }
    const savedAt = new Date().toISOString();
    const clearedPayload = JSON.stringify({
      projects: [],
      version: this.CACHE_VERSION,
      ownerUserId: normalizedOwner,
      savedAt,
    });
    let current: readonly { candidateId: string; ordinal: number }[] | null;
    try {
      const live = await authority.readCommittedCurrent(normalizedOwner);
      current = live === null ? null : [{ candidateId: live.candidateId, ordinal: live.ordinal }];
    } catch (error) {
      // Corrupt/unreadable lineage: never raw-delete evidence to make startup look clean.
      this.logger.warn('清除离线快照拒绝：authority lineage 不可读，保留证据', error);
      return { status: 'deferred', reason: 'lineage-unreadable' };
    }
    let result: SnapshotClearCurrentResult;
    try {
      result = await authority.clearCommittedCurrent({
        ownerUserId: normalizedOwner,
        clearId: crypto.randomUUID(),
        savedAt,
        payload: clearedPayload,
        expectCurrent: current,
        legacyRecordIdsToDelete: this.legacyRecordsFor(normalizedOwner),
        publishSync: payload => this.saveSnapshotToLocalStorage(payload, normalizedOwner),
        publishAbsentSync: () => this.dropLocalStorageMirror(normalizedOwner),
      });
    } catch (error) {
      if (error instanceof SnapshotAuthorityError && error.code === 'restore-stale') {
        // A newer save (or concurrent clear) won the generation race: it must survive untouched.
        return { status: 'superseded' };
      }
      throw error;
    }
    if (result.status === 'nothing-to-clear') {
      // Absence proof, legacy deletion and the mirror removal happened in ONE transaction.
      return { status: 'legacy-cleared' };
    }
    if (!result.mirrorPublished) {
      // Authority committed but the mirror could not be written: authority wins; a stale mirror
      // cannot resurrect older bytes because startup prefers the committed current.
      this.logger.warn('清除离线快照镜像不可用（authority 已清除）', { ownerUserId: normalizedOwner });
    }
    // Legacy mirror rows were already deleted inside the committed clear transaction.
    this.recordOfflineSnapshotClearAudit(normalizedOwner, savedAt, result);
    return { status: result.status };
  }

  private legacyRecordsFor(ownerUserId: string): string[] {
    return ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID ? [this.LEGACY_OFFLINE_SNAPSHOT_RECORD_ID] : [];
  }

  private dropLocalStorageMirror(ownerUserId: string): boolean {
    if (typeof localStorage === 'undefined') return false;
    try {
      localStorage.removeItem(this.getOfflineSnapshotStorageKey(ownerUserId));
      if (ownerUserId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
        localStorage.removeItem(this.OFFLINE_CACHE_KEY);
      }
      return true;
    } catch (error) {
      this.logger.warn('清除离线快照镜像失败', error);
      return false;
    }
  }

  /** Raw-delete path used only when the caller has already proven no durable authority current. */
  private async clearLegacySnapshotRecord(ownerUserId: string, ids: readonly string[]): Promise<void> {
    const db = await this.openSnapshotDB();
    await this.runSnapshotWriteTransaction(db, store => {
      store.delete(this.getOfflineSnapshotRecordId(ownerUserId));
      for (const id of ids) store.delete(id);
    });
  }

  private recordOfflineSnapshotClearAudit(
    ownerUserId: string,
    savedAt: string,
    result: SnapshotClearCurrentResult,
  ): void {
    try {
      this.dataSafetyWriteAudit.recordWrite({
        ownerUserId,
        operationId: createSyncOperationId(),
        sourceUserId: ownerUserId,
        entityType: 'offline-snapshot',
        entityId: this.getOfflineSnapshotRecordId(ownerUserId),
        operation: 'replace',
        localTimestamp: Date.parse(savedAt),
        updatedAtBaseline: null,
        beforeVersion: null,
        rpcResult: {
          status: 'applied',
          reason: 'offline-snapshot-cleared',
          decision: 'local-offline-snapshot-cleared',
          entityId: this.getOfflineSnapshotRecordId(ownerUserId),
          raw: {
            clearance: result.status,
            clearedCandidateId: result.candidateId,
            clearedOrdinal: result.ordinal,
            previousCandidateId: result.previousCandidateId,
            previousOrdinal: result.previousOrdinal,
          },
        },
        enteredRetryQueue: false,
        retryCount: 0,
        lastSyncTimeBefore: null,
        lastSyncTimeAfter: null,
      });
    } catch (error) {
      this.logger.warn('离线快照清除 DataSafety 审计记录失败', error);
    }
  }
}

function isWriterLeaseStorageFailure(error: unknown): boolean {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    return error.name === 'QuotaExceededError' || error.name === 'SecurityError';
  }
  return error instanceof Error
    && error.message === 'local backup UI restore writer tracking requires localStorage';
}
