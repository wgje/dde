import { afterEach, describe, expect, it, vi } from 'vitest';
import { openIndexedDBAdaptive } from './indexeddb-open';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function createDbName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function openRawDB(
  dbName: string,
  version?: number,
  onUpgrade?: (db: IDBDatabase) => void
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = version === undefined ? indexedDB.open(dbName) : indexedDB.open(dbName, version);
    request.onupgradeneeded = () => onUpgrade?.(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Unknown IndexedDB error'));
  });
}

function deleteRawDB(dbName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(dbName);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error(`Failed to delete IndexedDB ${dbName}`));
    request.onblocked = () => reject(new Error(`Delete blocked for IndexedDB ${dbName}`));
  });
}

describe('openIndexedDBAdaptive', () => {
  it('reuses a prewarmed connection after completing the full adaptive schema check', async () => {
    const dbName = createDbName('idb-adaptive-prewarmed-reuse');
    const close = vi.fn();
    const contains = vi.fn(() => true);
    const transaction = vi.fn(() => ({ objectStore: vi.fn() }));
    const prewarmed = {
      name: dbName,
      version: 3,
      close,
      transaction,
      objectStoreNames: { length: 1, contains },
    } as unknown as IDBDatabase;
    const open = vi.fn();
    vi.stubGlobal('indexedDB', { open });
    const schemaNeedsUpgrade = vi.fn(() => false);

    const db = await openIndexedDBAdaptive({
      dbName,
      targetVersion: 2,
      requiredStores: ['black_box_entries'],
      schemaNeedsUpgrade,
      prewarmedDatabase: Promise.resolve(prewarmed),
    });

    expect(db).toBe(prewarmed);
    expect(open).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(contains).toHaveBeenCalledWith('black_box_entries');
    expect(schemaNeedsUpgrade).toHaveBeenCalledWith(prewarmed);
    expect(transaction).toHaveBeenCalledWith('black_box_entries', 'readonly');
  });

  it('rejects a closed prewarmed connection and reopens a live database', async () => {
    const dbName = createDbName('idb-adaptive-prewarmed-closed');
    vi.stubGlobal('indexedDB', new IDBFactory());
    const closed = await openRawDB(dbName, 2, db => {
      if (!db.objectStoreNames.contains('black_box_entries')) {
        db.createObjectStore('black_box_entries', { keyPath: 'id' });
      }
    });
    closed.close();

    let reopenedDb: IDBDatabase | null = null;
    try {
      const openSpy = vi.spyOn(indexedDB, 'open');
      const db = await openIndexedDBAdaptive({
        dbName,
        targetVersion: 2,
        requiredStores: ['black_box_entries'],
        prewarmedDatabase: Promise.resolve(closed),
      });

      expect(db).not.toBe(closed);
      expect(openSpy).toHaveBeenCalledWith(dbName);
      reopenedDb = db;
      expect(db.transaction('black_box_entries', 'readonly').objectStore('black_box_entries')).toBeDefined();
    } finally {
      reopenedDb?.close();
      await deleteRawDB(dbName);
    }
  });

  it('closes a stale prewarmed connection and runs the normal schema repair path', async () => {
    const dbName = createDbName('idb-adaptive-prewarmed-repair');
    const prewarmedClose = vi.fn();
    const prewarmed = {
      name: dbName,
      version: 3,
      close: prewarmedClose,
      objectStoreNames: { length: 0, contains: () => false },
    } as unknown as IDBDatabase;
    const upgraded = {
      name: dbName,
      version: 4,
      close: vi.fn(),
      objectStoreNames: { length: 1, contains: () => true },
    } as unknown as IDBDatabase;
    const open = vi.fn(() => {
      const request = {
        error: null,
        result: upgraded,
        transaction: null,
        onblocked: null,
        onerror: null,
        onsuccess: null,
        onupgradeneeded: null,
      } as unknown as IDBOpenDBRequest;
      queueMicrotask(() => {
        request.onupgradeneeded?.({} as IDBVersionChangeEvent);
        request.onsuccess?.({} as Event);
      });
      return request;
    });
    vi.stubGlobal('indexedDB', { open });
    const ensureStores = vi.fn();

    const db = await openIndexedDBAdaptive({
      dbName,
      targetVersion: 3,
      requiredStores: ['sync_metadata'],
      ensureStores,
      prewarmedDatabase: Promise.resolve(prewarmed),
    });

    expect(prewarmedClose).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(dbName, 4);
    expect(ensureStores).toHaveBeenCalledWith(upgraded, null);
    expect(db).toBe(upgraded);
  });

  it('falls back to a normal open when prewarm finds no existing connection', async () => {
    const dbName = createDbName('idb-adaptive-prewarmed-rejected');
    const fallback = {
      name: dbName,
      version: 2,
      close: vi.fn(),
      objectStoreNames: { length: 1, contains: () => true },
    } as unknown as IDBDatabase;
    const open = vi.fn(() => {
      const request = {
        error: null,
        result: fallback,
        transaction: null,
        onblocked: null,
        onerror: null,
        onsuccess: null,
        onupgradeneeded: null,
      } as unknown as IDBOpenDBRequest;
      queueMicrotask(() => request.onsuccess?.({} as Event));
      return request;
    });
    vi.stubGlobal('indexedDB', { open });

    const db = await openIndexedDBAdaptive({
      dbName,
      targetVersion: 2,
      requiredStores: ['black_box_entries'],
      prewarmedDatabase: Promise.resolve(null),
    });

    expect(open).toHaveBeenCalledWith(dbName);
    expect(db).toBe(fallback);
  });

  it('closes a database that succeeds after a blocked open timeout already rejected', async () => {
    vi.useFakeTimers();
    const dbName = 'idb-adaptive-blocked-late-success';
    const close = vi.fn();
    const request = {
      error: null,
      result: {
        close,
        objectStoreNames: { contains: () => false },
        version: 1,
      } as unknown as IDBDatabase,
      onblocked: null,
      onerror: null,
      onsuccess: null,
      onupgradeneeded: null,
      transaction: null,
    } as unknown as IDBOpenDBRequest;

    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => request),
    });

    const openPromise = openIndexedDBAdaptive({ dbName, targetVersion: 1 });
    const rejection = expect(openPromise).rejects.toThrow(`IndexedDB open blocked for ${dbName}`);

    request.onblocked?.({} as IDBVersionChangeEvent);
    await vi.advanceTimersByTimeAsync(5000);
    await rejection;

    request.onsuccess?.({} as Event);

    expect(close).toHaveBeenCalledOnce();
  });

  it('reuses existing higher version without downgrade open', async () => {
    const dbName = createDbName('idb-adaptive-existing');

    try {
      const existingDb = await openRawDB(dbName, 3, db => {
        if (!db.objectStoreNames.contains('black_box_entries')) {
          db.createObjectStore('black_box_entries', { keyPath: 'id' });
        }
      });
      existingDb.close();

      const db = await openIndexedDBAdaptive({
        dbName,
        targetVersion: 2,
        requiredStores: ['black_box_entries'],
      });

      expect(db.version).toBe(3);
      expect(db.objectStoreNames.contains('black_box_entries')).toBe(true);
      db.close();
    } finally {
      await deleteRawDB(dbName);
    }
  });

  it('creates latest schema for a fresh database', async () => {
    const dbName = createDbName('idb-adaptive-fresh');

    try {
      const db = await openIndexedDBAdaptive({
        dbName,
        targetVersion: 3,
        requiredStores: ['black_box_entries', 'sync_metadata'],
        ensureStores: upgraded => {
          if (!upgraded.objectStoreNames.contains('black_box_entries')) {
            upgraded.createObjectStore('black_box_entries', { keyPath: 'id' });
          }
          if (!upgraded.objectStoreNames.contains('sync_metadata')) {
            upgraded.createObjectStore('sync_metadata', { keyPath: 'key' });
          }
        },
      });

      expect(db.version).toBe(3);
      expect(db.objectStoreNames.contains('black_box_entries')).toBe(true);
      expect(db.objectStoreNames.contains('sync_metadata')).toBe(true);
      db.close();
    } finally {
      await deleteRawDB(dbName);
    }
  });

  it('repairs missing stores by bumping schema version', async () => {
    const dbName = createDbName('idb-adaptive-repair');

    try {
      const existingDb = await openRawDB(dbName, 3, db => {
        if (!db.objectStoreNames.contains('black_box_entries')) {
          db.createObjectStore('black_box_entries', { keyPath: 'id' });
        }
      });
      existingDb.close();

      const db = await openIndexedDBAdaptive({
        dbName,
        targetVersion: 3,
        requiredStores: ['black_box_entries', 'sync_metadata'],
        ensureStores: upgraded => {
          if (!upgraded.objectStoreNames.contains('sync_metadata')) {
            upgraded.createObjectStore('sync_metadata', { keyPath: 'key' });
          }
        },
      });

      expect(db.version).toBe(4);
      expect(db.objectStoreNames.contains('black_box_entries')).toBe(true);
      expect(db.objectStoreNames.contains('sync_metadata')).toBe(true);
      db.close();
    } finally {
      await deleteRawDB(dbName);
    }
  });

  it('repairs missing indexes when schemaNeedsUpgrade reports stale store shape', async () => {
    const dbName = createDbName('idb-adaptive-index-repair');

    try {
      const existingDb = await openRawDB(dbName, 2, db => {
        if (!db.objectStoreNames.contains('tasks')) {
          const store = db.createObjectStore('tasks', { keyPath: 'id' });
          store.createIndex('projectId', 'projectId', { unique: false });
        }
      });
      existingDb.close();

      const db = await openIndexedDBAdaptive({
        dbName,
        targetVersion: 2,
        requiredStores: ['tasks'],
        schemaNeedsUpgrade: openedDb => {
          const tx = openedDb.transaction('tasks', 'readonly');
          return !tx.objectStore('tasks').indexNames.contains('projectId_updatedAt');
        },
        ensureStores: (_db, transaction) => {
          const store = transaction?.objectStore('tasks');
          if (store && !store.indexNames.contains('projectId_updatedAt')) {
            store.createIndex('projectId_updatedAt', ['projectId', 'updatedAt'], { unique: false });
          }
        },
      });

      expect(db.version).toBe(3);
      const tx = db.transaction('tasks', 'readonly');
      expect(tx.objectStore('tasks').indexNames.contains('projectId_updatedAt')).toBe(true);
      db.close();
    } finally {
      await deleteRawDB(dbName);
    }
  });
});
