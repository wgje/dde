/** Recover a missed ready event without activating, navigating or clearing data. */
export async function hasDifferentInstalledShell(installedHash: string): Promise<boolean> {
  if (!/^[a-f0-9]{40}$/.test(installedHash) || typeof document === 'undefined'
    || typeof location === 'undefined' || !globalThis.crypto?.subtle) return false;
  const entries = [...document.querySelectorAll<HTMLScriptElement>('script[src]')]
    .map(script => new URL(script.src, location.href))
    .filter(url => url.origin === location.origin && /^\/main[-.][^/]+\.js$/.test(url.pathname));
  if (entries.length !== 1) return false;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 5000);
  try {
    const response = await fetch('/ngsw.json?ngsw-bypass=true', {
      cache: 'no-store', credentials: 'same-origin', signal: abort.signal,
    });
    if (!response.ok) return false;
    const manifest: unknown = await response.json();
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
    // Angular identifies a manifest by SHA-1(JSON.stringify(parsedManifest)). A
    // network manifest alone proves availability, not installation in this worker.
    const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(JSON.stringify(manifest)));
    const observed = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
    if (observed !== installedHash) return false;
    const table = (manifest as { hashTable?: unknown }).hashTable;
    if (!table || typeof table !== 'object' || Array.isArray(table)) return false;
    const hashes = table as Record<string, unknown>;
    const mainEntries = Object.keys(hashes).filter(key => /^\/main[-.][^/]+\.js$/.test(key));
    return mainEntries.length === 1 && typeof hashes[mainEntries[0]] === 'string'
      && !Object.hasOwn(hashes, entries[0].pathname);
  } catch {
    return false; // Offline, malformed and mismatched manifests never prompt a reload.
  } finally { clearTimeout(timer); }
}
