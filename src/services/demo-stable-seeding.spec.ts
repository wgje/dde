import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';


import { DEMO_PROJECT_FIXTURE, getDemoFixtureId, markDemoFixtureSeeded, hasSeededDemoFixture } from '../utils/demo-fixture-manifest';

vi.mock('./user-session-layer-4.service', () => ({ UserSessionLayer4: class {} }));
vi.mock('../utils/demo-workspace-origin', () => ({
  isDevelopmentDemoWorkspace: () => true,
}));

// Exercise the restore planner without constructing its production sync lifecycle.
let prototype: {
  createSeedRestorePlan: (user: string | null, message: string) => { projects: unknown[]; usedSeed: boolean };
  createLocalProjectRestorePlan: (projects: unknown[], user: string | null) => { projects: unknown[]; usedSeed: boolean };
};

function planner() {
  const sample = { id: getDemoFixtureId(DEMO_PROJECT_FIXTURE), title: 'fixture' };
  const context = {
    isAuthenticatedStartupTarget: (user: string | null) => user !== null && user !== 'local-user',
    logger: { warn: vi.fn() },
    seedProjects: vi.fn(() => [sample]),
    getValidCachedProjects: (projects: unknown[]) => projects,
    createSeedRestorePlan: (user: string | null, message: string): { projects: unknown[]; usedSeed: boolean } =>
      prototype.createSeedRestorePlan.call(context, user, message),
  };
  return { context, sample };
}

describe('Demo seed restore planning', () => {
  beforeEach(async () => {
    localStorage.removeItem('nanoflow.demo-fixtures.v1');
    vi.resetModules();
    vi.doMock('../utils/demo-workspace-origin', () => ({
      isDevelopmentDemoWorkspace: () => true,
    }));
    vi.doMock('./user-session-layer-4.service', () => ({ UserSessionLayer4: class {} }));
    const module = await import('./user-session-layer-5.service');
    prototype = module.UserSessionLayer5.prototype as unknown as typeof prototype;
  });
  afterEach(() => {
    vi.doUnmock('../utils/demo-workspace-origin');
    vi.doUnmock('./user-session-layer-4.service');
    vi.resetModules();
    localStorage.removeItem('nanoflow.demo-fixtures.v1');
  });
  it('retains a user-created project and appends the missing identified demo on first upgrade', () => {
    const { context, sample } = planner();
    const existing = { id: crypto.randomUUID(), title: 'user edited data' };
    const result = prototype.createLocalProjectRestorePlan.call(context, [existing], 'local-user');
    expect(result.projects).toEqual([existing, sample]);
    expect(result.usedSeed).toBe(true);
  });

  it('does not recreate an entire demo project that was deleted after seeding', () => {
    const { context } = planner();
    markDemoFixtureSeeded(DEMO_PROJECT_FIXTURE);
    const result = prototype.createLocalProjectRestorePlan.call(context, [], 'local-user');
    expect(result).toEqual({ projects: [], usedSeed: false });
    expect(context.seedProjects).not.toHaveBeenCalled();
  });

  it('preserves existing edited data after the sample is marked seeded', () => {
    const { context } = planner();
    markDemoFixtureSeeded(DEMO_PROJECT_FIXTURE);
    const existing = { id: crypto.randomUUID(), title: 'renamed example' };
    const result = prototype.createLocalProjectRestorePlan.call(context, [existing], 'local-user');
    expect(result).toEqual({ projects: [existing], usedSeed: false });
  });

  it.each([[true,true],[false,false],[true,false]])('grants a seed receipt only after durable snapshot success and readback: %s/%s', async (durable, readback) => {
    let settle!: () => void;
    const pending = new Promise<void>(resolve => { settle = resolve; });
    const { context, sample } = planner();
    const warn = vi.fn();
    const ctx = { ...context,
      currentUserId: () => 'local-user',
      captureProjectStateFence: () => ({ ownerUserId: 'local-user' }),
      isProjectStateFenceCurrent: () => true,
      shouldAbortStaleSession: () => false,
      resolveStartupTargetUserId: () => 'local-user',
      loadStartupSnapshotResult: vi.fn(async()=>({source:'indexeddb',projects:readback?[sample]:[]})),
      getSnapshotProjectsForSession: (snapshot:{source:string}) => ({ownerMatched:true,projects:snapshot.source==='indexeddb'&&readback?[sample]:[]}),
      createLocalProjectRestorePlan: () => ({projects:[sample],usedSeed:true}),
      applyLocalProjectRestorePlan: vi.fn(),
      projectState: {setProjects:vi.fn(),setActiveProjectId:vi.fn(),getProjectsWithCurrentData:()=>[sample]},
      syncStartupProjectCatalogStageAfterLocalRestore: vi.fn(),
      saveProjectsToOfflineSnapshot: vi.fn(async () => {await pending; if (!durable) throw new Error('quota');}),
      warnUserSessionLifecycleSafely: warn,
    };
    const load = (prototype as unknown as {loadFromCacheOrSeed: Function}).loadFromCacheOrSeed.call(ctx,{source:'test',bytes:0,migratedLegacy:false});
    await Promise.resolve();
    expect(hasSeededDemoFixture(DEMO_PROJECT_FIXTURE)).toBe(false);
    settle(); await load;
    expect(hasSeededDemoFixture(DEMO_PROJECT_FIXTURE)).toBe(durable && readback);
    expect(warn).toHaveBeenCalledTimes(durable ? 0 : 1);
  });

  it('never appends a Demo to an authenticated account with a valid cache', () => {
    const { context } = planner();
    const cached = [{id:crypto.randomUUID(),title:'account project'}];
    expect(prototype.createLocalProjectRestorePlan.call(context,cached,'cloud-owner')).toEqual({projects:cached,usedSeed:false});
    expect(context.seedProjects).not.toHaveBeenCalled();
  });

  it('never creates demo samples for an authenticated startup target', () => {
    const { context } = planner();
    const result = prototype.createSeedRestorePlan.call(context, 'cloud-owner', 'skip');
    expect(result).toEqual({ projects: [], usedSeed: false });
    expect(context.seedProjects).not.toHaveBeenCalled();
  });
});
