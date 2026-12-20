import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createOverlay, publishOverlayAtRoot } from './codegraph-overlay-generation-test-helpers';

const requireCjs = createRequire(import.meta.url);
const repoRoot = path.resolve(__dirname, '../../..');
const queryScriptPath = path.join(repoRoot, 'scripts', 'query-codegraph-nanoflow-overlay.mjs');
const { OverlayQueryWorkerPool } = requireCjs(
  path.join(repoRoot, 'scripts', 'lib', 'codegraph-overlay-worker-pool.cjs'),
) as {
  OverlayQueryWorkerPool: new (options: {
    root: string;
    scriptPath: string;
    size: number;
    maxBufferBytes: number;
    maxQueueSize?: number;
    env?: NodeJS.ProcessEnv;
    onEvent?: (event: string, data: Record<string, unknown>) => void;
  }) => {
    request(args: string[], timeoutMs: number, metadata?: Record<string, unknown>): Promise<WorkerResult>;
    requestWhenReady(
      args: string[],
      timeoutMs: number,
      metadata?: Record<string, unknown>,
      readinessTimeoutMs?: number,
    ): Promise<WorkerResult>;
    close(): Promise<void>;
  };
};

interface GenerationManifest {
  totalBytes: number;
  compatibility: { path: string; bytes: number; sha256: string };
  skeleton: { path: string; bytes: number; sha256: string };
  arrays: Array<{ shards: Array<{ path: string; bytes: number; sha256: string }> }>;
}

interface Publication {
  current: { generationId: string; sequence: string };
  generationPath: string;
  manifest: GenerationManifest;
}

interface WorkerResult {
  ok: boolean;
  outputText?: string;
  error?: string;
  failureClass?: string;
  diagnostic?: Record<string, unknown>;
  cacheHit?: boolean;
  cacheMetrics?: Record<string, unknown>;
  generationId?: string;
  profileEvents?: Array<{ event?: string; phase?: string; elapsedMs?: number }>;
  pid?: number | null;
}

const roots: string[] = [];
const pools: Array<{ close(): Promise<void> }> = [];

function makeFixture(name = 'example') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-overlay-worker-cache-'));
  roots.push(root);
  const publication = publishOverlayAtRoot(root, createOverlay(root, name)) as unknown as Publication;
  return { root, publication };
}

function createPool(root: string) {
  const pool = new OverlayQueryWorkerPool({
    root,
    scriptPath: queryScriptPath,
    size: 1,
    maxBufferBytes: 32 * 1024 * 1024,
    env: { ...process.env, NANOFLOW_OVERLAY_QUERY_PROFILE: '1' },
  });
  pools.push(pool);
  return pool;
}

function queryArgs(root: string, query = 'example') {
  return ['--root', root, '--query', query, '--limit', '5', '--context-json'];
}

function sha256(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function phases(result: WorkerResult): string[] {
  return (result.profileEvents ?? [])
    .map(event => event.phase)
    .filter((phase): phase is string => typeof phase === 'string');
}

function payloadFileCount(manifest: GenerationManifest): number {
  return 2 + manifest.arrays.reduce((total, array) => total + array.shards.length, 0);
}

function flipSameSizeByte(filePath: string): void {
  const original = fs.readFileSync(filePath);
  const mutated = Buffer.from(original);
  mutated[0] = mutated[0] === 0x7b ? 0x5b : 0x7b;
  fs.writeFileSync(filePath, mutated);
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map(pool => pool.close()));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('persistent overlay worker generation cache', { timeout: 30_000 }, () => {
  it('populates a fully verified cache during prewarm and reuses it for identical queries', async () => {
    const { root, publication } = makeFixture();
    const pool = createPool(root);
    const args = queryArgs(root);

    const prewarm = await pool.request(['--prewarm'], 10_000);
    expect(prewarm).toMatchObject({ ok: true, cacheHit: false });
    expect(phases(prewarm)).toEqual(expect.arrayContaining([
      'verifyWorkerOverlayCache',
      'readOverlayCurrentReceipt',
      'captureWorkerOverlayCache',
    ]));

    const first = await pool.request(args, 10_000, { queryId: 'prewarm-perfect-hit' });
    expect(first).toMatchObject({
      ok: true,
      cacheHit: true,
      generationId: publication.current.generationId,
      cacheMetrics: {
        cacheHit: true,
        controlFilesVerified: 3,
        payloadFilesVerified: payloadFileCount(publication.manifest),
        payloadBytesVerified: publication.manifest.totalBytes,
        verification: 'full-control-and-payload-hashes',
      },
    });
    expect(phases(first)).toContain('verifyWorkerOverlayCache');
    expect(phases(first)).not.toContain('readOverlayCurrentReceipt');
    expect(first.outputText).toContain('src/example.ts');

    const second = await pool.request(args, 10_000, { queryId: 'prewarm-warm-repeat' });
    expect(second).toMatchObject({ ok: true, cacheHit: true, generationId: publication.current.generationId });
    expect(second.pid).toBe(first.pid);
    expect(sha256(second.outputText ?? '')).toBe(sha256(first.outputText ?? ''));
  });

  it('reuses the prewarm-populated cache through the production requestWhenReady gate', async () => {
    const { root } = makeFixture();
    const pool = createPool(root);
    const result = await pool.requestWhenReady(queryArgs(root), 10_000, { queryId: 'gate-prewarm-hit' }, 10_000);
    expect(result).toMatchObject({ ok: true, cacheHit: true });
    expect(phases(result)).toContain('verifyWorkerOverlayCache');
    expect(phases(result)).not.toContain('readOverlayCurrentReceipt');
  });

  it('validates the cold query once and serves the next identical query from cache', async () => {
    const { root } = makeFixture();
    const pool = createPool(root);
    const args = queryArgs(root);

    const cold = await pool.request(args, 10_000, { queryId: 'cold-query' });
    expect(cold).toMatchObject({ ok: true, cacheHit: false });
    expect(phases(cold)).toContain('readOverlayCurrentReceipt');
    expect(phases(cold)).toContain('captureWorkerOverlayCache');

    const warm = await pool.request(args, 10_000, { queryId: 'warm-query' });
    expect(warm).toMatchObject({ ok: true, cacheHit: true });
    expect(warm.pid).toBe(cold.pid);
    expect(phases(warm)).toContain('verifyWorkerOverlayCache');
    expect(phases(warm)).not.toContain('readOverlayCurrentReceipt');
    expect(sha256(warm.outputText ?? '')).toBe(sha256(cold.outputText ?? ''));
  });

  it('invalidates on exact CURRENT generation change and reloads the new generation', async () => {
    const { root } = makeFixture('example');
    const pool = createPool(root);
    await pool.request(['--prewarm'], 10_000);
    const original = await pool.request(queryArgs(root, 'example'), 10_000);
    expect(original).toMatchObject({ ok: true, cacheHit: true });

    const replacement = publishOverlayAtRoot(root, createOverlay(root, 'replacement')) as unknown as Publication;
    const changed = await pool.request(queryArgs(root, 'replacement'), 10_000);
    expect(changed).toMatchObject({
      ok: true,
      cacheHit: false,
      generationId: replacement.current.generationId,
    });
    expect(changed.outputText).toContain('src/replacement.ts');
    expect(changed.outputText).not.toContain('src/example.ts');

    const repeated = await pool.request(queryArgs(root, 'replacement'), 10_000);
    expect(repeated).toMatchObject({
      ok: true,
      cacheHit: true,
      generationId: replacement.current.generationId,
    });
  });

  it('fails closed instead of returning cached output when compatibility bytes drift', async () => {
    const { root, publication } = makeFixture();
    const pool = createPool(root);
    const args = queryArgs(root);
    await pool.request(['--prewarm'], 10_000);
    expect(await pool.request(args, 10_000)).toMatchObject({ ok: true, cacheHit: true });

    flipSameSizeByte(path.join(publication.generationPath, publication.manifest.compatibility.path));

    const drifted = await pool.request(args, 10_000, { queryId: 'compatibility-drift' });
    expect(drifted).toMatchObject({
      ok: false,
      error: 'overlay-current-payload-invalid',
      failureClass: 'overlay-current-invalid',
      diagnostic: { errorCode: 'PAYLOAD_INVALID', stage: 'cache.snapshot' },
    });
    expect(drifted.outputText).toBeUndefined();
  });

  it.each([
    ['CURRENT', (publication: Publication) => (
      path.join(path.dirname(publication.generationPath), 'CURRENT.json')
    ), 'overlay-current-current-invalid'],
    ['manifest', (publication: Publication) => (
      path.join(publication.generationPath, 'manifest.json')
    ), 'overlay-current-manifest-invalid'],
    ['shard', (publication: Publication) => {
      const shard = publication.manifest.arrays.flatMap(array => array.shards)[0];
      expect(shard).toBeDefined();
      return path.join(publication.generationPath, shard!.path);
    }, 'overlay-current-payload-invalid'],
    ['skeleton', (publication: Publication) => (
      path.join(publication.generationPath, publication.manifest.skeleton.path)
    ), 'overlay-current-payload-invalid'],
    ['receipt', (publication: Publication) => (
      path.join(publication.generationPath, 'receipt.json')
    ), 'overlay-current-receipt-invalid'],
  ])('fails closed on same-size %s drift without stale cache fallback', async (_label, selectPath, expectedError) => {
    const { root, publication } = makeFixture();
    const pool = createPool(root);
    const args = queryArgs(root);
    await pool.request(['--prewarm'], 10_000);
    expect(await pool.request(args, 10_000)).toMatchObject({ ok: true, cacheHit: true });

    flipSameSizeByte(selectPath(publication));

    const drifted = await pool.request(args, 10_000, { queryId: `${_label}-drift` });
    expect(drifted).toMatchObject({
      ok: false,
      error: expectedError,
      failureClass: 'overlay-current-invalid',
    });
    expect(drifted.outputText).toBeUndefined();
  });
});
