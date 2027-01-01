import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { processModulePreload } = require('../../../scripts/inject-modulepreload.cjs');

const tempRoots: string[] = [];

function writeFile(filepath: string, content: string): void {
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  fs.writeFileSync(filepath, content);
}

function createDistFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-modulepreload-'));
  const distDir = path.join(root, 'browser');
  tempRoots.push(root);

  writeFile(
    path.join(distDir, 'index.html'),
    `<!doctype html>
<html>
<head>
  <script>window.__NANOFLOW_BOOT_FLAGS__ = { STRICT_MODULEPRELOAD_V2: false };</script>
  <link rel="modulepreload" href="/old-preload.js">
</head>
<body>
  <script type="module" src="polyfills-XYZ999.js"></script>
  <script type="module" src="main-ABC123.js"></script>
</body>
</html>`,
  );
  writeFile(
    path.join(distDir, 'launch.html'),
    `<!doctype html>
<html>
<head>
  <meta name="nanoflow-launch-mode" content="bootstrap-alias">
</head>
<body>
  <script>history.replaceState(null, '', '/');</script>
  <script>window.__NANOFLOW_BOOT_FLAGS__ = { STRICT_MODULEPRELOAD_V2: false };</script>
  <app-root></app-root>
  <script>window.addEventListener('nanoflow:boot-stage', function() {});</script>
  <script type="module" src="polyfills-XYZ999.js"></script>
  <script type="module" src="main-ABC123.js"></script>
</body>
</html>`,
  );

  writeFile(
    path.join(distDir, 'main-ABC123.js'),
    [
      'import("./chunk-shared.js");',
      'import("./chunk-text-view.js");',
      'import("./chunk-workspace.js");',
      'import("./chunk-flow-view.js");',
      '',
    ].join('\n'),
  );
  writeFile(path.join(distDir, 'polyfills-XYZ999.js'), 'export const polyfills = true;');
  writeFile(path.join(distDir, 'chunk-shared.js'), 'export const SharedStartupDependency = true;');
  writeFile(path.join(distDir, 'chunk-text-view.js'), 'export const TextViewComponent = true;');
  writeFile(path.join(distDir, 'chunk-workspace.js'), 'export const WorkspaceShellComponent = true;');
  writeFile(path.join(distDir, 'chunk-flow-view.js'), 'export const FlowViewComponent = true;');

  return distDir;
}

describe('inject-modulepreload', () => {
  it('runs the exact storage authority after the origin gate without a blocking fetch in either entry', () => {
    const distDir = createDistFixture();
    const asset = 'assets/auth-canonical-storage-bootstrap-v1.js';
    const script = 'window.authority = "$&";';
    writeFile(path.join(distDir, asset), script);
    const pages = ['index.html', 'launch.html'].map(file => path.join(distDir, file));
    for (const page of pages) {
      const before = fs.readFileSync(page, 'utf8');
      writeFile(page, before.replace('<head>', '<head><script id="canonical-origin-gate"></script><script src="/' + asset + '"></script>'));
    }
    processModulePreload({ distDir });
    for (const page of pages) {
      const html = fs.readFileSync(page, 'utf8');
      expect(html).not.toContain('src="/' + asset + '"');
      const position = html.indexOf('window.authority');
      expect(position).toBeGreaterThan(html.indexOf('canonical-origin-gate'));
      expect(position).toBeLessThan(html.indexOf('rel="modulepreload"'));
      const inline = html.slice(position, html.indexOf('</script>', position));
      const window = { authority: '' };
      vm.runInNewContext(inline, { window });
      expect(window.authority).toBe('$&');
    }
  });

  it('prioritizes the actual application bootstrap over optional imports in main', () => {
    const distDir = createDistFixture();
    writeFile(path.join(distDir, 'main-ABC123.js'), 'import("./chunk-idle.js");import("./chunk-app.js");');
    writeFile(path.join(distDir, 'chunk-idle.js'), 'export const webVitals = true;');
    writeFile(path.join(distDir, 'chunk-app.js'), 'export const app = 1;');
    writeFile(path.join(distDir, '../stats.json'), JSON.stringify({ outputs: {
      'main-ABC123.js': { entryPoint: 'main.ts', imports: [
        { kind: 'dynamic-import', path: 'chunk-idle.js' },
        { kind: 'dynamic-import', path: 'chunk-app.js' },
      ] },
      'chunk-idle.js': { entryPoint: 'src/services/web-vitals.service.ts' },
      'chunk-app.js': { entryPoint: 'src/app.component.ts' },
    } }));
    const { selected } = processModulePreload({ distDir, maxCriticalPreloads: 1 });
    expect(selected).toEqual(['chunk-app.js']);
  });

  afterEach(() => {
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('injects entry preloads into both startup documents while omitting route component chunks', () => {
    const distDir = createDistFixture();

    processModulePreload({ distDir, maxCriticalPreloads: 10 });
    const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    const launchHtml = fs.readFileSync(path.join(distDir, 'launch.html'), 'utf8');

    expect(indexHtml).toContain('/main-ABC123.js');
    expect(indexHtml).toContain('/polyfills-XYZ999.js');
    expect(indexHtml).toContain('/chunk-shared.js');
    expect(indexHtml).not.toContain('/chunk-text-view.js');
    expect(indexHtml).not.toContain('/chunk-workspace.js');
    expect(indexHtml).not.toContain('/chunk-flow-view.js');
    expect(indexHtml).not.toContain('/old-preload.js');

    expect(launchHtml).toContain('/main-ABC123.js');
    expect(launchHtml).toContain('/polyfills-XYZ999.js');
    expect(launchHtml).toContain('/chunk-shared.js');
    expect(launchHtml).not.toContain('/chunk-text-view.js');
    expect(launchHtml).not.toContain('/chunk-workspace.js');
    expect(launchHtml).not.toContain('/chunk-flow-view.js');
  });
});
