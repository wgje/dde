/**
 * ActionQueue legacy review/raw evidence wipe preflight.
 *
 * This is a read-only localStorage scan. It can only prove properties of the
 * captured snapshot in the current realm; it is not a cross-tab CAS. Callers
 * must still never delete protected keys after the scan.
 */

export const ACTION_QUEUE_REVIEW_BASE_STORAGE_KEYS = [
  'nanoflow.action-queue',
  'nanoflow.dead-letter-queue',
] as const;

/** 090-owned exact namespaces. */
export const ACTION_QUEUE_REVIEW_STORAGE_KEY_PREFIX = 'nanoflow.action-queue.legacy-review.';
export const ACTION_QUEUE_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX = 'nanoflow.action-queue.legacy-review-archive.';

/** Quarantined legacy dead letters are evidence, not current-owner queue data. */
export const LEGACY_DEAD_LETTER_UNKNOWN_OWNER_STORAGE_KEY = 'nanoflow.dead-letter-queue.__legacy_unknown__';

/**
 * Broad never-delete/scan guard for review-derived evidence, including the
 * archive bucket and any future `legacy-review-*` raw-evidence bucket.
 */
export const ACTION_QUEUE_REVIEW_NAMESPACE_PREFIX = 'nanoflow.action-queue.legacy-review';

export type ActionQueueReviewWipeBlockReason =
  | 'evidence_present'
  | 'malformed'
  | 'read_denied'
  | 'enumeration_changed';

export interface ActionQueueReviewWipeScanResult {
  permitted: boolean;
  reason?: ActionQueueReviewWipeBlockReason;
  inspectedKeys: string[];
  blockedKeys: string[];
}

export class ActionQueueReviewWipePreflightError extends Error {
  readonly code = 'ACTION_QUEUE_REVIEW_WIPE_BLOCKED';

  constructor(
    readonly reason: ActionQueueReviewWipeBlockReason,
    readonly keys: readonly string[],
  ) {
    super(`ACTION_QUEUE_REVIEW_WIPE_BLOCKED:${reason}${keys.length > 0 ? `:${keys.join(',')}` : ''}`);
    this.name = 'ActionQueueReviewWipePreflightError';
  }
}

export type ActionQueueReviewWipeStorage = Pick<Storage, 'length' | 'key' | 'getItem'>;

/** True for legacy base keys and every review/archive/raw-evidence key, regardless of owner suffix. */
export function isActionQueueReviewWipeProtectedKey(key: string): boolean {
  return ACTION_QUEUE_REVIEW_BASE_STORAGE_KEYS.includes(
    key as typeof ACTION_QUEUE_REVIEW_BASE_STORAGE_KEYS[number],
  ) || key === LEGACY_DEAD_LETTER_UNKNOWN_OWNER_STORAGE_KEY
    || key.startsWith(ACTION_QUEUE_REVIEW_NAMESPACE_PREFIX);
}

/**
 * Scan legacy queue/review/archive keys. Only a complete scan with no key, or
 * an empty JSON array, is permitted. Any non-empty, malformed, unreadable, or
 * changing snapshot is fail-closed.
 */
export function scanActionQueueReviewWipePreflight(
  storage: ActionQueueReviewWipeStorage | undefined = readGlobalLocalStorage(),
): ActionQueueReviewWipeScanResult {
  if (!storage) return blocked('read_denied');

  const keysResult = captureStableKeys(storage);
  if ('reason' in keysResult) return blocked(keysResult.reason, keysResult.inspectedKeys, keysResult.blockedKeys);

  const valuesResult = readStableValues(storage, keysResult.keys);
  if ('reason' in valuesResult) return blocked(valuesResult.reason, keysResult.keys, valuesResult.blockedKeys);

  const malformedKeys: string[] = [];
  const evidenceKeys: string[] = [];
  for (const key of keysResult.keys) {
    const state = classifyReviewRawValue(valuesResult.values.get(key) as string);
    if (state === 'malformed') malformedKeys.push(key);
    if (state === 'evidence') evidenceKeys.push(key);
  }
  if (malformedKeys.length > 0) return blocked('malformed', keysResult.keys, malformedKeys);
  if (evidenceKeys.length > 0) return blocked('evidence_present', keysResult.keys, evidenceKeys);
  return { permitted: true, inspectedKeys: keysResult.keys, blockedKeys: [] };
}

export function assertActionQueueReviewWipePreflight(
  storage: ActionQueueReviewWipeStorage | undefined = readGlobalLocalStorage(),
): void {
  const result = scanActionQueueReviewWipePreflight(storage);
  if (!result.permitted) {
    throw new ActionQueueReviewWipePreflightError(
      result.reason as ActionQueueReviewWipeBlockReason,
      result.blockedKeys,
    );
  }
}

type BlockedReason = {
  reason: ActionQueueReviewWipeBlockReason;
  inspectedKeys: string[];
  blockedKeys: string[];
};

function captureStableKeys(
  storage: ActionQueueReviewWipeStorage,
): { keys: string[] } | BlockedReason {
  const first = enumerateProtectedKeys(storage);
  if ('reason' in first) return { reason: first.reason, inspectedKeys: [], blockedKeys: [] };
  const second = enumerateProtectedKeys(storage);
  if ('reason' in second) return { reason: second.reason, inspectedKeys: first.keys, blockedKeys: [] };
  if (!sameKeys(first.keys, second.keys)) {
    return { reason: 'enumeration_changed', inspectedKeys: first.keys, blockedKeys: second.keys };
  }
  return { keys: first.keys };
}

function readStableValues(
  storage: ActionQueueReviewWipeStorage,
  keys: readonly string[],
): { values: Map<string, string> } | BlockedReason {
  const values = new Map<string, string>();
  for (const key of keys) {
    try {
      const rawValue = storage.getItem(key);
      if (rawValue === null) return { reason: 'enumeration_changed', inspectedKeys: [...keys], blockedKeys: [key] };
      values.set(key, rawValue);
    } catch {
      return { reason: 'read_denied', inspectedKeys: [...keys], blockedKeys: [key] };
    }
  }

  const afterRead = enumerateProtectedKeys(storage);
  if ('reason' in afterRead) return { reason: afterRead.reason, inspectedKeys: [...keys], blockedKeys: [] };
  if (!sameKeys(keys, afterRead.keys)) {
    return { reason: 'enumeration_changed', inspectedKeys: [...keys], blockedKeys: afterRead.keys };
  }

  for (const key of keys) {
    try {
      if (storage.getItem(key) !== values.get(key)) {
        return { reason: 'enumeration_changed', inspectedKeys: [...keys], blockedKeys: [key] };
      }
    } catch {
      return { reason: 'read_denied', inspectedKeys: [...keys], blockedKeys: [key] };
    }
  }
  return { values };
}

function readGlobalLocalStorage(): ActionQueueReviewWipeStorage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

function enumerateProtectedKeys(
  storage: ActionQueueReviewWipeStorage,
): { keys: string[] } | { reason: 'read_denied' } {
  try {
    const keys: string[] = [];
    const length = storage.length;
    for (let index = 0; index < length; index += 1) {
      const key = storage.key(index);
      if (key === null || key === '') continue;
      if (isActionQueueReviewWipeProtectedKey(key)) keys.push(key);
    }
    return { keys: keys.sort() };
  } catch {
    return { reason: 'read_denied' };
  }
}

function blocked(
  reason: ActionQueueReviewWipeBlockReason,
  inspectedKeys: string[] = [],
  blockedKeys: string[] = [],
): ActionQueueReviewWipeScanResult {
  return { permitted: false, reason, inspectedKeys, blockedKeys };
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function classifyReviewRawValue(rawValue: string): 'empty' | 'evidence' | 'malformed' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue) as unknown;
  } catch {
    return 'malformed';
  }
  if (!Array.isArray(parsed)) return 'malformed';
  return parsed.length === 0 ? 'empty' : 'evidence';
}