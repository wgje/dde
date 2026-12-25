'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { outputPath } = require('./lib/artifact-stats-evidence.cjs');

const RECEIPT_SCHEMA_VERSION = 1;
const DEBUG_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Exact root-level static scripts copied from public/; generated Angular
// bundles and any similarly named root JavaScript still require maps.
const ROOT_JAVASCRIPT_WITHOUT_SOURCE_MAP = new Set([
  'ngsw-worker.js',
  'safety-worker.js',
  'sw-composed.js',
  'worker-basic.min.js',
]);
const RECOVERY_STATIC_JAVASCRIPT_PATTERN =
  /^recovery-assets\/(?:auth-canonical-storage-bootstrap|recovery-evidence)-[0-9a-f]{16}\.js$/i;

function listFiles(root) {
  const files = [];
  const directories = [root];
  while (directories.length) {
    const directory = directories.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) directories.push(filename);
      if (entry.isFile()) files.push(filename);
    }
  }
  return files.sort();
}

function runSentry(mode, root, extraArgs = []) {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'sentry-cli.cjs'), mode, ...extraArgs], {
    env: { ...process.env, SENTRY_SOURCEMAP_DIR: root },
    stdio: 'inherit',
  });
  if (result.error || result.status !== 0) throw new Error(`Sentry ${mode} failed`);
}

function writeJsonAtomically(filename, value, source) {
  const indent = source.match(/\n([ \t]+)"/)?.[1];
  const serialized = `${JSON.stringify(value, null, indent)}${source.endsWith('\n') ? '\n' : ''}`;
  const temporary = path.join(
    path.dirname(filename),
    `.${path.basename(filename)}.sentry-${process.pid}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, serialized);
    fs.renameSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function writeNewJsonAtomically(filename, value) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temporary = path.join(
    path.dirname(filename),
    `.${path.basename(filename)}.sentry-${process.pid}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    fs.renameSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function synchronizeInjectedJavaScriptStats(root, maps) {
  const statsPath = path.join(path.dirname(root), 'stats.json');
  if (!fs.existsSync(statsPath)) return;

  const source = fs.readFileSync(statsPath, 'utf8');
  const stats = JSON.parse(source);
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)
    || !stats.outputs || typeof stats.outputs !== 'object' || Array.isArray(stats.outputs)) {
    throw new Error('Sentry source map stats outputs are unavailable');
  }

  const injectedOutputs = new Set(maps.map(mapFile => outputPath(
    path.relative(root, mapFile.slice(0, -'.map'.length)).replaceAll(path.sep, '/'),
  )));
  const matchedOutputs = new Set();
  let updated = 0;

  for (const [rawOutput, record] of Object.entries(stats.outputs)) {
    const normalizedOutput = outputPath(rawOutput);
    if (!injectedOutputs.has(normalizedOutput)) continue;
    if (matchedOutputs.has(normalizedOutput) || !record
      || typeof record !== 'object' || Array.isArray(record)
      || !Number.isSafeInteger(record.bytes) || record.bytes < 0) {
      throw new Error(`Sentry source map stats output is invalid: ${normalizedOutput}`);
    }

    const filename = path.resolve(root, `.${normalizedOutput}`);
    const stat = fs.existsSync(filename) ? fs.statSync(filename) : null;
    if (!filename.startsWith(`${root}${path.sep}`) || !stat?.isFile()) {
      throw new Error(`Sentry source map stats output is missing: ${normalizedOutput}`);
    }
    const actualBytes = stat.size;
    if (record.bytes !== actualBytes) {
      record.bytes = actualBytes;
      updated += 1;
    }
    matchedOutputs.add(normalizedOutput);
  }

  const missingOutputs = [...injectedOutputs].filter(output => !matchedOutputs.has(output));
  if (missingOutputs.length > 0) {
    throw new Error(`Sentry source map stats outputs are missing: ${missingOutputs.slice(0, 3).join(', ')}`);
  }
  if (updated > 0) writeJsonAtomically(statsPath, stats, source);
}

function normalizeSentryRelease(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  return raw.startsWith('nanoflow@') ? raw : `nanoflow@${raw}`;
}

function resolveIdentity(options = {}) {
  return {
    release: normalizeSentryRelease(
      options.release
      ?? process.env.CF_PAGES_COMMIT_SHA
      ?? process.env.SENTRY_RELEASE
      ?? process.env.NG_APP_SENTRY_RELEASE
      ?? process.env.GITHUB_SHA,
    ),
    dist: String(
      options.dist
      ?? process.env.SENTRY_DIST
      ?? process.env.NG_APP_SENTRY_DIST
      ?? process.env.NG_APP_DEPLOYMENT_TARGET
      ?? process.env.DEPLOYMENT_TARGET
      ?? '',
    ).trim() || null,
  };
}

function getSentryReceiptPath(stagingDir) {
  return `${path.resolve(stagingDir)}.receipt.json`;
}

function normalizedRelative(root, filename) {
  return path.relative(root, filename).replaceAll(path.sep, '/');
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function getJavaScriptDebugId(source) {
  return [...String(source).matchAll(/\/\/[#@]\s*debugId=([0-9a-fA-F-]+)\b/g)]
    .at(-1)?.[1]?.toLowerCase() ?? '';
}

function getSourceMapDebugId(sourceMap) {
  return String(sourceMap?.debug_id || sourceMap?.debugId || '').trim().toLowerCase();
}

// Angular/esbuild can emit sourcesContent: [] and sourceRoot: '' on empty facade
// maps. Accept only semantically empty optional fields; arbitrary schema is skipped.
function prepareEmptyFacadeSourceMapFiles(root, sourceMapFiles) {
  const allowedKeys = new Set([
    'version',
    'file',
    'sources',
    'sourcesContent',
    'sourceRoot',
    'names',
    'mappings',
    'debug_id',
    'debugId',
  ]);
  let updated = 0;
  let skipped = 0;

  for (const sourceMapFile of sourceMapFiles) {
    const source = fs.readFileSync(sourceMapFile, 'utf8');
    let sourceMap;
    try {
      sourceMap = JSON.parse(source);
    } catch {
      throw new Error(`Sentry source map ${normalizedRelative(root, sourceMapFile)} is not valid JSON`);
    }

    const javascriptFile = sourceMapFile.slice(0, -'.map'.length);
    if (!fs.existsSync(javascriptFile) || !fs.statSync(javascriptFile).isFile()) {
      throw new Error(`Sentry source map ${normalizedRelative(root, sourceMapFile)} has no matching JavaScript file`);
    }

    const isEmptyFacadeMap = sourceMap
      && typeof sourceMap === 'object'
      && !Array.isArray(sourceMap)
      && sourceMap.version === 3
      && Object.keys(sourceMap).every(key => allowedKeys.has(key))
      && Array.isArray(sourceMap.sources)
      && sourceMap.sources.length === 0
      && (!Object.prototype.hasOwnProperty.call(sourceMap, 'sourcesContent')
        || (Array.isArray(sourceMap.sourcesContent) && sourceMap.sourcesContent.length === 0))
      && (!Object.prototype.hasOwnProperty.call(sourceMap, 'sourceRoot')
        || sourceMap.sourceRoot === '')
      && Array.isArray(sourceMap.names)
      && sourceMap.names.length === 0
      && sourceMap.mappings === ''
      && !Object.prototype.hasOwnProperty.call(sourceMap, 'file')
      && !getSourceMapDebugId(sourceMap);
    if (!isEmptyFacadeMap) {
      skipped += 1;
      continue;
    }

    sourceMap.file = path.basename(javascriptFile);
    writeJsonAtomically(sourceMapFile, sourceMap, source);
    updated += 1;
  }

  return { updated, skipped };
}

function requiresSourceMap(relativeFile) {
  if (!/\.(?:m?js|cjs)$/i.test(relativeFile)) return false;
  if (relativeFile.startsWith('assets/')) return false;
  if (RECOVERY_STATIC_JAVASCRIPT_PATTERN.test(relativeFile)) return false;
  return !ROOT_JAVASCRIPT_WITHOUT_SOURCE_MAP.has(relativeFile);
}

function assertRequiredSourceMaps(root, files, sourceMapFiles) {
  const sourceMapSet = new Set(sourceMapFiles);
  for (const javascriptFile of files.filter(file => /\.(?:m?js|cjs)$/i.test(file))) {
    const relative = normalizedRelative(root, javascriptFile);
    if (requiresSourceMap(relative) && !sourceMapSet.has(`${javascriptFile}.map`)) {
      throw new Error(`Angular JavaScript ${relative} is missing its adjacent source map`);
    }
  }
}

function collectSourceMapEvidence(root) {
  const files = listFiles(root);
  const sourceMapFiles = files.filter(file => /\.(?:m?js|cjs)\.map$/i.test(file));
  assertRequiredSourceMaps(root, files, sourceMapFiles);

  const assets = [];
  const debugIds = new Map();
  for (const sourceMapFile of sourceMapFiles) {
    const javascriptFile = sourceMapFile.slice(0, -'.map'.length);
    const relativeJavaScript = normalizedRelative(root, javascriptFile);
    const relativeSourceMap = normalizedRelative(root, sourceMapFile);
    if (!fs.existsSync(javascriptFile) || !fs.statSync(javascriptFile).isFile()) {
      throw new Error(`Sentry source map ${relativeSourceMap} has no matching JavaScript file`);
    }

    const javascript = fs.readFileSync(javascriptFile);
    const sourceMapBytes = fs.readFileSync(sourceMapFile);
    let sourceMap;
    try {
      sourceMap = JSON.parse(sourceMapBytes.toString('utf8'));
    } catch {
      throw new Error(`Sentry source map ${relativeSourceMap} is not valid JSON`);
    }

    const javascriptDebugId = getJavaScriptDebugId(javascript.toString('utf8'));
    const sourceMapDebugId = getSourceMapDebugId(sourceMap);
    if (!DEBUG_ID_PATTERN.test(javascriptDebugId) || !DEBUG_ID_PATTERN.test(sourceMapDebugId)) {
      throw new Error(`Sentry source map pair ${relativeJavaScript} has no valid injected Debug ID`);
    }
    if (javascriptDebugId !== sourceMapDebugId) {
      throw new Error(`Sentry source map pair ${relativeJavaScript} has different Debug IDs`);
    }
    const existing = debugIds.get(javascriptDebugId);
    if (existing) {
      throw new Error(`Sentry source map duplicate Debug ID ${javascriptDebugId}: ${existing}, ${relativeJavaScript}`);
    }
    debugIds.set(javascriptDebugId, relativeJavaScript);
    assets.push({
      javascript: relativeJavaScript,
      sourceMap: relativeSourceMap,
      debugId: javascriptDebugId,
      javascriptSha256: sha256(javascript),
      sourceMapSha256: sha256(sourceMapBytes),
    });
  }

  if (assets.length === 0) throw new Error('No JavaScript source maps were found for this build');
  assets.sort((left, right) => left.javascript.localeCompare(right.javascript));
  return assets;
}

function assertReceiptJavaScriptBindings(root, assets) {
  const rootPrefix = `${root}${path.sep}`;
  const seen = new Set();
  for (const asset of assets) {
    const relativeJavaScript = asset?.javascript;
    if (typeof relativeJavaScript !== 'string' || relativeJavaScript.length === 0
      || relativeJavaScript.includes('\0') || path.isAbsolute(relativeJavaScript)) {
      throw new Error('Sentry source map receipt contains an invalid root JavaScript path');
    }
    const filename = path.resolve(root, relativeJavaScript);
    if (!filename.startsWith(rootPrefix)) {
      throw new Error(`Sentry source map receipt root JavaScript escapes the deploy root: ${relativeJavaScript}`);
    }
    if (seen.has(filename)) {
      throw new Error(`Sentry source map receipt contains duplicate root JavaScript: ${relativeJavaScript}`);
    }
    seen.add(filename);

    let stat;
    try {
      stat = fs.lstatSync(filename);
    } catch {
      throw new Error(`Sentry source map receipt root JavaScript is missing or not a regular file: ${relativeJavaScript}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Sentry source map receipt root JavaScript is missing or not a regular file: ${relativeJavaScript}`);
    }

    const actualSha256 = sha256(fs.readFileSync(filename));
    if (actualSha256 !== asset.javascriptSha256) {
      throw new Error(`Sentry source map receipt root JavaScript digest does not match deployed bytes: ${relativeJavaScript}`);
    }
  }
}

function buildReceipt(stagingDir, assets, identity, now = () => new Date()) {
  // HTML launch/auth aliases are generated later; this receipt is intentionally
  // scoped to the private JavaScript/source-map evidence it protects.
  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    generatedAt: now().toISOString(),
    release: identity.release,
    dist: identity.dist,
    sourceMapCount: assets.length,
    assets,
  };
}

function prepareSentryArtifacts(options = {}) {
  const root = path.resolve(options.distDir || path.join(__dirname, '../dist/browser'));
  const staging = path.resolve(options.stagingDir || path.join(__dirname, '../.tmp/sentry-artifacts'));
  const receiptPath = getSentryReceiptPath(staging);
  const isWithin = (parent, candidate) => {
    const relative = path.relative(parent, candidate);
    return relative === ''
      || (relative !== '..'
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative));
  };
  if (isWithin(root, staging) || isWithin(staging, root)) {
    throw new Error('Sentry source map staging must be outside the deploy directory and must not contain it');
  }

  const files = listFiles(root);
  const maps = files.filter(filename => /\.(?:m?js|cjs)\.map$/i.test(filename));
  fs.mkdirSync(staging, { recursive: true });
  for (const filename of listFiles(staging)) fs.unlinkSync(filename);
  if (fs.existsSync(receiptPath)) fs.unlinkSync(receiptPath);
  if (maps.length > 0 || options.requireMaps !== false) {
    assertRequiredSourceMaps(root, files, maps);
  }
  if (!maps.length) {
    if (options.requireMaps !== false) throw new Error('No JavaScript source maps were found for this build');
    return { prepared: 0 };
  }

  const run = options.runSentry || runSentry;
  const facadeMapNormalization = prepareEmptyFacadeSourceMapFiles(root, maps);
  console.log(`[sentry] Empty facade map normalization: updated=${facadeMapNormalization.updated}, skipped=${facadeMapNormalization.skipped}`);
  const staticJavaScriptIgnoreArgs = files
    .filter(file => /\.(?:m?js|cjs)$/i.test(file))
    .map(file => normalizedRelative(root, file))
    .filter(relative => !requiresSourceMap(relative))
    .flatMap(relative => ['--ignore', relative, '--ignore', `**/${relative}`]);
  run('sourcemaps:inject', root, staticJavaScriptIgnoreArgs);
  run('sourcemaps:verify', root);
  synchronizeInjectedJavaScriptStats(root, maps);
  collectSourceMapEvidence(root);

  // Upload only JavaScript/map pairs. Static workers and recovery helpers must
  // stay out of source-map validation and are verified through the deployed receipt.
  const pairedArtifacts = new Set(maps.flatMap(mapFile => [mapFile, mapFile.slice(0, -'.map'.length)]));
  for (const filename of files.filter(file => pairedArtifacts.has(file))) {
    const target = path.join(staging, path.relative(root, filename));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(filename, target);
  }
  for (const filename of maps) fs.unlinkSync(filename);

  // Angular creates ngsw.json before Debug ID injection changes the bundle bytes.
  const manifestPath = path.join(root, 'ngsw.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const url of Object.keys(manifest.hashTable || {})) {
      const filename = path.resolve(root, `.${url}`);
      if (!filename.startsWith(`${root}${path.sep}`)) throw new Error('Invalid service worker asset path');
      if (!fs.existsSync(filename)) {
        delete manifest.hashTable[url];
        continue;
      }
      manifest.hashTable[url] = createHash('sha1').update(fs.readFileSync(filename)).digest('hex');
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }

  const stagedAssets = collectSourceMapEvidence(staging);
  const identity = resolveIdentity(options);
  writeNewJsonAtomically(receiptPath, buildReceipt(staging, stagedAssets, identity));
  return { prepared: maps.length };
}

function verifySentryReceipt(options = {}) {
  const root = path.resolve(options.distDir || path.join(__dirname, '../dist/browser'));
  const staging = path.resolve(options.stagingDir || path.join(__dirname, '../.tmp/sentry-artifacts'));
  const receiptPath = getSentryReceiptPath(staging);
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  } catch {
    throw new Error('Sentry source map receipt is missing or invalid');
  }
  if (receipt?.schemaVersion !== RECEIPT_SCHEMA_VERSION
    || !Number.isSafeInteger(receipt.sourceMapCount)
    || receipt.sourceMapCount < 1
    || !Array.isArray(receipt.assets)
    || receipt.assets.length !== receipt.sourceMapCount) {
    throw new Error('Sentry source map receipt schema is invalid');
  }

  const identity = resolveIdentity(options);
  if (identity.release && receipt.release !== identity.release) {
    throw new Error(`Sentry source map receipt release ${receipt.release || 'missing'} does not match ${identity.release}`);
  }
  if (identity.dist && receipt.dist !== identity.dist) {
    throw new Error(`Sentry source map receipt dist ${receipt.dist || 'missing'} does not match ${identity.dist}`);
  }
  if (!receipt.release) throw new Error('Sentry source map receipt has no normalized release');

  const versionPath = options.versionPath || path.join(root, 'version.json');
  let version;
  try {
    version = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
  } catch {
    throw new Error('Sentry source map receipt cannot verify missing version.json');
  }
  const versionRelease = normalizeSentryRelease(version?.sentryRelease);
  if (versionRelease !== receipt.release) {
    throw new Error(`Sentry source map receipt release ${receipt.release} does not match version.json release ${versionRelease || 'missing'}`);
  }
  const releaseSha = receipt.release.slice('nanoflow@'.length);
  if (version?.gitSha !== releaseSha) {
    throw new Error(`Sentry source map receipt release ${receipt.release} does not match version.json gitSha ${version?.gitSha || 'missing'}`);
  }
  if (receipt.dist && version?.deploymentTarget && version.deploymentTarget !== receipt.dist) {
    throw new Error(`Sentry source map receipt dist ${receipt.dist} does not match version.json deploymentTarget ${version.deploymentTarget}`);
  }

  assertReceiptJavaScriptBindings(root, receipt.assets);
  const stagedAssets = collectSourceMapEvidence(staging);
  if (JSON.stringify(stagedAssets) !== JSON.stringify(receipt.assets)) {
    throw new Error('Sentry source map receipt digest does not match staged artifacts');
  }
  return {
    receiptPath,
    release: receipt.release,
    dist: receipt.dist,
    sourceMapCount: receipt.sourceMapCount,
  };
}

if (require.main === module) {
  try {
    if (process.argv[2] === '--verify-receipt') {
      const result = verifySentryReceipt();
      console.log(`[sentry] Verified ${result.sourceMapCount} private source maps for ${result.release}`);
    } else if (process.argv.length > 2) {
      throw new Error(`Unknown argument: ${process.argv[2]}`);
    } else {
      const result = prepareSentryArtifacts();
      console.log(`[sentry] Prepared ${result.prepared} private source maps`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  getSentryReceiptPath,
  resolveIdentity,
  normalizeSentryRelease,
  prepareEmptyFacadeSourceMapFiles,
  prepareSentryArtifacts,
  synchronizeInjectedJavaScriptStats,
  verifySentryReceipt,
};
