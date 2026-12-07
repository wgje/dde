import { describe, expect, it } from 'vitest';

import {
  ACTION_QUEUE_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX,
  ACTION_QUEUE_REVIEW_BASE_STORAGE_KEYS,
  ACTION_QUEUE_REVIEW_NAMESPACE_PREFIX,
  ACTION_QUEUE_REVIEW_STORAGE_KEY_PREFIX,
  LEGACY_DEAD_LETTER_UNKNOWN_OWNER_STORAGE_KEY,
  ActionQueueReviewWipePreflightError,
  assertActionQueueReviewWipePreflight,
  isActionQueueReviewWipeProtectedKey,
  scanActionQueueReviewWipePreflight,
  type ActionQueueReviewWipeStorage,
} from './action-queue-review-wipe-preflight.helpers';
import { LOCAL_QUEUE_CONFIG } from './action-queue-storage.helpers';
import {
  LEGACY_ACTION_DEAD_LETTER_SOURCE_STORAGE_KEY,
  LEGACY_ACTION_QUEUE_SOURCE_STORAGE_KEY,
  LEGACY_ACTION_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX,
  LEGACY_ACTION_REVIEW_STORAGE_KEY_PREFIX,
} from './legacy-action-review-backup.helpers';

const BASE = 'nanoflow.action-queue';
const DEAD_LETTER_BASE = 'nanoflow.dead-letter-queue';
const REVIEW = `${ACTION_QUEUE_REVIEW_STORAGE_KEY_PREFIX}__legacy_unknown__`;
const ARCHIVE = `${ACTION_QUEUE_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX}__legacy_unknown__`;

function memoryStorage(entries: Record<string, string> = {}): ActionQueueReviewWipeStorage {
  const data = new Map(Object.entries(entries));
  return {
    get length() {
      return data.size;
    },
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
  };
}

describe('ActionQueue review wipe preflight', () => {
  it('aligns protected constants with the 090 helper contract', () => {
    expect(ACTION_QUEUE_REVIEW_BASE_STORAGE_KEYS).toEqual([
      LOCAL_QUEUE_CONFIG.QUEUE_STORAGE_KEY,
      LOCAL_QUEUE_CONFIG.DEAD_LETTER_STORAGE_KEY,
    ]);
    expect(ACTION_QUEUE_REVIEW_STORAGE_KEY_PREFIX).toBe(LEGACY_ACTION_REVIEW_STORAGE_KEY_PREFIX);
    expect(ACTION_QUEUE_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX).toBe(
      LEGACY_ACTION_REVIEW_ARCHIVE_STORAGE_KEY_PREFIX,
    );
    expect(ACTION_QUEUE_REVIEW_BASE_STORAGE_KEYS[0]).toBe(LEGACY_ACTION_QUEUE_SOURCE_STORAGE_KEY);
    expect(ACTION_QUEUE_REVIEW_BASE_STORAGE_KEYS[1]).toBe(LEGACY_ACTION_DEAD_LETTER_SOURCE_STORAGE_KEY);
    expect(REVIEW.startsWith(ACTION_QUEUE_REVIEW_NAMESPACE_PREFIX)).toBe(true);
    expect(ARCHIVE.startsWith(ACTION_QUEUE_REVIEW_NAMESPACE_PREFIX)).toBe(true);
  });

  it('permits verified-absent storage', () => {
    expect(scanActionQueueReviewWipePreflight(memoryStorage())).toEqual({
      permitted: true,
      inspectedKeys: [],
      blockedKeys: [],
    });
  });

  it('permits empty arrays for base, dead-letter, review, archive, and future raw buckets', () => {
    const storage = memoryStorage({
      [BASE]: '[]',
      [DEAD_LETTER_BASE]: '[ ]',
      [REVIEW]: '[]',
      [ARCHIVE]: '[]',
      'nanoflow.action-queue.legacy-review-raw.__legacy_unknown__': '[]',
    });

    const result = scanActionQueueReviewWipePreflight(storage);

    expect(result.permitted).toBe(true);
    expect(result.inspectedKeys).toHaveLength(5);
    expect(result.blockedKeys).toEqual([]);
  });

  it.each([
    ['legacy action queue base', BASE, JSON.stringify([{ id: 'q-1' }])],
    ['legacy dead-letter base', DEAD_LETTER_BASE, JSON.stringify([{ action: { id: 'd-1' } }])],
    ['review prefix', REVIEW, JSON.stringify([{ action: { id: 'r-1' } }])],
    ['archive/raw bucket', ARCHIVE, JSON.stringify([{ storageKey: REVIEW, rawValue: '[]' }])],
    [
      'future raw bucket under review namespace',
      'nanoflow.action-queue.legacy-review-raw.__legacy_unknown__',
      JSON.stringify([{ rawValue: '[]' }]),
    ],
    ['foreign-owner review key', `${ACTION_QUEUE_REVIEW_STORAGE_KEY_PREFIX}user-999`, JSON.stringify([{ action: { id: 'r-2' } }])],
  ])('blocks non-empty evidence in %s', (_label, key, rawValue) => {
    const result = scanActionQueueReviewWipePreflight(memoryStorage({ [key]: rawValue }));

    expect(result.permitted).toBe(false);
    expect(result.reason).toBe('evidence_present');
    expect(result.blockedKeys).toEqual([key]);
  });

  it('blocks quarantined unknown-owner dead-letter evidence', () => {
    const result = scanActionQueueReviewWipePreflight(memoryStorage({
      [LEGACY_DEAD_LETTER_UNKNOWN_OWNER_STORAGE_KEY]: JSON.stringify([{ action: { id: 'legacy-d' } }]),
    }));

    expect(result.permitted).toBe(false);
    expect(result.reason).toBe('evidence_present');
    expect(result.blockedKeys).toEqual([LEGACY_DEAD_LETTER_UNKNOWN_OWNER_STORAGE_KEY]);
  });

  it('blocks malformed raw values', () => {
    const storage = memoryStorage({
      [BASE]: '{broken',
      [REVIEW]: 'null',
      [ARCHIVE]: '{}',
    });

    const result = scanActionQueueReviewWipePreflight(storage);

    expect(result.permitted).toBe(false);
    expect(result.reason).toBe('malformed');
    expect(result.blockedKeys).toEqual([BASE, REVIEW, ARCHIVE].sort());
  });

  it('blocks read-denied enumeration and value reads', () => {
    const deniedEnumeration: ActionQueueReviewWipeStorage = {
      get length(): number {
        throw new Error('denied');
      },
      key: () => null,
      getItem: () => null,
    };
    expect(scanActionQueueReviewWipePreflight(deniedEnumeration)).toMatchObject({
      permitted: false,
      reason: 'read_denied',
    });

    const deniedRead: ActionQueueReviewWipeStorage = {
      length: 1,
      key: () => BASE,
      getItem: () => {
        throw new Error('denied');
      },
    };
    expect(scanActionQueueReviewWipePreflight(deniedRead)).toMatchObject({
      permitted: false,
      reason: 'read_denied',
      blockedKeys: [BASE],
    });
  });

  it('blocks keys appearing or values changing during the captured scan', () => {
    const appearingData = new Map<string, string>([[BASE, '[]']]);
    let firstRead = true;
    const appearing: ActionQueueReviewWipeStorage = {
      get length() {
        return appearingData.size;
      },
      key: (index: number) => Array.from(appearingData.keys())[index] ?? null,
      getItem: (key: string) => {
        if (firstRead) {
          firstRead = false;
          appearingData.set(REVIEW, '[]');
        }
        return appearingData.get(key) ?? null;
      },
    };
    expect(scanActionQueueReviewWipePreflight(appearing)).toMatchObject({
      permitted: false,
      reason: 'enumeration_changed',
    });

    let reads = 0;
    const changing: ActionQueueReviewWipeStorage = {
      length: 1,
      key: () => BASE,
      getItem: () => {
        const value = reads < 1 ? '[]' : JSON.stringify([{ id: 'late' }]);
        reads += 1;
        return value;
      },
    };
    expect(scanActionQueueReviewWipePreflight(changing)).toMatchObject({
      permitted: false,
      reason: 'enumeration_changed',
      blockedKeys: [BASE],
    });
  });

  it('ignores unrelated storage keys', () => {
    const result = scanActionQueueReviewWipePreflight(memoryStorage({
      'nanoflow.offline-cache-v2.user-1': JSON.stringify([{ id: 'p-1' }]),
      'nanoflow.action-queue.user-1': JSON.stringify([{ id: 'q-1' }]),
    }));

    expect(result.permitted).toBe(true);
    expect(result.inspectedKeys).toEqual([]);
  });

  it('throws a typed fail-closed error from the assertion seam', () => {
    expect(() => assertActionQueueReviewWipePreflight(memoryStorage({ [REVIEW]: '[]' }))).not.toThrow();
    expect(() => assertActionQueueReviewWipePreflight(
      memoryStorage({ [REVIEW]: JSON.stringify([{ action: { id: 'r-1' } }]) }),
    )).toThrow(ActionQueueReviewWipePreflightError);
    try {
      assertActionQueueReviewWipePreflight(memoryStorage({ [BASE]: '{broken' }));
    } catch (error) {
      expect(error).toMatchObject({
        code: 'ACTION_QUEUE_REVIEW_WIPE_BLOCKED',
        reason: 'malformed',
        keys: [BASE],
      });
    }
  });

  it('protects exact base keys and all review-namespace keys from deletion', () => {
    expect(isActionQueueReviewWipeProtectedKey(BASE)).toBe(true);
    expect(isActionQueueReviewWipeProtectedKey(DEAD_LETTER_BASE)).toBe(true);
    expect(isActionQueueReviewWipeProtectedKey(REVIEW)).toBe(true);
    expect(isActionQueueReviewWipeProtectedKey(ARCHIVE)).toBe(true);
    expect(isActionQueueReviewWipeProtectedKey('nanoflow.action-queue.legacy-review-raw.user-1')).toBe(true);
    expect(isActionQueueReviewWipeProtectedKey('nanoflow.action-queue.user-1')).toBe(false);
    expect(isActionQueueReviewWipeProtectedKey(LEGACY_DEAD_LETTER_UNKNOWN_OWNER_STORAGE_KEY)).toBe(true);
    expect(isActionQueueReviewWipeProtectedKey('nanoflow.dead-letter-queue.user-1')).toBe(false);
  });
});