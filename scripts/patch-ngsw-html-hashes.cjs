const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_DIST_DIR = path.join(__dirname, '..', 'dist', 'browser');
const DEFAULT_NGSW_PATH = path.join(DEFAULT_DIST_DIR, 'ngsw.json');
const DEFAULT_HTML_FILES = ['index.html', 'launch.html'];

function sha1(content) {
  return crypto.createHash('sha1').update(content).digest('hex');
}

// The application waits for these imports together in startApplication().
const BOOTSTRAP_ENTRIES = new Set([
  'src/app.component.ts',
  'src/app.routes.ts',
  'src/services/global-error-handler.service.ts',
  'src/services/sentry-lazy-loader.service.ts',
  'node_modules/@angular/router/fesm2022/router.mjs',
  'node_modules/@angular/service-worker/fesm2022/service-worker.mjs',
]);

const WORKSPACE_ENTRIES = new Set([
  'src/app/features/text/components/text-view.component.ts',
  'src/app/shared/modals/login-modal.component.ts',
  'src/app/core/shell/workspace-sidebar-panel.component.ts',
  'src/app/core/shell/workspace-login-required-overlay.component.ts',
  'src/services/workspace-modal-coordinator.service.ts',
  'src/services/local-backup-ui-restore-pre-actionqueue-fence.service.ts',
  'src/services/guards/auth.guard.ts',
  'src/services/guards/project.guard.ts',
  'src/services/guards/unsaved-changes.guard.ts',
  'src/services/auth.service.ts',
  'src/config/auth.config.ts',
  'src/config/feature-flags.config.ts',
  'src/services/sw-update-lifecycle.service.ts',
  'src/app/core/services/sync/offline-sync-owner-capture-coordinator.service.ts',
  'src/app/core/services/sync/project-data.service.ts',
  'src/app/shared/components/toast-container.component.ts',
  'src/app/shared/components/offline-banner.component.ts',
  'src/app/shared/components/sync-status.component.ts',
  'node_modules/@supabase/supabase-js/dist/index.mjs',
]);

function readBuildOutputs(distDir) {
  const file = path.join(distDir, '..', 'stats.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')).outputs;
}

function isWorkspaceEntry(entry) {
  return WORKSPACE_ENTRIES.has(entry)
    || /^src\/app\/core\/shell\/workspace-shell-/.test(entry);
}

function collectStartupModules(outputs) {
  const files = new Set();
  const required = new Set([
    'main.ts', 'src/app.component.ts', 'src/app.routes.ts',
    'src/app/features/text/components/text-view.component.ts',
    'src/app/shared/modals/login-modal.component.ts',
  ]);
  for (const [file, output] of Object.entries(outputs)) {
    const entry = output.entryPoint;
    if (entry === 'main.ts' || BOOTSTRAP_ENTRIES.has(entry) || isWorkspaceEntry(entry)) {
      files.add(file);
      required.delete(entry);
    }
  }
  if (required.size) throw new Error('Missing startup entries: ' + [...required].join(', '));

  // Set iteration visits newly added imports once, including shared and cyclic dependencies.
  for (const file of files) {
    if (!/^(?:main|chunk)-[\w-]+\.js$/.test(file) || !outputs[file]) {
      throw new Error('Invalid startup module: ' + file);
    }
    for (const dependency of outputs[file].imports || []) {
      if (dependency.kind === 'import-statement' && !dependency.external) files.add(dependency.path);
    }
  }
  return files;
}

function installStartupModules(ngsw, distDir) {
  const lazy = ngsw.assetGroups?.find(group => group.name === 'app-lazy');
  if (!lazy) return;
  const core = ngsw.assetGroups.find(group => group.name === 'app-core');
  const outputs = readBuildOutputs(distDir);
  if (!outputs || core?.installMode !== 'prefetch') throw new Error('Startup installation requires stats.json and app-core prefetch');

  const required = collectStartupModules(outputs);
  const installed = new Set(core.urls);
  const available = new Set([...core.urls, ...lazy.urls]);
  for (const file of required) {
    const url = '/' + file;
    if (!available.has(url) || ngsw.hashTable[url] !== sha1(fs.readFileSync(path.join(distDir, file)))) {
      throw new Error('Missing or mismatched startup module: ' + file);
    }
    installed.add(url);
  }
  core.urls = [...installed].sort();
  lazy.urls = lazy.urls.filter(url => !installed.has(url));
}

function patchNgswHtmlHashes(options = {}) {
  const distDir = options.distDir || DEFAULT_DIST_DIR;
  const ngswPath = options.ngswPath || path.join(distDir, 'ngsw.json');
  const htmlFiles = options.htmlFiles || DEFAULT_HTML_FILES;

  if (!fs.existsSync(ngswPath)) {
    throw new Error(`ngsw.json 不存在: ${ngswPath}`);
  }

  const ngsw = JSON.parse(fs.readFileSync(ngswPath, 'utf8'));
  if (!ngsw.hashTable || typeof ngsw.hashTable !== 'object') {
    ngsw.hashTable = {};
  }

  const updated = [];
  for (const htmlFile of htmlFiles) {
    const filepath = path.join(distDir, htmlFile);
    if (!fs.existsSync(filepath)) continue;
    const content = fs.readFileSync(filepath, 'utf8');
    ngsw.hashTable[`/${htmlFile}`] = sha1(content);
    updated.push(`/${htmlFile}`);
  }

  installStartupModules(ngsw, distDir);
  fs.writeFileSync(ngswPath, JSON.stringify(ngsw, null, 2));
  return updated;
}

function main() {
  const updated = patchNgswHtmlHashes();
  console.log(`[patch-ngsw-html-hashes] 已更新 ${updated.length} 个 HTML hash: ${updated.join(', ')}`);
}

if (require.main === module) {
  main();
}

module.exports = {
  BOOTSTRAP_ENTRIES,
  readBuildOutputs,
  DEFAULT_DIST_DIR,
  DEFAULT_HTML_FILES,
  DEFAULT_NGSW_PATH,
  main,
  patchNgswHtmlHashes,
  sha1,
};
