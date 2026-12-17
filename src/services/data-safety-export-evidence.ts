import { DB_CONFIG } from '../app/core/state/persistence/indexeddb.service';
import type { UnknownRecord } from './data-safety-indexeddb-local-state';
import type { DataSafetyAttachmentCleanupEntry } from './data-safety-package';
import type { Project } from '../models';
import {
  isPrimaryRawEvidenceRequiredError,
  type PrimaryRawEvidence,
} from './primary-raw-evidence';

export const RAW_EVIDENCE_SCHEMA_VERSION = '1.0.0' as const;

const OFFLINE_SNAPSHOT_DB = 'nanoflow-offline-snapshots';
const OFFLINE_SNAPSHOT_STORE = 'snapshots';
const LOCAL_SNAPSHOT_PREFIX = 'nanoflow.offline-cache-v2';

export class EvidenceDbBlockedError extends Error {
  readonly name = 'EvidenceDbBlockedError';
  constructor(message = 'Evidence database open was blocked') { super(message); }
}

export class EvidenceDbOpenError extends Error {
  readonly name = 'EvidenceDbOpenError';
  constructor(message: string, readonly cause?: unknown) { super(message); }
}

export class EvidenceReadAbortError extends Error {
  readonly name = 'EvidenceReadAbortError';
  constructor(message = 'Evidence read transaction aborted', readonly cause?: unknown) { super(message); }
}

export class EvidenceOwnerMismatchError extends Error {
  readonly name = 'EvidenceOwnerMismatchError';
  constructor(message = 'Evidence rows do not belong only to the expected owner') { super(message); }
}

export interface RawEvidenceSourceRows {
  projects: UnknownRecord[];
  tasks: UnknownRecord[];
  connections: UnknownRecord[];
  syncCursors: UnknownRecord[];
  meta: UnknownRecord | null;
}

export interface RawEvidenceCursorCoverage {
  expectedProjectIds: string[];
  foundProjectIds: string[];
  missingProjectIds: string[];
}

export type RawEvidenceConsistency = 'VERIFIED' | 'MIXED' | 'UNVERIFIED';

export interface RawEvidenceReadWindow {
  startedAt: string;
  finishedAt: string;
  snapshotSource: 'indexedDB' | 'localStorage' | 'both' | 'none';
  cursorSource: 'indexedDB' | 'none';
  note: string;
}

export interface RawEvidenceLocalState {
  offlineSnapshot: {
    localStorage: string | null;
    indexedDb: string | null;
    pendingWrites: unknown[];
  };
  projectCursors: unknown[];
  storeMeta: UnknownRecord | null;
  /** Snapshot and cursor live in separate databases; this is NEVER assumed VERIFIED without proof. */
  consistency: RawEvidenceConsistency;
  readWindow: RawEvidenceReadWindow;
  coverage: {
    localStorageSnapshot: boolean;
    indexedDbSnapshot: boolean;
    cursorStoreRead: boolean;
    storeMeta: boolean;
    pendingWrites: boolean;
    cursors: RawEvidenceCursorCoverage;
  };
  cleanup?: {
    ownerUserId: string;
    metadata: RawEvidenceCleanupMetadata;
    entries: RawEvidenceCleanupEntry[];
  };
  /** Device-scoped, inspect-only primary store evidence. Never strict restore input. */
  primaryStoreEvidence?: PrimaryRawEvidence;
  partialEvidence?: {
    reasonCodes: string[];
  };
  [key: string]: unknown;
}

export interface RawEvidenceCleanupRecordEntry {
  source: 'cleanup-outbox';
  ownerUserId: string;
  path: string;
  operationId: string;
  createdAt: string;
  updatedAt: string;
  sequence?: number;
  attemptCount: number;
  lastError?: string;
  bucketName?: string;
}

/** Raw legacy evidence. The querying owner is not proof of the entry owner. */
export interface RawEvidenceCleanupLegacyEntry {
  source: 'unverified-legacy';
  queryOwnerUserId: string;
  ownerUserId: null;
  storageKey: unknown;
  raw: unknown;
}

export type RawEvidenceCleanupEntry =
  | RawEvidenceCleanupRecordEntry
  | RawEvidenceCleanupLegacyEntry;

export interface RawEvidenceCleanupMetadata {
  schemaVersion: 1;
  ownerUserId: string;
  nextSequence: number | null;
  recordCount: number;
  legacyEvidenceCount: number;
  readWindow: { startedAt: string; finishedAt: string };
}

export interface RawEvidenceRead {
  source: RawEvidenceSourceRows;
  localState: RawEvidenceLocalState;
}

export interface RawEvidencePackage {
  schemaVersion: typeof RAW_EVIDENCE_SCHEMA_VERSION;
  exportKind: 'raw-evidence';
  restorable: false;
  ownerUserId: string;
  exportedAt: string;
  reason: string;
  raw: RawEvidenceSourceRows;
  localState: RawEvidenceLocalState;
}

export type RawLocalStorageOriginalValueType =
  | 'malformed-json'
  | 'unsupported-schema'
  | 'invalid-shape';

/** Inspect-only bytes for an explicit device-local export. Never strict input. */
export interface RawLocalStorageOriginalEvidence {
  schemaVersion: 1;
  exportKind: 'raw-local-storage-original';
  restorable: false;
  ownerProven: false;
  deviceScoped: true;
  storageKey: string;
  raw: string;
  utf8ByteLength: number;
  sha256: string;
  valueType: RawLocalStorageOriginalValueType;
  capturedAt: string;
}

async function sha256HexUtf8(raw: string): Promise<string> {
  const bytes = new TextEncoder().encode(raw);
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function buildRawLocalStorageOriginalEvidence(input: {
  storageKey: string;
  raw: string;
  valueType: RawLocalStorageOriginalValueType;
  capturedAt?: string;
}): Promise<RawLocalStorageOriginalEvidence> {
  if (!input.storageKey) throw new Error('Raw localStorage original storageKey is required');
  if (typeof input.raw !== 'string') throw new Error('Raw localStorage original bytes must be a string');
  if (!['malformed-json', 'unsupported-schema', 'invalid-shape'].includes(input.valueType)) {
    throw new Error('Raw localStorage original valueType must be corrupt or future schema');
  }
  const bytes = new TextEncoder().encode(input.raw);
  return {
    schemaVersion: 1,
    exportKind: 'raw-local-storage-original',
    restorable: false,
    ownerProven: false,
    deviceScoped: true,
    storageKey: input.storageKey,
    raw: input.raw,
    utf8ByteLength: bytes.length,
    sha256: await sha256HexUtf8(input.raw),
    valueType: input.valueType,
    capturedAt: input.capturedAt ?? new Date().toISOString(),
  };
}
export interface StrictExportValue<T> {
  value: T;
  deferredCloudUserState?: boolean;
}

export interface DataSafetyExportAdapterOptions<T> {
  strict: () => Promise<StrictExportValue<T>>;
  readEvidence: (error: unknown, context: { ownerUserId: string; authFence: string | null }) => Promise<RawEvidenceRead>;
  ownerUserId: () => string | null;
  authFence: () => string | null;
  initialOwnerUserId?: string | null;
  initialAuthFence?: string | null;
  /** Additional fail-closed strict-export verdicts that may expose inspect-only raw evidence. */
  isRawEvidenceError?: (error: unknown) => boolean;
}

export type DataSafetyExportResult<T> =
  | { kind: 'strict'; value: T; deferredCloudUserState: boolean }
  | { kind: 'raw-evidence'; evidence: RawEvidencePackage; deferredCloudUserState: false };

export type StrictOpenedDb =
  | { state: 'opened'; db: IDBDatabase }
  | { state: 'missing' };

export function isConnectionIdentityExportError(error: unknown): error is Error & {
  name: 'ExportConnectionIdentityVersionError';
  projectId: string;
  connectionId: string;
  invalidValue: unknown;
} {
  return error instanceof Error
    && error.name === 'ExportConnectionIdentityVersionError'
    && typeof (error as { projectId?: unknown }).projectId === 'string'
    && typeof (error as { connectionId?: unknown }).connectionId === 'string';
}

export function buildRawEvidencePackage(input: {
  exportedAt: string;
  ownerUserId: string;
  reason: string;
  source: RawEvidenceSourceRows;
  localState: RawEvidenceLocalState;
}): RawEvidencePackage {
  return {
    schemaVersion: RAW_EVIDENCE_SCHEMA_VERSION,
    exportKind: 'raw-evidence',
    restorable: false,
    ownerUserId: input.ownerUserId,
    exportedAt: input.exportedAt,
    reason: input.reason,
    raw: input.source,
    localState: input.localState,
  };
}

function assertOwnerFence(
  expectedOwnerUserId: string,
  expectedAuthFence: string | null,
  options: Pick<DataSafetyExportAdapterOptions<unknown>, 'ownerUserId' | 'authFence'>,
): void {
  if (options.ownerUserId() !== expectedOwnerUserId || options.authFence() !== expectedAuthFence) {
    throw new Error('Export owner changed during evidence read');
  }
}

export async function adaptDataSafetyExport<T>(
  options: DataSafetyExportAdapterOptions<T>,
): Promise<DataSafetyExportResult<T>> {
  const capturedOwner = options.initialOwnerUserId !== undefined
    ? options.initialOwnerUserId
    : options.ownerUserId();
  const capturedFence = options.initialAuthFence !== undefined ? options.initialAuthFence : options.authFence();
  if (capturedOwner) assertOwnerFence(capturedOwner, capturedFence, options);

  try {
    const strict = await options.strict();
    // Strict mode supports ownerless local export; only verify the fence when we hold an owner.
    if (capturedOwner) assertOwnerFence(capturedOwner, capturedFence, options);
    return {
      kind: 'strict',
      value: strict.value,
      deferredCloudUserState: strict.deferredCloudUserState ?? false,
    };
  } catch (error) {
    if (!isConnectionIdentityExportError(error)
      && !isPrimaryRawEvidenceRequiredError(error)
      && !options.isRawEvidenceError?.(error)) {
      throw error;
    }
    const rawEvidenceReason = error instanceof Error ? error.message : 'Raw evidence export required';
    // Raw evidence is owner-scoped: it may never be produced without a proven owner.
    if (!capturedOwner) {
      throw new Error('Export owner is unavailable');
    }
    assertOwnerFence(capturedOwner, capturedFence, options);
    const evidenceRead = await options.readEvidence(error, {
      ownerUserId: capturedOwner,
      authFence: capturedFence,
    });
    assertOwnerFence(capturedOwner, capturedFence, options);
    return {
      kind: 'raw-evidence',
      evidence: buildRawEvidencePackage({
        exportedAt: new Date().toISOString(),
        ownerUserId: capturedOwner,
        reason: rawEvidenceReason,
        source: evidenceRead.source,
        localState: evidenceRead.localState,
      }),
      deferredCloudUserState: false,
    };
  }
}

/**
 * Clones the caller's current Project[] under the UI owner/auth fence. Owner-less rows are
 * acceptable only because the caller captured this array from the owner-scoped projection;
 * any present owner marker that disagrees with the expected owner rejects the whole read.
 */
export function buildRawEvidenceRead(
  projects: Project[],
  ownerUserId: string,
  localState: RawEvidenceLocalState,
): RawEvidenceRead {
  const clonedProjects = structuredClone(projects) as unknown as UnknownRecord[];
  assertRowOwners(clonedProjects, ownerUserId, 'project');
  const { projectIds, tasks, connections } = collectProjectChildren(clonedProjects, ownerUserId);
  const ownerPrefix = `project:${ownerUserId}:`;
  for (const rawRow of localState.projectCursors) {
    if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
      throw new EvidenceOwnerMismatchError('Raw sync cursor row is malformed');
    }
    const row = rawRow as UnknownRecord;
    const expectedKey = row['key'];
    if (typeof expectedKey !== 'string' || !expectedKey.startsWith(ownerPrefix)) {
      throw new EvidenceOwnerMismatchError('Raw sync cursor belongs to another owner');
    }
    const projectId = expectedKey.slice(ownerPrefix.length);
    if (!projectIds.has(projectId)) {
      throw new EvidenceOwnerMismatchError('Raw sync cursor cannot be attributed to an expected owner project');
    }
    assertPresentOwnerFields(row, ownerUserId, 'Raw sync cursor belongs to another owner');
    if (Object.prototype.hasOwnProperty.call(row, 'projectId')
      && row['projectId'] !== undefined
      && row['projectId'] !== null
      && row['projectId'] !== projectId) {
      throw new EvidenceOwnerMismatchError('Raw sync cursor project does not match its key');
    }
  }
  assertMetaOwner(localState.storeMeta, ownerUserId);
  return {
    source: {
      projects: clonedProjects,
      tasks,
      connections,
      syncCursors: structuredClone(localState.projectCursors) as UnknownRecord[],
      meta: localState.storeMeta === null ? null : structuredClone(localState.storeMeta),
    },
    localState: structuredClone(localState),
  };
}

/** Explicit fallback when owner-scoped evidence cannot be verified but device raw evidence was captured. */
export function buildPartialRawEvidenceLocalState(input: {
  ownerUserId: string;
  capturedAt: string;
  expectedProjectIds: string[];
  pendingWrites: unknown[];
  primaryStoreEvidence: PrimaryRawEvidence;
  cleanupEntries?: Array<RawEvidenceCleanupEntry | DataSafetyAttachmentCleanupEntry>;
  cleanupMetadata?: RawEvidenceCleanupMetadata;
  reasonCodes: string[];
}): RawEvidenceLocalState {
  const expectedProjectIds = [...new Set(input.expectedProjectIds)].sort();
  return {
    offlineSnapshot: {
      localStorage: null,
      indexedDb: null,
      pendingWrites: structuredClone(input.pendingWrites),
    },
    ...(input.cleanupMetadata || input.cleanupEntries
      ? {
          cleanup: {
            ownerUserId: input.ownerUserId,
            metadata: structuredClone(input.cleanupMetadata ?? cleanupMetadataFromEntries(
              input.ownerUserId,
              input.cleanupEntries,
            )),
            entries: structuredClone(input.cleanupEntries ?? []),
          },
        }
      : {}),
    projectCursors: [],
    storeMeta: null,
    consistency: 'UNVERIFIED',
    readWindow: {
      startedAt: input.capturedAt,
      finishedAt: input.capturedAt,
      snapshotSource: 'none',
      cursorSource: 'none',
      note: 'Owner-scoped companion evidence was not fully verified; primary device-scoped raw evidence is included.',
    },
    coverage: {
      localStorageSnapshot: false,
      indexedDbSnapshot: false,
      cursorStoreRead: false,
      storeMeta: false,
      pendingWrites: Array.isArray(input.pendingWrites),
      cursors: {
        expectedProjectIds,
        foundProjectIds: [],
        missingProjectIds: expectedProjectIds,
      },
    },
    primaryStoreEvidence: input.primaryStoreEvidence,
    partialEvidence: { reasonCodes: [...new Set(input.reasonCodes)] },
  };
}

function cloneArray(value: unknown, label: string): UnknownRecord[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new EvidenceDbOpenError(`Raw project ${label} is not an array`);
  return structuredClone(value) as UnknownRecord[];
}

function cleanupMetadataFromEntries(
  ownerUserId: string,
  entries: readonly RawEvidenceCleanupEntry[] | undefined,
): RawEvidenceCleanupMetadata {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    ownerUserId,
    nextSequence: null,
    recordCount: entries?.filter(entry => entry.source === 'cleanup-outbox').length ?? 0,
    legacyEvidenceCount: entries?.filter(entry => entry.source === 'unverified-legacy').length ?? 0,
    readWindow: { startedAt: now, finishedAt: now },
  };
}

function collectProjectChildren(
  projects: UnknownRecord[],
  ownerUserId: string,
): { projectIds: Set<string>; tasks: UnknownRecord[]; connections: UnknownRecord[] } {
  const projectIds = new Set<string>();
  const tasks: UnknownRecord[] = [];
  const connections: UnknownRecord[] = [];
  for (const project of projects) {
    const projectId = String(project['id']);
    projectIds.add(projectId);
    const projectTasks = cloneArray(project['tasks'], 'tasks');
    const projectConnections = cloneArray(project['connections'], 'connections');
    assertRowOwners(projectTasks, ownerUserId, 'task');
    assertRowOwners(projectConnections, ownerUserId, 'connection');
    assertRowsBelongToProject(projectTasks, projectId, 'task');
    assertRowsBelongToProject(projectConnections, projectId, 'connection');
    tasks.push(...projectTasks);
    connections.push(...projectConnections);
  }
  return { projectIds, tasks, connections };
}

function assertRowOwners(rows: UnknownRecord[], ownerUserId: string, label: string): void {
  for (const row of rows) {
    assertPresentOwnerFields(row, ownerUserId, `Raw ${label} belongs to another owner`);
  }
}

function assertPresentOwnerFields(
  row: UnknownRecord,
  ownerUserId: string,
  message: string,
): void {
  for (const field of ['ownerUserId', 'userId'] as const) {
    if (!Object.prototype.hasOwnProperty.call(row, field)) continue;
    const owner = row[field];
    if (owner !== undefined && owner !== null && owner !== ownerUserId) {
      throw new EvidenceOwnerMismatchError(message);
    }
  }
}

function assertRowsBelongToProject(
  rows: UnknownRecord[],
  projectId: string,
  label: string,
): void {
  for (const row of rows) {
    // Legacy in-memory tasks/connections may omit projectId; validate every
    // projectId that is actually present against the enclosing project.
    if (!Object.prototype.hasOwnProperty.call(row, 'projectId')) continue;
    const rowProjectId = row['projectId'];
    if (rowProjectId === undefined || rowProjectId === null) continue;
    if (rowProjectId !== projectId) {
      throw new EvidenceOwnerMismatchError(`Raw ${label} project does not match its parent project`);
    }
  }
}

export async function readStrictOwnerEvidence(deps: {
  ownerUserId: string;
  projectIds: string[];
  pendingWrites: unknown[];
  cleanupEntries?: Array<RawEvidenceCleanupEntry | DataSafetyAttachmentCleanupEntry>;
  cleanupMetadata?: RawEvidenceCleanupMetadata;
  openDb?: (name: string) => Promise<StrictOpenedDb>;
  getOne?: (db: IDBDatabase, storeName: string, key: IDBValidKey) => Promise<UnknownRecord | null>;
  getItem?: (key: string) => string | null;
}): Promise<RawEvidenceLocalState> {
  if (!deps.ownerUserId) throw new Error('Export owner is unavailable');
  const startedAt = new Date().toISOString();
  const openDb = deps.openDb ?? openEvidenceDatabase;
  const getOne = deps.getOne ?? readOneFromStore;
  const getItem = deps.getItem ?? (key => typeof localStorage === 'undefined' ? null : localStorage.getItem(key));
  const expectedProjectIds = [...new Set(deps.projectIds)].sort();

  let indexedDbSnapshot: string | null = null;
  const snapshotDb = await openDb(OFFLINE_SNAPSHOT_DB);
  if (snapshotDb.state === 'opened') {
    try {
      const row = await getOne(snapshotDb.db, OFFLINE_SNAPSHOT_STORE, `offline-snapshot:${deps.ownerUserId}`);
      if (row !== null) {
        const data = row['data'];
        if (typeof data !== 'string') throw new EvidenceDbOpenError('Offline snapshot row has no string data');
        assertSnapshotOwner(data, deps.ownerUserId, 'IndexedDB offline snapshot');
        indexedDbSnapshot = data;
      }
    } finally {
      snapshotDb.db.close();
    }
  }

  const localSnapshot = getItem(`${LOCAL_SNAPSHOT_PREFIX}.${deps.ownerUserId}`);
  if (localSnapshot !== null) assertSnapshotOwner(localSnapshot, deps.ownerUserId, 'localStorage offline snapshot');

  const cacheDb = await openDb(DB_CONFIG.name);
  const projectCursors: UnknownRecord[] = [];
  let storeMeta: UnknownRecord | null = null;
  let cursorStoreRead = false;
  const foundProjectIds: string[] = [];
  if (cacheDb.state === 'opened') {
    try {
      if (cacheDb.db.objectStoreNames.contains(DB_CONFIG.stores.syncCursors)) {
        cursorStoreRead = true;
        const rows = await Promise.all(expectedProjectIds.map(projectId => getOne(
          cacheDb.db,
          DB_CONFIG.stores.syncCursors,
          `project:${deps.ownerUserId}:${projectId}`,
        )));
        for (const [index, row] of rows.entries()) {
          if (row === null) continue;
          const projectId = expectedProjectIds[index];
          assertCursorRow(row, deps.ownerUserId, projectId);
          foundProjectIds.push(projectId);
          projectCursors.push(row);
        }
      }
      if (cacheDb.db.objectStoreNames.contains(DB_CONFIG.stores.meta)) {
        storeMeta = await getOne(cacheDb.db, DB_CONFIG.stores.meta, 'meta');
        assertMetaOwner(storeMeta, deps.ownerUserId);
      }
    } finally {
      cacheDb.db.close();
    }
  }

  const foundSet = new Set(foundProjectIds);
  const finishedAt = new Date().toISOString();
  const snapshotSource = indexedDbSnapshot !== null && localSnapshot !== null
    ? 'both'
    : indexedDbSnapshot !== null ? 'indexedDB' : localSnapshot !== null ? 'localStorage' : 'none';
  return {
    offlineSnapshot: {
      localStorage: localSnapshot,
      indexedDb: indexedDbSnapshot,
      pendingWrites: structuredClone(deps.pendingWrites),
    },
    ...(deps.cleanupMetadata || deps.cleanupEntries
      ? {
          cleanup: {
            ownerUserId: deps.ownerUserId,
            metadata: structuredClone(deps.cleanupMetadata ?? cleanupMetadataFromEntries(deps.ownerUserId, deps.cleanupEntries)),
            entries: structuredClone(deps.cleanupEntries ?? []),
          },
        }
      : {}),
    projectCursors,
    storeMeta,
    consistency: 'UNVERIFIED',
    readWindow: {
      startedAt,
      finishedAt,
      snapshotSource,
      cursorSource: cursorStoreRead ? 'indexedDB' : 'none',
      note: 'Snapshot and sync cursors are read from separate databases/transactions; no shared generation or atomic read is available.',
    },
    coverage: {
      localStorageSnapshot: localSnapshot !== null,
      indexedDbSnapshot: indexedDbSnapshot !== null,
      cursorStoreRead,
      storeMeta: storeMeta !== null,
      pendingWrites: Array.isArray(deps.pendingWrites),
      cursors: {
        expectedProjectIds,
        foundProjectIds,
        missingProjectIds: expectedProjectIds.filter(projectId => !foundSet.has(projectId)),
      },
    },
  };
}

export function openEvidenceDatabase(name: string): Promise<StrictOpenedDb> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new EvidenceDbOpenError('IndexedDB is unavailable'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let missing = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const request = indexedDB.open(name);
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction?.abort();
    };
    request.onerror = () => {
      if (missing) {
        if (settled) return;
        settled = true;
        resolve({ state: 'missing' });
        return;
      }
      fail(new EvidenceDbOpenError(`Evidence database open failed: ${name}`, request.error));
    };
    request.onblocked = () => fail(new EvidenceDbBlockedError(`Evidence database open blocked: ${name}`));
    request.onsuccess = () => {
      if (settled) { request.result.close(); return; }
      if (missing) { request.result.close(); settleMissing(); return; }
      settled = true;
      resolve({ state: 'opened', db: request.result });
    };
    function settleMissing(): void {
      if (settled) return;
      settled = true;
      resolve({ state: 'missing' });
    }
  });
}

export function readOneFromStore(db: IDBDatabase, storeName: string, key: IDBValidKey): Promise<UnknownRecord | null> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeName, 'readonly');
    } catch (error) {
      reject(new EvidenceDbOpenError(`Cannot open ${storeName} read transaction`, error));
      return;
    }
    let result: UnknownRecord | null = null;
    let failed = false;
    const fail = (error: Error): void => {
      if (failed) return;
      failed = true;
      reject(error);
    };
    tx.onabort = () => fail(new EvidenceReadAbortError(`Evidence read transaction aborted: ${storeName}`, tx.error));
    tx.onerror = () => fail(new EvidenceReadAbortError(`Evidence read transaction failed: ${storeName}`, tx.error));
    tx.oncomplete = () => { if (!failed) resolve(result); };
    const request = tx.objectStore(storeName).get(key);
    request.onsuccess = () => { result = (request.result ?? null) as UnknownRecord | null; };
    request.onerror = () => fail(new EvidenceReadAbortError(`Evidence read failed: ${storeName}`, request.error));
  });
}

function assertSnapshotOwner(raw: string, ownerUserId: string, label: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new EvidenceDbOpenError(`${label} is malformed`, error);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  assertPresentOwnerFields(parsed as UnknownRecord, ownerUserId, `${label} belongs to another owner`);
}

function assertCursorRow(row: UnknownRecord, ownerUserId: string, projectId: string): void {
  const expectedKey = `project:${ownerUserId}:${projectId}`;
  const key = row['key'];
  if (typeof key !== 'string' || key !== expectedKey) {
    throw new EvidenceOwnerMismatchError('sync cursor cannot be attributed to an expected owner project');
  }
  assertPresentOwnerFields(row, ownerUserId, 'sync cursor belongs to another owner');
  if (row['projectId'] !== undefined && row['projectId'] !== null && row['projectId'] !== projectId) {
    throw new EvidenceOwnerMismatchError('sync cursor project does not match its key');
  }
}

function assertMetaOwner(meta: unknown, ownerUserId: string): void {
  if (meta === undefined || meta === null) return;
  if (!isOwnerRecord(meta)) {
    throw new EvidenceOwnerMismatchError('store metadata is malformed');
  }
  assertPresentOwnerFields(meta, ownerUserId, 'store metadata belongs to another owner');
  if (!Object.prototype.hasOwnProperty.call(meta, 'lastAuthenticatedUser')) return;
  const lastAuthenticatedUser = meta['lastAuthenticatedUser'];
  if (lastAuthenticatedUser === undefined || lastAuthenticatedUser === null) return;
  if (!isOwnerRecord(lastAuthenticatedUser)) {
    throw new EvidenceOwnerMismatchError('store metadata lastAuthenticatedUser is malformed');
  }
  const lastAuthenticatedUserId = lastAuthenticatedUser['userId'];
  if (typeof lastAuthenticatedUserId !== 'string' || lastAuthenticatedUserId.length === 0) {
    throw new EvidenceOwnerMismatchError('store metadata lastAuthenticatedUser is malformed');
  }
  assertPresentOwnerFields(
    lastAuthenticatedUser,
    ownerUserId,
    'store metadata lastAuthenticatedUser belongs to another owner',
  );
}

function isOwnerRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

