import { afterEach, describe, expect, it, vi } from 'vitest';

import { FOCUS_MODE_DATABASE_NAME } from '../config/focus-database.config';
import {
  acquirePrewarmedIndexedDatabase,
  prewarmExistingIndexedDatabase,
  resetPrewarmedIndexedDatabaseForTests,
} from './indexeddb-prewarm';

const DB_NAME = FOCUS_MODE_DATABASE_NAME;

interface MutableOpenRequest {
  error: DOMException | Error | null;
  result: IDBDatabase | undefined;
  transaction: { abort: ReturnType<typeof vi.fn> } | null;
  onblocked: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onsuccess: ((event: Event) => void) | null;
  onupgradeneeded: ((event: Event) => void) | null;
}

function createOpenRequest(): MutableOpenRequest {
  return {
    error: null,
    result: undefined,
    transaction: null,
    onblocked: null,
    onerror: null,
    onsuccess: null,
    onupgradeneeded: null,
  };
}

function createDatabase() {
  const listeners = new Map<string, Set<EventListener>>();
  const db = {
    name: DB_NAME,
    close: vi.fn(),
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      const entries = listeners.get(type) ?? new Set<EventListener>();
      entries.add(listener);
      listeners.set(type, entries);
    }),
    removeEventListener: vi.fn((type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener);
    }),
  } as unknown as IDBDatabase;
  return {
    db,
    dispatchVersionChange: () => {
      listeners.get('versionchange')?.forEach(listener => listener(new Event('versionchange')));
    },
  };
}

async function flushTurns(turns = 6): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

describe('indexeddb prewarm', () => {
  afterEach(() => {
    resetPrewarmedIndexedDatabaseForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not open or create a database when listing is unsupported or the database is absent', async () => {
    const unsupportedOpen = vi.fn();
    vi.stubGlobal('indexedDB', { open: unsupportedOpen } as unknown as IDBFactory);
    await expect(prewarmExistingIndexedDatabase(DB_NAME)).resolves.toBeNull();
    expect(unsupportedOpen).not.toHaveBeenCalled();

    const absentOpen = vi.fn();
    vi.stubGlobal('indexedDB', {
      databases: vi.fn(async () => [{ name: 'other_database' }]),
      open: absentOpen,
    } as unknown as IDBFactory);
    await expect(prewarmExistingIndexedDatabase(DB_NAME)).resolves.toBeNull();
    expect(absentOpen).not.toHaveBeenCalled();
  });

  it('does not hold a normal open behind slow database enumeration', async () => {
    let resolveDatabases!: (value: IDBDatabaseInfo[]) => void;
    const databases = vi.fn(() => new Promise<IDBDatabaseInfo[]>((resolve) => {
      resolveDatabases = resolve;
    }));
    const open = vi.fn();
    vi.stubGlobal('indexedDB', { databases, open } as unknown as IDBFactory);

    const prewarm = prewarmExistingIndexedDatabase(DB_NAME);
    let acquisitionSettled = false;
    const acquisition = acquirePrewarmedIndexedDatabase(DB_NAME).then((value) => {
      acquisitionSettled = true;
      return value;
    });
    await flushTurns(4);

    expect(acquisitionSettled).toBe(true);
    await expect(acquisition).resolves.toBeNull();

    resolveDatabases([{ name: DB_NAME }]);
    await expect(prewarm).resolves.toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('shares one in-flight promise and transfers the existing connection once', async () => {
    const request = createOpenRequest();
    const open = vi.fn(() => request);
    vi.stubGlobal('indexedDB', {
      databases: vi.fn(async () => [{ name: DB_NAME }]),
      open,
    } as unknown as IDBFactory);

    const first = prewarmExistingIndexedDatabase(DB_NAME);
    const second = prewarmExistingIndexedDatabase(DB_NAME);
    expect(second).toBe(first);
    await flushTurns();
    expect(open).toHaveBeenCalledTimes(1);

    const { db } = createDatabase();
    request.result = db;
    request.onsuccess?.({} as Event);

    await expect(first).resolves.toBe(db);
    await expect(second).resolves.toBe(db);
    await expect(acquirePrewarmedIndexedDatabase(DB_NAME)).resolves.toBe(db);
    await expect(acquirePrewarmedIndexedDatabase(DB_NAME)).resolves.toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('aborts an unexpected upgrade and retries on the next prewarm call', async () => {
    const firstRequest = createOpenRequest();
    const abort = vi.fn();
    firstRequest.transaction = { abort };
    const secondRequest = createOpenRequest();
    const open = vi.fn()
      .mockReturnValueOnce(firstRequest)
      .mockReturnValueOnce(secondRequest);
    vi.stubGlobal('indexedDB', {
      databases: vi.fn(async () => [{ name: DB_NAME }]),
      open,
    } as unknown as IDBFactory);

    const first = prewarmExistingIndexedDatabase(DB_NAME);
    await flushTurns();
    firstRequest.onupgradeneeded?.({} as IDBVersionChangeEvent);
    expect(abort).toHaveBeenCalledTimes(1);
    firstRequest.onerror?.({} as Event);
    await expect(first).resolves.toBeNull();

    const second = prewarmExistingIndexedDatabase(DB_NAME);
    expect(second).not.toBe(first);
    await flushTurns();
    expect(open).toHaveBeenCalledTimes(2);
    const { db } = createDatabase();
    secondRequest.result = db;
    secondRequest.onsuccess?.({} as Event);
    await expect(second).resolves.toBe(db);
  });

  it('closes the prewarmed connection on versionchange and allows a new attempt', async () => {
    const firstRequest = createOpenRequest();
    const open = vi.fn().mockReturnValueOnce(firstRequest);
    vi.stubGlobal('indexedDB', {
      databases: vi.fn(async () => [{ name: DB_NAME }]),
      open,
    } as unknown as IDBFactory);

    const prewarm = prewarmExistingIndexedDatabase(DB_NAME);
    await flushTurns();
    const { db, dispatchVersionChange } = createDatabase();
    firstRequest.result = db;
    firstRequest.onsuccess?.({} as Event);
    await expect(prewarm).resolves.toBe(db);

    dispatchVersionChange();

    expect(db.close).toHaveBeenCalledTimes(1);
    await expect(acquirePrewarmedIndexedDatabase(DB_NAME)).resolves.toBeNull();

    const retryRequest = createOpenRequest();
    open.mockReturnValueOnce(retryRequest);
    const retry = prewarmExistingIndexedDatabase(DB_NAME);
    await flushTurns();
    expect(open).toHaveBeenCalledTimes(2);
    retryRequest.onblocked?.({} as IDBVersionChangeEvent);
    await expect(retry).resolves.toBeNull();
  });
});
