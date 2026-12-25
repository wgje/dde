import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  getSentryReceiptPath,
  prepareEmptyFacadeSourceMapFiles,
  prepareSentryArtifacts,
  resolveIdentity,
  verifySentryReceipt,
} = require('../../../scripts/prepare-sentry-artifacts.cjs');
const { projectStats, readBrowserFiles } = require('../../../scripts/lib/artifact-stats-evidence.cjs');
const { configureSentryCsp, sentryIngestOrigin } = require('../../../scripts/lib/sentry-browser-config.cjs');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const roots: string[] = [];
const SHA = 'a'.repeat(40);
const RELEASE = `nanoflow@${SHA}`;
const DEBUG_ID_A = 'aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa';
const DEBUG_ID_B = 'bbbbbbbb-bbbb-5bbb-8bbb-bbbbbbbbbbbb';
// Exact Angular/esbuild pre-injection bytes for semantic-empty facade maps.
// Omitting sourcesContent:[] creates a fixture that does not exercise the real build shape.
const ANGULAR_EMPTY_FACADE_MAP_SOURCE = '{\n' +
  '  "version": 3,\n' +
  '  "sources": [],\n' +
  '  "sourcesContent": [],\n' +
  '  "mappings": "",\n' +
  '  "names": []\n' +
  '}\n';

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(prefix = 'nanoflow-sentry-'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function injectedJavaScript(label: string, debugId: string): string {
  return `${label}\n//# debugId=${debugId}\n`;
}

describe('Sentry build artifacts', () => {
  it('uses the exact Angular pre-injection empty facade map bytes as regression evidence', () => {
    expect(Buffer.byteLength(ANGULAR_EMPTY_FACADE_MAP_SOURCE)).toBe(93);
    expect(createHash('sha256').update(ANGULAR_EMPTY_FACADE_MAP_SOURCE).digest('hex'))
      .toBe('ed562b0bba7ee7214e56ac7f728054b3496bec4597c94a4eb7b4179e6f5cb1c9');
  });

  it('stages maps privately, writes a bound receipt, synchronizes stats, and refreshes the service worker hash', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    const statsPath = path.join(root, 'stats.json');
    const originalJavaScript = 'original';
    const finalJavaScript = injectedJavaScript('injected', DEBUG_ID_A);
    const finalSourceMap = JSON.stringify({ version: 3, debugId: DEBUG_ID_A });
    const inputProvenance = {
      'main.ts': { bytes: 64, imports: [] },
    };
    const outputProvenance = {
      imports: [],
      exports: ['main'],
      entryPoint: 'main.ts',
      inputs: { 'main.ts': { bytesInOutput: Buffer.byteLength(originalJavaScript) } },
    };
    fs.mkdirSync(distDir);
    fs.writeFileSync(path.join(distDir, 'main.js'), originalJavaScript);
    fs.writeFileSync(path.join(distDir, 'main.js.map'), '{}');
    fs.writeFileSync(path.join(distDir, 'ngsw-worker.js'), '// upstream service worker bytes');
    fs.writeFileSync(path.join(distDir, 'ngsw.json'), JSON.stringify({ hashTable: { '/main.js': 'old' } }));
    fs.writeFileSync(statsPath, `${JSON.stringify({
      inputs: inputProvenance,
      outputs: {
        'main.js': { bytes: Buffer.byteLength(originalJavaScript), ...outputProvenance },
        'main.js.map': { bytes: 2, imports: [], exports: [], inputs: {} },
      },
    }, null, 2)}`);
    const calls: string[] = [];
    let injectedIgnoreArgs: string[] = [];
    const runSentry = (mode: string, _root?: string, extraArgs: string[] = []) => {
      calls.push(mode);
      if (mode === 'sourcemaps:inject') injectedIgnoreArgs = extraArgs;
      if (mode === 'sourcemaps:inject') {
        fs.writeFileSync(path.join(distDir, 'main.js'), finalJavaScript);
        fs.writeFileSync(path.join(distDir, 'main.js.map'), finalSourceMap);
      }
    };

    expect(prepareSentryArtifacts({
      distDir,
      stagingDir,
      runSentry,
      release: SHA,
      dist: 'production',
    })).toEqual({ prepared: 1 });
    expect(calls).toEqual(['sourcemaps:inject', 'sourcemaps:verify']);
    expect(injectedIgnoreArgs).toEqual(expect.arrayContaining([
      '--ignore', 'ngsw-worker.js', '--ignore', '**/ngsw-worker.js',
    ]));
    expect(fs.existsSync(path.join(distDir, 'main.js.map'))).toBe(false);
    expect(fs.existsSync(path.join(stagingDir, 'ngsw-worker.js'))).toBe(false);
    expect(fs.readFileSync(path.join(stagingDir, 'main.js'), 'utf8')).toBe(finalJavaScript);
    expect(fs.readFileSync(path.join(stagingDir, 'main.js.map'), 'utf8')).toBe(finalSourceMap);

    const receiptPath = getSentryReceiptPath(stagingDir);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      release: RELEASE,
      dist: 'production',
      sourceMapCount: 1,
    });
    expect(receipt.assets).toEqual([expect.objectContaining({
      javascript: 'main.js',
      sourceMap: 'main.js.map',
      debugId: DEBUG_ID_A,
      javascriptSha256: createHash('sha256').update(finalJavaScript).digest('hex'),
      sourceMapSha256: createHash('sha256').update(finalSourceMap).digest('hex'),
    })]);

    const stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    expect(stats.inputs).toEqual(inputProvenance);
    expect(stats.outputs['main.js']).toEqual({
      bytes: Buffer.byteLength(finalJavaScript),
      ...outputProvenance,
    });
    expect(stats.outputs['main.js.map']).toEqual({
      bytes: 2,
      imports: [],
      exports: [],
      inputs: {},
    });
    expect(() => projectStats({
      stats,
      files: readBrowserFiles(fs, distDir),
      requiredOutput: 'main.js',
    })).not.toThrow();
    const manifest = JSON.parse(fs.readFileSync(path.join(distDir, 'ngsw.json'), 'utf8'));
    expect(manifest.hashTable['/main.js']).toBe(createHash('sha1').update(finalJavaScript).digest('hex'));

    fs.writeFileSync(path.join(distDir, 'version.json'), JSON.stringify({
      gitSha: SHA,
      sentryRelease: SHA,
      deploymentTarget: 'production',
    }));
    expect(verifySentryReceipt({
      distDir,
      stagingDir,
      release: SHA,
      dist: 'production',
    })).toMatchObject({ sourceMapCount: 1, release: RELEASE, dist: 'production' });

    prepareSentryArtifacts({ distDir, stagingDir, runSentry, requireMaps: false });
    expect(fs.readdirSync(stagingDir)).toHaveLength(0);
    expect(fs.existsSync(receiptPath)).toBe(false);
  });

  it('binds identical empty facade maps to their generated JavaScript before official Debug ID injection', () => {
    const root = temporaryRoot('nanoflow-sentry-facade-');
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);

    const facadeNames = ['chunk-2DWZNWGN.js', 'chunk-3HHZMB4E.js'];
    for (const filename of facadeNames) {
      fs.writeFileSync(
        path.join(distDir, filename),
        `export const ${filename.includes('2DWZ') ? 'FlowZoomService' : 'BlackBoxService'} = true;\n//# sourceMappingURL=${filename}.map\n`,
      );
      fs.writeFileSync(
        path.join(distDir, `${filename}.map`),
        ANGULAR_EMPTY_FACADE_MAP_SOURCE,
      );
    }

    const nonEmptyName = 'feature.js';
    const nonEmptyMap = JSON.stringify({
      version: 3,
      file: nonEmptyName,
      sources: ['src/feature.ts'],
      names: ['feature'],
      mappings: 'AAAA',
      sourcesContent: ['export const feature = true;'],
    });
    fs.writeFileSync(
      path.join(distDir, nonEmptyName),
      `export const feature = true;\n//# sourceMappingURL=${nonEmptyName}.map\n`,
    );
    fs.writeFileSync(path.join(distDir, `${nonEmptyName}.map`), nonEmptyMap);

    const mapsBeforeInjection = new Map<string, Buffer>();
    const calls: string[] = [];
    const runOfficialCli = (mode: string, _root?: string, extraArgs: string[] = []) => {
      calls.push(mode);
      if (mode === 'sourcemaps:inject') {
        for (const filename of [...facadeNames, nonEmptyName]) {
          mapsBeforeInjection.set(filename, fs.readFileSync(path.join(distDir, `${filename}.map`)));
        }
      }
      const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'sentry-cli.cjs'), mode, ...extraArgs], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          SENTRY_SOURCEMAP_DIR: distDir,
          SENTRY_RELEASE: SHA,
          SENTRY_DIST: 'production',
        },
      });
      if (result.error || result.status !== 0) {
        throw new Error(`Official Sentry CLI ${mode} failed: ${result.error?.message || result.stderr || result.stdout}`);
      }
    };

    expect(prepareSentryArtifacts({
      distDir,
      stagingDir,
      runSentry: runOfficialCli,
      release: SHA,
      dist: 'production',
    })).toEqual({ prepared: facadeNames.length + 1 });
    expect(calls).toEqual(['sourcemaps:inject', 'sourcemaps:verify']);

    const stagedAssets = [...facadeNames, nonEmptyName].map(filename => {
      const javascript = fs.readFileSync(path.join(stagingDir, filename), 'utf8');
      const sourceMap = JSON.parse(fs.readFileSync(path.join(stagingDir, `${filename}.map`), 'utf8'));
      return {
        filename,
        javascriptDebugId: [...javascript.matchAll(/\/\/[#@]\s*debugId=([0-9a-fA-F-]+)\b/g)].at(-1)?.[1]?.toLowerCase(),
        sourceMapDebugId: String(sourceMap.debug_id || sourceMap.debugId || '').toLowerCase(),
        sourceMap,
      };
    });
    const facadeAssets = stagedAssets.filter(asset => facadeNames.includes(asset.filename));
    expect(facadeAssets.every(asset => asset.sourceMap.file === asset.filename)).toBe(true);
    expect(facadeAssets.every(asset =>
      asset.sourceMap.sources.length === 0
      && (asset.sourceMap.sourcesContent === undefined || asset.sourceMap.sourcesContent.length === 0)
      && asset.sourceMap.names.length === 0
      && asset.sourceMap.mappings === '')).toBe(true);
    expect(new Set(stagedAssets.map(asset => asset.javascriptDebugId)).size).toBe(stagedAssets.length);
    expect(stagedAssets.every(asset =>
      asset.javascriptDebugId
      && asset.javascriptDebugId === asset.sourceMapDebugId)).toBe(true);

    const nonEmptyBefore = mapsBeforeInjection.get(nonEmptyName);
    expect(nonEmptyBefore?.equals(Buffer.from(nonEmptyMap))).toBe(true);
    const facadeMapsBeforeInjection = facadeNames.map(filename =>
      JSON.parse(mapsBeforeInjection.get(filename)?.toString('utf8') ?? '{}'));
    expect(facadeMapsBeforeInjection).toEqual([
      { version: 3, sources: [], sourcesContent: [], mappings: '', names: [], file: 'chunk-2DWZNWGN.js' },
      { version: 3, sources: [], sourcesContent: [], mappings: '', names: [], file: 'chunk-3HHZMB4E.js' },
    ]);
  }, 15_000);

  it('adds file metadata only to strict empty facade maps and remains idempotent', () => {
    const root = temporaryRoot('nanoflow-sentry-facade-metadata-');
    const distDir = path.join(root, 'dist');
    fs.mkdirSync(distDir);

    const facadeNames = ['facade-a.js', 'facade-b.js'];
    const facadeMaps = facadeNames.map(filename => {
      const mapPath = path.join(distDir, `${filename}.map`);
      fs.writeFileSync(path.join(distDir, filename), `export const value = '${filename}';\n`);
      fs.writeFileSync(mapPath, ANGULAR_EMPTY_FACADE_MAP_SOURCE);
      return mapPath;
    });
    const nonEmptyName = 'feature.js';
    const nonEmptyMapPath = path.join(distDir, `${nonEmptyName}.map`);
    fs.writeFileSync(path.join(distDir, nonEmptyName), 'export const feature = true;\n');
    fs.writeFileSync(nonEmptyMapPath, JSON.stringify({
      version: 3,
      file: nonEmptyName,
      sources: ['src/feature.ts'],
      names: ['feature'],
      mappings: 'AAAA',
      sourcesContent: ['export const feature = true;'],
    }));
    const nonEmptyBefore = fs.readFileSync(nonEmptyMapPath);

    expect(prepareEmptyFacadeSourceMapFiles(distDir, [...facadeMaps, nonEmptyMapPath]))
      .toEqual({ updated: 2, skipped: 1 });
    const facadeAfterFirst = facadeMaps.map(mapPath => fs.readFileSync(mapPath));
    const facadeMapsAfterFirst = facadeMaps.map(mapPath => JSON.parse(fs.readFileSync(mapPath, 'utf8')));
    expect(facadeMapsAfterFirst).toEqual([
      { version: 3, sources: [], sourcesContent: [], mappings: '', names: [], file: 'facade-a.js' },
      { version: 3, sources: [], sourcesContent: [], mappings: '', names: [], file: 'facade-b.js' },
    ]);
    expect(fs.readFileSync(nonEmptyMapPath).equals(nonEmptyBefore)).toBe(true);

    expect(prepareEmptyFacadeSourceMapFiles(distDir, [...facadeMaps, nonEmptyMapPath]))
      .toEqual({ updated: 0, skipped: 3 });
    expect(facadeMaps.map(mapPath => fs.readFileSync(mapPath)).every((bytes, index) =>
      bytes.equals(facadeAfterFirst[index]))).toBe(true);
    expect(fs.readFileSync(nonEmptyMapPath).equals(nonEmptyBefore)).toBe(true);
  });

  it('fails closed when a production build contains no JavaScript source maps', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);

    expect(() => prepareSentryArtifacts({ distDir, stagingDir })).toThrow(/No JavaScript source maps/i);
    expect(prepareSentryArtifacts({ distDir, stagingDir, requireMaps: false })).toEqual({ prepared: 0 });
    expect(fs.readdirSync(stagingDir)).toHaveLength(0);
  });

  it('rejects Angular JavaScript chunks that are missing their adjacent source map', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);
    fs.writeFileSync(path.join(distDir, 'chunk-UNMAPPED.js'), 'chunk');

    expect(() => prepareSentryArtifacts({
      distDir,
      stagingDir,
      runSentry: () => undefined,
    })).toThrow(/chunk-UNMAPPED\.js.*source map/i);
  });

  it('allows only fingerprinted recovery static scripts without source maps', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    const recoveryDir = path.join(distDir, 'recovery-assets');
    fs.mkdirSync(recoveryDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'main.js'), 'main');
    fs.writeFileSync(path.join(distDir, 'main.js.map'), '{}');
    fs.writeFileSync(path.join(recoveryDir, 'recovery-evidence-d101a39739100b24.js'), 'recovery');
    fs.writeFileSync(path.join(recoveryDir, 'auth-canonical-storage-bootstrap-b7b34dd4dd9cb0ce.js'), 'auth');
    const runSentry = (mode: string) => {
      if (mode !== 'sourcemaps:inject') return;
      fs.writeFileSync(path.join(distDir, 'main.js'), injectedJavaScript('main', DEBUG_ID_A));
      fs.writeFileSync(path.join(distDir, 'main.js.map'), JSON.stringify({ debugId: DEBUG_ID_A }));
    };

    expect(prepareSentryArtifacts({ distDir, stagingDir, runSentry })).toEqual({ prepared: 1 });
    expect(fs.existsSync(path.join(stagingDir, 'recovery-assets/recovery-evidence-d101a39739100b24.js'))).toBe(false);
    expect(fs.existsSync(path.join(stagingDir, 'recovery-assets/recovery-evidence-d101a39739100b24.js.map'))).toBe(false);
  });

  it('rejects a recovery script whose fingerprint does not match the fixed 16-hex format', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    const recoveryDir = path.join(distDir, 'recovery-assets');
    fs.mkdirSync(recoveryDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'main.js'), 'main');
    fs.writeFileSync(path.join(distDir, 'main.js.map'), '{}');
    fs.writeFileSync(path.join(recoveryDir, 'recovery-evidence-user-controlled.js'), 'bad');
    const runSentry = (mode: string) => {
      if (mode !== 'sourcemaps:inject') return;
      fs.writeFileSync(path.join(distDir, 'main.js'), injectedJavaScript('main', DEBUG_ID_A));
      fs.writeFileSync(path.join(distDir, 'main.js.map'), JSON.stringify({ debugId: DEBUG_ID_A }));
    };

    expect(() => prepareSentryArtifacts({ distDir, stagingDir, runSentry }))
      .toThrow(/recovery-assets\/recovery-evidence-user-controlled\.js.*source map/i);
  });

  it('does not broadly exempt similarly named root JavaScript helpers', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);
    fs.writeFileSync(path.join(distDir, 'main.js'), 'main');
    fs.writeFileSync(path.join(distDir, 'main.js.map'), '{}');
    fs.writeFileSync(path.join(distDir, 'nanoflow-diagnostics-extra.js'), 'static helper');
    const runSentry = (mode: string) => {
      if (mode !== 'sourcemaps:inject') return;
      fs.writeFileSync(path.join(distDir, 'main.js'), injectedJavaScript('main', DEBUG_ID_A));
      fs.writeFileSync(path.join(distDir, 'main.js.map'), JSON.stringify({ debugId: DEBUG_ID_A }));
    };

    expect(() => prepareSentryArtifacts({ distDir, stagingDir, runSentry }))
      .toThrow(/nanoflow-diagnostics-extra\.js.*source map/i);
  });

  it('rejects JavaScript and source maps with different Debug IDs', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);
    fs.writeFileSync(path.join(distDir, 'main.js'), 'main');
    fs.writeFileSync(path.join(distDir, 'main.js.map'), '{}');
    const runSentry = (mode: string) => {
      if (mode !== 'sourcemaps:inject') return;
      fs.writeFileSync(path.join(distDir, 'main.js'), injectedJavaScript('main', DEBUG_ID_A));
      fs.writeFileSync(path.join(distDir, 'main.js.map'), JSON.stringify({ debugId: DEBUG_ID_B }));
    };

    expect(() => prepareSentryArtifacts({ distDir, stagingDir, runSentry }))
      .toThrow(/different Debug IDs/i);
  });

  it('rejects duplicate Debug IDs across different bundles', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);
    for (const name of ['main.js', 'chunk-DUP.js']) {
      fs.writeFileSync(path.join(distDir, name), name);
      fs.writeFileSync(path.join(distDir, `${name}.map`), '{}');
    }
    const runSentry = (mode: string) => {
      if (mode !== 'sourcemaps:inject') return;
      for (const name of ['main.js', 'chunk-DUP.js']) {
        fs.writeFileSync(path.join(distDir, name), injectedJavaScript(name, DEBUG_ID_A));
        fs.writeFileSync(path.join(distDir, `${name}.map`), JSON.stringify({ debugId: DEBUG_ID_A }));
      }
    };

    expect(() => prepareSentryArtifacts({ distDir, stagingDir, runSentry }))
      .toThrow(/duplicate Debug ID/i);
  });

  it('fails receipt verification when staged bytes no longer match the receipt', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);
    fs.writeFileSync(path.join(distDir, 'main.js'), 'main');
    fs.writeFileSync(path.join(distDir, 'main.js.map'), '{}');
    const runSentry = (mode: string) => {
      if (mode !== 'sourcemaps:inject') return;
      fs.writeFileSync(path.join(distDir, 'main.js'), injectedJavaScript('main', DEBUG_ID_A));
      fs.writeFileSync(path.join(distDir, 'main.js.map'), JSON.stringify({ debugId: DEBUG_ID_A }));
    };
    prepareSentryArtifacts({ distDir, stagingDir, runSentry, release: SHA, dist: 'production' });
    fs.writeFileSync(path.join(distDir, 'version.json'), JSON.stringify({
      gitSha: SHA,
      sentryRelease: SHA,
      deploymentTarget: 'production',
    }));
    fs.appendFileSync(path.join(stagingDir, 'main.js'), 'tampered');

    expect(() => verifySentryReceipt({
      distDir,
      stagingDir,
      release: SHA,
      dist: 'production',
    })).toThrow(/receipt.*(?:digest|match)/i);
  });

  it('verifies receipt JavaScript bytes after non-JavaScript final post-processing', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);
    fs.writeFileSync(path.join(distDir, 'main.js'), 'main');
    fs.writeFileSync(path.join(distDir, 'main.js.map'), '{}');
    const finalJavaScript = injectedJavaScript('main', DEBUG_ID_A);
    const runSentry = (mode: string) => {
      if (mode !== 'sourcemaps:inject') return;
      fs.writeFileSync(path.join(distDir, 'main.js'), finalJavaScript);
      fs.writeFileSync(path.join(distDir, 'main.js.map'), JSON.stringify({ debugId: DEBUG_ID_A }));
    };
    prepareSentryArtifacts({ distDir, stagingDir, runSentry, release: SHA, dist: 'production' });
    fs.writeFileSync(path.join(distDir, 'version.json'), JSON.stringify({
      gitSha: SHA,
      sentryRelease: SHA,
      deploymentTarget: 'production',
    }));
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html>final post-processing</html>');

    expect(verifySentryReceipt({
      distDir,
      stagingDir,
      release: SHA,
      dist: 'production',
    })).toMatchObject({ sourceMapCount: 1, release: RELEASE, dist: 'production' });
  });

  it('rejects tampered or missing deployed JavaScript while private staging stays unchanged', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);
    fs.writeFileSync(path.join(distDir, 'main.js'), 'main');
    fs.writeFileSync(path.join(distDir, 'main.js.map'), '{}');
    const finalJavaScript = injectedJavaScript('main', DEBUG_ID_A);
    const runSentry = (mode: string) => {
      if (mode !== 'sourcemaps:inject') return;
      fs.writeFileSync(path.join(distDir, 'main.js'), finalJavaScript);
      fs.writeFileSync(path.join(distDir, 'main.js.map'), JSON.stringify({ debugId: DEBUG_ID_A }));
    };
    prepareSentryArtifacts({ distDir, stagingDir, runSentry, release: SHA, dist: 'production' });
    fs.writeFileSync(path.join(distDir, 'version.json'), JSON.stringify({
      gitSha: SHA,
      sentryRelease: SHA,
      deploymentTarget: 'production',
    }));
    const stagedJavaScript = fs.readFileSync(path.join(stagingDir, 'main.js'));

    fs.appendFileSync(path.join(distDir, 'main.js'), 'drift');
    expect(() => verifySentryReceipt({ distDir, stagingDir, release: SHA, dist: 'production' }))
      .toThrow(/root JavaScript.*(?:digest|match)/i);
    expect(fs.readFileSync(path.join(stagingDir, 'main.js')).equals(stagedJavaScript)).toBe(true);

    fs.writeFileSync(path.join(distDir, 'main.js'), finalJavaScript);
    fs.unlinkSync(path.join(distDir, 'main.js'));
    expect(() => verifySentryReceipt({ distDir, stagingDir, release: SHA, dist: 'production' }))
      .toThrow(/root JavaScript.*(?:missing|regular file)/i);
    expect(fs.readFileSync(path.join(stagingDir, 'main.js')).equals(stagedJavaScript)).toBe(true);
  });

  it('rejects receipt JavaScript paths outside the deploy root and non-regular root files', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const stagingDir = path.join(root, 'private');
    fs.mkdirSync(distDir);
    fs.writeFileSync(path.join(distDir, 'main.js'), 'main');
    fs.writeFileSync(path.join(distDir, 'main.js.map'), '{}');
    const finalJavaScript = injectedJavaScript('main', DEBUG_ID_A);
    const runSentry = (mode: string) => {
      if (mode !== 'sourcemaps:inject') return;
      fs.writeFileSync(path.join(distDir, 'main.js'), finalJavaScript);
      fs.writeFileSync(path.join(distDir, 'main.js.map'), JSON.stringify({ debugId: DEBUG_ID_A }));
    };
    prepareSentryArtifacts({ distDir, stagingDir, runSentry, release: SHA, dist: 'production' });
    fs.writeFileSync(path.join(distDir, 'version.json'), JSON.stringify({
      gitSha: SHA,
      sentryRelease: SHA,
      deploymentTarget: 'production',
    }));
    const receiptPath = getSentryReceiptPath(stagingDir);
    const receiptSource = fs.readFileSync(receiptPath);
    const receipt = JSON.parse(receiptSource.toString('utf8'));
    fs.writeFileSync(path.join(root, 'outside.js'), finalJavaScript);
    receipt.assets[0].javascript = '../outside.js';
    fs.writeFileSync(receiptPath, JSON.stringify(receipt));

    expect(() => verifySentryReceipt({ distDir, stagingDir, release: SHA, dist: 'production' }))
      .toThrow(/root JavaScript escapes the deploy root/i);

    fs.writeFileSync(receiptPath, receiptSource);
    fs.unlinkSync(path.join(distDir, 'main.js'));
    fs.mkdirSync(path.join(distDir, 'main.js'));
    expect(() => verifySentryReceipt({ distDir, stagingDir, release: SHA, dist: 'production' }))
      .toThrow(/root JavaScript.*regular file/i);
  });

  it('rejects staging inside the deployed tree', () => {
    expect(() => prepareSentryArtifacts({ distDir: '/build/dist', stagingDir: '/build/dist/maps' })).toThrow(/outside/);
  });

  it('rejects a staging ancestor before cleaning any files', () => {
    const root = temporaryRoot();
    const distDir = path.join(root, 'dist');
    const sentinel = path.join(root, 'keep.txt');
    fs.mkdirSync(distDir);
    fs.writeFileSync(sentinel, 'keep');

    expect(() => prepareSentryArtifacts({ distDir, stagingDir: root })).toThrow(/outside/);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
  });

  it('removes only the stale generated index and fails fast when Sentry CSP is invalid', () => {
    const root = temporaryRoot('nanoflow-sentry-csp-');
    const fixtureScripts = path.join(root, 'scripts');
    const fixtureLib = path.join(fixtureScripts, 'lib');
    const generatedIndex = path.join(root, '.tmp', 'index.generated.html');
    const sentinel = path.join(root, '.tmp', 'keep.txt');
    fs.mkdirSync(fixtureLib, { recursive: true });
    fs.mkdirSync(path.dirname(generatedIndex), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, 'scripts', 'set-env.cjs'), path.join(fixtureScripts, 'set-env.cjs'));
    fs.copyFileSync(path.join(repoRoot, 'scripts', 'write-file-if-changed.cjs'), path.join(fixtureScripts, 'write-file-if-changed.cjs'));
    fs.copyFileSync(path.join(repoRoot, 'scripts', 'lib', 'sentry-browser-config.cjs'), path.join(fixtureLib, 'sentry-browser-config.cjs'));
    fs.copyFileSync(path.join(repoRoot, 'scripts', 'lib', 'supabase-browser-key-safety.cjs'), path.join(fixtureLib, 'supabase-browser-key-safety.cjs'));
    fs.copyFileSync(path.join(repoRoot, 'scripts', 'lib', 'cloudflare-origin-gate-env.cjs'), path.join(fixtureLib, 'cloudflare-origin-gate-env.cjs'));
    fs.writeFileSync(path.join(root, 'index.html'), '<html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\';"></head></html>');
    fs.writeFileSync(generatedIndex, 'stale');
    fs.writeFileSync(sentinel, 'keep');

    const env = { ...process.env };
    for (const key of [
      'NG_APP_SUPABASE_URL',
      'NG_APP_SUPABASE_ANON_KEY',
      'NG_APP_GOJS_LICENSE_KEY',
      'SENTRY_DSN',
    ]) delete env[key];
    env.NODE_PATH = path.join(repoRoot, 'node_modules');
    env.NG_APP_SENTRY_DSN = 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o123.ingest.us.sentry.io/123';

    const result = spawnSync(process.execPath, [path.join(fixtureScripts, 'set-env.cjs')], {
      cwd: root,
      encoding: 'utf8',
      env,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Sentry CSP requires an existing connect-src directive');
    expect(fs.existsSync(generatedIndex)).toBe(false);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
  });

  it('injects only the validated DSN origin into CSP', () => {
    const dsn = 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o123.ingest.us.sentry.io/123';
    const html = "<meta content=\"connect-src 'self' https://example.com;\">";
    const updated = configureSentryCsp(html, dsn);
    expect(updated).toContain('https://o123.ingest.us.sentry.io');
    expect(updated).not.toContain('aaaaaaaa');
    expect(configureSentryCsp(updated, dsn)).toBe(updated);
    expect(configureSentryCsp(html, '')).toBe(html);
    expect(() => sentryIngestOrigin('https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@attacker.invalid/123')).toThrow();
    expect(() => sentryIngestOrigin(`${dsn}?secret=value`)).toThrow();
  });
  it('prefers the Cloudflare build commit over stale release environment values', () => {
    const keys = ['CF_PAGES_COMMIT_SHA', 'SENTRY_RELEASE', 'NG_APP_SENTRY_RELEASE', 'GITHUB_SHA'];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
      process.env.CF_PAGES_COMMIT_SHA = 'b'.repeat(40);
      process.env.SENTRY_RELEASE = 'a'.repeat(40);
      process.env.NG_APP_SENTRY_RELEASE = 'c'.repeat(40);
      process.env.GITHUB_SHA = 'd'.repeat(40);
      expect(resolveIdentity({ dist: 'production' })).toEqual({
        release: `nanoflow@${'b'.repeat(40)}`,
        dist: 'production',
      });
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

});
