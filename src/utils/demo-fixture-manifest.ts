/** Client-only identities and receipts for the persistent development Demo. */
export const DEMO_FIXTURE_MANIFEST_KEY = 'nanoflow.demo-fixtures.v1';
export const DEMO_PROJECT_FIXTURE = 'project.workspace';
export const DEMO_PRIMARY_TASK_FIXTURE = 'task.environment';
export const DEMO_BACKUP_TASK_FIXTURE = 'task.core';

export interface DemoFixtureManifest {
  schemaVersion: 1;
  ids: Record<string, string>;
  seeded: string[];
}

export interface DemoManifestStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function storage(): DemoManifestStorage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; }
  catch { /* Storage may be denied; null keeps seeding fail-closed. */ }
  return null;
}

export function readDemoFixtureManifest(target: DemoManifestStorage | null = storage()): DemoFixtureManifest | null {
  if (!target) return null;
  try {
    const raw = target.getItem(DEMO_FIXTURE_MANIFEST_KEY);
    if (raw === null) return { schemaVersion: 1, ids: {}, seeded: [] };
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const manifest = value as Partial<DemoFixtureManifest>;
    if (manifest.schemaVersion !== 1 || !manifest.ids || typeof manifest.ids !== 'object'
      || Array.isArray(manifest.ids) || !Array.isArray(manifest.seeded)
      || !manifest.seeded.every(key => typeof key === 'string')
      || new Set(Object.values(manifest.ids)).size !== Object.values(manifest.ids).length
      || !Object.values(manifest.ids).every(id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) return null;
    return { schemaVersion: 1, ids: { ...manifest.ids }, seeded: [...manifest.seeded] };
  } catch { /* Preserve malformed bytes and refuse a replacement manifest. */ }
  return null;
}

export function getDemoFixtureId(key: string, target: DemoManifestStorage | null = storage()): string | null {
  const manifest = readDemoFixtureManifest(target);
  if (!manifest || !target) return null;
  if (Object.hasOwn(manifest.ids, key)) return manifest.ids[key];
  const id = crypto.randomUUID();
  manifest.ids[key] = id;
  try { target.setItem(DEMO_FIXTURE_MANIFEST_KEY, JSON.stringify(manifest)); return id; }
  catch { /* An unpersisted identity must not be presented as durable. */ }
  return null;
}

export function hasSeededDemoFixture(key: string, target: DemoManifestStorage | null = storage()): boolean {
  const manifest = readDemoFixtureManifest(target);
  // Corrupt/unavailable storage is not permission to overwrite user changes.
  return manifest === null || manifest.seeded.includes(key);
}

export function markDemoFixtureSeeded(key: string, target: DemoManifestStorage | null = storage()): boolean {
  const manifest = readDemoFixtureManifest(target);
  if (!manifest || !target) return false;
  if (!manifest.seeded.includes(key)) manifest.seeded.push(key);
  try { target.setItem(DEMO_FIXTURE_MANIFEST_KEY, JSON.stringify(manifest)); return true; }
  catch { return false; }
}