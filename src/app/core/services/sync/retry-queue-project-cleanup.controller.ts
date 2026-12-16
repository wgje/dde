import { localBackupUiRestoreWriterQuiescence } from '../../../../services/local-backup-ui-restore-writer-quiescence.service';
import { buildMutationFingerprint } from './retry-queue-fingerprint';
import {
  getRetryQueueItemsForSelection,
  selectRetryItemIdsByProjectId,
} from './retry-queue-item-selectors.helpers';
import type {
  PersistedRetryQueueItem,
  RetryQueueItem,
  RetryQueueStorageLoadToken,
} from './retry-queue.types';

type RetryQueueConditionalCleanupOutcome = 'committed' | 'preimage-mismatch' | 'failed';

export interface RetryQueueProjectCleanupOptions {
  storeName: string;
  captureStorageLoadToken(): RetryQueueStorageLoadToken;
  isStorageLoadTokenCurrent(token: RetryQueueStorageLoadToken): boolean;
  isOwnerStorageLoadConfirmed(ownerUserId: string): boolean;
  resolveItemOwnerUserId(item: RetryQueueItem): string;
  initDb(): Promise<IDBDatabase | null>;
  getVisibleQueue(): readonly RetryQueueItem[];
  getHiddenQueue(): readonly RetryQueueItem[];
  isRetryQueueItemBlocked(item: RetryQueueItem): boolean;
  readPersistedItems(db: IDBDatabase): Promise<PersistedRetryQueueItem[] | null>;
  persistNow(): Promise<boolean>;
  removeRetryItemsDurably(
    itemIds: Set<string>,
    persistNow?: () => Promise<boolean>,
  ): Promise<boolean>;
  saveToStorage(): void;
}

/**
 * Durable, owner-bound project cleanup.
 *
 * Every persisted-only row is deleted only after proving a single owner-scoped preimage
 * inside the same readwrite transaction. Blocked and unprovable rows remain as evidence;
 * memory removal is delegated back to the queue service so its normal persist callback and
 * post-commit readback run unchanged.
 */
export class RetryQueueProjectCleanupController {
  constructor(private readonly options: RetryQueueProjectCleanupOptions) {}

  removeByProjectIdDurablyForOwner(
    projectId: string,
    ownerUserId: string,
  ): Promise<boolean> {
    return localBackupUiRestoreWriterQuiescence.runAsync(
      ownerUserId,
      'retry-queue',
      () => this.removeByProjectIdInContext(projectId, ownerUserId),
    );
  }

  private async removeByProjectIdInContext(
    projectId: string,
    ownerUserId: string,
  ): Promise<boolean> {
    const readToken = this.options.captureStorageLoadToken();
    if (!this.isProjectCleanupContextCurrent(readToken, ownerUserId)) {
      return false;
    }
    const db = await this.options.initDb();
    if (!db || !this.isProjectCleanupContextCurrent(readToken, ownerUserId)) {
      return false;
    }
    const persistedItems = await this.options.readPersistedItems(db);
    if (!persistedItems || !this.isProjectCleanupContextCurrent(readToken, ownerUserId)) {
      return false;
    }
    return this.removeByProjectIdFromSnapshot(db, persistedItems, projectId, ownerUserId);
  }

  private async removeByProjectIdFromSnapshot(
    db: IDBDatabase,
    persistedItems: readonly PersistedRetryQueueItem[],
    projectId: string,
    ownerUserId: string,
  ): Promise<boolean> {
    const memoryRows = getRetryQueueItemsForSelection(
      this.options.getVisibleQueue(),
      this.options.getHiddenQueue(),
    );
    const memoryItemIds = this.selectMemoryProjectCleanupIds(
      memoryRows,
      projectId,
      ownerUserId,
    );
    const persistedOnlyFingerprints = this.collectPersistedOnlyCleanupFingerprints(
      persistedItems,
      projectId,
      ownerUserId,
      memoryItemIds,
    );
    if (persistedOnlyFingerprints === null) {
      return false;
    }
    if (persistedOnlyFingerprints.size === 0 && memoryItemIds.size === 0) {
      return true;
    }
    if (persistedOnlyFingerprints.size > 0) {
      const outcome = await this.removePersistedProjectRowsConditionally(
        db,
        projectId,
        ownerUserId,
        persistedOnlyFingerprints,
        memoryItemIds,
      );
      if (outcome !== 'committed') {
        this.options.saveToStorage();
        return false;
      }
    }
    return this.finishMemoryProjectCleanup(projectId, ownerUserId, memoryItemIds);
  }

  private async finishMemoryProjectCleanup(
    projectId: string,
    ownerUserId: string,
    memoryItemIds: Set<string>,
  ): Promise<boolean> {
    if (memoryItemIds.size === 0) {
      try {
        return await this.persistProjectCleanup(projectId, ownerUserId);
      } catch {
        this.options.saveToStorage();
        return false;
      }
    }
    const committed = await this.options.removeRetryItemsDurably(
      memoryItemIds,
      () => this.persistProjectCleanup(projectId, ownerUserId),
    );
    if (!committed) {
      this.options.saveToStorage();
    }
    return committed;
  }

  private async persistProjectCleanup(
    projectId: string,
    ownerUserId: string,
  ): Promise<boolean> {
    const writeToken = this.options.captureStorageLoadToken();
    if (!this.isProjectCleanupContextCurrent(writeToken, ownerUserId)) {
      return false;
    }
    if (!await this.options.persistNow()) {
      return false;
    }
    if (!this.isProjectCleanupContextCurrent(writeToken, ownerUserId)) {
      return false;
    }
    const db = await this.options.initDb();
    if (!db || !this.isProjectCleanupContextCurrent(writeToken, ownerUserId)) {
      return false;
    }
    if (!this.isProjectCleanupContextCurrent(writeToken, ownerUserId)) {
      return false;
    }
    const persistedItems = await this.options.readPersistedItems(db);
    return persistedItems !== null
      && this.isProjectCleanupContextCurrent(writeToken, ownerUserId)
      && this.selectPersistedProjectCleanupItemIds(
        persistedItems,
        projectId,
        ownerUserId,
      ).size === 0;
  }

  private selectMemoryProjectCleanupIds(
    memoryRows: readonly RetryQueueItem[],
    projectId: string,
    ownerUserId: string,
  ): Set<string> {
    const ownerRows = memoryRows.filter(row => this.resolveRowOwner(row) === ownerUserId);
    const itemIds = selectRetryItemIdsByProjectId(ownerRows, projectId);
    // A blocked row is preserved evidence, not a cleanup target. Remove its queue
    // id from cleanup targets so later ID-keyed verification cannot delete it.
    for (const row of memoryRows) {
      if (this.options.isRetryQueueItemBlocked(row)) itemIds.delete(row.id);
    }
    return itemIds;
  }

  private selectPersistedProjectCleanupItemIds(
    items: readonly PersistedRetryQueueItem[],
    projectId: string,
    ownerUserId: string,
  ): Set<string> {
    return new Set(items
      .filter(item => this.isProjectCleanupRow(item, projectId, ownerUserId)
        && !this.options.isRetryQueueItemBlocked(item as RetryQueueItem))
      .map(item => item.id));
  }

  /**
   * Fingerprints for rows that exist only in durable storage, built in one scan.
   * The caller read these rows from IndexedDB in this same cleanup, so the values are
   * evidence captured from disk, not a value synthesised from the in-memory view.
   * Returns null when one target id carries duplicate rows, rows from diverging owners
   * or an unprovable payload: deleting that key could hit evidence this cleanup never
   * claimed, so the whole cleanup defers instead.
   */
  private collectPersistedOnlyCleanupFingerprints(
    items: readonly PersistedRetryQueueItem[],
    projectId: string,
    ownerUserId: string,
    memoryItemIds: ReadonlySet<string>,
  ): Map<string, string> | null {
    interface RowEvidence {
      occurrences: number;
      owners: Set<string>;
      targetFingerprints: Set<string | null>;
    }
    const evidenceById = new Map<string, RowEvidence>();
    let unkeyedTargetRow = false;
    for (const row of items) {
      if (this.options.isRetryQueueItemBlocked(row as RetryQueueItem)) continue;
      const target = this.isProjectCleanupRow(row, projectId, ownerUserId);
      const rawId = (row as { id?: unknown }).id;
      if (target && typeof rawId !== 'string') {
        unkeyedTargetRow = true;
        continue;
      }
      if (typeof rawId !== 'string') continue;
      let evidence = evidenceById.get(rawId);
      if (!evidence) {
        evidence = { occurrences: 0, owners: new Set<string>(), targetFingerprints: new Set() };
        evidenceById.set(rawId, evidence);
      }
      evidence.occurrences += 1;
      evidence.owners.add(this.resolveRowOwner(row) ?? '\u0000missing-owner');
      if (target) evidence.targetFingerprints.add(buildMutationFingerprint(row as RetryQueueItem));
    }
    if (unkeyedTargetRow) return null;
    const fingerprints = new Map<string, string>();
    for (const [itemId, evidence] of evidenceById) {
      if (evidence.targetFingerprints.size === 0 || memoryItemIds.has(itemId)) continue;
      // Two rows under one store key means the id is not a single unambiguous preimage,
      // and a cross-owner duplicate would make a delete-by-id target another owner.
      if (evidence.occurrences !== 1 || evidence.owners.size !== 1) return null;
      const [fingerprint] = evidence.targetFingerprints;
      if (evidence.targetFingerprints.size !== 1 || fingerprint === null) return null;
      fingerprints.set(itemId, fingerprint);
    }
    return fingerprints;
  }

  /**
   * Deletes persisted-only rows inside one readwrite transaction. IndexedDB serializes
   * readwrite transactions on the same store, so the on-disk preimage verified here is
   * still current when the deletes commit (request success alone is not a commit).
   * A project row this cleanup never read, or one whose payload changed since the read,
   * rejects the whole transaction instead of deleting anything by id.
   */
  private removePersistedProjectRowsConditionally(
    db: IDBDatabase,
    projectId: string,
    ownerUserId: string,
    expectedFingerprints: ReadonlyMap<string, string>,
    memoryItemIds: ReadonlySet<string>,
  ): Promise<RetryQueueConditionalCleanupOutcome> {
    return new Promise<RetryQueueConditionalCleanupOutcome>((resolve) => {
      let settled = false;
      // Set before every abort/error path so a completion handler can never report
      // 'committed' after a rejected preimage, even if abort() is unavailable.
      let abortVerdict: Exclude<RetryQueueConditionalCleanupOutcome, 'committed'> | null = null;
      const finish = (value: RetryQueueConditionalCleanupOutcome): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        const transaction = db.transaction(this.options.storeName, 'readwrite');
        const abortCleanup = (
          verdict: Exclude<RetryQueueConditionalCleanupOutcome, 'committed'>,
        ): void => {
          abortVerdict = verdict;
          try {
            transaction.abort();
          } catch {
            // The verdict above already forbids 'committed'; the completion handler
            // reports it even when the transaction cannot be aborted.
          }
        };
        const store = transaction.objectStore(this.options.storeName);
        transaction.oncomplete = () => finish(abortVerdict ?? 'committed');
        transaction.onerror = () => finish(abortVerdict ?? 'failed');
        transaction.onabort = () => finish(abortVerdict ?? 'failed');
        const request = store.getAll();
        request.onerror = () => {
          // The transaction handlers report the final verdict.
        };
        request.onsuccess = () => this.handleConditionalCleanupSnapshot(
          request,
          store,
          projectId,
          ownerUserId,
          expectedFingerprints,
          memoryItemIds,
          abortCleanup,
        );
      } catch {
        finish('failed');
      }
    });
  }

  private handleConditionalCleanupSnapshot(
    request: Pick<IDBRequest<unknown>, 'result'>,
    store: IDBObjectStore,
    projectId: string,
    ownerUserId: string,
    expectedFingerprints: ReadonlyMap<string, string>,
    memoryItemIds: ReadonlySet<string>,
    abortCleanup: (verdict: Exclude<RetryQueueConditionalCleanupOutcome, 'committed'>) => void,
  ): void {
    try {
      const verification = this.verifyPersistedCleanupRows(
        request.result,
        projectId,
        ownerUserId,
        expectedFingerprints,
        memoryItemIds,
      );
      if (verification.outcome !== null) {
        abortCleanup(verification.outcome);
        return;
      }
      for (const itemId of verification.verifiedIds) {
        const deleteRequest = store.delete(itemId) as IDBRequest<undefined> | undefined;
        if (deleteRequest && typeof deleteRequest === 'object') {
          // One failed delete must abort the whole transaction: a partially
          // deleted project must not be acknowledged as fully cleaned.
          deleteRequest.onerror = () => abortCleanup('failed');
        }
      }
    } catch {
      abortCleanup('failed');
    }
  }

  /**
   * Null outcome means every on-disk project row is accounted for and only verified
   * preimages may be deleted. Any other verdict aborts the transaction.
   */
  private verifyPersistedCleanupRows(
    rows: unknown,
    projectId: string,
    ownerUserId: string,
    expectedFingerprints: ReadonlyMap<string, string>,
    memoryItemIds: ReadonlySet<string>,
  ): { outcome: Exclude<RetryQueueConditionalCleanupOutcome, 'committed'> | null; verifiedIds: Set<string> } {
    if (!Array.isArray(rows)) {
      return { outcome: 'failed', verifiedIds: new Set() };
    }
    const verifiedIds = new Set<string>();
    for (const row of rows) {
      if (!this.isProjectCleanupRow(row, projectId, ownerUserId)) continue;
      if (this.options.isRetryQueueItemBlocked(row as RetryQueueItem)) continue;
      const itemId = (row as { id?: unknown }).id;
      if (typeof itemId !== 'string') {
        return { outcome: 'preimage-mismatch', verifiedIds: new Set() };
      }
      // The in-memory view removes these rows through its own persisted queue write.
      if (memoryItemIds.has(itemId)) continue;
      const expected = expectedFingerprints.get(itemId);
      // A project row this cleanup never read is a new exact semantic match.
      if (expected === undefined) {
        return { outcome: 'preimage-mismatch', verifiedIds: new Set() };
      }
      const currentFingerprint = buildMutationFingerprint(row as RetryQueueItem);
      if (currentFingerprint === null || currentFingerprint !== expected) {
        return { outcome: 'preimage-mismatch', verifiedIds: new Set() };
      }
      verifiedIds.add(itemId);
    }
    return { outcome: null, verifiedIds };
  }

  private isProjectCleanupRow(
    row: unknown,
    projectId: string,
    ownerUserId: string,
  ): boolean {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    if (this.resolveRowOwner(row) !== ownerUserId) return false;
    const record = row as Record<string, unknown>;
    const data = record['data'];
    const dataId = data !== null && typeof data === 'object'
      ? (data as Record<string, unknown>)['id']
      : undefined;
    return record['projectId'] === projectId
      || (record['type'] === 'project' && dataId === projectId);
  }

  private resolveRowOwner(row: unknown): string | null {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    return this.options.resolveItemOwnerUserId(row as RetryQueueItem);
  }

  private isProjectCleanupContextCurrent(
    token: RetryQueueStorageLoadToken,
    ownerUserId: string,
  ): boolean {
    return token.ownerUserId === ownerUserId
      && this.options.isStorageLoadTokenCurrent(token)
      && this.options.isOwnerStorageLoadConfirmed(ownerUserId);
  }
}
