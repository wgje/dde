import type { Project } from '../models';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import type { ProjectSyncCursor } from '../app/core/state/persistence/sync-cursor-persistence.service';
import { validateOfflineSnapshotProjects, type RetryQueueItem } from '../core-bridge';

export type ReloadCheckpointFailure =
  | 'invalid-projects'
  | 'owner-unknown'
  | 'retry-queue-not-durable'
  | 'snapshot-missing'
  | 'snapshot-mismatch'
  | 'action-queue-mismatch'
  | 'retry-queue-mismatch'
  | 'dead-letter-mismatch'
  | 'cursor-mismatch'
  | 'metadata-missing'
  | 'owner-changed'
  | 'generation-changed'
  | 'witness-changed';

export interface ReloadCapturedWitness {
  ownerUserId: string;
  ownerFence: string;
  localChangeVersion: number;
  inputEpoch: number;
  projects: string;
  actionQueue: string[];
  retryQueue: string[];
  deadLetters: string[];
  cursors: Record<string, string>;
}

export interface DurableReloadWitness {
  projects: string | null;
  actionQueue: string[] | null;
  retryQueue: string[] | null;
  deadLetters: string[] | null;
  cursors: Record<string, string> | null;
  metadata: boolean;
}

/** Durable pieces read by the backup/local-state reader (no cloud). */
export interface DurableBackupWitness {
  projects: string | null;
  retryQueue: string[] | null;
  cursors: Record<string, string> | null;
  metadata: boolean;
}
export interface LocalReloadCheckpointProof {
  ok: boolean;
  reason?: ReloadCheckpointFailure;
  ownerUserId: string | null;
  projectCount: number;
  actionQueueCount: number;
  retryQueueCount: number;
  deadLetterCount: number;
  cursorCount: number;
  hasMetadata: boolean;
}

/** Whole-batch rejection for duplicate ids, null/non-string content and invalid references. */
export function validateReloadProjects(
  projects: readonly Project[],
): { ok: true } | { ok: false; reason: 'invalid-projects'; errors: string[] } {
  const result = validateOfflineSnapshotProjects(projects);
  return result.valid
    ? { ok: true }
    : { ok: false, reason: 'invalid-projects', errors: result.errors };
}
/** Stable JSON with sorted object keys; undefined members are omitted, array order is preserved. */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) output[key] = sortValue(source[key]);
    }
    return output;
  }
  return value;
}

export function canonicalProjects(projects: readonly Project[]): string {
  return canonicalize(projects);
}

/** Validate the raw durable envelope before normalization can hide malformed fields. */
export function canonicalDurableSnapshotProjects(
  raw: string | null,
  expectedOwnerUserId: string,
): string | null {
  if (!raw || !expectedOwnerUserId) return null;
  try {
    const parsed = JSON.parse(raw) as { ownerUserId?: unknown; projects?: unknown };
    if (!parsed || typeof parsed !== 'object' || parsed.ownerUserId !== expectedOwnerUserId) return null;
    const validation = validateOfflineSnapshotProjects(parsed.projects);
    return validation.valid ? canonicalProjects(validation.projects) : null;
  } catch {
    // Malformed or unreadable durable bytes are represented by an absent proof.
  }
  return null;
}

export function durableSnapshotCursorFingerprints(rows: unknown): Record<string, string> | null {
  if (!Array.isArray(rows)) return null;
  const cursors: Record<string, string> = {};
  for (const row of rows) {
    if (!row || typeof row !== 'object') return null;
    const record = row as { projectId?: unknown; cursor?: unknown };
    if (typeof record.projectId !== 'string' || record.projectId.length === 0) return null;
    if (Object.prototype.hasOwnProperty.call(cursors, record.projectId)) return null;
    if (!Object.prototype.hasOwnProperty.call(record, 'cursor')) return null;
    cursors[record.projectId] = canonicalize(record.cursor);
  }
  return cursors;
}

export function actionFingerprints(actions: readonly QueuedAction[]): string[] {
  return actions.map(action => canonicalize({
    id: action.id,
    operationId: action.operationId,
    type: action.type,
    entityType: action.entityType,
    entityId: action.entityId,
    syncState: action.syncState ?? null,
    retryCount: action.retryCount ?? 0,
    payload: action.payload,
  })).sort();
}

export function retryFingerprints(items: readonly RetryQueueItem[]): string[] {
  return items.map(item => canonicalize({
    id: item.id,
    operationId: item.operationId,
    type: item.type,
    operation: item.operation,
    projectId: item.projectId,
    data: item.data,
    retryCount: item.retryCount,
    lastFailure: item.lastFailure ?? null,
  })).sort();
}

export function deadLetterFingerprints(items: readonly DeadLetterItem[]): string[] {
  return items.map(item => canonicalize({
    action: item.action,
    failedAt: item.failedAt,
    reason: item.reason,
  })).sort();
}

export function cursorFingerprints(
  cursors: ReadonlyMap<string, ProjectSyncCursor | null> | Record<string, ProjectSyncCursor | null>,
): Record<string, string> {
  const entries = cursors instanceof Map ? [...cursors.entries()] : Object.entries(cursors);
  return Object.fromEntries(entries
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([projectId, cursor]) => [projectId, canonicalize(cursor)]));
}

export function verifyReloadCheckpoint(
  captured: ReloadCapturedWitness,
  durable: DurableReloadWitness,
): LocalReloadCheckpointProof {
  const base: LocalReloadCheckpointProof = {
    ok: false,
    ownerUserId: captured.ownerUserId,
    projectCount: countProjects(captured.projects),
    actionQueueCount: captured.actionQueue.length,
    retryQueueCount: captured.retryQueue.length,
    deadLetterCount: captured.deadLetters.length,
    cursorCount: Object.keys(captured.cursors).length,
    hasMetadata: durable.metadata,
  };
  if (durable.projects === null) return { ...base, reason: 'snapshot-missing' };
  if (durable.projects !== captured.projects) return { ...base, reason: 'snapshot-mismatch' };
  if (durable.actionQueue === null || !sameSet(durable.actionQueue, captured.actionQueue)) {
    return { ...base, reason: 'action-queue-mismatch' };
  }
  if (durable.retryQueue === null || !sameSet(durable.retryQueue, captured.retryQueue)) {
    return { ...base, reason: 'retry-queue-mismatch' };
  }
  // Dead letters are inspect-only evidence. A durable-only entry is loaded
  // after reload and must not block an otherwise safe update; every captured
  // in-memory entry still has to be present in durable storage.
  const durableDeadLetterSet = new Set(durable.deadLetters ?? []);
  if (durable.deadLetters === null
    || captured.deadLetters.some(value => !durableDeadLetterSet.has(value))) {
    return { ...base, reason: 'dead-letter-mismatch' };
  }
  if (durable.cursors === null || canonicalize(durable.cursors) !== canonicalize(captured.cursors)) {
    return { ...base, reason: 'cursor-mismatch' };
  }
  if (!durable.metadata) return { ...base, reason: 'metadata-missing' };
  return { ...base, ok: true };
}

export function isSameReloadWitness(
  captured: ReloadCapturedWitness,
  current: ReloadCapturedWitness,
): boolean {
  return captured.ownerUserId === current.ownerUserId
    && captured.ownerFence === current.ownerFence
    && captured.localChangeVersion === current.localChangeVersion
    && captured.inputEpoch === current.inputEpoch
    && captured.projects === current.projects
    && sameSet(captured.actionQueue, current.actionQueue)
    && sameSet(captured.retryQueue, current.retryQueue)
    && sameSet(captured.deadLetters, current.deadLetters)
    && canonicalize(captured.cursors) === canonicalize(current.cursors);
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function countProjects(canonical: string): number {
  try {
    const parsed = JSON.parse(canonical) as unknown;
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}
