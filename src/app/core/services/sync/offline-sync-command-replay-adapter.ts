import type { Task, Project, Connection, BlackBoxEntry, UserPreferences } from '../../../../models';
import type { FocusSessionRecord, RoutineCompletionMutation, RoutineTask } from '../../../../models/parking-dock';
import type {
  RetryOperationHandler,
  RetryQueueItem,
  RetryQueueUnknownOutcomeReconcileResult,
} from './retry-queue.types';
import type { SyncRpcResult, TaskWriteIntent } from '../../../../services/sync-rpc-client.service';
import { isStructuralTaskPayload } from '../../../../services/action-queue.types';
import type { OfflineCommandStore } from '../../../../services/sync/offline-command-store';
import type { OfflineSyncDeviceIdentity } from '../../../../services/sync/offline-sync-device-identity';
import { isValidUUID } from '../../../../utils/validation';
import { retryQueueItemToOfflineCommand } from './legacy-offline-command-adapter';
import { buildStrictRefreshFingerprint } from './retry-queue-fingerprint';
import {
  OFFLINE_SYNC_COMMAND_KINDS,
  type KnownOfflineSyncCommandKind,
  type OfflineSyncCommandEnvelope,
  type OfflineSyncEntityType,
} from '../../../../services/sync/offline-sync-command-envelope';

export interface OfflineSyncCommandReplayDispatchOutcome {
  readonly success: boolean;
  readonly decision?: string;
  readonly rawResponse?: unknown;
  readonly serverUpdatedAt?: string;
}

export interface OfflineSyncCommandReconciliationEvidence {
  readonly decision: string;
  readonly rawResponse?: unknown;
  readonly serverUpdatedAt?: string;
  readonly reconciledAt: string;
}

export type OfflineSyncCommandReconcileResult =
  | RetryQueueUnknownOutcomeReconcileResult
  | {
    readonly outcome: RetryQueueUnknownOutcomeReconcileResult;
    readonly decision?: string;
    readonly rawResponse?: unknown;
    readonly serverUpdatedAt?: string;
  };

type ReconciliationEvidenceCarrier = {
  readonly reconciliationEvidence?: OfflineSyncCommandReconciliationEvidence;
};

export type OfflineSyncCommandReplayResult =
  | ({ readonly status: 'acked' } & ReconciliationEvidenceCarrier)
  | ({ readonly status: 'replayed'; readonly success: boolean; readonly decision?: string; readonly rawResponse?: unknown; readonly serverUpdatedAt?: string } & ReconciliationEvidenceCarrier)
  | ({ readonly status: 'unknown'; readonly decision?: string; readonly rawResponse?: unknown } & ReconciliationEvidenceCarrier)
  | ({ readonly status: 'deferred'; readonly reason: 'pre-dispatch-fence' } & ReconciliationEvidenceCarrier)
  | ({ readonly status: 'skipped'; readonly reason: 'terminal' | 'unsupported' } & ReconciliationEvidenceCarrier);

export type OfflineSyncCommandFor<TEntity extends OfflineSyncEntityType> =
  Omit<OfflineSyncCommandEnvelope, 'entityType'> & { readonly entityType: TEntity };

export type OfflineSyncEntityReplayHandler<TEntity extends OfflineSyncEntityType> =
  (command: OfflineSyncCommandFor<TEntity>) => Promise<boolean | null>;

/**
 * Optional routes for durable entities handled outside the legacy RetryQueue.
 * Attachment callbacks should delegate to the existing attachment upload
 * outbox/processor; focus and preference callbacks should use their existing
 * SyncRpc/FocusConsole service paths.
 */
export interface OfflineSyncCommandEntityHandlers {
  readonly project?: OfflineSyncEntityReplayHandler<'project'>;
  readonly task?: OfflineSyncEntityReplayHandler<'task'>;
  readonly connection?: OfflineSyncEntityReplayHandler<'connection'>;
  readonly black_box_entry?: OfflineSyncEntityReplayHandler<'black_box_entry'>;
  readonly attachment?: OfflineSyncEntityReplayHandler<'attachment'>;
  readonly preference?: OfflineSyncEntityReplayHandler<'preference'>;
  readonly focus_routine?: OfflineSyncEntityReplayHandler<'focus_routine'>;
  readonly focus_session?: OfflineSyncEntityReplayHandler<'focus_session'>;
  readonly routine_task?: OfflineSyncEntityReplayHandler<'routine_task'>;
  readonly routine_completion?: OfflineSyncEntityReplayHandler<'routine_completion'>;
}

export type OfflineSyncCommandReplayDispatcher =
  (command: OfflineSyncCommandEnvelope) => Promise<boolean | null | OfflineSyncCommandReplayDispatchOutcome>;


export interface OfflineSyncCommandRpcReplayClient {
  upsertTask?(params: {
    operationId: string;
    task: Task;
    projectId?: string;
    baseUpdatedAt: string | null;
    writeIntent?: TaskWriteIntent;
  }): Promise<SyncRpcResult>;
  upsertProject?(params: {
    operationId: string;
    project: Project;
    ownerId: string;
    baseUpdatedAt: string | null;
  }): Promise<SyncRpcResult>;
  deleteProject?(params: {
    operationId: string;
    projectId: string;
    baseUpdatedAt: string | null;
  }): Promise<SyncRpcResult>;
  deleteTasks?(params: {
    operationId: string;
    projectId: string;
    taskIds: string[];
    baseUpdatedAt: string | null;
    baseUpdatedAtMap?: Record<string, string | null | undefined>;
    deleteMode?: 'soft' | 'purge';
  }): Promise<SyncRpcResult>;
  upsertConnection?(params: {
    operationId: string;
    connection: Connection;
    projectId?: string;
    baseUpdatedAt: string | null;
  }): Promise<SyncRpcResult>;
  upsertBlackboxEntry?(params: {
    operationId: string;
    entry: BlackBoxEntry;
    baseUpdatedAt: string | null;
  }): Promise<SyncRpcResult>;
  upsertUserPreferences(params: {
    operationId: string;
    userId: string;
    baseUpdatedAt: string | null;
    preferences: Partial<UserPreferences>;
  }): Promise<SyncRpcResult>;
  upsertFocusSession(params: {
    operationId: string;
    record: FocusSessionRecord;
  }): Promise<SyncRpcResult>;
  upsertRoutineTask(params: {
    operationId: string;
    userId: string;
    task: RoutineTask;
  }): Promise<SyncRpcResult>;
  incrementRoutineCompletion(params: {
    operationId: string;
    mutation: RoutineCompletionMutation;
  }): Promise<SyncRpcResult>;
}

export interface OfflineSyncCommandEnvelopeRpcClient {
  applyOfflineCommand?(params: { operationId: string; command: Record<string, unknown> }): Promise<SyncRpcResult>;
  getOfflineCommandStatus?(params: { operationId: string }): Promise<SyncRpcResult>;
}

/**
 * Builds only the command routes backed by an existing idempotent Sync RPC.
 * Delete commands intentionally have no route until a matching tombstone RPC
 * exists; they therefore remain visible as unsupported/quarantined.
 */
/** Sends the full versioned envelope to the capability-gated server ingest RPC. */
export function createOfflineSyncCommandEnvelopeDispatcher(
  client: OfflineSyncCommandEnvelopeRpcClient,
): OfflineSyncCommandReplayDispatcher {
  return async (command): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    if (!client.applyOfflineCommand) return null;
    const ingest = await client.applyOfflineCommand({
      operationId: command.operationId,
      command: command as unknown as Record<string, unknown>,
    });
    // Repeat submissions can return reconciliation metadata directly from ingest.
    // Read back the stored envelope before acting on a Focus dependency result.
    const focusReconciliation = command.entityType === 'focus_session'
      && ingest.domainApplyStatus === 'reconciliation-pending';
    if (ingest.status !== 'accepted-shadow' && !isAppliedRpcResult(ingest) && !focusReconciliation) {
      return toReplayDispatchOutcome(ingest);
    }
    if (!client.getOfflineCommandStatus) {
      return {
        success: false,
        decision: 'domain-apply-status-unavailable',
        rawResponse: { ingest: ingest.raw },
      };
    }
    const confirmation = await client.getOfflineCommandStatus({ operationId: command.operationId });
    const binding = offlineSyncCommandReceiptBinding(command, confirmation);
    const domain = offlineSyncCommandDomainReceipt(command, confirmation);
    const success = domain.applied && binding === 'matched';
    const requiresBinding = claimsAppliedOfflineSyncCommand(confirmation)
      || isFocusBaseRevisionConflict(domain.decision)
      || domain.decision === 'focus-base-operation-pending'
      || domain.decision === 'focus-base-operation-retry-exhausted';
    return {
      success,
      decision: requiresBinding && binding !== 'matched' ? binding : domain.decision,
      rawResponse: { ingest: ingest.raw, confirmation: confirmation.raw },
      ...(!success || confirmation.serverUpdatedAt === undefined ? {} : { serverUpdatedAt: confirmation.serverUpdatedAt }),
    };
  };
}

/** A readback must prove the exact command, not merely that the operation ID exists. */
export function reconcileOfflineSyncCommandReceipt(
  command: OfflineSyncCommandEnvelope,
  status: SyncRpcResult,
): RetryQueueUnknownOutcomeReconcileResult {
  if (status.reason === 'offline-command-not-found') return 'replay';
  if (offlineSyncCommandReceiptBinding(command, status) !== 'matched') return 'unknown';
  const domain = offlineSyncCommandDomainReceipt(command, status);
  if (domain.applied) return 'settled';
  // Replaying the same Focus command cannot change its original base revision.
  if (isFocusBaseRevisionConflict(domain.decision)
    || domain.decision === 'focus-base-operation-retry-exhausted'
    || domain.decision === 'focus-revision-commit-unverified') return 'unknown';
  return domain.decision === 'domain-apply-status-unavailable' || domain.decision === 'domain-apply-result-unverified'
    ? 'unknown' : 'replay';
}

function claimsAppliedOfflineSyncCommand(receipt: SyncRpcResult): boolean {
  return receipt.appliedToDomainTables === true
    && (receipt.domainApplyStatus === 'applied' || receipt.domainApplyStatus === 'idempotent-replay');
}

function offlineSyncDomainFailureDecision(receipt: SyncRpcResult): string {
  const raw = asRecord(receipt.raw);
  const failure = asRecord(receipt.domainApplyResult === undefined
    ? raw['domainApplyResult'] ?? raw['domain_apply_result'] : receipt.domainApplyResult);
  if (Object.prototype.hasOwnProperty.call(failure, 'retryable') && typeof failure['retryable'] !== 'boolean') {
    return 'domain-apply-result-unverified';
  }
  const sqlState = failure['sqlState'];
  const retryableState = sqlState === undefined
    || (typeof sqlState === 'string' && ['40P01', '40001', '55P03'].includes(sqlState));
  return failure['retryable'] !== false && retryableState ? 'domain-apply-retryable' : 'domain-apply-terminal';
}

function isFocusBaseRevisionConflict(reason: unknown): reason is string {
  return reason === 'focus-base-revision-required' || reason === 'focus-base-revision-changed'
    || reason === 'focus-base-revision-invalid';
}

function offlineSyncPendingDomainDecision(command: OfflineSyncCommandEnvelope, receipt: SyncRpcResult): string {
  const raw = asRecord(receipt.raw);
  const result = asRecord(receipt.domainApplyResult === undefined
    ? raw['domainApplyResult'] ?? raw['domain_apply_result'] : receipt.domainApplyResult);
  const reason = result['reason'];
  if (command.entityType === 'focus_session' && result['operation_id'] === command.operationId
    && result['focus_session_id'] === command.entityId) {
    if (isFocusBaseRevisionConflict(reason)) return reason;
    if (reason === 'focus-base-operation-pending' && result['retryable'] === true) {
      if (raw['domainRetryable'] === true) return reason;
      const attempts = raw['domainAttemptCount'];
      const limit = raw['domainRetryLimit'];
      if (raw['domainRetryable'] === false && typeof attempts === 'number' && typeof limit === 'number'
        && Number.isSafeInteger(attempts) && Number.isSafeInteger(limit) && limit > 0 && attempts >= limit) {
        return 'focus-base-operation-retry-exhausted';
      }
    }
  }
  if (reason !== 'operation_in_progress' || result['operation_id'] !== command.operationId) {
    return 'domain-apply-result-unverified';
  }
  const retryable = raw['domainRetryable'] ?? result['retryable'];
  if (retryable === true) return 'domain-apply-retryable';
  return retryable === false ? 'domain-apply-terminal' : 'domain-apply-result-unverified';
}

function offlineSyncUnappliedDomainDecision(command: OfflineSyncCommandEnvelope, receipt: SyncRpcResult): string {
  const domainStatus = receipt.domainApplyStatus ?? 'missing';
  if (domainStatus === 'missing') return 'domain-apply-status-unavailable';
  if (domainStatus === 'unknown') return 'domain-apply-result-unverified';
  if (domainStatus === 'reconciliation-pending') return offlineSyncPendingDomainDecision(command, receipt);
  return domainStatus === 'domain-apply-error' ? offlineSyncDomainFailureDecision(receipt) : domainStatus;
}

/** An ingest/domain status cannot acknowledge a nested stale no-op or an unverified domain result. */
function offlineSyncCommandDomainReceipt(
  command: OfflineSyncCommandEnvelope,
  receipt: SyncRpcResult,
): { applied: boolean; decision: string } {
  const domainStatus = receipt.domainApplyStatus ?? 'missing';
  if (!claimsAppliedOfflineSyncCommand(receipt)) return { applied: false, decision: offlineSyncUnappliedDomainDecision(command, receipt) };
  if (!isAppliedRpcResult(receipt)) return { applied: false, decision: 'domain-apply-result-unverified' };
  const raw = asRecord(receipt.raw);
  const results = [receipt.domainApplyResult, raw['domainApplyResult'], raw['domain_apply_result']].map(asRecord);
  const proofFailure = unverifiedAppliedDomainDecision(command, receipt, raw, results);
  if (proofFailure !== null) return { applied: false, decision: proofFailure };
  const result = asRecord(receipt.domainApplyResult === undefined
    ? raw['domainApplyResult'] ?? raw['domain_apply_result'] : receipt.domainApplyResult);
  const malformedStale = ['stale_payload', 'stalePayload'].some(key =>
    Object.prototype.hasOwnProperty.call(result, key) && typeof result[key] !== 'boolean');
  if (malformedStale || (result['status'] !== 'applied' && result['status'] !== 'idempotent-replay')) {
    return { applied: false, decision: 'domain-apply-result-unverified' };
  }
  if (command.command === 'task.delete' || command.command === 'task.permanently_delete') {
    const skippedIds: unknown = result['skipped_ids'];
    if (!Array.isArray(skippedIds) || skippedIds.some(id => id !== command.entityId)) {
      return { applied: false, decision: 'domain-apply-result-unverified' };
    }
    if (skippedIds.length > 0) return { applied: false, decision: 'task-delete-skipped' };
    const deletedCount = result['deleted_count'];
    if (typeof deletedCount !== 'number' || !Number.isSafeInteger(deletedCount)
      || deletedCount < 0 || deletedCount > 1) {
      return { applied: false, decision: 'domain-apply-result-unverified' };
    }
  }
  return { applied: true, decision: domainStatus };
}

function hasFocusRevisionCommitProof(
  receipt: SyncRpcResult,
  raw: Record<string, unknown>,
  results: readonly Record<string, unknown>[],
): boolean {
  return receipt.focusRevisionCommitted === true
    || raw['focus_revision_committed'] === true
    || results.some(result => result['focus_revision_committed'] === true);
}
function unverifiedAppliedDomainDecision(
  command: OfflineSyncCommandEnvelope,
  receipt: SyncRpcResult,
  raw: Record<string, unknown>,
  results: readonly Record<string, unknown>[],
): string | null {
  if (receipt.stalePayload === true || raw['stale_payload'] === true
    || results.some(result => result['stale_payload'] === true || result['stalePayload'] === true)) {
    return 'stale-payload';
  }
  if (focusCommandRequiresRevisionCommit(command)
    && !hasFocusRevisionCommitProof(receipt, raw, results)) {
    return 'focus-revision-commit-unverified';
  }
  return null;
}
function focusCommandRequiresRevisionCommit(command: OfflineSyncCommandEnvelope): boolean {
  if (command.entityType !== 'focus_session') return false;
  if (Object.hasOwn(command, 'baseUpdatedAt') && command.baseUpdatedAt !== undefined) return true;
  const patch = asRecord(command.normalizedResultPatch);
  const record = asRecord(patch['focusSession'] ?? patch['focus_session'] ?? patch['record'] ?? patch);
  return ['baseUpdatedAt', 'base_updated_at', 'baseOperationId', 'base_operation_id']
    .some(key => Object.hasOwn(record, key));
}

function offlineSyncCommandReceiptBinding(
  command: OfflineSyncCommandEnvelope,
  receipt: SyncRpcResult,
): 'matched' | 'command-receipt-identity-unverified' | 'command-receipt-identity-mismatch' {
  const raw = asRecord(receipt.raw);
  if (typeof raw['commandDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(raw['commandDigest'])
    || typeof raw['commandIdentity'] !== 'object' || raw['commandIdentity'] === null) {
    return 'command-receipt-identity-unverified';
  }
  return raw['operationId'] === command.operationId
    && jsonIdentityEquals(buildOfflineCommandReceiptIdentity(command), raw['commandIdentity'])
    ? 'matched'
    : 'command-receipt-identity-mismatch';
}

export function buildOfflineCommandReceiptIdentity(command: OfflineSyncCommandEnvelope) {
  return {
    identityVersion: 1,
    schemaVersion: command.schemaVersion,
    operationId: command.operationId,
    ownerUserId: command.ownerUserId,
    installationId: command.installationId,
    deviceId: command.deviceId,
    logicalClock: command.logicalClock,
    entityType: command.entityType,
    entityId: command.entityId,
    projectId: command.projectId ?? null,
    command: command.command,
    intent: command.intent,
    baseVersion: command.baseVersion ?? null,
    baseUpdatedAt: command.baseUpdatedAt ?? null,
    normalizedResultPatch: command.normalizedResultPatch,
    dependencyOperationIds: command.dependencyOperationIds,
    fieldVersions: (command as unknown as Record<string, unknown>)['fieldVersions'] ?? {},
  };
}

interface CapturedLegacyUpsertReceiptOptions {
  readonly item: RetryQueueItem;
  readonly ownerUserId: string;
  readonly identity: Pick<OfflineSyncDeviceIdentity, 'installationId' | 'deviceId'>;
  readonly store: Pick<OfflineCommandStore, 'listCommands'>;
  readonly isCurrent: () => boolean;
  readonly readReceipt: (operationId: string) => Promise<SyncRpcResult>;
}

/** Match the queue's intent, then bind the original mirror to an applied receipt. */
export async function reconcileCapturedLegacyUpsert(
  options: CapturedLegacyUpsertReceiptOptions,
): Promise<RetryQueueUnknownOutcomeReconcileResult> {
  const { item, ownerUserId, identity, store, isCurrent, readReceipt } = options;
  const operationId = item.operationId;
  if (!operationId || !isValidUUID(operationId) || item.sourceUserId !== ownerUserId
    || item.operation !== 'upsert' || item.lastFailure?.remoteOutcome !== 'unknown'
    || (item.type !== 'connection' && item.type !== 'blackbox')
    || item.taskIdsToDelete?.length || item.taskDeleteBaseUpdatedAtMap || !isCurrent()) return 'unknown';

  const fingerprint = buildStrictRefreshFingerprint(item);
  if (fingerprint === null) return 'unknown';

  const captured = (await store.listCommands<OfflineSyncCommandEnvelope>(ownerUserId))
    .filter(row => row.operationId === operationId);
  if (captured.length !== 1 || !isCurrent()) return 'unknown';
  const row = captured[0];
  const mirror = row.command;
  if (!mirror || row.ownerUserId !== ownerUserId || mirror.ownerUserId !== ownerUserId
    || row.entityId !== mirror.entityId || row.entityType !== mirror.entityType
    || row.status === 'superseded' || row.status === 'rejected'
    || mirror.status === 'superseded' || mirror.status === 'rejected'
    || mirror.installationId !== identity.installationId || mirror.deviceId !== identity.deviceId
    || mirror.operationId !== operationId || mirror.idempotencyKey !== operationId) return 'unknown';

  const matchesCurrentItem = (): boolean => {
    const expected = retryQueueItemToOfflineCommand(item, { ownerUserId, ...identity }).command;
    return expected.idempotencyKey === mirror.idempotencyKey
      && jsonIdentityEquals(
        { ...buildOfflineCommandReceiptIdentity(expected), logicalClock: mirror.logicalClock },
        buildOfflineCommandReceiptIdentity(mirror),
      );
  };

  if (!matchesCurrentItem()) return 'unknown';
  const receipt = await readReceipt(operationId);
  return isCurrent() && item.lastFailure?.remoteOutcome === 'unknown'
    && buildStrictRefreshFingerprint(item) === fingerprint
    && reconcileOfflineSyncCommandReceipt(mirror, receipt) === 'settled'
    ? 'settled' : 'unknown';
}

function jsonIdentityEquals(expected: unknown, actual: unknown): boolean {
  const pending: Array<readonly [unknown, unknown]> = [[expected, actual]];
  while (pending.length > 0) {
    const [left, right] = pending.pop()!;
    if (left === right) continue;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
    if (Array.isArray(left) !== Array.isArray(right)) return false;
    const expectedRecord = left as Record<string, unknown>;
    const actualRecord = right as Record<string, unknown>;
    const keys = Object.keys(expectedRecord);
    if (keys.length !== Object.keys(actualRecord).length) return false;
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(actualRecord, key)) return false;
      pending.push([expectedRecord[key], actualRecord[key]]);
    }
  }
  return true;
}
/**
 * Only commands with a verified server domain-apply translation are routed to
 * the envelope endpoint. Registered intent alone does not imply server support.
 */
export const OFFLINE_SYNC_SERVER_DOMAIN_COMMANDS = [
  'project.create', 'project.update', 'project.delete', 'project.restore',
  'task.create', 'task.update', 'task.delete', 'task.permanently_delete', 'task.restore',
  'task.move', 'task.reorder', 'task.detach', 'task.assign', 'task.tags.update',
  'task.parking_meta.update', 'task.attention_items.update', 'task.todo.update',
  'connection.create', 'connection.update', 'connection.restore', 'connection.reorder',
  'black_box_entry.create', 'black_box_entry.update',
  'preference.create', 'preference.update',
  'focus_session.create', 'focus_session.update',
  'routine_task.create', 'routine_task.update', 'routine_completion.create',
] as const satisfies readonly KnownOfflineSyncCommandKind[];
/**
 * Registered intents without a verified v1 envelope replay route stay visible
 * in owner-scoped quarantine. Attachments continue through the Blob outbox.
 */
export const OFFLINE_SYNC_INTENTIONALLY_QUARANTINED_COMMANDS = [
  'attachment.create', 'attachment.update', 'attachment.delete',
  'black_box_entry.delete', 'connection.delete', 'focus_routine.update',
  'focus_session.delete', 'preference.delete', 'routine_completion.update',
  'routine_task.delete', 'task.attachments.update',
] as const satisfies readonly KnownOfflineSyncCommandKind[];

export function createOfflineSyncCommandEnvelopeDispatchers(
  client: OfflineSyncCommandEnvelopeRpcClient,
): Partial<Record<KnownOfflineSyncCommandKind, OfflineSyncCommandReplayDispatcher>> {
  const dispatcher = createOfflineSyncCommandEnvelopeDispatcher(client);
  return Object.fromEntries(OFFLINE_SYNC_SERVER_DOMAIN_COMMANDS.map(kind => [kind, dispatcher]));
}

export function createOfflineSyncCommandRpcDispatchers(
  client: OfflineSyncCommandRpcReplayClient,
): Partial<Record<KnownOfflineSyncCommandKind, OfflineSyncCommandReplayDispatcher>> {
  const taskUpsert = async (command: OfflineSyncCommandEnvelope): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    const task = readPayloadEntity<Task>(asRecord(command.normalizedResultPatch), 'task');
    if (!task || !client.upsertTask) return null;
    const writeIntent = readTaskWriteIntent(command);
    const result = await client.upsertTask({
      operationId: command.operationId,
      task,
      projectId: command.projectId,
      baseUpdatedAt: command.baseUpdatedAt ?? null,
      ...(writeIntent === undefined ? {} : { writeIntent }),
    });
    return toReplayDispatchOutcome(result);
  };

  const projectUpsert = async (command: OfflineSyncCommandEnvelope): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    const project = readPayloadEntity<Project>(asRecord(command.normalizedResultPatch), 'project');
    if (!project || !client.upsertProject) return null;
    const result = await client.upsertProject({
      operationId: command.operationId,
      project,
      ownerId: command.ownerUserId,
      baseUpdatedAt: command.baseUpdatedAt ?? null,
    });
    return toReplayDispatchOutcome(result);
  };
  const projectDelete = async (command: OfflineSyncCommandEnvelope): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    if (!client.deleteProject) return null;
    const result = await client.deleteProject({
      operationId: command.operationId,
      projectId: command.entityId,
      baseUpdatedAt: command.baseUpdatedAt ?? null,
    });
    return toReplayDispatchOutcome(result);
  };
  const taskDelete = async (command: OfflineSyncCommandEnvelope): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    const projectId = command.projectId;
    if (!client.deleteTasks || typeof projectId !== 'string' || projectId.length === 0) return null;
    const result = await client.deleteTasks({
      operationId: command.operationId,
      projectId,
      taskIds: [command.entityId],
      baseUpdatedAt: command.baseUpdatedAt ?? null,
      baseUpdatedAtMap: { [command.entityId]: command.baseUpdatedAt ?? null },
      deleteMode: command.command === 'task.permanently_delete' ? 'purge' : 'soft',
    });
    return toTaskDeleteReplayOutcome(result, command.entityId);
  };
  const connectionUpsert = async (command: OfflineSyncCommandEnvelope): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    const connection = readPayloadEntity<Connection>(asRecord(command.normalizedResultPatch), 'connection');
    if (!connection || !client.upsertConnection) return null;
    const result = await client.upsertConnection({
      operationId: command.operationId,
      connection,
      projectId: command.projectId,
      baseUpdatedAt: command.baseUpdatedAt ?? null,
    });
    return toReplayDispatchOutcome(result);
  };
  const blackboxUpsert = async (command: OfflineSyncCommandEnvelope): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    const entry = readPayloadEntity<BlackBoxEntry>(asRecord(command.normalizedResultPatch), 'entry');
    if (!entry || !client.upsertBlackboxEntry) return null;
    const result = await client.upsertBlackboxEntry({
      operationId: command.operationId,
      entry,
      baseUpdatedAt: command.baseUpdatedAt ?? null,
    });
    return toReplayDispatchOutcome(result);
  };
  const preference = async (command: OfflineSyncCommandEnvelope): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    const preferences = readPatchRecord(command, ['preferences', 'userPreferences', 'user_preferences']);
    if (!preferences) return null;
    const result = await client.upsertUserPreferences({
      operationId: command.operationId,
      userId: command.ownerUserId,
      baseUpdatedAt: command.baseUpdatedAt ?? null,
      preferences: preferences as Partial<UserPreferences>,
    });
    return toReplayDispatchOutcome(result);
  };
  const focusSession = async (command: OfflineSyncCommandEnvelope): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    const record = readFocusSession(command);
    if (!record) return null;
    const result = await client.upsertFocusSession({ operationId: command.operationId, record });
    return toFocusRevisionAwareReplayDispatchOutcome(command, result);
  };
  const routineTask = async (command: OfflineSyncCommandEnvelope): Promise<OfflineSyncCommandReplayDispatchOutcome | null> => {
    const task = readRoutineTask(command);
    if (!task) return null;
    const result = await client.upsertRoutineTask({
      operationId: command.operationId,
      userId: command.ownerUserId,
      task,
    });
    return toReplayDispatchOutcome(result);
  };
  const routineCompletion = async (command: OfflineSyncCommandEnvelope): Promise<boolean | null> => {
    const mutation = readRoutineCompletion(command);
    if (!mutation) return null;
    const result = await client.incrementRoutineCompletion({ operationId: command.operationId, mutation });
    return isAppliedRpcResult(result) ? true : false;
  };

  return {
    'task.create': taskUpsert,
    'task.update': taskUpsert,
    'task.delete': taskDelete,
    'task.permanently_delete': taskDelete,
    'task.restore': taskUpsert,
    'task.move': taskUpsert,
    'task.reorder': taskUpsert,
    'task.detach': taskUpsert,
    'task.assign': taskUpsert,
    'task.tags.update': taskUpsert,
    'task.attachments.update': taskUpsert,
    'task.parking_meta.update': taskUpsert,
    'task.attention_items.update': taskUpsert,
    'task.todo.update': taskUpsert,
    'project.create': projectUpsert,
    'project.update': projectUpsert,
    'project.restore': projectUpsert,
    'project.delete': projectDelete,
    'connection.create': connectionUpsert,
    'connection.update': connectionUpsert,
    'connection.restore': connectionUpsert,
    'connection.reorder': connectionUpsert,
    'black_box_entry.create': blackboxUpsert,
    'black_box_entry.update': blackboxUpsert,
    'preference.create': preference,
    'preference.update': preference,
    'focus_session.create': focusSession,
    'focus_session.update': focusSession,
    'routine_task.create': routineTask,
    'routine_task.update': routineTask,
    'routine_completion.create': routineCompletion,
  };
}

function isAppliedRpcResult(result: SyncRpcResult): boolean {
  return result.status === 'applied' || result.status === 'idempotent-replay';
}

function toReplayDispatchOutcome(result: SyncRpcResult): OfflineSyncCommandReplayDispatchOutcome {
  return {
    success: isAppliedRpcResult(result),
    decision: result.decision ?? result.status,
    ...(result.raw === undefined ? {} : { rawResponse: result.raw }),
    ...(result.serverUpdatedAt === undefined ? {} : { serverUpdatedAt: result.serverUpdatedAt }),
  };
}

function toFocusRevisionAwareReplayDispatchOutcome(
  command: OfflineSyncCommandEnvelope,
  result: SyncRpcResult,
): OfflineSyncCommandReplayDispatchOutcome {
  const outcome = toReplayDispatchOutcome(result);
  if (!outcome.success) return outcome;
  const raw = asRecord(result.raw);
  const failure = unverifiedAppliedDomainDecision(command, result, raw, [asRecord(result.domainApplyResult)]);
  return failure === null ? outcome : { ...outcome, success: false, decision: 'focus-revision-commit-unverified' };
}
/** A task delete with any skipped ID is not an acknowledged offline command. */
function toTaskDeleteReplayOutcome(
  result: SyncRpcResult,
  requestedTaskId: string,
): OfflineSyncCommandReplayDispatchOutcome {
  const outcome = toReplayDispatchOutcome(result);
  if (!outcome.success) return outcome;
  const skippedIds = result.skippedIds;
  if (!Array.isArray(skippedIds) || skippedIds.some(id => typeof id !== 'string')
    || (skippedIds.length === 0 && (typeof result.affectedCount !== 'number'
      || !Number.isSafeInteger(result.affectedCount) || result.affectedCount < 0 || result.affectedCount > 1))) {
    return { ...outcome, success: false, decision: 'task-delete-result-unverified' };
  }
  if (skippedIds.length === 0) return outcome;

  return {
    ...outcome,
    success: false,
    decision: skippedIds.every(id => id === requestedTaskId)
      ? 'task-delete-skipped'
      : 'task-delete-skipped-id-mismatch',
    rawResponse: {
      response: result.raw ?? null,
      skippedIds,
    },
  };
}

function readPatchRecord(
  command: OfflineSyncCommandEnvelope,
  nestedKeys: readonly string[],
): Record<string, unknown> | null {
  const patch = asRecord(command.normalizedResultPatch);
  for (const key of nestedKeys) {
    const nested = asRecord(patch[key]);
    if (Object.keys(nested).length > 0) return nested;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

function readFocusSession(command: OfflineSyncCommandEnvelope): FocusSessionRecord | null {
  const patch = readPatchRecord(command, ['focusSession', 'focus_session', 'record']);
  if (!patch) return null;
  const record = {
    id: patch['id'] ?? command.entityId,
    userId: patch['userId'] ?? patch['user_id'] ?? command.ownerUserId,
    startedAt: patch['startedAt'] ?? patch['started_at'],
    endedAt: Object.hasOwn(patch, 'endedAt') ? patch['endedAt'] : patch['ended_at'],
    updatedAt: patch['updatedAt'] ?? patch['updated_at'],
    snapshot: patch['snapshot'] ?? patch['session_state'],
  };
  if (record.id !== command.entityId || record.userId !== command.ownerUserId) return null;

  const nestedBase = Object.hasOwn(patch, 'baseUpdatedAt') ? patch['baseUpdatedAt'] : patch['base_updated_at'];
  const base = command.baseUpdatedAt === undefined ? nestedBase : command.baseUpdatedAt;
  const predecessor = Object.hasOwn(patch, 'baseOperationId') ? patch['baseOperationId'] : patch['base_operation_id'];
  if (base !== undefined && typeof base !== 'string' && base !== null) return null;
  if (predecessor !== undefined && typeof predecessor !== 'string') return null;
  return {
    ...record,
    ...(base === undefined ? {} : { baseUpdatedAt: base }),
    ...(predecessor === undefined ? {} : { baseOperationId: predecessor }),
  } as unknown as FocusSessionRecord;
}

function readRoutineTask(command: OfflineSyncCommandEnvelope): RoutineTask | null {
  const patch = readPatchRecord(command, ['routineTask', 'routine_task', 'task']);
  if (!patch) return null;
  const task = {
    ...patch,
    routineId: typeof patch['routineId'] === 'string' ? patch['routineId'] : command.entityId,
  };
  return typeof task.routineId === 'string' ? task as unknown as RoutineTask : null;
}

function readRoutineCompletion(command: OfflineSyncCommandEnvelope): RoutineCompletionMutation | null {
  const patch = readPatchRecord(command, ['routineCompletion', 'routine_completion', 'mutation']);
  if (!patch) return null;
  const mutation = {
    ...patch,
    completionId: typeof patch['completionId'] === 'string' ? patch['completionId'] : command.entityId,
    userId: typeof patch['userId'] === 'string' ? patch['userId'] : command.ownerUserId,
  };
  return typeof mutation.completionId === 'string' && typeof mutation.userId === 'string'
    ? mutation as unknown as RoutineCompletionMutation
    : null;
}
export interface OfflineSyncCommandReplayOptions {
  /** Per-command routes take precedence over entity routes and legacy fallbacks. */
  readonly commands?: Partial<Record<KnownOfflineSyncCommandKind, OfflineSyncCommandReplayDispatcher>>;
  readonly entities?: OfflineSyncCommandEntityHandlers;
  /**
   * Optional durable pre-dispatch fence. Returning false (or throwing) records
   * no remote outcome and prevents any real send for this command.
   */
  readonly beforeDispatch?: (command: OfflineSyncCommandEnvelope) => boolean | Promise<boolean>;
  /** Synchronous owner/lease fence checked immediately before the sender call. */
  readonly isCurrent?: () => boolean;
  /** Clock used for fresh reconciliation evidence timestamps. */
  readonly now?: () => string;
  /** Reconciles non-RetryQueue entities that have an unknown remote outcome. */
  readonly reconcileUnknownOutcome?: (
    command: OfflineSyncCommandEnvelope,
  ) => Promise<OfflineSyncCommandReconcileResult>;
  /** Include RPC decision/response evidence in the replay result. */
  readonly captureRemoteEvidence?: boolean;
  /** Persist unsupported/unknown commands for export and later review. */
  readonly quarantineUnsupported?: (command: OfflineSyncCommandEnvelope, reason: string) => Promise<void>;
}

export async function replayOfflineSyncCommand(
  command: OfflineSyncCommandEnvelope,
  handler: RetryOperationHandler,
  options: OfflineSyncCommandReplayOptions = {},
): Promise<OfflineSyncCommandReplayResult> {
  if (command.status === 'acked' || command.status === 'rejected' || command.status === 'superseded') {
    return { status: 'skipped', reason: 'terminal' };
  }
  if (command.entityType === 'task' && isStructuralTaskPayload(command.normalizedResultPatch)) {
    await quarantineUnsupportedCommand(command, 'task-structure-dedicated-action-queue', options);
    return { status: 'skipped', reason: 'unsupported' };
  }
  if (!isRegisteredCommand(command.command)) {
    await quarantineUnsupportedCommand(command, 'unknown-command-kind', options);
    return { status: 'skipped', reason: 'unsupported' };
  }

  if (!isDispatchCurrent(options)) {
    return { status: 'deferred', reason: 'pre-dispatch-fence' };
  }
  const reconciled = await reconcilePreDispatchCommand(command, handler, options);
  if (!isDispatchCurrent(options)) {
    return withReconciliationEvidence(
      { status: 'deferred', reason: 'pre-dispatch-fence' },
      reconciled.evidence,
    );
  }
  if (reconciled.result) return reconciled.result;

  const hasExplicitReplayHandler = Boolean(
    options.commands?.[command.command as KnownOfflineSyncCommandKind]
    || options.entities?.[command.entityType],
  );
  if (isIntentionallyQuarantinedCommand(command.command) && !hasExplicitReplayHandler) {
    await quarantineUnsupportedCommand(command, 'intentionally-quarantined-command', options);
    return withReconciliationEvidence(
      { status: 'skipped', reason: 'unsupported' },
      reconciled.evidence,
    );
  }

  return await dispatchCommand(command, handler, options, reconciled.evidence);
}

async function dispatchCommand(
  command: OfflineSyncCommandEnvelope,
  handler: RetryOperationHandler,
  options: OfflineSyncCommandReplayOptions,
  reconciliationEvidence?: OfflineSyncCommandReconciliationEvidence,
): Promise<OfflineSyncCommandReplayResult> {
  const sender = resolveCommandSender(command, handler, options);
  if (!sender) {
    await quarantineUnsupportedCommand(command, 'no-replay-handler', options);
    return withReconciliationEvidence(
      { status: 'skipped', reason: 'unsupported' },
      reconciliationEvidence,
    );
  }
  if (!await allowDispatch(command, options)) {
    return withReconciliationEvidence(
      { status: 'deferred', reason: 'pre-dispatch-fence' },
      reconciliationEvidence,
    );
  }
  // Keep this sync fence directly adjacent to sender(): no await may intervene
  // between the final ownership check and the real remote call.
  if (!isDispatchCurrent(options)) {
    return withReconciliationEvidence(
      { status: 'deferred', reason: 'pre-dispatch-fence' },
      reconciliationEvidence,
    );
  }
  let success: boolean | null | OfflineSyncCommandReplayDispatchOutcome;
  try {
    success = await sender();
  } catch (error) {
    if (!reconciliationEvidence) throw error;
    return {
      status: 'unknown',
      decision: 'transport-error',
      rawResponse: { error: error instanceof Error ? error.message : String(error) },
      reconciliationEvidence,
    };
  }
  if (success === null) {
    await quarantineUnsupportedCommand(command, 'no-replay-handler', options);
    return withReconciliationEvidence(
      { status: 'skipped', reason: 'unsupported' },
      reconciliationEvidence,
    );
  }
  return withReconciliationEvidence(
    toOfflineSyncCommandReplayResult(success, options.captureRemoteEvidence === true),
    reconciliationEvidence,
  );
}

function toOfflineSyncCommandReplayResult(
  outcome: boolean | OfflineSyncCommandReplayDispatchOutcome,
  captureEvidence: boolean,
): OfflineSyncCommandReplayResult {
  if (typeof outcome !== 'boolean' && !outcome.success && [
    'reconciliation-pending', 'command-receipt-identity-unverified', 'domain-apply-status-unavailable',
    'domain-apply-result-unverified', 'domain-apply-retryable', 'focus-base-operation-pending',
    'focus-revision-commit-unverified',
  ].includes(outcome.decision ?? '')) {
    return { status: 'unknown', decision: outcome.decision,
      ...(captureEvidence && outcome.rawResponse !== undefined ? { rawResponse: outcome.rawResponse } : {}),
    };
  }
  if (typeof outcome === 'boolean' || !captureEvidence) {
    return { status: 'replayed', success: typeof outcome === 'boolean' ? outcome : outcome.success };
  }
  return { status: 'replayed', success: outcome.success,
    ...(outcome.decision === undefined ? {} : { decision: outcome.decision }),
    ...(outcome.rawResponse === undefined ? {} : { rawResponse: outcome.rawResponse }),
    ...(outcome.serverUpdatedAt === undefined ? {} : { serverUpdatedAt: outcome.serverUpdatedAt }),
  };
}

export function createOfflineSyncUnsupportedCommandQuarantiner(
  store: OfflineCommandStore,
  now: () => string = () => new Date().toISOString(),
): NonNullable<OfflineSyncCommandReplayOptions['quarantineUnsupported']> {
  return async (command, reason) => {
    await store.quarantine({
      ownerUserId: command.ownerUserId,
      reason,
      raw: command,
      quarantinedAt: now(),
      key: `${command.ownerUserId}:quarantine:unsupported:${command.operationId}`,
    });
  };
}

async function quarantineUnsupportedCommand(
  command: OfflineSyncCommandEnvelope,
  reason: string,
  options: OfflineSyncCommandReplayOptions,
): Promise<void> {
  await options.quarantineUnsupported?.(command, reason);
}

async function reconcileUnknownCommand(
  command: OfflineSyncCommandEnvelope,
  handler: RetryOperationHandler,
  options: OfflineSyncCommandReplayOptions,
): Promise<OfflineSyncCommandReconcileResult> {
  if (options.reconcileUnknownOutcome) return options.reconcileUnknownOutcome(command);
  if (!isLegacyRetryEntity(command.entityType) || !handler.reconcileUnknownOutcome) return 'unknown';
  return handler.reconcileUnknownOutcome(toRetryQueueItem(command));
}

async function reconcilePreDispatchCommand(
  command: OfflineSyncCommandEnvelope,
  handler: RetryOperationHandler,
  options: OfflineSyncCommandReplayOptions,
): Promise<{
  result: OfflineSyncCommandReplayResult | null;
  evidence?: OfflineSyncCommandReconciliationEvidence;
}> {
  if (command.status !== 'unknown' && command.status !== 'sent') return { result: null };
  const raw = await reconcileUnknownCommand(command, handler, options);
  const { outcome, evidence } = normalizeReconciliationOutcome(
    raw,
    options.now?.() ?? new Date().toISOString(),
  );
  if (outcome === 'settled') {
    const result = withReconciliationEvidence({ status: 'acked' }, evidence);
    return evidence ? { result, evidence } : { result };
  }
  if (outcome === 'unknown') {
    const result = withReconciliationEvidence({ status: 'unknown' }, evidence);
    return evidence ? { result, evidence } : { result };
  }
  return evidence ? { result: null, evidence } : { result: null };
}

function normalizeReconciliationOutcome(
  raw: OfflineSyncCommandReconcileResult,
  reconciledAt: string,
): {
  outcome: RetryQueueUnknownOutcomeReconcileResult;
  evidence?: OfflineSyncCommandReconciliationEvidence;
} {
  if (typeof raw === 'string') return { outcome: raw };
  return {
    outcome: raw.outcome,
    evidence: {
      decision: raw.decision ?? raw.outcome,
      ...(raw.rawResponse === undefined ? {} : { rawResponse: raw.rawResponse }),
      ...(raw.serverUpdatedAt === undefined ? {} : { serverUpdatedAt: raw.serverUpdatedAt }),
      reconciledAt,
    },
  };
}

function withReconciliationEvidence<T extends OfflineSyncCommandReplayResult>(
  result: T,
  evidence?: OfflineSyncCommandReconciliationEvidence,
): T {
  if (!evidence) return result;
  return { ...result, reconciliationEvidence: evidence };
}

type OfflineSyncCommandSender = () => Promise<
  boolean | null | OfflineSyncCommandReplayDispatchOutcome
>;

function resolveCommandSender(
  command: OfflineSyncCommandEnvelope,
  handler: RetryOperationHandler,
  options: OfflineSyncCommandReplayOptions,
): OfflineSyncCommandSender | null {
  const commandDispatcher = options.commands?.[command.command as KnownOfflineSyncCommandKind];
  if (commandDispatcher) return () => commandDispatcher(command);

  const entityDispatcher = options.entities?.[command.entityType] as
    | OfflineSyncEntityReplayHandler<OfflineSyncEntityType>
    | undefined;
  if (entityDispatcher) return () => entityDispatcher(command as OfflineSyncCommandFor<OfflineSyncEntityType>);

  return resolveLegacyCommandSender(command, handler);
}

async function allowDispatch(
  command: OfflineSyncCommandEnvelope,
  options: OfflineSyncCommandReplayOptions,
): Promise<boolean> {
  if (!options.beforeDispatch) return true;
  try {
    return await options.beforeDispatch(command);
  } catch {
    return false;
  }
}

function isDispatchCurrent(options: OfflineSyncCommandReplayOptions): boolean {
  try {
    return options.isCurrent?.() ?? true;
  } catch {
    return false;
  }
}

function resolveLegacyCommandSender(
  command: OfflineSyncCommandEnvelope,
  handler: RetryOperationHandler,
): OfflineSyncCommandSender | null {
  const payload = asRecord(command.normalizedResultPatch);
  const ownerUserId = command.ownerUserId;
  const projectId = command.projectId ?? '';

  if (command.entityType === 'task') {
    if (isDeleteCommand(command)) {
      return () => handler.deleteTask(
        command.entityId,
        projectId,
        ownerUserId,
        true,
        command.baseUpdatedAt,
        command.operationId,
      );
    }
    const task = readPayloadEntity<Task>(payload, 'task');
    if (!task) return null;
    return () => handler.pushTask(task, projectId, ownerUserId, readWriteIntent(command), command.operationId);
  }

  if (command.entityType === 'project') {
    // RetryOperationHandler only exposes project upsert, not hard/soft delete.
    if (isDeleteCommand(command)) return null;
    const project = readPayloadEntity<Project>(payload, 'project');
    if (!project) return null;
    return () => handler.pushProject(project, ownerUserId, readStringArray(command.intent.taskIdsToDelete), undefined, command.operationId);
  }

  if (command.entityType === 'connection') {
    if (isDeleteCommand(command)) return null;
    const connection = readPayloadEntity<Connection>(payload, 'connection');
    if (!connection) return null;
    return () => handler.pushConnection(connection, projectId, ownerUserId, command.operationId);
  }

  if (command.entityType === 'black_box_entry') {
    if (!handler.pushBlackBoxEntry || isDeleteCommand(command)) return null;
    const entry = readPayloadEntity<BlackBoxEntry>(payload, 'entry');
    if (!entry) return null;
    return () => handler.pushBlackBoxEntry!(entry, ownerUserId, command.operationId);
  }

  return null;
}

function toRetryQueueItem(command: OfflineSyncCommandEnvelope): RetryQueueItem {
  const legacyType = command.entityType === 'black_box_entry'
    ? 'blackbox'
    : command.entityType as RetryQueueItem['type'];
  return {
    id: command.operationId,
    type: legacyType,
    operation: isDeleteCommand(command) ? 'delete' : 'upsert',
    data: command.normalizedResultPatch as unknown as RetryQueueItem['data'],
    projectId: command.projectId,
    retryCount: 0,
    createdAt: Date.parse(command.createdAtIso) || 0,
    sourceUserId: command.ownerUserId,
    operationId: command.operationId,
    ...(command.status === 'unknown' || command.status === 'sent' ? {
      lastFailure: {
        errorType: 'unknown',
        message: 'offline command remote outcome unknown',
        recordedAt: Date.parse(command.createdAtIso) || 0,
        remoteOutcome: 'unknown' as const,
      },
    } : {}),
  };
}

function readTaskWriteIntent(command: OfflineSyncCommandEnvelope): TaskWriteIntent | undefined {
  if (command.command === 'task.attachments.update') return 'task_attachment_update';
  if (command.command === 'task.move' || command.command === 'task.reorder'
    || command.command === 'task.detach' || command.command === 'task.assign') {
    return 'task_structure_update';
  }
  if (command.command === 'task.todo.update') return 'task_text_update';
  return readWriteIntent(command) ?? 'task_full_upsert';
}

function readWriteIntent(command: OfflineSyncCommandEnvelope): TaskWriteIntent | undefined {
  const value = command.intent.writeIntent;
  return typeof value === 'string' ? value as TaskWriteIntent : undefined;
}

function isDeleteCommand(command: OfflineSyncCommandEnvelope): boolean {
  return command.command.endsWith('.delete') || command.command.endsWith('.permanently_delete');
}

function isLegacyRetryEntity(entityType: OfflineSyncEntityType): boolean {
  return entityType === 'task'
    || entityType === 'project'
    || entityType === 'connection'
    || entityType === 'black_box_entry';
}

function isRegisteredCommand(command: string): command is KnownOfflineSyncCommandKind {
  return (OFFLINE_SYNC_COMMAND_KINDS as readonly string[]).includes(command);
}

function isIntentionallyQuarantinedCommand(command: string): boolean {
  return (OFFLINE_SYNC_INTENTIONALLY_QUARANTINED_COMMANDS as readonly string[]).includes(command);
}
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readPayloadEntity<T>(payload: Record<string, unknown>, key: string): T | null {
  const nested = payload[key];
  const candidate = nested && typeof nested === 'object' && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : payload;
  return typeof candidate['id'] === 'string' ? candidate as T : null;
}

function readStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
    ? value
    : undefined;
}
