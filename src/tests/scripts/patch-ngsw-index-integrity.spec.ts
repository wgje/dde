import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { patchNgswWorkerIndexIntegritySource } = require('../../../scripts/patch-ngsw-index-integrity.cjs');
const UPSTREAM_WORKER_PATH = require.resolve('@angular/service-worker/ngsw-worker.js');
const BASE = 'http://localhost:4100/';

type Manifest = {
  configVersion: number;
  timestamp: number;
  index: string;
  assetGroups: Array<Record<string, unknown>>;
  dataGroups: unknown[];
  hashTable: Record<string, string>;
  navigationUrls: Array<{ positive: boolean; regex: string }>;
  navigationRequestStrategy: string;
};

type CacheEntry = { request: ScopedRequest; response: Response };

function sha1(value: string | Uint8Array): string {
  return createHash('sha1').update(value).digest('hex');
}

class ScopedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly mode: string;
  readonly credentials: string;
  readonly cache: string;
  readonly redirect: string;
  readonly destination: string;

  constructor(input: string | ScopedRequest, init: Record<string, any> = {}) {
    const source = typeof input === 'string' ? null : input;
    const rawUrl = typeof input === 'string' ? input : input.url;
    this.url = new URL(rawUrl, BASE).href;
    this.method = init.method ?? source?.method ?? 'GET';
    this.headers = new Headers(init.headers ?? source?.headers);
    this.mode = init.mode ?? source?.mode ?? 'cors';
    this.credentials = init.credentials ?? source?.credentials ?? 'same-origin';
    this.cache = init.cache ?? source?.cache ?? 'default';
    this.redirect = init.redirect ?? source?.redirect ?? 'follow';
    this.destination = source?.destination ?? '';
  }

  clone(): ScopedRequest {
    return new ScopedRequest(this.url, {
      method: this.method,
      headers: new Headers(this.headers),
      mode: this.mode,
      credentials: this.credentials,
      cache: this.cache,
      redirect: this.redirect,
    });
  }
}

class FakeCache {
  readonly entries = new Map<string, CacheEntry>();

  constructor(readonly name: string) {}

  async match(request: ScopedRequest): Promise<Response | undefined> {
    return this.entries.get(request.url)?.response.clone();
  }

  async put(request: ScopedRequest, response: Response): Promise<void> {
    this.entries.set(request.url, { request: request.clone(), response: response.clone() });
  }

  async delete(request: ScopedRequest): Promise<boolean> {
    return this.entries.delete(request.url);
  }

  async keys(): Promise<ScopedRequest[]> {
    return [...this.entries.values()].map(entry => entry.request.clone());
  }
}

class FakeCacheStorage {
  readonly caches = new Map<string, FakeCache>();

  async open(name: string): Promise<FakeCache> {
    let cache = this.caches.get(name);
    if (!cache) {
      cache = new FakeCache(name);
      this.caches.set(name, cache);
    }
    return cache;
  }

  async keys(): Promise<string[]> {
    return [...this.caches.keys()];
  }

  async delete(name: string): Promise<boolean> {
    return this.caches.delete(name);
  }

  async has(name: string): Promise<boolean> {
    return this.caches.has(name);
  }
}

class FakeClient {
  readonly id = 'client-1';
  readonly messages: unknown[] = [];

  postMessage(message: unknown): void {
    this.messages.push(message);
  }
}

function manifestFor(
  timestamp: number,
  expectedIndexSha1: string,
  extraHashes: Record<string, string> = {},
): Manifest {
  const extraUrls = Object.keys(extraHashes);
  return {
    configVersion: 1,
    timestamp,
    index: '/index.html',
    assetGroups: [{
      name: 'app-core',
      installMode: 'prefetch',
      updateMode: 'prefetch',
      cacheQueryOptions: { ignoreVary: true },
      urls: ['/index.html', ...extraUrls],
      patterns: [],
    }],
    dataGroups: [],
    hashTable: { '/index.html': expectedIndexSha1, ...extraHashes },
    navigationUrls: [{ positive: true, regex: '^/.*$' }],
    navigationRequestStrategy: 'performance',
  };
}

function manifestHash(manifest: Manifest): string {
  return sha1(JSON.stringify(manifest));
}

function assetCacheName(manifest: Manifest): string {
  return `ngsw:/:${manifestHash(manifest)}:assets:app-core:cache`;
}

function createWorkerHarness(source: string, manifest: Manifest, initialNetworkIndex: string | null) {
  const state = {
    manifest,
    networkIndex: initialNetworkIndex,
    offline: false,
    requests: [] as string[],
  };
  const caches = new FakeCacheStorage();
  const listeners = new Map<string, Array<(event: any) => void>>();
  const client = new FakeClient();
  const scope: Record<string, any> = {};
  scope.addEventListener = (type: string, listener: (event: any) => void) => {
    const registered = listeners.get(type) ?? [];
    registered.push(listener);
    listeners.set(type, registered);
  };
  scope.skipWaiting = async () => undefined;
  scope.location = new URL(BASE);
  scope.registration = {
    scope: BASE,
    active: null,
    showNotification: async () => undefined,
    unregister: async () => true,
  };
  scope.clients = {
    claim: async () => undefined,
    matchAll: async () => [client],
    get: async (id: string) => id === client.id ? client : undefined,
  };
  scope.caches = caches;
  scope.fetch = async (request: ScopedRequest) => {
    const url = new URL(request.url);
    state.requests.push(url.href);
    if (state.offline) throw new TypeError('offline');
    if (url.pathname === '/ngsw.json') {
      return new Response(JSON.stringify(state.manifest), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/index.html') {
      if (state.networkIndex === null) throw new TypeError('offline');
      return new Response(state.networkIndex, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const sandbox = scope;
  Object.assign(sandbox, {
    self: sandbox,
    Request: ScopedRequest,
    Response,
    Headers,
    URL,
    crypto: globalThis.crypto,
    structuredClone,
    TextEncoder,
    TextDecoder,
    console: { log: () => undefined, warn: () => undefined, error: () => undefined },
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    Client: FakeClient,
  });
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'ngsw-worker.js' });

  async function dispatchFetch(
    url = '/',
    options: { mode?: string; headers?: Record<string, string> } = {},
  ) {
    const handlers = listeners.get('fetch') ?? [];
    expect(handlers).toHaveLength(1);
    const mode = options.mode ?? 'navigate';
    let responsePromise: Promise<Response> | null = null;
    const event = {
      request: new ScopedRequest(url, {
        mode,
        headers: options.headers ?? (mode === 'navigate' ? { Accept: 'text/html' } : { Accept: '*/*' }),
        credentials: 'include',
      }),
      respondWith(promise: Promise<Response>) {
        responsePromise = promise;
      },
      waitUntil() {
        return undefined;
      },
    };
    handlers[0](event);
    expect(responsePromise).not.toBeNull();
    return responsePromise!;
  }

  async function dispatchMessage(data: Record<string, unknown>, source?: FakeClient) {
    const handlers = listeners.get('message') ?? [];
    expect(handlers).toHaveLength(1);
    const waits: Promise<unknown>[] = [];
    handlers[0]({
      data,
      source,
      waitUntil(promise: Promise<unknown>) {
        waits.push(Promise.resolve(promise));
      },
    });
    expect(waits.length).toBeGreaterThan(0);
    await waits[0];
  }

  async function dispatchCheckForUpdates() {
    await dispatchMessage({ action: 'CHECK_FOR_UPDATES', nonce: 1 }, client);
  }

  async function dispatchInitialize() {
    await dispatchMessage({ action: 'INITIALIZE' });
  }

  async function seedCache(name: string, pathname: string, body: string) {
    const cache = await caches.open(name);
    await cache.put(new ScopedRequest(pathname), new Response(body, { status: 200 }));
  }

  async function cacheText(name: string, pathname: string): Promise<string | null> {
    const cache = await caches.open(name);
    const response = await cache.match(new ScopedRequest(pathname));
    return response ? response.text() : null;
  }

  return {
    state,
    caches,
    client,
    dispatchFetch,
    dispatchCheckForUpdates,
    dispatchInitialize,
    seedCache,
    cacheText,
  };
}

let patchedSource: string | null = null;

function patchedWorker(): string {
  if (patchedSource === null) {
    const upstream = fs.readFileSync(UPSTREAM_WORKER_PATH, 'utf8');
    const patched = patchNgswWorkerIndexIntegritySource(upstream).source as string;
    patchedSource = patched;
    return patched;
  }
  return patchedSource;
}

afterEach(() => {
  patchedSource = null;
});

describe('patch-ngsw-index-integrity', () => {
  it('strictly patches the pinned upstream worker and is idempotent', () => {
    const upstream = fs.readFileSync(UPSTREAM_WORKER_PATH, 'utf8');
    const first = patchNgswWorkerIndexIntegritySource(upstream);
    expect(first.changed).toBe(true);
    expect(first.source).toContain('/* nanoflow:ngsw-index-integrity:v1 */');
    expect(first.source).toContain('async nanoflowFetchVerifiedIndex(req)');

    const second = patchNgswWorkerIndexIntegritySource(first.source);
    expect(second.changed).toBe(false);
    expect(second.alreadyPatched).toBe(true);
    expect(second.source).toBe(first.source);

    const drifted = upstream.replace(
      'if (res !== null) {\n          await cache.put(req, res);',
      'if (res !== null) {\n          /* upstream drift */\n          await cache.put(req, res);',
    );
    expect(() => patchNgswWorkerIndexIntegritySource(drifted, { expectedUpstreamSha256: null }))
      .toThrow(/NGSW_INTEGRITY_PATCH_ANCHOR/);
  });

  it('repairs a corrupt cached index from verified network bytes without touching data caches', async () => {
    const validIndex = '<!doctype html><script src="main-NEW.js"></script>';
    const corruptIndex = '<!doctype html><script src="main-OLD.js"></script>';
    const manifest = manifestFor(1, sha1(validIndex));
    const harness = createWorkerHarness(patchedWorker(), manifest, validIndex);
    const cacheName = assetCacheName(manifest);
    await harness.seedCache(cacheName, '/index.html', corruptIndex);
    const businessCacheName = 'ngsw:/:c0060:data:business';
    await harness.seedCache(businessCacheName, '/business.json', '{"preserved":true}');

    const response = await harness.dispatchFetch('/');

    expect(await response.text()).toBe(validIndex);
    expect(await harness.cacheText(cacheName, '/index.html')).toBe(validIndex);
    expect(await harness.cacheText(businessCacheName, '/business.json')).toBe('{"preserved":true}');
  });

  it('serves a valid cached index offline and keeps the cache unchanged', async () => {
    const validIndex = '<!doctype html><script src="main-OFFLINE.js"></script>';
    const manifest = manifestFor(2, sha1(validIndex));
    const harness = createWorkerHarness(patchedWorker(), manifest, validIndex);
    const cacheName = assetCacheName(manifest);
    await harness.seedCache(cacheName, '/index.html', validIndex);

    const initial = await harness.dispatchFetch('/');
    expect(await initial.text()).toBe(validIndex);
    const indexRequestsBeforeOffline = harness.state.requests.filter(url => new URL(url).pathname === '/index.html').length;

    harness.state.offline = true;
    const offline = await harness.dispatchFetch('/');
    expect(await offline.text()).toBe(validIndex);
    expect(await harness.cacheText(cacheName, '/index.html')).toBe(validIndex);
    expect(harness.state.requests.filter(url => new URL(url).pathname === '/index.html')).toHaveLength(indexRequestsBeforeOffline);
  });

  it('limits integrity verification to /index.html and leaves other cached assets untouched', async () => {
    const validIndex = '<!doctype html><script src="main-INDEX.js"></script>';
    const expectedOther = 'expected-other-asset';
    const cachedOther = 'cached-other-asset-without-index-guard';
    const manifest = manifestFor(6, sha1(validIndex), {
      '/other.txt': sha1(expectedOther),
    });
    const harness = createWorkerHarness(patchedWorker(), manifest, validIndex);
    const cacheName = assetCacheName(manifest);
    await harness.seedCache(cacheName, '/index.html', validIndex);
    await harness.seedCache(cacheName, '/other.txt', cachedOther);

    const response = await harness.dispatchFetch('/other.txt', { mode: 'cors' });

    expect(await response.text()).toBe(cachedOther);
    expect(await harness.cacheText(cacheName, '/other.txt')).toBe(cachedOther);
    expect(harness.state.requests.filter(url => new URL(url).pathname === '/other.txt')).toHaveLength(0);
  });
  it('fails closed without overwriting a corrupt cached index when the network bytes are wrong', async () => {
    const expectedIndex = '<!doctype html><script src="main-EXPECTED.js"></script>';
    const corruptIndex = '<!doctype html><script src="main-OLD.js"></script>';
    const wrongNetworkIndex = '<!doctype html><script src="main-WRONG.js"></script>';
    const manifest = manifestFor(3, sha1(expectedIndex));
    const harness = createWorkerHarness(patchedWorker(), manifest, wrongNetworkIndex);
    const cacheName = assetCacheName(manifest);
    await harness.seedCache(cacheName, '/index.html', corruptIndex);

    await expect(harness.dispatchFetch('/')).rejects.toMatchObject({
      name: 'NanoflowIndexIntegrityError',
      code: 'NGSW_INDEX_INTEGRITY_REPAIR_REQUIRED',
    });
    expect(await harness.cacheText(cacheName, '/index.html')).toBe(corruptIndex);
    expect(harness.state.requests.filter(url => new URL(url).pathname === '/index.html').length).toBeGreaterThanOrEqual(2);
  });

  it('does not copy a corrupt cached index into a new manifest cache during update', async () => {
    const expectedIndex = '<!doctype html><script src="main-NEW.js"></script>';
    const corruptIndex = '<!doctype html><script src="main-OLD.js"></script>';
    const oldManifest = manifestFor(4, sha1(expectedIndex));
    const newManifest = manifestFor(5, sha1(expectedIndex));
    const harness = createWorkerHarness(patchedWorker(), oldManifest, expectedIndex);
    const oldCacheName = assetCacheName(oldManifest);
    await harness.seedCache(oldCacheName, '/index.html', corruptIndex);

    await harness.dispatchInitialize();
    expect(await harness.cacheText(oldCacheName, '/index.html')).toBe(corruptIndex);

    harness.state.manifest = newManifest;
    await harness.dispatchCheckForUpdates();
    const updated = await harness.dispatchFetch('/');

    expect(await updated.text()).toBe(expectedIndex);
    expect(await harness.cacheText(assetCacheName(newManifest), '/index.html')).toBe(expectedIndex);
  });
});