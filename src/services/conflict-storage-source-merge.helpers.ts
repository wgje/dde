import {
  mergeConflictOperationEvidence,
  mergeConflictRecords,
  selectPreferredConflictRecord,
  type ConflictRecord,
} from './conflict-storage.helpers';

/**
 * IndexedDB 与 localStorage fallback 是同一冲突的两个观测面。
 * 以较新者为主、另一个仅补充操作证据，避免恢复源互相覆盖。
 */
export function mergeConflictStorageSources(
  indexedRecord: ConflictRecord | null,
  fallbackRecord: ConflictRecord | null,
): ConflictRecord | null {
  const preferredRecord = selectPreferredConflictRecord(indexedRecord, fallbackRecord);
  if (!indexedRecord || !fallbackRecord) {
    return preferredRecord ? mergeConflictRecords(null, preferredRecord) : null;
  }
  if (!preferredRecord) return null;
  const secondaryRecord = preferredRecord === indexedRecord ? fallbackRecord : indexedRecord;
  return mergeConflictOperationEvidence(
    mergeConflictRecords(secondaryRecord, preferredRecord),
    secondaryRecord,
    preferredRecord,
  );
}
