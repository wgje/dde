import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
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

describe('current generic interface method node shape', () => {
  const methodShape = [
    'id', 'kind', 'name', 'qualifiedName', 'filePath', 'language',
    'startLine', 'endLine', 'startColumn', 'endColumn', 'docstring',
    'signature', 'typeParameters', 'updatedAt',
  ];

  it('registers the exact generic method shape only on the current graph extension', () => {
    const currentGraph = require('../../../scripts/lib/codegraph-nanoflow-overlay-current-graph.cjs');
    const predecessorGraph = require('../../../scripts/lib/codegraph-nanoflow-overlay-v1-schema-graph.cjs');
    const currentMethodOrders = currentGraph.descriptor.nodeOrdersByKind
      .find(([kind]: [string]) => kind === 'method')[1] as string[][];
    const predecessorMethodOrders = predecessorGraph.nodeOrdersByKind
      .find(([kind]: [string]) => kind === 'method')[1] as string[][];

    expect(currentMethodOrders).toContainEqual(methodShape);
    expect(predecessorMethodOrders).not.toContainEqual(methodShape);
    expect(currentMethodOrders.every(order => !order.includes('canary'))).toBe(true);
  });

  it('generates and validates a generic interface method without widening the frozen predecessor', () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-generic-method-'));
    try {
      fs.mkdirSync(path.join(fixtureRoot, 'src'), { recursive: true });
      fs.writeFileSync(path.join(fixtureRoot, 'src/interface.ts'), [
        'interface PreviewRunner {',
        '  /** restore one owner */',
        '  run<T>(value: T): Promise<void>;',
        '}',
        '',
      ].join('\n'));
      const generated = spawnSync(process.execPath, [
        path.join(root, 'scripts/generate-codegraph-nanoflow-overlay.mjs'),
        '--root', fixtureRoot, '--stdout',
        '--android-import-source', 'local', '--android-function-source', 'local',
      ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      expect(generated.status, generated.stderr).toBe(0);
      const overlay = JSON.parse(generated.stdout);
      const method = overlay.graph.nodes.find((node: { kind?: string; name?: string }) =>
        node.kind === 'method' && node.name === 'run');
      expect(Object.keys(method)).toEqual(methodShape);
      expect(method).toMatchObject({
        docstring: 'restore one owner',
        typeParameters: ['T'],
      });
      expect(method).not.toHaveProperty('returnType');
      expect(method).not.toHaveProperty('isAsync');

      const projectRoot = fixtureRoot.replaceAll('\\', '/');
      const bytes = Buffer.from(JSON.stringify(overlay, null, 2) + '\n');
      const current = currentSchema.createCurrentOverlayValidator({
        expectedProjectRoot: projectRoot,
        expectedSourcePolicyDigest: overlayContract.sourcePolicyDigest,
      });
      expect(() => current.write(bytes)).not.toThrow();
      expect(current.finish().schemaDigest).toBe(currentSchema.CURRENT_SCHEMA_DIGEST);

      const unknownKeyOverlay = JSON.parse(JSON.stringify(overlay));
      const unknownKeyMethod = unknownKeyOverlay.graph.nodes.find((node: { kind?: string; name?: string }) =>
        node.kind === 'method' && node.name === 'run');
      unknownKeyMethod.canary = true;
      const unknownKeyValidator = currentSchema.createCurrentOverlayValidator({
        expectedProjectRoot: projectRoot,
        expectedSourcePolicyDigest: overlayContract.sourcePolicyDigest,
      });
      expect(() => unknownKeyValidator.write(Buffer.from(JSON.stringify(unknownKeyOverlay, null, 2) + '\n')))
        .toThrowError(expect.objectContaining({ code: 'OVERLAY_SCHEMA_UNKNOWN_KEY' }));

      const predecessor = require('../../../scripts/lib/codegraph-nanoflow-overlay-v1-schema.cjs')
        .createOverlayV1Validator({
          expectedProjectRoot: projectRoot,
          expectedSourcePolicyDigest: overlayContract.sourcePolicyDigest,
        });
      expect(() => {
        predecessor.write(bytes);
        predecessor.finish();
      }).toThrow();
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});

describe('current Angular route metadata shape without export/redirect', () => {
  const metadataShape = ['framework', 'path', 'pathMatch'];

  it('registers exactly framework/path/pathMatch for relation-less route nodes only on current extension', () => {
    const currentGraph = require('../../../scripts/lib/codegraph-nanoflow-overlay-current-graph.cjs');
    const predecessorGraph = require('../../../scripts/lib/codegraph-nanoflow-overlay-v1-schema-graph.cjs');
    const currentRouteShapes = currentGraph.NODE_METADATA_ORDERS
      .find(([relation]: [string]) => relation === '@none:route')[1] as string[][];
    const predecessorRouteShapes = predecessorGraph.nodeMetadataOrders
      .find(([relation]: [string]) => relation === '@none:route')[1] as string[][];

    expect(currentRouteShapes).toContainEqual(metadataShape);
    expect(predecessorRouteShapes).not.toContainEqual(metadataShape);
    expect(currentRouteShapes.every(shape => !shape.includes('canary'))).toBe(true);
  });
});

describe('current class-method local interface branch', () => {
  const sourcePrefix = 'typescript.functions[].localDeclarations.interfaces';
  const targetPrefix = 'typescript.classes[].methods[].localDeclarations.interfaces';

  it('copies exact object, array and scalar rules into class-method local interfaces', () => {
    const sourceObjects = predecessorTypescript.objectRules
      .filter(([name]: [string]) => name.startsWith(sourcePrefix + '[]'))
      .map(([name, keys, orders]: [string, string[], string[][]]) => [
        targetPrefix + '[]' + name.slice(sourcePrefix.length + 2), keys, orders,
      ]);
    const targetObjects = currentTypescript.objectRules
      .filter(([name]: [string]) => name.startsWith(targetPrefix + '[]'));
    const byName = (rules: Array<[string, ...unknown[]]>) =>
      [...rules].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    expect(byName(targetObjects)).toEqual(byName(sourceObjects as Array<[string, ...unknown[]]>));

    const sourceArrays = predecessorTypescript.arrayPaths
      .filter((name: string) => name === sourcePrefix || name.startsWith(sourcePrefix + '['))
      .map((name: string) => targetPrefix + name.slice(sourcePrefix.length));
    expect(currentTypescript.arrayPaths.filter((name: string) =>
      name === targetPrefix || name.startsWith(targetPrefix + '['))).toEqual(sourceArrays);

    const scalarPairs = (descriptor: { scalarTypeGroups: [string[], string[]][] }, prefix: string) =>
      descriptor.scalarTypeGroups.flatMap(([types, paths]: [string[], string[]]) => paths
        .filter((name: string) => name.startsWith(prefix + '['))
        .map((name: string) => [name, types] as const))
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    const sourceScalars = scalarPairs(predecessorTypescript, sourcePrefix)
      .map(([name, types]) => [targetPrefix + name.slice(sourcePrefix.length), types] as const);
    const targetScalars = scalarPairs(currentTypescript, targetPrefix);
    expect(targetScalars).toEqual(sourceScalars);
  });

  it('validates a generated class-method local interface and rejects unknown keys', () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-local-interface-'));
    try {
      fs.mkdirSync(path.join(fixtureRoot, 'src'), { recursive: true });
      fs.writeFileSync(path.join(fixtureRoot, 'src/nested-interface.ts'), [
        'class PreviewHost {',
        '  execute(): void {',
        '    interface BaseContract { id: string }',
        '    interface LocalContract<T> extends BaseContract {',
        '      label(value: T): string;',
        '      count: number;',
        '    }',
        '  }',
        '}',
        '',
      ].join('\n'));
      const generated = spawnSync(process.execPath, [
        path.join(root, 'scripts/generate-codegraph-nanoflow-overlay.mjs'),
        '--root', fixtureRoot, '--stdout',
        '--android-import-source', 'local', '--android-function-source', 'local',
      ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      expect(generated.status, generated.stderr).toBe(0);
      const overlay = JSON.parse(generated.stdout);
      const localInterfaces = overlay.typescript.classes[0].methods[0].localDeclarations.interfaces;
      expect(localInterfaces.map((item: { name: string }) => item.name)).toEqual(['BaseContract', 'LocalContract']);

      const projectRoot = fixtureRoot.replaceAll('\\', '/');
      const bytes = Buffer.from(JSON.stringify(overlay, null, 2) + '\n');
      const current = currentSchema.createCurrentOverlayValidator({
        expectedProjectRoot: projectRoot,
        expectedSourcePolicyDigest: overlayContract.sourcePolicyDigest,
      });
      expect(() => current.write(bytes)).not.toThrow();
      expect(current.finish().schemaDigest).toBe(currentSchema.CURRENT_SCHEMA_DIGEST);

      const unknownKeyOverlay = JSON.parse(JSON.stringify(overlay));
      unknownKeyOverlay.typescript.classes[0].methods[0].localDeclarations.interfaces[0].canary = true;
      const unknownKeyValidator = currentSchema.createCurrentOverlayValidator({
        expectedProjectRoot: projectRoot,
        expectedSourcePolicyDigest: overlayContract.sourcePolicyDigest,
      });
      expect(() => unknownKeyValidator.write(Buffer.from(JSON.stringify(unknownKeyOverlay, null, 2) + '\n')))
        .toThrowError(expect.objectContaining({ code: 'OVERLAY_SCHEMA_UNKNOWN_KEY' }));

      const predecessor = require('../../../scripts/lib/codegraph-nanoflow-overlay-v1-schema.cjs')
        .createOverlayV1Validator({
          expectedProjectRoot: projectRoot,
          expectedSourcePolicyDigest: overlayContract.sourcePolicyDigest,
        });
      expect(() => {
        predecessor.write(bytes);
        predecessor.finish();
      }).toThrow();
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
