import {
  buildDataSafetyExportPackage,
  type DataSafetyEntityRecord,
  type DataSafetyExportPackage,
  type DataSafetyLastWriteExplain,
  type DataSafetyLocalDataSnapshot,
  type DataSafetyLocalStateSnapshot,
  type DataSafetyReplayEntry,
  type DataSafetySyncSnapshot,
  type DataSafetyAppSnapshot,
} from '../data-safety-package';
import type { BackupData } from '../../../supabase/functions/_shared/backup-utils';
import {
  createOfflineCommandStore,
  validateOfflineCommandStoreRestorePayload,
  type OfflineCommandStore,
  type OfflineCommandRecord,
  OfflineCommandStoreExport,
  OfflineConflictEvidenceRecord,
  OfflineProjectionRecord,
  OfflineAuditRecord,
} from './offline-command-store';
import type {
  OfflineSyncCommandEnvelope,
  OfflineSyncCommandStatus,
} from './offline-sync-command-envelope';

const OFFLINE_COMMAND_STORE_META_KEY = 'offlineCommandStore';

type JsonRecord = Record<string, unknown>;

export interface BuildOfflineCommandDataSafetyPackageInput<TProjection = unknown> {
  readonly storeExport: OfflineCommandStoreExport<OfflineSyncCommandEnvelope, TProjection>;
  readonly exportedAt: string;
  readonly ownerUserId: string;
  readonly app: DataSafetyAppSnapshot;
  readonly syncSnapshot: DataSafetySyncSnapshot;
  readonly localData?: DataSafetyLocalDataSnapshot;
  readonly localState?: Partial<DataSafetyLocalStateSnapshot>;
  readonly replayLog?: DataSafetyReplayEntry[];
  readonly lastWriteExplain?: DataSafetyLastWriteExplain | null;
}

export function buildOfflineCommandDataSafetyPackage<TProjection = unknown>(
  input: BuildOfflineCommandDataSafetyPackageInput<TProjection>,
): DataSafetyExportPackage {
  assertStoreOwner(input.storeExport, input.ownerUserId);
  const localData = mergeProjectionData(input.localData, input.storeExport.projections, input.storeExport);
  const localState = mergeLocalState(input.localState);
  const replayLog = [
    ...(input.replayLog ?? []),
    ...buildCommandReplayEntries(input.storeExport.commands),
    ...buildAuditReplayEntries(input.storeExport.audits, input.storeExport.commands),
    ...buildConflictReplayEntries(input.storeExport.conflictEvidence ?? []),
  ];

  return buildDataSafetyExportPackage({
    exportedAt: input.exportedAt,
    ownerUserId: input.ownerUserId,
    app: input.app,
    localData,
    localState,
    syncSnapshot: input.syncSnapshot,
    replayLog,
    lastWriteExplain: input.lastWriteExplain,
  });
}

/**
 * Recover the complete command-store payload without asking the legacy restore
 * adapter to understand the new stores. The caller can feed this payload back
 * into OfflineCommandStore after the primary package restore succeeds.
 */
export function hasEmbeddedOfflineCommandStoreExport(pkg: DataSafetyExportPackage): boolean {
  const localData = pkg?.localData;
  if (!isRecord(localData)) return false;
  const meta = isRecord(localData.meta) ? localData.meta : null;
  return meta !== null && Object.prototype.hasOwnProperty.call(meta, OFFLINE_COMMAND_STORE_META_KEY);
}

export async function restoreOfflineCommandStoreFromPackage(
  pkg: DataSafetyExportPackage,
  store: OfflineCommandStore = createOfflineCommandStore(),
): Promise<boolean> {
  const payload = await preflightOfflineCommandStoreFromPackage(pkg, store);
  if (!payload) return false;
  const fixedOwnerUserId = payload.ownerUserId;
  await store.restoreOwner(payload, fixedOwnerUserId);
  return true;
}

export async function preflightOfflineCommandStoreFromPackage(
  pkg: DataSafetyExportPackage,
  store: OfflineCommandStore = createOfflineCommandStore(),
): Promise<OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown> | null> {
  const payload = extractOfflineCommandStoreExportForRestore(pkg);
  if (!payload) {
    if (hasEmbeddedOfflineCommandStoreExport(pkg)) {
      throw new Error('Embedded offline command store export is malformed or owner-mismatched');
    }
    return null;
  }
  const fixedOwnerUserId = payload.ownerUserId;
  await store.preflightRestoreOwner(payload, fixedOwnerUserId);
  return payload;
}

export function extractOfflineCommandStoreExportFromBackup(
  backup: BackupData | null | undefined,
  ownerUserId: string,
): OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown> | undefined {
  const raw = backup?.localState?.dataSafety?.offlineCommandStore;
  if (raw === undefined) return undefined;
  return validateOfflineCommandStoreRestorePayload(
    raw as OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown>,
    ownerUserId,
  );
}

export async function preflightOfflineCommandStoreFromBackup(
  backup: BackupData | null | undefined,
  ownerUserId: string,
  store: OfflineCommandStore = createOfflineCommandStore(),
): Promise<void> {
  const payload = extractOfflineCommandStoreExportFromBackup(backup, ownerUserId);
  if (!payload) return;
  await store.preflightRestoreOwner(payload, payload.ownerUserId);
}

export function extractOfflineCommandStoreExportForRestore(
  pkg: DataSafetyExportPackage,
): OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown> | null {
  const expectedOwnerUserId = pkg?.ownerUserId;
  const localData = pkg?.localData;
  if (!isRecord(localData)) return null;
  const meta = isRecord(localData.meta) ? localData.meta : null;
  const value = meta?.[OFFLINE_COMMAND_STORE_META_KEY];
  if (!isRecord(value) || value.schemaVersion !== 1) return null;
  if (value.ownerUserId !== expectedOwnerUserId) return null;
  if (!Array.isArray(value.projections)
    || !Array.isArray(value.commands)
    || !Array.isArray(value.audits)
    || !Array.isArray(value.quarantine)
    || (value.conflictEvidence !== undefined && !Array.isArray(value.conflictEvidence))) {
    return null;
  }
  let validated: OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown> | null = null;
  try {
    validated = validateOfflineCommandStoreRestorePayload(
      value as unknown as OfflineCommandStoreExport<OfflineSyncCommandEnvelope, unknown>,
      expectedOwnerUserId,
    );
  } catch {
    // The extraction API uses null to let the bridge report a fixed owner-safe failure.
    validated = null;
  }
  return validated;
}

function assertStoreOwner<TProjection>(
  storeExport: OfflineCommandStoreExport<OfflineSyncCommandEnvelope, TProjection>,
  ownerUserId: string,
): void {
  if (storeExport.ownerUserId !== ownerUserId) {
    throw new Error('Offline command data-safety owner mismatch');
  }
  const businessRecords = [
    ...storeExport.projections,
    ...storeExport.commands,
    ...storeExport.audits,
    ...(storeExport.conflictEvidence ?? []),
  ];
  if (businessRecords.some(record => record.ownerUserId !== ownerUserId)) {
    throw new Error('Offline command data-safety record owner mismatch');
  }
  if (storeExport.quarantine.some(record => record.ownerUserId !== null
    && record.ownerUserId !== ownerUserId)) {
    throw new Error('Offline command data-safety quarantine owner mismatch');
  }
}

function mergeProjectionData<TProjection>(
  existing: DataSafetyLocalDataSnapshot | undefined,
  projections: readonly OfflineProjectionRecord<TProjection>[],
  storeExport: OfflineCommandStoreExport<OfflineSyncCommandEnvelope, TProjection>,
): DataSafetyLocalDataSnapshot {
  const base: DataSafetyLocalDataSnapshot = existing ?? {
    projects: [],
    tasks: [],
    connections: [],
    syncCursors: [],
  };
  const byType = new Map<string, DataSafetyEntityRecord[]>();
  byType.set('project', [...base.projects]);
  byType.set('task', [...base.tasks]);
  byType.set('connection', [...base.connections]);

  for (const projection of projections) {
    const bucket = byType.get(projection.entityType);
    if (!bucket) continue;
    const index = bucket.findIndex(item => item.id === projection.entityId);
    // A projection is field-LWW evidence, not a complete domain entity. Never
    // synthesize an authoritative task/project/connection when no local row exists.
    if (index < 0) continue;
    const entity = toEntityRecord(projection, bucket[index]);
    if (entity) bucket[index] = entity;
  }

  const existingMeta = isRecord(base.meta) ? base.meta : { legacyMeta: base.meta };
  return {
    ...base,
    projects: byType.get('project') ?? [],
    tasks: byType.get('task') ?? [],
    connections: byType.get('connection') ?? [],
    meta: { ...existingMeta, [OFFLINE_COMMAND_STORE_META_KEY]: storeExport },
  };
}

function toEntityRecord<TProjection>(
  projection: OfflineProjectionRecord<TProjection>,
  existing: DataSafetyEntityRecord,
): DataSafetyEntityRecord | null {
  const patch = parseProjectionEntityPatch(projection);
  if (!patch) return null;
  const record: JsonRecord = {
    ...existing,
    ...patch.fields,
    id: projection.entityId,
    updatedAt: projection.updatedAt,
  };
  if (patch.tombstoned) record.deleted = true;
  return record as DataSafetyEntityRecord;
}

function parseProjectionEntityPatch<TProjection>(
  projection: OfflineProjectionRecord<TProjection>,
): { fields: JsonRecord; tombstoned: boolean } | null {
  if (!isRecord(projection.value)) return null;
  const value = projection.value;
  const hasProjectionWrapper = Object.prototype.hasOwnProperty.call(value, 'fields')
    || Object.prototype.hasOwnProperty.call(value, 'fieldVersions')
    || Object.prototype.hasOwnProperty.call(value, 'restoreVersion');
  if (!hasProjectionWrapper) {
    return { fields: value, tombstoned: projection.tombstone === true };
  }
  if (!isRecord(value['fields']) || !isRecord(value['fieldVersions'])) return null;
  return {
    fields: value['fields'],
    tombstoned: projection.tombstone === true
      || (projection.tombstone === undefined
        && value['tombstone'] !== undefined
        && value['tombstone'] !== null),
  };
}

function mergeLocalState(
  existing: Partial<DataSafetyLocalStateSnapshot> | undefined,
): DataSafetyLocalStateSnapshot {
  // Offline commands are replayed only from the embedded command store. They
  // must never be projected into the legacy RetryQueue/action-review formats:
  // that would duplicate replay and route task.update/task.delete through the
  // old generic entity handler.
  const retryQueue = [...(existing?.retryQueue ?? [])];
  // Keep the legacy conflict restore contract strict: quarantine and the new
  // command-store evidence are carried in meta/replayLog, not masqueraded as
  // legacy ConflictRecord values.
  const conflicts = [...(existing?.conflicts ?? [])];
  return {
    // Preserve additive recovery/evidence fields and keep every legacy queue unchanged.
    ...existing,
    retryQueue,
    legacyRetryReview: existing?.legacyRetryReview ?? [],
    actionQueue: existing?.actionQueue ?? [],
    deadLetters: existing?.deadLetters ?? [],
    conflicts,
    taskTombstones: existing?.taskTombstones ?? [],
    connectionTombstones: existing?.connectionTombstones ?? [],
    offlineSnapshots: existing?.offlineSnapshots ?? null,
  };
}

function buildCommandReplayEntries(
  commands: readonly OfflineCommandRecord<OfflineSyncCommandEnvelope>[],
): DataSafetyReplayEntry[] {
  return commands
    .filter(command => command.status === 'acked' || command.status === 'superseded')
    .map(command => {
      const envelope = command.command;
      const status = envelope.remoteResult?.decision ?? command.status;
      return {
        operationId: envelope.operationId,
        entityType: toDataSafetyEntityType(envelope.entityType),
        entityId: envelope.entityId,
        operation: envelope.command,
        sourceUserId: envelope.ownerUserId,
        localCommittedAt: parseTimestamp(envelope.createdAtIso),
        baseUpdatedAt: envelope.baseUpdatedAt ?? null,
        queue: { enteredRetryQueue: false, retryCount: 0 },
        rpc: {
          status,
          decision: envelope.remoteResult?.decision,
          rawResponse: envelope.remoteResult?.rawResponse,
        },
        lww: toLwwDecision(command.status),
        lastSyncTime: { before: null, after: null, advanced: false },
      };
    });
}

function buildAuditReplayEntries(
  audits: readonly OfflineAuditRecord[],
  commands: readonly OfflineCommandRecord<OfflineSyncCommandEnvelope>[],
): DataSafetyReplayEntry[] {
  const commandIds = new Set(commands.map(command => command.operationId));
  return audits
    .filter(audit => !commandIds.has(audit.operationId))
    .map(audit => ({
      operationId: audit.operationId,
      entityType: toDataSafetyEntityType(audit.entityType),
      entityId: audit.entityId,
      operation: audit.operation,
      sourceUserId: audit.ownerUserId,
      localCommittedAt: parseTimestamp(audit.localTimestamp),
      baseUpdatedAt: audit.updatedAtBaseline ?? null,
      queue: { enteredRetryQueue: false, retryCount: 0 },
      rpc: { status: audit.queueResult ?? 'audit-only', decision: audit.conflictDecision },
      lww: { decision: 'unknown', reason: audit.conflictDecision ?? 'audit-only' },
      lastSyncTime: { before: null, after: audit.lastSyncTimeEffect ?? null, advanced: audit.lastSyncTimeEffect !== undefined },
    }));
}

function buildConflictReplayEntries(
  records: readonly OfflineConflictEvidenceRecord[],
): DataSafetyReplayEntry[] {
  return records.map(record => {
    const evidence = isRecord(record.evidence) ? record.evidence : { evidence: record.evidence };
    const reason = typeof evidence['reason'] === 'string' ? evidence['reason'] : 'conflict-evidence-retained';
    const losingCommand = isRecord(evidence['losingCommand']) ? evidence['losingCommand'] : null;
    const losingValue = evidence['losingValue'];
    const winningValue = evidence['winningValue'];
    return {
      operationId: record.conflictId,
      entityType: toDataSafetyEntityType(record.entityType),
      entityId: record.entityId,
      operation: 'conflict-evidence',
      sourceUserId: record.ownerUserId,
      localCommittedAt: parseTimestamp(record.capturedAt),
      baseUpdatedAt: typeof losingCommand?.['baseUpdatedAt'] === 'string' ? losingCommand['baseUpdatedAt'] : null,
      queue: { enteredRetryQueue: false, retryCount: 0 },
      rpc: {
        status: 'conflict-evidence-retained',
        decision: 'preserved-both-versions',
        raw: record.evidence,
      },
      lww: { decision: 'unknown', reason },
      lastSyncTime: { before: null, after: null, advanced: false },
      conflict: {
        status: 'conflict-detected',
        reason,
        localSnapshot: {
          operationId: record.losingOperationId,
          command: losingCommand,
          value: losingValue,
        },
        remoteSnapshot: {
          operationId: record.winningOperationId,
          command: evidence['winningCommand'],
          value: winningValue,
        },
      },
    };
  });
}

function toDataSafetyEntityType(entityType: string): string {
  if (entityType === 'black_box_entry') return 'blackbox';
  if (entityType === 'focus_routine') return 'focus-session';
  return entityType;
}

function toLwwDecision(status: OfflineSyncCommandStatus) {
  if (status === 'acked') return { decision: 'local-applied' as const, reason: 'offline-command-acked' };
  if (status === 'rejected') return { decision: 'blocked' as const, reason: 'offline-command-rejected' };
  if (status === 'superseded') return { decision: 'blocked' as const, reason: 'offline-command-superseded' };
  return { decision: 'unknown' as const, reason: `offline-command-${status}` };
}

function parseTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
