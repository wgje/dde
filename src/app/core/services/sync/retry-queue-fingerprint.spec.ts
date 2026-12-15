import { describe, expect, it } from 'vitest';

import {
  areStrictRefreshIdentitiesEqual,
  buildMutationFingerprint,
  buildRefreshFingerprint,
  buildStrictJsonMirrorSignature,
  buildStructuredMutationFingerprint,
  isRetryQueuePayloadJsonProvable,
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
});