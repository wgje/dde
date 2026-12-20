'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const predecessor = require('./codegraph-nanoflow-overlay-v1-schema.cjs');
const currentGraph = require('./codegraph-nanoflow-overlay-current-graph.cjs');
const currentSupabaseAndroid = require('./codegraph-nanoflow-overlay-current-supabase-android.cjs');
const currentTypescript = require('./codegraph-nanoflow-overlay-current-typescript.cjs');
const currentContract = require('../contracts/codegraph-overlay-current-schema.json');
const currentGeneration = require('../contracts/codegraph-overlay-current-generation.json');
const capacity = require('../contracts/codegraph-overlay-current-capacity.json');
const predecessorGeneration = require('../contracts/codegraph-overlay-generation-v1.json');
const { canonicalControlBytes } = require('./codegraph-overlay-generation-format.cjs');
const LEGACY_CURRENT_SCHEMA_DIGEST = '10de5b7e89f344a19ef5df869765128aa254e641b2e4b4fac5c9eeef9bf17c58';
if (currentContract.extensionId !== currentGraph.EXTENSION_ID
  || currentContract.predecessorSchemaDigest !== predecessor.OVERLAY_V1_SCHEMA_DIGEST
  || currentGeneration.overlaySchemaDigest !== currentContract.schemaDigest) throw new Error('current-schema-identity-mismatch');
const schemaPath = path.join(__dirname, 'codegraph-nanoflow-overlay-v1-schema.cjs');
const baseRequire = createRequire(schemaPath);
// Each authenticated profile runs the streaming validator with its exact descriptors.
const validatorSource = fs.readFileSync(schemaPath, 'utf8');
function loadValidator(schemaContract, descriptorOverrides = {}, mismatchCode = 'current-schema-runtime-digest-mismatch') {
  const descriptorFor = request => request === './codegraph-nanoflow-overlay-v1-schema-graph.cjs'
    ? descriptorOverrides.graph
    : request === './codegraph-nanoflow-overlay-v1-schema-supabase-android.cjs'
      ? descriptorOverrides.supabaseAndroid
      : request === './codegraph-nanoflow-overlay-v1-schema-typescript.cjs'
        ? descriptorOverrides.typescript : undefined;
  const isolatedModule = { exports: {} };
  vm.runInNewContext(validatorSource, {
    Buffer, Intl, Map, Object, Set, Symbol, TextDecoder, Uint8Array, process,
    module: isolatedModule, exports: isolatedModule.exports,
    require: request => request === '../contracts/codegraph-nanoflow-overlay-v1.json' ? schemaContract
      : descriptorFor(request) ?? baseRequire(request),
  }, { filename: schemaPath });
  const schema = isolatedModule.exports;
  if (schema.OVERLAY_V1_SCHEMA_DIGEST !== schemaContract.schemaDigest) throw new Error(mismatchCode);
  return schema;
}
const profile = (contract, schema) => Object.freeze({ contract, schema,
  contractDigest: crypto.createHash('sha256').update(canonicalControlBytes(contract)).digest('hex') });
const predecessorProfile = profile(predecessorGeneration, predecessor);
Object.freeze(currentGeneration);
const currentDescriptors = Object.freeze({ graph: currentGraph.descriptor,
  supabaseAndroid: currentSupabaseAndroid, typescript: currentTypescript });
const currentProfile = profile(currentGeneration, loadValidator(currentContract, currentDescriptors));
if (capacity.baseSchemaDigest !== currentContract.schemaDigest) throw new Error('current-capacity-base-digest-mismatch');
const capacityContract = { ...currentContract, schemaDigest: capacity.schemaDigest,
  limits: { ...currentContract.limits, ...capacity.schemaLimits } };
const capacityGeneration = Object.freeze({ ...currentGeneration, overlaySchemaDigest: capacity.schemaDigest,
  limits: Object.freeze({ ...currentGeneration.limits, generationBytes: capacity.generationBytes }) });
const capacityProfile = profile(capacityGeneration, loadValidator(capacityContract, currentDescriptors));
const metadataV1Contract = require('../contracts/codegraph-overlay-metadata-v1-schema.json');
const metadataV1Generation = require('../contracts/codegraph-overlay-metadata-v1-generation.json');
const metadataV1Graph = require('./codegraph-nanoflow-overlay-metadata-v1-graph.cjs');
if (metadataV1Contract.extensionId !== metadataV1Graph.EXTENSION_ID
  || metadataV1Contract.predecessorSchemaDigest !== predecessor.OVERLAY_V1_SCHEMA_DIGEST
  || metadataV1Generation.overlaySchemaDigest !== metadataV1Contract.schemaDigest) throw new Error('metadata-v1-schema-identity-mismatch');
const metadataV1Profile = profile(metadataV1Generation,
  loadValidator(metadataV1Contract, { graph: metadataV1Graph.descriptor }, 'metadata-v1-schema-runtime-digest-mismatch'));
// Preserve the 36f465c7^ current descriptor closure at its immutable digest.
let legacyCurrentProfile;
function getLegacyCurrentProfile() {
  if (legacyCurrentProfile) return legacyCurrentProfile;
  const legacyGraph = require('./codegraph-nanoflow-overlay-current-legacy-graph.cjs');
  const legacySupabaseAndroid = require('./codegraph-nanoflow-overlay-current-legacy-supabase-android.cjs');
  const legacyTypescript = require('./codegraph-nanoflow-overlay-current-legacy-typescript.cjs');
  const legacyContract = require('../contracts/codegraph-overlay-current-legacy-schema.json');
  const legacyGeneration = require('../contracts/codegraph-overlay-current-legacy-generation.json');
  if (legacyContract.extensionId !== legacyGraph.EXTENSION_ID
    || legacyContract.predecessorSchemaDigest !== predecessor.OVERLAY_V1_SCHEMA_DIGEST
    || legacyContract.schemaDigest !== LEGACY_CURRENT_SCHEMA_DIGEST
    || legacyGeneration.overlaySchemaDigest !== LEGACY_CURRENT_SCHEMA_DIGEST) {
    throw new Error('current-legacy-schema-identity-mismatch');
  }
  legacyCurrentProfile = profile(Object.freeze(legacyGeneration), loadValidator(legacyContract, {
    graph: legacyGraph.descriptor, supabaseAndroid: legacySupabaseAndroid, typescript: legacyTypescript,
  }, 'current-legacy-schema-runtime-digest-mismatch'));
  return legacyCurrentProfile;
}

function selectOverlaySchemaProfile(digest) {
  if (digest === predecessorGeneration.overlaySchemaDigest) return predecessorProfile;
  if (digest === currentGeneration.overlaySchemaDigest) return currentProfile;
  if (digest === capacityGeneration.overlaySchemaDigest) return capacityProfile;
  if (digest === LEGACY_CURRENT_SCHEMA_DIGEST) return getLegacyCurrentProfile();
  if (digest === metadataV1Generation.overlaySchemaDigest) return metadataV1Profile;
  throw new Error('unregistered-overlay-schema-digest');
}
module.exports = Object.freeze({ CURRENT_SCHEMA_DIGEST: capacityContract.schemaDigest,
  CURRENT_EXTENSION_ID: currentGraph.EXTENSION_ID, CURRENT_NODE_METADATA_ORDERS: currentGraph.NODE_METADATA_ORDERS,
  createCurrentOverlayValidator: capacityProfile.schema.createOverlayV1Validator, selectOverlaySchemaProfile });
