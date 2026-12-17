import { sha256HexSync } from '../utils/sha256-sync';
import { createConflictRecordFullFingerprint } from './conflict-evidence-export';
import {
  mergeConflictOperationEvidence,
  mergeConflictRecords,
  resolveConflictOwnerUserId,
  selectPreferredConflictRecord,
  type ConflictRecord,
} from './conflict-storage.helpers';

const SETTLED_CONFLICT_MIRROR_FINGERPRINT_PREFIX = 'conflict-mirror-v1:sha256:';

function normalizeSettledConflictMirrorRecord(record: ConflictRecord): ConflictRecord {
  const normalized = JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
  delete normalized['scopedId'];
  delete normalized['settledMirrorFingerprints'];
  normalized['ownerUserId'] = resolveConflictOwnerUserId(record);
  normalized['acknowledged'] = true;
  normalized['remoteSnapshotFresh'] = record.remoteSnapshotFresh === true;
  return normalized as unknown as ConflictRecord;
}

/** Full canonical JSON used by tombstones created before versioned digest markers. */
export function createLegacySettledConflictMirrorFingerprint(record: ConflictRecord): string {
  return createConflictRecordFullFingerprint(normalizeSettledConflictMirrorRecord(record));
}

function createSettledConflictMirrorFingerprintPair(
  record: ConflictRecord,
): { current: string; legacy: string } {
  const legacy = createLegacySettledConflictMirrorFingerprint(record);
  return {
    current: `${SETTLED_CONFLICT_MIRROR_FINGERPRINT_PREFIX}${sha256HexSync(legacy)}`,
    legacy,
  };
}

/** Fixed-size versioned fingerprint of a source mirror normalized for a settled tombstone. */
export function createSettledConflictMirrorFingerprint(record: ConflictRecord): string {
  return createSettledConflictMirrorFingerprintPair(record).current;
}

function settledMirrorMatches(settledRecord: ConflictRecord, candidate: ConflictRecord): boolean {
  try {
    const candidateFingerprints = createSettledConflictMirrorFingerprintPair(candidate);
    const recordedFingerprints = settledRecord.settledMirrorFingerprints;
    if (Array.isArray(recordedFingerprints)
      && (recordedFingerprints.includes(candidateFingerprints.current)
        || recordedFingerprints.includes(candidateFingerprints.legacy))) {
      return true;
    }
    const settledFingerprints = createSettledConflictMirrorFingerprintPair(settledRecord);
    return settledFingerprints.current === candidateFingerprints.current
      || settledFingerprints.legacy === candidateFingerprints.legacy;
  } catch {
    return false;
  }
}

/**
 * IndexedDB 与 localStorage fallback 是同一冲突的两个观测面。
 * 以较新者为主、另一个仅补充操作证据，避免恢复源互相覆盖。
 * 已确认的 durable 记录不会被同载荷的旧未确认镜像重新打开。
 */
export function mergeConflictStorageSources(
  indexedRecord: ConflictRecord | null,
  fallbackRecord: ConflictRecord | null,
): ConflictRecord | null {
  const settledRecord = indexedRecord?.acknowledged === true
    ? indexedRecord
    : fallbackRecord?.acknowledged === true ? fallbackRecord : null;
  const unsettledRecord = settledRecord === indexedRecord ? fallbackRecord
    : settledRecord === fallbackRecord ? indexedRecord : null;
  if (settledRecord && unsettledRecord && unsettledRecord.acknowledged !== true) {
    if (settledMirrorMatches(settledRecord, unsettledRecord)) {
      return mergeConflictOperationEvidence(
        mergeConflictRecords(settledRecord, {
          ...unsettledRecord,
          acknowledged: true,
          localHandoff: undefined,
        }),
        settledRecord,
        unsettledRecord,
      );
    }
    if (settledRecord === indexedRecord) {
      // A changed fallback is new evidence, not a stale copy: let it reopen even if
      // its timestamp/version would otherwise sort below the settled tombstone.
      return mergeConflictOperationEvidence(
        mergeConflictRecords(settledRecord, unsettledRecord),
        settledRecord,
        unsettledRecord,
      );
    }
  }
  const preferredRecord = selectPreferredConflictRecord(indexedRecord, fallbackRecord);
  if (!indexedRecord || !fallbackRecord || !preferredRecord) {
    return preferredRecord;
  }
  const secondaryRecord = preferredRecord === indexedRecord ? fallbackRecord : indexedRecord;
  return mergeConflictOperationEvidence(
    mergeConflictRecords(secondaryRecord, preferredRecord),
    secondaryRecord,
    preferredRecord,
  );
}
