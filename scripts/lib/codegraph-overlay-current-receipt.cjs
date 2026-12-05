#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  CONTRACT,
  CONTRACT_DIGEST,
  canonicalControlBytes,
  writePrettyJson,
} = require('./codegraph-overlay-generation-format.cjs');
const {
  createOverlayV1Validator,
} = require('./codegraph-nanoflow-overlay-v1-schema.cjs');

const GENERATION_ID = new RegExp(CONTRACT.patterns.generationId);
const SEQUENCE = new RegExp(CONTRACT.patterns.sequence);
const SHA256 = new RegExp(CONTRACT.patterns.sha256);
// Legacy generations retain their dependency closure and frozen validator.
function selectOverlaySchemaProfile(digest) {
  if (digest === CONTRACT.overlaySchemaDigest) return {
    contract: CONTRACT, contractDigest: CONTRACT_DIGEST,
    schema: { createOverlayV1Validator },
  };
  return require('./codegraph-overlay-current-schema.cjs').selectOverlaySchemaProfile(digest);
}
const ERROR_CODES = new Set([
  'INVALID_PROJECT_ROOT',
  'CURRENT_MISSING',
  'CURRENT_INVALID',
  'GENERATION_INVALID',
  'MANIFEST_INVALID',
  'RECEIPT_INVALID',
  'PAYLOAD_INVALID',
  'SELECTOR_DRIFT',
  'IO_FAILURE',
]);
// Publication writes a complete immutable generation before atomically replacing
// CURRENT.json. On Windows, antivirus/indexer activity can still expose a very
// short read window while the rename/readback settles. Retry only the bounded
// control-file/payload failures that can be caused by that publication window;
// malformed data remains fail-closed after the retry budget is exhausted.
const TRANSIENT_PUBLICATION_ERROR_CODES = new Set([
  'CURRENT_MISSING',
  'CURRENT_INVALID',
  'GENERATION_INVALID',
  'MANIFEST_INVALID',
  'RECEIPT_INVALID',
  'PAYLOAD_INVALID',
]);
const TRANSIENT_PUBLICATION_RETRY_ATTEMPTS = 3;

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function fail(code, diagnostic = {}) {
  const error = new Error(code);
  error.currentReceiptErrorCode = code;
  error.currentReceiptDiagnostic = typeof diagnostic === 'string'
    ? { reason: diagnostic }
    : diagnostic;
  throw error;
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
}

function canonicalTimestamp(value) {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function readBytes(filePath, limit, missingCode, invalidCode) {
  const baseName = path.basename(filePath);
  const file = ['CURRENT.json', 'manifest.json', 'receipt.json'].includes(baseName) ? baseName : 'generation-file';
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') fail(missingCode, { stage: 'file.read', reason: 'missing-file', file });
    fail('IO_FAILURE', { stage: 'file.read', reason: 'stat-failed', file, errno: error?.code ?? 'UNKNOWN' });
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > limit) {
    fail(invalidCode, {
      stage: 'file.read',
      reason: stat.isSymbolicLink() ? 'symbolic-link-rejected' : (!stat.isFile() ? 'not-a-regular-file' : 'file-size-out-of-range'),
      file,
      actualBytes: stat.size,
      maxBytes: limit,
    });
  }
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    fail('IO_FAILURE', { stage: 'file.read', reason: 'read-failed', file, errno: error?.code ?? 'UNKNOWN' });
  }
  if (!Buffer.isBuffer(bytes) || bytes.length !== stat.size) {
    fail(invalidCode, { stage: 'file.read', reason: 'file-changed-during-read', file, expectedBytes: stat.size, actualBytes: bytes?.length ?? null });
  }
  return bytes;
}

function parseCanonical(bytes, keys, code, stage = 'control.parse', file = 'control-file') {
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail(code, { stage, reason: 'invalid-json', file });
  }
  if (!exactKeys(value, keys)) {
    const actualKeyCount = value && typeof value === 'object' && !Array.isArray(value)
      ? Object.keys(value).length
      : 0;
    fail(code, { stage, reason: 'control-key-set-mismatch', file, expectedKeyCount: keys.length, actualKeyCount });
  }
  let canonical;
  try {
    canonical = canonicalControlBytes(value);
  } catch {
    fail(code, { stage, reason: 'canonical-serialization-failed', file });
  }
  if (!canonical.equals(bytes)) fail(code, { stage, reason: 'non-canonical-json', file, actualBytes: bytes.length });
  return value;
}

function validateDigest(value, code) {
  if (typeof value !== 'string' || !SHA256.test(value)) fail(code);
}

function validateCurrent(value) {
  let profile;
  try { profile = selectOverlaySchemaProfile(value.overlaySchemaDigest); } catch { fail('CURRENT_INVALID'); }
  if (value.schemaVersion !== CONTRACT.schemaVersion || value.protocol !== CONTRACT.protocol
    || value.contractDigest !== profile.contractDigest
    || value.overlaySchemaDigest !== profile.contract.overlaySchemaDigest
    || value.sourcePolicyDigest !== CONTRACT.sourcePolicyDigest
    || !GENERATION_ID.test(value.generationId) || !SEQUENCE.test(value.sequence)
    || !canonicalTimestamp(value.publishedAt)) fail('CURRENT_INVALID');
  for (const key of ['compatibilityDigest', 'manifestDigest', 'receiptDigest']) {
    if (typeof value[key] !== 'string' || !SHA256.test(value[key])) {
      fail('CURRENT_INVALID', { stage: 'current.validate', reason: 'invalid-digest-format', field: key });
    }
  }
}

function safeGenerationPath(generationDirectory, relativePath, code) {
  if (typeof relativePath !== 'string' || relativePath.length > CONTRACT.limits.pathCharacters
    || path.isAbsolute(relativePath) || relativePath.includes('\\')) fail(code);
  const parts = relativePath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) fail(code);
  const resolved = path.resolve(generationDirectory, ...parts);
  if (!resolved.startsWith(`${generationDirectory}${path.sep}`)) fail(code);
  return resolved;
}

function validateFileDescriptor(descriptor, expectedPath, code) {
  if (!exactKeys(descriptor, CONTRACT.fileDescriptorKeys)
    || descriptor.path !== expectedPath
    || !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes < 1) fail(code);
  validateDigest(descriptor.sha256, code);
}

function validateManifest(value, current) {
  const profile = selectOverlaySchemaProfile(current.overlaySchemaDigest);
  if (value.schemaVersion !== CONTRACT.schemaVersion || value.protocol !== CONTRACT.protocol
    || value.contractDigest !== profile.contractDigest || value.generationId !== current.generationId
    || value.sequence !== current.sequence
    || value.overlaySchemaDigest !== current.overlaySchemaDigest
    || value.sourcePolicyDigest !== current.sourcePolicyDigest
    || !Number.isSafeInteger(value.totalBytes) || value.totalBytes < 1
    || value.totalBytes > profile.contract.limits.generationBytes
    || !Array.isArray(value.arrays) || value.arrays.length > CONTRACT.limits.arrayCount) {
    fail('MANIFEST_INVALID');
  }
  validateDigest(value.sourceManifestDigest, 'MANIFEST_INVALID');
  validateFileDescriptor(value.compatibility, CONTRACT.paths.compatibility, 'MANIFEST_INVALID');
  validateFileDescriptor(value.skeleton, CONTRACT.paths.skeleton, 'MANIFEST_INVALID');
  if (value.compatibility.sha256 !== current.compatibilityDigest) fail('MANIFEST_INVALID');
}

function validateReceipt(value, current, manifest) {
  const profile = selectOverlaySchemaProfile(current.overlaySchemaDigest);
  if (value.schemaVersion !== CONTRACT.schemaVersion || value.protocol !== CONTRACT.protocol
    || value.contractDigest !== profile.contractDigest || value.generationId !== current.generationId
    || value.sequence !== current.sequence || value.publishedAt !== current.publishedAt
    || value.manifestDigest !== current.manifestDigest
    || value.receiptDigest !== current.receiptDigest
    || value.compatibilityDigest !== current.compatibilityDigest
    || value.overlaySchemaDigest !== current.overlaySchemaDigest
    || value.sourcePolicyDigest !== current.sourcePolicyDigest
    || value.sourceManifestDigest !== manifest.sourceManifestDigest
    || !exactKeys(value.barrier, CONTRACT.barrierKeys)
    || typeof value.barrier.owner !== 'string' || value.barrier.owner.length < 1
    || !Number.isSafeInteger(value.barrier.fence) || value.barrier.fence < 1
    || !Number.isSafeInteger(value.barrier.heldEpoch) || value.barrier.heldEpoch < 0) {
    fail('RECEIPT_INVALID');
  }
  for (const key of ['configDigest', 'setupDigest', 'sourceManifestDigest', 'toolchainDigest']) {
    validateDigest(value[key], 'RECEIPT_INVALID');
  }
  const projection = Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'receiptDigest'));
  if (sha256(canonicalControlBytes(projection)) !== value.receiptDigest) {
    fail('RECEIPT_INVALID');
  }
}

function readPayloadFile(generationDirectory, descriptor, limit) {
  const filePath = safeGenerationPath(generationDirectory, descriptor.path, 'PAYLOAD_INVALID');
  const bytes = readBytes(filePath, limit, 'PAYLOAD_INVALID', 'PAYLOAD_INVALID');
  if (bytes.length !== descriptor.bytes || sha256(bytes) !== descriptor.sha256) {
    fail('PAYLOAD_INVALID');
  }
  return bytes;
}

function parseJson(value) {
  try {
    return JSON.parse(Buffer.isBuffer(value) ? value.toString('utf8') : value);
  } catch {
    fail('PAYLOAD_INVALID');
  }
}

function setArrayAtPath(skeleton, jsonPath, records, usedPaths) {
  if (!Array.isArray(jsonPath) || jsonPath.length < 1
    || jsonPath.some(key => typeof key !== 'string' || key.length < 1)) fail('PAYLOAD_INVALID');
  const signature = JSON.stringify(jsonPath);
  if (usedPaths.has(signature)) fail('PAYLOAD_INVALID');
  usedPaths.add(signature);
  let target = skeleton;
  for (const key of jsonPath.slice(0, -1)) {
    if (!target || typeof target !== 'object' || Array.isArray(target)
      || !Object.prototype.hasOwnProperty.call(target, key)) fail('PAYLOAD_INVALID');
    target = target[key];
  }
  const leaf = jsonPath.at(-1);
  if (!target || typeof target !== 'object' || Array.isArray(target)
    || !Object.prototype.hasOwnProperty.call(target, leaf)
    || !Array.isArray(target[leaf]) || target[leaf].length !== 0) fail('PAYLOAD_INVALID');
  target[leaf] = records;
}

function readArray(generationDirectory, descriptor, counters) {
  if (!exactKeys(descriptor, CONTRACT.arrayDescriptorKeys)
    || !Number.isSafeInteger(descriptor.count) || descriptor.count < 0
    || !Array.isArray(descriptor.shards)) fail('PAYLOAD_INVALID');
  const records = [];
  for (const shard of descriptor.shards) {
    counters.shards += 1;
    if (counters.shards > CONTRACT.limits.shardCount
      || !exactKeys(shard, CONTRACT.shardDescriptorKeys)
      || !Number.isSafeInteger(shard.count) || shard.count < 1
      || !Number.isSafeInteger(shard.bytes) || shard.bytes < 1
      || shard.bytes > CONTRACT.limits.shardBytes) fail('PAYLOAD_INVALID');
    validateDigest(shard.sha256, 'PAYLOAD_INVALID');
    const bytes = readPayloadFile(generationDirectory, shard, CONTRACT.limits.shardBytes);
    counters.bytes += bytes.length;
    if (bytes.at(-1) !== 10) fail('PAYLOAD_INVALID');
    const lines = bytes.toString('utf8').slice(0, -1).split('\n');
    if (lines.length !== shard.count || lines.some(line => !line
      || Buffer.byteLength(`${line}\n`, 'utf8') > CONTRACT.limits.recordBytes)) fail('PAYLOAD_INVALID');
    const parsed = parseJson(`[${lines.join(',')}]`);
    if (!Array.isArray(parsed) || parsed.length !== lines.length) fail('PAYLOAD_INVALID');
    for (const record of parsed) records.push(record);
  }
  if (records.length !== descriptor.count
    || (descriptor.count === 0 && descriptor.shards.length !== 0)) fail('PAYLOAD_INVALID');
  return records;
}

function readPayload(generationDirectory, manifest, projectRoot) {
  const compatibilityPath = safeGenerationPath(
    generationDirectory,
    manifest.compatibility.path,
    'PAYLOAD_INVALID',
  );
  let compatibilityStat;
  try { compatibilityStat = fs.lstatSync(compatibilityPath); } catch { fail('PAYLOAD_INVALID'); }
  if (!compatibilityStat.isFile() || compatibilityStat.isSymbolicLink()
    || compatibilityStat.size !== manifest.compatibility.bytes) fail('PAYLOAD_INVALID');

  const skeletonBytes = readPayloadFile(
    generationDirectory,
    manifest.skeleton,
    CONTRACT.limits.controlFileBytes,
  );
  const skeleton = parseJson(skeletonBytes);
  const counters = { bytes: skeletonBytes.length, shards: 0 };
  const usedPaths = new Set();
  for (const descriptor of manifest.arrays) {
    const records = readArray(generationDirectory, descriptor, counters);
    setArrayAtPath(skeleton, descriptor.jsonPath, records, usedPaths);
  }
  const expectedTotal = manifest.compatibility.bytes + counters.bytes;
  if (expectedTotal !== manifest.totalBytes) fail('PAYLOAD_INVALID');

  try {
    const profile = selectOverlaySchemaProfile(manifest.overlaySchemaDigest);
    const validator = profile.schema.createOverlayV1Validator({
      expectedProjectRoot: projectRoot.replace(/\\/g, '/'),
      expectedSourcePolicyDigest: CONTRACT.sourcePolicyDigest,
    });
    writePrettyJson(skeleton, chunk => validator.write(chunk));
    const evidence = validator.finish();
    if (evidence.schemaDigest !== profile.contract.overlaySchemaDigest
      || evidence.sourcePolicyDigest !== CONTRACT.sourcePolicyDigest
      || evidence.artifact.bytes !== manifest.compatibility.bytes
      || evidence.artifact.sha256 !== manifest.compatibility.sha256) fail('PAYLOAD_INVALID');
  } catch (error) {
    if (error?.currentReceiptErrorCode) throw error;
    fail('PAYLOAD_INVALID');
  }
  return skeleton;
}

function readOverlayCurrentReceiptOnce(projectRoot) {
  let activeStage = 'project-root.validate';
  try {
    if (typeof projectRoot !== 'string' || projectRoot.length < 1) fail('INVALID_PROJECT_ROOT');
    const root = path.resolve(projectRoot);
    let rootStat;
    try { rootStat = fs.statSync(root); } catch { fail('INVALID_PROJECT_ROOT'); }
    if (!rootStat.isDirectory()) fail('INVALID_PROJECT_ROOT');
    const generationRoot = path.join(root, ...CONTRACT.paths.generationRoot.split('/'));
    const currentPath = path.join(generationRoot, CONTRACT.paths.current);
    activeStage = 'current.read';
    const currentBytes = readBytes(
      currentPath,
      CONTRACT.limits.controlFileBytes,
      'CURRENT_MISSING',
      'CURRENT_INVALID',
    );
    const current = parseCanonical(currentBytes, CONTRACT.currentKeys, 'CURRENT_INVALID', 'current.parse', 'CURRENT.json');
    activeStage = 'current.validate';
    validateCurrent(current);
    activeStage = 'generation.directory';
    const generationDirectory = path.join(generationRoot, current.generationId);
    let generationStat;
    try { generationStat = fs.lstatSync(generationDirectory); } catch { fail('GENERATION_INVALID'); }
    if (!generationStat.isDirectory() || generationStat.isSymbolicLink()) fail('GENERATION_INVALID');

    activeStage = 'manifest.read';
    const manifestBytes = readBytes(
      path.join(generationDirectory, CONTRACT.paths.manifest),
      CONTRACT.limits.controlFileBytes,
      'MANIFEST_INVALID',
      'MANIFEST_INVALID',
    );
    activeStage = 'manifest.digest';
    if (sha256(manifestBytes) !== current.manifestDigest) fail('MANIFEST_INVALID', { stage: activeStage, reason: 'manifest-digest-mismatch', file: 'manifest.json' });
    activeStage = 'manifest.parse';
    const manifest = parseCanonical(manifestBytes, CONTRACT.manifestKeys, 'MANIFEST_INVALID', 'manifest.parse', 'manifest.json');
    activeStage = 'manifest.validate';
    validateManifest(manifest, current);
    activeStage = 'receipt.read';
    const receiptBytes = readBytes(
      path.join(generationDirectory, CONTRACT.paths.receipt),
      CONTRACT.limits.controlFileBytes,
      'RECEIPT_INVALID',
      'RECEIPT_INVALID',
    );
    const receipt = parseCanonical(receiptBytes, CONTRACT.receiptKeys, 'RECEIPT_INVALID', 'receipt.parse', 'receipt.json');
    activeStage = 'receipt.validate';
    validateReceipt(receipt, current, manifest);
    activeStage = 'payload.validate';
    const overlay = readPayload(generationDirectory, manifest, root);
    activeStage = 'selector.readback';
    const currentReadback = readBytes(
      currentPath,
      CONTRACT.limits.controlFileBytes,
      'SELECTOR_DRIFT',
      'SELECTOR_DRIFT',
    );
    if (!currentBytes.equals(currentReadback)) fail('SELECTOR_DRIFT', { stage: 'selector.compare', reason: 'selector-changed-during-read', file: 'CURRENT.json' });
    return deepFreeze({ ok: true, current, manifest, receipt, overlay });
  } catch (error) {
    const errorCode = ERROR_CODES.has(error?.currentReceiptErrorCode)
      ? error.currentReceiptErrorCode
      : 'IO_FAILURE';
    const supplied = error?.currentReceiptDiagnostic && typeof error.currentReceiptDiagnostic === 'object'
      ? error.currentReceiptDiagnostic
      : {};
    const diagnostic = {
      errorCode,
      stage: typeof supplied.stage === 'string' ? supplied.stage : activeStage,
      reason: typeof supplied.reason === 'string' ? supplied.reason : 'validation-rejected',
      ...(typeof supplied.file === 'string' ? { file: supplied.file } : {}),
      ...(typeof supplied.field === 'string' ? { field: supplied.field } : {}),
      ...(['actualBytes', 'expectedBytes', 'maxBytes', 'expectedKeyCount', 'actualKeyCount']
        .filter(key => Number.isSafeInteger(supplied[key]))
        .reduce((result, key) => ({ ...result, [key]: supplied[key] }), {})),
      ...(typeof supplied.errno === 'string' ? { errno: supplied.errno } : {}),
    };
    return deepFreeze({ ok: false, errorCode, diagnostic });
  }
}

function readOverlayCurrentReceipt(projectRoot, options = {}) {
  let result = null;
  const retryable = code => TRANSIENT_PUBLICATION_ERROR_CODES.has(code);
  for (let attempt = 0; attempt < TRANSIENT_PUBLICATION_RETRY_ATTEMPTS; attempt += 1) {
    result = readOverlayCurrentReceiptOnce(projectRoot);
    if (result.ok || !retryable(result.errorCode) || attempt === TRANSIENT_PUBLICATION_RETRY_ATTEMPTS - 1) {
      if (result.ok || options?.includeDiagnostic !== true) {
        return result.ok ? result : { ok: false, errorCode: result.errorCode };
      }
      const maxAttempts = retryable(result.errorCode) ? TRANSIENT_PUBLICATION_RETRY_ATTEMPTS : 1;
      return deepFreeze({
        ok: false,
        errorCode: result.errorCode,
        diagnostic: {
          ...result.diagnostic,
          attemptCount: attempt + 1,
          retryCount: attempt,
          maxAttempts,
        },
      });
    }
  }
  return result;
}

module.exports = Object.freeze({ readOverlayCurrentReceipt });
