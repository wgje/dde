'use strict';
const crypto = require('node:crypto');
const predecessor = require('./codegraph-nanoflow-overlay-v1-schema-supabase-android.cjs');

// Extend only the current profile; historical descriptors retain their exact bytes.
const descriptor = JSON.parse(JSON.stringify(predecessor));
const constraints = descriptor.objectRules.find(([name]) => name === 'supabase.migrations[].constraintDetails[]');
if (!constraints) throw new Error('current-supabase-constraint-rule-missing');
constraints[2].push(
  ['name', 'table', 'constraintType', 'constraintSource', 'columns', 'referencedTable', 'referencedColumns', 'onDelete', 'onDeleteColumns', 'notValid', 'line'],
  ['name', 'table', 'constraintType', 'constraintSource', 'columns', 'referencedTable', 'referencedColumns', 'onDelete', 'onDeleteColumns', 'onUpdate', 'notValid', 'line'],
  ['name', 'table', 'constraintType', 'constraintSource', 'columns', 'referencedTable', 'referencedColumns', 'onDelete', 'onUpdate', 'notValid', 'line'],
);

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
  .update('nanoflow-overlay-v1-descriptor\0supabase-android\0' + canonical(projection)).digest('hex');
const pending = [descriptor];
while (pending.length > 0) {
  const item = pending.pop();
  if (!item || typeof item !== 'object' || Object.isFrozen(item)) continue;
  pending.push(...Object.values(item));
  Object.freeze(item);
}
module.exports = descriptor;
