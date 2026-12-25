import type { QueueBackupLocalMutationSealBinding, QueueBackupLocalMutationProofToken, QueueBackupLocalMutationProofVerifier } from './queue-backup-local-mutation-journal';
import {
  assertSnapshotChunkManifest, assertSnapshotWholeDigest, decodeSnapshotChunkPayload,
  encodeSnapshotChunkPayload, type EncodedSnapshotPayload, type SnapshotChunkManifest, type SnapshotChunkRecord,
} from './offline-snapshot-dedup.helpers';

/**
 * Durable offline-snapshot admission/commit authority (foundation only).
 *
 * - Stateless: injected IndexedDB is the only ordering authority (no realm
 *   counter/singleton); independent tabs share one per-owner order.
 * - Candidate IDs are caller-supplied (`crypto.randomUUID()`), never generated
 *   or remapped; savedAt+payload are immutable once reserved, and the payload
 *   envelope must agree with that owner/savedAt binding (fail closed).
 * - reserve: per-owner monotonic ordinal in one readwrite txn; repeating the
 *   same binding is idempotent, a changed binding fails closed.
 * - commit: compares the last SUCCESSFUL ordinal and writes snapshot, receipt,
 *   journal and current pointer in the SAME readwrite txn. A newer reservation
 *   never supersedes; a stale commit keeps journal evidence only. An
 *   already-committed ordinal is ACKed only if the live snapshot bytes still
 *   match the authoritative candidate (legacy overwrite => corrupt, no ACK).
 * - exportOwner: deterministic owner-scoped raw export. restoreInspectOnly:
 *   inspect-only import; a same-ID different-binding anywhere fails the whole
 *   union before any write.
 *
 * Storage: reuses `nanoflow-offline-snapshots` v1 `snapshots` (keyPath `id`)
 * WITHOUT upgrade. Authority rows use `__snapshot-authority:` keys; committed
 * snapshot is `offline-snapshot:<owner>`; UUID entity IDs cannot collide. No
 * eviction. Candidate history stores a content-addressed chunk manifest in the
 * same v1 store, while one full committed snapshot remains for legacy readers.
 * maxPayloadBytes bounds UTF-16 units x2 (conservative).
 *
 * OPEN/out of scope: localStorage fallback, startup mirror selection, mixed
 * legacy clients, DataSafety propagation, service integration.
 */
// No public token factory/registration hook: only a successful durable issuance below
// can add an entry. QueueBackup imports this fixed verifier rather than trusting a
// request-supplied callback that could simply return {status:'verified'}.
const issuedLocalMutationProofs = new WeakMap<object, QueueBackupLocalMutationProofVerifier>();
export const verifySnapshotLocalMutationProof: QueueBackupLocalMutationProofVerifier = (binding, token) => {
  if (!token || typeof token !== 'object') return { status: 'rejected', reason: 'unrecognized-proof' };
  const verify = issuedLocalMutationProofs.get(token);
  return verify ? verify(binding, token) : { status: 'rejected', reason: 'unrecognized-proof' };
};

const DB_NAME = 'nanoflow-offline-snapshots';
const STORE_NAME = 'snapshots';
const META_PREFIX = '__snapshot-authority:';
const SNAPSHOT_PREFIX = 'offline-snapshot:';
const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_OWNER_LENGTH = 256;
const OPEN_TIMEOUT_MS = 5000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SnapshotAuthorityErrorCode =
  | 'invalid-request' | 'foreign-owner' | 'rebinding' | 'payload-overflow' | 'ordinal-overflow'
  | 'corrupt-metadata' | 'schema-unavailable' | 'closed' | 'restore-conflict' | 'restore-stale' | 'storage-failure';

export class SnapshotAuthorityError extends Error {
  readonly code: SnapshotAuthorityErrorCode; readonly candidateId?: string; readonly key?: string;
  constructor(code: SnapshotAuthorityErrorCode, message: string, details: { candidateId?: string; key?: string; cause?: unknown } = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'SnapshotAuthorityError'; this.code = code; this.candidateId = details.candidateId; this.key = details.key;
  }
}

export type SnapshotEvidenceOrigin = 'reservation' | 'restore-inspect';

export interface SnapshotCandidate {
  /** Client-generated immutable ID (`crypto.randomUUID()`); raw payload kept verbatim. */
  readonly id: string; readonly ownerUserId: string; readonly savedAt: string; readonly payload: string;
}

export interface SnapshotReservation {
  /** `ordinal` is per-owner metadata only, never an entity ID. */
  readonly candidateId: string; readonly ownerUserId: string; readonly ordinal: number;
  readonly savedAt: string; readonly payload: string;
}

export type SnapshotCommitTarget = Pick<SnapshotReservation, 'ownerUserId' | 'candidateId'>;

export interface SnapshotEvidenceRecord {
  readonly candidateId: string; readonly ownerUserId: string; readonly savedAt: string;
  readonly payload: string; readonly ordinal: number; readonly origin: SnapshotEvidenceOrigin;
}

export interface SnapshotReceiptRecord {
  readonly ordinal: number; readonly candidateId: string; readonly savedAt: string;
  readonly payloadLength: number; readonly snapshotRecordId: string;
}

export interface SnapshotJournalRecord {
  readonly ordinal: number; readonly candidateId: string; readonly outcome: 'committed' | 'stale'; readonly receiptId: string | null;
}

export interface SnapshotCurrentPointer {
  readonly ordinal: number; readonly candidateId: string; readonly savedAt: string;
  readonly snapshotRecordId: string; readonly receiptId: string;
}

export interface SnapshotOwnerExport {
  readonly schemaVersion: 1; readonly ownerUserId: string;
  readonly counter: { readonly nextOrdinal: number } | null; readonly current: SnapshotCurrentPointer | null;
  readonly snapshot: { readonly recordId: string; readonly payload: string } | null;
  readonly candidates: readonly SnapshotEvidenceRecord[]; readonly receipts: readonly SnapshotReceiptRecord[];
  readonly journal: readonly SnapshotJournalRecord[];
  /** Owner-scoped rows that could not be parsed; raw bytes kept for recovery. */
  readonly unreadable: readonly { readonly key: string; readonly raw: unknown }[];
}

export interface SnapshotRestoreBundle { readonly ownerUserId: string; readonly candidates: readonly SnapshotEvidenceRecord[]; }

export interface SnapshotRestoreResult { readonly ownerUserId: string; readonly imported: readonly string[]; readonly retained: readonly string[]; }

/** Committed, lineage-verified snapshot bytes for startup selection. */
export interface SnapshotCommittedCurrent {
  readonly ownerUserId: string; readonly candidateId: string; readonly ordinal: number;
  readonly savedAt: string; readonly payload: string;
}

export interface SnapshotLocalMutationLineageQuery {
  readonly ownerUserId: string;
  readonly candidateId: string;
  readonly intentIdentity: string;
  readonly payloadBinding: string;
}

export type SnapshotLocalMutationCommitLineageInspection =
  | {
    readonly status: 'exact-current';
    readonly ownerUserId: string; readonly candidateId: string; readonly ordinal: number;
    readonly receiptId: string; readonly currentCandidateId: string; readonly currentOrdinal: number;
    readonly currentMarker: 'exact';
  }
  | {
    readonly status: 'committed-historical';
    readonly ownerUserId: string; readonly candidateId: string; readonly ordinal: number;
    readonly receiptId: string; readonly currentCandidateId: string; readonly currentOrdinal: number;
    readonly currentMarker: 'absent' | 'present';
  }
  | {
    readonly status: 'not-committed';
    readonly ownerUserId: string; readonly candidateId: string; readonly reason: string;
    readonly ordinal?: number; readonly currentCandidateId?: string; readonly currentOrdinal?: number;
    readonly currentMarker?: 'absent' | 'present' | 'malformed';
  }
  | {
    readonly status: 'unreadable';
    readonly ownerUserId: string; readonly candidateId: string; readonly reason: string;
  };

export type SnapshotMirrorStatus = 'mirrored' | 'mirror-unavailable' | 'skipped-newer-current';

/** Controlled restore CAS request: `acceptCurrent` is the marker-captured expected lineage. */
export interface SnapshotRestoreExpectedCurrent { readonly candidateId: string; readonly ordinal: number; }
export interface SnapshotRestoreCurrentRequest {
  readonly ownerUserId: string; readonly candidateId: string; readonly savedAt: string; readonly payload: string;
  /**
   * Marker-captured expected lineage. `null` is the legacy spelling of `allowAbsent: true`.
   * An array means the live current must be exactly one of these candidate+ordinal pairs; every
   * entry is runtime-validated (client UUID + positive safe integer ordinal). A live current never
   * matches absence and vice versa. Omitting both is rejected: absence must be explicit.
   */
  readonly acceptCurrent?: readonly SnapshotRestoreExpectedCurrent[] | null;
  /** Explicit proof that the caller captured NO durable current (absence). */
  readonly allowAbsent?: boolean;
}

export interface SnapshotRestoreCurrentResult {
  readonly status: 'restored' | 'already-restored'; readonly ownerUserId: string; readonly candidateId: string;
  readonly ordinal: number; readonly previousCandidateId: string | null;
}

/** Controlled clear: replace the live current with a verified empty payload at a fresh ordinal. */
export interface SnapshotClearCurrentRequest {
  readonly ownerUserId: string;
  /** Client UUID identifying THIS clear; repeating the same binding is idempotent. */
  readonly clearId: string;
  readonly savedAt: string;
  /** Empty snapshot envelope (projects: []) bound to owner+savedAt, built by the caller. */
  readonly payload: string;
  /**
   * REQUIRED caller-captured generation: the live lineage the caller decided to clear, read before
   * it calls this CAS. An array must match the live lineage exactly; `null` is an explicit absence
   * proof. There is no "clear whatever is live" mode, so a save that commits between the caller's
   * read and this CAS wins and the clear fails with restore-stale, writing nothing.
   *
   * Scope: this is a user-initiated clear of a KNOWN generation, NOT a request-entry stable
   * admission. A save that commits between the caller's read and this call is preserved, but a
   * save that committed BEFORE the caller's read is legitimately the clear target.
   */
  readonly expectCurrent: readonly SnapshotRestoreExpectedCurrent[] | null;
  /**
   * Extra raw legacy record ids deleted in the SAME transaction as the absence proof (legacy
   * owners have no authority current). Never applied when a live current exists.
   */
  readonly legacyRecordIdsToDelete?: readonly string[];
  /**
   * Synchronous mirror publish for a committed clear, invoked while this readwrite transaction
   * still holds the store: a save committing afterwards publishes its own mirror later, so the
   * mirror can never be deleted after a newer save.
   */
  readonly publishSync?: (payload: string) => boolean;
  /** Synchronous mirror removal for the absence path, ordered inside the same transaction. */
  readonly publishAbsentSync?: () => boolean;
}

export interface SnapshotClearCurrentResult {
  readonly status: 'cleared' | 'already-cleared' | 'nothing-to-clear';
  /** Mirror outcome observed inside the transaction (false = mirror unavailable/skipped). */
  readonly mirrorPublished: boolean;
  readonly ownerUserId: string; readonly candidateId: string; readonly ordinal: number;
  readonly previousCandidateId: string | null; readonly previousOrdinal: number | null;
  /** Raw legacy rows removed inside the absence-proving transaction (empty when a current existed). */
  readonly legacyRecordsDeleted: readonly string[];
}

export interface SnapshotMirrorResult {
  readonly status: SnapshotMirrorStatus; readonly ownerUserId: string; readonly candidateId: string;
  readonly currentCandidateId?: string; readonly currentOrdinal?: number;
}

export interface SnapshotCommitSuccess {
  readonly status: 'committed' | 'already-committed'; readonly ownerUserId: string; readonly candidateId: string;
  readonly ordinal: number; readonly snapshotRecordId: string; readonly receiptId: string;
}

export interface SnapshotCommitStale {
  readonly status: 'stale'; readonly ownerUserId: string; readonly candidateId: string;
  readonly ordinal: number; readonly currentOrdinal: number; readonly currentCandidateId: string;
}

export type SnapshotCommitResult = SnapshotCommitSuccess | SnapshotCommitStale;

export interface SnapshotDurableAuthorityOptions {
  /** injectedIDB: tests pass `new IDBFactory()`; ownerUserId scopes the session. */
  readonly indexedDB?: IDBFactory; readonly dbName?: string; readonly ownerUserId?: string; readonly maxPayloadBytes?: number;
}

type CandidateMetadata = { id: string; kind: 'candidate'; schemaVersion: 1; ownerUserId: string; candidateId: string; savedAt: string; ordinal: number; origin: SnapshotEvidenceOrigin };
type CandidateRow = CandidateMetadata & { payload: string; payloadRef: SnapshotChunkManifest | null };
type CandidateStorageRow = CandidateMetadata & { payload: string | null; payloadRef: SnapshotChunkManifest | null };
type ChunkRow = SnapshotChunkRecord & { id: string; kind: 'chunk'; schemaVersion: 1; ownerUserId: string };
type SnapshotState = { recordId: string; payload: string; wholeDigest: string | null; payloadLength: number | null };
type CounterRow = { id: string; kind: 'counter'; schemaVersion: 1; ownerUserId: string; nextOrdinal: number };
type CurrentRow = { id: string; kind: 'current'; schemaVersion: 1; ownerUserId: string; ordinal: number; candidateId: string; savedAt: string; snapshotRecordId: string; receiptId: string };
type ReceiptRow = { id: string; kind: 'receipt'; schemaVersion: 1; ownerUserId: string; ordinal: number; candidateId: string; savedAt: string; payloadLength: number; snapshotRecordId: string };
type JournalRow = { id: string; kind: 'journal'; schemaVersion: 1; ownerUserId: string; ordinal: number; candidateId: string; outcome: 'committed' | 'stale'; receiptId: string | null };

const counterKey = (owner: string) => `${META_PREFIX}counter:${owner}`; const currentKey = (owner: string) => `${META_PREFIX}current:${owner}`;
const candidatePrefix = (owner: string) => `${META_PREFIX}candidate:${owner}:`; const candidateKey = (owner: string, id: string) => `${candidatePrefix(owner)}${id}`;
const receiptPrefix = (owner: string) => `${META_PREFIX}receipt:${owner}:`; const journalPrefix = (owner: string) => `${META_PREFIX}journal:${owner}:`;
const journalKey = (owner: string, ordinal: number, outcome: 'committed' | 'stale') => `${journalPrefix(owner)}${ordinal}:${outcome}`; const snapshotKey = (owner: string) => `${SNAPSHOT_PREFIX}${owner}`;
const chunkPrefix = (owner: string) => `${META_PREFIX}chunk:${owner}:`; const chunkKey = (owner: string, digest: string) => `${chunkPrefix(owner)}${digest}`;

/** Durable admission/commit authority; ordering state lives only in IndexedDB. */
export class SnapshotDurableAuthority {
  private readonly factory: IDBFactory | null;
  private readonly dbName: string;
  private readonly expectedOwner: string | null;
  private readonly maxPayloadBytes: number;
  private readonly openDbs = new Set<IDBDatabase>();
  private closed = false;
  readonly #localMutationProofs = new WeakMap<object, Readonly<QueueBackupLocalMutationSealBinding>>();

  constructor(options: SnapshotDurableAuthorityOptions = {}) {
    this.factory = options.indexedDB ?? (typeof indexedDB === 'undefined' ? null : indexedDB);
    this.dbName = options.dbName ?? DB_NAME;
    this.expectedOwner = options.ownerUserId ?? null;
    const max = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    if (!Number.isSafeInteger(max) || max <= 0) throw invalid('maxPayloadBytes must be a positive safe integer');
    this.maxPayloadBytes = max;
    if (this.expectedOwner !== null) assertOwner(this.expectedOwner);
  }

  /** Close live connections and reject later operations. Safe to call twice. */
  close(): void {
    this.closed = true;
    for (const db of this.openDbs) { try { db.close(); } catch { /* close failure must not mask lifecycle */ } }
    this.openDbs.clear();
  }

  /** Durable per-owner admission; repeat calls for the same binding are idempotent. */
  async reserve(candidate: SnapshotCandidate): Promise<SnapshotReservation> {
    const owner = this.assertOwnerScope(candidate?.ownerUserId);
    const next = validateCandidate(candidate, owner, this.maxPayloadBytes);
    const id = candidateKey(owner, next.id);
    // Record admission order before chunk hashing can let a later capture
    // overtake this write. An unused ordinal has no candidate or receipt.
    const admission = await this.txn('readwrite', async store => {
      const existing = await requestResult(store.get(id));
      if (existing !== undefined) {
        const row = await materializeCandidate(store, existing, owner, next.id);
        assertSameBinding(row, next);
        return { reservation: reservationOf(row) };
      }
      const counterRaw = await requestResult(store.get(counterKey(owner)));
      const ordinal = counterRaw === undefined ? 1 : readCounter(counterRaw, owner).nextOrdinal;
      if (!isOrdinal(ordinal) || ordinal >= Number.MAX_SAFE_INTEGER) {
        throw new SnapshotAuthorityError('ordinal-overflow', 'Per-owner snapshot ordinal exhausted');
      }
      await requestResult(store.put({
        id: counterKey(owner), kind: 'counter', schemaVersion: 1, ownerUserId: owner, nextOrdinal: ordinal + 1,
      } satisfies CounterRow));
      return { ordinal };
    });
    if (admission.reservation) return admission.reservation;

    const encoded = await encodeSnapshotChunkPayload(next.payload);
    return this.txn('readwrite', async store => {
      const existingRaw = await requestResult(store.get(id));
      if (existingRaw !== undefined) {
        const existing = await materializeCandidate(store, existingRaw, owner, next.id);
        assertSameBinding(existing, next);
        return reservationOf(existing);
      }
      const row = await writeEncodedCandidate(store, {
        id, kind: 'candidate', schemaVersion: 1, ownerUserId: owner,
        candidateId: next.id, savedAt: next.savedAt, ordinal: admission.ordinal, origin: 'reservation',
      }, encoded);
      return reservationOf(row);
    });
  }

  /** Commit only if newer than the last SUCCESSFUL ordinal; reservations never supersede. */
  async commit(target: SnapshotCommitTarget, options: {
    canCommit?: () => boolean;
    /** Exact committed baseline used to build a rebased projection. */
    expectedCurrent?: SnapshotRestoreExpectedCurrent | null;
  } = {}): Promise<SnapshotCommitResult> {
    const owner = this.assertOwnerScope(target?.ownerUserId);
    if (!isUuid(target.candidateId)) throw invalid('Candidate ID must be a client-generated UUID');
    const expected = options.expectedCurrent;
    const accepted = expected === undefined ? undefined
      : expected === null ? null : validateAcceptedLineage([expected], undefined);
    const assertGuard = (): void => {
      if (options.canCommit && !options.canCommit()) throw new SnapshotAuthorityError('restore-stale', 'Snapshot owner incarnation was retired before commit');
    };
    const verified = await this.readVerifiedCandidate(owner, target.candidateId);
    assertGuard();
    return this.txn('readwrite', async store => {
      assertGuard();
      const raw = await requestResult(store.get(candidateKey(owner, target.candidateId)));
      if (raw === undefined) throw invalid('Candidate is not reserved for this owner', target.candidateId);
      const candidate = await materializeCandidate(store, raw, owner, target.candidateId);
      if (candidate.payload !== verified.payload || candidate.savedAt !== verified.savedAt || candidate.ordinal !== verified.ordinal) throw corrupt(candidate.id, 'Candidate bytes changed after SHA verification');
      if (candidate.origin !== 'reservation') throw invalid('Inspect-only evidence cannot be committed', candidate.candidateId);
      const currentRaw = await requestResult(store.get(currentKey(owner)));
      const current = currentRaw === undefined ? null : readCurrent(currentRaw, owner);
      assertGuard();
      if (accepted !== undefined && current?.candidateId !== candidate.candidateId) {
        // Check lineage in the same transaction that would publish the new
        // projection. A high reservation ordinal does not imply a fresh base.
        const live = await this.readCommittedInStore(store, owner);
        const matches = live === null ? accepted === null
          : accepted?.some(base => base.candidateId === live.candidateId && base.ordinal === live.ordinal);
        if (!matches) throw new SnapshotAuthorityError('restore-stale', 'Rebased snapshot baseline changed before commit');
        assertGuard();
      }
      if (current !== null && current.ordinal > candidate.ordinal) {
        await this.journal(store, owner, candidate, 'stale', null);
        assertGuard();
        return { status: 'stale', ownerUserId: owner, candidateId: candidate.candidateId, ordinal: candidate.ordinal, currentOrdinal: current.ordinal, currentCandidateId: current.candidateId };
      }
      if (current !== null && current.ordinal === candidate.ordinal) {
        const ack = await this.ackCommitted(store, owner, candidate, current);
        assertGuard();
        return ack;
      }
      const receiptId = `${receiptPrefix(owner)}${candidate.ordinal}`;
      const snapshotRecordId = snapshotKey(owner);
      await requestResult(store.put(snapshotRow(owner, candidate)));
      await requestResult(store.put({ id: receiptId, kind: 'receipt', schemaVersion: 1, ownerUserId: owner, ordinal: candidate.ordinal, candidateId: candidate.candidateId, savedAt: candidate.savedAt, payloadLength: candidate.payload.length, snapshotRecordId } satisfies ReceiptRow));
      await this.journal(store, owner, candidate, 'committed', receiptId);
      await requestResult(store.put({ id: currentKey(owner), kind: 'current', schemaVersion: 1, ownerUserId: owner, ordinal: candidate.ordinal, candidateId: candidate.candidateId, savedAt: candidate.savedAt, snapshotRecordId, receiptId } satisfies CurrentRow));
      assertGuard();
      return { status: 'committed', ownerUserId: owner, candidateId: candidate.candidateId, ordinal: candidate.ordinal, snapshotRecordId, receiptId };
    });
  }

  /**
   * Startup read: return the committed snapshot only when current -> receipt ->
   * candidate -> snapshot bytes agree for this exact owner. Returns null when no
   * authority current exists (legacy/no-authority read compatibility). Partial,
   * missing or mismatched lineage throws corrupt-metadata (fail closed).
   */
  async readCommittedCurrent(ownerUserId: string): Promise<SnapshotCommittedCurrent | null> {
    const owner = this.assertOwnerScope(ownerUserId);
    const current = await this.txn('readonly', async store => this.readCommittedInStore(store, owner));
    if (current === null) return null;
    if (current.wholeDigest !== null) {
      try { await assertSnapshotWholeDigest(current.payload, current.wholeDigest); }
      catch (error) { throw corrupt(candidateKey(owner, current.candidateId), error instanceof Error ? error.message : 'Snapshot whole digest mismatch'); }
    }
    return { ownerUserId: current.ownerUserId, candidateId: current.candidateId, ordinal: current.ordinal, savedAt: current.savedAt, payload: current.payload };
  }

  /**
   * Read-only local-mutation lineage inspection. It never issues a proof, commits a
   * historical candidate, or changes the current pointer/projection. Corrupt or
   * ambiguous evidence is reported as unreadable so callers can retain the prepared
   * journal entry and fail closed.
   */
  async inspectLocalMutationCommitLineage(query: SnapshotLocalMutationLineageQuery): Promise<SnapshotLocalMutationCommitLineageInspection> {
    const ownerForResult = typeof query?.ownerUserId === 'string' ? query.ownerUserId : '';
    const candidateId = typeof query?.candidateId === 'string' ? query.candidateId : '';
    const intentIdentity = typeof query?.intentIdentity === 'string' ? query.intentIdentity : '';
    const payloadBinding = typeof query?.payloadBinding === 'string' ? query.payloadBinding : '';
    try {
      const owner = this.assertOwnerScope(ownerForResult);
      this.assertOpen();
      if (!isUuid(candidateId) || !intentIdentity.trim()
        || !/^sha256:[a-f0-9]{64}$/.test(payloadBinding)) {
        return { status: 'unreadable', ownerUserId: owner, candidateId, reason: 'invalid-request' };
      }
      const snapshot = await this.txn('readonly', async store => {
        const current = await this.readCommittedInStore(store, owner);
        const candidateRaw = await requestResult(store.get(candidateKey(owner, candidateId)));
        if (candidateRaw === undefined) {
          return { kind: 'not-committed' as const, reason: current === null ? 'current-missing' as const : 'candidate-missing' as const };
        }
        const candidate = await materializeCandidate(store, candidateRaw, owner, candidateId);
        if (candidate.origin !== 'reservation') {
          return { kind: 'not-committed' as const, reason: 'candidate-not-reservation' as const, ordinal: candidate.ordinal };
        }
        if (candidate.ordinal <= 0 || candidate.payload.length === 0) {
          throw corrupt(candidateKey(owner, candidateId), 'Historical candidate evidence is malformed');
        }
        const receiptRaw = await requestResult(store.get(`${receiptPrefix(owner)}${candidate.ordinal}`));
        if (receiptRaw === undefined) {
          const committedJournal = await requestResult(store.get(journalKey(owner, candidate.ordinal, 'committed')));
          if (committedJournal !== undefined) {
            throw corrupt(journalKey(owner, candidate.ordinal, 'committed'), 'Committed journal exists without its receipt');
          }
          return { kind: 'not-committed' as const, reason: 'candidate-not-committed' as const, ordinal: candidate.ordinal };
        }
        const receipt = readReceipt(receiptRaw, owner);
        if (receipt.ordinal !== candidate.ordinal || receipt.candidateId !== candidate.candidateId
          || receipt.savedAt !== candidate.savedAt || receipt.snapshotRecordId !== snapshotKey(owner)
          || receipt.payloadLength !== candidate.payload.length) {
          throw corrupt(receipt.id, 'Historical receipt does not match the immutable candidate');
        }
        const journalId = journalKey(owner, candidate.ordinal, 'committed');
        const journalRaw = await requestResult(store.get(journalId));
        if (journalRaw === undefined) throw corrupt(journalId, 'Committed receipt exists without its committed journal');
        const journal = readJournal(journalRaw, owner);
        if (journal.id !== journalId || journal.outcome !== 'committed' || journal.ordinal !== candidate.ordinal
          || journal.candidateId !== candidate.candidateId || journal.receiptId !== receipt.id) {
          throw corrupt(journalId, 'Historical committed journal does not match the receipt');
        }
        if (current === null) throw corrupt(currentKey(owner), 'Committed historical lineage exists without current');
        return { kind: 'committed' as const, current, candidate, receipt };
      });
      if (snapshot.kind === 'not-committed') {
        return { status: 'not-committed', ownerUserId: owner, candidateId, reason: snapshot.reason,
          ...(snapshot.ordinal !== undefined ? { ordinal: snapshot.ordinal } : {}) };
      }
      await verifyCandidateWholeDigest(snapshot.candidate);
      const currentNow = await this.readCommittedCurrent(owner);
      // A newer verified projection cannot undo the immutable receipt. Continue
      // to classify historical coverage, without authorizing historical replay.
      if (currentNow === null || currentNow.ordinal < snapshot.current.ordinal
        || (currentNow.ordinal === snapshot.current.ordinal
          && (currentNow.candidateId !== snapshot.current.candidateId || currentNow.savedAt !== snapshot.current.savedAt))) {
        return { status: 'unreadable', ownerUserId: owner, candidateId, reason: 'current-changed-during-inspection' };
      }
      const candidateMarker = inspectSnapshotLocalMutationMarker(snapshot.candidate.payload, candidateId);
      if (candidateMarker.status === 'malformed') {
        return { status: 'unreadable', ownerUserId: owner, candidateId, reason: 'corrupt-metadata' };
      }
      if (candidateMarker.status !== 'present' || candidateMarker.intentIdentity !== intentIdentity
        || candidateMarker.payloadBinding !== payloadBinding) {
        return { status: 'not-committed', ownerUserId: owner, candidateId, ordinal: snapshot.candidate.ordinal,
          reason: 'candidate-marker-mismatch', currentCandidateId: currentNow.candidateId, currentOrdinal: currentNow.ordinal };
      }
      const currentMarker = inspectSnapshotLocalMutationMarker(currentNow.payload, currentNow.candidateId);
      if (currentMarker.status === 'malformed') {
        return { status: 'unreadable', ownerUserId: owner, candidateId, reason: 'corrupt-metadata' };
      }
      const matchesQuery = currentMarker.status === 'present'
        && currentMarker.intentIdentity === intentIdentity && currentMarker.payloadBinding === payloadBinding;
      if (currentNow.candidateId === candidateId && currentNow.ordinal === snapshot.candidate.ordinal) {
        if (matchesQuery) {
          return { status: 'exact-current', ownerUserId: owner, candidateId, ordinal: snapshot.candidate.ordinal,
            receiptId: snapshot.receipt.id, currentCandidateId: currentNow.candidateId,
            currentOrdinal: currentNow.ordinal, currentMarker: 'exact' };
        }
        return { status: 'not-committed', ownerUserId: owner, candidateId, ordinal: snapshot.candidate.ordinal,
          reason: 'current-marker-mismatch', currentCandidateId: currentNow.candidateId,
          currentOrdinal: currentNow.ordinal, currentMarker: currentMarker.status === 'present' ? 'present' : 'absent' };
      }
      if (currentNow.ordinal > snapshot.candidate.ordinal) {
        if (currentMarker.status === 'absent') {
          return { status: 'committed-historical', ownerUserId: owner, candidateId, ordinal: snapshot.candidate.ordinal,
            receiptId: snapshot.receipt.id, currentCandidateId: currentNow.candidateId,
            currentOrdinal: currentNow.ordinal, currentMarker: 'absent' };
        }
        if (!matchesQuery) {
          return { status: 'committed-historical', ownerUserId: owner, candidateId, ordinal: snapshot.candidate.ordinal,
            receiptId: snapshot.receipt.id, currentCandidateId: currentNow.candidateId,
            currentOrdinal: currentNow.ordinal, currentMarker: 'present' };
        }
        return { status: 'not-committed', ownerUserId: owner, candidateId, ordinal: snapshot.candidate.ordinal,
          reason: 'current-marker-binding-mismatch', currentCandidateId: currentNow.candidateId,
          currentOrdinal: currentNow.ordinal, currentMarker: 'present' };
      }
      return { status: 'not-committed', ownerUserId: owner, candidateId, ordinal: snapshot.candidate.ordinal,
        reason: 'current-not-later', currentCandidateId: currentNow.candidateId,
        currentOrdinal: currentNow.ordinal, currentMarker: currentMarker.status === 'present' ? 'present' : 'absent' };
    } catch (error) {
      const reason = error instanceof SnapshotAuthorityError ? error.code : 'storage-failure';
      return { status: 'unreadable', ownerUserId: ownerForResult, candidateId, reason };
    }
  }
  /**
   * Verify the actual committed bytes before minting a process-local opaque token.
   * The marker binds a prepared queue intent to THIS immutable snapshot. It is not
   * a claim that an arbitrary caller-supplied hash validates a business mutation.
   * Only the live committed lineage is eligible; superseded/inspect-only evidence
   * must stay inspectable and cannot silently release old work after a restart.
   *
   * Cross-DB boundary: the token proves a historical commit, NOT that the snapshot
   * is still current when another database later seals a queue record. The queue
   * must recheck its exact immutable journal inside its own transaction.
   */
  async issueLocalMutationProof(binding: QueueBackupLocalMutationSealBinding): Promise<QueueBackupLocalMutationProofToken> {
    this.assertOpen();
    const bound = this.validateLocalMutationProofBinding(binding);
    let committedDigest: string | null = null;
    await this.txn('readonly', async store => {
      const current = await this.readCommittedInStore(store, bound.ownerUserId);
      if (!current || current.candidateId !== bound.candidateId || current.ordinal !== bound.ordinal) {
        throw new SnapshotAuthorityError('restore-stale', 'Mutation proof requires the exact current committed snapshot');
      }
      committedDigest = current.wholeDigest;
      const candidateId = candidateKey(bound.ownerUserId, bound.candidateId);
      const candidate = await materializeCandidate(store, await requestResult(store.get(candidateId)), bound.ownerUserId, bound.candidateId);
      if (candidate.origin !== 'reservation') throw corrupt(candidateId, 'Inspect-only evidence cannot authorize a mutation');
      const receiptId = `${receiptPrefix(bound.ownerUserId)}${bound.ordinal}`;
      const receipt = readReceipt(await requestResult(store.get(receiptId)), bound.ownerUserId);
      if (receipt.savedAt !== current.savedAt || receipt.candidateId !== bound.candidateId || receipt.ordinal !== bound.ordinal || receipt.snapshotRecordId !== snapshotKey(bound.ownerUserId)) {
        throw corrupt(receiptId, 'Mutation receipt does not match the exact snapshot lineage');
      }
      const journalId = journalKey(bound.ownerUserId, bound.ordinal, 'committed');
      const journal = readJournal(await requestResult(store.get(journalId)), bound.ownerUserId);
      if (journal.id !== journalId || journal.ordinal !== bound.ordinal || journal.candidateId !== bound.candidateId || journal.outcome !== 'committed' || journal.receiptId !== receiptId) {
        throw corrupt(journalId, 'Mutation commit journal does not match the exact receipt');
      }
      const envelope = JSON.parse(current.payload) as Record<string, unknown>;
      const marker = envelope['localMutationIntent'];
      if (!marker || typeof marker !== 'object' || Array.isArray(marker)
        || (marker as Record<string, unknown>)['schemaVersion'] !== 1
        || (marker as Record<string, unknown>)['intentIdentity'] !== bound.intentIdentity
        || (marker as Record<string, unknown>)['payloadBinding'] !== bound.payloadBinding) {
        throw new SnapshotAuthorityError('rebinding', 'Committed snapshot does not bind this prepared mutation intent');
      }
    });
    if (committedDigest !== null) {
      const current = await this.readCommittedCurrent(bound.ownerUserId);
      if (!current || current.candidateId !== bound.candidateId || current.ordinal !== bound.ordinal) throw corrupt(currentKey(bound.ownerUserId), 'Mutation proof current changed before issuance');
    }
    this.assertOpen();
    const token: QueueBackupLocalMutationProofToken = Object.freeze(Object.create(null) as object);
    this.#localMutationProofs.set(token, Object.freeze(bound));
    issuedLocalMutationProofs.set(token, this.verifyLocalMutationProof);
    return token;
  }

  /** Synchronous, transaction-safe verification. JSON copies/foreign instances are not proofs. */
  readonly verifyLocalMutationProof: QueueBackupLocalMutationProofVerifier = (binding, token) => {
    if (this.closed || !token || typeof token !== 'object') return { status: 'rejected', reason: 'closed-or-unrecognized-proof' };
    const original = this.#localMutationProofs.get(token);
    if (!original) return { status: 'rejected', reason: 'unrecognized-proof' };
    try {
      const bound = this.validateLocalMutationProofBinding(binding);
      for (const key of ['ownerUserId', 'candidateId', 'ordinal', 'intentIdentity', 'payloadBinding'] as const) {
        if (original[key] !== bound[key]) return { status: 'rejected', reason: 'proof-binding-mismatch' };
      }
      return { status: 'verified' };
    } catch { return { status: 'rejected', reason: 'invalid-proof-binding' }; }
  };

  private validateLocalMutationProofBinding(binding: QueueBackupLocalMutationSealBinding): QueueBackupLocalMutationSealBinding {
    const owner = this.assertOwnerScope(binding?.ownerUserId);
    if (!binding || !isUuid(binding.candidateId) || !isOrdinal(binding.ordinal) || binding.ordinal <= 0
      || typeof binding.intentIdentity !== 'string' || !binding.intentIdentity.trim()
      || typeof binding.payloadBinding !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(binding.payloadBinding)) {
      throw invalid('Mutation proof requires an exact candidate, positive ordinal, intent identity and SHA-256 binding');
    }
    // Copy before the first await; mutable request objects never become authority.
    return { ownerUserId: owner, candidateId: binding.candidateId, ordinal: binding.ordinal,
      intentIdentity: binding.intentIdentity, payloadBinding: binding.payloadBinding };
  }

  /**
   * Controlled clear: in ONE readwrite txn, verify the live lineage, then atomically commit a
   * caller-supplied empty payload as a NEW ordinal (candidate + receipt + journal + snapshot +
   * current), preserving every previous candidate/receipt/journal for export. The synchronous
   * mirror callback runs inside this txn, so a save committing later publishes its own mirror
   * afterwards and can never be deleted by this clear. A corrupt lineage or a mismatched
   * caller-captured generation writes nothing.
   */
  async clearCommittedCurrent(request: SnapshotClearCurrentRequest): Promise<SnapshotClearCurrentResult> {
    const owner = this.assertOwnerScope(request?.ownerUserId);
    if (!isUuid(request.clearId)) throw invalid('Clear ID must be a client-generated UUID');
    if (typeof request.payload !== 'string') throw invalid('Clear payload must be a raw string');
    if (typeof request.savedAt !== 'string' || !Number.isFinite(Date.parse(request.savedAt))) throw invalid('Clear savedAt must be a parseable timestamp');
    assertPayloadBinding(request.payload, owner, request.savedAt, request.clearId);
    const clearedProjects = (JSON.parse(request.payload) as { projects: unknown }).projects;
    if (!Array.isArray(clearedProjects)) throw invalid('Clear payload must contain projects');
    if (clearedProjects.length !== 0) throw invalid('Clear payload must contain no projects');
    // Absence proof (null) or an exact captured generation (array). Required: never "clear live".
    const expected = request.expectCurrent === null
      ? null
      : validateAcceptedLineage(request.expectCurrent, false);
    if (expected !== null) {
      const preflight = await this.readCommittedCurrent(owner);
      if (preflight === null || !expected.some(entry => entry.candidateId === preflight.candidateId && entry.ordinal === preflight.ordinal)) {
        throw new SnapshotAuthorityError('restore-stale', 'Clear preflight current is not the expected generation', { key: currentKey(owner) });
      }
    }
    const legacyIds = (request.legacyRecordIdsToDelete ?? []).filter(id => typeof id === 'string' && id.length > 0);
    const encoded = await encodeSnapshotChunkPayload(request.payload);
    return this.txn('readwrite', async store => {
      const live = await this.readCommittedInStore(store, owner);
      if (live === null) {
        // Absence is proven INSIDE this transaction, so the legacy raw delete below cannot race a
        // save that commits after a separate absence check.
        if (expected !== null) throw new SnapshotAuthorityError('restore-stale', 'Clear expected a current that does not exist', { key: currentKey(owner) });
        const deleted = [...new Set([snapshotKey(owner), ...legacyIds])];
        for (const id of deleted) await requestResult(store.delete(id));
        const mirrorPublished = request.publishAbsentSync === undefined ? true : request.publishAbsentSync() === true;
        return { status: 'nothing-to-clear' as const, ownerUserId: owner, candidateId: request.clearId, ordinal: 0, previousCandidateId: null, previousOrdinal: null, legacyRecordsDeleted: deleted, mirrorPublished };
      }
      if (expected === null) throw new SnapshotAuthorityError('restore-stale', 'Clear expected absence but a current exists', { key: currentKey(owner) });
      if (!expected.some(e => e.candidateId === live.candidateId && e.ordinal === live.ordinal)) {
        throw new SnapshotAuthorityError('restore-stale', 'Live current is not the expected clear generation', { key: currentKey(owner) });
      }
      const existingRaw = await requestResult(store.get(candidateKey(owner, request.clearId)));
      if (existingRaw !== undefined) {
        const existing = await materializeCandidate(store, existingRaw, owner, request.clearId);
        if (!sameBinding(existing, request)) throw new SnapshotAuthorityError('rebinding', 'Clear ID was reused with different bytes', { candidateId: request.clearId, key: existing.id });
        // This exact clear already ran. Never clear a later save again.
        const mirrorPublished = request.publishSync === undefined ? true : request.publishSync(request.payload) === true;
        return { status: 'already-cleared' as const, ownerUserId: owner, candidateId: request.clearId, ordinal: existing.ordinal, previousCandidateId: null, previousOrdinal: null, legacyRecordsDeleted: [], mirrorPublished };
      }
      const counterRaw = await requestResult(store.get(counterKey(owner)));
      const ordinal = counterRaw === undefined ? 1 : readCounter(counterRaw, owner).nextOrdinal;
      if (!isOrdinal(ordinal) || ordinal >= Number.MAX_SAFE_INTEGER) throw new SnapshotAuthorityError('ordinal-overflow', 'Per-owner snapshot ordinal exhausted');
      const row = await writeEncodedCandidate(store, {
        id: candidateKey(owner, request.clearId), kind: 'candidate', schemaVersion: 1, ownerUserId: owner,
        candidateId: request.clearId, savedAt: request.savedAt, ordinal, origin: 'restore-inspect',
      }, encoded);
      const receiptId = receiptPrefix(owner) + ordinal;
      const snapshotRecordId = snapshotKey(owner);
      await requestResult(store.put({ id: counterKey(owner), kind: 'counter', schemaVersion: 1, ownerUserId: owner, nextOrdinal: ordinal + 1 } satisfies CounterRow));
      await requestResult(store.put(snapshotRow(owner, row)));
      await requestResult(store.put({ id: receiptId, kind: 'receipt', schemaVersion: 1, ownerUserId: owner, ordinal, candidateId: request.clearId, savedAt: request.savedAt, payloadLength: request.payload.length, snapshotRecordId } satisfies ReceiptRow));
      await this.journal(store, owner, row, 'committed', receiptId);
      await requestResult(store.put({ id: currentKey(owner), kind: 'current', schemaVersion: 1, ownerUserId: owner, ordinal, candidateId: request.clearId, savedAt: request.savedAt, snapshotRecordId, receiptId } satisfies CurrentRow));
      // Legacy mirror rows are not authority-owned; delete them in THIS transaction so no later
      // raw write can race the committed clear.
      for (const id of new Set(legacyIds)) await requestResult(store.delete(id));
      const mirrorPublished = request.publishSync === undefined ? true : request.publishSync(request.payload) === true;
      return { status: 'cleared' as const, ownerUserId: owner, candidateId: request.clearId, ordinal, previousCandidateId: live.candidateId, previousOrdinal: live.ordinal, legacyRecordsDeleted: [], mirrorPublished };
    });
  }

  /**
   * Controlled absence mirror: inside one readwrite txn, prove there is no current and then run the
   * synchronous mirror removal. If a save commits first, returns skipped-newer-current and the
   * caller's mirror is NOT touched.
   */
  async mirrorAbsence(
    ownerUserId: string,
    publishAbsentSync: () => boolean,
  ): Promise<{ status: 'absence-mirrored' | 'skipped-newer-current'; ownerUserId: string }> {
    const owner = this.assertOwnerScope(ownerUserId);
    if (typeof publishAbsentSync !== 'function') throw invalid('mirrorAbsence requires a synchronous callback');
    return this.txn('readwrite', async store => {
      const currentRaw = await requestResult(store.get(currentKey(owner)));
      if (currentRaw !== undefined) {
        return { status: 'skipped-newer-current' as const, ownerUserId: owner };
      }
      publishAbsentSync();
      return { status: 'absence-mirrored' as const, ownerUserId: owner };
    });
  }

  private async readVerifiedCandidate(owner: string, candidateId: string): Promise<CandidateRow> {
    const candidate = await this.txn('readonly', async store => {
      const raw = await requestResult(store.get(candidateKey(owner, candidateId)));
      if (raw === undefined) throw invalid('Candidate is not reserved for this owner', candidateId);
      return materializeCandidate(store, raw, owner, candidateId);
    });
    await verifyCandidateWholeDigest(candidate);
    return candidate;
  }

  /** Full current -> receipt -> candidate -> snapshot verification, usable inside a live txn. */
  private async readCommittedInStore(store: IDBObjectStore, owner: string): Promise<(SnapshotCommittedCurrent & { wholeDigest: string | null }) | null> {
    const currentRaw = await requestResult(store.get(currentKey(owner)));
    if (currentRaw === undefined) return null;
    const current = readCurrent(currentRaw, owner);
    if (current.ordinal <= 0 || current.snapshotRecordId !== snapshotKey(owner)
      || current.receiptId !== `${receiptPrefix(owner)}${current.ordinal}`) {
      throw corrupt(currentKey(owner), 'Committed pointer uses a noncanonical receipt/snapshot lineage');
    }
    const receiptRaw = await requestResult(store.get(current.receiptId));
    if (receiptRaw === undefined) throw corrupt(current.receiptId, 'Committed receipt row is missing');
    const receipt = readReceipt(receiptRaw, owner);
    if (receipt.ordinal !== current.ordinal || receipt.candidateId !== current.candidateId || receipt.snapshotRecordId !== current.snapshotRecordId) throw corrupt(current.receiptId, 'Committed receipt does not match the current pointer');
    const candidateRaw = await requestResult(store.get(candidateKey(owner, current.candidateId)));
    if (candidateRaw === undefined) throw corrupt(candidateKey(owner, current.candidateId), 'Committed candidate row is missing');
    const candidate = await materializeCandidate(store, candidateRaw, owner, current.candidateId);
    if (candidate.ordinal !== current.ordinal || candidate.savedAt !== current.savedAt || candidate.payload.length !== receipt.payloadLength) throw corrupt(candidateKey(owner, current.candidateId), 'Committed candidate does not match the current lineage');
    const snapshotRaw = await requestResult(store.get(current.snapshotRecordId));
    const snapshot = readSnapshot(snapshotRaw, owner);
    assertSnapshotMatchesCandidate(snapshot, candidate, current.snapshotRecordId);
    return { ownerUserId: owner, candidateId: current.candidateId, ordinal: current.ordinal, savedAt: current.savedAt, payload: candidate.payload, wholeDigest: snapshot!.wholeDigest };
  }

  /**
   * Controlled restore CAS: re-commit a caller-supplied immutable payload as a NEW durable current
   * ONLY when the live current exactly matches a caller-captured (candidateId, ordinal) lineage, or
   * the caller proved a null/absent current. A newer/unrelated commit fails (restore-stale) with no
   * mutation. Identity is enforced first: an existing candidate row is never rebound; same ID with
   * different bytes rejects the entire restore (original evidence retained), and same ID with the
   * exact same binding returns idempotently WITHOUT a new ordinal/history row.
   */
  async restoreCommittedCurrent(
    request: SnapshotRestoreCurrentRequest,
  ): Promise<SnapshotRestoreCurrentResult> {
    const owner = this.assertOwnerScope(request?.ownerUserId);
    if (typeof request.payload !== 'string') throw invalid('Restore payload must be a raw string');
    if (!isUuid(request.candidateId)) throw invalid('Restore candidate ID must be a client-generated UUID');
    if (typeof request.savedAt !== 'string' || !Number.isFinite(Date.parse(request.savedAt))) throw invalid('Restore savedAt must be a parseable timestamp');
    assertPayloadBinding(request.payload, owner, request.savedAt, request.candidateId);
    const accepted = validateAcceptedLineage(request.acceptCurrent, request.allowAbsent);
    const encoded = await encodeSnapshotChunkPayload(request.payload);
    return this.txn('readwrite', async store => {
      const existingRaw = await requestResult(store.get(candidateKey(owner, request.candidateId)));
      if (existingRaw !== undefined) {
        const existing = await materializeCandidate(store, existingRaw, owner, request.candidateId);
        if (!sameBinding(existing, request)) throw new SnapshotAuthorityError('rebinding', 'Restore candidate ID was reused with different immutable bytes', { candidateId: request.candidateId, key: existing.id });
        const currentRawIdem = await requestResult(store.get(currentKey(owner)));
        const currentIdem = currentRawIdem === undefined ? null : readCurrent(currentRawIdem, owner);
        if (currentIdem !== null && currentIdem.candidateId === request.candidateId && currentIdem.ordinal === existing.ordinal) {
          // Retry of our OWN restore: re-verify the full receipt/snapshot/pointer lineage (same
          // checks as commit ACK) before reporting success; lost receipt or replaced bytes fail.
          await this.ackCommitted(store, owner, existing, currentIdem);
          return { status: 'already-restored' as const, ownerUserId: owner, candidateId: request.candidateId, ordinal: currentIdem.ordinal, previousCandidateId: null };
        }
        throw new SnapshotAuthorityError('restore-conflict', 'Restore candidate ID already exists in a different lineage', { candidateId: request.candidateId });
      }
      const currentRaw = await requestResult(store.get(currentKey(owner)));
      const current = currentRaw === undefined ? null : readCurrent(currentRaw, owner);
      const matches = current === null
        ? accepted === null
        : accepted !== null && accepted.some(a => a.candidateId === current.candidateId && a.ordinal === current.ordinal);
      if (!matches) throw new SnapshotAuthorityError('restore-stale', 'Live current is not the expected restore lineage', { candidateId: request.candidateId, key: currentKey(owner) });
      const counterRaw = await requestResult(store.get(counterKey(owner)));
      const ordinal = counterRaw === undefined ? 1 : readCounter(counterRaw, owner).nextOrdinal;
      if (!isOrdinal(ordinal) || ordinal >= Number.MAX_SAFE_INTEGER) throw new SnapshotAuthorityError('ordinal-overflow', 'Per-owner snapshot ordinal exhausted');
      const row = await writeEncodedCandidate(store, {
        id: candidateKey(owner, request.candidateId), kind: 'candidate', schemaVersion: 1, ownerUserId: owner,
        candidateId: request.candidateId, savedAt: request.savedAt, ordinal, origin: 'restore-inspect',
      }, encoded);
      const receiptId = receiptPrefix(owner) + ordinal;
      const snapshotRecordId = snapshotKey(owner);
      await requestResult(store.put({ id: counterKey(owner), kind: 'counter', schemaVersion: 1, ownerUserId: owner, nextOrdinal: ordinal + 1 } satisfies CounterRow));
      await requestResult(store.put(snapshotRow(owner, row)));
      await requestResult(store.put({ id: receiptId, kind: 'receipt', schemaVersion: 1, ownerUserId: owner, ordinal, candidateId: request.candidateId, savedAt: request.savedAt, payloadLength: request.payload.length, snapshotRecordId } satisfies ReceiptRow));
      await this.journal(store, owner, row, 'committed', receiptId);
      await requestResult(store.put({ id: currentKey(owner), kind: 'current', schemaVersion: 1, ownerUserId: owner, ordinal, candidateId: request.candidateId, savedAt: request.savedAt, snapshotRecordId, receiptId } satisfies CurrentRow));
      return { status: 'restored' as const, ownerUserId: owner, candidateId: request.candidateId, ordinal, previousCandidateId: current?.candidateId ?? null };
    });
  }
  /**
   * Mirror the committed candidate to localStorage only after durable commit,
   * inside a SECOND readwrite transaction that rechecks
   * current -> receipt -> candidate -> snapshot bytes. `publishSync` runs
   * synchronously in the final get success handler (no await) while the
   * transaction still owns storage order. A newer current skips the mirror.
   * Aborted/missing lineage fails closed.
   */
  async mirrorCurrent(
    target: SnapshotCommitTarget,
    publishSync: (payload: string) => boolean,
  ): Promise<SnapshotMirrorResult> {
    const owner = this.assertOwnerScope(target?.ownerUserId);
    if (!isUuid(target.candidateId)) throw invalid('Candidate ID must be a client-generated UUID');
    if (typeof publishSync !== 'function') throw invalid('mirrorCurrent requires a synchronous publish callback');
    const verified = await this.readCommittedCurrent(owner);
    const expectedPayload = verified?.candidateId === target.candidateId ? verified.payload : null;
    return this.mirrorTxn(owner, target.candidateId, publishSync, expectedPayload);
  }

  private async mirrorTxn(owner: string, candidateId: string, publishSync: (payload: string) => boolean, expectedPayload: string | null): Promise<SnapshotMirrorResult> {
    this.assertOpen();
    const db = await this.openDb(); this.openDbs.add(db);
    try {
      this.assertOpen();
      let tx: IDBTransaction;
      try { tx = db.transaction(STORE_NAME, 'readwrite'); } catch (error) { throw storageFailure(error); }
      return await new Promise<SnapshotMirrorResult>((resolve, reject) => {
        let result: SnapshotMirrorResult | null = null;
        let failed = false;
        const fail = (error: unknown): void => {
          if (failed) return;
          failed = true;
          try { tx.abort(); } catch { /* already aborting */ }
          reject(storageFailure(error));
        };
        tx.oncomplete = () => { if (result !== null) resolve(result); else if (!failed) reject(corrupt(currentKey(owner), 'Mirror transaction completed without evidence')); };
        tx.onabort = () => { if (!failed) reject(storageFailure(tx.error ?? new Error('Mirror transaction aborted'))); };
        tx.onerror = () => { if (!failed) reject(storageFailure(tx.error ?? new Error('Mirror transaction failed'))); };
        const store = tx.objectStore(STORE_NAME);
        void (async () => {
          try {
            const candidateRaw = await requestResult(store.get(candidateKey(owner, candidateId)));
            if (candidateRaw === undefined) throw invalid('Candidate is not reserved for this owner', candidateId);
            const candidate = await materializeCandidate(store, candidateRaw, owner, candidateId);
            if (expectedPayload !== null && candidate.payload !== expectedPayload) throw corrupt(candidate.id, 'Candidate bytes changed after SHA verification');
            if (candidate.origin !== 'reservation' && candidate.origin !== 'restore-inspect') throw invalid('Uncommitted evidence cannot be mirrored', candidateId);

            const currentRaw = await requestResult(store.get(currentKey(owner)));
            if (currentRaw === undefined) throw corrupt(currentKey(owner), 'No committed snapshot current pointer');
            const current = readCurrent(currentRaw, owner);
            if (current.candidateId !== candidateId) {
              if (current.ordinal > candidate.ordinal) {
                result = { status: 'skipped-newer-current', ownerUserId: owner, candidateId, currentCandidateId: current.candidateId, currentOrdinal: current.ordinal };
                return;
              }
              throw corrupt(currentKey(owner), 'Current pointer does not identify the mirrored candidate');
            }

            const receiptRaw = await requestResult(store.get(current.receiptId));
            if (receiptRaw === undefined) throw corrupt(current.receiptId, 'Committed receipt row is missing');
            const receipt = readReceipt(receiptRaw, owner);
            if (receipt.ordinal !== candidate.ordinal || receipt.candidateId !== candidate.candidateId || receipt.snapshotRecordId !== current.snapshotRecordId || receipt.payloadLength !== candidate.payload.length) throw corrupt(current.receiptId, 'Committed receipt does not match the mirrored candidate');

            const snapshot = readSnapshot(await requestResult(store.get(current.snapshotRecordId)), owner);
            assertSnapshotMatchesCandidate(snapshot, candidate, current.snapshotRecordId);
            // Synchronous LS write while this readwrite transaction still owns storage order.
            const published = publishSync(candidate.payload) === true;
            result = published
              ? { status: 'mirrored', ownerUserId: owner, candidateId }
              : { status: 'mirror-unavailable', ownerUserId: owner, candidateId };
          } catch (error) { fail(error); }
        })();
      });
    } finally {
      this.openDbs.delete(db);
      try { db.close(); } catch { /* live tx already settled */ }
    }
  }

  /** Deterministic owner-scoped raw export. */
  async exportOwner(ownerUserId: string): Promise<SnapshotOwnerExport> {
    const owner = this.assertOwnerScope(ownerUserId);
    const exported = await this.txn('readonly', async store => {
      const [counterRaw, currentRaw, snapshotRaw, candidateRaws, chunkRaws, receiptRaws, journalRaws] = await Promise.all([
        requestResult(store.get(counterKey(owner))), requestResult(store.get(currentKey(owner))), requestResult(store.get(snapshotKey(owner))),
        requestResult(store.getAll(this.range(candidatePrefix(owner)))), requestResult(store.getAll(this.range(chunkPrefix(owner)))),
        requestResult(store.getAll(this.range(receiptPrefix(owner)))), requestResult(store.getAll(this.range(journalPrefix(owner)))),
      ]);
      const unreadable: { key: string; raw: unknown }[] = [];
      const chunkByKey = new Map<string, unknown>();
      for (const raw of chunkRaws) chunkByKey.set(keyOf(raw), raw);
      const candidateRows = collect(candidateRaws, unreadable, raw => materializeCandidateFromRows(raw, owner, candidateIdOf(raw, owner), chunkByKey));
      const receipts = collect(receiptRaws, unreadable, raw => receiptOf(readReceipt(raw, owner)));
      const journal = collect(journalRaws, unreadable, raw => journalOf(readJournal(raw, owner)));
      receipts.sort((a, b) => a.ordinal - b.ordinal); journal.sort((a, b) => a.ordinal - b.ordinal || a.outcome.localeCompare(b.outcome));
      const counter = counterRaw === undefined ? null : readCounter(counterRaw, owner); const current = currentRaw === undefined ? null : readCurrent(currentRaw, owner);
      return {
        schemaVersion: 1 as const, ownerUserId: owner, counter: counter && { nextOrdinal: counter.nextOrdinal }, current: current && pointerOf(current),
        snapshot: readSnapshot(snapshotRaw, owner), candidateRows, receipts, journal, unreadable,
      };
    });
    for (const row of exported.candidateRows) await verifyCandidateWholeDigest(row);
    const candidates = exported.candidateRows.map(evidenceOf)
      .sort((a, b) => a.ordinal - b.ordinal || a.candidateId.localeCompare(b.candidateId));
    return {
      schemaVersion: 1, ownerUserId: exported.ownerUserId, counter: exported.counter, current: exported.current,
      snapshot: exported.snapshot, candidates, receipts: exported.receipts, journal: exported.journal,
      unreadable: exported.unreadable.sort((a, b) => a.key.localeCompare(b.key)),
    };
  }

  /** Inspect-only import; never replays or advances authority. */
  async restoreInspectOnly(bundle: SnapshotRestoreBundle): Promise<SnapshotRestoreResult> {
    if (!bundle || typeof bundle !== 'object') throw invalid('Restore bundle must be an object');
    const owner = this.assertOwnerScope(bundle.ownerUserId);
    const incoming = validateRestoreUnion(bundle.candidates, owner);
    const encoded = new Map<string, EncodedSnapshotPayload>();
    for (const record of incoming.values()) encoded.set(record.candidateId, await encodeSnapshotChunkPayload(record.payload));
    return this.txn('readwrite', async store => {
      const retained: string[] = []; const toWrite: CandidateMetadata[] = [];
      for (const record of incoming.values()) {
        const existingRaw = await requestResult(store.get(candidateKey(owner, record.candidateId)));
        if (existingRaw === undefined) toWrite.push(restoreMetadata(record, owner));
        else {
          const prior = await materializeCandidate(store, existingRaw, owner, record.candidateId);
          if (sameBinding(prior, record)) retained.push(record.candidateId);
          else throw new SnapshotAuthorityError('restore-conflict', 'Same candidate ID carries different bytes', { candidateId: record.candidateId });
        }
      }
      toWrite.sort((a, b) => a.candidateId.localeCompare(b.candidateId));
      for (const row of toWrite) await writeEncodedCandidate(store, row, encoded.get(row.candidateId)!);
      return { ownerUserId: owner, imported: toWrite.map(row => row.candidateId), retained: retained.sort() };
    });
  }

  private async ackCommitted(store: IDBObjectStore, owner: string, candidate: CandidateRow, current: CurrentRow): Promise<SnapshotCommitSuccess> {
    if (current.candidateId !== candidate.candidateId) throw corrupt(currentKey(owner), 'Current pointer reuses a committed ordinal');
    const live = readSnapshot(await requestResult(store.get(current.snapshotRecordId)), owner);
    assertSnapshotMatchesCandidate(live, candidate, current.snapshotRecordId);
    const receiptRaw = await requestResult(store.get(current.receiptId));
    if (receiptRaw === undefined) throw corrupt(current.receiptId, 'Committed receipt row is missing');
    const receipt = readReceipt(receiptRaw, owner);
    if (receipt.ordinal !== candidate.ordinal || receipt.candidateId !== candidate.candidateId || receipt.snapshotRecordId !== current.snapshotRecordId) throw corrupt(current.receiptId, 'Committed receipt does not match the current pointer');
    return { status: 'already-committed', ownerUserId: owner, candidateId: candidate.candidateId, ordinal: candidate.ordinal, snapshotRecordId: current.snapshotRecordId, receiptId: current.receiptId };
  }

  private assertOwnerScope(ownerUserId: unknown): string {
    assertOwner(ownerUserId);
    if (this.expectedOwner !== null && ownerUserId !== this.expectedOwner) throw new SnapshotAuthorityError('foreign-owner', 'Snapshot owner does not match the authority scope');
    return ownerUserId;
  }

  private range(prefix: string): IDBKeyRange {
    const keyRange = globalThis.IDBKeyRange;
    if (typeof keyRange?.bound !== 'function') throw new SnapshotAuthorityError('schema-unavailable', 'IDBKeyRange is unavailable');
    return keyRange.bound(prefix, `${prefix}\uffff`);
  }

  private async journal(store: IDBObjectStore, owner: string, candidate: CandidateRow, outcome: 'committed' | 'stale', receiptId: string | null): Promise<void> {
    await requestResult(store.put({ id: journalKey(owner, candidate.ordinal, outcome), kind: 'journal', schemaVersion: 1, ownerUserId: owner, ordinal: candidate.ordinal, candidateId: candidate.candidateId, outcome, receiptId } satisfies JournalRow));
  }
  private async txn<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => Promise<T>): Promise<T> {
    this.assertOpen();
    const db = await this.openDb(); this.openDbs.add(db);
    try {
      this.assertOpen();
      let tx: IDBTransaction;
      try { tx = db.transaction(STORE_NAME, mode); } catch (error) { throw storageFailure(error); }
      const completion = transactionDone(tx);
      let result: T;
      try { result = await work(tx.objectStore(STORE_NAME)); }
      catch (error) { try { tx.abort(); } catch { /* already aborting/finished */ } await completion.catch(() => undefined); throw storageFailure(error); }
      try { await completion; } catch (error) { throw storageFailure(error); }
      return result;
    } finally {
      this.openDbs.delete(db);
      try { db.close(); } catch { /* live tx already settled */ }
    }
  }

  private assertOpen(): void { if (this.closed) throw new SnapshotAuthorityError('closed', 'Snapshot authority is closed'); }

  private openDb(): Promise<IDBDatabase> {
    const factory = this.factory;
    if (factory === null) return Promise.reject(new SnapshotAuthorityError('schema-unavailable', 'IndexedDB is unavailable'));
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (error: unknown): void => { if (settled) return; settled = true; if (timer !== null) clearTimeout(timer); reject(storageFailure(error)); };
      timer = setTimeout(() => finish(new SnapshotAuthorityError('schema-unavailable', 'IndexedDB open timed out')), OPEN_TIMEOUT_MS);
      let request: IDBOpenDBRequest;
      try { request = factory.open(this.dbName); } catch (error) { finish(error); return; }
      request.onupgradeneeded = () => { const db = request.result; if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'id' }); };
      request.onsuccess = () => {
        if (settled) { try { request.result.close(); } catch { /* closed */ } return; }
        settled = true; if (timer !== null) clearTimeout(timer);
        try {
          const db = request.result;
          if (!db.objectStoreNames || typeof db.objectStoreNames.contains !== 'function' || !db.objectStoreNames.contains(STORE_NAME)) {
            try { db.close(); } catch { /* not a live connection */ }
            reject(new SnapshotAuthorityError('schema-unavailable', 'Offline snapshot store is missing'));
            return;
          }
          resolve(db);
        } catch (error) {
          finish(error);
        }
      };
      request.onerror = () => finish(request.error ?? new Error('IndexedDB open failed'));
      request.onblocked = () => finish(new SnapshotAuthorityError('schema-unavailable', 'IndexedDB open blocked'));
    });
  }
}

function validateCandidate(candidate: SnapshotCandidate, owner: string, max: number): SnapshotCandidate {
  if (!candidate || typeof candidate !== 'object') throw invalid('Candidate must be an object');
  if (!isUuid(candidate.id)) throw invalid('Candidate ID must be a client-generated UUID');
  if (candidate.ownerUserId !== owner) throw new SnapshotAuthorityError('foreign-owner', 'Candidate owner does not match the target owner', { candidateId: candidate.id });
  if (typeof candidate.savedAt !== 'string' || !Number.isFinite(Date.parse(candidate.savedAt))) throw invalid('Candidate savedAt must be a parseable timestamp', candidate.id);
  if (typeof candidate.payload !== 'string') throw invalid('Candidate payload must be raw string bytes', candidate.id);
  if (candidate.payload.length * 2 > max) throw new SnapshotAuthorityError('payload-overflow', 'Candidate payload exceeds the durable authority limit', { candidateId: candidate.id });
  assertPayloadBinding(candidate.payload, owner, candidate.savedAt, candidate.id);
  return { id: candidate.id, ownerUserId: owner, savedAt: candidate.savedAt, payload: candidate.payload };
}

function validateRestoreUnion(records: readonly SnapshotEvidenceRecord[], owner: string): Map<string, SnapshotEvidenceRecord> {
  if (!Array.isArray(records)) throw invalid('Restore evidence must be an array');
  const union = new Map<string, SnapshotEvidenceRecord>();
  for (const record of records) {
    if (!record || typeof record !== 'object') throw invalid('Restore evidence row must be an object');
    if (!isUuid(record.candidateId)) throw invalid('Restore evidence candidate ID must be a client UUID');
    if (record.ownerUserId !== owner) throw new SnapshotAuthorityError('foreign-owner', 'Restore evidence owner mismatch', { candidateId: record.candidateId });
    if (typeof record.savedAt !== 'string' || !Number.isFinite(Date.parse(record.savedAt)) || typeof record.payload !== 'string' || !isOrdinal(record.ordinal)) throw invalid('Restore evidence row is malformed', record.candidateId);
    const prior = union.get(record.candidateId);
    if (prior === undefined) union.set(record.candidateId, { ...record, ownerUserId: owner, origin: 'restore-inspect' });
    else if (!sameBinding(prior, record)) throw new SnapshotAuthorityError('restore-conflict', 'Same candidate ID carries different bytes', { candidateId: record.candidateId });
  }
  return union;
}

function readBase(value: unknown, key: string, kind: string, owner: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw corrupt(key, 'Metadata row is not an object');
  const row = value as Record<string, unknown>;
  if (row['id'] !== key || row['kind'] !== kind || row['schemaVersion'] !== 1 || row['ownerUserId'] !== owner) throw corrupt(key, 'Metadata row identity mismatch');
  return row;
}

function readCandidateStorage(value: unknown, owner: string, id: string): CandidateStorageRow {
  const key = candidateKey(owner, id);
  const row = readBase(value, key, 'candidate', owner);
  if (row['candidateId'] !== id || !isUuid(id) || typeof row['savedAt'] !== 'string' || !Number.isFinite(Date.parse(row['savedAt'])) || !isOrdinal(row['ordinal']) || (row['origin'] !== 'reservation' && row['origin'] !== 'restore-inspect')) throw corrupt(key, 'Candidate row is malformed');
  const hasPayload = typeof row['payload'] === 'string';
  const hasRef = row['payloadRef'] !== undefined;
  if (hasPayload === hasRef) throw corrupt(key, 'Candidate row must contain exactly one payload representation');
  if (hasRef) {
    try { assertSnapshotChunkManifest(row['payloadRef']); }
    catch (error) { throw corrupt(key, error instanceof Error ? error.message : 'Snapshot chunk manifest is malformed'); }
  }
  return {
    id: key, kind: 'candidate', schemaVersion: 1, ownerUserId: owner, candidateId: id, savedAt: row['savedAt'],
    ordinal: row['ordinal'], origin: row['origin'], payload: hasPayload ? row['payload'] as string : null,
    payloadRef: hasRef ? row['payloadRef'] as SnapshotChunkManifest : null,
  };
}

function materializeCandidateFromRows(value: unknown, owner: string, id: string, chunkByKey: ReadonlyMap<string, unknown>): CandidateRow {
  const stored = readCandidateStorage(value, owner, id);
  if (stored.payload !== null) return { ...stored, payload: stored.payload };
  const manifest = stored.payloadRef!;
  const chunks = chunksForManifest(manifest, chunkByKey, owner, stored.id);
  let payload: string;
  try { payload = decodeSnapshotChunkPayload(manifest, chunks); }
  catch (error) { throw corrupt(stored.id, error instanceof Error ? error.message : 'Snapshot chunk payload is incomplete'); }
  return { ...stored, payload };
}

async function materializeCandidate(store: IDBObjectStore, value: unknown, owner: string, id: string): Promise<CandidateRow> {
  const stored = readCandidateStorage(value, owner, id);
  if (stored.payload !== null) return { ...stored, payload: stored.payload };
  const chunks = await readChunksForManifest(store, stored.payloadRef!, owner);
  let payload: string;
  try { payload = decodeSnapshotChunkPayload(stored.payloadRef!, chunks); }
  catch (error) { throw corrupt(stored.id, error instanceof Error ? error.message : 'Snapshot chunk payload is incomplete'); }
  return { ...stored, payload };
}
async function verifyCandidateWholeDigest(candidate: CandidateRow): Promise<void> {
  if (candidate.payloadRef === null) return;
  try { await assertSnapshotWholeDigest(candidate.payload, candidate.payloadRef.wholeDigest); }
  catch (error) { throw corrupt(candidate.id, error instanceof Error ? error.message : 'Snapshot whole digest mismatch'); }
}

function readChunk(value: unknown, owner: string, key: string): ChunkRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw corrupt(key, 'Snapshot chunk row is missing or malformed');
  const row = readBase(value, key, 'chunk', owner);
  const prefix = chunkPrefix(owner);
  const digest = key.startsWith(prefix) ? key.slice(prefix.length) : '';
  if (!digest || row['digest'] !== digest || !isOrdinal(row['length']) || typeof row['data'] !== 'string' || row['data'].length !== row['length']) throw corrupt(key, 'Snapshot chunk row is malformed');
  return { id: key, kind: 'chunk', schemaVersion: 1, ownerUserId: owner, digest, length: row['length'], data: row['data'] };
}

async function readChunksForManifest(store: IDBObjectStore, manifest: SnapshotChunkManifest, owner: string): Promise<SnapshotChunkRecord[]> {
  const keys = [...new Set(manifest.chunks.map(ref => chunkKey(owner, ref.digest)))];
  const raws = await Promise.all(keys.map(key => requestResult(store.get(key))));
  return raws.map((raw, index) => {
    const key = keys[index];
    if (raw === undefined) throw corrupt(key, 'Snapshot chunk is missing or incomplete');
    return readChunk(raw, owner, key);
  });
}

function chunksForManifest(manifest: SnapshotChunkManifest, chunkByKey: ReadonlyMap<string, unknown>, owner: string, candidateRecordId: string): SnapshotChunkRecord[] {
  return manifest.chunks.map(ref => {
    const key = chunkKey(owner, ref.digest);
    const raw = chunkByKey.get(key);
    if (raw === undefined) throw corrupt(candidateRecordId, 'Snapshot chunk is missing or incomplete');
    return readChunk(raw, owner, key);
  });
}

async function writeEncodedCandidate(store: IDBObjectStore, metadata: CandidateMetadata, encoded: EncodedSnapshotPayload): Promise<CandidateRow> {
  const unique = [...new Map(encoded.chunks.map(chunk => [chunk.digest, chunk])).values()];
  const keys = unique.map(chunk => chunkKey(metadata.ownerUserId, chunk.digest));
  const existingRaws = await Promise.all(keys.map(key => requestResult(store.get(key))));
  for (let index = 0; index < unique.length; index += 1) {
    const chunk = unique[index];
    const key = keys[index];
    const raw = existingRaws[index];
    if (raw === undefined) {
      const row: ChunkRow = { id: key, kind: 'chunk', schemaVersion: 1, ownerUserId: metadata.ownerUserId, ...chunk };
      await requestResult(store.put(row));
    } else {
      const existing = readChunk(raw, metadata.ownerUserId, key);
      if (existing.length !== chunk.length || existing.data !== chunk.data) throw corrupt(key, 'Snapshot chunk digest collision');
    }
  }
  const storage: CandidateStorageRow = { ...metadata, payload: null, payloadRef: encoded.manifest };
  await requestResult(store.put(storage));
  return { ...metadata, payload: encoded.chunks.map(chunk => chunk.data).join(''), payloadRef: encoded.manifest };
}
function readCounter(value: unknown, owner: string): CounterRow {
  const key = counterKey(owner);
  const row = readBase(value, key, 'counter', owner);
  if (!isOrdinal(row['nextOrdinal']) || row['nextOrdinal'] <= 0) throw corrupt(key, 'Counter row is malformed');
  return { id: key, kind: 'counter', schemaVersion: 1, ownerUserId: owner, nextOrdinal: row['nextOrdinal'] };
}

function readCurrent(value: unknown, owner: string): CurrentRow {
  const key = currentKey(owner);
  const row = readBase(value, key, 'current', owner);
  if (!isOrdinal(row['ordinal']) || !isUuid(row['candidateId']) || typeof row['savedAt'] !== 'string' || typeof row['snapshotRecordId'] !== 'string' || typeof row['receiptId'] !== 'string') throw corrupt(key, 'Current pointer is malformed');
  return { id: key, kind: 'current', schemaVersion: 1, ownerUserId: owner, ordinal: row['ordinal'], candidateId: row['candidateId'], savedAt: row['savedAt'], snapshotRecordId: row['snapshotRecordId'], receiptId: row['receiptId'] };
}

function readReceipt(value: unknown, owner: string): ReceiptRow {
  const id = keyOf(value);
  const row = readBase(value, id, 'receipt', owner);
  if (!id.startsWith(receiptPrefix(owner)) || !isOrdinal(row['ordinal']) || !isUuid(row['candidateId']) || typeof row['savedAt'] !== 'string' || !isOrdinal(row['payloadLength']) || typeof row['snapshotRecordId'] !== 'string') throw corrupt(id, 'Receipt row is malformed');
  return { id, kind: 'receipt', schemaVersion: 1, ownerUserId: owner, ordinal: row['ordinal'], candidateId: row['candidateId'], savedAt: row['savedAt'], payloadLength: row['payloadLength'], snapshotRecordId: row['snapshotRecordId'] };
}

function readJournal(value: unknown, owner: string): JournalRow {
  const id = keyOf(value);
  const row = readBase(value, id, 'journal', owner);
  if (!id.startsWith(journalPrefix(owner)) || !isOrdinal(row['ordinal']) || !isUuid(row['candidateId']) || (row['outcome'] !== 'committed' && row['outcome'] !== 'stale') || (row['receiptId'] !== null && typeof row['receiptId'] !== 'string')) throw corrupt(id, 'Journal row is malformed');
  return { id, kind: 'journal', schemaVersion: 1, ownerUserId: owner, ordinal: row['ordinal'], candidateId: row['candidateId'], outcome: row['outcome'], receiptId: row['receiptId'] };
}

function readSnapshot(value: unknown, owner: string): SnapshotState | null {
  if (value === undefined) return null;
  const key = snapshotKey(owner);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw corrupt(key, 'Snapshot record is not an object');
  const row = value as Record<string, unknown>;
  if (row['id'] !== key || row['ownerUserId'] !== owner || typeof row['data'] !== 'string') throw corrupt(key, 'Snapshot record is malformed');
  const wholeDigest = row['wholeDigest'] === undefined ? null : row['wholeDigest'];
  const payloadLength = row['payloadLength'] === undefined ? null : row['payloadLength'];
  if ((wholeDigest === null) !== (payloadLength === null)
    || (wholeDigest !== null && typeof wholeDigest !== 'string')
    || (payloadLength !== null && !isOrdinal(payloadLength))) throw corrupt(key, 'Snapshot integrity metadata is malformed');
  return { recordId: key, payload: row['data'], wholeDigest, payloadLength };
}

function snapshotRow(owner: string, candidate: CandidateRow): { id: string; ownerUserId: string; data: string; wholeDigest: string | null; payloadLength: number | null } {
  return {
    id: snapshotKey(owner), ownerUserId: owner, data: candidate.payload,
    wholeDigest: candidate.payloadRef?.wholeDigest ?? null, payloadLength: candidate.payloadRef?.payloadLength ?? null,
  };
}

function assertSnapshotMatchesCandidate(snapshot: SnapshotState | null, candidate: CandidateRow, key: string): void {
  if (snapshot === null || snapshot.payload !== candidate.payload) throw corrupt(key, 'Committed snapshot bytes no longer match the authoritative candidate');
  if (candidate.payloadRef !== null && (snapshot.wholeDigest !== candidate.payloadRef.wholeDigest || snapshot.payloadLength !== candidate.payloadRef.payloadLength)) {
    throw corrupt(key, 'Committed snapshot integrity metadata does not match the candidate manifest');
  }
}

function candidateIdOf(value: unknown, owner: string): string {
  const id = keyOf(value); const prefix = candidatePrefix(owner); const candidateId = id.startsWith(prefix) ? id.slice(prefix.length) : '';
  if (!isUuid(candidateId)) throw corrupt(id, 'Candidate row key does not match the owner');
  return candidateId;
}

function keyOf(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return String(value);
  const id = (value as Record<string, unknown>)['id'];
  return typeof id === 'string' ? id : String(id);
}

function collect<T>(rows: unknown[], unreadable: { key: string; raw: unknown }[], project: (raw: unknown) => T): T[] {
  const out: T[] = [];
  for (const raw of rows) {
    try { out.push(project(raw)); }
    catch (error) { if (!(error instanceof SnapshotAuthorityError) || error.code !== 'corrupt-metadata') throw error; unreadable.push({ key: keyOf(raw), raw }); }
  }
  return out;
}

const reservationOf = (row: CandidateRow): SnapshotReservation => ({ candidateId: row.candidateId, ownerUserId: row.ownerUserId, ordinal: row.ordinal, savedAt: row.savedAt, payload: row.payload });
const evidenceOf = (row: CandidateRow): SnapshotEvidenceRecord => ({ candidateId: row.candidateId, ownerUserId: row.ownerUserId, savedAt: row.savedAt, payload: row.payload, ordinal: row.ordinal, origin: row.origin });
const receiptOf = (row: ReceiptRow): SnapshotReceiptRecord => ({ ordinal: row.ordinal, candidateId: row.candidateId, savedAt: row.savedAt, payloadLength: row.payloadLength, snapshotRecordId: row.snapshotRecordId });
const journalOf = (row: JournalRow): SnapshotJournalRecord => ({ ordinal: row.ordinal, candidateId: row.candidateId, outcome: row.outcome, receiptId: row.receiptId });
const pointerOf = (row: CurrentRow): SnapshotCurrentPointer => ({ ordinal: row.ordinal, candidateId: row.candidateId, savedAt: row.savedAt, snapshotRecordId: row.snapshotRecordId, receiptId: row.receiptId });
const restoreMetadata = (record: SnapshotEvidenceRecord, owner: string): CandidateMetadata => ({ id: candidateKey(owner, record.candidateId), kind: 'candidate', schemaVersion: 1, ownerUserId: owner, candidateId: record.candidateId, savedAt: record.savedAt, ordinal: record.ordinal, origin: 'restore-inspect' });

function sameBinding(left: { savedAt: string; payload: string }, right: { savedAt: string; payload: string }): boolean {
  return left.savedAt === right.savedAt && left.payload === right.payload;
}

function assertSameBinding(row: CandidateRow, candidate: SnapshotCandidate): void {
  if (!sameBinding(row, candidate)) throw new SnapshotAuthorityError('rebinding', 'Candidate ID was reused with different immutable bytes', { candidateId: candidate.id, key: row.id });
}

function assertPayloadBinding(payload: string, owner: string, savedAt: string, candidateId: string): void {
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { throw invalid('Candidate payload must be a JSON snapshot envelope', candidateId); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('Candidate payload must be a JSON object', candidateId);
  const envelope = parsed as Record<string, unknown>;
  if (envelope['ownerUserId'] !== owner || envelope['savedAt'] !== savedAt || !Array.isArray(envelope['projects'])) throw new SnapshotAuthorityError('rebinding', 'Candidate payload owner/savedAt/projects disagree with the immutable binding', { candidateId });
}

type SnapshotLocalMutationMarkerInspection =
  | { readonly status: 'absent' }
  | { readonly status: 'malformed' }
  | { readonly status: 'present'; readonly intentIdentity: string; readonly payloadBinding: string };

function inspectSnapshotLocalMutationMarker(payload: string, candidateId: string): SnapshotLocalMutationMarkerInspection {
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { throw invalid('Snapshot payload must be a JSON object', candidateId); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('Snapshot payload must be a JSON object', candidateId);
  const envelope = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(envelope, 'localMutationIntent')) return { status: 'absent' };
  const raw = envelope['localMutationIntent'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { status: 'malformed' };
  const marker = raw as Record<string, unknown>;
  if (marker['schemaVersion'] !== 1 || typeof marker['intentIdentity'] !== 'string'
    || !marker['intentIdentity'].trim() || typeof marker['payloadBinding'] !== 'string'
    || !/^sha256:[a-f0-9]{64}$/.test(marker['payloadBinding'])) return { status: 'malformed' };
  return { status: 'present', intentIdentity: marker['intentIdentity'], payloadBinding: marker['payloadBinding'] };
}

function assertOwner(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_OWNER_LENGTH || value.includes('\u0000')) throw invalid('Owner user ID is invalid');
}

/**
 * Runtime-validates the caller's expected lineage. Returns `null` only when the caller explicitly
 * proved absence (`allowAbsent: true` or legacy `acceptCurrent: null`); returns the normalized
 * array otherwise. Undefined/empty/duplicate/malformed entries are rejected BEFORE any transaction.
 */
function validateAcceptedLineage(
  acceptCurrent: readonly SnapshotRestoreExpectedCurrent[] | null | undefined,
  allowAbsent: boolean | undefined,
): readonly SnapshotRestoreExpectedCurrent[] | null {
  if (acceptCurrent !== undefined && acceptCurrent !== null && !Array.isArray(acceptCurrent)) throw invalid('acceptCurrent must be an array or explicit null');
  const absent = acceptCurrent === null || allowAbsent === true;
  if (acceptCurrent === null && allowAbsent === false) throw invalid('acceptCurrent null conflicts with allowAbsent false');
  if (absent && acceptCurrent !== null && acceptCurrent !== undefined && acceptCurrent.length > 0) throw invalid('allowAbsent conflicts with a non-empty acceptCurrent');
  if (absent) return null;
  if (acceptCurrent === undefined || acceptCurrent.length === 0) throw invalid('Restore requires an expected lineage or an explicit absence proof');
  const seen = new Set<string>();
  return acceptCurrent.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid('acceptCurrent entries must be objects');
    const candidateId = (entry as SnapshotRestoreExpectedCurrent).candidateId;
    const ordinal = (entry as SnapshotRestoreExpectedCurrent).ordinal;
    if (!isUuid(candidateId)) throw invalid('acceptCurrent candidateId must be a client-generated UUID');
    if (!isOrdinal(ordinal) || ordinal <= 0) throw invalid('acceptCurrent ordinal must be a positive safe integer');
    const key = `${candidateId}:${ordinal}`;
    if (seen.has(key)) throw invalid('acceptCurrent contains duplicate lineage entries');
    seen.add(key);
    return { candidateId, ordinal };
  });
}

function isUuid(value: unknown): value is string { return typeof value === 'string' && UUID_PATTERN.test(value); }
function isOrdinal(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }
function invalid(message: string, candidateId?: string): SnapshotAuthorityError { return new SnapshotAuthorityError('invalid-request', message, { candidateId }); }
function corrupt(key: string, message: string): SnapshotAuthorityError { return new SnapshotAuthorityError('corrupt-metadata', message, { key }); }

function storageFailure(error: unknown): SnapshotAuthorityError {
  return error instanceof SnapshotAuthorityError ? error : new SnapshotAuthorityError('storage-failure', `Snapshot authority storage transaction failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed')); });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}
