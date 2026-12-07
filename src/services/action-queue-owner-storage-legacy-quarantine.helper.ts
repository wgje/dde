import type { ToastService } from './toast.service';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import type { ActionQueueOwnerStorageRuntime } from './action-queue-owner-storage.types';
import {
  mergeLegacyActionReviewEvidence,
  mergeLegacyDeadLetterEvidence,
} from './action-queue-legacy-review-evidence.helpers';
import {
  LEGACY_UNKNOWN_OWNER_USER_ID,
  LOCAL_QUEUE_CONFIG,
  type LegacyActionReviewEvidence,
  type LegacyQueueSource,
} from './action-queue-storage.helpers';

interface LegacyQuarantineLogger {
  warn(message: string, data?: unknown): void;
}

/** A legacy base exists but its evidence could not be safely persisted. */
export class LegacyQuarantineFailedError extends Error {
  constructor(
    readonly baseKey: string,
    readonly cause: unknown,
  ) {
    super(`legacy quarantine failed for ${baseKey}; raw storage retained`);
    this.name = 'LegacyQuarantineFailedError';
  }
}

export interface ActionQueueOwnerStorageLegacyQuarantineOptions {
  getCurrentOwnerUserId: () => string;
  getScopedStorageKey: (baseKey: string, ownerUserId?: string) => string;
  readDeadLetterSnapshotFromLocalStorage: (ownerUserId: string) => DeadLetterItem[];
  readScopedDeadLetterQueueFromStorage: () => DeadLetterItem[];
  saveDeadLetterSnapshotForOwner: (ownerUserId: string, queue: DeadLetterItem[]) => boolean;
  logger: LegacyQuarantineLogger;
  toast: Pick<ToastService, 'warning'>;
}

export class ActionQueueOwnerStorageLegacyQuarantine {
  private readonly LEGACY_REVIEW_STORAGE_KEY_PREFIX = 'nanoflow.action-queue.legacy-review.';
  private legacyReviewWarningShown = false;

  constructor(private readonly options: ActionQueueOwnerStorageLegacyQuarantineOptions) {}

  quarantineLegacyQueueForReview(
    actions: QueuedAction[],
    source: LegacyQueueSource,
    runtime: ActionQueueOwnerStorageRuntime,
  ): boolean {
    if (actions.length === 0) {
      return true;
    }
    if (typeof localStorage === 'undefined') {
      return false;
    }

    const ownerUserId = LEGACY_UNKNOWN_OWNER_USER_ID;
    const key = this.getLegacyReviewStorageKey(ownerUserId);
    const capturedAt = new Date().toISOString();
    const incomingEvidence = actions.map(action => ({
      action,
      source,
      capturedAt,
      ownerUserId,
    } satisfies LegacyActionReviewEvidence));

    try {
      this.persistLegacyReviewEvidence(key, incomingEvidence);

      if (!this.mergeLegacyDeadLetters(this.buildLegacyQueueDeadLetters(actions, source), ownerUserId, runtime)) {
        this.options.logger.warn('隔离 legacy ActionQueue 时死信快照未持久化，保留原始存储键', {
          ownerUserId,
          source,
          count: actions.length,
        });
        return false;
      }

      this.warnLegacyReviewOnce(
        '旧版离线队列已隔离保留，不会在当前账号下自动执行',
      );
      this.options.logger.warn('检测到 legacy ActionQueue 数据，已隔离保留待人工确认', {
        ownerUserId,
        source,
        count: actions.length,
      });
      return true;
    } catch (error) {
      this.options.logger.warn('隔离 legacy ActionQueue 数据失败，已保留原始存储键', { source, error });
      return false;
    }
  }

  quarantineLegacyDeadLetters(
    deadLetters: DeadLetterItem[],
    runtime: ActionQueueOwnerStorageRuntime,
  ): boolean {
    if (deadLetters.length === 0) {
      return true;
    }

    const ownerUserId = LEGACY_UNKNOWN_OWNER_USER_ID;
    const migratedDeadLetters = deadLetters.map(item => ({
      ...item,
      reason: `旧版全局死信已隔离待确认: ${item.reason}`,
    }));
    if (!this.mergeLegacyDeadLetters(migratedDeadLetters, ownerUserId, runtime)) {
      this.options.logger.warn('隔离 legacy dead-letter 失败，保留原始存储键', {
        ownerUserId,
        count: deadLetters.length,
      });
      return false;
    }

    this.warnLegacyReviewOnce('旧版离线死信已隔离保留，不会并入当前账号的失败队列');
    this.options.logger.warn('检测到 legacy dead-letter 数据，已隔离到未知 owner 桶', {
      ownerUserId,
      count: deadLetters.length,
    });
    return true;
  }

  quarantineLegacyQueueStorageValue(
    legacyValue: string,
    baseKey: string,
    runtime: ActionQueueOwnerStorageRuntime,
  ): boolean {
    try {
      const legacyQueue = JSON.parse(legacyValue) as unknown;
      if (!Array.isArray(legacyQueue)) {
        this.options.logger.warn('legacy 全局队列不是数组，保留原始存储键');
        return false;
      }
      if (legacyQueue.length > 0) {
        return this.quarantineLegacyQueueForReview(legacyQueue as QueuedAction[], 'legacy-global-queue', runtime);
      }
      return true;
    } catch (error) {
      this.options.logger.warn('读取 legacy 全局队列失败，已保留原始存储键', { error });
      return false;
    }
  }

  quarantineLegacyDeadLetterStorageValue(
    legacyValue: string,
    baseKey: string,
    runtime: ActionQueueOwnerStorageRuntime,
  ): boolean {
    try {
      const legacyDeadLetters = JSON.parse(legacyValue) as unknown;
      if (!Array.isArray(legacyDeadLetters)) {
        this.options.logger.warn('legacy 全局死信不是数组，保留原始存储键');
        return false;
      }
      if (legacyDeadLetters.length > 0) {
        return this.quarantineLegacyDeadLetters(legacyDeadLetters as DeadLetterItem[], runtime);
      }
      return true;
    } catch (error) {
      this.options.logger.warn('读取 legacy 全局死信失败，已保留原始存储键', { error });
      return false;
    }
  }

  private persistLegacyReviewEvidence(
    key: string,
    incomingEvidence: LegacyActionReviewEvidence[],
  ): void {
    const existing = localStorage.getItem(key);
    const merged = mergeLegacyActionReviewEvidence(
      existing === null ? [] : JSON.parse(existing),
      incomingEvidence,
    );

    if (merged.changed) {
      const serialized = JSON.stringify(merged.records);
      localStorage.setItem(key, serialized);
      if (localStorage.getItem(key) !== serialized) {
        throw new Error('legacy action review readback mismatch');
      }
    } else {
      const readback = localStorage.getItem(key);
      if (readback === null) {
        throw new Error('legacy action review evidence disappeared');
      }
      const persisted = JSON.parse(readback) as unknown;
      const expected = mergeLegacyActionReviewEvidence(
        persisted,
        incomingEvidence,
      );
      if (expected.changed) {
        throw new Error('legacy action review readback does not contain incoming evidence');
      }
    }
  }

  private getLegacyReviewStorageKey(ownerUserId = this.options.getCurrentOwnerUserId()): string {
    return `${this.LEGACY_REVIEW_STORAGE_KEY_PREFIX}${ownerUserId}`;
  }

  private buildLegacyQueueDeadLetters(
    actions: QueuedAction[],
    source: LegacyQueueSource,
  ): DeadLetterItem[] {
    const failedAt = new Date().toISOString();
    const reason = source === 'legacy-global-queue'
      ? '旧版全局离线队列已隔离待确认'
      : '旧版离线备份队列已隔离待确认';
    return actions.map(action => ({ action, failedAt, reason }));
  }

  private warnLegacyReviewOnce(message: string): void {
    if (this.legacyReviewWarningShown) {
      return;
    }

    this.legacyReviewWarningShown = true;
    this.options.toast.warning('检测到待确认的离线操作', message);
  }

  private mergeLegacyDeadLetters(
    deadLetters: DeadLetterItem[],
    ownerUserId: string,
    runtime: ActionQueueOwnerStorageRuntime,
  ): boolean {
    if (deadLetters.length === 0) {
      return true;
    }

    try {
      const currentOwnerUserId = this.options.getCurrentOwnerUserId();
      const existingDeadLetters = ownerUserId === currentOwnerUserId
        ? [
            ...this.options.readScopedDeadLetterQueueFromStorage(),
            ...runtime.deadLetterQueue(),
          ]
        : this.options.readDeadLetterSnapshotFromLocalStorage(ownerUserId);
      const merged = mergeLegacyDeadLetterEvidence(
        existingDeadLetters,
        deadLetters,
        LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE,
      );
      if (merged.overflow) {
        this.options.logger.warn('legacy 死信证据超过容量上限，拒绝覆盖并保留原始存储键', {
          ownerUserId,
          count: merged.queue.length,
          max: LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE,
        });
        return false;
      }
      if (!merged.changed) {
        return true;
      }

      if (!this.options.saveDeadLetterSnapshotForOwner(ownerUserId, merged.queue)) {
        return false;
      }

      if (ownerUserId === currentOwnerUserId) {
        runtime.setDeadLetterQueue(merged.queue);
        runtime.setDeadLetterSize(merged.queue.length);
        runtime.syncSentryContext();
      }
      return true;
    } catch (error) {
      this.options.logger.warn('合并 legacy 死信证据失败，保留原始存储键', { ownerUserId, error });
      return false;
    }
  }
}
