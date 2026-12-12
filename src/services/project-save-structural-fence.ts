/**
 * 结构操作栅栏（tree mirror fence）。
 *
 * 同一 owner/project 存在 pending 或 in-flight 的 keep-children / restore 结构计划时，
 * 普通 project mirror 不得写入该计划的精确成员 task 与 manifest connection：
 * 通用 sync_upsert_task / sync_delete_tasks 会改写原子结构 RPC 依赖的 preimage，
 * 触发 `structure preimage drift` 并让结构事务永久失败。
 *
 * 未命中栅栏的实体照常同步；被拦下的实体必须作为未完成结果上报，
 * 由 ActionQueue/RetryQueue 在结构操作结算后回放，不能静默成功。
 */
import {
  isStructuralTaskPayload,
  type ProjectSaveWritePlan,
  type QueuedAction,
  type TaskDeletePayload,
  type TaskPayload,
} from './action-queue.types';

/**
 * Sentinel id used when a structural action in scope cannot be fully enumerated
 * (malformed plan, missing project evidence, or no entity evidence). Every task /
 * connection in the project is then treated as fenced (fail closed).
 */
export const STRUCTURAL_FENCE_UNKNOWN_ID = '__structural-fence-unknown__';

export interface StructuralFenceFootprint {
  taskIds: Set<string>;
  connectionIds: Set<string>;
  /**
   * True when a project-scoped structural action carries no trustworthy owner
   * evidence (missing / blank sourceUserId). Ownership is never fabricated from
   * the current scope: only the ids actually evidenced by the action are fenced.
   */
  hasUnresolvedOwner?: boolean;
}

export interface StructuralFenceScope {
  userId: string;
  projectId: string;
}

export interface StructuralFenceApplication<TPlan> {
  plan: TPlan;
  blockedTaskIds: string[];
  blockedConnectionIds: string[];
}

interface FenceableProjectSavePlan {
  taskUpsertIds: string[];
  taskDeleteIds: string[];
  connectionUpsertIds: string[];
  connectionDeleteIds: string[];
}

type StructuralPlanPayload = Partial<TaskPayload & TaskDeletePayload>;

export interface StructuralProjectScopes {
  /** Valid, non-empty project identities declared by the envelope and each plan. */
  scopes: string[];
  /** True when the valid identities disagree (every observed scope must be fenced). */
  contradictory: boolean;
}

/**
 * Project identities declared by a structural action. Invalid or blank identities
 * provide no evidence; contradictory valid identities cover every observed scope.
 */
export function readStructuralProjectScopes(payload: unknown): StructuralProjectScopes | null {
  if (!isRecord(payload) || !isStructuralTaskPayload(payload)) return null;
  const scopes = new Set<string>();
  addProjectScope(scopes, payload['projectId']);
  addPlanProjectScope(scopes, payload['structureKeepChildren']);
  addPlanProjectScope(scopes, payload['structureRestore']);
  const list = Array.from(scopes);
  return { scopes: list, contradictory: list.length > 1 };
}

function addPlanProjectScope(scopes: Set<string>, plan: unknown): void {
  if (isRecord(plan)) addProjectScope(scopes, plan['projectId']);
}

function addProjectScope(scopes: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (trimmed.length > 0) scopes.add(trimmed);
}

export function createStructuralFenceFootprint(): StructuralFenceFootprint {
  return { taskIds: new Set(), connectionIds: new Set(), hasUnresolvedOwner: false };
}

/** Collect exact owner/project structural-plan members and manifest connections. */
export function collectStructuralFenceFootprint(
  actions: readonly QueuedAction[],
  scope: StructuralFenceScope,
): StructuralFenceFootprint {
  const fence = createStructuralFenceFootprint();
  for (const action of actions) {
    const scoped = readScopedStructuralAction(action, scope);
    if (!scoped) continue;
    const actionFence = createStructuralFenceFootprint();
    if (scoped.unresolvedOwner) actionFence.hasUnresolvedOwner = true;
    // The action entityId is the minimal root-task evidence and survives payload damage.
    addTaskId(actionFence, action.entityId);
    if (scoped.malformed) {
      addUnknownStructuralCoverage(actionFence);
    } else {
      addKeepChildrenFootprint(actionFence, scoped.payload.structureKeepChildren);
      addRestoreFootprint(actionFence, scoped.payload.structureRestore);
      addTaskId(actionFence, scoped.payload.structureTaskOnlyRestore?.deletedTaskId);
      if (!hasStructuralFenceIds(actionFence)) addUnknownStructuralCoverage(actionFence);
    }
    mergeStructuralFenceFootprint(fence, actionFence);
  }
  return fence;
}
interface ScopedStructuralAction {
  payload: StructuralPlanPayload;
  unresolvedOwner: boolean;
  malformed: boolean;
}

function readScopedStructuralAction(
  action: QueuedAction,
  scope: StructuralFenceScope,
): ScopedStructuralAction | null {
  if (action.entityType !== 'task') return null;
  const payload = action.payload as unknown;
  if (!isRecord(payload) || !isStructuralTaskPayload(payload)) return null;

  const scopes = readStructuralProjectScopes(payload);
  // Positively unrelated only when every observed scope is another project.
  if (scopes && scopes.scopes.length > 0 && !scopes.scopes.includes(scope.projectId)) return null;

  const owner = typeof payload['sourceUserId'] === 'string'
    ? payload['sourceUserId'].trim()
    : '';
  if (owner.length > 0 && owner !== scope.userId) return null; // verified other owner

  return {
    payload: payload as StructuralPlanPayload,
    unresolvedOwner: owner.length === 0,
    // No provable scope at all cannot be attributed: fail closed for every scope.
    malformed: !scopes || scopes.scopes.length === 0 || !isParseableStructure(payload),
  };
}

function isParseableStructure(payload: Record<string, unknown>): boolean {
  const keepChildren = payload['structureKeepChildren'];
  if (keepChildren !== undefined && !isParseablePlan(keepChildren, 'keep-children')) return false;
  const restore = payload['structureRestore'];
  if (restore !== undefined && !isParseablePlan(restore, 'keep-children-restore')) return false;
  const taskOnlyRestore = payload['structureTaskOnlyRestore'];
  if (taskOnlyRestore !== undefined && !isParseableTaskOnlyRestore(taskOnlyRestore)) return false;
  return true;
}

function isParseablePlan(plan: unknown, kind: 'keep-children' | 'keep-children-restore'): boolean {
  if (!isRecord(plan)) return false;
  if (plan['version'] !== 1 || plan['kind'] !== kind) return false;
  if (!isNonEmptyString(plan['projectId']) || !isNonEmptyString(plan['deletedTaskId'])) return false;
  if (kind === 'keep-children-restore' && !isNonEmptyString(plan['operationId'])) return false;
  if (!isTaskMemberArray(plan['members'])) return false;
  if (!isIdArray(plan['connectionIds'])) return false;
  if (kind === 'keep-children-restore') {
    const connections = plan['connections'];
    if (connections !== undefined && !isConnectionRefArray(connections)) return false;
    const revisions = plan['localStructureRevisions'];
    if (revisions !== undefined && !isStringRecord(revisions)) return false;
  }
  return true;
}

function isParseableTaskOnlyRestore(value: unknown): boolean {
  return isRecord(value)
    && isNonEmptyString(value['operationId'])
    && isNonEmptyString(value['deletedTaskId'])
    && isNonEmptyString(value['expectedDeletedAt']);
}

function isTaskMemberArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0
    && value.every(member => isRecord(member)
      && isNonEmptyString(member['taskId'])
      && isPlanValues(member['pre'])
      && isPlanValues(member['post']));
}

function isIdArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isConnectionRefArray(value: unknown): boolean {
  return Array.isArray(value)
    && value.every(connection => isRecord(connection)
      && isNonEmptyString(connection['id'])
      && isNullableTimestamp(connection['deletedAt']));
}

function isStringRecord(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(isNonEmptyString);
}

function addKeepChildrenFootprint(
  fence: StructuralFenceFootprint,
  plan: TaskDeletePayload['structureKeepChildren'],
): void {
  if (!isRecord(plan)) return;
  addTaskId(fence, plan['deletedTaskId']);
  for (const member of arrayOrEmpty(plan['members'])) {
    if (isRecord(member)) addTaskId(fence, member['taskId']);
  }
  for (const connectionId of arrayOrEmpty(plan['connectionIds'])) addConnectionId(fence, connectionId);
}

function addRestoreFootprint(
  fence: StructuralFenceFootprint,
  plan: TaskPayload['structureRestore'],
): void {
  if (!isRecord(plan)) return;
  addTaskId(fence, plan['deletedTaskId']);
  for (const member of arrayOrEmpty(plan['members'])) {
    if (isRecord(member)) addTaskId(fence, member['taskId']);
  }
  for (const connectionId of arrayOrEmpty(plan['connectionIds'])) addConnectionId(fence, connectionId);
  for (const connection of arrayOrEmpty(plan['connections'])) {
    if (isRecord(connection)) addConnectionId(fence, connection['id']);
  }
}
export function hasStructuralFence(
  fence: StructuralFenceFootprint | null | undefined,
): fence is StructuralFenceFootprint {
  return !!fence
    && (fence.taskIds.size > 0 || fence.connectionIds.size > 0 || fence.hasUnresolvedOwner === true);
}

export function hasStructuralFenceIds(
  fence: StructuralFenceFootprint | null | undefined,
): boolean {
  return !!fence && (fence.taskIds.size > 0 || fence.connectionIds.size > 0);
}

export function hasUnknownStructuralCoverage(
  fence: StructuralFenceFootprint | null | undefined,
): boolean {
  return !!fence
    && (fence.taskIds.has(STRUCTURAL_FENCE_UNKNOWN_ID)
      || fence.connectionIds.has(STRUCTURAL_FENCE_UNKNOWN_ID));
}

export function isTaskFenced(
  fence: StructuralFenceFootprint | null | undefined,
  taskId: string,
): boolean {
  return !!fence
    && (fence.taskIds.has(STRUCTURAL_FENCE_UNKNOWN_ID)
      || fence.taskIds.has(normalizeId(taskId)));
}

export function isConnectionFenced(
  fence: StructuralFenceFootprint | null | undefined,
  connectionId: string,
): boolean {
  return !!fence
    && (fence.connectionIds.has(STRUCTURAL_FENCE_UNKNOWN_ID)
      || fence.connectionIds.has(normalizeId(connectionId)));
}

export function applyStructuralFenceToWritePlan(
  writePlan: ProjectSaveWritePlan,
  fence: StructuralFenceFootprint | null | undefined,
): StructuralFenceApplication<ProjectSaveWritePlan> {
  const applied = applyStructuralFenceToPlanArrays(writePlan, fence);
  if (applied.plan === writePlan) return applied;
  return {
    plan: { ...applied.plan, taskWriteIntents: omitFencedTaskIntents(writePlan.taskWriteIntents, fence) },
    blockedTaskIds: applied.blockedTaskIds,
    blockedConnectionIds: applied.blockedConnectionIds,
  };
}

export function applyStructuralFenceToSavePlan<TPlan extends FenceableProjectSavePlan>(
  savePlan: TPlan,
  fence: StructuralFenceFootprint | null | undefined,
): StructuralFenceApplication<TPlan> {
  return applyStructuralFenceToPlanArrays(savePlan, fence);
}

function applyStructuralFenceToPlanArrays<TPlan extends FenceableProjectSavePlan>(
  plan: TPlan,
  fence: StructuralFenceFootprint | null | undefined,
): StructuralFenceApplication<TPlan> {
  if (!hasStructuralFence(fence)) {
    return { plan, blockedTaskIds: [], blockedConnectionIds: [] };
  }

  const taskUpserts = partitionIds(plan.taskUpsertIds, id => isTaskFenced(fence, id));
  const taskDeletes = partitionIds(plan.taskDeleteIds, id => isTaskFenced(fence, id));
  const connectionUpserts = partitionIds(plan.connectionUpsertIds, id => isConnectionFenced(fence, id));
  const connectionDeletes = partitionIds(plan.connectionDeleteIds, id => isConnectionFenced(fence, id));

  return {
    plan: {
      ...plan,
      taskUpsertIds: taskUpserts.kept,
      taskDeleteIds: taskDeletes.kept,
      connectionUpsertIds: connectionUpserts.kept,
      connectionDeleteIds: connectionDeletes.kept,
    },
    blockedTaskIds: unique([...taskUpserts.blocked, ...taskDeletes.blocked]),
    blockedConnectionIds: unique([...connectionUpserts.blocked, ...connectionDeletes.blocked]),
  };
}

function partitionIds(ids: string[], isBlocked: (id: string) => boolean): { kept: string[]; blocked: string[] } {
  const kept: string[] = [];
  const blocked: string[] = [];
  for (const id of ids) (isBlocked(id) ? blocked : kept).push(id);
  return { kept, blocked };
}

function omitFencedTaskIntents(
  taskWriteIntents: ProjectSaveWritePlan['taskWriteIntents'],
  fence: StructuralFenceFootprint | null | undefined,
): ProjectSaveWritePlan['taskWriteIntents'] {
  const entries = Object.entries(taskWriteIntents)
    .filter(([taskId]) => !isTaskFenced(fence, taskId));
  return Object.fromEntries(entries) as ProjectSaveWritePlan['taskWriteIntents'];
}

function mergeStructuralFenceFootprint(
  target: StructuralFenceFootprint,
  source: StructuralFenceFootprint,
): void {
  for (const taskId of source.taskIds) target.taskIds.add(taskId);
  for (const connectionId of source.connectionIds) target.connectionIds.add(connectionId);
  if (source.hasUnresolvedOwner) target.hasUnresolvedOwner = true;
}

function addUnknownStructuralCoverage(fence: StructuralFenceFootprint): void {
  fence.taskIds.add(STRUCTURAL_FENCE_UNKNOWN_ID);
  fence.connectionIds.add(STRUCTURAL_FENCE_UNKNOWN_ID);
}

function addTaskId(fence: StructuralFenceFootprint, taskId: unknown): void {
  if (isNonEmptyString(taskId)) fence.taskIds.add(normalizeId(taskId));
}

function addConnectionId(fence: StructuralFenceFootprint, connectionId: unknown): void {
  if (isNonEmptyString(connectionId)) fence.connectionIds.add(normalizeId(connectionId));
}

function arrayOrEmpty(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPlanValues(value: unknown): boolean {
  return isRecord(value)
    && isNullableString(value['parentId'])
    && isNullableInteger(value['stage'])
    && isFiniteNumber(value['order'])
    && isFiniteNumber(value['rank'])
    && isFiniteNumber(value['x'])
    && isFiniteNumber(value['y'])
    && isNullableString(value['shortId'])
    && isNullableTimestamp(value['deletedAt'])
    && (value['parkingMeta'] === null || isRecord(value['parkingMeta']));
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isNullableInteger(value: unknown): boolean {
  return value === null || Number.isInteger(value);
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableTimestamp(value: unknown): boolean {
  return value === null || isNonEmptyString(value);
}

function normalizeId(id: string): string {
  return id.toLowerCase();
}

function unique(ids: string[]): string[] {
  return Array.from(new Set(ids));
}