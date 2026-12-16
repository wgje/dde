import { buildMutationFingerprint } from './retry-queue-fingerprint';
import type {
  RetryQueueItem,
  RetryQueueItemProcessResult,
  RetryQueueSliceRuntime,
} from './retry-queue.types';

export interface RetryQueueOwnerSessionToken {
  ownerUserId: string;
  epoch: number;
}

export interface RetryQueueUnprovableQuarantineOptions {
  captureOwnerSession(): RetryQueueOwnerSessionToken;
  isOwnerSessionCurrent(session: RetryQueueOwnerSessionToken): boolean;
  getPersistedItems(): RetryQueueItem[];
  resolveItemOwnerUserId(item: RetryQueueItem): string;
  isRowStillCurrent(
    session: RetryQueueOwnerSessionToken,
    entry: { item: RetryQueueItem; fingerprint: string | null },
  ): boolean;
  quarantineLegacyRetryItem(item: RetryQueueItem, reason: string, notify: boolean): boolean;
  blockQueueItemFromExecution(item: RetryQueueItem): void;
  removeRetryQueueRowsByReference(
    rows: readonly RetryQueueItem[],
  ): ReadonlyMap<string, number> | void;
  clearLocallyRemovedRetryItemIds(
    ids: Set<string>,
    ownerUserId?: string,
    capturedPendingTokens?: ReadonlyMap<string, number>,
  ): void;
  runQueueMutation<T>(mutation: () => Promise<T>): Promise<T>;
  persistNow(pendingRemovalIds?: ReadonlySet<string>): Promise<boolean>;
  saveToStorage(): void;
  getVisibleQueue(): RetryQueueItem[];
  getHiddenQueue(): RetryQueueItem[];
  restoreQueueViews(visible: RetryQueueItem[], hidden: RetryQueueItem[]): void;
  warn(message: string, data?: unknown): void;
}

/**
 * Explicit blocked-recovery exit for rows whose identity cannot be proven.
 *
 * Every read, archive and removal is bound to the owner session captured before the
 * slice started, to the same owner + queue id + operation id, and to the exact row
 * preimages captured here. A stale slice (owner switch / ABA / async refresh) never
 * touches the new owner's row, and removal is by reference, never by bare queue id.
 * A failed persist rolls the views back instead of leaving memory and disk divergent.
 */
export class RetryQueueUnprovableQuarantineController {
  private static readonly REASON = 'identity-unprovable-on-replay';

  constructor(private readonly options: RetryQueueUnprovableQuarantineOptions) {}

  shouldQuarantine(session: RetryQueueOwnerSessionToken, item: RetryQueueItem): boolean {
    const rows = this.selectSliceRows(session, item);
    if (rows.length === 0) return false;
    if (rows.length > 1) return true;
    return buildMutationFingerprint(rows[0]) === null || buildMutationFingerprint(item) === null;
  }

  async quarantine(
    runtime: RetryQueueSliceRuntime,
    item: RetryQueueItem,
    session: RetryQueueOwnerSessionToken,
  ): Promise<RetryQueueItemProcessResult> {
    if (!this.options.isOwnerSessionCurrent(session)) return 'break';
    const rows = this.selectSliceRows(session, item);
    if (rows.length === 0) return 'break';
    const preimages = rows.map(row => ({ item: row, fingerprint: buildMutationFingerprint(row) }));

    return this.options.runQueueMutation(async () => {
      if (!this.options.isOwnerSessionCurrent(session)) return 'break';
      if (!this.isSameSnapshot(session, item, preimages)) return 'break';

      let allConfirmed = true;
      for (const entry of preimages) {
        if (!this.options.isOwnerSessionCurrent(session)) return 'break';
        if (!this.options.quarantineLegacyRetryItem(entry.item, RetryQueueUnprovableQuarantineController.REASON, false)) {
          allConfirmed = false;
        }
      }

      if (!allConfirmed) {
        if (!this.options.isOwnerSessionCurrent(session)) return 'break';
        return this.blockUnconfirmedRows(session, item, preimages);
      }

      const removable = preimages.filter(entry => this.options.isRowStillCurrent(session, entry));
      if (removable.length !== preimages.length || !this.options.isOwnerSessionCurrent(session)) return 'break';

      const visibleBefore = [...this.options.getVisibleQueue()];
      const hiddenBefore = [...this.options.getHiddenQueue()];
      const removedIds = new Set(preimages.map(entry => entry.item.id));
      const capturedPendingTokens = this.options.removeRetryQueueRowsByReference(
        preimages.map(entry => entry.item),
      ) || undefined;
      let persisted = false;
      try {
        persisted = await this.options.persistNow(removedIds);
      } catch (error) {
        this.options.warn('重试项隔离移出持久化异常，保留原始证据', {
          queueItemId: item.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // The acknowledgement may arrive after an owner switch or ABA reload. Never restore
      // over the replaced session; a failed persist clears only the old session's tombstones.
      const sessionCurrent = this.options.isOwnerSessionCurrent(session);
      if (!persisted) {
        if (sessionCurrent) {
          this.options.restoreQueueViews(visibleBefore, hiddenBefore);
          this.clearRemovedIds(removedIds, undefined, capturedPendingTokens);
        } else {
          this.clearRemovedIds(removedIds, session.ownerUserId, capturedPendingTokens);
        }
        return 'break';
      }
      if (!sessionCurrent) return 'break';

      this.clearRemovedIds(removedIds, undefined, capturedPendingTokens);
      runtime.hadTerminalRemoval = true;
      this.options.warn('重试项身份不可证明，已隔离并移出活动队列', {
        queueItemId: item.id,
        type: item.type,
        dataId: item.data.id,
      });
      return 'continue';
    });
  }

  /** Keep every still-current row as non-executable evidence when archive is unconfirmed. */
  private clearRemovedIds(
    ids: Set<string>,
    ownerUserId?: string,
    capturedPendingTokens?: ReadonlyMap<string, number>,
  ): void {
    if (capturedPendingTokens && capturedPendingTokens.size > 0) {
      this.options.clearLocallyRemovedRetryItemIds(ids, ownerUserId, capturedPendingTokens);
    } else if (ownerUserId !== undefined) {
      this.options.clearLocallyRemovedRetryItemIds(ids, ownerUserId);
    } else {
      this.options.clearLocallyRemovedRetryItemIds(ids);
    }
  }

  private blockUnconfirmedRows(
    session: RetryQueueOwnerSessionToken,
    item: RetryQueueItem,
    preimages: ReadonlyArray<{ item: RetryQueueItem; fingerprint: string | null }>,
  ): RetryQueueItemProcessResult {
    for (const entry of preimages) {
      if (this.options.isRowStillCurrent(session, entry)) this.options.blockQueueItemFromExecution(entry.item);
    }
    this.options.saveToStorage();
    this.options.warn('重试项身份不可证明且隔离未确认，保留为非执行 evidence', {
      queueItemId: item.id,
      type: item.type,
      dataId: item.data.id,
    });
    return 'continue';
  }

  /** Rows this slice may act on: same session, owner, queue id and operation id. */
  private selectSliceRows(
    session: RetryQueueOwnerSessionToken,
    item: RetryQueueItem,
  ): RetryQueueItem[] {
    if (!this.options.isOwnerSessionCurrent(session)) return [];
    return this.options.getPersistedItems().filter(row =>
      row.id === item.id
      && row.operationId === item.operationId
      && this.options.resolveItemOwnerUserId(row) === session.ownerUserId);
  }

  private isSameSnapshot(
    session: RetryQueueOwnerSessionToken,
    item: RetryQueueItem,
    preimages: ReadonlyArray<{ item: RetryQueueItem; fingerprint: string | null }>,
  ): boolean {
    const currentRows = this.selectSliceRows(session, item);
    if (currentRows.length !== preimages.length) return false;
    if (!preimages.every(entry =>
      this.options.getVisibleQueue().includes(entry.item)
      || this.options.getHiddenQueue().includes(entry.item))) {
      return false;
    }
    return currentRows.every(row => preimages.some(entry => entry.item === row));
  }
}