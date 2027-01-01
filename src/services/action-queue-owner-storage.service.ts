import { haveSameQueuedActionRestoreSnapshots } from './action-queue-restore.helpers';
/** Owner-scoped ActionQueue 持久化协作服务，负责存储隔离、legacy 隔离与旧 owner 队列收口。 */
import { Injectable, inject } from '@angular/core';
import { AUTH_CONFIG } from '../config/auth.config';
import { AuthService } from './auth.service';
import {
  QueueBackupService,
  type QueueBackupRestoreSnapshot,
  type QueueBackupStrictUpdateResult,
} from './queue-backup.service';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { trackLocalBackupUiRestoreWriterPromise } from './local-backup-ui-restore-writer-quiescence-tracker';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import { canonicalizePersistedValue, dedupeExactPersistedValues } from './action-queue-identity.helpers';
import { mergeFocusConflictArchiveProjection } from './focus-conflict-archive-projection.helpers';
import { removeObservedDeadLetters } from './action-queue-storage-dead-letter-transition.helpers';
import {
  getAccessibleLocalStorage,
  LOCAL_QUEUE_CONFIG,
  type QueueRetryError,
} from './action-queue-storage.helpers';
import type { ActionQueueOwnerStorageRuntime, QueueSnapshot } from './action-queue-owner-storage.types';
import {
  ActionQueueOwnerStorageLegacyQuarantine,
  LegacyQuarantineFailedError,
} from './action-queue-owner-storage-legacy-quarantine.helper';
import {
  shouldKeepAfterProjectDeleteSettlement,
} from './action-queue-owner-storage-failed-settlement.helpers';
import {
  extractRestorableDeadLetters,
  mergeRestoredDeadLetters,
  normalizeStoredDeadLetters,
} from './action-queue-owner-dead-letter-restore.helpers';
import {
  normalizeQueueForOutbox,
} from './action-queue-outbox-normalization.helpers';
import {
  loadPersistedQueueForOwner,
  loadQueueMutationBaseForOwner,
  persistQueueMutationForOwner,
  saveLocalQueueMirrorForOwner,
  saveQueueSnapshotForOwner,
  settleFailedOwnerAction,
  type ActionQueueOwnerSnapshotBaseline,
} from './action-queue-owner-storage-queue-persistence';
import {
  createActionQueueOwnerStorageStagingRuntime,
  loadCurrentQueueFromStorage as loadCurrentQueueFromStorageWithDeps,
  type ActionQueueOwnerStorageStageResult,
} from './action-queue-owner-storage-load.helpers';
import type { OwnerStorageRestoreOutcome } from './action-queue-restore-barrier.controller';
import {
  handleOwnerQueueLocalStorageWriteFailure,
  handleOwnerQueueQuotaExceeded,
} from './action-queue-owner-storage-write-failure.helpers';
import {
  clearLegacyGlobalStorageForLocalOwner,
  readOwnerDeadLetterSnapshotFromLocalStorage,
  readOwnerDeadLetterSnapshotStrictForEvidence,
  readOwnerQueueSnapshotFromLocalStorage,
  writeOwnerScopedLocalStorageValue,
} from './action-queue-owner-storage-local-helpers';

@Injectable({ providedIn: 'root' })
export class ActionQueueOwnerStorageService {
  private readonly logger = inject(LoggerService).category('ActionQueueOwnerStorage');
  private readonly toast = inject(ToastService);
  private readonly authService = inject(AuthService);
  private readonly queueBackup = inject(QueueBackupService);
  private readonly stagingRuntimes = new WeakSet<ActionQueueOwnerStorageRuntime>();
  /** Durable queue state from which the current runtime snapshot was derived. */
  private readonly snapshotOrigins = new WeakMap<ActionQueueOwnerStorageRuntime, { ownerUserId: string; baseline: ActionQueueOwnerSnapshotBaseline }>();
  private readonly ownerSnapshotOrigins = new Map<string, ActionQueueOwnerSnapshotBaseline>();
  private readonly legacyQuarantine = new ActionQueueOwnerStorageLegacyQuarantine({
    getCurrentOwnerUserId: () => this.getCurrentOwnerUserId(),
    getScopedStorageKey: (baseKey, ownerUserId) => this.getScopedStorageKey(baseKey, ownerUserId),
    readDeadLetterSnapshotFromLocalStorage: ownerUserId =>
      this.readDeadLetterSnapshotStrictForEvidence(ownerUserId),
    readScopedDeadLetterQueueFromStorage: () => this.readScopedDeadLetterQueueFromStorage(),
    saveDeadLetterSnapshotForOwner: (ownerUserId, queue) =>
      this.saveDeadLetterSnapshotForOwner(ownerUserId, queue),
    logger: this.logger,
    toast: this.toast,
  });
  private readonly queuePersistence = {
    queueBackup: this.queueBackup,
    logger: this.logger,
    getScopedStorageKey: (baseKey: string, ownerUserId: string) =>
      this.getScopedStorageKey(baseKey, ownerUserId),
    invalidateLocalQueueSnapshot: (ownerUserId: string) =>
      this.invalidateLocalQueueSnapshot(ownerUserId),
  };
  private readonly queueMutation = {
    ...this.queuePersistence,
    getCurrentOwnerUserId: () => this.getCurrentOwnerUserId(),
    persistQueueSnapshotForOwner: (
      ownerUserId: string,
      queue: QueuedAction[],
      runtime: ActionQueueOwnerStorageRuntime,
    ) => this.persistQueueSnapshotForOwner(ownerUserId, queue, runtime),
    readQueueSnapshotFromLocalStorage: (ownerUserId: string) =>
      this.readQueueSnapshotFromLocalStorage(ownerUserId),
    handleUnrecoverableCorruptQueueSnapshot: (
      ownerUserId: string,
      snapshot: QueueSnapshot,
      runtime: ActionQueueOwnerStorageRuntime,
    ) => this.handleUnrecoverableCorruptQueueSnapshot(ownerUserId, snapshot, runtime),
  };
  private readonly queueLoad = {
    readQueueSnapshotFromLocalStorage: (ownerUserId: string) =>
      this.readQueueSnapshotFromLocalStorage(ownerUserId),
    restoreQueueFromBackup: (
      ownerUserId: string,
      runtime: ActionQueueOwnerStorageRuntime,
    ) => this.restoreQueueFromBackup(ownerUserId, runtime),
    handleUnrecoverableCorruptQueueSnapshot: (
      ownerUserId: string,
      snapshot: QueueSnapshot,
      runtime: ActionQueueOwnerStorageRuntime,
    ) => this.handleUnrecoverableCorruptQueueSnapshot(ownerUserId, snapshot, runtime),
  };
  private readonly currentQueueLoad = {
    logger: this.logger,
    toast: this.toast,
    getCurrentOwnerUserId: () => this.getCurrentOwnerUserId(),
    getScopedStorageKey: (baseKey: string, ownerUserId: string) =>
      this.getScopedStorageKey(baseKey, ownerUserId),
    loadScopedOrLegacyStorage: (baseKey: string, runtime: ActionQueueOwnerStorageRuntime) =>
      this.loadScopedOrLegacyStorage(baseKey, runtime),
    restoreQueueSnapshotFromBackup: (
      ownerUserId: string,
      runtime: ActionQueueOwnerStorageRuntime,
    ) => this.restoreQueueSnapshotFromBackup(ownerUserId, runtime),
    rememberSnapshotOrigin: (ownerUserId: string, runtime: ActionQueueOwnerStorageRuntime, baseline: { recordFound: boolean; actions: QueuedAction[] }) =>
      this.rememberSnapshotOrigin(ownerUserId, runtime, baseline),
    handleUnrecoverableCorruptQueueSnapshot: (
      ownerUserId: string,
      snapshot: QueueSnapshot,
      runtime: ActionQueueOwnerStorageRuntime,
    ) => this.handleUnrecoverableCorruptQueueSnapshot(ownerUserId, snapshot, runtime),
  };
  private readonly writeFailureDeps = {
    queueBackup: {
      backupQueue: (queue: QueuedAction[], ownerUserId?: string) => {
        const owner = ownerUserId ?? this.getCurrentOwnerUserId();
        return this.trackBackup(owner, () => this.queueBackup.backupQueue(queue, owner));
      },
    },
    logger: this.logger,
    toast: this.toast,
    getCurrentOwnerUserId: () => this.getCurrentOwnerUserId(),
    invalidateLocalQueueSnapshot: (ownerUserId?: string) =>
      this.invalidateLocalQueueSnapshot(ownerUserId),
  };

  getCurrentOwnerUserId(): string {
    return this.authService.currentUserId() ?? AUTH_CONFIG.LOCAL_MODE_USER_ID;
  }

  private trackBackup<T>(ownerUserId: string, backup: () => Promise<T>): Promise<T> {
    if (!getAccessibleLocalStorage()) return backup();
    return trackLocalBackupUiRestoreWriterPromise(ownerUserId, 'action-queue',
      backup, { continuation: true });
  }

  getScopedStorageKey(baseKey: string, ownerUserId = this.getCurrentOwnerUserId()): string {
    return `${baseKey}.${ownerUserId}`;
  }

  invalidateLocalQueueSnapshot(ownerUserId = this.getCurrentOwnerUserId()): void {
    const storage = getAccessibleLocalStorage();
    if (!storage) return;

    try {
      storage.removeItem(this.getScopedStorageKey(LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY, ownerUserId));
    } catch (error) {
      this.logger.warn('清理失效的 localStorage 队列快照失败', { ownerUserId, error });
    }
  }

  async persistQueueSnapshotForOwner(
    ownerUserId: string,
    queue: QueuedAction[],
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<boolean> {
    try {
      const capturedQueue = structuredClone(queue);
      const saveResult = await saveQueueSnapshotForOwner(ownerUserId, capturedQueue, runtime, this.queuePersistence, { originBaseline: this.snapshotOriginFor(runtime) });
      if (saveResult.status === 'storage-failed') return false;
      const persistedQueue = saveResult.queue;
      if (ownerUserId === this.getCurrentOwnerUserId()
        && haveSameQueuedActionRestoreSnapshots(capturedQueue, runtime.pendingActions())
        && !haveSameQueuedActionRestoreSnapshots(capturedQueue, persistedQueue)) {
        runtime.setPendingActions(structuredClone(persistedQueue));
        runtime.setQueueSize(persistedQueue.length);
        runtime.syncSentryContext();
      }
      const snapshot = await this.restoreQueueSnapshotFromBackup(ownerUserId, runtime);
      if (!snapshot?.recordFound
        || !haveSameQueuedActionRestoreSnapshots(snapshot.actions, persistedQueue)) {
        if (ownerUserId === this.getCurrentOwnerUserId()) runtime.freezeQueueWrites('storage_failure');
        return false;
      }
      this.rememberSnapshotOrigin(ownerUserId, runtime, { recordFound: true, actions: snapshot.actions });
      if (ownerUserId === this.getCurrentOwnerUserId()
        && haveSameQueuedActionRestoreSnapshots(persistedQueue, runtime.pendingActions())) runtime.clearQueueFreeze();
      if (saveResult.status === 'protected') return false;
      return saveResult.status === 'committed';
    } catch (error) {
      if (ownerUserId === this.getCurrentOwnerUserId()) runtime.freezeQueueWrites('storage_failure');
      try {
        this.logger.warn('持久化 owner-scoped 队列快照失败', { ownerUserId, error });
      } catch {
        // Diagnostics must not turn a failed durable save into an unhandled rejection.
      }
      return false;
    }
  }

  private rememberSnapshotOrigin(ownerUserId: string, runtime: ActionQueueOwnerStorageRuntime, baseline: ActionQueueOwnerSnapshotBaseline): void {
    if (ownerUserId !== this.getCurrentOwnerUserId()) return;
    const captured = structuredClone(baseline);
    this.snapshotOrigins.set(runtime, { ownerUserId, baseline: structuredClone(captured) });
    if (!this.stagingRuntimes.has(runtime)) {
      this.ownerSnapshotOrigins.set(ownerUserId, structuredClone(captured));
    }
  }

  private snapshotOriginFor(runtime: ActionQueueOwnerStorageRuntime): ActionQueueOwnerSnapshotBaseline | undefined {
    const currentOwner = this.getCurrentOwnerUserId();
    const runtimeOrigin = this.snapshotOrigins.get(runtime);
    if (runtimeOrigin?.ownerUserId === currentOwner) return structuredClone(runtimeOrigin.baseline);
    const ownerBaseline = this.ownerSnapshotOrigins.get(currentOwner);
    return ownerBaseline ? structuredClone(ownerBaseline) : undefined;
  }

  adoptSnapshotOrigin(ownerUserId: string, baseline: { recordFound: boolean; actions: readonly QueuedAction[] } | undefined, runtime: ActionQueueOwnerStorageRuntime): void {
    if (!baseline) return;
    this.rememberSnapshotOrigin(ownerUserId, runtime, { recordFound: baseline.recordFound, actions: [...baseline.actions] });
  }

  clearSnapshotOriginForOwner(ownerUserId: string, runtime?: ActionQueueOwnerStorageRuntime): void {
    this.ownerSnapshotOrigins.delete(ownerUserId);
    const runtimeOrigin = runtime ? this.snapshotOrigins.get(runtime) : undefined;
    if (runtimeOrigin?.ownerUserId === ownerUserId && runtime) this.snapshotOrigins.delete(runtime);
  }

  refreshQueueMirrorForOwnerAfterRestore(
    ownerUserId: string,
    queue: QueuedAction[],
  ): boolean {
    if (ownerUserId !== this.getCurrentOwnerUserId()) return false;
    const storage = getAccessibleLocalStorage();
    if (!storage) return false;
    try {
      const normalizedQueue = normalizeQueueForOutbox(queue);
      writeOwnerScopedLocalStorageValue(
        LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY,
        ownerUserId,
        normalizedQueue,
        (baseKey, scopedOwnerUserId) => this.getScopedStorageKey(baseKey, scopedOwnerUserId),
      );
      const storageKey = this.getScopedStorageKey(LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY, ownerUserId);
      return storage.getItem(storageKey) === JSON.stringify(normalizedQueue);
    } catch (error) {
      try {
        this.logger.warn('恢复后刷新 owner-scoped 队列镜像失败', { ownerUserId, error });
      } catch {
        // Logging is best-effort; the restore journal owns recovery.
      }
      return false;
    }
  }

  async persistQueueMutationForOwner(
    ownerUserId: string,
    updater: (queue: QueuedAction[]) => QueuedAction[],
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<QueuedAction[] | null> {
    return persistQueueMutationForOwner(ownerUserId, updater, runtime, this.queueMutation);
  }

  async persistQueueMutationStrictlyForOwner(
    ownerUserId: string,
    updater: (queue: QueuedAction[]) => QueuedAction[],
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<QueueBackupStrictUpdateResult> {
    try {
      const result = await this.trackBackup(ownerUserId, () =>
        this.queueBackup.updateQueueStrictly(
          ownerUserId,
          queue => normalizeQueueForOutbox(updater(queue)),
        ));
      if (result.status === 'committed') {
        this.rememberSnapshotOrigin(ownerUserId, runtime, { recordFound: true, actions: result.queue });
        saveLocalQueueMirrorForOwner(ownerUserId, result.queue, runtime, this.queuePersistence);
      }
      return result;
    } catch (error) {
      this.logger.warn('IndexedDB owner-scoped strict mutation 失败', { ownerUserId, error });
      return { status: 'storage-failed' };
    }
  }

  async settleSuccessfulActionForOwner(
    ownerUserId: string,
    actionId: string,
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<boolean> {
    let settled = false;
    const updatedQueue = await this.persistQueueMutationForOwner(
      ownerUserId,
      queue => {
        const nextQueue = queue.filter(action => action.id !== actionId);
        settled = nextQueue.length !== queue.length;
        return nextQueue;
      },
      runtime,
    );

    if (updatedQueue === null) {
      if (!settled) {
        this.logger.debug('旧 owner 队列中未找到待收口的成功 action', { ownerUserId, actionId });
        return false;
      }
      throw new Error(`owner-scoped 成功 action 收口保存失败: ${ownerUserId}`);
    }

    if (!settled) {
      this.logger.debug('旧 owner 队列中未找到待收口的成功 action', { ownerUserId, actionId });
      return false;
    }

    return true;
  }

  loadQueueSnapshotForOwner(
    ownerUserId: string,
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<QueuedAction[]> {
    return loadPersistedQueueForOwner(ownerUserId, runtime, this.queueLoad);
  }

  async settleProjectDeleteSuccessForOwner(
    ownerUserId: string,
    projectId: string,
    actionId: string | undefined,
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<number> {
    let removedCount = 0;
    const updatedQueue = await this.persistQueueMutationForOwner(
      ownerUserId,
      queue => {
        const nextQueue = queue.filter(action =>
          shouldKeepAfterProjectDeleteSettlement(action, projectId, actionId)
        );
        removedCount = queue.length - nextQueue.length;
        return nextQueue;
      },
      runtime,
    );

    if (updatedQueue === null) {
      if (removedCount === 0) {
        this.logger.debug('旧 owner 队列中未找到待收口的项目删除关联 action', {
          ownerUserId,
          projectId,
          actionId,
        });
        return 0;
      }
      throw new Error(`owner-scoped 项目删除收口保存失败: ${ownerUserId}`);
    }

    if (removedCount === 0) {
      this.logger.debug('旧 owner 队列中未找到待收口的项目删除关联 action', {
        ownerUserId,
        projectId,
        actionId,
      });
      return 0;
    }

    return removedCount;
  }

  async settleFailedActionForOwner(
    ownerUserId: string,
    action: QueuedAction,
    error: string | QueueRetryError,
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<'retry' | 'dead-letter' | 'missing'> {
    return settleFailedOwnerAction(ownerUserId, action, error, runtime, {
      logger: this.logger,
      loadQueue: () => loadQueueMutationBaseForOwner(ownerUserId, runtime, this.queueLoad),
      persistQueueMutation: updater => this.persistQueueMutationForOwner(ownerUserId, updater, runtime),
      buildDeadLetterQueue: async (_actionId, item) => [item],
      saveDeadLetterQueue: queue => this.saveDeadLetterSnapshotDurablyForOwner(ownerUserId, queue),
    });
  }

  async appendActionForOwner(
    ownerUserId: string,
    action: QueuedAction,
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<void> {
    const updatedQueue = await this.persistQueueMutationForOwner(
      ownerUserId,
      queue => [
        ...queue.filter(existing => existing.id !== action.id),
        action,
      ],
      runtime,
    );
    if (updatedQueue === null) {
      throw new Error(`owner-scoped 队列追加失败: ${ownerUserId}`);
    }
  }

  clearLegacyGlobalStorageIfLocalOwner(baseKey: string): void {
    clearLegacyGlobalStorageForLocalOwner(this.getCurrentOwnerUserId(), baseKey);
  }

  loadScopedOrLegacyStorage(baseKey: string, runtime: ActionQueueOwnerStorageRuntime): string | null {
    const scopedKey = this.getScopedStorageKey(baseKey);
    const scopedValue = localStorage.getItem(scopedKey);
    if (scopedValue !== null) {
      return scopedValue;
    }

    const legacyValue = localStorage.getItem(baseKey);
    if (legacyValue === null) {
      return null;
    }
    if (this.stagingRuntimes.has(runtime)) return null;

    if (baseKey === LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY) {
      if (!this.legacyQuarantine.quarantineLegacyQueueStorageValue(legacyValue, baseKey, runtime)) {
        throw new LegacyQuarantineFailedError(baseKey, new Error('legacy queue quarantine failed'));
      }
      return null;
    }

    if (baseKey === LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY) {
      if (!this.legacyQuarantine.quarantineLegacyDeadLetterStorageValue(legacyValue, baseKey, runtime)) {
        throw new LegacyQuarantineFailedError(baseKey, new Error('legacy dead-letter quarantine failed'));
      }
      return null;
    }

    return null;
  }

  async restoreQueueFromBackup(
    ownerUserId: string,
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<QueuedAction[] | null> {
    const queue = await this.queueBackup.restoreQueue(ownerUserId, (legacyItems) => {
      if (this.stagingRuntimes.has(runtime)) return;
      if (!this.legacyQuarantine.quarantineLegacyQueueForReview(
        legacyItems.map((item) => item.action),
        'legacy-idb-backup',
        runtime,
      )) {
        throw new Error('legacy IndexedDB queue quarantine failed');
      }
    });
    return queue ? normalizeQueueForOutbox(queue) : null;
  }

  private async restoreQueueSnapshotFromBackup(ownerUserId: string, runtime: ActionQueueOwnerStorageRuntime): Promise<QueueBackupRestoreSnapshot | null> {
    const restoreSnapshot = this.queueBackup.restoreQueueSnapshot?.bind(this.queueBackup);
    if (!restoreSnapshot) {
      const actions = await this.restoreQueueFromBackup(ownerUserId, runtime);
      return actions === null ? null : { recordFound: true, actions, savedAt: null };
    }
    const snapshot = await restoreSnapshot(ownerUserId, legacyItems => {
      if (this.stagingRuntimes.has(runtime)) return;
      if (!this.legacyQuarantine.quarantineLegacyQueueForReview(
        legacyItems.map(item => item.action),
        'legacy-idb-backup',
        runtime,
      )) {
        throw new Error('legacy IndexedDB queue quarantine failed');
      }
    });
    return snapshot ? { ...snapshot, actions: normalizeQueueForOutbox(snapshot.actions) } : null;
  }

  backupQueue(queue: QueuedAction[], ownerUserId = this.getCurrentOwnerUserId()): Promise<boolean> {
    return this.queueBackup.backupQueue(queue, ownerUserId);
  }

  saveCurrentQueueToStorage(runtime: ActionQueueOwnerStorageRuntime): void | Promise<void> {
    try {
      const queue = structuredClone(runtime.pendingActions());
      const ownerUserId = this.getCurrentOwnerUserId();
      // IndexedDB is authoritative. Persist through the runtime-bound origin
      // baseline first; the persistence helper writes the localStorage mirror
      // only after the CAS transaction commits and readback confirms it. A
      // legacy test/host double without the CAS API retains the old mirror
      // ordering solely for compatibility; production always takes the CAS path.
      if (typeof this.queueBackup.backupQueueSnapshotIfCurrent !== 'function') {
        writeOwnerScopedLocalStorageValue(
          LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY,
          ownerUserId,
          queue,
          (baseKey, scopedOwnerUserId) => this.getScopedStorageKey(baseKey, scopedOwnerUserId),
        );
        return this.trackBackup(ownerUserId, () => this.verifyDurableQueueSnapshot(ownerUserId, queue))
          .then((durableSaved: boolean) => {
            if (!durableSaved) return;
            if (ownerUserId === this.getCurrentOwnerUserId()
              && haveSameQueuedActionRestoreSnapshots(queue, runtime.pendingActions())) runtime.clearQueueFreeze();
          });
      }
      return this.trackBackup(ownerUserId, () => this.persistQueueSnapshotForOwner(ownerUserId, queue, runtime))
        .then((durableSaved: boolean) => {
          if (!durableSaved) {
            this.logger.warn('owner-scoped 队列全量快照未提交，保留 durable 证据并等待安全重试', {
              ownerUserId,
            });
            return;
          }
          if (ownerUserId !== this.getCurrentOwnerUserId()
            || !haveSameQueuedActionRestoreSnapshots(queue, runtime.pendingActions())) return;
          runtime.clearQueueFreeze();
        })
        .catch((error: unknown) => {
          this.logger.warn('owner-scoped 队列已写入 localStorage，但 IndexedDB 备份校验失败，保持队列冻结', {
            ownerUserId,
            error,
          });
        });
    } catch (e: unknown) {
      const isQuotaError =
        (e instanceof DOMException && (e.name === 'QuotaExceededError' || e.code === 22)) ||
        (e instanceof Error && e.name === 'QuotaExceededError');

      if (isQuotaError) {
        return this.handleQueueQuotaExceeded(runtime);
      }

      this.logger.warn('Failed to save action queue to storage', e);
      return this.handleQueueLocalStorageWriteFailure(runtime, e);
    }
  }

  private async verifyDurableQueueSnapshot(ownerUserId: string, queue: QueuedAction[]): Promise<boolean> {
    if (!await this.queueBackup.backupQueue(queue, ownerUserId)) return false;
    // Legacy hosts/tests may expose backupQueue without durable readback. Keep
    // that compatibility path isolated; the real QueueBackupService always has
    // restoreQueueSnapshot and uses exact readback below.
    if (typeof this.queueBackup.restoreQueueSnapshot !== 'function') return true;
    if (ownerUserId !== this.getCurrentOwnerUserId()) return true;
    const snapshot = await this.queueBackup.restoreQueueSnapshot(ownerUserId);
    return snapshot?.recordFound === true
      && haveSameQueuedActionRestoreSnapshots(snapshot.actions, queue);
  }
  loadCurrentQueueFromStorage(
    restoreGeneration: number,
    restoreOwnerUserId: string,
    getCurrentRestoreGeneration: () => number,
    runtime: ActionQueueOwnerStorageRuntime,
  ): Promise<OwnerStorageRestoreOutcome> {
    return loadCurrentQueueFromStorageWithDeps(
      restoreGeneration,
      restoreOwnerUserId,
      getCurrentRestoreGeneration,
      runtime,
      this.currentQueueLoad,
    );
  }

  async stageCurrentOwnerStorage(
    restoreGeneration: number,
    restoreOwnerUserId: string,
    getCurrentRestoreGeneration: () => number,
  ): Promise<ActionQueueOwnerStorageStageResult> {
    const staging = createActionQueueOwnerStorageStagingRuntime();
    this.stagingRuntimes.add(staging.runtime);
    const queueOutcome = await this.loadCurrentQueueFromStorage(
      restoreGeneration,
      restoreOwnerUserId,
      getCurrentRestoreGeneration,
      staging.runtime,
    );
    if (queueOutcome !== 'ready') return { outcome: queueOutcome };
    const deadLetterOutcome = await this.loadCurrentDeadLettersFromStorage(
      restoreGeneration,
      restoreOwnerUserId,
      getCurrentRestoreGeneration,
      staging.runtime,
      false,
    );
    if (deadLetterOutcome !== 'ready') return { outcome: deadLetterOutcome };
    if (restoreGeneration !== getCurrentRestoreGeneration()
      || restoreOwnerUserId !== this.getCurrentOwnerUserId()) return { outcome: 'stale' };
    const state = staging.capture();
    const originBaseline = this.snapshotOriginFor(staging.runtime);
    return { outcome: 'ready', state: originBaseline ? { ...state, originBaseline } : state };
  }

  private handleUnrecoverableCorruptQueueSnapshot(
    ownerUserId: string,
    snapshot: QueueSnapshot,
    runtime: ActionQueueOwnerStorageRuntime,
  ): void {
    this.logger.warn(
      'owner-scoped 队列快照损坏且 IndexedDB 备份不可用，已冻结队列写入避免静默丢失',
      {
        ownerUserId,
        storageKey: snapshot.storageKey ?? this.getScopedStorageKey(LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY, ownerUserId),
        error: snapshot.error,
      },
    );
    runtime.freezeQueueWrites('corrupt_local_queue_snapshot');
    runtime.triggerStorageFailureEscapeMode();
  }

  saveCurrentDeadLettersToStorage(runtime: ActionQueueOwnerStorageRuntime): boolean {
    const ownerUserId = this.getCurrentOwnerUserId();
    const queue = dedupeExactPersistedValues(runtime.deadLetterQueue());
    if (queue.length !== runtime.deadLetterQueue().length) {
      runtime.setDeadLetterQueue(queue);
      runtime.setDeadLetterSize(queue.length);
    }
    if (!getAccessibleLocalStorage()) {
      this.backupDeadLetterSnapshotForOwner(ownerUserId, queue, 'localStorage-unavailable');
      return false;
    }

    try {
      const deadLetterStorageKey = this.getScopedStorageKey(LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY);
      localStorage.setItem(deadLetterStorageKey, JSON.stringify(queue));
      this.clearLegacyGlobalStorageIfLocalOwner(LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY);
      this.backupDeadLetterSnapshotForOwner(ownerUserId, queue, 'save-current');
      return true;
    } catch (e) {
      this.logger.warn('Failed to save dead letter queue to storage', { error: e });
      this.backupDeadLetterSnapshotForOwner(ownerUserId, queue, 'localStorage-write-failed');
      runtime.freezeQueueWrites('storage_failure');
      runtime.triggerStorageFailureEscapeMode();
      return false;
    }
  }

  async loadCurrentDeadLettersFromStorage(
    restoreGeneration: number, restoreOwnerUserId: string,
    getCurrentRestoreGeneration: () => number, runtime: ActionQueueOwnerStorageRuntime, persistRestoredSnapshot = true,
  ): Promise<OwnerStorageRestoreOutcome> {
    if (!getAccessibleLocalStorage()) return this.restoreDeadLetterBackup(runtime, restoreGeneration,
      restoreOwnerUserId, getCurrentRestoreGeneration, persistRestoredSnapshot);

    let saved: string | null;
    try {
      saved = this.loadScopedOrLegacyStorage(LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY, runtime);
    } catch (error) {
      if (error instanceof LegacyQuarantineFailedError) {
        this.logger.warn('legacy dead-letter quarantine failed; freezing writes and retaining raw storage', { error });
        runtime.freezeQueueWrites('storage_failure');
        runtime.triggerStorageFailureEscapeMode();
        return 'failed';
      }
      this.logger.warn('Failed to read dead letter queue storage; IndexedDB backup restore will still be attempted', { error });
      return this.restoreDeadLetterBackupIntoRuntime(
        restoreGeneration, restoreOwnerUserId, getCurrentRestoreGeneration, runtime, false,
        persistRestoredSnapshot,
      );
    }
    if (saved === null) return this.restoreDeadLetterBackup(runtime, restoreGeneration,
      restoreOwnerUserId, getCurrentRestoreGeneration, persistRestoredSnapshot);

    let queue: DeadLetterItem[];
    try {
      const parsed = JSON.parse(saved) as unknown;
      if (!Array.isArray(parsed)) throw new Error('dead letter queue snapshot is not an array');
      queue = parsed as DeadLetterItem[];
    } catch (error) {
      this.logger.warn('Failed to parse dead letter queue from storage; IndexedDB backup restore will still be attempted', { error });
      return this.restoreDeadLetterBackupIntoRuntime(
        restoreGeneration, restoreOwnerUserId, getCurrentRestoreGeneration, runtime, true,
        persistRestoredSnapshot,
      );
    }
    const localOutcome = !this.hasArchivedFocusConflictFilter()
      ? this.publishLoadedDeadLetters(queue, runtime, persistRestoredSnapshot)
      : await this.loadAndPublishArchivedDeadLetters(
          queue, restoreOwnerUserId, restoreGeneration, getCurrentRestoreGeneration,
          runtime, persistRestoredSnapshot,
        );
    if (localOutcome !== 'ready') return localOutcome;
    return this.mergeDeadLetterBackupIntoRuntime(
      restoreGeneration, restoreOwnerUserId, getCurrentRestoreGeneration, runtime,
      persistRestoredSnapshot,
    );
  }

  private restoreDeadLetterBackup(
    runtime: ActionQueueOwnerStorageRuntime,
    restoreGeneration: number,
    restoreOwnerUserId: string,
    getCurrentRestoreGeneration: () => number,
    persistRestoredSnapshot: boolean,
  ): Promise<OwnerStorageRestoreOutcome> {
    return this.restoreDeadLetterBackupIntoRuntime(
      restoreGeneration, restoreOwnerUserId, getCurrentRestoreGeneration, runtime, false,
      persistRestoredSnapshot,
    );
  }

  private hasArchivedFocusConflictFilter(): boolean {
    return typeof (this.queueBackup as QueueBackupService & {
      filterArchivedFocusConflictDeadLetters?: unknown;
    }).filterArchivedFocusConflictDeadLetters === 'function';
  }

  private async filterArchivedFocusConflictDeadLetters(
    ownerUserId: string,
    items: DeadLetterItem[],
    requireEvidence = false,
  ): Promise<DeadLetterItem[]> {
    const filter = (this.queueBackup as QueueBackupService & {
      filterArchivedFocusConflictDeadLetters?: (owner: string, values: DeadLetterItem[]) => Promise<DeadLetterItem[] | null>;
    }).filterArchivedFocusConflictDeadLetters;
    if (typeof filter !== 'function') return items;
    const visible = await filter.call(this.queueBackup, ownerUserId, items);
    if (visible === null && requireEvidence) throw new Error('Dead-letter projection is unverified');
    return visible ?? items;
  }

  private async loadAndPublishArchivedDeadLetters(
    queue: DeadLetterItem[], ownerUserId: string, restoreGeneration: number,
    getCurrentRestoreGeneration: () => number, runtime: ActionQueueOwnerStorageRuntime,
    persistRestoredSnapshot: boolean,
  ): Promise<OwnerStorageRestoreOutcome> {
    try {
      const filtered = await this.filterArchivedFocusConflictDeadLetters(ownerUserId, queue);
      if (!this.isDeadLetterRestoreCurrent(ownerUserId, restoreGeneration, getCurrentRestoreGeneration)) return 'stale';
      return this.publishLoadedDeadLetters(filtered, runtime, persistRestoredSnapshot);
    } catch (error) {
      if (!this.isDeadLetterRestoreCurrent(ownerUserId, restoreGeneration, getCurrentRestoreGeneration)) return 'stale';
      this.logger.warn('读取 Focus 冲突归档失败，保留原始本地死信', { error });
      return this.publishLoadedDeadLetters(queue, runtime, persistRestoredSnapshot);
    }
  }

  private isDeadLetterRestoreCurrent(
    ownerUserId: string, restoreGeneration: number, getCurrentRestoreGeneration: () => number,
  ): boolean {
    return restoreGeneration === getCurrentRestoreGeneration()
      && ownerUserId === this.getCurrentOwnerUserId();
  }

  private publishLoadedDeadLetters(
    queue: DeadLetterItem[],
    runtime: ActionQueueOwnerStorageRuntime,
    persistRestoredSnapshot: boolean,
  ): OwnerStorageRestoreOutcome {
    // §5.6：死信是失败写入的最后一份副本，必须随时可导出/可重放。
    const normalized = normalizeStoredDeadLetters(queue);
    runtime.setDeadLetterQueue(normalized.queue);
    runtime.setDeadLetterSize(normalized.queue.length);
    runtime.syncSentryContext();
    if ((normalized.repairedCount > 0 || normalized.dedupedCount > 0) && persistRestoredSnapshot) {
      this.saveCurrentDeadLettersToStorage(runtime);
      if (normalized.repairedCount > 0) {
        this.logger.warn(`修复了 ${normalized.repairedCount} 个死信条目的非法 failedAt 时间戳`);
      }
      if (normalized.dedupedCount > 0) {
        this.logger.info(`合并了 ${normalized.dedupedCount} 个完全相同的死信副本`);
      }
    }
    if (normalized.agedCount > 0) {
      this.logger.info(`${normalized.agedCount} 个死信条目已超过 24 小时未处理，仍保留供导出/重试/放弃`);
    }
    return 'ready';
  }

  /**
   * A valid localStorage dead-letter mirror is not proof that the durable backup
   * has no additional evidence from another tab or an interrupted write. Merge
   * durable-only entries into the live view without replacing the local queue;
   * a backup read failure leaves the valid local view intact for fail-closed
   * reload verification to handle.
   */
  private async mergeDeadLetterBackupIntoRuntime(
    restoreGeneration: number, ownerUserId: string,
    getCurrentRestoreGeneration: () => number, runtime: ActionQueueOwnerStorageRuntime,
    persistRestoredSnapshot: boolean,
  ): Promise<OwnerStorageRestoreOutcome> {
    try {
      const backupDeadLetters = await this.queueBackup.restoreDeadLetters(ownerUserId);
      if (!this.isDeadLetterRestoreCurrent(ownerUserId, restoreGeneration, getCurrentRestoreGeneration)) return 'stale';
      if (!backupDeadLetters) return 'ready';
      const restored = extractRestorableDeadLetters(backupDeadLetters, ownerUserId,
        item => this.resolveDeadLetterOwnerUserId(item));
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const mirror = this.readDeadLetterSnapshotStrictForEvidence(ownerUserId);
        const mirrorSignature = canonicalizePersistedValue(mirror);
        const current = runtime.deadLetterQueue();
        const currentSignature = canonicalizePersistedValue(current);
        const visible = await this.filterArchivedFocusConflictDeadLetters(ownerUserId,
          mergeFocusConflictArchiveProjection([...current, ...mirror], restored), true);
        if (!this.isDeadLetterRestoreCurrent(ownerUserId, restoreGeneration, getCurrentRestoreGeneration)) {
          return 'stale';
        }
        if (canonicalizePersistedValue(this.readDeadLetterSnapshotStrictForEvidence(ownerUserId)) !== mirrorSignature
          || canonicalizePersistedValue(runtime.deadLetterQueue()) !== currentSignature) continue;
        if (persistRestoredSnapshot && canonicalizePersistedValue(visible) !== mirrorSignature
          && !this.saveDeadLetterSnapshotForOwner(ownerUserId, visible)) {
          runtime.freezeQueueWrites('storage_failure');
          runtime.triggerStorageFailureEscapeMode();
        }
        this.publishLoadedDeadLetters(visible, runtime, false);
        return 'ready';
      }
      return 'stale';
    } catch (error) {
      if (!this.isDeadLetterRestoreCurrent(ownerUserId, restoreGeneration, getCurrentRestoreGeneration)) {
        return 'stale';
      }
      this.logger.warn('IndexedDB 死信队列备份合并失败，保留当前本地死信视图', { ownerUserId, error });
      return 'ready';
    }
  }

  private async restoreDeadLetterBackupIntoRuntime(
    restoreGeneration: number, ownerUserId: string,
    getCurrentRestoreGeneration: () => number, runtime: ActionQueueOwnerStorageRuntime,
    localSnapshotCorrupt: boolean,
    persistRestoredSnapshot: boolean,
  ): Promise<OwnerStorageRestoreOutcome> {
    try {
      const backupDeadLetters = await this.queueBackup.restoreDeadLetters(ownerUserId);
      const filteredDeadLetters = backupDeadLetters === null
        ? null
        : await this.filterArchivedFocusConflictDeadLetters(ownerUserId, backupDeadLetters);
      // Archive read failure is fail-open for source preservation: retain the raw backup,
      // but never silently discard entries when archive state is unavailable.
      const visibleDeadLetters = filteredDeadLetters ?? backupDeadLetters;

      if (ownerUserId !== this.getCurrentOwnerUserId()) {
        if (visibleDeadLetters && visibleDeadLetters.length > 0) {
          this.restoreDeadLettersFromBackupItems(
            ownerUserId, visibleDeadLetters, runtime, persistRestoredSnapshot,
          );
        }
        return 'stale';
      }
      if (restoreGeneration !== getCurrentRestoreGeneration()) return 'stale';
      if (!visibleDeadLetters || visibleDeadLetters.length === 0) {
        if (localSnapshotCorrupt) {
          runtime.freezeQueueWrites('storage_failure');
          runtime.triggerStorageFailureEscapeMode();
          return 'failed';
        }
        return 'ready';
      }
      const restored = extractRestorableDeadLetters(visibleDeadLetters, ownerUserId,
        item => this.resolveDeadLetterOwnerUserId(item));
      const visible = mergeFocusConflictArchiveProjection(runtime.deadLetterQueue(), restored);
      if (restored.length === 0) return 'ready';
      if (persistRestoredSnapshot && !this.saveDeadLetterSnapshotForOwner(ownerUserId, visible)) {
        runtime.freezeQueueWrites('storage_failure');
        runtime.triggerStorageFailureEscapeMode();
      } else {
        runtime.clearQueueFreeze();
      }
      this.publishLoadedDeadLetters(visible, runtime, false);
      return 'ready';
    } catch (error: unknown) {
      if (restoreGeneration !== getCurrentRestoreGeneration()
        || ownerUserId !== this.getCurrentOwnerUserId()) return 'stale';
      this.logger.warn('IndexedDB 死信队列备份恢复失败，保留当前死信队列视图', {
        ownerUserId,
        error,
      });
      runtime.freezeQueueWrites('storage_failure');
      runtime.triggerStorageFailureEscapeMode();
      return 'failed';
    }
  }

  restoreDeadLettersFromBackupItems(
    ownerUserId: string,
    items: unknown[],
    runtime: ActionQueueOwnerStorageRuntime,
    persistSnapshot = true,
  ): number {
    const backupDeadLetters = extractRestorableDeadLetters(
      items,
      ownerUserId,
      item => this.resolveDeadLetterOwnerUserId(item),
    );
    if (backupDeadLetters.length === 0) {
      return 0;
    }

    const existingDeadLetters = ownerUserId === this.getCurrentOwnerUserId()
      ? [
          ...this.readDeadLetterSnapshotFromLocalStorage(ownerUserId),
          ...runtime.deadLetterQueue(),
        ]
      : this.readDeadLetterSnapshotFromLocalStorage(ownerUserId);
    const mergeResult = mergeRestoredDeadLetters(existingDeadLetters, backupDeadLetters);
    if (mergeResult.restoredCount === 0) {
      return 0;
    }

    if (persistSnapshot && !this.saveDeadLetterSnapshotForOwner(ownerUserId, mergeResult.queue)) {
      runtime.freezeQueueWrites('storage_failure');
      runtime.triggerStorageFailureEscapeMode();
      return 0;
    }

    if (ownerUserId === this.getCurrentOwnerUserId()) {
      runtime.setDeadLetterQueue(mergeResult.queue);
      runtime.setDeadLetterSize(mergeResult.queue.length);
      runtime.syncSentryContext();
    }

    return mergeResult.restoredCount;
  }

  private handleQueueQuotaExceeded(runtime: ActionQueueOwnerStorageRuntime): Promise<void> {
    return handleOwnerQueueQuotaExceeded(runtime, this.writeFailureDeps);
  }

  private handleQueueLocalStorageWriteFailure(
    runtime: ActionQueueOwnerStorageRuntime,
    error: unknown,
  ): Promise<void> {
    return handleOwnerQueueLocalStorageWriteFailure(runtime, error, this.writeFailureDeps);
  }

  private readQueueSnapshotFromLocalStorage(ownerUserId: string): QueueSnapshot {
    return readOwnerQueueSnapshotFromLocalStorage({
      ownerUserId,
      getScopedStorageKey: (baseKey, scopedOwnerUserId) =>
        this.getScopedStorageKey(baseKey, scopedOwnerUserId),
      logger: this.logger,
    });
  }

  private readDeadLetterSnapshotFromLocalStorage(ownerUserId: string): DeadLetterItem[] {
    return readOwnerDeadLetterSnapshotFromLocalStorage({
      ownerUserId,
      getScopedStorageKey: (baseKey, scopedOwnerUserId) =>
        this.getScopedStorageKey(baseKey, scopedOwnerUserId),
      logger: this.logger,
    });
  }

  private readDeadLetterSnapshotStrictForEvidence(ownerUserId: string): DeadLetterItem[] {
    return readOwnerDeadLetterSnapshotStrictForEvidence({
      ownerUserId,
      getScopedStorageKey: (baseKey, scopedOwnerUserId) =>
        this.getScopedStorageKey(baseKey, scopedOwnerUserId),
      logger: this.logger,
    });
  }

  private resolveDeadLetterOwnerUserId(item: DeadLetterItem): string {
    const payload = item.action.payload as unknown;
    const sourceUserId = payload && typeof payload === 'object' && 'sourceUserId' in payload
      && typeof payload.sourceUserId === 'string'
      ? payload.sourceUserId
      : undefined;
    return sourceUserId ?? this.getCurrentOwnerUserId();
  }

  private async saveDeadLetterSnapshotDurablyForOwner(ownerUserId: string, queue: DeadLetterItem[]): Promise<boolean> {
    return (await this.appendDeadLetterRecoveryForOwner(ownerUserId, queue)) !== null;
  }

  async appendDeadLetterRecoveryForOwner(ownerUserId: string, queue: DeadLetterItem[]): Promise<DeadLetterItem[] | null> {
    try {
      const committed = await this.trackBackup(ownerUserId,
        () => this.queueBackup.appendDeadLettersStrictly(
          dedupeExactPersistedValues(queue),
          ownerUserId,
          dedupeExactPersistedValues(this.readDeadLetterSnapshotFromLocalStorage(ownerUserId)),
        ));
      if (committed === null) return null;
      // Publish the local mirror only after the recovery record is durable.
      if (typeof localStorage !== 'undefined') {
        writeOwnerScopedLocalStorageValue(LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY,
          ownerUserId, mergeFocusConflictArchiveProjection([], committed), (key, owner) => this.getScopedStorageKey(key, owner));
      }
      return committed;
    } catch (error) {
      this.logger.warn('持久化 owner-scoped dead-letter 失败，保留原操作', { ownerUserId, error });
    }
    return null;
  }

  async removeDeadLettersExactlyForOwner(ownerUserId: string, observed: DeadLetterItem[]): Promise<DeadLetterItem[] | null> {
    try {
      const committed = await this.trackBackup(ownerUserId,
        () => this.queueBackup.removeDeadLettersExactly(observed, ownerUserId));
      if (committed === null) return null;
      try {
        if (typeof localStorage !== 'undefined') {
          // The shared mirror can contain newer or mirror-only failures. Apply only the proven removal.
          const mirror = this.readDeadLetterSnapshotStrictForEvidence(ownerUserId);
          writeOwnerScopedLocalStorageValue(LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY,
            ownerUserId, removeObservedDeadLetters(mirror, observed, ownerUserId),
            (key, owner) => this.getScopedStorageKey(key, owner));
        }
      } catch (error) {
        this.logger.warn('死信已持久移除，本地镜像更新失败', { ownerUserId, error });
      }
      return committed;
    } catch (error) {
      this.logger.warn('精确移除 owner-scoped dead-letter 失败，保留原操作', { ownerUserId, error });
    }
    return null;
  }
  private saveDeadLetterSnapshotForOwner(ownerUserId: string, queue: DeadLetterItem[]): boolean {
    if (!getAccessibleLocalStorage()) return false;
    const dedupedQueue = dedupeExactPersistedValues(queue);

    try {
      writeOwnerScopedLocalStorageValue(
        LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY,
        ownerUserId,
        dedupedQueue,
        (baseKey, scopedOwnerUserId) => this.getScopedStorageKey(baseKey, scopedOwnerUserId),
      );
      this.backupDeadLetterSnapshotForOwner(ownerUserId, dedupedQueue, 'save-snapshot');
      return true;
    } catch (error) {
      this.logger.warn('保存 owner-scoped dead-letter 快照失败', { ownerUserId, error });
      this.backupDeadLetterSnapshotForOwner(ownerUserId, dedupedQueue, 'localStorage-snapshot-failed');
      return false;
    }
  }

  private backupDeadLetterSnapshotForOwner(
    ownerUserId: string,
    queue: DeadLetterItem[],
    reason: string,
  ): void {
    const dedupedQueue = dedupeExactPersistedValues(queue);
    const pending = this.trackBackup(ownerUserId,
      () => this.queueBackup.backupDeadLetters(dedupedQueue, ownerUserId));
    void pending.then(success => {
      if (!success) {
        this.logger.warn('IndexedDB dead-letter 备份失败', {
          ownerUserId,
          reason,
          count: dedupedQueue.length,
        });
      }
    }).catch((error: unknown) => {
      this.logger.warn('IndexedDB dead-letter 备份异常', {
        ownerUserId,
        reason,
        error,
      });
    });
  }

  private readScopedDeadLetterQueueFromStorage(): DeadLetterItem[] {
    return this.readDeadLetterSnapshotFromLocalStorage(this.getCurrentOwnerUserId());
  }

}
