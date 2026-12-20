export type IndexedDBUpgradeHandler = (db: IDBDatabase, transaction: IDBTransaction | null) => void;

export interface OpenIndexedDBAdaptiveOptions {
  dbName: string;
  targetVersion: number;
  ensureStores?: IndexedDBUpgradeHandler;
  requiredStores?: readonly string[];
  schemaNeedsUpgrade?: (db: IDBDatabase) => boolean;
  prewarmedDatabase?: Promise<IDBDatabase | null>;
}

interface IndexedDBOpenState {
  blockedTimer: ReturnType<typeof setTimeout> | null;
  upgradeFailed: boolean;
  settled: boolean;
}

interface IndexedDBOpenCallbacks {
  rejectOpen(error: unknown): void;
  resolveOpen(db: IDBDatabase): void;
}

/**
 * Open IndexedDB with adaptive version negotiation:
 * 1. Open without explicit version to avoid downgrade VersionError.
 * 2. Upgrade only when schema version or required stores are behind.
 */
export async function openIndexedDBAdaptive(options: OpenIndexedDBAdaptiveOptions): Promise<IDBDatabase> {
  const { dbName, targetVersion, ensureStores, requiredStores = [], schemaNeedsUpgrade } = options;

  if (!Number.isInteger(targetVersion) || targetVersion < 1) {
    throw new Error(`Invalid IndexedDB targetVersion for ${dbName}: ${targetVersion}`);
  }

  const {
    db: existingDb,
    missingStores,
    missingSchema,
  } = await openAndInspectInitialIndexedDatabase(
    dbName,
    options.prewarmedDatabase,
    requiredStores,
    schemaNeedsUpgrade,
  );
  const needsVersionUpgrade = existingDb.version < targetVersion;
  const needsSchemaRepair = missingStores.length > 0 || missingSchema;

  if (!needsVersionUpgrade && !needsSchemaRepair) {
    return existingDb;
  }

  if (needsSchemaRepair && !ensureStores) {
    existingDb.close();
    throw new Error(
      `IndexedDB ${dbName} is missing stores [${missingStores.join(', ')}] but no ensureStores handler was provided`
    );
  }

  const nextVersion = needsVersionUpgrade ? targetVersion : existingDb.version + 1;
  existingDb.close();
  return openIndexedDB(dbName, nextVersion, ensureStores);
}

async function openAndInspectInitialIndexedDatabase(
  dbName: string,
  prewarmedDatabase: Promise<IDBDatabase | null> | undefined,
  requiredStores: readonly string[],
  schemaNeedsUpgrade: ((db: IDBDatabase) => boolean) | undefined,
): Promise<{ db: IDBDatabase; missingStores: string[]; missingSchema: boolean }> {
  const initial = await openInitialIndexedDatabase(dbName, prewarmedDatabase);
  let existingDb = initial.db;
  let verifyPrewarmedConnection = initial.fromPrewarmed;
  try {
    const inspection = inspectExistingDatabase(
      existingDb,
      dbName,
      requiredStores,
      schemaNeedsUpgrade,
      verifyPrewarmedConnection,
    );
    return { db: existingDb, ...inspection };
  } catch (error) {
    closeIndexedDBQuietly(existingDb);
    if (!initial.fromPrewarmed) {
      throw error;
    }
    existingDb = await openIndexedDB(dbName);
    verifyPrewarmedConnection = false;
    try {
      const inspection = inspectExistingDatabase(
        existingDb,
        dbName,
        requiredStores,
        schemaNeedsUpgrade,
        verifyPrewarmedConnection,
      );
      return { db: existingDb, ...inspection };
    } catch (retryError) {
      closeIndexedDBQuietly(existingDb);
      throw retryError;
    }
  }
}

async function openInitialIndexedDatabase(
  dbName: string,
  prewarmedDatabase?: Promise<IDBDatabase | null>,
): Promise<{ db: IDBDatabase; fromPrewarmed: boolean }> {
  if (prewarmedDatabase) {
    let prewarmed: IDBDatabase | null = null;
    try {
      prewarmed = await prewarmedDatabase;
    } catch {
      prewarmed = null;
    }
    if (prewarmed) {
      try {
        if (prewarmed.name === dbName) {
          return { db: prewarmed, fromPrewarmed: true };
        }
      } catch {
        // Fall through and reopen when a prewarmed connection is already closed.
      }
      closeIndexedDBQuietly(prewarmed);
    }
  }
  return { db: await openIndexedDB(dbName), fromPrewarmed: false };
}

function inspectExistingDatabase(
  db: IDBDatabase,
  dbName: string,
  requiredStores: readonly string[],
  schemaNeedsUpgrade: ((db: IDBDatabase) => boolean) | undefined,
  verifyConnection: boolean,
): { missingStores: string[]; missingSchema: boolean } {
  if (db.name !== dbName) {
    throw new Error(`Prewarmed IndexedDB connection name mismatch for ${dbName}`);
  }
  const missingStores = requiredStores.filter(store => !db.objectStoreNames.contains(store));
  const missingSchema = schemaNeedsUpgrade?.(db) === true;
  if (verifyConnection) {
    assertDatabaseTransactionAvailable(db, requiredStores);
  }
  return { missingStores, missingSchema };
}

function assertDatabaseTransactionAvailable(
  db: IDBDatabase,
  requiredStores: readonly string[],
): void {
  const firstStore = typeof db.objectStoreNames.item === 'function'
    ? db.objectStoreNames.item(0)
    : db.objectStoreNames[0];
  const probeStore = requiredStores.find(store => db.objectStoreNames.contains(store))
    ?? firstStore;
  if (!probeStore) {
    return;
  }
  const transaction = db.transaction(probeStore, 'readonly');
  transaction.objectStore(probeStore);
}

function closeIndexedDBQuietly(db: IDBDatabase): void {
  try {
    db.close();
  } catch {
    // The connection may already be closed by a versionchange event.
  }
}

function openIndexedDB(
  dbName: string,
  version?: number,
  ensureStores?: IndexedDBUpgradeHandler
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = createIndexedDBOpenRequest(dbName, version, reject);
    if (!request) return;

    const state: IndexedDBOpenState = {
      blockedTimer: null,
      upgradeFailed: false,
      settled: false,
    };
    attachIndexedDBOpenHandlers({
      request,
      dbName,
      ensureStores,
      state,
      callbacks: createIndexedDBOpenCallbacks(state, resolve, reject),
    });
  });
}

function createIndexedDBOpenRequest(
  dbName: string,
  version: number | undefined,
  reject: (reason?: unknown) => void,
): IDBOpenDBRequest | undefined {
  try {
    return version === undefined ? indexedDB.open(dbName) : indexedDB.open(dbName, version);
  } catch (error) {
    reject(error);
    return undefined;
  }
}

function createIndexedDBOpenCallbacks(
  state: IndexedDBOpenState,
  resolve: (value: IDBDatabase) => void,
  reject: (reason?: unknown) => void,
): IndexedDBOpenCallbacks {
  return {
    rejectOpen: (error: unknown) => {
      if (state.settled) return;
      state.settled = true;
      state.blockedTimer = clearIndexedDBOpenTimer(state.blockedTimer);
      reject(error);
    },
    resolveOpen: (db: IDBDatabase) => {
      if (state.settled) {
        db.close();
        return;
      }
      state.settled = true;
      state.blockedTimer = clearIndexedDBOpenTimer(state.blockedTimer);
      resolve(db);
    },
  };
}

function attachIndexedDBOpenHandlers(options: {
  request: IDBOpenDBRequest;
  dbName: string;
  ensureStores?: IndexedDBUpgradeHandler;
  state: IndexedDBOpenState;
  callbacks: IndexedDBOpenCallbacks;
}): void {
  const { request, dbName, ensureStores, state, callbacks } = options;
  request.onupgradeneeded = () => handleIndexedDBUpgrade(request, ensureStores, state, callbacks);
  request.onsuccess = () => handleIndexedDBOpenSuccess(request, state, callbacks);
  request.onerror = () => {
    callbacks.rejectOpen(request.error ?? new Error(`Unknown IndexedDB error while opening ${dbName}`));
  };
  request.onblocked = () => handleIndexedDBOpenBlocked(dbName, state, callbacks);
}

function handleIndexedDBUpgrade(
  request: IDBOpenDBRequest,
  ensureStores: IndexedDBUpgradeHandler | undefined,
  state: IndexedDBOpenState,
  callbacks: IndexedDBOpenCallbacks,
): void {
  if (!ensureStores) return;
  try {
    ensureStores(request.result, request.transaction ?? null);
  } catch (error) {
    state.upgradeFailed = true;
    request.transaction?.abort();
    callbacks.rejectOpen(error);
  }
}

function handleIndexedDBOpenSuccess(
  request: IDBOpenDBRequest,
  state: IndexedDBOpenState,
  callbacks: IndexedDBOpenCallbacks,
): void {
  if (state.upgradeFailed) {
    state.blockedTimer = clearIndexedDBOpenTimer(state.blockedTimer);
    request.result.close();
    return;
  }
  callbacks.resolveOpen(request.result);
}

function handleIndexedDBOpenBlocked(
  dbName: string,
  state: IndexedDBOpenState,
  callbacks: IndexedDBOpenCallbacks,
): void {
  if (state.settled) return;
  state.blockedTimer = clearIndexedDBOpenTimer(state.blockedTimer);
  state.blockedTimer = setTimeout(() => {
    callbacks.rejectOpen(new Error(`IndexedDB open blocked for ${dbName}`));
  }, 5000);
}

function clearIndexedDBOpenTimer(
  timer: ReturnType<typeof setTimeout> | null,
): null {
  if (timer !== null) {
    clearTimeout(timer);
  }
  return null;
}
