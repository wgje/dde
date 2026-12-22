import { assertFocusConflictArchiveRecordShape } from './focus-conflict-archive.helpers';
import { getUnsafeTaskWriteFields } from '../utils/task-write-payload-integrity';
import {
  assertLegacyRetryReviewDeviceEnvelope,
  collectLegacyRetryReviewQueueIdentityOverlapErrors,
  collectLegacyRetryReviewValidationErrors,
  isLegacyRetryReviewArchiveMark,
} from './legacy-retry-review-backup.helpers';
import { assertLegacyActionReviewOwnerEnvelope } from './legacy-action-review-backup.helpers';
import { parseLegacyRetryReviewReconcileEvidence } from './legacy-retry-review-reconcile-evidence';
import {
  collectPendingSnapshotJournalValidationErrors,
  collectPendingSnapshotRestoreValidationErrors,
} from './data-safety-pending-snapshot.helpers';

type UnknownRecord = Record<string, unknown>;

export function validateDataSafetyPackageContents(
  value: UnknownRecord,
  schemaVersion: string,
  errors: string[],
): void {
  validateDataSafetyPackageMetadata(value, schemaVersion, errors);
  validateDataSafetyPackageSections(value, errors);
}

function validateDataSafetyPackageMetadata(
  value: UnknownRecord,
  schemaVersion: string,
  errors: string[],
): void {
  if (value['schemaVersion'] !== schemaVersion) {
    errors.push(`schemaVersion must be ${schemaVersion}`);
  }
  if (typeof value['ownerUserId'] !== 'string' || value['ownerUserId'].length === 0) {
    errors.push('ownerUserId is required');
  }
  if (typeof value['exportedAt'] !== 'string' || Number.isNaN(Date.parse(value['exportedAt']))) {
    errors.push('exportedAt must be an ISO timestamp');
  }
}

function validateDataSafetyPackageSections(
  value: UnknownRecord,
  errors: string[],
): void {
  validateDataSafetyLocalData(value['localData'], errors);
  validateDataSafetyLocalState(value['localState'], value['ownerUserId'], errors);
  validateDataSafetySyncSnapshot(value['syncSnapshot'], errors);
  validateDataSafetyReplayPlan(value['replayPlan'], errors);
  validateDataSafetyIntegrity(value['integrity'], value['localState'], errors);
}

function validateDataSafetyLocalData(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('localData is required');
    return;
  }

  const projectIds = validateRestoreRecordArray(value, 'projects', 'id', errors);
  validateRestoreRecordArray(value, 'tasks', 'id', errors);
  validateRestoreRecordArray(value, 'connections', 'id', errors);
  validateRestoreRecordArray(value, 'syncCursors', 'key', errors);
  validateProjectScopedRestoreRecords(value, 'tasks', projectIds, errors);
  validateProjectScopedRestoreRecords(value, 'connections', projectIds, errors);
  if (Array.isArray(value['tasks'])) {
    value['tasks'].forEach((task, index) => {
      if (!isRecord(task) || typeof task['content'] !== 'string') {
        errors.push(`localData.tasks[${index}].content must be a string`);
      }
    });
  }
}

function validateDataSafetyLocalState(
  value: unknown,
  ownerUserId: unknown,
  errors: string[],
): void {
  if (!isRecord(value)) {
    errors.push('localState is required');
    return;
  }

  validateDataSafetyRetryQueue(value['retryQueue'], ownerUserId, errors);
  if (value['legacyRetryReview'] !== undefined) {
    errors.push(...collectLegacyRetryReviewValidationErrors(
      value['legacyRetryReview'],
      ownerUserId,
      'localState.legacyRetryReview',
    ));
    errors.push(...collectLegacyRetryReviewQueueIdentityOverlapErrors(
      value['retryQueue'],
      value['legacyRetryReview'],
    ));
  }
  if (value['legacyRetryReviewArchive'] !== undefined) {
    const marks = value['legacyRetryReviewArchive'];
    if (!Array.isArray(marks) || !marks.every(isLegacyRetryReviewArchiveMark)) {
      errors.push('localState.legacyRetryReviewArchive must contain valid archive marks');
    }
  }
  if (value['legacyRetryReviewReconcileEvidence'] !== undefined) {
    try {
      if (typeof ownerUserId !== 'string') throw new Error('owner is missing');
      parseLegacyRetryReviewReconcileEvidence({ schemaVersion: 1, ownerUserId, records: value['legacyRetryReviewReconcileEvidence'] }, ownerUserId);
    } catch (error) {
      errors.push('localState.legacyRetryReviewReconcileEvidence is invalid: ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (value['legacyRetryReviewDevice'] !== undefined) {
    try {
      assertLegacyRetryReviewDeviceEnvelope(value['legacyRetryReviewDevice']);
    } catch (error) {
      errors.push(`localState.legacyRetryReviewDevice is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  validateDataSafetyLegacyActionReview(value['legacyActionReview'], errors, ownerUserId);
  validateDataSafetyActionQueue(value['actionQueue'], errors);
  validateArray(value, 'deadLetters', errors);
  if (value['focusConflictArchives'] !== undefined && value['focusConflictArchives'] !== null) {
    try {
      if (typeof ownerUserId !== 'string') throw new Error('archive owner is missing');
      assertFocusConflictArchiveRecordShape(value['focusConflictArchives'], ownerUserId);
    } catch {
      errors.push('localState.focusConflictArchives must contain valid owner-scoped inspect-only archives');
    }
  }
  validateArray(value, 'conflicts', errors);
  validateDataSafetyPendingSnapshots(value['offlineSnapshots'], ownerUserId, errors);
}


function validateDataSafetyLegacyActionReview(value: unknown, errors: string[], ownerUserId: unknown): void {
  if (value === undefined) return;
  try {
    if (typeof ownerUserId !== 'string' || ownerUserId.length === 0) {
      errors.push('localState.legacyActionReview requires package ownerUserId');
      return;
    }
    assertLegacyActionReviewOwnerEnvelope(value, ownerUserId);
  } catch (error) {
    errors.push(`localState.legacyActionReview is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateDataSafetyActionQueue(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('actionQueue must be an array');
    return;
  }

  value.forEach((item, index) => {
    const prefix = `localState.actionQueue[${index}]`;
    if (!isRecord(item)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    for (const field of ['id', 'operationId', 'entityType', 'entityId'] as const) {
      if (!readString(item[field])) errors.push(`${prefix}.${field} is required`);
    }
    if (item['type'] !== 'create' && item['type'] !== 'update' && item['type'] !== 'delete') {
      errors.push(`${prefix}.type must be create, update, or delete`);
    }
    const payload = item['payload'];
    if (!isRecord(payload)) {
      errors.push(`${prefix}.payload must be an object`);
    } else if (item['entityType'] === 'task'
      && (item['type'] === 'create' || item['type'] === 'update')) {
      validateTaskWritePayload(payload['task'], `${prefix}.payload.task`, errors);
    }
    if (item['entityType'] === 'project' && isRecord(payload) && payload['writePlan'] !== undefined) {
      validateProjectSaveWritePlan(payload['writePlan'], `${prefix}.payload.writePlan`, errors);
    }
    if (readNumber(item['timestamp']) === undefined) {
      errors.push(`${prefix}.timestamp must be a finite number`);
    }
    if (!Number.isInteger(item['retryCount']) || (item['retryCount'] as number) < 0) {
      errors.push(`${prefix}.retryCount must be a non-negative integer`);
    }
  });
}

function validateProjectSaveWritePlan(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) { errors.push(prefix + ' must be an object'); return; }
  const arrays = ['taskUpsertIds','taskDeleteIds','connectionUpsertIds','connectionDeleteIds'] as const;
  for (const key of arrays) {
    const entries = value[key];
    if (!Array.isArray(entries) || entries.some(item => typeof item !== 'string' || item.length === 0 || entries.indexOf(item) !== entries.lastIndexOf(item))) errors.push(prefix + '.' + key + ' must be a unique non-empty string array');
  }
  const intents = value['taskWriteIntents'];
  const allowed = new Set(['task_text_update','task_attachment_update','task_structure_update','task_soft_delete','task_full_upsert']);
  if (!isRecord(intents)) errors.push(prefix + '.taskWriteIntents must be an object');
  else for (const [id, intent] of Object.entries(intents)) if (!Array.isArray(value['taskUpsertIds']) || !value['taskUpsertIds'].includes(id) || typeof intent !== 'string' || !allowed.has(intent)) errors.push(prefix + '.taskWriteIntents contains an invalid task intent');
}

function validateDataSafetyRetryQueue(
  value: unknown,
  ownerUserId: unknown,
  errors: string[],
): void {
  if (!Array.isArray(value)) {
    errors.push('retryQueue must be an array');
    return;
  }

  value.forEach((item, index) => {
    const prefix = `localState.retryQueue[${index}]`;
    if (!isRecord(item)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    for (const field of ['id', 'operationId', 'sourceUserId', 'type', 'operation'] as const) {
      if (!readString(item[field])) errors.push(`${prefix}.${field} is required`);
    }
    if (readString(item['sourceUserId'])
      && readString(ownerUserId)
      && item['sourceUserId'] !== ownerUserId) {
      errors.push(`${prefix}.sourceUserId must match ownerUserId`);
    }
    const data = item['data'];
    if (!isRecord(data) || !readString(data['id'])) {
      errors.push(`${prefix}.data.id is required`);
    }
    if (isRecord(data) && item['type'] === 'task' && item['operation'] === 'upsert') {
      validateTaskWritePayload(data, `${prefix}.data`, errors);
    }
    if (!Number.isInteger(item['retryCount']) || (item['retryCount'] as number) < 0) {
      errors.push(`${prefix}.retryCount must be a non-negative integer`);
    }
    if (readNumber(item['createdAt']) === undefined) {
      errors.push(`${prefix}.createdAt must be a finite number`);
    }
  });
}

function validateTaskWritePayload(
  value: unknown,
  prefix: string,
  errors: string[],
): void {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }

  for (const field of getUnsafeTaskWriteFields(value)) {
    errors.push(`${prefix}.${field} must be a valid task write field`);
  }
}

function validateDataSafetyPendingSnapshots(
  offlineSnapshots: unknown,
  ownerUserId: unknown,
  errors: string[],
): void {
  if (!isRecord(offlineSnapshots)) return;
  const owner = typeof ownerUserId === 'string' ? ownerUserId : '';
  errors.push(...collectPendingSnapshotRestoreValidationErrors(owner, offlineSnapshots['pendingWrites']));
  errors.push(...collectPendingSnapshotJournalValidationErrors(owner, offlineSnapshots['pendingJournal']));
}

function validateDataSafetySyncSnapshot(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('syncSnapshot is required');
    return;
  }

  if (!isRecord(value['syncState'])) {
    errors.push('syncSnapshot.syncState is required');
  }
}

function validateDataSafetyIntegrity(value: unknown, localState: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('integrity is required');
    return;
  }

  if (typeof value['checksum'] !== 'string') {
    errors.push('integrity.checksum is required');
  }
  if (isRecord(localState) && localState['legacyActionReview'] !== undefined) {
    const tableCounts = value['tableCounts'];
    const review = localState['legacyActionReview'];
    const count = isRecord(review) && Array.isArray(review['snapshots']) ? review['snapshots'].length : -1;
    if (count < 0 || count > 0 && (!isRecord(tableCounts) || tableCounts['legacyActionReview'] !== count)) {
      errors.push('integrity.tableCounts.legacyActionReview must match localState.legacyActionReview');
    }
  }

  if (isRecord(localState) && localState['legacyRetryReview'] !== undefined) {
    const tableCounts = value['tableCounts'];
    const reviewItems = localState['legacyRetryReview'];
    if (!Array.isArray(reviewItems)) {
      errors.push('integrity.tableCounts.legacyRetryReview must match localState.legacyRetryReview');
    } else if (reviewItems.length > 0
      && (!isRecord(tableCounts) || tableCounts['legacyRetryReview'] !== reviewItems.length)) {
      errors.push('integrity.tableCounts.legacyRetryReview must match localState.legacyRetryReview');
    }
  }

  if (isRecord(localState) && localState['legacyRetryReviewDevice'] !== undefined) {
    const tableCounts = value['tableCounts'];
    const device = localState['legacyRetryReviewDevice'];
    const count = isRecord(device) && Array.isArray(device['snapshots']) ? device['snapshots'].length : -1;
    if (count < 0 || count > 0 && (!isRecord(tableCounts) || tableCounts['legacyRetryReviewDevice'] !== count)) {
      errors.push('integrity.tableCounts.legacyRetryReviewDevice must match localState.legacyRetryReviewDevice');
    }
  }
}

function validateDataSafetyReplayPlan(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('replayPlan is required');
    return;
  }

  validateArray(value, 'steps', errors);
  if (!isRecord(value['summary'])) {
    errors.push('replayPlan.summary is required');
  }
  if (typeof value['idempotencyKey'] !== 'string') {
    errors.push('replayPlan.idempotencyKey is required');
  }
}

function validateArray(record: UnknownRecord, key: string, errors: string[]): void {
  if (!Array.isArray(record[key])) {
    errors.push(`${key} must be an array`);
  }
}

function validateRestoreRecordArray(
  record: UnknownRecord,
  key: string,
  identifierKey: 'id' | 'key',
  errors: string[],
): Set<string> {
  const identifiers = new Set<string>();
  validateArray(record, key, errors);
  if (!Array.isArray(record[key])) return identifiers;
  record[key].forEach((value, index) => {
    if (!isRecord(value)
      || typeof value[identifierKey] !== 'string'
      || value[identifierKey].length === 0) {
      errors.push(`localData.${key}[${index}].${identifierKey} is required`);
      return;
    }
    identifiers.add(value[identifierKey]);
  });
  return identifiers;
}

function validateProjectScopedRestoreRecords(
  record: UnknownRecord,
  key: 'tasks' | 'connections',
  projectIds: ReadonlySet<string>,
  errors: string[],
): void {
  const values = record[key];
  if (!Array.isArray(values)) return;

  values.forEach((value, index) => {
    if (!isRecord(value)) return;
    const projectId = readString(value['projectId']);
    if (!projectId) {
      errors.push(`localData.${key}[${index}].projectId is required`);
      return;
    }
    if (!projectIds.has(projectId)) {
      errors.push(`localData.${key}[${index}].projectId must reference localData.projects`);
    }
  });
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is UnknownRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
