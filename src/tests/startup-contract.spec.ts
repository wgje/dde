import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const normalizeTemplateLiteralSource = (value: string | undefined): string | undefined =>
  value?.trim().replace(/\\\$\{/g, '${');

describe('startup launch contract', () => {
  it('keeps the Text and local Gate presentation contract in production builds and deployment checks', () => {
    const read = (name: string) => fs.readFileSync(path.join(process.cwd(), name), 'utf8');
    expect(read('src/app/core/shell/workspace-shell-handoff-effect.controller.ts'))
      .toContain('requiresStartupContentView: hasStartupProjects');
    const coordinator = read('src/services/handoff-coordinator.service.ts');
    expect(coordinator).toContain('startupGateReadiness.canPublishHandoff(');
    expect(coordinator).toContain('this.isStartupContentPending()');
    expect(coordinator).toContain('startupCatalogPending');
    const text = read('src/app/features/text/components/text-view.component.ts');
    expect(text).toContain('afterRenderEffect(() =>');
    expect(text).toContain('markStartupContentViewPresented(scope)');
    expect(read('src/app/features/focus/components/gate/gate-overlay.component.ts'))
      .toContain('markGatePresented(presentationToken)');
    expect(read('.github/workflows/deploy-cloudflare-pages.yml'))
      .toContain('npm run perf:guard:startup');
  });

  it('prewarms the existing focus database without expanding the main config closure', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'main.ts'), 'utf8');
    const focusConfigSource = fs.readFileSync(
      path.join(process.cwd(), 'src/config/focus.config.ts'),
      'utf8',
    );
    const prewarmSource = fs.readFileSync(
      path.join(process.cwd(), 'src/utils/indexeddb-prewarm.ts'),
      'utf8',
    );
    const prewarm = source.indexOf("import('./src/utils/indexeddb-prewarm')");
    const startApplication = source.indexOf('async function startApplication');

    expect(prewarm).toBeGreaterThan(-1);
    expect(prewarm).toBeLessThan(startApplication);
    expect(source).toContain("initialRoute === '/' || initialRoute.startsWith('/projects')");
    expect(source).toContain('prewarmExistingFocusModeDatabase()');
    expect(source).not.toContain('FOCUS_CONFIG');
    expect(source).not.toContain("from './src/config/focus.config'");
    expect(source).not.toContain("from './src/utils/indexeddb-prewarm'");
    expect(focusConfigSource).toContain('IDB_NAME: FOCUS_MODE_DATABASE_NAME');
    expect(focusConfigSource).toContain("from './focus-database.config'");
    expect(prewarmSource).toContain('FOCUS_MODE_DATABASE_NAME');
    expect(prewarmSource).toContain("from '../config/focus-database.config'");
    expect(prewarmSource).not.toContain('FOCUS_CONFIG');
  });

  it('waits for workspace handoff before optional Supabase SDK prewarming', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'main.ts'), 'utf8');
    const prewarm = source.slice(source.indexOf('function scheduleSupabaseSdkPrewarmAfterShell()'), source.indexOf('function readStartupTraceLocationSummary()'));
    expect(prewarm).not.toContain("detail?.stage === 'launch-shell'");
    expect(prewarm).not.toContain('nanoflow:bootstrap-complete');
    expect(prewarm).toContain("window.__NANOFLOW_BOOT_STAGE__ === 'handoff'");
  });

  it('starts Text module evaluation alongside the homepage route without awaiting it', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'main.ts'), 'utf8');
    const textWarmup = source.indexOf("void import('./src/app/features/text/components/text-view.component')");
    const routeLoad = source.indexOf("import('./src/app.routes')");

    expect(textWarmup).toBeGreaterThan(-1);
    expect(textWarmup).toBeLessThan(routeLoad);
    expect(source).toContain("startupRoute === '/' || startupRoute.startsWith('/projects')");
    expect(source).not.toContain("from './src/app/features/text/components/text-view.component'");
  });

  it('app tsconfig should not inherit root test/build tool entries into Angular production compilation', () => {
    const tsconfigPath = path.join(process.cwd(), 'tsconfig.app.json');
    const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8')) as {
      include?: string[];
      files?: string[];
    };

    expect(tsconfig.files).toContain('./main.ts');
    expect(tsconfig.include).toEqual([]);
  });

  it('Angular control-flow aliases should stay on primary @if blocks', () => {
    const files = [
      'src/app/shared/components/knowledge-anchor/knowledge-anchor.component.ts',
      'src/app/shared/components/knowledge-anchor/knowledge-anchor-popover.component.ts',
    ];

    for (const file of files) {
      const source = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
      expect(source).not.toMatch(/@else\s+if\s*\([\s\S]*?;\s*as\s+\w+[\s\S]*?\)/);
    }
  });

  it('ngsw-config app-core resources should explicitly cache polyfills entry chunks', () => {
    const ngswConfigPath = path.join(process.cwd(), 'ngsw-config.json');
    const ngswConfig = JSON.parse(fs.readFileSync(ngswConfigPath, 'utf8'));
    const appCore = ngswConfig.assetGroups.find((group: { name: string }) => group.name === 'app-core');

    expect(appCore?.resources?.files).toContain('/polyfills*.js');
  });

  it('ngsw-config app-core resources should keep launch.html for legacy installed shortcuts', () => {
    const ngswConfigPath = path.join(process.cwd(), 'ngsw-config.json');
    const ngswConfig = JSON.parse(fs.readFileSync(ngswConfigPath, 'utf8'));
    const appCore = ngswConfig.assetGroups.find((group: { name: string }) => group.name === 'app-core');

    expect(appCore?.resources?.files).toContain('/launch.html');
  });

  it('ngsw-config should not proxy Supabase REST and RPC requests through dataGroups', () => {
    const ngswConfigPath = path.join(process.cwd(), 'ngsw-config.json');
    const ngswConfig = JSON.parse(fs.readFileSync(ngswConfigPath, 'utf8'));
    const dataGroups = Array.isArray(ngswConfig.dataGroups) ? ngswConfig.dataGroups : [];
    const urls = dataGroups.flatMap((group: { urls?: string[] }) => group.urls ?? []);

    expect(urls).not.toContain('https://*.supabase.co/rest/v1/*');
    expect(urls).not.toContain('https://*.supabase.co/rest/v1/rpc/*');
    expect(urls).not.toContain('https://*.supabase.co/rpc/v1/*');
  });

  it('ngsw-config should keep navigationPreload disabled so a cold gateway cannot surface phantom 504s', () => {
    // 逻辑链：hash 路由 SPA（/#/projects/:id/text）的整页加载/刷新会触发导航请求。
    // 当 navigationPreload=true 时，浏览器会在 SW 命中缓存壳之前并行向源站发起预加载请求。
    // 由于 navigationUrls 为 "/**"，ngsw 始终从缓存返回 index.html，预加载请求纯属冗余；
    // 一旦源站冷启动/网关超时返回 504，浏览器就会把它记到当前文档 URL 上，
    // 在控制台留下 “Failed to load resource: 504 (Gateway Timeout)” 的幽灵错误（页面其实已从缓存正常加载）。
    // 关闭 navigationPreload 可从根本上消除这条冗余源站请求，杜绝该幽灵 504。
    const ngswConfigPath = path.join(process.cwd(), 'ngsw-config.json');
    const ngswConfig = JSON.parse(fs.readFileSync(ngswConfigPath, 'utf8'));

    expect(ngswConfig.navigationPreload).not.toBe(true);
    expect(ngswConfig.navigationUrls).toContain('/**');
  });

  it('manifest start_url should point to root startup path instead of launch.html', () => {
    const manifestPath = path.join(process.cwd(), 'public', 'manifest.webmanifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    expect(manifest.start_url).toBe('./');
  });

  it('manifest should pin app identity to the historical launch.html install id', () => {
    const manifestPath = path.join(process.cwd(), 'public', 'manifest.webmanifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    expect(manifest.id).toBe('/launch.html');
  });

  it('manifest should focus an existing standalone client on launcher open', () => {
    const manifestPath = path.join(process.cwd(), 'public', 'manifest.webmanifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    expect(manifest.launch_handler).toEqual({ client_mode: 'focus-existing' });
  });

  it('Android TWA launcher should reuse the existing task on warm app-icon opens', () => {
    const manifestPath = path.join(process.cwd(), 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
    const manifest = fs.readFileSync(manifestPath, 'utf8');
    const launcherPath = path.join(
      process.cwd(),
      'android',
      'app',
      'src',
      'main',
      'java',
      'app',
      'nanoflow',
      'host',
      'NanoflowTwaLauncherActivity.kt',
    );
    const launcher = fs.readFileSync(
      launcherPath,
      'utf8',
    );
    const activityMatch = manifest.match(/<activity\s+[^>]*android:name="app\.nanoflow\.host\.NanoflowTwaLauncherActivity"[\s\S]*?<intent-filter>/);

    expect(activityMatch?.[0]).toContain('android:alwaysRetainTaskState="true"');
    expect(manifest).toContain('android.support.customtabs.trusted.LAUNCH_HANDLER_CLIENT_MODE');
    expect(manifest).toContain('android:value="focus-existing"');
    expect(activityMatch?.[0]).not.toContain('android:launchMode="singleTask"');
    expect(activityMatch?.[0]).not.toContain('android:taskAffinity=""');
    expect(activityMatch?.[0]).not.toContain('android:finishOnTaskLaunch="true"');
    expect(activityMatch?.[0]).not.toContain('android:excludeFromRecents="true"');
    expect(launcher).toContain('super.onCreate(null)');
    expect(launcher).not.toContain('MiuiAutostartGuide.maybePromptOnLaunch');
  });

  it('Android TWA launcher should avoid ABH splash bitmap metadata that can stall handoff', () => {
    const manifestPath = path.join(process.cwd(), 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
    const stylesPath = path.join(process.cwd(), 'android', 'app', 'src', 'main', 'res', 'values', 'styles.xml');
    const postSplashPath = path.join(
      process.cwd(),
      'android',
      'app',
      'src',
      'main',
      'res',
      'drawable',
      'nanoflow_twa_post_splash.xml',
    );
    const manifest = fs.readFileSync(manifestPath, 'utf8');
    const styles = fs.readFileSync(stylesPath, 'utf8');
    const postSplash = fs.readFileSync(postSplashPath, 'utf8');

    expect(manifest).not.toContain('android.support.customtabs.trusted.SPLASH_IMAGE_DRAWABLE');
    expect(manifest).not.toContain('android.support.customtabs.trusted.SPLASH_SCREEN_BACKGROUND_COLOR');
    expect(manifest).not.toContain('android.support.customtabs.trusted.SPLASH_SCREEN_FADE_OUT_DURATION');
    expect(styles).toContain('<style name="Theme.NanoFlow.Twa.Launcher" parent="Theme.SplashScreen">');
    expect(styles).toContain('<item name="postSplashScreenTheme">@style/Theme.NanoFlow.Twa</item>');
    expect(postSplash).toContain('@color/nanoflow_twa_launch_background');
    expect(postSplash).not.toContain('nanoflow_launcher_icon');
  });

  it('manifest launch colors should match native TWA and web loader background', () => {
    const twaLaunchBackground = '#F9F8F6';
    const manifestPath = path.join(process.cwd(), 'public', 'manifest.webmanifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      theme_color?: string;
      background_color?: string;
    };

    expect(manifest.theme_color).toBe(twaLaunchBackground);
    expect(manifest.background_color).toBe(twaLaunchBackground);

    const androidColorsPath = path.join(
      process.cwd(),
      'android',
      'app',
      'src',
      'main',
      'res',
      'values',
      'colors.xml',
    );
    const androidColors = fs.readFileSync(androidColorsPath, 'utf8');
    expect(androidColors).toContain(
      `<color name="nanoflow_twa_launch_background">${twaLaunchBackground}</color>`,
    );

    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
    expect(indexHtml).toContain(`--loader-bg: ${twaLaunchBackground};`);
  });

  it('index startup should not render launch snapshot as a blocking preview shell', () => {
    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');

    expect(indexHtml).not.toContain('loader.snapshot_visible');
    expect(indexHtml).not.toContain('snapshot-task-list');
    expect(indexHtml).not.toContain('id="snapshot-shell"');
    expect(indexHtml).toContain('不渲染静态预览');
  });

  it('prehydrates the launch snapshot without rewriting the startup hash route', () => {
    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
    const snapshotStart = indexHtml.indexOf('<!-- LAUNCH_SHARED_SNAPSHOT_RENDERER_START -->');
    const snapshotEnd = indexHtml.indexOf('<!-- LAUNCH_SHARED_SNAPSHOT_RENDERER_END -->', snapshotStart);
    const snapshotScript = indexHtml.slice(snapshotStart, snapshotEnd);

    expect(snapshotStart).toBeGreaterThan(-1);
    expect(snapshotEnd).toBeGreaterThan(snapshotStart);
    expect(snapshotScript).toContain('window.__NANOFLOW_LAUNCH_SNAPSHOT__ = snapshot;');
    expect(snapshotScript).not.toContain('history.replaceState');
    expect(snapshotScript).not.toContain('__NANOFLOW_LAUNCH_ROUTE_APPLIED__');
    expect(snapshotScript).not.toContain('openProjectTextRoute');
  });

  it('manifest should expose the approved static shortcut intents', () => {
    const manifestPath = path.join(process.cwd(), 'public', 'manifest.webmanifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    expect(manifest.shortcuts).toEqual([
      expect.objectContaining({
        url: './#/projects?entry=shortcut&intent=open-workspace',
      }),
      expect.objectContaining({
        url: './#/projects?entry=shortcut&intent=open-focus-tools',
      }),
      expect.objectContaining({
        url: './#/projects?entry=shortcut&intent=open-blackbox-recorder',
      }),
    ]);
  });

  it('manifest should no longer expose desktop widget definitions', () => {
    const manifestPath = path.join(process.cwd(), 'public', 'manifest.webmanifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    expect(manifest.widgets).toBeUndefined();
  });

  it('startup watchdog performs one route-preserving NGSW bypass without clearing local data', () => {
    const mainSource = fs.readFileSync(path.join(process.cwd(), 'main.ts'), 'utf8');
    const recoverySource = fs.readFileSync(path.join(process.cwd(), 'src/utils/startup-recovery.ts'), 'utf8');
    const timeoutStart = mainSource.indexOf("const startupTimeout = setTimeout(() => {");
    const timeoutEnd = mainSource.indexOf('}, 15000);', timeoutStart);
    const timeoutBlock = mainSource.slice(timeoutStart, timeoutEnd);

    expect(timeoutStart).toBeGreaterThan(-1);
    expect(timeoutBlock).toContain('buildStartupWorkerBypassUrl(window.location.href)');
    expect(timeoutBlock).toContain('window.location.replace(recoveryUrl)');
    expect(timeoutBlock).toContain("pushStartupTrace('app.startup_timeout'");
    expect(timeoutBlock).toContain('startupPhase');
    expect(mainSource).toContain("pushStartupTrace('app.start_phase'");
    expect(mainSource).toContain("pushStartupTrace('app.start_phase_complete'");
    expect(timeoutBlock).not.toContain('clearApplicationCaches');
    expect(timeoutBlock).not.toContain('unregisterApplicationServiceWorkers');
    expect(timeoutBlock).not.toContain('clearRecoveryStorage');
    expect(recoverySource).toContain("'ngsw-bypass'");
    expect(recoverySource).toContain("'nanoflow-startup-recovery'");
    expect(recoverySource).toContain("? 'report-only'");
  });

  it('launch loader bypasses the worker once after handoff timeout and never clears browser data', () => {
    const indexSource = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
    const launchStart = indexSource.indexOf('<!-- LAUNCH_SHARED_LOADER_DISMISS_START -->');
    const launchEnd = indexSource.indexOf('<!-- LAUNCH_SHARED_LOADER_DISMISS_END -->', launchStart);
    const loaderBlock = indexSource.slice(launchStart, launchEnd);

    expect(launchStart).toBeGreaterThan(-1);
    expect(launchEnd).toBeGreaterThan(launchStart);
    expect(loaderBlock).toContain('elapsed < 25000');
    expect(loaderBlock).toContain("currentUrl.searchParams.set('ngsw-bypass', '')");
    expect(loaderBlock).toContain("currentUrl.searchParams.set(recoveryParam, recoveryValue)");
    expect(loaderBlock).toContain('window.location.replace(currentUrl.href)');
    expect(loaderBlock).toContain('loader.handoff_timeout');
    expect(loaderBlock).toContain('loader.worker_bypass');
    expect(loaderBlock).toContain("currentUrl.searchParams.get(recoveryParam) === recoveryValue");
    const recoveryStart = loaderBlock.indexOf('var recoveryParam');
    const timeoutStart = loaderBlock.indexOf('var recoveryAttempted');
    expect(recoveryStart).toBeGreaterThan(-1);
    expect(timeoutStart).toBeGreaterThan(recoveryStart);
    const terminalErrorStart = loaderBlock.indexOf('// 超时 - 显示错误', timeoutStart);
    const recoveryPolicy = `${loaderBlock.slice(recoveryStart, loaderBlock.indexOf('function dismissLoader'))}${loaderBlock.slice(timeoutStart, terminalErrorStart)}`;
    expect(recoveryPolicy).not.toContain('caches.delete');
    expect(recoveryPolicy).not.toContain('getRegistrations');
    expect(recoveryPolicy).not.toContain('indexedDB.deleteDatabase');
  });

  it('main bootstrap should keep the legacy-compatible composed service worker entry', () => {
    const mainPath = path.join(process.cwd(), 'main.ts');
    const mainSource = fs.readFileSync(mainPath, 'utf8');

    expect(mainSource).toContain("provideServiceWorker('sw-composed.js'");
  });

  it('main bootstrap should suppress browser-network-suspended unhandled rejection noise', () => {
    const mainPath = path.join(process.cwd(), 'main.ts');
    const mainSource = fs.readFileSync(mainPath, 'utf8');

    expect(mainSource).toContain('isBrowserNetworkSuspendedReason(reason)');
    expect(mainSource).toContain('event.preventDefault();');
    expect(mainSource).toContain('BrowserNetworkSuspendedError');
    expect(mainSource).toContain('network IO suspended');
  });

  it('captures and scrubs auth callbacks before full-href telemetry or bootstrap', () => {
    const mainSource = fs.readFileSync(path.join(process.cwd(), 'main.ts'), 'utf8');
    const authoritySource = fs.readFileSync(
      path.join(process.cwd(), 'public', 'assets', 'auth-canonical-storage-bootstrap-v1.js'),
      'utf8',
    );
    const captureIndex = mainSource.indexOf('captureAndScrubAuthCallback()');
    const hrefLogIndex = mainSource.indexOf("log('当前 URL: ' + window.location.href)");
    const bootstrapIndex = mainSource.indexOf('startApplication();');

    expect(captureIndex).toBeGreaterThan(-1);
    expect(captureIndex).toBeLessThan(hrefLogIndex);
    expect(captureIndex).toBeLessThan(bootstrapIndex);
    expect(mainSource).toContain('authCallbackTelemetryBlocked');
    expect(mainSource).toContain("window.location.hash.startsWith('#/auth/callback')");
    expect(authoritySource).toContain("'/#/auth/callback'");
    expect(authoritySource).toContain('Object.freeze');
    expect(authoritySource).toContain('history.replaceState');
  });

  it('legacy sw-composed compatibility entry should keep the retirement shim but not the old desktop runtime', () => {
    const composedSwPath = path.join(process.cwd(), 'public', 'sw-composed.js');
    const composedSwSource = fs.readFileSync(composedSwPath, 'utf8');

    expect(composedSwSource).toContain("importScripts('./ngsw-worker.js');");
    expect(composedSwSource).toContain('桌面端小组件已停用');
    expect(composedSwSource).toContain('nanoflow-focus-summary');
    expect(composedSwSource).not.toContain('widget-runtime');
    expect(composedSwSource).not.toContain('widget-summary');
  });

  it('build scripts should no longer invoke desktop widget manifest preparation', () => {
    const packageJsonPath = path.join(process.cwd(), 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };

    const buildScripts = Object.entries(packageJson.scripts ?? {})
      .filter(([name]) => name.startsWith('build'))
      .map(([, command]) => command);

    expect(buildScripts.some((command) => command.includes('prepare-manifest-widgets'))).toBe(false);
  });

  it('should keep static tombstone assets for retired desktop widget hosts', () => {
    const templatePath = path.join(process.cwd(), 'public', 'widgets', 'templates', 'focus-summary.json');
    const dataPath = path.join(process.cwd(), 'public', 'widgets', 'templates', 'focus-data.json');

    const template = JSON.parse(fs.readFileSync(templatePath, 'utf8')) as { body?: Array<{ text?: string }> };
    const data = JSON.parse(fs.readFileSync(dataPath, 'utf8')) as { message?: string; detail?: string };

    expect(Array.isArray(template.body)).toBe(true);
    expect(data.message).toContain('桌面端小组件已停用');
    expect(data.detail).toContain('Android 手机端小组件');
  });

  it('deployment configs should keep the retirement compatibility assets uncached', () => {
    const vercelConfig = fs.readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8');
    const netlifyConfig = fs.readFileSync(path.join(process.cwd(), 'netlify.toml'), 'utf8');

    expect(vercelConfig).toContain('"source": "/ngsw-worker.js"');
    expect(vercelConfig).toContain('"source": "/sw-composed.js"');
    expect(vercelConfig).toContain('"source": "/widgets/templates/(.*)"');
    expect(vercelConfig).toContain('"value": "no-cache"');

    expect(netlifyConfig).toContain('for = "/ngsw-worker.js"');
    expect(netlifyConfig).toContain('for = "/sw-composed.js"');
    expect(netlifyConfig).toContain('for = "/widgets/templates/*"');
    expect(netlifyConfig).toContain('Cache-Control = "no-cache"');
  });

  it('sw-composed tombstone payload should stay aligned with the static retirement assets', () => {
    const composedSwSource = fs.readFileSync(path.join(process.cwd(), 'public', 'sw-composed.js'), 'utf8');
    const templateSource = fs.readFileSync(path.join(process.cwd(), 'public', 'widgets', 'templates', 'focus-summary.json'), 'utf8').trim();
    const dataSource = fs.readFileSync(path.join(process.cwd(), 'public', 'widgets', 'templates', 'focus-data.json'), 'utf8').trim();

    const templateMatch = composedSwSource.match(/const TEMPLATE = `([\s\S]*?)`;/);
    const dataMatch = composedSwSource.match(/const DATA = `([\s\S]*?)`;/);

    expect(normalizeTemplateLiteralSource(templateMatch?.[1])).toBe(templateSource);
    expect(dataMatch?.[1]?.trim()).toBe(dataSource);
  });
});
