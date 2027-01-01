import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);

const tempRoots: string[] = [];

function writeFile(filepath: string, content: string): void {
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  fs.writeFileSync(filepath, content);
}

function sha1(content: string): string {
  return createHash('sha1').update(content).digest('hex');
}

function createFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-ngsw-hashes-'));
  const distDir = path.join(root, 'browser');
  tempRoots.push(root);

  writeFile(path.join(distDir, 'index.html'), '<!doctype html><html><body>index</body></html>');
  writeFile(path.join(distDir, 'launch.html'), '<!doctype html><html><body>launch</body></html>');
  writeFile(
    path.join(distDir, 'ngsw.json'),
    JSON.stringify({
      hashTable: {
        '/index.html': 'stale-index',
      },
      assetGroups: [
        {
          name: 'app-core',
          urls: ['/index.html', '/launch.html'],
        },
      ],
    }),
  );

  return distDir;
}

describe('patch-ngsw-html-hashes', () => {
  function startupFixture(): string {
    const distDir = createFixture();
    const outputs = {
      'main-A.js': { entryPoint: 'main.ts', imports: [
        { kind: 'import-statement', path: 'chunk-runtime.js' },
        { kind: 'dynamic-import', path: 'chunk-diagnostics.js' },
      ] },
      'chunk-runtime.js': {},
      'chunk-root.js': { entryPoint: 'src/app.component.ts' },
      'chunk-routes.js': { entryPoint: 'src/app.routes.ts', imports: [
        { kind: 'import-statement', path: 'chunk-state.js' },
        { kind: 'dynamic-import', path: 'chunk-flow.js' },
      ] },
      'chunk-state.js': { imports: [{ kind: 'import-statement', path: 'chunk-runtime.js' }] },
      'chunk-text.js': { entryPoint: 'src/app/features/text/components/text-view.component.ts' },
      'chunk-login.js': { entryPoint: 'src/app/shared/modals/login-modal.component.ts' },
      'chunk-flow.js': { entryPoint: 'src/app/features/flow/components/flow-view.component.ts' },
      'chunk-diagnostics.js': { entryPoint: 'src/services/web-vitals.service.ts' },
    };
    const urls = Object.keys(outputs).map(file => '/' + file);
    for (const file of Object.keys(outputs)) writeFile(path.join(distDir, file), file);
    writeFile(path.join(distDir, '../stats.json'), JSON.stringify({ outputs }));
    writeFile(path.join(distDir, 'ngsw.json'), JSON.stringify({
      hashTable: Object.fromEntries(urls.map(url => [url, sha1(url.slice(1))])),
      assetGroups: [
        { name: 'app-core', installMode: 'prefetch', urls: ['/index.html', '/main-A.js'] },
        { name: 'app-lazy', installMode: 'lazy', urls: urls.slice(1) },
      ],
    }));
    return distDir;
  }

  it('installs the full startup graph before first offline reopen, leaving Flow and diagnostics lazy', () => {
    const distDir = startupFixture();
    const { patchNgswHtmlHashes } = require('../../../scripts/patch-ngsw-html-hashes.cjs');
    patchNgswHtmlHashes({ distDir });
    const manifest = path.join(distDir, 'ngsw.json');
    const first = fs.readFileSync(manifest, 'utf8');
    const [core, lazy] = JSON.parse(first).assetGroups;
    expect(core.urls.sort()).toEqual([
      '/index.html', '/main-A.js', '/chunk-runtime.js', '/chunk-root.js', '/chunk-routes.js',
      '/chunk-state.js', '/chunk-text.js', '/chunk-login.js',
    ].sort());
    expect(lazy.urls).toEqual(['/chunk-flow.js', '/chunk-diagnostics.js']);
    patchNgswHtmlHashes({ distDir });
    expect(fs.readFileSync(manifest, 'utf8')).toBe(first);
  });

  it('rejects an incomplete version before publishing a partial manifest', () => {
    const distDir = startupFixture();
    const { patchNgswHtmlHashes } = require('../../../scripts/patch-ngsw-html-hashes.cjs');
    const manifest = path.join(distDir, 'ngsw.json');
    const before = fs.readFileSync(manifest, 'utf8');
    writeFile(path.join(distDir, 'chunk-runtime.js'), '<!doctype html>');
    expect(() => patchNgswHtmlHashes({ distDir })).toThrow(/chunk-runtime/);
    expect(fs.readFileSync(manifest, 'utf8')).toBe(before);
  });

  afterEach(() => {
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('recomputes ngsw.json hashes for index.html and launch.html', () => {
    const distDir = createFixture();
    const { patchNgswHtmlHashes } = require('../../../scripts/patch-ngsw-html-hashes.cjs');

    patchNgswHtmlHashes({ distDir, htmlFiles: ['index.html', 'launch.html'] });

    const ngsw = JSON.parse(fs.readFileSync(path.join(distDir, 'ngsw.json'), 'utf8'));
    expect(ngsw.hashTable['/index.html']).toBe(sha1('<!doctype html><html><body>index</body></html>'));
    expect(ngsw.hashTable['/launch.html']).toBe(sha1('<!doctype html><html><body>launch</body></html>'));
  });
});
