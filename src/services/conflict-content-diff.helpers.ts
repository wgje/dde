import type { Connection, Project, Task } from '../models';

export type ConflictContentEntityType = 'project' | 'task' | 'connection';

export interface ConflictContentFieldDiff {
  field: string;
  label: string;
  localValue: unknown;
  remoteValue: unknown;
  localDisplay: string;
  remoteDisplay: string;
}

export interface ConflictTaskContentDiff {
  taskId: string;
  title: string;
  status: 'modified' | 'local-only' | 'remote-only';
  fields: ConflictContentFieldDiff[];
}

export interface ConflictConnectionContentDiff {
  connectionId: string;
  label: string;
  status: 'modified' | 'local-only' | 'remote-only';
  fields: ConflictContentFieldDiff[];
}

export interface ConflictContentAnalysis {
  aligned: boolean;
  projectDiffs: ConflictContentFieldDiff[];
  taskDiffs: ConflictTaskContentDiff[];
  connectionDiffs: ConflictConnectionContentDiff[];
  /** Invalid or ambiguous identities that must block automatic parity claims. */
  blockingIssues: string[];
}

export interface ConflictProjectContentProjection {
  project: Record<string, unknown>;
  tasks: Record<string, unknown>[];
  connections: Record<string, unknown>[];
}

const CONFLICT_PROJECT_SYNC_FIELDS = new Set(['updatedAt', 'version', 'pendingSync', 'syncSource']);
const CONFLICT_TASK_SYNC_FIELDS = new Set([
  'updatedAt', 'structureToken', 'structureRevision', 'shortId', 'displayId', 'hasIncompleteTask',
]);
const CONFLICT_CONNECTION_SYNC_FIELDS = new Set(['updatedAt']);
const CONFLICT_PROJECT_COMPARISON_FIELDS = new Set([
  ...CONFLICT_PROJECT_SYNC_FIELDS, 'tasks', 'connections',
]);

const TASK_FIELD_LABELS: Record<string, string> = {
  id: '任务 ID',
  title: '标题',
  content: '内容',
  status: '状态',
  priority: '优先级',
  dueDate: '截止日期',
  tags: '标签',
  expected_minutes: '预估耗时',
  cognitive_load: '认知负荷',
  wait_minutes: '等待时间',
  attachments: '附件',
  parkingMeta: '停泊状态',
  attentionMeta: '任务僚机',
  stage: '阶段',
  order: '排序',
  parentId: '父任务',
  rank: '层级排序',
  x: 'X 坐标',
  y: 'Y 坐标',
  createdDate: '创建时间',
  completedAt: '完成时间',
  deletedAt: '删除时间',
  deletedMeta: '删除恢复位置',
  deletedConnections: '删除连接记录',
  shortId: '短编号',
  displayId: '显示编号',
  hasIncompleteTask: '未完成标记',
  structureRevision: '结构版本',
};

const PROJECT_FIELD_LABELS: Record<string, string> = {
  id: '项目 ID',
  name: '项目名称',
  description: '项目说明',
  createdDate: '创建时间',
  deletedAt: '删除时间',
  viewState: '视图位置',
  flowchartUrl: '流程图地址',
  flowchartThumbnailUrl: '流程图缩略图',
};

const CONNECTION_FIELD_LABELS: Record<string, string> = {
  id: '连接 ID',
  source: '起点',
  target: '终点',
  title: '关系标题',
  description: '关系说明',
  deletedAt: '删除时间',
  identityVersion: '身份版本',
  relationKind: '关系类型',
};

const TASK_FIELD_ORDER = [
  'id', 'title', 'content', 'status', 'priority', 'dueDate', 'tags', 'expected_minutes', 'cognitive_load',
  'wait_minutes', 'attachments', 'parkingMeta', 'attentionMeta', 'stage', 'order', 'parentId', 'rank',
  'x', 'y', 'completedAt', 'deletedAt', 'deletedMeta', 'deletedConnections', 'createdDate',
];
const PROJECT_FIELD_ORDER = [
  'name', 'description', 'deletedAt', 'viewState', 'flowchartUrl', 'flowchartThumbnailUrl', 'createdDate', 'id',
];
const CONNECTION_FIELD_ORDER = [
  'id', 'source', 'target', 'title', 'description', 'deletedAt', 'identityVersion', 'relationKind',
];

function truncateConflictText(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function formatConflictStatus(status: string): string {
  const labels: Record<string, string> = {
    active: '进行中', completed: '已完成', archived: '已归档',
    open: '待办', in_progress: '进行中', done: '已完成', closed: '关闭',
  };
  return labels[status] || status;
}

function formatConflictPriority(priority: string): string {
  const labels: Record<string, string> = { low: '低', medium: '中', high: '高', urgent: '紧急' };
  return labels[priority] || priority;
}

function formatConflictJson(value: unknown): string {
  if (value == null) return '';
  try {
    const serialized = JSON.stringify(value);
    return serialized ? truncateConflictText(serialized, 120) : '';
  } catch {
    return truncateConflictText(String(value), 120);
  }
}

function formatConflictAttachments(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return '';
  return value.map(item => {
    if (typeof item !== 'object' || item === null) return String(item);
    const attachment = item as { name?: string; id?: string; url?: string };
    return attachment.name || attachment.id || attachment.url || '附件';
  }).join(', ');
}

export function formatConflictContentValue(field: string, value: unknown): string {
  if (value == null) return '';
  switch (field) {
    case 'status': return formatConflictStatus(String(value));
    case 'priority': return formatConflictPriority(String(value));
    case 'content': return truncateConflictText(String(value), 120);
    case 'tags': return Array.isArray(value) ? (value.length === 0 ? '(空)' : value.join(', ')) : String(value);
    case 'expected_minutes':
    case 'wait_minutes': return value ? `${String(value)} 分钟` : '';
    case 'cognitive_load': return value === 'high' ? '高' : value === 'low' ? '低' : '';
    case 'attachments': return formatConflictAttachments(value);
    case 'parkingMeta':
    case 'attentionMeta':
    case 'deletedMeta':
    case 'deletedConnections':
    case 'viewState': return formatConflictJson(value);
    default: return typeof value === 'string' ? value : formatConflictJson(value);
  }
}

export function getConflictContentFieldLabel(entityType: ConflictContentEntityType, field: string): string {
  const labels = entityType === 'task' ? TASK_FIELD_LABELS
    : entityType === 'project' ? PROJECT_FIELD_LABELS : CONNECTION_FIELD_LABELS;
  return labels[field] ?? field;
}

export function getConflictEntityTypeLabel(entityType: string): string {
  if (entityType === 'task') return '任务';
  if (entityType === 'project') return '项目';
  if (entityType === 'connection') return '连接';
  return entityType;
}

function stableConflictContentJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(item).sort()) {
      sorted[key] = (item as Record<string, unknown>)[key];
    }
    return sorted;
  }) ?? 'null';
}

function conflictContentRecord(
  value: Record<string, unknown>,
  ignored: ReadonlySet<string>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => !ignored.has(key) && item != null)
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

/**
 * Canonical comparable projection for project conflict content. It mirrors the
 * substantive fields used by conflict analysis while leaving equality to the
 * single analysis pipeline below.
 */
export function buildConflictProjectContentProjection(project: Project): ConflictProjectContentProjection | null {
  try {
    if (!project || !Array.isArray(project.tasks) || !Array.isArray(project.connections)) return null;
    const byId = (left: Record<string, unknown>, right: Record<string, unknown>): number =>
      String(left['id'] ?? '').localeCompare(String(right['id'] ?? ''));
    return {
      project: conflictContentRecord(project as unknown as Record<string, unknown>, CONFLICT_PROJECT_COMPARISON_FIELDS),
      tasks: project.tasks
        .map(task => {
          const comparable = conflictContentRecord(task as unknown as Record<string, unknown>, CONFLICT_TASK_SYNC_FIELDS);
          for (const field of ['tags', 'attachments']) {
            if (isEmptyWritableTaskCollection(comparable[field])) comparable[field] = [];
          }
          return comparable;
        })
        .sort(byId),
      connections: project.connections
        .map(connection => conflictContentRecord(connection as unknown as Record<string, unknown>, CONFLICT_CONNECTION_SYNC_FIELDS))
        .sort(byId),
    };
  } catch {
    // Projection is diagnostic-only; malformed snapshots stay explicit through analyzeConflictContent blockers.
    // eslint-disable-next-line no-restricted-syntax
    return null;
  }
}

function conflictFieldValuesEqual(left: unknown, right: unknown): boolean {
  if (left == null && right == null) return true;
  if (left === right) return true;
  return stableConflictContentJson(left) === stableConflictContentJson(right);
}

/** Match task write normalization: optional collections are sent as empty arrays. */
function areConflictFieldValuesEquivalent(
  field: string,
  left: unknown,
  right: unknown,
  entityType: ConflictContentEntityType,
): boolean {
  if (entityType === 'task' && (field === 'tags' || field === 'attachments')) {
    const leftValue = isEmptyWritableTaskCollection(left) ? [] : left;
    const rightValue = isEmptyWritableTaskCollection(right) ? [] : right;
    return conflictFieldValuesEqual(leftValue, rightValue);
  }
  return conflictFieldValuesEqual(left, right);
}

function isEmptyWritableTaskCollection(value: unknown): boolean {
  return value == null || (Array.isArray(value) && value.length === 0);
}

function compareFieldOrder(entityType: ConflictContentEntityType, left: string, right: string): number {
  const order = entityType === 'task' ? TASK_FIELD_ORDER
    : entityType === 'project' ? PROJECT_FIELD_ORDER : CONNECTION_FIELD_ORDER;
  const leftIndex = order.indexOf(left);
  const rightIndex = order.indexOf(right);
  if (leftIndex !== -1 || rightIndex !== -1) {
    return (leftIndex === -1 ? order.length : leftIndex) - (rightIndex === -1 ? order.length : rightIndex)
      || left.localeCompare(right);
  }
  return left.localeCompare(right);
}

function compareConflictFields(
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
  ignored: ReadonlySet<string>,
  entityType: ConflictContentEntityType,
): ConflictContentFieldDiff[] {
  const keys = new Set<string>();
  for (const key of Object.keys(local)) keys.add(key);
  for (const key of Object.keys(remote)) keys.add(key);
  return [...keys]
    .filter(key => !ignored.has(key))
    .sort((left, right) => compareFieldOrder(entityType, left, right))
    .flatMap(field => {
      const localValue = local[field];
      const remoteValue = remote[field];
      if (areConflictFieldValuesEquivalent(field, localValue, remoteValue, entityType)) return [];
      return [{
        field,
        label: getConflictContentFieldLabel(entityType, field),
        localValue,
        remoteValue,
        localDisplay: formatConflictContentValue(field, localValue),
        remoteDisplay: formatConflictContentValue(field, remoteValue),
      }];
    });
}

export function getConflictTaskContentDiffs(local: Task, remote: Task): ConflictContentFieldDiff[] {
  return compareConflictFields(
    local as unknown as Record<string, unknown>,
    remote as unknown as Record<string, unknown>,
    CONFLICT_TASK_SYNC_FIELDS,
    'task',
  );
}

function validConflictContentId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

interface ConflictEntityIndex<T extends { id?: string }> {
  byId: Map<string, T[]>;
  issues: string[];
}

function indexConflictEntities<T extends { id?: string }>(
  items: readonly T[],
  entityType: 'task' | 'connection',
  side: 'local' | 'remote',
): ConflictEntityIndex<T> {
  const byId = new Map<string, T[]>();
  const issues: string[] = [];
  const entityLabel = entityType === 'task' ? '任务' : '连接';
  const sideLabel = side === 'local' ? '本地' : '云端';

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const id = item && typeof item === 'object'
      ? validConflictContentId((item as { id?: unknown }).id)
        ? (item as { id: string }).id
        : null
      : null;
    if (!id) {
      issues.push(`${sideLabel}${entityLabel}第 ${index + 1} 项缺少有效 ID`);
      continue;
    }
    const group = byId.get(id);
    if (group) group.push(item);
    else byId.set(id, [item]);
  }

  for (const [id, group] of byId) {
    if (group.length > 1) {
      issues.push(`${sideLabel}${entityLabel}列表存在重复 ID：${id}`);
    }
  }
  return { byId, issues };
}

function describeOneSidedFields(
  entity: Record<string, unknown>,
  ignored: ReadonlySet<string>,
  entityType: ConflictContentEntityType,
  side: 'local' | 'remote',
): ConflictContentFieldDiff[] {
  return Object.keys(entity)
    .filter(field => !ignored.has(field) && entity[field] != null)
    .sort((left, right) => compareFieldOrder(entityType, left, right))
    .map(field => {
      const display = formatConflictContentValue(field, entity[field]);
      return {
        field,
        label: getConflictContentFieldLabel(entityType, field),
        localValue: side === 'local' ? entity[field] : undefined,
        remoteValue: side === 'remote' ? entity[field] : undefined,
        localDisplay: side === 'local' ? display : '',
        remoteDisplay: side === 'remote' ? display : '',
      };
    });
}

function presenceDiff(
  _entityId: string,
  entityType: ConflictContentEntityType,
  localCount: number,
  remoteCount: number,
): ConflictContentFieldDiff {
  return {
    field: '__presence__',
    label: `${entityType === 'task' ? '任务' : '连接'}副本数量`,
    localValue: localCount,
    remoteValue: remoteCount,
    localDisplay: String(localCount),
    remoteDisplay: String(remoteCount),
  };
}

function analyzeTaskList(
  localById: ReadonlyMap<string, Task[]>,
  remoteById: ReadonlyMap<string, Task[]>,
): ConflictTaskContentDiff[] {
  const ids = new Set<string>();
  for (const id of localById.keys()) ids.add(id);
  for (const id of remoteById.keys()) ids.add(id);
  const diffs: ConflictTaskContentDiff[] = [];
  for (const taskId of ids) {
    const left = localById.get(taskId) ?? [];
    const right = remoteById.get(taskId) ?? [];
    const representative = left[0] ?? right[0];
    if (!left.length || !right.length) {
      const side = left.length ? 'local' : 'remote';
      const source = left[0] ?? right[0];
      diffs.push({
        taskId,
        title: source?.title || representative?.title || '未命名',
        status: left.length ? 'local-only' : 'remote-only',
        fields: describeOneSidedFields(
          source as unknown as Record<string, unknown>, CONFLICT_TASK_SYNC_FIELDS, 'task', side,
        ),
      });
      continue;
    }
    const fields: ConflictContentFieldDiff[] = [];
    if (left.length !== right.length) {
      fields.push(presenceDiff(taskId, 'task', left.length, right.length));
    }
    const count = Math.max(left.length, right.length);
    for (let index = 0; index < count; index += 1) {
      if (!left[index] || !right[index]) continue;
      fields.push(...compareConflictFields(
        left[index] as unknown as Record<string, unknown>,
        right[index] as unknown as Record<string, unknown>,
        CONFLICT_TASK_SYNC_FIELDS,
        'task',
      ));
    }
    if (fields.length > 0) {
      diffs.push({
        taskId,
        title: representative?.title || '未命名',
        status: 'modified',
        fields,
      });
    }
  }
  return diffs;
}

function connectionLabel(local: Connection | undefined, remote: Connection | undefined): string {
  const connection = local ?? remote;
  if (!connection) return '连接';
  const endpoints = `${connection.source || '?'} → ${connection.target || '?'}`;
  const title = connection.title?.trim();
  return title ? `${title}（${endpoints}）` : endpoints;
}

function analyzeConnectionList(
  localById: ReadonlyMap<string, Connection[]>,
  remoteById: ReadonlyMap<string, Connection[]>,
): ConflictConnectionContentDiff[] {
  const ids = new Set<string>();
  for (const id of localById.keys()) ids.add(id);
  for (const id of remoteById.keys()) ids.add(id);
  const diffs: ConflictConnectionContentDiff[] = [];
  for (const connectionId of ids) {
    const left = localById.get(connectionId) ?? [];
    const right = remoteById.get(connectionId) ?? [];
    if (!left.length || !right.length) {
      const side = left.length ? 'local' : 'remote';
      const source = left[0] ?? right[0];
      diffs.push({
        connectionId,
        label: connectionLabel(left[0], right[0]),
        status: left.length ? 'local-only' : 'remote-only',
        fields: describeOneSidedFields(
          source as unknown as Record<string, unknown>, CONFLICT_CONNECTION_SYNC_FIELDS, 'connection', side,
        ),
      });
      continue;
    }
    const fields: ConflictContentFieldDiff[] = [];
    if (left.length !== right.length) {
      fields.push(presenceDiff(connectionId, 'connection', left.length, right.length));
    }
    const count = Math.max(left.length, right.length);
    for (let index = 0; index < count; index += 1) {
      if (!left[index] || !right[index]) continue;
      fields.push(...compareConflictFields(
        left[index] as unknown as Record<string, unknown>,
        right[index] as unknown as Record<string, unknown>,
        CONFLICT_CONNECTION_SYNC_FIELDS,
        'connection',
      ));
    }
    if (fields.length > 0) {
      diffs.push({
        connectionId,
        label: connectionLabel(left[0], right[0]),
        status: 'modified',
        fields,
      });
    }
  }
  return diffs;
}

function analyzeProjectFields(local: Project, remote: Project): ConflictContentFieldDiff[] {
  const diffs = compareConflictFields(
    local as unknown as Record<string, unknown>,
    remote as unknown as Record<string, unknown>,
    CONFLICT_PROJECT_COMPARISON_FIELDS,
    'project',
  );
  if (!Array.isArray(local.tasks) || !Array.isArray(remote.tasks)) {
    diffs.push({
      field: 'tasks',
      label: '任务列表',
      localValue: local.tasks,
      remoteValue: remote.tasks,
      localDisplay: Array.isArray(local.tasks) ? `${local.tasks.length} 项` : '不可用',
      remoteDisplay: Array.isArray(remote.tasks) ? `${remote.tasks.length} 项` : '不可用',
    });
  }
  if (!Array.isArray(local.connections) || !Array.isArray(remote.connections)) {
    diffs.push({
      field: 'connections',
      label: '连接列表',
      localValue: local.connections,
      remoteValue: remote.connections,
      localDisplay: Array.isArray(local.connections) ? `${local.connections.length} 项` : '不可用',
      remoteDisplay: Array.isArray(remote.connections) ? `${remote.connections.length} 项` : '不可用',
    });
  }
  return diffs;
}

/**
 * Single current-content projection shared by parity decisions, task selection,
 * and the dashboard diff UI. Alignment is derived directly from the emitted
 * diffs and identity blockers; invalid or duplicate IDs never disappear into a
 * false 0/0 state.
 */
export function analyzeConflictContent(local: Project, remote: Project): ConflictContentAnalysis {
  const localProject = (local ?? {}) as Project;
  const remoteProject = (remote ?? {}) as Project;
  const blockingIssues: string[] = [];
  if (!validConflictContentId((localProject as { id?: unknown }).id)) {
    blockingIssues.push('本地项目 ID 缺失或格式无效');
  }
  if (!validConflictContentId((remoteProject as { id?: unknown }).id)) {
    blockingIssues.push('云端项目 ID 缺失或格式无效');
  }
  const localTasks = Array.isArray(localProject.tasks) ? localProject.tasks : [];
  const remoteTasks = Array.isArray(remoteProject.tasks) ? remoteProject.tasks : [];
  const localConnections = Array.isArray(localProject.connections) ? localProject.connections : [];
  const remoteConnections = Array.isArray(remoteProject.connections) ? remoteProject.connections : [];
  const localTaskIndex = indexConflictEntities(localTasks, 'task', 'local');
  const remoteTaskIndex = indexConflictEntities(remoteTasks, 'task', 'remote');
  const localConnectionIndex = indexConflictEntities(localConnections, 'connection', 'local');
  const remoteConnectionIndex = indexConflictEntities(remoteConnections, 'connection', 'remote');
  blockingIssues.push(
    ...localTaskIndex.issues,
    ...remoteTaskIndex.issues,
    ...localConnectionIndex.issues,
    ...remoteConnectionIndex.issues,
  );

  const projectDiffs = analyzeProjectFields(localProject, remoteProject);
  const taskDiffs = analyzeTaskList(localTaskIndex.byId, remoteTaskIndex.byId);
  const connectionDiffs = analyzeConnectionList(localConnectionIndex.byId, remoteConnectionIndex.byId);
  const aligned = blockingIssues.length === 0
    && projectDiffs.length === 0
    && taskDiffs.length === 0
    && connectionDiffs.length === 0;
  if (!aligned && projectDiffs.length === 0 && taskDiffs.length === 0
    && connectionDiffs.length === 0 && blockingIssues.length === 0) {
    projectDiffs.push({
      field: '__content__',
      label: '项目内容',
      localValue: undefined,
      remoteValue: undefined,
      localDisplay: '内容不同',
      remoteDisplay: '内容不同',
    });
  }
  return { aligned, projectDiffs, taskDiffs, connectionDiffs, blockingIssues };
}

export function isConflictProjectContentAligned(local: Project, remote: Project): boolean {
  try {
    return analyzeConflictContent(local, remote).aligned;
  } catch {
    return false;
  }
}

export function getSelectableConflictTaskIds(localTasks: Task[], remoteTasks: Task[]): string[] {
  const localIndex = indexConflictEntities(localTasks, 'task', 'local');
  const remoteIndex = indexConflictEntities(remoteTasks, 'task', 'remote');
  const ids = new Set<string>();
  for (const id of localIndex.byId.keys()) ids.add(id);
  for (const id of remoteIndex.byId.keys()) ids.add(id);
  const selectable: string[] = [];
  for (const id of ids) {
    const left = localIndex.byId.get(id) ?? [];
    const right = remoteIndex.byId.get(id) ?? [];
    if (left.length !== 1 || right.length !== 1) {
      selectable.push(id);
      continue;
    }
    if (getConflictTaskContentDiffs(left[0], right[0]).length > 0) selectable.push(id);
  }
  return selectable;
}
