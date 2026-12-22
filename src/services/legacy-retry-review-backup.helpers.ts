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
  /** New, user-authorized operation that replaced an unverifiable legacy write. */
  replacementOperationId?: string;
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
    && (value['replacementOperationId'] === undefined
      || (typeof value['replacementOperationId'] === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value['replacementOperationId'])))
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
// ==================== 设备级 inspect-only 证据（unknown owner） ====================
//
// 这些字节不属于任何登录账号：它们只存在于本设备的 unknown-owner quarantine。
// 因此设备证据独立于 owner 包：可导出/可检查，但永不改归属、永不进入 replay，
// 恢复时也只能追加到独立设备 archive，不能覆盖当前 quarantine。

export const LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID = '__legacy_unknown__' as const;
export const LEGACY_RETRY_REVIEW_DEVICE_SCOPE = 'inspect-only-device' as const;
export const LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY = 'nanoflow.retry-queue.legacy-review-device-archive';
const LEGACY_RETRY_REVIEW_DEVICE_SCHEMA_VERSION = 1;
const LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_SCHEMA_VERSION = 1;

export interface LegacyRetryReviewDeviceSnapshot {
  storageKey: string;
  ownerUserId: typeof LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID;
  kind: 'review';
  rawValue: string;
  state: 'parsed' | 'damaged';
}

export interface LegacyRetryReviewDeviceEnvelope {
  schemaVersion: typeof LEGACY_RETRY_REVIEW_DEVICE_SCHEMA_VERSION;
  scope: typeof LEGACY_RETRY_REVIEW_DEVICE_SCOPE;
  capturedAt: string;
  coverage: 'complete' | 'blocked';
  verifiedAbsent: boolean;
  foreignEvidenceCount: number;
  snapshots: LegacyRetryReviewDeviceSnapshot[];
}

export interface LegacyRetryReviewDeviceArchiveEntry {
  capturedAt: string;
  reason: 'restore';
  snapshots: LegacyRetryReviewDeviceSnapshot[];
}

export interface LegacyRetryReviewDeviceArchiveEnvelope {
  schemaVersion: typeof LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_SCHEMA_VERSION;
  scope: typeof LEGACY_RETRY_REVIEW_DEVICE_SCOPE;
  updatedAt: string;
  entries: LegacyRetryReviewDeviceArchiveEntry[];
}

export interface LegacyRetryReviewDeviceState {
  present: boolean;
  recordCount: number;
  archivedEvidenceCount: number;
  exportable: boolean;
  coverage: 'complete' | 'blocked';
  damaged: boolean;
}

type LegacyRetryReviewDeviceReadStorage = Pick<Storage, 'getItem'>;
type LegacyRetryReviewDeviceWriteStorage = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem'>>;

function legacyRetryReviewDeviceQuarantineKey(): string {
  return ownerScopedLegacyRetryReviewStorageKey(LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID);
}

function resolveLegacyRetryReviewDeviceStorage(
  storage?: LegacyRetryReviewDeviceReadStorage,
): LegacyRetryReviewDeviceReadStorage {
  if (storage) return storage;
  if (typeof localStorage === 'undefined') {
    throw new Error('legacy retry review device storage is unavailable');
  }
  return localStorage;
}

/**
 * Device evidence deliberately cannot use the owner-scoped parser: the reason a
 * record is in __legacy_unknown__ is often that sourceUserId is missing or still
 * the local-mode id. Structural validity is sufficient for inspect-only capture.
 */
function isParsableLegacyRetryReviewDeviceValue(rawValue: string): boolean {
  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (!Array.isArray(parsed)) return false;
    const ids = new Set<string>();
    const operationIds = new Set<string>();
    for (const record of parsed) {
      if (!isRecord(record) || record['ownerUserId'] !== LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID) return false;
      if (!nonEmptyString(record['reason'])) return false;
      const quarantinedAt = nonEmptyString(record['quarantinedAt']);
      if (!quarantinedAt || Number.isNaN(Date.parse(quarantinedAt))) return false;
      const item = record['item'];
      if (!isRecord(item)) return false;
      const id = nonEmptyString(item['id']);
      const operationId = nonEmptyString(item['operationId']);
      if (!id || !operationId) return false;
      if (!nonEmptyString(item['type']) || !nonEmptyString(item['operation'])) return false;
      const data = item['data'];
      if (!isRecord(data) || !nonEmptyString(data['id'])) return false;
      if (ids.has(id) || operationIds.has(operationId)) return false;
      ids.add(id);
      operationIds.add(operationId);
      const versions = record['retainedVersions'];
      if (versions !== undefined) {
        if (!Array.isArray(versions)) return false;
        for (const version of versions) {
          if (!isRecord(version)
            || version['ownerUserId'] !== LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID
            || version['retainedVersions'] !== undefined) return false;
          const versionItem = version['item'];
          if (!isRecord(versionItem) || versionItem['id'] !== id
            || !nonEmptyString(versionItem['operationId'])) return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

function legacyRetryReviewDeviceSnapshotState(rawValue: string): 'parsed' | 'damaged' {
  return isParsableLegacyRetryReviewDeviceValue(rawValue) ? 'parsed' : 'damaged';
}

function assertLegacyRetryReviewDeviceSnapshots(
  snapshots: unknown,
  prefix: string,
): asserts snapshots is LegacyRetryReviewDeviceSnapshot[] {
  if (!Array.isArray(snapshots)) throw new Error(`${prefix} must be an array`);
  const expectedKey = legacyRetryReviewDeviceQuarantineKey();
  const seen = new Set<string>();
  snapshots.forEach((candidate, index) => {
    const label = `${prefix}[${index}]`;
    if (!isRecord(candidate)) throw new Error(`${label} must be an object`);
    if (candidate['storageKey'] !== expectedKey) {
      throw new Error(`${label}.storageKey is not the canonical unknown-owner quarantine key`);
    }
    if (candidate['ownerUserId'] !== LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID) {
      throw new Error(`${label}.ownerUserId must be ${LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID}`);
    }
    if (candidate['kind'] !== 'review') throw new Error(`${label}.kind must be review`);
    if (typeof candidate['rawValue'] !== 'string') throw new Error(`${label}.rawValue must be a string`);
    const state = candidate['state'];
    if (state !== 'parsed' && state !== 'damaged') {
      throw new Error(`${label}.state must be parsed or damaged`);
    }
    const identity = `${candidate['storageKey']}\u0000${candidate['rawValue']}`;
    if (seen.has(identity)) throw new Error(`${label} duplicates retained bytes`);
    seen.add(identity);
    const parsedState = legacyRetryReviewDeviceSnapshotState(candidate['rawValue'] as string);
    if (state === 'parsed' && parsedState !== 'parsed') {
      throw new Error(`${label} is marked parsed but its bytes are not valid unknown-owner review evidence`);
    }
    if (state === 'damaged' && parsedState !== 'damaged') {
      throw new Error(`${label} is marked damaged but its bytes are valid review evidence`);
    }
  });
}

export function assertLegacyRetryReviewDeviceEnvelope(
  value: unknown,
): asserts value is LegacyRetryReviewDeviceEnvelope {
  if (!isRecord(value)) throw new Error('legacy retry review device envelope must be an object');
  if (value['schemaVersion'] !== LEGACY_RETRY_REVIEW_DEVICE_SCHEMA_VERSION) {
    throw new Error('legacy retry review device schemaVersion is unsupported');
  }
  if (value['scope'] !== LEGACY_RETRY_REVIEW_DEVICE_SCOPE) {
    throw new Error('legacy retry review device scope must be inspect-only-device');
  }
  if (typeof value['capturedAt'] !== 'string' || Number.isNaN(Date.parse(value['capturedAt']))) {
    throw new Error('legacy retry review device capturedAt must be a timestamp');
  }
  if (value['coverage'] !== 'complete' && value['coverage'] !== 'blocked') {
    throw new Error('legacy retry review device coverage is invalid');
  }
  if (typeof value['verifiedAbsent'] !== 'boolean') {
    throw new Error('legacy retry review device verifiedAbsent must be boolean');
  }
  if (!Number.isInteger(value['foreignEvidenceCount']) || (value['foreignEvidenceCount'] as number) < 0) {
    throw new Error('legacy retry review device foreignEvidenceCount must be a non-negative integer');
  }
  if (value['foreignEvidenceCount'] !== 0) {
    throw new Error('legacy retry review device envelope must not carry foreign evidence');
  }
  assertLegacyRetryReviewDeviceSnapshots(value['snapshots'], 'legacy retry review device snapshots');
  if (value['verifiedAbsent'] !== ((value['snapshots'] as unknown[]).length === 0)) {
    throw new Error('legacy retry review device verifiedAbsent is inconsistent');
  }
}

function parseLegacyRetryReviewDeviceArchive(
  raw: string | null,
): LegacyRetryReviewDeviceArchiveEnvelope {
  if (raw === null || raw === '') {
    return {
      schemaVersion: LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_SCHEMA_VERSION,
      scope: LEGACY_RETRY_REVIEW_DEVICE_SCOPE,
      updatedAt: new Date(0).toISOString(),
      entries: [],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('legacy retry review device archive is not JSON');
  }
  if (!isRecord(parsed)
    || parsed['schemaVersion'] !== LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_SCHEMA_VERSION
    || parsed['scope'] !== LEGACY_RETRY_REVIEW_DEVICE_SCOPE
    || typeof parsed['updatedAt'] !== 'string' || Number.isNaN(Date.parse(parsed['updatedAt']))
    || !Array.isArray(parsed['entries'])) {
    throw new Error('legacy retry review device archive envelope is invalid');
  }
  const entries = parsed['entries'].map((entry, index): LegacyRetryReviewDeviceArchiveEntry => {
    if (!isRecord(entry)
      || entry['reason'] !== 'restore'
      || typeof entry['capturedAt'] !== 'string' || Number.isNaN(Date.parse(entry['capturedAt']))) {
      throw new Error(`legacy retry review device archive entry ${index} is invalid`);
    }
    assertLegacyRetryReviewDeviceSnapshots(
      entry['snapshots'],
      `legacy retry review device archive entries[${index}].snapshots`,
    );
    return {
      capturedAt: entry['capturedAt'],
      reason: 'restore',
      snapshots: entry['snapshots'].map(snapshot => ({ ...snapshot })),
    };
  });
  return {
    schemaVersion: LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_SCHEMA_VERSION,
    scope: LEGACY_RETRY_REVIEW_DEVICE_SCOPE,
    updatedAt: parsed['updatedAt'],
    entries,
  };
}

function dedupeLegacyRetryReviewDeviceSnapshots(
  snapshots: readonly LegacyRetryReviewDeviceSnapshot[],
): LegacyRetryReviewDeviceSnapshot[] {
  const seen = new Set<string>();
  const deduped: LegacyRetryReviewDeviceSnapshot[] = [];
  for (const snapshot of snapshots) {
    const identity = `${snapshot.storageKey}\u0000${snapshot.rawValue}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    deduped.push(snapshot);
  }
  return deduped;
}

function legacyRetryReviewDeviceSnapshotsDigest(
  snapshots: readonly LegacyRetryReviewDeviceSnapshot[],
): string {
  return JSON.stringify(
    snapshots
      .map(snapshot => [snapshot.storageKey, snapshot.rawValue, snapshot.state])
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  );
}

export function parseLegacyRetryReviewDeviceArchiveStorageValue(
  raw: string | null,
): LegacyRetryReviewDeviceArchiveEnvelope {
  return parseLegacyRetryReviewDeviceArchive(raw);
}

export function captureLegacyRetryReviewDeviceRecovery(
  storage: LegacyRetryReviewDeviceReadStorage = resolveLegacyRetryReviewDeviceStorage(),
  now: Date = new Date(),
): LegacyRetryReviewDeviceEnvelope {
  const quarantineKey = legacyRetryReviewDeviceQuarantineKey();
  const snapshots: LegacyRetryReviewDeviceSnapshot[] = [];
  const activeRaw = storage.getItem(quarantineKey);
  if (activeRaw !== null) {
    snapshots.push({
      storageKey: quarantineKey,
      ownerUserId: LEGACY_RETRY_REVIEW_DEVICE_OWNER_USER_ID,
      kind: 'review',
      rawValue: activeRaw,
      state: legacyRetryReviewDeviceSnapshotState(activeRaw),
    });
  }
  let archiveEntries: LegacyRetryReviewDeviceArchiveEntry[] = [];
  let archiveReadable = true;
  try {
    archiveEntries = parseLegacyRetryReviewDeviceArchive(
      storage.getItem(LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY),
    ).entries;
  } catch {
    // A damaged or foreign-schema device archive must never block the escape
    // export of the unknown-owner quarantine bytes that are still present.
    archiveReadable = false;
  }
  for (const entry of archiveEntries) snapshots.push(...entry.snapshots);
  const merged = dedupeLegacyRetryReviewDeviceSnapshots(snapshots);
  return {
    schemaVersion: LEGACY_RETRY_REVIEW_DEVICE_SCHEMA_VERSION,
    scope: LEGACY_RETRY_REVIEW_DEVICE_SCOPE,
    capturedAt: now.toISOString(),
    coverage: archiveReadable ? 'complete' : 'blocked',
    verifiedAbsent: merged.length === 0,
    foreignEvidenceCount: 0,
    snapshots: merged,
  };
}

export function getLegacyRetryReviewDeviceState(
  storage: LegacyRetryReviewDeviceReadStorage = resolveLegacyRetryReviewDeviceStorage(),
): LegacyRetryReviewDeviceState {
  const activeRaw = storage.getItem(legacyRetryReviewDeviceQuarantineKey());
  const activeDamaged = activeRaw !== null && legacyRetryReviewDeviceSnapshotState(activeRaw) === 'damaged';
  let activeRecordCount = 0;
  if (activeRaw !== null) {
    if (activeDamaged) {
      activeRecordCount = 1;
    } else {
      try {
        const parsed = JSON.parse(activeRaw) as unknown;
        activeRecordCount = Array.isArray(parsed) ? parsed.length : 1;
      } catch {
        activeRecordCount = 1;
      }
    }
  }
  const envelope = captureLegacyRetryReviewDeviceRecovery(storage);
  const archivedEvidenceCount = envelope.snapshots
    .filter(snapshot => snapshot.rawValue !== activeRaw)
    .length;
  return {
    present: activeRaw !== null || archivedEvidenceCount > 0,
    recordCount: activeRecordCount + archivedEvidenceCount,
    archivedEvidenceCount,
    exportable: true,
    coverage: envelope.coverage,
    damaged: activeDamaged,
  };
}

export function appendLegacyRetryReviewDeviceArchive(
  envelope: LegacyRetryReviewDeviceEnvelope,
  options: { storage?: LegacyRetryReviewDeviceWriteStorage; now?: Date } = {},
): { appended: boolean; totalSnapshots: number } {
  assertLegacyRetryReviewDeviceEnvelope(envelope);
  const storage = options.storage ?? (typeof localStorage === 'undefined' ? null : localStorage);
  if (!storage) throw new Error('legacy retry review device storage is unavailable');
  const archive = parseLegacyRetryReviewDeviceArchive(
    storage.getItem(LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY),
  );
  const existingSnapshots = dedupeLegacyRetryReviewDeviceSnapshots(
    archive.entries.flatMap(entry => entry.snapshots),
  );
  if (envelope.snapshots.length === 0) {
    return { appended: false, totalSnapshots: existingSnapshots.length };
  }
  const incomingDigest = legacyRetryReviewDeviceSnapshotsDigest(envelope.snapshots);
  const alreadyRetained = archive.entries.some(
    entry => legacyRetryReviewDeviceSnapshotsDigest(entry.snapshots) === incomingDigest,
  );
  if (alreadyRetained) {
    return { appended: false, totalSnapshots: existingSnapshots.length };
  }
  const entries: LegacyRetryReviewDeviceArchiveEntry[] = [
    ...archive.entries,
    {
      capturedAt: envelope.capturedAt,
      reason: 'restore',
      snapshots: envelope.snapshots.map(snapshot => ({ ...snapshot })),
    },
  ];
  storage.setItem(LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY, JSON.stringify({
    schemaVersion: LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_SCHEMA_VERSION,
    scope: LEGACY_RETRY_REVIEW_DEVICE_SCOPE,
    updatedAt: (options.now ?? new Date()).toISOString(),
    entries,
  }));
  return {
    appended: true,
    totalSnapshots: dedupeLegacyRetryReviewDeviceSnapshots(
      entries.flatMap(entry => entry.snapshots),
    ).length,
  };
}

export function restoreLegacyRetryReviewDeviceEvidence(
  value: unknown,
  options: { storage?: LegacyRetryReviewDeviceWriteStorage; now?: Date } = {},
): { appended: boolean; totalSnapshots: number } {
  if (value === undefined) {
    const storage = options.storage ?? (typeof localStorage === 'undefined' ? null : localStorage);
    if (!storage) return { appended: false, totalSnapshots: 0 };
    const archive = parseLegacyRetryReviewDeviceArchive(
      storage.getItem(LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY),
    );
    return {
      appended: false,
      totalSnapshots: dedupeLegacyRetryReviewDeviceSnapshots(
        archive.entries.flatMap(entry => entry.snapshots),
      ).length,
    };
  }
  assertLegacyRetryReviewDeviceEnvelope(value);
  return appendLegacyRetryReviewDeviceArchive(value, options);
}

export function restoreLegacyRetryReviewDeviceArchiveStorageValue(
  value: string | null | undefined,
): void {
  if (value === undefined) return;
  if (value !== null) parseLegacyRetryReviewDeviceArchive(value);
  if (typeof localStorage === 'undefined') {
    if (value === null) return;
    throw new Error('legacy retry review device archive localStorage is unavailable');
  }
  if (value === null) localStorage.removeItem(LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY);
  else localStorage.setItem(LEGACY_RETRY_REVIEW_DEVICE_ARCHIVE_STORAGE_KEY, value);
}

export function exportLegacyRetryReviewDeviceEvidenceJson(
  storage: LegacyRetryReviewDeviceReadStorage = resolveLegacyRetryReviewDeviceStorage(),
  now: Date = new Date(),
): string {
  return JSON.stringify(captureLegacyRetryReviewDeviceRecovery(storage, now), null, 2);
}
