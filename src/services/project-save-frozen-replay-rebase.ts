/**
 * 已结算结构操作后的 frozen mirror 重放重建。
 *
 * project action 的 payload 是入队时的完整本地快照；若期间 keep-children/restore
 * 已结算，这份快照里的 tombstone / parent / connection 状态就是过期的。
 * 直接用旧快照重放会把已恢复的任务重新 tombstone，或重复连接变更。
 *
 * 这里以 structureRevision（服务端结构修订）、deletedAt、结构字段与完整业务字段为准，
 * 把过期实体替换为当前权威本地实体（保留最新正文与 Dock/恢复字段），并重建写集；
 * 原队列 action 不被修改，作为原始证据保留。
 *
 * 数据安全边界：
 * - 删除基线保持入队时的值。用当前权威 updatedAt 覆盖会把旧删除授权扩展到
 *   入队之后发生的远端变更（sync_delete_tasks 以 base 做 CAS）。
 * - 只按 payload 已排的写集改判方向；权威出现 tombstone 时丢弃过期 upsert，
 *   不能凭空补一条本 action 从未排过的 delete。
 * - 只有当前 store 行可证明不旧于冻结行（structureRevision 单调；修订相同且结构一致时
 *   由 updatedAt 决定正文/Dock 变更）才作为权威；更旧/同代/无法比较时保留冻结行。
 * - 本地缺失 ≠ 已删除：缺失行保留冻结数据；无时间证据的连接不得写出（调用方整体延后），
 *   只有显式墓碑才丢弃 upsert。
 * - id 查找大小写不敏感，但不改写已持久化的 id 文本。
 */
import type { Connection, Project, Task } from '../models';
import type { ProjectPayload, ProjectSaveWritePlan } from './action-queue.types';

export interface FrozenMirrorRebaseInput {
  payload: ProjectPayload;
  /** 当前权威本地状态（TaskStore/ConnectionStore 实时投影）。 */
  authoritative: Project;
}

export interface FrozenMirrorRebaseResult {
  payload: ProjectPayload;
  rebasedTaskIds: string[];
  rebasedConnectionIds: string[];
  /** 缺失且无时间证据的连接：服务端无法识别陈旧写，调用方必须整体延后。 */
  unprovenConnectionIds: string[];
  /** 稳定描述本次重建；用于派生幂等 operation id。 */
  rebaseKey: string;
}

interface EntityRebaseState<T> {
  upserts: Set<string>;
  deletes: Set<string>;
  /** 权威已证明不存在或已 tombstone、且本 action 未排删除的实体：不得再出现在快照里。 */
  dropped: Set<string>;
  /** 缺失行且无法证明服务端会拒绝陈旧写：调用方必须整体延后。 */
  unproven: Set<string>;
  rebasedIds: Set<string>;
  replacements: Map<string, T>;
}

interface RebaseContext {
  /** 规范化 id -> 持久化时的 id 文本；大小写不敏感查找但不改写既有文本。 */
  idText: Map<string, string>;
  /** 规范化 id -> 入队时的删除基线；只读，绝不按当前权威重写。 */
  taskDeleteBaseUpdatedAtMap: Map<string, string | null | undefined>;
}

export function rebaseFrozenProjectMirror(input: FrozenMirrorRebaseInput): FrozenMirrorRebaseResult {
  const { payload, authoritative } = input;
  const plan = resolvePlan(payload);
  const context: RebaseContext = {
    idText: collectIdText(payload, plan),
    taskDeleteBaseUpdatedAtMap: normalizeBaseMap(payload.taskDeleteBaseUpdatedAtMap),
  };
  const authoritativeTasks = indexById(authoritative.tasks);
  const authoritativeConnections = indexById(authoritative.connections);
  const taskState = rebaseTasks(payload, authoritativeTasks, plan);
  const connectionState = rebaseConnections(payload, authoritativeConnections, plan);
  const unprovenConnectionIds = [...connectionState.unproven];
  if (taskState.rebasedIds.size === 0 && connectionState.rebasedIds.size === 0) {
    return { payload, rebasedTaskIds: [], rebasedConnectionIds: [], unprovenConnectionIds, rebaseKey: '' };
  }

  const tasks = mergeEntities(payload.project.tasks, authoritativeTasks, taskState);
  const connections = mergeEntities(payload.project.connections, authoritativeConnections, connectionState);
  const writePlan = buildRebasedPlan(plan, taskState, connectionState, context.idText);

  return {
    payload: {
      ...payload,
      project: { ...payload.project, tasks, connections },
      writePlan,
      taskIdsToDelete: [...writePlan.taskDeleteIds],
      // 删除基线只复制入队值；用当前权威 updatedAt 覆盖等于放宽旧删除的 CAS 授权。
      taskDeleteBaseUpdatedAtMap: { ...(payload.taskDeleteBaseUpdatedAtMap ?? {}) },
    },
    rebasedTaskIds: [...taskState.rebasedIds],
    rebasedConnectionIds: [...connectionState.rebasedIds],
    unprovenConnectionIds,
    rebaseKey: buildRebaseKey(taskState, connectionState, tasks, connections, context),
  };
}

function rebaseTasks(
  payload: ProjectPayload,
  authoritativeTasks: Map<string, Task>,
  plan: ProjectSaveWritePlan,
): EntityRebaseState<Task> {
  const state = createState<Task>(plan.taskUpsertIds, [...plan.taskDeleteIds, ...(payload.taskIdsToDelete ?? [])]);
  const payloadTasks = indexById(payload.project.tasks);
  for (const id of new Set([...state.upserts, ...state.deletes])) {
    const current = authoritativeTasks.get(id);
    const payloadTask = payloadTasks.get(id);
    // 本地缺失 ≠ 已删除：可能只是项目尚未水合，保留冻结行，等待完整证据或显式墓碑。
    if (!current) continue;
    const wasUpsert = state.upserts.has(id);
    const wasDelete = state.deletes.has(id);
    // 冻结快照里没有这一行时没有内容/时间证据可比较；显式删除必须保持删除方向。
    // 把 delete 反转为 upsert 会复活用户已要求删除的任务；服务端删除 CAS 仍会
    // 拒绝删除基线之后发生的远端变更，因此保留删除是 fail-closed 的。
    if (!payloadTask && wasDelete) continue;
    // 只有能证明当前行不旧于冻结行时才允许改写方向/剪枝；更旧、同代或无法比较时保留冻结行。
    if (payloadTask && resolveTaskAuthority(payloadTask, current) !== 'current') continue;
    if (current.deletedAt) {
      if (!wasDelete) {
        // 显式墓碑：丢弃过期 upsert，不凭空补 delete。
        state.upserts.delete(id);
        state.dropped.add(id);
        if (wasUpsert) state.rebasedIds.add(id);
        continue;
      }
      state.deletes.add(id);
      state.upserts.delete(id);
    } else {
      state.deletes.delete(id);
      state.upserts.add(id);
    }
    const changedClass = wasUpsert !== state.upserts.has(id) || wasDelete !== state.deletes.has(id);
    if (changedClass || !payloadTask || isTaskPayloadStale(payloadTask, current)) {
      state.rebasedIds.add(id);
      state.replacements.set(id, withPreservedId(payloadTask, current));
    }
  }
  return state;
}

function rebaseConnections(
  payload: ProjectPayload,
  authoritativeConnections: Map<string, Connection>,
  plan: ProjectSaveWritePlan,
): EntityRebaseState<Connection> {
  const state = createState<Connection>(plan.connectionUpsertIds, plan.connectionDeleteIds);
  const payloadConnections = indexById(payload.project.connections);
  for (const id of new Set([...state.upserts, ...state.deletes])) {
    const current = authoritativeConnections.get(id);
    const payloadConnection = payloadConnections.get(id);
    if (!current) {
      // 连接 RPC 仅在 payload 带 updated_at 时才拒绝陈旧身份字段；缺失行无时间证据时必须整体延后。
      if (payloadConnection && state.upserts.has(id) && resolveRowFreshness(payloadConnection) === null) {
        state.unproven.add(id);
      }
      continue;
    }
    const wasUpsert = state.upserts.has(id);
    const wasDelete = state.deletes.has(id);
    // 同任务：冻结快照缺少该连接行时没有可比较证据，显式删除不能被反转为 upsert。
    if (!payloadConnection && wasDelete) continue;
    if (payloadConnection) {
      const authority = resolveConnectionAuthority(payloadConnection, current);
      if (authority !== 'current') {
        // 拓扑不同且时间证据不足（缺失/1 秒内）时，服务端 v_is_stale 不会拦截；整体延后。
        if (authority === 'ambiguous' && !sameConnectionIdentity(payloadConnection, current)) {
          state.unproven.add(id);
        }
        continue;
      }
    }
    if (current.deletedAt) {
      if (!wasDelete) {
        state.upserts.delete(id);
        state.dropped.add(id);
        if (wasUpsert) state.rebasedIds.add(id);
        continue;
      }
      state.deletes.add(id);
      state.upserts.delete(id);
    } else {
      state.deletes.delete(id);
      state.upserts.add(id);
    }
    const changedClass = wasUpsert !== state.upserts.has(id) || wasDelete !== state.deletes.has(id);
    if (changedClass || !payloadConnection || isConnectionStale(payloadConnection, current)) {
      state.rebasedIds.add(id);
      state.replacements.set(id, withPreservedId(payloadConnection, current));
    }
  }
  return state;
}

type RowAuthority = 'current' | 'payload' | 'ambiguous';

/** 只有可证明不旧于冻结行的当前行才可作为权威；旧/同代/无时间证据一律保留冻结数据。 */
function resolveTaskAuthority(payloadTask: Task, currentTask: Task): RowAuthority {
  const payloadRevision = parseStructureRevision(payloadTask.structureRevision);
  const currentRevision = parseStructureRevision(currentTask.structureRevision);
  if (payloadRevision !== null && currentRevision !== null) {
    if (currentRevision > payloadRevision) return 'current';
    if (currentRevision < payloadRevision) return 'payload';
    // 结构修订相同且结构字段一致时，正文/Dock 字段仍可能各自更新；此时用
    // updatedAt 决定谁更新，否则旧冻结正文会覆盖更新的本地编辑。结构字段不一致
    // 而修订号相同属于不可解释状态，继续 fail-closed 保留冻结行。
    if (taskStructureKey(payloadTask) !== taskStructureKey(currentTask)) return 'ambiguous';
    return resolveTimestampAuthority(payloadTask, currentTask);
  }
  return resolveTimestampAuthority(payloadTask, currentTask);
}

const CONNECTION_STALE_GRACE_MS = 1000;

/**
 * 连接拓扑变更的权威判定：只认 payload 的 updated_at（不可变 wire 时间），且要求严格超出
 * 服务端 1 秒 stale 阈值；deletedAt 只能作为本地墓碑剪枝证据，不能把无时间 payload 变成可发 RPC。
 */
function resolveConnectionAuthority(payloadConnection: Connection, currentConnection: Connection): RowAuthority {
  if (!sameConnectionIdentity(payloadConnection, currentConnection)) {
    if (currentConnection.deletedAt) {
      const payloadUpdated = parseTimestamp(payloadConnection.updatedAt);
      const tombstonedAt = parseTimestamp(currentConnection.deletedAt);
      // 墓碑可授权剪枝（不产生 RPC）；但 durable restore 的 updated_at 更新时不得被旧墓碑剪掉。
      if (payloadUpdated !== null && tombstonedAt !== null && payloadUpdated > tombstonedAt) return 'ambiguous';
      return 'current';
    }
    return resolveTopologyAuthority(payloadConnection.updatedAt, currentConnection.updatedAt);
  }
  return resolveUpdatedAtAuthority(payloadConnection.updatedAt, currentConnection.updatedAt);
}

function resolveTopologyAuthority(payloadUpdatedAt: string | undefined, currentUpdatedAt: string | undefined): RowAuthority {
  const payloadInstant = parseTimestamp(payloadUpdatedAt);
  const currentInstant = parseTimestamp(currentUpdatedAt);
  if (payloadInstant === null && currentInstant === null) return 'ambiguous';
  // 只有一侧有时间时，可选择发出有时间的当前行/冻结行，服务端 stale 守卫可用。
  if (payloadInstant === null) return 'current';
  if (currentInstant === null) return 'payload';
  const delta = currentInstant - payloadInstant;
  if (delta > CONNECTION_STALE_GRACE_MS) return 'current';
  if (delta < -CONNECTION_STALE_GRACE_MS) return 'payload';
  return 'ambiguous';
}

function resolveUpdatedAtAuthority(payloadUpdatedAt: string | undefined, currentUpdatedAt: string | undefined): RowAuthority {
  const payloadInstant = parseTimestamp(payloadUpdatedAt);
  const currentInstant = parseTimestamp(currentUpdatedAt);
  if (payloadInstant === null && currentInstant === null) return 'ambiguous';
  if (payloadInstant === null) return 'current';
  if (currentInstant === null) return 'payload';
  if (currentInstant > payloadInstant) return 'current';
  if (currentInstant < payloadInstant) return 'payload';
  return 'ambiguous';
}

function sameConnectionIdentity(left: Connection, right: Connection): boolean {
  return normalizeId(left.source) === normalizeId(right.source)
    && normalizeId(left.target) === normalizeId(right.target)
    && normalizeTimestamp(left.deletedAt ?? null) === normalizeTimestamp(right.deletedAt ?? null);
}

function parseTimestamp(value: string | undefined | null): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : null;
}

function resolveTimestampAuthority(
  payloadRow: { updatedAt?: string; deletedAt?: string | null },
  currentRow: { updatedAt?: string; deletedAt?: string | null },
): RowAuthority {
  const payloadFreshness = resolveRowFreshness(payloadRow);
  const currentFreshness = resolveRowFreshness(currentRow);
  if (payloadFreshness === null && currentFreshness === null) return 'ambiguous';
  // 冻结行没有时间证据、当前行有显式时间/墓碑时，当前行可作为剪枝证据。
  if (payloadFreshness === null) return 'current';
  if (currentFreshness === null) return 'ambiguous';
  if (currentFreshness > payloadFreshness) return 'current';
  if (currentFreshness < payloadFreshness) return 'payload';
  return 'ambiguous';
}

function parseStructureRevision(value: string | undefined | null): bigint | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return BigInt(trimmed);
}

function resolveRowFreshness(row: { updatedAt?: string; deletedAt?: string | null }): number | null {
  let freshness: number | null = null;
  for (const value of [row.updatedAt, row.deletedAt]) {
    if (typeof value !== 'string' || value.length === 0) continue;
    const millis = Date.parse(value);
    if (!Number.isFinite(millis)) continue;
    freshness = freshness === null ? millis : Math.max(freshness, millis);
  }
  return freshness;
}
function createState<T>(upsertIds: string[], deleteIds: string[]): EntityRebaseState<T> {
  return {
    upserts: new Set(upsertIds.map(normalizeId)),
    deletes: new Set(deleteIds.map(normalizeId)),
    dropped: new Set(),
    unproven: new Set(),
    rebasedIds: new Set(),
    replacements: new Map(),
  };
}

function buildRebasedPlan(
  plan: ProjectSaveWritePlan,
  taskState: EntityRebaseState<Task>,
  connectionState: EntityRebaseState<Connection>,
  idText: Map<string, string>,
): ProjectSaveWritePlan {
  const taskWriteIntents: ProjectSaveWritePlan['taskWriteIntents'] = {};
  const intentKeyByNormalizedId = new Map<string, string>();
  for (const [id, intent] of Object.entries(plan.taskWriteIntents)) {
    const normalized = normalizeId(id);
    if (!taskState.upserts.has(normalized) || intentKeyByNormalizedId.has(normalized)) continue;
    intentKeyByNormalizedId.set(normalized, id);
    taskWriteIntents[id] = intent;
  }
  for (const id of taskState.rebasedIds) {
    if (!taskState.upserts.has(id)) continue;
    const key = intentKeyByNormalizedId.get(id) ?? idText.get(id) ?? id;
    taskWriteIntents[key] = 'task_full_upsert';
  }
  return {
    taskUpsertIds: orderIds(plan.taskUpsertIds, taskState.upserts, idText),
    taskDeleteIds: orderIds(plan.taskDeleteIds, taskState.deletes, idText),
    connectionUpsertIds: orderIds(plan.connectionUpsertIds, connectionState.upserts, idText),
    connectionDeleteIds: orderIds(plan.connectionDeleteIds, connectionState.deletes, idText),
    taskWriteIntents,
  };
}

function resolvePlan(payload: ProjectPayload): ProjectSaveWritePlan {
  if (payload.writePlan) return payload.writePlan;
  return {
    taskUpsertIds: payload.project.tasks.filter(task => !task.deletedAt).map(task => task.id),
    taskDeleteIds: payload.taskIdsToDelete ?? [],
    connectionUpsertIds: payload.project.connections.filter(connection => !connection.deletedAt).map(connection => connection.id),
    connectionDeleteIds: payload.project.connections.filter(connection => !!connection.deletedAt).map(connection => connection.id),
    taskWriteIntents: {},
  };
}

function mergeEntities<T extends { id: string }>(
  payloadEntities: T[],
  authoritativeById: Map<string, T>,
  state: EntityRebaseState<T>,
): T[] {
  const merged: T[] = [];
  const seen = new Set<string>();
  for (const entity of payloadEntities) {
    const id = normalizeId(entity.id);
    if (seen.has(id)) continue;
    seen.add(id);
    if (state.dropped.has(id)) continue;
    const replacement = state.replacements.get(id);
    if (replacement) {
      if (state.upserts.has(id)) merged.push(replacement);
      continue;
    }
    merged.push(entity);
  }
  for (const id of state.upserts) {
    if (seen.has(id) || state.dropped.has(id)) continue;
    const entity = authoritativeById.get(id);
    if (entity) merged.push(entity);
  }
  return merged;
}

function orderIds(originalIds: string[], ids: Set<string>, idText: Map<string, string>): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of originalIds) {
    const normalized = normalizeId(id);
    if (!ids.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    ordered.push(id);
  }
  for (const normalized of ids) {
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    ordered.push(idText.get(normalized) ?? normalized);
  }
  return ordered;
}

function isTaskPayloadStale(payloadTask: Task, currentTask: Task): boolean {
  if ((payloadTask.structureRevision ?? null) !== (currentTask.structureRevision ?? null)) return true;
  if (!!payloadTask.deletedAt !== !!currentTask.deletedAt) return true;
  return taskMirrorKey(payloadTask) !== taskMirrorKey(currentTask);
}

function taskStructureKey(task: Task): string {
  return JSON.stringify([
    task.parentId ?? null,
    task.stage ?? null,
    task.order,
    task.rank,
    task.x,
    task.y,
    task.shortId ?? null,
    normalizeTimestamp(task.deletedAt ?? null),
    stableValue(task.parkingMeta ?? null),
  ]);
}

function isConnectionStale(payloadConnection: Connection, currentConnection: Connection): boolean {
  if (!!payloadConnection.deletedAt !== !!currentConnection.deletedAt) return true;
  if (payloadConnection.updatedAt && currentConnection.updatedAt) {
    return Date.parse(payloadConnection.updatedAt) < Date.parse(currentConnection.updatedAt);
  }
  return payloadConnection.source !== currentConnection.source
    || payloadConnection.target !== currentConnection.target;
}

/**
 * 重建键必须覆盖被替换实体的完整业务内容，而不只是结构修订：
 * 同一时间戳下的正文变化同样会改变 payload，若复用旧 operation_id 会被
 * 服务端以 operation_id_payload_mismatch 拒绝。
 * 删除/丢弃的实体已不在输出数组里，也必须进入键，且顺序稳定。
 */
function buildRebaseKey(
  taskState: EntityRebaseState<Task>,
  connectionState: EntityRebaseState<Connection>,
  tasks: Task[],
  connections: Connection[],
  context: RebaseContext,
): string {
  const emittedTasks = new Map(tasks.map(task => [normalizeId(task.id), task]));
  const emittedConnections = new Map(connections.map(connection => [normalizeId(connection.id), connection]));
  const entries: string[] = [];
  for (const id of taskState.rebasedIds) {
    const task = emittedTasks.get(id);
    if (task && taskState.upserts.has(id)) {
      entries.push(`task-upsert:${id}:${taskMirrorKey(task)}`);
    } else if (taskState.deletes.has(id)) {
      entries.push(`task-delete:${id}:${context.taskDeleteBaseUpdatedAtMap.get(id) ?? 'null'}`);
    } else {
      entries.push(`task-drop:${id}`);
    }
  }
  for (const id of connectionState.rebasedIds) {
    const connection = emittedConnections.get(id);
    if (connection && connectionState.upserts.has(id)) {
      entries.push(`connection-upsert:${id}:${stableValue(connection)}`);
    } else if (connectionState.deletes.has(id)) {
      entries.push(`connection-delete:${id}`);
    } else {
      entries.push(`connection-drop:${id}`);
    }
  }
  return entries.sort().join('|');
}

function taskMirrorKey(task: Task): string {
  // 覆盖完整持久化/恢复面：任何会进入 sync payload 或恢复证据的字段都必须参与，
  // 否则同时间戳的字段变化会复用旧 operation id，触发 operation_id_payload_mismatch。
  return stableValue([taskMirrorStructureFields(task), taskMirrorBusinessFields(task)]);
}

function taskMirrorStructureFields(task: Task): readonly unknown[] {
  return [
    task.stage ?? null,
    task.parentId ?? null,
    task.order,
    task.rank,
    task.x,
    task.y,
    task.status,
    task.structureRevision ?? null,
    task.shortId ?? null,
    task.displayId ?? null,
    task.deletedAt ?? null,
    task.deletedMeta ?? null,
    task.deletedConnections ?? null,
    task.hasIncompleteTask ?? null,
    task.parkingMeta ?? null,
  ];
}

function taskMirrorBusinessFields(task: Task): readonly unknown[] {
  return [
    task.title,
    task.content,
    task.updatedAt ?? null,
    task.attachments ?? null,
    task.tags ?? null,
    task.priority ?? null,
    task.dueDate ?? null,
    task.completedAt ?? null,
    task.expected_minutes ?? null,
    task.cognitive_load ?? null,
    task.wait_minutes ?? null,
    task.attentionMeta ?? null,
  ];
}

function collectIdText(payload: ProjectPayload, plan: ProjectSaveWritePlan): Map<string, string> {
  const idText = new Map<string, string>();
  const remember = (id: string | null | undefined): void => {
    if (!id) return;
    const normalized = normalizeId(id);
    if (!idText.has(normalized)) idText.set(normalized, id);
  };
  for (const id of plan.taskUpsertIds) remember(id);
  for (const id of plan.taskDeleteIds) remember(id);
  for (const id of plan.connectionUpsertIds) remember(id);
  for (const id of plan.connectionDeleteIds) remember(id);
  for (const id of payload.taskIdsToDelete ?? []) remember(id);
  for (const task of payload.project.tasks) remember(task.id);
  for (const connection of payload.project.connections) remember(connection.id);
  return idText;
}

function normalizeBaseMap(
  map: ProjectPayload['taskDeleteBaseUpdatedAtMap'],
): Map<string, string | null | undefined> {
  const normalized = new Map<string, string | null | undefined>();
  for (const [id, value] of Object.entries(map ?? {})) {
    const key = normalizeId(id);
    if (!normalized.has(key)) normalized.set(key, value);
  }
  return normalized;
}

function withPreservedId<T extends { id: string }>(payloadEntity: T | undefined, current: T): T {
  if (!payloadEntity || payloadEntity.id === current.id) return current;
  return { ...current, id: payloadEntity.id };
}

function indexById<T extends { id: string }>(entities: T[]): Map<string, T> {
  const byId = new Map<string, T>();
  for (const entity of entities) byId.set(normalizeId(entity.id), entity);
  return byId;
}

function normalizeId(id: string): string {
  return id.toLowerCase();
}

function normalizeTimestamp(value: string | null): number | string | null {
  if (value === null) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : value;
}

function stableValue(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableValue).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + stableValue(record[key])).join(',') + '}';
}