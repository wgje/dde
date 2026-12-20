import { webcrypto } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  CANONICAL_VALUE_BUDGET,
  CanonicalValueError,
  buildActionQueuePayloadSignature,
  canonicalizePersistedValue,
  canonicalizeValueWithBudget,
  digestPersistedActions,
  haveExactPersistedActions,
  hasExactActionIdentity,
} from './action-queue-identity.helpers';
import type { QueuedAction } from './action-queue.types';

/** Arbitrary persisted payloads are the point of this spec, so the fixture is not payload-typed. */
function createAction(overrides: Record<string, unknown> = {}): QueuedAction {
  return {
    id: 'action-identity-1',
    operationId: 'operation-identity-1',
    type: 'update',
    entityType: 'task',
    entityId: 'task-identity-1',
    payload: {},
    timestamp: 1,
    retryCount: 0,
    ...overrides,
  } as unknown as QueuedAction;
}

describe('canonicalizePersistedValue persisted preimage encoding', () => {
  beforeAll(() => {
    if (!globalThis.crypto?.subtle) {
      Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
    }
  });

  it('keeps the existing byte encoding for JSON-compatible values and Dates', () => {
    expect(canonicalizePersistedValue({
      b: [1, { c: 'x' }],
      a: new Date('2026-12-15T00:00:00.000Z'),
      z: undefined,
    })).toBe(
      'object:{"a":date:2026-12-15T00:00:00.000Z,'
      + '"b":array:[number:1,object:{"c":string:"x"}],"z":undefined}',
    );
    expect(canonicalizePersistedValue(-0)).toBe('number:-0');
    expect(canonicalizePersistedValue([])).toBe('array:[]');
    expect(canonicalizePersistedValue({ nested: { a: true, b: null } }))
      .toBe('object:{"nested":object:{"a":boolean:true,"b":null}}');
  });

  it('fails closed for Map, Set and class instances instead of encoding them as an empty object', () => {
    class EmptyMarker {
      describe(): string { return 'marker'; }
    }
    class ValueMarker {
      readonly label = 'marker';
    }
    expect(canonicalizePersistedValue({})).toBe('object:{}');
    expect(() => canonicalizePersistedValue(new Map([['a', 1]]))).toThrow(TypeError);
    expect(() => canonicalizePersistedValue(new Set([1, 2]))).toThrow(TypeError);
    expect(() => canonicalizePersistedValue(new EmptyMarker())).toThrow(TypeError);
    expect(() => canonicalizePersistedValue(new ValueMarker())).toThrow(TypeError);
  });

  it('fails closed for sparse arrays instead of collapsing holes', () => {
    const sparse = new Array<number>(3);
    sparse[1] = 2;
    expect(canonicalizePersistedValue([1, 2, 3])).toBe('array:[number:1,number:2,number:3]');
    expect(() => canonicalizePersistedValue(sparse)).toThrow(TypeError);
  });

  it('fails closed for accessor properties without invoking the getter', () => {
    let reads = 0;
    const value: Record<string, unknown> = {};
    Object.defineProperty(value, 'a', {
      enumerable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    expect(() => canonicalizePersistedValue(value)).toThrow(TypeError);
    expect(reads).toBe(0);
  });

  it('fails closed for symbol-keyed properties instead of silently dropping them', () => {
    expect(() => canonicalizePersistedValue({ a: 1, [Symbol('hidden')]: 2 })).toThrow(TypeError);
    const array: unknown[] = [1];
    (array as unknown as Record<PropertyKey, unknown>)[Symbol('hidden')] = 2;
    expect(() => canonicalizePersistedValue(array)).toThrow(TypeError);
  });

  it('keeps action digests stable for JSON-compatible payloads and rejects unprovable ones', async () => {
    const plain = createAction({ payload: { a: 1, b: [true, null] } });
    const reordered = createAction({ payload: { b: [true, null], a: 1 } });
    const digest = await digestPersistedActions([plain]);
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    await expect(digestPersistedActions([reordered])).resolves.toBe(digest);
    expect(hasExactActionIdentity(plain, reordered)).toBe(true);

    const unprovable = createAction({ payload: new Map([['a', 1]]) as unknown as Record<string, unknown> });
    await expect(digestPersistedActions([unprovable])).rejects.toThrow(TypeError);
    expect(() => haveExactPersistedActions([unprovable], [unprovable])).toThrow(TypeError);
    expect(() => canonicalizePersistedValue({ nested: { inner: new Set([1]) } })).toThrow(TypeError);
  });
});
describe('buildActionQueuePayloadSignature identity payloads', () => {
  it('keeps byte-identical signatures for legal JSON payloads', () => {
    expect(buildActionQueuePayloadSignature({ b: [1, 'x', true, null], a: { d: undefined, c: 2 } }))
      .toBe('{"a":{"c":2},"b":[1,"x",true,null]}');
    expect(buildActionQueuePayloadSignature([undefined, 1])).toBe('[null,1]');
    expect(buildActionQueuePayloadSignature(undefined)).toBe('undefined');
    expect(buildActionQueuePayloadSignature(-0)).toBe('0');
  });

  it('no longer calls Map, Set or class payloads an exact identity match', () => {
    class PayloadMarker {
      readonly label = 'marker';
    }
    const empty = createAction({ payload: {} });
    const mapPayload = createAction({ payload: new Map([['a', 1]]) });
    expect(buildActionQueuePayloadSignature({})).toBe('{}');
    expect(() => hasExactActionIdentity(empty, mapPayload)).toThrow(CanonicalValueError);
    expect(() => buildActionQueuePayloadSignature(new Set([1]))).toThrow(CanonicalValueError);
    expect(() => buildActionQueuePayloadSignature(new PayloadMarker())).toThrow(CanonicalValueError);
    expect(() => buildActionQueuePayloadSignature({ when: new Date() })).toThrow(CanonicalValueError);
  });

  it('keeps the rejected value intact and reports a diagnosable rejection', () => {
    const nested = new Map([['a', 1]]);
    let rejection: CanonicalValueError | null = null;
    try {
      buildActionQueuePayloadSignature({ nested });
    } catch (error) {
      if (error instanceof CanonicalValueError) rejection = error;
    }
    expect(rejection?.rejection).toBe('unsupported-object');
    expect(rejection?.detail.label).toBe('nested');
    expect(rejection?.detail.depth).toBe(1);
    // The original evidence is untouched: no JSON transcoding ran over it.
    expect([...nested.entries()]).toEqual([['a', 1]]);
  });

  it('fails fast on over-deep values instead of exhausting the call stack', () => {
    let deep: unknown = 0;
    for (let index = 0; index < 20_000; index += 1) deep = [deep];
    let rejection: CanonicalValueError | null = null;
    try {
      canonicalizePersistedValue(deep);
    } catch (error) {
      if (error instanceof CanonicalValueError) rejection = error;
    }
    expect(rejection?.rejection).toBe('depth-budget');
    expect(rejection?.detail.depth).toBe(CANONICAL_VALUE_BUDGET.maxDepth + 1);
    expect(() => buildActionQueuePayloadSignature(deep)).toThrow(CanonicalValueError);
  });

  it('fails fast on oversized values without lowering the export ceiling', () => {
    expect(CANONICAL_VALUE_BUDGET.maxBytes).toBe(64 * 1024 * 1024);
    expect(CANONICAL_VALUE_BUDGET.maxDepth).toBeGreaterThanOrEqual(2 * 100);
    const oversized = 'a'.repeat(CANONICAL_VALUE_BUDGET.maxBytes);
    let rejection: CanonicalValueError | null = null;
    try {
      canonicalizePersistedValue(oversized);
    } catch (error) {
      if (error instanceof CanonicalValueError) rejection = error;
    }
    expect(rejection?.rejection).toBe('byte-budget');
  });

  it('enforces node and byte budgets through the injectable core', () => {
    const wide = new Array<number>(10).fill(1);
    expect(() => canonicalizeValueWithBudget(
      wide, 'json', { maxDepth: 4, maxNodes: 5, maxBytes: 1024 },
    )).toThrow(CanonicalValueError);
    expect(() => canonicalizeValueWithBudget(
      { long: 'abcdef' }, 'persisted', { maxDepth: 4, maxNodes: 100, maxBytes: 8 },
    )).toThrow(CanonicalValueError);
    expect(canonicalizeValueWithBudget({ a: [1, 2] }, 'json', CANONICAL_VALUE_BUDGET))
      .toBe('{"a":[1,2]}');
  });
});
describe('canonical encoding parity with the pre-existing implementation', () => {
  function legacyCanonicalizeJson(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => legacyCanonicalizeJson(item));
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    return Object.keys(record).sort().reduce<Record<string, unknown>>((result, key) => {
      if (record[key] !== undefined) result[key] = legacyCanonicalizeJson(record[key]);
      return result;
    }, {});
  }

  function legacyJsonSignature(value: unknown): string {
    return JSON.stringify(legacyCanonicalizeJson(value)) ?? 'undefined';
  }

  function legacyPersisted(value: unknown): string {
    const active = new Set<object>();
    const visit = (candidate: unknown): string => {
      if (candidate === null) return 'null';
      if (candidate === undefined) return 'undefined';
      if (typeof candidate === 'string') return `string:${JSON.stringify(candidate)}`;
      if (typeof candidate === 'boolean') return candidate ? 'boolean:true' : 'boolean:false';
      if (typeof candidate === 'number') {
        if (!Number.isFinite(candidate)) throw new TypeError('Non-finite persisted number');
        return `number:${Object.is(candidate, -0) ? '-0' : candidate}`;
      }
      if (typeof candidate !== 'object') throw new TypeError('Unsupported persisted value');
      if (active.has(candidate)) throw new TypeError('Cyclic persisted value');
      active.add(candidate);
      let result: string;
      if (Array.isArray(candidate)) {
        result = `array:[${candidate.map(item => visit(item)).join(',')}]`;
      } else if (candidate instanceof Date) {
        result = `date:${candidate.toISOString()}`;
      } else {
        const record = candidate as Record<string, unknown>;
        result = `object:{${Object.keys(record).sort()
          .map(key => `${JSON.stringify(key)}:${visit(record[key])}`).join(',')}}`;
      }
      active.delete(candidate);
      return result;
    };
    return visit(value);
  }

  const jsonSamples: unknown[] = [
    null, true, false, 0, -0, 1.5, 1e21, -1e-7,
    '', 'a"b\\c\n', '\u0001', '中文', '\ud800',
    [], [1, 'x', null, true], [undefined, 1],
    { a: 1, b: undefined },
    { z: [{ y: null }], a: { c: [true, false] } },
    { 'weird key': { '': '' } },
    { b: [1, { c: 'x' }], a: -0 },
  ];

  it('matches the legacy JSON signature byte for byte on legal JSON payloads', () => {
    for (const sample of jsonSamples) {
      expect(buildActionQueuePayloadSignature(sample)).toBe(legacyJsonSignature(sample));
    }
  });

  it('keeps the legacy numeric-index key order for legal JSON objects', () => {
    const sample = { 2: 'b', 10: 'a', 1: 'c', b: 1, a: 2 };
    expect(buildActionQueuePayloadSignature(sample)).toBe(legacyJsonSignature(sample));
    expect(buildActionQueuePayloadSignature({ '10': 'a', '2': 'b' })).toBe('{"2":"b","10":"a"}');
    // Only canonical array indices are numeric; '01', '-1' and '1.5' stay lexicographic.
    const nonIndex = { '01': 1, '1': 2, '-1': 3, '1.5': 4, '4294967295': 5 };
    expect(buildActionQueuePayloadSignature(nonIndex)).toBe(legacyJsonSignature(nonIndex));
  });

  it('preserves an own __proto__ key without mutating any prototype', () => {
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true);
    expect(buildActionQueuePayloadSignature(parsed)).toBe('{"__proto__":{"polluted":true},"a":1}');
    // The legacy rebuild lost the key into the prototype setter; the new encoder keeps it.
    expect(legacyJsonSignature(parsed)).toBe('{"a":1}');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('matches the legacy signature across a deterministic fuzz corpus with numeric keys', () => {
    let seed = 0x9e3779b9;
    const next = (max: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    const keyPool = [
      '0', '1', '2', '9', '10', '11', '100', '01', '-1', '1.5',
      'a', 'b', 'z', '', '2a', '4294967294', '4294967295',
    ];
    const build = (depth: number): unknown => {
      const kind = next(depth === 0 ? 5 : 7);
      switch (kind) {
        case 0: return next(2) === 0;
        case 1: return next(2001) - 1000;
        case 2: return ['', 'x', '中文', 'a"b\\c'][next(4)];
        case 3: return next(4) === 0 ? null : undefined;
        case 4: {
          const numeric = next(3);
          return numeric === 0 ? -0 : numeric === 1 ? 1.5 : 1e21;
        }
        case 5: {
          const length = next(4);
          const array: unknown[] = [];
          for (let index = 0; index < length; index += 1) array.push(build(depth - 1));
          return array;
        }
        default: {
          const record: Record<string, unknown> = {};
          const count = next(5);
          for (let index = 0; index < count; index += 1) {
            const key = keyPool[next(keyPool.length)] as string;
            Object.defineProperty(record, key, {
              value: build(depth - 1), enumerable: true, writable: true, configurable: true,
            });
          }
          return record;
        }
      }
    };
    for (let round = 0; round < 300; round += 1) {
      const value = build(3);
      expect(buildActionQueuePayloadSignature(value)).toBe(legacyJsonSignature(value));
    }
  });

  it('matches the legacy persisted encoding byte for byte on supported values', () => {
    const samples: unknown[] = [
      null, true, 0, -0, 1.5, '', 'x', [],
      [1, 'x', null, undefined, { a: true }],
      { a: undefined, b: [1, { c: 'x' }], d: new Date('2026-12-15T00:00:00.000Z') },
      {},
    ];
    for (const sample of samples) {
      expect(canonicalizePersistedValue(sample)).toBe(legacyPersisted(sample));
    }
  });
});