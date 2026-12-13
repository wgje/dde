export const OFFLINE_COMMAND_STORE_SCHEMA_VERSION = 1 as const;
export const OFFLINE_COMMAND_STORE_DB_NAME = 'nanoflow-offline-command-store';
export const OFFLINE_COMMAND_STORE_DB_VERSION = 2;

export const OFFLINE_COMMAND_STORE_NAMES = {
  projections: 'projections',
  commands: 'commands',
  audits: 'audits',
  quarantine: 'quarantine',
  conflictEvidence: 'conflict_evidence',
} as const;

export type OfflineCommandStoreCommandStatus =
  | 'pending'
  | 'sent'
  | 'acked'
  | 'unknown'
  | 'superseded'
  | 'rejected';

export interface OfflineProjectionRecord<T = unknown> {
  key: string;
  ownerUserId: string;
  entityType: string;
  entityId: string;
  value: T;
  version: number;
  updatedAt: string;
  tombstone?: boolean;
  schemaVersion: typeof OFFLINE_COMMAND_STORE_SCHEMA_VERSION;
}

export interface OfflineCommandRecord<T = unknown> {
  key: string;
  ownerUserId: string;
  operationId: string;
  entityType: string;
  entityId: string;
  command: T;
  status: OfflineCommandStoreCommandStatus;
  createdAt: string;
  updatedAt: string;
  schemaVersion: typeof OFFLINE_COMMAND_STORE_SCHEMA_VERSION;
}

export interface OfflineAuditRecord {
  key: string;
  ownerUserId: string;
  operationId: string;
  entityType: string;
  entityId: string;
  operation: string;
  localTimestamp: string;
  updatedAtBaseline?: string;
  queueResult?: string;
  conflictDecision?: string;
  conflictEvidenceKeys?: string[];
  lastSyncTimeEffect?: string;
  /** Remote replay outcome retained for explainability and unknown-outcome recovery. */
  remoteDecision?: string;
  /** Raw remote response retained as JSON-safe evidence. */
  remoteResponse?: unknown;
  /** Server timestamp returned by an acknowledged replay, when available. */
  serverUpdatedAt?: string;
  schemaVersion: typeof OFFLINE_COMMAND_STORE_SCHEMA_VERSION;
}

export interface OfflineConflictEvidenceRecord<T = unknown> {
  key: string;
  ownerUserId: string;
  conflictId: string;
  entityType: string;
  entityId: string;
  losingOperationId: string;
  winningOperationId: string;
  evidence: T;
  capturedAt: string;
  schemaVersion: typeof OFFLINE_COMMAND_STORE_SCHEMA_VERSION;
}

export interface OfflineQuarantineRecord {
  key: string;
  ownerUserId: string | null;
  reason: string;
  raw: unknown;
  quarantinedAt: string;
  schemaVersion: typeof OFFLINE_COMMAND_STORE_SCHEMA_VERSION;
}

export interface OfflineCommandStoreWrite<TCommand = unknown, TProjection = unknown> {
  ownerUserId: string;
  /** When set, write only if the stored projection still matches this preimage. */
  expectedProjection?: OfflineProjectionRecord<TProjection> | null;
  projection: Omit<OfflineProjectionRecord<TProjection>, 'key' | 'schemaVersion'> & {
    key?: string;
  };
  command: Omit<OfflineCommandRecord<TCommand>, 'key' | 'schemaVersion'> & {
    key?: string;
  };
  audit: Omit<OfflineAuditRecord, 'key' | 'schemaVersion'> & { key?: string };
  conflictEvidence?: Array<Omit<OfflineConflictEvidenceRecord, 'key' | 'schemaVersion'> & { key?: string }>;
}

export interface OfflineCommandStoreExport<TCommand = unknown, TProjection = unknown> {
  schemaVersion: typeof OFFLINE_COMMAND_STORE_SCHEMA_VERSION;
  ownerUserId: string;
  projections: Array<OfflineProjectionRecord<TProjection>>;
  commands: Array<OfflineCommandRecord<TCommand>>;
  audits: Array<OfflineAuditRecord>;
  quarantine: Array<OfflineQuarantineRecord>;
  /** Absent in pre-evidence exports; restore must preserve current evidence when omitted. */
  conflictEvidence?: Array<OfflineConflictEvidenceRecord>;
}

export interface OfflineCommandReplayQuarantineEvidence {
  readonly reason: string;
  readonly raw: unknown;
  readonly quarantinedAt: string;
  readonly key?: string;
}

export interface OfflineQuarantineReconcileInput {
  candidate: OfflineQuarantineRecord;
  identityKeys: readonly string[];
  /** Must be synchronous and loss-aware; throwing aborts the write. */
  equivalentEvidence: (
    retained: OfflineQuarantineRecord,
    incoming: OfflineQuarantineRecord,
  ) => boolean;
}

export type OfflineQuarantineReconcileResult =
  | { status: 'inserted'; record: OfflineQuarantineRecord }
  | { status: 'existing'; record: OfflineQuarantineRecord }
  | { status: 'conflict'; record: OfflineQuarantineRecord };

export type OfflineQuarantineAtomicWriteErrorCode =
  | 'QUARANTINE_ATOMICITY_UNAVAILABLE'
  | 'QUARANTINE_EVIDENCE_NOT_LOSSLESS'
  | 'QUARANTINE_READBACK_MISMATCH';

export class OfflineQuarantineAtomicWriteError extends Error {
  readonly name = 'OfflineQuarantineAtomicWriteError';

  constructor(
    readonly code: OfflineQuarantineAtomicWriteErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

export interface OfflineCommandReplayUpdate {
  readonly ownerUserId: string;
  readonly operationId: string;
  readonly status: OfflineCommandStoreCommandStatus;
  readonly updatedAt?: string;
  readonly decision?: string;
  readonly rawResponse?: unknown;
  readonly serverUpdatedAt?: string;
  readonly lastSyncTimeEffect?: string;
  /** Reject the update when the stored command no longer has this status. */
  readonly expectedStatus?: OfflineCommandStoreCommandStatus;
  /** Optional quarantine evidence committed atomically with status and audit. */
  readonly quarantineEvidence?: OfflineCommandReplayQuarantineEvidence;
}

export interface OfflineCommandStoreOptions {
  dbName?: string;
  dbVersion?: number;
  storage?: Storage;
  indexedDb?: IDBFactory;
  locks?: LockManager;
  now?: () => string;
  idFactory?: () => string;
}

export type OfflineCommandLocalCommitResult<TCommand, TProjection> =
  | { readonly kind: 'written' }
  | {
    readonly kind: 'already-recorded';
    readonly command: OfflineCommandRecord<TCommand>;
    readonly projection: OfflineProjectionRecord<TProjection> | null;
  }
  | {
    readonly kind: 'projection-changed';
    readonly projection: OfflineProjectionRecord<TProjection> | null;
  };

export interface OfflineCommandStore {
  init(): Promise<void>;
  commitLocalChange<TCommand, TProjection>(
    input: OfflineCommandStoreWrite<TCommand, TProjection>,
  ): Promise<OfflineCommandLocalCommitResult<TCommand, TProjection>>;
  getProjection<TProjection>(ownerUserId: string, key: string): Promise<OfflineProjectionRecord<TProjection> | null>;
  putProjection<TProjection>(record: Omit<OfflineProjectionRecord<TProjection>, 'schemaVersion'>): Promise<void>;
  updateProjection<TProjection>(
    ownerUserId: string,
    key: string,
    update: ProjectionUpdate<TProjection>,
  ): Promise<boolean>;
  listProjections<TProjection>(ownerUserId: string): Promise<Array<OfflineProjectionRecord<TProjection>>>;
  listCommands<TCommand>(
    ownerUserId: string,
    status?: OfflineCommandStoreCommandStatus,
  ): Promise<Array<OfflineCommandRecord<TCommand>>>;
  /** Atomically records remote replay status on the command and its audit row. */
  updateReplayResult<TCommand>(update: OfflineCommandReplayUpdate): Promise<OfflineCommandRecord<TCommand> | null>;
  getAudit(ownerUserId: string, operationId: string): Promise<OfflineAuditRecord | null>;
  quarantine(input: Omit<OfflineQuarantineRecord, 'key' | 'schemaVersion'> & { key?: string }): Promise<void>;
  quarantineIfAbsentOrEqual?(input: OfflineQuarantineReconcileInput): Promise<OfflineQuarantineReconcileResult>;
  listConflictEvidence(ownerUserId: string): Promise<Array<OfflineConflictEvidenceRecord>>;
  exportOwner<TCommand, TProjection>(ownerUserId: string): Promise<OfflineCommandStoreExport<TCommand, TProjection>>;
  restoreOwner<TCommand, TProjection>(payload: OfflineCommandStoreExport<TCommand, TProjection>): Promise<void>;
}

export type OfflineCommandStoreLocalStorageState =
  | 'absent'
  | 'valid'
  | 'malformed-json'
  | 'unsupported-schema'
  | 'invalid-shape';

export interface OfflineCommandStoreLocalStorageInspection {
  readonly storageKey: string;
  readonly present: boolean;
  /** Exact localStorage string. Never parsed, cloned, or normalized. */
  readonly raw: string | null;
  readonly state: OfflineCommandStoreLocalStorageState;
}

export function getOfflineCommandStoreLocalStorageKey(dbName: string = OFFLINE_COMMAND_STORE_DB_NAME): string {
  return `${dbName}:local-storage`;
}

type ProjectionUpdate<TProjection> = (
  current: OfflineProjectionRecord<TProjection> | null,
) => Omit<OfflineProjectionRecord<TProjection>, 'schemaVersion'> | null;

function prepareProjectionUpdate<TProjection>(
  ownerUserId: string,
  key: string,
  current: OfflineProjectionRecord<TProjection> | undefined,
  update: ProjectionUpdate<TProjection>,
): OfflineProjectionRecord<TProjection> | null {
  if (!ownerUserId || !key.startsWith(`${ownerUserId}:projection:`)
      || (current && current.ownerUserId !== ownerUserId)) {
    throw new Error('Offline projection owner mismatch');
  }
  const next = update(current ?? null);
  if (!next) return null;
  if (next.ownerUserId !== ownerUserId || next.key !== key) {
    throw new Error('Offline projection owner or key mismatch');
  }
  return withSchemaVersion(next);
}

function projectionKey(ownerUserId: string, entityType: string, entityId: string): string {
  return `${ownerUserId}:projection:${entityType}:${entityId}`;
}

function commandKey(ownerUserId: string, operationId: string): string {
  return `${ownerUserId}:command:${operationId}`;
}

function auditKey(ownerUserId: string, operationId: string): string {
  return `${ownerUserId}:audit:${operationId}`;
}

function quarantineKey(ownerUserId: string | null, idFactory: () => string): string {
  return `${ownerUserId ?? 'unknown'}:quarantine:${idFactory()}`;
}

function isQuarantineVisibleToOwner(record: OfflineQuarantineRecord, ownerUserId: string): boolean {
  return record.ownerUserId === null || record.ownerUserId === ownerUserId;
}

function conflictEvidenceKey(ownerUserId: string, conflictId: string): string {
  return `${ownerUserId}:conflict:${conflictId}`;
}

function withSchemaVersion<T extends object>(value: T): T & { schemaVersion: typeof OFFLINE_COMMAND_STORE_SCHEMA_VERSION } {
  return { ...value, schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION };
}

function assertOwnerConsistency<TCommand, TProjection>(input: OfflineCommandStoreWrite<TCommand, TProjection>): void {
  if (input.projection.ownerUserId !== input.ownerUserId
    || input.command.ownerUserId !== input.ownerUserId
    || input.audit.ownerUserId !== input.ownerUserId
    || (input.conflictEvidence ?? []).some(item => item.ownerUserId !== input.ownerUserId)) {
    throw new Error('Offline command store owner mismatch');
  }
}


function prepareLocalChange<TCommand, TProjection>(input: OfflineCommandStoreWrite<TCommand, TProjection>) {
  assertOwnerConsistency(input);
  const projection = withSchemaVersion({
    ...input.projection,
    key: input.projection.key ?? projectionKey(input.ownerUserId, input.projection.entityType, input.projection.entityId),
  });
  const command = withSchemaVersion({
    ...input.command,
    key: input.command.key ?? commandKey(input.ownerUserId, input.command.operationId),
  });
  const audit = withSchemaVersion({
    ...input.audit,
    key: input.audit.key ?? auditKey(input.ownerUserId, input.audit.operationId),
  });
  const conflictEvidence = (input.conflictEvidence ?? []).map(item => withSchemaVersion({
    ...item,
    key: item.key ?? conflictEvidenceKey(input.ownerUserId, item.conflictId),
  }));
  return { projection, command, audit, conflictEvidence };
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + stableJson(record[key])).join(',') + '}';
}

function projectionMatches<TProjection>(
  actual: OfflineProjectionRecord<TProjection> | undefined,
  expected: OfflineProjectionRecord<TProjection> | null,
): boolean {
  return expected === null
    ? actual === undefined
    : actual !== undefined && stableJson(actual) === stableJson(expected);
}

function assertStoredProjectionOwner<TProjection>(
  projection: OfflineProjectionRecord<TProjection> | undefined,
  ownerUserId: string,
): void {
  if (projection && projection.ownerUserId !== ownerUserId) {
    throw new Error('Offline projection owner mismatch');
  }
}

function operationIdentity(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return stableJson(value);
  const record = { ...(value as Record<string, unknown>) };
  delete record.status;
  delete record.decision;
  delete record.rawResponse;
  delete record.serverUpdatedAt;
  return stableJson(record);
}

function assertOperationIdempotent<T>(existing: OfflineCommandRecord<T>, incoming: OfflineCommandRecord<T>): void {
  if (existing.ownerUserId !== incoming.ownerUserId || existing.operationId !== incoming.operationId || existing.entityType !== incoming.entityType || existing.entityId !== incoming.entityId || operationIdentity(existing.command) !== operationIdentity(incoming.command)) {
    throw new Error('Offline command operationId collision');
  }
}
function applyReplayUpdate<TCommand>(
  record: OfflineCommandRecord<TCommand>,
  update: OfflineCommandReplayUpdate,
  now: string,
): OfflineCommandRecord<TCommand> {
  const command = record.command && typeof record.command === 'object' && !Array.isArray(record.command)
    ? { ...(record.command as Record<string, unknown>), status: update.status,
        ...(update.decision === undefined ? {} : { decision: update.decision }),
        ...(update.rawResponse === undefined ? {} : { rawResponse: update.rawResponse }) }
    : record.command;
  return { ...record, status: update.status, updatedAt: update.updatedAt ?? now, command: command as TCommand };
}

function assertQuarantineReconcileInput(input: OfflineQuarantineReconcileInput): void {
  const candidate = input.candidate;
  if (!candidate || typeof candidate !== 'object') {
    throw new Error('Offline quarantine candidate must be an object');
  }
  if (typeof candidate.key !== 'string' || candidate.key.length === 0) {
    throw new Error('Offline quarantine candidate key is required');
  }
  if (candidate.ownerUserId !== null
    && (typeof candidate.ownerUserId !== 'string' || candidate.ownerUserId.length === 0)) {
    throw new Error('Offline quarantine candidate owner is invalid');
  }
  if (typeof candidate.reason !== 'string' || candidate.reason.length === 0) {
    throw new Error('Offline quarantine candidate reason is required');
  }
  if (typeof candidate.quarantinedAt !== 'string' || candidate.quarantinedAt.length === 0) {
    throw new Error('Offline quarantine candidate timestamp is required');
  }
  if (candidate.schemaVersion !== OFFLINE_COMMAND_STORE_SCHEMA_VERSION) {
    throw new Error('Offline quarantine candidate schema version is invalid');
  }
  if (!Array.isArray(input.identityKeys)
    || input.identityKeys.some(key => typeof key !== 'string' || key.length === 0)) {
    throw new Error('Offline quarantine identity keys are invalid');
  }
  if (typeof input.equivalentEvidence !== 'function') {
    throw new Error('Offline quarantine equivalentEvidence callback is required');
  }
}

function quarantineIdentityKeys(input: OfflineQuarantineReconcileInput): Set<string> {
  return new Set([input.candidate.key, ...input.identityKeys]);
}

function reconcileQuarantineRecords(
  input: OfflineQuarantineReconcileInput,
  records: readonly OfflineQuarantineRecord[],
): OfflineQuarantineReconcileResult {
  const candidate = input.candidate;
  const identityKeys = quarantineIdentityKeys(input);
  const samePhysicalKey = records.filter(record => record.key === candidate.key);
  for (const record of samePhysicalKey) {
    if (record.ownerUserId !== candidate.ownerUserId) {
      return { status: 'conflict', record };
    }
  }
  const sameIdentity = records.filter(record => (
    record.ownerUserId === candidate.ownerUserId && identityKeys.has(record.key)
  ));
  if (sameIdentity.length === 0) return { status: 'inserted', record: candidate };
  for (const record of sameIdentity) {
    if (!input.equivalentEvidence(record, candidate)) {
      return { status: 'conflict', record };
    }
  }
  const earliest = sameIdentity.reduce((left, right) => (
    right.quarantinedAt < left.quarantinedAt
    || (right.quarantinedAt === left.quarantinedAt && right.key.localeCompare(left.key) < 0)
      ? right
      : left
  ));
  return { status: 'existing', record: earliest };
}

function assertQuarantineReadback(
  candidate: OfflineQuarantineRecord,
  readback: OfflineQuarantineRecord | undefined | null,
  equivalentEvidence: OfflineQuarantineReconcileInput['equivalentEvidence'],
): OfflineQuarantineRecord {
  if (!readback
    || readback.key !== candidate.key
    || readback.ownerUserId !== candidate.ownerUserId
    || readback.schemaVersion !== candidate.schemaVersion
    || readback.reason !== candidate.reason
    || readback.quarantinedAt !== candidate.quarantinedAt
    || !equivalentEvidence(candidate, readback)) {
    throw new OfflineQuarantineAtomicWriteError(
      'QUARANTINE_READBACK_MISMATCH',
      'Offline quarantine read-back verification failed',
    );
  }
  return readback;
}

function matchesExpectedStatus(
  record: OfflineCommandRecord<unknown>,
  update: OfflineCommandReplayUpdate,
): boolean {
  return update.expectedStatus === undefined || record.status === update.expectedStatus;
}

function toReplayQuarantineRecord(
  update: OfflineCommandReplayUpdate,
  idFactory: () => string,
): OfflineQuarantineRecord | null {
  const evidence = update.quarantineEvidence;
  if (!evidence) return null;
  return withSchemaVersion({
    ownerUserId: update.ownerUserId,
    reason: evidence.reason,
    raw: evidence.raw,
    quarantinedAt: evidence.quarantinedAt,
    key: evidence.key ?? quarantineKey(update.ownerUserId, idFactory),
  });
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionToPromise(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
  });
}

async function readAll<T>(store: IDBObjectStore): Promise<T[]> {
  if (typeof store.getAll === 'function') return requestToPromise(store.getAll());
  const values: T[] = [];
  await new Promise<void>((resolve, reject) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      values.push(cursor.value as T);
      cursor.continue();
    };
    request.onerror = () => reject(request.error ?? new Error('IndexedDB cursor failed'));
  });
  return values;
}

export class IndexedDbOfflineCommandStore implements OfflineCommandStore {
  private db: IDBDatabase | null = null;
  private dbPromise: Promise<IDBDatabase> | null = null;

  private readonly dbName: string;
  private readonly dbVersion: number;
  private readonly indexedDb: IDBFactory | undefined;
  private readonly now: () => string;
  private readonly idFactory: () => string;

  constructor(options: OfflineCommandStoreOptions = {}) {
    this.dbName = options.dbName ?? OFFLINE_COMMAND_STORE_DB_NAME;
    this.dbVersion = options.dbVersion ?? OFFLINE_COMMAND_STORE_DB_VERSION;
    this.indexedDb = options.indexedDb ?? (typeof indexedDB === 'undefined' ? undefined : indexedDB);
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? (() => globalThis.crypto?.randomUUID?.() ?? (`offline-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  }

  async init(): Promise<void> {
    await this.open();
  }

  async commitLocalChange<TCommand, TProjection>(
    input: OfflineCommandStoreWrite<TCommand, TProjection>,
  ): Promise<OfflineCommandLocalCommitResult<TCommand, TProjection>> {
    const db = await this.open();
    const { projection, command, audit, conflictEvidence } = prepareLocalChange(input);
    const expectedProjection = input.expectedProjection;

    const transaction = db.transaction(
      [
        OFFLINE_COMMAND_STORE_NAMES.projections,
        OFFLINE_COMMAND_STORE_NAMES.commands,
        OFFLINE_COMMAND_STORE_NAMES.audits,
        OFFLINE_COMMAND_STORE_NAMES.conflictEvidence,
      ],
      'readwrite',
    );
    const projectionStore = transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.projections);
    const commandStore = transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.commands);
    const commandCheck = commandStore.get(command.key);
    let result: OfflineCommandLocalCommitResult<TCommand, TProjection> = { kind: 'written' };
    let writeError: unknown;
    const writeRecords = () => {
      projectionStore.put(projection);
      commandStore.put(command);
      transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.audits).put(audit);
      const evidenceStore = transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.conflictEvidence);
      conflictEvidence.forEach(item => evidenceStore.put(item));
    };
    // IndexedDB serializes overlapping readwrite transactions across connections.
    // Check command identity and the projection preimage under that same transaction.
    commandCheck.onsuccess = () => {
      try {
        const existingCommand = commandCheck.result as OfflineCommandRecord<TCommand> | undefined;
        if (existingCommand) {
          assertOperationIdempotent(existingCommand, command);
          const storedProjection = projectionStore.get(projection.key);
          storedProjection.onsuccess = () => {
            result = { kind: 'already-recorded', command: existingCommand, projection: storedProjection.result ?? null };
          };
          return;
        }
        if (expectedProjection === undefined) {
          writeRecords();
          return;
        }
        const projectionCheck = projectionStore.get(projection.key);
        projectionCheck.onsuccess = () => {
          try {
            const currentProjection = projectionCheck.result as OfflineProjectionRecord<TProjection> | undefined;
            assertStoredProjectionOwner(currentProjection, input.ownerUserId);
            if (!projectionMatches(currentProjection, expectedProjection)) {
              result = { kind: 'projection-changed', projection: currentProjection ?? null };
              return;
            }
            writeRecords();
          } catch (error) {
            writeError = error;
            transaction.abort();
          }
        };
      } catch (error) {
        writeError = error;
        transaction.abort();
      }
    };
    await transactionToPromise(transaction).catch(error => {
      throw writeError ?? error;
    });
    return result;
  }

  async getProjection<TProjection>(ownerUserId: string, key: string): Promise<OfflineProjectionRecord<TProjection> | null> {
    const db = await this.open();
    const transaction = db.transaction(OFFLINE_COMMAND_STORE_NAMES.projections, 'readonly');
    const value = await requestToPromise<OfflineProjectionRecord<TProjection> | undefined>(
      transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.projections).get(key),
    );
    await transactionToPromise(transaction);
    if (!value || value.ownerUserId !== ownerUserId) return null;
    return value;
  }

  async listProjections<TProjection>(ownerUserId: string): Promise<Array<OfflineProjectionRecord<TProjection>>> {
    const db = await this.open();
    const tx = db.transaction(OFFLINE_COMMAND_STORE_NAMES.projections, 'readonly');
    const values = await readAll<OfflineProjectionRecord<TProjection>>(tx.objectStore(OFFLINE_COMMAND_STORE_NAMES.projections));
    await transactionToPromise(tx);
    return values.filter(item => item.ownerUserId === ownerUserId);
  }

  async putProjection<TProjection>(record: Omit<OfflineProjectionRecord<TProjection>, 'schemaVersion'>): Promise<void> {
    if (!record.ownerUserId || !record.key.startsWith(`${record.ownerUserId}:projection:`)) {
      throw new Error('Offline projection owner mismatch');
    }
    const db = await this.open();
    const tx = db.transaction(OFFLINE_COMMAND_STORE_NAMES.projections, 'readwrite');
    tx.objectStore(OFFLINE_COMMAND_STORE_NAMES.projections).put(withSchemaVersion(record));
    await transactionToPromise(tx);
  }

  async updateProjection<TProjection>(
    ownerUserId: string,
    key: string,
    update: ProjectionUpdate<TProjection>,
  ): Promise<boolean> {
    const db = await this.open();
    const tx = db.transaction(OFFLINE_COMMAND_STORE_NAMES.projections, 'readwrite');
    const projections = tx.objectStore(OFFLINE_COMMAND_STORE_NAMES.projections);
    const request = projections.get(key);
    let applied = false;
    let writeError: unknown;
    request.onsuccess = () => {
      try {
        const next = prepareProjectionUpdate(ownerUserId, key, request.result, update);
        if (next) {
          projections.put(next);
          applied = true;
        }
      } catch (error) {
        writeError = error;
        tx.abort();
      }
    };
    await transactionToPromise(tx).catch(error => { throw writeError ?? error; });
    return applied;
  }

  async listCommands<TCommand>(
    ownerUserId: string,
    status?: OfflineCommandStoreCommandStatus,
  ): Promise<Array<OfflineCommandRecord<TCommand>>> {
    const db = await this.open();
    const transaction = db.transaction(OFFLINE_COMMAND_STORE_NAMES.commands, 'readonly');
    const values = await readAll<OfflineCommandRecord<TCommand>>(transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.commands));
    await transactionToPromise(transaction);
    return values.filter(item => item.ownerUserId === ownerUserId && (!status || item.status === status));
  }

  async updateReplayResult<TCommand>(update: OfflineCommandReplayUpdate): Promise<OfflineCommandRecord<TCommand> | null> {
    const db = await this.open();
    const quarantine = toReplayQuarantineRecord(update, this.idFactory);
    const names: string[] = [OFFLINE_COMMAND_STORE_NAMES.commands, OFFLINE_COMMAND_STORE_NAMES.audits];
    if (quarantine) names.push(OFFLINE_COMMAND_STORE_NAMES.quarantine);
    const transaction = db.transaction(names, 'readwrite');
    const completion = transactionToPromise(transaction);
    const commandStore = transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.commands);
    const auditStore = transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.audits);
    try {
      const current = await requestToPromise<OfflineCommandRecord<TCommand> | undefined>(commandStore.get(commandKey(update.ownerUserId, update.operationId)));
      if (!current || current.ownerUserId !== update.ownerUserId || !matchesExpectedStatus(current, update)) {
        await completion;
        return null;
      }
      const updated = applyReplayUpdate(current, update, this.now());
      commandStore.put(updated);
      const audit = await requestToPromise<OfflineAuditRecord | undefined>(auditStore.get(auditKey(update.ownerUserId, update.operationId)));
      if (audit && audit.ownerUserId === update.ownerUserId) {
        auditStore.put(withSchemaVersion({
          ...audit,
          queueResult: update.status,
          ...(update.decision === undefined ? {} : { conflictDecision: update.decision, remoteDecision: update.decision }),
          ...(update.rawResponse === undefined ? {} : { remoteResponse: update.rawResponse }),
          ...(update.serverUpdatedAt === undefined ? {} : { serverUpdatedAt: update.serverUpdatedAt }),
          ...(update.lastSyncTimeEffect === undefined ? {} : { lastSyncTimeEffect: update.lastSyncTimeEffect }),
        }));
      }
      if (quarantine) transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.quarantine).put(quarantine);
      await completion;
      return updated;
    } catch (error) {
      try { transaction.abort(); } catch { /* IndexedDB may have already aborted. */ }
      await completion.catch(() => undefined);
      throw error;
    }
  }

  async getAudit(ownerUserId: string, operationId: string): Promise<OfflineAuditRecord | null> {
    const db = await this.open();
    const transaction = db.transaction(OFFLINE_COMMAND_STORE_NAMES.audits, 'readonly');
    const value = await requestToPromise<OfflineAuditRecord | undefined>(
      transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.audits).get(auditKey(ownerUserId, operationId)),
    );
    await transactionToPromise(transaction);
    return value ?? null;
  }

  async quarantine(input: Omit<OfflineQuarantineRecord, 'key' | 'schemaVersion'> & { key?: string }): Promise<void> {
    const db = await this.open();
    const value = withSchemaVersion({
      ...input,
      key: input.key ?? quarantineKey(input.ownerUserId, this.idFactory),
    });
    const transaction = db.transaction(OFFLINE_COMMAND_STORE_NAMES.quarantine, 'readwrite');
    transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.quarantine).put(value);
    await transactionToPromise(transaction);
  }

  async quarantineIfAbsentOrEqual(input: OfflineQuarantineReconcileInput): Promise<OfflineQuarantineReconcileResult> {
    assertQuarantineReconcileInput(input);
    const db = await this.open();
    const storeName = OFFLINE_COMMAND_STORE_NAMES.quarantine;
    const transaction = db.transaction(storeName, 'readwrite');
    const objectStore = transaction.objectStore(storeName);
    const lookupKeys = [...quarantineIdentityKeys(input)];
    const records: OfflineQuarantineRecord[] = [];
    let remainingLookups = lookupKeys.length;
    let outcome: OfflineQuarantineReconcileResult | null = null;
    let callbackError: unknown;
    let failed = false;
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      callbackError = error;
      try {
        transaction.abort();
      } catch {
        // The synchronous request error already aborts the transaction on some engines.
      }
    };
    // Never await inside this transaction: request callbacks keep it active.
    // Read only the candidate physical key plus caller-supplied identity keys.
    const finishLookup = () => {
      if (failed) return;
      remainingLookups -= 1;
      if (remainingLookups !== 0) return;
      try {
        const reconciled = reconcileQuarantineRecords(input, records);
        if (reconciled.status !== 'inserted') {
          outcome = reconciled;
          return;
        }
        const putRequest = objectStore.put(input.candidate);
        putRequest.onsuccess = () => {
          try {
            const readbackRequest = objectStore.get(input.candidate.key);
            readbackRequest.onsuccess = () => {
              try {
                outcome = {
                  status: 'inserted',
                  record: assertQuarantineReadback(
                    input.candidate,
                    readbackRequest.result as OfflineQuarantineRecord | undefined,
                    input.equivalentEvidence,
                  ),
                };
              } catch (error) {
                fail(error);
              }
            };
            readbackRequest.onerror = () => {
              fail(readbackRequest.error ?? new Error('Offline quarantine read-back failed'));
            };
          } catch (error) {
            fail(error);
          }
        };
        putRequest.onerror = () => {
          fail(putRequest.error ?? new Error('Offline quarantine write failed'));
        };
      } catch (error) {
        fail(error);
      }
    };
    for (const key of lookupKeys) {
      if (failed) break;
      try {
        const request = objectStore.get(key);
        request.onsuccess = () => {
          if (request.result !== undefined) records.push(request.result as OfflineQuarantineRecord);
          finishLookup();
        };
        request.onerror = () => {
          fail(request.error ?? new Error('Offline quarantine key lookup failed'));
        };
      } catch (error) {
        fail(error);
      }
    }
    await transactionToPromise(transaction).catch(error => {
      throw callbackError ?? error;
    });
    if (!outcome) {
      throw new OfflineQuarantineAtomicWriteError(
        'QUARANTINE_READBACK_MISMATCH',
        'Offline quarantine transaction completed without a result',
      );
    }
    return outcome;
  }

  async listConflictEvidence(ownerUserId: string): Promise<OfflineConflictEvidenceRecord[]> {
    const db = await this.open();
    const transaction = db.transaction(OFFLINE_COMMAND_STORE_NAMES.conflictEvidence, 'readonly');
    const records = await readAll<OfflineConflictEvidenceRecord>(
      transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.conflictEvidence),
    );
    await transactionToPromise(transaction);
    return records.filter(record => record.ownerUserId === ownerUserId);
  }

  async exportOwner<TCommand, TProjection>(ownerUserId: string): Promise<OfflineCommandStoreExport<TCommand, TProjection>> {
    const db = await this.open();
    const transaction = db.transaction(
      Object.values(OFFLINE_COMMAND_STORE_NAMES),
      'readonly',
    );
    const [projections, commands, audits, quarantine, conflictEvidence] = await Promise.all([
      readAll<OfflineProjectionRecord<TProjection>>(transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.projections)),
      readAll<OfflineCommandRecord<TCommand>>(transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.commands)),
      readAll<OfflineAuditRecord>(transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.audits)),
      readAll<OfflineQuarantineRecord>(transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.quarantine)),
      readAll<OfflineConflictEvidenceRecord>(transaction.objectStore(OFFLINE_COMMAND_STORE_NAMES.conflictEvidence)),
    ]);
    await transactionToPromise(transaction);
    return {
      schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
      ownerUserId,
      projections: projections.filter(item => item.ownerUserId === ownerUserId),
      commands: commands.filter(item => item.ownerUserId === ownerUserId),
      audits: audits.filter(item => item.ownerUserId === ownerUserId),
      quarantine: quarantine.filter(item => isQuarantineVisibleToOwner(item, ownerUserId)),
      conflictEvidence: conflictEvidence.filter(item => item.ownerUserId === ownerUserId),
    };
  }


  async restoreOwner<TCommand, TProjection>(
    payload: OfflineCommandStoreExport<TCommand, TProjection>,
  ): Promise<void> {
    assertRestorePayload(payload);
    const db = await this.open();
    const storeNames = Object.values(OFFLINE_COMMAND_STORE_NAMES);
    const transaction = db.transaction(storeNames, 'readwrite');
    const stores = storeNames.map(name => transaction.objectStore(name));
    const [projections, commands, audits, quarantine, conflictEvidence] = await Promise.all([
      readAll<OfflineProjectionRecord<TProjection>>(stores[0]),
      readAll<OfflineCommandRecord<TCommand>>(stores[1]),
      readAll<OfflineAuditRecord>(stores[2]),
      readAll<OfflineQuarantineRecord>(stores[3]),
      readAll<OfflineConflictEvidenceRecord>(stores[4]),
    ]);
    projections.filter(item => item.ownerUserId === payload.ownerUserId).forEach(item => stores[0].delete(item.key));
    commands.filter(item => item.ownerUserId === payload.ownerUserId).forEach(item => stores[1].delete(item.key));
    audits.filter(item => item.ownerUserId === payload.ownerUserId).forEach(item => stores[2].delete(item.key));
    if (payload.conflictEvidence !== undefined) {
      conflictEvidence.filter(item => item.ownerUserId === payload.ownerUserId).forEach(item => stores[4].delete(item.key));
    }
    quarantine.filter(item => item.ownerUserId === payload.ownerUserId).forEach(item => stores[3].delete(item.key));
    payload.projections.forEach(item => stores[0].put(item));
    payload.commands.forEach(item => stores[1].put(item));
    payload.audits.forEach(item => stores[2].put(item));
    payload.quarantine.forEach(item => stores[3].put(item));
    payload.conflictEvidence?.forEach(item => stores[4].put(item));
    await transactionToPromise(transaction);
  }

  private open(): Promise<IDBDatabase> {
    if (!this.indexedDb) return Promise.reject(new Error('IndexedDB unavailable'));
    if (this.db) return Promise.resolve(this.db);
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.indexedDb!.open(this.dbName, this.dbVersion);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const storeName of Object.values(OFFLINE_COMMAND_STORE_NAMES)) {
          if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => {
        this.db = request.result;
        this.db.onversionchange = () => {
          this.db?.close();
          this.db = null;
          this.dbPromise = null;
        };
        resolve(this.db);
      };
      request.onerror = () => {
        this.dbPromise = null;
        reject(request.error ?? new Error('IndexedDB open failed'));
      };
      request.onblocked = () => {
        this.dbPromise = null;
        reject(new Error('IndexedDB open blocked'));
      };
    });
    return this.dbPromise;
  }
}

interface LocalStorageEnvelope {
  schemaVersion: typeof OFFLINE_COMMAND_STORE_SCHEMA_VERSION;
  projections: Array<OfflineProjectionRecord>;
  commands: Array<OfflineCommandRecord>;
  audits: Array<OfflineAuditRecord>;
  quarantine: Array<OfflineQuarantineRecord>;
  conflictEvidence: Array<OfflineConflictEvidenceRecord>;
}

export class LocalStorageOfflineCommandStore implements OfflineCommandStore {
  private readonly locks: LockManager | undefined;
  private readonly writeLockName: string;
  private readonly storage: Storage | undefined;
  private readonly storageKey: string;
  private readonly now: () => string;
  private readonly idFactory: () => string;

  constructor(options: OfflineCommandStoreOptions = {}) {
    this.storage = options.storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
    this.storageKey = `${options.dbName ?? OFFLINE_COMMAND_STORE_DB_NAME}:local-storage`;
    // A caller-supplied Storage is an isolated/memory double. Ambient Web Locks are window-scoped
    // and must not be captured for it: Node's navigator.locks also keeps a lock forever when the
    // callback throws, which would hang unrelated later requests that share the default lock name.
    this.locks = options.locks ?? (options.storage ? undefined : globalThis.navigator?.locks);
    this.writeLockName = `${this.storageKey}:write-lock`;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? (() => globalThis.crypto?.randomUUID?.() ?? (`offline-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  }

  async init(): Promise<void> {
    this.readEnvelope();
  }

  async commitLocalChange<TCommand, TProjection>(
    input: OfflineCommandStoreWrite<TCommand, TProjection>,
  ): Promise<OfflineCommandLocalCommitResult<TCommand, TProjection>> {
    return this.withEnvelopeWriteLock(() => {
      const { projection, command, audit, conflictEvidence } = prepareLocalChange(input);
      const expectedProjection = input.expectedProjection;
      const envelope = this.readEnvelope();
      const existingCommand = envelope.commands.find(item => item.key === command.key);
      if (existingCommand) {
        assertOperationIdempotent(existingCommand, command);
        const storedProjection = envelope.projections.find(item => item.key === projection.key);
        return {
          kind: 'already-recorded',
          command: existingCommand as OfflineCommandRecord<TCommand>,
          projection: (storedProjection as OfflineProjectionRecord<TProjection> | undefined) ?? null,
        };
      }
      const currentProjection = (
        envelope.projections.find(item => item.key === projection.key) as OfflineProjectionRecord<TProjection> | undefined
      );
      if (expectedProjection !== undefined) {
        assertStoredProjectionOwner(currentProjection, input.ownerUserId);
        if (!projectionMatches(currentProjection, expectedProjection)) {
          return { kind: 'projection-changed', projection: currentProjection ?? null };
        }
      }
      envelope.projections = envelope.projections.filter(item => item.key !== projection.key);
      envelope.commands = envelope.commands.filter(item => item.key !== command.key);
      envelope.audits = envelope.audits.filter(item => item.key !== audit.key);
      envelope.projections.push(projection as OfflineProjectionRecord);
      envelope.commands.push(command as OfflineCommandRecord);
      envelope.audits.push(audit);
      conflictEvidence.forEach(item => {
        envelope.conflictEvidence = envelope.conflictEvidence.filter(existing => existing.key !== item.key);
        envelope.conflictEvidence.push(item);
      });
      this.writeEnvelope(envelope);
      return { kind: 'written' };
    });
  }

  async getProjection<TProjection>(ownerUserId: string, key: string): Promise<OfflineProjectionRecord<TProjection> | null> {
    const envelope = this.readEnvelope();
    return envelope.projections.find(item => item.ownerUserId === ownerUserId && item.key === key) as OfflineProjectionRecord<TProjection> | null ?? null;
  }

  async listProjections<TProjection>(ownerUserId: string): Promise<Array<OfflineProjectionRecord<TProjection>>> {
    return this.readEnvelope().projections.filter(item => item.ownerUserId === ownerUserId) as Array<OfflineProjectionRecord<TProjection>>;
  }

  async putProjection<TProjection>(record: Omit<OfflineProjectionRecord<TProjection>, 'schemaVersion'>): Promise<void> {
    return this.withEnvelopeWriteLock(() => {
      if (!record.ownerUserId || !record.key.startsWith(`${record.ownerUserId}:projection:`)) {
        throw new Error('Offline projection owner mismatch');
      }
      const envelope = this.readEnvelope();
      envelope.projections = envelope.projections.filter(item => item.key !== record.key);
      envelope.projections.push(withSchemaVersion(record));
      this.writeEnvelope(envelope);
    });
  }

  async updateProjection<TProjection>(
    ownerUserId: string,
    key: string,
    update: ProjectionUpdate<TProjection>,
  ): Promise<boolean> {
    return this.withEnvelopeWriteLock(() => {
      const envelope = this.readEnvelope();
      const index = envelope.projections.findIndex(item => item.key === key);
      const current = envelope.projections[index] as OfflineProjectionRecord<TProjection> | undefined;
      const next = prepareProjectionUpdate(ownerUserId, key, current, update);
      if (!next) return false;
      if (index < 0) envelope.projections.push(next);
      else envelope.projections[index] = next;
      this.writeEnvelope(envelope);
      return true;
    });
  }

  async listCommands<TCommand>(ownerUserId: string, status?: OfflineCommandStoreCommandStatus): Promise<Array<OfflineCommandRecord<TCommand>>> {
    const envelope = this.readEnvelope();
    return envelope.commands.filter(item => item.ownerUserId === ownerUserId && (!status || item.status === status)) as Array<OfflineCommandRecord<TCommand>>;
  }

  async updateReplayResult<TCommand>(update: OfflineCommandReplayUpdate): Promise<OfflineCommandRecord<TCommand> | null> {
    return this.withEnvelopeWriteLock(() => {
      const envelope = this.readEnvelope();
      const index = envelope.commands.findIndex(item => item.ownerUserId === update.ownerUserId && item.operationId === update.operationId);
      if (index < 0) return null;
      const current = envelope.commands[index] as OfflineCommandRecord<TCommand>;
      if (current.ownerUserId !== update.ownerUserId || !matchesExpectedStatus(current, update)) return null;
      const updated = applyReplayUpdate(current, update, this.now());
      const quarantine = toReplayQuarantineRecord(update, this.idFactory);
      const commands = envelope.commands.slice();
      commands[index] = updated as OfflineCommandRecord<unknown>;
      const audits = envelope.audits.map(audit => {
        if (audit.ownerUserId !== update.ownerUserId || audit.operationId !== update.operationId) return audit;
        return {
          ...audit,
          queueResult: update.status,
          ...(update.decision === undefined ? {} : { conflictDecision: update.decision, remoteDecision: update.decision }),
          ...(update.rawResponse === undefined ? {} : { remoteResponse: update.rawResponse }),
          ...(update.serverUpdatedAt === undefined ? {} : { serverUpdatedAt: update.serverUpdatedAt }),
          ...(update.lastSyncTimeEffect === undefined ? {} : { lastSyncTimeEffect: update.lastSyncTimeEffect }),
        };
      });
      const quarantineRecords = quarantine
        ? [...envelope.quarantine.filter(item => item.key !== quarantine.key), quarantine]
        : envelope.quarantine;
      this.writeEnvelope({ ...envelope, commands, audits, quarantine: quarantineRecords });
      return updated;
    });
  }

  async getAudit(ownerUserId: string, operationId: string): Promise<OfflineAuditRecord | null> {
    const envelope = this.readEnvelope();
    return envelope.audits.find(item => item.ownerUserId === ownerUserId && item.operationId === operationId) ?? null;
  }

  async quarantine(input: Omit<OfflineQuarantineRecord, 'key' | 'schemaVersion'> & { key?: string }): Promise<void> {
    return this.withEnvelopeWriteLock(() => {
      const envelope = this.readEnvelope();
      const value = withSchemaVersion({
        ...input,
        key: input.key ?? quarantineKey(input.ownerUserId, this.idFactory),
      });
      envelope.quarantine = envelope.quarantine.filter(item => item.key !== value.key);
      envelope.quarantine.push(value);
      this.writeEnvelope(envelope);
    });
  }

  async quarantineIfAbsentOrEqual(input: OfflineQuarantineReconcileInput): Promise<OfflineQuarantineReconcileResult> {
    assertQuarantineReconcileInput(input);
    if (!this.locks) {
      throw new OfflineQuarantineAtomicWriteError(
        'QUARANTINE_ATOMICITY_UNAVAILABLE',
        'Offline quarantine reconcile requires Web Locks',
      );
    }
    this.assertLosslessQuarantineCandidate(input);
    return this.withEnvelopeWriteLock(() => {
      const envelope = this.readEnvelope();
      const reconciled = reconcileQuarantineRecords(input, envelope.quarantine);
      if (reconciled.status !== 'inserted') return reconciled;
      envelope.quarantine.push(input.candidate);
      this.writeEnvelope(envelope);
      const readback = this.readEnvelope().quarantine.find(record => record.key === input.candidate.key);
      return {
        status: 'inserted' as const,
        record: assertQuarantineReadback(input.candidate, readback, input.equivalentEvidence),
      };
    });
  }

  async listConflictEvidence(ownerUserId: string): Promise<OfflineConflictEvidenceRecord[]> {
    return this.readEnvelope().conflictEvidence.filter(record => record.ownerUserId === ownerUserId);
  }

  async exportOwner<TCommand, TProjection>(ownerUserId: string): Promise<OfflineCommandStoreExport<TCommand, TProjection>> {
    const envelope = this.readEnvelope();
    return {
      schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
      ownerUserId,
      projections: envelope.projections.filter(item => item.ownerUserId === ownerUserId) as Array<OfflineProjectionRecord<TProjection>>,
      commands: envelope.commands.filter(item => item.ownerUserId === ownerUserId) as Array<OfflineCommandRecord<TCommand>>,
      audits: envelope.audits.filter(item => item.ownerUserId === ownerUserId),
      quarantine: envelope.quarantine.filter(item => isQuarantineVisibleToOwner(item, ownerUserId)),
      conflictEvidence: envelope.conflictEvidence.filter(item => item.ownerUserId === ownerUserId),
    };
  }

  async restoreOwner<TCommand, TProjection>(
    payload: OfflineCommandStoreExport<TCommand, TProjection>,
  ): Promise<void> {
    return this.withEnvelopeWriteLock(() => {
      assertRestorePayload(payload);
      const envelope = this.readEnvelope();
      envelope.projections = envelope.projections.filter(item => item.ownerUserId !== payload.ownerUserId);
      envelope.commands = envelope.commands.filter(item => item.ownerUserId !== payload.ownerUserId);
      envelope.audits = envelope.audits.filter(item => item.ownerUserId !== payload.ownerUserId);
      // Ownerless quarantine is visible to every owner export, so restore must be
      // idempotent by key instead of appending the same global evidence again.
      const quarantineByKey = new Map(
        envelope.quarantine
          .filter(item => item.ownerUserId !== payload.ownerUserId)
          .map(item => [item.key, item]),
      );
      for (const record of payload.quarantine) quarantineByKey.set(record.key, record);
      envelope.quarantine = [...quarantineByKey.values()];
      if (payload.conflictEvidence !== undefined) {
        envelope.conflictEvidence = envelope.conflictEvidence.filter(item => item.ownerUserId !== payload.ownerUserId);
      }
      envelope.projections.push(...payload.projections as OfflineProjectionRecord[]);
      envelope.commands.push(...payload.commands as OfflineCommandRecord[]);
      envelope.audits.push(...payload.audits);
      payload.conflictEvidence?.forEach(item => {
        envelope.conflictEvidence = envelope.conflictEvidence.filter(existing => existing.key !== item.key);
        envelope.conflictEvidence.push(item);
      });
      this.writeEnvelope(envelope);
    });
  }

  private withEnvelopeWriteLock<T>(write: () => T | Promise<T>): Promise<T> {
    const locks = this.locks;
    if (!locks) return Promise.resolve(write());
    // Always hand the lock manager a promise-returning callback so a synchronous throw settles
    // the request instead of leaking the lock (Node's navigator.locks never releases sync throws).
    return locks.request(this.writeLockName, { mode: 'exclusive' }, async () => write());
  }

  private assertLosslessQuarantineCandidate(input: OfflineQuarantineReconcileInput): void {
    let roundtrip: OfflineQuarantineRecord;
    try {
      roundtrip = JSON.parse(JSON.stringify(input.candidate)) as OfflineQuarantineRecord;
    } catch (error) {
      throw new OfflineQuarantineAtomicWriteError(
        'QUARANTINE_EVIDENCE_NOT_LOSSLESS',
        error instanceof Error ? error.message : 'Offline quarantine candidate is not JSON serializable',
      );
    }
    if (!input.equivalentEvidence(input.candidate, roundtrip)) {
      throw new OfflineQuarantineAtomicWriteError(
        'QUARANTINE_EVIDENCE_NOT_LOSSLESS',
        'Offline quarantine candidate changes under JSON persistence',
      );
    }
  }

  /** Read-only inspection of the exact bound key. Never enumerates or writes storage. */
  inspectLocalStorageEnvelope(): OfflineCommandStoreLocalStorageInspection {
    const raw = this.storage?.getItem(this.storageKey) ?? null;
    return {
      storageKey: this.storageKey,
      present: raw !== null,
      raw,
      state: this.classifyLocalStorageRaw(raw),
    };
  }

  private classifyLocalStorageRaw(raw: string | null): OfflineCommandStoreLocalStorageState {
    if (raw === null) return 'absent';
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch { return 'malformed-json'; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'invalid-shape';
    const value = parsed as Record<string, unknown>;
    if (value['schemaVersion'] !== OFFLINE_COMMAND_STORE_SCHEMA_VERSION) return 'unsupported-schema';
    const keys = ['projections', 'commands', 'audits', 'quarantine'];
    if (keys.some(key => !Array.isArray(value[key]))
      || (value['conflictEvidence'] !== undefined && !Array.isArray(value['conflictEvidence']))) return 'invalid-shape';
    return 'valid';
  }

  private readEnvelope(): LocalStorageEnvelope {
    const raw = this.storage?.getItem(this.storageKey);
    if (!raw) return this.emptyEnvelope();
    try {
      const parsed = JSON.parse(raw) as Partial<LocalStorageEnvelope>;
      if (parsed.schemaVersion !== OFFLINE_COMMAND_STORE_SCHEMA_VERSION) return this.emptyEnvelope();
      return {
        schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
        projections: Array.isArray(parsed.projections) ? parsed.projections : [],
        commands: Array.isArray(parsed.commands) ? parsed.commands : [],
        audits: Array.isArray(parsed.audits) ? parsed.audits : [],
        quarantine: Array.isArray(parsed.quarantine) ? parsed.quarantine : [],
        conflictEvidence: Array.isArray(parsed.conflictEvidence) ? parsed.conflictEvidence : [],
      };
    } catch {
      return this.emptyEnvelope();
    }
  }

  private writeEnvelope(envelope: LocalStorageEnvelope): void {
    if (!this.storage) throw new Error('LocalStorage unavailable');
    this.storage.setItem(this.storageKey, JSON.stringify(envelope));
  }

  private emptyEnvelope(): LocalStorageEnvelope {
    return {
      schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
      projections: [],
      commands: [],
      audits: [],
      quarantine: [],
      conflictEvidence: [],
    };
  }
}


function assertRestorePayload<TCommand, TProjection>(
  payload: OfflineCommandStoreExport<TCommand, TProjection>,
): void {
  if (payload.schemaVersion !== OFFLINE_COMMAND_STORE_SCHEMA_VERSION || payload.ownerUserId.length === 0) {
    throw new Error('Invalid offline command store restore payload');
  }
  const businessRecords = [
    ...payload.projections,
    ...payload.commands,
    ...payload.audits,
    ...(payload.conflictEvidence ?? []),
  ];
  if (businessRecords.some(record => record.ownerUserId !== payload.ownerUserId)) {
    throw new Error('Offline command store restore owner mismatch');
  }
  if (payload.quarantine.some(record => record.ownerUserId !== null
    && record.ownerUserId !== payload.ownerUserId)) {
    throw new Error('Offline command store restore quarantine owner mismatch');
  }
}

export function createOfflineCommandStore(options: OfflineCommandStoreOptions = {}): OfflineCommandStore {
  if (options.indexedDb || typeof indexedDB !== 'undefined') return new IndexedDbOfflineCommandStore(options);
  return new LocalStorageOfflineCommandStore(options);
}

export function createOfflineProjectionKey(ownerUserId: string, entityType: string, entityId: string): string {
  return projectionKey(ownerUserId, entityType, entityId);
}
