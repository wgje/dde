import type { Connection, Project, Task } from '../models';
import type { ConflictFieldEvidence } from './conflict-resolution.types';

const MAX_VALUE_CHARS = 512;
const MAX_EVIDENCE = 512;
const TASK_FIELDS: Array<keyof Task> = [
  'title', 'content', 'stage', 'parentId', 'order', 'rank', 'status', 'x', 'y',
  'createdDate', 'completedAt', 'displayId', 'shortId', 'hasIncompleteTask', 'deletedAt',
  'attachments', 'tags', 'priority', 'dueDate', 'expected_minutes', 'cognitive_load',
  'wait_minutes', 'parkingMeta', 'attentionMeta',
];
const CONNECTION_FIELDS: Array<keyof Connection> = [
  'source', 'target', 'title', 'description', 'deletedAt', 'updatedAt', 'identityVersion',
];
const PROJECT_FIELDS: Array<keyof Project> = [
  'name', 'description', 'deletedAt', 'viewState', 'flowchartUrl', 'flowchartThumbnailUrl',
];

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Conflict evidence must use the same equality semantics as the resolver.
 * Rows from older clients and normalized cloud payloads can represent an
 * unset optional value as null, undefined, or (for list fields) an empty list.
 * Compare those representations as equivalent without changing the raw values
 * that are retained for audit/export when a real difference exists.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordsSemanticallyEqual(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every(key => Object.prototype.hasOwnProperty.call(right, key)
      && semanticallyEqual(key, left[key], right[key]));
}

function arraysSemanticallyEqual(field: string, left: unknown[], right: unknown[]): boolean {
  return left.length === right.length
    && left.every((value, index) => semanticallyEqual(field, value, right[index]));
}

function isDisplayIdPlaceholder(value: unknown): boolean {
  return value === '' || value === '?' || value == null;
}

function semanticallyEqual(field: string, left: unknown, right: unknown): boolean {
  if (Object.is(left, right) || (left == null && right == null)) return true;
  if ((left == null && Array.isArray(right) && right.length === 0)
    || (right == null && Array.isArray(left) && left.length === 0)) return true;
  if (field === 'hasIncompleteTask'
    && ((left == null && right === false) || (right == null && left === false))) return true;
  if (field === 'displayId' && isDisplayIdPlaceholder(left) && isDisplayIdPlaceholder(right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) return arraysSemanticallyEqual(field, left, right);
  if (isRecord(left) && isRecord(right)) return recordsSemanticallyEqual(left, right);
  return false;
}

function preview(value: unknown): { value: string; truncated: boolean } {
  const text = stableStringify(value);
  return text.length <= MAX_VALUE_CHARS
    ? { value: text, truncated: false }
    : { value: `${text.slice(0, MAX_VALUE_CHARS)}…`, truncated: true };
}

function evidence(
  entityType: ConflictFieldEvidence['entityType'],
  entityId: string,
  field: string,
  localValue: unknown,
  remoteValue: unknown,
  localUpdatedAt?: string | null,
  remoteUpdatedAt?: string | null,
): ConflictFieldEvidence | null {
  if (semanticallyEqual(field, localValue, remoteValue)) return null;
  const local = preview(localValue);
  const remote = preview(remoteValue);
  return {
    entityType,
    entityId,
    field,
    localValue: local.value,
    remoteValue: remote.value,
    localUpdatedAt: localUpdatedAt ?? null,
    remoteUpdatedAt: remoteUpdatedAt ?? null,
    baseUpdatedAt: null,
    baseEvidence: 'unavailable',
    valueTruncated: local.truncated || remote.truncated,
    source: 'project-sync',
  };
}

function taskEvidence(local: Task, remote: Task): ConflictFieldEvidence[] {
  const rows: ConflictFieldEvidence[] = [];
  for (const field of TASK_FIELDS) {
    const row = evidence('task', local.id, field, local[field], remote[field], local.updatedAt, remote.updatedAt);
    if (row) rows.push(row);
  }
  return rows;
}

function connectionEvidence(local: Connection, remote: Connection): ConflictFieldEvidence[] {
  const rows: ConflictFieldEvidence[] = [];
  for (const field of CONNECTION_FIELDS) {
    const row = evidence('connection', local.id, field, local[field], remote[field], local.updatedAt, remote.updatedAt);
    if (row) rows.push(row);
  }
  return rows;
}

function presenceEvidence(
  entityType: ConflictFieldEvidence['entityType'],
  entityId: string,
  local: { updatedAt?: string } | undefined,
  remote: { updatedAt?: string } | undefined,
): ConflictFieldEvidence | null {
  if (!!local === !!remote) return null;
  const localValue = local ? 'present' : 'absent';
  const remoteValue = remote ? 'present' : 'absent';
  return evidence(entityType, entityId, '__presence__', localValue, remoteValue, local?.updatedAt, remote?.updatedAt);
}

/** Build bounded, deterministic evidence for the exact local/remote pair being captured. */
export function buildConflictFieldEvidence(
  localProject: Project,
  remoteProject: Project,
): ConflictFieldEvidence[] {
  const rows: ConflictFieldEvidence[] = [];
  for (const field of PROJECT_FIELDS) {
    const row = evidence('project', localProject.id, field, localProject[field], remoteProject[field], localProject.updatedAt, remoteProject.updatedAt);
    if (row) rows.push(row);
  }

  const localTasks = new Map((localProject.tasks ?? []).map(task => [task.id, task]));
  const remoteTasks = new Map((remoteProject.tasks ?? []).map(task => [task.id, task]));
  for (const id of new Set([...localTasks.keys(), ...remoteTasks.keys()])) {
    const local = localTasks.get(id);
    const remote = remoteTasks.get(id);
    const presence = presenceEvidence('task', id, local, remote);
    if (presence) rows.push(presence);
    if (local && remote) rows.push(...taskEvidence(local, remote));
  }

  const localConnections = new Map((localProject.connections ?? []).map(connection => [connection.id, connection]));
  const remoteConnections = new Map((remoteProject.connections ?? []).map(connection => [connection.id, connection]));
  for (const id of new Set([...localConnections.keys(), ...remoteConnections.keys()])) {
    const local = localConnections.get(id);
    const remote = remoteConnections.get(id);
    const presence = presenceEvidence('connection', id, local, remote);
    if (presence) rows.push(presence);
    if (local && remote) rows.push(...connectionEvidence(local, remote));
  }

  return rows
    .sort((left, right) => `${left.entityType}:${left.entityId}:${left.field}`
      .localeCompare(`${right.entityType}:${right.entityId}:${right.field}`))
    .slice(0, MAX_EVIDENCE);
}
