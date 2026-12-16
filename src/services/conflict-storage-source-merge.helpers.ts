import {
  createProjectConflictRecordFingerprint,
  mergeConflictOperationEvidence,
  mergeConflictRecords,
  selectPreferredConflictRecord,
  type ConflictRecord,
} from './conflict-storage.helpers';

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
  // An acknowledged durable record must not be reopened by an identical unacknowledged mirror.
  if (settledRecord && unsettledRecord && unsettledRecord.acknowledged !== true
    && createProjectConflictRecordFingerprint(settledRecord)
      === createProjectConflictRecordFingerprint(unsettledRecord)) {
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
