import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { DataPreloaderService } from './data-preloader.service';

vi.mock('../environments/environment', () => ({ environment: {
  supabaseUrl: 'https://preloadtest.supabase.co', supabaseAnonKey: 'synthetic-publishable-key',
} }));

function indexPreloadScript(): string {
  const html = readFileSync('index.html', 'utf8');
  const start = html.indexOf('<!-- 数据预加载（默认禁用，仅结构初始化） -->');
  const section = html.slice(start);
  const script = section.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (start < 0 || !script) throw new Error('Actual index preload script is missing');
  return script.replace(/var preloadSupabaseUrl = '[^']*'/, "var preloadSupabaseUrl = 'https://preloadtest.supabase.co'")
    .replace(/var supabaseUrl = '[^']*'/, "var supabaseUrl = 'https://preloadtest.supabase.co'")
    .replace(/var supabaseAnonKey = '[^']*'/, "var supabaseAnonKey = 'synthetic-publishable-key'");
}

async function runPreload(script: string, options: { enabled?: boolean; directPreview?: boolean; ok?: boolean } = {}) {
  const state: { __NANOFLOW_BOOT_FLAGS__: Record<string, boolean>; __NANOFLOW_DIRECT_PREVIEW__: boolean;
    __PRELOADED_DATA__?: { serverTime: unknown; projects: unknown } } = {
    __NANOFLOW_BOOT_FLAGS__: options.enabled === undefined ? {} : { DISABLE_INDEX_DATA_PRELOAD_V1: !options.enabled },
    __NANOFLOW_DIRECT_PREVIEW__: options.directPreview ?? false,
  };
  const fetch = vi.fn(async () => ({ ok: options.ok ?? true, json: async () => ({ code: 'P0001', message: 'UPGRADE_REQUIRED' }) }));
  const localStorage = { getItem: vi.fn((key: string) => key === 'sb-preloadtest-auth-token'
    ? JSON.stringify({ access_token: 'synthetic-test-token', expires_at: Math.floor(Date.now() / 1000) + 3600 }) : null) };
  runInNewContext(script.replace(/^<script>\s*|\s*<\/script>$/g, ''), {
    window: state, navigator: {}, URL, localStorage, fetch,
    requestIdleCallback: (fn: (deadline: { didTimeout: boolean }) => void) => fn({ didTimeout: true }),
    setTimeout: (fn: () => void) => fn(),
  });
  // The inline promise chain never performs real network or storage writes.
  await new Promise(resolve => setTimeout(resolve, 0));
  return { fetch, state };
}

describe('real index and documented data preload protocol', () => {
  it.each(['actual-index', 'documented-helper'] as const)('carries the v2 read capability on both %s requests', async source => {
    const script = source === 'actual-index' ? indexPreloadScript() : DataPreloaderService.getPreloadScript();
    const { fetch } = await runPreload(script, { enabled: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const call of fetch.mock.calls as unknown as [string, { headers: Record<string, string> }][]) {
      expect(call[0]).toContain('https://preloadtest.supabase.co/rest/v1/');
      expect(call[1].headers['x-nanoflow-connection-identity']).toBe('2');
    }
  });
  it.each(['actual-index', 'documented-helper'] as const)('never publishes a rejected HTTP response from %s as metadata', async source => {
    const script = source === 'actual-index' ? indexPreloadScript() : DataPreloaderService.getPreloadScript();
    const { state } = await runPreload(script, { enabled: true, ok: false });
    expect(state.__PRELOADED_DATA__).toMatchObject({ serverTime: null, projects: null });
  });
  it('keeps the actual preload off by default, including any session hint', async () => {
    const { fetch } = await runPreload(indexPreloadScript()); expect(fetch).not.toHaveBeenCalled();
  });
  it('does not preload in an isolated development preview even when explicitly enabled', async () => {
    const { fetch } = await runPreload(indexPreloadScript(), { enabled: true, directPreview: true });
    expect(fetch).not.toHaveBeenCalled();
  });
});
