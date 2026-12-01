import type { BackupData } from '../../../../../supabase/functions/_shared/backup-utils';
import type { DataSafetyMetadataRestoreCounts } from '../../../../services/import-backup-data-safety-metadata.helpers';

export function resolveBackupOwnerUserId(backupData: BackupData | null): string | null {
  const rawDataSafetyOwner: unknown = backupData?.localState?.dataSafety?.ownerUserId;
  const dataSafetyOwner = typeof rawDataSafetyOwner === 'string'
    && rawDataSafetyOwner.length > 0
    && rawDataSafetyOwner.trim() === rawDataSafetyOwner
    ? rawDataSafetyOwner
    : null;
  if (rawDataSafetyOwner !== undefined && dataSafetyOwner === null) {
    return null;
  }

  const projects: unknown = backupData?.projects ?? [];
  if (!Array.isArray(projects)) return null;

  const projectOwners = new Set<string>();
  for (const project of projects) {
    if (project === null || typeof project !== 'object') return null;
    const rawProjectOwner: unknown = (project as { userId?: unknown }).userId;
    if (rawProjectOwner === undefined || rawProjectOwner === null) continue;
    if (typeof rawProjectOwner !== 'string'
      || rawProjectOwner.length === 0
      || rawProjectOwner.trim() !== rawProjectOwner) {
      return null;
    }
    projectOwners.add(rawProjectOwner);
  }

  if (projectOwners.size > 1) return null;
  const projectOwner = projectOwners.values().next().value ?? null;
  if (dataSafetyOwner && projectOwner && dataSafetyOwner !== projectOwner) return null;

  return dataSafetyOwner ?? projectOwner;
}
export function emptyDataSafetyMetadataRestoreCounts(): DataSafetyMetadataRestoreCounts {
  return {
    projectCursors: 0,
    lastSyncTime: 0,
    replayLog: 0,
    lastWriteExplain: 0,
    taskTombstones: 0,
    connectionTombstones: 0,
  };
}

export function readStageCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function readMetadataCounts(value: unknown): DataSafetyMetadataRestoreCounts {
  if (!value || typeof value !== 'object') return emptyDataSafetyMetadataRestoreCounts();
  const record = value as Record<string, unknown>;
  return {
    projectCursors: readStageCount(record['projectCursors']),
    lastSyncTime: readStageCount(record['lastSyncTime']),
    replayLog: readStageCount(record['replayLog']),
    lastWriteExplain: readStageCount(record['lastWriteExplain']),
    taskTombstones: readStageCount(record['taskTombstones']),
    connectionTombstones: readStageCount(record['connectionTombstones']),
  };
}
