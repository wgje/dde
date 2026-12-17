import { describe, expect, it, vi } from 'vitest';
import { serializeRawValue } from './data-safety-evidence-json';
import { encodePrimaryRawEvidenceValue } from './primary-raw-value-codec';

interface Graph {
  root: { ref: number };
  nodes: Array<Record<string, unknown> & { id: number; type: string; properties?: Array<[string, unknown]> }>;
}
function graph(value: unknown): Graph { return value as Graph; }
function property(node: Graph['nodes'][number], key: string): unknown {
  return node.properties?.find(entry => entry[0] === key)?.[1];
}

describe('primary structured clone evidence encoding', () => {
  it('detaches normal JSON rows without changing entity shape or dangerous property names', async () => {
    const original = { id: 'original-id', nested: [{ content: 'text' }] };
    Object.defineProperty(original, '__proto__', { value: { retained: true }, enumerable: true });
    const encoded = await encodePrimaryRawEvidenceValue(original);
    expect(encoded).toMatchObject({ complete: true, structuredValueCount: 0, failures: [] });
    expect(encoded.value).toEqual(original);
    expect(encoded.value).not.toBe(original);
    original.nested[0]!.content = 'changed later';
    expect((encoded.value as typeof original).nested[0]!.content).toBe('text');
    expect(Object.getPrototypeOf(encoded.value)).toBe(Object.prototype);
    expect(Object.prototype).not.toHaveProperty('retained');
  });

  it('preserves cycles, shared references, Map keys and Set members with reference identities', async () => {
    const shared = { content: 'retained' };
    const original: Record<string, unknown> = { first: shared, second: shared };
    original['self'] = original;
    original['map'] = new Map<unknown, unknown>([[shared, original]]);
    original['set'] = new Set([shared]);
    const encoded = await encodePrimaryRawEvidenceValue(original);
    expect(encoded.complete).toBe(true);
    const result = graph(encoded.value);
    const root = result.nodes[result.root.ref]!;
    expect(property(root, 'first')).toEqual(property(root, 'second'));
    expect(property(root, 'self')).toEqual(result.root);
    const mapRef = property(root, 'map') as { ref: number };
    expect(result.nodes[mapRef.ref]!['entries']).toEqual([[property(root, 'first'), result.root]]);
    const setRef = property(root, 'set') as { ref: number };
    expect(result.nodes[setRef.ref]!['values']).toEqual([property(root, 'first')]);
    expect(JSON.parse(JSON.stringify(serializeRawValue(encoded.value).value))).toEqual(encoded.value);
  });

  it('retains complete binary buffers and shared view offsets', async () => {
    const bytes = Uint8Array.from([0, 1, 254, 255]);
    const encoded = await encodePrimaryRawEvidenceValue({
      buffer: bytes.buffer, typed: new Uint8Array(bytes.buffer, 1, 2), data: new DataView(bytes.buffer, 2, 1),
    });
    expect(encoded.complete).toBe(true);
    const result = graph(encoded.value);
    const root = result.nodes[result.root.ref]!;
    const bufferRef = property(root, 'buffer') as { ref: number };
    const typedRef = property(root, 'typed') as { ref: number };
    const dataRef = property(root, 'data') as { ref: number };
    expect(result.nodes[bufferRef.ref]).toMatchObject({ type: 'ArrayBuffer', byteLength: 4, base64: 'AAH+/w==' });
    expect(result.nodes[typedRef.ref]).toMatchObject({ type: 'Uint8Array', buffer: bufferRef, byteOffset: 1, byteLength: 2, length: 2 });
    expect(result.nodes[dataRef.ref]).toMatchObject({ type: 'DataView', buffer: bufferRef, byteOffset: 2, byteLength: 1 });
    expect(serializeRawValue(encoded.value).encoding.anomalyCount).toBe(0);
  });

  it('reads Blob bytes and preserves dates, regular expressions and scalar anomalies', async () => {
    const blob = new Blob([Uint8Array.from([7, 8, 9])], { type: 'application/octet-stream' });
    const encoded = await encodePrimaryRawEvidenceValue({ blob, date: new Date('2026-01-01T00:00:00Z'),
      regex: /中/u, bigint: 123n, number: Number.NaN, zero: -0, absent: undefined });
    expect(encoded.complete).toBe(true);
    const result = graph(encoded.value);
    expect(result.nodes.find(node => node.type === 'Blob')).toMatchObject({ byteLength: 3, base64: 'BwgJ', mimeType: 'application/octet-stream' });
    expect(result.nodes.find(node => node.type === 'Date')).toMatchObject({ values: [1767225600000] });
    expect(result.nodes.find(node => node.type === 'RegExp')).toMatchObject({ source: '中', flags: 'u' });
    const root = result.nodes[result.root.ref]!;
    expect(property(root, 'bigint')).toEqual({ special: 'bigint', value: '123' });
    expect(property(root, 'number')).toEqual({ special: 'NaN' });
    expect(property(root, 'zero')).toEqual({ special: '-0' });
    expect(property(root, 'absent')).toEqual({ special: 'undefined' });
    expect(() => serializeRawValue(encoded.value)).not.toThrow();
  });

  it('bounds deep and oversized values while retaining unaffected siblings', async () => {
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let index = 0; index < 15_000; index += 1) { const next = {}; cursor['next'] = next; cursor = next; }
    const encoded = await encodePrimaryRawEvidenceValue({ retained: 'keep', deep, large: new Uint8Array(20) }, { maxDepth: 40, maxBinaryBytes: 10 });
    expect(encoded.complete).toBe(false);
    expect(encoded.failures.map(failure => failure.code)).toEqual(expect.arrayContaining(['depth-limit', 'binary-byte-limit']));
    const result = graph(encoded.value);
    expect(property(result.nodes[result.root.ref]!, 'retained')).toBe('keep');
    expect(result.nodes.length).toBeLessThan(50);
    expect(() => serializeRawValue(encoded.value)).not.toThrow();
  });

  it('retains sparse arrays, user tag-shaped content and Error cause identities', async () => {
    const sparse = new Array<unknown>(4);
    sparse[2] = undefined;
    const cause = { detail: 'retained' };
    const failure = new Error('original error', { cause });
    Object.defineProperty(failure, 'stack', { value: 'captured stack', configurable: true });
    const encoded = await encodePrimaryRawEvidenceValue({ sparse, cause, failure,
      ordinaryTag: { ref: 0, special: 'undefined', encoding: 'primary-raw-value' } });
    expect(encoded.complete).toBe(true);
    const result = graph(encoded.value);
    const root = result.nodes[result.root.ref]!;
    const sparseRef = property(root, 'sparse') as { ref: number };
    expect(result.nodes[sparseRef.ref]).toMatchObject({ type: 'Array', length: 4, properties: [['2', { special: 'undefined' }]] });
    const failureRef = property(root, 'failure') as { ref: number };
    expect(result.nodes[failureRef.ref]).toMatchObject({ type: 'Error', message: 'original error', cause: property(root, 'cause'), stack: failure.stack });
    const tagRef = property(root, 'ordinaryTag') as { ref: number };
    expect(property(result.nodes[tagRef.ref]!, 'ref')).toBe(0);
    expect(property(result.nodes[tagRef.ref]!, 'special')).toBe('undefined');
    expect(() => serializeRawValue(encoded.value)).not.toThrow();
  });

  it('reports budget exhaustion and read failures without invoking accessors or exposing error text', async () => {
    const accessor = vi.fn(() => { throw new Error('private secret'); });
    const original = { ordinary: 1 };
    Object.defineProperty(original, 'unreadable', { enumerable: true, get: accessor });
    const encoded = await encodePrimaryRawEvidenceValue(original);
    expect(accessor).not.toHaveBeenCalled();
    expect(encoded.failures).toEqual([{ code: 'accessor', path: '$/unreadable' }]);
    expect(JSON.stringify(encoded)).not.toContain('private secret');
    const entryLimited = await encodePrimaryRawEvidenceValue({ a: 1, b: 2 }, { maxEntries: 1 });
    expect(entryLimited.complete).toBe(false);
    expect(entryLimited.failures).toContainEqual({ code: 'entry-limit', path: '$/b' });
    const nodeLimited = await encodePrimaryRawEvidenceValue({ a: {}, b: {} }, { maxNodes: 1 });
    expect(nodeLimited.complete).toBe(false);
    expect(nodeLimited.failures).toHaveLength(2);
    const blob = new Blob(['retained on device']);
    vi.spyOn(blob, 'arrayBuffer').mockRejectedValue(new Error('private secret'));
    const blobFailure = await encodePrimaryRawEvidenceValue(blob);
    expect(blobFailure.complete).toBe(false);
    expect(blobFailure.failures).toEqual([{ code: 'blob-read-failed', path: '$' }]);
    expect(JSON.stringify(blobFailure)).not.toContain('private secret');
  });

  it('budgets graph wrappers before generic serialization even with near-limit defaults', async () => {
    const original = Array.from({ length: 9998 }, () => ({ a: 1n, b: 2n, c: 3n }));
    const encoded = await encodePrimaryRawEvidenceValue(original);
    expect(encoded.complete).toBe(false);
    expect(encoded.failures.some(failure => failure.code === 'graph-node-limit')).toBe(true);
    expect(() => serializeRawValue(encoded.value)).not.toThrow();
  });

  it('never invokes Error name/message accessors and encodes non-string cyclic data fields', async () => {
    const getter = vi.fn(() => { throw new Error('private secret'); });
    const error = new Error('original');
    Object.defineProperty(error, 'stack', { value: 'original stack', configurable: true });
    Object.defineProperty(error, 'name', { get: getter });
    Object.defineProperty(error, 'message', { get: getter });
    const encoded = await encodePrimaryRawEvidenceValue(error);
    expect(getter).not.toHaveBeenCalled();
    expect(encoded.complete).toBe(false);
    expect(encoded.failures).toEqual([{ code: 'accessor', path: '$/name' }, { code: 'accessor', path: '$/message' }]);
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    const cyclicError = new Error('original');
    Object.defineProperty(cyclicError, 'stack', { value: 'captured stack', configurable: true });
    Object.defineProperty(cyclicError, 'message', { value: cycle });
    const cyclicEncoded = await encodePrimaryRawEvidenceValue(cyclicError);
    expect(cyclicEncoded.complete).toBe(true);
    const result = graph(cyclicEncoded.value);
    const root = result.nodes[result.root.ref]!;
    const messageRef = root['messageValue'] as { ref: number };
    expect(property(result.nodes[messageRef.ref]!, 'self')).toEqual(messageRef);
    expect(() => serializeRawValue(cyclicEncoded.value)).not.toThrow();
  });
});
