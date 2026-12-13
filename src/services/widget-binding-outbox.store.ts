import { Inject, Injectable, InjectionToken, Optional } from '@angular/core';
import { openIndexedDBAdaptive } from '../utils/indexeddb-open';

const WIDGET_BINDING_OUTBOX_DB_NAME = 'nanoflow-widget-binding-outbox';
const WIDGET_BINDING_OUTBOX_DB_VERSION = 1;
const WIDGET_BINDING_OUTBOX_STORE_NAME = 'operations';

export type WidgetBindingOutboxOperationType = 'revoke-all';

/**
 * Why a queued command is no longer allowed to execute.
 * A reconciled command is preserved verbatim (operationId/createdAt/updatedAt) and
 * never resent; it exists for export, inspection and explanation.
 */
export type WidgetBindingOutboxReconciliationReason =
  | 'owner-mismatch'
  | 'session-fence-mismatch'
  | 'legacy-owner-unknown'
  | 'identity-fence-unavailable'
  | 'owner-changed-during-invoke';

export interface WidgetBindingOutboxReconciliation {
  reason: WidgetBindingOutboxReconciliationReason;
  detectedAt: string;
  /** Identity observed at the moment the mismatch was detected (never a token). */
  observedOwnerUserId: string | null;
  observedIdentityFence: string | null;
}

/** Owner boundary captured when the command is enqueued. */
export interface WidgetBindingOutboxCommandIdentity {
  ownerUserId: string;
  /** sha256 digest of the auth session identity; the raw JWT is never stored. */
  identityFence: string;
  fenceCapturedAt: string;
}

export interface WidgetBindingOutboxOperation {
  operationId: string;
  type: WidgetBindingOutboxOperationType;
  createdAt: string;
  updatedAt: string;
  attemptCount: number;
  /** Absent on legacy records written before owner fencing. */
  ownerUserId?: string;
  identityFence?: string;
  fenceCapturedAt?: string;
  /** Present once the command is quarantined; bars any further execution. */
  reconciliation?: WidgetBindingOutboxReconciliation;
  /** Set when the remote call returned success but the command could not be acked. */
  remoteRevokedAt?: string;
}

export interface WidgetBindingOutboxStoreOptions {
  dbProvider?: () => Promise<IDBDatabase | null>;
  storeName?: string;
}

export const WIDGET_BINDING_OUTBOX_STORE_OPTIONS =
  new InjectionToken<WidgetBindingOutboxStoreOptions>('WidgetBindingOutboxStoreOptions');

@Injectable({ providedIn: 'root' })
export class WidgetBindingOutboxStore {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly dbProvider: () => Promise<IDBDatabase | null>;
  private readonly storeName: string;

  constructor(
    @Optional() @Inject(WIDGET_BINDING_OUTBOX_STORE_OPTIONS) options: WidgetBindingOutboxStoreOptions | null = null,
  ) {
    this.storeName = options?.storeName ?? WIDGET_BINDING_OUTBOX_STORE_NAME;
    this.dbProvider = options?.dbProvider ?? (() => this.openDefaultDb());
  }

  /**
   * Enqueue one revoke-all command bound to an explicit owner identity.
   * Deduplicates only against another executable command for the SAME owner and
   * SAME session fence, so a legacy/quarantined record is never rewritten.
   */
  async enqueueRevokeAll(identity: WidgetBindingOutboxCommandIdentity): Promise<WidgetBindingOutboxOperation> {
    const db = await this.requireDb();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readwrite');
      const store = tx.objectStore(this.storeName);
      const getAllRequest = store.getAll();
      let operation: WidgetBindingOutboxOperation | null = null;

      getAllRequest.onsuccess = () => {
        const existing = (getAllRequest.result as WidgetBindingOutboxOperation[])
          .find(item => item.type === 'revoke-all'
            && item.reconciliation === undefined
            && item.remoteRevokedAt === undefined
            && item.ownerUserId === identity.ownerUserId
            && item.identityFence === identity.identityFence);
        if (existing) {
          operation = existing;
          return;
        }

        const now = new Date().toISOString();
        operation = {
          operationId: crypto.randomUUID(),
          type: 'revoke-all',
          createdAt: now,
          updatedAt: now,
          attemptCount: 0,
          ownerUserId: identity.ownerUserId,
          identityFence: identity.identityFence,
          fenceCapturedAt: identity.fenceCapturedAt,
        };
        const addRequest = store.add(operation);
        addRequest.onerror = () => reject(addRequest.error);
      };
      getAllRequest.onerror = () => reject(getAllRequest.error);
      tx.oncomplete = () => {
        if (!operation) {
          reject(new Error('Widget binding outbox enqueue did not complete'));
          return;
        }
        resolve(operation);
      };
      tx.onerror = () => reject(tx.error ?? getAllRequest.error);
      tx.onabort = () => reject(tx.error ?? getAllRequest.error);
    });
  }

  /** All records, including quarantined ones: inspection / export surface. */
  async readPending(): Promise<WidgetBindingOutboxOperation[]> {
    const db = await this.dbProvider();
    if (!db) {
      return [];
    }

    return new Promise((resolve, reject) => {
      const request = db.transaction(this.storeName, 'readonly')
        .objectStore(this.storeName)
        .getAll();

      request.onsuccess = () => {
        resolve((request.result as WidgetBindingOutboxOperation[])
          .slice()
          .sort((left, right) => left.createdAt.localeCompare(right.createdAt)));
      };
      request.onerror = () => reject(request.error);
    });
  }

  /** Persist a caller-built record verbatim (used for unidentified/quarantined intents). */
  async put(operation: WidgetBindingOutboxOperation): Promise<void> {
    const db = await this.requireDb();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readwrite');
      const request = tx.objectStore(this.storeName).put(operation);
      request.onerror = () => reject(request.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? request.error);
      tx.onabort = () => reject(tx.error ?? request.error);
    });
  }
  /** Record one failed execution attempt: increments attemptCount and updatedAt. */
  async markAttempt(operationId: string): Promise<void> {
    const db = await this.dbProvider();
    if (!db) {
      return;
    }

    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readwrite');
      const store = tx.objectStore(this.storeName);
      const request = store.get(operationId);

      request.onsuccess = () => {
        const operation = request.result as WidgetBindingOutboxOperation | undefined;
        if (!operation) {
          return;
        }

        store.put({
          ...operation,
          attemptCount: operation.attemptCount + 1,
          updatedAt: new Date().toISOString(),
        });
      };
      request.onerror = () => reject(request.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? request.error);
    });
  }

  /**
   * Quarantine a command without executing it again.
   * operationId, createdAt, updatedAt and every payload field stay untouched;
   * only the reconciliation block (and optional remote-revoked evidence) is added.
   */
  async markReconciliation(
    operationId: string,
    reconciliation: WidgetBindingOutboxReconciliation,
    options: { remoteRevokedAt?: string } = {},
  ): Promise<boolean> {
    const db = await this.dbProvider();
    if (!db) {
      return false;
    }

    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readwrite');
      const store = tx.objectStore(this.storeName);
      const request = store.get(operationId);
      let updated = false;

      request.onsuccess = () => {
        const operation = request.result as WidgetBindingOutboxOperation | undefined;
        if (!operation) {
          return;
        }

        store.put({
          ...operation,
          reconciliation: operation.reconciliation ?? reconciliation,
          ...(options.remoteRevokedAt && !operation.remoteRevokedAt
            ? { remoteRevokedAt: options.remoteRevokedAt }
            : {}),
        });
        updated = true;
      };
      request.onerror = () => reject(request.error);
      tx.oncomplete = () => resolve(updated);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? request.error);
    });
  }

  async delete(operationId: string): Promise<void> {
    const db = await this.dbProvider();
    if (!db) {
      return;
    }

    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.storeName, 'readwrite');
      const request = tx.objectStore(this.storeName).delete(operationId);
      let requestCompleted = false;

      request.onsuccess = () => {
        requestCompleted = true;
      };
      request.onerror = () => reject(request.error);
      tx.oncomplete = () => {
        if (requestCompleted) {
          resolve();
          return;
        }
        reject(new Error('Widget binding outbox delete did not complete'));
      };
      tx.onerror = () => reject(tx.error ?? request.error);
      tx.onabort = () => reject(tx.error ?? request.error);
    });
  }

  private openDefaultDb(): Promise<IDBDatabase> {
    this.dbPromise ??= openIndexedDBAdaptive({
      dbName: WIDGET_BINDING_OUTBOX_DB_NAME,
      targetVersion: WIDGET_BINDING_OUTBOX_DB_VERSION,
      requiredStores: [this.storeName],
      ensureStores: db => {
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: 'operationId' });
        }
      },
    });
    return this.dbPromise;
  }

  private async requireDb(): Promise<IDBDatabase> {
    const db = await this.dbProvider();
    if (!db) {
      throw new Error('Widget binding outbox IndexedDB not initialized');
    }
    return db;
  }
}
