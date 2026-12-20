import { describe, expect, it } from 'vitest';
import {
  RAW_EVIDENCE_MAX_DEPTH,
  RawEvidenceSerializationError,
  serializeRawEvidence,
  type RawEvidenceAnomalyType,
} from './data-safety-evidence-json';
import type { RawEvidencePackage } from './data-safety-export-evidence';

function packageWithConnection(identityVersion: unknown): RawEvidencePackage {
  return {
    schemaVersion: '1.0.0',
    exportKind: 'raw-evidence',
    restorable: false,
    ownerUserId: 'user-1',
    exportedAt: '2026-12-08T00:00:00.000Z',
    reason: 'test',
    raw: {
      projects: [{ id: 'project-1', connections: [{ id: 'conn-1', identityVersion }] }],
      tasks: [],
      connections: [],
      syncCursors: [],
      meta: null,
    },
    localState: {
      offlineSnapshot: { localStorage: null, indexedDb: null, pendingWrites: [] },
      projectCursors: [],
      storeMeta: null,
      consistency: 'UNVERIFIED',
      readWindow: {
        startedAt: '2026-12-08T00:00:00.000Z',
        finishedAt: '2026-12-08T00:00:00.001Z',
        snapshotSource: 'none',
        cursorSource: 'none',
        note: 'test',
      },
      coverage: {
        localStorageSnapshot: false,
        indexedDbSnapshot: false,
        cursorStoreRead: false,
        storeMeta: false,
        pendingWrites: true,
        cursors: { expectedProjectIds: [], foundProjectIds: [], missingProjectIds: [] },
      },
    },
  };
}

function textWith(value: unknown): { text: string; parsed: Record<string, any> } {
  const serialized = serializeRawEvidence(packageWithConnection(value));
  return { text: serialized.text, parsed: JSON.parse(serialized.text) };
}

function anomalyOf(parsed: Record<string, any>): Record<string, unknown> {
  return parsed.encoding.anomalies.find(
    (entry: Record<string, unknown>) => Array.isArray(entry.path) && entry.path.includes('identityVersion'),
  ) as Record<string, unknown>;
}

describe('serializeRawEvidence', () => {
  it('keeps ordinary JSON bytes unchanged while recording no anomalies', () => {
    const { parsed } = textWith(2);
    expect(parsed.raw.projects[0].connections[0].identityVersion).toBe(2);
    expect(parsed.encoding.anomalyCount).toBe(0);
    expect(parsed.encoding.anomalies).toEqual([]);
    expect(parsed.encoding.encoding).toBe('raw-evidence-json');
    expect(parsed.encoding.encodingVersion).toBe('1.0.0');
  });

  it.each<[string, unknown, RawEvidenceAnomalyType, string]>([
    ['NaN', Number.NaN, 'nan', 'NaN'],
    ['Infinity', Number.POSITIVE_INFINITY, 'infinity', 'Infinity'],
    ['-Infinity', Number.NEGATIVE_INFINITY, 'negative-infinity', '-Infinity'],
    ['BigInt', 7n, 'bigint', '7'],
    ['undefined', undefined, 'undefined', 'undefined'],
    ['negative zero', -0, 'negative-zero', '-0'],
  ])('records %s as a path/type/value anomaly with a null placeholder', (_label, value, type, encoded) => {
    const { parsed } = textWith(value);
    expect(parsed.raw.projects[0].connections[0].identityVersion).toBeNull();
    expect(anomalyOf(parsed)).toEqual({
      path: ['raw', 'projects', 0, 'connections', 0, 'identityVersion'],
      type,
      value: encoded,
      rawPlaceholder: null,
    });
  });

  it('distinguishes missing object keys from explicit undefined', () => {
    const missing = textWith({ keep: 'yes' }).parsed;
    expect(missing.encoding.anomalies).toEqual([]);

    const explicit = textWith({ maybe: undefined }).parsed;
    expect(explicit.raw.projects[0].connections[0].identityVersion).toEqual({ maybe: null });
    expect(anomalyOf(explicit)).toEqual({
      path: ['raw', 'projects', 0, 'connections', 0, 'identityVersion', 'maybe'],
      type: 'undefined',
      value: 'undefined',
      rawPlaceholder: null,
    });
  });

  it('distinguishes an array hole from an explicit undefined element', () => {
    const hole = [1, , 3];
    const explicit = [1, undefined, 3];
    const holeParsed = textWith(hole).parsed;
    const explicitParsed = textWith(explicit).parsed;
    expect(holeParsed.encoding.anomalies).toContainEqual({
      path: ['raw', 'projects', 0, 'connections', 0, 'identityVersion', 1],
      type: 'array-hole',
      value: 'missing',
      rawPlaceholder: null,
    });
    expect(explicitParsed.encoding.anomalies).toContainEqual({
      path: ['raw', 'projects', 0, 'connections', 0, 'identityVersion', 1],
      type: 'undefined',
      value: 'undefined',
      rawPlaceholder: null,
    });
  });

  it('encodes Date as ISO and invalid Date as an explicit anomaly', () => {
    const valid = textWith(new Date('2026-12-08T00:00:00.000Z')).parsed;
    expect(valid.raw.projects[0].connections[0].identityVersion).toBe('2026-12-08T00:00:00.000Z');
    expect(anomalyOf(valid)).toEqual({
      path: ['raw', 'projects', 0, 'connections', 0, 'identityVersion'],
      type: 'date',
      value: '2026-12-08T00:00:00.000Z',
      rawPlaceholder: '2026-12-08T00:00:00.000Z',
    });

    const invalid = textWith(new Date(Number.NaN)).parsed;
    expect(invalid.raw.projects[0].connections[0].identityVersion).toBeNull();
    expect(anomalyOf(invalid)).toEqual({
      path: ['raw', 'projects', 0, 'connections', 0, 'identityVersion'],
      type: 'invalid-date',
      value: 'Invalid Date',
      rawPlaceholder: null,
    });
  });

  it('refuses Map, Set, RegExp, and circular references instead of silently emptying them', () => {
    for (const [value, kind] of [
      [new Map([['a', 1]]), 'map'],
      [new Set([1]), 'set'],
      [/x/, 'regexp'],
    ] as const) {
      expect(() => serializeRawEvidence(packageWithConnection(value))).toThrowError(RawEvidenceSerializationError);
      try {
        serializeRawEvidence(packageWithConnection(value));
      } catch (error) {
        expect((error as RawEvidenceSerializationError).kind).toBe(kind);
      }
    }

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => serializeRawEvidence(packageWithConnection(circular))).toThrow(/circular/i);
  });

  it('refuses accessors, functions, and symbol keys', () => {
    const accessor: Record<string, unknown> = {};
    Object.defineProperty(accessor, 'value', { enumerable: true, get: () => 1 });
    expect(() => serializeRawEvidence(packageWithConnection(accessor))).toThrow(/accessor/i);

    expect(() => serializeRawEvidence(packageWithConnection(() => 1))).toThrow(/function/i);

    const symbolKeyed: Record<PropertyKey, unknown> = {};
    symbolKeyed[Symbol('hidden')] = 1;
    expect(() => serializeRawEvidence(packageWithConnection(symbolKeyed))).toThrow(/symbol-keyed/i);
  });

  it('bounds traversal depth and does not overflow the stack', () => {
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let index = 0; index <= RAW_EVIDENCE_MAX_DEPTH + 1; index += 1) {
      const next: Record<string, unknown> = {};
      deep['next'] = next;
      deep = next;
    }
    expect(() => serializeRawEvidence(packageWithConnection(root))).toThrowError(RawEvidenceSerializationError);
    try {
      serializeRawEvidence(packageWithConnection(root));
    } catch (error) {
      expect((error as RawEvidenceSerializationError).kind).toBe('depth-limit');
    }
  });

  it('does not let user objects collide with the anomaly envelope', () => {
    const { parsed } = textWith({ encoding: 'raw-evidence-json', anomalies: [] });
    expect(parsed.raw.projects[0].connections[0].identityVersion).toEqual({
      encoding: 'raw-evidence-json',
      anomalies: [],
    });
    expect(parsed.encoding.encoding).toBe('raw-evidence-json');
  });
});
