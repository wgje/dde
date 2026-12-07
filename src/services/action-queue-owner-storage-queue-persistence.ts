import {
  buildFailedOwnerDeadLetterReason,
  getAccessibleLocalStorage,
  LOCAL_QUEUE_CONFIG,
  type QueueRetryError,
} from './action-queue-storage.helpers';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import type { CategoryLogger } from './logger.service';
import {
  haveExactQueuedActionSnapshotState,
  preserveQueueBackupWithoutWrite,
  type QueueBackupProtectedHandoffReason,
  type QueueBackupService,
  type QueueBackupSnapshotCommitResult,
  type QueueBackupStrictUpdateResult,
  type QueueBackupUpdateContext,
} from './queue-backup.service';
import type { ActionQueueOwnerStorageRuntime, QueueSnapshot } from './action-queue-owner-storage.types';
import { rebaseQueueSnapshotAgainstDurable } from './action-queue-snapshot-rebase.helpers';
import {
  mergeLoadedQueuedActionsWithBackup,
} from './action-queue-restore.helpers';
import { resolveAtomicMutationBaseQueue } from './action-queue-owner-storage-mutation-base.helper';
import { normalizeQueueForOutbox } from './action-queue-outbox-normalization.helpers';
import {
  type ActionQueueOwnerScopedStorageKeyResolver,
  writeOwnerScopedLocalStorageValue,
} from './action-queue-owner-storage-local-helpers';
import { filterLocallyRemovedQueuedActions } from './action-queue-owner-storage-removal-journal';
import {
  authorizeDeadLetterHandoffDurably,
  ProtectedQueueMutationError,
} from './action-queue-held-action.controller';
import {
  buildFailedActionRetryQueue,
  createFailedActionSettlement,
  type FailedActionSettlement,
} from './action-queue-owner-storage-failed-settlement.helpers';
import { canonicalizePersistedValue, hasExactActionIdentity } from './action-queue-identity.helpers';

export interface ActionQueueOwnerSnapshotBaseline {
  recordFound: boolean;
  actions: QueuedAction[];
}

export interface ActionQueueOwnerQueuePersistenceDeps {
  queueBackup: Pick<QueueBackupService, 'backupQueue' | 'backupQueueSnapshotIfCurrent' | 'restoreQueueSnapshot' | 'updateQueueStrictly'>;
  logger: CategoryLogger;
  getScopedStorageKey: ActionQueueOwnerScopedStorageKeyResolver;
  invalidateLocalQueueSnapshot: (ownerUserId: string) => void;
}

export interface ActionQueueOwnerQueueLoadDeps {
  readQueueSnapshotFromLocalStorage: (ownerUserId: string) => QueueSnapshot;
  restoreQueueFromBackup: (
    ownerUserId: string,
    runtime: ActionQueueOwnerStorageRuntime,
  ) => Promise<QueuedAction[] | null>;
  handleUnrecoverableCorruptQueueSnapshot: (
    ownerUserId: string,
    snapshot: QueueSnapshot,
    runtime: ActionQueueOwnerStorageRuntime,
  ) => void;
}

export interface ActionQueueOwnerQueueMutationDeps {
  queueBackup: Pick<QueueBackupService, 'backupQueue' | 'updateQueue'>
    & Partial<Pick<QueueBackupService, 'updateQueueStrictly'>>;
  logger: CategoryLogger;
  getScopedStorageKey: ActionQueueOwnerScopedStorageKeyResolver;
  invalidateLocalQueueSnapshot: (ownerUserId: string) => void;
  getCurrentOwnerUserId: () => string;
  persistQueueSnapshotForOwner: (
    ownerUserId: string,
    queue: QueuedAction[],
    runtime: ActionQueueOwnerStorageRuntime,
  ) => Promise<boolean>;
  readQueueSnapshotFromLocalStorage: (ownerUserId: string) => QueueSnapshot;
  handleUnrecoverableCorruptQueueSnapshot: (
    ownerUserId: string,
    snapshot: QueueSnapshot,
    runtime: ActionQueueOwnerStorageRuntime,
  ) => void;
}

export interface FailedOwnerActionSettlementDeps {
  logger: CategoryLogger;
  loadQueue: () => Promise<QueuedAction[]>;
  persistQueueMutation: (
    updater: (queue: QueuedAction[]) => QueuedAction[],
  ) => Promise<QueuedAction[] | null>;
  buildDeadLetterQueue: (actionId: string, item: DeadLetterItem) => Promise<DeadLetterItem[]>;
  saveDeadLetterQueue: (queue: DeadLetterItem[]) => boolean | Promise<boolean>;
}

export async function settleFailedOwnerAction(
  ownerUserId: string,
  action: QueuedAction,
  error: string | QueueRetryError,
  runtime: ActionQueueOwnerStorageRuntime,
  deps: FailedOwnerActionSettlementDeps,
): Promise<'retry' | 'dead-letter' | 'missing'> {
  const queue = await deps.loadQueue();
  const observedMatches = queue.filter(item => item.id === action.id);
  if (observedMatches.length > 1
    || (observedMatches.length === 1 && !hasExactSettlementIdentity(observedMatches[0], action))) {
    throw new Error(`owner-scoped 失败 action 身份已变化: ${action.id}`);
  }
  if (observedMatches.length === 0) {
    deps.logger.debug('旧 owner 队列中未找到待收口的失败 action', {
      ownerUserId,
      actionId: action.id,
    });
    return 'missing';
  }

  const existingAction = observedMatches[0];
  const settlement = createFailedActionSettlement(existingAction, error);
  if (settlement.shouldDeadLetter) {
    await moveFailedOwnerActionToDeadLetter(
      ownerUserId, action.id, existingAction, settlement, runtime, deps,
    );
    return 'dead-letter';
  }

  let retried = false;
  const updatedQueue = await deps.persistQueueMutation(latestQueue => {
    const matches = latestQueue.filter(item => item.id === action.id);
    if (matches.length !== 1 || !hasExactSettlementIdentity(matches[0], existingAction)) {
      throw new Error(`owner-scoped 失败 action 身份已变化: ${action.id}`);
    }
    retried = true;
    return buildFailedActionRetryQueue(latestQueue, action.id, settlement);
  });
  if (updatedQueue === null) {
    throw new Error(`owner-scoped 失败 action 重试收口保存失败: ${ownerUserId}`);
  }
  if (!retried) {
    deps.logger.debug('旧 owner 队列中未找到待收口的失败 action', {
      ownerUserId,
      actionId: action.id,
    });
    return 'missing';
  }
  return 'retry';
}

async function moveFailedOwnerActionToDeadLetter(
  ownerUserId: string,
  actionId: string,
  existingAction: QueuedAction,
  settlement: FailedActionSettlement,
  runtime: ActionQueueOwnerStorageRuntime,
  deps: FailedOwnerActionSettlementDeps,
): Promise<void> {
  const authorizedAction = await authorizeDeadLetterHandoffDurably({
    ownerUserId,
    action: existingAction,
    authorizedAt: new Date().toISOString(),
    persistQueueMutationForOwner: (_owner, updater) => deps.persistQueueMutation(updater),
  });
  const deadLetters = await deps.buildDeadLetterQueue(actionId, {
    action: {
      ...authorizedAction,
      lastError: settlement.errorMessage,
      errorType: settlement.errorType,
      syncState: 'dead_letter',
    },
    failedAt: new Date().toISOString(),
    reason: buildFailedOwnerDeadLetterReason(settlement.errorType, settlement.errorMessage),
  });
  if (!await deps.saveDeadLetterQueue(deadLetters)) {
    runtime.freezeQueueWrites('storage_failure');
    runtime.triggerStorageFailureEscapeMode();
    throw new Error(`owner-scoped dead-letter 保存失败: ${ownerUserId}`);
  }

  let removed = false;
  const updatedQueue = await deps.persistQueueMutation(latestQueue => {
    const matches = latestQueue.filter(item => item.id === actionId);
    if (matches.length !== 1 || !hasExactSettlementIdentity(matches[0], authorizedAction)) {
      throw new Error(`owner-scoped dead-letter 收口身份已变化: ${actionId}`);
    }
    const nextQueue = latestQueue.filter(item => item !== matches[0]);
    removed = nextQueue.length !== latestQueue.length;
    return nextQueue;
  });
  if (updatedQueue === null) {
    throw new Error(`owner-scoped dead-letter 队列收口保存失败: ${ownerUserId}`);
  }
  if (!removed) {
    deps.logger.debug('旧 owner 队列中未找到待移入 dead-letter 的失败 action', {
      ownerUserId,
      actionId,
    });
  }
}

function hasExactSettlementIdentity(current: QueuedAction, expected: QueuedAction): boolean {
  return hasExactActionIdentity(current, expected)
    && canonicalizePersistedValue(current.localHandoff) === canonicalizePersistedValue(expected.localHandoff);
}

interface BackupQueueMutationResult {
  updatedQueue: QueuedAction[] | null;
  fallbackBaseQueue: QueuedAction[] | null;
  fallbackQueue: QueuedAction[] | null;
  blockedByCorruptLocalSnapshot: boolean;
  updaterError: unknown | null;
  error: unknown | null;
  protectedReason: QueueBackupProtectedHandoffReason | null;
  protectedActionIds: string[];
}

export async function loadPersistedQueueForOwner(
  ownerUserId: string,
  runtime: ActionQueueOwnerStorageRuntime,
  deps: ActionQueueOwnerQueueLoadDeps,
): Promise<QueuedAction[]> {
  const localSnapshot = deps.readQueueSnapshotFromLocalStorage(ownerUserId);
  const backupQueue = await deps.restoreQueueFromBackup(ownerUserId, runtime);
  if (localSnapshot.found) {
    return backupQueue !== null
      ? mergeLoadedQueuedActionsWithBackup(
        localSnapshot.queue,
        filterLocallyRemovedQueuedActions(backupQueue, localSnapshot.removedActionIdentities),
      ).queue
      : localSnapshot.queue;
  }

  if (isUnrecoverableCorruptQueueSnapshot(localSnapshot, backupQueue)) {
    deps.handleUnrecoverableCorruptQueueSnapshot(ownerUserId, localSnapshot, runtime);
  }

  return backupQueue ?? [];
}

export async function loadQueueMutationBaseForOwner(
  ownerUserId: string,
  runtime: ActionQueueOwnerStorageRuntime,
  deps: ActionQueueOwnerQueueLoadDeps,
): Promise<QueuedAction[]> {
  const localSnapshot = deps.readQueueSnapshotFromLocalStorage(ownerUserId);
  const backupQueue = await deps.restoreQueueFromBackup(ownerUserId, runtime);
  if (backupQueue !== null) {
    return filterLocallyRemovedQueuedActions(backupQueue, localSnapshot.removedActionIdentities);
  }

  if (isUnrecoverableCorruptQueueSnapshot(localSnapshot, null)) {
    deps.handleUnrecoverableCorruptQueueSnapshot(ownerUserId, localSnapshot, runtime);
  }
  return localSnapshot.found ? localSnapshot.queue : [];
}

export function isUnrecoverableCorruptQueueSnapshot(
  localSnapshot: QueueSnapshot,
  backupQueue: QueuedAction[] | null,
): boolean {
  return localSnapshot.corrupted === true && backupQueue === null;
}

export async function persistQueueMutationForOwner(
  ownerUserId: string,
  updater: (queue: QueuedAction[]) => QueuedAction[],
  runtime: ActionQueueOwnerStorageRuntime,
  deps: ActionQueueOwnerQueueMutationDeps,
): Promise<QueuedAction[] | null> {
  const localSnapshot = deps.readQueueSnapshotFromLocalStorage(ownerUserId);
  const backupResult = await tryPersistQueueMutationInBackup(ownerUserId, localSnapshot, updater, deps);

  if (backupResult.blockedByCorruptLocalSnapshot) {
    deps.handleUnrecoverableCorruptQueueSnapshot(ownerUserId, localSnapshot, runtime);
    return null;
  }

  if (backupResult.updaterError !== null) {
    throw backupResult.updaterError;
  }

  if (backupResult.protectedReason !== null) {
    throw new ProtectedQueueMutationError(
      backupResult.protectedReason,
      backupResult.protectedActionIds,
    );
  }

  if (backupResult.error !== null) {
    warnQueuePersistenceFailure(deps.logger, 'IndexedDB owner-scoped 队列 mutation 失败，降级尝试本地快照持久化', {
      ownerUserId,
      error: backupResult.error,
    });
  }

  if (backupResult.updatedQueue !== null) {
    const normalizedQueue = normalizeQueueForOutbox(backupResult.updatedQueue);
    saveLocalQueueMirrorForOwner(ownerUserId, normalizedQueue, runtime, deps);
    return normalizedQueue;
  }

  if (isUnrecoverableCorruptQueueSnapshot(localSnapshot, null)) {
    deps.handleUnrecoverableCorruptQueueSnapshot(ownerUserId, localSnapshot, runtime);
    return null;
  }

  return persistFallbackQueueMutationForOwner(
    ownerUserId,
    localSnapshot,
    updater,
    runtime,
    deps,
    backupResult.fallbackBaseQueue,
    backupResult.fallbackQueue,
  );
}

export interface QueueSnapshotSaveOptions {
  /** Durable state from which this candidate was derived. Missing means unknown origin. */
  originBaseline?: ActionQueueOwnerSnapshotBaseline | null;
}

export interface QueueSnapshotSaveResult {
  status: 'committed' | 'stale' | 'protected' | 'storage-failed';
  queue: QueuedAction[];
  protection?:
    | { type: 'handoff'; reason: QueueBackupProtectedHandoffReason; actionIds: string[] }
    | { type: 'restore-transition' };
}

function getProtectedQueueWriteResult(
  result: QueueBackupSnapshotCommitResult | QueueBackupStrictUpdateResult,
): NonNullable<QueueSnapshotSaveResult['protection']> | null {
  return result.status === 'protected-handoff'
    ? { type: 'handoff', reason: result.reason, actionIds: [...result.actionIds] }
    : result.status === 'protected-restore'
      ? { type: 'restore-transition' }
      : null;
}

export async function saveQueueSnapshotForOwner(
  ownerUserId: string,
  queue: QueuedAction[],
  runtime: ActionQueueOwnerStorageRuntime,
  deps: ActionQueueOwnerQueuePersistenceDeps,
  options: QueueSnapshotSaveOptions = {},
): Promise<QueueSnapshotSaveResult> {
  let backupSucceeded = false;
  let durableQueue = structuredClone(queue);
  let backupStale = false;
  let protectedWrite: NonNullable<QueueSnapshotSaveResult['protection']> | null = null;
  let localSnapshotSaved = false;
  try {
    const origin = options.originBaseline;
    // Test doubles and older embedders may not expose the CAS method yet. Keep
    // their explicit legacy contract isolated; the production QueueBackupService
    // always provides backupQueueSnapshotIfCurrent and therefore never reaches
    // this branch. Legacy callers historically wrote the local mirror before
    // the backup attempt, so retain that evidence if the backup rejects.
    if (typeof deps.queueBackup.backupQueueSnapshotIfCurrent !== 'function') {
      if (getAccessibleLocalStorage()) {
        try {
          writeOwnerScopedLocalStorageValue(
            LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY,
            ownerUserId,
            queue,
            deps.getScopedStorageKey,
          );
          localSnapshotSaved = true;
        } catch (error) {
          warnQueuePersistenceFailure(deps.logger, '保存 owner-scoped 队列快照失败，降级写入 IndexedDB 备份', {
            ownerUserId,
            error,
          });
        }
      }
      backupSucceeded = await deps.queueBackup.backupQueue(queue, ownerUserId);
    } else if (origin === undefined || origin === null) {
      // Unknown origin may only seed an absent durable owner record, or reproduce a
      // byte-identical durable queue. It must never replace a different queue.
      const current = await deps.queueBackup.restoreQueueSnapshot(ownerUserId);
      if (current === null) {
        warnQueuePersistenceFailure(deps.logger, '无法验证未知来源快照的 durable 基线，拒绝覆盖', { ownerUserId });
      } else if (!current.recordFound) {
        const result = await deps.queueBackup.backupQueueSnapshotIfCurrent(queue, ownerUserId, {
          recordFound: false,
          actions: [],
        });
        backupSucceeded = result.status === 'committed';
        backupStale = result.status === 'stale';
        protectedWrite = getProtectedQueueWriteResult(result);
        if (result.status === 'stale') durableQueue = result.queue;
      } else if (haveExactQueuedActionSnapshotState(queue, current.actions)) {
        const result = await deps.queueBackup.backupQueueSnapshotIfCurrent(queue, ownerUserId, {
          recordFound: true,
          actions: current.actions,
        });
        backupSucceeded = result.status === 'committed';
        backupStale = result.status === 'stale';
        protectedWrite = getProtectedQueueWriteResult(result);
        if (result.status === 'stale') durableQueue = result.queue;
      } else {
        backupStale = true;
        durableQueue = structuredClone(current.actions);
        warnQueuePersistenceFailure(deps.logger, '未知来源快照与 durable 队列不同，拒绝覆盖', { ownerUserId });
      }
    } else {
      const result = await deps.queueBackup.backupQueueSnapshotIfCurrent(queue, ownerUserId, origin);
      backupSucceeded = result.status === 'committed';
      backupStale = result.status === 'stale';
      protectedWrite = getProtectedQueueWriteResult(result);
      if (result.status === 'stale') durableQueue = result.queue;
    }
  } catch (error) {
    warnQueuePersistenceFailure(deps.logger, 'IndexedDB owner-scoped 队列条件备份异常，按 durable 备份失败处理', {
      ownerUserId,
      error,
    });
  }

  if (!backupSucceeded && protectedWrite) {
    try {
      const latest = await deps.queueBackup.restoreQueueSnapshot(ownerUserId);
      if (latest?.recordFound) durableQueue = structuredClone(latest.actions);
    } catch (error) {
      warnQueuePersistenceFailure(deps.logger, '受保护的队列移交状态无法回读；保留已观察到的 durable 证据', { ownerUserId, error });
    }
    warnQueuePersistenceFailure(deps.logger, '队列快照提交被受保护的本地移交操作拒绝；这不是存储故障', {
      ownerUserId,
      protection: protectedWrite,
    });
    return { status: 'protected', queue: durableQueue, protection: protectedWrite };
  }

  if (!backupSucceeded && backupStale) {
    let committedQueue = durableQueue;
    const origin = options.originBaseline;
    if (origin) {
      const rebase = rebaseQueueSnapshotAgainstDurable({
        baseline: origin,
        candidate: queue,
        durable: durableQueue,
      });
      if (rebase.status === 'rebased') {
        const strict = await deps.queueBackup.updateQueueStrictly(ownerUserId, latest =>
          haveExactQueuedActionSnapshotState(latest, durableQueue)
            ? rebase.queue
            : preserveQueueBackupWithoutWrite(latest));
        protectedWrite = getProtectedQueueWriteResult(strict);
        if (strict.status === 'committed') {
          backupSucceeded = true;
          committedQueue = strict.queue;
          durableQueue = strict.queue;
        } else if (strict.status === 'no-write') {
          durableQueue = strict.queue;
        }
      }
    }
    if (!backupSucceeded) {
      if (protectedWrite) {
        try {
          const latest = await deps.queueBackup.restoreQueueSnapshot(ownerUserId);
          if (latest?.recordFound) durableQueue = structuredClone(latest.actions);
        } catch (error) {
          warnQueuePersistenceFailure(deps.logger, '受保护的重基提交状态无法回读；保留已观察到的 durable 证据', {
            ownerUserId,
            error,
          });
        }
        warnQueuePersistenceFailure(deps.logger, '队列快照重基被受保护的转换拒绝；这不是存储故障', {
          ownerUserId,
          protection: protectedWrite,
        });
        return { status: 'protected', queue: durableQueue, protection: protectedWrite };
      }
      runtime.setPendingActions(structuredClone(durableQueue));
      runtime.setQueueSize(durableQueue.length);
      runtime.syncSentryContext();
      warnQueuePersistenceFailure(deps.logger, 'durable 队列发生并发更新；已重基运行时并保留最新 durable 队列', { ownerUserId });
      return { status: 'stale', queue: durableQueue };
    }
    queue = committedQueue;
  }

  if (!backupSucceeded) {
    runtime.freezeQueueWrites('storage_failure');
    runtime.triggerStorageFailureEscapeMode();
    return { status: 'storage-failed', queue };
  }

  // Only a committed CAS may rewrite the mirror; its removal journal derives from
  // the durable queue that has now actually replaced the prior version.
  if (!getAccessibleLocalStorage() || localSnapshotSaved) return { status: 'committed', queue };
  try {
    writeOwnerScopedLocalStorageValue(
      LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY,
      ownerUserId,
      queue,
      deps.getScopedStorageKey,
    );
  } catch (error) {
    warnQueuePersistenceFailure(deps.logger, 'durable 队列已提交，但 owner-scoped 镜像写入失败', {
      ownerUserId,
      error,
    });
    deps.invalidateLocalQueueSnapshot(ownerUserId);
  }
  return { status: 'committed', queue };
}

export function saveLocalQueueMirrorForOwner(
  ownerUserId: string,
  queue: QueuedAction[],
  runtime: ActionQueueOwnerStorageRuntime,
  deps: Pick<ActionQueueOwnerQueuePersistenceDeps, 'logger' | 'getScopedStorageKey'>,
): void {
  if (!getAccessibleLocalStorage()) return;

  try {
    writeOwnerScopedLocalStorageValue(
      LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY,
      ownerUserId,
      queue,
      deps.getScopedStorageKey,
    );
    runtime.clearQueueFreeze();
  } catch (error) {
    warnQueuePersistenceFailure(deps.logger, '保存 owner-scoped 队列镜像失败，IndexedDB Outbox 仍保留', {
      ownerUserId,
      error,
    });
  }
}

async function tryPersistQueueMutationInBackup(
  ownerUserId: string,
  localSnapshot: QueueSnapshot,
  updater: (queue: QueuedAction[]) => QueuedAction[],
  deps: ActionQueueOwnerQueueMutationDeps,
): Promise<BackupQueueMutationResult> {
  let blockedByCorruptLocalSnapshot = false;
  let updaterError: unknown = null;
  let fallbackBaseQueue: QueuedAction[] | null = null;
  let fallbackQueue: QueuedAction[] | null = null;
  try {
    const applyUpdate = (persistedQueue: QueuedAction[], context: QueueBackupUpdateContext) => {
      if (isUnrecoverableCorruptQueueSnapshot(localSnapshot, context.recordFound ? persistedQueue : null)) {
        blockedByCorruptLocalSnapshot = true;
        throw new Error('owner-scoped queue snapshot is corrupt and has no recoverable IndexedDB baseline');
      }
      const baseQueue = resolveAtomicMutationBaseQueue(
        persistedQueue,
        localSnapshot,
        context.recordFound,
      );
      try {
        fallbackBaseQueue = baseQueue;
        fallbackQueue = normalizeQueueForOutbox(updater(baseQueue));
        return fallbackQueue;
      } catch (error) {
        updaterError = error;
        throw error;
      }
    };
    const result = deps.queueBackup.updateQueueStrictly
      ? await deps.queueBackup.updateQueueStrictly(ownerUserId, applyUpdate)
      : await deps.queueBackup.updateQueue(ownerUserId, applyUpdate).then(queue => queue === null
        ? { status: 'storage-failed' as const }
        : { status: 'committed' as const, queue });
    if (result.status === 'committed') {
      return {
        updatedQueue: result.queue,
        fallbackBaseQueue,
        fallbackQueue,
        blockedByCorruptLocalSnapshot,
        updaterError,
        error: null,
        protectedReason: null,
        protectedActionIds: [],
      };
    }
    if (result.status === 'protected-handoff') {
      return {
        updatedQueue: null,
        fallbackBaseQueue,
        fallbackQueue,
        blockedByCorruptLocalSnapshot,
        updaterError,
        error: null,
        protectedReason: result.reason,
        protectedActionIds: result.actionIds,
      };
    }
    return {
      updatedQueue: null,
      fallbackBaseQueue,
      fallbackQueue,
      blockedByCorruptLocalSnapshot,
      updaterError,
      error: new Error('IndexedDB owner-scoped queue mutation failed'),
      protectedReason: null,
      protectedActionIds: [],
    };
  } catch (error) {
    return {
      updatedQueue: null,
      fallbackBaseQueue,
      fallbackQueue,
      blockedByCorruptLocalSnapshot,
      updaterError,
      error,
      protectedReason: null,
      protectedActionIds: [],
    };
  }
}

async function persistFallbackQueueMutationForOwner(
  ownerUserId: string,
  localSnapshot: QueueSnapshot,
  updater: (queue: QueuedAction[]) => QueuedAction[],
  runtime: ActionQueueOwnerStorageRuntime,
  deps: ActionQueueOwnerQueueMutationDeps,
  preparedBaseQueue: QueuedAction[] | null,
  preparedQueue: QueuedAction[] | null,
): Promise<QueuedAction[] | null> {
  const fallbackBaseQueue = localSnapshot.found
    ? localSnapshot.queue
    : ownerUserId === deps.getCurrentOwnerUserId()
      ? runtime.pendingActions()
      : [];
  const baseQueue = preparedBaseQueue ?? fallbackBaseQueue;
  const fallbackQueue = preparedQueue ?? normalizeQueueForOutbox(updater(baseQueue));
  if (removesQueueMembership(baseQueue, fallbackQueue)
    || (baseQueue.length === 0 && fallbackQueue.length === 0)) {
    warnQueuePersistenceFailure(
      deps.logger,
      'IndexedDB mutation 失败后拒绝使用本地镜像执行可能删减队列的 fallback',
      { ownerUserId },
    );
    return null;
  }
  const saved = await deps.persistQueueSnapshotForOwner(ownerUserId, fallbackQueue, runtime);
  return saved ? fallbackQueue : null;
}

function removesQueueMembership(before: QueuedAction[], after: QueuedAction[]): boolean {
  const retained = new Set(after.map(action => `${action.id}\u0000${action.operationId}`));
  return before.some(action => !retained.has(`${action.id}\u0000${action.operationId}`));
}

function warnQueuePersistenceFailure(
  logger: CategoryLogger,
  message: string,
  context: unknown,
): void {
  try {
    logger.warn(message, context);
  } catch {
    // Logging is best-effort; persistence recovery paths own the business outcome.
  }
}
