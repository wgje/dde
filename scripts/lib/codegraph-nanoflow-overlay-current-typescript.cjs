'use strict';
const crypto = require('node:crypto');
const predecessor = require('./codegraph-nanoflow-overlay-v1-schema-typescript.cjs');

// Extend only the current profile at the nested function depths already registered.
const descriptor = JSON.parse(JSON.stringify(predecessor));
const sourcePath = 'typescript.functions[].typeParameterReferences[]';
const referenceRule = descriptor.objectRules.find(([name]) => name === sourcePath);
if (!referenceRule) throw new Error('current-typescript-reference-rule-missing');
for (const depth of [1, 2, 3]) {
  const targetPath = 'typescript.functions[]' + '.nestedFunctions[]'.repeat(depth) + '.typeParameterReferences[]';
  if (!descriptor.arrayPaths.includes(targetPath.slice(0, -2))) {
    throw new Error('current-typescript-nested-reference-array-missing');
  }
  if (descriptor.objectRules.some(([name]) => name === targetPath)) {
    throw new Error('current-typescript-nested-reference-rule-already-present');
  }
  descriptor.objectRules.push([targetPath, [...referenceRule[1]], referenceRule[2].map(order => [...order])]);
  for (const [, paths] of descriptor.scalarTypeGroups) {
    paths.push(...paths.filter(name => name.startsWith(sourcePath + '.'))
      .map(name => targetPath + name.slice(sourcePath.length)));
    const parametersPath = targetPath.replace('typeParameterReferences[]', 'typeParameters[]');
    if (paths.includes('typescript.functions[].typeParameters[]') && !paths.includes(parametersPath)) {
      paths.push(parametersPath);
    }
    paths.sort();
  }
}
// Method-local type properties use the same exact shape already emitted for function-local types.
const propertySource = 'typescript.functions[].localDeclarations.types[].properties';
const propertyTarget = 'typescript.classes[].methods[].localDeclarations.types[].properties';
for (const [name, keys, orders] of [...descriptor.objectRules]) {
  if (name.startsWith(propertySource + '[]')) {
    const target = propertyTarget + name.slice(propertySource.length);
    if (descriptor.objectRules.some(([existing]) => existing === target)) throw new Error('current-typescript-property-rule-already-present');
    descriptor.objectRules.push([target, [...keys], orders.map(order => [...order])]);
  }
}
for (const name of [...descriptor.arrayPaths]) {
  if (name.startsWith(propertySource + '[]')) {
    const target = propertyTarget + name.slice(propertySource.length);
    if (!descriptor.arrayPaths.includes(target)) descriptor.arrayPaths.push(target);
  }
}
for (const [, paths] of descriptor.scalarTypeGroups) {
  for (const name of [...paths]) {
    if (name.startsWith(propertySource + '[]')) {
      const target = propertyTarget + name.slice(propertySource.length);
      if (!paths.includes(target)) paths.push(target);
    }
  }
  paths.sort();
}
descriptor.arrayPaths.sort();
descriptor.objectRules.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);

function canonical(value) {
  const keys = new Set();
  const pending = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    for (const key of Object.keys(item)) keys.add(key);
    pending.push(...Object.values(item));
  }
  return JSON.stringify(value, [...keys].sort());
}

function finalize(profile) {
  const { descriptorDigest: ignored, ...projection } = profile;
  profile.descriptorDigest = crypto.createHash('sha256')
    .update('nanoflow-overlay-v1-descriptor\0typescript\0' + canonical(projection)).digest('hex');
  const pending = [profile];
  while (pending.length > 0) {
    const item = pending.pop();
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) continue;
    pending.push(...Object.values(item));
    Object.freeze(item);
  }
  return profile;
}

// Preserve the previous descriptor bytes. Only the new profile admits these exact paths.
const extended = structuredClone(descriptor);
const source = 'typescript.functions[].localDeclarations.interfaces[]';
const target = 'typescript.classes[].methods[].localDeclarations.interfaces[]';
for (const [name, keys, orders] of [...extended.objectRules]) {
  if (name.startsWith(source)) extended.objectRules.push([name.replace(source, target), keys, orders]);
  if (name === 'typescript.functions[].supabaseSelects[]') orders.push(['fields', 'line', 'column']);
}
for (const name of [...extended.arrayPaths]) {
  if (name.startsWith(source)) extended.arrayPaths.push(name.replace(source, target));
}
for (const [, paths] of extended.scalarTypeGroups) {
  for (const name of [...paths]) {
    if (name.startsWith(source)) paths.push(name.replace(source, target));
    if (name === 'typescript.functions[].nestedFunctions[].localTypeReferences[]') {
      paths.push('typescript.functions[].nestedFunctions[].nestedFunctions[].localTypeReferences[]');
    }
  }
  paths.sort();
}
extended.arrayPaths.sort();
extended.objectRules.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
Object.defineProperty(descriptor, 'routeMethodDescriptor', { value: finalize(extended) });
module.exports = finalize(descriptor);
