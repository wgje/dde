import { describe, expect, it } from 'vitest';
import type { DeadLetterItem } from './action-queue.types';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { decodeFocusConflictSourceObservation, encodeFocusConflictSourceObservation } from './focus-conflict-source-observation.helpers';

function source(): DeadLetterItem {
  return { action: { id: crypto.randomUUID(), operationId: crypto.randomUUID(), type: 'update', entityType: 'focus-session', entityId: crypto.randomUUID(), payload: { record: { snapshot: { entries: [{ title: '保留内容', manualOrder: undefined, inlineArchiveStatus: undefined }] } } }, timestamp: 1, retryCount: 0 }, failedAt: '2026-12-17T00:00:00.000Z', reason: 'remote-newer' } as unknown as DeadLetterItem;
}

describe('Focus source observation evidence', () => {
  it('roundtrips explicit undefined through JSON while preserving exact original identity', () => {
    const original = source();
    const encoded = encodeFocusConflictSourceObservation(original)!;
    expect(encoded.undefinedPaths).toHaveLength(2);
    const restored = decodeFocusConflictSourceObservation(JSON.parse(JSON.stringify(encoded)));
    expect(canonicalizePersistedValue(restored)).toBe(canonicalizePersistedValue(original));
    expect(canonicalizePersistedValue(encoded.item)).not.toBe(canonicalizePersistedValue(original));
    expect(encodeFocusConflictSourceObservation(original)).toEqual(encoded);
  });

  it('distinguishes omitted fields and rejects changed payloads or path evidence', () => {
    const encoded = encodeFocusConflictSourceObservation(source())!;
    const omitted = encodeFocusConflictSourceObservation(encoded.item)!;
    expect(omitted.originalCanonical).not.toBe(encoded.originalCanonical);
    for (const mutate of [
      (e: typeof encoded) => { e.undefinedPaths.pop(); },
      (e: typeof encoded) => { e.undefinedPaths.push(e.undefinedPaths[0]!); },
      (e: typeof encoded) => { e.undefinedPaths[0] = ['action', 'id']; },
      (e: typeof encoded) => { e.undefinedPaths[0] = ['__proto__', 'polluted']; },
      (e: typeof encoded) => { e.item.reason = 'changed'; },
    ]) {
      const changed = structuredClone(encoded); mutate(changed);
      expect(decodeFocusConflictSourceObservation(changed)).toBeNull();
    }
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('retains unsupported evidence at the source instead of encoding lossy values', () => {
    const extraArray = [1] as number[] & { extra?: string }; extraArray.extra = 'retain';
    for (const value of [-0, extraArray, [undefined], Array(1), [NaN], new Date(), new Map(), { cyclic: null }]) {
      if (value && typeof value === 'object' && !Array.isArray(value) && 'cyclic' in value) value.cyclic = value as never;
      const item = source(); (item.action as unknown as Record<string, unknown>)['extra'] = value;
      expect(encodeFocusConflictSourceObservation(item)).toBeNull();
    }
  });

  it('enforces the same depth boundary for explicit undefined encoding and decoding', () => {
    const nested: Record<string, unknown> = {};
    let cursor = nested;
    for (let index = 0; index < 100; index += 1) {
      const child: Record<string, unknown> = {}; cursor['next'] = child; cursor = child;
    }
    cursor['leaf'] = undefined;
    expect(encodeFocusConflictSourceObservation(nested)).toBeNull();
  });

  it('rejects sparse and accessor paths without traversing inherited properties or invoking getters', () => {
    const item: Record<string, unknown> = { undefined: undefined };
    const encoded = encodeFocusConflictSourceObservation(item)!;
    const sparse = { ...encoded, undefinedPaths: [new Array(1)] };
    expect(decodeFocusConflictSourceObservation(sparse)).toBeNull();
    let reads = 0;
    const path = ['undefined'];
    Object.defineProperty(path, '0', { get: () => { reads += 1; return 'undefined'; } });
    expect(decodeFocusConflictSourceObservation({ ...encoded, undefinedPaths: [path] })).toBeNull();
    const envelope = { ...encoded };
    Object.defineProperty(envelope, 'item', { get: () => { reads += 1; return {}; } });
    expect(decodeFocusConflictSourceObservation(envelope)).toBeNull();
    expect(reads).toBe(0);
  });

  it('reconstructs an own prototype-named empty field without modifying object prototypes', () => {
    const value: Record<string, unknown> = {};
    Object.defineProperty(value, '__proto__', { value: undefined, enumerable: true });
    const encoded = encodeFocusConflictSourceObservation(value)!;
    const restored = decodeFocusConflictSourceObservation<Record<string, unknown>>(JSON.parse(JSON.stringify(encoded)));
    expect(restored).not.toBeNull();
    expect(Object.hasOwn(restored!, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
    expect(canonicalizePersistedValue(restored)).toBe(canonicalizePersistedValue(value));
  });
});
