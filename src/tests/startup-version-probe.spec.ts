import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function createHarness(options: { expectedHash?: string; search?: string } = {}) {
  const html = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  const source = html.match(/<script id="canonical-origin-gate">([\s\S]*?)<\/script>/)?.[1];
  if (!source) throw new Error('Missing canonical origin gate');
  const values = new Map<string, string>([['nanoflow.ngswHash', 'installed-version']]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  const reload = vi.fn();
  const replace = vi.fn();
  const deleteCache = vi.fn().mockResolvedValue(true);
  const unregister = vi.fn().mockResolvedValue(true);
  const caches = { keys: vi.fn().mockResolvedValue(['ngsw:offline-assets']), delete: deleteCache };
  const timers: Array<() => void> = [];
  let resolveVersion!: (value: unknown) => void;
  const fetchVersion = vi.fn(() => new Promise(resolve => { resolveVersion = resolve; }));
  const windowState = {
    caches,
    location: {
      origin: 'https://nanoflow.pages.dev', protocol: 'https:',
      pathname: '/', search: options.search ?? '', hash: '#/projects/p1/text',
      href: `https://nanoflow.pages.dev/${options.search ?? ''}#/projects/p1/text`,
      reload, replace,
    },
  };
  vm.runInNewContext(source.replace(
    "var EXPECTED_NGSW_HASH = '';",
    `var EXPECTED_NGSW_HASH = ${JSON.stringify(options.expectedHash ?? '')};`,
  ), {
    window: windowState, localStorage: storage, sessionStorage: storage,
    navigator: { serviceWorker: { getRegistrations: vi.fn().mockResolvedValue([{ unregister }]) } },
    caches,
    fetch: fetchVersion, setTimeout: (callback: () => void) => timers.push(callback),
    Promise, URL,
  });
  return {
    reload, replace, deleteCache, unregister, storage, windowState, fetchVersion,
    async receiveVersion(hash: string) {
      resolveVersion({ ok: true, json: async () => ({ ngswHash: hash }) });
      // Drain the real Promise chain, including SW cleanup if it was triggered.
      for (let step = 0; step < 16; step++) await Promise.resolve();
    },
    async flushCleanup() {
      for (let step = 0; step < 16; step++) await Promise.resolve();
    },
  };
}

describe('startup version probe', () => {
  it('preserves the displayed document and offline assets when a newer deployment responds late', async () => {
    const h = createHarness();
    await h.receiveVersion('new-deployment');
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.replace).not.toHaveBeenCalled();
    expect(h.deleteCache).not.toHaveBeenCalled();
    expect(h.unregister).not.toHaveBeenCalled();
  });

  it('preserves the current document when the build embeds a changed manifest hash', () => {
    const h = createHarness({ expectedHash: 'new-deployment' });
    expect(h.deleteCache).not.toHaveBeenCalled();
    expect(h.unregister).not.toHaveBeenCalled();
    expect(h.storage.getItem('__NANOFLOW_WRITE_GUARD__')).not.toBe('export-only');
  });

  it('keeps explicit forceSwReset recovery available', async () => {
    const h = createHarness({ search: '?forceSwReset=1' });
    await h.flushCleanup();
    expect(h.deleteCache).toHaveBeenCalledWith('ngsw:offline-assets');
    expect(h.unregister).toHaveBeenCalledOnce();
    expect(h.replace).toHaveBeenCalledWith('https://nanoflow.pages.dev/#/projects/p1/text');
  });
});
