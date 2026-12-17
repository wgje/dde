'use strict';

/**
 * Post-build NGSW worker integrity guard for /index.html.
 *
 * The generated worker keeps the same /ngsw-worker.js URL. It verifies cached
 * index bytes against the owning manifest before serving or copying them, and
 * replaces mismatched bytes only after a verified network fetch. It never
 * deletes the cache or touches business data caches.
 *
 * The upstream worker is version-pinned and every edit anchor must match once;
 * dependency drift therefore fails the build instead of producing a partial patch.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_WORKER_PATH = path.join(__dirname, '..', 'dist', 'browser', 'ngsw-worker.js');
const UPSTREAM_SHA256 = '6d4a3deab74b7a4b46606b9c8c2aaddc555d2464d90e9c166e6addb926223399';
const PATCH_MARKER = '/* nanoflow:ngsw-index-integrity:v1 */';

const ASSET_GROUP_METHOD_ANCHOR = `    async getCacheNames() {
      const [cache, metadata] = await Promise.all([this.cache, this.metadata]);
      return [cache.name, metadata.cacheName];
    }`;

const HANDLE_FETCH_ANCHOR = `        if (cachedResponse !== void 0) {
          if (this.hashes.has(url)) {
            return cachedResponse;
          } else {`;

const MAYBE_UPDATE_ANCHOR = `        const res = await updateFrom.lookupResourceWithHash(url, hash);
        if (res !== null) {
          await cache.put(req, res);
          return true;
        }`;

const UNHASHED_COPY_ANCHOR = `          const res = await updateFrom.lookupResourceWithoutHash(url);
          if (res === null || res.metadata === void 0) {
            return;
          }
          await cache.put(req, res.response);`;

const ASSET_GROUP_METHODS = `    ${PATCH_MARKER}
    nanoflowIndexHash(url) {
      if (this.adapter.normalizeUrl(url) !== "/index.html") return null;
      const hash = this.hashes.get("/index.html");
      if (typeof hash !== "string" || !/^[a-f0-9]{40}$/.test(hash)) {
        throw new Error("Refusing /index.html without a manifest SHA-1");
      }
      return hash;
    }
    async nanoflowResponseMatchesIndexHash(response, hash) {
      if (!response || !response.ok) return false;
      try {
        return sha1Binary(await response.clone().arrayBuffer()) === hash;
      } catch {
        return false;
      }
    }
    async nanoflowCachedIndexIsValid(url, response) {
      const hash = this.nanoflowIndexHash(url);
      if (hash === null) return true;
      return this.nanoflowResponseMatchesIndexHash(response, hash);
    }
    async nanoflowCopyResponseIsValid(url, response, expectedHash) {
      const hash = this.nanoflowIndexHash(url);
      if (hash === null) return true;
      if (expectedHash !== void 0 && expectedHash !== hash) return false;
      return this.nanoflowResponseMatchesIndexHash(response, hash);
    }
    async nanoflowFetchVerifiedIndex(req) {
      try {
        const response = await this.fetchAndCacheOnce(req, true);
        const hash = this.nanoflowIndexHash(req.url);
        if (hash !== null && !(await this.nanoflowResponseMatchesIndexHash(response, hash))) {
          throw new Error("index-integrity-verification-failed");
        }
        return response;
      } catch {
        const error = new Error("index-html-integrity-repair-unavailable");
        error.name = "NanoflowIndexIntegrityError";
        error.code = "NGSW_INDEX_INTEGRITY_REPAIR_REQUIRED";
        throw error;
      }
    }
${ASSET_GROUP_METHOD_ANCHOR}`;

const PATCHED_HANDLE_FETCH = `        if (cachedResponse !== void 0) {
          if (this.hashes.has(url)) {
            if (await this.nanoflowCachedIndexIsValid(url, cachedResponse)) {
              return cachedResponse;
            }
            return await this.nanoflowFetchVerifiedIndex(this.newRequestWithMetadata(req.url, req));
          } else {`;

const PATCHED_MAYBE_UPDATE = `        const res = await updateFrom.lookupResourceWithHash(url, hash);
        if (res !== null && await this.nanoflowCopyResponseIsValid(url, res, hash)) {
          await cache.put(req, res);
          return true;
        }`;

const PATCHED_UNHASHED_COPY = `          const res = await updateFrom.lookupResourceWithoutHash(url);
          if (res === null || res.metadata === void 0) {
            return;
          }
          if (!await this.nanoflowCopyResponseIsValid(url, res.response)) {
            return;
          }
          await cache.put(req, res.response);`;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function patchError(code, detail) {
  const error = new Error(detail ? `${code}:${detail}` : code);
  error.code = code;
  return error;
}

function countOccurrences(source, needle) {
  let count = 0;
  let index = 0;
  while ((index = source.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function replaceExactlyOnce(source, anchor, replacement, label) {
  const count = countOccurrences(source, anchor);
  if (count !== 1) {
    throw patchError('NGSW_INTEGRITY_PATCH_ANCHOR', `${label}:${count}`);
  }
  return source.replace(anchor, () => replacement);
}

function validatePatchedSource(source) {
  const required = [
    PATCH_MARKER,
    'async nanoflowFetchVerifiedIndex(req)',
    'if (await this.nanoflowCachedIndexIsValid(url, cachedResponse))',
    'if (res !== null && await this.nanoflowCopyResponseIsValid(url, res, hash))',
    'if (!await this.nanoflowCopyResponseIsValid(url, res.response))',
  ];
  for (const marker of required) {
    if (countOccurrences(source, marker) !== 1) {
      throw patchError('NGSW_INTEGRITY_PATCH_VALIDATION', marker);
    }
  }
}

function validateAlreadyPatchedSource(source) {
  if (countOccurrences(source, PATCH_MARKER) !== 1
    || countOccurrences(source, HANDLE_FETCH_ANCHOR) !== 0
    || countOccurrences(source, MAYBE_UPDATE_ANCHOR) !== 0
    || countOccurrences(source, UNHASHED_COPY_ANCHOR) !== 0) {
    throw patchError('NGSW_INTEGRITY_PATCH_PARTIAL');
  }
  validatePatchedSource(source);
}

function patchNgswWorkerIndexIntegritySource(source, options = {}) {
  if (typeof source !== 'string') {
    throw patchError('NGSW_INTEGRITY_INPUT_INVALID');
  }
  if (options.expectedUpstreamSha256 === undefined) {
    options = { ...options, expectedUpstreamSha256: UPSTREAM_SHA256 };
  }
  if (countOccurrences(source, PATCH_MARKER) > 0) {
    validateAlreadyPatchedSource(source);
    return { source, changed: false, alreadyPatched: true };
  }
  if (options.expectedUpstreamSha256 !== null) {
    const actual = sha256(source);
    if (actual !== options.expectedUpstreamSha256) {
      throw patchError('NGSW_INTEGRITY_UPSTREAM_HASH_MISMATCH');
    }
  }

  let patched = replaceExactlyOnce(
    source,
    ASSET_GROUP_METHOD_ANCHOR,
    ASSET_GROUP_METHODS,
    'asset-group-methods',
  );
  patched = replaceExactlyOnce(patched, HANDLE_FETCH_ANCHOR, PATCHED_HANDLE_FETCH, 'handle-fetch');
  patched = replaceExactlyOnce(patched, MAYBE_UPDATE_ANCHOR, PATCHED_MAYBE_UPDATE, 'maybe-update');
  patched = replaceExactlyOnce(patched, UNHASHED_COPY_ANCHOR, PATCHED_UNHASHED_COPY, 'unhashed-copy');
  validatePatchedSource(patched);
  return { source: patched, changed: true, alreadyPatched: false };
}

function patchNgswWorkerIndexIntegrity(options = {}) {
  const workerPath = path.resolve(options.workerPath || DEFAULT_WORKER_PATH);
  const original = fs.readFileSync(workerPath, 'utf8');
  const result = patchNgswWorkerIndexIntegritySource(original, options);
  if (result.changed) {
    fs.writeFileSync(workerPath, result.source, 'utf8');
  }
  return {
    workerPath,
    changed: result.changed,
    alreadyPatched: result.alreadyPatched,
    upstreamSha256: sha256(original),
    patchedSha256: sha256(result.source),
  };
}

function parseWorkerPath(argv) {
  let workerPath = DEFAULT_WORKER_PATH;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--worker') {
      const value = argv[index + 1];
      if (!value) throw patchError('NGSW_INTEGRITY_ARGUMENT_INVALID');
      workerPath = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--worker=')) {
      workerPath = arg.slice('--worker='.length);
      if (!workerPath) throw patchError('NGSW_INTEGRITY_ARGUMENT_INVALID');
      continue;
    }
    throw patchError('NGSW_INTEGRITY_ARGUMENT_INVALID');
  }
  return workerPath;
}

function main() {
  const result = patchNgswWorkerIndexIntegrity({ workerPath: parseWorkerPath(process.argv.slice(2)) });
  console.log(
    `[patch-ngsw-index-integrity] ${result.changed ? 'patched' : 'already-patched'} ${path.basename(result.workerPath)}`,
  );
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[patch-ngsw-index-integrity] ${error && error.code ? error.code : 'failed'}`);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_WORKER_PATH,
  PATCH_MARKER,
  UPSTREAM_SHA256,
  patchNgswWorkerIndexIntegrity,
  patchNgswWorkerIndexIntegritySource,
  sha256,
};