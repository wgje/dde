import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import { getAccessibleLocalStorage, LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import type { QueueSnapshot } from './action-queue-owner-storage.types';
import { normalizeQueueForOutbox } from './action-queue-outbox-normalization.helpers';
import {
  filterLocallyRemovedQueuedActions,
  readOwnerQueueRemovalJournal,
  recordOwnerQueueRemovalsBeforeSnapshotWrite,
} from './action-queue-owner-storage-removal-journal';

export interface ActionQueueOwnerStorageLocalLogger {
  warn(message: string, context?: unknown): void;
}

export type ActionQueueOwnerScopedStorageKeyResolver = (
  baseKey: string,
  ownerUserId: string,
) => string;

export interface ActionQueueOwnerScopedStorageOptions {
  ownerUserId: string;
  getScopedStorageKey: ActionQueueOwnerScopedStorageKeyResolver;
  logger: ActionQueueOwnerStorageLocalLogger;
}

export function clearLegacyGlobalStorageForLocalOwner(_ownerUserId: string, _baseKey: string): void {
  // The legacy global key is read-only evidence. It is never removed here:
  // a read-before-remove across realms is not an atomic compare-and-swap, and
  // another client may have replaced the raw bytes after this caller read them.
}

export function writeOwnerScopedLocalStorageValue(
  baseKey: string,
  ownerUserId: string,
  value: unknown,
  getScopedStorageKey: ActionQueueOwnerScopedStorageKeyResolver,
): void {
  if (baseKey === LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY && Array.isArray(value)) {
    recordOwnerQueueRemovalsBeforeSnapshotWrite(
      ownerUserId,
      value as QueuedAction[],
      getScopedStorageKey,
    );
  }
  localStorage.setItem(
    getScopedStorageKey(baseKey, ownerUserId),
    JSON.stringify(value),
  );
  clearLegacyGlobalStorageForLocalOwner(ownerUserId, baseKey);
}

export function readOwnerQueueSnapshotFromLocalStorage(
  options: ActionQueueOwnerScopedStorageOptions,
): QueueSnapshot {
  const storage = getAccessibleLocalStorage();
  if (!storage) return { found: false, queue: [] };

  const storageKey = options.getScopedStorageKey(LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY, options.ownerUserId);
  const removedActionIdentities = readOwnerQueueRemovalJournal(
    options.ownerUserId,
    options.getScopedStorageKey,
  );
  let scopedValue: string | null;
  try {
    scopedValue = storage.getItem(storageKey);
  } catch (error) {
    warnLocalStorageReadFailure(options, '读取 owner-scoped 队列存储失败，尝试 IndexedDB 备份恢复', {
      ownerUserId: options.ownerUserId,
      storageKey,
      error,
    });
    return { found: false, queue: [], removedActionIdentities, storageKey };
  }
  if (scopedValue === null) {
    return { found: false, queue: [], removedActionIdentities };
  }

  try {
    const queue = JSON.parse(scopedValue) as QueuedAction[];
    if (!Array.isArray(queue)) {
      const error = new Error('owner-scoped queue snapshot is not an array');
      warnLocalStorageReadFailure(options, '读取 owner-scoped 队列失败，快照结构无效', {
        ownerUserId: options.ownerUserId,
        storageKey,
        error,
      });
      return { found: false, queue: [], removedActionIdentities, corrupted: true, storageKey, error };
    }
    return {
      found: true,
      queue: filterLocallyRemovedQueuedActions(normalizeQueueForOutbox(queue), removedActionIdentities),
      removedActionIdentities,
      storageKey,
    };
  } catch (error) {
    warnLocalStorageReadFailure(options, '读取 owner-scoped 队列失败，尝试 IndexedDB 备份恢复', {
      ownerUserId: options.ownerUserId,
      storageKey,
      error,
    });
    return { found: false, queue: [], removedActionIdentities, corrupted: true, storageKey, error };
  }
}

export function readOwnerDeadLetterSnapshotFromLocalStorage(
  options: ActionQueueOwnerScopedStorageOptions,
): DeadLetterItem[] {
  return readOwnerDeadLetterSnapshot(options, false);
}

/**
 * Evidence merges must never substitute [] for an unreadable or malformed
 * owner mirror. Restore callers retain their legacy best-effort view by using
 * the non-strict reader.
 */
export function readOwnerDeadLetterSnapshotStrictForEvidence(
  options: ActionQueueOwnerScopedStorageOptions,
): DeadLetterItem[] {
  return readOwnerDeadLetterSnapshot(options, true);
}

function readOwnerDeadLetterSnapshot(
  options: ActionQueueOwnerScopedStorageOptions,
  strict: boolean,
): DeadLetterItem[] {
  const storage = getAccessibleLocalStorage();
  if (!storage) {
    if (strict) throw new Error('owner-scoped dead-letter storage is unavailable');
    return [];
  }

  let scopedValue: string | null;
  try {
    scopedValue = storage.getItem(
      options.getScopedStorageKey(LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY, options.ownerUserId),
    );
  } catch (error) {
    if (strict) {
      throw new Error(`owner-scoped dead-letter snapshot is unreadable: ${formatLocalStorageError(error)}`);
    }
    warnLocalStorageReadFailure(options, '读取 owner-scoped dead-letter 存储失败，按空本地视图处理', {
      ownerUserId: options.ownerUserId,
      error,
    });
    return [];
  }
  if (scopedValue === null) {
    return [];
  }

  try {
    const queue = JSON.parse(scopedValue) as unknown;
    if (!Array.isArray(queue)) {
      throw new Error('owner-scoped dead-letter snapshot is not an array');
    }
    return queue as DeadLetterItem[];
  } catch (error) {
    warnLocalStorageReadFailure(options, '读取 owner-scoped dead-letter 失败，原始镜像保留不覆盖', {
      ownerUserId: options.ownerUserId,
      error,
    });
    if (strict) {
      throw new Error(`owner-scoped dead-letter snapshot is malformed: ${formatLocalStorageError(error)}`);
    }
    return [];
  }
}

function formatLocalStorageError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function warnLocalStorageReadFailure(
  options: ActionQueueOwnerScopedStorageOptions,
  message: string,
  context: unknown,
): void {
  try {
    options.logger.warn(message, context);
  } catch {
    // Local snapshot recovery must not depend on the logging sink being healthy.
  }
}
