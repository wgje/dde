import type { DeadLetterItem } from './action-queue.types';
import { CANONICAL_VALUE_BUDGET, canonicalizePersistedValue, canonicalizeValueWithBudget } from './action-queue-identity.helpers';

/** JSON-safe evidence retaining the difference between omitted and explicitly undefined fields. */
export interface FocusConflictSourceObservation<T extends object = DeadLetterItem> {
  item: T;
  undefinedPaths: string[][];
  originalCanonical: string;
}
const MAX_OBSERVATION_DEPTH = 100;

function denseDataArray(value: unknown): unknown[] | null {
  if (!Array.isArray(value) || Object.getOwnPropertySymbols(value).length > 0) return null;
  const length = Object.getOwnPropertyDescriptor(value, 'length')?.value as unknown;
  if (typeof length !== 'number' || length > CANONICAL_VALUE_BUDGET.maxNodes) return null;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key === 'length') continue;
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key) return null;
  }
  const values: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor)) return null;
    values.push(descriptor.value);
  }
  return values;
}

function undefinedObjectPaths(value: unknown): string[][] | null {
  const paths: string[][] = [];
  const pending = [{ value, path: [] as string[] }];
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (++visited > CANONICAL_VALUE_BUDGET.maxNodes || current.path.length > MAX_OBSERVATION_DEPTH
      || Object.is(current.value, -0)) return null;
    if (!current.value || typeof current.value !== 'object') continue;
    if (Array.isArray(current.value) && !denseDataArray(current.value)) return null;
    for (const key of Object.keys(current.value)) {
      const descriptor = Object.getOwnPropertyDescriptor(current.value, key);
      if (!descriptor || !('value' in descriptor)) return null;
      const path = [...current.path, key];
      if (path.length > MAX_OBSERVATION_DEPTH) return null;
      if (descriptor.value === undefined) {
        if (Array.isArray(current.value)) return null;
        paths.push(path);
      } else pending.push({ value: descriptor.value, path });
    }
  }
  return paths.sort((left, right) => {
    const a = JSON.stringify(left); const b = JSON.stringify(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

export function encodeFocusConflictSourceObservation<T extends object>(item: T): FocusConflictSourceObservation<T> | null {
  try {
    const originalCanonical = canonicalizePersistedValue(item);
    const undefinedPaths = undefinedObjectPaths(item);
    if (!undefinedPaths) return null;
    const normalized: unknown = JSON.parse(canonicalizeValueWithBudget(item, 'json', CANONICAL_VALUE_BUDGET));
    if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return null;
    return { item: normalized as T, undefinedPaths, originalCanonical };
  } catch {
    // eslint-disable-next-line no-restricted-syntax -- unsupported evidence must remain in its original store.
    return null;
  }
}

function restoreUndefinedPath(item: object, path: unknown): boolean {
  const parts = denseDataArray(path);
  if (!parts || parts.length === 0 || parts.length > MAX_OBSERVATION_DEPTH
    || parts.some(key => typeof key !== 'string')) return false;
  const strings = parts as string[];
  let parent: object = item;
  for (let index = 0; index < strings.length - 1; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(parent, strings[index]!);
    if (!descriptor || !('value' in descriptor) || !descriptor.value
      || typeof descriptor.value !== 'object') return false;
    parent = descriptor.value;
  }
  const leaf = strings[strings.length - 1]!;
  if (Array.isArray(parent) || Object.hasOwn(parent, leaf)) return false;
  Object.defineProperty(parent, leaf, { value: undefined, enumerable: true, writable: true, configurable: true });
  return true;
}

function observationFields(value: unknown): { rawItem: object; paths: unknown[]; originalCanonical: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return null;
  const fields = ['item', 'undefinedPaths', 'originalCanonical'].map(key => Object.getOwnPropertyDescriptor(value, key));
  if (fields.some(field => !field || !('value' in field))) return null;
  const [rawItem, rawPaths, originalCanonical] = fields.map(field => field!.value as unknown);
  const paths = denseDataArray(rawPaths);
  if (typeof originalCanonical !== 'string' || originalCanonical.length > CANONICAL_VALUE_BUDGET.maxBytes
    || !paths || !rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return null;
  return { rawItem, paths, originalCanonical };
}

/** Reconstruct only own data properties, then prove the exact original persisted signature. */
export function decodeFocusConflictSourceObservation<T extends object = DeadLetterItem>(value: unknown): T | null {
  try {
    const fields = observationFields(value);
    if (!fields) return null;
    const normalized = encodeFocusConflictSourceObservation(fields.rawItem);
    if (!normalized || normalized.undefinedPaths.length !== 0) return null;
    const item = normalized.item;
    const seen = new Set<string>();
    for (const path of fields.paths) {
      const parts = denseDataArray(path);
      if (!parts || parts.some(part => typeof part !== 'string')) return null;
      const key = JSON.stringify(parts);
      if (seen.has(key) || !restoreUndefinedPath(item, parts)) return null;
      seen.add(key);
    }
    return canonicalizePersistedValue(item) === fields.originalCanonical ? item as T : null;
  } catch {
    // eslint-disable-next-line no-restricted-syntax -- invalid observation evidence is never accepted for archive removal.
    return null;
  }
}
