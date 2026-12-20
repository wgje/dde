import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  getHomeModulePrewarmChunkFiles,
  getServiceWorkerPreloadChunkFile,
  getStartupFirstScreenLeafChunkFiles,
  isDeferredWebVitalsChunk,
  isHomeModulePrewarmRoute,
  processModulePreload,
} = require('../../../scripts/inject-modulepreload.cjs');

const tempRoots: string[] = [];

function writeFile(filepath: string, content: string): void {
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  fs.writeFileSync(filepath, content);
}

function readHomeModulePrewarmScript(html: string): string | null {
  return html.match(
    /<script\b[^>]*\bdata-nanoflow-home-prewarm\b[^>]*>[\s\S]*?<\/script>/i,
  )?.[0] ?? null;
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
  afterEach(() => {
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('preloads awaited service-worker instead of idle Web Vitals within eight links', () => {
    const distDir = createDistFixture();
    const root = path.dirname(distDir);
    writeFile(
      path.join(root, 'stats.json'),
      JSON.stringify({
        outputs: {
          'main-ABC123.js': {
            imports: [
              { kind: 'dynamic-import', path: 'chunk-shared.js' },
              { kind: 'dynamic-import', path: 'chunk-home-route.js' },
              { kind: 'dynamic-import', path: 'chunk-web-vitals.js' },
              { kind: 'dynamic-import', path: 'chunk-service-worker.js' },
              { kind: 'dynamic-import', path: 'chunk-router.js' },
              { kind: 'dynamic-import', path: 'chunk-app-component.js' },
            ],
            inputs: { 'main.ts': { bytesInOutput: 128 } },
          },
          'chunk-home-route.js': {
            bytes: 4096,
            imports: [
              { kind: 'dynamic-import', path: 'chunk-text-view.js' },
              { kind: 'dynamic-import', path: 'chunk-sidebar-panel.js' },
              { kind: 'dynamic-import', path: 'chunk-flow-view.js' },
            ],
            inputs: {
              'src/app.routes.ts': { bytesInOutput: 256 },
              'src/workspace-shell.component.ts': { bytesInOutput: 512 },
              'src/app/core/shell/project-shell.component.ts': { bytesInOutput: 512 },
              'src/app/core/shell/deferred-flow-view.component.ts': { bytesInOutput: 128 },
              'src/app/core/shell/deferred-parking-dock.component.ts': { bytesInOutput: 64 },
              'src/app/core/shell/deferred-parking-notice.component.ts': { bytesInOutput: 64 },
            },
          },
          'chunk-text-view.js': {
            bytes: 128 * 1024,
            inputs: {
              'src/app/features/text/components/text-view.component.ts': { bytesInOutput: 2048 },
            },
          },
          'chunk-sidebar-panel.js': {
            bytes: 32 * 1024,
            imports: [],
            inputs: {
              'src/app/core/shell/workspace-sidebar-panel.component.ts': { bytesInOutput: 1024 },
            },
          },
          'chunk-flow-view.js': {
            bytes: 4096,
            imports: [],
            inputs: {
              'src/app/features/flow/components/flow-view.component.ts': { bytesInOutput: 1024 },
            },
          },
          'chunk-web-vitals.js': {
            bytes: 10 * 1024,
            imports: [],
            inputs: {
              'src/services/web-vitals.service.ts': { bytesInOutput: 1024 },
              'node_modules/web-vitals/dist/web-vitals.js': { bytesInOutput: 8192 },
            },
          },
          'chunk-service-worker.js': {
            bytes: 240,
            imports: [
              { kind: 'import-statement', path: 'chunk-service-worker-runtime.js' },
            ],
            inputs: {},
          },
          'chunk-service-worker-runtime.js': {
            bytes: 5635,
            imports: [],
            inputs: {
              'node_modules/@angular/service-worker/fesm2022/service-worker.mjs': {
                bytesInOutput: 5635,
              },
            },
          },
          'chunk-router.js': {
            bytes: 2048,
            imports: [],
            inputs: {},
          },
          'chunk-app-component.js': {
            bytes: 1024,
            imports: [],
            inputs: {
              'src/app.component.ts': { bytesInOutput: 1024 },
            },
          },
        },
      }),
    );
    writeFile(path.join(distDir, 'chunk-home-route.js'), 'export const routes = [];');
    writeFile(path.join(distDir, 'chunk-sidebar-panel.js'), 'export const WorkspaceSidebarPanelComponent = true;');
    writeFile(
      path.join(distDir, 'chunk-web-vitals.js'),
      `export const WebVitalsService = true;/*${'w'.repeat(10 * 1024)}*/`,
    );
    writeFile(
      path.join(distDir, 'chunk-service-worker.js'),
      'export { ServiceWorkerModule, SwUpdate, provideServiceWorker } from "./chunk-service-worker-runtime.js";',
    );
    writeFile(
      path.join(distDir, 'chunk-service-worker-runtime.js'),
      'export const ServiceWorkerModule = true;',
    );
    writeFile(
      path.join(distDir, 'chunk-router.js'),
      `export const RouterRuntime = true;/*${'r'.repeat(2048)}*/`,
    );
    writeFile(
      path.join(distDir, 'chunk-app-component.js'),
      `export const AppComponent = true;/*${'c'.repeat(1024)}*/`,
    );

    expect(getStartupFirstScreenLeafChunkFiles(distDir)).toEqual([
      'chunk-text-view.js',
      'chunk-sidebar-panel.js',
    ]);
    expect(getHomeModulePrewarmChunkFiles(distDir)).toEqual([
      'chunk-home-route.js',
      'chunk-text-view.js',
    ]);
    expect(getServiceWorkerPreloadChunkFile(distDir)).toBe('chunk-service-worker.js');
    expect(isDeferredWebVitalsChunk('chunk-web-vitals.js', distDir)).toBe(true);
    expect(isDeferredWebVitalsChunk('chunk-service-worker.js', distDir)).toBe(false);

    processModulePreload({ distDir, maxCriticalPreloads: 6 });
    const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    const linkCount = (html.match(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi) || []).length;
    const script = readHomeModulePrewarmScript(html);

    expect(html).toContain('/chunk-home-route.js');
    expect(html).toContain('/chunk-text-view.js');
    expect(html).toContain('/chunk-sidebar-panel.js');
    expect(html).toContain('/chunk-service-worker.js');
    expect(html).not.toContain('/chunk-web-vitals.js');
    expect(html).not.toContain('/chunk-flow-view.js');
    expect(html).not.toContain('/chunk-workspace.js');
    expect(linkCount).toBe(8);
    expect(script).not.toBeNull();
    expect(script).toContain('type="module"');
    expect(script).toContain('async');
    expect(script).toContain("import('/chunk-home-route.js').catch(");
    expect(script).toContain("import('/chunk-text-view.js').catch(");
    expect(script).not.toContain("import('/chunk-service-worker.js')");
    expect(script).not.toContain("import('/chunk-web-vitals.js')");
    expect(script).not.toContain("import('/chunk-sidebar-panel.js')");
    expect(script).not.toContain("import('/chunk-flow-view.js')");
    expect(script?.length ?? Infinity).toBeLessThan(1400);

    const lastLinkIndex = html.lastIndexOf('<link rel="modulepreload"');
    expect(html.indexOf(script ?? '')).toBeGreaterThan(lastLinkIndex);
    const launchHtml = fs.readFileSync(path.join(distDir, 'launch.html'), 'utf8');
    const launchScript = readHomeModulePrewarmScript(launchHtml);
    expect(launchScript).toEqual(script);
    expect(launchScript).toContain("import('/chunk-home-route.js').catch(");
    expect(launchScript).toContain("import('/chunk-text-view.js').catch(");

    processModulePreload({ distDir, maxCriticalPreloads: 6 });
    const rerunHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    expect(
      (rerunHtml.match(/data-nanoflow-home-prewarm/g) || []).length,
    ).toBe(1);
    expect(
      (rerunHtml.match(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi) || []).length,
    ).toBe(linkCount);
    expect(
      (rerunHtml.match(/critical-path modulepreload/g) || []).length,
    ).toBe(1);

    for (const htmlFile of ['index.html', 'launch.html']) {
      const htmlPath = path.join(distDir, htmlFile);
      writeFile(
        htmlPath,
        fs.readFileSync(htmlPath, 'utf8').replace(
          'STRICT_MODULEPRELOAD_V2: false',
          'STRICT_MODULEPRELOAD_V2: true',
        ),
      );
    }
    processModulePreload({ distDir, maxCriticalPreloads: 6 });
    for (const htmlFile of ['index.html', 'launch.html']) {
      const strictHtml = fs.readFileSync(path.join(distDir, htmlFile), 'utf8');
      expect(strictHtml).not.toContain('rel="modulepreload"');
      expect(strictHtml).not.toContain('data-nanoflow-home-prewarm');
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
    expect(readHomeModulePrewarmScript(indexHtml)).toBeNull();
    expect(readHomeModulePrewarmScript(launchHtml)).toBeNull();
  });

  it.each([
    ['/', '', '', false, true],
    ['/', '', '#/projects', false, true],
    ['/', '', '#/projects/project-1/text?entry=widget', false, true],
    ['/projects', '', '', false, true],
    ['/projects/project-1/flow', '', '', false, true],
    ['/auth/callback', '', '', false, false],
    ['/', '', '#/auth/callback?code=secret', false, false],
    ['/', '?code=secret', '', false, false],
    ['/', '', '#access_token=secret', false, false],
    ['/', '', '#accessToken=secret', false, false],
    ['/', '?error=access_denied', '', false, false],
    ['/dev-preview/text', '', '', false, false],
    ['/', '', '#/dev-preview/text', false, false],
    ['/', '', '', true, false],
    ['/projects-archive', '', '', false, false],
  ] as const)(
    'gates home module prewarm for pathname=%s search=%s hash=%s directPreview=%s',
    (pathname, search, hash, directPreview, expected) => {
      expect(isHomeModulePrewarmRoute(pathname, search, hash, directPreview)).toBe(expected);
    },
  );
});
