import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RETRY_QUEUE_DUAL_SOURCE_RAW_LIMITS,
  type RetryQueueDualSourceRawSnapshot,
} from './data-safety-indexeddb-retry-queue-local-state';
import {
  assertOwnerFence,
  buildRetryQueueDualSourceHoldBundle,
  captureRetryQueueDualSourceHoldBundle,
  createRetryQueueDualSourceHoldOwnerFence,
  decodeRetryQueueDualSourceHoldBundle,
  RetryQueueDualSourceHoldError,
  RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_MAX_TEXT_BYTES,
  serializeRetryQueueDualSourceHoldBundle,
  summarizeRetryQueueDualSourceHoldBundle,
  type RetryQueueDualSourceHoldOwnerFence,
  type RetryQueueDualSourceHoldOwnerFenceIdentity,
} from './retry-queue-dual-source-hold-bundle';

const OWNER = 'owner-a';
const SHARED_ID = '11111111-1111-4111-8111-111111111111';
const SHARED_OPERATION_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';
const UNIQUE_ID = '44444444-4444-4444-8444-444444444444';
const UNIQUE_OPERATION_ID = '55555555-5555-4555-8555-555555555555';
const PROJECT_ID = '66666666-6666-4666-8666-666666666666';
const CLIENT_ID = '77777777-7777-4777-8777-777777777777';
const CAPTURED_AT = '2026-12-16T08:00:00.000Z';

interface SyntheticItem extends Record<string, unknown> {
  id: string;
  operationId: string;
  sourceUserId: string;
  type: string;
  operation: string;
  data: Record<string, unknown>;
  retryCount: number;
  createdAt: number;
  actionQueueSupersessions?: unknown[];
}

function sharedItem(): SyntheticItem {
  return {
    id: SHARED_ID,
    operationId: SHARED_OPERATION_ID,
    sourceUserId: OWNER,
    type: 'task',
    operation: 'upsert',
    data: { id: TASK_ID, title: 'synthetic task', accessToken: 'synthetic-token-value' },
    retryCount: 0,
    createdAt: 100,
  };
}

function rawSources() {
  const indexedDbShared: SyntheticItem = {
    ...sharedItem(),
    actionQueueSupersessions: Array.from({ length: 5 }, (_, index) => ({
      token: `synthetic-supersession-${index}`,
      actionId: `synthetic-action-${index}`,
    })),
  };
  const indexedDbOnly: SyntheticItem = {
    id: UNIQUE_ID,
    operationId: UNIQUE_OPERATION_ID,
    sourceUserId: OWNER,
    type: 'project',
    operation: 'upsert',
    data: { id: PROJECT_ID, name: 'synthetic project' },
    retryCount: 0,
    createdAt: 1,
  };
  const localStorageShared = sharedItem();
  const localStorageRawValue = JSON.stringify({
    version: 1,
    items: [localStorageShared],
    savedAt: 1_000_000_001,
  });
  const snapshot: RetryQueueDualSourceRawSnapshot = {
    schemaVersion: 1,
    indexedDb: { status: 'captured', rows: [indexedDbShared, indexedDbOnly] },
    localStorage: { status: 'captured', rawValue: localStorageRawValue },
  };
  return {
    snapshot,
    indexedDbRows: [indexedDbShared, indexedDbOnly],
    localStorageRows: [localStorageShared],
    localStorageRawValue,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RetryQueue dual-source hold bundle', () => {
  it('preserves owner rows and all five supersessions without choosing a timestamp winner', async () => {
    const { snapshot, indexedDbRows, localStorageRows } = rawSources();
    const first = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot,
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    });
    const second = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot,
      clientId: crypto.randomUUID(),
      capturedAt: '2026-12-16T08:01:00.000Z',
    });

    expect(first.contentDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(second.contentDigest).toBe(first.contentDigest);
    expect(first.bundleDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(second.bundleDigest).not.toBe(first.bundleDigest);
    expect(first.restorableTo).toBe('hold-only');
    expect(first.selection).toBe('none');
    expect(first.coverage).toEqual({
      complete: true,
      ownerScopedPayloadsOnly: true,
      bothSourcesCaptured: true,
      indexedDbStatus: 'captured',
      localStorageStatus: 'captured',
      quarantinedForeignItemCount: 0,
      quarantinedUnknownOwnerItemCount: 0,
    });

    const decoded = await decodeRetryQueueDualSourceHoldBundle(
      serializeRetryQueueDualSourceHoldBundle(first),
    );
    expect(decoded.sources.indexedDbRows).toEqual(indexedDbRows);
    expect(decoded.sources.localStorageRows).toEqual(localStorageRows);
    expect((decoded.sources.indexedDbRows[0] as SyntheticItem).actionQueueSupersessions).toHaveLength(5);
    expect(decoded.sources.indexedDbRows).toHaveLength(2);

    const summary = await summarizeRetryQueueDualSourceHoldBundle(first);
    expect(summary).toEqual({
      ownerUserId: OWNER,
      contentDigest: first.contentDigest,
      bundleDigest: first.bundleDigest,
      restorableTo: 'hold-only',
      state: 'held',
      complete: true,
      bothSourcesCaptured: true,
      indexedDbItemCount: 2,
      localStorageItemCount: 1,
      sharedQueueIdCount: 1,
      sharedSameOperationIdCount: 1,
      sharedDifferentOperationIdCount: 0,
      sharedChangedTopLevelKeys: ['actionQueueSupersessions'],
      indexedDbOnlyQueueIdCount: 1,
      localStorageOnlyQueueIdCount: 0,
      quarantinedForeignItemCount: 0,
      quarantinedUnknownOwnerItemCount: 0,
    });
    expect(JSON.stringify(summary)).not.toContain('synthetic-token-value');
  });

  it('keeps foreign and unknown-owner payloads out of the owner-private package', async () => {
    const { snapshot } = rawSources();
    const foreign = {
      ...sharedItem(),
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      sourceUserId: 'foreign-owner',
      data: { id: crypto.randomUUID(), secret: 'FOREIGN_PAYLOAD_SENTINEL' },
    };
    const unknown = {
      ...sharedItem(),
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      sourceUserId: '',
      data: { id: crypto.randomUUID(), secret: 'UNKNOWN_PAYLOAD_SENTINEL' },
    };
    const extended: RetryQueueDualSourceRawSnapshot = {
      schemaVersion: 1,
      indexedDb: { status: 'captured', rows: [...snapshot.indexedDb.rows!, foreign] },
      localStorage: {
        status: 'captured',
        rawValue: JSON.stringify({
          version: 1,
          items: [...(JSON.parse(snapshot.localStorage.rawValue!) as { items: unknown[] }).items, unknown],
          savedAt: 1,
        }),
      },
    };
    const before = JSON.stringify(extended);
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: extended,
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    });
    const serialized = serializeRetryQueueDualSourceHoldBundle(bundle);
    const decoded = await decodeRetryQueueDualSourceHoldBundle(serialized);

    expect(JSON.stringify(extended)).toBe(before);
    expect(serialized).not.toContain('FOREIGN_PAYLOAD_SENTINEL');
    expect(serialized).not.toContain('UNKNOWN_PAYLOAD_SENTINEL');
    expect(serialized).not.toContain('foreign-owner');
    expect(decoded.sources.indexedDbRows).toHaveLength(2);
    expect(decoded.sources.localStorageRows).toHaveLength(1);
    expect(decoded.summary).toMatchObject({
      quarantinedForeignItemCount: 1,
      quarantinedUnknownOwnerItemCount: 1,
    });
    expect(decoded.summary.indexedDbItemCount).toBe(2);
    expect(decoded.summary.localStorageItemCount).toBe(1);
  });

  it('requires an immutable explicit owner-fence identity and checks it before and after reads', async () => {
    const { snapshot } = rawSources();
    let calls = 0;
    const seen: RetryQueueDualSourceHoldOwnerFenceIdentity[] = [];
    const fence = createRetryQueueDualSourceHoldOwnerFence({
      ownerUserId: OWNER,
      authIdentityFence: 'auth-fence-a',
      epoch: 7,
      verify: captured => {
        calls += 1;
        seen.push(captured);
        return calls === 1;
      },
    });
    expect(Object.isFrozen(fence)).toBe(true);
    await expect(captureRetryQueueDualSourceHoldBundle(fence, {
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
      readSnapshot: async () => snapshot,
    })).rejects.toMatchObject({ code: 'owner-fence-changed' });
    expect(calls).toBe(2);
    expect(seen[0]).toEqual({ ownerUserId: OWNER, authIdentityFence: 'auth-fence-a', epoch: 7 });
    expect(Object.isFrozen(seen[0])).toBe(true);

    const mutableFence = {
      ownerUserId: OWNER,
      authIdentityFence: 'auth-fence-a',
      epoch: 7,
      verify: () => true,
    } as RetryQueueDualSourceHoldOwnerFence;
    expect(() => assertOwnerFence(mutableFence)).toThrowError(RetryQueueDualSourceHoldError);
  });

  it('covers envelope metadata and source bytes with separate digests and bounded decoding', async () => {
    const { snapshot } = rawSources();
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot,
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    });
    const parsed = JSON.parse(serializeRetryQueueDualSourceHoldBundle(bundle)) as Record<string, unknown>;
    parsed['capturedAt'] = '2026-12-16T08:05:00.000Z';
    await expect(decodeRetryQueueDualSourceHoldBundle(JSON.stringify(parsed)))
      .rejects.toMatchObject({ code: 'digest-mismatch' });

    const parsedSource = JSON.parse(serializeRetryQueueDualSourceHoldBundle(bundle)) as {
      sources: { indexedDb: { rawJson: string } };
    };
    parsedSource.sources.indexedDb.rawJson = parsedSource.sources.indexedDb.rawJson
      .replace('synthetic task', 'tamperd task');
    await expect(decodeRetryQueueDualSourceHoldBundle(JSON.stringify(parsedSource)))
      .rejects.toMatchObject({ code: 'digest-mismatch' });

    await expect(decodeRetryQueueDualSourceHoldBundle(
      ' '.repeat(RETRY_QUEUE_DUAL_SOURCE_HOLD_BUNDLE_MAX_TEXT_BYTES + 1),
    )).rejects.toMatchObject({ code: 'bundle-too-large' });

    const cyclic: Record<string, unknown> = { id: crypto.randomUUID(), sourceUserId: OWNER };
    cyclic['self'] = cyclic;
    await expect(buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: {
        schemaVersion: 1,
        indexedDb: { status: 'captured', rows: [cyclic] },
        localStorage: { status: 'missing', rawValue: null },
      },
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    })).rejects.toMatchObject({ code: 'unsupported-source-value' });
  });

  it('round-trips strict non-JSON values including BigInt and undefined', async () => {
    const big = 9007199254740993123456789n;
    const row = {
      ...sharedItem(),
      big,
      when: new Date('2026-12-16T00:00:00.000Z'),
      optional: undefined,
    };
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: {
        schemaVersion: 1,
        indexedDb: { status: 'captured', rows: [row] },
        localStorage: { status: 'missing', rawValue: null },
      },
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    });
    const decoded = await decodeRetryQueueDualSourceHoldBundle(bundle);
    expect(decoded.sources.indexedDbRows[0]).toEqual(row);
  });

  it('round-trips Map and Set values through the bounded tagged codec', async () => {
    const row = {
      ...sharedItem(),
      raw: new Map<unknown, unknown>([
        ['nested', new Set([1, new Map([['inner', { value: undefined }]])])],
      ]),
    };
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: {
        schemaVersion: 1,
        indexedDb: { status: 'captured', rows: [row] },
        localStorage: { status: 'missing', rawValue: null },
      },
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    });

    const decoded = await decodeRetryQueueDualSourceHoldBundle(bundle);
    expect(decoded.sources.indexedDbRows[0]).toEqual(row);
  });

  it('rejects shared references through the tagged codec instead of guessing', async () => {
    const shared = { value: 'shared' };
    const row = {
      ...sharedItem(),
      left: shared,
      right: shared,
    };
    await expect(buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: {
        schemaVersion: 1,
        indexedDb: { status: 'captured', rows: [row] },
        localStorage: { status: 'missing', rawValue: null },
      },
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    })).rejects.toMatchObject({ code: 'unsupported-source-value' });
  });

  it('counts BigInt decimal bytes against the bounded string budget', async () => {
    const sharedBigInt = BigInt('9'.repeat(900));
    const row = {
      ...sharedItem(),
      values: new Array(5_000).fill(sharedBigInt),
    };
    await expect(buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: {
        schemaVersion: 1,
        indexedDb: { status: 'captured', rows: [row] },
        localStorage: { status: 'missing', rawValue: null },
      },
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    })).rejects.toMatchObject({ code: 'source-too-large' });
  });

  it('checks the localStorage byte limit before parsing raw JSON', async () => {
    const rawValue = ' '.repeat(RETRY_QUEUE_DUAL_SOURCE_RAW_LIMITS.maxSourceBytes + 1);
    await expect(buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: {
        schemaVersion: 1,
        indexedDb: { status: 'missing', rows: [] },
        localStorage: { status: 'captured', rawValue },
      },
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    })).rejects.toMatchObject({ code: 'source-too-large' });
  });

  it('rejects non-canonical encoded rows even when source digests are self-consistent', async () => {
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest')
      .mockResolvedValue(new Uint8Array(32).fill(7).buffer);
    try {
      const row = {
        ...sharedItem(),
        negativeZero: -0,
        big: 1n,
        when: new Date(0),
      };
      const bundle = await buildRetryQueueDualSourceHoldBundle({
        ownerUserId: OWNER,
        snapshot: {
          schemaVersion: 1,
          indexedDb: { status: 'captured', rows: [row] },
          localStorage: { status: 'missing', rawValue: null },
        },
        clientId: CLIENT_ID,
        capturedAt: CAPTURED_AT,
      });
      const canonical = bundle.sources.indexedDb.rawJson;
      const nonCanonicalRows = [
        canonical.replace('[[', '[ ['),
        canonical.replace('["negative-zero"]', '["number",-0]'),
        canonical.replace('["bigint","1"]', '["bigint","01"]'),
        canonical.replace('["bigint","1"]', '["bigint","-0"]'),
        canonical.replace('["date",0]', '["date",-0]'),
      ];
      for (const rawJson of nonCanonicalRows) {
        expect(rawJson).not.toBe(canonical);
        const altered = structuredClone(bundle);
        altered.sources.indexedDb.rawJson = rawJson;
        await expect(decodeRetryQueueDualSourceHoldBundle(altered))
          .rejects.toMatchObject({ code: 'non-canonical-bundle' });
      }
    } finally {
      digest.mockRestore();
    }
  });

  it('preserves an own __proto__ data key without prototype pollution', async () => {
    const nested: Record<string, unknown> = {};
    Object.defineProperty(nested, '__proto__', {
      value: { polluted: true }, enumerable: true, configurable: true, writable: true,
    });
    const row = { ...sharedItem(), nested };
    const bundle = await buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: {
        schemaVersion: 1,
        indexedDb: { status: 'captured', rows: [row] },
        localStorage: { status: 'missing', rawValue: null },
      },
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    });
    const decoded = await decodeRetryQueueDualSourceHoldBundle(bundle);
    const decodedNested = (decoded.sources.indexedDbRows[0] as Record<string, unknown>)['nested'] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(decodedNested, '__proto__')).toBe(true);
    expect(decodedNested['__proto__']).toEqual({ polluted: true });
    expect(Object.getPrototypeOf(decodedNested)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('rejects accessor properties without invoking getters', async () => {
    let getterCalls = 0;
    const row: Record<string, unknown> = { ...sharedItem() };
    Object.defineProperty(row, 'extra', {
      enumerable: true,
      configurable: true,
      get: () => {
        getterCalls += 1;
        return 'never-read';
      },
    });
    await expect(buildRetryQueueDualSourceHoldBundle({
      ownerUserId: OWNER,
      snapshot: {
        schemaVersion: 1,
        indexedDb: { status: 'captured', rows: [row] },
        localStorage: { status: 'missing', rawValue: null },
      },
      clientId: CLIENT_ID,
      capturedAt: CAPTURED_AT,
    })).rejects.toMatchObject({ code: 'unsupported-source-value' });
    expect(getterCalls).toBe(0);
  });

  it('rejects duplicate object keys during strict decoding', async () => {
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest')
      .mockResolvedValue(new Uint8Array(32).fill(9).buffer);
    try {
      const base = await buildRetryQueueDualSourceHoldBundle({
        ownerUserId: OWNER,
        snapshot: {
          schemaVersion: 1,
          indexedDb: { status: 'captured', rows: [sharedItem()] },
          localStorage: { status: 'missing', rawValue: null },
        },
        clientId: CLIENT_ID,
        capturedAt: CAPTURED_AT,
      });
      const duplicateRawJson = JSON.stringify([
        ['object', [
          ['id', ['string', SHARED_ID]],
          ['sourceUserId', ['string', OWNER]],
          ['id', ['string', UNIQUE_ID]],
        ]],
      ]);
      const duplicateBundle = structuredClone(base);
      duplicateBundle.sources.indexedDb.rawJson = duplicateRawJson;
      duplicateBundle.sources.indexedDb.itemCount = 1;
      await expect(decodeRetryQueueDualSourceHoldBundle(duplicateBundle))
        .rejects.toMatchObject({ code: 'invalid-bundle' });
    } finally {
      digest.mockRestore();
    }
  });
});
