import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import ts from 'typescript';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
const require = createRequire(import.meta.url);
const root = path.resolve(__dirname, '../../..');
const predecessor = require('../../../scripts/lib/codegraph-nanoflow-overlay-v1-schema.cjs');
const current = require('../../../scripts/lib/codegraph-overlay-current-schema.cjs');
const contract = require('../../../scripts/contracts/codegraph-nanoflow-overlay-v1.json');
const publisher = require('../../../scripts/lib/codegraph-overlay-generation-publisher.cjs');
const reader = require('../../../scripts/lib/codegraph-overlay-current-receipt.cjs');
const source = fs.readFileSync(path.join(root, 'src/tests/scripts/codegraph-nanoflow-overlay-v1-schema.spec.ts'), 'utf8');
const ast = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
const functions = ast.statements.filter(node => ts.isFunctionDeclaration(node)
  && ['emptyOverlay', 'graphFileNode'].includes(node.name?.text ?? '')).map(node => node.getText(ast)).join('\n');
const helpers = vm.runInNewContext(ts.transpileModule(functions + '\n({emptyOverlay,graphFileNode})',
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText,
{ contract: () => contract, GENERATED_AT: '2026-08-03T00:00:00.000Z' });
const paths: string[] = [];
afterEach(() => { for (const p of paths.splice(0)) fs.rmSync(p, { recursive: true, force: true }); });
const priorCurrentDigest = '10de5b7e89f344a19ef5df869765128aa254e641b2e4b4fac5c9eeef9bf17c58';
const cases = [
  { relation: 'migration-index', table: 'public.tasks', columns: ['id'], method: 'btree',
    unique: true, concurrently: true, predicate: 'deleted_at is null' },
  { relation: 'migration-constraint-validation', table: 'public.tasks' },
];
function overlay(metadata: Record<string, unknown>, projectRoot = 'D:/fixture') {
  const value = helpers.emptyOverlay(projectRoot);
  value.typescript.files = [{ file: 'src/a.ts', language: 'typescript' }];
  const node = helpers.graphFileNode('src/a.ts', 'reference');
  node.kind = 'variable'; node.id = 'variable:src/a.ts:reference'; node.metadata = metadata;
  value.graph.nodes = [node]; return value;
}
function validate(metadata: Record<string, unknown>, currentProfile = true) {
  const validator = (currentProfile ? current.createCurrentOverlayValidator : predecessor.createOverlayV1Validator)({
    expectedProjectRoot: 'D:/fixture', expectedSourcePolicyDigest: contract.sourcePolicyDigest });
  validator.write(Buffer.from(JSON.stringify(overlay(metadata), null, 2) + '\n'));
  return validator.finish();
}
describe('registered current metadata extension and frozen predecessor', () => {
  it('bounds the Kotlin property inventory independently of other arrays and historical profiles', () => {
    const prior = current.selectOverlaySchemaProfile('222496a036aa13d43dc3cc065bf60d9b22ca7ff4eaf7d7b2d6f76d0517f75ce6');
    const active = current.selectOverlaySchemaProfile(current.CURRENT_SCHEMA_DIGEST);
    expect(active.schema.OVERLAY_V1_LIMITS.androidKotlinProperties).toBe(8192);
    expect(active.schema.OVERLAY_V1_LIMITS.defaultArray).toBe(4096);
    expect(prior.schema.OVERLAY_V1_LIMITS.androidKotlinProperties).toBeUndefined();
  });

  it.each(cases)('validates exact current $relation shape with distinct identity while predecessor rejects it', metadata => {
    expect(validate(metadata).schemaDigest).toBe(current.CURRENT_SCHEMA_DIGEST);
    expect(current.CURRENT_SCHEMA_DIGEST).not.toBe(predecessor.OVERLAY_V1_SCHEMA_DIGEST);
    expect(() => validate(metadata, false)).toThrow();
  });
  it.each(cases)('rejects wrong order, unknown keys and unregistered relation for $relation', metadata => {
    expect(() => validate(Object.fromEntries(Object.entries(metadata).reverse()))).toThrow();
    expect(() => validate({ ...metadata, canary: true })).toThrow();
    expect(() => validate({ ...metadata, relation: 'unreviewed-relation' })).toThrow();
  });
  it('strictly validates real generated SQL shapes without widening the predecessor', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'current-metadata-producer-')); paths.push(dir);
    fs.mkdirSync(path.join(dir, 'supabase/migrations'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'supabase/migrations/20261127000000_shapes.sql'),
      'CREATE INDEX CONCURRENTLY task_idx ON public.tasks USING btree (id) WHERE deleted_at IS NULL;\nALTER TABLE public.tasks VALIDATE CONSTRAINT task_check;\nALTER TABLE public.tasks ADD CONSTRAINT tasks_parent_fk FOREIGN KEY (project_id, parent_id) REFERENCES public.tasks (project_id, id) ON DELETE SET NULL (parent_id) NOT VALID;\nALTER TABLE public.tasks ADD CONSTRAINT tasks_z_parent_update_fk FOREIGN KEY (project_id, parent_id) REFERENCES public.tasks (project_id, id) ON DELETE SET NULL (parent_id) ON UPDATE CASCADE NOT VALID;\nALTER TABLE public.tasks ADD CONSTRAINT tasks_z_actions_fk FOREIGN KEY (project_id, parent_id) REFERENCES public.tasks (project_id, id) ON DELETE NO ACTION ON UPDATE NO ACTION NOT VALID;\n');
    const generated = spawnSync(process.execPath, [path.join(root, 'scripts/generate-codegraph-nanoflow-overlay.mjs'),
      '--root', dir, '--stdout', '--android-import-source', 'local', '--android-function-source', 'local'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    expect(generated.status, generated.stderr).toBe(0);
    const value = JSON.parse(generated.stdout);
    expect(value.graph.nodes.some((node: { metadata?: { relation?: string } }) =>
      node.metadata?.relation === 'migration-index')).toBe(true);
    expect(value.graph.nodes.some((node: { metadata?: { relation?: string } }) =>
      node.metadata?.relation === 'migration-constraint-validation')).toBe(true);
    for (const items of [value.graph.nodes, value.graph.edges]) {
      const constraint = items.find((item: { metadata?: { relation?: string } }) =>
        item.metadata?.relation === 'migration-constraint');
      expect(constraint.metadata).toMatchObject({ table: 'public.tasks', onDeleteColumns: ['parent_id'] });
      expect(constraint.metadata).not.toHaveProperty('onUpdate');
      expect(constraint.metadata).not.toHaveProperty('onUpdateColumns');
    }
    const validator = current.createCurrentOverlayValidator({ expectedProjectRoot: dir.replaceAll('\\', '/'),
      expectedSourcePolicyDigest: contract.sourcePolicyDigest });
    try { validator.write(Buffer.from(generated.stdout)); } catch (error) {
      const detail = error as { code?: string; schemaPath?: string };
      throw new Error(String(detail.code) + ':' + String(detail.schemaPath));
    }
    expect(validator.finish().schemaDigest).toBe(current.CURRENT_SCHEMA_DIGEST);
    const validateGenerated = (candidate: unknown) => {
      const check = current.createCurrentOverlayValidator({ expectedProjectRoot: dir.replaceAll('\\', '/'),
        expectedSourcePolicyDigest: contract.sourcePolicyDigest });
      check.write(Buffer.from(JSON.stringify(candidate, null, 2) + '\n')); return check.finish();
    };
    for (const mutation of ['order', 'unknown-key']) {
      const candidate = JSON.parse(JSON.stringify(value));
      const details = candidate.supabase.migrations[0].constraintDetails;
      details[0] = mutation === 'unknown-key' ? { ...details[0], canary: true }
        : Object.fromEntries(Object.entries(details[0]).reverse());
      expect(() => validateGenerated(candidate), `constraintDetails:${mutation}`).toThrow();
    }
    for (const kind of ['nodes', 'edges'] as const) {
      for (const mutation of ['order', 'unknown-key']) {
        const candidate = JSON.parse(JSON.stringify(value));
        const target = candidate.graph[kind].find((item: { metadata?: { relation?: string } }) =>
          item.metadata?.relation === 'migration-constraint');
        target.metadata = mutation === 'unknown-key' ? { ...target.metadata, canary: true }
          : Object.fromEntries(Object.entries(target.metadata).reverse());
        expect(() => validateGenerated(candidate), `${kind}:${mutation}`).toThrow();
      }
    }
    for (const mutation of ['edge-order', 'edge-key', 'constraint-id']) {
      const candidate = JSON.parse(JSON.stringify(value));
      if (mutation === 'constraint-id') {
        candidate.graph.nodes.find((node: { metadata?: { relation?: string } }) =>
          node.metadata?.relation === 'migration-constraint-validation').id += ':wrong';
      } else {
        const edge = candidate.graph.edges.find((item: { metadata?: { relation?: string } }) => item.metadata?.relation === 'migration-index');
        edge.metadata = mutation === 'edge-key' ? { ...edge.metadata, canary: true }
          : Object.fromEntries(Object.entries(edge.metadata).reverse());
      }
      expect(() => validateGenerated(candidate), mutation).toThrow();
    }
  });
  it('strictly validates generated nested type parameter references at each registered depth', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'current-nested-type-parameters-')); paths.push(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/nested.ts'), [
      'type TimestampedEntity = { updatedAt?: string };',
      'export function outer() {',
      '  function inner<T extends TimestampedEntity = TimestampedEntity>(entity: T): T {',
      '    function middle<U extends TimestampedEntity>(value: U) {',
      '      function deepest<V extends TimestampedEntity>(leaf: V) { return leaf; }',
      '      return deepest(value);',
      '    }',
      '    return middle(entity);',
      '  }',
      '  return inner;',
      '}', '',
    ].join('\n'));
    const generated = spawnSync(process.execPath, [path.join(root, 'scripts/generate-codegraph-nanoflow-overlay.mjs'),
      '--root', dir, '--stdout', '--android-import-source', 'local', '--android-function-source', 'local'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    expect(generated.status, generated.stderr).toBe(0);
    const value = JSON.parse(generated.stdout);
    const validateGenerated = (candidate: unknown, currentProfile = true) => {
      const check = (currentProfile ? current.createCurrentOverlayValidator : predecessor.createOverlayV1Validator)({
        expectedProjectRoot: dir.replaceAll('\\', '/'), expectedSourcePolicyDigest: contract.sourcePolicyDigest });
      try {
        check.write(Buffer.from(JSON.stringify(candidate, null, 2) + '\n')); return check.finish();
      } catch (error) {
        const detail = error as { code?: string; schemaPath?: string };
        throw new Error(String(detail.code) + ':' + String(detail.schemaPath));
      }
    };
    expect(validateGenerated(value).schemaDigest).toBe(current.CURRENT_SCHEMA_DIGEST);
    expect(() => validateGenerated(value, false)).toThrow();
    for (const depth of [1, 2, 3]) {
      for (const mutation of ['order', 'unknown-key', 'scalar-type']) {
        const candidate = JSON.parse(JSON.stringify(value));
        let branch = candidate.typescript.functions.find((item: { name: string }) => item.name === 'outer');
        for (let index = 0; index < depth; index++) branch = branch.nestedFunctions[0];
        const reference = branch.typeParameterReferences[0];
        expect(reference).toEqual({ relation: 'type-parameter-constraint', typeParameter: ['T', 'U', 'V'][depth - 1],
          target: 'TimestampedEntity' });
        branch.typeParameterReferences[0] = mutation === 'order' ? Object.fromEntries(Object.entries(reference).reverse())
          : mutation === 'unknown-key' ? { ...reference, canary: true } : { ...reference, target: 42 };
        expect(() => validateGenerated(candidate), depth + ':' + mutation).toThrow();
      }
    }
  });
  it('validates unresolved local variable type references as type-reference nodes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'current-local-variable-type-')); paths.push(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/local.ts'),
      'export function build() { const options: ts.CompilerOptions = {}; return options; }\n');
    const generated = spawnSync(process.execPath, [path.join(root, 'scripts/generate-codegraph-nanoflow-overlay.mjs'),
      '--root', dir, '--stdout', '--android-import-source', 'local', '--android-function-source', 'local'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    expect(generated.status, generated.stderr).toBe(0);
    const value = JSON.parse(generated.stdout);
    const reference = value.graph.nodes.find((node: { kind: string; name: string }) =>
      node.kind === 'variable' && node.name === 'ts.CompilerOptions');
    expect(reference?.metadata).toEqual({ relation: 'type-reference' });
    const validator = current.createCurrentOverlayValidator({
      expectedProjectRoot: dir.replaceAll('\\', '/'), expectedSourcePolicyDigest: contract.sourcePolicyDigest,
    });
    validator.write(Buffer.from(JSON.stringify(value, null, 2) + '\n'));
    expect(validator.finish().schemaDigest).toBe(current.CURRENT_SCHEMA_DIGEST);
  });
  it('uses one registered current capacity for publication and strict receipt at the exact byte limit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'current-capacity-roundtrip-')); paths.push(dir);
    const bootstrap = require('../../../scripts/codegraph-worktree-bootstrap.cjs');
    const closure = bootstrap.REQUIRED_RUNTIME_CLOSURE.filter((file: string) =>
      file.startsWith('scripts/lib/') || file.startsWith('scripts/contracts/'));
    for (const file of closure) {
      const target = path.join(dir, file); fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(root, file), target);
    }
    const value = overlay(cases[0], dir);
    const format = require('../../../scripts/lib/codegraph-overlay-generation-format.cjs');
    const measured = format.writeGenerationPayload({ overlay: value, generationId: 'g-' + 'b'.repeat(64),
      sequence: '1', openFile: () => ({ write() {}, close() {} }) }).totalBytes;
    const legacyPath = path.join(dir, 'scripts/contracts/codegraph-overlay-generation-v1.json');
    const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8')); legacy.limits.generationBytes = 1;
    fs.writeFileSync(legacyPath, JSON.stringify(legacy, null, 2) + '\n');
    const capacityPath = path.join(dir, 'scripts/contracts/codegraph-overlay-current-capacity.json');
    const capacity = JSON.parse(fs.readFileSync(capacityPath, 'utf8'));
    capacity.generationBytes = measured;
    fs.writeFileSync(capacityPath, JSON.stringify(capacity, null, 2) + '\n');
    const localPublisher = require(path.join(dir, 'scripts/lib/codegraph-overlay-generation-publisher.cjs'));
    const localReader = require(path.join(dir, 'scripts/lib/codegraph-overlay-current-receipt.cjs'));
    const digest = crypto.createHash('sha256').update('fixture').digest('hex');
    const lease = { barrier: { state: 'HELD', owner: 'test', fence: 1, heldEpoch: 0 },
      resource: { state: 'ACTIVE', kind: 'build', resourceId: 'codegraph-overlay-generation', owner: 'test', fence: 1, heldEpoch: 0 } };
    const result = localPublisher.createOverlayGenerationPublisher({ readLeaseEvidence: () => lease,
      transactionId: () => 'tx-' + 'b'.repeat(32) }).publish({ projectRoot: dir, overlay: value,
      publishedAt: '2026-08-03T00:00:00.000Z', configDigest: digest, setupDigest: digest,
      sourceManifestDigest: digest, toolchainDigest: digest, overlaySchemaDigest: current.CURRENT_SCHEMA_DIGEST });
    expect(result.manifest.totalBytes).toBe(measured);
    expect(result.manifest.totalBytes).toBeGreaterThan(legacy.limits.generationBytes);
    const read = localReader.readOverlayCurrentReceipt(dir);
    expect(read, JSON.stringify(read)).toMatchObject({ ok: true });
    expect(read.overlay).toEqual(value);
    expect(read.manifest.totalBytes).toBe(measured);
  });
  it('publishes and reads the historical current digest from only REQUIRED_RUNTIME_CLOSURE', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'current-legacy-closure-')); paths.push(dir);
    const bootstrap = require('../../../scripts/codegraph-worktree-bootstrap.cjs');
    const required = [
      'scripts/contracts/codegraph-overlay-current-legacy-schema.json',
      'scripts/contracts/codegraph-overlay-current-legacy-generation.json',
      'scripts/lib/codegraph-nanoflow-overlay-current-legacy-graph.cjs',
      'scripts/lib/codegraph-nanoflow-overlay-current-legacy-supabase-android.cjs',
      'scripts/lib/codegraph-nanoflow-overlay-current-legacy-typescript.cjs',
    ];
    expect(bootstrap.REQUIRED_RUNTIME_CLOSURE).toEqual(expect.arrayContaining(required));
    const closure = bootstrap.REQUIRED_RUNTIME_CLOSURE.filter((file: string) =>
      file.startsWith('scripts/lib/') || file.startsWith('scripts/contracts/'));
    for (const file of closure) {
      const target = path.join(dir, file); fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(root, file), target);
    }
    const localPublisher = require(path.join(dir, 'scripts/lib/codegraph-overlay-generation-publisher.cjs'));
    const localReader = require(path.join(dir, 'scripts/lib/codegraph-overlay-current-receipt.cjs'));
    const digest = crypto.createHash('sha256').update('fixture').digest('hex');
    const lease = { barrier: { state: 'HELD', owner: 'test', fence: 1, heldEpoch: 0 },
      resource: { state: 'ACTIVE', kind: 'build', resourceId: 'codegraph-overlay-generation', owner: 'test', fence: 1, heldEpoch: 0 } };
    const result = localPublisher.createOverlayGenerationPublisher({ readLeaseEvidence: () => lease,
      transactionId: () => 'tx-' + 'c'.repeat(32) }).publish({ projectRoot: dir, overlay: overlay(cases[0], dir),
      publishedAt: '2026-08-03T00:00:00.000Z', configDigest: digest, setupDigest: digest,
      sourceManifestDigest: digest, toolchainDigest: digest, overlaySchemaDigest: priorCurrentDigest });
    expect(result.current.overlaySchemaDigest).toBe(priorCurrentDigest);
    const read = localReader.readOverlayCurrentReceipt(dir);
    expect(read, JSON.stringify(read)).toMatchObject({ ok: true });
    expect(read.current.overlaySchemaDigest).toBe(priorCurrentDigest);
    expect(read.overlay.graph.nodes[0].metadata).toEqual(cases[0]);
  });
  it('keeps prior metadata-v1 generations registered at their immutable digest', () => {
    const prior = current.selectOverlaySchemaProfile('3d75354f72feb599c53bb3a0b01ba3684d0556028e811f5f4746b60ded15aeb6');
    expect(prior.schema.OVERLAY_V1_SCHEMA_DIGEST).toBe('3d75354f72feb599c53bb3a0b01ba3684d0556028e811f5f4746b60ded15aeb6');
    expect(current.CURRENT_EXTENSION_ID).toBe('nanoflow-current-metadata/2');
  });
  it('rejects unregistered schema digest and preserves predecessor identity', () => {
    expect(() => current.selectOverlaySchemaProfile('f'.repeat(64))).toThrow('unregistered');
    expect(predecessor.OVERLAY_V1_SCHEMA_DIGEST).toBe('0cf35177cabc7261e0d8aa7040d083acc4c5c5c03a3c966a19982d35192a9e22');
  });
  const roundTrips = [
    ...cases.map(metadata => ({ metadata, schemaDigest: current.CURRENT_SCHEMA_DIGEST })),
    { metadata: cases[0], schemaDigest: priorCurrentDigest },
  ];
  it.each(roundTrips)('publishes and strictly reads back $metadata.relation for schema $schemaDigest', ({ metadata, schemaDigest }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'current-metadata-extension-')); paths.push(dir);
    const digest = crypto.createHash('sha256').update('fixture').digest('hex');
    const lease = { barrier: { state: 'HELD', owner: 'test', fence: 1, heldEpoch: 0 },
      resource: { state: 'ACTIVE', kind: 'build', resourceId: 'codegraph-overlay-generation', owner: 'test', fence: 1, heldEpoch: 0 } };
    const result = publisher.createOverlayGenerationPublisher({ readLeaseEvidence: () => lease,
      transactionId: () => 'tx-' + 'a'.repeat(32) }).publish({ projectRoot: dir, overlay: overlay(metadata, dir),
      publishedAt: '2026-08-03T00:00:00.000Z', configDigest: digest, setupDigest: digest,
      sourceManifestDigest: digest, toolchainDigest: digest, overlaySchemaDigest: schemaDigest });
    expect(result.current.overlaySchemaDigest).toBe(schemaDigest);
    const read = reader.readOverlayCurrentReceipt(dir);
    expect(read, JSON.stringify(read)).toMatchObject({ ok: true });
    expect(read.overlay.graph.nodes[0].metadata).toEqual(metadata);
    expect(read.current.compatibilityDigest).toBe(result.current.compatibilityDigest);
    const currentPath = path.join(dir, '.codegraph/nanoflow-generations/CURRENT.json');
    const wrongProfile = { ...result.current, overlaySchemaDigest: predecessor.OVERLAY_V1_SCHEMA_DIGEST };
    const canonicalBytes = require('../../../scripts/lib/codegraph-overlay-generation-format.cjs').canonicalControlBytes;
    fs.writeFileSync(currentPath, canonicalBytes(wrongProfile));
    expect(reader.readOverlayCurrentReceipt(dir)).toMatchObject({ ok: false, errorCode: 'CURRENT_INVALID' });
  });
});
