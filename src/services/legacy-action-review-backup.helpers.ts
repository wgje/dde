import { isPersistedQueuedAction } from './action-queue-identity.helpers';
import { legacyActionReviewEvidenceSignature } from './action-queue-legacy-review-evidence.helpers';
import type {
  LegacyActionReviewEvidence,
  LegacyActionReviewItem,
  LegacyQueueSource,
} from './action-queue-storage.helpers';

export const LEGACY_ACTION_REVIEW_STORAGE_KEY_PREFIX = 'nanoflow.action-queue.legacy-review.';
export const LEGACY_ACTION_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX = 'nanoflow.action-queue.legacy-review-archive.';
export const LEGACY_ACTION_QUEUE_SOURCE_STORAGE_KEY = 'nanoflow.action-queue';
export const LEGACY_ACTION_DEAD_LETTER_SOURCE_STORAGE_KEY = 'nanoflow.dead-letter-queue';
export const LEGACY_UNKNOWN_OWNER_USER_ID = '__legacy_unknown__';
export const LEGACY_ACTION_REVIEW_SOURCE_KEYS = [
  LEGACY_ACTION_QUEUE_SOURCE_STORAGE_KEY,
  LEGACY_ACTION_DEAD_LETTER_SOURCE_STORAGE_KEY,
] as const;

const ENVELOPE_SCHEMA_VERSION = 1;
const MAX_LEGACY_REVIEW_RETAINED_DEPTH = 100;
const MAX_LEGACY_REVIEW_RETAINED_NODES = 10_000;
const OWNER_SCOPE = 'owner' as const;
const DEVICE_SCOPE = 'inspect-only-device' as const;
type UnknownRecord = Record<string, unknown>;
type SnapshotState = 'parsed' | 'damaged' | 'opaque';
type SnapshotKind = 'review' | 'archive' | 'source';
type Coverage = 'complete' | 'blocked';

export interface LegacyActionReviewRawSnapshot {
  storageKey: string;
  ownerUserId: string;
  kind: SnapshotKind;
  /** Exact original bytes; damaged JSON remains inspect-only evidence. */
  rawValue: string;
  state: SnapshotState;
}

export interface LegacyActionReviewOwnerEnvelope {
  schemaVersion: typeof ENVELOPE_SCHEMA_VERSION;
  scope: typeof OWNER_SCOPE;
  ownerUserId: string;
  capturedAt: string;
  coverage: Coverage;
  verifiedAbsent: boolean;
  /** Unknown/global evidence exists but is deliberately not included in an owner package. */
  unknownEvidenceCount: number;
  /** Foreign known-owner keys exist but are deliberately not included; no owner IDs are exposed. */
  foreignEvidenceCount: number;
  snapshots: LegacyActionReviewRawSnapshot[];
}

export interface LegacyActionReviewDeviceEnvelope {
  schemaVersion: typeof ENVELOPE_SCHEMA_VERSION;
  scope: typeof DEVICE_SCOPE;
  capturedAt: string;
  coverage: Coverage;
  verifiedAbsent: boolean;
  foreignEvidenceCount: number;
  snapshots: LegacyActionReviewRawSnapshot[];
}

export interface LegacyActionReviewPreservedEvidence {
  storageKey: string;
  rawValue: string;
  reason: 'damaged' | 'archive' | 'conflict';
}

export interface LegacyActionReviewRestoreResult {
  changed: boolean;
  targetSnapshots: LegacyActionReviewRawSnapshot[];
  preserved: LegacyActionReviewPreservedEvidence[];
}

interface ParsedStorageKey {
  kind: SnapshotKind;
  ownerUserId: string;
}

interface CapturedStorageSnapshot {
  keys: string[];
  values: Map<string, string>;
}

export function captureLegacyActionReviewForOwner(
  ownerUserId: string,
  storage: Pick<Storage, 'length' | 'key' | 'getItem'> = localStorage,
): LegacyActionReviewOwnerEnvelope {
  if (!ownerUserId) throw new Error('legacy ActionQueue review owner is required');
  const captured = readStableStorageSnapshot(storage);
  const snapshots: LegacyActionReviewRawSnapshot[] = [];
  let unknownEvidenceCount = 0;
  let foreignEvidenceCount = 0;

  for (const storageKey of captured.keys) {
    const key = parseLegacyActionReviewStorageKey(storageKey);
    const rawValue = captured.values.get(storageKey);
    if (rawValue === undefined) throw new Error('legacy ActionQueue review capture is missing raw bytes');
    if (key.kind === 'source') {
      unknownEvidenceCount += 1;
      continue;
    }
    if (key.ownerUserId === LEGACY_UNKNOWN_OWNER_USER_ID) {
      unknownEvidenceCount += 1;
      continue;
    }
    if (key.ownerUserId !== ownerUserId) {
      foreignEvidenceCount += 1;
      continue;
    }
    snapshots.push(buildSnapshot(storageKey, key, rawValue));
  }

  const verifiedAbsent = snapshots.length === 0
    && unknownEvidenceCount === 0
    && foreignEvidenceCount === 0;
  return {
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
    scope: OWNER_SCOPE,
    ownerUserId,
    capturedAt: new Date().toISOString(),
    coverage: isCompleteOwnerCoverage(snapshots, unknownEvidenceCount, foreignEvidenceCount)
      ? 'complete' : 'blocked',
    verifiedAbsent,
    unknownEvidenceCount,
    foreignEvidenceCount,
    snapshots,
  };
}

export function captureLegacyActionReviewDeviceRecovery(
  storage: Pick<Storage, 'length' | 'key' | 'getItem'> = localStorage,
): LegacyActionReviewDeviceEnvelope {
  const captured = readStableStorageSnapshot(storage);
  const snapshots: LegacyActionReviewRawSnapshot[] = [];
  let foreignEvidenceCount = 0;

  for (const storageKey of captured.keys) {
    const key = parseLegacyActionReviewStorageKey(storageKey);
    const rawValue = captured.values.get(storageKey);
    if (rawValue === undefined) throw new Error('legacy ActionQueue review capture is missing raw bytes');
    if (key.ownerUserId !== LEGACY_UNKNOWN_OWNER_USER_ID) {
      foreignEvidenceCount += 1;
      continue;
    }
    snapshots.push(buildSnapshot(storageKey, key, rawValue));
  }

  return {
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
    scope: DEVICE_SCOPE,
    capturedAt: new Date().toISOString(),
    coverage: foreignEvidenceCount === 0 ? 'complete' : 'blocked',
    verifiedAbsent: snapshots.length === 0,
    foreignEvidenceCount,
    snapshots,
  };
}

export function assertLegacyActionReviewOwnerEnvelope(
  value: unknown,
  expectedOwnerUserId: string,
): asserts value is LegacyActionReviewOwnerEnvelope {
  if (!isRecord(value) || value['schemaVersion'] !== ENVELOPE_SCHEMA_VERSION
    || value['scope'] !== OWNER_SCOPE || value['ownerUserId'] !== expectedOwnerUserId
    || typeof value['capturedAt'] !== 'string' || Number.isNaN(Date.parse(value['capturedAt']))
    || value['coverage'] !== 'complete' && value['coverage'] !== 'blocked'
    || typeof value['verifiedAbsent'] !== 'boolean'
    || !isNonNegativeInteger(value['unknownEvidenceCount'])
    || !isNonNegativeInteger(value['foreignEvidenceCount'])
    || !Array.isArray(value['snapshots'])) {
    throw new Error('legacy ActionQueue owner review envelope is malformed');
  }
  assertSnapshotList(value['snapshots'], 'owner', expectedOwnerUserId);
  const verifiedAbsent = value['snapshots'].length === 0
    && value['unknownEvidenceCount'] === 0
    && value['foreignEvidenceCount'] === 0;
  if (value['verifiedAbsent'] !== verifiedAbsent) {
    throw new Error('legacy ActionQueue owner review absence receipt is inconsistent');
  }
  if (value['coverage'] !== (isCompleteOwnerCoverage(
    value['snapshots'], value['unknownEvidenceCount'], value['foreignEvidenceCount'],
  ) ? 'complete' : 'blocked')) {
    throw new Error('legacy ActionQueue owner review coverage is inconsistent');
  }
}

export function assertLegacyActionReviewDeviceEnvelope(
  value: unknown,
): asserts value is LegacyActionReviewDeviceEnvelope {
  if (!isRecord(value) || value['schemaVersion'] !== ENVELOPE_SCHEMA_VERSION
    || value['scope'] !== DEVICE_SCOPE
    || typeof value['capturedAt'] !== 'string' || Number.isNaN(Date.parse(value['capturedAt']))
    || value['coverage'] !== 'complete' && value['coverage'] !== 'blocked'
    || typeof value['verifiedAbsent'] !== 'boolean'
    || !isNonNegativeInteger(value['foreignEvidenceCount'])
    || !Array.isArray(value['snapshots'])) {
    throw new Error('legacy ActionQueue device review envelope is malformed');
  }
  assertSnapshotList(value['snapshots'], 'device', LEGACY_UNKNOWN_OWNER_USER_ID);
  if (value['verifiedAbsent'] !== (value['snapshots'].length === 0)) {
    throw new Error('legacy ActionQueue device review absence receipt is inconsistent');
  }
  if (value['coverage'] !== (value['foreignEvidenceCount'] === 0 ? 'complete' : 'blocked')) {
    throw new Error('legacy ActionQueue device review coverage is inconsistent');
  }
}

export function mergeLegacyActionReviewForOwner(
  current: LegacyActionReviewOwnerEnvelope,
  incoming: LegacyActionReviewOwnerEnvelope,
  expectedOwnerUserId: string,
): LegacyActionReviewRestoreResult {
  assertLegacyActionReviewOwnerEnvelope(current, expectedOwnerUserId);
  assertLegacyActionReviewOwnerEnvelope(incoming, expectedOwnerUserId);
  const currentByKey = new Map(current.snapshots.map(snapshot => [snapshot.storageKey, snapshot]));
  const incomingByKey = new Map(incoming.snapshots.map(snapshot => [snapshot.storageKey, snapshot]));
  const targetSnapshots: LegacyActionReviewRawSnapshot[] = [];
  const preserved: LegacyActionReviewPreservedEvidence[] = [];
  let changed = false;

  for (const currentSnapshot of current.snapshots) {
    if (incomingByKey.has(currentSnapshot.storageKey)) continue;
    targetSnapshots.push(structuredClone(currentSnapshot));
  }

  for (const incomingSnapshot of incoming.snapshots) {
    const currentSnapshot = currentByKey.get(incomingSnapshot.storageKey);
    if (incomingSnapshot.kind === 'archive') {
      if (!currentSnapshot) {
        preserved.push({ storageKey: incomingSnapshot.storageKey, rawValue: incomingSnapshot.rawValue, reason: 'archive' });
        changed = true;
      } else if (currentSnapshot.rawValue !== incomingSnapshot.rawValue) {
        preserved.push({ storageKey: incomingSnapshot.storageKey, rawValue: incomingSnapshot.rawValue, reason: 'archive' });
        changed = true;
      }
      continue;
    }
    if (incomingSnapshot.state === 'damaged') {
      preserved.push({ storageKey: incomingSnapshot.storageKey, rawValue: incomingSnapshot.rawValue, reason: 'damaged' });
      if (currentSnapshot) {
        targetSnapshots.push(structuredClone(currentSnapshot));
        if (currentSnapshot.rawValue !== incomingSnapshot.rawValue) {
          preserved.push({ storageKey: currentSnapshot.storageKey, rawValue: currentSnapshot.rawValue, reason: 'conflict' });
        }
      }
      changed = true;
      continue;
    }
    if (incomingSnapshot.kind !== 'review' || incomingSnapshot.state !== 'parsed') {
      throw new Error('legacy ActionQueue owner restore received an unsupported snapshot');
    }
    if (currentSnapshot?.state === 'parsed') {
      const currentItems = parseLegacyActionReviewItems(JSON.parse(currentSnapshot.rawValue), expectedOwnerUserId);
      const incomingItems = parseLegacyActionReviewItems(JSON.parse(incomingSnapshot.rawValue), expectedOwnerUserId);
      const merged = mergeLegacyActionReviewItems(currentItems, incomingItems, expectedOwnerUserId);
      const rawValue = JSON.stringify(merged);
      targetSnapshots.push({ ...structuredClone(incomingSnapshot), rawValue, state: 'parsed' });
      if (currentSnapshot.rawValue !== incomingSnapshot.rawValue) {
        preserved.push({ storageKey: currentSnapshot.storageKey, rawValue: currentSnapshot.rawValue, reason: 'conflict' });
      }
      if (rawValue !== currentSnapshot.rawValue) changed = true;
    } else {
      targetSnapshots.push(structuredClone(incomingSnapshot));
      if (currentSnapshot) {
        preserved.push({ storageKey: currentSnapshot.storageKey, rawValue: currentSnapshot.rawValue, reason: 'conflict' });
      }
      changed = true;
    }
  }

  return { changed, targetSnapshots, preserved: dedupePreserved(preserved) };
}

export function applyLegacyActionReviewForOwner(
  result: LegacyActionReviewRestoreResult,
  ownerUserId: string,
  storage: Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'> = localStorage,
): void {
  // Preflight the entire target set before any storage mutation. A later damaged
  // target must not leave earlier review keys rewritten.
  for (const snapshot of result.targetSnapshots) {
    const key = parseLegacyActionReviewStorageKey(snapshot.storageKey);
    if (key.kind !== 'review' || key.ownerUserId !== ownerUserId) {
      throw new Error('legacy ActionQueue owner restore key is not an allowed review key');
    }
    if (snapshot.state !== 'parsed') throw new Error('legacy ActionQueue owner restore cannot install damaged review raw');
  }
  if (result.preserved.length > 0) {
    const archiveKey = archiveStorageKey(ownerUserId);
    const existingRaw = storage.getItem(archiveKey);
    if (existingRaw !== null) normalizePreserveArchive(existingRaw, archiveKey);
  }
  for (const snapshot of result.targetSnapshots) {
    storage.setItem(snapshot.storageKey, snapshot.rawValue);
    if (storage.getItem(snapshot.storageKey) !== snapshot.rawValue) {
      throw new Error(`legacy ActionQueue owner review restore read-back failed: ${snapshot.storageKey}`);
    }
  }
  if (result.preserved.length > 0) {
    writeOwnerPreserveArchive(ownerUserId, result.preserved, storage);
  }
}
export function restoreExactLegacyActionReviewForOwner(
  snapshot: LegacyActionReviewOwnerEnvelope,
  ownerUserId: string,
  storage: Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'> = localStorage,
): void {
  assertLegacyActionReviewOwnerEnvelope(snapshot, ownerUserId);
  const archiveKey = archiveStorageKey(ownerUserId);

  // Fail closed on malformed archive bytes BEFORE touching any review key.
  const currentArchiveRaw = storage.getItem(archiveKey);
  const currentArchiveEvidence = currentArchiveRaw === null
    ? []
    : normalizePreserveArchive(currentArchiveRaw, archiveKey);
  const preImageArchive = snapshot.snapshots.find(candidate => candidate.kind === 'archive');
  const preImageArchiveEvidence = preImageArchive === undefined
    ? []
    : normalizePreserveArchive(preImageArchive.rawValue, archiveKey);

  const currentKeys = listLegacyActionReviewStorageKeys(storage)
    .filter(key => {
      const parsed = parseLegacyActionReviewStorageKey(key);
      return parsed.kind === 'review' && parsed.ownerUserId === ownerUserId;
    });
  const targetByKey = new Map(snapshot.snapshots
    .filter(candidate => candidate.kind === 'review')
    .map(candidate => [candidate.storageKey, candidate]));
  for (const candidate of targetByKey.values()) {
    if (candidate.state !== 'parsed') {
      throw new Error('legacy ActionQueue owner marker snapshot contains damaged review raw');
    }
  }
  const preserved: LegacyActionReviewPreservedEvidence[] = [
    ...preImageArchiveEvidence,
    ...currentArchiveEvidence,
  ];
  for (const key of currentKeys) {
    const currentRaw = storage.getItem(key);
    if (currentRaw === null) throw new Error(`legacy ActionQueue review key vanished: ${key}`);
    if (targetByKey.get(key)?.rawValue !== currentRaw) {
      preserved.push({ storageKey: key, rawValue: currentRaw, reason: 'conflict' });
    }
  }
  if (preserved.length > 0) writeOwnerPreserveArchive(ownerUserId, preserved, storage);
  for (const key of currentKeys) {
    if (!targetByKey.has(key)) storage.removeItem(key);
  }
  for (const candidate of targetByKey.values()) {
    if (candidate.state !== 'parsed') throw new Error('legacy ActionQueue owner marker snapshot contains damaged review raw');
    storage.setItem(candidate.storageKey, candidate.rawValue);
    if (storage.getItem(candidate.storageKey) !== candidate.rawValue) {
      throw new Error(`legacy ActionQueue owner review rollback read-back failed: ${candidate.storageKey}`);
    }
  }
}

export function mergeLegacyActionReviewItems(
  current: readonly LegacyActionReviewEvidence[],
  incoming: readonly LegacyActionReviewEvidence[],
  ownerUserId: string,
): LegacyActionReviewItem[] {
  const records: LegacyActionReviewItem[] = [];
  const envelopes = new Map<string, LegacyActionReviewItem>();
  const signatures = new Set<string>();

  const append = (source: LegacyActionReviewEvidence, requireOwner: boolean): void => {
    if (requireOwner && source.ownerUserId !== ownerUserId) {
      throw new Error('legacy ActionQueue review evidence owner mismatch');
    }
    const evidence = stripRetainedVersions(source);
    const signature = evidenceSignature(evidence);
    if (signatures.has(signature)) return;
    signatures.add(signature);
    const envelope = envelopes.get(evidence.action.id);
    if (envelope) {
      envelope.retainedVersions ??= [];
      envelope.retainedVersions.push(evidence);
      return;
    }
    const record: LegacyActionReviewItem = { ...evidence };
    records.push(record);
    envelopes.set(record.action.id, record);
  };

  for (const evidence of flattenLegacyActionReviewEvidence(current)) append(evidence, false);
  for (const evidence of flattenLegacyActionReviewEvidence(incoming)) append(evidence, true);
  return records;
}

/**
 * Iteratively flattens historical retainedVersions into one deduplicated evidence
 * sequence. Each persisted version stays flat; raw preserve entries are never
 * rewritten or recursively wrapped. The visited set bounds cyclic input.
 */
function flattenLegacyActionReviewEvidence(
  entries: readonly LegacyActionReviewEvidence[],
): LegacyActionReviewEvidence[] {
  const flattened: LegacyActionReviewEvidence[] = [];
  const seenSignatures = new Set<string>();
  const visited = new Set<object>();
  const queue: LegacyActionReviewEvidence[] = [...entries];
  for (let index = 0; index < queue.length; index += 1) {
    const entry = queue[index];
    if (!entry || typeof entry !== 'object' || visited.has(entry)) continue;
    visited.add(entry);
    const retainedVersions = (entry as LegacyActionReviewItem).retainedVersions;
    if (Array.isArray(retainedVersions)) {
      for (const version of retainedVersions) queue.push(version);
    }
    const evidence = stripRetainedVersions(entry);
    const signature = evidenceSignature(evidence);
    if (seenSignatures.has(signature)) continue;
    seenSignatures.add(signature);
    flattened.push(evidence);
  }
  return flattened;
}

function stripRetainedVersions(evidence: LegacyActionReviewEvidence): LegacyActionReviewEvidence {
  const { retainedVersions: _retainedVersions, ...flat } = evidence as LegacyActionReviewItem;
  return structuredClone(flat) as LegacyActionReviewEvidence;
}

function archiveStorageKey(ownerUserId: string): string {
  return `${LEGACY_ACTION_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX}${ownerUserId}`;
}

function preserveSignature(item: LegacyActionReviewPreservedEvidence): string {
  return JSON.stringify([item.storageKey, item.rawValue, item.reason]);
}

/**
 * Normalizes archive bytes into flat preserve entries without ever recursing into an entry's
 * rawValue. Sink-shaped arrays are validated entry-by-entry; legacy/opaque arrays are retained
 * verbatim as one archive entry. A stored sink therefore cannot be nested into itself on retry.
 */
function normalizePreserveArchive(
  rawValue: string,
  archiveKey: string,
): LegacyActionReviewPreservedEvidence[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue) as unknown;
  } catch {
    throw new Error('legacy ActionQueue review archive is not valid JSON');
  }
  if (!Array.isArray(parsed)) throw new Error('legacy ActionQueue review archive is not an array');
  if (parsed.length === 0) return [];
  const sinkShaped = parsed.every(candidate => isRecord(candidate) && (
    Object.prototype.hasOwnProperty.call(candidate, 'storageKey')
    || Object.prototype.hasOwnProperty.call(candidate, 'rawValue')
    || Object.prototype.hasOwnProperty.call(candidate, 'reason')
  ));
  if (!sinkShaped) {
    return [{ storageKey: archiveKey, rawValue, reason: 'archive' }];
  }
  return parsed.map(candidate => {
    if (!isRecord(candidate) || typeof candidate['storageKey'] !== 'string'
      || typeof candidate['rawValue'] !== 'string'
      || candidate['reason'] !== 'damaged' && candidate['reason'] !== 'archive' && candidate['reason'] !== 'conflict') {
      throw new Error('legacy ActionQueue review archive contains malformed evidence');
    }
    return structuredClone(candidate) as unknown as LegacyActionReviewPreservedEvidence;
  });
}

function writeOwnerPreserveArchive(
  ownerUserId: string,
  preserved: readonly LegacyActionReviewPreservedEvidence[],
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): void {
  const archiveKey = archiveStorageKey(ownerUserId);
  const existingRaw = storage.getItem(archiveKey);
  const existing = existingRaw === null ? [] : normalizePreserveArchive(existingRaw, archiveKey);
  const signatures = new Set(existing.map(preserveSignature));
  const merged = [...existing];
  for (const item of preserved) {
    let candidates = [item];
    if (item.storageKey === archiveKey && item.reason === 'archive') {
      try {
        candidates = normalizePreserveArchive(item.rawValue, archiveKey);
      } catch {
        // Opaque/legacy bytes are evidence, not a sink to expand: keep the entry verbatim.
        candidates = [item];
      }
    }
    for (const candidate of candidates) {
      const signature = preserveSignature(candidate);
      if (signatures.has(signature)) continue;
      signatures.add(signature);
      merged.push(structuredClone(candidate));
    }
  }
  const serialized = JSON.stringify(merged);
  if (serialized !== existingRaw) {
    storage.setItem(archiveKey, serialized);
  }
  if (storage.getItem(archiveKey) !== serialized) {
    throw new Error(`legacy ActionQueue owner review archive read-back failed: ${archiveKey}`);
  }
}

function readStableStorageSnapshot(
  storage: Pick<Storage, 'length' | 'key' | 'getItem'>,
): CapturedStorageSnapshot {
  const keys = listLegacyActionReviewStorageKeys(storage);
  const values = new Map<string, string>();
  for (const key of keys) {
    const value = storage.getItem(key);
    if (value === null) throw new Error(`legacy ActionQueue review key vanished: ${key}`);
    values.set(key, value);
  }
  const finalKeys = listLegacyActionReviewStorageKeys(storage);
  if (finalKeys.length !== keys.length) throw new Error('legacy ActionQueue review capture changed during scan');
  const finalKeySet = new Set(finalKeys);
  for (const key of keys) {
    if (!finalKeySet.has(key) || storage.getItem(key) !== values.get(key)) {
      throw new Error('legacy ActionQueue review capture changed during scan');
    }
  }
  return { keys, values };
}

function listLegacyActionReviewStorageKeys(storage: Pick<Storage, 'length' | 'key'>): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key && isAllowedLegacyActionReviewStorageKey(key)) keys.push(key);
  }
  return keys;
}

function parseLegacyActionReviewStorageKey(storageKey: string): ParsedStorageKey {
  if ((LEGACY_ACTION_REVIEW_SOURCE_KEYS as readonly string[]).includes(storageKey)) {
    return { kind: 'source', ownerUserId: LEGACY_UNKNOWN_OWNER_USER_ID };
  }
  if (storageKey.startsWith(LEGACY_ACTION_REVIEW_STORAGE_KEY_PREFIX)) {
    return { kind: 'review', ownerUserId: requireStorageKeyOwner(storageKey, LEGACY_ACTION_REVIEW_STORAGE_KEY_PREFIX) };
  }
  if (storageKey.startsWith(LEGACY_ACTION_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX)) {
    return { kind: 'archive', ownerUserId: requireStorageKeyOwner(storageKey, LEGACY_ACTION_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX) };
  }
  throw new Error('legacy ActionQueue review storage key is not allowed');
}

function requireStorageKeyOwner(storageKey: string, prefix: string): string {
  const ownerUserId = storageKey.slice(prefix.length);
  if (!ownerUserId || ownerUserId.includes('.')) return LEGACY_UNKNOWN_OWNER_USER_ID;
  return ownerUserId;
}

function isAllowedLegacyActionReviewStorageKey(storageKey: string): boolean {
  try {
    parseLegacyActionReviewStorageKey(storageKey);
    return true;
  } catch {
    return false;
  }
}

function buildSnapshot(storageKey: string, key: ParsedStorageKey, rawValue: string): LegacyActionReviewRawSnapshot {
  return {
    storageKey,
    ownerUserId: key.ownerUserId,
    kind: key.kind,
    rawValue,
    state: key.kind === 'review'
      ? isParsableLegacyActionReviewValue(rawValue, key.ownerUserId) ? 'parsed' : 'damaged'
      : 'opaque',
  };
}

function assertSnapshotList(
  snapshots: unknown[],
  scope: 'owner' | 'device',
  expectedOwner: string,
): void {
  const keys = new Set<string>();
  for (const candidate of snapshots) {
    if (!isRecord(candidate) || typeof candidate['storageKey'] !== 'string'
      || typeof candidate['ownerUserId'] !== 'string' || typeof candidate['rawValue'] !== 'string'
      || candidate['kind'] !== 'review' && candidate['kind'] !== 'archive' && candidate['kind'] !== 'source'
      || candidate['state'] !== 'parsed' && candidate['state'] !== 'damaged' && candidate['state'] !== 'opaque'
      || keys.has(candidate['storageKey'])) {
      throw new Error('legacy ActionQueue review snapshot is malformed');
    }
    const key = parseLegacyActionReviewStorageKey(candidate['storageKey']);
    if (key.kind !== candidate['kind'] || key.ownerUserId !== candidate['ownerUserId']) {
      throw new Error('legacy ActionQueue review snapshot key/owner/type mismatch');
    }
    if (scope === 'owner' && key.ownerUserId !== expectedOwner) {
      throw new Error('legacy ActionQueue owner review envelope contains foreign/unknown raw');
    }
    if (scope === 'device' && key.ownerUserId !== LEGACY_UNKNOWN_OWNER_USER_ID) {
      throw new Error('legacy ActionQueue device envelope contains foreign owner raw');
    }
    if (key.kind === 'review' && candidate['state'] === 'opaque') {
      throw new Error('legacy ActionQueue review snapshot cannot be opaque');
    }
    if (key.kind !== 'review' && candidate['state'] === 'parsed') {
      throw new Error('legacy ActionQueue non-review snapshot cannot be parsed');
    }
    if (candidate['state'] === 'parsed'
      && !isParsableLegacyActionReviewValue(candidate['rawValue'], candidate['ownerUserId'])) {
      throw new Error('legacy ActionQueue review parsed snapshot does not contain valid evidence');
    }
    keys.add(candidate['storageKey']);
  }
}

function isParsableLegacyActionReviewValue(rawValue: string, ownerUserId: string): boolean {
  try {
    parseLegacyActionReviewItems(JSON.parse(rawValue), ownerUserId);
    return true;
  } catch {
    return false;
  }
}

function parseLegacyActionReviewItems(value: unknown, ownerUserId: string): LegacyActionReviewItem[] {
  if (!Array.isArray(value)) throw new Error('legacy ActionQueue review storage is not an array');
  const items = structuredClone(value) as LegacyActionReviewItem[];
  for (const item of items) assertLegacyActionReviewItemTree(item, ownerUserId);
  return items;
}

/**
 * Historical records may contain retainedVersions on retained children. Validate every descendant
 * iteratively so hostile depth cannot overflow the stack, while preserving the original nested raw
 * for export. Merge-time flattening remains responsible for producing the flat persisted shape.
 */
function assertLegacyActionReviewItemTree(root: LegacyActionReviewItem, ownerUserId: string): void {
  const visited = new Set<object>();
  const queue: Array<{ evidence: LegacyActionReviewEvidence; depth: number }> = [{ evidence: root, depth: 0 }];
  for (let index = 0; index < queue.length; index += 1) {
    const { evidence, depth } = queue[index];
    if (visited.has(evidence)) {
      throw new Error('legacy ActionQueue review storage contains a retained evidence cycle');
    }
    visited.add(evidence);
    if (!isLegacyActionReviewEvidence(evidence)
      || evidence.ownerUserId !== ownerUserId
      || !isPersistedQueuedAction(evidence.action)
      || evidence.action.id !== root.action.id) {
      throw new Error('legacy ActionQueue review storage contains malformed retained versions');
    }
    const retainedVersions = (evidence as unknown as UnknownRecord)['retainedVersions'];
    if (retainedVersions === undefined) continue;
    if (!Array.isArray(retainedVersions) || retainedVersions.length > MAX_LEGACY_REVIEW_RETAINED_NODES) {
      throw new Error('legacy ActionQueue review storage contains malformed retained versions');
    }
    if (depth >= MAX_LEGACY_REVIEW_RETAINED_DEPTH) {
      throw new Error('legacy ActionQueue review storage exceeds retained version depth');
    }
    for (const version of retainedVersions) queue.push({ evidence: version as LegacyActionReviewEvidence, depth: depth + 1 });
    if (queue.length > MAX_LEGACY_REVIEW_RETAINED_NODES) {
      throw new Error('legacy ActionQueue review storage exceeds retained evidence limit');
    }
  }
}

function isLegacyActionReviewEvidence(value: unknown): value is LegacyActionReviewEvidence {
  return isRecord(value) && isRecord(value['action']) && typeof value['action']['id'] === 'string'
    && isLegacyQueueSource(value['source']) && typeof value['capturedAt'] === 'string'
    && typeof value['ownerUserId'] === 'string';
}

function isLegacyQueueSource(value: unknown): value is LegacyQueueSource {
  return value === 'legacy-global-queue' || value === 'legacy-idb-backup';
}

function evidenceSignature(evidence: LegacyActionReviewEvidence): string {
  return legacyActionReviewEvidenceSignature(evidence);
}

function dedupePreserved(
  values: readonly LegacyActionReviewPreservedEvidence[],
): LegacyActionReviewPreservedEvidence[] {
  const seen = new Set<string>();
  return values.filter(value => {
    const signature = preserveSignature(value);
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
}

function isCompleteOwnerCoverage(
  snapshots: readonly LegacyActionReviewRawSnapshot[],
  unknownEvidenceCount: number,
  foreignEvidenceCount: number,
): boolean {
  return unknownEvidenceCount === 0
    && foreignEvidenceCount === 0
    && snapshots.every(snapshot => snapshot.state !== 'damaged');
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is UnknownRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
