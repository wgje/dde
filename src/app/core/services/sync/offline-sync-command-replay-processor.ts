import {
  OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
  createOfflineProjectionKey,
  isOfflineTaskReplayHeld,
  type OfflineAuditRecord,
  type OfflineCommandRecord,
  type OfflineCommandReplayQuarantineEvidence,
  type OfflineCommandReplayUpdate,
  type OfflineCommandStore,
  type OfflineCommandStoreCommandStatus,
} from '../../../../services/sync/offline-command-store';
import type { OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import {
  replayOfflineSyncCommand,
  type OfflineSyncCommandReconciliationEvidence,
  type OfflineSyncCommandReplayOptions,
  type OfflineSyncCommandReplayResult,
} from './offline-sync-command-replay-adapter';
import { OfflineSyncReplayDependencyFrontier } from './offline-sync-replay-dependency-frontier';
import type { RetryOperationHandler } from './retry-queue.types';

export interface OfflineSyncReplayProcessorOptions {
  readonly store: OfflineCommandStore;
  readonly ownerUserId: string;
  readonly handler: RetryOperationHandler;
  readonly replayOptions?: Omit<
    OfflineSyncCommandReplayOptions,
    'quarantineUnsupported' | 'beforeDispatch' | 'isCurrent'
  >;
  readonly now?: () => string;
  /** Runtime owner/lease fence checked around every async replay boundary. */
  readonly isCurrent?: () => boolean;
}

export interface OfflineSyncReplayDrainResult {
  readonly attempted: number;
  readonly acked: number;
  readonly rejected: number;
  readonly unknown: number;
  readonly unsupported: number;
}

type PersistedReplayFields = Omit<
  OfflineCommandReplayUpdate,
  'ownerUserId' | 'operationId' | 'status' | 'updatedAt'
>;

type PendingQuarantine = {
  readonly reason: string;
  readonly raw: unknown;
  readonly key: string;
};

/**
 * Drains the durable command store through the existing guarded replay seam.
 * Dependencies release only after the parent ACK is durably recorded for the
 * same owner; malformed or foreign envelopes never reach the remote dispatch.
 */
export class OfflineSyncCommandReplayProcessor {
  private readonly options: OfflineSyncReplayProcessorOptions;
  private readonly now: () => string;

  constructor(options: OfflineSyncReplayProcessorOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async drain(): Promise<OfflineSyncReplayDrainResult> {
    const result = { attempted: 0, acked: 0, rejected: 0, unknown: 0, unsupported: 0 };
    if (!this.isCurrent()) return result;
    const candidates = await this.loadCandidates();
    if (!this.isCurrent()) return result;
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: this.options.ownerUserId,
      records: candidates,
    });
    if (!await this.quarantineInvalidRecords(frontier.invalidRecords)) return result;
    const replayOptions: OfflineSyncCommandReplayOptions = {
      ...this.options.replayOptions,
      captureRemoteEvidence: true,
      now: () => this.now(),
    };

    while (this.isCurrent()) {
      const record = frontier.takeReady();
      if (!record) break;
      if (record.status === 'pending' && record.entityType === 'task') {
        const key = createOfflineProjectionKey(record.ownerUserId, record.entityType, record.entityId);
        const projection = await this.options.store.getProjection(record.ownerUserId, key);
        if (!this.isCurrent()) break;
        if (isOfflineTaskReplayHeld(projection, record.command)) continue;
      }
      if (!await this.replayOne(record, frontier, result, replayOptions)) break;
    }
    return result;
  }

  private async quarantineInvalidRecords(
    records: readonly OfflineCommandRecord<unknown>[],
  ): Promise<boolean> {
    for (const record of records) {
      if (!this.isCurrent()) return false;
      const recordKey = record && typeof record === 'object' && typeof record.key === 'string'
        ? record.key
        : crypto.randomUUID();
      try {
        const candidate = {
          ownerUserId: this.options.ownerUserId,
          reason: 'invalid-command-envelope',
          raw: record,
          quarantinedAt: this.now(),
          key: this.options.ownerUserId + ':quarantine:invalid:' + recordKey + ':'
            + (typeof record?.updatedAt === 'string' ? record.updatedAt : 'unknown'),
          schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
        };
        const reconcile = this.options.store.quarantineIfAbsentOrEqual;
        if (!reconcile) return false;
        const result = await reconcile.call(this.options.store, {
          candidate,
          identityKeys: [candidate.key],
          equivalentEvidence: (retained, incoming) => JSON.stringify(retained.raw) === JSON.stringify(incoming.raw),
        });
        if (result.status === 'conflict') return false;
      } catch {
        // Do not continue replay while malformed evidence cannot be retained.
        return false;
      }
    }
    return this.isCurrent();
  }

  private async replayOne(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    frontier: OfflineSyncReplayDependencyFrontier,
    result: { attempted: number; acked: number; rejected: number; unknown: number; unsupported: number },
    replayOptions: OfflineSyncCommandReplayOptions,
  ): Promise<boolean> {
    if (!this.isCurrent()) return false;
    const command = record.command;
    result.attempted += 1;
    const claimState = { claimed: false };
    const pendingQuarantine: { value: PendingQuarantine | null } = { value: null };
    const replayOptionsForCommand = this.createReplayOptionsForCommand(
      record,
      replayOptions,
      claimState,
      pendingQuarantine,
    );
    let replay: OfflineSyncCommandReplayResult;
    try {
      replay = await replayOfflineSyncCommand(command, this.options.handler, replayOptionsForCommand);
    } catch (error) {
      // An exception before the durable sent claim cannot prove any remote send.
      // Leave the original pending/sent/unknown row and its evidence untouched.
      if (!claimState.claimed || !await this.persistTransportFailure(record, error)) return false;
      result.unknown += 1;
      return true;
    }

    if (!this.isCurrent()) return false;
    if (replay.status === 'deferred') return false;
    const status = this.mapStatus(replay);
    if (status === null) return true;
    const storedStatus = this.statusForPersistence(record, status, claimState.claimed);
    const expectedStatus: OfflineCommandStoreCommandStatus = claimState.claimed ? 'sent' : record.status;
    const baseQuarantineEvidence = this.quarantineEvidenceFor(record, status, replay, pendingQuarantine.value);
    const quarantineEvidence = await this.resolvePersistenceEvidence(
      record, replay, claimState.claimed, baseQuarantineEvidence,
    );
    if (quarantineEvidence === null || !this.isCurrent()) return false;
    if (!await this.persistResult(
      record,
      storedStatus,
      this.replayUpdateFields(replay),
      quarantineEvidence ?? undefined,
      expectedStatus,
    )) return false;
    if (!this.isCurrent()) return false;

    result[status] += 1;
    if (status === 'acked') frontier.acknowledge(record.operationId);
    return true;
  }

  private createReplayOptionsForCommand(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    replayOptions: OfflineSyncCommandReplayOptions,
    claimState: { claimed: boolean },
    pendingQuarantine: { value: PendingQuarantine | null },
  ): OfflineSyncCommandReplayOptions {
    return {
      ...replayOptions,
      isCurrent: () => this.isCurrent(),
      beforeDispatch: async expectedCommand => {
        if (!this.isCurrent() || !await this.claimDispatch(record, expectedCommand)) return false;
        claimState.claimed = true;
        return this.isCurrent();
      },
      quarantineUnsupported: async (unsupportedCommand, reason) => {
        if (unsupportedCommand.ownerUserId !== this.options.ownerUserId
          || unsupportedCommand.operationId !== record.operationId
          || replayOperationIdentity(unsupportedCommand) !== replayOperationIdentity(record.command)) {
          return;
        }
        pendingQuarantine.value = {
          reason,
          raw: unsupportedCommand,
          key: `${this.options.ownerUserId}:quarantine:unsupported:${record.operationId}`,
        };
      },
    };
  }

  private async persistTransportFailure(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    error: unknown,
  ): Promise<boolean> {
    if (!this.isCurrent()) return false;
    const persisted = await this.persistResult(record, 'unknown', {
      decision: 'transport-error',
      rawResponse: { error: error instanceof Error ? error.message : String(error) },
    }, undefined, 'sent');
    return persisted && this.isCurrent();
  }

  private statusForPersistence(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    status: 'acked' | 'rejected' | 'unknown' | 'unsupported',
    dispatchClaimed: boolean,
  ): OfflineCommandStoreCommandStatus {
    if (status === 'unsupported') return 'rejected';
    if (status === 'unknown' && !dispatchClaimed && record.status === 'sent') return 'sent';
    return status;
  }

  private async resolvePersistenceEvidence(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    replay: OfflineSyncCommandReplayResult,
    dispatchClaimed: boolean,
    baseQuarantineEvidence: OfflineCommandReplayQuarantineEvidence | undefined,
  ): Promise<OfflineCommandReplayQuarantineEvidence | null | undefined> {
    const reconciliation = replay.reconciliationEvidence;
    if (!reconciliation) return baseQuarantineEvidence;
    return await this.buildReconciliationEvidence(
      record,
      replay,
      reconciliation,
      dispatchClaimed,
      baseQuarantineEvidence,
    );
  }

  private async buildReconciliationEvidence(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    replay: OfflineSyncCommandReplayResult,
    reconciliation: OfflineSyncCommandReconciliationEvidence,
    dispatchClaimed: boolean,
    baseQuarantineEvidence: OfflineCommandReplayQuarantineEvidence | undefined,
  ): Promise<OfflineCommandReplayQuarantineEvidence | null> {
    if (!this.isCurrent()) return null;
    let priorAudit: OfflineAuditRecord | null;
    try {
      priorAudit = await this.options.store.getAudit(
        this.options.ownerUserId,
        record.operationId,
      );
    } catch {
      // eslint-disable-next-line no-restricted-syntax -- fail closed: unreadable prior audit must not publish ACK.
      return null;
    }
    if (!this.isCurrent()) return null;
    if (!priorAudit
      || priorAudit.ownerUserId !== this.options.ownerUserId
      || priorAudit.operationId !== record.operationId
      || priorAudit.entityType !== record.command.entityType
      || priorAudit.entityId !== record.command.entityId) {
      return null;
    }

    const dispatch = dispatchClaimed ? this.dispatchEvidenceFor(replay) : undefined;
    return {
      reason: baseQuarantineEvidence?.reason ?? 'replay-reconciliation-evidence',
      raw: buildReconciliationEvidenceRaw({
        record,
        priorAudit,
        reconciliation,
        dispatch,
        baseQuarantineEvidence,
      }),
      quarantinedAt: this.now(),
      key: `${this.options.ownerUserId}:quarantine:reconciliation:${record.operationId}:${crypto.randomUUID()}`,
    };
  }

  private dispatchEvidenceFor(replay: OfflineSyncCommandReplayResult): Record<string, unknown> {
    if (replay.status === 'replayed') {
      return {
        status: 'replayed',
        success: replay.success,
        ...(replay.decision === undefined ? {} : { decision: replay.decision }),
        ...(replay.rawResponse === undefined ? {} : { rawResponse: replay.rawResponse }),
        ...(replay.serverUpdatedAt === undefined ? {} : { serverUpdatedAt: replay.serverUpdatedAt }),
      };
    }
    if (replay.status === 'unknown') {
      return {
        status: 'unknown',
        ...(replay.decision === undefined ? {} : { decision: replay.decision }),
        ...(replay.rawResponse === undefined ? {} : { rawResponse: replay.rawResponse }),
      };
    }
    return { status: replay.status };
  }

  private replayUpdateFields(replay: OfflineSyncCommandReplayResult): PersistedReplayFields {
    if (replay.status === 'skipped') {
      return { decision: replay.status, rawResponse: replay };
    }
    if (replay.status === 'deferred') return {};
    const evidence = replay.reconciliationEvidence;
    const decision = replay.status === 'replayed' || replay.status === 'unknown'
      ? (replay.decision ?? evidence?.decision)
      : evidence?.decision;
    const rawResponse = replay.status === 'replayed' || replay.status === 'unknown'
      ? (replay.rawResponse !== undefined ? replay.rawResponse : evidence?.rawResponse)
      : evidence?.rawResponse;
    const serverUpdatedAt = replay.status === 'replayed' && replay.serverUpdatedAt !== undefined
      ? replay.serverUpdatedAt
      : evidence?.serverUpdatedAt;
    return {
      ...(decision === undefined ? {} : { decision }),
      ...(rawResponse === undefined ? {} : { rawResponse }),
      ...(serverUpdatedAt === undefined ? {} : { serverUpdatedAt }),
    };
  }

  private loadCandidates(): Promise<Array<OfflineCommandRecord<unknown>>> {
    // One owner-scoped snapshot keeps terminal ACK authority beside active rows.
    return this.options.store.listCommands<unknown>(this.options.ownerUserId);
  }

  private quarantineEvidenceFor(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    status: 'acked' | 'rejected' | 'unknown' | 'unsupported',
    replay: OfflineSyncCommandReplayResult,
    unsupported: PendingQuarantine | null,
  ): OfflineCommandReplayQuarantineEvidence | undefined {
    if (status === 'unsupported') {
      const evidence = unsupported ?? {
        reason: 'unsupported-replay',
        raw: record.command,
        key: `${this.options.ownerUserId}:quarantine:unsupported:${record.operationId}`,
      };
      return {
        reason: evidence.reason,
        raw: evidence.raw,
        quarantinedAt: this.now(),
        key: evidence.key,
      };
    }
    if (status === 'rejected' && replay.status === 'replayed') {
      return {
        reason: `remote-replay-not-applied:${replay.decision ?? 'unspecified'}`,
        raw: { command: record.command, replay },
        quarantinedAt: this.now(),
        key: `${this.options.ownerUserId}:quarantine:replay:${record.operationId}`,
      };
    }
    return undefined;
  }

  private async persistResult(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    status: OfflineCommandStoreCommandStatus,
    fields: PersistedReplayFields,
    quarantineEvidence?: OfflineCommandReplayQuarantineEvidence,
    expectedStatus: OfflineCommandStoreCommandStatus = record.status,
  ): Promise<boolean> {
    try {
      const updated = await this.options.store.updateReplayResult<OfflineSyncCommandEnvelope>({
        ownerUserId: this.options.ownerUserId,
        operationId: record.operationId,
        status,
        expectedStatus,
        ...(quarantineEvidence === undefined ? {} : { quarantineEvidence }),
        ...fields,
        updatedAt: this.now(),
      });
      return this.matchesRecordIdentity(record, updated, status);
    } catch {
      return false;
    }
  }

  private async claimDispatch(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    command: OfflineSyncCommandEnvelope,
  ): Promise<boolean> {
    if (!this.isCurrent()
      || (record.status !== 'pending' && record.status !== 'unknown' && record.status !== 'sent')
      || command.ownerUserId !== this.options.ownerUserId
      || command.operationId !== record.operationId
      || replayOperationIdentity(command) !== replayOperationIdentity(record.command)) {
      return false;
    }
    try {
      const claimed = await this.options.store.updateReplayResult<OfflineSyncCommandEnvelope>({
        ownerUserId: this.options.ownerUserId,
        operationId: record.operationId,
        status: 'sent',
        expectedStatus: record.status,
        requireLifecycleEligibility: record.entityType === 'task',
        updatedAt: this.now(),
      });
      return this.matchesRecordIdentity(record, claimed, 'sent');
    } catch {
      return false;
    }
  }

  private matchesRecordIdentity(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    updated: OfflineCommandRecord<OfflineSyncCommandEnvelope> | null,
    status: OfflineCommandStoreCommandStatus,
  ): boolean {
    return updated?.ownerUserId === this.options.ownerUserId
      && updated.operationId === record.operationId
      && updated.key === record.key
      && updated.entityType === record.command.entityType
      && updated.entityId === record.command.entityId
      && updated.status === status
      && replayOperationIdentity(updated.command) === replayOperationIdentity(record.command);
  }

  private isCurrent(): boolean {
    try {
      return this.options.isCurrent?.() ?? true;
    } catch {
      return false;
    }
  }

  private mapStatus(result: OfflineSyncCommandReplayResult): 'acked' | 'rejected' | 'unknown' | 'unsupported' | null {
    if (result.status === 'deferred') return null;
    if (result.status === 'acked') return 'acked';
    if (result.status === 'unknown') return 'unknown';
    if (result.status === 'skipped') return result.reason === 'unsupported' ? 'unsupported' : null;
    return result.success ? 'acked' : 'rejected';
  }
}

function replayOperationIdentity(command: OfflineSyncCommandEnvelope): string {
  return JSON.stringify({
    schemaVersion: command.schemaVersion,
    operationId: command.operationId,
    idempotencyKey: command.idempotencyKey,
    ownerUserId: command.ownerUserId,
    installationId: command.installationId,
    deviceId: command.deviceId,
    logicalClock: command.logicalClock,
    entityType: command.entityType,
    entityId: command.entityId,
    projectId: command.projectId,
    command: command.command,
    intent: command.intent,
    baseVersion: command.baseVersion,
    baseUpdatedAt: command.baseUpdatedAt,
    normalizedResultPatch: command.normalizedResultPatch,
    dependencyOperationIds: command.dependencyOperationIds,
    createdAtIso: command.createdAtIso,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildReconciliationEvidenceRaw(input: {
  record: OfflineCommandRecord<OfflineSyncCommandEnvelope>;
  priorAudit: OfflineAuditRecord;
  reconciliation: OfflineSyncCommandReconciliationEvidence;
  dispatch: Record<string, unknown> | undefined;
  baseQuarantineEvidence: OfflineCommandReplayQuarantineEvidence | undefined;
}): Record<string, unknown> {
  const baseObject = isPlainRecord(input.baseQuarantineEvidence?.raw)
    ? input.baseQuarantineEvidence!.raw
    : undefined;
  const preservedBase = baseObject
    ? Object.fromEntries(Object.entries(baseObject).filter(([key]) => ![
      'kind', 'command', 'priorAudit', 'reconciliation', 'dispatch',
    ].includes(key)))
    : {};
  return {
    ...preservedBase,
    ...(input.baseQuarantineEvidence && !baseObject
      ? { legacyQuarantineRaw: structuredClone(input.baseQuarantineEvidence.raw) }
      : {}),
    ...(input.baseQuarantineEvidence
      ? { legacyQuarantineReason: input.baseQuarantineEvidence.reason }
      : {}),
    kind: 'replay-reconciliation-evidence',
    command: structuredClone(input.record.command),
    priorAudit: structuredClone(input.priorAudit),
    reconciliation: structuredClone(input.reconciliation),
    ...(input.dispatch === undefined ? {} : { dispatch: structuredClone(input.dispatch) }),
  };
}
