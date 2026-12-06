import type { QueuedAction } from './action-queue.types';
import {
  canonicalizePersistedValue,
  digestPersistedActions,
  isPersistedQueuedAction,
} from './action-queue-identity.helpers';

/**
 * QueueBackup local mutation journal.
 *
 * Prepared entries retain immutable local mutation intent and expected snapshot
 * lineage, but never become runnable queue actions until the queue layer has
 * rechecked the exact journal entry and synchronously verified an authority
 * proof inside the same IndexedDB transaction.
 */
export const QUEUE_BACKUP_LOCAL_MUTATION_JOURNAL_SCHEMA_VERSION = 1 as const;
const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;

export type QueueBackupLocalMutationJournalPhase = 'prepared' | 'activated' | 'blocked';

export interface QueueBackupLocalMutationSnapshotBindingInput {
  candidateId: string;
  /** Optional assertion; the helper recomputes and rejects a mismatch. */
  payloadBinding?: string;
}

export interface QueueBackupLocalMutationSnapshotBinding {
  candidateId: string;
  payloadBinding: string;
}

export interface QueueBackupLocalMutationEntityDelta {
  entityType: string;
  entityId: string;
  /** Minimal touched entity only; never a copied project graph. */
  before: unknown;
  after: unknown;
  structuralReceiptBindings: readonly unknown[];
}

export interface QueueBackupLocalMutationIntentInput {
  operationIds: readonly string[];
  ownerUserId: string;
  projectIds: readonly string[];
  actionIds: readonly string[];
  actions: readonly QueuedAction[];
  touchedEntities: readonly QueueBackupLocalMutationEntityDelta[];
  structuralReceiptBindings: readonly unknown[];
  baseline: string;
  timestamp: number;
  expectedSnapshot: QueueBackupLocalMutationSnapshotBindingInput;
}

export interface QueueBackupLocalMutationIntent {
  operationIds: readonly string[];
  ownerUserId: string;
  projectIds: readonly string[];
  actionIds: readonly string[];
  actions: readonly QueuedAction[];
  touchedEntities: readonly QueueBackupLocalMutationEntityDelta[];
  structuralReceiptBindings: readonly unknown[];
  baseline: string;
  timestamp: number;
  expectedSnapshot: QueueBackupLocalMutationSnapshotBinding;
}

export interface QueueBackupLocalMutationJournalEntry {
  schemaVersion: typeof QUEUE_BACKUP_LOCAL_MUTATION_JOURNAL_SCHEMA_VERSION;
  intentIdentity: string;
  intent: QueueBackupLocalMutationIntent;
  phase: QueueBackupLocalMutationJournalPhase;
  /**
   * Monotonic retirement generation captured at prepare time. The header's
   * journalRetirementGeneration is incremented by every wipe/restore; an entry
   * can seal only while its generation equals the header's. Wall-clock time is
   * explanation only and never decides retirement.
   */
  retirementGeneration?: number;
  preparedAt: string;
  activatedAt: string | null;
  blockedAt: string | null;
  blockedReason: string | null;
  proof: QueueBackupLocalMutationSealedProof | null;
}

export interface QueueBackupLocalMutationJournal {
  schemaVersion: typeof QUEUE_BACKUP_LOCAL_MUTATION_JOURNAL_SCHEMA_VERSION;
  /** Bounded hot window, newest first. Entry rows in the same store are the complete history. */
  entries: QueueBackupLocalMutationJournalEntry[];
  /** Total entry rows for this owner, including rows outside the hot window. */
  journalEntryCount?: number;
  /** Marker proving entries are also persisted as separate rows in this store. */
  journalEntryRows?: 1;
  /** Explanation-only ISO timestamp of the last retirement. Never an authority. */
  journalRetiredAt?: string;
  /**
   * Monotonic retirement generation. Incremented inside the write transaction by
   * full wipe / DataSafety restore; every entry captures the generation active
   * when it was prepared. Absent means generation 0 (legacy records).
   */
  journalRetirementGeneration?: number;
  /** SHA-256 of the canonical legacy inline entries array migrated on the first row-backed write. */
  legacyInlineSha256?: string;
  /** Number of legacy inline entries covered by legacyInlineSha256. */
  legacyInlineCount?: number;
}

export interface QueueBackupLocalMutationSealBinding {
  ownerUserId: string;
  candidateId: string;
  ordinal: number;
  intentIdentity: string;
  payloadBinding: string;
}

export interface QueueBackupLocalMutationSnapshotMarker {
  schemaVersion: 1;
  intentIdentity: string;
  payloadBinding: string;
}

/** Opaque authority-issued object. This layer never inspects or reconstructs it. */
export type QueueBackupLocalMutationProofToken = object;

export type QueueBackupLocalMutationProofVerification =
  | { status: 'verified' }
  | { status: 'rejected'; reason: string };

export interface QueueBackupLocalMutationAuthGuard {
  /** Captured at the real ingress; false means the owner incarnation is no longer current. */
  isCurrent(): boolean;
}

export type QueueBackupLocalMutationProofVerifier = (
  binding: QueueBackupLocalMutationSealBinding,
  token: QueueBackupLocalMutationProofToken,
) => QueueBackupLocalMutationProofVerification;

/** Immutable historical proof retained on the sealed journal entry. */
export interface QueueBackupLocalMutationSealedProof extends QueueBackupLocalMutationSealBinding {
  sealedAt: string;
  verification: 'verified';
}

export type QueueBackupLocalMutationPrepareResult =
  | { status: 'prepared'; identity: string }
  | { status: 'already-prepared' | 'already-activated'; identity: string }
  | { status: 'conflict'; reason: 'intent-conflict' | 'malformed-journal' }
  | { status: 'malformed-intent' }
  | { status: 'rejected'; reason: 'owner-mismatch' | 'malformed-record' }
  | { status: 'storage-failed' };

export type QueueBackupLocalMutationActivateResult =
  | { status: 'activated'; identity: string; queue: QueuedAction[]; entry: QueueBackupLocalMutationJournalEntry }
  | { status: 'already-activated'; identity: string; queue: QueuedAction[] }
  | { status: 'missing' }
  | { status: 'proof-rejected'; reason: string }
  | { status: 'conflict'; reason: 'identity-conflict' | 'action-conflict' | 'malformed-journal' | 'state-changed' }
  | { status: 'storage-failed' };

/**
 * Exact-entry inspection for crash recovery. "absent" means the caller proved
 * there is no such entry in a fully enumerable legacy/empty record. "unreadable"
 * means the evidence exists but cannot be proven coherent, or a row-backed
 * record cannot prove absence without scanning history. Never silently absent.
 */
export type QueueBackupLocalMutationEntryInspection =
  | { status: 'present'; entry: QueueBackupLocalMutationJournalEntry }
  | { status: 'absent' }
  | { status: 'unreadable' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PATTERN.test(value);
}

function isSnapshotBindingInput(value: unknown): value is QueueBackupLocalMutationSnapshotBindingInput {
  return isRecord(value)
    && isNonEmptyString(value['candidateId'])
    && (value['payloadBinding'] === undefined || isSha256(value['payloadBinding']));
}

function isSnapshotBinding(value: unknown): value is QueueBackupLocalMutationSnapshotBinding {
  return isRecord(value)
    && isNonEmptyString(value['candidateId'])
    && isSha256(value['payloadBinding']);
}

function isEntityDelta(value: unknown): value is QueueBackupLocalMutationEntityDelta {
  return isRecord(value)
    && isNonEmptyString(value['entityType'])
    && isNonEmptyString(value['entityId'])
    && Array.isArray(value['structuralReceiptBindings']);
}

function canonicalIntent(intent: QueueBackupLocalMutationIntent): string {
  return canonicalizePersistedValue({
    operationIds: [...intent.operationIds],
    ownerUserId: intent.ownerUserId,
    projectIds: [...intent.projectIds],
    actionIds: [...intent.actionIds],
    actions: [...intent.actions],
    touchedEntities: [...intent.touchedEntities],
    structuralReceiptBindings: [...intent.structuralReceiptBindings],
    baseline: intent.baseline,
    timestamp: intent.timestamp,
    expectedSnapshot: intent.expectedSnapshot,
  });
}

function actionIdentity(action: QueuedAction): string {
  return `${action.id}\u0000${action.operationId}`;
}

function validateIntent(intent: QueueBackupLocalMutationIntent): boolean {
  if (!isRecord(intent)
    || !isNonEmptyString(intent.ownerUserId)
    || !isNonEmptyString(intent.baseline)
    || !Number.isFinite(intent.timestamp)
    || !Array.isArray(intent.operationIds) || intent.operationIds.length === 0
    || !intent.operationIds.every(isNonEmptyString)
    || !Array.isArray(intent.projectIds) || intent.projectIds.length === 0
    || !intent.projectIds.every(isNonEmptyString)
    || !Array.isArray(intent.actionIds) || intent.actionIds.length === 0
    || !intent.actionIds.every(isNonEmptyString)
    || !Array.isArray(intent.actions) || intent.actions.length === 0
    || !intent.actions.every(isPersistedQueuedAction)
    || !Array.isArray(intent.touchedEntities) || !intent.touchedEntities.every(isEntityDelta)
    || !Array.isArray(intent.structuralReceiptBindings)
    || !isSnapshotBinding(intent.expectedSnapshot)) {
    return false;
  }
  const actionIds = new Set(intent.actionIds);
  const operationIds = new Set(intent.operationIds);
  const seenActions = new Set<string>();
  for (const action of intent.actions) {
    const identity = actionIdentity(action);
    if (seenActions.has(identity) || !actionIds.has(action.id) || !operationIds.has(action.operationId)) {
      return false;
    }
    seenActions.add(identity);
  }
  if (new Set(intent.projectIds).size !== intent.projectIds.length) return false;
  if (new Set(intent.actionIds).size !== intent.actionIds.length) return false;
  if (new Set(intent.operationIds).size !== intent.operationIds.length) return false;
  try {
    canonicalizePersistedValue(intent.touchedEntities);
    canonicalizePersistedValue(intent.structuralReceiptBindings);
  } catch {
    return false;
  }
  return true;
}

export async function digestQueueBackupLocalMutationActions(actions: readonly QueuedAction[]): Promise<string> {
  return digestPersistedActions([...actions]);
}

async function digestCanonical(value: unknown): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto SHA-256 is unavailable');
  const bytes = new TextEncoder().encode(canonicalizePersistedValue(value));
  const digest = await subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

export async function createQueueBackupLocalMutationIntent(
  input: QueueBackupLocalMutationIntentInput,
): Promise<{ intent: QueueBackupLocalMutationIntent; intentIdentity: string; payloadBinding: string }> {
  const captured = structuredClone(input) as QueueBackupLocalMutationIntentInput;
  if (!isNonEmptyString(captured.ownerUserId)
    || !isNonEmptyString(captured.baseline)
    || !Number.isFinite(captured.timestamp)
    || !Array.isArray(captured.operationIds) || !Array.isArray(captured.projectIds)
    || !Array.isArray(captured.actionIds) || !Array.isArray(captured.actions)
    || !Array.isArray(captured.touchedEntities) || !Array.isArray(captured.structuralReceiptBindings)
    || !isSnapshotBindingInput(captured.expectedSnapshot)) {
    throw new TypeError('Malformed local mutation intent');
  }
  const payloadBinding = await digestQueueBackupLocalMutationActions(captured.actions);
  if (captured.expectedSnapshot.payloadBinding !== undefined
    && captured.expectedSnapshot.payloadBinding !== payloadBinding) {
    throw new TypeError('Local mutation snapshot payload binding does not match exact actions');
  }
  const intent: QueueBackupLocalMutationIntent = {
    operationIds: [...captured.operationIds],
    ownerUserId: captured.ownerUserId,
    projectIds: [...captured.projectIds],
    actionIds: [...captured.actionIds],
    actions: [...captured.actions],
    touchedEntities: [...captured.touchedEntities],
    structuralReceiptBindings: [...captured.structuralReceiptBindings],
    baseline: captured.baseline,
    timestamp: captured.timestamp,
    expectedSnapshot: { candidateId: captured.expectedSnapshot.candidateId, payloadBinding },
  };
  if (!validateIntent(intent)) throw new TypeError('Malformed local mutation intent');
  return { intent, intentIdentity: await digestCanonical(intent), payloadBinding };
}

export function createQueueBackupLocalMutationSnapshotMarker(
  intentIdentity: string,
  payloadBinding: string,
): QueueBackupLocalMutationSnapshotMarker {
  if (!isSha256(intentIdentity) || !isSha256(payloadBinding)) {
    throw new TypeError('Malformed local mutation snapshot marker');
  }
  return { schemaVersion: 1, intentIdentity, payloadBinding };
}

function isSealedProof(value: unknown): value is QueueBackupLocalMutationSealedProof {
  return isRecord(value)
    && isNonEmptyString(value['ownerUserId'])
    && isNonEmptyString(value['candidateId'])
    && Number.isInteger(value['ordinal']) && (value['ordinal'] as number) > 0
    && isNonEmptyString(value['intentIdentity'])
    && isSha256(value['payloadBinding'])
    && typeof value['sealedAt'] === 'string'
    && value['verification'] === 'verified';
}

function isEntry(value: unknown): value is QueueBackupLocalMutationJournalEntry {
  if (!isRecord(value)
    || value['schemaVersion'] !== QUEUE_BACKUP_LOCAL_MUTATION_JOURNAL_SCHEMA_VERSION
    || !isNonEmptyString(value['intentIdentity'])
    || !isRecord(value['intent'])
    || !validateIntent(value['intent'] as unknown as QueueBackupLocalMutationIntent)
    || (value['phase'] !== 'prepared' && value['phase'] !== 'activated' && value['phase'] !== 'blocked')
    || typeof value['preparedAt'] !== 'string') {
    return false;
  }
  const generation = value['retirementGeneration'];
  if (generation !== undefined && (!Number.isInteger(generation) || (generation as number) < 0)) return false;
  const intent = value['intent'] as unknown as QueueBackupLocalMutationIntent;
  if (value['phase'] === 'activated') {
    if (typeof value['activatedAt'] !== 'string' || !isSealedProof(value['proof'])) return false;
    return value['proof']['intentIdentity'] === value['intentIdentity']
      && value['proof']['payloadBinding'] === intent.expectedSnapshot.payloadBinding
      && value['proof']['candidateId'] === intent.expectedSnapshot.candidateId
      && value['proof']['ownerUserId'] === intent.ownerUserId
      && value['proof']['sealedAt'] === value['activatedAt'];
  }
  return value['proof'] === null && value['activatedAt'] === null
    && (value['phase'] === 'prepared'
      ? value['blockedAt'] === null && value['blockedReason'] === null
      : typeof value['blockedAt'] === 'string' && typeof value['blockedReason'] === 'string');
}

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isQueueBackupLocalMutationJournal(value: unknown): value is QueueBackupLocalMutationJournal {
  if (!isRecord(value)
    || value['schemaVersion'] !== QUEUE_BACKUP_LOCAL_MUTATION_JOURNAL_SCHEMA_VERSION
    || !Array.isArray(value['entries'])
    || !value['entries'].every(isEntry)) {
    return false;
  }
  const identities = new Set<string>();
  for (const entry of value['entries'] as QueueBackupLocalMutationJournalEntry[]) {
    if (identities.has(entry.intentIdentity)) return false;
    identities.add(entry.intentIdentity);
  }
  const retiredAt = value['journalRetiredAt'];
  if (retiredAt !== undefined
    && (typeof retiredAt !== 'string' || !ISO_TIMESTAMP_PATTERN.test(retiredAt))) return false;
  const generation = value['journalRetirementGeneration'];
  if (generation !== undefined && (!Number.isInteger(generation) || (generation as number) < 0)) return false;
  const legacySha = value['legacyInlineSha256'];
  const legacyCount = value['legacyInlineCount'];
  if (legacySha !== undefined && !isSha256(legacySha)) return false;
  if (legacyCount !== undefined && (!Number.isInteger(legacyCount) || (legacyCount as number) < 0)) return false;
  if (legacySha !== undefined && legacyCount === undefined) return false;
  if (value['journalEntryRows'] !== undefined && value['journalEntryRows'] !== 1) return false;
  if (value['journalEntryCount'] !== undefined
    && (!Number.isInteger(value['journalEntryCount']) || (value['journalEntryCount'] as number) < identities.size)) return false;
  if (value['journalEntryRows'] === 1 && value['journalEntryCount'] === undefined) return false;
  return true;
}

export function emptyQueueBackupLocalMutationJournal(): QueueBackupLocalMutationJournal {
  return { schemaVersion: QUEUE_BACKUP_LOCAL_MUTATION_JOURNAL_SCHEMA_VERSION, entries: [] };
}

export function preservedQueueBackupLocalMutationJournal(value: unknown): QueueBackupLocalMutationJournal {
  if (value === undefined) return emptyQueueBackupLocalMutationJournal();
  if (!isQueueBackupLocalMutationJournal(value)) {
    throw new TypeError('Malformed QueueBackup local mutation journal');
  }
  return value;
}

export type QueueBackupLocalMutationPreparePlan =
  | { changed: true; journal: QueueBackupLocalMutationJournal }
  | { changed: false; journal: QueueBackupLocalMutationJournal; entry: QueueBackupLocalMutationJournalEntry }
  | { changed: false; journal: QueueBackupLocalMutationJournal; conflict: QueueBackupLocalMutationJournalEntry };

export function planPrepareQueueBackupLocalMutationJournal(
  journal: QueueBackupLocalMutationJournal,
  intent: QueueBackupLocalMutationIntent,
  intentIdentity: string,
  preparedAt: string,
  retirementGeneration = journal.journalRetirementGeneration ?? 0,
): QueueBackupLocalMutationPreparePlan {
  if (!isQueueBackupLocalMutationJournal(journal) || !validateIntent(intent)
    || !isNonEmptyString(intentIdentity) || !isNonEmptyString(preparedAt)) {
    throw new TypeError('Malformed local mutation journal evidence');
  }
  const matching = journal.entries.find(entry => entry.intentIdentity === intentIdentity
    || entry.intent.operationIds.some(operationId => intent.operationIds.includes(operationId)));
  if (matching) {
    const sameIntent = matching.intentIdentity === intentIdentity
      && canonicalIntent(matching.intent) === canonicalIntent(intent);
    return sameIntent
      ? { changed: false, journal, entry: matching }
      : { changed: false, journal, conflict: matching };
  }
  const reused = journal.entries.some(entry => entry.intent.actionIds.some(id => intent.actionIds.includes(id)));
  if (reused) throw new TypeError('Local mutation action identity is already journaled');
  return {
    changed: true,
    journal: {
      ...journal,
      entries: [...journal.entries, {
        schemaVersion: QUEUE_BACKUP_LOCAL_MUTATION_JOURNAL_SCHEMA_VERSION,
        intentIdentity,
        intent,
        phase: 'prepared',
        retirementGeneration,
        preparedAt,
        activatedAt: null,
        blockedAt: null,
        blockedReason: null,
        proof: null,
      }],
    },
  };
}

export function retirePreparedQueueBackupLocalMutationJournal(
  journal: QueueBackupLocalMutationJournal,
  retiredAt: string,
  reason: string,
): QueueBackupLocalMutationJournal {
  if (!isQueueBackupLocalMutationJournal(journal) || !isNonEmptyString(retiredAt) || !isNonEmptyString(reason)) {
    throw new TypeError('Malformed local mutation retirement evidence');
  }
  return {
    ...journal,
    journalRetiredAt: retiredAt,
    journalRetirementGeneration: (journal.journalRetirementGeneration ?? 0) + 1,
    entries: journal.entries.map(entry => entry.phase === 'prepared'
      ? {
          ...entry,
          phase: 'blocked' as const,
          blockedAt: retiredAt,
          blockedReason: reason,
        }
      : entry),
  };
}

/** An entry can seal only while it belongs to the header's current generation. */
export function isQueueBackupLocalMutationEntryCurrent(
  journal: QueueBackupLocalMutationJournal,
  entry: QueueBackupLocalMutationJournalEntry,
): boolean {
  return (entry.retirementGeneration ?? 0) === (journal.journalRetirementGeneration ?? 0);
}
export function planActivateQueueBackupLocalMutationJournal(
  journal: QueueBackupLocalMutationJournal,
  proof: QueueBackupLocalMutationSealedProof,
): { journal: QueueBackupLocalMutationJournal; entry: QueueBackupLocalMutationJournalEntry; existing: boolean } {
  if (!isQueueBackupLocalMutationJournal(journal) || !isSealedProof(proof)) {
    throw new TypeError('Malformed local mutation activation request');
  }
  const entry = journal.entries.find(candidate => candidate.intentIdentity === proof.intentIdentity);
  if (!entry) throw new TypeError('Missing prepared local mutation journal entry');
  if (entry.intent.expectedSnapshot.payloadBinding !== proof.payloadBinding
    || entry.intent.expectedSnapshot.candidateId !== proof.candidateId
    || entry.intent.ownerUserId !== proof.ownerUserId) {
    throw new TypeError('Local mutation activation binding mismatch');
  }
  if (entry.phase === 'activated') {
    if (!entry.proof || !hasExactQueueBackupLocalMutationProof(entry.proof, proof)) {
      throw new TypeError('Local mutation activated proof mismatch');
    }
    return { journal, entry, existing: true };
  }
  if (entry.phase === 'blocked') throw new TypeError('Blocked local mutation cannot activate');
  const sealed: QueueBackupLocalMutationJournalEntry = {
    ...entry,
    phase: 'activated',
    activatedAt: proof.sealedAt,
    blockedAt: null,
    blockedReason: null,
    proof,
  };
  return {
    journal: {
      ...journal,
      entries: journal.entries.map(candidate => candidate === entry ? sealed : candidate),
    },
    entry: sealed,
    existing: false,
  };
}

export function findQueueBackupLocalMutationActionConflict(
  currentActions: readonly QueuedAction[],
  incoming: readonly QueuedAction[],
): boolean {
  const currentIds = new Set(currentActions.map(action => action.id));
  const currentOperations = new Set(currentActions.map(action => action.operationId));
  return incoming.some(action => currentIds.has(action.id) || currentOperations.has(action.operationId));
}

export function hasExactQueueBackupLocalMutationProof(
  left: QueueBackupLocalMutationSealBinding,
  right: QueueBackupLocalMutationSealBinding,
): boolean {
  return left.ownerUserId === right.ownerUserId
    && left.candidateId === right.candidateId
    && left.ordinal === right.ordinal
    && left.intentIdentity === right.intentIdentity
    && left.payloadBinding === right.payloadBinding;
}

export async function validateQueueBackupLocalMutationJournalEntry(
  entry: QueueBackupLocalMutationJournalEntry,
): Promise<boolean> {
  if (!isEntry(entry)) return false;
  const payloadBinding = await digestQueueBackupLocalMutationActions(entry.intent.actions);
  if (payloadBinding !== entry.intent.expectedSnapshot.payloadBinding) return false;
  return await digestCanonical(entry.intent) === entry.intentIdentity;
}
