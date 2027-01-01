'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const predecessor = require('./codegraph-nanoflow-overlay-v1-schema.cjs');
const currentGraph = require('./codegraph-nanoflow-overlay-current-graph.cjs');
const legacyGraph = require('./codegraph-nanoflow-overlay-current-legacy-graph.cjs');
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
// Compile the local validator once. Each invocation still owns its module state
// and descriptor bindings, without crossing a vm context for every JSON token.
const initializeValidator = vm.compileFunction(fs.readFileSync(schemaPath, 'utf8'),
  ['module', 'exports', 'require'], { filename: schemaPath });
function loadValidator(schemaContract, descriptorOverrides = {}, mismatchCode = 'current-schema-runtime-digest-mismatch') {
  const descriptorFor = request => request === './codegraph-nanoflow-overlay-v1-schema-graph.cjs'
    ? descriptorOverrides.graph
    : request === './codegraph-nanoflow-overlay-v1-schema-supabase-android.cjs'
      ? descriptorOverrides.supabaseAndroid
      : request === './codegraph-nanoflow-overlay-v1-schema-typescript.cjs'
        ? descriptorOverrides.typescript : undefined;
  const isolatedModule = { exports: {} };
  const requireForProfile = request => request === '../contracts/codegraph-nanoflow-overlay-v1.json'
    ? schemaContract : descriptorFor(request) ?? baseRequire(request);
  initializeValidator(isolatedModule, isolatedModule.exports, requireForProfile);
  const schema = isolatedModule.exports;
  if (schema.OVERLAY_V1_SCHEMA_DIGEST !== schemaContract.schemaDigest) throw new Error(mismatchCode);
  return schema;
}
const profile = (contract, schema) => Object.freeze({ contract, schema,
  contractDigest: crypto.createHash('sha256').update(canonicalControlBytes(contract)).digest('hex') });
const predecessorProfile = profile(predecessorGeneration, predecessor);
Object.freeze(currentGeneration);
const currentDescriptors = Object.freeze({ graph: legacyGraph.descriptor,
  supabaseAndroid: currentSupabaseAndroid, typescript: currentTypescript });
const currentProfile = profile(currentGeneration, loadValidator(currentContract, currentDescriptors));
if (capacity.baseSchemaDigest !== currentContract.schemaDigest) throw new Error('current-capacity-base-digest-mismatch');
const capacityContract = { ...currentContract, schemaDigest: capacity.schemaDigest,
  limits: { ...currentContract.limits, ...capacity.schemaLimits } };
const capacityGeneration = Object.freeze({ ...currentGeneration, overlaySchemaDigest: capacity.schemaDigest,
  limits: Object.freeze({ ...currentGeneration.limits, generationBytes: capacity.generationBytes }) });
const capacityProfile = profile(capacityGeneration, loadValidator(capacityContract, currentDescriptors));
// Existing generations retain their exact graph grammar, including the capacity profile.
const routeMethodContract = {
  ...capacityContract,
  limits: { ...capacityContract.limits, androidKotlinProperties: 8192 },
  descriptorDigests: {
    ...capacityContract.descriptorDigests,
    typescript: 'b08e5752f36e0d3506204a07d35df2698d0c69f207b9805a553309be67b185cf',
    graph: 'a6d25b69c098935f72c095161d4413c4064244c8c90d779219e4d92ad3789b23',
  },
  descriptorManifestDigest: '7d18ce119f5e27aedd7f5317bb546302378a417af63772ea52039bcc8f80b429',
  schemaDigest: '3173068dcf55dacb9a40df8cad828d5fb120baee1ad0a0170cf3a38ad6b012d5',
};
const routeMethodProfile = profile(
  Object.freeze({ ...capacityGeneration, overlaySchemaDigest: routeMethodContract.schemaDigest }),
  loadValidator(routeMethodContract, {
    ...currentDescriptors,
    graph: currentGraph.descriptor,
    typescript: currentTypescript.routeMethodDescriptor,
  }),
);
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
  if (digest === routeMethodContract.schemaDigest) return routeMethodProfile;
  if (digest === predecessorGeneration.overlaySchemaDigest) return predecessorProfile;
  if (digest === currentGeneration.overlaySchemaDigest) return currentProfile;
  if (digest === capacityGeneration.overlaySchemaDigest) return capacityProfile;
  if (digest === LEGACY_CURRENT_SCHEMA_DIGEST) return getLegacyCurrentProfile();
  if (digest === metadataV1Generation.overlaySchemaDigest) return metadataV1Profile;
  throw new Error('unregistered-overlay-schema-digest');
}
module.exports = Object.freeze({ CURRENT_SCHEMA_DIGEST: routeMethodContract.schemaDigest,
  CURRENT_NODE_ORDERS: currentGraph.descriptor.nodeOrdersByKind,
  CURRENT_EXTENSION_ID: currentGraph.EXTENSION_ID, CURRENT_NODE_METADATA_ORDERS: currentGraph.NODE_METADATA_ORDERS,
  createCurrentOverlayValidator: routeMethodProfile.schema.createOverlayV1Validator, selectOverlaySchemaProfile });
