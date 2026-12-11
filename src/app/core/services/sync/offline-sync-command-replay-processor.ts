import type {
  OfflineCommandRecord,
  OfflineCommandReplayQuarantineEvidence,
  OfflineCommandReplayUpdate,
  OfflineCommandStore,
  OfflineCommandStoreCommandStatus,
} from '../../../../services/sync/offline-command-store';
import type { OfflineSyncCommandEnvelope } from '../../../../services/sync/offline-sync-command-envelope';
import {
  replayOfflineSyncCommand,
  type OfflineSyncCommandReplayOptions,
  type OfflineSyncCommandReplayResult,
} from './offline-sync-command-replay-adapter';
import { OfflineSyncReplayDependencyFrontier } from './offline-sync-replay-dependency-frontier';
import type { RetryOperationHandler } from './retry-queue.types';

export interface OfflineSyncReplayProcessorOptions {
  readonly store: OfflineCommandStore;
  readonly ownerUserId: string;
  readonly handler: RetryOperationHandler;
  readonly replayOptions?: Omit<OfflineSyncCommandReplayOptions, 'quarantineUnsupported'>;
  readonly now?: () => string;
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
    const frontier = new OfflineSyncReplayDependencyFrontier({
      ownerUserId: this.options.ownerUserId,
      records: await this.loadCandidates(),
    });
    const result = { attempted: 0, acked: 0, rejected: 0, unknown: 0, unsupported: 0 };
    const replayOptions: OfflineSyncCommandReplayOptions = {
      ...this.options.replayOptions,
      captureRemoteEvidence: true,
    };

    while (true) {
      const record = frontier.takeReady();
      if (!record || !await this.replayOne(record, frontier, result, replayOptions)) break;
    }
    return result;
  }

  private async replayOne(
    record: OfflineCommandRecord<OfflineSyncCommandEnvelope>,
    frontier: OfflineSyncReplayDependencyFrontier,
    result: { attempted: number; acked: number; rejected: number; unknown: number; unsupported: number },
    replayOptions: OfflineSyncCommandReplayOptions,
  ): Promise<boolean> {
    const command = record.command;
    result.attempted += 1;
    const pendingQuarantine: { value: PendingQuarantine | null } = { value: null };
    const replayOptionsForCommand: OfflineSyncCommandReplayOptions = {
      ...replayOptions,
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
    let replay: OfflineSyncCommandReplayResult;
    try {
      replay = await replayOfflineSyncCommand(command, this.options.handler, replayOptionsForCommand);
    } catch (error) {
      if (!await this.persistResult(record, 'unknown', {
        decision: 'transport-error',
        rawResponse: { error: error instanceof Error ? error.message : String(error) },
      })) return false;
      result.unknown += 1;
      return true;
    }

    const status = this.mapStatus(replay);
    if (status === null) return true;
    const storedStatus: OfflineCommandStoreCommandStatus = status === 'unsupported' ? 'rejected' : status;
    const quarantineEvidence = this.quarantineEvidenceFor(record, status, replay, pendingQuarantine.value);
    if (!await this.persistResult(record, storedStatus, this.replayUpdateFields(replay), quarantineEvidence)) return false;

    result[status] += 1;
    if (status === 'acked') frontier.acknowledge(record.operationId);
    return true;
  }

  private replayUpdateFields(replay: OfflineSyncCommandReplayResult): PersistedReplayFields {
    return {
      ...(replay.status === 'replayed' && replay.decision === undefined ? {} : {
        decision: replay.status === 'replayed' ? replay.decision : replay.status,
      }),
      ...(replay.status === 'replayed' && replay.rawResponse === undefined ? {} : {
        rawResponse: replay.status === 'replayed' ? replay.rawResponse : replay,
      }),
      ...(replay.status === 'replayed' && replay.serverUpdatedAt === undefined ? {} : {
        serverUpdatedAt: replay.status === 'replayed' ? replay.serverUpdatedAt : undefined,
      }),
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
  ): Promise<boolean> {
    try {
      const updated = await this.options.store.updateReplayResult<OfflineSyncCommandEnvelope>({
        ownerUserId: this.options.ownerUserId,
        operationId: record.operationId,
        status,
        expectedStatus: record.status,
        ...(quarantineEvidence === undefined ? {} : { quarantineEvidence }),
        ...fields,
        updatedAt: this.now(),
      });
      return updated?.ownerUserId === this.options.ownerUserId
        && updated.operationId === record.operationId
        && updated.status === status
        && replayOperationIdentity(updated.command) === replayOperationIdentity(record.command);
    } catch {
      return false;
    }
  }

  private mapStatus(result: OfflineSyncCommandReplayResult): 'acked' | 'rejected' | 'unknown' | 'unsupported' | null {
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