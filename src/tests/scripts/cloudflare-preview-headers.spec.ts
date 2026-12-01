import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);
const artifact = require('../../../scripts/generate-artifact-manifest.cjs') as {
  readCandidateCensus(repoRoot: string): { candidates: Array<{ path: string }> };
  generateArtifactManifest(options: { repoRoot: string }): {
    manifest: { metrics: { headerRuleCount: number }; files: Record<string, { cachePolicy: string | null }> };
  };
};
const { canonicalNgswHash } = require('../../../scripts/lib/artifact-stats-evidence.cjs') as {
  canonicalNgswHash(value: unknown): string;
};
const sourceHeaders = fs.readFileSync(path.join(root, 'public/_headers'), 'utf8');
const temporaryRoots: string[] = [];

function write(base: string, relative: string, content: string | Buffer): void {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

// Same minimal index/launch/main/ngsw/version fixture shape as the real manifest suite.
function fixture(headers = sourceHeaders): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-preview-headers-'));
  temporaryRoots.push(directory);
  for (const candidate of artifact.readCandidateCensus(root).candidates) {
    write(directory, candidate.path, fs.readFileSync(path.join(root, candidate.path)));
  }
  write(directory, 'public/_headers', headers);
  const assets = {
    '/index.html': '<main>Index</main>\n',
    '/launch.html': '<main>Launch</main>\n',
    '/main-APP1.js': 'console.log("main");\n',
  };
  for (const [name, content] of Object.entries(assets)) write(directory, `dist/browser${name}`, content);
  const ngsw = {
    assetGroups: [{ name: 'app', urls: Object.keys(assets) }], timestamp: 1,
    hashTable: Object.fromEntries(Object.entries(assets).map(([name, content]) => [
      name, createHash('sha1').update(content).digest('hex'),
    ])),
  };
  write(directory, 'dist/browser/ngsw.json', JSON.stringify(ngsw));
  write(directory, 'dist/browser/version.json', JSON.stringify({
    gitSha: 'a'.repeat(40), buildTime: '2026-12-01T00:00:00.000Z', environment: 'test',
    appVersion: '1.2.3', deploymentTarget: 'fixture', supabaseProjectAlias: 'fixture',
    sentryRelease: '', ngswHash: canonicalNgswHash(ngsw),
  }));
  return directory;
}

function installHeaders(directory: string, target: 'production' | 'preview') {
  const workflow = parse(fs.readFileSync(path.join(root, '.github/workflows/deploy-cloudflare-pages.yml'), 'utf8')) as {
    jobs: { 'build-deploy': { steps: Array<{ name: string; run?: string }> } };
  };
  const steps = workflow.jobs['build-deploy'].steps.filter(step => step.name === 'Install Cloudflare headers');
  expect(steps).toHaveLength(1);
  expect(typeof steps[0].run).toBe('string');
  const git = process.platform === 'win32'
    ? spawnSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true }).stdout.trim().split(/\r?\n/)[0] : '';
  const bash = process.platform === 'win32' ? path.resolve(path.dirname(git), '../bin/bash.exe') : 'bash';
  return spawnSync(bash, ['--noprofile', '--norc', '-c', steps[0].run!], {
    cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 15_000,
    env: { ...process.env, DEPLOYMENT_TARGET: target },
  });
}

function assertManifest(directory: string): void {
  const { manifest } = artifact.generateArtifactManifest({ repoRoot: directory });
  expect(manifest.metrics.headerRuleCount).toBe(sourceHeaders.split(/\r?\n/).filter(line => line.startsWith('/')).length);
  for (const name of ['/', '/index.html', '/launch.html', '/ngsw.json', '/version.json']) {
    if (name !== '/') expect(manifest.files[name].cachePolicy).toContain('no-store');
  }
  expect(manifest.files['/main-APP1.js'].cachePolicy).toBe('public, max-age=31536000, immutable');
}

afterEach(() => {
  for (const directory of temporaryRoots.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('Cloudflare workflow header installation', () => {
  it('runs the real preview step, preserves the rules and passes the real manifest header guard', () => {
    const directory = fixture();
    const result = installHeaders(directory, 'preview');
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    assertManifest(directory);
    const installed = fs.readFileSync(path.join(directory, 'dist/browser/_headers'), 'utf8');
    expect(installed.match(/^\/\*$/gm)).toHaveLength(1);
    expect(installed).toContain('/*\n  X-Robots-Tag: noindex, nofollow\n');
    expect(installed.replace('  X-Robots-Tag: noindex, nofollow\n', '')).toBe(sourceHeaders);
    expect(installed).toContain('  ! Link\n');
  });

  it('leaves production byte-identical without a global preview noindex policy', () => {
    const directory = fixture();
    const result = installHeaders(directory, 'production');
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(directory, 'dist/browser/_headers'), 'utf8')).toBe(sourceHeaders);
    assertManifest(directory);
  });

  it.each([
    ['missing wildcard', sourceHeaders.replace('/*\n', '')],
    ['duplicate wildcard', `${sourceHeaders}\n/*\n  X-Test: duplicate\n`],
    ['existing wildcard robots policy', sourceHeaders.replace('/*\n', '/*\n  X-Robots-Tag: index\n')],
    ['existing wildcard robots removal', sourceHeaders.replace('/*\n', '/*\n  ! X-Robots-Tag\n')],
  ])('rejects an ambiguous preview source: %s', (_label, headers) => {
    const directory = fixture(headers);
    const result = installHeaders(directory, 'preview');
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(fs.existsSync(path.join(directory, 'dist/browser/artifact-manifest.json'))).toBe(false);
  });

  it.each([
    ['duplicate other rule', `${sourceHeaders}\n/main*.js\n  Cache-Control: public\n`],
    ['missing Link removal', sourceHeaders.replace('  ! Link\n', '')],
    ['weakened entry cache rule', sourceHeaders.replace('/index.html\n  Cache-Control: no-store, no-cache, must-revalidate', '/index.html\n  Cache-Control: public, max-age=300')],
  ])('keeps the existing manifest guard rejecting %s', (_label, headers) => {
    const directory = fixture(headers);
    const result = installHeaders(directory, 'preview');
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(() => artifact.generateArtifactManifest({ repoRoot: directory })).toThrow('artifact-evidence-headers');
  });
});
