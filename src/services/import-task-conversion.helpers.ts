import type {
  AttachmentType,
  Connection,
  Task,
  TaskStructureRecoveryFieldValue,
  TaskStructureRecoveryJsonFieldValue,
  TaskStructureRecoveryReceipt,
  TaskStructureRecoveryTaskEntry,
} from '../models';
import type { TaskParkingMeta } from '../models/parking';
import type { ExportTask } from './export.service';
import { sanitizeLastTaskOnlyRestore } from '../utils/validation';

export interface ConvertExportTaskOptions {
  idMap?: ReadonlyMap<string, string>;
  now?: string;
}

export function convertExportTaskToTask(
  exportTask: ExportTask,
  options: ConvertExportTaskOptions = {}
): Task {
  const now = options.now ?? new Date().toISOString();
  const newId = options.idMap?.get(exportTask.id) ?? exportTask.id;
  const newParentId = exportTask.parentId
    ? (options.idMap?.get(exportTask.parentId) ?? exportTask.parentId)
    : null;
  const recovered = normalizeImportedRecoveryEvidence(exportTask, options.idMap);
  const lastTaskOnlyRestore = options.idMap ? undefined : sanitizeLastTaskOnlyRestore(exportTask.lastTaskOnlyRestore, newId);

  return {
    id: newId,
    title: exportTask.title,
    content: exportTask.content ?? '',
    stage: exportTask.stage,
    parentId: newParentId,
    order: exportTask.order ?? 0,
    rank: exportTask.rank ?? 10000,
    status: (exportTask.status as Task['status']) ?? 'active',
    x: exportTask.x ?? 0,
    y: exportTask.y ?? 0,
    displayId: exportTask.displayId ?? '',
    shortId: exportTask.shortId,
    structureToken: exportTask.structureToken,
    createdDate: exportTask.createdAt ?? now,
    updatedAt: now,
    completedAt: buildImportedCompletedAt(exportTask, now),
    tags: exportTask.tags,
    priority: exportTask.priority,
    dueDate: exportTask.dueDate,
    expected_minutes: normalizeNullableNumber(exportTask.expected_minutes),
    cognitive_load: normalizeCognitiveLoad(exportTask.cognitive_load),
    wait_minutes: normalizeNullableNumber(exportTask.wait_minutes),
    hasIncompleteTask: exportTask.hasIncompleteTask,
    deletedAt: exportTask.deletedAt,
    ...(recovered.deletedMeta ? { deletedMeta: recovered.deletedMeta } : {}),
    ...(lastTaskOnlyRestore ? { lastTaskOnlyRestore } : {}),
    ...(recovered.deletedConnections ? { deletedConnections: recovered.deletedConnections } : {}),
    parkingMeta: normalizeImportedParkingMeta(exportTask.parkingMeta, now),
    attentionMeta: exportTask.attentionMeta ?? null,
    attachments: exportTask.attachments?.map(attachment => ({
      id: attachment.id,
      name: attachment.name,
      size: attachment.size ?? 0,
      mimeType: attachment.mimeType ?? 'application/octet-stream',
      type: attachment.type ?? inferAttachmentType(attachment.mimeType ?? 'application/octet-stream'),
      url: '',
      thumbnailUrl: attachment.thumbnailUrl,
      ...(attachment.storageGeneration !== undefined ? { storageGeneration: attachment.storageGeneration } : {}),
      ...(attachment.deletedAt !== undefined ? { deletedAt: attachment.deletedAt } : {}),
      createdAt: attachment.createdAt ?? now,
    })),
  };
}


interface ImportedRecoveryEvidence {
  deletedMeta?: Task['deletedMeta'];
  deletedConnections?: Connection[];
}

function normalizeImportedRecoveryEvidence(
  exportTask: ExportTask,
  idMap: ReadonlyMap<string, string> | undefined,
): ImportedRecoveryEvidence {
  const rawMeta = exportTask.deletedMeta;
  const deletedConnections = mapImportedConnections(exportTask.deletedConnections, idMap);
  const mappedReceipt = normalizeImportedStructureReceipt(rawMeta?.structureRecovery, idMap);
  if (rawMeta === undefined && deletedConnections === undefined) return {};

  const deletedMeta: NonNullable<Task['deletedMeta']> = rawMeta === undefined
    ? { parentId: null, stage: null, order: 0, rank: 0, x: 0, y: 0 }
    : {
        parentId: typeof rawMeta.parentId === 'string' ? (idMap?.get(rawMeta.parentId) ?? rawMeta.parentId) : null,
        stage: typeof rawMeta.stage === 'number' ? rawMeta.stage : null,
        order: typeof rawMeta.order === 'number' ? rawMeta.order : 0,
        rank: typeof rawMeta.rank === 'number' ? rawMeta.rank : 0,
        x: typeof rawMeta.x === 'number' ? rawMeta.x : 0,
        y: typeof rawMeta.y === 'number' ? rawMeta.y : 0,
        ...(rawMeta.parkingMeta !== undefined ? { parkingMeta: structuredClone(rawMeta.parkingMeta) } : {}),
      };
  if (mappedReceipt) deletedMeta.structureRecovery = mappedReceipt;
  return {
    deletedMeta,
    ...(deletedConnections ? { deletedConnections } : {}),
  };
}

function mapImportedConnections(
  connections: Connection[] | undefined,
  idMap: ReadonlyMap<string, string> | undefined,
): Connection[] | undefined {
  if (!Array.isArray(connections)) return undefined;
  return connections.map(connection => ({
    ...structuredClone(connection),
    source: idMap?.get(connection.source) ?? connection.source,
    target: idMap?.get(connection.target) ?? connection.target,
  }));
}

function normalizeImportedStructureReceipt(
  value: TaskStructureRecoveryReceipt | null | undefined,
  idMap: ReadonlyMap<string, string> | undefined,
): TaskStructureRecoveryReceipt | null {
  if (!value || typeof value !== 'object') return null;
  if (idMap) {
    const originalIdentity = normalizeImportedStructureReceipt(value, undefined);
    return originalIdentity ? detachRemappedStructureReceipt(originalIdentity) : null;
  }
  if (value.version !== 1 || value.kind !== 'keep-children-recovery') return null;
  if (typeof value.ownerUserId !== 'string' || value.ownerUserId.length === 0) return null;
  if (typeof value.projectId !== 'string' || value.projectId.length === 0) return null;
  if (!Number.isInteger(value.projectGeneration)) return null;
  if (typeof value.operationId !== 'string' || value.operationId.length === 0) return null;
  if (typeof value.deletedTaskId !== 'string' || value.deletedTaskId.length === 0) return null;
  if (typeof value.createdAt !== 'string' || value.createdAt.length === 0) return null;
  if (!Array.isArray(value.tasks) || !Array.isArray(value.connections)) return null;
  if (!value.witness || !Array.isArray(value.witness.taskIds) || !value.witness.auditUpdatedAt
    || typeof value.witness.auditUpdatedAt !== 'object' || Array.isArray(value.witness.auditUpdatedAt)) return null;
  const changeCounts = value.witness.changeCounts;
  if (changeCounts !== undefined && (!changeCounts
    || !Number.isInteger(changeCounts.tasks) || changeCounts.tasks < 0
    || !Number.isInteger(changeCounts.connections) || changeCounts.connections < 0)) return null;
  const taskIds = new Set<string>();
  const tasks: TaskStructureRecoveryTaskEntry[] = [];
  for (const entry of value.tasks) {
    if (!entry || typeof entry.taskId !== 'string' || entry.taskId.length === 0 || !entry.fields) return null;
    if (taskIds.has(entry.taskId)) return null;
    taskIds.add(entry.taskId);
    for (const key of RECOVERY_FIELDS) {
      if (!isRecoveryPair(entry.fields[key], key)) return null;
    }
    const parkingMeta = entry.fields.parkingMeta === undefined
      ? undefined
      : normalizeImportedRecoveryJsonPair(entry.fields.parkingMeta);
    if (parkingMeta === false) return null;
    tasks.push({
      taskId: entry.taskId,
      fields: {
        parentId: structuredClone(entry.fields.parentId),
        stage: structuredClone(entry.fields.stage),
        order: structuredClone(entry.fields.order),
        rank: structuredClone(entry.fields.rank),
        x: structuredClone(entry.fields.x),
        y: structuredClone(entry.fields.y),
        displayId: structuredClone(entry.fields.displayId),
        ...(parkingMeta ? { parkingMeta } : {}),
      },
    });
  }

  const connections = mapImportedConnections(value.connections, undefined);
  if (!connections) return null;
  const auditUpdatedAt = structuredClone(value.witness.auditUpdatedAt);
  const mappedAudit: Record<string, string | null> = {};
  for (const taskId of Object.keys(auditUpdatedAt)) {
    mappedAudit[taskId] = auditUpdatedAt[taskId];
  }
  return {
    version: 1,
    operationId: value.operationId,
    kind: 'keep-children-recovery',
    ownerUserId: value.ownerUserId,
    projectId: value.projectId,
    projectGeneration: value.projectGeneration,
    deletedTaskId: value.deletedTaskId,
    createdAt: value.createdAt,
    tasks,
    connections,
    witness: {
      auditUpdatedAt: mappedAudit,
      ...(changeCounts ? { changeCounts: structuredClone(changeCounts) } : {}),
      ...(value.witness.postStructureTokens
        ? { postStructureTokens: Object.fromEntries(
            Object.entries(value.witness.postStructureTokens)
              .map(([taskId, token]) => [taskId, token] as const),
          ) }
        : {}),
      ...(value.witness.structuralRevision !== undefined
        ? { structuralRevision: value.witness.structuralRevision }
        : {}),
      ...(value.witness.importDisposition === 'identity-remapped'
        ? { importDisposition: value.witness.importDisposition }
        : {}),
      taskIds: [...value.witness.taskIds],
    },
  };
}

const RECOVERY_FIELDS = ['parentId', 'stage', 'order', 'rank', 'x', 'y', 'displayId'] as const;
function detachRemappedStructureReceipt(
  receipt: TaskStructureRecoveryReceipt,
): TaskStructureRecoveryReceipt {
  return {
    ...receipt,
    witness: {
      ...receipt.witness,
      // Remapped import identities must never authenticate as the original
      // deletion. Preserve every original field and explicitly mark the
      // retained evidence non-restorable for both recovery planners.
      importDisposition: 'identity-remapped',
    },
  };
}

function normalizeImportedRecoveryJsonPair(
  value: unknown,
): TaskStructureRecoveryJsonFieldValue | false {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const pair = value as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(pair, 'before')
    || !Object.prototype.hasOwnProperty.call(pair, 'after')) return false;
  if (!isRecoveryJsonValue(pair['before']) || !isRecoveryJsonValue(pair['after'])) return false;
  return {
    before: pair['before'] === null ? null : structuredClone(pair['before']),
    after: pair['after'] === null ? null : structuredClone(pair['after']),
  };
}

function isRecoveryJsonValue(value: unknown): value is Record<string, unknown> | null {
  return value === null || (typeof value === 'object' && value !== null && !Array.isArray(value));
}

function isRecoveryPair(value: TaskStructureRecoveryFieldValue | undefined, key: typeof RECOVERY_FIELDS[number]): value is TaskStructureRecoveryFieldValue {
  if (!value || !Object.prototype.hasOwnProperty.call(value, 'before') || !Object.prototype.hasOwnProperty.call(value, 'after')) return false;
  return isRecoveryValue(key, value.before) && isRecoveryValue(key, value.after);
}

function isRecoveryValue(key: typeof RECOVERY_FIELDS[number], value: unknown): boolean {
  if (key === 'parentId') return value === null || typeof value === 'string';
  if (key === 'displayId') return typeof value === 'string';
  if (key === 'stage') return value === null || (typeof value === 'number' && Number.isInteger(value));
  return typeof value === 'number' && Number.isFinite(value);
}

function buildImportedCompletedAt(exportTask: ExportTask, now: string): string | null {
  if (exportTask.status !== 'completed') {
    return null;
  }

  return exportTask.completedAt ?? exportTask.updatedAt ?? exportTask.createdAt ?? now;
}

function normalizeNullableNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function normalizeCognitiveLoad(value: unknown): 'high' | 'low' | null {
  return value === 'high' || value === 'low' ? value : null;
}

function normalizeImportedParkingMeta(
  meta: TaskParkingMeta | null | undefined,
  now: string
): TaskParkingMeta | null {
  if (!meta) {
    return null;
  }

  return {
    ...meta,
    lastVisitedAt: now,
    contextSnapshot: null,
    reminder: meta.reminder && new Date(meta.reminder.reminderAt).getTime() > new Date(now).getTime()
      ? meta.reminder
      : null,
  };
}

function inferAttachmentType(mimeType: string): AttachmentType {
  if (mimeType.startsWith('image/')) {
    return 'image';
  }
  if (
    mimeType === 'application/pdf' ||
    mimeType.includes('document') ||
    mimeType.includes('text/')
  ) {
    return 'document';
  }
  return 'file';
}
