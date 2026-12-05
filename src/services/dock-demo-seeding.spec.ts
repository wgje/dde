import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
let DockEngineService: typeof import('./dock-engine.service').DockEngineService;
import { DEMO_PROJECT_FIXTURE, DEMO_PRIMARY_TASK_FIXTURE, DEMO_BACKUP_TASK_FIXTURE, getDemoFixtureId, markDemoFixtureSeeded } from '../utils/demo-fixture-manifest';

vi.mock('../utils/demo-workspace-origin', () => ({ isDevelopmentDemoWorkspace: () => true }));

function context() {
  const projectId = getDemoFixtureId(DEMO_PROJECT_FIXTURE)!;
  const primaryId = getDemoFixtureId(DEMO_PRIMARY_TASK_FIXTURE)!;
  const backupId = getDemoFixtureId(DEMO_BACKUP_TASK_FIXTURE)!;
  const unrelatedId = crypto.randomUUID();
  markDemoFixtureSeeded(DEMO_PROJECT_FIXTURE);
  const tasks = [unrelatedId, backupId, primaryId].map(id => ({ id, title: 'renamed', content: 'edited', status: 'active', expected_minutes: 25 }));
  return {
    primaryId, backupId, unrelatedId,
    auth: { currentUserId: () => 'local-user' },
    restoringSnapshot: () => false,
    demoEnsureInFlight: false,
    entries: () => [],
    projectState: { getProjectWithCurrentData: vi.fn(() => ({ id: projectId, name: 'renamed project', tasks })) },
    dockTask: vi.fn(async (_id: string, _lane: string, _options: unknown) => true),
    dockExpanded: { set: vi.fn() },
  };
}

describe('Dock stable development samples', () => {
  beforeAll(async () => {
    vi.resetModules();
    vi.doMock('../utils/demo-workspace-origin', () => ({ isDevelopmentDemoWorkspace: () => true }));
    ({ DockEngineService } = await import('./dock-engine.service'));
  }, 10000);
  beforeEach(() => {
    localStorage.removeItem('nanoflow.demo-fixtures.v1');
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => randomUUID());
  });
  afterEach(() => {
    vi.doUnmock('../utils/demo-workspace-origin');
    vi.restoreAllMocks();
    vi.resetModules();
    localStorage.removeItem('nanoflow.demo-fixtures.v1');
  });

  it('docks only manifest identities after rename and reorder, not the first arbitrary tasks', async () => {
    const ctx = context();
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask.mock.calls.map(call => call[0])).toEqual([ctx.primaryId, ctx.backupId]);
    expect(ctx.dockExpanded.set).toHaveBeenCalledWith(true);
  });

  it('does not recreate user-removed cards after seeded receipts survive a reload', async () => {
    const ctx = context();
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    ctx.dockTask.mockClear();
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).not.toHaveBeenCalled();
  });

  it('does not use local fallback or certify a seed after account switches during await', async () => {
    const ctx = context();
    let owner = 'local-user';
    ctx.auth.currentUserId = () => owner;
    ctx.dockTask.mockImplementation(async () => { owner = 'cloud-owner'; return false; });
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).toHaveBeenCalledTimes(1);
    expect(ctx.dockExpanded.set).not.toHaveBeenCalled();
  });

  it('never selects substitute tasks when an identified task was deleted', async () => {
    const ctx = context();
    const project = ctx.projectState.getProjectWithCurrentData();
    project.tasks = project.tasks.filter(task => task.id !== ctx.primaryId);
    ctx.projectState.getProjectWithCurrentData.mockReturnValue(project);
    await DockEngineService.prototype.ensureDefaultDemoEntries.call(ctx as never);
    expect(ctx.dockTask).not.toHaveBeenCalled();
  });
});