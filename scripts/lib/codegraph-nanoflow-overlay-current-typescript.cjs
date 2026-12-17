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
// Class-method local interfaces mirror the complete function-local interface
// branch already emitted by the producer, including nested objects, arrays and scalars.
const localInterfaceSource = 'typescript.functions[].localDeclarations.interfaces';
const localInterfaceTarget = 'typescript.classes[].methods[].localDeclarations.interfaces';
const localInterfaceObjectSource = localInterfaceSource + '[]';
const localInterfaceObjectTarget = localInterfaceTarget + '[]';
for (const [name, keys, orders] of [...descriptor.objectRules]) {
  if (!name.startsWith(localInterfaceObjectSource)) continue;
  const target = localInterfaceObjectTarget + name.slice(localInterfaceObjectSource.length);
  if (descriptor.objectRules.some(([existing]) => existing === target)) {
    throw new Error('current-typescript-local-interface-rule-already-present');
  }
  descriptor.objectRules.push([target, [...keys], orders.map(order => [...order])]);
}
for (const name of [...descriptor.arrayPaths]) {
  if (name !== localInterfaceSource && !name.startsWith(localInterfaceSource + '[')) continue;
  const target = localInterfaceTarget + name.slice(localInterfaceSource.length);
  if (!descriptor.arrayPaths.includes(target)) descriptor.arrayPaths.push(target);
}
for (const [, paths] of descriptor.scalarTypeGroups) {
  for (const name of [...paths]) {
    if (!name.startsWith(localInterfaceSource + '[')) continue;
    const target = localInterfaceTarget + name.slice(localInterfaceSource.length);
    if (!paths.includes(target)) paths.push(target);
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

const { descriptorDigest: ignored, ...projection } = descriptor;
descriptor.descriptorDigest = crypto.createHash('sha256')
  .update('nanoflow-overlay-v1-descriptor\0typescript\0' + canonical(projection)).digest('hex');
const pending = [descriptor];
while (pending.length > 0) {
  const item = pending.pop();
  if (!item || typeof item !== 'object' || Object.isFrozen(item)) continue;
  pending.push(...Object.values(item));
  Object.freeze(item);
}
module.exports = descriptor;
