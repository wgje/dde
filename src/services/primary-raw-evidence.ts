import { DB_CONFIG } from '../app/core/state/persistence/indexeddb.service';
import {
  isEntityRecord,
  isSyncCursorRecord,
  isUnknownRecord,
} from './data-safety-indexeddb-local-state';
import {
  openExistingDbWithStatus,
  type ExistingDbOpenResult,
} from './disaster-backup-browser-storage.helpers';
import { encodePrimaryRawEvidenceValue } from './primary-raw-value-codec';

export { encodePrimaryRawEvidenceValue } from './primary-raw-value-codec';

export const PRIMARY_RAW_EVIDENCE_SCHEMA_VERSION = 1 as const;
export const PRIMARY_RAW_EVIDENCE_REQUIRED_CODE = 'PRIMARY_RAW_EVIDENCE_REQUIRED' as const;
export const PRIMARY_RAW_STORE_NAMES = [
  DB_CONFIG.stores.projects,
  DB_CONFIG.stores.tasks,
  DB_CONFIG.stores.connections,
  DB_CONFIG.stores.meta,
  DB_CONFIG.stores.syncCursors,
] as const;

export type PrimaryRawStoreName = typeof PRIMARY_RAW_STORE_NAMES[number];
export type PrimaryRawCoverageStatus = 'complete' | 'partial' | 'missing' | 'blocked' | 'unavailable';
export type PrimaryPhysicalKeyKind = 'string' | 'number' | 'date' | 'binary' | 'array' | 'unavailable';

const STORE_SPECS: ReadonlyArray<{
  readonly name: PrimaryRawStoreName;
  readonly expectedKeyPath: 'id' | 'key';
}> = [
  { name: DB_CONFIG.stores.projects, expectedKeyPath: 'id' },
  { name: DB_CONFIG.stores.tasks, expectedKeyPath: 'id' },
  { name: DB_CONFIG.stores.connections, expectedKeyPath: 'id' },
  { name: DB_CONFIG.stores.meta, expectedKeyPath: 'key' },
  { name: DB_CONFIG.stores.syncCursors, expectedKeyPath: 'key' },
];

export interface PrimaryRawEvidenceFailure {
  readonly code: string;
  readonly path?: string;
  readonly storeName?: PrimaryRawStoreName;
  readonly rowIndex?: number;
}

export interface PrimaryDateKeyEvidence {
  readonly encoding: 'primary-date-key';
  readonly encodingVersion: 1;
  readonly milliseconds: number;
}

export interface PrimaryNumberKeyEvidence {
  readonly encoding: 'primary-number-key';
  readonly encodingVersion: 1;
  readonly value: 'Infinity' | '-Infinity';
}

export interface PrimaryBinaryKeyEvidence {
  readonly encoding: 'primary-binary-key';
  readonly encodingVersion: 1;
  readonly constructorName: string;
  readonly byteLength: number;
  readonly byteOffset?: number;
  readonly bytes: number[];
}

export interface PrimaryPhysicalKeyLimitEvidence {
  readonly encoding: 'primary-physical-key-limit';
  readonly encodingVersion: 1;
  readonly reason: 'depth-limit' | 'cycle' | 'encode-failed';
  readonly maxDepth?: number;
}

export interface PrimaryRawStoreSchema {
  readonly keyPath: string | string[] | null;
  readonly autoIncrement: boolean;
  readonly expectedKeyPath: 'id' | 'key';
  readonly canonical: boolean;
}

export interface PrimaryRawEvidenceRow {
  /** Exact IDBCursor.primaryKey value; Date, non-finite number, and binary keys use explicit tagged descriptors. */
  readonly physicalKey: unknown;
  readonly physicalKeyKind: PrimaryPhysicalKeyKind;
  readonly value: unknown;
}

export interface PrimaryRawStoreEvidence {
  readonly name: PrimaryRawStoreName;
  readonly status: 'captured' | 'partial' | 'missing' | 'not-read';
  readonly complete: boolean;
  readonly schema: PrimaryRawStoreSchema | null;
  readonly rows: PrimaryRawEvidenceRow[];
  readonly observedRowCount: number;
  readonly failures: PrimaryRawEvidenceFailure[];
}

interface MutablePrimaryRawStoreEvidence extends Omit<PrimaryRawStoreEvidence, 'status' | 'complete' | 'schema' | 'rows' | 'observedRowCount' | 'failures'> {
  status: PrimaryRawStoreEvidence['status'];
  complete: boolean;
  schema: PrimaryRawStoreSchema | null;
  rows: PrimaryRawEvidenceRow[];
  observedRowCount: number;
  failures: PrimaryRawEvidenceFailure[];
  readStarted: boolean;
}

export interface PrimaryRawEvidenceCoverage {
  readonly status: PrimaryRawCoverageStatus;
  readonly complete: boolean;
  readonly storeNamesRequested: PrimaryRawStoreName[];
  readonly storeNamesRead: PrimaryRawStoreName[];
  readonly missingStoreNames: PrimaryRawStoreName[];
  readonly schemaMismatchStoreNames: PrimaryRawStoreName[];
  readonly failures: PrimaryRawEvidenceFailure[];
  readonly structuredValueCount?: number;
}

export interface PrimaryRawEvidence {
  readonly schemaVersion: typeof PRIMARY_RAW_EVIDENCE_SCHEMA_VERSION;
  readonly exportKind: 'raw-primary-store-evidence';
  readonly restorable: false;
  readonly deviceScoped: true;
  readonly ownerProven: false;
  readonly dbName: string;
  readonly capturedAt: string;
  readonly coverage: PrimaryRawEvidenceCoverage;
  readonly stores: PrimaryRawStoreEvidence[];
}

export interface PrimaryRawEvidenceAssessment {
  readonly requiresRawEvidence: boolean;
  readonly coverageStatus: PrimaryRawCoverageStatus;
  readonly reasons: string[];
  readonly invalidEntityRowCounts: Record<string, number>;
  readonly entityOwnerMismatchRowCounts?: Record<string, number>;
  readonly entityProjectScopeMismatchRowCounts?: Record<string, number>;
  readonly invalidCursorRowCount: number;
  readonly unexpectedMetaRowCount: number;
  readonly cursorOwnerMismatchRowCount?: number;
  readonly cursorProjectScopeMismatchRowCount?: number;
  readonly metaOwnerMismatch?: boolean;
  readonly schemaMismatchStoreNames: PrimaryRawStoreName[];
}

export class PrimaryRawEvidenceRequiredError extends Error {
  readonly name = 'PrimaryRawEvidenceRequiredError';
  readonly code = PRIMARY_RAW_EVIDENCE_REQUIRED_CODE;

  constructor(readonly assessment: PrimaryRawEvidenceAssessment) {
    super('Strict primary store export requires inspect-only raw evidence');
  }
}

export function isPrimaryRawEvidenceRequiredError(
  error: unknown,
): error is PrimaryRawEvidenceRequiredError {
  return error instanceof Error
    && error.name === 'PrimaryRawEvidenceRequiredError'
    && (error as { code?: unknown }).code === PRIMARY_RAW_EVIDENCE_REQUIRED_CODE;
}

export interface ReadPrimaryRawEvidenceOptions {
  db?: IDBDatabase;
  openDb?: (name: string) => Promise<ExistingDbOpenResult>;
  now?: () => Date;
}

const MAX_PHYSICAL_KEY_DEPTH = 100;

interface PhysicalKeyFrame {
  readonly source: unknown[];
  readonly target: unknown[];
  readonly depth: number;
  readonly path: string;
  index: number;
}

function encodePhysicalKey(key: IDBValidKey): {
  physicalKey: unknown;
  physicalKeyKind: PrimaryPhysicalKeyKind;
  failures: PrimaryRawEvidenceFailure[];
} {
  const physicalKeyKind = classifyPhysicalKey(key);
  if (physicalKeyKind !== 'array') {
    return {
      physicalKey: encodePhysicalKeyLeaf(key),
      physicalKeyKind,
      failures: [],
    };
  }
  const source = key as unknown[];
  const root: unknown[] = new Array(source.length);
  const failures: PrimaryRawEvidenceFailure[] = [];
  const activeArrays = new WeakSet<object>();
  const stack: PhysicalKeyFrame[] = [{
    source,
    target: root,
    depth: 0,
    path: '$',
    index: 0,
  }];
  activeArrays.add(source);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.source.length) {
      activeArrays.delete(frame.source);
      stack.pop();
      continue;
    }
    const index = frame.index;
    frame.index += 1;
    if (!Object.prototype.hasOwnProperty.call(frame.source, index)) continue;
    const segment = frame.source[index];
    const path = `${frame.path}/${index}`;
    if (!Array.isArray(segment)) {
      frame.target[index] = encodePhysicalKeyLeaf(segment);
      continue;
    }
    if (activeArrays.has(segment)) {
      frame.target[index] = physicalKeyLimitEvidence('cycle');
      failures.push({ code: 'physical-key-cycle', path });
      continue;
    }
    if (frame.depth >= MAX_PHYSICAL_KEY_DEPTH - 1) {
      frame.target[index] = physicalKeyLimitEvidence('depth-limit');
      failures.push({ code: 'physical-key-depth-limit', path });
      continue;
    }
    const next: unknown[] = new Array(segment.length);
    frame.target[index] = next;
    activeArrays.add(segment);
    stack.push({
      source: segment,
      target: next,
      depth: frame.depth + 1,
      path,
      index: 0,
    });
  }
  return { physicalKey: root, physicalKeyKind, failures };
}

function classifyPhysicalKey(key: IDBValidKey): PrimaryPhysicalKeyKind {
  if (Array.isArray(key)) return 'array';
  if (key instanceof Date) return 'date';
  if (key instanceof ArrayBuffer || ArrayBuffer.isView(key)) return 'binary';
  if (typeof key === 'number') return 'number';
  if (typeof key === 'string') return 'string';
  return 'unavailable';
}

function encodePhysicalKeyLeaf(key: unknown): unknown {
  if (key instanceof Date) return dateKeyEvidence(key);
  if (typeof key === 'number' && !Number.isFinite(key)) return numberKeyEvidence(key);
  if (key instanceof ArrayBuffer || ArrayBuffer.isView(key)) return binaryKeyEvidence(key);
  return key;
}

function dateKeyEvidence(key: Date): PrimaryDateKeyEvidence {
  const milliseconds = key.getTime();
  if (!Number.isFinite(milliseconds)) throw new Error('Invalid IndexedDB Date key');
  return { encoding: 'primary-date-key', encodingVersion: 1, milliseconds };
}

function numberKeyEvidence(key: number): PrimaryNumberKeyEvidence {
  const value: PrimaryNumberKeyEvidence['value'] | null = key === Number.POSITIVE_INFINITY ? 'Infinity' : key === Number.NEGATIVE_INFINITY ? '-Infinity' : null;
  if (value === null) throw new Error('Invalid IndexedDB number key');
  return { encoding: 'primary-number-key', encodingVersion: 1, value };
}

function physicalKeyLimitEvidence(
  reason: PrimaryPhysicalKeyLimitEvidence['reason'],
): PrimaryPhysicalKeyLimitEvidence {
  return {
    encoding: 'primary-physical-key-limit',
    encodingVersion: 1,
    reason,
    ...(reason === 'depth-limit' ? { maxDepth: MAX_PHYSICAL_KEY_DEPTH } : {}),
  };
}

function binaryKeyEvidence(key: ArrayBuffer | ArrayBufferView): PrimaryBinaryKeyEvidence {
  const bytes = key instanceof ArrayBuffer
    ? new Uint8Array(key)
    : new Uint8Array(key.buffer, key.byteOffset, key.byteLength);
  return {
    encoding: 'primary-binary-key',
    encodingVersion: 1,
    constructorName: key instanceof ArrayBuffer ? 'ArrayBuffer' : (key.constructor?.name ?? 'ArrayBufferView'),
    byteLength: bytes.byteLength,
    ...(key instanceof ArrayBuffer ? {} : { byteOffset: key.byteOffset }),
    bytes: Array.from(bytes),
  };
}

function observeTransaction(transaction: IDBTransaction): Promise<{ ok: boolean; errorName: string | null }> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (ok: boolean, errorName: string | null): void => {
      if (settled) return;
      settled = true;
      resolve({ ok, errorName });
    };
    transaction.oncomplete = () => finish(true, null);
    transaction.onerror = () => finish(false, transaction.error?.name ?? 'Error');
    transaction.onabort = () => finish(false, transaction.error?.name ?? 'AbortError');
  });
}

function emptyStoreEvidence(
  name: PrimaryRawStoreName,
  status: 'missing' | 'not-read',
  failureCode: string,
): MutablePrimaryRawStoreEvidence {
  return {
    name,
    status,
    complete: false,
    schema: null,
    rows: [],
    observedRowCount: 0,
    failures: [{ code: failureCode }],
    readStarted: false,
  };
}

function toPublicStoreEvidence(store: MutablePrimaryRawStoreEvidence): PrimaryRawStoreEvidence {
  const { readStarted: _readStarted, ...publicStore } = store;
  return publicStore;
}

function buildUnopenedEvidence(
  dbName: string,
  capturedAt: string,
  status: 'missing' | 'blocked' | 'unavailable',
  failureCode: string,
): PrimaryRawEvidence {
  const failure: PrimaryRawEvidenceFailure = { code: failureCode };
  return {
    schemaVersion: PRIMARY_RAW_EVIDENCE_SCHEMA_VERSION,
    exportKind: 'raw-primary-store-evidence',
    restorable: false,
    deviceScoped: true,
    ownerProven: false,
    dbName,
    capturedAt,
    coverage: {
      status,
      complete: false,
      storeNamesRequested: [...PRIMARY_RAW_STORE_NAMES],
      storeNamesRead: [],
      missingStoreNames: [],
      schemaMismatchStoreNames: [],
      failures: [failure],
      structuredValueCount: 0,
    },
    stores: PRIMARY_RAW_STORE_NAMES.map(name => toPublicStoreEvidence(emptyStoreEvidence(name, 'not-read', failureCode))),
  };
}

function readStoreRows(store: IDBObjectStore, result: MutablePrimaryRawStoreEvidence): Promise<void> {
  result.readStarted = true;
  return new Promise((resolve, reject) => {
    let request: IDBRequest<IDBCursorWithValue | null>;
    try {
      request = store.openCursor();
    } catch {
      reject(new Error('cursor-open-failed'));
      return;
    }
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        result.complete = result.failures.length === 0;
        result.status = result.complete ? 'captured' : 'partial';
        resolve();
        return;
      }
      const rowIndex = result.observedRowCount;
      result.observedRowCount += 1;
      try {
        const encodedKey = encodePhysicalKey(cursor.primaryKey);
        result.rows.push({
          physicalKey: encodedKey.physicalKey,
          physicalKeyKind: encodedKey.physicalKeyKind,
          value: cursor.value,
        });
        for (const failure of encodedKey.failures) {
          result.failures.push({ ...failure, rowIndex });
        }
      } catch {
        result.rows.push({
          physicalKey: {
            encoding: 'primary-physical-key-limit',
            encodingVersion: 1,
            reason: 'encode-failed',
          },
          physicalKeyKind: 'unavailable',
          value: cursor.value,
        });
        result.failures.push({ code: 'row-key-encode-failed', rowIndex });
      }
      try {
        cursor.continue();
      } catch {
        reject(new Error('cursor-continue-failed'));
      }
    };
    request.onerror = () => reject(new Error('cursor-read-failed'));
  });
}

async function readFromPrimaryDatabase(
  db: IDBDatabase,
  capturedAt: string,
): Promise<PrimaryRawEvidence> {
  const presentSpecs = STORE_SPECS.filter(spec => db.objectStoreNames.contains(spec.name));
  const missingStoreNames = STORE_SPECS
    .filter(spec => !db.objectStoreNames.contains(spec.name))
    .map(spec => spec.name);
  const storesBySpec = new Map<PrimaryRawStoreName, MutablePrimaryRawStoreEvidence>();
  for (const spec of STORE_SPECS) {
    storesBySpec.set(spec.name, missingStoreNames.includes(spec.name)
      ? emptyStoreEvidence(spec.name, 'missing', 'store-missing')
      : {
        name: spec.name,
        status: 'not-read',
        complete: false,
        schema: null,
        rows: [],
        observedRowCount: 0,
        failures: [],
        readStarted: false,
      });
  }

  let transaction: IDBTransaction | null = null;
  let transactionFailure: PrimaryRawEvidenceFailure[] = [];
  try {
    if (presentSpecs.length > 0) {
      transaction = db.transaction(presentSpecs.map(spec => spec.name), 'readonly');
    }
  } catch {
    transaction = null;
  }

  if (presentSpecs.length > 0 && !transaction) {
    return {
      schemaVersion: PRIMARY_RAW_EVIDENCE_SCHEMA_VERSION,
      exportKind: 'raw-primary-store-evidence',
      restorable: false,
      deviceScoped: true,
      ownerProven: false,
      dbName: db.name,
      capturedAt,
      coverage: {
        status: 'partial',
        complete: false,
        storeNamesRequested: [...PRIMARY_RAW_STORE_NAMES],
        storeNamesRead: [],
        missingStoreNames,
        schemaMismatchStoreNames: [],
        failures: [{ code: 'transaction-create-failed' }, ...missingStoreNames.map(() => ({ code: 'store-missing' }))],
        structuredValueCount: 0,
      },
      stores: STORE_SPECS.map(spec => toPublicStoreEvidence(storesBySpec.get(spec.name)!)),
    };
  }

  if (transaction) {
    const completion = observeTransaction(transaction);
    const cursorReads: Promise<void>[] = [];
    for (const spec of presentSpecs) {
      const result = storesBySpec.get(spec.name)!;
      try {
        const store = transaction.objectStore(spec.name);
        const schema: PrimaryRawStoreSchema = {
          keyPath: store.keyPath as string | string[] | null,
          autoIncrement: store.autoIncrement,
          expectedKeyPath: spec.expectedKeyPath,
          canonical: store.keyPath === spec.expectedKeyPath && store.autoIncrement === false,
        };
        storesBySpec.set(spec.name, { ...result, schema });
        cursorReads.push(readStoreRows(store, storesBySpec.get(spec.name)!));
      } catch {
        transactionFailure = [{ code: 'transaction-unavailable' }];
        break;
      }
    }
    const settled = await Promise.allSettled(cursorReads);
    const outcome = await completion;
    settled.forEach((entry, index) => {
      if (entry.status === 'rejected') {
        const spec = presentSpecs[index]!;
        const result = storesBySpec.get(spec.name)!;
        storesBySpec.set(spec.name, {
          ...result,
          status: 'partial',
          complete: false,
          failures: [...result.failures, { code: 'cursor-read-failed' }],
        });
      }
    });
    if (!outcome.ok) {
      const failureCode = outcome.errorName === 'AbortError' ? 'transaction-aborted' : 'transaction-failed';
      for (const spec of presentSpecs) {
        const result = storesBySpec.get(spec.name)!;
        if (!result.readStarted) continue;
        storesBySpec.set(spec.name, {
          ...result,
          status: 'partial',
          complete: false,
        });
      }
      transactionFailure = [{ code: transactionFailure.length > 0 ? transactionFailure[0]!.code : failureCode }];
    }
  }

  let structuredValueCount = 0;
  for (const store of storesBySpec.values()) {
    for (let index = 0; index < store.rows.length; index += 1) {
      const row = store.rows[index]!;
      try {
        const encoded = await encodePrimaryRawEvidenceValue(row.value);
        store.rows[index] = { ...row, value: encoded.value };
        structuredValueCount += encoded.structuredValueCount;
        if (!encoded.complete || encoded.failures.length > 0) {
          const failures = encoded.failures.length > 0
            ? encoded.failures
            : [{ code: 'value-encoding-incomplete', path: '$' }];
          for (const failure of failures) {
            store.failures.push({ code: failure.code, path: failure.path, rowIndex: index });
          }
          store.complete = false;
          if (store.readStarted) store.status = 'partial';
        }
      } catch {
        store.rows[index] = {
          ...row,
          value: {
            encoding: 'primary-raw-value',
            encodingVersion: 1,
            type: 'UnavailableValue',
            reason: 'row-value-encode-failed',
          },
        };
        store.failures.push({ code: 'row-value-encode-failed', path: '$', rowIndex: index });
        store.complete = false;
        if (store.readStarted) store.status = 'partial';
      }
    }
  }

  const mutableStores = STORE_SPECS.map(spec => storesBySpec.get(spec.name)!);
  const stores = mutableStores.map(toPublicStoreEvidence);
  const missingFailures: PrimaryRawEvidenceFailure[] = missingStoreNames.map(name => ({
    code: 'store-missing',
    storeName: name,
  }));
  const rowFailures: PrimaryRawEvidenceFailure[] = stores.flatMap(store => store.failures.map(failure => ({
    ...failure,
    storeName: failure.storeName ?? store.name,
  })));
  const seenFailures = new Set<string>();
  const failures = [...missingFailures, ...rowFailures, ...transactionFailure].filter(failure => {
    const key = `${failure.code}\u0000${failure.path ?? ''}\u0000${failure.storeName ?? ''}\u0000${failure.rowIndex ?? ''}`;
    if (seenFailures.has(key)) return false;
    seenFailures.add(key);
    return true;
  });
  const schemaMismatchStoreNames = stores
    .filter(store => store.schema !== null && !store.schema.canonical)
    .map(store => store.name);
  const storeNamesRead = mutableStores.filter(store => store.readStarted).map(store => store.name);
  const complete = missingStoreNames.length === 0
    && schemaMismatchStoreNames.length === 0
    && failures.length === 0
    && stores.every(store => store.complete);

  return {
    schemaVersion: PRIMARY_RAW_EVIDENCE_SCHEMA_VERSION,
    exportKind: 'raw-primary-store-evidence',
    restorable: false,
    deviceScoped: true,
    ownerProven: false,
    dbName: db.name,
    capturedAt,
    coverage: {
      status: complete ? 'complete' : 'partial',
      complete,
      storeNamesRequested: [...PRIMARY_RAW_STORE_NAMES],
      storeNamesRead,
      missingStoreNames,
      schemaMismatchStoreNames,
      failures,
      structuredValueCount,
    },
    stores,
  };
}

export async function readPrimaryRawEvidence(
  options: ReadPrimaryRawEvidenceOptions = {},
): Promise<PrimaryRawEvidence> {
  const capturedAt = (options.now?.() ?? new Date()).toISOString();
  let db = options.db;
  let ownsDb = false;
  if (!db) {
    let opened: ExistingDbOpenResult;
    try {
      opened = await (options.openDb ?? openExistingDbWithStatus)(DB_CONFIG.name);
    } catch {
      return buildUnopenedEvidence(DB_CONFIG.name, capturedAt, 'unavailable', 'database-open-failed');
    }
    if (opened.status === 'missing') {
      return buildUnopenedEvidence(DB_CONFIG.name, capturedAt, 'missing', 'database-missing');
    }
    if (opened.status === 'blocked') {
      return buildUnopenedEvidence(DB_CONFIG.name, capturedAt, 'blocked', 'database-blocked');
    }
    if (opened.status === 'read-error') {
      return buildUnopenedEvidence(DB_CONFIG.name, capturedAt, 'unavailable', 'database-open-failed');
    }
    db = opened.db;
    ownsDb = true;
  }
  try {
    return await readFromPrimaryDatabase(db, capturedAt);
  } catch {
    return buildUnopenedEvidence(db.name, capturedAt, 'unavailable', 'database-read-failed');
  } finally {
    if (ownsDb) db.close();
  }
}

export function assessPrimaryRawEvidenceForStrictExport(
  evidence: PrimaryRawEvidence,
  expectedOwnerUserId?: string,
): PrimaryRawEvidenceAssessment {
  const invalidEntityRowCounts: Record<string, number> = {};
  const entityOwnerMismatchRowCounts: Record<string, number> = {};
  const entityProjectScopeMismatchRowCounts: Record<string, number> = {};
  const reasons: string[] = [];
  if (evidence.coverage.status === 'missing') {
    return {
      requiresRawEvidence: false,
      coverageStatus: evidence.coverage.status,
      reasons: ['database-missing'],
      invalidEntityRowCounts,
      entityOwnerMismatchRowCounts,
      entityProjectScopeMismatchRowCounts,
      invalidCursorRowCount: 0,
      unexpectedMetaRowCount: 0,
      cursorOwnerMismatchRowCount: 0,
      cursorProjectScopeMismatchRowCount: 0,
      metaOwnerMismatch: false,
      schemaMismatchStoreNames: [...evidence.coverage.schemaMismatchStoreNames],
    };
  }
  if (evidence.coverage.status !== 'complete' || !evidence.coverage.complete) {
    reasons.push(`raw-capture-${evidence.coverage.status}`);
    for (const failure of evidence.coverage.failures) {
      if (!reasons.includes(failure.code)) reasons.push(failure.code);
    }
  }
  for (const name of evidence.coverage.schemaMismatchStoreNames) {
    reasons.push(`schema-mismatch:${name}`);
  }
  if ((evidence.coverage.structuredValueCount ?? 0) > 0) {
    reasons.push('structured-clone-values-require-raw-evidence');
  }

  const byName = new Map(evidence.stores.map(store => [store.name, store]));
  const entityStoreNames = [
    DB_CONFIG.stores.projects,
    DB_CONFIG.stores.tasks,
    DB_CONFIG.stores.connections,
  ] as const;
  const capturedProjectIds = capturedProjectIdSet(
    byName.get(DB_CONFIG.stores.projects)?.rows ?? [],
  );
  for (const storeName of entityStoreNames) {
    const rows = byName.get(storeName)?.rows ?? [];
    const invalid = rows.filter(row => (
      !isUnknownRecord(row.value) || !isEntityRecord(row.value)
    )).length;
    invalidEntityRowCounts[storeName] = invalid;
    if (invalid > 0) reasons.push(`filtered-entity-rows:${storeName}:${invalid}`);
    const ownerMismatch = expectedOwnerUserId === undefined
      ? 0
      : rows.filter(row => entityRowHasOwnerMismatch(row, expectedOwnerUserId)).length;
    entityOwnerMismatchRowCounts[storeName] = ownerMismatch;
    if (ownerMismatch > 0) {
      reasons.push(`entity-owner-mismatch:${storeName}:${ownerMismatch}`);
    }
    const projectScopeMismatch = storeName === DB_CONFIG.stores.projects
      ? 0
      : rows.filter(row => entityRowHasProjectScopeMismatch(row, capturedProjectIds)).length;
    entityProjectScopeMismatchRowCounts[storeName] = projectScopeMismatch;
    if (projectScopeMismatch > 0) {
      reasons.push(`entity-project-scope-mismatch:${storeName}:${projectScopeMismatch}`);
    }
  }
  const invalidCursorRowCount = byName.get(DB_CONFIG.stores.syncCursors)?.rows.filter(row => (
    !isUnknownRecord(row.value) || !isSyncCursorRecord(row.value)
  )).length ?? 0;
  if (invalidCursorRowCount > 0) reasons.push(`filtered-cursor-rows:${invalidCursorRowCount}`);
  const cursorRows = byName.get(DB_CONFIG.stores.syncCursors)?.rows ?? [];
  const cursorOwnerMismatchRowCount = expectedOwnerUserId === undefined
    ? 0
    : cursorRows.filter(row => cursorRowHasOwnerMismatch(row, expectedOwnerUserId)).length;
  if (cursorOwnerMismatchRowCount > 0) reasons.push(`cursor-owner-mismatch:${cursorOwnerMismatchRowCount}`);
  const cursorProjectScopeMismatchRowCount = expectedOwnerUserId === undefined
    ? 0
    : cursorRows.filter(row => (
        !cursorRowHasOwnerMismatch(row, expectedOwnerUserId)
        && cursorRowHasProjectScopeMismatch(row, expectedOwnerUserId, capturedProjectIds)
      )).length;
  if (cursorProjectScopeMismatchRowCount > 0) {
    reasons.push(`cursor-project-scope-mismatch:${cursorProjectScopeMismatchRowCount}`);
  }

  const metaRows = byName.get(DB_CONFIG.stores.meta)?.rows ?? [];
  let unexpectedMetaRowCount = 0;
  if (metaRows.length > 1) {
    unexpectedMetaRowCount = metaRows.length;
    reasons.push(`extra-meta-rows:${metaRows.length}`);
  } else if (metaRows.length === 1) {
    const row = metaRows[0]!;
    if (!isUnknownRecord(row.value) || row.value['key'] !== 'meta' || row.physicalKey !== 'meta') {
      unexpectedMetaRowCount = 1;
      reasons.push('invalid-meta-row');
    }
  }
  const metaOwnerMismatch = expectedOwnerUserId !== undefined
    && metaRows.length === 1
    && isUnknownRecord(metaRows[0]!.value)
    && metaRowHasOwnerMismatch(metaRows[0]!.value, expectedOwnerUserId);
  if (metaOwnerMismatch) reasons.push('meta-owner-mismatch');

  return {
    requiresRawEvidence: reasons.length > 0,
    coverageStatus: evidence.coverage.status,
    reasons,
    invalidEntityRowCounts,
    entityOwnerMismatchRowCounts,
    entityProjectScopeMismatchRowCounts,
    invalidCursorRowCount,
    unexpectedMetaRowCount,
    cursorOwnerMismatchRowCount,
    cursorProjectScopeMismatchRowCount,
    metaOwnerMismatch,
    schemaMismatchStoreNames: [...evidence.coverage.schemaMismatchStoreNames],
  };
}

function capturedProjectIdSet(rows: PrimaryRawEvidenceRow[]): Set<string> {
  const projectIds = new Set<string>();
  for (const row of rows) {
    if (typeof row.physicalKey === 'string' && row.physicalKey.length > 0) {
      projectIds.add(row.physicalKey);
    }
    if (isUnknownRecord(row.value)
      && typeof row.value['id'] === 'string'
      && row.value['id'].length > 0) {
      projectIds.add(row.value['id']);
    }
  }
  return projectIds;
}

function entityRowHasOwnerMismatch(
  row: PrimaryRawEvidenceRow,
  expectedOwnerUserId: string,
): boolean {
  return isUnknownRecord(row.value)
    && isEntityRecord(row.value)
    && ownerFieldsMismatch(row.value, expectedOwnerUserId);
}

function entityRowHasProjectScopeMismatch(
  row: PrimaryRawEvidenceRow,
  capturedProjectIds: ReadonlySet<string>,
): boolean {
  if (!isUnknownRecord(row.value) || !isEntityRecord(row.value)) return false;
  if (!Object.prototype.hasOwnProperty.call(row.value, 'projectId')) return false;
  const projectId = row.value['projectId'];
  if (projectId === undefined || projectId === null) return false;
  return typeof projectId !== 'string'
    || projectId.length === 0
    || !capturedProjectIds.has(projectId);
}

function cursorRowHasOwnerMismatch(
  row: PrimaryRawEvidenceRow,
  expectedOwnerUserId: string,
): boolean {
  if (!isUnknownRecord(row.value) || !isSyncCursorRecord(row.value)) return false;
  const value = row.value;
  const key = value['key'];
  const prefix = `project:${expectedOwnerUserId}:`;
  if (typeof key !== 'string' || !key.startsWith(prefix) || key.length <= prefix.length) return true;
  const projectId = key.slice(prefix.length);
  for (const ownerField of ['ownerUserId', 'userId']) {
    if (Object.prototype.hasOwnProperty.call(value, ownerField)
      && value[ownerField] !== expectedOwnerUserId) return true;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'projectId') && value['projectId'] !== projectId) return true;
  if (Object.prototype.hasOwnProperty.call(value, 'scope') && value['scope'] !== 'project') return true;
  return row.physicalKey !== key;
}

function cursorRowHasProjectScopeMismatch(
  row: PrimaryRawEvidenceRow,
  expectedOwnerUserId: string,
  capturedProjectIds: ReadonlySet<string>,
): boolean {
  if (!isUnknownRecord(row.value) || !isSyncCursorRecord(row.value)) return false;
  const key = row.value['key'];
  const prefix = `project:${expectedOwnerUserId}:`;
  if (typeof key !== 'string' || !key.startsWith(prefix)) return false;
  const projectId = key.slice(prefix.length);
  return projectId.length === 0 || !capturedProjectIds.has(projectId);
}

function metaRowHasOwnerMismatch(
  value: Record<string, unknown>,
  expectedOwnerUserId: string,
): boolean {
  if (ownerFieldsMismatch(value, expectedOwnerUserId)) return true;
  const lastAuthenticatedUser = value['lastAuthenticatedUser'];
  if (lastAuthenticatedUser === undefined || lastAuthenticatedUser === null) return false;
  if (!isUnknownRecord(lastAuthenticatedUser)) return true;
  const userId = lastAuthenticatedUser['userId'];
  return typeof userId !== 'string'
    || userId.length === 0
    || userId !== expectedOwnerUserId
    || ownerFieldsMismatch(lastAuthenticatedUser, expectedOwnerUserId);
}

function ownerFieldsMismatch(
  value: Record<string, unknown>,
  expectedOwnerUserId: string,
): boolean {
  for (const ownerField of ['ownerUserId', 'userId']) {
    if (Object.prototype.hasOwnProperty.call(value, ownerField)
      && value[ownerField] !== null
      && value[ownerField] !== undefined
      && value[ownerField] !== expectedOwnerUserId) return true;
  }
  return false;
}
