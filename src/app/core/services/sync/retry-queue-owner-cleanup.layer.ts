import { localBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';
import { RetryQueueBase } from './retry-queue-base.service';
import {
  getRetryQueueItemsForSelection,
  selectConnectionRetryRemovalForDeletedTasks,
  selectRetryEntityRemoval,
  selectRetryItemIdsByEntityId,
  selectRetryItemIdsByProjectId,
} from './retry-queue-item-selectors.helpers';
import type { RetryQueueItem, RetryableEntityType } from './retry-queue.types';

/**
 * Owns queue cleanup paths that must stay owner-scoped and preserve blocked evidence.
 * Extracted from the items layer to keep its public API and inheritance stable.
 */
export abstract class RetryQueueOwnerCleanupLayer extends RetryQueueBase {

  /**
   * 移除队列中指定实体的待重试操作
   *
   * 用于跨队列去重：当 ActionQueue 收到同一实体的新操作时，
   * RetryQueue 中较旧的重试条目已过时，应移除以避免覆盖新数据
   *
   * @returns 是否成功移除
   */
  removeByEntity(type: RetryableEntityType, entityId: string): boolean { return localBackupUiRestoreWriterQuiescence.runSync(this.getCurrentOwnerUserId(), 'retry-queue', () => {
    const currentOwnerUserId = this.getCurrentOwnerUserId();
    const rows = this.getOwnerScopedCleanupRows(currentOwnerUserId)
      .filter(item => item.type === type && item.data.id === entityId);
    if (rows.length === 0) return false;

    this.removeCleanupRowsByReference(rows);
    this.logger.debug('跨队列去重：移除 RetryQueue 中的旧条目', {
      type,
      entityId,
      sourceUserId: currentOwnerUserId,
    });
    return true;
  }); }

  removeByEntityForOwner(type: RetryableEntityType, entityId: string, ownerUserId: string): boolean { return localBackupUiRestoreWriterQuiescence.runSync(ownerUserId, 'retry-queue', () => {
    const rows = this.getOwnerScopedCleanupRows(ownerUserId).filter(item =>
      item.type === type && item.data.id === entityId);
    if (rows.length === 0) return false;

    this.removeCleanupRowsByReference(rows);
    this.logger.debug('按捕获 owner 移除 RetryQueue 中的旧条目', { type, entityId, sourceUserId: ownerUserId });
    return true;
  }); }

  /**
   * 移除所有匹配的项
   */
  removeByEntityId(entityId: string): void { return localBackupUiRestoreWriterQuiescence.runSync(this.getCurrentOwnerUserId(), 'retry-queue', () => {
    const rows = this.getOwnerScopedCleanupRows(this.getCurrentOwnerUserId());
    const itemIds = selectRetryItemIdsByEntityId(rows, entityId);
    this.removeCleanupRowsByReference(rows.filter(item => itemIds.has(item.id)));
  }); }

  /** 移除指定项目相关的所有待重试项，用于冲突解决后的旧 mutation 收口 */
  removeByProjectId(projectId: string): number { return localBackupUiRestoreWriterQuiescence.runSync(this.getCurrentOwnerUserId(), 'retry-queue', () => {
    const rows = this.getOwnerScopedCleanupRows(this.getCurrentOwnerUserId());
    const itemIds = selectRetryItemIdsByProjectId(rows, projectId);
    this.removeCleanupRowsByReference(rows.filter(item => itemIds.has(item.id)));
    return itemIds.size;
  }); }

  removeByProjectIdForOwner(projectId: string, sourceUserId?: string): number { return localBackupUiRestoreWriterQuiescence.runSync(sourceUserId ?? this.getCurrentOwnerUserId(), 'retry-queue', () => {
    const ownerUserId = sourceUserId ?? this.getCurrentOwnerUserId();
    const rows = this.getOwnerScopedCleanupRows(ownerUserId);
    const itemIds = selectRetryItemIdsByProjectId(rows, projectId);
    this.removeCleanupRowsByReference(rows.filter(item => itemIds.has(item.id)));
    return itemIds.size;
  }); }

  removeByEntities(type: RetryableEntityType, entityIds: string[]): string[] { return localBackupUiRestoreWriterQuiescence.runSync(this.getCurrentOwnerUserId(), 'retry-queue', () => {
    const rows = this.getOwnerScopedCleanupRows(this.getCurrentOwnerUserId());
    const selection = selectRetryEntityRemoval(rows, type, entityIds);
    this.removeCleanupRowsByReference(rows.filter(item => selection.itemIds.has(item.id)));
    return selection.removedEntityIds;
  }); }

  removeProjectRetriesForOwner(projectId: string, sourceUserId?: string): number { return localBackupUiRestoreWriterQuiescence.runSync(sourceUserId ?? this.getCurrentOwnerUserId(), 'retry-queue', () => {
    const ownerUserId = sourceUserId ?? this.getCurrentOwnerUserId();
    const rows = this.getOwnerScopedCleanupRows(ownerUserId);
    const itemIds = new Set(
      rows
        .filter(item => item.type === 'project' && item.data.id === projectId)
        .map(item => item.id),
    );
    this.removeCleanupRowsByReference(rows.filter(item => itemIds.has(item.id)));
    return itemIds.size;
  }); }

  hasProjectRetryForOwner(projectId: string, sourceUserId?: string): boolean {
    const ownerUserId = sourceUserId ?? this.getCurrentOwnerUserId();
    return this.getRowsForResolvedOwner(ownerUserId)
      .some(item => item.type === 'project' && item.data.id === projectId);
  }

  getProjectRetryTaskIdsToDeleteForOwner(projectId: string, sourceUserId?: string): string[] | undefined {
    const ownerUserId = sourceUserId ?? this.getCurrentOwnerUserId();
    const retryItem = this.getRowsForResolvedOwner(ownerUserId)
      .find(item => item.type === 'project' && item.data.id === projectId);
    return retryItem?.taskIdsToDelete ? [...retryItem.taskIdsToDelete] : undefined;
  }

  removeConnectionsReferencingTasks(projectId: string, taskIds: string[]): string[] { return localBackupUiRestoreWriterQuiescence.runSync(this.getCurrentOwnerUserId(), 'retry-queue', () => {
    const rows = this.getOwnerScopedCleanupRows(this.getCurrentOwnerUserId());
    const selection = selectConnectionRetryRemovalForDeletedTasks(rows, projectId, taskIds);
    this.removeCleanupRowsByReference(rows.filter(item => selection.itemIds.has(item.id)));
    return selection.removedConnectionIds;
  }); }

  private getRowsForResolvedOwner(ownerUserId: string): RetryQueueItem[] {
    return getRetryQueueItemsForSelection(this.queue, this.hiddenQueueItems)
      .filter(item => this.resolveItemOwnerUserId(item) === ownerUserId);
  }

  private getOwnerScopedCleanupRows(ownerUserId: string): RetryQueueItem[] {
    return this.excludeBlockedRetryQueueItems(this.getRowsForResolvedOwner(ownerUserId));
  }

  private removeCleanupRowsByReference(rows: readonly RetryQueueItem[]): void {
    if (rows.length === 0) return;
    this.removeRetryQueueRowsByReference(rows);
    this.saveToStorage();
  }

  /**
   * 清理过期和超过重试限制的项
   */
  cleanExpired(): number { return localBackupUiRestoreWriterQuiescence.runSync(this.getCurrentOwnerUserId(), 'retry-queue', () => {
    const now = Date.now();
    const originalTotal = this.queue.length + this.hiddenQueueItems.length;

    const shouldKeep = (item: RetryQueueItem): boolean => {
      // Blocked/unprovable evidence has no automatic recovery path; expiration must
      // not silently delete it before explicit export or repair.
      if (this.isRetryQueueItemBlocked(item)) return true;
      const isExpired = now - item.createdAt > this.MAX_ITEM_AGE;
      const isMaxRetried = item.retryCount >= this.MAX_RETRIES;

      if (isExpired) {
        this.logger.debug('清理过期项', {
          type: item.type,
          id: item.data.id,
          ageHours: Math.floor((now - item.createdAt) / 1000 / 60 / 60)
        });
        return false;
      }

      if (isMaxRetried) {
        this.logger.debug('清理超过重试限制的项', {
          type: item.type,
          id: item.data.id,
          retryCount: item.retryCount
        });
        return false;
      }

      return true;
    };

    const rowsToRemove = [...new Set([...this.queue, ...this.hiddenQueueItems])]
      .filter(item => !shouldKeep(item));
    if (rowsToRemove.length === 0) return 0;

    // Remove by exact row references so durable/fallback merges can distinguish the
    // expired operation from a newer operation that happens to reuse its queue id.
    this.removeCleanupRowsByReference(rowsToRemove);
    const cleaned = originalTotal - (this.queue.length + this.hiddenQueueItems.length);
    if (cleaned > 0) {
      this.logger.info('清理队列', {
        cleaned,
        remaining: this.queue.length,
        hiddenRemaining: this.hiddenQueueItems.length,
      });
    }

    return cleaned;
  }); }
}
