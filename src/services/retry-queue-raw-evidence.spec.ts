import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE,
  RETRY_QUEUE_EXPORT_DIVERGENCE_CODE,
  RETRY_QUEUE_FENCE_UNREADABLE_CODE,
  RETRY_QUEUE_FENCE_UNRESOLVED_CODE,
  RETRY_QUEUE_ITEM_INVALID_CODE,
  RETRY_QUEUE_ROW_FATAL_CODE,
  RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE,
  assertRetryQueueRowFatalSafe,
  buildRetryQueueMemoryEvidence,
  createRetryQueueRawInspectError,
  isRetryQueueExportDivergenceError,
  isRetryQueueRawEvidenceIncomplete,
  isRetryQueueRawInspectError,
  decodeRetryQueueRemovalFenceJournalForRestore,
  normalizeRetryQueueMemoryProviderEvidence,
  readRetryQueueRawEvidence,
  readRetryQueueRemovalFenceJournal,
  retryQueueRawInspectReasonOf,
} from './retry-queue-raw-evidence';
import { decodeRetryQueueStructuredRawRows } from './retry-queue-dual-source-hold-bundle';
import {
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
  buildRetryQueueRemovalFenceStorageKey,
  getRetryQueueRemovalFenceStorageKeyPrefix,
} from '../app/core/services/sync/retry-queue-fingerprint';

const DB_NAME = 'nanoflow-retry-queue';
const STORE_NAME = 'offline_mutation_queue';
const STORAGE_KEY = 'nanoflow.retry-queue';

function item(id: string, operationId: string, ownerUserId = 'user-1', content = id) {
  return {
    id,
    operationId,
    sourceUserId: ownerUserId,
    type: 'task',
    operation: 'upsert',
    data: { id: `task-${id}`, content },
    projectId: 'project-1',
    retryCount: 0,
    createdAt: 1,
  };
}

const FENCE_PREFIX = 'nanoflow.retry-queue.pending-unknown-outcome.';

function fenceKey(ownerUserId: string): string {
  return `${FENCE_PREFIX}${encodeURIComponent(ownerUserId)}`;
}

function fence(
  queueItemId: string,
  operationId: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    schemaVersion: 1,
    ownerUserId: 'user-1',
    queueItemId,
    entityType: 'task',
    operation: 'upsert',
    entityId: `task-${queueItemId}`,
    sourceUserId: 'user-1',
    operationId,
    lastFailure: {
      errorType: 'UnknownOutcome',
      message: 'unknown',
      remoteOutcome: 'unknown',
      recordedAt: 10,
    },
    createdAt: 1,
    ...overrides,
  };
}

async function seedIndexedDb(items: ReturnType<typeof item>[]): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    items.forEach(entry => tx.objectStore(STORE_NAME).put(entry));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function readIndexedDbItems(): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).getAll();
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}
describe('RetryQueueRawEvidence', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('preserves both source records without selecting a winner', async () => {
    const indexedDbItem = item('idb-1', '11111111-1111-4111-8111-111111111111');
    const localStorageItem = item('local-1', '22222222-2222-4222-8222-222222222222');
    await seedIndexedDb([indexedDbItem]);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, items: [localStorageItem], savedAt: 2 }));

    const beforeIdb = await readIndexedDbItems();
    const beforeLocal = localStorage.getItem(STORAGE_KEY);
    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(await readIndexedDbItems()).toEqual(beforeIdb);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(beforeLocal);
    expect(evidence.restorable).toBe(false);
    expect(evidence.selection).toBe('none');
    expect(evidence.sources.indexedDB.items).toEqual([
      expect.objectContaining({ operationId: indexedDbItem.operationId }),
    ]);
    expect(evidence.sources.localStorage.items).toEqual([
      expect.objectContaining({ operationId: localStorageItem.operationId }),
    ]);
    expect(evidence.sources.indexedDB.items[0]?.id).toBe('idb-1');
    expect(evidence.sources.localStorage.items[0]?.id).toBe('local-1');
  });

  it('exports filtered owner memory rows with explicit exclusions as a lossless non-restorable sidecar', async () => {
    await seedIndexedDb([item('disk-1', '11111111-1111-4111-8111-111111111111')]);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      items: [item('local-1', '22222222-2222-4222-8222-222222222222')],
      savedAt: 2,
    }));
    const ownerMemoryRow = {
      ...item('memory-owner', '33333333-3333-4333-8333-333333333333'),
      data: {
        id: 'task-memory-owner',
        content: 'memory only raw evidence',
        rawMap: new Map([['key', new Set([1, { nested: undefined }])]]),
      },
    };
    const foreignMemoryRow = item(
      'memory-foreign',
      '44444444-4444-4444-8444-444444444444',
      'other-user',
      'foreign-secret',
    );
    const unknownOwnerMemoryRow = item(
      'memory-unknown-owner',
      '55555555-5555-4555-8555-555555555555',
      '',
      'unknown-owner-secret',
    );

    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({
        status: 'partial',
        items: [ownerMemoryRow],
        foreignItemCount: 1,
        unknownOwnerItemCount: 1,
      }),
    });

    expect(evidence.sources.memory).toMatchObject({
      source: 'memory',
      readStatus: 'partial',
      ownerStatus: 'mixed',
      restorable: false,
      selection: 'none',
      independentSource: true,
      encoding: 'lossless-tagged-json-v1',
      itemCount: 3,
      ownerItemCount: 1,
      foreignItemCount: 1,
      unknownOwnerItemCount: 1,
      rawTextIncluded: false,
    });
    expect(evidence.sources.memory?.rawJson).toEqual(expect.any(String));
    expect(evidence.sources.memory?.rawDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(decodeRetryQueueStructuredRawRows(evidence.sources.memory!.rawJson!)).toEqual([
      ownerMemoryRow,
    ]);
    expect(evidence.coverage.memory).toMatchObject({
      source: 'memory',
      status: 'partial',
      ownerScoped: false,
      complete: false,
      restorable: false,
      mergedIntoRestorableQueue: false,
      itemCount: 3,
      ownerItemCount: 1,
      memoryOnlyItemCount: 1,
      conflictCount: null,
      unprovableItemCount: null,
      fullRecoveryEligible: false,
    });
    expect(isRetryQueueRawEvidenceIncomplete(evidence)).toBe(true);
    expect(JSON.stringify(evidence)).not.toContain('foreign-secret');
    expect(JSON.stringify(evidence)).not.toContain('unknown-owner-secret');
  });

  it('reports foreign-only partial sources as owner-complete while preserving independent foreign evidence', async () => {
    const indexedDbForeign = item(
      'idb-foreign-only',
      '77777777-7777-4777-8777-777777777777',
      'user-2',
      'idb-foreign-secret',
    );
    const localStorageForeign = item(
      'local-foreign-only',
      '88888888-8888-4888-8888-888888888888',
      'user-2',
      'local-foreign-secret',
    );
    await seedIndexedDb([indexedDbForeign]);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      items: [localStorageForeign],
      savedAt: 2,
    }));

    const provider = {
      schemaVersion: 1 as const,
      status: 'active' as const,
      scopeId: 'memory-scope-1',
      scopeKind: 'environment' as const,
      scopeGeneration: 1,
      registrationEpoch: 1,
      registrationCount: 1,
      activeProviderCount: 1,
      requestedScopeProviderCount: 1,
    };
    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({
        provider,
        snapshot: {
          status: 'partial',
          items: [],
          foreignItemCount: 1,
          unknownOwnerItemCount: 0,
        },
      }),
    });

    expect(evidence.sources.indexedDB).toMatchObject({
      readStatus: 'partial',
      ownerStatus: 'mixed',
      ownerComplete: true,
      itemCount: 1,
      ownerItemCount: 0,
      foreignItemCount: 1,
      unknownOwnerItemCount: 0,
      unsupportedItemCount: 0,
    });
    expect(evidence.sources.localStorage).toMatchObject({
      readStatus: 'partial',
      ownerStatus: 'mixed',
      ownerComplete: true,
      itemCount: 1,
      ownerItemCount: 0,
      foreignItemCount: 1,
    });
    expect(evidence.sources.memory).toMatchObject({
      readStatus: 'partial',
      ownerStatus: 'mixed',
      ownerComplete: true,
      provider,
      itemCount: 1,
      ownerItemCount: 0,
      foreignItemCount: 1,
      unknownOwnerItemCount: 0,
    });
    expect(evidence.coverage.ownerComplete).toBe(true);
    expect(evidence.coverage.memory).toMatchObject({
      status: 'partial',
      ownerScoped: false,
      complete: false,
      ownerComplete: true,
      itemCount: 1,
      ownerItemCount: 0,
      foreignItemCount: 1,
      unknownOwnerItemCount: 0,
      unsupportedItemCount: 0,
      provider,
    });
    expect(evidence.coverage.foreign).toEqual({
      status: 'present',
      memoryItemCount: 1,
      indexedDBItemCount: 1,
      localStorageItemCount: 1,
      consistent: true,
      excludedFromOwnerProjection: true,
      payloadIncluded: false,
    });
    expect(isRetryQueueRawEvidenceIncomplete(evidence)).toBe(true);
    expect(JSON.stringify(evidence)).not.toContain('foreign-secret');
  });

  it('does not mark an unexplained partial memory snapshot owner-complete', async () => {
    await seedIndexedDb([]);
    localStorage.removeItem(STORAGE_KEY);
    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({
        status: 'partial',
        items: [],
        foreignItemCount: 0,
        unknownOwnerItemCount: 0,
      }),
    });

    expect(evidence.sources.memory).toMatchObject({
      readStatus: 'partial',
      ownerComplete: false,
    });
    expect(evidence.coverage.memory?.ownerComplete).toBe(false);
    expect(evidence.coverage.ownerComplete).toBe(false);
  });

  it.each(['ready', 'partial'] as const)(
    'fails closed %s memory snapshots whose items contain non-owner rows',
    async (status) => {
      const foreign = item(
        'malformed-partial-foreign',
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        'user-2',
        'malformed-partial-secret',
      );
      const unknownOwner = item(
        'malformed-partial-unknown',
        'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        '',
        'malformed-partial-unknown-secret',
      );
      const evidence = await buildRetryQueueMemoryEvidence({
        ownerUserId: 'user-1',
        snapshot: status === 'ready'
          ? { status, items: [foreign, unknownOwner, 'not-a-row'] }
          : {
              status,
              items: [foreign, unknownOwner, 'not-a-row'],
              foreignItemCount: 0,
              unknownOwnerItemCount: 0,
            },
        diskOwnerQueueIds: new Set(),
      });

      expect(evidence.source).toMatchObject({
        readStatus: 'unknown',
        ownerStatus: 'unverified',
        ownerComplete: false,
        itemCount: null,
        ownerItemCount: null,
        foreignItemCount: null,
        unknownOwnerItemCount: null,
        rawJson: null,
        rawDigest: null,
      });
      expect(evidence.coverage).toMatchObject({
        status: 'unknown',
        ownerScoped: false,
        complete: false,
        ownerComplete: false,
        fullRecoveryEligible: false,
      });
      expect(evidence.ownerRows).toEqual([]);
      const serialized = JSON.stringify(evidence);
      expect(serialized).not.toContain('malformed-partial-secret');
      expect(serialized).not.toContain('malformed-partial-unknown-secret');
    },
  );

  it('rejects contradictory active provider metadata before treating it as active evidence', () => {
    const valid = {
      schemaVersion: 1 as const,
      status: 'active' as const,
      scopeId: 'memory-scope-1',
      scopeKind: 'environment' as const,
      scopeGeneration: 1,
      registrationEpoch: 1,
      registrationCount: 1,
      activeProviderCount: 1,
      requestedScopeProviderCount: 1,
    };

    expect(normalizeRetryQueueMemoryProviderEvidence(valid)).toEqual(valid);
    expect(normalizeRetryQueueMemoryProviderEvidence({
      ...valid,
      activeProviderCount: 2,
      registrationCount: 5,
      registrationEpoch: 3,
      scopeGeneration: 2,
    })).not.toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({ ...valid, activeProviderCount: 100 })).toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({
      ...valid,
      activeProviderCount: 1,
      requestedScopeProviderCount: 2,
    })).toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({
      ...valid,
      status: 'ambiguous',
      registrationEpoch: null,
      scopeGeneration: 2,
      registrationCount: 2,
      activeProviderCount: 1,
      requestedScopeProviderCount: 1,
    })).not.toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({ ...valid, registrationEpoch: null })).toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({ ...valid, registrationEpoch: 2, registrationCount: 1 })).toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({ ...valid, activeProviderCount: 0 })).toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({ ...valid, requestedScopeProviderCount: 0 })).toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({ ...valid, scopeGeneration: 0 })).toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({
      ...valid,
      status: 'not-instantiated',
      registrationEpoch: null,
      registrationCount: 2,
      activeProviderCount: 0,
      requestedScopeProviderCount: 0,
      scopeGeneration: 0,
    })).not.toBeNull();
    expect(normalizeRetryQueueMemoryProviderEvidence({
      ...valid,
      status: 'destroyed',
      registrationEpoch: null,
      registrationCount: 2,
      activeProviderCount: 2,
      requestedScopeProviderCount: 0,
      scopeGeneration: 2,
    })).not.toBeNull();
  });

  it('keeps foreign summary unverified instead of none when a disk source has an unknown owner', async () => {
    const unknownOwner = item(
      'unknown-owner-disk',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      '',
      'unknown-owner-secret',
    );
    await seedIndexedDb([unknownOwner]);
    localStorage.removeItem(STORAGE_KEY);
    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({ status: 'ready', items: [] }),
    });

    expect(evidence.sources.indexedDB).toMatchObject({
      ownerComplete: false,
      unknownOwnerItemCount: 1,
    });
    expect(evidence.coverage.foreign).toMatchObject({
      status: 'unverified',
      indexedDBItemCount: 0,
      localStorageItemCount: 0,
      memoryItemCount: 0,
      consistent: null,
      payloadIncluded: false,
    });
  });

  it('marks missing memory coverage unavailable instead of pretending it is empty', async () => {
    await seedIndexedDb([item('disk-1', '11111111-1111-4111-8111-111111111111')]);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      items: [item('local-1', '22222222-2222-4222-8222-222222222222')],
      savedAt: 2,
    }));

    const unavailable = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(unavailable.sources.memory).toMatchObject({
      source: 'memory',
      readStatus: 'unavailable',
      ownerStatus: 'unverified',
      restorable: false,
      rawJson: null,
      rawDigest: null,
      itemCount: null,
      ownerItemCount: null,
    });
    expect(unavailable.coverage.memory).toMatchObject({
      status: 'unavailable',
      ownerScoped: false,
      complete: false,
      restorable: false,
      mergedIntoRestorableQueue: false,
      memoryOnlyItemCount: null,
      conflictCount: null,
      unprovableItemCount: null,
      fullRecoveryEligible: false,
    });
    expect(isRetryQueueRawEvidenceIncomplete(unavailable)).toBe(true);
  });

  it('keeps an unknown snapshot without items null instead of encoding an empty memory array', async () => {
    await seedIndexedDb([item('disk-1', '11111111-1111-4111-8111-111111111111')]);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      items: [item('local-1', '22222222-2222-4222-8222-222222222222')],
      savedAt: 2,
    }));

    const unknown = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({ status: 'unknown' }),
    });

    expect(unknown.sources.memory).toMatchObject({
      source: 'memory',
      readStatus: 'unknown',
      ownerStatus: 'unverified',
      restorable: false,
      rawJson: null,
      rawDigest: null,
      byteLength: null,
      itemCount: null,
      ownerItemCount: null,
      foreignItemCount: null,
      unknownOwnerItemCount: null,
      preservationFailure: null,
    });
    expect(unknown.coverage.memory).toMatchObject({
      status: 'unknown',
      ownerScoped: false,
      complete: false,
      restorable: false,
      mergedIntoRestorableQueue: false,
      itemCount: null,
      ownerItemCount: null,
      memoryOnlyItemCount: null,
      conflictCount: null,
      unprovableItemCount: null,
      fullRecoveryEligible: false,
    });
    expect(isRetryQueueRawEvidenceIncomplete(unknown)).toBe(true);
  });

  it('retains filtered owner-exclusion coverage instead of reporting an empty complete snapshot', async () => {
    const ownerRow = item('memory-partial-owner', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');

    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({
        status: 'partial',
        items: [ownerRow],
        foreignItemCount: 2,
        unknownOwnerItemCount: 3,
      }),
    });

    expect(evidence.sources.memory).toMatchObject({
      readStatus: 'partial',
      ownerStatus: 'mixed',
      itemCount: 6,
      ownerItemCount: 1,
      foreignItemCount: 2,
      unknownOwnerItemCount: 3,
      restorable: false,
    });
    expect(decodeRetryQueueStructuredRawRows(evidence.sources.memory!.rawJson!)).toEqual([ownerRow]);
    expect(evidence.coverage.memory).toMatchObject({
      status: 'partial',
      ownerScoped: false,
      complete: false,
      restorable: false,
      mergedIntoRestorableQueue: false,
      itemCount: 6,
      ownerItemCount: 1,
      fullRecoveryEligible: false,
    });
    expect(isRetryQueueRawEvidenceIncomplete(evidence)).toBe(true);
  });

  it('fails closed when provider scope generation changes during the raw memory digest', async () => {
    await seedIndexedDb([]);
    localStorage.removeItem(STORAGE_KEY);
    const ownerRow = item(
      'memory-observation-owner',
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      'user-1',
      'memory-observation-secret',
    );
    const provider = {
      schemaVersion: 1 as const,
      status: 'active' as const,
      scopeId: 'memory-scope-1',
      scopeKind: 'environment' as const,
      scopeGeneration: 1,
      registrationEpoch: 1,
      registrationCount: 1,
      activeProviderCount: 1,
      requestedScopeProviderCount: 1,
    };
    const currentProvider = {
      ...provider,
      scopeGeneration: 2,
      registrationEpoch: 2,
      registrationCount: 2,
    };
    let current = true;
    const cancel = vi.fn();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const hashing = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return digest(...args);
    });
    const reading = readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({
        provider,
        snapshot: { status: 'ready', items: [ownerRow] },
        observation: {
          provider,
          isCurrent: () => current,
          currentProvider: () => currentProvider,
          cancel,
        },
      }),
    });
    try {
      await started;
      current = false;
      release();
      hashing.mockRestore();
      const evidence = await reading;

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(evidence.sources.memory).toMatchObject({
        readStatus: 'unknown',
        ownerStatus: 'unverified',
        ownerComplete: false,
        provider: currentProvider,
        itemCount: null,
        ownerItemCount: null,
        foreignItemCount: null,
        unknownOwnerItemCount: null,
        rawJson: null,
        rawDigest: null,
      });
      expect(evidence.coverage).toMatchObject({
        ownerScoped: false,
        ownerComplete: false,
        memory: {
          status: 'unknown',
          ownerComplete: false,
          provider: currentProvider,
        },
      });
      expect(JSON.stringify(evidence)).not.toContain('memory-observation-secret');
    } finally {
      release();
      hashing.mockRestore();
      await reading;
    }
  });
  it.each([
    ['ready items are not an array', { status: 'ready', items: null }],
    ['partial exclusions are missing', { status: 'partial', items: [] }],
    ['unknown exclusion count is invalid', { status: 'unknown', items: [], foreignItemCount: -1 }],
  ])('fails malformed memory snapshots closed when %s', async (_label, malformed) => {
    const result = await buildRetryQueueMemoryEvidence({
      ownerUserId: 'user-1',
      snapshot: malformed as never,
      diskOwnerQueueIds: new Set(),
    });

    expect(result.source).toMatchObject({
      readStatus: 'unknown',
      ownerStatus: 'unverified',
      rawJson: null,
      rawDigest: null,
      byteLength: null,
      itemCount: null,
      ownerItemCount: null,
      foreignItemCount: null,
      unknownOwnerItemCount: null,
    });
    expect(result.coverage).toMatchObject({
      status: 'unknown',
      ownerScoped: false,
      complete: false,
      restorable: false,
      mergedIntoRestorableQueue: false,
      fullRecoveryEligible: false,
    });
  });

  it('preserves unknown exclusion counts without inventing raw memory bytes', async () => {
    const result = await buildRetryQueueMemoryEvidence({
      ownerUserId: 'user-1',
      snapshot: {
        status: 'unknown',
        foreignItemCount: 2,
        unknownOwnerItemCount: 3,
      },
      diskOwnerQueueIds: new Set(),
    });

    expect(result.source).toMatchObject({
      readStatus: 'unknown',
      ownerStatus: 'mixed',
      itemCount: 5,
      ownerItemCount: 0,
      foreignItemCount: 2,
      unknownOwnerItemCount: 3,
      rawJson: null,
      rawDigest: null,
      byteLength: null,
    });
    expect(result.coverage).toMatchObject({
      status: 'unknown',
      ownerScoped: false,
      complete: false,
      itemCount: 5,
      ownerItemCount: 0,
      fullRecoveryEligible: false,
    });
  });

  it('keeps an unknown empty memory array null instead of encoding a trusted empty capture', async () => {
    const result = await buildRetryQueueMemoryEvidence({
      ownerUserId: 'user-1',
      snapshot: { status: 'unknown', items: [] },
      diskOwnerQueueIds: new Set(),
    });

    expect(result.source).toMatchObject({
      readStatus: 'unknown',
      ownerStatus: 'unverified',
      itemCount: null,
      ownerItemCount: null,
      rawJson: null,
      rawDigest: null,
      byteLength: null,
    });
    expect(result.coverage).toMatchObject({
      status: 'unknown',
      complete: false,
      fullRecoveryEligible: false,
    });
  });

  it('maps persisted-storage read failures to a typed raw inspect reason', () => {
    const error = createRetryQueueRawInspectError(RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE);

    expect(isRetryQueueRawInspectError(error)).toBe(true);
    expect(retryQueueRawInspectReasonOf(error)).toBe('retry-queue-disk-read-unavailable');
    expect(error.code).toBe(RETRY_QUEUE_DISK_READ_UNAVAILABLE_CODE);
  });

  it('marks codec-rejected memory values read-error without flattening or leaking them', async () => {
    const shared = { value: 'never-flatten' };
    const rejectedMemoryRow = {
      ...item('memory-rejected', '66666666-6666-4666-8666-666666666666'),
      secret: 'memory-secret-value',
      left: shared,
      right: shared,
    };

    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({ status: 'ready', items: [rejectedMemoryRow] }),
    });

    expect(evidence.sources.memory).toMatchObject({
      readStatus: 'read-error',
      ownerStatus: 'owner-proven',
      rawJson: null,
      rawDigest: null,
      restorable: false,
      preservationFailure: 'unsupported-source-value',
    });
    expect(evidence.coverage.memory).toMatchObject({
      status: 'read-error',
      complete: false,
      restorable: false,
      fullRecoveryEligible: false,
      preservationFailure: 'unsupported-source-value',
    });
    expect(evidence.sources.memory?.rawTextIncluded).toBe(false);
    expect(JSON.stringify(evidence)).not.toContain('memory-secret-value');
  });

  it('preserves duplicate owner ids in an unknown-load memory snapshot while coverage stays incomplete', async () => {
    const first = item('memory-duplicate', '77777777-7777-4777-8777-777777777777');
    const second = {
      ...first,
      operationId: '88888888-8888-4888-8888-888888888888',
      data: { ...first.data, content: 'second duplicate row' },
    };

    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({ status: 'unknown', items: [first, second] }),
    });

    expect(evidence.sources.memory).toMatchObject({
      readStatus: 'unknown',
      ownerStatus: 'owner-proven',
      itemCount: 2,
      ownerItemCount: 2,
      restorable: false,
      rawJson: expect.any(String),
    });
    expect(evidence.coverage.memory).toMatchObject({
      status: 'unknown',
      ownerScoped: false,
      complete: false,
      restorable: false,
      mergedIntoRestorableQueue: false,
      fullRecoveryEligible: false,
    });
    expect(decodeRetryQueueStructuredRawRows(evidence.sources.memory!.rawJson!)).toEqual([
      first,
      second,
    ]);
    expect(isRetryQueueRawEvidenceIncomplete(evidence)).toBe(true);
  });

  it('never invokes memory sourceUserId/id accessors and fails closed without raw bytes', async () => {
    let ownerGetterCalls = 0;
    let idGetterCalls = 0;
    const ownerAccessor = { ...item('memory-owner-accessor', '99999999-9999-4999-8999-999999999999') };
    Object.defineProperty(ownerAccessor, 'sourceUserId', {
      enumerable: true,
      configurable: true,
      get() {
        ownerGetterCalls += 1;
        throw new Error('owner-accessor-secret');
      },
    });
    const idAccessor = { ...item('memory-id-accessor', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') };
    Object.defineProperty(idAccessor, 'id', {
      enumerable: true,
      configurable: true,
      get() {
        idGetterCalls += 1;
        throw new Error('id-accessor-secret');
      },
    });

    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({ status: 'ready', items: [ownerAccessor, idAccessor] }),
    });

    expect(ownerGetterCalls).toBe(0);
    expect(idGetterCalls).toBe(0);
    expect(evidence.sources.memory).toMatchObject({
      readStatus: 'unknown',
      ownerStatus: 'unverified',
      unknownOwnerItemCount: null,
      ownerItemCount: null,
      rawJson: null,
      rawDigest: null,
      preservationFailure: null,
    });
    expect(evidence.coverage.memory).toMatchObject({
      status: 'unknown',
      complete: false,
      fullRecoveryEligible: false,
      preservationFailure: null,
    });
    expect(JSON.stringify(evidence)).not.toContain('accessor-secret');
  });

  it('evaluates the decoded immutable sidecar snapshot instead of rows mutated during digest', async () => {
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    let markStarted: () => void = () => undefined;
    let releaseDigest: () => void = () => undefined;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const gate = new Promise<void>(resolve => { releaseDigest = resolve; });
    const digestSpy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(
      async (algorithm, data) => {
        markStarted();
        await gate;
        return originalDigest(algorithm, data);
      },
    );
    const row = item('memory-race', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    try {
      const pending = buildRetryQueueMemoryEvidence({
        ownerUserId: 'user-1',
        snapshot: { status: 'ready', items: [row] },
        diskOwnerQueueIds: new Set(),
      });
      await started;
      row.data.content = 'mutated-after-encode';
      releaseDigest();
      const result = await pending;

      expect(result.source.rawJson).toEqual(expect.any(String));
      const decoded = decodeRetryQueueStructuredRawRows(result.source.rawJson!);
      expect(result.ownerRows).toEqual(decoded);
      expect((decoded[0] as { data: { content: string } }).data.content).toBe('memory-race');
      expect((result.ownerRows[0] as { data: { content: string } }).data.content).toBe('memory-race');
      expect(result.ownerRows[0]).not.toBe(row);
    } finally {
      digestSpy.mockRestore();
    }
  });

  it('does not export foreign envelope fields or raw bytes', async () => {
    const ownerItem = item('local-owner-only', '88888888-8888-4888-8888-888888888888');
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      items: [ownerItem],
      savedAt: 2,
      foreignSecret: 'must-not-leak',
    }));

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const serialized = JSON.stringify(evidence);

    expect(evidence.sources.localStorage.items).toHaveLength(1);
    expect(evidence.sources.localStorage.rawTextIncluded).toBe(false);
    expect(serialized).not.toContain('foreignSecret');
    expect(serialized).not.toContain('must-not-leak');
  });
  it('treats optional undefined fields as JSON-compatible absence', async () => {
    const row = item('undefined-optional', 'abababab-abab-4aba-8aba-abababababab') as Record<string, unknown>;
    row.projectId = undefined;
    row.writeIntent = undefined;
    row.lastFailure = undefined;
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);
    const before = await readIndexedDbItems();

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(await readIndexedDbItems()).toEqual(before);
    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(0);
    expect(evidence.sources.indexedDB.ownerItemCount).toBe(1);
    expect(evidence.sources.indexedDB.items[0]).toMatchObject({
      projectId: undefined,
      writeIntent: undefined,
      lastFailure: undefined,
    });
    expect(evidence.sources.indexedDB.unsupportedShape?.reasons).toEqual([]);
    expect(evidence.sources.indexedDB.normalizedOptionalUndefinedPaths).toEqual([
      '$.lastFailure', '$.projectId', '$.writeIntent',
    ]);
    const downloaded = JSON.parse(JSON.stringify(evidence));
    expect(downloaded.sources.indexedDB.normalizedOptionalUndefinedPaths).toEqual([
      '$.lastFailure', '$.projectId', '$.writeIntent',
    ]);
    expect(downloaded.sources.indexedDB.items[0]).not.toHaveProperty('projectId');
  });

  it('still reports undefined inside task payloads', async () => {
    const row = item('undefined-payload', 'acacacac-acac-4aca-8aca-acacacacacac');
    const data = row.data as Record<string, unknown>;
    data.updatedAt = undefined;
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(1);
    expect(evidence.sources.indexedDB.unsupportedShape?.reasons).toEqual(expect.arrayContaining([
      { path: '$.data.updatedAt', type: 'undefined', count: 1 },
    ]));
  });

  it('rejects undefined inside arrays instead of changing it to null', async () => {
    const row = item('undefined-array', 'adadadad-adad-4ada-8ada-adadadadadad');
    const data = row.data as Record<string, unknown>;
    data.tags = [undefined, 'x'];
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(1);
    expect(evidence.sources.indexedDB.items).toEqual([]);
    expect(evidence.sources.indexedDB.unsupportedShape?.reasons).toEqual(expect.arrayContaining([
      { path: '$.data.tags[0]', type: 'undefined', count: 1 },
    ]));
  });

  it('reports owner-scoped unsupported paths by type without values', async () => {
    const row = item('shape-1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const data = row.data as Record<string, unknown>;
    data.updatedAt = undefined;
    data.createdAtDate = new Date('2026-01-01T00:00:00.000Z');
    data.secret = 'SENTINEL_VALUE';
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);
    const before = await readIndexedDbItems();

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const shape = evidence.sources.indexedDB.unsupportedShape;

    expect(await readIndexedDbItems()).toEqual(before);
    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(1);
    expect(evidence.sources.indexedDB.items).toEqual([]);
    expect(shape?.reasons).toEqual(expect.arrayContaining([
      { path: '$.data.createdAtDate', type: 'date', count: 1 },
    ]));
    expect(shape?.reasons).toEqual(expect.arrayContaining([
      { path: '$.data.updatedAt', type: 'undefined', count: 1 },
    ]));
    expect(shape?.truncated).toBe(false);
    expect(JSON.stringify(evidence)).not.toContain('2026-01-01');
    expect(JSON.stringify(evidence)).not.toContain('SENTINEL_VALUE');
  });

  it('counts foreign rows without traversing them or emitting paths', async () => {
    const foreign = item('foreign-shape', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'user-2');
    const data = foreign.data as Record<string, unknown>;
    data.foreignOnlyField = undefined;
    data.self = data;
    await seedIndexedDb([foreign as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const serialized = JSON.stringify(evidence);

    expect(evidence.sources.indexedDB.foreignItemCount).toBe(1);
    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(0);
    expect(evidence.sources.indexedDB.unsupportedShape?.reasons).toEqual([]);
    expect(serialized).not.toContain('foreignOnlyField');
    expect(serialized).not.toContain(foreign.operationId);
  });

  it('counts unknown-owner rows without traversing them or emitting paths', async () => {
    const unknown = item('unknown-shape', 'ffffffff-ffff-4fff-8fff-ffffffffffff');
    delete (unknown as { sourceUserId?: string }).sourceUserId;
    const data = unknown.data as Record<string, unknown>;
    data.unknownField = undefined;
    await seedIndexedDb([unknown as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.unknownOwnerItemCount).toBe(1);
    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(0);
    expect(evidence.sources.indexedDB.unsupportedShape?.reasons).toEqual([]);
  });

  it('fails closed on shared DAG references without calling them cycles', async () => {
    const row = item('dag-1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc');
    const data = row.data as Record<string, unknown>;
    const shared = { value: 'shared' };
    data.left = shared;
    data.right = shared;
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const reasons = evidence.sources.indexedDB.unsupportedShape?.reasons ?? [];

    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(1);
    expect(reasons).toEqual(expect.arrayContaining([
      { path: '$.data.right', type: 'shared-reference', count: 1 },
    ]));
    expect(reasons.some(reason => reason.type === 'cycle')).toBe(false);
  });

  it('classifies cycles with a path but no values', async () => {
    const row = item('cycle-1', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    const data = row.data as Record<string, unknown>;
    data.self = data;
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.unsupportedShape?.reasons).toEqual(expect.arrayContaining([
      { path: '$.data.self', type: 'cycle', count: 1 },
    ]));
  });

  it('marks depth truncation instead of unbounded traversal', async () => {
    const row = item('deep-1', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
    let cursor = row.data as Record<string, unknown>;
    for (let index = 0; index < 110; index += 1) {
      const next: Record<string, unknown> = {};
      cursor.nested = next;
      cursor = next;
    }
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const shape = evidence.sources.indexedDB.unsupportedShape;

    expect(shape?.truncated).toBe(true);
    expect(shape?.truncatedBy).toBe('depth');
    expect(shape?.reasons.some(reason => reason.type === 'depth-limit')).toBe(true);
  });

  it('caps owner unsupported paths and marks truncation', async () => {
    const row = item('many-1', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
    const data = row.data as Record<string, unknown>;
    for (let index = 0; index < 60; index += 1) data[`field${index}`] = new Date('2026-01-01T00:00:00.000Z');
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const shape = evidence.sources.indexedDB.unsupportedShape;

    expect(shape?.reasons).toHaveLength(50);
    expect(shape?.truncated).toBe(true);
    expect(shape?.truncatedBy).toBe('paths');
  });

  it('marks a wide JSON-safe array over the node budget as unsupported', async () => {
    const row = item('wide-array', '12121212-1212-4212-8212-121212121213');
    const data = row.data as Record<string, unknown>;
    data.wide = Array.from({ length: 6_000 }, (_, index) => index);
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const shape = evidence.sources.indexedDB.unsupportedShape;

    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(1);
    expect(evidence.sources.indexedDB.items).toEqual([]);
    expect(shape?.truncatedBy).toBe('nodes');
    expect(shape?.reasons).toEqual(expect.arrayContaining([
      { path: '$.data.wide', type: 'nodes-limit', count: 1 },
    ]));
  });

  it('marks a wide JSON-safe object over the node budget as unsupported', async () => {
    const row = item('wide-object', '12121212-1212-4212-8212-121212121214');
    const data = row.data as Record<string, unknown>;
    data.wide = Object.fromEntries(
      Array.from({ length: 6_000 }, (_, index) => [`key${index}`, index]),
    );
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const shape = evidence.sources.indexedDB.unsupportedShape;

    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(1);
    expect(shape?.truncatedBy).toBe('nodes');
    expect(shape?.reasons?.some(reason => reason.type === 'nodes-limit')).toBe(true);
  });

  it('rejects paths longer than the path budget with an explicit reason', async () => {
    const row = item('long-path', '12121212-1212-4212-8212-121212121215');
    const data = row.data as Record<string, unknown>;
    data['k'.repeat(1_100)] = 1;
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const shape = evidence.sources.indexedDB.unsupportedShape;

    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(1);
    expect(shape?.truncatedBy).toBe('path-length');
    expect(shape?.reasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'path-length' }),
    ]));
    expect(shape?.reasons?.every(reason => reason.path.length <= 1_024)).toBe(true);
  });

  it('keeps owner items but omits raw text when the source contains foreign owners', async () => {
    const ownerItem = item('idb-owner', '33333333-3333-4333-8333-333333333333');
    const foreignItem = item('idb-foreign', '44444444-4444-4444-8444-444444444444', 'user-2');
    await seedIndexedDb([ownerItem, foreignItem]);
    const localOwner = item('local-owner', '55555555-5555-4555-8555-555555555555');
    const localForeign = item('local-foreign', '66666666-6666-4666-8666-666666666666', 'user-2');
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      items: [localOwner, localForeign],
      savedAt: 2,
    }));

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.readStatus).toBe('partial');
    expect(evidence.sources.localStorage.readStatus).toBe('partial');
    expect(evidence.sources.indexedDB.items.map(entry => entry.id)).toEqual(['idb-owner']);
    expect(evidence.sources.indexedDB.foreignItemCount).toBe(1);
    expect(evidence.sources.localStorage.items.map(entry => entry.id)).toEqual(['local-owner']);
    expect(evidence.sources.localStorage.foreignItemCount).toBe(1);
    expect(evidence.sources.localStorage.rawTextIncluded).toBe(false);
    expect(evidence.coverage.ownerScoped).toBe(false);
  });


  it('marks non-JSON-safe owner rows partial and does not project them', async () => {
    const unsafe = item('idb-unsafe', '77777777-7777-4777-8777-777777777777');
    unsafe.data = { ...unsafe.data, bytes: new Uint8Array([1, 2]) } as unknown as typeof unsafe.data;
    await seedIndexedDb([unsafe]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.readStatus).toBe('partial');
    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(1);
    expect(evidence.sources.indexedDB.items).toEqual([]);
  });
  it('recognizes divergence by safe code only, never by message', () => {
    const divergent = Object.assign(new Error('message may contain private data'), {
      code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE,
    });
    expect(isRetryQueueExportDivergenceError(divergent)).toBe(true);
    expect(isRetryQueueExportDivergenceError(new Error('RetryQueue export divergence'))).toBe(false);
    expect(isRetryQueueExportDivergenceError({ code: RETRY_QUEUE_EXPORT_DIVERGENCE_CODE })).toBe(false);
  });

  it('shares completeness semantics: v1 queue-only, v2 fence read coverage, known states stay complete', async () => {
    await seedIndexedDb([item('complete-1', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')]);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      items: [item('complete-2', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')],
      savedAt: 2,
    }));

    const v2 = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      readMemorySnapshot: () => ({ status: 'ready', items: [] }),
    });
    expect(v2.schemaVersion).toBe(2);
    expect(isRetryQueueRawEvidenceIncomplete(v2)).toBe(false);

    const legacy = { ...v2, schemaVersion: 1 as const, fences: undefined };
    expect(isRetryQueueRawEvidenceIncomplete(legacy)).toBe(false);

    const divergent = {
      ...v2,
      fences: {
        ...v2.fences!,
        coverage: {
          ...v2.fences!.coverage,
          state: 'divergent' as const,
          divergence: { state: 'recordedAt' as const, localRecordedAt: 10, sessionRecordedAt: 20 },
        },
      },
    };
    expect(isRetryQueueRawEvidenceIncomplete(divergent)).toBe(false);

    const orphan = {
      ...v2,
      fences: {
        ...v2.fences!,
        coverage: { ...v2.fences!.coverage, state: 'orphan' as const, orphanStatus: 'orphan' as const },
      },
    };
    expect(isRetryQueueRawEvidenceIncomplete(orphan)).toBe(false);

    const unreadable = {
      ...v2,
      fences: {
        ...v2.fences!,
        coverage: { ...v2.fences!.coverage, state: 'unreadable' as const, bothStoragesRead: false },
      },
    };
    expect(isRetryQueueRawEvidenceIncomplete(unreadable)).toBe(true);

    const foreign = {
      ...v2,
      fences: {
        ...v2.fences!,
        coverage: { ...v2.fences!.coverage, ownerScoped: false, foreignFenceCount: 1 },
      },
    };
    expect(isRetryQueueRawEvidenceIncomplete(foreign)).toBe(true);

    expect(isRetryQueueRawEvidenceIncomplete({ ...v2, fences: undefined })).toBe(true);
  });

  it('classifies fence failures with stable codes and reasons only', () => {
    const unresolved = createRetryQueueRawInspectError(RETRY_QUEUE_FENCE_UNRESOLVED_CODE);
    const unreadable = createRetryQueueRawInspectError(RETRY_QUEUE_FENCE_UNREADABLE_CODE);

    expect(isRetryQueueRawInspectError(unresolved)).toBe(true);
    expect(retryQueueRawInspectReasonOf(unresolved)).toBe('retry-queue-fence-unresolved');
    expect(isRetryQueueRawInspectError(unreadable)).toBe(true);
    expect(retryQueueRawInspectReasonOf(unreadable)).toBe('retry-queue-fence-unreadable');
    expect(isRetryQueueExportDivergenceError(unresolved)).toBe(false);
    expect(isRetryQueueRawInspectError(new Error('plain failure'))).toBe(false);
    expect(retryQueueRawInspectReasonOf(new Error('plain failure'))).toBe(null);
  });

  it('echoes the requested inspect reason without changing restorable or selection', async () => {
    const evidence = await readRetryQueueRawEvidence({
      ownerUserId: 'user-1',
      reason: 'retry-queue-fence-unresolved',
    });

    expect(evidence.schemaVersion).toBe(2);
    expect(evidence.reason).toBe('retry-queue-fence-unresolved');
    expect(evidence.restorable).toBe(false);
    expect(evidence.selection).toBe('none');
  });

  it('reports missing and malformed sources explicitly without writing or throwing', async () => {
    localStorage.setItem(STORAGE_KEY, '{broken-json');

    const before = (await indexedDB.databases()).map(database => database.name);
    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const after = (await indexedDB.databases()).map(database => database.name);

    expect(after).toEqual(before);
    expect(evidence.sources.indexedDB.readStatus).toBe('missing');
    expect(evidence.sources.localStorage.readStatus).toBe('malformed');
    expect(evidence.sources.localStorage.items).toEqual([]);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('{broken-json');
  });

  it('reports owner-scoped local and session fences with explicit coverage', async () => {
    const queueItem = item('fence-1', '99999999-9999-4999-8999-999999999999');
    await seedIndexedDb([queueItem]);
    const localFence = fence('fence-1', queueItem.operationId);
    localStorage.setItem(fenceKey('user-1'), JSON.stringify(localFence));
    sessionStorage.setItem(fenceKey('user-1'), JSON.stringify(localFence));
    const beforeLocal = localStorage.getItem(fenceKey('user-1'));
    const beforeSession = sessionStorage.getItem(fenceKey('user-1'));

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.schemaVersion).toBe(2);
    expect(evidence.restorable).toBe(false);
    expect(evidence.selection).toBe('none');
    expect(evidence.fences?.localStorage.readStatus).toBe('parsed');
    expect(evidence.fences?.localStorage.ownerStatus).toBe('owner-proven');
    expect(evidence.fences?.localStorage.rawTextIncluded).toBe(false);
    expect(evidence.fences?.sessionStorage.readStatus).toBe('parsed');
    expect(evidence.fences?.coverage.state).toBe('present');
    expect(evidence.fences?.coverage.orphanStatus).toBe('matched');
    expect(evidence.fences?.coverage.bothStoragesRead).toBe(true);
    expect(evidence.fences?.coverage.ownerScoped).toBe(true);
    expect(localStorage.getItem(fenceKey('user-1'))).toBe(beforeLocal);
    expect(sessionStorage.getItem(fenceKey('user-1'))).toBe(beforeSession);
  });

  it('keeps an orphan fence visible without dropping or selecting it', async () => {
    localStorage.setItem(
      fenceKey('user-1'),
      JSON.stringify(fence('missing-1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')),
    );

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.fences?.coverage.state).toBe('orphan');
    expect(evidence.fences?.coverage.orphanStatus).toBe('orphan');
    expect(evidence.fences?.localStorage.fence?.queueItemId).toBe('missing-1');
    expect(evidence.fences?.sessionStorage.readStatus).toBe('missing');
  });

  it('marks orphan unverified when an owner-proven queue source is only partial', async () => {
    const valid = item('partial-valid', 'ffffffff-ffff-4fff-8fff-ffffffffffff');
    const unsafe = item('partial-unsafe', 'abababab-abab-4bab-8bab-abababababab');
    unsafe.data = { ...unsafe.data, bytes: new Uint8Array([1, 2]) } as unknown as typeof unsafe.data;
    await seedIndexedDb([valid, unsafe]);
    localStorage.setItem(
      fenceKey('user-1'),
      JSON.stringify(fence('partial-unsafe', unsafe.operationId)),
    );

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.readStatus).toBe('partial');
    expect(evidence.sources.indexedDB.ownerStatus).toBe('owner-proven');
    expect(evidence.fences?.coverage.orphanStatus).toBe('unverified');
    expect(evidence.fences?.coverage.state).toBe('present');
  });

  it('treats local match plus session identity mismatch as orphan for the unmatched fence', async () => {
    const matched = item('match-1', '12121212-1212-4212-8212-121212121212');
    await seedIndexedDb([matched]);
    localStorage.setItem(
      fenceKey('user-1'),
      JSON.stringify(fence('match-1', matched.operationId)),
    );
    sessionStorage.setItem(
      fenceKey('user-1'),
      JSON.stringify(fence('orphan-2', '34343434-3434-4434-8434-343434343434')),
    );

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.fences?.coverage.divergence.state).toBe('identity');
    expect(evidence.fences?.coverage.orphanStatus).toBe('orphan');
    expect(evidence.fences?.coverage.state).toBe('orphan');
  });

  it('reports local/session fence divergence without replacing either copy', async () => {
    const queueItem = item('div-1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    await seedIndexedDb([queueItem]);
    localStorage.setItem(
      fenceKey('user-1'),
      JSON.stringify(fence('div-1', queueItem.operationId, {
        lastFailure: {
          errorType: 'UnknownOutcome', message: 'local-copy', remoteOutcome: 'unknown', recordedAt: 10,
        },
      })),
    );
    sessionStorage.setItem(
      fenceKey('user-1'),
      JSON.stringify(fence('div-1', queueItem.operationId, {
        lastFailure: {
          errorType: 'UnknownOutcome', message: 'session-copy', remoteOutcome: 'unknown', recordedAt: 20,
        },
      })),
    );

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.fences?.coverage.state).toBe('divergent');
    expect(evidence.fences?.coverage.divergence.state).toBe('recordedAt');
    expect(evidence.fences?.localStorage.fence?.lastFailure.recordedAt).toBe(10);
    expect(evidence.fences?.sessionStorage.fence?.lastFailure.recordedAt).toBe(20);
    expect(JSON.stringify(evidence)).not.toContain('winner');
  });

  it('marks unreadable fence storage without throwing', async () => {
    vi.stubGlobal('sessionStorage', undefined);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.fences?.sessionStorage.readStatus).toBe('read-error');
    expect(evidence.fences?.coverage.state).toBe('unreadable');
    expect(evidence.restorable).toBe(false);
    expect(evidence.selection).toBe('none');
  });

  it('does not project a fence stored for another owner', async () => {
    const foreign = fence('foreign-1', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', {
      ownerUserId: 'user-2',
      sourceUserId: 'user-2',
    });
    localStorage.setItem(fenceKey('user-2'), JSON.stringify(foreign));

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const serialized = JSON.stringify(evidence);

    expect(evidence.fences?.localStorage.readStatus).toBe('missing');
    expect(evidence.fences?.coverage.foreignFenceCount).toBe(1);
    expect(evidence.fences?.coverage.ownerScoped).toBe(false);
    expect(serialized).not.toContain('user-2');
    expect(serialized).not.toContain(foreign.operationId);
  });

  it('classifies an invalid row with a stable code, reason and field only', () => {
    const error = createRetryQueueRawInspectError(RETRY_QUEUE_ITEM_INVALID_CODE, 'retryCount');

    expect(isRetryQueueRawInspectError(error)).toBe(true);
    expect(error.code).toBe(RETRY_QUEUE_ITEM_INVALID_CODE);
    expect(error.reason).toBe('retry-queue-item-invalid');
    expect(error.field).toBe('retryCount');
    expect(error.message).toBe('RetryQueue item is not restorable: retryCount');
  });


  it('whitelists exact project nested optional undefined fields structurally and keeps the row', async () => {
    const row = item('project-nested-undefined', 'abababab-abab-4aba-8aba-abababababab') as Record<string, unknown>;
    row.type = 'project';
    const task = (id: string) => ({
      id,
      deletedAt: undefined,
      dueDate: undefined,
      parkingMeta: undefined,
      priority: undefined,
    });
    row.data = {
      id: 'project-nested-undefined',
      deletedAt: undefined,
      tasks: [task('task-a'), task('task-b'), task('task-c')],
    };
    const before = structuredClone(row);
    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    const expectedPaths = ['$.data.deletedAt'];
    for (let index = 0; index < 3; index += 1) {
      expectedPaths.push(
        `$.data.tasks[${index}].deletedAt`,
        `$.data.tasks[${index}].dueDate`,
        `$.data.tasks[${index}].parkingMeta`,
        `$.data.tasks[${index}].priority`,
      );
    }
    expect(expectedPaths).toHaveLength(13);
    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(0);
    expect(evidence.sources.indexedDB.ownerItemCount).toBe(1);
    expect(evidence.sources.indexedDB.items).toHaveLength(1);
    expect(evidence.sources.indexedDB.unsupportedShape?.reasons).toEqual([]);
    expect(evidence.sources.indexedDB.normalizedOptionalUndefinedPaths).toEqual(expectedPaths);
    const data = (row as { data: { tasks: Array<Record<string, unknown>> } }).data;
    expect(data.tasks[0]).toHaveProperty('priority', undefined);
    expect(row).toEqual(before);
  });

  it('keeps array-element undefined, forged keys, wrong type and unknown payload keys unsupported', async () => {
    const arrayUndefined = item('array-undefined', 'acacacac-acac-4aca-8aca-acacacacacac') as Record<string, unknown>;
    arrayUndefined.type = 'project';
    arrayUndefined.data = {
      id: 'project-array',
      deletedAt: undefined,
      tasks: [undefined, { id: 'task-x', priority: undefined }],
    };
    const priorityArray = item('priority-array', 'adadadad-adad-4ada-8ada-adadadadadad') as Record<string, unknown>;
    (priorityArray.data as Record<string, unknown>).priority = [undefined];
    const forged = item('forged-key', 'aeaeaeae-aeae-4aea-8aea-aeaeaeaeaeae') as Record<string, unknown>;
    forged['data.tasks[0].priority'] = undefined;
    const wrongType = item('wrong-type', 'afafafaf-afaf-4afa-8afa-afafafafafaf') as Record<string, unknown>;
    wrongType.type = 'connection';
    wrongType.data = { id: 'connection-1', deletedAt: undefined };
    const unknownKey = item('unknown-key', 'agagagag-agag-4aga-8aga-agagagagagag') as Record<string, unknown>;
    (unknownKey.data as Record<string, unknown>).updatedAt = undefined;

    await seedIndexedDb([
      arrayUndefined,
      priorityArray,
      forged,
      wrongType,
      unknownKey,
    ] as unknown as ReturnType<typeof item>[]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const reasons = evidence.sources.indexedDB.unsupportedShape?.reasons ?? [];
    const reasonKeys = reasons.map(reason => `${reason.path}:${reason.type}`);

    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(5);
    expect(evidence.sources.indexedDB.items).toHaveLength(0);
    expect(reasonKeys).toEqual(expect.arrayContaining([
      '$.data.tasks[0]:undefined',
      '$.data.priority[0]:undefined',
      '$.data.tasks[0].priority:undefined',
      '$.data.deletedAt:undefined',
      '$.data.updatedAt:undefined',
    ]));
  });

  it('keeps Date, cycle and bigint unsupported at whitelisted paths', async () => {
    const dateRow = item('date-row', 'ahahahah-ahah-4aha-8aha-ahahahahahah') as Record<string, unknown>;
    (dateRow.data as Record<string, unknown>).deletedAt = new Date(0);
    const bigintRow = item('bigint-row', 'aiaiaiai-aiai-4aia-8aia-aiaiaiaiaiai') as Record<string, unknown>;
    (bigintRow.data as Record<string, unknown>).dueDate = BigInt(1);
    const cycleRow = item('cycle-row', 'ajajajaj-ajaj-4aja-8aja-ajajajajajaj') as Record<string, unknown>;
    const cycleData = cycleRow.data as Record<string, unknown>;
    cycleData.self = cycleData;

    await seedIndexedDb([
      dateRow,
      bigintRow,
      cycleRow,
    ] as unknown as ReturnType<typeof item>[]);

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const reasonTypes = (evidence.sources.indexedDB.unsupportedShape?.reasons ?? []).map(reason => reason.type);

    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(3);
    expect(reasonTypes).toEqual(expect.arrayContaining(['date', 'bigint', 'cycle']));
  });


  it('keeps the fatal verdict when diagnostics fill the cap before it', async () => {
    const row = item('cap-fatal-last', 'akakakak-akak-4aka-8aka-akakakakakak') as Record<string, unknown>;
    const data = row.data as Record<string, unknown>;
    for (let index = 0; index < 50; index += 1) data['k' + index] = new Date(0);
    data['z'] = BigInt(1);

    let thrown: unknown = null;
    try {
      assertRetryQueueRowFatalSafe(row);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { code?: string }).code).toBe(RETRY_QUEUE_ROW_FATAL_CODE);
    expect((thrown as { fatal?: string }).fatal).toBe('bigint');

    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);
    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const diagnostics = evidence.sources.indexedDB.unsupportedShape;
    expect(diagnostics?.reasons.some(reason => reason.type === 'bigint')).toBe(false);
    expect(diagnostics?.truncatedBy).toBe('paths');
  });

  it('keeps the fatal verdict when its diagnostic entry is evicted by a budget marker', async () => {
    const row = item('cap-fatal-evicted', 'alalalal-alal-4ala-8ala-alalalalalalal') as Record<string, unknown>;
    const data = row.data as Record<string, unknown>;
    data['z'] = BigInt(1);
    for (let index = 0; index < 50; index += 1) data['k' + index] = new Date(0);
    let cursor: Record<string, unknown> = {};
    const root = cursor;
    for (let index = 0; index < 300; index += 1) {
      const next: Record<string, unknown> = {};
      cursor['n'] = next;
      cursor = next;
    }
    data['deep'] = root;

    let thrown: unknown = null;
    try {
      assertRetryQueueRowFatalSafe(row);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { fatal?: string }).fatal).toBe('bigint');

    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);
    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const diagnostics = evidence.sources.indexedDB.unsupportedShape;
    expect(diagnostics?.reasons.some(reason => reason.type === 'bigint')).toBe(false);
    expect(diagnostics?.reasons.some(reason => reason.type === 'depth-limit')).toBe(true);
  });

  it('classifies a cycle as a fatal row verdict without paths or values', () => {
    const row = item('cycle-fatal', 'amamamam-amam-4ama-8ama-amamamamamam') as Record<string, unknown>;
    const data = row.data as Record<string, unknown>;
    data['self'] = data;

    let thrown: unknown = null;
    try {
      assertRetryQueueRowFatalSafe(row);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { code?: string }).code).toBe(RETRY_QUEUE_ROW_FATAL_CODE);
    expect((thrown as { fatal?: string }).fatal).toBe('cycle');
    expect((thrown as { reason?: string }).reason).toBe('retry-queue-row-fatal');
    expect((thrown as Error).message).toBe('RetryQueue row is not safely scannable: cycle');
  });


  it('counts blank owners as unknown and never scans blank or foreign payloads', async () => {
    const blank = item('blank-owner', 'anananan-anan-4ana-8ana-anananananan') as Record<string, unknown>;
    blank.sourceUserId = '   ';
    (blank.data as Record<string, unknown>)['z'] = BigInt(1);
    const foreign = item('foreign-bigint', 'aoaoaoao-aoao-4aoa-8aoa-aoaoaoaoaoao') as Record<string, unknown>;
    foreign.sourceUserId = 'user-2';
    (foreign.data as Record<string, unknown>)['z'] = BigInt(1);

    await seedIndexedDb([blank, foreign] as unknown as ReturnType<typeof item>[]);
    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });

    expect(evidence.sources.indexedDB.items).toHaveLength(0);
    expect(evidence.sources.indexedDB.unknownOwnerItemCount).toBe(1);
    expect(evidence.sources.indexedDB.foreignItemCount).toBe(1);
    expect(evidence.sources.indexedDB.unsupportedItemCount).toBe(0);
    expect(evidence.sources.indexedDB.ownerStatus).toBe('mixed');
  });


  it('keeps a NaN verdict after the diagnostics cap is full', async () => {
    const row = item('cap-nan', 'atatatat-atat-4ata-8ata-atatatatatat') as Record<string, unknown>;
    const data = row.data as Record<string, unknown>;
    for (let index = 0; index < 50; index += 1) data['k' + index] = new Date(0);
    data['z'] = Number.NaN;

    let thrown: unknown = null;
    try {
      assertRetryQueueRowFatalSafe(row);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { fatal?: string }).fatal).toBe('nan');

    await seedIndexedDb([row as unknown as ReturnType<typeof item>]);
    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    const diagnostics = evidence.sources.indexedDB.unsupportedShape;
    expect(diagnostics?.reasons.some(reason => reason.type === 'nan')).toBe(false);
    expect(diagnostics?.truncatedBy).toBe('paths');
  });

  it('scans owner-proven removal fence journal bytes while foreign entries stay coverage-only', async () => {
    const ownerRecord = {
      schemaVersion: 1 as const,
      ownerUserId: 'user-1',
      queueId: 'queue-owner',
      digest: 'a'.repeat(64),
      generation: 1,
      state: 'settled' as const,
      recordedAt: 10,
    };
    const foreignRecord = {
      schemaVersion: 1 as const,
      ownerUserId: 'user-2',
      queueId: 'queue-foreign',
      digest: 'b'.repeat(64),
      generation: 1,
      state: 'pending' as const,
      recordedAt: 20,
    };
    const ownerRaw = JSON.stringify(ownerRecord, null, 2);
    const foreignRaw = JSON.stringify(foreignRecord);
    const ownerKey = buildRetryQueueRemovalFenceStorageKey(ownerRecord);
    const foreignKey = buildRetryQueueRemovalFenceStorageKey(foreignRecord);
    localStorage.setItem(ownerKey, ownerRaw);
    localStorage.setItem(foreignKey, foreignRaw);

    const journal = readRetryQueueRemovalFenceJournal('user-1');

    expect(journal.entries).toEqual([{
      source: 'per-key',
      storageKey: ownerKey,
      raw: ownerRaw,
      record: ownerRecord,
    }]);
    expect(journal.coverage).toMatchObject({
      scanStatus: 'parsed',
      ownerScoped: true,
      complete: true,
      stable: true,
      scannedKeyCount: 2,
      ownerEntryCount: 1,
      pendingOwnerEntryCount: 0,
      settledOwnerEntryCount: 1,
      foreignEntryCount: 1,
      malformedEntryCount: 0,
      readErrorCount: 0,
      legacyGlobalPresent: false,
    });
    expect(JSON.stringify(journal)).not.toContain(foreignRaw);
    expect(JSON.stringify(journal)).not.toContain('queue-foreign');

    const evidence = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
    expect(evidence.removalFenceJournal).toMatchObject({
      schemaVersion: 1,
      source: 'localStorage',
      ownerUserId: 'user-1',
      entries: journal.entries,
      coverage: journal.coverage,
    });
    expect(evidence.coverage.removalFences).toEqual(journal.coverage);
  });

  it('marks malformed owner journal entries incomplete without exposing their raw bytes', () => {
    const malformedKey = `${getRetryQueueRemovalFenceStorageKeyPrefix('settled')}broken`;
    const malformedRaw = '{not-json';
    localStorage.setItem(malformedKey, malformedRaw);

    const journal = readRetryQueueRemovalFenceJournal('user-1');

    expect(journal.entries).toEqual([]);
    expect(journal.coverage).toMatchObject({
      scanStatus: 'parsed',
      ownerScoped: false,
      complete: false,
      stable: true,
      scannedKeyCount: 1,
      ownerEntryCount: 0,
      malformedEntryCount: 1,
      readErrorCount: 0,
    });
    expect(JSON.stringify(journal)).not.toContain(malformedRaw);
    expect(journal.coverage.complete).toBe(false);
  });

  it('keeps the legacy global removal ledger out of the per-key backup and marks strict coverage incomplete', () => {
    localStorage.setItem(
      RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        records: [{
          schemaVersion: 1,
          ownerUserId: 'user-1',
          queueId: 'queue-legacy',
          digest: 'c'.repeat(64),
          generation: 1,
          state: 'settled',
          recordedAt: 30,
        }],
      }),
    );

    const journal = readRetryQueueRemovalFenceJournal('user-1');

    expect(journal.entries).toEqual([]);
    expect(journal.coverage).toMatchObject({
      ownerScoped: true,
      complete: false,
      legacyGlobalPresent: true,
    });
    expect(JSON.stringify(journal)).not.toContain('queue-legacy');
  });

  it('uses a typed raw-inspect reason for unverifiable removal fences', () => {
    const error = createRetryQueueRawInspectError(RETRY_QUEUE_REMOVAL_FENCE_UNVERIFIED_CODE);
    expect(isRetryQueueRawInspectError(error)).toBe(true);
    expect(retryQueueRawInspectReasonOf(error)).toBe('retry-queue-removal-fence-unverified');
  });

  it('decodes only complete owner-proven journal evidence for restore and rejects tampering', () => {
    const record = {
      schemaVersion: 1 as const,
      ownerUserId: 'user-1',
      queueId: 'queue-restore',
      digest: 'f'.repeat(64),
      generation: 3,
      state: 'settled' as const,
      recordedAt: 66,
    };
    const key = buildRetryQueueRemovalFenceStorageKey(record);
    const raw = JSON.stringify(record, null, 2);
    localStorage.setItem(key, raw);
    const journal = readRetryQueueRemovalFenceJournal('user-1');

    expect(decodeRetryQueueRemovalFenceJournalForRestore(undefined, 'user-1')).toBeNull();
    const entries = decodeRetryQueueRemovalFenceJournalForRestore(journal, 'user-1');
    expect(entries).toEqual([{ source: 'per-key', storageKey: key, raw, record }]);

    const tampered = {
      ...journal,
      entries: [{
        ...journal.entries[0]!,
        record: { ...journal.entries[0]!.record, recordedAt: 67 },
      }],
    };
    expect(() => decodeRetryQueueRemovalFenceJournalForRestore(tampered, 'user-1'))
      .toThrow(/does not match raw bytes/i);

    const incomplete = {
      ...structuredClone(journal),
      coverage: { ...journal.coverage, complete: false },
    };
    expect(() => decodeRetryQueueRemovalFenceJournalForRestore(incomplete, 'user-1'))
      .toThrow(/coverage is incomplete/i);

    expect(() => decodeRetryQueueRemovalFenceJournalForRestore(journal, 'user-2'))
      .toThrow(/invalid/i);
  });

  it('classifies every non-JSON-lossless value as fatal', () => {
    const expectFatal = (row: Record<string, unknown>, fatal: string): void => {
      let thrown: unknown = null;
      try {
        assertRetryQueueRowFatalSafe(row);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as { fatal?: string }).fatal).toBe(fatal);
    };
    const build = (id: string, value: unknown): Record<string, unknown> => {
      const row = item(id, 'auauauau-auau-4aua-8aua-auauauauauau') as Record<string, unknown>;
      (row.data as Record<string, unknown>)['value'] = value;
      return row;
    };

    expectFatal(build('fatal-nan', Number.NaN), 'nan');
    expectFatal(build('fatal-infinity', Number.POSITIVE_INFINITY), 'infinity');
    expectFatal(build('fatal-map', new Map([['k', 1]])), 'map');
    expectFatal(build('fatal-set', new Set([1])), 'set');
    expectFatal(build('fatal-typedarray', new Uint8Array([1])), 'typedarray');
    const sparse = [1];
    sparse.length = 2;
    expectFatal(build('fatal-sparse', sparse), 'undefined');
    expectFatal(build('fatal-array-undefined', [undefined]), 'undefined');
    const undefinedKey = item('fatal-undefined-key', 'avavavav-avav-4ava-8ava-avavavavavav') as Record<string, unknown>;
    (undefinedKey.data as Record<string, unknown>)['unknown'] = undefined;
    expectFatal(undefinedKey, 'undefined');
  });

});
