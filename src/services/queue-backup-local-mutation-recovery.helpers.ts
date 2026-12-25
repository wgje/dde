/**
 * Pure, fail-closed coverage checks for a committed historical local-mutation
 * journal entry. A newer snapshot ordinal is never sufficient by itself: the
 * original durable action must still exist, or a strictly later active action or
 * independently verified committed-and-activated successor must carry every field
 * the historical write intent was allowed to change.
 */
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import type { Project, Task } from '../models';
import type { QueueBackupLocalMutationIntentInput, QueueBackupLocalMutationJournalEntry } from './queue-backup-local-mutation-journal';
import type { TaskWriteIntent } from './sync-rpc-client.service';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { createTaskStructureToken } from './task-record-tracking-structure-token.helpers';

export type HistoricalLocalMutationCoverage =
  | 'exact-durable-actions'
  | 'later-durable-successor';

export interface HistoricalLocalMutationDurableSuccessor {
  readonly ordinal: number;
  readonly entry: QueueBackupLocalMutationJournalEntry;
}

export interface HistoricalLocalMutationCoverageContext {
  readonly historicalOrdinal: number;
  readonly durableActions: readonly QueuedAction[];
  readonly deadLetterItems?: readonly DeadLetterItem[];
  readonly activatedSuccessors?: readonly HistoricalLocalMutationDurableSuccessor[];
}

export interface HistoricalLocalMutationCoverageResult {
  readonly covered: boolean;
  readonly reason: HistoricalLocalMutationCoverage | 'malformed-intent' | 'identity-conflict'
    | 'no-durable-evidence' | 'successor-does-not-cover';
  readonly matchedActionIds: readonly string[];
  readonly successorActionIds: readonly string[];
  readonly successorIntentIdentities: readonly string[];
}

type UnknownRecord = Record<string, unknown>;
type TaskWriteFields = readonly string[] | null;

const TASK_WRITE_FIELDS: Readonly<Record<TaskWriteIntent, TaskWriteFields>> = Object.freeze({
  task_full_upsert: null,
  task_text_update: ['title', 'content', 'updatedAt'],
  task_structure_update: ['stage', 'parentId', 'order', 'rank', 'x', 'y', 'updatedAt'],
  task_attachment_update: ['attachments', 'updatedAt'],
  task_soft_delete: ['deletedAt', 'updatedAt'],
});

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonical(value: unknown): string {
  return canonicalizePersistedValue(value);
}

function actionIdentity(action: QueuedAction): string {
  return canonical({
    id: action.id, operationId: action.operationId, type: action.type,
    entityType: action.entityType, entityId: action.entityId,
    payload: action.payload, timestamp: action.timestamp,
  });
}

function actionConflict(left: QueuedAction, right: QueuedAction): boolean {
  return (left.id === right.id || left.operationId === right.operationId)
    && actionIdentity(left) !== actionIdentity(right);
}

function taskWriteIntent(action: QueuedAction): TaskWriteIntent | null {
  if (action.entityType !== 'task') return null;
  if (action.type === 'create') return 'task_full_upsert';
  const payload = isRecord(action.payload) ? action.payload : null;
  const value = payload?.['writeIntent'];
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TASK_WRITE_FIELDS, value)
    ? value as TaskWriteIntent : null;
}

function fieldsWrittenByAction(action: QueuedAction): TaskWriteFields | 'unknown' {
  if (action.entityType !== 'task') return null;
  const intent = taskWriteIntent(action);
  return intent ? TASK_WRITE_FIELDS[intent] : 'unknown';
}

function changedFields(before: unknown, after: unknown): string[] | null {
  let fields: string[];
  if (before === null || before === undefined) {
    if (!isRecord(after)) return null;
    fields = Object.keys(after);
  } else if (after === null || after === undefined) {
    if (!isRecord(before)) return null;
    fields = Object.keys(before);
  } else {
    if (!isRecord(before) || !isRecord(after)) return null;
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    fields = [...keys].filter(key => canonical(before[key]) !== canonical(after[key]) || (key in before) !== (key in after));
  }
  return fields.length > 0 ? fields : null;
}

function effectiveChangedFields(action: QueuedAction, delta: { before: unknown; after: unknown }): string[] | null {
  const fields = changedFields(delta.before, delta.after);
  if (!fields) return null;
  const written = fieldsWrittenByAction(action);
  if (written === 'unknown') return null;
  return written === null ? fields : fields.filter(field => written.includes(field));
}

function successorEntityState(action: QueuedAction): unknown {
  if (action.type === 'delete') return null;
  if (!isRecord(action.payload)) return undefined;
  if (action.entityType === 'project') return action.payload.project;
  if (action.entityType === 'task') return action.payload.task;
  if (action.entityType === 'connection') return action.payload.connection;
  return undefined;
}

const POSITION_MUTATION_FIELDS = new Set(['x', 'y', 'updatedAt', 'structureToken']);

export function historicalTaskPositionRecoveryBaseline(originalIntentIdentity: string): string {
  return 'historical-task-position-recovery-v1:' + originalIntentIdentity;
}

function isPositionOnlyEntry(entry: QueueBackupLocalMutationJournalEntry, action: QueuedAction): boolean {
  if (entry.intent.actions.length !== 1 || entry.intent.touchedEntities.length !== 1
    || action.type !== 'update' || taskWriteIntent(action) !== 'task_structure_update') return false;
  const payload = isRecord(action.payload) ? action.payload : null;
  if (!payload || payload['structureRestore'] !== undefined || payload['structureTaskOnlyRestore'] !== undefined
    || payload['structureKeepChildren'] !== undefined) return false;
  const delta = entry.intent.touchedEntities[0];
  const before = delta.before;
  const after = delta.after;
  if (delta.entityType !== 'task' || delta.entityId !== action.entityId || !isRecord(before) || !isRecord(after)
    || before['id'] !== action.entityId || after['id'] !== action.entityId
    || before['deletedAt'] || after['deletedAt']
    || ![before['x'], before['y'], after['x'], after['y']].every(Number.isFinite)) return false;
  const fields = changedFields(before, after);
  return !!fields && fields.some(field => field === 'x' || field === 'y')
    && fields.every(field => POSITION_MUTATION_FIELDS.has(field));
}

/**
 * Extract the position patch that can be applied to a verified current project.
 * The caller must bind this read to the snapshot CAS and create a new operation.
 */
export function planHistoricalTaskPositionPatch(
  original: QueueBackupLocalMutationJournalEntry,
  project: Project,
  ownerUserId: string,
): { currentTask: Task; x: number; y: number } | null {
  const action = original.intent.actions[0];
  if (original.phase !== 'prepared' || original.intent.ownerUserId !== ownerUserId || project.deletedAt
    || !action || !isPositionOnlyEntry(original, action)
    || original.intent.projectIds.length !== 1 || original.intent.projectIds[0] !== project.id) return null;
  const payload = action.payload;
  if (!isRecord(payload) || payload['projectId'] !== project.id || payload['sourceUserId'] !== ownerUserId) return null;
  const matchingTasks = project.tasks.filter(candidate => candidate.id === action.entityId);
  const task = matchingTasks[0];
  if (matchingTasks.length !== 1 || task.deletedAt || !task.updatedAt || !Number.isFinite(Date.parse(task.updatedAt))) return null;
  const { before, after } = original.intent.touchedEntities[0] as { before: Task; after: Task };
  const postedTask = payload['task'];
  if (!isRecord(postedTask) || postedTask['id'] !== task.id
    || postedTask['x'] !== after.x || postedTask['y'] !== after.y) return null;
  // Stage, ancestry and order form one structural write in the legacy RPC.
  // When they diverge, matching coordinates alone are insufficient.
  const structureFields = ['stage', 'parentId', 'order', 'rank'] as const;
  if (structureFields.some(field => canonical(task[field]) !== canonical(before[field]))) return null;
  if (task.x !== before.x || task.y !== before.y) return null;
  return { currentTask: task, x: after.x, y: after.y };
}

/** Construct a new intent from the current projection. No historical IDs are reused. */
export function buildHistoricalTaskPositionRecovery(
  original: QueueBackupLocalMutationJournalEntry,
  project: Project,
  ownerUserId: string,
  timestamp: number,
): { project: Project; intent: QueueBackupLocalMutationIntentInput } | null {
  const patch = planHistoricalTaskPositionPatch(original, project, ownerUserId);
  const oldAction = original.intent.actions[0];
  if (!patch || oldAction.retryQueueSupersessions?.length
    || !Number.isSafeInteger(timestamp) || !Number.isFinite(new Date(timestamp).getTime())
    || timestamp <= oldAction.timestamp) return null;
  const prior = patch.currentTask;
  const baseUpdatedAt = prior.updatedAt!;
  if (timestamp <= Date.parse(baseUpdatedAt)) return null;
  const updated = { ...prior, x: patch.x, y: patch.y, updatedAt: new Date(timestamp).toISOString(),
    structureToken: createTaskStructureToken() };
  const action: QueuedAction = {
    id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'task', entityId: prior.id,
    // The queue image keeps the same CAS base even in an older client that
    // does not yet forward the explicit recoveryBaseUpdatedAt field.
    payload: { task: { ...updated, updatedAt: baseUpdatedAt }, projectId: project.id, sourceUserId: ownerUserId,
      writeIntent: 'task_structure_update', recoveryBaseUpdatedAt: baseUpdatedAt },
    timestamp, localCommittedAt: timestamp, retryCount: 0, syncState: 'pending_sync',
  };
  return {
    project: { ...project, tasks: project.tasks.map(task => task.id === prior.id ? updated : task) },
    intent: {
      ownerUserId, projectIds: [project.id], timestamp,
      operationIds: [action.operationId], actionIds: [action.id], actions: [action],
      touchedEntities: [{ entityType: 'task', entityId: prior.id, before: prior, after: updated, structuralReceiptBindings: [] }],
      structuralReceiptBindings: [], baseline: historicalTaskPositionRecoveryBaseline(original.intentIdentity),
      expectedSnapshot: { candidateId: crypto.randomUUID() },
    },
  };
}

function successorCovers(
  historical: QueueBackupLocalMutationJournalEntry,
  action: QueuedAction,
  successor: QueuedAction,
  fields: readonly string[],
  activatedEntry?: QueueBackupLocalMutationJournalEntry,
): boolean {
  if (action.entityType !== 'task' || successor.entityType !== 'task') return false;
  if (successor.entityId !== action.entityId) return false;
  // A partial action cannot settle history merely because it remains in the queue.
  // Require the exact recovery link and an independently verified activated entry.
  const positionRecovery = !!activatedEntry
    && activatedEntry.intent.baseline === historicalTaskPositionRecoveryBaseline(historical.intentIdentity)
    && isPositionOnlyEntry(historical, action) && isPositionOnlyEntry(activatedEntry, successor);
  if (taskWriteIntent(successor) !== 'task_full_upsert' && !positionRecovery) return false;
  if (!Number.isFinite(successor.timestamp) || !Number.isFinite(action.timestamp)
    || successor.timestamp <= action.timestamp) return false;
  if (actionConflict(action, successor)) return false;
  const successorPayload = isRecord(successor.payload) ? successor.payload : null;
  const oldPayload = isRecord(action.payload) ? action.payload : null;
  if (successorPayload?.['sourceUserId'] !== historical.intent.ownerUserId) return false;
  const projectId = successorPayload?.['projectId'];
  if (typeof projectId !== 'string' || !historical.intent.projectIds.includes(projectId)) return false;
  if (oldPayload?.['projectId'] !== undefined && oldPayload['projectId'] !== projectId) return false;
  const state = successorEntityState(successor);
  const oldEntity = historical.intent.touchedEntities.find(entity =>
    entity.entityType === action.entityType && entity.entityId === action.entityId)?.after;
  if (!isRecord(state) || !isRecord(oldEntity) || fields.length === 0) return false;
  if (positionRecovery && (state['deletedAt'] || state['id'] !== action.entityId)) return false;
  if (!fields.every(field => Object.prototype.hasOwnProperty.call(state, field))) return false;
  // Exact business-field handoff: metadata timestamp may advance, but every field the
  // historical task intent changed must still carry the historical after-value in the
  // matching successor. Do not infer coverage for a different later value.
  const businessFields = fields.filter(field => field !== 'updatedAt');
  if (businessFields.length === 0) return false;
  const exactFields = businessFields.every(field => canonical(state[field]) === canonical(oldEntity[field]));
  const oldTime = typeof oldEntity['updatedAt'] === 'string' ? Date.parse(oldEntity['updatedAt']) : Number.NaN;
  const successorVersion = positionRecovery
    ? activatedEntry?.intent.touchedEntities[0].after : state;
  const newTime = isRecord(successorVersion) && typeof successorVersion['updatedAt'] === 'string'
    ? Date.parse(successorVersion['updatedAt']) : Number.NaN;
  if (Number.isFinite(oldTime) && Number.isFinite(newTime) && newTime < oldTime) return false;
  return exactFields;
}

function validSuccessorActions(
  historical: QueueBackupLocalMutationJournalEntry,
  historicalOrdinal: number,
  successors: readonly HistoricalLocalMutationDurableSuccessor[],
): { action: QueuedAction; entry: QueueBackupLocalMutationJournalEntry }[] {
  return successors.flatMap(successor => {
    if (successor.ordinal <= historicalOrdinal || successor.entry.phase !== 'activated'
      || successor.entry.proof === null || successor.entry.intentIdentity === historical.intentIdentity
      || successor.entry.intent.ownerUserId !== historical.intent.ownerUserId) return [];
    return successor.entry.intent.actions.map(action => ({
      action, entry: successor.entry,
    }));
  });
}

export function classifyHistoricalLocalMutationCoverage(
  entry: QueueBackupLocalMutationJournalEntry,
  context: HistoricalLocalMutationCoverageContext,
): HistoricalLocalMutationCoverageResult {
  const deadLetterActions = (context.deadLetterItems ?? []).map(item => item.action)
    .filter((action): action is QueuedAction => isRecord(action));
  const snapshotSuccessors = validSuccessorActions(entry, context.historicalOrdinal, context.activatedSuccessors ?? []);
  const durable = [...context.durableActions, ...deadLetterActions, ...snapshotSuccessors.map(item => item.action)];
  if (!Array.isArray(entry.intent.actions) || entry.intent.actions.length === 0) {
    return { covered: false, reason: 'malformed-intent', matchedActionIds: [], successorActionIds: [],
      successorIntentIdentities: [] };
  }
  for (const expected of entry.intent.actions) {
    if (durable.some(candidate => actionConflict(expected, candidate))) {
      return { covered: false, reason: 'identity-conflict', matchedActionIds: [], successorActionIds: [],
        successorIntentIdentities: [] };
    }
  }
  const matchedActionIds: string[] = [];
  const unresolved: QueuedAction[] = [];
  for (const expected of entry.intent.actions) {
    const exact = durable.find(candidate => actionIdentity(candidate) === actionIdentity(expected));
    if (exact) matchedActionIds.push(exact.id);
    else unresolved.push(expected);
  }
  if (unresolved.length === 0) {
    return { covered: true, reason: 'exact-durable-actions', matchedActionIds, successorActionIds: [],
      successorIntentIdentities: [] };
  }
  const successorActionIds = new Set<string>();
  const successorIntentIdentities = new Set<string>();
  for (const expected of unresolved) {
    const delta = entry.intent.touchedEntities.find(entity =>
      entity.entityType === expected.entityType && entity.entityId === expected.entityId);
    const fields = delta ? effectiveChangedFields(expected, delta) : null;
    if (!delta || !fields || fields.length === 0) {
      return { covered: false, reason: 'successor-does-not-cover', matchedActionIds,
        successorActionIds: [...successorActionIds], successorIntentIdentities: [...successorIntentIdentities] };
    }
    const activeSuccessor = context.durableActions.find(candidate => !matchedActionIds.includes(candidate.id)
      && successorCovers(entry, expected, candidate, fields));
    if (activeSuccessor) {
      successorActionIds.add(activeSuccessor.id);
      continue;
    }
    const journalSuccessor = snapshotSuccessors.find(item => !matchedActionIds.includes(item.action.id)
      && successorCovers(entry, expected, item.action, fields, item.entry));
    if (journalSuccessor) {
      successorActionIds.add(journalSuccessor.action.id);
      successorIntentIdentities.add(journalSuccessor.entry.intentIdentity);
      continue;
    }
    return { covered: false, reason: context.durableActions.length === 0 && snapshotSuccessors.length === 0
      ? 'no-durable-evidence' : 'successor-does-not-cover', matchedActionIds,
      successorActionIds: [...successorActionIds], successorIntentIdentities: [...successorIntentIdentities] };
  }
  return { covered: true, reason: 'later-durable-successor', matchedActionIds,
    successorActionIds: [...successorActionIds], successorIntentIdentities: [...successorIntentIdentities] };
}
export function formatHistoricalLocalMutationCoverageReason(
  result: HistoricalLocalMutationCoverageResult,
): string | null {
  if (!result.covered) return null;
  const ids = (values: readonly string[]) => [...values].sort().join(',');
  if (result.reason === 'exact-durable-actions') {
    return `historical-committed-intent-covered-by-exact-durable-actions:actions=${ids(result.matchedActionIds)}`;
  }
  return `historical-committed-intent-covered-by-later-durable-successor:actions=${ids(result.successorActionIds)}`
    + `;intents=${ids(result.successorIntentIdentities)}`;
}
