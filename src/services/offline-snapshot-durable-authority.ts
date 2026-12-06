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
 * eviction. maxPayloadBytes bounds UTF-16 units x2 (conservative).
 *
 * OPEN/out of scope: localStorage fallback, startup mirror selection, mixed
 * legacy clients, DataSafety propagation, service integration.
 */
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

type CandidateRow = { id: string; kind: 'candidate'; schemaVersion: 1; ownerUserId: string; candidateId: string; savedAt: string; payload: string; ordinal: number; origin: SnapshotEvidenceOrigin };
type CounterRow = { id: string; kind: 'counter'; schemaVersion: 1; ownerUserId: string; nextOrdinal: number };
type CurrentRow = { id: string; kind: 'current'; schemaVersion: 1; ownerUserId: string; ordinal: number; candidateId: string; savedAt: string; snapshotRecordId: string; receiptId: string };
type ReceiptRow = { id: string; kind: 'receipt'; schemaVersion: 1; ownerUserId: string; ordinal: number; candidateId: string; savedAt: string; payloadLength: number; snapshotRecordId: string };
type JournalRow = { id: string; kind: 'journal'; schemaVersion: 1; ownerUserId: string; ordinal: number; candidateId: string; outcome: 'committed' | 'stale'; receiptId: string | null };

const counterKey = (owner: string) => `${META_PREFIX}counter:${owner}`; const currentKey = (owner: string) => `${META_PREFIX}current:${owner}`;
const candidatePrefix = (owner: string) => `${META_PREFIX}candidate:${owner}:`; const candidateKey = (owner: string, id: string) => `${candidatePrefix(owner)}${id}`;
const receiptPrefix = (owner: string) => `${META_PREFIX}receipt:${owner}:`; const journalPrefix = (owner: string) => `${META_PREFIX}journal:${owner}:`;
const journalKey = (owner: string, ordinal: number, outcome: 'committed' | 'stale') => `${journalPrefix(owner)}${ordinal}:${outcome}`; const snapshotKey = (owner: string) => `${SNAPSHOT_PREFIX}${owner}`;

/** Durable admission/commit authority; ordering state lives only in IndexedDB. */
export class SnapshotDurableAuthority {
  private readonly factory: IDBFactory | null;
  private readonly dbName: string;
  private readonly expectedOwner: string | null;
  private readonly maxPayloadBytes: number;
  private readonly openDbs = new Set<IDBDatabase>();
  private closed = false;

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
    return this.txn('readwrite', async store => {
      const counterRaw = await requestResult(store.get(counterKey(owner))); const existingRaw = await requestResult(store.get(candidateKey(owner, next.id)));
      if (existingRaw !== undefined) {
        const existing = readCandidate(existingRaw, owner, next.id);
        assertSameBinding(existing, next);
        return reservationOf(existing);
      }
      const ordinal = counterRaw === undefined ? 1 : readCounter(counterRaw, owner).nextOrdinal;
      if (!isOrdinal(ordinal) || ordinal >= Number.MAX_SAFE_INTEGER) throw new SnapshotAuthorityError('ordinal-overflow', 'Per-owner snapshot ordinal exhausted');
      const row: CandidateRow = {
        id: candidateKey(owner, next.id), kind: 'candidate', schemaVersion: 1, ownerUserId: owner,
        candidateId: next.id, savedAt: next.savedAt, payload: next.payload, ordinal, origin: 'reservation',
      };
      await requestResult(store.put(row));
      await requestResult(store.put({ id: counterKey(owner), kind: 'counter', schemaVersion: 1, ownerUserId: owner, nextOrdinal: ordinal + 1 } satisfies CounterRow));
      return reservationOf(row);
    });
  }

  /** Commit only if newer than the last SUCCESSFUL ordinal; reservations never supersede. */
  async commit(target: SnapshotCommitTarget): Promise<SnapshotCommitResult> {
    const owner = this.assertOwnerScope(target?.ownerUserId);
    if (!isUuid(target.candidateId)) throw invalid('Candidate ID must be a client-generated UUID');
    return this.txn('readwrite', async store => {
      const raw = await requestResult(store.get(candidateKey(owner, target.candidateId)));
      if (raw === undefined) throw invalid('Candidate is not reserved for this owner', target.candidateId);
      const candidate = readCandidate(raw, owner, target.candidateId);
      if (candidate.origin !== 'reservation') throw invalid('Inspect-only evidence cannot be committed', candidate.candidateId);
      const currentRaw = await requestResult(store.get(currentKey(owner)));
      const current = currentRaw === undefined ? null : readCurrent(currentRaw, owner);
      if (current !== null && current.ordinal > candidate.ordinal) {
        await this.journal(store, owner, candidate, 'stale', null);
        return { status: 'stale', ownerUserId: owner, candidateId: candidate.candidateId, ordinal: candidate.ordinal, currentOrdinal: current.ordinal, currentCandidateId: current.candidateId };
      }
      if (current !== null && current.ordinal === candidate.ordinal) return await this.ackCommitted(store, owner, candidate, current);
      const receiptId = `${receiptPrefix(owner)}${candidate.ordinal}`;
      const snapshotRecordId = snapshotKey(owner);
      await requestResult(store.put({ id: snapshotRecordId, ownerUserId: owner, data: candidate.payload }));
      await requestResult(store.put({ id: receiptId, kind: 'receipt', schemaVersion: 1, ownerUserId: owner, ordinal: candidate.ordinal, candidateId: candidate.candidateId, savedAt: candidate.savedAt, payloadLength: candidate.payload.length, snapshotRecordId } satisfies ReceiptRow));
      await this.journal(store, owner, candidate, 'committed', receiptId);
      await requestResult(store.put({ id: currentKey(owner), kind: 'current', schemaVersion: 1, ownerUserId: owner, ordinal: candidate.ordinal, candidateId: candidate.candidateId, savedAt: candidate.savedAt, snapshotRecordId, receiptId } satisfies CurrentRow));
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
    return this.txn('readonly', async store => this.readCommittedInStore(store, owner));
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
    const legacyIds = (request.legacyRecordIdsToDelete ?? []).filter(id => typeof id === 'string' && id.length > 0);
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
        const existing = readCandidate(existingRaw, owner, request.clearId);
        if (!sameBinding(existing, request)) throw new SnapshotAuthorityError('rebinding', 'Clear ID was reused with different bytes', { candidateId: request.clearId, key: existing.id });
        // This exact clear already ran. Never clear a later save again.
        const mirrorPublished = request.publishSync === undefined ? true : request.publishSync(request.payload) === true;
        return { status: 'already-cleared' as const, ownerUserId: owner, candidateId: request.clearId, ordinal: existing.ordinal, previousCandidateId: null, previousOrdinal: null, legacyRecordsDeleted: [], mirrorPublished };
      }
      const counterRaw = await requestResult(store.get(counterKey(owner)));
      const ordinal = counterRaw === undefined ? 1 : readCounter(counterRaw, owner).nextOrdinal;
      if (!isOrdinal(ordinal) || ordinal >= Number.MAX_SAFE_INTEGER) throw new SnapshotAuthorityError('ordinal-overflow', 'Per-owner snapshot ordinal exhausted');
      const row: CandidateRow = {
        id: candidateKey(owner, request.clearId), kind: 'candidate', schemaVersion: 1, ownerUserId: owner,
        candidateId: request.clearId, savedAt: request.savedAt, payload: request.payload, ordinal, origin: 'restore-inspect',
      };
      const receiptId = receiptPrefix(owner) + ordinal;
      const snapshotRecordId = snapshotKey(owner);
      await requestResult(store.put(row));
      await requestResult(store.put({ id: counterKey(owner), kind: 'counter', schemaVersion: 1, ownerUserId: owner, nextOrdinal: ordinal + 1 } satisfies CounterRow));
      await requestResult(store.put({ id: snapshotRecordId, ownerUserId: owner, data: request.payload }));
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

  /** Full current -> receipt -> candidate -> snapshot verification, usable inside a live txn. */
  private async readCommittedInStore(store: IDBObjectStore, owner: string): Promise<SnapshotCommittedCurrent | null> {
    const currentRaw = await requestResult(store.get(currentKey(owner)));
    if (currentRaw === undefined) return null;
    const current = readCurrent(currentRaw, owner);
    const receiptRaw = await requestResult(store.get(current.receiptId));
    if (receiptRaw === undefined) throw corrupt(current.receiptId, 'Committed receipt row is missing');
    const receipt = readReceipt(receiptRaw, owner);
    if (receipt.ordinal !== current.ordinal || receipt.candidateId !== current.candidateId || receipt.snapshotRecordId !== current.snapshotRecordId) throw corrupt(current.receiptId, 'Committed receipt does not match the current pointer');
    const candidateRaw = await requestResult(store.get(candidateKey(owner, current.candidateId)));
    if (candidateRaw === undefined) throw corrupt(candidateKey(owner, current.candidateId), 'Committed candidate row is missing');
    const candidate = readCandidate(candidateRaw, owner, current.candidateId);
    if (candidate.ordinal !== current.ordinal || candidate.savedAt !== current.savedAt || candidate.payload.length !== receipt.payloadLength) throw corrupt(candidateKey(owner, current.candidateId), 'Committed candidate does not match the current lineage');
    const snapshotRaw = await requestResult(store.get(current.snapshotRecordId));
    const snapshot = readSnapshot(snapshotRaw, owner);
    if (snapshot === null || snapshot.payload !== candidate.payload) throw corrupt(current.snapshotRecordId, 'Committed snapshot bytes no longer match the authoritative candidate');
    return { ownerUserId: owner, candidateId: current.candidateId, ordinal: current.ordinal, savedAt: current.savedAt, payload: candidate.payload };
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
    return this.txn('readwrite', async store => {
      const existingRaw = await requestResult(store.get(candidateKey(owner, request.candidateId)));
      if (existingRaw !== undefined) {
        const existing = readCandidate(existingRaw, owner, request.candidateId);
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
      const row: CandidateRow = {
        id: candidateKey(owner, request.candidateId), kind: 'candidate', schemaVersion: 1, ownerUserId: owner,
        candidateId: request.candidateId, savedAt: request.savedAt, payload: request.payload, ordinal, origin: 'restore-inspect',
      };
      const receiptId = receiptPrefix(owner) + ordinal;
      const snapshotRecordId = snapshotKey(owner);
      await requestResult(store.put(row));
      await requestResult(store.put({ id: counterKey(owner), kind: 'counter', schemaVersion: 1, ownerUserId: owner, nextOrdinal: ordinal + 1 } satisfies CounterRow));
      await requestResult(store.put({ id: snapshotRecordId, ownerUserId: owner, data: request.payload }));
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
    return this.mirrorTxn(owner, target.candidateId, publishSync);
  }

  private async mirrorTxn(owner: string, candidateId: string, publishSync: (payload: string) => boolean): Promise<SnapshotMirrorResult> {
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

        const candidateReq = store.get(candidateKey(owner, candidateId));
        candidateReq.onerror = () => fail(candidateReq.error);
        candidateReq.onsuccess = () => {
          let candidate: CandidateRow;
          try {
            if (candidateReq.result === undefined) throw invalid('Candidate is not reserved for this owner', candidateId);
            candidate = readCandidate(candidateReq.result, owner, candidateId);
            if (candidate.origin !== 'reservation' && candidate.origin !== 'restore-inspect') throw invalid('Uncommitted evidence cannot be mirrored', candidateId);
          } catch (error) { fail(error); return; }

          const currentReq = store.get(currentKey(owner));
          currentReq.onerror = () => fail(currentReq.error);
          currentReq.onsuccess = () => {
            let current: CurrentRow | null;
            try {
              if (currentReq.result === undefined) throw corrupt(currentKey(owner), 'No committed snapshot current pointer');
              current = readCurrent(currentReq.result, owner);
              if (current.candidateId !== candidateId) {
                if (current.ordinal > candidate.ordinal) {
                  result = { status: 'skipped-newer-current', ownerUserId: owner, candidateId, currentCandidateId: current.candidateId, currentOrdinal: current.ordinal };
                  return;
                }
                throw corrupt(currentKey(owner), 'Current pointer does not identify the mirrored candidate');
              }
            } catch (error) { fail(error); return; }

            const receiptReq = store.get(current.receiptId);
            receiptReq.onerror = () => fail(receiptReq.error);
            receiptReq.onsuccess = () => {
              let receipt: ReceiptRow;
              try {
                if (receiptReq.result === undefined) throw corrupt(current.receiptId, 'Committed receipt row is missing');
                receipt = readReceipt(receiptReq.result, owner);
                if (receipt.ordinal !== candidate.ordinal || receipt.candidateId !== candidate.candidateId || receipt.snapshotRecordId !== current.snapshotRecordId || receipt.payloadLength !== candidate.payload.length) throw corrupt(current.receiptId, 'Committed receipt does not match the mirrored candidate');
              } catch (error) { fail(error); return; }

              const snapshotReq = store.get(current.snapshotRecordId);
              snapshotReq.onerror = () => fail(snapshotReq.error);
              snapshotReq.onsuccess = () => {
                try {
                  const snapshot = readSnapshot(snapshotReq.result, owner);
                  if (snapshot === null || snapshot.payload !== candidate.payload) throw corrupt(current.snapshotRecordId, 'Committed snapshot bytes no longer match the authoritative candidate');
                  // Synchronous LS write while this readwrite transaction still owns storage order.
                  const published = publishSync(candidate.payload) === true;
                  result = published
                    ? { status: 'mirrored', ownerUserId: owner, candidateId }
                    : { status: 'mirror-unavailable', ownerUserId: owner, candidateId };
                } catch (error) { fail(error); }
              };
            };
          };
        };
      });
    } finally {
      this.openDbs.delete(db);
      try { db.close(); } catch { /* live tx already settled */ }
    }
  }

  /** Deterministic owner-scoped raw export. */
  async exportOwner(ownerUserId: string): Promise<SnapshotOwnerExport> {
    const owner = this.assertOwnerScope(ownerUserId);
    return this.txn('readonly', async store => {
      const [counterRaw, currentRaw, snapshotRaw, candidateRaws, receiptRaws, journalRaws] = await Promise.all([
        requestResult(store.get(counterKey(owner))), requestResult(store.get(currentKey(owner))), requestResult(store.get(snapshotKey(owner))),
        requestResult(store.getAll(this.range(candidatePrefix(owner)))), requestResult(store.getAll(this.range(receiptPrefix(owner)))), requestResult(store.getAll(this.range(journalPrefix(owner)))),
      ]);
      const unreadable: { key: string; raw: unknown }[] = [];
      const candidates = collect(candidateRaws, unreadable, raw => evidenceOf(readCandidate(raw, owner, candidateIdOf(raw, owner))));
      const receipts = collect(receiptRaws, unreadable, raw => receiptOf(readReceipt(raw, owner)));
      const journal = collect(journalRaws, unreadable, raw => journalOf(readJournal(raw, owner)));
      candidates.sort((a, b) => a.ordinal - b.ordinal || a.candidateId.localeCompare(b.candidateId)); receipts.sort((a, b) => a.ordinal - b.ordinal);
      journal.sort((a, b) => a.ordinal - b.ordinal || a.outcome.localeCompare(b.outcome));
      const counter = counterRaw === undefined ? null : readCounter(counterRaw, owner); const current = currentRaw === undefined ? null : readCurrent(currentRaw, owner);
      return {
        schemaVersion: 1, ownerUserId: owner, counter: counter && { nextOrdinal: counter.nextOrdinal }, current: current && pointerOf(current),
        snapshot: readSnapshot(snapshotRaw, owner), candidates, receipts, journal, unreadable: unreadable.sort((a, b) => a.key.localeCompare(b.key)),
      };
    });
  }

  /** Inspect-only import; never replays or advances authority. */
  async restoreInspectOnly(bundle: SnapshotRestoreBundle): Promise<SnapshotRestoreResult> {
    if (!bundle || typeof bundle !== 'object') throw invalid('Restore bundle must be an object');
    const owner = this.assertOwnerScope(bundle.ownerUserId);
    const incoming = validateRestoreUnion(bundle.candidates, owner);
    return this.txn('readwrite', async store => {
      const existing = new Map<string, CandidateRow>();
      for (const raw of await requestResult(store.getAll(this.range(candidatePrefix(owner))))) { const id = candidateIdOf(raw, owner); existing.set(id, readCandidate(raw, owner, id)); }
      const retained: string[] = []; const toWrite: CandidateRow[] = [];
      for (const record of incoming.values()) {
        const prior = existing.get(record.candidateId);
        if (prior === undefined) toWrite.push(restoreRow(record, owner));
        else if (sameBinding(prior, record)) retained.push(record.candidateId);
        else throw new SnapshotAuthorityError('restore-conflict', 'Same candidate ID carries different bytes', { candidateId: record.candidateId });
      }
      toWrite.sort((a, b) => a.candidateId.localeCompare(b.candidateId));
      for (const row of toWrite) await requestResult(store.put(row));
      return { ownerUserId: owner, imported: toWrite.map(row => row.candidateId), retained: retained.sort() };
    });
  }

  private async ackCommitted(store: IDBObjectStore, owner: string, candidate: CandidateRow, current: CurrentRow): Promise<SnapshotCommitSuccess> {
    if (current.candidateId !== candidate.candidateId) throw corrupt(currentKey(owner), 'Current pointer reuses a committed ordinal');
    const live = await requestResult(store.get(current.snapshotRecordId));
    if (live === undefined) throw corrupt(current.snapshotRecordId, 'Committed snapshot row is missing');
    if ((live as { data?: unknown }).data !== candidate.payload) throw corrupt(current.snapshotRecordId, 'Committed snapshot bytes no longer match the authoritative candidate');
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

function readCandidate(value: unknown, owner: string, id: string): CandidateRow {
  const key = candidateKey(owner, id);
  const row = readBase(value, key, 'candidate', owner);
  if (row['candidateId'] !== id || !isUuid(id) || typeof row['savedAt'] !== 'string' || !Number.isFinite(Date.parse(row['savedAt'])) || typeof row['payload'] !== 'string' || !isOrdinal(row['ordinal']) || (row['origin'] !== 'reservation' && row['origin'] !== 'restore-inspect')) throw corrupt(key, 'Candidate row is malformed');
  return { id: key, kind: 'candidate', schemaVersion: 1, ownerUserId: owner, candidateId: id, savedAt: row['savedAt'], payload: row['payload'], ordinal: row['ordinal'], origin: row['origin'] };
}

function readCounter(value: unknown, owner: string): CounterRow {
  const key = counterKey(owner);
  const row = readBase(value, key, 'counter', owner);
  if (!isOrdinal(row['nextOrdinal'])) throw corrupt(key, 'Counter row is malformed');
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

function readSnapshot(value: unknown, owner: string): { recordId: string; payload: string } | null {
  if (value === undefined) return null;
  const key = snapshotKey(owner);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw corrupt(key, 'Snapshot record is not an object');
  const row = value as Record<string, unknown>;
  if (row['id'] !== key || row['ownerUserId'] !== owner || typeof row['data'] !== 'string') throw corrupt(key, 'Snapshot record is malformed');
  return { recordId: key, payload: row['data'] };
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
const restoreRow = (record: SnapshotEvidenceRecord, owner: string): CandidateRow => ({ id: candidateKey(owner, record.candidateId), kind: 'candidate', schemaVersion: 1, ownerUserId: owner, candidateId: record.candidateId, savedAt: record.savedAt, payload: record.payload, ordinal: record.ordinal, origin: 'restore-inspect' });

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
  return error instanceof SnapshotAuthorityError ? error : new SnapshotAuthorityError('storage-failure', 'Snapshot authority storage transaction failed', { cause: error });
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

