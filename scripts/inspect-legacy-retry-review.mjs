#!/usr/bin/env node
/** Offline, read-only inspection. Never restores, replays, acknowledges or contacts the cloud. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseLegacyRetryReviewItems } from '../src/services/legacy-retry-review-backup.helpers.ts';

const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0;
const sha256 = value => createHash('sha256').update(value).digest('hex');

// Iterative key collection preserves array order while ignoring object insertion order.
function canonical(value) {
  const keys = new Set();
  const pending = [value];
  while (pending.length) {
    const entry = pending.pop();
    if (!entry || typeof entry !== 'object') continue;
    for (const [key, child] of Object.entries(entry)) { keys.add(key); pending.push(child); }
  }
  return JSON.stringify(value, [...keys].sort());
}

function indexRows(rows) {
  if (!Array.isArray(rows)) throw new Error('invalid backup rows');
  const index = new Map();
  for (const row of rows) {
    if (!record(row) || !text(row.id) || index.has(row.id)) throw new Error('ambiguous backup identity');
    index.set(row.id, row);
  }
  return index;
}

function compareLocal(item, local, scopeKnown) {
  if (!scopeKnown) return 'unknown';
  if (!local) return 'local-missing';
  if (item.type === 'task' && local.projectId !== item.projectId) throw new Error('entity project identity conflict');
  let fields = 0;
  let unknown = false;
  let different = false;
  for (const [key, value] of Object.entries(item.data)) {
    if (key === 'id') continue;
    fields++;
    const localKey = key === 'createdDate' ? 'createdAt' : key;
    if (!Object.hasOwn(local, localKey)) { unknown = true; continue; }
    if (canonical(value) !== canonical(local[localKey])) different = true;
  }
  // Partial observations are never promoted to full equality or successful synchronization.
  return different ? 'local-different' : unknown || fields === 0 ? 'unknown' : 'local-equal-observed-fields';
}

export function inspectLegacyRetryReviewBackup(backup, expectedOwner, { details = false } = {}) {
  if (!text(expectedOwner) || !record(backup) || backup.version !== '2.0.0'
    || backup.payloadVersion !== '2.0.0' || backup.type !== 'full') throw new Error('unsupported backup or owner');
  if (typeof backup.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(backup.checksum)
    || sha256(JSON.stringify({ ...backup, checksum: '' })) !== backup.checksum) throw new Error('backup checksum mismatch');
  const projects = indexRows(backup.projects);
  const tasks = indexRows(backup.tasks);
  for (const project of projects.values()) {
    if (project.userId !== expectedOwner) throw new Error('backup project owner mismatch');
  }
  for (const task of tasks.values()) {
    if (!projects.has(task.projectId) || typeof task.content !== 'string') throw new Error('invalid local task scope');
  }
  if (!record(backup.localState) || !Object.hasOwn(backup.localState, 'legacyRetryReview')) {
    throw new Error('legacy review coverage unavailable');
  }
  // Coverage must affirm local-state inclusion; an absent field or false is not a complete empty archive.
  if (!record(backup.coverage) || backup.coverage.includesLocalState !== true
    || backup.coverage.includesProjectData !== true) {
    throw new Error('backup does not declare local-state and project coverage');
  }
  const reviews = parseLegacyRetryReviewItems(backup.localState.legacyRetryReview, expectedOwner);
  const counts = { envelopes: reviews.length, evidenceVersions: 0, retainedEvidenceVersions: 0, entities: 0,
    missingWriteIntent: 0, missingBaseline: 0,
    'local-equal-observed-fields': 0, 'local-different': 0, 'local-missing': 0, unknown: 0 };
  const groups = new Map();
  for (const envelope of reviews) {
    const retainedVersions = Array.isArray(envelope.retainedVersions) ? envelope.retainedVersions : [];
    counts.retainedEvidenceVersions += retainedVersions.length;
    for (const version of [envelope, ...retainedVersions]) {
      const item = version.item;
      counts.evidenceVersions++;
      const missingWriteIntent = !text(item.writeIntent);
      const missingBaseline = !text(item.baseUpdatedAt) || Number.isNaN(Date.parse(item.baseUpdatedAt));
      if (missingWriteIntent) counts.missingWriteIntent++;
      if (missingBaseline) counts.missingBaseline++;
      const knownType = item.type === 'task' || item.type === 'project';
      const scopeKnown = knownType && (item.type === 'project'
        ? projects.has(item.data.id) : text(item.projectId) && projects.has(item.projectId));
      const local = item.type === 'task' ? tasks.get(item.data.id) : projects.get(item.data.id);
      const status = knownType ? compareLocal(item, local, scopeKnown) : 'unknown';
      counts[status]++;
      const key = JSON.stringify([item.type, item.data.id, item.projectId ?? null]);
      let group = groups.get(key);
      if (!group) {
        group = { type: item.type, entityId: item.data.id, projectId: item.projectId ?? null, versions: [] };
        groups.set(key, group);
      }
      if (details) group.versions.push({ queueId: item.id, operationId: item.operationId, status,
        missingWriteIntent, missingBaseline });
    }
  }
  counts.entities = groups.size;
  return { schemaVersion: 1, mode: 'inspect-only', sourceChecksum: backup.checksum,
    checksumValid: true, remoteState: 'UNVERIFIED', historyCompleteness: 'UNVERIFIED', replayAuthorized: false,
    counts, ...(details ? { groups: [...groups.values()] } : {}) };
}

function main(args) {
  const options = new Map();
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (!['--input', '--owner', '--details'].includes(key) || options.has(key)) throw new Error('invalid arguments');
    if (key === '--details') options.set(key, true);
    else {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('invalid arguments');
      options.set(key, value);
    }
  }
  if (!options.has('--input') || !options.has('--owner')) throw new Error('input and explicit owner required');
  const raw = readFileSync(options.get('--input'), 'utf8');
  const report = inspectLegacyRetryReviewBackup(JSON.parse(raw), options.get('--owner'), { details: options.has('--details') });
  console.log(JSON.stringify({ ...report, sourceFileSha256: sha256(raw) }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); }
  catch { console.error('INSPECTION_REJECTED: invalid arguments, unsupported backup, checksum, scope or identity; source retained unchanged'); process.exitCode = 1; }
}
