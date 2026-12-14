export const LEGACY_RETRY_REVIEW_STORAGE_KEY_PREFIX = 'nanoflow.retry-queue.legacy-review.';

type UnknownRecord = Record<string, unknown>;

export interface LegacyRetryReviewBackupItem extends UnknownRecord {
  item: UnknownRecord & {
    id: string;
    operationId: string;
    sourceUserId: string;
    type: string;
    operation: string;
    data: UnknownRecord & { id: string };
  };
  reason: string;
  quarantinedAt: string;
  ownerUserId: string;
}

export function collectLegacyRetryReviewValidationErrors(value: unknown, ownerUserId: unknown, prefix = 'legacyRetryReview'): string[] {
  const errors = collectLegacyRetryReviewBaseValidationErrors(value, ownerUserId, prefix);
  if (!Array.isArray(value)) return errors;
  for (const [index, candidate] of value.entries()) {
    if (!isRecord(candidate) || candidate['retainedVersions'] === undefined) continue;
    const label = `${prefix}[${index}].retainedVersions`;
    const versions = candidate['retainedVersions'];
    if (!Array.isArray(versions)) { errors.push(`${label} must be an array`); continue; }
    for (const [versionIndex, version] of versions.entries()) {
      errors.push(...collectLegacyRetryReviewBaseValidationErrors([version], ownerUserId, `${label}[${versionIndex}]`));
      if (!isRecord(version)) continue;
      if (version['retainedVersions'] !== undefined) errors.push(`${label} must be flat`);
      if (isRecord(version['item']) && isRecord(candidate['item']) && version['item']['id'] !== candidate['item']['id']) errors.push(`${label} queue id must match`);
    }
  }
  if (errors.length === 0) {
    errors.push(...collectLegacyRetryReviewOperationIdentityErrors(value as LegacyRetryReviewBackupItem[], prefix));
  }
  return errors;
}

/** Index every evidence version, not only the current envelope. Payload changes remain evidence. */
function collectLegacyRetryReviewOperationIdentityErrors(
  items: LegacyRetryReviewBackupItem[],
  prefix: string,
  byOperationId = new Map<string, string>(),
): string[] {
  const errors: string[] = [];
  for (const [index, envelope] of items.entries()) {
    const versions = [envelope, ...(Array.isArray(envelope['retainedVersions'])
      ? envelope['retainedVersions'] as LegacyRetryReviewBackupItem[] : [])];
    for (const version of versions) {
      const item = version.item;
      const entityIdentity = JSON.stringify([
        item.sourceUserId, version.ownerUserId, item.type, item.data.id, item['projectId'] ?? null,
      ]);
      // The live quarantine writer keeps later evidence under the original queue ID.
      // An operation ID, however, may never alias another queue/owner/entity/project/verb.
      const identity = JSON.stringify([item.id, entityIdentity, item.operation]);
      const existing = byOperationId.get(item.operationId);
      if (existing !== undefined && existing !== identity) {
        errors.push(`${prefix}[${index}] operation identity conflict`);
      } else {
        byOperationId.set(item.operationId, identity);
      }
    }
  }
  return errors;
}

function collectLegacyRetryReviewBaseValidationErrors(
  value: unknown,
  ownerUserId: unknown,
  prefix = 'legacyRetryReview',
): string[] {
  const errors: string[] = [];
  if (!Array.isArray(value)) {
    errors.push(`${prefix} must be an array`);
    return errors;
  }

  const expectedOwner = nonEmptyString(ownerUserId);
  const seenIds = new Set<string>();
  const seenOperationIds = new Set<string>();
  value.forEach((candidate, index) => {
    const itemPrefix = `${prefix}[${index}]`;
    if (!isRecord(candidate)) {
      errors.push(`${itemPrefix} must be an object`);
      return;
    }

    const recordOwner = nonEmptyString(candidate['ownerUserId']);
    if (!recordOwner || !expectedOwner || recordOwner !== expectedOwner) {
      errors.push(`${itemPrefix}.ownerUserId must match ownerUserId`);
    }
    if (!nonEmptyString(candidate['reason'])) {
      errors.push(`${itemPrefix}.reason is required`);
    }
    const quarantinedAt = nonEmptyString(candidate['quarantinedAt']);
    if (!quarantinedAt || Number.isNaN(Date.parse(quarantinedAt))) {
      errors.push(`${itemPrefix}.quarantinedAt must be a timestamp`);
    }

    const queueItem = candidate['item'];
    if (!isRecord(queueItem)) {
      errors.push(`${itemPrefix}.item must be an object`);
      return;
    }
    const id = nonEmptyString(queueItem['id']);
    const operationId = nonEmptyString(queueItem['operationId']);
    const sourceUserId = nonEmptyString(queueItem['sourceUserId']);
    if (!id) errors.push(`${itemPrefix}.item.id is required`);
    if (!operationId) errors.push(`${itemPrefix}.item.operationId is required`);
    if (!sourceUserId) errors.push(`${itemPrefix}.item.sourceUserId is required`);
    if (!expectedOwner || sourceUserId !== expectedOwner) {
      errors.push(`${itemPrefix}.item.sourceUserId must match ownerUserId`);
    }
    if (!nonEmptyString(queueItem['type'])) {
      errors.push(`${itemPrefix}.item.type is required`);
    }
    if (!nonEmptyString(queueItem['operation'])) {
      errors.push(`${itemPrefix}.item.operation is required`);
    }
    const data = queueItem['data'];
    if (!isRecord(data) || !nonEmptyString(data['id'])) {
      errors.push(`${itemPrefix}.item.data.id is required`);
    }

    if (id && seenIds.has(id)) errors.push(`${itemPrefix}.item.id must be unique`);
    if (operationId && seenOperationIds.has(operationId)) {
      errors.push(`${itemPrefix}.item.operationId must be unique`);
    }
    if (id) seenIds.add(id);
    if (operationId) seenOperationIds.add(operationId);
  });

  return errors;
}

export function collectLegacyRetryReviewQueueIdentityOverlapErrors(
  retryQueue: unknown,
  reviewItems: unknown,
  prefix = 'localState.legacyRetryReview',
): string[] {
  if (!Array.isArray(retryQueue) || !Array.isArray(reviewItems)) return [];
  const retryIds = new Set<string>();
  const retryOperationIds = new Set<string>();
  for (const item of retryQueue) {
    if (!isRecord(item)) continue;
    const id = nonEmptyString(item['id']);
    const operationId = nonEmptyString(item['operationId']);
    if (id) retryIds.add(id);
    if (operationId) retryOperationIds.add(operationId);
  }

  const errors: string[] = [];
  const allReviewItems = reviewItems.flatMap(reviewItem => isRecord(reviewItem) && Array.isArray(reviewItem['retainedVersions'])
    ? [reviewItem, ...reviewItem['retainedVersions']] : [reviewItem]);
  allReviewItems.forEach((reviewItem, index) => {
    if (!isRecord(reviewItem) || !isRecord(reviewItem['item'])) return;
    const id = nonEmptyString(reviewItem['item']['id']);
    const operationId = nonEmptyString(reviewItem['item']['operationId']);
    if (id && retryIds.has(id)) {
      errors.push(`${prefix}[${index}].item.id also appears in localState.retryQueue`);
    }
    if (operationId && retryOperationIds.has(operationId)) {
      errors.push(`${prefix}[${index}].item.operationId also appears in localState.retryQueue`);
    }
  });
  return errors;
}

export function parseLegacyRetryReviewItems(
  value: unknown,
  ownerUserId: string,
  prefix = 'legacyRetryReview',
): LegacyRetryReviewBackupItem[] {
  const errors = collectLegacyRetryReviewValidationErrors(value, ownerUserId, prefix);
  if (errors.length > 0) {
    throw new Error(`legacy retry review is invalid: ${errors.join('; ')}`);
  }
  return (value as LegacyRetryReviewBackupItem[]).map(item => ({
    ...item,
    item: { ...item.item, data: { ...item.item.data } },
  }));
}

export function parseLegacyRetryReviewStorageValue(
  value: string | null,
  ownerUserId: string,
): LegacyRetryReviewBackupItem[] {
  if (value === null) return [];
  try {
    return parseLegacyRetryReviewItems(
      JSON.parse(value) as unknown,
      ownerUserId,
      'legacyRetryReview storage',
    );
  } catch (error) {
    throw new Error(`legacy retry review storage is invalid: ${formatError(error)}`);
  }
}

function reviewEvidenceIdentity(value: unknown): string {
  if (!isRecord(value)) return JSON.stringify(value);
  const keys = new Set<string>();
  const pending: unknown[] = [{ item: value['item'], reason: value['reason'], ownerUserId: value['ownerUserId'] }];
  const evidence = pending[0];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry && typeof entry === 'object' && !visited.has(entry)) {
      visited.add(entry);
      for (const [key, item] of Object.entries(entry)) { keys.add(key); pending.push(item); }
    }
  }
  return JSON.stringify(evidence, [...keys].sort());
}
export function mergeLegacyRetryReviewItems(
  currentItems: unknown,
  incomingItems: unknown,
  ownerUserId: string,
): LegacyRetryReviewBackupItem[] {
  const current = parseLegacyRetryReviewItems(currentItems, ownerUserId, 'current legacyRetryReview');
  const incoming = parseLegacyRetryReviewItems(incomingItems, ownerUserId, 'backup legacyRetryReview');
  const operationIdentities = new Map<string, string>();
  collectLegacyRetryReviewOperationIdentityErrors(current, 'current legacyRetryReview', operationIdentities);
  if (collectLegacyRetryReviewOperationIdentityErrors(incoming, 'backup legacyRetryReview', operationIdentities).length > 0) {
    throw new Error('legacy retry review identity conflict');
  }
  const byId = new Map(current.map(item => [item.item.id, item]));

  for (const item of incoming) {
    const existingById = byId.get(item.item.id);
    if (existingById) {
      const versions = Array.isArray(existingById['retainedVersions']) ? [...existingById['retainedVersions']] : [];
      const { retainedVersions: _versions, ...incomingBase } = item;
      const incomingVersions = [incomingBase, ...(Array.isArray(item['retainedVersions']) ? item['retainedVersions'] : [])];
      const evidenceIdentities = new Set([existingById, ...versions].map(reviewEvidenceIdentity));
      for (const version of incomingVersions) {
        const identity = reviewEvidenceIdentity(version);
        if (!evidenceIdentities.has(identity)) {
          evidenceIdentities.add(identity);
          versions.push(version);
        }
      }
      if (versions.length > 0) existingById['retainedVersions'] = versions;
    }
    if (!existingById) {
      byId.set(item.item.id, item);
      current.push(item);
    }
  }

  return current;
}

export function ownerScopedLegacyRetryReviewStorageKey(ownerUserId: string): string {
  return `${LEGACY_RETRY_REVIEW_STORAGE_KEY_PREFIX}${ownerUserId}`;
}

export function readOwnerScopedLegacyRetryReviewStorageValue(ownerUserId: string): string | null {
  if (typeof localStorage === 'undefined') {
    return null;
  }
  try {
    return localStorage.getItem(ownerScopedLegacyRetryReviewStorageKey(ownerUserId));
  } catch (error) {
    throw new Error(`legacy retry review localStorage read failed: ${formatError(error)}`);
  }
}

export function writeOwnerScopedLegacyRetryReviewItems(
  ownerUserId: string,
  items: unknown,
): void {
  const validated = parseLegacyRetryReviewItems(items, ownerUserId);
  if (typeof localStorage === 'undefined') {
    if (validated.length === 0) return;
    throw new Error('legacy retry review localStorage is unavailable');
  }
  const key = ownerScopedLegacyRetryReviewStorageKey(ownerUserId);
  if (validated.length === 0) {
    localStorage.removeItem(key);
    return;
  }
  localStorage.setItem(key, JSON.stringify(validated));
}

export function restoreOwnerScopedLegacyRetryReviewArchiveStorageValue(
  ownerUserId: string,
  value: string | null | undefined,
): void {
  if (value === undefined) return;
  if (value !== null) parseLegacyRetryReviewArchiveStorageValue(value, ownerUserId);
  if (typeof localStorage === 'undefined') {
    if (value === null) return;
    throw new Error('legacy retry review archive localStorage is unavailable');
  }
  const key = ownerScopedLegacyRetryReviewArchiveStorageKey(ownerUserId);
  if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
}
export function restoreOwnerScopedLegacyRetryReviewStorageValue(
  ownerUserId: string,
  value: string | null | undefined,
): void {
  if (value === undefined) return;
  if (value !== null) parseLegacyRetryReviewStorageValue(value, ownerUserId);
  if (typeof localStorage === 'undefined') {
    if (value === null) return;
    throw new Error('legacy retry review localStorage is unavailable');
  }
  const key = ownerScopedLegacyRetryReviewStorageKey(ownerUserId);
  if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
}

function isRecord(value: unknown): value is UnknownRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ==================== 归档标记（非破坏性 overlay） ====================
//
// 归档不改写活动隔离记录本身（原始字节永久保留），只追加“已归档”标记。
// 计数与核对列表按 evidenceDigest 排除精确匹配的标记；多标签页追加的
// 新证据因此永远不会被归档写入覆盖。

export const LEGACY_RETRY_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX = 'nanoflow.retry-queue.legacy-review-archive.';
export const LEGACY_RETRY_REVIEW_EXPORT_STORAGE_KEY_PREFIX = 'nanoflow.retry-queue.legacy-review-export.';
const LEGACY_RETRY_REVIEW_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const LEGACY_RETRY_REVIEW_ARCHIVE_SCHEMA_VERSION = 1;
const LEGACY_RETRY_REVIEW_ARCHIVE_MAX_MARKS = 500;

export interface LegacyRetryReviewArchiveMark {
  evidenceDigest: string;
  operationId: string;
  id: string;
  reason: string;
  quarantinedAt: string;
  archivedAt: string;
  exportToken: string;
  exportedAt: string;
}

export function ownerScopedLegacyRetryReviewArchiveStorageKey(ownerUserId: string): string {
  return `${LEGACY_RETRY_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX}${ownerUserId}`;
}

export function ownerScopedLegacyRetryReviewExportStorageKey(ownerUserId: string): string {
  return `${LEGACY_RETRY_REVIEW_EXPORT_STORAGE_KEY_PREFIX}${ownerUserId}`;
}

export function isLegacyRetryReviewArchiveMark(value: unknown): value is LegacyRetryReviewArchiveMark {
  if (!isPlainRecord(value)) return false;
  return typeof value['evidenceDigest'] === 'string'
    && LEGACY_RETRY_REVIEW_DIGEST_PATTERN.test(value['evidenceDigest'])
    && typeof value['operationId'] === 'string' && value['operationId'].length > 0
    && typeof value['id'] === 'string' && value['id'].length > 0
    && typeof value['reason'] === 'string'
    && typeof value['quarantinedAt'] === 'string'
    && typeof value['archivedAt'] === 'string'
    && typeof value['exportToken'] === 'string' && value['exportToken'].length > 0
    && typeof value['exportedAt'] === 'string';
}

/**
 * 严格解析 owner 归档标记存储。null/缺失 → []；任何格式错误 → throw（fail-closed，
 * 避免导出时静默遗漏证据）。
 */
export function parseLegacyRetryReviewArchiveStorageValue(
  raw: string | null,
  ownerUserId: string,
): LegacyRetryReviewArchiveMark[] {
  if (raw === null || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`legacy retry review archive is not JSON for ${ownerUserId}`);
  }
  if (!isPlainRecord(parsed)
    || parsed['schemaVersion'] !== LEGACY_RETRY_REVIEW_ARCHIVE_SCHEMA_VERSION
    || !Array.isArray(parsed['marks'])) {
    throw new Error(`legacy retry review archive envelope is invalid for ${ownerUserId}`);
  }
  const marks = parsed['marks'];
  if (!marks.every(isLegacyRetryReviewArchiveMark)) {
    throw new Error(`legacy retry review archive contains invalid marks for ${ownerUserId}`);
  }
  return marks as LegacyRetryReviewArchiveMark[];
}

export function serializeLegacyRetryReviewArchiveMarks(
  marks: readonly LegacyRetryReviewArchiveMark[],
): string {
  return JSON.stringify({
    schemaVersion: LEGACY_RETRY_REVIEW_ARCHIVE_SCHEMA_VERSION,
    marks,
  });
}

/** 合并标记（按 evidenceDigest 去重）；超出容量时保留最新，拒绝静默丢弃。 */
export function mergeLegacyRetryReviewArchiveMarks(
  current: readonly LegacyRetryReviewArchiveMark[],
  incoming: readonly LegacyRetryReviewArchiveMark[],
): { marks: LegacyRetryReviewArchiveMark[]; overflow: boolean } {
  const byDigest = new Map<string, LegacyRetryReviewArchiveMark>();
  for (const mark of current) byDigest.set(mark.evidenceDigest, mark);
  for (const mark of incoming) {
    if (!byDigest.has(mark.evidenceDigest)) byDigest.set(mark.evidenceDigest, mark);
  }
  const merged = [...byDigest.values()];
  const overflow = merged.length > LEGACY_RETRY_REVIEW_ARCHIVE_MAX_MARKS;
  return {
    marks: overflow ? merged.slice(merged.length - LEGACY_RETRY_REVIEW_ARCHIVE_MAX_MARKS) : merged,
    overflow,
  };
}

/** 从完整恢复包（JSON 文本或对象）提取 `localState.legacyRetryReview`。 */
export function extractLegacyRetryReviewFromPackage(value: unknown): unknown[] | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined) return null;
  }
  if (!isPlainRecord(parsed)) return null;
  const localState = parsed['localState'];
  if (!isPlainRecord(localState)) return null;
  const review = localState['legacyRetryReview'];
  return Array.isArray(review) ? review : null;
}

function isPlainRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}