import { describe, expect, it } from 'vitest';
import type { QueuedAction } from './action-queue.types';
import {
  assertLegacyActionReviewDeviceEnvelope,
  assertLegacyActionReviewOwnerEnvelope,
  applyLegacyActionReviewForOwner,
  captureLegacyActionReviewDeviceRecovery,
  captureLegacyActionReviewForOwner,
  mergeLegacyActionReviewForOwner,
  mergeLegacyActionReviewItems,
  restoreExactLegacyActionReviewForOwner,
  type LegacyActionReviewOwnerEnvelope,
  type LegacyActionReviewRestoreResult,
} from './legacy-action-review-backup.helpers';

const OWNER_A = 'owner-a';
const OWNER_B = 'owner-b';
const UNKNOWN = '__legacy_unknown__';
const reviewKey = (owner: string) => `nanoflow.action-queue.legacy-review.${owner}`;
const archiveKey = (owner: string) => `nanoflow.action-queue.legacy-review-archive.${owner}`;

function action(id: string, content: string, operationId = `op-${id}`): QueuedAction {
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

function record(candidate: QueuedAction, ownerUserId: string) {
  return { action: candidate, source: 'legacy-global-queue' as const, capturedAt: '2026-12-07T00:00:00.000Z', ownerUserId };
}

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    get length() { return values.size; },
    key(index: number) { return [...values.keys()][index] ?? null; },
    getItem(key: string) { return values.get(key) ?? null; },
    setItem(key: string, value: string) { values.set(key, value); },
    removeItem(key: string) { values.delete(key); },
  };
}

function ownerEnvelope(rawValue = JSON.stringify([record(action('a', 'old'), OWNER_A)])): LegacyActionReviewOwnerEnvelope {
  return {
    schemaVersion: 1,
    scope: 'owner',
    ownerUserId: OWNER_A,
    capturedAt: '2026-12-07T00:00:00.000Z',
    coverage: 'complete',
    verifiedAbsent: false,
    unknownEvidenceCount: 0,
    foreignEvidenceCount: 0,
    snapshots: [{
      storageKey: reviewKey(OWNER_A), ownerUserId: OWNER_A, kind: 'review', rawValue, state: 'parsed',
    }],
  };
}

function archiveEnvelope(rawValue: string): LegacyActionReviewOwnerEnvelope {
  return {
    ...ownerEnvelope(),
    snapshots: [{
      storageKey: archiveKey(OWNER_A), ownerUserId: OWNER_A, kind: 'archive', rawValue, state: 'opaque',
    }],
  };
}

describe('owner-safe legacy ActionQueue review capture', () => {
  it('exports ownerA raw only and reports ownerB/unknown as counts with blocked coverage', () => {
    const rawA = JSON.stringify([record(action('a', 'a'), OWNER_A)]);
    const rawB = JSON.stringify([record(action('b', 'b'), OWNER_B)]);
    const rawU = JSON.stringify([record(action('u', 'u'), UNKNOWN)]);
    const captured = captureLegacyActionReviewForOwner(OWNER_A, memoryStorage({
      [reviewKey(OWNER_A)]: rawA,
      [archiveKey(OWNER_A)]: JSON.stringify([{ owner: OWNER_A }]),
      [reviewKey(OWNER_B)]: rawB,
      [reviewKey(UNKNOWN)]: rawU,
      'nanoflow.action-queue': JSON.stringify([action('global', 'global')]),
      'nanoflow.dead-letter-queue': JSON.stringify([]),
    }));

    expect(captured).toMatchObject({
      scope: 'owner', ownerUserId: OWNER_A, coverage: 'blocked', verifiedAbsent: false,
      unknownEvidenceCount: 3, foreignEvidenceCount: 1,
    });
    expect(captured.snapshots.map(snapshot => snapshot.storageKey)).toEqual([
      reviewKey(OWNER_A), archiveKey(OWNER_A),
    ]);
    expect(JSON.stringify(captured)).not.toContain(rawB);
    expect(JSON.stringify(captured)).not.toContain(rawU);
    expect(JSON.stringify(captured)).not.toContain(OWNER_B);
  });

  it('reports malformed review-key owners as unknown evidence instead of silently ignoring them', () => {
    const malformedKey = 'nanoflow.action-queue.legacy-review.owner.with.dot';
    const raw = JSON.stringify([record(action('malformed-key', 'raw'), UNKNOWN)]);
    const storage = memoryStorage({ [malformedKey]: raw });

    const owner = captureLegacyActionReviewForOwner(OWNER_A, storage);
    const device = captureLegacyActionReviewDeviceRecovery(storage);

    expect(owner).toMatchObject({
      coverage: 'blocked', verifiedAbsent: false, unknownEvidenceCount: 1, foreignEvidenceCount: 0,
    });
    expect(owner.snapshots).toEqual([]);
    expect(device.snapshots).toContainEqual(expect.objectContaining({
      storageKey: malformedKey, ownerUserId: UNKNOWN, kind: 'review', rawValue: raw,
    }));
    expect(() => assertLegacyActionReviewDeviceEnvelope(device)).not.toThrow();
  });

  it('uses a verified-absence receipt only for a complete clean scan', () => {
    const clean = captureLegacyActionReviewForOwner(OWNER_A, memoryStorage());
    expect(clean).toMatchObject({ verifiedAbsent: true, coverage: 'complete', unknownEvidenceCount: 0, foreignEvidenceCount: 0 });
  });

  it('rejects foreign and unknown raw in owner envelopes and binds validation to the package owner', () => {
    const captured = captureLegacyActionReviewForOwner(OWNER_A, memoryStorage({
      [reviewKey(OWNER_A)]: JSON.stringify([record(action('a', 'a'), OWNER_A)]),
    }));
    expect(() => assertLegacyActionReviewOwnerEnvelope(captured, OWNER_A)).not.toThrow();
    expect(() => assertLegacyActionReviewOwnerEnvelope(captured, OWNER_B)).toThrow(/malformed/);
    const foreignRaw = { ...captured, unknownEvidenceCount: 0, foreignEvidenceCount: 0, coverage: 'complete', snapshots: [{
      storageKey: reviewKey(OWNER_B), ownerUserId: OWNER_B, kind: 'review',
      rawValue: JSON.stringify([record(action('b', 'b'), OWNER_B)]), state: 'parsed',
    }] };
    expect(() => assertLegacyActionReviewOwnerEnvelope(foreignRaw, OWNER_A))
      .toThrow(/foreign\/unknown raw/);
  });

  it('keeps damaged owner raw inspect-only while rejecting a malformed outer envelope', () => {
    const captured = captureLegacyActionReviewForOwner(OWNER_A, memoryStorage({ [reviewKey(OWNER_A)]: '{bad' }));
    expect(captured.snapshots[0]).toMatchObject({ rawValue: '{bad', state: 'damaged' });
    expect(() => assertLegacyActionReviewOwnerEnvelope(captured, OWNER_A)).not.toThrow();
    expect(() => assertLegacyActionReviewOwnerEnvelope({ ...captured, snapshots: [{ rawValue: '{bad' }] }, OWNER_A))
      .toThrow(/snapshot is malformed/);
  });

  it('detects a changing scan rather than reporting absence', () => {
    const storage = memoryStorage({ [reviewKey(OWNER_A)]: JSON.stringify([record(action('a', 'a'), OWNER_A)]) });
    const getItem = storage.getItem.bind(storage);
    let reads = 0;
    storage.getItem = (key: string) => {
      const value = getItem(key);
      reads += 1;
      if (reads === 1) storage.setItem(reviewKey(OWNER_A), '{changed}');
      return value;
    };
    expect(() => captureLegacyActionReviewForOwner(OWNER_A, storage)).toThrow(/changed during scan/);
  });
});

describe('device-only legacy ActionQueue recovery capture', () => {
  it('exports unknown/global raw with inspect-only-device scope and excludes known owners', () => {
    const rawU = JSON.stringify([record(action('u', 'u'), UNKNOWN)]);
    const rawA = JSON.stringify([record(action('a', 'a'), OWNER_A)]);
    const captured = captureLegacyActionReviewDeviceRecovery(memoryStorage({
      'nanoflow.action-queue': JSON.stringify([action('global', 'global')]),
      'nanoflow.dead-letter-queue': JSON.stringify([]),
      [reviewKey(UNKNOWN)]: rawU,
      [archiveKey(UNKNOWN)]: '{archive',
      [reviewKey(OWNER_A)]: rawA,
    }));

    expect(captured).toMatchObject({ scope: 'inspect-only-device', coverage: 'blocked', foreignEvidenceCount: 1 });
    expect(captured.snapshots.map(snapshot => snapshot.storageKey)).toEqual([
      'nanoflow.action-queue', 'nanoflow.dead-letter-queue', reviewKey(UNKNOWN), archiveKey(UNKNOWN),
    ]);
    expect(JSON.stringify(captured)).not.toContain(rawA);
    expect(JSON.stringify(captured)).not.toContain(OWNER_A);
    expect(() => assertLegacyActionReviewDeviceEnvelope(captured)).not.toThrow();
  });

  it('rejects a device envelope containing a known-owner raw', () => {
    const owner = ownerEnvelope();
    expect(() => assertLegacyActionReviewDeviceEnvelope({
      ...owner,
      scope: 'inspect-only-device',
      snapshots: owner.snapshots,
    })).toThrow(/foreign owner raw/);
  });
});

describe('owner-safe review merge', () => {
  it('retains all same-ID versions and is idempotent', () => {
    const oldRaw = JSON.stringify([record(action('same', 'old'), OWNER_A)]);
    const newRaw = JSON.stringify([record(action('same', 'new', 'op-new'), OWNER_A)]);
    const current = ownerEnvelope(oldRaw);
    const incoming = { ...ownerEnvelope(newRaw) };
    const merged = mergeLegacyActionReviewForOwner(current, incoming, OWNER_A);

    expect(merged.changed).toBe(true);
    const parsed = JSON.parse(merged.targetSnapshots[0].rawValue) as Array<{
      retainedVersions?: Array<{ action: { payload: { task: { content: string } } } }>;
    }>;
    expect(parsed[0].retainedVersions?.[0].action.payload.task.content).toBe('new');
    const again = mergeLegacyActionReviewForOwner(
      { ...current, snapshots: merged.targetSnapshots },
      incoming,
      OWNER_A,
    );
    expect(again.changed).toBe(false);
  });

  it('dedupes retained evidence after persisted JSON normalization', () => {
    const persistedAction = action('json-normalized', 'payload');
    (persistedAction.payload as unknown as { task: Record<string, unknown> }).task.value = -0;
    const persisted = JSON.parse(JSON.stringify(record(persistedAction, OWNER_A)));
    const incomingAction = action('json-normalized', 'payload');
    (incomingAction.payload as unknown as { task: Record<string, unknown> }).task.value = -0;

    const merged = mergeLegacyActionReviewItems([persisted], [record(incomingAction, OWNER_A)], OWNER_A);

    expect(merged).toHaveLength(1);
    expect(merged[0].retainedVersions).toBeUndefined();
  });

  it('rejects malformed nested retained versions instead of preserving corrupt evidence', () => {
    const base = record(action('same-id', 'base'), OWNER_A);
    const foreignVersion = { ...record(action('same-id', 'foreign'), OWNER_A), ownerUserId: OWNER_B };
    const raw = JSON.stringify([{ ...base, retainedVersions: [foreignVersion] }]);

    expect(() => assertLegacyActionReviewOwnerEnvelope(ownerEnvelope(raw), OWNER_A))
      .toThrow(/does not contain valid evidence/);
  });

  it('retains both sides for a concurrent same-ID conflict and never installs damaged raw', () => {
    const currentRaw = JSON.stringify([record(action('same', 'current'), OWNER_A)]);
    const incomingRaw = JSON.stringify([record(action('same', 'incoming', 'op-incoming'), OWNER_A)]);
    const merged = mergeLegacyActionReviewForOwner(ownerEnvelope(currentRaw), ownerEnvelope(incomingRaw), OWNER_A);
    expect(merged.preserved).toContainEqual({ storageKey: reviewKey(OWNER_A), rawValue: currentRaw, reason: 'conflict' });
    const damaged = mergeLegacyActionReviewForOwner(ownerEnvelope(currentRaw), {
      ...ownerEnvelope('{damaged'),
      coverage: 'blocked',
      snapshots: [{ ...ownerEnvelope('{damaged').snapshots[0], state: 'damaged' }],
    }, OWNER_A);
    expect(damaged.preserved).toContainEqual({ storageKey: reviewKey(OWNER_A), rawValue: '{damaged', reason: 'damaged' });
    expect(damaged.targetSnapshots.every(snapshot => snapshot.state !== 'damaged')).toBe(true);
  });

  it('keeps archive envelopes out of active review records', () => {
    const incoming = ownerEnvelope();
    incoming.snapshots = [{
      storageKey: archiveKey(OWNER_A), ownerUserId: OWNER_A, kind: 'archive',
      rawValue: JSON.stringify([{ storageKey: reviewKey(OWNER_A), rawValue: 'x', reason: 'conflict' }]),
      state: 'opaque',
    }];
    const empty = { ...ownerEnvelope(), verifiedAbsent: true, snapshots: [] };
    const merged = mergeLegacyActionReviewForOwner(empty, incoming, OWNER_A);
    expect(merged.targetSnapshots).toEqual([]);
    expect(merged.preserved).toContainEqual({ storageKey: archiveKey(OWNER_A), rawValue: incoming.snapshots[0].rawValue, reason: 'archive' });
  });

  it('appends retained versions linearly without replacing the first envelope', () => {
    const base = record(action('same', 'base'), OWNER_A);
    const versions = Array.from({ length: 40 }, (_, index) => record(action('same', `v${index}`, `op-${index}`), OWNER_A));
    const merged = mergeLegacyActionReviewItems([base], versions, OWNER_A);
    expect(merged).toHaveLength(1);
    expect(merged[0].retainedVersions).toHaveLength(40);
    expect(merged[0].action.payload).toEqual(base.action.payload);
  });
});

describe('owner archive rollback boundaries', () => {
  function fullStorage(initial: Record<string, string> = {}) {
    return memoryStorage(initial);
  }

  function ownerRestoreEnvelope(): LegacyActionReviewOwnerEnvelope {
    return ownerEnvelope();
  }

  it('is byte-identical and non-growing across 10 repeated rollbacks of the same marker', () => {
    const originalReview = JSON.stringify([record(action('a', 'original'), OWNER_A)]);
    const concurrentRaw = JSON.stringify([record(action('a', 'concurrent', 'op-concurrent'), OWNER_A)]);
    const ownerArchive = JSON.stringify([{ archive: 'owner archive bytes' }]);
    const storage = fullStorage({
      [reviewKey(OWNER_A)]: concurrentRaw,
      [archiveKey(OWNER_A)]: ownerArchive,
    });
    const envelope: LegacyActionReviewOwnerEnvelope = {
      ...ownerRestoreEnvelope(),
      snapshots: [
        {
          storageKey: reviewKey(OWNER_A), ownerUserId: OWNER_A, kind: 'review',
          rawValue: originalReview, state: 'parsed',
        },
        {
          storageKey: archiveKey(OWNER_A), ownerUserId: OWNER_A, kind: 'archive',
          rawValue: ownerArchive, state: 'opaque',
        },
      ],
    };

    const sizes: number[] = [];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      restoreExactLegacyActionReviewForOwner(envelope, OWNER_A, storage);
      sizes.push((storage.getItem(archiveKey(OWNER_A)) ?? '').length);
    }

    expect(new Set(sizes).size).toBe(1);
    expect(storage.getItem(reviewKey(OWNER_A))).toBe(originalReview);
    const archive = JSON.parse(storage.getItem(archiveKey(OWNER_A)) ?? '[]') as Array<Record<string, unknown>>;
    expect(archive).toContainEqual(expect.objectContaining({ rawValue: ownerArchive }));
    expect(archive).toContainEqual(expect.objectContaining({ rawValue: concurrentRaw }));
  });

  it('stays size-stable across 10 rollbacks after a concurrent archive replaces the sink', () => {
    const ownerReview = JSON.stringify([record(action('a', 'original'), OWNER_A)]);
    const preImageArchive = JSON.stringify([{ archive: 'preimage bytes' }]);
    const secondConcurrent = JSON.stringify([{
      storageKey: reviewKey(OWNER_A), rawValue: 'second concurrent', reason: 'conflict',
    }]);
    const storage = fullStorage({
      [reviewKey(OWNER_A)]: ownerReview,
      [archiveKey(OWNER_A)]: preImageArchive,
    });
    const envelope: LegacyActionReviewOwnerEnvelope = {
      ...ownerRestoreEnvelope(),
      snapshots: [
        {
          storageKey: reviewKey(OWNER_A), ownerUserId: OWNER_A, kind: 'review',
          rawValue: ownerReview, state: 'parsed',
        },
        {
          storageKey: archiveKey(OWNER_A), ownerUserId: OWNER_A, kind: 'archive',
          rawValue: preImageArchive, state: 'opaque',
        },
      ],
    };

    restoreExactLegacyActionReviewForOwner(envelope, OWNER_A, storage);
    // A concurrent writer replaces the entire sink; bytes it overwrote before our read were never
    // in our custody, so only the observed replacement must be preserved.
    storage.setItem(archiveKey(OWNER_A), secondConcurrent);

    const sizes: number[] = [];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      restoreExactLegacyActionReviewForOwner(envelope, OWNER_A, storage);
      sizes.push((storage.getItem(archiveKey(OWNER_A)) ?? '').length);
    }

    expect(new Set(sizes).size).toBe(1);
    const archive = JSON.parse(storage.getItem(archiveKey(OWNER_A)) ?? '[]') as Array<Record<string, unknown>>;
    expect(archive).toContainEqual(expect.objectContaining({ rawValue: preImageArchive }));
    expect(archive).toContainEqual(expect.objectContaining({ rawValue: 'second concurrent' }));
  });

  it('fails closed on a malformed archive before deleting or rewriting review keys', () => {
    const reviewRawValue = JSON.stringify([record(action('a', 'keep-me'), OWNER_A)]);
    const storage = fullStorage({
      [reviewKey(OWNER_A)]: reviewRawValue,
      [archiveKey(OWNER_A)]: '{not-json',
    });
    const envelope = ownerRestoreEnvelope();
    const removeItem = storage.removeItem;
    const setItem = storage.setItem;
    let removed = 0;
    let wrote = 0;
    storage.removeItem = (key: string) => { removed += 1; removeItem(key); };
    storage.setItem = (key: string, value: string) => { wrote += 1; setItem(key, value); };

    expect(() => restoreExactLegacyActionReviewForOwner(envelope, OWNER_A, storage))
      .toThrow(/archive/);
    expect(removed).toBe(0);
    expect(wrote).toBe(0);
    expect(storage.getItem(reviewKey(OWNER_A))).toBe(reviewRawValue);
    expect(storage.getItem(archiveKey(OWNER_A))).toBe('{not-json');
  });

  it('does not flatten a stored preserve sink into itself when replayed', () => {
    const ownerArchive = JSON.stringify([{ archive: 'owner archive bytes' }]);
    const storage = fullStorage({ [archiveKey(OWNER_A)]: ownerArchive });
    const envelope: LegacyActionReviewOwnerEnvelope = {
      ...ownerRestoreEnvelope(),
      snapshots: [{ ...ownerRestoreEnvelope().snapshots[0], rawValue: JSON.stringify([record(action('a', 'x'), OWNER_A)]) }],
    };

    for (let attempt = 0; attempt < 10; attempt += 1) {
      restoreExactLegacyActionReviewForOwner(envelope, OWNER_A, storage);
    }
    const archive = JSON.parse(storage.getItem(archiveKey(OWNER_A)) ?? '[]') as Array<Record<string, unknown>>;
    expect(archive.filter(item => item['storageKey'] === archiveKey(OWNER_A))).toHaveLength(1);
  });

  it('never reports success when the archive read-back differs after write', () => {
    const storage = fullStorage();
    const setItem = storage.setItem;
    storage.setItem = (key: string, value: string) => {
      setItem(key, value);
      if (key === archiveKey(OWNER_A)) setItem(key, '[]');
    };
    const result: LegacyActionReviewRestoreResult = {
      changed: true,
      targetSnapshots: [],
      preserved: [{ storageKey: reviewKey(OWNER_A), rawValue: 'raw', reason: 'conflict' }],
    };

    expect(() => applyLegacyActionReviewForOwner(result, OWNER_A, storage))
      .toThrow(/read-back failed/);
  });

  it('propagates a quota failure instead of silently dropping preserved evidence', () => {
    const storage = fullStorage();
    storage.setItem = () => { throw new Error('QuotaExceededError'); };
    const result: LegacyActionReviewRestoreResult = {
      changed: true,
      targetSnapshots: [],
      preserved: [{ storageKey: reviewKey(OWNER_A), rawValue: 'raw', reason: 'conflict' }],
    };

    expect(() => applyLegacyActionReviewForOwner(result, OWNER_A, storage))
      .toThrow(/QuotaExceededError/);
  });
});

describe('legacy review cross-review regressions', () => {
  it('preserves raw pipe-delimited archive triples through the JSON-tuple signature', () => {
    const first = { storageKey: reviewKey(OWNER_A) + '|b', rawValue: 'c', reason: 'archive' as const };
    const second = { storageKey: reviewKey(OWNER_A), rawValue: 'b|c', reason: 'archive' as const };
    const storage = memoryStorage({ [archiveKey(OWNER_A)]: JSON.stringify([first]) });
    restoreExactLegacyActionReviewForOwner(archiveEnvelope(JSON.stringify([second])), OWNER_A, storage);
    const archived = JSON.parse(storage.getItem(archiveKey(OWNER_A)) ?? '[]') as typeof first[];
    expect(archived).toHaveLength(2);
    expect(archived).toContainEqual(first);
    expect(archived).toContainEqual(second);
  });

  it('merges incoming retained versions when the base exists and stays byte-stable across 10 repeats', () => {
    const base = record(action('c3', 'base'), OWNER_A);
    const version = record(action('c3', 'incoming-version', 'op-incoming'), OWNER_A);
    const current = ownerEnvelope(JSON.stringify([base]));
    const incoming = ownerEnvelope(JSON.stringify([{ ...base, retainedVersions: [version] }]));

    const first = mergeLegacyActionReviewForOwner(current, incoming, OWNER_A);
    expect(first.changed).toBe(true);
    const merged = JSON.parse(first.targetSnapshots[0].rawValue) as Array<Record<string, unknown>>;
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ action: base.action, retainedVersions: [version] });
    expect(merged[0]).not.toHaveProperty('retainedVersions.0.retainedVersions');

    let stable = first;
    const sizes = new Set<number>();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      stable = mergeLegacyActionReviewForOwner(
        { ...current, snapshots: stable.targetSnapshots }, incoming, OWNER_A,
      );
      expect(stable.changed).toBe(false);
      sizes.add(stable.targetSnapshots[0].rawValue.length);
    }
    expect(sizes.size).toBe(1);
  });

  it('flattens nested retained evidence iteratively without copying the base container into itself', () => {
    const base = record(action('deep', 'base'), OWNER_A);
    const inner = { ...record(action('deep', 'inner', 'op-inner'), OWNER_A), retainedVersions: [record(action('deep', 'leaf', 'op-leaf'), OWNER_A)] };
    const merged = mergeLegacyActionReviewItems(
      [base] as never,
      [{ ...base, retainedVersions: [inner] }] as never,
      OWNER_A,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].retainedVersions?.map(item => item.action.operationId)).toEqual(['op-inner', 'op-leaf']);
    expect(merged[0].retainedVersions?.every(item => !('retainedVersions' in item))).toBe(true);
  });

  it('fails closed on a malformed later detached target before writing an earlier parsed target', () => {
    const firstRaw = JSON.stringify([record(action('first', 'first'), OWNER_A)]);
    const secondRaw = JSON.stringify([record(action('second', 'second'), OWNER_A)]);
    const result: LegacyActionReviewRestoreResult = {
      changed: true,
      targetSnapshots: [
        { storageKey: reviewKey(OWNER_A), ownerUserId: OWNER_A, kind: 'review', rawValue: firstRaw, state: 'parsed' },
        { storageKey: reviewKey(OWNER_A), ownerUserId: OWNER_A, kind: 'review', rawValue: secondRaw, state: 'damaged' },
      ],
      preserved: [],
    };
    const storage = memoryStorage({ [reviewKey(OWNER_A)]: '{current-first}' });
    expect(() => applyLegacyActionReviewForOwner(result, OWNER_A, storage)).toThrow(/damaged review raw/);
    expect(storage.getItem(reviewKey(OWNER_A))).toBe('{current-first}');
    expect(storage.getItem(reviewKey(OWNER_A))).toBe('{current-first}');
    expect(storage.getItem(archiveKey(OWNER_A))).toBeNull();
  });

  it('optimizes only membership lookup and still detects a changing scan', () => {
    const storage = memoryStorage({ [reviewKey(OWNER_A)]: JSON.stringify([record(action('changing', 'raw'), OWNER_A)]) });
    const getItem = storage.getItem.bind(storage);
    let reads = 0;
    storage.getItem = (key: string) => {
      const value = getItem(key);
      reads += 1;
      if (reads === 1) storage.setItem(reviewKey(OWNER_A), '{changed}');
      return value;
    };
    expect(() => captureLegacyActionReviewForOwner(OWNER_A, storage)).toThrow(/changed during scan/);
  });

  it('preserves historical nested retained raw for damaged capture while merge output stays flat', () => {
    const base = record(action('nested-capture', 'base'), OWNER_A);
    const child = {
      ...record(action('nested-capture', 'child', 'op-child'), OWNER_A),
      retainedVersions: [record(action('nested-capture', 'leaf', 'op-leaf'), OWNER_A)],
    };
    const nestedRaw = JSON.stringify([{ ...base, retainedVersions: [child] }]);
    const merged = mergeLegacyActionReviewForOwner(ownerEnvelope(nestedRaw), ownerEnvelope(nestedRaw), OWNER_A);
    expect(merged.changed).toBe(true);
    const persisted = JSON.parse(merged.targetSnapshots[0].rawValue) as Array<{ retainedVersions?: unknown[] }>;
    expect(persisted[0].retainedVersions).toHaveLength(2);
    expect(persisted[0]).not.toHaveProperty('retainedVersions.0.retainedVersions');
  });

  it('bounds hostile nested retained depth and keeps damaged raw exportable', () => {
    const root = record(action('bounded', 'root'), OWNER_A) as Record<string, unknown>;
    let cursor = root;
    for (let depth = 0; depth < 101; depth += 1) {
      const child = record(action('bounded', `v${depth}`, `op-${depth}`), OWNER_A) as Record<string, unknown>;
      cursor['retainedVersions'] = [child];
      cursor = child;
    }
    const hostileRaw = JSON.stringify([root]);
    const capture = captureLegacyActionReviewForOwner(OWNER_A, memoryStorage({ [reviewKey(OWNER_A)]: hostileRaw }));
    expect(capture.snapshots[0]).toMatchObject({ rawValue: hostileRaw, state: 'damaged' });
    expect(capture.coverage).toBe('blocked');
    expect(() => assertLegacyActionReviewOwnerEnvelope(capture, OWNER_A)).not.toThrow();
    expect(() => mergeLegacyActionReviewForOwner(ownerEnvelope(hostileRaw), ownerEnvelope(hostileRaw), OWNER_A))
      .toThrow(/does not contain valid evidence/);
  });});
