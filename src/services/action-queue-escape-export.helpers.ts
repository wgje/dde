import { extractBackupActionQueueActionsForRestore, getQueuedActionRestoreOwnerHints,
  haveSameQueuedActionBusinessIdentity, haveSameQueuedActionRestoreSnapshots,
  mergeRestoredQueuedActions } from './action-queue-restore.helpers';
import { isPersistedQueuedAction } from './action-queue-identity.helpers';
import type { QueueBackupService } from './queue-backup.service';
import type { FocusConflictArchiveRecord } from './focus-conflict-archive.helpers';
import type { DeadLetterItem, QueuedAction } from './action-queue.types';
import {
  assertLegacyActionReviewDeviceEnvelope,
  assertLegacyActionReviewOwnerEnvelope,
  type LegacyActionReviewDeviceEnvelope,
  type LegacyActionReviewOwnerEnvelope,
} from './legacy-action-review-backup.helpers';
import {
  assertLegacyRetryReviewDeviceEnvelope,
  type LegacyRetryReviewDeviceEnvelope,
} from './legacy-retry-review-backup.helpers';

export interface ActionQueueEscapeExportInput {
  pendingActions: readonly QueuedAction[];
  deadLetterQueue: readonly DeadLetterItem[];
  frozenState: boolean;
  freezeReason: string | null;
  exportedAt?: string;
  ownerUserId?: string;
  focusConflictArchives?: FocusConflictArchiveRecord | null;
  focusConflictArchiveStatus?: 'captured' | 'unavailable' | 'not-captured';
  /** Owner-scoped legacy review records retained for inspection. */
  legacyRetryReview?: readonly unknown[];
  /** Owner-bound raw review evidence; never contains unknown/foreign payloads. */
  legacyActionReview?: LegacyActionReviewOwnerEnvelope;
  /** Separate device-only recovery material; may contain unknown/global raw and must never become an account package. */
  legacyActionReviewDeviceRecovery?: LegacyActionReviewDeviceEnvelope;
  /** Device-only unknown-owner RetryQueue bytes; inspect-only, never owner-assigned or replayed. */
  legacyRetryReviewDeviceRecovery?: LegacyRetryReviewDeviceEnvelope;
  /** Owner-scoped durable conflict evidence retained for inspection. */
  conflicts?: readonly unknown[];
  recoveryCoverage?: 'queue-materials-and-evidence' | 'queue-materials-only';
  /** Separate ActionQueue review coverage; 'not-captured' never claims completeness. */
  legacyActionReviewCoverage?: 'captured' | 'verified-absent' | 'incomplete' | 'not-captured';
  /** Preserve colliding original/current intents for inspection without authorizing replay. */
  archiveIdentityConflict?: {
    reason: 'archive-identity-conflict'; message: string;
    pendingActionIds: string[]; deadLetterActionIds: string[];
  };
}

export function buildActionQueueEscapeExportJson(input: ActionQueueEscapeExportInput): string {
  const ownerUserId = input.ownerUserId ?? inferEscapeOwner(input.pendingActions);
  return JSON.stringify({
    exportedAt: input.exportedAt ?? new Date().toISOString(),
    pendingActions: input.pendingActions,
    deadLetterQueue: input.deadLetterQueue,
    frozenState: input.frozenState,
    freezeReason: input.freezeReason,
    ...(ownerUserId === undefined ? {} : { ownerUserId }),
    ...(input.focusConflictArchives === undefined ? {} : { focusConflictArchives: input.focusConflictArchives }),
    focusConflictArchiveStatus: input.focusConflictArchiveStatus ?? 'not-captured',
    legacyRetryReview: input.legacyRetryReview ?? [],
    ...(input.legacyActionReview === undefined ? {} : { legacyActionReview: input.legacyActionReview }),
    ...(input.legacyActionReviewDeviceRecovery === undefined
      ? {}
      : { legacyActionReviewDeviceRecovery: input.legacyActionReviewDeviceRecovery }),
    ...(input.legacyRetryReviewDeviceRecovery === undefined
      ? {}
      : { legacyRetryReviewDeviceRecovery: input.legacyRetryReviewDeviceRecovery }),
    conflicts: input.conflicts ?? [],
    recoveryCoverage: input.recoveryCoverage ?? 'queue-materials-only',
    legacyActionReviewCoverage: input.legacyActionReviewCoverage ?? 'not-captured',
    ...(input.archiveIdentityConflict ? { archiveIdentityConflict: input.archiveIdentityConflict } : {}),
    metadata: { version: 1, source: 'action-queue-escape',
      ...(input.archiveIdentityConflict ? { restorePolicy: 'inspect-only' } : {}) },
  }, null, 2);
}

export interface ActionQueueEscapeRestoreResult {
  ownerUserId: string;
  restoredCount: number;
  queue: QueuedAction[];
  /** Full original export, including dead letters, frozen state and archives, remains inspectable/exportable. */
  sourceJson: string;
  recoveryEvidence: Readonly<Record<string, unknown>>;
}

/** Dedicated queue-only recovery seam. It does not import projects, dispatch actions, or thaw a frozen runtime. */
export async function restoreActionQueueEscapeExportJson(
  sourceJson: string,
  ownerUserId: string,
  queueBackup: Pick<QueueBackupService, 'updateQueueStrictly' | 'restoreQueueSnapshot'>,
  isCurrent: () => boolean = () => true,
): Promise<ActionQueueEscapeRestoreResult> {
  const { evidence, actions: restored } = parseActionQueueEscapeExportJson(sourceJson, ownerUserId);
  let restoredCount = 0;
  if (!isCurrent()) throw new Error('escape ActionQueue restore owner context changed');
  const result = await queueBackup.updateQueueStrictly(ownerUserId, current => {
    if (!isCurrent()) throw new Error('escape ActionQueue restore owner context changed');
    assertCompatibleEscapeRestore(current, restored, ownerUserId);
    const merged = mergeRestoredQueuedActions(current, restored);
    restoredCount = merged.restoredCount;
    return merged.queue;
  });
  if (result.status !== 'committed' && result.status !== 'no-write') {
    throw new Error(`escape ActionQueue restore not committed: ${result.status}`);
  }
  if (!isCurrent()) throw new Error('escape ActionQueue restore owner context changed after commit; inspect original export');
  const snapshot = await queueBackup.restoreQueueSnapshot(ownerUserId);
  if (!snapshot?.recordFound || !haveSameQueuedActionRestoreSnapshots(result.queue, snapshot.actions)) {
    throw new Error('escape ActionQueue restore readback unverified; original export retained');
  }
  return { ownerUserId, restoredCount, queue: snapshot.actions, sourceJson, recoveryEvidence: evidence };
}

/** The existing file preview shares the exact import owner/shape guards without a write. */
export function parseActionQueueEscapeExportJson(sourceJson: string, ownerUserId: string): {
  evidence: Record<string, unknown>; actions: QueuedAction[];
} {
  const evidence = readEscapeEvidence(JSON.parse(sourceJson) as unknown, ownerUserId);
  return { evidence, actions: extractBackupActionQueueActionsForRestore(evidence) };
}

function readEscapeEvidence(source: unknown, ownerUserId: string): Record<string, unknown> {
  if (!source || typeof source !== 'object' || Array.isArray(source) || ownerUserId.length === 0) {
    throw new Error('escape ActionQueue restore requires an owner-bound export');
  }
  const evidence = source as Record<string, unknown>;
  const metadata = evidence['metadata'] as Record<string, unknown> | null;
  if (!metadata || metadata['source'] !== 'action-queue-escape' || metadata['version'] !== 1
    || !Array.isArray(evidence['pendingActions']) || !evidence['pendingActions'].every(isPersistedQueuedAction)
    || !Array.isArray(evidence['deadLetterQueue']) || typeof evidence['frozenState'] !== 'boolean'
    || (evidence['freezeReason'] !== null && typeof evidence['freezeReason'] !== 'string')) {
    throw new Error('escape ActionQueue export is malformed or unsupported');
  }
  if (metadata['restorePolicy'] !== undefined || evidence['archiveIdentityConflict'] !== undefined) {
    throw new Error('escape ActionQueue export is inspect-only; reconcile archive identity before restore');
  }
  const declaredOwner = evidence['ownerUserId'] ?? inferEscapeOwner(evidence['pendingActions']);
  if (declaredOwner !== ownerUserId) throw new Error('escape ActionQueue export owner mismatch or unverified');
  if (evidence['legacyActionReview'] !== undefined) {
    assertLegacyActionReviewOwnerEnvelope(evidence['legacyActionReview'], ownerUserId);
  }
  if (evidence['legacyActionReviewDeviceRecovery'] !== undefined) {
    assertLegacyActionReviewDeviceEnvelope(evidence['legacyActionReviewDeviceRecovery']);
  }
  if (evidence['legacyRetryReviewDeviceRecovery'] !== undefined) {
    assertLegacyRetryReviewDeviceEnvelope(evidence['legacyRetryReviewDeviceRecovery']);
  }
  if (evidence['legacyActionReviewCoverage'] !== undefined
    && evidence['legacyActionReviewCoverage'] !== 'captured'
    && evidence['legacyActionReviewCoverage'] !== 'verified-absent'
    && evidence['legacyActionReviewCoverage'] !== 'incomplete'
    && evidence['legacyActionReviewCoverage'] !== 'not-captured') {
    throw new Error('escape ActionQueue review coverage is invalid');
  }
  for (const action of evidence['pendingActions']) {
    if (getQueuedActionRestoreOwnerHints(action).length !== 1) {
      throw new Error('escape ActionQueue action owner is unverified');
    }
    assertActionOwnerHints(action, ownerUserId);
  }
  return evidence;
}

function inferEscapeOwner(actions: readonly QueuedAction[]): string | undefined {
  if (actions.length === 0) return undefined;
  const hints = actions.map(getQueuedActionRestoreOwnerHints);
  if (hints.some(owners => owners.length !== 1)) return undefined;
  const owners = new Set(hints.map(values => values[0]));
  return owners.size === 1 ? hints[0][0] : undefined;
}

function assertActionOwnerHints(action: QueuedAction, ownerUserId: string): void {
  if (getQueuedActionRestoreOwnerHints(action).some(owner => owner !== ownerUserId)) {
    throw new Error('escape ActionQueue action owner mismatch');
  }
}

function assertCompatibleEscapeRestore(current: QueuedAction[], restored: QueuedAction[], ownerUserId: string): void {
  if (!current.every(isPersistedQueuedAction)) throw new Error('escape ActionQueue current snapshot is malformed');
  for (const action of current) assertActionOwnerHints(action, ownerUserId);
  const observed = [...current];
  for (const action of restored) {
    const collision = observed.find(existing => existing.id === action.id || existing.operationId === action.operationId);
    if (collision && !haveSameQueuedActionBusinessIdentity(collision, action)) {
      throw new Error('escape ActionQueue operation already belongs to a different command');
    }
    if (!collision) observed.push(action);
  }
}

export function buildActionQueueEscapeExportFilename(exportedAt = new Date().toISOString()): string {
  return `nanoflow-pending-sync-${exportedAt.slice(0, 19).replace(/:/g, '-')}.json`;
}

export function downloadActionQueueEscapeExport(json: string): void {
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = buildActionQueueEscapeExportFilename();
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
