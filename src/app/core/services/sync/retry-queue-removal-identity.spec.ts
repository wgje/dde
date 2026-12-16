import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRetryQueueServiceSpecHarness, type RetryQueueServiceSpecHarness } from './retry-queue-service.spec-fixture';
import { createTask } from './retry-queue-test-data.spec-helpers';
import {
  parseRetryQueueRemovalFenceRecord,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY,
  RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX,
} from './retry-queue-fingerprint';
import type { RetryQueueItem } from './retry-queue.types';

const OWNER_A = 'test-user';
const OWNER_B = 'owner-b';

interface ServiceInternals {
  queue: RetryQueueItem[];
  hiddenQueueItems: RetryQueueItem[];
  locallyRemovedRetryItemIds: Set<string>;
  pendingLocallyRemovedRetryItemIds: Map<string, number>;
  removeRetryQueueRowsByReference(rows: readonly RetryQueueItem[]): ReadonlyMap<string, number>;
  removeItemsFromAllViews(itemIds: Set<string>): ReadonlyMap<string, number>;
  isRetryQueueItemLocallyRemoved(item: RetryQueueItem): boolean;
  queuePressureReason(): string | null;
  clearLocallyRemovedRetryItemIds(
    itemIds: Set<string>,
    ownerUserId?: string,
    capturedPendingTokens?: ReadonlyMap<string, number>,
  ): void;
  capturePendingLocalRemovalTokens(): ReadonlyMap<string, number>;
  capturePendingLocalRemovalIds(
    snapshot?: ReadonlyMap<string, number>,
    ownerUserId?: string,
  ): ReadonlySet<string>;
  clearConfirmedPendingLocalRemovalTokens(
    capturedPendingTokens: ReadonlyMap<string, number>,
    confirmedRemovalIds: ReadonlySet<string>,
    ownerUserId?: string,
  ): boolean;
}

function makeItem(
  label: string,
  overrides: Partial<RetryQueueItem> = {},
  includeDisplayId = false,
): RetryQueueItem {
  const task = createTask(label);
  const data = includeDisplayId
    ? task
    : (({ displayId: _displayId, ...persistedTask }) => persistedTask)(task);
  return {
    id: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    sourceUserId: OWNER_A,
    type: 'task',
    operation: 'upsert',
    data: data as RetryQueueItem['data'],
    projectId: 'project-removal-identity',
    retryCount: 0,
    createdAt: Date.now(),
    ...overrides,
  };
}

function withPayload(item: RetryQueueItem, content: unknown): RetryQueueItem {
  return {
    ...item,
    data: {
      ...item.data,
      content,
    } as RetryQueueItem['data'],
  };
}

describe('RetryQueue exact local removal identity', () => {
  let h: RetryQueueServiceSpecHarness;
  let internals: ServiceInternals;

  beforeEach(() => {
    h = createRetryQueueServiceSpecHarness();
    internals = h.service as unknown as ServiceInternals;
  });

  afterEach(async () => {
    await h.teardown();
  });

  it('matches only the removed owner/queue/operation/strict payload identity', () => {
    const original = makeItem('exact-removal-old', {}, true);
    const persistedCloneData = { ...(original.data as unknown as Record<string, unknown>) };
    delete persistedCloneData['displayId'];
    const persistedClone = {
      ...original,
      data: persistedCloneData as unknown as RetryQueueItem['data'],
    } as RetryQueueItem;
    const newOperation = {
      ...original,
      operationId: crypto.randomUUID(),
      data: { ...original.data, content: 'new operation payload' },
    } as RetryQueueItem;
    const changedPayload = withPayload(original, 'changed payload');
    const otherOwner = { ...original, sourceUserId: OWNER_B };

    internals.queue = [original];
    internals.removeRetryQueueRowsByReference([original]);

    expect(internals.isRetryQueueItemLocallyRemoved(original)).toBe(true);
    expect(internals.isRetryQueueItemLocallyRemoved(persistedClone)).toBe(true);
    expect(internals.isRetryQueueItemLocallyRemoved(newOperation)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(changedPayload)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(otherOwner)).toBe(false);
  });

  it('keeps absent, undefined, null, empty, and string operationIds distinct for exact removals', () => {
    for (let removedIndex = 0; removedIndex < 5; removedIndex += 1) {
      const id = crypto.randomUUID();
      const base = makeItem('operation-id-presence', { id });
      const absent = { ...base } as RetryQueueItem;
      delete (absent as unknown as Record<string, unknown>)['operationId'];
      const undefinedValue = { ...base, operationId: undefined as unknown as string } as RetryQueueItem;
      const nullValue = { ...base, operationId: null as unknown as string } as RetryQueueItem;
      const emptyValue = { ...base, operationId: '' } as RetryQueueItem;
      const stringValue = { ...base, operationId: crypto.randomUUID() } as RetryQueueItem;
      const variants = [absent, undefinedValue, nullValue, emptyValue, stringValue];
      const variant = variants[removedIndex]!;

      internals.queue = [variant];
      const capture = internals.removeRetryQueueRowsByReference([variant]);
      expect(internals.isRetryQueueItemLocallyRemoved(variant)).toBe(true);

      const clone = {
        ...variant,
        data: { ...variant.data },
      } as RetryQueueItem;
      if (removedIndex === 0) delete (clone as unknown as Record<string, unknown>)['operationId'];
      expect(internals.isRetryQueueItemLocallyRemoved(clone)).toBe(true);

      variants.forEach((other, otherIndex) => {
        if (otherIndex === removedIndex) return;
        expect(internals.isRetryQueueItemLocallyRemoved(other)).toBe(false);
      });

      internals.clearLocallyRemovedRetryItemIds(new Set([id]), OWNER_A, capture);
      expect(internals.isRetryQueueItemLocallyRemoved(variant)).toBe(false);
      expect(internals.pendingLocallyRemovedRetryItemIds.has(`${OWNER_A}\u0000${id}`)).toBe(false);
    }
  });

  it('does not broad-delete other owners or new operations from legacy hand-written removal keys', () => {
    const scoped = makeItem('legacy-scoped-removal');
    const bare = makeItem('legacy-bare-removal', { sourceUserId: 'test-user' });
    const newOperation = withPayload(
      { ...scoped, operationId: crypto.randomUUID() },
      'new operation after legacy key',
    );
    internals.locallyRemovedRetryItemIds.add(`${OWNER_A}\u0000${scoped.id}`);
    internals.locallyRemovedRetryItemIds.add(bare.id);

    expect(internals.isRetryQueueItemLocallyRemoved(scoped)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved({ ...scoped, sourceUserId: OWNER_B })).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(bare)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(newOperation)).toBe(false);
  });

  it('matches an unprovable removal only by exact structured operation identity', () => {
    const unprovable = withPayload(makeItem('unprovable-removal'), new Map([['unsafe', true]]));
    const sameQueueNewOperation = {
      ...unprovable,
      operationId: crypto.randomUUID(),
      data: { id: unprovable.data.id, content: 'new' },
    } as RetryQueueItem;
    const sameQueueChangedPayload = withPayload(
      unprovable,
      new Map([['unsafe', false]]),
    );

    internals.queue = [unprovable];
    internals.removeRetryQueueRowsByReference([unprovable]);

    expect(internals.isRetryQueueItemLocallyRemoved(unprovable)).toBe(true);
    expect(internals.isRetryQueueItemLocallyRemoved(sameQueueNewOperation)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(sameQueueChangedPayload)).toBe(false);
  });

  it('keeps top-level structured payloads exact without collapsing them during task minification', () => {
    const cases: Array<{ label: string; oldValue: unknown; newValue: unknown }> = [
      { label: 'Map', oldValue: new Map([['probe', 'old']]), newValue: new Map([['probe', 'changed']]) },
      { label: 'Set', oldValue: new Set(['old']), newValue: new Set(['changed']) },
      { label: 'Date', oldValue: new Date(0), newValue: new Date(1) },
      { label: 'Array', oldValue: ['old'], newValue: ['changed'] },
    ];

    for (const testCase of cases) {
      const id = crypto.randomUUID();
      const base = makeItem(`structured-${testCase.label}`, {
        id,
        data: testCase.oldValue as unknown as RetryQueueItem['data'],
      });
      const changedPayload = {
        ...base,
        data: testCase.newValue as unknown as RetryQueueItem['data'],
      } as RetryQueueItem;
      const newOperation = { ...base, operationId: crypto.randomUUID() } as RetryQueueItem;
      const otherOwner = { ...base, sourceUserId: OWNER_B } as RetryQueueItem;

      internals.queue = [base];
      const capture = internals.removeRetryQueueRowsByReference([base]);

      expect(internals.isRetryQueueItemLocallyRemoved(base), testCase.label).toBe(true);
      expect(internals.isRetryQueueItemLocallyRemoved(changedPayload), testCase.label).toBe(false);
      expect(internals.isRetryQueueItemLocallyRemoved(newOperation), testCase.label).toBe(false);
      expect(internals.isRetryQueueItemLocallyRemoved(otherOwner), testCase.label).toBe(false);
      internals.clearLocallyRemovedRetryItemIds(new Set([id]), OWNER_A, capture);
    }
  });

  it('does not let a proofless same-queue candidate match an older exact removal', () => {
    const removed = makeItem('proofless-new-candidate');
    internals.queue = [removed];
    internals.removeRetryQueueRowsByReference([removed]);

    const prooflessReplacement = {
      ...removed,
      operationId: crypto.randomUUID(),
      data: {
        ...removed.data,
        unsupported: () => 'not-structured-cloneable',
      },
    } as unknown as RetryQueueItem;

    expect(internals.isRetryQueueItemLocallyRemoved(prooflessReplacement)).toBe(false);
  });

  it('does not let a proofless removal tombstone suppress a later provable same-queue operation', () => {
    const base = makeItem('proofless-old-removal');
    const prooflessRemoved = {
      ...base,
      data: {
        ...base.data,
        content: () => 'not-structured-cloneable',
      },
    } as unknown as RetryQueueItem;
    const provableReplacement = {
      ...base,
      operationId: crypto.randomUUID(),
      data: {
        ...base.data,
        content: 'new valid value',
      },
    } as RetryQueueItem;
    internals.queue = [prooflessRemoved];
    internals.removeRetryQueueRowsByReference([prooflessRemoved]);

    expect(internals.isRetryQueueItemLocallyRemoved(prooflessRemoved)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(provableReplacement)).toBe(false);
  });

  it('routes removeItemsFromAllViews through exact reference evidence instead of a bare queue id', () => {
    const row = makeItem('remove-all-views-exact');
    const newOperation = {
      ...row,
      operationId: crypto.randomUUID(),
      data: { ...row.data, content: 'new operation' },
    } as RetryQueueItem;
    internals.queue = [row];

    internals.removeItemsFromAllViews(new Set([row.id]));

    expect(internals.queue).toEqual([]);
    expect(internals.isRetryQueueItemLocallyRemoved(row)).toBe(true);
    expect(internals.isRetryQueueItemLocallyRemoved(newOperation)).toBe(false);
  });

  it('captures and confirms pending removals per owner while retaining settled exact tombstones', () => {
    const ownerARow = makeItem('pending-owner-a');
    const ownerBRow = makeItem('pending-owner-b', { sourceUserId: OWNER_B });
    internals.queue = [ownerARow];
    internals.hiddenQueueItems = [ownerBRow];

    internals.removeRetryQueueRowsByReference([ownerARow, ownerBRow]);
    const tokens = internals.capturePendingLocalRemovalTokens();

    expect(internals.capturePendingLocalRemovalIds(tokens, OWNER_A)).toEqual(new Set([ownerARow.id]));
    expect(internals.capturePendingLocalRemovalIds(tokens, OWNER_B)).toEqual(new Set([ownerBRow.id]));

    expect(internals.clearConfirmedPendingLocalRemovalTokens(
      tokens,
      new Set([ownerBRow.id]),
      OWNER_B,
    )).toBe(true);
    expect(internals.capturePendingLocalRemovalIds(undefined, OWNER_A).has(ownerARow.id)).toBe(true);
    expect(internals.capturePendingLocalRemovalIds(undefined, OWNER_B).has(ownerBRow.id)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(ownerBRow)).toBe(true);

    internals.clearLocallyRemovedRetryItemIds(new Set([ownerBRow.id]), OWNER_B, tokens);
    expect(internals.isRetryQueueItemLocallyRemoved(ownerBRow)).toBe(true);
    expect(internals.pendingLocallyRemovedRetryItemIds.has(`${OWNER_A}\u0000${ownerARow.id}`)).toBe(true);
  });

  it('keeps generation protection when an older cleanup runs after a newer removal', () => {
    const row = makeItem('generation-protection');
    const key = `${OWNER_A}\u0000${row.id}`;
    internals.queue = [row];

    const firstCapture = internals.removeRetryQueueRowsByReference([row]);
    internals.queue.push(row);
    const secondCapture = internals.removeRetryQueueRowsByReference([row]);
    const secondGeneration = secondCapture.get(key);
    expect(secondGeneration).toBeTypeOf('number');
    expect(internals.pendingLocallyRemovedRetryItemIds.get(key)).toBe(secondGeneration);

    internals.clearLocallyRemovedRetryItemIds(new Set([row.id]), undefined, firstCapture);
    expect(internals.isRetryQueueItemLocallyRemoved(row)).toBe(true);
    expect(internals.pendingLocallyRemovedRetryItemIds.get(key)).toBe(secondGeneration);

    internals.clearLocallyRemovedRetryItemIds(new Set([row.id]), undefined, secondCapture);
    expect(internals.isRetryQueueItemLocallyRemoved(row)).toBe(false);
    expect(internals.pendingLocallyRemovedRetryItemIds.has(key)).toBe(false);
  });

  it('preserves the original queue and fails closed when pending fence persistence hits quota', () => {
    const row = makeItem('quota-pending-fence');
    const key = `${OWNER_A}\u0000${row.id}`;
    internals.queue = [row];
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('quota exhausted', 'QuotaExceededError');
    });

    expect(() => internals.removeRetryQueueRowsByReference([row]))
      .toThrow('RetryQueue removal fence ledger persistence-failed');
    expect(internals.queue).toContain(row);
    expect(internals.locallyRemovedRetryItemIds.has(key)).toBe(false);
    expect(internals.pendingLocallyRemovedRetryItemIds.has(key)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(row)).toBe(false);
    expect(internals.queuePressureReason()).toBe('removal_fence_persistence_failed');
    setItemSpy.mockRestore();
  });

  it('keeps pending evidence and pressure when settled fence persistence fails', () => {
    const row = makeItem('quota-settled-fence');
    const key = `${OWNER_A}\u0000${row.id}`;
    internals.queue = [row];
    const capture = internals.removeRetryQueueRowsByReference([row]);
    expect(internals.pendingLocallyRemovedRetryItemIds.get(key)).toBe(capture.get(key));

    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('quota exhausted', 'QuotaExceededError');
    });
    expect(internals.clearConfirmedPendingLocalRemovalTokens(
      capture,
      new Set([row.id]),
      OWNER_A,
    )).toBe(false);
    setItemSpy.mockRestore();

    expect(internals.pendingLocallyRemovedRetryItemIds.get(key)).toBe(capture.get(key));
    expect(internals.isRetryQueueItemLocallyRemoved(row)).toBe(true);
    expect(internals.queuePressureReason()).toBe('removal_fence_persistence_failed');
    const entries: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const entryKey = localStorage.key(index);
      if (entryKey?.startsWith(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX)) entries.push(entryKey);
    }
    expect(entries).toHaveLength(1);
    const raw = entries[0] ? localStorage.getItem(entries[0]) : null;
    expect(parseRetryQueueRemovalFenceRecord(raw)).toMatchObject({
      status: 'parsed',
      record: { state: 'pending', ownerUserId: OWNER_A, queueId: row.id },
    });
  });
  it('classifies restore candidates against exact pending/settled fences without mutating state', () => {
    const target = makeItem('restore-classify-target');
    const clone = {
      ...target,
      data: { ...target.data },
    } as RetryQueueItem;
    const newOperation = {
      ...target,
      operationId: crypto.randomUUID(),
    } as RetryQueueItem;
    const changedPayload = withPayload(target, 'changed restore content');
    const foreignRow = makeItem('restore-classify-foreign', { sourceUserId: OWNER_B });
    internals.queue = [target];
    internals.hiddenQueueItems = [foreignRow];

    const capture = internals.removeRetryQueueRowsByReference([target, foreignRow]);
    const queueBefore = [...internals.queue];
    const hiddenBefore = [...internals.hiddenQueueItems];
    const pendingBefore = new Map(internals.pendingLocallyRemovedRetryItemIds);
    const setItemSpy = vi.spyOn(localStorage, 'setItem');
    const removeItemSpy = vi.spyOn(localStorage, 'removeItem');

    expect(h.service.classifyRetryQueueRestoreCandidate(target, OWNER_A)).toBe('matched');
    expect(h.service.classifyRetryQueueRestoreCandidate(clone, OWNER_A)).toBe('matched');
    expect(h.service.classifyRetryQueueRestoreCandidate(foreignRow, OWNER_B)).toBe('matched');
    expect(h.service.classifyRetryQueueRestoreCandidate(newOperation, OWNER_A)).toBe('unmatched');
    expect(h.service.classifyRetryQueueRestoreCandidate(changedPayload, OWNER_A)).toBe('unmatched');
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(removeItemSpy).not.toHaveBeenCalled();
    expect(internals.queue).toEqual(queueBefore);
    expect(internals.hiddenQueueItems).toEqual(hiddenBefore);
    expect(internals.pendingLocallyRemovedRetryItemIds).toEqual(pendingBefore);
    setItemSpy.mockRestore();
    removeItemSpy.mockRestore();

    expect(internals.clearConfirmedPendingLocalRemovalTokens(
      capture,
      new Set([target.id]),
      OWNER_A,
    )).toBe(true);
    expect(h.service.classifyRetryQueueRestoreCandidate(target, OWNER_A)).toBe('matched');
    expect(h.service.classifyRetryQueueRestoreCandidate(changedPayload, OWNER_A)).toBe('unmatched');
  });

  it('probes persisted pending and exact settled fences outside the in-memory snapshot', async () => {
    await h.storageInitializationPromise;
    const source = createRetryQueueServiceSpecHarness({
      clearLocalStorage: false,
      initDb: () => Promise.resolve(null),
      useRealLoadFromStorage: true,
    });
    try {
      await source.storageInitializationPromise;
      const sourceInternals = source.service as unknown as ServiceInternals;
      const row = makeItem('restore-classify-external');
      sourceInternals.queue = [row];
      sourceInternals.removeRetryQueueRowsByReference([row]);

      expect(h.service.classifyRetryQueueRestoreCandidate(row, OWNER_A)).toBe('matched');
      expect(sourceInternals.clearConfirmedPendingLocalRemovalTokens(
        sourceInternals.capturePendingLocalRemovalTokens(),
        new Set([row.id]),
        OWNER_A,
      )).toBe(true);
      expect(h.service.classifyRetryQueueRestoreCandidate(row, OWNER_A)).toBe('matched');

      let settledKey: string | null = null;
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (!key?.startsWith(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX)) continue;
        const parsed = parseRetryQueueRemovalFenceRecord(localStorage.getItem(key));
        if (parsed.status === 'parsed' && parsed.record.queueId === row.id
          && parsed.record.state === 'settled') {
          settledKey = key;
          break;
        }
      }
      expect(settledKey).not.toBeNull();
      localStorage.setItem(settledKey!, '{malformed');
      expect(h.service.classifyRetryQueueRestoreCandidate(row, OWNER_A)).toBe('unknown');
    } finally {
      await source.teardown();
    }
  });

  it('returns unknown fail-closed for unprovable, malformed, read-error, legacy, or owner-mismatched candidates', () => {
    const row = makeItem('restore-classify-unknown');
    const getterItem = makeItem('restore-classify-getter');
    let getterReads = 0;
    Object.defineProperty(getterItem.data, 'content', {
      enumerable: true,
      configurable: true,
      get() {
        getterReads += 1;
        return 'must not read';
      },
    });
    expect(h.service.classifyRetryQueueRestoreCandidate(getterItem, OWNER_A)).toBe('unknown');
    expect(getterReads).toBe(0);
    expect(h.service.classifyRetryQueueRestoreCandidate(row, OWNER_B)).toBe('unknown');

    const malformedPendingKey = `${RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX}pending.broken`;
    localStorage.setItem(malformedPendingKey, '{malformed');
    expect(h.service.classifyRetryQueueRestoreCandidate(row, OWNER_A)).toBe('unknown');
    localStorage.removeItem(malformedPendingKey);

    localStorage.setItem(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY, '{malformed-legacy');
    expect(h.service.classifyRetryQueueRestoreCandidate(row, OWNER_A)).toBe('unknown');
    localStorage.removeItem(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY);

    const getItemSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage read failed');
    });
    expect(h.service.classifyRetryQueueRestoreCandidate(row, OWNER_A)).toBe('unknown');
    getItemSpy.mockRestore();
  });
  it('routes removeByEntity through reference removal and preserves blocked evidence', () => {
    const normal = makeItem('remove-by-entity-normal');
    const blocked = withPayload(makeItem('remove-by-entity-blocked'), new Map([['blocked', true]]));
    internals.queue = [normal, blocked];

    expect(h.service.removeByEntity('task', normal.data.id)).toBe(true);
    expect(internals.isRetryQueueItemLocallyRemoved(normal)).toBe(true);
    expect(internals.capturePendingLocalRemovalTokens().has(`${OWNER_A}\u0000${normal.id}`)).toBe(true);

    expect(h.service.removeByEntity('task', blocked.data.id)).toBe(false);
    expect(internals.queue).toContain(blocked);
    expect(internals.isRetryQueueItemLocallyRemoved(blocked)).toBe(false);
  });

  it('routes cleanExpired through reference removal, records identities, and preserves blocked rows', () => {
    const expiredVisible = makeItem('expired-visible', { createdAt: 0 });
    const expiredHidden = makeItem('expired-hidden', { createdAt: 0, sourceUserId: OWNER_B });
    const fresh = makeItem('fresh-row', { createdAt: Date.now() });
    const blockedExpired = withPayload(
      makeItem('blocked-expired', { createdAt: 0 }),
      new Map([['blocked', true]]),
    );
    internals.queue = [expiredVisible, fresh];
    internals.hiddenQueueItems = [expiredHidden, blockedExpired];

    expect(h.service.cleanExpired()).toBe(2);

    expect(internals.queue).toEqual([fresh]);
    expect(internals.hiddenQueueItems).toEqual([blockedExpired]);
    expect(internals.isRetryQueueItemLocallyRemoved(expiredVisible)).toBe(true);
    expect(internals.isRetryQueueItemLocallyRemoved(expiredHidden)).toBe(true);
    expect(internals.isRetryQueueItemLocallyRemoved(fresh)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(blockedExpired)).toBe(false);

    const pending = internals.capturePendingLocalRemovalTokens();
    expect(pending.has(`${OWNER_A}\u0000${expiredVisible.id}`)).toBe(true);
    expect(pending.has(`${OWNER_B}\u0000${expiredHidden.id}`)).toBe(true);
  });

  it('observes fence counts above the advisory threshold without rejecting removals or entering pressure', () => {
    const internals = h.service as unknown as ServiceInternals & {
      removalFenceObservationThreshold: number;
      exactLocallyRemovedRetryItemDigestsByOwnerQueueKey: Map<string, Map<string, {
        digest: string;
        generation: number;
        settled: boolean;
      }>>;
    };
    internals.removalFenceObservationThreshold = 2;
    const rowA = withPayload(makeItem('capacity-a'), 'capacity-secret-content-a');
    const rowB = withPayload(makeItem('capacity-b'), 'capacity-secret-content-b');
    const rowC = withPayload(makeItem('capacity-c'), 'capacity-secret-content-c');
    internals.queue = [rowA, rowB, rowC];

    const firstCapture = internals.removeRetryQueueRowsByReference([rowA]);
    const secondCapture = internals.removeRetryQueueRowsByReference([rowB]);
    const digests = [...internals.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.values()]
      .flatMap(bucket => [...bucket.keys()]);
    expect(digests).toHaveLength(2);
    expect(digests.every(digest => /^[0-9a-f]{64}$/.test(digest))).toBe(true);
    expect(JSON.stringify([...internals.exactLocallyRemovedRetryItemDigestsByOwnerQueueKey.entries()]))
      .not.toContain('capacity-secret-content');
    expect(h.service.getRetryQueueRemovalFenceCapacitySnapshot()).toMatchObject({
      totalDigests: 2,
      pendingDigests: 2,
      settledDigests: 0,
      observationThreshold: 2,
      overObservationThreshold: true,
      malformedEntries: 0,
      pressureReason: null,
    });
    expect(h.service.getOwnerRetryQueueRemovalFenceSnapshot(OWNER_A).records).toHaveLength(2);

    const thirdCapture = internals.removeRetryQueueRowsByReference([rowC]);
    expect(thirdCapture.size).toBe(1);
    expect(internals.queue).not.toContain(rowC);
    expect(h.service.getRetryQueueRemovalFenceCapacitySnapshot()).toMatchObject({
      totalDigests: 3,
      pendingDigests: 3,
      observationThreshold: 2,
      overObservationThreshold: true,
      pressureReason: null,
    });
    expect(firstCapture.size).toBe(1);
    expect(secondCapture.size).toBe(1);
  });

  it('keeps immutable settled evidence and cleans only the exact confirmed pending generation', () => {
    const row = makeItem('cleanup-generation-protection');
    const key = `${OWNER_A}\u0000${row.id}`;
    internals.queue = [row];
    const firstCapture = internals.removeRetryQueueRowsByReference([row]);
    internals.queue.push(row);
    const secondCapture = internals.removeRetryQueueRowsByReference([row]);
    internals.queue.push(row);
    const thirdCapture = internals.removeRetryQueueRowsByReference([row]);
    const readFenceEntries = (): Array<{ key: string; raw: string; state: string }> => {
      const entries: Array<{ key: string; raw: string; state: string }> = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const entryKey = localStorage.key(index);
        if (!entryKey?.startsWith(RETRY_QUEUE_REMOVAL_FENCE_STORAGE_KEY_PREFIX)) continue;
        const raw = localStorage.getItem(entryKey);
        const parsed = parseRetryQueueRemovalFenceRecord(raw);
        if (raw !== null && parsed.status === 'parsed') {
          entries.push({ key: entryKey, raw, state: parsed.record.state });
        }
      }
      return entries;
    };
    expect(firstCapture.size).toBe(1);
    expect(secondCapture.size).toBe(1);
    expect(thirdCapture.get(key)).toBeTypeOf('number');
    expect(readFenceEntries()).toHaveLength(3);

    internals.clearLocallyRemovedRetryItemIds(new Set([row.id]), undefined, secondCapture);
    expect(internals.isRetryQueueItemLocallyRemoved(row)).toBe(true);
    expect(internals.pendingLocallyRemovedRetryItemIds.get(key)).toBe(thirdCapture.get(key));
    expect(readFenceEntries()).toHaveLength(3);

    expect(internals.isRetryQueueItemLocallyRemoved(row)).toBe(true);
    expect(internals.pendingLocallyRemovedRetryItemIds.get(key)).toBe(thirdCapture.get(key));
    expect(readFenceEntries()).toHaveLength(3);

    expect(internals.clearConfirmedPendingLocalRemovalTokens(
      thirdCapture,
      new Set([row.id]),
      OWNER_A,
    )).toBe(true);
    expect(internals.pendingLocallyRemovedRetryItemIds.has(key)).toBe(false);
    expect(internals.isRetryQueueItemLocallyRemoved(row)).toBe(true);
    const afterSettlement = readFenceEntries();
    const settled = afterSettlement.filter(entry => entry.state === 'settled');
    expect(settled).toHaveLength(1);
    expect(afterSettlement.filter(entry => entry.state === 'pending')).toHaveLength(2);

    internals.clearLocallyRemovedRetryItemIds(new Set([row.id]), undefined, thirdCapture);
    expect(internals.isRetryQueueItemLocallyRemoved(row)).toBe(true);
    expect(readFenceEntries().find(entry => entry.state === 'settled')?.raw).toBe(settled[0]?.raw);
    expect(readFenceEntries().filter(entry => entry.state === 'settled')).toHaveLength(1);
  });
});

