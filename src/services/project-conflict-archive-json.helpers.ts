/** JSON backup representation; undefined object properties are recorded separately for fingerprint verification. */
export function projectArchiveJsonValue<T>(value: T): T {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('Project archive value is not JSON serializable');
  return JSON.parse(serialized) as T;
}

export function projectArchiveUndefinedPaths(value: unknown): string[][] {
  const pending: { value: unknown; path: string[] }[] = [{ value, path: [] }];
  const paths: string[][] = [];
  while (pending.length) {
    const current = pending.pop()!;
    if (!current.value || typeof current.value !== 'object') continue;
    if (current.path.length > 100) throw new Error('Project archive value exceeds maximum depth');
    for (const [key, child] of Object.entries(current.value)) {
      const path = [...current.path, key];
      if (child === undefined) paths.push(path);
      else if (child && typeof child === 'object') pending.push({ value: child, path });
    }
  }
  return paths.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

export function restoreProjectArchiveUndefined<T>(value: T, paths: unknown): T {
  const restored = projectArchiveJsonValue(value);
  if (paths === undefined) return restored;
  if (!Array.isArray(paths)) throw new Error('Invalid project archive undefined paths');
  const seen = new Set<string>();
  for (const path of paths) {
    if (!Array.isArray(path) || !path.length || path.length > 101 || !path.every(key => typeof key === 'string')) {
      throw new Error('Invalid project archive undefined path');
    }
    const signature = JSON.stringify(path);
    if (seen.has(signature)) throw new Error('Duplicate project archive undefined path');
    seen.add(signature);
    let parent: unknown = restored;
    for (const key of path.slice(0, -1)) {
      if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, key)) throw new Error('Missing project archive path');
      parent = (parent as Record<string, unknown>)[key];
    }
    const leaf = path[path.length - 1] as string;
    if (!parent || typeof parent !== 'object') throw new Error('Invalid project archive undefined parent');
    if (Array.isArray(parent)) {
      const index = Number(leaf);
      if (!Number.isInteger(index) || index < 0 || index >= parent.length || String(index) !== leaf || parent[index] !== null) {
        throw new Error('Invalid project archive undefined index');
      }
    } else if (Object.hasOwn(parent, leaf)) throw new Error('Project archive undefined path overwrites data');
    Object.defineProperty(parent, leaf, { value: undefined, enumerable: true, writable: true, configurable: true });
  }
  return restored;
}
