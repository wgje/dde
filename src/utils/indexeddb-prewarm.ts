import { FOCUS_MODE_DATABASE_NAME } from '../config/focus-database.config';

interface PrewarmedDatabaseState {
  promise: Promise<IDBDatabase | null>;
  db: IDBDatabase | null;
  phase: 'enumerating' | 'opening' | 'ready';
  claimed: boolean;
  cancelled: boolean;
  versionChangeHandler: (() => void) | null;
}

const prewarmedDatabases = new Map<string, PrewarmedDatabaseState>();

export function prewarmExistingFocusModeDatabase(): Promise<IDBDatabase | null> {
  return prewarmExistingIndexedDatabase(FOCUS_MODE_DATABASE_NAME);
}

export function prewarmExistingIndexedDatabase(dbName: string): Promise<IDBDatabase | null> {
  const existing = prewarmedDatabases.get(dbName);
  if (existing) {
    return existing.promise;
  }

  const factory = typeof indexedDB === 'undefined' ? null : indexedDB;
  if (!factory || typeof factory.databases !== 'function') {
    return Promise.resolve(null);
  }

  const state: PrewarmedDatabaseState = {
    promise: Promise.resolve(null),
    db: null,
    phase: 'enumerating',
    claimed: false,
    cancelled: false,
    versionChangeHandler: null,
  };
  state.promise = openExistingIndexedDatabase(factory, dbName, state)
    .then((db) => {
      if (db && prewarmedDatabases.get(dbName) !== state) {
        db.close();
        return null;
      }
      if (!db && prewarmedDatabases.get(dbName) === state) {
        prewarmedDatabases.delete(dbName);
      }
      return db;
    })
    .catch(() => {
      if (prewarmedDatabases.get(dbName) === state) {
        prewarmedDatabases.delete(dbName);
      }
      return null;
    });
  prewarmedDatabases.set(dbName, state);
  return state.promise;
}

export async function acquirePrewarmedIndexedDatabase(
  dbName: string,
): Promise<IDBDatabase | null> {
  const state = prewarmedDatabases.get(dbName);
  if (!state || state.claimed) {
    return null;
  }
  if (state.phase === 'enumerating') {
    state.cancelled = true;
    prewarmedDatabases.delete(dbName);
    return null;
  }

  state.claimed = true;
  const db = await state.promise;
  if (prewarmedDatabases.get(dbName) === state) {
    prewarmedDatabases.delete(dbName);
  }
  return db;
}

export function resetPrewarmedIndexedDatabaseForTests(dbName?: string): void {
  for (const [name, state] of prewarmedDatabases) {
    if (dbName !== undefined && name !== dbName) {
      continue;
    }
    state.cancelled = true;
    if (state.db) {
      if (state.versionChangeHandler) {
        state.db.removeEventListener('versionchange', state.versionChangeHandler);
      }
      state.db.close();
    }
    prewarmedDatabases.delete(name);
  }
}

async function openExistingIndexedDatabase(
  factory: IDBFactory,
  dbName: string,
  state: PrewarmedDatabaseState,
): Promise<IDBDatabase | null> {
  let databases: IDBDatabaseInfo[] | null = null;
  try {
    databases = await factory.databases();
  } catch {
    databases = null;
  }
  if (
    state.cancelled
    || !databases
    || !databases.some(database => database.name === dbName)
  ) {
    return null;
  }

  state.phase = 'opening';
  const db = await openExistingIndexedDatabaseConnection(factory, dbName, state);
  if (db && !state.cancelled) {
    state.phase = 'ready';
  }
  return db;
}

function openExistingIndexedDatabaseConnection(
  factory: IDBFactory,
  dbName: string,
  state: PrewarmedDatabaseState,
): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest | null = null;
    try {
      request = factory.open(dbName);
    } catch {
      request = null;
    }
    if (!request) {
      resolve(null);
      return;
    }

    let upgradeAttempted = false;
    let settled = false;
    const resolveSingle = (db: IDBDatabase | null): void => {
      if (settled) {
        db?.close();
        return;
      }
      settled = true;
      resolve(db);
    };

    request.onupgradeneeded = () => {
      upgradeAttempted = true;
      try {
        request?.transaction?.abort();
      } catch {
        // The request still terminates through onerror when abort is unavailable.
      }
    };
    request.onsuccess = () => {
      const db = request!.result;
      if (upgradeAttempted || settled) {
        db.close();
        resolveSingle(null);
        return;
      }
      attachPrewarmedVersionChangeLifecycle(db, dbName, state);
      resolveSingle(db);
    };
    request.onerror = () => resolveSingle(null);
    request.onblocked = () => resolveSingle(null);
  });
}

function attachPrewarmedVersionChangeLifecycle(
  db: IDBDatabase,
  dbName: string,
  state: PrewarmedDatabaseState,
): void {
  const versionChangeHandler = (): void => {
    db.close();
    if (prewarmedDatabases.get(dbName) === state) {
      prewarmedDatabases.delete(dbName);
    }
  };
  state.db = db;
  state.versionChangeHandler = versionChangeHandler;
  db.addEventListener('versionchange', versionChangeHandler, { once: true });
}
