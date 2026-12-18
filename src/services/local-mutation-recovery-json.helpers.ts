/** Persisted identity distinguishes Dates and negative zero from their JSON values. */
export interface LocalMutationPersistedType {
  path: string[];
  type: 'date' | 'negative-zero';
}
export function localMutationPersistedTypes(value: unknown): LocalMutationPersistedType[] {
  const pending = [{ value, path: [] as string[] }];
  const types: LocalMutationPersistedType[] = [];
  while (pending.length) {
    const current = pending.pop()!;
    if (current.path.length > 101) throw new Error('Recovery evidence exceeds maximum depth');
    if (current.value instanceof Date) {
      types.push({ path: current.path, type: 'date' });
    } else if (Object.is(current.value, -0)) {
      types.push({ path: current.path, type: 'negative-zero' });
    } else if (current.value && typeof current.value === 'object') {
      for (const [key, child] of Object.entries(current.value)) pending.push({ value: child, path: [...current.path, key] });
    }
  }
  return types;
}
export function restoreLocalMutationPersistedTypes<T>(value: T, types: unknown): T {
  if (types === undefined) return value;
  if (!Array.isArray(types)) throw new Error('Invalid recovery persisted types');
  const seen = new Set<string>();
  for (const raw of types) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.path) || !raw.path.length || raw.path.length > 101
      || !raw.path.every((key: unknown) => typeof key === 'string')
      || (raw.type !== 'date' && raw.type !== 'negative-zero')) throw new Error('Invalid recovery persisted type');
    const path = raw.path as string[];
    const key = JSON.stringify(path);
    if (seen.has(key)) throw new Error('Duplicate recovery persisted type');
    seen.add(key);
    let parent: unknown = value;
    for (const part of path.slice(0, -1)) {
      if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, part)) throw new Error('Missing recovery type path');
      parent = (parent as Record<string, unknown>)[part];
    }
    const leaf = path[path.length - 1];
    if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, leaf)) throw new Error('Missing recovery type value');
    const record = parent as Record<string, unknown>;
    const jsonValue = record[leaf];
    let restored: Date | number;
    if (raw.type === 'date') {
      if (typeof jsonValue !== 'string') throw new Error('Invalid recovery Date value');
      const date = new Date(jsonValue);
      if (!Number.isFinite(date.getTime()) || date.toISOString() !== jsonValue) throw new Error('Invalid recovery Date value');
      restored = date;
    } else {
      if (jsonValue !== 0) throw new Error('Invalid recovery negative zero value');
      restored = -0;
    }
    Object.defineProperty(record, leaf, { value: restored, enumerable: true, writable: true, configurable: true });
  }
  return value;
}
