import type { DockSnapshot, FocusSessionRecord } from '../models/parking-dock';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';

export interface DockFocusCloseJournalEntry {
  ownerUserId: string;
  sessionId: string;
  operationId: string;
  record: FocusSessionRecord;
  terminalEditPhase?: 'reserved' | 'prepared';
}

export type DockSnapshotWithLocalMetadata = DockSnapshot & {
  localQueueReceipt?: {
    ownerUserId: string;
    sessionId: string;
    operationId: string;
  };
  localFocusCloseJournal?: unknown;
  localPendingTerminalPush?: {
    ownerUserId: string;
    sessionId: string;
    savedAt: string;
    confirmedCloudBaseline?: ConfirmedTerminalSnapshot;
  };
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isTerminalDockSnapshot(snapshot: DockSnapshot): boolean {
  return !snapshot.focusMode && typeof snapshot.session.focusSessionId === 'string'
    && snapshot.session.focusSessionId.length > 0 && Number.isFinite(snapshot.session.focusSessionEndedAt);
}

export function isValidFocusCloseJournalEntry(
  value: unknown,
  ownerUserId: string,
): value is DockFocusCloseJournalEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<DockFocusCloseJournalEntry> & { schemaVersion?: unknown };
  const record = entry.record as Partial<FocusSessionRecord> | undefined;
  const snapshot = record?.snapshot as Partial<DockSnapshot> | undefined;
  const session = snapshot?.session as DockSnapshot['session'] | undefined;
  return (entry.schemaVersion === undefined || entry.schemaVersion === 1)
    && (entry.terminalEditPhase === undefined || entry.terminalEditPhase === 'reserved' || entry.terminalEditPhase === 'prepared')
    && entry.ownerUserId === ownerUserId
    && typeof entry.sessionId === 'string'
    && entry.sessionId.length > 0
    && typeof entry.operationId === 'string'
    && UUID_PATTERN.test(entry.operationId)
    && record?.userId === ownerUserId
    && record.id === entry.sessionId
    && typeof record.startedAt === 'string'
    && typeof record.endedAt === 'string'
    && typeof record.updatedAt === 'string'
    && snapshot?.focusMode === false
    && session?.focusSessionId === entry.sessionId
    && typeof session.focusSessionEndedAt === 'number'
    && Number.isFinite(session.focusSessionEndedAt);
}

export function validFocusCloseJournalEntries(
  value: unknown,
  ownerUserId: string,
): DockFocusCloseJournalEntry[] {
  if (!Array.isArray(value)) return [];
  const usable = new Map<string, DockFocusCloseJournalEntry>();
  for (const entry of value) {
    if (!isValidFocusCloseJournalEntry(entry, ownerUserId) || usable.has(entry.operationId)) continue;
    const matches = value.filter(item => sharesFocusCloseIdentity(item, entry));
    if (matches.every(item => isValidFocusCloseJournalEntry(item, ownerUserId)
      && samePersistedFocusValue(item, entry))) {
      usable.set(entry.operationId, entry);
    }
  }
  return [...usable.values()];
}

export function mergeFocusCloseJournalEntries(
  existing: unknown,
  entry: DockFocusCloseJournalEntry,
  ownerUserId: string,
): unknown[] | null {
  if (!isValidFocusCloseJournalEntry(entry, ownerUserId)) return null;
  if (existing === undefined) return [entry];
  if (!Array.isArray(existing)) return null;
  const matches = existing.filter(item => sharesFocusCloseIdentity(item, entry));
  if (matches.length === 0) return [...existing, entry];
  return matches.every(item => isValidFocusCloseJournalEntry(item, ownerUserId)
    && samePersistedFocusValue(item, entry)) ? existing : null;
}

export function samePersistedFocusValue(left: unknown, right: unknown): boolean {
  try {
    return canonicalizePersistedValue(left) === canonicalizePersistedValue(right);
  } catch {
    return false;
  }
}

export type FocusCloseSettlement = 'queued' | 'resolved';

export function readFocusCloseSettlementEntries(value: unknown, owner: string): DockFocusCloseJournalEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    if (item?.kind !== 'focus-close-settlement' || item.schemaVersion !== 1
      || (item.disposition !== 'queued' && item.disposition !== 'resolved')) return [];
    return isValidFocusCloseJournalEntry(item.original, owner) ? [item.original] : [];
  });
}

export interface ConfirmedTerminalSnapshot {
  kind: 'focus-terminal-cloud-baseline';
  schemaVersion: 1;
  ownerUserId: string;
  sessionId: string;
  savedAt: string;
  fingerprint: string;
}

export function latestTerminalSnapshotEvidence(
  journal: unknown, ownerUserId: string, sessionId: string,
): Pick<ConfirmedTerminalSnapshot, 'savedAt' | 'fingerprint'> | undefined {
  if (!Array.isArray(journal)) return undefined;
  for (let index = journal.length - 1; index >= 0; index--) {
    const item = journal[index];
    if (item?.schemaVersion !== 1) continue;
    if (item.kind === 'focus-terminal-cloud-baseline' && item.ownerUserId === ownerUserId
      && item.sessionId === sessionId && typeof item.savedAt === 'string' && Number.isFinite(Date.parse(item.savedAt))
      && typeof item.fingerprint === 'string' && item.fingerprint.length > 0) {
      const fingerprint = normalizeStoredTerminalFingerprint(item.fingerprint, sessionId);
      if (fingerprint !== undefined) return { savedAt: item.savedAt, fingerprint };
    }
    if (item.kind === 'focus-close-settlement' && (item.disposition === 'queued' || item.disposition === 'resolved')
      && isValidFocusCloseJournalEntry(item.original, ownerUserId) && item.original.sessionId === sessionId) {
      const snapshot = item.original.record.snapshot;
      return { savedAt: snapshot.savedAt, fingerprint: terminalDockFingerprint(snapshot) };
    }
  }
  return undefined;
}

function normalizeStoredTerminalFingerprint(fingerprint: string, sessionId: string): string | undefined {
  try {
    const snapshot = JSON.parse(fingerprint) as DockSnapshot | null;
    if (!snapshot?.session || snapshot.session.focusSessionId !== sessionId || !isTerminalDockSnapshot(snapshot)) return undefined;
    return terminalDockFingerprint(snapshot);
  } catch {
    return undefined;
  }
}

export function terminalDockFingerprint(snapshot: DockSnapshot): string {
  const session = snapshot.session;
  return JSON.stringify({ ...snapshot, savedAt: undefined, session: {
    ...session,
    focusSessionBaseUpdatedAt: undefined,
    firstDragIntervened: session.firstDragIntervened ?? session.hasFirstBatchSelected,
    hasFirstBatchSelected: undefined,
  } }, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
  });
}

export function focusCloseOperationId(value: unknown): unknown {
  return value && typeof value === 'object' ? (value as { operationId?: unknown }).operationId : undefined;
}

function sharesFocusCloseIdentity(value: unknown, entry: DockFocusCloseJournalEntry): boolean {
  if (!value || typeof value !== 'object') return false;
  const other = value as Partial<DockFocusCloseJournalEntry>;
  return other.operationId === entry.operationId
    || (other.sessionId === entry.sessionId
      && other.record?.snapshot?.session?.focusSessionEndedAt === entry.record.snapshot.session.focusSessionEndedAt);
}
