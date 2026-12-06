import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasDifferentInstalledShell } from './sw-installed-version';

async function hash(manifest: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(JSON.stringify(manifest)));
  return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
}
function entry(): void { const script = document.createElement('script'); script.type='application/json'; script.src='/main-OLD.js'; script.dataset.pwaTest='true'; document.head.append(script); }
afterEach(() => { document.querySelectorAll('[data-pwa-test]').forEach(element => element.remove()); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('installed shell evidence', () => {
  it('recovers an installed newer shell using its exact manifest fingerprint without storage writes', async () => {
    entry(); const manifest={hashTable:{'/main-NEW.js':'hash'}};
    const fetcher=vi.fn().mockResolvedValue({ok:true,json:async()=>manifest}); vi.stubGlobal('fetch',fetcher);
    const storage=vi.spyOn(Storage.prototype,'setItem');
    expect(await hasDifferentInstalledShell(await hash(manifest))).toBe(true);
    expect(fetcher).toHaveBeenCalledWith('/ngsw.json?ngsw-bypass=true',expect.objectContaining({cache:'no-store',signal:expect.any(AbortSignal)}));
    expect(storage).not.toHaveBeenCalled();
  });
  it('does not mistake a newer server deployment for an installed version', async () => {
    entry(); const current={hashTable:{'/main-OLD.js':'hash'}}; const next={hashTable:{'/main-NEW.js':'hash'}};
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>next}));
    expect(await hasDifferentInstalledShell(await hash(current))).toBe(false);
  });
  it('does not prompt the current shell or infer identity without one main entry', async () => {
    entry(); const manifest={hashTable:{'/main-OLD.js':'hash'}};
    const fetcher=vi.fn().mockResolvedValue({ok:true,json:async()=>manifest}); vi.stubGlobal('fetch',fetcher);
    expect(await hasDifferentInstalledShell(await hash(manifest))).toBe(false);
    document.querySelector('[data-pwa-test]')!.remove(); fetcher.mockClear();
    expect(await hasDifferentInstalledShell(await hash(manifest))).toBe(false); expect(fetcher).not.toHaveBeenCalled();
  });
  it('fails closed for unavailable or malformed evidence', async () => {
    entry(); const fetcher=vi.fn().mockRejectedValue(new Error('offline')); vi.stubGlobal('fetch',fetcher);
    expect(await hasDifferentInstalledShell('a'.repeat(40))).toBe(false);
    expect(await hasDifferentInstalledShell('invalid')).toBe(false);
  });
});
