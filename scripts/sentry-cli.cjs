#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({
  path: path.resolve(__dirname, '../.env.local'),
  quiet: true,
});

const mode = process.argv[2];
const extraArgs = process.argv.slice(3);

const rawRelease = (
  process.env.SENTRY_RELEASE
  || process.env.NG_APP_SENTRY_RELEASE
  || process.env.GITHUB_SHA
  || ''
).trim();
const release = rawRelease.startsWith('nanoflow@') ? rawRelease : rawRelease ? `nanoflow@${rawRelease}` : '';
const project = (process.env.SENTRY_PROJECT || process.env.NG_APP_SENTRY_PROJECT || '').trim();
const org = (process.env.SENTRY_ORG || process.env.NG_APP_SENTRY_ORG || '').trim();
const dist = (
  process.env.SENTRY_DIST
  || process.env.NG_APP_SENTRY_DIST
  || process.env.NG_APP_DEPLOYMENT_TARGET
  || process.env.DEPLOYMENT_TARGET
  || ''
).trim();
const environment = (
  process.env.SENTRY_ENVIRONMENT
  || process.env.NG_APP_SENTRY_ENVIRONMENT
  || ''
).trim();
const deployUrl = (process.env.SENTRY_DEPLOY_URL || '').trim();

function quoteCmdArg(value) {
  const text = String(value);
  if (text.length === 0) return '""';
  if (!/[\s"%&()<>^|]/.test(text)) return text;
  return `"${text.replace(/(["^&()<>|])/g, '^$1').replace(/%/g, '^%')}"`;
}

function run(args) {
  const bin = path.resolve(
    __dirname,
    '../node_modules/.bin',
    process.platform === 'win32' ? 'sentry-cli.cmd' : 'sentry-cli'
  );
  const command = process.platform === 'win32' ? 'cmd.exe' : bin;
  const commandArgs = process.platform === 'win32'
    ? ['/d', '/c', [bin, ...args].map(quoteCmdArg).join(' ')]
    : args;
  const result = spawnSync(command, commandArgs, {
    stdio: 'inherit',
    env: process.env,
  });

  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }

  process.exit(result.status ?? 1);
}

function requireRelease(commandName) {
  if (!release) {
    console.error(`${commandName} requires SENTRY_RELEASE or NG_APP_SENTRY_RELEASE.`);
    process.exit(1);
  }
}

function requireDist(commandName) {
  if (!dist) {
    console.error(`${commandName} requires SENTRY_DIST, NG_APP_SENTRY_DIST, or a deployment target.`);
    process.exit(1);
  }
}

function requireEnvironment(commandName) {
  if (!environment) {
    console.error(`${commandName} requires SENTRY_ENVIRONMENT or NG_APP_SENTRY_ENVIRONMENT.`);
    process.exit(1);
  }
}

function getSourcemapDirectory() {
  return path.resolve(
    process.env.SENTRY_SOURCEMAP_DIR
    || process.env.NG_APP_SENTRY_SOURCEMAP_DIR
    || 'dist/browser'
  );
}

function getSourcemapUploadDirectory() {
  return path.resolve(
    process.env.SENTRY_SOURCEMAP_UPLOAD_DIR
    || process.env.SENTRY_SOURCEMAP_STAGING_DIR
    || getSourcemapDirectory()
  );
}

function collectFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(entryPath));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files;
}

function getLastMatch(source, pattern) {
  const matches = [...source.matchAll(pattern)];
  return matches.length > 0 ? matches[matches.length - 1][1].trim() : '';
}

function getJavaScriptDebugId(source) {
  return getLastMatch(source, /\/\/[#@]\s*debugId=([0-9a-fA-F-]+)\b/g).toLowerCase();
}

function getSourceMapDebugId(sourceMap) {
  const value = sourceMap.debug_id || sourceMap.debugId || '';
  return String(value).trim().toLowerCase();
}

function removeSourcemaps() {
  const allowedArgs = new Set(['--yes', '--dry-run', '--json']);
  const unsupportedArgs = extraArgs.filter((arg) => !allowedArgs.has(arg));
  if (unsupportedArgs.length > 0) {
    console.error(`sourcemaps:remove does not accept ${unsupportedArgs.join(', ')}.`);
    process.exit(1);
  }

  const root = getSourcemapDirectory();
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`Source map directory does not exist: ${root}`);
    process.exit(1);
  }

  const sourceMapFiles = collectFiles(root)
    .filter((file) => /\.(?:js|mjs|cjs)\.map$/i.test(file));
  const dryRun = extraArgs.includes('--dry-run');
  const confirmed = extraArgs.includes('--yes');

  if (!dryRun && !confirmed) {
    console.error('sourcemaps:remove requires --yes, or use --dry-run to preview.');
    process.exit(1);
  }

  const removed = [];
  const errors = [];
  if (!dryRun) {
    for (const sourceMapFile of sourceMapFiles) {
      try {
        fs.unlinkSync(sourceMapFile);
        removed.push(path.relative(root, sourceMapFile).replaceAll(path.sep, '/'));
      } catch (error) {
        errors.push(`${path.relative(root, sourceMapFile).replaceAll(path.sep, '/')}: ${error.message}`);
      }
    }
  }

  const result = {
    status: errors.length === 0 ? 'ok' : 'failed',
    directory: root,
    release: release || null,
    dist: dist || null,
    dryRun,
    candidates: sourceMapFiles.length,
    removed: removed.length,
    errors,
  };

  if (extraArgs.includes('--json')) {
    console.log(JSON.stringify(result));
  } else if (errors.length > 0) {
    console.error(`Source map removal failed with ${errors.length} error(s).`);
    for (const error of errors) console.error(`- ${error}`);
  } else if (dryRun) {
    console.log(`Source map removal dry run found ${sourceMapFiles.length} file(s).`);
  } else {
    console.log(`Removed ${removed.length} source map file(s) from the deployable directory.`);
  }

  process.exit(errors.length === 0 ? 0 : 1);
}

function verifySourcemaps() {
  const unsupportedArgs = extraArgs.filter((arg) => arg !== '--json');
  if (unsupportedArgs.length > 0) {
    console.error(`sourcemaps:verify does not accept ${unsupportedArgs.join(', ')}.`);
    process.exit(1);
  }

  const root = getSourcemapDirectory();
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`Source map directory does not exist: ${root}`);
    process.exit(1);
  }

  const files = collectFiles(root);
  const javascriptFiles = files.filter((file) => /\.(?:js|mjs|cjs)$/i.test(file));
  const sourceMapFiles = files.filter((file) => /\.(?:js|mjs|cjs)\.map$/i.test(file));
  const sourceMapFileSet = new Set(sourceMapFiles);
  const referencedSourceMaps = new Set();
  const checked = [];
  const errors = [];

  for (const javascriptFile of javascriptFiles) {
    const source = fs.readFileSync(javascriptFile, 'utf8');
    const mapReference = getLastMatch(
      source,
      /\/\/[#@]\s*sourceMappingURL=([^\s]+)\s*$/gm
    );
    let sourceMapFile = '';

    if (mapReference && !mapReference.startsWith('data:')) {
      const referenceWithoutQuery = mapReference.split(/[?#]/, 1)[0];
      try {
        sourceMapFile = path.resolve(path.dirname(javascriptFile), decodeURIComponent(referenceWithoutQuery));
      } catch {
        errors.push(`${path.relative(root, javascriptFile)} has an invalid sourceMappingURL.`);
        continue;
      }

      const relativeMapPath = path.relative(root, sourceMapFile);
      if (relativeMapPath.startsWith('..') || path.isAbsolute(relativeMapPath)) {
        errors.push(`${path.relative(root, javascriptFile)} references a source map outside the build directory.`);
        continue;
      }
    } else if (sourceMapFileSet.has(`${javascriptFile}.map`)) {
      sourceMapFile = `${javascriptFile}.map`;
    }

    if (!sourceMapFile) continue;

    referencedSourceMaps.add(sourceMapFile);
    const relativeJavaScriptFile = path.relative(root, javascriptFile).replaceAll(path.sep, '/');

    if (!fs.existsSync(sourceMapFile)) {
      errors.push(`${relativeJavaScriptFile} references a missing source map.`);
      continue;
    }

    const javascriptDebugId = getJavaScriptDebugId(source);
    let sourceMap;
    try {
      sourceMap = JSON.parse(fs.readFileSync(sourceMapFile, 'utf8'));
    } catch {
      errors.push(`${path.relative(root, sourceMapFile).replaceAll(path.sep, '/')} is not valid JSON.`);
      continue;
    }

    const sourceMapDebugId = getSourceMapDebugId(sourceMap);
    if (!javascriptDebugId) {
      errors.push(`${relativeJavaScriptFile} has no injected Debug ID.`);
    } else if (!sourceMapDebugId) {
      errors.push(`${path.relative(root, sourceMapFile).replaceAll(path.sep, '/')} has no injected Debug ID.`);
    } else if (javascriptDebugId !== sourceMapDebugId) {
      errors.push(`${relativeJavaScriptFile} and its source map have different Debug IDs.`);
    }

    checked.push(relativeJavaScriptFile);
  }

  for (const sourceMapFile of sourceMapFiles) {
    if (!referencedSourceMaps.has(sourceMapFile)) {
      errors.push(`${path.relative(root, sourceMapFile).replaceAll(path.sep, '/')} has no matching JavaScript file.`);
    }
  }

  if (checked.length === 0) {
    errors.push('No JavaScript and source map pairs were found.');
  }

  const result = {
    status: errors.length === 0 ? 'ok' : 'failed',
    directory: root,
    release: release || null,
    dist: dist || null,
    checked: checked.length,
    errors,
  };

  if (extraArgs.includes('--json')) {
    console.log(JSON.stringify(result));
  } else if (errors.length === 0) {
    console.log(`Source map verification passed for ${checked.length} JavaScript bundle(s).`);
  } else {
    console.error(`Source map verification failed with ${errors.length} error(s).`);
    for (const error of errors) console.error(`- ${error}`);
  }

  process.exit(errors.length === 0 ? 0 : 1);
}

const commonFlags = [];
if (org) commonFlags.push('--org', org);
if (project) commonFlags.push('--project', project);

switch (mode) {
  case 'info':
    run(['info', ...extraArgs]);
    break;

  case 'release:new':
    requireRelease(mode);
    run(['releases', ...commonFlags, 'new', release, ...extraArgs]);
    break;

  case 'release:info':
    requireRelease(mode);
    run(['releases', ...commonFlags, 'info', release, ...extraArgs]);
    break;

  case 'release:set-commits': {
    requireRelease(mode);
    const args = ['releases', ...commonFlags, 'set-commits', release];
    if (!extraArgs.includes('--local')) {
      args.push('--auto', '--ignore-missing');
    }
    run([...args, ...extraArgs]);
    break;
  }

  case 'release:deploy': {
    requireRelease(mode);
    requireEnvironment(mode);
    const args = [
      'releases',
      ...commonFlags,
      'deploys',
      'new',
      '--release',
      release,
      '--env',
      environment,
    ];
    if (deployUrl) args.push('--url', deployUrl);
    run([...args, ...extraArgs]);
    break;
  }

  case 'release:finalize':
    requireRelease(mode);
    run(['releases', ...commonFlags, 'finalize', release, ...extraArgs]);
    break;

  case 'sourcemaps:inject': {
    const args = ['sourcemaps', 'inject', getSourcemapDirectory()];
    run([...args, ...extraArgs]);
    break;
  }

  case 'sourcemaps:verify':
    verifySourcemaps();
    break;

  case 'sourcemaps:remove':
    removeSourcemaps();
    break;

  case 'sourcemaps:upload': {
    requireRelease(mode);
    requireDist(mode);
    const args = [
      'sourcemaps',
      ...commonFlags,
      '--release',
      release,
      'upload',
      getSourcemapUploadDirectory(),
      '--url-prefix',
      '~/',
      '--strip-common-prefix',
    ];
    if (dist) args.push('--dist', dist);
    run([...args, ...extraArgs]);
    break;
  }

  default:
    run(process.argv.slice(2).length > 0 ? process.argv.slice(2) : ['--help']);
}
