import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

function readWorkspaceFile(filePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), filePath), 'utf8');
}

describe('run-test-matrix scheduler contracts', () => {
  it('propagates dependency failures until no pending segment can inherit the failure', () => {
    const source = readWorkspaceFile('scripts/run-test-matrix.cjs');

    expect(source).toMatch(/while\s*\(\s*markDependencyFailures\(/);
  });

  it('marks unrunnable pending segments instead of leaving the pool promise unresolved', () => {
    const source = readWorkspaceFile('scripts/run-test-matrix.cjs');

    expect(source).toContain('markUnrunnablePendingTasks');
    expect(source).toContain('blocked_dependency_unresolved');
  });

  it('splits large Vitest file lists before spawning to avoid Windows command length limits', () => {
    const source = readWorkspaceFile('scripts/run-test-matrix.cjs');

    expect(source).toContain('MAX_VITEST_FILES_PER_SEGMENT');
    expect(source).toContain('pushSegmentChunks');
    expect(source).toContain("segmentName: `${segmentName}-${String(index + 1).padStart(2, '0')}`");
  });
});

describe('run-test-matrix Vitest cache isolation contract', () => {
  it('assigns each spawned Vitest segment an isolated transform cache directory', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');
    const vitestConfigSource = readWorkspaceFile('vitest.config.mts');

    expect(vitestConfigSource).toContain('process.env.VITEST_CACHE_DIR');
    expect(matrixSource).toContain('VITEST_CACHE_DIR');
    expect(matrixSource).toContain('buildVitestCacheDir');
    expect(matrixSource).toContain('fs.rmSync(vitestCacheDir, { recursive: true, force: true })');
  });

  it('keeps heavy node-lane specs isolated from shared transform and prototype pollution', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');
    const nodeMinimalConfig = matrixSource.match(
      /\[LANE_NAMES\.nodeMinimal\]:\s*\{[\s\S]*?forceIsolateFiles:\s*\[([\s\S]*?)\]/,
    )?.[1] ?? '';

    expect(nodeMinimalConfig).toContain("'src/app/core/shell/workspace-shell-sidebar-resize-delegation.spec.ts'");
    expect(nodeMinimalConfig).toContain("'src/app/core/shell/workspace-shell-startup-entry-intent.factory.spec.ts'");
    expect(nodeMinimalConfig).toContain("'src/workspace-shell.component.spec.ts'");
  });

  it('automatically isolates specs that reset the shared module registry', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');

    expect(matrixSource).toContain('moduleRegistryMutationPattern');
    expect(matrixSource).toContain('requiresModuleRegistryIsolation(file)');
    expect(matrixSource).toMatch(
      /forcedIsolateSet\.has\(file\)\s*\|\|\s*requiresModuleRegistryIsolation\(file\)/,
    );
  });

  it('runs CodeGraph overlay specs as an exclusive segment outside other lanes', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');
    const nodeMinimalConfig = matrixSource.match(
      /\[LANE_NAMES\.nodeMinimal\]:\s*\{[\s\S]*?exclusiveFiles:\s*\[([\s\S]*?)\]/,
    )?.[1] ?? '';

    expect(nodeMinimalConfig).toContain("'src/tests/scripts/codegraph-nanoflow-overlay.spec.ts'");
    expect(nodeMinimalConfig).toContain(
      "'src/tests/scripts/codegraph-nanoflow-overlay-source-boundaries.spec.ts'",
    );
    expect(matrixSource).toContain("segmentName: 'exclusive'");
    expect(matrixSource).toContain('exclusiveActive');
  });

  it('keeps specs that use TestBed through helpers in the TestBed service lane', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');

    expect(matrixSource).toContain("'src/services/dock-cloud-sync.service.spec.ts'");
    expect(matrixSource).toContain('LANE_NAMES.testbedService');
  });

  it('classifies specs that instantiate browser event constructors into a DOM lane', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');
    const domPattern = matrixSource.match(/const domPattern = \/([^\n]+)\//)?.[1] ?? '';

    expect(domPattern).toContain('MouseEvent');
    expect(domPattern).toContain('PointerEvent');
  });

  it('keeps stateful DockCloudSync TestBed specs out of the shared service segment', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');
    const testbedServiceConfig = matrixSource.match(
      /\[LANE_NAMES\.testbedService\]:\s*\{[\s\S]*?forceIsolateFiles:\s*\[([\s\S]*?)\]/,
    )?.[1] ?? '';

    expect(testbedServiceConfig).toContain("'src/services/dock-cloud-sync.service.spec.ts'");
  });

  it('keeps high-state DockEngine TestBed specs out of the shared service segment', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');
    const testbedServiceConfig = matrixSource.match(
      /\[LANE_NAMES\.testbedService\]:\s*\{[\s\S]*?forceIsolateFiles:\s*\[([\s\S]*?)\]/,
    )?.[1] ?? '';

    expect(testbedServiceConfig).toContain("'src/services/dock-engine.service.spec.ts'");
  });

  it('keeps touch-listener service specs out of the shared service segment', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');
    const testbedServiceConfig = matrixSource.match(
      /\[LANE_NAMES\.testbedService\]:\s*\{[\s\S]*?forceIsolateFiles:\s*\[([\s\S]*?)\]/,
    )?.[1] ?? '';

    expect(testbedServiceConfig).toContain("'src/app/features/flow/services/flow-touch.service.spec.ts'");
  });

  it('keeps snapshot persistence TestBed specs out of the shared service segment', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');
    const testbedServiceConfig = matrixSource.match(
      /\[LANE_NAMES\.testbedService\]:\s*\{[\s\S]*?forceIsolateFiles:\s*\[([\s\S]*?)\]/,
    )?.[1] ?? '';

    expect(testbedServiceConfig).toContain("'src/services/dock-snapshot-persistence.service.spec.ts'");
  });

  it('keeps high-state TaskSyncOperations TestBed specs out of the shared service segment', () => {
    const matrixSource = readWorkspaceFile('scripts/run-test-matrix.cjs');
    const testbedServiceConfig = matrixSource.match(
      /\[LANE_NAMES\.testbedService\]:\s*\{[\s\S]*?forceIsolateFiles:\s*\[([\s\S]*?)\]/,
    )?.[1] ?? '';

    expect(testbedServiceConfig).toContain("'src/app/core/services/sync/task-sync-operations.service.spec.ts'");
  });
});


describe('run-test-matrix executable classification', () => {
  const require = createRequire(import.meta.url);
  const matrix = require(path.join(process.cwd(), 'scripts/run-test-matrix.cjs')) as {
    classifyAllFiles(files: string[], overrides: Record<string, string>, root?: string): Map<string, string>;
  };
  it('traces indirect helper TestBed use instead of assigning the IndexedDB adapter to node', () => {
    const file = 'src/services/data-safety-indexeddb-adapter.spec.ts';
    expect(readWorkspaceFile(file)).not.toMatch(/\bTestBed\b/);
    expect(matrix.classifyAllFiles([file], {}).get(file)).toBe('lane_testbed_service');
  });
});


describe('run-test-matrix runtime helper import closure', () => {
  const roots: string[] = [];
  const require = createRequire(import.meta.url);
  const matrix = require(path.join(process.cwd(), 'scripts/run-test-matrix.cjs')) as {
    classifyAllFiles(files: string[], overrides: Record<string, string>, root: string): Map<string, string>;
  };
  afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
  function fixture(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-matrix-helper-classification-'));
    roots.push(root);
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
    return root;
  }
  it('traces multi-hop runtime imports and re-exports with cycles', () => {
    const root = fixture({
      'entry.spec.ts': "import { register } from './bridge'; register();",
      'bridge.ts': "export { register } from './helpers';",
      'helpers.ts': "import './bridge'; import { TestBed as Bed } from '@angular/core/testing'; export function register() { Bed.configureTestingModule({}); }",
    });
    expect(matrix.classifyAllFiles(['entry.spec.ts'], {}, root).get('entry.spec.ts')).toBe('lane_testbed_service');
  });
  it.each(["import type { Fixture } from './helpers';", "import { type Fixture } from './helpers';", "export type { Fixture } from './helpers';", "export { type Fixture } from './helpers';"])(
    'keeps type-only declarations and comment/string import decoys from adding dependencies: %s', declaration => {
    const root = fixture({
      'entry.spec.ts': declaration + " // import './helpers';\nconst text = \"import './helpers';\";",
      'helpers.ts': "import { TestBed } from '@angular/core/testing'; export type Fixture = typeof TestBed;",
    });
    expect(matrix.classifyAllFiles(['entry.spec.ts'], {}, root).get('entry.spec.ts')).toBe('lane_node_minimal');
  });
  it.each([
    `export function register() { return ["import { TestBed } from '@angular/core/testing';", "TestBed.createComponent(View);"].join('\n'); }`,
    `// TestBed.createComponent(View)\nexport function register() { return 'TestBed'; }`,
    `import type { TestBed } from '@angular/core/testing'; export function register() { const createComponent = () => 1; return createComponent(); }`,
  ])('ignores fixture strings, comments and type-only TestBed in runtime helpers: %s', helper => {
    const root = fixture({ 'entry.spec.ts': "import { register } from './helper'; register();", 'helper.ts': helper });
    expect(matrix.classifyAllFiles(['entry.spec.ts'], {}, root).get('entry.spec.ts')).toBe('lane_node_minimal');
  });
  it.each([
    "import { TestBed as Bed } from '@angular/core/testing'; Bed.createComponent(View);",
    "import * as testing from '@angular/core/testing'; testing.TestBed.createComponent(View);",
  ])('recognizes actual aliased and namespace TestBed runtime component calls: %s', helper => {
    const root = fixture({ 'entry.spec.ts': "import './helper';", 'helper.ts': helper });
    expect(matrix.classifyAllFiles(['entry.spec.ts'], {}, root).get('entry.spec.ts')).toBe('lane_testbed_component');
  });
  it('recognizes a runtime TestBed binding passed to an initializer without method access', () => {
    const root = fixture({ 'entry.spec.ts': "import { TestBed as Bed } from '@angular/core/testing'; initialize(Bed);" });
    expect(matrix.classifyAllFiles(['entry.spec.ts'], {}, root).get('entry.spec.ts')).toBe('lane_testbed_service');
  });
  it('does not promote real service setup due to unrelated createComponent names or type annotations', () => {
    const root = fixture({ 'entry.spec.ts': "import { TestBed, type ComponentFixture } from '@angular/core/testing'; TestBed.configureTestingModule({}); const createComponent = () => 1; createComponent(); let value: ComponentFixture<View>;" });
    expect(matrix.classifyAllFiles(['entry.spec.ts'], {}, root).get('entry.spec.ts')).toBe('lane_testbed_service');
  });
  it('keeps generated TestBed fixture source in the real overlay tooling suite outside initialized Angular lanes', () => {
    const file = 'src/tests/scripts/codegraph-nanoflow-overlay.spec.ts';
    expect(matrix.classifyAllFiles([file], {}, process.cwd()).get(file)).toBe('lane_node_minimal');
    expect(matrix.classifyAllFiles(['src/services/data-safety-indexeddb-adapter.spec.ts'], {}, process.cwd()).get('src/services/data-safety-indexeddb-adapter.spec.ts')).toBe('lane_testbed_service');
  });

  it('honors explicit existing lane overrides and propagates component helper evidence', () => {
    const root = fixture({
      'entry.spec.ts': "import('./helpers');",
      'helpers.ts': "import { TestBed } from '@angular/core/testing'; TestBed.createComponent(View);",
    });
    expect(matrix.classifyAllFiles(['entry.spec.ts'], {}, root).get('entry.spec.ts')).toBe('lane_testbed_component');
    expect(matrix.classifyAllFiles(['entry.spec.ts'], { 'entry.spec.ts': 'lane_browser_minimal' }, root).get('entry.spec.ts')).toBe('lane_browser_minimal');
  });

  it('routes widget bootstrap specs with transitive createApplication use to the Angular service lane', () => {
    const files = [
      'src/widget-bootstrap/widget-bootstrap-entry.spec.ts',
      'src/widget-bootstrap/widget-bootstrap-protocol.client.spec.ts',
      'src/widget-bootstrap/widget-bootstrap-runtime.spec.ts',
    ];
    const lanes = matrix.classifyAllFiles(files, {}, process.cwd());

    for (const file of files) {
      expect(lanes.get(file), file).toBe('lane_testbed_service');
    }
  });

  it('traces createApplication and bootstrapApplication runtime use across local imports and cycles', () => {
    const root = fixture({
      'entry.spec.ts': "import { boot } from './bridge'; boot();",
      'bridge.ts': "export { boot } from './helpers';",
      'helpers.ts': "import './bridge'; import * as browser from '@angular/platform-browser'; export function boot() { return browser.createApplication({}); }",
      'aliased.spec.ts': "import { createApplication as createAngularApplication } from '@angular/platform-browser'; createAngularApplication({});",
      'bootstrap.spec.ts': "import { bootstrapApplication } from '@angular/platform-browser'; bootstrapApplication(null as never);",
      'passed.spec.ts': "import { createApplication } from '@angular/platform-browser'; initialize(createApplication);",
      'reexport.spec.ts': "import { createApplication } from './angular-bridge'; createApplication({});",
      'angular-bridge.ts': "export { createApplication } from '@angular/platform-browser';",
      'binding-reexport.spec.ts': "import { createApplication } from './binding-bridge'; createApplication({});",
      'binding-bridge.ts': "import { createApplication } from '@angular/platform-browser'; export { createApplication };",
    });
    const files = [
      'entry.spec.ts',
      'aliased.spec.ts',
      'bootstrap.spec.ts',
      'passed.spec.ts',
      'reexport.spec.ts',
      'binding-reexport.spec.ts',
    ];
    const lanes = matrix.classifyAllFiles(files, {}, root);

    for (const file of files) {
      expect(lanes.get(file), file).toBe('lane_testbed_service');
    }
  });

  it('does not classify type-only, string, comment, or unrelated local createApplication names as Angular bootstrap', () => {
    const root = fixture({
      'type-only.spec.ts': "import type { createApplication } from '@angular/platform-browser'; type Bootstrap = typeof createApplication;",
      'decoy.spec.ts': "// import { createApplication } from '@angular/platform-browser';\nconst text = \"createApplication({})\";\nfunction createApplication() { return {}; }\ncreateApplication();\nconst platform = { createApplication() { return {}; } }; platform.createApplication();",
      'local.spec.ts': "import { createApplication } from './local'; createApplication();",
      'local.ts': "export function createApplication() { return {}; }",
    });
    const files = ['type-only.spec.ts', 'decoy.spec.ts', 'local.spec.ts'];
    const lanes = matrix.classifyAllFiles(files, {}, root);

    for (const file of files) {
      expect(lanes.get(file), file).toBe('lane_node_minimal');
    }
  });

  it('keeps createApplication specs under component paths in the Angular component lane', () => {
    const root = fixture({
      'src/app/features/demo/components/bootstrap.spec.ts': "import { createApplication } from '@angular/platform-browser'; createApplication({});",
    });
    expect(matrix.classifyAllFiles(
      ['src/app/features/demo/components/bootstrap.spec.ts'],
      {},
      root,
    ).get('src/app/features/demo/components/bootstrap.spec.ts')).toBe('lane_testbed_component');
  });
});
