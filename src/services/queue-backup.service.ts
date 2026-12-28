import type { ProjectConflictResolutionSettlementInput } from './project-conflict-resolution-settlement.helpers';
import { filterArchivedFocusActions, filterArchivedFocusDeadLetters } from './focus-conflict-archive-queue.helpers';
import {
  normalizeQueuedActionId,
  normalizeQueuedActionOperationId,
} from './action-queue-outbox-normalization.helpers';
/**
 * QueueBackupService — IndexedDB 队列备份服务
 *
 * 职责：
 * - IndexedDB 备份数据库管理
 * - 队列备份写入与恢复
 * - Legacy 备份迁移处理
 *
 * 从 ActionQueueStorageService 抽离（2026-05-13）
 */
import { Injectable, inject } from '@angular/core';
import { LoggerService } from './logger.service';
import { archiveFocusConflictInDatabase, archiveResolvedProjectConflictsInDatabase, archiveTaskReplayIdentityConflictInDatabase,
  backupDeadLettersWithFocusArchives, decodeFocusConflictArchiveRecord,
  getFocusConflictArchiveRecordId, readFocusConflictArchivesInDatabase, readTaskReplayIdentityConflictArchivesInDatabase,
  type FocusConflictArchive, type FocusConflictArchiveRecord, type FocusConflictArchiveResult, type FocusConflictLocalReplacement,
  type FocusConflictRemoteEvidence, type ProjectConflictResolutionArchiveResult,
  type TaskReplayIdentityConflictArchiveResult,
} from './focus-conflict-archive.helpers';
import type {
  TaskReplayIdentityConflictArchive,
  TaskReplayIdentityConflictArchiveInput,
} from './queue-conflict-recovery.helpers';
import type {
  DeadLetterItem,
  QueuedAction,
  QueueBackupPersonalRestoreAbandonCommandV2,
  QueueBackupPersonalRestoreCommand,
  QueueBackupPersonalRestoreCommandV2,
  QueueBackupPersonalRestoreIdentityStateV2,
  QueueBackupPersonalRestoreResultV2,
  QueueBackupPersonalRestoreResult,
  QueueBackupPersonalRestoreTransition,
  QueueBackupPersonalRestoreTransitionV2,
} from './action-queue.types';
import { inspectLocalHandoffProtection } from './action-queue-held-action.controller';
import { SnapshotDurableAuthority, verifySnapshotLocalMutationProof, type SnapshotLocalMutationCommitLineageInspection } from './offline-snapshot-durable-authority';
import {
  classifyHistoricalLocalMutationCoverage,
  formatHistoricalLocalMutationCoverageReason,
  type HistoricalLocalMutationCoverage,
} from './queue-backup-local-mutation-recovery.helpers';
import {
  QUEUE_BACKUP_LOCAL_MUTATION_MAX_INLINE_WINDOW,
  boundQueueBackupLocalMutationJournal,
  mergeQueueBackupLocalMutationJournalRows,
  queueBackupLocalMutationEntryRows,
  queueBackupLocalMutationClaimIds,
  queueBackupLocalMutationClaimRows,
  queueBackupLocalMutationEntryRowId,
  queueBackupLocalMutationEntryRowPrefix,
  readQueueBackupLocalMutationEntryRows,
  isQueueBackupLocalMutationEntryRow,
  isQueueBackupLocalMutationClaimRowIdOwned,
  queueBackupLocalMutationLegacyWitnessRow,
} from './queue-backup-local-mutation-entry-store';
import { findGenericSnapshotHandoffRejection } from './queue-backup-snapshot-handoff-authority.helpers';
import {
  appendDeadLetterRecoveryTransaction,
  filterDeadLettersByRemovals,
  readDeadLetterRemovalDigests,
  removeDeadLetterRecoveryTransaction,
} from './queue-backup-deadletter-write.helpers';
import {
  canonicalizePersistedValue,
  digestPersistedActions,
  getQueueBackupPersonalRestoreReceiptId,
  isQueueBackupPersonalRestoreTransition,
  planQueueBackupPersonalRestore,
  preservesPreparedRestoreActions,
  type QueueBackupPersonalRestorePlan,
} from './action-queue-identity.helpers';
import {
  createQueueBackupPersonalRestoreAuthority,
  getQueueBackupPersonalRestoreCatalogId,
  isQueueBackupPersonalRestoreTransitionV2,
  preservesPreparedRestoreActionsV2,
  validateQueueBackupPersonalRestoreIdentity,
  type QueueBackupPersonalRestorePlanV2,
  type QueueBackupPersonalRestoreSnapshotV2,
} from './queue-backup-personal-restore-transition.helpers';
import {
  createQueueBackupRestoreProviderRawSnapshot,
  projectQueueBackupRestoreProviderEvidence,
  projectQueueBackupRestoreUnreadableEvidence,
  validateQueueBackupRestoreProviderAccess,
  type QueueBackupRestoreProviderResult,
  type QueueBackupRestoreProviderUnreadableReason,
} from './queue-backup-restore-provider.helpers';
import {
  createQueueBackupLocalMutationIntent,
  type QueueBackupLocalMutationAuthGuard,
  type QueueBackupLocalMutationEntryInspection,
  findQueueBackupLocalMutationActionConflict,
  hasExactQueueBackupLocalMutationProof,
  isQueueBackupLocalMutationEntryCurrent,
  planActivateQueueBackupLocalMutationJournal,
  planPrepareQueueBackupLocalMutationJournal,
  preservedQueueBackupLocalMutationJournal,
  retirePreparedQueueBackupLocalMutationJournal,
  validateQueueBackupLocalMutationJournalEntry,
  type QueueBackupLocalMutationActivateResult,
  type QueueBackupLocalMutationJournal,
  type QueueBackupLocalMutationPrepareResult,
  type QueueBackupLocalMutationProofToken,
  type QueueBackupLocalMutationSealBinding,
} from './queue-backup-local-mutation-journal';
/**
 * SHA-256 of a canonical JSON value for legacy evidence migration.
 *
 * Prepare runs inside a live IndexedDB readwrite transaction. Awaiting Web Crypto
 * there would let the transaction auto-commit between the claim check and the
 * write, so the digest must be synchronous. This is only used once per legacy
 * record (first row-backed prepare), never on the steady-state hot path.
 */
function sha256CanonicalValue(value: unknown): string {
  const bytes = new TextEncoder().encode(canonicalizePersistedValue(value));
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  new DataView(padded.buffer).setUint32(padded.length - 4, bitLength >>> 0, false);
  new DataView(padded.buffer).setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000), false);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  let h0 = 0x6a09e667; let h1 = 0xbb67ae85; let h2 = 0x3c6ef372; let h3 = 0xa54ff53a;
  let h4 = 0x510e527f; let h5 = 0x9b05688c; let h6 = 0x1f83d9ab; let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotate = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = (padded[offset + i * 4] << 24) | (padded[offset + i * 4 + 1] << 16)
      | (padded[offset + i * 4 + 2] << 8) | padded[offset + i * 4 + 3];
    for (let i = 16; i < 64; i++) {
      const s0 = rotate(w[i - 15], 7) ^ rotate(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotate(w[i - 2], 17) ^ rotate(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0; let b = h1; let c = h2; let d = h3; let e = h4; let f = h5; let g = h6; let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const hex = [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(word => word.toString(16).padStart(8, '0')).join('');
  return `sha256:${hex}`;
}

export const QUEUE_BACKUP_DB_NAME = 'nanoflow-queue-backup';
export const QUEUE_BACKUP_DB_VERSION = 1;
export const QUEUE_BACKUP_STORE_NAME = 'queue-backup';
export const QUEUE_BACKUP_NO_WRITE = Symbol('queue-backup-no-write');
export interface QueueBackupLocalMutationReloadEntryInspection {
  readonly intentIdentity: string;
  readonly candidateId: string;
  readonly ordinal?: number;
  readonly preparedAt: string;
  readonly actionIds: readonly string[];
  readonly operationIds: readonly string[];
  readonly touchedEntities: readonly { readonly entityType: string; readonly entityId: string }[];
  readonly disposition: 'current-unsealed' | 'historical-committed-covered'
    | 'historical-committed-retained' | 'not-current-committed' | 'unreadable';
  readonly reason: string;
  readonly currentCandidateId?: string;
  readonly currentOrdinal?: number;
  readonly coverage?: HistoricalLocalMutationCoverage;
  readonly matchedActionIds?: readonly string[];
  readonly successorActionIds?: readonly string[];
  readonly successorIntentIdentities?: readonly string[];
  readonly lineageReason?: string;
}

export type QueueBackupLocalMutationReloadInspection =
  | { readonly status: 'clear'; readonly reason: 'NO_PREPARED_INTENT' | 'HISTORICAL_COMMITTED_INTENT_COVERED';
    readonly entries: readonly QueueBackupLocalMutationReloadEntryInspection[] }
  | { readonly status: 'pending'; readonly reason: 'CURRENT_UNSEALED_INTENT'
    | 'PREPARED_INTENT_NOT_CURRENT_COMMITTED' | 'HISTORICAL_COMMITTED_INTENT_RETAINED';
    readonly entries: readonly QueueBackupLocalMutationReloadEntryInspection[] }
  | { readonly status: 'unreadable'; readonly reason: 'LOCAL_MUTATION_JOURNAL_UNREADABLE' | 'LOCAL_MUTATION_RECOVERY_UNREADABLE';
    readonly entries: readonly QueueBackupLocalMutationReloadEntryInspection[] };

export type QueueBackupLocalMutationSettlementResult =
  | { readonly status: 'settled'; readonly entries: readonly QueueBackupLocalMutationJournal['entries'][number][] }
  | { readonly status: 'nothing-to-settle' }
  | { readonly status: 'conflict'; readonly reason: string }
  | { readonly status: 'storage-failed' };

interface QueueBackupCoveredHistoricalDecision {
  readonly entry: QueueBackupLocalMutationJournal['entries'][number];
  readonly historicalOrdinal: number;
  readonly coverage: HistoricalLocalMutationCoverage;
  readonly successorActionIds: readonly string[];
}

interface QueueBackupValidatedActivatedSuccessor {
  readonly ordinal: number;
  readonly entry: QueueBackupLocalMutationJournal['entries'][number];
  readonly canonicalEntry: string;
}

interface QueueBackupLocalMutationReloadInternal {
  readonly inspection: QueueBackupLocalMutationReloadInspection;
  readonly covered: readonly QueueBackupCoveredHistoricalDecision[];
  readonly activatedSuccessors: readonly QueueBackupValidatedActivatedSuccessor[];
}

export function preserveQueueBackupWithoutWrite(queue: QueuedAction[]): QueuedAction[] {
  Object.defineProperty(queue, QUEUE_BACKUP_NO_WRITE, {
    value: true,
    configurable: true,
  });
  return queue;
}
function consumeQueueBackupNoWriteDecision(queue: QueuedAction[]): boolean {
  if (!Reflect.has(queue, QUEUE_BACKUP_NO_WRITE)) {
    return false;
  }
  Reflect.deleteProperty(queue, QUEUE_BACKUP_NO_WRITE);
  return true;
}


/** Normalize persisted identity fields only; syncState and all other evidence stay exact. */
function normalizeSnapshotActionIdentity(action: QueuedAction): QueuedAction {
  const operationId = normalizeQueuedActionOperationId(action.operationId, action.id);
  return {
    ...action,
    id: normalizeQueuedActionId(action.id, operationId),
    operationId,
    localCommittedAt: typeof action.localCommittedAt === 'number'
      ? action.localCommittedAt
      : action.timestamp,
  };
}

function snapshotActionsCanonical(actions: QueuedAction[]): string {
  return canonicalizePersistedValue(actions.map(normalizeSnapshotActionIdentity));
}

/** Exact persisted queue state; identity compatibility only, never syncState normalization. */
export function haveExactQueuedActionSnapshotState(
  left: QueuedAction[],
  right: QueuedAction[],
): boolean {
  return snapshotActionsCanonical(left) === snapshotActionsCanonical(right);
}

/**
 * 队列备份记录
 */
export interface QueueBackupRecord {
  id: string;
  ownerUserId: string;
  actions: QueuedAction[];
  savedAt: string;
  personalRestoreTransition?: QueueBackupPersonalRestoreTransition | QueueBackupPersonalRestoreTransitionV2;
  /** Versioned local mutation evidence. Legacy writers must preserve this field. */
  localMutationJournal?: QueueBackupLocalMutationJournal;
}
export interface DeadLetterBackupRecord {
  id: string;
  ownerUserId: string;
  deadLetters: DeadLetterItem[];
  savedAt: string;
}
/** Separate evidence record for explicit user-authorized dead-letter removal; never mixed into queue snapshots. */
export interface DeadLetterRemovalRecord {
  id: string;
  ownerUserId: string;
  removed: string[];
  savedAt: string;
}
export interface QueueBackupUpdateContext {
  /** True when the owner already has an IndexedDB record, even if that record contains an empty queue. */
  recordFound: boolean;
}

export interface QueueBackupRestoreSnapshot {
  recordFound: boolean;
  actions: QueuedAction[];
  savedAt: string | null;
}

export type QueueBackupReloadWitnessEntry<T> =
  | { status: 'verified-absent' }
  | { status: 'verified-present'; items: T[] };

export type QueueBackupReloadWitnessRead =
  | {
      status: 'verified';
      actionQueue: QueueBackupReloadWitnessEntry<QueuedAction>;
      deadLetters: QueueBackupReloadWitnessEntry<DeadLetterItem>;
      focusConflictArchive?: FocusConflictArchiveRecord | null;
      deadLetterRemovalEvidence?: string[];
    }
  | {
      status: 'error';
      reason: 'indexeddb-unavailable' | 'read-error' | 'corrupt-record';
    }
  | { status: 'legacy-ambiguous' }
  | { status: 'foreign-owner' };

export type QueueBackupProtectedHandoffReason =
  | 'required'
  | 'reserved'
  | 'effects-applied'
  | 'complete'
  | 'malformed';

export type QueueBackupStrictUpdateResult =
  | { status: 'committed'; queue: QueuedAction[] }
  | { status: 'no-write'; queue: QueuedAction[] }
  | { status: 'protected-restore' }
  | {
    status: 'protected-handoff';
    reason: QueueBackupProtectedHandoffReason;
    actionIds: string[];
  }
  | { status: 'storage-failed' };

export type QueueBackupUnclaimedRestoreTransitionState =
  | 'absent'
  | 'active'
  | 'unknown';

/** Exact durable queue observed before a full-snapshot write is prepared. */
export interface QueueBackupSnapshotBaseline {
  recordFound: boolean;
  actions: QueuedAction[];
}

export type QueueBackupSnapshotCommitResult = QueueBackupStrictUpdateResult
  | { status: 'stale'; queue: QueuedAction[] };

type QueueBackupMutationIntent = 'normal' | 'explicit-full-wipe' | 'generic-snapshot';
export type QueueBackupProjectRetryResult = QueueBackupStrictUpdateResult
  | { status: 'archived'; queue: QueuedAction[]; record: FocusConflictArchiveRecord }
  | { status: 'intent-retained'; queue: QueuedAction[] }
  | { status: 'identity-conflict'; queue: QueuedAction[] };
interface ProjectRetryArchiveGuard {
  record: FocusConflictArchiveRecord | null;
  seal: string;
  changed: boolean;
  archived: boolean;
  retained: boolean;
  identityConflict: boolean;
}


/**
 * Legacy 队列审查条目
 */
export interface LegacyQueueReviewItem {
  action: QueuedAction;
  source: 'legacy-global-queue' | 'legacy-idb-backup';
  capturedAt: string;
  ownerUserId: string;
}

const LEGACY_QUEUE_BACKUP_RECORD_ID = 'nanoflow-queue-backup-v1';
const LEGACY_UNKNOWN_OWNER_USER_ID = '__legacy_unknown__';

@Injectable({ providedIn: 'root' })
export class QueueBackupService {
  private readonly logger = inject(LoggerService).category('QueueBackup');
  private readonly personalRestoreAuthority = createQueueBackupPersonalRestoreAuthority();

  /**
   * 生成用户专属的备份记录 ID
   */
  getQueueBackupRecordId(ownerUserId: string): string {
    return `queue-backup:${ownerUserId}`;
  }

  getDeadLetterBackupRecordId(ownerUserId: string): string {
    return `dead-letter-backup:${ownerUserId}`;
  }

  getDeadLetterRemovalRecordId(ownerUserId: string): string {
    return `dead-letter-removal:${ownerUserId}`;
  }

  /**
   * Seed or import a complete owner queue when no concurrent runtime writer exists.
   * Runtime snapshot persistence must use backupQueueSnapshotIfCurrent instead.
   */
  async backupQueue(queue: QueuedAction[], ownerUserId: string): Promise<boolean> {
    const result = await this.updateQueueWithIntent(ownerUserId, () => queue, 'generic-snapshot');
    return result.status === 'committed';
  }

  async appendDeadLettersStrictly(deadLetters: DeadLetterItem[], ownerUserId: string, seed: DeadLetterItem[] = []): Promise<DeadLetterItem[] | null> {
    if (typeof indexedDB === 'undefined' || !ownerUserId) return null;
    let db: IDBDatabase | undefined;
    try {
      const captured = structuredClone(deadLetters);
      const capturedSeed = structuredClone(seed);
      db = await this.openQueueBackupDb();
      return await appendDeadLetterRecoveryTransaction(db, QUEUE_BACKUP_STORE_NAME,
        this.getDeadLetterBackupRecordId(ownerUserId), this.getDeadLetterRemovalRecordId(ownerUserId),
        ownerUserId, captured, capturedSeed);
    } catch (error) {
      this.logger.warn('IndexedDB 原子追加死信失败，保留原操作', { ownerUserId, error });
    } finally { db?.close(); }
    return null;
  }

  async snapshotDeadLetters(deadLetters: DeadLetterItem[], ownerUserId: string): Promise<DeadLetterItem[] | null> {
    if (typeof indexedDB === 'undefined' || !ownerUserId) return null;
    let db: IDBDatabase | undefined;
    try {
      const captured = structuredClone(deadLetters);
      db = await this.openQueueBackupDb();
      return await backupDeadLettersWithFocusArchives(db, this.focusArchiveStoreOptions(ownerUserId), captured);
    } catch (error) {
      this.logger.error('IndexedDB 死信快照合并异常', error);
    } finally { db?.close(); }
    return null;
  }

  async removeDeadLettersExactly(observed: DeadLetterItem[], ownerUserId: string): Promise<DeadLetterItem[] | null> {
    if (typeof indexedDB === 'undefined' || !ownerUserId) return null;
    let db: IDBDatabase | undefined;
    try {
      const captured = structuredClone(observed);
      db = await this.openQueueBackupDb();
      return await removeDeadLetterRecoveryTransaction(db, QUEUE_BACKUP_STORE_NAME,
        this.getDeadLetterBackupRecordId(ownerUserId), this.getDeadLetterRemovalRecordId(ownerUserId),
        ownerUserId, captured);
    } catch (error) {
      this.logger.warn('IndexedDB 精确移除死信失败，保留原恢复记录', { ownerUserId, error });
    } finally { db?.close(); }
    return null;
  }

  /**
   * Commit a complete snapshot only while the durable queue still matches the observed baseline.
   * A stale baseline preserves the newer durable queue and never reports a successful overwrite.
   */
  async backupQueueSnapshotIfCurrent(
    queue: QueuedAction[],
    ownerUserId: string,
    baseline: QueueBackupSnapshotBaseline,
  ): Promise<QueueBackupSnapshotCommitResult> {
    let candidate: QueuedAction[];
    let expectedActions: QueuedAction[];
    try {
      // Normalize only for identity comparison. The candidate write keeps its real
      // syncState (for example syncing) and matches the established backupQueue contract.
      candidate = structuredClone(queue);
      expectedActions = structuredClone(baseline.actions);
    } catch (error) {
      this.logger.error('IndexedDB 队列快照基线捕获失败', error);
      return { status: 'storage-failed' };
    }
    const expectedRecordFound = baseline.recordFound;

    let stale = false;
    const result = await this.updateQueueWithIntent(ownerUserId, (current, context) => {
      const unchanged = context.recordFound === expectedRecordFound
        && snapshotActionsCanonical(current) === snapshotActionsCanonical(expectedActions);
      if (!unchanged) {
        stale = true;
        return preserveQueueBackupWithoutWrite(current);
      }
      return candidate;
    }, 'normal');

    return stale && (result.status === 'committed' || result.status === 'no-write')
      ? { status: 'stale', queue: result.queue }
      : result;
  }

  async readFocusConflictArchiveRecordForOwner(ownerUserId: string): Promise<FocusConflictArchiveRecord | null> {
    if (typeof indexedDB === 'undefined') return null;
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      const [raw] = await this.readQueueBackupStoreValues(db, [getFocusConflictArchiveRecordId(ownerUserId)]);
      return await decodeFocusConflictArchiveRecord(raw, ownerUserId);
    } catch {
      // eslint-disable-next-line no-restricted-syntax -- best-effort cache read; absence is represented as null.
      return null;
    } finally { db?.close(); }
  }

  getFocusConflictArchiveRecordId(ownerUserId: string): string {
    return getFocusConflictArchiveRecordId(ownerUserId);
  }

  private focusArchiveStoreOptions(ownerUserId: string) {
    return { ownerUserId, storeName: QUEUE_BACKUP_STORE_NAME,
      deadLetterId: this.getDeadLetterBackupRecordId(ownerUserId),
      archiveRecordId: this.getFocusConflictArchiveRecordId(ownerUserId) };
  }

  async archiveFocusConflict(ownerUserId: string, item: DeadLetterItem,
    evidence: FocusConflictRemoteEvidence, isCurrent: () => boolean = () => true,
    replacement?: FocusConflictLocalReplacement,
    supersededAttempts: DeadLetterItem[] = []): Promise<FocusConflictArchiveResult> {
    if (typeof indexedDB === 'undefined') return { status: 'storage-failed' };
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      return await archiveFocusConflictInDatabase(
        db, this.focusArchiveStoreOptions(ownerUserId), item, evidence, isCurrent, replacement,
        supersededAttempts,
      );
    } catch (error) {
      this.logger.warn('Focus 冲突归档写入异常', error);
      return { status: 'storage-failed' };
    }
    finally { db?.close(); }
  }

  async archiveResolvedProjectConflicts(
    input: ProjectConflictResolutionSettlementInput, isCurrent: () => boolean,
    additionalDeadLetters: DeadLetterItem[] = [],
  ): Promise<ProjectConflictResolutionArchiveResult> {
    if (typeof indexedDB === 'undefined') return { status: 'storage-failed' };
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      return await archiveResolvedProjectConflictsInDatabase(db,
        this.focusArchiveStoreOptions(input.ownerUserId), input, isCurrent, additionalDeadLetters);
    } catch { return { status: 'storage-failed' }; }
    finally { db?.close(); }
  }

  async archiveTaskReplayIdentityConflict(
    ownerUserId: string,
    item: DeadLetterItem,
    evidence: Omit<TaskReplayIdentityConflictArchiveInput, 'ownerUserId' | 'item'>,
    removeSource: boolean,
    isCurrent: () => boolean = () => true,
  ): Promise<TaskReplayIdentityConflictArchiveResult> {
    if (typeof indexedDB === 'undefined') return { status: 'storage-failed' };
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      return await archiveTaskReplayIdentityConflictInDatabase(
        db, this.focusArchiveStoreOptions(ownerUserId), item, evidence, removeSource, isCurrent,
      );
    } catch (error) {
      this.logger.warn('Task replay identity conflict archive write failed', { ownerUserId, error });
      return { status: 'storage-failed' };
    } finally { db?.close(); }
  }

  async restoreTaskReplayIdentityConflictArchives(
    ownerUserId: string,
  ): Promise<TaskReplayIdentityConflictArchive[] | null> {
    if (typeof indexedDB === 'undefined') return null;
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      return await readTaskReplayIdentityConflictArchivesInDatabase(
        db, this.focusArchiveStoreOptions(ownerUserId),
      );
    } catch (error) {
      this.logger.warn('Task replay identity conflict archive read failed', { ownerUserId, error });
      // eslint-disable-next-line no-restricted-syntax -- A failed read is exposed as null so recovery callers fail closed and retain source evidence.
      return null;
    } finally { db?.close(); }
  }

  async restoreFocusConflictArchives(ownerUserId: string): Promise<FocusConflictArchive[] | null> {
    if (typeof indexedDB === 'undefined') return null;
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      return await readFocusConflictArchivesInDatabase(db, this.focusArchiveStoreOptions(ownerUserId));
    } catch (error) {
      this.logger.warn('读取 Focus 冲突归档异常', error);
      // Read-only recovery API must fail closed without inventing archive entries.
      // eslint-disable-next-line no-restricted-syntax
      return null;
    }
    finally { db?.close(); }
  }


  async filterArchivedFocusConflictDeadLetters(ownerUserId: string, items: DeadLetterItem[]): Promise<DeadLetterItem[] | null> {
    if (typeof indexedDB === 'undefined') return null;
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      const archiveId = getFocusConflictArchiveRecordId(ownerUserId);
      const removalId = this.getDeadLetterRemovalRecordId(ownerUserId);
      const [rawArchive, rawRemovals] = await this.readQueueBackupStoreValues(db, [archiveId, removalId]);
      const removed = readDeadLetterRemovalDigests(rawRemovals, removalId, ownerUserId);
      if (!removed) throw new Error('Invalid dead-letter removal evidence');
      const visible = filterDeadLettersByRemovals(ownerUserId, items, removed);
      if (!visible) throw new Error('Cannot compare dead-letter removal evidence');
      const archive = await decodeFocusConflictArchiveRecord(rawArchive, ownerUserId);
      return filterArchivedFocusDeadLetters(visible, archive);
    } catch (error) {
      this.logger.warn('过滤已归档 Focus 冲突异常', error);
      // Filter failure must retain the source dead-letter material.
      // eslint-disable-next-line no-restricted-syntax
      return null;
    }
    finally { db?.close(); }
  }

  async backupDeadLetters(deadLetters: DeadLetterItem[], ownerUserId: string): Promise<boolean> {
    return (await this.snapshotDeadLetters(deadLetters, ownerUserId)) !== null;
  }

  /**
   * 在同一个 IndexedDB readwrite transaction 中更新 owner 队列。
   *
   * 这条路径用于 Outbox 的 read-modify-write 场景：追加、合并、收口都必须基于
   * 最新持久化队列计算，不能先 restore 再 backup，否则多标签页或并发操作会互相覆盖。
   */
  async updateQueue(
    ownerUserId: string,
    updater: (queue: QueuedAction[], context: QueueBackupUpdateContext) => QueuedAction[],
  ): Promise<QueuedAction[] | null> {
    const result = await this.updateQueueStrictly(ownerUserId, updater);
    return result.status === 'committed' || result.status === 'no-write'
      ? result.queue
      : null;
  }

  updateQueueStrictly(
    ownerUserId: string,
    updater: (queue: QueuedAction[], context: QueueBackupUpdateContext) => QueuedAction[],
  ): Promise<QueueBackupStrictUpdateResult> {
    return this.updateQueueWithIntent(ownerUserId, updater, 'normal');
  }

  /** A stale tab may retry only while its original operation is not already resolved. */
  async retryProjectDeadLetterForOwner(
    ownerUserId: string, action: QueuedAction, fallbackQueue: QueuedAction[], isCurrent: () => boolean,
  ): Promise<QueueBackupProjectRetryResult> {
    const guard: ProjectRetryArchiveGuard = { record: null, seal: '', changed: false, archived: false,
      retained: false, identityConflict: false };
    const source = structuredClone(action), fallback = structuredClone(fallbackQueue);
    const identity = (value: QueuedAction): string => canonicalizePersistedValue({
      operationId: value.operationId, type: value.type, entityType: value.entityType, entityId: value.entityId,
      payload: value.payload, timestamp: value.timestamp, localCommittedAt: value.localCommittedAt,
    });
    const archiveState = (value: QueuedAction): 'archived' | 'unmatched' | 'identity-conflict' => {
      if (!guard.record) return 'unmatched';
      try {
        return filterArchivedFocusActions([value], { ...guard.record, archives: [] }).length === 0 ? 'archived' : 'unmatched';
      } catch { return 'identity-conflict'; }
    };
    const result = await this.updateQueueWithIntent(ownerUserId, (queue, context) => {
      if (!isCurrent()) throw new Error('Project dead-letter retry owner changed');
      const base = context.recordFound ? queue : fallback;
      const sourceArchiveState = archiveState(source);
      if (sourceArchiveState === 'identity-conflict') {
        guard.identityConflict = true;
        return preserveQueueBackupWithoutWrite(queue);
      }
      if (sourceArchiveState === 'archived') {
        guard.archived = true;
        return base.filter(value => value.id !== source.id || identity(value) !== identity(source));
      }
      if (base.some(value => (value.id === source.id || value.operationId === source.operationId)
        && (identity(value) !== identity(source) || value.syncState === 'syncing'))) {
        guard.retained = true;
        return context.recordFound ? preserveQueueBackupWithoutWrite(queue) : base;
      }
      return [...base.filter(value => value.id !== source.id), source];
    }, 'normal', guard);
    if (result.status !== 'committed' && result.status !== 'no-write') return result;
    if (guard.identityConflict) return { status: 'identity-conflict', queue: result.queue };
    if (guard.archived && guard.record) return { status: 'archived', queue: result.queue, record: guard.record };
    return guard.retained ? { status: 'intent-retained', queue: result.queue } : result;
  }


  /**
   * One-time evidence migration for records written before entry rows existed.
   * The digest is synchronous because the caller is inside a live transaction.
   */
  private legacyInlineMigrationEvidence(journal: QueueBackupLocalMutationJournal): QueueBackupLocalMutationJournal {
    if (journal.journalEntryRows === 1) return journal;
    return {
      ...journal,
      legacyInlineSha256: sha256CanonicalValue(journal.entries),
      legacyInlineCount: journal.entries.length,
    };
  }

  /**
   * Persist an immutable prepared local-mutation intent. It never appends runnable
   * queue actions. Exact retry is idempotent; an operation-id reuse with changed
   * intent is refused without replacing the original evidence.
   */
  async prepareLocalMutationJournal(
    ownerUserId: string,
    intentInput: Parameters<typeof createQueueBackupLocalMutationIntent>[0],
  ): Promise<QueueBackupLocalMutationPrepareResult> {
    if (typeof indexedDB === 'undefined' || !ownerUserId || intentInput.ownerUserId !== ownerUserId) {
      return { status: 'rejected', reason: 'owner-mismatch' };
    }
    let built: Awaited<ReturnType<typeof createQueueBackupLocalMutationIntent>>;
    try {
      built = await createQueueBackupLocalMutationIntent(intentInput);
    } catch {
      return { status: 'malformed-intent' };
    }
    const intentCanonical = canonicalizePersistedValue(built.intent);
    const expectedPayloadBinding = await digestPersistedActions([...built.intent.actions]);
    if (expectedPayloadBinding !== built.intent.expectedSnapshot.payloadBinding) {
      return { status: 'malformed-intent' };
    }
    const recordId = this.getQueueBackupRecordId(ownerUserId);
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      return await new Promise<QueueBackupLocalMutationPrepareResult>((resolve) => {
        let settled = false;
        let pendingResult: QueueBackupLocalMutationPrepareResult | null = null;
        const settle = (result: QueueBackupLocalMutationPrepareResult): void => {
          if (!settled) { settled = true; resolve(result); }
        };
        const tx = db!.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
        const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
        const request = store.get(recordId);
        const exactRowRequest = store.get(
          queueBackupLocalMutationEntryRowId(ownerUserId, built.intentIdentity),
        );
        exactRowRequest.onerror = () => { settle({ status: 'storage-failed' }); tx.abort(); };
        request.onerror = () => { settle({ status: 'storage-failed' }); tx.abort(); };
        let headerRead = false;
        let exactRowRead = false;
        const finishPrepareReads = (): void => {
          if (!headerRead || !exactRowRead) return;
          const existing = request.result as QueueBackupRecord | undefined;
          if (existing !== undefined && !this.isQueueBackupRecordForOwner(existing, recordId, ownerUserId)) {
            settle({ status: 'rejected', reason: 'malformed-record' });
            tx.abort();
            return;
          }
          try {
            const journal = preservedQueueBackupLocalMutationJournal(existing?.localMutationJournal);
            const rawExactRow = exactRowRequest.result;
            let exactRowEntry: QueueBackupLocalMutationJournal['entries'][number] | undefined;
            if (rawExactRow !== undefined) {
              if (!isQueueBackupLocalMutationEntryRow(rawExactRow, ownerUserId, built.intentIdentity)) {
                settle({ status: 'conflict', reason: 'malformed-journal' });
                tx.abort();
                return;
              }
              exactRowEntry = rawExactRow.entry;
              if (canonicalizePersistedValue(exactRowEntry.intent) !== intentCanonical) {
                settle({ status: 'conflict', reason: 'intent-conflict' });
                tx.abort();
                return;
              }
            }
            const planned = planPrepareQueueBackupLocalMutationJournal(
              journal, built.intent, built.intentIdentity, new Date().toISOString(),
              journal.journalRetirementGeneration ?? 0,
            );
            if ('conflict' in planned) {
              settle({ status: 'conflict', reason: 'intent-conflict' });
              tx.abort();
              return;
            }
            // A retry may have been evicted from the bounded inline window. The
            // exact row is authoritative then; never rewrite it or bump its count.
            if (exactRowEntry) {
              settle({
                status: exactRowEntry.phase === 'activated' ? 'already-activated' : 'already-prepared',
                identity: built.intentIdentity,
              });
              return;
            }
            // The first row-backed write must migrate EVERY legacy inline entry
            // before the hot window can drop one. Later writes only add the new
            // entry. Retrying an already-known inline intent also migrates, so an
            // old record becomes durable even if no new intent ever arrives.
            const migratingLegacy = journal.journalEntryRows !== 1 && journal.entries.length > 0;
            const addedEntry = planned.changed
              ? planned.journal.entries[planned.journal.entries.length - 1]
              : planned.entry;
            if (!addedEntry) {
              settle({ status: 'conflict', reason: 'malformed-journal' });
              tx.abort();
              return;
            }
            const persistedEntries = migratingLegacy ? planned.journal.entries : [addedEntry];
            // O(1) identity-reuse check via claim rows instead of scanning all
            // history. A legacy entry may only be claimed by its own identity.
            const expectedClaims = new Map<string, string>();
            for (const entry of persistedEntries) {
              const ids = queueBackupLocalMutationClaimIds(
                ownerUserId, entry.intent.operationIds, entry.intent.actionIds,
              );
              for (const id of ids) {
                const owner = expectedClaims.get(id);
                if (owner !== undefined && owner !== entry.intentIdentity) {
                  settle({ status: 'conflict', reason: 'intent-conflict' });
                  tx.abort();
                  return;
                }
                expectedClaims.set(id, entry.intentIdentity);
              }
            }
            const claims = [...expectedClaims.keys()].map(id => ({ id, request: store.get(id) }));
            const claimedBy = new Map<string, string>();
            let pending = claims.length;
            let failed = false;
            const finishClaims = (): void => {
              if (failed) return;
              for (const [id, actualIdentity] of claimedBy) {
                if (actualIdentity !== expectedClaims.get(id)) {
                  settle({ status: 'conflict', reason: 'intent-conflict' });
                  tx.abort();
                  return;
                }
              }
              if (!planned.changed && !migratingLegacy) {
                settle({
                  status: planned.entry.phase === 'activated' ? 'already-activated' : 'already-prepared',
                  identity: built.intentIdentity,
                });
                return;
              }
              const preparedAt = new Date().toISOString();
              const persistedJournal = { schemaVersion: 1 as const, entries: persistedEntries };
              for (const row of queueBackupLocalMutationEntryRows(ownerUserId, persistedJournal)) {
                store.put(row);
              }
              for (const claim of queueBackupLocalMutationClaimRows(ownerUserId, persistedEntries)) {
                store.put(claim);
              }
              const legacy = migratingLegacy
                ? this.legacyInlineMigrationEvidence(journal)
                : undefined;
              if (legacy && migratingLegacy) {
                store.put(queueBackupLocalMutationLegacyWitnessRow(
                  ownerUserId,
                  { schemaVersion: 1, entries: journal.entries,
                    legacyInlineSha256: legacy.legacyInlineSha256,
                    legacyInlineCount: legacy.legacyInlineCount },
                ));
              }
              const bounded = boundQueueBackupLocalMutationJournal({
                ...planned.journal,
                ...(legacy?.legacyInlineSha256 !== undefined
                  ? {
                      legacyInlineSha256: legacy.legacyInlineSha256,
                      legacyInlineCount: legacy.legacyInlineCount,
                    }
                  : {}),
                journalEntryCount: (journal.journalEntryCount ?? journal.entries.length)
                  + (planned.changed ? 1 : 0),
                journalEntryRows: 1,
              });
              const nextRecord: QueueBackupRecord = {
                ...existing,
                id: recordId,
                ownerUserId,
                actions: existing?.actions ?? [],
                savedAt: preparedAt,
                localMutationJournal: bounded,
              };
              store.put(nextRecord);
              pendingResult = planned.changed
                ? { status: 'prepared', identity: built.intentIdentity }
                : {
                    status: planned.entry.phase === 'activated' ? 'already-activated' : 'already-prepared',
                    identity: built.intentIdentity,
                  };
            };
            if (pending === 0) {
              finishClaims();
              return;
            }
            for (const { id, request: claim } of claims) {
              claim.onsuccess = () => {
                const value = claim.result;
                if (value !== undefined) {
                  if (!isQueueBackupLocalMutationClaimRowIdOwned(value, id, ownerUserId)) {
                    failed = true;
                    settle({ status: 'conflict', reason: 'malformed-journal' });
                    tx.abort();
                    return;
                  }
                  const identity = (value as { intentIdentity: string }).intentIdentity;
                  claimedBy.set(id, identity);
                }
                pending -= 1;
                if (pending === 0) finishClaims();
              };
              claim.onerror = () => { failed = true; settle({ status: 'storage-failed' }); tx.abort(); };
            }
          } catch {
            settle({ status: 'conflict', reason: 'malformed-journal' });
            tx.abort();
          }
        };
        request.onsuccess = () => { headerRead = true; finishPrepareReads(); };
        exactRowRequest.onsuccess = () => { exactRowRead = true; finishPrepareReads(); };
        tx.oncomplete = () => settle(pendingResult ?? { status: 'storage-failed' });
        tx.onerror = () => settle({ status: 'storage-failed' });
        tx.onabort = () => settle({ status: 'storage-failed' });
      });
    } catch (error) {
      this.logger.error('IndexedDB prepare local mutation journal failed', error);
      return { status: 'storage-failed' };
    } finally {
      db?.close();
    }
  }
  /**
   * Exact-entry inspection for startup recovery. Unlike the legacy null-returning
   * read, this never collapses "absent" and "unreadable": a caller that clears a
   * prepared fence must be able to distinguish them.
   *
   * Absence is only provable when the record is fully enumerable inline (legacy
   * pre-row record). A row-backed header may have history outside its hot window,
   * so a missing row there is reported as unreadable, not absent.
   */
  async inspectLocalMutationJournalEntry(
    ownerUserId: string,
    intentIdentity: string,
  ): Promise<QueueBackupLocalMutationEntryInspection> {
    if (typeof indexedDB === 'undefined') return { status: 'unreadable' };
    if (!ownerUserId || !intentIdentity) return { status: 'unreadable' };
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      const recordId = this.getQueueBackupRecordId(ownerUserId);
      const values = await this.readQueueBackupStoreValues(db, [
        queueBackupLocalMutationEntryRowId(ownerUserId, intentIdentity), recordId,
      ]);
      const rawRecord = values[1];
      if (rawRecord !== undefined && !this.isQueueBackupRecordForOwner(rawRecord, recordId, ownerUserId)) {
        return { status: 'unreadable' };
      }
      const record = rawRecord as QueueBackupRecord | undefined;
      const inline = preservedQueueBackupLocalMutationJournal(record?.localMutationJournal);
      if (record?.localMutationJournal !== undefined
        && inline.journalEntryRows === 1
        && inline.entries.length > QUEUE_BACKUP_LOCAL_MUTATION_MAX_INLINE_WINDOW) {
        // Only the inline window is bounded. journalEntryCount is the full history.
        return { status: 'unreadable' };
      }
      if (record?.localMutationJournal !== undefined && inline.journalEntryRows === 1
        && inline.journalEntryCount !== undefined
        && inline.journalEntryCount < inline.entries.length) {
        return { status: 'unreadable' };
      }
      const rawRow = values[0];
      if (rawRow !== undefined) {
        // A row without its owner header/epoch cannot prove retirement state.
        if (record === undefined) return { status: 'unreadable' };
        if (!isQueueBackupLocalMutationEntryRow(rawRow, ownerUserId, intentIdentity)) {
          return { status: 'unreadable' };
        }
        const entry = rawRow.entry;
        const inlineEntry = inline.entries.find(candidate => candidate.intentIdentity === intentIdentity);
        if (inlineEntry !== undefined
          && canonicalizePersistedValue(inlineEntry) !== canonicalizePersistedValue(entry)) {
          return { status: 'unreadable' };
        }
        if (!isQueueBackupLocalMutationEntryCurrent(inline, entry) && entry.phase === 'prepared') {
          return { status: 'unreadable' };
        }
        return { status: 'present', entry };
      }
      const inlineEntry = inline.entries.find(candidate => candidate.intentIdentity === intentIdentity);
      if (inlineEntry !== undefined) {
        // Row-backed history must never fall back to a hot-inline copy that has no row.
        if (inline.journalEntryRows === 1) return { status: 'unreadable' };
        if (!isQueueBackupLocalMutationEntryCurrent(inline, inlineEntry) && inlineEntry.phase === 'prepared') {
          return { status: 'unreadable' };
        }
        return { status: 'present', entry: inlineEntry };
      }
      // Row-backed records can have history outside the inline window: absence
      // is not provable without a full scan, so hold instead of clearing.
      if (inline.journalEntryRows === 1) return { status: 'unreadable' };
      return { status: 'absent' };
    } catch {
      return { status: 'unreadable' };
    } finally {
      db?.close();
    }
  }

  /**
   * Crash-restart recovery read: the exact prepared entry, whether it lives in a
   * row (bounded hot path) or only inline (legacy pre-migration record).
   * Returns null when the entry is absent, blocked, or already activated.
   */
  async readPreparedLocalMutationJournalEntry(
    ownerUserId: string,
    intentIdentity: string,
  ): Promise<QueueBackupLocalMutationJournal['entries'][number] | null> {
    if (typeof indexedDB === 'undefined' || !ownerUserId || !intentIdentity) return null;
    const entry = await this.readOwnerLocalMutationEntryForSeal(ownerUserId, intentIdentity);
    return entry?.phase === 'prepared' ? entry : null;
  }

  /**
   * Crash-restart DISCOVERY: every prepared entry owned by this user, from rows
   * and from the legacy inline window. Blocked/activated entries are excluded.
   * A caller must still verify each returned intent against its own records.
   */
  async listPreparedLocalMutationJournalEntries(
    ownerUserId: string,
  ): Promise<QueueBackupLocalMutationJournal['entries']> {
    const journal = await this.readCompleteLocalMutationJournal(ownerUserId);
    return journal === null ? [] : journal.entries.filter(entry => entry.phase === 'prepared');
  }

  /**
   * Complete history for export/inspection: inline window merged with every
   * entry row for the owner. Never truncates; blocked entries are retained.
   */
  async readCompleteLocalMutationJournal(
    ownerUserId: string,
  ): Promise<QueueBackupLocalMutationJournal | null> {
    if (typeof indexedDB === 'undefined' || !ownerUserId) return null;
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      const recordId = this.getQueueBackupRecordId(ownerUserId);
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
      // Issue every request synchronously: an IndexedDB transaction auto-commits
      // as soon as control returns to the event loop with no pending requests.
      const rowsRequest = readQueueBackupLocalMutationEntryRows(store, ownerUserId);
      const recordRequest = store.get(recordId);
      const [rows, record] = await Promise.all([
        rowsRequest,
        new Promise<QueueBackupRecord | undefined>((resolve, reject) => {
          recordRequest.onsuccess = () => resolve(recordRequest.result as QueueBackupRecord | undefined);
          recordRequest.onerror = () => reject(recordRequest.error);
        }),
      ]);
      if (record !== undefined && !this.isQueueBackupRecordForOwner(record, recordId, ownerUserId)) return null;
      const inline = record?.localMutationJournal;
      if (inline === undefined && rows.length === 0) return null;
      return mergeQueueBackupLocalMutationJournalRows(ownerUserId, inline, rows);
    } catch {
      // eslint-disable-next-line no-restricted-syntax -- best-effort cache read; absence is represented as null.
      return null;
    } finally {
      db?.close();
    }
  }

  /** Reload gate: explainable clear, pending, or unreadable owner evidence. */
  async inspectLocalMutationJournalForReload(
    ownerUserId: string,
  ): Promise<QueueBackupLocalMutationReloadInspection> {
    return (await this.inspectLocalMutationJournalForReloadInternal(ownerUserId)).inspection;
  }

  private async inspectLocalMutationJournalForReloadInternal(
    ownerUserId: string,
  ): Promise<QueueBackupLocalMutationReloadInternal> {
    const unreadable = (reason: 'LOCAL_MUTATION_JOURNAL_UNREADABLE' | 'LOCAL_MUTATION_RECOVERY_UNREADABLE'):
      QueueBackupLocalMutationReloadInternal => ({
        inspection: { status: 'unreadable', reason, entries: [] }, covered: [], activatedSuccessors: [],
      });
    if (typeof indexedDB === 'undefined' || !ownerUserId) return unreadable('LOCAL_MUTATION_JOURNAL_UNREADABLE');
    let db: IDBDatabase | undefined;
    let journal: QueueBackupLocalMutationJournal;
    let durableActions: QueuedAction[];
    try {
      db = await this.openQueueBackupDb();
      const recordId = this.getQueueBackupRecordId(ownerUserId);
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const completion = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('Queue journal read transaction aborted'));
        tx.onerror = () => reject(tx.error ?? new Error('Queue journal read transaction failed'));
      });
      void completion.catch(() => undefined);
      const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
      const rowsRequest = readQueueBackupLocalMutationEntryRows(store, ownerUserId);
      const recordRequest = store.get(recordId);
      const [rows, rawRecord] = await Promise.all([
        rowsRequest,
        new Promise<QueueBackupRecord | undefined>((resolve, reject) => {
          recordRequest.onsuccess = () => resolve(recordRequest.result as QueueBackupRecord | undefined);
          recordRequest.onerror = () => reject(recordRequest.error);
        }),
      ]);
      await completion;
      if (rawRecord !== undefined && !this.isQueueBackupRecordForOwner(rawRecord, recordId, ownerUserId)) {
        return unreadable('LOCAL_MUTATION_JOURNAL_UNREADABLE');
      }
      const inline = rawRecord?.localMutationJournal;
      if (inline === undefined && rows.length === 0) {
        return { inspection: { status: 'clear', reason: 'NO_PREPARED_INTENT', entries: [] }, covered: [], activatedSuccessors: [] };
      }
      journal = mergeQueueBackupLocalMutationJournalRows(ownerUserId, inline, rows);
      durableActions = Array.isArray(rawRecord?.actions) ? rawRecord.actions : [];
      if (journal.journalEntryCount !== undefined && journal.journalEntryCount > journal.entries.length) {
        return unreadable('LOCAL_MUTATION_JOURNAL_UNREADABLE');
      }
    } catch {
      return unreadable('LOCAL_MUTATION_JOURNAL_UNREADABLE');
    } finally {
      db?.close();
    }
    const prepared = journal.entries.filter(entry => entry.phase === 'prepared');
    if (prepared.length === 0) {
      return { inspection: { status: 'clear', reason: 'NO_PREPARED_INTENT', entries: [] }, covered: [], activatedSuccessors: [] };
    }
    for (const entry of prepared) {
      if (!await validateQueueBackupLocalMutationJournalEntry(entry)) return unreadable('LOCAL_MUTATION_JOURNAL_UNREADABLE');
    }
    const deadLetterItems: DeadLetterItem[] = [];
    const activatedCandidates: QueueBackupValidatedActivatedSuccessor[] = [];
    for (const entry of journal.entries) {
      if (entry.phase !== 'activated' || entry.proof === null) continue;
      if (!isQueueBackupLocalMutationEntryCurrent(journal, entry)) continue;
      if (!await validateQueueBackupLocalMutationJournalEntry(entry)) continue;
      const proof = entry.proof;
      if (proof.ownerUserId !== ownerUserId || proof.intentIdentity !== entry.intentIdentity
        || proof.payloadBinding !== entry.intent.expectedSnapshot.payloadBinding
        || proof.candidateId !== entry.intent.expectedSnapshot.candidateId) continue;
      activatedCandidates.push({ ordinal: proof.ordinal, entry, canonicalEntry: canonicalizePersistedValue(entry) });
    }

    const authority = new SnapshotDurableAuthority({ indexedDB, ownerUserId });
    const lineageCache = new Map<string, SnapshotLocalMutationCommitLineageInspection>();
    const inspectLineage = async (entry: QueueBackupLocalMutationJournal['entries'][number]) => {
      const existing = lineageCache.get(entry.intentIdentity);
      if (existing) return existing;
      const lineage = await authority.inspectLocalMutationCommitLineage({
        ownerUserId, candidateId: entry.intent.expectedSnapshot.candidateId,
        intentIdentity: entry.intentIdentity, payloadBinding: entry.intent.expectedSnapshot.payloadBinding,
      });
      lineageCache.set(entry.intentIdentity, lineage);
      return lineage;
    };
    const entries: QueueBackupLocalMutationReloadEntryInspection[] = [];
    const covered: QueueBackupCoveredHistoricalDecision[] = [];
    const activatedSuccessors: QueueBackupValidatedActivatedSuccessor[] = [];
    try {
      for (const entry of prepared) {
        const candidateId = entry.intent.expectedSnapshot.candidateId;
        const summary = {
          intentIdentity: entry.intentIdentity, candidateId, preparedAt: entry.preparedAt,
          actionIds: [...entry.intent.actionIds], operationIds: [...entry.intent.operationIds],
          touchedEntities: entry.intent.touchedEntities.map(entity => ({
            entityType: entity.entityType, entityId: entity.entityId,
          })),
        };
        if (!isQueueBackupLocalMutationEntryCurrent(journal, entry)) {
          entries.push({ ...summary, disposition: 'not-current-committed',
            reason: 'PREPARED_INTENT_NOT_CURRENT_COMMITTED', lineageReason: 'journal-entry-retired' });
          continue;
        }
        const lineage = await inspectLineage(entry);
        if (lineage.status === 'unreadable') {
          entries.push({ ...summary, disposition: 'unreadable', reason: 'LOCAL_MUTATION_RECOVERY_UNREADABLE',
            lineageReason: lineage.reason });
          continue;
        }
        if (lineage.status === 'exact-current') {
          entries.push({ ...summary, ordinal: lineage.ordinal, disposition: 'current-unsealed',
            reason: 'CURRENT_UNSEALED_INTENT', currentCandidateId: lineage.currentCandidateId,
            currentOrdinal: lineage.currentOrdinal });
          continue;
        }
        if (lineage.status !== 'committed-historical') {
          entries.push({ ...summary, ordinal: lineage.ordinal, disposition: 'not-current-committed',
            reason: 'PREPARED_INTENT_NOT_CURRENT_COMMITTED', currentCandidateId: lineage.currentCandidateId,
            currentOrdinal: lineage.currentOrdinal, lineageReason: lineage.reason });
          continue;
        }
        const validatedSuccessors: QueueBackupValidatedActivatedSuccessor[] = [];
        for (const candidate of activatedCandidates) {
          if (candidate.ordinal <= lineage.ordinal) continue;
          const successorLineage = await inspectLineage(candidate.entry);
          if ((successorLineage.status === 'exact-current' || successorLineage.status === 'committed-historical')
            && successorLineage.ordinal === candidate.ordinal) validatedSuccessors.push(candidate);
        }
        if (validatedSuccessors.length > 0) {
          const known = new Set(activatedSuccessors.map(item => item.entry.intentIdentity));
          for (const item of validatedSuccessors) if (!known.has(item.entry.intentIdentity)) {
            activatedSuccessors.push(item); known.add(item.entry.intentIdentity);
          }
        }
        const coverage = classifyHistoricalLocalMutationCoverage(entry, {
          historicalOrdinal: lineage.ordinal, durableActions, deadLetterItems,
          activatedSuccessors: validatedSuccessors,
        });
        if (coverage.covered && (coverage.reason === 'exact-durable-actions' || coverage.reason === 'later-durable-successor')) {
          covered.push({ entry, historicalOrdinal: lineage.ordinal, coverage: coverage.reason,
            successorActionIds: coverage.successorActionIds });
          entries.push({ ...summary, ordinal: lineage.ordinal, disposition: 'historical-committed-covered',
            reason: 'HISTORICAL_COMMITTED_INTENT_COVERED', currentCandidateId: lineage.currentCandidateId,
            currentOrdinal: lineage.currentOrdinal, coverage: coverage.reason,
            matchedActionIds: coverage.matchedActionIds, successorActionIds: coverage.successorActionIds,
            successorIntentIdentities: coverage.successorIntentIdentities });
        } else {
          entries.push({ ...summary, ordinal: lineage.ordinal, disposition: 'historical-committed-retained',
            reason: 'HISTORICAL_COMMITTED_INTENT_RETAINED', currentCandidateId: lineage.currentCandidateId,
            currentOrdinal: lineage.currentOrdinal, lineageReason: coverage.reason });
        }
      }
    } catch {
      return unreadable('LOCAL_MUTATION_RECOVERY_UNREADABLE');
    } finally {
      authority.close();
    }
    if (entries.some(entry => entry.disposition === 'unreadable')) {
      return { inspection: { status: 'unreadable', reason: 'LOCAL_MUTATION_RECOVERY_UNREADABLE', entries }, covered: [], activatedSuccessors: [] };
    }
    if (entries.some(entry => entry.disposition === 'current-unsealed')) {
      return { inspection: { status: 'pending', reason: 'CURRENT_UNSEALED_INTENT', entries }, covered, activatedSuccessors };
    }
    if (entries.some(entry => entry.disposition === 'historical-committed-retained')) {
      return { inspection: { status: 'pending', reason: 'HISTORICAL_COMMITTED_INTENT_RETAINED', entries }, covered, activatedSuccessors };
    }
    if (entries.some(entry => entry.disposition === 'not-current-committed')) {
      return { inspection: { status: 'pending', reason: 'PREPARED_INTENT_NOT_CURRENT_COMMITTED', entries }, covered, activatedSuccessors };
    }
    return { inspection: { status: 'clear', reason: 'HISTORICAL_COMMITTED_INTENT_COVERED', entries }, covered, activatedSuccessors };
  }

  /**
   * Atomically retain prepared evidence as blocked only when the same durable
   * exact action or same-field successor coverage is still provable inside the
   * queue write transaction. Snapshot authority is never modified here.
   */
  async settleCoveredHistoricalLocalMutationJournalEntries(
    ownerUserId: string,
    authGuard?: QueueBackupLocalMutationAuthGuard,
  ): Promise<QueueBackupLocalMutationSettlementResult> {
    if (typeof indexedDB === 'undefined' || !ownerUserId) return { status: 'storage-failed' };
    if (authGuard !== undefined && !authGuard.isCurrent()) return { status: 'conflict', reason: 'auth-incarnation-retired' };
    const inspected = await this.inspectLocalMutationJournalForReloadInternal(ownerUserId);
    if (inspected.inspection.status === 'unreadable') {
      return { status: 'conflict', reason: inspected.inspection.reason };
    }
    if (inspected.covered.length === 0) return { status: 'nothing-to-settle' };
    if (inspected.inspection.status !== 'clear') {
      return { status: 'conflict', reason: inspected.inspection.reason };
    }
    const decisions = new Map(inspected.covered.map(decision => [decision.entry.intentIdentity, decision]));
    const successorById = new Map(inspected.activatedSuccessors.map(successor => [successor.entry.intentIdentity, successor]));
    const recordId = this.getQueueBackupRecordId(ownerUserId);
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      return await new Promise<QueueBackupLocalMutationSettlementResult>((resolve) => {
        let settled = false;
        let pendingResult: QueueBackupLocalMutationSettlementResult | null = null;
        const settle = (result: QueueBackupLocalMutationSettlementResult): void => {
          if (!settled) { settled = true; resolve(result); }
        };
        const tx = db!.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
        const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
        const recordRequest = store.get(recordId);
        recordRequest.onsuccess = () => {
          const existing = recordRequest.result as QueueBackupRecord | undefined;
          if (!existing || !this.isQueueBackupRecordForOwner(existing, recordId, ownerUserId)) {
            pendingResult = { status: 'conflict', reason: 'queue-record-unavailable' };
            tx.abort();
            return;
          }
          if (authGuard !== undefined && !authGuard.isCurrent()) {
            pendingResult = { status: 'conflict', reason: 'auth-incarnation-retired' };
            tx.abort();
            return;
          }
          void readQueueBackupLocalMutationEntryRows(store, ownerUserId).then(rows => {
            try {
              const inlineJournal = preservedQueueBackupLocalMutationJournal(existing.localMutationJournal);
              const rawById = new Map<string, unknown>();
              for (const raw of rows) {
                if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                  const identity = (raw as { intentIdentity?: unknown }).intentIdentity;
                  if (typeof identity === 'string') rawById.set(identity, raw);
                }
              }
              const selected = (id: string): QueueBackupLocalMutationJournal['entries'][number] | null => {
                const raw = rawById.get(id);
                if (raw !== undefined && !isQueueBackupLocalMutationEntryRow(raw, ownerUserId, id)) return null;
                const rowEntry = raw !== undefined ? raw.entry : undefined;
                const inlineEntry = inlineJournal.entries.find(entry => entry.intentIdentity === id);
                if (rowEntry && inlineEntry && canonicalizePersistedValue(rowEntry) !== canonicalizePersistedValue(inlineEntry)) return null;
                return rowEntry ?? inlineEntry ?? null;
              };
              const validSuccessors: QueueBackupValidatedActivatedSuccessor[] = [];
              for (const successor of successorById.values()) {
                const stored = selected(successor.entry.intentIdentity);
                if (!stored || canonicalizePersistedValue(stored) !== successor.canonicalEntry) {
                  pendingResult = { status: 'conflict', reason: 'successor-evidence-changed' };
                  tx.abort();
                  return;
                }
                if (!isQueueBackupLocalMutationEntryCurrent(inlineJournal, stored)) {
                  pendingResult = { status: 'conflict', reason: 'successor-entry-retired' };
                  tx.abort();
                  return;
                }
                validSuccessors.push(successor);
              }
              const blockedAt = new Date().toISOString();
              const updatedEntries: QueueBackupLocalMutationJournal['entries'][number][] = [];
              const updatedById = new Map<string, QueueBackupLocalMutationJournal['entries'][number]>();
              for (const decision of decisions.values()) {
                const stored = selected(decision.entry.intentIdentity);
                if (!stored || canonicalizePersistedValue(stored) !== canonicalizePersistedValue(decision.entry)) {
                  pendingResult = { status: 'conflict', reason: 'journal-entry-changed' };
                  tx.abort();
                  return;
                }
                if (stored.phase === 'blocked' && stored.blockedReason?.startsWith('historical-committed-intent-covered-by-')) {
                  updatedEntries.push(stored);
                  updatedById.set(stored.intentIdentity, stored);
                  continue;
                }
                if (stored.phase !== 'prepared') {
                  pendingResult = { status: 'conflict', reason: 'journal-entry-not-prepared' };
                  tx.abort();
                  return;
                }
                if (!isQueueBackupLocalMutationEntryCurrent(inlineJournal, stored)) {
                  pendingResult = { status: 'conflict', reason: 'journal-entry-retired' };
                  tx.abort();
                  return;
                }
                const coverage = classifyHistoricalLocalMutationCoverage(stored, {
                  historicalOrdinal: decision.historicalOrdinal,
                  durableActions: Array.isArray(existing.actions) ? existing.actions : [],
                  deadLetterItems: [],
                  activatedSuccessors: validSuccessors,
                });
                if (!coverage.covered || (coverage.reason !== 'exact-durable-actions' && coverage.reason !== 'later-durable-successor')) {
                  pendingResult = { status: 'conflict', reason: 'durable-coverage-changed' };
                  tx.abort();
                  return;
                }
                const blockedReason = formatHistoricalLocalMutationCoverageReason(coverage);
                if (!blockedReason) {
                  pendingResult = { status: 'conflict', reason: 'durable-coverage-unexplainable' };
                  tx.abort();
                  return;
                }
                const retained: QueueBackupLocalMutationJournal['entries'][number] = {
                  ...stored, phase: 'blocked', blockedAt, blockedReason,
                };
                updatedEntries.push(retained);
                updatedById.set(retained.intentIdentity, retained);
                const raw = rawById.get(retained.intentIdentity);
                if (raw !== undefined) store.put({ ...(raw as object), entry: retained });
                if (authGuard !== undefined && !authGuard.isCurrent()) {
                  pendingResult = { status: 'conflict', reason: 'auth-incarnation-retired' };
                  tx.abort();
                  return;
                }
              }
              const inlineEntries = inlineJournal.entries.map(entry => updatedById.get(entry.intentIdentity) ?? entry);
              if (inlineJournal.entries.length > 0) {
                const nextInline = inlineJournal.journalEntryRows === 1
                  ? boundQueueBackupLocalMutationJournal({ ...inlineJournal, entries: inlineEntries })
                  : { ...inlineJournal, entries: inlineEntries };
                store.put({ ...existing, localMutationJournal: nextInline, savedAt: blockedAt } satisfies QueueBackupRecord);
              }
              // The header write is the final durable mutation. Abort before the
              // transaction can commit if the owner incarnation changed after row writes.
              if (authGuard !== undefined && !authGuard.isCurrent()) {
                pendingResult = { status: 'conflict', reason: 'auth-incarnation-retired' };
                tx.abort();
                return;
              }
              pendingResult = { status: 'settled', entries: updatedEntries };
            } catch {
              pendingResult = { status: 'conflict', reason: 'malformed-journal' };
              tx.abort();
            }
          }, () => {
            pendingResult = { status: 'storage-failed' };
            tx.abort();
          });
        };
        tx.oncomplete = () => settle(pendingResult ?? { status: 'storage-failed' });
        recordRequest.onerror = () => { pendingResult = { status: 'storage-failed' }; settle(pendingResult); };
        tx.onerror = () => { if (!settled) { settled = true; resolve(pendingResult ?? { status: 'storage-failed' }); } };
        tx.onabort = () => { if (!settled) { settled = true; resolve(pendingResult ?? { status: 'storage-failed' }); } };
      });
    } catch {
      return { status: 'storage-failed' };
    } finally {
      db?.close();
    }
  }
  /**
   * Seal exactly one prepared journal entry after a synchronous, in-transaction
   * proof recheck. The supplied proof is never authoritative by itself.
   */
  async activateLocalMutationJournal(
    ownerUserId: string,
    identity: { intentIdentity: string; payloadBinding: string },
    proof: QueueBackupLocalMutationSealBinding,
    token: QueueBackupLocalMutationProofToken | null,
    authGuard?: QueueBackupLocalMutationAuthGuard,
  ): Promise<QueueBackupLocalMutationActivateResult> {
    if (typeof indexedDB === 'undefined') return { status: 'storage-failed' };
    // Token lineage alone survives Auth A-B-A; the captured incarnation must still be current.
    if (authGuard !== undefined && !authGuard.isCurrent()) {
      return { status: 'proof-rejected', reason: 'auth-incarnation-retired' };
    }
    if (!token || typeof token !== 'object') return { status: 'proof-rejected', reason: 'authority-unavailable' };
    const recordId = this.getQueueBackupRecordId(ownerUserId);
    const preflight = await this.readOwnerLocalMutationEntryForSeal(ownerUserId, identity.intentIdentity);
    if (!preflight) return { status: 'conflict', reason: 'malformed-journal' };
    let intentCanonical: string;
    try {
      intentCanonical = canonicalizePersistedValue(preflight.intent);
      if (!await validateQueueBackupLocalMutationJournalEntry(preflight)) {
        return { status: 'conflict', reason: 'malformed-journal' };
      }
    } catch {
      return { status: 'conflict', reason: 'malformed-journal' };
    }
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      return await new Promise<QueueBackupLocalMutationActivateResult>((resolve) => {
        let settled = false;
        let pendingResult: QueueBackupLocalMutationActivateResult | null = null;
        const settle = (result: QueueBackupLocalMutationActivateResult): void => {
          if (!settled) { settled = true; resolve(result); }
        };
        const tx = db!.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
        const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
        const request = store.get(recordId);
        request.onsuccess = () => {
          const existing = request.result as QueueBackupRecord | undefined;
          if (!existing || !this.isQueueBackupRecordForOwner(existing, recordId, ownerUserId)) {
            settle({ status: 'missing' });
            tx.abort();
            return;
          }
          try {
            const journal = preservedQueueBackupLocalMutationJournal(existing.localMutationJournal);
            if (!isQueueBackupLocalMutationEntryCurrent(journal, preflight)) {
              settle({ status: 'conflict', reason: 'identity-conflict' });
              tx.abort();
              return;
            }
            const entryRowRequest = store.get(
              queueBackupLocalMutationEntryRowId(ownerUserId, identity.intentIdentity),
            );
            entryRowRequest.onerror = () => { settle({ status: 'storage-failed' }); tx.abort(); };
            entryRowRequest.onsuccess = () => {
              const rowValue = entryRowRequest.result as { entry?: unknown } | undefined;
              const rowEntry = rowValue && typeof rowValue === 'object'
                ? rowValue.entry as QueueBackupLocalMutationJournal['entries'][number] | undefined
                : undefined;
              // The row is authoritative once it exists; the inline copy is a hint only.
              const currentEntry = rowEntry?.intentIdentity === identity.intentIdentity ? rowEntry : preflight;
              sealWithEntry(currentEntry);
            };
            if (authGuard !== undefined && !authGuard.isCurrent()) {
              settle({ status: 'proof-rejected', reason: 'auth-incarnation-retired' });
              tx.abort();
              return;
            }
            const sealWithEntry = (entry: QueueBackupLocalMutationJournal['entries'][number]): void => {
            const inlineEntry = journal.entries.find(candidate => candidate.intentIdentity === identity.intentIdentity);
            // Any byte drift between the inline hint and the row is tamper evidence, not a stale copy to ignore.
            if (inlineEntry !== undefined
              && (canonicalizePersistedValue(inlineEntry) !== canonicalizePersistedValue(entry)
                || canonicalizePersistedValue(inlineEntry.intent) !== intentCanonical)) {
              settle({ status: 'conflict', reason: 'malformed-journal' });
              tx.abort();
              return;
            }
            const expected = entry.intent.expectedSnapshot;
            if (identity.payloadBinding !== expected.payloadBinding
              || proof.ownerUserId !== ownerUserId
              || proof.candidateId !== expected.candidateId
              || proof.intentIdentity !== identity.intentIdentity
              || proof.payloadBinding !== identity.payloadBinding) {
              settle({ status: 'conflict', reason: 'identity-conflict' });
              tx.abort();
              return;
            }
            if (!isQueueBackupLocalMutationEntryCurrent(journal, entry)) {
              settle({ status: 'conflict', reason: 'identity-conflict' });
              tx.abort();
              return;
            }
            if (entry.phase === 'blocked') {
              settle({ status: 'conflict', reason: 'identity-conflict' });
              tx.abort();
              return;
            }
            if (entry.phase === 'activated') {
              if (!entry.proof || !hasExactQueueBackupLocalMutationProof(entry.proof, proof)) {
                settle({ status: 'conflict', reason: 'identity-conflict' });
                tx.abort();
                return;
              }
              settle({ status: 'already-activated', identity: identity.intentIdentity, queue: existing.actions });
              return;
            }
            // Transaction-local digest recheck cannot await crypto. The immutable entry was
            // re-hashed outside this transaction; here we reject any byte drift/tamper and any
            // concurrent canonicalization change before the authority proof can release actions.
            if (canonicalizePersistedValue(entry.intent) !== intentCanonical) {
              settle({ status: 'conflict', reason: 'malformed-journal' });
              tx.abort();
              return;
            }
            const verification = verifySnapshotLocalMutationProof(proof, token);
            if (verification.status !== 'verified') {
              settle({ status: 'proof-rejected', reason: verification.reason });
              tx.abort();
              return;
            }
            if (findQueueBackupLocalMutationActionConflict(existing.actions, entry.intent.actions)) {
              settle({ status: 'conflict', reason: 'action-conflict' });
              tx.abort();
              return;
            }
            const sealedAt = new Date().toISOString();
            const activationJournal: QueueBackupLocalMutationJournal = inlineEntry === undefined
              ? { ...journal, entries: [entry] }
              : { ...journal, entries: journal.entries.map(candidate =>
                  candidate.intentIdentity === entry.intentIdentity ? entry : candidate) };
            const activated = planActivateQueueBackupLocalMutationJournal(activationJournal, {
              ...proof,
              sealedAt,
              verification: 'verified',
            });
            if (activated.existing) {
              settle({ status: 'already-activated', identity: identity.intentIdentity, queue: existing.actions });
              return;
            }
            // Re-check immediately before the write: Auth A-B-A during any awaited preflight must not seal.
            if (authGuard !== undefined && !authGuard.isCurrent()) {
              settle({ status: 'proof-rejected', reason: 'auth-incarnation-retired' });
              tx.abort();
              return;
            }
            const nextActions = [...existing.actions, ...entry.intent.actions];
            for (const row of queueBackupLocalMutationEntryRows(ownerUserId, {
              schemaVersion: 1, entries: [activated.entry],
            })) {
              store.put(row);
            }
            store.put({
              ...existing,
              id: recordId,
              ownerUserId,
              actions: nextActions,
              savedAt: sealedAt,
              localMutationJournal: boundQueueBackupLocalMutationJournal(activated.journal),
            } satisfies QueueBackupRecord);
            // Post-write guard: an incarnation change before transaction commit must abort the whole write.
            if (authGuard !== undefined && !authGuard.isCurrent()) {
              settle({ status: 'proof-rejected', reason: 'auth-incarnation-retired' });
              tx.abort();
              return;
            }
            pendingResult = {
              status: 'activated', identity: identity.intentIdentity, queue: nextActions, entry: activated.entry,
            };
            };
          } catch (error) {
            settle({ status: 'conflict', reason: 'malformed-journal' });
            tx.abort();
          }
        };
        tx.oncomplete = () => settle(pendingResult ?? { status: 'storage-failed' });
        request.onerror = () => settle({ status: 'storage-failed' });
        tx.onerror = () => settle({ status: 'storage-failed' });
        tx.onabort = () => settle({ status: 'storage-failed' });
      });
    } catch (error) {
      this.logger.error('IndexedDB activate local mutation journal failed', error);
      return { status: 'storage-failed' };
    } finally {
      db?.close();
    }
  }
  /** Row-first lookup; legacy inline entries (pre-migration) remain readable. */
  private async readOwnerLocalMutationEntryForSeal(
    ownerUserId: string,
    intentIdentity: string,
  ): Promise<QueueBackupLocalMutationJournal['entries'][number] | null> {
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      const recordId = this.getQueueBackupRecordId(ownerUserId);
      const values = await this.readQueueBackupStoreValues(db, [
        queueBackupLocalMutationEntryRowId(ownerUserId, intentIdentity), recordId,
      ]);
      const row = values[0] as { entry?: unknown } | undefined;
      if (row && typeof row === 'object' && row.entry !== undefined) {
        const candidate = row.entry as QueueBackupLocalMutationJournal['entries'][number];
        if (candidate.intentIdentity === intentIdentity) return candidate;
      }
      const record = values[1] as QueueBackupRecord | undefined;
      if (!record || !this.isQueueBackupRecordForOwner(record, recordId, ownerUserId)) return null;
      const journal = preservedQueueBackupLocalMutationJournal(record.localMutationJournal);
      return journal.entries.find(candidate => candidate.intentIdentity === intentIdentity) ?? null;
    } catch {
      // eslint-disable-next-line no-restricted-syntax -- best-effort cache read; absence is represented as null.
      return null;
    } finally {
      db?.close();
    }
  }

  private async readOwnerLocalMutationJournalForSeal(
    ownerUserId: string,
    intentIdentity: string,
  ): Promise<QueueBackupLocalMutationJournal['entries'][number] | null> {
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      const recordId = this.getQueueBackupRecordId(ownerUserId);
      const values = await this.readQueueBackupStoreValues(db, [recordId]);
      const record = values[0] as QueueBackupRecord | undefined;
      if (!record || !this.isQueueBackupRecordForOwner(record, recordId, ownerUserId)) return null;
      const journal = preservedQueueBackupLocalMutationJournal(record.localMutationJournal);
      return journal.entries.find(candidate => candidate.intentIdentity === intentIdentity) ?? null;
    } catch {
      // eslint-disable-next-line no-restricted-syntax -- best-effort cache read; absence is represented as null.
      return null;
    } finally {
      db?.close();
    }
  }


  async clearQueueForFullWipe(ownerUserId: string): Promise<boolean> {
    if (typeof indexedDB === 'undefined') return false;
    const recordId = this.getQueueBackupRecordId(ownerUserId);
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const settle = (value: boolean): void => {
          if (!settled) { settled = true; resolve(value); }
        };
        const tx = db!.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
        const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
        const request = store.get(recordId);
        request.onsuccess = () => {
          const existing = request.result as QueueBackupRecord | undefined;
          if (existing !== undefined && !this.isQueueBackupRecordForOwner(existing, recordId, ownerUserId)) {
            tx.abort();
            return;
          }
          if (existing?.personalRestoreTransition) {
            tx.abort();
            return;
          }
          try {
            const retiredAt = new Date().toISOString();
            const currentJournal = preservedQueueBackupLocalMutationJournal(existing?.localMutationJournal);
            const retirementGeneration = (currentJournal.journalRetirementGeneration ?? 0) + 1;
            const retired = existing?.localMutationJournal
              ? retirePreparedQueueBackupLocalMutationJournal(currentJournal, retiredAt, 'explicit-full-wipe')
              : currentJournal;
            // Entry rows are authoritative: retire them in the SAME transaction so a late
            // token can never seal a prepared row that the inline window forgot. Rows are
            // counted, never deleted: the retired evidence stays exportable.
            const prefix = queueBackupLocalMutationEntryRowPrefix(ownerUserId);
            const rowsCursor = store.openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
            rowsCursor.onerror = () => { settle(false); tx.abort(); };
            rowsCursor.onsuccess = () => {
              const cursor = rowsCursor.result;
              if (!cursor) {
                store.put({
                  ...existing,
                  id: recordId,
                  ownerUserId,
                  actions: [],
                  savedAt: retiredAt,
                  localMutationJournal: {
                    ...retired,
                    journalRetirementGeneration: retirementGeneration,
                  },
                } satisfies QueueBackupRecord);
                return;
              }
              const row = cursor.value as { entry?: { phase?: unknown; retirementGeneration?: number } } | null;
              const entry = row?.entry;
              if (entry && entry.phase === 'prepared') {
                cursor.update({
                  ...(row as object),
                  entry: {
                    ...(entry as object),
                    phase: 'blocked',
                    blockedAt: retiredAt,
                    blockedReason: 'explicit-full-wipe',
                  },
                });
              }
              cursor.continue();
            };
          } catch {
            tx.abort();
          }
        };
        request.onerror = () => tx.abort();
        tx.oncomplete = () => settle(true);
        tx.onerror = () => settle(false);
        tx.onabort = () => settle(false);
      });
    } catch {
      return false;
    } finally {
      db?.close();
    }
  }

  async applyPersonalBackupRestoreTransition(
    ownerUserId: string,
    command: QueueBackupPersonalRestoreCommand,
  ): Promise<QueueBackupPersonalRestoreResult> {
    if (typeof indexedDB === 'undefined') return { status: 'storage-failed' };
    const recordId = this.getQueueBackupRecordId(ownerUserId);
    const receiptId = getQueueBackupPersonalRestoreReceiptId(ownerUserId, command.token);
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      const snapshot = await this.readPersonalRestoreSnapshot(db, recordId, receiptId);
      const record = snapshot.record;
      if (record !== undefined && (!this.isQueueBackupRecordForOwner(record, recordId, ownerUserId))) {
        return { status: 'rejected', reason: 'malformed-record' };
      }
      const plan = await planQueueBackupPersonalRestore({
        ownerUserId,
        command,
        currentActions: record?.actions ?? [],
        transition: record?.personalRestoreTransition,
        receipt: snapshot.receipt,
      });
      if (!plan.nextActions) return plan.result;
      return await this.commitPersonalRestorePlan(db, recordId, receiptId, ownerUserId, snapshot, plan)
        ? plan.result
        : { status: 'storage-failed' };
    } catch (error) {
      this.logger.error('IndexedDB personal restore transition 失败', error);
      return { status: 'storage-failed' };
    } finally {
      db?.close();
    }
  }

  async readPersonalRestoreIdentityState(
    identity: QueueBackupPersonalRestoreCommandV2['identity'],
    authenticatedOwnerUserId: string | null,
  ): Promise<QueueBackupPersonalRestoreIdentityStateV2> {
    if (!authenticatedOwnerUserId || authenticatedOwnerUserId !== identity.ownerUserId) {
      return { status: 'unknown', reason: 'auth-unavailable' };
    }
    if (!await validateQueueBackupPersonalRestoreIdentity(identity)) {
      return { status: 'unknown', reason: 'malformed-evidence' };
    }
    if (typeof indexedDB === 'undefined') return { status: 'unknown', reason: 'storage-unavailable' };
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      const snapshot = await this.readPersonalRestoreSnapshotV2(db, identity);
      const evidence = await this.personalRestoreAuthority.inspect(identity, snapshot);
      if (evidence.status === 'absent') {
        return {
          status: 'absent-for-identity', identity,
          absenceProof: evidence.absenceProof,
        };
      }
      if (evidence.status === 'active') {
        return { status: 'active', transition: evidence.transition as QueueBackupPersonalRestoreTransitionV2 };
      }
      if (evidence.status === 'terminal') return { status: 'terminal', receipt: evidence.receipt };
      return { status: 'unknown', reason: 'malformed-evidence' };
    } catch {
      return { status: 'unknown', reason: 'storage-unavailable' };
    } finally { db?.close(); }
  }

  async readUnclaimedPersonalRestoreTransitionState(
    ownerUserId: string,
    authenticatedOwnerUserId: string | null,
  ): Promise<QueueBackupUnclaimedRestoreTransitionState> {
    if (!authenticatedOwnerUserId || authenticatedOwnerUserId !== ownerUserId) return 'unknown';
    if (typeof indexedDB === 'undefined') return 'unknown';

    let db: IDBDatabase | null | undefined;
    try {
      db = await this.openQueueBackupRestoreProviderDb();
      if (!db) return 'absent';

      const recordId = this.getQueueBackupRecordId(ownerUserId);
      const [value] = await this.readQueueBackupStoreValues(db, [recordId]);
      if (value === undefined) return 'absent';
      if (!this.isQueueBackupRecordForOwner(value, recordId, ownerUserId)) return 'unknown';
      return Object.prototype.hasOwnProperty.call(value, 'personalRestoreTransition')
        ? 'active'
        : 'absent';
    } catch {
      return 'unknown';
    } finally {
      db?.close();
    }
  }

  async readPersonalRestoreProviderEvidence(
    identity: QueueBackupPersonalRestoreCommandV2['identity'],
    authenticatedOwnerUserId: string | null,
  ): Promise<QueueBackupRestoreProviderResult> {
    const access = await validateQueueBackupRestoreProviderAccess(identity, authenticatedOwnerUserId);
    if (access.status === 'REJECTED') return access;
    if (typeof indexedDB === 'undefined') {
      return projectQueueBackupRestoreUnreadableEvidence(access.identity, 'STORAGE_UNAVAILABLE');
    }
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupRestoreProviderDb() ?? undefined;
      if (!db) {
        return projectQueueBackupRestoreProviderEvidence(
          access.identity, createQueueBackupRestoreProviderRawSnapshot([]), 'CONFIRMED_EMPTY',
        );
      }
      const values = await this.readQueueBackupStoreValues(db, [
        access.identity.recordId, this.getDeadLetterBackupRecordId(access.identity.ownerUserId),
        getQueueBackupPersonalRestoreCatalogId(access.identity.ownerUserId), access.identity.receiptId,
      ]);
      return projectQueueBackupRestoreProviderEvidence(
        access.identity, createQueueBackupRestoreProviderRawSnapshot(values),
      );
    } catch (error) {
      const named = error instanceof Error ? error.message : '';
      const reason: QueueBackupRestoreProviderUnreadableReason =
        named === 'VERSION_MISMATCH' || named === 'STORE_MISSING'
          ? named : db ? 'TRANSACTION_FAILED' : 'OPEN_FAILED';
      return projectQueueBackupRestoreUnreadableEvidence(access.identity, reason);
    } finally { db?.close(); }
  }

  applyPersonalBackupRestoreTransitionV2(
    command: QueueBackupPersonalRestoreCommandV2,
    authenticatedOwnerUserId: string | null,
  ): Promise<QueueBackupPersonalRestoreResultV2> {
    return this.executePersonalRestoreV2(command, authenticatedOwnerUserId);
  }

  abandonPersonalRestoreBeforePrepare(
    command: QueueBackupPersonalRestoreAbandonCommandV2,
    authenticatedOwnerUserId: string | null,
  ): Promise<QueueBackupPersonalRestoreResultV2> {
    return this.executePersonalRestoreV2(command, authenticatedOwnerUserId);
  }

  private async executePersonalRestoreV2(
    command: QueueBackupPersonalRestoreCommandV2 | QueueBackupPersonalRestoreAbandonCommandV2,
    authenticatedOwnerUserId: string | null,
  ): Promise<QueueBackupPersonalRestoreResultV2> {
    if (command.kind === 'prepare') command = structuredClone(command);
    if (!authenticatedOwnerUserId || authenticatedOwnerUserId !== command.identity.ownerUserId) {
      return { status: 'aborted', reason: 'auth-unavailable' };
    }
    if (!await validateQueueBackupPersonalRestoreIdentity(command.identity)) {
      return { status: 'rejected', reason: 'malformed-evidence' };
    }
    if (typeof indexedDB === 'undefined') return { status: 'aborted', reason: 'transaction-aborted' };
    let db: IDBDatabase | undefined;
    try {
      db = await this.openQueueBackupDb();
      const snapshot = await this.readPersonalRestoreSnapshotV2(db, command.identity);
      let planningSnapshot = snapshot;
      if (command.kind === 'prepare') {
        const archive = await decodeFocusConflictArchiveRecord(snapshot.focusConflictArchives, command.identity.ownerUserId);
        command = { ...command,
          expectedActions: filterArchivedFocusActions(command.expectedActions, archive),
          restoredActions: filterArchivedFocusActions(command.restoredActions, archive) };
        const actions = filterArchivedFocusActions(snapshot.record?.actions ?? [], archive);
        if (snapshot.record && actions.length !== snapshot.record.actions.length) {
          if (snapshot.record.personalRestoreTransition) return { status: 'rejected', reason: 'state-changed' };
          planningSnapshot = { ...snapshot, record: { ...snapshot.record, actions } };
        }
      }
      const plan = await this.personalRestoreAuthority.plan(planningSnapshot, command);
      return plan.write
        ? await this.commitPersonalRestorePlanV2(db, command.identity, snapshot, plan)
        : plan.result;
    } catch (error) {
      this.logger.error('IndexedDB personal restore V2 transition failed', error);
      return { status: 'aborted', reason: 'transaction-aborted' };
    } finally { db?.close(); }
  }

  private async updateQueueWithIntent(
    ownerUserId: string,
    updater: (queue: QueuedAction[], context: QueueBackupUpdateContext) => QueuedAction[],
    intent: QueueBackupMutationIntent,
    projectRetry?: ProjectRetryArchiveGuard,
  ): Promise<QueueBackupStrictUpdateResult> {
    if (typeof indexedDB === 'undefined') return { status: 'storage-failed' };
    let db: IDBDatabase | undefined;
    try {
      const recordId = this.getQueueBackupRecordId(ownerUserId);
      db = await this.openQueueBackupDb();
      const snapshot = await this.readPersonalRestoreSnapshot(db, recordId, '');
      const observedTransition = snapshot.record?.personalRestoreTransition;
      const validatedV2 = observedTransition?.schemaVersion === 2
        ? await isQueueBackupPersonalRestoreTransitionV2(observedTransition, snapshot.record?.actions) ? observedTransition : null
        : undefined;
      // Digest validation is outside the active write transaction; the raw seal is checked inside it.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (projectRetry) {
          const [raw] = await this.readQueueBackupStoreValues(db, [getFocusConflictArchiveRecordId(ownerUserId)]);
          projectRetry.record = await decodeFocusConflictArchiveRecord(raw, ownerUserId);
          projectRetry.seal = canonicalizePersistedValue(raw ?? null);
          projectRetry.changed = false; projectRetry.archived = false; projectRetry.retained = false;
          projectRetry.identityConflict = false;
        }
        const result = await this.updateQueueRecord(db, recordId, ownerUserId, updater, intent, validatedV2, projectRetry);
        if (!projectRetry?.changed) return result;
      }
      return { status: 'storage-failed' };
    } catch (error) {
      this.logger.error('IndexedDB 原子更新异常', error);
      return { status: 'storage-failed' };
    } finally { db?.close(); }
  }

  private updateQueueRecord(
    db: IDBDatabase,
    recordId: string,
    ownerUserId: string,
    updater: (queue: QueuedAction[], context: QueueBackupUpdateContext) => QueuedAction[],
    intent: QueueBackupMutationIntent,
    validatedV2: QueueBackupPersonalRestoreTransitionV2 | null | undefined,
    projectRetry?: ProjectRetryArchiveGuard,
  ): Promise<QueueBackupStrictUpdateResult> {
    return new Promise((resolve) => {
      const state = {
        nextActions: null as QueuedAction[] | null, rejection: null as QueueBackupStrictUpdateResult | null,
        noWriteRequested: false,
      };
      const transaction = db.transaction([QUEUE_BACKUP_STORE_NAME], 'readwrite');
      const store = transaction.objectStore(QUEUE_BACKUP_STORE_NAME);
      const getRequest = store.get(recordId);

      const archiveRequest = projectRetry ? store.get(getFocusConflictArchiveRecordId(ownerUserId)) : null;
      let reads = archiveRequest ? 2 : 1;
      const applyWhenReady = (): void => {
        if (--reads > 0) return;
        try {
          if (projectRetry && canonicalizePersistedValue(archiveRequest?.result ?? null) !== projectRetry.seal) {
            projectRetry.changed = true; transaction.abort(); return;
          }
          this.applyQueueUpdate(getRequest.result as QueueBackupRecord | undefined,
            recordId, ownerUserId, updater, intent, validatedV2, state, transaction, store);
        } catch { transaction.abort(); }
      };
      getRequest.onsuccess = applyWhenReady;
      if (archiveRequest) {
        archiveRequest.onsuccess = applyWhenReady;
        archiveRequest.onerror = () => transaction.abort();
      }
      getRequest.onerror = () => {
        this.logger.error('IndexedDB 原子更新读取失败', getRequest.error);
        transaction.abort();
      };
      transaction.oncomplete = () => {
        const queue = state.nextActions ?? [];
        if (state.noWriteRequested) {
          resolve({ status: 'no-write', queue });
          return;
        }
        this.logger.info('队列已原子更新到 IndexedDB', { count: queue.length, ownerUserId });
        resolve({ status: 'committed', queue });
      };
      const failTransaction = () => {
        this.logger.error('IndexedDB 原子更新事务失败或中止', transaction.error);
        resolve(state.rejection ?? { status: 'storage-failed' });
      };
      transaction.onerror = failTransaction;
      transaction.onabort = failTransaction;
    });
  }

  private applyQueueUpdate(
    existingRecord: QueueBackupRecord | undefined, recordId: string, ownerUserId: string,
    updater: (queue: QueuedAction[], context: QueueBackupUpdateContext) => QueuedAction[],
    intent: QueueBackupMutationIntent,
    validatedV2: QueueBackupPersonalRestoreTransitionV2 | null | undefined,
    state: {
      nextActions: QueuedAction[] | null; rejection: QueueBackupStrictUpdateResult | null;
      noWriteRequested: boolean;
    },
    transaction: IDBTransaction, store: IDBObjectStore,
  ): void {
    const currentActions = Array.isArray(existingRecord?.actions) ? existingRecord.actions : [];
    try {
      const nextActions = updater(currentActions, { recordFound: existingRecord !== undefined });
      state.nextActions = nextActions;
      if (consumeQueueBackupNoWriteDecision(currentActions)) {
        state.nextActions = currentActions;
        state.noWriteRequested = true;
        return;
      }
      const transition = existingRecord?.personalRestoreTransition;
      const preservesRestore = transition?.schemaVersion === 2
        ? validatedV2 !== null && validatedV2 !== undefined
          && canonicalizePersistedValue(transition) === canonicalizePersistedValue(validatedV2)
          && preservesPreparedRestoreActionsV2(currentActions, nextActions, transition)
        : validatedV2 === undefined && transition !== undefined && isQueueBackupPersonalRestoreTransition(transition)
          && transition.ownerUserId === ownerUserId
          && preservesPreparedRestoreActions(currentActions, nextActions, transition);
      state.rejection = !preservesRestore && [validatedV2, transition].some(value => value !== undefined) ? { status: 'protected-restore' } : null;
      state.rejection ??= this.findIntentHandoffRejection(intent, currentActions, nextActions);
      if (state.rejection) { transaction.abort(); return; }
      store.put({
        ...existingRecord, id: recordId, ownerUserId, actions: nextActions,
        savedAt: new Date().toISOString(),
      } satisfies QueueBackupRecord);
    } catch (error) {
      this.logger.error('IndexedDB 原子更新 updater 失败', error);
      transaction.abort();
    }
  }

  private isQueueBackupRecordForOwner(
    value: unknown,
    recordId: string,
    ownerUserId: string,
  ): value is QueueBackupRecord {
    if (value === null || typeof value !== 'object') return false;
    const record = value as Partial<QueueBackupRecord>;
    return record.id === recordId
      && record.ownerUserId === ownerUserId
      && Array.isArray(record.actions)
      && typeof record.savedAt === 'string';
  }

  private hasForeignOwnerRecord(
    value: unknown,
    recordId: string,
    ownerUserId: string,
  ): boolean {
    if (value === null || typeof value !== 'object') return false;
    const record = value as { id?: unknown; ownerUserId?: unknown };
    return record.id === recordId
      && typeof record.ownerUserId === 'string'
      && record.ownerUserId !== ownerUserId;
  }

  private readReloadWitnessQueue(
    value: unknown,
    recordId: string,
    ownerUserId: string,
  ): QueueBackupReloadWitnessEntry<QueuedAction> | null {
    if (value === undefined) return { status: 'verified-absent' };
    if (!this.isQueueBackupRecordForOwner(value, recordId, ownerUserId)) return null;
    return { status: 'verified-present', items: value.actions };
  }

  private readReloadWitnessDeadLetters(
    value: unknown,
    removed: ReadonlySet<string>,
    recordId: string,
    ownerUserId: string,
  ): QueueBackupReloadWitnessEntry<DeadLetterItem> | null {
    if (value === undefined) return { status: 'verified-absent' };
    const record = value as Partial<DeadLetterBackupRecord>;
    if (record.id !== recordId
      || record.ownerUserId !== ownerUserId
      || typeof record.savedAt !== 'string'
      || !Array.isArray(record.deadLetters)) return null;
    const visible = filterDeadLettersByRemovals(ownerUserId, record.deadLetters, removed);
    return visible === null ? null : { status: 'verified-present', items: visible };
  }

  private readPersonalRestoreSnapshot(
    db: IDBDatabase,
    recordId: string,
    receiptId: string,
  ): Promise<{ record?: QueueBackupRecord; receipt?: unknown }> {
    return this.readQueueBackupStoreValues(db, [recordId, receiptId]).then(([record, receipt]) => ({
      record: record as QueueBackupRecord | undefined,
      receipt,
    }));
  }

  private commitPersonalRestorePlan(
    db: IDBDatabase, recordId: string, receiptId: string,
    ownerUserId: string, snapshot: { record?: QueueBackupRecord; receipt?: unknown },
    plan: QueueBackupPersonalRestorePlan,
  ): Promise<boolean> {
    const nextRecord: QueueBackupRecord = {
      ...(snapshot.record ?? {} as QueueBackupRecord),
      id: recordId,
      ownerUserId,
      actions: plan.nextActions ?? [],
      savedAt: new Date().toISOString(),
    };
    if (plan.nextTransition === null) delete nextRecord.personalRestoreTransition;
    else if (plan.nextTransition) nextRecord.personalRestoreTransition = plan.nextTransition;
    return new Promise((resolve) => {
      let pendingReads = 2;
      let settled = false;
      let currentRecord: unknown;
      let currentReceipt: unknown;
      const transaction = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
      const store = transaction.objectStore(QUEUE_BACKUP_STORE_NAME);
      const recordRequest = store.get(recordId);
      const receiptRequest = store.get(receiptId);
      const settle = (value: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const writeAfterReads = (): void => {
        if (--pendingReads !== 0) return;
        if (canonicalizePersistedValue(currentRecord) !== canonicalizePersistedValue(snapshot.record)
          || canonicalizePersistedValue(currentReceipt) !== canonicalizePersistedValue(snapshot.receipt)) {
          transaction.abort();
          return;
        }
        store.put(nextRecord);
        if (plan.receipt) store.add(plan.receipt);
      };
      recordRequest.onsuccess = () => { currentRecord = recordRequest.result; writeAfterReads(); };
      receiptRequest.onsuccess = () => { currentReceipt = receiptRequest.result; writeAfterReads(); };
      transaction.oncomplete = () => {
        void this.readPersonalRestoreSnapshot(db, recordId, receiptId).then(readback => {
          settle(canonicalizePersistedValue(readback.record) === canonicalizePersistedValue(nextRecord)
            && canonicalizePersistedValue(readback.receipt) === canonicalizePersistedValue(plan.receipt));
        }, () => settle(false));
      };
      transaction.onerror = () => settle(false);
      transaction.onabort = () => settle(false);
    });
  }

  private readPersonalRestoreSnapshotV2(
    db: IDBDatabase,
    identity: QueueBackupPersonalRestoreCommandV2['identity'],
  ): Promise<QueueBackupPersonalRestoreSnapshotV2 & { focusConflictArchives?: unknown }> {
    return this.readQueueBackupStoreValues(db, [
      identity.recordId, getQueueBackupPersonalRestoreCatalogId(identity.ownerUserId), identity.receiptId,
      getFocusConflictArchiveRecordId(identity.ownerUserId),
    ]).then(([record, catalog, receipt, focusConflictArchives]) => ({
      record: record as QueueBackupPersonalRestoreSnapshotV2['record'], catalog, receipt, focusConflictArchives,
    }));
  }

  private readQueueBackupStoreValues(db: IDBDatabase, ids: string[]): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readonly');
      const store = transaction.objectStore(QUEUE_BACKUP_STORE_NAME);
      const requests = ids.map(id => store.get(id));
      transaction.oncomplete = () => resolve(requests.map(request => request.result));
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('Queue backup read aborted'));
    });
  }

  private commitPersonalRestorePlanV2(
    db: IDBDatabase,
    identity: QueueBackupPersonalRestoreCommandV2['identity'],
    snapshot: QueueBackupPersonalRestoreSnapshotV2 & { focusConflictArchives?: unknown },
    plan: QueueBackupPersonalRestorePlanV2,
  ): Promise<QueueBackupPersonalRestoreResultV2> {
    return new Promise((resolve) => {
      let reads = 4;
      let settled = false;
      let stale = false;
      const current: QueueBackupPersonalRestoreSnapshotV2 & { focusConflictArchives?: unknown } = {};
      const tx = db.transaction(QUEUE_BACKUP_STORE_NAME, 'readwrite');
      const store = tx.objectStore(QUEUE_BACKUP_STORE_NAME);
      const record = store.get(identity.recordId);
      const catalog = store.get(getQueueBackupPersonalRestoreCatalogId(identity.ownerUserId));
      const receipt = store.get(identity.receiptId);
      const archive = store.get(getFocusConflictArchiveRecordId(identity.ownerUserId));
      const settle = (result: QueueBackupPersonalRestoreResultV2): void => {
        if (!settled) { settled = true; resolve(result); }
      };
      const write = (): void => {
        if (--reads !== 0) return;
        if (canonicalizePersistedValue(current) !== canonicalizePersistedValue(snapshot)) {
          stale = true; tx.abort(); return;
        }
        try {
          if (plan.nextRecord) store.put(plan.nextRecord);
          if (plan.nextCatalog) store.put(plan.nextCatalog);
          if (plan.receipt) store.add(plan.receipt);
        } catch { tx.abort(); }
      };
      record.onsuccess = () => { current.record = record.result; write(); };
      catalog.onsuccess = () => { current.catalog = catalog.result; write(); };
      receipt.onsuccess = () => { current.receipt = receipt.result; write(); };
      archive.onsuccess = () => { current.focusConflictArchives = archive.result; write(); };
      tx.oncomplete = () => {
        void this.readPersonalRestoreSnapshotV2(db, identity).then(readback => {
          const expected = {
            record: plan.nextRecord ?? snapshot.record,
            catalog: plan.nextCatalog ?? snapshot.catalog,
            receipt: plan.receipt ?? snapshot.receipt,
            focusConflictArchives: snapshot.focusConflictArchives,
          };
          settle(canonicalizePersistedValue(readback) === canonicalizePersistedValue(expected)
            ? plan.result : { status: 'ambiguous' });
        }, () => settle({ status: 'ambiguous' }));
      };
      tx.onerror = () => settle(stale
        ? { status: 'rejected', reason: 'state-changed' }
        : { status: 'aborted', reason: 'transaction-aborted' });
      tx.onabort = tx.onerror;
    });
  }

  private findProtectedHandoffRemoval(
    currentActions: QueuedAction[],
    nextActions: QueuedAction[],
  ): QueueBackupStrictUpdateResult | null {
    const retained = new Set(nextActions.map(action => `${action.id}\u0000${action.operationId}`));
    for (const action of currentActions) {
      if (retained.has(`${action.id}\u0000${action.operationId}`) || action.localHandoff === undefined) {
        continue;
      }
      const protection = inspectLocalHandoffProtection(action);
      if (protection.status === 'protected-handoff') return protection;
    }
    return null;
  }

  private findGenericSnapshotHandoffRejection(
    currentActions: QueuedAction[],
    nextActions: QueuedAction[],
  ): QueueBackupStrictUpdateResult | null {
    return findGenericSnapshotHandoffRejection(currentActions, nextActions);
  }

  private findIntentHandoffRejection(
    intent: QueueBackupMutationIntent,
    currentActions: QueuedAction[],
    nextActions: QueuedAction[],
  ): QueueBackupStrictUpdateResult | null {
    if (intent === 'explicit-full-wipe') return null;
    return intent === 'generic-snapshot'
      ? this.findGenericSnapshotHandoffRejection(currentActions, nextActions)
      : this.findProtectedHandoffRemoval(currentActions, nextActions);
  }

  /**
   * 从 IndexedDB 恢复队列
   * 优先恢复当前用户的备份，若无则检查 legacy 备份
   *
   * @returns 恢复的队列数据；若无备份或读取失败返回 null
   *          legacy 备份会被隔离到审查队列，不直接返回
   */
  async restoreQueue(
    ownerUserId: string,
    onLegacyFound?: (items: LegacyQueueReviewItem[]) => void
  ): Promise<QueuedAction[] | null> {
    const snapshot = await this.restoreQueueSnapshot(ownerUserId, onLegacyFound);
    return snapshot?.recordFound ? snapshot.actions : null;
  }

  async restoreQueueSnapshot(
    ownerUserId: string,
    onLegacyFound?: (items: LegacyQueueReviewItem[]) => void,
  ): Promise<QueueBackupRestoreSnapshot | null> {
    if (typeof indexedDB === 'undefined') return null;

    try {
      const recordId = this.getQueueBackupRecordId(ownerUserId);
      const db = await this.openQueueBackupDb();

      return new Promise((resolve, reject) => {
        const transaction = db.transaction([QUEUE_BACKUP_STORE_NAME], 'readonly');
        const store = transaction.objectStore(QUEUE_BACKUP_STORE_NAME);
        const request = store.get(recordId);

        request.onsuccess = () => {
          const data = request.result as QueueBackupRecord | undefined;
          if (data !== undefined) {
            if (!this.isQueueBackupRecordForOwner(data, recordId, ownerUserId)) {
              db.close();
              resolve(null);
              return;
            }
            db.close();
            this.logger.info('从 IndexedDB 恢复队列备份', {
              count: data.actions.length,
              savedAt: data.savedAt,
            });
            resolve({ recordFound: true, actions: data.actions, savedAt: data.savedAt });
            return;
          }
          this.resolveLegacyBackupSnapshot(store, db, resolve, reject, onLegacyFound);
        };

        request.onerror = () => {
          db.close();
          this.logger.warn('从 IndexedDB 读取备份失败', request.error);
          resolve(null);
        };
      });
    } catch (e) {
      this.logger.warn('IndexedDB 恢复异常', e);
    }
    return null;
  }

  /**
   * Strict reload witness read. Absence is accepted only after one successful readonly
   * transaction proves the owner-scoped records and legacy slot are all absent.
   * A missing IndexedDB API, read failure, malformed record, legacy evidence or a record
   * carrying another owner never collapses to an empty array.
   */
  async readReloadWitness(
    ownerUserId: string,
    includeFocusArchive = false,
  ): Promise<QueueBackupReloadWitnessRead> {
    if (!ownerUserId || typeof indexedDB === 'undefined') {
      return { status: 'error', reason: 'indexeddb-unavailable' };
    }
    let db: IDBDatabase | undefined;
    try {
      const queueRecordId = this.getQueueBackupRecordId(ownerUserId);
      const deadLetterRecordId = this.getDeadLetterBackupRecordId(ownerUserId);
      const removalRecordId = this.getDeadLetterRemovalRecordId(ownerUserId);
      db = await this.openQueueBackupDb();
      const [queueValue, legacyValue, deadLetterValue, removalValue, archiveValue] =
        await this.readQueueBackupStoreValues(db, [
          queueRecordId,
          LEGACY_QUEUE_BACKUP_RECORD_ID,
          deadLetterRecordId,
          removalRecordId,
          ...(includeFocusArchive ? [getFocusConflictArchiveRecordId(ownerUserId)] : []),
        ]);
      if (legacyValue !== undefined) return { status: 'legacy-ambiguous' };
      if (this.hasForeignOwnerRecord(queueValue, queueRecordId, ownerUserId)
        || this.hasForeignOwnerRecord(deadLetterValue, deadLetterRecordId, ownerUserId)
        || this.hasForeignOwnerRecord(removalValue, removalRecordId, ownerUserId)) {
        return { status: 'foreign-owner' };
      }
      const actionQueue = this.readReloadWitnessQueue(queueValue, queueRecordId, ownerUserId);
      const removed = readDeadLetterRemovalDigests(removalValue, removalRecordId, ownerUserId);
      if (removed === null) return { status: 'error', reason: 'corrupt-record' };
      const deadLetters = this.readReloadWitnessDeadLetters(deadLetterValue, removed, deadLetterRecordId, ownerUserId);
      if (actionQueue === null || deadLetters === null) {
        return { status: 'error', reason: 'corrupt-record' };
      }
      const focusConflictArchive = includeFocusArchive
        ? await decodeFocusConflictArchiveRecord(archiveValue, ownerUserId)
        : undefined;
      return { status: 'verified', actionQueue, deadLetters,
        ...(includeFocusArchive ? {
          focusConflictArchive,
          deadLetterRemovalEvidence: [...removed],
        } : {}) };
    } catch (error) {
      this.logger.warn('IndexedDB strict reload witness read failed', error);
      return { status: 'error', reason: 'read-error' };
    } finally {
      db?.close();
    }
  }

  async restoreDeadLetters(ownerUserId: string): Promise<DeadLetterItem[] | null> {
    if (typeof indexedDB === 'undefined') return null;
    let db: IDBDatabase | undefined;
    try {
      const recordId = this.getDeadLetterBackupRecordId(ownerUserId);
      const removalRecordId = this.getDeadLetterRemovalRecordId(ownerUserId);
      db = await this.openQueueBackupDb();
      const [value, removalValue] = await this.readQueueBackupStoreValues(db, [recordId, removalRecordId]);
      const data = value as DeadLetterBackupRecord | undefined;
      if (!data || data.id !== recordId || data.ownerUserId !== ownerUserId
        || typeof data.savedAt !== 'string' || !Array.isArray(data.deadLetters)) return null;
      const removed = readDeadLetterRemovalDigests(removalValue, removalRecordId, ownerUserId);
      if (!removed) return null;
      const visible = filterDeadLettersByRemovals(ownerUserId, data.deadLetters, removed);
      if (!visible) return null;
      this.logger.info('从 IndexedDB 恢复死信队列备份', {
        count: visible.length, savedAt: data.savedAt,
      });
      return visible;
    } catch (e) {
      this.logger.warn('IndexedDB 死信队列异常', e);
    } finally { db?.close(); }
    return null;
  }

  private resolveLegacyBackupSnapshot(
    store: IDBObjectStore,
    db: IDBDatabase,
    resolve: (snapshot: QueueBackupRestoreSnapshot | null) => void,
    reject: (reason?: unknown) => void,
    onLegacyFound?: (items: LegacyQueueReviewItem[]) => void,
  ): void {
    const legacyRequest = store.get(LEGACY_QUEUE_BACKUP_RECORD_ID);

    legacyRequest.onsuccess = () => {
      const legacyData = legacyRequest.result as QueueBackupRecord | undefined;
      db.close();
      try {
        this.emitLegacyReviewItems(legacyData, onLegacyFound);
      } catch (error) {
        reject(error);
        return;
      }
      resolve({ recordFound: false, actions: [], savedAt: null });
    };

    legacyRequest.onerror = () => {
      db.close();
      this.logger.warn('从 IndexedDB 读取 legacy 备份失败', legacyRequest.error);
      resolve(null);
    };
  }

  private emitLegacyReviewItems(
    legacyData: QueueBackupRecord | undefined,
    onLegacyFound?: (items: LegacyQueueReviewItem[]) => void,
  ): void {
    if (!legacyData?.actions?.length) return;

    this.logger.warn('检测到 legacy 队列备份，已隔离待审查', {
      count: legacyData.actions.length,
      savedAt: legacyData.savedAt,
    });

    const reviewItems: LegacyQueueReviewItem[] = legacyData.actions.map((action) => ({
      action,
      source: 'legacy-idb-backup' as const,
      capturedAt: legacyData.savedAt,
      ownerUserId: LEGACY_UNKNOWN_OWNER_USER_ID,
    }));

    onLegacyFound?.(reviewItems);
  }

  /**
   * 打开队列备份数据库
   */
  private openQueueBackupDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(QUEUE_BACKUP_DB_NAME, QUEUE_BACKUP_DB_VERSION);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(QUEUE_BACKUP_STORE_NAME)) {
          db.createObjectStore(QUEUE_BACKUP_STORE_NAME, { keyPath: 'id' });
        }
      };
    });
  }

  private openQueueBackupRestoreProviderDb(): Promise<IDBDatabase | null> {
    return new Promise((resolve, reject) => {
      let confirmedEmpty = false;
      const request = indexedDB.open(QUEUE_BACKUP_DB_NAME);
      request.onupgradeneeded = event => {
        confirmedEmpty = (event as IDBVersionChangeEvent).oldVersion === 0;
        request.transaction?.abort();
      };
      request.onerror = event => {
        if (confirmedEmpty) { event.preventDefault(); resolve(null); }
        else reject(request.error ?? new Error('OPEN_FAILED'));
      };
      request.onblocked = () => {
        request.onsuccess = () => request.result.close();
        reject(new Error('OPEN_FAILED'));
      };
      request.onsuccess = () => {
        const db = request.result;
        const failure = db.version !== QUEUE_BACKUP_DB_VERSION ? 'VERSION_MISMATCH'
          : !db.objectStoreNames.contains(QUEUE_BACKUP_STORE_NAME) ? 'STORE_MISSING' : null;
        if (failure) { db.close(); reject(new Error(failure)); return; }
        db.onversionchange = () => db.close();
        resolve(db);
      };
    });
  }
}
