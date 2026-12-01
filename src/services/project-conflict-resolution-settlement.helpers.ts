import { projectArchiveJsonValue, projectArchiveUndefinedPaths, restoreProjectArchiveUndefined } from './project-conflict-archive-json.helpers';
import type { DeadLetterItem, ProjectPayload } from './action-queue.types';
import { buildActionQueuePayloadSignature, canonicalizePersistedValue, isPersistedQueuedAction } from './action-queue-identity.helpers';
import { createProjectConflictRecordFingerprint, type ConflictRecord } from './conflict-storage.helpers';

export interface ProjectConflictResolutionSettlementInput {
  ownerUserId: string;
  projectId: string;
  actionId: string;
  operationId: string;
  payloadDigest: string;
  conflictFingerprint: string;
  conflictRecord?: ConflictRecord;
  conflictRecordUndefinedPaths?: string[][];
}
export interface ProjectConflictResolutionEvidence extends ProjectConflictResolutionSettlementInput {
  conflictRecord: ConflictRecord;
}
export interface ProjectConflictResolutionArchive {
  archiveId: string;
  ownerUserId: string;
  identityKey: string;
  actionDigest: string;
  itemDigest: string;
  resolutionEvidenceDigest: string;
  decision: 'superseded-by-user-conflict-resolution';
  archivedAt: string;
  item: DeadLetterItem;
  resolutionEvidence: ProjectConflictResolutionEvidence;
  sourceCopies?: DeadLetterItem[];
  sourceCopiesDigest?: string;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function timestamp(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
function material(item: DeadLetterItem): unknown {
  const action = item.action;
  return projectArchiveJsonValue({ id: action.id, operationId: action.operationId, type: action.type,
    entityType: action.entityType, entityId: action.entityId, payload: action.payload });
}
function identity(owner: string, item: DeadLetterItem): string {
  return canonicalizePersistedValue({ owner, projectId: item.action.entityId, operationId: item.action.operationId });
}
export function projectConflictResolutionEvidence(
  input: ProjectConflictResolutionSettlementInput,
): ProjectConflictResolutionEvidence | null {
  const conflict = input.conflictRecord;
  if (!conflict || !input.ownerUserId || !input.actionId || !input.operationId || !input.payloadDigest
    || conflict.ownerUserId !== input.ownerUserId || conflict.projectId !== input.projectId
    || conflict.localProject?.id !== input.projectId || !timestamp(conflict.conflictedAt)
    || (input.conflictRecordUndefinedPaths === undefined
      && createProjectConflictRecordFingerprint(conflict) !== input.conflictFingerprint)) return null;
  const original = input.conflictRecordUndefinedPaths === undefined ? conflict
    : restoreProjectArchiveUndefined(conflict, input.conflictRecordUndefinedPaths);
  if (createProjectConflictRecordFingerprint(original) !== input.conflictFingerprint) return null;
  const conflictRecord = projectArchiveJsonValue(original);
  const paths = projectArchiveUndefinedPaths(original);
  return { ownerUserId: input.ownerUserId, projectId: input.projectId,
    actionId: input.actionId, operationId: input.operationId, payloadDigest: input.payloadDigest,
    conflictFingerprint: input.conflictFingerprint, conflictRecord,
    ...(paths.length ? { conflictRecordUndefinedPaths: paths } : {}) };
}
function uniqueIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0)
    && new Set(value).size === value.length;
}
/** The completed full-project choice supersedes only masks represented in its original graph.
 * Connection removals have no captured deletion evidence and remain independently recoverable.
 */
function capturedWritePlan(payload: ProjectPayload): boolean {
  const plan = payload.writePlan;
  if (plan === undefined) return true;
  if (!record(plan) || Object.keys(plan).some(key => !['taskUpsertIds', 'taskDeleteIds',
    'connectionUpsertIds', 'connectionDeleteIds', 'taskWriteIntents'].includes(key))
    || ![plan.taskUpsertIds, plan.taskDeleteIds, plan.connectionUpsertIds, plan.connectionDeleteIds].every(uniqueIds)
    || !record(plan.taskWriteIntents) || plan.connectionDeleteIds.length !== 0) return false;
  const tasks = new Map(payload.project.tasks.map(task => [task.id, task]));
  const connections = new Set(payload.project.connections.map(connection => connection.id));
  if (tasks.size !== payload.project.tasks.length || connections.size !== payload.project.connections.length
    || canonicalizePersistedValue([...plan.taskDeleteIds].sort())
      !== canonicalizePersistedValue([...(payload.taskIdsToDelete ?? [])].sort())
    || canonicalizePersistedValue(Object.keys(plan.taskWriteIntents).sort())
      !== canonicalizePersistedValue([...plan.taskUpsertIds].sort())) return false;
  for (const id of plan.taskUpsertIds) {
    const task = tasks.get(id); const intent = plan.taskWriteIntents[id];
    if (!task || plan.taskDeleteIds.includes(id)
      || !['task_full_upsert', 'task_text_update', 'task_structure_update',
        'task_soft_delete', 'task_attachment_update'].includes(intent)
      || (intent === 'task_soft_delete' && !timestamp(task.deletedAt))) return false;
  }
  return plan.connectionUpsertIds.every(id => connections.has(id));
}
/** Historical project writes only: exact original graph and delete intent prove supersession. */
export function isResolvedProjectConflictSource(
  item: DeadLetterItem, evidence: ProjectConflictResolutionEvidence,
): boolean {
  if (!record(item) || !isPersistedQueuedAction(item.action) || !timestamp(item.failedAt)) return false;
  const action = item.action;
  const payload = action.payload as ProjectPayload;
  const conflict = evidence.conflictRecord;
  const cutoff = Date.parse(conflict.conflictedAt);
  if (action.entityType !== 'project' || !['create', 'update'].includes(action.type)
    || action.entityId !== evidence.projectId || payload.sourceUserId !== evidence.ownerUserId
    || action.id === evidence.actionId || action.operationId === evidence.operationId
    || action.localHandoff || payload.conflictHandoff || !capturedWritePlan(payload)
    || !Number.isFinite(action.localCommittedAt ?? action.timestamp)
    || action.timestamp > cutoff || (action.localCommittedAt ?? action.timestamp) > cutoff
    || Object.keys(payload).some(key => !['project', 'sourceUserId', 'taskIdsToDelete',
      'taskDeleteBaseUpdatedAtMap', 'writePlan', 'conflictHandoff'].includes(key))) return false;
  return buildActionQueuePayloadSignature(projectArchiveJsonValue({ project: payload.project,
    taskIdsToDelete: [...(payload.taskIdsToDelete ?? [])].sort(),
    taskDeleteBaseUpdatedAtMap: payload.taskDeleteBaseUpdatedAtMap ?? {},
  })) === buildActionQueuePayloadSignature(projectArchiveJsonValue({ project: conflict.localProject,
    taskIdsToDelete: [...(conflict.pendingTaskDeleteIds ?? [])].sort(),
    taskDeleteBaseUpdatedAtMap: conflict.pendingTaskDeleteBaseUpdatedAtMap ?? {},
  }));
}
/** Prove all durable/runtime/mirror copies together before removing any shared identity. */
export function selectProjectConflictResolutionSources(
  items: DeadLetterItem[], evidence: ProjectConflictResolutionEvidence,
): { sources: { item: DeadLetterItem; copies: DeadLetterItem[] }[]; retainedActionIds: string[] } {
  const groups: DeadLetterItem[][] = [];
  const aliases = (item: DeadLetterItem): string[] => [
    `action:${item.action.id}`, `operation:${item.action.operationId.trim()}`,
  ];
  for (const item of items) {
    const keys = new Set(aliases(item));
    const matches = groups.filter(group => group.some(copy => aliases(copy).some(key => keys.has(key))));
    if (!matches.length) groups.push([item]);
    else {
      matches[0].push(item);
      for (const extra of matches.slice(1)) {
        matches[0].push(...extra); groups.splice(groups.indexOf(extra), 1);
      }
    }
  }
  const sources: { item: DeadLetterItem; copies: DeadLetterItem[] }[] = [];
  const retainedActionIds = new Set<string>();
  for (const group of groups) {
    const targets = group.filter(item => item.action.entityType === 'project' && item.action.entityId === evidence.projectId);
    if (!targets.length) continue;
    const signature = canonicalizePersistedValue(material(group[0]));
    if (group.some(item => !isResolvedProjectConflictSource(item, evidence)
      || canonicalizePersistedValue(material(item)) !== signature)) {
      for (const item of targets) retainedActionIds.add(item.action.id);
      continue;
    }
    const copies = [...group].sort((left, right) => Date.parse(left.failedAt) - Date.parse(right.failedAt)
      || left.action.retryCount - right.action.retryCount
      || canonicalizePersistedValue(left).localeCompare(canonicalizePersistedValue(right)));
    sources.push({ item: copies[copies.length - 1], copies });
  }
  return { sources, retainedActionIds: [...retainedActionIds] };
}
async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizePersistedValue(projectArchiveJsonValue(value)));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
export async function createProjectConflictResolutionArchive(
  item: DeadLetterItem, evidence: ProjectConflictResolutionEvidence, copies: DeadLetterItem[] = [],
): Promise<ProjectConflictResolutionArchive> {
  if (!isResolvedProjectConflictSource(item, evidence)) throw new Error('Unproven project resolution source');
  if (copies.some(copy => !isResolvedProjectConflictSource(copy, evidence)
    || canonicalizePersistedValue(material(copy)) !== canonicalizePersistedValue(material(item)))) {
    throw new Error('Unproven project resolution source copies');
  }
  const snapshot = projectArchiveJsonValue(item);
  const proof = projectArchiveJsonValue(evidence);
  const sourceCopies = copies.length > 1 ? projectArchiveJsonValue(copies) : undefined;
  return { archiveId: crypto.randomUUID(), ownerUserId: evidence.ownerUserId,
    identityKey: identity(evidence.ownerUserId, snapshot), decision: 'superseded-by-user-conflict-resolution',
    archivedAt: new Date().toISOString(), item: snapshot, resolutionEvidence: proof,
    actionDigest: await digest(material(snapshot)), itemDigest: await digest(snapshot),
    resolutionEvidenceDigest: await digest(proof),
    ...(sourceCopies ? { sourceCopies, sourceCopiesDigest: await digest(sourceCopies) } : {}) };
}
export function assertProjectConflictResolutionArchives(
  value: unknown, ownerUserId: string,
): asserts value is ProjectConflictResolutionArchive[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error('Invalid project resolution archive list');
  const identities = new Set<string>(); const ids = new Set<string>();
  for (const candidate of value) {
    if (!record(candidate) || !record(candidate['resolutionEvidence'])) throw new Error('Invalid project resolution archive');
    const entry = candidate as unknown as ProjectConflictResolutionArchive;
    const evidence = projectConflictResolutionEvidence(entry.resolutionEvidence);
    if (!evidence || entry.ownerUserId !== ownerUserId || evidence.ownerUserId !== ownerUserId
      || entry.decision !== 'superseded-by-user-conflict-resolution' || !timestamp(entry.archivedAt)
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(entry.archiveId)
      || !isResolvedProjectConflictSource(entry.item, evidence) || entry.identityKey !== identity(ownerUserId, entry.item)
      || ![entry.actionDigest, entry.itemDigest, entry.resolutionEvidenceDigest].every(hash => /^sha256:[a-f0-9]{64}$/.test(hash))
      || identities.has(entry.identityKey) || ids.has(entry.archiveId)) throw new Error('Invalid project resolution archive identity');
    if (entry.sourceCopies !== undefined && (!Array.isArray(entry.sourceCopies) || entry.sourceCopies.length < 2
      || !/^sha256:[a-f0-9]{64}$/.test(entry.sourceCopiesDigest ?? '')
      || entry.sourceCopies.some(copy => !isResolvedProjectConflictSource(copy, evidence)
        || canonicalizePersistedValue(material(copy)) !== canonicalizePersistedValue(material(entry.item))))) {
      throw new Error('Invalid project resolution archive source copies');
    }
    if (entry.sourceCopies === undefined && entry.sourceCopiesDigest !== undefined) throw new Error('Missing project archive source copies');
    identities.add(entry.identityKey); ids.add(entry.archiveId);
  }
}
export async function verifyProjectConflictResolutionArchive(entry: ProjectConflictResolutionArchive): Promise<void> {
  if (entry.actionDigest !== await digest(material(entry.item)) || entry.itemDigest !== await digest(entry.item)
    || entry.resolutionEvidenceDigest !== await digest(entry.resolutionEvidence)
    || (entry.sourceCopies !== undefined && entry.sourceCopiesDigest !== await digest(entry.sourceCopies))) {
    throw new Error('Invalid project resolution archive digest');
  }
}
export function mergeProjectConflictResolutionArchives(
  current: ProjectConflictResolutionArchive[] = [], incoming: ProjectConflictResolutionArchive[] = [],
): ProjectConflictResolutionArchive[] {
  const entries = [...current];
  for (const candidate of incoming) {
    const collisions = entries.filter(entry => entry.archiveId === candidate.archiveId || entry.identityKey === candidate.identityKey);
    if (collisions.length) {
      if (collisions.length !== 1 || canonicalizePersistedValue(collisions[0]) !== canonicalizePersistedValue(candidate)) {
        throw new Error('Project resolution archive restore identity conflict');
      }
    } else entries.push(candidate);
  }
  return entries;
}
