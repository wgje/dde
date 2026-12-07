import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  readOwnerDeadLetterSnapshotFromLocalStorage,
  readOwnerDeadLetterSnapshotStrictForEvidence,
  readOwnerQueueSnapshotFromLocalStorage,
  type ActionQueueOwnerScopedStorageOptions,
} from './action-queue-owner-storage-local-helpers';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';

describe('action queue owner storage local helpers', () => {
  const ownerUserId = 'user-a';
  const getScopedStorageKey = (baseKey: string, owner: string) => `${baseKey}.${owner}`;

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('returns a corrupted queue snapshot when warn throws while reading invalid JSON', () => {
    const storageKey = getScopedStorageKey(LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY, ownerUserId);
    const warn = vi.fn(() => {
      throw new Error('warn failed');
    });
    localStorage.setItem(storageKey, '{invalid-json');

    let snapshot: ReturnType<typeof readOwnerQueueSnapshotFromLocalStorage> | undefined;
    expect(() => {
      snapshot = readOwnerQueueSnapshotFromLocalStorage(createOptions(warn));
    }).not.toThrow();

    expect(snapshot).toMatchObject({
      found: false,
      queue: [],
      corrupted: true,
      storageKey,
    });
    expect(snapshot?.error).toBeInstanceOf(SyntaxError);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('treats a storage read throw as unavailable, not as a corrupted queue snapshot', () => {
    const storageKey = getScopedStorageKey(LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY, ownerUserId);
    const warn = vi.fn();
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        ...originalLocalStorage,
        getItem: () => { throw new DOMException('Access denied', 'SecurityError'); },
      },
    });

    try {
      const snapshot = readOwnerQueueSnapshotFromLocalStorage(createOptions(warn));
      expect(snapshot).toMatchObject({
        found: false,
        queue: [],
        storageKey,
      });
      expect(snapshot.corrupted).toBeUndefined();
      expect(snapshot.error).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });

  it('returns an empty local dead-letter view when storage read throws without corruption evidence', () => {
    const warn = vi.fn();
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        ...originalLocalStorage,
        getItem: () => { throw new DOMException('Access denied', 'SecurityError'); },
      },
    });

    try {
      expect(readOwnerDeadLetterSnapshotFromLocalStorage(createOptions(warn))).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });

  it('fails closed when a dead-letter mirror is malformed JSON', () => {
    const storageKey = getScopedStorageKey(LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY, ownerUserId);
    const warn = vi.fn(() => {
      throw new Error('warn failed');
    });
    localStorage.setItem(storageKey, '{invalid-json');

    expect(() => readOwnerDeadLetterSnapshotStrictForEvidence(createOptions(warn)))
      .toThrow('owner-scoped dead-letter snapshot is malformed');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(storageKey)).toBe('{invalid-json');
  });

  it('fails closed when a dead-letter mirror is not an array', () => {
    const storageKey = getScopedStorageKey(LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY, ownerUserId);
    const warn = vi.fn();
    localStorage.setItem(storageKey, '{"not":"an-array"}');

    expect(() => readOwnerDeadLetterSnapshotStrictForEvidence(createOptions(warn)))
      .toThrow('owner-scoped dead-letter snapshot is not an array');
    expect(localStorage.getItem(storageKey)).toBe('{"not":"an-array"}');
  });

  function createOptions(
    warn: ActionQueueOwnerScopedStorageOptions['logger']['warn'],
  ): ActionQueueOwnerScopedStorageOptions {
    return {
      ownerUserId,
      getScopedStorageKey,
      logger: { warn },
    };
  }
});