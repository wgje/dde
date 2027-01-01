import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);
const schemas = require('../../../scripts/lib/codegraph-overlay-current-schema.cjs');
const sourcePolicy = require('../../../scripts/contracts/codegraph-nanoflow-overlay-v1.json').sourcePolicyDigest;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function generate(source: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-lazy-route-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'src/app'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/app/app.routes.ts'), source);
  fs.writeFileSync(path.join(root, 'src/app/lazy.routes.ts'), 'export default [];\n');
  const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/generate-codegraph-nanoflow-overlay.mjs'), '--root', root, '--stdout'], {
    cwd: repoRoot, encoding: 'utf8', timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, NANOFLOW_CODEGRAPH_ANDROID_IMPORT_SOURCE_DEFAULT: 'local', NANOFLOW_CODEGRAPH_ANDROID_FUNCTION_SOURCE_DEFAULT: 'local' },
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return { root, result, overlay: JSON.parse(result.stdout) };
}

describe('CodeGraph Angular routes and callable properties', { timeout: 20_000 }, () => {
  it('validates matcher guards, method-local interfaces and nested type references in one graph', () => {
    const { root, result, overlay } = generate([
      "import { Routes } from '@angular/router';",
      'export function canOpen() { return true; }',
      'export const routes: Routes = [{ matcher: matchWorkspace, canActivate: [canOpen], component: Workspace }];',
      'export class Workspace {',
      '  render() { interface State { title: string; } const item: State = { title: "" }; return item; }',
      '}',
      'export function selectFields() { return query.select("id,content"); }',
      'export function outer() { function inner() { function read() { const a: Workspace = new Workspace(); return a; } } }',
    ].join('\n'));
    const options = { expectedProjectRoot: root, expectedSourcePolicyDigest: sourcePolicy };
    const current = schemas.createCurrentOverlayValidator(options);
    current.write(Buffer.from(result.stdout));
    expect(current.finish().schemaDigest).toBe(schemas.CURRENT_SCHEMA_DIGEST);
    expect(overlay.graph.edges).toContainEqual(expect.objectContaining({
      metadata: { relation: 'angular-route-guard', guardKind: 'canActivate' },
    }));
  });

  it('keeps a componentless default child and a documented generic callback in a validated generation', () => {
    const { root, result, overlay } = generate([
      "import { Routes } from '@angular/router';",
      "export const routes: Routes = [{ path: '', pathMatch: 'full', children: [] }];",
      'export interface QueueOptions {',
      '  /** Serializes pending mutations. */',
      '  runQueueMutation?: <T>(mutation: () => Promise<T>) => Promise<T>;',
      '}',
    ].join('\n'));
    expect(overlay.graph.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'method', name: 'runQueueMutation', typeParameters: ['T'], docstring: expect.any(String) }),
      expect.objectContaining({ kind: 'route', metadata: { framework: 'angular', path: '', pathMatch: 'full' } }),
    ]));
    const options = { expectedProjectRoot: root, expectedSourcePolicyDigest: sourcePolicy };
    const current = schemas.createCurrentOverlayValidator(options);
    current.write(Buffer.from(result.stdout));
    expect(current.finish().schemaDigest).toBe(schemas.CURRENT_SCHEMA_DIGEST);
    const previous = schemas.selectOverlaySchemaProfile('222496a036aa13d43dc3cc065bf60d9b22ca7ff4eaf7d7b2d6f76d0517f75ce6');
    const frozen = previous.schema.createOverlayV1Validator(options);
    expect(() => { frozen.write(Buffer.from(result.stdout)); frozen.finish(); }).toThrow();
  });

  it('keeps an unnamed lazy module endpoint without inventing an exported symbol', () => {
    const { root, result, overlay } = generate(
      "import { Routes } from '@angular/router';\nexport const routes: Routes = [{path:'lazy',loadChildren:()=>import('./lazy.routes')}];\n",
    );
    const endpoint = overlay.graph.nodes.find((node: {id: string}) => node.id === 'file:src/app/lazy.routes.ts:src/app/lazy.routes.ts');
    expect(endpoint.metadata).toEqual({ relation: 'route-target', framework: 'angular', path: 'lazy' });
    expect(Object.keys(endpoint.metadata)).toEqual(['relation', 'framework', 'path']);
    const options = { expectedProjectRoot: root, expectedSourcePolicyDigest: sourcePolicy };
    const current = schemas.createCurrentOverlayValidator(options);
    current.write(Buffer.from(result.stdout));
    expect(current.finish().schemaDigest).toBe(schemas.CURRENT_SCHEMA_DIGEST);
    const previous = schemas.selectOverlaySchemaProfile('3d75354f72feb599c53bb3a0b01ba3684d0556028e811f5f4746b60ded15aeb6');
    const legacyValidator = previous.schema.createOverlayV1Validator(options);
    expect(() => { legacyValidator.write(Buffer.from(result.stdout)); legacyValidator.finish(); }).toThrow();
    expect(overlay.graph.edges).toEqual(expect.arrayContaining([expect.objectContaining({
      source: 'route:src/app/app.routes.ts:lazy', target: endpoint.id,
      metadata: expect.objectContaining({relation: 'route', path: 'lazy'}),
    })]));
  });
});
