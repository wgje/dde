#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_CONCURRENCY = 8;
const DEBUG_ID_TAIL_BYTES = 512;
const MAX_JAVASCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 4 * 1024 * 1024;
const MAX_RECEIPT_ASSETS = 4096;
const RECEIPT_SCHEMA_VERSION = 1;
const DEBUG_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function normalizeRelease(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  return raw.startsWith('nanoflow@') ? raw : `nanoflow@${raw}`;
}

function normalizeAssetPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw, 'https://asset.invalid');
    if (url.origin !== 'https://asset.invalid') return null;
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

function safeReceiptJavaScriptPath(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()
    || value.includes('\0') || value.includes('\\') || /[?#]/.test(value)
    || value.startsWith('/')) {
    throw new Error(`Sentry build receipt contains an invalid ${label}: ${String(value)}`);
  }
  const segments = value.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')
    || !/\.(?:m?js|cjs)$/i.test(value)) {
    throw new Error(`Sentry build receipt contains an invalid ${label}: ${value}`);
  }
  return `/${value}`;
}

function safeReceiptSourceMapPath(value, javascript, label) {
  if (typeof value !== 'string' || value !== `${javascript}.map`) {
    throw new Error(`Sentry build receipt has an invalid ${label} binding for ${javascript}`);
  }
  const segments = value.split('/');
  if (value.includes('\0') || value.includes('\\') || /[?#]/.test(value)
    || value.startsWith('/') || segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error(`Sentry build receipt contains an invalid ${label}: ${value}`);
  }
  return `/${value}`;
}

function positiveSafeInteger(value, label, maximum) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${label} must be a positive safe integer no greater than ${maximum}`);
  }
  return value;
}

function validateExpectedReceipt(receipt, expectedRelease, expectedDist) {
  assertObject(receipt, 'Sentry build receipt is invalid');
  if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    throw new Error(`Sentry build receipt schema ${receipt.schemaVersion || 'missing'} does not match ${RECEIPT_SCHEMA_VERSION}`);
  }
  if (typeof receipt.release !== 'string' || normalizeRelease(receipt.release) !== expectedRelease) {
    throw new Error(`Sentry build receipt release ${receipt.release || 'missing'} does not match ${expectedRelease}`);
  }
  if (receipt.dist !== null && typeof receipt.dist !== 'string') {
    throw new Error('Sentry build receipt dist is invalid');
  }
  const receiptDist = String(receipt.dist || '').trim() || null;
  if (expectedDist && receiptDist !== expectedDist) {
    throw new Error(`Sentry build receipt dist ${receiptDist || 'missing'} does not match ${expectedDist}`);
  }
  if (!Array.isArray(receipt.assets)) throw new Error('Sentry build receipt assets are invalid');
  positiveSafeInteger(receipt.sourceMapCount, 'Sentry build receipt sourceMapCount', MAX_RECEIPT_ASSETS);
  if (receipt.assets.length !== receipt.sourceMapCount) {
    throw new Error('Sentry build receipt asset count does not match sourceMapCount');
  }

  const byAsset = new Map();
  const sourceMaps = new Set();
  const debugIds = new Set();
  for (const asset of receipt.assets) {
    assertObject(asset, 'Sentry build receipt asset is invalid');
    const javascriptPath = safeReceiptJavaScriptPath(asset.javascript, 'root JavaScript path');
    safeReceiptSourceMapPath(asset.sourceMap, asset.javascript, 'source map path');
    if (typeof asset.debugId !== 'string' || !DEBUG_ID_PATTERN.test(asset.debugId)
      || asset.debugId !== asset.debugId.toLowerCase()) {
      throw new Error(`Sentry build receipt Debug ID is invalid for ${asset.javascript}`);
    }
    if (typeof asset.javascriptSha256 !== 'string' || !SHA256_PATTERN.test(asset.javascriptSha256)
      || typeof asset.sourceMapSha256 !== 'string' || !SHA256_PATTERN.test(asset.sourceMapSha256)) {
      throw new Error(`Sentry build receipt digest is invalid for ${asset.javascript}`);
    }
    if (byAsset.has(javascriptPath)) {
      throw new Error(`Sentry build receipt contains duplicate root JavaScript: ${javascriptPath}`);
    }
    if (debugIds.has(asset.debugId)) {
      throw new Error(`Sentry build receipt contains duplicate Debug ID: ${asset.debugId}`);
    }
    if (sourceMaps.has(asset.sourceMap)) {
      throw new Error(`Sentry build receipt contains duplicate source map: ${asset.sourceMap}`);
    }
    byAsset.set(javascriptPath, { ...asset, javascriptPath });
    debugIds.add(asset.debugId);
    sourceMaps.add(asset.sourceMap);
  }
  return {
    assets: receipt.assets.map(asset => byAsset.get(safeReceiptJavaScriptPath(asset.javascript, 'root JavaScript path'))),
    byAsset,
    dist: receiptDist,
    release: expectedRelease,
  };
}

function loadExpectedReceipt(options, expectedRelease, expectedDist) {
  const requestedPath = String(options.expectedReceiptPath || '').trim();
  if (!requestedPath) throw new Error('Expected Sentry build receipt path is required');
  const receiptPath = path.resolve(requestedPath);
  let stat;
  try {
    stat = fs.lstatSync(receiptPath);
  } catch {
    throw new Error('Expected Sentry build receipt is missing');
  }
  if (!stat.isFile() || stat.size < 1 || stat.size > MAX_RECEIPT_BYTES) {
    throw new Error(`Expected Sentry build receipt must be a regular file no larger than ${MAX_RECEIPT_BYTES} bytes`);
  }
  let bytes;
  try {
    bytes = fs.readFileSync(receiptPath);
  } catch {
    throw new Error('Expected Sentry build receipt could not be read');
  }
  if (bytes.length < 1 || bytes.length > MAX_RECEIPT_BYTES) {
    throw new Error(`Expected Sentry build receipt must be no larger than ${MAX_RECEIPT_BYTES} bytes`);
  }
  let receipt;
  try {
    receipt = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Expected Sentry build receipt is not valid JSON');
  }
  return { receiptPath, ...validateExpectedReceipt(receipt, expectedRelease, expectedDist) };
}

function discoverCurrentJavaScriptAssets(indexHtml, ngsw) {
  const assets = new Set();
  const add = (value) => {
    const normalized = normalizeAssetPath(value);
    if (normalized && /\.(?:m?js|cjs)(?:[?#].*)?$/i.test(normalized)) assets.add(normalized);
  };

  for (const group of Array.isArray(ngsw?.assetGroups) ? ngsw.assetGroups : []) {
    for (const value of Array.isArray(group?.urls) ? group.urls : []) add(value);
  }
  for (const value of Object.keys(ngsw?.hashTable || {})) add(value);
  for (const match of String(indexHtml).matchAll(/\b(?:src|href)=["']([^"']+)["']/gi)) add(match[1]);
  return [...assets].sort();
}

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${label} must be a positive finite integer`);
  }
  return number;
}

async function withDeadline(label, timeoutMs, operation) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function cancelResource(cancel) {
  try {
    return Promise.resolve(cancel()).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

function cancelWhenAborted(signal, cancel) {
  const run = () => cancelResource(cancel);
  if (signal.aborted) {
    run();
    return () => undefined;
  }
  const listener = () => { run(); };
  signal.addEventListener('abort', listener, { once: true });
  return () => signal.removeEventListener('abort', listener);
}

async function readText(response, signal) {
  const removeAbortListener = cancelWhenAborted(signal, () => response.body?.cancel?.());
  try {
    return await response.text();
  } finally {
    removeAbortListener();
  }
}

async function readBoundedBytes(response, signal, maxBytes, label) {
  if (!response.body?.getReader) {
    const text = await readText(response, signal);
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > maxBytes) {
      throw new Error(`${label} exceeded the bounded response limit of ${maxBytes} bytes`);
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const removeAbortListener = cancelWhenAborted(signal, () => reader.cancel());
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (total + value.byteLength > maxBytes) {
        throw new Error(`${label} exceeded the bounded response limit of ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
    return Buffer.concat(chunks, total);
  } finally {
    removeAbortListener();
    await cancelResource(() => reader.cancel());
  }
}

async function readBoundedText(response, signal, maxBytes, label) {
  const bytes = await readBoundedBytes(response, signal, maxBytes, label);
  return new TextDecoder('utf-8').decode(bytes);
}

async function readPreview(response, signal, maxBytes = 512) {
  if (!response.body?.getReader) return (await readText(response, signal)).slice(0, maxBytes);
  const reader = response.body.getReader();
  const removeAbortListener = cancelWhenAborted(signal, () => reader.cancel());
  const decoder = new TextDecoder();
  let result = '';
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value?.subarray ? value.subarray(0, maxBytes - bytes) : value;
      bytes += chunk?.byteLength ?? 0;
      result += decoder.decode(chunk, { stream: true });
    }
    result += decoder.decode();
    return result;
  } finally {
    removeAbortListener();
    await cancelResource(() => reader.cancel());
  }
}

function isHtmlFallback(contentType, body) {
  return /text\/html/i.test(contentType)
    || /^\s*<(?:!doctype\s+html|html)\b/i.test(body);
}

async function checkAsset(origin, asset, fetchImpl, timeoutMs) {
  const url = new URL(asset, origin).toString();
  let checked;
  try {
    checked = await withDeadline(asset, timeoutMs, async (signal) => {
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        cache: 'no-store',
        headers: { Range: 'bytes=0-511', 'Accept-Encoding': 'identity' },
        signal,
      });
      if (!response.ok) throw new Error(`${asset} returned HTTP ${response.status}`);
      const contentType = response.headers.get('content-type') || '';
      const body = await readPreview(response, signal);
      return { response, contentType, body };
    });
  } catch (error) {
    if (/timed out after/i.test(error?.message || '')) throw error;
    throw new Error(`${asset} could not be fetched: ${error?.message || error}`);
  }
  if (isHtmlFallback(checked.contentType, checked.body)) {
    throw new Error(`${asset} returned an HTML fallback instead of JavaScript`);
  }
  return { asset, status: 'ok', httpStatus: checked.response.status, contentType: checked.contentType };
}

function parseContentRange(value, asset) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(String(value || '').trim());
  if (!match) throw new Error(`${asset} returned an invalid Content-Range header`);
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)
    || total < 1 || start > end || end >= total) {
    throw new Error(`${asset} returned an invalid Content-Range header`);
  }
  return { start, end, total };
}


function extractTailDebugId(body, asset) {
  const ids = [...body.matchAll(/\/\/[#@]\s*debugId=([0-9a-fA-F-]+)\b/g)]
    .map(match => match[1].toLowerCase());
  if (ids.length !== 1 || !DEBUG_ID_PATTERN.test(ids[0])) {
    throw new Error(`${asset} has no single valid JavaScript Debug ID in its bounded tail`);
  }
  return ids[0];
}

async function verifyFullJavaScriptResponse(response, signal, asset, expected) {
  const bodyBytes = await readBoundedBytes(response, signal, MAX_JAVASCRIPT_BYTES, asset);
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null) {
    const rawLength = String(declaredLength).trim();
    const expectedLength = Number(rawLength);
    if (!/^\d+$/.test(rawLength) || !Number.isSafeInteger(expectedLength) || expectedLength !== bodyBytes.length) {
      throw new Error(`${asset} full JavaScript Content-Length does not match the received body`);
    }
  }
  if (bodyBytes.length < 1 || bodyBytes.length > MAX_JAVASCRIPT_BYTES) {
    throw new Error(`${asset} returned an invalid full JavaScript length`);
  }
  const body = bodyBytes.toString('utf8');
  if (isHtmlFallback(response.headers.get('content-type') || '', body)) {
    throw new Error(`${asset} returned an HTML fallback instead of JavaScript`);
  }
  const actualSha256 = createHash('sha256').update(bodyBytes).digest('hex');
  if (actualSha256 !== expected.javascriptSha256) {
    throw new Error(`${asset} full JavaScript SHA-256 ${actualSha256} does not match build receipt ${expected.javascriptSha256}`);
  }
  return { body, bodyBytes };
}

async function checkJavaScriptDebugId(origin, asset, expected, fetchImpl, timeoutMs) {
  const url = new URL(asset, origin).toString();
  let checked;
  try {
    checked = await withDeadline(asset, timeoutMs, async (signal) => {
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        cache: 'no-store',
        headers: {
          Range: `bytes=-${DEBUG_ID_TAIL_BYTES}`,
          'Accept-Encoding': 'identity',
        },
        signal,
      });
      if (!response.ok) throw new Error(`${asset} returned HTTP ${response.status}`);
      const contentType = response.headers.get('content-type') || '';

      let body;
      if (response.status === 206) {
        const range = parseContentRange(response.headers.get('content-range'), asset);
        const expectedStart = Math.max(0, range.total - DEBUG_ID_TAIL_BYTES);
        if (range.end !== range.total - 1 || range.start !== expectedStart) {
          throw new Error(`${asset} did not honor the bounded suffix range bytes=-${DEBUG_ID_TAIL_BYTES}`);
        }
        const expectedLength = range.total < DEBUG_ID_TAIL_BYTES ? range.total : DEBUG_ID_TAIL_BYTES;
        const tailBytes = await readBoundedBytes(response, signal, expectedLength, asset);
        if (tailBytes.length !== expectedLength) {
          throw new Error(`${asset} returned a truncated bounded tail`);
        }
        const tail = tailBytes.toString('utf8');
        if (isHtmlFallback(contentType, tail)) {
          throw new Error(`${asset} returned an HTML fallback instead of JavaScript`);
        }
        const debugId = extractTailDebugId(tail, asset);
        if (debugId !== expected.debugId) {
          throw new Error(`${asset} tail Debug ID ${debugId} does not match build receipt ${expected.debugId}`);
        }

        // Range support is optional on edge CDNs. Read one bounded full body as
        // well so the deployed bytes, not only the tail marker, match the receipt.
        const fullResponse = await fetchImpl(url, {
          method: 'GET',
          redirect: 'follow',
          cache: 'no-store',
          headers: { 'Accept-Encoding': 'identity' },
          signal,
        });
        if (!fullResponse.ok || fullResponse.status !== 200) {
          throw new Error(`${asset} full JavaScript verification returned HTTP ${fullResponse.status}`);
        }
        ({ body } = await verifyFullJavaScriptResponse(fullResponse, signal, asset, expected));
        return { response, contentType, body, debugId, javascriptSha256Verified: true };
      }

      if (response.status === 200) {
        // Cloudflare Pages currently ignores Range and returns the complete JS.
        // That is safe to accept only after bounded reading and an exact receipt SHA match.
        ({ body } = await verifyFullJavaScriptResponse(response, signal, asset, expected));
      } else {
        throw new Error(`${asset} returned unsupported HTTP ${response.status} for a bounded tail range`);
      }

      const debugId = extractTailDebugId(body, asset);
      if (debugId !== expected.debugId) {
        throw new Error(`${asset} tail Debug ID ${debugId} does not match build receipt ${expected.debugId}`);
      }
      return { response, contentType, body, debugId, javascriptSha256Verified: true };
    });
  } catch (error) {
    if (/timed out after/i.test(error?.message || '')) throw error;
    throw new Error(`${asset} debug ID check failed: ${error?.message || error}`);
  }
  return {
    asset,
    status: 'ok',
    httpStatus: checked.response.status,
    contentType: checked.contentType,
    debugIdVerified: true,
    javascriptSha256Verified: checked.javascriptSha256Verified,
  };
}
async function mapLimit(items, limit, callback) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await callback(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function assertObject(value, message) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
}

async function checkDeployedReleaseAssets(options = {}) {
  const origin = new URL(options.origin);
  const expectedSha = String(options.expectedSha || '').trim();
  const expectedRelease = normalizeRelease(options.expectedRelease || expectedSha);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = positiveInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'timeoutMs');
  const concurrency = positiveInteger(options.concurrency ?? DEFAULT_CONCURRENCY, 'concurrency');
  const expectedDist = String(options.expectedDist || '').trim() || null;
  if (!expectedSha) throw new Error('Expected deployment SHA is required');
  if (!expectedRelease) throw new Error('Expected Sentry release is required');
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
  const expectedReceipt = loadExpectedReceipt(options, expectedRelease, expectedDist);

  let version;
  try {
    version = await withDeadline('/version.json', timeoutMs, async (signal) => {
      const response = await fetchImpl(new URL('/version.json', origin), {
        redirect: 'follow',
        cache: 'no-store',
        signal,
      });
      if (!response.ok) throw new Error(`/version.json returned HTTP ${response.status}`);
      return JSON.parse(await readBoundedText(response, signal, MAX_DOCUMENT_BYTES, '/version.json'));
    });
  } catch (error) {
    throw new Error(`Cannot read deployed version.json: ${error?.message || error}`);
  }
  assertObject(version, 'Deployed version.json is invalid');
  if (version.gitSha !== expectedSha) {
    throw new Error(`Deployed version.json gitSha ${version.gitSha || 'missing'} does not match ${expectedSha}`);
  }
  const deployedRelease = normalizeRelease(version.sentryRelease);
  if (deployedRelease !== expectedRelease) {
    throw new Error(`Deployed version.json release ${deployedRelease || 'missing'} does not match ${expectedRelease}`);
  }
  if (expectedDist && version.deploymentTarget !== expectedDist) {
    throw new Error(`Deployed version.json target ${version.deploymentTarget || 'missing'} does not match ${expectedDist}`);
  }
  if (expectedReceipt.dist && version.deploymentTarget !== expectedReceipt.dist) {
    throw new Error(`Deployed version.json target ${version.deploymentTarget || 'missing'} does not match receipt target ${expectedReceipt.dist}`);
  }

  let indexHtml;
  let ngsw;
  try {
    [indexHtml, ngsw] = await Promise.all([
      withDeadline('/index.html', timeoutMs, async (signal) => {
        const response = await fetchImpl(new URL('/index.html', origin), {
          redirect: 'follow', cache: 'no-store', signal,
        });
        if (!response.ok) throw new Error(`/index.html returned HTTP ${response.status}`);
        return readBoundedText(response, signal, MAX_DOCUMENT_BYTES, '/index.html');
      }),
      withDeadline('/ngsw.json', timeoutMs, async (signal) => {
        const response = await fetchImpl(new URL('/ngsw.json', origin), {
          redirect: 'follow', cache: 'no-store', signal,
        });
        if (!response.ok) throw new Error(`/ngsw.json returned HTTP ${response.status}`);
        return JSON.parse(await readBoundedText(response, signal, MAX_DOCUMENT_BYTES, '/ngsw.json'));
      }),
    ]);
  } catch (error) {
    throw new Error(`Cannot discover deployed JavaScript assets: ${error?.message || error}`);
  }

  const currentAssets = discoverCurrentJavaScriptAssets(indexHtml, ngsw);
  if (currentAssets.length === 0) throw new Error('Deployed manifest has no current JavaScript assets');
  const currentAssetSet = new Set(currentAssets);
  const missingExpectedAssets = expectedReceipt.assets
    .map(asset => asset.javascriptPath)
    .filter(asset => !currentAssetSet.has(asset));
  if (missingExpectedAssets.length > 0) {
    const blockingFailures = missingExpectedAssets.map(asset => ({
      asset,
      status: 'failed',
      error: `${asset} from the Sentry build receipt is missing from the current deployed manifest`,
    }));
    const error = new Error(blockingFailures.map(failure => failure.error).join('; '));
    error.result = {
      status: 'failed',
      origin: origin.origin,
      release: expectedRelease,
      checkedCurrentAssets: currentAssets.length,
      checkedDebugIdAssets: 0,
      checkedJavascriptSha256Assets: 0,
      blockingFailures,
      legacyDiagnostics: [],
    };
    throw error;
  }

  const checks = await mapLimit(currentAssets, concurrency, async (asset) => {
    try {
      const expectedAsset = expectedReceipt.byAsset.get(asset);
      if (expectedAsset) {
        return await checkJavaScriptDebugId(origin, asset, expectedAsset, fetchImpl, timeoutMs);
      }
      return await checkAsset(origin, asset, fetchImpl, timeoutMs);
    } catch (error) {
      return { asset, status: 'failed', error: error.message };
    }
  });
  const blockingFailures = checks.filter(check => check.status !== 'ok');
  if (blockingFailures.length > 0) {
    const error = new Error(blockingFailures.map(failure => failure.error).join('; '));
    error.result = {
      status: 'failed',
      origin: origin.origin,
      release: expectedRelease,
      checkedCurrentAssets: currentAssets.length,
      checkedDebugIdAssets: checks.filter(check => check.debugIdVerified).length,
      checkedJavascriptSha256Assets: checks.filter(check => check.javascriptSha256Verified).length,
      blockingFailures,
      legacyDiagnostics: [],
    };
    throw error;
  }

  const legacyAssets = [...new Set((options.legacyAssets || []).map(normalizeAssetPath).filter(Boolean))];
  const legacyDiagnostics = await mapLimit(legacyAssets, concurrency, async (asset) => {
    try {
      const result = await checkAsset(origin, asset, fetchImpl, timeoutMs);
      return { asset, status: 'retained', httpStatus: result.httpStatus, contentType: result.contentType };
    } catch (error) {
      const status = /HTML fallback/i.test(error.message) ? 'html-fallback' : 'missing';
      return { asset, status, error: error.message };
    }
  });

  return {
    status: 'ok',
    origin: origin.origin,
    gitSha: expectedSha,
    release: expectedRelease,
    checkedCurrentAssets: currentAssets.length,
    checkedDebugIdAssets: checks.filter(check => check.debugIdVerified).length,
    checkedJavascriptSha256Assets: checks.filter(check => check.javascriptSha256Verified).length,
    currentAssets: checks,
    blockingFailures: [],
    debugIdVerification: {
      status: 'matched-current-javascript-bytes',
      receiptAssetCount: expectedReceipt.assets.length,
      provesSentryArtifactAcceptance: false,
    },
    legacyDiagnostics,
  };
}

function parseArgs(args) {
  const result = { legacyAssets: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const equals = arg.indexOf('=');
    const name = equals >= 0 ? arg.slice(0, equals) : arg;
    const inline = equals >= 0 ? arg.slice(equals + 1) : undefined;
    const value = () => inline ?? args[++index];
    if (name === '--origin') result.origin = value();
    else if (name === '--expected-sha') result.expectedSha = value();
    else if (name === '--expected-release') result.expectedRelease = value();
    else if (name === '--expected-receipt') result.expectedReceiptPath = value();
    else if (name === '--expected-dist') result.expectedDist = value();
    else if (name === '--concurrency') result.concurrency = value();
    else if (name === '--legacy-asset') result.legacyAssets.push(value());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return result;
}

async function main(args = process.argv.slice(2)) {
  try {
    const result = await checkDeployedReleaseAssets(parseArgs(args));
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    const result = error?.result || {
      status: 'failed',
      error: error?.message || String(error),
      blockingFailures: [],
      legacyDiagnostics: [],
    };
    console.error(JSON.stringify(result, null, 2));
    return 1;
  }
}

if (require.main === module) {
  main().then((status) => {
    process.exitCode = status;
  });
}

module.exports = {
  checkDeployedReleaseAssets,
  discoverCurrentJavaScriptAssets,
  normalizeAssetPath,
  normalizeRelease,
  parseArgs,
};
