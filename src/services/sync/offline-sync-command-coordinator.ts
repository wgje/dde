import {
  createOfflineSyncCommand,
  type CreateOfflineSyncCommandInput,
  type OfflineSyncCommandEnvelope,
  type JsonObject,
  type HybridLogicalClock,
} from './offline-sync-command-envelope';
import {
  createEmptyOfflineSyncProjectionState,
  reconcileOfflineSyncCommand,
  type OfflineSyncProjectionState,
  type OfflineSyncFieldVersion,
  type OfflineSyncReconcileResult,
  type OfflineSyncConflictEvidence,
} from './offline-sync-reconcile-policy';
import {
  createOfflineProjectionKey,
  type OfflineCommandStore,
  type OfflineCommandStoreWrite,
  type OfflineProjectionRecord,
} from './offline-command-store';
import { createDerivedSyncOperationId } from '../../utils/sync-operation-id';

const MAX_PROJECTION_COMMIT_ATTEMPTS = 3;

export interface CommitOfflineSyncCommandInput {
  readonly command: CreateOfflineSyncCommandInput;
  readonly initialProjection?: JsonObject;
  readonly projectionVersion?: number;
  readonly nowIso?: string;
}

export interface CommitOfflineSyncCommandResult {
  readonly persistence: 'written' | 'already-recorded';
  readonly command: OfflineSyncCommandEnvelope;
  readonly reconcile: OfflineSyncReconcileResult;
  readonly persistedProjectionVersion: number;
}

export interface OfflineSyncCommandCoordinatorOptions {
  readonly store: OfflineCommandStore;
  readonly now?: () => string;
}

/**
 * Local-first command boundary. It never performs network I/O: callers can
 * hand the returned envelope to an existing RetryQueue/ActionQueue adapter.
 */
export class OfflineSyncCommandCoordinator {
  private readonly store: OfflineCommandStore;
  private readonly now: () => string;

  constructor(options: OfflineSyncCommandCoordinatorOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async commit(input: CommitOfflineSyncCommandInput): Promise<CommitOfflineSyncCommandResult> {
    return this.commitEnvelope(
      createOfflineSyncCommand(input.command),
      input.initialProjection,
      input.projectionVersion,
      input.nowIso,
    );
  }

  async commitEnvelope(
    command: OfflineSyncCommandEnvelope,
    initialProjection: JsonObject = command.normalizedResultPatch,
    projectionVersion?: number,
    nowIso?: string,
  ): Promise<CommitOfflineSyncCommandResult> {
    const projectionKey = createOfflineProjectionKey(
      command.ownerUserId,
      command.entityType,
      command.entityId,
    );
    const commitNowIso = nowIso ?? this.now();
    for (let attempt = 0; attempt < MAX_PROJECTION_COMMIT_ATTEMPTS; attempt += 1) {
      const existing = await this.store.getProjection<OfflineSyncProjectionState>(
        command.ownerUserId,
        projectionKey,
      );
      const current = existing
        ? normalizeStoredProjection(existing.value)
        : createEmptyOfflineSyncProjectionState(initialProjection);
      const reconcile = reconcileOfflineSyncCommand(current, command);
      const persistedProjectionVersion = (existing?.version ?? projectionVersion ?? 0)
        + (reconcile.applied ? 1 : 0);
      const settledCommand: OfflineSyncCommandEnvelope = reconcile.applied
        ? command
        : { ...command, status: 'rejected' };

      const write = await this.store.commitLocalChange(buildOfflineCommandStoreWrite(
        settledCommand,
        reconcile,
        persistedProjectionVersion,
        commitNowIso,
        existing,
      ));
      if (write.kind === 'projection-changed') continue;

      if (write.kind === 'already-recorded') {
        const persisted = write.command;
        return {
          persistence: write.kind,
          command: { ...persisted.command, status: persisted.status },
          reconcile: {
            state: write.projection?.value ?? createEmptyOfflineSyncProjectionState(),
            applied: false,
            appliedFields: [],
            evidence: [],
          },
          persistedProjectionVersion: write.projection?.version ?? 0,
        };
      }
      return { persistence: write.kind, command: settledCommand, reconcile, persistedProjectionVersion };
    }
    throw new Error('Offline projection changed during local command commit');
  }
}
function normalizeStoredProjection(state: OfflineSyncProjectionState): OfflineSyncProjectionState {
  // Previous clients wrote the RPC's flat clocks into the same projection key.
  // Validate them before local reconciliation without rewriting the stored preimage.
  const fieldVersions = Object.fromEntries(Object.entries(state.fieldVersions).map(
    ([field, version]) => [field, normalizeStoredProjectionVersion(version)],
  ));
  return {
    ...state,
    fieldVersions,
    tombstone: state.tombstone == null ? undefined : normalizeStoredProjectionVersion(state.tombstone),
    ...(state.restoreVersion == null ? {} : { restoreVersion: normalizeStoredProjectionVersion(state.restoreVersion) }),
  };
}

function normalizeStoredProjectionVersion(value: unknown): OfflineSyncFieldVersion {
  if (value === null || typeof value !== 'object') {
    throw new Error('Invalid stored offline projection version');
  }
  const version = value as Partial<OfflineSyncFieldVersion> & Partial<HybridLogicalClock>;
  const { physicalMs, logical } = version.logicalClock ?? version;
  const { deviceId, operationId } = version;
  if (typeof physicalMs !== 'number' || !Number.isSafeInteger(physicalMs) || physicalMs < 0
    || typeof logical !== 'number' || !Number.isSafeInteger(logical) || logical < 0
    || typeof deviceId !== 'string' || !deviceId
    || typeof operationId !== 'string' || !operationId) {
    throw new Error('Invalid stored offline projection version');
  }
  return { ...version, deviceId, operationId, logicalClock: { physicalMs, logical } };
}

function buildOfflineCommandStoreWrite(
  command: OfflineSyncCommandEnvelope,
  reconcile: OfflineSyncReconcileResult,
  persistedProjectionVersion: number,
  commitNowIso: string,
  expectedProjection: OfflineProjectionRecord<OfflineSyncProjectionState> | null,
): OfflineCommandStoreWrite<OfflineSyncCommandEnvelope, OfflineSyncProjectionState> {
  const status = command.status;
  const conflictDecision = reconcile.evidence.map(item => item.reason).join(',') || undefined;
  const conflictEvidence = reconcile.evidence.map(evidence => toConflictEvidenceRecord(
    command.ownerUserId,
    evidence,
    commitNowIso,
  ));
  return {
    ownerUserId: command.ownerUserId,
    expectedProjection,
    projection: {
      ownerUserId: command.ownerUserId,
      entityType: command.entityType,
      entityId: command.entityId,
      value: reconcile.state,
      version: persistedProjectionVersion,
      updatedAt: commitNowIso,
      tombstone: reconcile.state.tombstone !== undefined,
    },
    command: {
      ownerUserId: command.ownerUserId,
      operationId: command.operationId,
      entityType: command.entityType,
      entityId: command.entityId,
      command,
      status,
      createdAt: command.createdAtIso,
      updatedAt: commitNowIso,
    },
    audit: {
      ownerUserId: command.ownerUserId,
      operationId: command.operationId,
      entityType: command.entityType,
      entityId: command.entityId,
      operation: command.command,
      localTimestamp: command.createdAtIso,
      updatedAtBaseline: command.baseUpdatedAt ?? undefined,
      queueResult: status,
      conflictDecision,
      conflictEvidenceKeys: conflictEvidence.map(item => item.key),
      lastSyncTimeEffect: 'unchanged',
    },
    conflictEvidence,
  };
}

function toConflictEvidenceRecord(
  ownerUserId: string,
  evidence: OfflineSyncConflictEvidence,
  capturedAt: string,
) {
  const conflictId = createDerivedSyncOperationId(
    evidence.losingOperationId,
    `conflict:${evidence.winningOperationId}:${evidence.field ?? '*'}:${evidence.reason}`,
  );
  return {
    ownerUserId,
    conflictId,
    entityType: evidence.losingCommand?.entityType ?? evidence.winningCommand?.entityType ?? 'unknown',
    entityId: evidence.entityId,
    losingOperationId: evidence.losingOperationId,
    winningOperationId: evidence.winningOperationId,
    evidence,
    capturedAt,
    key: `${ownerUserId}:conflict:${conflictId}`,
  };
}
