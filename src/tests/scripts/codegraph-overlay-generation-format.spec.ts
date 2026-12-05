import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(__dirname, '../../..');
const format = require(path.join(
  repoRoot,
  'scripts',
  'lib',
  'codegraph-overlay-generation-format.cjs',
)) as {
  CONTRACT: { overlaySchemaDigest: string; limits: { generationBytes: number } };
  CONTRACT_DIGEST: string;
  assertGenerationByteLimit(input: {compatibilityBytes:number;skeletonBytes:number;arrayPayloadBytes:number;totalBytes:number;maxBytes:number}): void;
  canonicalControlBytes(value: unknown): Buffer;
  writePrettyJson(value: unknown, write: (chunk: Buffer) => void, maxChunkBytes?: number): {
    bytes: number;
    sha256: string;
  };
  writeGenerationPayload(options: {
    overlay: unknown;
    generationId: string;
    sequence: string;
    overlaySchemaDigest?: string;
    openFile: (relativePath: string) => {
      write(chunk: Buffer): void;
      close(): void;
    };
  }): {
    arrays: Array<{
      jsonPath: string[];
      count: number;
      shards: Array<{ path: string; bytes: number; sha256: string; count: number }>;
    }>;
    totalBytes: number;
    compatibility: { path: string; bytes: number; sha256: string };
    skeleton: { path: string; bytes: number; sha256: string };
  };
};

function isolatedCapacityFormat(legacyBytes: number, currentBytes: number, mismatched = false) {
  const formatPath = path.join(repoRoot, 'scripts/lib/codegraph-overlay-generation-format.cjs');
  const legacy = JSON.parse(JSON.stringify(format.CONTRACT)) as { overlaySchemaDigest: string; limits: { generationBytes: number } };
  legacy.limits.generationBytes = legacyBytes;
  const registeredCurrent = { ...legacy, overlaySchemaDigest: 'e'.repeat(64),
    limits: { ...legacy.limits, generationBytes: currentBytes } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(formatPath, 'utf8'), {
    Buffer, Object, WeakSet, process, module, exports: module.exports,
    require: (name: string) => name === '../contracts/codegraph-overlay-generation-v1.json' ? legacy
      : name === './codegraph-overlay-current-schema.cjs' ? {
        selectOverlaySchemaProfile(digest: string) {
          if (digest !== registeredCurrent.overlaySchemaDigest) throw new Error('unregistered-overlay-schema-digest');
          return { contract: mismatched ? legacy : registeredCurrent };
        },
      } : require(name),
  }, { filename: formatPath });
  return { format: module.exports as typeof format, legacyDigest: legacy.overlaySchemaDigest,
    currentDigest: registeredCurrent.overlaySchemaDigest };
}

function setAtPath(root: Record<string, unknown>, pathParts: string[], value: unknown): void {
  let owner = root;
  for (const part of pathParts.slice(0, -1)) owner = owner[part] as Record<string, unknown>;
  owner[pathParts.at(-1)!] = value;
}

describe('CodeGraph Overlay generation format', () => {
  it('reports physical components without changing registered contract capacity', () => {
    const input = {compatibilityBytes:314619215,skeletonBytes:1480,arrayPayloadBytes:226448940,totalBytes:541069635,maxBytes:536870912};
    expect(() => format.assertGenerationByteLimit(input)).toThrow(/totalBytes=541069635.*compatibilityBytes=314619215.*skeletonBytes=1480.*arrayPayloadBytes=226448940.*maxBytes=536870912/);
    try { format.assertGenerationByteLimit(input); } catch (error) {
      expect((error as {diagnostic:unknown}).diagnostic).toEqual(expect.objectContaining({stage:'generation.measure',reason:'generation-byte-limit-exceeded',totalBytes:input.totalBytes,maxBytes:input.maxBytes}));
    }
    expect(() => format.assertGenerationByteLimit({...input,totalBytes:input.maxBytes})).not.toThrow();
    expect(format.CONTRACT.limits.generationBytes).toBe(512*1024*1024);
  });
  it('pins the complete generation contract with an independent literal digest', () => {
    const generationContract = require(path.join(
      repoRoot,
      'scripts',
      'contracts',
      'codegraph-overlay-generation-v1.json',
    )) as { overlaySchemaDigest: string };
    const schemaContract = require(path.join(
      repoRoot,
      'scripts',
      'contracts',
      'codegraph-nanoflow-overlay-v1.json',
    )) as { schemaDigest: string };
    expect(generationContract.overlaySchemaDigest).toBe(schemaContract.schemaDigest);
    expect(generationContract.overlaySchemaDigest)
      .toBe('0cf35177cabc7261e0d8aa7040d083acc4c5c5c03a3c966a19982d35192a9e22');
    expect(format.CONTRACT_DIGEST).toBe(
      '04ff94768c3cc59c2c0196e79053cd5d1630ddcf0f37ab9dfe6d7acc9aa9aca0',
    );
  });

  it('versions the current aggregate capacity while retaining the frozen legacy budget', () => {
    const current = require(path.join(repoRoot, 'scripts/contracts/codegraph-overlay-current-generation.json'));
    const metadataV1 = require(path.join(repoRoot, 'scripts/contracts/codegraph-overlay-metadata-v1-generation.json'));
    expect(format.CONTRACT.limits.generationBytes).toBe(512 * 1024 * 1024);
    expect(metadataV1.limits.generationBytes).toBe(512 * 1024 * 1024);
    expect(current.limits.generationBytes).toBe(640 * 1024 * 1024);
    const schema = require(path.join(repoRoot, 'scripts/lib/codegraph-overlay-current-schema.cjs'));
    expect(schema.selectOverlaySchemaProfile(current.overlaySchemaDigest).contract).toBe(current);
  });

  it('binds an exact aggregate byte boundary to the registered profile before opening files', () => {
    const options = { overlay: { records: ['x'.repeat(100)] }, generationId: 'g-' + 'd'.repeat(64), sequence: '1',
      openFile: () => ({ write() {}, close() {} }) };
    const measured = format.writeGenerationPayload(options).totalBytes;
    const boundary = isolatedCapacityFormat(measured - 1, measured);
    expect(() => boundary.format.writeGenerationPayload(options)).toThrow('codegraph-overlay-generation-byte-limit');
    expect(boundary.format.writeGenerationPayload({ ...options, overlaySchemaDigest: boundary.currentDigest }).totalBytes)
      .toBe(measured);
    const underLimit = isolatedCapacityFormat(measured, measured + 1);
    expect(underLimit.format.writeGenerationPayload(options).totalBytes).toBe(measured);
    const overLimit = isolatedCapacityFormat(measured - 2, measured - 1);
    expect(() => overLimit.format.writeGenerationPayload({ ...options, overlaySchemaDigest: overLimit.currentDigest }))
      .toThrow('codegraph-overlay-generation-byte-limit');
    let opened = 0;
    const neverOpen = () => { opened++; return options.openFile(); };
    expect(() => boundary.format.writeGenerationPayload({ ...options, overlaySchemaDigest: 'f'.repeat(64), openFile: neverOpen }))
      .toThrow('unregistered-overlay-schema-digest');
    const mismatch = isolatedCapacityFormat(measured, measured, true);
    expect(() => mismatch.format.writeGenerationPayload({ ...options, overlaySchemaDigest: mismatch.currentDigest, openFile: neverOpen }))
      .toThrow('codegraph-overlay-generation-profile-mismatch');
    expect(opened).toBe(0);
  });

  it('uses one independently pinned canonical control projection', () => {
    const bytes = format.canonicalControlBytes({
      z: 2,
      nested: { beta: true, alpha: 'x' },
      array: [{ y: 2, x: 1 }],
      a: 1,
    });

    expect(bytes.toString('utf8')).toBe(
      '{"a":1,"array":[{"x":1,"y":2}],"nested":{"alpha":"x","beta":true},"z":2}\n',
    );
    expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(
      '10957d363047d7cddd76178c8eb02689c36cef6589c005a2237961e8a52fee26',
    );
  });

  it.each([
    ['negative zero', -0],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects noncanonical control numbers: %s', (_label, value) => {
    expect(() => format.canonicalControlBytes({ value }))
      .toThrow('codegraph-overlay-generation-control-value-invalid');
  });

  it('streams the producer JSON projection with bounded internal chunks', () => {
    const value = {
      schemaVersion: 1,
      nested: {
        text: 'quote " slash \\ line\nemoji 😀',
        values: [1, true, null, { z: 3, a: 2 }],
      },
    };
    const chunks: Buffer[] = [];

    const evidence = format.writePrettyJson(value, chunk => chunks.push(Buffer.from(chunk)), 17);
    const bytes = Buffer.concat(chunks);
    const expected = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');

    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks.map(chunk => chunk.length))).toBeLessThanOrEqual(17);
    expect(bytes).toEqual(expected);
    expect(evidence).toEqual({
      bytes: expected.length,
      sha256: crypto.createHash('sha256').update(expected).digest('hex'),
    });
  });

  it('coalesces small JSON tokens into bounded writer windows', () => {
    const value = {
      records: Array.from({ length: 4_096 }, (_unused, index) => ({
        id: index,
        label: `record-${index}`,
        ready: index % 2 === 0,
      })),
    };
    const chunks: Buffer[] = [];
    const expected = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');

    format.writePrettyJson(value, chunk => chunks.push(Buffer.from(chunk)), 1_024);

    expect(Buffer.concat(chunks)).toEqual(expected);
    expect(Math.max(...chunks.map(chunk => chunk.length))).toBeLessThanOrEqual(1_024);
    expect(chunks.length).toBeLessThanOrEqual(Math.ceil(expected.length / 512));
  });

  it('writes a reconstructable immutable skeleton and bounded JSONL array shards', () => {
    const overlay = {
      schemaVersion: 1,
      generatedAt: '2026-08-03T00:00:00.000Z',
      project: { root: 'D:/Code/dde' },
      coverageTargets: ['typescript', 'angular'],
      typescript: {
        files: [{ path: 'src/a.ts' }],
        classes: [{ kind: 'class', name: 'A' }, { name: 'B', kind: 'class' }],
      },
      graph: {
        nodes: [{ id: 'class:src/a.ts:A', kind: 'class' }],
        edges: [],
      },
    };
    const open = new Map<string, Buffer[]>();
    const closed = new Map<string, Buffer>();

    const result = format.writeGenerationPayload({
      overlay,
      generationId: `g-${'a'.repeat(64)}`,
      sequence: '7',
      openFile(relativePath) {
        expect(open.has(relativePath)).toBe(false);
        const chunks: Buffer[] = [];
        open.set(relativePath, chunks);
        return {
          write(chunk) { chunks.push(Buffer.from(chunk)); },
          close() { closed.set(relativePath, Buffer.concat(chunks)); },
        };
      },
    });

    expect(open.size).toBe(closed.size);
    expect(result.compatibility.path).toBe('compatibility/nanoflow-overlay.json');
    expect(closed.get(result.compatibility.path)).toEqual(
      Buffer.from(`${JSON.stringify(overlay, null, 2)}\n`, 'utf8'),
    );
    expect(result.skeleton.path).toBe('payload/skeleton.json');

    const reconstructed = JSON.parse(closed.get(result.skeleton.path)!.toString('utf8')) as Record<string, unknown>;
    for (const array of result.arrays) {
      const records = array.shards.flatMap(shard => closed.get(shard.path)!.toString('utf8')
        .trimEnd()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as unknown));
      expect(records).toHaveLength(array.count);
      setAtPath(reconstructed, array.jsonPath, records);
      for (const shard of array.shards) {
        expect(shard.bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
        expect(crypto.createHash('sha256').update(closed.get(shard.path)!).digest('hex'))
          .toBe(shard.sha256);
      }
    }
    expect(reconstructed).toEqual(overlay);
  });

  it('splits before a shard would cross the fixed 8 MiB production limit', () => {
    const record = 'x'.repeat(262_140);
    const closed = new Map<string, Buffer>();
    const result = format.writeGenerationPayload({
      overlay: { coverageTargets: Array.from({ length: 33 }, () => record) },
      generationId: `g-${'b'.repeat(64)}`,
      sequence: '8',
      openFile(relativePath) {
        const chunks: Buffer[] = [];
        return {
          write(chunk) { chunks.push(Buffer.from(chunk)); },
          close() { closed.set(relativePath, Buffer.concat(chunks)); },
        };
      },
    });
    const coverage = result.arrays.find(entry => entry.jsonPath.join('.') === 'coverageTargets');

    expect(coverage?.shards).toHaveLength(2);
    expect(coverage?.shards.reduce((total, shard) => total + shard.count, 0)).toBe(33);
    expect(Math.max(...coverage!.shards.map(shard => shard.bytes))).toBeLessThanOrEqual(8 * 1024 * 1024);
  });

  it('accepts an exact 262,144-byte JSONL record and rejects limit plus one', () => {
    const writeRecord = (textLength: number) => format.writeGenerationPayload({
      overlay: { coverageTargets: ['x'.repeat(textLength)] },
      generationId: `g-${'c'.repeat(64)}`,
      sequence: '9',
      openFile() {
        return { write() {}, close() {} };
      },
    });

    expect(() => writeRecord(262_141)).not.toThrow();
    expect(() => writeRecord(262_142))
      .toThrow('codegraph-overlay-generation-record-too-large');
  });
});
