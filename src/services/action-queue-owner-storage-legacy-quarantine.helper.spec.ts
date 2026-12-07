import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import type { ActionQueueOwnerStorageRuntime } from './action-queue-owner-storage.types';
import { LEGACY_UNKNOWN_OWNER_USER_ID, LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import {
  ActionQueueOwnerStorageLegacyQuarantine,
  type ActionQueueOwnerStorageLegacyQuarantineOptions,
} from './action-queue-owner-storage-legacy-quarantine.helper';

const BASE_QUEUE_KEY = LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY;
const BASE_DEAD_LETTER_KEY = LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY;
const REVIEW_KEY = `nanoflow.action-queue.legacy-review.${LEGACY_UNKNOWN_OWNER_USER_ID}`;
const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

function action(id: string, operationId = `op-${id}`, content = id): QueuedAction {
  return {
    id,
    operationId,
    type: 'update',
    entityType: 'task',
    entityId: 'task-1',
    payload: { task: { id: 'task-1', content } },
    timestamp: 1,
    retryCount: 0,
  } as unknown as QueuedAction;
}

function deadLetter(id: string, reason = 'failed'): DeadLetterItem {
  return { action: action(id), reason, failedAt: '2026-12-07T00:00:00.000Z' };
}

interface Harness {
  quarantine: ActionQueueOwnerStorageLegacyQuarantine;
  runtime: ActionQueueOwnerStorageRuntime;
  storage: Map<string, string>;
  saveDeadLetterSnapshotForOwner: ReturnType<typeof vi.fn>;
  readDeadLetterSnapshotFromLocalStorage: ReturnType<typeof vi.fn>;
  loggerWarn: ReturnType<typeof vi.fn>;
  failSetFor: (key: string) => void;
  overrideReviewReadback: (value: string) => void;
  setCurrentOwner: (ownerUserId: string) => void;
}

function createHarness(overrides: {
  saveResult?: boolean;
  saveImplementation?: (ownerUserId: string, queue: DeadLetterItem[]) => boolean;
  existingDeadLetters?: DeadLetterItem[];
} = {}): Harness {
  const storage = new Map<string, string>();
  const failingSetKeys = new Set<string>();
  let currentOwner = 'current-owner';
  let reviewReadbackOverride: string | null = null;
  let reviewGetCount = 0;
  let saveDeadLetterSnapshotForOwner: ReturnType<typeof vi.fn>;
  let persistedDeadLetters = [...(overrides.existingDeadLetters ?? [])];
  const readDeadLetterSnapshotFromLocalStorage = vi.fn(() => persistedDeadLetters);
  const loggerWarn = vi.fn();

  const localStorageMock = {
    get length() {
      return storage.size;
    },
    clear: () => storage.clear(),
    getItem: (key: string) => {
      if (key === REVIEW_KEY) {
        reviewGetCount += 1;
        if (reviewReadbackOverride !== null && reviewGetCount > 1) {
          return reviewReadbackOverride;
        }
      }
      return storage.get(key) ?? null;
    },
    key: (index: number) => Array.from(storage.keys())[index] ?? null,
    removeItem: (key: string) => {
      storage.delete(key);
    },
    setItem: (key: string, value: string) => {
      if (failingSetKeys.has(key)) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      storage.set(key, String(value));
    },
  } as Storage;

  saveDeadLetterSnapshotForOwner = vi.fn((ownerUserId: string, queue: DeadLetterItem[]) => {
    const saved = overrides.saveImplementation
      ? overrides.saveImplementation(ownerUserId, queue)
      : overrides.saveResult ?? true;
    if (saved) {
      persistedDeadLetters = queue;
    }
    return saved;
  });

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: localStorageMock,
  });

  const runtime: ActionQueueOwnerStorageRuntime = {
    pendingActions: vi.fn(() => []),
    setPendingActions: vi.fn(),
    setQueueSize: vi.fn(),
    deadLetterQueue: vi.fn(() => []),
    setDeadLetterQueue: vi.fn(),
    setDeadLetterSize: vi.fn(),
    syncSentryContext: vi.fn(),
    freezeQueueWrites: vi.fn(),
    clearQueueFreeze: vi.fn(),
    triggerStorageFailureEscapeMode: vi.fn(),
    saveQueueToStorage: vi.fn(),
    requestQueueProcessing: vi.fn(),
  };

  const options: ActionQueueOwnerStorageLegacyQuarantineOptions = {
    getCurrentOwnerUserId: () => currentOwner,
    getScopedStorageKey: (baseKey, ownerUserId = currentOwner) => `${baseKey}.${ownerUserId}`,
    readDeadLetterSnapshotFromLocalStorage,
    readScopedDeadLetterQueueFromStorage: () => [],
    saveDeadLetterSnapshotForOwner: saveDeadLetterSnapshotForOwner as unknown as ActionQueueOwnerStorageLegacyQuarantineOptions['saveDeadLetterSnapshotForOwner'],
    logger: { warn: loggerWarn },
    toast: { warning: vi.fn() },
  };

  return {
    quarantine: new ActionQueueOwnerStorageLegacyQuarantine(options),
    runtime,
    storage,
    saveDeadLetterSnapshotForOwner: saveDeadLetterSnapshotForOwner as unknown as ReturnType<typeof vi.fn>,
    readDeadLetterSnapshotFromLocalStorage,
    loggerWarn,
    failSetFor: key => failingSetKeys.add(key),
    overrideReviewReadback: value => {
      reviewReadbackOverride = value;
    },
    setCurrentOwner: ownerUserId => {
      currentOwner = ownerUserId;
    },
  };
}

describe('ActionQueueOwnerStorageLegacyQuarantine', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorageDescriptor);
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  it('keeps the original base bytes when the review write throws', () => {
    const harness = createHarness();
    const payload = JSON.stringify([action('legacy-quota')]);
    harness.storage.set(BASE_QUEUE_KEY, payload);
    harness.failSetFor(REVIEW_KEY);

    const result = harness.quarantine.quarantineLegacyQueueStorageValue(payload, BASE_QUEUE_KEY, harness.runtime);

    expect(result).toBe(false);
    expect(harness.storage.get(BASE_QUEUE_KEY)).toBe(payload);
    expect(harness.storage.has(REVIEW_KEY)).toBe(false);
    expect(harness.runtime.setDeadLetterQueue).not.toHaveBeenCalled();
  });

  it('fails closed when the legacy queue base is valid JSON but not an array', () => {
    const harness = createHarness();
    const payload = '{"not":"a queue"}';
    harness.storage.set(BASE_QUEUE_KEY, payload);

    expect(harness.quarantine.quarantineLegacyQueueStorageValue(payload, BASE_QUEUE_KEY, harness.runtime))
      .toBe(false);
    expect(harness.storage.get(BASE_QUEUE_KEY)).toBe(payload);
  });

  it('fails closed when the legacy dead-letter base is valid JSON but not an array', () => {
    const harness = createHarness();
    const payload = '{"not":"dead letters"}';
    harness.storage.set(BASE_DEAD_LETTER_KEY, payload);

    expect(harness.quarantine.quarantineLegacyDeadLetterStorageValue(payload, BASE_DEAD_LETTER_KEY, harness.runtime))
      .toBe(false);
    expect(harness.storage.get(BASE_DEAD_LETTER_KEY)).toBe(payload);
  });

  it('keeps the original base bytes when existing review storage is malformed', () => {
    const harness = createHarness();
    const payload = JSON.stringify([action('legacy-malformed')]);
    harness.storage.set(BASE_QUEUE_KEY, payload);
    harness.storage.set(REVIEW_KEY, '{not-json');

    const result = harness.quarantine.quarantineLegacyQueueStorageValue(payload, BASE_QUEUE_KEY, harness.runtime);

    expect(result).toBe(false);
    expect(harness.storage.get(BASE_QUEUE_KEY)).toBe(payload);
  });

  it('keeps the original base bytes when review readback does not match the persisted bytes', () => {
    const harness = createHarness();
    const payload = JSON.stringify([action('legacy-readback')]);
    harness.storage.set(BASE_QUEUE_KEY, payload);
    harness.overrideReviewReadback('tampered');

    const result = harness.quarantine.quarantineLegacyQueueStorageValue(payload, BASE_QUEUE_KEY, harness.runtime);

    expect(result).toBe(false);
    expect(harness.storage.get(BASE_QUEUE_KEY)).toBe(payload);
  });

  it('keeps the original base bytes and avoids runtime ACK when dead-letter persistence fails', () => {
    const harness = createHarness({ saveResult: false });
    const payload = JSON.stringify([action('legacy-save-false')]);
    harness.storage.set(BASE_QUEUE_KEY, payload);
    harness.setCurrentOwner(LEGACY_UNKNOWN_OWNER_USER_ID);

    const result = harness.quarantine.quarantineLegacyQueueStorageValue(payload, BASE_QUEUE_KEY, harness.runtime);

    expect(result).toBe(false);
    expect(harness.storage.get(BASE_QUEUE_KEY)).toBe(payload);
    expect(harness.runtime.setDeadLetterQueue).not.toHaveBeenCalled();
    expect(harness.runtime.setDeadLetterSize).not.toHaveBeenCalled();
    expect(harness.runtime.syncSentryContext).not.toHaveBeenCalled();
  });

  it('writes review and dead-letter evidence but preserves unknown-owner base bytes', () => {
    const harness = createHarness();
    const payload = JSON.stringify([action('legacy-success')]);
    harness.storage.set(BASE_QUEUE_KEY, payload);

    const result = harness.quarantine.quarantineLegacyQueueStorageValue(payload, BASE_QUEUE_KEY, harness.runtime);

    expect(result).toBe(true);
    expect(harness.storage.get(BASE_QUEUE_KEY)).toBe(payload);
    expect(JSON.parse(harness.storage.get(REVIEW_KEY) ?? '[]')).toHaveLength(1);
    expect(harness.saveDeadLetterSnapshotForOwner).toHaveBeenCalledTimes(1);
  });

  it('never rewrites an unknown-owner base changed by another realm', () => {
    const harness = createHarness({
      saveImplementation: () => {
        harness.storage.set(BASE_QUEUE_KEY, 'replacement');
        return true;
      },
    });
    const payload = JSON.stringify([action('legacy-race')]);
    harness.storage.set(BASE_QUEUE_KEY, payload);

    const result = harness.quarantine.quarantineLegacyQueueStorageValue(payload, BASE_QUEUE_KEY, harness.runtime);

    expect(result).toBe(true);
    expect(harness.storage.get(BASE_QUEUE_KEY)).toBe('replacement');
    expect(JSON.parse(harness.storage.get(REVIEW_KEY) ?? '[]')).toHaveLength(1);
  });

  it('does not rewrite capturedAt for an exact duplicate restart', () => {
    const harness = createHarness();
    const candidate = action('legacy-restart');
    expect(harness.quarantine.quarantineLegacyQueueForReview(
      [candidate],
      'legacy-global-queue',
      harness.runtime,
    )).toBe(true);

    const records = JSON.parse(harness.storage.get(REVIEW_KEY) ?? '[]');
    records[0].capturedAt = '2000-01-01T00:00:00.000Z';
    harness.storage.set(REVIEW_KEY, JSON.stringify(records));

    expect(harness.quarantine.quarantineLegacyQueueForReview(
      [candidate],
      'legacy-global-queue',
      harness.runtime,
    )).toBe(true);

    const after = JSON.parse(harness.storage.get(REVIEW_KEY) ?? '[]');
    expect(after).toHaveLength(1);
    expect(after[0].capturedAt).toBe('2000-01-01T00:00:00.000Z');
    expect(after[0].retainedVersions).toBeUndefined();
    expect(harness.saveDeadLetterSnapshotForOwner).toHaveBeenCalledTimes(1);
  });

  it('retains same-ID different payload evidence flat', () => {
    const harness = createHarness();
    expect(harness.quarantine.quarantineLegacyQueueForReview(
      [action('legacy-same-id', 'op-old', 'old-payload')],
      'legacy-global-queue',
      harness.runtime,
    )).toBe(true);
    expect(harness.quarantine.quarantineLegacyQueueForReview(
      [action('legacy-same-id', 'op-new', 'new-payload')],
      'legacy-idb-backup',
      harness.runtime,
    )).toBe(true);

    const records = JSON.parse(harness.storage.get(REVIEW_KEY) ?? '[]');
    expect(records).toHaveLength(1);
    expect(records[0].action.payload.task.content).toBe('old-payload');
    expect(records[0].retainedVersions).toHaveLength(1);
    expect(records[0].retainedVersions[0].action.payload.task.content).toBe('new-payload');
    expect(records[0].retainedVersions[0].source).toBe('legacy-idb-backup');
    expect(records[0].retainedVersions[0]).not.toHaveProperty('retainedVersions');
  });

  it('fails closed when dead-letter evidence would exceed the bounded budget', () => {
    const existingDeadLetters = Array.from(
      { length: LOCAL_QUEUE_CONFIG.MAX_DEAD_LETTER_SIZE },
      (_, index) => deadLetter(`existing-${index}`),
    );
    const harness = createHarness({ existingDeadLetters });
    const payload = JSON.stringify([action('legacy-budget')]);
    harness.storage.set(BASE_QUEUE_KEY, payload);

    const result = harness.quarantine.quarantineLegacyQueueStorageValue(payload, BASE_QUEUE_KEY, harness.runtime);

    expect(result).toBe(false);
    expect(harness.storage.get(BASE_QUEUE_KEY)).toBe(payload);
    expect(harness.saveDeadLetterSnapshotForOwner).not.toHaveBeenCalled();
    expect(harness.runtime.setDeadLetterQueue).not.toHaveBeenCalled();
  });

  it('keeps the original dead-letter base bytes when snapshot persistence fails', () => {
    const harness = createHarness({ saveResult: false });
    const payload = JSON.stringify([deadLetter('legacy-dead-letter')]);
    harness.storage.set(BASE_DEAD_LETTER_KEY, payload);

    const result = harness.quarantine.quarantineLegacyDeadLetterStorageValue(
      payload,
      BASE_DEAD_LETTER_KEY,
      harness.runtime,
    );

    expect(result).toBe(false);
    expect(harness.storage.get(BASE_DEAD_LETTER_KEY)).toBe(payload);
  });
});
