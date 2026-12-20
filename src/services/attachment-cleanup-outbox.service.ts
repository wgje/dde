import { Injectable, OnDestroy, inject } from '@angular/core';
import { clear, createStore, del, entries, get, set } from 'idb-keyval';
import { SessionRuntimeResetRegistry } from './session-runtime-reset.service';
import { retireAttachmentObjectsBeforeDelete } from '../../supabase/functions/_shared/attachment-object-retirement';

export interface PendingAttachmentCleanupIdentity {
  ownerUserId: string;
  path: string;
  operationId: string;
}

export interface PendingAttachmentCleanupRecord extends PendingAttachmentCleanupIdentity {
  createdAt: string;
  sequence?: number;
  updatedAt: string;
  attemptCount: number;
  lastError?: string;
  /** Retained evidence; never inferred from the current flush option or legacy paths. */
  bucketName?: string;
}

export interface AttachmentCleanupSnapshot {
  schemaVersion: 1;
  ownerUserId: string;
  nextSequence: number | null;
  records: PendingAttachmentCleanupRecord[];
  legacyRecords: unknown[];
  readWindow: { startedAt: string; finishedAt: string };
}

export interface AttachmentCleanupEnqueueOptions {
  ownerUserId: string;
  operationId?: string;
  createdAt?: string;
  bucketName?: string;
}

export interface AttachmentCleanupFlushOptions {
  ownerUserId: string;
  batchSize?: number;
  bucketName?: string;
}

export interface AttachmentCleanupFlushResult {
  ok: boolean;
  deletedCount: number;
  remainingCount: number;
  errors: string[];
}

export interface AttachmentCleanupStorageClient {
  rpc?(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message?: string } | null }>;
  storage: {
    from(bucketName: string): {
      remove(paths: string[]): Promise<{ data: unknown; error: { message?: string } | null }>;
    };
  };
}

type AttachmentCleanupStorageBucket = ReturnType<AttachmentCleanupStorageClient['storage']['from']>;

interface AttachmentCleanupBatchResult {
  deletedCount: number;
  error?: string;
}

interface AttachmentCleanupFlushContext {
  ownerUserId: string;
  generation: number;
}

const ATTACHMENT_CLEANUP_DB_NAME = 'nanoflow-attachment-cleanup-outbox';
const ATTACHMENT_CLEANUP_STORE_NAME = 'pending-cleanups';
const STORE_KEY_VERSION = 'v2';
const LEGACY_FALLBACK_KEY_PREFIX = 'nanoflow.attachment-cleanup-outbox.';
const FALLBACK_KEY_PREFIX = `${LEGACY_FALLBACK_KEY_PREFIX}${STORE_KEY_VERSION}.`;
const DEFAULT_BUCKET_NAME = 'attachments';
const DEFAULT_BATCH_SIZE = 100;
const CLEANUP_SEQUENCE_KEY = 'v2:cleanup-sequence';
const CLEANUP_SEQUENCE_FALLBACK_KEY = `${LEGACY_FALLBACK_KEY_PREFIX}${STORE_KEY_VERSION}.cleanup-sequence`;
const UNSUPPORTED_ENQUEUE_BUCKET_ERROR = 'Attachment cleanup outbox supports only the attachments bucket';
const UNSUPPORTED_RECORD_BUCKET_ERROR =
  'Attachment cleanup outbox cannot replay records with an unsupported bucket; evidence retained';

function isSupportedRecordBucket(value: unknown): boolean {
  return value === undefined || value === DEFAULT_BUCKET_NAME;
}

function normalizeEnqueueBucket(value: unknown): typeof DEFAULT_BUCKET_NAME | undefined {
  if (value === undefined) return undefined;
  if (value === DEFAULT_BUCKET_NAME) return DEFAULT_BUCKET_NAME;
  throw new Error(UNSUPPORTED_ENQUEUE_BUCKET_ERROR);
}

const attachmentCleanupStore = createStore(
  ATTACHMENT_CLEANUP_DB_NAME,
  ATTACHMENT_CLEANUP_STORE_NAME,
);

@Injectable({ providedIn: 'root' })
export class AttachmentCleanupOutboxService implements OnDestroy {
  private readonly flushPendingCleanupsByOwner = new Map<
    string,
    Promise<AttachmentCleanupFlushResult>
  >();
  private runtimeGeneration = 0;
  private destroyed = false;
  private readonly unregisterSessionRuntimeReset = inject(
    SessionRuntimeResetRegistry,
    { optional: true },
  )?.register(
    'AttachmentCleanupOutboxService',
    () => this.invalidateRuntime(),
  ) ?? (() => undefined);

  ngOnDestroy(): void {
    this.destroyed = true;
    this.invalidateRuntime();
    this.unregisterSessionRuntimeReset();
  }

  async enqueuePaths(
    paths: string[],
    options: AttachmentCleanupEnqueueOptions,
  ): Promise<PendingAttachmentCleanupRecord[]> {
    this.requireOwnerUserId(options.ownerUserId);
    if (options.operationId !== undefined) {
      this.requireOperationId(options.operationId);
    }

    const created: PendingAttachmentCleanupRecord[] = [];
    const now = options.createdAt ?? new Date().toISOString();
    const normalizedPaths = this.normalizePaths(paths);
    this.requireOwnedPaths(normalizedPaths, options.ownerUserId);
    const bucketName = normalizeEnqueueBucket(options.bucketName);
    let sequence: number | null = null;
    for (const path of normalizedPaths) {
      const identity: PendingAttachmentCleanupIdentity = {
        ownerUserId: options.ownerUserId,
        path,
        operationId: options.operationId ?? crypto.randomUUID(),
      };
      const existing = await this.readStoredRecord(identity);
      if (existing) {
        if (!isSupportedRecordBucket(existing.bucketName)) {
          throw new Error(UNSUPPORTED_ENQUEUE_BUCKET_ERROR);
        }
        created.push(existing);
        continue;
      }

      sequence = sequence === null
        ? await this.nextCleanupSequence()
        : Math.max(sequence + 1, await this.nextCleanupSequence());
      const record: PendingAttachmentCleanupRecord = {
        ...identity,
        ...(bucketName === undefined ? {} : { bucketName }),
        sequence,
        createdAt: now,
        updatedAt: now,
        attemptCount: 0,
      };
      await this.writeRecord(record);
      await this.clearLegacyRecordForPath(path);
      created.push(record);
    }
    return created;
  }

  async listPendingCleanups(ownerUserId: string): Promise<PendingAttachmentCleanupRecord[]> {
    if (!this.isNonEmptyString(ownerUserId)) return [];

    const recordsByStorageKey = new Map<string, PendingAttachmentCleanupRecord>();
    for (const [storageKey, candidate] of await this.loadStoredEntries()) {
      if (storageKey === CLEANUP_SEQUENCE_KEY) continue;
      if (!this.isOwnerScopedRecord(candidate)) {
        await this.removeStorageKeySafely(storageKey);
        continue;
      }
      if (typeof storageKey !== 'string' || storageKey !== this.getStorageKey(candidate)) {
        await this.removeStorageKeySafely(storageKey);
        continue;
      }
      if (candidate.ownerUserId === ownerUserId) {
        recordsByStorageKey.set(storageKey, candidate);
      }
    }

    for (const record of this.loadAllFallbackRecords()) {
      if (record.ownerUserId !== ownerUserId) continue;
      const storageKey = this.getStorageKey(record);
      if (!recordsByStorageKey.has(storageKey)) {
        recordsByStorageKey.set(storageKey, record);
      }
    }

    return this.sortRecords(recordsByStorageKey.values());
  }

  /**
   * Non-destructive, owner-scoped export read. Legacy/unverified entries are returned
   * verbatim for inspection; this method never deletes or rewrites them.
   */
  async snapshotPendingCleanups(ownerUserId: string): Promise<AttachmentCleanupSnapshot> {
    const startedAt = new Date().toISOString();
    if (!this.isNonEmptyString(ownerUserId)) {
      return { schemaVersion: 1, ownerUserId, nextSequence: null, records: [], legacyRecords: [],
        readWindow: { startedAt, finishedAt: new Date().toISOString() } };
    }
    const records = new Map<string, PendingAttachmentCleanupRecord>();
    const legacyRecords: unknown[] = [];
    let nextSequence: number | null = this.readFallbackCleanupSequence() || null;
    for (const [storageKey, candidate] of await this.loadStoredEntries()) {
      if (storageKey === CLEANUP_SEQUENCE_KEY) {
        if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0) {
          nextSequence = Math.max(nextSequence ?? 0, candidate);
        }
        continue;
      }
      if (!this.isOwnerScopedRecord(candidate) || storageKey !== this.getStorageKey(candidate)) {
        legacyRecords.push({ storageKey: String(storageKey), raw: candidate });
        continue;
      }
      if (candidate.ownerUserId === ownerUserId) records.set(storageKey, candidate);
    }
    for (const storageKey of this.listFallbackKeys()) {
      if (storageKey === CLEANUP_SEQUENCE_FALLBACK_KEY) continue;
      if (!storageKey.startsWith(FALLBACK_KEY_PREFIX)) {
        legacyRecords.push({ storageKey, raw: this.readRawFallbackValue(storageKey) });
        continue;
      }
      const candidate = this.parseFallbackRecordAtKey(storageKey);
      if (!this.isOwnerScopedRecord(candidate) || storageKey !== this.getFallbackKey(candidate)) {
        legacyRecords.push({ storageKey, raw: this.readRawFallbackValue(storageKey) });
        continue;
      }
      if (candidate.ownerUserId === ownerUserId) {
        const key = this.getStorageKey(candidate);
        if (!records.has(key)) records.set(key, candidate);
      }
    }
    return {
      schemaVersion: 1,
      ownerUserId,
      nextSequence,
      records: this.sortRecords(records.values()),
      legacyRecords,
      readWindow: { startedAt, finishedAt: new Date().toISOString() },
    };
  }

  async removePendingCleanups(
    identities: PendingAttachmentCleanupIdentity[],
  ): Promise<void> {
    const uniqueIdentities = new Map<string, PendingAttachmentCleanupIdentity>();
    for (const identity of identities) {
      if (!this.hasIdentity(identity)) continue;
      uniqueIdentities.set(this.getStorageKey(identity), identity);
    }

    for (const identity of uniqueIdentities.values()) {
      try {
        await del(this.getStorageKey(identity), attachmentCleanupStore);
      } finally {
        this.removeFallbackRecord(identity);
      }
    }
  }

  async flushPendingCleanups(
    client: AttachmentCleanupStorageClient | null,
    options: AttachmentCleanupFlushOptions,
  ): Promise<AttachmentCleanupFlushResult> {
    if (!this.isNonEmptyString(options.ownerUserId)) {
      return this.buildUnavailableOwnerResult();
    }
    if (this.destroyed) {
      return this.buildCancelledResult(0);
    }

    const existing = this.flushPendingCleanupsByOwner.get(options.ownerUserId);
    if (existing) return existing;

    const context: AttachmentCleanupFlushContext = {
      ownerUserId: options.ownerUserId,
      generation: this.runtimeGeneration,
    };
    const flushPromise = this.flushPendingCleanupsInternal(client, options, context)
      .finally(() => {
        if (this.flushPendingCleanupsByOwner.get(options.ownerUserId) === flushPromise) {
          this.flushPendingCleanupsByOwner.delete(options.ownerUserId);
        }
      });
    this.flushPendingCleanupsByOwner.set(options.ownerUserId, flushPromise);
    return flushPromise;
  }

  async clearPendingCleanupsForTests(): Promise<void> {
    this.invalidateRuntime();
    try {
      await clear(attachmentCleanupStore).catch(() => undefined);
    } finally {
      this.clearFallbackRecords();
    }
  }

  private async flushPendingCleanupsInternal(
    client: AttachmentCleanupStorageClient | null,
    options: AttachmentCleanupFlushOptions,
    context: AttachmentCleanupFlushContext,
  ): Promise<AttachmentCleanupFlushResult> {
    const pending = await this.listPendingCleanups(context.ownerUserId);
    if (!this.isFlushCurrent(context)) return this.buildCancelledResult(pending.length);
    if (pending.length === 0) return this.buildSuccessResult(0, 0);

    const supportedRecords = pending.filter(record => isSupportedRecordBucket(record.bucketName));
    const hasUnsupportedRecords = supportedRecords.length !== pending.length;

    if (!client) {
      const message = 'Supabase client unavailable';
      await this.markRecordsFailed(supportedRecords, message, context);
      return {
        ok: false,
        deletedCount: 0,
        remainingCount: (await this.listPendingCleanups(context.ownerUserId)).length,
        errors: [
          message,
          ...(hasUnsupportedRecords ? [UNSUPPORTED_RECORD_BUCKET_ERROR] : []),
        ],
      };
    }

    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
    const errors: string[] = hasUnsupportedRecords ? [UNSUPPORTED_RECORD_BUCKET_ERROR] : [];
    let deletedCount = 0;
    if (supportedRecords.length > 0) {
      const bucket = client.storage.from(DEFAULT_BUCKET_NAME);
      for (let index = 0; index < supportedRecords.length; index += batchSize) {
        if (!this.isFlushCurrent(context)) break;
        const result = await this.flushCleanupBatch(
          client,
          bucket,
          supportedRecords.slice(index, index + batchSize),
          context,
        );
        deletedCount += result.deletedCount;
        if (result.error) errors.push(result.error);
      }
    }

    return {
      ok: errors.length === 0,
      deletedCount,
      remainingCount: (await this.listPendingCleanups(context.ownerUserId)).length,
      errors,
    };
  }

  private async flushCleanupBatch(
    client: AttachmentCleanupStorageClient,
    bucket: AttachmentCleanupStorageBucket,
    batch: PendingAttachmentCleanupRecord[],
    context: AttachmentCleanupFlushContext,
  ): Promise<AttachmentCleanupBatchResult> {
    const batchPaths = [...new Set(batch.map(record => record.path))];
    try {
      const retirement = await retireAttachmentObjectsBeforeDelete(
        client, batch, 'local-cleanup-replay', () => this.isFlushCurrent(context),
      );
      if (!retirement.ok) {
        await this.markRecordsFailed(batch, retirement.error, context);
        return { deletedCount: 0, error: retirement.error };
      }
      if (!this.isFlushCurrent(context)) return { deletedCount: 0 };
      const { error } = await bucket.remove(batchPaths);
      if (!this.isFlushCurrent(context)) return { deletedCount: 0 };
      if (error) {
        const message = error.message ?? 'Storage cleanup failed';
        await this.markRecordsFailed(batch, message, context);
        return { deletedCount: 0, error: message };
      }

      await this.removePendingCleanupsIfCurrent(batch, context);
      return { deletedCount: batchPaths.length };
    } catch (error) {
      if (!this.isFlushCurrent(context)) return { deletedCount: 0 };
      const message = error instanceof Error ? error.message : 'Storage cleanup failed';
      await this.markRecordsFailed(batch, message, context);
      return { deletedCount: 0, error: message };
    }
  }

  private async removePendingCleanupsIfCurrent(
    records: PendingAttachmentCleanupRecord[],
    context: AttachmentCleanupFlushContext,
  ): Promise<void> {
    for (const record of records) {
      if (!this.isFlushCurrent(context)) return;
      await this.removePendingCleanups([record]);
    }
  }

  private async markRecordsFailed(
    records: PendingAttachmentCleanupRecord[],
    error: string,
    context: AttachmentCleanupFlushContext,
  ): Promise<void> {
    const updatedAt = new Date().toISOString();
    for (const record of records) {
      if (!this.isFlushCurrent(context)) return;
      const current = await this.readStoredRecord(record);
      if (!this.isFlushCurrent(context) || !current) continue;
      await this.writeRecord({
        ...current,
        updatedAt,
        attemptCount: current.attemptCount + 1,
        lastError: error,
      });
    }
  }

  private async nextCleanupSequence(): Promise<number> {
    const current = Math.max(await this.readIndexedDbCleanupSequence(), this.readFallbackCleanupSequence());
    const next = current + 1;
    try {
      await set(CLEANUP_SEQUENCE_KEY, next, attachmentCleanupStore);
    } catch {
      // The localStorage copy below remains the fallback sequence authority.
    }
    this.writeFallbackCleanupSequence(next);
    return next;
  }

  private async readIndexedDbCleanupSequence(): Promise<number> {
    try {
      const stored = await get<unknown>(CLEANUP_SEQUENCE_KEY, attachmentCleanupStore);
      return typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0 ? stored : 0;
    } catch {
      return 0;
    }
  }

  private readFallbackCleanupSequence(): number {
    if (typeof localStorage === 'undefined') return 0;
    try {
      const stored = Number(localStorage.getItem(CLEANUP_SEQUENCE_FALLBACK_KEY));
      return Number.isSafeInteger(stored) && stored >= 0 ? stored : 0;
    } catch {
      return 0;
    }
  }

  private writeFallbackCleanupSequence(sequence: number): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(CLEANUP_SEQUENCE_FALLBACK_KEY, String(sequence));
    } catch {
      // The durable record itself still carries its assigned sequence.
    }
  }

  private async writeRecord(record: PendingAttachmentCleanupRecord): Promise<void> {
    const storageKey = this.getStorageKey(record);
    try {
      await set(storageKey, record, attachmentCleanupStore);
      this.removeFallbackRecord(record);
    } catch {
      this.saveFallbackRecord(record);
    }
  }

  private async readStoredRecord(
    identity: PendingAttachmentCleanupIdentity,
  ): Promise<PendingAttachmentCleanupRecord | null> {
    const storageKey = this.getStorageKey(identity);
    let candidate: unknown;
    try {
      candidate = await get<unknown>(storageKey, attachmentCleanupStore);
    } catch {
      candidate = undefined;
    }

    if (this.isOwnerScopedRecord(candidate) && this.matches(candidate, identity)) {
      return candidate;
    }
    if (candidate !== undefined) await this.removeStorageKeySafely(storageKey);
    return this.loadFallbackRecord(identity);
  }

  private sortRecords(records: Iterable<PendingAttachmentCleanupRecord>): PendingAttachmentCleanupRecord[] {
    return Array.from(records).sort((left, right) =>
      (left.sequence ?? Number.MAX_SAFE_INTEGER) - (right.sequence ?? Number.MAX_SAFE_INTEGER)
      || left.createdAt.localeCompare(right.createdAt)
      || left.path.localeCompare(right.path)
      || left.operationId.localeCompare(right.operationId));
  }

  private parseFallbackRecordAtKey(storageKey: string): unknown {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(storageKey);
    if (raw === null) return null;
    try { return JSON.parse(raw) as unknown; }
    catch { return undefined; }
  }

  private readRawFallbackValue(storageKey: string): unknown {
    if (typeof localStorage === 'undefined') return null;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw === null) return null;
      try { return JSON.parse(raw) as unknown; } catch { return raw; }
    } catch {
      return undefined;
    }
  }

  private async writeIndexedDbRecordOrFallback(record: PendingAttachmentCleanupRecord): Promise<void> {
    const storageKey = this.getStorageKey(record);
    try {
      await set(storageKey, record, attachmentCleanupStore);
      this.removeFallbackRecord(record);
    } catch {
      this.saveFallbackRecord(record);
    }
  }

  private async loadStoredEntries(): Promise<Array<[IDBValidKey, unknown]>> {
    try {
      return await entries<IDBValidKey, unknown>(attachmentCleanupStore);
    } catch {
      return [];
    }
  }

  private saveFallbackRecord(record: PendingAttachmentCleanupRecord): void {
    if (typeof localStorage === 'undefined') {
      throw new Error('Attachment cleanup fallback storage is unavailable');
    }
    localStorage.setItem(this.getFallbackKey(record), JSON.stringify(record));
  }

  private loadFallbackRecord(
    identity: PendingAttachmentCleanupIdentity,
  ): PendingAttachmentCleanupRecord | null {
    if (typeof localStorage === 'undefined') return null;
    return this.loadFallbackRecordAtKey(this.getFallbackKey(identity), identity);
  }

  private loadFallbackRecordAtKey(
    storageKey: string,
    identity?: PendingAttachmentCleanupIdentity,
  ): PendingAttachmentCleanupRecord | null {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return null;
      const candidate = JSON.parse(raw) as unknown;
      if (!this.isOwnerScopedRecord(candidate)) {
        localStorage.removeItem(storageKey);
        return null;
      }
      if (storageKey !== this.getFallbackKey(candidate) || (identity && !this.matches(candidate, identity))) {
        localStorage.removeItem(storageKey);
        return null;
      }
      return candidate;
    } catch {
      this.removeFallbackKey(storageKey);
      return null; // eslint-disable-line no-restricted-syntax -- malformed fallback data is quarantined
    }
  }

  private loadAllFallbackRecords(): PendingAttachmentCleanupRecord[] {
    if (typeof localStorage === 'undefined') return [];
    const records: PendingAttachmentCleanupRecord[] = [];
    for (const storageKey of this.listFallbackKeys()) {
      if (storageKey === CLEANUP_SEQUENCE_FALLBACK_KEY) continue;
      if (!storageKey.startsWith(FALLBACK_KEY_PREFIX)) {
        this.removeFallbackKey(storageKey);
        continue;
      }
      const record = this.loadFallbackRecordAtKey(storageKey);
      if (record) records.push(record);
    }
    return records;
  }

  private removeFallbackRecord(identity: PendingAttachmentCleanupIdentity): void {
    this.removeFallbackKey(this.getFallbackKey(identity));
  }

  private removeFallbackKey(storageKey: string): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // Unavailable fallback storage is already excluded from replay.
    }
  }

  private clearFallbackRecords(): void {
    for (const storageKey of this.listFallbackKeys()) {
      if (storageKey === CLEANUP_SEQUENCE_FALLBACK_KEY) continue;
      this.removeFallbackKey(storageKey);
    }
  }

  private listFallbackKeys(): string[] {
    if (typeof localStorage === 'undefined') return [];
    const keys: string[] = [];
    try {
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key?.startsWith(LEGACY_FALLBACK_KEY_PREFIX)) keys.push(key);
      }
    } catch {
      return [];
    }
    return keys;
  }

  private async clearLegacyRecordForPath(path: string): Promise<void> {
    await this.removeStorageKeySafely(path);
    this.removeFallbackKey(`${LEGACY_FALLBACK_KEY_PREFIX}${path}`);
  }

  private async removeStorageKeySafely(storageKey: IDBValidKey): Promise<void> {
    try {
      await del(storageKey, attachmentCleanupStore);
    } catch {
      // Invalid or unavailable legacy storage is already excluded from reads.
    }
  }

  private getStorageKey(identity: PendingAttachmentCleanupIdentity): string {
    return `${STORE_KEY_VERSION}:${JSON.stringify([
      identity.ownerUserId,
      identity.path,
      identity.operationId,
    ])}`;
  }

  private getFallbackKey(identity: PendingAttachmentCleanupIdentity): string {
    return `${FALLBACK_KEY_PREFIX}${encodeURIComponent(this.getStorageKey(identity))}`;
  }

  private normalizePaths(paths: string[]): string[] {
    return Array.from(new Set(paths.map(path => path.trim()).filter(path => path.length > 0)));
  }

  private isOwnerScopedRecord(candidate: unknown): candidate is PendingAttachmentCleanupRecord {
    if (!candidate || typeof candidate !== 'object') return false;
    const record = candidate as Partial<PendingAttachmentCleanupRecord>;
    return this.hasIdentity(record)
      && this.pathBelongsToOwner(record.path, record.ownerUserId)
      && this.isNonEmptyString(record.createdAt)
      && this.isNonEmptyString(record.updatedAt)
      && (record.sequence === undefined || (typeof record.sequence === 'number' && Number.isSafeInteger(record.sequence) && record.sequence > 0))
      && typeof record.attemptCount === 'number'
      && Number.isFinite(record.attemptCount)
      && record.attemptCount >= 0
      && (record.lastError === undefined || typeof record.lastError === 'string');
  }

  private matches(
    left: PendingAttachmentCleanupIdentity,
    right: PendingAttachmentCleanupIdentity,
  ): boolean {
    return left.ownerUserId === right.ownerUserId
      && left.path === right.path
      && left.operationId === right.operationId;
  }

  private hasIdentity<T extends Partial<PendingAttachmentCleanupIdentity>>(
    candidate: T,
  ): candidate is T & PendingAttachmentCleanupIdentity {
    return this.isNonEmptyString(candidate.ownerUserId)
      && this.isNonEmptyString(candidate.path)
      && this.isNonEmptyString(candidate.operationId);
  }

  private requireOwnerUserId(ownerUserId: string): void {
    if (!this.isNonEmptyString(ownerUserId)) {
      throw new Error('Attachment cleanup outbox requires ownerUserId');
    }
  }

  private requireOperationId(operationId: string): void {
    if (!this.isNonEmptyString(operationId)) {
      throw new Error('Attachment cleanup outbox requires a non-empty operationId');
    }
  }

  private requireOwnedPaths(paths: string[], ownerUserId: string): void {
    if (paths.some(path => !this.pathBelongsToOwner(path, ownerUserId))) {
      throw new Error('Attachment cleanup path owner does not match ownerUserId');
    }
  }

  private pathBelongsToOwner(path: string, ownerUserId: string): boolean {
    return path.split('/', 1)[0] === ownerUserId;
  }

  private isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
  }

  private isFlushCurrent(context: AttachmentCleanupFlushContext): boolean {
    return !this.destroyed && context.generation === this.runtimeGeneration;
  }

  private invalidateRuntime(): void {
    this.runtimeGeneration += 1;
    this.flushPendingCleanupsByOwner.clear();
  }

  private buildUnavailableOwnerResult(): AttachmentCleanupFlushResult {
    return {
      ok: false,
      deletedCount: 0,
      remainingCount: 0,
      errors: ['Attachment cleanup owner unavailable'],
    };
  }

  private buildCancelledResult(remainingCount: number): AttachmentCleanupFlushResult {
    return this.buildSuccessResult(0, remainingCount);
  }

  private buildSuccessResult(
    deletedCount: number,
    remainingCount: number,
  ): AttachmentCleanupFlushResult {
    return { ok: true, deletedCount, remainingCount, errors: [] };
  }
}
