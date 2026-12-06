import { describe, expect, it, vi } from 'vitest';
import { DEMO_FIXTURE_MANIFEST_KEY, getDemoFixtureId, hasSeededDemoFixture, markDemoFixtureSeeded, readDemoFixtureManifest } from './demo-fixture-manifest';

function memoryStorage() {
  const rows = new Map<string, string>();
  return {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => { rows.set(key, value); },
  };
}

describe('persistent demo fixture manifest', () => {
  it('reuses client-generated identities across reloads instead of finding a project by name', () => {
    const store = memoryStorage();
    const id = getDemoFixtureId('project.workspace', store);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(getDemoFixtureId('project.workspace', store)).toBe(id);
    expect(getDemoFixtureId('task.core', store)).not.toBe(id);
  });

  it('keeps a seeded receipt even when the fixture entity has been deleted', () => {
    const store = memoryStorage();
    getDemoFixtureId('task.core', store);
    expect(hasSeededDemoFixture('dock.backup', store)).toBe(false);
    expect(markDemoFixtureSeeded('dock.backup', store)).toBe(true);
    // Entity absence is deliberately not consulted: it must not resurrect user removals.
    expect(hasSeededDemoFixture('dock.backup', store)).toBe(true);
    expect(readDemoFixtureManifest(store)?.seeded).toEqual(['dock.backup']);
  });

  it('does not duplicate receipts or overwrite modified fixture entities', () => {
    const store = memoryStorage();
    const id = getDemoFixtureId('task.core', store);
    markDemoFixtureSeeded('project.workspace', store);
    markDemoFixtureSeeded('project.workspace', store);
    expect(readDemoFixtureManifest(store)?.seeded).toEqual(['project.workspace']);
    expect(getDemoFixtureId('task.core', store)).toBe(id);
  });

  it('fails closed and preserves corrupt manifest bytes', () => {
    const store = memoryStorage();
    const raw = '{"schemaVersion":1,"ids":{"task.core":"invalid"},"seeded":[]}';
    store.setItem(DEMO_FIXTURE_MANIFEST_KEY, raw);
    expect(readDemoFixtureManifest(store)).toBeNull();
    expect(hasSeededDemoFixture('task.core', store)).toBe(true);
    expect(getDemoFixtureId('task.core', store)).toBeNull();
    expect(markDemoFixtureSeeded('task.core', store)).toBe(false);
    expect(store.getItem(DEMO_FIXTURE_MANIFEST_KEY)).toBe(raw);
  });

  it('does not claim success when storage is unavailable', () => {
    const target = { getItem: vi.fn(() => null), setItem: vi.fn(() => { throw new Error('quota'); }) };
    expect(getDemoFixtureId('project.workspace', target)).toBeNull();
    expect(markDemoFixtureSeeded('project.workspace', target)).toBe(false);
    expect(hasSeededDemoFixture('project.workspace', null)).toBe(true);
  });
});