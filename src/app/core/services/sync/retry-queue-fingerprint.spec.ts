import { describe, expect, it } from 'vitest';

import {
  areStrictRefreshIdentitiesEqual,
  buildMutationFingerprint,
  buildRetryQueueRemovalFenceStorageKey,
  buildRefreshFingerprint,
  createRetryQueueLocalRemovalIdentityDigest,
  getRetryQueueRemovalFenceStorageKeyPrefix,
  parseRetryQueueRemovalFenceLedger,
  parseRetryQueueRemovalFenceStorageEntry,
  serializeRetryQueueRemovalFenceLedger,
  buildStrictJsonMirrorSignature,
  buildStructuredMutationFingerprint,
  inspectRetryQueueValueDescriptors,
  isRetryQueuePayloadJsonProvable,
  minifyItem,
} from './retry-queue-fingerprint';
import type { RetryQueueItem } from './retry-queue.types';

describe('retry-queue-fingerprint', () => {
  it('includes normalized task delete CAS baselines in the refresh fingerprint', () => {
    const baseItem: RetryQueueItem = {
      id: 'queue-item-1',
      type: 'project',
      operation: 'upsert',
      data: { id: 'project-1' } as RetryQueueItem['data'],
      retryCount: 0,
      createdAt: 123,
      sourceUserId: 'owner-a',
      operationId: 'test-retry-fingerprint',
      taskIdsToDelete: ['task-b', 'task-a'],
      taskDeleteBaseUpdatedAtMap: {
        'task-a': '2026-06-11T01:00:00.000Z',
        'task-b': undefined,
      },
    };

    const baseline = buildRefreshFingerprint(baseItem);
    expect(baseline).not.toBeNull();

    expect(buildRefreshFingerprint({
      ...baseItem,
      taskDeleteBaseUpdatedAtMap: {
        'task-b': null,
        'task-a': '2026-06-11T01:00:00.000Z',
      },
    })).toBe(baseline);

    expect(buildRefreshFingerprint({
      ...baseItem,
      taskDeleteBaseUpdatedAtMap: {
        'task-a': '2026-06-11T02:00:00.000Z',
        'task-b': undefined,
      },
    })).not.toBe(baseline);
  });

  it('rejects payloads the mirror cannot prove instead of collapsing them', () => {
    const base: RetryQueueItem = {
      id: 'queue-item-unprovable',
      type: 'project',
      operation: 'upsert',
      data: { id: 'project-1' } as RetryQueueItem['data'],
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-unprovable',
    };
    expect(buildRefreshFingerprint(base)).not.toBeNull();

    // The old lenient serializer mapped all of these to a shared "{}"/"null" form,
    // letting merge/refresh reuse an operationId it could not actually prove.
    for (const data of [
      { id: 'project-1', meta: new Map([['a', 1]]) },
      { id: 'project-1', meta: new Set(['a']) },
      { id: 'project-1', createdAt: new Date(0) },
      { id: 'project-1', count: Number.NaN },
      { id: 'project-1', count: Number.POSITIVE_INFINITY },
    ]) {
      expect(buildRefreshFingerprint({ ...base, data: data as never })).toBeNull();
    }
  });

  it('keeps AQS presence and content in the mutation fingerprint', () => {
    const baseItem: RetryQueueItem = {
      id: 'queue-item-aqs',
      type: 'project',
      operation: 'upsert',
      data: { id: 'project-1' } as RetryQueueItem['data'],
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-aqs',
    };
    const reservation = {
      token: 'r1',
      ownerUserId: 'owner-a',
      entityType: 'project' as const,
      entityId: 'project-1',
      actionId: 'action-1',
      actionOperationId: 'action-op-1',
      retryItems: [{ id: 'queue-item-aqs', operationId: 'op-aqs' }],
    };
    const missing = buildMutationFingerprint(baseItem);
    const empty = buildMutationFingerprint({ ...baseItem, actionQueueSupersessions: [] });
    const reserved = buildMutationFingerprint({ ...baseItem, actionQueueSupersessions: [reservation] });
    expect(missing).not.toBe(empty);
    expect(empty).not.toBe(reserved);
    expect(missing).not.toBe(reserved);
  });

  it('returns null when the refresh fingerprint source cannot be serialized', () => {
    const cyclic: Record<string, unknown> = { id: 'project-1' };
    cyclic['self'] = cyclic;
    const item = {
      id: 'queue-item-cyclic',
      type: 'project',
      operation: 'upsert',
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-cyclic',
      data: cyclic,
    } as unknown as RetryQueueItem;
    expect(buildMutationFingerprint(item)).toBeNull();
  });

  it('returns null for malformed AQS shapes instead of inventing equality', () => {
    const baseItem: RetryQueueItem = {
      id: 'queue-item-bad-aqs',
      type: 'project',
      operation: 'upsert',
      data: { id: 'project-1' } as RetryQueueItem['data'],
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-bad-aqs',
    };
    const tokenOnly = { token: 'r1' } as unknown as NonNullable<RetryQueueItem['actionQueueSupersessions']>;
    const extraKey = {
      token: 'r1', ownerUserId: 'owner-a', entityType: 'project', entityId: 'project-1',
      actionId: 'action-1', actionOperationId: 'action-op-1',
      retryItems: [{ id: 'queue-item-bad-aqs', operationId: 'op-bad-aqs' }],
      extra: Number.POSITIVE_INFINITY,
    } as unknown as NonNullable<RetryQueueItem['actionQueueSupersessions']>;
    const nonArrayRetryItems = {
      token: 'r1', ownerUserId: 'owner-a', entityType: 'project', entityId: 'project-1',
      actionId: 'action-1', actionOperationId: 'action-op-1',
      retryItems: new Set([{ id: 'queue-item-bad-aqs', operationId: 'op-bad-aqs' }]),
    } as unknown as NonNullable<RetryQueueItem['actionQueueSupersessions']>;

    expect(buildMutationFingerprint({ ...baseItem, actionQueueSupersessions: tokenOnly })).toBeNull();
    expect(buildMutationFingerprint({ ...baseItem, actionQueueSupersessions: extraKey })).toBeNull();
    expect(buildMutationFingerprint({ ...baseItem, actionQueueSupersessions: nonArrayRetryItems })).toBeNull();
  });

  it('separates valid reservations whose strings contain control separators', () => {
    const baseItem: RetryQueueItem = {
      id: 'queue-item-control',
      type: 'project',
      operation: 'upsert',
      data: { id: 'project-1' } as RetryQueueItem['data'],
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-control',
    };
    const reservation = (token: string, entityId: string) => ({
      token,
      ownerUserId: 'owner-a',
      entityType: 'project',
      entityId,
      actionId: 'action-1',
      actionOperationId: 'action-op-1',
      retryItems: [{ id: 'queue-item-control', operationId: 'op-control' }],
    });
    const left = buildMutationFingerprint({
      ...baseItem,
      actionQueueSupersessions: [reservation('a\u0000b', 'c') as never],
    });
    const right = buildMutationFingerprint({
      ...baseItem,
      actionQueueSupersessions: [reservation('a', 'b\u0000c') as never],
    });
    expect(left).not.toBeNull();
    expect(right).not.toBeNull();
    expect(left).not.toBe(right);
  });

  it('keeps missing, empty, and valid reservation states non-null and distinct', () => {
    const baseItem: RetryQueueItem = {
      id: 'queue-item-states',
      type: 'project',
      operation: 'upsert',
      data: { id: 'project-1' } as RetryQueueItem['data'],
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-states',
    };
    const reservation = {
      token: 'r1', ownerUserId: 'owner-a', entityType: 'project', entityId: 'project-1',
      actionId: 'action-1', actionOperationId: 'action-op-1',
      retryItems: [{ id: 'queue-item-states', operationId: 'op-states' }],
    };
    const missing = buildMutationFingerprint(baseItem);
    const empty = buildMutationFingerprint({ ...baseItem, actionQueueSupersessions: [] });
    const valid = buildMutationFingerprint({ ...baseItem, actionQueueSupersessions: [reservation as never] });
    expect(missing).not.toBeNull();
    expect(empty).not.toBeNull();
    expect(valid).not.toBeNull();
    expect(new Set([missing, empty, valid]).size).toBe(3);
  });

  it('never collapses malformed payloads into a shared preimage', () => {
    const base = {
      id: 'queue-item-malformed',
      type: 'project',
      operation: 'upsert',
      data: { id: 'project-1' },
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-malformed',
    } as RetryQueueItem;

    // A Date only survives the JSON mirror as an ISO string, so it is unprovable
    // rather than encoded in a way a string could impersonate.
    class Payload { id = 'project-1'; }
    for (const data of [
      { id: 'project-1', updatedAt: new Date(0) },
      { id: 'project-1', meta: new Map([['a', 1]]) },
      { id: 'project-1', meta: new Set(['a']) },
      { id: 'project-1', count: Number.NaN },
      { id: 'project-1', count: Number.POSITIVE_INFINITY },
      new Payload(),
    ]) {
      expect(buildMutationFingerprint({ ...base, data: data as never })).toBeNull();
    }
  });

  it('treats an unprovable strict identity as never equal, including to itself', () => {
    const base = {
      id: 'queue-item-strict-eq',
      type: 'project',
      operation: 'upsert',
      data: { id: 'project-1' },
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-strict-eq',
    } as RetryQueueItem;

    expect(areStrictRefreshIdentitiesEqual(base, { ...base })).toBe(true);
    expect(areStrictRefreshIdentitiesEqual(base, { ...base, projectId: 'project-2' })).toBe(false);

    const mapPayload = { ...base, data: { id: 'project-1', meta: new Map([['a', 1]]) } } as unknown as RetryQueueItem;
    expect(areStrictRefreshIdentitiesEqual(mapPayload, mapPayload)).toBe(false);

    const datePayload = { ...base, data: { id: 'project-1', createdAt: new Date(0) } } as unknown as RetryQueueItem;
    expect(areStrictRefreshIdentitiesEqual(datePayload, { ...datePayload })).toBe(false);
  });

  it('gives IndexedDB-cloneable payloads a stable structural identity without authorizing JSON replay', () => {
    const base: RetryQueueItem = {
      id: 'queue-item-structured',
      type: 'task',
      operation: 'upsert',
      data: { id: 'task-1', metadata: new Map([['priority', 'high']]) } as never,
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-structured',
    };
    const same = {
      ...base,
      data: { id: 'task-1', metadata: new Map([['priority', 'high']]) },
    } as RetryQueueItem;
    const different = {
      ...base,
      data: { id: 'task-1', metadata: new Map([['priority', 'low']]) },
    } as RetryQueueItem;

    expect(isRetryQueuePayloadJsonProvable(base)).toBe(false);
    expect(buildMutationFingerprint(base)).toBeNull();
    expect(buildStructuredMutationFingerprint(base)).toBe(buildStructuredMutationFingerprint(same));
    expect(buildStructuredMutationFingerprint(base)).not.toBe(buildStructuredMutationFingerprint(different));

    const cyclic = { id: 'task-1', meta: new Map<string, unknown>() } as Record<string, unknown>;
    cyclic['self'] = cyclic;
    const cyclicClone = { id: 'task-1', meta: new Map<string, unknown>() } as Record<string, unknown>;
    cyclicClone['self'] = cyclicClone;
    expect(buildStructuredMutationFingerprint({ ...base, data: cyclic } as unknown as RetryQueueItem))
      .toBe(buildStructuredMutationFingerprint({ ...base, data: cyclicClone } as unknown as RetryQueueItem));
  });

  it('proves JSON round-trip losslessness and refuses unprovable values', () => {
    expect(buildStrictJsonMirrorSignature({ id: 'p1', title: 'x', skip: undefined, tags: ['a'] }))
      .not.toBeNull();
    for (const value of [
      new Map([['a', 1]]),
      new Set(['a']),
      new Date(0),
      { id: 'p1', count: Number.NaN },
      new (class Payload { id = 'p1'; })(),
    ]) {
      expect(buildStrictJsonMirrorSignature(value)).toBeNull();
    }
    const cyclic: Record<string, unknown> = { id: 'p1' };
    cyclic['self'] = cyclic;
    expect(buildStrictJsonMirrorSignature(cyclic)).toBeNull();
  });

  it('keeps fingerprints stable across a JSON mirror round-trip', () => {
    const item = {
      id: 'queue-item-mirror',
      type: 'task',
      operation: 'upsert',
      data: {
        id: 'task-1',
        title: 'mirror',
        projectId: undefined,
        tags: ['a', 'b'],
        nested: { n: -0, skip: undefined },
      },
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: 'op-mirror',
      taskDeleteBaseUpdatedAtMap: { 'task-2': null },
    } as unknown as RetryQueueItem;

    const direct = buildMutationFingerprint(item);
    expect(direct).not.toBeNull();
    const mirrored = JSON.parse(JSON.stringify(item)) as RetryQueueItem;
    expect(buildMutationFingerprint(mirrored)).toBe(direct);
  });

  it('only strips displayId from plain task payloads and preserves structured-clone originals', () => {
    const base = {
      id: 'queue-item-minify',
      type: 'task',
      operation: 'upsert',
      data: { id: 'task-1', title: 'plain', displayId: 'task-display' },
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: '11111111-1111-4111-8111-111111111111',
    } as RetryQueueItem;

    const minified = minifyItem(base);
    expect(minified).not.toBe(base);
    expect(minified.data).toEqual({ id: 'task-1', title: 'plain' });

    const nestedMap = new Map([['priority', 'high']]);
    const nestedMinified = minifyItem({
      ...base,
      data: { id: 'task-1', metadata: nestedMap, displayId: 'nested-display' },
    } as unknown as RetryQueueItem);
    expect(nestedMinified.data).toEqual(expect.objectContaining({ id: 'task-1', metadata: nestedMap }));
    expect(nestedMinified.data).not.toHaveProperty('displayId');
    expect((nestedMinified.data as unknown as { metadata: Map<string, string> }).metadata).toBe(nestedMap);

    const structuredPayloads = [
      new Map([['probe', 'old']]),
      new Set(['old']),
      new Date(0),
      ['old'],
    ];
    for (const payload of structuredPayloads) {
      const item = { ...base, data: payload } as unknown as RetryQueueItem;
      expect(inspectRetryQueueValueDescriptors(item)).toMatchObject({ ok: true });
      expect(buildStructuredMutationFingerprint(item)).not.toBeNull();
      const result = minifyItem(item);
      expect(result).toBe(item);
      expect(result.data).toBe(payload);
    }

    const nonTask = {
      ...base,
      type: 'project',
      data: { id: 'project-1', displayId: 'keep' },
    } as unknown as RetryQueueItem;
    expect(minifyItem(nonTask)).toBe(nonTask);
  });

  it('rejects accessor, non-enumerable, and symbol descriptors without invoking getters', () => {
    const base = {
      id: 'queue-item-descriptor-proof',
      type: 'task',
      operation: 'upsert',
      data: {
        id: 'task-descriptor-proof',
        title: 'descriptor proof',
        content: 'original content',
        displayId: 'descriptor-display',
      },
      retryCount: 0,
      createdAt: 1,
      sourceUserId: 'owner-a',
      operationId: '11111111-1111-4111-8111-111111111111',
    } as unknown as RetryQueueItem;

    let getterReads = 0;
    const accessorData = { ...(base.data as unknown as Record<string, unknown>) };
    Object.defineProperty(accessorData, 'content', {
      enumerable: true,
      configurable: true,
      get() {
        getterReads += 1;
        return 'getter content';
      },
    });
    const accessorItem = { ...base, data: accessorData } as unknown as RetryQueueItem;

    expect(inspectRetryQueueValueDescriptors(accessorItem)).toMatchObject({
      ok: false,
      reason: 'accessor',
    });
    expect(isRetryQueuePayloadJsonProvable(accessorItem)).toBe(false);
    expect(buildMutationFingerprint(accessorItem)).toBeNull();
    expect(buildStructuredMutationFingerprint(accessorItem)).toBeNull();
    expect(minifyItem(accessorItem)).toBe(accessorItem);
    expect(getterReads).toBe(0);

    const nonEnumerableData = { ...(base.data as unknown as Record<string, unknown>) };
    Object.defineProperty(nonEnumerableData, 'hiddenEvidence', {
      value: 'must not disappear',
      enumerable: false,
      configurable: true,
    });
    const nonEnumerableItem = { ...base, data: nonEnumerableData } as unknown as RetryQueueItem;
    expect(inspectRetryQueueValueDescriptors(nonEnumerableItem)).toMatchObject({
      ok: false,
      reason: 'non-enumerable',
    });
    expect(buildMutationFingerprint(nonEnumerableItem)).toBeNull();
    expect(buildStructuredMutationFingerprint(nonEnumerableItem)).toBeNull();
    expect(minifyItem(nonEnumerableItem)).toBe(nonEnumerableItem);

    let symbolGetterReads = 0;
    const symbolData = { ...(base.data as unknown as Record<string, unknown>) };
    Object.defineProperty(symbolData, Symbol('raw-symbol-evidence'), {
      enumerable: true,
      configurable: true,
      get() {
        symbolGetterReads += 1;
        return 'symbol getter';
      },
    });
    const symbolItem = { ...base, data: symbolData } as unknown as RetryQueueItem;
    expect(inspectRetryQueueValueDescriptors(symbolItem)).toMatchObject({
      ok: false,
      reason: 'symbol-key',
    });
    expect(buildMutationFingerprint(symbolItem)).toBeNull();
    expect(buildStructuredMutationFingerprint(symbolItem)).toBeNull();
    expect(minifyItem(symbolItem)).toBe(symbolItem);
    expect(symbolGetterReads).toBe(0);
  });

  it('bounds descriptor graph traversal without reading values', () => {
    const deep: Record<string, unknown> = { id: 'task-deep' };
    let cursor = deep;
    for (let index = 0; index < 5; index += 1) {
      const next: Record<string, unknown> = {};
      cursor['nested'] = next;
      cursor = next;
    }
    expect(inspectRetryQueueValueDescriptors(deep, { maxDepth: 2 })).toMatchObject({
      ok: false,
      reason: 'depth-limit',
    });
    expect(inspectRetryQueueValueDescriptors({ a: {}, b: {} }, { maxNodes: 2 })).toMatchObject({
      ok: false,
      reason: 'node-limit',
    });
  });

  it('hashes the exact removal fence identity into a fixed-length ledger digest', () => {
    const base = {
      ownerUserId: 'owner-a',
      queueId: 'queue-1',
      operationIdPresence: 'value',
      operationId: 'op-1',
      proofKind: 'strict' as const,
      proof: 'strict-proof',
    };
    const digest = createRetryQueueLocalRemovalIdentityDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(createRetryQueueLocalRemovalIdentityDigest({ ...base })).toBe(digest);
    expect(createRetryQueueLocalRemovalIdentityDigest({ ...base, ownerUserId: 'owner-b' })).not.toBe(digest);
    expect(createRetryQueueLocalRemovalIdentityDigest({ ...base, operationIdPresence: 'absent', operationId: null })).not.toBe(digest);
    expect(createRetryQueueLocalRemovalIdentityDigest({ ...base, proofKind: 'structured' })).not.toBe(digest);
    expect(createRetryQueueLocalRemovalIdentityDigest({ ...base, proof: 'strict-proof-changed' })).not.toBe(digest);

    const serialized = serializeRetryQueueRemovalFenceLedger([{
      schemaVersion: 1,
      ownerUserId: 'owner-a',
      queueId: 'queue-1',
      digest,
      generation: 7,
      state: 'settled',
      recordedAt: 123,
    }]);
    expect(parseRetryQueueRemovalFenceLedger(serialized)).toEqual({
      status: 'parsed',
      records: [{
        schemaVersion: 1,
        ownerUserId: 'owner-a',
        queueId: 'queue-1',
        digest,
        generation: 7,
        state: 'settled',
        recordedAt: 123,
      }],
    });
    expect(parseRetryQueueRemovalFenceLedger('{bad')).toEqual({ status: 'malformed', records: [] });
    expect(parseRetryQueueRemovalFenceLedger(JSON.stringify({
      version: 1,
      records: [{
        ownerUserId: 'owner-a',
        queueId: 'queue-1',
        digest,
        generation: 8,
        state: 'pending',
        recordedAt: 124,
      }],
    }))).toEqual({
      status: 'parsed',
      records: [{
        schemaVersion: 1,
        ownerUserId: 'owner-a',
        queueId: 'queue-1',
        digest,
        generation: 8,
        state: 'pending',
        recordedAt: 124,
      }],
    });
  });

  it('uses stable settled digest keys and per-generation pending keys', () => {
    const digest = 'a'.repeat(64);
    const settledFirst = buildRetryQueueRemovalFenceStorageKey({
      ownerUserId: 'owner-a',
      queueId: 'queue-1',
      digest,
      state: 'settled',
      generation: 1,
      recordedAt: 100,
    });
    const settledLater = buildRetryQueueRemovalFenceStorageKey({
      ownerUserId: 'owner-a',
      queueId: 'queue-1',
      digest,
      state: 'settled',
      generation: 99,
      recordedAt: 999,
    });
    expect(settledFirst).toBe(settledLater);
    expect(settledFirst.startsWith(getRetryQueueRemovalFenceStorageKeyPrefix('settled'))).toBe(true);

    const pendingFirst = buildRetryQueueRemovalFenceStorageKey({
      ownerUserId: 'owner-a',
      queueId: 'queue-1',
      digest,
      state: 'pending',
      generation: 1,
      recordedAt: 100,
    });
    const pendingNextGeneration = buildRetryQueueRemovalFenceStorageKey({
      ownerUserId: 'owner-a',
      queueId: 'queue-1',
      digest,
      state: 'pending',
      generation: 2,
      recordedAt: 100,
    });
    const pendingNextTime = buildRetryQueueRemovalFenceStorageKey({
      ownerUserId: 'owner-a',
      queueId: 'queue-1',
      digest,
      state: 'pending',
      generation: 1,
      recordedAt: 101,
    });
    expect(new Set([pendingFirst, pendingNextGeneration, pendingNextTime]).size).toBe(3);
    expect(pendingFirst.startsWith(getRetryQueueRemovalFenceStorageKeyPrefix('pending'))).toBe(true);

    const raw = JSON.stringify({
      schemaVersion: 1,
      ownerUserId: 'owner-a',
      queueId: 'queue-1',
      digest,
      generation: 1,
      state: 'settled',
      recordedAt: 100,
    });
    expect(parseRetryQueueRemovalFenceStorageEntry(settledFirst, raw)).toMatchObject({
      status: 'parsed',
      key: settledFirst,
      raw,
    });
    expect(parseRetryQueueRemovalFenceStorageEntry(pendingFirst, raw)).toEqual({
      status: 'malformed',
      key: pendingFirst,
      record: null,
      raw,
    });
  });
});