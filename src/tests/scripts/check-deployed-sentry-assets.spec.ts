import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  checkDeployedReleaseAssets,
  parseArgs,
} = require('../../../scripts/check-deployed-sentry-assets.cjs');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHA = 'a'.repeat(40);
const RELEASE = `nanoflow@${SHA}`;
const ORIGIN = 'https://deploy.example.pages.dev';
const MAIN_DEBUG_ID = '11111111-1111-4111-8111-111111111111';
const CHUNK_DEBUG_ID = '22222222-2222-4222-8222-222222222222';
const MAIN_JS = `console.log("main");\n//# debugId=${MAIN_DEBUG_ID}`;
const CHUNK_JS = `console.log("chunk");\n//# debugId=${CHUNK_DEBUG_ID}`;

let tempDir = '';
let receiptSequence = 0;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function receiptAsset(javascript: string, debugId: string) {
  const deployedBody = javascript === 'main.js'
    ? MAIN_JS
    : javascript === 'chunk-A.js'
      ? CHUNK_JS
      : javascript;
  return {
    javascript,
    sourceMap: `${javascript}.map`,
    debugId,
    javascriptSha256: sha256(deployedBody),
    sourceMapSha256: sha256(`${javascript}.map`),
  };
}

function defaultReceipt(overrides: Record<string, unknown> = {}) {
  const assets = Array.isArray(overrides.assets)
    ? overrides.assets
    : [receiptAsset('main.js', MAIN_DEBUG_ID), receiptAsset('chunk-A.js', CHUNK_DEBUG_ID)];
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-21T00:00:00.000Z',
    release: RELEASE,
    dist: 'production',
    sourceMapCount: assets.length,
    ...overrides,
    assets,
  };
}

function writeReceipt(value: unknown = defaultReceipt()): string {
  receiptSequence += 1;
  const filename = path.join(tempDir, `receipt-${receiptSequence}.json`);
  fs.writeFileSync(filename, JSON.stringify(value));
  return filename;
}

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoflow-deployed-sentry-'));
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

function response(
  body: string,
  options: { status?: number; contentType?: string; headers?: Record<string, string> } = {},
): Response {
  return new Response(body, {
    status: options.status ?? 200,
    headers: { 'content-type': options.contentType ?? 'text/plain', ...options.headers },
  });
}

function json(value: unknown): Response {
  return response(JSON.stringify(value), { contentType: 'application/json' });
}

function rangeResponse(
  body: string,
  init?: RequestInit,
  contentType = 'application/javascript',
): Response {
  const bytes = Buffer.from(body, 'utf8');
  const rawRange = new Headers(init?.headers).get('range');
  if (!rawRange) return response(body, { contentType });
  const match = /^bytes=(\d*)-(\d*)$/.exec(rawRange);
  if (!match || bytes.length === 0) return response('', { status: 416, contentType });
  const suffixLength = match[1] === '' ? Number(match[2]) : null;
  const start = suffixLength === null ? Number(match[1]) : Math.max(0, bytes.length - suffixLength);
  const end = suffixLength === null
    ? Math.min(bytes.length - 1, Number(match[2]))
    : bytes.length - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= bytes.length) {
    return response('', { status: 416, contentType });
  }
  const selected = bytes.subarray(start, end + 1);
  return response(selected.toString('utf8'), {
    status: 206,
    contentType,
    headers: {
      'content-range': `bytes ${start}-${end}/${bytes.length}`,
      'content-length': String(selected.length),
    },
  });
}

type Route = (init?: RequestInit) => Response | Promise<Response>;

function routesFetch(routes: Record<string, Route>) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const pathname = new URL(String(input)).pathname;
    const route = routes[pathname];
    return route ? route(init) : response('not found', { status: 404 });
  };
}

function currentReleaseRoutes(overrides: Record<string, Route> = {}) {
  return routesFetch({
    '/version.json': () => json({ gitSha: SHA, sentryRelease: SHA, deploymentTarget: 'production' }),
    '/ngsw.json': () => json({ hashTable: { '/main.js': 'one', '/chunk-A.js': 'two' } }),
    '/index.html': () => response('<script type="module" src="/main.js"></script>', { contentType: 'text/html' }),
    '/main.js': (init) => rangeResponse(MAIN_JS, init),
    '/chunk-A.js': (init) => rangeResponse(CHUNK_JS, init),
    ...overrides,
  });
}

function hangingTextResponse(contentType: string): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': contentType }),
    body: null,
    text: () => new Promise<string>(() => undefined),
  } as unknown as Response;
}

function hangingStreamResponse(onCancel: () => void): Response {
  return {
    ok: true,
    status: 206,
    headers: new Headers({
      'content-type': 'application/javascript',
      'content-range': `bytes 0-511/512`,
      'content-length': '512',
    }),
    text: () => new Promise<string>(() => undefined),
    body: {
      getReader: () => ({
        read: () => new Promise(() => undefined),
        cancel: async () => onCancel(),
      }),
    },
  } as unknown as Response;
}

describe('deployed Sentry asset integrity', () => {
  it('verifies every target-bound JavaScript tail against the explicit receipt', async () => {
    const result = await checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: SHA,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes(),
    });

    expect(result).toMatchObject({
      status: 'ok',
      release: RELEASE,
      checkedCurrentAssets: 2,
      checkedDebugIdAssets: 2,
      blockingFailures: [],
      debugIdVerification: {
        status: 'matched-current-javascript-bytes',
        receiptAssetCount: 2,
        provesSentryArtifactAcceptance: false,
      },
      legacyDiagnostics: [],
    });
  });

  it('requires an explicit build receipt before any network request', async () => {
    let fetches = 0;
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: SHA,
      fetchImpl: async () => {
        fetches += 1;
        return json({});
      },
    })).rejects.toThrow(/build receipt path is required/i);
    expect(fetches).toBe(0);
  });

  it('rejects missing or malformed receipt files before fetching', async () => {
    let fetches = 0;
    const fetchImpl = async () => {
      fetches += 1;
      return json({});
    };
    const base = {
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      fetchImpl,
    };

    await expect(checkDeployedReleaseAssets({
      ...base,
      expectedReceiptPath: path.join(tempDir, 'missing-receipt.json'),
    })).rejects.toThrow(/build receipt is missing/i);

    const malformed = path.join(tempDir, 'malformed-receipt.json');
    fs.writeFileSync(malformed, '{not-json');
    await expect(checkDeployedReleaseAssets({
      ...base,
      expectedReceiptPath: malformed,
    })).rejects.toThrow(/not valid JSON/i);
    expect(fetches).toBe(0);
  });

  it.each<[string, () => unknown, RegExp]>([
    ['schema mismatch', () => defaultReceipt({ schemaVersion: 2 }), /schema/i],
    ['release mismatch', () => defaultReceipt({ release: `nanoflow@${'b'.repeat(40)}` }), /receipt release/i],
    ['deployment target mismatch', () => defaultReceipt({ dist: 'preview' }), /receipt dist/i],
    [
      'unsafe asset path',
      () => defaultReceipt({
        assets: [receiptAsset('../main.js', MAIN_DEBUG_ID), receiptAsset('chunk-A.js', CHUNK_DEBUG_ID)],
      }),
      /root JavaScript path/i,
    ],
    [
      'source map binding mismatch',
      () => defaultReceipt({
        assets: [
          { ...receiptAsset('main.js', MAIN_DEBUG_ID), sourceMap: 'other.js.map' },
          receiptAsset('chunk-A.js', CHUNK_DEBUG_ID),
        ],
      }),
      /source map path binding/i,
    ],
    [
      'duplicate Debug ID',
      () => defaultReceipt({
        assets: [
          receiptAsset('main.js', MAIN_DEBUG_ID),
          receiptAsset('chunk-A.js', MAIN_DEBUG_ID),
        ],
      }),
      /duplicate Debug ID/i,
    ],
    [
      'invalid digest',
      () => defaultReceipt({
        assets: [
          { ...receiptAsset('main.js', MAIN_DEBUG_ID), javascriptSha256: 'A'.repeat(64) },
          receiptAsset('chunk-A.js', CHUNK_DEBUG_ID),
        ],
      }),
      /digest is invalid/i,
    ],
  ])('rejects receipt contract violation: %s', async (_label, makeReceipt, pattern) => {
    let fetches = 0;
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: SHA,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(makeReceipt()),
      fetchImpl: async () => {
        fetches += 1;
        return json({});
      },
    })).rejects.toThrow(pattern);
    expect(fetches).toBe(0);
  });

  it('rejects receipt assets missing from the current deployed manifest', async () => {
    const receipt = defaultReceipt({
      assets: [
        receiptAsset('main.js', MAIN_DEBUG_ID),
        receiptAsset('chunk-A.js', CHUNK_DEBUG_ID),
        receiptAsset('chunk-MISSING.js', '33333333-3333-4333-8333-333333333333'),
      ],
    });
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(receipt),
      fetchImpl: currentReleaseRoutes(),
    })).rejects.toThrow(/chunk-MISSING\.js.*missing from the current deployed manifest/i);
  });

  it('rejects a deployed tail Debug ID that differs from the receipt', async () => {
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/main.js': (init) => rangeResponse(
          MAIN_JS.replace(MAIN_DEBUG_ID, 'ffffffff-ffff-4fff-8fff-ffffffffffff'),
          init,
        ),
      }),
    })).rejects.toThrow(/main\.js.*tail Debug ID.*does not match build receipt/i);
  });

  it.each([
    ['missing', 'console.log("main");'],
    ['ambiguous', `${MAIN_JS}\n//# debugId=${CHUNK_DEBUG_ID}`],
  ])('rejects a %s bounded tail Debug ID', async (_label, javascript) => {
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/main.js': (init) => rangeResponse(javascript, init),
      }),
    })).rejects.toThrow(/main\.js.*no single valid JavaScript Debug ID/i);
  });

  it('rejects an HTML SPA fallback for a current JavaScript chunk', async () => {
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/chunk-A.js': (init) => rangeResponse(
          '<!DOCTYPE html><html><body>SPA</body></html>',
          init,
          'text/html; charset=utf-8',
        ),
      }),
    })).rejects.toThrow(/chunk-A\.js.*HTML fallback/i);
  });

  it('rejects stale deployment SHA and mismatched runtime release', async () => {
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/version.json': () => json({ gitSha: 'b'.repeat(40), sentryRelease: 'b'.repeat(40) }),
      }),
    })).rejects.toThrow(/gitSha/i);

    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/version.json': () => json({ gitSha: SHA, sentryRelease: 'b'.repeat(40) }),
      }),
    })).rejects.toThrow(/release/i);
  });

  it('rejects deployment-target drift between version.json and the receipt', async () => {
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/version.json': () => json({
          gitSha: SHA,
          sentryRelease: SHA,
          deploymentTarget: 'preview',
        }),
      }),
    })).rejects.toThrow(/version\.json target preview does not match production/i);
  });

  it('accepts a full JavaScript response when the CDN ignores Range and the bounded SHA matches', async () => {
    const largeJavaScript = `${' '.repeat(1024)}\n//# debugId=${MAIN_DEBUG_ID}`;
    const receipt = defaultReceipt({
      assets: [
        { ...receiptAsset('main.js', MAIN_DEBUG_ID), javascriptSha256: sha256(largeJavaScript) },
        receiptAsset('chunk-A.js', CHUNK_DEBUG_ID),
      ],
    });
    const result = await checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(receipt),
      fetchImpl: currentReleaseRoutes({
        '/main.js': () => response(largeJavaScript, {
          contentType: 'application/javascript',
          headers: { 'content-length': String(Buffer.byteLength(largeJavaScript)) },
        }),
      }),
    });
    expect(result).toMatchObject({
      status: 'ok',
      checkedCurrentAssets: 2,
      checkedDebugIdAssets: 2,
      checkedJavascriptSha256Assets: 2,
      blockingFailures: [],
    });
  });

  it('rejects a full JavaScript response whose bytes do not match the receipt SHA-256', async () => {
    const largeJavaScript = `${' '.repeat(1024)}\n//# debugId=${MAIN_DEBUG_ID}`;
    const receipt = defaultReceipt({
      assets: [
        { ...receiptAsset('main.js', MAIN_DEBUG_ID), javascriptSha256: sha256(`${largeJavaScript}\nstale`) },
        receiptAsset('chunk-A.js', CHUNK_DEBUG_ID),
      ],
    });
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(receipt),
      fetchImpl: currentReleaseRoutes({
        '/main.js': () => response(largeJavaScript, {
          contentType: 'application/javascript',
          headers: { 'content-length': String(Buffer.byteLength(largeJavaScript)) },
        }),
      }),
    })).rejects.toThrow(/main\.js.*full JavaScript SHA-256.*does not match build receipt/i);
  });

  it('accepts a small full JavaScript response without exceeding the bounded tail limit', async () => {
    const result = await checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/main.js': () => response(MAIN_JS, {
          contentType: 'application/javascript',
          headers: { 'content-length': String(Buffer.byteLength(MAIN_JS)) },
        }),
      }),
    });
    expect(result.checkedDebugIdAssets).toBe(2);
    expect(result.checkedJavascriptSha256Assets).toBe(2);
  });

  it('rejects range headers and bodies that exceed the bounded contract', async () => {
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/main.js': () => response(MAIN_JS, {
          status: 206,
          contentType: 'application/javascript',
          headers: { 'content-range': 'bytes 0-511/800', 'content-length': '512' },
        }),
      }),
    })).rejects.toThrow(/main\.js.*did not honor the bounded suffix range/i);

    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/main.js': () => response(`${MAIN_JS}${' '.repeat(600)}`, {
          status: 206,
          contentType: 'application/javascript',
          headers: { 'content-range': 'bytes 0-511/512', 'content-length': '600' },
        }),
      }),
    })).rejects.toThrow(/main\.js.*exceeded the bounded response limit of 512 bytes/i);

    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/main.js': () => response(MAIN_JS, {
          status: 206,
          contentType: 'application/javascript',
          headers: { 'content-range': 'bytes 0-511/512', 'content-length': '512' },
        }),
      }),
    })).rejects.toThrow(/main\.js.*truncated bounded tail/i);
  });

  it('applies the deadline through a hanging version.json body and aborts it', async () => {
    let signal: AbortSignal | undefined;
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      timeoutMs: 30,
      fetchImpl: currentReleaseRoutes({
        '/version.json': (init) => {
          signal = init?.signal as AbortSignal;
          return hangingTextResponse('application/json');
        },
      }),
    })).rejects.toThrow(/version\.json.*timed out after 30ms/i);
    expect(signal?.aborted).toBe(true);
  }, 750);

  it('applies the deadline through a hanging index.html body and aborts it', async () => {
    let signal: AbortSignal | undefined;
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      timeoutMs: 30,
      fetchImpl: currentReleaseRoutes({
        '/index.html': (init) => {
          signal = init?.signal as AbortSignal;
          return hangingTextResponse('text/html');
        },
      }),
    })).rejects.toThrow(/index\.html.*timed out after 30ms/i);
    expect(signal?.aborted).toBe(true);
  }, 750);

  it('applies the deadline through a hanging ngsw.json body and aborts it', async () => {
    let signal: AbortSignal | undefined;
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      timeoutMs: 30,
      fetchImpl: currentReleaseRoutes({
        '/ngsw.json': (init) => {
          signal = init?.signal as AbortSignal;
          return hangingTextResponse('application/json');
        },
      }),
    })).rejects.toThrow(/ngsw\.json.*timed out after 30ms/i);
    expect(signal?.aborted).toBe(true);
  }, 750);

  it('bounds deployed manifest downloads before JSON parsing', async () => {
    const oversized = ' '.repeat(2 * 1024 * 1024 + 1);
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      fetchImpl: currentReleaseRoutes({
        '/ngsw.json': () => response(oversized, { contentType: 'application/json' }),
      }),
    })).rejects.toThrow(/ngsw\.json.*exceeded the bounded response limit of 2097152 bytes/i);
  });

  it('applies the deadline through a hanging asset stream and cancels it', async () => {
    let signal: AbortSignal | undefined;
    let cancelled = false;
    await expect(checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      timeoutMs: 30,
      fetchImpl: currentReleaseRoutes({
        '/main.js': (init) => {
          signal = init?.signal as AbortSignal;
          return hangingStreamResponse(() => { cancelled = true; });
        },
      }),
    })).rejects.toThrow(/main\.js.*timed out after 30ms/i);
    expect(signal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
  }, 750);

  it.each(['0', '-1', 'NaN', 'Infinity', '1.5'])(
    'rejects invalid CLI concurrency %s before fetching',
    async (concurrency) => {
      let fetches = 0;
      const options = parseArgs([
        '--origin', ORIGIN,
        '--expected-sha', SHA,
        '--expected-release', RELEASE,
        '--expected-receipt', writeReceipt(),
        '--expected-dist', 'production',
        '--concurrency', concurrency,
      ]);

      expect(options).toMatchObject({ expectedDist: 'production' });
      expect(options.expectedReceiptPath).toMatch(/receipt-\d+\.json$/);
      await expect(checkDeployedReleaseAssets({
        ...options,
        fetchImpl: async () => {
          fetches += 1;
          return json({});
        },
      })).rejects.toThrow(/concurrency.*positive finite integer/i);
      expect(fetches).toBe(0);
    },
  );

  it('keeps missing historical assets as non-blocking retention diagnostics', async () => {
    const result = await checkDeployedReleaseAssets({
      origin: ORIGIN,
      expectedSha: SHA,
      expectedRelease: RELEASE,
      expectedDist: 'production',
      expectedReceiptPath: writeReceipt(),
      legacyAssets: ['/chunk-EYLA6V3W.js'],
      fetchImpl: currentReleaseRoutes({
        '/chunk-EYLA6V3W.js': () => response(
          '<!DOCTYPE html><html><body>SPA</body></html>',
          { contentType: 'text/html; charset=utf-8' },
        ),
      }),
    });

    expect(result.blockingFailures).toEqual([]);
    expect(result.checkedDebugIdAssets).toBe(2);
    expect(result.legacyDiagnostics).toEqual([
      expect.objectContaining({ asset: '/chunk-EYLA6V3W.js', status: 'html-fallback' }),
    ]);
  });

  it('fails closed in CI when deploy-time Sentry credentials are absent', () => {
    const workflow = fs.readFileSync(
      path.join(repoRoot, '.github', 'workflows', 'deploy-cloudflare-pages.yml'),
      'utf8',
    );
    const start = workflow.indexOf('- name: Upload private Sentry source maps and release metadata');
    const end = workflow.indexOf('- name: Deploy to Cloudflare Pages', start);
    const uploadBlock = workflow.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(uploadBlock).toContain('SENTRY_AUTH_TOKEN is required when deployment is requested');
    expect(uploadBlock).not.toContain('private source map upload is pending');
  });

  it('wires receipt-bound Debug ID checks into the post-deploy gate', () => {
    const workflow = fs.readFileSync(
      path.join(repoRoot, '.github', 'workflows', 'deploy-cloudflare-pages.yml'),
      'utf8',
    );
    const start = workflow.indexOf('- name: Verify deployed JavaScript asset integrity');
    const end = workflow.indexOf('- name: Record Sentry deploy', start);
    const verifyBlock = workflow.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(verifyBlock).toContain('--expected-receipt .tmp/sentry-artifacts.receipt.json');
    expect(verifyBlock).toContain('--expected-dist "$DEPLOYMENT_TARGET"');
  });
});
