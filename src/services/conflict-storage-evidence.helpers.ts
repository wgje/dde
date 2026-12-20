import type { ConflictRecord, DeferredConflictSnapshot, OperationConflictRecord } from './conflict-storage.helpers';

export function toDeferredConflictSnapshot(
  existingRecord: ConflictRecord,
  incomingRecord: ConflictRecord,
): DeferredConflictSnapshot | null {
  if (sameDeferredSnapshot(existingRecord, incomingRecord)) return null;
  return {
    conflictedAt: incomingRecord.conflictedAt,
    localProject: incomingRecord.localProject,
    remoteProject: incomingRecord.remoteProject,
    remoteSnapshotFresh: incomingRecord.remoteSnapshotFresh,
    localVersion: incomingRecord.localVersion,
    remoteVersion: incomingRecord.remoteVersion,
    pendingTaskDeleteIds: incomingRecord.pendingTaskDeleteIds ?? existingRecord.pendingTaskDeleteIds,
    pendingTaskDeleteBaseUpdatedAtMap: incomingRecord.pendingTaskDeleteBaseUpdatedAtMap
      ?? existingRecord.pendingTaskDeleteBaseUpdatedAtMap,
    conflictedFields: incomingRecord.conflictedFields ?? existingRecord.conflictedFields,
    fieldConflicts: incomingRecord.fieldConflicts ?? existingRecord.fieldConflicts,
  };
}

/** 快照、版本与待删意图都没变时不产生新证据。 */
function sameDeferredSnapshot(existingRecord: ConflictRecord, incomingRecord: ConflictRecord): boolean {
  const incomingDeletes = incomingRecord.pendingTaskDeleteIds ?? existingRecord.pendingTaskDeleteIds ?? [];
  const incomingBaselines = incomingRecord.pendingTaskDeleteBaseUpdatedAtMap
    ?? existingRecord.pendingTaskDeleteBaseUpdatedAtMap ?? {};
  return stableStringify(existingRecord.localProject) === stableStringify(incomingRecord.localProject)
    && stableStringify(existingRecord.remoteProject ?? null)
      === stableStringify(incomingRecord.remoteProject ?? null)
    && stableStringify(existingRecord.pendingTaskDeleteIds ?? []) === stableStringify(incomingDeletes)
    && stableStringify(existingRecord.pendingTaskDeleteBaseUpdatedAtMap ?? {})
      === stableStringify(incomingBaselines)
    && incomingRecord.localVersion === existingRecord.localVersion
    && (incomingRecord.remoteVersion ?? existingRecord.remoteVersion ?? null)
      === (existingRecord.remoteVersion ?? null);
}

export function mergeDeferredConflictSnapshots(
  ...sources: Array<DeferredConflictSnapshot | DeferredConflictSnapshot[] | null | undefined>
): DeferredConflictSnapshot[] | undefined {
  const snapshots = new Map<string, DeferredConflictSnapshot>();
  for (const snapshot of sources.flatMap(source => (
    source === null || source === undefined ? [] : Array.isArray(source) ? source : [source]
  ))) {
    // Observation time is metadata, not a new project payload.
    const { conflictedAt: _observedAt, ...content } = snapshot;
    const key = stableStringify(content);
    const previous = snapshots.get(key);
    if (!previous || previous.conflictedAt <= snapshot.conflictedAt) snapshots.set(key, snapshot);
  }
  if (snapshots.size === 0) return undefined;
  // 按到达顺序（sources 为旧->新）稳定升序排列，仅折叠完全相同的重复观测，不截断不同内容的恢复证据。
  // 不能按内容哈希重排：同时间戳的快照会因此颠倒新旧，导致“最新证据”取错。
  return Array.from(snapshots.values())
    .sort((left, right) => left.conflictedAt.localeCompare(right.conflictedAt));
}

export function getLatestDeferredConflictSnapshot(
  record: ConflictRecord,
): DeferredConflictSnapshot | undefined {
  return [...(record.deferredConflictSnapshots ?? [])]
    .sort((left, right) => left.conflictedAt.localeCompare(right.conflictedAt))
    .at(-1);
}

export function hasDeferredConflictEvidence(record: ConflictRecord): boolean {
  return (record.deferredOperationConflicts?.length ?? 0) > 0
    || (record.deferredConflictSnapshots?.length ?? 0) > 0;
}

export function mergeDeferredOperationConflicts(
  ...sources: Array<OperationConflictRecord[] | undefined>
): OperationConflictRecord[] | undefined {
  const conflicts = new Map<string, OperationConflictRecord>();
  for (const conflict of sources.flatMap(source => source ?? [])) {
    // 同一 operation 的不同内容属于不同证据，不能被后一条静默覆盖。
    conflicts.set(`${getOperationConflictStorageKey(conflict)}|${stableStringify(conflict)}`, conflict);
  }
  if (conflicts.size === 0) return undefined;
  return Array.from(conflicts.values()).sort((left, right) => {
    const timeOrder = left.conflictedAt.localeCompare(right.conflictedAt);
    return timeOrder || getOperationConflictStorageKey(left).localeCompare(getOperationConflictStorageKey(right));
  });
}

export function collectNovelOperationEvidence(
  primary: OperationConflictRecord[] | undefined,
  candidates: OperationConflictRecord[] | undefined,
): OperationConflictRecord[] {
  if (!candidates?.length) return [];
  const frozen = new Map(
    (primary ?? []).map(conflict => [getOperationConflictStorageKey(conflict), stableStringify(conflict)]),
  );
  // 同一 operation、新内容也是新证据：指纹不能改，但证据也不能丢。
  return candidates.filter(conflict => (
    frozen.get(getOperationConflictStorageKey(conflict)) !== stableStringify(conflict)
  ));
}

export function getOperationConflictStorageKey(conflict: OperationConflictRecord): string {
  // 按 operationId 区分每次尝试：同一 actionId 下不同 operationId 是不同证据。
  // 此键同时决定指纹里 operationConflicts 的排序，必须与已持久化指纹保持一致。
  if (conflict.operationId) return `operation:${conflict.operationId}`;
  if (conflict.actionId) return `action:${conflict.actionId}`;
  return `${conflict.entityType}:${conflict.entityId}:${conflict.actionType}:${conflict.conflictedAt}`;
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort()
      .map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}
