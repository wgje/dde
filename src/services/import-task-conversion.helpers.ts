import type {
  AttachmentType,
  Connection,
  Task,
  TaskStructureRecoveryReceipt,
} from '../models';
import type { TaskParkingMeta } from '../models/parking';
import type { ExportTask } from './export.service';
import { sanitizeLastTaskOnlyRestore } from '../utils/validation';
import { isTaskStructureRecoveryReceipt } from './task-structure-recovery';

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
  if (rawMeta?.unverifiedStructureRecovery !== undefined) {
    deletedMeta.unverifiedStructureRecovery = structuredClone(rawMeta.unverifiedStructureRecovery);
  } else if (!mappedReceipt && rawMeta?.structureRecovery != null) {
    deletedMeta.unverifiedStructureRecovery = structuredClone(rawMeta.structureRecovery);
  }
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
  value: unknown,
  idMap: ReadonlyMap<string, string> | undefined,
): TaskStructureRecoveryReceipt | null {
  if (!isTaskStructureRecoveryReceipt(value)) return null;
  const receipt = structuredClone(value);
  // A copied project preserves the original operation and its identities as evidence.
  if (idMap) receipt.witness.importDisposition = 'identity-remapped';
  return receipt;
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
