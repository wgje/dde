import {
  compareOfflineSyncCommandOrder,
  type HybridLogicalClock,
  type JsonObject,
  type JsonValue,
  type OfflineSyncCommandEnvelope,
} from './offline-sync-command-envelope';

export interface OfflineSyncFieldVersion {
  readonly logicalClock: HybridLogicalClock;
  readonly deviceId: string;
  readonly operationId: string;
  /** Full accepted command retained so later conflicts can preserve both sides. */
  readonly command?: OfflineSyncCommandEnvelope;
}

export interface OfflineSyncTombstone {
  readonly logicalClock: HybridLogicalClock;
  readonly deviceId: string;
  readonly operationId: string;
  /** Full delete command retained as durable tombstone evidence. */
  readonly command?: OfflineSyncCommandEnvelope;
}

export interface OfflineSyncProjectionState {
  readonly fields: JsonObject;
  readonly fieldVersions: Readonly<Record<string, OfflineSyncFieldVersion>>;
  readonly tombstone?: OfflineSyncTombstone;
  /** An edit in a witnessed deletion interval must not dispatch as a new cloud write. */
  readonly taskReplayHolds?: readonly string[];
  readonly taskHistoryUnverified?: boolean;
  /** Operation suffix anchored by a locally witnessed task creation. */
  readonly taskHistory?: {
    readonly creationId?: string;
    readonly checkpoint?: {
      readonly fields: JsonObject;
      readonly fieldVersions: Readonly<Record<string, OfflineSyncFieldVersion>>;
      readonly frontier: OfflineSyncFieldVersion;
    };
    readonly operationIds: readonly string[];
  };
  /** Lifecycle order stays available even when restore changes no fields. */
  readonly restoreVersion?: OfflineSyncFieldVersion;
}

export interface OfflineSyncConflictEvidence {
  readonly entityId: string;
  readonly field?: string;
  readonly losingOperationId: string;
  readonly winningOperationId: string;
  readonly losingValue?: JsonValue;
  readonly winningValue?: JsonValue;
  /** Full operation snapshots for forensic export/replay, not just the winner/loser IDs. */
  readonly losingCommand?: OfflineSyncCommandEnvelope;
  readonly winningCommand?: OfflineSyncCommandEnvelope;
  readonly losingVersion: OfflineSyncFieldVersion;
  readonly winningVersion: OfflineSyncFieldVersion;
  readonly reason: 'older-field-write' | 'tombstone-wins' | 'edit-blocked-by-tombstone' | 'restore-wins'
    | 'restore-supersedes-command';
}

export interface OfflineSyncReconcileResult {
  readonly state: OfflineSyncProjectionState;
  readonly appliedFields: readonly string[];
  readonly applied: boolean;
  readonly evidence: readonly OfflineSyncConflictEvidence[];
  readonly historyIncomplete?: boolean;
}

function commandVersion(command: OfflineSyncCommandEnvelope): OfflineSyncFieldVersion {
  return {
    logicalClock: command.logicalClock,
    deviceId: command.deviceId,
    operationId: command.operationId,
    command,
  };
}

function compareVersion(
  left: OfflineSyncFieldVersion,
  right: OfflineSyncFieldVersion,
): number {
  return compareOfflineSyncCommandOrder(left, right);
}

function isDeleteCommand(command: OfflineSyncCommandEnvelope): boolean {
  return command.command.endsWith('.delete') || command.command.endsWith('.permanently_delete');
}

function isRestoreCommand(command: OfflineSyncCommandEnvelope): boolean {
  return command.command.endsWith('.restore');
}

function cloneFields(fields: JsonObject): Record<string, JsonValue> {
  return { ...fields };
}

function cloneFieldVersions(
  versions: Readonly<Record<string, OfflineSyncFieldVersion>>,
): Record<string, OfflineSyncFieldVersion> {
  return { ...versions };
}

export function createEmptyOfflineSyncProjectionState(
  fields: JsonObject = {},
): OfflineSyncProjectionState {
  return { fields, fieldVersions: {} };
}

/**
 * Apply one command deterministically. Older arrivals are retained as evidence,
 * while a tombstone blocks ordinary edits until an explicit restore command.
 */
function evidenceForLifecycle(
  command: OfflineSyncCommandEnvelope,
  reason: OfflineSyncConflictEvidence['reason'],
  winner: OfflineSyncFieldVersion,
  losingValue?: JsonValue,
  winningValue?: JsonValue,
): OfflineSyncConflictEvidence {
  return {
    entityId: command.entityId,
    losingOperationId: command.operationId,
    winningOperationId: winner.operationId,
    losingValue,
    winningValue,
    losingCommand: command,
    winningCommand: winner.command,
    losingVersion: commandVersion(command),
    winningVersion: winner,
    reason,
  };
}

function evidenceForFieldReplacement(
  entityId: string,
  field: string,
  losingVersion: OfflineSyncFieldVersion,
  winningCommand: OfflineSyncCommandEnvelope,
  losingValue: JsonValue | undefined,
  winningValue?: JsonValue,
): OfflineSyncConflictEvidence {
  return {
    entityId,
    field,
    losingOperationId: losingVersion.operationId,
    winningOperationId: winningCommand.operationId,
    losingValue,
    winningValue,
    losingCommand: losingVersion.command,
    winningCommand,
    losingVersion,
    winningVersion: commandVersion(winningCommand),
    reason: 'older-field-write',
  };
}

function reconcileDeleteCommand(
  current: OfflineSyncProjectionState,
  command: OfflineSyncCommandEnvelope,
  incomingVersion: OfflineSyncFieldVersion,
): OfflineSyncReconcileResult {
  if (current.tombstone && compareVersion(incomingVersion, current.tombstone) <= 0) {
    return {
      state: current,
      appliedFields: [],
      applied: false,
      evidence: [evidenceForLifecycle(command, 'older-field-write', current.tombstone)],
    };
  }
  const evidence = Object.entries(current.fieldVersions).map(([field, version]) =>
    evidenceForFieldReplacement(
      command.entityId,
      field,
      version,
      command,
      current.fields[field],
      undefined,
    ),
  );
  return {
    state: { ...current, tombstone: incomingVersion },
    appliedFields: [],
    applied: true,
    evidence,
  };
}

function reconcileTombstonedCommand(
  current: OfflineSyncProjectionState,
  command: OfflineSyncCommandEnvelope,
): OfflineSyncReconcileResult | null {
  if (!current.tombstone || isRestoreCommand(command)) return null;
  return {
    state: current,
    appliedFields: [],
    applied: false,
    evidence: [evidenceForLifecycle(command, 'edit-blocked-by-tombstone', current.tombstone)],
  };
}

function reconcileRestoreCommand(
  current: OfflineSyncProjectionState,
  command: OfflineSyncCommandEnvelope,
  incomingVersion: OfflineSyncFieldVersion,
): OfflineSyncReconcileResult | null {
  if (!current.tombstone || compareVersion(incomingVersion, current.tombstone) > 0) return null;
  return {
    state: current,
    appliedFields: [],
    applied: false,
    evidence: [evidenceForLifecycle(command, 'tombstone-wins', current.tombstone)],
  };
}

interface FieldPatchResult {
  readonly fields: Record<string, JsonValue>;
  readonly fieldVersions: Record<string, OfflineSyncFieldVersion>;
  readonly appliedFields: readonly string[];
  readonly evidence: readonly OfflineSyncConflictEvidence[];
  readonly historyIncomplete?: boolean;
}

function applyFieldPatch(
  current: OfflineSyncProjectionState,
  command: OfflineSyncCommandEnvelope,
  incomingVersion: OfflineSyncFieldVersion,
): FieldPatchResult {
  const fields = cloneFields(current.fields);
  const fieldVersions = cloneFieldVersions(current.fieldVersions);
  const evidence: OfflineSyncConflictEvidence[] = [];
  const appliedFields: string[] = [];
  for (const [field, value] of Object.entries(command.normalizedResultPatch)) {
    const previousVersion = fieldVersions[field];
    if (previousVersion && compareVersion(incomingVersion, previousVersion) <= 0) {
      evidence.push({
        entityId: command.entityId,
        field,
        losingOperationId: command.operationId,
        winningOperationId: previousVersion.operationId,
        losingValue: value,
        winningValue: fields[field],
        losingCommand: command,
        winningCommand: previousVersion.command,
        losingVersion: incomingVersion,
        winningVersion: previousVersion,
        reason: 'older-field-write',
      });
      continue;
    }
    if (previousVersion) {
      evidence.push(evidenceForFieldReplacement(
        command.entityId,
        field,
        previousVersion,
        command,
        fields[field],
        value,
      ));
    }
    fields[field] = value;
    fieldVersions[field] = incomingVersion;
    appliedFields.push(field);
  }
  return { fields, fieldVersions, appliedFields, evidence };
}

/** Replay a complete command suffix against its checkpoint in business order. */
export function replayOfflineSyncProjection(
  checkpoint: OfflineSyncProjectionState,
  commands: readonly OfflineSyncCommandEnvelope[],
): Pick<OfflineSyncReconcileResult, 'state' | 'evidence'> {
  let state = checkpoint;
  const evidence: OfflineSyncConflictEvidence[] = [];
  for (const command of [...commands].sort(compareOfflineSyncCommandOrder)) {
    const result = reconcileOfflineSyncCommand(state, command);
    state = result.state;
    for (const item of result.evidence) evidence.push(item);
  }
  return { state, evidence };
}

export function reconcileOfflineSyncCommand(
  current: OfflineSyncProjectionState,
  command: OfflineSyncCommandEnvelope,
): OfflineSyncReconcileResult {
  const incomingVersion = commandVersion(command);
  const deleting = isDeleteCommand(command);
  const restoring = isRestoreCommand(command);
  if ((deleting || restoring) && current.restoreVersion
    && compareVersion(incomingVersion, current.restoreVersion) <= 0) {
    return {
      state: current,
      appliedFields: [],
      applied: false,
      evidence: [evidenceForLifecycle(command, 'restore-supersedes-command', current.restoreVersion)],
    };
  }
  if (deleting) return reconcileDeleteCommand(current, command, incomingVersion);
  const blocked = reconcileTombstonedCommand(current, command);
  if (blocked) return blocked;
  const blockedRestore = reconcileRestoreCommand(current, command, incomingVersion);
  if (blockedRestore) return blockedRestore;

  const patch = applyFieldPatch(current, command, incomingVersion);
  const restoreEvidence = restoring && current.tombstone
    ? [{
      entityId: command.entityId,
      losingOperationId: current.tombstone.operationId,
      winningOperationId: command.operationId,
      losingCommand: current.tombstone.command,
      winningCommand: command,
      losingVersion: current.tombstone,
      winningVersion: incomingVersion,
      reason: 'restore-wins' as const,
    }]
    : [];
  return {
    state: {
      ...(current.taskReplayHolds === undefined ? {} : { taskReplayHolds: current.taskReplayHolds }),
      ...(current.taskHistoryUnverified === undefined ? {} : { taskHistoryUnverified: current.taskHistoryUnverified }),
      fields: patch.fields,
      fieldVersions: patch.fieldVersions,
      ...(restoring ? { restoreVersion: incomingVersion } : current.restoreVersion
        ? { restoreVersion: current.restoreVersion }
        : {}),
    },
    appliedFields: patch.appliedFields,
    applied: patch.appliedFields.length > 0 || restoring,
    evidence: [...patch.evidence, ...restoreEvidence],
  };
}
