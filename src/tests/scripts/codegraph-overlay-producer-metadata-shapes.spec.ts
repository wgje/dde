import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
const require = createRequire(import.meta.url);
const root = path.resolve(__dirname, '../../..');
const graphSchema = require('../../../scripts/lib/codegraph-nanoflow-overlay-v1-schema-graph.cjs');
const currentTypescript = require('../../../scripts/lib/codegraph-nanoflow-overlay-current-typescript.cjs');
const predecessorTypescript = require('../../../scripts/lib/codegraph-nanoflow-overlay-v1-schema-typescript.cjs');
const currentSchema = require('../../../scripts/lib/codegraph-overlay-current-schema.cjs');
const overlayContract = require('../../../scripts/contracts/codegraph-nanoflow-overlay-v1.json');
const source = fs.readFileSync(path.join(root, 'scripts/generate-codegraph-nanoflow-overlay.mjs'), 'utf8');
const start = source.indexOf('const NODE_METADATA_ORDERS_BY_RELATION_AND_SHAPE =');
const end = source.indexOf('const CALL_RECEIVER_SKIP_NAMES =', start);
const canonical = vm.runInNewContext(source.slice(start, end) + '; canonicalNodeMetadata', { graphSchema, currentSchema: require('../../../scripts/lib/codegraph-overlay-current-schema.cjs') }) as
  (metadata: Record<string, unknown>, kind: string) => Record<string, unknown>;

describe('exact producer metadata shapes beyond the frozen predecessor', () => {
  it('keeps the emitted index method plus predicate in producer insertion order', () => {
    const value = canonical({ predicate: 'deleted_at is null', concurrently: true, unique: true,
      method: 'btree', columns: ['id'], table: 'public.tasks', relation: 'migration-index' }, 'references');
    expect(Object.keys(value)).toEqual(['relation', 'table', 'columns', 'method', 'unique', 'concurrently', 'predicate']);
  });
  it('keeps a foreign key with only per-column ON DELETE action in producer order', () => {
    const metadata = { table: 'public.tasks', relation: 'migration-constraint',
      constraintType: 'foreign-key', constraintSource: 'alter-table', columns: ['project_id', 'parent_id'],
      referencedTable: 'public.tasks', referencedColumns: ['project_id', 'id'],
      onDelete: 'set null', onDeleteColumns: ['parent_id'], notValid: true };
    expect(Object.keys(canonical(metadata, 'variable'))).toEqual([
      'relation', 'table', 'constraintType', 'constraintSource', 'columns',
      'referencedTable', 'referencedColumns', 'onDelete', 'onDeleteColumns', 'notValid',
    ]);
    expect(() => canonical({ ...metadata, canary: true }, 'variable'))
      .toThrow('codegraph-overlay-node-metadata-order-ambiguous');
    expect(() => canonical({ ...metadata, relation: 'unreviewed-relation' }, 'variable'))
      .toThrow('codegraph-overlay-node-metadata-order-ambiguous');
  });
  it.each([
    { onDelete: 'set null', onDeleteColumns: ['parent_id'], onUpdate: 'cascade' },
    { onDelete: 'no action', onUpdate: 'no action' },
  ])('keeps supported combined delete/update actions in exact producer order: %j', actions => {
    const metadata = { relation: 'migration-constraint', table: 'public.tasks', constraintType: 'foreign-key',
      constraintSource: 'alter-table', columns: ['project_id', 'parent_id'], referencedTable: 'public.tasks',
      referencedColumns: ['project_id', 'id'], ...actions, notValid: true };
    expect(Object.keys(canonical(metadata, 'variable'))).toEqual(Object.keys(metadata));
    expect(() => canonical({ ...metadata, canary: true }, 'variable')).toThrow('codegraph-overlay-node-metadata-order-ambiguous');
  });
  it('keeps fallback validation references without inventing a constraint name', () => {
    const value = canonical({ table: 'public.tasks', relation: 'migration-constraint-validation' }, 'references');
    expect(Object.keys(value)).toEqual(['relation', 'table']);
  });
  it('does not accept arbitrary keys on the audited relations', () => {
    expect(() => canonical({ relation: 'migration-constraint-validation', table: 'public.tasks', canary: true }, 'references'))
      .toThrow('codegraph-overlay-node-metadata-order-ambiguous');
    expect(() => canonical({ relation: 'migration-index', table: 'public.tasks', columns: [],
      method: 'btree', unique: false, concurrently: false, predicate: null, unexpected: true }, 'references'))
      .toThrow('codegraph-overlay-node-metadata-order-ambiguous');
  });
  it('does not grant new shapes to unrelated relation names through shape fallback', () => {
    expect(() => canonical({ relation: 'unreviewed-relation', table: 'public.tasks', columns: [],
      method: 'btree', unique: false, concurrently: false, predicate: null }, 'references'))
      .toThrow('codegraph-overlay-node-metadata-order-ambiguous');
  });
  it('preserves every frozen predecessor ordering exactly', () => {
    const seen = new Set<string>();
    for (const [relation, orders] of graphSchema.nodeMetadataOrders as Array<[string, string[][]]>) {
      for (const order of orders) {
        const key = relation + JSON.stringify([...order].sort());
        if (seen.has(key)) continue;
        seen.add(key);
        const value = Object.fromEntries(order.map(key => [key, key === 'relation' ? relation : key]));
        expect(Object.keys(canonical(value, relation.startsWith('@none:') ? relation.slice(6) : 'references')))
          .toEqual(order);
      }
    }
  });
  it('keeps Kotlin enum metadata on the registered order and rejects unregistered keys', () => {
    const value = canonical({ platform: 'android', relation: 'android-kotlin-enum',
      packageName: 'app.nanoflow.host', classKind: 'enum' }, 'enum');
    expect(Object.keys(value)).toEqual(['platform', 'relation', 'packageName', 'classKind']);
    expect(() => canonical({ platform: 'android', relation: 'android-kotlin-enum',
      packageName: 'app.nanoflow.host', classKind: 'enum', annotationNames: ['Serializable'] }, 'enum'))
      .toThrow('codegraph-overlay-node-metadata-order-ambiguous');
  });
  it('emits Kotlin enum annotations as decorates edges, not unregistered node keys', () => {
    const start = source.indexOf('for (const kotlinEnum of overlay.android?.kotlinEnums');
    const end = source.indexOf('for (const kotlinConstructor of overlay.android?.kotlinConstructors', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block).not.toMatch(/annotationNames\s*:/);
    expect(block).not.toMatch(/decorators\s*:/);
    expect(source).toMatch(/addAndroidKotlinAnnotationEdges\(kotlinEnum, enumId/);
  });
});

const PROPERTY_SOURCE = 'typescript.functions[].localDeclarations.types[].properties[]';
const PROPERTY_TARGET = 'typescript.classes[].methods[].localDeclarations.types[].properties[]';

function classMethodPropertyPrefix(key: string): string {
  return [
    '{', '  "typescript": {', '    "classes": [', '      {', '        "methods": [', '          {',
    '            "localDeclarations": {', '              "types": [', '                {',
    '                  "properties": [', '                    {', '                      ' + key,
  ].join('\n');
}

describe('method-local type property rule parity', () => {
  it('copies every function-local type property rule to class-method scope with identical keys and orders', () => {
    const sourceRules = currentTypescript.objectRules.filter(([name]: [string, string[], string[][]]) =>
      name === PROPERTY_SOURCE || name.startsWith(PROPERTY_SOURCE + '.'));
    expect(sourceRules.length).toBeGreaterThan(0);
    for (const [name, keys, orders] of sourceRules) {
      const target = currentTypescript.objectRules.find(([candidate]: [string, string[], string[][]]) =>
        candidate === PROPERTY_TARGET + name.slice(PROPERTY_SOURCE.length));
      expect(target, name).toBeDefined();
      expect(target[1]).toEqual(keys);
      expect(target[2]).toEqual(orders);
    }
  });

  it('copies nested array and scalar paths under the class-method type property rule', () => {
    const sourceArrays = currentTypescript.arrayPaths.filter((name: string) => name.startsWith(PROPERTY_SOURCE + '.'));
    expect(sourceArrays.length).toBeGreaterThan(0);
    for (const name of sourceArrays) {
      expect(currentTypescript.arrayPaths).toContain(PROPERTY_TARGET + name.slice(PROPERTY_SOURCE.length));
    }
    const targetScalars = new Set<string>(currentTypescript.scalarTypeGroups
      .flatMap(([, paths]: [string[], string[]]) => paths));
    const sourceScalars = [...targetScalars].filter(name => name.startsWith(PROPERTY_SOURCE + '.'));
    expect(sourceScalars.length).toBeGreaterThan(0);
    for (const name of sourceScalars) {
      expect(targetScalars.has(PROPERTY_TARGET + name.slice(PROPERTY_SOURCE.length)), name).toBe(true);
    }
  });

  it('leaves the frozen predecessor without the class-method property rule', () => {
    expect(predecessorTypescript.objectRules.some(([name]: [string, string[], string[][]]) =>
      name.startsWith(PROPERTY_TARGET))).toBe(false);
    expect(predecessorTypescript.arrayPaths.some((name: string) => name.startsWith(PROPERTY_TARGET))).toBe(false);
    expect(predecessorTypescript.scalarTypeGroups
      .flatMap(([, paths]: [string[], string[]]) => paths)
      .some((name: string) => name.startsWith(PROPERTY_TARGET))).toBe(false);
    for (const [name, keys, orders] of currentTypescript.objectRules.filter(([candidate]: [string, string[], string[][]]) =>
      candidate === PROPERTY_SOURCE)) {
      expect(predecessorTypescript.objectRules.find(([candidate]: [string, string[], string[][]]) => candidate === name))
        .toEqual([name, keys, orders]);
    }
  });

  it('rejects an unknown class-method property key through the current validator seam', () => {
    const options = { expectedProjectRoot: 'D:/fixture',
      expectedSourcePolicyDigest: overlayContract.sourcePolicyDigest };
    const canary = currentSchema.createCurrentOverlayValidator(options);
    expect(() => canary.write(Buffer.from(classMethodPropertyPrefix('"canary": true'))))
      .toThrowError(expect.objectContaining({ code: 'OVERLAY_SCHEMA_UNKNOWN_KEY', schemaPath: PROPERTY_TARGET }));
    const accepted = currentSchema.createCurrentOverlayValidator(options);
    expect(() => accepted.write(Buffer.from(classMethodPropertyPrefix('"name": "x"')))).not.toThrow();
    const predecessor = require('../../../scripts/lib/codegraph-nanoflow-overlay-v1-schema.cjs')
      .createOverlayV1Validator(options);
    expect(() => predecessor.write(Buffer.from(classMethodPropertyPrefix('"canary": true'))))
      .toThrowError(expect.objectContaining({ code: 'OVERLAY_SCHEMA_TYPE', schemaPath: PROPERTY_TARGET }));
  });
});

describe('current Kotlin enum annotation descriptor', () => {
  it('preserves exact annotation object rules and rejects unknown keys', () => {
    const current = require('../../../scripts/lib/codegraph-nanoflow-overlay-current-supabase-android.cjs');
    const predecessor = require('../../../scripts/lib/codegraph-nanoflow-overlay-v1-schema-supabase-android.cjs');
    const sourcePath = 'android.kotlinClasses[].annotations[]';
    const targetPath = 'android.kotlinEnums[].annotations[]';
    const rule = predecessor.objectRules.find(([name]: [string]) => name === sourcePath);
    expect(current.objectRules.find(([name]: [string]) => name === targetPath)).toEqual([targetPath, rule[1], rule[2]]);
    expect(predecessor.objectRules.some(([name]: [string]) => name === targetPath)).toBe(false);
    const validator = currentSchema.createCurrentOverlayValidator({ expectedProjectRoot: 'D:/fixture', expectedSourcePolicyDigest: overlayContract.sourcePolicyDigest });
    expect(() => validator.write(Buffer.from(['{', '  "android": {', '    "kotlinEnums": [', '      {', '        "annotations": [', '          {', '            "canary": true'].join('\n'))))
      .toThrowError(expect.objectContaining({ code: 'OVERLAY_SCHEMA_UNKNOWN_KEY', schemaPath: targetPath }));
  });
});
