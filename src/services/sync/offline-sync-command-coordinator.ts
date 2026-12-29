import {
  compareOfflineSyncCommandOrder,
  createOfflineSyncCommand,
  type CreateOfflineSyncCommandInput,
  type OfflineSyncCommandEnvelope,
  type JsonObject,
  type HybridLogicalClock,
} from './offline-sync-command-envelope';
import {
  createEmptyOfflineSyncProjectionState,
  reconcileOfflineSyncCommand,
  replayOfflineSyncProjection,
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
      const arrival = reconcileOfflineSyncCommand(current, command);
      const reconcile = await this.reconcileTaskHistory(current, command, arrival, existing === null);
      const persistedProjectionVersion = (existing?.version ?? projectionVersion ?? 0)
        + (reconcile.applied ? 1 : 0);
      // Correcting the local projection is separate from changing remote replay eligibility.
      const retainedLocalHold = reconcile.state.taskReplayHolds?.includes(command.operationId) === true;
      const settledCommand: OfflineSyncCommandEnvelope = arrival.applied || retainedLocalHold || reconcile.historyIncomplete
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

  private async reconcileTaskHistory(
    current: OfflineSyncProjectionState,
    incoming: OfflineSyncCommandEnvelope,
    arrival: OfflineSyncReconcileResult,
    firstProjection: boolean,
  ): Promise<OfflineSyncReconcileResult> {
    const history = current.taskHistory;
    if (!history) {
      const selfContainedCreate = firstProjection && incoming.command === 'task.create'
        && Object.keys(current.fields).every(field => Object.hasOwn(incoming.normalizedResultPatch, field));
      if (!selfContainedCreate) return arrival;
      return { ...arrival, state: { ...arrival.state,
        taskHistory: { creationId: incoming.operationId, operationIds: [incoming.operationId] },
      } };
    }
    const checkpoint = history.checkpoint;
    if (!Array.isArray(history.operationIds) || (!checkpoint && history.operationIds[0] !== history.creationId)
      || history.operationIds.some(id => typeof id !== 'string' || id.length === 0)
      || new Set(history.operationIds).size !== history.operationIds.length) {
      return { ...arrival, state: { ...arrival.state, taskHistory: history, taskHistoryUnverified: true }, historyIncomplete: true };
    }
    if (checkpoint && compareOfflineSyncCommandOrder(incoming, checkpoint.frontier) <= 0) {
      // The pull supplies field values, but it cannot adjudicate an older lifecycle interval.
      return { ...arrival, applied: false, appliedFields: [], historyIncomplete: true, state: { ...current,
        taskReplayHolds: [...new Set([...(current.taskReplayHolds ?? []), incoming.operationId])].sort(),
      } };
    }
    if (history.operationIds.includes(incoming.operationId)) return arrival;
    const nextHistory = { ...history, operationIds: [...history.operationIds, incoming.operationId] };
    if (!current.tombstone && !current.restoreVersion && !isLifecycleCommand(incoming)) {
      return { ...arrival, state: { ...arrival.state, taskHistory: nextHistory } };
    }

    const commands = await this.readTaskHistory(incoming, history);
    if (!commands) {
      return { ...arrival, state: { ...arrival.state, taskHistory: nextHistory, taskHistoryUnverified: true }, historyIncomplete: true };
    }
    const anchor = checkpoint?.frontier ?? commands[0];
    const suffix = checkpoint ? commands : commands.slice(1);
    if (compareOfflineSyncCommandOrder(incoming, anchor) <= 0
      || suffix.some(command => compareOfflineSyncCommandOrder(command, anchor) <= 0)) {
      // Keep the witnessed history and current projection so a later complete
      // remote checkpoint can verify it without an older command leaking in.
      return { ...arrival, applied: false, appliedFields: [],
        state: { ...current, taskHistory: history, taskHistoryUnverified: true }, historyIncomplete: true };
    }
    const rebuilt = replayOfflineSyncProjection(checkpoint ?? createEmptyOfflineSyncProjectionState(), [...commands, incoming]);
    const appliedFields = Object.keys(rebuilt.state.fieldVersions).filter(field =>
      current.fieldVersions[field]?.operationId !== rebuilt.state.fieldVersions[field].operationId);
    const removedFields = Object.keys(current.fieldVersions).filter(field =>
      !Object.hasOwn(rebuilt.state.fieldVersions, field));
    const rebuiltHolds = rebuilt.evidence.filter(item => item.reason === 'edit-blocked-by-tombstone')
      .map(item => item.losingOperationId);
    const indexedOperations = new Set(nextHistory.operationIds);
    const olderHolds = current.taskReplayHolds?.filter(id => !indexedOperations.has(id)) ?? [];
    const taskReplayHolds = [...new Set([...olderHolds, ...rebuiltHolds])].sort();
    const changed = appliedFields.length > 0 || removedFields.length > 0
      || current.tombstone?.operationId !== rebuilt.state.tombstone?.operationId
      || current.restoreVersion?.operationId !== rebuilt.state.restoreVersion?.operationId;
    return {
      state: { ...rebuilt.state, taskHistory: nextHistory, taskReplayHolds },
      applied: changed,
      appliedFields: [...appliedFields, ...removedFields],
      evidence: [...arrival.evidence, ...rebuilt.evidence.filter(item =>
        item.winningOperationId === incoming.operationId || item.losingOperationId === incoming.operationId)],
    };
  }

  private async readTaskHistory(
    incoming: OfflineSyncCommandEnvelope,
    history: NonNullable<OfflineSyncProjectionState['taskHistory']>,
  ): Promise<OfflineSyncCommandEnvelope[] | undefined> {
    const commands: OfflineSyncCommandEnvelope[] = [];
    for (const id of history.operationIds) {
      const record = await this.store.getCommand<OfflineSyncCommandEnvelope>(incoming.ownerUserId, id);
      const command = record?.command;
      if (!command || command.operationId !== id || command.ownerUserId !== incoming.ownerUserId
        || command.entityId !== incoming.entityId || command.entityType !== incoming.entityType) {
        return undefined;
      }
      commands.push(command);
    }
    if (!history.checkpoint && (commands[0]?.operationId !== history.creationId || commands[0]?.command !== 'task.create')) {
      return undefined;
    }
    return commands;
  }
}

function isLifecycleCommand(command: OfflineSyncCommandEnvelope): boolean {
  return command.command === 'task.delete' || command.command === 'task.permanently_delete'
    || command.command === 'task.restore';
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
  const decisionReasons: string[] = reconcile.evidence.map(item => item.reason);
  if (reconcile.historyIncomplete) decisionReasons.push('task-history-incomplete');
  const conflictDecision = decisionReasons.join(',') || undefined;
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
