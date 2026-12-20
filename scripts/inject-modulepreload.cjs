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
 *   5. awaited @angular/service-worker facade 优先于 idle Web Vitals 占用 8-link 预算
 *   6. 首页根路径以非阻塞 inline module prewarm 提前解析 app-routes 与 Text 静态闭包
 */

const fs = require('fs');
const path = require('path');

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
  /src[\\/]app[\\/]features[\\/]text[\\/]components[\\/]text-view\.component\.ts$/i,
  /src[\\/]app[\\/]core[\\/]shell[\\/]workspace-sidebar-panel\.component\.ts$/i,
  /src[\\/]app[\\/]features[\\/]flow[\\/]components[\\/]flow-view\.component\.ts$/i,
  /src[\\/]app[\\/]features[\\/]parking[\\/].*parking-dock/i,
  /focus-mode/i,
  /gojs/i,
  /sentry/i,
  /supabase/i,
  /angular[\\/]compiler/i,
];
const STARTUP_FIRST_SCREEN_LEAF_INPUTS = [
  'src/app/features/text/components/text-view.component.ts',
  'src/app/core/shell/workspace-sidebar-panel.component.ts',
];
const STARTUP_FIRST_SCREEN_LEAF_FORBIDDEN_INPUT_PATTERNS = [
  /src[\\/]app[\\/]features[\\/]flow[\\/]components[\\/]flow-view\.component/i,
  /src[\\/]app[\\/]features[\\/]parking[\\/].*parking-dock/i,
  /focus-mode/i,
  /gojs/i,
  /sentry/i,
  /supabase/i,
  /angular[\\/]compiler/i,
];
const SERVICE_WORKER_INPUT_MARKER =
  'node_modules/@angular/service-worker/fesm2022/service-worker.mjs';
const DEFERRED_WEB_VITALS_INPUT_MARKER =
  'src/services/web-vitals.service.ts';
const HOME_MODULE_PREWARM_SCRIPT_MARKER = 'data-nanoflow-home-prewarm';
const HOME_MODULE_PREWARM_SCRIPT_COMMENT =
  'home-module-prewarm (auto-generated)';
const HOME_MODULE_PREWARM_SCRIPT_PATTERN = new RegExp(
  `(?:\\s*<!--\\s*home-module-prewarm \\(auto-generated\\)\\s*-->)?\\s*` +
    `<script\\b[^>]*\\b${HOME_MODULE_PREWARM_SCRIPT_MARKER}\\b[^>]*>[\\s\\S]*?<\\/script>`,
  'gi',
);
const CRITICAL_MODULEPRELOAD_COMMENT_PATTERN =
  /\s*<!--\s*critical-path modulepreload \(auto-generated, shared startup deps only\)\s*-->/gi;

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
    cleanedHtml: html
      .replace(pattern, '')
      .replace(CRITICAL_MODULEPRELOAD_COMMENT_PATTERN, ''),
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

function readStatsOutputs(distDir = DEFAULT_DIST_DIR) {
  const statsPath = path.join(distDir, '..', 'stats.json');
  if (!fs.existsSync(statsPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(statsPath, 'utf8')).outputs || null;
  } catch {
    return null;
  }
}

function isEagerHomeRouteOutput(output) {
  const inputs = Object.keys(output?.inputs || {});
  return inputs.some((input) => input.endsWith('src/app.routes.ts'))
    && inputs.some((input) => input.includes('workspace-shell.component.ts'))
    && inputs.some((input) => input.includes('project-shell.component.ts'))
    && !inputs.some(input => EAGER_HOME_ROUTE_FORBIDDEN_INPUT_PATTERNS.some(pattern => pattern.test(input)));
}

function getEagerHomeRouteChunkFile(outputs) {
  if (!outputs) return null;
  return Object.entries(outputs)
    .filter(([key, output]) => /^chunk-.*\.js$/.test(key) && isEagerHomeRouteOutput(output))
    .sort(([, left], [, right]) => Number(right?.bytes || 0) - Number(left?.bytes || 0))[0]?.[0]
    || null;
}

function getStartupFirstScreenLeafChunkFiles(distDir = DEFAULT_DIST_DIR, outputsOverride) {
  const outputs = outputsOverride || readStatsOutputs(distDir);
  const eagerRouteFile = getEagerHomeRouteChunkFile(outputs);
  if (!outputs || !eagerRouteFile) return [];
  const dynamicImports = new Set(
    (outputs[eagerRouteFile]?.imports || [])
      .filter((item) => item?.kind === 'dynamic-import' && typeof item.path === 'string')
      .map((item) => item.path),
  );
  const matched = [];
  for (const marker of STARTUP_FIRST_SCREEN_LEAF_INPUTS) {
    const chunk = Object.entries(outputs).find(([file, output]) => {
      if (!dynamicImports.has(file)) return false;
      const inputs = Object.keys(output?.inputs || {});
      return inputs.some((input) => input.endsWith(marker))
        && !inputs.some(input => STARTUP_FIRST_SCREEN_LEAF_FORBIDDEN_INPUT_PATTERNS.some(pattern => pattern.test(input)));
    });
    if (chunk && !matched.includes(chunk[0])) matched.push(chunk[0]);
  }
  return matched;
}

function isStartupFirstScreenLeafChunk(file, distDir = DEFAULT_DIST_DIR) {
  return getStartupFirstScreenLeafChunkFiles(distDir).includes(file);
}

function isAllowedStartupPreloadChunk(file, distDir = DEFAULT_DIST_DIR) {
  return isEagerHomeRouteChunk(file, distDir)
    || isStartupFirstScreenLeafChunk(file, distDir);
}

function getStatsDynamicImports(file, distDir = DEFAULT_DIST_DIR) {
  const outputs = readStatsOutputs(distDir);
  return (outputs?.[file]?.imports || [])
    .filter((item) => item?.kind === 'dynamic-import' && typeof item.path === 'string')
    .map((item) => item.path);
}

function outputContainsInput(output, inputMarker) {
  return Object.keys(output?.inputs || {}).some(input =>
    input.replace(/\\/g, '/').endsWith(inputMarker),
  );
}

function isDeferredWebVitalsChunk(file, distDir = DEFAULT_DIST_DIR, outputsOverride) {
  const outputs = outputsOverride || readStatsOutputs(distDir);
  return outputContainsInput(outputs?.[file], DEFERRED_WEB_VITALS_INPUT_MARKER);
}

function getServiceWorkerPreloadChunkFile(distDir = DEFAULT_DIST_DIR, outputsOverride) {
  const outputs = outputsOverride || readStatsOutputs(distDir);
  if (!outputs) return null;

  const mainFile = Object.keys(outputs).find(file => /^main-.*\.js$/.test(file));
  if (!mainFile) return null;

  const dynamicRoots = (outputs[mainFile]?.imports || [])
    .filter(item => item?.kind === 'dynamic-import' && typeof item.path === 'string')
    .map(item => item.path);
  const matches = [];

  for (const rootFile of dynamicRoots) {
    if (!fs.existsSync(path.join(distDir, rootFile))) continue;
    const queue = [{ file: rootFile, depth: 0 }];
    const visited = new Set();

    while (queue.length > 0) {
      const { file, depth } = queue.shift();
      if (visited.has(file)) continue;
      visited.add(file);

      if (outputContainsInput(outputs[file], SERVICE_WORKER_INPUT_MARKER)) {
        matches.push({ file: rootFile, depth });
        break;
      }

      for (const imported of outputs[file]?.imports || []) {
        if (
          imported?.kind === 'import-statement'
          && typeof imported.path === 'string'
          && !visited.has(imported.path)
        ) {
          queue.push({ file: imported.path, depth: depth + 1 });
        }
      }
    }
  }

  matches.sort((left, right) =>
    left.depth - right.depth || left.file.localeCompare(right.file),
  );
  return matches[0]?.file || null;
}

function isHomeModulePrewarmRoute(pathname, search, hash, directPreview) {
  if (directPreview) return false;
  const path = (pathname || '/').replace(/\/+$/, '') || '/';
  hash = hash || '';
  const route = hash.indexOf('#/') === 0
    ? hash.slice(1).split('?')[0].replace(/\/+$/, '') || '/'
    : path;
  const blocked = /^\/(?:auth\/callback|dev-preview)(?:\/|$)/;
  return /^\/(?:$|projects(?:\/|$))/.test(route)
    && !blocked.test(path)
    && !blocked.test(route)
    && !/(?:access_?token|refresh_?token|id_token|token_hash|code|error(?:_code|_description)?)=/i
      .test((search || '') + hash);
}

function getHomeModulePrewarmChunkFiles(distDir = DEFAULT_DIST_DIR, outputsOverride) {
  const outputs = outputsOverride || readStatsOutputs(distDir);
  const eagerRouteFile = getEagerHomeRouteChunkFile(outputs);
  if (!outputs || !eagerRouteFile) return [];

  const textChunkFile = getStartupFirstScreenLeafChunkFiles(distDir, outputs)
    .find(file => outputContainsInput(outputs[file], STARTUP_FIRST_SCREEN_LEAF_INPUTS[0]));
  return [...new Set([eagerRouteFile, textChunkFile].filter(file =>
    typeof file === 'string' && fs.existsSync(path.join(distDir, file)),
  ))];
}

function buildHomeModulePrewarmScript(modules = []) {
  const prewarmModules = [...new Set(modules.filter(file =>
    typeof file === 'string' && /^[A-Za-z0-9._-]+\.js$/.test(file),
  ))];
  if (prewarmModules.length === 0) return '';

  const imports = prewarmModules
    .map(file => `import('/${file}').catch(function(){});`)
    .join('');
  return [
    `<script type="module" async ${HOME_MODULE_PREWARM_SCRIPT_MARKER}>`,
    isHomeModulePrewarmRoute.toString().replace(/\s+/g, ' '),
    ';try{var l=location;if(isHomeModulePrewarmRoute(',
    'l.pathname,l.search,l.hash,window.__NANOFLOW_DIRECT_PREVIEW__===true)){',
    imports,
    '}}catch(e){}',
    '</script>',
  ].join('');
}

function removeHomeModulePrewarmScript(html) {
  return html.replace(HOME_MODULE_PREWARM_SCRIPT_PATTERN, '');
}

function isExcludedChunk(file, distDir = DEFAULT_DIST_DIR, options = {}) {
  const {
    excludedPatterns = EXCLUDED_PATTERNS,
    excludedContentMarkers = EXCLUDED_CONTENT_MARKERS,
    quiet = false,
  } = options;

  const filepath = path.join(distDir, file);
  if (!fs.existsSync(filepath)) {
    return true;
  }

  if (isDeferredWebVitalsChunk(file, distDir)) {
    return true;
  }

  if (isAllowedStartupPreloadChunk(file, distDir)) {
    return false;
  }

  if (excludedPatterns.some((pattern) => pattern.test(file))) {
    return true;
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

function isEagerHomeRouteChunk(file, distDir = DEFAULT_DIST_DIR) {
  const outputs = readStatsOutputs(distDir);
  return !!outputs?.[file] && isEagerHomeRouteOutput(outputs[file]);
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

    const imports = [...new Set([
      ...getChunkImports(file, distDir),
      ...getStatsDynamicImports(file, distDir),
    ])];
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
  requiredFiles = [],
) {
  const required = new Set(requiredFiles);
  const candidates = chunks.filter((chunk) =>
    chunk.size <= maxChunkBytes || isAllowedLargeChunk(chunk.file),
  );
  candidates.sort((left, right) => {
    if (left.depth !== right.depth) return left.depth - right.depth;
    return right.size - left.size;
  });

  const requiredChunks = candidates.filter((chunk) => required.has(chunk.file));
  const optionalChunks = candidates.filter((chunk) => !required.has(chunk.file));
  const remaining = Math.max(0, maxCount - requiredChunks.length);
  return [...requiredChunks, ...optionalChunks.slice(0, remaining)]
    .map((chunk) => chunk.file);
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
  const homeModulePrewarmScript = buildHomeModulePrewarmScript(
    options.homePrewarmModules || [],
  );
  if (preloadModules.length === 0 && !homeModulePrewarmScript) return html;

  const sections = [];
  if (preloadModules.length > 0) {
    const links = preloadModules
      .map((moduleName) => `<link rel="modulepreload" href="/${moduleName}">`)
      .join('\n  ');
    sections.push(`<!-- critical-path modulepreload (auto-generated, shared startup deps only) -->
  ${links}`);
  }
  if (homeModulePrewarmScript) {
    sections.push(`<!-- ${HOME_MODULE_PREWARM_SCRIPT_COMMENT} -->
  ${homeModulePrewarmScript}`);
  }

  const snippet = `
  ${sections.join('\n  ')}
`;

  return html.replace('</head>', `${snippet}</head>`);
}

function findMainFile(distDir = DEFAULT_DIST_DIR) {
  return fs.readdirSync(distDir).find((file) => /^main-.*\.js$/.test(file)) || null;
}

function findPolyfillsFile(distDir = DEFAULT_DIST_DIR) {
  return fs.readdirSync(distDir).find((file) => /^polyfills-.*\.js$/.test(file)) || null;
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
    const { cleanedHtml, removedCount } = removeAllModulePreload(
      removeHomeModulePrewarmScript(html),
    );
    fs.writeFileSync(indexHtmlPath, cleanedHtml);
    return {
      strictMode: parseStrictMode(html),
      removedCount,
      selected: [],
      homePrewarmModules: [],
      processedHtmls: [],
    };
  }

  const allChunks = traceCriticalChunks(mainFile, maxTraceDepth, distDir, { quiet });
  const eagerRouteFile = getEagerHomeRouteChunkFile(readStatsOutputs(distDir));
  const firstScreenLeafChunks = getStartupFirstScreenLeafChunkFiles(distDir);
  const serviceWorkerPreloadFile = getServiceWorkerPreloadChunkFile(distDir);
  const requiredPreloadFiles = [
    eagerRouteFile,
    ...firstScreenLeafChunks,
    serviceWorkerPreloadFile,
  ].filter(Boolean);
  const tracedFiles = new Set(allChunks.map((chunk) => chunk.file));
  for (const file of requiredPreloadFiles) {
    if (tracedFiles.has(file) || !fs.existsSync(path.join(distDir, file))) continue;
    allChunks.push({ file, depth: maxTraceDepth, size: fs.statSync(path.join(distDir, file)).size });
  }
  const selected = selectCriticalChunks(
    allChunks,
    maxCriticalPreloads,
    maxChunkBytes,
    file => (
      isEagerHomeRouteChunk(file, distDir)
      && fs.statSync(path.join(distDir, file)).size <= MAX_EAGER_HOME_ROUTE_CHUNK_BYTES
    ) || isStartupFirstScreenLeafChunk(file, distDir),
    requiredPreloadFiles,
  );
  const homePrewarmModules = getHomeModulePrewarmChunkFiles(distDir);
  const processedHtmls = [];

  for (const htmlFile of resolveHtmlFiles(distDir, htmlFiles)) {
    const htmlPath = path.join(distDir, htmlFile);
    const html = readBuiltHtml(htmlPath);
    const strictMode = parseStrictMode(html);
    const { cleanedHtml, removedCount } = removeAllModulePreload(
      removeHomeModulePrewarmScript(html),
    );
    const entryModules = extractEntryModules(cleanedHtml, { mainFile, polyfillsFile });

    if (strictMode) {
      fs.writeFileSync(htmlPath, cleanedHtml);
      processedHtmls.push({
        htmlFile,
        strictMode,
        removedCount,
        selected: [],
        entryModules,
        homePrewarmModules: [],
      });
      continue;
    }

    const nextHtml = injectModulePreloads(cleanedHtml, selected, {
      entryModules,
      homePrewarmModules,
    });
    fs.writeFileSync(htmlPath, nextHtml);
    processedHtmls.push({
      htmlFile,
      strictMode,
      removedCount,
      selected,
      entryModules,
      homePrewarmModules,
    });
  }

  return {
    strictMode: false,
    removedCount: processedHtmls[0]?.removedCount ?? 0,
    selected,
    homePrewarmModules,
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
  buildHomeModulePrewarmScript,
  extractEntryModules,
  findMainFile,
  findPolyfillsFile,
  getChunkImports,
  getEagerHomeRouteChunkFile,
  getHomeModulePrewarmChunkFiles,
  getServiceWorkerPreloadChunkFile,
  getStartupFirstScreenLeafChunkFiles,
  injectModulePreloads,
  isAllowedStartupPreloadChunk,
  isDeferredWebVitalsChunk,
  isExcludedChunk,
  isEagerHomeRouteChunk,
  isHomeModulePrewarmRoute,
  isStartupFirstScreenLeafChunk,
  main,
  parseStrictMode,
  processModulePreload,
  readBuiltHtml,
  removeAllModulePreload,
  removeHomeModulePrewarmScript,
  resolveHtmlFiles,
  selectCriticalChunks,
  traceCriticalChunks,
};
