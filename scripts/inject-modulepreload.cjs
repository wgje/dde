/**
 * 构建后处理脚本：规范化 modulepreload 策略
 *
 * 策略：
 * - STRICT_MODULEPRELOAD_V2=true：移除所有静态 modulepreload
 * - STRICT_MODULEPRELOAD_V2=false（新默认）：
 *   1. 移除 Angular 自动生成的 initial chunk modulepreload
 *   2. 追踪从 main 开始的共享依赖链
 *   3. 仅为小型共享 chunk 注入 modulepreload
 *   4. 路由组件 chunk / 重型功能 chunk 一律不进入首屏 preload
 */

const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const { BOOTSTRAP_ENTRIES, readBuildOutputs } = require('./patch-ngsw-html-hashes.cjs');

const DEFAULT_DIST_DIR = path.join(__dirname, '..', 'dist', 'browser');
const DEFAULT_INDEX_HTML = path.join(DEFAULT_DIST_DIR, 'index.html');
const DEFAULT_HTML_FILES = ['index.html', 'launch.html'];
const DEFAULT_MAX_CRITICAL_PRELOADS = Number(process.env.STARTUP_MODULEPRELOAD_MAX || 6);
const DEFAULT_MAX_TRACE_DEPTH = Number(process.env.STARTUP_MODULEPRELOAD_TRACE_DEPTH || 3);
const MAX_PRELOAD_CHUNK_BYTES = Number(process.env.STARTUP_MAX_PRELOAD_CHUNK_BYTES || 96 * 1024);
const MAX_EAGER_HOME_ROUTE_CHUNK_BYTES = Number(
  process.env.STARTUP_EAGER_HOME_ROUTE_CHUNK_MAX_KB
    ? Number(process.env.STARTUP_EAGER_HOME_ROUTE_CHUNK_MAX_KB) * 1024
    : process.env.STARTUP_MAX_EAGER_HOME_ROUTE_CHUNK_BYTES || 220 * 1024,
);
const EAGER_HOME_ROUTE_FORBIDDEN_INPUT_PATTERNS = [
  /text-view-component|text-view\.component/i,
  /flow-view-component|flow-view\.component/i,
  /parking-dock/i,
  /focus-mode/i,
  /gojs/i,
  /sentry/i,
  /supabase/i,
  /angular[\\/]compiler/i,
];

const EXCLUDED_PATTERNS = [
  /sentry/i,
  /supabase/i,
  /gojs/i,
  /flow-view/i,
  /text-view/i,
  /workspace-shell/i,
  /project-shell/i,
  /parking-dock/i,
  /settings-modal/i,
  /dashboard-modal/i,
  /focus-mode/i,
  /reset-password/i,
  /error-page/i,
  /not-found/i,
  /^ngsw-worker/i,
  /\.map$/i,
];

const EXCLUDED_CONTENT_MARKERS = [
  'FunctionsError',          // Supabase Functions SDK (~172KB)
  'supabase',                // Supabase 通用标记
  'WorkspaceShellComponent', // 非首页 workspace 块继续延后加载
  'ProjectShellComponent',   // 非首页 project 块继续延后加载
  'TextViewComponent',
  'FlowViewComponent',
  'ParkingDockComponent',
  'FocusModeComponent',      // 专注模式是 @defer 懒加载，不需要首屏 preload
  'GoJS',
  'gojs',
];

function readBuiltHtml(indexHtmlPath = DEFAULT_INDEX_HTML) {
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(`index.html 不存在: ${indexHtmlPath}`);
  }
  return fs.readFileSync(indexHtmlPath, 'utf-8');
}

function parseStrictMode(html) {
  const match = html.match(/STRICT_MODULEPRELOAD_V2:\s*(true|false)/);
  if (!match) return true;
  return match[1] === 'true';
}

function resolveHtmlFiles(distDir = DEFAULT_DIST_DIR, htmlFiles = DEFAULT_HTML_FILES) {
  return htmlFiles.filter((htmlFile) => fs.existsSync(path.join(distDir, htmlFile)));
}

function removeAllModulePreload(html) {
  const pattern = /<link\b[^>]*rel=["']modulepreload["'][^>]*>\s*/gi;
  const existing = html.match(pattern) || [];
  return {
    cleanedHtml: html.replace(pattern, ''),
    removedCount: existing.length,
  };
}

function getChunkImports(filename, distDir = DEFAULT_DIST_DIR) {
  const filepath = path.join(distDir, filename);
  if (!fs.existsSync(filepath)) return [];
  const content = fs.readFileSync(filepath, 'utf8');
  const re = /import\(["']\.\/([^"']+)["']\)/g;
  const imports = [];
  let match;

  while ((match = re.exec(content)) !== null) {
    imports.push(match[1]);
  }

  return imports;
}

function isExcludedChunk(file, distDir = DEFAULT_DIST_DIR, options = {}) {
  const {
    excludedPatterns = EXCLUDED_PATTERNS,
    excludedContentMarkers = EXCLUDED_CONTENT_MARKERS,
    quiet = false,
  } = options;

  const isHomeRoute = isEagerHomeRouteChunk(file, distDir, options.outputs);
  if (excludedPatterns.some((pattern) => pattern.test(file)) && !isHomeRoute) {
    return true;
  }

  const filepath = path.join(distDir, file);
  if (!fs.existsSync(filepath)) {
    return true;
  }

  if (isHomeRoute) {
    return false;
  }

  const head = fs.readFileSync(filepath, 'utf8').slice(0, 65536);
  const contentExcluded = excludedContentMarkers.some((marker) =>
    head.toLowerCase().includes(marker.toLowerCase()),
  );
  if (contentExcluded && !quiet) {
    const size = Math.round(fs.statSync(filepath).size / 1024);
    console.log(`  [skip] ${file} (${size}KB) — 内容特征匹配，非首屏依赖`);
  }

  return contentExcluded;
}

function isEagerHomeRouteChunk(file, distDir = DEFAULT_DIST_DIR, outputs = readBuildOutputs(distDir)) {
  const inputs = Object.keys(outputs?.[file]?.inputs || {});
  return inputs.some(input => input.endsWith('src/app.routes.ts'))
    && inputs.some(input => input.includes('workspace-shell.component.ts'))
    && inputs.some(input => input.includes('project-shell.component.ts'))
    && !inputs.some(input => EAGER_HOME_ROUTE_FORBIDDEN_INPUT_PATTERNS.some(pattern => pattern.test(input)));
}

function traceCriticalChunks(mainFile, maxDepth, distDir = DEFAULT_DIST_DIR, options = {}) {
  const visited = new Set();
  const queue = [{ file: mainFile, depth: 0 }];
  const result = [];

  while (queue.length > 0) {
    const { file, depth } = queue.shift();
    if (!file || visited.has(file) || depth > maxDepth) continue;
    visited.add(file);

    if (depth > 0 && !isExcludedChunk(file, distDir, options)) {
      const filepath = path.join(distDir, file);
      result.push({
        file,
        depth,
        size: fs.statSync(filepath).size,
      });
    }

    const outputs = options.outputs;
    const imports = outputs?.[file]
      ? (outputs[file].imports || []).filter(item => !item.external && (item.kind === 'import-statement'
          || (file === mainFile && BOOTSTRAP_ENTRIES.has(outputs[item.path]?.entryPoint))))
        .map(item => item.path)
      : getChunkImports(file, distDir);
    for (const importedFile of imports) {
      if (!visited.has(importedFile)) {
        queue.push({ file: importedFile, depth: depth + 1 });
      }
    }
  }

  return result;
}

function selectCriticalChunks(
  chunks,
  maxCount,
  maxChunkBytes = MAX_PRELOAD_CHUNK_BYTES,
  isAllowedLargeChunk = () => false,
) {
  const candidates = chunks.filter((chunk) =>
    chunk.size <= maxChunkBytes || isAllowedLargeChunk(chunk.file),
  );
  candidates.sort((left, right) => {
    if (left.depth !== right.depth) return left.depth - right.depth;
    return right.size - left.size;
  });

  return candidates.slice(0, maxCount).map((chunk) => chunk.file);
}

function extractEntryModules(html, options = {}) {
  const mainFile = options.mainFile || null;
  const polyfillsFile = options.polyfillsFile || null;
  const entryModules = [];
  const scriptPattern = /<script\b[^>]*src=["']([^"']+)["'][^>]*type=["']module["'][^>]*><\/script>|<script\b[^>]*type=["']module["'][^>]*src=["']([^"']+)["'][^>]*><\/script>/gi;
  let match;

  while ((match = scriptPattern.exec(html)) !== null) {
    const src = (match[1] || match[2] || '').replace(/^\//, '');
    if (!src) continue;
    if ((mainFile && src === mainFile) || (polyfillsFile && src === polyfillsFile)) {
      entryModules.push(src);
    }
  }

  if (polyfillsFile && !entryModules.includes(polyfillsFile)) {
    entryModules.push(polyfillsFile);
  }
  if (mainFile && !entryModules.includes(mainFile)) {
    entryModules.push(mainFile);
  }

  return entryModules;
}

function injectModulePreloads(html, modules, options = {}) {
  const preloadModules = [...new Set([...(options.entryModules || []), ...modules])];
  if (preloadModules.length === 0) return html;

  const links = preloadModules
    .map((moduleName) => `<link rel="modulepreload" href="/${moduleName}">`)
    .join('\n  ');

  const snippet = `
  <!-- critical-path modulepreload (auto-generated, shared startup deps only) -->
  ${links}
`;

  // Discover the entry as soon as the origin and authentication gates have run.
  const marker = '<meta http-equiv="Content-Security-Policy"';
  const start = html.indexOf(marker);
  const end = start < 0 ? -1 : html.indexOf('>', start);
  if (end < 0) return html.replace('</head>', () => snippet + '</head>');
  return html.slice(0, end + 1) + snippet + html.slice(end + 1);
}

function findMainFile(distDir = DEFAULT_DIST_DIR) {
  return fs.readdirSync(distDir).find((file) => /^main-.*\.js$/.test(file)) || null;
}

function findPolyfillsFile(distDir = DEFAULT_DIST_DIR) {
  return fs.readdirSync(distDir).find((file) => /^polyfills-.*\.js$/.test(file)) || null;
}

function inlineAuthAuthority(html, distDir) {
  const asset = 'assets/auth-canonical-storage-bootstrap-v1.js';
  const reference = '<script src="/' + asset + '"></script>';
  if (!html.includes(reference)) return html;
  const source = fs.readFileSync(path.join(distDir, asset), 'utf8');
  const { code } = esbuild.transformSync(source, { minify: true, charset: 'utf8' });
  if (!code.trim() || /<\/script\b/i.test(code)) throw new Error('Invalid startup authority script');
  // Keep the original execution position so callback scrubbing still precedes all resource hints.
  return html.replace(reference, () => '<script>' + code + '</script>');
}

function processModulePreload(options = {}) {
  const {
    distDir = DEFAULT_DIST_DIR,
    indexHtmlPath = path.join(distDir, 'index.html'),
    htmlFiles = DEFAULT_HTML_FILES,
    maxCriticalPreloads = DEFAULT_MAX_CRITICAL_PRELOADS,
    maxTraceDepth = DEFAULT_MAX_TRACE_DEPTH,
    maxChunkBytes = MAX_PRELOAD_CHUNK_BYTES,
    quiet = false,
  } = options;

  const mainFile = findMainFile(distDir);
  const polyfillsFile = findPolyfillsFile(distDir);
  if (!mainFile) {
    const html = readBuiltHtml(indexHtmlPath);
    const { cleanedHtml, removedCount } = removeAllModulePreload(html);
    fs.writeFileSync(indexHtmlPath, cleanedHtml);
    return { strictMode: parseStrictMode(html), removedCount, selected: [], processedHtmls: [] };
  }

  const outputs = readBuildOutputs(distDir);
  const allChunks = traceCriticalChunks(mainFile, maxTraceDepth, distDir, { quiet, outputs });
  const selected = selectCriticalChunks(
    allChunks,
    maxCriticalPreloads,
    maxChunkBytes,
    file => isEagerHomeRouteChunk(file, distDir, outputs)
      && fs.statSync(path.join(distDir, file)).size <= MAX_EAGER_HOME_ROUTE_CHUNK_BYTES,
  );
  const processedHtmls = [];

  for (const htmlFile of resolveHtmlFiles(distDir, htmlFiles)) {
    const htmlPath = path.join(distDir, htmlFile);
    const html = inlineAuthAuthority(readBuiltHtml(htmlPath), distDir);
    const strictMode = parseStrictMode(html);
    const { cleanedHtml, removedCount } = removeAllModulePreload(html);
    const entryModules = extractEntryModules(cleanedHtml, { mainFile, polyfillsFile });

    if (strictMode) {
      fs.writeFileSync(htmlPath, cleanedHtml);
      processedHtmls.push({ htmlFile, strictMode, removedCount, selected: [], entryModules });
      continue;
    }

    const nextHtml = injectModulePreloads(cleanedHtml, selected, { entryModules });
    fs.writeFileSync(htmlPath, nextHtml);
    processedHtmls.push({ htmlFile, strictMode, removedCount, selected, entryModules });
  }

  return {
    strictMode: false,
    removedCount: processedHtmls[0]?.removedCount ?? 0,
    selected,
    processedHtmls,
  };
}

function main() {
  console.log('[inject-modulepreload] 开始规范化 modulepreload...');
  const result = processModulePreload();

  if (result.strictMode) {
    console.log(`[inject-modulepreload] strict 模式：已移除 ${result.removedCount} 条 modulepreload`);
    return;
  }

  for (const html of result.processedHtmls || []) {
    console.log(
      `[inject-modulepreload] ${html.htmlFile}: 移除 ${html.removedCount} 条原始 preload，注入 ${html.entryModules.length + html.selected.length} 条 preload`
    );
    [...html.entryModules, ...html.selected].forEach((file) => {
      const targetPath = path.join(DEFAULT_DIST_DIR, file);
      const size = fs.existsSync(targetPath) ? Math.round(fs.statSync(targetPath).size / 1024) : 0;
      console.log(`  - ${file} (${size}KB)`);
    });
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_DIST_DIR,
  DEFAULT_HTML_FILES,
  DEFAULT_INDEX_HTML,
  DEFAULT_MAX_CRITICAL_PRELOADS,
  EXCLUDED_PATTERNS,
  EXCLUDED_CONTENT_MARKERS,
  MAX_PRELOAD_CHUNK_BYTES,
  extractEntryModules,
  findMainFile,
  findPolyfillsFile,
  getChunkImports,
  injectModulePreloads,
  isExcludedChunk,
  isEagerHomeRouteChunk,
  main,
  parseStrictMode,
  processModulePreload,
  readBuiltHtml,
  removeAllModulePreload,
  resolveHtmlFiles,
  selectCriticalChunks,
  traceCriticalChunks,
};
