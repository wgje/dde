import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RETRY_QUEUE_EXPORT_DIVERGENCE_CODE,
  RETRY_QUEUE_FENCE_UNREADABLE_CODE,
  RETRY_QUEUE_FENCE_UNRESOLVED_CODE,
  RETRY_QUEUE_ITEM_INVALID_CODE,
  RETRY_QUEUE_ROW_FATAL_CODE,
  assertRetryQueueRowFatalSafe,
  createRetryQueueRawInspectError,
  isRetryQueueExportDivergenceError,
  isRetryQueueRawEvidenceIncomplete,
  isRetryQueueRawInspectError,
  readRetryQueueRawEvidence,
  retryQueueRawInspectReasonOf,
} from './retry-queue-raw-evidence';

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

    const v2 = await readRetryQueueRawEvidence({ ownerUserId: 'user-1' });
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
