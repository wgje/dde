import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasSeededDemoFixture, markDemoFixtureSeeded } from '../utils/demo-fixture-manifest';

let prototype: {
  seedDevelopmentInbox: () => Promise<void>;
};

vi.mock('../utils/demo-workspace-origin', () => ({ isDevelopmentDemoWorkspace: () => true }));

function inbox(entries: Array<{ clientOperationId?: string; deletedAt?: string }> = []) {
  const rows = new Map(entries.map((entry, index) => [String(index), entry]));
  return {
    ensureLocalEntriesLoaded: vi.fn(async () => undefined),
    resolveLocalHydrationKey: () => 'local-user',
    localHydratedUserKey: 'local-user',
    resolveEffectiveUserId: () => 'local-user',
    entriesMap: () => rows,
    createDurably: vi.fn(async () => ({ ok: true, value: { id: crypto.randomUUID() } })),
  };
}

describe('BlackBox development seed receipts', () => {
  beforeEach(async () => {
    // Refresh the module with this suite's explicit origin predicate. Shared
    // no-isolate lanes may already have loaded the real production predicate.
    vi.resetModules();
    vi.doMock('../utils/demo-workspace-origin', () => ({ isDevelopmentDemoWorkspace: () => true }));
    const { BlackBoxService } = await import('./black-box.service');
    prototype = BlackBoxService.prototype as unknown as typeof prototype;
    localStorage.removeItem('nanoflow.demo-fixtures.v1');
  }, 10000);
  afterEach(() => {
    vi.doUnmock('../utils/demo-workspace-origin');
    vi.resetModules();
    localStorage.removeItem('nanoflow.demo-fixtures.v1');
  });

  it('adds missing samples even if unrelated user entries already exist', async () => {
    const context = inbox([{ clientOperationId: 'user-note' }]);
    await prototype.seedDevelopmentInbox.call(context);
    expect(context.ensureLocalEntriesLoaded).toHaveBeenCalledOnce();
    expect(context.createDurably).toHaveBeenCalledTimes(2);
    expect(hasSeededDemoFixture('blackbox.priority')).toBe(true);
    expect(hasSeededDemoFixture('blackbox.idea')).toBe(true);
  });

  it('does not resurrect a sample after a durable seeded receipt and deletion', async () => {
    markDemoFixtureSeeded('blackbox.priority');
    markDemoFixtureSeeded('blackbox.idea');
    const context = inbox();
    await prototype.seedDevelopmentInbox.call(context);
    expect(context.createDurably).not.toHaveBeenCalled();
  });

  it('adopts legacy deleted sample tombstones without creating replacements', async () => {
    const context = inbox([
      { clientOperationId: 'demo-blackbox-1', deletedAt: '2026-11-27T00:00:00Z' },
      { clientOperationId: 'demo-blackbox-2' },
    ]);
    await prototype.seedDevelopmentInbox.call(context);
    expect(context.createDurably).not.toHaveBeenCalled();
    expect(hasSeededDemoFixture('blackbox.priority')).toBe(true);
  });

  it('does not mark a failed durable write as seeded', async () => {
    const context = inbox();
    context.createDurably.mockResolvedValue({ ok: false } as never);
    await prototype.seedDevelopmentInbox.call(context);
    expect(hasSeededDemoFixture('blackbox.priority')).toBe(false);
  });

  it('fences each durable creation and stops when identity changes during seeding', async () => {
    const context = inbox(); let owner = 'local-user';
    context.resolveEffectiveUserId = () => owner;
    context.createDurably.mockImplementation(async () => { owner = 'cloud-owner'; return {ok:true,value:{id:crypto.randomUUID()}}; });
    await prototype.seedDevelopmentInbox.call(context);
    expect(context.createDurably).toHaveBeenCalledTimes(1);
    expect(context.createDurably).toHaveBeenCalledWith(expect.objectContaining({userId:'local-user'}));
    expect(hasSeededDemoFixture('blackbox.priority')).toBe(false);
  });

  it('does not seed before validated local hydration', async () => {
    const context = inbox();
    context.localHydratedUserKey = 'previous-owner';
    await prototype.seedDevelopmentInbox.call(context);
    expect(context.createDurably).not.toHaveBeenCalled();
  });
});
